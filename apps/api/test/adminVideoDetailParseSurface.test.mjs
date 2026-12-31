import assert from "node:assert/strict";
import test from "node:test";
import { parseSurface } from "../src/routes/adminRead/videoDetail.ts";

test("parseSurface fails closed with json_column_invalid on malformed JSON and non-array payloads", () => {
  assert.deepEqual(parseSurface(null), { items: [], truncated: false });
  assert.deepEqual(parseSurface(undefined), { items: [], truncated: false });
  assert.deepEqual(parseSurface("null"), { items: [], truncated: false });
  assert.deepEqual(parseSurface('["a","b"]'), { items: ["a", "b"], truncated: false });

  assert.throws(() => parseSurface("{malformed"), /^Error: json_column_invalid$/);
  assert.throws(() => parseSurface('{"not":"an-array"}'), /^Error: json_column_invalid$/);
  assert.throws(() => parseSurface('"scalar"'), /^Error: json_column_invalid$/);
  assert.throws(() => parseSurface("123"), /^Error: json_column_invalid$/);
  assert.throws(() => parseSurface(42), /^Error: json_column_invalid$/);

  const over100 = Array.from({ length: 105 }, (_, i) => `item-${i}`);
  const sliced = parseSurface(JSON.stringify(over100));
  assert.equal(sliced.truncated, true);
  assert.equal(sliced.items.length, 100);

  const multibyteOver64KiB = JSON.stringify(["あ".repeat(25_000)]);
  assert.deepEqual(parseSurface(multibyteOver64KiB), { items: [], truncated: true });
});
