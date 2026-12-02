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
            try {
              const text = await object.text();
              if (typeof text !== "string") {
                throw new Error("public_visibility_manifest_malformed");
              }
              // The shared reader trusts a supplied size and skips its
              // decoded-body cap. A contradictory receipt must not bypass it.
              // At most three UTF-8 bytes per UTF-16 code unit; avoid encoding
              // the small common case and the obviously oversized case.
              // With no size the shared reader already checks actual bytes.
              if (size !== undefined && (
                text.length > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES ||
                (text.length * 3 > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES &&
                  new TextEncoder().encode(text).byteLength > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES)
              )) {
                throw new Error("public_visibility_manifest_too_large");
              }
              return text;
            } catch (error) {
              cleanup();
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

function safeVideoManifestError(error: unknown, fallback: string): Error {
  let message: string | null = null;
  try {
    const raw = error instanceof Error ? error.message : null;
    if (typeof raw === "string") message = raw;
  } catch { /* untrusted provider accessor */ }
  return new Error(message && SAFE_VIDEO_MANIFEST_ERROR_CODES.has(message) ? message : fallback);
}

function createManifestHost(env: AppEnv["Bindings"]): VisibilityManifestHost {
  return {
    async read() {
      try {
        const bucket = env.BUCKET;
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
        const bucket = env.BUCKET;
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
              return receipt;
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
      staticObjectKeys: VIDEO_VISIBILITY_STATIC_OBJECT_KEYS,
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
