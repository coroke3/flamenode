import test from "node:test";
import assert from "node:assert/strict";
import {
  findLegacyImportRangeIndex,
  nextLegacyImportRowRange,
  selectLegacyParsedFileRange,
} from "../src/legacyImport/range.ts";
import {
  legacyImportApplyProgressSummary,
  legacyImportSkipSnapshotFingerprint,
} from "../src/legacyImport/progress.ts";
import { legacyImportCpuBudgetErrors } from "../src/legacyImport/cpuBudget.ts";

test("range helpers ignore sparse holes and Array.prototype pollution, and single-read file.rows/name", () => {
  const sparse = new Array(2);
  sparse[0] = { startRow: 1, endRow: 10 };
  Object.defineProperty(Array.prototype, 1, {
    value: { startRow: 11, endRow: 20 },
    writable: true,
    configurable: true,
  });
  try {
    assert.equal(findLegacyImportRangeIndex(sparse, 11, 20), -1);
    assert.equal(nextLegacyImportRowRange(sparse, 1, 10), null);
    assert.equal(nextLegacyImportRowRange(sparse, 5, 10), null);
  } finally {
    delete Array.prototype[1];
  }

  let rowsReads = 0;
  let nameReads = 0;
  const getterFile = {
    get name() {
      nameReads += 1;
      return nameReads === 1 ? "videos.csv" : "mutated.csv";
    },
    get rows() {
      rowsReads += 1;
      return rowsReads === 1 ? [{ id: "v1" }, { id: "v2" }] : [];
    },
  };
  const selected = selectLegacyParsedFileRange(getterFile, { start: "1", end: "2" });
  assert.equal(rowsReads, 1);
  assert.equal(nameReads, 1);
  assert.equal(selected.range.fileName, "videos.csv");
  assert.equal(selected.range.selectedRows, 2);
  assert.equal(selected.file.rows.length, 2);
});

test("progress summary single-reads stage/index and ignores prototype-polluted sparse videoSoftwares", () => {
  const sparseSoftwares = new Array(1);
  Object.defineProperty(Array.prototype, 0, {
    value: { label: "PollutedSoft" },
    writable: true,
    configurable: true,
  });
  try {
    let stageReads = 0;
    let indexReads = 0;
    const summary = legacyImportApplyProgressSummary(
      {
        xUsers: [],
        videoSoftwares: sparseSoftwares,
        events: [{ id: "e1" }, { id: "e2" }],
        eventCustomQuestions: [],
        videos: [{ id: "v1" }],
      },
      {
        get stage() {
          stageReads += 1;
          return stageReads === 1 ? "events" : "complete";
        },
        get index() {
          indexReads += 1;
          return indexReads === 1 ? 1 : 99;
        },
      },
    );
    assert.equal(stageReads, 1);
    assert.equal(indexReads, 1);
    assert.equal(summary.stage, "events");
    assert.equal(summary.index, 1);
    assert.equal(summary.completed, 4);
  } finally {
    delete Array.prototype[0];
  }
});

test("legacyImportSkipSnapshotFingerprint ignores Array.prototype pollution on sparse ids", () => {
  const sparseIds = new Array(2);
  sparseIds[1] = "v1";
  const baseline = legacyImportSkipSnapshotFingerprint(sparseIds);
  Object.defineProperty(Array.prototype, 0, {
    value: "injected_id",
    writable: true,
    configurable: true,
  });
  try {
    assert.equal(legacyImportSkipSnapshotFingerprint(sparseIds), baseline);
  } finally {
    delete Array.prototype[0];
  }
});

test("legacyImportCpuBudgetErrors ignores sparse holes and Array.prototype pollution", () => {
  const sparseEvents = new Array(1);
  const sparseVideos = new Array(1);
  const sparseQuestions = new Array(1);
  Object.defineProperty(Array.prototype, 0, {
    value: { id: "polluted" },
    writable: true,
    configurable: true,
  });
  try {
    const errors = legacyImportCpuBudgetErrors({
      events: sparseEvents,
      eventStaff: [],
      videos: sparseVideos,
      videoEvents: [],
      videoMembers: [],
      videoChapters: [],
      videoSoftwares: [],
      videoCustomAnswers: [],
      eventCustomQuestions: sparseQuestions,
      xUsers: [],
      warnings: [],
    });
    assert.deepEqual(errors, []);
  } finally {
    delete Array.prototype[0];
  }
});
