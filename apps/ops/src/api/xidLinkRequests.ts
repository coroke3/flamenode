// MIG-0732 U01 provisional SA-090/091 client. Replace response typing with MIG-0605 contracts before merge.
import { AdminXLinkRequestsResponseSchema, type AdminXLinkRequestsResponse } from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";
import { send, type OpsWriteResult } from "./write.js";

const COMPLETE_JSON_CONTENT_TYPE_RE = /^[ \t]*application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?[ \t]*$/i;

function hasCompleteJsonReceipt(response: Response): boolean {
  const headers = response.headers;
  if (!headers || typeof headers.get !== "function") return false;
  const contentType = headers.get("content-type");
  return headers.get("content-range") == null &&
    typeof contentType === "string" &&
    COMPLETE_JSON_CONTENT_TYPE_RE.test(contentType);
}

function retireUnreadBody(response: Response): void {
  try {
    const body = response.body;
    const cancel = body?.cancel;
    if (typeof cancel === "function") {
      Promise.resolve(cancel.call(body)).catch(() => {});
    }
  } catch {
    // Best-effort stream cleanup must never block or override a direct receipt classification.
  }
}

export interface LinkRequestMutationResult { ok: boolean; message?: string }
// A canonical 503 may mean the decision committed but slot reflection is
// pending. Keep its diagnostic without classifying it as a known rejection.
export type LinkRequestMutationOutcome = OpsWriteResult<LinkRequestMutationResult> |
  { status: "unverified"; message?: string } |
  { status: "forbidden" } |
  { status: "stale"; message?: string };

export function linkRequestMutationSegment(id: string): string | null {
  // Hono trims the path parameter. Do not silently address a different row.
  // Reject dot segments and ambiguous pre-encoded legacy IDs.
  if (typeof id !== "string" || !id || id !== id.trim() || id.length > 128 || id === "." || id === ".." ||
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
    const receiptType = receipt.type;
    const receiptStatus = receipt.status;
    if (receipt.redirected || receiptType === "opaque" || receiptType === "opaqueredirect" ||
        receiptType === "error" || !Number.isInteger(receiptStatus) ||
        ![200,400,401,403,404,409,413,503].includes(receiptStatus) ||
        receipt.ok !== (receiptStatus === 200)) {
      retireUnreadBody(receipt);
      throw new Error("unexpected X link review receipt");
    }
    httpStatus = receiptStatus;
    // Review authority is determined by the direct denial status. Do not
    // wait for, expose, or trust a denial body (it may never settle).
    if (httpStatus === 403) {
      retireUnreadBody(receipt);
      throw new Error("X link review forbidden");
    }
    // Direct 401 is authoritative without a body; send() returns anonymous unread.
    if (httpStatus === 401) {
      retireUnreadBody(receipt);
      return receipt;
    }
    // Other decisions need complete JSON before certifying success, stale or known rejection.
    if (!hasCompleteJsonReceipt(receipt)) {
      retireUnreadBody(receipt);
      throw new Error("incomplete X link review receipt");
    }
    return receipt;
  };
  const result = await send<LinkRequestMutationResult>(directFetch, "POST",
    "/api/xid/link-requests/" + segment + "/" + operation, body);
  if (httpStatus === 403) return { status: "forbidden" };
  if (result.status !== "ok") return result;
  const data = result.data;
  // Match the staged closed response schema without importing an unmerged
  // contract into this consumer. Unknown fields are not decision evidence.
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { status: "unavailable" };
  const proto = Object.getPrototypeOf(data);
  if (proto !== Object.prototype && proto !== null) return { status: "unavailable" };
  if (Object.keys(data).some(key => key !== "ok" && key !== "message")) return { status: "unavailable" };
  const okDesc = Object.getOwnPropertyDescriptor(data, "ok");
  const messageDesc = Object.getOwnPropertyDescriptor(data, "message");
  if (!okDesc || !okDesc.enumerable || !("value" in okDesc)) return { status: "unavailable" };
  if (messageDesc && (!messageDesc.enumerable || !("value" in messageDesc))) return { status: "unavailable" };
  const ok = okDesc.value;
  const message = messageDesc ? messageDesc.value : undefined;
  if ((message !== undefined && typeof message !== "string") ||
      ok !== (httpStatus === 200)) return { status: "unavailable" };
  if (httpStatus === 503) return { status: "unverified", message };
  // Missing/processed/changed requests are not a fresh pending-queue
  // baseline. Require a new authorized read rather than retrying a row.
  if (httpStatus === 404 || httpStatus === 409) return { status: "stale", message };
  return { status: "ok", data: message === undefined ? { ok } : { ok, message } };
}

