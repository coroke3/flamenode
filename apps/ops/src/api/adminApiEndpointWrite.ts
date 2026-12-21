/** MIG-0727 U04: unmounted Ops API-endpoint activation adapter.
 * Existing MIG-0602 SA-007/008 Hono routes own admin writes and auditing.
 */
import {
  ApiEndpointCreateBodySchema, ApiEndpointSetActiveBodySchema,
  ApiEndpointResultSchema,
} from "@flamenode/contracts";
import { validateApiEndpointEventId } from "@flamenode/domain/apiEndpoints";
import type { OpsFetch } from "./read.js";
import { send } from "./write.js";

const defaultFetch: OpsFetch = (path, init) => fetch(path, init);
const BASE = "/api/admin/api-endpoints";
type ApiEndpointResult = { ok: boolean; id?: string; message?: string };
type AuthorizationFailure = "anonymous" | "forbidden" | "unknown";
type AuthorizationFailureHandler = (reason: AuthorizationFailure) => void;
const KNOWN_OPERATIONAL_403_REASONS = new Set([
  "invalid_origin", "maintenance_mode", "cost_guard_blocked",
  "tos_required", "tos_reaccept_required", "active_x_required",
  "active_x_rejected", "active_x_not_approved",
]);
const invalid = (): ApiEndpointResult => ({ ok: false, message: "event_idが不正です。" });
const unavailable = (): ApiEndpointResult => ({ ok: false, message: "公開API設定を更新できませんでした。" });

async function write(
  fetchFn: OpsFetch,
  method: "POST" | "PATCH",
  path: string,
  body: object,
  onAuthorizationFailure?: AuthorizationFailureHandler,
): Promise<ApiEndpointResult> {
  const guardedFetch: OpsFetch = async (url, init) => {
    const response = await fetchFn(url, init);
    if (response.status !== 403 || !onAuthorizationFailure) return response;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>(resolve => {
      timeout = setTimeout(() => resolve(null), 250);
    });
    const payload: unknown = await Promise.race([
      Promise.resolve().then(() => response.json()).catch(() => null),
      deadline,
    ]);
    if (timeout !== undefined) clearTimeout(timeout);
    const parsed = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown> : null;
    const reason = parsed?.ok === false ? parsed.reason : null;
    if (reason === "unauthenticated") onAuthorizationFailure("anonymous");
    else if (reason === "forbidden" || reason === "banned") onAuthorizationFailure("forbidden");
    else if (typeof reason !== "string" || !KNOWN_OPERATIONAL_403_REASONS.has(reason)) {
      onAuthorizationFailure("unknown");
      return new Response(JSON.stringify({ ok: false, message: "管理権限を確認できません。再読み込みしてください。" }), {
        status: 403, headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(parsed), {
      status: 403, headers: { "content-type": "application/json" },
    });
  };
  const result = await send<ApiEndpointResult>(guardedFetch, method, path, body);
  if (result.status === "anonymous") {
    onAuthorizationFailure?.("anonymous");
    return { ok: false, message: "ログインしてください。" };
  }
  if (result.status !== "ok") return unavailable();
  const parsed = ApiEndpointResultSchema.safeParse(result.data);
  return parsed.success ? parsed.data : unavailable();
}

export function createAdminApiEndpointWriteApi(
  fetchFn: OpsFetch = defaultFetch,
  onAuthorizationFailure?: AuthorizationFailureHandler,
) {
  return {
    enable(rawEventId: string): Promise<ApiEndpointResult> {
      const id = validateApiEndpointEventId(rawEventId);
      if (!id.ok) return Promise.resolve(invalid());
      const body = ApiEndpointCreateBodySchema.parse({ event_id: id.eventId });
      return write(fetchFn, "POST", BASE, body, onAuthorizationFailure);
    },
    setActive(rawEventId: string, enabled: 0 | 1): Promise<ApiEndpointResult> {
      const id = validateApiEndpointEventId(rawEventId);
      if (!id.ok) return Promise.resolve(invalid());
      const shape = ApiEndpointSetActiveBodySchema.safeParse({ public_api_enabled: enabled });
      if (!shape.success || (enabled !== 0 && enabled !== 1)) {
        return Promise.resolve({ ok: false, message: "public_api_enabledが不正です。" });
      }
      return write(fetchFn, "PATCH", BASE + "/" + encodeURIComponent(id.eventId), shape.data, onAuthorizationFailure);
    },
  };
}
