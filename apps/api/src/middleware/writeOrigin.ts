/**
 * MIG-0602 U01: write origin guard + admin permission middleware.
 *
 * Mirrors the CURRENT write guard for the Hono API surface:
 *   - origin: src/lib/auth/writeOriginGuard.ts + src/lib/auth/origin.ts
 *   - admin:  src/lib/auth/writeGuard.ts (evaluateWriteIdentity, requiredRole "admin")
 *   - status mapping: src/lib/admin/spreadsheet/guard.ts writeGuardHttpStatus
 *
 * Evaluation order (early deny, same as CURRENT writeGuard):
 *   1. Origin verification (env load failure -> 503 origin_verification_unavailable;
 *      Origin header mismatch -> 403 invalid_origin)
 *   2. Authentication (no resolved session user -> 401 unauthenticated)
 *   3. Identity: banned -> tos_required -> tos_reaccept_required -> forbidden
 *      (evaluateWriteIdentity from @flamenode/domain/admin, requiredRole "admin")
 *
 * TOS state (is_tos_accepted / terms_reaccept_required) is not carried by the
 * MIG-0608 SessionUser; it is read from D1 in the same authoritative way as
 * CURRENT's getCurrentUser (users row + latest published major terms),
 * fail-closed on error or missing row. CostGuard (operation_mode /
 * disabled_features) is not part of U01 and stays with the mutation units.
 *
 * The middleware expects sessionMiddleware (MIG-0608) to have run first,
 * setting the "user" request variable.
 */
import {
  evaluateActiveXWriteAccess,
  evaluateWriteIdentity,
  type WriteFeatureKey,
} from "@flamenode/domain/admin";
import type { Context, Next } from "hono";
import type { D1DatabaseLike, SessionUser } from "../auth/session.ts";
import { actorSnapshotFromRow, type ActorSnapshotRow } from "@flamenode/server-core/audit/logger";
import { MAX_SINGLE_ROW_LIMIT } from "../lib/limits.ts";
import {
  compactWriteFeatureListSql,
  COMPACT_COST_GUARD_MODE_SQL,
  COMPACT_COST_GUARD_EXCEPTION_UNTIL_SQL,
  compactAuditSettingSql,
  evaluateCostGuardSnapshot,
  loadCostGuardSettingsRow,
  type CostGuardRow,
  type CostGuardSnapshot,
} from "./costGuard.ts";

export type WriteGuardDenyReason =
  | "origin_verification_unavailable"
  | "invalid_origin"
  | "unauthenticated"
  | "database_unavailable"
  | "db_unavailable"
  | "banned"
  | "tos_required"
  | "tos_reaccept_required"
  | "forbidden"
  | "active_x_required"
  | "active_x_rejected"
  | "active_x_not_approved";

export type WriteGuardOutcome =
  | { ok: true; user: SessionUser }
  | { ok: false; status: 401 | 403 | 503; reason: WriteGuardDenyReason };

/**
 * Same Japanese messages as CURRENT src/lib/auth/writeGuard.ts MESSAGES (deny()).
 * Origin reasons have no CURRENT message (Next enforces origin for Server
 * Actions; requireSameOriginWrite returns only an error code), so they carry none.
 */
export const WRITE_GUARD_MESSAGES: Readonly<Record<string, string>> = {
  unauthenticated: "ログインが必要です。",
  db_unavailable: "DB に接続できません。",
  banned: "現在、このアカウントは利用停止中です。",
  tos_required: "利用規約への同意が必要です。",
  tos_reaccept_required: "利用規約の最新版に再同意してください。",
  maintenance_mode:
    "現在、書き込みを一時停止しています (コストガード)。しばらく時間をおいてからお試しください。",
  cost_guard_blocked: "現在、この機能の書き込みは一時的に無効化されています。",
  forbidden: "この操作を実行する権限がありません。",
  active_x_required: "X ID を選択してから操作してください。",
  active_x_rejected:
    "選択中の X ID は却下されています。別の X ID を選択してください。",
  active_x_not_approved: "承認済みの X ID が必要です。",
};

/** Deny response: JSON body + "Cache-Control: private, no-store" (C-2). */
export function writeGuardDenyResponse(
  c: Context,
  reason: string,
  status: 401 | 403 | 503,
): Response {
  c.header("Content-Type", "application/json");
  c.header("Cache-Control", "private, no-store");
  return c.body(writeGuardDenyBody(reason), status);
}

/** JSON deny body:{ok:false, reason, message?} (message as CURRENT deny()). */
export function writeGuardDenyBody(reason: string): string {
  const message = WRITE_GUARD_MESSAGES[reason];
  return JSON.stringify(
    message === undefined
      ? { ok: false, reason }
      : { ok: false, reason, message },
  );
}

