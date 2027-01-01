import test from "node:test";
import assert from "node:assert/strict";
import { finishReviewSummary, stagePermissionJson } from "../src/lib/videoReviewSummaries.ts";

test("stagePermissionJson serializes valid bounded stage_questions JSON", () => {
  const raw = JSON.stringify([
    {
      event_id: "ev1",
      question_key: "stage_permission",
      label: "使用許可",
      sort_order: 1,
      is_active: 1,
      answer: "OK",
    },
  ]);
  const serialized = stagePermissionJson({ stage_questions: raw });
  assert.equal(
    serialized,
    JSON.stringify({ version: 1, answers: [{ id: "stage_permission", label: "使用許可", value: "OK" }] }),
  );
  const summary = finishReviewSummary({ stage_questions: raw, required_missing: 2 });
  assert.equal(summary.required_unanswered_count, 2);
  assert.ok(summary.stage_permission_summary.length > 0);
});

test("stagePermissionJson fails closed on oversized ASCII JSON (> 64 KiB) before JSON.parse", () => {
  const oversized = JSON.stringify([
    {
      event_id: "ev1",
      question_key: "stage_permission",
      label: "使用許可",
      sort_order: 1,
      is_active: 1,
      answer: "a".repeat(65 * 1024),
    },
  ]);
  assert.throws(
    () => stagePermissionJson({ stage_questions: oversized }),
    { message: "json_column_invalid" },
  );
});

test("stagePermissionJson fails closed on multi-byte UTF-8 JSON (> 64 KiB bytes, <= 64 KiB chars)", () => {
  // 25,000 Japanese chars -> 75,000 UTF-8 bytes (> 65,536) while string.length < 65,536
  const oversizedUtf8 = JSON.stringify([
    {
      event_id: "ev1",
      question_key: "stage_permission",
      label: "使用許可",
      sort_order: 1,
      is_active: 1,
      answer: "あ".repeat(25_000),
    },
  ]);
  assert.ok(oversizedUtf8.length <= 64 * 1024);
  assert.ok(Buffer.byteLength(oversizedUtf8, "utf8") > 64 * 1024);
  assert.throws(
    () => stagePermissionJson({ stage_questions: oversizedUtf8 }),
    { message: "json_column_invalid" },
  );
});

test("stagePermissionJson fails closed on non-array JSON payloads", () => {
  for (const raw of ["{}", "null", "123", "\"str\""]) {
    assert.throws(
      () => stagePermissionJson({ stage_questions: raw }),
      { message: "json_column_invalid" },
    );
  }
});

test("stagePermissionJson preserves > 4 stage questions limit error", () => {
  const five = JSON.stringify(
    Array.from({ length: 5 }, (_, i) => ({
      event_id: "ev1",
      question_key: `stage_permission_${i}`,
      label: "許可",
      sort_order: i,
      is_active: 1,
      answer: "OK",
    })),
  );
  assert.throws(
    () => stagePermissionJson({ stage_questions: five }),
    { message: "video_stage_answer_read_limit_exceeded" },
  );
});
