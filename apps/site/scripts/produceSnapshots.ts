/**
 * Build-time snapshot producers (MIG-0509 pre-work / D-09). Writes every snapshot kind the Astro pages read
 * (about-stats, list/first-page, recommend, trending, top, users-index, user-profile and its paged siblings)
 * as the envelope the Phase 4 loaders verify: schemaVersion 1, generation, key, visibility "public",
 * sha256 of JSON.stringify(payload), plus the manifest (allowedKeys / blockedKeys).
 *
 * The payloads are produced by CURRENT's own R2 generators (`workers/json-generator/rebuild.ts`, `rebuildTarget`)
 * run against a database handle and an in-memory bucket, so the data rules, public-only SQL, visibility fences,
 * forbidden-key sanitizing and LIMITs are CURRENT's, not a copy. The bucket is captured, never uploaded.
 *
 * Safety: CURRENT's generators also write tracking rows (static_artifacts, static_rebuild_queue). The CLI
 * therefore routes those writes to a migrated in-memory scratch database. --d1-api uses the bounded
 * read-only REST reader with batched/set-based SQL (max 200 SELECT statements); it never sends writes to D1.
 * Local --sqlite and --sql-dump fixtures remain supported, with explicit --batched parity mode.
 *
 * CLI: node --experimental-strip-types apps/site/scripts/produceSnapshots.ts
 *        (--sqlite FILE | --sql-dump FILE | --d1-api) --out DIR --generation ID [--trending-file FILE] [--now SEC]
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rebuildTarget } from "../../../workers/json-generator/rebuild.ts";
import { readUserObjects } from "./batchedUserReader.ts";
import {
  ABOUT_STATS_KEY,
  LIST_FIRST_PAGE_KEY,
  SITEMAP_VIDEOS_KEY,
  RECOMMEND_KEY,
  TOP_KEY,
  TRENDING_KEY,
  USERS_INDEX_KEY,
  PUBLIC_X_ICON_MAP_KEY,
  EVENT_INDEX_KEY,
  eventDetailKey,
  eventReleaseKey,
  userProfileSnapshotKey,
  type SnapshotManifest,
} from "../src/lib/publicDataLoader.ts";
import { eventReleaseObjectKey } from "../../../src/lib/publicData/staticEventDetailCore.ts";
import { mirrorTables, type MirrorTableReport } from "./mirrorTables.ts";
import { isFixedSnapshotRead } from "./snapshotReadPolicy.ts";
import { D1_HTTP_ENV, MAX_D1_HTTP_STATEMENTS_OVERRIDE, isReadOnlyStatement, openD1HttpReader, type D1ReadReceipt } from "./readPublicData.ts";
import { DEFAULT_R2_BUILD_BUCKET, readR2Json } from "./readR2Object.ts";

// Keep legacy route-safe IDs (including a leading '_' or '-') while
// rejecting path separators; CURRENT eventForm permits either prefix.
export const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const ID_LIST_LIMIT = 5000;
/** A SELECT id inventory must be dense and contain exactly its projected TEXT identity.
 * Never fabricate an ID from an absent field, NULL, number, or BLOB receipt.
 * The existing route-safe filtering policy is a separate decision, applied by callers.
 */
function verifiedInventoryIds(rows: unknown, inventory: string, limit: number): string[] {
  if (!Array.isArray(rows)) throw new Error(`snapshot producer: invalid ${inventory} inventory receipt`);
  if (rows.length > limit) throw new Error(`snapshot producer: ${inventory} inventory exceeds ${limit} rows`);
  const ids: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        Object.keys(row).length !== 1 || !Object.hasOwn(row, "id") || typeof row.id !== "string") {
      throw new Error(`snapshot producer: invalid ${inventory} ID receipt`);
    }
    ids.push(row.id);
  }
  return ids;
}

/** Fail closed before indexing/generating if source public rows exceed cap or have unsafe IDs. */
export function verifiedPublicEventIds(rows: readonly Record<string, unknown>[]): string[] {
  return verifiedInventoryIds(rows, "public event", ID_LIST_LIMIT).map((id) => {
    if (!EVENT_ID_PATTERN.test(id)) throw new Error("snapshot producer: invalid public event ID");
    return id;
  });
}
/** `snapshot/video-detail/ID.json` (MIG-0507): CURRENT `videos/ID.json`. */
const videoDetailKey = (id: string): string => `snapshot/video-detail/${id}.json`;
import { normalizeTopStatsSection, TOP_STATS_OBJECT_KEY } from "../../../src/lib/publicData/staticTopSectionsCore.ts";
import { normalizeStaticUsersIndex } from "../../../src/lib/publicData/staticUsersIndexCore.ts";
import { PUBLIC_X_ICON_MAP_OBJECT_KEY } from "../../../src/lib/publicData/publicIconProjection.ts";
import { projectPublicXIconMap } from "../src/lib/publicIconMap.ts";
import { normalizeStaticRecentVideoPage } from "../../../src/lib/publicData/staticRecentVideoCore.ts";
import { normalizeStaticVideoDetail } from "../../../src/lib/publicData/staticVideoDetailCore.ts";
import { normalizeXId } from "../../../src/lib/utils/xid.ts";
import { PUBLIC_LISTABLE_X_APPROVAL_SQL_IN } from "../../../src/lib/utils/publicXUser.ts";

/** A recent-list alias is indexable only when it is the canonical URL of a public, built detail. */
export function sitemapVideoMatchesDetail(
  row: { id: string; youtube_video_id: string | null },
  rawDetail: unknown,
): boolean {
  if (!rawDetail || typeof rawDetail !== "object") return false;
  const detail = normalizeStaticVideoDetail(rawDetail as Parameters<typeof normalizeStaticVideoDetail>[0]);
  if (!detail || detail.video.visibility_status !== "public" || detail.video.id !== row.id) return false;
  return (detail.video.youtube_video_id?.trim() || detail.video.id) === (row.youtube_video_id ?? row.id);
}

/** CURRENT `/list` page size: the first page is the only list content rendered at build time. */
export const LIST_FIRST_PAGE_SIZE = 24;
/** The loader refuses larger objects (MAX_OBJECT_BYTES); fail here with a clear reason instead. */
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const BLOCKED_USER_LIMIT = 5000;
const X_ID_PATTERN = /^[a-z0-9_]{1,20}$/;

export interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): unknown;
  };
}

export interface ProduceInput {
  /**
   * oracle (default): a scratch database, CURRENT's generators write tracking rows into it and run per creator.
   * batched: a READ-ONLY reader (MIG-0409 REST reader or a test wrapper); only SELECTs reach it, tracking
   * statements go to `scratch`, and creators are read with set-based queries (lead decision C').
   */
  db: D1Like;
  mode?: "oracle" | "batched";
  /** batched only: a schema-only database for CURRENT's tracking writes; default is a fresh migrated in-memory one. */
  scratch?: D1Like;
  creatorsPerQuery?: number;
  /** batched only: rows per keyset page when mirroring the event/video tables. */
  mirrorPageSize?: number;
  /** batched only: hard cap on statements sent to `db` (the REST reader's request budget). */
  maxRemoteStatements?: number;
  generation: string;
  /** Unix seconds recorded as `generated_at` where the generators read the clock. */
  nowSec?: number;
  /** Parsed `analytics/trending.json` (GA4 sync output; not derivable from D1). Absent = trending is not produced. */
  trending?: unknown;
  /** Optional build-only D1 reader scope/receipt hooks; never used by Worker request code. */
  setD1ReadScope?: (scope: string) => void;
  getD1ReadReceipts?: () => D1ReadReceipt[];
  getD1ResponseBytes?: () => number;
}

