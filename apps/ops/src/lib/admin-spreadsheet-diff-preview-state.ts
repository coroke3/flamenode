export const SPREADSHEET_DIFF_PREVIEW_SCHEMA_VERSION = 1;

export const SPREADSHEET_DIFF_CHANGE_KINDS = Object.freeze([
  "create",
  "update",
  "delete",
  "unchanged",
  "error",
] as const);

export const SPREADSHEET_DIFF_FILTER_KINDS = Object.freeze([
  "all",
  "create",
  "update",
  "delete",
  "unchanged",
  "error",
] as const);

export const SPREADSHEET_DIFF_ELIGIBLE_KINDS = Object.freeze([
  "create",
  "update",
  "delete",
] as const);

export const SPREADSHEET_DIFF_APPLY_STATUSES = Object.freeze([
  "idle",
  "submitting",
  "succeeded",
  "partial",
  "failed",
] as const);

export const DEFAULT_PAGE_SIZE = 25;
export const MIN_PAGE_SIZE = 1;
export const MAX_PAGE_SIZE = 200;
export const DEFAULT_MAX_APPLY_ROWS = 100;
export const DEFAULT_DELETE_CONFIRMATION_PHRASE = "DELETE";

export type SpreadsheetDiffChangeKind = (typeof SPREADSHEET_DIFF_CHANGE_KINDS)[number];
export type SpreadsheetDiffFilterKind = (typeof SPREADSHEET_DIFF_FILTER_KINDS)[number];
export type SpreadsheetDiffEligibleKind = (typeof SPREADSHEET_DIFF_ELIGIBLE_KINDS)[number];
export type SpreadsheetDiffApplyStatus = (typeof SPREADSHEET_DIFF_APPLY_STATUSES)[number];

export type SpreadsheetDiffScalar = string | number | boolean | null;

export interface SpreadsheetDiffFieldDiff {
  readonly field: string;
  readonly before: SpreadsheetDiffScalar;
  readonly after: SpreadsheetDiffScalar;
}

export interface SpreadsheetDiffRow {
  readonly rowNumber: number;
  readonly entityKey: string;
  readonly changeKind: SpreadsheetDiffChangeKind;
  readonly fieldDiffs: readonly SpreadsheetDiffFieldDiff[];
  readonly errorMessages: readonly string[];
}

export interface SpreadsheetDiffApplyRowError {
  readonly rowNumber: number;
  readonly message: string;
}

export interface SpreadsheetDiffApplyResult {
  readonly appliedRowNumbers: readonly number[];
  readonly failedRows: readonly SpreadsheetDiffApplyRowError[];
  readonly serverMessage: string | null;
}

export type SpreadsheetDiffValidationIssueCode =
  | "ALREADY_SUBMITTING"
  | "NO_ROWS_SELECTED"
  | "MAX_APPLY_ROWS_EXCEEDED"
  | "INELIGIBLE_ROW_SELECTED"
  | "UNKNOWN_ROW_SELECTED"
  | "DELETE_CONFIRMATION_REQUIRED"
  | "DELETE_CONFIRMATION_PHRASE_MISMATCH";

export interface SpreadsheetDiffValidationIssue {
  readonly code: SpreadsheetDiffValidationIssueCode;
  readonly message: string;
  readonly rowNumbers: readonly number[];
}

export interface SpreadsheetDiffValidationResult {
  readonly valid: boolean;
  readonly issues: readonly SpreadsheetDiffValidationIssue[];
}

export interface SpreadsheetDiffSummary {
  readonly totalRows: number;
  readonly filteredRows: number;
  readonly eligibleRows: number;
  readonly selectedRows: number;
  readonly selectedCreateRows: number;
  readonly selectedUpdateRows: number;
  readonly selectedDeleteRows: number;
  readonly createRows: number;
  readonly updateRows: number;
  readonly deleteRows: number;
  readonly unchangedRows: number;
  readonly errorRows: number;
  readonly maxApplyRows: number;
  readonly remainingApplyCapacity: number;
  readonly requiresDeleteConfirmation: boolean;
}

export interface SpreadsheetDiffPagination {
  readonly page: number;
  readonly pageSize: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
}

export interface SpreadsheetDiffApplyPayloadRow {
  readonly rowNumber: number;
  readonly entityKey: string;
  readonly changeKind: SpreadsheetDiffEligibleKind;
  readonly fieldDiffs: readonly SpreadsheetDiffFieldDiff[];
}

export interface SpreadsheetDiffApplyPayload {
  readonly schemaVersion: number;
  readonly source: string;
  readonly deleteConfirmed: boolean;
  readonly deleteConfirmationPhrase: string | null;
  readonly rows: readonly SpreadsheetDiffApplyPayloadRow[];
}

