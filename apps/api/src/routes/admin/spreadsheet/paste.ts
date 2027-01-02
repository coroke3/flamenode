/** MIG-0638 U02: unmounted CURRENT import source port. */
import { parseSpreadsheetCellInput } from "./cellFormat.ts";
import {
  detectDelimiter,
  parseDelimited,
  serializeDelimited,
  type DelimiterChar,
} from "./delimited.ts";

export type SpreadsheetDelimiterMode = "auto" | "csv" | "tsv";

export interface SpreadsheetPasteOptions {
  hasHeader: boolean;
  delimiter: SpreadsheetDelimiterMode;
  maxRows?: number;
}

export interface SpreadsheetPasteResult {
  delimiter: DelimiterChar;
  mappedColumns: string[];
  rows: Record<string, string | null>[];
  warnings: string[];
  invalidColumns?: string[];
}

function resolveDelimiter(mode: SpreadsheetDelimiterMode, text: string): DelimiterChar {
  if (mode === "csv") return ",";
  if (mode === "tsv") return "\t";
  return detectDelimiter(text);
}

/**
 * 貼り付け / ファイルの区切りテキストをテーブル列にマッピングする。
 */
export function parseSpreadsheetPaste(
  text: string,
  tableColumns: string[],
  options: SpreadsheetPasteOptions,
): SpreadsheetPasteResult {
  const warnings: string[] = [];
  const invalidColumns: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) {
    return { delimiter: ",", mappedColumns: [], rows: [], warnings: ["空の入力です"] };
  }

  const delimiter = resolveDelimiter(options.delimiter, trimmed);
  const parseRowLimit =
    typeof options.maxRows === "number" && Number.isFinite(options.maxRows)
      ? Math.max(0, Math.trunc(options.maxRows)) + (options.hasHeader ? 1 : 0)
      : undefined;
  const grid = parseDelimited(
    trimmed,
    delimiter,
    parseRowLimit == null ? undefined : { maxRows: parseRowLimit },
  );
  if (grid.length === 0) {
    return { delimiter, mappedColumns: [], rows: [], warnings: ["行がありません"] };
  }

  let columnIndexMap: Array<string | null>;

  if (options.hasHeader) {
    const headerCells = grid[0] ?? [];
    // CURRENT selects the first case-insensitive match in schema order.
    // Index the same order once, including repeated/unknown headers.
    const firstColumnByLower = new Map<string, string>();
    for (const name of tableColumns) {
      const lower = name.toLowerCase();
      if (!firstColumnByLower.has(lower)) firstColumnByLower.set(lower, name);
    }
    columnIndexMap = headerCells.map((h) => {
      const trimmedHeader = h.trim();
      if (!trimmedHeader) return null;
      const column = firstColumnByLower.get(trimmedHeader.toLowerCase()) ?? null;
      if (!column) {
        invalidColumns.push(trimmedHeader);
        warnings.push(`取り込み対象外の列: ${trimmedHeader}`);
      }
      return column;
    });
  } else {
    columnIndexMap = tableColumns.map((c) => c);
    if (grid[0] && grid[0].length > tableColumns.length) {
      invalidColumns.push("__extra_columns__");
      warnings.push(
        `列数がテーブルより多いです (${grid[0].length} > ${tableColumns.length})`,
      );
    }
  }

  const mappedColumns = columnIndexMap.filter((c): c is string => c != null);
  const rows: Record<string, string | null>[] = [];

  // For wide, mostly unmapped headers, build the original ascending index
  // list once instead of scanning every unknown/blank column on each row.
  // Keep dense/single-row inputs on the existing path. Duplicate mapped
  // columns must still be visited in header order (last assignment wins).
  const sparseHeaderIndices: number[] | null = options.hasHeader && grid.length > 2 &&
    mappedColumns.length * 2 < columnIndexMap.length ? [] : null;
  if (sparseHeaderIndices) {
    for (let i = 0; i < columnIndexMap.length; i++) {
      if (columnIndexMap[i]) sparseHeaderIndices.push(i);
    }
  }

  // Preserve the legacy two-pass insertion/prototype behavior for unusual
  // caller-supplied schema names. Ordinary positional columns need one pass.
  const legacyPositionalPass = !options.hasHeader &&
    tableColumns.some(col => !col || col === "__proto__");
  // parseDelimited produces dense rows. Skip the header by index instead
  // of allocating another array of all data-row references.
  for (let index = options.hasHeader ? 1 : 0; index < grid.length; index++) {
    const line = grid[index]!;
    if (line.every((c) => !String(c ?? "").trim())) continue;
    const row: Record<string, string | null> = {};
    if (sparseHeaderIndices) {
      for (const i of sparseHeaderIndices) {
        row[columnIndexMap[i]!] = parseSpreadsheetCellInput(line[i]);
      }
    } else if (options.hasHeader || legacyPositionalPass) {
      for (let i = 0; i < columnIndexMap.length; i++) {
        const col = columnIndexMap[i];
        if (!col) continue;
        row[col] = parseSpreadsheetCellInput(line[i]);
      }
    }
    if (!options.hasHeader) {
      for (let i = 0; i < tableColumns.length; i++) {
        const col = tableColumns[i]!;
        row[col] = parseSpreadsheetCellInput(line[i]);
      }
    }
    rows.push(row);
  }

  return { delimiter, mappedColumns, rows, warnings, invalidColumns };
}

export function rowsToDelimitedGrid(
  columns: string[],
  rows: Record<string, unknown>[],
  delimiter: DelimiterChar,
  includeHeader: boolean,
): string {
  const grid: string[][] = [];
  if (includeHeader) grid.push(columns);
  for (const row of rows) {
    grid.push(
      columns.map((col) => {
        const v = row[col];
        if (v == null) return "";
        if (typeof v === "object") return JSON.stringify(v);
        return String(v);
      }),
    );
  }
  return serializeDelimited(grid, delimiter);
}
