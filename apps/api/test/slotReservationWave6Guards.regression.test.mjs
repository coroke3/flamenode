import test from "node:test";
import assert from "node:assert/strict";
import {
  SlotReserveBodySchema,
  SlotMergeBodySchema,
  isSlotOperatorOverrideRequested,
} from "@flamenode/contracts";

test("SlotReserveBodySchema tightens consecutive_count string parsing and SlotMergeBodySchema bounds gap_slot_id", () => {
  assert.equal(SlotReserveBodySchema.safeParse({ display_name: "Alice", consecutive_count: "2" }).success, true);
  assert.equal(SlotReserveBodySchema.safeParse({ display_name: "Alice", consecutive_count: " 3 " }).success, true);
  assert.equal(SlotReserveBodySchema.safeParse({ display_name: "Alice", consecutive_count: 4 }).success, true);

  for (const bad of ["", "0", "02", "1.5", "1e1", "0x2", "Infinity"]) {
    assert.equal(
      SlotReserveBodySchema.safeParse({ display_name: "Alice", consecutive_count: bad }).success,
      false,
      `expected ${bad} to fail`,
    );
  }

  assert.equal(
    SlotMergeBodySchema.safeParse({ gap_slot_id: "s".repeat(128), display_name: "Alice" }).success,
    true,
  );
  assert.equal(
    SlotMergeBodySchema.safeParse({ gap_slot_id: "s".repeat(129), display_name: "Alice" }).success,
    false,
  );
});

test("isSlotOperatorOverrideRequested only accepts booleans and allowed string tokens", () => {
  assert.equal(isSlotOperatorOverrideRequested(true), true);
  assert.equal(isSlotOperatorOverrideRequested(false), false);
  assert.equal(isSlotOperatorOverrideRequested("1"), true);
  assert.equal(isSlotOperatorOverrideRequested(" TRUE "), true);
  assert.equal(isSlotOperatorOverrideRequested("on"), true);
  assert.equal(isSlotOperatorOverrideRequested("0"), false);
  assert.equal(isSlotOperatorOverrideRequested(undefined), false);
  assert.equal(isSlotOperatorOverrideRequested({ toString: () => "true" }), false);
  assert.equal(isSlotOperatorOverrideRequested(["true"]), false);
  assert.equal(isSlotOperatorOverrideRequested(1), false);
});
