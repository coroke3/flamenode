/**
 * Cloudflare visibility gateway entrypoint (MIG-0405 / Recipe R-GATEWAY / Runtime S1).
 * Thin Worker in front of Static Assets / prebuilt R2 HTML. Per request it reads at most
 * one route shard (Static Assets), one KV revocation entry and one R2 object (ZERO_1102.md S1).
 * A missing or unreadable R2 page answers 503 (an older-generation page is served and rebuilt) and asks for a rebuild (MIG-0406 U02).
 * Non-production PoC: no wrangler.toml, Route or Custom Domain uses it yet.
 */
import type { RouteResolution } from "../lib/routeMap.ts";
import { applyEdgePolicy, type EdgePolicyEnv } from "./edgePolicy.ts";
import { loadR2PrebuiltHtml, type R2HtmlBucket, type RebuildQueue, type ServeDecision } from "./r2Html.ts";
import {
  FIXED_PUBLIC_PAGES,
  MAX_ROUTE_SHARD_BYTES,
  MAX_ROUTE_SHARD_CHUNKS,
  fixedPublicPath,
  parseRouteShard,
  revocationKey,
  shardAssetPath,
  shardIndexForKey,
  type RouteShard,
} from "./routeShards.ts";
import {
  evaluateVisibility,
  type GatewayDecision,
  type GatewayRevocationChecker,
  type RouteLookup,
} from "./visibility.ts";

import {
  handlePageRenderQueue,
  type D1DatabaseLike,
  type PageRenderOutcome,
  type PageRenderR2Bucket,
  type QueueBatch,
} from "./pageRenderQueue.ts";

type Fetcher = { fetch: (request: Request) => Promise<Response> };

export interface GatewayEnv extends EdgePolicyEnv {
  /** Static Assets; must run with `run_worker_first = true` so every request passes this gate. */
  ASSETS?: Fetcher;
  /** Prebuilt HTML; MIG-0411 deletes fenced pages but never renders or PUTs. */
  R2_STORAGE?: R2HtmlBucket & Partial<PageRenderR2Bucket>;
  /** Non-production only: rebuild requests for the MIG-0411 consumer. */
  REBUILD_QUEUE?: RebuildQueue;
  // Explicit service binding to the existing Auth.js origin; never return a fake auth 404.
  AUTH_ORIGIN?: Fetcher;
  VISIBILITY_KV?: {
    get: (key: string) => Promise<string | null>;
  };
  /** MIG-0411 consumer only: public_page_renders and the entity rows. Never read by fetch(). */
  DB?: D1DatabaseLike;
}

const NO_STORE = "no-store, private";
const NOINDEX = "noindex, nofollow";

function textResponse(
  status: number,
  body: string,
  extra: Record<string, string> = {},
  method: string = "GET",
): Response {
  return new Response(method === "HEAD" ? null : body, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": NO_STORE,
      "X-Robots-Tag": NOINDEX,
      ...extra,
    },
  });
}

const unavailable = (method: string = "GET") =>
  textResponse(503, "Service Unavailable", { "Retry-After": "30" }, method);

// Discard an upstream body only when the gateway owns it and will not
// forward it. Provider cancellation is best effort and must not delay a
// fallback (or mask its fail-closed response).
function discardAssetBody(asset: Response | undefined): void {
  try {
    void Promise.resolve(asset?.body?.cancel()).catch(() => {});
  } catch { /* best effort */ }
}

// A public HTML receipt must refer to the exact requested asset. Neither
// a followed response nor a partial representation can inherit its fence.
function isDirectHtmlReceipt(asset: Response): boolean {
  return !asset.redirected && !asset.headers.has("content-range");
}

function isUtf8HtmlContentType(raw: string | null): boolean {
  if (!raw || !/^text\/html(?:[ \t]*;|$)/i.test(raw)) return false;
  for (const param of raw.split(";").slice(1)) {
    const eq = param.indexOf("=");
    if (eq === -1) continue;
    const name = param.slice(0, eq).replace(/^[ \t]+|[ \t]+$/g, "").toLowerCase();
    if (name !== "charset") continue;
    const value = param.slice(eq + 1).replace(/^[ \t]+|[ \t]+$/g, "").replace(/^"(.*)"$/, "$1").toLowerCase();
    if (value !== "utf-8") return false;
  }
  return true;
}

