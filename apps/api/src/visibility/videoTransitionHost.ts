import type { Context } from "hono";
import {
  buildVideoApprovedNotification,
  buildVideoVisibilityChangedNotification,
} from "../../../../src/lib/notifications/templates/video.ts";
import type { VideoVisibilityTransitionHost } from "@flamenode/server-core/visibility/videoTransition";
import { buildVideoStatusChangeNotificationBatch } from "@flamenode/server-core/notifications/videoStatusNotify";
import type { ServerCoreDb } from "@flamenode/server-core/db";
import type { EdgeCachePort } from "@flamenode/server-core/ports";
import { cancelR2BodyBestEffort } from "@flamenode/server-core/r2Body";
import {
  emptyPublicVisibilityBlockedEntitiesManifest,
  PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES,
  resolvePublicVisibilityGuardMode,
} from "@flamenode/server-core/visibility/manifestCore";
import {
  putVisibilityManifestWithCas,
  readVisibilityManifestObject,
  type VisibilityManifestBucket,
} from "@flamenode/server-core/visibility/manifestR2";
import type { VisibilityManifestHost } from "@flamenode/server-core/visibility/manifestHost";
import { deletePublicJsonCaches } from "@flamenode/server-core/publicCache/delete";
import {
  EVENT_EXPORT_REFRESH_MINUTES,
  eventExportPayloadCacheKey,
} from "@flamenode/server-core/publicCache/eventExportKeys";
import type { AppEnv } from "../env.ts";
import {
  VIDEO_VISIBILITY_STATIC_OBJECT_KEYS,
  VIDEO_VISIBILITY_USER_MAX_PAGES,
  videoVisibilityEventObjectKeys,
} from "./publicCacheKeys.ts";

type HostContext = Pick<Context<AppEnv>, "env">;

export type VideoVisibilityHostOptions = {
  edgeCache?: EdgeCachePort;
  dropIsolateEntry?: (key: string) => void;
};

// Align the future shared host with the MIG-0662 native byte-read contract.
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteChunkTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const byteChunkLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;

async function readVideoManifestRawText(reader: ReadableStreamDefaultReader<Uint8Array>, size: number | undefined): Promise<string> {
  try {
    // With no metadata, grow only as admitted chunks arrive, never beyond the raw cap.
    let bytes = new Uint8Array(size ?? 0);
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (byteChunkTag.call(value) !== "Uint8Array") {
        throw new Error("public_visibility_manifest_malformed");
      }
      const chunkLength: number = byteChunkLength.call(value);
      if (chunkLength > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES - received) {
        throw new Error("public_visibility_manifest_too_large");
      }
      if (size !== undefined && chunkLength > size - received) {
        throw new Error("public_visibility_manifest_malformed");
      }
      const next = received + chunkLength;
      if (next > bytes.byteLength) {
        const grown = new Uint8Array(Math.min(PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES,
          Math.max(next, 4096, bytes.byteLength * 2)));
        grown.set(bytes.subarray(0, received));
        bytes = grown;
      }
      bytes.set(value, received);
      received = next;
    }
    if (size !== undefined && received !== size) {
      throw new Error("public_visibility_manifest_malformed");
    }
    // Match text() decoding: one leading BOM is removed and invalid UTF-8
    // is replaced, not interpreted as a raw-byte metadata mismatch.
    return new TextDecoder().decode(bytes.subarray(0, received));
  } catch (error) {
    try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* preserve original result */ }
  }
}

/** Exact UTF-8 cap without allocating an encoded body.
 * Unpaired UTF-16 surrogates use TextEncoder's three-byte replacement;
 * a valid pair costs four bytes total.
 */
function videoManifestTextFits(text: string): boolean {
  const max = PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES;
  let bytes = text.length;
  if (bytes > max) return false;
  if (bytes * 3 <= max) return true;
  // Every UTF-16 code unit in the ASCII prefix already costs one byte.
  // Native search avoids a JS loop over long ASCII-only JSON prefixes.
  const firstNonAscii = text.search(/[^\x00-\x7f]/);
  if (firstNonAscii < 0) return true;
  for (let i = firstNonAscii; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    if (code < 0x800) {
      bytes += 1;
    } else {
      bytes += 2;
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
    }
    if (bytes > max) return false;
  }
  return true;
}

