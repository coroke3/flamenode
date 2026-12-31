import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ACCESS_FACTS_JSON_BYTES,
  canAdministerChapters,
  parseAccessFacts,
} from "../src/routes/videos/chapterAccess.ts";

test("MIG-0627 U14: parseAccessFacts rejects oversized ASCII and multibyte UTF-8 JSON without calling JSON.parse", () => {
  const oversizedAscii = `["${"a".repeat(MAX_ACCESS_FACTS_JSON_BYTES + 10)}"]`;
  const oversizedMultibyte = `[{"event_id":"ev1","permission_preset":"full","custom_permission_keys_json":"${"あ".repeat(25_000)}"}]`;
  assert.ok(oversizedMultibyte.length < MAX_ACCESS_FACTS_JSON_BYTES);
  assert.ok(new TextEncoder().encode(oversizedMultibyte).byteLength > MAX_ACCESS_FACTS_JSON_BYTES);

  const origParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => {
    parseCalls += 1;
    return origParse(...args);
  };
  try {
    const facts = parseAccessFacts(oversizedAscii, oversizedMultibyte);
    assert.deepEqual(facts, { videoEventIds: [], staffRows: [] });
    assert.equal(parseCalls, 0);
    assert.equal(
      canAdministerChapters("user", ["x1"], { primary_event_id: "ev1", access: facts }),
      false,
    );
  } finally {
    JSON.parse = origParse;
  }
});

test("MIG-0627 U14: parseAccessFacts parses valid bounded JSON normally", () => {
  const facts = parseAccessFacts(
    JSON.stringify(["ev1"]),
    JSON.stringify([{ event_id: "ev1", permission_preset: "event_admin", custom_permission_keys_json: null }]),
  );
  assert.deepEqual(facts.videoEventIds, ["ev1"]);
  assert.equal(facts.staffRows.length, 1);
});