async function errorPage(status: 404 | 503, env: GatewayEnv, url: URL, method: string): Promise<Response> {
  const extra = status === 503 ? { "Retry-After": "30" } : {};
  const assetPath = status === 404 ? "/404" : "/503/";
  let assets: Fetcher | undefined;
  try { assets = env.ASSETS; } catch { assets = undefined; }
  if (assets) {
    let asset: Response | undefined;
    let transferred = false;
    try {
      asset = await assets.fetch(new Request(new URL(assetPath, url.origin), { method, redirect: "manual" }));
      // Static Assets may return 200 for /503/ or 404 for the generated
      // /404 HTML (not_found_handling="404-page"). In both cases, verify the
      // payload before relabeling it as HTML. A generic 200 text/plain or an
      // empty asset is not a trustworthy public error page.
      const validStatus = asset.status === 200 || (status === 404 && asset.status === 404);
      const validHtml = isUtf8HtmlContentType(asset.headers.get("Content-Type"));
      const nonempty = asset.headers.get("Content-Length") !== "0" &&
        (method === "HEAD" || asset.body !== null);
      if (isDirectHtmlReceipt(asset) && validStatus && validHtml && nonempty) {
        const response = new Response(method === "HEAD" ? null : asset.body, {
          status,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": NO_STORE,
            "X-Robots-Tag": NOINDEX,
            ...extra,
          },
        });
        transferred = method !== "HEAD";
        return response;
      }
    } catch {
      // The static error page can be absent. Retain a fail-closed status and headers.
    } finally {
      if (!transferred) discardAssetBody(asset);
    }
  }
  return new Response(method === "HEAD" ? null : status === 404 ? "Not Found" : "Service Unavailable", {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": NO_STORE,
      "X-Robots-Tag": NOINDEX,
      ...extra,
    },
  });
}
const notFoundPage = (env: GatewayEnv, url: URL, method: string) => errorPage(404, env, url, method);
const unavailablePage = (env: GatewayEnv, url: URL, method: string) => errorPage(503, env, url, method);

/**
 * Redirect Location: the target plus the incoming query. A target that has its own query
 * or fragment is merged as CURRENT Next merges redirect queries (prepare-destination.js:
 * `{ ...incoming, ...destination }`), so a key the target sets wins over the request's.
 */
function redirectLocation(targetPath: string, search: string): string {
  if (!search || !/[?#]/.test(targetPath)) return targetPath + search;
  const target = new URL(targetPath, "https://gateway.invalid");
  const own = new Set(target.searchParams.keys());
  for (const [key, value] of new URLSearchParams(search)) {
    if (!own.has(key)) target.searchParams.append(key, value);
  }
  return target.pathname + target.search + target.hash;
}

// Parsed shards are small (~20 KB at 52k routes); keep a bounded number per isolate.
// A shard belongs to one Static Assets version, so it cannot go stale within an isolate.
const SHARD_CACHE_LIMIT = 64;
const shardCache = new Map<number, RouteShard>();
const shardInFlight = new Map<number, Promise<RouteShard | undefined>>();

function rememberShard(index: number, shard: RouteShard): void {
  // Concurrent misses can complete for the same index. Replacing a
  // present entry does not consume another slot.
  if (!shardCache.has(index) && shardCache.size >= SHARD_CACHE_LIMIT) {
    const oldest = shardCache.keys().next().value;
    if (oldest !== undefined) shardCache.delete(oldest);
  }
  shardCache.set(index, shard);
}

/** Test hook: forget cached shards so each test starts cold. */
export function resetGatewayCaches(): void {
  shardCache.clear();
  shardInFlight.clear();
}

// Bound actual decoded input, including a lying or absent size hint and
// empty-chunk floods. Reject corrupt UTF-8 rather than changing route data.
// A partial/invalid read is never cached; cleanup cannot block the fallback.
async function readRouteShardBody(response: Response): Promise<string | null> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let complete = false;
  try {
    const declared = response.headers.get("content-length");
    if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_ROUTE_SHARD_BYTES) return null;
    reader = response.body?.getReader();
    if (!reader) return null;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const parts: string[] = [];
    let bytes = 0;
    for (;;) {
      const receipt = await reader.read();
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
          typeof receipt.done !== "boolean" || (receipt.done && receipt.value !== undefined)) return null;
      const { done, value } = receipt;
      if (done) {
        parts.push(decoder.decode());
        complete = true;
        return parts.join("");
      }
      if (parts.length >= MAX_ROUTE_SHARD_CHUNKS || !(value instanceof Uint8Array) ||
          value.byteLength > MAX_ROUTE_SHARD_BYTES - bytes) return null;
      bytes += value.byteLength;
      parts.push(decoder.decode(value, { stream: true }));
    }
  } catch {
    return null;
  } finally {
    if (reader) {
      if (!complete) {
        try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* best effort */ }
      }
      try { reader.releaseLock(); } catch { /* best effort */ }
    } else {
      discardAssetBody(response);
    }
  }
}

