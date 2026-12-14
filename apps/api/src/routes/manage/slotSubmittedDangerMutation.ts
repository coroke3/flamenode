/**
 * MIG-0656 U03c: SA-056/057 submitted group atomic SQL candidates.
 * UNMOUNTED / offline-only. Execute ONLY inside one mutateWithAudit D1 batch,
 * with full slot + video strict long audits, notification Outbox and rebuild
 * intents. CURRENT source: src/lib/actions/slot-admin-danger.ts.
 *
 * The preconditions recheck exact RAW group membership, every 14-field slot
 * snapshot, the video updated_at/scheduling_type and the COMPLETE set of
 * submitted references before any DML. No route, remote D1 or Queue writes.
 */
import { sql, type SQL } from "@flamenode/server-core/sql";
import { MAX_SLOTS_PER_VIDEO } from "@flamenode/domain/slots/limits";
import type { SubmittedDangerKind, SubmittedDangerSelection } from "./slotSubmittedDangerSelection.ts";
import { isCompleteSlotAuditRow } from "./slotWriteScopedRead.ts";
import {
  SUBMITTED_VIDEO_AUDIT_COLUMNS,
  parseSubmittedVideoAuditBefore,
} from "./slotSubmittedVideoAudit.ts";

export type SubmittedDangerAtomicPlan = {
  preMutationAssertions: SQL[];
  mutationStatements: SQL[];
  expectedMutationChanges: number[];
  affectedSlotIds: string[];
  /** A candidate mutation, NOT a complete video long-audit before image. */
  updatesVideoScheduling: boolean;
};

const FIELDS = [
  "id","event_id","reserved_by_user_id","x_user_id",
  "reserved_x_id_snapshot","display_name","slot_label","start_time",
  "sort_order","reservation_group_id","video_id","status",
  "updated_at","version",
] as const;

const VIDEO_INTEGER_COLUMNS = new Set<string>([
  "scheduled_time", "app_like_count", "score_updated_at", "created_at", "updated_at",
]);

