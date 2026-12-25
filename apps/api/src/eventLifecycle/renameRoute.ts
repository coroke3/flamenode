/**
 * MIG-0652 U04 (SA-021) — Hono event ID rename route candidate.
 * CURRENT: src/lib/actions/event-admin-danger.ts#renameEventId.
 *
 * NOT MOUNTED: apps/api/src/routes/events/index.ts must not register this
 * router until SA-021..024 permissions, D1 audit, R2 and Queue parity T01–T06
 * have independently passed. Parent /api/admin middleware supplies
 * d1QueryMeter -> Origin -> authenticated session -> admin writeGuard ->
 * dbMiddleware exactly once.
 *
 * D1 budget:
 *   - Pre-reads: <= 3 (session [1] + joined admin writeGuard [1] +
 *     fused 1-SELECT event/duplicate/playlist/tombstone/fence/linked-videos [1])
 *   - Commit: 1 atomic mutateWithAudit batch (wake = 0 per D-0603-1)
 *
 * Old-ID rename-tombstone reuse remains fail-closed (503) pending Lead
 * disposition gate G-R2-5 (coordinated R2/D1 attempt ownership).
 */
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { Hono } from "hono";
import {
  EventRenameEventIdSchema,
  EventRenameWireBodySchema,
} from "@flamenode/contracts";
import {
  events,
  eventYoutubePlaylistSync,
  publicVisibilityFences,
  videoEvents,
  videos,
} from "@flamenode/db/schema";
import { EVENT_ID_PATTERN } from "@flamenode/domain/event/form";
import {
  mutateWithAudit,
  planAtomicAuditMutationBudget,
} from "@flamenode/server-core/audit/mutate";
import { D1_RESERVED_CALLER_QUERIES } from "@flamenode/server-core/audit/mutateBudget";
import { generateId } from "@flamenode/server-core/id";
import { buildStaticRebuildQueueBatch } from "@flamenode/server-core/staticRebuild/enqueue";
import { buildEventChangeQueueBatch } from "@flamenode/server-core/staticRebuild/hooks";
import {
  compensateEventVisibilityFenceRenameOnD1Failure,
  compensateEventVisibilityRenameTombstoneOnD1Failure,
  preCommitEventVisibilityFenceRename,
  preCommitEventVisibilityRenameTombstone,
  type EventVisibilityFenceRenamePrecommit,
  type EventVisibilityRenameTombstonePrecommit,
} from "@flamenode/server-core/visibility/eventTransition";
import type { AppEnv } from "../env.ts";
import { costGuardMiddleware } from "../middleware/costGuard.ts";
import { getRequestExecutedD1Reads } from "../middleware/d1QueryMeter.ts";
import {
  auditPreloaded,
  BODY_TOO_LARGE_MESSAGE,
  readAdminJsonBody,
} from "../routes/admin/body.ts";
import {
  createEventPostCommitCacheHost,
  type EventRenameLinkedVideo,
} from "../visibility/eventPostCommitHost.ts";
import { createEventVisibilityFenceHost } from "../visibility/eventTransitionHost.ts";
import { eventArchiveNextRevision } from "./archiveRoute.ts";

const NO_STORE = "private, no-store";
const MAX_RENAME_VIDEO_REBUILD_TARGETS = 70;

const RENAME_PRECOMMIT_FAILURE =
  "イベントID変更前の公開状態保護に失敗しました。時間をおいて再試行してください。";
const RENAME_MUTATION_FAILURE = "イベントID変更を取り消しました。";
const RENAME_BUDGET_FAILURE =
  "イベントID変更の原子的処理がD1の上限を超えます。";
const RENAME_TOMBSTONE_UNAVAILABLE =
  "指定したIDは旧URL保護のため再利用できません。公開データの削除完了後に再試行してください。";
const RENAME_ACTIVE_PLAYLIST_FAILURE =
  "YouTube再生リスト同期が実行中のため、完了後にイベントIDを変更してください。";
