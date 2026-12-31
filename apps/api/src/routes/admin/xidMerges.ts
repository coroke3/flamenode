/**
 * MIG-0644 U02: admin X ID merge & revert Hono routes (SA-092..097, D-17-4).
 *
 * Mounted under createAdminRoutes at /api/admin/x-id-merges:
 *   POST /api/admin/x-id-merges                       SA-092 createXIdMergeRequest
 *   POST /api/admin/x-id-merges/:id/approve           SA-093 approveXIdMergeRequest
 *   POST /api/admin/x-id-merges/:id/reject            SA-094 rejectXIdMergeRequest
 *   POST /api/admin/x-id-merges/:id/execute           SA-096 executeXIdMergeRequest
 *   POST /api/admin/x-id-merges/reverts/:id/approve   SA-097 approveXIdMergeRevert
 *   POST /api/admin/x-id-merges/reverts/:id/reject    SA-095 rejectXIdMergeRevert
 *
 * Parent admin router enforces originGuardMiddleware -> sessionMiddleware ->
 * writeGuardMiddleware -> dbMiddleware. This router adds CostGuard("xid_links"),
 * enforces `Cache-Control: private, no-store`, delegates merge/revert to
 * `@flamenode/server-core/xid/merge` with wake=0 (`D-0603-1`), and never returns
 * raw SQL or provider exceptions.
 */
import { Hono, type Context } from "hono";
import {
  AdminXIdMergeConfirmBodySchema,
  AdminXIdMergeCreateBodySchema,
  AdminXIdMergeDecisionBodySchema,
  type AdminXIdMergeResult,
} from "@flamenode/contracts";
import {
  buildXIdentityDecisionFields,
  isRevertDeadlineOpen,
  normalizeXId,
  validateXIdentityRequestShape,
} from "@flamenode/domain/xid";
import { expectedRowCondition } from "@flamenode/server-core/audit/expectedRowCondition";
import { mutateWithAudit } from "@flamenode/server-core/audit/mutate";
import { generateId } from "@flamenode/server-core/id";
import type { QueueWakeHostLoader } from "@flamenode/server-core/ports";
import { PUBLIC_LISTABLE_X_APPROVAL_STATUSES } from "@flamenode/server-core/publicData/publicXUser";
import { sql } from "@flamenode/server-core/sql";
import { cancelR2BodyBestEffort } from "@flamenode/server-core/r2Body";
import { PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES } from "@flamenode/server-core/visibility/manifestCore";
import {
  putVisibilityManifestWithCas,
  readVisibilityManifestObject,
  type VisibilityManifestBucket,
} from "@flamenode/server-core/visibility/manifestR2";
import {
  executeApprovedXIdMergeRequest,
  restoreApprovedXIdMergeRevertRequest,
  type XIdMergeHost,
} from "@flamenode/server-core/xid/merge";
import type { MergeRequestRow } from "@flamenode/server-core/xid/mergeCore";
import type { AppEnv } from "../../env.ts";
import { costGuardMiddleware } from "../../middleware/costGuard.ts";
import { onlyMutating } from "../../middleware/writeOrigin.ts";
import { auditPreloaded, BODY_TOO_LARGE_MESSAGE, readAdminJsonBody } from "./body.ts";

const ATOMIC_FAILURE =
  "更新が競合したか、監査記録に失敗しました。再読み込みしてお試しください。";
const EXECUTE_FAILURE = "X ID統合を安全に確定できませんでした。";
const REVERT_FAILURE = "X ID統合を安全に差し戻せませんでした。";
const VISIBILITY_BUCKET_UNAVAILABLE = "X ID統合の公開境界を更新できませんでした。";
const PREFLIGHT_FAILED = "管理操作を処理できませんでした。再度お試しください。";

/**
 * Diagnostics are best-effort. A broken console sink must never replace the
 * fixed HTTP failure response after an atomic mutation or visibility failure.
 */
function logMergeDiagnostic(message: string): void {
  try {
    console.error(message);
  } catch {
    // Keep the response contract authoritative when diagnostics are unavailable.
  }
}

