import { Hono } from "hono";
import type {
  AdminCostGuardResponse,
  AdminHealthResponse,
  AdminIntegrityResponse,
  AdminNotificationsResponse,
  AdminSecurityResponse,
  AdminStaticBuildsResponse,
  AdminTopResponse,
  AdminWorkersResponse,
  AdminYoutubePlaylistsResponse,
  AdminYoutubeQuotaResponse,
  AdminYoutubeSyncResponse,
} from "@flamenode/contracts";
import { derivePlaylistSyncHealth } from "./playlistHealth.ts";
import { INTEGRITY_CHECK_IDS, runIntegrityCheckById } from "@flamenode/server-core/admin/integrityChecks";
import { IntegrityCheckUnavailableError } from "@flamenode/server-core/admin/permissionIntegrityChecks";
import { HEALTH_CHECK_IDS, runHealthCheckById } from "@flamenode/server-core/admin/healthChecks";
import { dbMiddleware } from "../../middleware/db.ts";
import { loadWorkerMonitoring } from "./workerMonitoring.ts";
import {
  STATIC_BACKFILL_KINDS,
  STATIC_BACKFILL_KV_KEY,
  createEmptyStaticBackfillState,
  parseStaticBackfillState,
  resolveOperationMode,
  type StaticBackfillKind,
} from "@flamenode/domain/admin";
import type { AppEnv } from "../../env.ts";

// MIG-0626 operations admin screens. No external service is called from this file (no Cloudflare / YouTube
// diagnostics); everything is bounded D1 row reads.

/** CURRENT notifications/page.tsx .limit(100) on the latest notifications. */
const MAX_NOTIFICATIONS = 100;
/** CURRENT notifications/page.tsx q filter: .trim().slice(0, 100). */
const MAX_NOTIFICATION_QUERY_CHARS = 100;
/** CURRENT cost-guard/page.tsx history .limit(20). */
const MAX_COST_GUARD_HISTORY = 20;
/** CURRENT youtube-sync/page.tsx LIMIT (it reads LIMIT + 1 to know hasMore). */
const MAX_YOUTUBE_SYNC_ROWS = 100;
/** CURRENT youtube-sync/page.tsx STALE_SECONDS. */
const YOUTUBE_SYNC_STALE_SECONDS = 14 * 24 * 60 * 60;
/** ZERO_1102 S2: keep each list response under 64 KiB (payloads / errors are the large columns). */
const MAX_OPS_LIST_BYTES = 48 * 1024;
/** S2 bounds the entire serialized HTTP body, not just queue rows. */
const MAX_OPS_HTTP_BYTES = 64 * 1024;
/** Limit UTF-16 input lengths before JSON.stringify of untrusted D1/KV payloads (ZERO_1102 §4). */
// Match the canonical backfill mutation reader's 64 KiB pre-parse KV limit.
const MAX_OPS_KV_STATE_BYTES = 64 * 1024;
// Mutation cursor validation is 128 UTF-16 code units, also for persisted KV.
const MAX_OPS_BACKFILL_CURSOR_CODE_UNITS = 128;
const MAX_OPS_ROW_TEXT_CODE_UNITS = 8192;
/** Draft pre-transfer cap across the four displayed operational-health sample groups. */
const MAX_OPERATIONAL_HEALTH_SAMPLE_BYTES = 10_000;
const MAX_BACKFILL_SUMMARY_ERROR_BYTES = 1024;
const OMITTED_STATIC_REBUILD_ERROR = "エラー詳細は保存形式または応答サイズの制限により省略しました。";
const utf8Encoder = new TextEncoder();
/** Serialized size in UTF-8 bytes (not UTF-16 units). Lists apply it to every row, the first included. */
function utf8Size(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value)).length;
}

/** Exact UTF-8 JSON envelope budget for fixed-shape diagnostic DTOs.
 * The shell contains the original metadata/structure, with the measured
 * string values replaced by empty strings. Do not stringify large bodies
 * merely to reject them, and never truncate a persisted identifier.
 */
function boundedDiagnosticStringsFit(shell: unknown, strings: readonly string[], maxBytes = MAX_OPS_HTTP_BYTES): boolean {
  let textUnits = 0;
  for (const value of strings) {
    textUnits += value.length;
    if (textUnits > maxBytes) return false;
  }
  let remaining = maxBytes - utf8Size(shell);
  if (remaining < textUnits) return false;
  // Each UTF-16 unit occupies at most six escaped JSON bytes.
  if (textUnits * 6 <= remaining) return true;
  for (const value of strings) {
    // Ordinary printable ASCII (except JSON quote/backslash) is already
    // exact on the wire. Avoid temporary serialization and UTF-8 allocation.
    if (!/[^\x20-\x21\x23-\x5b\x5d-\x7e]/.test(value)) {
      remaining -= value.length;
      if (remaining < 0) return false;
      continue;
    }
    for (let offset = 0; offset < value.length;) {
      let end = Math.min(offset + 4096, value.length);
      // Keep surrogate pairs together; JSON.stringify escapes lone surrogates.
      if (end < value.length) {
        const high = value.charCodeAt(end - 1), low = value.charCodeAt(end);
        if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) end--;
      }
      // Empty-string quotes are already in the shell. Each temporary
      // serialized slice is at most 24 KiB plus its two quotes.
      remaining -= utf8Size(value.slice(offset, end)) - 2;
      if (remaining < 0) return false;
      offset = end;
    }
  }
  return true;
}

function diagnosticResponseFits(body: { results: readonly { samples: readonly string[] }[] }): boolean {
  return boundedDiagnosticStringsFit({
    ...body,
    results: body.results.map((result) => ({ ...result, samples: result.samples.map(() => "") })),
  }, body.results.flatMap((result) => result.samples));
}

/** Integrity result and issue records contain scalar DTO fields only.
 * Replace every string (including optional links/SQL previews) in the
 * shell; undefined properties retain JSON.stringify's omission semantics.
 */
function integrityResponseFits(body: AdminIntegrityResponse): boolean {
  const strings: string[] = [];
  const blank = (record: object) => Object.fromEntries(Object.entries(record).map(([key, value]) => {
    if (typeof value !== "string") return [key, value];
    strings.push(value);
    return [key, ""];
  }));
  const shell = {
    ...body,
    results: body.results.map(({ issues, ...result }) => ({
      ...blank(result),
      issues: issues.map(blank),
    })),
  };
  return boundedDiagnosticStringsFit(shell, strings);
}

const TERMINAL_FAILURE_STATUSES = ["failed", "dead_letter"];
const NOTIFICATION_STATUSES = ["pending", "processing", "sent", "failed", "cancelled"];
const NOTIFICATION_CATEGORIES = [
  "all",
  "video",
  "slot",
  "x_id",
  "chapter",
  "moderation",
  "announcement",
  "event",
  "system",
  "unknown",
];

/** CURRENT drizzleNotificationCategoryCondition (src/lib/notifications/display.ts), column notification_outbox.type. */
function categoryCondition(category: string): string | null {
  switch (category) {
    case "video":
    case "slot":
    case "x_id":
    case "chapter":
    case "moderation":
    case "announcement":
    case "event":
      return "n.type LIKE '" + category + "_%'";
    case "system":
      return "n.type = 'discord_webhook'";
    case "unknown":
      return (
        "(n.type NOT LIKE 'video_%' AND n.type NOT LIKE 'slot_%' AND n.type NOT LIKE 'x_id_%' " +
        "AND n.type NOT LIKE 'chapter_%' AND n.type NOT LIKE 'moderation_%' AND n.type NOT LIKE 'announcement_%' " +
        "AND n.type NOT LIKE 'event_%' AND n.type != 'discord_webhook')"
      );
    default:
      return null;
  }
}

// A lower bound across every forwarded TEXT field; exact JS DTO sizing remains authoritative.
// For TEXT containing NUL, count only the bytes before the first NUL: a decoder
// may truncate there. Allow for removal of one leading UTF-8 BOM as well.
// BLOB/non-TEXT and invalid UTF-8 replacement expansion remain outside the guarantee.
const NOTIFICATION_ROW_LOWER_BYTES = [
  "id", "type", "status", "payload_json", "event_id", "recipient_user_id",
  "last_error", "dedupe_key", "r_id", "r_discord_id", "r_name",
].map((column) => `CASE
  WHEN typeof(${column}) = 'text'
  THEN COALESCE(NULLIF(instr(CAST(${column} AS BLOB), X'00'), 0) - 1,
    length(CAST(${column} AS BLOB))) -
    CASE WHEN substr(CAST(${column} AS BLOB), 1, 3) = X'EFBBBF' THEN 3 ELSE 0 END
  ELSE 0 END`).join(" + ");
const NOTIFICATION_LIST_COLUMNS = ["id","type","status","payload_json","event_id","recipient_user_id","attempt_count","next_attempt_at","created_at","last_error","dedupe_key","r_id","r_discord_id","r_name","r_notifications_enabled"] as const;
interface NotificationJoinRow {
  __payload_admitted: number;
  id: string;
  type: string;
  status: string | null;
  payload_json: string;
  event_id: string | null;
  recipient_user_id: string | null;
  attempt_count: number | null;
  next_attempt_at: number | null;
  created_at: number;
  last_error: string | null;
  dedupe_key: string | null;
  r_id: string | null;
  r_discord_id: string | null;
  r_name: string | null;
  r_notifications_enabled: number | null;
}

/** Project only SQL-owned columns. An unexpected provider property (including
 * toJSON) must never become an admin DTO field or execute a getter. Keep
 * existing legacy scalar/BLOB sizing semantics; do not coerce field values.
 */
function projectNotificationListReceipt(row: unknown): NotificationJoinRow {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("invalid notification list receipt");
  }
  const own = (key: string) => {
    const field = Object.getOwnPropertyDescriptor(row, key);
    if (!field || !Object.hasOwn(field, "value")) {
      throw new Error("invalid notification list receipt");
    }
    return field.value;
  };
  const admitted = own("__payload_admitted");
  if (admitted === 0) return { __payload_admitted: 0 } as NotificationJoinRow;
  if (admitted !== 1) throw new Error("invalid notification payload admission receipt");
  return {
    ...Object.fromEntries(NOTIFICATION_LIST_COLUMNS.map(key => [key, own(key)])),
    __payload_admitted: 1,
  } as NotificationJoinRow;
}

/** The SQL returns at most MAX_NOTIFICATIONS dense rows and at most one
 * final exclusion marker. Read only own data properties, not provider
 * iterators/accessors; an incomplete receipt must not look like an empty list.
 */
function decodeNotificationListReceipt(receipt: unknown): NotificationJoinRow[] {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new Error("invalid notification list receipt");
  }
  const result = Object.getOwnPropertyDescriptor(receipt, "results");
  if (!result || !Object.hasOwn(result, "value") || !Array.isArray(result.value)) {
    throw new Error("invalid notification list receipt");
  }
  const raw = result.value;
  const length = Object.getOwnPropertyDescriptor(raw, "length")?.value;
  if (typeof length !== "number" || !Number.isSafeInteger(length) ||
      length < 0 || length > MAX_NOTIFICATIONS) {
    throw new Error("invalid notification list receipt");
  }
  const rows: NotificationJoinRow[] = [];
  for (let index = 0; index < length; index++) {
    const slot = Object.getOwnPropertyDescriptor(raw, String(index));
    if (!slot || !Object.hasOwn(slot, "value")) {
      throw new Error("invalid notification list receipt");
    }
    const row = projectNotificationListReceipt(slot.value);
    if (row.__payload_admitted === 0 && index !== length - 1) {
      throw new Error("invalid notification payload admission receipt");
    }
    rows.push(row);
  }
  return rows;
}

/** The aggregate SELECT always returns one row. Only four NULL sums
 * plus COUNT = 0 establish an empty operational set. Missing or coercible
 * provider fields cannot establish healthy notification counts.
 */
