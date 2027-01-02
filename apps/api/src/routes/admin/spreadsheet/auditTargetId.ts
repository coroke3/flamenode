/**
 * MIG-0638 / Issue #674: versioned identity for the guarded spreadsheet V1 writer.
 *
 * Older audit rows keep their original identifier and historical context.
 * CURRENT audit rows use context "admin_spreadsheet" and a colon-joined
 * target_id. Their historical strings must not be reinterpreted as V1 by
 * inspecting target_id alone: a legacy single-column value can mimic any
 * prefix. V1 must use BOTH this context marker and the encoded target_id.
 *
 * A history consumer can query both identities and attribute only legacy
 * records with a confirming snapshot. Identification does not grant restore.
 */

export const SPREADSHEET_AUDIT_PK_V1_CONTEXT = "admin_spreadsheet_pk_v1";
export const SPREADSHEET_AUDIT_PK_V1_PREFIX = "spk:v1:";
// The future V1 writer must never emit an ID that its history reader rejects.
// This does not change the legacy production audit writer.
const AUDIT_HISTORY_TEXT_MAX_BYTES = 128_000;

function isBoundedAuditHistoryText(value: string): boolean {
  const length = value.length;
  if (length > AUDIT_HISTORY_TEXT_MAX_BYTES) return false;
  // Each UTF-16 code unit contributes at most three UTF-8 bytes (a valid
  // surrogate pair contributes four in total). ASCII is exactly one byte.
  if (length * 3 <= AUDIT_HISTORY_TEXT_MAX_BYTES || !/[^\x00-\x7f]/.test(value)) return true;
  return new TextEncoder().encode(value).byteLength <= AUDIT_HISTORY_TEXT_MAX_BYTES;
}

export type SpreadsheetAuditIdentityV1 = {
  context: typeof SPREADSHEET_AUDIT_PK_V1_CONTEXT;
  target_id: string;
};

export type SpreadsheetAuditPkParts = readonly (readonly [string, string])[];

function canonicalPkParts(pk: Record<string, string>): [string, string][] {
  if (!pk || typeof pk !== "object" || Array.isArray(pk)) {
    throw new Error("missing_primary_key");
  }
  const parts = Object.entries(pk);
  if (parts.length === 0) throw new Error("missing_primary_key");
  for (const [key, value] of parts) {
    if (typeof value !== "string" || !key.trim() || !value.trim()) {
      throw new Error("missing_primary_key");
    }
    // SQLite TEXT bindings may truncate U+0000; a logged identity must be
    // identical to the values that can actually be bound to SQLite.
    if (key.includes("\0") || value.includes("\0")) {
      throw new Error("invalid_row");
    }
    // JSON.stringify escapes lone UTF-16 surrogates, but SQLite TEXT
    // bindings replace them with U+FFFD. Do not invent an audit identity
    // for a different bound primary key. The /u flag preserves valid pairs.
    if (/[\uD800-\uDFFF]/u.test(key) || /[\uD800-\uDFFF]/u.test(value)) {
      throw new Error("invalid_row");
    }
  }
  // localeCompare can compare distinct Unicode key spellings as equal; use
  // deterministic UTF-16 code-unit order independent of input insertion order.
  return parts.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

/** Generate the collision-free identity for a new V1 audit row. */
export function buildSpreadsheetAuditIdentityV1(
  pk: Record<string, string>,
): SpreadsheetAuditIdentityV1 {
  const targetId = SPREADSHEET_AUDIT_PK_V1_PREFIX + JSON.stringify(canonicalPkParts(pk));
  // Apply the same UTF-8 limit on both sides of the future V1 contract.
  // Otherwise a valid generated ID could never be fetched or restored.
  if (!isBoundedAuditHistoryText(targetId)) throw new Error("invalid_row");
  return { context: SPREADSHEET_AUDIT_PK_V1_CONTEXT, target_id: targetId };
}

/**
 * Decode ONLY for records explicitly tagged with the V1 audit context.
 * Legacy target_id values can accidentally look like this JSON syntax, so a
 * prefix-only decoder or unqualified legacy+V1 SQL equality join is unsafe.
 * Return ordered pairs (not an object) to avoid prototype-key ambiguity.
 */
export function parseSpreadsheetAuditIdentityV1(
  identity: unknown,
): SpreadsheetAuditPkParts | null {
  try {
    // D1/HTTP inputs are runtime data. Even getters/Proxies on a malformed
    // identity may throw before JSON.parse; all such values fail closed.
    if (!identity || typeof identity !== "object" ||
        !("context" in identity) ||
        identity.context !== SPREADSHEET_AUDIT_PK_V1_CONTEXT ||
        !("target_id" in identity)) {
      return null;
    }
    // Snapshot the field once: a hostile accessor must not change the bytes
    // between prefix validation, JSON parsing and canonical equality.
    const targetId = identity.target_id;
    if (typeof targetId !== "string" ||
        !targetId.startsWith(SPREADSHEET_AUDIT_PK_V1_PREFIX) ||
        !isBoundedAuditHistoryText(targetId)) {
      return null;
    }
    const json = targetId.slice(SPREADSHEET_AUDIT_PK_V1_PREFIX.length);
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value) || value.length === 0) return null;
    const pk: Record<string, string> = Object.create(null);
    for (const item of value) {
      if (!Array.isArray(item) || item.length !== 2 ||
          typeof item[0] !== "string" || typeof item[1] !== "string" ||
          Object.hasOwn(pk, item[0])) return null;
      pk[item[0]] = item[1];
    }
    if (buildSpreadsheetAuditIdentityV1(pk).target_id !== targetId) {
      return null;
    }
    return value as [string, string][];
  } catch {
    return null;
  }
}

