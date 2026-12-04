export const ABOUT_STATS_BUNDLE_KEY = "snapshot/about-stats/current.json" as const;
export const ABOUT_STATS_BUNDLE_MAX_BYTES = 64 * 1024;
export const ABOUT_STATS_BUNDLE_SCHEMA_VERSION = 1;

export type AboutStatsBundleStats = {
  publicVideos: number;
  creators: number;
  events: number;
};

export type AboutStatsBundleDescriptor = {
  key: typeof ABOUT_STATS_BUNDLE_KEY;
  visibility: "public";
  schemaVersion: typeof ABOUT_STATS_BUNDLE_SCHEMA_VERSION;
  sourceGeneration: string;
  activationEpoch: number;
  releaseId: string;
  contentId: string;
  payloadSha256: string;
  payloadBytes: number;
  maxBytes: typeof ABOUT_STATS_BUNDLE_MAX_BYTES;
  payloadJson: string;
};

export type ResolvedAboutStatsBundle = {
  stats: AboutStatsBundleStats;
  contentId: string;
  activationEpoch: number;
  releaseId: string;
  cacheKey: string;
};

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const DESCRIPTOR_KEYS = [
  "activationEpoch", "contentId", "key", "maxBytes", "payloadBytes", "payloadJson",
  "payloadSha256", "releaseId", "schemaVersion", "sourceGeneration", "visibility",
] as const;
const SUCCESS_HEADERS = {
  "Cache-Control": "public, max-age=300, stale-while-revalidate=1800",
  "X-Content-Type-Options": "nosniff",
} as const;
const UNAVAILABLE_HEADERS = {
  "Cache-Control": "no-store",
  "Retry-After": "30",
  "X-Content-Type-Options": "nosniff",
} as const;

// Every admitted v1 payload is canonical JSON containing only three nonnegative
// safe integers. Even the maximum counts serialize to this many ASCII bytes,
// independently of key order. Keep the separate 64 KiB descriptor ceiling.
const MAX_CANONICAL_ABOUT_STATS_BYTES = JSON.stringify({
  publicVideos: Number.MAX_SAFE_INTEGER,
  creators: Number.MAX_SAFE_INTEGER,
  events: Number.MAX_SAFE_INTEGER,
}).length;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAboutStats(value: unknown): value is AboutStatsBundleStats {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "creators,events,publicVideos") return false;
  return [value.publicVideos, value.creators, value.events].every(
    (item) => Number.isSafeInteger(item) && typeof item === "number" && item >= 0,
  );
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // Own an ArrayBuffer-backed copy: newer TypeScript DOM types reject
  // Uint8Array<ArrayBufferLike> as BufferSource because it may wrap SharedArrayBuffer.
  const digestInput = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(digestInput).set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", digestInput);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Resolve a build-bundled RH-026 artifact before touching Cache API.
 * The expected activation epoch must come from a separately trusted release
 * control; matching a descriptor to itself is not a cross-deployment fence.
 */
