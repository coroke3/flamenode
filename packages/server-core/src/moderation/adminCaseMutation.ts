/**
 * MIG-0603 U02b: staged SA-043/044 moderation case mutation plans.
 * Not a router or authorization boundary. The future host must supply
 * normalized input, server-generated ID/time, the authorized actor and
 * fresh rows, enforce all guards and execute the complete audited batch.
 * Do not register in the active Hono router.
 */
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { videoModerationCases, videos } from "@flamenode/db/schema";
import { validateVideoPublicEligibility, type SessionUserLike } from "@flamenode/domain/video";
import type { ModerationCaseType, ModerationCaseResolutionStatus } from "@flamenode/domain/admin";
import type { ServerCoreDb } from "../db.ts";
import type { WriteAuditLogInput } from "../audit/types.ts";
import { expectedRowCondition } from "../audit/expectedRowCondition.ts";
import { buildInsertOpenModerationCaseStatement, type ModerationCaseRow } from "./openCases.ts";

// Full-row CAS iterates the supplied snapshot's own keys. Never allow a
// partial adapter receipt to silently omit a predicate or an audit field.
// Both schema tables use scalar TEXT / INTEGER / REAL columns.
const MODERATION_CASE_COLUMNS = Object.keys(getTableColumns(videoModerationCases));
const MODERATION_VIDEO_COLUMNS = Object.keys(getTableColumns(videos));

function moderationReceiptField(row: unknown, key: string, error: string): unknown {
  if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error(error);
  const property = Object.getOwnPropertyDescriptor(row, key);
  if (!property || !Object.hasOwn(property, "value")) throw new Error(error);
  return property.value;
}

function singleModerationReceipt(rows: unknown, error: string): object | null {
  if (!Array.isArray(rows)) throw new Error(error);
  // Capture the cardinality once. Invalid array-like length receipts cannot
  // be interpreted as either an empty result or a single authorized row.
  const length = rows.length;
  if (length !== 0 && length !== 1) throw new Error(error);
  if (length === 0) return null;
  const item = Object.getOwnPropertyDescriptor(rows, "0");
  if (!item || !Object.hasOwn(item, "value") || typeof item.value !== "object" ||
      item.value === null || Array.isArray(item.value)) throw new Error(error);
  return item.value;
}

function snapshotModerationRow<T>(row: unknown, columns: readonly string[], error: string): T {
  const entries = columns.map(key => {
    const value = moderationReceiptField(row, key, error);
    if (value !== null && typeof value !== "string" &&
        !(typeof value === "number" && Number.isFinite(value))) throw new Error(error);
    return [key, value] as const;
  });
  // Ignore unknown adapter metadata; keep all canonical columns in schema
  // order and prevent accidental later mutation of the authenticated snapshot.
  return Object.freeze(Object.fromEntries(entries)) as unknown as T;
}

type ModerationMutationPlan = {
  statements: BatchItem<"sqlite">[];
  expectedChanges: (number | null)[];
  audits: WriteAuditLogInput[];
};

/** The existing open-case helper denies duplicate open rows at commit time,
 * even before the optional partial unique index is installed. */
export function planAdminModerationCreate(
  db: ServerCoreDb,
  input: {
    caseId: string;
    videoId: string;
    caseType: ModerationCaseType;
    publicReason: string;
    privateNote: string;
    dueAt: number | null;
    relatedXUserId: string | null;
    actorUserId: string;
    now: number;
  },
): ModerationMutationPlan {
  const after: ModerationCaseRow = {
    id: input.caseId, video_id: input.videoId, case_type: input.caseType, status: "open",
    public_reason: input.publicReason || null, private_note: input.privateNote || null,
    due_at: input.dueAt, locked_until: null, attempt_count: 0,
    related_x_user_id: input.relatedXUserId, created_by_user_id: input.actorUserId,
    resolved_by_user_id: null, created_at: input.now, resolved_at: null,
  };
  return {
    statements: [buildInsertOpenModerationCaseStatement(db, after)],
    expectedChanges: [1],
    audits: [{
      table_name: "video_moderation_cases", target_id: after.id, operation: "CREATE",
      after: { ...after }, actor_user_id: input.actorUserId, retention_class: "long_audit",
      context: "admin_moderation_create", reason: input.publicReason || "運営確認ケースの作成",
      strict: true,
    }],
  };
}

