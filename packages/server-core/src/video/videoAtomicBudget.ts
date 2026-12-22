/** MIG-0650 U03w: shared CURRENT/Hono video-atomic D1 budget.
 * Pure calculation only. A future Hono host MUST supply actual caller queries.
 */
import { planD1AuditMutationBudget, type D1AuditMutationBudget } from "../audit/mutateBudget.ts";
import type { WriteAuditLogInput } from "../audit/types.ts";

export type VideoAtomicBudgetPlan = {
  statements: readonly unknown[];
  expectedChanges: readonly (number | null)[];
  audits: readonly Pick<WriteAuditLogInput, "actor_user_id" | "actor_x_user_id">[];
};

export function inspectVideoAtomicWritePlanBudget(
  plan: VideoAtomicBudgetPlan,
  options: { callerQueryCount?: number } = {},
): D1AuditMutationBudget {
  // An explicit pre-read count is a safety claim, not a hint. The generic
  // D1 calculator normalizes negatives to zero: accepting that here could
  // undercount Hono reads and incorrectly approve a >50-query save plan.
  // NEXT omits this value and retains its conservative 18-query default.
  const callerQueryCount = options.callerQueryCount;
  if (
    callerQueryCount !== undefined &&
    (!Number.isSafeInteger(callerQueryCount) || callerQueryCount < 0)
  ) {
    throw new RangeError("video_atomic_invalid_caller_query_count");
  }
  const statements = plan.statements;
  const expectedChanges = plan.expectedChanges;
  const audits = plan.audits;
  if (!Array.isArray(statements) || !Array.isArray(expectedChanges) || !Array.isArray(audits)) {
    throw new RangeError("video_atomic_invalid_plan_arrays");
  }
  const statementsLen = statements.length;
  const expectedLen = expectedChanges.length;
  const auditsLen = audits.length;
  // A mismatched assertion vector would produce a falsely low D1 budget.
  // The existing Next executor checks this already; enforce the same invariant
  // for a future Hono caller before any optimistic query-count projection.
  if (statementsLen !== expectedLen) {
    throw new RangeError("video_atomic_expected_changes_mismatch");
  }
  // TypeScript cannot protect a runtime Hono caller or an array with sparse
  // slots. The atomic executor emits one changes() assertion per numeric slot:
  // undefined, NaN, fractional, negative or unsafe counts are not valid D1
  // mutation row-count expectations. Reject them before approving the budget.
  let mutationAssertionCount = 0;
  for (let index = 0; index < expectedLen; index += 1) {
    if (!Object.hasOwn(statements, index)) {
      throw new RangeError("video_atomic_invalid_plan_arrays");
    }
    if (!Object.hasOwn(expectedChanges, index)) {
      throw new RangeError("video_atomic_invalid_expected_changes");
    }
    const expected = expectedChanges[index];
    if (expected !== null && (!Number.isSafeInteger(expected) || expected < 0)) {
      throw new RangeError("video_atomic_invalid_expected_changes");
    }
    if (expected !== null) mutationAssertionCount += 1;
  }
  const distinctActors = new Set<string>();
  let actorXValidationQueryCount = 0;
  for (let index = 0; index < auditsLen; index += 1) {
    if (!Object.hasOwn(audits, index)) {
      throw new RangeError("video_atomic_invalid_plan_arrays");
    }
    const audit = audits[index];
    if (!audit || typeof audit !== "object") {
      throw new RangeError("video_atomic_invalid_plan_arrays");
    }
    distinctActors.add(audit.actor_user_id);
    if (typeof audit.actor_x_user_id === "string" && audit.actor_x_user_id.trim().length > 0) {
      actorXValidationQueryCount = 1;
    }
  }
  return planD1AuditMutationBudget({
    mutationStatementCount: statementsLen,
    mutationAssertionCount,
    auditEntryCount: auditsLen,
    distinctActorCount: distinctActors.size,
    actorXValidationQueryCount,
    ...(callerQueryCount === undefined ? {} : { callerQueryCount }),
  });
}
