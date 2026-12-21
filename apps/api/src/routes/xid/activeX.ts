/**
 * MIG-0636 U02 / SA-098: choose an approved, linked X identity.
 * CURRENT contract: src/lib/actions/xid.ts#setActiveXId.
 * No Next cache invalidation is required by the Hono API; browser clients
 * invalidate their session display after a successful response.
 */
import { SetActiveXBodySchema } from "@flamenode/contracts";
import { normalizeXId } from "@flamenode/domain/xid";
import { evaluateCostGuardCore } from "@flamenode/domain/admin";
import { mapAuditSettings, type AuditSettingsRow } from "@flamenode/server-core/audit/settings";
import { expectedRowCondition } from "@flamenode/server-core/audit/expectedRowCondition";
import { mutateWithAudit } from "@flamenode/server-core/audit/mutate";
import { sql } from "@flamenode/server-core/sql";
import { Hono } from "hono";
import { actorSnapshotFromRow } from "@flamenode/server-core/audit/logger";
import { evaluateAdminWriteGuard, writeGuardDenyResponse } from "../../middleware/writeOrigin.ts";
import { dbMiddleware } from "../../middleware/db.ts";
import {
  TERMS_REACCEPT_REQUIRED_CTE_SQL,
  TERMS_REACCEPT_REQUIRED_CASE_SQL,
} from "../personal/context.ts";

import type { AppEnv } from "../../env.ts";
import { auditPreloaded } from "../admin/body.ts";
import { limitXIdActionBody } from "../../middleware/bodyLimit.ts";

const USER_NOT_FOUND = "ユーザーが見つかりません。";
const LINK_NOT_FOUND = "この X ID は現在のアカウントに紐づいていません。";
const NOT_APPROVED = "承認済みの X ID だけをアクティブにできます。";
const MUTATION_FAILED = "アクティブ X ID の変更に失敗しました。再読み込みしてお試しください。";
/**
 * SEC-726: an approved legacy X ID must remain readable by the Auth.js
 * session after SA-098 selects it. Match SEC-713's SQL-side session limit,
 * not the narrower canonical 20-ASCII-handle input contract.
 * Local to SA-098: the shared session reader belongs to PR #714.
 */
const MAX_SELECTED_LEGACY_X_CODEPOINTS = 128;
const MAX_SELECTED_LEGACY_X_UTF8_BYTES = 512;

// CURRENT's SQL candidate discovery is intentionally different from its
// final JS trim -> remove leading @ -> lowercase decision. For a bounded
// group of ASCII handle characters and ECMAScript whitespace we can prove
// the latter exactly in SQL, without adding a D1 statement or raw-ID DTO.
// This is a proof scope, NOT a new limit on accepted legacy identities.
// Unproved groups keep the existing resolver pending broader parity work.
const XID_RESOLUTION_PROOF_MAX_VALUES = 32;
const XID_RESOLUTION_PROOF_MAX_BYTES = 512;
const XID_JS_TRIM_CODEPOINTS = [
  9, 10, 11, 12, 13, 32, 160, 5760,
  8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202,
  8232, 8233, 8239, 8287, 12288, 65279,
] as const;
const XID_JS_TRIM_SQL = `char(${XID_JS_TRIM_CODEPOINTS.join(",")})`;
function asciiFinalResolutionSql(column: string): string {
  return `lower(ltrim(trim(${column}, ${XID_JS_TRIM_SQL}), '@'))`;
}
// Keep the proof's raw input guard and the exact ECMAScript whitespace
// alphabet. Use bounded materialized stages instead of three repeated
// 19-deep replacement expressions in the full selected-identity SELECT.
// Keep an ASCII separator so malformed bytes cannot splice into whitespace.
// ASCII inputs skip the replacements; unsupported inputs keep the previous
// resolver's behavior rather than acquiring a new authorization policy.
function asciiProofSql(column: string): string {
  return `length(CAST(${column} AS BLOB)) = length(${column})
    AND ${column} NOT GLOB ('*[^a-zA-Z0-9_@' || char(9,10,11,12,13,32) || ']*')`;
}
const XID_RESOLUTION_RAW_INVALID_SQL = `typeof(value) <> 'text'
  OR instr(value, char(0)) <> 0
  OR length(CAST(value AS BLOB)) > ${XID_RESOLUTION_PROOF_MAX_BYTES}`;