type ModerationResolutionPlan =
  | { kind: "mutation"; plan: ModerationMutationPlan }
  | { kind: "unchanged" | "rejected"; message: string };

/** Plan only an open case. A terminal case with the same status is a
 * read-only no-op; it must not change notes, visibility or audit state.
 * CAS protects the entire pre-read case snapshot, not just its status. */
export function planAdminModerationResolution(
  db: ServerCoreDb,
  current: ModerationCaseRow | null,
  input: {
    caseId: string;
    status: ModerationCaseResolutionStatus;
    privateNote: string;
    actorUserId: string;
    now: number;
  },
): ModerationResolutionPlan {
  const error = "moderation_resolution_plan_invalid_receipt";
  if (!current || moderationReceiptField(current, "id", error) !== input.caseId) {
    return { kind: "rejected", message: "case が見つかりません。" };
  }
  const status = moderationReceiptField(current, "status", error);
  if (typeof status !== "string") throw new Error(error);
  if (status !== "open") {
    return status === input.status
      ? { kind: "unchanged", message: "case は既にこの状態です。" }
      : { kind: "rejected", message: `status=${status} は更新対象外です。` };
  }
  const before = snapshotModerationRow<ModerationCaseRow>(current, MODERATION_CASE_COLUMNS, error);
  // Bind the complete CAS row to the identity/state already checked above.
  if (before.id !== input.caseId || before.status !== status) throw new Error(error);
  const after: ModerationCaseRow = {
    ...before, status: input.status,
    private_note: input.privateNote || before.private_note,
    resolved_by_user_id: input.actorUserId, resolved_at: input.now,
  };
  return { kind: "mutation", plan: {
    statements: [db.update(videoModerationCases).set({
      status: after.status, private_note: after.private_note,
      resolved_by_user_id: after.resolved_by_user_id, resolved_at: after.resolved_at,
    }).where(and(
      eq(videoModerationCases.id, before.id),
      expectedRowCondition({ expectedCurrent: before }),
    )!)],
    expectedChanges: [1],
    audits: [{
      table_name: "video_moderation_cases", target_id: before.id, operation: "UPDATE",
      before: { ...before }, after: { ...after }, actor_user_id: input.actorUserId,
      retention_class: "long_audit", context: "admin_moderation_update",
      reason: input.privateNote || `ケース状態を ${input.status} に変更`, strict: true,
    }],
  } };
}

type ModerationVideoRow = typeof videos.$inferSelect;
type ModerationPreflightRejected = { kind: "rejected"; message: string };
type ModerationPreflightReady = {
  kind: "ready"; video: ModerationVideoRow; visibilityChanged: boolean;
};

/** Caller must first complete Origin, session, identity/ToS and the
 * action-specific CostGuard. The role recheck below is defense-in-depth,
 * not a durable grant. Neither function executes or authorizes a mutation.
 * No route is mounted; full-row/actor bounds and commit-time assertions,
 * rebuild/notification planning and provider acceptance remain separate.
 */
function moderationTarget(
  video: ModerationVideoRow, nextVideoStatus: string | null,
): ModerationPreflightReady | ModerationPreflightRejected {
  if (nextVideoStatus) {
    const eligibility = validateVideoPublicEligibility(video, nextVideoStatus);
    if (!eligibility.ok) return { kind: "rejected", message: eligibility.message };
  }
  return {
    kind: "ready", video,
    visibilityChanged: Boolean(nextVideoStatus && nextVideoStatus !== video.visibility_status),
  };
}

/** SA-043: one statement for exact video and duplicate-open observation.
 * CURRENT checks missing video before duplicate case, then eligibility.
 * The conditional INSERT still must recheck duplicate-open at commit.
 */