function createShardLookup(assets: Fetcher, origin: string): RouteLookup {
  return async (key) => {
    const index = shardIndexForKey(key);
    let shard = shardCache.get(index);
    if (shard) {
      shardCache.delete(index);
      shardCache.set(index, shard);
    } else {
      let pending = shardInFlight.get(index);
      if (!pending) {
        pending = (async (): Promise<RouteShard | undefined> => {
          let response: Response;
          try {
            response = await assets.fetch(new Request(new URL(shardAssetPath(index), origin), { redirect: "manual" }));
          } catch {
            return undefined;
          }
          // Only a direct, complete response can establish route authority.
          // A followed redirect can read another route or escape the one-read budget.
          if (response.status !== 200 || response.redirected || response.headers.has("content-range")) {
            discardAssetBody(response);
            return undefined;
          }
          const raw = await readRouteShardBody(response);
          if (raw === null) return undefined;
          const parsed = parseRouteShard(raw, index);
          if (!parsed) return undefined;
          rememberShard(index, parsed);
          return parsed;
        })().finally(() => {
          shardInFlight.delete(index);
        });
        shardInFlight.set(index, pending);
      }
      shard = await pending;
      if (!shard) return undefined;
    }
    const resolution: RouteResolution | null = Object.hasOwn(shard.routes, key)
      ? shard.routes[key]
      : null;
    return { resolution, generation: shard.generation };
  };
}

export function createKvRevocationChecker(
  kv?: { get: (key: string) => Promise<string | null> },
): GatewayRevocationChecker | undefined {
  if (!kv) return undefined;
  // D-09: one KV read per served page for the post-build revocation entry.
  return async (kind, id) => (await kv.get(revocationKey(kind, id))) !== null;
}

async function forwardToAuth(request: Request, env: GatewayEnv): Promise<Response> {
  let authOrigin: Fetcher | undefined;
  try {
    authOrigin = env.AUTH_ORIGIN;
  } catch {
    return unavailable(request.method);
  }
  if (!authOrigin) return unavailable(request.method);
  try {
    return await authOrigin.fetch(request);
  } catch {
    return unavailable(request.method);
  }
}

const EVENT_SUB_PAGE = /^\/event\/([^/]+)\/(release|slots)\/?$/;
const USER_SUB_PAGE = /^\/user\/([^/]+)\/(portfolio)\/?$/;

function entitySubPage(path: string): { parent: string; sub: string } | null {
  const event = EVENT_SUB_PAGE.exec(path);
  if (event) return { parent: `/event/${event[1]}`, sub: event[2] };
  const user = USER_SUB_PAGE.exec(path);
  return user ? { parent: `/user/${user[1]}`, sub: user[2] } : null;
}
// Static Assets may redirect a slots page to its slash variant, or a
// zero-slot event to its own parent (the generated 307 _redirects rule).
// The parent fence does not authorize any other redirect destination.
function admittedSlotRedirect(asset: Response, key: string, requestUrl: URL): Response | undefined {
  if (asset.redirected || ![301, 302, 307, 308].includes(asset.status)) return undefined;
  const location = asset.headers.get("Location");
  if (!location || /[\u0000-\u0020\u007f\\#]/.test(location)) return undefined;
  let target: URL;
  try { target = new URL(location, requestUrl); } catch { return undefined; }
  if (target.origin !== requestUrl.origin || target.username || target.password ||
      (target.search !== "" && target.search !== requestUrl.search)) return undefined;
  const parent = `/${key}`;
  const slots = `${parent}/slots`;
  const zeroSlots = asset.status === 307 && (target.pathname === parent || target.pathname === parent + "/");
  const slashVariant = (target.pathname === slots || target.pathname === slots + "/") &&
    target.pathname !== requestUrl.pathname;
  if (!zeroSlots && !slashVariant) return undefined;
  // Emit a local path, never the raw upstream Location or a cacheable
  // redirect that could bypass a later parent revocation check.
  return new Response(null, {
    status: asset.status,
    headers: { Location: target.pathname + target.search, "Cache-Control": NO_STORE },
  });
}

const GROUP_SLUG_PATH = /^\/groups\/([^/]+)\/?$/;

/** CURRENT `/groups` -> `/event`, `/groups/{slug}` -> `/event#event-group-{slug}`; null otherwise. */
function groupCompatRedirect(path: string): string | null {
  if (path === "/groups" || path === "/groups/") return "/event";
  const match = GROUP_SLUG_PATH.exec(path);
  return match ? `/event#event-group-${match[1]}` : null;
}

type ExecutionContext = { waitUntil: (promise: Promise<unknown>) => void };

/** Static Assets first, then the prebuilt R2 HTML (D-06). */
async function servePage(
  decision: ServeDecision,
  request: Request,
  env: GatewayEnv,
  ctx?: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  if (env.ASSETS) {
    // Ask for the directory form: with the default html_handling
    // (auto-trailing-slash) `/x/index.html` and `/x` answer with a redirect.
    const assetUrl = new URL(`/${decision.key}/`, url.origin);
    let asset: Response;
    try {
      asset = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method, headers: request.headers, redirect: "manual" }));
    } catch {
      return unavailablePage(env, url, request.method);
    }
    if (!isDirectHtmlReceipt(asset)) {
      discardAssetBody(asset);
      return unavailablePage(env, url, request.method);
    }
    if (asset.status === 200 || asset.status === 304) return asset;
    discardAssetBody(asset);
    // Anything but a miss (a redirect, an error) is not known-good public HTML.
    if (asset.status !== 404) return unavailablePage(env, url, request.method);
  }

  // The route data says the page is public; without its HTML the answer is 503, not 404.
  if (!env.R2_STORAGE) return unavailablePage(env, url, request.method);
  const result = await loadR2PrebuiltHtml(env.R2_STORAGE, decision, request.method, env.REBUILD_QUEUE);
  if (result.rebuild) {
    if (ctx) ctx.waitUntil(result.rebuild);
    else await result.rebuild;
  }
  if (result.action === "serve") return result.response;
  return unavailablePage(env, url, request.method);
}

