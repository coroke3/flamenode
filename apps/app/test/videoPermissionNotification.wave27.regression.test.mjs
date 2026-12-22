import test from "node:test";
import assert from "node:assert/strict";
import { buildVideoEditPermissionGrantedNotification } from "../.test-dist/apps/app/src/lib/videoPermissionNotification.js";

test("MIG-0715 Wave 27: buildVideoEditPermissionGrantedNotification reads videoId and env.NODE_ENV once (TOCTOU safe)", () => {
  let idReads = 0;
  let envReads = 0;
  const args = {
    get videoId() {
      idReads += 1;
      return idReads === 1 ? "vid-1" : "../admin";
    },
    videoTitle: "Test Video",
  };
  const env = {
    NEXT_PUBLIC_SITE_URL: "http://example.test",
    get NODE_ENV() {
      envReads += 1;
      return envReads === 1 ? "production" : "development";
    },
  };
  assert.throws(
    () => buildVideoEditPermissionGrantedNotification(args, env),
    /NEXT_PUBLIC_SITE_URL_HTTPS_REQUIRED/,
  );
  assert.equal(idReads, 1);
  assert.equal(envReads, 1);

  idReads = 0;
  envReads = 0;
  const safeEnv = {
    NEXT_PUBLIC_SITE_URL: "https://flamenode.test",
    get NODE_ENV() {
      envReads += 1;
      return "production";
    },
  };
  const result = buildVideoEditPermissionGrantedNotification(args, safeEnv);
  assert.equal(idReads, 1);
  assert.equal(envReads, 1);
  assert.equal(result.video_id, "vid-1");
  assert.equal(result.url, "https://flamenode.test/dashboard/edit/vid-1");
});

test("MIG-0715 Wave 27: buildVideoEditPermissionGrantedNotification rejects non-string videoId", () => {
  const env = { NEXT_PUBLIC_SITE_URL: "https://flamenode.test", NODE_ENV: "production" };
  for (const bad of [123, { toString: () => "vid-1" }, null, undefined]) {
    assert.throws(
      () => buildVideoEditPermissionGrantedNotification({ videoId: bad, videoTitle: "T" }, env),
      /NOTIFICATION_VIDEO_ID_INVALID/,
    );
  }
});
