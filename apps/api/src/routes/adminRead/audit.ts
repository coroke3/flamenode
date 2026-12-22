import { Hono } from "hono";
import { parseAuditDiff } from "@flamenode/server-core/audit/diff";
import type {
  AdminAuditDetailResponse,
  AdminAuditListResponse,
  AdminAuditPayloadChunkResponse,
  AdminAuditRestoreResponse,
} from "@flamenode/contracts";
import type { AppEnv } from "../../env.ts";

// MIG-0626 audit-log admin screens (CURRENT app/(admin)/admin/audit/**). The views show audit rows as stored:
// before/after payloads were redacted when written (src/lib/audit/snapshot.ts), and no column is added here.
// D1 budget: list = session + rows + actor join (3); detail = session + row + prev/next (3); restore = session + 1.

/** CURRENT audit/page.tsx MAX_LIMIT / DEFAULT_LIMIT. */
const MAX_AUDIT_LIMIT = 100;
const DEFAULT_AUDIT_LIMIT = 50;
/** ZERO_1102 S2 response budget for the list (64 KiB minus room for the operator rows and envelope). */
const MAX_AUDIT_LIST_BYTES = 48 * 1024;
/** CURRENT audit/restore/page.tsx MAX_ROWS. */
const MAX_RESTORE_RUNS = 50;

const OPERATIONS = ["CREATE", "UPDATE", "DELETE", "RESTORE", "STATUS_CHANGE", "MERGE", "SYSTEM"];
const RESTORE_STATUSES = ["restorable", "restored", "expired", "not_restorable", "blocked", "failed"];
const NOT_FOUND = { error: "not_found" } as const;

/** CURRENT parseDateBoundary: YYYY-MM-DD interpreted as JST start/end of day. */
function parseDateBoundary(raw: string, end: boolean): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > monthDays[month - 1]) return null;
  const suffix = end ? "T23:59:59+09:00" : "T00:00:00+09:00";
  const timestamp = Date.parse(`${raw}${suffix}`);
  return Number.isFinite(timestamp) ? Math.floor(timestamp / 1000) : null;
}

const AUDIT_ROW_COLUMNS =
  "id, table_name, target_id, operation, changed_keys_json, actor_user_id, actor_x_user_id, " +
  "actor_snapshot_json, reason, context, retention_class, restore_strategy, restore_status, " +
  "restore_unavailable_reason_code, restore_unavailable_message, payload_size_bytes, expires_at, created_at, " +
  "length(before_json) AS before_len, length(after_json) AS after_len, length(inverse_patch_json) AS inverse_len";

type AuditLengthColumns = { before_len: number | null; after_len: number | null; inverse_len: number | null };

// Staged #467 handoff: one replacement list statement, never a per-row or
// fourth D1 request. Not wired into GET /audit and not a public DTO. The
// existing filter predicates are fixed trusted SQL fragments, with all
// request values bound separately. Rowids/ranks are statement-local only.
// These conservative weights cover the additional admitted TEXT pair under
// faithful UTF-8 decoding; they do not bound the existing metadata/actor
// transfer, actual D1 provider envelope, malformed UTF-8 expansion or CPU.
export const STAGED_DIFF_ROW_WEIGHT_LIMIT = 16 * 1024;
export const STAGED_DIFF_TOTAL_WEIGHT_LIMIT = 16 * 1024;

export function buildStagedAuditListDiffSql(where: string): string {
  const columns = ["a.before_json", "a.after_json"];
  const storage = columns.map(col => `(${col} IS NULL OR (typeof(${col}) = 'text' AND instr(CAST(${col} AS BLOB), X'00') = 0))`).join(" AND ");
  const bytes = columns.map(col => `coalesce(length(CAST(${col} AS BLOB)), 0)`).join(" + ");
  const eligible = `weight BETWEEN 128 AND ${STAGED_DIFF_ROW_WEIGHT_LIMIT}`;
  const admitted = `(${eligible} AND cumulative <= ${STAGED_DIFF_TOTAL_WEIGHT_LIMIT})`;
  // Preserve selected metadata and CURRENT's unspecified timestamp ties.
  // Individually ineligible rows contribute zero; among eligible rows the
  // cumulative budget admits only a newest-first prefix. Every rejected
  // row remains present with an explicit unavailable receipt.
  return `WITH selected AS MATERIALIZED (
    SELECT rowid AS rid, row_number() OVER (ORDER BY created_at DESC) AS seq
    FROM audit_logs${where} ORDER BY created_at DESC LIMIT ?
  ), sized AS MATERIALIZED (
    SELECT s.rid, s.seq,
      CASE WHEN a.operation = 'UPDATE' AND ${storage}
      THEN 128 + 6 * (${bytes}) ELSE NULL END AS weight
    FROM selected s CROSS JOIN audit_logs a ON a.rowid = s.rid
  ), budgeted AS MATERIALIZED (
    SELECT rid, seq, weight,
      sum(CASE WHEN ${eligible} THEN weight ELSE 0 END)
        OVER (ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cumulative
    FROM sized
  )
  SELECT ${AUDIT_ROW_COLUMNS},
    CASE WHEN ${admitted} THEN 1 ELSE 0 END AS diff_admitted,
    CASE WHEN ${admitted} THEN a.before_json ELSE NULL END AS diff_before,
    CASE WHEN ${admitted} THEN a.after_json ELSE NULL END AS diff_after
  FROM budgeted b CROSS JOIN audit_logs a ON a.rowid = b.rid ORDER BY b.seq`;
}

type StagedAuditDiffReceipt = {
  diff_admitted: number;
  diff_before: string | null;
  diff_after: string | null;
};
type StagedAuditDiffSummary =
  | { status: "known"; count: number; keys: string[] }
  | { status: "unavailable" };

