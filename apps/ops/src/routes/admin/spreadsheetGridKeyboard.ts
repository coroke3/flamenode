/** MIG-0737 U01: pure keyboard navigation and TSV selection for the Ops admin grid.
 * CURRENT reference: spreadsheetGridUtils.ts moveCell/copySelectionAsTsv.
 * No mutation or direct browser calls; clipboard capture uses an injected reader.
 */
export type GridCell = { row: number; col: number };

export function moveSpreadsheetFocus(
  current: GridCell,
  key: string,
  rowCount: number,
  columnCount: number,
): GridCell {
  if (!Number.isSafeInteger(rowCount) || !Number.isSafeInteger(columnCount) ||
      rowCount < 1 || columnCount < 1) return current;
  let row = current.row;
  let col = current.col;
  if (key === "ArrowUp") row -= 1;
  else if (key === "ArrowDown") row += 1;
  else if (key === "ArrowLeft") col -= 1;
  else if (key === "ArrowRight") col += 1;
  else if (key === "Home") col = 0;
  else if (key === "End") col = columnCount - 1;
  else if (key === "CtrlHome") { row = 0; col = 0; }
  else if (key === "CtrlEnd") { row = rowCount - 1; col = columnCount - 1; }
  else if (key === "CtrlArrowUp") row = 0;
  else if (key === "CtrlArrowDown") row = rowCount - 1;
  else if (key === "CtrlArrowLeft") col = 0;
  else if (key === "CtrlArrowRight") col = columnCount - 1;
  else if (key === "PageUp") row -= 10;
  else if (key === "PageDown") row += 10;
  else if (key === "Tab") col += 1;
  else if (key === "ShiftTab") col -= 1;
  else if (key === "Enter") row += 1;
  else return current;
  return {
    row: Math.max(0, Math.min(rowCount - 1, row)),
    col: Math.max(0, Math.min(columnCount - 1, col)),
  };
}

function plainCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value) ?? "";
  return String(value);
}

/** Escapes multiline/tab data so copying a selection does not shift TSV columns.
 * This is for clipboard transfer, not an executable CSV export.
 */
