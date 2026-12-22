import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./versionedPredicate.ts", import.meta.url), "utf8");

test("versionedPredicate.ts uses LF line endings", () => {
  assert.equal(source.includes("\r\n"), false);
});

test("versionedSlotWhere guards empty and >20 rows for D1 100-bind limit", () => {
  assert.match(source, /if\s*\(\s*rows\.length\s*===\s*0\s*\)\s*\{\s*throw new Error\("versioned_slot_where_empty"\);/);
  assert.match(source, /if\s*\(\s*rows\.length\s*>\s*20\s*\)\s*\{\s*throw new Error\("versioned_slot_where_too_many_rows"\);/);
});
