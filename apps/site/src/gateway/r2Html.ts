/**
 * Prebuilt R2 HTML for pages that do not fit in Static Assets (MIG-0406 / D-06 / Runtime S1).
 * Only called for a `serve` decision, so visibility and the revocation fence are
 * already checked (visibility.ts). Here: one R2 GET, and a rebuild request when the
 * HTML is missing, stale or unreadable. Nothing is rendered during the request.
 */
import { canonicalEntityId } from "./routeShards.ts";
import type { GatewayDecision } from "./visibility.ts";

export type ServeDecision = Extract<GatewayDecision, { action: "serve" }>;

export type R2HtmlBucket = {
  get: (key: string) => Promise<{
    body: ReadableStream;
    httpMetadata?: { contentType?: string; contentEncoding?: unknown };
    customMetadata?: { kind?: string; id?: string; key?: string; generation?: string };
    size?: number;
  } | null>;
};

/** Message for the MIG-0411 consumer. Non-production: no queue is bound yet. */
export type RebuildRequest = Readonly<{
  type: "rebuild-page";
  key: string;
  kind: ServeDecision["kind"];
  id: string;
  generation: string;
  reason: R2HtmlFailure;
}>;

export type RebuildQueue = { send: (message: RebuildRequest) => Promise<unknown> };

export type R2HtmlFailure = "html_missing" | "stale_generation" | "corrupt_data" | "r2_read_failed";

// `stale_generation` is a rebuild reason only: such a page is served, never a 503.
export type R2HtmlResult =
  | Readonly<{ action: "serve"; response: Response; rebuild?: Promise<void> }>
  | Readonly<{ action: "unavailable"; reason: R2HtmlFailure; rebuild?: Promise<void> }>;

export function r2HtmlKey(key: string): string {
  return `${key}/index.html`;
}

/** This gateway rebuilds Content-Type and does not decode/forward encoded R2 bytes. */
function isIdentityContentEncoding(value: unknown): boolean {
  // HTTP optional whitespace is SP / HTAB only. String.trim() would also
  // admit control characters and Unicode whitespace as valid metadata.
  return value == null ||
    (typeof value === "string" &&
      value.replace(/^[ \t]+|[ \t]+$/g, "").toLowerCase() === "identity");
}

/** Request cleanup without allowing a stalled provider cancellation to withhold the response. */
function cancelR2HtmlBodyWithoutWaiting(body: ReadableStream | null | undefined): void {
  try {
    void Promise.resolve(body?.cancel?.()).catch(() => undefined);
  } catch {
    // Best-effort cleanup; the original fail-closed response takes precedence.
  }
}

// A missing page is requested by every visitor until it is rebuilt; ask once per
// key per isolate per minute. The MIG-0411 consumer must still deduplicate.
const REBUILD_INTERVAL_MS = 60_000;
const REBUILD_MEMORY_LIMIT = 256;
const recentRebuilds = new Map<string, { at: number }>();

/** Test hook: forget rebuild requests so each test starts clean. */
export function resetRebuildMemory(): void {
  recentRebuilds.clear();
}

function requestRebuild(
  queue: RebuildQueue | undefined,
  decision: ServeDecision,
  reason: R2HtmlFailure,
  now: number,
): Promise<void> | undefined {
  if (!queue) return undefined;
  const last = recentRebuilds.get(decision.key);
  const age = last === undefined ? undefined : now - last.at;
  if (age !== undefined && age >= 0 && age < REBUILD_INTERVAL_MS) return undefined;
  // Replacing an expired marker does not consume another map slot.
  // Remove it first so an unrelated live marker is not evicted.
  recentRebuilds.delete(decision.key);
  if (recentRebuilds.size >= REBUILD_MEMORY_LIMIT) {
    const oldest = recentRebuilds.keys().next().value;
    if (oldest !== undefined) recentRebuilds.delete(oldest);
  }
  // Compare marker identity on failure: timestamps can be reused after eviction.
  const marker = { at: now };
  recentRebuilds.set(decision.key, marker);
  const message: RebuildRequest = {
    type: "rebuild-page",
    key: decision.key,
    kind: decision.kind,
    id: decision.id,
    generation: decision.generation,
    reason,
  };
  // Neither a synchronous throw nor an async rejection should suppress a later retry.
  // A newer in-flight attempt must retain its own deduplication marker.
  return Promise.resolve()
    .then(() => queue.send(message))
    .then(
      () => undefined,
      () => {
        if (recentRebuilds.get(decision.key) === marker) recentRebuilds.delete(decision.key);
      },
    );
}

