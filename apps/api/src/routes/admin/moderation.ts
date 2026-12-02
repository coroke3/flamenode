/**
 * MIG-0603 U02b: staged SA-043/044 moderation case mutation plans.
 * Not a router or authorization boundary. The future host must supply
 * normalized input, server-generated ID/time, the authorized actor and
 * fresh rows, enforce all guards and execute the complete audited batch.
 * Do not register in the active Hono router.
 */
import { and, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { videoModerationCases } from "@flamenode/db/schema";
import type { ModerationCaseType, ModerationCaseResolutionStatus } from "@flamenode/domain/admin";
import type { ServerCoreDb } from "@flamenode/server-core/db";
import type { WriteAuditLogInput } from "@flamenode/server-core/audit/types";
import { expectedRowCondition } from "@flamenode/server-core/audit/expectedRowCondition";
import { buildInsertOpenModerationCaseStatement, type ModerationCaseRow } from "@flamenode/server-core/moderation/openCases";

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
