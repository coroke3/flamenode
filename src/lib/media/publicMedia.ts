import type { FlameNodeEnv } from "@/lib/cloudflare";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { cancelR2BodyBestEffort } from "../r2Body.ts";
import { safeErrorSummary } from "../../../workers/shared/safeLog.ts";

function safePublicErrorSummary(error: unknown): string {
  return safeErrorSummary(error)
    .replace(/https?:\/\/\S+/gi, "[REDACTED_URL]")
    .replace(
      /\b(?:select|insert|update|delete|pragma|from|where)\b[\s\S]*/gi,
      "[REDACTED_SQL]",
    );
}

export const MAX_PUBLIC_MEDIA_BYTES = 5 * 1024 * 1024;
// Local cache-read work bound, not a measured Workers CPU limit.
export const MAX_CACHED_MEDIA_CHUNKS = 65_536;
/**
 * URL may stop being public when its owner/event/video is unpublished.
 * Browsers and shared CDNs must revalidate at the origin on every request.
 */
export const PUBLIC_MEDIA_CACHE_CONTROL = "no-store";
/** Cache API stores bytes only; every origin hit still performs a fresh D1 ACL check. */
const PUBLIC_MEDIA_INTERNAL_CACHE_CONTROL = "public, max-age=0, s-maxage=604800";

const PUBLIC_MEDIA_NAMESPACES = [
  "video-icons",
  "xicons",
  "x-icons",
  "event-icons",
  "event-banners",
] as const;

export type PublicMediaNamespace = (typeof PUBLIC_MEDIA_NAMESPACES)[number];

const ALLOWED_PUBLIC_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

const MEDIA_UNAVAILABLE_HEADERS = {
  "cache-control": "no-store",
  "retry-after": "30",
};

/** Denial or missing R2 bytes can be temporary: a republished URL must not
 * remain a cached 404 at browsers or shared CDN edges. */
function mediaNotFoundResponse(): Response {
  return new Response("Not found", {
    status: 404,
    headers: {
      "cache-control": PUBLIC_MEDIA_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
    },
  });
}

function mediaUnavailableResponse(message: string): Response {
  return new Response(message, {
    status: 503,
    headers: MEDIA_UNAVAILABLE_HEADERS,
  });
}

export function getPublicMediaNamespace(key: string): PublicMediaNamespace | null {
  const separator = key.indexOf("/");
  if (separator <= 0 || separator === key.length - 1) return null;
  const namespace = key.slice(0, separator);
  return (PUBLIC_MEDIA_NAMESPACES as readonly string[]).includes(namespace)
    ? (namespace as PublicMediaNamespace)
    : null;
}

export function isValidPublicMediaKey(rawKey: string): boolean {
  return Boolean(
    rawKey &&
      !rawKey.includes("..") &&
      !rawKey.includes("\\") &&
      !/[\x00-\x1F\x7F]/.test(rawKey) &&
      getPublicMediaNamespace(rawKey),
  );
}

export function normalizePublicMediaContentType(
  contentType: string | null | undefined,
): string | null {
  // R2 metadata is a raw string, not necessarily a normalized HTTP field.
  // Reject control characters rather than relabeling them as a safe image.
  if (typeof contentType !== "string" || /[\x00-\x08\x0a-\x1f\x7f]/.test(contentType)) return null;
  // Parameters remain ignored as before; only HTTP SP/HTAB are OWS.
  const normalized = contentType.split(";", 1)[0]?.replace(/^[ \t]+|[ \t]+$/g, "").toLowerCase() ?? "";
  return ALLOWED_PUBLIC_MEDIA_TYPES.has(normalized) ? normalized : null;
}

export function isPublicMediaObjectSafe(input: {
  size: number;
  contentType: string | null | undefined;
}): boolean {
  return (
    Number.isSafeInteger(input.size) &&
    input.size > 0 &&
    input.size <= MAX_PUBLIC_MEDIA_BYTES &&
    normalizePublicMediaContentType(input.contentType) !== null
  );
}

/**
 * 1リクエスト1queryで、R2 keyがD1上の公開entityに正確に紐付くことを確認する。
 * static_artifactsは明示的なpublic_media行だけを許可し、削除済み行は許可しない。
 */
