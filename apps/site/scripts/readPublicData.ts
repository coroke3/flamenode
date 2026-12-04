import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

export const EVENTS_INDEX_MAX_ROWS = 200;
export const EVENT_GROUP_MAX_ROWS = 50;
export const EVENT_GROUP_EVENT_MAX_PER_GROUP = 20;
export const EVENT_GROUP_EVENT_MAX_ROWS =
  EVENT_GROUP_MAX_ROWS * EVENT_GROUP_EVENT_MAX_PER_GROUP;
export const PUBLIC_STAFF_MAX_PER_EVENT = 20;
export const PUBLIC_STAFF_EVENT_ID_CHUNK_SIZE = 90;

export interface D1PreparedStatementLike {
  bind(...args: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
}

export interface D1Like {
  prepare(sql: string): D1PreparedStatementLike;
}

export interface PublicEventItem {
  id: string;
  title: string;
  explanation: string | null;
  icon_url: string | null;
  img_url: string | null;
  accent_color: string | null;
  event_type: string;
  slot_type: string;
  slot_visibility_mode: string;
  max_slots_per_video: number;
  start_time: number | null;
  end_time: number | null;
  entry_start_time: number | null;
  entry_end_time: number | null;
  visibility_status: string;
  created_at: number;
  public_operator_names?: string[];
  [key: string]: unknown;
}

export interface PublicEventGroupSection {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  group_type: string;
  icon_url: string | null;
  accent_color: string | null;
  sort_order: number;
  latest_event_start_time: number | null;
  events: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface EventsIndexPayload {
  generated_at: number;
  items: PublicEventItem[];
  group_sections: PublicEventGroupSection[];
}

const EVENT_INDEX_COLUMNS = [
  "id",
  "title",
  "explanation",
  "icon_url",
  "img_url",
  "accent_color",
  "event_type",
  "slot_type",
  "slot_visibility_mode",
  "max_slots_per_video",
  "start_time",
  "end_time",
  "entry_start_time",
  "entry_end_time",
  "visibility_status",
  "created_at",
];

const NON_POINT_EVENT_PERIOD_SQL = `(
  (start_time IS NULL AND end_time IS NULL)
  OR (start_time IS NOT NULL AND end_time IS NOT NULL)
)`;

const EVENTS_INDEX_SQL = `SELECT ${EVENT_INDEX_COLUMNS.join(", ")},
         (SELECT COUNT(*) FROM (
           SELECT 1 FROM events
           WHERE visibility_status = 'public'
             AND ${NON_POINT_EVENT_PERIOD_SQL}
           LIMIT ?
         )) AS __snapshot_total
         FROM events
         WHERE visibility_status = 'public'
           AND ${NON_POINT_EVENT_PERIOD_SQL}
         -- Match CURRENT workers/json-generator/rebuild.ts::rebuildEventsIndex.
         -- Do not impose additional tie-breakers here: they change legacy ordering.
         ORDER BY start_time DESC
         LIMIT ?`;

function normalizeNumber(value: unknown): number | null {
  // Match CURRENT rebuild.ts for group sort_order and latest event times.
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? Math.floor(number) : null;
}

function latestEventStart(events: readonly Record<string, unknown>[]): number | null {
  let latest: number | null = null;
  for (const event of events) {
    const startTime = normalizeNumber(event.start_time);
    if (startTime === null) continue;
    if (latest === null || startTime > latest) {
      latest = startTime;
    }
  }
  return latest;
}

// All these SQL families return a dense, bounded array of row objects.
// Keep the adapter boundary strict even outside the fixed REST transport.
function checkedEnrichmentRows<T>(
  response: { results?: T[] } | null | undefined,
  maxRows: number,
  family: "staff" | "group" | "junction",
): T[] {
  const rows = response?.results;
  if (!Array.isArray(rows) || rows.length > maxRows) {
    throw new Error(`Events index invalid ${family} row receipt`);
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!Object.hasOwn(rows, i) || !row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`Events index invalid ${family} row receipt`);
    }
  }
  return rows;
}

// A total row cap cannot establish the SQL partition bound or the
// identity of the parent whose rows were requested. Validate before enrichment.
function checkEnrichmentParentLimits(
  rows: readonly Record<string, unknown>[],
  requestedIds: readonly string[],
  field: "event_id" | "group_id",
  maxPerParent: number,
  family: "staff" | "junction",
): void {
  const counts = new Map(requestedIds.map(id => [id, 0]));
  for (const row of rows) {
    const id = row[field];
    if (!Object.hasOwn(row, field) || typeof id !== "string" || !counts.has(id)) {
      throw new Error(`Events index invalid ${family} parent receipt`);
    }
    const count = counts.get(id)! + 1;
    if (count > maxPerParent) {
      throw new Error(`Events index invalid ${family} parent receipt`);
    }
    counts.set(id, count);
  }
}