export type WriteRequiredRole = "admin" | null;

/** Bounds for the approved linked X ID list folded into the user read. */
export const MAX_APPROVED_X_IDS = 100;
/** Historical JS string-length limit (UTF-16 code units, despite the name).
 * Keep existing acceptance for legacy Unicode IDs until their policy is coordinated. */
export const MAX_APPROVED_X_IDS_JSON_BYTES = 8192;
/** Valid UTF-8 uses at most 3 bytes per UTF-16 code unit. This SQL receipt cap
 * cannot reject any JSON string that passed the existing JS length check. */
const MAX_APPROVED_X_IDS_JSON_PROJECTION_BYTES = 3 * MAX_APPROVED_X_IDS_JSON_BYTES;
const APPROVED_X_RECEIPT_CHUNK_BYTES = 512;

/** Large SQL receipts use an ASCII hex envelope to bound replacement-character
 * expansion during decoding. Ordinary receipts stay plain. */
function decodeApprovedXIdsReceipt(raw: string): string {
  if (!raw.startsWith("~")) return raw;
  if (raw.length > 1 + 2 * MAX_APPROVED_X_IDS_JSON_PROJECTION_BYTES) {
    throw new Error("approved_x_ids_too_large");
  }
  const hex = raw.slice(1);
  if (!hex.length || hex.length % 2 !== 0 || /[^0-9A-F]/.test(hex)) {
    throw new Error("approved_x_ids_invalid_receipt");
  }
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const buffer = new Uint8Array(APPROVED_X_RECEIPT_CHUNK_BYTES);
  const parts: string[] = [];
  let units = 0;
  const nibble = (code: number) => code <= 57 ? code - 48 : code - 55;
  for (let offset = 0; offset < hex.length; offset += APPROVED_X_RECEIPT_CHUNK_BYTES * 2) {
    const n = Math.min(APPROVED_X_RECEIPT_CHUNK_BYTES, (hex.length - offset) / 2);
    for (let i = 0; i < n; i++) {
      buffer[i] = (nibble(hex.charCodeAt(offset + 2 * i)) << 4)
        | nibble(hex.charCodeAt(offset + 2 * i + 1));
    }
    const part = decoder.decode(buffer.subarray(0, n), { stream: offset + 2 * n < hex.length });
    units += part.length;
    if (units > MAX_APPROVED_X_IDS_JSON_BYTES) throw new Error("approved_x_ids_too_large");
    parts.push(part);
  }
  return parts.join("");
}

/** CURRENT WriteGuardOptions.requireActiveXId / requireApprovedActiveXId. */
export type WriteActiveXOptions = {
  requireActiveXId?: boolean;
  requireApprovedActiveXId?: boolean;
};

export type ActiveXRow = {
  activeXId: string | null;
  approvalStatus: string | null;
  approvedXIds: string[];
};

/**
 * CURRENT evaluateActiveXWriteAccess (domain) on the values the guard read.
 * Denials are HTTP 403 (CURRENT writeGuardHttpStatus default) and are applied
 * AFTER CostGuard to keep CURRENT order (identity -> CostGuard -> active X).
 */
export function evaluateActiveXAccess(
  options: WriteActiveXOptions,
  row: ActiveXRow,
) {
  return evaluateActiveXWriteAccess({
    requireActiveXId: options.requireActiveXId === true,
    requireApprovedActiveXId: options.requireApprovedActiveXId === true,
    activeXId: row.activeXId,
    approvalStatus: row.approvalStatus,
    approvedXIds: row.approvedXIds,
  });
}

export type OriginChecker = (originHeader: string | null) => boolean;

/**
 * Pure, framework-neutral guard core. Kept separate from the Hono adapter so
 * the deny matrix is unit-testable without an app or D1.
 */