export interface ProducedSnapshot {
  key: string;
  json: string;
  sha256: string;
}

/** A manifest and output directory can represent only one payload per build-local snapshot key. */
export function assertUniqueSnapshotKeys(snapshots: readonly Pick<ProducedSnapshot, "key">[]): void {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const snapshot of snapshots) {
    if (seen.has(snapshot.key)) duplicates.add(snapshot.key);
    else seen.add(snapshot.key);
  }
  if (duplicates.size > 0) {
    throw new Error(`snapshot producer: duplicate snapshot keys (${duplicates.size}); refusing manifest`);
  }
}

function isWindowsReservedDeviceBasename(segment: string): boolean {
  // Win32 reserves the device stem even when the filename has one or more extensions.
  const basename = segment.split(".", 1)[0]!.toUpperCase();
  return /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$/.test(basename);
}

export function assertSnapshotWritePaths(
  snapshots: readonly Pick<ProducedSnapshot, "key">[],
  platform: string = process.platform,
): void {
  // Only canonical build-local snapshot paths, never raw R2 keys or aliases.
  // All current producer keys have one kind directory and a JSON filename.
  const windowsPrefixes = new Map<string, string>();
  for (const { key } of snapshots) {
    if (typeof key !== "string" || !key.endsWith(".json") ||
        !/^snapshot\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.json$/.test(key)) {
      throw new Error("snapshot writer: invalid build-local snapshot key");
    }
    const parts = key.split("/");
    // Check every component: reserved device names are invalid as both
    // directories and filenames on Windows, including dotted profile-page IDs.
    if (platform === "win32" && parts.some(isWindowsReservedDeviceBasename)) {
      throw new Error("snapshot writer: reserved Windows device basename");
    }
    if (platform === "win32") {
      // A case-insensitive filesystem aliases both complete paths and parent
      // directories. Reject either form before any directory or payload write.
      let prefix = "";
      for (const part of parts) {
        prefix = prefix ? prefix + "/" + part : part;
        const folded = prefix.toLowerCase(); // canonical key grammar is ASCII-only
        const prior = windowsPrefixes.get(folded);
        if (prior !== undefined && prior !== prefix) {
          throw new Error("snapshot writer: case-insensitive path collision");
        }
        windowsPrefixes.set(folded, prefix);
      }
    }
  }
}

/**
 * Probe an actual parent directory, not process.platform or the filesystem
 * containing the output root. Per-directory case semantics can differ.
 * Only called after the complete lexical and existing-target preflight.
 * The temporary entry is private/unique and removed before any payload write.
 */
function probeSnapshotDirectoryCase(directory: string): boolean {
  fs.mkdirSync(directory, { recursive: true });
  const probe = fs.mkdtempSync(path.join(directory, ".snapshot-case-probe-a-"));
  try {
    const alternate = path.join(directory, path.basename(probe).replace(
      ".snapshot-case-probe-a-", ".snapshot-case-probe-A-"));
    try {
      fs.lstatSync(alternate);
      return false;
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return true;
      }
      throw error;
    }
  } finally {
    fs.rmdirSync(probe);
  }
}

/**
 * Check only parents with case-distinct ASCII sibling names. All keys
 * have already passed assertSnapshotWritePaths. Check ancestors first:
 * never probe through a directory pair that might itself alias.
 * Ordinary noncolliding builds do not perform any filesystem probes.
 */
export function assertSnapshotFilesystemCase(
  outDir: string,
  snapshots: readonly Pick<ProducedSnapshot, "key">[],
  caseSensitive: (directory: string) => boolean,
): void {
  const entries = new Map<string, string>();
  const parents = new Set<string>();
  for (const { key } of snapshots) {
    let parent = "";
    for (const part of key.split("/")) {
      const folded = parent + "/" + part.toLowerCase();
      const prior = entries.get(folded);
      if (prior !== undefined && prior !== part) parents.add(parent);
      entries.set(folded, part);
      parent = parent ? parent + "/" + part : part;
    }
  }
  for (const parent of [...parents].sort((a, b) => a.length - b.length)) {
    if (!caseSensitive(path.resolve(outDir, parent))) {
      throw new Error("snapshot writer: case-insensitive path collision");
    }
  }
}

/**
 * Preflight every destination before the writer creates directories or touches
 * any payload. lstat (not stat) is intentional: an existing symlink must not
 * be followed for either a directory component or a final file. Hard-linked
 * output files are also rejected so truncating a build target cannot mutate
 * an unrelated path that shares its inode.
 *
 * The normal build wrapper owns a fresh private staging directory. This guard
 * additionally protects the exported writer and direct --out callers that
 * reuse an existing destination. The caller must provide an already-resolved,
 * trusted output root and own/trust every existing ancestor above outDir;
 * this preflight starts at outDir and does not inspect those ancestors. Direct
 * --out must not be nested beneath an untrusted symlinked ancestor. A hostile
 * process racing filesystem mutations between preflight and write remains
 * outside this helper's contract; callers should use private staging dirs.
 */
function assertSafeSnapshotWriteTargets(
  outDir: string,
  snapshots: readonly Pick<ProducedSnapshot, "key">[],
): void {
  const root = path.resolve(outDir);
  const lstatIfPresent = (target: string): ReturnType<typeof fs.lstatSync> | null => {
    try {
      return fs.lstatSync(target);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  };

  const rootStat = lstatIfPresent(root);
  if (rootStat && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
    throw new Error("snapshot writer: unsafe output target");
  }

  const targets = [
    ...snapshots.map(({ key }) => key),
    "manifest.json",
    "rules-current.json",
  ];
  for (const relative of targets) {
    const parts = relative.split("/");
    let current = root;
    for (const part of parts.slice(0, -1)) {
      current = path.join(current, part);
      const stat = lstatIfPresent(current);
      if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
        throw new Error("snapshot writer: unsafe output target");
      }
    }

    const target = path.join(root, ...parts);
    const stat = lstatIfPresent(target);
    if (stat && (stat.isSymbolicLink() || !stat.isFile() || stat.nlink > 1)) {
      throw new Error("snapshot writer: unsafe output target");
    }
  }
}

export interface SnapshotInventoryReport {
  /** Route-safe, admitted public source IDs after bounded inventory validation. */
  publicEvents: number;
  publicVideos: number;
  indexedCreators: number;
  builtCreators: number;
  skippedCreators: number;
  blockedCreators: number;
  hiddenEvents: number;
  hiddenVideos: number;
  blockedKeys: number;
  mirroredRows: number;
}

