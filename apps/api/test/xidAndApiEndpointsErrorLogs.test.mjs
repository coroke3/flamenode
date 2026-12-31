import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("MIG-0627 U11: xid/requests and admin/apiEndpoints do not log raw error objects", () => {
  for (const rel of [
    "../src/routes/xid/requests.ts",
    "../src/routes/admin/apiEndpoints.ts",
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, /console\.error\([^)]*,\s*error\b/);
  }
});
