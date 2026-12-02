/**
 * MIG-0602 U02: CostGuard check for admin write routes.
 *
 * Mirrors CURRENT src/lib/auth/writeGuard.ts evaluateCostGuard + the position
 * of the check (right after identity, before any handler work):
 *   - system_settings "default" row missing -> maintenance_mode (503)
 *   - operation_mode / disabled_features blocked -> maintenance_mode / cost_guard_blocked (503)
 *   - read error -> cost_guard_blocked (503)
 * Decision logic is @flamenode/domain/admin evaluateCostGuardCore (shared).
 */
import {
  evaluateCostGuardCore,
  WRITE_FEATURE_KEYS,
  type WriteFeatureKey,
} from "@flamenode/domain/admin";
import type { Context, Next } from "hono";
import { mapAuditSettings, type AuditSettingsRow } from "@flamenode/server-core/audit/settings";
import type { AuditLogSettings } from "@flamenode/server-core/audit/types";
import { MAX_SINGLE_ROW_LIMIT } from "../lib/limits.ts";
import { writeGuardDenyResponse } from "./writeOrigin.ts";

// Keep joined and standalone admission receipts small without changing CostGuard's
// exception-first decision order. Invalid input remains invalid JSON, not NULL.
const KNOWN_WRITE_FEATURE_BLOBS_SQL = WRITE_FEATURE_KEYS.map(
  (key) => "CAST('" + key.replaceAll("'", "''") + "' AS BLOB)",
).join(",");
export function compactWriteFeatureListSql(
  col: 's."disabled_features_json"' | 's."cost_guard_exception_features_json"',
): string {
  return `CASE
    WHEN ${col} IS NULL OR (typeof(${col})='text' AND length(CAST(${col} AS BLOB))=0) THEN NULL
    WHEN typeof(${col})<>'text' OR instr(CAST(${col} AS BLOB), X'00')>0 THEN '!'
    WHEN json_valid(${col})<>1 THEN '!'
    WHEN json_type(${col})<>'array' THEN '!'
    WHEN json_array_length(${col})>100 THEN '!'
    WHEN EXISTS (
      SELECT 1 FROM json_each(${col}) AS j
      WHERE j.type<>'text' OR CAST(j.atom AS BLOB) NOT IN (${KNOWN_WRITE_FEATURE_BLOBS_SQL})
    ) THEN '!'
    ELSE (SELECT json_group_array(v) FROM (
      SELECT DISTINCT j.atom AS v FROM json_each(${col}) AS j ORDER BY v
    ))
  END`;
}

// Only these canonical mode strings are consumed by CostGuard. Preserve
// recognized values and NULL; an unknown value remains non-allowing without
// copying arbitrary TEXT/BLOB bytes into the request-local receipt. Compare
// bytes explicitly so a case-insensitive collation cannot widen acceptance.
export const COMPACT_COST_GUARD_MODE_SQL = `CASE
  WHEN s."operation_mode" IS NULL THEN NULL
  WHEN typeof(s."operation_mode")='text'
    AND CAST(s."operation_mode" AS BLOB) IN (
      CAST('normal' AS BLOB), CAST('economy' AS BLOB),
      CAST('read_only' AS BLOB), CAST('static_only' AS BLOB),
      CAST('maintenance' AS BLOB)
    ) THEN s."operation_mode"
  ELSE '!'
END`;

