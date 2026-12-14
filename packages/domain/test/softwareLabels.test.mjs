import test from "node:test";
import assert from "node:assert/strict";
import {
  SOFTWARE_LABEL_MAX_ITEMS,
  SOFTWARE_LABEL_MAX_LENGTH,
  normalizeSoftwareCatalogName,
  normalizeSoftwareKey,
  normalizeSoftwareLabels,
} from "@flamenode/domain/software/labels";

test("softwareLabels: normalizeSoftwareCatalogName trims, NFKC normalizes and lowercases", () => {
  assert.equal(normalizeSoftwareCatalogName("  Ｖｏｉｃｅｖｏｘ  "), "voicevox");
  assert.equal(normalizeSoftwareCatalogName("AviUtl  Plugin"), "aviutl plugin");
});

test("softwareLabels: normalizeSoftwareKey removes all whitespace", () => {
  assert.equal(normalizeSoftwareKey("AviUtl Plugin"), "aviutlplugin");
  assert.equal(normalizeSoftwareKey("  DaVinci   Resolve  "), "davinciresolve");
});

test("softwareLabels: normalizeSoftwareLabels parses delimiters and caps at limits", () => {
  assert.deepEqual(normalizeSoftwareLabels(null), []);
  assert.deepEqual(normalizeSoftwareLabels(""), []);
  assert.deepEqual(normalizeSoftwareLabels("A, B、 C"), ["A", "B", "C"]);

  // Deduplication by normalized key
  assert.deepEqual(normalizeSoftwareLabels(["Voicevox", "voicevox", "VOICEVOX"]), ["Voicevox"]);

  // Max length cap per label
  const longLabel = "a".repeat(100);
  const normalized = normalizeSoftwareLabels(longLabel);
  assert.equal(normalized[0].length, SOFTWARE_LABEL_MAX_LENGTH);

  // Max items cap
  const manyLabels = Array.from({ length: 30 }, (_, i) => `tool-${i}`);
  assert.equal(normalizeSoftwareLabels(manyLabels).length, SOFTWARE_LABEL_MAX_ITEMS);
});

test("softwareLabels: 21-distinct boundary caps at 20 while 20-deduped preserves all 20 distinct labels", () => {
  assert.equal(SOFTWARE_LABEL_MAX_ITEMS, 20);

  // Exactly 21 distinct labels -> capped at first 20
  const twentyOneDistinct = Array.from({ length: 21 }, (_, i) => `Tool-${i + 1}`);
  const capped = normalizeSoftwareLabels(twentyOneDistinct);
  assert.equal(capped.length, 20);
  assert.equal(capped[0], "Tool-1");
  assert.equal(capped[19], "Tool-20");
  assert.equal(capped.includes("Tool-21"), false);

  // Delimited string with 21 distinct labels -> capped at 20
  const cappedFromString = normalizeSoftwareLabels(twentyOneDistinct.join("、"));
  assert.deepEqual(cappedFromString, capped);

  // 25 raw entries with NFKC / case / whitespace duplicates collapsing to 20 distinct labels
  // Deduplication must happen before capping so the 20th distinct label is retained.
  const twentyDedupedRaw = [
    "Tool-1",
    "ｔｏｏｌ-1",
    "  TOOL-1  ",
    "Tool-2",
    "tool - 2",
    ...Array.from({ length: 18 }, (_, i) => `Tool-${i + 3}`),
    "TOOL-20",
    "Tool - 20",
  ];
  assert.equal(twentyDedupedRaw.length, 25);
  const deduped = normalizeSoftwareLabels(twentyDedupedRaw);
  assert.equal(deduped.length, 20);
  assert.equal(deduped[0], "Tool-1");
  assert.equal(deduped[19], "Tool-20");
});
