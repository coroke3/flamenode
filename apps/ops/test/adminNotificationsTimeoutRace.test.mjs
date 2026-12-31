import assert from "node:assert/strict";
import test from "node:test";
import { createAdminNotificationsApi } from "../src/api/adminNotifications.ts";

test("adminNotifications 403 body timeout cancels stream and prevents unhandledRejection on late json() rejection", async () => {
  let unhandled = 0;
  const onUnhandled = () => {
    unhandled += 1;
  };
  process.on("unhandledRejection", onUnhandled);
  let cancelCalled = false;
  let rejectJson;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, _ms, ...args) => origSetTimeout(fn, 10, ...args);
  try {
    const fakeFetch = async () => ({
      status: 403,
      ok: false,
      body: {
        cancel: async () => {
          cancelCalled = true;
        },
      },
      json: () => new Promise((_, reject) => {
        rejectJson = reject;
      }),
    });

    const api = createAdminNotificationsApi(fakeFetch);
    const result = await api.retry("notif-1");
    assert.equal(result.ok, false);
    assert.equal(result.verifyAccess, true);
    assert.equal(cancelCalled, true);

    // Trigger a late rejection after the timeout race already resolved.
    rejectJson(new Error("late_stream_abort"));
    await new Promise((resolve) => origSetTimeout(resolve, 25));
    assert.equal(unhandled, 0);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    process.off("unhandledRejection", onUnhandled);
  }
});
