// D-16-1 provisional: replace with @flamenode/contracts at merge
/** MIG-0725 U03: pending X ID link requests and unmounted SA-090/091 transport. */
import { ManageXLinkRequestsResponseSchema, type ManageXLinkRequestsResponse } from "@flamenode/contracts";
import { cancelUnreadBody, getJson, type OpsFetch, type OpsResult } from "./read.js";
import { send, type OpsWriteResult } from "./write.js";

/** Mirror the Hono pending LIMIT and require unambiguous row identities.
 * This is a receipt consistency check, never an authorization decision.
 */
function validQueueReceipt(data: ManageXLinkRequestsResponse): boolean {
  const rows = data.rows;
  return rows.length <= 100 &&
    rows.every(row => row.id.trim().length > 0) &&
    new Set(rows.map(row => row.id)).size === rows.length;
}

/** Server-side manageGate is the authority. A 404 must never reveal request contents. */
export async function readManageXLinkRequests(
  fetchFn: OpsFetch,
  signal?: AbortSignal,
): Promise<OpsResult<ManageXLinkRequestsResponse>> {
  // This private queue accepts only a receipt from the exact requested endpoint.
  // Native fetch refuses redirects; injected transports must not certify a
  // followed response either. Shared Ops GET/status handling stays unchanged.
  const result = await getJson<unknown>(async (path, init) => {
    const response = await fetchFn(path, { ...init, redirect: "error" });
    if (response.redirected) {
      cancelUnreadBody(response);
      throw new Error("x_link_queue_redirected");
    }
    // A 200 carrying Content-Range is not a complete private queue receipt.
    if (response.status === 200 && response.headers?.get("content-range") != null) {
      cancelUnreadBody(response);
      throw new Error("x_link_queue_partial");
    }
    return response;
  }, "/api/manage/x-link-requests", signal);
  if (result.status !== "ok") return result;
  const parsed = ManageXLinkRequestsResponseSchema.safeParse(result.data);
  // Never expose a partial, oversized or ambiguous queue as a successful receipt.
  return parsed.success && validQueueReceipt(parsed.data)
    ? { status: "ok", data: parsed.data } : { status: "unavailable" };
}

/** Provisional SA-090/091 result; matches MIG-0605's strict XIdLinkReviewResultSchema. */
export type XIdLinkReviewResult = { ok: boolean; message?: string };
export type XIdLinkReviewWriteResult = OpsWriteResult<XIdLinkReviewResult> | { status: "forbidden" };

function isReviewResult(value: unknown): value is XIdLinkReviewResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  return Object.prototype.hasOwnProperty.call(data, "ok") &&
    typeof data.ok === "boolean" &&
    Object.keys(data).every((key) => key === "ok" || key === "message") &&
    (data.message === undefined || typeof data.message === "string");
}

/** A queue row may be reviewed only if CURRENT's trimmed transport preserves its exact ID. */
export function isExactReviewRequestId(id: string): boolean {
  if (!id || id !== id.trim() || id === "." || id === "..") return false;
  try { encodeURIComponent(id); return true; }
  catch { return false; }
}

/**
 * Contract-first only. No mounted caller until MIG-0605 completes.
 * The API must authorize xid.link_requests and enforce its own CAS/audit.
 * Request identity belongs exclusively to the URL (D-16-1).
 */
async function reviewXIdLinkRequest(
  fetchFn: OpsFetch,
  requestId: string,
  action: "approve" | "reject",
  reason?: string,
): Promise<XIdLinkReviewWriteResult> {
  const id = requestId.trim();
  if (!id) return { status: "ok", data: { ok: false, message: "申請 ID がありません。" } };
  // Literal dot segments are normalized by URL parsers, even when percent-encoded.
  if (id === "." || id === "..") return { status: "unavailable" };
  try {
    const path = "/api/xid/link-requests/" + encodeURIComponent(id) + "/" + action;
    const body = action === "approve" ? {} : { reason: (reason ?? "").trim().slice(0, 500) };
    // Keep shared D-17-3 send() unchanged. For this privileged queue a 403
    // requires revalidation, irrespective of its body or provider message.
    let forbidden = false;
    const result = await send<XIdLinkReviewResult>(async (url, init) => {
      const response = await fetchFn(url, { ...init, redirect: "error" });
      // The canonical review executor completes with HTTP 200. Other 2xx
      // responses (including 202 Accepted and partial receipts), redirects,
      // timeouts and server errors cannot certify its outcome.
      // Preserve D-17-3 handling of explicit 4xx denial bodies.
      if (response.redirected || response.status < 200 ||
          (response.status > 200 && response.status < 400) ||
          response.status === 408 || response.status >= 500) {
        cancelUnreadBody(response);
        throw new Error("x_link_review_outcome_unknown");
      }
      if (response.status === 403) {
        cancelUnreadBody(response);
        forbidden = true;
        // Never parse or wait for the original forbidden response body.
        return new Response(null, { status: 403 });
      }
      return response;
    }, "POST", path, body);
    if (forbidden) return { status: "forbidden" };
    if (result.status !== "ok") return result;
    if (!isReviewResult(result.data)) return { status: "unavailable" };
    return { status: "ok", data: { ok: result.data.ok, ...(result.data.message === undefined ? {} : { message: result.data.message }) } };
  } catch {
    return { status: "unavailable" };
  }
}

export function approveXIdLinkRequest(
  fetchFn: OpsFetch, requestId: string,
): Promise<XIdLinkReviewWriteResult> {
  return reviewXIdLinkRequest(fetchFn, requestId, "approve");
}

export function rejectXIdLinkRequest(
  fetchFn: OpsFetch, requestId: string, reason?: string,
): Promise<XIdLinkReviewWriteResult> {
  return reviewXIdLinkRequest(fetchFn, requestId, "reject", reason);
}