export async function attachPublicOperatorNames(
  db: D1Like,
  rows: readonly Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const eventIds = Array.from(
    new Set(
      rows
        .map((row) => String(row.id ?? "").trim())
        .filter(Boolean),
    ),
  );

  if (eventIds.length === 0) {
    return rows.map((row) => ({
      ...row,
      public_operator_names: [],
    }));
  }

  const namesByEvent = new Map<string, string[]>();

  for (let offset = 0; offset < eventIds.length; offset += PUBLIC_STAFF_EVENT_ID_CHUNK_SIZE) {
    const chunk = eventIds.slice(offset, offset + PUBLIC_STAFF_EVENT_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(",");

    const result = await db
      .prepare(
        `WITH ranked_public_staff AS (
           SELECT event_id, display_name,
                  ROW_NUMBER() OVER (
                    PARTITION BY event_id
                    ORDER BY created_at ASC, id ASC
                  ) AS staff_rank
           FROM event_staff
           WHERE is_public = 1
             AND event_id IN (${placeholders})
         )
         SELECT event_id, display_name
         FROM ranked_public_staff
         WHERE staff_rank <= ?
         ORDER BY event_id ASC, staff_rank ASC`,
      )
      .bind(...chunk, PUBLIC_STAFF_MAX_PER_EVENT)
      .all<{ event_id: string; display_name: string }>();

    const staffRows = checkedEnrichmentRows(result, chunk.length * PUBLIC_STAFF_MAX_PER_EVENT, "staff");
    checkEnrichmentParentLimits(staffRows, chunk, "event_id", PUBLIC_STAFF_MAX_PER_EVENT, "staff");
    for (const staff of staffRows) {
      const eventId = String(staff.event_id ?? "").trim();
      const displayName = String(staff.display_name ?? "").trim();
      if (!eventId || !displayName) continue;
      const current = namesByEvent.get(eventId) ?? [];
      if (!current.includes(displayName)) {
        current.push(displayName);
        namesByEvent.set(eventId, current);
      }
    }
  }

  return rows.map((row) => ({
    ...row,
    public_operator_names: namesByEvent.get(String(row.id ?? "").trim()) ?? [],
  }));
}

export async function readEventGroupSections(db: D1Like): Promise<PublicEventGroupSection[]> {
  const groups = await db
    .prepare(
      `SELECT id, slug, name, description, group_type, icon_url, accent_color, sort_order
       FROM event_groups
       WHERE visibility_status = 'public'
       ORDER BY sort_order ASC, name ASC
       LIMIT ?`,
    )
    .bind(EVENT_GROUP_MAX_ROWS)
    .all<Record<string, unknown>>();

  const groupRows = checkedEnrichmentRows(groups, EVENT_GROUP_MAX_ROWS, "group");
  if (groupRows.length === 0) return [];

  const groupIds = groupRows
    .map((group) => String(group.id ?? "").trim())
    .filter(Boolean);
  if (groupIds.length === 0) return [];

  const placeholders = groupIds.map(() => "?").join(",");
  const eventsByGroup = new Map<string, Record<string, unknown>[]>();

  const junctionRows = await db
    .prepare(
      `WITH ranked_group_events AS (
         SELECT ege.event_group_id AS group_id,
                ${EVENT_INDEX_COLUMNS.map((col) => `e.${col} AS ${col}`).join(", ")},
                ROW_NUMBER() OVER (
                  PARTITION BY ege.event_group_id
                  ORDER BY e.start_time DESC, e.created_at DESC, e.id ASC
                ) AS group_rank
         FROM event_group_events ege
         INNER JOIN events e ON e.id = ege.event_id
         WHERE ege.event_group_id IN (${placeholders})
           AND e.visibility_status = 'public'
           AND ${NON_POINT_EVENT_PERIOD_SQL}
       )
       SELECT group_id, ${EVENT_INDEX_COLUMNS.join(", ")}
       FROM ranked_group_events
       WHERE group_rank <= ?
       ORDER BY group_id ASC, start_time DESC, created_at DESC, id ASC
       LIMIT ?`,
    )
    .bind(
      ...groupIds,
      EVENT_GROUP_EVENT_MAX_PER_GROUP,
      EVENT_GROUP_EVENT_MAX_ROWS,
    )
    .all<Record<string, unknown>>();

  const junction = checkedEnrichmentRows(
    junctionRows,
    Math.min(groupIds.length * EVENT_GROUP_EVENT_MAX_PER_GROUP, EVENT_GROUP_EVENT_MAX_ROWS),
    "junction",
  );
  checkEnrichmentParentLimits(junction, groupIds, "group_id", EVENT_GROUP_EVENT_MAX_PER_GROUP, "junction");
  const enrichedRows = await attachPublicOperatorNames(db, junction);

  for (const row of enrichedRows) {
    const groupId = String(row.group_id ?? "").trim();
    const eventId = String(row.id ?? "").trim();
    if (!groupId || !eventId) continue;

    const current = eventsByGroup.get(groupId) ?? [];
    if (!current.some((e) => e.id === eventId)) {
      const { group_id: _, ...rest } = row;
      current.push(rest);
      eventsByGroup.set(groupId, current);
    }
  }

  return groupRows.map((group) => {
    const id = String(group.id ?? "");
    const events = eventsByGroup.get(id) ?? [];
    // Same shape as CURRENT rebuildEventGroupSections: the selected row as-is
    // (no string coercion), then the three derived fields.
    return {
      ...group,
      sort_order: normalizeNumber(group.sort_order) ?? 0,
      latest_event_start_time: latestEventStart(events),
      events,
    } as PublicEventGroupSection;
  });
}

/** COUNT(*) must return one nonnegative safe integer, even on injected adapters. */
function checkedEventsIndexCount(rows: unknown, errorMessage: string): number {
  const row = Array.isArray(rows) && rows.length === 1 && Object.hasOwn(rows, 0) ? rows[0] : undefined;
  if (!row || typeof row !== "object" || Array.isArray(row) || !Object.hasOwn(row, "total")) {
    throw new Error(errorMessage);
  }
  const total = (row as { total: unknown }).total;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) {
    throw new Error(errorMessage);
  }
  return total;
}