export async function evaluateAdminWriteGuard(options: {
  user: SessionUser | null;
  hasDb: boolean;
  originOk: boolean;
  /** CURRENT: loadEnv 失敗 (origin_verification_unavailable) */
  originUnavailable?: boolean;
  /** C-1: session could not be resolved (D1 error or missing binding with a token). */
  sessionUnavailable?: boolean;
  /**
   * CURRENT WriteGuardOptions.requiredRole: "admin" (default here) or none
   * (null = any authenticated user; banned / TOS checks still apply).
   */
  requiredRole?: WriteRequiredRole;
  loadTosState?: () => Promise<{ is_tos_accepted: number; terms_reaccept_required: number } | null>;
}): Promise<WriteGuardOutcome> {
  if (options.originUnavailable) {
    return { ok: false, status: 503, reason: "origin_verification_unavailable" };
  }
  if (!options.originOk) {
    return { ok: false, status: 403, reason: "invalid_origin" };
  }
  if (options.sessionUnavailable) {
    // CURRENT: CurrentUserUnavailableError -> 503 with error.code.
    return { ok: false, status: 503, reason: "database_unavailable" };
  }
  if (!options.user) {
    return { ok: false, status: 401, reason: "unauthenticated" };
  }
  if (!options.hasDb) {
    return { ok: false, status: 503, reason: "db_unavailable" };
  }
  const requiredRole: WriteRequiredRole =
    options.requiredRole === undefined ? "admin" : options.requiredRole;
  let tos: { is_tos_accepted: number; terms_reaccept_required: number } | null;
  try {
    tos = options.loadTosState ? await options.loadTosState() : null;
  } catch {
    return { ok: false, status: 503, reason: "db_unavailable" };
  }
  if (!tos) {
    // CURRENT getCurrentUser: a session whose user row is gone is unauthenticated.
    return { ok: false, status: 401, reason: "unauthenticated" };
  }
  const identityDeny = evaluateWriteIdentity(
    {
      role: options.user.role,
      is_banned: options.user.is_banned,
      is_tos_accepted: tos.is_tos_accepted,
      terms_reaccept_required: tos.terms_reaccept_required,
    },
    requiredRole === "admin" ? "admin" : undefined,
  );
  if (identityDeny) {
    return {
      ok: false,
      status: 403,
      reason: identityDeny,
    };
  }
  return { ok: true, user: options.user };
}

/**
 * Reads the TOS state CURRENT derives for a user:
 *   - is_tos_accepted from the user row
 *   - terms_reaccept_required = 1 only when the latest published major terms
 *     exist, is_tos_accepted = 1, and neither the accepted-terms mirror nor
 *     any user_tos_consents row covers that major (or a newer major).
 *     No published major terms -> 0 (mirrors termsReacceptRequiredValue).
 * Returns null when the user row is missing (deleted while session lives).
 */
