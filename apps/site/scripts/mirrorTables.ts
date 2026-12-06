/**
 * Table mirror for the event and video snapshot kinds (MIG-0509). CURRENT's event and video generators
 * (`rebuildEvent*`, `rebuildVideo` with its multi-stage related-video ranking) have no faithful set-based
 * equivalent short of re-implementing about 600 lines of SQL and ranking. Instead of copying that logic, the
 * tables those generators read are copied once, with a small number of keyset-paged SELECTs through the
 * read-only reader, into the schema-only scratch database; CURRENT's generators then run against the scratch
 * unchanged, so the objects are CURRENT's by construction (the parity test compares them with a run against the
 * full source database). Everything stays in the build process memory; nothing is uploaded.
 */
export interface MirrorSource {
  prepare(sql: string): { bind(...values: unknown[]): unknown };
}

type Row = Record<string, unknown>;

/** Tables read by the event and video generators (the test asserts every table in their SQL is listed or tracking). */
export const MIRRORED_TABLES = [
  "events",
  "event_staff",
  "event_groups",
  "event_group_events",
  "slots",
  "videos",
  "video_events",
  "video_members",
  "video_chapters",
  "video_softwares",
  "software_catalog",
  "x_users",
  "event_youtube_playlist_sync",
  "video_youtube_metadata",
  // Fence state is read by the generators (a pending fence must behave as in CURRENT, not as "no fence").
  "public_visibility_fences",
] as const;

export const DEFAULT_MIRROR_PAGE_SIZE = 300;
const MIN_ROWID = BigInt("-9223372036854775808");
const MAX_ROWID = BigInt("9223372036854775807");

function parseMirrorRowid(value: unknown): bigint {
  if (typeof value !== "string" || value.length > 20 || !/^(?:0|-?[1-9][0-9]{0,18})$/.test(value)) {
    throw new Error("mirror: invalid rowid cursor");
  }
  const rowid = BigInt(value);
  if (rowid.toString() !== value || rowid < MIN_ROWID || rowid > MAX_ROWID) {
    throw new Error("mirror: invalid rowid cursor");
  }
  return rowid;
}

async function rows(db: MirrorSource, sql: string, ...values: unknown[]): Promise<Row[]> {
  const statement = db.prepare(sql).bind(...values) as { all(): Promise<{ results?: Row[] }> };
  const result = await statement.all();
  if (!Array.isArray(result?.results)) {
    throw new Error("mirror: invalid query result receipt");
  }
  return result.results;
}

async function run(db: MirrorSource, sql: string, ...values: unknown[]): Promise<void> {
  await (db.prepare(sql).bind(...values) as { run(): Promise<unknown> }).run();
}

export interface MirrorTableReport {
  statements: number;
  rows: number;
  /** Row counts for each remote page, including the terminal empty page at exact multiples. */
  pageRows: number[];
}

export interface MirrorReport {
  statements: number;
  rows: number;
  tables: Record<string, MirrorTableReport>;
}

/**
 * Copies `tables` into `scratch` (same schema). Keyset paging on `rowid`; columns come from the scratch schema so a
 * column the source lacks fails loudly. Triggers of the scratch are dropped first: rows are inserted as they are.
 */
