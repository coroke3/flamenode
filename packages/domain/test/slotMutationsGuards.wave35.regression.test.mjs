import test from "node:test";
import assert from "node:assert/strict";
import { buildSlotReleaseMutationPlan } from "../src/slots/releaseMutations.ts";
import { buildSlotReserveMutationPlan } from "../src/slots/reserveMutations.ts";

test("buildSlotReleaseMutationPlan snapshots sparse arrays and single-reads row id/group", () => {
  let idReads = 0;
  let groupReads = 0;
  const rowA = {
    get id() {
      idReads += 1;
      return idReads === 1 ? "s1" : "tampered";
    },
    get reservation_group_id() {
      groupReads += 1;
      return groupReads === 1 ? "g1" : "other";
    },
  };
  const rowB = { id: "s2", reservation_group_id: "g1" };
  const sparse = [rowA, , rowB];
  const plan = buildSlotReleaseMutationPlan(sparse, "s1", "g2");
  assert.equal(idReads, 1);
  assert.equal(groupReads, 1);
  assert.equal(plan.length, 2);
  assert.deepEqual(plan[0].rows, [rowA]);
  assert.deepEqual(plan[1].rows, [rowB]);
  assert.equal(plan[1].patch.reservation_group_id, null);
});

test("buildSlotReserveMutationPlan omits sparse holes from rows snapshot", () => {
  const sparse = [{ id: "s1" }, , { id: "s2" }];
  const plan = buildSlotReserveMutationPlan({
    rows: sparse,
    actorUserId: "u1",
    identity: { canonicalXUserId: "alice", snapshotXId: "alice" },
    displayName: "Alice",
    groupId: "g1",
  });
  assert.equal(plan.length, 1);
  assert.deepEqual(plan[0].rows, [{ id: "s1" }, { id: "s2" }]);
});
