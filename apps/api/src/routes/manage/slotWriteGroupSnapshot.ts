/**
 * MIG-0656 U02c-2a: SA-063 one-read whole-group selection, UNMOUNTED.
 * In an eventual handler the mandatory group-membership CAS assertion must
 * execute inside the SAME strict audited batch as release + notification +
 * static rebuild queue. This module has no authorization or side effects.
 */
import { isCompleteSlotAuditRow, parseSlotRows, type SlotLabelWriteRow } from "./slotWriteScopedRead.ts";
import { SLOT_CHUNK_COST_GUARD_SELECT } from "./slotChunkCostGuard.ts";
import {
  planBatchReservedRelease, type SlotWriteSelectionResult,
} from "./slotWriteSelection.ts";

// Tracked against the canonical audit snapshot by a SQLite regression test.
const SLOT_COLUMNS = [
  "id", "event_id", "reserved_by_user_id", "x_user_id",
  "reserved_x_id_snapshot", "display_name", "slot_label", "start_time",
  "sort_order", "reservation_group_id", "video_id", "status", "updated_at", "version",
] as const;
const FIELDS = SLOT_COLUMNS.map(name => "'" + name + "', s.\"" + name + "\"").join(", ");

/**
 * One bounded D1 SELECT. Bind values:
 * eventId, eventId, userId, eventId, JSON(ids), eventId, eventId, JSON(ids).
 * Group IDs compare RAW. SQLite trim differs from JS Unicode trim, so
 * JS-blank group keys are filtered later by the pure selection function.
 */
export const SLOT_BATCH_RELEASE_SNAPSHOT_SQL = [
  "SELECT",
  "(SELECT id FROM events WHERE id = ? LIMIT 1) AS exists_id,",
  "(SELECT json_group_array(json_object(",
  "  'permission_preset', staff.permission_preset,",
  "  'custom_permission_keys_json', staff.custom_permission_keys_json",
  ")) FROM (",
  " SELECT es.permission_preset, es.custom_permission_keys_json",
  " FROM event_staff es",
  " INNER JOIN x_user_account_links l ON l.x_user_id = es.x_user_id",
  " INNER JOIN x_users x ON x.id = l.x_user_id",
  " WHERE es.event_id = ? AND l.auth_user_id = ?",
  " AND x.approval_status = 'approved' ORDER BY es.x_user_id ASC LIMIT 101",
  ") staff) AS staff_json,",
  SLOT_CHUNK_COST_GUARD_SELECT + ",",
  "(SELECT json_group_array(json_object(" + FIELDS + ")) FROM (",
  " SELECT s.* FROM slots s WHERE s.event_id = ?",
  " AND s.id IN (SELECT value FROM json_each(?)) LIMIT 4",
  ") s) AS slots_json,",
  "(SELECT json_group_array(json_object(" + FIELDS + ")) FROM (",
  " SELECT s.* FROM slots s WHERE s.event_id = ?",
  " AND s.reservation_group_id IN (",
  // Drive only the DISTINCT anchor-key lookup from the bounded request IDs.
  // Preserve the bind order and the outer group's original selection order.
  " SELECT DISTINCT picked.reservation_group_id",
  " FROM (SELECT ? AS event_id, ? AS selected_ids) AS scope",
  " CROSS JOIN json_each(scope.selected_ids) AS requested",
  " CROSS JOIN slots AS picked ON picked.id = requested.value",
  " WHERE picked.event_id = scope.event_id",
  // CURRENT JS trim() treats *all* ECMAScript whitespace-only keys as solo,
  // not just ASCII spaces. SQLite trim() defaults to U+0020 only; specify the
  // 25-character String.trim() whitespace set explicitly. Keep RAW equality
  // for real groups, and exclude blank-key siblings before the LIMIT 4 sentinel.
  " AND picked.reservation_group_id IS NOT NULL",
  " AND trim(picked.reservation_group_id,",
  "   char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)) <> ''",
  " ) LIMIT 4",
  ") s) AS grouped_slots_json",
].join("\n");

export type SlotBatchReleaseRead = {
  exists_id: string | null;
  staff_json: string | null;
  cost_guard_json: string | null;
  slots_json: string | null;
  grouped_slots_json: string | null;
};
function parseGroupRows(raw: string | null): SlotLabelWriteRow[] {
  if (raw !== null && typeof raw !== "string") throw new Error("slot_release_invalid_group_snapshot");
  const parsed: unknown = JSON.parse(raw ?? "[]");
  if (!Array.isArray(parsed) || parsed.length > 4 ||
    parsed.some(row => !isCompleteSlotAuditRow(row))) {
    throw new Error("slot_release_invalid_group_snapshot");
  }
  return parsed as SlotLabelWriteRow[];
}

/** Pure selection. Never authorize using the untrusted ids alone. */
export function selectBatchReservedReleaseSnapshot(
  eventId: string, selectedIds: readonly string[],
  read: Pick<SlotBatchReleaseRead, "slots_json" | "grouped_slots_json">,
): SlotWriteSelectionResult<SlotLabelWriteRow> {
  const selected = parseSlotRows(read.slots_json);
  const grouped = parseGroupRows(read.grouped_slots_json);
  const active = new Set(selected.map(row => row.reservation_group_id)
    .filter((key): key is string =>
      typeof key === "string" && key.trim().length > 0));
  const relevant = grouped.filter(row =>
    row.reservation_group_id !== null && active.has(row.reservation_group_id));
  // Any hidden phantom member is still rejected by same-batch precondition
  // before release mutation, even if another blank group occupies the LIMIT 4.
  const result = planBatchReservedRelease(eventId, selectedIds, selected, relevant);
  if (!result.ok) return result;
  // Both projections are from the SAME SELECT. The generic selection
  // planner checks ownership/status/version, but the strict audit also
  // consumes the remaining fields. Do not silently prefer a contradictory
  // group image over a selected image (even one filtered as irrelevant).
  const selectedById = new Map(selected.map(row => [row.id, row]));
  if (grouped.some(row => {
    const picked = selectedById.get(row.id);
    return picked !== undefined && SLOT_COLUMNS.some(key => row[key] !== picked[key]);
  })) {
    return { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  }
  return result;
}
