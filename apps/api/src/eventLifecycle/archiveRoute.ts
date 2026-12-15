/**
 * MIG-0652 U04 (SA-024) — Hono event archive / depublicize route candidate.
 * CURRENT: src/lib/actions/event-admin.ts#deleteEvent.
 *
 * NOT MOUNTED: apps/api/src/routes/events/index.ts must not register this
 * router until SA-021..024 permissions, D1 audit, R2 and Queue parity T01–T06
 * have independently passed. Parent /api/admin middleware supplies Origin,
 * authenticated session, admin writeGuard and the D1 adapter exactly once.
 */
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { Hono } from "hono";
import { events, publicVisibilityFences } from "@flamenode/db/schema";
import {
  mutateWithAudit,
  planAtomicAuditMutationBudget,
} from "@flamenode/server-core/audit/mutate";
import {
  planEventVisibilityTransition,
  compensateEventVisibilityFenceOnD1Failure,
} from "@flamenode/server-core/visibility/eventTransition";
import { D1_RESERVED_CALLER_QUERIES } from "@flamenode/server-core/audit/mutateBudget";
import { buildEventChangeQueueBatch } from "@flamenode/server-core/staticRebuild/hooks";
import type { AppEnv } from "../env.ts";
import { BODY_TOO_LARGE_MESSAGE, auditPreloaded, readAdminJsonBody } from "../routes/admin/body.ts";
import { costGuardMiddleware } from "../middleware/costGuard.ts";
import { getRequestExecutedD1Reads } from "../middleware/d1QueryMeter.ts";
import { createEventVisibilityFenceHost } from "../visibility/eventTransitionHost.ts";
import { runEventWriteBehindVisibilityFence } from "../visibility/eventPrecommitGuard.ts";
import { createEventPostCommitCacheHost } from "../visibility/eventPostCommitHost.ts";

const NO_STORE = "private, no-store";
const ARCHIVE_PRECOMMIT_FAILURE = "イベント非公開化の安全な反映準備に失敗しました。";
const ARCHIVE_MUTATION_FAILURE = "イベント非公開化に失敗しました。状態を再取得してもう一度お試しください。";
const ARCHIVE_BUDGET_FAILURE = "イベント非公開化の原子的処理がD1の上限を超えます。";

/**
 * The URI ID is authoritative. Accept the legacy form's explicit event_id
 * and confirm, but never allow a body ID to select a different row.
 */
export function validateEventArchiveRequest(
  eventId: string,
  body: Record<string, unknown>,
): { ok: true; eventId: string } | { ok: false; message: string } {
  // CURRENT deleteEvent accepts any nonempty trimmed *existing* ID.
  // EVENT_ID_PATTERN applies to create/rename, NOT to imported legacy rows.
  // The URL segment remains authoritative and must match both JSON fields.
  // Reject controls/edge whitespace that cannot safely round-trip in a URL.
  if (
    !eventId ||
    eventId.trim() !== eventId ||
    /[\u0000-\u001f\u007f]/.test(eventId)
  ) {
    return { ok: false, message: "イベントIDが不正です。" };
  }
  // CURRENT FormData converts scalar strings to USVString before trim.
  // JSON can carry escaped lone UTF-16 surrogates. Normalize only the
  // body fields, never the authoritative URI ID or its percent encoding.
  const formText = (value: unknown): string => typeof value === "string"
    ? value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g,
        part => part.length === 2 ? part : "\uFFFD").trim()
    : "";
  const rawId = formText(body.event_id);
  const confirm = formText(body.confirm);
  if (!rawId) return { ok: false, message: "event_id が必要です。" };
  if (rawId !== eventId) {
    return { ok: false, message: "イベントIDが一致しません。" };
  }
  if (confirm !== eventId) {
    return { ok: false, message: "確認のため、イベント ID と同じ文字列を入力してください。" };
  }
  return { ok: true, eventId };
}

/**
 * Admit only losslessly representable canonical TEXT/INTEGER audit cells
 * before any visibility fence or queue planning. A rounded revision cannot
 * establish monotonic CAS or an accurate strict before/after image.
 */
