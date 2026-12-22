import { eq, inArray, or, sql } from "drizzle-orm";
import type { ServerCoreDb } from "../db.ts";
import {
  eventStaff,
  slotReservationGroups,
  slots,
  users,
  videoChapters,
  videoEvents,
  videoInteractions,
  videoMembers,
  videoModerationCases,
  videos,
  xIdentityRequests,
  xUserAccountLinks,
  xUserAliases,
  xUsers,
} from "@flamenode/db/schema";
import {
  assertAtomicAuditMutationBindLimits,
  assertCondition,
  mutateWithAudit,
} from "../audit/mutate.ts";
import type { QueueWakeHostLoader } from "../ports.ts";
import { buildStaticRebuildQueueBatch } from "../staticRebuild/enqueue.ts";
import type { EnqueueStaticRebuildInput } from "../staticRebuild/types.ts";
import {
  compensateXUserVisibilityOnD1Failure,
  planXUserVisibilityFenceTransition,
  preCommitXUserVisibilityTransition,
  type XUserVisibilityHost,
} from "../visibility/xUserTransition.ts";
import type { VisibilityFenceHost } from "../visibility/manifestHost.ts";
import { normalizeXId } from "@flamenode/domain/xid";
import {
  buildXIdMergeAfterState,
  buildXIdMergeBeforeState,
  xIdMergeStateMatchesSql,
} from "./mergeSafety.ts";
import { planXIdMergeD1Budget } from "./mergeBudget.ts";
import {
  X_ID_MERGE_CALLER_D1_QUERY_COUNT,
  X_ID_MERGE_SNAPSHOT_MAX_BYTES,
  X_ID_MERGE_SNAPSHOT_MAX_ROWS_PER_RELATION,
  X_ID_MERGE_SNAPSHOT_MAX_TOTAL_ROWS,
  X_ID_MERGE_STATIC_REBUILD_TARGET_LIMIT,
  X_ID_REVERT_CALLER_D1_QUERY_COUNT,
  X_ID_MERGE_REVERT_WINDOW_SECONDS,
  assertMergeRequest,
  noActiveSourceReferencesSql,
  normalizedXIdSql,
  parseSnapshot,
  type MergeRequestRow,
  type XIdMergeExecutionResult,
  type XIdMergeRestoreSnapshot,
} from "./mergeCore.ts";

/** What the merge/revert flow needs from its host: the visibility fence manifest and the Queue wake loader. */
export type XIdMergeHost = {
  visibility: XUserVisibilityHost & VisibilityFenceHost;
  loadQueueWakeHost: QueueWakeHostLoader;
};

function buildMergeStaticRebuildTargets(opts: {
  snapshot: XIdMergeRestoreSnapshot;
  sourceXUserId: string;
  targetXUserId: string;
  reason: string;
  requestedByUserId: string;
}): EnqueueStaticRebuildInput[] {
  const { snapshot } = opts;
  const targets: EnqueueStaticRebuildInput[] = [
    {
      targetType: "user",
      targetId: opts.sourceXUserId,
      reason: opts.reason,
      priority: "high",
      requestedByUserId: opts.requestedByUserId,
    },
    {
      targetType: "user",
      targetId: opts.targetXUserId,
      reason: opts.reason,
      priority: "normal",
      requestedByUserId: opts.requestedByUserId,
    },
    {
      targetType: "users_index",
      targetId: "global",
      reason: opts.reason,
      priority: "normal",
      requestedByUserId: opts.requestedByUserId,
    },
    // X ID統合はvideo_members / creator履歴 / x_user_aliasesを書き換えるため
    // member suggestions indexも必ず再生成する。
    {
      targetType: "member_suggestions",
      targetId: "global",
      reason: opts.reason,
      priority: "normal",
      requestedByUserId: opts.requestedByUserId,
    },
  ];

  const videoIds = new Set<string>();
  for (const row of snapshot.videos) videoIds.add(row.id);
  for (const row of snapshot.video_chapters) videoIds.add(row.video_id);
  for (const row of snapshot.video_members) videoIds.add(row.video_id);
  for (const row of snapshot.video_moderation_cases ?? []) videoIds.add(row.video_id);
  for (const row of snapshot.video_event_links ?? []) videoIds.add(row.video_id);

  const eventIds = new Set<string>();
  for (const row of snapshot.event_staff) eventIds.add(row.event_id);
  for (const row of snapshot.slots) eventIds.add(row.event_id);
  for (const row of snapshot.slot_reservation_groups ?? []) eventIds.add(row.event_id);
  for (const row of snapshot.videos) {
    if (row.primary_event_id) eventIds.add(row.primary_event_id);
  }
  for (const row of snapshot.video_event_links ?? []) eventIds.add(row.event_id);

  for (const videoId of videoIds) {
    targets.push({
      targetType: "video",
      targetId: videoId,
      reason: opts.reason,
      priority: "high",
      requestedByUserId: opts.requestedByUserId,
    });
  }
  for (const eventId of eventIds) {
    targets.push(
      {
        targetType: "event_base",
        targetId: eventId,
        reason: opts.reason,
        priority: "high",
        requestedByUserId: opts.requestedByUserId,
      },
      {
        targetType: "event_slots",
        targetId: eventId,
        reason: opts.reason,
        priority: "high",
        requestedByUserId: opts.requestedByUserId,
      },
      {
        targetType: "event_release",
        targetId: eventId,
        reason: opts.reason,
        priority: "high",
        requestedByUserId: opts.requestedByUserId,
      },
    );
  }

  // Video cards embed creator/member snapshots. Rebuild their global
  // projections as well; the section producers enqueue their composers after
  // the new source rows are available.
  if (videoIds.size > 0) {
    for (const targetType of [
      "random_video_pool",
      "list_recent",
      "list_popular",
      "search_index",
      "top_recommended",
      "top_latest",
      "top_nostalgic",
      "recommend_core",
    ] as const) {
      targets.push({
        targetType,
        targetId: "global",
        reason: opts.reason,
        priority: "low",
        requestedByUserId: opts.requestedByUserId,
      });
    }
  }

  return targets;
}