export interface ProduceReport {
  generation: string;
  keys: number;
  bytes: number;
  d1Statements: number;
  /** Decoded D1 REST response-body bytes consumed; null for local SQLite inputs. */
  d1ResponseBytes: number | null;
  /** Scoped D1 REST request/byte receipts; labels only, no SQL, binds or row data. */
  d1ReadReceipts: D1ReadReceipt[];
  /** Per-table/page mirror receipts, including the terminal empty page. */
  mirrorTables: Record<string, MirrorTableReport>;
  /** Exact bounded inventory counts used to assemble the public/blocked manifest. */
  inventory: SnapshotInventoryReport;
  creators: number;
  /** batched: rows copied by the event/video table mirror. */
  mirroredRows: number;
  skippedCreators: string[];
  blockedKeys: number;
  trending: "produced" | "missing";
  rules: boolean;
  elapsedMs: number;
}

export interface ProduceResult {
  snapshots: ProducedSnapshot[];
  manifest: SnapshotManifest;
  /** Bounded inventory from the public-event source query, independent of index filtering and successful snapshots. */
  publicEventIds: string[];
  /** CURRENT `rules/current.json` as is (`FLAMENODE_RULES_SNAPSHOT_FILE` reads it), null when D1 has no rules. */
  rules: unknown | null;
  report: ProduceReport;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** One verified envelope, byte-compatible with what `readVerifiedPayload` checks. */
export function wrapSnapshot(key: string, generation: string, payload: unknown): ProducedSnapshot {
  const json = JSON.stringify({
    schemaVersion: 1,
    generation,
    key,
    visibility: "public",
    sha256: sha256(JSON.stringify(payload)),
    payload,
  });
  if (Buffer.byteLength(json) > MAX_SNAPSHOT_BYTES) {
    throw new Error(`Snapshot ${key} is ${Buffer.byteLength(json)} bytes, over the ${MAX_SNAPSHOT_BYTES} byte loader limit`);
  }
  return { key, json, sha256: sha256(JSON.stringify(payload)) };
}

function countingDb(db: D1Like, counter: { n: number }): D1Like {
  return {
    prepare(sql: string) {
      counter.n += 1;
      return db.prepare(sql);
    },
  };
}

/** Fixed part of a batched run is about 45 statements; creators add about 3 per `creatorsPerQuery` plus profile chunks. */
export const DEFAULT_MAX_REMOTE_STATEMENTS = MAX_D1_HTTP_STATEMENTS_OVERRIDE;

// An adapter failure is not an empty read. The REST reader already checks
// its transport envelope; enforce this at the programmatic D1 boundary too.
// Keep valid adapter metadata and row values unchanged.
function requireSnapshotReadReceipt(result: unknown): { results: Record<string, unknown>[] } {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("snapshot producer: invalid query result receipt");
  }
  const receipt = result as { results?: unknown; success?: unknown };
  if ((receipt.success !== undefined && receipt.success !== true) ||
      !Array.isArray(receipt.results)) {
    throw new Error("snapshot producer: invalid query result receipt");
  }
  return receipt as { results: Record<string, unknown>[] };
}

/** Counts terminal read attempts, refuses anything that is not a single SELECT/WITH and enforces the cap. */
export function limitedDb(db: D1Like, counter: { n: number }, max: number, admit?: typeof isFixedSnapshotRead): D1Like {
  const assertBudget = () => {
    if (counter.n >= max) throw new Error(`read-only reader: request budget of ${max} statements exceeded`);
  };
  type ReadStatement = {
    bind(...values: unknown[]): ReadStatement;
    all(): Promise<{ results?: unknown[] }>;
  };
  return {
    prepare(sql: string) {
      if (!isReadOnlyStatement(sql)) {
        throw new Error("read-only reader: only a single SELECT/WITH may reach the database");
      }
      if (admit && !admit(sql)) throw new Error("read-only reader: SQL outside fixed snapshot policy");
      assertBudget();
      const statement = (params: unknown[] = []): ReadStatement => ({
        bind: (...values) => statement(values),
        async all() {
          // Preparing or binding is not a send. Reserve one attempt before the
          // underlying call, including on repeated and concurrent executions.
          if (admit && !admit(sql, params)) throw new Error("read-only reader: invalid fixed snapshot binds");
          assertBudget();
          counter.n += 1;
          const bound = db.prepare(sql).bind(...params) as { all(): Promise<{ results?: unknown[] }> };
          return requireSnapshotReadReceipt(await bound.all());
        },
      });
      return statement();
    },
  };
}

/**
 * CURRENT's generators also write tracking rows and read them back. Those statements (any write, and any read of a
 * tracking table) run on the local scratch database; every other statement goes to the read-only reader.
 */
export const LOCAL_TRACKING_TABLES = ["static_artifacts", "static_rebuild_queue"] as const;
const LOCAL_WRITE_STATEMENT = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|PRAGMA|BEGIN|COMMIT|ROLLBACK)\b/i;
const TRACKING_TABLE_REFERENCE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+["\x60\[]?(?:static_artifacts|static_rebuild_queue)["\x60\]]?(?!\w)/i;

/** Ignore comments and quoted string values when selecting the local tracking database. */
function executableSqlForRouting(sql: string): string {
  let executable = "";
  for (let i = 0; i < sql.length;) {
    if (sql[i] === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      executable += " ";
      continue;
    }
    if (sql[i] === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      executable += " ";
      continue;
    }
    if (sql[i] === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) return executable;
      i = end + 2;
      executable += " ";
      continue;
    }
    executable += sql[i];
    i++;
  }
  return executable;
}

function isLocalTrackingStatement(sql: string): boolean {
  const executable = executableSqlForRouting(sql);
  return LOCAL_WRITE_STATEMENT.test(executable) || TRACKING_TABLE_REFERENCE.test(executable);
}

export function overlayDb(remote: D1Like, local: D1Like): D1Like {
  return {
    prepare(sql: string) {
      if (isLocalTrackingStatement(sql)) return local.prepare(sql);
      const base = remote.prepare(sql);
      // Preserve limitedDb's independent bind receipts through the overlay.
      // A later bind must not change the parameters of an earlier statement.
      type RemoteStatement = {
        bind(...values: unknown[]): RemoteStatement;
        all(): Promise<{ results?: unknown[] }>;
        first(): Promise<unknown>;
      };
      const statement = (params: unknown[] = []): RemoteStatement => ({
        bind(...values: unknown[]) {
          return statement(values);
        },
        async all() {
          const bound = base.bind(...params) as { all(): Promise<{ results?: unknown[] }> };
          return requireSnapshotReadReceipt(await bound.all());
        },
        async first() {
          const receipt = requireSnapshotReadReceipt(await (base.bind(...params) as { all(): Promise<{ results?: unknown[] }> }).all());
          return receipt.results[0] ?? null;
        },
      });
      return statement() as never;
    },
  };
}

interface OwnedScratchDb extends D1Like {
  close(): void;
}

/** Try every owned close, even if an earlier close fails. Preserve the
 * original build failure instead of replacing it with a cleanup failure. */
function closeOwnedScratch(databases: readonly { close(): void }[], buildFailed: boolean): void {
  const errors: unknown[] = [];
  for (let i = databases.length - 1; i >= 0; i--) {
    try { databases[i].close(); } catch (error) { errors.push(error); }
  }
  if (!buildFailed && errors.length) throw new AggregateError(errors, "snapshot scratch cleanup failed");
}

