/** MIG-0732 U07: Fail-closed read/preview transport for /api/admin-read/x-id-merges. */
import {
  AdminXIdMergesResponseSchema,
  type AdminXIdMergesResponse,
} from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";

export type AdminXIdMergesViewMode = "requests" | "reverts";

export const ADMIN_XMERGE_MAX_REQUESTS = 50;
export const ADMIN_XMERGE_MAX_REVERTS = 100;
export const ADMIN_XMERGE_MAX_PREVIEW = 51;

function validAdminXIdMergesReceipt(data: AdminXIdMergesResponse): boolean {
  if (!Number.isFinite(data.now) || data.now <= 0) return false;
  if (data.requests.length > ADMIN_XMERGE_MAX_REQUESTS) return false;
  if (data.reverts.length > ADMIN_XMERGE_MAX_REVERTS) return false;
  if (
    !data.requests.every(
      (row) =>
        row.id.trim().length > 0 &&
        row.preview.length <= ADMIN_XMERGE_MAX_PREVIEW &&
        row.impact.length <= 32,
    )
  ) {
    return false;
  }
  if (!data.reverts.every((row) => row.id.trim().length > 0)) return false;
  if (new Set(data.requests.map((r) => r.id)).size !== data.requests.length) return false;
  if (new Set(data.reverts.map((r) => r.id)).size !== data.reverts.length) return false;
  return true;
}

export function normalizeMergesView(raw: string | null | undefined): AdminXIdMergesViewMode {
  return raw === "reverts" ? "reverts" : "requests";
}

export function buildAdminXIdMergesPath(
  view: AdminXIdMergesViewMode,
  impactId?: string | null,
): string {
  const params = new URLSearchParams({ view });
  const trimmed = impactId?.trim();
  if (view === "requests" && trimmed) {
    params.set("impact", trimmed);
  }
  return "/api/admin-read/x-id-merges?" + params.toString();
}

export async function readAdminXIdMerges(
  fetchFn: OpsFetch,
  options: { view: AdminXIdMergesViewMode; impactId?: string | null },
  signal?: AbortSignal,
): Promise<OpsResult<AdminXIdMergesResponse>> {
  const endpoint = buildAdminXIdMergesPath(options.view, options.impactId);
  const result = await getJson<unknown>(async (path, init) => {
    const response = await fetchFn(path, { ...init, redirect: "error" });
    if (response.redirected) throw new Error("admin_x_merge_redirected");
    if (response.status === 200 && response.headers?.get("content-range") != null) {
      throw new Error("admin_x_merge_partial");
    }
    return response;
  }, endpoint, signal);
  if (result.status !== "ok") return result;
  const parsed = AdminXIdMergesResponseSchema.safeParse(result.data);
  return parsed.success && validAdminXIdMergesReceipt(parsed.data)
    ? { status: "ok", data: parsed.data }
    : { status: "unavailable" };
}