const XID_RESOLUTION_PROOF_STAGES_SQL = Array.from({ length: 4 }, (_, i) => {
  const part = XID_JS_TRIM_CODEPOINTS.slice(6 + i * 5, 6 + (i + 1) * 5)
    .reduce<string>((expr, codepoint) => `replace(${expr}, char(${codepoint}), ' ')`, "value");
  const projection = i === 0
    ? `CASE WHEN ${XID_RESOLUTION_RAW_INVALID_SQL} THEN NULL
        WHEN ${asciiProofSql("value")} THEN value ELSE ${part} END AS value,
        CASE WHEN ${XID_RESOLUTION_RAW_INVALID_SQL} THEN 0
        WHEN ${asciiProofSql("value")} THEN 1 ELSE 0 END AS ascii_ok`
    : `CASE WHEN ascii_ok = 1 THEN value ELSE ${part} END AS value, ascii_ok`;
  return `resolution_proof_stage_${i + 1} AS MATERIALIZED (
    SELECT ${projection} FROM ${i === 0 ? "resolution_proof_inputs" : `resolution_proof_stage_${i}`}
  )`;
}).join(",\n");
const XID_RESOLUTION_PROOF_SQL = `CASE WHEN value IS NULL THEN 0
  WHEN ascii_ok = 1 THEN 1 WHEN ${asciiProofSql("value")} THEN 1 ELSE 0 END`;

function isSessionSafeSelectedXId(value: string): boolean {
  if (!value || value.includes("\0")) return false;
  let codepoints = 0;
  for (const char of value) {
    // Unpaired UTF-16 surrogates are silently replaced by TextEncoder.
    // Reject rather than selecting/auditing a different stored identity.
    const scalar = char.codePointAt(0)!;
    if (scalar >= 0xd800 && scalar <= 0xdfff) return false;
    if (++codepoints > MAX_SELECTED_LEGACY_X_CODEPOINTS) return false;
  }
  return ACTIVE_X_UTF8_ENCODER.encode(value).byteLength <= MAX_SELECTED_LEGACY_X_UTF8_BYTES;
}
const ACTIVE_X_UTF8_ENCODER = new TextEncoder();


/**
 * SEC-716/726 S3 first-row budget: validate every user and guard/actor
 * projection *in SQLite*, before D1 serializes the first() JSON object.
 * The caps total ~10.1KiB (10,343B) of raw TEXT; even worst-case JSON control
 * escapes (6 bytes per input byte: 62,058B), numeric columns and field keys
 * stay strictly under D1's 64KiB (65,536B) first-row limit.
 *
 * A malformed/oversized legacy value is projected as NULL AND flagged for
 * private HTTP 503, except the exact direct no-op-only actor-snapshot receipts below.
 * Never truncate a value and then mutate/audit a different
 * identity. Each user column is explicitly mapped to avoid SELECT u.* leaks.
 */
const XID_USER_IMAGE_MAX_BYTES = 2048;
const XID_USER_TEXT_COLUMNS = [
  ['id', 128], ['name', 768], ['email', 512], ['image', XID_USER_IMAGE_MAX_BYTES],
  ['discord_id', 256], ['role', 32], ['accepted_terms_version_id', 128],
  ['active_x_user_id', 512],
] as const;
const XID_USER_NUMBER_COLUMNS = [
  'emailVerified', 'can_create_events', 'is_tos_accepted',
  'terms_reaccept_required', 'is_banned', 'is_notification_enabled',
  'onboarding_completed_at', 'last_guild_check', 'created_at',
] as const;
const EXTRA_TEXT_CAPS = {
  actorXName: 768,
  actorXIconUrl: 2048,
  operationMode: 32,
  // SA-019 (costGuardCommands.ts#MAX_DISABLED_FEATURES = 100) persists all 43
  // WRITE_FEATURE_KEYS as 924B compact JSON (42 non-xid_links keys = 912B);
  // 2048B covers every valid configuration + future growth while keeping the
  // worst-case 6x-escaped first-row projection strictly below 64KiB.
  disabledFeaturesJson: 2048,
  // SA-018 (costGuardCommands.ts#MAX_OVERRIDE_FEATURES = 8; 8 longest keys = 218B)
  // fits well inside 512B while offsetting the disabled_features_json headroom.
  costGuardExceptionFeaturesJson: 512,
  linkedApprovalStatus: 32,
} as const;
const XID_EXTRA_TEXT_COLUMNS = [
  ['active_x."x_name"', EXTRA_TEXT_CAPS.actorXName],
  ['active_x."icon_url"', EXTRA_TEXT_CAPS.actorXIconUrl],
  ['settings."operation_mode"', EXTRA_TEXT_CAPS.operationMode],
  ['settings."disabled_features_json"', EXTRA_TEXT_CAPS.disabledFeaturesJson],
  ['settings."cost_guard_exception_features_json"', EXTRA_TEXT_CAPS.costGuardExceptionFeaturesJson],
] as const;
const XID_EXTRA_NUMBER_COLUMNS = [
  'settings."cost_guard_exception_until"',
  'settings."audit_normal_retention_days"',
  'settings."audit_restorable_retention_days"',
  'settings."audit_long_retention_days"',
  'settings."audit_max_payload_bytes"',
  'settings."audit_compact_after_days"',
] as const;

