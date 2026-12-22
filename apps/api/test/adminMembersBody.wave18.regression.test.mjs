import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ADMIN_VIDEO_MEMBERS_JSON_BODY_BYTES,
  readAdminVideoMembersJsonBody,
} from "../src/routes/videos/adminMembersBody.ts";

function makeRequestWithReader(read, cancel) {
  const controller = new AbortController();
  return {
    headers: new Headers(),
    signal: controller.signal,
    bodyUsed: false,
    body: {
      getReader: () => ({
        read,
        cancel,
        releaseLock() {},
      }),
    },
  };
}

test("readAdminVideoMembersJsonBody: synchronous reader.cancel() throw does not mask too_large", async () => {
  const req = makeRequestWithReader(
    async () => ({
      done: false,
      value: new Uint8Array(MAX_ADMIN_VIDEO_MEMBERS_JSON_BODY_BYTES + 1),
    }),
    () => {
      throw new Error("sync cancel failure");
    },
  );
  assert.deepEqual(await readAdminVideoMembersJsonBody(req), { kind: "too_large" });
});

test("readAdminVideoMembersJsonBody: synchronous reader.cancel() throw in catch fails closed as invalid", async () => {
  const req = makeRequestWithReader(
    async () => {
      throw new Error("read failure");
    },
    () => {
      throw new Error("sync cancel failure");
    },
  );
  assert.deepEqual(await readAdminVideoMembersJsonBody(req), { kind: "invalid" });
});