/** Host/provider errors may be proxies or expose throwing accessors. */
function knownMergeDomainErrorMessage(cause: unknown): string | null {
  try {
    if (!(cause instanceof Error)) return null;
    const message: unknown = cause.message;
    return typeof message === "string" && KNOWN_MERGE_DOMAIN_ERRORS.has(message)
      ? message
      : null;
  } catch {
    return null;
  }
}

const KNOWN_MERGE_DOMAIN_ERRORS = new Set([
  "承認済みの統合申請だけを実行できます。",
  "統合元または統合先のX名義がありません。",
  "統合元または統合先のX名義を正規化できません。",
  "統合元と統合先が同一です。",
  "統合元または統合先のX名義が見つかりません。",
  "無効化済みのX名義は統合できません。",
  "統合元と統合先は承認済みのX名義である必要があります。",
  "差し戻し申請ではありません。",
  "この差し戻し申請は処理できません。",
  "親統合申請が完了状態ではありません。",
  "親統合申請が一致しません。",
  "差し戻しに必要な期限情報がありません。",
  "親統合申請に差し戻し用snapshotがありません。",
  "統合の差し戻し期限を過ぎています。",
  "親統合申請と復元snapshotのX名義が一致しません。",
  "restore_snapshot_json をJSONとして解析できません。",
  "restore_snapshot_json の形式またはversionが不正です。",
]);

class VisibilityBucketUnavailableError extends Error {
  constructor() {
    super(VISIBILITY_BUCKET_UNAVAILABLE);
    this.name = "VisibilityBucketUnavailableError";
  }
}

/** D-0603-1: Hono admin routes persist static_rebuild_queue without sending a Queue wake. */
const NOOP_WAKE_HOST: QueueWakeHostLoader = async () => ({
  readEnv: () => null,
  readWaitUntil: () => null,
  readKv: () => null,
});

type JsonStatus = 200 | 400 | 404 | 409 | 413 | 503;

function respond(c: Context<AppEnv>, status: JsonStatus, body: AdminXIdMergeResult) {
  c.header("Cache-Control", "private, no-store");
  return c.json<AdminXIdMergeResult>(body, status);
}

function fail(
  c: Context<AppEnv>,
  status: Exclude<JsonStatus, 200>,
  message: string,
  id?: string,
) {
  return respond(c, status, id ? { ok: false, id, message } : { ok: false, message });
}

function actorContext(c: Context<AppEnv>): { authUserId: string; actorXUserId: string | null } {
  const user = c.get("user")!;
  return {
    authUserId: user.id,
    actorXUserId: normalizeXId(user.active_x_user_id ?? "") || null,
  };
}

function requireVisibilityBucket(c: Context<AppEnv>): VisibilityManifestBucket {
  let bucket: VisibilityManifestBucket | undefined;
  try {
    bucket = c.env.BUCKET as unknown as VisibilityManifestBucket | undefined;
  } catch {
    throw new VisibilityBucketUnavailableError();
  }
  if (!bucket) {
    throw new VisibilityBucketUnavailableError();
  }
  return bucket;
}

// The shared CAS writer treats a falsy non-null ETag as an unconditional
// write. Only a genuine null GET denotes absence; bind every existing
// manifest (including a conflict reread) to one validated ETag and size.
async function releaseFailedMergeManifestRead(object: { body?: unknown }): Promise<void> {
  try { await cancelR2BodyBestEffort(object); } catch { /* best effort */ }
}

