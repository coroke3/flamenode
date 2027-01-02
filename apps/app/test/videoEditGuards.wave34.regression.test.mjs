import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createVideoEditApi } from "../.test-dist/apps/app/src/api/videoEdit.js";
import { VideoEditPermissionSummary } from "../.test-dist/apps/app/src/components/permission/VideoEditPermissionSummary.js";

test("createVideoEditApi.getPage rejects non-string videoId without calling fetch", async () => {
  let called = 0;
  const api = createVideoEditApi(async () => {
    called += 1;
    throw new Error("should not fetch");
  });
  const ac = new AbortController();
  assert.deepEqual(await api.getPage(12345, "normal", ac.signal), { status: "unavailable" });
  assert.deepEqual(await api.getPage({ id: "v1" }, "normal", ac.signal), { status: "unavailable" });
  assert.equal(called, 0);
});

test("VideoEditPermissionSummary handles non-string videoId and sparse/polluted warnings array safely", () => {
  const sparseWarnings = new Array(1);
  Object.defineProperty(Array.prototype, 0, {
    value: { tone: "warning", title: "PollutedWarning", detail: "bad" },
    writable: true,
    configurable: true,
  });
  try {
    const html = renderToStaticMarkup(
      React.createElement(VideoEditPermissionSummary, {
        videoId: null,
        privilegeMode: "normal",
        summary: {
          editorCount: 0,
          unlinkedEditorCount: 0,
          notifiableEditorCount: 0,
          displayNames: "",
          warnings: sparseWarnings,
        },
      }),
    );
    assert.ok(!html.includes("PollutedWarning"));
    assert.ok(html.includes("/dashboard/edit//permissions"));
  } finally {
    delete Array.prototype[0];
  }
});