export async function loadTosState(
  db: D1DatabaseLike,
  userId: string,
  activeX: WriteActiveXOptions | undefined = undefined,
  includeCostGuardSettings = false,
  deferActiveXReceiptFailure = false,
  submittedSlotEventId?: string,
): Promise<{
  is_tos_accepted: number;
  terms_reaccept_required: number;
  actor_snapshot_json: string;
  approved_actor_x_user_id: string | null;
  active_x: ActiveXRow | null;
  active_x_receipt_unavailable?: true;
  cost_guard_settings?: CostGuardRow | null;
  submitted_slot_staff_json?: string | null;
} | null> {
  const needActive = Boolean(
    activeX?.requireActiveXId || activeX?.requireApprovedActiveXId,
  );
  // Folded into the same user read (no extra D1 query): approval_status of
  // the active X (users.active_x_user_id LEFT JOIN x_users) and, for
  // requireApprovedActiveXId, the approved linked X IDs as a JSON array
  // (CURRENT getApprovedXIds = x_user_account_links INNER JOIN x_users
  // WHERE approval_status = 'approved', distinct).
  // The guard distinguishes only NULL, approved, rejected, and other values.
  // Emit only fixed ASCII categories (no arbitrary or malformed TEXT bytes).
  // Bound the approval receipt to 12 UTF-8 bytes. Retain a single leading
  // UTF-8 BOM and a following NUL when the raw bytes prove an exact status
  // or a NUL-terminated status. Do not normalize to approved/rejected in
  // SQL: BOM-preserving/stripping and NUL-preserving/truncating provider
  // decoders must retain their own comparison semantics.
  const activeXColumns = !needActive
    ? ""
    : `,
         CASE
           WHEN x."approval_status" IS NULL THEN NULL
           WHEN typeof(x."approval_status") = 'text' THEN
             CASE substr(CAST(x."approval_status" AS BLOB), 1,
               CASE WHEN substr(CAST(x."approval_status" AS BLOB), 1, 3) = X'EFBBBF' THEN 12 ELSE 9 END)
               WHEN CAST('approved' AS BLOB) THEN 'approved'
               WHEN CAST('rejected' AS BLOB) THEN 'rejected'
               WHEN CAST('approved' || char(0) AS BLOB) THEN 'approved' || char(0)
               WHEN CAST('rejected' || char(0) AS BLOB) THEN 'rejected' || char(0)
               WHEN CAST(char(65279) || 'approved' AS BLOB) THEN char(65279) || 'approved'
               WHEN CAST(char(65279) || 'rejected' AS BLOB) THEN char(65279) || 'rejected'
               WHEN CAST(char(65279) || 'approved' || char(0) AS BLOB) THEN char(65279) || 'approved' || char(0)
               WHEN CAST(char(65279) || 'rejected' || char(0) AS BLOB) THEN char(65279) || 'rejected' || char(0)
               ELSE '!'
             END
           ELSE '!'
         END AS x_approval_status${
           activeX?.requireApprovedActiveXId
             ? `,
         (WITH approved AS NOT MATERIALIZED (
            SELECT CASE
                     WHEN typeof(x_user_id) = 'text' AND length(CAST(x_user_id AS BLOB)) > ${MAX_APPROVED_X_IDS_JSON_PROJECTION_BYTES}
                       THEN NULL
                     -- JSON1 may interpret a BLOB as JSONB, including a string.
                     -- Never let a non-TEXT persisted link become a string ID.
                     WHEN typeof(x_user_id) = 'blob' THEN NULL
                     ELSE x_user_id END AS x_user_id,
                   CASE
                     WHEN typeof(x_user_id) = 'text' AND length(CAST(x_user_id AS BLOB)) > ${MAX_APPROVED_X_IDS_JSON_PROJECTION_BYTES}
                       THEN 1 ELSE 0 END AS oversized
              FROM (SELECT DISTINCT l."x_user_id" AS x_user_id
                      FROM "x_user_account_links" l
                      INNER JOIN "x_users" ax ON ax."id" = l."x_user_id"
                     WHERE l."auth_user_id" = u."id" AND ax."approval_status" = 'approved'
                     LIMIT ${MAX_APPROVED_X_IDS})
         ), receipt AS MATERIALIZED (SELECT CASE
           WHEN COALESCE(MAX(receipt_bytes), 2) > ${MAX_APPROVED_X_IDS_JSON_PROJECTION_BYTES} THEN '!'
           ELSE json_group_array(CASE WHEN receipt_bytes <= ${MAX_APPROVED_X_IDS_JSON_PROJECTION_BYTES}
             THEN x_user_id ELSE NULL END)
         END AS value FROM (
           SELECT x_user_id,
                  SUM(CASE WHEN oversized = 1 THEN ${MAX_APPROVED_X_IDS_JSON_PROJECTION_BYTES} + 1
                    ELSE length(CAST(json_quote(x_user_id) AS BLOB)) + 1 END) OVER ()
                    + 1 AS receipt_bytes
             FROM approved
         )) SELECT CASE WHEN length(CAST(value AS BLOB)) <= ${MAX_APPROVED_X_IDS_JSON_BYTES} THEN value
              WHEN length(value) > ${MAX_APPROVED_X_IDS_JSON_BYTES} THEN '!'
              ELSE '~' || hex(CAST(value AS BLOB)) END FROM receipt) AS approved_x_ids_json`
             : ""
         }`;
  const costGuardColumns = includeCostGuardSettings
    ? `,
         s."id" AS cost_guard_settings_id,
         ${COMPACT_COST_GUARD_MODE_SQL} AS cost_guard_operation_mode,
         ${compactWriteFeatureListSql('s."disabled_features_json"')} AS cost_guard_disabled_features_json,
         ${COMPACT_COST_GUARD_EXCEPTION_UNTIL_SQL} AS cost_guard_exception_until,
         ${compactWriteFeatureListSql('s."cost_guard_exception_features_json"')} AS cost_guard_exception_features_json,
         ${compactAuditSettingSql("audit_normal_retention_days")} AS cost_guard_audit_normal_retention_days,
         ${compactAuditSettingSql("audit_restorable_retention_days")} AS cost_guard_audit_restorable_retention_days,
         ${compactAuditSettingSql("audit_long_retention_days")} AS cost_guard_audit_long_retention_days,
         ${compactAuditSettingSql("audit_max_payload_bytes")} AS cost_guard_audit_max_payload_bytes,
         ${compactAuditSettingSql("audit_compact_after_days")} AS cost_guard_audit_compact_after_days`
    : "";
  const costGuardJoin = includeCostGuardSettings
    ? `LEFT JOIN "system_settings" s ON s."id" = 'default'`
    : "";
  // SA-056/057 authorize staff before the single target snapshot read.
  const submittedSlotStaffColumn = submittedSlotEventId === undefined ? "" : `,
         (SELECT json_group_array(json_object(
           'permission_preset', staff.permission_preset,
           'custom_permission_keys_json', staff.custom_permission_keys_json
         )) FROM (
           SELECT es.permission_preset, es.custom_permission_keys_json
           FROM event_staff es
           JOIN x_user_account_links l ON l.x_user_id = es.x_user_id
           JOIN x_users linked_x ON linked_x.id = l.x_user_id
           WHERE es.event_id = ? AND l.auth_user_id = u.id
             AND linked_x.approval_status = 'approved'
           ORDER BY es.x_user_id ASC
           LIMIT 101
         ) staff) AS submitted_slot_staff_json`;
  // Normalize the already strict numeric ToS flag in SQL; never transfer a
  // malformed large value. Reuse one latest-major row in the
  // correlated CASE; the derived SELECT avoids a materialized CTE and keeps
  // the existing ordering and non-NULL predicate. CURRENT and Personal read
  // treat a selected major with published_at=0 as no reaccept requirement;
  // test after LIMIT 1 so an older negative timestamp cannot replace it.
  // actorSnapshotFromRow prefers a nonempty X icon over the user image.
  // Do not transfer a shadowed fallback image. TEXT length (rather than BLOB
  // length) conservatively keeps the fallback for leading-NUL legacy text.
  // A leading BOM alone or immediately followed by NUL can also decode to
  // empty under a BOM-stripping / NUL-prefix decoder. Retain the exact
  // fallback in those cases; never normalize either source image.
  const row = await db
    .prepare(
      `SELECT
         CASE WHEN typeof(u."is_tos_accepted") IN ('integer', 'real')
                    AND u."is_tos_accepted" = 1 THEN 1 ELSE 0 END AS is_tos_accepted,
         CASE WHEN u."is_tos_accepted" = 1 THEN COALESCE((
           SELECT CASE WHEN required_major."published_at" <> 0 AND NOT (
             EXISTS (
               SELECT 1 FROM "terms_versions" accepted_terms
               WHERE accepted_terms."id" = u."accepted_terms_version_id"
                 AND accepted_terms."published_at" IS NOT NULL
                 AND (
                   accepted_terms."id" = required_major."id"
                   OR accepted_terms."published_at" > required_major."published_at"
                 )
             )
             OR EXISTS (
               SELECT 1 FROM "user_tos_consents" consent
               INNER JOIN "terms_versions" consent_terms
                 ON consent_terms."id" = consent."terms_version_id"
               WHERE consent."user_id" = u."id"
                 AND consent_terms."published_at" IS NOT NULL
                 AND (
                   consent_terms."id" = required_major."id"
                   OR consent_terms."published_at" > required_major."published_at"
                 )
             )
           ) THEN 1 ELSE 0 END
           FROM (
             SELECT "id", "published_at" FROM "terms_versions"
             WHERE "severity" = 'major' AND "published_at" IS NOT NULL
             ORDER BY "published_at" DESC, "updated_at" DESC
             LIMIT ${MAX_SINGLE_ROW_LIMIT}
           ) required_major
         ), 0) ELSE 0 END AS terms_reaccept_required,
         u."discord_id" AS discord_id, u."name" AS discord_name,
         u."active_x_user_id" AS active_x_user_id,
         CASE WHEN typeof(x."icon_url") = 'text' AND length(x."icon_url") > 0
           AND (substr(CAST(x."icon_url" AS BLOB), 1, 3) <> X'EFBBBF'
             OR (length(CAST(x."icon_url" AS BLOB)) > 3
               AND substr(CAST(x."icon_url" AS BLOB), 4, 1) <> X'00'))
           THEN NULL ELSE u."image" END AS user_image,
         x."x_name" AS x_name, x."icon_url" AS x_icon_url,
         CASE
           WHEN u."active_x_user_id" IS NOT NULL
             AND typeof(u."active_x_user_id") = 'text'
             AND length(trim(u."active_x_user_id")) > 0
             AND EXISTS (
               SELECT 1 FROM "x_user_account_links" l
               INNER JOIN "x_users" ax ON ax."id" = l."x_user_id"
               WHERE l."auth_user_id" = u."id"
                 AND lower(l."x_user_id") = lower(u."active_x_user_id")
                 AND ax."approval_status" = 'approved'
             )
           THEN 1 ELSE 0
         END AS active_x_approved_link${activeXColumns}${costGuardColumns}${submittedSlotStaffColumn}
       FROM "user" u
       LEFT JOIN "x_users" x ON x."id" = u."active_x_user_id"
       ${costGuardJoin}
       WHERE u."id" = ?
       LIMIT ${MAX_SINGLE_ROW_LIMIT}`,
    )
    .bind(...(submittedSlotEventId === undefined ? [] : [submittedSlotEventId]), userId)
    .first<
      {
        is_tos_accepted: number | null;
        terms_reaccept_required: number | null;
        x_approval_status?: string | null;
        approved_x_ids_json?: string | null;
        active_x_approved_link?: number | null;
        cost_guard_settings_id?: string | null;
        cost_guard_operation_mode?: string | null;
        cost_guard_disabled_features_json?: string | null;
        cost_guard_exception_until?: number | null;
        cost_guard_exception_features_json?: string | null;
        cost_guard_audit_normal_retention_days?: number | null;
        cost_guard_audit_restorable_retention_days?: number | null;
        cost_guard_audit_long_retention_days?: number | null;
        cost_guard_audit_max_payload_bytes?: number | null;
        cost_guard_audit_compact_after_days?: number | null;
        submitted_slot_staff_json?: string | null;
      } & ActorSnapshotRow
    >();

  if (!row) return null;
  let approvedXIds: string[] = [];
  let activeXReceiptUnavailable = false;
  try {
    if (row.approved_x_ids_json) {
      // The SQL marker means the receipt was already too large to be accepted.
      // Keep the existing JS code-unit check for all other values; no legacy ID
      // is rejected solely because its UTF-8 encoding is longer than 8192 bytes.
      const receipt = decodeApprovedXIdsReceipt(row.approved_x_ids_json);
      if (receipt === "!" || receipt.length > MAX_APPROVED_X_IDS_JSON_BYTES) {
        throw new Error("approved_x_ids_too_large");
      }
      const parsed: unknown = JSON.parse(receipt);
      approvedXIds = Array.isArray(parsed)
        ? parsed.filter((v): v is string => typeof v === "string")
        : [];
    }
  } catch (error) {
    if (!deferActiveXReceiptFailure) throw error;
    // A returned receipt is not a failed identity read. Preserve CURRENT's
    // identity -> CostGuard -> Active X failure ordering without retrying D1.
    activeXReceiptUnavailable = true;
  }
  const approvedActorXUserId =
    row.active_x_approved_link === 1 &&
    typeof row.active_x_user_id === "string" &&
    row.active_x_user_id.trim().length > 0
      ? row.active_x_user_id
      : null;
  return {
    ...(activeXReceiptUnavailable ? { active_x_receipt_unavailable: true as const } : {}),
    active_x: needActive
      ? {
          activeXId: row.active_x_user_id ?? null,
          approvalStatus: row.x_approval_status ?? null,
          approvedXIds,
        }
      : null,
    is_tos_accepted: row.is_tos_accepted === 1 ? 1 : 0,
    terms_reaccept_required: row.terms_reaccept_required === 1 ? 1 : 0,
    // Same user row the audit actor snapshot needs: saves a second D1 read
    // (ZERO_1102 S3: at most 3 pre-reads).
    actor_snapshot_json: JSON.stringify(actorSnapshotFromRow(row)),
    approved_actor_x_user_id: approvedActorXUserId,
    ...(submittedSlotEventId === undefined ? {} : { submitted_slot_staff_json: row.submitted_slot_staff_json }),
    ...(includeCostGuardSettings
      ? {
          cost_guard_settings: row.cost_guard_settings_id == null
            ? null
            : {
                operation_mode: row.cost_guard_operation_mode ?? null,
                disabled_features_json: row.cost_guard_disabled_features_json ?? null,
                cost_guard_exception_until: row.cost_guard_exception_until ?? null,
                cost_guard_exception_features_json: row.cost_guard_exception_features_json ?? null,
                audit_normal_retention_days: row.cost_guard_audit_normal_retention_days,
                audit_restorable_retention_days: row.cost_guard_audit_restorable_retention_days,
                audit_long_retention_days: row.cost_guard_audit_long_retention_days,
                audit_max_payload_bytes: row.cost_guard_audit_max_payload_bytes,
                audit_compact_after_days: row.cost_guard_audit_compact_after_days,
              } as CostGuardRow,
        }
      : {}),
  };
}