function decodeNotificationOperationalCounts(receipt: unknown): AdminNotificationsResponse["counts"] {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new Error("invalid notification aggregate receipt");
  }
  const own = (key: string): unknown => {
    const field = Object.getOwnPropertyDescriptor(receipt, key);
    if (!field || !Object.hasOwn(field, "value")) {
      throw new Error("invalid notification aggregate receipt");
    }
    return field.value;
  };
  const values = [own("pending"), own("processing"), own("failed"), own("dead_letter")];
  const unhealthy = own("unhealthy");
  const count = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (unhealthy === 0 && values.every(value => value === null)) {
    return { pending: 0, processing: 0, failed: 0, deadLetter: 0, unhealthyLease: 0 };
  }
  if (!count(unhealthy) || !values.every(count) || !values.some(value => value > 0) ||
      unhealthy > values[1]!) {
    throw new Error("invalid notification aggregate receipt");
  }
  return {
    pending: values[0]!, processing: values[1]!, failed: values[2]!,
    deadLetter: values[3]!, unhealthyLease: unhealthy,
  };
}

export const adminOpsRoutes = new Hono<AppEnv>();

// ---- /ops/notifications (notifications/page.tsx) ----
// D1: session + list (recipient lookup joined in) + operational counts (incl. unhealthy leases) = 3 statements.
// CURRENT lookupNotificationRecipients filters out empty recipient IDs; never join them.
// CURRENT shows String(cause) when a query fails; this returns the fixed code "query_failed" instead.
adminOpsRoutes.get("/notifications", async (c) => {
  // CURRENT ignores ambiguous array-valued searchParams, even repeated equal keys.
  const scalar = (name: string): string => {
    const values = c.req.queries(name);
    return values?.length === 1 ? values[0]! : "";
  };
  const statusQ = scalar("status");
  const status = (NOTIFICATION_STATUSES.includes(statusQ) ? statusQ : "all") as AdminNotificationsResponse["status"];
  const typeFilter = scalar("type").trim();
  const eventFilter = scalar("event").trim();
  const qRaw = scalar("q").trim().slice(0, MAX_NOTIFICATION_QUERY_CHARS);
  const qFilter = /[\uD800-\uDBFF]$/.test(qRaw) ? qRaw.slice(0, -1) : qRaw;
  const catQ = scalar("cat").trim();
  const category = NOTIFICATION_CATEGORIES.includes(catQ) ? catQ : "all";

  const conditions: string[] = [];
  const params: unknown[] = [];
  if (status === "failed") {
    conditions.push("n.status IN (" + TERMINAL_FAILURE_STATUSES.map(() => "?").join(", ") + ")");
    params.push(...TERMINAL_FAILURE_STATUSES);
  } else if (status !== "all") {
    conditions.push("n.status = ?");
    params.push(status);
  }
  if (typeFilter) {
    conditions.push("n.type = ?");
    params.push(typeFilter);
  }
  if (eventFilter) {
    conditions.push("n.event_id = ?");
    params.push(eventFilter);
  }
  if (qFilter) {
    conditions.push("n.payload_json LIKE ?");
    params.push("%" + qFilter + "%");
  }
  const categorySql = category === "all" ? null : categoryCondition(category);
  if (categorySql) conditions.push(categorySql);
  const where = conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "";
  const now = Math.floor(Date.now() / 1000);

  let rows: AdminNotificationsResponse["rows"] = [];
  let truncated = false;
  let counts: AdminNotificationsResponse["counts"] = {
    pending: 0,
    processing: 0,
    failed: 0,
    deadLetter: 0,
    unhealthyLease: 0,
  };
  let error: AdminNotificationsResponse["error"] = null;
  try {
    const [list, operational] = await Promise.all([
      c.env.DB.prepare(
        `WITH selected AS MATERIALIZED (
          SELECT n.id AS id, n.type AS type, n.status AS status, n.payload_json AS payload_json, n.event_id AS event_id,
            n.recipient_user_id AS recipient_user_id, n.attempt_count AS attempt_count, n.next_attempt_at AS next_attempt_at,
            n.created_at AS created_at, n.last_error AS last_error, n.dedupe_key AS dedupe_key,
            u.id AS r_id, u.discord_id AS r_discord_id, u.name AS r_name, u.is_notification_enabled AS r_notifications_enabled
          FROM notification_outbox n LEFT JOIN "user" u ON u.id = n.recipient_user_id AND n.recipient_user_id <> ''
          ${where} ORDER BY n.created_at DESC LIMIT ?
        ), measured AS MATERIALIZED (
          SELECT *, ROW_NUMBER() OVER (ORDER BY created_at DESC) AS seq,
            ${NOTIFICATION_ROW_LOWER_BYTES} AS lower_bytes FROM selected
        ), prefix AS (
          SELECT *, SUM(lower_bytes) OVER (ORDER BY seq ROWS UNBOUNDED PRECEDING) AS prefix_bytes FROM measured
        )
        SELECT ${NOTIFICATION_LIST_COLUMNS.map(column =>
          `CASE WHEN prefix_bytes <= ${MAX_OPS_LIST_BYTES} THEN ${column} END AS ${column}`).join(", ")},
          CASE WHEN prefix_bytes <= ${MAX_OPS_LIST_BYTES} THEN 1 ELSE 0 END AS __payload_admitted
        FROM prefix WHERE prefix_bytes - lower_bytes <= ${MAX_OPS_LIST_BYTES}
        ORDER BY seq`,
      )
        .bind(...params, MAX_NOTIFICATIONS)
        .all<NotificationJoinRow>(),
      c.env.DB.prepare(
        // Each status is disjoint and has a covering-index prefix. Count its
        // range without evaluating four CASE expressions for every row.
        // Preserve the predecessor's four NULL sums on an empty operational
        // set; this exact receipt is required by the aggregate decoder.
        `WITH counts AS MATERIALIZED (
          SELECT
            (SELECT COUNT(*) FROM notification_outbox WHERE status = 'pending') AS pending,
            (SELECT COUNT(*) FROM notification_outbox WHERE status = 'processing') AS processing,
            (SELECT COUNT(*) FROM notification_outbox WHERE status = 'failed') AS failed,
            (SELECT COUNT(*) FROM notification_outbox WHERE status = 'dead_letter') AS dead_letter,
            (SELECT COUNT(*) FROM notification_outbox WHERE status = 'processing'
              AND (lease_expires_at IS NULL OR lease_expires_at <= ?)) AS unhealthy
        ), total AS (
          SELECT *, pending + processing + failed + dead_letter AS operational_total FROM counts
        )
        SELECT CASE WHEN operational_total = 0 THEN NULL ELSE pending END AS pending,
          CASE WHEN operational_total = 0 THEN NULL ELSE processing END AS processing,
          CASE WHEN operational_total = 0 THEN NULL ELSE failed END AS failed,
          CASE WHEN operational_total = 0 THEN NULL ELSE dead_letter END AS dead_letter,
          unhealthy FROM total`,
      )
        .bind(now)
        .first<{
          pending: number | null;
          processing: number | null;
          failed: number | null;
          dead_letter: number | null;
          unhealthy: number | null;
        }>(),
    ]);
    counts = decodeNotificationOperationalCounts(operational);
    let used = 0;
    for (const row of decodeNotificationListReceipt(list)) {
      const { __payload_admitted, r_id, r_discord_id, r_name, r_notifications_enabled, ...rest } = row;
      if (__payload_admitted === 0) {
        // Exactly the first proven excluded row; no raw fields cross the D1 boundary.
        truncated = true;
        break;
      }
      if (__payload_admitted !== 1) throw new Error("invalid notification payload admission receipt");
      const entry = {
        ...rest,
        recipient:
          r_id != null
            ? {
                userId: r_id,
                discordId: r_discord_id,
                userName: r_name,
                notificationsEnabled: r_notifications_enabled === 0 ? false : true,
              }
            : null,
      };
      const remaining = MAX_OPS_LIST_BYTES - used;
      // A JSON object's serialized size is at least its braces plus the escaped
      // content of its string fields. Reject that lower bound before serializing
      // a potentially huge joined row (including decoded legacy TEXT).
      // Non-string provider values still use the exact existing DTO sizing.
      const strings = [...Object.values(rest), ...Object.values(entry.recipient ?? {})]
        .filter((value): value is string => typeof value === "string");
      const textUnits = strings.reduce((sum, value) => sum + value.length, 0);
      if (textUnits * 6 > remaining && !boundedDiagnosticStringsFit({}, strings, remaining)) {
        truncated = true;
        break;
      }
      const size = utf8Size(entry);
      if (size > remaining) {
        truncated = true;
        break;
      }
      used += size;
      rows.push(entry);
    }
  } catch {
    rows = [];
    truncated = false;
    error = "query_failed";
    // A diagnostic sink must not replace the fixed degraded response.
    try {
      console.error("[adminRead] notifications query failed");
    } catch {
      // Best effort; never surface a provider or diagnostic exception.
    }
  }

  const body: AdminNotificationsResponse = { status, category, truncated, error, counts, rows };
  return c.json(body);
});

// ---- /ops/health (health/page.tsx; src/lib/admin/healthChecks.ts runOperationalHealthChecks) ----
// Preserve each existing ordered LIMIT 10 prefix and full window count, but return
// only its first five displayed samples to Worker. Displayed rows still need byte admission.
// Default view = the 5 operational checks, as ONE UNION ALL statement (session + 1; CURRENT 9 queries). A failure
// is CURRENT's page error (Promise.all rejects): error "query_failed", no results.
//
// Deep requests only return the allowlisted check catalog, without running unbounded checks.
// Each selected diagnostic is requested separately by /ops/health/checks/:checkId.
const OPERATIONAL_HEALTH_CHECK_IDS = [
  "system_settings_single_row",
  "notification_processing_stuck",
  "notification_failed_volume",
  "open_moderation_cases_overdue",
  "x_id_merge_pending_stale",
] as const;

type OperationalHealthRow = {
  check_id: string;
  total_count: number;
  a: string | null;
  b: string | number | null;
  c: string | null;
  sample_admitted: 1;
};

/** Every group now has an explicit receipt, including zero matches.
 * A missing/truncated/malformed result must not be rendered as healthy.
 * Copy only own scalar data properties before formatting the diagnostic.
 */
function validateOperationalHealthRows(raw: unknown): OperationalHealthRow[] | null {
  try {
    if (!Array.isArray(raw)) return null;
    const length = Object.getOwnPropertyDescriptor(raw, "length")?.value;
    if (!Number.isSafeInteger(length) || length < 5 || length > 21) return null;
    const groups = new Map<string, OperationalHealthRow[]>();
    const rows: OperationalHealthRow[] = [];
    for (let index = 0; index < length; index++) {
      const slot = Object.getOwnPropertyDescriptor(raw, String(index));
      if (!slot || !("value" in slot)) return null;
      const row = slot.value;
      if (!row || typeof row !== "object" || Array.isArray(row)) return null;
      const read = (key: string): unknown => {
        const field = Object.getOwnPropertyDescriptor(row, key);
        if (!field || !("value" in field)) throw new Error("invalid_health_receipt");
        return field.value;
      };
      const id = read("check_id");
      const count = read("total_count");
      const a = read("a"), b = read("b"), c = read("c");
      const admitted = read("sample_admitted");
      if (typeof id !== "string" || !OPERATIONAL_HEALTH_CHECK_IDS.some(key => key === id) ||
          typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || admitted !== 1) return null;
      if (id === "system_settings_single_row" || count === 0) {
        if (a !== null || b !== null || c !== null) return null;
      } else {
        if (typeof a !== "string") return null;
        if (id === "notification_processing_stuck") {
          if (typeof b !== "number" || !Number.isSafeInteger(b) || c !== null) return null;
        } else {
          if ((b !== null && typeof b !== "string") ||
              (id === "x_id_merge_pending_stale" ? c !== null && typeof c !== "string" : c !== null)) return null;
        }
      }
      const snapshot = { check_id: id, total_count: count, a, b, c, sample_admitted: 1 } as OperationalHealthRow;
      const group = groups.get(id) ?? [];
      group.push(snapshot);
      groups.set(id, group);
      rows.push(snapshot);
    }
    for (const id of OPERATIONAL_HEALTH_CHECK_IDS) {
      const group = groups.get(id);
      if (!group) return null;
      const count = group[0].total_count;
      const expected = id === "system_settings_single_row" ? 1 : Math.max(1, Math.min(count, 5));
      if (group.length !== expected || group.some(row => row.total_count !== count)) return null;
      if (id !== "system_settings_single_row" && count > 0 &&
          new Set(group.map(row => row.a)).size !== group.length) return null;
    }
    return rows;
  } catch {
    return null;
  }
}

