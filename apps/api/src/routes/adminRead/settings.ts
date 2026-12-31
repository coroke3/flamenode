import { Hono } from "hono";
import type {
  AdminApiEndpointsResponse,
  AdminPermissionSimulatorResponse,
  AdminAnnouncementDetailResponse,
  AdminAnnouncementListResponse,
  AdminAuditSettingsResponse,
  AdminRuleDetailResponse,
  AdminRulesResponse,
} from "@flamenode/contracts";
import type { AppEnv } from "../../env.ts";
import { MAX_JSON_COLUMN_BYTES } from "../personal/context.ts";
import { SPOTLIGHT_KEYS, permissionLabel, presetLabel, resolveStaffPermissionKeys } from "./permissions.ts";

// MIG-0626 settings-type admin screens. D1 budget (ZERO_1102 S2): <= 3 statements per request including the
// session lookup. All reads are row reads with a named LIMIT; nothing is packed into a JSON column.

/** CURRENT app/(admin)/admin/announcements/page.tsx .limit(50). */
const MAX_ANNOUNCEMENTS = 50;
/** CURRENT app/(admin)/admin/rules/page.tsx .limit(20). */
const MAX_RULE_VERSIONS = 20;
/** CURRENT rules page counts at most 30 users (reads 31 to know whether it is a lower bound). */
const MAX_REACCEPT_COUNT = 30;

// CURRENT src/lib/audit/retention.ts DEFAULT_AUDIT_LOG_SETTINGS (used when system_settings has no "default" row).
const DEFAULT_AUDIT_LOG_SETTINGS = {
  normal_retention_days: 30,
  restorable_retention_days: 180,
  long_audit_retention_days: 365,
  max_payload_bytes: 120_000,
  compact_after_days: 30,
} as const;

const NOT_FOUND = { error: "not_found" } as const;

export const adminSettingsRoutes = new Hono<AppEnv>();

// ---- /announcements (app/(admin)/admin/announcements/page.tsx) ----
adminSettingsRoutes.get("/announcements", async (c) => {
  // CURRENT receives repeated searchParams as arrays, which never match
  // the scalar filter vocabulary (even when every repeated value is equal).
  const audienceValues = c.req.queries("audience");
  const statusValues = c.req.queries("status");
  const audienceQ = audienceValues?.length === 1 ? audienceValues[0] : undefined;
  const statusQ = statusValues?.length === 1 ? statusValues[0] : undefined;
  const audience =
    audienceQ === "all" || audienceQ === "creators" || audienceQ === "admins" ? audienceQ : "any";
  const status = statusQ === "published" || statusQ === "draft" ? statusQ : "any";

  const conditions: string[] = [];
  const params: unknown[] = [];
  if (audience !== "any") {
    conditions.push("target_audience = ?");
    params.push(audience);
  }
  if (status === "published") conditions.push("is_published = 1");
  else if (status === "draft") conditions.push("is_published = 0");
  const where = conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "";
  const { results } = await c.env.DB.prepare(
    "SELECT id, title, is_published, publish_at, expire_at, updated_at FROM announcements" +
      where +
      " ORDER BY created_at DESC LIMIT ?",
  )
    .bind(...params, MAX_ANNOUNCEMENTS)
    .all<AdminAnnouncementListResponse["items"][number]>();
  const body: AdminAnnouncementListResponse = { audience, status, items: results };
  return c.json(body);
});

// ---- /announcements/:id (announcements/[id]/edit/page.tsx; missing row -> notFound()) ----
adminSettingsRoutes.get("/announcements/:id", async (c) => {
  const row = await c.env.DB.prepare(
    "SELECT id, title, body, severity, target_audience, is_published, publish_at, expire_at, updated_at FROM announcements WHERE id = ? LIMIT 1",
  )
    .bind(c.req.param("id"))
    .first<AdminAnnouncementDetailResponse["item"]>();
  if (!row) return c.json(NOT_FOUND, 404);
  const body: AdminAnnouncementDetailResponse = { item: row };
  return c.json(body);
});

