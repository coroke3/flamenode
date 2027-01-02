import test from "node:test";
import assert from "node:assert/strict";
import { createVideoEditApi } from "../.test-dist/apps/app/src/api/videoEdit.js";

test("videoEdit.getPage reads response.type, response.status, and response.headers once even across await json()", async () => {
  let typeReads = 0;
  let statusReads = 0;
  let headersReads = 0;
  const fakeResponse = {
    redirected: false,
    ok: false,
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "basic" : "opaque";
    },
    get status() {
      statusReads += 1;
      return statusReads === 1 ? 404 : 200;
    },
    get headers() {
      headersReads += 1;
      if (headersReads > 1) return new Headers({ "content-type": "text/plain" });
      return new Headers({ "content-type": "application/json; charset=utf-8" });
    },
    async json() {
      return { error: "not_found" };
    },
  };
  const api = createVideoEditApi(async () => fakeResponse);
  const res = await api.getPage("vid_1", "normal", new AbortController().signal);
  assert.deepEqual(res, { status: "not_found" });
  assert.equal(typeReads, 1);
  assert.equal(statusReads, 1);
  assert.equal(headersReads, 1);
});

test("videoEdit.getPage rejects status-flipping redirect without trusting second read", async () => {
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
      throw new Error("should not parse rejected receipt");
    },
  };
  const api = createVideoEditApi(async () => fakeResponse);
  const res = await api.getPage("vid_1", "normal", new AbortController().signal);
  assert.deepEqual(res, { status: "unavailable" });
  assert.equal(statusReads, 1);
});
