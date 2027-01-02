/**
 * MIG-0603 U02a: unmounted, read-only CURRENT-parity event status access.
 *
 * Call only AFTER Origin -> Session -> writeGuard(requiredRole:null) ->
 * CostGuard("manage_video_status"). A successful preflight is NOT sufficient
 * to activate an HTTP mutation route: full S3/D1 budget and moderation/audit/
 * R2 fencing remain STOP gates.
 */
import { and, eq, getTableColumns, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { eventStaff, events, notificationOutbox, sessions, systemSettings, users, videoEvents, videos, xUserAccountLinks, xUsers } from "@flamenode/db/schema";
import { expandPermissionAliases, staffRowHasPermissionKey } from "@flamenode/domain/auth/permissions/resolver";
import { WRITE_FEATURE_KEYS, type WriteFeatureKey } from "@flamenode/domain/admin";
import { EVENT_STAFF_PRESETS, getPresetPermissions } from "@flamenode/domain/auth/permissions/presets";
import { assertCondition } from "../audit/mutate.ts";
import { mergeVideoRebuildEventIds, type SessionUserLike } from "@flamenode/domain/video";
import type { ServerCoreDb } from "../db.ts";

// Bound the number of unique event_staff subjects matched by approved X IDs.
// Set membership prevents duplicate raw account-link aliases inflating this cap.
export const MANAGE_VIDEO_STATUS_STAFF_ROW_LIMIT = 256;
// Cap SQLite JSON1 work on legacy custom grants before any parse. The complete
// canonical 20-key permission array fits within 1KiB. Oversize values cause
// an explicit 503 via the caller, never permission from a partial snapshot.
// Return only booleans to JS, not the imported arbitrary-length JSON string.
export const MAX_MANAGE_STATUS_CUSTOM_PERMISSION_JSON_BYTES = 1024;
const VIDEO_STATUS_PERMISSION_KEYS_JSON =
  JSON.stringify(expandPermissionAliases("video.status"));
const VIDEO_STATUS_GRANTING_PRESETS = EVENT_STAFF_PRESETS.filter(
  (preset) =>
    preset !== "custom" &&
    staffRowHasPermissionKey({ permission_preset: preset }, "video.status"),
);
// Keep in sync with MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS in staticRebuild/hooks.
// This module deliberately does NOT import the much larger queue/planner chain.
export const MAX_MANAGE_STATUS_REBUILD_EVENTS = 8;
// Both UTF-16 code units and UTF-8 bytes are bounded: a multibyte imported
// event ID must not silently bypass the queue/rebuild input safety limit.
export const MAX_MANAGE_STATUS_EVENTS_JSON_LENGTH = 4096;
// Bound every request-time JSON parse and stored notification payload.
// The canonical notification validator uses 8KiB and ZERO_1102 §4 caps JSON
// processing at 64KiB. This is an UNMOUNTED candidate, not a live API.
export const MAX_VIDEO_STATUS_NOTIFICATION_PAYLOAD_BYTES = 8 * 1024;
export const MAX_VIDEO_STATUS_NOTIFICATION_ID_LENGTH = 128;


// Match String.prototype.trim() used by CURRENT's approved-X ID and
// video-status notification recipient resolution. SQLite trim(X) removes
// only U+0020 by default; imported IDs padded with tabs, NBSP, ideographic
// spaces or BOM would otherwise change authorization or suppress notices.
// This is a fixed server-owned constant; never accept trim characters from
// request JSON. U+200B intentionally is NOT in the ECMAScript trim set.
const ECMASCRIPT_TRIM_CHARS =
  "\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680" +
  "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A" +
  "\u2028\u2029\u202F\u205F\u3000\uFEFF";

function exceedsRebuildIdBytes(value: string): boolean {
  return value.length > MAX_MANAGE_STATUS_EVENTS_JSON_LENGTH ||
    new TextEncoder().encode(value).byteLength > MAX_MANAGE_STATUS_EVENTS_JSON_LENGTH;
}

export type ManageVideoStatusAccess =
  | { ok: true }
  | { ok: false; message: string };

// The complete row is required for the future audited transition planner:
// it checks expectedRowCondition on every original field, not only status.
// This opt-in read is NEVER returned in the active HTTP response.
export type ManageVideoStatusSnapshot =
  | { ok: true; video: typeof videos.$inferSelect; rebuildEventIds: string[];
      /** Opt-in, untrusted-at-commit notification read facts; NEVER a write grant. */
      notification?: { recipientEnabled: boolean; activeDedupe: boolean } }
  | { ok: false; message: string };

/** Reuse the same bounded projection for the unmounted admin/manage planners. */
function boundedVideoRebuildEventIdsJson(videoId: string) {
  return sql<string | null>`(
    WITH linked AS MATERIALIZED (
      -- CURRENT rebuild targets omit empty-string imported event IDs.
      -- Filter BEFORE LIMIT: an empty ID must not consume a bounded slot
      -- and hide a ninth real event from the overflow detection.
      SELECT "event_id" FROM "video_events"
      WHERE "video_id" = ${videoId} AND "event_id" <> ''
      ORDER BY "event_id" LIMIT ${MAX_MANAGE_STATUS_REBUILD_EVENTS + 1}
    ), bounds AS MATERIALIZED (
      -- Bound the selected raw UTF-8 text before constructing JSON; BLOB
      -- values are not canonical IDs. length(TEXT) would stop at NUL.
      SELECT CASE WHEN COALESCE(SUM(length(CAST(event_id AS BLOB))), 0)
        <= ${MAX_MANAGE_STATUS_EVENTS_JSON_LENGTH}
        AND COALESCE(MIN(typeof(event_id) = 'text'), 1) = 1 THEN 1 ELSE 0 END AS fits
      FROM linked
    ), encoded AS MATERIALIZED (
      SELECT CASE WHEN fits = 1 THEN (
        SELECT COALESCE(json_group_array(linked.event_id), '[]') FROM linked
      ) END AS value
      FROM bounds
    )
    -- JSON escaping and separators can increase size beyond the raw bytes.
    -- Return NULL, never a truncated/partial array, before D1 transfers it.
    SELECT CASE WHEN length(CAST(value AS BLOB))
      <= ${MAX_MANAGE_STATUS_EVENTS_JSON_LENGTH} THEN value END
    FROM encoded
  )`;
}

const VIDEO_STATUS_SNAPSHOT_COLUMNS = Object.keys(getTableColumns(videos));
const INVALID_STATUS_SNAPSHOT = "manage_status_video_snapshot_invalid";
const INVALID_REBUILD_SNAPSHOT = "manage_status_rebuild_event_snapshot_invalid";

function statusReceiptField(receipt: unknown, key: string, error = INVALID_STATUS_SNAPSHOT): unknown {
  try {
    if (typeof receipt !== "object" || receipt === null) throw new Error(error);
    const property = Object.getOwnPropertyDescriptor(receipt, key);
    if (!property || !Object.hasOwn(property, "value")) throw new Error(error);
    return property.value;
  } catch {
    throw new Error(error);
  }
}

/** Capture the exact full-row CAS input from the bounded SELECT. A missing
 * column, wrong target identity or malformed adapter receipt is not an
 * authorized snapshot or a genuine empty result. Never evaluate getters. */
function captureVideoStatusReceipt(
  rows: unknown,
  videoId: string,
  status?: "public" | "voided",
): { video: typeof videos.$inferSelect; rebuildEventIdsJson: string | null;
     recipientEnabled: number; activeDedupe: number } | null {
  if (!Array.isArray(rows)) throw new Error(INVALID_STATUS_SNAPSHOT);
  const length = statusReceiptField(rows, "length");
  if (length === 0) return null;
  if (length !== 1) throw new Error(INVALID_STATUS_SNAPSHOT);
  const row = statusReceiptField(rows, "0");
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error(INVALID_STATUS_SNAPSHOT);
  const original = statusReceiptField(row, "video");
  if (!original || typeof original !== "object" || Array.isArray(original)) throw new Error(INVALID_STATUS_SNAPSHOT);
  const entries = VIDEO_STATUS_SNAPSHOT_COLUMNS.map(key => {
    const value = statusReceiptField(original, key);
    if (value !== null && typeof value !== "string" &&
        !(typeof value === "number" && Number.isFinite(value))) {
      throw new Error(INVALID_STATUS_SNAPSHOT);
    }
    return [key, value] as const;
  });
  const video = Object.freeze(Object.fromEntries(entries)) as unknown as typeof videos.$inferSelect;
  if (video.id !== videoId) throw new Error(INVALID_STATUS_SNAPSHOT);
  const raw = statusReceiptField(row, "rebuildEventIdsJson", INVALID_REBUILD_SNAPSHOT);
  if (raw !== null && typeof raw !== "string") throw new Error(INVALID_REBUILD_SNAPSHOT);
  const recipientEnabled = status ? statusReceiptField(row, "recipientEnabled") : 0;
  const activeDedupe = status ? statusReceiptField(row, "activeDedupe") : 0;
  if ((recipientEnabled !== 0 && recipientEnabled !== 1) ||
      (activeDedupe !== 0 && activeDedupe !== 1)) throw new Error(INVALID_STATUS_SNAPSHOT);
  return { video, rebuildEventIdsJson: raw, recipientEnabled, activeDedupe };
}

function finishVideoStatusSnapshot(
  target: { video: typeof videos.$inferSelect; rebuildEventIdsJson: string | null },
): ManageVideoStatusSnapshot {
  // Fail closed on malformed aggregates and unexpectedly large imported IDs;
  // do not pass an incomplete rebuild fan-out to a future audited planner.
  const raw = target.rebuildEventIdsJson;
  if (typeof raw !== "string" || exceedsRebuildIdBytes(raw)) {
    throw new Error("manage_status_rebuild_event_snapshot_invalid");
  }
  let linked: unknown;
  try {
    linked = JSON.parse(raw);
  } catch {
    throw new Error("manage_status_rebuild_event_snapshot_invalid");
  }
  if (!Array.isArray(linked) ||
      linked.length > MAX_MANAGE_STATUS_REBUILD_EVENTS + 1 ||
      !linked.every((value) => typeof value === "string")) {
    throw new Error("manage_status_rebuild_event_snapshot_invalid");
  }
  // The JSON bound does not cover videos.primary_event_id. Imported data may
  // contain a very large primary ID even with zero linked rows. Guard that
  // independent input before constructing the queue/rebuild target list.
  const primaryEventId = target.video.primary_event_id;
  if (primaryEventId != null &&
      (typeof primaryEventId !== "string" ||
       exceedsRebuildIdBytes(primaryEventId))) {
    throw new Error("manage_status_rebuild_event_snapshot_invalid");
  }
  const rebuildEventIds = mergeVideoRebuildEventIds(primaryEventId, linked);
  if (rebuildEventIds.length > MAX_MANAGE_STATUS_REBUILD_EVENTS) {
    return { ok: false, message: "関連イベント数が処理上限を超えています。" };
  }
  // The future atomic D1 batch binds JSON.stringify(rebuildEventIds) as ONE
  // parameter, capped at 4096 UTF-8 bytes. The linked aggregate and primary
  // ID can each fit separately while their combined deduped JSON does not.
  // Reject that snapshot now instead of returning ok:true for a transition
  // that the commit-time guard is guaranteed to reject later.
  if (exceedsRebuildIdBytes(JSON.stringify(rebuildEventIds))) {
    throw new Error("manage_status_rebuild_event_snapshot_invalid");
  }
  return { ok: true, video: target.video, rebuildEventIds };
}

/**
 * #692 notifiable-status experiment: fold recipient enabled + active outbox
 * dedupe into the already authorized video snapshot SELECT. The CURRENT
 * notification builder separately reads both. This optional projection is
 * NOT yet consumed by the planner, does not replace its two reads, and is
 * NOT safe for a mutation without an atomic commit-time recheck.
 *
 * The status is a server-side validated notifiable status (not arbitrary
 * request JSON). Quiet statuses request no projection and keep the old DTO.
 */
function notificationReadProjection(
  status: "public" | "voided" | undefined,
  videoId: string,
) {
  if (!status) {
    return { recipientEnabled: sql<number>`0`, activeDedupe: sql<number>`0` };
  }
  const dedupeKey = status === "public"
    ? `video_approved:${videoId}`
    : `video_voided:${videoId}`;
  return {
    recipientEnabled: sql<number>`CASE WHEN EXISTS (
      SELECT 1 FROM ${users} notification_recipient
      WHERE notification_recipient."id" = trim(${videos.submitted_by_user_id}, ${ECMASCRIPT_TRIM_CHARS})
        -- CURRENT rejects an empty trimmed recipient before its lookup.
        AND notification_recipient."id" <> ''
        AND (notification_recipient."is_notification_enabled" IS NULL
          OR notification_recipient."is_notification_enabled" <> 0)
    ) THEN 1 ELSE 0 END`,
    activeDedupe: sql<number>`CASE WHEN EXISTS (
      SELECT 1 FROM ${notificationOutbox} notification_existing
      WHERE notification_existing."dedupe_key" = ${dedupeKey}
        AND notification_existing."status" IN ('pending', 'processing', 'sent')
    ) THEN 1 ELSE 0 END`,
  };
}

function finishVideoStatusSnapshotWithNotification(
  row: {
    video: typeof videos.$inferSelect;
    rebuildEventIdsJson: string | null;
    recipientEnabled: number;
    activeDedupe: number;
  },
  status?: "public" | "voided",
): ManageVideoStatusSnapshot {
  const snapshot = finishVideoStatusSnapshot(row);
  if (!snapshot.ok || !status) return snapshot;
  return {
    ...snapshot,
    notification: {
      recipientEnabled: row.recipientEnabled === 1,
      activeDedupe: row.activeDedupe === 1,
    },
  };
}

/**
 * Issue #692 / U02a research-only conditional notification outbox insert.
 *
 * Unlike CURRENT's separate recipient/dedupe pre-reads, the recipient check,
 * active dedupe check and INSERT execute in the SAME D1 statement and thus in
 * the SAME audited batch as the video status mutation. In particular, a
 * preflight snapshot is not authoritative for recipient preference/dedupe.
 *
 * This returns a batch statement; no HTTP route or planner calls it yet.
 * Future integration MUST use expectedMutationChanges=null for this safe
 * idempotent INSERT together with post-commit assertions, preserve the
 * canonical template payload bytes and obtain Lead-approved S3 acceptance.
 * forceNotify is deliberately rejected: CURRENT's forced duplicate behavior
 * cannot be silently replaced by an idempotent insert.
 */
function isBoundedNotificationPayloadJson(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length < 2 ||
      raw.length > MAX_VIDEO_STATUS_NOTIFICATION_PAYLOAD_BYTES ||
      new TextEncoder().encode(raw).byteLength > MAX_VIDEO_STATUS_NOTIFICATION_PAYLOAD_BYTES) {
    return false;
  }
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** Only validated and size-bounded, server-owned inputs reach the D1 binder. */
function hasBoundedAtomicNoticeInput(input: {
  videoId: string; prevStatus: string; nextStatus: "public" | "voided";
  notificationId: string; payloadJson: string; eventId: string | null;
  createdAt: number; forceNotify?: boolean;
}): boolean {
  return typeof input.videoId === "string" && input.videoId.length > 0 &&
    input.videoId.length <= MAX_VIDEO_STATUS_NOTIFICATION_ID_LENGTH &&
    typeof input.notificationId === "string" && input.notificationId.length > 0 &&
    input.notificationId.length <= MAX_VIDEO_STATUS_NOTIFICATION_ID_LENGTH &&
    typeof input.prevStatus === "string" &&
    (input.eventId === null || (typeof input.eventId === "string" &&
      input.eventId.length <= MAX_MANAGE_STATUS_EVENTS_JSON_LENGTH &&
      !exceedsRebuildIdBytes(input.eventId))) &&
    isBoundedNotificationPayloadJson(input.payloadJson);
}

export function planUnboundAtomicVideoStatusNotificationInsert(
  db: ServerCoreDb,
  input: {
    videoId: string;
    prevStatus: string;
    nextStatus: "public" | "voided";
    notificationId: string;
    payloadJson: string;
    eventId: string | null;
    createdAt: number;
    forceNotify?: boolean;
  },
) {
  if (input.forceNotify ||
      input.prevStatus === input.nextStatus ||
      (input.nextStatus !== "public" && input.nextStatus !== "voided") ||
      !hasBoundedAtomicNoticeInput(input) ||
      !Number.isSafeInteger(input.createdAt) ||
      input.createdAt < 0) {
    throw new Error("video_status_atomic_notification_requires_normal_validated_input");
  }
  const type = input.nextStatus === "public" ? "video_approved" : "video_voided";
  const dedupeKey = `${type}:${input.videoId}`;
  return db.run(sql`
    INSERT INTO "notification_outbox" (
      "id", "recipient_user_id", "type", "payload_json", "status",
      "attempt_count", "processing_started_at", "next_attempt_at",
      "last_error", "event_id", "dedupe_key", "created_at"
    )
    SELECT ${input.notificationId}, notification_recipient."id", ${type},
      ${input.payloadJson}, 'pending', 0, NULL, NULL, NULL,
      ${input.eventId}, ${dedupeKey}, ${input.createdAt}
    FROM "videos" notification_video
    INNER JOIN "user" notification_recipient
      ON notification_recipient."id" =
        trim(notification_video."submitted_by_user_id", ${ECMASCRIPT_TRIM_CHARS})
      -- Preserve CURRENT empty-recipient suppression even if a legacy user
      -- row has an empty primary key. Recheck in the atomic write itself.
      AND notification_recipient."id" <> ''
    WHERE notification_video."id" = ${input.videoId}
      -- The audited status UPDATE must have executed earlier in THIS
      -- atomic D1 batch. Never enqueue a public/voided notice on stale state.
      AND notification_video."visibility_status" = ${input.nextStatus}
      AND (
        notification_recipient."is_notification_enabled" IS NULL OR
        notification_recipient."is_notification_enabled" <> 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM "notification_outbox" notification_existing
        WHERE notification_existing."dedupe_key" = ${dedupeKey}
          AND notification_existing."status" IN ('pending', 'processing', 'sent')
      )
    ON CONFLICT ("dedupe_key")
      WHERE "dedupe_key" IS NOT NULL
        AND "status" IN ('pending', 'processing', 'sent')
    DO NOTHING
  `);
}

/**
 * CURRENT canEditEvent resolves approved linked X IDs, then matches event_staff
 * permission presets/custom keys. Do the same in ONE read using inner joins
 * and the SAME canonical staffRowHasPermissionKey resolver. Importantly:
 * approvedXIdsWhere() trims linked IDs before comparing with event_staff, so
 * this join must trim the linked X ID as well.
 *
 * After privilege succeeds, fetch the exact video-event link separately:
 * an unauthorized request must not discover whether a foreign video exists,
 * nor be exposed to a failure reading video_events before permission denial.
 * The site-admin branch bypasses staff roles, never the association.
 */
/** Resolve normalized approved subjects once per membership subquery.
 * The IN shape permits the (event_id,x_user_id) staff index to seek by
 * subject, rather than scanning every unrelated event staff row and
 * rechecking the actor's links for each row. IN deduplicates raw aliases.
 * This is not a hard bound on the actor's total approved-link population.
 */
function approvedStatusSubjectIds(userId: string) {
  return sql`SELECT trim(approved_link."x_user_id", ${ECMASCRIPT_TRIM_CHARS})
    FROM ${xUserAccountLinks} approved_link
    INNER JOIN ${xUsers} approved_x
      ON approved_x."id" = approved_link."x_user_id"
    WHERE approved_link."auth_user_id" = ${userId}
      AND approved_x."approval_status" = 'approved'
      AND trim(approved_link."x_user_id", ${ECMASCRIPT_TRIM_CHARS}) <> ''`;
}

const INVALID_STAFF_STATUS_RECEIPT = "manage_status_staff_snapshot_invalid";
const INVALID_LINK_STATUS_RECEIPT = "manage_status_link_snapshot_invalid";

function statusReadLength(rows: unknown, error: string): number {
  try {
    if (!Array.isArray(rows)) throw new Error(error);
    const length = statusReceiptField(rows, "length", error);
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
      throw new Error(error);
    }
    return length;
  } catch {
    throw new Error(error);
  }
}

