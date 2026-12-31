import assert from "node:assert/strict";
import test from "node:test";
import { stagePermissionJson } from "../src/lib/videoReviewSummaries.ts";

test("stagePermissionJson throws fail-closed limit error on oversized (>64 KiB) or non-array JSON", () => {
  const oversized = JSON.stringify([{ id: "stage_permission", value: "a".repeat(70_000) }]);
  assert.throws(
    () => stagePermissionJson({ stage_questions: oversized }),
    /video_stage_answer_read_limit_exceeded/,
  );
  assert.throws(
    () => stagePermissionJson({ stage_questions: "{}" }),
    /video_stage_answer_read_limit_exceeded/,
  );
});