// The domain uses exceptionUntil only in a numeric relational comparison.
// Oversized legacy TEXT may contain padding around a JS numeric string
// (e.g. hexadecimal); SQLite CAST would change that decision. A subset of
// ASCII characters cannot occur anywhere in an ECMAScript numeric string,
// and x/X/o/O can occur at most once (as a radix prefix). Map only those
// provably nonnumeric strings to a fixed nonnumeric marker. Otherwise strip
// ECMAScript edge whitespace (including Unicode space separators and BOM).
// For a fully validated ASCII unsigned radix literal,
// dropping leading zeroes preserves its Number value. A significant length
// above 256 hex / 342 octal / 1024 binary digits proves overflow to Infinity.
// Shorter literals keep all significant digits, including rounding boundaries.
// After exact ECMAScript edge trimming, a numeric string contains only ASCII
// characters in the union of decimal, unsigned radix and Infinity grammars.
// A remaining multibyte character or a character outside that union proves
// NaN (including interior whitespace). After the exact radix and alphabet
// cases, validate the remaining decimal grammar: optional leading sign,
// a mantissa with at least one digit and at most one dot, and an optional
// e/E with signed nonempty decimal digits. Empty and exact signed Infinity
// remain numeric. Invalid numeric-looking ASCII becomes the fixed marker;
// valid decimal text keeps its exact Number value (including signed zero,
// overflow and rounding). For still-oversized validated decimals, discard
// only redundant integer leading zeroes, fractional trailing zeroes, and
// exponent leading zeroes. Omit a zero exponent or an exponent on zero;
// preserve the prior compact receipt if it fits 8192 ASCII bytes.
// Otherwise normalize the already-validated decimal to scientific notation.
// Binary64 rounding midpoints have at most 768 significant decimal digits:
// an odd integer of at most 54 bits times 2^k, k >= -1075, so
// (2^54-1)*5^1075 has 768 digits; integer midpoints have <=309.
// Retain the first 768 significant digits and one nonzero sticky digit
// if the (trailing-zero-stripped) tail is nonempty. This preserves the
// relation to every rounding midpoint and signed zero. Never cast to REAL.
// The adjusted decimal exponent is an exact INTEGER; >18 exponent digits
// dominate any SQLite string length. Exponents outside [-324,308] are
// certainly signed zero/infinity. Newly compacted receipts are <=777 bytes.
// D1 Workers Binding API reads BLOB as an array of bytes. Two or more
// bytes stringify with a comma and cannot be a JS numeric string; use the
// same nonnumeric marker without transferring the BLOB. Empty and one-byte
// arrays can coerce to numbers, so preserve those values exactly.
// For oversized TEXT with an early raw NUL, preserve the exact byte prefix
// including that NUL; later bytes cannot affect Number on a full decoder (NaN)
// or a prefix-only decoder. Do not drop the NUL itself or change the prefix.
// For a late NUL, compact its NUL-free prefix using the same exact Number
// grammar, reserving one byte for the NUL. Full decoders still yield NaN;
// prefix-only decoders retain their original binary64 comparison (including
// signed zero). This bounds the raw expiry receipt, not provider wire bytes,
// the complete legacy row, or SQL/Workerd CPU.
export const COMPACT_COST_GUARD_EXCEPTION_UNTIL_SQL = `CASE
  WHEN typeof(s."cost_guard_exception_until") = 'blob'
    AND length(s."cost_guard_exception_until") > 1 THEN '!'
  WHEN typeof(s."cost_guard_exception_until") = 'text'
    AND length(CAST(s."cost_guard_exception_until" AS BLOB)) > 8192
    AND instr(CAST(s."cost_guard_exception_until" AS BLOB), X'00') BETWEEN 1 AND 8192
  THEN CAST(substr(CAST(s."cost_guard_exception_until" AS BLOB), 1,
    instr(CAST(s."cost_guard_exception_until" AS BLOB), X'00')) AS TEXT)
  WHEN typeof(s."cost_guard_exception_until") = 'text'
    AND length(CAST(s."cost_guard_exception_until" AS BLOB)) > 8192
  THEN (
    WITH expiry_input(raw, nul, budget) AS MATERIALIZED (
      SELECT CASE WHEN instr(CAST(s."cost_guard_exception_until" AS BLOB), X'00') = 0
        THEN s."cost_guard_exception_until"
        ELSE CAST(substr(CAST(s."cost_guard_exception_until" AS BLOB), 1,
          instr(CAST(s."cost_guard_exception_until" AS BLOB), X'00')-1) AS TEXT) END,
        instr(CAST(s."cost_guard_exception_until" AS BLOB), X'00'),
        CASE WHEN instr(CAST(s."cost_guard_exception_until" AS BLOB), X'00') = 0 THEN 8192 ELSE 8191 END
    ), compacted(receipt, nul) AS MATERIALIZED (
      SELECT CASE
    WHEN raw GLOB '*[GHJKLMNPQRSTUVWYZghjklmpqrsuvwz_:@!?;,/(){}=]*'
      OR raw GLOB '*[xXoO]*[xXoO]*'
    THEN '!'
    ELSE (
      WITH trimmed(v) AS MATERIALIZED (
        SELECT trim(raw, char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))
      ), radix(v, prefix, digits) AS MATERIALIZED (
        SELECT v, lower(substr(v,1,2)), substr(v,3) FROM trimmed
      )
      SELECT CASE WHEN length(CAST(v AS BLOB)) = length(v)
        AND length(digits) > 0
        AND ((prefix = '0x' AND digits NOT GLOB '*[^0-9a-fA-F]*')
          OR (prefix = '0o' AND digits NOT GLOB '*[^0-7]*')
          OR (prefix = '0b' AND digits NOT GLOB '*[^01]*'))
        THEN (SELECT CASE
          WHEN length(significant) > CASE prefix WHEN '0x' THEN 256 WHEN '0o' THEN 342 ELSE 1024 END
            THEN 'Infinity'
          WHEN significant = '' THEN prefix || '0'
          ELSE prefix || significant END
          FROM (SELECT ltrim(digits,'0') AS significant))
        WHEN length(CAST(v AS BLOB)) <> length(v)
          OR v GLOB '*[^0-9a-fA-FxXoO+.Inity-]*' THEN '!'
        WHEN v COLLATE BINARY IN ('', 'Infinity', '+Infinity', '-Infinity') THEN v
        ELSE (
          WITH unsigned_decimal(body) AS MATERIALIZED (
            SELECT CASE WHEN substr(v,1,1) IN ('+', '-') THEN substr(v,2) ELSE v END
          ), decimal_parts(mantissa, exponent) AS MATERIALIZED (
            SELECT CASE WHEN instr(lower(body),'e')=0 THEN body
                        ELSE substr(body,1,instr(lower(body),'e')-1) END,
                   CASE WHEN instr(lower(body),'e')=0 THEN NULL
                        ELSE substr(body,instr(lower(body),'e')+1) END
            FROM unsigned_decimal
          ), exponent_digits(mantissa, digits, exponent_sign) AS MATERIALIZED (
            SELECT mantissa, CASE WHEN substr(exponent,1,1) IN ('+', '-')
                   THEN substr(exponent,2) ELSE exponent END,
                   CASE WHEN substr(exponent,1,1)='-' THEN '-' ELSE '' END
            FROM decimal_parts
          )
          SELECT CASE WHEN mantissa GLOB '*[0-9]*'
            AND mantissa NOT GLOB '*[^0-9.]*'
            AND mantissa NOT GLOB '*.*.*'
            AND (digits IS NULL OR (length(digits)>0 AND digits NOT GLOB '*[^0-9]*'))
            THEN CASE WHEN length(v) <= budget THEN v ELSE (
              WITH decimal_fields(whole, fraction, exponent_sign, exponent_value) AS MATERIALIZED (
                SELECT ltrim(CASE WHEN instr(mantissa,'.')=0 THEN mantissa
                  ELSE substr(mantissa,1,instr(mantissa,'.')-1) END,'0'),
                  rtrim(CASE WHEN instr(mantissa,'.')=0 THEN ''
                    ELSE substr(mantissa,instr(mantissa,'.')+1) END,'0'),
                  exponent_sign, ltrim(digits,'0')
              )
              SELECT CASE WHEN
                (CASE WHEN substr(v,1,1)='-' THEN 1 ELSE 0 END)
                + max(1,length(whole))
                + CASE WHEN fraction='' THEN 0 ELSE 1+length(fraction) END
                + CASE WHEN (whole='' AND fraction='') OR exponent_value IS NULL OR exponent_value=''
                  THEN 0 ELSE 1+length(exponent_sign)+length(exponent_value) END <= budget
              THEN CASE WHEN substr(v,1,1)='-' THEN '-' ELSE '' END ||
                CASE WHEN whole='' THEN '0' ELSE whole END ||
                CASE WHEN fraction='' THEN '' ELSE '.' || fraction END ||
                CASE WHEN (whole='' AND fraction='') OR exponent_value IS NULL OR exponent_value=''
                  THEN '' ELSE 'e' || exponent_sign || exponent_value END
              ELSE (
                WITH significant_fields(sign, sig, base_exp, exp_sign, exp_digits) AS MATERIALIZED (
                  SELECT CASE WHEN substr(v,1,1)='-' THEN '-' ELSE '' END,
                    rtrim(ltrim(whole || fraction,'0'),'0'),
                    CASE WHEN whole<>'' THEN length(whole)-1
                      ELSE -(length(fraction)-length(ltrim(fraction,'0')))-1 END,
                    exponent_sign, exponent_value
                ), adjusted(sign, sig, exp) AS MATERIALIZED (
                  SELECT sign, sig, CASE WHEN length(exp_digits)>18 THEN
                    CASE WHEN exp_sign='-' THEN -1000000000000000000 ELSE 1000000000000000000 END
                    ELSE base_exp + CASE WHEN exp_sign='-' THEN -1 ELSE 1 END
                      * CAST(COALESCE(NULLIF(exp_digits,''),'0') AS INTEGER) END
                  FROM significant_fields
                ), bounded(sign, sig, exp) AS MATERIALIZED (
                  SELECT sign, CASE WHEN length(sig)>768 THEN substr(sig,1,768)||'1' ELSE sig END, exp
                  FROM adjusted
                )
                SELECT CASE WHEN sig='' OR exp < -324 THEN sign || '0'
                  WHEN exp > 308 THEN sign || 'Infinity'
                  ELSE sign || substr(sig,1,1) || '.' || substr(sig,2) || 'e' || CAST(exp AS TEXT) END
                FROM bounded
              ) END FROM decimal_fields
            ) END ELSE '!' END FROM exponent_digits
        ) END FROM radix
    )
      END, nul FROM expiry_input
    )
    SELECT receipt || CASE WHEN nul > 0 THEN char(0) ELSE '' END FROM compacted
  )
  ELSE s."cost_guard_exception_until"
END`;

