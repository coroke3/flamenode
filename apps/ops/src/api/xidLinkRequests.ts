// MIG-0732 U01 provisional SA-090/091 client. Replace response typing with MIG-0605 contracts before merge.
import { AdminXLinkRequestsResponseSchema, type AdminXLinkRequestsResponse } from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";
import { send, type OpsWriteResult } from "./write.js";

export interface LinkRequestMutationResult { ok: boolean; message?: string }
// A canonical 503 may mean the decision committed but slot reflection is
// pending. Keep its diagnostic without classifying it as a known rejection.
export type LinkRequestMutationOutcome = OpsWriteResult<LinkRequestMutationResult> |
  { status: "unverified"; message?: string };

export function linkRequestMutationSegment(id: string): string | null {
  // Hono trims the path parameter. Do not silently address a different row.
  // Reject dot segments and ambiguous pre-encoded legacy IDs.
  if (!id || id !== id.trim() || id === "." || id === ".." ||
      /[\u0000-\u001f\u007f]/.test(id) || /%[0-9a-f]{2}/i.test(id)) return null;
  try { return encodeURIComponent(id); }
  catch { return null; }
}

async function reviewLinkRequest(
  fetchFn: OpsFetch, id: string, operation: "approve" | "reject", body: object,
): Promise<LinkRequestMutationOutcome> {
  const segment = linkRequestMutationSegment(id);
  if (segment === null) return { status: "ok", data: { ok: false, message: "申請 ID を確認してください。" } };
  let httpStatus = 0;
  const directFetch: OpsFetch = async (path, init) => {
    const receipt = await fetchFn(path, { ...init, redirect: "error" });
    if (receipt.redirected || receipt.type === "opaque" || receipt.type === "opaqueredirect" ||
        receipt.type === "error" || ![200,400,401,403,404,409,413,503].includes(receipt.status) ||
        receipt.ok !== (receipt.status === 200)) throw new Error("unexpected X link review receipt");
    httpStatus = receipt.status;
    return receipt;
  };
  const result = await send<LinkRequestMutationResult>(directFetch, "POST",
    "/api/xid/link-requests/" + segment + "/" + operation, body);
  if (result.status !== "ok") return result;
  const data = result.data;
  // Match the staged closed response schema without importing an unmerged
  // contract into this consumer. Unknown fields are not decision evidence.
  if (Object.keys(data).some(key => key !== "ok" && key !== "message") ||
      (data.message !== undefined && typeof data.message !== "string") ||
      data.ok !== (httpStatus === 200)) return { status: "unavailable" };
  if (httpStatus === 503) return { status: "unverified", message: data.message };
  return result;
}

// Keep the read-only queue scoped to the same SQL predicates as CURRENT and
// Hono. Merge/revert requests belong to a different administrative surface.
const LINK_REQUEST_TYPES = new Set(["new_link", "existing_link", "alias"]);
const LINK_AUDIT_TABLES = new Set(["x_identity_requests", "x_user_account_links", "x_users"]);
const LINK_AUDIT_OPERATIONS = new Set(["UPDATE", "CREATE", "DELETE"]);

/** Mutations remain disabled until MIG-0605 backend parity and independent review are accepted. */
export function createXidLinkRequestsApi(fetchFn: OpsFetch, enableMutations = false) {
  return {
    async get(signal?: AbortSignal): Promise<OpsResult<AdminXLinkRequestsResponse>> {
      // Only this protected admin endpoint may supply a read receipt.
      const response = await getJson<unknown>(async (path, init) => {
        const receipt = await fetchFn(path, { ...init, redirect: "error" });
        if (receipt.redirected) throw new Error("admin_x_link_requests_redirected");
        return receipt;
      }, "/api/admin-read/x-link-requests", signal);
      if (response.status !== "ok") return response;
      const parsed = AdminXLinkRequestsResponseSchema.safeParse(response.data);
      if (!parsed.success) return { status: "unavailable" };
      const { pending, recentRejected, recentAudit } = parsed.data;
      // Match CURRENT and Hono list limits and unique primary-key rows.
      // Request IDs share a namespace; audit IDs are independent.
      const requestIds = [...pending, ...recentRejected].map(row => row.id);
      const auditIds = recentAudit.map(row => row.id);
      if (pending.length > 100 || recentRejected.length > 10 || recentAudit.length > 30 ||
          requestIds.some(id => !id) || new Set(requestIds).size !== requestIds.length ||
          auditIds.some(id => !id) || new Set(auditIds).size !== auditIds.length ||
          pending.some(row => !LINK_REQUEST_TYPES.has(row.request_type)) ||
          recentRejected.some(row => !LINK_REQUEST_TYPES.has(row.request_type)) ||
          recentAudit.some(row => !LINK_AUDIT_TABLES.has(row.table_name) ||
            !LINK_AUDIT_OPERATIONS.has(row.operation) || row.changedKeys.length > 6 ||
            new Set(row.changedKeys).size !== row.changedKeys.length)) {
        return { status: "unavailable" };
      }
      return { status: "ok", data: parsed.data };
    },
    approve(id: string): Promise<LinkRequestMutationOutcome> {
      if (!enableMutations) return Promise.resolve({ status: "unavailable" });
      // SA-090 requires an actual JSON object, not a bodyless POST.
      return reviewLinkRequest(fetchFn, id, "approve", {});
    },
    reject(id: string, reason: string): Promise<LinkRequestMutationOutcome> {
      if (!enableMutations) return Promise.resolve({ status: "unavailable" });
      return reviewLinkRequest(fetchFn, id, "reject", { reason: reason.trim().slice(0, 500) });
    },
  };
}
export type XidLinkRequestsApi = ReturnType<typeof createXidLinkRequestsApi>;
