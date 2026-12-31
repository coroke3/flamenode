import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_DELETE_CONFIRMATION_PHRASE,
  DEFAULT_MAX_APPLY_ROWS,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MIN_PAGE_SIZE,
  SPREADSHEET_DIFF_APPLY_STATUSES,
  SPREADSHEET_DIFF_CHANGE_KINDS,
  SPREADSHEET_DIFF_ELIGIBLE_KINDS,
  SPREADSHEET_DIFF_FILTER_KINDS,
  SPREADSHEET_DIFF_PREVIEW_SCHEMA_VERSION,
  buildSpreadsheetDiffApplyPayload,
  createSpreadsheetDiffPreviewState,
  isEligibleChangeKind,
  reduceSpreadsheetDiffPreviewState,
  selectCanSubmitSpreadsheetDiffApply,
  selectFilteredSpreadsheetDiffRows,
  selectHasSelectedDeleteRows,
  selectSelectedSpreadsheetDiffRows,
  selectSpreadsheetDiffPageRows,
  selectSpreadsheetDiffPagination,
  selectSpreadsheetDiffSummary,
  serializeSpreadsheetDiffApplyPayload,
  validateSpreadsheetDiffApply,
} from "../.test-dist/apps/ops/src/lib/admin-spreadsheet-diff-preview-state.js";

function sampleRows() {
  return [
    {
      rowNumber: 5,
      entityKey: "evt-005",
      changeKind: "error",
      fieldDiffs: [{ field: "title", before: "Old 5", after: "" }],
      errorMessages: ["title is required"],
    },
    {
      rowNumber: 2,
      entityKey: "evt-002",
      changeKind: "update",
      fieldDiffs: [
        { field: "status", before: "draft", after: "published" },
        { field: "name", before: "Beta", after: "Beta v2" },
      ],
      errorMessages: [],
    },
    {
      rowNumber: 1,
      entityKey: "evt-001",
      changeKind: "create",
      fieldDiffs: [{ field: "name", before: null, after: "Alpha" }],
      errorMessages: [],
    },
    {
      rowNumber: 4,
      entityKey: "evt-004",
      changeKind: "unchanged",
      fieldDiffs: [],
      errorMessages: [],
    },
    {
      rowNumber: 3,
      entityKey: "evt-003",
      changeKind: "delete",
      fieldDiffs: [{ field: "name", before: "Gamma", after: null }],
      errorMessages: [],
    },
  ];
}

function makeRows(count, kind = "create") {
  return Array.from({ length: count }, (_, idx) => ({
    rowNumber: idx + 1,
    entityKey: `row-${String(idx + 1).padStart(3, "0")}`,
    changeKind: kind,
    fieldDiffs: [{ field: "title", before: null, after: `Title ${idx + 1}` }],
    errorMessages: [],
  }));
}

describe("constants and eligibility", () => {
  it("exports frozen schema version and enum lists", () => {
    assert.equal(SPREADSHEET_DIFF_PREVIEW_SCHEMA_VERSION, 1);
    assert.equal(Object.isFrozen(SPREADSHEET_DIFF_CHANGE_KINDS), true);
    assert.equal(Object.isFrozen(SPREADSHEET_DIFF_FILTER_KINDS), true);
    assert.equal(Object.isFrozen(SPREADSHEET_DIFF_ELIGIBLE_KINDS), true);
    assert.equal(Object.isFrozen(SPREADSHEET_DIFF_APPLY_STATUSES), true);
  });

  it("exports expected constant values", () => {
    assert.deepEqual(SPREADSHEET_DIFF_CHANGE_KINDS, [
      "create",
      "update",
      "delete",
      "unchanged",
      "error",
    ]);
    assert.deepEqual(SPREADSHEET_DIFF_FILTER_KINDS, [
      "all",
      "create",
      "update",
      "delete",
      "unchanged",
      "error",
    ]);
    assert.deepEqual(SPREADSHEET_DIFF_ELIGIBLE_KINDS, ["create", "update", "delete"]);
    assert.equal(DEFAULT_PAGE_SIZE, 25);
    assert.equal(MIN_PAGE_SIZE, 1);
    assert.equal(MAX_PAGE_SIZE, 200);
    assert.equal(DEFAULT_MAX_APPLY_ROWS, 100);
    assert.equal(DEFAULT_DELETE_CONFIRMATION_PHRASE, "DELETE");
  });

  it("isEligibleChangeKind returns true only for create/update/delete", () => {
    assert.equal(isEligibleChangeKind("create"), true);
    assert.equal(isEligibleChangeKind("update"), true);
    assert.equal(isEligibleChangeKind("delete"), true);
    assert.equal(isEligibleChangeKind("unchanged"), false);
    assert.equal(isEligibleChangeKind("error"), false);
  });
});