function quoteTsvCell(text: string): string {
  return /[\t\r\n"]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

export function copySpreadsheetSelection(
  rows: ReadonlyArray<Record<string, unknown>>,
  columns: ReadonlyArray<{ name: string }>,
  anchor: GridCell,
  focus: GridCell,
): string {
  if (rows.length === 0 || columns.length === 0) return "";
  const minRow = Math.max(0, Math.min(anchor.row, focus.row));
  const maxRow = Math.min(rows.length - 1, Math.max(anchor.row, focus.row));
  const minCol = Math.max(0, Math.min(anchor.col, focus.col));
  const maxCol = Math.min(columns.length - 1, Math.max(anchor.col, focus.col));
  if (minRow > maxRow || minCol > maxCol) return "";
  const output: string[] = [];
  for (let row = minRow; row <= maxRow; row++) {
    const cells: string[] = [];
    for (let col = minCol; col <= maxCol; col++) {
      cells.push(quoteTsvCell(plainCell(rows[row]?.[columns[col].name])));
    }
    output.push(cells.join("\t"));
  }
  return output.join("\n");
}

type PasteColumn = { name: string; pk: number; editable: boolean; generated?: boolean };
type PasteCell = { rowIndex: number; column: string; value: string | null };

/**
 * Plan tabular clipboard cells using CURRENT buildGridPasteCellsFromGrid semantics.
 * A recognized header takes precedence over the positional origin. This is a
 * pure preview, not write authorization: resolve live PKs and check authority
 * again before any future mutation. Keep generated columns fenced in Ops.
 */
export function planSpreadsheetGridPaste(
  grid: ReadonlyArray<ReadonlyArray<string>>,
  columns: ReadonlyArray<PasteColumn>,
  focus: GridCell,
  rowCount: number,
  tableEditable: boolean,
): PasteCell[] {
  if (!tableEditable || grid.length === 0 || columns.length === 0 ||
      !Number.isSafeInteger(rowCount) || rowCount < 1 ||
      !Number.isSafeInteger(focus.row) || !Number.isSafeInteger(focus.col)) return [];
  const startRow = Math.min(Math.max(0, focus.row), rowCount - 1);
  const startCol = Math.min(Math.max(0, focus.col), columns.length - 1);
  const header = grid[0] ?? [];
  const headerColumns = header.map(cell => {
    const name = String(cell ?? "").trim().toLowerCase();
    return name ? columns.find(column => column.name.toLowerCase() === name) : undefined;
  });
  const hasHeader = headerColumns.some(column => column !== undefined);
  const firstDataRow = hasHeader ? 1 : 0;
  const cells: PasteCell[] = [];
  for (let r = firstDataRow; r < grid.length; r++) {
    const rowIndex = startRow + r - firstDataRow;
    if (rowIndex >= rowCount) break;
    const line = grid[r] ?? [];
    const width = Math.min(line.length, hasHeader ? headerColumns.length : columns.length - startCol);
    for (let c = 0; c < width; c++) {
      const column = hasHeader ? headerColumns[c] : columns[startCol + c];
      if (!column || !column.editable || column.pk !== 0 || column.generated) continue;
      const source = String(line[c] ?? "");
      const trimmed = source.trim();
      cells.push({ rowIndex, column: column.name,
        value: trimmed === "" || trimmed.toUpperCase() === "NULL" ? null : source });
    }
  }
  return cells;
}

type ClipboardPastePlan = {
  kind: "invalid" | "empty" | "readonly" | "scalar" | "tabular" | "no-target";
  cells: PasteCell[];
  hasDuplicateTargets: boolean;
};

/**
 * CURRENT scalar/tabular ingress projection, given the already parsed
 * plain/HTML grid from the future shared parser. No Clipboard API, editor,
 * HTTP or write authority. Duplicate targets remain in their original order
 * for parity diagnostics; the caller must not treat this plan as dispatchable.
 */
export function planSpreadsheetClipboardPaste(
  plain: string,
  parsedGrid: ReadonlyArray<ReadonlyArray<string>>,
  columns: ReadonlyArray<PasteColumn>,
  focus: GridCell,
  rowCount: number,
  tableEditable: boolean,
): ClipboardPastePlan {
  const empty = (kind: ClipboardPastePlan["kind"]): ClipboardPastePlan =>
    ({ kind, cells: [], hasDuplicateTargets: false });
  if (!tableEditable || !Number.isSafeInteger(rowCount) || rowCount < 1 ||
      columns.length === 0 || !Number.isSafeInteger(focus.row) ||
      !Number.isSafeInteger(focus.col)) return empty("invalid");
  const origin = {
    row: Math.min(Math.max(0, focus.row), rowCount - 1),
    col: Math.min(Math.max(0, focus.col), columns.length - 1),
  };
  const tabular = plain.includes("\t") ||
    plain.split(/\r?\n/).filter(line => line.length > 0).length > 1 ||
    parsedGrid.length > 1 || (parsedGrid[0]?.length ?? 0) > 1;
  if (!tabular) {
    const trimmed = plain.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (!trimmed) return empty("empty");
    const column = columns[origin.col];
    if (!column.editable || column.pk !== 0 || column.generated) return empty("readonly");
    return {
      kind: "scalar",
      cells: [{ rowIndex: origin.row, column: column.name,
        value: trimmed.toUpperCase() === "NULL" ? null : trimmed }],
      hasDuplicateTargets: false,
    };
  }
  const cells = planSpreadsheetGridPaste(parsedGrid, columns, origin, rowCount, tableEditable);
  if (cells.length === 0) return empty("no-target");
  const seen = new Set<string>();
  let hasDuplicateTargets = false;
  for (const cell of cells) {
    const key = JSON.stringify([cell.rowIndex, cell.column]);
    if (seen.has(key)) hasDuplicateTargets = true;
    seen.add(key);
  }
  return { kind: "tabular", cells, hasDuplicateTargets };
}

type PasteDestinationDiagnostic = {
  kind: "no-target" | "unproved-key-metadata" | "unproved-key-visibility" |
    "unproved-row-identity" | "duplicate-visible-key" | "unproved-destination" |
    "duplicate-destination" | "visible-wire-unique-only";
  matchedCells: number;
};

/**
 * Inspect only a single displayed snapshot. The future caller must obtain
 * unmaskedKeyNames from a verified read contract, not infer it from the
 * editable flag. The current DTO cannot establish that evidence on its own.
 * No key values or write payloads leave this helper. String tuple equality
 * does not establish SQLite affinity/collation identity, current page/authority
 * or server-side CAS. Even the successful diagnostic is NOT dispatchable.
 */
export function inspectSpreadsheetPasteDestinations(
  rows: ReadonlyArray<Record<string, unknown>>,
  columns: ReadonlyArray<PasteColumn>,
  primaryKeys: ReadonlyArray<string>,
  cells: ReadonlyArray<PasteCell>,
  tableEditable: boolean,
  unmaskedKeyNames: ReadonlyArray<string> | null = null,
): PasteDestinationDiagnostic {
  const stop = (kind: PasteDestinationDiagnostic["kind"]): PasteDestinationDiagnostic =>
    ({ kind, matchedCells: 0 });
  if (cells.length === 0) return stop("no-target");
  if (!tableEditable) return stop("unproved-destination");
  const names = new Set<string>();
  for (const column of columns) {
    if (typeof column.name !== "string" || !column.name.trim() ||
        column.name.includes("\0") || /[\uD800-\uDFFF]/u.test(column.name) ||
        !Number.isSafeInteger(column.pk) || column.pk < 0 ||
        names.has(column.name.toLowerCase())) return stop("unproved-key-metadata");
    names.add(column.name.toLowerCase());
  }
  const pkMeta = columns.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk);
  if (primaryKeys.length === 0 || pkMeta.length !== primaryKeys.length ||
      pkMeta.some((column, i) => column.pk !== i + 1 || column.name !== primaryKeys[i] ||
        column.generated === true)) return stop("unproved-key-metadata");
  if (unmaskedKeyNames === null || unmaskedKeyNames.length !== primaryKeys.length ||
      new Set(unmaskedKeyNames).size !== primaryKeys.length ||
      primaryKeys.some(name => !unmaskedKeyNames.includes(name))) return stop("unproved-key-visibility");

  const tuples: string[][] = [];
  const identities = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return stop("unproved-row-identity");
    const parts: string[] = [];
    for (const key of primaryKeys) {
      if (!Object.hasOwn(row, key)) return stop("unproved-row-identity");
      const value = row[key];
      if (typeof value !== "string" && (typeof value !== "number" || !Number.isSafeInteger(value))) {
        return stop("unproved-row-identity");
      }
      const text = String(value);
      // A JSON-escaped lone surrogate can become U+FFFD at the SQLite TEXT
      // binding boundary. Unicode mode preserves valid supplementary pairs.
      if (!text.trim() || text.includes("\0") || /[\uD800-\uDFFF]/u.test(text)) {
        return stop("unproved-row-identity");
      }
      parts.push(text);
    }
    const identity = JSON.stringify(parts);
    if (identities.has(identity)) return stop("duplicate-visible-key");
    identities.add(identity);
    tuples.push(parts);
  }

  const destinations = new Set<string>();
  const columnByName = new Map(columns.map(column => [column.name, column]));
  for (const cell of cells) {
    const column = columnByName.get(cell.column);
    if (!Number.isSafeInteger(cell.rowIndex) || cell.rowIndex < 0 || cell.rowIndex >= rows.length ||
        !column || column.pk !== 0 || column.editable !== true || column.generated ||
        !Object.hasOwn(rows[cell.rowIndex], cell.column) ||
        !(typeof cell.value === "string" || cell.value === null)) return stop("unproved-destination");
    const destination = JSON.stringify([tuples[cell.rowIndex], cell.column]);
    if (destinations.has(destination)) return stop("duplicate-destination");
    destinations.add(destination);
  }
  return { kind: "visible-wire-unique-only", matchedCells: cells.length };
}