export async function captureXIdMergeRestoreSnapshot(
  db: ServerCoreDb,
  sourceXUserId: string,
  targetXUserId: string,
): Promise<XIdMergeRestoreSnapshot> {
  // Materializing an unbounded snapshot can exceed D1's 2MB row/string limit.
  // This single scalar query runs before every relation read, so an excessive
  // request has neither R2 nor D1 write side effects.
  const countRow = (
    await db
      .select({
        active_users: sql<number>`(SELECT COUNT(*) FROM "user" WHERE ${normalizedXIdSql("active_x_user_id", sourceXUserId)} OR ${normalizedXIdSql("active_x_user_id", targetXUserId)})`,
        account_links: sql<number>`(SELECT COUNT(*) FROM x_user_account_links WHERE x_user_id IN (${sourceXUserId}, ${targetXUserId}))`,
        videos: sql<number>`(SELECT COUNT(*) FROM videos WHERE creator_x_user_id = ${sourceXUserId})`,
        video_chapters: sql<number>`(SELECT COUNT(*) FROM video_chapters WHERE x_user_id = ${sourceXUserId})`,
        video_members: sql<number>`(SELECT COUNT(*) FROM video_members WHERE x_user_id = ${sourceXUserId})`,
        slots: sql<number>`(SELECT COUNT(*) FROM slots WHERE x_user_id = ${sourceXUserId} OR ${normalizedXIdSql("reserved_x_id_snapshot", sourceXUserId)})`,
        slot_reservation_groups: sql<number>`(SELECT COUNT(*) FROM slot_reservation_groups WHERE x_user_id = ${sourceXUserId})`,
        video_moderation_cases: sql<number>`(SELECT COUNT(*) FROM video_moderation_cases WHERE related_x_user_id = ${sourceXUserId})`,
        video_interactions: sql<number>`(SELECT COUNT(*) FROM video_interactions WHERE x_user_id IN (${sourceXUserId}, ${targetXUserId}))`,
        event_staff: sql<number>`(SELECT COUNT(*) FROM event_staff WHERE x_user_id IN (${sourceXUserId}, ${targetXUserId}))`,
        aliases: sql<number>`(SELECT COUNT(*) FROM x_user_aliases WHERE x_user_id IN (${sourceXUserId}, ${targetXUserId}) OR alias_x_id IN (${sourceXUserId}, ${targetXUserId}))`,
        video_event_links: sql<number>`(
          SELECT COUNT(*) FROM video_events WHERE video_id IN (
            SELECT id FROM videos WHERE creator_x_user_id = ${sourceXUserId}
            UNION
            SELECT video_id FROM video_chapters WHERE x_user_id = ${sourceXUserId}
            UNION
            SELECT video_id FROM video_members WHERE x_user_id = ${sourceXUserId}
            UNION
            SELECT video_id FROM slots
            WHERE video_id IS NOT NULL
              AND (x_user_id = ${sourceXUserId} OR ${normalizedXIdSql("reserved_x_id_snapshot", sourceXUserId)})
          )
        )`,
      })
      .from(sql`(SELECT 1) AS xid_snapshot_counts`)
  )[0];
  const counts = Object.entries(countRow ?? {}).map(([name, value]) => [
    name,
    Math.max(0, Number(value) || 0),
  ] as const);
  const overRelationLimit = counts.find(([, count]) =>
    count > X_ID_MERGE_SNAPSHOT_MAX_ROWS_PER_RELATION,
  );
  const totalRows = counts.reduce((total, [, count]) => total + count, 0);
  if (overRelationLimit || totalRows > X_ID_MERGE_SNAPSHOT_MAX_TOTAL_ROWS) {
    throw new Error(
      `x_id_merge_snapshot_row_limit_exceeded:${overRelationLimit?.[0] ?? "total"}`,
    );
  }

  const xUserRows = await db
    .select()
    .from(xUsers)
    .where(inArray(xUsers.id, [sourceXUserId, targetXUserId]));
  const source = xUserRows.find((row) => row.id === sourceXUserId);
  const target = xUserRows.find((row) => row.id === targetXUserId);
  if (!source || !target) throw new Error("統合元または統合先のX名義が見つかりません。");
  if (source.approval_status === "rejected" || target.approval_status === "rejected") {
    throw new Error("無効化済みのX名義は統合できません。");
  }
  if (
    !["approved", "imported"].includes(source.approval_status ?? "") ||
    !["approved", "imported"].includes(target.approval_status ?? "")
  ) {
    throw new Error("統合元と統合先は承認済みのX名義である必要があります。");
  }

  // D1 Session sequential consistency is not snapshot isolation. Reads are
  // intentionally sequential and their exact set is rechecked as a single
  // optimistic CAS assertion in the later atomic batch.
  const activeUsers = await db
    .select({ id: users.id, active_x_user_id: users.active_x_user_id })
    .from(users)
    .where(
      sql`lower(trim(ltrim(trim(${users.active_x_user_id}), '@'))) IN (lower(${sourceXUserId}), lower(${targetXUserId}))`,
    );
  const accountLinks = await db
    .select()
    .from(xUserAccountLinks)
    .where(inArray(xUserAccountLinks.x_user_id, [sourceXUserId, targetXUserId]));
  const creatorVideos = await db
    .select()
    .from(videos)
    .where(eq(videos.creator_x_user_id, sourceXUserId));
  const chapters = await db
    .select()
    .from(videoChapters)
    .where(eq(videoChapters.x_user_id, sourceXUserId));
  const members = await db
    .select()
    .from(videoMembers)
    .where(eq(videoMembers.x_user_id, sourceXUserId));
  const slotRows = await db
    .select()
    .from(slots)
    .where(
      or(
        eq(slots.x_user_id, sourceXUserId),
        sql`lower(trim(ltrim(trim(${slots.reserved_x_id_snapshot}), '@'))) = lower(${sourceXUserId})`,
      )!,
    );
  const reservationGroups = await db
    .select()
    .from(slotReservationGroups)
    .where(eq(slotReservationGroups.x_user_id, sourceXUserId));
  const moderationCases = await db
    .select()
    .from(videoModerationCases)
    .where(eq(videoModerationCases.related_x_user_id, sourceXUserId));
  const interactions = await db
    .select()
    .from(videoInteractions)
    .where(inArray(videoInteractions.x_user_id, [sourceXUserId, targetXUserId]));
  const staffRows = await db
    .select()
    .from(eventStaff)
    .where(inArray(eventStaff.x_user_id, [sourceXUserId, targetXUserId]));
  const aliases = await db
    .select()
    .from(xUserAliases)
    .where(
      or(
        inArray(xUserAliases.x_user_id, [sourceXUserId, targetXUserId]),
        inArray(xUserAliases.alias_x_id, [sourceXUserId, targetXUserId]),
      )!,
    );
  const videoEventLinks = await db
    .select()
    .from(videoEvents)
    .where(sql`
      ${videoEvents.video_id} IN (
        SELECT id FROM videos WHERE creator_x_user_id = ${sourceXUserId}
        UNION
        SELECT video_id FROM video_chapters WHERE x_user_id = ${sourceXUserId}
        UNION
        SELECT video_id FROM video_members WHERE x_user_id = ${sourceXUserId}
        UNION
        SELECT video_id FROM slots
        WHERE video_id IS NOT NULL
          AND (
            x_user_id = ${sourceXUserId}
            OR lower(trim(ltrim(trim(reserved_x_id_snapshot), '@'))) = lower(${sourceXUserId})
          )
      )
    `);

  const snapshot: XIdMergeRestoreSnapshot = {
    version: 2,
    source_x_user_id: sourceXUserId,
    target_x_user_id: targetXUserId,
    captured_at: Math.floor(Date.now() / 1000),
    source_x_user: source,
    target_x_user: target,
    active_users: activeUsers,
    account_links: accountLinks,
    videos: creatorVideos,
    video_chapters: chapters,
    video_event_links: videoEventLinks,
    video_members: members,
    slots: slotRows,
    slot_reservation_groups: reservationGroups,
    video_moderation_cases: moderationCases,
    video_interactions: interactions,
    event_staff: staffRows,
    aliases,
  };
  if (XID_MERGE_UTF8_ENCODER.encode(JSON.stringify(snapshot)).byteLength > X_ID_MERGE_SNAPSHOT_MAX_BYTES) {
    throw new Error("x_id_merge_snapshot_byte_limit_exceeded");
  }
  return snapshot;
}