export function mergeManifestBucket(bucket: VisibilityManifestBucket): VisibilityManifestBucket {
  return {
    async get(key) {
      const object = await bucket.get(key);
      if (object === null) return null;
      if (typeof object !== "object" || Array.isArray(object)) {
        throw new Error("public_visibility_manifest_precondition_failed");
      }
      try {
        const etag = object.etag;
        if (typeof etag !== "string" || etag.trim().length === 0) {
          throw new Error("public_visibility_manifest_precondition_failed");
        }
        const size = object.size;
        if (size !== undefined &&
            (!Number.isSafeInteger(size) || size < 0 || size > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES)) {
          throw new Error("public_visibility_manifest_too_large");
        }
        return {
          etag,
          size,
          text: async () => {
            try {
              const text = await object.text();
              if (typeof text !== "string") throw new Error("public_visibility_manifest_malformed");
              // The shared reader skips its byte check when R2 advertises size.
              // On this privileged, low-frequency mutation path, verify the
              // received UTF-8 bytes against that captured metadata before JSON
              // parsing or CAS; missing-size doubles keep the shared fallback.
              if (text.length > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES ||
                  (size !== undefined && new TextEncoder().encode(text).byteLength !== size)) {
                throw new Error("public_visibility_manifest_size_mismatch");
              }
              return text;
            } catch {
              await releaseFailedMergeManifestRead(object);
              throw new Error("public_visibility_manifest_read_failed");
            }
          },
        };
      } catch {
        await releaseFailedMergeManifestRead(object);
        throw new Error("public_visibility_manifest_read_failed");
      }
    },
    put: (key, value, options) => bucket.put(key, value, options),
  };
}

function xIdMergeHostFor(c: Context<AppEnv>): XIdMergeHost {
  return {
    visibility: {
      listableApprovalStatuses: PUBLIC_LISTABLE_X_APPROVAL_STATUSES,
      manifest: {
        read: () => readVisibilityManifestObject(mergeManifestBucket(requireVisibilityBucket(c))),
        write: (manifest, options) =>
          putVisibilityManifestWithCas(
            mergeManifestBucket(requireVisibilityBucket(c)),
            manifest,
            options?.ifMatchEtag,
            options?.mutateOnConflict,
          ),
      },
    },
    loadQueueWakeHost: NOOP_WAKE_HOST,
  };
}

async function parseJsonBody<T>(
  c: Context<AppEnv>,
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false } },
  options: { optional?: boolean } = {},
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  // Content-Length is caller-supplied metadata: a forged zero must not skip
  // validation of an actual request stream.
  const hasEmptyBody = c.req.raw.body === null;
  if (options.optional && hasEmptyBody) {
    const emptyParsed = schema.safeParse({});
    if (emptyParsed.success) {
      return { ok: true, data: emptyParsed.data };
    }
    return { ok: false, response: fail(c, 400, "入力エラー") };
  }
  const read = await readAdminJsonBody(c.req.raw);
  if (read.kind === "too_large") {
    return { ok: false, response: fail(c, 413, BODY_TOO_LARGE_MESSAGE) };
  }
  if (read.kind !== "ok") {
    return { ok: false, response: fail(c, 400, "入力エラー") };
  }
  const parsed = schema.safeParse(read.value);
  if (!parsed.success) {
    return { ok: false, response: fail(c, 400, "入力エラー") };
  }
  return { ok: true, data: parsed.data };
}

const X_IDENTITY_REQUEST_COLUMNS = [
  "id", "request_type", "requested_by_auth_user_id", "requested_x_id",
  "source_x_user_id", "target_x_user_id", "parent_request_id",
  "restore_snapshot_json", "revert_deadline_at", "status",
  "decision_reason", "decided_by_auth_user_id", "decided_at",
  "slot_bind_status", "slot_bind_attempt_count", "slot_bind_updated_at",
  "requested_at", "updated_at",
] as const satisfies readonly (keyof MergeRequestRow)[];

const X_IDENTITY_REQUEST_SELECT_SQL = `SELECT ${X_IDENTITY_REQUEST_COLUMNS.join(", ")}
FROM x_identity_requests WHERE id = ? LIMIT 1`;

// SQL eligibility is only a projection optimization. The domain shape and
// deadline checks below remain authoritative. Match String.trim whitespace,
// including legacy Unicode spaces, without normalizing the actual parent ID.
// SQLite INTEGER affinity can retain finite integral REAL values outside int64.
// Match the existing JS Number.isInteger deadline contract for those values too;
// CAST alone would saturate at int64 and miss them. Reject fractional and infinite REALs.
const REVERT_PARENT_TRIM_CHARS =
  "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003" +
  "\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

