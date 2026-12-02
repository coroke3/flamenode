/**
 * MIG-0603 U02b: staged SA-043/044 moderation case mutation plans.
 * Not a router or authorization boundary. The future host must supply
 * normalized input, server-generated ID/time, the authorized actor and
 * fresh rows, enforce all guards and execute the complete audited batch.
 * Do not register in the active Hono router.
 */
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { videoModerationCases, videos } from "@flamenode/db/schema";
import { validateVideoPublicEligibility, type SessionUserLike } from "@flamenode/domain/video";
import type { ModerationCaseType, ModerationCaseResolutionStatus } from "@flamenode/domain/admin";
import type { ServerCoreDb } from "../db.ts";
import type { WriteAuditLogInput } from "../audit/types.ts";
import { expectedRowCondition } from "../audit/expectedRowCondition.ts";
import { buildInsertOpenModerationCaseStatement, type ModerationCaseRow } from "./openCases.ts";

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
  if (!current || current.id !== input.caseId) {
    return { kind: "rejected", message: "case が見つかりません。" };
  }
  if (current.status !== "open") {
    return current.status === input.status
      ? { kind: "unchanged", message: "case は既にこの状態です。" }
      : { kind: "rejected", message: `status=${current.status} は更新対象外です。` };
  }
  const before = { ...current };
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
  const target = (await db.select({
    video: videos,
    duplicateOpen: sql<number>`CASE WHEN EXISTS (
      SELECT 1 FROM "video_moderation_cases"
      WHERE "video_id" = ${input.videoId} AND "case_type" = ${input.caseType} AND "status" = 'open'
    ) THEN 1 ELSE 0 END`,
  }).from(videos).where(eq(videos.id, input.videoId)).limit(1))[0];
  if (!target) return { kind: "rejected", message: "対象作品が見つかりません。" };
  if (target.video.id !== input.videoId ||
      (target.duplicateOpen !== 0 && target.duplicateOpen !== 1)) {
    throw new Error("moderation_create_preflight_invalid_receipt");
  }
  if (target.duplicateOpen === 1) {
    return { kind: "rejected", message: "同じ種類の open case が既に存在します。既存 case を更新してください。" };
  }
  return moderationTarget(target.video, input.nextVideoStatus);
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
  const target = (await db.select({ current: videoModerationCases, video: videos })
    .from(videoModerationCases)
    .leftJoin(videos, and(
      eq(videos.id, videoModerationCases.video_id),
      eq(videoModerationCases.status, "open"),
    ))
    .where(eq(videoModerationCases.id, input.caseId)).limit(1))[0];
  if (!target) return { kind: "rejected", message: "case が見つかりません。" };
  const current = target.current;
  if (current.id !== input.caseId) throw new Error("moderation_resolution_preflight_invalid_receipt");
  if (current.status !== "open") {
    return current.status === input.status
      ? { kind: "unchanged", message: "case は既にこの状態です。" }
      : { kind: "rejected", message: `status=${current.status} は更新対象外です。` };
  }
  if (!target.video) return { kind: "rejected", message: "対象作品が見つかりません。" };
  if (target.video.id !== current.video_id) throw new Error("moderation_resolution_preflight_invalid_receipt");
  const result = moderationTarget(target.video, input.nextVideoStatus);
  return result.kind === "ready" ? { ...result, current } : result;
}
