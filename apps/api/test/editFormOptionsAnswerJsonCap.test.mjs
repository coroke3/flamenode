import test from "node:test";
import assert from "node:assert/strict";
import { customAnswersOf } from "../src/routes/personal/edit/formOptions.ts";

test("customAnswersOf: parses valid bounded answer_json and falls back to answer_text on invalid JSON", () => {
  assert.deepEqual(
    customAnswersOf([
      { event_id: "e1", question_key: "q1", answer_text: "fallback", answer_json: '[" A ", "", "B", 1]' },
      { event_id: "e1", question_key: "q2", answer_text: " テキスト ", answer_json: "{invalid" },
      { event_id: "e1", question_key: "q3", answer_text: "only text", answer_json: null },
    ]),
    {
      "e1:q1": ["A", "B"],
      "e1:q2": "テキスト",
      "e1:q3": "only text",
    },
  );
});

test("customAnswersOf: skips JSON.parse and falls back to answer_text when ASCII answer_json exceeds 64 KiB", () => {
  const oversized = JSON.stringify(["x".repeat(65 * 1024)]);
  const origParse = JSON.parse;
  let called = false;
  JSON.parse = (...args) => {
    called = true;
    return origParse(...args);
  };
  try {
    assert.deepEqual(
      customAnswersOf([
        { event_id: "e1", question_key: "q1", answer_text: "safe text", answer_json: oversized },
        { event_id: "e1", question_key: "q2", answer_text: null, answer_json: oversized },
      ]),
      { "e1:q1": "safe text" },
    );
    assert.equal(called, false);
  } finally {
    JSON.parse = origParse;
  }
});

test("customAnswersOf: skips JSON.parse when multi-byte UTF-8 answer_json exceeds 64 KiB bytes", () => {
  const oversizedUtf8 = JSON.stringify(["あ".repeat(25_000)]);
  assert.ok(oversizedUtf8.length <= 64 * 1024);
  assert.ok(Buffer.byteLength(oversizedUtf8, "utf8") > 64 * 1024);
  const origParse = JSON.parse;
  let called = false;
  JSON.parse = (...args) => {
    called = true;
    return origParse(...args);
  };
  try {
    assert.deepEqual(
      customAnswersOf([
        { event_id: "e1", question_key: "q1", answer_text: "日本語フォールバック", answer_json: oversizedUtf8 },
      ]),
      { "e1:q1": "日本語フォールバック" },
    );
    assert.equal(called, false);
  } finally {
    JSON.parse = origParse;
  }
});
