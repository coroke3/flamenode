import test from "node:test";
import assert from "node:assert/strict";
import { parseLegacyImportText } from "../src/legacyImport/parse.ts";
import { legacyImportPreviewLifecycleHeadroom } from "../src/legacyImport/previewEstimate.ts";

test("parseLegacyImportText ignores Object.prototype wrapper keys and guards non-string inputs", () => {
  Object.defineProperty(Object.prototype, "data", {
    value: [{ id: "polluted" }],
    writable: true,
    configurable: true,
  });
  try {
    const parsed = parseLegacyImportText("single.json", JSON.stringify({ id: "v1", title: "ok" }));
    assert.deepEqual(parsed.rows, [{ id: "v1", title: "ok" }]);
  } finally {
    delete Object.prototype.data;
  }

  assert.throws(
    () => parseLegacyImportText(null, null),
    /legacy-data\.json: 取り込める行を検出できませんでした。/,
  );
  assert.throws(
    () => parseLegacyImportText("broken.csv", 12345),
    /broken\.csv: 取り込める行を検出できませんでした。/,
  );
});

test("legacyImportPreviewLifecycleHeadroom handles non-string status/stage and null counts safely", () => {
  const headroom = legacyImportPreviewLifecycleHeadroom({
    status: undefined,
    attempt: 0,
    expiresAt: 0,
    progress: {
      stage: undefined,
      index: 0,
      counts: null,
    },
  });
  assert.equal(typeof headroom, "number");
  assert.ok(Number.isFinite(headroom) && headroom >= 0);
});
