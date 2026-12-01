// D-16-1 provisional: replace with @flamenode/contracts at merge (restore API MIG-0662).
import type {
  AdminAuditDetailResponse, AdminAuditRestoreResponse, AdminAuditSettingsResponse,
  AuditLogDryRunResult, UpdateAuditLogSettingsResult,
} from "@flamenode/contracts";
import {
  AdminAuditDetailResponseSchema, AdminAuditRestoreResponseSchema, AdminAuditSettingsResponseSchema,
  AuditDryRunSchema, AuditSettingsPatchSchema,
} from "@flamenode/contracts";
import { send, type OpsWriteResult } from "./write.js";

export interface RestoreAuditResult {
  ok: boolean;
  message?: string;
  restore_run_id?: string;
  diff?: { current: Record<string,unknown> | null; target: Record<string,unknown> | null; conflicts: string[] };
}
export interface AuditMutations {
  detail(id: string, signal?: AbortSignal): Promise<OpsResult<AdminAuditDetailResponse>>;
  runs(signal?: AbortSignal): Promise<OpsResult<AdminAuditRestoreResponse>>;
  settings(signal?: AbortSignal): Promise<OpsResult<AdminAuditSettingsResponse>>;
  dryRun(auditId: string, reason: string): Promise<OpsWriteResult<AuditLogDryRunResult>>;
  restore(auditId: string, reason: string, confirm: string, force: boolean): Promise<OpsWriteResult<RestoreAuditResult>>;
  saveSettings(patch: AdminAuditSettingsResponse["settings"]): Promise<OpsWriteResult<UpdateAuditLogSettingsResult>>;
}
function auditMutationResult<T extends {ok:boolean;message?:string}>(result: OpsWriteResult<T>): OpsWriteResult<T> {
  if (result.status !== "ok") return result;
  if (typeof result.data.ok !== "boolean" ||
      (result.data.message !== undefined && typeof result.data.message !== "string")) {
    return {status:"unavailable"};
  }
  return result;
}
function isAuditDiffRecord(value: unknown): boolean {
  return value === null || (typeof value === "object" && !Array.isArray(value));
}
function validAuditDiff(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const {current,target,conflicts} = value as Record<string,unknown>;
  return isAuditDiffRecord(current) && isAuditDiffRecord(target) &&
    Array.isArray(conflicts) && conflicts.every(key => typeof key === "string");
}
async function getValidated<T>(fetchFn: OpsFetch, path: string, schema: {safeParse(v: unknown): {success:boolean;data?:T}}, signal?: AbortSignal): Promise<OpsResult<T>> {
  const read = await getJson<unknown>(fetchFn,path,signal);
  if (read.status !== "ok") return read;
  const parsed = schema.safeParse(read.data);
  return parsed.success && parsed.data !== undefined
    ? {status:"ok",data:parsed.data} : {status:"unavailable"};
}
import {
  AdminAuditListResponseSchema,
  AdminAuditPayloadChunkResponseSchema,
  type AdminAuditListResponse,
} from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";
import { auditDetailSegment, auditListApiPath, type AuditListQuery } from "../lib/auditListQuery.js";

export type AuditPayloadField = "before" | "after" | "inverse";
export type AuditAuditApi = AuditMutations & {
  list: (query: AuditListQuery, signal?: AbortSignal) => Promise<OpsResult<AdminAuditListResponse>>;
  payload: (id: string, field: AuditPayloadField, signal?: AbortSignal, expectedTotal?: number) => Promise<OpsResult<string | null>>;
};
// Fixed wire windows in CURRENT and the staged MIG-0626 reader, respectively.
const PAYLOAD_CHUNK_CHARS = 12_000;
const MIG_0626_PAYLOAD_CHUNK_CHARS = 10_000;
const MAX_PAYLOAD_CHARS = 1_000_000;
const MAX_PAYLOAD_CHUNKS = 100;

