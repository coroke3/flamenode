/**
 * MIG-0656 U02b-3: bounded CURRENT SA-062..064 D1 mutation statements.
 * Returned SQL must ONLY be run by an authenticated Hono handler inside
 * mutateWithAudit({mutationStatements, expectedMutationChanges, audits}).
 * For grouped reserved release, also run buildSlotReservedReleasePrecondition()
 * as a SAME-BATCH preMutationAssertion to prevent phantom group members.
 * Nothing in this module grants permission, writes remotely, or mounts a route.
 */
import { sql, type SQL } from "@flamenode/server-core/sql";
import { MAX_ATOMIC_SLOT_WRITE_ROWS } from "./slotWriteSelection.ts";
import { buildSlotReservedReleasePrecondition } from "./slotWriteAssertions.ts";
import { isCompleteSlotAuditRow, type SlotLabelWriteRow } from "./slotWriteScopedRead.ts";

/** The CAS must prove the complete fourteen-column strict-audit image. */
export type SlotBatchCasRow = SlotLabelWriteRow;

export type SlotBatchMutationInput = {
  kind: "delete-available" | "release-reserved" | "update-labels";
  eventId: string;
  rows: readonly SlotBatchCasRow[];
  updatedAt?: number;
  label?: string;
};

/**
 * One bounded D1 mutation statement with a single JSON1 CAS snapshot bind.
 * expectedMutationChanges MUST equal input.rows.length in the caller's
 * mutateWithAudit batch or the entire batch must roll back.
 */
