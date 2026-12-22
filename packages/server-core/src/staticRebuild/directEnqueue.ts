
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { ServerCoreDb } from "../db.ts";
import type { QueueWakeHostLoader } from "../ports.ts";
import { staticRebuildQueue } from "@flamenode/db/schema";
import { generateId } from "../id.ts";
import { wakeStaticRebuildQueueAfterCommit } from "../queues/wakeStaticRebuildQueueAfterCommit.ts";
import type { QueueSendBinding } from "../queues/sendQueueWakeBestEffort.ts";
import type { QueueWakeKind, QueueWakeSource } from "../queues/wakeBudget.ts";
import {
  staticRebuildActiveLookupSelect,
  type StaticRebuildActiveLookupRow,
} from "./activeLookupColumns.ts";
import {
  pickHigherPriority,
  resolveQueueReason,
} from "./priorityCore.ts";
import type {
  DirectEnqueueCause,
  DirectEnqueueResult,
  EnqueueStaticRebuildInput,
  StaticRebuildPriority,
} from "./types.ts";

const ENQUEUE_CONFLICT_RETRY_LIMIT = 3;

export type DirectEnqueueStaticRebuildOptions = {
  wakeSource?: QueueWakeSource;
  sentKinds?: Set<QueueWakeKind>;
  queue?: QueueSendBinding | null;
  envFlags?: Record<string, string | undefined> | null;
};

function isAllowedDirectEnqueueCause(
  cause: DirectEnqueueCause,
  reason: string,
): boolean {
  if (cause.kind === "public_miss") {
    return reason.startsWith("public_");
  }
  if (cause.kind === "periodic") {
    return (
      reason.startsWith("periodic_") ||
      reason.startsWith("deploy_") ||
      reason.startsWith("recovery_")
    );
  }
  return (
    reason.startsWith("manual_") ||
    reason.endsWith("_manual_repair") ||
    reason.includes("manual_repair")
  );
}

function wouldActiveRowMetadataChange(
  row: StaticRebuildActiveLookupRow,
  input: EnqueueStaticRebuildInput,
  existingPriority: StaticRebuildPriority,
  incomingPriority: StaticRebuildPriority,
): boolean {
  const nextReason = resolveQueueReason(
    row.reason,
    input.reason,
    existingPriority,
    incomingPriority,
  );
  const nextRequestedByUserId =
    input.requestedByUserId ?? row.requested_by_user_id ?? null;
  const currentRequestedByUserId = row.requested_by_user_id ?? null;

  return (
    nextReason !== row.reason ||
    nextRequestedByUserId !== currentRequestedByUserId
  );
}

function shouldNoOpActiveRowUpdate(
  row: StaticRebuildActiveLookupRow,
  input: EnqueueStaticRebuildInput,
  cause: DirectEnqueueCause,
  existingPriority: StaticRebuildPriority,
  mergedPriority: StaticRebuildPriority,
  incomingPriority: StaticRebuildPriority,
): boolean {
  if (cause.kind === "public_miss" && row.status === "processing") {
    return true;
  }
  if (row.status !== "pending") {
    return false;
  }
  return (
    mergedPriority === existingPriority &&
    !wouldActiveRowMetadataChange(
      row,
      input,
      existingPriority,
      incomingPriority,
    )
  );
}

function rebuildStateForAction(
  action: "inserted" | "active_updated" | "cooldown_skipped",
): DirectEnqueueResult {
  if (action === "cooldown_skipped") {
    return {
      ok: true,
      action,
      rebuildState: "cooldown_suppressed",
    };
  }
  if (action === "active_updated") {
    return {
      ok: true,
      action,
      rebuildState: "already_active",
    };
  }
  return {
    ok: true,
    action,
    rebuildState: "requested",
  };
}

async function shouldSkipDirectEnqueueCooldown(
  db: ServerCoreDb,
  input: EnqueueStaticRebuildInput,
  cause: DirectEnqueueCause,
  cooldownSeconds: number,
  now: number,
): Promise<boolean> {
  if (cause.kind === "manual_repair") return false;
  const latest = (
    await db
      .select({
        status: staticRebuildQueue.status,
        next_retry_at: staticRebuildQueue.next_retry_at,
        processed_at: staticRebuildQueue.processed_at,
        updated_at: staticRebuildQueue.updated_at,
      })
      .from(staticRebuildQueue)
      .where(
        and(
          eq(staticRebuildQueue.target_type, input.targetType),
          eq(staticRebuildQueue.target_id, input.targetId),
        )!,
      )
      .orderBy(desc(staticRebuildQueue.updated_at))
      .limit(1)
  )[0];

  if (!latest) return false;
  if (latest.status === "pending" || latest.status === "processing") {
    return false;
  }
  // Public misses and periodic repairs must respect a worker retry backoff;
  // otherwise every stale-cache read can create a new pending row while the
  // same target is intentionally waiting for its next retry. Manual repair is
  // an explicit operator override and bypasses both forms of suppression.
  const nextRetryAt =
    typeof latest.next_retry_at === "number" && Number.isFinite(latest.next_retry_at)
      ? latest.next_retry_at
      : 0;
  if (latest.status === "failed" && nextRetryAt > now) {
    return true;
  }
  if (latest.status !== "done") return false;
  const normalizedCooldownSeconds =
    Number.isFinite(cooldownSeconds) && cooldownSeconds > 0
      ? cooldownSeconds
      : 0;
  if (normalizedCooldownSeconds === 0) return false;

  const rawProcessedAt = latest.processed_at ?? latest.updated_at ?? 0;
  const processedAt = Number.isFinite(rawProcessedAt) ? rawProcessedAt : 0;
  return processedAt > 0 && now - processedAt < normalizedCooldownSeconds;
}