function unsafeTextExpr(column: string, maxBytes: number): string {
  return `(${column} IS NOT NULL AND (typeof(${column}) <> 'text'
    OR length(CAST(${column} AS BLOB)) > ${maxBytes}))`;
}
function guardedTextExpr(column: string, maxBytes: number): string {
  return `CASE WHEN ${unsafeTextExpr(column, maxBytes)} THEN NULL ELSE ${column} END`;
}
function unsafeNumericExpr(column: string): string {
  return `typeof(${column}) NOT IN ('integer', 'real', 'null')`;
}
function guardedNumericExpr(column: string): string {
  return `CASE WHEN ${unsafeNumericExpr(column)} THEN NULL ELSE ${column} END`;
}
// Preserve canonical SQLite user row field order: audit before_json and
// expectedRowCondition compare the COMPLETE pre-mutation snapshot with CURRENT.
const XID_USER_COLUMN_ORDER = [
  'id', 'name', 'email', 'emailVerified', 'image', 'discord_id',
  'role', 'can_create_events', 'is_tos_accepted', 'accepted_terms_version_id',
  'terms_reaccept_required', 'is_banned', 'is_notification_enabled',
  'active_x_user_id', 'onboarding_completed_at', 'last_guild_check',
  'created_at',
] as const;
const XID_USER_SQL_PROJECTION = XID_USER_COLUMN_ORDER.map((name) => {
  const text = XID_USER_TEXT_COLUMNS.find(([n]) => n === name);
  const column = 'u."' + name + '"';
  return `${text
    ? guardedTextExpr(column, text[1])
    : guardedNumericExpr(column)} AS "${name}"`;
}).join(',\n      ');
// Only an exact direct no-op can omit an oversized TEXT audit-only icon.
// Byte equality avoids conflating SQLite and JS normalization. Alias-only,
// missing, wrong-type and different IDs retain the full fail-closed path.
// The same marker is checked again against the decoded identity in JS.
const XID_ACTOR_ICON_OMITTED_SQL = `CASE WHEN typeof(active_x."icon_url") = 'text'
  AND length(CAST(active_x."icon_url" AS BLOB)) > ${EXTRA_TEXT_CAPS.actorXIconUrl}
  AND typeof(u."active_x_user_id") = 'text'
  AND CAST(u."active_x_user_id" AS BLOB) = CAST(r.canonical_id AS BLOB)
  AND CAST(r.direct_id AS BLOB) = CAST(r.canonical_id AS BLOB)
  THEN 1 ELSE 0 END`;
// CURRENT's exact direct no-op returns before constructing an audit. Its actor
// profile image is needed only for a real mutation's strict audit snapshot.
// Omit an oversized TEXT image only for that exact no-op; JS rechecks receipt.
const XID_ACTOR_USER_IMAGE_OMITTED_SQL = `CASE WHEN typeof(u."image") = 'text'
  AND length(CAST(u."image" AS BLOB)) > ${XID_USER_IMAGE_MAX_BYTES}
  AND typeof(u."active_x_user_id") = 'text'
  AND CAST(u."active_x_user_id" AS BLOB) = CAST(r.canonical_id AS BLOB)
  AND CAST(r.direct_id AS BLOB) = CAST(r.canonical_id AS BLOB)
  THEN 1 ELSE 0 END`;
// The actor X display name is also audit-only on an exact direct no-op.
// Keep the same raw byte proof and decoded receipt validation as the icon.
const XID_ACTOR_NAME_OMITTED_SQL = `CASE WHEN typeof(active_x."x_name") = 'text'
  AND length(CAST(active_x."x_name" AS BLOB)) > ${EXTRA_TEXT_CAPS.actorXName}
  AND typeof(u."active_x_user_id") = 'text'
  AND CAST(u."active_x_user_id" AS BLOB) = CAST(r.canonical_id AS BLOB)
  AND CAST(r.direct_id AS BLOB) = CAST(r.canonical_id AS BLOB)
  THEN 1 ELSE 0 END`;
