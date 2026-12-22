import test from "node:test";
import assert from "node:assert/strict";
import { applyAdminVideoMemberPermissionBatch } from "../.test-dist/apps/ops/src/api/adminVideoMemberPermissions.js";

const validInput = {
  videoId: "vid_wave17_123",
  notify: true,
  intents: [{ x_user_id: "alice_1", display_name: "Alice", intent: "on" }],
};

test("applyAdminVideoMemberPermissionBatch reads response.type once to prevent stateful getter bypass", async () => {
  let typeReads = 0;
  const result = await applyAdminVideoMemberPermissionBatch(validInput, async () => ({
    status: 200,
    redirected: false,
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "opaqueredirect" : "basic";
    },
    headers: new Headers(),
    json: async () => ({ ok: true, videoId: "vid_wave17_123" }),
  }));

  assert.equal(typeReads, 1);
  assert.equal(result.ok, false);
  assert.equal(result.reason, undefined);
});

test("applyAdminVideoMemberPermissionBatch reads response.headers and headers.get once each", async () => {
  let headerReads = 0;
  let getReads = 0;
  const headers = {
    get get() {
      getReads += 1;
      return getReads === 1
        ? (name) => (name === "content-range" ? "bytes 0-1/2" : null)
        : () => null;
    },
  };
  const result = await applyAdminVideoMemberPermissionBatch(validInput, async () => ({
    status: 200,
    redirected: false,
    type: "basic",
    get headers() {
      headerReads += 1;
      return headers;
    },
    json: async () => ({ ok: true, videoId: "vid_wave17_123" }),
  }));

  assert.equal(headerReads, 1);
  assert.equal(getReads, 1);
  assert.equal(result.ok, false);
});