type RangeMutationPlan = { kind: "invalid" | "no-target" | "planned"; cells: PasteCell[] };

/**
 * Pure CURRENT clear/fill-down projection. Cut may reuse a clear plan only
 * after a separately verified clipboard receipt. Never dispatch these cells
 * directly: inspect visible destinations and establish live authority, PK
 * provenance, atomicity, server identity/CAS and budget before a bulk write.
 */
export function planSpreadsheetRangeMutation(
  action: "clear" | "fillDown",
  rows: ReadonlyArray<Record<string, unknown>>,
  columns: ReadonlyArray<PasteColumn>,
  anchor: GridCell,
  focus: GridCell,
  tableEditable: boolean,
): RangeMutationPlan {
  const stop = (kind: "invalid" | "no-target"): RangeMutationPlan => ({ kind, cells: [] });
  if (!tableEditable || rows.length === 0 || columns.length === 0) return stop("no-target");
  const valid = (p: GridCell) => Number.isSafeInteger(p.row) && Number.isSafeInteger(p.col) &&
    p.row >= 0 && p.row < rows.length && p.col >= 0 && p.col < columns.length;
  if (!valid(anchor) || !valid(focus)) return stop("invalid");
  const names = new Set<string>();
  for (const column of columns) {
    if (typeof column.name !== "string" || !column.name.trim() || column.name.includes("\0") ||
        /[\uD800-\uDFFF]/u.test(column.name) || names.has(column.name.toLowerCase()) ||
        !Number.isSafeInteger(column.pk) || column.pk < 0) return stop("invalid");
    names.add(column.name.toLowerCase());
  }
  const r0 = Math.min(anchor.row, focus.row), r1 = Math.max(anchor.row, focus.row);
  const c0 = Math.min(anchor.col, focus.col), c1 = Math.max(anchor.col, focus.col);
  const eligible = (c: PasteColumn) => c.pk === 0 && c.editable === true && !c.generated;
  const ownCell = (r: number, c: PasteColumn) => {
    const row = rows[r];
    return !!row && typeof row === "object" && !Array.isArray(row) && Object.hasOwn(row, c.name);
  };
  const cells: PasteCell[] = [];
  if (action === "clear") {
    // CURRENT clear is row-major.
    for (let r = r0; r <= r1; r++) {
      for (let i = c0; i <= c1; i++) {
        const c = columns[i];
        if (!eligible(c)) continue;
        if (!ownCell(r, c)) return stop("invalid");
        cells.push({ rowIndex: r, column: c.name, value: null });
      }
    }
  } else if (action === "fillDown") {
    // CURRENT fill is column-major, with the top visible row as the source.
    if (r1 === r0) return stop("no-target");
    for (let i = c0; i <= c1; i++) {
      const c = columns[i];
      if (!eligible(c)) continue;
      if (!ownCell(r0, c)) return stop("invalid");
      const raw = rows[r0][c.name];
      if (raw !== null && typeof raw !== "string" && typeof raw !== "boolean" &&
          !(typeof raw === "number" && Number.isFinite(raw))) return stop("invalid");
      // Unlike paste, fill copies the display value, including literal NULL and whitespace.
      const value = raw === null || raw === "" ? null : String(raw);
      for (let r = r0 + 1; r <= r1; r++) {
        if (!ownCell(r, c)) return stop("invalid");
        cells.push({ rowIndex: r, column: c.name, value });
      }
    }
  } else {
    return stop("invalid");
  }
  return cells.length ? { kind: "planned", cells } : stop("no-target");
}