export function buildSubmittedDangerAtomicPlan(input: {
  kind: SubmittedDangerKind;
  eventId: string;
  selection: SubmittedDangerSelection;
  updatedAt: number;
}): SubmittedDangerAtomicPlan {
  const { kind, eventId, selection, updatedAt } = input;
  if ((kind !== "force-release" && kind !== "keep-reservation") ||
      typeof eventId !== "string" || !eventId.trim() ||
      eventId !== eventId.trim() ||
      !Number.isSafeInteger(updatedAt) || updatedAt < 0 ||
      !selection?.ok || !Array.isArray(selection.rows) ||
      selection.rows.length < 1 || selection.rows.length > MAX_SLOTS_PER_VIDEO) {
    throw Error("slot_submitted_danger_invalid_selection");
  }
  const { rows } = selection;
  const anchor = rows[0];
  const activeRawGroup = anchor.reservation_group_id?.trim()
    ? anchor.reservation_group_id : null;
  if (selection.groupId !== (activeRawGroup?.trim() || null) ||
      (!activeRawGroup && rows.length !== 1)) {
    throw Error("slot_submitted_danger_invalid_group");
  }
  const ids = new Set<string>();
  for (const row of rows) {
    if (!isCompleteSlotAuditRow(row) || !row.id.trim() ||
        row.id !== row.id.trim() || ids.has(row.id) ||
        row.event_id !== eventId || row.status !== "submitted" ||
        row.version >= Number.MAX_SAFE_INTEGER ||
        row.reservation_group_id !== anchor.reservation_group_id ||
        row.reserved_by_user_id !== anchor.reserved_by_user_id ||
        row.x_user_id !== anchor.x_user_id ||
        row.reserved_x_id_snapshot !== anchor.reserved_x_id_snapshot ||
        row.display_name !== anchor.display_name ||
        row.video_id !== anchor.video_id) {
      throw Error("slot_submitted_danger_invalid_row");
    }
    ids.add(row.id);
  }
  if (kind === "keep-reservation" &&
      !anchor.reserved_by_user_id?.trim()) {
    throw Error("slot_submitted_danger_invalid_subject");
  }

  const videoId = anchor.video_id?.trim() || null;
  if (selection.videoId !== videoId ||
      !Array.isArray(selection.submittedVideoRefIds)) {
    throw Error("slot_submitted_danger_invalid_video_snapshot");
  }
  const refIds = selection.submittedVideoRefIds;
  const uniqueRefIds = new Set(refIds);
  const hasVideo = videoId !== null;
  if ((hasVideo && (!selection.videoBefore ||
        selection.videoBefore.id !== videoId ||
        !Number.isSafeInteger(selection.videoBefore.updated_at) ||
        (selection.videoBefore.scheduling_type !== null &&
          typeof selection.videoBefore.scheduling_type !== "string") ||
        refIds.length < 1 || refIds.length > MAX_SLOTS_PER_VIDEO ||
        refIds.some(id => typeof id !== "string" || !id.trim()) ||
        uniqueRefIds.size !== refIds.length ||
        rows.some(row => !uniqueRefIds.has(row.id)))) ||
      (!hasVideo && (kind === "keep-reservation" ||
        selection.videoBefore !== null || refIds.length !== 0))) {
    throw Error("slot_submitted_danger_invalid_video_snapshot");
  }
  const willDetach = hasVideo &&
    selection.videoBefore!.scheduling_type === "slotted" &&
    refIds.every(id => ids.has(id));
  if (willDetach !== selection.shouldDetachVideoSchedulingAtRead) {
    throw Error("slot_submitted_danger_inconsistent_detach");
  }
  const expected = JSON.stringify(rows.map(row =>
    Object.fromEntries(FIELDS.map(key => [key, row[key]]))));
  const groupKeys = JSON.stringify(activeRawGroup ? [activeRawGroup] : []);
  // Validate the bounded selected IDs by primary key, then reject the first
  // unselected member of the exact raw group in this event (any status).
  // All selected images include event_id, so the count also fences event scope.
  // Keep this assertion inside the same audited batch; NULL-id phantoms fail.
  const membership = sql`
    WITH expected AS (
      SELECT
        json_extract(j.value,'$.id') AS id,
        j.value AS value
      FROM json_each(${expected}) AS j
    )
    SELECT CASE WHEN
      (SELECT COUNT(*) FROM expected AS e
        CROSS JOIN slots AS s ON s.id = e.id
        WHERE typeof(s.id) = json_type(e.value,'$.id')
          AND CAST(s.id AS BLOB) IS CAST(json_extract(e.value,'$.id') AS BLOB)
          AND typeof(s.event_id) = json_type(e.value,'$.event_id')
          AND CAST(s.event_id AS BLOB) IS CAST(json_extract(e.value,'$.event_id') AS BLOB)
          AND typeof(s.status) = json_type(e.value,'$.status')
          AND CAST(s.status AS BLOB) IS CAST(json_extract(e.value,'$.status') AS BLOB)
          AND typeof(s.version) = json_type(e.value,'$.version')
          AND s.version IS json_extract(e.value,'$.version')
          AND typeof(s.updated_at) = json_type(e.value,'$.updated_at')
          AND s.updated_at IS json_extract(e.value,'$.updated_at')
          AND typeof(s.reservation_group_id) = json_type(e.value,'$.reservation_group_id')
          AND CAST(s.reservation_group_id AS BLOB) IS CAST(json_extract(e.value,'$.reservation_group_id') AS BLOB)
          AND typeof(s.reserved_by_user_id) = json_type(e.value,'$.reserved_by_user_id')
          AND CAST(s.reserved_by_user_id AS BLOB) IS CAST(json_extract(e.value,'$.reserved_by_user_id') AS BLOB)
          AND typeof(s.x_user_id) = json_type(e.value,'$.x_user_id')
          AND CAST(s.x_user_id AS BLOB) IS CAST(json_extract(e.value,'$.x_user_id') AS BLOB)
          AND typeof(s.reserved_x_id_snapshot) = json_type(e.value,'$.reserved_x_id_snapshot')
          AND CAST(s.reserved_x_id_snapshot AS BLOB) IS CAST(json_extract(e.value,'$.reserved_x_id_snapshot') AS BLOB)
          AND typeof(s.display_name) = json_type(e.value,'$.display_name')
          AND CAST(s.display_name AS BLOB) IS CAST(json_extract(e.value,'$.display_name') AS BLOB)
          AND typeof(s.slot_label) = json_type(e.value,'$.slot_label')
          AND CAST(s.slot_label AS BLOB) IS CAST(json_extract(e.value,'$.slot_label') AS BLOB)
          AND typeof(s.start_time) = json_type(e.value,'$.start_time')
          AND s.start_time IS json_extract(e.value,'$.start_time')
          AND typeof(s.sort_order) = json_type(e.value,'$.sort_order')
          AND s.sort_order IS json_extract(e.value,'$.sort_order')
          AND typeof(s.video_id) = json_type(e.value,'$.video_id')
          AND CAST(s.video_id AS BLOB) IS CAST(json_extract(e.value,'$.video_id') AS BLOB)
      ) = ${rows.length}
      AND NOT EXISTS (
        SELECT 1 FROM json_each(${groupKeys}) AS g
        CROSS JOIN slots AS s ON s.reservation_group_id = g.value
        WHERE s.event_id = ${eventId}
          AND NOT EXISTS (SELECT 1 FROM expected AS e WHERE s.id = e.id)
      )
    THEN 1 ELSE json_extract('invalid-submitted-group-snapshot','$') END
  `;
  const preMutationAssertions: SQL[] = [membership];
  if (videoId) {
    const before = selection.videoBefore!;
    const expectedRefs = JSON.stringify(refIds);
    // The video long-audit before-image must be rechecked field by field.
    // A legacy producer can alter a descriptive field without incrementing
    // updated_at. A stale 30-column image would otherwise poison strict audit.
    const complete = selection.videoAuditBefore;
    if (complete && (!parseSubmittedVideoAuditBefore(complete) ||
        complete.id !== videoId ||
        complete.updated_at !== before.updated_at ||
        complete.scheduling_type !== before.scheduling_type)) {
      throw Error("slot_submitted_danger_invalid_complete_video");
    }
    const completeJson = complete ? JSON.stringify(complete) : null;
    // Column identifiers and json_extract paths are derived solely from the
    // hard-coded canonical 30-field list, never from caller input.
    // Bind the complete before-image once, not once per audit column.
    // The same statement-local receipt supplies all thirty comparisons.
    // Preserve the existing IS/JSON1 semantics and exact reference fence.
    const completeCas = completeJson ? sql`
      AND (SELECT COUNT(*) FROM videos AS v
        CROSS JOIN (SELECT ${completeJson} AS before_json) AS receipt
        WHERE v.id = ${videoId}
        AND ${sql.join(
          SUBMITTED_VIDEO_AUDIT_COLUMNS.map(name => {
            const col = sql.raw('v."' + name + '"');
            const path = sql.raw("'$." + name + "'");
            if (name === "score") {
              // videos.score is REAL; JS JSON.stringify(0.0) emits 0 (json_type='integer').
              return sql`
                typeof(${col}) IN ('integer', 'real')
                AND json_type(receipt.before_json, ${path}) IN ('integer', 'real')
                AND ${col} IS json_extract(receipt.before_json, ${path})
              `;
            }
            if (VIDEO_INTEGER_COLUMNS.has(name)) {
              return sql`
                typeof(${col}) = json_type(receipt.before_json, ${path})
                AND ${col} IS json_extract(receipt.before_json, ${path})
              `;
            }
            return sql`
              typeof(${col}) = json_type(receipt.before_json, ${path})
              AND CAST(${col} AS BLOB) IS CAST(json_extract(receipt.before_json, ${path}) AS BLOB)
            `;
          }),
          sql` AND `,
        )}) = 1
    ` : sql``;
    // Submitted refs can cross event boundaries. For n distinct expected
    // IDs (1..20), n+1 matching rows already disprove exact cardinality.
    // Bound the count to that sentinel; then seek every expected PK to
    // prove membership. NULL-ID and foreign-event phantoms still count.
    // This bounds matching rows consumed by COUNT, not all index visits
    // (e.g. many non-submitted rows with the same video_id).
    const refs = sql`
      SELECT CASE WHEN
        (SELECT COUNT(*) FROM videos
          WHERE id = ${videoId} AND updated_at = ${before.updated_at}
            AND scheduling_type IS ${before.scheduling_type}) = 1
        ${completeCas}
        AND (SELECT COUNT(*) FROM (
          SELECT 1 FROM slots
          WHERE video_id = ${videoId} AND status = 'submitted'
          LIMIT ${refIds.length + 1}
        )) = ${refIds.length}
        AND (SELECT COUNT(*) FROM json_each(${expectedRefs}) AS j
          CROSS JOIN slots AS s ON j.value = s.id
          WHERE s.video_id = ${videoId} AND s.status = 'submitted') = ${refIds.length}
      THEN 1 ELSE json_extract('invalid-submitted-video-refs','$') END
    `;
    preMutationAssertions.push(refs);
  }
  const nextStatus = kind === "force-release" ? "available" : "reserved";
  const clearReservation = kind === "force-release";
  // Drive both writes from the bounded selected-ID receipt. Preserve the
  // on-write CAS while letting SQLite seek both the selected and target PKs.
  const selectedSlots = sql`
    SELECT s.id FROM json_each(${expected}) AS j
      CROSS JOIN slots AS s ON json_extract(j.value,'$.id') = s.id
      WHERE s.event_id = ${eventId} AND s.status = 'submitted'
        AND typeof(s.id) = json_type(j.value,'$.id')
        AND CAST(s.id AS BLOB) IS CAST(json_extract(j.value,'$.id') AS BLOB)
        AND typeof(s.version) = json_type(j.value,'$.version')
        AND s.version IS json_extract(j.value,'$.version')
        AND typeof(s.updated_at) = json_type(j.value,'$.updated_at')
        AND s.updated_at IS json_extract(j.value,'$.updated_at')
        AND typeof(s.reservation_group_id) = json_type(j.value,'$.reservation_group_id')
        AND CAST(s.reservation_group_id AS BLOB) IS CAST(json_extract(j.value,'$.reservation_group_id') AS BLOB)
        AND typeof(s.reserved_by_user_id) = json_type(j.value,'$.reserved_by_user_id')
        AND CAST(s.reserved_by_user_id AS BLOB) IS CAST(json_extract(j.value,'$.reserved_by_user_id') AS BLOB)
        AND typeof(s.x_user_id) = json_type(j.value,'$.x_user_id')
        AND CAST(s.x_user_id AS BLOB) IS CAST(json_extract(j.value,'$.x_user_id') AS BLOB)
        AND typeof(s.reserved_x_id_snapshot) = json_type(j.value,'$.reserved_x_id_snapshot')
        AND CAST(s.reserved_x_id_snapshot AS BLOB) IS CAST(json_extract(j.value,'$.reserved_x_id_snapshot') AS BLOB)
        AND typeof(s.video_id) = json_type(j.value,'$.video_id')
        AND CAST(s.video_id AS BLOB) IS CAST(json_extract(j.value,'$.video_id') AS BLOB)
  `;
  const update = clearReservation ? sql`
    UPDATE slots SET status = ${nextStatus},
      reserved_by_user_id = NULL, x_user_id = NULL,
      reserved_x_id_snapshot = NULL, display_name = NULL,
      reservation_group_id = NULL, video_id = NULL,
      updated_at = ${updatedAt}, version = version + 1
    WHERE id IN (${selectedSlots})
  ` : sql`
    UPDATE slots SET status = ${nextStatus}, video_id = NULL,
      updated_at = ${updatedAt}, version = version + 1
    WHERE id IN (${selectedSlots})
  `;
  const mutationStatements: SQL[] = [update];
  const expectedMutationChanges = [rows.length];
  if (willDetach) {
    // Executed AFTER slot UPDATE in the same transaction. The NOT EXISTS
    // guard is the final on-write safeguard against hidden submitted refs.
    const before = selection.videoBefore!;
    mutationStatements.push(sql`
      UPDATE videos SET scheduling_type = 'manual', updated_at = ${updatedAt}
      WHERE id = ${videoId} AND updated_at = ${before.updated_at}
        AND scheduling_type = 'slotted'
        AND NOT EXISTS (SELECT 1 FROM slots
          WHERE video_id = ${videoId} AND status = 'submitted')
    `);
    expectedMutationChanges.push(1);
  }
  return {
    preMutationAssertions, mutationStatements, expectedMutationChanges,
    affectedSlotIds: rows.map(row => row.id),
    updatesVideoScheduling: willDetach,
  };
}