// Read the same validated receipt for initial reads and CAS conflict recovery.
function videoManifestReadPort(bucket: VisibilityManifestBucket): Pick<VisibilityManifestBucket, "get"> {
  return {
    get: async (key) => {
      const object = await bucket.get(key);
      if (object === null) return null;
      if (typeof object !== "object" || Array.isArray(object)) {
        throw new Error("public_visibility_manifest_precondition_failed");
      }
      const cleanup = () => {
        // Cancellation is best effort; a pending provider promise must not
        // hold the failure response or the bounded CAS retry loop open.
        try { void cancelR2BodyBestEffort(object).catch(() => undefined); } catch { /* best effort */ }
      };
      try {
        const etag = object.etag;
        if (typeof etag !== "string" || etag.trim().length === 0) {
          throw new Error("public_visibility_manifest_precondition_failed");
        }
        const size = object.size;
        if (size !== undefined &&
            (!Number.isSafeInteger(size) || size < 0 || size > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES)) {
          throw new Error("public_visibility_manifest_too_large");
        }
        return {
          etag,
          size,
          get body() { return object.body; },
          text: async () => {
            let readerOwnsCleanup = false;
            try {
              let text: string;
              // Native R2ObjectBody has both arrayBuffer and a byte stream.
              // Use the bounded stream rather than materializing an unchecked
              // body. Preserve the text-only port for existing test adapters.
              const nativeObject = object as typeof object & { arrayBuffer?: unknown };
              if (typeof nativeObject.arrayBuffer === "function") {
                const body = object.body;
                if (!(body instanceof ReadableStream)) {
                  throw new Error("public_visibility_manifest_malformed");
                }
                const reader = body.getReader();
                readerOwnsCleanup = true;
                text = await readVideoManifestRawText(reader, size);
                // Known-size raw-byte proof is CURRENT's native R2 contract;
                // replacement decoding can legitimately expand UTF-8 length.
                if (size !== undefined) return text;
              } else {
                text = await object.text();
              }
              if (typeof text !== "string") {
                throw new Error("public_visibility_manifest_malformed");
              }
              if (!videoManifestTextFits(text)) {
                throw new Error("public_visibility_manifest_too_large");
              }
              return text;
            } catch (error) {
              if (!readerOwnsCleanup) cleanup();
              throw error;
            }
          },
        };
      } catch (error) {
        cleanup();
        throw error;
      }
    },
  };
}

// Keep the same fixed R2 error boundary as the audit-restore host. A
// provider-supplied Error.name/message/cause must never reach compensation
// diagnostics; exact known domain codes remain useful to the caller.
const SAFE_VIDEO_MANIFEST_ERROR_CODES = new Set([
  "public_visibility_manifest_bucket_missing",
  "public_visibility_manifest_too_large",
  "public_visibility_manifest_malformed",
  "public_visibility_manifest_precondition_failed",
  "public_visibility_fence_token_mismatch",
]);

function knownVideoManifestErrorCode(error: unknown): string | null {
  let message: string | null = null;
  try {
    const raw = error instanceof Error ? error.message : null;
    if (typeof raw === "string") message = raw;
  } catch { /* untrusted provider accessor */ }
  return message && SAFE_VIDEO_MANIFEST_ERROR_CODES.has(message) ? message : null;
}

function safeVideoManifestError(error: unknown, fallback: string): Error {
  return new Error(knownVideoManifestErrorCode(error) ?? fallback);
}