export async function buildEventsIndexData(
  db: D1Like,
  options?: { generatedAt?: number; rowLimit?: number },
): Promise<EventsIndexPayload> {
  const rowLimit = options?.rowLimit ?? EVENTS_INDEX_MAX_ROWS;
  // A negative SQLite LIMIT means "unlimited". Reject invalid overrides before
  // touching D1 so this build-time reader always stays within its fixed budget.
  if (!Number.isSafeInteger(rowLimit) || rowLimit < 1 || rowLimit > EVENTS_INDEX_MAX_ROWS) {
    throw new RangeError(`Invalid events index rowLimit: expected integer 1..${EVENTS_INDEX_MAX_ROWS}`);
  }

  const countResult = await db
    .prepare(
      `SELECT COUNT(*) AS total
       FROM events
       WHERE visibility_status = 'public'
         AND ${NON_POINT_EVENT_PERIOD_SQL}`,
    )
    .all<{ total: number }>();

  const totalCount = checkedEventsIndexCount(countResult?.results, "Events index invalid count receipt");
  if (totalCount > rowLimit) {
    throw new Error(
      `Events index row count exceeds limit: ${totalCount} > ${rowLimit}`,
    );
  }

  const [rowsResult, groupSections] = await Promise.all([
    db.prepare(EVENTS_INDEX_SQL).bind(rowLimit + 1, rowLimit).all<Record<string, unknown>>(),
    readEventGroupSections(db),
  ]);

  const rowsWithReceipt = rowsResult?.results;
  if (!Array.isArray(rowsWithReceipt)) {
    throw new Error("Events index changed while reading: invalid bounded row count receipt");
  }
  if (rowsWithReceipt.length > rowLimit) {
    throw new Error(`Events index row count exceeds limit: ${rowsWithReceipt.length} > ${rowLimit}`);
  }
  let boundedTotal = 0;
  if (rowsWithReceipt.length > 0) {
    const firstRow = rowsWithReceipt[0];
    const receipt = firstRow && typeof firstRow === "object" && !Array.isArray(firstRow) &&
      Object.hasOwn(firstRow, "__snapshot_total")
      ? (firstRow as Record<string, unknown>).__snapshot_total
      : undefined;
    if (typeof receipt !== "number" || !Number.isSafeInteger(receipt) || receipt < 0 ||
        receipt > rowLimit + 1) {
      throw new Error("Events index changed while reading: invalid bounded row count receipt");
    }
    // Require every row to be an own array slot; inherited indices must not
    // turn a sparse or malformed adapter receipt into a valid list.
    for (let index = 0; index < rowsWithReceipt.length; index += 1) {
      if (!Object.hasOwn(rowsWithReceipt, index)) {
        throw new Error("Events index changed while reading: invalid bounded row count receipt");
      }
      const row = rowsWithReceipt[index];
      if (!row || typeof row !== "object" || Array.isArray(row) ||
          !Object.hasOwn(row, "__snapshot_total") || row.__snapshot_total !== receipt) {
        throw new Error("Events index changed while reading: invalid bounded row count receipt");
      }
    }
    if (receipt > rowLimit) {
      throw new Error(`Events index row count exceeds limit: ${receipt} > ${rowLimit}`);
    }
    boundedTotal = receipt;
  }
  if (boundedTotal !== totalCount || boundedTotal !== rowsWithReceipt.length) {
    throw new Error("Events index changed while reading: count/list receipt mismatch");
  }
  const rawItems = rowsWithReceipt.map((row) => {
    const item = { ...row };
    delete item.__snapshot_total;
    return item;
  });
  const enrichedItems = (await attachPublicOperatorNames(
    db,
    rawItems,
  )) as PublicEventItem[];

  return {
    generated_at: options?.generatedAt ?? Math.floor(Date.now() / 1000),
    items: enrichedItems,
    group_sections: groupSections,
  };
}

/** Stable JSON for build artifacts: sort object keys recursively, never filter fields. */
export function deterministicStringify(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, nested: unknown) => {
      if (nested === null || typeof nested !== "object" || Array.isArray(nested)) {
        return nested;
      }
      // A replacer *array* would whitelist keys at every nesting level and discard
      // event details. A replacer function sorts each object without losing fields.
      return Object.fromEntries(
        Object.entries(nested).sort(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0,
        ),
      );
    },
    2,
  );
}

/**
 * Read-only D1Like over a local SQLite file (a `wrangler d1 export` snapshot or a
 * local D1 fixture). Build time only: nothing here runs in a Worker request.
 */
