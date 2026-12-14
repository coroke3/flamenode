/**
 * MIG-0656 U02c-5b: SA-060 single-slot reserved release atomic SQL plan.
 * UNMOUNTED / offline-only. SA-060 can release up to 20 same-group slots;
 * SA-063's three-slot helpers MUST remain independent.
 *
 * The eventual Hono route MUST run preMutationAssertions, mutationStatement,
 * exactly matched changes, strict before/after audits, outbox and rebuild
 * queue inside ONE mutateWithAudit D1 batch after Origin/session/writeGuard
 * and event.slots authorization. This builder does none of those effects.
 */
import { sql, type SQL } from "@flamenode/server-core/sql";
import { MAX_SLOTS_PER_VIDEO } from "@flamenode/domain/slots/limits";
import { isCompleteSlotAuditRow, type SlotLabelWriteRow } from "./slotWriteScopedRead.ts";

export type SingleReleaseAtomicPlan = {
  preMutationAssertions: SQL[];
  mutationStatement: SQL;
  expectedMutationChanges: number;
};

function validateReleaseRows(eventId: string, rows: readonly SlotLabelWriteRow[]): string | null {
  if (!eventId || eventId !== eventId.trim() ||
      rows.length < 1 || rows.length > MAX_SLOTS_PER_VIDEO) {
    throw new Error("slot_single_release_invalid_selection");
  }
  const ids = new Set<string>();
  const anchor = rows[0];
  if (!anchor) throw new Error("slot_single_release_invalid_selection");
  const group = anchor.reservation_group_id;
  const activeGroup = group?.trim() ? group : null;
  if (!activeGroup && rows.length !== 1) {
    throw new Error("slot_single_release_solo_has_extra_rows");
  }
  for (const row of rows) {
    if (!isCompleteSlotAuditRow(row) ||
        !row.id.trim() || row.id !== row.id.trim() || ids.has(row.id) ||
        row.event_id !== eventId || row.status !== "reserved" ||
        row.version >= Number.MAX_SAFE_INTEGER ||
        row.reserved_by_user_id !== anchor.reserved_by_user_id ||
        row.x_user_id !== anchor.x_user_id ||
        (activeGroup !== null && row.reservation_group_id !== activeGroup)) {
      throw new Error("slot_single_release_invalid_snapshot");
    }
    ids.add(row.id);
  }
  return activeGroup;
}

/**
 * Bounded JSON1 snapshot:
 * - all selected rows must still match their full read-time fields
 * - no unselected member with the SAME raw group key may exist
 * - no reserved/stale/phantom row may be partly released.
 * SQL runs as a same-D1-batch assertion, not an unsafe preliminary SELECT.
 */
