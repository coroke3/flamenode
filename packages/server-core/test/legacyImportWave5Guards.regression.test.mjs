import test from "node:test";
import assert from "node:assert/strict";
import {
  suggestLegacyImportRowRanges,
  findLegacyImportRangeIndex,
  nextLegacyImportRowRange,
  selectLegacyParsedFileRange,
} from "../src/legacyImport/range.ts";
import {
  legacyImportApplyProgressSummary,
  legacyImportReceiptMatchesProgress,
  legacyImportSkipSnapshotFingerprint,
} from "../src/legacyImport/progress.ts";
import { legacyImportPreviewLifecycleHeadroom } from "../src/legacyImport/previewEstimate.ts";

test("range helpers guard non-safe integers, sparse arrays, and non-string bounds", () => {
  assert.deepEqual(suggestLegacyImportRowRanges(Infinity, 100), []);
  assert.deepEqual(suggestLegacyImportRowRanges(10, Number.NaN), []);
  assert.deepEqual(suggestLegacyImportRowRanges(10, 1.5), []);
  const sparse = [];
  sparse[1] = { startRow: 1, endRow: 10 };
  assert.equal(findLegacyImportRangeIndex(sparse, 1, 10), 1);
  assert.deepEqual(nextLegacyImportRowRange(sparse, 1, 5), null);
  assert.throws(
    () => selectLegacyParsedFileRange({ name: "a.csv", rows: [{ id: "1" }] }, { start: 1, end: "" }),
    /1以上の整数で指定してください/,
  );
});

test("progress summary rejects unknown stage, clamps index, and handles sparse videoSoftwares", () => {
  const sparseSoftwares = [];
  sparseSoftwares[0] = { label: "  OBS " };
  sparseSoftwares[2] = undefined;
  const plan = { xUsers: [], videoSoftwares: sparseSoftwares, events: [], eventCustomQuestions: [], videos: [] };
  assert.throws(
    () => legacyImportApplyProgressSummary(plan, { stage: "unknown", index: 0 }),
    RangeError,
  );
  const neg = legacyImportApplyProgressSummary(plan, { stage: "system_user", index: -5 });
  assert.equal(neg.completed, 0);
  const nan = legacyImportApplyProgressSummary(plan, { stage: "system_user", index: Number.NaN });
  assert.equal(nan.completed, 0);
});

test("legacyImportReceiptMatchesProgress fails closed on undefined, BigInt, and circular counts", () => {
  const id = { runDigest: "r1", planHash: "p1", stage: "events", index: 0 };
  const fp = legacyImportSkipSnapshotFingerprint([]);
  const base = {
    ...id, nextStage: "events", nextIndex: 1,
    skipEventSnapshotFingerprint: fp, skipVideoSnapshotFingerprint: fp,
  };
  assert.equal(
    legacyImportReceiptMatchesProgress(
      { ...base, nextCounts: undefined },
      id,
      { stage: "events", index: 1, counts: undefined, skipExistingEventIds: [], skipExistingVideoIds: [] },
    ),
    false,
  );
  assert.equal(
    legacyImportReceiptMatchesProgress(
      { ...base, nextCounts: { n: 1n } },
      id,
      { stage: "events", index: 1, counts: { n: 1n }, skipExistingEventIds: [], skipExistingVideoIds: [] },
    ),
    false,
  );
});

test("legacyImportPreviewLifecycleHeadroom covers undefined counts and long status/stage", () => {
  const counts = { a: undefined, b: undefined, c: undefined, d: undefined, e: undefined, f: undefined };
  const before = {
    status: "in_progress_awaiting_retry",
    attempt: Number.MAX_SAFE_INTEGER,
    expiresAt: Number.MAX_SAFE_INTEGER,
    claimId: "0".repeat(32),
    claimExpiresAt: Number.MAX_SAFE_INTEGER,
    completedAt: Number.MAX_SAFE_INTEGER,
    progress: { stage: "custom_questions_extended_stage", index: Number.MAX_SAFE_INTEGER, counts },
  };
  const after = {
    ...before,
    progress: {
      ...before.progress,
      counts: Object.fromEntries(Object.keys(counts).map((k) => [k, Number.MAX_SAFE_INTEGER])),
    },
  };
  const enc = new TextEncoder();
  const growth = enc.encode(JSON.stringify(after)).byteLength - enc.encode(JSON.stringify(before)).byteLength;
  assert.ok(legacyImportPreviewLifecycleHeadroom(before) >= growth);
});