/** A fresh in-memory database with every migration applied (schema only), for the tracking statements. */
export async function openMigratedScratch(migrationsDir: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../migrations")): Promise<OwnedScratchDb> {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  try {
    for (const name of fs.readdirSync(migrationsDir).filter((n) => n.endsWith(".sql")).sort((a, b) => a.localeCompare(b))) {
      const sql = fs.readFileSync(path.join(migrationsDir, name), "utf8");
      if (name !== "0043_db_canonical_migration.sql") {
        sqlite.exec(sql);
      } else {
        sqlite.exec("BEGIN IMMEDIATE");
        sqlite.exec(sql);
        sqlite.exec("COMMIT");
      }
    }
    return {
      close() { sqlite.close(); },
      prepare(sql: string) {
        let params: unknown[] = [];
        const statement = {
          bind(...values: unknown[]) { params = values; return statement; },
          async first() { return sqlite.prepare(sql).get(...(params as never[])) ?? null; },
          async all() { return { results: sqlite.prepare(sql).all(...(params as never[])) }; },
          async run() { const r = sqlite.prepare(sql).run(...(params as never[])); return { meta: { changes: Number(r.changes) } }; },
        };
        return statement as never;
      },
    };
  } catch (error) {
    closeOwnedScratch([sqlite], true);
    throw error;
  }
}

export function captureEnv(db: D1Like) {
  const objects = new Map<string, unknown>();
  const kv = new Map<string, string>();
  const env = {
    DB: db,
    R2: {
      async get(key: string) {
        const payload = objects.get(key);
        if (payload === undefined) return null;
        return { async json() { return structuredClone(payload); } };
      },
      async head() { return null; },
      async put(key: string, body: unknown) { objects.set(key, JSON.parse(String(body))); },
      async delete(key: string | string[]) {
        for (const objectKey of Array.isArray(key) ? key : [key]) objects.delete(objectKey);
      },
    },
    KV: {
      async get(key: string) { return kv.get(key) ?? null; },
      async put(key: string, value: string) { kv.set(key, value); },
    },
  };
  return { env, objects };
}

async function firstRow(db: D1Like, sql: string, ...values: unknown[]): Promise<Record<string, unknown> | null> {
  const stmt = db.prepare(sql).bind(...values) as { first(): Promise<Record<string, unknown> | null> };
  return stmt.first();
}

async function allRows(db: D1Like, sql: string, ...values: unknown[]): Promise<Record<string, unknown>[]> {
  const stmt = db.prepare(sql).bind(...values) as { all(): Promise<{ results?: Record<string, unknown>[] }> };
  return requireSnapshotReadReceipt(await stmt.all()).results;
}

/** Parse the single-row MIG-0516 source-generation receipt without lossy Number coercion. */
export function parsePublicBuildGenerationReceipt(rows: unknown): string {
  const row = Array.isArray(rows) && rows.length === 1 && Object.hasOwn(rows, 0)
    ? rows[0]
    : undefined;
  if (!row || typeof row !== "object" || Array.isArray(row) ||
      Object.keys(row).length !== 1 || !Object.hasOwn(row, "generation")) {
    throw new Error("snapshot producer: invalid public build generation receipt");
  }
  const generation = (row as Record<string, unknown>).generation;
  if (typeof generation !== "string" || generation.length > 19 ||
      !/^(?:0|[1-9][0-9]*)$/.test(generation) ||
      BigInt(generation) > 9223372036854775807n) {
    throw new Error("snapshot producer: invalid public build generation receipt");
  }
  return generation;
}

// Keep this producer query separate from the independently pinned admission catalog.
const PUBLIC_BUILD_GENERATION_SQL =
  "SELECT CAST(requested_at AS TEXT) AS generation FROM public_build_state WHERE id = 1 AND typeof(requested_at) = 'integer'";

async function readPublicBuildGeneration(
  db: D1Like,
  setD1ReadScope?: (scope: string) => void,
  scope = "source-generation",
): Promise<string> {
  setD1ReadScope?.(scope);
  try {
    return parsePublicBuildGenerationReceipt(await allRows(db, PUBLIC_BUILD_GENERATION_SQL));
  } finally {
    setD1ReadScope?.("unscoped");
  }
}

/** Enumerate the bounded raw inventory before filtering legacy route-unsafe IDs. */
export async function readPublicVideoIds(db: D1Like): Promise<string[]> {
  const rows = await allRows(db,
    `SELECT id FROM videos WHERE visibility_status = 'public' ORDER BY id ASC LIMIT ?`, ID_LIST_LIMIT + 1);
  return verifiedInventoryIds(rows, "public video", ID_LIST_LIMIT).filter((id) => VIDEO_ID_PATTERN.test(id));
}

// CURRENT's static generators call Date.now() directly. A build with --now
// temporarily overrides that process-global function; concurrent producers
// must not overlap or a run can stamp another generation's timestamps.
let snapshotProducerTail: Promise<void> = Promise.resolve();

export async function produceSnapshots(input: ProduceInput): Promise<ProduceResult> {
  // Programmatic callers bypass the CLI's --now validation. Reject malformed
  // clocks before entering the queue or touching D1/the temporary SQLite DB.
  // Date's TimeClip range ends at 8.64e15 ms, below MAX_SAFE_INTEGER.
  // CURRENT's generators call new Date(nowSec * 1000), not just Date.now().
  const maxDateUnixSec = 8_640_000_000_000;
  if (input.nowSec !== undefined &&
      (!Number.isSafeInteger(input.nowSec) || input.nowSec < 0 || input.nowSec > maxDateUnixSec)) {
    throw new RangeError("snapshot nowSec must be a nonnegative integer within JavaScript Date range");
  }
  // Reject invalid programmatic batching options before entering the queue or
  // touching the source/scratch DB. The standalone helpers also guard their inputs.
  if (input.mode === "batched") {
    if (input.creatorsPerQuery !== undefined &&
        (!Number.isSafeInteger(input.creatorsPerQuery) || input.creatorsPerQuery < 1)) {
      throw new RangeError("creatorsPerQuery must be a positive safe integer");
    }
    if (input.mirrorPageSize !== undefined &&
        (!Number.isSafeInteger(input.mirrorPageSize) || input.mirrorPageSize < 1)) {
      throw new RangeError("mirrorPageSize must be a positive safe integer");
    }
  }
  const previous = snapshotProducerTail;
  let release!: () => void;
  snapshotProducerTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await produceSnapshotsExclusive(input);
  } finally {
    // Release even when a generator throws, so subsequent builds cannot hang.
    release();
  }
}

