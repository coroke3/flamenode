import assert from "node:assert/strict";
import test from "node:test";
import { parseSnapshot } from "../src/xid/mergeCore.ts";

test("parseSnapshot throws domain error instead of TypeError on null, array, primitive, or oversized JSON", () => {
  for (const bad of ["", "null", "[]", "123", `"str"`, "x".repeat(2 * 1024 * 1024 + 16)]) {
    assert.throws(
      () => parseSnapshot(bad),
      /restore_snapshot_json をJSONとして解析できません/,
    );
  }
});
