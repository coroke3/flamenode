/**
 * MIG-0650 U03bf: UNMOUNTED SA-085 atomic D1 execution adapter.
 *
 * Not a route, authorizer, or transport policy. Only a trusted Hono host that
 * has completed origin/session/admin/TOS/CostGuard checks, canonical D1 reads,
 * and assembleAdminVideoMemberAtomicPlan may call this function.
 * One strict audit + member/chapter/metadata/JSON1 rebuild Queue D1 batch is
 * committed by the shared executor. Queue wakes are postcommit only.
 *
 * Importing this module alone never performs a mutation or registers a route.
 */
import type { ServerCoreDb } from "../db.ts";
import type { SQLWrapper } from "drizzle-orm";
import type { QueueWakeHostLoader, QueueWakeHost } from "../ports.ts";
import {
  mutateWithAudit,
  planAtomicAuditMutationBudget,
  type AtomicAuditMutationInput,
} from "../audit/mutate.ts";
import {
  isValidPreloadedActorSnapshotJson,
  type PreloadedAuditContext,
} from "../audit/logger.ts";
import { D1_MAX_BATCH_QUERIES } from "../audit/mutateBudget.ts";
import type { AdminMemberAtomicAssembly } from "./adminMemberAtomicAssembly.ts";

export type AdminMemberAtomicExecutionInput = {
  assembly: AdminMemberAtomicAssembly;
  /** Both identifiers must come from the authorized guard and target SELECT. */
  videoId: string;
  actorUserId: string;
  /** Actual logical D1 reads already charged by this invocation. Never guess. */
  callerQueryCount: number;
  /** CostGuard settings and actor snapshots already read by the write guard. */
  preloaded: PreloadedAuditContext;
};

function invalid(): never {
  throw new RangeError("video_admin_member_atomic_execution_invalid");
}

function nullWakeHost(): QueueWakeHost {
  return {
    readEnv: () => null,
    readWaitUntil: () => null,
    readKv: () => null,
  };
}

/**
 * Verify the authenticated execution boundary before calling mutateWithAudit.
 * This is a pure check: it does not prepare audit entries or execute D1.
 */
