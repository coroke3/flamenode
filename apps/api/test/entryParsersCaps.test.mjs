import assert from "node:assert/strict";
import test from "node:test";
import { parseEventPartsJson } from "../src/routes/personal/entry/slotPart.ts";

test("parseEventPartsJson fails closed to empty array on oversized (>64 KiB) input", () => {
  const oversized = JSON.stringify(["part", "x".repeat(70_000)]);
  assert.deepEqual(parseEventPartsJson(oversized), []);
  assert.deepEqual(parseEventPartsJson('["A", "B"]'), ["A", "B"]);
});
