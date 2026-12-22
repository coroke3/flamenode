import assert from "node:assert/strict";
import test from "node:test";
import { readAdminVideoMembersJsonBody } from "../src/routes/videos/adminMembersBody.ts";

test("readAdminVideoMembersJsonBody does not emit unhandledRejection when aborted during pending read", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const controller = new AbortController();
    let rejectRead;
    const body = new ReadableStream({
      pull() {
        return new Promise((_, reject) => {
          rejectRead = reject;
        });
      },
      cancel() {
        rejectRead?.(new DOMException("Aborted", "AbortError"));
      },
    });
    const request = new Request("https://example.test/api/videos/v1/admin-members", {
      method: "POST",
      body,
      signal: controller.signal,
      duplex: "half",
    });
    const resultPromise = readAdminVideoMembersJsonBody(request);
    await Promise.resolve();
    controller.abort();
    const result = await resultPromise;
    assert.deepEqual(result, { kind: "invalid" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