type ClipboardFormat = "text/plain" | "text/html";
type ClipboardItemReader = {
  readonly types: ReadonlyArray<string>;
  getType(type: ClipboardFormat): Promise<{ readonly size: number; text(): Promise<string> }>;
};
type SpreadsheetClipboardReader = {
  read?(): Promise<ReadonlyArray<ClipboardItemReader>>;
  readText?(): Promise<string>;
};
type ClipboardCapture =
  | { kind: "captured"; plain: string; html: string }
  | { kind: "empty" | "unavailable" | "retired" | "budget-exceeded" };

type ClipboardCaptureLimits = { maxItems: number; maxBytes: number };

// Count UTF-8 without allocating an encoded copy. Isolated surrogates
// encode as U+FFFD. null means the remaining budget would be exceeded.
function remainingClipboardUtf8(value: string, bytes: number): number | null {
  if (value.length > bytes) return null;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    let size = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : 3;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { size = 4; i++; }
    }
    if (size > bytes) return null;
    bytes -= size;
  }
  return bytes;
}

/**
 * Capture raw CURRENT clipboard inputs without importing a second parser.
 * Require caller-owned item and byte limits. Aggregate rich Blob sizes
 * before decoding and decoded UTF-8 bytes independently, including earlier
 * MIME occurrences and partial reads before fallback. Oversize is terminal.
 * read()/getType()/readText() can allocate inside the browser before resolving;
 * only Blob.text() can be gated before decode here. No mutation or authority.
 * The caller owns receipt validity; an in-flight prompt cannot be cancelled.
 */