export async function resolveAboutStatsBundlePrototype(
  inputDescriptor: unknown,
  expectedActivationEpoch: unknown,
  origin: string,
): Promise<ResolvedAboutStatsBundle | null> {
  try {
    if (!isRecord(inputDescriptor)) return null;
    const keys = Object.keys(inputDescriptor);
    if (keys.length !== DESCRIPTOR_KEYS.length || !DESCRIPTOR_KEYS.every(key => keys.includes(key))) return null;
    // The generated module is readonly in TypeScript, not at runtime. Capture
    // own data fields once before awaiting the digest so a concurrent mutation
    // cannot pair verified bytes with a different payload or release identity.
    const descriptor: Record<string, unknown> = Object.create(null);
    for (const key of DESCRIPTOR_KEYS) {
      const field = Object.getOwnPropertyDescriptor(inputDescriptor, key);
      if (!field || !field.enumerable || !("value" in field)) return null;
      descriptor[key] = field.value;
    }
    if (!Number.isSafeInteger(expectedActivationEpoch) || typeof expectedActivationEpoch !== "number"
      || expectedActivationEpoch <= 0) return null;
    if (descriptor.key !== ABOUT_STATS_BUNDLE_KEY
      || descriptor.visibility !== "public"
      || descriptor.schemaVersion !== ABOUT_STATS_BUNDLE_SCHEMA_VERSION
      || descriptor.maxBytes !== ABOUT_STATS_BUNDLE_MAX_BYTES
      || typeof descriptor.sourceGeneration !== "string"
      || descriptor.sourceGeneration.length > 128
      || descriptor.sourceGeneration.trim().length === 0
      || descriptor.activationEpoch !== expectedActivationEpoch
      || !Number.isSafeInteger(descriptor.activationEpoch)
      || typeof descriptor.releaseId !== "string"
      || typeof descriptor.contentId !== "string"
      || !SHA256_PATTERN.test(descriptor.contentId)
      || typeof descriptor.payloadSha256 !== "string"
      || !SHA256_PATTERN.test(descriptor.payloadSha256)
      || descriptor.contentId !== descriptor.payloadSha256
      || descriptor.releaseId !== `${expectedActivationEpoch}.${descriptor.contentId}`
      || typeof descriptor.payloadJson !== "string"
      // Canonical v1 stats are ASCII and much smaller than the artifact cap.
      || descriptor.payloadJson.length > MAX_CANONICAL_ABOUT_STATS_BYTES
      || !Number.isSafeInteger(descriptor.payloadBytes)
      || typeof descriptor.payloadBytes !== "number"
      || descriptor.payloadBytes < 0
      || descriptor.payloadBytes !== descriptor.payloadJson.length) return null;

    // Reject malformed or noncanonical JSON before encoding, descriptor
    // serialization or hashing. A matching self-digest is not schema proof.
    const payload: unknown = JSON.parse(descriptor.payloadJson);
    if (!isAboutStats(payload) || JSON.stringify(payload) !== descriptor.payloadJson) return null;

    const parsedOrigin = new URL(origin);
    if ((parsedOrigin.protocol !== "https:" && parsedOrigin.protocol !== "http:")
      || parsedOrigin.origin !== origin || parsedOrigin.pathname !== "/"
      || parsedOrigin.search !== "" || parsedOrigin.hash !== "") return null;

    const encoder = new TextEncoder();
    const payloadBytes = encoder.encode(descriptor.payloadJson);
    if (payloadBytes.byteLength !== descriptor.payloadBytes
      || payloadBytes.byteLength > ABOUT_STATS_BUNDLE_MAX_BYTES) return null;
    const descriptorBytes = encoder.encode(JSON.stringify(descriptor));
    if (descriptorBytes.byteLength > ABOUT_STATS_BUNDLE_MAX_BYTES) return null;

    const digest = await sha256Hex(payloadBytes);
    if (digest !== descriptor.payloadSha256 || digest !== descriptor.contentId) return null;

    // The key is derived only from trusted descriptor fields, never request query input.
    const cacheKey = new URL(
      `/api/public/about-stats?__flamenode_bundle=${encodeURIComponent(descriptor.releaseId)}`,
      parsedOrigin.origin,
    ).toString();
    return {
      stats: payload,
      contentId: descriptor.contentId,
      activationEpoch: expectedActivationEpoch,
      releaseId: descriptor.releaseId,
      cacheKey,
    };
  } catch {
    return null;
  }
}

// Serialize the verified, canonical response once. Retain its private bytes
// for a bounded cache comparison rather than teeing/reading our own Response.
async function prepareAboutStatsBundleResponse(
  descriptor: unknown,
  expectedActivationEpoch: unknown,
  origin: string,
): Promise<{ response: Response; cacheKey: string | null; bodyBytes: Uint8Array | null }> {
  const resolved = await resolveAboutStatsBundlePrototype(descriptor, expectedActivationEpoch, origin);
  if (!resolved) {
    return {
      response: Response.json({ stats: null }, { status: 503, headers: UNAVAILABLE_HEADERS }),
      cacheKey: null,
      bodyBytes: null,
    };
  }
  const bodyBytes = new TextEncoder().encode(JSON.stringify({ stats: resolved.stats }));
  return {
    response: new Response(bodyBytes, {
      headers: { ...SUCCESS_HEADERS, "Content-Type": "application/json" },
    }),
    cacheKey: resolved.cacheKey,
    bodyBytes,
  };
}

/** Response primitive for the unmounted prototype; the caller performs Cache API work only after resolution. */
export async function createAboutStatsBundlePrototypeResponse(
  descriptor: unknown,
  expectedActivationEpoch: unknown,
  origin: string,
): Promise<{ response: Response; cacheKey: string | null }> {
  const { response, cacheKey } = await prepareAboutStatsBundleResponse(descriptor, expectedActivationEpoch, origin);
  return { response, cacheKey };
}

export type AboutStatsBundleCache = {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, response: Response): Promise<void>;
};

// Cache keys identify verified releases, but a cache receipt is not itself
// proof of the response contents. Compare the small canonical response with
// a bounded streaming read; never expose cached headers or unverified bytes.
const CACHE_OPERATION_TIMEOUT_MS = 250;
const CACHE_OPERATION_TIMED_OUT = Symbol("cache-operation-timed-out");