export async function executeApprovedXIdMergeRequest(
  db: ServerCoreDb,
  input: {
    request: MergeRequestRow;
    actorAuthUserId: string;
  },
  host: XIdMergeHost,
): Promise<XIdMergeExecutionResult> {
  const { source, target } = assertMergeRequest(input.request);
  const snapshot = await captureXIdMergeRestoreSnapshot(db, source, target);
  const now = Math.floor(Date.now() / 1000);
  const restoreSnapshotJson = JSON.stringify(snapshot);
  const revertDeadlineAt = now + X_ID_MERGE_REVERT_WINDOW_SECONDS;

  const sourceStaff = snapshot.event_staff.filter((row) => row.x_user_id === source);
  const targetStaffByEvent = new Map(
    snapshot.event_staff
      .filter((row) => row.x_user_id === target)
      .map((row) => [row.event_id, row] as const),
  );
  const collidedStaff = sourceStaff.filter((row) => targetStaffByEvent.has(row.event_id));
  const promotedTargetStaff = collidedStaff
    .filter((row) => row.permission_preset === "owner")
    .map((row) => targetStaffByEvent.get(row.event_id)!)
    .filter((row) => row.permission_preset !== "owner");

  const sourceInteractions = snapshot.video_interactions.filter((row) => row.x_user_id === source);
  const targetInteractionKeys = new Set(
    snapshot.video_interactions
      .filter((row) => row.x_user_id === target)
      .map((row) => `${row.video_id}:${row.interaction_type}`),
  );
  const interactionCollisions = sourceInteractions.filter((row) =>
    targetInteractionKeys.has(`${row.video_id}:${row.interaction_type}`),
  );

  const sourceAliases = snapshot.aliases.filter((row) => row.x_user_id === source);
  const targetAliasIds = new Set(
    snapshot.aliases.filter((row) => row.x_user_id === target).map((row) => row.alias_x_id),
  );
  const aliasCollisions = sourceAliases.filter((row) => targetAliasIds.has(row.alias_x_id));
  const sourceLinks = snapshot.account_links.filter((row) => row.x_user_id === source);
  const activeSourceUsers = snapshot.active_users.filter(
    (row) => normalizeXId(row.active_x_user_id) === source,
  );

  const counts = {
    videos: snapshot.videos.length,
    video_chapters: snapshot.video_chapters.length,
    video_members: snapshot.video_members.length,
    slots: snapshot.slots.length,
    slot_reservation_groups: snapshot.slot_reservation_groups?.length ?? 0,
    video_moderation_cases: snapshot.video_moderation_cases?.length ?? 0,
    video_interactions: sourceInteractions.length,
    event_staff: sourceStaff.length,
    x_user_aliases: sourceAliases.length,
    x_user_account_links: sourceLinks.length,
    active_users: activeSourceUsers.length,
  };

  // Snapshot-backed list of target staff whose permission must be promoted.
  // The strict before-state D1 CAS validates this snapshot before any DML.
  // One JSON1 bind avoids D1's per-statement 100-parameter ceiling.
  const promotedTargetStaffIdsJson = JSON.stringify(
    promotedTargetStaff.map((row) => row.id),
  );
  const statements = [
    db.run(sql`
      DELETE FROM video_interactions
      WHERE x_user_id = ${source}
        AND EXISTS (
          SELECT 1 FROM video_interactions target_row
          WHERE target_row.x_user_id = ${target}
            AND target_row.video_id = video_interactions.video_id
            AND target_row.interaction_type = video_interactions.interaction_type
        )
    `),
    db.run(sql`
      DELETE FROM event_staff
      WHERE x_user_id = ${source}
        AND EXISTS (
          SELECT 1 FROM event_staff target_row
          WHERE target_row.x_user_id = ${target}
            AND target_row.event_id = event_staff.event_id
        )
    `),
    // Deleting a source alias-key and removing alias collisions are both
    // destructive filters on the same table, so one DELETE safely combines
    // their union. Its complete outcome remains protected by pre/post CAS.
    db.run(sql`
      DELETE FROM x_user_aliases
      WHERE alias_x_id = ${source}
         OR (
           x_user_id = ${source}
           AND EXISTS (
             SELECT 1 FROM x_user_aliases target_row
             WHERE target_row.x_user_id = ${target}
               AND target_row.alias_x_id = x_user_aliases.alias_x_id
           )
         )
    `),
    db.run(sql`UPDATE videos SET creator_x_user_id = ${target}, updated_at = ${now} WHERE creator_x_user_id = ${source}`),
    db.run(sql`UPDATE video_chapters SET x_user_id = ${target}, updated_at = ${now} WHERE x_user_id = ${source}`),
    db.run(sql`UPDATE video_members SET x_user_id = ${target} WHERE x_user_id = ${source}`),
    db.run(sql`
      UPDATE slots
      SET x_user_id = CASE WHEN x_user_id = ${source} THEN ${target} ELSE x_user_id END,
          reserved_x_id_snapshot = CASE
            WHEN lower(trim(ltrim(trim(reserved_x_id_snapshot), '@'))) = lower(${source})
            THEN ${target}
            ELSE reserved_x_id_snapshot
          END,
          updated_at = ${now},
          version = version + 1
      WHERE x_user_id = ${source}
         OR lower(trim(ltrim(trim(reserved_x_id_snapshot), '@'))) = lower(${source})
    `),
    db.run(sql`UPDATE slot_reservation_groups SET x_user_id = ${target}, updated_at = ${now}, version = version + 1 WHERE x_user_id = ${source}`),
    db.run(sql`UPDATE video_moderation_cases SET related_x_user_id = ${target} WHERE related_x_user_id = ${source}`),
    db.run(sql`UPDATE video_interactions SET x_user_id = ${target} WHERE x_user_id = ${source}`),
    // After colliding source rows are removed, one UPDATE both remaps the
    // surviving source staff and promotes target owners from the verified
    // snapshot. The old two UPDATEs touched disjoint row sets.
    db.run(sql`
      WITH promote AS (
        SELECT value AS staff_id FROM json_each(${promotedTargetStaffIdsJson})
      )
      UPDATE event_staff
      SET x_user_id = CASE
            WHEN x_user_id = ${source} THEN ${target} ELSE x_user_id
          END,
          permission_preset = CASE
            WHEN id IN (SELECT staff_id FROM promote) THEN 'owner'
            ELSE permission_preset
          END,
          updated_at = ${now}
      WHERE x_user_id = ${source}
         OR id IN (SELECT staff_id FROM promote)
    `),
    db.run(sql`UPDATE x_user_aliases SET x_user_id = ${target} WHERE x_user_id = ${source}`),
    db.run(sql`
      INSERT OR IGNORE INTO x_user_aliases (x_user_id, alias_x_id)
      VALUES (${target}, ${source})
    `),
    db.run(sql`
      INSERT INTO x_user_account_links (
        x_user_id, auth_user_id, link_role, created_by_request_id, created_at, updated_at
      )
      SELECT ${target}, auth_user_id, link_role, created_by_request_id, created_at, ${now}
      FROM x_user_account_links
      WHERE x_user_id = ${source}
      ON CONFLICT (x_user_id, auth_user_id) DO UPDATE SET
        link_role = CASE
          WHEN excluded.link_role = 'owner' OR x_user_account_links.link_role = 'owner'
          THEN 'owner' ELSE 'manager' END,
        created_by_request_id = COALESCE(
          x_user_account_links.created_by_request_id,
          excluded.created_by_request_id
        ),
        updated_at = excluded.updated_at
    `),
    db.run(sql`DELETE FROM x_user_account_links WHERE x_user_id = ${source}`),
    db.run(sql`
      UPDATE "user"
      SET active_x_user_id = ${target}
      WHERE lower(trim(ltrim(trim(active_x_user_id), '@'))) = lower(${source})
    `),
    db.run(sql`
      UPDATE x_users
      SET approval_status = 'rejected'
      WHERE id = ${source}
        AND approval_status IS ${snapshot.source_x_user.approval_status}
        AND EXISTS (
          SELECT 1 FROM x_users
          WHERE id = ${target}
            AND approval_status IS ${snapshot.target_x_user.approval_status}
        )
    `),
    db.run(sql`
      UPDATE x_identity_requests
      SET status = 'done',
          restore_snapshot_json = ${restoreSnapshotJson},
          revert_deadline_at = ${revertDeadlineAt},
          updated_at = ${now}
      WHERE id = ${input.request.id}
        AND request_type = 'merge'
        AND status = 'approved'
        AND updated_at = ${input.request.updated_at}
        AND ${noActiveSourceReferencesSql(source)}
    `),
  ];

  const visibilityFence = await planXUserVisibilityFenceTransition({
    db,
    xUserId: source,
    previousStatus: snapshot.source_x_user.approval_status,
    nextStatus: "rejected",
    actorUserId: input.actorAuthUserId,
    reason: "x_id_merge_source_rejected",
    now,
  }, host.visibility);
  const queue = await buildStaticRebuildQueueBatch(
    db,
    buildMergeStaticRebuildTargets({
      snapshot,
      sourceXUserId: source,
      targetXUserId: target,
      reason: "x_id_merge",
      requestedByUserId: input.actorAuthUserId,
    }),
  );
  if (queue.acceptedTargetCount > X_ID_MERGE_STATIC_REBUILD_TARGET_LIMIT) {
    throw new Error("x_id_merge_static_rebuild_target_limit_exceeded");
  }
  const mutationStatements = [
    ...statements,
    ...visibilityFence.mutationStatements,
    ...queue.statements,
  ];

  const beforeState = buildXIdMergeBeforeState(snapshot);
  const afterState = buildXIdMergeAfterState(snapshot, {
    sourceXUserId: source,
    targetXUserId: target,
    now,
  });
  // A single summary audit keeps all supported staff fan-out inside one audit
  // chunk. The immutable parent restore snapshot remains the detailed source
  // of truth; this record identifies every staff row affected by the merge.
  const changedEventStaffIds = new Set([
    ...sourceStaff.map((row) => row.id),
    ...promotedTargetStaff.map((row) => row.id),
  ]);
  const changedEventStaffRows = snapshot.event_staff.filter((row) =>
    changedEventStaffIds.has(row.id),
  );
  const eventStaffAudit = changedEventStaffRows.length > 0
    ? [{
        table_name: "event_staff" as const,
        target_id: `x-id-merge:${source}->${target}`,
        operation: "UPDATE" as const,
        before: {
          rows: changedEventStaffRows.map((row) => ({
            id: row.id,
            event_id: row.event_id,
            x_user_id: row.x_user_id,
            permission_preset: row.permission_preset,
          })),
        },
        after: {
          rows: afterState.event_staff
            .filter((row) => changedEventStaffIds.has(String(row.id)))
            .map((row) => ({
            id: row.id,
            event_id: row.event_id,
            x_user_id: row.x_user_id,
              permission_preset: row.permission_preset,
            })),
        },
        actor_user_id: input.actorAuthUserId,
        reason: `X ID統合で変更したイベントスタッフ行: @${source} → @${target}`,
        context: "x-id-merge:event-staff",
        retention_class: "long_audit" as const,
        restore_strategy: "none" as const,
      }]
    : [];
  const expectedMutationChanges = [
    ...statements.map((_, index) => (index >= statements.length - 2 ? 1 : null)),
    ...visibilityFence.expectedMutationChanges,
    ...queue.expectedChanges,
  ];
  const audits = [
    ...eventStaffAudit,
    {
      table_name: "x_users" as const,
      target_id: source,
      operation: "MERGE" as const,
      before: {
        source_x_user: snapshot.source_x_user,
        target_x_user: snapshot.target_x_user,
        counts,
      },
      after: {
        source_x_user_id: source,
        merged_into_x_user_id: target,
        source_approval_status: "rejected",
        counts,
        collision_counts: {
          video_interactions: interactionCollisions.length,
          event_staff: collidedStaff.length,
          promoted_event_staff: promotedTargetStaff.length,
          x_user_aliases: aliasCollisions.length,
        },
      },
      actor_user_id: input.actorAuthUserId,
      reason: "承認済みX ID統合申請を原子的に実行",
      context: "x-id-merge",
      retention_class: "long_audit" as const,
      restore_strategy: "none" as const,
    },
    {
      table_name: "x_identity_requests" as const,
      target_id: input.request.id,
      operation: "UPDATE" as const,
      before: input.request,
      after: {
        ...input.request,
        status: "done",
        restore_snapshot_json: "[internal snapshot stored]",
        revert_deadline_at: revertDeadlineAt,
        updated_at: now,
      },
      actor_user_id: input.actorAuthUserId,
      reason: "統合完了・復元情報・差し戻し期限を同時保存",
      context: "x-id-merge:request",
      retention_class: "long_audit" as const,
      restore_strategy: "none" as const,
    },
    {
      table_name: "user" as const,
      target_id: `active-x:${source}->${target}`,
      operation: "UPDATE" as const,
      before: { users: activeSourceUsers },
      after: { active_x_user_id: target, count: activeSourceUsers.length },
      actor_user_id: input.actorAuthUserId,
      reason: "統合元を利用中のアクティブX名義を統合先へ更新",
      context: "x-id-merge:active-x",
      retention_class: "long_audit" as const,
      restore_strategy: "none" as const,
    },
  ];
  const atomicMutation = {
    mutationStatements,
    expectedMutationChanges,
    preMutationAssertions: [
      db.run(assertCondition(xIdMergeStateMatchesSql(beforeState, {
        sourceXUserId: source,
        targetXUserId: target,
        phase: "before",
      }))),
    ],
    postMutationAssertions: [
      db.run(assertCondition(sql`
        ${xIdMergeStateMatchesSql(afterState, {
          sourceXUserId: source,
          targetXUserId: target,
          phase: "after",
        })}
        AND ${noActiveSourceReferencesSql(source)}
        AND EXISTS (
          SELECT 1 FROM x_identity_requests
          WHERE id = ${input.request.id}
            AND request_type = 'merge'
            AND status = 'done'
            AND revert_deadline_at = ${revertDeadlineAt}
        )
      `)),
    ],
    audits,
    callerQueryCount:
      X_ID_MERGE_CALLER_D1_QUERY_COUNT +
      (visibilityFence.fenceToken ? 1 : 0),
    staticRebuildWakeSource: queue.statements.length > 0 ? "admin" as const : undefined,
  };
  const budget = planXIdMergeD1Budget(atomicMutation);
  if (!budget.withinLimit) {
    throw new Error(`x_id_merge_d1_budget_exceeded:${budget.totalQueryCount}`);
  }
  // Must complete before the R2 visibility manifest becomes externally visible.
  // This compiles the actual D1 statements (including the snapshot CAS), not a
  // hand-maintained estimate of their bind count.
  assertAtomicAuditMutationBindLimits(db, atomicMutation);

  try {
    if (visibilityFence.fenceToken) {
      await preCommitXUserVisibilityTransition({
        xUserId: source,
        fenceToken: visibilityFence.fenceToken,
        reason: "x_id_merge_source_rejected",
      }, host.visibility);
    }
    await mutateWithAudit(db, atomicMutation, host.loadQueueWakeHost);
  } catch (error) {
    if (visibilityFence.fenceToken) {
      await compensateXUserVisibilityOnD1Failure({
        db,
        xUserId: source,
        fenceToken: visibilityFence.fenceToken,
      }, host.visibility);
    }
    throw error;
  }

  return { counts, restoreSnapshotJson, revertDeadlineAt };
}