export interface SpreadsheetDiffPreviewState {
  readonly schemaVersion: number;
  readonly source: string;
  readonly rows: readonly SpreadsheetDiffRow[];
  readonly filterKind: SpreadsheetDiffFilterKind;
  readonly searchQuery: string;
  readonly page: number;
  readonly pageSize: number;
  readonly maxApplyRows: number;
  readonly selectedRowNumbers: readonly number[];
  readonly deleteConfirmed: boolean;
  readonly deleteConfirmationText: string;
  readonly deleteConfirmationPhrase: string;
  readonly applyStatus: SpreadsheetDiffApplyStatus;
  readonly lastError: string | null;
  readonly lastResult: SpreadsheetDiffApplyResult | null;
}

export interface CreateSpreadsheetDiffPreviewStateInput {
  readonly source?: string;
  readonly rows?: readonly SpreadsheetDiffRow[];
  readonly filterKind?: SpreadsheetDiffFilterKind;
  readonly searchQuery?: string;
  readonly page?: number;
  readonly pageSize?: number;
  readonly maxApplyRows?: number;
  readonly selectedRowNumbers?: readonly number[];
  readonly deleteConfirmed?: boolean;
  readonly deleteConfirmationText?: string;
  readonly deleteConfirmationPhrase?: string;
  readonly applyStatus?: SpreadsheetDiffApplyStatus;
  readonly lastError?: string | null;
  readonly lastResult?: SpreadsheetDiffApplyResult | null;
}

export type SpreadsheetDiffPreviewAction =
  | {
      readonly type: "LOAD_ROWS";
      readonly rows: readonly SpreadsheetDiffRow[];
      readonly source?: string;
    }
  | {
      readonly type: "SET_FILTER_KIND";
      readonly filterKind: SpreadsheetDiffFilterKind;
    }
  | {
      readonly type: "SET_SEARCH_QUERY";
      readonly searchQuery: string;
    }
  | {
      readonly type: "SET_PAGE";
      readonly page: number;
    }
  | {
      readonly type: "SET_PAGE_SIZE";
      readonly pageSize: number;
    }
  | {
      readonly type: "SELECT_ROW";
      readonly rowNumber: number;
    }
  | {
      readonly type: "DESELECT_ROW";
      readonly rowNumber: number;
    }
  | {
      readonly type: "TOGGLE_ROW";
      readonly rowNumber: number;
    }
  | {
      readonly type: "SELECT_VISIBLE_ELIGIBLE";
    }
  | {
      readonly type: "SELECT_ALL_ELIGIBLE";
    }
  | {
      readonly type: "CLEAR_SELECTION";
    }
  | {
      readonly type: "SET_DELETE_CONFIRMED";
      readonly deleteConfirmed: boolean;
    }
  | {
      readonly type: "SET_DELETE_CONFIRMATION_TEXT";
      readonly text: string;
    }
  | {
      readonly type: "SUBMIT_START";
    }
  | {
      readonly type: "SUBMIT_SUCCEEDED";
      readonly result: SpreadsheetDiffApplyResult;
    }
  | {
      readonly type: "SUBMIT_FAILED";
      readonly error: string;
    }
  | {
      readonly type: "RESET_APPLY_STATUS";
    };

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key !== undefined) {
      deepFreeze(record[key]);
    }
  }
  return Object.freeze(value);
}

function clampInteger(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  const truncated = Math.trunc(value);
  if (truncated < min) {
    return min;
  }
  if (truncated > max) {
    return max;
  }
  return truncated;
}

function normalizeChangeKind(value: string): SpreadsheetDiffChangeKind {
  if (
    value === "create" ||
    value === "update" ||
    value === "delete" ||
    value === "unchanged" ||
    value === "error"
  ) {
    return value;
  }
  return "error";
}

function normalizeFilterKind(value: string | undefined): SpreadsheetDiffFilterKind {
  if (
    value === "all" ||
    value === "create" ||
    value === "update" ||
    value === "delete" ||
    value === "unchanged" ||
    value === "error"
  ) {
    return value;
  }
  return "all";
}

function normalizeApplyStatus(value: string | undefined): SpreadsheetDiffApplyStatus {
  if (
    value === "idle" ||
    value === "submitting" ||
    value === "succeeded" ||
    value === "partial" ||
    value === "failed"
  ) {
    return value;
  }
  return "idle";
}

function normalizeScalar(value: SpreadsheetDiffScalar): SpreadsheetDiffScalar {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return null;
}

function cloneFieldDiff(diff: SpreadsheetDiffFieldDiff): SpreadsheetDiffFieldDiff {
  return {
    field: String(diff.field),
    before: normalizeScalar(diff.before),
    after: normalizeScalar(diff.after),
  };
}

