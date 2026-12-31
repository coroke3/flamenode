import assert from "node:assert/strict";
import test from "node:test";
import { postAdminOp } from "../.test-dist/apps/ops/src/api/adminStaticBuilds.js";

test("postAdminOp sends redirect:error and fails closed on redirected receipts", async () => {
  let seenRedirect = null;
  const result = await postAdminOp("visibility-repair", {}, async (_url, init) => {
    seenRedirect = init?.redirect;
    return {
      status: 200,
      redirected: true,
      type: "basic",
      async json() { return { visibility_repair: "repaired" }; },
    };
  });
  assert.equal(seenRedirect, "error");
  assert.deepEqual(result, { status: "unavailable" });
});
