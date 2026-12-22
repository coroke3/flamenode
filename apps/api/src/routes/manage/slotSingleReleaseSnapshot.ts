/**
 * MIG-0656 U02c-5a: SA-060 single reserved-slot release read candidate.
 * UNMOUNTED, read-only. CURRENT permits up to MAX_SLOTS_PER_VIDEO (20)
 * members for this action, unlike SA-063's three-row batch release.
 *
 * The eventual Hono handler MUST authorize event.slots before interpreting
 * existence, and use a same-batch group-membership assertion, version CAS,
 * strict long audits, notification outbox, and rebuild queue. This read
 * alone does not make any later mutation safe.
 */
import { MAX_SLOTS_PER_VIDEO } from "@flamenode/domain/slots/limits";
import { isCompleteSlotAuditRow, type SlotLabelWriteRow } from "./slotWriteScopedRead.ts";
import type { SlotWriteSelectionResult } from "./slotWriteSelection.ts";
import { SLOT_CHUNK_COST_GUARD_SELECT } from "./slotChunkCostGuard.ts";

const COLUMNS = [
  "id", "event_id", "reserved_by_user_id", "x_user_id",
  "reserved_x_id_snapshot", "display_name", "slot_label", "start_time",
  "sort_order", "reservation_group_id", "video_id", "status",
  "updated_at", "version",
] as const;
const FIELDS = COLUMNS.map(name => "'" + name + "', s.\"" + name + "\"").join(", ");

/**
 * One D1 statement, eight bound values:
 * eventId, eventId, userId, eventId, slotId,
 * eventId, eventId, slotId.
 * The group comparison is against the RAW stored key, not SQL trim(), which
 * is not equivalent to JavaScript trim() for Unicode whitespace.
 */
export const SLOT_SINGLE_RELEASE_SNAPSHOT_SQL = [
  "SELECT",
  "(SELECT id FROM events WHERE id = ? LIMIT 1) AS exists_id,",
  "(SELECT json_group_array(json_object(",
  " 'permission_preset', staff.permission_preset,",
  " 'custom_permission_keys_json', staff.custom_permission_keys_json",
  ")) FROM (",
  " SELECT es.permission_preset, es.custom_permission_keys_json",
  " FROM event_staff es",
  " JOIN x_user_account_links l ON l.x_user_id = es.x_user_id",
  " JOIN x_users x ON x.id = l.x_user_id",
  " WHERE es.event_id = ? AND l.auth_user_id = ?",
  " AND x.approval_status = 'approved' ORDER BY es.x_user_id ASC LIMIT 101",
  ") staff) AS staff_json,",
  SLOT_CHUNK_COST_GUARD_SELECT + ",",
  "(SELECT json_object(" + FIELDS + ") FROM slots s",
  " WHERE s.event_id = ? AND s.id = ? LIMIT 1) AS anchor_json,",
  "(SELECT json_group_array(json_object(" + FIELDS + ")) FROM (",
  " SELECT s.* FROM slots s WHERE s.event_id = ?",
  " AND s.reservation_group_id = (",
  // Explicit ECMAScript trim whitespace, not SQLite's ASCII-space default.
  // Use the trimmed value only to detect a solo slot; return the raw key.
  "  SELECT CASE WHEN trim(a.reservation_group_id,",
  "   char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)) COLLATE BINARY <> ''",
  "   THEN a.reservation_group_id END FROM slots a",
  // CURRENT rejects a non-reserved anchor before loading its group. Only
  // the anchor is filtered; non-reserved siblings of a reserved anchor must
  // still be present so the selector can reject the entire mixed group.
  "  WHERE a.event_id = ? AND a.id = ? AND a.status = 'reserved' COLLATE BINARY LIMIT 1",
  " ) LIMIT " + (MAX_SLOTS_PER_VIDEO + 1),
  ") s) AS group_json",
].join("\n");

export type SlotSingleReleaseRead = {
  exists_id: string | null;
  staff_json: string | null;
  cost_guard_json: string | null;
  anchor_json: string | null;
  group_json: string | null;
};

function isRow(value: unknown, eventId: string): value is SlotLabelWriteRow {
  // Same complete fourteen-column audit receipt required by SA-061..064.
  // Keep raw legacy text, including whitespace group keys, unchanged.
  return isCompleteSlotAuditRow(value) && value.event_id === eventId;
}

/**
 * Only validates one snapshot. Authorization and the atomic mutation are
 * deliberately out of scope for this micro-unit.
 */
export function selectSingleReservedReleaseSnapshot(
  eventId: string,
  slotId: string,
  read: Pick<SlotSingleReleaseRead, "anchor_json" | "group_json">,
): SlotWriteSelectionResult<SlotLabelWriteRow> {
  if (!eventId || !slotId || eventId !== eventId.trim() ||
      slotId !== slotId.trim()) {
    return { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  }
  let anchorUnknown: unknown;
  try {
    anchorUnknown = read.anchor_json === null ? null : JSON.parse(read.anchor_json);
  } catch {
    return { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  }
  if (anchorUnknown === null) return { ok: false, message: "枠が見つかりません。" };
  if (!isRow(anchorUnknown, eventId) || anchorUnknown.id !== slotId) {
    return { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  }
  const anchor = anchorUnknown;
  if (anchor.status !== "reserved") {
    return { ok: false, message: "予約中の枠だけ解放できます。" };
  }
  const groupId = anchor.reservation_group_id?.trim() || null;
  if (!groupId) return { ok: true, rows: [anchor] };

  let groupUnknown: unknown;
  try {
    groupUnknown = read.group_json === null ? [] : JSON.parse(read.group_json);
  } catch {
    return { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  }
  if (!Array.isArray(groupUnknown) ||
      groupUnknown.length > MAX_SLOTS_PER_VIDEO + 1 ||
      groupUnknown.some(row => !isRow(row, eventId) ||
        row.reservation_group_id !== anchor.reservation_group_id)) {
    return { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  }
  if (groupUnknown.length === 0) {
    return {
      ok: false,
      message: "指定した枠の状態が変わりました。再試行してください。",
    };
  }
  if (groupUnknown.length > MAX_SLOTS_PER_VIDEO) {
    return {
      ok: false,
      message: "一度に解放できる枠は " + MAX_SLOTS_PER_VIDEO + " 件までです。",
    };
  }
  const rows = groupUnknown as SlotLabelWriteRow[];
  const seen = new Set(rows.map(row => row.id));
  if (seen.size !== rows.length) {
    return { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  }
  const selectedAnchor = rows.find(row => row.id === anchor.id);
  // These two images are from the SAME SQL statement. Require the entire
  // audit row to agree; a contradictory adapter receipt is not a snapshot.
  if (!selectedAnchor || COLUMNS.some(key => selectedAnchor[key] !== anchor[key])) {
    return { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  }
  if (rows.some(row => row.status !== "reserved" ||
      row.reserved_by_user_id !== anchor.reserved_by_user_id ||
      row.x_user_id !== anchor.x_user_id)) {
    return { ok: false, message: "対象グループ全体が同一利用者の予約中ではありません。" };
  }
  return { ok: true, rows };
}
