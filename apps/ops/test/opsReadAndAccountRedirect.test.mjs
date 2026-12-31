import test from "node:test";
import assert from "node:assert/strict";
import { getJson } from "../.test-dist/apps/ops/src/api/read.js";
import { createOpsApi } from "../.test-dist/apps/ops/src/api/account.js";

function redirectedResponse(body, extra = {}) {
  const res = new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  Object.defineProperty(res, "redirected", { value: extra.redirected ?? true });
  if (extra.type) Object.defineProperty(res, "type", { value: extra.type });
  return res;
}

test("MIG-0737 U08: getJson passes redirect:error and fails closed on redirected/opaqueredirect", async () => {
  const seen = [];
  const r1 = await getJson(async (_p, init) => {
    seen.push(init?.redirect);
    return redirectedResponse({ ok: true });
  }, "/api/admin-read/ops/cost-guard");
  assert.deepEqual(r1, { status: "unavailable" });

  const r2 = await getJson(async (_p, init) => {
    seen.push(init?.redirect);
    return redirectedResponse({ ok: true }, { redirected: false, type: "opaqueredirect" });
  }, "/api/admin-read/ops/cost-guard");
  assert.deepEqual(r2, { status: "unavailable" });
  assert.deepEqual(seen, ["error", "error"]);
});

test("MIG-0737 U08: createOpsApi passes redirect:error and fails closed on redirected summary/navigation", async () => {
  const seen = [];
  const api = createOpsApi(async (path, init) => {
    seen.push(init?.redirect);
    if (path === "/api/account/summary") {
      return redirectedResponse({
        loggedIn: true, role: "admin", canAccessAdmin: true, canAccessManage: true,
      });
    }
    return redirectedResponse(
      { access: { canAccessAdmin: true, canAccessManage: true } },
      { redirected: false, type: "opaqueredirect" },
    );
  });
  assert.deepEqual(await api.getSummary(), { status: "unavailable" });
  assert.equal(await api.checkManageNavigation(), "unavailable");
  assert.deepEqual(seen, ["error", "error"]);
});