function cloneAndSortRows(rows: readonly SpreadsheetDiffRow[]): readonly SpreadsheetDiffRow[] {
  const byRowNumber = new Map<number, SpreadsheetDiffRow>();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === undefined || !Number.isFinite(row.rowNumber)) {
      continue;
    }
    const rowNumber = Math.trunc(row.rowNumber);
    if (rowNumber < 1) {
      continue;
    }
    const fieldDiffs = row.fieldDiffs
      .map(cloneFieldDiff)
      .sort((a, b) => a.field.localeCompare(b.field));
    const errorMessages = row.errorMessages.map((msg) => String(msg));
    byRowNumber.set(rowNumber, {
      rowNumber,
      entityKey: String(row.entityKey),
      changeKind: normalizeChangeKind(row.changeKind),
      fieldDiffs,
      errorMessages,
    });
  }
  return Array.from(byRowNumber.values()).sort((a, b) => a.rowNumber - b.rowNumber);
}

function cloneApplyResult(
  result: SpreadsheetDiffApplyResult | null | undefined,
): SpreadsheetDiffApplyResult | null {
  if (result === null || result === undefined) {
    return null;
  }
  const appliedSet = new Set<number>();
  for (let i = 0; i < result.appliedRowNumbers.length; i += 1) {
    const num = result.appliedRowNumbers[i];
    if (num !== undefined && Number.isFinite(num) && Math.trunc(num) >= 1) {
      appliedSet.add(Math.trunc(num));
    }
  }
  const failedMap = new Map<number, string>();
  for (let i = 0; i < result.failedRows.length; i += 1) {
    const entry = result.failedRows[i];
    if (entry !== undefined && Number.isFinite(entry.rowNumber) && Math.trunc(entry.rowNumber) >= 1) {
      failedMap.set(Math.trunc(entry.rowNumber), String(entry.message));
    }
  }
  return {
    appliedRowNumbers: Array.from(appliedSet.values()).sort((a, b) => a - b),
    failedRows: Array.from(failedMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([rowNumber, message]) => ({ rowNumber, message })),
    serverMessage:
      result.serverMessage === null || result.serverMessage === undefined
        ? null
        : String(result.serverMessage),
  };
}

function normalizeSelectedRowNumbers(
  candidate: readonly number[] | undefined,
  rows: readonly SpreadsheetDiffRow[],
  maxApplyRows: number,
): readonly number[] {
  if (candidate === undefined || candidate.length === 0) {
    return [];
  }
  const rowMap = new Map<number, SpreadsheetDiffRow>();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row !== undefined) {
      rowMap.set(row.rowNumber, row);
    }
  }
  const unique = new Set<number>();
  for (let i = 0; i < candidate.length; i += 1) {
    const raw = candidate[i];
    if (raw === undefined || !Number.isFinite(raw)) {
      continue;
    }
    const rowNumber = Math.trunc(raw);
    const row = rowMap.get(rowNumber);
    if (row === undefined || !isEligibleChangeKind(row.changeKind)) {
      continue;
    }
    if (!unique.has(rowNumber) && unique.size < maxApplyRows) {
      unique.add(rowNumber);
    }
  }
  return Array.from(unique.values()).sort((a, b) => a - b);
}

function rowMatchesSearch(row: SpreadsheetDiffRow, normalizedQuery: string): boolean {
  if (normalizedQuery.length === 0) {
    return true;
  }
  if (String(row.rowNumber).includes(normalizedQuery)) {
    return true;
  }
  if (row.entityKey.toLowerCase().includes(normalizedQuery)) {
    return true;
  }
  if (row.changeKind.toLowerCase().includes(normalizedQuery)) {
    return true;
  }
  for (let i = 0; i < row.fieldDiffs.length; i += 1) {
    const diff = row.fieldDiffs[i];
    if (diff === undefined) {
      continue;
    }
    if (diff.field.toLowerCase().includes(normalizedQuery)) {
      return true;
    }
    if (diff.before !== null && String(diff.before).toLowerCase().includes(normalizedQuery)) {
      return true;
    }
    if (diff.after !== null && String(diff.after).toLowerCase().includes(normalizedQuery)) {
      return true;
    }
  }
  for (let i = 0; i < row.errorMessages.length; i += 1) {
    const message = row.errorMessages[i];
    if (message !== undefined && message.toLowerCase().includes(normalizedQuery)) {
      return true;
    }
  }
  return false;
}

function countFilteredRows(
  rows: readonly SpreadsheetDiffRow[],
  filterKind: SpreadsheetDiffFilterKind,
  searchQuery: string,
): number {
  const normalizedQuery = searchQuery.trim().toLowerCase();
  let count = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row === undefined) {
      continue;
    }
    if (filterKind !== "all" && row.changeKind !== filterKind) {
      continue;
    }
    if (rowMatchesSearch(row, normalizedQuery)) {
      count += 1;
    }
  }
  return count;
}