describe("createSpreadsheetDiffPreviewState", () => {
  it("creates default empty frozen state", () => {
    const state = createSpreadsheetDiffPreviewState();
    assert.equal(state.schemaVersion, 1);
    assert.equal(state.source, "/admin/spreadsheet");
    assert.deepEqual(state.rows, []);
    assert.equal(state.filterKind, "all");
    assert.equal(state.searchQuery, "");
    assert.equal(state.page, 1);
    assert.equal(state.pageSize, DEFAULT_PAGE_SIZE);
    assert.equal(state.maxApplyRows, DEFAULT_MAX_APPLY_ROWS);
    assert.deepEqual(state.selectedRowNumbers, []);
    assert.equal(state.deleteConfirmed, false);
    assert.equal(state.deleteConfirmationText, "");
    assert.equal(state.deleteConfirmationPhrase, "DELETE");
    assert.equal(state.applyStatus, "idle");
    assert.equal(state.lastError, null);
    assert.equal(state.lastResult, null);
    assert.equal(Object.isFrozen(state), true);
  });

  it("sorts rows by rowNumber and sorts fieldDiffs by field name", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    assert.deepEqual(
      state.rows.map((r) => r.rowNumber),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      state.rows[1].fieldDiffs.map((d) => d.field),
      ["name", "status"],
    );
  });

  it("deduplicates rows by rowNumber keeping latest entry", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: [
        { rowNumber: 2, entityKey: "old", changeKind: "create", fieldDiffs: [], errorMessages: [] },
        { rowNumber: 2, entityKey: "new", changeKind: "update", fieldDiffs: [], errorMessages: [] },
      ],
    });
    assert.equal(state.rows.length, 1);
    assert.equal(state.rows[0].entityKey, "new");
    assert.equal(state.rows[0].changeKind, "update");
  });

  it("drops rows with invalid or non-positive rowNumber", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: [
        { rowNumber: 0, entityKey: "zero", changeKind: "create", fieldDiffs: [], errorMessages: [] },
        { rowNumber: -3, entityKey: "neg", changeKind: "create", fieldDiffs: [], errorMessages: [] },
        { rowNumber: Number.NaN, entityKey: "nan", changeKind: "create", fieldDiffs: [], errorMessages: [] },
        { rowNumber: 1.9, entityKey: "ok", changeKind: "create", fieldDiffs: [], errorMessages: [] },
      ],
    });
    assert.deepEqual(state.rows.map((r) => r.rowNumber), [1]);
    assert.equal(state.rows[0].entityKey, "ok");
  });

  it("normalizes non-finite numeric scalars in fieldDiffs to null", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: [
        {
          rowNumber: 1,
          entityKey: "e1",
          changeKind: "update",
          fieldDiffs: [{ field: "score", before: Number.POSITIVE_INFINITY, after: Number.NaN }],
          errorMessages: [],
        },
      ],
    });
    assert.equal(state.rows[0].fieldDiffs[0].before, null);
    assert.equal(state.rows[0].fieldDiffs[0].after, null);
  });

  it("normalizes unknown changeKind to error", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: [
        { rowNumber: 1, entityKey: "e1", changeKind: "bogus", fieldDiffs: [], errorMessages: [] },
      ],
    });
    assert.equal(state.rows[0].changeKind, "error");
  });

  it("normalizes unknown filterKind to all and applyStatus to idle", () => {
    const state = createSpreadsheetDiffPreviewState({
      filterKind: "unknown",
      applyStatus: "unknown",
    });
    assert.equal(state.filterKind, "all");
    assert.equal(state.applyStatus, "idle");
  });

  it("clamps pageSize within [MIN_PAGE_SIZE, MAX_PAGE_SIZE]", () => {
    assert.equal(createSpreadsheetDiffPreviewState({ pageSize: 0 }).pageSize, MIN_PAGE_SIZE);
    assert.equal(createSpreadsheetDiffPreviewState({ pageSize: -10 }).pageSize, MIN_PAGE_SIZE);
    assert.equal(createSpreadsheetDiffPreviewState({ pageSize: 999 }).pageSize, MAX_PAGE_SIZE);
    assert.equal(
      createSpreadsheetDiffPreviewState({ pageSize: Number.NaN }).pageSize,
      DEFAULT_PAGE_SIZE,
    );
  });

  it("clamps initial page to available pages", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      pageSize: 2,
      page: 99,
    });
    assert.equal(state.page, 3);
  });

  it("clamps negative or NaN initial page to 1", () => {
    assert.equal(createSpreadsheetDiffPreviewState({ rows: sampleRows(), page: -5 }).page, 1);
    assert.equal(
      createSpreadsheetDiffPreviewState({ rows: sampleRows(), page: Number.NaN }).page,
      1,
    );
  });

  it("sanitizes initial selectedRowNumbers to eligible unique sorted rows within maxApplyRows", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [5, 4, 3, 2, 2, 99, 1],
      maxApplyRows: 2,
    });
    assert.deepEqual(state.selectedRowNumbers, [2, 3]);
  });

  it("clears deleteConfirmed and deleteConfirmationText when no delete rows are selected", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 2],
      deleteConfirmed: true,
      deleteConfirmationText: "DELETE",
    });
    assert.equal(state.deleteConfirmed, false);
    assert.equal(state.deleteConfirmationText, "");
  });

  it("trims custom deleteConfirmationPhrase and falls back to default when blank", () => {
    const custom = createSpreadsheetDiffPreviewState({ deleteConfirmationPhrase: "  CONFIRM  " });
    assert.equal(custom.deleteConfirmationPhrase, "CONFIRM");
    const blank = createSpreadsheetDiffPreviewState({ deleteConfirmationPhrase: "   " });
    assert.equal(blank.deleteConfirmationPhrase, "DELETE");
  });

  it("does not mutate input arrays or row objects and deeply freezes state", () => {
    const rows = sampleRows();
    const selected = [2, 1];
    const state = createSpreadsheetDiffPreviewState({ rows, selectedRowNumbers: selected });
    rows[0].entityKey = "mutated";
    rows[1].fieldDiffs[0].after = "mutated";
    selected.push(999);

    assert.equal(state.rows[4].entityKey, "evt-005");
    assert.equal(state.rows[1].fieldDiffs[0].after, "Beta v2");
    assert.deepEqual(state.selectedRowNumbers, [1, 2]);
    assert.equal(Object.isFrozen(state.rows), true);
    assert.equal(Object.isFrozen(state.rows[1].fieldDiffs), true);
    assert.equal(Object.isFrozen(state.rows[1].fieldDiffs[0]), true);
    assert.equal(Object.isFrozen(state.selectedRowNumbers), true);
  });

  it("normalizes lastResult when provided", () => {
    const state = createSpreadsheetDiffPreviewState({
      lastResult: {
        appliedRowNumbers: [3, 1, 1],
        failedRows: [
          { rowNumber: 4, message: "err4" },
          { rowNumber: 2, message: "err2" },
        ],
        serverMessage: "partial ok",
      },
    });
    assert.deepEqual(state.lastResult.appliedRowNumbers, [1, 3]);
    assert.deepEqual(state.lastResult.failedRows, [
      { rowNumber: 2, message: "err2" },
      { rowNumber: 4, message: "err4" },
    ]);
    assert.equal(state.lastResult.serverMessage, "partial ok");
    assert.equal(Object.isFrozen(state.lastResult.appliedRowNumbers), true);
  });
});