export async function openLocalSqliteD1(file: string): Promise<{ db: D1Like; close: () => void }> {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(file, { readOnly: true });
  const statement = (sql: string, args: unknown[] = []): D1PreparedStatementLike => ({
    bind: (...next: unknown[]) => statement(sql, next),
    async all<T>() {
      return { results: sqlite.prepare(sql).all(...(args as never[])) as T[] };
    },
  });
  return { db: { prepare: (sql) => statement(sql) }, close: () => sqlite.close() };
}

/**
 * Option A (approved 2026-10-18): read D1 over the Cloudflare REST API with a token that
 * has only the "D1 Read" permission on this account. Build time only. This reader
 * applies a conservative lexical defense-in-depth policy to the fixed SELECT/WITH
 * producer queries, including known extension-function side-effect calls. It is not a
 * general SQLite read-only proof; independently verify the D1 Read-only token scope.
 * At most MAX_D1_HTTP_STATEMENTS requests per run; the token is never logged or put
 * in an error message.
 */
export const MAX_D1_HTTP_STATEMENTS = 19;
// The batched snapshot producer uses up to 200 D1 reads per build. Keep this
// explicit override bounded so NaN/Infinity cannot silently disable the budget.
export const MAX_D1_HTTP_STATEMENTS_OVERRIDE = 200;
export const D1_HTTP_TIMEOUT_MS = 15_000;
// Cloudflare caps D1 query responses at 50 MB. The REST query endpoint is subject
// to this query-result limit (the documented REST exception is import/export).
// Count bytes from Fetch's decoded body stream; Content-Length may describe gzip bytes.
export const MAX_D1_HTTP_RESPONSE_BYTES = 50_000_000;
const D1_HTTP_DECODE_BLOCK_BYTES = 64 * 1024;
export const D1_HTTP_ENV = {
  accountId: "CLOUDFLARE_ACCOUNT_ID",
  databaseId: "FLAMENODE_D1_DATABASE_ID",
  token: "FLAMENODE_D1_READ_TOKEN",
} as const;