async function produceSnapshotsExclusive(input: ProduceInput): Promise<ProduceResult> {
  const started = performance.now();
  const counter = { n: 0 };
  const batched = input.mode === "batched";
  const maxRemote = input.maxRemoteStatements ?? DEFAULT_MAX_REMOTE_STATEMENTS;
  // The local overlay also has an independent statement fence. Validate before
  // opening scratch DBs or executing a remote SELECT; NaN/Infinity would evade
  // counter.n > maxRemote just as they did in the REST reader.
  if (batched && (!Number.isSafeInteger(maxRemote) || maxRemote < 1 || maxRemote > DEFAULT_MAX_REMOTE_STATEMENTS)) {
    throw new RangeError(`batched snapshot statement budget must be an integer from 1 to ${DEFAULT_MAX_REMOTE_STATEMENTS}`);
  }
  const remote = batched ? limitedDb(input.db, counter, maxRemote, isFixedSnapshotRead) : countingDb(input.db, counter);
  // Bracket every batched source capture with the MIG-0516 marker. This detects
  // only source mutations whose transaction advances requested_at; it is not
  // an atomic D1 snapshot or a substitute for the final visibility inventories.
  const sourceGenerationAtStart = batched
    ? await readPublicBuildGeneration(remote, input.setD1ReadScope, "source-generation:start")
    : null;
  async function withD1ReadScope<T>(scope: string, operation: () => Promise<T>): Promise<T> {
    input.setD1ReadScope?.(scope);
    try {
      return await operation();
    } finally {
      input.setD1ReadScope?.("unscoped");
    }
  }
  const rebuild = (targetEnv: unknown, target: string, id: string) =>
    withD1ReadScope(`generator:${target}`, () => rebuildTarget(targetEnv as never, target, id));
  const owned: OwnedScratchDb[] = [];
  const openOwned = async () => {
    const db = await openMigratedScratch();
    owned.push(db);
    return db;
  };
  const realNow = Date.now;
  let buildFailed = false;
  try {
    const generatorDb = batched ? overlayDb(remote, input.scratch ?? (await openOwned())) : remote;
    const { env, objects } = captureEnv(generatorDb);
    if (input.nowSec !== undefined) Date.now = () => input.nowSec! * 1000;
    const skippedCreators: string[] = [];
    let mirrorRows = 0;
    let mirrorTableStats: Record<string, MirrorTableReport> = {};
    // The direct oracle writes to a local scratch DB that may already contain
    // CURRENT tracking rows. Never overwrite a legacy global index key owned
    // by a different target, even if that detail is no longer public/listed.
    // The batched path uses isolated tracking and never issues this read.
    if (!batched && await firstRow(remote,
      `SELECT object_key FROM static_artifacts
       WHERE deleted_at IS NULL AND (
         (object_key = 'users/index.json' AND NOT (target_type = 'users_index' AND target_id = 'global'))
         OR (object_key = 'events/index.json' AND NOT (target_type = 'events_index' AND target_id = 'global'))
       ) LIMIT 1`)) {
      throw new Error("snapshot oracle: legacy index key already tracked by another target; use --batched");
    }
    // Top sections first: CURRENT composes top.json from them (and about-stats reads top_stats).
    for (const target of ["top_recommended", "top_latest", "top_nostalgic", "top_events", "top_announcements", "top_stats", "top_slot_stats"]) {
      await rebuild(env, target, "global");
    }
    await rebuild(env, "top", "global");
    await rebuild(env, "list_recent", "global");
    await rebuild(env, "recommend_core", "global");
    await rebuild(env, "users_index", "global");
    await rebuild(env, "recommend", "global");
    await rebuild(env, "rules", "global");

    const index = normalizeStaticUsersIndex((objects.get("users/index.json") ?? {}) as never);
    const creatorIds = [...new Set((index?.items ?? []).map((entry) => normalizeXId(entry.x_id)))].filter((id) => X_ID_PATTERN.test(id));
    // The legacy users/index.json key is also the raw profile key of X ID
    // "index". An orphan list entry also collides even without a profile.
    // Batched profiles/pages have separate captures; the direct oracle cannot
    // prove parity for this namespace collision, so fail before emitting it.
    if (!batched && creatorIds.includes("index")) {
      throw new Error("snapshot oracle: X ID index collides with users/index.json; use --batched");
    }
    let userObjects = objects;
    if (batched) {
      userObjects = await readUserObjects(remote, creatorIds, Math.floor(Date.now() / 1000), input.creatorsPerQuery, { setD1ReadScope: input.setD1ReadScope });
    } else {
      for (const id of creatorIds) await rebuild(env, "user", id);
    }
    for (const id of creatorIds) if (!userObjects.has(`users/${id}.json`)) skippedCreators.push(id);

    // Event and video kinds. oracle: CURRENT's generators on the source database. batched: the tables they read are
    // mirrored into a scratch database (keyset-paged SELECTs through the read-only reader), then the same generators
    // run on the scratch; ids come from the database the generators run on.
    let evDb: D1Like = remote;
    let evEnv = env;
    let evObjects = objects;
    if (batched) {
      evDb = await openOwned();
      const mirrored = await mirrorTables(remote as never, evDb as never, undefined, input.mirrorPageSize, { requireEmpty: true, setD1ReadScope: input.setD1ReadScope });
      mirrorRows = mirrored.rows;
      mirrorTableStats = mirrored.tables;
      const captured = captureEnv(evDb);
      evEnv = captured.env;
      evObjects = captured.objects;
    }
    // Read one row past the cap: LIMIT 5000 alone would silently omit an
    // off-index public event from our supposedly complete release inventory.
    const publicEventRows = await allRows(evDb,
      `SELECT id FROM events WHERE visibility_status = 'public' ORDER BY id ASC LIMIT ?`, ID_LIST_LIMIT + 1);
    const eventIds = verifiedPublicEventIds(publicEventRows);
    // CURRENT's global list and a public event named "index" share the
    // raw events/index.json key and the live tracking-key unique constraint.
    // The batched build isolates list tracking; the direct oracle cannot
    // claim parity for the colliding legacy namespace.
    if (!batched && eventIds.includes("index")) {
      throw new Error("snapshot oracle: public event ID index collides with events/index.json; use --batched");
    }
    const isolateEventIndex = batched && eventIds.includes("index");
    let eventIndexEnv = evEnv;
    if (isolateEventIndex) {
      const indexTracking = await openOwned();
      eventIndexEnv = {
        ...evEnv,
        DB: {
          prepare(sql: string) {
            // Keep group visibility reads/writes and shared R2/KV on evEnv.
            return (TRACKING_TABLE_REFERENCE.test(executableSqlForRouting(sql))
              ? indexTracking : evDb).prepare(sql);
          },
        },
      };
    }
    await rebuild(eventIndexEnv, "events_index", "global");
    const eventIndexPayload = isolateEventIndex ? evObjects.get("events/index.json") : undefined;
    // Only a build-local Map entry, never a real R2 object. If the composed
    // detail is absent, it cannot accidentally inherit the list payload.
    if (isolateEventIndex) evObjects.delete("events/index.json");
    for (const id of eventIds) {
      for (const target of ["event_base", "event_slots", "event_release", "event"]) await rebuild(evEnv, target, id);
    }
    await rebuild(evEnv, "youtube_related_blocklist", "global");
    await rebuild(evEnv, "random_video_pool", "global");
    const videoIds = await readPublicVideoIds(evDb);
    for (const id of videoIds) await rebuild(evEnv, "video", id);

    const out: ProducedSnapshot[] = [];
    const add = (key: string, payload: unknown | undefined): void => {
      if (payload !== undefined) out.push(wrapSnapshot(key, input.generation, payload));
    };

    const stats = normalizeTopStatsSection(objects.get(TOP_STATS_OBJECT_KEY));
    // CURRENT RH-026: the three counts of the compact top stats object.
    add(ABOUT_STATS_KEY, stats ? { publicVideos: stats.stats.public_videos, creators: stats.stats.creators, events: stats.stats.public_events } : undefined);
    add(TOP_KEY, objects.get("top.json"));
    add(RECOMMEND_KEY, objects.get("recommend.json"));
    const recent = objects.get("list/recent.json") as { items?: unknown[]; total?: number } | undefined;
    add(LIST_FIRST_PAGE_KEY, recent ? { videos: (recent.items ?? []).slice(0, LIST_FIRST_PAGE_SIZE), total: recent.total } : undefined);
    // CURRENT sitemap uses the first 500 normalized public recent videos, not the 24-item UI page.
    const sitemapPage = recent ? normalizeStaticRecentVideoPage(recent, 1, 500) : null;
    add(SITEMAP_VIDEOS_KEY, sitemapPage ? {
      generated_at: sitemapPage.generatedAt,
      videos: sitemapPage.videos
        .filter((video) => sitemapVideoMatchesDetail(video, evObjects.get(`videos/${video.id}.json`)))
        .map((video) => ({
        id: video.id,
        youtube_video_id: video.youtube_video_id ?? null,
        scheduled_time: video.scheduled_time ?? null,
      })),
    } : undefined);
    add(TRENDING_KEY, input.trending);
    add(USERS_INDEX_KEY, objects.get("users/index.json"));
    add(PUBLIC_X_ICON_MAP_KEY, projectPublicXIconMap(
      objects.get(PUBLIC_X_ICON_MAP_OBJECT_KEY), objects.get("users/index.json"),
    ) ?? undefined);
    for (const id of creatorIds) {
      if (!userObjects.has(`users/${id}.json`)) continue;
      add(userProfileSnapshotKey(id), userObjects.get(`users/${id}.json`));
      for (const section of ["works", "collabs"] as const) {
        for (let page = 2; page <= 5; page += 1) {
          add(userProfileSnapshotKey(id, section, page), userObjects.get(`users/${id}/${section}/${page}.json`));
        }
      }
    }

    add(EVENT_INDEX_KEY, isolateEventIndex ? eventIndexPayload : evObjects.get("events/index.json"));
    for (const id of eventIds) {
      add(eventDetailKey(id), evObjects.get(`events/${id}.json`));
      add(eventReleaseKey(id), evObjects.get(eventReleaseObjectKey(id)));
    }
    for (const id of videoIds) add(videoDetailKey(id), evObjects.get(`videos/${id}.json`));

    // Reject duplicate build-local snapshot keys before composing the manifest.
    // List and detail envelopes have distinct snapshot/... keys even when their
    // CURRENT R2 keys collide. This guard does not repair that R2 namespace.
    assertUniqueSnapshotKeys(out);

    // Visibility fence: creators that exist but are not publicly listable are named in blockedKeys so the loader
    // refuses them even if an object were ever left in the directory.
    const blockedRows = await withD1ReadScope("inventory:blocked-creators", () => allRows(
      remote,
      `SELECT id FROM x_users WHERE approval_status IS NULL OR approval_status NOT IN (${PUBLIC_LISTABLE_X_APPROVAL_SQL_IN}) LIMIT ?`,
      BLOCKED_USER_LIMIT + 1,
    ));
    const blocked = verifiedInventoryIds(blockedRows, "blocked creator", BLOCKED_USER_LIMIT)
      .map((id) => normalizeXId(id)).filter((id) => X_ID_PATTERN.test(id));
    // Read one row beyond each bounded hidden inventory so overflow cannot silently omit a fence.
    const hiddenEventRows = await withD1ReadScope("inventory:hidden-events", () => allRows(remote, `SELECT id FROM events WHERE visibility_status <> 'public' LIMIT ?`, ID_LIST_LIMIT + 1));
    const hiddenEvents = verifiedInventoryIds(hiddenEventRows, "hidden event", ID_LIST_LIMIT).filter((id) => EVENT_ID_PATTERN.test(id));
    const hiddenVideoRows = await withD1ReadScope("inventory:hidden-videos", () => allRows(remote, `SELECT id FROM videos WHERE visibility_status <> 'public' LIMIT ?`, ID_LIST_LIMIT + 1));
    const hiddenVideos = verifiedInventoryIds(hiddenVideoRows, "hidden video", ID_LIST_LIMIT).filter((id) => VIDEO_ID_PATTERN.test(id));
    if (batched) {
      const sourceGenerationAtEnd = await readPublicBuildGeneration(remote, input.setD1ReadScope, "source-generation:end");
      if (sourceGenerationAtEnd !== sourceGenerationAtStart) {
        throw new Error("snapshot producer: public source generation changed during capture");
      }
    }
    const blockedKeys = [
      ...blocked.map((id) => userProfileSnapshotKey(id)),
      ...hiddenEvents.flatMap((id) => [eventDetailKey(id), eventReleaseKey(id)]),
      ...hiddenVideos.map((id) => videoDetailKey(id)),
    ];
    const produced = new Set(out.map((s) => s.key));
    // A public snapshot key may also be blocked after ID normalization, either because
    // visibility changed during capture or because a stable legacy alias shares that identity.
    // Fail closed without claiming that every conflict is a temporal source mutation.
    const conflictingKeys = blockedKeys.filter((key) => produced.has(key));
    if (conflictingKeys.length) {
      throw new Error(
        `snapshot producer: public/blocked inventory conflict (${conflictingKeys.length} produced key(s) are also blocked); refusing manifest`,
      );
    }
    const manifest: SnapshotManifest = {
      schemaVersion: 1,
      generation: input.generation,
      allowedKeys: [...produced].sort(),
      blockedKeys: [...blockedKeys].sort(),
    };
    const rules = objects.get("rules/current.json") ?? null;
    return {
      snapshots: out,
      manifest,
      publicEventIds: eventIds,
      rules,
      report: {
        generation: input.generation,
        keys: out.length,
        bytes: out.reduce((n, s) => n + Buffer.byteLength(s.json), 0),
        d1Statements: counter.n,
        d1ResponseBytes: input.getD1ResponseBytes?.() ?? null,
        d1ReadReceipts: input.getD1ReadReceipts?.() ?? [],
        mirrorTables: mirrorTableStats,
        inventory: {
          publicEvents: eventIds.length,
          publicVideos: videoIds.length,
          indexedCreators: creatorIds.length,
          builtCreators: creatorIds.length - skippedCreators.length,
          skippedCreators: skippedCreators.length,
          blockedCreators: blocked.length,
          hiddenEvents: hiddenEvents.length,
          hiddenVideos: hiddenVideos.length,
          blockedKeys: manifest.blockedKeys.length,
          mirroredRows: mirrorRows,
        },
        creators: creatorIds.length - skippedCreators.length,
        mirroredRows: mirrorRows,
        skippedCreators,
        blockedKeys: manifest.blockedKeys.length,
        trending: input.trending === undefined ? "missing" : "produced",
        rules: rules !== null,
        elapsedMs: Math.round(performance.now() - started),
      },
    };
  } catch (error) {
    buildFailed = true;
    throw error;
  } finally {
    if (input.nowSec !== undefined) Date.now = realNow;
    closeOwnedScratch(owned, buildFailed);
  }
}