export const PUBLIC_MEDIA_ACCESS_SQL = `
SELECT 1 AS allowed
WHERE EXISTS (
  SELECT 1 FROM static_artifacts sa
  WHERE sa.object_key = ?1
    AND sa.target_type = 'public_media'
    AND sa.deleted_at IS NULL
)
OR (
  ?2 IN ('video-icons', 'xicons', 'x-icons')
  AND (
    EXISTS (
      SELECT 1 FROM x_users xu
      WHERE xu.icon_url = ?3 AND xu.approval_status = 'approved'
      LIMIT 1
    )
    OR EXISTS (
      SELECT 1 FROM videos v
      WHERE v.creator_icon_url = ?3
        AND v.visibility_status = 'public'
      LIMIT 1
    )
  )
)
OR (
  ?2 IN ('event-icons', 'event-banners')
  AND (
    EXISTS (
      SELECT 1 FROM events e
      WHERE e.icon_url = ?3
        AND e.visibility_status = 'public'
      LIMIT 1
    )
    OR EXISTS (
      SELECT 1 FROM events e
      WHERE e.img_url = ?3
        AND e.visibility_status = 'public'
      LIMIT 1
    )
    OR EXISTS (
      SELECT 1 FROM event_groups eg
      WHERE eg.icon_url = ?3
        AND eg.visibility_status IN ('public', 'archived')
      LIMIT 1
    )
    OR EXISTS (
      SELECT 1 FROM event_groups eg
      WHERE eg.img_url = ?3
        AND eg.visibility_status IN ('public', 'archived')
      LIMIT 1
    )
  )
)
LIMIT 1
`;