export async function captureSpreadsheetClipboard(
  reader: SpreadsheetClipboardReader | null,
  isCurrent: () => boolean,
  limits: ClipboardCaptureLimits,
): Promise<ClipboardCapture> {
  if (!isCurrent()) return { kind: "retired" };
  if (!reader || !Number.isSafeInteger(limits?.maxItems) || limits.maxItems < 1 ||
      !Number.isSafeInteger(limits?.maxBytes) || limits.maxBytes < 1) return { kind: "unavailable" };
  const { maxItems, maxBytes } = limits;
  let rawRemaining = maxBytes;
  let decodedRemaining = maxBytes;

  if (reader.read) {
    try {
      const items = await reader.read();
      if (!isCurrent()) return { kind: "retired" };
      if (!Array.isArray(items)) return { kind: "unavailable" };
      const itemCount = items.length;
      if (itemCount > maxItems) return { kind: "budget-exceeded" };
      let plain = "", html = "";
      for (let i = 0; i < itemCount; i++) {
        const item = items[i];
        // CURRENT takes the last occurrence of each MIME type. All preceding
        // reads still count towards the aggregate acquisition limits.
        for (const type of ["text/plain", "text/html"] as const) {
          if (!isCurrent()) return { kind: "retired" };
          if (!item.types.includes(type)) continue;
          const blob = await item.getType(type);
          if (!isCurrent()) return { kind: "retired" };
          const size = blob.size;
          if (!Number.isSafeInteger(size) || size < 0) return { kind: "unavailable" };
          if (size > rawRemaining) return { kind: "budget-exceeded" };
          rawRemaining -= size;
          const value = await blob.text();
          if (!isCurrent()) return { kind: "retired" };
          if (typeof value !== "string") return { kind: "unavailable" };
          const remaining = remainingClipboardUtf8(value, decodedRemaining);
          if (remaining === null) return { kind: "budget-exceeded" };
          decodedRemaining = remaining;
          if (type === "text/plain") plain = value;
          else html = value;
        }
      }
      if (!isCurrent()) return { kind: "retired" };
      if (plain.trim() || html.trim()) return { kind: "captured", plain, html };
    } catch {
      // Discard partial rich input, as CURRENT does on a rich read failure.
      // Do not restore the spent decoded-byte budget.
      if (!isCurrent()) return { kind: "retired" };
    }
  }

  if (!isCurrent()) return { kind: "retired" };
  if (!reader.readText) return { kind: "unavailable" };
  if (decodedRemaining === 0) return { kind: "budget-exceeded" };
  try {
    const plain = await reader.readText();
    if (!isCurrent()) return { kind: "retired" };
    if (typeof plain !== "string") return { kind: "unavailable" };
    if (remainingClipboardUtf8(plain, decodedRemaining) === null) return { kind: "budget-exceeded" };
    return plain.trim() ? { kind: "captured", plain, html: "" } : { kind: "empty" };
  } catch {
    return { kind: isCurrent() ? "unavailable" : "retired" };
  }
}

/** Read native event data synchronously, while the browser still owns the
 * DataTransfer. Call only for grid-owned paste, not native editor inputs.
 * The browser may allocate before getData returns; reject oversize plain
 * before reading HTML and cap the combined decoded bytes. No write authority.
 */
