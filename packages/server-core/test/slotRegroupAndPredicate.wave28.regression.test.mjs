import test from "node:test";
import assert from "node:assert/strict";
import { buildRegroupMutations } from "../../domain/src/slots/regroupMutations.ts";
import { versionedSlotWhere } from "../src/slots/versionedPredicate.ts";

test("MIG-0657 Wave 28: buildRegroupMutations reads identity.targetXId/adoptNullRows once and skips sparse holes", () => {
  let targetReads = 0;
  let adoptReads = 0;
  const identity = {
    get adoptNullRows() {
      adoptReads += 1;
      return true;
    },
    get targetXId() {
      targetReads += 1;
      return targetReads === 1 ? "alice" : "mallory";
    },
  };
  Object.defineProperty(Array.prototype, 0, {
    value: { id: "polluted", x_user_id: null },
    writable: true,
    configurable: true,
  });
  try {
    const rows = new Array(2);
    rows[1] = { id: "s1", x_user_id: null };
    const plan = buildRegroupMutations(rows, { part: "A" }, identity);
    assert.equal(adoptReads, 1);
    assert.equal(targetReads, 1);
    assert.equal(plan.length, 1);
    assert.deepEqual(plan[0].rows, [{ id: "s1", x_user_id: null }]);
    assert.deepEqual(plan[0].patch, { part: "A", x_user_id: "alice" });
  } finally {
    delete Array.prototype[0];
  }
});

test("MIG-0657 Wave 28: versionedSlotWhere rejects sparse arrays and null rows", () => {
  const sparse = new Array(1);
  assert.throws(() => versionedSlotWhere("ev1", sparse, "reserved"), /versioned_slot_where_invalid/);
  assert.throws(() => versionedSlotWhere("ev1", [null], "reserved"), /versioned_slot_where_invalid/);
});