function computeTotalPages(totalItems: number, pageSize: number): number {
  if (totalItems <= 0) {
    return 1;
  }
  return Math.ceil(totalItems / pageSize);
}

function hasDeleteInSelection(
  rows: readonly SpreadsheetDiffRow[],
  selectedRowNumbers: readonly number[],
): boolean {
  const selectedSet = new Set<number>(selectedRowNumbers);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row !== undefined && selectedSet.has(row.rowNumber) && row.changeKind === "delete") {
      return true;
    }
  }
  return false;
}

function buildState(params: {
  readonly source: string;
  readonly rows: readonly SpreadsheetDiffRow[];
  readonly filterKind: SpreadsheetDiffFilterKind;
  readonly searchQuery: string;
  readonly page: number;
  readonly pageSize: number;
  readonly maxApplyRows: number;
  readonly selectedRowNumbers: readonly number[];
  readonly deleteConfirmed: boolean;
  readonly deleteConfirmationText: string;
  readonly deleteConfirmationPhrase: string;
  readonly applyStatus: SpreadsheetDiffApplyStatus;
  readonly lastError: string | null;
  readonly lastResult: SpreadsheetDiffApplyResult | null;
}): SpreadsheetDiffPreviewState {
  const filteredCount = countFilteredRows(params.rows, params.filterKind, params.searchQuery);
  const totalPages = computeTotalPages(filteredCount, params.pageSize);
  const clampedPage = clampInteger(params.page, 1, totalPages, 1);
  const deleteSelected = hasDeleteInSelection(params.rows, params.selectedRowNumbers);

  return deepFreeze({
    schemaVersion: SPREADSHEET_DIFF_PREVIEW_SCHEMA_VERSION,
    source: params.source,
    rows: params.rows,
    filterKind: params.filterKind,
    searchQuery: params.searchQuery,
    page: clampedPage,
    pageSize: params.pageSize,
    maxApplyRows: params.maxApplyRows,
    selectedRowNumbers: params.selectedRowNumbers,
    deleteConfirmed: deleteSelected ? params.deleteConfirmed : false,
    deleteConfirmationText: deleteSelected ? params.deleteConfirmationText : "",
    deleteConfirmationPhrase: params.deleteConfirmationPhrase,
    applyStatus: params.applyStatus,
    lastError: params.lastError,
    lastResult: params.lastResult,
  });
}

export function isEligibleChangeKind(
  kind: SpreadsheetDiffChangeKind,
): kind is SpreadsheetDiffEligibleKind {
  return kind === "create" || kind === "update" || kind === "delete";
}

export function createSpreadsheetDiffPreviewState(
  input: CreateSpreadsheetDiffPreviewStateInput = {},
): SpreadsheetDiffPreviewState {
  const rows = cloneAndSortRows(input.rows ?? []);
  const pageSize = clampInteger(
    input.pageSize ?? DEFAULT_PAGE_SIZE,
    MIN_PAGE_SIZE,
    MAX_PAGE_SIZE,
    DEFAULT_PAGE_SIZE,
  );
  const maxApplyRows = clampInteger(
    input.maxApplyRows ?? DEFAULT_MAX_APPLY_ROWS,
    1,
    10_000,
    DEFAULT_MAX_APPLY_ROWS,
  );
  const filterKind = normalizeFilterKind(input.filterKind);
  const searchQuery = input.searchQuery === undefined ? "" : String(input.searchQuery);
  const selectedRowNumbers = normalizeSelectedRowNumbers(
    input.selectedRowNumbers,
    rows,
    maxApplyRows,
  );
  const phraseCandidate =
    input.deleteConfirmationPhrase === undefined
      ? DEFAULT_DELETE_CONFIRMATION_PHRASE
      : input.deleteConfirmationPhrase.trim();
  const deleteConfirmationPhrase =
    phraseCandidate.length > 0 ? phraseCandidate : DEFAULT_DELETE_CONFIRMATION_PHRASE;

  return buildState({
    source: input.source === undefined ? "/admin/spreadsheet" : String(input.source),
    rows,
    filterKind,
    searchQuery,
    page: input.page ?? 1,
    pageSize,
    maxApplyRows,
    selectedRowNumbers,
    deleteConfirmed: Boolean(input.deleteConfirmed),
    deleteConfirmationText:
      input.deleteConfirmationText === undefined ? "" : String(input.deleteConfirmationText),
    deleteConfirmationPhrase,
    applyStatus: normalizeApplyStatus(input.applyStatus),
    lastError:
      input.lastError === null || input.lastError === undefined ? null : String(input.lastError),
    lastResult: cloneApplyResult(input.lastResult),
  });
}