/** Writes `DIR/snapshot/...json`, `DIR/manifest.json` and `DIR/rules-current.json`; returns the env to use. */
// The writer is also a programmatic boundary. Never authorize a stale file
// in a reused output directory, or begin writing an inconsistent result.
function checkedSnapshotWriteReceipt(result: ProduceResult, snapshots: ProducedSnapshot[]) {
  const invalidManifest = () => new Error("snapshot writer: invalid manifest receipt");
  const invalidSnapshot = () => new Error("snapshot writer: invalid snapshot envelope receipt");
  const manifest = result.manifest;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) ||
      manifest.schemaVersion !== 1 || typeof manifest.generation !== "string" ||
      manifest.generation.length === 0 || !Array.isArray(manifest.allowedKeys) ||
      !Array.isArray(manifest.blockedKeys)) throw invalidManifest();
  const generation = manifest.generation;
  const allowedKeys = [...manifest.allowedKeys], blockedKeys = [...manifest.blockedKeys];
  if (allowedKeys.some(key => typeof key !== "string") ||
      blockedKeys.some(key => typeof key !== "string")) throw invalidManifest();
  const allowed = new Set(allowedKeys), blocked = new Set(blockedKeys);
  if (allowed.size !== allowedKeys.length || allowed.size !== snapshots.length ||
      snapshots.some(snapshot => !allowed.has(snapshot.key) || blocked.has(snapshot.key))) throw invalidManifest();
  // Duplicate blocked identities may arise from legacy normalization. They
  // are not file destinations, so preserve their existing deny semantics.
  for (const snapshot of snapshots) {
    if (typeof snapshot.json !== "string" || snapshot.json.length === 0 ||
        Buffer.byteLength(snapshot.json) > MAX_SNAPSHOT_BYTES) throw invalidSnapshot();
    let envelope;
    try {
      envelope = JSON.parse(snapshot.json, (_key, value) => {
        if (typeof value === "number" && !Number.isFinite(value)) throw invalidSnapshot();
        return value;
      });
    } catch { throw invalidSnapshot(); }
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) ||
        envelope.schemaVersion !== 1 || envelope.generation !== generation ||
        envelope.key !== snapshot.key || envelope.visibility !== "public" ||
        !Object.hasOwn(envelope,"payload") || typeof envelope.sha256 !== "string" ||
        envelope.sha256 !== snapshot.sha256 ||
        envelope.sha256 !== sha256(JSON.stringify(envelope.payload))) throw invalidSnapshot();
  }
  const manifestJson = JSON.stringify({schemaVersion:1,generation,allowedKeys,blockedKeys},null,2);
  // Serialize before touching output. A circular value, BigInt, or missing
  // serialization must not leave new payloads paired with an old manifest.
  let rulesJson: string | null = null;
  const rules = result.rules;
  if (rules !== null) {
    try {
      const json = JSON.stringify(rules);
      if (typeof json !== "string") throw new Error("invalid rules");
      rulesJson = json;
    } catch { throw new Error("snapshot writer: invalid rules serialization"); }
  }
  return {snapshots,generation,manifestJson,rulesJson};
}