describe("filtering and search", () => {
  it("returns all rows when filterKind is all and searchQuery is empty", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    assert.equal(selectFilteredSpreadsheetDiffRows(state).length, 5);
  });

  it("filters by each changeKind accurately", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    for (const kind of SPREADSHEET_DIFF_CHANGE_KINDS) {
      state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_FILTER_KIND", filterKind: kind });
      const filtered = selectFilteredSpreadsheetDiffRows(state);
      assert.equal(filtered.length, 1);
      assert.equal(filtered[0].changeKind, kind);
    }
  });

  it("resets page to 1 when filterKind changes", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: makeRows(10), pageSize: 2, page: 3 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_FILTER_KIND", filterKind: "create" });
    assert.equal(state.page, 1);
  });

  it("searches case-insensitively by entityKey with whitespace trimming", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_SEARCH_QUERY",
      searchQuery: "  EVT-003 ",
    });
    assert.deepEqual(
      selectFilteredSpreadsheetDiffRows(state).map((r) => r.rowNumber),
      [3],
    );
  });

  it("searches by rowNumber", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_SEARCH_QUERY", searchQuery: "4" });
    assert.deepEqual(
      selectFilteredSpreadsheetDiffRows(state).map((r) => r.rowNumber),
      [4],
    );
  });

  it("searches by field name, before value, and after value", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_SEARCH_QUERY",
      searchQuery: "published",
    });
    assert.deepEqual(selectFilteredSpreadsheetDiffRows(state).map((r) => r.rowNumber), [2]);

    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_SEARCH_QUERY",
      searchQuery: "gamma",
    });
    assert.deepEqual(selectFilteredSpreadsheetDiffRows(state).map((r) => r.rowNumber), [3]);
  });

  it("searches by errorMessages", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_SEARCH_QUERY",
      searchQuery: "required",
    });
    assert.deepEqual(selectFilteredSpreadsheetDiffRows(state).map((r) => r.rowNumber), [5]);
  });

  it("combines filterKind and searchQuery", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_FILTER_KIND", filterKind: "create" });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_SEARCH_QUERY",
      searchQuery: "evt-002",
    });
    assert.deepEqual(selectFilteredSpreadsheetDiffRows(state), []);
  });

  it("resets page to 1 when searchQuery changes", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: makeRows(10), pageSize: 2, page: 4 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_SEARCH_QUERY", searchQuery: "row-" });
    assert.equal(state.page, 1);
  });

  it("returns same reference when setting identical filterKind on page 1", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    const next = reduceSpreadsheetDiffPreviewState(state, { type: "SET_FILTER_KIND", filterKind: "all" });
    assert.equal(next, state);
  });
});