export function selectFilteredSpreadsheetDiffRows(
  state: SpreadsheetDiffPreviewState,
): readonly SpreadsheetDiffRow[] {
  const normalizedQuery = state.searchQuery.trim().toLowerCase();
  const filtered: SpreadsheetDiffRow[] = [];
  for (let i = 0; i < state.rows.length; i += 1) {
    const row = state.rows[i];
    if (row === undefined) {
      continue;
    }
    if (state.filterKind !== "all" && row.changeKind !== state.filterKind) {
      continue;
    }
    if (rowMatchesSearch(row, normalizedQuery)) {
      filtered.push(row);
    }
  }
  return deepFreeze(filtered);
}

export function selectSpreadsheetDiffPagination(
  state: SpreadsheetDiffPreviewState,
): SpreadsheetDiffPagination {
  const totalItems = countFilteredRows(state.rows, state.filterKind, state.searchQuery);
  const totalPages = computeTotalPages(totalItems, state.pageSize);
  const page = clampInteger(state.page, 1, totalPages, 1);
  const startIndex = totalItems === 0 ? 0 : (page - 1) * state.pageSize;
  const endIndex = totalItems === 0 ? 0 : Math.min(startIndex + state.pageSize, totalItems);
  return deepFreeze({
    page,
    pageSize: state.pageSize,
    totalItems,
    totalPages,
    startIndex,
    endIndex,
    hasPreviousPage: page > 1,
    hasNextPage: page < totalPages,
  });
}

export function selectSpreadsheetDiffPageRows(
  state: SpreadsheetDiffPreviewState,
): readonly SpreadsheetDiffRow[] {
  const filtered = selectFilteredSpreadsheetDiffRows(state);
  const pagination = selectSpreadsheetDiffPagination(state);
  return deepFreeze(filtered.slice(pagination.startIndex, pagination.endIndex));
}

export function selectSelectedSpreadsheetDiffRows(
  state: SpreadsheetDiffPreviewState,
): readonly SpreadsheetDiffRow[] {
  const selectedSet = new Set<number>(state.selectedRowNumbers);
  const selected: SpreadsheetDiffRow[] = [];
  for (let i = 0; i < state.rows.length; i += 1) {
    const row = state.rows[i];
    if (row !== undefined && selectedSet.has(row.rowNumber)) {
      selected.push(row);
    }
  }
  return deepFreeze(selected);
}

export function selectHasSelectedDeleteRows(state: SpreadsheetDiffPreviewState): boolean {
  return hasDeleteInSelection(state.rows, state.selectedRowNumbers);
}

export function selectSpreadsheetDiffSummary(
  state: SpreadsheetDiffPreviewState,
): SpreadsheetDiffSummary {
  const selectedSet = new Set<number>(state.selectedRowNumbers);
  let createRows = 0;
  let updateRows = 0;
  let deleteRows = 0;
  let unchangedRows = 0;
  let errorRows = 0;
  let selectedCreateRows = 0;
  let selectedUpdateRows = 0;
  let selectedDeleteRows = 0;

  for (let i = 0; i < state.rows.length; i += 1) {
    const row = state.rows[i];
    if (row === undefined) {
      continue;
    }
    const isSelected = selectedSet.has(row.rowNumber);
    if (row.changeKind === "create") {
      createRows += 1;
      if (isSelected) {
        selectedCreateRows += 1;
      }
    } else if (row.changeKind === "update") {
      updateRows += 1;
      if (isSelected) {
        selectedUpdateRows += 1;
      }
    } else if (row.changeKind === "delete") {
      deleteRows += 1;
      if (isSelected) {
        selectedDeleteRows += 1;
      }
    } else if (row.changeKind === "unchanged") {
      unchangedRows += 1;
    } else {
      errorRows += 1;
    }
  }

  const eligibleRows = createRows + updateRows + deleteRows;
  const selectedRows = selectedSet.size;
  const filteredRows = countFilteredRows(state.rows, state.filterKind, state.searchQuery);

  return deepFreeze({
    totalRows: state.rows.length,
    filteredRows,
    eligibleRows,
    selectedRows,
    selectedCreateRows,
    selectedUpdateRows,
    selectedDeleteRows,
    createRows,
    updateRows,
    deleteRows,
    unchangedRows,
    errorRows,
    maxApplyRows: state.maxApplyRows,
    remainingApplyCapacity: Math.max(0, state.maxApplyRows - selectedRows),
    requiresDeleteConfirmation: selectedDeleteRows > 0,
  });
}