const XID_INVALID_SNAPSHOT_SQL = [
  ...XID_USER_TEXT_COLUMNS.map(([name, bytes]) =>
    name === 'image'
      ? `(${unsafeTextExpr('u."' + name + '"', bytes)} AND (${XID_ACTOR_USER_IMAGE_OMITTED_SQL}) = 0)`
      : unsafeTextExpr('u."' + name + '"', bytes)),
  ...XID_USER_NUMBER_COLUMNS.map((name) =>
    unsafeNumericExpr('u."' + name + '"')),
  ...XID_EXTRA_TEXT_COLUMNS.map(([column, bytes]) =>
    column === 'active_x."icon_url"'
      ? `(${unsafeTextExpr(column, bytes)} AND (${XID_ACTOR_ICON_OMITTED_SQL}) = 0)`
      : column === 'active_x."x_name"'
        ? `(${unsafeTextExpr(column, bytes)} AND (${XID_ACTOR_NAME_OMITTED_SQL}) = 0)`
        : unsafeTextExpr(column, bytes)),
  ...XID_EXTRA_NUMBER_COLUMNS.map(unsafeNumericExpr),
].join(' OR ');

type RawUserRow = Record<string, string | number | null> & {
  id: string;
  active_x_user_id: string | null;
  invalid_gate_snapshot: number;
  actor_icon_omitted: number;
  actor_name_omitted: number;
  actor_user_image_omitted: number;
  linked_approval_status?: string | null;
  resolved_x_user_id?: string | null;
  derived_terms_reaccept_required?: number | null;
  actor_x_name?: string | null;
  actor_x_icon_url?: string | null;
  cg_settings_id?: string | null;
  cg_operation_mode?: string | null;
  cg_disabled_features_json?: string | null;
  cg_cost_guard_exception_until?: number | null;
  cg_cost_guard_exception_features_json?: string | null;
  cg_audit_normal_retention_days?: number | null;
  cg_audit_restorable_retention_days?: number | null;
  cg_audit_long_retention_days?: number | null;
  cg_audit_max_payload_bytes?: number | null;
  cg_audit_compact_after_days?: number | null;
};

type XidCostGuardSettings = AuditSettingsRow & {
  operation_mode: string | null;
  disabled_features_json: string | null;
  cost_guard_exception_until: number | null;
  cost_guard_exception_features_json: string | null;
};

/**
 * One read for CURRENT user snapshot and the selected linked-X approval.
 * An X alias resolves to the same canonical linked row as CURRENT
 * getLinkedXUserForAuthUser. Do not treat X ownership as authorization
 * without requiring the exact authenticated user link.
 */
