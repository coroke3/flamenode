import { ManageNotificationCenterResponseSchema, type ManageNotificationCenterResponse } from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";
import { isTerminalNotificationFailure } from "@flamenode/domain/admin";

/** Next.js CURRENT receives an array for repeated keys and treats it as absent. */
function notificationFilterValue(search: URLSearchParams, name: string): string {
  const values = search.getAll(name);
  return values.length === 1 ? values[0] : "";
}

/**
 * MIG-0725 U02: CURRENT GET-form parameters, including empty values, are the
 * single source of truth for both the URL and the Hono request.
 */
export function notificationCenterPath(search: URLSearchParams): string {
  const query = new URLSearchParams();
  for (const name of ["event", "notif", "status"]) {
    if (search.getAll(name).length === 1) query.set(name, notificationFilterValue(search, name));
  }
  const suffix = query.toString();
  return "/api/manage/notifications" + (suffix ? "?" + suffix : "");
}

/** Hono echoes normalized filters and reads at most 50 matching outbox rows.
 * The event-title/sidebar projection is independently capped at 100, so it is
 * not a complete authorization allowlist for an unfiltered notification read.
 */
function validNotificationReceipt(data: ManageNotificationCenterResponse, search: URLSearchParams): boolean {
  const event = notificationFilterValue(search, "event").trim();
  const rawNotif = notificationFilterValue(search, "notif");
  const notif = rawNotif === "video" || rawNotif === "x_id" || rawNotif === "slot" ||
    rawNotif === "chapter" || rawNotif === "other" ? rawNotif : "all";
  const status = notificationFilterValue(search, "status").trim();
  if (data.eventFilter !== event || data.notifFilter !== notif || data.statusFilter !== status) return false;
  const rows = data.notifications;
  if (rows.length > 50 || (data.schemaMissing && rows.length !== 0) ||
      rows.some(row => !row.id || row.event_id === null || (event !== "" && row.event_id !== event)) ||
      new Set(rows.map(row => row.id)).size !== rows.length) return false;
  if (data.failedCount !== rows.filter(row => isTerminalNotificationFailure(row.status)).length) return false;
  if (status === "failed") return rows.every(row => isTerminalNotificationFailure(row.status));
  if (status === "pending" || status === "processing" || status === "sent" || status === "cancelled") {
    return rows.every(row => row.status === status);
  }
  return true;
}

export async function readManageNotifications(
  fetchFn: OpsFetch,
  search: URLSearchParams,
  signal?: AbortSignal,
): Promise<OpsResult<ManageNotificationCenterResponse>> {
  if (signal?.aborted) return { status: "unavailable" };
  // Capture the request filters before transport. A later mutation of the
  // caller-owned URLSearchParams cannot redefine the expected receipt scope.
  const requestedSearch = new URLSearchParams(search);
  // The requested private notification endpoint must supply the receipt.
  // Do not follow redirects or interpret a followed response's body/status.
  const result = await getJson<unknown>(async (path, init) => {
    const response = await fetchFn(path, { ...init, redirect: "error" });
    if (response.redirected || response.type === "opaque" || response.type === "opaqueredirect" ||
        response.status === 0 || (response.status >= 300 && response.status < 400)) {
      throw new Error("notification_center_non_direct_receipt");
    }
    // A partial representation cannot certify the complete private queue.
    if (response.status === 200 && response.headers?.get("content-range") != null) {
      throw new Error("notification_center_partial_receipt");
    }
    return response;
  }, notificationCenterPath(requestedSearch), signal);
  if (result.status !== "ok") return result;
  const parsed = ManageNotificationCenterResponseSchema.safeParse(result.data);
  // A schema-valid but misplaced or contradictory receipt is also unavailable.
  return parsed.success && validNotificationReceipt(parsed.data, requestedSearch)
    ? { status: "ok", data: parsed.data } : { status: "unavailable" };
}