export function validateSpreadsheetDiffApply(
  state: SpreadsheetDiffPreviewState,
): SpreadsheetDiffValidationResult {
  const issues: SpreadsheetDiffValidationIssue[] = [];

  if (state.applyStatus === "submitting") {
    issues.push({
      code: "ALREADY_SUBMITTING",
      message: "An apply request is already in progress.",
      rowNumbers: [],
    });
  }

  if (state.selectedRowNumbers.length === 0) {
    issues.push({
      code: "NO_ROWS_SELECTED",
      message: "Select at least one eligible row to apply.",
      rowNumbers: [],
    });
  }

  if (state.selectedRowNumbers.length > state.maxApplyRows) {
    issues.push({
      code: "MAX_APPLY_ROWS_EXCEEDED",
      message: `Selected rows (${state.selectedRowNumbers.length}) exceed maxApplyRows (${state.maxApplyRows}).`,
      rowNumbers: state.selectedRowNumbers.slice(state.maxApplyRows),
    });
  }

  const rowMap = new Map<number, SpreadsheetDiffRow>();
  for (let i = 0; i < state.rows.length; i += 1) {
    const row = state.rows[i];
    if (row !== undefined) {
      rowMap.set(row.rowNumber, row);
    }
  }

  const unknownRows: number[] = [];
  const ineligibleRows: number[] = [];
  let hasDelete = false;

  for (let i = 0; i < state.selectedRowNumbers.length; i += 1) {
    const rowNumber = state.selectedRowNumbers[i];
    if (rowNumber === undefined) {
      continue;
    }
    const row = rowMap.get(rowNumber);
    if (row === undefined) {
      unknownRows.push(rowNumber);
      continue;
    }
    if (!isEligibleChangeKind(row.changeKind)) {
      ineligibleRows.push(rowNumber);
      continue;
    }
    if (row.changeKind === "delete") {
      hasDelete = true;
    }
  }

  if (unknownRows.length > 0) {
    issues.push({
      code: "UNKNOWN_ROW_SELECTED",
      message: "One or more selected rows do not exist in the current preview.",
      rowNumbers: unknownRows.sort((a, b) => a - b),
    });
  }

  if (ineligibleRows.length > 0) {
    issues.push({
      code: "INELIGIBLE_ROW_SELECTED",
      message: "Rows with error or unchanged status cannot be applied.",
      rowNumbers: ineligibleRows.sort((a, b) => a - b),
    });
  }

  if (hasDelete) {
    if (!state.deleteConfirmed) {
      issues.push({
        code: "DELETE_CONFIRMATION_REQUIRED",
        message: "Explicit delete confirmation is required when delete rows are selected.",
        rowNumbers: [],
      });
    }
    if (state.deleteConfirmationText.trim() !== state.deleteConfirmationPhrase) {
      issues.push({
        code: "DELETE_CONFIRMATION_PHRASE_MISMATCH",
        message: `Type "${state.deleteConfirmationPhrase}" to confirm delete operations.`,
        rowNumbers: [],
      });
    }
  }

  return deepFreeze({
    valid: issues.length === 0,
    issues,
  });
}

export function selectCanSubmitSpreadsheetDiffApply(
  state: SpreadsheetDiffPreviewState,
): boolean {
  return validateSpreadsheetDiffApply(state).valid;
}

export function buildSpreadsheetDiffApplyPayload(
  state: SpreadsheetDiffPreviewState,
): SpreadsheetDiffApplyPayload {
  const validation = validateSpreadsheetDiffApply(state);
  if (!validation.valid) {
    const first = validation.issues[0];
    const reason = first === undefined ? "Invalid diff apply state." : first.message;
    throw new Error(`Cannot build spreadsheet diff apply payload: ${reason}`);
  }

  const rowMap = new Map<number, SpreadsheetDiffRow>();
  for (let i = 0; i < state.rows.length; i += 1) {
    const row = state.rows[i];
    if (row !== undefined) {
      rowMap.set(row.rowNumber, row);
    }
  }

  const sortedRowNumbers = Array.from(new Set(state.selectedRowNumbers)).sort((a, b) => a - b);
  const payloadRows: SpreadsheetDiffApplyPayloadRow[] = [];
  let hasDelete = false;

  for (let i = 0; i < sortedRowNumbers.length; i += 1) {
    const rowNumber = sortedRowNumbers[i];
    if (rowNumber === undefined) {
      continue;
    }
    const row = rowMap.get(rowNumber);
    if (row === undefined || !isEligibleChangeKind(row.changeKind)) {
      continue;
    }
    if (row.changeKind === "delete") {
      hasDelete = true;
    }
    payloadRows.push({
      rowNumber: row.rowNumber,
      entityKey: row.entityKey,
      changeKind: row.changeKind,
      fieldDiffs: row.fieldDiffs
        .map(cloneFieldDiff)
        .sort((a, b) => a.field.localeCompare(b.field)),
    });
  }

  return deepFreeze({
    schemaVersion: SPREADSHEET_DIFF_PREVIEW_SCHEMA_VERSION,
    source: state.source,
    deleteConfirmed: hasDelete ? state.deleteConfirmed : false,
    deleteConfirmationPhrase: hasDelete ? state.deleteConfirmationPhrase : null,
    rows: payloadRows,
  });
}