export async function restoreApprovedXIdMergeRevertRequest(
  db: ServerCoreDb,
  input: {
    request: MergeRequestRow;
    parentRequest: MergeRequestRow;
    actorAuthUserId: string;
  },
  host: XIdMergeHost,
): Promise<Record<string, number>> {
  if (input.request.request_type !== "revert_merge") {
    throw new Error("差し戻し申請ではありません。");
  }
  if (input.request.status !== "pending" && input.request.status !== "approved") {
    throw new Error("この差し戻し申請は処理できません。");
  }
  if (input.parentRequest.request_type !== "merge" || input.parentRequest.status !== "done") {
    throw new Error("親統合申請が完了状態ではありません。");
  }
  if (input.request.parent_request_id !== input.parentRequest.id) {
    throw new Error("親統合申請が一致しません。");
  }
  if (!input.request.revert_deadline_at) {
    throw new Error("差し戻しに必要な期限情報がありません。");
  }
  // The completed merge request is immutable restore state. Revert children no
  // longer copy this potentially large JSON payload, which also keeps their
  // pending INSERT safely below D1's SQL text limit.
  if (!input.parentRequest.restore_snapshot_json) {
    throw new Error("親統合申請に差し戻し用snapshotがありません。");
  }
  const now = Math.floor(Date.now() / 1000);
  if (
    !Number.isFinite(input.request.revert_deadline_at) ||
    input.request.revert_deadline_at < now
  ) {
    throw new Error("統合の差し戻し期限を過ぎています。");
  }
  const snapshot = parseSnapshot(input.parentRequest.restore_snapshot_json);
  const source = snapshot.source_x_user_id;
  const target = snapshot.target_x_user_id;
  if (
    normalizeXId(input.parentRequest.source_x_user_id) !== source ||
    normalizeXId(input.parentRequest.target_x_user_id) !== target
  ) {
    throw new Error("親統合申請と復元snapshotのX名義が一致しません。");
  }
  const videosJson = JSON.stringify(snapshot.videos);
  const videoChaptersJson = JSON.stringify(snapshot.video_chapters);
  const videoMembersJson = JSON.stringify(snapshot.video_members);
  const slotsJson = JSON.stringify(snapshot.slots);
  const slotReservationGroupsJson = JSON.stringify(snapshot.slot_reservation_groups);
  const videoModerationCasesJson = JSON.stringify(snapshot.video_moderation_cases);
  const videoInteractionsJson = JSON.stringify(snapshot.video_interactions);
  const eventStaffJson = JSON.stringify(snapshot.event_staff);
  const aliasesJson = JSON.stringify(snapshot.aliases);
  const accountLinksJson = JSON.stringify(snapshot.account_links);
  const activeUsersJson = JSON.stringify(snapshot.active_users);
  const beforeState = buildXIdMergeBeforeState(snapshot);
  const afterState = buildXIdMergeAfterState(snapshot, {
    sourceXUserId: source,
    targetXUserId: target,
    // The merge request update is in the same transaction as the identity
    // moves, so it is the authoritative timestamp for the expected after set.
    now: input.parentRequest.updated_at,
  });
  const activeSourceUsers = snapshot.active_users.filter(
    (row) => normalizeXId(row.active_x_user_id) === source,
  );

  // Do not replace source/target collections. Every statement below reverses
  // only a row/value written by this merge; the precondition immediately
  // before the batch rejects any post-merge edit instead of deleting it.
  // Each statement binds only its own table slice once via CTE to avoid
  // repeating the full snapshot JSON 44 times across the D1 batch.
  const statements = [
    db.run(sql`
      WITH snap(data) AS (VALUES (${videosJson}))
      UPDATE videos
      SET creator_x_user_id = ${source},
          updated_at = (SELECT json_extract(value, '$.updated_at')
                        FROM snap, json_each(snap.data)
                        WHERE json_extract(value, '$.id') = videos.id)
      WHERE creator_x_user_id = ${target}
        AND id IN (SELECT json_extract(value, '$.id') FROM snap, json_each(snap.data))
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${videoChaptersJson}))
      UPDATE video_chapters
      SET x_user_id = ${source},
          updated_at = (SELECT json_extract(value, '$.updated_at')
                        FROM snap, json_each(snap.data)
                        WHERE json_extract(value, '$.id') = video_chapters.id)
      WHERE x_user_id = ${target}
        AND id IN (SELECT json_extract(value, '$.id') FROM snap, json_each(snap.data))
    `),
    db.run(sql`
      UPDATE video_members SET x_user_id = ${source}
      WHERE x_user_id = ${target}
        AND id IN (SELECT json_extract(value, '$.id') FROM json_each(${videoMembersJson}))
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${slotsJson}))
      UPDATE slots SET
        x_user_id = (SELECT json_extract(value, '$.x_user_id') FROM snap, json_each(snap.data) WHERE json_extract(value, '$.id') = slots.id),
        reserved_x_id_snapshot = (SELECT json_extract(value, '$.reserved_x_id_snapshot') FROM snap, json_each(snap.data) WHERE json_extract(value, '$.id') = slots.id),
        updated_at = (SELECT json_extract(value, '$.updated_at') FROM snap, json_each(snap.data) WHERE json_extract(value, '$.id') = slots.id),
        version = (SELECT json_extract(value, '$.version') FROM snap, json_each(snap.data) WHERE json_extract(value, '$.id') = slots.id)
      WHERE id IN (SELECT json_extract(value, '$.id') FROM snap, json_each(snap.data))
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${slotReservationGroupsJson}))
      UPDATE slot_reservation_groups SET
        x_user_id = ${source},
        updated_at = (SELECT json_extract(value, '$.updated_at') FROM snap, json_each(snap.data) WHERE json_extract(value, '$.id') = slot_reservation_groups.id),
        version = (SELECT json_extract(value, '$.version') FROM snap, json_each(snap.data) WHERE json_extract(value, '$.id') = slot_reservation_groups.id)
      WHERE x_user_id = ${target}
        AND id IN (SELECT json_extract(value, '$.id') FROM snap, json_each(snap.data))
    `),
    db.run(sql`
      UPDATE video_moderation_cases SET related_x_user_id = ${source}
      WHERE related_x_user_id = ${target}
        AND id IN (SELECT json_extract(value, '$.id') FROM json_each(${videoModerationCasesJson}))
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${videoInteractionsJson}))
      UPDATE video_interactions SET x_user_id = ${source}
      WHERE x_user_id = ${target}
        AND (video_id, interaction_type) IN (
          SELECT json_extract(source_row.value, '$.video_id'), json_extract(source_row.value, '$.interaction_type')
          FROM snap, json_each(snap.data) AS source_row
          WHERE json_extract(source_row.value, '$.x_user_id') = ${source}
            AND NOT EXISTS (
              SELECT 1 FROM snap, json_each(snap.data) AS target_row
              WHERE json_extract(target_row.value, '$.x_user_id') = ${target}
                AND json_extract(target_row.value, '$.video_id') = json_extract(source_row.value, '$.video_id')
                AND json_extract(target_row.value, '$.interaction_type') = json_extract(source_row.value, '$.interaction_type')
            )
        )
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${videoInteractionsJson}))
      INSERT INTO video_interactions (x_user_id, video_id, interaction_type, created_at)
      SELECT ${source}, json_extract(source_row.value, '$.video_id'),
             json_extract(source_row.value, '$.interaction_type'), json_extract(source_row.value, '$.created_at')
      FROM snap, json_each(snap.data) AS source_row
      WHERE json_extract(source_row.value, '$.x_user_id') = ${source}
        AND EXISTS (
          SELECT 1 FROM snap, json_each(snap.data) AS target_row
          WHERE json_extract(target_row.value, '$.x_user_id') = ${target}
            AND json_extract(target_row.value, '$.video_id') = json_extract(source_row.value, '$.video_id')
            AND json_extract(target_row.value, '$.interaction_type') = json_extract(source_row.value, '$.interaction_type')
        )
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${eventStaffJson}))
      UPDATE event_staff SET
        permission_preset = (SELECT json_extract(target_row.value, '$.permission_preset') FROM snap, json_each(snap.data) AS target_row WHERE json_extract(target_row.value, '$.id') = event_staff.id),
        updated_at = (SELECT json_extract(target_row.value, '$.updated_at') FROM snap, json_each(snap.data) AS target_row WHERE json_extract(target_row.value, '$.id') = event_staff.id)
      WHERE x_user_id = ${target}
        AND id IN (
          SELECT json_extract(target_row.value, '$.id')
          FROM snap, json_each(snap.data) AS target_row
          WHERE json_extract(target_row.value, '$.x_user_id') = ${target}
            AND json_extract(target_row.value, '$.permission_preset') <> 'owner'
            AND EXISTS (
              SELECT 1 FROM snap, json_each(snap.data) AS source_row
              WHERE json_extract(source_row.value, '$.x_user_id') = ${source}
                AND json_extract(source_row.value, '$.event_id') = json_extract(target_row.value, '$.event_id')
                AND json_extract(source_row.value, '$.permission_preset') = 'owner'
            )
        )
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${eventStaffJson}))
      UPDATE event_staff SET
        x_user_id = ${source},
        updated_at = (SELECT json_extract(source_row.value, '$.updated_at') FROM snap, json_each(snap.data) AS source_row WHERE json_extract(source_row.value, '$.id') = event_staff.id)
      WHERE x_user_id = ${target}
        AND id IN (
          SELECT json_extract(source_row.value, '$.id')
          FROM snap, json_each(snap.data) AS source_row
          WHERE json_extract(source_row.value, '$.x_user_id') = ${source}
            AND NOT EXISTS (
              SELECT 1 FROM snap, json_each(snap.data) AS target_row
              WHERE json_extract(target_row.value, '$.x_user_id') = ${target}
                AND json_extract(target_row.value, '$.event_id') = json_extract(source_row.value, '$.event_id')
            )
        )
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${eventStaffJson}))
      INSERT INTO event_staff (
        id, event_id, x_user_id, display_name, permission_preset,
        custom_permission_keys_json, is_public, public_role_label,
        approved_by_auth_user_id, approved_at, created_at, updated_at
      )
      SELECT
        json_extract(source_row.value, '$.id'), json_extract(source_row.value, '$.event_id'), ${source},
        json_extract(source_row.value, '$.display_name'), json_extract(source_row.value, '$.permission_preset'),
        json_extract(source_row.value, '$.custom_permission_keys_json'), json_extract(source_row.value, '$.is_public'),
        json_extract(source_row.value, '$.public_role_label'), json_extract(source_row.value, '$.approved_by_auth_user_id'),
        json_extract(source_row.value, '$.approved_at'), json_extract(source_row.value, '$.created_at'), json_extract(source_row.value, '$.updated_at')
      FROM snap, json_each(snap.data) AS source_row
      WHERE json_extract(source_row.value, '$.x_user_id') = ${source}
        AND EXISTS (
          SELECT 1 FROM snap, json_each(snap.data) AS target_row
          WHERE json_extract(target_row.value, '$.x_user_id') = ${target}
            AND json_extract(target_row.value, '$.event_id') = json_extract(source_row.value, '$.event_id')
        )
    `),
    db.run(sql`
      DELETE FROM x_user_aliases
      WHERE x_user_id = ${target} AND alias_x_id = ${source}
        AND NOT EXISTS (
          SELECT 1 FROM json_each(${aliasesJson})
          WHERE json_extract(value, '$.x_user_id') = ${target}
            AND json_extract(value, '$.alias_x_id') = ${source}
        )
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${aliasesJson}))
      UPDATE x_user_aliases SET x_user_id = ${source}
      WHERE x_user_id = ${target}
        AND alias_x_id <> ${source}
        AND alias_x_id IN (
          SELECT json_extract(source_row.value, '$.alias_x_id')
          FROM snap, json_each(snap.data) AS source_row
          WHERE json_extract(source_row.value, '$.x_user_id') = ${source}
            AND NOT EXISTS (
              SELECT 1 FROM snap, json_each(snap.data) AS target_row
              WHERE json_extract(target_row.value, '$.x_user_id') = ${target}
                AND json_extract(target_row.value, '$.alias_x_id') = json_extract(source_row.value, '$.alias_x_id')
            )
        )
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${aliasesJson}))
      INSERT OR IGNORE INTO x_user_aliases (x_user_id, alias_x_id)
      SELECT json_extract(value, '$.x_user_id'), json_extract(value, '$.alias_x_id')
      FROM snap, json_each(snap.data)
      WHERE json_extract(value, '$.alias_x_id') = ${source}
         OR (
           json_extract(value, '$.x_user_id') = ${source}
           AND EXISTS (
             SELECT 1 FROM snap, json_each(snap.data) AS target_row
             WHERE json_extract(target_row.value, '$.x_user_id') = ${target}
               AND json_extract(target_row.value, '$.alias_x_id') = json_extract(value, '$.alias_x_id')
           )
         )
    `),
    db.run(sql`
      INSERT INTO x_user_account_links (
        x_user_id, auth_user_id, link_role, created_by_request_id, created_at, updated_at
      )
      SELECT ${source}, json_extract(value, '$.auth_user_id'), json_extract(value, '$.link_role'),
             json_extract(value, '$.created_by_request_id'), json_extract(value, '$.created_at'), json_extract(value, '$.updated_at')
      FROM json_each(${accountLinksJson})
      WHERE json_extract(value, '$.x_user_id') = ${source}
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${accountLinksJson}))
      DELETE FROM x_user_account_links
      WHERE x_user_id = ${target}
        AND auth_user_id IN (
          SELECT json_extract(source_row.value, '$.auth_user_id')
          FROM snap, json_each(snap.data) AS source_row
          WHERE json_extract(source_row.value, '$.x_user_id') = ${source}
            AND NOT EXISTS (
              SELECT 1 FROM snap, json_each(snap.data) AS target_row
              WHERE json_extract(target_row.value, '$.x_user_id') = ${target}
                AND json_extract(target_row.value, '$.auth_user_id') = json_extract(source_row.value, '$.auth_user_id')
            )
        )
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${accountLinksJson}))
      UPDATE x_user_account_links SET
        link_role = (SELECT json_extract(target_row.value, '$.link_role') FROM snap, json_each(snap.data) AS target_row WHERE json_extract(target_row.value, '$.x_user_id') = ${target} AND json_extract(target_row.value, '$.auth_user_id') = x_user_account_links.auth_user_id),
        created_by_request_id = (SELECT json_extract(target_row.value, '$.created_by_request_id') FROM snap, json_each(snap.data) AS target_row WHERE json_extract(target_row.value, '$.x_user_id') = ${target} AND json_extract(target_row.value, '$.auth_user_id') = x_user_account_links.auth_user_id),
        created_at = (SELECT json_extract(target_row.value, '$.created_at') FROM snap, json_each(snap.data) AS target_row WHERE json_extract(target_row.value, '$.x_user_id') = ${target} AND json_extract(target_row.value, '$.auth_user_id') = x_user_account_links.auth_user_id),
        updated_at = (SELECT json_extract(target_row.value, '$.updated_at') FROM snap, json_each(snap.data) AS target_row WHERE json_extract(target_row.value, '$.x_user_id') = ${target} AND json_extract(target_row.value, '$.auth_user_id') = x_user_account_links.auth_user_id)
      WHERE x_user_id = ${target}
        AND auth_user_id IN (
          SELECT json_extract(source_row.value, '$.auth_user_id')
          FROM snap, json_each(snap.data) AS source_row
          WHERE json_extract(source_row.value, '$.x_user_id') = ${source}
            AND EXISTS (
              SELECT 1 FROM snap, json_each(snap.data) AS target_row
              WHERE json_extract(target_row.value, '$.x_user_id') = ${target}
                AND json_extract(target_row.value, '$.auth_user_id') = json_extract(source_row.value, '$.auth_user_id')
            )
        )
    `),
    db.run(sql`
      WITH snap(data) AS (VALUES (${activeUsersJson}))
      UPDATE "user"
      SET active_x_user_id = (
        SELECT json_extract(value, '$.active_x_user_id')
        FROM snap, json_each(snap.data)
        WHERE json_extract(value, '$.id') = "user".id
      )
      WHERE active_x_user_id = ${target}
        AND id IN (SELECT json_extract(value, '$.id') FROM snap, json_each(snap.data))
        AND id IN (
          SELECT json_extract(value, '$.id')
          FROM snap, json_each(snap.data)
          WHERE lower(trim(ltrim(trim(json_extract(value, '$.active_x_user_id')), '@'))) = lower(${source})
        )
    `),
    db.run(sql`
      UPDATE x_users
      SET approval_status = ${snapshot.source_x_user.approval_status}
      WHERE id = ${source}
        AND approval_status = 'rejected'
        AND EXISTS (
          SELECT 1 FROM x_users
          WHERE id = ${target}
            AND approval_status IS ${snapshot.target_x_user.approval_status}
        )
    `),
    db.run(sql`
      UPDATE x_identity_requests
      SET status = 'done', updated_at = ${now}
      WHERE id = ${input.request.id}
        AND request_type = 'revert_merge'
        AND status IN ('pending', 'approved')
        AND updated_at = ${input.request.updated_at}
    `),
    db.run(sql`
      UPDATE x_identity_requests
      SET revert_deadline_at = ${now}, updated_at = ${now}
      WHERE id = ${input.parentRequest.id}
        AND request_type = 'merge'
        AND status = 'done'
        AND updated_at = ${input.parentRequest.updated_at}
    `),
  ];

  const visibilityFence = await planXUserVisibilityFenceTransition({
    db,
    xUserId: source,
    previousStatus: "rejected",
    nextStatus: snapshot.source_x_user.approval_status,
    actorUserId: input.actorAuthUserId,
    reason: "x_id_merge_revert_source_restored",
    now,
  }, host.visibility);
  const queue = await buildStaticRebuildQueueBatch(
    db,
    buildMergeStaticRebuildTargets({
      snapshot,
      sourceXUserId: source,
      targetXUserId: target,
      reason: "x_id_merge_revert",
      requestedByUserId: input.actorAuthUserId,
    }),
  );
  const mutationStatements = [
    ...statements,
    ...visibilityFence.mutationStatements,
    ...queue.statements,
  ];
  if (queue.acceptedTargetCount > X_ID_MERGE_STATIC_REBUILD_TARGET_LIMIT) {
    throw new Error("x_id_merge_static_rebuild_target_limit_exceeded");
  }
  const expectedMutationChanges = [
    // Relation DML is protected by the full before/after state assertions
    // below. Keep strict row-count CAS for the three request/identity rows.
    ...statements.map((_, index) =>
      index >= statements.length - 3 ? 1 : null,
    ),
    ...visibilityFence.expectedMutationChanges,
    ...queue.expectedChanges,
  ];
  const audits = [
    {
      table_name: "x_users" as const,
      target_id: source,
      operation: "RESTORE" as const,
      before: { merged_into_x_user_id: target, approval_status: "rejected" },
      after: {
        source_x_user_id: source,
        target_x_user_id: target,
        approval_status: snapshot.source_x_user.approval_status,
        restored_from_snapshot_at: snapshot.captured_at,
      },
      actor_user_id: input.actorAuthUserId,
      reason: "X ID統合を期限内に原子的に差し戻し",
      context: "x-id-merge-revert",
      retention_class: "long_audit" as const,
      restore_strategy: "none" as const,
    },
    {
      table_name: "x_identity_requests" as const,
      target_id: input.request.id,
      operation: "UPDATE" as const,
      before: input.request,
      after: { ...input.request, status: "done", updated_at: now },
      actor_user_id: input.actorAuthUserId,
      reason: "X ID統合の差し戻し完了を同時保存",
      context: "x-id-merge-revert:request",
      retention_class: "long_audit" as const,
      restore_strategy: "none" as const,
    },
  ];
  const atomicMutation = {
    mutationStatements,
    expectedMutationChanges,
    preMutationAssertions: [
      db.run(assertCondition(sql`
        ${xIdMergeStateMatchesSql(afterState, {
          sourceXUserId: source,
          targetXUserId: target,
          phase: "after",
        })}
        AND EXISTS (
          SELECT 1 FROM x_identity_requests
          WHERE id = ${input.request.id}
            AND request_type = 'revert_merge'
            AND parent_request_id = ${input.parentRequest.id}
            AND status IN ('pending', 'approved')
            AND updated_at = ${input.request.updated_at}
            AND revert_deadline_at = ${input.request.revert_deadline_at}
        )
        AND EXISTS (
          SELECT 1 FROM x_identity_requests
          WHERE id = ${input.parentRequest.id}
            AND request_type = 'merge'
            AND status = 'done'
            AND restore_snapshot_json IS NOT NULL
            AND updated_at = ${input.parentRequest.updated_at}
        )
      `)),
    ],
    postMutationAssertions: [
      db.run(assertCondition(sql`
        ${xIdMergeStateMatchesSql(beforeState, {
          sourceXUserId: source,
          targetXUserId: target,
          phase: "before",
        })}
        AND EXISTS (
          SELECT 1 FROM x_identity_requests
          WHERE id = ${input.request.id}
            AND request_type = 'revert_merge'
            AND status = 'done'
            AND updated_at = ${now}
        )
        AND EXISTS (
          SELECT 1 FROM x_identity_requests
          WHERE id = ${input.parentRequest.id}
            AND request_type = 'merge'
            AND status = 'done'
            AND revert_deadline_at = ${now}
            AND updated_at = ${now}
        )
      `)),
    ],
    audits,
    callerQueryCount:
      X_ID_REVERT_CALLER_D1_QUERY_COUNT +
      (visibilityFence.fenceToken ? 1 : 0),
    staticRebuildWakeSource: queue.statements.length > 0 ? "admin" as const : undefined,
  };
  const budget = planXIdMergeD1Budget(atomicMutation);
  if (!budget.withinLimit) {
    throw new Error(`x_id_merge_revert_d1_budget_exceeded:${budget.totalQueryCount}`);
  }
  assertAtomicAuditMutationBindLimits(db, atomicMutation);

  try {
    if (visibilityFence.fenceToken) {
      await preCommitXUserVisibilityTransition({
        xUserId: source,
        fenceToken: visibilityFence.fenceToken,
        reason: "x_id_merge_revert_source_restored",
      }, host.visibility);
    }
    await mutateWithAudit(db, atomicMutation, host.loadQueueWakeHost);
  } catch (error) {
    if (visibilityFence.fenceToken) {
      await compensateXUserVisibilityOnD1Failure({
        db,
        xUserId: source,
        fenceToken: visibilityFence.fenceToken,
      }, host.visibility);
    }
    throw error;
  }

  return {
    videos: snapshot.videos.length,
    video_chapters: snapshot.video_chapters.length,
    video_members: snapshot.video_members.length,
    slots: snapshot.slots.length,
    video_interactions: snapshot.video_interactions.length,
    event_staff: snapshot.event_staff.length,
    x_user_aliases: snapshot.aliases.length,
    x_user_account_links: snapshot.account_links.length,
    active_users: activeSourceUsers.length,
  };
}

const XID_MERGE_UTF8_ENCODER = new TextEncoder();