export function buildSlotBatchCasMutation(input: SlotBatchMutationInput): SQL {
  const eventId = input.eventId.trim();
  const ids = new Set<string>();
  if (!eventId || input.rows.length < 1 ||
      input.rows.length > MAX_ATOMIC_SLOT_WRITE_ROWS ||
      !["delete-available", "release-reserved", "update-labels"].includes(input.kind)) {
    throw new Error("slot_batch_mutation_invalid_input");
  }
  for (const row of input.rows) {
    if (!isCompleteSlotAuditRow(row) || !row.id.trim() ||
        row.id !== row.id.trim() || ids.has(row.id) ||
        row.event_id !== eventId ||
        // Deletes have no successor; updates must keep the next version
        // within the same safe-integer contract as the read-time receipt.
        (input.kind !== "delete-available" && row.version >= Number.MAX_SAFE_INTEGER)) {
      throw new Error("slot_batch_mutation_invalid_snapshot");
    }
    ids.add(row.id);
  }
  const kind = input.kind;
  if (kind !== "delete-available" && !Number.isSafeInteger(input.updatedAt)) {
    throw new Error("slot_batch_mutation_invalid_timestamp");
  }
  const label = input.label?.trim();
  // A caller bypassing the FormData-compatible wire contract must not
  // bind ill-formed text and audit a different Unicode value.
  if (kind === "update-labels" && (!label || label.length > 200 ||
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(label))) {
    throw new Error("slot_batch_mutation_invalid_label");
  }
  const snapshot = JSON.stringify(input.rows.map((row) => ({
    id: row.id,
    event_id: row.event_id,
    reserved_by_user_id: row.reserved_by_user_id,
    x_user_id: row.x_user_id,
    reserved_x_id_snapshot: row.reserved_x_id_snapshot,
    display_name: row.display_name,
    slot_label: row.slot_label,
    start_time: row.start_time,
    sort_order: row.sort_order,
    reservation_group_id: row.reservation_group_id,
    video_id: row.video_id,
    status: row.status,
    updated_at: row.updated_at,
    version: row.version,
  })));

  // Bound the outer UPDATE/DELETE to the already validated 1..3 primary keys.
  // A correlated JSON1 EXISTS alone lets SQLite walk every row of the event.
  // Keep the exact event/status and all fourteen typed before-image predicates.
  const idPredicate = sql`slots.id IN (${sql.join([...ids].map(id => sql`${id}`), sql`, `)})`;

  // Keep the ID lookup and one bound JSON1 receipt. Check each audit column
  // in the DML itself, including storage class and nullable byte-exact TEXT.
  // Even if a legacy writer fails to bump a revision, an old before-image
  // must not authorize a changed row. Any short change count rolls back the
  // entire caller batch, including audits, notifications and Queue intents.
  const predicate = sql`
    EXISTS (
      SELECT 1 FROM json_each(${snapshot}) AS expected
      WHERE json_extract(expected.value, '$.id') = slots.id
        AND typeof(slots.id) = json_type(expected.value, '$.id')
        AND CAST(slots.id AS BLOB) IS CAST(json_extract(expected.value, '$.id') AS BLOB)
        AND typeof(slots.event_id) = json_type(expected.value, '$.event_id')
        AND CAST(slots.event_id AS BLOB) IS CAST(json_extract(expected.value, '$.event_id') AS BLOB)
        AND typeof(slots.reserved_by_user_id) = json_type(expected.value, '$.reserved_by_user_id')
        AND CAST(slots.reserved_by_user_id AS BLOB) IS CAST(json_extract(expected.value, '$.reserved_by_user_id') AS BLOB)
        AND typeof(slots.x_user_id) = json_type(expected.value, '$.x_user_id')
        AND CAST(slots.x_user_id AS BLOB) IS CAST(json_extract(expected.value, '$.x_user_id') AS BLOB)
        AND typeof(slots.reserved_x_id_snapshot) = json_type(expected.value, '$.reserved_x_id_snapshot')
        AND CAST(slots.reserved_x_id_snapshot AS BLOB) IS CAST(json_extract(expected.value, '$.reserved_x_id_snapshot') AS BLOB)
        AND typeof(slots.display_name) = json_type(expected.value, '$.display_name')
        AND CAST(slots.display_name AS BLOB) IS CAST(json_extract(expected.value, '$.display_name') AS BLOB)
        AND typeof(slots.slot_label) = json_type(expected.value, '$.slot_label')
        AND CAST(slots.slot_label AS BLOB) IS CAST(json_extract(expected.value, '$.slot_label') AS BLOB)
        AND typeof(slots.start_time) = json_type(expected.value, '$.start_time')
        AND slots.start_time IS json_extract(expected.value, '$.start_time')
        AND typeof(slots.sort_order) = json_type(expected.value, '$.sort_order')
        AND slots.sort_order IS json_extract(expected.value, '$.sort_order')
        AND typeof(slots.reservation_group_id) = json_type(expected.value, '$.reservation_group_id')
        AND CAST(slots.reservation_group_id AS BLOB) IS CAST(json_extract(expected.value, '$.reservation_group_id') AS BLOB)
        AND typeof(slots.video_id) = json_type(expected.value, '$.video_id')
        AND CAST(slots.video_id AS BLOB) IS CAST(json_extract(expected.value, '$.video_id') AS BLOB)
        AND typeof(slots.status) = json_type(expected.value, '$.status')
        AND CAST(slots.status AS BLOB) IS CAST(json_extract(expected.value, '$.status') AS BLOB)
        AND typeof(slots.updated_at) = json_type(expected.value, '$.updated_at')
        AND slots.updated_at IS json_extract(expected.value, '$.updated_at')
        AND typeof(slots.version) = json_type(expected.value, '$.version')
        AND slots.version IS json_extract(expected.value, '$.version')
    )
  `;
  if (kind === "delete-available") {
    return sql`
      DELETE FROM slots
      WHERE event_id = ${eventId} AND status = 'available'
        AND ${idPredicate} AND ${predicate}
    `;
  }
  const now = input.updatedAt!;
  if (kind === "update-labels") {
    return sql`
      UPDATE slots
      SET slot_label = ${label!}, updated_at = ${now},
          version = version + 1
      WHERE event_id = ${eventId} AND ${idPredicate} AND ${predicate}
    `;
  }
  return sql`
    UPDATE slots
    SET status = 'available', reserved_by_user_id = NULL,
        x_user_id = NULL, reserved_x_id_snapshot = NULL,
        display_name = NULL, reservation_group_id = NULL,
        video_id = NULL, updated_at = ${now}, version = version + 1
    WHERE event_id = ${eventId} AND status = 'reserved'
      AND ${idPredicate} AND ${predicate}
  `;
}

/**
 * U02b-3a: atomic batch assembly contract for the future authenticated route.
 * Never call buildSlotBatchCasMutation alone in a handler; this plan binds the
 * mandatory group-membership assertion and exact affected-row expectation.
 * mutateWithAudit MUST still supply strict before/after audits + queue and
 * notification effects. This is offline-only, not an API endpoint.
 */
export type SlotBatchAtomicPlanInput = SlotBatchMutationInput;

export function buildSlotBatchAtomicPlan(input: SlotBatchAtomicPlanInput): {
  mutationStatement: SQL;
  preMutationAssertions: SQL[];
  expectedMutationChanges: number;
} {
  const mutationStatement = buildSlotBatchCasMutation(input);
  return {
    mutationStatement,
    preMutationAssertions: input.kind === "release-reserved"
      ? [buildSlotReservedReleasePrecondition(input.eventId, input.rows)]
      : [],
    expectedMutationChanges: input.rows.length,
  };
}
