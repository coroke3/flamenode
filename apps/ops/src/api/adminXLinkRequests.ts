/** MIG-0732 U06: Admin X ID link requests read/review transport (canonical MIG-0605 SA-090/091). */
import {
  AdminXLinkRequestsResponseSchema,
  type AdminXLinkRequestsResponse,
} from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";
import {
  approveXIdLinkRequest,
  isExactReviewRequestId,
  rejectXIdLinkRequest,
  type XIdLinkReviewResult,
  type XIdLinkReviewWriteResult,
} from "./manageXLinkRequests.js";

export {
  approveXIdLinkRequest,
  isExactReviewRequestId,
  rejectXIdLinkRequest,
  type XIdLinkReviewResult,
  type XIdLinkReviewWriteResult,
};

/** Mirror Hono limits and require unambiguous non-empty pending row identities. */
function validAdminQueueReceipt(data: AdminXLinkRequestsResponse): boolean {
  const pending = data.pending;
  return (
    pending.length <= 100 &&
    data.recentRejected.length <= 50 &&
    data.recentAudit.length <= 50 &&
    pending.every((row) => row.id.trim().length > 0) &&
    new Set(pending.map((row) => row.id)).size === pending.length
  );
}

/** Fail-closed GET /api/admin-read/x-link-requests: rejects redirects, partial 200s, and invalid schemas. */
export async function readAdminXLinkRequests(
  fetchFn: OpsFetch,
  signal?: AbortSignal,
): Promise<OpsResult<AdminXLinkRequestsResponse>> {
  const result = await getJson<unknown>(async (path, init) => {
    const response = await fetchFn(path, { ...init, redirect: "error" });
    if (response.redirected) throw new Error("admin_x_link_queue_redirected");
    if (response.status === 200 && response.headers?.get("content-range") != null) {
      throw new Error("admin_x_link_queue_partial");
    }
    return response;
  }, "/api/admin-read/x-link-requests", signal);
  if (result.status !== "ok") return result;
  const parsed = AdminXLinkRequestsResponseSchema.safeParse(result.data);
  return parsed.success && validAdminQueueReceipt(parsed.data)
    ? { status: "ok", data: parsed.data }
    : { status: "unavailable" };
}
