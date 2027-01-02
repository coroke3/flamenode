import assert from "node:assert/strict";
import test from "node:test";
import { createXidLinkRequestsApi } from "../.test-dist/apps/ops/src/api/xidLinkRequests.js";

test("xidLinkRequests approve/reject does not leak inherited Object.prototype.message on 404/409/503", async () => {
  const original = Object.getOwnPropertyDescriptor(Object.prototype, "message");
  Object.defineProperty(Object.prototype, "message", {
    value: 12345,
    configurable: true,
    writable: true,
  });
  try {
    for (const status of [404, 409, 503]) {
      const api = createXidLinkRequestsApi(
        async () =>
          new Response(JSON.stringify({ ok: false }), {
            status,
            headers: { "content-type": "application/json" },
          }),
        true,
      );
      const outcome = await api.approve("req-1");
      assert.deepEqual(outcome, {
        status: status === 503 ? "unverified" : "stale",
        message: undefined,
      });
    }
  } finally {
    if (original) Object.defineProperty(Object.prototype, "message", original);
    else delete Object.prototype.message;
  }
});
