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
  const linkedEventIds = authorizedSnapshot?.linkedEventIds;
  if (linkedEventIds !== undefined && (
    !Array.isArray(linkedEventIds) || linkedEventIds.length > MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS ||
    Array.from(linkedEventIds).some(id => typeof id !== "string" || !id || id.trim() !== id) ||
    new Set(linkedEventIds).size !== linkedEventIds.length
  )) throw new RangeError("video_admin_member_metadata_invalid_linked_events");
  // The Hono candidate derives the audit and public rebuild effects from
  // this target snapshot. A concurrent metadata/visibility/creator/primary-event edit
  // must not pass merely because UPDATE by ID still changes one row.
  // Keep the same UPDATE and existing exact changes() rollback assertion.
  // CURRENT's existing caller deliberately retains its original predicate.
  const condition = authorizedSnapshot === undefined
    ? eq(videos.id, target.id)
    : and(
        eq(videos.id, target.id),
        sql`${videos.updated_at} IS ${target.updated_at}`,
        sql`${videos.collaboration_type} COLLATE BINARY IS ${target.collaboration_type}`,
        sql`${videos.visibility_status} COLLATE BINARY IS ${authorizedSnapshot.visibilityStatus}`,
        sql`${videos.creator_x_user_id} COLLATE BINARY IS ${authorizedSnapshot.creatorXUserId}`,
        sql`${videos.primary_event_id} COLLATE BINARY IS ${authorizedSnapshot.primaryEventId}`,
        ...(linkedEventIds === undefined ? [] : [sql`(
          (SELECT COUNT(*) FROM (SELECT 1 FROM video_events WHERE video_id = ${target.id} LIMIT ${linkedEventIds.length + 1})) = ${linkedEventIds.length}
          AND NOT EXISTS (SELECT 1 FROM json_each(${JSON.stringify(linkedEventIds)}) AS e
            WHERE NOT EXISTS (SELECT 1 FROM video_events WHERE video_id = ${target.id} AND event_id = e.value COLLATE BINARY))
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
      target_id: target.id,
      operation: "UPDATE",
      before: {
        id: target.id,
        collaboration_type: target.collaboration_type,
        updated_at: target.updated_at,
      },
      after: {
        id: target.id,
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
