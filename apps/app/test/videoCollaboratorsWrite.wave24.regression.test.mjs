import test from "node:test";
import assert from "node:assert/strict";
import {
  upsertVideoCollaborator,
  applyVideoCollaboratorPermissionsBatch,
} from "../.test-dist/apps/app/src/api/videoCollaborators.js";

test("upsertVideoCollaborator reads response.type and response.headers once", async () => {
  let typeReads = 0;
  let headersReads = 0;
  const fakeResponse = {
    redirected: false,
    ok: true,
    status: 200,
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "basic" : "opaque";
    },
    get headers() {
      headersReads += 1;
      if (headersReads > 1) return new Headers({ "content-type": "text/plain" });
      return new Headers({ "content-type": "application/json; charset=utf-8" });
    },
    async json() {
      return { ok: true, videoId: "vid_1", granted: ["Alice"], revoked: [], unchanged: 0 };
    },
  };
  const res = await upsertVideoCollaborator(
    { videoId: "vid_1", xUserId: "@alice", displayName: "Alice", canEdit: true, notify: true },
    async () => fakeResponse,
  );
  assert.equal(res.status, "ok");
  assert.equal(typeReads, 1);
  assert.equal(headersReads, 1);
});

test("applyVideoCollaboratorPermissionsBatch rejects sparse intents arrays even if Array.prototype is polluted", async () => {
  let called = false;
  const sparse = [];
  sparse.length = 1;
  Object.defineProperty(Array.prototype, 0, {
    configurable: true,
    writable: true,
    value: { x_user_id: "@alice", display_name: "Alice", intent: "on" },
  });
  try {
    const res = await applyVideoCollaboratorPermissionsBatch(
      { videoId: "vid_1", notify: true, intents: sparse },
      async () => {
        called = true;
        throw new Error("should not fetch");
      },
    );
    assert.equal(res.status, "invalid");
    assert.equal(called, false);
  } finally {
    delete Array.prototype[0];
  }
});

test("applyVideoCollaboratorPermissionsBatch reads each intent field once", async () => {
  let nameReads = 0;
  let intentReads = 0;
  const item = {
    x_user_id: "@alice",
    get display_name() {
      nameReads += 1;
      return nameReads === 1 ? "Alice" : "Mutated";
    },
    get intent() {
      intentReads += 1;
      return intentReads === 1 ? "on" : "off";
    },
  };
  let sentBody = null;
  const res = await applyVideoCollaboratorPermissionsBatch(
    { videoId: "vid_1", notify: true, intents: [item] },
    async (_url, init) => {
      sentBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ ok: true, videoId: "vid_1", granted: ["Alice"], revoked: [], unchanged: 0 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  );
  assert.equal(res.status, "ok");
  assert.equal(nameReads, 1);
  assert.equal(intentReads, 1);
  assert.deepEqual(sentBody.intents, [{ x_user_id: "alice", display_name: "Alice", intent: "on" }]);
});