async function loadSelectedIdentity(
  db: D1Database,
  authUserId: string,
  requestedXId: string,
): Promise<{
  user: Record<string, unknown>;
  linkedApproval: string | null;
  canonicalXId: string | null;
  tos: { is_tos_accepted: number; terms_reaccept_required: number };
  actorSnapshotJson: string | null;
  costGuardSettings: XidCostGuardSettings | null;
} | null> {
  // Identical fail-closed alias/direct collision policy to
  // @flamenode/domain/xid#decideCanonicalXUserResolution, in one D1 read.
  const row = await db.prepare(`
    ${TERMS_REACCEPT_REQUIRED_CTE_SQL},
    direct_candidates AS (
      SELECT id AS raw_id, lower(trim(ltrim(trim(id), '@'))) AS normalized_id,
             approval_status
      FROM x_users
      WHERE lower(trim(ltrim(trim(id), '@'))) = ?
    ),
    alias_candidates AS (
      SELECT a.alias_x_id AS raw_alias_id,
             lower(trim(ltrim(trim(a.alias_x_id), '@'))) AS normalized_alias_id,
             target.id AS raw_target_id,
             lower(trim(ltrim(trim(target.id), '@'))) AS target_id,
             target.approval_status AS target_status
      FROM x_user_aliases a
      LEFT JOIN x_users target
        ON lower(trim(ltrim(trim(target.id), '@'))) =
           lower(trim(ltrim(trim(a.x_user_id), '@')))
      WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) = ?
    ),
    resolution_proof_inputs AS (
      SELECT raw_id AS value FROM direct_candidates
      UNION ALL SELECT raw_alias_id FROM alias_candidates
      UNION ALL SELECT raw_target_id FROM alias_candidates WHERE raw_target_id IS NOT NULL
      LIMIT ${XID_RESOLUTION_PROOF_MAX_VALUES + 1}
    ),
    ${XID_RESOLUTION_PROOF_STAGES_SQL},
    resolution_scope AS MATERIALIZED (
      SELECT CASE WHEN ? = 1 AND (SELECT COUNT(*) FROM resolution_proof_inputs) <= ${XID_RESOLUTION_PROOF_MAX_VALUES}
        THEN CASE WHEN NOT EXISTS (
          SELECT 1 FROM resolution_proof_stage_4 WHERE (${XID_RESOLUTION_PROOF_SQL}) = 0
        ) THEN 1 ELSE 0 END
        ELSE 0 END AS exact_scope
    ),
    direct_matches AS (
      SELECT normalized_id, approval_status FROM direct_candidates
      CROSS JOIN resolution_scope scope
      WHERE scope.exact_scope = 0
        OR ${asciiFinalResolutionSql("raw_id")} = normalized_id
    ),
    alias_matches AS (
      SELECT CASE WHEN scope.exact_scope = 1
        THEN ${asciiFinalResolutionSql("raw_target_id")} ELSE target_id END AS target_id,
        target_status
      FROM alias_candidates
      CROSS JOIN resolution_scope scope
      WHERE scope.exact_scope = 0
        OR ${asciiFinalResolutionSql("raw_alias_id")} = normalized_alias_id
    ),
    -- Aggregate each candidate relation once. MIN is consumed only for a
    -- unique direct match or one distinct valid alias target; ambiguity still
    -- fails closed. Avoid repeated scalar expansion of the proof CTE chain.
    facts AS (
      SELECT direct.*, aliases.*
      FROM (
        SELECT COUNT(*) AS direct_count, MIN(normalized_id) AS direct_id,
          MIN(approval_status) AS direct_status FROM direct_matches
      ) direct
      CROSS JOIN (
        SELECT COUNT(*) AS alias_count,
          COUNT(DISTINCT target_id) AS alias_target_count,
          COUNT(CASE WHEN target_id IS NULL OR target_status IS NULL OR
            target_status NOT IN ('pending','approved','imported') THEN 1 END) AS invalid_alias_count,
          MIN(target_id) AS alias_target_id FROM alias_matches
      ) aliases
    ),
    resolved AS (
      SELECT CASE
        WHEN direct_count > 1 THEN NULL
        WHEN alias_count > 0 THEN CASE
          WHEN invalid_alias_count > 0 OR alias_target_count <> 1
            OR (direct_count = 1 AND direct_status IN ('pending','approved','imported')
                AND direct_id <> alias_target_id)
          THEN NULL ELSE alias_target_id END
        WHEN direct_count = 1 AND direct_status IN ('pending','approved','imported')
        THEN direct_id ELSE NULL
      END AS canonical_id, direct_id
      FROM facts
    ),
    -- SEC-726: even a short alias may resolve to a huge legacy ID. Bound in SQL.
    bounded_resolved AS MATERIALIZED (
      SELECT CASE WHEN canonical_id IS NOT NULL
        AND typeof(canonical_id) = 'text'
        AND instr(canonical_id, char(0)) = 0
        AND length(canonical_id) BETWEEN 1 AND ${MAX_SELECTED_LEGACY_X_CODEPOINTS}
        AND length(CAST(canonical_id AS BLOB)) <= ${MAX_SELECTED_LEGACY_X_UTF8_BYTES}
      THEN canonical_id ELSE NULL END AS canonical_id, direct_id
      FROM resolved
    )
    SELECT
      CASE WHEN ${XID_INVALID_SNAPSHOT_SQL} THEN 1 ELSE 0 END AS invalid_gate_snapshot,
      ${XID_ACTOR_ICON_OMITTED_SQL} AS actor_icon_omitted,
      ${XID_ACTOR_NAME_OMITTED_SQL} AS actor_name_omitted,
      ${XID_ACTOR_USER_IMAGE_OMITTED_SQL} AS actor_user_image_omitted,
      ${XID_USER_SQL_PROJECTION},
      ${TERMS_REACCEPT_REQUIRED_CASE_SQL} AS derived_terms_reaccept_required,
      ${guardedTextExpr('active_x."x_name"', EXTRA_TEXT_CAPS.actorXName)} AS actor_x_name,
      ${guardedTextExpr('active_x."icon_url"', EXTRA_TEXT_CAPS.actorXIconUrl)} AS actor_x_icon_url,
      settings.id AS cg_settings_id,
      ${guardedTextExpr('settings."operation_mode"', EXTRA_TEXT_CAPS.operationMode)} AS cg_operation_mode,
      ${guardedTextExpr('settings."disabled_features_json"', EXTRA_TEXT_CAPS.disabledFeaturesJson)} AS cg_disabled_features_json,
      ${guardedNumericExpr('settings."cost_guard_exception_until"')} AS cg_cost_guard_exception_until,
      ${guardedTextExpr('settings."cost_guard_exception_features_json"', EXTRA_TEXT_CAPS.costGuardExceptionFeaturesJson)} AS cg_cost_guard_exception_features_json,
      ${guardedNumericExpr('settings."audit_normal_retention_days"')} AS cg_audit_normal_retention_days,
      ${guardedNumericExpr('settings."audit_restorable_retention_days"')} AS cg_audit_restorable_retention_days,
      ${guardedNumericExpr('settings."audit_long_retention_days"')} AS cg_audit_long_retention_days,
      ${guardedNumericExpr('settings."audit_max_payload_bytes"')} AS cg_audit_max_payload_bytes,
      ${guardedNumericExpr('settings."audit_compact_after_days"')} AS cg_audit_compact_after_days,
      r.canonical_id AS resolved_x_user_id,
      (SELECT ${guardedTextExpr('x."approval_status"', EXTRA_TEXT_CAPS.linkedApprovalStatus)}
       FROM x_user_account_links l
       INNER JOIN x_users x ON x.id = l.x_user_id
       WHERE l.auth_user_id = u.id
         -- CURRENT getLinkedXUserForAuthUser requires the exact canonical link ID.
         -- Normalization resolves the identity; it must not broaden account membership.
         AND l.x_user_id = r.canonical_id
       LIMIT 1) AS linked_approval_status
    FROM "user" u
    CROSS JOIN bounded_resolved r
    LEFT JOIN x_users active_x ON active_x.id = u.active_x_user_id
    LEFT JOIN system_settings settings ON settings.id = 'default'
    WHERE u.id = ? LIMIT 1
  `).bind(requestedXId, requestedXId,
    Number(requestedXId.length > 0 && !/[^a-z0-9_]/.test(requestedXId)), authUserId).first<RawUserRow>();

  if (!row) return null;
  const {
    invalid_gate_snapshot, actor_icon_omitted, actor_name_omitted, actor_user_image_omitted,
    linked_approval_status, resolved_x_user_id, derived_terms_reaccept_required,
    actor_x_name, actor_x_icon_url,
    cg_settings_id, cg_operation_mode, cg_disabled_features_json,
    cg_cost_guard_exception_until, cg_cost_guard_exception_features_json,
    cg_audit_normal_retention_days, cg_audit_restorable_retention_days,
    cg_audit_long_retention_days, cg_audit_max_payload_bytes, cg_audit_compact_after_days,
    ...user
  } = row;
  if (invalid_gate_snapshot !== 0) {
    // The outer route maps this fixed, PII-free failure to private HTTP 503.
    throw new Error("invalid_sa098_first_row_projection");
  }
  if (actor_icon_omitted !== 0 && actor_icon_omitted !== 1) {
    throw new Error("invalid_sa098_actor_receipt");
  }
  if (actor_icon_omitted === 1 && (
    actor_x_icon_url !== null ||
    typeof user.active_x_user_id !== "string" ||
    user.active_x_user_id !== requestedXId ||
    user.active_x_user_id !== resolved_x_user_id ||
    !isSessionSafeSelectedXId(user.active_x_user_id) ||
    normalizeXId(user.active_x_user_id) !== resolved_x_user_id
  )) {
    throw new Error("invalid_sa098_actor_receipt");
  }
  if (actor_name_omitted !== 0 && actor_name_omitted !== 1) {
    throw new Error("invalid_sa098_actor_receipt");
  }
  if (actor_name_omitted === 1 && (
    actor_x_name !== null ||
    typeof user.active_x_user_id !== "string" ||
    user.active_x_user_id !== requestedXId ||
    user.active_x_user_id !== resolved_x_user_id ||
    !isSessionSafeSelectedXId(user.active_x_user_id) ||
    normalizeXId(user.active_x_user_id) !== resolved_x_user_id
  )) {
    throw new Error("invalid_sa098_actor_receipt");
  }
  if (actor_user_image_omitted !== 0 && actor_user_image_omitted !== 1) {
    throw new Error("invalid_sa098_actor_receipt");
  }
  if (actor_user_image_omitted === 1 && (
    user.image !== null ||
    typeof user.active_x_user_id !== "string" ||
    user.active_x_user_id !== requestedXId ||
    user.active_x_user_id !== resolved_x_user_id ||
    !isSessionSafeSelectedXId(user.active_x_user_id) ||
    normalizeXId(user.active_x_user_id) !== resolved_x_user_id
  )) {
    throw new Error("invalid_sa098_actor_receipt");
  }
  // Drizzle timestamp_ms columns are Date objects in CURRENT select().
  if (typeof user.emailVerified === "number") {
    (user as Record<string, unknown>).emailVerified = new Date(user.emailVerified);
  }
  return {
    user,
    // Missing settings is maintenance mode; never manufacture normal settings.
    // This is the SAME D1 read as the user/link/TOS snapshot, not a fourth
    // session + identity + CostGuard + strict audit preflight.
    costGuardSettings: cg_settings_id == null ? null : {
      operation_mode: cg_operation_mode ?? null,
      disabled_features_json: cg_disabled_features_json ?? null,
      cost_guard_exception_until: cg_cost_guard_exception_until ?? null,
      cost_guard_exception_features_json: cg_cost_guard_exception_features_json ?? null,
      audit_normal_retention_days: cg_audit_normal_retention_days!,
      audit_restorable_retention_days: cg_audit_restorable_retention_days!,
      audit_long_retention_days: cg_audit_long_retention_days!,
      audit_max_payload_bytes: cg_audit_max_payload_bytes!,
      audit_compact_after_days: cg_audit_compact_after_days!,
    },
    linkedApproval: linked_approval_status ?? null,
    canonicalXId: resolved_x_user_id ?? null,
    tos: {
      is_tos_accepted: user.is_tos_accepted === 1 ? 1 : 0,
      terms_reaccept_required: derived_terms_reaccept_required === 1 ? 1 : 0,
    },
    actorSnapshotJson: actor_icon_omitted === 1 || actor_name_omitted === 1 || actor_user_image_omitted === 1 ? null : JSON.stringify(actorSnapshotFromRow({
      discord_id: typeof user.discord_id === "string" ? user.discord_id : null,
      discord_name: typeof user.name === "string" ? user.name : null,
      active_x_user_id: typeof user.active_x_user_id === "string" ? user.active_x_user_id : null,
      user_image: typeof user.image === "string" ? user.image : null,
      x_name: actor_x_name ?? null,
      x_icon_url: actor_x_icon_url ?? null,
    })),
  };
}