// ---- /rules (rules/page.tsx) ----
const RULE_LIST_COLUMNS = "id, version_label, status, severity, published_at, updated_at";

adminSettingsRoutes.get("/rules", async (c) => {
  // Keep the same scalar-only filter contract as CURRENT announcements.
  const statusValues = c.req.queries("status");
  const statusQ = statusValues?.length === 1 ? statusValues[0] : undefined;
  const status =
    statusQ === "published" || statusQ === "draft" || statusQ === "archived" ? statusQ : "any";

  // Statement 2: the (<= 20) version rows and the current published row, kind-tagged in one UNION ALL.
  const listParams: unknown[] = [];
  let listWhere = "";
  if (status !== "any") {
    listWhere = " WHERE status = ?";
    listParams.push(status);
  }
  const { results } = await c.env.DB.prepare(
    "SELECT 'list' AS kind, id, version_label, status, severity, published_at, updated_at FROM (SELECT " +
      RULE_LIST_COLUMNS +
      " FROM terms_versions" +
      listWhere +
      " ORDER BY updated_at DESC LIMIT ?) " +
      "UNION ALL " +
      "SELECT 'published' AS kind, id, version_label, status, severity, published_at, updated_at FROM (SELECT " +
      RULE_LIST_COLUMNS +
      " FROM terms_versions WHERE status = 'published' ORDER BY published_at DESC, updated_at DESC LIMIT 1)",
  )
    .bind(...listParams, MAX_RULE_VERSIONS)
    .all<AdminRulesResponse["items"][number] & { kind: "list" | "published" }>();
  const items: AdminRulesResponse["items"] = [];
  let currentPublished: AdminRulesResponse["currentPublished"] = null;
  for (const { kind, ...row } of results) {
    if (kind === "list") items.push(row);
    else currentPublished = { id: row.id, version_label: row.version_label };
  }

  // Statement 3: users needing re-acceptance, counted up to 31 (CURRENT: getLatestPublishedMajorTerms +
  // termsReacceptRequiredCondition ... ORDER BY id LIMIT 31). A failure here is swallowed like CURRENT's try/catch.
  let reacceptRequiredCount = 0;
  let reacceptCountIsLowerBound = false;
  try {
    const row = await c.env.DB.prepare(
      `WITH required_major AS (
         SELECT id, published_at FROM terms_versions
         WHERE severity = 'major' AND published_at IS NOT NULL
         ORDER BY published_at DESC, updated_at DESC
         LIMIT 1
       )
       SELECT COUNT(*) AS n FROM (
         SELECT u.id FROM "user" u
         WHERE EXISTS (SELECT 1 FROM required_major WHERE published_at <> 0)
           AND u.is_tos_accepted = 1
           AND NOT (
             EXISTS (
               SELECT 1 FROM terms_versions accepted_terms
               WHERE accepted_terms.id = u.accepted_terms_version_id
                 AND accepted_terms.published_at IS NOT NULL
                 AND (accepted_terms.id = (SELECT id FROM required_major)
                   OR accepted_terms.published_at > (SELECT published_at FROM required_major))
             )
             OR EXISTS (
               SELECT 1 FROM user_tos_consents consent
               INNER JOIN terms_versions consent_terms ON consent_terms.id = consent.terms_version_id
               WHERE consent.user_id = u.id
                 AND consent_terms.published_at IS NOT NULL
                 AND (consent_terms.id = (SELECT id FROM required_major)
                   OR consent_terms.published_at > (SELECT published_at FROM required_major))
             )
           )
         ORDER BY u.id
         LIMIT ?
       )`,
    )
      .bind(MAX_REACCEPT_COUNT + 1)
      .first<{ n: number }>();
    // COUNT(*) over LIMIT 31 must return exactly one bounded integer receipt.
    // Do not coerce provider values (NaN becomes null in JSON, for example).
    const field = row && typeof row === "object" && !Array.isArray(row)
      ? Object.getOwnPropertyDescriptor(row, "n") : undefined;
    const n = field && Object.hasOwn(field, "value") ? field.value : undefined;
    if (typeof n !== "number" || !Number.isSafeInteger(n) ||
        n < 0 || n > MAX_REACCEPT_COUNT + 1) {
      throw new Error("invalid rules reaccept count receipt");
    }
    reacceptCountIsLowerBound = n > MAX_REACCEPT_COUNT;
    reacceptRequiredCount = Math.min(n, MAX_REACCEPT_COUNT);
  } catch {
    // Preserve CURRENT's zero/false fallback even if the diagnostic sink fails.
    try { console.error("[adminRead] rules reaccept count failed"); } catch { /* best effort */ }
  }

  const body: AdminRulesResponse = {
    status,
    items,
    currentPublished,
    reacceptRequiredCount,
    reacceptCountIsLowerBound,
  };
  return c.json(body);
});

