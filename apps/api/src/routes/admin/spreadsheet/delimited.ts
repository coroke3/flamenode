/** MIG-0638 U02: unmounted CURRENT import source port. */
/**
 * CSV / TSV 共通の区切りテキスト処理。
 * parseCsv はカンマ固定のエイリアスとして csv.ts に残す。
 */

export type DelimiterChar = "," | "\t";

export interface ParseDelimitedOptions {
  maxRows?: number;
}

export function stripBom(input: string): string {
  return input.replace(/^\uFEFF/, "");
}

export function parseDelimited(
  input: string,
  delimiter: DelimiterChar = ",",
  options: ParseDelimitedOptions = {},
): string[][] {
  if (typeof input !== "string") return [];
  const text = stripBom(input);
  const rows: string[][] = [];
  let cur: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const len = text.length;
  const maxRows =
    typeof options.maxRows === "number" && Number.isFinite(options.maxRows)
      ? Math.max(0, Math.trunc(options.maxRows))
      : null;

  if (maxRows === 0) return rows;

  // Search long ordinary runs natively; keep short cells and other runtime
  // delimiter values on the original character path.
  const unquotedToken = delimiter === "," ? /[",\r\n]/g
    : delimiter === "\t" ? /["\t\r\n]/g : null;

  const pushRow = (): boolean => {
    if (!(cur.length === 1 && cur[0] === "")) rows.push(cur);
    return maxRows != null && rows.length >= maxRows;
  };

  while (i < len) {
    if (inQuotes) {
      // Quoted CR/LF and delimiters are ordinary data. Append the whole run,
      // preserving CURRENT's permissive unclosed and mid-field quote rules.
      const quote = text.indexOf('"', i);
      if (quote < 0) {
        field += text.slice(i);
        break;
      }
      if (quote > i) field += text.slice(i, quote);
      i = quote + 1;
      if (text[i] === '"') {
        field += '"';
        i += 1;
        continue;
      }
      inQuotes = false;
      continue;
    }

    // Copy an ordinary unquoted run once instead of creating a string
    // concatenation for every UTF-16 code unit in a long imported cell.
    const start = i;
    while (i < len) {
      const ch = text[i];
      if (ch === '"' || ch === delimiter || ch === "\r" || ch === "\n") break;
      i += 1;
      if (unquotedToken && i - start === 16 && i < len) {
        unquotedToken.lastIndex = i;
        const match = unquotedToken.exec(text);
        i = match?.index ?? len;
        break;
      }
    }
    if (i > start) field += text.slice(start, i);
    if (i === len) break;

    const ch = text[i];
    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }

    if (ch === delimiter) {
      cur.push(field);
      field = "";
      i += 1;
      continue;
    }

    cur.push(field);
    if (pushRow()) return rows;
    cur = [];
    field = "";
    // CRLF is one record separator; bare CR and LF also separate records.
    i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
  }

  if (field.length > 0 || cur.length > 0) {
    cur.push(field);
    pushRow();
  }

  return rows;
}

/** Detect CSV/TSV separators in the first non-blank logical record.
 * Separators inside quoted fields (including multiline fields) are data.
 */
export function detectDelimiter(text: string): DelimiterChar {
  const input = stripBom(text);
  let tabs = 0;
  let commas = 0;
  let inQuotes = false;
  let hasContent = false;
  // Native searches skip long ordinary runs without allocating a substring.
  // Before content, keep tabs and record boundaries as well as non-whitespace;
  // after content, only quotes and separators can affect delimiter detection.
  const leadingToken = /[^\s]|[\t\r\n]/g;
  const syntaxToken = /["\t,\r\n]/g;
  let ordinaryRun = 0;

  for (let i = 0; i < input.length; i += 1) {
    if (inQuotes) {
      // Delimiters and record separators in a quoted run are data. Skip
      // directly to its next quote, including permissive unclosed fields.
      const quote = input.indexOf('"', i);
      if (quote < 0) break;
      i = quote;
      if (input[i + 1] === '"') {
        i += 1;
      } else {
        inQuotes = false;
      }
      continue;
    }

    const ch = input[i];
    if (ch === '"') {
      ordinaryRun = 0;
      inQuotes = true;
      hasContent = true;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (hasContent) break;
      ordinaryRun = 0;
      tabs = 0;
      commas = 0;
      continue; // Skip leading empty/whitespace-only records.
    }
    if (ch === "\t" || ch === ",") {
      if (ch === "\t") tabs += 1;
      else {
        commas += 1;
        hasContent = true;
      }
      ordinaryRun = 0;
      continue;
    }
    if (!hasContent && ch.trim().length > 0) hasContent = true;
    // Keep short fields on the existing character path, avoiding a RegExp
    // match allocation for every cell in separator-heavy inputs.
    if (++ordinaryRun === 16) {
      const scanner = hasContent ? syntaxToken : leadingToken;
      scanner.lastIndex = i + 1;
      const match = scanner.exec(input);
      if (!match) break;
      i = match.index - 1;
      ordinaryRun = 0;
    }
  }
  return tabs > commas ? "\t" : ",";
}

function escapeCell(value: string, delimiter: DelimiterChar): string {
  const needsQuote =
    value.includes(delimiter) ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r");
  if (!needsQuote) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

export function serializeDelimited(
  rows: string[][],
  delimiter: DelimiterChar = ",",
): string {
  return rows
    .map((row) => row.map((cell) => escapeCell(String(cell ?? ""), delimiter)).join(delimiter))
    .join("\n");
}