describe("pagination", () => {
  it("computes pagination metadata for empty rows", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: [] });
    assert.deepEqual(selectSpreadsheetDiffPagination(state), {
      page: 1,
      pageSize: 25,
      totalItems: 0,
      totalPages: 1,
      startIndex: 0,
      endIndex: 0,
      hasPreviousPage: false,
      hasNextPage: false,
    });
  });

  it("slices page rows accurately across pages", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows(), pageSize: 2 });
    assert.deepEqual(selectSpreadsheetDiffPageRows(state).map((r) => r.rowNumber), [1, 2]);
    assert.equal(selectSpreadsheetDiffPagination(state).hasPreviousPage, false);
    assert.equal(selectSpreadsheetDiffPagination(state).hasNextPage, true);

    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_PAGE", page: 2 });
    assert.deepEqual(selectSpreadsheetDiffPageRows(state).map((r) => r.rowNumber), [3, 4]);
    assert.equal(selectSpreadsheetDiffPagination(state).hasPreviousPage, true);
    assert.equal(selectSpreadsheetDiffPagination(state).hasNextPage, true);

    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_PAGE", page: 3 });
    assert.deepEqual(selectSpreadsheetDiffPageRows(state).map((r) => r.rowNumber), [5]);
    assert.equal(selectSpreadsheetDiffPagination(state).hasNextPage, false);
  });

  it("clamps SET_PAGE below 1 and above totalPages", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows(), pageSize: 2, page: 2 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_PAGE", page: 0 });
    assert.equal(state.page, 1);

    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_PAGE", page: 100 });
    assert.equal(state.page, 3);
  });

  it("SET_PAGE_SIZE clamps and resets page to 1", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows(), pageSize: 2, page: 3 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_PAGE_SIZE", pageSize: 500 });
    assert.equal(state.pageSize, MAX_PAGE_SIZE);
    assert.equal(state.page, 1);

    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_PAGE_SIZE", pageSize: -2 });
    assert.equal(state.pageSize, MIN_PAGE_SIZE);
    assert.equal(state.page, 1);
  });

  it("SET_PAGE returns same reference when clamped page is unchanged", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows(), pageSize: 2, page: 3 });
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "SET_PAGE", page: 99 }), state);
  });
});

describe("selection transitions", () => {
  it("selects eligible create, update, and delete rows in sorted order", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 3 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 1 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 2 });
    assert.deepEqual(state.selectedRowNumbers, [1, 2, 3]);
    assert.deepEqual(
      selectSelectedSpreadsheetDiffRows(state).map((r) => r.entityKey),
      ["evt-001", "evt-002", "evt-003"],
    );
  });

  it("rejects unchanged, error, unknown, duplicate, and NaN rows", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 4 }), state);
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 5 }), state);
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 999 }), state);
    assert.equal(
      reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: Number.NaN }),
      state,
    );

    const once = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 1 });
    const twice = reduceSpreadsheetDiffPreviewState(once, { type: "SELECT_ROW", rowNumber: 1 });
    assert.equal(twice, once);
  });

  it("deselects a row and ignores deselecting unselected rows", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 2],
    });
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "DESELECT_ROW", rowNumber: 99 }), state);
    state = reduceSpreadsheetDiffPreviewState(state, { type: "DESELECT_ROW", rowNumber: 1 });
    assert.deepEqual(state.selectedRowNumbers, [2]);
  });

  it("TOGGLE_ROW selects eligible row and deselects selected row", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "TOGGLE_ROW", rowNumber: 2 });
    assert.deepEqual(state.selectedRowNumbers, [2]);
    state = reduceSpreadsheetDiffPreviewState(state, { type: "TOGGLE_ROW", rowNumber: 2 });
    assert.deepEqual(state.selectedRowNumbers, []);
    // toggling ineligible row is a no-op
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "TOGGLE_ROW", rowNumber: 5 }), state);
  });

  it("enforces maxApplyRows for SELECT_ROW", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: makeRows(5), maxApplyRows: 2 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 1 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 2 });
    const blocked = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 3 });
    assert.equal(blocked, state);
    assert.deepEqual(blocked.selectedRowNumbers, [1, 2]);
  });

  it("SELECT_VISIBLE_ELIGIBLE selects only eligible rows on the current page", () => {
    let state = createSpreadsheetDiffPreviewState({ rows: sampleRows(), pageSize: 2, page: 1 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_VISIBLE_ELIGIBLE" });
    assert.deepEqual(state.selectedRowNumbers, [1, 2]);

    state = reduceSpreadsheetDiffPreviewState(state, { type: "SET_PAGE", page: 2 });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_VISIBLE_ELIGIBLE" });
    // row 3 is delete (eligible), row 4 is unchanged (ignored)
    assert.deepEqual(state.selectedRowNumbers, [1, 2, 3]);
  });

  it("SELECT_ALL_ELIGIBLE respects filterKind, searchQuery, and maxApplyRows", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: makeRows(10, "update"),
      maxApplyRows: 4,
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ALL_ELIGIBLE" });
    assert.deepEqual(state.selectedRowNumbers, [1, 2, 3, 4]);

    let filtered = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    filtered = reduceSpreadsheetDiffPreviewState(filtered, {
      type: "SET_FILTER_KIND",
      filterKind: "error",
    });
    assert.equal(
      reduceSpreadsheetDiffPreviewState(filtered, { type: "SELECT_ALL_ELIGIBLE" }),
      filtered,
    );
  });

  it("CLEAR_SELECTION clears selected rows and delete confirmation", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 3],
      deleteConfirmed: true,
      deleteConfirmationText: "DELETE",
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "CLEAR_SELECTION" });
    assert.deepEqual(state.selectedRowNumbers, []);
    assert.equal(state.deleteConfirmed, false);
    assert.equal(state.deleteConfirmationText, "");
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "CLEAR_SELECTION" }), state);
  });

  it("clears deleteConfirmed when last delete row is deselected", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 3],
      deleteConfirmed: true,
      deleteConfirmationText: "DELETE",
    });
    assert.equal(selectHasSelectedDeleteRows(state), true);
    state = reduceSpreadsheetDiffPreviewState(state, { type: "DESELECT_ROW", rowNumber: 3 });
    assert.equal(selectHasSelectedDeleteRows(state), false);
    assert.equal(state.deleteConfirmed, false);
    assert.equal(state.deleteConfirmationText, "");
  });
});

