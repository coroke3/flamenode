/**
 * MIG-0657 U01i — SA-065..068 single atomic slot CAS+audit+Queue write core.
 *
 * Host boundaries: CURRENT supplies a Drizzle D1 handle, authenticated actor,
 * already-authorized mutation plan and a lazy QueueWakeHostLoader. Hono may
 * supply those later after its own Origin/Auth/BAN/TOS/Active X guard.
 *
 * No public route, no implicit authorization. Keep CURRENT mutation order,
 * per-statement changes() assertions, strict before/after audit and wake-only-
 * after-commit invariant. Notification outbox guards are passed in as extra.
 */
import { sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { slots } from "@flamenode/db/schema";
import { buildSlotAtomicAuditPlan } from "@flamenode/domain/slots/atomicAuditPlan";
import { readCanonicalPreloadedAuditSettings, type PreloadedAuditContext } from "../audit/logger.ts";
import { mutateWithAudit, planAtomicAuditMutationBudget, type AtomicAuditMutationInput } from "../audit/mutate.ts";
import type { ServerCoreDb } from "../db.ts";
import type { QueueWakeHostLoader } from "../ports.ts";
import { buildSlotChangeQueueBatch } from "../staticRebuild/hooks.ts";
import { versionedSlotWhere } from "./versionedPredicate.ts";

type SlotRow = typeof slots.$inferSelect;
type SlotPatch = Partial<typeof slots.$inferInsert>;

export type SlotCoreBulkMutation = {
  rows: SlotRow[];
  patch: SlotPatch;
  statusGuard?: "available" | "reserved" | "submitted";
};

// Auth.js session + fused ToS/CostGuard/audit gate + the slot snapshot.
const SLOT_HONO_BASE_PRE_READS = 3;

const SLOT_HONO_FALLBACK_REASONS = {
  "pending-x-recount": "slot_user_reserve",
  "alternate-neighbor-refetch": "slot_user_extend",
} as const;

export type SlotHonoReadPath = "standard" | keyof typeof SLOT_HONO_FALLBACK_REASONS;

const IMMUTABLE_SLOT_COLUMNS = ["id", "event_id", "version", "updated_at"] as const;

const SLOT_PRE_BATCH_INVARIANT_ERRORS = new Set([
  "slot_mutation_unexpected_operation_pre_read",
  "slot_mutation_forbidden_identity_patch",
  "slot_mutation_cross_event",
  "slot_mutation_unexpected_audit_pre_reads",
]);

export function isSlotPreBatchInvariantError(error: unknown): boolean {
  try {
    return error instanceof Error && SLOT_PRE_BATCH_INVARIANT_ERRORS.has(error.message);
  } catch {
    return false;
  }
}

export async function commitSlotMutationPlanCore(args: {
  db: ServerCoreDb;
  mutations: readonly SlotCoreBulkMutation[];
  eventId: string;
  actorUserId: string;
  reason: string;
  extraStatements?: BatchItem<"sqlite">[];
  notificationWakeSource?: "web";
  preloaded?: PreloadedAuditContext;
  callerQueryCount?: number;
  honoReadPath?: SlotHonoReadPath;
  loadWakeHost: QueueWakeHostLoader;
}): Promise<void> {
  const fallback = args.honoReadPath !== undefined && args.honoReadPath !== "standard"
    ? args.honoReadPath
    : undefined;
  if (
    fallback !== undefined &&
    (typeof fallback !== "string" ||
      !Object.hasOwn(SLOT_HONO_FALLBACK_REASONS, fallback) ||
      SLOT_HONO_FALLBACK_REASONS[fallback] !== args.reason)
  ) {
    throw new Error("slot_mutation_unexpected_operation_pre_read");
  }

  const now = Math.floor(Date.now() / 1000);
  // Fail closed on empty or duplicate rows before acquiring Queue or D1
  // batch execution; the pure plan snapshots old and new column values.
  // This core is shared by CURRENT and future Hono hosts. Never trust a
  // caller-supplied plan to retarget another event or rewrite slot identity.
  // Reject before the first D1/Queue read, not merely after a failed UPDATE.
  const capturedMutations: SlotCoreBulkMutation[] = Array.from(args.mutations, (mutation) => {
    const patch = mutation?.patch ? { ...mutation.patch } : ({} as SlotPatch);
    if (IMMUTABLE_SLOT_COLUMNS.some((column) => Object.prototype.hasOwnProperty.call(patch, column))) {
      throw new Error("slot_mutation_forbidden_identity_patch");
    }
    const rows = Array.isArray(mutation?.rows)
      ? Array.from(mutation.rows, (row) => {
          if (!row || typeof row !== "object") return row;
          const capturedRow = { ...row };
          if (capturedRow.event_id !== args.eventId) {
            throw new Error("slot_mutation_cross_event");
          }
          return capturedRow;
        })
      : (mutation?.rows as SlotRow[]);
    return {
      rows,
      patch,
      statusGuard: mutation?.statusGuard,
    };
  });
  const plan = buildSlotAtomicAuditPlan(capturedMutations, now);
  const mutationStatements: BatchItem<"sqlite">[] = plan.updates.map(
    (mutation) =>
      args.db
        .update(slots)
        .set({
          ...mutation.patch,
          updated_at: now,
          version: sql`${slots.version} + 1`,
        })
        .where(
          versionedSlotWhere(
            args.eventId,
            mutation.rows,
            mutation.statusGuard,
          ),
        ),
  );
  const expectedMutationChanges = plan.updates.map(
    (mutation) => mutation.expectedChanges,
  );
  const audits = plan.auditDeltas.map((delta) => ({
    table_name: "slots" as const,
    target_id: delta.targetId,
    operation: "UPDATE" as const,
    before: delta.before,
    after: delta.after,
    actor_user_id: args.actorUserId,
    reason: args.reason,
    context: "user-slot" as const,
    retention_class: "normal" as const,
    restore_strategy: "update_before" as const,
    strict: true as const,
  }));

  const queue = await buildSlotChangeQueueBatch(args.db, {
    eventId: args.eventId,
    reason: args.reason,
    requestedByUserId: args.actorUserId,
  });
  const extra = args.extraStatements ?? [];
  // The presence of extra guard statements alone cannot wake notifications;
  // only a caller that saved an outbox item may set notificationWakeSource.
  const wakeNotification = args.notificationWakeSource;
  const atomicMutation: AtomicAuditMutationInput = {
    mutationStatements: [
      ...mutationStatements,
      ...queue.statements,
      ...extra,
    ],
    expectedMutationChanges: [
      ...expectedMutationChanges,
      ...queue.expectedChanges,
      ...extra.map(() => null),
    ],
    audits,
    preloaded: args.preloaded,
    callerQueryCount: args.honoReadPath === undefined
      ? args.callerQueryCount
      : SLOT_HONO_BASE_PRE_READS + (fallback === undefined ? 0 : 1),
    notificationWakeSource: wakeNotification,
    staticRebuildWakeSource: queue.statements.length > 0 ? "web" : undefined,
  };

  if (args.honoReadPath !== undefined) {
    // #725 permits one operation-specific lookup and one noncanonical settings
    // reread, before the single audited batch. The audit planner owns the
    // settings query; passing it again as a caller query would double-count it.
    const allowedSettingsReads = args.preloaded?.settings &&
      !readCanonicalPreloadedAuditSettings(args.preloaded) ? 1 : 0;
    const budget = planAtomicAuditMutationBudget(atomicMutation);
    if (budget.preparationQueryCount !== allowedSettingsReads) {
      throw new Error("slot_mutation_unexpected_audit_pre_reads");
    }
  }

  await mutateWithAudit(args.db, atomicMutation, args.loadWakeHost);
}