export function captureSpreadsheetDataTransfer(
  reader: { getData(type: ClipboardFormat): string } | null,
  isCurrent: () => boolean,
  maxBytes: number,
): ClipboardCapture {
  if (!isCurrent()) return { kind: "retired" };
  if (!reader || !Number.isSafeInteger(maxBytes) || maxBytes < 1) return { kind: "unavailable" };
  try {
    const plain = reader.getData("text/plain");
    if (!isCurrent()) return { kind: "retired" };
    if (typeof plain !== "string") return { kind: "unavailable" };
    const remaining = remainingClipboardUtf8(plain, maxBytes);
    if (remaining === null) return { kind: "budget-exceeded" };
    const html = reader.getData("text/html");
    if (!isCurrent()) return { kind: "retired" };
    if (typeof html !== "string") return { kind: "unavailable" };
    if (remainingClipboardUtf8(html, remaining) === null) return { kind: "budget-exceeded" };
    return plain || html ? { kind: "captured", plain, html } : { kind: "empty" };
  } catch {
    return { kind: isCurrent() ? "unavailable" : "retired" };
  }
}

function validCapturedPasteDestination(
  columns: ReadonlyArray<PasteColumn>,
  focus: GridCell,
  rowCount: number,
  tableEditable: boolean,
): boolean {
  return tableEditable && Number.isSafeInteger(rowCount) && rowCount > 0 &&
    Number.isSafeInteger(focus.row) && Number.isSafeInteger(focus.col) &&
    focus.row >= 0 && focus.row < rowCount && focus.col >= 0 && focus.col < columns.length;
}

type CapturedPastePlan =
  | { kind: "not-captured"; capture: Exclude<ClipboardCapture["kind"], "captured"> }
  | { kind: "retired" | "invalid" | "parse-failed" }
  | { kind: "planned"; plan: ClipboardPastePlan };

/**
 * Compose raw capture with the future single shared CURRENT parser.
 * No HTML interpretation, browser event ownership, or write authorization
 * here. A successful result is still just a preview, including duplicate
 * targets and empty/no-target plans. The caller must supply a live receipt,
 * a trusted parser and a verified destination snapshot before dispatch.
 */
export function planCapturedSpreadsheetPaste(
  capture: ClipboardCapture,
  parse: (plain: string, html: string) => ReadonlyArray<ReadonlyArray<string>>,
  columns: ReadonlyArray<PasteColumn>,
  focus: GridCell,
  rowCount: number,
  tableEditable: boolean,
  isCurrent: () => boolean,
): CapturedPastePlan {
  if (!isCurrent()) return { kind: "retired" };
  if (capture.kind !== "captured") return { kind: "not-captured", capture: capture.kind };
  // Never clamp a delayed ingress receipt to a different visible destination.
  if (!validCapturedPasteDestination(columns, focus, rowCount, tableEditable)) {
    return { kind: "invalid" };
  }
  try {
    const grid = parse(capture.plain, capture.html);
    if (!isCurrent()) return { kind: "retired" };
    if (!Array.isArray(grid)) return { kind: "parse-failed" };
    for (const line of grid) {
      if (!Array.isArray(line)) return { kind: "parse-failed" };
      for (let i = 0; i < line.length; i++) {
        if (!Object.hasOwn(line, i) || typeof line[i] !== "string") return { kind: "parse-failed" };
      }
    }
    const plan = planSpreadsheetClipboardPaste(capture.plain, grid, columns, focus, rowCount, tableEditable);
    return isCurrent() ? { kind: "planned", plan } : { kind: "retired" };
  } catch {
    return { kind: isCurrent() ? "parse-failed" : "retired" };
  }
}

export type ClipboardEvidenceBudget = {
  maxBytes: number;
  maxRows: number;
  maxCells: number;
  maxColumns: number;
  maxHeaderComparisons: number;
};

// Bound diagnostic duplication, including equivalent alternatives. These are
// caller-supplied diagnostic limits, not CURRENT parser or write limits.
function createClipboardEvidenceBudget(limits: ClipboardEvidenceBudget, exceeded: () => never) {
  let { maxBytes: bytes, maxRows: rows, maxCells: cells } = limits;
  const { maxColumns, maxHeaderComparisons } = limits;
  if (![bytes, rows, cells, maxColumns, maxHeaderComparisons].every(value => Number.isSafeInteger(value) && value > 0)) {
    throw new Error("clipboard_format_evidence_invalid");
  }
  const chargeText = (value: string) => {
    const remaining = remainingClipboardUtf8(value, bytes);
    if (remaining === null) exceeded();
    else bytes = remaining;
  };
  const validCount = (count: number) => {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("clipboard_format_evidence_invalid");
  };
  return {
    chargeText,
    checkColumns(count: number) {
      validCount(count);
      if (count > maxColumns) exceeded();
    },
    checkHeaderComparisons(width: number, columnCount: number) {
      // The existing first-match scan can inspect every column per header cell.
      // Division avoids an unsafe product; this conservative bound also covers scalar previews.
      if (width > Math.floor(maxHeaderComparisons / columnCount)) exceeded();
    },
    chargeRows(count: number) { validCount(count); if (count > rows) exceeded(); rows -= count; },
    chargeCells(count: number) { validCount(count); if (count > cells) exceeded(); cells -= count; },
  };
}

