import assert from "node:assert/strict";
import test from "node:test";
import { changedCostGuardKeys } from "../.test-dist/apps/ops/src/routes/admin/AdminCostGuard.js";

test("changedCostGuardKeys returns empty array on oversized (>256 KiB) JSON diff", () => {
  const oversized = JSON.stringify({ mode: "normal", pad: "x".repeat(260 * 1024) });
  assert.deepEqual(changedCostGuardKeys(oversized, '{"mode":"economy"}'), []);
  assert.deepEqual(changedCostGuardKeys('{"mode":"normal"}', '{"mode":"economy"}'), ["mode"]);
});