adminOpsRoutes.get("/health", async (c) => {
  // CURRENT Next searchParams supplies arrays for repeated keys. Only a
  // single scalar value selects a filter or explicitly opts in to a deep run.
  const statuses = c.req.queries("status");
  const statusQ = statuses?.length === 1 ? statuses[0] : undefined;
  const status = statusQ === "warn" || statusQ === "info" || statusQ === "ok" ? statusQ : "all";
  const deep = c.req.queries("deep");
  const run = c.req.queries("run");
  if ((deep?.length === 1 && deep[0] === "1") || (run?.length === 1 && run[0] === "1")) {
    return c.json({ status, results: [], error: null, checkIds: [...HEALTH_CHECK_IDS] } satisfies AdminHealthResponse);
  }
  const now = Math.floor(Date.now() / 1000);
  let results: AdminHealthResponse["results"] = [];
  let error: AdminHealthResponse["error"] = null;
  try {
    const { results: rawRows } = await c.env.DB.prepare(
      `WITH diagnostic_rows AS MATERIALIZED (
         SELECT 0 AS group_order, 0 AS sample_order,
                'system_settings_single_row' AS check_id, COUNT(*) AS total_count,
                NULL AS a, NULL AS b, NULL AS c, 0 AS sample_bytes, 1 AS sample_types_ok
           FROM system_settings
         UNION ALL
         SELECT 1, sample_order, 'notification_processing_stuck', total_count, id, processing_started_at, NULL,
                length(CAST(id AS BLOB)) + length(CAST(processing_started_at AS BLOB)),
                CASE WHEN typeof(id) = 'text' AND typeof(processing_started_at) = 'integer' THEN 1 ELSE 0 END
         FROM (
           SELECT id, processing_started_at, total_count,
                  ROW_NUMBER() OVER (ORDER BY processing_started_at) AS sample_order
           FROM (
             SELECT id, processing_started_at, COUNT(*) OVER() AS total_count
               FROM notification_outbox
              WHERE status = 'processing' AND processing_started_at IS NOT NULL AND processing_started_at < ?1
              ORDER BY processing_started_at LIMIT 10
           )
           ORDER BY sample_order
           LIMIT 5
         )
         UNION ALL
         SELECT 2, sample_order, 'notification_failed_volume', total_count, id, type, NULL,
                length(CAST(id AS BLOB)) + COALESCE(length(CAST(type AS BLOB)), 0),
                CASE WHEN typeof(id) = 'text' AND (type IS NULL OR typeof(type) = 'text') THEN 1 ELSE 0 END
         FROM (
           SELECT id, type, total_count,
                  ROW_NUMBER() OVER (ORDER BY created_at DESC) AS sample_order
           FROM (
             SELECT id, type, created_at, COUNT(*) OVER() AS total_count
               FROM notification_outbox
              WHERE status = 'failed'
              ORDER BY created_at DESC LIMIT 10
           )
           ORDER BY sample_order
           LIMIT 5
         )
         UNION ALL
         SELECT 3, sample_order, 'open_moderation_cases_overdue', total_count, id, video_id, NULL,
                length(CAST(id AS BLOB)) + COALESCE(length(CAST(video_id AS BLOB)), 0),
                CASE WHEN typeof(id) = 'text' AND (video_id IS NULL OR typeof(video_id) = 'text') THEN 1 ELSE 0 END
         FROM (
           SELECT id, video_id, total_count,
                  ROW_NUMBER() OVER (ORDER BY due_at) AS sample_order
           FROM (
             SELECT id, video_id, due_at, COUNT(*) OVER() AS total_count
               FROM video_moderation_cases
              WHERE status = 'open' AND due_at IS NOT NULL AND due_at < ?2
              ORDER BY due_at LIMIT 10
           )
           ORDER BY sample_order
           LIMIT 5
         )
         UNION ALL
         SELECT 4, sample_order, 'x_id_merge_pending_stale', total_count, id, source_x_user_id, target_x_user_id,
                length(CAST(id AS BLOB)) +
                  COALESCE(length(CAST(source_x_user_id AS BLOB)), 0) +
                  COALESCE(length(CAST(target_x_user_id AS BLOB)), 0),
                CASE WHEN typeof(id) = 'text'
                       AND (source_x_user_id IS NULL OR typeof(source_x_user_id) = 'text')
                       AND (target_x_user_id IS NULL OR typeof(target_x_user_id) = 'text')
                     THEN 1 ELSE 0 END
         FROM (
           SELECT id, source_x_user_id, target_x_user_id, total_count,
                  ROW_NUMBER() OVER (ORDER BY requested_at) AS sample_order
           FROM (
             SELECT id, source_x_user_id, target_x_user_id, requested_at,
                    COUNT(*) OVER() AS total_count
               FROM x_identity_requests
              WHERE request_type = 'merge' AND status = 'pending' AND requested_at < ?3
              ORDER BY requested_at LIMIT 10
           )
           ORDER BY sample_order
           LIMIT 5
         )
       ), sample_summary AS MATERIALIZED (
         SELECT COALESCE(SUM(sample_bytes), 0) AS total_sample_bytes,
                COALESCE(MIN(sample_types_ok), 1) AS all_sample_types_ok
           FROM diagnostic_rows
       ), check_catalog(group_order, check_id) AS (
         VALUES (0, 'system_settings_single_row'),
                (1, 'notification_processing_stuck'),
                (2, 'notification_failed_volume'),
                (3, 'open_moderation_cases_overdue'),
                (4, 'x_id_merge_pending_stale')
       )
       SELECT check_catalog.check_id, COALESCE(diagnostic_rows.total_count, 0) AS total_count,
              CASE WHEN sample_summary.total_sample_bytes <= ?4 AND sample_summary.all_sample_types_ok = 1
                   THEN diagnostic_rows.a END AS a,
              CASE WHEN sample_summary.total_sample_bytes <= ?4 AND sample_summary.all_sample_types_ok = 1
                   THEN diagnostic_rows.b END AS b,
              CASE WHEN sample_summary.total_sample_bytes <= ?4 AND sample_summary.all_sample_types_ok = 1
                   THEN diagnostic_rows.c END AS c,
              CASE WHEN sample_summary.total_sample_bytes <= ?4 AND sample_summary.all_sample_types_ok = 1
                   THEN 1 ELSE 0 END AS sample_admitted
         FROM check_catalog CROSS JOIN sample_summary
         LEFT JOIN diagnostic_rows ON diagnostic_rows.group_order = check_catalog.group_order
        ORDER BY check_catalog.group_order, diagnostic_rows.sample_order`,
    )
      .bind(now - 15 * 60, now, now - 7 * 86400, MAX_OPERATIONAL_HEALTH_SAMPLE_BYTES)
      .all<{
        check_id: string;
        total_count: number | null;
        a: string | null;
        b: string | number | null;
        c: string | null;
        sample_admitted: number | null;
      }>();
    const rows = validateOperationalHealthRows(rawRows);
    if (!rows) {
      // Never certify a missing group or a partial sample as healthy.
      return c.json({ error: "unavailable" }, 503);
    }
    const of = (id: string) => rows.filter((row) => row.check_id === id);
    // The validator proved a nonempty receipt for each fixed check.
    const count = (id: string) => of(id)[0].total_count;
    const samples = (id: string, fn: (r: NonNullable<typeof rows>[number]) => string) =>
      of(id).filter(row => row.total_count > 0).map(fn);
    const stuck = count("notification_processing_stuck");
    const failed = count("notification_failed_volume");
    const overdue = count("open_moderation_cases_overdue");
    const stale = count("x_id_merge_pending_stale");
    const single = count("system_settings_single_row");
    results = [
      { id: "system_settings_single_row", label: "system_settings グローバル 1 行性", status: single === 1 ? "ok" : "warn", count: single, samples: [] },
      {
        id: "notification_processing_stuck",
        label: "notification_outbox processing 固着",
        status: stuck === 0 ? "ok" : "warn",
        count: stuck,
        samples: samples("notification_processing_stuck", (r) => r.a + " (" + (r.b ?? "?") + ")"),
        ...(stuck > 0 ? { note: "Worker が処理中のまま戻せていない通知です。再送制御または手動キャンセルを確認してください。" } : {}),
      },
      {
        id: "notification_failed_volume",
        label: "notification_outbox failed 件数",
        status: failed >= 20 ? "warn" : failed > 0 ? "info" : "ok",
        count: failed,
        samples: samples("notification_failed_volume", (r) => r.a + " (" + r.b + ")"),
        ...(failed > 0 ? { note: "失敗通知は手動再送またはキャンセルし、古い failed は cleanup の TTL で削除します。" } : {}),
      },
      {
        id: "open_moderation_cases_overdue",
        label: "未解決モデレーション期限切れ",
        status: overdue === 0 ? "ok" : "warn",
        count: overdue,
        samples: samples("open_moderation_cases_overdue", (r) => r.a + " video:" + r.b),
        ...(overdue > 0 ? { note: "期限切れの open case です。/admin/moderation で解決・却下・キャンセルしてください。" } : {}),
      },
      {
        id: "x_id_merge_pending_stale",
        label: "X ID 統合申請 pending 放置",
        status: stale === 0 ? "ok" : "warn",
        count: stale,
        samples: samples("x_id_merge_pending_stale", (r) => r.a + " @" + r.b + " -> @" + r.c),
        ...(stale > 0 ? { note: "危険操作のため自動実行せず、影響範囲を確認して承認・却下してください。" } : {}),
      },
    ];
  } catch {
    console.error("[adminRead] health checks failed");
    error = "query_failed";
    results = [];
  }
  const body: AdminHealthResponse = { status, results, error };
  if (!diagnosticResponseFits(body)) {
    return c.json({ error: "unavailable" }, 503);
  }
  return c.json(body);
});

// MIG-0626 U06: One existing CURRENT health check per admin-only request; unknown IDs fail closed.
adminOpsRoutes.get("/health/checks/:checkId", dbMiddleware, async (c) => {
  const id = c.req.param("checkId");
  if (!id || !HEALTH_CHECK_IDS.some((checkId) => checkId === id)) {
    return c.json({ error: "not_found" }, 404);
  }
  // Retain the catalog ID, but do not execute the unbounded CURRENT scans
  // until the bounded replacement passes parity and the MIG-0606 CPU gate.
  if (id === "like_count_drift") return c.json({ error: "unavailable" }, 503);
  // Invoke the selected CURRENT check unchanged. Only the serialized HTTP
  // envelope is bounded here; SQL receipt alternatives remain staged pending
  // their Work Order decision / CPU gate. This does not perform D-03 cutover.
  const result = await runHealthCheckById(c.get("db"), id);
  const body: AdminHealthResponse = { status: "all", results: result ? [result] : [], error: null };
  if (!diagnosticResponseFits(body)) {
    return c.json({ error: "unavailable" }, 503);
  }
  return c.json(body);
});

// ---- /ops/integrity (health/integrity/page.tsx; src/lib/admin/integrityChecks.ts) ----
// MIG-0626 U05: CURRENT exposes the full read-only result set. To fit the S2 request
// budget, return an allowlisted check ID catalog and execute only the requested check.
// The enclosing adminReadRoutes guard enforces session -> non-banned -> admin.
adminOpsRoutes.get("/integrity", (c) => {
  const body: AdminIntegrityResponse = { ran: false, results: [], checkIds: [...INTEGRITY_CHECK_IDS] };
  return c.json(body);
});

adminOpsRoutes.get("/integrity/:checkId", dbMiddleware, async (c) => {
  const id = c.req.param("checkId");
  if (!id || !INTEGRITY_CHECK_IDS.some((checkId) => checkId === id)) {
    return c.json({ error: "not_found" }, 404);
  }
  let result;
  try {
    result = await runIntegrityCheckById(c.get("db"), id);
  } catch (error) {
    if (error instanceof IntegrityCheckUnavailableError) return c.json({ error: "unavailable" }, 503);
    throw error;
  }
  const body: AdminIntegrityResponse = { ran: true, results: result ? [result] : [] };
  // Bound the exact escaped UTF-8 envelope before serializing it as a whole.
  // Do not truncate identifiers, action links or integrity counts.
  if (!integrityResponseFits(body)) {
    return c.json({ error: "unavailable" }, 503);
  }
  return c.json(body);
});

