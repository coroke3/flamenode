import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("MIG-0633 U07: server-core xid/requests does not log raw error objects", () => {
  const src = readFileSync(new URL("../src/xid/requests.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /console\.error\([^)]*,\s*(?:error|reconciliationError)\b/);
});