/**
 * Same rules as src/lib/auth/origin.ts configuredHttpOrigin (no Next imports
 * there either; mirrored here for the Hono boundary).
 */
function configuredHttpOrigin(
  value: string | null | undefined,
  options: { allowLoopback?: boolean } = {},
): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new Error("SITE_URL_MISSING");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("SITE_URL_INVALID_ORIGIN");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    throw new Error("SITE_URL_INVALID_ORIGIN");
  }
  const hostname = url.hostname.toLowerCase();
  if (
    !options.allowLoopback &&
    (hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]")
  ) {
    throw new Error("SITE_URL_LOCALHOST_FORBIDDEN");
  }
  return url.origin;
}

function requestHasSameOrigin(
  originHeader: string | null,
  configuredOrigin: string,
): boolean {
  if (!originHeader) return false;
  try {
    return (
      configuredHttpOrigin(originHeader, { allowLoopback: true }) ===
      configuredOrigin
    );
  } catch {
    return false;
  }
}

export type WriteGuardMiddlewareOptions = {
  /**
   * Loads the configured application origin (CURRENT: env.NEXT_PUBLIC_SITE_URL).
   * Throwing (or returning null) means origin verification is unavailable
   * (CURRENT: 503 origin_verification_unavailable).
   */
  loadSiteUrl: () => string | null;
  /**
   * Hono boundary: true only when env.FLAMENODE_LOCAL_PREVIEW === "1".
   * Never derived from NODE_ENV (CURRENT also allows NODE_ENV !== "production";
   * the Hono boundary is intentionally stricter).
   */
  allowLocalPreview: () => boolean;
  /** Default "admin" (CURRENT requireAdminWrite). null = any authenticated user. */
  requiredRole?: WriteRequiredRole;
  /**
   * CURRENT requireActiveXId / requireApprovedActiveXId. Decided from the same
   * user read (no extra D1 query). Requires the CostGuard `feature`: the guard
   * evaluates CostGuard then active X itself (CURRENT order), so the check
   * cannot be skipped by forgetting costGuardMiddleware.
   */
  activeX?: WriteActiveXOptions & { feature: WriteFeatureKey };
  /** Include the approved linked staff snapshot for this submitted-slot event. */
  submittedSlotEventId?: string;
  /** S3 slot writes require one admission read on any successful path. */
  requireCombinedAdmission?: boolean;
};

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Apply a write-side middleware (origin / writeGuard / CostGuard) only to
 * mutating methods, so future admin GET reads mounted under the same router
 * are not blocked by write-only checks (they mount their own read guard).
 */
