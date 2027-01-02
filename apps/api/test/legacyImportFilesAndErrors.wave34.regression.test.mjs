import test from "node:test";
import assert from "node:assert/strict";
import { readLegacyImportPreviewFiles } from "../src/routes/admin/legacyImportFiles.ts";
import {
  legacyImportPreviewFailure,
  legacyImportPreviewStoreFailure,
} from "../src/routes/admin/legacyImportErrors.ts";

test("readLegacyImportPreviewFiles rejects sparse/polluted files array and single-reads file.size and file.name", async () => {
  const sparse = new Array(1);
  Object.defineProperty(Array.prototype, 0, {
    value: { name: "polluted.json", size: 10, text: async () => '[{"id":"p1"}]' },
    writable: true,
    configurable: true,
  });
  try {
    const res = await readLegacyImportPreviewFiles({ formData: new FormData(), files: sparse });
    assert.equal(res.ok, false);
    assert.equal(res.status, 400);
  } finally {
    delete Array.prototype[0];
  }

  let sizeReads = 0;
  let nameReads = 0;
  const res = await readLegacyImportPreviewFiles({
    formData: new FormData(),
    files: [
      {
        get name() {
          nameReads += 1;
          return nameReads === 1 ? "videos.json" : "mutated.json";
        },
        get size() {
          sizeReads += 1;
          return sizeReads === 1 ? 16 : 99999999;
        },
        text: async () => '[{"id":"v1"}]',
      },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(sizeReads, 1);
  assert.equal(nameReads, 1);
  assert.equal(res.fileRanges[0].fileName, "videos.json");
});

test("legacyImportPreviewFailure and StoreFailure single-read kind, transientDb, and code (TOCTOU)", () => {
  let transientReads = 0;
  const other = legacyImportPreviewFailure({
    kind: "other",
    get transientDb() {
      transientReads += 1;
      return transientReads === 1;
    },
  });
  assert.equal(transientReads, 1);
  assert.equal(other.status, 503);
  assert.equal(other.body.retryable, true);
  assert.equal(other.body.requires_repreview, false);

  let codeReads = 0;
  const storeErr = legacyImportPreviewStoreFailure({
    kind: "preview_error",
    message: "too large",
    get code() {
      codeReads += 1;
      return codeReads === 1 ? "plan_too_large" : "not_found";
    },
  });
  assert.equal(codeReads, 1);
  assert.equal(storeErr.status, 413);
  assert.equal(storeErr.body.preview_error_code, "plan_too_large");
});
