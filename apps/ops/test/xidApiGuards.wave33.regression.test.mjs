import test from "node:test";
import assert from "node:assert/strict";
import { createXidLinkRequestsApi } from "../.test-dist/apps/ops/src/api/xidLinkRequests.js";
import { xMergeReadPath, validXMergeSnapshot } from "../.test-dist/apps/ops/src/api/xidMerges.js";

test("createXidLinkRequestsApi.get fails closed when response.headers lacks .get()", async () => {
  const api = createXidLinkRequestsApi(async () => ({
    status: 200,
    ok: true,
    type: "basic",
    redirected: false,
    headers: {},
    json: async () => ({ pending: [], recentRejected: [], recentAudit: [] }),
  }));
  const res = await api.get();
  assert.equal(res.status, "unavailable");
});

test("xMergeReadPath and validXMergeSnapshot fail closed on non-string impact and null/malformed snapshot", () => {
  assert.equal(xMergeReadPath("requests", null), null);
  assert.equal(xMergeReadPath("requests", 123), null);
  assert.equal(validXMergeSnapshot(null, "requests", ""), false);
  assert.equal(validXMergeSnapshot(undefined, "requests", ""), false);
  assert.equal(validXMergeSnapshot({ view: "requests", selectedImpactId: "", now: 1 }, "requests", ""), false);
});
