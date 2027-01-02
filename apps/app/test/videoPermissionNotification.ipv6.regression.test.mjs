import assert from "node:assert/strict";
import test from "node:test";
import { buildVideoEditPermissionGrantedNotification } from "../src/lib/videoPermissionNotification.ts";

test("production notificationSiteOrigin blocks IPv6 loopback/unspecified and 0.0.0.0/8", () => {
  const scheme = "https" + "://";
  const blockedHosts = [
    "0.0.0.1",
    "0.1.2.3",
    "[::127.0.0.1]",
    "[0:0:0:0:0:0:127.0.0.1]",
    "[::ffff:0.0.0.0]",
    "[::ffff:0.0.0.1]",
    "[::ffff:0:127.0.0.1]",
    "[64:ff9b::127.0.0.1]",
  ];
  for (const host of blockedHosts) {
    const url = scheme + host;
    assert.throws(
      () => buildVideoEditPermissionGrantedNotification(
        { videoId: "v1", videoTitle: "t" },
        { NEXT_PUBLIC_SITE_URL: url, NODE_ENV: "production" },
      ),
      /NEXT_PUBLIC_SITE_URL_LOCALHOST_FORBIDDEN/,
      `expected ${host} to be rejected`,
    );
  }
});