export function prepareAdminMemberAtomicExecution(
  input: AdminMemberAtomicExecutionInput,
): AtomicAuditMutationInput | null {
  const { assembly, videoId, actorUserId, callerQueryCount, preloaded } = input;
  const noOp = assembly?.noOp;
  const actorSnapshots = preloaded?.actorSnapshotJsonById;
  if (
    typeof videoId !== "string" || !videoId ||
    typeof actorUserId !== "string" || !actorUserId ||
    !Number.isSafeInteger(callerQueryCount) || callerQueryCount < 0 ||
    !assembly || !assembly.plan || !assembly.queue ||
    // A truthy string such as "false" must never masquerade as a confirmed
    // no-op: that would return committed:false without executing a write.
    typeof noOp !== "boolean" ||
    !Array.isArray(assembly.plan.statements) ||
    !Array.isArray(assembly.plan.expectedChanges) ||
    !Array.isArray(assembly.plan.audits) ||
    !Array.isArray(assembly.queue.statements) ||
    !Array.isArray(assembly.queue.expectedChanges) ||
    !Array.isArray(assembly.targets) ||
    // Even a no-op must not be acknowledged with a forged/missing guard actor.
    !preloaded?.settings ||
    !actorSnapshots || typeof actorSnapshots !== "object" || Array.isArray(actorSnapshots) ||
    !Object.prototype.hasOwnProperty.call(actorSnapshots, actorUserId) ||
    !isValidPreloadedActorSnapshotJson(actorSnapshots[actorUserId])
  ) invalid();

  const { plan, queue } = assembly;
  // Snapshot dense projections once so validation, suffix checks, budget
  // checks, and execution all observe the exact same elements (no double-read).
  const planStatements = Array.from(plan.statements);
  const planExpectedChanges = Array.from(plan.expectedChanges);
  const planAudits = Array.from(plan.audits);
  const queueStatements = Array.from(queue.statements);
  const queueExpectedChanges = Array.from(queue.expectedChanges);
  const targets = Array.from(assembly.targets);
  if (
    planStatements.some(statement => statement == null) ||
    planExpectedChanges.some(expected =>
      expected !== null &&
      (!Number.isSafeInteger(expected) || expected < 0)
    ) ||
    planAudits.some(audit =>
      !audit || typeof audit !== "object" || Array.isArray(audit)
    ) ||
    queueStatements.some(statement => statement == null) ||
    queueExpectedChanges.some(expected =>
      !Number.isSafeInteger(expected) || expected < 0
    ) ||
    targets.some(target =>
      !target || typeof target.targetType !== "string" || !target.targetType ||
      typeof target.targetId !== "string" || !target.targetId
    )
  ) invalid();

  if (
    planStatements.length !== planExpectedChanges.length ||
    queueStatements.length !== queueExpectedChanges.length ||
    !Number.isSafeInteger(queue.acceptedTargetCount) ||
    queue.acceptedTargetCount < 0 ||
    queue.acceptedTargetCount !== targets.length
  ) invalid();

  if (noOp) {
    if (
      planStatements.length || planAudits.length ||
      queueStatements.length || queue.acceptedTargetCount ||
      targets.length || assembly.budget !== null
    ) invalid();
    // No-op bypasses mutateWithAudit, so enforce the invocation-level
    // D1 read ceiling here as well. Real requests meter each SELECT; a
    // forged or miscounted no-op cannot silently evade this final guard.
    if (callerQueryCount > D1_MAX_BATCH_QUERIES) {
      throw new RangeError("video_admin_member_atomic_execution_budget_exceeded");
    }
    return null;
  }

  if (
    !planStatements.length || !planAudits.length ||
    !assembly.budget?.withinLimit ||
    planAudits.some(audit =>
      audit.strict !== true ||
      audit.actor_user_id !== actorUserId ||
      audit.target_id !== videoId
    ) ||
    // The canonical assembler creates a nonempty member/metadata plan
    // BEFORE appending Queue statements. A Queue-only suffix is not a save:
    // it must not produce strict member audit evidence or a Queue wake.
    queueStatements.length >= planStatements.length ||
    // The queue batch must remain the final segment of the SAME write plan.
    queueStatements.some((statement, i) =>
      planStatements[planStatements.length - queueStatements.length + i] !== statement ||
      planExpectedChanges[planExpectedChanges.length - queueExpectedChanges.length + i] !==
        queueExpectedChanges[i]
    ) ||
    (queue.acceptedTargetCount > 0) !== (queueStatements.length > 0) ||
    (targets.length > 0) !== (queue.acceptedTargetCount > 0)
  ) invalid();

  const atomic: AtomicAuditMutationInput = {
    mutationStatements: planStatements,
    expectedMutationChanges: planExpectedChanges,
    audits: planAudits,
    preloaded,
    callerQueryCount,
    ...(queueStatements.length > 0
      ? { staticRebuildWakeSource: "admin" as const }
      : {}),
  };
  // Do not trust the planning-stage 18-query reserve as an execution budget.
  // The host provides its measured request-local D1 reads and the real audit
  // executor accounts for preloaded settings/actor snapshots consistently.
  if (!planAtomicAuditMutationBudget(atomic).withinLimit) {
    throw new RangeError("video_admin_member_atomic_execution_budget_exceeded");
  }
  return atomic;
}

/**
 * Only called after the trusted Hono host has authorized and assembled the
 * canonical save. The route is intentionally NOT mounted yet.
 */
export async function executeAdminMemberAtomicCandidate(
  db: ServerCoreDb,
  input: AdminMemberAtomicExecutionInput,
  loadWakeHost?: QueueWakeHostLoader,
  options: { rebindReadOnlyPlan?: boolean } = {},
): Promise<{ committed: boolean; auditIds: string[] }> {
  const atomic = prepareAdminMemberAtomicExecution(input);
  if (!atomic) return { committed: false, auditIds: [] };
  if (atomic.staticRebuildWakeSource && !loadWakeHost) invalid();

  // A successful D1 commit must never be converted into a 500 merely because
  // the host fails to read its optional after-commit Queue dispatch binding.
  const safeWakeHost: QueueWakeHostLoader | undefined = loadWakeHost
    ? async () => {
        try {
          return await loadWakeHost();
        } catch {
          return nullWakeHost();
        }
      }
    : undefined;
  // The UNMOUNTED Hono planner builds its SQL against a metered SELECT-only
  // D1 binding and closes that binding before handing off a write. Drizzle
  // BatchItem objects may capture their original D1 session; never feed these
  // into db.batch() after sealing the read meter. Rebind each pure SQL AST to
  // the separately authorized write handle. Preserve the original audited
  // plan shape, expected changes and bind values (no SQL interpolation).
  // Reject a foreign/forged BatchItem without a SQLWrapper AST fail-closed.
  const writableAtomic = options.rebindReadOnlyPlan ? {
    ...atomic,
    mutationStatements: atomic.mutationStatements.map((statement) => {
      const item = statement as unknown as Partial<SQLWrapper>;
      const getSQL = item.getSQL;
      if (typeof getSQL !== "function") invalid();
      return db.run(getSQL.call(item));
    }),
  } : atomic;
  const auditIds = await mutateWithAudit(db, writableAtomic, safeWakeHost);
  return { committed: true, auditIds };
}
