import test from "node:test";
import assert from "node:assert/strict";
import { readLegacyImportPreviewFiles } from "../src/routes/admin/legacyImportFiles.ts";
import { LEGACY_IMPORT_MAX_FILE_BYTES } from "../src/routes/admin/legacyImportInput.ts";

test("readLegacyImportPreviewFiles rejects oversized multibyte content without calling TextEncoder.encode", async () => {
  const originalEncode = TextEncoder.prototype.encode;
  let encodeCalls = 0;
  TextEncoder.prototype.encode = function (...args) {
    encodeCalls += 1;
    return originalEncode.apply(this, args);
  };

  try {
    // 3-byte Japanese char: floor(2 MiB / 3) + 1 chars has .length < 2 MiB but UTF-8 bytes > 2 MiB.
    const oversizedMultibyte = "あ".repeat(Math.floor(LEGACY_IMPORT_MAX_FILE_BYTES / 3) + 1);
    const result = await readLegacyImportPreviewFiles({
      formData: new FormData(),
      files: [{
        name: "spoofed.csv",
        size: 100,
        async text() { return oversizedMultibyte; },
      }],
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
    assert.match(result.body.message, /1ファイル2MBまでです/);
    assert.equal(encodeCalls, 0);
  } finally {
    TextEncoder.prototype.encode = originalEncode;
  }
});

test("readLegacyImportPreviewFiles accurately counts UTF-8 bytes for ASCII, BMP, and surrogate pairs", async () => {
  // 2 ASCII (2) + 1 2-byte char 'é' (2) + 1 3-byte char 'あ' (3) + 1 4-byte emoji '😀' (4) = 11 bytes.
  const payload = "abéあ😀";
  const result = await readLegacyImportPreviewFiles({
    formData: new FormData(),
    files: [{
      name: "small.json",
      size: 11,
      async text() { return payload; },
    }],
    parseText: (name) => ({ name, rows: [{ id: 1 }] }),
    selectRange: (file) => ({
      file,
      range: { fileName: file.name, sourceRows: 1, startRow: 1, endRow: 1, selectedRows: 1 },
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.rowCount, 1);
});