const READ_ONLY_SQL = /^\s*(SELECT|WITH)\b/i;
// A WITH prefix is not proof of a read: SQLite accepts WITH c AS (...) UPDATE/DELETE/INSERT.
// Block write/DDL/control tokens outside quoted values, identifiers and comments even if
// a broader-than-intended D1 API token were configured. Also reject known
// extension function entry points that can have side effects when enabled.
// This reader executes fixed SELECTs.
const FORBIDDEN_SQL_WORD = /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|PRAGMA|VACUUM|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|REINDEX|ANALYZE|LOAD_EXTENSION|WRITEFILE)\b/i;
// SQLite's optional eval() extension can execute DML inside an outer SELECT.
// Reject calls (including comment-separated/quoted spellings), but not harmless identifiers.
const FORBIDDEN_SQL_EXEC_CALL = /\beval\s*\(/i;

/** Return true when a quoted SQL identifier is immediately invoked as a function. */
function followedBySqlCall(source: string, from: number): boolean {
  let i = from;
  while (i < source.length) {
    if (/\s/.test(source[i]!)) { i++; continue; }
    if (source[i] === "-" && source[i + 1] === "-") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (source[i] === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return false;
      i = end + 2;
      continue;
    }
    return source[i] === "(";
  }
  return false;
}

/** Mask SQL strings, quoted identifiers and comments so literal "UPDATE" text stays readable. */
function executableSqlOnly(source: string): string | null {
  let code = "";
  for (let i = 0; i < source.length;) {
    const char = source[i]!;
    if (char === "-" && source[i + 1] === "-") {
      while (i < source.length && source[i] !== "\n") i++;
      code += " ";
      continue;
    }
    if (char === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 2;
      code += " ";
      continue;
    }
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const closing = char === "[" ? "]" : char;
      i += 1;
      const identifierStart = i;
      let closed = false;
      while (i < source.length) {
        if (source[i] === closing) {
          // SQL escapes quotes by doubling them (including backticks and brackets).
          if (source[i + 1] === closing) { i += 2; continue; }
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (!closed) return null;
      // SQLite permits quoted function names: "load_extension"('x'),
      // [writefile]('x', 'y') and backtick forms all invoke functions.
      // Preserve only a dangerous quoted identifier when it is called;
      // quoted column names and harmless string literals stay masked.
      const quotedName = source.slice(identifierStart, i - 1);
      const forbiddenCall = char !== "'" && /^(?:load_extension|writefile|eval)$/i.test(quotedName)
        && followedBySqlCall(source, i);
      code += forbiddenCall ? ` ${quotedName} ` : " ";
      continue;
    }
    code += char;
    i += 1;
  }
  return code;
}

const D1_ID = /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isReadOnlyStatement(sql: string): boolean {
  const executable = executableSqlOnly(sql)?.trim();
  if (!executable || !READ_ONLY_SQL.test(executable)) return false;
  // A single optional terminal semicolon is allowed; comments/literals were masked.
  const withoutFinalSemicolon = executable.endsWith(";") ? executable.slice(0, -1) : executable;
  return !withoutFinalSemicolon.includes(";")
    && !FORBIDDEN_SQL_WORD.test(withoutFinalSemicolon)
    && !FORBIDDEN_SQL_EXEC_CALL.test(withoutFinalSemicolon);
}

// SEC-558: independent, frozen SQL admission for the standalone events-index REST CLI.
// Do not learn query shapes from runtime requests or normalize their text. The
// batched snapshot producer has a separate policy; the generic reader stays usable.
type EventsIndexReadKind = "staff" | "group" | "junction" | "count" | "index";
const fixedEventsIndexReads = new Map<string, { arity: number; kind: EventsIndexReadKind }>();
const registerEventsIndexRead = (sql: string, arity: number, kind: EventsIndexReadKind): void => {
  if (fixedEventsIndexReads.has(sql)) throw new Error("duplicate fixed events-index SQL");
  fixedEventsIndexReads.set(sql, { arity, kind });
};
const fixedStaffSql = `WITH ranked_public_staff AS (
           SELECT event_id, display_name,
                  ROW_NUMBER() OVER (
                    PARTITION BY event_id
                    ORDER BY created_at ASC, id ASC
                  ) AS staff_rank
           FROM event_staff
           WHERE is_public = 1
             AND event_id IN (__BIND_IDS__)
         )
         SELECT event_id, display_name
         FROM ranked_public_staff
         WHERE staff_rank <= ?
         ORDER BY event_id ASC, staff_rank ASC`;
const fixedJunctionSql = `WITH ranked_group_events AS (
         SELECT ege.event_group_id AS group_id,
                e.id AS id, e.title AS title, e.explanation AS explanation, e.icon_url AS icon_url, e.img_url AS img_url, e.accent_color AS accent_color, e.event_type AS event_type, e.slot_type AS slot_type, e.slot_visibility_mode AS slot_visibility_mode, e.max_slots_per_video AS max_slots_per_video, e.start_time AS start_time, e.end_time AS end_time, e.entry_start_time AS entry_start_time, e.entry_end_time AS entry_end_time, e.visibility_status AS visibility_status, e.created_at AS created_at,
                ROW_NUMBER() OVER (
                  PARTITION BY ege.event_group_id
                  ORDER BY e.start_time DESC, e.created_at DESC, e.id ASC
                ) AS group_rank
         FROM event_group_events ege
         INNER JOIN events e ON e.id = ege.event_id
         WHERE ege.event_group_id IN (__BIND_IDS__)
           AND e.visibility_status = 'public'
           AND (
  (start_time IS NULL AND end_time IS NULL)
  OR (start_time IS NOT NULL AND end_time IS NOT NULL)
)
       )
       SELECT group_id, id, title, explanation, icon_url, img_url, accent_color, event_type, slot_type, slot_visibility_mode, max_slots_per_video, start_time, end_time, entry_start_time, entry_end_time, visibility_status, created_at
       FROM ranked_group_events
       WHERE group_rank <= ?
       ORDER BY group_id ASC, start_time DESC, created_at DESC, id ASC
       LIMIT ?`;
for (let n = 1; n <= 90; n++) {
  registerEventsIndexRead(fixedStaffSql.replace("__BIND_IDS__", Array(n).fill("?").join(",")), n + 1, "staff");
}
for (let n = 1; n <= 50; n++) {
  registerEventsIndexRead(fixedJunctionSql.replace("__BIND_IDS__", Array(n).fill("?").join(",")), n + 2, "junction");
}
registerEventsIndexRead(`SELECT id, slug, name, description, group_type, icon_url, accent_color, sort_order
       FROM event_groups
       WHERE visibility_status = 'public'
       ORDER BY sort_order ASC, name ASC
       LIMIT ?`, 1, "group");
registerEventsIndexRead(`SELECT COUNT(*) AS total
       FROM events
       WHERE visibility_status = 'public'
         AND (
  (start_time IS NULL AND end_time IS NULL)
  OR (start_time IS NOT NULL AND end_time IS NOT NULL)
)`, 0, "count");
// Keep the admission text independent from the producer template above.
// Producer SQL changes must fail closed until this literal is reviewed separately.
registerEventsIndexRead(`SELECT id, title, explanation, icon_url, img_url, accent_color, event_type, slot_type, slot_visibility_mode, max_slots_per_video, start_time, end_time, entry_start_time, entry_end_time, visibility_status, created_at,
         (SELECT COUNT(*) FROM (
           SELECT 1 FROM events
           WHERE visibility_status = 'public'
             AND (
  (start_time IS NULL AND end_time IS NULL)
  OR (start_time IS NOT NULL AND end_time IS NOT NULL)
)
           LIMIT ?
         )) AS __snapshot_total
         FROM events
         WHERE visibility_status = 'public'
           AND (
  (start_time IS NULL AND end_time IS NULL)
  OR (start_time IS NOT NULL AND end_time IS NOT NULL)
)
         -- Match CURRENT workers/json-generator/rebuild.ts::rebuildEventsIndex.
         -- Do not impose additional tie-breakers here: they change legacy ordering.
         ORDER BY start_time DESC
         LIMIT ?`, 2, "index");

function isFixedEventsIndexRead(sql: string, params: readonly unknown[]): boolean {
  const rule = fixedEventsIndexReads.get(sql);
  if (!rule || !Array.isArray(params) || params.length !== rule.arity || params.length > 100) return false;
  for (let i = 0; i < params.length; i++) if (!Object.hasOwn(params, i)) return false;
  // IDs are legacy database values bound as data, not route IDs or identifiers.
  const validId = (value: unknown): boolean => typeof value === "string" && value.length > 0 && value.trim() === value;
  switch (rule.kind) {
    case "count": return true;
    case "group": return params[0] === 50;
    case "index": return typeof params[0] === "number" && Number.isSafeInteger(params[0]) &&
      typeof params[1] === "number" && Number.isSafeInteger(params[1]) &&
      params[1] >= 1 && params[1] <= 200 && params[0] === params[1] + 1;
    case "staff": return params.slice(0, -1).every(validId) && params.at(-1) === 20;
    case "junction": return params.slice(0, -2).every(validId) && params.at(-2) === 20 && params.at(-1) === 1000;
  }
}

/**
 * Match Response.json() decoding while bounding the decoded response body before
 * parsing. Returning null preserves the reader's existing sanitized failure path.
 */
export async function readD1HttpJsonResponse(
  response: Response,
  maxBytes = MAX_D1_HTTP_RESPONSE_BYTES,
  onBytesRead?: (bytes: number) => void,
): Promise<unknown | null> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > MAX_D1_HTTP_RESPONSE_BYTES) {
    throw new RangeError(
      "D1 API response byte budget must be an integer from 0 to " + MAX_D1_HTTP_RESPONSE_BYTES,
    );
  }
  let bytes = 0;
  const notifyBytesRead = (): void => {
    // Measurement callbacks must never change the read result or error path.
    try { onBytesRead?.(bytes); } catch { /* Ignore diagnostic callback failures. */ }
  };
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    if (!response.body) {
      notifyBytesRead();
      return null;
    }
    reader = response.body.getReader();
  } catch {
    notifyBytesRead();
    return null;
  }
  const decoder = new TextDecoder("utf-8");
  // Count and copy the actual view, not shadowable byteLength/subarray
  // properties of a transport adapter. Preserve Buffer and offset views.
  const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
  const tag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
  const byteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
  const byteOffset = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")!.get!;
  const buffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")!.get!;
  const chunks: string[] = [];
  // Transport segmentation is not a resource bound: tiny and empty chunks
  // could otherwise grow the decoded-string array independently of byte count.
  // Decode fixed-size blocks; at 50 MB there are at most 763 array entries.
  const decodeBlock = new Uint8Array(Math.min(maxBytes, D1_HTTP_DECODE_BLOCK_BYTES));
  let used = 0;
  let complete = false;
  try {
    for (;;) {
      const receipt = await reader.read();
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
          typeof receipt.done !== "boolean" || (receipt.done && receipt.value !== undefined)) return null;
      const { done, value } = receipt;
      if (done) {
        complete = true;
        break;
      }
      if (tag.call(value) !== "Uint8Array") return null;
      const size = byteLength.call(value) as number;
      bytes += size;
      if (bytes > maxBytes) return null;
      const storage = buffer.call(value) as ArrayBufferLike;
      const start = byteOffset.call(value) as number;
      // Construct a plain view so instance methods/species cannot substitute
      // other bytes. Construction also rejects detached backing storage.
      const chunk = new Uint8Array(storage, start, size);
      for (let offset = 0; offset < size;) {
        const take = Math.min(decodeBlock.length - used, size - offset);
        decodeBlock.set(chunk.subarray(offset, offset + take), used);
        used += take;
        offset += take;
        if (used === decodeBlock.length) {
          chunks.push(decoder.decode(decodeBlock, { stream: true }));
          used = 0;
        }
      }
    }
    // One decoder preserves split UTF-8/BOM and replacement semantics across
    // blocks; final decode also flushes an incomplete trailing scalar.
    chunks.push(decoder.decode(decodeBlock.subarray(0, used)));
    try {
      return JSON.parse(chunks.join(""));
    } catch {
      return null;
    }
  } catch {
    return null;
  } finally {
    notifyBytesRead();
    if (!complete) {
      // Request cancellation without waiting for a potentially stalled underlying source.
      // The Fetch abort signal still bounds network reads.
      try { void reader.cancel().catch(() => {}); } catch { /* Preserve the sanitized read failure. */ }
    }
    try { reader.releaseLock(); } catch { /* The response body may already be errored. */ }
  }
}