describe("delete confirmation and validation", () => {
  it("fails validation when no rows are selected", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    const result = validateSpreadsheetDiffApply(state);
    assert.equal(result.valid, false);
    assert.equal(result.issues[0].code, "NO_ROWS_SELECTED");
    assert.equal(selectCanSubmitSpreadsheetDiffApply(state), false);
  });

  it("passes validation for create/update selection without delete confirmation", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 2],
    });
    const result = validateSpreadsheetDiffApply(state);
    assert.equal(result.valid, true);
    assert.deepEqual(result.issues, []);
    assert.equal(selectCanSubmitSpreadsheetDiffApply(state), true);
  });

  it("requires both deleteConfirmed and matching phrase when delete row is selected", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [3],
    });
    const bothMissing = validateSpreadsheetDiffApply(state);
    assert.equal(bothMissing.valid, false);
    assert.deepEqual(
      bothMissing.issues.map((i) => i.code),
      ["DELETE_CONFIRMATION_REQUIRED", "DELETE_CONFIRMATION_PHRASE_MISMATCH"],
    );

    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_DELETE_CONFIRMED",
      deleteConfirmed: true,
    });
    const phraseMissing = validateSpreadsheetDiffApply(state);
    assert.equal(phraseMissing.valid, false);
    assert.deepEqual(
      phraseMissing.issues.map((i) => i.code),
      ["DELETE_CONFIRMATION_PHRASE_MISMATCH"],
    );

    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_DELETE_CONFIRMATION_TEXT",
      text: "delete", // case-sensitive
    });
    assert.equal(validateSpreadsheetDiffApply(state).valid, false);

    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_DELETE_CONFIRMATION_TEXT",
      text: " DELETE ",
    });
    assert.equal(validateSpreadsheetDiffApply(state).valid, true);
  });

  it("supports custom delete confirmation phrase", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [3],
      deleteConfirmationPhrase: "REMOVE-ROWS",
      deleteConfirmed: true,
      deleteConfirmationText: "DELETE",
    });
    assert.equal(validateSpreadsheetDiffApply(state).valid, false);
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_DELETE_CONFIRMATION_TEXT",
      text: "REMOVE-ROWS",
    });
    assert.equal(validateSpreadsheetDiffApply(state).valid, true);
  });

  it("reports ALREADY_SUBMITTING when applyStatus is submitting", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1],
      applyStatus: "submitting",
    });
    const result = validateSpreadsheetDiffApply(state);
    assert.equal(result.valid, false);
    assert.ok(result.issues.some((i) => i.code === "ALREADY_SUBMITTING"));
  });

  it("reports MAX_APPLY_ROWS_EXCEEDED, INELIGIBLE_ROW_SELECTED, and UNKNOWN_ROW_SELECTED for forged state", () => {
    const base = createSpreadsheetDiffPreviewState({ rows: sampleRows(), maxApplyRows: 1 });
    const forged = { ...base, selectedRowNumbers: [1, 4, 99] };
    const result = validateSpreadsheetDiffApply(forged);
    assert.equal(result.valid, false);
    const codes = result.issues.map((i) => i.code);
    assert.ok(codes.includes("MAX_APPLY_ROWS_EXCEEDED"));
    assert.ok(codes.includes("INELIGIBLE_ROW_SELECTED"));
    assert.ok(codes.includes("UNKNOWN_ROW_SELECTED"));
  });
});