function createManifestHost(env: AppEnv["Bindings"]): VisibilityManifestHost {
  // Match the audit-restore host lifetime: resolve once, lazily per host.
  // Preserve the existing video adapter error-code allowlist without keeping
  // the provider exception or adopting a different bucket during compensation.
  let state: "unresolved" | "resolved" | "failed" = "unresolved";
  let binding: AppEnv["Bindings"]["BUCKET"] | undefined;
  let failureCode: string | null = null;
  function resolveBucket(fallback: string) {
    if (state === "unresolved") {
      state = "failed";
      try {
        binding = env.BUCKET;
        state = "resolved";
      } catch (error) {
        failureCode = knownVideoManifestErrorCode(error);
      }
    }
    if (state === "failed") throw new Error(failureCode ?? fallback);
    return binding;
  }
  return {
    async read() {
      try {
        const bucket = resolveBucket("public_visibility_manifest_read_failed");
        if (!bucket) {
          const mode = resolvePublicVisibilityGuardMode(env.PUBLIC_VISIBILITY_GUARD_MODE);
          if (mode === "enforce") {
            throw new Error("public_visibility_manifest_bucket_missing");
          }
          if (mode === "observe") {
            try {
              console.warn(JSON.stringify({
                service: "public-visibility-guard",
                mode,
                result: "manifest_bucket_missing",
              }));
            } catch { /* telemetry must not change observe-mode behavior */ }
          }
          return {
            manifest: emptyPublicVisibilityBlockedEntitiesManifest(Math.floor(Date.now() / 1000)),
            etag: null,
          };
        }
        return await readVisibilityManifestObject(videoManifestReadPort(bucket as unknown as VisibilityManifestBucket));
      } catch (error) {
        throw safeVideoManifestError(error, "public_visibility_manifest_read_failed");
      }
    },
    async write(manifest, options) {
      try {
        const bucket = resolveBucket("public_visibility_manifest_put_failed");
        if (!bucket) throw new Error("public_visibility_manifest_bucket_missing");
        // Match CURRENT: an explicitly present undefined is create-if-absent,
        // not an unconditional overwrite of another writer's R2 fence.
        const hasConditionalOption =
          options != null && Object.prototype.hasOwnProperty.call(options, "ifMatchEtag");
        const ifMatchEtag = hasConditionalOption ? options?.ifMatchEtag ?? null : undefined;
        // Older shared-core versions treat a falsy ETag as unconditional PUT.
        // Validate the explicit condition before handing it to either version.
        if (ifMatchEtag != null &&
            (typeof ifMatchEtag !== "string" || ifMatchEtag.trim().length === 0)) {
          throw new Error("public_visibility_manifest_precondition_failed");
        }
        const manifestBucket = bucket as unknown as VisibilityManifestBucket;
        await putVisibilityManifestWithCas(
          {
            ...videoManifestReadPort(manifestBucket),
            put: async (key, body, putOptions) => {
              const receipt = await manifestBucket.put(key, body, putOptions);
              // A native R2 conditional conflict resolves to null. Only a
              // positively acknowledged R2Object with a usable ETag establishes
              // a successful fence write; malformed receipts are not conflicts.
              if (receipt === null) return null;
              if (typeof receipt !== "object" || Array.isArray(receipt)) {
                throw new Error("public_visibility_manifest_put_failed");
              }
              const etag = (receipt as { etag?: unknown }).etag;
              if (typeof etag !== "string" || etag.trim().length === 0) {
                throw new Error("public_visibility_manifest_put_failed");
              }
              // Match MIG-0662: return only the captured acknowledgement,
              // not the provider object, across the async adapter boundary.
              return { etag };
            },
          },
          manifest,
          ifMatchEtag,
          options?.mutateOnConflict,
        );
      } catch (error) {
        throw safeVideoManifestError(error, "public_visibility_manifest_put_failed");
      }
    },
  };
}

/**
 * Hono adapter for the framework-neutral video visibility transition core.
 * It intentionally sends no Queue wake (D-13-41); the existing fast-jobs
 * recovery cron drains notification_outbox. No Next APIs or ambient env reads.
 */
export function createVideoVisibilityTransitionHost(
  c: HostContext,
  options: VideoVisibilityHostOptions = {},
): VideoVisibilityTransitionHost {
  const cacheHost = {
    dropIsolateEntry: options.dropIsolateEntry ?? (() => undefined),
    readEdgeCache: (): EdgeCachePort =>
      options.edgeCache ?? {
        delete: (url) => (caches as unknown as { default: EdgeCachePort }).default.delete(url),
      },
  };
  const notificationEnv = {
    NEXT_PUBLIC_SITE_URL: c.env.NEXT_PUBLIC_SITE_URL,
    // Keep CURRENT's production loopback rejection. The Hono host has no
    // ambient NODE_ENV contract; only the explicit local-preview binding
    // permits the same local origins as its write-origin guard.
    NODE_ENV: c.env.FLAMENODE_LOCAL_PREVIEW === "1" ? "development" : "production",
  };

  return {
    manifest: createManifestHost(c.env),
    rethrowFrameworkControl: () => undefined,
    publicCacheKeys: {
      // Match the audit restore host: a retained key receipt belongs to this host.
      staticObjectKeys: [...VIDEO_VISIBILITY_STATIC_OBJECT_KEYS],
      userMaxPages: VIDEO_VISIBILITY_USER_MAX_PAGES,
      eventObjectKeys: videoVisibilityEventObjectKeys,
    },
    buildNotificationBatch: (db: ServerCoreDb, args) =>
      buildVideoStatusChangeNotificationBatch(db, args, {
        buildVideoApprovedNotification: (input) =>
          buildVideoApprovedNotification(input, notificationEnv),
        buildVideoVisibilityChangedNotification: (input) =>
          buildVideoVisibilityChangedNotification(input, notificationEnv),
      }),
    invalidateEventExportCaches: async (eventIds) => {
      const keys = [...new Set(eventIds)]
        .filter(Boolean)
        .flatMap((eventId) =>
          (["v5", "legacy"] as const).flatMap((format) =>
            EVENT_EXPORT_REFRESH_MINUTES.map((minutes) =>
              eventExportPayloadCacheKey(eventId, format, minutes),
            ),
          ),
        );
      if (keys.length > 0) await deletePublicJsonCaches(keys, cacheHost);
    },
    deletePublicJsonCaches: (keys) => deletePublicJsonCaches(keys, cacheHost),
    wakeNotificationQueueAfterCommit: async () => undefined,
  };
}