export async function loadAdminModerationCreatePreflight(
  db: ServerCoreDb,
  user: SessionUserLike,
  input: { videoId: string; caseType: ModerationCaseType; nextVideoStatus: string | null },
): Promise<ModerationPreflightReady | ModerationPreflightRejected> {
  if (user.role !== "admin") return { kind: "rejected", message: "管理者権限が必要です。" };
  const error = "moderation_create_preflight_invalid_receipt";
  // Bind the duplicate-open lookup and eligibility decision to the same
  // normalized request. A host must not reuse/mutate it during this read.
  const { videoId, caseType, nextVideoStatus } = input;
  const rows = await db.select({
    video: videos,
    duplicateOpen: sql<number>`CASE WHEN EXISTS (
      SELECT 1 FROM "video_moderation_cases"
      WHERE "video_id" = ${videoId} AND "case_type" = ${caseType} AND "status" = 'open'
    ) THEN 1 ELSE 0 END`,
  }).from(videos).where(eq(videos.id, videoId)).limit(1);
  if (input.videoId !== videoId || input.caseType !== caseType ||
      input.nextVideoStatus !== nextVideoStatus) {
    throw new Error("moderation_create_preflight_input_changed");
  }
  const target = singleModerationReceipt(rows, error);
  if (!target) return { kind: "rejected", message: "対象作品が見つかりません。" };
  const video = moderationReceiptField(target, "video", error);
  const duplicateOpen = moderationReceiptField(target, "duplicateOpen", error);
  if (moderationReceiptField(video, "id", error) !== videoId ||
      (duplicateOpen !== 0 && duplicateOpen !== 1)) throw new Error(error);
  if (duplicateOpen === 1) {
    return { kind: "rejected", message: "同じ種類の open case が既に存在します。既存 case を更新してください。" };
  }
  const snapshot = snapshotModerationRow<ModerationVideoRow>(video, MODERATION_VIDEO_COLUMNS, error);
  if (snapshot.id !== videoId) throw new Error(error);
  return moderationTarget(snapshot, nextVideoStatus);
}

/** SA-044: one statement for case and its video only while open.
 * The LEFT JOIN must not hide an orphan or a terminal case. CURRENT's
 * same-terminal no-op and other-terminal rejection precede video lookup
 * and eligibility. A ready snapshot still requires the full case CAS.
 */
export async function loadAdminModerationResolutionPreflight(
  db: ServerCoreDb,
  user: SessionUserLike,
  input: { caseId: string; status: ModerationCaseResolutionStatus; nextVideoStatus: string | null },
): Promise<(ModerationPreflightReady & { current: ModerationCaseRow }) |
  ModerationPreflightRejected | { kind: "unchanged"; message: string }> {
  if (user.role !== "admin") return { kind: "rejected", message: "管理者権限が必要です。" };
  const error = "moderation_resolution_preflight_invalid_receipt";
  const { caseId, status: requestedStatus, nextVideoStatus } = input;
  const rows = await db.select({ current: videoModerationCases, video: videos })
    .from(videoModerationCases)
    .leftJoin(videos, and(
      eq(videos.id, videoModerationCases.video_id),
      eq(videoModerationCases.status, "open"),
    ))
    .where(eq(videoModerationCases.id, caseId)).limit(1);
  if (input.caseId !== caseId || input.status !== requestedStatus ||
      input.nextVideoStatus !== nextVideoStatus) {
    throw new Error("moderation_resolution_preflight_input_changed");
  }
  const target = singleModerationReceipt(rows, error);
  if (!target) return { kind: "rejected", message: "case が見つかりません。" };
  const current = moderationReceiptField(target, "current", error);
  if (moderationReceiptField(current, "id", error) !== caseId) throw new Error(error);
  const status = moderationReceiptField(current, "status", error);
  if (typeof status !== "string") throw new Error(error);
  if (status !== "open") {
    return status === requestedStatus
      ? { kind: "unchanged", message: "case は既にこの状態です。" }
      : { kind: "rejected", message: `status=${status} は更新対象外です。` };
  }
  const video = moderationReceiptField(target, "video", error);
  if (video === null) return { kind: "rejected", message: "対象作品が見つかりません。" };
  const videoId = moderationReceiptField(current, "video_id", error);
  if (typeof videoId !== "string" || moderationReceiptField(video, "id", error) !== videoId) {
    throw new Error(error);
  }
  const currentSnapshot = snapshotModerationRow<ModerationCaseRow>(current, MODERATION_CASE_COLUMNS, error);
  const videoSnapshot = snapshotModerationRow<ModerationVideoRow>(video, MODERATION_VIDEO_COLUMNS, error);
  if (currentSnapshot.id !== caseId || currentSnapshot.status !== status ||
      currentSnapshot.video_id !== videoId || videoSnapshot.id !== videoId) throw new Error(error);
  const result = moderationTarget(videoSnapshot, nextVideoStatus);
  return result.kind === "ready" ? { ...result, current: currentSnapshot } : result;
}