async function hasManageVideoStatusGrant(
  db: ServerCoreDb,
  user: SessionUserLike,
  eventId: string,
): Promise<boolean> {
  if (user.role === "admin") return true;
  // Resolve only the canonical requested permission in SQLite JSON1, without
  // ever returning potentially huge legacy custom_permission_keys_json rows.
  // CASE ordering prevents parsing malformed or oversize JSON. For 'video.status',
  // canonical aliases are drawn from the exact shared JS permission resolver.
  const customStatusAllowed = sql<number>`CASE
    WHEN ${eventStaff.permission_preset} <> 'custom'
      OR ${eventStaff.custom_permission_keys_json} IS NULL
      OR length(CAST(${eventStaff.custom_permission_keys_json} AS BLOB)) >
        ${MAX_MANAGE_STATUS_CUSTOM_PERMISSION_JSON_BYTES}
      THEN 0
    WHEN json_valid(${eventStaff.custom_permission_keys_json}) <> 1 THEN 0
    WHEN json_type(${eventStaff.custom_permission_keys_json}) <> 'array' THEN 0
    WHEN EXISTS (
      SELECT 1 FROM json_each(${eventStaff.custom_permission_keys_json}) custom_key
      WHERE custom_key.type = 'text'
        AND custom_key.value IN (
          SELECT value FROM json_each(${VIDEO_STATUS_PERMISSION_KEYS_JSON})
        )
    ) THEN 1
    ELSE 0
  END`;
  const approvedStaff = await db
    .select({
      // Never transfer arbitrary legacy preset TEXT/BLOB values. Exact
      // SQLite BINARY membership is checked before provider decoding: a
      // malformed NUL-suffixed preset must not become "owner" in a driver
      // that truncates TEXT at NUL. Only canonical values reach the resolver.
      permission_preset: sql<string | null>`CASE
        WHEN typeof(${eventStaff.permission_preset}) = 'text'
          AND ${inArray(sql`${eventStaff.permission_preset} COLLATE BINARY`, [...EVENT_STAFF_PRESETS])}
        THEN ${eventStaff.permission_preset} ELSE NULL END`,
      // Detect an oversized custom grant in the same bounded read: fail the
      // *entire* authorization, even if another row has the required preset.
      oversized_custom: sql<number>`CASE WHEN
        ${eventStaff.permission_preset} = 'custom'
        AND length(CAST(${eventStaff.custom_permission_keys_json} AS BLOB)) >
          ${MAX_MANAGE_STATUS_CUSTOM_PERMISSION_JSON_BYTES}
        THEN 1 ELSE 0 END`,
      custom_status_allowed: customStatusAllowed,
    })
    .from(eventStaff)
    .where(
      and(
        eq(eventStaff.event_id, eventId),
        // CURRENT approvedXIdsWhere() deduplicates trimmed IDs before
        // matching event_staff. Indexed set membership preserves that result.
        sql`${eventStaff.x_user_id} IN (${approvedStatusSubjectIds(user.id)})`,
      )!,
    )
    .limit(MANAGE_VIDEO_STATUS_STAFF_ROW_LIMIT + 1);
  const count = statusReadLength(approvedStaff, INVALID_STAFF_STATUS_RECEIPT);
  if (count > MANAGE_VIDEO_STATUS_STAFF_ROW_LIMIT) {
    // Do not authorize using an incomplete/oversized permission snapshot.
    // The isolated Hono candidate catches D1/access errors and responds
    // with a private fixed 503, without leaking a target-video association.
    throw new Error("manage_video_status_staff_read_limit_exceeded");
  }
  // The SQL projection has exactly a canonical preset (or null) and two
  // binary facts. Validate every dense own-data row before granting access;
  // a partial/foreign receipt is not a genuine absence or a valid grant.
  let oversized = false;
  let granted = false;
  for (let i = 0; i < count; i++) {
    const row = statusReceiptField(approvedStaff, String(i), INVALID_STAFF_STATUS_RECEIPT);
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(INVALID_STAFF_STATUS_RECEIPT);
    }
    const preset = statusReceiptField(row, "permission_preset", INVALID_STAFF_STATUS_RECEIPT);
    const over = statusReceiptField(row, "oversized_custom", INVALID_STAFF_STATUS_RECEIPT);
    const custom = statusReceiptField(row, "custom_status_allowed", INVALID_STAFF_STATUS_RECEIPT);
    if ((preset !== null && (typeof preset !== "string" ||
          !EVENT_STAFF_PRESETS.some((known) => known === preset))) ||
        (over !== 0 && over !== 1) || (custom !== 0 && custom !== 1) ||
        (preset !== "custom" && (over !== 0 || custom !== 0)) ||
        (over === 1 && custom === 1)) {
      throw new Error(INVALID_STAFF_STATUS_RECEIPT);
    }
    oversized ||= over === 1;
    granted ||= preset === "custom" ? custom === 1 :
      typeof preset === "string" &&
      staffRowHasPermissionKey({ permission_preset: preset }, "video.status");
  }
  if (oversized) {
    // Never proceed to the association read on a partial/oversized grant.
    throw new Error("manage_video_status_staff_json_limit_exceeded");
  }
  return granted;
}

