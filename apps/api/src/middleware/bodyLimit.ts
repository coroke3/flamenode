/**
 * MIG-0636 G21: byte limits for the Personal X write API.
 * The clone is consumed in bounded chunks; Hono handlers can still read the
 * original request body after this preflight has accepted it.
 */
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env.ts";

export const DEFAULT_XID_WRITE_LIMIT_BYTES = 64 * 1024;
export const XID_ICON_UPLOAD_LIMIT_BYTES = 8 * 1024 * 1024;

export const XID_ACTION_BODY_LIMITS = {
  "SA-098": DEFAULT_XID_WRITE_LIMIT_BYTES,
  "SA-099": DEFAULT_XID_WRITE_LIMIT_BYTES,
  "SA-100": DEFAULT_XID_WRITE_LIMIT_BYTES,
  "SA-101": DEFAULT_XID_WRITE_LIMIT_BYTES,
  "SA-102": DEFAULT_XID_WRITE_LIMIT_BYTES,
  "SA-103": DEFAULT_XID_WRITE_LIMIT_BYTES,
  "SA-104": DEFAULT_XID_WRITE_LIMIT_BYTES,
  "SA-105": XID_ICON_UPLOAD_LIMIT_BYTES,
} as const;

export type XIdWriteAction = keyof typeof XID_ACTION_BODY_LIMITS;

/** D-15-3: CURRENT SA-086 / 088 / 089 Server Actions accept up to 8 MiB. */
export const VIDEO_SUBMISSION_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
export const VIDEO_ACTION_BODY_LIMITS = {
  "SA-086": VIDEO_SUBMISSION_BODY_LIMIT_BYTES,
  "SA-088": VIDEO_SUBMISSION_BODY_LIMIT_BYTES,
  "SA-089": VIDEO_SUBMISSION_BODY_LIMIT_BYTES,
} as const;
export type VideoWriteAction = keyof typeof VIDEO_ACTION_BODY_LIMITS;

/** MIG-0651 D-15-3: SA-086 is wired in the Hono router; SA-088/089 remain staged. */
export function limitVideoActionBody(action: VideoWriteAction): MiddlewareHandler<AppEnv> {
  return limitRequestBodyBytes(VIDEO_ACTION_BODY_LIMITS[action]);
}

/** Existing MIG-0636 behavior is preserved through the same bounded reader. */
export function limitXIdActionBody(action: XIdWriteAction): MiddlewareHandler<AppEnv> {
  return limitRequestBodyBytes(XID_ACTION_BODY_LIMITS[action]);
}

const MAX_EMPTY_BODY_LIMIT_CHUNKS = 1024;
const MAX_BODY_LIMIT_CHUNKS = 8192;

function cancelStreamSafely(
  target:
    | ReadableStream<Uint8Array>
    | ReadableStreamDefaultReader<Uint8Array>
    | null
    | undefined,
): void {
  if (!target) return;
  try {
    void target.cancel().catch(() => undefined);
  } catch {
    // Stream may already be locked, closed, or errored.
  }
}

function limitRequestBodyBytes(maxBytes: number): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const deny = (reason: "body_too_large" | "invalid_body_length" | "body_unreadable", status: 400 | 413) => {
      c.header("Cache-Control", "private, no-store");
      return c.json({ ok: false, reason }, status);
    };

    // Content-Length is advisory: a missing or forged value never skips the
    // actual stream check. Reject malformed values rather than silently trusting them.
    const declaredLength = c.req.header("content-length");
    if (declaredLength !== undefined) {
      if (!/^(0|[1-9][0-9]*)$/.test(declaredLength)) {
        cancelStreamSafely(c.req.raw.body);
        return deny("invalid_body_length", 400);
      }
      if (Number(declaredLength) > maxBytes) {
        cancelStreamSafely(c.req.raw.body);
        return deny("body_too_large", 413);
      }
    }

    let readBytes = 0;
    let emptyChunks = 0;
    let totalChunks = 0;
    // A previous middleware may have consumed the request body. Request.clone()
    // then throws synchronously; fail closed with the normal sanitized response.
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      reader = c.req.raw.clone().body?.getReader();
    } catch {
      return deny("body_unreadable", 400);
    }
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!(value instanceof Uint8Array)) {
            cancelStreamSafely(reader);
            cancelStreamSafely(c.req.raw.body);
            return deny("body_unreadable", 400);
          }
          totalChunks += 1;
          if (totalChunks > MAX_BODY_LIMIT_CHUNKS) {
            cancelStreamSafely(reader);
            cancelStreamSafely(c.req.raw.body);
            return deny("body_unreadable", 400);
          }
          if (value.byteLength === 0) {
            emptyChunks += 1;
            if (emptyChunks > MAX_EMPTY_BODY_LIMIT_CHUNKS) {
              cancelStreamSafely(reader);
              cancelStreamSafely(c.req.raw.body);
              return deny("body_unreadable", 400);
            }
            continue;
          }
          readBytes += value.byteLength;
          if (readBytes > maxBytes) {
            // Do not await cancellation of tee branches; cancel both so the
            // underlying source is released rather than kept open.
            cancelStreamSafely(reader);
            cancelStreamSafely(c.req.raw.body);
            return deny("body_too_large", 413);
          }
        }
      } catch {
        cancelStreamSafely(reader);
        cancelStreamSafely(c.req.raw.body);
        return deny("body_unreadable", 400);
      } finally {
        reader.releaseLock();
      }
    } else if (declaredLength !== undefined && declaredLength !== "0") {
      return deny("invalid_body_length", 400);
    }

    await next();
  };
}
