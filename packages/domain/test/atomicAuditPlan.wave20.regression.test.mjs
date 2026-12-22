import assert from "node:assert/strict";
import test from "node:test";
import { buildSlotAtomicAuditPlan } from "../src/slots/atomicAuditPlan.ts";

test("snapshots validated rows and patch once so flipping getters cannot diverge updates and auditDeltas", () => {
  let versionReads = 0;
  const row = { id: "slot_1", updated_at: 100 };
  Object.defineProperty(row, "version", {
    enumerable: true,
    get() {
      versionReads += 1;
      return versionReads === 1 ? 3 : 999;
    },
  });
  let patchReads = 0;
  const patch = {};
  Object.defineProperty(patch, "display_name", {
    enumerable: true,
    get() {
      patchReads += 1;
      return patchReads === 1 ? "Alice" : "Mallory";
    },
  });
  const plan = buildSlotAtomicAuditPlan([{ rows: [row], patch }], 500);
  assert.equal(versionReads, 1);
  assert.equal(patchReads, 1);
  assert.equal(plan.updates[0].rows[0].version, 3);
  assert.equal(plan.updates[0].patch.display_name, "Alice");
  assert.equal(plan.auditDeltas[0].before.version, 3);
  assert.equal(plan.auditDeltas[0].after.version, 4);
  assert.equal(plan.auditDeltas[0].after.display_name, "Alice");
});