type ClipboardEvidenceFormat = "plain-tsv" | "plain-csv" | "html";
type ClipboardEvidenceInput = {
  current: ReadonlyArray<ReadonlyArray<string>>;
  alternatives: ReadonlyArray<{
    format: ClipboardEvidenceFormat;
    grid: ReadonlyArray<ReadonlyArray<string>>;
  }>;
};
type ClipboardEvidenceGroup = {
  formats: Array<"current" | ClipboardEvidenceFormat>;
  grid: string[][];
};
type CapturedPasteEvidence =
  | Exclude<CapturedPastePlan, { kind: "planned" }>
  | { kind: "budget-exceeded" }
  | {
      kind: "diagnosed";
      raw: { plain: string; html: string };
      preview: ClipboardPastePlan;
      comparison: "uncompared" | "agree" | "ambiguous";
      interpretations: ClipboardEvidenceGroup[];
    };

/**
 * Record explicit alternative interpretations from the trusted shared parser.
 * Keep CURRENT's preview unchanged. Even agreement is not format provenance,
 * destination identity, authority, or permission to dispatch any write.
 * Never infer alternatives, pick a winner, or re-read the clipboard here.
 * A budget-exceeded result provides no diagnostic or dispatchable preview.
 * The byte budget includes raw inputs, column names and all grid copies;
 * column count and worst-case header comparisons are bounded separately.
 * The separate CURRENT preview path is unchanged. Parser allocation itself
 * must be bounded by the future integration, not by this post-parse check.
 */
