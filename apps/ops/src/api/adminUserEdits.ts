/** MIG-0731 U02b: JSON-only Ops adapter to existing atomic admin user writes. */
import { AdminOpsResultSchema, type AdminOpsResult } from "@flamenode/contracts";
import { normalizeXId } from "@flamenode/domain/xid";
import { send, type OpsWriteResult } from "./write.js";
import type { OpsFetch } from "./read.js";

export type UserAdminRole = "user" | "moderator" | "admin";
export type AdminGuardedWriteResult<T extends { ok: boolean }> =
  OpsWriteResult<T> | { status: "forbidden" } | { status: "unverified" };
// A known atomic conflict is not an ambiguous commit, but the displayed
// user snapshot is no longer a reliable basis for the next mutation.
export type UserEditResult = AdminGuardedWriteResult<AdminOpsResult> |
  { status: "conflict"; message: string };

/**
 * Keep generic Ops send() untouched (MIG-0707 ownership). A privileged 403
 * must invalidate the mounted admin view even when its body says {ok:false}
 * or is not JSON. Other 4xx application errors retain their message.
 */
// Bound receipt decoding, not the server mutation or time to final headers.
// Expiry is unverified: preserve the existing reload/readback fence, never replay.
const ADMIN_WRITE_RECEIPT_DEADLINE_MS = 5_000;
/** Best-effort cancellation for responses whose body is intentionally not read.
 * A denied/partial receipt must not leave an unread stream holding a connection.
 */
function cancelUnreadAdminResponseBody(response: Response): void {
  try {
    const cancellation = response.body?.cancel();
    if (cancellation) void cancellation.catch(() => undefined);
  } catch {
    // A locked or already-retired body is still not an authorization receipt.
  }
}

