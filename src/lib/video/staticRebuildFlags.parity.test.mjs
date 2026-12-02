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

test("MIG-0651 U03a: omitted optional flags preserve CURRENT defaults", () => {
  for (let mask = 0; mask < (1 << requiredKeys.length); mask += 1) {
    const args = argsForMask(requiredKeys, mask);
    assert.deepEqual(
      computeStaticRebuildFlagsCore(args),
      computeStaticRebuildFlagsCurrent(args),
      "required-only input mask " + mask,
    );
  }
});
