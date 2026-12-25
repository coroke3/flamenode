import assert from "node:assert/strict";
import test from "node:test";
import { createXIdMergesApi } from "../.test-dist/apps/ops/src/api/xidMerges.js";

function delayedJsonResponse(payload, delayMs = 25) {
  return {
    status: 200,
    ok: true,
    redirected: false,
    type: "basic",
    headers: new Headers({ "content-type": "application/json" }),
    async json() {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return payload;
    },
  };
}

test("MIG-0732 Wave 13: mutation body deadline exceeding 32-bit signed max falls back without TimeoutOverflowWarning or 1ms abort", async () => {
  const warnings = [];
  const onWarning = (warning) => warnings.push(warning.name);
  process.on("warning", onWarning);
  try {
    for (const overflowDeadline of [2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      const api = createXIdMergesApi(
        async () => delayedJsonResponse({ ok: true, id: "req-1", message: "ok" }, 25),
        true,
        overflowDeadline,
      );
      const outcomes = await Promise.all([
        api.createRequest("old_id", "new_id"),
        api.approveRequest("req-1"),
        api.rejectRequest("req-1"),
        api.executeRequest("req-1", "EXECUTE"),
        api.approveRevert("req-1", "REVERT"),
        api.rejectRevert("req-1"),
      ]);
      for (const outcome of outcomes) {
        assert.equal(outcome.status, "ok", `deadline=${overflowDeadline} should not prematurely abort`);
      }
    }
  } finally {
    process.off("warning", onWarning);
  }
  assert.equal(warnings.includes("TimeoutOverflowWarning"), false);
});