// Keep the read-only queue scoped to the same SQL predicates as CURRENT and
// Hono. Merge/revert requests belong to a different administrative surface.
const LINK_REQUEST_TYPES = new Set(["new_link", "existing_link", "alias"]);
const LINK_AUDIT_TABLES = new Set(["x_identity_requests", "x_user_account_links", "x_users"]);
const LINK_AUDIT_OPERATIONS = new Set(["UPDATE", "CREATE", "DELETE"]);

/** CURRENT and Hono order each queue separately by descending timestamp.
 * Equal timestamps have no defined secondary key; preserve their order.
 * Legacy finite negative/fractional timestamps are not rewritten here.
 */
function newestFirst<T>(rows: readonly T[], timestamp: (row: T) => number): boolean {
  let previous = Infinity;
  for (let index = 0; index < rows.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(rows, index)) return false;
    const row = rows[index]!;
    const current = timestamp(row);
    if (!Number.isFinite(current) || current > previous) return false;
    previous = current;
  }
  return true;
}

/** The producer sorts distinct changed keys with JS default UTF-16 order,
 * then takes six. Keep empty and legacy keys; never repair a receipt by sorting.
 */
function sortedChangeKeys(keys: readonly string[]): boolean {
  let previous: string | undefined;
  for (let index = 0; index < keys.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(keys, index)) return false;
    const key = keys[index];
    if (typeof key !== "string" || (index > 0 && previous! >= key)) return false;
    previous = key;
  }
  return true;
}

/** Mutations remain disabled until MIG-0605 backend parity and independent review are accepted. */
export function createXidLinkRequestsApi(fetchFn: OpsFetch, enableMutations = false) {
  return {
    async get(signal?: AbortSignal): Promise<OpsResult<AdminXLinkRequestsResponse>> {
      if (signal?.aborted) return { status: "unavailable" };
      // Only this protected admin endpoint may supply a read receipt.
      const response = await getJson<unknown>(async (path, init) => {
        const receipt = await fetchFn(path, { ...init, redirect: "error" });
        const receiptType = receipt.type;
        const receiptStatus = receipt.status;
        // Match the sibling X ID merges GET boundary. A non-direct or
        // inconsistent response cannot establish either data or auth denial.
        if (receipt.redirected || receiptType === "opaque" ||
            receiptType === "opaqueredirect" || receiptType === "error" ||
            !Number.isInteger(receiptStatus) ||
            (receiptStatus !== 200 && (receiptStatus < 400 || receiptStatus > 599)) ||
            receipt.ok !== (receiptStatus === 200)) {
          retireUnreadBody(receipt);
          throw new Error("unexpected admin X link requests receipt");
        }
        if (signal?.aborted) {
          retireUnreadBody(receipt);
          return receipt;
        }
        // A correctly shaped body is not a complete private receipt if its
        // transport identifies a range or a non-JSON representation.
        // Direct denial statuses remain authoritative in getJson.
        if (receiptStatus === 200 && !hasCompleteJsonReceipt(receipt)) {
          retireUnreadBody(receipt);
          throw new Error("incomplete admin X ID read receipt");
        }
        // getJson reads bodies only for 200 and optional 403 metadata; retire unread bodies for 401/404/5xx.
        if (receiptStatus !== 200 && receiptStatus !== 403) {
          retireUnreadBody(receipt);
        }
        return receipt;
      }, "/api/admin-read/x-link-requests", signal);
      // The shared mapper may settle just before the awaiting scope is retired.
      if (signal?.aborted) return { status: "unavailable" };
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
          !newestFirst(pending, row => row.requested_at) ||
          !newestFirst(recentRejected, row => row.requested_at) ||
          !newestFirst(recentAudit, row => row.created_at) ||
          pending.some(row => !LINK_REQUEST_TYPES.has(row.request_type)) ||
          recentRejected.some(row => !LINK_REQUEST_TYPES.has(row.request_type)) ||
          recentAudit.some(row => !LINK_AUDIT_TABLES.has(row.table_name) ||
            !LINK_AUDIT_OPERATIONS.has(row.operation) || row.changedKeys.length > 6 ||
            !sortedChangeKeys(row.changedKeys))) {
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
      const normalizedReason = typeof reason === "string" ? reason.trim().slice(0, 500) : "";
      return reviewLinkRequest(fetchFn, id, "reject", { reason: normalizedReason });
    },
  };
}
export type XidLinkRequestsApi = ReturnType<typeof createXidLinkRequestsApi>;
