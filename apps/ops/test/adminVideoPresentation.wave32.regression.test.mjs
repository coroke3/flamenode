import test from "node:test";
import assert from "node:assert/strict";
import { adminVideoPublicHref } from "../.test-dist/apps/ops/src/routes/admin/AdminVideoDetail.js";
import { adminVideoReviewPresentation } from "../.test-dist/apps/ops/src/routes/admin/AdminVideos.js";

test("adminVideoPublicHref handles null/non-object input and reads video.id once (TOCTOU)", () => {
  assert.equal(adminVideoPublicHref(null), "/list");
  assert.equal(adminVideoPublicHref(undefined), "/list");
  assert.equal(adminVideoPublicHref("not-an-object"), "/list");

  let idReads = 0;
  const getterVideo = {
    youtube_video_id: null,
    get id() {
      idReads += 1;
      return idReads === 1 ? "safe_vid_1" : "//evil.example/phish";
    },
  };
  assert.equal(adminVideoPublicHref(getterVideo), "/safe_vid_1");
  assert.equal(idReads, 1);
});

test("adminVideoReviewPresentation handles null/non-string youtube_video_id and single-reads source_type/review", () => {
  assert.deepEqual(adminVideoReviewPresentation(null), {
    youtube: "なし",
    youtubeMissing: false,
    stage: "—",
    unanswered: null,
  });

  assert.deepEqual(
    adminVideoReviewPresentation({
      source_type: "youtube",
      youtube_video_id: 12345,
      review: null,
    }),
    {
      youtube: "URL未設定",
      youtubeMissing: true,
      stage: "—",
      unanswered: null,
    },
  );

  let sourceReads = 0;
  let reviewReads = 0;
  const getterVideo = {
    youtube_video_id: "   ",
    get source_type() {
      sourceReads += 1;
      return sourceReads === 1 ? "youtube" : "niconico";
    },
    get review() {
      reviewReads += 1;
      return reviewReads === 1
        ? { stage_permission_summary: "許可済", required_unanswered_count: 2 }
        : { stage_permission_summary: "未確認", required_unanswered_count: 99 };
    },
  };
  assert.deepEqual(adminVideoReviewPresentation(getterVideo), {
    youtube: "URL未設定",
    youtubeMissing: true,
    stage: "許可済",
    unanswered: 2,
  });
  assert.equal(sourceReads, 1);
  assert.equal(reviewReads, 1);
});
