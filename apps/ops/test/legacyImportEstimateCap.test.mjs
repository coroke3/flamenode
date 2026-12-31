import test from "node:test";
import assert from "node:assert/strict";
import { estimateSourceRows } from "../.test-dist/apps/ops/src/routes/admin/AdminLegacyImportPreviewView.js";

test("MIG-0737 U09: estimateSourceRows caps oversized JSON/CSV text at 2 MiB chars", () => {
  const oversized = "a".repeat(2 * 1024 * 1024 + 1);
  assert.equal(estimateSourceRows("data.json", oversized), null);
  assert.equal(estimateSourceRows("data.csv", oversized), null);
  assert.equal(estimateSourceRows("data.json", '[{"id":"1"},{"id":"2"}]'), 2);
  assert.equal(estimateSourceRows("data.csv", "id,title\n1,A\n2,B\n"), 2);
});
