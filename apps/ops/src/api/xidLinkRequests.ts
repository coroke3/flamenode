// MIG-0732 U01 provisional SA-090/091 client. Replace response typing with MIG-0605 contracts before merge.
import { AdminXLinkRequestsResponseSchema, type AdminXLinkRequestsResponse } from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";
import { send, type OpsWriteResult } from "./write.js";

export interface LinkRequestMutationResult { ok: boolean; message?: string }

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
    approve(id: string): Promise<OpsWriteResult<LinkRequestMutationResult>> {
      if (!enableMutations) return Promise.resolve({ status: "unavailable" });
      return send(fetchFn, "POST", "/api/xid/link-requests/" + encodeURIComponent(id) + "/approve");
    },
    reject(id: string, reason: string): Promise<OpsWriteResult<LinkRequestMutationResult>> {
      if (!enableMutations) return Promise.resolve({ status: "unavailable" });
      return send(fetchFn, "POST", "/api/xid/link-requests/" + encodeURIComponent(id) + "/reject", { reason: reason.trim() });
    },
  };
}
export type XidLinkRequestsApi = ReturnType<typeof createXidLinkRequestsApi>;
