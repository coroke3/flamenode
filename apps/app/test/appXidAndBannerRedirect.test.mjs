import test from "node:test";
import assert from "node:assert/strict";
import { createXidProfileApi } from "../.test-dist/apps/app/src/api/xidProfile.js";
import { createOperationModeBannerApi } from "../.test-dist/apps/app/src/api/operationMode.js";

function redirectedResponse(body, extra = {}) {
  const res = new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  Object.defineProperty(res, "redirected", { value: extra.redirected ?? true });
  if (extra.type) Object.defineProperty(res, "type", { value: extra.type });
  return res;
}

test("MIG-0716 U08: xidProfile passes redirect:error and fails closed on redirected/opaqueredirect", async () => {
  const seen = [];
  const api1 = createXidProfileApi(async (_p, init) => {
    seen.push(init?.redirect);
    return redirectedResponse({ ok: true });
  });
  assert.deepEqual(await api1.setActive("123"), { ok: false });

  const api2 = createXidProfileApi(async (_p, init) => {
    seen.push(init?.redirect);
    return redirectedResponse({ ok: true }, { redirected: false, type: "opaqueredirect" });
  });
  assert.deepEqual(await api2.setIcon("123", "https://example.com/a.png"), { ok: false });
  assert.deepEqual(seen, ["error", "error"]);
});

test("MIG-0716 U08: operationMode banner passes redirect:error and fails closed on redirected/opaqueredirect", async () => {
  const seen = [];
  const payload = { mode: "degraded", message: "limit", updatedAt: "2026-12-31T00:00:00.000Z" };
  const api1 = createOperationModeBannerApi(async (_p, init) => {
    seen.push(init?.redirect);
    return redirectedResponse(payload);
  });
  assert.equal(await api1.getBanner(), null);

  const api2 = createOperationModeBannerApi(async (_p, init) => {
    seen.push(init?.redirect);
    return redirectedResponse(payload, { redirected: false, type: "opaqueredirect" });
  });
  assert.equal(await api2.getBanner(), null);
  assert.deepEqual(seen, ["error", "error"]);
});