// ---- /ops/static-builds (static-builds/page.tsx) ----
// D1: session + queue rows (80) + one UNION ALL of the 4 aggregates (CURRENT 5 statements); KV: 1 get (backfill state,
// empty state on any failure as CURRENT); R2: 4 head() calls for the shared-input object state.
//
// STOP (recorded, not implemented): CURRENT also runs loadStaticSharedInputDiagnostics(), i.e. 4 R2 get + JSON.parse of
// artifacts up to 2-16 MiB through the Cache API to report loadStatus / generatedAt / itemCount. That exceeds the S2
// budget (JSON <= 64 KiB) and is exactly the R2 artifact reader MIG-0627 replaces with build-time snapshots, so only
// the object state (head) is returned and the SPA shows the rest as "not evaluated" until MIG-0627.
const MAX_STATIC_QUEUE_ROWS = 80;
const MAX_BACKFILL_FAILURE_ROWS = 20;
/** 3 recognized kinds × 4 actionable queue states; aggregate result has at most 12 rows. */
const MAX_BACKFILL_COUNT_ROWS = 12;
/** CURRENT src/lib/operationMode/policy.ts STATIC_REBUILD_ITEMS_PER_RUN (json-generator runs 1 target per run). */
const STATIC_REBUILD_ITEMS_PER_RUN = 1;
const SHARED_INPUT_OBJECTS = [
  { kind: "youtube_related_blocklist", objectKey: "youtube/related-blocklist.v1.json" },
  { kind: "random_video_pool", objectKey: "videos/random-pool.v1.json" },
  { kind: "pickup_creators", objectKey: "users/pickup-creators.v1.json" },
  { kind: "top_slot_stats", objectKey: "top/slot-stats.v1.json" },
] as const;

function backfillKindFromReason(reason: string): StaticBackfillKind | null {
  return (
    STATIC_BACKFILL_KINDS.find((kind) => reason === "backfill_" + kind || reason.startsWith("backfill_" + kind + "_")) ??
    null
  );
}

// Check the stored bytes before projecting TEXT. SQLite's TEXT substr/length
// stop at NUL, which can silently turn a real error into an empty string.
const STATIC_REBUILD_ERROR_OMITTED =
  "(error IS NOT NULL AND (typeof(error) <> 'text' OR length(CAST(error AS BLOB)) > ? " +
  "OR instr(CAST(error AS BLOB), X'00') > 0))";

