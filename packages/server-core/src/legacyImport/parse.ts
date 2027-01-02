export type LegacyParsedFile = {
  name: string;
  rows: Record<string, unknown>[];
  /** 範囲選択後もnormalizeのエラー行番号を元ファイル基準で維持する。 */
  rowOffset?: number;
};

function stripBom(value: string): string {
  return value.replace(/^\uFEFF/, "");
}

function detectDelimiter(text: string): "," | "\t" {
  const source = stripBom(text);
  let quoted = false;
  let tabs = 0;
  let commas = 0;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (quoted) {
      if (char === '"' && next === '"') index += 1;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "\t") tabs += 1;
    else if (char === ",") commas += 1;
    else if (char === "\n" || char === "\r") break;
  }
  return tabs > commas ? "\t" : ",";
}

function parseDelimited(text: string, delimiter: "," | "\t"): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };

  const source = stripBom(text);
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (quoted) {
      if (char === '"' && next === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field.length === 0) {
      quoted = true;
    } else if (char === delimiter) {
      pushField();
    } else if (char === "\n") {
      pushRow();
    } else if (char !== "\r") {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) pushRow();
  if (quoted) throw new Error("引用符が閉じられていません。");
  return rows;
}

function parseCsv(text: string): Record<string, unknown>[] {
  const grid = parseDelimited(text, detectDelimiter(text)).filter((row) =>
    row.some((cell) => cell.trim() !== ""),
  );
  const [headerRow, ...bodyRows] = grid;
  if (!headerRow) return [];
  const headers = headerRow.map((header) => header.trim());
  return bodyRows.map((cells) => {
    const row: Record<string, unknown> = {};
    headers.forEach((header, index) => {
      if (!header) return;
      Object.defineProperty(row, header, {
        value: (cells[index] ?? "").trim(),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    });
    return row;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function denseRecords(rows: readonly unknown[]): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (!Object.hasOwn(rows, i)) continue;
    const item = rows[i];
    if (isRecord(item)) result.push(item);
  }
  return result;
}

function unwrapJson(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return denseRecords(value);
  if (!isRecord(value)) return [];
  for (const key of ["events", "videos", "data", "items", "rows"]) {
    if (!Object.hasOwn(value, key)) continue;
    const rows = value[key];
    if (Array.isArray(rows)) return denseRecords(rows);
  }
  return [value];
}

function parseLooseJsonObjects(text: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let start = -1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === "}") {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start >= 0) {
        const chunk = text.slice(start, index + 1).replace(/,\s*$/, "");
        try {
          const parsed = JSON.parse(chunk);
          if (isRecord(parsed)) rows.push(parsed);
        } catch {
          // 壊れた断片は行単位で無視し、最終的に0件なら明示エラーにする。
        }
        start = -1;
      }
    }
  }
  return rows;
}

export function parseLegacyImportText(name: string, content: string): LegacyParsedFile {
  const normalizedName = typeof name === "string" && name ? name : "legacy-data.json";
  if (typeof content !== "string") {
    throw new Error(`${normalizedName}: 取り込める行を検出できませんでした。`);
  }
  const text = stripBom(content);
  let rows: Record<string, unknown>[];
  if (/\.(csv|tsv)$/i.test(normalizedName)) {
    rows = parseCsv(text);
  } else {
    try {
      rows = unwrapJson(JSON.parse(text));
    } catch {
      rows = parseLooseJsonObjects(text);
    }
  }
  if (rows.length === 0) {
    throw new Error(`${normalizedName}: 取り込める行を検出できませんでした。`);
  }
  return { name: normalizedName, rows };
}