/**
 * Candidate selection for a FUTURE explicit per-record history endpoint.
 * This is not a query or a combined visible history: legacy candidates are
 * potentially ambiguous until their stored snapshots are checked.
 */
export type SpreadsheetAuditHistoryLookup = {
  table_name: string;
  v1: SpreadsheetAuditIdentityV1;
  legacy: { context: "admin_spreadsheet"; target_id: string };
};

export function buildSpreadsheetAuditHistoryLookup(
  tableName: string,
  primaryKey: Record<string, string>,
): SpreadsheetAuditHistoryLookup {
  if (!tableName || typeof tableName !== "string") throw new Error("unknown_table");
  // Capture the same own enumerable fields for both encodings, preserving
  // CURRENT insertion order for localeCompare ties. A retained input must
  // not produce two different identities if its properties change on read.
  const capturedPk = Object.fromEntries(Object.entries(primaryKey));
  // Validate once through V1, including no NUL or missing components.
  const v1 = buildSpreadsheetAuditIdentityV1(capturedPk);
  return {
    table_name: tableName,
    v1,
    // Preserve the CURRENT audit writer's exact legacy localeCompare+colon
    // encoding for historical lookup only. This may collide across tuples.
    legacy: {
      context: "admin_spreadsheet",
      target_id: Object.entries(capturedPk)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, value]) => value)
        .join(":"),
    },
  };
}

export type SpreadsheetAuditHistoryCandidate = {
  table_name: string;
  context: string | null;
  target_id: string;
  before_json: string | null;
  after_json: string | null;
};

export type SpreadsheetAuditHistoryRelation =
  | "v1_exact"
  | "legacy_snapshot_exact"
  | "legacy_ambiguous"
  | "other";

/**
 * Legacy matching requires the actual full PK in every available snapshot.
 * Missing/redacted/malformed snapshots must NEVER turn a colon collision into
 * a false positive. A matching before and conflicting after are ambiguous.
 *
 * The return value only classifies a candidate row fetched under the trusted
 * table_name+context+target_id predicates. It does not authorize restore,
 * bypass existing audit permission checks, or mutate historical audit IDs.
 */
export function classifySpreadsheetAuditHistoryCandidate(
  lookup: SpreadsheetAuditHistoryLookup,
  row: unknown,
): SpreadsheetAuditHistoryRelation {
  if (!row || typeof row !== "object") return "other";
  const candidate = row as Partial<SpreadsheetAuditHistoryCandidate>;
  let tableName: unknown;
  let context: unknown;
  let targetId: unknown;
  try {
    tableName = candidate.table_name;
    context = candidate.context;
    targetId = candidate.target_id;
  } catch {
    // Untrusted candidate identity accessors cannot establish any match.
    return "other";
  }
  if (tableName !== lookup.table_name) return "other";
  if (context === SPREADSHEET_AUDIT_PK_V1_CONTEXT) {
    return targetId === lookup.v1.target_id &&
      parseSpreadsheetAuditIdentityV1({ context, target_id: targetId }) !== null
      ? "v1_exact" : "other";
  }
  if (context !== lookup.legacy.context ||
      targetId !== lookup.legacy.target_id) return "other";

  const expectedPk = parseSpreadsheetAuditIdentityV1(lookup.v1);
  if (!expectedPk) return "legacy_ambiguous";
  let snapshots: readonly unknown[];
  try {
    snapshots = [candidate.before_json, candidate.after_json];
  } catch {
    // The row identifies a possible legacy match, but snapshot proof is bad.
    return "legacy_ambiguous";
  }
  const parts: string[] = [];
  for (const snapshot of snapshots) {
    if (snapshot === null) continue;
    // JSON.parse coerces objects via toString(). A malformed D1/HTTP row
    // must never prove a legacy PK solely by providing coercible non-TEXT.
    // The audit/history response budget is in UTF-8 bytes, not JS UTF-16
    // code units. Multibyte PK values must not bypass the bounded parser.
    // Check code units first to avoid allocating for obviously huge inputs.
    if (typeof snapshot !== "string" || !isBoundedAuditHistoryText(snapshot)) {
      return "legacy_ambiguous";
    }
    try {
      const value: unknown = JSON.parse(snapshot);
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return "legacy_ambiguous";
      }
      const data = value as Record<string, unknown>;
      const present = expectedPk.every(([key, expected]) => {
        if (!Object.prototype.hasOwnProperty.call(data, key)) return false;
        const value = data[key];
        if (typeof value === "string") {
          return value !== "[REDACTED]" &&
            // An audit sanitizer can truncate a PK; that cannot prove identity.
            !value.endsWith("…[truncated]");
        }
        // D1's raw INTEGER PRIMARY KEY snapshot is a JS number, although
        // the CRUD/legacy target_id PK is a bound string. Accept this only
        // when the exact, safe integer's canonical decimal bytes equal the
        // requested component. A numeric mismatch or an unsafe/rounded
        // integer remains ambiguous; never use Number(expected) coercion.
        return typeof value === "number" && Number.isSafeInteger(value) &&
          String(value) === expected;
      });
      if (!present) return "legacy_ambiguous";
      parts.push(expectedPk.every(([key, expected]) =>
        (typeof data[key] === "number" ? String(data[key]) : data[key]) === expected,
      ) ? "match" : "other");
    } catch {
      return "legacy_ambiguous";
    }
  }
  if (parts.length === 0) return "legacy_ambiguous";
  if (parts.every((x) => x === "match")) return "legacy_snapshot_exact";
  if (parts.every((x) => x === "other")) return "other";
  return "legacy_ambiguous";
}
