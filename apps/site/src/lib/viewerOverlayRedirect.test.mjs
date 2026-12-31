import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadVideoViewerOverlay, invalidateVideoViewerOverlay } from "./viewerOverlay.ts";

function redirectedOverlayResponse(extra = {}) {
  const res = new Response(JSON.stringify({
    loggedIn: true, authUnavailable: false, isBanned: false, isTosAccepted: true,
    termsReacceptRequired: false, activeXId: "alice", likeActive: true, bookmarkActive: false,
    viewerXApproved: true, privateChapters: [], playlistLabel: "再生リスト", playlistItems: [],
  }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  Object.defineProperty(res, "redirected", { value: extra.redirected ?? true });
  if (extra.type) Object.defineProperty(res, "type", { value: extra.type });
  return res;
}

test("MIG-0518 U02: loadVideoViewerOverlay passes redirect:error and fails closed on redirects", async () => {
  const seen = [];
  invalidateVideoViewerOverlay();
  const r1 = await loadVideoViewerOverlay("v1", "", async (_u, init) => {
    seen.push(init?.redirect);
    return redirectedOverlayResponse();
  });
  assert.equal(r1.loggedIn, false);
  assert.equal(r1.authUnavailable, true);

  invalidateVideoViewerOverlay();
  const r2 = await loadVideoViewerOverlay("v2", "", async (_u, init) => {
    seen.push(init?.redirect);
    return redirectedOverlayResponse({ redirected: false, type: "opaqueredirect" });
  });
  assert.equal(r2.loggedIn, false);
  assert.equal(r2.authUnavailable, true);
  assert.deepEqual(seen, ["error", "error"]);
});

test("MIG-0518 U02: VideoUtilityDockConnected enforces redirect:error and redirected fail-closed guard", () => {
  const src = readFileSync(new URL("../components/VideoUtilityDockConnected.ts", import.meta.url), "utf8");
  assert.match(src, /redirect:\s*"error"/);
  assert.match(src, /response\.redirected\s*\|\|\s*response\.type\s*===\s*"opaqueredirect"/);
});
