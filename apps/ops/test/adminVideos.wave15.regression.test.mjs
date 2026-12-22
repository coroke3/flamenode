import assert from "node:assert/strict";
import test from "node:test";
import {
  adminVideoBackHref,
  adminVideoDetailPath,
} from "../.test-dist/apps/ops/src/api/adminVideoDetail.js";
import {
  adminVideoFilterHref,
  readAdminVideoJson,
} from "../.test-dist/apps/ops/src/api/adminVideos.js";

test("adminVideoDetailPath handles lone surrogates without throwing URIError", () => {
  assert.equal(
    adminVideoDetailPath("vid-1", "evt-1"),
    "/admin/videos/vid-1?event=evt-1",
  );
  assert.equal(adminVideoDetailPath("vid-1", "\ud800"), "/admin/videos/vid-1");
  assert.equal(adminVideoDetailPath("\ud800", "evt-1"), "/admin/videos");
  assert.equal(adminVideoDetailPath("\udfff"), "/admin/videos");
});

test("adminVideoBackHref handles lone surrogates without throwing URIError", () => {
  assert.equal(adminVideoBackHref(null), "/admin/videos");
  assert.equal(
    adminVideoBackHref("evt-1"),
    "/admin/videos?status=review&event=evt-1",
  );
  assert.equal(adminVideoBackHref("\ud800"), "/admin/videos");
  assert.equal(adminVideoBackHref("\udfff"), "/admin/videos");
});

test("adminVideoFilterHref ignores File entries in FormData", () => {
  const fd = new FormData();
  fd.set("q", new File(["x"], "query.txt", { type: "text/plain" }));
  fd.set("status", new File(["review"], "status.txt", { type: "text/plain" }));
  fd.set("event", new File(["evt-1"], "event.txt", { type: "text/plain" }));
  assert.equal(adminVideoFilterHref(fd), "/admin/videos");

  fd.set("q", "  demo  ");
  assert.equal(adminVideoFilterHref(fd), "/admin/videos?q=demo");
});

test("readAdminVideoJson does not emit unhandledRejection when aborted before fetch settles", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    let resolveFetch;
    const controller = new AbortController();
    const read = readAdminVideoJson(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
      "/api/admin-read/videos?page=1",
      controller.signal,
      () => {},
    );

    controller.abort();
    const result = await read;
    assert.deepEqual(result, { status: "unavailable" });

    resolveFetch(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("readAdminVideoJson does not emit unhandledRejection when aborted during body read", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    let rejectJson;
    const controller = new AbortController();
    const response = {
      status: 200,
      ok: true,
      type: "basic",
      redirected: false,
      headers: new Headers({ "content-type": "application/json" }),
      body: { cancel: () => Promise.resolve() },
      json: () =>
        new Promise((_, reject) => {
          rejectJson = reject;
        }),
    };
    const read = readAdminVideoJson(
      async () => response,
      "/api/admin-read/videos?page=1",
      controller.signal,
      () => {},
    );

    await new Promise((r) => setImmediate(r));
    controller.abort();
    const result = await read;
    assert.deepEqual(result, { status: "unavailable" });

    rejectJson?.(new Error("late body failure"));
    await new Promise((r) => setImmediate(r));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
