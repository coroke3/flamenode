import assert from "node:assert/strict";
import test from "node:test";
import { parseEventTemplateSnapshot } from "../src/eventTemplates/snapshots.ts";
import { parseRequiredVideoFields } from "../src/video/requiredFields.ts";

test("parseEventTemplateSnapshot rejects empty, oversized (>256 KiB), and array JSON", () => {
  assert.equal(parseEventTemplateSnapshot(""), null);
  assert.equal(parseEventTemplateSnapshot("[]"), null);
  const oversized = JSON.stringify({ event_type: "normal", slot_type: "none", pad: "a".repeat(260 * 1024) });
  assert.equal(parseEventTemplateSnapshot(oversized), null);
});

test("parseRequiredVideoFields returns empty array on oversized JSON (>16 KiB)", () => {
  const oversized = JSON.stringify(["title".repeat(5000)]);
  assert.deepEqual(parseRequiredVideoFields(oversized), []);
});