// ---- /rules/:id (rules/[id]/edit/page.tsx; missing row -> notFound()) ----
adminSettingsRoutes.get("/rules/:id", async (c) => {
  const row = await c.env.DB.prepare(
    "SELECT id, version_label, body_markdown, severity, status FROM terms_versions WHERE id = ? LIMIT 1",
  )
    .bind(c.req.param("id"))
    .first<AdminRuleDetailResponse["item"]>();
  if (!row) return c.json(NOT_FOUND, 404);
  const body: AdminRuleDetailResponse = { item: row };
  return c.json(body);
});

// ---- /permissions/simulator?event_id&x_user_id (permissions/simulator/page.tsx; simulateEventPermissions) ----
// D1: session + 1 event_staff row. No input -> result null (the page renders the empty panel).
adminSettingsRoutes.get("/permissions/simulator", async (c) => {
  const eventId = (c.req.query("event_id") ?? "").trim();
  const rawX = (c.req.query("x_user_id") ?? "").trim();
  if (!eventId || !rawX) {
    const none: AdminPermissionSimulatorResponse = { eventId, xUserId: rawX, result: null };
    return c.json(none);
  }
  const xUserId = rawX.replace(/^@/, "") || null;
  const spotlight = (resolved: Set<string>) =>
    SPOTLIGHT_KEYS.map((key) => ({ key, label: permissionLabel(key), allowed: resolved.has(key) }));
  const empty: NonNullable<AdminPermissionSimulatorResponse["result"]> = {
    found: false,
    eventId,
    xUserId,
    displayName: null,
    preset: null,
    presetLabel: null,
    resolvedKeys: [],
    resolvedLabels: [],
    spotlight: spotlight(new Set()),
  };
  let result = empty;
  if (xUserId) {
    const row = await c.env.DB.prepare(
      "SELECT x_user_id, display_name, permission_preset, CASE WHEN typeof(custom_permission_keys_json) = 'text' AND length(CAST(custom_permission_keys_json AS BLOB)) <= ? THEN custom_permission_keys_json END AS custom_permission_keys_json FROM event_staff WHERE event_id = ? AND x_user_id = ? LIMIT 1",
    )
      .bind(MAX_JSON_COLUMN_BYTES, eventId, xUserId)
      .first<{
        x_user_id: string;
        display_name: string | null;
        permission_preset: string | null;
        custom_permission_keys_json: string | null;
      }>();
    if (row) {
      const preset = row.permission_preset ?? "public_staff";
      const resolved = resolveStaffPermissionKeys(row);
      const resolvedKeys = [...resolved].sort();
      result = {
        found: true,
        eventId,
        xUserId: row.x_user_id,
        displayName: row.display_name,
        preset,
        presetLabel: presetLabel(preset),
        resolvedKeys,
        resolvedLabels: resolvedKeys.map(permissionLabel),
        spotlight: spotlight(resolved),
      };
    }
  }
  const body: AdminPermissionSimulatorResponse = { eventId, xUserId: rawX, result };
  return c.json(body);
});

// ---- /api-endpoints (api-endpoints/page.tsx): events with the public export API on + public events to enable ----
const MAX_API_ENDPOINT_ROWS = 100;