export function writeSnapshotDir(outDir: string, result: ProduceResult): Record<string, string> {
  // Exported callers can supply a ProduceResult without using produceSnapshots.
  // Check the entire key set before touching any output, not during the loop.
  const supplied = result.snapshots;
  if (!Array.isArray(supplied)) throw new Error("snapshot writer: invalid snapshot envelope receipt");
  const snapshots: ProducedSnapshot[] = [];
  for (let i = 0, length = supplied.length; i < length; i++) {
    if (!Object.hasOwn(supplied, i)) throw new Error("snapshot writer: invalid snapshot envelope receipt");
    const item = supplied[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("snapshot writer: invalid snapshot envelope receipt");
    const { key, json, sha256 } = item;
    snapshots.push({key,json,sha256});
  }
  assertUniqueSnapshotKeys(snapshots);
  assertSnapshotWritePaths(snapshots);
  const staged = checkedSnapshotWriteReceipt(result, snapshots);
  // Validate payload, manifest and rules destinations as one set, even
  // when rules are absent: an old writer-owned rules file must be removed.
  // Do not touch any output until every destination has been checked.
  assertSafeSnapshotWriteTargets(outDir, staged.snapshots);
  // Win32 already rejects case-fold aliases lexically. Other platforms
  // preserve case-distinct keys only when their actual parent permits them.
  // The probe may create empty parent directories, but cannot write any
  // snapshot payload, manifest or rules before all collisions are checked.
  if (process.platform !== "win32") {
    assertSnapshotFilesystemCase(outDir, staged.snapshots, probeSnapshotDirectoryCase);
  }
  for (const snapshot of staged.snapshots) {
    const file = path.join(outDir, snapshot.key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, snapshot.json);
  }
  const manifestFile = path.join(outDir, "manifest.json");
  const env: Record<string, string> = {
    FLAMENODE_SNAPSHOT_DIR: outDir,
    FLAMENODE_SNAPSHOT_MANIFEST_FILE: manifestFile,
    FLAMENODE_SNAPSHOT_GENERATION: staged.generation,
  };
  const rulesFile = path.join(outDir, "rules-current.json");
  if (staged.rulesJson !== null) {
    fs.writeFileSync(rulesFile, staged.rulesJson);
    env.FLAMENODE_RULES_SNAPSHOT_FILE = rulesFile;
  } else {
    // A direct --out caller may reuse its directory. Rules are a plain file,
    // outside the verified manifest; leaving the old file would make a later
    // safeBuildEnv() select stale terms even though this result has no rules.
    fs.rmSync(rulesFile, { force: true });
  }
  // Publish the manifest only after handling the optional rules artifact.
  fs.writeFileSync(manifestFile, staged.manifestJson);
  return env;
}

async function openScratchDb(args: { sqlite?: string; sqlDump?: string }): Promise<OwnedScratchDb> {
  const { DatabaseSync } = await import("node:sqlite");
  const scratch = new DatabaseSync(":memory:");
  try {
    // Copy SQLite tables in schema order before enabling FK checks; SQLite's sqlite_master order
    // is not a topological dependency order. The source snapshot is read-only throughout.
    scratch.exec("PRAGMA foreign_keys = OFF");
    if (args.sqlite) {
      // Copy through the backup-free route: attach read-only and copy tables is overkill; load the file bytes.
      const source = new DatabaseSync(args.sqlite, { readOnly: true });
      let copyFailed = false;
      try {
        const rows = source.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid").all() as { sql: string }[];
        for (const row of rows) scratch.exec(row.sql);
        const tables = source.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
        for (const { name } of tables) {
          const data = source.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[];
          for (const row of data) {
            const cols = Object.keys(row);
            scratch.prepare(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...(Object.values(row) as never[]));
          }
        }
      } catch (error) {
        copyFailed = true;
        throw error;
      } finally {
        closeOwnedScratch([source], copyFailed);
      }
    } else if (args.sqlDump) {
      scratch.exec(fs.readFileSync(args.sqlDump, "utf-8"));
    } else {
      throw new Error("--sqlite FILE or --sql-dump FILE is required (no Cloudflare access from this producer)");
    }
    const broken = scratch.prepare("PRAGMA foreign_key_check").all();
    if (broken.length) throw new Error("Local SQLite snapshot has broken foreign keys");
    scratch.exec("PRAGMA foreign_keys = ON");
    return {
      close() { scratch.close(); },
      prepare(sql: string) {
        let params: unknown[] = [];
        const statement = {
          bind(...values: unknown[]) { params = values; return statement; },
          async first() { return scratch.prepare(sql).get(...(params as never[])) ?? null; },
          async all() { return { results: scratch.prepare(sql).all(...(params as never[])) }; },
          async run() { const r = scratch.prepare(sql).run(...(params as never[])); return { meta: { changes: Number(r.changes) } }; },
        };
        return statement;
      },
    };
  } catch (error) {
    closeOwnedScratch([scratch], true);
    throw error;
  }
}

export interface SnapshotCliOptions {
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  quiet?: boolean;
}
type SnapshotCliArgs = {
  out: string; generation: string;
  sqlite?: string; sqlDump?: string; d1Api: boolean; batched: boolean;
  trendingFile?: string; trendingR2: boolean; now?: number;
};
const CLI_USAGE = "expected exactly one of --sqlite FILE, --sql-dump FILE, --d1-api, plus --out DIR --generation ID";
export function parseSnapshotCliArgs(argv: readonly string[]): SnapshotCliArgs {
  const values = new Map<string,string>();
  let d1Api = false, batched = false, trendingR2 = false;
  const known = new Set(["--out","--generation","--sqlite","--sql-dump","--trending-file","--now"]);
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--d1-api" || key === "--batched" || key === "--trending-r2") {
      if ((key === "--d1-api" && d1Api) || (key === "--batched" && batched) || (key === "--trending-r2" && trendingR2)) throw new Error(CLI_USAGE);
      if (key === "--d1-api") d1Api = true; else if(key === "--trending-r2") trendingR2 = true; else batched = true;
      continue;
    }
    if (!known.has(key) || values.has(key) || !argv[i+1] || argv[i+1].startsWith("--")) throw new Error(CLI_USAGE);
    values.set(key,argv[++i]);
  }
  if (trendingR2 && values.has("--trending-file")) throw new Error(CLI_USAGE);
  const sqlite = values.get("--sqlite"), sqlDump = values.get("--sql-dump");
  const sourceCount = Number(d1Api)+Number(Boolean(sqlite))+Number(Boolean(sqlDump));
  if (sourceCount !== 1 || !values.get("--out") || !values.get("--generation")) throw new Error(CLI_USAGE);
  const nowRaw = values.get("--now");
  const now = nowRaw === undefined ? undefined : Number(nowRaw);
  if (now !== undefined && (!Number.isSafeInteger(now)||now<0)) throw new Error(CLI_USAGE);
  return {
    out:values.get("--out")!,generation:values.get("--generation")!,
    sqlite,sqlDump,d1Api,batched:batched||d1Api,trendingFile:values.get("--trending-file"),trendingR2,now,
  };
}