export async function loadR2PrebuiltHtml(
  r2: R2HtmlBucket,
  decision: ServeDecision,
  method: string,
  queue?: RebuildQueue,
  // Optional deterministic clock for tests; production samples at rebuild admission.
  now?: number,
): Promise<R2HtmlResult> {
  const fail = (reason: R2HtmlFailure): R2HtmlResult => ({
    action: "unavailable",
    reason,
    rebuild: requestRebuild(queue, decision, reason, now ?? Date.now()),
  });

  let object;
  try {
    object = await r2.get(r2HtmlKey(decision.key));
  } catch {
    return fail("r2_read_failed");
  }
  // The route data says the page is public, so a missing page is a build gap, not a 404.
  if (object === null) return fail("html_missing");
  let body: ReadableStream | undefined;
  // R2 GET may already have opened a body stream. Never leave it unread when
  // identity/size/MIME validation rejects the object (or a 503 is returned).
  // Start cancellation immediately, but do not put the response or rebuild
  // notification behind an arbitrarily slow provider cleanup promise.
  const rejectCorruptObject = (): R2HtmlResult => {
    cancelR2HtmlBodyWithoutWaiting(body);
    return fail("corrupt_data");
  };
  // Identity, not generation: the object must be this entity's page at this route key.
  // Unpublish and slug changes are fenced earlier; generation remains diagnostic.
  let response: Response;
  let stale: boolean;
  try {
    body = object?.body;
    const meta = object?.customMetadata;
    if (!meta || meta.kind !== decision.kind || meta.key !== decision.key ||
        typeof meta.id !== "string" || meta.id !== canonicalEntityId(decision.kind, decision.id)) {
      return rejectCorruptObject();
    }
    const contentType = object?.httpMetadata?.contentType;
    if (!isIdentityContentEncoding(object?.httpMetadata?.contentEncoding)) {
      return rejectCorruptObject();
    }
    const size = object?.size;
    // BodyInit also accepts strings, buffers and other coercible values. R2
    // GET must instead supply an actual unlocked stream, even for HEAD.
    if (!(body instanceof ReadableStream) || body.locked ||
        typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0 ||
        typeof contentType !== "string" || !/^text\/html(?:[ \t]*;|$)/i.test(contentType)) {
      return rejectCorruptObject();
    }
    stale = meta.generation !== decision.generation;
    // Invalid header values or an unusable GET stream can throw. Reject
    // before admitting a stale marker; never buffer/read the HTML here.
    // Validate the actual BodyInit on both methods. An unlocked stream may
    // still be disturbed; passing null directly on HEAD skips that check.
    response = new Response(body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=0, must-revalidate",
      },
    });
    if (method === "HEAD") response = new Response(null, {
      status: response.status, headers: response.headers,
    });
  } catch {
    return rejectCorruptObject();
  }
  // An older generation is still this page: serve it and ask for one (deduplicated) rebuild.
  const rebuild = stale
    ? requestRebuild(queue, decision, "stale_generation", now ?? Date.now())
    : undefined;
  // HEAD sends no body; release the R2 stream instead of leaving it open.
  if (method === "HEAD") cancelR2HtmlBodyWithoutWaiting(body);
  return { action: "serve", rebuild, response };
}
