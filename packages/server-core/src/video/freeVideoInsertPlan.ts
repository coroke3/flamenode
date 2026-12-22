import { getTableColumns, sql } from "drizzle-orm";
import { events, videos, videoYoutubeMetadata } from "@flamenode/db/schema";
import { unslottedEventEligibilityWhere } from "./unslottedEventEligibility.ts";
import type { ServerCoreDb } from "../db.ts";
import type { UnslottedVideoAtomicPlan } from "./unslottedEventPlans.ts";

/**
 * SA-086: one videos INSERT and its strict CREATE audit snapshot.
 * Pure D1 batch preparation only: no write happens before the caller's
 * mutateWithAudit/executeVideoAtomicWritePlan transaction.
 */
export function buildFreeVideoInsertPlan(
  db: ServerCoreDb,
  videoAfter: typeof videos.$inferSelect,
  actorUserId: string,
  eligibilityAt?: number,
): UnslottedVideoAtomicPlan {
  if (!videoAfter || typeof videoAfter !== "object" || Array.isArray(videoAfter)) {
    throw new Error("free_video_eligible_insert_row_shape_invalid");
  }
  let statement: UnslottedVideoAtomicPlan["statements"][number];
  let auditAfter: typeof videos.$inferSelect;
  if (eligibilityAt !== undefined) {
    const snapshot: typeof videos.$inferSelect = { ...videoAfter };
    // CURRENT linked creation previously ran the same event predicate in a
    // standalone SELECT immediately before the strict video INSERT. Fuse
    // these without changing the stronger Hono assertion/snapshot contract.
    const eventId = snapshot.primary_event_id;
    if (!eventId || !Number.isSafeInteger(eligibilityAt) || eligibilityAt < 0) {
      throw new Error("free_video_eligible_insert_arguments_invalid");
    }
    // Every canonical video column is a scalar SQLite text/integer/real value.
    // Derive column identifiers from the trusted schema, not input keys; fail
    // closed on a partial/new shape instead of silently using column defaults.
    const columns = getTableColumns(videos);
    const keys = Object.keys(columns) as (keyof typeof columns)[];
    if (Object.keys(snapshot).length !== keys.length ||
        keys.some(key => !Object.hasOwn(snapshot, key) || snapshot[key] === undefined)) {
      throw new Error("free_video_eligible_insert_row_shape_invalid");
    }
    statement = db.run(sql`
      INSERT INTO ${videos} (${sql.join(keys.map(key => sql.identifier(columns[key].name)), sql`, `)})
      SELECT ${sql.join(keys.map(key => sql`${snapshot[key]}`), sql`, `)}
      WHERE EXISTS (
        SELECT 1 FROM ${events}
        WHERE ${events.id} = ${eventId}
          AND ${unslottedEventEligibilityWhere(eligibilityAt)}
      )
    `);
    auditAfter = snapshot;
  } else {
    statement = db.insert(videos).values(videoAfter);
    auditAfter = { ...videoAfter };
  }
  return {
    statements: [statement],
    expectedChanges: [1],
    audits: [{
      table_name: "videos",
      target_id: auditAfter.id,
      operation: "CREATE",
      before: null,
      after: auditAfter,
      actor_user_id: actorUserId,
      context: "video-save:create-free",
      retention_class: "normal",
      strict: true,
    }],
  };
}

/**
 * MIG-0651 SA-086: new video's pending YouTube sync metadata must be written
 * in the SAME atomic batch as videos INSERT. The YouTube ID canonical value
 * lives only on videos.youtube_video_id; derived metadata starts pending.
 *
 * This function never queries/mutates D1 on its own. The caller's strict
 * audit + batch wrapper must own atomic execution and Queue wake.
 */
export function buildFreeVideoYoutubeMetadataInsertPlan(
  db: ServerCoreDb,
  args: { videoId: string; actorUserId: string; now: number },
): UnslottedVideoAtomicPlan {
  const { videoId, actorUserId, now } = args;
  if (!videoId || !actorUserId || !Number.isSafeInteger(now) || now < 0) {
    throw new Error("free_video_youtube_metadata_plan_invalid");
  }
  const row: typeof videoYoutubeMetadata.$inferSelect = {
    video_id: videoId,
    youtube_privacy_status: null,
    youtube_availability_status: null,
    duration_seconds: null,
    view_count: 0,
    synced_at: null,
    sync_status: "pending",
    sync_error: null,
    updated_at: now,
  };
  return {
    statements: [db.insert(videoYoutubeMetadata).values(row)],
    expectedChanges: [1],
    audits: [{
      table_name: "video_youtube_metadata",
      target_id: videoId,
      operation: "CREATE",
      before: null,
      after: { ...row },
      actor_user_id: actorUserId,
      context: "video-save:youtube-metadata",
      retention_class: "normal",
      strict: true,
    }],
  };
}
