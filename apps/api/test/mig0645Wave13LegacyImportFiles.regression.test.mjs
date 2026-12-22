import assert from "node:assert/strict";
import test from "node:test";
import { readLegacyImportPreviewFiles } from "../src/routes/admin/legacyImportFiles.ts";
import {
  LEGACY_IMPORT_MAX_FILE_BYTES,
  LEGACY_IMPORT_MAX_TOTAL_BYTES,
} from "../src/routes/admin/legacyImportInput.ts";

test("MIG-0645 Wave 13: rejecting file.text() returns structured 400 error", async () => {
  const result = await readLegacyImportPreviewFiles({
    formData: new FormData(),
    files: [
      {
        name: "broken.csv",
        size: 16,
        text: async () => {
          throw new Error("stream read failed");
        },
      },
    ],
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 400);
    assert.equal(result.body.ok, false);
    assert.match(result.body.message, /stream read failed/);
  }
});

test("MIG-0645 Wave 13: spoofed file.size cannot bypass per-file actual UTF-8 byte limit", async () => {
  let parseCalls = 0;
  const oversizedText = "a".repeat(LEGACY_IMPORT_MAX_FILE_BYTES + 1);
  const result = await readLegacyImportPreviewFiles({
    formData: new FormData(),
    files: [
      {
        name: "spoofed.json",
        size: 10,
        text: async () => oversizedText,
      },
    ],
    parseText: (name) => {
      parseCalls += 1;
      return { name, rows: [] };
    },
  });
  assert.equal(parseCalls, 0);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 400);
    assert.match(result.body.message, /1ファイル2MBまで/);
  }
});

test("MIG-0645 Wave 13: spoofed file.size cannot bypass cumulative actual UTF-8 total byte limit", async () => {
  let parseCalls = 0;
  const chunkSize = Math.floor(LEGACY_IMPORT_MAX_TOTAL_BYTES / 3) + 1024;
  const chunkText = "a".repeat(chunkSize);
  const files = [1, 2, 3].map((i) => ({
    name: `part${i}.json`,
    size: 10,
    text: async () => chunkText,
  }));
  const result = await readLegacyImportPreviewFiles({
    formData: new FormData(),
    files,
    parseText: (name) => {
      parseCalls += 1;
      return { name, rows: [{ id: name }] };
    },
    selectRange: (file) => ({
      file,
      range: { fileName: file.name, sourceRows: 1, startRow: 1, endRow: 1, selectedRows: 1 },
    }),
  });
  assert.equal(parseCalls, 2, "third file exceeding cumulative actual UTF-8 bytes must not be parsed");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.status, 400);
    assert.match(result.body.message, /ファイル合計は4MBまで/);
  }
});
