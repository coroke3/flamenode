import { actorXPairKey, type PreloadedAuditContext } from "@flamenode/server-core/audit/logger";

/**
 * ZERO_1102 section 4-3: request JSON is parsed only up to 64KB. The limit is
 * enforced on Content-Length and on the bytes actually read (a missing or lying
 * Content-Length cannot bypass it).
 */
export const MAX_ADMIN_JSON_BODY_BYTES = 65536;

/**
 * Audit reads the guards already did (settings: CostGuard's system_settings
 * row; actor snapshot: writeGuard's user row). Skips those D1 reads in
 * mutateWithAudit so a route stays within 3 pre-reads + 1 batch.
 */
export function auditPreloaded(c: {
  get(key: "auditSettings"): PreloadedAuditContext["settings"];
  get(key: "actorSnapshotJsonById"): PreloadedAuditContext["actorSnapshotJsonById"];
}): PreloadedAuditContext {
  const getVar = c.get as (key: string) => unknown;
  const user = getVar.call(c, "user") as { id?: unknown; role?: unknown } | null | undefined;
  const actorSnapshotJsonById = c.get("actorSnapshotJsonById");
  const approvedActorXUserId = getVar.call(c, "approvedActorXUserId");
  const approvedActorXPairs =
    typeof user?.id === "string" &&
    user.id.length > 0 &&
    typeof approvedActorXUserId === "string" &&
    approvedActorXUserId.trim().length > 0
      ? new Set([actorXPairKey(user.id, approvedActorXUserId)])
      : undefined;
  // Fail-closed: only surface preloaded actor identity when writeGuardMiddleware
  // already verified this exact user id in the current request (setting
  // actorSnapshotJsonById[user.id]) and the session holds a canonical role.
  const actor =
    typeof user?.id === "string" &&
    user.id.length > 0 &&
    (user.role === "admin" || user.role === "moderator" || user.role === "user") &&
    actorSnapshotJsonById !== undefined &&
    actorSnapshotJsonById !== null &&
    typeof actorSnapshotJsonById === "object" &&
    Object.prototype.hasOwnProperty.call(actorSnapshotJsonById, user.id)
      ? { id: user.id, role: user.role }
      : undefined;
  return {
    settings: c.get("auditSettings"),
    actorSnapshotJsonById,
    ...(approvedActorXPairs ? { approvedActorXPairs } : {}),
    ...(actor ? { actor } : {}),
  };
}

export const BODY_TOO_LARGE_MESSAGE = "リクエストが大きすぎます。";

export type AdminJsonBody =
  | { kind: "ok"; value: Record<string, unknown> }
  | { kind: "invalid" }
  | { kind: "too_large" };

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteChunkTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)?.get;
const byteChunkLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")?.get;

function isUint8Chunk(value: unknown): value is Uint8Array {
  if (!value || typeof value !== "object") return false;
  try {
    return byteChunkTag?.call(value) === "Uint8Array" && typeof byteChunkLength?.call(value) === "number";
  } catch {
    return false;
  }
}

export async function readAdminJsonBody(request: Request): Promise<AdminJsonBody> {
  try {
    const declared = request.headers.get("content-length");
    if (declared !== null) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > MAX_ADMIN_JSON_BODY_BYTES) {
        void request.body?.cancel().catch(() => undefined);
        return { kind: "too_large" };
      }
    }
    if (!request.body) return { kind: "invalid" };

    const reader = request.body.getReader();
    let complete = false;
    let total = 0;
    let buffer = new Uint8Array(Math.min(1024, MAX_ADMIN_JSON_BODY_BYTES));
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          complete = true;
          break;
        }
        if (!isUint8Chunk(value)) return { kind: "invalid" };
        const chunkLen = value.byteLength;
        if (total + chunkLen > MAX_ADMIN_JSON_BODY_BYTES) {
          return { kind: "too_large" };
        }
        if (total + chunkLen > buffer.byteLength) {
          const nextSize = Math.min(MAX_ADMIN_JSON_BODY_BYTES, Math.max(buffer.byteLength * 2, total + chunkLen));
          const next = new Uint8Array(nextSize);
          next.set(buffer.subarray(0, total));
          buffer = next;
        }
        buffer.set(value, total);
        total += chunkLen;
      }
    } finally {
      if (!complete) {
        void reader.cancel().catch(() => undefined);
      }
      try {
        reader.releaseLock();
      } catch {
        // Ignore lock release failures on aborted/errored streams.
      }
    }

    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, total)));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { kind: "ok", value: parsed as Record<string, unknown> }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}