function getEdgeCache(): Cache | null {
  try {
    if (typeof caches !== "undefined" && "default" in caches) {
      return (caches as unknown as { default: Cache }).default ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveWaitUntil(): ((promise: Promise<unknown>) => void) | null {
  try {
    const ctx = getCloudflareContext() as {
      ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
    };
    const waitUntil = ctx.ctx?.waitUntil;
    return typeof waitUntil === "function" ? waitUntil.bind(ctx.ctx) : null;
  } catch {
    return null;
  }
}

export function getMediaByteCacheKey(
  request: Request | undefined,
  rawKey: string,
  kind: "public" | "slot",
): Request | null {
  if (!request || !rawKey || rawKey.length > 1024) return null;
  try {
    const url = new URL(request.url);
    // Encode exact UTF-16 units into a URL-normalization-safe alphabet. Never
    // reuse legacy path-based cache entries or change the ACL/R2 raw key.
    let encodedKey = "";
    for (let i = 0; i < rawKey.length; i++) {
      encodedKey += rawKey.charCodeAt(i).toString(16).padStart(4, "0");
    }
    return new Request(`${url.origin}/_flamenode_internal/media-cache-v2/${kind}/${encodedKey}`, { method: "GET" });
  } catch {
    return null;
  }
}

/**
 * Compatibility test hook. There is deliberately no isolate ACL cache:
 * a public -> private transition must be visible to the next origin request.
 */
export function clearPublicMediaAccessCacheForTest(): void {}

/** Called only AFTER the request's fresh D1 visibility check. Cached bytes are not authorization. */
/** Discard only an unused, unlocked Cache API body. Never wait on a tee sibling. */
export function discardUnusedCacheResponseBody(response: Response | null | undefined): void {
  try {
    const body = response?.body;
    if (body && !body.locked && !response.bodyUsed) {
      void body.cancel().catch(() => undefined);
    }
  } catch {
    // Cache body cleanup is best effort, not an authorization or origin error.
  }
}

/** Store an internal byte copy without retaining an unused tee branch on failure. */
export async function putPublicMediaCacheCopy(cache: Cache, key: Request, response: Response): Promise<void> {
  let cacheCopy: Response | undefined;
  try {
    cacheCopy = response.clone();
    cacheCopy.headers.set("cache-control", PUBLIC_MEDIA_INTERNAL_CACHE_CONTROL);
    await cache.put(key, cacheCopy);
  } catch {
    // A failed put may leave its clone unconsumed. Do not cancel the client
    // response, a consumed/locked copy, or await cancellation of a tee sibling.
    discardUnusedCacheResponseBody(cacheCopy);
  }
}

/** Read an untrusted Cache API body with bounded retained byte storage.
 * A cap on bytes alone does not bound the number of transport chunks.
 * Copy each admitted chunk immediately, and never wait for cancellation.
 * Authorization, metadata and response policy remain with the caller.
 */
export async function readCachedMediaBytes(body: ReadableStream<Uint8Array>, lengthHeader: string | null = null) {
  // A missing Content-Length is allowed, but a present one must describe
  // exactly the cached representation. Never reuse truncated bytes or its ETag.
  let limit = MAX_PUBLIC_MEDIA_BYTES;
  if (lengthHeader !== null) {
    if (!/^[0-9]+$/.test(lengthHeader)) return null;
    limit = Number(lengthHeader);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PUBLIC_MEDIA_BYTES) return null;
  }
  const reader = body.getReader();
  // Count actual byte-view slots, not shadowable adapter properties.
  const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
  const tag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
  const length = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
  const offset = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")!.get!;
  const storage = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")!.get!;
  let buffer = new Uint8Array(0);
  let totalBytes = 0;
  let chunks = 0;
  try {
    while (true) {
      const receipt = await reader.read();
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
        throw new TypeError("invalid cache body receipt");
      }
      const { done, value } = receipt;
      if (typeof done !== "boolean" || (done && value !== undefined)) {
        throw new TypeError("invalid cache body receipt");
      }
      if (done) break;
      // Count empty chunks too. Exact-cap bodies still require an EOF receipt.
      if (++chunks > MAX_CACHED_MEDIA_CHUNKS) throw new Error("cache body exceeds chunk budget");
      if (tag.call(value) !== "Uint8Array") throw new TypeError("invalid cache body chunk");
      const size = length.call(value) as number;
      const nextBytes = totalBytes + size;
      if (nextBytes > limit) throw new Error("cache body exceeds admitted length");
      // A plain view preserves offsets and rejects detached backing storage.
      const chunk = new Uint8Array(storage.call(value) as ArrayBufferLike, offset.call(value) as number, size);
      if (size === 0) continue;
      if (nextBytes > buffer.length) {
        const grown = new Uint8Array(Math.min(limit,
          Math.max(4096, buffer.length * 2, nextBytes)));
        grown.set(buffer.subarray(0, totalBytes));
        buffer = grown;
      }
      buffer.set(chunk, totalBytes);
      totalBytes = nextBytes;
    }
    if (lengthHeader !== null && totalBytes !== limit) return null;
    return totalBytes > 0 ? buffer.subarray(0, totalBytes) : null;
  } catch {
    try { void reader.cancel().catch(() => undefined); } catch {}
    return null;
  } finally {
    reader.releaseLock();
  }
}

/** Cache bytes must describe a complete identity-coded representation.
 * We rebuild headers rather than forwarding Content-Range/Content-Encoding;
 * dropping either from a partial or coded representation changes its meaning.
 */
export function isCompleteCachedMediaRepresentation(headers: Headers): boolean {
  return !headers.has("content-range") && isIdentityMediaContentEncoding(headers.get("content-encoding"));
}

/** Both the R2 origin and cache rebuild image headers without Content-Encoding.
 * Only a complete identity-coded representation may use those headers.
 * R2 omits absent metadata (undefined); Headers.get uses null.
 */
export function isIdentityMediaContentEncoding(encoding: unknown): boolean {
  return encoding == null ||
    // HTTP optional whitespace is SP/HTAB, not CR/LF or Unicode whitespace.
    (typeof encoding === "string" && encoding.replace(/^[ \t]+|[ \t]+$/g, "").toLowerCase() === "identity");
}

// RFC entity-tags contain an opaque quoted string, which may itself contain
// commas or asterisks. Cached metadata must contain exactly one valid tag.
export function isValidMediaEtag(value: string | null | undefined): value is string {
  return typeof value === "string" && /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);
}

