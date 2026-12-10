/** MIG-0731 U03a: Admin moderation list candidate; no unsafe write transport. */
import {
  AdminModerationResponseSchema, type AdminModerationResponse,
} from "@flamenode/contracts";
import type { OpsFetch, OpsResult } from "./read.js";
import { getAdminReadJson } from "./adminUsers.js";
import { encodeAdminWriteId, sendAdminGuardedWrite, type AdminGuardedWriteResult } from "./adminUserEdits.js";
import { AdminOpsResultSchema, type AdminOpsResult } from "@flamenode/contracts";

export type ModerationFilters = { type: string; status: string; overdue: boolean };
const types = new Set(["x_reapply", "void", "duplicate", "rights", "operator"]);
const statuses = new Set(["open", "resolved", "rejected", "expired", "cancelled"]);
/** Match CURRENT fallback on absent/unsupported params. */
export function moderationFilters(params: URLSearchParams): ModerationFilters {
  // Next's CURRENT searchParams exposes repeated keys as string[]; none of
  // those arrays match the scalar allowlists or the exact overdue marker.
  const typeValues = params.getAll("type");
  const statusValues = params.getAll("status");
  const overdueValues = params.getAll("overdue");
  const type = typeValues.length === 1 ? typeValues[0] : "";
  const status = statusValues.length === 1 ? statusValues[0] : "";
  return {
    type: types.has(type) ? type : "all",
    status: statuses.has(status) ? status : "open",
    overdue: overdueValues.length === 1 && overdueValues[0] === "1",
  };
}
export function moderationReadPath(filters: ModerationFilters): string {
  const params = new URLSearchParams({ type: filters.type, status: filters.status });
  if (filters.overdue) params.set("overdue", "1");
  return "/api/admin-read/moderation?" + params.toString();
}
/** Match Hono's exact bounded GET receipt, not just its structural schema. */
const MODERATION_LIMIT = 100;
function validModerationReceipt(data: AdminModerationResponse, filters: ModerationFilters): boolean {
  // Hono and CURRENT both map unknown status (including "all") to "open".
  const type = types.has(filters.type) ? filters.type : "all";
  const status = statuses.has(filters.status) ? filters.status : "open";
  if (data.type !== type || data.status !== status || data.overdue !== filters.overdue ||
      !Number.isSafeInteger(data.now) || data.now < 0 || data.cases.length > MODERATION_LIMIT) return false;
  const ids = new Set<string>();
  // Hono returns ORDER BY c.created_at DESC; preserve ties and raw timestamps.
  let previousCreatedAt = Infinity;
  for (const row of data.cases) {
    if (!row.id || ids.has(row.id) || row.status !== status ||
        (type !== "all" && row.case_type !== type) ||
        (filters.overdue && (row.due_at === null || !(row.due_at < data.now)))) return false;
    if (!Number.isFinite(row.created_at) || row.created_at > previousCreatedAt) return false;
    previousCreatedAt = row.created_at;
    ids.add(row.id);
  }
  return true;
}

export function createAdminModerationApi(fetchFn: OpsFetch = (path, init) => fetch(path, init)) {
  return {
    async list(filters: ModerationFilters, signal?: AbortSignal): Promise<OpsResult<AdminModerationResponse>> {
      const requestedFilters: ModerationFilters = {
        type: filters.type, status: filters.status, overdue: filters.overdue,
      };
      const result = await getAdminReadJson(fetchFn, moderationReadPath(requestedFilters), signal);
      if (result.status !== "ok") return result;
      const parsed = AdminModerationResponseSchema.safeParse(result.data);
      return parsed.success && validModerationReceipt(parsed.data, requestedFilters)
        ? { status: "ok", data: parsed.data } : { status: "unavailable" };
    },
    /** SA-044 host owned by MIG-0603 (#523). Not called from a mounted Ops route. */
    async resolveCase(caseId: string, body: {
      status: "resolved" | "rejected" | "cancelled" | "expired";
      video_status: "" | "pending" | "public" | "private" | "voided";
      private_note: string;
    }): Promise<AdminGuardedWriteResult<AdminOpsResult>> {
      const encoded = encodeAdminWriteId(caseId);
      if (encoded === null || !caseId.trim()) return { status: "unavailable" };
      const path = "/api/admin/moderation/cases/" + encoded + "/status";
      const result = await sendAdminGuardedWrite<AdminOpsResult>(fetchFn, "POST", path, body);
      if (result.status !== "ok") return result;
      const parsed = AdminOpsResultSchema.safeParse(result.data);
      if (parsed.success) return { status: "ok", data: parsed.data };
      // A 200 {ok:true} with a contract-invalid receipt may follow a committed write.
      return result.data.ok ? { status: "unverified" } : { status: "unavailable" };
    },
  };
}