/**
 * SA-098 one-read guard: trusted origin and resolved session were verified
 * by the parent router, and the single SELECT supplies the user/TOS snapshot,
 * canonical linked X authorization and exact audit actor snapshot. Together
 * with CostGuard and strict audit actor-X validation this stays at 3 D1
 * pre-reads (MIG-0636 S3) without weakening the audit.
 */
export const activeXRoutes = new Hono<AppEnv>();
activeXRoutes.post("/", limitXIdActionBody("SA-098"), async (c, next) => {
  const sessionUser = c.get("user");
  if (c.get("sessionState") === "unavailable") {
    return writeGuardDenyResponse(c, "database_unavailable", 503);
  }
  if (!sessionUser) return writeGuardDenyResponse(c, "unauthenticated", 401);
  // A Worker D1 binding getter can synchronously throw provider-specific
  // exceptions. Resolve once and reuse the same validated binding for both
  // the identity and CostGuard reads; never leak the exception to Hono.
  let db: D1Database | undefined;
  try {
    db = c.env?.DB;
  } catch {
    return writeGuardDenyResponse(c, "db_unavailable", 503);
  }
  if (!db) return writeGuardDenyResponse(c, "db_unavailable", 503);

  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return c.json({ ok: false, message: "入力内容を確認してください。" }, 400);
  }
  const parsed = SetActiveXBodySchema.safeParse(raw);
  const xUserId = parsed.success ? normalizeXId(parsed.data.x_user_id) : "";
  if (!xUserId) return c.json({ ok: false, message: "X ID が指定されていません。" }, 400);
  // A successful switch to an identity rejected by the next session read
  // would lock the user out of the endpoint needed to switch back.
  if (!isSessionSafeSelectedXId(xUserId)) {
    return c.json({ ok: false, message: LINK_NOT_FOUND }, 403);
  }

  let selected: Awaited<ReturnType<typeof loadSelectedIdentity>>;
  try {
    selected = await loadSelectedIdentity(db, sessionUser.id, xUserId);
  } catch {
    return writeGuardDenyResponse(c, "db_unavailable", 503);
  }

  const outcome = await evaluateAdminWriteGuard({
    user: sessionUser,
    hasDb: true,
    originOk: true, // Parent originGuardMiddleware ran before session.
    requiredRole: null,
    loadTosState: async () => selected?.tos ?? null,
  });
  if (!outcome.ok) return writeGuardDenyResponse(c, outcome.reason, outcome.status);
  if (!selected) return c.json({ ok: false, message: USER_NOT_FOUND }, 404);

  // CostGuard uses the settings returned in the identity SELECT. Retain the
  // same domain core and audit retention mapping as costGuardMiddleware;
  // strict actor-X pair validation still runs in mutateWithAudit.
  if (!selected.costGuardSettings) {
    return writeGuardDenyResponse(c, "maintenance_mode", 503);
  }
  const cost = evaluateCostGuardCore({
    feature: "xid_links",
    operationMode: selected.costGuardSettings.operation_mode,
    disabledFeaturesJson: selected.costGuardSettings.disabled_features_json,
    exceptionUntil: selected.costGuardSettings.cost_guard_exception_until,
    exceptionFeaturesJson: selected.costGuardSettings.cost_guard_exception_features_json,
    now: Math.floor(Date.now() / 1000),
  });
  if (cost.blocked) {
    return writeGuardDenyResponse(c,
      cost.reason === "mode" ? "maintenance_mode" : "cost_guard_blocked", 503);
  }
  c.set("auditSettings", mapAuditSettings(selected.costGuardSettings));
  if (!selected.canonicalXId || !selected.linkedApproval) {
    return c.json({ ok: false, message: LINK_NOT_FOUND }, 403);
  }
  if (selected.linkedApproval !== "approved") {
    return c.json({ ok: false, message: NOT_APPROVED }, 403);
  }

  // Recheck the resolved ID, not just the request: a short alias may point
  // at a legacy ID that is unrepresentable by the next Auth.js session.
  if (!isSessionSafeSelectedXId(selected.canonicalXId)) {
    return c.json({ ok: false, message: LINK_NOT_FOUND }, 403);
  }

  // An omitted audit-only actor field has an explicit no-mutation receipt.
  // Never synthesize a truncated actor snapshot for a possible update.
  c.set("actorSnapshotJsonById", selected.actorSnapshotJson === null
    ? {} : { [sessionUser.id]: selected.actorSnapshotJson });
  c.set("xidSelected", { before: selected.user, canonicalXId: selected.canonicalXId });
  await next();
}, dbMiddleware, async (c) => {
  const userId = c.get("user")!.id;
  const { before, canonicalXId } = c.get("xidSelected");
  const persistedActiveXId = before.active_x_user_id;
  if (typeof persistedActiveXId === "string" &&
      normalizeXId(persistedActiveXId) === canonicalXId) {
    // SEC-726: normalization can hide a legacy raw value outside the next
    // session's bounds (for example @ + 128 ASCII codepoints). A no-op
    // must not claim a usable selection while leaving that value in D1.
    // Do not silently repair or audit a different identity here. Preserve
    // the CURRENT no-write behavior for session-safe legacy spellings.
    if (!isSessionSafeSelectedXId(persistedActiveXId)) {
      return writeGuardDenyResponse(c, "db_unavailable", 503);
    }
    return c.json({ ok: true, message: "すでにこの X ID がアクティブです。" });
  }

  // Defense in depth: the no-op-only receipt cannot enter the mutation
  // path, even if the earlier identity checks and this branch ever disagree.
  if (!Object.hasOwn(c.get("actorSnapshotJsonById") ?? {}, userId)) {
    return writeGuardDenyResponse(c, "db_unavailable", 503);
  }
  const after = { ...before, active_x_user_id: canonicalXId };
  try {
    await mutateWithAudit(c.get("db"), {
      mutationStatements: [
        c.get("db").run(sql`UPDATE "user" SET active_x_user_id = ${canonicalXId}
          WHERE id = ${userId} AND (${expectedRowCondition({ expectedCurrent: before })})
            -- Recheck exact approved membership in the same UPDATE. The
            -- strict audit actor-pair read precedes the batch; revocation
            -- after that read must not leave an unlinked Active X selected.
            AND EXISTS (
              SELECT 1
              FROM x_user_account_links AS selected_link
              INNER JOIN x_users AS selected_x ON selected_x.id = selected_link.x_user_id
              WHERE selected_link.auth_user_id = ${userId}
                AND selected_link.x_user_id = ${canonicalXId}
                AND selected_x.approval_status = 'approved'
            )`),
      ],
      expectedMutationChanges: [1],
      preloaded: auditPreloaded(c),
      audits: [{
        table_name: "user",
        target_id: userId,
        operation: "UPDATE",
        before: { ...before },
        after: { ...after },
        actor_user_id: userId,
        actor_x_user_id: canonicalXId,
        retention_class: "normal",
      }],
    });
  } catch {
    return c.json({ ok: false, message: MUTATION_FAILED }, 500);
  }
  return c.json({ ok: true, message: "アクティブ X ID を切り替えました。" });
});