adminOpsRoutes.get("/static-builds", async (c) => {
  let oversizedKvState = false;
  const [queue, aggregates, backfillState, sharedInputs] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, status, target_type, target_id, reason, priority, attempt_count, updated_at,
        CASE WHEN error_omitted THEN ? ELSE error END AS error, error_omitted
        FROM (SELECT *, ${STATIC_REBUILD_ERROR_OMITTED} AS error_omitted
          FROM static_rebuild_queue ORDER BY updated_at DESC LIMIT ?)
        ORDER BY updated_at DESC`,
    )
      .bind(OMITTED_STATIC_REBUILD_ERROR, MAX_OPS_ROW_TEXT_CODE_UNITS, MAX_STATIC_QUEUE_ROWS)
      .all<AdminStaticBuildsResponse["rows"][number] & { error_omitted: number }>(),
    c.env.DB.prepare(
      `SELECT 'bf_count' AS kind, a, b, n, 0 AS error_omitted FROM (
         SELECT CASE
           WHEN reason = 'backfill_video_v2' OR reason GLOB 'backfill_video_v2_*' THEN 'backfill_video_v2'
           WHEN reason = 'backfill_user_profile' OR reason GLOB 'backfill_user_profile_*' THEN 'backfill_user_profile'
           WHEN reason = 'backfill_event_crew' OR reason GLOB 'backfill_event_crew_*' THEN 'backfill_event_crew'
         END AS a, status AS b, COUNT(*) AS n
         FROM static_rebuild_queue
         WHERE status IN ('pending', 'processing', 'failed', 'dead_letter')
           AND (
             reason = 'backfill_video_v2' OR reason GLOB 'backfill_video_v2_*'
             OR reason = 'backfill_user_profile' OR reason GLOB 'backfill_user_profile_*'
             OR reason = 'backfill_event_crew' OR reason GLOB 'backfill_event_crew_*'
           )
         GROUP BY a, b
         LIMIT ?)
       UNION ALL
       SELECT 'bf_fail' AS kind, reason AS a, CASE WHEN error_omitted THEN ? ELSE error END AS b,
         NULL AS n, error_omitted FROM (
         SELECT reason, error, ${STATIC_REBUILD_ERROR_OMITTED} AS error_omitted
         FROM static_rebuild_queue
          WHERE status IN ('failed', 'dead_letter')
            AND (
              reason = 'backfill_video_v2' OR reason GLOB 'backfill_video_v2_*'
              OR reason = 'backfill_user_profile' OR reason GLOB 'backfill_user_profile_*'
              OR reason = 'backfill_event_crew' OR reason GLOB 'backfill_event_crew_*'
            )
          ORDER BY updated_at DESC LIMIT ?)
       UNION ALL
       SELECT 'count' AS kind, status AS a, NULL AS b, COUNT(*) AS n, 0 AS error_omitted FROM static_rebuild_queue GROUP BY status
       UNION ALL
       SELECT 'mode' AS kind, operation_mode AS a, NULL AS b, NULL AS n, 0 AS error_omitted FROM (SELECT operation_mode FROM system_settings LIMIT 1)`,
    )
      .bind(MAX_BACKFILL_COUNT_ROWS, OMITTED_STATIC_REBUILD_ERROR, MAX_BACKFILL_SUMMARY_ERROR_BYTES, MAX_BACKFILL_FAILURE_ROWS)
      .all<{ kind: string; a: string | null; b: string | null; n: number | null; error_omitted: number }>(),
    (async () => {
      try {
        const raw = await c.env.KV?.get(STATIC_BACKFILL_KV_KEY);
        if (raw && (
          raw.length > MAX_OPS_KV_STATE_BYTES ||
          utf8Encoder.encode(raw).byteLength > MAX_OPS_KV_STATE_BYTES
        )) {
          // Reject oversize stored state BEFORE JSON.parse, as the S3 writer does.
          oversizedKvState = true;
          return createEmptyStaticBackfillState();
        }
        const state = raw ? parseStaticBackfillState(JSON.parse(raw)) : createEmptyStaticBackfillState();
        if (STATIC_BACKFILL_KINDS.some(
          (kind) => (state.runs[kind].cursor?.length ?? 0) > MAX_OPS_BACKFILL_CURSOR_CODE_UNITS,
        )) {
          // A resume token rejected by POST must never be offered as a working
          // continuation token by GET. Do not shorten or silently replace it.
          oversizedKvState = true;
          return createEmptyStaticBackfillState();
        }
        return state;
      } catch {
        return createEmptyStaticBackfillState();
      }
    })(),
    Promise.all(
      SHARED_INPUT_OBJECTS.map(async ({ kind, objectKey }) => {
        try {
          const object = await c.env.BUCKET?.head(objectKey);
          if (c.env.BUCKET === undefined) return { kind, objectKey, objectState: "unavailable" as const };
          return { kind, objectKey, objectState: object ? ("present" as const) : ("missing" as const) };
        } catch {
          return { kind, objectKey, objectState: "unavailable" as const };
        }
      }),
    ),
  ]);

  if (oversizedKvState) {
    return c.json({ error: "unavailable" }, 503);
  }

  const counts = { pending: 0, processing: 0, failed: 0, dead_letter: 0, done: 0 };
  let operationMode = resolveOperationMode(null);
  const backfillQueue = Object.fromEntries(
    STATIC_BACKFILL_KINDS.map((kind) => [kind, { pending: 0, processing: 0, failed: 0, lastError: null as string | null }]),
  ) as AdminStaticBuildsResponse["backfillQueue"];
  for (const row of aggregates.results) {
    if (row.kind === "count") {
      const n = Number(row.n ?? 0);
      if (row.a === "pending" || row.a === "processing" || row.a === "failed" || row.a === "dead_letter" || row.a === "done") {
        counts[row.a] = n;
      }
    } else if (row.kind === "mode") {
      operationMode = resolveOperationMode({ operation_mode: row.a });
    } else if (row.kind === "bf_count") {
      const kind = backfillKindFromReason(String(row.a ?? ""));
      if (!kind) continue;
      const count = Math.max(0, Number(row.n ?? 0));
      if (row.b === "pending") backfillQueue[kind].pending += count;
      if (row.b === "processing") backfillQueue[kind].processing += count;
      if (row.b === "failed" || row.b === "dead_letter") backfillQueue[kind].failed += count;
    }
  }
  let truncated = false;
  for (const row of aggregates.results) {
    if (row.kind !== "bf_fail") continue;
    const kind = backfillKindFromReason(String(row.a ?? ""));
    if (!kind || backfillQueue[kind].lastError || !row.b) continue;
    backfillQueue[kind].lastError = row.b;
    if (row.error_omitted === 1) truncated = true;
  }

  // Budget the complete JSON envelope FIRST, before adding the row list.
  // This avoids O(rows²) serialization and never serializes an oversized
  // persisted KV cursor or provider error to check whether it was oversized.
  const body: AdminStaticBuildsResponse = {
    operationMode,
    // CURRENT getStaticRebuildPolicy stops the generator in maintenance.
    // Keep the read-only advertised limit consistent with that policy.
    maxItemsPerRun: operationMode === "maintenance" ? 0 : STATIC_REBUILD_ITEMS_PER_RUN,
    counts,
    backfillState,
    backfillQueue,
    sharedInputs,
    truncated,
    rows: [],
  };
  const headerBytes = utf8Size(body);
  if (headerBytes > MAX_OPS_HTTP_BYTES) {
    // A continuation cursor is actionable; never shorten it to fit an HTTP body.
    return c.json({ error: "unavailable" }, 503);
  }
  const availableRowBytes = Math.min(MAX_OPS_LIST_BYTES, MAX_OPS_HTTP_BYTES - headerBytes);
  let used = 0;
  for (const { error_omitted, ...row } of queue.results) {
    if (error_omitted === 1) body.truncated = true;
    // A single D1 string can exceed the entire S2 JSON serialization limit.
    // Count input code units before JSON.stringify (control chars may expand
    // to 6 escaped ASCII bytes per UTF-16 unit).
    const textUnits = Object.values(row).reduce<number>(
      (sum, value) => sum + (typeof value === "string" ? value.length : 0), 0,
    );
    if (textUnits > MAX_OPS_ROW_TEXT_CODE_UNITS) {
      body.truncated = true;
      break;
    }
    const size = utf8Size(row) + (body.rows.length === 0 ? 0 : 1);
    if (used + size > availableRowBytes) {
      body.truncated = true;
      break;
    }
    used += size;
    body.rows.push(row);
  }
  return c.json(body);
});

// ---- /ops/workers (workers/page.tsx; src/lib/admin/workerMonitoring.ts loadWorkerMonitoring) ----
// D1: session + 2 statements (CURRENT 7); KV: 4 gets of the last queue-wake failure (null on any KV failure, as CURRENT).
// No Cloudflare / external API is called: the page reads only internal D1 records.
adminOpsRoutes.get("/workers", async (c) => {
  let snapshot: AdminWorkersResponse["snapshot"] = null;
  let error: AdminWorkersResponse["error"] = null;
  try {
    snapshot = (await loadWorkerMonitoring(c.env.DB, { kv: c.env.KV })) as AdminWorkersResponse["snapshot"];
  } catch {
    console.error("[adminRead] worker monitoring failed");
    error = "query_failed";
  }
  const body: AdminWorkersResponse = { snapshot, error };
  return c.json(body);
});

// ---- /ops/security?run=1 (security/page.tsx; src/lib/admin/securityChecks.ts) ----
// CURRENT runs 7 count/sample queries in parallel and only when ?run=1. Here: two UNION ALL statements (3 + 4 checks)
// so the request stays at session + 2. A statement failure marks ITS checks as CURRENT's per-check failure result
// (warn, count 1, fixed note); CURRENT isolates every check on its own. The accounts.access_token check only COUNTs.
const SECURITY_LABELS = {
  access_token_not_null: "accounts.access_token が null でない行",
  rejected_xid_active: "rejected X ID が active_x_user_id に設定されている",
  unapproved_creator_videos: "未承認 X ID の creator_x_user_id を持つ作品",
  banned_user_videos: "BANされた投稿者が登録した作品",
  tos_not_accepted_user_videos: "TOS未同意の投稿者が登録した作品",
  custom_page_dangerous_html: "custom_pages/custom_themes disabled",
  banned_user_chapters: "BANユーザーにも紐づくX IDのチャプターコメント",
  orphan_approved_xid: "approved な X ID で認証ユーザー紐付けがない",
} as const;
type SecurityCheckId = keyof typeof SECURITY_LABELS;
type SecurityResult = AdminSecurityResponse["results"][number];

const SECURITY_CHECK_FAILED_NOTE =
  "検査自体の実行に失敗しました。DB接続、schema適用状況、サーバーログを確認してください。";

// SELECT check_id, total_count, a, b; one subquery per check, each LIMIT 10 like CURRENT (samples use the first 5).
const SECURITY_SELECTS: Record<Exclude<SecurityCheckId, "custom_page_dangerous_html">, string> = {
  access_token_not_null:
    "SELECT 'access_token_not_null' AS check_id, COUNT(*) AS total_count, NULL AS a, NULL AS b FROM account WHERE access_token IS NOT NULL",
  rejected_xid_active:
    "SELECT 'rejected_xid_active' AS check_id, total_count, id AS a, active_x_user_id AS b FROM (" +
    'SELECT "user".id AS id, "user".active_x_user_id AS active_x_user_id, COUNT(*) OVER() AS total_count FROM "user" ' +
    'INNER JOIN x_users ON x_users.id = "user".active_x_user_id ' +
    "WHERE \"user\".active_x_user_id IS NOT NULL AND x_users.approval_status = 'rejected' LIMIT 10)",
  unapproved_creator_videos:
    "SELECT 'unapproved_creator_videos' AS check_id, total_count, id AS a, creator_x_user_id AS b FROM (" +
    "SELECT videos.id AS id, videos.creator_x_user_id AS creator_x_user_id, COUNT(*) OVER() AS total_count FROM videos " +
    "INNER JOIN x_users ON x_users.id = videos.creator_x_user_id " +
    "WHERE videos.creator_x_user_id IS NOT NULL AND x_users.approval_status <> 'approved' LIMIT 10)",
  banned_user_videos:
    "SELECT 'banned_user_videos' AS check_id, total_count, id AS a, submitted_by_user_id AS b FROM (" +
    "SELECT videos.id AS id, videos.submitted_by_user_id AS submitted_by_user_id, COUNT(*) OVER() AS total_count FROM videos " +
    'INNER JOIN "user" ON "user".id = videos.submitted_by_user_id WHERE "user".is_banned = 1 LIMIT 10)',
  tos_not_accepted_user_videos:
    "SELECT 'tos_not_accepted_user_videos' AS check_id, total_count, id AS a, submitted_by_user_id AS b FROM (" +
    "SELECT videos.id AS id, videos.submitted_by_user_id AS submitted_by_user_id, COUNT(*) OVER() AS total_count FROM videos " +
    'INNER JOIN "user" ON "user".id = videos.submitted_by_user_id WHERE "user".is_tos_accepted <> 1 LIMIT 10)',
  banned_user_chapters:
    "SELECT 'banned_user_chapters' AS check_id, total_count, id AS a, x_user_id AS b FROM (" +
    "SELECT video_chapters.id AS id, video_chapters.x_user_id AS x_user_id, COUNT(*) OVER() AS total_count FROM video_chapters " +
    'WHERE EXISTS (SELECT 1 FROM x_user_account_links link INNER JOIN "user" auth_user ON auth_user.id = link.auth_user_id ' +
    "WHERE link.x_user_id = video_chapters.x_user_id AND auth_user.is_banned = 1) LIMIT 10)",
  orphan_approved_xid:
    "SELECT 'orphan_approved_xid' AS check_id, total_count, id AS a, NULL AS b FROM (" +
    "SELECT x_users.id AS id, COUNT(*) OVER() AS total_count FROM x_users WHERE x_users.approval_status = 'approved' " +
    "AND NOT EXISTS (SELECT 1 FROM x_user_account_links link WHERE link.x_user_id = x_users.id) LIMIT 10)",
};

type DynamicSecurityCheckId = keyof typeof SECURITY_SELECTS;
type SecurityReceiptRow = { check_id: DynamicSecurityCheckId; total_count: number; a: string | null; b: string | null };

/** The bounded sample SELECTs keep their existing predicates and LIMITs.
 * Materialize them once and add a zero-count sentinel only for a missing
 * group, so an empty provider receipt cannot masquerade as healthy.
 * The token aggregate already returns exactly one row on valid execution.
 */
function securityGroupQuery(group: readonly DynamicSecurityCheckId[]): string {
  const catalog = group.map(id => "('" + id + "')").join(", ");
  return "WITH selected AS MATERIALIZED (" + group.map(id => SECURITY_SELECTS[id]).join(" UNION ALL ") +
    "), checks(check_id) AS (VALUES " + catalog + ") " +
    "SELECT check_id, total_count, a, b FROM selected UNION ALL " +
    "SELECT checks.check_id, 0, NULL, NULL FROM checks " +
    "WHERE NOT EXISTS (SELECT 1 FROM selected WHERE selected.check_id = checks.check_id)";
}

function validateSecurityGroup(raw: unknown, group: readonly DynamicSecurityCheckId[]): Map<string, SecurityReceiptRow[]> | null {
  try {
    if (!Array.isArray(raw)) return null;
    const length = Object.getOwnPropertyDescriptor(raw, "length")?.value;
    const cap = group.reduce((n, id) => n + (id === "access_token_not_null" ? 1 : 10), 0);
    if (!Number.isSafeInteger(length) || length < group.length || length > cap) return null;
    const result = new Map<string, SecurityReceiptRow[]>();
    for (let index = 0; index < length; index++) {
      const slot = Object.getOwnPropertyDescriptor(raw, String(index));
      if (!slot || !("value" in slot)) return null;
      const row = slot.value;
      if (!row || typeof row !== "object" || Array.isArray(row)) return null;
      const read = (key: string): unknown => {
        const field = Object.getOwnPropertyDescriptor(row, key);
        if (!field || !("value" in field)) throw new Error("invalid_security_receipt");
        return field.value;
      };
      const id = read("check_id");
      const count = read("total_count");
      const a = read("a"), b = read("b");
      if (typeof id !== "string" || !group.some(key => key === id) ||
          typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return null;
      if (id === "access_token_not_null" || count === 0) {
        if (a !== null || b !== null) return null;
      } else if (typeof a !== "string" ||
                 (id === "orphan_approved_xid" ? b !== null : typeof b !== "string")) {
        return null;
      }
      const rows = result.get(id) ?? [];
      rows.push({ check_id: id, total_count: count, a, b } as SecurityReceiptRow);
      result.set(id, rows);
    }
    for (const id of group) {
      const rows = result.get(id);
      if (!rows) return null;
      const count = rows[0].total_count;
      const expected = id === "access_token_not_null" ? 1 : Math.max(1, Math.min(10, count));
      if (rows.length !== expected || rows.some(row => row.total_count !== count)) return null;
      if (id !== "access_token_not_null" && count > 0 &&
          new Set(rows.map(row => row.a)).size !== rows.length) return null;
    }
    return result;
  } catch {
    return null;
  }
}

function securityResult(id: SecurityCheckId, rows: SecurityReceiptRow[]): SecurityResult {
  const count = rows[0].total_count;
  const label = SECURITY_LABELS[id];
  const sample = (fn: (r: { a: string | null; b: string | null }) => string) =>
    count === 0 ? [] : rows.slice(0, 5).map(fn);
  switch (id) {
    case "access_token_not_null":
      return {
        id: "access_token_not_null",
        label,
        status: count === 0 ? "ok" : "warn",
        count,
        samples: [],
        note: "OAuth トークンが残存しています。DBに平文トークンが保存されていないか確認してください。",
      };
    case "rejected_xid_active":
      return { id: "rejected_xid_active", label, status: count === 0 ? "ok" : "warn", count, samples: sample((r) => "user:" + r.a + " x:" + (r.b ?? "")) };
    case "unapproved_creator_videos":
      return { id: "unapproved_creator_videos", label, status: count === 0 ? "ok" : "warn", count, samples: sample((r) => "video:" + r.a + " creator:" + (r.b ?? "")) };
    case "banned_user_videos":
      return { id: "banned_user_videos", label, status: count === 0 ? "ok" : "warn", count, samples: sample((r) => "video:" + r.a + " submitter:" + r.b) };
    case "tos_not_accepted_user_videos":
      return { id: "tos_not_accepted_user_videos", label, status: count === 0 ? "ok" : "warn", count, samples: sample((r) => "video:" + r.a + " submitter:" + r.b) };
    case "banned_user_chapters":
      return {
        id: "banned_user_chapters",
        label,
        status: count === 0 ? "ok" : "warn",
        count,
        samples: sample((r) => "chapter:" + r.a + " x:" + r.b),
        ...(count > 0 ? { note: "紐づくX IDにBANユーザーが存在します。実際の投稿者を特定できる列はありません。" } : {}),
      };
    case "orphan_approved_xid":
      return {
        id: "orphan_approved_xid",
        label,
        status: count === 0 ? "ok" : "info",
        count,
        samples: sample((r) => "x:" + r.a),
        ...(count > 0 ? { note: "認証ユーザー紐付けがない approved X ID。公開名義として意図されたものか確認してください。" } : {}),
      };
    default:
      throw new Error("unreachable");
  }
}

adminOpsRoutes.get("/security", async (c) => {
  // CURRENT Next searchParams rejects array-valued opt-ins and status filters.
  const statuses = c.req.queries("status");
  const statusQ = statuses?.length === 1 ? statuses[0] : undefined;
  const status = statusQ === "warn" || statusQ === "info" || statusQ === "ok" ? statusQ : "all";
  const run = c.req.queries("run");
  const shouldRun = run?.length === 1 && run[0] === "1";
  if (!shouldRun) {
    const idle: AdminSecurityResponse = { status, ran: false, results: [], error: null };
    return c.json(idle);
  }

  const groups: Array<Array<Exclude<SecurityCheckId, "custom_page_dangerous_html">>> = [
    ["access_token_not_null", "rejected_xid_active", "unapproved_creator_videos"],
    ["banned_user_videos", "tos_not_accepted_user_videos", "banned_user_chapters", "orphan_approved_xid"],
  ];
  const byId = new Map<string, SecurityResult>();
  for (const group of groups) {
    try {
      const { results } = await c.env.DB.prepare(securityGroupQuery(group)).all();
      const receipt = validateSecurityGroup(results, group);
      if (!receipt) throw new Error("invalid_security_group_receipt");
      for (const id of group) {
        byId.set(id, securityResult(id, receipt.get(id)!));
      }
    } catch {
      console.error("[adminRead] security check group failed");
      for (const id of group) {
        byId.set(id, { id, label: SECURITY_LABELS[id], status: "warn", count: 1, samples: [], note: SECURITY_CHECK_FAILED_NOTE });
      }
    }
  }
  const staticOk: SecurityResult = {
    id: "custom_page_dangerous_html",
    label: SECURITY_LABELS.custom_page_dangerous_html,
    status: "ok",
    count: 0,
    samples: [],
    note: "初期本番では custom_pages/custom_themes は無効化されています。",
  };
  // CURRENT order: definitions order, then the two static info results.
  const order: SecurityCheckId[] = [
    "access_token_not_null",
    "rejected_xid_active",
    "unapproved_creator_videos",
    "banned_user_videos",
    "tos_not_accepted_user_videos",
    "custom_page_dangerous_html",
    "banned_user_chapters",
    "orphan_approved_xid",
  ];
  const results: SecurityResult[] = [
    ...order.map((id) => (id === "custom_page_dangerous_html" ? staticOk : (byId.get(id) as SecurityResult))),
    { id: "public_api_leak", label: "公開 API 内部情報漏洩", status: "info", count: 0, samples: [], note: "OK (whitelist enforced)" },
    {
      id: "notification_table_mismatch",
      label: "通知テーブル名の整合性 (Worker / ORM schema)",
      status: "info",
      count: 0,
      samples: [],
      note: "Cloudflare Workers / OpenNext runtime ではソースファイルを参照できないため、CI の静的検査で確認します。",
    },
  ];
  const body: AdminSecurityResponse = { status, ran: true, results, error: null };
  if (!diagnosticResponseFits(body)) {
    return c.json({ error: "unavailable" }, 503);
  }
  return c.json(body);
});

// ---- /ops/youtube-playlists (youtube-sync/playlists/page.tsx) ----
// D1: session + ONE configured-prefix/count read (LIMIT 101, aggregate <=100).
// Both configuration and counts use the same SQLite statement snapshot.
// Playlist items are not unique by YouTube video ID. The indexed EXISTS
// avoids multiplying linked/eligible rows by duplicate playlist entries.
// video_events PRIMARY KEY(video_id,event_id) and videos PRIMARY KEY(id)
// ensure at most one matched video row per event. With the EXISTS semijoin,
// COUNT(CASE ... THEN v.id END) equals CURRENT COUNT(DISTINCT ...) without
// three temporary DISTINCT trees. Keep NULL/orphan and empty-YouTube-ID
// semantics: linked, eligible and synced use their original predicates.
const MAX_PLAYLIST_SYNC_ROWS = 100;

/** Preserve the CURRENT selected prefix/order, but do not transfer the
 * 101st sentinel's payload or an over-budget visible set. Charge actual
 * SQLite TEXT/BLOB bytes even in legacy numeric-affinity fields. The later
 * exact JSON envelope guard includes counts, health, escaping and filters.
 * The raw cap is not a claim about the complete hosted D1 wire envelope.
 */
function buildYoutubePlaylistConfigSql(where: string): string {
  return `WITH selected AS MATERIALIZED (
      SELECT s.event_id AS event_id, e.title AS event_title, s.playlist_id AS playlist_id, s.enabled AS enabled,
      s.sync_mode AS sync_mode, s.sync_interval_minutes AS sync_interval_minutes, s.sync_status AS sync_status,
      s.next_sync_at AS next_sync_at, s.last_synced_at AS last_synced_at, s.last_full_scan_at AS last_full_scan_at,
      s.last_error AS last_error FROM event_youtube_playlist_sync s INNER JOIN events e ON e.id = s.event_id${where} ORDER BY CASE s.sync_status WHEN 'failed' THEN 4 WHEN 'deferred' THEN 3 WHEN 'scanning' THEN 2 ELSE 1 END DESC, s.next_sync_at ASC, e.title ASC LIMIT ?
    ), numbered AS MATERIALIZED (
      SELECT selected.*, ROW_NUMBER() OVER (
        ORDER BY CASE sync_status WHEN 'failed' THEN 4 WHEN 'deferred' THEN 3 WHEN 'scanning' THEN 2 ELSE 1 END DESC,
          next_sync_at ASC, event_title ASC
      ) AS ordinal FROM selected
    ), admission AS (
      SELECT COALESCE(SUM(CASE WHEN typeof(event_id) IN ('text','blob') THEN length(CAST(event_id AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(event_title) IN ('text','blob') THEN length(CAST(event_title AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(playlist_id) IN ('text','blob') THEN length(CAST(playlist_id AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(enabled) IN ('text','blob') THEN length(CAST(enabled AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(sync_mode) IN ('text','blob') THEN length(CAST(sync_mode AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(sync_interval_minutes) IN ('text','blob') THEN length(CAST(sync_interval_minutes AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(sync_status) IN ('text','blob') THEN length(CAST(sync_status AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(next_sync_at) IN ('text','blob') THEN length(CAST(next_sync_at AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(last_synced_at) IN ('text','blob') THEN length(CAST(last_synced_at AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(last_full_scan_at) IN ('text','blob') THEN length(CAST(last_full_scan_at AS BLOB)) ELSE 0 END +
        CASE WHEN typeof(last_error) IN ('text','blob') THEN length(CAST(last_error AS BLOB)) ELSE 0 END), 0) AS raw_text_bytes,
        ? AS max_raw_text_bytes,
        COALESCE(MIN(CASE WHEN
          typeof(event_id) = 'text' AND typeof(event_title) = 'text'
          AND typeof(sync_mode) = 'text' AND typeof(sync_status) = 'text'
          AND typeof(playlist_id) IN ('text','null') AND typeof(last_error) IN ('text','null')
          AND typeof(enabled) IN ('integer','real') AND typeof(sync_interval_minutes) IN ('integer','real')
          AND typeof(next_sync_at) IN ('integer','real','null')
          AND typeof(last_synced_at) IN ('integer','real','null')
          AND typeof(last_full_scan_at) IN ('integer','real','null')
        THEN 1 ELSE 0 END), 1) AS storage_valid
      FROM numbered WHERE ordinal <= ${MAX_PLAYLIST_SYNC_ROWS}
    ), admitted_ids AS MATERIALIZED (
      SELECT numbered.event_id FROM numbered CROSS JOIN admission
      WHERE numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS}
        AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1
        AND numbered.event_id <> ''
    ), counts AS MATERIALIZED (
      SELECT ve.event_id,
        COUNT(CASE WHEN v.id IS NOT NULL AND v.visibility_status <> 'voided' THEN v.id END) AS linked_count,
        COUNT(CASE WHEN v.visibility_status = 'public' AND v.youtube_video_id IS NOT NULL
          AND v.youtube_video_id <> '' THEN v.id END) AS eligible_count,
        COUNT(CASE WHEN v.visibility_status = 'public' AND EXISTS (
          SELECT 1 FROM event_youtube_playlist_items i
          WHERE i.event_id = ve.event_id AND i.youtube_video_id = v.youtube_video_id
            AND i.playlist_item_id IS NOT NULL
        ) THEN v.id END) AS synced_count
      FROM video_events ve
      LEFT JOIN videos v ON v.id = ve.video_id
      WHERE ve.event_id IN (SELECT event_id FROM admitted_ids)
      GROUP BY ve.event_id
    )
    SELECT NULL AS event_id, NULL AS event_title, NULL AS playlist_id, NULL AS enabled, NULL AS sync_mode, NULL AS sync_interval_minutes, NULL AS sync_status, NULL AS next_sync_at, NULL AS last_synced_at, NULL AS last_full_scan_at, NULL AS last_error, NULL AS linked_count, NULL AS eligible_count, NULL AS synced_count,
      CASE WHEN admission.raw_text_bytes > admission.max_raw_text_bytes OR admission.storage_valid <> 1 THEN 1 ELSE 0 END AS __raw_text_overflow,
      0 AS __ordinal, (SELECT COUNT(*) FROM numbered) AS __selected_count
    FROM admission
    UNION ALL
    SELECT
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.event_id ELSE NULL END AS event_id,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.event_title ELSE NULL END AS event_title,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.playlist_id ELSE NULL END AS playlist_id,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.enabled ELSE NULL END AS enabled,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.sync_mode ELSE NULL END AS sync_mode,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.sync_interval_minutes ELSE NULL END AS sync_interval_minutes,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.sync_status ELSE NULL END AS sync_status,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.next_sync_at ELSE NULL END AS next_sync_at,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.last_synced_at ELSE NULL END AS last_synced_at,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.last_full_scan_at ELSE NULL END AS last_full_scan_at,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN numbered.last_error ELSE NULL END AS last_error,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN COALESCE(counts.linked_count, 0) ELSE NULL END AS linked_count,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN COALESCE(counts.eligible_count, 0) ELSE NULL END AS eligible_count,
      CASE WHEN numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1 THEN COALESCE(counts.synced_count, 0) ELSE NULL END AS synced_count,
      0 AS __raw_text_overflow, numbered.ordinal AS __ordinal, NULL AS __selected_count
    FROM numbered CROSS JOIN admission LEFT JOIN counts ON counts.event_id = numbered.event_id
    WHERE numbered.ordinal <= ${MAX_PLAYLIST_SYNC_ROWS} AND admission.raw_text_bytes <= admission.max_raw_text_bytes AND admission.storage_valid = 1
    ORDER BY __ordinal`;
}

type PlaylistConfigRow = Omit<AdminYoutubePlaylistsResponse["rows"][number], "health">;
const PLAYLIST_RECEIPT_FIELDS = [
  "event_id", "event_title", "playlist_id", "enabled", "sync_mode",
  "sync_interval_minutes", "sync_status", "next_sync_at", "last_synced_at",
  "last_full_scan_at", "last_error", "linked_count", "eligible_count", "synced_count",
] as const;

/** The single SELECT always emits a count header, even for a genuine empty list.
 * Never interpret a missing/truncated receipt as a successful empty/partial list.
 * Return only the explicitly projected fields; no provider extras enter the DTO.
 */
function decodePlaylistConfigReceipt(raw: unknown): { rows: PlaylistConfigRow[]; hasMore: boolean } | null {
  try {
    if (!Array.isArray(raw)) return null;
    const length = Object.getOwnPropertyDescriptor(raw, "length")?.value;
    if (!Number.isSafeInteger(length) || length < 1 || length > MAX_PLAYLIST_SYNC_ROWS + 1) return null;
    const own = (record: unknown, key: string) => {
      if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("invalid receipt");
      const property = Object.getOwnPropertyDescriptor(record, key);
      if (!property || !("value" in property)) throw new Error("invalid receipt");
      return property.value;
    };
    const ownRow = (index: number): unknown => {
      const slot = Object.getOwnPropertyDescriptor(raw, String(index));
      if (!slot || !("value" in slot)) throw new Error("invalid receipt row");
      return slot.value;
    };
    const header = ownRow(0);
    const count = own(header, "__selected_count");
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_PLAYLIST_SYNC_ROWS + 1 ||
        own(header, "__ordinal") !== 0 || own(header, "__raw_text_overflow") !== 0 ||
        PLAYLIST_RECEIPT_FIELDS.some(key => own(header, key) !== null) ||
        length !== Math.min(count, MAX_PLAYLIST_SYNC_ROWS) + 1) return null;
    const rows: PlaylistConfigRow[] = [];
    const ids = new Set<string>();
    for (let i = 1; i < length; i++) {
      const record = ownRow(i);
      if (own(record, "__ordinal") !== i || own(record, "__selected_count") !== null ||
          own(record, "__raw_text_overflow") !== 0) return null;
      const row = Object.fromEntries(PLAYLIST_RECEIPT_FIELDS.map(key => [key, own(record, key)]));
      if (typeof row.event_id !== "string" || typeof row.event_title !== "string" ||
          typeof row.sync_mode !== "string" || typeof row.sync_status !== "string" ||
          (row.playlist_id !== null && typeof row.playlist_id !== "string") ||
          (row.last_error !== null && typeof row.last_error !== "string") ||
          !Number.isFinite(row.enabled) || !Number.isFinite(row.sync_interval_minutes) ||
          [row.next_sync_at, row.last_synced_at, row.last_full_scan_at].some(v => v !== null && !Number.isFinite(v)) ||
          [row.linked_count, row.eligible_count, row.synced_count].some(v => !Number.isSafeInteger(v) || v < 0) ||
          ids.has(row.event_id)) return null;
      ids.add(row.event_id);
      rows.push(row as PlaylistConfigRow);
    }
    return { rows, hasMore: count > MAX_PLAYLIST_SYNC_ROWS };
  } catch {
    return null;
  }
}

function playlistResponseFits(body: AdminYoutubePlaylistsResponse): boolean {
  const strings: string[] = [];
  const blank = (record: object) => Object.fromEntries(Object.entries(record).map(([key, value]) => {
    if (typeof value !== "string") return [key, value];
    strings.push(value);
    return [key, ""];
  }));
  const shell = {
    ...body,
    filters: blank(body.filters),
    rows: body.rows.map(({ health, ...row }) => ({ ...blank(row), health: blank(health) })),
  };
  return boundedDiagnosticStringsFit(shell, strings);
}

adminOpsRoutes.get("/youtube-playlists", async (c) => {
  const first = (name: string) => (c.req.query(name) ?? "").trim();
  const enabledFilter = first("enabled");
  const statusFilter = first("status");
  // An over-budget echoed filter cannot yield a complete in-budget result.
  if (!playlistResponseFits({ filters: { enabled: enabledFilter, status: statusFilter }, hasMore: false, rows: [] })) {
    return c.json({ error: "unavailable" }, 503);
  }
  const now = Math.floor(Date.now() / 1000);

  const conds: string[] = [];
  const params: unknown[] = [];
  if (enabledFilter === "1" || enabledFilter === "0") {
    conds.push("s.enabled = ?");
    params.push(Number(enabledFilter));
  }
  if (["disabled", "idle", "scanning", "synced", "deferred", "failed"].includes(statusFilter)) {
    conds.push("s.sync_status = ?");
    params.push(statusFilter);
  }
  const where = conds.length > 0 ? " WHERE " + conds.join(" AND ") : "";
  const config = await c.env.DB.prepare(buildYoutubePlaylistConfigSql(where))
    .bind(...params, MAX_PLAYLIST_SYNC_ROWS + 1, MAX_OPS_HTTP_BYTES)
    .all<Record<string, unknown>>();
  const decoded = config.success === true ? decodePlaylistConfigReceipt(config.results) : null;
  if (!decoded) return c.json({ error: "unavailable" }, 503);
  const { rows: visible, hasMore } = decoded;

  let rows: AdminYoutubePlaylistsResponse["rows"] = [];
  if (visible.length > 0) {
    rows = visible
      .map((row, originalIndex) => {
        const withCounts = row;
        return {
          row: withCounts,
          originalIndex,
          health: derivePlaylistSyncHealth({
            enabled: withCounts.enabled,
            syncStatus: withCounts.sync_status,
            nextSyncAt: withCounts.next_sync_at,
            lastSyncedAt: withCounts.last_synced_at,
            lastFullScanAt: withCounts.last_full_scan_at,
            lastError: withCounts.last_error,
            eligibleCount: withCounts.eligible_count,
            syncedCount: withCounts.synced_count,
            linkedCount: withCounts.linked_count,
            now,
          }),
        };
      })
      .sort((a, b) => a.health.priority - b.health.priority || a.originalIndex - b.originalIndex)
      .map(({ row, health }) => ({ ...row, health }));
  }
  const body: AdminYoutubePlaylistsResponse = {
    filters: { enabled: enabledFilter, status: statusFilter },
    hasMore,
    rows,
  };
  // No partial list or truncation DTO has been approved for this endpoint.
  if (!playlistResponseFits(body)) return c.json({ error: "unavailable" }, 503);
  return c.json(body);
});

// ---- /ops/youtube-quota (youtube-quota/page.tsx; src/lib/youtube/quotaPolicy.ts) ----
// D1: session + 1 row. No YouTube request is made (the page only reads the local usage counter).
const YOUTUBE_PROVIDER_KEY = "youtube";
const YOUTUBE_DEFAULT_DAILY_QUOTA_UNITS = 10_000;
const YOUTUBE_TARGET_USAGE_PERCENT = 80;
const MIN_CONFIGURED_DAILY_QUOTA_UNITS = 100;
const MAX_CONFIGURED_DAILY_QUOTA_UNITS = 10_000_000;

function resolveYoutubeDailyQuotaUnits(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  // Keep this Hono fallback in sync with CURRENT quotaPolicy: reject partial numbers.
  if (!/^[0-9]{1,32}$/.test(value)) return YOUTUBE_DEFAULT_DAILY_QUOTA_UNITS;
  const parsed = Number(value);
  if (
    Number.isSafeInteger(parsed) &&
    parsed >= MIN_CONFIGURED_DAILY_QUOTA_UNITS &&
    parsed <= MAX_CONFIGURED_DAILY_QUOTA_UNITS
  ) {
    return parsed;
  }
  return YOUTUBE_DEFAULT_DAILY_QUOTA_UNITS;
}

/** America/Los_Angeles date, the YouTube quota reset basis. */
function youtubeQuotaDay(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return values.get("year") + "-" + values.get("month") + "-" + values.get("day");
}

adminOpsRoutes.get("/youtube-quota", async (c) => {
  const now = Math.floor(Date.now() / 1000);
  const quotaDay = youtubeQuotaDay(new Date(now * 1_000));
  const raw = c.env.YOUTUBE_DAILY_QUOTA_LIMIT;
  const configuredFallback = resolveYoutubeDailyQuotaUnits(raw);
  const budgetFallback = Math.floor((configuredFallback * YOUTUBE_TARGET_USAGE_PERCENT) / 100);
  let row: { used_units: number | null; limit_units: number; updated_at: number } | null = null;
  let error: AdminYoutubeQuotaResponse["error"] = null;
  try {
    row = await c.env.DB.prepare(
      "SELECT used_units, limit_units, updated_at FROM external_api_quota_usage WHERE provider = ?1 AND quota_day = ?2 LIMIT 1",
    )
      .bind(YOUTUBE_PROVIDER_KEY, quotaDay)
      .first();
  } catch {
    console.error("[adminRead] youtube-quota read failed");
    error = "query_failed";
  }
  const rowBudget = Number(row?.limit_units ?? 0);
  const budgetUnits = rowBudget > 0 ? rowBudget : budgetFallback;
  const configuredUnits =
    rowBudget > 0 ? Math.ceil((rowBudget * 100) / YOUTUBE_TARGET_USAGE_PERCENT) : configuredFallback;
  const usedUnits = Math.max(0, Number(row?.used_units ?? 0));
  const body: AdminYoutubeQuotaResponse = {
    quotaDay,
    configuredUnits,
    budgetUnits,
    usedUnits,
    remainingUnits: Math.max(0, budgetUnits - usedUnits),
    usagePercent: budgetUnits > 0 ? Math.min(100, Math.round((usedUnits / budgetUnits) * 1_000) / 10) : 0,
    updatedAt: row?.updated_at ?? null,
    error,
  };
  return c.json(body);
});

// ---- /ops/top (admin/page.tsx; fetchAdminTopSnapshot in src/lib/admin/adminPendingCounts.ts) ----
// CURRENT runs 7 reads; here ONE statement of scalar subqueries (session + 1). A failure is swallowed like
// CURRENT's try/catch: empty counts, mode normal (200).
const EMPTY_TOP_COUNTS: AdminTopResponse["counts"] = {
  pendingVideos: 0,
  reservedOpenSlots: 0,
  xLinkRequests: 0,
  xMergeRequests: 0,
  xMergeReverts: 0,
  notificationFailed: 0,
  notificationStuck: 0,
  youtubeFailed: 0,
  moderationOpen: 0,
  moderationOverdue: 0,
};

adminOpsRoutes.get("/top", async (c) => {
  const now = Math.floor(Date.now() / 1000);
  const processingCutoff = now - 15 * 60;
  let body: AdminTopResponse = { counts: { ...EMPTY_TOP_COUNTS }, mode: "normal", isMaintenance: 0 };
  try {
    const row = await c.env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM videos WHERE visibility_status = 'pending') AS pending_videos,
         (SELECT COUNT(*) FROM slots INNER JOIN events ON events.id = slots.event_id
           WHERE slots.status = 'reserved' AND events.visibility_status = 'public'
             AND (events.entry_start_time IS NOT NULL OR events.entry_end_time IS NOT NULL)
             AND (events.entry_start_time IS NULL OR events.entry_start_time <= ?1)
             AND (events.entry_end_time IS NULL OR events.entry_end_time > ?1)
             AND (events.start_time IS NULL OR events.end_time IS NULL OR events.end_time > ?1)) AS reserved_open_slots,
         (SELECT SUM(CASE WHEN request_type IN ('new_link','existing_link','alias') THEN 1 ELSE 0 END)
           FROM x_identity_requests WHERE status = 'pending'
             AND request_type IN ('new_link','existing_link','alias','merge','revert_merge')) AS x_link_requests,
         (SELECT SUM(CASE WHEN request_type = 'merge' THEN 1 ELSE 0 END)
           FROM x_identity_requests WHERE status = 'pending'
             AND request_type IN ('new_link','existing_link','alias','merge','revert_merge')) AS x_merge_requests,
         (SELECT SUM(CASE WHEN request_type = 'revert_merge' THEN 1 ELSE 0 END)
           FROM x_identity_requests WHERE status = 'pending'
             AND request_type IN ('new_link','existing_link','alias','merge','revert_merge')) AS x_merge_reverts,
         (SELECT SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END)
           FROM notification_outbox WHERE status IN ('failed','processing')) AS notification_failed,
         (SELECT SUM(CASE WHEN status = 'processing' AND processing_started_at < ?2 THEN 1 ELSE 0 END)
           FROM notification_outbox WHERE status IN ('failed','processing')) AS notification_stuck,
         (SELECT COUNT(*) FROM video_youtube_metadata WHERE sync_status = 'failed') AS youtube_failed,
         (SELECT SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END)
           FROM video_moderation_cases WHERE status = 'open') AS moderation_open,
         (SELECT SUM(CASE WHEN status = 'open' AND due_at < ?1 THEN 1 ELSE 0 END)
           FROM video_moderation_cases WHERE status = 'open') AS moderation_overdue,
         (SELECT operation_mode FROM system_settings WHERE id = 'default' LIMIT 1) AS operation_mode`,
    )
      .bind(now, processingCutoff)
      .first<Record<string, number | string | null>>();
    const n = (key: string) => Number(row?.[key] ?? 0);
    const mode = resolveOperationMode({ operation_mode: (row?.operation_mode as string | null) ?? null });
    body = {
      counts: {
        pendingVideos: n("pending_videos"),
        reservedOpenSlots: n("reserved_open_slots"),
        xLinkRequests: n("x_link_requests"),
        xMergeRequests: n("x_merge_requests"),
        xMergeReverts: n("x_merge_reverts"),
        notificationFailed: n("notification_failed"),
        notificationStuck: n("notification_stuck"),
        youtubeFailed: n("youtube_failed"),
        moderationOpen: n("moderation_open"),
        moderationOverdue: n("moderation_overdue"),
      },
      mode,
      isMaintenance: mode === "maintenance" ? 1 : 0,
    };
  } catch {
    console.error("[adminRead] top snapshot failed");
  }
  return c.json(body);
});

// ---- /ops/cost-guard (cost-guard/page.tsx) ----
// D1: session + system_settings row + the 20 newest system_settings UPDATE audit rows = 3 statements.
// CURRENT keeps successfully loaded settings if the history read fails;
// only a failed/missing settings read leaves the default mode.
adminOpsRoutes.get("/cost-guard", async (c) => {
  let body: AdminCostGuardResponse = {
    mode: "normal",
    isMaintenance: false,
    reason: null,
    updatedAt: null,
    exceptionUntil: null,
    exceptionFeaturesJson: null,
    disabledFeaturesJson: null,
    truncated: false,
    history: [],
  };
  try {
    const settings = await c.env.DB.prepare(
      "SELECT operation_mode, disabled_features_json, cost_guard_reason, cost_guard_updated_at, cost_guard_exception_until, " +
        "cost_guard_exception_features_json FROM system_settings WHERE id = 'default' LIMIT 1",
    ).first<{
      operation_mode: string | null;
      disabled_features_json: string | null;
      cost_guard_reason: string | null;
      cost_guard_updated_at: number | null;
      cost_guard_exception_until: number | null;
      cost_guard_exception_features_json: string | null;
    }>();
    let mode = body.mode;
    let found = body;
    if (settings) {
      mode = resolveOperationMode({ operation_mode: settings.operation_mode });
      found = {
        ...body,
        mode,
        isMaintenance: mode === "maintenance",
        reason: settings.cost_guard_reason,
        updatedAt: settings.cost_guard_updated_at ?? null,
        exceptionUntil: settings.cost_guard_exception_until ?? null,
        exceptionFeaturesJson: settings.cost_guard_exception_features_json,
        disabledFeaturesJson: settings.disabled_features_json,
      };
    }
    // Reject oversized configuration rather than reporting false normal
    // defaults or truncating the actionable settings fields.
    const headerTextUnits = [found.reason, found.exceptionFeaturesJson, found.disabledFeaturesJson]
      .reduce<number>((sum, value) => sum + (value?.length ?? 0), 0);
    if (headerTextUnits > MAX_OPS_HTTP_BYTES) {
      return c.json({ error: "unavailable" }, 503);
    }
    const headerBytes = utf8Size(found);
    if (headerBytes > MAX_OPS_HTTP_BYTES) {
      return c.json({ error: "unavailable" }, 503);
    }
    // CURRENT assigns the settings before awaiting history. Preserve the
    // admitted mode/exception window on any history-read failure instead of
    // falsely reporting normal operation while the system is restricted.
    body = found;
    const { results } = await c.env.DB.prepare(
      "SELECT id, created_at, actor_user_id, target_id, " +
        "CASE WHEN before_json IS NULL OR length(CAST(before_json AS BLOB)) <= ? THEN before_json ELSE NULL END AS before_json, " +
        "CASE WHEN after_json IS NULL OR length(CAST(after_json AS BLOB)) <= ? THEN after_json ELSE NULL END AS after_json, " +
        "CASE WHEN (before_json IS NOT NULL AND length(CAST(before_json AS BLOB)) > ?) " +
        "OR (after_json IS NOT NULL AND length(CAST(after_json AS BLOB)) > ?) THEN 1 ELSE 0 END AS __oversized " +
        "FROM audit_logs " +
        "WHERE table_name = 'system_settings' AND operation = 'UPDATE' ORDER BY created_at DESC LIMIT ?",
    )
      .bind(MAX_OPS_LIST_BYTES, MAX_OPS_LIST_BYTES, MAX_OPS_LIST_BYTES, MAX_OPS_LIST_BYTES, MAX_COST_GUARD_HISTORY)
      .all<AdminCostGuardResponse["history"][number] & { __oversized: number }>();
    // Retain the 48 KiB history budget and bound the complete envelope.
    // headerBytes includes the empty array; each preceding row adds a comma.
    // truncated:true is one byte shorter than the measured false header.
    const history: AdminCostGuardResponse["history"] = [];
    let used = 0;
    let truncated = false;
    for (const { __oversized, ...row } of results) {
      if (__oversized) {
        truncated = true;
        break;
      }
      const remaining = Math.min(MAX_OPS_LIST_BYTES - used, MAX_OPS_HTTP_BYTES - headerBytes - used - history.length);
      const textUnits = Object.values(row).reduce<number>((sum, value) =>
        sum + (typeof value === "string" ? value.length : 0), 0);
      if (textUnits > remaining) {
        truncated = true;
        break;
      }
      const size = utf8Size(row);
      if (size > remaining) {
        truncated = true;
        break;
      }
      used += size;
      history.push(row);
    }
    body = { ...found, truncated, history };
  } catch {
    console.error("[adminRead] cost-guard read failed");
  }
  return c.json(body);
});

// ---- /ops/youtube-sync (youtube-sync/page.tsx) ----
const VISIBILITY_GROUPS: Record<string, readonly string[]> = {
  review: ["pending"],
  public: ["public"],
  private: ["private"],
  closed: ["voided"],
};
const VISIBILITY_STATUSES = ["pending", "public", "private", "voided"];

/** CURRENT normalizeVideoVisibilityFilter + videoVisibilityStatusesForFilter (src/lib/admin/videoVisibilityLabels.ts). */
function visibilityFilter(raw: string): { value: string; statuses: readonly string[] | null } {
  const value = raw.trim();
  if (!value || value === "all") return { value: "", statuses: null };
  if (value in VISIBILITY_GROUPS && Object.hasOwn(VISIBILITY_GROUPS, value)) {
    return { value, statuses: VISIBILITY_GROUPS[value] ?? null };
  }
  if (VISIBILITY_STATUSES.includes(value)) return { value, statuses: [value] };
  return { value: "", statuses: null };
}

adminOpsRoutes.get("/youtube-sync", async (c) => {
  const q = (name: string) => (c.req.query(name) ?? "").trim();
  const syncStatus = q("sync_status");
  const privacy = q("privacy");
  const availability = q("availability");
  const visibility = visibilityFilter(q("visibility"));
  const failedOnly = q("failed") === "1";
  const staleOnly = q("stale") === "1";
  const missingOnly = q("missing") === "1";
  const now = Math.floor(Date.now() / 1000);

  const conds: string[] = [];
  const params: unknown[] = [];
  if (syncStatus === "pending" || syncStatus === "synced" || syncStatus === "failed") {
    conds.push("m.sync_status = ?");
    params.push(syncStatus);
  }
  if (privacy) {
    conds.push("m.youtube_privacy_status = ?");
    params.push(privacy);
  }
  if (availability) {
    conds.push("m.youtube_availability_status = ?");
    params.push(availability);
  }
  if (visibility.statuses && visibility.statuses.length > 1) {
    conds.push("v.visibility_status IN (" + visibility.statuses.map(() => "?").join(", ") + ")");
    params.push(...visibility.statuses);
  } else if (visibility.statuses?.[0]) {
    conds.push("v.visibility_status = ?");
    params.push(visibility.statuses[0]);
  }
  if (failedOnly) conds.push("m.sync_status = 'failed'");
  if (staleOnly) {
    conds.push("(m.synced_at IS NULL OR m.synced_at < ?)");
    params.push(now - YOUTUBE_SYNC_STALE_SECONDS);
  }
  if (missingOnly) conds.push("(v.youtube_video_id IS NULL OR v.youtube_video_id = '')");
  const where = conds.length > 0 ? " WHERE " + conds.join(" AND ") : "";

  type AdminYoutubeSyncDbRow = AdminYoutubeSyncResponse["rows"][number] & {
    __raw_text_overflow: number;
  };
  // SQLite affinity does not enforce storage class in non-STRICT tables.
  // A TEXT/BLOB in a numeric column, or a BLOB in a TEXT column, cannot
  // be a scalar DTO receipt. Charge it an overflowing weight and mask
  // every projected field in that row and the suffix before D1 transfer.
  // Valid INTEGER/REAL/NULL values, including missing left-join metadata,
  // retain their existing representation and ordering.
  const { results } = await c.env.DB.prepare(
    `WITH limits(max_raw_text_bytes) AS (VALUES (?)),
     top AS MATERIALIZED (
       SELECT v.id AS video_id, v.title AS title, v.creator_display_name AS creator_name,
         v.youtube_video_id AS youtube_video_id, v.visibility_status AS visibility_status,
         m.youtube_privacy_status AS youtube_privacy_status,
         m.youtube_availability_status AS youtube_availability_status,
         m.duration_seconds AS duration_seconds, m.view_count AS view_count,
         m.sync_status AS sync_status, m.sync_error AS sync_error,
         m.synced_at AS synced_at, m.updated_at AS updated_at,
         CASE WHEN
           typeof(v.id) <> 'text' OR typeof(v.title) <> 'text' OR
           typeof(v.visibility_status) <> 'text' OR
           typeof(v.creator_display_name) NOT IN ('text', 'null') OR
           typeof(v.youtube_video_id) NOT IN ('text', 'null') OR
           typeof(m.youtube_privacy_status) NOT IN ('text', 'null') OR
           typeof(m.youtube_availability_status) NOT IN ('text', 'null') OR
           typeof(m.sync_status) NOT IN ('text', 'null') OR
           typeof(m.sync_error) NOT IN ('text', 'null') OR
           typeof(m.duration_seconds) NOT IN ('integer', 'real', 'null') OR
           typeof(m.view_count) NOT IN ('integer', 'real', 'null') OR
           typeof(m.synced_at) NOT IN ('integer', 'real', 'null') OR
           typeof(m.updated_at) NOT IN ('integer', 'real', 'null')
         THEN (SELECT max_raw_text_bytes + 1 FROM limits)
         ELSE
         COALESCE(length(CAST(v.id AS BLOB)), 0) +
         COALESCE(length(CAST(v.title AS BLOB)), 0) +
         COALESCE(length(CAST(v.creator_display_name AS BLOB)), 0) +
         COALESCE(length(CAST(v.youtube_video_id AS BLOB)), 0) +
         COALESCE(length(CAST(v.visibility_status AS BLOB)), 0) +
         COALESCE(length(CAST(m.youtube_privacy_status AS BLOB)), 0) +
         COALESCE(length(CAST(m.youtube_availability_status AS BLOB)), 0) +
         COALESCE(length(CAST(m.sync_status AS BLOB)), 0) +
         COALESCE(length(CAST(m.sync_error AS BLOB)), 0)
         END AS raw_text_bytes,
         COALESCE(m.updated_at, v.updated_at, v.created_at) AS sort_at
       FROM videos v LEFT JOIN video_youtube_metadata m ON m.video_id = v.id
       ${where}
       ORDER BY COALESCE(m.updated_at, v.updated_at, v.created_at) DESC
       LIMIT ?
     ),
     bounded AS (
       SELECT top.*,
         SUM(raw_text_bytes) OVER (
           ORDER BY sort_at DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
         ) AS cumulative_raw_text_bytes,
         ROW_NUMBER() OVER (ORDER BY sort_at DESC) AS ordinal
       FROM top
     )
     SELECT
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.video_id ELSE '' END AS video_id,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.title ELSE '' END AS title,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.creator_name ELSE '' END AS creator_name,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.youtube_video_id ELSE '' END AS youtube_video_id,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.visibility_status ELSE '' END AS visibility_status,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.youtube_privacy_status ELSE '' END AS youtube_privacy_status,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.youtube_availability_status ELSE '' END AS youtube_availability_status,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.duration_seconds ELSE NULL END AS duration_seconds,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.view_count ELSE NULL END AS view_count,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.sync_status ELSE '' END AS sync_status,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.sync_error ELSE '' END AS sync_error,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.synced_at ELSE NULL END AS synced_at,
       CASE WHEN bounded.cumulative_raw_text_bytes <= limits.max_raw_text_bytes THEN bounded.updated_at ELSE NULL END AS updated_at,
       CASE WHEN bounded.cumulative_raw_text_bytes > limits.max_raw_text_bytes THEN 1 ELSE 0 END AS __raw_text_overflow
     FROM bounded CROSS JOIN limits
     ORDER BY bounded.ordinal`,
  )
    .bind(MAX_OPS_LIST_BYTES, ...params, MAX_YOUTUBE_SYNC_ROWS + 1)
    .all<AdminYoutubeSyncDbRow>();

  const hasMore = results.length > MAX_YOUTUBE_SYNC_ROWS;
  const all = results.slice(0, MAX_YOUTUBE_SYNC_ROWS);
  const body: AdminYoutubeSyncResponse = {
    filters: {
      sync_status: syncStatus,
      privacy,
      availability,
      visibility: visibility.value,
      failed: failedOnly,
      stale: staleOnly,
      missing: missingOnly,
    },
    hasMore,
    truncated: all.length > 0,
    rows: [],
  };
  // Start with the truncated shell when any rows remain. Its true flag
  // occupies one byte less than false; charge that byte on the final row.
  // Prove the shell fits before materializing its serialized string.
  if (!boundedDiagnosticStringsFit({
    ...body,
    filters: { ...body.filters, sync_status: "", privacy: "", availability: "" },
  }, [syncStatus, privacy, availability])) {
    return c.json({ error: "unavailable" }, 503);
  }
  let wireBytes = utf8Size(body);
  let used = 0;
  for (const [index, dbRow] of all.entries()) {
    const { __raw_text_overflow: rawTextOverflow, ...row } = dbRow;
    // Stop at the first row whose cumulative raw TEXT would exceed the
    // transfer budget. SQL has already replaced that row and every later
    // row's string columns with empty strings before D1 returns to the Worker.
    if (rawTextOverflow !== 0) break;
    const commaBytes = body.rows.length === 0 ? 0 : 1;
    const completesList = index + 1 === all.length;
    const finalFlagBytes = completesList ? 1 : 0;
    const remaining = Math.min(MAX_OPS_LIST_BYTES - used,
      MAX_OPS_HTTP_BYTES - wireBytes - commaBytes - finalFlagBytes);
    // The D1 projection is a fixed scalar row. Reject over-budget text
    // before stringifying the complete row, including JSON escape expansion.
    // Do not truncate any field or skip over a non-fitting newest-first row.
    const strings: string[] = [];
    const shell = Object.fromEntries(Object.entries(row).map(([key, value]) => {
      if (typeof value !== "string") return [key, value];
      strings.push(value);
      return [key, ""];
    }));
    if (!boundedDiagnosticStringsFit(shell, strings, remaining)) break;
    const size = utf8Size(row);
    if (size > remaining) break;
    used += size;
    wireBytes += size + commaBytes;
    body.rows.push(row);
    body.truncated = !completesList;
  }
  return c.json(body);
});