// A raw SQLite key may decode to a different JS string (legacy malformed UTF-8).
// Fuse only losslessly printable ASCII keys. For other storage, retain CURRENT's
// exact post-decode parent lookup after the authoritative child checks.
const REVERT_PARENT_PAIR_KEY_SAFE_SQL = `typeof(child.parent_request_id) = 'text'
  AND child.parent_request_id NOT GLOB '*[^ -~]*'
  AND length(CAST(child.parent_request_id AS BLOB)) = length(child.parent_request_id)
  AND instr(child.parent_request_id, char(0)) = 0`;

// Keep only the eligible parent key in the materialized CTE. The child receipt
// distinguishes an absent parent from a dropped tagged parent row without
// concatenating large snapshots or adding a provider round trip.
const REVERT_REQUEST_PAIR_SQL = `WITH requested_revert AS (
  ${X_IDENTITY_REQUEST_SELECT_SQL}
),
paired_parent_id AS MATERIALIZED (
SELECT parent.id FROM requested_revert AS child
JOIN x_identity_requests AS parent ON parent.id = child.parent_request_id
WHERE child.request_type = 'revert_merge'
  AND (${REVERT_PARENT_PAIR_KEY_SAFE_SQL})
  AND trim(child.parent_request_id, ?) <> ''
  AND (
    typeof(child.revert_deadline_at) = 'integer'
    OR (typeof(child.revert_deadline_at) = 'real'
      AND child.revert_deadline_at <= 1.7976931348623157e308
      AND (child.revert_deadline_at >= 9223372036854775808.0
        OR child.revert_deadline_at = CAST(child.revert_deadline_at AS INTEGER)))
  )
  AND child.revert_deadline_at > 0
  AND child.revert_deadline_at >= ?
  LIMIT 1
)
SELECT 'request' AS row_kind,
  CASE WHEN ${REVERT_PARENT_PAIR_KEY_SAFE_SQL} THEN 1 ELSE 0 END AS pair_key_safe,
  EXISTS(SELECT 1 FROM paired_parent_id) AS pair_parent_present,
  child.* FROM requested_revert AS child
UNION ALL
SELECT 'parent' AS row_kind, 1 AS pair_key_safe, 1 AS pair_parent_present,
  ${X_IDENTITY_REQUEST_COLUMNS.map((column) => `parent.${column}`).join(", ")}
FROM paired_parent_id AS paired
JOIN x_identity_requests AS parent ON parent.id = paired.id
LIMIT 2`;

type RevertRequestPairRow = MergeRequestRow & {
  row_kind: "request" | "parent";
  pair_key_safe: 0 | 1;
  pair_parent_present: 0 | 1;
};

type RevertRequestPair = {
  request: MergeRequestRow | null;
  parentRequest: MergeRequestRow | null;
  parentKeySafe: boolean;
};

function unavailableReceipt(): Error {
  return new Error("x_identity_receipt_unavailable");
}

function ownReceiptValue(candidate: unknown, key: PropertyKey): unknown {
  if (!candidate || typeof candidate !== "object") throw unavailableReceipt();
  const field = Object.getOwnPropertyDescriptor(candidate, key);
  if (!field || !Object.hasOwn(field, "value")) throw unavailableReceipt();
  return field.value;
}

function snapshotReceiptRows(result: unknown): unknown[] {
  if (ownReceiptValue(result, "success") !== true) throw unavailableReceipt();
  const rows = ownReceiptValue(result, "results");
  if (!Array.isArray(rows)) throw unavailableReceipt();
  const length = ownReceiptValue(rows, "length");
  if (typeof length !== "number" || !Number.isInteger(length) || length < 0 || length > 2) {
    throw unavailableReceipt();
  }
  // No iteration or indexed access on untrusted provider arrays.
  const copy: unknown[] = [];
  for (let i = 0; i < length; i++) copy.push(ownReceiptValue(rows, String(i)));
  return copy;
}

