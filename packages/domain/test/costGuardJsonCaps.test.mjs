import assert from "node:assert/strict";
import test from "node:test";
import { parseWriteFeatureList } from "../src/admin/costGuard.ts";
import { checkExpectedDisabledFeatures } from "../src/admin/costGuardCommands.ts";

test("parseWriteFeatureList fails closed on oversized JSON (>16 KiB)", () => {
  const oversized = JSON.stringify(["a".repeat(20_000)]);
  assert.deepEqual(parseWriteFeatureList(oversized), { ok: false });
  assert.deepEqual(parseWriteFeatureList('["video_submit"]'), { ok: true, features: ["video_submit"] });
});

test("checkExpectedDisabledFeatures rejects oversized expectedDisabledFeatures (>32 KiB)", () => {
  const oversized = JSON.stringify("x".repeat(40_000));
  const res = checkExpectedDisabledFeatures(oversized, null);
  assert.equal(res.ok, false);
});