export interface D1ReadReceipt {
  /** Fixed build-only label; never contains SQL, bind values, credentials or row data. */
  scope: string;
  statements: number;
  /** Decoded response-body bytes consumed by Fetch; excludes HTTP headers. */
  responseBytes: number;
  /** Largest single decoded response body consumed by a request in this scope. */
  maxResponseBytes: number;
  /** Sum of D1 REST meta.rows_read; null if any response omitted or malformed the metric. */
  rowsRead: number | null;
  /** Sum of D1 REST meta.rows_written; null if any response omitted or malformed the metric. */
  rowsWritten: number | null;
}

function safeD1RowCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function addD1RowCount(current: number | null, value: number | null): number | null {
  if (current === null || value === null) return null;
  const total = current + value;
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

export function openD1HttpReader(options: {
  accountId: string;
  databaseId: string;
  token: string;
  fetchFn?: typeof fetch;
  maxStatements?: number;
  fixedEventsIndex?: boolean;
}): {
  db: D1Like;
  statements: () => number;
  responseBytes: () => number;
  setScope: (scope: string) => void;
  readReceipts: () => D1ReadReceipt[];
} {
  const { accountId, databaseId, token, fixedEventsIndex = false } = options;
  if (!/^[0-9a-f]{32}$/i.test(accountId) || !D1_ID.test(databaseId) || !token) {
    throw new Error(
      `D1 API mode needs ${D1_HTTP_ENV.accountId}, ${D1_HTTP_ENV.databaseId} and ${D1_HTTP_ENV.token}`,
    );
  }
  const fetchFn = options.fetchFn ?? fetch;
  const max = options.maxStatements ?? MAX_D1_HTTP_STATEMENTS;
  const ceiling = fixedEventsIndex ? MAX_D1_HTTP_STATEMENTS : MAX_D1_HTTP_STATEMENTS_OVERRIDE;
  if (!Number.isSafeInteger(max) || max < 1 || max > ceiling) {
    throw new RangeError(`D1 API statement budget must be an integer from 1 to ${ceiling}`);
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  let count = 0;
  let totalResponseBytes = 0;
  let currentScope = "unscoped";
  const scopedReceipts = new Map<string, D1ReadReceipt>();
  const pendingByScope = new Map<string, number>();
  const setScope = (scope: string): void => {
    if (typeof scope !== "string" || !/^[A-Za-z0-9:_-]{1,96}$/.test(scope)) {
      throw new RangeError("D1 read scope must be a short alphanumeric label");
    }
    currentScope = scope;
  };
  const readReceipts = (): D1ReadReceipt[] => [...scopedReceipts.values()]
    .map((receipt) => (pendingByScope.has(receipt.scope)
      ? { ...receipt, rowsRead: null, rowsWritten: null }
      : { ...receipt }));
  const statement = (sql: string, params: unknown[] = []): D1PreparedStatementLike => ({
    bind: (...next: unknown[]) => statement(sql, next),
    async all<T>() {
      if (!isReadOnlyStatement(sql)) throw new Error("D1 API mode refuses a non-read statement");
      if (fixedEventsIndex && !isFixedEventsIndexRead(sql, params)) {
        throw new Error("D1 API mode refuses SQL or binds outside the fixed events-index policy");
      }
      if (count >= max) throw new Error(`D1 API mode exceeded ${max} statements`);
      count += 1;
      const scope = currentScope;
      const receipt = scopedReceipts.get(scope) ?? {
        scope, statements: 0, responseBytes: 0, maxResponseBytes: 0, rowsRead: 0, rowsWritten: 0,
      };
      receipt.statements += 1;
      scopedReceipts.set(scope, receipt);
      pendingByScope.set(scope, (pendingByScope.get(scope) ?? 0) + 1);
      try {
        let response: Response;
        try {
          response = await fetchFn(url, {
            method: "POST",
            redirect: "error",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ sql, params }),
            signal: AbortSignal.timeout(D1_HTTP_TIMEOUT_MS),
          });
        } catch {
          throw new Error("D1 API request failed (network or timeout)");
        }
        // A well-formed success envelope is not proof of a complete direct read.
        // Reject unexpected 2xx, partial receipts and adapter-followed redirects
        // before consuming the body; retain ordinary non-2xx error-code handling.
        if (response.redirected || (response.ok && (response.status !== 200 || response.headers.has("content-range")))) {
          try { void response.body?.cancel().catch(() => {}); } catch { /* Preserve the controlled rejection. */ }
          throw new Error(`D1 API query failed (status=${response.status}, incomplete or redirected response)`);
        }
        const body = await readD1HttpJsonResponse(response, MAX_D1_HTTP_RESPONSE_BYTES, (bytes) => {
          totalResponseBytes += bytes;
          receipt.responseBytes += bytes;
          receipt.maxResponseBytes = Math.max(receipt.maxResponseBytes, bytes);
        }) as {
          success?: boolean;
          result?: { success?: boolean; results?: T[]; meta?: { rows_read?: unknown; rows_written?: unknown } }[];
          errors?: { code?: number; message?: string }[];
        } | null;
        // This client sends one SQL statement per request. Never interpret a
        // malformed envelope or a multi-statement receipt as a successful read.
        const first = Array.isArray(body?.result) && body.result.length === 1 ? body.result[0] : undefined;
        // Success may omit the errors field or supply an empty array, but must
        // not contradict itself with a nonempty or malformed error collection.
        const noErrors = body?.errors === undefined || (Array.isArray(body.errors) && body.errors.length === 0);
        if (!response.ok || body?.success !== true || !noErrors || first?.success !== true || !Array.isArray(first.results)) {
          // Cloudflare errors are untrusted JSON. A malformed error collection
          // must still report a controlled D1 API failure, not throw TypeError.
          // Limit work on untrusted error arrays, not just the final message:
          // a malformed upstream response may contain thousands of entries.
          const codes = (Array.isArray(body?.errors) ? body.errors : [])
            .slice(0, 64)
            .flatMap((error) => error && typeof error === "object" &&
              typeof error.code === "number" && Number.isSafeInteger(error.code) ? [error.code] : [])
            .slice(0, 8)
            .join(",");
          throw new Error(`D1 API query failed (status=${response.status}${codes ? `, codes=${codes}` : ""})`);
        }
        // D1 returns per-query row accounting in meta. Missing or malformed metrics
        // remain null in the receipt (never zero); a read-only build reporting writes
        // is rejected rather than accepted as a harmless observation.
        const rowsRead = safeD1RowCount(first.meta?.rows_read);
        const rowsWritten = safeD1RowCount(first.meta?.rows_written);
        if (rowsWritten !== null && rowsWritten > 0) {
          throw new Error("D1 API read-only query reported rows_written");
        }
        receipt.rowsRead = addD1RowCount(receipt.rowsRead, rowsRead);
        receipt.rowsWritten = addD1RowCount(receipt.rowsWritten, rowsWritten);

        // Preserve the fixed CLI's transport-level COUNT rejection and use the
        // same admission rule as the builder's generic adapter boundary.
        if (fixedEventsIndex && fixedEventsIndexReads.get(sql)?.kind === "count") {
          checkedEventsIndexCount(first.results, "D1 API invalid events-index count receipt");
        }
        // Bound response cardinality as well as request count. The SQL templates
        // already impose these per-family limits; reject an inconsistent REST
        // receipt before the CLI can serialize an oversized snapshot.
        if (fixedEventsIndex) {
          const kind = fixedEventsIndexReads.get(sql)?.kind;
          const maxRows = kind === "staff" ? (params.length - 1) * 20
            : kind === "junction" ? Math.min((params.length - 2) * 20, 1000)
            : kind === "group" ? 50
            : kind === "count" ? 1
            : kind === "index" ? params.at(-1) as number
            : 0;
          if (first.results.length > maxRows) {
            throw new Error("D1 API events-index row receipt exceeds limit");
          }
        }
        return { results: first.results };
      } catch (error) {
        // A failed admitted query may have consumed provider rows without a
        // usable receipt. Keep the whole scope unknown even after later successes.
        receipt.rowsRead = null;
        receipt.rowsWritten = null;
        throw error;
      } finally {
        const pending = (pendingByScope.get(scope) ?? 1) - 1;
        if (pending === 0) pendingByScope.delete(scope);
        else pendingByScope.set(scope, pending);
      }
    },
  });
  return {
    db: { prepare: (sql) => statement(sql) },
    statements: () => count,
    responseBytes: () => totalResponseBytes,
    setScope,
    readReceipts,
  };
}