const RENAME_RELEASE_PENDING_FAILURE =
  "イベントの公開反映中はIDを変更できません。公開反映が完了してから再試行してください。";
const RENAME_TOO_MANY_VIDEOS_FAILURE =
  "このイベントに紐づく動画が多いため、公開JSONを安全に更新できません。動画数を減らしてからIDを変更してください。";

function normalizeFormText(value: string | undefined): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (part) =>
      part.length === 2 ? part : "\uFFFD",
    )
    .trim();
}

function parseLinkedVideosJson(raw: unknown): EventRenameLinkedVideo[] {
  if (typeof raw !== "string") {
    throw new Error("invalid_linked_videos_snapshot");
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("invalid_linked_videos_snapshot");
  }
  const out: EventRenameLinkedVideo[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("invalid_linked_videos_snapshot");
    }
    const row = item as { id?: unknown; youtube_video_id?: unknown };
    if (
      typeof row.id !== "string" ||
      row.id.length === 0 ||
      (row.youtube_video_id !== null && typeof row.youtube_video_id !== "string")
    ) {
      throw new Error("invalid_linked_videos_snapshot");
    }
    out.push({ id: row.id, youtube_video_id: row.youtube_video_id });
  }
  return out;
}

export function buildEventRenameSuccessBody(
  oldId: string,
  newId: string,
  queueStatementCount: number,
): {
  ok: true;
  eventId: string;
  message: string;
  pendingPublicReflection?: true;
} {
  return {
    ok: true,
    eventId: newId,
    message: `イベントIDを「${oldId}」から「${newId}」へ変更しました。`,
    ...(queueStatementCount > 0 ? { pendingPublicReflection: true } : {}),
  };
}

export type ValidateEventRenameResult =
  | { kind: "ok"; oldId: string; newId: string }
  | { kind: "noop"; eventId: string; message: string }
  | { kind: "error"; message: string };

/**
 * Validate URI `:eventId` authority and strict wire body using CURRENT
 * `renameEventId` precedence (empty -> pattern -> URI match -> no-op -> confirm).
 */
export function validateEventRenameRequest(
  routeEventId: string,
  body: Record<string, unknown>,
): ValidateEventRenameResult {
  const idCheck = EventRenameEventIdSchema.safeParse(routeEventId);
  if (!idCheck.success) {
    return { kind: "error", message: "イベントIDが不正です。" };
  }
  const wireCheck = EventRenameWireBodySchema.safeParse(body);
  if (!wireCheck.success) {
    return { kind: "error", message: "入力エラー" };
  }
  const oldId = normalizeFormText(wireCheck.data.old_event_id);
  const newId = normalizeFormText(wireCheck.data.new_event_id);
  const confirm = normalizeFormText(wireCheck.data.confirm);

  if (!oldId || !newId) {
    return {
      kind: "error",
      message: "変更前・変更後のイベントIDが必要です。",
    };
  }
  if (!EVENT_ID_PATTERN.test(newId)) {
    return {
      kind: "error",
      message: "イベントIDは64文字以内の半角英数字・_・-のみ使用できます。",
    };
  }
  if (oldId !== idCheck.data) {
    return { kind: "error", message: "イベントIDが一致しません。" };
  }
  if (oldId === newId) {
    return {
      kind: "noop",
      eventId: oldId,
      message: "イベントIDは変更されていません。",
    };
  }
  if (confirm !== oldId) {
    return {
      kind: "error",
      message: "確認のため、現在のイベントIDと同じ文字列を入力してください。",
    };
  }
  return { kind: "ok", oldId, newId };
}

export const eventRenameRoutes = new Hono<AppEnv>();

