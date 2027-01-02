import type { BatchItem } from "drizzle-orm/batch";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { and, eq, inArray } from "drizzle-orm";
import { notificationOutbox, users } from "@flamenode/db/schema";

/**
 * Payload builders stay in src/lib/notifications/templates: they read NEXT_PUBLIC_SITE_URL from the
 * ambient env, which the core must not touch. The host passes them in until an env port exists.
 */
export type VideoStatusNotificationTemplates = {
  buildVideoApprovedNotification(args: {
    videoId: string;
    videoTitle: string;
    youtubeVideoId?: string | null;
    reason?: string | null;
    eventId?: string | null;
    noteStaticDelay?: boolean;
  }): Record<string, unknown>;
  buildVideoVisibilityChangedNotification(args: {
    videoId: string;
    videoTitle: string;
    youtubeVideoId?: string | null;
    reason?: string | null;
  }): Record<string, unknown>;
};

type AnyDb = LibSQLDatabase<any>;
export type VideoStatusNotificationArgs = {
  videoId: string;
  videoTitle: string;
  youtubeVideoId?: string | null;
  prevStatus: string;
  nextStatus: string;
  reason?: string | null;
  recipientUserId: string | null | undefined;
  eventId?: string | null;
  forceNotify?: boolean;
};
type NotificationSpec = {
  type: string;
  dedupeKey: string;
  payload: Record<string, unknown>;
};

const VISIBILITY_NOTIFICATION_TYPES: Record<string, string> = {
  voided: "video_voided",
};

/** 通常の公開範囲整理ではDMしない状態。forceNotify指定時も送信しない。 */
const SILENT_VISIBILITY_STATUSES = new Set(["limited", "private", "archived"]);

export const VIDEO_STATUS_NOTIFICATION_PREFETCH_QUERY_COUNT = 2;
export type VideoStatusNotificationBatch = {
  statements: BatchItem<"sqlite">[];
  expectedChanges: (number | null)[];
};

function notificationSpec(
  args: VideoStatusNotificationArgs,
  templates: VideoStatusNotificationTemplates,
): NotificationSpec | null {
  const status = args.nextStatus;
  if (args.prevStatus === status || SILENT_VISIBILITY_STATUSES.has(status)) {
    return null;
  }
  // pending/draft への変更通知と、強制ステータス通知は送らない。
  if (status === "pending" || status === "draft") {
    return null;
  }

  const base = {
    videoId: args.videoId,
    videoTitle: args.videoTitle,
    youtubeVideoId: args.youtubeVideoId,
    reason: args.reason ?? null,
  };
  if (status === "public") {
    return {
      type: "video_approved",
      dedupeKey: `video_approved:${args.videoId}`,
      payload: templates.buildVideoApprovedNotification({
        ...base,
        eventId: args.eventId ?? null,
        noteStaticDelay: true,
      }),
    };
  }

  const type = Object.hasOwn(VISIBILITY_NOTIFICATION_TYPES, status)
    ? VISIBILITY_NOTIFICATION_TYPES[status]
    : null;
  return type
    ? {
        type,
        dedupeKey: `${type}:${args.videoId}`,
        payload: templates.buildVideoVisibilityChangedNotification(base),
      }
    : null;
}

/** Action の本体 mutation と同じ D1 batch に含める outbox INSERT を構築する。 */
export async function buildVideoStatusChangeNotificationBatch(
  db: AnyDb,
  args: VideoStatusNotificationArgs,
  templates: VideoStatusNotificationTemplates,
): Promise<VideoStatusNotificationBatch> {
  const empty = { statements: [], expectedChanges: [] };
  if (!args.recipientUserId?.trim()) return empty;
  const spec = notificationSpec(args, templates);
  if (!spec) return empty;

  const recipient = (
    await db
      .select({ id: users.id, enabled: users.is_notification_enabled })
      .from(users)
      .where(eq(users.id, args.recipientUserId.trim()))
      .limit(1)
  )[0];
  if (!recipient?.id || recipient.enabled === 0) return empty;

  const active = await db
    .select({ id: notificationOutbox.id })
    .from(notificationOutbox)
    .where(
      and(
        eq(notificationOutbox.dedupe_key, spec.dedupeKey),
        inArray(notificationOutbox.status, ["pending", "processing", "sent"]),
      ),
    )
    .limit(1);
  if (active.length > 0 && !args.forceNotify) return empty;

  const row = {
    id: crypto.randomUUID(),
    recipient_user_id: recipient.id,
    type: spec.type,
    payload_json: JSON.stringify(spec.payload),
    status: "pending" as const,
    attempt_count: 0,
    processing_started_at: null,
    next_attempt_at: null,
    last_error: null,
    event_id: args.eventId ?? null,
    // When forceNotify bypasses an already-active dedupe row, reusing
    // spec.dedupeKey would violate notification_outbox_active_dedupe_uniq.
    // Leaving dedupe_key null on the forced resend lets it insert cleanly
    // while the existing active row keeps normal deduplication intact.
    dedupe_key: active.length > 0 && args.forceNotify ? null : spec.dedupeKey,
    created_at: Math.floor(Date.now() / 1000),
  };
  return {
    // Active dedupe partial-unique conflicts under concurrent duplicate races
    // must be ignored rather than rolling back the entire video status batch.
    statements: [db.insert(notificationOutbox).values(row).onConflictDoNothing()],
    expectedChanges: [null],
  };
}