export function buildSlotSingleReleaseAtomicPlan(input: {
  eventId: string;
  rows: readonly SlotLabelWriteRow[];
  updatedAt: number;
}): SingleReleaseAtomicPlan {
  const { eventId, rows, updatedAt } = input;
  const activeGroup = validateReleaseRows(eventId, rows);
  if (!Number.isSafeInteger(updatedAt) || updatedAt < 0) {
    throw new Error("slot_single_release_invalid_timestamp");
  }
  const expected = JSON.stringify(rows.map(row => ({
    id: row.id, event_id: row.event_id, status: row.status,
    version: row.version, updated_at: row.updated_at,
    reservation_group_id: row.reservation_group_id,
    reserved_by_user_id: row.reserved_by_user_id, x_user_id: row.x_user_id,
    reserved_x_id_snapshot: row.reserved_x_id_snapshot,
    display_name: row.display_name, slot_label: row.slot_label,
    start_time: row.start_time, sort_order: row.sort_order, video_id: row.video_id,
  })));
  const groupKeys = JSON.stringify(activeGroup ? [activeGroup] : []);

  // SQLite trim() is ASCII-only. The active group is chosen using JS trim(),
  // but group membership itself is matched against the raw persisted value.
  // Seek the selected primary keys, then reject any additional member of
  // the exact raw group in this event, including any status or NULL id.
  // Do not count the entire event to prove the bounded before-image.
  const precondition = sql`
    WITH expected AS (
      SELECT
        json_extract(j.value, '$.id') AS id,
        j.value AS value
      FROM json_each(${expected}) AS j
    )
    SELECT CASE WHEN
      (SELECT COUNT(*) FROM expected AS e
        CROSS JOIN slots AS s ON s.id = e.id
        WHERE typeof(s.id) = json_type(e.value, '$.id')
          AND CAST(s.id AS BLOB) IS CAST(json_extract(e.value, '$.id') AS BLOB)
          AND typeof(s.event_id) = json_type(e.value, '$.event_id')
          AND CAST(s.event_id AS BLOB) IS CAST(json_extract(e.value, '$.event_id') AS BLOB)
          AND typeof(s.status) = json_type(e.value, '$.status')
          AND CAST(s.status AS BLOB) IS CAST(json_extract(e.value, '$.status') AS BLOB)
          AND typeof(s.version) = json_type(e.value, '$.version')
          AND s.version IS json_extract(e.value, '$.version')
          AND typeof(s.updated_at) = json_type(e.value, '$.updated_at')
          AND s.updated_at IS json_extract(e.value, '$.updated_at')
          AND typeof(s.reservation_group_id) = json_type(e.value, '$.reservation_group_id')
          AND CAST(s.reservation_group_id AS BLOB) IS CAST(json_extract(e.value, '$.reservation_group_id') AS BLOB)
          AND typeof(s.reserved_by_user_id) = json_type(e.value, '$.reserved_by_user_id')
          AND CAST(s.reserved_by_user_id AS BLOB) IS CAST(json_extract(e.value, '$.reserved_by_user_id') AS BLOB)
          AND typeof(s.x_user_id) = json_type(e.value, '$.x_user_id')
          AND CAST(s.x_user_id AS BLOB) IS CAST(json_extract(e.value, '$.x_user_id') AS BLOB)
          AND typeof(s.reserved_x_id_snapshot) = json_type(e.value, '$.reserved_x_id_snapshot')
          AND CAST(s.reserved_x_id_snapshot AS BLOB) IS CAST(json_extract(e.value, '$.reserved_x_id_snapshot') AS BLOB)
          -- The strict long audit and notification planner use the complete
          -- fourteen-column before image, not only its reservation identity.
          AND typeof(s.display_name) = json_type(e.value, '$.display_name')
          AND CAST(s.display_name AS BLOB) IS CAST(json_extract(e.value, '$.display_name') AS BLOB)
          AND typeof(s.slot_label) = json_type(e.value, '$.slot_label')
          AND CAST(s.slot_label AS BLOB) IS CAST(json_extract(e.value, '$.slot_label') AS BLOB)
          AND typeof(s.start_time) = json_type(e.value, '$.start_time')
          AND s.start_time IS json_extract(e.value, '$.start_time')
          AND typeof(s.sort_order) = json_type(e.value, '$.sort_order')
          AND s.sort_order IS json_extract(e.value, '$.sort_order')
          AND typeof(s.video_id) = json_type(e.value, '$.video_id')
          AND CAST(s.video_id AS BLOB) IS CAST(json_extract(e.value, '$.video_id') AS BLOB)
      ) = ${rows.length}
      AND NOT EXISTS (
        SELECT 1 FROM json_each(${groupKeys}) AS g
        CROSS JOIN slots AS s ON s.reservation_group_id = g.value
        WHERE s.event_id = ${eventId}
          AND NOT EXISTS (SELECT 1 FROM expected AS e WHERE s.id = e.id)
      )
    THEN 1 ELSE json_extract('invalid-slot-single-release-snapshot', '$') END
  `;

  const mutationStatement = sql`
    UPDATE slots SET
      status = 'available', reserved_by_user_id = NULL,
      x_user_id = NULL, reserved_x_id_snapshot = NULL,
      display_name = NULL, reservation_group_id = NULL,
      video_id = NULL, updated_at = ${updatedAt}, version = version + 1
    WHERE id IN (
      SELECT s.id FROM json_each(${expected}) AS j
      CROSS JOIN slots AS s ON json_extract(j.value, '$.id') = s.id
      WHERE s.event_id = ${eventId} AND s.status = 'reserved'
        AND typeof(s.id) = json_type(j.value, '$.id')
        AND CAST(s.id AS BLOB) IS CAST(json_extract(j.value, '$.id') AS BLOB)
        AND typeof(s.version) = json_type(j.value, '$.version')
        AND s.version IS json_extract(j.value, '$.version')
        AND typeof(s.updated_at) = json_type(j.value, '$.updated_at')
        AND s.updated_at IS json_extract(j.value, '$.updated_at')
        AND typeof(s.reservation_group_id) = json_type(j.value, '$.reservation_group_id')
        AND CAST(s.reservation_group_id AS BLOB) IS CAST(json_extract(j.value, '$.reservation_group_id') AS BLOB)
        AND typeof(s.reserved_by_user_id) = json_type(j.value, '$.reserved_by_user_id')
        AND CAST(s.reserved_by_user_id AS BLOB) IS CAST(json_extract(j.value, '$.reserved_by_user_id') AS BLOB)
        AND typeof(s.x_user_id) = json_type(j.value, '$.x_user_id')
        AND CAST(s.x_user_id AS BLOB) IS CAST(json_extract(j.value, '$.x_user_id') AS BLOB)
        AND typeof(s.reserved_x_id_snapshot) = json_type(j.value, '$.reserved_x_id_snapshot')
        AND CAST(s.reserved_x_id_snapshot AS BLOB) IS CAST(json_extract(j.value, '$.reserved_x_id_snapshot') AS BLOB)
    )
  `;

  return {
    preMutationAssertions: [precondition],
    mutationStatement,
    expectedMutationChanges: rows.length,
  };
}