describe("summary selector", () => {
  it("computes full row breakdown and capacity accurately", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 3],
      filterKind: "all",
      maxApplyRows: 10,
    });
    assert.deepEqual(selectSpreadsheetDiffSummary(state), {
      totalRows: 5,
      filteredRows: 5,
      eligibleRows: 3,
      selectedRows: 2,
      selectedCreateRows: 1,
      selectedUpdateRows: 0,
      selectedDeleteRows: 1,
      createRows: 1,
      updateRows: 1,
      deleteRows: 1,
      unchangedRows: 1,
      errorRows: 1,
      maxApplyRows: 10,
      remainingApplyCapacity: 8,
      requiresDeleteConfirmation: true,
    });
  });

  it("reports filteredRows independently from totalRows", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      filterKind: "update",
    });
    const summary = selectSpreadsheetDiffSummary(state);
    assert.equal(summary.totalRows, 5);
    assert.equal(summary.filteredRows, 1);
    assert.equal(summary.requiresDeleteConfirmation, false);
  });
});

describe("payload building and serialization", () => {
  it("builds deterministic frozen payload for create/update selection", () => {
    const state = createSpreadsheetDiffPreviewState({
      source: "/admin/import",
      rows: sampleRows(),
      selectedRowNumbers: [2, 1],
    });
    const payload = buildSpreadsheetDiffApplyPayload(state);
    assert.equal(Object.isFrozen(payload), true);
    assert.equal(Object.isFrozen(payload.rows), true);
    assert.deepEqual(payload, {
      schemaVersion: 1,
      source: "/admin/import",
      deleteConfirmed: false,
      deleteConfirmationPhrase: null,
      rows: [
        {
          rowNumber: 1,
          entityKey: "evt-001",
          changeKind: "create",
          fieldDiffs: [{ field: "name", before: null, after: "Alpha" }],
        },
        {
          rowNumber: 2,
          entityKey: "evt-002",
          changeKind: "update",
          fieldDiffs: [
            { field: "name", before: "Beta", after: "Beta v2" },
            { field: "status", before: "draft", after: "published" },
          ],
        },
      ],
    });
  });

  it("includes deleteConfirmed and phrase when delete row is selected and confirmed", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [3],
      deleteConfirmed: true,
      deleteConfirmationText: "DELETE",
    });
    const payload = buildSpreadsheetDiffApplyPayload(state);
    assert.equal(payload.deleteConfirmed, true);
    assert.equal(payload.deleteConfirmationPhrase, "DELETE");
  });

  it("produces identical serialized JSON regardless of input row order", () => {
    const s1 = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [2, 1],
    });
    const s2 = createSpreadsheetDiffPreviewState({
      rows: sampleRows().reverse(),
      selectedRowNumbers: [1, 2],
    });
    assert.equal(
      serializeSpreadsheetDiffApplyPayload(s1),
      serializeSpreadsheetDiffApplyPayload(s2),
    );
  });

  it("throws when building payload for invalid state", () => {
    const empty = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    assert.throws(() => buildSpreadsheetDiffApplyPayload(empty), /Cannot build/);

    const unconfirmedDelete = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [3],
    });
    assert.throws(() => serializeSpreadsheetDiffApplyPayload(unconfirmedDelete), /Cannot build/);
  });
});