export const READ_PUBLIC_DATA_USAGE =
  "usage: node --experimental-strip-types apps/site/scripts/readPublicData.ts " +
  "(--sqlite <snapshot.sqlite> | --d1-api) --out <events-index.json> [--generated-at <unix seconds>]; " +
  `--d1-api reads ${D1_HTTP_ENV.accountId}, ${D1_HTTP_ENV.databaseId}, ${D1_HTTP_ENV.token} from the environment`;

type CliArgs = { sqlite?: string; d1Api: boolean; out: string; generatedAt?: number };

function parseCliArgs(argv: readonly string[]): CliArgs {
  const values = new Map<string, string>();
  let d1Api = false;
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (flag === "--d1-api" && !d1Api) {
      d1Api = true;
      i -= 1;
      continue;
    }
    const value = argv[i + 1];
    if (!["--sqlite", "--out", "--generated-at"].includes(flag) || value === undefined || values.has(flag)) {
      throw new Error(READ_PUBLIC_DATA_USAGE);
    }
    values.set(flag, value);
  }
  const sqlite = values.get("--sqlite");
  const out = values.get("--out");
  // Exactly one source.
  if (!out || Boolean(sqlite) === d1Api) throw new Error(READ_PUBLIC_DATA_USAGE);
  const rawGeneratedAt = values.get("--generated-at");
  if (rawGeneratedAt === undefined) return { sqlite, d1Api, out };
  const generatedAt = Number(rawGeneratedAt);
  if (!Number.isSafeInteger(generatedAt) || generatedAt < 0) throw new Error(READ_PUBLIC_DATA_USAGE);
  return { sqlite, d1Api, out, generatedAt };
}

