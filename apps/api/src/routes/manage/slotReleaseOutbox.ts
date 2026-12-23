/**
 * MIG-0656 U02c-2b: unmounted SA-063 notification effect builder.
 * No pre-read: opt-out, recipient existence and dedupe are checked inside
 * the audited D1 batch. In Hono wrap returned SQL with db.run() before
 * adding to mutateWithAudit postAuditStatements.
 * Zero immediate Queue wake under D-0603-1 and D-13-41.
 */
import { sql, type SQL } from "@flamenode/server-core/sql";
import { escapeDiscordMention } from "@flamenode/server-core/notifications/discordText";
import type { SlotReleaseSnapshotRow } from "./slotWriteAssertions.ts";

export type SlotReleaseNotificationPlan = {
  statements: SQL[];
  dedupeKeys: string[];
};

/** CURRENT #660: only the visible legacy group ID is sanitized and bounded.
 * Group keys, dedupe tokens and persistence must keep the original bytes.
 */
export function legacyGroupIdForDiscordDisplay(groupId: string): string {
  // Match CURRENT #660 sanitization: preserve valid pictograph ZWJ sequences,
  // convert lone ZWJ joiners and collapse invisible controls into one space.
  const cleaned = groupId
    .replace(
      /(?<!\p{Extended_Pictographic})(?<!\p{Extended_Pictographic}\uFE0F)(?<!\p{Extended_Pictographic}\p{Emoji_Modifier})\u200d|\u200d(?!\p{Extended_Pictographic})/gu,
      "\u200b",
    )
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200c\u200e-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g,
      " ",
    );
  const clipped = cleaned.slice(0, 256).replace(/[\uD800-\uDBFF]$/, "");
  // Keep CURRENT #660 parity for malformed legacy UTF-16 without changing raw identifiers.
  const safe = clipped.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "�",
  );
  return escapeDiscordMention(safe + (clipped.length < cleaned.length ? "…" : ""));
}

export function slotReleaseNotificationPayload(
  eventId: string, ids: readonly string[], groupId: string | null, origin: string,
): { content: string; event_id: string; url: string } {
  const base = new URL(origin);
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password ||
      base.search || base.hash || (base.pathname !== "/" && base.pathname !== "")) {
    throw new Error("slot_release_notification_origin_invalid");
  }
  const url = new URL("/event/" + encodeURIComponent(eventId), base).href;
  // Exact CURRENT parity: slot-admin.ts and slot-admin-danger.ts omit eventTitle,
  // so buildSlotForceReleasedNotification always renders "イベント".
  const name = escapeDiscordMention("イベント");
  const countLabel = ids.length > 1 ? "予約枠 " + ids.length + " 件" : "予約枠 1 件";
  // Persisted legacy/imported group IDs are opaque; escape only DM display,
  // never group keys, dedupe identities, CAS snapshots or SQL predicates.
  // Match CURRENT buildNotificationBlocks: heading and body lines join via "\n\n".
  const sections = [
    "【FlameNode】予約枠が解放されました",
    "運営操作により、イベント「" + name + "」の " + countLabel + " が解放されました。\n" +
      "枠は他の参加者が確保できる状態に戻っています。",
    "■ 状況",
    "対象枠数: " + ids.length +
      (groupId ? "\n予約グループ: " + legacyGroupIdForDiscordDisplay(groupId) : ""),
    "■ 次に行うこと",
    "再度参加する場合は、イベントページから空き枠を確保し直してください。\n" +
      "イベントページを開く\n" + url,
  ];
  return { content: sections.join("\n\n"), event_id: eventId, url };
}

export function buildSlotReleaseOutboxStatements(input: {
  eventId: string;
  rows: readonly SlotReleaseSnapshotRow[];
  siteOrigin: string;
  createdAt: number;
  makeId?: () => string;
  /** Default SA-063 limit is 3; SA-060 opts into its 20-row single-group limit. */
  maxRows?: 3 | 20;
}): SlotReleaseNotificationPlan {
  const maxRows = input.maxRows ?? 3;
  if ((maxRows !== 3 && maxRows !== 20) ||
      !input.eventId.trim() || input.rows.length < 1 || input.rows.length > maxRows ||
      !Number.isSafeInteger(input.createdAt) || input.createdAt < 0) {
    throw new Error("slot_release_notification_invalid_input");
  }
  const groups = new Map<string, SlotReleaseSnapshotRow[]>();
  const seen = new Set<string>();
  for (const row of input.rows) {
    if (row.event_id !== input.eventId || !row.id?.trim() || seen.has(row.id) ||
        row.status !== "reserved" || !Number.isSafeInteger(row.version) ||
        !Number.isSafeInteger(row.updated_at)) {
      throw new Error("slot_release_notification_invalid_snapshot");
    }
    seen.add(row.id);
    const groupKey = row.reservation_group_id?.trim()
      ? "group:" + row.reservation_group_id.trim() : "solo:" + row.id;
    const existing = groups.get(groupKey) ?? [];
    existing.push(row);
    groups.set(groupKey, existing);
  }
  // Validate every grouped notification subject before constructing any
  // SQL or invoking makeId. The no-recipient shortcut must not make mixed
  // owners acceptable merely because a different legacy row comes first.
  for (const group of groups.values()) {
    const representative = group[0]!;
    if (group.some(row =>
        row.reserved_by_user_id !== representative.reserved_by_user_id ||
        row.x_user_id !== representative.x_user_id)) {
      throw new Error("slot_release_notification_mixed_owners");
    }
  }
  const statements: SQL[] = [], dedupeKeys: string[] = [];
  for (const group of groups.values()) {
    const representative = group[0]!;
    const recipient = representative.reserved_by_user_id;
    if (!recipient) continue;
    const groupId = representative.reservation_group_id?.trim() || null;
    const dedupeKey = "slot_force_released:" + input.eventId + ":" +
      representative.id + ":" + (groupId ?? "solo") + ":" + representative.version;
    const payloadJson = JSON.stringify(slotReleaseNotificationPayload(
      input.eventId, group.map(row => row.id), groupId, input.siteOrigin,
    ));
    const id = (input.makeId ?? (() => crypto.randomUUID()))();
    if (!id.trim()) throw new Error("slot_release_notification_invalid_id");
    // The unique active-dedupe index also blocks races after the SELECT.
    statements.push(sql`
      INSERT INTO notification_outbox
        (id, recipient_user_id, type, payload_json, delivery_route,
         correlation_id, status, attempt_count, processing_started_at,
         lease_token, lease_expires_at, next_attempt_at, last_error,
         processed_at, event_id, dedupe_key, created_at)
      SELECT ${id}, u.id, 'slot_force_released', ${payloadJson}, 'dm',
             NULL, 'pending', 0, NULL, NULL, NULL, NULL, NULL,
             NULL, ${input.eventId}, ${dedupeKey}, ${input.createdAt}
      FROM "user" AS u
      WHERE u.id = ${recipient} AND COALESCE(u.is_notification_enabled, 1) <> 0
        AND NOT EXISTS (
          SELECT 1 FROM notification_outbox existing
          WHERE existing.dedupe_key = ${dedupeKey}
            AND existing.status IN ('pending', 'processing', 'sent')
        )
      ON CONFLICT DO NOTHING
    `);
    dedupeKeys.push(dedupeKey);
  }
  return { statements, dedupeKeys };
}