describe("submit lifecycle and reconciliation", () => {
  it("SUBMIT_START sets lastError and stays idle when invalid", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows() });
    const next = reduceSpreadsheetDiffPreviewState(state, { type: "SUBMIT_START" });
    assert.equal(next.applyStatus, "idle");
    assert.match(next.lastError, /Select at least one/);
  });

  it("SUBMIT_START transitions to submitting when valid", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 2],
      lastError: "previous error",
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SUBMIT_START" });
    assert.equal(state.applyStatus, "submitting");
    assert.equal(state.lastError, null);
    assert.equal(state.lastResult, null);
  });

  it("blocks selection and confirmation mutations while submitting", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 3],
      deleteConfirmed: true,
      deleteConfirmationText: "DELETE",
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SUBMIT_START" });
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ROW", rowNumber: 2 }), state);
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "DESELECT_ROW", rowNumber: 1 }), state);
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_VISIBLE_ELIGIBLE" }), state);
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ALL_ELIGIBLE" }), state);
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "CLEAR_SELECTION" }), state);
    assert.equal(
      reduceSpreadsheetDiffPreviewState(state, { type: "SET_DELETE_CONFIRMED", deleteConfirmed: false }),
      state,
    );
    assert.equal(
      reduceSpreadsheetDiffPreviewState(state, { type: "SET_DELETE_CONFIRMATION_TEXT", text: "" }),
      state,
    );
  });

  it("SUBMIT_SUCCEEDED reconciles fully applied rows to unchanged and clears selection", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 2],
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SUBMIT_START" });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SUBMIT_SUCCEEDED",
      result: { appliedRowNumbers: [1, 2], failedRows: [], serverMessage: "ok" },
    });
    assert.equal(state.applyStatus, "succeeded");
    assert.equal(state.lastError, null);
    assert.deepEqual(state.selectedRowNumbers, []);
    assert.equal(state.rows[0].changeKind, "unchanged");
    assert.deepEqual(state.rows[0].fieldDiffs, []);
    assert.equal(state.rows[1].changeKind, "unchanged");
  });

  it("SUBMIT_SUCCEEDED sets partial status when both applied and failed rows exist", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 2],
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SUBMIT_START" });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SUBMIT_SUCCEEDED",
      result: {
        appliedRowNumbers: [1],
        failedRows: [{ rowNumber: 2, message: "conflict" }],
        serverMessage: "1 applied, 1 failed",
      },
    });
    assert.equal(state.applyStatus, "partial");
    assert.equal(state.lastError, "1 applied, 1 failed");
    assert.deepEqual(state.selectedRowNumbers, []);
    assert.equal(state.rows[0].changeKind, "unchanged");
    assert.equal(state.rows[1].changeKind, "error");
    assert.deepEqual(state.rows[1].errorMessages, ["conflict"]);
  });

  it("SUBMIT_SUCCEEDED sets failed status when only failedRows are returned", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1],
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SUBMIT_START" });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SUBMIT_SUCCEEDED",
      result: {
        appliedRowNumbers: [],
        failedRows: [{ rowNumber: 1, message: "duplicate key" }],
        serverMessage: null,
      },
    });
    assert.equal(state.applyStatus, "failed");
    assert.equal(state.lastError, "Some rows failed to apply.");
    assert.equal(state.rows[0].changeKind, "error");
  });

  it("SUBMIT_FAILED keeps selection intact for retry", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 2],
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SUBMIT_START" });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SUBMIT_FAILED",
      error: "network timeout",
    });
    assert.equal(state.applyStatus, "failed");
    assert.equal(state.lastError, "network timeout");
    assert.deepEqual(state.selectedRowNumbers, [1, 2]);
  });

  it("RESET_APPLY_STATUS clears status, lastError, and lastResult", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1],
      applyStatus: "failed",
      lastError: "boom",
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "RESET_APPLY_STATUS" });
    assert.equal(state.applyStatus, "idle");
    assert.equal(state.lastError, null);
    assert.equal(state.lastResult, null);
    assert.equal(reduceSpreadsheetDiffPreviewState(state, { type: "RESET_APPLY_STATUS" }), state);
  });

  it("LOAD_ROWS replaces rows, updates source when provided, and resets selection/status/page", () => {
    let state = createSpreadsheetDiffPreviewState({
      source: "/admin/spreadsheet",
      rows: sampleRows(),
      pageSize: 2,
      page: 2,
      selectedRowNumbers: [1, 3],
      deleteConfirmed: true,
      deleteConfirmationText: "DELETE",
      applyStatus: "failed",
      lastError: "err",
    });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "LOAD_ROWS",
      source: "/admin/import",
      rows: makeRows(2, "update"),
    });
    assert.equal(state.source, "/admin/import");
    assert.equal(state.rows.length, 2);
    assert.equal(state.page, 1);
    assert.deepEqual(state.selectedRowNumbers, []);
    assert.equal(state.deleteConfirmed, false);
    assert.equal(state.deleteConfirmationText, "");
    assert.equal(state.applyStatus, "idle");
    assert.equal(state.lastError, null);
    assert.equal(state.lastResult, null);
  });

  it("LOAD_ROWS preserves source when action.source is omitted", () => {
    const state = createSpreadsheetDiffPreviewState({ source: "/admin/import", rows: sampleRows() });
    const next = reduceSpreadsheetDiffPreviewState(state, {
      type: "LOAD_ROWS",
      rows: makeRows(1),
    });
    assert.equal(next.source, "/admin/import");
  });

  it("full happy-path workflow from create to apply reconciliation", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      pageSize: 2,
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ALL_ELIGIBLE" });
    assert.deepEqual(state.selectedRowNumbers, [1, 2, 3]);
    assert.equal(selectCanSubmitSpreadsheetDiffApply(state), false);

    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_DELETE_CONFIRMED",
      deleteConfirmed: true,
    });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SET_DELETE_CONFIRMATION_TEXT",
      text: "DELETE",
    });
    assert.equal(selectCanSubmitSpreadsheetDiffApply(state), true);

    const payload = buildSpreadsheetDiffApplyPayload(state);
    assert.equal(payload.rows.length, 3);
    assert.equal(payload.deleteConfirmed, true);

    state = reduceSpreadsheetDiffPreviewState(state, { type: "SUBMIT_START" });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SUBMIT_SUCCEEDED",
      result: { appliedRowNumbers: [1, 2, 3], failedRows: [], serverMessage: "done" },
    });
    assert.equal(state.applyStatus, "succeeded");
    assert.equal(selectSpreadsheetDiffSummary(state).unchangedRows, 4);
    assert.equal(selectSpreadsheetDiffSummary(state).errorRows, 1);
    assert.equal(selectSpreadsheetDiffSummary(state).eligibleRows, 0);
  });
});

