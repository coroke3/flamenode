import test from "node:test";
import assert from "node:assert/strict";
import { getEditPermissions } from "../.test-dist/apps/app/src/api/videoCollaborators.js";

test("getEditPermissions reads response.type, response.status, and response.headers once", async () => {
  let typeReads = 0;
  let statusReads = 0;
  let headersReads = 0;
  const fakeResponse = {
    redirected: false,
    ok: true,
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "basic" : "opaque";
    },
    get status() {
      statusReads += 1;
      return statusReads === 1 ? 200 : 302;
    },
    get headers() {
      headersReads += 1;
      if (headersReads > 1) return new Headers({ "content-type": "text/plain" });
      return new Headers({ "content-type": "application/json; charset=utf-8" });
    },
    async json() {
      return {
        kind: "no_access",
        privilegeMode: "normal",
        reason: "not_owner",
      };
    },
  };
  const res = await getEditPermissions({
    videoId: "vid_1",
    privilegeModes: [],
    fetchFn: async () => fakeResponse,
  });
  assert.equal(res.status, "ok");
  assert.equal(typeReads, 1);
  assert.equal(statusReads, 1);
  assert.equal(headersReads, 1);
});

test("getEditPermissions rejects status-flipping receipt without trusting second read", async () => {
  let statusReads = 0;
  const fakeResponse = {
    redirected: false,
    ok: false,
    type: "basic",
    get status() {
      statusReads += 1;
      return statusReads === 1 ? 302 : 200;
    },
    headers: new Headers({ "content-type": "application/json" }),
    async json() {
      throw new Error("should not read body");
    },
  };
  const res = await getEditPermissions({
    videoId: "vid_1",
    privilegeModes: [],
    fetchFn: async () => fakeResponse,
  });
  assert.equal(res.status, "invalid");
  assert.equal(statusReads, 1);
});
