/** MIG-0736 U01: validated, read-only Admin diagnostics adapter. Role checks live in Hono/OpsGate. */
import {
  AdminHealthResponseSchema,
  AdminWorkersResponseSchema,
  AdminIntegrityResponseSchema,
  AdminSecurityResponseSchema,
  type AdminHealthResponse,
  type AdminWorkersResponse,
  type AdminIntegrityResponse,
  type AdminSecurityResponse,
} from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";

// Diagnostic-specific receipt outcome. "ok" on OpsResult means the transport
// delivered a receipt, not that the diagnostic is valid. The explicit local
// marker replaces obsolete data in useApiResult without changing its shared
// same-key transport-failure retention or inventing a valid server DTO.
type InvalidDiagnosticReceipt = { readonly diagnosticError: "invalid_receipt" };
export type DiagnosticReceipt<T> = T | InvalidDiagnosticReceipt;

export function isInvalidDiagnosticReceipt(data: object): data is InvalidDiagnosticReceipt {
  return "diagnosticError" in data && data.diagnosticError === "invalid_receipt";
}

// Diagnostics require one complete JSON media type, not an arbitrary suffix.
// Keep the strict receipt grammar aligned with the existing MIG-0804 benchmark.
const DIAGNOSTIC_JSON_MEDIA_TYPE = /^[ \t]*application\/json(?:[ \t]*;[ \t]*[!#$%&'*+.^_`|~0-9a-z-]+[ \t]*=[ \t]*(?:[!#$%&'*+.^_`|~0-9a-z-]+|"(?:[\t\x20-\x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"))*[ \t]*$/i;

// A retired or rejected receipt has no consumer. Cancellation is best
// effort and must not change the invalid-vs-transient result distinction.
function discardUnreadDiagnosticReceipt(response: Response): void {
  try {
    void Promise.resolve(response.body?.cancel()).catch(() => {});
  } catch { /* A locked or noncooperative stream must not delay retirement. */ }
}

async function validatedDiagnosticRead<T>(
  fetchFn: OpsFetch,
  path: string,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  signal?: AbortSignal,
): Promise<OpsResult<DiagnosticReceipt<T>>> {
  if (signal?.aborted) return { status: "unavailable" };
  let received200 = false;
  let untrustedReceipt = false;
  let unread: Response | null = null;
  let retire: (() => void) | undefined;
  const unavailable = { status: "unavailable" } as const;
  const cancelled = signal ? new Promise<OpsResult<unknown>>(resolve => {
    retire = () => resolve(unavailable);
    signal.addEventListener("abort", retire, { once: true });
    if (signal.aborted) retire();
  }) : null;
  const readFetch: OpsFetch = async (input, init) => {
    // Do not follow a redirected diagnosis (including browser opaque manual
    // redirects). No result or authorization hint from that target is trusted.
    // Only 200 is a complete diagnostic receipt: other 2xx responses must
    // invalidate the previous receipt, not be retained as transport failures.
    const response = await fetchFn(input, { ...init, redirect: "manual" });
    if (signal?.aborted) {
      discardUnreadDiagnosticReceipt(response);
      throw new Error("retired diagnostic receipt");
    }
    unread = response;
    const status = response.status;
    received200 = status === 200;
    // Only direct final HTTP responses can establish a verdict or denial.
    // A returned opaque/error response is not a pre-header fetch rejection:
    // retire the previous diagnosis instead of silently retaining it.
    if (response.redirected || response.type === "opaqueredirect" ||
        response.type === "opaque" || response.type === "error" ||
        !Number.isInteger(status) ||
        (status !== 200 && (status < 400 || status > 599)) ||
        response.ok !== (status === 200) ||
        (received200 && (
          !DIAGNOSTIC_JSON_MEDIA_TYPE.test(response.headers.get("content-type") ?? "") ||
          // Catalog and selected-check JSON are whole application receipts.
          // A Content-Range header cannot certify a complete diagnosis.
          response.headers.get("content-range") !== null))) {
      untrustedReceipt = true;
      throw new Error("untrusted diagnostic receipt");
    }
    // Preserve native method binding and optional bounded 403 hints.
    // Once decoding begins the reader owns the stream, not this scope.
    return new Proxy(response, {
      get(target, property) {
        if (property === "json") return () => {
          if (signal?.aborted) throw new Error("retired diagnostic body");
          const pendingBody = target.json();
          unread = null;
          return pendingBody;
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  try {
    if (signal?.aborted) return unavailable;
    const pending = getJson<unknown>(readFetch, path, signal);
    if (cancelled) void pending.catch(() => undefined);
    const result = cancelled ? await Promise.race([pending, cancelled]) : await pending;
    const invalidReceipt = (): OpsResult<DiagnosticReceipt<T>> =>
      ({ status: "ok", data: { diagnosticError: "invalid_receipt" } });

    // A 200 with an unreadable/incomplete body is not a fresh diagnosis.
    // A real pre-header network error or non-200 transient failure remains
    // unavailable. Do not turn cancellation into a diagnostic error.
    if (signal?.aborted) return { status: "unavailable" };
    if (untrustedReceipt || (result.status === "unavailable" && received200)) {
      return invalidReceipt();
    }
    if (result.status !== "ok") return result;
    const parsed = schema.safeParse(result.data);
    if (signal?.aborted) return { status: "unavailable" };
    return parsed.success ? { status: "ok", data: parsed.data } : invalidReceipt();
  } finally {
    if (retire) signal?.removeEventListener("abort", retire);
    if (unread !== null) discardUnreadDiagnosticReceipt(unread);
  }
}

// Both public diagnostic adapters request the unfiltered representation.
// The URL status parameter belongs to the local UI, not the API request.
// Do not accept a different echoed request mode as a fresh receipt.
function unfilteredDiagnosticSchema<T extends { status: string }>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
) {
  return {
    safeParse(value: unknown) {
      const parsed = schema.safeParse(value);
      if (!parsed.success || parsed.data.status !== "all") {
        return { success: false as const };
      }
      return parsed;
    },
  };
}

// Main's health schema projects unknown fields away; the merged schema
// retains checkIds. Use the raw envelope to distinguish protocol stages in
// both versions, and one catalog validator for both direct and staged reads.
function hasDiagnosticCatalog(value: unknown): value is { checkIds: unknown } {
  return typeof value === "object" && value !== null &&
    Object.prototype.hasOwnProperty.call(value, "checkIds");
}

function parseDeepHealthCatalog(value: unknown) {
  const parsed = AdminHealthResponseSchema.safeParse(value);
  if (!parsed.success) return parsed;
  const ids = hasDiagnosticCatalog(value) ? value.checkIds : undefined;
  if (parsed.data.status !== "all" || parsed.data.error !== null ||
      parsed.data.results.length !== 0 || !Array.isArray(ids) ||
      ids.length !== FULL_CHECK_IDS.length ||
      !FULL_CHECK_IDS.every(id => ids.includes(id))) {
    return { success: false as const };
  }
  return parsed;
}

function healthReadSchema(deep: boolean) {
  const unfiltered = unfilteredDiagnosticSchema(AdminHealthResponseSchema);
  return {
    safeParse(value: unknown) {
      if (hasDiagnosticCatalog(value)) {
        // Operational reads never receive a catalog. A legacy direct deep
        // read may show the valid idle catalog as unsupported, but a mixed
        // or malformed envelope is an invalid receipt, not an all-clear.
        return deep ? parseDeepHealthCatalog(value) : { success: false as const };
      }
      return unfiltered.safeParse(value);
    },
  };
}

export function getAdminHealth(
  fetchFn: OpsFetch,
  deep: boolean,
  signal?: AbortSignal,
): Promise<OpsResult<DiagnosticReceipt<AdminHealthResponse>>> {
  return validatedDiagnosticRead(
    fetchFn,
    `/api/admin-read/ops/health${deep ? "?deep=1" : ""}`,
    healthReadSchema(deep),
    signal,
  );
}

export function getAdminSecurity(
  fetchFn: OpsFetch,
  run: boolean,
  signal?: AbortSignal,
): Promise<OpsResult<DiagnosticReceipt<AdminSecurityResponse>>> {
  // CURRENT does not perform any security check on the initial page.
  // Avoid even a no-op diagnostics request until the explicit run link is used.
  if (!run) {
    return Promise.resolve({
      status: "ok",
      data: { status: "all", ran: false, results: [], error: null },
    });
  }
  return validatedDiagnosticRead(
    fetchFn,
    "/api/admin-read/ops/security?run=1",
    selectedDiagnosticSchema(unfilteredDiagnosticSchema(AdminSecurityResponseSchema)),
    signal,
  );
}

/** U02a: expose the existing bounded worker-monitor snapshot without client-side auth decisions. */
export function getAdminWorkers(
  fetchFn: OpsFetch,
  signal?: AbortSignal,
): Promise<OpsResult<DiagnosticReceipt<AdminWorkersResponse>>> {
  // An invalid successful receipt must replace stale monitoring data rather
  // than be retained as a transient transport failure by useApiResult.
  return validatedDiagnosticRead(fetchFn, "/api/admin-read/ops/workers",
    selectedDiagnosticSchema(AdminWorkersResponseSchema), signal);
}

/** U02c: never run whole-table integrity scans without explicit run=1.
 * CURRENT backend responds 501 for run=1 until MIG-0626 finishes per-check routes.
 */
export function getAdminIntegrity(
  fetchFn: OpsFetch,
  run: boolean,
  signal?: AbortSignal,
): Promise<OpsResult<DiagnosticReceipt<AdminIntegrityResponse>>> {
  if (!run) return Promise.resolve({ status: "ok", data: { ran: false, results: [] } });
  return validatedDiagnosticRead(fetchFn, "/api/admin-read/ops/integrity?run=1", AdminIntegrityResponseSchema, signal);
}

// CURRENT runOperationalHealthChecks and Hono GET /ops/health return these five
// identities. A valid DTO with missing, duplicate or unexpected rows is not
// a complete operational diagnosis, even when its HTTP status is 200.
const OPERATIONAL_CHECK_IDS = [
  "system_settings_single_row",
  "notification_processing_stuck",
  "notification_failed_volume",
  "open_moderation_cases_overdue",
  "x_id_merge_pending_stale",
] as const;

// CURRENT runHealthChecks returns all 22 identities. Until U03 assembles the
// authorized per-ID receipts, a nonempty subset is not proof of a completed run.
const FULL_CHECK_IDS = [
  "system_settings_single_row",
  "primary_event_sync",
  "orphan_event_ref",
  "orphan_video_ref",
  "available_slot_with_video",
  "submitted_slot_without_video",
  "reservation_group_user_mix",
  "public_video_without_youtube_id",
  "voided_video_visible",
  "slot_duplicate_start_time",
  "like_count_drift",
  "video_statistics_columns",
  "missing_video_youtube_metadata",
  "videos_outro_comment_legacy",
  "chapter_non_chapter_marker",
  "orphan_video_member",
  "notification_processing_stuck",
  "notification_failed_volume",
  "open_moderation_cases_overdue",
  "public_api_event_flag",
  "x_id_merge_pending_stale",
  "audit_logs_retention_candidates",
] as const;

// Keep CURRENT count-to-status rules for both the operational and full views.
// Never expose a reassuring summary for missing or contradictory results.
export function hasCompleteHealthResults(results: AdminHealthResponse["results"], fullRun: boolean): boolean {
  const expectedIds = fullRun ? FULL_CHECK_IDS : OPERATIONAL_CHECK_IDS;
  if (results.length !== expectedIds.length) return false;
  const ids = new Set(results.map(result => result.id));
  if (!expectedIds.every(id => ids.has(id))) return false;
  return results.every(isConsistentHealthResult);
}

function isConsistentHealthResult({ id, status, count, samples }: AdminHealthResponse["results"][number]): boolean {
  if (!Number.isSafeInteger(count) || count < 0) return false;
  // Match the pinned health producers: sampled rows are capped at five;
  // invariant-only checks never include samples. Count and sample reads may
  // observe different snapshots, so do not infer sample cardinality from count.
  if (samples.length > 5) return false;
  if (samples.length !== 0 && (
    id === "system_settings_single_row" || id === "video_statistics_columns" ||
    id === "chapter_non_chapter_marker" || id === "public_api_event_flag"
  )) return false;
  switch (id) {
    case "system_settings_single_row":
      return status === (count === 1 ? "ok" : "warn");
    case "notification_failed_volume":
      return status === (count >= 20 ? "warn" : count > 0 ? "info" : "ok");
    case "public_video_without_youtube_id":
    case "videos_outro_comment_legacy":
    case "audit_logs_retention_candidates":
      return status === (count === 0 ? "ok" : "info");
    case "video_statistics_columns":
    case "chapter_non_chapter_marker":
    case "public_api_event_flag":
      return status === "ok" && count === 0;
    case "primary_event_sync":
    case "orphan_event_ref":
    case "orphan_video_ref":
    case "available_slot_with_video":
    case "submitted_slot_without_video":
    case "reservation_group_user_mix":
    case "voided_video_visible":
    case "slot_duplicate_start_time":
    case "like_count_drift":
    case "missing_video_youtube_metadata":
    case "orphan_video_member":
    case "notification_processing_stuck":
    case "open_moderation_cases_overdue":
    case "x_id_merge_pending_stale":
      return status === (count === 0 ? "ok" : "warn");
    default:
      return false;
  }
}

// A catalog is valid only on the explicitly supported health/integrity
// catalog reads, never on a selected check or the direct security/worker reads.
// Check the raw JSON before schema parsing: schemas can strip unknown keys.
function selectedDiagnosticSchema<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
) {
  return {
    safeParse(value: unknown) {
      if (hasDiagnosticCatalog(value)) {
        return { success: false as const };
      }
      return schema.safeParse(value);
    },
  };
}

/**
 * MIG-0736 U03a preparation: collect the pinned MIG-0626 (#505) deep-health
 * catalog and one receipt per allowlisted check, serially. NOT wired to the
 * screen until that API merges and protected-browser acceptance is possible.
 * Never return a partial diagnosis or run a server-supplied arbitrary ID.
 */
export async function getAdminDeepHealthCandidate(
  fetchFn: OpsFetch,
  signal?: AbortSignal,
): Promise<OpsResult<DiagnosticReceipt<AdminHealthResponse>>> {
  const invalidReceipt = (): OpsResult<DiagnosticReceipt<AdminHealthResponse>> =>
    ({ status: "ok", data: { diagnosticError: "invalid_receipt" } });
  if (signal?.aborted) return { status: "unavailable" };

  // The existing shared schema on main strips future checkIds. Validate the
  // raw catalog against the pinned upstream allowlist before that stripping.
  const catalog = await validatedDiagnosticRead<AdminHealthResponse>(
    fetchFn, "/api/admin-read/ops/health?deep=1",
    { safeParse: parseDeepHealthCatalog }, signal,
  );
  if (catalog.status !== "ok" || isInvalidDiagnosticReceipt(catalog.data)) return catalog;

  const results: AdminHealthResponse["results"] = [];
  const selectedSchema = selectedDiagnosticSchema(AdminHealthResponseSchema);
  for (const id of FULL_CHECK_IDS) {
    if (signal?.aborted) return { status: "unavailable" };
    const receipt = await validatedDiagnosticRead(
      fetchFn, `/api/admin-read/ops/health/checks/${encodeURIComponent(id)}`,
      selectedSchema, signal,
    );
    if (receipt.status !== "ok" || isInvalidDiagnosticReceipt(receipt.data)) return receipt;
    const { status, error, results: rows } = receipt.data;
    // The pinned #505 mixed-group, Auth-like, slot-pair and retention checks
    // return count and sample from one SQL receipt (retention settings are
    // separate). Do not impose this equality on legacy independent reads.
    // Recheck this staged contract when MIG-0626 is integrated.
    if (status !== "all" || error !== null || rows.length !== 1 ||
        rows[0].id !== id || !isConsistentHealthResult(rows[0]) ||
        ((id === "reservation_group_user_mix" || id === "like_count_drift" ||
          id === "slot_duplicate_start_time" || id === "audit_logs_retention_candidates") &&
          rows[0].samples.length !== Math.min(rows[0].count, 5))) {
      return invalidReceipt();
    }
    results.push(rows[0]);
  }
  if (signal?.aborted) return { status: "unavailable" };
  return { status: "ok", data: { status: "all", results, error: null } };
}

/**
 * MIG-0736 U03b preparation against the pinned #505 per-ID integrity API.
 * The future caller supplies the canonical merged AdminIntegrityResponseSchema;
 * main's pre-run-only schema is intentionally NOT replaced in this branch.
 * No mounted caller, schema fork, or new dependency.
 */
type IntegrityCandidateRow = {
  id: string;
  area: string;
  severity: "danger" | "warning" | "info";
  count: number;
  issues: readonly unknown[];
  moreCount: number;
};

export type IntegrityCandidateResponse<R extends IntegrityCandidateRow> = {
  ran: boolean;
  results: R[];
  checkIds?: string[];
};

export type IntegrityCandidateSchema<R extends IntegrityCandidateRow> = {
  safeParse(value: unknown): { success: true; data: IntegrityCandidateResponse<R> } | { success: false };
};

// Match the exact staged MIG-0626 producer catalog. A check's severity and
// area are defined by its ID, not by its finding count or server-supplied label.
// Keep one ordered registry for the allowlist, collector and presentation gate.
const INTEGRITY_CHECK_METADATA = new Map<string, Pick<IntegrityCandidateRow, "area" | "severity">>([
  ["videos_primary_event_missing_event", { area: "videos", severity: "danger" }],
  ["videos_primary_event_not_in_video_events", { area: "videos", severity: "warning" }],
  ["videos_creator_x_missing", { area: "videos", severity: "danger" }],
  ["videos_invalid_visibility_status", { area: "videos", severity: "danger" }],
  ["events_invalid_visibility_status", { area: "events", severity: "danger" }],
  ["events_public_api_non_public", { area: "events", severity: "danger" }],
  ["video_events_orphan_video", { area: "video_events", severity: "danger" }],
  ["video_events_orphan_event", { area: "video_events", severity: "danger" }],
  ["video_events_duplicate", { area: "video_events", severity: "info" }],
  ["video_members_orphan_video", { area: "video_members", severity: "danger" }],
  ["video_members_x_user_missing", { area: "video_members", severity: "warning" }],
  ["video_members_invalid_edit_grant", { area: "video_members", severity: "danger" }],
  ["video_members_private_display_risk", { area: "video_members", severity: "info" }],
  ["slots_orphan_event", { area: "slots", severity: "danger" }],
  ["slots_orphan_video", { area: "slots", severity: "danger" }],
  ["slots_submitted_without_video", { area: "slots", severity: "danger" }],
  ["slots_available_with_video", { area: "slots", severity: "warning" }],
  ["slots_available_with_reservation_metadata", { area: "slots", severity: "danger" }],
  ["slots_group_mixed_status", { area: "slots", severity: "danger" }],
  ["slots_reserved_without_owner", { area: "slots", severity: "danger" }],
  ["slots_group_mixed_owner", { area: "slots", severity: "warning" }],
  ["slots_group_mixed_x_identity", { area: "slots", severity: "danger" }],
  ["slots_submitted_group_mixed_video", { area: "slots", severity: "danger" }],
  ["slots_duplicate_start_time", { area: "slots", severity: "warning" }],
  ["derived_missing_youtube_metadata", { area: "derived rows", severity: "warning" }],
  ["derived_orphan_youtube_metadata", { area: "derived rows", severity: "warning" }],
  ["audit_videos_orphan", { area: "audit_logs", severity: "info" }],
  ["audit_events_orphan", { area: "audit_logs", severity: "info" }],
  ["audit_x_users_orphan", { area: "audit_logs", severity: "info" }],
  ["staff_missing_subject_ids", { area: "event_staff", severity: "danger" }],
  ["staff_custom_without_keys", { area: "event_staff", severity: "warning" }],
  ["staff_non_custom_with_custom_json", { area: "event_staff", severity: "info" }],
  ["staff_owner_missing_permissions", { area: "event_staff", severity: "danger" }],
  ["staff_manager_has_dangerous_permissions", { area: "event_staff", severity: "warning" }],
  ["staff_custom_json_invalid", { area: "event_staff", severity: "warning" }],
  ["staff_duplicate_x_per_event", { area: "event_staff", severity: "danger" }],
]);
const INTEGRITY_CHECK_IDS = [...INTEGRITY_CHECK_METADATA.keys()];

// The base SQL checks always return a row, including count=0. The seven
// permission/staff checks intentionally omit zero findings (empty results).
// All return up to 50 samples except slots_duplicate_start_time (5).
const INTEGRITY_OPTIONAL_IDS = new Set<string>(INTEGRITY_CHECK_IDS.filter(id => id.startsWith("staff_")));

function isConsistentIntegrityRow(row: IntegrityCandidateRow, id: string): boolean {
  const sampleLimit = id === "slots_duplicate_start_time" ? 5 : 50;
  const metadata = INTEGRITY_CHECK_METADATA.get(id);
  return metadata !== undefined && row.id === id &&
    row.area === metadata.area && row.severity === metadata.severity &&
    Number.isSafeInteger(row.count) && row.count >= 0 &&
    (!INTEGRITY_OPTIONAL_IDS.has(id) || row.count > 0) && Number.isSafeInteger(row.moreCount) &&
    row.issues.length === Math.min(row.count, sampleLimit) &&
    row.moreCount === row.count - row.issues.length;
}

/** The collector emits every base check in order; staff zero rows are omitted. */
export function hasCompleteIntegrityResults(results: readonly IntegrityCandidateRow[]): boolean {
  let index = 0;
  for (const id of INTEGRITY_CHECK_IDS) {
    const row = results[index];
    if (row?.id !== id) {
      if (!INTEGRITY_OPTIONAL_IDS.has(id)) return false;
      continue;
    }
    if (!isConsistentIntegrityRow(row, id)) return false;
    index++;
  }
  return index === results.length;
}

export async function getAdminIntegrityCandidate<R extends IntegrityCandidateRow>(
  fetchFn: OpsFetch,
  schema: IntegrityCandidateSchema<R>,
  signal?: AbortSignal,
): Promise<OpsResult<DiagnosticReceipt<IntegrityCandidateResponse<R>>>> {
  const invalidReceipt = (): OpsResult<DiagnosticReceipt<IntegrityCandidateResponse<R>>> =>
    ({ status: "ok", data: { diagnosticError: "invalid_receipt" } });
  if (signal?.aborted) return { status: "unavailable" };

  const catalog = await validatedDiagnosticRead<IntegrityCandidateResponse<R>>(
    fetchFn, "/api/admin-read/ops/integrity?run=1", {
      safeParse(value: unknown) {
        const parsed = schema.safeParse(value);
        if (!parsed.success) return parsed;
        const { ran, results, checkIds } = parsed.data;
        if (ran || results.length !== 0 || !Array.isArray(checkIds) ||
            checkIds.length !== INTEGRITY_CHECK_IDS.length ||
            !INTEGRITY_CHECK_IDS.every(id => checkIds.includes(id))) {
          return { success: false as const };
        }
        return parsed;
      },
    }, signal,
  );
  if (catalog.status !== "ok" || isInvalidDiagnosticReceipt(catalog.data)) return catalog;

  const results: R[] = [];
  const selectedSchema = selectedDiagnosticSchema(schema);
  for (const id of INTEGRITY_CHECK_IDS) {
    if (signal?.aborted) return { status: "unavailable" };
    const receipt = await validatedDiagnosticRead(
      fetchFn, `/api/admin-read/ops/integrity/${encodeURIComponent(id)}`, selectedSchema, signal,
    );
    if (receipt.status !== "ok" || isInvalidDiagnosticReceipt(receipt.data)) return receipt;
    const { ran, results: rows } = receipt.data;
    if (!ran || rows.length > 1) return invalidReceipt();
    const optional = INTEGRITY_OPTIONAL_IDS.has(id);
    if (rows.length === 0) {
      if (!optional) return invalidReceipt();
      continue;
    }
    const row = rows[0];
    if (!isConsistentIntegrityRow(row, id)) {
      return invalidReceipt();
    }
    results.push(row);
  }
  if (signal?.aborted) return { status: "unavailable" };
  return { status: "ok", data: { ran: true, results } };
}

