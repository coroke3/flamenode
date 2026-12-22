import test from "node:test";
import assert from "node:assert/strict";
import { buildSlotAtomicAuditPlan } from "../src/slots/atomicAuditPlan.ts";
import { assertBoundedSlotGroupIntegrity } from "../src/slots/boundedGroup.ts";
import { slotPartGapSec } from "../src/slots/partGap.ts";

test("buildSlotAtomicAuditPlan rejects sparse rows, empty IDs, and pins id in auditDeltas.after", () => {
  const sparse = new Array(1);
  assert.throws(
    () => buildSlotAtomicAuditPlan([{ rows: sparse, patch: { status: "reserved" } }], 1700000000),
    /slot_mutation_invalid_row/,
  );

  assert.throws(
    () =>
      buildSlotAtomicAuditPlan(
        [{ rows: [{ id: "", version: 1, updated_at: 100 }], patch: { status: "reserved" } }],
        1700000000,
      ),
    /slot_mutation_invalid_row/,
  );

  const row = { id: "slot-1", version: 2, updated_at: 100, status: "available" };
  const rows = [row];
  const plan = buildSlotAtomicAuditPlan(
    [{ rows, patch: { id: "evil-id", status: "reserved" } }],
    1700000000,
  );
  // Mutating caller row after planning does not alter snapshot
  row.version = 999;
  assert.equal(plan.auditDeltas[0].targetId, "slot-1");
  assert.equal(plan.auditDeltas[0].after.id, "slot-1");
  assert.equal(plan.auditDeltas[0].before.version, 2);
  assert.equal(plan.auditDeltas[0].after.version, 3);
});

test("assertBoundedSlotGroupIntegrity rejects invalid maxRows, sparse arrays, and duplicate IDs", () => {
  const anchor = {
    id: "slot-1",
    event_id: "ev-1",
    reserved_by_user_id: "u-1",
    reserved_x_id_snapshot: "alice",
  };
  assert.throws(() => assertBoundedSlotGroupIntegrity([anchor], anchor, 0));
  assert.throws(() => assertBoundedSlotGroupIntegrity([anchor], anchor, Number.NaN));

  const sparse = [anchor];
  sparse.length = 2;
  assert.throws(() => assertBoundedSlotGroupIntegrity(sparse, anchor, 5));

  assert.throws(() => assertBoundedSlotGroupIntegrity([anchor, { ...anchor }], anchor, 5));
  assert.doesNotThrow(() => assertBoundedSlotGroupIntegrity([anchor], anchor, 5));
});

test("slotPartGapSec handles null event and extreme finite overflow safely", () => {
  assert.equal(slotPartGapSec(null), 900);
  assert.equal(slotPartGapSec({ slot_part_gap_minutes: Number.MAX_VALUE }), 900);
  assert.equal(slotPartGapSec({ slot_part_gap_minutes: 30 }), 1800);
});
