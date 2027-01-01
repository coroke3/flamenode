import test from "node:test";
import assert from "node:assert/strict";
import { formatAnswer as formatManageAnswer } from "../src/routes/manage/videoDetail.ts";
import { formatAnswer as formatAdminAnswer } from "../src/routes/adminRead/videoDetail.ts";

for (const [label, formatAnswer] of [
  ["manage/videoDetail", formatManageAnswer],
  ["adminRead/videoDetail", formatAdminAnswer],
]) {
  test(`${label}: formats valid bounded JSON answers with parity`, () => {
    assert.equal(formatAnswer("優先テキスト", '["ignored"]'), "優先テキスト");
    assert.equal(formatAnswer(null, '["A", " B ", "", 123]'), "A, B");
    assert.equal(formatAnswer(null, '"単一文字列"'), "単一文字列");
    assert.equal(formatAnswer(null, "{}"), "");
    assert.equal(formatAnswer(null, "null"), "");
    assert.equal(formatAnswer(null, "42"), "42");
  });

  test(`${label}: skips JSON.parse when ASCII answer_json exceeds 64 KiB`, () => {
    const oversized = JSON.stringify(["x".repeat(65 * 1024)]);
    const origParse = JSON.parse;
    let called = false;
    JSON.parse = (...args) => {
      called = true;
      return origParse(...args);
    };
    try {
      assert.equal(formatAnswer(null, oversized), oversized);
      assert.equal(called, false);
    } finally {
      JSON.parse = origParse;
    }
  });

  test(`${label}: skips JSON.parse when multi-byte UTF-8 answer_json exceeds 64 KiB bytes`, () => {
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
      assert.equal(formatAnswer(null, oversizedUtf8), oversizedUtf8);
      assert.equal(called, false);
    } finally {
      JSON.parse = origParse;
    }
  });
}
