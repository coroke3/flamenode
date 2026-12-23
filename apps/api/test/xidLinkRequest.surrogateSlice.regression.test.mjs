import test from "node:test";
import assert from "node:assert/strict";
import { XIdLinkRejectBodySchema, sliceCodeUnitsSafe } from "../../../packages/contracts/src/xidLinkRequest.ts";

test("sliceCodeUnitsSafe never splits UTF-16 surrogate pairs at 500 code-unit boundary", () => {
  const trigger = "a".repeat(499) + "\uD83D\uDE00";
  const parsed = XIdLinkRejectBodySchema.parse({ reason: trigger });
  assert.equal(parsed.reason, "a".repeat(499));
  assert.equal(parsed.reason.length, 499);

  const exact = "a".repeat(498) + "\uD83D\uDE00";
  assert.equal(XIdLinkRejectBodySchema.parse({ reason: exact }).reason, exact);

  // BMP parity
  assert.equal(sliceCodeUnitsSafe("a".repeat(600), 500), "a".repeat(500));
  assert.equal(sliceCodeUnitsSafe("reason", 500), "reason");
  assert.equal(sliceCodeUnitsSafe("abc", 0), "");
});
