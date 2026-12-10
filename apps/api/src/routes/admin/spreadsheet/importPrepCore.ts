/** MIG-0638 U02: unmounted CURRENT import source port. */
import type {
  SpreadsheetDelimiterMode,
  SpreadsheetPasteResult,
} from "./paste.ts";
import { parseSpreadsheetPaste } from "./paste.ts";
import { SPREADSHEET_IMPORT_MAX_ROWS } from "./importPayloadValidation.ts";
import {
  formatImportPayloadIssue,
  getImportPayloadIssue,
  getImportRowCountIssue,
  getImportTextSizeIssue,
} from "./importPayloadValidation.ts";

function parseSpreadsheetImportText(opts: {
  text: string;
  columnNames: string[];
  hasHeader: boolean;
  delimiter: SpreadsheetDelimiterMode;
  maxRows?: number;
}): SpreadsheetPasteResult {
  return parseSpreadsheetPaste(opts.text, opts.columnNames, {
    hasHeader: opts.hasHeader,
    delimiter: opts.delimiter,
    maxRows: opts.maxRows,
  });
}

export type SpreadsheetImportLocalPreview = {
  rowCount: number;
  mappedColumns: string[];
  warnings: string[];
  preview: Record<string, string | null>[];
  invalidColumns?: string[];
};

/** UI 用ローカルプレビュー（サーバーと同じパース・検証ルール） */
export function buildSpreadsheetImportLocalPreview(opts: {
  text: string;
  columnNames: string[];
  hasHeader: boolean;
  delimiter: SpreadsheetDelimiterMode;
}): SpreadsheetImportLocalPreview | null {
  const text = opts.text;
  const trimmed = text.trim();
  if (!trimmed) return null;

  const preIssue = getImportTextSizeIssue(text);
  if (preIssue === "payload_too_large") {
    return {
      rowCount: 0,
      mappedColumns: [],
      warnings: [formatImportPayloadIssue(preIssue)],
      preview: [],
      invalidColumns: [],
    };
  }

  // Reuse the already-trimmed input; the size check above uses raw text.
  const parsed = parseSpreadsheetImportText({
    text: trimmed,
    columnNames: opts.columnNames,
    hasHeader: opts.hasHeader,
    delimiter: opts.delimiter,
    maxRows: SPREADSHEET_IMPORT_MAX_ROWS + 1,
  });
  const warnings = [...parsed.warnings];
  const rowIssue = getImportRowCountIssue(parsed.rows.length);
  if (rowIssue) {
    warnings.push(formatImportPayloadIssue(rowIssue));
  }

  return {
    rowCount: parsed.rows.length,
    mappedColumns: parsed.mappedColumns,
    warnings,
    preview: parsed.rows.slice(0, 12),
    invalidColumns: parsed.invalidColumns ?? [],
  };
}

export type PreparedSpreadsheetImport = {
  rows: Record<string, string | null>[];
  warnings: string[];
  mappedColumns: string[];
  invalidColumns: string[];
};

// Only this validation boundary may attach user-supplied column details to
// a 400 response. A provider Error with the same prefix is not proof
// that column validation ran.
export class SpreadsheetImportColumnError extends Error {
  #publicMessage: string;

  constructor(code: "unknown_column" | "column_not_editable", columns: readonly string[]) {
    const message = `${code}:${columns.join(",")}`;
    super(message);
    this.#publicMessage = message;
  }