export function assertD1ReadReceiptConsistency(
  report: ProduceReport,
  reader: ReturnType<typeof openD1HttpReader>,
): void {
  const reported = report.d1ReadReceipts;
  const observed = reader.readReceipts();
  const sum = (field: "statements" | "responseBytes"): number | null => {
    let total = 0;
    for (const receipt of reported) {
      const value = receipt[field];
      if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(total + value)) return null;
      total += value;
    }
    return total;
  };
  const invalid = reported.some((receipt) =>
    typeof receipt.scope !== "string" ||
    !/^[A-Za-z0-9:_-]{1,96}$/.test(receipt.scope) ||
    !Number.isSafeInteger(receipt.statements) || receipt.statements < 1 ||
    !Number.isSafeInteger(receipt.responseBytes) || receipt.responseBytes < 0 ||
    !Number.isSafeInteger(receipt.maxResponseBytes) || receipt.maxResponseBytes < 0 ||
    receipt.maxResponseBytes > receipt.responseBytes ||
    !(receipt.rowsRead === null || (Number.isSafeInteger(receipt.rowsRead) && receipt.rowsRead >= 0)) ||
    !(receipt.rowsWritten === null || (Number.isSafeInteger(receipt.rowsWritten) && receipt.rowsWritten >= 0)) ||
    (receipt.rowsWritten !== null && receipt.rowsWritten !== 0)
  );
  const sameReceipts = reported.length === observed.length && reported.every((receipt, index) => {
    const actual = observed[index];
    return actual !== undefined &&
      receipt.scope === actual.scope &&
      receipt.statements === actual.statements &&
      receipt.responseBytes === actual.responseBytes &&
      receipt.maxResponseBytes === actual.maxResponseBytes &&
      receipt.rowsRead === actual.rowsRead &&
      receipt.rowsWritten === actual.rowsWritten;
  });
  const statementTotal = sum("statements");
  const responseByteTotal = sum("responseBytes");
  if (
    invalid || !sameReceipts ||
    statementTotal === null || responseByteTotal === null ||
    statementTotal !== reader.statements() ||
    statementTotal !== report.d1Statements ||
    responseByteTotal !== reader.responseBytes() ||
    responseByteTotal !== report.d1ResponseBytes
  ) {
    throw new Error("snapshot producer: D1 capacity receipts do not reconcile");
  }
}

export async function main(argv: string[], options: SnapshotCliOptions = {}): Promise<ProduceResult> {
  const args = parseSnapshotCliArgs(argv);
  const env = options.env ?? process.env;
  const d1Reader = args.d1Api
    ? openD1HttpReader({
        accountId: env[D1_HTTP_ENV.accountId]?.trim() ?? "",
        databaseId: env[D1_HTTP_ENV.databaseId]?.trim() ?? "",
        token: env[D1_HTTP_ENV.token]?.trim() ?? "",
        fetchFn: options.fetchFn,
        maxStatements: DEFAULT_MAX_REMOTE_STATEMENTS,
      })
    : null;
  const ownedDb = d1Reader ? null : await openScratchDb({sqlite: args.sqlite,sqlDump: args.sqlDump});
  const db = d1Reader?.db ?? ownedDb!;
  let result: ProduceResult;
  let buildFailed = false;
  try {
    const trending = args.trendingR2
      ? await readR2Json({accountId:env.CLOUDFLARE_ACCOUNT_ID?.trim()??"",
        bucket:env.FLAMENODE_R2_BUCKET?.trim()||DEFAULT_R2_BUILD_BUCKET,
        key:"analytics/trending.json",token:env.FLAMENODE_R2_READ_TOKEN?.trim()??"",
        fetchFn:options.fetchFn})
      : args.trendingFile ? JSON.parse(fs.readFileSync(args.trendingFile,"utf8")) : undefined;
    result = await produceSnapshots({
      db,
      mode:args.batched ? "batched" : "oracle",
      maxRemoteStatements:DEFAULT_MAX_REMOTE_STATEMENTS,
      generation:args.generation,
      nowSec:args.now,
      trending:trending===null?undefined:trending,
      setD1ReadScope: d1Reader?.setScope,
      getD1ReadReceipts: d1Reader?.readReceipts,
      getD1ResponseBytes: d1Reader?.responseBytes,
    });
    if (d1Reader) assertD1ReadReceiptConsistency(result.report, d1Reader);
  } catch (error) {
    buildFailed = true;
    throw error;
  } finally {
    if (ownedDb) closeOwnedScratch([ownedDb], buildFailed);
  }
  const buildEnv = writeSnapshotDir(args.out, result);
  if (!options.quiet) {
    console.log(JSON.stringify({ report: result.report, env: buildEnv }, null, 2));
    if (result.report.trending === "missing") {
      console.warn("[snapshots] trending was not produced: the /trending and / builds fail closed until it is supplied");
    }
  }
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