function snapshotXIdentityRequestRow(candidate: unknown): MergeRequestRow {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw unavailableReceipt();
  }
  // Project only SQL-selected scalar fields, preserving legacy scalar values.
  const entries = X_IDENTITY_REQUEST_COLUMNS.map((column) => {
    const value = ownReceiptValue(candidate, column);
    if (value !== null && typeof value !== "string" && typeof value !== "number") {
      throw unavailableReceipt();
    }
    return [column, value] as const;
  });
  const row = Object.fromEntries(entries) as MergeRequestRow;
  if (typeof row.id !== "string") throw unavailableReceipt();
  return row;
}

function snapshotRevertRequestPair(
  result: unknown,
  id: string,
): RevertRequestPair {
  let request: MergeRequestRow | null = null;
  let parentRequest: MergeRequestRow | null = null;
  let parentKeySafe = false;
  let parentPresent = false;
  for (const candidate of snapshotReceiptRows(result)) {
    const kind = ownReceiptValue(candidate, "row_kind");
    const keySafe = ownReceiptValue(candidate, "pair_key_safe");
    if (keySafe !== 0 && keySafe !== 1) throw unavailableReceipt();
    const present = ownReceiptValue(candidate, "pair_parent_present");
    if (present !== 0 && present !== 1) throw unavailableReceipt();
    const row = snapshotXIdentityRequestRow(candidate);
    if (kind === "request" && request === null && row.id === id) {
      request = row;
      parentKeySafe = keySafe === 1;
      parentPresent = present === 1;
    } else if (kind === "parent" && parentRequest === null && keySafe === 1 && present === 1) {
      parentRequest = row;
    } else throw unavailableReceipt();
  }
  if (parentKeySafe && (typeof request?.parent_request_id !== "string" || /[^ -~]/.test(request.parent_request_id))) {
    throw unavailableReceipt();
  }
  if (parentPresent !== (parentRequest !== null)) throw unavailableReceipt();
  if (parentRequest && (!request || !parentKeySafe || parentRequest.id !== request.parent_request_id)) {
    throw unavailableReceipt();
  }
  return { request, parentRequest, parentKeySafe };
}

function snapshotSingleRequest(candidate: unknown, id: string): MergeRequestRow | null {
  if (candidate === null) return null;
  const row = snapshotXIdentityRequestRow(candidate);
  if (row.id !== id) throw unavailableReceipt();
  return row;
}

function snapshotXIdentityIds(result: unknown, source: string, target: string): Set<string> {
  const ids = new Set<string>();
  for (const candidate of snapshotReceiptRows(result)) {
    if (Array.isArray(candidate)) throw unavailableReceipt();
    const id = ownReceiptValue(candidate, "id");
    if (typeof id !== "string" || (id !== source && id !== target) || ids.has(id)) {
      throw unavailableReceipt();
    }
    ids.add(id);
  }
  return ids;
}

async function loadRevertRequestPair(
  rawDb: D1Database,
  id: string,
  lookupStartedAt: number,
): Promise<RevertRequestPair> {
  // Separate tagged rows avoid wrapping two legacy snapshots in a single
  // potentially oversized D1 string. Each row retains the existing projection.
  const result = await rawDb.prepare(REVERT_REQUEST_PAIR_SQL)
    .bind(id, REVERT_PARENT_TRIM_CHARS, lookupStartedAt)
    .all<RevertRequestPairRow>();
  return snapshotRevertRequestPair(result, id);
}

async function loadXIdentityRequest(
  rawDb: D1Database,
  id: string,
): Promise<MergeRequestRow | null> {
  const row = await rawDb
    .prepare(X_IDENTITY_REQUEST_SELECT_SQL)
    .bind(id)
    .first<MergeRequestRow>();
  return snapshotSingleRequest(row, id);
}

// Only the canonical, non-pending status literals may appear in a conflict
// response. SQLite text affinity alone does not enforce the Drizzle enum.
function requestStatusConflictMessage(status: unknown): string {
  switch (status) {
    case "approved":
    case "rejected":
    case "done":
    case "cancelled":
      return `status=${status} は変更できません。`;
    default:
      return "状態不明の申請は変更できません。";
  }
}

