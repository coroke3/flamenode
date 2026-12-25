/**
 * MIG-0638 U01b: framework-neutral bounded JSON reader for spreadsheet writes/import.
 * CURRENT source port: src/lib/admin/spreadsheet/routeHandler.ts (excluding Next.js guard/response code).
 * Intentional scoped deviation: initiate incomplete-body cancellation without waiting for cleanup.
 * Must be called only after Hono admin/write guards; no routes are mounted by this module.
 */
export const SPREADSHEET_JSON_BODY_MAX_BYTES = 8 * 1024 * 1024;

function invalidJson(): Error {
  return new Error("invalid_json");
}

function assertSpreadsheetJsonContentType(req: Request): void {
  const parts = (req.headers.get("content-type") ?? "")
    .split(";")
    .map((part) => part.trim());
  if (parts.shift()?.toLowerCase() !== "application/json") {
    throw invalidJson();
  }
  if (parts.length === 0) return;
  if (parts.length !== 1) throw invalidJson();

  const charset = /^charset\s*=\s*(?:"utf-8"|utf-8)$/i.exec(parts[0]);
  if (!charset) throw invalidJson();
}

function assertSpreadsheetContentLength(req: Request, maxBytes: number): void {
  const raw = req.headers.get("content-length");
  if (raw === null) return;
  const normalized = raw.trim();
  if (!/^\d+$/.test(normalized)) throw invalidJson();
  // Compare the decimal spelling after stripping leading zeroes. The header
  // can be far longer than the seven-digit bound; no arbitrary-precision
  // integer allocation is needed to reject it.
  const significant = normalized.replace(/^0+/, "");
  const max = String(maxBytes);
  if (significant.length > max.length ||
      (significant.length === max.length && significant > max)) {
    throw new Error("payload_too_large");
  }
}

/** JSON bodyをUTF-8 byte上限付きstreamで読み込む。 */
export async function readSpreadsheetJsonBody<T>(
  req: Request,
  maxBytes = SPREADSHEET_JSON_BODY_MAX_BYTES,
): Promise<T> {
  assertSpreadsheetJsonContentType(req);
  assertSpreadsheetContentLength(req, maxBytes);
  if (!req.body) throw invalidJson();

  const reader = req.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let byteLength = 0;
  let text = "";
  let reachedEof = false;
  let bodyRejected = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      byteLength += value.byteLength;
      if (byteLength > maxBytes) {
        throw new Error("payload_too_large");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (!text.trim()) throw invalidJson();
    return JSON.parse(text) as T;
  } catch (error) {
    bodyRejected = true;
    // An incomplete body must be disposed of, but a stalled cancellation
    // must not delay the original rejection or reader lock release.
    // Completed bodies (including malformed JSON) need no cancellation.
    if (!reachedEof) {
      try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }
    }
    if (error instanceof Error && error.message === "payload_too_large") {
      throw error;
    }
    throw invalidJson();
  } finally {
    // Cleanup must not replace an established body rejection. A completed
    // successful read whose cleanup fails is still rejected as invalid JSON.
    try { reader.releaseLock(); } catch { if (!bodyRejected) throw invalidJson(); }
  }
}