/** Weak comparison for conditional GET; validate the entire list before 304. */
export function matchesMediaIfNoneMatch(condition: string | null | undefined, etag: string): boolean {
  if (!condition || !isValidMediaEtag(etag)) return false;
  const value = condition.replace(/^[ \t]+|[ \t]+$/g, "");
  if (value === "*") return true;
  const expected = etag.replace(/^W\//, "");
  const token = /(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"/y;
  let offset = 0;
  let matched = false;
  while (offset < value.length) {
    // HTTP list syntax permits empty members and optional SP/HTAB.
    if (value[offset] === " " || value[offset] === "\t" || value[offset] === ",") {
      offset++;
      continue;
    }
    token.lastIndex = offset;
    const tag = token.exec(value);
    if (!tag) return false;
    if (tag[0].replace(/^W\//, "") === expected) matched = true;
    offset = token.lastIndex;
    while (value[offset] === " " || value[offset] === "\t") offset++;
    if (offset === value.length) break;
    if (value[offset] !== ",") return false;
    offset++;
  }
  return matched;
}

async function getCachedPublicMediaResponse(
  request: Request,
  rawKey: string,
  bucket: Pick<FlameNodeEnv["BUCKET"], "head">,
  waitUntil?: ((promise: Promise<unknown>) => void) | null,
): Promise<Response | null> {
  if (!isValidPublicMediaKey(rawKey)) return null;
  const cache = getEdgeCache();
  const cacheKey = getMediaByteCacheKey(request, rawKey, "public");
  if (!cache || !cacheKey) return null;

  let cached: Response | null | undefined;
  try {
    cached = await cache.match(cacheKey);
    if (!cached || cached.status !== 200 || !isCompleteCachedMediaRepresentation(cached.headers)) return null;
    // Cache API holds untrusted response metadata from older releases.
    // Only approved image bytes may be reused; response headers are recreated.
    const contentType = normalizePublicMediaContentType(cached.headers.get("content-type"));
    const cachedEtag = cached.headers.get("etag");
    if (!contentType || !isValidMediaEtag(cachedEtag)) return null;

    if (typeof bucket.head !== "function") return null;
    let head: Awaited<ReturnType<FlameNodeEnv["BUCKET"]["head"]>>;
    try {
      head = await bucket.head(rawKey);
    } catch (error) {
      console.error(
        "[public-media] R2 head failed",
        safePublicErrorSummary(error),
      );
      return mediaUnavailableResponse("Media storage unavailable");
    }

    const headContentType = normalizePublicMediaContentType(head?.httpMetadata?.contentType);
    if (
      !head ||
      !isIdentityMediaContentEncoding(head.httpMetadata?.contentEncoding) ||
      !headContentType ||
      !isPublicMediaObjectSafe({ size: head.size, contentType: headContentType })
    ) {
      try {
        if (typeof cache.delete === "function") {
          const deletePromise = Promise.resolve(cache.delete(cacheKey)).catch(() => undefined);
          if (waitUntil) {
            waitUntil(deletePromise);
          } else {
            await deletePromise;
          }
        }
      } catch {
        // Cache eviction is best effort; still return 404 for missing/unsafe R2 object.
      }
      return mediaNotFoundResponse();
    }

    if (
      !isValidMediaEtag(head.httpEtag) ||
      head.httpEtag !== cachedEtag ||
      headContentType !== contentType
    ) {
      return null;
    }

    // Validate the actual bytes and any declared length before serving or 304.
    if (!cached.body) return null;
    const cachedBytes = await readCachedMediaBytes(cached.body, cached.headers.get("content-length"));
    if (!cachedBytes || cachedBytes.byteLength !== head.size) return null;
    const safeHeaders = new Headers({
      "content-type": contentType,
      "etag": cachedEtag,
      "cache-control": PUBLIC_MEDIA_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
    });
    const ifNoneMatch = request.headers.get("If-None-Match");
    if (matchesMediaIfNoneMatch(ifNoneMatch, cachedEtag)) {
      return new Response(null, { status: 304, headers: safeHeaders });
    }
    return new Response(cachedBytes, { status: 200, headers: safeHeaders });
  } catch {
    // Cache miss / lookup error, continue to D1/R2 on the origin path.
    return null;
  } finally {
    discardUnusedCacheResponseBody(cached);
  }
}

export async function servePublicMedia(
  env: Pick<FlameNodeEnv, "DB" | "BUCKET">,
  rawKey: string,
  request?: Request,
): Promise<Response> {
  if (!isValidPublicMediaKey(rawKey)) return mediaNotFoundResponse();

  const namespace = getPublicMediaNamespace(rawKey)!;

  const ifNoneMatch = request?.headers.get("If-None-Match");
  const cache = getEdgeCache();
  const cacheKey = getMediaByteCacheKey(request, rawKey, "public");

  // Access status is mutable. A cached 200 or 304 may NEVER bypass this read.
  const publicUrl = `/api/media/${rawKey}`;
  let allowed: { allowed: number } | null;
  try {
    allowed = await env.DB.prepare(PUBLIC_MEDIA_ACCESS_SQL)
      .bind(rawKey, namespace, publicUrl)
      .first<{ allowed: number }>();
  } catch (error) {
    console.error(
      "[public-media] D1 access check failed",
      safePublicErrorSummary(error),
    );
    return mediaUnavailableResponse("Media access check unavailable");
  }
  if (allowed?.allowed !== 1) return mediaNotFoundResponse();

  // Reuse immutable image bytes without reusing the cached ACL or public HTTP headers.
  if (request) {
    const cached = await getCachedPublicMediaResponse(
      request,
      rawKey,
      env.BUCKET,
      resolveWaitUntil(),
    );
    if (cached) return cached;
  }

  let obj: Awaited<ReturnType<FlameNodeEnv["BUCKET"]["get"]>> | null;
  try {
    obj = await env.BUCKET.get(rawKey);
  } catch (error) {
    console.error(
      "[public-media] R2 read failed",
      safePublicErrorSummary(error),
    );
    return mediaUnavailableResponse("Media storage unavailable");
  }
  if (!obj) return mediaNotFoundResponse();

  let response: Response;
  try {
    const contentType = normalizePublicMediaContentType(obj.httpMetadata?.contentType);
    // R2 stores HTTP encoding metadata separately from the body. This route
    // does not decode it or forward that header. Reject before returning any
    // bytes, validating an ETag, or creating a public cache copy.
    if (!isIdentityMediaContentEncoding(obj.httpMetadata?.contentEncoding)) {
      void cancelR2BodyBestEffort(obj).catch(() => undefined);
      return mediaNotFoundResponse();
    }
    if (!contentType || !isPublicMediaObjectSafe({ size: obj.size, contentType })) {
      void cancelR2BodyBestEffort(obj).catch(() => undefined);
      return mediaNotFoundResponse();
    }

    const headers = new Headers();
    headers.set("content-type", contentType);
    // Validate the provider value before Headers can trim a malformed tag.
    const etag = obj.httpEtag;
    if (!isValidMediaEtag(etag)) throw new TypeError("Invalid R2 entity-tag");
    headers.set("etag", etag);
    headers.set("cache-control", PUBLIC_MEDIA_CACHE_CONTROL);
    headers.set("x-content-type-options", "nosniff");
    if (matchesMediaIfNoneMatch(ifNoneMatch, etag)) {
      // ACL・MIME・サイズ検証の後にだけ304を返す。非公開化後のcache bypassを防ぐ。
      // 304ではR2 bodyをResponseへ渡さないため、明示的に接続資源を解放する。
      void cancelR2BodyBestEffort(obj).catch(() => undefined);
      return new Response(null, { status: 304, headers });
    }

    response = new Response(obj.body, { headers });
  } catch (error) {
    // Header/response construction failed before ownership was transferred to the response.
    // Do not await cancellation here: a pending cleanup must not delay the original failure.
    void cancelR2BodyBestEffort(obj).catch(() => undefined);
    throw error;
  }
  if (cache && cacheKey) {
    try {
      const waitUntil = resolveWaitUntil();
      const putPromise = putPublicMediaCacheCopy(cache, cacheKey, response);
      if (waitUntil) {
        waitUntil(putPromise);
      } else {
        await putPromise;
      }
    } catch {
      // cache put failed (best effort)
    }
  }
  return response;
}
