import test from "node:test";
import assert from "node:assert/strict";
import { parseEventPartsJson, partNameAt } from "../src/routes/personal/entry/slotPart.ts";

test("parseEventPartsJson / partNameAt: parses valid bounded parts with parity", () => {
  assert.deepEqual(parseEventPartsJson('[" 第1部 ", "", "第2部", 99]'), ["第1部", "第2部"]);
  assert.equal(partNameAt('["第1部", "第2部"]', 1), "第2部");
  assert.equal(partNameAt('["第1部"]', 5), null);
  assert.equal(partNameAt('["第1部"]', null), null);
  assert.deepEqual(parseEventPartsJson("{}"), []);
});

test("parseEventPartsJson: skips JSON.parse when ASCII parts_json exceeds 64 KiB", () => {
  const oversized = JSON.stringify(["x".repeat(65 * 1024)]);
  const origParse = JSON.parse;
  let called = false;
  JSON.parse = (...args) => {
    called = true;
    return origParse(...args);
  };
  try {
    assert.deepEqual(parseEventPartsJson(oversized), []);
    assert.equal(called, false);
  } finally {
    JSON.parse = origParse;
  }
});

test("parseEventPartsJson: skips JSON.parse when multi-byte UTF-8 parts_json exceeds 64 KiB bytes", () => {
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
    assert.equal(partNameAt(oversizedUtf8, 0), null);
    assert.equal(called, false);
  } finally {
    JSON.parse = origParse;
  }
});