export function onlyMutating<M extends (c: Context, next: Next) => Promise<Response | void>>(
  middleware: M,
): (c: Context, next: Next) => Promise<Response | void> {
  return (c, next) =>
    SAFE_METHODS.has(c.req.method.toUpperCase()) ? next() : middleware(c, next);
}

/** Pure origin verification (no D1): CURRENT requireSameOriginWrite. */
function checkOrigin(
  c: Context,
  options: WriteGuardMiddlewareOptions,
): { originUnavailable: boolean; originOk: boolean } {
  let configuredOrigin: string | null = null;
  let originUnavailable = false;
  try {
    // CURRENT: getEnvAsync() throws when NEXT_PUBLIC_SITE_URL is missing,
    // which requireSameOriginWrite surfaces as 503 origin_verification_unavailable.
    configuredOrigin = configuredHttpOrigin(options.loadSiteUrl(), {
      allowLoopback: options.allowLocalPreview(),
    });
  } catch {
    originUnavailable = true;
  }
  const originOk =
    !originUnavailable &&
    configuredOrigin !== null &&
    requestHasSameOrigin(c.req.header("Origin") ?? null, configuredOrigin);
  return { originUnavailable, originOk };
}

/**
 * Origin-only middleware to mount BEFORE session resolution so a cross-origin
 * request never costs a D1 read (CURRENT checks origin first). Same 503/403
 * bodies as writeGuardMiddleware; writeGuardMiddleware repeats the (pure)
 * check so it stays safe when mounted alone.
 */