  static readPublicMessage(error: unknown): string | null {
    if (typeof error !== "object" || error === null || !(#publicMessage in error)) {
      return null;
    }
    return error.#publicMessage;
  }
}

/** Keep first-seen column order without retaining every row's flattened keys. */
export function collectSpreadsheetImportColumns(
  rows: readonly Record<string, string | null>[],
  mappedColumns: readonly string[],
): Set<string> {
  if (mappedColumns.length > 0) return new Set(mappedColumns);
  const columns = new Set<string>();
  // Match Array#flatMap's treatment of sparse row arrays, and keep
  // Object.keys' own enumerable property ordering for JSON records.
  rows.forEach(row => {
    for (const key of Object.keys(row)) columns.add(key);
  });
  return columns;
}

export function assertSpreadsheetImportColumns(opts: {
  mappedColumns: string[];
  invalidColumns: string[];
  columnNames: string[];
  readonlyColumns: string[];
}): void {
  if (opts.invalidColumns.length > 0) {
    throw new SpreadsheetImportColumnError("unknown_column", opts.invalidColumns);
  }
  const known = new Set(opts.columnNames);
  const unknown = opts.mappedColumns.filter((column) => !known.has(column));
  if (unknown.length > 0) throw new SpreadsheetImportColumnError("unknown_column", unknown);
  const readonlyNames = new Set(opts.readonlyColumns);
  const readonly = opts.mappedColumns.filter((column) => readonlyNames.has(column));
  if (readonly.length > 0) {
    throw new SpreadsheetImportColumnError("column_not_editable", readonly);
  }
}

export function buildReadonlyImportColumnWarnings(opts: {
  rows: Record<string, string | null>[];
  mappedColumns: string[];
  readonlyColumns: string[];
}): string[] {
  const importedColumns = collectSpreadsheetImportColumns(opts.rows, opts.mappedColumns);
  const ignored = opts.readonlyColumns.filter((column) =>
    importedColumns.has(column),
  );
  if (ignored.length === 0) return [];
  return [`Readonly columns are ignored on import: ${ignored.join(", ")}`];
}

export function omitReadonlyImportColumns(opts: {
  rows: Record<string, string | null>[];
  readonlyColumns: string[];
}): Record<string, string | null>[] {
  if (opts.readonlyColumns.length === 0) return opts.rows;
  const readonlySet = new Set(opts.readonlyColumns);
  return opts.rows.map((row) => {
    const next: Record<string, string | null> = {};
    for (const [column, value] of Object.entries(row)) {
      if (readonlySet.has(column)) continue;
      next[column] = value;
    }
    return next;
  });
}

/**
 * インポート用の行データを解決し、共通検証を通す。
 * 失敗時は errors.ts が理解できる Error を throw する。
 */
export function prepareSpreadsheetImportRows(opts: {
  text?: string | null;
  rows?: Record<string, string | null>[] | null;
  columnNames: string[];
  hasHeader: boolean;
  delimiter: SpreadsheetDelimiterMode;
}): PreparedSpreadsheetImport {
  const text = opts.text ?? "";
  let rows = opts.rows ?? null;
  let warnings: string[] = [];
  let mappedColumns: string[] = [];
  let invalidColumns: string[] = [];

  const textSizeIssue = getImportTextSizeIssue(text);
  if (textSizeIssue) {
    throw new Error(textSizeIssue);
  }
  if (rows != null) {
    const rowIssue = getImportRowCountIssue(rows.length);
    if (rowIssue) {
      throw new Error(rowIssue);
    }
  }

  const trimmed = text.trim();
  if (trimmed !== "") {
    const parsed = parseSpreadsheetImportText({
      text: trimmed,
      columnNames: opts.columnNames,
      hasHeader: opts.hasHeader,
      delimiter: opts.delimiter,
      maxRows: SPREADSHEET_IMPORT_MAX_ROWS + 1,
    });
    rows = parsed.rows;
    warnings = parsed.warnings;
    mappedColumns = parsed.mappedColumns;
    invalidColumns = parsed.invalidColumns ?? [];
  }

  if (!rows || rows.length === 0) {
    throw new Error("no_rows");
  }

  const postIssue = getImportPayloadIssue(text, rows.length);
  if (postIssue) {
    throw new Error(postIssue);
  }

  return { rows, warnings, mappedColumns, invalidColumns };
}