describe("additional edge cases", () => {
  it("SET_DELETE_CONFIRMED returns same reference when value unchanged", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [3],
      deleteConfirmed: false,
    });
    assert.equal(
      reduceSpreadsheetDiffPreviewState(state, {
        type: "SET_DELETE_CONFIRMED",
        deleteConfirmed: false,
      }),
      state,
    );
  });

  it("SET_DELETE_CONFIRMATION_TEXT returns same reference when value unchanged", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [3],
      deleteConfirmationText: "DEL",
    });
    assert.equal(
      reduceSpreadsheetDiffPreviewState(state, {
        type: "SET_DELETE_CONFIRMATION_TEXT",
        text: "DEL",
      }),
      state,
    );
  });

  it("SET_SEARCH_QUERY returns same reference when value unchanged on page 1", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows(), searchQuery: "evt" });
    assert.equal(
      reduceSpreadsheetDiffPreviewState(state, { type: "SET_SEARCH_QUERY", searchQuery: "evt" }),
      state,
    );
  });

  it("SET_PAGE_SIZE returns same reference when value unchanged on page 1", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows(), pageSize: 25 });
    assert.equal(
      reduceSpreadsheetDiffPreviewState(state, { type: "SET_PAGE_SIZE", pageSize: 25 }),
      state,
    );
  });

  it("SELECT_VISIBLE_ELIGIBLE returns same reference when all visible eligible rows already selected", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      pageSize: 2,
      page: 1,
      selectedRowNumbers: [1, 2],
    });
    assert.equal(
      reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_VISIBLE_ELIGIBLE" }),
      state,
    );
  });

  it("SELECT_ALL_ELIGIBLE respects existing selection toward maxApplyRows", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: makeRows(6, "create"),
      maxApplyRows: 3,
      selectedRowNumbers: [5],
    });
    state = reduceSpreadsheetDiffPreviewState(state, { type: "SELECT_ALL_ELIGIBLE" });
    assert.deepEqual(state.selectedRowNumbers, [1, 2, 5]);
  });

  it("SUBMIT_SUCCEEDED preserves untouched rows and keeps non-reported selected rows", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: sampleRows(),
      selectedRowNumbers: [1, 2],
    });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SUBMIT_SUCCEEDED",
      result: { appliedRowNumbers: [1], failedRows: [], serverMessage: null },
    });
    assert.deepEqual(state.selectedRowNumbers, [2]);
    assert.equal(state.rows[1].changeKind, "update");
  });

  it("selectFilteredSpreadsheetDiffRows and selectSpreadsheetDiffPageRows return frozen arrays", () => {
    const state = createSpreadsheetDiffPreviewState({ rows: sampleRows(), pageSize: 2 });
    assert.equal(Object.isFrozen(selectFilteredSpreadsheetDiffRows(state)), true);
    assert.equal(Object.isFrozen(selectSpreadsheetDiffPageRows(state)), true);
    assert.equal(Object.isFrozen(selectSpreadsheetDiffPagination(state)), true);
    assert.equal(Object.isFrozen(selectSpreadsheetDiffSummary(state)), true);
    assert.equal(Object.isFrozen(validateSpreadsheetDiffApply(state)), true);
  });

  it("handles boolean and integer scalar fieldDiffs without coercion", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: [
        {
          rowNumber: 1,
          entityKey: "evt-bool",
          changeKind: "update",
          fieldDiffs: [
            { field: "enabled", before: false, after: true },
            { field: "count", before: 10, after: 20 },
          ],
          errorMessages: [],
        },
      ],
      selectedRowNumbers: [1],
    });
    const payload = buildSpreadsheetDiffApplyPayload(state);
    assert.deepEqual(payload.rows[0].fieldDiffs, [
      { field: "count", before: 10, after: 20 },
      { field: "enabled", before: false, after: true },
    ]);
  });

  it("keeps original errorMessages and appends failure message on SUBMIT_SUCCEEDED failure entry", () => {
    let state = createSpreadsheetDiffPreviewState({
      rows: [
        {
          rowNumber: 1,
          entityKey: "evt-1",
          changeKind: "update",
          fieldDiffs: [],
          errorMessages: ["warning"],
        },
      ],
      selectedRowNumbers: [1],
    });
    state = reduceSpreadsheetDiffPreviewState(state, {
      type: "SUBMIT_SUCCEEDED",
      result: {
        appliedRowNumbers: [],
        failedRows: [{ rowNumber: 1, message: "write failed" }],
        serverMessage: "fail",
      },
    });
    assert.deepEqual(state.rows[0].errorMessages, ["warning", "write failed"]);
  });

  it("handles large row set pagination clamping and summary accurately", () => {
    const state = createSpreadsheetDiffPreviewState({
      rows: makeRows(120, "create"),
      pageSize: 50,
      page: 3,
    });
    const pagination = selectSpreadsheetDiffPagination(state);
    assert.equal(pagination.totalPages, 3);
    assert.equal(pagination.startIndex, 100);
    assert.equal(pagination.endIndex, 120);
    assert.equal(selectSpreadsheetDiffPageRows(state).length, 20);
  });
});
