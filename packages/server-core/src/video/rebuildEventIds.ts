import { eq } from "drizzle-orm";
import { videoEvents } from "@flamenode/db/schema";
import { mergeVideoRebuildEventIds } from "@flamenode/domain/video";
import type { ServerCoreDb } from "../db.ts";
import { MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS } from "../staticRebuild/hooks.ts";

/**
 * Resolve rebuild targets from canonical D1 for SA-082..085 and video visibility writes.
 * Preserve CURRENT ordering (primary first, then linked), the bounded read,
 * and the fail-closed limit before enqueuing any rebuild.
 */
export async function loadVideoRebuildEventIds(
  db: ServerCoreDb,
  videoId: string,
  primaryEventId: string | null | undefined,
): Promise<{ ok: true; eventIds: string[] } | { ok: false; message: string }> {
  const linkedEventIds = await readLinkedEventIds(db, videoId);
  const eventIds = mergeVideoRebuildEventIds(primaryEventId, linkedEventIds);
  if (eventIds.length > MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS) {
    return {
      ok: false,
      message: "関連イベント数が処理上限を超えています。",
    };
  }
  return { ok: true, eventIds };
}

async function readLinkedEventIds(db: ServerCoreDb, videoId: string): Promise<string[]> {
  const eventRows = await db
    .select({ event_id: videoEvents.event_id })
    .from(videoEvents)
    .where(eq(videoEvents.video_id, videoId))
    .limit(MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS + 1);
  return eventRows.map((row) => row.event_id);
}

/** Hono permission writer only: retain the raw linked-event receipt for
 * same-batch CAS. The primary event is fenced by the existing video witness.
 * Do not deduplicate the raw receipt; canonical video_events has a composite PK.
 * An admitted sentinel (e.g. a legacy empty ID) is still checked for exact
 * cardinality inside the batch, so a truncated read cannot prove completeness.
 */
export async function loadVideoRebuildEventSnapshot(
  db: ServerCoreDb,
  videoId: string,
  primaryEventId: string | null | undefined,
): Promise<{ ok: true; eventIds: string[]; linkedEventIds: string[] } | { ok: false; message: string }> {
  const linkedEventIds = await readLinkedEventIds(db, videoId);
  if (linkedEventIds.length > MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS + 1 ||
      linkedEventIds.some(id => typeof id !== "string") ||
      new Set(linkedEventIds).size !== linkedEventIds.length) {
    throw new Error("video_permission_event_receipt_invalid");
  }
  const eventIds = mergeVideoRebuildEventIds(primaryEventId, linkedEventIds);
  if (eventIds.length > MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS) {
    return { ok: false, message: "関連イベント数が処理上限を超えています。" };
  }
  return { ok: true, eventIds, linkedEventIds };
}
