import { sql } from "drizzle-orm";
import type { videoMembers, videos, xUsers } from "@flamenode/db/schema";
import { MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS } from "../staticRebuild/hooks.ts";
import {
  compareSqliteBinaryText,
  toVideoMemberSnapshotRow,
  VIDEO_MEMBER_ROW_JSON_SQL,
} from "./memberSetSnapshot.ts";

type VideoMemberRow = typeof videoMembers.$inferSelect;
export type PermissionVideoWitness = Pick<typeof videos.$inferSelect,
  "id" | "creator_x_user_id" | "primary_event_id" | "visibility_status" | "submitted_by_user_id" | "title">;

/**
 * MIG-0650 U01: canonical D1 compare-and-swap precondition for collaborator
 * permissions. Pure SQL construction, with no host / Next / D1 side effects.
 *
 * The snapshot and X ID filter deliberately match CURRENT SA-082..084:
 * a case-insensitive X ID selection, then an exact member row comparison.
 * Grant targets also recheck rejected-profile state inside this same atomic
 * assertion so a post-preflight rejection cannot be bypassed.
 */
export function buildPermissionSetGuardSql(
  videoId: string,
  xids: readonly string[],
  expectedRows: readonly VideoMemberRow[],
  grantXids: readonly string[] = [],
  expectedVideo?: PermissionVideoWitness,
  expectedLinkedEventIds?: readonly string[],
) {
  if (expectedVideo && expectedVideo.id !== videoId) throw new Error("permission_mutation_target_mismatch");
  // The Hono candidate rechecks the video before-image used for authorization,
  // notification and rebuild decisions. This is NOT a full actor-auth CAS:
  // link/staff/role/admission freshness remains separate.
  const targetGuard = expectedVideo === undefined ? sql`1 = 1` : sql`
      EXISTS (
        SELECT 1 FROM videos
        WHERE id = ${videoId}
          AND creator_x_user_id IS ${expectedVideo.creator_x_user_id}
          AND primary_event_id IS ${expectedVideo.primary_event_id}
          AND visibility_status IS ${expectedVideo.visibility_status}
          AND submitted_by_user_id IS ${expectedVideo.submitted_by_user_id}
          AND title IS ${expectedVideo.title}
      )
    `;
  // Public rebuild fanout depends on the exact raw video_events set, not
  // just videos.primary_event_id. One surplus row disproves cardinality;
  // indexed membership witnesses reject equal-count replacements. Keep
  // the CURRENT caller's SQL and binds unchanged when no receipt is supplied.
  let eventGuard = sql``;
  if (expectedLinkedEventIds !== undefined) {
    if (!expectedVideo || !Array.isArray(expectedLinkedEventIds) ||
        expectedLinkedEventIds.length > MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS + 1 ||
        expectedLinkedEventIds.some(id => typeof id !== "string") ||
        new Set(expectedLinkedEventIds).size !== expectedLinkedEventIds.length) {
      throw new Error("video_permission_event_receipt_invalid");
    }
    eventGuard = sql`
      AND (SELECT COUNT(*) FROM (
        SELECT 1 FROM video_events WHERE video_id = ${videoId}
        LIMIT ${expectedLinkedEventIds.length + 1}
      )) = ${expectedLinkedEventIds.length}
      AND NOT EXISTS (
        SELECT 1 FROM json_each(${JSON.stringify(expectedLinkedEventIds)}) AS e
        WHERE NOT EXISTS (
          SELECT 1 FROM video_events
          WHERE video_id = ${videoId} AND event_id = e.value COLLATE BINARY
        )
      )`;
  }
  const xidsPayload = JSON.stringify([...xids].sort());
  const grantApprovalGuard = grantXids.length === 0
    ? sql`1 = 1`
    : sql`
      NOT EXISTS (
        SELECT 1
        FROM x_users
        WHERE approval_status = 'rejected'
          AND lower(id) IN (
            SELECT lower(CAST(value AS TEXT))
            FROM json_each(${JSON.stringify([...grantXids].sort())})
          )
      )
    `;
  const expectedSnapshot = [...expectedRows]
    .sort((left, right) => compareSqliteBinaryText(left.id, right.id))
    .map(toVideoMemberSnapshotRow);
  const expectedPayload = JSON.stringify(expectedSnapshot);
  // One surplus row suffices to disprove exact array equality. Preserve
  // the complete snapshot and its BINARY order whenever cardinality fits;
  // the bounded aggregate cannot hide an extra selected member.
  // This does not bound the source-row scan or individual row bytes.
  const compareRowLimit = expectedSnapshot.length + 1;
  return sql`
    SELECT CASE
      WHEN (
        SELECT COALESCE(json_group_array(json(row_json)), json('[]'))
        FROM (
          SELECT ${VIDEO_MEMBER_ROW_JSON_SQL} AS row_json
          FROM video_members
          WHERE video_id = ${videoId}
            AND x_user_id IS NOT NULL
            AND lower(x_user_id) IN (
              SELECT lower(CAST(value AS TEXT)) FROM json_each(${xidsPayload})
            )
          ORDER BY id ASC
          LIMIT ${compareRowLimit}
        )
      ) = json(${expectedPayload})
      AND ${grantApprovalGuard}
      AND ${targetGuard}${eventGuard}
      THEN 1
      ELSE json_extract('video-permission-set-conflict', '$')
    END
  `;
}

