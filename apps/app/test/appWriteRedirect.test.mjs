import assert from "node:assert/strict";
import test from "node:test";
import { send } from "../.test-dist/apps/app/src/api/write.js";

test("app send() sets redirect:error and fails closed on redirected receipts", async () => {
  let seenRedirect = null;
  const result = await send(async (_url, init) => {
    seenRedirect = init?.redirect;
    return {
      status: 200,
      ok: true,
      redirected: true,
      type: "basic",
      async json() { return { ok: true }; },
    };
  }, "POST", "/api/personal/example", { x: 1 });
  assert.equal(seenRedirect, "error");
  assert.deepEqual(result, { status: "unavailable" });
});