// A cache adapter is expected to return genuine Uint8Array chunks. Use the
// intrinsic view metadata rather than overridable instance properties.
const cacheByteViewPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const cacheByteViewTag = Object.getOwnPropertyDescriptor(cacheByteViewPrototype, Symbol.toStringTag)?.get;
const cacheByteViewLength = Object.getOwnPropertyDescriptor(cacheByteViewPrototype, "byteLength")?.get;

// A discarded lookup owns a Response body even when it settles after the
// deadline. Do not await cleanup or let a provider accessor/error escape.
function cancelUnusedAboutStatsCacheResponse(cached: Response | undefined): void {
  try { void cached?.body?.cancel().catch(() => undefined); } catch { /* best effort */ }
}

async function matchesAboutStatsBundleCache(
  cached: Response,
  expected: Response,
  bytes: Uint8Array,
  deadline: Promise<typeof CACHE_OPERATION_TIMED_OUT>,
): Promise<boolean> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  try {
    if (cached.status !== expected.status ||
        cached.headers.get("Content-Type") !== expected.headers.get("Content-Type") ||
        cached.headers.get("Cache-Control") !== expected.headers.get("Cache-Control") ||
        cached.headers.get("X-Content-Type-Options") !== expected.headers.get("X-Content-Type-Options") ||
        !cached.body) return false;
    // bytes were generated locally from three validated integer counts.
    const bodyReader = cached.body.getReader();
    reader = bodyReader;
    const verifyBody = async (): Promise<boolean> => {
      let offset = 0;
      // Bound transport fragmentation as well as content length. Empty chunks
      // cannot keep this comparison running indefinitely if reads keep settling.
      for (let chunks = 0; chunks <= bytes.byteLength + 16; chunks++) {
        const { done, value } = await bodyReader.read();
        if (done === true) {
          if (value !== undefined) return false;
          complete = true;
          return offset === bytes.byteLength;
        }
        if (done !== false || cacheByteViewTag?.call(value) !== "Uint8Array") return false;
        const length = cacheByteViewLength?.call(value);
        if (typeof length !== "number" || length > bytes.byteLength - offset) return false;
        for (let i = 0; i < length; i++) {
          if (value[i] !== bytes[offset + i]) return false;
        }
        offset += length;
      }
      return false;
    };
    // A Cache API body is an optimization; it must not pin the request.
    return (await Promise.race([verifyBody(), deadline])) === true;
  } catch {
    return false;
  } finally {
    // A bad receipt must not delay serving verified content on cleanup.
    if (reader) {
      if (!complete) {
        try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }
      }
      try { reader.releaseLock(); } catch { /* best effort */ }
    } else {
      cancelUnusedAboutStatsCacheResponse(cached);
    }
  }
}

/** Unmounted Cache API adapter: validate before matching; cache failures are non-fatal. */
export async function createAboutStatsBundleCachedResponse(
  descriptor: unknown,
  expectedActivationEpoch: unknown,
  origin: string,
  cache: AboutStatsBundleCache | null,
): Promise<{ response: Response; cacheState: "BYPASS" | "HIT" | "MISS" }> {
  const result = await prepareAboutStatsBundleResponse(descriptor, expectedActivationEpoch, origin);
  if (!cache || !result.cacheKey || !result.bodyBytes) return { response: result.response, cacheState: "BYPASS" };
  const key = new Request(result.cacheKey, { method: "GET" });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof CACHE_OPERATION_TIMED_OUT>(resolve => {
    timeout = setTimeout(() => resolve(CACHE_OPERATION_TIMED_OUT), CACHE_OPERATION_TIMEOUT_MS);
  });
  try {
    // Retain the same lookup promise so a late successful receipt is
    // disposed of after a timeout. It must never become a second cache hit
    // or cause another repair write. Rejections remain best effort.
    const lookup = Promise.resolve(cache.match(key));
    const cached = await Promise.race([lookup, deadline]);
    if (cached === CACHE_OPERATION_TIMED_OUT) {
      void lookup.then(cancelUnusedAboutStatsCacheResponse, () => undefined);
    } else if (cached && await matchesAboutStatsBundleCache(cached, result.response, result.bodyBytes, deadline)) {
      // Return the verified canonical response, not provider-controlled headers.
      return { response: result.response, cacheState: "HIT" };
    }
  } catch {
    // Preserve the current route's best-effort Cache API policy.
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
  // Cache writes are optional. Never wait for a provider write to return the
  // already verified canonical response. Release a failed repair's unused
  // clone best-effort, without awaiting cancellation of the tee branch.
  let repair: Response | undefined;
  try {
    repair = result.response.clone();
    void cache.put(key, repair).catch(() => cancelUnusedAboutStatsCacheResponse(repair));
  } catch {
    cancelUnusedAboutStatsCacheResponse(repair);
  }
  return { response: result.response, cacheState: "MISS" };
}
