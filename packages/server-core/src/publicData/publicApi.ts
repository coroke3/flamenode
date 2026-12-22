const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_REQUESTS = 60;
const MAX_RATE_LIMIT_KEYS = 2048;

// Map 全走査は固定窓ごとに最大1回だけ行う。
let nextRateLimitCleanupAt = 0;
let lastRateLimitNow = Number.NEGATIVE_INFINITY;

type RateLimitBucket = { windowStart: number; count: number };
const rateLimitBuckets = new Map<string, RateLimitBucket>();

function getClientKey(request: Request, endpoint: string): string {
  const connectingIp = request.headers.get("CF-Connecting-IP")?.trim();
  const forwarded = request.headers
    .get("X-Forwarded-For")
    ?.split(",", 1)[0]
    ?.trim();
  const ip = connectingIp || forwarded || "unknown";
  return `${endpoint.slice(0, 128)}:${ip.slice(0, 128)}`;
}

function cleanupRateLimitBuckets(now: number): void {
  // A wall-clock rollback must not pin existing clients in an old fixed window
  // (or keep the 2048-key map full) until the previous clock catches up.
  if (now < lastRateLimitNow) {
    rateLimitBuckets.clear();
    nextRateLimitCleanupAt = 0;
  }
  lastRateLimitNow = now;
  if (now < nextRateLimitCleanupAt) return;
  nextRateLimitCleanupAt = now + RATE_LIMIT_WINDOW_SECONDS;
  for (const [key, bucket] of rateLimitBuckets) {
    if (now - bucket.windowStart >= RATE_LIMIT_WINDOW_SECONDS) {
      rateLimitBuckets.delete(key);
    }
  }
}

/** Isolate 単位の best-effort 固定窓制限。D1/KV write は行わず、分散 isolate 間では共有されない。 */
export function checkPublicApiRateLimit(
  request: Request,
  endpoint: string,
  now = Math.floor(Date.now() / 1000),
): Response | null {
  // An invalid time can otherwise poison the bucket window and Retry-After
  // (NaN is never >= 60, and Infinity can persist in the cleanup deadline).
  // Fail closed without modifying any legitimate client's quota.
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + RATE_LIMIT_WINDOW_SECONDS)) {
    return rateLimitedResponse(RATE_LIMIT_WINDOW_SECONDS);
  }
  cleanupRateLimitBuckets(now);
  const key = getClientKey(request, endpoint);
  let bucket = rateLimitBuckets.get(key);
  if (!bucket || now - bucket.windowStart >= RATE_LIMIT_WINDOW_SECONDS) {
    if (!bucket && rateLimitBuckets.size >= MAX_RATE_LIMIT_KEYS) {
      for (const [candidateKey, candidate] of rateLimitBuckets) {
        if (now - candidate.windowStart >= RATE_LIMIT_WINDOW_SECONDS) {
          rateLimitBuckets.delete(candidateKey);
        }
      }
    }
    if (!bucket && rateLimitBuckets.size >= MAX_RATE_LIMIT_KEYS) {
      return rateLimitedResponse(RATE_LIMIT_WINDOW_SECONDS);
    }
    bucket = { windowStart: now, count: 0 };
    rateLimitBuckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count <= RATE_LIMIT_MAX_REQUESTS) return null;
  return rateLimitedResponse(
    Math.max(1, RATE_LIMIT_WINDOW_SECONDS - (now - bucket.windowStart)),
  );
}

function rateLimitedResponse(retryAfter: number): Response {
  return new Response(JSON.stringify({ error: "rate_limited" }), {
    status: 429,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(retryAfter),
      "Cache-Control": "no-store",
    },
  });
}

function boundedPositiveInteger(
  value: number,
  fallback: number,
  max = Number.POSITIVE_INFINITY,
): number {
  const safeMax = Number.isFinite(max)
    ? Math.max(1, Math.floor(max))
    : Number.POSITIVE_INFINITY;
  const safeFallback = Number.isFinite(fallback)
    ? Math.min(safeMax, Math.max(1, Math.floor(fallback)))
    : 1;
  if (!Number.isFinite(value)) return safeFallback;
  return Math.min(safeMax, Math.max(1, Math.floor(value)));
}

/**
 * 公開一覧APIの正の整数queryを既存仕様どおり正規化する。
 * 0・非数値はfallback、負数は1、上限超過はmaxへ丸める。
 */
export function parseBoundedPositiveInt(
  value: string | null | undefined,
  fallback: number,
  max = Number.POSITIVE_INFINITY,
): number {
  const safeFallback = boundedPositiveInteger(
    Number.NaN,
    fallback,
    max,
  );
  const parsed = Number.parseInt(value ?? String(safeFallback), 10);
  return boundedPositiveInteger(parsed || safeFallback, safeFallback, max);
}

const PUBLIC_API_UTF8_ENCODER = new TextEncoder();

async function bytesEtag(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `"${hex}"`;
}

function etagMatches(request: Request, etag: string): boolean {
  const value = request.headers.get("If-None-Match");
  if (!value) return false;
  const normalizedEtag = etag.trim().replace(/^W\//, "");
  return value.split(",").some((candidate) => {
    const normalized = candidate.trim();
    return normalized === "*" || normalized.replace(/^W\//, "") === normalizedEtag;
  });
}

export async function publicJsonBodyResponse(
  request: Request,
  body: string,
  cacheControl: string,
  status = 200,
): Promise<Response> {
  const bytes = PUBLIC_API_UTF8_ENCODER.encode(body);
  const etag = await bytesEtag(bytes);
  const headers = { "Cache-Control": cacheControl, ETag: etag };
  const isConditionalMethod = request.method === "GET" || request.method === "HEAD";
  if (status === 200 && isConditionalMethod && etagMatches(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(bytes, {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

export function publicJsonResponse(
  request: Request,
  payload: unknown,
  cacheControl: string,
  status = 200,
): Promise<Response> {
  return publicJsonBodyResponse(
    request,
    JSON.stringify(payload),
    cacheControl,
    status,
  );
}

/** DB/R2 binding 障害を空配列の正常応答としてキャッシュしない。 */
export function publicServiceUnavailableResponse(
  code = "service_temporarily_unavailable",
  retryAfterSeconds = 30,
): Response {
  // Retry-After delay-seconds must be decimal digits, never an exponent.
  // Reject unsafe numeric inputs rather than emitting e.g. `1e+30`.
  const retryAfter = Number.isFinite(retryAfterSeconds) &&
      retryAfterSeconds > Number.MAX_SAFE_INTEGER
    ? 30
    : boundedPositiveInteger(retryAfterSeconds, 30);
  return new Response(JSON.stringify({ error: code }), {
    status: 503,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Retry-After": String(retryAfter),
    },
  });
}

export function clearPublicApiRateLimitForTests(): void {
  rateLimitBuckets.clear();
  nextRateLimitCleanupAt = 0;
  lastRateLimitNow = Number.NEGATIVE_INFINITY;
}

/** 公開作品 API / 一覧ページ用の sort 正規化（未知値は new）。 */
export function parsePublicVideoSort(
  value: string | null | undefined,
): "new" | "old" | "score" {
  if (value === "old" || value === "score") return value;
  return "new";
}