// A count header distinguishes a truly empty result from a missing or
// truncated provider receipt. Counts cover the independently capped lists,
// not the uncapped tables. Every row is copied from own data fields.
function decodeApiEndpointTextReceipt(
  value: unknown,
  requireBlob: boolean,
  remainingRawBytes: number,
): { value: string | null; byteLength: number } | null {
  if (value === null) return { value: null, byteLength: 0 };
  if (!requireBlob) {
    return typeof value === "string" ? { value, byteLength: 0 } : null;
  }
  let bytes: Uint8Array;
  if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
  else if (value instanceof Uint8Array) bytes = value;
  else return null;
  try {
    if (bytes.byteLength > remainingRawBytes) return null;
    return {
      value: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      byteLength: bytes.byteLength,
    };
  } catch {
    return null;
  }
}

export function decodeApiEndpointsReceipt(results: unknown): AdminApiEndpointsResponse | null {
  try {
    if (!Array.isArray(results)) return null;
    // A provider receipt must be a dense array of own data slots. Never
    // invoke an inherited index, accessor, or proxy get trap to decode it.
    const lengthField = Object.getOwnPropertyDescriptor(results, "length");
    const length = lengthField && Object.hasOwn(lengthField, "value") ? lengthField.value : undefined;
    if (typeof length !== "number" || !Number.isSafeInteger(length) ||
        length < 1 || length > 1 + 2 * MAX_API_ENDPOINT_ROWS) return null;
    const rowAt = (index: number): unknown => {
      const field = Object.getOwnPropertyDescriptor(results, String(index));
      if (!field || !Object.hasOwn(field, "value")) throw new Error("invalid_receipt");
      return field.value;
    };
    const own = (row: unknown, key: string): unknown => {
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("invalid_receipt");
      const descriptor = Object.getOwnPropertyDescriptor(row, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value")) throw new Error("invalid_receipt");
      return descriptor.value;
    };
    const count = (value: unknown): value is number =>
      typeof value === "number" && Number.isSafeInteger(value) &&
      value >= 0 && value <= MAX_API_ENDPOINT_ROWS;
    const header = rowAt(0);
    if (own(header, "kind") !== -1) return null;
    const enabledCount = own(header, "enabled_count");
    const optionCount = own(header, "option_count");
    const rawBytesField = Object.getOwnPropertyDescriptor(header as object, "total_raw_bytes");
    const requireBlob = rawBytesField !== undefined;
    let expectedRawBytes: number | undefined;
    if (rawBytesField) {
      if (!Object.hasOwn(rawBytesField, "value") ||
          typeof rawBytesField.value !== "number" || !Number.isSafeInteger(rawBytesField.value) ||
          rawBytesField.value < 0 || rawBytesField.value > 48 * 1024) return null;
      expectedRawBytes = rawBytesField.value;
    }
    if (!count(enabledCount) || !count(optionCount) ||
        length !== 1 + enabledCount + optionCount) return null;
    const body: AdminApiEndpointsResponse = { rows: [], eventOptions: [] };
    const seenEnabled = new Set<string>();
    const seenOptions = new Set<string>();
    let remainingRawBytes = expectedRawBytes ?? 0;
    const decodeText = (row: unknown, key: string) => {
      const receipt = decodeApiEndpointTextReceipt(own(row, key), requireBlob, remainingRawBytes);
      if (receipt) remainingRawBytes -= receipt.byteLength;
      return receipt;
    };
    for (let index = 1; index < length; index++) {
      const row = rowAt(index);
      const kind = own(row, "kind");
      const idReceipt = decodeText(row, "id");
      if (!idReceipt) return null;
      const titleReceipt = decodeText(row, "title");
      if (!titleReceipt) return null;
      const visibilityReceipt = decodeText(row, "visibility_status");
      if (!visibilityReceipt) return null;
      const id = idReceipt.value;
      const title = titleReceipt.value;
      const visibility = visibilityReceipt.value;
      const enabled = own(row, "public_api_enabled");
      const updatedAt = own(row, "updated_at");
      const createdAt = own(row, "created_at");
      if (typeof id !== "string" || typeof title !== "string" ||
          (enabled !== null && (typeof enabled !== "number" || !Number.isFinite(enabled))) ||
          typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
      if (index <= enabledCount) {
        if (kind !== 0 || enabled !== 1 || seenEnabled.has(id) ||
            typeof updatedAt !== "number" || !Number.isFinite(updatedAt) ||
            (visibility !== null && typeof visibility !== "string")) return null;
        seenEnabled.add(id);
        body.rows.push({
          id, event_id: id, public_api_enabled: enabled,
          updated_at: updatedAt, created_at: createdAt,
          event_title: title, event_visibility_status: visibility,
        });
      } else {
        if (kind !== 1 || seenOptions.has(id) || updatedAt !== null || visibility !== null) return null;
        seenOptions.add(id);
        body.eventOptions.push({ id, title, enabled });
      }
    }
    if (requireBlob && remainingRawBytes !== 0) return null;
    return body;
  } catch {
    return null;
  }
}

// Staged, not routed: retain both independent CURRENT LIMITs and order.
// The bounded SQL emits the three TEXT fields as BLOBs so provider decoding
// cannot silently replace malformed bytes. The receipt decoder uses fatal
// UTF-8 (preserving BOM/U+FFFD) and checks the exact raw-byte header. The
// selected/DTO formulas remain staged bounds; hosted D1 envelope, Workerd S2
// CPU and CURRENT oversized-result disposition still require Lead acceptance.
export const STAGED_API_ENDPOINTS_BOUNDED_SQL = `WITH enabled AS MATERIALIZED (
  SELECT id, public_api_enabled, updated_at, created_at, title, visibility_status
  FROM events WHERE public_api_enabled = 1
  ORDER BY updated_at DESC, created_at DESC LIMIT ?
), options AS MATERIALIZED (
  SELECT id, title, public_api_enabled, created_at FROM events
  WHERE visibility_status = 'public' ORDER BY created_at DESC LIMIT ?
), selected AS MATERIALIZED (
SELECT -1 AS kind, NULL AS id, NULL AS title, NULL AS public_api_enabled,
  NULL AS updated_at, NULL AS created_at, NULL AS visibility_status,
  (SELECT count(*) FROM enabled) AS enabled_count, (SELECT count(*) FROM options) AS option_count
UNION ALL
SELECT 0 AS kind, id, title, public_api_enabled, updated_at, created_at, visibility_status, NULL, NULL FROM enabled
UNION ALL
SELECT 1 AS kind, id, title, public_api_enabled, NULL, created_at, NULL, NULL, NULL FROM options
), raw_budget AS MATERIALIZED (
  SELECT COALESCE(SUM(COALESCE(length(CAST(id AS BLOB)), 0) +
    COALESCE(length(CAST(title AS BLOB)), 0) +
    COALESCE(length(CAST(visibility_status AS BLOB)), 0)), 0) AS raw_bytes,
    SUM(CASE WHEN kind = -1 THEN 0 WHEN
      typeof(id) = 'text' AND typeof(title) = 'text' AND
      (visibility_status IS NULL OR typeof(visibility_status) = 'text') AND
      instr(CAST(id AS BLOB), x'00') = 0 AND instr(CAST(title AS BLOB), x'00') = 0 AND
      COALESCE(instr(CAST(visibility_status AS BLOB), x'00'), 0) = 0 AND
      typeof(created_at) = 'integer' AND created_at BETWEEN -9007199254740991 AND 9007199254740991 AND
      (updated_at IS NULL OR (typeof(updated_at) = 'integer' AND updated_at BETWEEN -9007199254740991 AND 9007199254740991)) AND
      (public_api_enabled IS NULL OR (typeof(public_api_enabled) = 'integer' AND public_api_enabled BETWEEN -9007199254740991 AND 9007199254740991))
      THEN 0 ELSE 1 END) AS bad
  FROM selected
), admitted AS MATERIALIZED (
  SELECT CASE WHEN raw_bytes > 49152 OR bad <> 0 THEN 0 ELSE (
    SELECT CASE WHEN 2 + SUM(1 + length(CAST(json_object(
      'kind', kind, 'id', id, 'title', title, 'public_api_enabled', public_api_enabled,
      'updated_at', updated_at, 'created_at', created_at, 'visibility_status', visibility_status,
      'enabled_count', enabled_count, 'option_count', option_count) AS BLOB))) <= 49152
      AND 29 + SUM(CASE kind WHEN 0 THEN 1 + length(CAST(json_object(
        'id', id, 'event_id', id, 'public_api_enabled', public_api_enabled,
        'updated_at', updated_at, 'created_at', created_at, 'event_title', title,
        'event_visibility_status', visibility_status) AS BLOB)) WHEN 1 THEN 1 + length(CAST(json_object(
        'id', id, 'title', title, 'enabled', public_api_enabled) AS BLOB)) ELSE 0 END) <= 65536
      THEN 1 ELSE 0 END FROM selected
  ) END AS ok, raw_bytes FROM raw_budget
)
SELECT kind, CAST(id AS BLOB) AS id, CAST(title AS BLOB) AS title,
  public_api_enabled, updated_at, created_at, CAST(visibility_status AS BLOB) AS visibility_status,
  CASE WHEN kind = -1 AND ok = 0 THEN -1 ELSE enabled_count END AS enabled_count, option_count,
  CASE WHEN kind = -1 AND ok = 1 THEN raw_bytes ELSE NULL END AS total_raw_bytes
FROM selected CROSS JOIN admitted WHERE kind = -1 OR ok = 1
ORDER BY kind, updated_at DESC, created_at DESC`;

adminSettingsRoutes.get("/api-endpoints", async (c) => {
  // Keep both CURRENT predicates, sort keys and limits independent, but read
  // both lists in one statement snapshot. No JSON aggregation of titles.
  const { results } = await c.env.DB.prepare(
    `WITH enabled AS MATERIALIZED (
  SELECT id, public_api_enabled, updated_at, created_at, title, visibility_status
  FROM events WHERE public_api_enabled = 1
  ORDER BY updated_at DESC, created_at DESC LIMIT ?
), options AS MATERIALIZED (
  SELECT id, title, public_api_enabled, created_at FROM events
  WHERE visibility_status = 'public' ORDER BY created_at DESC LIMIT ?
)
SELECT -1 AS kind, NULL AS id, NULL AS title, NULL AS public_api_enabled,
  NULL AS updated_at, NULL AS created_at, NULL AS visibility_status,
  (SELECT count(*) FROM enabled) AS enabled_count, (SELECT count(*) FROM options) AS option_count
UNION ALL
SELECT 0 AS kind, id, title, public_api_enabled, updated_at, created_at, visibility_status, NULL, NULL FROM enabled
UNION ALL
SELECT 1 AS kind, id, title, public_api_enabled, NULL, created_at, NULL, NULL, NULL FROM options
ORDER BY kind, updated_at DESC, created_at DESC`,
  ).bind(MAX_API_ENDPOINT_ROWS, MAX_API_ENDPOINT_ROWS).all<unknown>();
  const body = decodeApiEndpointsReceipt(results);
  if (body === null) return c.json({ error: "unavailable" }, 503);
  return c.json(body);
});

// ---- /audit-settings (audit/settings/page.tsx; getAuditLogSettings) ----
adminSettingsRoutes.get("/audit-settings", async (c) => {
  const row = await c.env.DB.prepare(
    "SELECT audit_normal_retention_days, audit_restorable_retention_days, audit_long_retention_days, audit_max_payload_bytes, audit_compact_after_days FROM system_settings WHERE id = 'default' LIMIT 1",
  ).first<{
    audit_normal_retention_days: number;
    audit_restorable_retention_days: number;
    audit_long_retention_days: number;
    audit_max_payload_bytes: number;
    audit_compact_after_days: number;
  }>();
  const body: AdminAuditSettingsResponse = {
    settings: row
      ? {
          normal_retention_days: row.audit_normal_retention_days,
          restorable_retention_days: row.audit_restorable_retention_days,
          long_audit_retention_days: row.audit_long_retention_days,
          max_payload_bytes: row.audit_max_payload_bytes,
          compact_after_days: row.audit_compact_after_days,
        }
      : { ...DEFAULT_AUDIT_LOG_SETTINGS },
  };
  return c.json(body);
});
