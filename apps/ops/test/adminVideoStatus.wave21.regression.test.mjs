import assert from "node:assert/strict";
import test from "node:test";
import { createAdminVideoStatusActions } from "../src/api/adminVideoStatus.ts";

test("body timeout settles as outcomeUnknown even if reader.cancel() throws synchronously", async () => {
  const fakeRes = {
    redirected: false,
    type: "basic",
    status: 200,
    ok: true,
    headers: new Headers({ "content-type": "application/json" }),
    body: {
      getReader() {
        return {
          read() {
            return new Promise(() => {}); // never settles
          },
          cancel() {
            throw new Error("sync cancel boom");
          },
          releaseLock() {},
        };
      },
    },
  };
  const actions = createAdminVideoStatusActions(async () => fakeRes, 20);
  const fd = new FormData();
  fd.set("video_id", "vid_1");
  const result = await actions.approve(fd);
  assert.equal(result.ok, false);
  assert.equal(result.outcomeUnknown, true);
  assert.equal(result.retryable, true);
});

test("reads res.status and res.type once per response", async () => {
  let statusReads = 0;
  let typeReads = 0;
  const fakeRes = {
    redirected: false,
    ok: true,
    headers: new Headers({ "content-type": "application/json" }),
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "basic" : "opaque";
    },
    get status() {
      statusReads += 1;
      return statusReads === 1 ? 200 : 500;
    },
    async json() {
      return { ok: true, message: "ok" };
    },
  };
  const actions = createAdminVideoStatusActions(async () => fakeRes, 100);
  const fd = new FormData();
  fd.set("video_id", "vid_1");
  const result = await actions.approve(fd);
  assert.equal(result.ok, true);
  assert.equal(statusReads, 1);
  assert.equal(typeReads, 1);
});