export function eventArchiveNextRevision(
  before: typeof events.$inferSelect,
  eventId: string,
  wallNow: number,
): number | null {
  if (!before || before.id !== eventId || !Number.isSafeInteger(wallNow)) return null;
  for (const [key, column] of Object.entries(getTableColumns(events))) {
    if (!Object.hasOwn(before, key)) return null;
    const value = before[key as keyof typeof before];
    if (value === null) {
      if (column.notNull) return null;
    } else if (column.dataType === "string") {
      // Unicode mode matches isolated surrogates, not valid pairs.
      if (typeof value !== "string" || /[\uD800-\uDFFF]/u.test(value)) return null;
    } else if (column.dataType === "number") {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
    } else {
      return null;
    }
  }
  const now = Math.max(wallNow, before.updated_at + 1);
  return Number.isSafeInteger(now) && now > before.updated_at ? now : null;
}

export function buildEventArchiveSuccessBody(
  queueStatementCount: number,
): { ok: true; pendingPublicReflection?: true } {
  return {
    ok: true,
    ...(queueStatementCount > 0 ? { pendingPublicReflection: true } : {}),
  };
}

export const eventLifecycleRoutes = new Hono<AppEnv>();

// Defence-in-depth: if accidentally mounted without the admin parent, do not
// allow an anonymous or non-admin session to reach a state-changing handler.
eventLifecycleRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", NO_STORE);
  const user = c.get("user");
  if (!user || user.role !== "admin" || !c.get("db")) {
    return c.json({ ok: false, message: "操作する権限がありません。" }, 403);
  }
  await next();
});

