import test from "node:test";
import assert from "node:assert/strict";
import {
  getEditPermissions,
  upsertVideoCollaborator,
} from "../.test-dist/apps/app/src/api/videoCollaborators.js";

test("getEditPermissions rejects sparse privilegeModes even if Array.prototype is polluted", async () => {
  let fetched = false;
  const sparse = new Array(1);
  Object.defineProperty(Array.prototype, 0, {
    value: "admin",
    configurable: true,
    writable: true,
  });
  try {
    const res = await getEditPermissions({
      videoId: "v_wave16_1",
      privilegeModes: sparse,
      fetchFn: async () => {
        fetched = true;
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    assert.deepEqual(res, { status: "invalid" });
    assert.equal(fetched, false);
  } finally {
    delete Array.prototype[0];
  }
});

test("upsertVideoCollaborator rejects sparse granted/revoked arrays in 200 receipt", async () => {
  for (const field of ["granted", "revoked"]) {
    const sparse = new Array(1);
    const body = {
      ok: true,
      videoId: "v_wave16_2",
      [field]: sparse,
    };
    const fakeResponse = {
      ok: true,
      status: 200,
      redirected: false,
      type: "basic",
      headers: new Headers({ "content-type": "application/json" }),
      async json() { return body; },
    };
    const res = await upsertVideoCollaborator(
      {
        videoId: "v_wave16_2",
        xUserId: "alice_1",
        displayName: "Alice",
        canEdit: field === "granted",
        notify: false,
      },
      async () => fakeResponse,
    );
    assert.deepEqual(res, { status: "unavailable" });
  }
});