// Defense-in-depth: if accidentally mounted without the admin parent, reject
// anonymous, non-admin, or DB-less requests before reaching the handler.
eventRenameRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", NO_STORE);
  const user = c.get("user");
  if (!user || user.role !== "admin" || !c.get("db")) {
    return c.json({ ok: false, message: "操作する権限がありません。" }, 403);
  }
  await next();
});

eventRenameRoutes.post(
  "/:eventId/rename",
  costGuardMiddleware("manage_event_update"),
  async (c) => {
    c.header("Cache-Control", NO_STORE);
    let incoming: Awaited<ReturnType<typeof readAdminJsonBody>>;
    try {
      incoming = await readAdminJsonBody(c.req.raw);
    } catch {
      return c.json({ ok: false, message: RENAME_MUTATION_FAILURE }, 503);
    }
    if (incoming.kind === "too_large") {
      return c.json({ ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413);
    }
    if (incoming.kind !== "ok") {
      return c.json({ ok: false, message: "入力エラー" }, 400);
    }

    const parsed = validateEventRenameRequest(
      c.req.param("eventId") ?? "",
      incoming.value,
    );
    if (parsed.kind === "error") {
      return c.json({ ok: false, message: parsed.message }, 400);
    }
    if (parsed.kind === "noop") {
      return c.json(
        { ok: true, eventId: parsed.eventId, message: parsed.message },
        200,
      );
    }

    const { oldId, newId } = parsed;
    const actorUserId = c.get("user")!.id;
    const db = c.get("db");

    try {
      const wallNow = Math.floor(Date.now() / 1000);
      // Fuse event before-image, target duplicate check, active playlist lease
      // check, target tombstone check, old-ID fence snapshot, and bounded
      // linked-video IDs into ONE D1 read (total pre-reads = 3).
      const snapshot = (
        await db
          .select({
            event: getTableColumns(events),
            duplicate: sql<number>`EXISTS (
              SELECT 1 FROM ${events} AS dup WHERE dup.id = ${newId} LIMIT 1
            )`.as("duplicate"),
            active_playlist_run: sql<number>`EXISTS (
              SELECT 1 FROM ${eventYoutubePlaylistSync}
              WHERE ${eventYoutubePlaylistSync.event_id} = ${oldId}
                AND ${eventYoutubePlaylistSync.run_lease_token} IS NOT NULL
                AND ${eventYoutubePlaylistSync.run_lease_expires_at} > MAX(${wallNow}, ${events.updated_at} + 1)
              LIMIT 1
            )`.as("active_playlist_run"),
            target_tombstone: sql<number>`EXISTS (
              SELECT 1 FROM ${publicVisibilityFences} AS tf
              WHERE tf.entity_type = 'event'
                AND tf.entity_id = ${newId}
                AND tf.state = 'blocked'
                AND tf.reason = 'event_id_rename_old_cleanup'
              LIMIT 1
            )`.as("target_tombstone"),
            old_fence: {
              fence_token: publicVisibilityFences.fence_token,
              state: publicVisibilityFences.state,
              reason: publicVisibilityFences.reason,
              blocked_at: publicVisibilityFences.blocked_at,
            },
            linked_videos_json: sql<string>`(
              SELECT json_group_array(json_object('id', lv.id, 'youtube_video_id', lv.youtube_video_id))
              FROM (
                SELECT ${videos.id} AS id, ${videos.youtube_video_id} AS youtube_video_id
                FROM ${videos}
                WHERE ${videos.primary_event_id} = ${oldId}
                  OR EXISTS (
                    SELECT 1 FROM ${videoEvents}
                    WHERE ${videoEvents.video_id} = ${videos.id}
                      AND ${videoEvents.event_id} = ${oldId}
                  )
                LIMIT ${MAX_RENAME_VIDEO_REBUILD_TARGETS + 1}
              ) AS lv
            )`.as("linked_videos_json"),
          })
          .from(events)
          .leftJoin(
            publicVisibilityFences,
            and(
              eq(publicVisibilityFences.entity_type, "event"),
              eq(publicVisibilityFences.entity_id, events.id),
            ),
          )
          .where(eq(events.id, oldId))
          .limit(1)
      )[0];

      if (!snapshot) {
        return c.json({ ok: false, message: "イベントが見つかりません。" }, 404);
      }

      const { event: before, old_fence: oldFence } = snapshot;
      const now = eventArchiveNextRevision(before, oldId, wallNow);
      if (now === null) {
        return c.json({ ok: false, message: RENAME_MUTATION_FAILURE }, 500);
      }
      if (
        (snapshot.duplicate !== 0 && snapshot.duplicate !== 1) ||
        (snapshot.active_playlist_run !== 0 && snapshot.active_playlist_run !== 1) ||
        (snapshot.target_tombstone !== 0 && snapshot.target_tombstone !== 1)
      ) {
        throw new Error("invalid_event_rename_snapshot");
      }
      if (
        oldFence !== null &&
        (typeof oldFence.fence_token !== "string" || !oldFence.fence_token)
      ) {
        throw new Error("invalid_event_rename_fence_snapshot");
      }

      if (snapshot.duplicate === 1) {
        return c.json(
          { ok: false, message: `ID「${newId}」は既に存在します。` },
          409,
        );
      }
      if (snapshot.active_playlist_run === 1) {
        return c.json({ ok: false, message: RENAME_ACTIVE_PLAYLIST_FAILURE }, 409);
      }
      if (oldFence?.state === "release_pending") {
        return c.json({ ok: false, message: RENAME_RELEASE_PENDING_FAILURE }, 409);
      }
      if (oldFence?.reason === "event_id_rename_old_cleanup") {
        return c.json(
          { ok: false, message: "event_id_reserved_by_old_tombstone" },
          409,
        );
      }

      const linkedVideoRows = parseLinkedVideosJson(snapshot.linked_videos_json);
      if (linkedVideoRows.length > MAX_RENAME_VIDEO_REBUILD_TARGETS) {
        return c.json({ ok: false, message: RENAME_TOO_MANY_VIDEOS_FAILURE }, 409);
      }
      // G-R2-5: old-ID rename-tombstone reuse remains fail-closed pending Lead
      // disposition and coordinated R2/D1 attempt ownership.
      if (snapshot.target_tombstone === 1) {
        return c.json({ ok: false, message: RENAME_TOMBSTONE_UNAVAILABLE }, 503);
      }

      const after = { ...before, id: newId, updated_at: now };

      // Build queue batches before R2 pre-commit (0 D1 reads; single bulk
      // upsert chunk for up to 70 linked videos since 70 <= 100 chunk size).
      const [oldQueue, newQueue, videoQueue] = await Promise.all([
        buildEventChangeQueueBatch(db, {
          eventId: oldId,
          reason: "event_id_rename_old_cleanup",
          requestedByUserId: actorUserId,
          priority: "high",
          includeComposedCleanup: true,
        }),
        buildEventChangeQueueBatch(db, {
          eventId: newId,
          reason: "event_id_rename",
          requestedByUserId: actorUserId,
          priority: "high",
        }),
        linkedVideoRows.length > 0
          ? buildStaticRebuildQueueBatch(
              db,
              linkedVideoRows.map((video) => ({
                targetType: "video" as const,
                targetId: video.id,
                reason: "event_id_rename",
                priority: "high" as const,
                requestedByUserId: actorUserId,
              })),
            )
          : Promise.resolve({
              statements: [],
              expectedChanges: [],
              acceptedTargetCount: 0,
            }),
      ]);

      const renameTombstoneToken = generateId("vf");

      // Preserve exact CURRENT reference update table order and semantics.
      // `static_artifacts` and historical `audit_logs` are intentionally kept
      // on `oldId` for old-key cleanup tracking and history integrity.
      const referenceUpdates = [
        db.run(sql`UPDATE event_group_events SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE event_staff SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE videos SET primary_event_id = ${newId} WHERE primary_event_id = ${oldId}`),
        db.run(sql`UPDATE slot_reservation_groups SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE slots SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE event_youtube_playlist_sync SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE event_youtube_playlist_sync_runs SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE event_youtube_playlist_items SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE video_events SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE event_custom_questions SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE video_custom_answers SET event_id = ${newId} WHERE event_id = ${oldId}`),
        db.run(sql`UPDATE event_templates SET source_event_id = ${newId} WHERE source_event_id = ${oldId}`),
        db.run(sql`
          UPDATE notification_outbox
          SET event_id = ${newId},
              payload_json = CASE
                WHEN json_valid(payload_json) = 1 THEN replace(
                  json_set(payload_json, '$.event_id', ${newId}),
                  ${`/event/${oldId}`},
                  ${`/event/${newId}`}
                )
                ELSE replace(payload_json, ${`/event/${oldId}`}, ${`/event/${newId}`})
              END
          WHERE event_id = ${oldId}
        `),
        db.run(sql`
          UPDATE public_visibility_fences
          SET entity_id = ${newId}
          WHERE entity_type = 'event' AND entity_id = ${oldId}
            AND fence_token = ${oldFence?.fence_token ?? null}
            AND state = ${oldFence?.state ?? null}
        `),
      ];

      const renameTombstoneStatement = db
        .insert(publicVisibilityFences)
        .values({
          entity_type: "event",
          entity_id: oldId,
          fence_token: renameTombstoneToken,
          state: "blocked",
          reason: "event_id_rename_old_cleanup",
          requirements_json: null,
          blocked_at: now,
          release_requested_at: null,
          requested_by_auth_user_id: actorUserId,
          updated_at: now,
        })
        // Concurrent claim rolls back the whole batch via expected-1 assertion.
        .onConflictDoNothing();

      const eventUpdateStatement = db
        .update(events)
        .set({ id: newId, updated_at: now })
        .where(
          and(
            eq(events.id, oldId),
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
            sql`NOT EXISTS (
              SELECT 1 FROM ${eventYoutubePlaylistSync}
              WHERE ${eventYoutubePlaylistSync.event_id} = ${oldId}
                AND ${eventYoutubePlaylistSync.run_lease_token} IS NOT NULL
                AND ${eventYoutubePlaylistSync.run_lease_expires_at} > ${now}
            )`,
            sql`NOT EXISTS (
              SELECT 1 FROM ${publicVisibilityFences} AS tf
              WHERE tf.entity_type = 'event'
                AND tf.entity_id = ${newId}
                AND tf.state = 'blocked'
                AND tf.reason = 'event_id_rename_old_cleanup'
            )`,
          ),
        );

      const mutationStatements = [
        db.run(sql`PRAGMA defer_foreign_keys = on`),
        eventUpdateStatement,
        ...referenceUpdates,
        renameTombstoneStatement,
        ...oldQueue.statements,
        ...newQueue.statements,
        ...videoQueue.statements,
      ];
      const expectedMutationChanges: (number | null)[] = [
        null,
        1,
        ...referenceUpdates.map((_, index) =>
          index === referenceUpdates.length - 1 ? (oldFence ? 1 : 0) : null,
        ),
        1,
        ...oldQueue.expectedChanges,
        ...newQueue.expectedChanges,
        ...videoQueue.expectedChanges,
      ];
      const audits = [
        {
          table_name: "events" as const,
          target_id: newId,
          operation: "UPDATE" as const,
          before,
          after,
          actor_user_id: actorUserId,
          context: "event-id-rename",
          reason: `イベントIDを ${oldId} から ${newId} へ変更`,
          retention_class: "long_audit" as const,
          strict: true,
        },
      ];

      // Enforce D1 budget strictly BEFORE any externally visible R2 write,
      // sharing the exact preload validation and read count used at commit.
      const callerQueryCount =
        getRequestExecutedD1Reads(c) ?? D1_RESERVED_CALLER_QUERIES;
      const preloaded = auditPreloaded(c);
      const budget = planAtomicAuditMutationBudget({
        mutationStatements,
        expectedMutationChanges,
        audits,
        callerQueryCount,
        preloaded,
      });
      if (!budget.withinLimit) {
        return c.json({ ok: false, message: RENAME_BUDGET_FAILURE }, 409);
      }

      const host = createEventVisibilityFenceHost(c.env);
      let manifestRename: EventVisibilityFenceRenamePrecommit | null = null;
      let renameTombstone: EventVisibilityRenameTombstonePrecommit | null =
        null;

      const compensateR2BestEffort = async (): Promise<void> => {
        if (renameTombstone) {
          try {
            await compensateEventVisibilityRenameTombstoneOnD1Failure(
              renameTombstone,
              host,
            );
          } catch {
            try {
              console.warn(
                "[MIG-0652] visibility rename tombstone compensation failed",
              );
            } catch { /* best effort */ }
          }
        }
        if (manifestRename) {
          try {
            await compensateEventVisibilityFenceRenameOnD1Failure(
              manifestRename,
              host,
            );
          } catch {
            try {
              console.warn(
                "[MIG-0652] visibility fence rename compensation failed",
              );
            } catch { /* best effort */ }
          }
        }
      };

      try {
        if (oldFence?.state === "blocked") {
          manifestRename = await preCommitEventVisibilityFenceRename(
            {
              oldEventId: oldId,
              newEventId: newId,
              fenceToken: oldFence.fence_token,
              reason: oldFence.reason,
            },
            host,
          );
        }
        renameTombstone = await preCommitEventVisibilityRenameTombstone(
          {
            eventId: oldId,
            fenceToken: renameTombstoneToken,
            expectedPreviousFenceToken:
              manifestRename?.previousOldEntry?.fence_token ?? null,
            reason: "event_id_rename_old_cleanup",
          },
          host,
        );
      } catch {
        await compensateR2BestEffort();
        try {
          console.warn("[MIG-0652] EVENT_RENAME_PRECOMMIT_FAILED");
        } catch { /* best effort */ }
        return c.json({ ok: false, message: RENAME_PRECOMMIT_FAILURE }, 503);
      }

      try {
        await mutateWithAudit(db, {
          mutationStatements,
          expectedMutationChanges,
          audits,
          preloaded,
          callerQueryCount,
          // D-0603-1: Hono intentionally sends zero Queue wakes.
          // The static rebuild queue rows remain in the atomic D1 batch.
        });
      } catch {
        await compensateR2BestEffort();
        try {
          console.error("[MIG-0652] EVENT_RENAME_COMMIT_FAILED");
        } catch { /* best effort */ }
        return c.json({ ok: false, message: RENAME_MUTATION_FAILURE }, 500);
      }

      const totalQueueStatements =
        oldQueue.statements.length +
        newQueue.statements.length +
        videoQueue.statements.length;

      // Post-commit best-effort Cache API invalidation (Next revalidatePath is
      // intentionally omitted in Hono).
      try {
        await createEventPostCommitCacheHost().rename(
          oldId,
          newId,
          linkedVideoRows,
        );
      } catch {
        try {
          console.warn("[MIG-0652] EVENT_RENAME_CACHE_INVALIDATION_FAILED");
        } catch { /* the D1 commit has already succeeded */ }
      }

      return c.json(
        buildEventRenameSuccessBody(oldId, newId, totalQueueStatements),
        200,
      );
    } catch {
      try {
        console.error("[MIG-0652] EVENT_RENAME_FAILED");
      } catch { /* preserve fixed failure receipt */ }
      return c.json({ ok: false, message: RENAME_MUTATION_FAILURE }, 500);
    }
  },
);