export function serializeSpreadsheetDiffApplyPayload(
  state: SpreadsheetDiffPreviewState,
): string {
  return JSON.stringify(buildSpreadsheetDiffApplyPayload(state));
}

function addEligibleRow(
  state: SpreadsheetDiffPreviewState,
  rowNumber: number,
): SpreadsheetDiffPreviewState {
  if (state.applyStatus === "submitting") {
    return state;
  }
  if (!Number.isFinite(rowNumber)) {
    return state;
  }
  const targetNumber = Math.trunc(rowNumber);
  const row = state.rows.find((candidate) => candidate.rowNumber === targetNumber);
  if (row === undefined || !isEligibleChangeKind(row.changeKind)) {
    return state;
  }
  if (state.selectedRowNumbers.includes(targetNumber)) {
    return state;
  }
  if (state.selectedRowNumbers.length >= state.maxApplyRows) {
    return state;
  }
  const nextSelected = [...state.selectedRowNumbers, targetNumber].sort((a, b) => a - b);
  return buildState({
    ...state,
    selectedRowNumbers: nextSelected,
  });
}

function removeRowFromSelection(
  state: SpreadsheetDiffPreviewState,
  rowNumber: number,
): SpreadsheetDiffPreviewState {
  if (state.applyStatus === "submitting") {
    return state;
  }
  const targetNumber = Math.trunc(rowNumber);
  if (!state.selectedRowNumbers.includes(targetNumber)) {
    return state;
  }
  const nextSelected = state.selectedRowNumbers.filter((num) => num !== targetNumber);
  return buildState({
    ...state,
    selectedRowNumbers: nextSelected,
  });
}

function selectBatchEligible(
  state: SpreadsheetDiffPreviewState,
  candidates: readonly SpreadsheetDiffRow[],
): SpreadsheetDiffPreviewState {
  if (state.applyStatus === "submitting") {
    return state;
  }
  const nextSet = new Set<number>(state.selectedRowNumbers);
  let changed = false;
  for (let i = 0; i < candidates.length; i += 1) {
    if (nextSet.size >= state.maxApplyRows) {
      break;
    }
    const row = candidates[i];
    if (row === undefined || !isEligibleChangeKind(row.changeKind)) {
      continue;
    }
    if (!nextSet.has(row.rowNumber)) {
      nextSet.add(row.rowNumber);
      changed = true;
    }
  }
  if (!changed) {
    return state;
  }
  return buildState({
    ...state,
    selectedRowNumbers: Array.from(nextSet.values()).sort((a, b) => a - b),
  });
}