/**
 * Existing status candidate: keep its small result and narrow SELECT, so no
 * extra video bytes/CPU are consumed until an audited planner is implemented.
 */
export async function checkManageVideoStatusAccess(
  db: ServerCoreDb,
  user: SessionUserLike,
  eventId: string,
  videoId: string,
): Promise<ManageVideoStatusAccess> {
  if (!(await hasManageVideoStatusGrant(db, user, eventId))) {
    return { ok: false, message: "このイベントの作品審査権限がありません。" };
  }

  const links = await db
      .select({ video_id: videoEvents.video_id })
      .from(videoEvents)
      // An orphaned association is not an authorized video target. The join
      // checks target existence within the SAME single bounded D1 read.
      .innerJoin(videos, eq(videos.id, videoEvents.video_id))
      // Imported/recovered association data can retain a deleted event when
      // foreign-key enforcement was disabled. Do not authorize a status
      // change against a non-existent event; this is the same one D1 read.
      .innerJoin(events, eq(events.id, videoEvents.event_id))
      .where(
        and(
          eq(videoEvents.event_id, eventId),
          eq(videoEvents.video_id, videoId),
        )!,
      )
      .limit(1);
  const count = statusReadLength(links, INVALID_LINK_STATUS_RECEIPT);
  if (count === 0) {
    return { ok: false, message: "このイベントに紐づく作品ではありません。" };
  }
  if (count !== 1) throw new Error(INVALID_LINK_STATUS_RECEIPT);
  const link = statusReceiptField(links, "0", INVALID_LINK_STATUS_RECEIPT);
  if (!link || typeof link !== "object" || Array.isArray(link) ||
      statusReceiptField(link, "video_id", INVALID_LINK_STATUS_RECEIPT) !== videoId) {
    throw new Error(INVALID_LINK_STATUS_RECEIPT);
  }
  return { ok: true };
}

