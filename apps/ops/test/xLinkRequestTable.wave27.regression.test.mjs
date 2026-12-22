import test from "node:test";
import assert from "node:assert/strict";
import {
  formatRequestTime,
  safeDiscordImageUrl,
  xIdProfileSegment,
} from "../.test-dist/apps/ops/src/components/xid/XLinkRequestTable.js";

test("MIG-0732 Wave 27: formatRequestTime returns '-' for non-number or non-finite inputs instead of epoch 1970", () => {
  for (const bad of [null, undefined, "", false, NaN, Infinity, -Infinity, "1700000000"]) {
    assert.equal(formatRequestTime(bad), "-");
  }
  assert.notEqual(formatRequestTime(1_700_000_000), "-");
});

test("MIG-0732 Wave 27: safeDiscordImageUrl and xIdProfileSegment fail closed on non-string inputs", () => {
  for (const bad of [null, undefined, 123, {}, []]) {
    assert.equal(safeDiscordImageUrl(bad), undefined);
    assert.equal(xIdProfileSegment(bad), undefined);
  }
});