export function createAdminAuditApi(fetchFn: OpsFetch = (input, init) => fetch(input, init)): AuditAuditApi {
  // Audit reads must never accept a followed redirect as a schema-shaped payload.
  // Keep this local to the audit API; shared getJson semantics for other Ops routes remain unchanged.
  const readFetch: OpsFetch = async (input, init) => {
    const response = await fetchFn(input, { ...init, redirect: "error" });
    if (response.redirected) throw new Error("unexpected audit API redirect");
    return response;
  };
  return {
    async detail(id,signal) {
      const segment = auditDetailSegment(id);
      if (segment === null) return { status: "unavailable" };
      const result = await getValidated<AdminAuditDetailResponse>(readFetch,
        "/api/admin-read/audit/" + segment, AdminAuditDetailResponseSchema, signal);
      if (result.status !== "ok") return result;
      // The detail query selects a single exact audit ID. Never associate another
      // row's metadata or restore eligibility with the requested payload.
      return id && result.data.row.id === id ? result : { status: "unavailable" };
    },
    runs(signal) {
      return getValidated(readFetch,"/api/admin-read/audit/restore",AdminAuditRestoreResponseSchema,signal);
    },
    settings(signal) {
      return getValidated(readFetch,"/api/admin-read/audit-settings",AdminAuditSettingsResponseSchema,signal);
    },
    async dryRun(auditId,reason) {
      const body = AuditDryRunSchema.safeParse({audit_id:auditId,reason});
      if (!body.success) return {status:"ok",data:{ok:false,message:"理由を入力してください。"}};
      const result = auditMutationResult(await send<AuditLogDryRunResult>(fetchFn,"POST","/api/admin/audit/dry-run",body.data));
      return result.status === "ok" && !validAuditDiff(result.data.diff)
        ? {status:"unavailable"} : result;
    },
    async restore(auditId,reason,confirm,force) {
      // Client-side guard supplements (never replaces) server-side restore confirmation.
      if (!reason.trim() || reason.trim().length>500 || confirm !== "RESTORE "+auditId || !auditId.trim()) {
        return {status:"ok",data:{ok:false,message:"確認テキストと理由を確認してください。"}};
      }
      const result = auditMutationResult(await send<RestoreAuditResult>(fetchFn,"POST","/api/admin/audit/restore",{
        audit_id:auditId,reason,confirm_text:confirm,force_overwrite:force?"1":"0",
      }));
      if (result.status === "ok" && (!validAuditDiff(result.data.diff) ||
          (result.data.restore_run_id !== undefined && typeof result.data.restore_run_id !== "string"))) {
        return {status:"unavailable"};
      }
      return result;
    },
    async saveSettings(patch) {
      const data=AuditSettingsPatchSchema.safeParse(patch);
      if (!data.success || Object.keys(data.data).length!==5) {
        return {status:"ok",data:{ok:false,message:"入力エラー"}};
      }
      return auditMutationResult(await send<UpdateAuditLogSettingsResult>(fetchFn,"POST","/api/admin/audit/settings",data.data));
    },
    async list(query, signal) {
      const result = await getJson<unknown>(readFetch, auditListApiPath(query), signal);
      if (result.status !== "ok") return result;
      const parsed = AdminAuditListResponseSchema.safeParse(result.data);
      return parsed.success ? { status: "ok", data: parsed.data } : { status: "unavailable" };
    },
    async payload(id, field, signal, expectedTotal) {
      // Detail metadata is a separate receipt. Pin its non-null code-point
      // length before the first GET; list previews may omit that expectation.
      if (expectedTotal !== undefined && (!Number.isSafeInteger(expectedTotal) ||
          expectedTotal < 0 || expectedTotal > MAX_PAYLOAD_CHARS)) {
        return { status: "unavailable" };
      }
      const segment = auditDetailSegment(id);
      if (segment === null) return { status: "unavailable" };
      const path = "/api/admin-read/audit/" + segment + "/payload/" + field;
      let offset = 0;
      let total: number | null = expectedTotal ?? null;
      let pageSize: number | null = null;
      let body = "";
      for (let n = 0; n < MAX_PAYLOAD_CHUNKS; n++) {
        if (signal?.aborted) return { status: "unavailable" };
        const result = await getJson<unknown>(readFetch, path + "?offset=" + offset, signal);
        // SQL NULL is represented as 404 by the source API, not as an empty JSON string.
        if (result.status === "notFound" && n === 0) {
          return expectedTotal === undefined ? { status: "ok", data: null } : { status: "unavailable" };
        }
        if (result.status !== "ok") return result;
        const decoded = AdminAuditPayloadChunkResponseSchema.safeParse(result.data);
        if (!decoded.success) return { status: "unavailable" };
        const chunk = decoded.data;
        if (chunk.field !== field || chunk.offset !== offset ||
            !Number.isSafeInteger(chunk.total) || chunk.total > MAX_PAYLOAD_CHARS ||
            chunk.total < offset || (total !== null && total !== chunk.total)) {
          return { status: "unavailable" };
        }
        // CURRENT uses 12,000; MIG-0626 uses 10,000. Accept only a known
        // fixed nonfinal window and keep its width for this entire read.
        const actual = Array.from(chunk.chunk).length;
        const remaining = chunk.total - offset;
        if (pageSize === null && chunk.nextOffset !== null) {
          if (actual !== MIG_0626_PAYLOAD_CHUNK_CHARS && actual !== PAYLOAD_CHUNK_CHARS) return { status: "unavailable" };
          pageSize = actual;
        }
        const size = Math.min(pageSize ?? PAYLOAD_CHUNK_CHARS, remaining);
        const end = offset + size;
        const nextOffset = end < chunk.total ? end : null;
        if (actual !== size || chunk.nextOffset !== nextOffset) {
          return { status: "unavailable" };
        }
        total = chunk.total;
        body += chunk.chunk;
        if (nextOffset === null) return { status: "ok", data: body };
        offset = nextOffset;
      }
      return { status: "unavailable" };
    },
  };
}