// Opt-in S3 planner preload experiment, intentionally NOT mounted in Hono.
// The exact video row is loaded in the already-required event-association
// statement, after staff permission succeeds. This can replace a separate
// planner video SELECT, but is NOT a solution to #692's overall D1 budget or
// to permission revocation between authorization and the audited commit.
export async function loadManageVideoStatusSnapshot(
  db: ServerCoreDb,
  user: SessionUserLike,
  eventId: string,
  videoId: string,
  notificationStatus?: "public" | "voided",
): Promise<ManageVideoStatusSnapshot> {
  // CURRENT loadVideoRebuildEventIds performs one more D1 SELECT after
  // fetching the target. This bounded correlated JSON projection folds the
  // link fan-out (and, for non-admin staff, the bounded event_staff grant
  // check) into ONE single D1 pre-read so SA-040..042 stays within S3 <= 3
  // total D1 pre-reads (auth + this single snapshot read). Unauthorized
  // callers never join videos/events or evaluate rebuild/notification
  // subqueries, so zero private video bytes leave SQLite.
  const rebuildEventIdsJson = boundedVideoRebuildEventIdsJson(videoId);
  const notif = notificationReadProjection(notificationStatus, videoId);

  if (user.role === "admin") {
    const receipt = await db
      .select({ video: videos, rebuildEventIdsJson, ...notif })
      .from(videoEvents)
      .innerJoin(videos, eq(videos.id, videoEvents.video_id))
      .innerJoin(events, eq(events.id, videoEvents.event_id))
      .where(
        and(
          eq(videoEvents.event_id, eventId),
          eq(videoEvents.video_id, videoId),
        )!,
      )
      .limit(1);
    const target = captureVideoStatusReceipt(receipt, videoId, notificationStatus);
    if (!target) {
      return { ok: false, message: "このイベントに紐づく作品ではありません。" };
    }
    return finishVideoStatusSnapshotWithNotification(target, notificationStatus);
  }

  const staffAuthTable = sql`(
    WITH bounded_staff AS MATERIALIZED (
      SELECT "permission_preset", "custom_permission_keys_json"
      FROM ${eventStaff}
      WHERE ${eventStaff.event_id} = ${eventId}
        AND ${eventStaff.x_user_id} IN (${approvedStatusSubjectIds(user.id)})
      LIMIT ${MANAGE_VIDEO_STATUS_STAFF_ROW_LIMIT + 1}
    )
    SELECT CASE
      WHEN (SELECT COUNT(*) FROM bounded_staff) > ${MANAGE_VIDEO_STATUS_STAFF_ROW_LIMIT} THEN 3
      WHEN EXISTS (
        SELECT 1 FROM bounded_staff
        WHERE typeof("permission_preset") = 'text'
          AND "permission_preset" COLLATE BINARY = 'custom'
          AND length(CAST("custom_permission_keys_json" AS BLOB)) >
            ${MAX_MANAGE_STATUS_CUSTOM_PERMISSION_JSON_BYTES}
      ) THEN 2
      WHEN EXISTS (
        SELECT 1 FROM bounded_staff
        WHERE (
          typeof("permission_preset") = 'text'
          AND ${inArray(sql`"permission_preset" COLLATE BINARY`, [...VIDEO_STATUS_GRANTING_PRESETS])}
        ) OR (
          typeof("permission_preset") = 'text'
          AND "permission_preset" COLLATE BINARY = 'custom'
          AND "custom_permission_keys_json" IS NOT NULL
          AND length(CAST("custom_permission_keys_json" AS BLOB)) <=
            ${MAX_MANAGE_STATUS_CUSTOM_PERMISSION_JSON_BYTES}
          AND json_valid("custom_permission_keys_json") = 1
          AND json_type("custom_permission_keys_json") = 'array'
          AND EXISTS (
            SELECT 1 FROM json_each("custom_permission_keys_json") custom_key
            WHERE custom_key.type = 'text'
              AND custom_key.value IN (
                SELECT value FROM json_each(${VIDEO_STATUS_PERMISSION_KEYS_JSON})
              )
          )
        )
      ) THEN 1
      ELSE 0
    END AS "staff_auth_status"
  ) AS "_staff_auth"`;

  const receipt = await db
    .select({
      staffAuthStatus: sql<number>`"_staff_auth"."staff_auth_status"`,
      video: videos,
      rebuildEventIdsJson: sql<string | null>`CASE
        WHEN "_staff_auth"."staff_auth_status" = 1 AND ${videos.id} IS NOT NULL
        THEN ${rebuildEventIdsJson}
        ELSE NULL END`,
      recipientEnabled: sql<number>`CASE
        WHEN "_staff_auth"."staff_auth_status" = 1 AND ${videos.id} IS NOT NULL
        THEN ${notif.recipientEnabled}
        ELSE 0 END`,
      activeDedupe: sql<number>`CASE
        WHEN "_staff_auth"."staff_auth_status" = 1 AND ${videos.id} IS NOT NULL
        THEN ${notif.activeDedupe}
        ELSE 0 END`,
    })
    .from(staffAuthTable)
    .leftJoin(
      videoEvents,
      and(
        sql`"_staff_auth"."staff_auth_status" = 1`,
        eq(videoEvents.event_id, eventId),
        eq(videoEvents.video_id, videoId),
      )!,
    )
    .leftJoin(
      events,
      and(
        sql`"_staff_auth"."staff_auth_status" = 1`,
        eq(events.id, videoEvents.event_id),
      )!,
    )
    .leftJoin(
      videos,
      and(
        sql`"_staff_auth"."staff_auth_status" = 1`,
        sql`${events.id} IS NOT NULL`,
        eq(videos.id, videoEvents.video_id),
      )!,
    )
    .limit(1);

  const count = statusReadLength(receipt, INVALID_STATUS_SNAPSHOT);
  if (count !== 1) throw new Error(INVALID_STATUS_SNAPSHOT);
  const row = statusReceiptField(receipt, "0", INVALID_STATUS_SNAPSHOT);
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error(INVALID_STATUS_SNAPSHOT);
  }
  const staffAuthStatus = statusReceiptField(row, "staffAuthStatus", INVALID_STATUS_SNAPSHOT);
  if (staffAuthStatus === 3) {
    throw new Error("manage_video_status_staff_read_limit_exceeded");
  }
  if (staffAuthStatus === 2) {
    throw new Error("manage_video_status_staff_json_limit_exceeded");
  }
  if (staffAuthStatus === 0) {
    return { ok: false, message: "このイベントの作品審査権限がありません。" };
  }
  if (staffAuthStatus !== 1) {
    throw new Error(INVALID_STATUS_SNAPSHOT);
  }
  const rawVideo = statusReceiptField(row, "video", INVALID_STATUS_SNAPSHOT);
  if (rawVideo === null) {
    return { ok: false, message: "このイベントに紐づく作品ではありません。" };
  }
  const target = captureVideoStatusReceipt([row], videoId, notificationStatus);
  if (!target) {
    return { ok: false, message: "このイベントに紐づく作品ではありません。" };
  }
  return finishVideoStatusSnapshotWithNotification(target, notificationStatus);
}


