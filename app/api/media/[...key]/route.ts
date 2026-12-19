import {
  CloudflareBindingsUnavailableError,
  getEnv,
} from "@/lib/cloudflare";
import {
  isValidPublicMediaKey,
  servePublicMedia,
} from "@/lib/media/publicMedia";

const UNAVAILABLE_HEADERS = {
  "Cache-Control": "no-store",
  "Retry-After": "30",
} as const;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ key?: string[] }> },
): Promise<Response> {
  const { key } = await params;
  const rawKey = key?.join("/") ?? "";

  if (!isValidPublicMediaKey(rawKey)) {
    return new Response("Not found", {
      status: 404,
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  }

  let env: ReturnType<typeof getEnv>;
  try {
    env = getEnv();
  } catch (error) {
    if (!(error instanceof CloudflareBindingsUnavailableError)) throw error;
    try {
      console.error("[public-media] runtime bindings unavailable", {
        missing: error.missing,
      });
    } catch {
      // Diagnostics must not replace the fixed binding-outage response.
    }
    return new Response("Storage temporarily unavailable", {
      status: 503,
      headers: UNAVAILABLE_HEADERS,
    });
  }
  if (!env.BUCKET || !env.DB) {
    return new Response("Storage temporarily unavailable", {
      status: 503,
      headers: UNAVAILABLE_HEADERS,
    });
  }
  try {
    return await servePublicMedia(env, rawKey, request);
  } catch {
    // Keep provider errors and request identifiers out of diagnostics.
    try { console.error("[public-media] media read failed"); } catch {}
    return new Response("Storage temporarily unavailable", {
      status: 503,
      headers: UNAVAILABLE_HEADERS,
    });
  }
}
