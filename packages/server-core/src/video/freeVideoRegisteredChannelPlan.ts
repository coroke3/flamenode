import { sql, type SQL } from "drizzle-orm";
import { notificationOutbox, users } from "@flamenode/db/schema";
import type { ServerCoreDb } from "../db.ts";
import { generateId } from "../id.ts";
import { sanitizeDiscordThreadName } from "../notifications/xidRequestChannel.ts";
import type { UnslottedVideoAtomicPlan } from "./unslottedEventPlans.ts";

/**
 * MIG-0651 SA-086 U02 UNMOUNTED: CURRENT event-ops video registration outbox.
 * The host must build the CURRENT channel message and thread name with a
 * trusted actor, event title and validated site origin before calling this.
 * No network request, DB write or Queue wake runs in this builder. The
 * eventual authenticated Hono route must append this plan to the SAME
 * audited D1 transaction as the video and user DM, and only wake after commit.
 */
export function prepareFreeVideoRegisteredChannelPlan(
  db: ServerCoreDb,
  args: {
    videoId: string;
    actorUserId: string;
    eventId: string | null;
    /** Trusted result of CURRENT buildChannelVideoRegisteredNotification. */
    payload: Record<string, unknown>;
    /** Trusted result of CURRENT buildVideoRegisteredOpsThreadName. */
    threadName: string;
    now: number;
  },
): () => UnslottedVideoAtomicPlan {
  const { videoId, actorUserId, eventId, payload, threadName, now } = args;
  const invalid = () => new Error("free_video_registered_channel_invalid");
  if (!videoId?.trim() || !actorUserId?.trim() ||
      !Number.isSafeInteger(now) || now < 0 ||
      (eventId !== null && !eventId?.trim()) ||
      !threadName?.trim() ||
      !payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw invalid();
  }
  // Bind the validated identity to the exact outbox bytes. Spreading a
  // host object may read accessors, and JSON.stringify may call toJSON().
  let checkedVideoId: unknown;
  let checkedContent: unknown;
  let checkedUrl: unknown;
  let checkedEventId: unknown;
  try {
    checkedVideoId = payload.video_id;
    checkedContent = payload.content;
    checkedUrl = payload.url;
    checkedEventId = payload.event_id;
  } catch {
    throw invalid();
  }
  if (checkedVideoId !== videoId ||
      typeof checkedContent !== "string" || checkedContent.length === 0 ||
      // CURRENT omits the event field only for an unaffiliated video.
      checkedEventId !== (eventId ?? undefined) ||
      typeof checkedUrl !== "string" || !/^https?:\/\//.test(checkedUrl)) {
    throw invalid();
  }
  const checkedThreadName = sanitizeDiscordThreadName(threadName, "[通知] event");
  let payloadJson: string;
  try {
    payloadJson = JSON.stringify({
      ...payload,
      webhook_target: "event",
      thread_name: checkedThreadName,
    });
  } catch {
    throw invalid();
  }
  if (typeof payloadJson !== "string") throw invalid();
  // Mirror the fixed discord_webhook limits in assertValidWebhookPayload.
  // Its object-only interface serializes internally; checking the already
  // serialized string avoids validating one JSON and storing another.
  if (new TextEncoder().encode(payloadJson).byteLength > 8192) {
    throw new Error("通知 payload が不正です: payload が 8192 バイトを超えています");
  }
  let serialized: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid();
    serialized = parsed as Record<string, unknown>;
  } catch {
    throw invalid();
  }
  if (serialized.video_id !== checkedVideoId ||
      serialized.content !== checkedContent ||
      serialized.url !== checkedUrl ||
      serialized.event_id !== (eventId ?? undefined) ||
      serialized.webhook_target !== "event" ||
      serialized.thread_name !== checkedThreadName) {
    throw invalid();
  }
  if (checkedContent.length > 2000) {
    throw new Error("通知 payload が不正です: payload.content は 2000 文字以内にしてください");
  }
  // CURRENT's registration template never supplies the optional Discord
  // delivery fields below. The dispatcher forwards them independently of
  // content, so a host getter/toJSON must not inject them into this outbox.
  // Keep unrelated metadata and the existing serialized-byte limit intact.
  if (["embeds", "allowed_mentions", "tts", "flags", "username",
       "avatar_url", "applied_tags"].some((key) => Object.hasOwn(serialized, key))) {
    throw invalid();
  }
  // The exact serialized payload is captured before any asynchronous caller work.
  // Defer statement preparation/ID allocation until the original plan position.
  return () => {
    // CURRENT force=true allows a NULL recipient and ignores DM preferences.
    // Resolve the existing user *inside the eventual audited INSERT*, not in a
    // standalone D1 read. This saves one scarce S3 pre-batch SELECT and is
    // race-safe if an actor disappears between plan creation and the write.
    const recipientAtWrite = sql<string | null>`(
      SELECT ${users.id} FROM ${users} WHERE ${users.id} = ${actorUserId} LIMIT 1
    )`;
    const row: Omit<typeof notificationOutbox.$inferSelect, "recipient_user_id"> & {
      recipient_user_id: SQL;
    } = {
      id: generateId(),
      recipient_user_id: recipientAtWrite,
      type: "discord_webhook",
      payload_json: payloadJson,
      delivery_route: "channel",
      correlation_id: null,
      status: "pending",
      attempt_count: 0,
      processing_started_at: null,
      lease_token: null,
      lease_expires_at: null,
      next_attempt_at: null,
      last_error: null,
      processed_at: null,
      event_id: eventId,
      dedupe_key: `channel_video_registered:${videoId}`,
      created_at: now,
    };
    // The active partial UNIQUE index serializes duplicate ops notifications;
    // CURRENT force=true skips dedupe pre-read and uses ON CONFLICT DO NOTHING.
    return {
      statements: [db.insert(notificationOutbox).values(row).onConflictDoNothing()],
      expectedChanges: [null],
      audits: [],
    };
  };
}

export async function buildFreeVideoRegisteredChannelPlan(
  db: ServerCoreDb,
  args: Parameters<typeof prepareFreeVideoRegisteredChannelPlan>[1],
): Promise<UnslottedVideoAtomicPlan> {
  return prepareFreeVideoRegisteredChannelPlan(db, args)();
}