async function handleRequestDecision(
  c: Context<AppEnv>,
  requestType: "merge" | "revert_merge",
  status: "approved" | "rejected",
): Promise<Response> {
  const body = await parseJsonBody(c, AdminXIdMergeDecisionBodySchema, { optional: true });
  if (!body.ok) return body.response;

  const id = (c.req.param("id") ?? "").trim();
  if (!id) return fail(c, 400, "申請 ID が必要です。");

  const current = await loadXIdentityRequest(c.env.DB, id);
  if (!current || current.request_type !== requestType) {
    return fail(c, 404, "対象の申請が見つかりません。");
  }
  if (current.status !== "pending") {
    return fail(c, 409, requestStatusConflictMessage(current.status));
  }

  const db = c.get("db");
  const { authUserId, actorXUserId } = actorContext(c);
  const now = Math.floor(Date.now() / 1000);
  const decisionFields = buildXIdentityDecisionFields({
    decidedByAuthUserId: authUserId,
    decisionReason: status === "approved" ? "X ID統合申請を承認" : "X ID統合申請を却下",
    decidedAt: now,
  });
  const after = { ...current, status, updated_at: now, ...decisionFields };

  try {
    await mutateWithAudit(db, {
      mutationStatements: [
        db.run(sql`
          UPDATE x_identity_requests
          SET status = ${status},
              updated_at = ${now},
              decided_by_auth_user_id = ${decisionFields.decided_by_auth_user_id},
              decision_reason = ${decisionFields.decision_reason},
              decided_at = ${decisionFields.decided_at}
          WHERE id = ${id}
            AND ${expectedRowCondition({ expectedCurrent: { ...current } })}
        `),
      ],
      expectedMutationChanges: [1],
      preloaded: auditPreloaded(c),
      callerQueryCount: 4,
      audits: [
        {
          table_name: "x_identity_requests",
          target_id: id,
          operation: "UPDATE",
          before: current,
          after,
          actor_user_id: authUserId,
          actor_x_user_id: actorXUserId,
          reason: status === "approved" ? "X ID申請を承認" : "X ID申請を却下",
          context: "x-id-merge:request",
          retention_class: "long_audit",
        },
      ],
    });
  } catch {
    logMergeDiagnostic("[MIG-0644] setRequestStatus atomic mutation failed");
    return fail(c, 409, ATOMIC_FAILURE);
  }

  return respond(c, 200, {
    ok: true,
    id,
    message: status === "approved" ? "承認しました。" : "却下しました。",
  });
}

function mapMergeExecutionFailure(
  c: Context<AppEnv>,
  id: string,
  cause: unknown,
  fallbackMessage: string,
): Response {
  let visibilityUnavailable = false;
  try {
    visibilityUnavailable = cause instanceof VisibilityBucketUnavailableError;
  } catch {
    // Untrusted Proxy traps are treated as unknown provider failures.
  }
  if (visibilityUnavailable) {
    return fail(c, 503, VISIBILITY_BUCKET_UNAVAILABLE, id);
  }

  const knownMessage = knownMergeDomainErrorMessage(cause);
  if (knownMessage !== null) {
    return fail(c, 409, knownMessage, id);
  }
  logMergeDiagnostic("[MIG-0644] xid merge operation failed");
  return fail(c, 409, fallbackMessage, id);
}

export const adminXIdMergeRoutes = new Hono<AppEnv>();

// Keep D1 / provider exception details out of responses and operational logs.
adminXIdMergeRoutes.onError((_error, c) => fail(c, 503, PREFLIGHT_FAILED));
adminXIdMergeRoutes.use("*", onlyMutating(costGuardMiddleware("xid_links")));

