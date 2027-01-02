/**
 * MIG-0603 U02a-2: unmounted HTTP input boundary for video visibility changes.
 *
 * This parser does no I/O except bounded request-body reads. It is intentionally
 * NOT registered in an active Hono router: permission checks, CAS, audit,
 * visibility fences, notifications and rebuild side effects are not yet ported.
 *
 * Parse order for a future route: origin -> session -> identity / CostGuard ->
 * bounded JSON -> transport normalization -> CURRENT domain validation.
 */
import {
  AdminModerationCreateBodySchema,
  AdminModerationUpdateBodySchema,
  AdminVideoStatusBodySchema,
  ManageVideoStatusBodySchema,
  normalizeAdminVideoStatusBody,
  normalizeManageVideoStatusBody,
} from "@flamenode/contracts";
import {
  validateAdminVideoStatusInput,
  validateManageVideoStatusInput,
} from "@flamenode/domain/video";
import {
  normalizeModerationCaseType,
  normalizeModerationResolutionStatus,
  normalizeModerationText,
  normalizeModerationVideoStatus,
  normalizeModerationXUserId,
  parseModerationDueAt,
} from "@flamenode/domain/admin";
import { BODY_TOO_LARGE_MESSAGE, MAX_ADMIN_JSON_BODY_BYTES, type AdminJsonBody } from "../admin/body.ts";

export type VideoStatusInputResult<T> =
  | { ok: true; input: T }
  | { ok: false; status: 400 | 413; message: string };

const INVALID_INPUT_MESSAGE = "入力が不正です。";

function invalid(status: 400 | 413, message = INVALID_INPUT_MESSAGE) {
  return { ok: false as const, status, message };
}

/**
 * Reuse the shared 64 KiB limit and error contract. Copy nonempty chunks into
 * bounded storage, release the reader on every acquired-lock path, and never
 * wait for a provider cancellation promise to return an already-known 413.
 * Keep this local to MIG-0603; shared reader ownership is unchanged.
 */
// Inspect the native typed-array slots, not adapter-supplied properties.
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteChunkTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const byteChunkLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
const statusUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const MAX_EMPTY_STATUS_BODY_CHUNKS = 1024;

async function readStatusJsonBody(request: Request): Promise<AdminJsonBody> {
  try {
    const declared = request.headers.get("content-length");
    if (declared !== null) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > MAX_ADMIN_JSON_BODY_BYTES) {
        try { void request.body?.cancel().catch(() => undefined); } catch { /* best effort */ }
        return { kind: "too_large" };
      }
    }
    if (!request.body) return { kind: "invalid" };
    const reader = request.body.getReader();
    let bytes = new Uint8Array(0);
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
        if (byteChunkTag.call(value) !== "Uint8Array") return { kind: "invalid" };
        const chunkLength: number = byteChunkLength.call(value);
        if (chunkLength > MAX_ADMIN_JSON_BODY_BYTES - total) {
          return { kind: "too_large" };
        }
        if (chunkLength === 0) {
          if (++emptyChunks > MAX_EMPTY_STATUS_BODY_CHUNKS) return { kind: "invalid" };
          continue;
        }
        const required = total + chunkLength;
        if (required > bytes.byteLength) {
          const grown = new Uint8Array(Math.min(MAX_ADMIN_JSON_BODY_BYTES,
            Math.max(1024, bytes.byteLength * 2, required)));
          grown.set(bytes.subarray(0, total));
          bytes = grown;
        }
        bytes.set(value, total);
        total = required;
      }
    } finally {
      if (!complete) {
        try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }
      }
      reader.releaseLock();
    }
    const parsed = JSON.parse(statusUtf8Decoder.decode(bytes.subarray(0, total)));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { kind: "ok", value: parsed }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

/**
 * Only the JSON shape and CURRENT domain rules are checked here.
 * NEVER use a successful result as evidence of authorization to mutate D1.
 */
export async function parseAdminVideoStatusInput(request: Request) {
  const body = await readStatusJsonBody(request);
  if (body.kind === "too_large") return invalid(413, BODY_TOO_LARGE_MESSAGE);
  if (body.kind !== "ok") return invalid(400);
  const parsed = AdminVideoStatusBodySchema.safeParse(body.value);
  if (!parsed.success) return invalid(400);
  const input = normalizeAdminVideoStatusBody(parsed.data);
  const validation = validateAdminVideoStatusInput(input);
  if (!validation.ok) return invalid(400, validation.message);
  return { ok: true as const, input };
}

export async function parseManageVideoStatusInput(request: Request) {
  const body = await readStatusJsonBody(request);
  if (body.kind === "too_large") return invalid(413, BODY_TOO_LARGE_MESSAGE);
  if (body.kind !== "ok") return invalid(400);
  const parsed = ManageVideoStatusBodySchema.safeParse(body.value);
  if (!parsed.success) return invalid(400);
  const input = normalizeManageVideoStatusBody(parsed.data);
  const validation = validateManageVideoStatusInput(input);
  if (!validation.ok) return invalid(400, validation.message);
  return { ok: true as const, input };
}

/** SA-043: decode only. Authorization, exact video lookup, duplicate-open
 * case detection and the audited visibility transition remain host-owned.
 */
export async function parseAdminModerationCreateInput(request: Request) {
  const body = await readStatusJsonBody(request);
  if (body.kind === "too_large") return invalid(413, BODY_TOO_LARGE_MESSAGE);
  if (body.kind !== "ok") return invalid(400);
  const parsed = AdminModerationCreateBodySchema.safeParse(body.value);
  if (!parsed.success) return invalid(400);
  const raw = parsed.data;
  const videoId = String(raw.video_id ?? "").trim();
  const caseType = normalizeModerationCaseType(String(raw.case_type ?? ""));
  if (!videoId) return invalid(400, "video_id が必要です。");
  if (!caseType) return invalid(400, "不正な case_type です。");
  return { ok: true as const, input: {
    videoId,
    caseType,
    publicReason: normalizeModerationText(String(raw.public_reason ?? ""), 1000),
    privateNote: normalizeModerationText(String(raw.private_note ?? ""), 2000),
    dueAt: parseModerationDueAt(String(raw.due_at ?? "")),
    relatedXUserId: normalizeModerationXUserId(String(raw.related_x_user_id ?? "")),
    nextVideoStatus: normalizeModerationVideoStatus(String(raw.video_status ?? "")),
  } };
}

/** SA-044: caseId is the decoded route parameter, never selected by a
 * request body. The optional legacy id is admitted only when it agrees.
 * This does not authorize the case or determine whether it remains open.
 */
export async function parseAdminModerationUpdateInput(request: Request, caseId: string) {
  const body = await readStatusJsonBody(request);
  if (body.kind === "too_large") return invalid(413, BODY_TOO_LARGE_MESSAGE);
  if (body.kind !== "ok") return invalid(400);
  const parsed = AdminModerationUpdateBodySchema.safeParse(body.value);
  if (!parsed.success) return invalid(400);
  const raw = parsed.data;
  if (!caseId || !caseId.trim()) return invalid(400, "id が必要です。");
  if (caseId !== caseId.trim() || (Object.hasOwn(raw, "id") && String(raw.id ?? "").trim() !== caseId)) {
    return invalid(400);
  }
  const status = normalizeModerationResolutionStatus(String(raw.status ?? ""));
  if (!status) return invalid(400, "不正な status です。");
  return { ok: true as const, input: {
    caseId,
    status,
    privateNote: normalizeModerationText(String(raw.private_note ?? ""), 2000),
    nextVideoStatus: normalizeModerationVideoStatus(String(raw.video_status ?? "")),
  } };
}