async function wakeAfterSuccessfulEnqueue(
  options: DirectEnqueueStaticRebuildOptions | undefined,
  loadWakeHost: QueueWakeHostLoader,
): Promise<void> {
  await wakeStaticRebuildQueueAfterCommit(options?.wakeSource ?? "web", {
    sentKinds: options?.sentKinds,
    queue: options?.queue,
    envFlags: options?.envFlags,
  }, await loadWakeHost());
}

/**
 * public miss / periodic / manual repair 専用の direct enqueue。
 * 例外を握り潰さず DirectEnqueueResult を返す。
 */
export async function directEnqueueStaticRebuild(
  db: ServerCoreDb,
  input: EnqueueStaticRebuildInput,
  cause: DirectEnqueueCause,
  options: DirectEnqueueStaticRebuildOptions | undefined,
  loadWakeHost: QueueWakeHostLoader,
): Promise<DirectEnqueueResult> {
  if (!isAllowedDirectEnqueueCause(cause, input.reason)) {
    return {
      ok: false,
      errorCode: "direct_enqueue_cause_mismatch",
      message: `reason ${input.reason} is not allowed for ${cause.kind}`,
      rebuildState: "failed",
    };
  }

  const now = Math.floor(Date.now() / 1000);
  const priority = input.priority ?? "normal";

  try {
    for (
      let enqueueAttempt = 0;
      enqueueAttempt < ENQUEUE_CONFLICT_RETRY_LIMIT;
      enqueueAttempt += 1
    ) {
      const existing = await db
        .select(staticRebuildActiveLookupSelect)
        .from(staticRebuildQueue)
        .where(
          and(
            eq(staticRebuildQueue.target_type, input.targetType),
            eq(staticRebuildQueue.target_id, input.targetId),
            inArray(staticRebuildQueue.status, ["pending", "processing"]),
          )!,
        )
        .limit(1);

      const row = existing[0];
      if (row) {
        const existingPriority = row.priority;
        const mergedPriority = pickHigherPriority(existingPriority, priority);
        if (
          shouldNoOpActiveRowUpdate(
            row,
            input,
            cause,
            existingPriority,
            mergedPriority,
            priority,
          )
        ) {
          return rebuildStateForAction("active_updated");
        }
        const result = await db
          .update(staticRebuildQueue)
          .set({
            reason: resolveQueueReason(
              row.reason,
              input.reason,
              existingPriority,
              priority,
            ),
            priority: mergedPriority,
            requested_by_user_id:
              input.requestedByUserId ?? row.requested_by_user_id,
            updated_at: sql<number>`MAX(${staticRebuildQueue.updated_at} + 1, ${now})`,
          })
          .where(
            and(
              eq(staticRebuildQueue.id, row.id),
              eq(staticRebuildQueue.status, row.status),
              eq(staticRebuildQueue.updated_at, row.updated_at),
              ...(row.status === "processing"
                ? [
                    row.lease_token
                      ? eq(staticRebuildQueue.lease_token, row.lease_token)
                      : isNull(staticRebuildQueue.lease_token),
                  ]
                : []),
            )!,
          );
        if ((result.meta?.changes ?? 0) === 1) {
          await wakeAfterSuccessfulEnqueue(options, loadWakeHost);
          return rebuildStateForAction("active_updated");
        }
        continue;
      }

      if (
        await shouldSkipDirectEnqueueCooldown(
          db,
          input,
          cause,
          cause.cooldownSeconds,
          now,
        )
      ) {
        return rebuildStateForAction("cooldown_skipped");
      }

      const insertResult = await db
        .insert(staticRebuildQueue)
        .values({
          id: generateId("srb"),
          target_type: input.targetType,
          target_id: input.targetId,
          reason: input.reason,
          priority,
          status: "pending",
          requested_by_user_id: input.requestedByUserId ?? null,
          created_at: now,
          updated_at: now,
        })
        .onConflictDoNothing();
      if ((insertResult.meta?.changes ?? 0) === 1) {
        await wakeAfterSuccessfulEnqueue(options, loadWakeHost);
        return rebuildStateForAction("inserted");
      }
    }

    return {
      ok: false,
      errorCode: "enqueue_conflict_retries_exhausted",
      message: "static rebuild queue changed during direct enqueue retries",
      rebuildState: "failed",
    };
  } catch {
    // Provider exceptions are untrusted: their message/getters may throw or
    // contain private SQL, tokens or identifiers. Keep the failure DTO stable.
    return {
      ok: false,
      errorCode: "direct_enqueue_failed",
      message: "static rebuild enqueue failed",
      rebuildState: "failed",
    };
  }
}