// Audit settings in admission receipts are only a preload. The audit logger
// accepts a complete snapshot of nonnegative safe integers, otherwise its
// existing planner/runtime charge and execute the authoritative settings read.
// SQLite's INTEGER affinity can hold huge TEXT/BLOB values. Such values
// cannot be valid preloads; send NULL (still invalid), never a default or a
// numeric cast. Preserve every numeric value and the missing-row distinction.
// This bounds these five receipt fields, not the authoritative fallback read.
export function compactAuditSettingSql(column: keyof AuditSettingsRow): string {
  const col = `s."${column}"`;
  return `CASE WHEN typeof(${col}) IN ('integer', 'real', 'null')
    THEN ${col} ELSE NULL END`;
}

export type CostGuardRow = AuditSettingsRow & {
  operation_mode: string | null;
  disabled_features_json: string | null;
  cost_guard_exception_until: number | null;
  cost_guard_exception_features_json: string | null;
};

export type CostGuardDenyReason = "maintenance_mode" | "cost_guard_blocked";

/**
 * One system_settings read serves both CostGuard and the audit retention
 * settings (ZERO_1102 S3: at most 3 D1 pre-reads). auditSettings is the
 * mapAuditSettings result of the same row (CURRENT reads the same row twice).
 */
export type CostGuardSnapshot = {
  row: CostGuardRow | null;
  /** True only when the joined read and the source-specific fallback both failed. */
  unavailable?: boolean;
};

