import { getCloudflareContext } from "@opennextjs/cloudflare";
import { proxyExternalImage } from "@/lib/media/externalImageProxy";
import {
  YOUTUBE_THUMB_SIZES,
  type YoutubeThumbSize,
} from "@/lib/youtube/id";

export const dynamic = "force-dynamic";

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
// Keep small thumbnail tiers from buffering unexpectedly large upstream bodies,
// while allowing the larger documented image variants enough room.
const MAX_OBJECT_BYTES_BY_SIZE: Record<YoutubeThumbSize, number> = {
  default: 96 * 1024,
  mqdefault: 160 * 1024,
  hqdefault: 256 * 1024,
  sddefault: 512 * 1024,
  maxresdefault: 1024 * 1024,
};
const FALLBACK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" role="img" aria-label="サムネイルを取得できません"><rect width="640" height="360" fill="#15181d"/><path d="M278 228V132l92 48-92 48Z" fill="#c9ff00"/><text x="320" y="284" text-anchor="middle" fill="#f4f7ef" font-family="Arial, sans-serif" font-size="24" font-weight="700">サムネイルを取得できません</text></svg>`;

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

function normalizeSize(raw: string | undefined): YoutubeThumbSize | null {
  const value = (raw ?? "").replace(/\.jpg$/i, "");
  return (YOUTUBE_THUMB_SIZES as readonly string[]).includes(value)
    ? (value as YoutubeThumbSize)
    : null;
}

function decodePathSegment(raw: string | undefined): string | null {
  try {
    return decodeURIComponent(raw ?? "").trim();
  } catch {
    return null;
  }
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id?: string; size?: string }> },
): Promise<Response> {
  const { id: rawId, size: rawSize } = await params;
  const id = decodePathSegment(rawId);
  const size = normalizeSize(decodePathSegment(rawSize) ?? undefined);
  if (!id || !YOUTUBE_ID_RE.test(id) || !size) {
    return new Response("Not found", { status: 404 });
  }

  const cache = getEdgeCache();
  const cacheKey = req
    ? new Request(
        `${new URL(req.url).origin}/api/youtube-thumbnail/${id}/${size}`,
        { method: "GET" },
      )
    : null;

  if (cache && cacheKey) {
    try {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    } catch {
      // cache match failed
    }
  }

  const response = await proxyExternalImage({
    namespace: "youtube-thumbnail",
    cacheKey: `${id}:${size}`,
    upstreamUrl: `https://i.ytimg.com/vi/${id}/${size}.jpg`,
    fallbackSvg: FALLBACK_SVG,
    maxObjectBytes: MAX_OBJECT_BYTES_BY_SIZE[size],
  });

  if (cache && cacheKey && response.ok && response.headers.get("x-fn-media-cache") !== "fallback") {
    try {
      const waitUntil = resolveWaitUntil();
      const putPromise = cache.put(cacheKey, response.clone()).catch(() => undefined);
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