/** Exact hidden-editor count, preventing a concurrent member edit from
 * silently bypassing CURRENT's MAX_VIDEO_HIDDEN_EDITORS budget. */
export function buildHiddenEditorCountGuardSql(videoId: string, expectedCount: number) {
  return sql`
    SELECT CASE
      WHEN (
        SELECT COUNT(*) FROM video_members
        WHERE video_id = ${videoId} AND is_public_member = 0
      ) = ${expectedCount}
      THEN 1
      ELSE json_extract('video-hidden-editor-count-conflict', '$')
    END
  `;
}

/** CURRENT collaborator x_users upsert: never revive a rejected X identity. */
export function buildXUsersBulkInsertSql(rows: readonly (typeof xUsers.$inferInsert)[]) {
  const payload = JSON.stringify(rows);
  return sql`
    INSERT INTO x_users (
      id,
      x_name,
      icon_url,
      profile_text,
      portfolio_contact,
      youtube_channel_url,
      other_social_links,
      creative_start_date,
      approval_status
    )
    SELECT
      json_extract(value, '$.id'),
      json_extract(value, '$.x_name'),
      json_extract(value, '$.icon_url'),
      json_extract(value, '$.profile_text'),
      json_extract(value, '$.portfolio_contact'),
      json_extract(value, '$.youtube_channel_url'),
      json_extract(value, '$.other_social_links'),
      json_extract(value, '$.creative_start_date'),
      json_extract(value, '$.approval_status')
    FROM json_each(${payload})
    WHERE 1 = 1
    ON CONFLICT(id) DO UPDATE SET
      id = excluded.id
    WHERE COALESCE(x_users.approval_status, 'pending') <> 'rejected'
  `;
}

/** SQL bulk permission mutation; exact member-set CAS must run in same D1 batch. */
export function buildMemberPermissionBulkUpdateSql(rows: readonly VideoMemberRow[]) {
  const payload = JSON.stringify(rows.map(toVideoMemberSnapshotRow));
  return sql`
    WITH patches AS (
      SELECT
        json_extract(value, '$.id') AS id,
        json_extract(value, '$.can_edit') AS can_edit,
        json_extract(value, '$.edit_granted_by_auth_user_id') AS edit_granted_by_auth_user_id,
        json_extract(value, '$.edit_granted_at') AS edit_granted_at,
        json_extract(value, '$.edit_updated_at') AS edit_updated_at
      FROM json_each(${payload})
    )
    UPDATE video_members
    SET
      can_edit = (SELECT can_edit FROM patches WHERE patches.id = video_members.id),
      edit_granted_by_auth_user_id = (
        SELECT edit_granted_by_auth_user_id FROM patches WHERE patches.id = video_members.id
      ),
      edit_granted_at = (SELECT edit_granted_at FROM patches WHERE patches.id = video_members.id),
      edit_updated_at = (SELECT edit_updated_at FROM patches WHERE patches.id = video_members.id)
    WHERE id IN (SELECT id FROM patches)
  `;
}

/** CAS-compatible hidden-member removal, always constrained by video_id. */
export function buildHiddenMemberBulkDeleteSql(videoId: string, ids: readonly string[]) {
  const payload = JSON.stringify(ids);
  return sql`
    DELETE FROM video_members
    WHERE video_id = ${videoId}
      AND is_public_member = 0
      AND id IN (
        SELECT CAST(value AS TEXT) FROM json_each(${payload})
      )
  `;
}