// SA-092 createXIdMergeRequest (4 pre-reads before strict actor-X audit validation)
adminXIdMergeRoutes.post("/", async (c) => {
  const body = await parseJsonBody(c, AdminXIdMergeCreateBodySchema);
  if (!body.ok) return body.response;

  const sourceXUserId = normalizeXId(String(body.data.from_x_user_id ?? ""));
  const targetXUserId = normalizeXId(String(body.data.to_x_user_id ?? ""));
  const shapeError = validateXIdentityRequestShape({
    requestType: "merge",
    sourceXUserId,
    targetXUserId,
  });
  if (shapeError) return fail(c, 400, shapeError);

  const existingResult = await c.env.DB
    .prepare("SELECT id FROM x_users WHERE id IN (?, ?) LIMIT 2")
    .bind(sourceXUserId, targetXUserId)
    .all<{ id: string }>();
  const existingIds = snapshotXIdentityIds(existingResult, sourceXUserId, targetXUserId);
  if (!existingIds.has(sourceXUserId)) {
    return fail(c, 404, `統合元 @${sourceXUserId} が見つかりません。`);
  }
  if (!existingIds.has(targetXUserId)) {
    return fail(c, 404, `統合先 @${targetXUserId} が見つかりません。`);
  }

  const db = c.get("db");
  const { authUserId, actorXUserId } = actorContext(c);
  const now = Math.floor(Date.now() / 1000);
  const id = generateId("xmerge");
  const row = {
    id,
    request_type: "merge" as const,
    requested_by_auth_user_id: authUserId,
    requested_x_id: null,
    source_x_user_id: sourceXUserId,
    target_x_user_id: targetXUserId,
    parent_request_id: null,
    restore_snapshot_json: null,
    revert_deadline_at: null,
    status: "pending" as const,
    requested_at: now,
    updated_at: now,
  };

  try {
    await mutateWithAudit(db, {
      mutationStatements: [
        db.run(sql`
          INSERT INTO x_identity_requests (
            id, request_type, requested_by_auth_user_id, requested_x_id,
            source_x_user_id, target_x_user_id, parent_request_id,
            restore_snapshot_json, revert_deadline_at, status,
            requested_at, updated_at
          ) VALUES (
            ${row.id}, ${row.request_type}, ${row.requested_by_auth_user_id}, ${row.requested_x_id},
            ${row.source_x_user_id}, ${row.target_x_user_id}, ${row.parent_request_id},
            ${row.restore_snapshot_json}, ${row.revert_deadline_at}, ${row.status},
            ${row.requested_at}, ${row.updated_at}
          )
        `),
      ],
      expectedMutationChanges: [1],
      preloaded: auditPreloaded(c),
      callerQueryCount: 4,
      audits: [
        {
          table_name: "x_identity_requests",
          target_id: id,
          operation: "CREATE",
          before: null,
          after: row,
          actor_user_id: authUserId,
          actor_x_user_id: actorXUserId,
          reason: "管理者がX ID統合申請を作成",
          context: "x-id-merge:request",
          retention_class: "long_audit",
        },
      ],
    });
  } catch {
    logMergeDiagnostic("[MIG-0644] createXIdMergeRequest atomic mutation failed");
    return fail(c, 409, ATOMIC_FAILURE);
  }

  return respond(c, 200, { ok: true, id, message: "X ID 統合申請を作成しました。" });
});

