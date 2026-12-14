import assert from "node:assert/strict";
import { test } from "node:test";
import { computeStaticRebuildFlags as computeStaticRebuildFlagsCurrent } from "./computeRevalidateTargets.ts";
import { computeStaticRebuildFlags as computeStaticRebuildFlagsCore } from "@flamenode/server-core/video/staticRebuildFlags";

const requiredKeys = [
  "canEditIdentity",
  "allowSubmitterChange",
  "displayNameChanged",
  "iconChanged",
  "canEditPrimaryEvent",
  "hasEventIdsField",
];
const optionalKeys = [
  "titleChanged",
  "youtubeChanged",
  "partChanged",
  "memberAggregationChanged",
];

function argsForMask(keys, mask) {
  return Object.fromEntries(keys.map((key, bit) => [key, (mask & (1 << bit)) !== 0]));
}

test("MIG-0651 U03a: server-core static rebuild flags match CURRENT across all boolean combinations", () => {
  const requiredMask = (1 << requiredKeys.length) - 1;
  const optionalMask = (1 << optionalKeys.length) - 1;
  for (let mask = 0; mask < (1 << (requiredKeys.length + optionalKeys.length)); mask += 1) {
    const args = {
      ...argsForMask(requiredKeys, mask & requiredMask),
      ...argsForMask(optionalKeys, (mask >> requiredKeys.length) & optionalMask),
    };
    assert.deepEqual(
      computeStaticRebuildFlagsCore(args),
      computeStaticRebuildFlagsCurrent(args),
      "boolean input mask " + mask,
    );
  }
});

test("MIG-0651 U03a: mixed omitted and explicit optional flags preserve CURRENT defaults", () => {
  // Keep the fully specified boolean schedules in the preceding test.
  // For the remaining schedules, distinguish omission from explicit false.
  const states = [undefined, false, true];
  for (let mask = 0; mask < (1 << requiredKeys.length); mask += 1) {
    for (let schedule = 0; schedule < 3 ** optionalKeys.length; schedule += 1) {
      let rest = schedule;
      const optional = {};
      for (const key of optionalKeys) {
        const state = states[rest % states.length];
        rest = Math.floor(rest / states.length);
        if (state !== undefined) optional[key] = state;
      }
      if (Object.keys(optional).length === optionalKeys.length) continue;
      const args = Object.freeze({ ...argsForMask(requiredKeys, mask), ...optional });

      // Fixed contract: member-only changes invalidate creator aggregation,
      // not event/card projections. Denied identity/event edits do not set
      // their corresponding rebuild flags; title/YouTube/part do.
      const identity = Boolean(args.canEditIdentity &&
        [args.allowSubmitterChange, args.displayNameChanged, args.iconChanged].includes(true));
      const membership = args.canEditPrimaryEvent && args.hasEventIdsField;
      const projection = [identity, membership, args.titleChanged,
        args.youtubeChanged, args.partChanged].includes(true);
      const expected = {
        identityChanged: identity,
        eventMembershipChanged: membership,
        eventProjectionChanged: projection,
        creatorAggregationChanged: args.memberAggregationChanged === true,
        randomPoolCardChanged: projection,
      };
      const label = "required mask " + mask + ", optional schedule " + schedule;
      assert.deepEqual(computeStaticRebuildFlagsCurrent(args), expected, "CURRENT " + label);
      assert.deepEqual(computeStaticRebuildFlagsCore(args), expected, "TARGET " + label);
    }
  }
});
