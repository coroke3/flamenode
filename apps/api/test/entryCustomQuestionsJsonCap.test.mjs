import test from "node:test";
import assert from "node:assert/strict";
import { parseOptionsJson, rowToQuestion } from "../src/routes/personal/entry/customQuestions.ts";

test("parseOptionsJson: parses valid bounded options with dedupe and trim parity", () => {
  assert.deepEqual(parseOptionsJson('[" A ", "B", "A", "", 123]'), ["A", "B"]);
  assert.deepEqual(parseOptionsJson(null), []);
  assert.deepEqual(parseOptionsJson("   "), []);
  assert.deepEqual(parseOptionsJson("{}"), []);
});

test("parseOptionsJson: skips JSON.parse when ASCII options_json exceeds 64 KiB", () => {
  const oversized = JSON.stringify(["x".repeat(65 * 1024)]);
  const origParse = JSON.parse;
  let called = false;
  JSON.parse = (...args) => {
    called = true;
    return origParse(...args);
  };
  try {
    assert.deepEqual(parseOptionsJson(oversized), []);
    assert.equal(called, false);
  } finally {
    JSON.parse = origParse;
  }
});

test("parseOptionsJson: skips JSON.parse when multi-byte UTF-8 options_json exceeds 64 KiB bytes", () => {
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
    const q = rowToQuestion({
      id: "q1",
      event_id: "e1",
      question_key: "k1",
      label: "L",
      description: null,
      type: "select",
      required: 1,
      options_json: oversizedUtf8,
      placeholder: null,
      max_length: null,
      sort_order: 1,
      is_active: 1,
      visibility: "review",
    });
    assert.deepEqual(q.options, []);
    assert.equal(called, false);
  } finally {
    JSON.parse = origParse;
  }
});