async function openCliSource(
  args: CliArgs,
  env: Record<string, string | undefined>,
  fetchFn?: typeof fetch,
): Promise<{ db: D1Like; close: () => void }> {
  if (args.d1Api) {
    const { db } = openD1HttpReader({
      accountId: env[D1_HTTP_ENV.accountId]?.trim() ?? "",
      databaseId: env[D1_HTTP_ENV.databaseId]?.trim() ?? "",
      token: env[D1_HTTP_ENV.token]?.trim() ?? "",
      fetchFn,
      fixedEventsIndex: true,
    });
    return { db, close: () => undefined };
  }
  const file = args.sqlite as string;
  if (!fs.existsSync(file)) throw new Error(`SQLite snapshot not found: ${file}`);
  return openLocalSqliteD1(file);
}

/**
 * CLI: local SQLite snapshot (option B/C) or the D1 REST API with a read-only token
 * (option A) -> `events/index.json` (deterministic bytes for a fixed --generated-at).
 */
export async function runReadPublicDataCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  fetchFn?: typeof fetch,
): Promise<void> {
  const args = parseCliArgs(argv);
  const { db, close } = await openCliSource(args, env, fetchFn);
  try {
    const payload = await buildEventsIndexData(db, { generatedAt: args.generatedAt });
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, `${deterministicStringify(payload)}\n`);
  } finally {
    close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runReadPublicDataCli(process.argv.slice(2)).catch((error: unknown) => {
    console.error(`[readPublicData] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
