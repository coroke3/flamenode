import test from "node:test";
import assert from "node:assert/strict";
import { buildVideoStatusChangeNotificationBatch } from "../src/notifications/videoStatusNotify.ts";
import { buildReviewDetailHref } from "../src/video/reviewQueueOrder.ts";

test("buildVideoStatusChangeNotificationBatch ignores Object.prototype keys as nextStatus", async () => {
  let queried = false;
  const fakeDb = {
    select() {
      queried = true;
      throw new Error("should not query DB for prototype keys");
    },
  };
  const templates = {
    buildVideoApprovedNotification: () => ({}),
    buildVideoVisibilityChangedNotification: () => ({}),
  };
  for (const status of ["toString", "constructor", "valueOf", "__proto__"]) {
    const res = await buildVideoStatusChangeNotificationBatch(
      fakeDb,
      {
        videoId: "v1",
        videoTitle: "T",
        prevStatus: "public",
        nextStatus: status,
        recipientUserId: "u1",
      },
      templates,
    );
    assert.deepEqual(res, { statements: [], expectedChanges: [] });
  }
  assert.equal(queried, false);
});

test("buildReviewDetailHref percent-encodes videoId across all scopes", () => {
  assert.equal(buildReviewDetailHref("../secret?x=1#f"), "/admin/videos/..%2Fsecret%3Fx%3D1%23f");
  assert.equal(
    buildReviewDetailHref("a/b?c=1", { eventId: "ev/1" }),
    "/manage/events/ev%2F1/videos/a%2Fb%3Fc%3D1",
  );
  assert.equal(
    buildReviewDetailHref("a/b?c=1", { adminEventFilter: "ev/1" }),
    "/admin/videos/a%2Fb%3Fc%3D1?event=ev%2F1",
  );
});
