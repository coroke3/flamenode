import test from "node:test";
import assert from "node:assert/strict";
import { searchEventGroupEventOptions } from "../.test-dist/apps/ops/src/api/adminEventGroups.js";

function redirectedResponse(body, extra = {}) {
  const res = new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  Object.defineProperty(res, "redirected", { value: extra.redirected ?? true });
  if (extra.type) Object.defineProperty(res, "type", { value: extra.type });
  return res;
}

test("MIG-0728 U04: searchEventGroupEventOptions passes redirect:error and fails closed on redirects", async () => {
  const seen = [];
  const payload = { ok: true, options: [{ id: "e1", title: "Event 1", start_time: null }], nextCursor: null };
  const r1 = await searchEventGroupEventOptions({ groupId: "grp1", query: "ev" }, async (_p, init) => {
    seen.push(init?.redirect);
    return redirectedResponse(payload);
  });
  assert.equal(r1.ok, false);

  const r2 = await searchEventGroupEventOptions({ groupId: "grp1", query: "ev" }, async (_p, init) => {
    seen.push(init?.redirect);
    return redirectedResponse(payload, { redirected: false, type: "opaqueredirect" });
  });
  assert.equal(r2.ok, false);
  assert.deepEqual(seen, ["error", "error"]);
});