export function diagnoseCapturedSpreadsheetPaste(
  capture: ClipboardCapture,
  parse: (plain: string, html: string) => ClipboardEvidenceInput,
  columns: ReadonlyArray<PasteColumn>,
  focus: GridCell,
  rowCount: number,
  tableEditable: boolean,
  isCurrent: () => boolean,
  limits: ClipboardEvidenceBudget,
): CapturedPasteEvidence {
  if (!isCurrent()) return { kind: "retired" };
  if (capture.kind !== "captured") return { kind: "not-captured", capture: capture.kind };
  const stableFocus = { row: focus.row, col: focus.col };
  if (!validCapturedPasteDestination(columns, stableFocus, rowCount, tableEditable)) return { kind: "invalid" };
  const stable = { kind: "captured" as const, plain: capture.plain, html: capture.html };
  const evidence: { groups?: ClipboardEvidenceGroup[]; compared?: boolean } = {};
  const fail = () => { throw new Error("clipboard_format_evidence_invalid"); };
  let budgetExceeded = false;
  const exceeded = (): never => {
    budgetExceeded = true;
    throw new Error("clipboard_format_evidence_budget");
  };
  let budget: ReturnType<typeof createClipboardEvidenceBudget>;
  const projectionColumns: PasteColumn[] = [];
  try {
    if (typeof stable.plain !== "string" || typeof stable.html !== "string" || !Array.isArray(columns)) fail();
    budget = createClipboardEvidenceBudget(limits, exceeded);
    budget.chargeText(stable.plain);
    budget.chargeText(stable.html);
    const columnCount = columns.length;
    budget.checkColumns(columnCount);
    for (let i = 0; i < columnCount; i++) {
      if (!isCurrent()) return { kind: "retired" };
      if (!Object.hasOwn(columns, i)) fail();
      const column = columns[i];
      if (!column || typeof column !== "object") fail();
      const { name, pk, editable, generated } = column;
      if (typeof name !== "string" || !Number.isSafeInteger(pk) || pk < 0 ||
          typeof editable !== "boolean" || (generated !== undefined && typeof generated !== "boolean")) fail();
      budget.chargeText(name);
      projectionColumns.push({ name, pk, editable, ...(generated === undefined ? {} : { generated }) });
    }
  } catch {
    return !isCurrent() ? { kind: "retired" } : budgetExceeded ? { kind: "budget-exceeded" } : { kind: "parse-failed" };
  }
  // Snapshot dense own indexed strings, not the parser's array iterator.
  const copyGrid = (value: unknown, budget: ReturnType<typeof createClipboardEvidenceBudget>): string[][] => {
    if (!Array.isArray(value)) throw new Error("clipboard_format_evidence_invalid");
    const rowLength = value.length;
    budget.chargeRows(rowLength);
    const grid: string[][] = [];
    for (let r = 0; r < rowLength; r++) {
      if (!Object.hasOwn(value, r)) fail();
      const line: unknown = value[r];
      if (!Array.isArray(line)) throw new Error("clipboard_format_evidence_invalid");
      const cellLength = line.length;
      budget.chargeCells(cellLength);
      const cells: string[] = [];
      for (let c = 0; c < cellLength; c++) {
        if (!Object.hasOwn(line, c)) fail();
        const cell: unknown = line[c];
        if (typeof cell !== "string") throw new Error("clipboard_format_evidence_invalid");
        budget.chargeText(cell);
        cells.push(cell);
      }
      grid.push(cells);
    }
    return grid;
  };
  const sameGrid = (a: string[][], b: string[][]): boolean =>
    a.length === b.length && a.every((line, r) =>
      line.length === b[r].length && line.every((cell, c) => cell === b[r][c]));

  const projected = planCapturedSpreadsheetPaste(stable, (plain, html) => {
    const result = parse(plain, html);
    if (!isCurrent()) return [];
    if (!result || typeof result !== "object" ||
        !Object.hasOwn(result, "current") || !Object.hasOwn(result, "alternatives")) fail();
    const current = copyGrid(result.current, budget);
    budget.checkHeaderComparisons(current[0]?.length ?? 0, projectionColumns.length);
    const alternatives = result.alternatives;
    // At most one explicit grid per known format; no inferred parser result.
    if (!Array.isArray(alternatives)) fail();
    const alternativeCount = alternatives.length;
    if (!Number.isSafeInteger(alternativeCount) || alternativeCount < 0 || alternativeCount > 3) fail();
    const groups: ClipboardEvidenceGroup[] = [{ formats: ["current"], grid: current }];
    const seen = new Set<ClipboardEvidenceFormat>();
    for (let i = 0; i < alternativeCount; i++) {
      if (!isCurrent()) return [];
      if (!Object.hasOwn(alternatives, i)) fail();
      const entry = alternatives[i];
      if (!entry || typeof entry !== "object" ||
          !Object.hasOwn(entry, "format") || !Object.hasOwn(entry, "grid")) fail();
      const format = entry.format;
      if ((format !== "plain-tsv" && format !== "plain-csv" && format !== "html") ||
          seen.has(format) || !(format === "html" ? html.length : plain.length)) fail();
      seen.add(format);
      const grid = copyGrid(entry.grid, budget);
      const existing = groups.find(group => sameGrid(group.grid, grid));
      if (existing) existing.formats.push(format);
      else groups.push({ formats: [format], grid });
    }
    if (!isCurrent()) return [];
    evidence.groups = groups;
    evidence.compared = alternativeCount > 0;
    return current;
  }, projectionColumns, stableFocus, rowCount, tableEditable, isCurrent);

  if (projected.kind !== "planned") {
    return projected.kind === "parse-failed" && budgetExceeded ? { kind: "budget-exceeded" } : projected;
  }
  if (!isCurrent()) return { kind: "retired" };
  if (!evidence.groups) return { kind: "parse-failed" };
  return {
    kind: "diagnosed",
    raw: { plain: stable.plain, html: stable.html },
    preview: projected.plan,
    comparison: !evidence.compared ? "uncompared" : evidence.groups.length === 1 ? "agree" : "ambiguous",
    interpretations: evidence.groups,
  };
}