// Use the exact shared CURRENT algorithm, not stored changed_keys_json,
// SQLite value equality, or canonicalized nested objects. Bodies never
// belong in the public list DTO. Keep unknown distinct from a real empty
// diff; CURRENT's malformed-JSON empty result is preserved when admitted.
export function summarizeStagedAuditListDiff(row: StagedAuditDiffReceipt): StagedAuditDiffSummary {
  try {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return { status: "unavailable" };
    const read = (key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(row, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    };
    if (read("diff_admitted") !== 1) return { status: "unavailable" };
    const before = read("diff_before");
    const after = read("diff_after");
    const encoder = new TextEncoder();
    let weight = 128;
    for (const raw of [before, after]) {
      if (raw === null) continue;
      if (typeof raw !== "string" || raw.includes("\u0000")) return { status: "unavailable" };
      weight += 6 * encoder.encode(raw).length;
      if (weight > STAGED_DIFF_ROW_WEIGHT_LIMIT) return { status: "unavailable" };
    }
    const keys = parseAuditDiff(before as string | null, after as string | null).changedKeys;
    return { status: "known", count: keys.length, keys: keys.slice(0, 6) };
  } catch {
    return { status: "unavailable" };
  }
}


/**
 * Staged compact metadata projection for the first-oversized-row S2 gap.
 * Identity plus verbose metadata use 16 KiB; the staged before/after diff
 * pair uses 16 KiB and the operator join reserves 16 KiB. This 48 KiB
 * allocation is provisional and is not mounted into GET /audit or the DTO.
 */
export const STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT = 8 * 1024;
export const STAGED_AUDIT_METADATA_TOTAL_WEIGHT_LIMIT = 16 * 1024;
export const STAGED_AUDIT_IDENTITY_ROW_WEIGHT_LIMIT = 4 * 1024;
// Conservative local JSON record-shape allowances (keys, fixed scalars,
// null fields, array delimiters). Not a provider wire-size guarantee.
export const STAGED_AUDIT_METADATA_HEADER_WEIGHT = 1024;
const STAGED_AUDIT_METADATA_IDENTITY_OVERHEAD = 1024;
// The composed UNION has every receipt column on every row, including NULLs.
// Reserve for that wider row shape even when diff and metadata are masked.
// This is conservative local JSON allocation, not measured D1 wire bytes.
const STAGED_AUDIT_COMPOSED_ROW_OVERHEAD = 1536;
const STAGED_AUDIT_METADATA_ROW_BUDGET =
  STAGED_AUDIT_METADATA_TOTAL_WEIGHT_LIMIT - STAGED_AUDIT_METADATA_HEADER_WEIGHT;

/** Staged decoded identity guard; the SQL safe-integer preflight remains primary. */
export function isStagedAuditMetadataNumericReceiptSafe(row: unknown): boolean {
  try {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
    const read = (key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(row, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    };
    const safeInteger = (candidate: unknown): candidate is number =>
      typeof candidate === "number" && Number.isSafeInteger(candidate);
    const expiresAt = read("expires_at");
    return safeInteger(read("created_at")) &&
      safeInteger(read("payload_size_bytes")) &&
      (expiresAt === null || safeInteger(expiresAt));
  } catch {
    return false;
  }
}

/** Staged only: decode the exact SQLite bytes, not a provider-replaced TEXT ID.
 * Empty identities cannot be addressed by the row-fenced snapshot reader, so
 * reject them before a list receipt can advertise deferred recovery. A malformed
 * receipt is never a missing actor.
 */
export function decodeStagedAuditMetadataIds(row: unknown): { id: string; actor_user_id: string } | null {
  try {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return null;
    const read = (key: string): unknown => {
      const d = Object.getOwnPropertyDescriptor(row, key);
      return d && "value" in d ? d.value : undefined;
    };
    if (read("kind") !== 1) return null;
    const idHex = read("id_hex"), actorHex = read("actor_user_id_hex");
    // Match the row-fenced reader's upper bound before either hex allocation.
    if (typeof idHex !== "string" || typeof actorHex !== "string" ||
        idHex.length + actorHex.length > STAGED_AUDIT_SNAPSHOT_PIN_ID_BYTES * 2) return null;
    const id = decodeStagedAuditOperatorTextHex(idHex);
    const actor = decodeStagedAuditOperatorTextHex(actorHex);
    if (typeof id !== "string" || typeof actor !== "string" ||
        id.length === 0 || actor.length === 0 ||
        id.includes("\0") || actor.includes("\0")) return null;
    return { id, actor_user_id: actor };
  } catch {
    return null;
  }
}

export function buildStagedAuditListMetadataSql(where: string, composed = false): string {
  const identityOverhead = composed
    ? STAGED_AUDIT_COMPOSED_ROW_OVERHEAD : STAGED_AUDIT_METADATA_IDENTITY_OVERHEAD;
  // Keep the two exact lookup identities ASCII-hex on the provider boundary.
  const hexIdentities = new Set(["a.id", "a.actor_user_id"]);
  const identityColumns = [
    "a.id", "a.table_name", "a.target_id", "a.operation",
    "a.actor_user_id", "a.actor_x_user_id", "a.retention_class",
    "a.restore_strategy", "a.restore_status",
  ];
  // Actor snapshots never cross the provider as TEXT. The list returns only
  // their storage class and raw byte length; detail recovers exact bytes via
  // the bounded, row-identity-fenced hex chunk query below.
  const metadataColumns = [
    "a.changed_keys_json", "a.reason", "a.context",
    "a.restore_unavailable_reason_code", "a.restore_unavailable_message",
  ];
  const nullable = new Set([
    "a.actor_x_user_id", ...metadataColumns,
  ]);
  // The outer raw-byte gate bounds all inputs before any JSON construction.
  // Nested CASE also prevents json_quote from being called on a BLOB or
  // a NUL-bearing value; do not rely on evaluation order of AND operands.
  const safeText = (column: string): string => {
    if (hexIdentities.has(column)) {
      // Raw type/NUL checks are sufficient for ASCII hex transfer; fatal UTF-8
      // validation happens on the decoded receipt, not through SQLite JSON1.
      return "(typeof(" + column + ") = 'text' AND length(CAST(" + column + " AS BLOB)) > 0 AND instr(CAST(" + column + " AS BLOB), X'00') = 0)";
    }
    const valid = "(CASE WHEN typeof(" + column + ") = 'text' THEN " +
      "CASE WHEN instr(CAST(" + column + " AS BLOB), X'00') = 0 THEN " +
      "json_valid(json_quote(" + column + ")) = 1 ELSE 0 END ELSE 0 END)";
    return nullable.has(column) ? "(" + column + " IS NULL OR " + valid + ")" : valid;
  };
  const quoteBytes = (column: string): string =>
    // Sixfold raw bytes covers both ASCII hex and eventual JSON escaping
    // of faithfully decoded text. This is provisional admission, not an ID cap.
    hexIdentities.has(column) ? "(2 + 6 * length(CAST(" + column + " AS BLOB)))" :
      "(CASE WHEN " + column + " IS NULL THEN 4 ELSE " +
      "length(CAST(json_quote(" + column + ") AS BLOB)) END)";
  // D1/Workers exposes SQLite INTEGER values as JavaScript Numbers. Signed 64-bit
  // values outside the safe-integer range can round to a different timestamp or
  // payload size at the provider boundary; reject the identity receipt instead.
  const safeInteger = (column: string): string =>
    "(typeof(" + column + ") = 'integer' AND " + column +
    " BETWEEN -" + Number.MAX_SAFE_INTEGER + " AND " + Number.MAX_SAFE_INTEGER + ")";
  const identityStorage = identityColumns.map(safeText).join(" AND ") +
    " AND " + safeInteger("a.created_at") +
    " AND " + safeInteger("a.payload_size_bytes") +
    " AND (a.expires_at IS NULL OR " + safeInteger("a.expires_at") + ")";
  const metadataStorage = metadataColumns.map(safeText).join(" AND ");
  const identityWeight = identityOverhead + " + " + identityColumns.map(quoteBytes).join(" + ");
  const metadataWeight = "128 + " + metadataColumns.map(quoteBytes).join(" + ");
  // For ordinary faithfully decoded TEXT, JSON quoting adds at least its
  // two quote bytes; NULL is four bytes. This lower bound rejects oversized
  // inputs without constructing even a temporary escaped JSON string.
  const rawQuoteLowerBound = (columns: string[], overhead: number): string =>
    overhead + " + " + columns.map(column =>
      "(CASE WHEN " + column + " IS NULL THEN 4 ELSE " +
      "2 + length(CAST(" + column + " AS BLOB)) END)",
    ).join(" + ");
  const boundedWeight = (
    columns: string[], overhead: number, storage: string,
    quotedWeight: string, limit: number,
  ): string =>
    "CASE WHEN (" + rawQuoteLowerBound(columns, overhead) + ") <= " + limit +
    " THEN CASE WHEN " + storage + " THEN (" + quotedWeight + ")" +
    " ELSE " + (limit + 1) + " END ELSE " + (limit + 1) + " END";
  return [
    "WITH selected AS MATERIALIZED (",
    "  SELECT rowid AS rid, row_number() OVER (ORDER BY created_at DESC) AS seq",
    "  FROM audit_logs" + where + " ORDER BY created_at DESC LIMIT ?",
    "), sized AS MATERIALIZED (",
    "  SELECT s.rid, s.seq,",
    // Preserve the original identity overflow sentinel even if raw bytes
    // fit and JSON escaping expands past the identity limit. The total
    // includes refused identities, so an uncapped weight could otherwise
    // suppress metadata for a previously admitted prefix.
    "    " + boundedWeight(identityColumns, identityOverhead, identityStorage,
      "min((" + identityWeight + "), " + (STAGED_AUDIT_IDENTITY_ROW_WEIGHT_LIMIT + 1) + ")",
      STAGED_AUDIT_IDENTITY_ROW_WEIGHT_LIMIT) + " AS identity_weight",
    "  FROM selected s CROSS JOIN audit_logs a ON a.rowid = s.rid",
    "), budgeted AS MATERIALIZED (",
    "  SELECT rid, seq, identity_weight,",
    "    sum(identity_weight) OVER (ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS identity_cumulative",
    "  FROM sized",
    // Metadata for a rejected identity suffix cannot affect any returned row.
    // Materialize the identity prefix first, then size only those rows.
    "), cutoff AS MATERIALIZED (",
    "  SELECT min(seq) AS seq FROM budgeted WHERE identity_weight > " + STAGED_AUDIT_IDENTITY_ROW_WEIGHT_LIMIT +
      " OR identity_cumulative > " + STAGED_AUDIT_METADATA_ROW_BUDGET,
    "), identity_prefix AS MATERIALIZED (",
    "  SELECT b.rid, b.seq, b.identity_weight FROM budgeted b CROSS JOIN cutoff c",
    "  WHERE b.seq < coalesce(c.seq, 2147483647)",
    "), identity_total AS MATERIALIZED (",
    "  SELECT coalesce(sum(identity_weight), 0) AS weight FROM identity_prefix",
    // Distinct names avoid a second rename of sized/budgeted references
    // when the composed builder prefixes the standalone CTE names.
    "), detail_sizing AS MATERIALIZED (",
    "  SELECT p.*,",
    "    " + boundedWeight(metadataColumns, 128, metadataStorage, metadataWeight,
      STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT) + " AS metadata_weight",
    "  FROM identity_prefix p CROSS JOIN audit_logs a ON a.rowid = p.rid",
    "), detail_budget AS MATERIALIZED (",
    "  SELECT *, sum(CASE WHEN metadata_weight BETWEEN 64 AND " + STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT +
      " THEN metadata_weight ELSE 0 END) OVER (ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS metadata_cumulative",
    "  FROM detail_sizing",
    "), prefix AS MATERIALIZED (",
    "  SELECT b.*, CASE WHEN b.metadata_weight BETWEEN 64 AND " + STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT +
      " AND identity_total.weight + b.metadata_cumulative <= " +
      STAGED_AUDIT_METADATA_ROW_BUDGET + " THEN 1 ELSE 0 END AS metadata_admitted",
    "  FROM detail_budget b CROSS JOIN identity_total",
    "), selected_summary AS MATERIALIZED (",
    "  SELECT count(*) AS selected_count FROM selected",
    "), prefix_summary AS MATERIALIZED (",
    "  SELECT count(*) AS prefix_count,",
    "    coalesce(sum(identity_weight), 0) AS identity_weight_total,",
    "    coalesce(sum(CASE WHEN metadata_admitted = 1 THEN metadata_weight ELSE 0 END), 0) AS metadata_weight_total,",
    "    coalesce(sum(identity_weight + CASE WHEN metadata_admitted = 1 THEN metadata_weight ELSE 0 END), 0) AS transfer_weight",
    "  FROM prefix",
    "), metadata_header AS MATERIALIZED (",
    "  SELECT s.selected_count, c.seq AS identity_cutoff,",
    "    CASE WHEN c.seq = 1 THEN 1 ELSE 0 END AS first_identity_unavailable,",
    "    CASE WHEN s.selected_count > p.prefix_count THEN 1 ELSE 0 END AS truncated,",
    "    p.identity_weight_total, p.metadata_weight_total,",
    "    " + STAGED_AUDIT_METADATA_HEADER_WEIGHT + " + p.transfer_weight AS transfer_weight_total",
    "  FROM selected_summary s CROSS JOIN cutoff c CROSS JOIN prefix_summary p",
    ")",
    "SELECT 0 AS kind, 0 AS seq,",
    "  h.selected_count AS selected_count,",
    "  h.identity_cutoff AS identity_cutoff,",
    "  h.first_identity_unavailable AS first_identity_unavailable,",
    "  h.truncated AS truncated,",
    "  h.identity_weight_total AS identity_weight_total,",
    "  h.metadata_weight_total AS metadata_weight_total,",
    "  h.transfer_weight_total AS transfer_weight_total,",
    "  NULL AS id_hex, NULL AS table_name, NULL AS target_id, NULL AS operation,",
    "  NULL AS actor_user_id_hex, NULL AS actor_x_user_id, NULL AS retention_class,",
    "  NULL AS restore_strategy, NULL AS restore_status, NULL AS payload_size_bytes,",
    "  NULL AS expires_at, NULL AS created_at, NULL AS before_len, NULL AS after_len, NULL AS inverse_len,",
    "  NULL AS changed_keys_json, NULL AS actor_snapshot_storage, NULL AS actor_snapshot_byte_length, NULL AS reason, NULL AS context,",
    "  NULL AS restore_unavailable_reason_code, NULL AS restore_unavailable_message,",
    "  NULL AS details_unavailable, NULL AS identity_weight, NULL AS metadata_weight",
    "FROM metadata_header h",
    "UNION ALL",
    "SELECT 1 AS kind, p.seq, NULL, NULL, NULL, NULL, NULL, NULL, NULL,",
    "  hex(CAST(a.id AS BLOB)), a.table_name, a.target_id, a.operation,",
    "  hex(CAST(a.actor_user_id AS BLOB)), a.actor_x_user_id,",
    "  a.retention_class, a.restore_strategy, a.restore_status, a.payload_size_bytes,",
    "  a.expires_at, a.created_at,",
    "  length(a.before_json) AS before_len, length(a.after_json) AS after_len,",
    "  length(a.inverse_patch_json) AS inverse_len,",
    "  CASE WHEN p.metadata_admitted = 1 THEN a.changed_keys_json ELSE NULL END,",
    "  CASE WHEN a.actor_snapshot_json IS NULL THEN 'null' WHEN typeof(a.actor_snapshot_json) IN ('text','blob') THEN typeof(a.actor_snapshot_json) ELSE 'unsupported' END AS actor_snapshot_storage,",
    "  CASE WHEN typeof(a.actor_snapshot_json) IN ('text','blob') THEN length(CAST(a.actor_snapshot_json AS BLOB)) ELSE NULL END AS actor_snapshot_byte_length,",
    "  CASE WHEN p.metadata_admitted = 1 THEN a.reason ELSE NULL END,",
    "  CASE WHEN p.metadata_admitted = 1 THEN a.context ELSE NULL END,",
    "  CASE WHEN p.metadata_admitted = 1 THEN a.restore_unavailable_reason_code ELSE NULL END,",
    "  CASE WHEN p.metadata_admitted = 1 THEN a.restore_unavailable_message ELSE NULL END,",
    "  CASE WHEN p.metadata_admitted = 1 THEN 0 ELSE 1 END AS details_unavailable,",
    "  p.identity_weight, p.metadata_weight",
    "FROM prefix p CROSS JOIN audit_logs a ON a.rowid = p.rid",
    "ORDER BY kind, seq",
  ].join("\n");
}

// #955 operator projection candidate, NOT mounted into GET /audit.
// Bind exactly one JSON array of prevalidated unique, nonempty, admitted actor
// IDs. The caller still needs a decoded receipt validator and #467 contract.
// A case-insensitive legacy match may have many aliases: probe at most two,
// never choose an arbitrary X name. Ambiguity is not CURRENT last-wins parity.
// No rowids leave SQL. Reserve identities first, then metadata, using 512
// bytes per row/header and six times raw TEXT bytes (conservative JSON size
// under faithful UTF-8 decoding). Row <= 4096, aggregate <= 16384. This can
// truncate identities or mask names; neither means missing. Provider wire,
// invalid UTF-8, combined envelope and Workerd CPU are separate gates.
/**
 * Validate and serialize the bounded actor-ID list before binding it to the
 * staged operator query. Preserve exact IDs: no trimming, case folding or
 * deduplication. A rejected input must not become a successful empty receipt.
 * The 597-byte cap follows the provisional 4 KiB row weight (512 + 6 * bytes);
 * it is not a domain-level limit for stored user IDs.
 */
export const STAGED_AUDIT_OPERATOR_ID_MAX_COUNT = 100;
export const STAGED_AUDIT_OPERATOR_ID_MAX_BYTES = 597;

export type StagedAuditOperatorInputError =
  | "not_array"
  | "too_many"
  | "sparse"
  | "invalid_id"
  | "duplicate_id"
  | "id_too_large"
  | "invalid_input";

export type StagedAuditOperatorInputResult =
  | { ok: true; ids: string[]; json: string }
  | { ok: false; error: StagedAuditOperatorInputError };

function isWellFormedAuditOperatorId(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Return a fresh dense JSON array only after every input ID passes validation.
 * Accessor/sparse slots and proxy traps fail closed; strings are never coerced.
 */
export function prepareStagedAuditOperatorIds(input: unknown): StagedAuditOperatorInputResult {
  try {
    if (!Array.isArray(input)) return { ok: false, error: "not_array" };
    const lengthValue: unknown = Object.getOwnPropertyDescriptor(input, "length")?.value;
    if (typeof lengthValue !== "number" || !Number.isSafeInteger(lengthValue) || lengthValue < 0) {
      return { ok: false, error: "invalid_input" };
    }
    if (lengthValue > STAGED_AUDIT_OPERATOR_ID_MAX_COUNT) return { ok: false, error: "too_many" };

    const encoder = new TextEncoder();
    const seen = new Set<string>();
    const ids: string[] = [];
    for (let index = 0; index < lengthValue; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
      if (!descriptor || !("value" in descriptor)) return { ok: false, error: "sparse" };
      const value: unknown = descriptor.value;
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.includes("\u0000") ||
        !isWellFormedAuditOperatorId(value)
      ) {
        return { ok: false, error: "invalid_id" };
      }
      if (seen.has(value)) return { ok: false, error: "duplicate_id" };
      if (encoder.encode(value).length > STAGED_AUDIT_OPERATOR_ID_MAX_BYTES) {
        return { ok: false, error: "id_too_large" };
      }
      seen.add(value);
      ids.push(value);
    }
    return { ok: true, ids, json: JSON.stringify(ids) };
  } catch {
    return { ok: false, error: "invalid_input" };
  }
}

export type StagedAuditOperatorDecodedFields = {
  state: "known" | "missing_user" | "ambiguous" | "unavailable";
  name: string | null;
  active_x_user_id: string | null;
  x_name: string | null;
};

/**
 * Decode a SQLite hex(CAST(text AS BLOB)) receipt without lossy UTF-8 replacement.
 * undefined means malformed/oversized/unavailable; null is a real SQL NULL.
 */
export function decodeStagedAuditOperatorTextHex(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 8192 || value.length % 2 !== 0 ||
    !/^(?:[0-9a-f]{2})*$/i.test(value)) return undefined;
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Any lossy field makes the entire mutable operator projection unavailable. */
export function decodeStagedAuditOperatorFields(row: unknown): StagedAuditOperatorDecodedFields {
  const unavailable = (): StagedAuditOperatorDecodedFields => ({
    state: "unavailable", name: null, active_x_user_id: null, x_name: null,
  });
  try {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return unavailable();
    const read = (key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(row, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    };
    const state = read("state");
    if (state === "missing_user" || state === "ambiguous" || state === "unavailable") {
      return { state, name: null, active_x_user_id: null, x_name: null };
    }
    if (state !== "known") return unavailable();
    const name = decodeStagedAuditOperatorTextHex(read("name_hex"));
    const activeXId = decodeStagedAuditOperatorTextHex(read("active_x_user_id_hex"));
    const xName = decodeStagedAuditOperatorTextHex(read("x_name_hex"));
    if (name === undefined || activeXId === undefined || xName === undefined) return unavailable();
    if (xName !== null && activeXId === null) return unavailable();
    if ((name !== null && name.includes("\u0000")) ||
        (activeXId !== null && activeXId.includes("\u0000")) ||
        (xName !== null && xName.includes("\u0000"))) {
      return unavailable();
    }
    return { state: "known", name, active_x_user_id: activeXId, x_name: xName };
  } catch {
    return unavailable();
  }
}

export const STAGED_AUDIT_OPERATOR_SQL = `WITH input AS MATERIALIZED (SELECT ? AS ids),
selected AS MATERIALIZED (
  SELECT CAST(j.key AS INTEGER) + 1 AS seq, j.value AS id
  FROM input CROSS JOIN json_each(CASE WHEN json_array_length(ids) <= 100 THEN ids ELSE '[]' END) j
  ORDER BY seq LIMIT 100
), identities AS MATERIALIZED (
  SELECT seq, id, CASE WHEN typeof(id) = 'text' AND length(CAST(id AS BLOB)) > 0
    AND instr(CAST(id AS BLOB), X'00') = 0
    AND 512 + 6 * length(CAST(id AS BLOB)) <= 4096
    THEN 512 + 6 * length(CAST(id AS BLOB)) ELSE 4097 END AS iw
  FROM selected
), ranked AS MATERIALIZED (
  SELECT *, sum(iw) OVER (ORDER BY seq ROWS UNBOUNDED PRECEDING) AS cumulative
  FROM identities
), prefix AS MATERIALIZED (
  SELECT seq, id, iw FROM ranked
  WHERE seq < coalesce((SELECT min(seq) FROM ranked WHERE iw > 4096 OR cumulative > 15872), 101)
), probed AS MATERIALIZED (
  SELECT p.seq, p.id, p.iw, u.rowid AS urid,
    CASE WHEN u.rowid IS NULL OR u.active_x_user_id IS NULL THEN 1
      WHEN typeof(u.active_x_user_id) = 'text' AND length(CAST(u.active_x_user_id AS BLOB)) <= 4096
        AND instr(CAST(u.active_x_user_id AS BLOB), X'00') = 0 THEN 1 ELSE 0 END AS active_ok,
    CASE WHEN typeof(u.active_x_user_id) = 'text' AND length(CAST(u.active_x_user_id AS BLOB)) <= 4096
        AND instr(CAST(u.active_x_user_id AS BLOB), X'00') = 0
      THEN (SELECT json_group_array(rid) FROM (
        SELECT x.rowid AS rid FROM x_users x WHERE lower(x.id) = lower(u.active_x_user_id) LIMIT 2
      )) ELSE '[]' END AS matches
  FROM prefix p LEFT JOIN "user" u ON u.id = p.id
), classified AS MATERIALIZED (
  SELECT p.seq, p.id, p.iw, p.urid, x.rowid AS xrid,
    CASE WHEN p.urid IS NULL THEN 'missing_user'
      WHEN p.active_ok = 0 THEN 'unavailable'
      WHEN json_array_length(p.matches) = 2 THEN 'ambiguous'
      WHEN (u.name IS NULL OR (typeof(u.name) = 'text' AND instr(CAST(u.name AS BLOB), X'00') = 0))
        AND (x.rowid IS NULL OR (typeof(x.id) = 'text' AND length(CAST(x.id AS BLOB)) <= 4096
          AND instr(CAST(x.id AS BLOB), X'00') = 0 AND typeof(x.x_name) = 'text'
          AND instr(CAST(x.x_name AS BLOB), X'00') = 0)) THEN 'known'
      ELSE 'unavailable' END AS state,
    64 + 6 * (coalesce(length(CAST(u.name AS BLOB)), 0)
      + coalesce(length(CAST(u.active_x_user_id AS BLOB)), 0)
      + coalesce(length(CAST(x.x_name AS BLOB)), 0)) AS mw
  FROM probed p LEFT JOIN "user" u ON u.rowid = p.urid
  LEFT JOIN x_users x ON x.rowid = CASE WHEN json_array_length(p.matches) = 1 THEN json_extract(p.matches, '$[0]') END
), budgeted AS MATERIALIZED (
  SELECT *, sum(CASE WHEN state = 'known' AND iw + mw <= 4096 THEN mw ELSE 0 END)
    OVER (ORDER BY seq ROWS UNBOUNDED PRECEDING) AS cumulative_metadata
  FROM classified
), admitted AS MATERIALIZED (
  SELECT *, CASE WHEN state = 'known' AND iw + mw <= 4096
      AND cumulative_metadata + (SELECT coalesce(sum(iw), 0) FROM prefix) <= 15872 THEN 1 ELSE 0 END AS ok
  FROM budgeted
)
SELECT 0 AS kind, 0 AS seq, NULL AS id, NULL AS state, NULL AS name_hex, NULL AS active_x_user_id_hex, NULL AS x_name_hex,
  (SELECT count(*) FROM selected) AS selected_count,
  (SELECT count(*) FROM prefix) AS returned_count,
  CASE WHEN (SELECT json_array_length(ids) FROM input) > 100 THEN 1 ELSE 0 END AS input_overflow,
  CASE WHEN (SELECT json_array_length(ids) FROM input) > 100 OR (SELECT count(*) FROM selected) > (SELECT count(*) FROM prefix) THEN 1 ELSE 0 END AS truncated,
  512 + (SELECT coalesce(sum(iw + CASE WHEN ok = 1 THEN mw ELSE 0 END), 0) FROM admitted) AS transfer_weight_total
UNION ALL
SELECT 1, a.seq, a.id, CASE WHEN a.state = 'known' AND a.ok = 0 THEN 'unavailable' ELSE a.state END,
  CASE WHEN a.ok = 1 AND u.name IS NOT NULL THEN hex(CAST(u.name AS BLOB)) END,
  CASE WHEN a.ok = 1 AND u.active_x_user_id IS NOT NULL THEN hex(CAST(u.active_x_user_id AS BLOB)) END,
  CASE WHEN a.ok = 1 AND x.x_name IS NOT NULL THEN hex(CAST(x.x_name AS BLOB)) END,
  NULL, NULL, NULL, NULL, NULL
FROM admitted a LEFT JOIN "user" u ON u.rowid = a.urid LEFT JOIN x_users x ON x.rowid = a.xrid
ORDER BY kind, seq`;





// #955 U01 composed list receipt candidate. One shared selected CTE feeds
// identity/metadata, before/after diff and actor lookup. This is still staged:
// GET /audit does not call it and no public DTO/route is changed.

// #955 U01 composed list receipt candidate. One shared materialized selection
// feeds identity/metadata, before/after diff and operator lookup. All component
// CTEs are flattened into one WITH clause: nesting independent builders as
// MATERIALIZED subqueries exceeds SQLite parser depth before execution.
// This remains staged; GET /audit and the public DTO do not call it.
export const STAGED_AUDIT_COMPOSED_LIST_TRANSFER_LIMIT = 48 * 1024;

/** Decode the provider-safe hex diff pair before applying CURRENT's exact diff algorithm. */
export function summarizeStagedAuditListDiffHex(row: unknown): StagedAuditDiffSummary {
  const unavailable = (): StagedAuditDiffSummary => ({ status: "unavailable" });
  if (typeof row !== "object" || row === null || Array.isArray(row)) return unavailable();
  const read = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(row, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  if (read("diff_admitted") !== 1) return unavailable();
  const before = decodeStagedAuditOperatorTextHex(read("diff_before_hex"));
  const after = decodeStagedAuditOperatorTextHex(read("diff_after_hex"));
  if (before === undefined || after === undefined) return unavailable();
  return summarizeStagedAuditListDiff({
    diff_admitted: 1,
    diff_before: before,
    diff_after: after,
  });
}


/**
 * Decode the composed one-statement receipt without allowing an invalid
 * identity to turn a selected audit prefix into an apparently complete list.
 * A malformed ID or actor ID cuts the list at that row; later rows are never
 * returned, and operator profiles are restricted to actors in the valid
 * addressable prefix. The transfer weight and source counts describe the
 * original SQL/provider receipt, not the enriched decoded object or HTTP DTO.
 * Inconsistent raw header/row counts, component weight totals or operator ordering fail closed.
 * Weight checks validate the SQL receipt arithmetic, not actual provider wire bytes.
 */
export type StagedAuditComposedListReceipt = {
  status: "available" | "truncated" | "unavailable";
  header: Record<string, unknown> | null;
  rows: Record<string, unknown>[];
  operators: Record<string, unknown>[];
};

const STAGED_AUDIT_COMPOSED_HEADER_FIELDS = [
  "selected_count", "identity_cutoff", "first_identity_unavailable", "metadata_truncated",
  "identity_weight_total", "metadata_weight_total", "metadata_transfer_weight_total",
  "diff_weight_total", "operator_source_count", "operator_selected_count",
  "operator_returned_count", "operator_input_overflow", "operator_truncated",
  "operator_transfer_weight_total", "transfer_weight_total",
];
const STAGED_AUDIT_COMPOSED_AUDIT_FIELDS = [
  "id_hex", "table_name", "target_id", "operation", "actor_user_id_hex",
  "actor_x_user_id", "retention_class", "restore_strategy", "restore_status",
  "payload_size_bytes", "expires_at", "created_at", "before_len", "after_len",
  "inverse_len", "changed_keys_json", "actor_snapshot_storage", "actor_snapshot_byte_length", "reason", "context",
  "restore_unavailable_reason_code", "restore_unavailable_message",
  "details_unavailable", "identity_weight", "metadata_weight",
];
const STAGED_AUDIT_COMPOSED_DIFF_FIELDS = ["diff_admitted", "diff_before_hex", "diff_after_hex"];
const STAGED_AUDIT_COMPOSED_OPERATOR_FIELDS = [
  "operator_id_hex", "operator_state", "operator_name_hex",
  "operator_active_x_user_id_hex", "operator_x_name_hex",
];
const STAGED_AUDIT_COMPOSED_FIELD_GROUPS = [
  STAGED_AUDIT_COMPOSED_HEADER_FIELDS,
  STAGED_AUDIT_COMPOSED_AUDIT_FIELDS,
  STAGED_AUDIT_COMPOSED_DIFF_FIELDS,
  STAGED_AUDIT_COMPOSED_OPERATOR_FIELDS,
];
const STAGED_AUDIT_COMPOSED_COLUMN_COUNT = 2 +
  STAGED_AUDIT_COMPOSED_FIELD_GROUPS.reduce((count, fields) => count + fields.length, 0);

// The three UNION arms share the same fixed columns. Reject unexpected
// properties, non-scalar values and any payload in an inactive NULL arm
// before copying; those bytes are not covered by the SQL reservations.
function copyStagedAuditComposedRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (Object.keys(value).length !== STAGED_AUDIT_COMPOSED_COLUMN_COUNT) return null;
  const kindField = Object.getOwnPropertyDescriptor(value, "kind");
  const seqField = Object.getOwnPropertyDescriptor(value, "seq");
  if (!kindField || !kindField.enumerable || !("value" in kindField) ||
      !seqField || !seqField.enumerable || !("value" in seqField)) return null;
  const kind = kindField.value;
  const seq = seqField.value;
  if ((kind !== 0 && kind !== 1 && kind !== 2) ||
      typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return null;
  const copied = Object.create(null) as Record<string, unknown>;
  copied.kind = kind;
  copied.seq = seq;
  for (const fields of STAGED_AUDIT_COMPOSED_FIELD_GROUPS) {
    const active = fields === STAGED_AUDIT_COMPOSED_HEADER_FIELDS ? kind === 0 :
      fields === STAGED_AUDIT_COMPOSED_OPERATOR_FIELDS ? kind === 2 : kind === 1;
    for (const key of fields) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) return null;
      const scalar = descriptor.value;
      if (scalar !== null && (!active || (typeof scalar !== "string" &&
          (typeof scalar !== "number" || !Number.isFinite(scalar))))) return null;
      copied[key] = scalar;
    }
  }
  return copied;
}

function readStagedAuditComposedValue(row: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(row, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

// This bounds the local serialized raw projection, not the D1 transport
// envelope or the enriched/public HTTP response. Never trust claimed weights
// alone when provider-decoded scalar values can have expanded.
// Count the fixed ASCII JSON keys, colons, commas and object braces once.
// All values are own scalar fields in the copied 50-column projection.
const STAGED_AUDIT_COMPOSED_RECORD_FRAMING_BYTES = 1 +
  ["kind", "seq", ...STAGED_AUDIT_COMPOSED_FIELD_GROUPS.flat()].reduce(
    (sum, field) => sum + JSON.stringify(field).length + 2, 0,
  );

function fitsStagedAuditComposedReceiptBudget(records: readonly Record<string, unknown>[], budget: number): boolean {
  let remaining = budget - 2; // Array brackets.
  if (remaining < 0) return false;
  for (let index = 0; index < records.length; index++) {
    remaining -= STAGED_AUDIT_COMPOSED_RECORD_FRAMING_BYTES + (index === 0 ? 0 : 1);
    if (remaining < 0) return false;
    for (const value of Object.values(records[index]!)) {
      if (value === null) remaining -= 4;
      else if (typeof value === "number") remaining -= String(value).length;
      else if (typeof value === "string") {
        // Every UTF-16 unit requires at least one serialized byte. Reject
        // oversized values before scanning and add the exact JSON premium.
        remaining -= value.length + 2;
        if (remaining < 0) return false;
        // The ordinary ASCII/hex path needs no per-character traversal.
        const first = value.search(/[\x00-\x1f"\\\u0080-\uffff]/);
        if (first >= 0) {
          for (let i = first; i < value.length; i++) {
            const c = value.charCodeAt(i);
            if (c < 32) remaining -= c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 1 : 5;
            else if (c === 34 || c === 92) remaining--;
            else if (c < 128) continue;
            else if (c < 2048) remaining--;
            else if (c >= 0xd800 && c <= 0xdbff) {
              const next = value.charCodeAt(i + 1);
              if (next >= 0xdc00 && next <= 0xdfff) { remaining -= 2; i++; }
              else remaining -= 5;
            } else if (c >= 0xdc00 && c <= 0xdfff) remaining -= 5;
            else remaining -= 2;
            if (remaining < 0) return false;
          }
        }
      } else return false;
      if (remaining < 0) return false;
    }
  }
  return true;
}

function isStagedAuditComposedScalarReceiptSafe(row: Record<string, unknown>): boolean {
  // The metadata SQL emits six required TEXT columns, one nullable identity
  // TEXT column, and three SQLite length() receipts. Do not infer raw SQLite
  // byte counts from provider-decoded TEXT or restrict legacy enum values.
  for (const key of ["table_name", "target_id", "operation", "retention_class",
    "restore_strategy", "restore_status"]) {
    const value = row[key];
    if (typeof value !== "string" || value.includes("\0")) return false;
  }
  for (const key of ["actor_x_user_id", "changed_keys_json", "reason", "context",
    "restore_unavailable_reason_code", "restore_unavailable_message"]) {
    const value = row[key];
    if (value !== null && (typeof value !== "string" || value.includes("\0"))) return false;
  }
  for (const key of ["before_len", "after_len", "inverse_len"]) {
    const value = row[key];
    if (value !== null && (typeof value !== "number" ||
        !Number.isSafeInteger(value) || value < 0)) return false;
  }
  const snapshot = decodeStagedAuditSnapshotReceipt(row);
  return snapshot.status !== "unavailable" || snapshot.reason !== "invalid_receipt";
}

function containsStagedAuditNulHexByte(value: string): boolean {
  // An overlapping pair of zero nibbles is not necessarily a zero byte.
  for (let at = value.indexOf("00"); at !== -1; at = value.indexOf("00", at + 1)) {
    if (at % 2 === 0) return true;
  }
  return false;
}

function readStagedAuditOperatorMetadataWeight(row: Record<string, unknown>): number | null {
  const state = row.operator_state;
  if (state !== "known" && state !== "missing_user" && state !== "ambiguous" &&
      state !== "unavailable") return null;
  // The SQL can resolve an X name only through a non-NULL active X ID.
  if (row.operator_x_name_hex !== null && row.operator_active_x_user_id_hex === null) return null;
  let weight = state === "known" ? 64 : 0;
  for (const field of ["operator_name_hex", "operator_active_x_user_id_hex", "operator_x_name_hex"]) {
    const value = row[field];
    if (value === null) continue;
    if (state !== "known" || typeof value !== "string" || value.length > 8192 ||
        value.length % 2 !== 0 || /[^0-9a-f]/i.test(value) ||
        containsStagedAuditNulHexByte(value)) return null;
    weight += 3 * value.length;
  }
  return weight;
}

export function decodeStagedAuditComposedListReceipt(rawRows: unknown): StagedAuditComposedListReceipt {
  // A rejected provider receipt is not a trusted header, even if only a
  // later component failed. Never forward raw payload or claimed totals.
  const unavailable = (): StagedAuditComposedListReceipt => ({
    status: "unavailable", header: null, rows: [], operators: [],
  });
  const records: Record<string, unknown>[] = [];
  try {
    if (!Array.isArray(rawRows)) return unavailable();
    const lengthDescriptor = Object.getOwnPropertyDescriptor(rawRows, "length");
    const length = lengthDescriptor && "value" in lengthDescriptor ? lengthDescriptor.value : undefined;
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 1 || length > 201) {
      return unavailable();
    }

    for (let index = 0; index < length; index += 1) {
      const slot = Object.getOwnPropertyDescriptor(rawRows, String(index));
      if (!slot || !("value" in slot)) return unavailable();
      const record = copyStagedAuditComposedRecord(slot.value);
      if (!record) return unavailable();
      records.push(record);
    }
  } catch {
    // Untrusted adapter inspection can throw even after a valid header.
    // Discard the complete projection; never return a partially copied receipt.
    return unavailable();
  }

  const header = records[0];
  if (readStagedAuditComposedValue(header, "kind") !== 0 ||
      readStagedAuditComposedValue(header, "seq") !== 0 ||
      records.slice(1).some(row => readStagedAuditComposedValue(row, "kind") === 0)) {
    return unavailable();
  }

  const safeCount = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const flag = (value: unknown): value is number => value === 0 || value === 1;
  const selectedCount = readStagedAuditComposedValue(header, "selected_count");
  const identityCutoff = readStagedAuditComposedValue(header, "identity_cutoff");
  const firstIdentityUnavailable = readStagedAuditComposedValue(header, "first_identity_unavailable");
  const metadataTruncated = readStagedAuditComposedValue(header, "metadata_truncated");
  const operatorSourceCount = readStagedAuditComposedValue(header, "operator_source_count");
  const operatorSelectedCount = readStagedAuditComposedValue(header, "operator_selected_count");
  const operatorReturnedCount = readStagedAuditComposedValue(header, "operator_returned_count");
  const operatorInputOverflow = readStagedAuditComposedValue(header, "operator_input_overflow");
  const operatorTruncated = readStagedAuditComposedValue(header, "operator_truncated");
  const identityWeight = readStagedAuditComposedValue(header, "identity_weight_total");
  const metadataWeight = readStagedAuditComposedValue(header, "metadata_weight_total");
  const metadataTransferWeight = readStagedAuditComposedValue(header, "metadata_transfer_weight_total");
  const diffWeight = readStagedAuditComposedValue(header, "diff_weight_total");
  const operatorTransferWeight = readStagedAuditComposedValue(header, "operator_transfer_weight_total");
  const transferWeight = readStagedAuditComposedValue(header, "transfer_weight_total");
  if (!safeCount(selectedCount) || selectedCount > 100 ||
      !(identityCutoff === null || (safeCount(identityCutoff) && identityCutoff > 0)) ||
      !flag(firstIdentityUnavailable) || !flag(metadataTruncated) ||
      !safeCount(operatorSourceCount) || !safeCount(operatorSelectedCount) ||
      !safeCount(operatorReturnedCount) || !flag(operatorInputOverflow) ||
      !flag(operatorTruncated) ||
      !safeCount(identityWeight) || !safeCount(metadataWeight) ||
      !safeCount(metadataTransferWeight) ||
      metadataTransferWeight > STAGED_AUDIT_METADATA_TOTAL_WEIGHT_LIMIT ||
      metadataTransferWeight !== STAGED_AUDIT_METADATA_HEADER_WEIGHT + identityWeight + metadataWeight ||
      !safeCount(diffWeight) || diffWeight > STAGED_DIFF_TOTAL_WEIGHT_LIMIT ||
      !safeCount(operatorTransferWeight) || operatorTransferWeight < 1024 || operatorTransferWeight > 16 * 1024 ||
      !safeCount(transferWeight) || transferWeight > STAGED_AUDIT_COMPOSED_LIST_TRANSFER_LIMIT ||
      transferWeight !== metadataTransferWeight + diffWeight + operatorTransferWeight) {
    return unavailable();
  }

  if (!fitsStagedAuditComposedReceiptBudget(records, transferWeight)) return unavailable();

  const auditRows: Record<string, unknown>[] = [];
  const operatorRows: Record<string, unknown>[] = [];
  let phase = 0;
  for (const record of records.slice(1)) {
    const kind = readStagedAuditComposedValue(record, "kind");
    if (kind === 1 && phase <= 1) {
      phase = 1;
      auditRows.push(record);
    } else if (kind === 2) {
      phase = 2;
      operatorRows.push(record);
    } else {
      return unavailable();
    }
  }
  if (auditRows.length > selectedCount || operatorRows.length !== operatorReturnedCount) {
    return unavailable();
  }
  // SQL returns an exact contiguous prefix. A missing row cannot be explained
  // by an arbitrary cutoff or a contradictory first-unavailable flag.
  const expectedCutoff = auditRows.length < selectedCount ? auditRows.length + 1 : null;
  if (identityCutoff !== expectedCutoff ||
      firstIdentityUnavailable !== Number(expectedCutoff === 1) ||
      metadataTruncated !== Number(expectedCutoff !== null)) return unavailable();

  // Reconcile the SQL's metadata reservation against the returned prefix.
  // Refused metadata can carry a weight above the row cap; it contributes
  // zero to the cumulative eligible weight and must have masked fields.
  // Do not re-encode provider TEXT to infer its original SQLite byte count.
  let receivedIdentityWeight = 0;
  let receivedMetadataWeight = 0;
  let eligibleMetadataWeight = 0;
  for (const row of auditRows) {
    if (!isStagedAuditComposedScalarReceiptSafe(row)) return unavailable();
    const identity = readStagedAuditComposedValue(row, "identity_weight");
    const metadata = readStagedAuditComposedValue(row, "metadata_weight");
    const detailsUnavailable = readStagedAuditComposedValue(row, "details_unavailable");
    if (!safeCount(identity) ||
        identity < STAGED_AUDIT_COMPOSED_ROW_OVERHEAD ||
        identity > STAGED_AUDIT_IDENTITY_ROW_WEIGHT_LIMIT ||
        !safeCount(metadata) || metadata < 64 || !flag(detailsUnavailable)) {
      return unavailable();
    }
    // The two raw hex identities account for six times their original
    // bytes, plus two quotes each. Provider TEXT expansion is not used
    // for this lower bound. An understated reservation is contradictory,
    // not an addressable row or a legitimate truncated prefix.
    const idHex = readStagedAuditComposedValue(row, "id_hex");
    const actorHex = readStagedAuditComposedValue(row, "actor_user_id_hex");
    if (typeof idHex === "string" && typeof actorHex === "string" &&
        STAGED_AUDIT_COMPOSED_ROW_OVERHEAD + 4 + 3 * (idHex.length + actorHex.length) > identity) {
      return unavailable();
    }
    receivedIdentityWeight += identity;
    if (receivedIdentityWeight > identityWeight) return unavailable();
    const eligible = metadata <= STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT;
    if (eligible) eligibleMetadataWeight += metadata;
    const admitted = eligible &&
      identityWeight + eligibleMetadataWeight <= STAGED_AUDIT_METADATA_ROW_BUDGET;
    if (detailsUnavailable !== Number(!admitted)) return unavailable();
    for (const field of [
      "changed_keys_json", "reason", "context",
      "restore_unavailable_reason_code", "restore_unavailable_message",
    ]) {
      const value = readStagedAuditComposedValue(row, field);
      if (value !== null && (!admitted || typeof value !== "string")) return unavailable();
    }
    if (admitted) {
      receivedMetadataWeight += metadata;
      if (receivedMetadataWeight > metadataWeight) return unavailable();
    }
  }
  if (receivedIdentityWeight !== identityWeight || receivedMetadataWeight !== metadataWeight) {
    return unavailable();
  }

  // The composed diff CTE is restricted to the same admitted prefix. Its
  // reservation is exactly 128 + 3 times the ASCII-hex length per admitted
  // row, including an admitted pair of SQL NULLs. Reject contradictory raw
  // receipts before decoding identities or JSON; malformed UTF-8 bytes are
  // still valid hex and remain the summary decoder's responsibility.
  let receivedDiffWeight = 0;
  for (const row of auditRows) {
    const admitted = readStagedAuditComposedValue(row, "diff_admitted");
    const before = readStagedAuditComposedValue(row, "diff_before_hex");
    const after = readStagedAuditComposedValue(row, "diff_after_hex");
    if (admitted === 0) {
      if (before !== null || after !== null) return unavailable();
      continue;
    }
    if (admitted !== 1 || readStagedAuditComposedValue(row, "operation") !== "UPDATE") {
      return unavailable();
    }
    function validateDiffHexLength(value: unknown, sqliteLength: unknown): number | null {
      if (value === null) return sqliteLength === null ? 0 : null;
      if (typeof value !== "string" || sqliteLength === null ||
          value.length > Math.floor((STAGED_DIFF_ROW_WEIGHT_LIMIT - 128) / 3) ||
          value.length % 2 !== 0 || /[^0-9a-f]/i.test(value)) return null;
      // The source SQL admits only NUL-free TEXT.
      if (containsStagedAuditNulHexByte(value)) return null;
      // SQLite length(TEXT) counts characters, not raw UTF-8 bytes.
      // Match NULL/empty exactly; avoid interpreting malformed UTF-8 here.
      if ((value.length === 0) !== (sqliteLength === 0)) return null;
      return value.length;
    }
    const beforeLength = validateDiffHexLength(before, readStagedAuditComposedValue(row, "before_len"));
    const afterLength = validateDiffHexLength(after, readStagedAuditComposedValue(row, "after_len"));
    if (beforeLength === null || afterLength === null) return unavailable();
    const weight = 128 + 3 * (beforeLength + afterLength);
    if (weight > STAGED_DIFF_ROW_WEIGHT_LIMIT) return unavailable();
    receivedDiffWeight += weight;
    if (receivedDiffWeight > diffWeight) return unavailable();
  }
  if (receivedDiffWeight !== diffWeight) return unavailable();

  // The raw operator source is the first-occurrence order of distinct actor
  // bytes in the SQL-admitted audit prefix. Compare hex before UTF-8 decoding:
  // malformed bytes can be a real stored identity, but never an addressable one.
  const rawActorIds = new Set<string>();
  for (let index = 0; index < auditRows.length; index += 1) {
    const row = auditRows[index];
    if (readStagedAuditComposedValue(row, "seq") !== index + 1) return unavailable();
    const actorHex = readStagedAuditComposedValue(row, "actor_user_id_hex");
    if (typeof actorHex !== "string" || actorHex.length === 0 || actorHex.length > 8192 ||
        actorHex.length % 2 !== 0 || /[^0-9a-f]/i.test(actorHex)) return unavailable();
    rawActorIds.add(actorHex.toUpperCase());
  }
  const rawActorKeys = [...rawActorIds];
  if (operatorSourceCount !== rawActorKeys.length ||
      operatorSelectedCount !== Math.min(operatorSourceCount, 100) ||
      operatorReturnedCount > operatorSelectedCount ||
      operatorInputOverflow !== Number(operatorSourceCount > 100) ||
      operatorTruncated !== Number(operatorSourceCount > 100 || operatorReturnedCount < operatorSelectedCount)) {
    return unavailable();
  }
  // Reconstruct the operator identity prefix and exact component reservation
  // from the same ASCII-hex fields emitted by the composed SQL. Do not decode
  // UTF-8 here: malformed stored bytes must retain their raw receipt weight.
  let operatorPrefixCount = 0;
  let operatorIdentityWeight = 0;
  for (const actorHex of rawActorKeys.slice(0, operatorSelectedCount)) {
    const weight = STAGED_AUDIT_COMPOSED_ROW_OVERHEAD + 3 * actorHex.length;
    if (weight > 4096 || operatorIdentityWeight + weight > 15360) break;
    operatorIdentityWeight += weight;
    operatorPrefixCount += 1;
  }
  if (operatorReturnedCount !== operatorPrefixCount) return unavailable();
  let receivedOperatorWeight = 1024 + operatorIdentityWeight;
  for (let index = 0; index < operatorRows.length; index += 1) {
    const row = operatorRows[index];
    const actorHex = readStagedAuditComposedValue(row, "operator_id_hex");
    if (readStagedAuditComposedValue(row, "seq") !== index + 1 ||
        typeof actorHex !== "string" || actorHex.length !== rawActorKeys[index]?.length ||
        actorHex.toUpperCase() !== rawActorKeys[index]) return unavailable();
    const metadataWeight = readStagedAuditOperatorMetadataWeight(row);
    if (metadataWeight === null ||
        STAGED_AUDIT_COMPOSED_ROW_OVERHEAD + 3 * actorHex.length + metadataWeight > 4096) {
      return unavailable();
    }
    receivedOperatorWeight += metadataWeight;
  }
  if (receivedOperatorWeight !== operatorTransferWeight) return unavailable();

  const addressableActorIds = new Set<string>();
  const addressableAuditIds = new Set<string>();
  const decodedRows: Record<string, unknown>[] = [];
  let firstUnaddressableSeq: number | null = null;
  for (const row of auditRows) {
    const seq = readStagedAuditComposedValue(row, "seq");
    const ids = decodeStagedAuditMetadataIds(row);
    if (!safeCount(seq) || seq < 1 || !ids ||
        !isStagedAuditMetadataNumericReceiptSafe(row) || addressableAuditIds.has(ids.id)) {
      firstUnaddressableSeq = safeCount(seq) && seq > 0 ? seq : decodedRows.length + 1;
      break;
    }
    addressableActorIds.add(ids.actor_user_id);
    addressableAuditIds.add(ids.id);
    decodedRows.push({ ...row, ...ids });
  }

  const decodedOperators: Record<string, unknown>[] = [];
  const seenOperatorIds = new Set<string>();
  let operatorRowsDropped = false;
  for (const row of operatorRows) {
    const id = decodeStagedAuditOperatorTextHex(readStagedAuditComposedValue(row, "operator_id_hex"));
    if (typeof id !== "string" || !addressableActorIds.has(id) || seenOperatorIds.has(id)) {
      operatorRowsDropped = true;
      continue;
    }
    seenOperatorIds.add(id);
    decodedOperators.push({ ...row, id });
  }

  const decodedHeader: Record<string, unknown> = { ...header };
  if (firstUnaddressableSeq !== null) {
    const priorCutoff = identityCutoff as number | null;
    decodedHeader.identity_cutoff = priorCutoff === null
      ? firstUnaddressableSeq
      : Math.min(priorCutoff, firstUnaddressableSeq);
    decodedHeader.first_identity_unavailable =
      firstIdentityUnavailable === 1 || firstUnaddressableSeq === 1 ? 1 : 0;
    decodedHeader.metadata_truncated = 1;
  }
  if (operatorRowsDropped || decodedOperators.length !== operatorRows.length) {
    decodedHeader.operator_truncated = 1;
  }
  decodedHeader.operator_returned_count = decodedOperators.length;

  const truncated = decodedHeader.metadata_truncated === 1 || decodedHeader.operator_truncated === 1;
  return {
    status: truncated ? "truncated" : "available",
    header: decodedHeader,
    rows: decodedRows,
    operators: decodedOperators,
  };
}

type StagedSqlCte = { name: string; body: string };
type StagedSqlWith = { ctes: StagedSqlCte[]; select: string };

/** Parse only the generated fixed-shape WITH clauses above; never request SQL. */
function splitStagedSqlWith(source: string, label: string): StagedSqlWith {
  const sql = source.trim();
  if (!/^WITH\b/i.test(sql)) throw new Error("staged audit WITH clause missing: " + label);
  let cursor = 4;
  const skipSpace = () => {
    while (cursor < sql.length && /\s/.test(sql[cursor] ?? "")) cursor += 1;
  };
  const readWord = (): string => {
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(cursor));
    if (!match) throw new Error("staged audit CTE name missing: " + label);
    cursor += match[0].length;
    return match[0];
  };
  const ctes: StagedSqlCte[] = [];
  for (;;) {
    skipSpace();
    const name = readWord();
    skipSpace();
    if (!/^AS\b/i.test(sql.slice(cursor))) {
      throw new Error("staged audit CTE AS missing: " + label + "/" + name);
    }
    cursor += 2;
    skipSpace();
    if (/^NOT\s+MATERIALIZED\b/i.test(sql.slice(cursor))) {
      cursor += "NOT MATERIALIZED".length;
      skipSpace();
    } else if (/^MATERIALIZED\b/i.test(sql.slice(cursor))) {
      cursor += "MATERIALIZED".length;
      skipSpace();
    }
    if (sql[cursor] !== "(") throw new Error("staged audit CTE body missing: " + label + "/" + name);
    cursor += 1;
    const bodyStart = cursor;
    let depth = 1;
    let quote: string | null = null;
    while (cursor < sql.length && depth > 0) {
      const char = sql[cursor] ?? "";
      if (quote !== null) {
        if (char === quote) {
          if (sql[cursor + 1] === quote) cursor += 2;
          else { quote = null; cursor += 1; }
        } else cursor += 1;
        continue;
      }
      if (char === "'" || char === "\"" || char.charCodeAt(0) === 96) {
        quote = char;
        cursor += 1;
      } else if (char === "(") {
        depth += 1;
        cursor += 1;
      } else if (char === ")") {
        depth -= 1;
        if (depth > 0) cursor += 1;
      } else {
        cursor += 1;
      }
    }
    if (depth !== 0) throw new Error("staged audit CTE parentheses unbalanced: " + label + "/" + name);
    const body = sql.slice(bodyStart, cursor);
    cursor += 1;
    ctes.push({ name, body });
    skipSpace();
    if (sql[cursor] === ",") {
      cursor += 1;
      continue;
    }
    const select = sql.slice(cursor).trim();
    if (!/^SELECT\b/i.test(select)) throw new Error("staged audit final SELECT missing: " + label);
    return { ctes, select };
  }
}

function renameStagedSqlCtes(
  parsed: StagedSqlWith,
  prefix: string,
  preserve: readonly string[] = [],
): StagedSqlWith {
  const preserved = new Set(preserve);
  const mapping = new Map(parsed.ctes
    .filter(cte => !preserved.has(cte.name))
    .map(cte => [cte.name, prefix + cte.name]));
  const rename = (source: string): string => {
    let result = source;
    for (const [name, replacement] of mapping) {
      result = result.replace(new RegExp("\\b" + name + "\\b", "g"), replacement);
    }
    return result;
  };
  return {
    ctes: parsed.ctes
      .filter(cte => !preserved.has(cte.name))
      .map(cte => ({ name: mapping.get(cte.name)!, body: rename(cte.body) })),
    select: rename(parsed.select),
  };
}

function renderStagedSqlCte(cte: StagedSqlCte): string {
  return cte.name + " AS MATERIALIZED (\n" + cte.body + "\n)";
}

/**
 * Compose the staged identity/metadata, diff and operator projections into one
 * SQLite statement. Only the shared selected CTE owns the request filter/limit;
 * all row joins are statement-local and no rowid/cursor leaves SQL.
 *
 * The result is a typed three-kind receipt: 0=header, 1=audit row, 2=operator.
 * Before/after bodies cross the provider boundary as ASCII hex only. Combined
 * conservative allocations are 16 KiB metadata + 16 KiB diff + 16 KiB operator.
 * This is a local/adaptor budget, not actual Cloudflare D1 wire or Workerd proof.
 */
function buildStagedAuditListComposedSqlTemplate(): { beforeWhere: string; afterWhere: string } {
  const replaceOnce = (source: string, before: string, after: string, label: string): string => {
    const index = source.indexOf(before);
    if (index < 0 || source.indexOf(before, index + before.length) >= 0) {
      throw new Error("staged audit composition marker mismatch: " + label);
    }
    return source.slice(0, index) + after + source.slice(index + before.length);
  };

  const metadataParsed = splitStagedSqlWith(buildStagedAuditListMetadataSql("", true), "metadata");
  const metadata = renameStagedSqlCtes(metadataParsed, "metadata_", ["selected"]);
  const diffParsed = splitStagedSqlWith(buildStagedAuditListDiffSql(""), "diff");
  const diff = renameStagedSqlCtes(diffParsed, "diff_", ["selected"]);
  // Only rows in the identity-admitted prefix can reach the result. The
  // discarded suffix cannot affect an earlier row's cumulative diff weight.
  // Scope sizing, hex materialization and diff totals to this same prefix;
  // keep the standalone diff builder and the original request filter intact.
  const diffSized = diff.ctes.find(cte => cte.name === "diff_sized");
  if (!diffSized) throw new Error("staged audit composition diff_sized missing");
  diffSized.body = replaceOnce(
    diffSized.body,
    "FROM selected s CROSS JOIN audit_logs a ON a.rowid = s.rid",
    "FROM metadata_prefix s CROSS JOIN audit_logs a ON a.rowid = s.rid",
    "composed diff admitted prefix",
  );
  // The composed consumer needs only the audit identity and admitted byte pair.
  // Do not materialize the standalone builder's unrelated verbose audit columns.
  diff.select = replaceOnce(
    diff.select,
    "SELECT " + AUDIT_ROW_COLUMNS + ",",
    "SELECT hex(CAST(a.id AS BLOB)) AS id_hex,",
    "narrow composed diff projection",
  );
  diff.select = replaceOnce(
    diff.select,
    "THEN a.before_json ELSE NULL END AS diff_before",
    "AND a.before_json IS NOT NULL THEN hex(CAST(a.before_json AS BLOB)) ELSE NULL END AS diff_before_hex",
    "hex composed before diff",
  );
  diff.select = replaceOnce(
    diff.select,
    "THEN a.after_json ELSE NULL END AS diff_after",
    "AND a.after_json IS NOT NULL THEN hex(CAST(a.after_json AS BLOB)) ELSE NULL END AS diff_after_hex",
    "hex composed after diff",
  );

  // Build operator profiles directly from the admitted audit prefix. The
  // standalone JSON-input pipeline adds nested json_each/aggregate subqueries
  // that exceed SQLite's depth limit when composed with metadata and diff.
  const operatorCtes = [
    [
      "operator_actor_rows AS MATERIALIZED (",
      "  SELECT hex(CAST(a.actor_user_id AS BLOB)) AS id_hex,",
      "    min(p.seq) AS first_seq, min(p.rid) AS first_rid",
      "  FROM metadata_prefix p CROSS JOIN audit_logs a ON a.rowid = p.rid",
      "  GROUP BY hex(CAST(a.actor_user_id AS BLOB))",
      ")"
    ].join("\n"),
    [
      "operator_ids AS MATERIALIZED (",
      "  SELECT id_hex, first_seq, first_rid",
      "  FROM operator_actor_rows ORDER BY first_seq LIMIT 101",
      ")"
    ].join("\n"),
    [
      "operator_selected AS MATERIALIZED (",
      "  SELECT i.id_hex, a.actor_user_id,",
      "    row_number() OVER (ORDER BY i.first_seq) AS seq",
      "  FROM operator_ids i CROSS JOIN audit_logs a ON a.rowid = i.first_rid",
      "  ORDER BY i.first_seq LIMIT 100",
      ")"
    ].join("\n"),
    [
      "operator_identity AS MATERIALIZED (",
      "  SELECT actor_user_id, id_hex, seq,",
      "    CASE WHEN typeof(id_hex) = 'text' AND length(id_hex) > 0 AND length(id_hex) % 2 = 0",
      "      AND id_hex NOT GLOB '*[^0-9A-Fa-f]*' AND " + STAGED_AUDIT_COMPOSED_ROW_OVERHEAD + " + 3 * length(id_hex) <= 4096",
      "      THEN " + STAGED_AUDIT_COMPOSED_ROW_OVERHEAD + " + 3 * length(id_hex) ELSE 4097 END AS iw,",
      "    sum(CASE WHEN typeof(id_hex) = 'text' AND length(id_hex) > 0 AND length(id_hex) % 2 = 0",
      "      AND id_hex NOT GLOB '*[^0-9A-Fa-f]*' AND " + STAGED_AUDIT_COMPOSED_ROW_OVERHEAD + " + 3 * length(id_hex) <= 4096",
      "      THEN " + STAGED_AUDIT_COMPOSED_ROW_OVERHEAD + " + 3 * length(id_hex) ELSE 4097 END)",
      "      OVER (ORDER BY seq ROWS UNBOUNDED PRECEDING) AS cumulative",
      "  FROM operator_selected",
      ")"
    ].join("\n"),
    [
      "operator_cutoff AS MATERIALIZED (",
      "  SELECT coalesce(min(CASE WHEN iw > 4096 OR cumulative > 15360 THEN seq END), 101) AS cutoff_seq",
      "  FROM operator_identity",
      ")"
    ].join("\n"),
    [
      "operator_prefix AS MATERIALIZED (",
      "  SELECT i.*, sum(iw) OVER () AS total_iw",
      "  FROM operator_identity i CROSS JOIN operator_cutoff c",
      "  WHERE i.seq < c.cutoff_seq",
      ")"
    ].join("\n"),
    [
      "operator_user_probe AS MATERIALIZED (",
      "  SELECT p.seq, p.id_hex, p.iw, p.total_iw,",
      "    u.rowid AS user_rowid, u.name AS user_name, u.active_x_user_id,",
      "    CASE WHEN typeof(u.active_x_user_id) = 'text'",
      "        AND length(CAST(u.active_x_user_id AS BLOB)) <= 4096",
      "        AND instr(CAST(u.active_x_user_id AS BLOB), X'00') = 0",
      "      THEN (SELECT x2.rowid FROM x_users x2",
      "        WHERE lower(x2.id) = lower(u.active_x_user_id) LIMIT 1)",
      "      ELSE NULL END AS x_rowid,",
      "    CASE WHEN typeof(u.active_x_user_id) = 'text'",
      "        AND length(CAST(u.active_x_user_id AS BLOB)) <= 4096",
      "        AND instr(CAST(u.active_x_user_id AS BLOB), X'00') = 0",
      "      THEN EXISTS (SELECT 1 FROM x_users x2",
      "        WHERE lower(x2.id) = lower(u.active_x_user_id) LIMIT 1 OFFSET 1)",
      "      ELSE 0 END AS x_second_match",
      "  FROM operator_prefix p",
      "  LEFT JOIN \"user\" u ON u.id = p.actor_user_id",
      ")"
    ].join("\n"),
    [
      "operator_profiles AS MATERIALIZED (",
      "  SELECT p.seq, p.id_hex, p.iw, p.total_iw,",
      "    CASE WHEN p.user_rowid IS NULL THEN 'missing_user'",
      "      WHEN p.active_x_user_id IS NOT NULL AND NOT (",
      "        typeof(p.active_x_user_id) = 'text'",
      "        AND length(CAST(p.active_x_user_id AS BLOB)) <= 4096",
      "        AND instr(CAST(p.active_x_user_id AS BLOB), X'00') = 0",
      "      ) THEN 'unavailable'",
      "      WHEN p.x_second_match = 1 THEN 'ambiguous'",
      "      WHEN (p.user_name IS NULL OR (typeof(p.user_name) = 'text'",
      "        AND instr(CAST(p.user_name AS BLOB), X'00') = 0))",
      "        AND (x.rowid IS NULL OR (typeof(x.id) = 'text'",
      "          AND length(CAST(x.id AS BLOB)) <= 4096",
      "          AND instr(CAST(x.id AS BLOB), X'00') = 0",
      "          AND typeof(x.x_name) = 'text'",
      "          AND instr(CAST(x.x_name AS BLOB), X'00') = 0))",
      "        THEN 'known' ELSE 'unavailable' END AS state,",
      "    64 + 6 * (coalesce(length(CAST(p.user_name AS BLOB)), 0)",
      "      + coalesce(length(CAST(p.active_x_user_id AS BLOB)), 0)",
      "      + coalesce(length(CAST(x.x_name AS BLOB)), 0)) AS mw,",
      "    p.user_name AS name, p.active_x_user_id, x.x_name",
      "  FROM operator_user_probe p LEFT JOIN x_users x ON x.rowid = p.x_rowid",
      ")"
    ].join("\n"),
    [
      "operator_budgeted AS MATERIALIZED (",
      "  SELECT *, sum(CASE WHEN state = 'known' AND iw + mw <= 4096 THEN mw ELSE 0 END)",
      "    OVER (ORDER BY seq ROWS UNBOUNDED PRECEDING) AS cumulative_metadata",
      "  FROM operator_profiles",
      ")"
    ].join("\n"),
    [
      "operator_admitted AS MATERIALIZED (",
      "  SELECT *, CASE WHEN state = 'known' AND iw + mw <= 4096",
      "      AND cumulative_metadata + total_iw <= 15360 THEN 1 ELSE 0 END AS ok",
      "  FROM operator_budgeted",
      ")"
    ].join("\n"),
    [
      "operator_source AS MATERIALIZED (",
      "  SELECT count(*) AS operator_source_count FROM operator_actor_rows",
      ")"
    ].join("\n"),
    [
      "operator_prefix_summary AS MATERIALIZED (",
      "  SELECT count(*) AS returned_count FROM operator_prefix",
      ")"
    ].join("\n"),
    [
      "operator_admitted_summary AS MATERIALIZED (",
      "  SELECT 1024 + coalesce(sum(iw + CASE WHEN ok = 1 THEN mw ELSE 0 END), 0) AS transfer_weight_total",
      "  FROM operator_admitted",
      ")"
    ].join("\n"),
    [
      "operator_summary AS MATERIALIZED (",
      "  SELECT",
      "    CASE WHEN s.operator_source_count > 100 THEN 100 ELSE s.operator_source_count END AS selected_count,",
      "    p.returned_count AS returned_count,",
      "    CASE WHEN s.operator_source_count > 100 THEN 1 ELSE 0 END AS input_overflow,",
      "    CASE WHEN s.operator_source_count > 100 OR",
      "      (CASE WHEN s.operator_source_count > 100 THEN 100 ELSE s.operator_source_count END) > p.returned_count",
      "      THEN 1 ELSE 0 END AS truncated,",
      "    a.transfer_weight_total AS transfer_weight_total",
      "  FROM operator_source s CROSS JOIN operator_prefix_summary p CROSS JOIN operator_admitted_summary a",
      ")"
    ].join("\n"),
  ];
  const operatorRows = [
    "operator_rows AS MATERIALIZED (",
    "  SELECT 0 AS kind, 0 AS seq, NULL AS id, NULL AS state,",
    "    NULL AS name_hex, NULL AS active_x_user_id_hex, NULL AS x_name_hex,",
    "    s.selected_count AS selected_count,",
    "    s.returned_count AS returned_count,",
    "    s.input_overflow AS input_overflow,",
    "    s.truncated AS truncated,",
    "    s.transfer_weight_total AS transfer_weight_total",
    "  FROM operator_summary s",
    "  UNION ALL",
    "  SELECT 1, a.seq, a.id_hex,",
    "    CASE WHEN a.state = 'known' AND a.ok = 0 THEN 'unavailable' ELSE a.state END,",
    "    CASE WHEN a.ok = 1 AND a.name IS NOT NULL THEN hex(CAST(a.name AS BLOB)) END,",
    "    CASE WHEN a.ok = 1 AND a.active_x_user_id IS NOT NULL THEN hex(CAST(a.active_x_user_id AS BLOB)) END,",
    "    CASE WHEN a.ok = 1 AND a.x_name IS NOT NULL THEN hex(CAST(a.x_name AS BLOB)) END,",
    "    NULL, NULL, NULL, NULL, NULL",
    "  FROM operator_admitted a",
    ")"
  ].join("\n");
  const headerFields = STAGED_AUDIT_COMPOSED_HEADER_FIELDS;
  const auditFields = STAGED_AUDIT_COMPOSED_AUDIT_FIELDS;
  const diffFields = STAGED_AUDIT_COMPOSED_DIFF_FIELDS;
  const operatorFields = STAGED_AUDIT_COMPOSED_OPERATOR_FIELDS;
  const nullFields = (fields: string[]): string =>
    fields.map(field => "NULL AS " + field).join(",\n  ");

  // Aggregate each component once, then combine header rows with joins rather
  // than repeating scalar subqueries over already-composed CTEs.
  const diffTotals = [
    "diff_totals AS MATERIALIZED (",
    "  SELECT coalesce(sum(CASE WHEN diff_admitted = 1 THEN 128 + 3 * (",
    "    coalesce(length(CAST(diff_before_hex AS BLOB)), 0) +",
    "    coalesce(length(CAST(diff_after_hex AS BLOB)), 0)) ELSE 0 END), 0) AS diff_weight_total",
    "  FROM diff",
    ")",
  ].join("\n");
  const header = [
    "header AS MATERIALIZED (",
    "  SELECT",
    "    m.selected_count AS selected_count,",
    "    m.identity_cutoff AS identity_cutoff,",
    "    m.first_identity_unavailable AS first_identity_unavailable,",
    "    m.truncated AS metadata_truncated,",
    "    m.identity_weight_total AS identity_weight_total,",
    "    m.metadata_weight_total AS metadata_weight_total,",
    "    m.transfer_weight_total AS metadata_transfer_weight_total,",
    "    d.diff_weight_total AS diff_weight_total,",
    "    s.operator_source_count AS operator_source_count,",
    "    o.selected_count AS operator_selected_count,",
    "    o.returned_count AS operator_returned_count,",
    "    o.input_overflow AS operator_input_overflow,",
    "    o.truncated AS operator_truncated,",
    "    o.transfer_weight_total AS operator_transfer_weight_total,",
    "    CASE WHEN m.transfer_weight_total + d.diff_weight_total + o.transfer_weight_total <= " +
      STAGED_AUDIT_COMPOSED_LIST_TRANSFER_LIMIT +
      " THEN m.transfer_weight_total + d.diff_weight_total + o.transfer_weight_total ELSE " +
      (STAGED_AUDIT_COMPOSED_LIST_TRANSFER_LIMIT + 1) + " END AS transfer_weight_total",
    "  FROM metadata m CROSS JOIN operator_rows o CROSS JOIN diff_totals d CROSS JOIN operator_source s",
    "  WHERE m.kind = 0 AND o.kind = 0",
    ")",
  ].join("\n");
  const headerSelect = [
    "h.selected_count AS selected_count",
    "h.identity_cutoff AS identity_cutoff",
    "h.first_identity_unavailable AS first_identity_unavailable",
    "h.metadata_truncated AS metadata_truncated",
    "h.identity_weight_total AS identity_weight_total",
    "h.metadata_weight_total AS metadata_weight_total",
    "h.metadata_transfer_weight_total AS metadata_transfer_weight_total",
    "h.diff_weight_total AS diff_weight_total",
    "h.operator_source_count AS operator_source_count",
    "h.operator_selected_count AS operator_selected_count",
    "h.operator_returned_count AS operator_returned_count",
    "h.operator_input_overflow AS operator_input_overflow",
    "h.operator_truncated AS operator_truncated",
    "h.operator_transfer_weight_total AS operator_transfer_weight_total",
    "h.transfer_weight_total AS transfer_weight_total",
  ];

  const auditSelect = [
    "m.id_hex AS id_hex",
    "m.table_name AS table_name",
    "m.target_id AS target_id",
    "m.operation AS operation",
    "m.actor_user_id_hex AS actor_user_id_hex",
    "m.actor_x_user_id AS actor_x_user_id",
    "m.retention_class AS retention_class",
    "m.restore_strategy AS restore_strategy",
    "m.restore_status AS restore_status",
    "m.payload_size_bytes AS payload_size_bytes",
    "m.expires_at AS expires_at",
    "m.created_at AS created_at",
    "m.before_len AS before_len",
    "m.after_len AS after_len",
    "m.inverse_len AS inverse_len",
    "m.changed_keys_json AS changed_keys_json",
    "m.actor_snapshot_storage AS actor_snapshot_storage",
    "m.actor_snapshot_byte_length AS actor_snapshot_byte_length",
    "m.reason AS reason",
    "m.context AS context",
    "m.restore_unavailable_reason_code AS restore_unavailable_reason_code",
    "m.restore_unavailable_message AS restore_unavailable_message",
    "m.details_unavailable AS details_unavailable",
    "m.identity_weight AS identity_weight",
    "m.metadata_weight AS metadata_weight",
  ];
  const diffSelect = [
    "CASE WHEN d.diff_admitted = 1 THEN 1 ELSE 0 END AS diff_admitted",
    "CASE WHEN d.diff_admitted = 1 THEN d.diff_before_hex ELSE NULL END AS diff_before_hex",
    "CASE WHEN d.diff_admitted = 1 THEN d.diff_after_hex ELSE NULL END AS diff_after_hex",
  ];
  const operatorSelect = [
    "o.id AS operator_id_hex",
    "o.state AS operator_state",
    "o.name_hex AS operator_name_hex",
    "o.active_x_user_id_hex AS operator_active_x_user_id_hex",
    "o.x_name_hex AS operator_x_name_hex",
  ];

  const beforeWhere = [
    "WITH selected AS MATERIALIZED (",
    "  SELECT rowid AS rid, row_number() OVER (ORDER BY created_at DESC) AS seq",
    "  FROM audit_logs",
  ].join("\n");
  const allCtes = [
    ...metadata.ctes.map(renderStagedSqlCte),
    renderStagedSqlCte({ name: "metadata", body: metadata.select }),
    ...diff.ctes.map(renderStagedSqlCte),
    renderStagedSqlCte({ name: "diff", body: diff.select }),
    ...operatorCtes,
    operatorRows,
    diffTotals,
    header,
  ];

  const selects = [
    "SELECT 0 AS kind, 0 AS seq,",
    "  " + headerSelect.join(",\n  ") + ",",
    "  " + nullFields(auditFields.concat(diffFields, operatorFields)),
    "FROM header h",
    "UNION ALL",
    "SELECT 1 AS kind, m.seq,",
    "  " + nullFields(headerFields) + ",",
    "  " + auditSelect.join(",\n  ") + ",",
    "  " + diffSelect.join(",\n  ") + ",",
    "  " + nullFields(operatorFields),
    "FROM metadata m LEFT JOIN diff d ON m.id_hex = d.id_hex",
    "WHERE m.kind = 1",
    "UNION ALL",
    "SELECT 2 AS kind, o.seq,",
    "  " + nullFields(headerFields.concat(auditFields, diffFields)) + ",",
    "  " + operatorSelect.join(",\n  "),
    "FROM operator_rows o WHERE o.kind = 1",
    "ORDER BY kind, seq",
  ].join("\n");
  return {
    beforeWhere,
    afterWhere: " ORDER BY created_at DESC LIMIT ?\n),\n" + allCtes.join(",\n") + "\n" + selects,
  };
}

// Lazily build the fixed SQL shape once per isolate. No filter values or
// request-specific statements are retained. The first call still pays the
// composition cost; subsequent calls only insert the caller's fixed WHERE.
let stagedAuditComposedSqlTemplate: { beforeWhere: string; afterWhere: string } | undefined;
export function buildStagedAuditListComposedSql(where: string): string {
  const template = stagedAuditComposedSqlTemplate ??= buildStagedAuditListComposedSqlTemplate();
  return template.beforeWhere + where + template.afterWhere;
}

// Staged lossless actor-snapshot byte reader for #954 coordination.
// This primitive is deliberately not mounted into GET /audit or exposed as a
// public DTO. It transports only a bounded SQLite byte slice as ASCII hex;
// the consumer must reassemble and validate the complete receipt before JSON
// parsing. SQL NULL remains distinct from empty TEXT/BLOB and unsupported
// SQLite storage classes. No provider TEXT decoder participates in this path.
export const STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES = 2048;

export type StagedAuditSnapshotReceipt =
  | { status: "null" }
  | { status: "inline"; storage: "text" | "blob"; byteLength: number; hex: string }
  | { status: "deferred"; storage: "text" | "blob"; byteLength: number }
  | { status: "unavailable"; reason: "unsupported_storage" | "invalid_receipt" };

/**
 * The composed list returns only raw storage class/byte length. It deliberately
 * does not ask D1 to decode historical actor bytes as TEXT; every present value
 * is deferred to the exact-byte detail reader.
 */
export function decodeStagedAuditSnapshotReceipt(row: unknown): StagedAuditSnapshotReceipt {
  const invalid = (): StagedAuditSnapshotReceipt => ({ status: "unavailable", reason: "invalid_receipt" });
  try {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return invalid();
    const read = (key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(row, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    };
    const storage = read("actor_snapshot_storage");
    const byteLength = read("actor_snapshot_byte_length");
    if (storage === "null") return byteLength === null ? { status: "null" } : invalid();
    if (storage === "unsupported") {
      return byteLength === null
        ? { status: "unavailable", reason: "unsupported_storage" }
        : invalid();
    }
    if ((storage !== "text" && storage !== "blob") ||
        typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < 0) {
      return invalid();
    }
    return { status: "deferred", storage, byteLength };
  } catch {
    // Descriptor inspection (including revoked proxies) is untrusted input.
    return invalid();
  }
}

export type StagedAuditSnapshotPin = {
  id: string;
  createdAt: number;
  actorUserId: string;
  expiresAt: number | null;
  storage: "null" | "unsupported" | "text" | "blob";
  byteLength: number | null;
};

/**
 * A chunk read is fenced by the exact immutable audit-row identity and the
 * first receipt's storage/length. The application contract makes
 * actor_snapshot_json write-once for a row. Expired/deleted/replaced rows fail
 * closed; no partial reconstruction may be retained after a failed chunk.
 */
// Even the standalone list identity consumes a 1024-byte overhead plus
// two quote bytes and sixfold raw bytes for each identifier. The composed
// list's larger overhead and remaining columns only tighten this upper bound.
const STAGED_AUDIT_SNAPSHOT_PIN_ID_BYTES = Math.floor(
  (STAGED_AUDIT_IDENTITY_ROW_WEIGHT_LIMIT - STAGED_AUDIT_METADATA_IDENTITY_OVERHEAD - 4) / 6,
);

export const STAGED_AUDIT_SNAPSHOT_CHUNK_SQL = [
  "WITH requested(chunk_offset) AS (VALUES (?))",
  "SELECT",
  "  requested.chunk_offset AS chunk_offset,",
  "  hex(CAST(id AS BLOB)) AS audit_id_hex,",
  "  created_at,",
  "  hex(CAST(actor_user_id AS BLOB)) AS actor_user_id_hex,",
  "  expires_at,",
  "  CASE",
  "    WHEN actor_snapshot_json IS NULL THEN 'null'",
  "    WHEN typeof(actor_snapshot_json) IN ('text', 'blob') THEN typeof(actor_snapshot_json)",
  "    ELSE 'unsupported'",
  "  END AS storage,",
  "  CASE WHEN typeof(actor_snapshot_json) IN ('text', 'blob')",
  "    THEN length(CAST(actor_snapshot_json AS BLOB)) ELSE NULL END AS byte_length,",
  "  CASE WHEN typeof(actor_snapshot_json) IN ('text', 'blob')",
  "      AND requested.chunk_offset BETWEEN 0 AND length(CAST(actor_snapshot_json AS BLOB))",
  "    THEN hex(substr(CAST(actor_snapshot_json AS BLOB), requested.chunk_offset + 1, " +
    STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES + "))",
  "    ELSE NULL END AS chunk_hex",
  "FROM audit_logs CROSS JOIN requested",
  "WHERE typeof(id) = 'text' AND id = ?",
  "  AND typeof(created_at) = 'integer' AND created_at = ?",
  "  AND typeof(actor_user_id) = 'text' AND actor_user_id = ?",
  "  AND length(CAST(id AS BLOB)) + length(CAST(actor_user_id AS BLOB)) <= " + STAGED_AUDIT_SNAPSHOT_PIN_ID_BYTES,
  "  AND instr(CAST(id AS BLOB), X'00') = 0 AND instr(CAST(actor_user_id AS BLOB), X'00') = 0",
  "  AND expires_at IS ?",
  "  AND (expires_at IS NULL OR (typeof(expires_at) = 'integer' AND expires_at >= ?))",
  "  AND (CASE",
  "    WHEN actor_snapshot_json IS NULL THEN 'null'",
  "    WHEN typeof(actor_snapshot_json) IN ('text', 'blob') THEN typeof(actor_snapshot_json)",
  "    ELSE 'unsupported'",
  "  END) = ?",
  "  AND (CASE WHEN typeof(actor_snapshot_json) IN ('text', 'blob')",
  "    THEN length(CAST(actor_snapshot_json AS BLOB)) ELSE NULL END) IS ?",
  "LIMIT 1",
].join("\n");

export type StagedAuditSnapshotChunk =
  | { status: "null" }
  | { status: "unsupported" }
  | {
      status: "chunk";
      storage: "text" | "blob";
      byteLength: number;
      offset: number;
      chunkHex: string;
      nextOffset: number | null;
    }
  | { status: "unavailable" };

/** Accept only an exact nonnegative byte offset; never clamp or coerce it. */
export function parseStagedAuditSnapshotChunkOffset(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

/** Validate untrusted pin/offset before binding D1; do not rehydrate a list
 * identity that could never have passed the existing list byte budget. */
export function prepareStagedAuditSnapshotChunkBindings(pin: unknown, offset: unknown, now: unknown) {
  try {
    if (typeof offset !== "number" || parseStagedAuditSnapshotChunkOffset(offset) === null ||
        typeof now !== "number" || !Number.isSafeInteger(now) ||
        typeof pin !== "object" || pin === null || Array.isArray(pin)) return null;
    const read = (key: string): unknown => {
      const d = Object.getOwnPropertyDescriptor(pin, key);
      return d && "value" in d ? d.value : undefined;
    };
    const id = read("id"), actor = read("actorUserId"), created = read("createdAt"),
      expires = read("expiresAt"), storage = read("storage"), length = read("byteLength");
    if (typeof id !== "string" || typeof actor !== "string" || !id || !actor ||
        id.length + actor.length > STAGED_AUDIT_SNAPSHOT_PIN_ID_BYTES ||
        id.includes("\0") || actor.includes("\0") ||
        !isWellFormedAuditOperatorId(id) || !isWellFormedAuditOperatorId(actor)) return null;
    let bytes = 0;
    for (const value of [id, actor]) {
      for (const char of value) {
        const cp = char.codePointAt(0)!;
        bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      }
    }
    if (bytes > STAGED_AUDIT_SNAPSHOT_PIN_ID_BYTES ||
        typeof created !== "number" || !Number.isSafeInteger(created) ||
        !(expires === null || (typeof expires === "number" && Number.isSafeInteger(expires) && expires >= now)) ||
        !(storage === "null" || storage === "unsupported" || storage === "text" || storage === "blob") ||
        !(length === null || (typeof length === "number" && Number.isSafeInteger(length) && length >= 0)) ||
        ((storage === "text" || storage === "blob") !== (length !== null))) return null;
    if (length === null ? offset !== 0 : (offset > length || (length > 0 && offset === length))) return null;
    return [offset, id, created, actor, expires, now, storage, length] as const;
  } catch {
    return null;
  }
}


/**
 * Prepare the existing chunk reader's pin from one decoded, admitted list
 * row. This is internal only: not an authorization check, public cursor or
 * DTO adoption. SQL NULL and unsupported snapshots need no chunk request.
 */
export function prepareStagedAuditSnapshotPinFromListRow(
  row: unknown,
  now: unknown,
): StagedAuditSnapshotPin | null {
  try {
    if (typeof row !== "object" || row === null || Array.isArray(row)) return null;
    const read = (key: string): unknown => {
      const d = Object.getOwnPropertyDescriptor(row, key);
      return d && "value" in d ? d.value : undefined;
    };
    if (read("kind") !== 1) return null;
    const id = read("id");
    const actorUserId = read("actor_user_id");
    // Verify the decoded IDs still match the provider's exact ASCII-hex
    // identities; never pin a different row through a substituted ID.
    const idHex = read("id_hex");
    const actorUserIdHex = read("actor_user_id_hex");
    if (typeof id !== "string" || typeof actorUserId !== "string" ||
        typeof idHex !== "string" || typeof actorUserIdHex !== "string" ||
        idHex.length + actorUserIdHex.length > STAGED_AUDIT_SNAPSHOT_PIN_ID_BYTES * 2 ||
        decodeStagedAuditOperatorTextHex(idHex) !== id ||
        decodeStagedAuditOperatorTextHex(actorUserIdHex) !== actorUserId) return null;
    const receipt = decodeStagedAuditSnapshotReceipt(row);
    if (receipt.status !== "deferred") return null;
    const candidate = {
      id, actorUserId, createdAt: read("created_at"), expiresAt: read("expires_at"),
      storage: receipt.storage, byteLength: receipt.byteLength,
    };
    const bindings = prepareStagedAuditSnapshotChunkBindings(candidate, 0, now);
    if (!bindings) return null;
    const [, pinnedId, createdAt, pinnedActor, expiresAt] = bindings;
    return {
      id: pinnedId, createdAt, actorUserId: pinnedActor, expiresAt,
      storage: receipt.storage, byteLength: receipt.byteLength,
    };
  } catch {
    return null;
  }
}

/**
 * Validate the provider-safe ASCII-hex receipt; decode only the bounded
 * lookup identities with fatal UTF-8 and BOM preservation, never the payload.
 * Every snapshot byte, including NUL/BOM/malformed UTF-8 and BLOB bytes, remains intact.
 * The decoder rechecks every pinned row field and rejects an expired pin.
 * The single bound offset drives both the SQL slice and its receipt; reject
 * a stale/equal-length chunk returned for any other requested position.
 * Missing rows, accessors, inconsistent lengths and out-of-range offsets fail closed.
 */
export function decodeStagedAuditSnapshotChunk(
  row: unknown,
  offset: number,
  pin: StagedAuditSnapshotPin,
  now: number,
): StagedAuditSnapshotChunk {
  const unavailable = (): StagedAuditSnapshotChunk => ({ status: "unavailable" });
  try {
    if (parseStagedAuditSnapshotChunkOffset(offset) === null ||
        !Number.isSafeInteger(now) ||
        typeof row !== "object" || row === null || Array.isArray(row) ||
        typeof pin !== "object" || pin === null || Array.isArray(pin)) return unavailable();

    const read = (source: object, key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    };
    const bindings = prepareStagedAuditSnapshotChunkBindings(pin, offset, now);
    if (!bindings) return unavailable();
    const [, pinId, pinCreatedAt, pinActorUserId, pinExpiresAt, , pinStorage, pinByteLength] = bindings;

    // Keep the same byte-exact identities as the admitted list receipt.
    // Reject malformed/oversized provider data before allocating decode buffers.
    const auditIdHex = read(row, "audit_id_hex");
    const actorUserIdHex = read(row, "actor_user_id_hex");
    if (typeof auditIdHex !== "string" || typeof actorUserIdHex !== "string" ||
        auditIdHex.length + actorUserIdHex.length > STAGED_AUDIT_SNAPSHOT_PIN_ID_BYTES * 2) {
      return unavailable();
    }
    const auditId = decodeStagedAuditOperatorTextHex(auditIdHex);
    const createdAt = read(row, "created_at");
    const actorUserId = decodeStagedAuditOperatorTextHex(actorUserIdHex);
    const expiresAt = read(row, "expires_at");
    const storage = read(row, "storage");
    const byteLength = read(row, "byte_length");
    const chunkHex = read(row, "chunk_hex");
    const chunkOffset = read(row, "chunk_offset");
    if (chunkOffset !== offset || auditId !== pinId || createdAt !== pinCreatedAt || actorUserId !== pinActorUserId ||
        expiresAt !== pinExpiresAt || storage !== pinStorage || byteLength !== pinByteLength) {
      return unavailable();
    }
    if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) ||
        !(expiresAt === null || (typeof expiresAt === "number" && Number.isSafeInteger(expiresAt))) ||
        (expiresAt !== null && expiresAt < now)) return unavailable();

    if (storage === "null" || storage === "unsupported") {
      if (offset !== 0 || chunkHex !== null) return unavailable();
      return { status: storage };
    }
    if (storage !== "text" && storage !== "blob") return unavailable();
    if (typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < 0 ||
        (offset > byteLength || (byteLength > 0 && offset === byteLength)) ||
        typeof chunkHex !== "string" ||
        chunkHex.length > STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES * 2 ||
        chunkHex.length % 2 !== 0 || !/^(?:[0-9a-f]{2})*$/i.test(chunkHex)) return unavailable();

    const expectedBytes = Math.min(STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES, byteLength - offset);
    if (chunkHex.length !== expectedBytes * 2) return unavailable();
    const next = offset + expectedBytes;
    return {
      status: "chunk",
      storage,
      byteLength,
      offset,
      chunkHex,
      nextOffset: next < byteLength ? next : null,
    };
  } catch {
    return unavailable();
  }
}

/**
 * Staged one-query adapter for the pinned actor-snapshot byte reader.
 * The caller must establish current admin authorization and a trusted
 * immutable row pin before use; this is not an HTTP endpoint or a proof
 * of the #954 write-once contract. Never retry or return partial bytes.
 */
export async function readStagedAuditSnapshotChunk(
  db: Pick<AppEnv["Bindings"]["DB"], "prepare">,
  pin: unknown,
  offset: unknown,
  now: unknown,
): Promise<StagedAuditSnapshotChunk> {
  const unavailable = { status: "unavailable" } as const;
  const bindings = prepareStagedAuditSnapshotChunkBindings(pin, offset, now);
  if (!bindings) return unavailable;
  const [requestedOffset, id, createdAt, actorUserId, expiresAt, requestedAt, storage, byteLength] = bindings;
  // Use exactly the validated primitives for both the SQL bind and decoder.
  // Never reread a caller-owned pin after an asynchronous provider call.
  const stablePin: StagedAuditSnapshotPin = {
    id, createdAt, actorUserId, expiresAt, storage, byteLength,
  };
  try {
    const row = await db.prepare(STAGED_AUDIT_SNAPSHOT_CHUNK_SQL)
      .bind(...bindings).first<Record<string, unknown>>();
    return decodeStagedAuditSnapshotChunk(row, requestedOffset, stablePin, requestedAt);
  } catch {
    // A provider/decoder failure must not leak errors, identity or raw bytes.
    return unavailable;
  }
}

/** Shared CURRENT scalar filter preparation; only fixed SQL fragments
 * are emitted. Caller supplies a trusted scalar query accessor, preserving
 * duplicate-key and legacy operator fallback semantics. */
export function prepareAuditListFilter(q: (name: string) => string | undefined) {
  const tableFilter = (q("table") ?? "").trim();
  const operationFilter = (q("operation") ?? "").trim().toUpperCase();
  const actorFilter = (q("actor") ?? q("operator") ?? "").trim();
  const recordFilter = (q("record") ?? "").trim();
  const restoreStatusFilter = (q("restore_status") ?? "").trim();
  const sinceFilter = (q("since") ?? "").trim();
  const untilFilter = (q("until") ?? "").trim();
  const sinceUnix = sinceFilter ? parseDateBoundary(sinceFilter, false) : null;
  const untilUnix = untilFilter ? parseDateBoundary(untilFilter, true) : null;
  const limitRaw = Number(q("limit") ?? "");
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.max(1, Math.min(Math.floor(limitRaw), MAX_AUDIT_LIMIT))
      : DEFAULT_AUDIT_LIMIT;

  const conds: string[] = [];
  const params: unknown[] = [];
  if (tableFilter) {
    conds.push("table_name = ?");
    params.push(tableFilter);
  }
  if (OPERATIONS.includes(operationFilter)) {
    conds.push("operation = ?");
    params.push(operationFilter);
  }
  if (actorFilter) {
    conds.push("actor_user_id = ?");
    params.push(actorFilter);
  }
  if (recordFilter) {
    conds.push("target_id = ?");
    params.push(recordFilter);
  }
  if (RESTORE_STATUSES.includes(restoreStatusFilter)) {
    conds.push("restore_status = ?");
    params.push(restoreStatusFilter);
  }
  if (sinceUnix != null) {
    conds.push("created_at >= ?");
    params.push(sinceUnix);
  }
  if (untilUnix != null) {
    conds.push("created_at <= ?");
    params.push(untilUnix);
  }
  const where = conds.length > 0 ? " WHERE " + conds.join(" AND ") : "";
  return { where, params, limit };
}

/** Validate the admitted decoded prefix against the same fixed predicates
 * used to prepare its one read. Never re-read the query accessor or require
 * an ordering among equal timestamps. These fields remain in the identity
 * projection even when verbose metadata is masked.
 */
function stagedAuditListScopeMatches(
  rows: readonly Record<string, unknown>[],
  filter: ReturnType<typeof prepareAuditListFilter>,
): boolean {
  const conditions = filter.where ? filter.where.slice(" WHERE ".length).split(" AND ") : [];
  if (conditions.length !== filter.params.length) return false;
  let previousCreatedAt = Infinity;
  for (const row of rows) {
    const createdAt = row.created_at;
    if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) ||
        createdAt > previousCreatedAt) return false;
    previousCreatedAt = createdAt;
    for (let index = 0; index < conditions.length; index++) {
      const value = filter.params[index];
      switch (conditions[index]) {
        case "table_name = ?": if (row.table_name !== value) return false; break;
        case "operation = ?": if (row.operation !== value) return false; break;
        case "actor_user_id = ?": if (row.actor_user_id !== value) return false; break;
        case "target_id = ?": if (row.target_id !== value) return false; break;
        case "restore_status = ?": if (row.restore_status !== value) return false; break;
        case "created_at >= ?":
          if (typeof value !== "number" || createdAt < value) return false;
          break;
        case "created_at <= ?":
          if (typeof value !== "number" || createdAt > value) return false;
          break;
        default: return false;
      }
    }
  }
  return true;
}

/** Unmounted one-statement audit-list read candidate. Not a public DTO,
 * authorization boundary, or a #954/#955 contract change. Caller supplies
 * current authorization and the same scalar-query accessor as CURRENT.
 * Reject failed or malformed receipts; never retry or fall back to a
 * second query. Provider/HTTP/Workerd budget proof remains separate.
 */
export async function readStagedAuditList(
  db: Pick<AppEnv["Bindings"]["DB"], "prepare">,
  q: (name: string) => string | undefined,
): Promise<{ limit: number; receipt: StagedAuditComposedListReceipt }> {
  const unavailable = (): StagedAuditComposedListReceipt => ({
    status: "unavailable", header: null, rows: [], operators: [],
  });
  let limit = DEFAULT_AUDIT_LIMIT;
  try {
    const filter = prepareAuditListFilter(q);
    limit = filter.limit;
    const result = await db.prepare(buildStagedAuditListComposedSql(filter.where))
      .bind(...filter.params, limit).all<Record<string, unknown>>();
    // A failed D1 operation is never an authoritative list, even if the
    // provider also returns plausible rows. Require own data properties
    // and do not invoke getters on a malformed adapter result.
    if (typeof result !== "object" || result === null || Array.isArray(result)) {
      return { limit, receipt: unavailable() };
    }
    const success = Object.getOwnPropertyDescriptor(result, "success");
    if (success?.value !== true) return { limit, receipt: unavailable() };
    const results = Object.getOwnPropertyDescriptor(result, "results");
    if (!results || !("value" in results)) return { limit, receipt: unavailable() };
    const receipt = decodeStagedAuditComposedListReceipt(results.value);
    // The receipt cannot describe a larger selected prefix than requested.
    // Do not expose provider headers on rejected receipts.
    if (receipt.status === "unavailable" || !receipt.header ||
        typeof receipt.header.selected_count !== "number" ||
        receipt.header.selected_count > limit || !stagedAuditListScopeMatches(receipt.rows, filter)) {
      return { limit, receipt: unavailable() };
    }
    return { limit, receipt };
  } catch {
    return { limit, receipt: unavailable() };
  }
}

export const adminAuditRoutes = new Hono<AppEnv>();

// ---- GET /audit (audit/page.tsx) ----
adminAuditRoutes.get("/", async (c) => {
  // Match CURRENT Next searchParams: duplicated keys are not scalar filters.
  // In particular, a repeated actor falls back to a scalar legacy operator.
  const q = (name: string): string | undefined => {
    const values = c.req.queries(name);
    return values?.length === 1 ? values[0] : undefined;
  };
  const { where, params, limit } = prepareAuditListFilter(q);
  // Payload bodies are never selected here (only their lengths); see AdminAuditListRowSchema.
  const { results: dbRows } = await c.env.DB.prepare(
    "SELECT " + AUDIT_ROW_COLUMNS + " FROM audit_logs" + where + " ORDER BY created_at DESC LIMIT ?",
  )
    .bind(...params, limit)
    .all<AdminAuditDetailResponse["row"] & AuditLengthColumns>();
  const candidates: AdminAuditListResponse["rows"] = dbRows.map(({ before_len, after_len, inverse_len, ...row }) => ({
    ...row,
    payload: { before: before_len, after: after_len, inverse: inverse_len },
  }));

  // ZERO_1102 S2: response <= 64 KiB. Rows are kept (newest first) until the UTF-8 byte budget is used; the first row
  // is held to the same bound (no unbounded first row). Row size is counted in bytes, not UTF-16 units.
  // DIVERGENCE: CURRENT renders all `limit` rows. The SPA re-queries with a narrower filter when truncated.
  const encoder = new TextEncoder();
  const rows: AdminAuditListResponse["rows"] = [];
  let used = 0;
  for (const row of candidates) {
    const size = encoder.encode(JSON.stringify(row)).length;
    if (used + size > MAX_AUDIT_LIST_BYTES) break;
    used += size;
    rows.push(row);
  }
  const truncated = rows.length < candidates.length;

  const actorIds = Array.from(new Set(rows.map((row) => row.actor_user_id).filter(Boolean)));
  let operators: AdminAuditListResponse["operators"] = [];
  if (actorIds.length > 0) {
    // One bind for the <= 100 actor IDs (json_each) keeps the statement under D1's bind limit.
    const joined = await c.env.DB.prepare(
      `SELECT u.id AS id, u.name AS name, u.active_x_user_id AS active_x_user_id, x.x_name AS x_name
       FROM "user" u
       LEFT JOIN x_users x ON lower(x.id) = lower(u.active_x_user_id)
       WHERE u.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,
    )
      .bind(JSON.stringify(actorIds))
      .all<AdminAuditListResponse["operators"][number]>();
    operators = joined.results;
  }
  const body: AdminAuditListResponse = { limit, truncated, rows, operators };
  return c.json(body);
});

// Staged admission only (MIG-0626 U01): not a mounted route or a
// continuation/snapshot contract. Keep the existing restore history API intact
// until #467 and the lossless chunk/revision contract are coordinated.
// The weight is conservative for ordinary TEXT JSON; the provider decoder,
// whole-row storage, cursor consistency and actual Workerd CPU remain gates.
export const STAGED_RESTORE_PAGE_WEIGHT_LIMIT = 60 * 1024;
// Keep large text out of the materialized intermediate rows. Rowids are
// statement-local addresses only; never expose them as cross-request cursors.
const STAGED_RESTORE_TEXT_COLUMNS = [
  "r.id", "r.audit_log_id", "r.status", "r.executed_by_user_id", "r.reason",
  "r.error_message", "a.table_name", "a.target_id",
];
const STAGED_RESTORE_NULLABLE = new Set(["r.error_message", "a.table_name", "a.target_id"]);
const stagedRestoreStoragePredicate = STAGED_RESTORE_TEXT_COLUMNS.map((col) => {
  const text = `(typeof(${col}) = 'text' AND instr(CAST(${col} AS BLOB), X'00') = 0)`;
  return STAGED_RESTORE_NULLABLE.has(col) ? `(${col} IS NULL OR ${text})` : text;
}).join(" AND ");
const stagedRestoreByteSum = STAGED_RESTORE_TEXT_COLUMNS
  .map((col) => `coalesce(length(CAST(${col} AS BLOB)), 0)`).join(" + ");
// Bind the same validated nonnegative offset twice. A header-only result with
// first_weight > the budget means the next row needs another transport, NOT an
// empty successful page. Never skip that row. Preserve CURRENT's executed_at
// order in the initial selection, including its unspecified ties. Capture rank
// in that selection; do not re-sort the joined rows by id. This is not a
// cross-request snapshot: tie stability across plans/requests remains a gate.
export const STAGED_AUDIT_RESTORE_PAGE_SQL = `WITH latest AS MATERIALIZED (
  SELECT rowid AS run_rid, row_number() OVER (ORDER BY executed_at DESC) AS rn
  FROM audit_restore_runs ORDER BY executed_at DESC LIMIT ${MAX_RESTORE_RUNS}
), sized AS MATERIALIZED (
  SELECT r.rowid AS run_rid, a.rowid AS log_rid,
    l.rn AS rn,
    CASE WHEN ${stagedRestoreStoragePredicate}
      AND typeof(r.executed_at) = 'integer'
      AND r.executed_at BETWEEN -9007199254740991 AND 9007199254740991
    THEN 512 + 6 * (${stagedRestoreByteSum}) ELSE ${STAGED_RESTORE_PAGE_WEIGHT_LIMIT + 1} END AS weight
  FROM latest l CROSS JOIN audit_restore_runs r ON r.rowid = l.run_rid
  LEFT JOIN audit_logs a ON a.id = r.audit_log_id
), admitted AS MATERIALIZED (
  SELECT run_rid, log_rid, rn, sum(weight) OVER (ORDER BY rn ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS cumulative
  FROM sized WHERE rn > ?
), selected AS MATERIALIZED (
  SELECT run_rid, log_rid, rn FROM admitted WHERE cumulative <= ${STAGED_RESTORE_PAGE_WEIGHT_LIMIT}
)
SELECT 0 AS kind, 0 AS rn, (SELECT count(*) FROM sized) AS total,
  (SELECT weight FROM sized WHERE rn = ? + 1) AS first_weight,
  NULL AS id, NULL AS audit_log_id, NULL AS status, NULL AS executed_at,
  NULL AS executed_by_user_id, NULL AS reason, NULL AS error_message,
  NULL AS log_table_name, NULL AS log_target_id
UNION ALL
SELECT 1, s.rn, NULL, NULL, r.id, r.audit_log_id, r.status, r.executed_at,
  r.executed_by_user_id, r.reason, r.error_message, a.table_name, a.target_id
FROM selected s CROSS JOIN audit_restore_runs r ON r.rowid = s.run_rid
LEFT JOIN audit_logs a ON a.rowid = s.log_rid
ORDER BY kind, rn`;

// ---- GET /audit/restore (audit/restore/page.tsx) ----
adminAuditRoutes.get("/restore", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT r.id AS id, r.audit_log_id AS audit_log_id, r.status AS status, r.executed_at AS executed_at,
       r.executed_by_user_id AS executed_by_user_id, r.reason AS reason, r.error_message AS error_message,
       a.table_name AS log_table_name, a.target_id AS log_target_id
     FROM (SELECT * FROM audit_restore_runs ORDER BY executed_at DESC LIMIT ?) r
     LEFT JOIN audit_logs a ON a.id = r.audit_log_id
     ORDER BY r.executed_at DESC`,
  )
    .bind(MAX_RESTORE_RUNS)
    .all<{
      id: string;
      audit_log_id: string;
      status: string;
      executed_at: number;
      executed_by_user_id: string;
      reason: string;
      error_message: string | null;
      log_table_name: string | null;
      log_target_id: string | null;
    }>();
  const body: AdminAuditRestoreResponse = {
    runs: results.map(({ log_table_name, log_target_id, ...run }) => ({
      ...run,
      log:
        log_table_name != null && log_target_id != null
          ? { table_name: log_table_name, target_id: log_target_id }
          : null,
    })),
  };
  return c.json(body);
});

// ---- GET /audit/:id (audit/[id]/page.tsx; missing row -> notFound()) ----
adminAuditRoutes.get("/:id", async (c) => {
  const auditId = c.req.param("id");
  if (!auditId) return c.json(NOT_FOUND, 404);
  // Payload columns stay in D1 (only their lengths are read); see AdminAuditDetailRowSchema.
  const found = await c.env.DB.prepare("SELECT " + AUDIT_ROW_COLUMNS + " FROM audit_logs WHERE id = ? LIMIT 1")
    .bind(auditId)
    .first<AdminAuditDetailResponse["row"] & AuditLengthColumns>();
  if (!found) return c.json(NOT_FOUND, 404);
  const { before_len, after_len, inverse_len, ...row } = found;

  // Navigate by (created_at, id) within the same table/target, including rows logged in the same second.
  const { results } = await c.env.DB.prepare(
    `SELECT 'prev' AS kind, id, created_at FROM (
       SELECT id, created_at FROM audit_logs
       WHERE table_name = ? AND target_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
       ORDER BY created_at DESC, id DESC LIMIT 1)
     UNION ALL
     SELECT 'next' AS kind, id, created_at FROM (
       SELECT id, created_at FROM audit_logs
       WHERE table_name = ? AND target_id = ? AND (created_at > ? OR (created_at = ? AND id > ?))
       ORDER BY created_at ASC, id ASC LIMIT 1)`,
  )
    .bind(
      row.table_name, row.target_id, row.created_at, row.created_at, row.id,
      row.table_name, row.target_id, row.created_at, row.created_at, row.id,
    )
    .all<{ kind: "prev" | "next"; id: string; created_at: number }>();
  const neighbor = (kind: "prev" | "next") => {
    const found = results.find((entry) => entry.kind === kind);
    return found ? { id: found.id, created_at: found.created_at } : null;
  };
  const body: AdminAuditDetailResponse = {
    row,
    payload: { before: before_len, after: after_len, inverse: inverse_len },
    prev: neighbor("prev"),
    next: neighbor("next"),
  };
  return c.json(body);
});

// ---- GET /audit/:id/payload/:field?offset=N (before_json / after_json / inverse_patch_json in bounded chunks) ----
// D1: session + 1 statement. SQLite substr/length count characters. JSON string escaping
// can use six UTF-8 bytes per character (e.g. U+0001), not just four. Cap decoded TEXT
// chunks at 10,000 characters (60,000 escaped bytes + the bounded response envelope).
const PAYLOAD_COLUMNS = { before: "before_json", after: "after_json", inverse: "inverse_patch_json" } as const;
const PAYLOAD_CHUNK_CHARS = 10_000;
// SQLite TEXT cannot reach INT32_MAX characters (its maximum string size is smaller).
// Older SQLite substr implementations narrow the start to signed 32 bits. Saturate
// only the SQL start, not the requested offset echoed in the response.
const MAX_PAYLOAD_SQL_START = 2_147_483_647;

adminAuditRoutes.get("/:id/payload/:field", async (c) => {
  const field = c.req.param("field") as keyof typeof PAYLOAD_COLUMNS;
  if (!Object.hasOwn(PAYLOAD_COLUMNS, field)) return c.json(NOT_FOUND, 404);
  const offsetRaw = Number(c.req.query("offset") ?? "0");
  const offset = Number.isSafeInteger(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
  const column = PAYLOAD_COLUMNS[field];
  const row = await c.env.DB.prepare(
    "SELECT typeof(" + column + ") AS storage_type," +
    " CASE WHEN typeof(" + column + ") = 'text' THEN CASE WHEN instr(CAST(" + column + " AS BLOB), X'00') > 0 THEN 1 ELSE 0 END ELSE NULL END AS invalid_text," +
    " CASE WHEN typeof(" + column + ") = 'text' AND instr(CAST(" + column + " AS BLOB), X'00') = 0 THEN length(" + column + ") ELSE NULL END AS total," +
    " substr(CASE WHEN typeof(" + column + ") = 'text' AND instr(CAST(" + column + " AS BLOB), X'00') = 0 THEN " + column + " ELSE '' END, ?, ?) AS chunk" +
    " FROM audit_logs WHERE id = ? LIMIT 1",
  )
    .bind(Math.min(offset, MAX_PAYLOAD_SQL_START - 1) + 1, PAYLOAD_CHUNK_CHARS, c.req.param("id"))
    .first<{ storage_type: string; invalid_text: number | null; total: number | null; chunk: string | null }>();
  // Unknown id and SQL NULL payload both mean "nothing to show" (CURRENT renders "(null)").
  if (!row || row.storage_type === "null") return c.json(NOT_FOUND, 404);
  if (row.storage_type !== "text" || row.invalid_text !== 0 || row.total == null) {
    return c.json({ error: "unavailable" }, 503);
  }
  const body: AdminAuditPayloadChunkResponse = {
    field,
    total: row.total,
    offset,
    chunk: row.chunk ?? "",
    nextOffset: row.total - offset > PAYLOAD_CHUNK_CHARS ? offset + PAYLOAD_CHUNK_CHARS : null,
  };
  return c.json(body);
});
