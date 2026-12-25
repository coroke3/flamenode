import test from "node:test";
import assert from "node:assert/strict";
import {
  createXidLinkRequestsApi,
  linkRequestMutationSegment,
} from "../.test-dist/apps/ops/src/api/xidLinkRequests.js";
import { validXMergeSnapshot } from "../.test-dist/apps/ops/src/api/xidMerges.js";

test("MIG-0732 Wave 9: linkRequestMutationSegment rejects non-string values safely", () => {
  for (const bad of [null, undefined, 123, {}, ["req-1"], "", ".", "..", "a%2fb"]) {
    assert.equal(linkRequestMutationSegment(bad), null);
  }
  assert.equal(linkRequestMutationSegment("req-1"), "req-1");
});

test("MIG-0732 Wave 9: reviewLinkRequest fails closed on null, array, or inherited-ok payloads", async () => {
  const payloads = [null, [], Object.create({ ok: true })];
  for (const payload of payloads) {
    const api = createXidLinkRequestsApi(async () => ({
      ok: true,
      status: 200,
      redirected: false,
      type: "basic",
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    }), true);
    const out = await api.approve("req-1");
    assert.deepEqual(out, { status: "unavailable" });
  }
});

test("MIG-0732 Wave 9: validXMergeSnapshot rejects sparse, null, or duplicate reverts", () => {
  const base = {
    view: "reverts",
    selectedImpactId: "",
    now: 1700000000,
    requests: [],
    reverts: [],
  };
  const sparseReverts = new Array(1);
  assert.equal(validXMergeSnapshot({ ...base, reverts: sparseReverts }, "reverts", ""), false);
  assert.equal(validXMergeSnapshot({ ...base, reverts: [null] }, "reverts", ""), false);
  assert.equal(
    validXMergeSnapshot(
      { ...base, reverts: [{ id: "rev-1" }, { id: "rev-1" }] },
      "reverts",
      "",
    ),
    false,
  );
  assert.equal(
    validXMergeSnapshot(
      { ...base, reverts: [{ id: "rev-1" }, { id: "rev-2" }] },
      "reverts",
      "",
    ),
    true,
  );
});