export default {
  async fetch(request: Request, env: GatewayEnv, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Edge policy first, in CURRENT middleware order (MIG-0619): canonical host 308, then
    // maintenance redirect. Auth.js and /api/health are reached only after it, as in CURRENT.
    const policy = await applyEdgePolicy(request, env);
    if (policy) return policy;

    // Auth.js stays on the existing origin, independent of route data and KV.
    if (path === "/api/auth" || path.startsWith("/api/auth/")) return forwardToAuth(request, env);

    // Public pages are read-only here; CURRENT Server Action POSTs need the Phase 6 APIs first.
    if (request.method !== "GET" && request.method !== "HEAD") {
      return textResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" });
    }
    // CURRENT group compat redirects (`app/(public)/groups/**`: redirect() = 307, query dropped).
    const group = groupCompatRedirect(path);
    if (group) {
      return new Response(null, { status: 307, headers: { Location: group, "Cache-Control": NO_STORE } });
    }
    if (!env.ASSETS) return unavailablePage(env, url, request.method);

    // Sub-pages have no separate route-map entry: resolve the parent and its
    // post-build revocation entry before serving any cached HTML or redirect.
    const subPage = entitySubPage(path);
    if (subPage) {
      if (!env.VISIBILITY_KV) return unavailablePage(env, url, request.method);
      let decision: GatewayDecision;
      try {
        decision = await evaluateVisibility(
          subPage.parent,
          createShardLookup(env.ASSETS, url.origin),
          createKvRevocationChecker(env.VISIBILITY_KV),
        );
      } catch {
        return unavailablePage(env, url, request.method);
      }
      if (decision.action === "deny") return notFoundPage(env, url, request.method);
      if (decision.action === "unavailable") return unavailablePage(env, url, request.method);
      if (decision.action === "redirect") {
        // A query/fragment in the target cannot safely receive another path segment.
        if (/[?#]/.test(decision.targetPath)) return notFoundPage(env, url, request.method);
        return new Response(null, {
          status: decision.status,
          headers: {
            Location: redirectLocation(`${decision.targetPath.replace(/\/$/, "")}/${subPage.sub}`, url.search),
            "Cache-Control": NO_STORE,
          },
        });
      }
      try {
        // Zero-slot events still use the Assets _redirects 307 without following it.
        const assetRequest = subPage.sub === "slots"
          ? new Request(request, { redirect: "manual" })
          : new Request(new URL(`/${decision.key}/${subPage.sub}/`, url.origin), {
              method: request.method,
              headers: request.headers,
              redirect: "manual",
            });
        const asset = await env.ASSETS.fetch(assetRequest);
        if (!isDirectHtmlReceipt(asset)) {
          discardAssetBody(asset);
          return unavailablePage(env, url, request.method);
        }
        if (asset.status === 200 || asset.status === 304) return asset;
        if (subPage.sub === "slots" && asset.status >= 300 && asset.status < 400) {
          const redirect = admittedSlotRedirect(asset, decision.key, url);
          discardAssetBody(asset);
          return redirect ?? unavailablePage(env, url, request.method);
        }
        discardAssetBody(asset);
        if (asset.status === 404) return notFoundPage(env, url, request.method);
        return unavailablePage(env, url, request.method);
      } catch {
        return unavailablePage(env, url, request.method);
      }
    }

    // The maintenance page itself: static, and exempt from the maintenance redirect above.
    if (path === "/maintenance" || path === "/maintenance/") {
      try {
        const asset = await env.ASSETS.fetch(
          new Request(new URL("/maintenance/", url.origin), { method: request.method, headers: request.headers, redirect: "manual" }),
        );
        // This page is known to exist. Asset 404/5xx means an incomplete build,
        // not a stable public 404 or an uncacheable error supplied by the origin.
        if (isDirectHtmlReceipt(asset) && (asset.status === 200 || asset.status === 304)) return asset;
        discardAssetBody(asset);
        return unavailablePage(env, url, request.method);
      } catch {
        return unavailablePage(env, url, request.method);
      }
    }

    // Fixed public pages and build assets: an exact allowlist, no route data or KV.
    const fixed = fixedPublicPath(path);
    if (fixed) {
      // Pages in directory form, as servePage does: with the default html_handling
      // `/about` would otherwise answer a redirect instead of the page.
      const target = FIXED_PUBLIC_PAGES.has(fixed) && fixed !== "/"
        ? new Request(new URL(`${fixed}/`, url.origin), { method: request.method, headers: request.headers, redirect: "manual" })
        : new Request(request, { redirect: "manual" });
      try {
        const asset = await env.ASSETS.fetch(target);
        if (FIXED_PUBLIC_PAGES.has(fixed) &&
            (!isDirectHtmlReceipt(asset) || (asset.status !== 200 && asset.status !== 304))) {
          // A listed public HTML page that is absent or failing is a temporary build error.
          discardAssetBody(asset);
          return unavailablePage(env, url, request.method);
        }
        if (!FIXED_PUBLIC_PAGES.has(fixed) && asset.status >= 500) {
          // Static asset upstream failures must not leak cacheable 5xx responses.
          // Do not substitute an HTML error page for CSS, JS, JSON, or fonts.
          discardAssetBody(asset);
          return textResponse(503, "Service Unavailable", { "Retry-After": "30" }, request.method);
        }
        return asset;
      } catch {
        // Failed public HTML should be retryable; hashed/font assets retain text 503.
        return FIXED_PUBLIC_PAGES.has(fixed)
          ? unavailablePage(env, url, request.method)
          : textResponse(503, "Service Unavailable", { "Retry-After": "30" }, request.method);
      }
    }
    if (!env.VISIBILITY_KV) return unavailablePage(env, url, request.method);

    let decision: GatewayDecision;
    try {
      decision = await evaluateVisibility(
        path,
        createShardLookup(env.ASSETS, url.origin),
        createKvRevocationChecker(env.VISIBILITY_KV),
      );
    } catch {
      return unavailablePage(env, url, request.method);
    }

    switch (decision.action) {
      case "redirect":
        return new Response(null, {
          status: decision.status,
          headers: {
            // Keep the query, as CURRENT Next redirects do (e.g. `?tab=works`).
            Location: redirectLocation(decision.targetPath, url.search),
            // The target may be unpublished at any time; never let a cache keep it.
            "Cache-Control": NO_STORE,
          },
        });
      case "deny":
        return notFoundPage(env, url, request.method);
      case "unavailable":
        return unavailablePage(env, url, request.method);
      case "serve":
        return servePage(decision, request, env, ctx);
    }
  },
  /** MIG-0411: the REBUILD_QUEUE consumer (max_batch_size = 1, max_concurrency = 1). Non-production. */
  async queue(batch: QueueBatch, env: GatewayEnv): Promise<PageRenderOutcome[]> {
    const r2 = env.R2_STORAGE;
    const writable = r2?.delete ? (r2 as PageRenderR2Bucket) : undefined;
    // Same shard lookup as fetch(): the Assets binding ignores the origin.
    const lookup: RouteLookup = env.ASSETS
      ? createShardLookup(env.ASSETS, "https://gateway.invalid")
      : async () => undefined;
    return handlePageRenderQueue(
      batch,
      { DB: env.DB, R2_STORAGE: writable, VISIBILITY_KV: env.VISIBILITY_KV },
      lookup,
    );
  },
};
