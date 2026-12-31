import assert from "node:assert/strict";
import test from "node:test";
import { deleteAdminEventTemplate } from "../.test-dist/apps/ops/src/api/adminEvents.js";

test("deleteAdminEventTemplate sends redirect:error and fails closed on redirected receipts", async () => {
  let seenRedirect = null;
  const result = await deleteAdminEventTemplate("tpl-1", async (_url, init) => {
    seenRedirect = init?.redirect;
    return {
      status: 200,
      redirected: true,
      type: "basic",
      async json() { return { ok: true }; },
    };
  });
  assert.equal(seenRedirect, "error");
  assert.deepEqual(result, { status: "unavailable" });
});