export function reduceSpreadsheetDiffPreviewState(
  state: SpreadsheetDiffPreviewState,
  action: SpreadsheetDiffPreviewAction,
): SpreadsheetDiffPreviewState {
  switch (action.type) {
    case "LOAD_ROWS": {
      const nextRows = cloneAndSortRows(action.rows);
      return buildState({
        source: action.source === undefined ? state.source : String(action.source),
        rows: nextRows,
        filterKind: state.filterKind,
        searchQuery: state.searchQuery,
        page: 1,
        pageSize: state.pageSize,
        maxApplyRows: state.maxApplyRows,
        selectedRowNumbers: [],
        deleteConfirmed: false,
        deleteConfirmationText: "",
        deleteConfirmationPhrase: state.deleteConfirmationPhrase,
        applyStatus: "idle",
        lastError: null,
        lastResult: null,
      });
    }

    case "SET_FILTER_KIND": {
      const nextFilterKind = normalizeFilterKind(action.filterKind);
      if (nextFilterKind === state.filterKind && state.page === 1) {
        return state;
      }
      return buildState({
        ...state,
        filterKind: nextFilterKind,
        page: 1,
      });
    }

    case "SET_SEARCH_QUERY": {
      const nextQuery = String(action.searchQuery);
      if (nextQuery === state.searchQuery && state.page === 1) {
        return state;
      }
      return buildState({
        ...state,
        searchQuery: nextQuery,
        page: 1,
      });
    }

    case "SET_PAGE": {
      const totalItems = countFilteredRows(state.rows, state.filterKind, state.searchQuery);
      const totalPages = computeTotalPages(totalItems, state.pageSize);
      const nextPage = clampInteger(action.page, 1, totalPages, state.page);
      if (nextPage === state.page) {
        return state;
      }
      return buildState({
        ...state,
        page: nextPage,
      });
    }

    case "SET_PAGE_SIZE": {
      const nextPageSize = clampInteger(
        action.pageSize,
        MIN_PAGE_SIZE,
        MAX_PAGE_SIZE,
        state.pageSize,
      );
      if (nextPageSize === state.pageSize && state.page === 1) {
        return state;
      }
      return buildState({
        ...state,
        pageSize: nextPageSize,
        page: 1,
      });
    }

    case "SELECT_ROW":
      return addEligibleRow(state, action.rowNumber);

    case "DESELECT_ROW":
      return removeRowFromSelection(state, action.rowNumber);

    case "TOGGLE_ROW": {
      const target = Math.trunc(action.rowNumber);
      if (state.selectedRowNumbers.includes(target)) {
        return removeRowFromSelection(state, target);
      }
      return addEligibleRow(state, target);
    }

    case "SELECT_VISIBLE_ELIGIBLE":
      return selectBatchEligible(state, selectSpreadsheetDiffPageRows(state));

    case "SELECT_ALL_ELIGIBLE":
      return selectBatchEligible(state, selectFilteredSpreadsheetDiffRows(state));

    case "CLEAR_SELECTION": {
      if (
        state.applyStatus === "submitting" ||
        (state.selectedRowNumbers.length === 0 &&
          !state.deleteConfirmed &&
          state.deleteConfirmationText.length === 0)
      ) {
        return state;
      }
      return buildState({
        ...state,
        selectedRowNumbers: [],
        deleteConfirmed: false,
        deleteConfirmationText: "",
      });
    }

    case "SET_DELETE_CONFIRMED": {
      if (state.applyStatus === "submitting") {
        return state;
      }
      const nextConfirmed = Boolean(action.deleteConfirmed);
      if (nextConfirmed === state.deleteConfirmed) {
        return state;
      }
      return buildState({
        ...state,
        deleteConfirmed: nextConfirmed,
      });
    }

    case "SET_DELETE_CONFIRMATION_TEXT": {
      if (state.applyStatus === "submitting") {
        return state;
      }
      const nextText = String(action.text);
      if (nextText === state.deleteConfirmationText) {
        return state;
      }
      return buildState({
        ...state,
        deleteConfirmationText: nextText,
      });
    }

    case "SUBMIT_START": {
      const validation = validateSpreadsheetDiffApply(state);
      if (!validation.valid) {
        const first = validation.issues[0];
        return buildState({
          ...state,
          lastError: first === undefined ? "Validation failed." : first.message,
        });
      }
      return buildState({
        ...state,
        applyStatus: "submitting",
        lastError: null,
        lastResult: null,
      });
    }

    case "SUBMIT_SUCCEEDED": {
      const result = cloneApplyResult(action.result);
      if (result === null) {
        return state;
      }
      const appliedSet = new Set<number>(result.appliedRowNumbers);
      const failedMap = new Map<number, string>();
      for (let i = 0; i < result.failedRows.length; i += 1) {
        const failed = result.failedRows[i];
        if (failed !== undefined) {
          failedMap.set(failed.rowNumber, failed.message);
        }
      }

      const nextRows: SpreadsheetDiffRow[] = state.rows.map((row) => {
        if (appliedSet.has(row.rowNumber)) {
          return {
            rowNumber: row.rowNumber,
            entityKey: row.entityKey,
            changeKind: "unchanged",
            fieldDiffs: [],
            errorMessages: [],
          };
        }
        const failMessage = failedMap.get(row.rowNumber);
        if (failMessage !== undefined) {
          return {
            rowNumber: row.rowNumber,
            entityKey: row.entityKey,
            changeKind: "error",
            fieldDiffs: row.fieldDiffs.map(cloneFieldDiff),
            errorMessages: [...row.errorMessages, failMessage],
          };
        }
        return row;
      });

      const nextSelected = state.selectedRowNumbers.filter(
        (num) => !appliedSet.has(num) && !failedMap.has(num),
      );
      const hasFailures = result.failedRows.length > 0;
      const hasApplied = result.appliedRowNumbers.length > 0;
      const nextStatus: SpreadsheetDiffApplyStatus = hasFailures
        ? hasApplied
          ? "partial"
          : "failed"
        : "succeeded";

      return buildState({
        ...state,
        rows: nextRows,
        selectedRowNumbers: nextSelected,
        deleteConfirmed: false,
        deleteConfirmationText: "",
        applyStatus: nextStatus,
        lastError: hasFailures ? (result.serverMessage ?? "Some rows failed to apply.") : null,
        lastResult: result,
      });
    }

    case "SUBMIT_FAILED": {
      return buildState({
        ...state,
        applyStatus: "failed",
        lastError: String(action.error),
      });
    }

    case "RESET_APPLY_STATUS": {
      if (state.applyStatus === "idle" && state.lastError === null && state.lastResult === null) {
        return state;
      }
      return buildState({
        ...state,
        applyStatus: "idle",
        lastError: null,
        lastResult: null,
      });
    }
  }
}