/** Read the canonical default row; used only on the joined-read fallback path. */
export async function loadCostGuardSettingsRow(
  db: D1Database,
): Promise<CostGuardRow | null> {
  return db
    .prepare(
      `SELECT ${COMPACT_COST_GUARD_MODE_SQL} AS operation_mode,
              ${compactWriteFeatureListSql('s."disabled_features_json"')} AS disabled_features_json,
              ${COMPACT_COST_GUARD_EXCEPTION_UNTIL_SQL} AS cost_guard_exception_until,
              ${compactWriteFeatureListSql('s."cost_guard_exception_features_json"')} AS cost_guard_exception_features_json,
              ${compactAuditSettingSql("audit_normal_retention_days")} AS audit_normal_retention_days,
              ${compactAuditSettingSql("audit_restorable_retention_days")} AS audit_restorable_retention_days,
              ${compactAuditSettingSql("audit_long_retention_days")} AS audit_long_retention_days,
              ${compactAuditSettingSql("audit_max_payload_bytes")} AS audit_max_payload_bytes,
              ${compactAuditSettingSql("audit_compact_after_days")} AS audit_compact_after_days
       FROM system_settings s WHERE s."id" = ? LIMIT ${MAX_SINGLE_ROW_LIMIT}`,
    )
    .bind("default")
    .first<CostGuardRow>();
}