/**
 * Future site-admin status planner preload (UNMOUNTED, read-only).
 * CURRENT's admin action separately selects the video and its rebuild event
 * IDs. This combines both into one bounded D1 statement, without relaxing the
 * upstream Origin / Session / TOS / CostGuard or audited-write requirements.
 * The site-admin role is checked here too: direct callers must not read a
 * target video before the shared middleware verifies the identity.
 */
export async function loadAdminVideoStatusSnapshot(
  db: ServerCoreDb,
  user: SessionUserLike,
  videoId: string,
  notificationStatus?: "public" | "voided",
): Promise<ManageVideoStatusSnapshot> {
  if (user.role !== "admin") {
    return { ok: false, message: "管理者権限が必要です。" };
  }
  const receipt = await db
      .select({
        video: videos,
        rebuildEventIdsJson: boundedVideoRebuildEventIdsJson(videoId),
        ...notificationReadProjection(notificationStatus, videoId),
      })
      .from(videos)
      .where(eq(videos.id, videoId))
      .limit(1);
  const target = captureVideoStatusReceipt(receipt, videoId, notificationStatus);
  if (!target) {
    return { ok: false, message: "対象作品が見つかりません。" };
  }
  return finishVideoStatusSnapshotWithNotification(target, notificationStatus);
}