// SA-097 approveXIdMergeRevert
adminXIdMergeRoutes.post("/reverts/:id/approve", async (c) => {
  const body = await parseJsonBody(c, AdminXIdMergeConfirmBodySchema, { optional: true });
  if (!body.ok) return body.response;

  const id = (c.req.param("id") ?? "").trim();
  const confirm = String(body.data.confirm ?? "").trim();
  if (!id) return fail(c, 400, "申請 ID が必要です。");
  if (confirm !== "REVERT") return fail(c, 400, "確認文字列 REVERT が必要です。");

  const lookupStartedAt = Math.floor(Date.now() / 1000);
  const { request, parentRequest: preloadedParent, parentKeySafe } = await loadRevertRequestPair(
    c.env.DB, id, lookupStartedAt,
  );
  if (!request || request.request_type !== "revert_merge") {
    return fail(c, 404, "差し戻し申請が見つかりません。");
  }

  const now = Math.floor(Date.now() / 1000);
  const shapeError = validateXIdentityRequestShape({
    requestType: "revert_merge",
    parentRequestId: request.parent_request_id,
    restoreSnapshotJson: request.restore_snapshot_json,
    revertDeadlineAt: request.revert_deadline_at,
  });
  if (shapeError) return fail(c, 400, shapeError);
  if (!isRevertDeadlineOpen(request.revert_deadline_at, now)) {
    return fail(c, 400, "統合の差し戻し期限を過ぎています。");
  }

  // A backwards wall-clock adjustment can make a row valid at the
  // authoritative post-read deadline check even if SQL skipped its parent.
  // Retain the original lookup in that exceptional case, and for raw keys
  // whose decoded spelling is not proven lossless by the paired SQL receipt.
  const parentRequest = preloadedParent ?? (
    !parentKeySafe || (request.revert_deadline_at !== null && request.revert_deadline_at < lookupStartedAt)
      ? await loadXIdentityRequest(c.env.DB, request.parent_request_id!)
      : null
  );
  if (!parentRequest) return fail(c, 404, "親統合申請が見つかりません。");
  if (!parentRequest.restore_snapshot_json) {
    return fail(c, 400, "親統合申請に差し戻し用snapshotがありません。");
  }

  const db = c.get("db");

  const { authUserId } = actorContext(c);
  try {
    const counts = await restoreApprovedXIdMergeRevertRequest(
      db,
      {
        request,
        parentRequest,
        actorAuthUserId: authUserId,
        preloaded: auditPreloaded(c),
      },
      xIdMergeHostFor(c),
    );
    const totalRestored = Object.values(counts).reduce((sum, value) => sum + value, 0);
    return respond(c, 200, {
      ok: true,
      id,
      message: `X ID統合を差し戻しました（${totalRestored}件復元）。`,
    });
  } catch (cause) {
    return mapMergeExecutionFailure(c, id, cause, REVERT_FAILURE);
  }
});

// SA-095 rejectXIdMergeRevert
adminXIdMergeRoutes.post("/reverts/:id/reject", (c) =>
  handleRequestDecision(c, "revert_merge", "rejected"),
);

// SA-093 approveXIdMergeRequest
adminXIdMergeRoutes.post("/:id/approve", (c) =>
  handleRequestDecision(c, "merge", "approved"),
);

// SA-094 rejectXIdMergeRequest
adminXIdMergeRoutes.post("/:id/reject", (c) =>
  handleRequestDecision(c, "merge", "rejected"),
);

// SA-096 executeXIdMergeRequest
adminXIdMergeRoutes.post("/:id/execute", async (c) => {
  const body = await parseJsonBody(c, AdminXIdMergeConfirmBodySchema, { optional: true });
  if (!body.ok) return body.response;

  const id = (c.req.param("id") ?? "").trim();
  const confirm = String(body.data.confirm ?? "").trim();
  if (!id) return fail(c, 400, "申請 ID が必要です。");
  if (confirm !== "MERGE") return fail(c, 400, "確認文字列 MERGE が必要です。");

  const request = await loadXIdentityRequest(c.env.DB, id);
  if (!request || request.request_type !== "merge") {
    return fail(c, 404, "統合申請が見つかりません。");
  }

  const shapeError = validateXIdentityRequestShape({
    requestType: "merge",
    sourceXUserId: request.source_x_user_id,
    targetXUserId: request.target_x_user_id,
  });
  if (shapeError) return fail(c, 400, shapeError);

  const db = c.get("db");
  const { authUserId } = actorContext(c);
  try {
    const result = await executeApprovedXIdMergeRequest(
      db,
      {
        request,
        actorAuthUserId: authUserId,
        preloaded: auditPreloaded(c),
      },
      xIdMergeHostFor(c),
    );
    const totalUpdated = Object.values(result.counts).reduce((sum, value) => sum + value, 0);
    return respond(c, 200, {
      ok: true,
      id,
      message: `@${request.source_x_user_id} → @${request.target_x_user_id} に統合しました（${totalUpdated}件更新）。`,
    });
  } catch (cause) {
    return mapMergeExecutionFailure(c, id, cause, EXECUTE_FAILURE);
  }
});