export async function mirrorTables(
  remote: MirrorSource,
  scratch: MirrorSource,
  tables: readonly string[] = MIRRORED_TABLES,
  pageSize: number = DEFAULT_MIRROR_PAGE_SIZE,
  options: { requireEmpty?: boolean; setD1ReadScope?: (scope: string) => void } = {},
): Promise<MirrorReport> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new RangeError("mirror pageSize must be a positive safe integer");
  }
  const report: MirrorReport = { statements: 0, rows: 0, tables: {} };
  const quoteIdentifier = (value: string): string => `"${value.replaceAll('"', '""')}"`;
  // The build owns a fresh scratch DB. Check every destination before any
  // mutation or remote read, so migration seed rows cannot be overwritten.
  // Generic callers retain the original replacement contract.
  if (options.requireEmpty) {
    for (const table of tables) {
      if ((await rows(scratch, `SELECT 1 AS present FROM ${quoteIdentifier(table)} LIMIT 1`)).length !== 0) {
        throw new Error(`mirror: destination table ${table} is not empty`);
      }
    }
  }
  // Tables are filled one after the other, in any order; the source already satisfied its own constraints.
  await run(scratch, "PRAGMA foreign_keys = OFF");
  for (const trigger of await rows(scratch, `SELECT name FROM sqlite_master WHERE type = 'trigger'`)) {
    await run(scratch, `DROP TRIGGER IF EXISTS "${String(trigger.name)}"`);
  }
  for (const table of tables) {
    const tableReport: MirrorTableReport = { statements: 0, rows: 0, pageRows: [] };
    report.tables[table] = tableReport;
    // table_xinfo sees generated/hidden names too. Copy only ordinary writable
    // columns, but use every name when deciding whether SQLite's rowid aliases
    // are shadowed by a real or generated column.
    const metadata = await rows(scratch, `PRAGMA table_xinfo(${quoteIdentifier(table)})`);
    const allColumnNames = metadata.map((column) => String(column.name));
    const columns = metadata
      .filter((column) => Number(column.hidden ?? 0) === 0)
      .map((column) => String(column.name));
    if (columns.length === 0) throw new Error(`mirror: table ${table} is not in the schema`);
    const rowidColumn = ["rowid", "_rowid_", "oid"].find(
      (candidate) => !allColumnNames.some((name) => name.toLowerCase() === candidate),
    );
    if (!rowidColumn) throw new Error(`mirror: table ${table} has no unshadowed rowid alias`);
    if (columns.some((column) => column.toLowerCase() === "__rid")) {
      throw new Error(`mirror: table ${table} shadows the receipt cursor alias`);
    }
    const quoted = columns.map(quoteIdentifier).join(", ");
    const insert = `INSERT OR ${options.requireEmpty ? "ABORT" : "REPLACE"} INTO ${quoteIdentifier(table)} (${quoted}) VALUES (${columns.map(() => "?").join(", ")})`;
    const sourceAlias = quoteIdentifier("mirror_source");
    const rowidExpression = `${sourceAlias}.${quoteIdentifier(rowidColumn)}`;
    const sourceColumns = columns.map((column) => `${sourceAlias}.${quoteIdentifier(column)}`).join(", ");
    // Qualify every projected column: an absent source column must fail even
    // for an empty table and with SQLite double-quoted-string compatibility on.
    // Transport the signed SQLite rowid as decimal text: JSON numbers cannot
    // represent the entire 64-bit range. Include its minimum on the first page.
    let after: bigint | null = null;
    for (;;) {
      let page: Row[];
      options.setD1ReadScope?.(`mirror:${table}:page:${tableReport.statements + 1}`);
      try {
        page = await rows(
          remote,
          `SELECT CAST(${rowidExpression} AS TEXT) AS "__rid", ${sourceColumns} FROM ${quoteIdentifier(table)} AS ${sourceAlias} WHERE ${rowidExpression} ${after === null ? ">=" : ">"} CAST(? AS INTEGER) ORDER BY ${rowidExpression} ASC LIMIT ?`,
          (after ?? MIN_ROWID).toString(),
          pageSize,
        );
      } finally {
        options.setD1ReadScope?.("unscoped");
      }
      report.statements += 1;
      tableReport.statements += 1;
      tableReport.pageRows.push(page.length);
      if (page.length > pageSize) throw new Error("mirror: page size exceeded");
      // Validate the entire receipt before copying any of this page. A bad
      // cursor must not skip/repeat rows; an omitted column is not SQL NULL.
      for (const row of page) {
        if (typeof row !== "object" || row === null || Array.isArray(row)) {
          throw new Error("mirror: invalid row receipt");
        }
        const rowid = parseMirrorRowid(Object.hasOwn(row, "__rid") ? row.__rid : undefined);
        if (after !== null && rowid <= after) throw new Error("mirror: rowid cursor did not advance");
        if (columns.some((column) => !Object.hasOwn(row, column) || row[column] === undefined)) {
          throw new Error("mirror: missing projected column");
        }
        // D1 REST JSON is parsed into JavaScript Numbers before this receipt.
        // An out-of-range INTEGER may already be rounded, and 1e400 becomes
        // Infinity. Do not silently copy an ambiguous numeric value to scratch.
        if (columns.some((column) => {
          const value = row[column];
          return typeof value === "number" &&
            (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)));
        })) {
          throw new Error("mirror: ambiguous numeric receipt");
        }
        after = rowid;
      }
      for (const row of page) {
        await run(scratch, insert, ...columns.map((c) => row[c] ?? null));
        report.rows += 1;
        tableReport.rows += 1;
      }
      if (page.length < pageSize) break;
    }
  }
  return report;
}
