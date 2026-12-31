import assert from "node:assert/strict";
import test from "node:test";
import { parseEventPartsJson } from "../src/video/parseEventIds.ts";
import { parseGeneralEditableFields, parseGeneralEditablePolicyV2 } from "../src/video/generalEditPermissions.ts";

test("parseEventPartsJson returns empty array on oversized JSON (>64 KiB)", () => {
  const oversized = JSON.stringify(["p".repeat(70_000)]);
  assert.deepEqual(parseEventPartsJson(oversized), []);
  assert.deepEqual(parseEventPartsJson('["part1", "part2"]'), ["part1", "part2"]);
});

test("generalEditPermissions parsers fail closed on oversized payloads and non-object v2 JSON", () => {
  const oversized = JSON.stringify(["title".repeat(20_000)]);
  assert.equal(parseGeneralEditableFields(oversized).size, 0);
  assert.equal(parseGeneralEditablePolicyV2(oversized), null);
  assert.equal(parseGeneralEditablePolicyV2("[]"), null);
  assert.equal(parseGeneralEditablePolicyV2("2"), null);
});