export function originGuardMiddleware(options: WriteGuardMiddlewareOptions) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const { originUnavailable, originOk } = checkOrigin(c, options);
    if (originUnavailable) {
      return writeGuardDenyResponse(c, "origin_verification_unavailable", 503);
    }
    if (!originOk) return writeGuardDenyResponse(c, "invalid_origin", 403);
    await next();
  };
}

/**
 * Hono middleware factory. Run after sessionMiddleware. Reads the "user"
 * variable, the D1 binding ("DB"), and the site URL per request.
 */
export function writeGuardMiddleware(options: WriteGuardMiddlewareOptions) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const { originUnavailable, originOk } = checkOrigin(c, options);

    const user = c.get("user") as SessionUser | null;
    const sessionUnavailable = c.get("sessionState") === "unavailable";
    let db: D1DatabaseLike | undefined;
    // Resolve Origin and identity first; neither should consult a failing D1 binding.
    if (!originUnavailable && originOk && !sessionUnavailable && user) {
      try {
        db = (c.env as { DB?: D1DatabaseLike } | undefined)?.DB;
      } catch {
        // Fixed-code denial only: the thrown provider error is not logged/serialized.
        return writeGuardDenyResponse(c, "db_unavailable", 503);
      }
    }

    let actorSnapshotJson: string | undefined;
    let approvedActorXUserId: string | null = null;
    let activeXRow: ActiveXRow | null = null;
    let activeXReceiptUnavailable = false;
    let costGuardSnapshot: CostGuardSnapshot | undefined;
    let costGuardFallbackNeeded = false;
    let submittedSlotStaffJson: string | null | undefined;
    const outcome = await evaluateAdminWriteGuard({
      user,
      hasDb: db !== undefined,
      originOk,
      originUnavailable,
      sessionUnavailable,
      requiredRole: options.requiredRole,
      loadTosState:
        user && db
          ? async () => {
              try {
                // Successful writes get a fresh request-local admission snapshot:
                // identity/ToS/actor and the default CostGuard/audit row share one D1 read.
                const state = await loadTosState(db, user.id, options.activeX, true, true, options.submittedSlotEventId);
                actorSnapshotJson = state?.actor_snapshot_json;
                approvedActorXUserId = state?.approved_actor_x_user_id ?? null;
                activeXRow = state?.active_x ?? null;
                activeXReceiptUnavailable = state?.active_x_receipt_unavailable === true;
                costGuardSnapshot = { row: state?.cost_guard_settings ?? null };
                submittedSlotStaffJson = state?.submitted_slot_staff_json;
                return state;
              } catch (error) {
                if (options.requireCombinedAdmission) throw error;
                // Preserve the original failure classes. Re-read ToS alone first;
                // if that fails, evaluateAdminWriteGuard returns db_unavailable.
                const state = await loadTosState(db, user.id, options.activeX, false, true);
                actorSnapshotJson = state?.actor_snapshot_json;
                approvedActorXUserId = state?.approved_actor_x_user_id ?? null;
                activeXRow = state?.active_x ?? null;
                activeXReceiptUnavailable = state?.active_x_receipt_unavailable === true;
                // Defer the CostGuard fallback until identity has passed below;
                // CURRENT does not evaluate CostGuard after a banned/ToS denial.
                costGuardFallbackNeeded = true;
                return state;
              }
            }
          : undefined,
    });
    if (!outcome.ok) {
      return writeGuardDenyResponse(c, outcome.reason, outcome.status);
    }
    if (options.submittedSlotEventId !== undefined) {
      if (typeof submittedSlotStaffJson !== "string") return writeGuardDenyResponse(c, "db_unavailable", 503);
      c.set("submittedSlotStaff", { eventId: options.submittedSlotEventId, staffJson: submittedSlotStaffJson });
    }
    if (costGuardFallbackNeeded && db) {
      // The joined read failed, but the canonical ToS read succeeded. Now
      // classify a CostGuard provider failure separately, after identity.
      try {
        costGuardSnapshot = {
          row: await loadCostGuardSettingsRow(db as unknown as D1Database),
        };
      } catch {
        costGuardSnapshot = { row: null, unavailable: true };
      }
    }
    const admissionSnapshot = costGuardSnapshot ?? { row: null, unavailable: true };
    c.set("costGuardSnapshot", admissionSnapshot);
    // Active X (fail closed, independent of whether costGuardMiddleware is
    // mounted): CURRENT order identity -> CostGuard -> active X is evaluated
    // here, so an activeX route can never skip the check.
    const activeXState = activeXRow as ActiveXRow | null;
    if (options.activeX) {
      const feature = options.activeX.feature;
      if (!feature || !activeXState || !db) {
        return writeGuardDenyResponse(c, "cost_guard_blocked", 503);
      }
      const cost = evaluateCostGuardSnapshot(admissionSnapshot, feature);
      if (cost.denied) return writeGuardDenyResponse(c, cost.denied, 503);
      if (activeXReceiptUnavailable) {
        return writeGuardDenyResponse(c, "db_unavailable", 503);
      }
      if (cost.auditSettings) c.set("auditSettings", cost.auditSettings);
      // Only the exact evaluated feature may reuse this successful decision.
      c.set("costGuardSnapshot", { ...admissionSnapshot, evaluatedFeature: feature });
      c.set("costGuardEvaluated", true);
      const activeXDeny = evaluateActiveXAccess(options.activeX, activeXState);
      if (activeXDeny) return writeGuardDenyResponse(c, activeXDeny, 403);
      c.set("activeX", {
        activeXId: activeXState.activeXId,
        approvedXIds: activeXState.approvedXIds,
      });
    }
    // Consumed by mutateWithAudit as the audit actor snapshot (no extra read).
    if (user && actorSnapshotJson !== undefined) {
      c.set("actorSnapshotJsonById", { [user.id]: actorSnapshotJson });
    }
    if (user) {
      c.set("approvedActorXUserId", approvedActorXUserId);
    }
    await next();
  };
}
