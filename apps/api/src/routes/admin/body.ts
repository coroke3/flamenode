import { actorXPairKey, type PreloadedAuditContext } from "@flamenode/server-core/audit/logger";

/**
 * ZERO_1102 section 4-3: request JSON is parsed only up to 64KB. The limit is
 * enforced on Content-Length and on the bytes actually read (a missing or lying
 * Content-Length cannot bypass it).
 */
export const MAX_ADMIN_JSON_BODY_BYTES = 65536;
export const MAX_EMPTY_ADMIN_JSON_BODY_CHUNKS = 1024;
const ADMIN_JSON_BODY_DECODER = new TextDecoder("utf-8", { fatal: true });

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
  const user = getVar.call(c, "user") as { id?: unknown } | null | undefined;
  const approvedActorXUserId = getVar.call(c, "approvedActorXUserId");
  const approvedActorXPairs =
    typeof user?.id === "string" &&
    user.id.length > 0 &&
    typeof approvedActorXUserId === "string" &&
    approvedActorXUserId.trim().length > 0
      ? new Set([actorXPairKey(user.id, approvedActorXUserId)])
      : undefined;
  return {
    settings: c.get("auditSettings"),
    actorSnapshotJsonById: c.get("actorSnapshotJsonById"),
    ...(approvedActorXPairs ? { approvedActorXPairs } : {}),
  };
}

export const BODY_TOO_LARGE_MESSAGE = "リクエストが大きすぎます。";

export type AdminJsonBody =
  | { kind: "ok"; value: Record<string, unknown> }
  | { kind: "invalid" }
  | { kind: "too_large" };

export async function readAdminJsonBody(request: Request, { allowEmpty = false } = {}): Promise<AdminJsonBody> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > MAX_ADMIN_JSON_BODY_BYTES) {
      if (request.body && !request.bodyUsed) {
        try { void request.body.cancel().catch(() => undefined); } catch { /* best effort */ }
      }
      return { kind: "too_large" };
    }
  }
  if (request.bodyUsed) return { kind: "invalid" };
  if (!request.body) return allowEmpty ? { kind: "ok", value: {} } : { kind: "invalid" };

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = request.body.getReader();
  } catch {
    return { kind: "invalid" };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  let emptyChunks = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      if (!(value instanceof Uint8Array)) {
        return { kind: "invalid" };
      }
      if (value.byteLength === 0) {
        emptyChunks += 1;
        if (emptyChunks > MAX_EMPTY_ADMIN_JSON_BODY_CHUNKS) {
          return { kind: "invalid" };
        }
        continue;
      }
      total += value.byteLength;
      if (total > MAX_ADMIN_JSON_BODY_BYTES) {
        return { kind: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { kind: "invalid" };
  } finally {
    if (!complete) {
      try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }
    }
    reader.releaseLock();
  }
  if (allowEmpty && total === 0) return { kind: "ok", value: {} };
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    const parsed: unknown = JSON.parse(ADMIN_JSON_BODY_DECODER.decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { kind: "ok", value: parsed as Record<string, unknown> }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}