export function evaluateCostGuardFromRow(
  row: CostGuardRow | null,
  feature: WriteFeatureKey,
  now: number = Math.floor(Date.now() / 1000),
): { denied: CostGuardDenyReason | null; auditSettings?: AuditLogSettings } {
  if (!row) return { denied: "maintenance_mode" };
  const decision = evaluateCostGuardCore({
    feature,
    operationMode: row.operation_mode,
    disabledFeaturesJson: row.disabled_features_json,
    exceptionUntil: row.cost_guard_exception_until,
    exceptionFeaturesJson: row.cost_guard_exception_features_json,
    now,
  });
  if (decision.blocked) {
    return {
      denied: decision.reason === "mode" ? "maintenance_mode" : "cost_guard_blocked",
    };
  }
  return { denied: null, auditSettings: mapAuditSettings(row) };
}

export function evaluateCostGuardSnapshot(
  snapshot: CostGuardSnapshot,
  feature: WriteFeatureKey,
  now: number = Math.floor(Date.now() / 1000),
): { denied: CostGuardDenyReason | null; auditSettings?: AuditLogSettings } {
  if (snapshot.unavailable) return { denied: "cost_guard_blocked" };
  return evaluateCostGuardFromRow(snapshot.row, feature, now);
}

/**
 * Existing standalone adapter. Routes outside the shared write guard keep
 * the same one-read behavior and fixed-code provider failure mapping.
 */
export async function evaluateCostGuardWithSettings(
  db: D1Database,
  feature: WriteFeatureKey,
  now: number = Math.floor(Date.now() / 1000),
): Promise<{ denied: CostGuardDenyReason | null; auditSettings?: AuditLogSettings }> {
  try {
    return evaluateCostGuardFromRow(await loadCostGuardSettingsRow(db), feature, now);
  } catch {
    return { denied: "cost_guard_blocked" };
  }
}

export async function evaluateCostGuard(
  db: D1Database,
  feature: WriteFeatureKey,
  now: number = Math.floor(Date.now() / 1000),
): Promise<CostGuardDenyReason | null> {
  return (await evaluateCostGuardWithSettings(db, feature, now)).denied;
}

/**
 * Run after writeGuardMiddleware (identity). All denials are HTTP 503.
 * On success sets the "auditSettings" request variable for mutateWithAudit.
 */
export function costGuardMiddleware(feature: WriteFeatureKey) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    // writeGuardMiddleware({ activeX }) already evaluated CostGuard itself.
    if (c.get("costGuardEvaluated") === true) {
      await next();
      return;
    }
    let db: D1Database | undefined;
    try {
      db = (c.env as { DB?: D1Database } | undefined)?.DB;
    } catch {
      // Do not expose a provider exception or fall through to mutation handlers.
      return writeGuardDenyResponse(c, "cost_guard_blocked", 503);
    }
    // writeGuardMiddleware already returned 503 db_unavailable without a DB.
    const snapshot = c.get("costGuardSnapshot") as CostGuardSnapshot | undefined;
    const result = snapshot
      ? evaluateCostGuardSnapshot(snapshot, feature)
      : db
        ? await evaluateCostGuardWithSettings(db, feature)
        : { denied: "cost_guard_blocked" as const };
    if (result.denied) {
      return writeGuardDenyResponse(c, result.denied, 503);
    }
    if (result.auditSettings) c.set("auditSettings", result.auditSettings);
    await next();
  };
}

