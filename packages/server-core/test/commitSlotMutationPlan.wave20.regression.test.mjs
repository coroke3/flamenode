import assert from "node:assert/strict";
import test from "node:test";
import { commitSlotMutationPlanCore } from "../src/slots/commitSlotMutationPlan.ts";

test("rejects inherited Object.prototype key in honoReadPath", async () => {
  await assert.rejects(
    commitSlotMutationPlanCore({
      db: {},
      mutations: [],
      eventId: "evt_1",
      actorUserId: "user_1",
      reason: Object.prototype.toString,
      honoReadPath: "toString",
      loadWakeHost: async () => null,
    }),
    /slot_mutation_unexpected_operation_pre_read/,
  );
});

test("rejects non-string array coercion in honoReadPath", async () => {
  await assert.rejects(
    commitSlotMutationPlanCore({
      db: {},
      mutations: [],
      eventId: "evt_1",
      actorUserId: "user_1",
      reason: "slot_user_reserve",
      honoReadPath: ["pending-x-recount"],
      loadWakeHost: async () => null,
    }),
    /slot_mutation_unexpected_operation_pre_read/,
  );
});