eventLifecycleRoutes.delete("/:eventId", costGuardMiddleware("manage_event_archive"), async (c) => {
  c.header("Cache-Control", NO_STORE);
  let incoming: Awaited<ReturnType<typeof readAdminJsonBody>>;
  try {
    incoming = await readAdminJsonBody(c.req.raw);
  } catch {
    // An interrupted transport is not a malformed JSON receipt. It must
    // fail before event reads, R2 precommit or an audited write.
    return c.json({ ok: false, message: ARCHIVE_MUTATION_FAILURE }, 503);
  }
  if (incoming.kind === "too_large") {
    return c.json({ ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413);
  }
  if (incoming.kind !== "ok") {
    return c.json({ ok: false, message: "入力エラー" }, 400);
  }

  const parsed = validateEventArchiveRequest(c.req.param("eventId") ?? "", incoming.value);
  if (!parsed.ok) return c.json({ ok: false, message: parsed.message }, 400);

  const eventId = parsed.eventId;
  const actorUserId = c.get("user")!.id;
  const db = c.get("db");
  try {
    // Observe the event and its indexed fence in the same D1 invocation. The
    // join has no matching fence on a same-status archive, which needs no R2.
    const snapshot = (await db.select({
      event: getTableColumns(events),
      fence: {
        fence_token: publicVisibilityFences.fence_token,
        state: publicVisibilityFences.state,
      },
    }).from(events).leftJoin(publicVisibilityFences, and(
      eq(publicVisibilityFences.entity_type, "event"),
      eq(publicVisibilityFences.entity_id, events.id),
      sql`${events.visibility_status} <> 'private'`,
    )).where(eq(events.id, eventId)).limit(1))[0];
    if (!snapshot) return c.json({ ok: false, message: "イベントが見つかりません。" }, 404);

    const { event: before, fence: observedFence } = snapshot;
    const now = eventArchiveNextRevision(before, eventId, Math.floor(Date.now() / 1000));
    if (now === null) {
      return c.json({ ok: false, message: ARCHIVE_MUTATION_FAILURE }, 500);
    }
    const after = { ...before, visibility_status: "private" as const, updated_at: now };
    // Preserve the shared token/revision CAS from the joined observation.
    const visibilityTransition = await planEventVisibilityTransition({
      db, eventId,
      previousStatus: before.visibility_status,
      nextStatus: "private",
      actorUserId,
      reason: "event_private",
      now,
      observedFence,
    });
    const queue = await buildEventChangeQueueBatch(db, {
      eventId,
      reason: "event_private",
      requestedByUserId: actorUserId,
      priority: "high",
    });
    const mutationStatements = [
      db.update(events)
        .set({ visibility_status: "private", updated_at: now })
        // Strict audit captures the entire event before/after image, not
        // only the visibility fields. A writer that does not advance the
        // revision must not make the audit describe stale untouched columns.
        // Match storage class and bytes rather than SQLite affinity-coerced
        // equality; a lossy provider receipt must not attest a different row.
        // Keep the indexed URI ID predicate and one bind per nonnull cell.
        .where(and(
          eq(events.id, eventId),
          ...Object.entries(getTableColumns(events))
            .filter(([key]) => key !== "id")
            .map(([key, column]) => {
              const value = before[key as keyof typeof before];
              if (value === null) return sql`${column} IS NULL`;
              if (column.dataType === "string") {
                return sql`typeof(${column}) = 'text' AND CAST(${column} AS BLOB) = CAST(${value} AS BLOB)`;
              }
              return sql`typeof(${column}) = 'integer' AND ${column} IS ${value}`;
            }),
        )),
      ...visibilityTransition.mutationStatements,
      ...queue.statements,
    ];
    const expectedMutationChanges = [
      1,
      ...visibilityTransition.expectedMutationChanges,
      ...queue.expectedChanges,
    ];
    const audit = {
      table_name: "events" as const,
      target_id: eventId,
      operation: "UPDATE" as const,
      before,
      after,
      actor_user_id: actorUserId,
      retention_class: "long_audit" as const,
      strict: true,
    };
    // Prefer the request-local executed-read meter (#954 / #901 seam), falling
    // back to the conservative reserve when mounted without the admin meter.
    const callerQueryCount = getRequestExecutedD1Reads(c) ?? D1_RESERVED_CALLER_QUERIES;
    const preloaded = auditPreloaded(c);
    // All limit checks happen BEFORE an externally visible R2 manifest write,
    // using the exact same preload validation and query accounting as commit.
    const budget = planAtomicAuditMutationBudget({
      mutationStatements,
      expectedMutationChanges,
      audits: [audit],
      callerQueryCount,
      preloaded,
    });
    if (!budget.withinLimit) {
      return c.json({ ok: false, message: ARCHIVE_BUDGET_FAILURE }, 409);
    }

    let d1CommitStarted = false;
    const host = createEventVisibilityFenceHost(c.env);
    try {
      await runEventWriteBehindVisibilityFence({
        eventId,
        fenceToken: visibilityTransition.fenceToken,
        reason: "event_private",
        visibilityHost: host,
        reusesFenceToken: observedFence?.fence_token === visibilityTransition.fenceToken,
        compensateOnFailure: async (compensationHost) => {
          if (!visibilityTransition.fenceToken) return;
          await compensateEventVisibilityFenceOnD1Failure(db, {
            eventId,
            fenceToken: visibilityTransition.fenceToken,
          }, compensationHost);
        },
        commit: async () => {
          d1CommitStarted = true;
          await mutateWithAudit(db, {
            mutationStatements,
            expectedMutationChanges,
            preloaded,
            callerQueryCount,
            audits: [audit],
            // D-0603-1: Hono intentionally sends zero Queue wakes.
            // The static rebuild queue rows remain in the atomic D1 batch.
          });
        },
      });
    } catch {
      try {
        console.error(d1CommitStarted
          ? "[MIG-0652] EVENT_ARCHIVE_COMMIT_FAILED"
          : "[MIG-0652] EVENT_ARCHIVE_PRECOMMIT_FAILED");
      } catch { /* diagnostics must not replace the fixed failure receipt */ }
      return c.json({
        ok: false,
        message: d1CommitStarted ? ARCHIVE_MUTATION_FAILURE : ARCHIVE_PRECOMMIT_FAILURE,
      }, d1CommitStarted ? 500 : 503);
    }

    // Cache API invalidation is post-commit and best-effort. Next-only path
    // revalidation is intentionally not used by Hono.
    try {
      await createEventPostCommitCacheHost().archive(eventId);
    } catch {
      try {
        console.warn("[MIG-0652] EVENT_ARCHIVE_CACHE_INVALIDATION_FAILED");
      } catch { /* the D1 commit has already succeeded */ }
    }
    return c.json(buildEventArchiveSuccessBody(queue.statements.length), 200);
  } catch {
    // No provider error is interpolated into the response or logs.
    try {
      console.error("[MIG-0652] EVENT_ARCHIVE_FAILED");
    } catch { /* preserve the original failure receipt */ }
    return c.json({ ok: false, message: ARCHIVE_MUTATION_FAILURE }, 500);
  }
});
