/**
 * MIG-0650 U03p: SA-085 strict video collaboration metadata mutation + audit
 * planner shared by the current Next action and future UNMOUNTED Hono host.
 *
 * Do not execute these statements individually: the caller must append this
 * plan inside the SAME member-set CAS, member/chapter mutations, strict audit
 * and rebuild queue D1 batch. No authorization, D1 execution or Queue wake here.
 */
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { videos } from "@flamenode/db/schema";
import type { ServerCoreDb } from "../db.ts";
import type { WriteAuditLogInput } from "../audit/types.ts";
import { MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS } from "../staticRebuild/hooks.ts";

type VideoMetadata = Pick<
  typeof videos.$inferSelect,
  "id" | "collaboration_type" | "updated_at"
>;

export function buildAdminVideoMemberMetadataPlan(
  db: ServerCoreDb,
  input: {
    target: VideoMetadata;
    nextCollaborationType: "collab" | "individual";
    now: number;
    actorUserId: string;
    publicContentChanged: boolean;
    /** Hono candidate's server-read target used by audit and public fanout.
     * Omit only on the existing CURRENT bridge; its SQL remains unchanged. */
    authorizedSnapshot?: {
      visibilityStatus: string;
      creatorXUserId: string | null;
      primaryEventId: string | null;
      linkedEventIds?: readonly string[];
    };
  },
): {
  statements: BatchItem<"sqlite">[];
  expectedChanges: Array<number | null>;
  audits: WriteAuditLogInput[];
} {
  if (!input.publicContentChanged) {
    return { statements: [], expectedChanges: [], audits: [] };
  }
  const { target, nextCollaborationType, now, actorUserId, authorizedSnapshot } = input;
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new RangeError("video_admin_member_metadata_invalid_now");
  }
  const targetId = target.id;
  const targetUpdatedAt = target.updated_at;
  const targetCollaborationType = target.collaboration_type;
  const rawLinkedEventIds = authorizedSnapshot?.linkedEventIds;
  let linkedEventIds: string[] | undefined;
  if (rawLinkedEventIds !== undefined) {
    if (!Array.isArray(rawLinkedEventIds) || rawLinkedEventIds.length > MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS) {
      throw new RangeError("video_admin_member_metadata_invalid_linked_events");
    }
    const snapshot: string[] = [];
    for (let index = 0; index < rawLinkedEventIds.length; index += 1) {
      if (!Object.hasOwn(rawLinkedEventIds, index)) {
        throw new RangeError("video_admin_member_metadata_invalid_linked_events");
      }
      const id = rawLinkedEventIds[index];
      if (typeof id !== "string" || !id || id.trim() !== id) {
        throw new RangeError("video_admin_member_metadata_invalid_linked_events");
      }
      snapshot.push(id);
    }
    if (new Set(snapshot).size !== snapshot.length) {
      throw new RangeError("video_admin_member_metadata_invalid_linked_events");
    }
    linkedEventIds = snapshot;
  }
  // The Hono candidate derives the audit and public rebuild effects from
  // this target snapshot. A concurrent metadata/visibility/creator/primary-event edit
  // must not pass merely because UPDATE by ID still changes one row.
  // Keep the same UPDATE and existing exact changes() rollback assertion.
  // CURRENT's existing caller deliberately retains its original predicate.
  const condition = authorizedSnapshot === undefined
    ? eq(videos.id, targetId)
    : and(
        eq(videos.id, targetId),
        sql`${videos.updated_at} IS ${targetUpdatedAt}`,
        sql`${videos.collaboration_type} COLLATE BINARY IS ${targetCollaborationType}`,
        sql`${videos.visibility_status} COLLATE BINARY IS ${authorizedSnapshot.visibilityStatus}`,
        sql`${videos.creator_x_user_id} COLLATE BINARY IS ${authorizedSnapshot.creatorXUserId}`,
        sql`${videos.primary_event_id} COLLATE BINARY IS ${authorizedSnapshot.primaryEventId}`,
        ...(linkedEventIds === undefined ? [] : [sql`(
          (SELECT COUNT(*) FROM (SELECT 1 FROM video_events WHERE video_id = ${targetId} LIMIT ${linkedEventIds.length + 1})) = ${linkedEventIds.length}
          AND NOT EXISTS (SELECT 1 FROM json_each(${JSON.stringify(linkedEventIds)}) AS e
            WHERE NOT EXISTS (SELECT 1 FROM video_events WHERE video_id = ${targetId} AND event_id = e.value COLLATE BINARY))
        )`]),
      );
  return {
    statements: [
      db.update(videos).set({
        collaboration_type: nextCollaborationType,
        updated_at: now,
      }).where(condition),
    ],
    expectedChanges: [1],
    audits: [{
      table_name: "videos",
      target_id: targetId,
      operation: "UPDATE",
      before: {
        id: targetId,
        collaboration_type: targetCollaborationType,
        updated_at: targetUpdatedAt,
      },
      after: {
        id: targetId,
        collaboration_type: nextCollaborationType,
        updated_at: now,
      },
      actor_user_id: actorUserId,
      context: "admin-video-members",
      reason: "参加者設定から合作区分を同期",
      retention_class: "normal",
      restore_strategy: "none",
      strict: true,
    }],
  };
}