/**
 * Design-only, UNMOUNTED preMutationAssertion candidate for Issue #692.
 *
 * This statement MUST be the FIRST assertion inside the SAME atomic audited
 * D1 batch that writes the new status, audit and outbox. A successful
 * preflight query is not a durable grant: staff/X links and the exact
 * video_event association can all change before the mutation begins.
 *
 * This is a narrowly scoped DB assertion, NOT an approved HTTP auth design:
 * it checks persisted actor existence/ban, base TOS acceptance, current
 * Auth.js session token ownership/expiry, current major-terms reacceptance
 * and stale site-admin role. CostGuard settings are also rechecked in this
 * unmounted candidate; real HTTP wiring/S3 acceptance remain unresolved.
 */
export function planManageVideoStatusCommitAssertion(
  db: ServerCoreDb,
  user: SessionUserLike,
  // Site-admin status input carries only videoId. Event-scoped manage calls
  // must supply an event ID to prove exact video association.
  eventId: string | null,
  videoId: string,
  // Trusted token from Auth.js session resolution, NEVER a JSON body field.
  // This signature is a design-only candidate; MIG-0602 does not expose it.
  sessionToken: string,
  // Server-owned feature key (not request JSON); shared middleware owns its policy.
  costGuardFeature: Extract<WriteFeatureKey, "manage_video_status" | "admin_video_status">,
  // Must be sourced from the successful, trusted (unmounted) video preload.
  // Never accept this array or its JSON from request-controlled input.
  expectedRebuildEventIds: readonly string[],
) {
  // Derive presets from the canonical permission definitions, rather than
  // allowing a diverging hand-maintained list in the SQL commit fence.
  const statusPresets = EVENT_STAFF_PRESETS.filter((preset) =>
    getPresetPermissions(preset).includes("video.status"),
  );

  // Custom grants are arrays of permission-key strings. SQL must reject
  // malformed JSON and scalar JSON exactly as the canonical JS resolver does.
  // Reapply the preload byte cap BEFORE any JSON1 parsing: permissions may
  // have changed since the read. A separate whole-set check below rejects
  // oversized custom rows even when another staff row grants the permission.
  const safeKeysJson = sql`CASE
    WHEN length(CAST(${eventStaff.custom_permission_keys_json} AS BLOB)) >
      ${MAX_MANAGE_STATUS_CUSTOM_PERMISSION_JSON_BYTES} THEN '[]'
    WHEN json_valid(${eventStaff.custom_permission_keys_json})
    THEN CASE WHEN json_type(${eventStaff.custom_permission_keys_json}) = 'array'
      THEN ${eventStaff.custom_permission_keys_json} ELSE '[]' END
    ELSE '[]' END`;
  const hasCurrentStatusGrant = user.role === "admin"
    ? sql`1 = 1`
    : eventId === null
      ? sql`0 = 1`
      : sql`EXISTS (
      SELECT 1 FROM ${eventStaff}
      INNER JOIN ${xUserAccountLinks}
        ON ${eventStaff.x_user_id} = trim(${xUserAccountLinks.x_user_id}, ${ECMASCRIPT_TRIM_CHARS})
        AND trim(${xUserAccountLinks.x_user_id}, ${ECMASCRIPT_TRIM_CHARS}) <> ''
      INNER JOIN ${xUsers}
        ON ${xUsers.id} = ${xUserAccountLinks.x_user_id}
      WHERE ${eventStaff.event_id} = ${eventId}
        AND ${xUserAccountLinks.auth_user_id} = ${user.id}
        AND ${xUsers.approval_status} = 'approved'
        AND (
          ${inArray(eventStaff.permission_preset, statusPresets)}
          OR (
            ${eventStaff.permission_preset} = 'custom'
            AND EXISTS (
              SELECT 1 FROM json_each(${safeKeysJson}) AS key
              WHERE key.type = 'text' AND key.value = 'video.status'
            )
          )
        )
    )`;
  // A cached actor is not durable: role downgrade, ban, or base TOS
  // acceptance withdrawal between preflight and D1 batch must fail closed.
  // Dynamic major-terms and current CostGuard are checked inside this
  // assertion; wiring their trusted context into the shared MIG-0602 route
  // and proving the route-wide S3 budget still need Issue #692 approval.
  // Match Hono resolveSessionUser's millisecond clock (expiresMs > nowMs) inside
  // the atomic D1 assertion. julianday('now') reads SQLite's millisecond OS clock
  // in a single evaluation (supported across SQLite/D1 versions) without second-
  // boundary truncation. Reject non-numeric storage classes so SQLite type ordering
  // (TEXT/BLOB > INTEGER) cannot bypass expiry.
  const nowEpochMsSql = sql`CAST(ROUND((julianday('now') - 2440587.5) * 86400000.0) AS INTEGER)`;
  const activeSessionStillValid = sql`EXISTS (
    SELECT 1 FROM ${sessions}
    WHERE ${sessions.sessionToken} = ${sessionToken}
      AND ${sessions.userId} = ${user.id}
      AND typeof(${sessions.expires}) IN ('integer', 'real')
      AND ${sessions.expires} > ${nowEpochMsSql}
  )`;
  // Mirrors CURRENT termsReacceptRequiredCondition and Hono loadTosState
  // (aligned in #901): the latest published major requires consent when
  // published_at <> 0 (epoch 0 is treated as falsy/not requiring reacceptance).
  // A mirror or historical consent, or a later published version, satisfies
  // the requirement. No major publication means no reaccept gate.
  // This is part of the SAME commit-time assertion, not a fourth pre-read.
  const majorTermsStillAccepted = sql`NOT EXISTS (
    SELECT 1 FROM "terms_versions" required
    WHERE required."id" = (
      SELECT "id" FROM "terms_versions"
      WHERE "severity" = 'major' AND "published_at" IS NOT NULL
      ORDER BY "published_at" DESC, "updated_at" DESC LIMIT 1
    )
    AND required."published_at" <> 0
    AND NOT EXISTS (
      SELECT 1 FROM "terms_versions" accepted_terms
      WHERE accepted_terms."id" = ${users.accepted_terms_version_id}
        AND accepted_terms."published_at" IS NOT NULL
        AND (accepted_terms."id" = required."id"
          OR accepted_terms."published_at" > required."published_at")
    )
    AND NOT EXISTS (
      SELECT 1 FROM "user_tos_consents" consent
      INNER JOIN "terms_versions" consent_terms
        ON consent_terms."id" = consent."terms_version_id"
      WHERE consent."user_id" = ${users.id}
        AND consent_terms."published_at" IS NOT NULL
        AND (consent_terms."id" = required."id"
          OR consent_terms."published_at" > required."published_at")
    )
  )`;
  // Mirror evaluateCostGuardCore's fail-closed JSON parser, using a bounded
  // canonical feature list as one parameter, not an unbounded SQL IN list.
  const allowedFeaturesJson = JSON.stringify(WRITE_FEATURE_KEYS);
  function checkedList(column: SQLWrapper) {
    const safe = sql`CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END`;
    const valid = sql`CASE
      WHEN ${column} IS NULL OR ${column} = '' THEN 1
      WHEN json_valid(${column}) THEN CASE WHEN json_type(${column}) = 'array'
        AND json_array_length(${column}) <= 100
        AND NOT EXISTS (
          SELECT 1 FROM json_each(${safe}) item
          WHERE item.type <> 'text'
            OR NOT EXISTS (
              SELECT 1 FROM json_each(${allowedFeaturesJson}) allowed
              WHERE allowed.value = item.value
            )
        ) THEN 1 ELSE 0 END
      ELSE 0 END`;
    const contains = sql`EXISTS (
      SELECT 1 FROM json_each(${safe}) item
      WHERE item.type = 'text' AND item.value = ${costGuardFeature}
    )`;
    return { valid, contains };
  }
  const disabled = checkedList(systemSettings.disabled_features_json);
  const exception = checkedList(systemSettings.cost_guard_exception_features_json);
  // A reviewer cannot borrow the enabled admin-only CostGuard feature when
  // manage_video_status is disabled. This fail-closed guard is independent
  // of future Hono route middleware wiring.
  // The admin status action is global and never carries event_id; manage
  // is always event-scoped, even when invoked by a site admin. Fail closed
  // on a mismatched server-selected feature/event context, so a future Hono
  // wiring error cannot accidentally skip the manage association check.
  const featureMatchesActor = costGuardFeature === "admin_video_status"
    ? user.role === "admin" && eventId === null
    : eventId !== null;
  const costGuardStillAllows = sql`EXISTS (
    SELECT 1 FROM ${systemSettings}
    WHERE ${systemSettings.id} = 'default'
      AND ${exception.valid} = 1
      AND (
        (typeof(${systemSettings.cost_guard_exception_until}) IN ('integer', 'real')
          AND ${systemSettings.cost_guard_exception_until} > unixepoch('now')
          AND ${exception.contains})
        OR (
          ${inArray(systemSettings.operation_mode, ["normal", "economy"])}
          AND ${disabled.valid} = 1
          AND NOT ${disabled.contains}
        )
      )
  )`;
  const actorStillAllowed = sql`EXISTS (
    SELECT 1 FROM ${users}
    WHERE ${users.id} = ${user.id}
      AND COALESCE(${users.is_banned}, 0) = 0
      AND ${users.is_tos_accepted} = 1
      AND ${majorTermsStillAccepted}
      ${user.role === "admin" ? sql`AND ${users.role} = 'admin'` : sql``}
  )`;
  // Commit-time bound mirrors hasManageVideoStatusGrant()'s preflight
  // LIMIT 257 unique-staff fail-closed rule. Set membership prevents duplicate
  // raw aliases from inflating the count. A concurrent writer may add a 257th
  // distinct approved staff row AFTER the authorized preload. A single
  // permission-granting row must not silently authorize an incomplete set.
  // Recheck the per-custom-row byte ceiling in this same bounded scan. A
  // second valid preset must not authorize an oversized custom grant added
  // after preload. No new D1 pre-read; site-admin bypass is unchanged.
  const staffRowsStillBounded = user.role === "admin"
    ? sql`1 = 1`
    : sql`(
      SELECT COUNT(*) <= ${MANAGE_VIDEO_STATUS_STAFF_ROW_LIMIT}
        AND COALESCE(MAX(oversized_custom), 0) = 0 FROM (
        SELECT CASE WHEN bounded_staff."permission_preset" = 'custom'
          AND length(CAST(bounded_staff."custom_permission_keys_json" AS BLOB)) >
            ${MAX_MANAGE_STATUS_CUSTOM_PERMISSION_JSON_BYTES}
          THEN 1 ELSE 0 END AS oversized_custom
        FROM "event_staff" bounded_staff
        WHERE bounded_staff."event_id" = ${eventId}
          AND bounded_staff."x_user_id" IN (${approvedStatusSubjectIds(user.id)})
        LIMIT ${MANAGE_VIDEO_STATUS_STAFF_ROW_LIMIT + 1}
      ) approved_staff
    )`;
  // Require the complete frozen rebuild set, not only its cardinality.
  // CURRENT omits empty linked/primary IDs and deduplicates the primary.
  // A concurrent addition, removal or same-cardinality swap must still
  // abort the first atomic assertion before any DML.
  const validExpectedIds = Array.isArray(expectedRebuildEventIds)
    && expectedRebuildEventIds.length <= MAX_MANAGE_STATUS_REBUILD_EVENTS
    && expectedRebuildEventIds.every((id) =>
      typeof id === "string" && !exceedsRebuildIdBytes(id))
    && new Set(expectedRebuildEventIds).size === expectedRebuildEventIds.length;
  const expectedIdsJson = validExpectedIds ? JSON.stringify(expectedRebuildEventIds) : "[]";
  const expectedIdsBounded = validExpectedIds && !exceedsRebuildIdBytes(expectedIdsJson);
  // Read the bounded current set once for the count and both EXCEPT
  // directions. MATERIALIZED reuses the exact same rows inside this one
  // atomic D1 assertion instead of repeating three indexed source scans.
  // Cap linked SOURCE rows before UNION DISTINCT: an overflow cannot
  // disappear into a deduplicated primary or an incomplete result.
  const rebuildTargetsStillIdentical = expectedIdsBounded
    ? sql`(
        WITH current_rebuild_targets AS MATERIALIZED (
          SELECT "event_id" AS "id" FROM (
            SELECT "event_id" FROM "video_events" WHERE "video_id" = ${videoId} AND "event_id" <> ''
            LIMIT ${MAX_MANAGE_STATUS_REBUILD_EVENTS + 1}
          )
          UNION
          SELECT "primary_event_id" AS "id" FROM "videos"
          WHERE "id" = ${videoId} AND "primary_event_id" IS NOT NULL
            AND "primary_event_id" <> ''
          LIMIT ${MAX_MANAGE_STATUS_REBUILD_EVENTS + 1}
        ), expected_rebuild_targets AS MATERIALIZED (
          SELECT value AS "id" FROM json_each(${expectedIdsJson})
        )
        SELECT (SELECT COUNT(*) FROM current_rebuild_targets) <= ${MAX_MANAGE_STATUS_REBUILD_EVENTS}
          AND NOT EXISTS (
            SELECT "id" FROM current_rebuild_targets
            EXCEPT SELECT "id" FROM expected_rebuild_targets
          )
          AND NOT EXISTS (
            SELECT "id" FROM expected_rebuild_targets
            EXCEPT SELECT "id" FROM current_rebuild_targets
          )
      )`
    : sql`0 = 1`;
  const targetStillLinked = costGuardFeature === "admin_video_status"
    ? sql`EXISTS (SELECT 1 FROM ${videos} WHERE ${videos.id} = ${videoId})`
    : eventId === null
      ? sql`0 = 1`
      : sql`EXISTS (
        SELECT 1 FROM ${videoEvents}
        INNER JOIN ${videos} ON ${videos.id} = ${videoEvents.video_id}
        INNER JOIN ${events} ON ${events.id} = ${videoEvents.event_id}
        WHERE ${videoEvents.event_id} = ${eventId}
          AND ${videoEvents.video_id} = ${videoId}
      )`;
  return db.run(assertCondition(sql`${featureMatchesActor ? sql`1 = 1` : sql`0 = 1`} AND ${activeSessionStillValid} AND ${actorStillAllowed} AND ${costGuardStillAllows} AND ${hasCurrentStatusGrant} AND ${staffRowsStillBounded} AND ${rebuildTargetsStillIdentical} AND ${targetStillLinked}`));
}

/**
 * Design-only global site-admin first-batch guard. The admin input contract
 * supplies video_id without event_id; do not force a fabricated event link.
 * Shared identity/CostGuard/atomic audit route wiring is still UNMOUNTED.
 */
export function planAdminVideoStatusCommitAssertion(
  db: ServerCoreDb,
  user: SessionUserLike,
  videoId: string,
  sessionToken: string,
  expectedRebuildEventIds: readonly string[],
) {
  return planManageVideoStatusCommitAssertion(
    db, user, null, videoId, sessionToken, "admin_video_status", expectedRebuildEventIds,
  );
}