export async function sendAdminGuardedWrite<T extends { ok: boolean }>(
  fetchFn: OpsFetch,
  method: "POST" | "PUT",
  path: string,
  body: object,
  observeStatus?: (status: number) => void,
): Promise<AdminGuardedWriteResult<T>> {
  let forbidden = false;
  let unverified = false;
  let timedOut = false;
  let responseStatus: number | null = null;
  let headerTimer: ReturnType<typeof setTimeout> | undefined;
  let receiptTimer: ReturnType<typeof setTimeout> | undefined;
  let receiptController: AbortController | undefined;
  let expireReceipt: (() => void) | undefined;
  const deadline = new Promise<OpsWriteResult<T>>(resolve => {
    expireReceipt = () => resolve({ status: "unavailable" });
  });
  const result = await Promise.race([send<T>(async (url, init) => {
    // These privileged requests must not follow 307/308 and replay a write
    // body at another destination. A followed denial/success is not proof
    // of this operation's result; never decode its body or retry the write.
    const controller = new AbortController();
    receiptController = controller;
    headerTimer = setTimeout(() => {
      timedOut = true;
      unverified = true;
      controller.abort();
      expireReceipt?.();
    }, ADMIN_WRITE_RECEIPT_DEADLINE_MS);
    let response: Response;
    try {
      response = await fetchFn(url, { ...init, redirect: "error", signal: controller.signal });
    } finally {
      if (headerTimer !== undefined) {
        clearTimeout(headerTimer);
        headerTimer = undefined;
      }
    }
    if (timedOut || controller.signal.aborted) {
      cancelUnreadAdminResponseBody(response);
      unverified = true;
      throw new Error("late_admin_write_headers");
    }
    const status = response.status;
    responseStatus = status;
    observeStatus?.(status);
    if (response.redirected || response.type === "opaqueredirect" || response.type === "opaque" ||
        response.type === "error" || status === 0 || (status >= 300 && status < 400)) {
      cancelUnreadAdminResponseBody(response);
      unverified = true;
      throw new Error("unexpected_admin_write_receipt");
    }
    if (status === 403) {
      cancelUnreadAdminResponseBody(response);
      forbidden = true;
      // The status alone revokes access; do not await or interpret the denied body.
      return new Response(null, { status: 403 });
    }
    if (status === 401) {
      cancelUnreadAdminResponseBody(response);
      // Preserve send()'s canonical anonymous mapping without leaving the
      // original, unread denial stream attached to the request.
      return new Response(null, { status: 401 });
    }
    // Hono returns 200 on success and 400/404/409/413 for known application
    // rejections. Any other status (including 202 and 5xx) is not a commit receipt.
    if (status !== 401 && status !== 200 && ![400, 404, 409, 413].includes(status)) {
      cancelUnreadAdminResponseBody(response);
      unverified = true;
      return new Response(null, { status: 503 });
    }
    // Direct 401/403 remain authoritative even without a readable body.
    // All other admitted statuses must have coherent native Response.ok and
    // no partial-content marker before shared send can inspect their JSON.
    // Otherwise an injected/proxy 4xx with ok=true could promote a
    // success-shaped body to a confirmed save.
    if (status !== 401 && (response.ok !== (status === 200) ||
        response.headers?.get("content-range") != null ||
        response.headers?.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")) {
      cancelUnreadAdminResponseBody(response);
      unverified = true;
      throw new Error("incomplete_admin_write_receipt");
    }
    // send() maps authoritative 401 without decoding. For all admitted JSON
    // responses, stop waiting if their body never settles. Keep the original
    // transport intact; the already-dispatched write may have committed.
    if (status !== 401) receiptTimer = setTimeout(() => {
      // Headers have arrived. Abort only the stalled response body; the write may
      // already have committed, so this remains unverified and is never replayed.
      receiptController?.abort();
      expireReceipt?.();
    }, ADMIN_WRITE_RECEIPT_DEADLINE_MS);
    return response;
  }, method, path, body), deadline]).finally(() => {
    if (headerTimer !== undefined) clearTimeout(headerTimer);
    if (receiptTimer !== undefined) clearTimeout(receiptTimer);
  });
  if (forbidden) return { status: "forbidden" };
  if (unverified || result.status === "unavailable" ||
      (result.status === "ok" && responseStatus === 200 && !result.data.ok)) {
    return { status: "unverified" };
  }
  return result;
}

/** Encode an exact persisted ID, never a browser-normalized dot segment.
 * User commands trim IDs and the staged moderation parser requires exact
 * trimmed IDs. Preserve internal spaces, but never address a different row.
 * An invalid UTF-16 value or unsafe control must not reject the save promise.
 */
export function encodeAdminWriteId(id: string): string | null {
  if (typeof id !== "string" || !id || id !== id.trim() || id === "." || id === ".." ||
      /[\u0000-\u001f\u007f]/.test(id)) return null;
  try { return encodeURIComponent(id); }
  catch { return null; }
}

/** SA-081 normalizes the path to a lowercase X ID without leading @.
 * A persisted legacy ID that changes under that normalization is not the
 * address of the selected row. Keep it readable, not mutable.
 */
export function encodeAdminXIconId(id: string): string | null {
  const encoded = encodeAdminWriteId(id);
  return encoded !== null && normalizeXId(id) === id ? encoded : null;
}

export function createAdminUserEditMutations(fetchFn: OpsFetch = (path, init) => fetch(path, init)) {
  const write = async (path: string | null, body: object): Promise<UserEditResult> => {
    if (path === null) return { status: "unavailable" };
    let conflict = false;
    const result = await sendAdminGuardedWrite<AdminOpsResult>(
      fetchFn, "POST", path, body, status => { conflict = status === 409; },
    );
    if (result.status !== "ok") return result;
    const parsed = AdminOpsResultSchema.safeParse(result.data);
    if (parsed.success) {
      if (conflict && !parsed.data.ok) return { status: "conflict",
        message: parsed.data.message ?? "更新が競合しました。最新状態を再取得してください。" };
      return { status: "ok", data: parsed.data };
    }
    // An unreadable conflict cannot certify either a fresh baseline or a
    // schema-valid rejection; retain the existing uncertain-write fence.
    if (conflict) return { status: "unverified" };
    // A 200 {ok:true} with a contract-invalid receipt may follow a committed write.
    return result.data.ok ? { status: "unverified" } : { status: "unavailable" };
  };
  const targetPath = (prefix: string, id: string, action: string): string | null => {
    const encoded = encodeAdminWriteId(id);
    return encoded === null ? null : prefix + encoded + "/" + action;
  };
  const userPath = (id: string, action: string) => targetPath("/api/admin/users/", id, action);
  return {
    setRole: (id: string, role: UserAdminRole) =>
      id ? write(userPath(id, "role"), { role }) : Promise.resolve({ status: "unavailable" } as const),
    setBanned: (id: string, is_banned: 0 | 1, reason?: string) =>
      !id || (is_banned === 1 && !reason?.trim())
        ? Promise.resolve({ status: "unavailable" } as const)
        : write(userPath(id, "banned"), is_banned === 1 ? { is_banned, reason } : { is_banned }),
    setNotifications: (id: string, is_notification_enabled: 0 | 1) =>
      id ? write(userPath(id, "notifications"), { is_notification_enabled })
        : Promise.resolve({ status: "unavailable" } as const),
    setCanCreateEvents: (id: string, can_create_events: 0 | 1) =>
      id ? write(userPath(id, "can-create-events"), { can_create_events })
        : Promise.resolve({ status: "unavailable" } as const),
    refreshXIcon: (xId: string) => {
      const encoded = encodeAdminXIconId(xId);
      return write(encoded === null ? null : "/api/admin/x-users/" + encoded + "/icon-refresh", {});
    },
  };
}
