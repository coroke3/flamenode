// MIG-0662 / D-16-1 provisional until MIG-0603 (#523) merges.
// SA-011 route exists only in this unmerged Draft; do not deploy until U04 and security review.
import type { Context } from "hono";
import type { AppEnv } from "../env.ts";
import type { AuditRestoreHost } from "@flamenode/server-core/audit/restore";
import { cancelR2BodyBestEffort } from "@flamenode/server-core/r2Body";
import { RANDOM_VIDEO_POOL_OBJECT_KEY } from "@flamenode/server-core/publicData/randomVideoPoolCore";
import { YOUTUBE_RELATED_BLOCKLIST_OBJECT_KEY } from "@flamenode/server-core/publicData/staticYoutubeRelatedBlocklistCore";
import { deletePublicJsonCaches } from "@flamenode/server-core/publicCache/delete";
import {
  EVENT_EXPORT_REFRESH_MINUTES,
  eventExportPayloadCacheKey,
} from "@flamenode/server-core/publicCache/eventExportKeys";
import {
  eventBaseObjectKey,
  eventComposedObjectKey,
  eventReleaseObjectKey,
  eventSlotsObjectKey,
} from "@flamenode/server-core/publicData/eventDetailCore";
import {
  emptyPublicVisibilityBlockedEntitiesManifest,
  PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES,
  resolvePublicVisibilityGuardMode,
} from "@flamenode/server-core/visibility/manifestCore";
import {
  putVisibilityManifestWithCas,
  readVisibilityManifestObject,
} from "@flamenode/server-core/visibility/manifestR2";

// #717 defense in depth for this *candidate Hono host only*.
// R2 and JSON parsing exceptions can contain provider URLs, tokens, or raw
// response bodies. The shared core currently prints compensation exceptions.
// Keep only known literal domain codes and reconstruct a fresh Error, never
// the original exception/stack/cause. The CURRENT/shared-core logger still
// requires its own owner-scoped fix in PR #679 before release.
const SAFE_MANIFEST_ERROR_CODES = new Set([
  "public_visibility_manifest_bucket_missing",
  "public_visibility_manifest_too_large",
  "public_visibility_manifest_malformed",
  "public_visibility_manifest_precondition_failed",
  "public_visibility_fence_token_mismatch",
]);

function safeAuditManifestError(error: unknown, fallback: string): Error {
  // Provider Error.message can itself be a throwing getter or Proxy trap.
  // Even reading it must never let an untrusted nested exception escape into
  // shared restore-core compensation logs or Hono's error handler.
  let message: string | null = null;
  try {
    const raw = error instanceof Error ? error.message : null;
    if (typeof raw === "string") message = raw;
  } catch {
    // Keep the fixed fallback without preserving the provider error/cause.
  }
  return new Error(message && SAFE_MANIFEST_ERROR_CODES.has(message) ? message : fallback);
}

// A malformed runtime binding can throw before the R2 read/put begins.
// Never let a binding getter's provider error enter shared restore-core logs.
function createAuditManifestBucketReader(c: Context<AppEnv>) {
  let state: "unresolved" | "resolved" | "failed" = "unresolved";
  let binding: R2Bucket | undefined;
  return (fallback: string): R2Bucket | undefined => {
    if (state === "unresolved") {
      // Resolve lazily, once per restore host. Even an absent binding or a
      // failed lookup must not be replaced by a different provider during
      // CAS retry or compensation. Never retain the provider's exception.
      state = "failed";
      try {
        binding = c.env?.BUCKET;
        state = "resolved";
      } catch {
        // Retain only the failed state, not the original error or cause.
      }
    }
    if (state === "failed") throw new Error(fallback);
    return binding;
  };
}

// A failed native text() may leave the GET body unread or partially consumed.
// Cleanup is best effort, including throwing body/cancel getters; the
// original read failure must win and be sanitized by the caller.
function releaseFailedAuditManifestRead(object: R2ObjectBody): void {
  // A provider body cancellation may never settle. Initiate it once and
  // contain cleanup failures without delaying the original fail-closed result.
  // This is not evidence that disposal has completed.
  try { void cancelR2BodyBestEffort(object).catch(() => undefined); } catch { /* best effort */ }
}

// Native R2 size is a raw-byte count, not a re-encoded text count.
// Allocate at most the admitted size; read chunks before UTF-8 decoding.
// The caller owns the reader until this helper releases it.
// Inspect actual typed-array slots rather than spoofable prototype/own fields.
// Native Uint8Array, Buffer and cross-realm byte views retain their byte length.
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteChunkTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const byteChunkLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;

async function readAuditManifestRawText(reader: ReadableStreamDefaultReader<Uint8Array>, size: number | undefined): Promise<string> {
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
    return AUDIT_RESTORE_HOST_UTF8_DECODER.decode(bytes.subarray(0, received));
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
function auditManifestTextFits(text: string): boolean {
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

// A real R2 GET returns null only for absence. An existing object without
// a usable ETag must not masquerade as a first-create snapshot. Validate
// before consuming its body, and reuse this port for every CAS reread.
// Capture the ETag exactly once; native R2 fields may be prototype getters.
function auditManifestReadPort(bucket: R2Bucket) {
  return {
    get: async (key: string) => {
      const object = await bucket.get(key);
      if (object === null) return null;
      if (typeof object !== "object" || Array.isArray(object)) {
        throw new Error("public_visibility_manifest_precondition_failed");
      }
      try {
        const etag = object.etag;
        if (typeof etag !== "string" || etag.trim().length === 0) {
          throw new Error("public_visibility_manifest_precondition_failed");
        }
        // The shared reader checks size several times. Bind those checks
        // to one native metadata receipt, not a changing accessor. Only
        // missing size retains the legacy adapter's post-read byte check.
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
              // Native R2ObjectBody exposes arrayBuffer and a byte stream.
              // Do not call arrayBuffer(): a contradictory size must not
              // force an unbounded allocation. Even if size is absent,
              // stream-capable objects must remain inside the raw read budget.
              // Keep the existing text-only adapter path.
              if (typeof object.arrayBuffer === "function") {
                const body = object.body;
                if (!(body instanceof ReadableStream)) {
                  throw new Error("public_visibility_manifest_malformed");
                }
                const reader = body.getReader();
                readerOwnsCleanup = true;
                // Only a known-size, byte-exact native receipt satisfies
                // CURRENT's metadata contract. Without size, the shared
                // reader still checks the decoded byte ceiling.
                text = await readAuditManifestRawText(reader, size);
                if (size !== undefined) return text;
              } else {
                text = await object.text();
              }
              if (typeof text !== "string") {
                throw new Error("public_visibility_manifest_malformed");
              }
              // Known-size native streams returned above after exact raw-byte
              // proof. Other receipts keep the decoded UTF-8 ceiling. Reject
              // locally before the shared reader can allocate an oversized
              // encoding, and use the existing best-effort failure cleanup.
              if (!auditManifestTextFits(text)) {
                throw new Error("public_visibility_manifest_too_large");
              }
              return text;
            } catch (error) {
              if (!readerOwnsCleanup) releaseFailedAuditManifestRead(object);
              throw error;
            }
          },
        };
      } catch (error) {
        // Preserve the original fixed/sanitized error even if a malformed
        // provider's body or cancel accessor throws during cleanup.
        releaseFailedAuditManifestRead(object);
        throw error;
      }
    },
  };
}

// Capture the acknowledgement ETag once, just like the GET port. The
// shared loop needs only success/null, never a second provider property read.
function validateAuditManifestPutReceipt(receipt: R2Object | null): { etag: string } | null {
  if (receipt === null) return null;
  if (typeof receipt !== "object" || Array.isArray(receipt)) {
    throw new Error("public_visibility_manifest_put_failed");
  }
  const etag = receipt.etag;
  if (typeof etag !== "string" || etag.trim().length === 0) {
    throw new Error("public_visibility_manifest_put_failed");
  }
  // Do not return the provider object from the async PUT adapter: promise
  // resolution would inspect its then property again after validation.
  // The shared CAS loop only needs an object/null acknowledgement.
  return { etag };
}

// Matches CURRENT nextVideoPublicCacheKeyHost. Shared producer keys are
// imported to avoid silent drift. U04 replaces this provisional list with
// MIG-0603's reviewed shared host before route activation.
const STATIC_CACHE_KEYS = [
  RANDOM_VIDEO_POOL_OBJECT_KEY,
  YOUTUBE_RELATED_BLOCKLIST_OBJECT_KEY,
  "top/sections/recommended.v1.json",
  "top/sections/latest.v1.json",
  "top/sections/nostalgic.v1.json",
  "top/sections/stats.v1.json",
] as const;
// CURRENT src/lib/publicData/staticUserProfileCore.ts:STATIC_USER_MAX_PAGES.
const USER_MAX_PAGES = 5;

// Hono has no Next isolate-local public JSON cache. Invalidation still uses
// the same Cache API key identity as CURRENT, with fail-soft Cache API deletion.
async function deleteCachedKeys(keys: readonly string[]): Promise<void> {
  await deletePublicJsonCaches(keys, {
    dropIsolateEntry: () => {},
    readEdgeCache: () => (caches as unknown as { default: Cache }).default,
  });
}

export function createAuditRestoreHost(c: Context<AppEnv>): AuditRestoreHost {
  const readBucket = createAuditManifestBucketReader(c);
  return {
    manifest: {
      read: async () => {
        const bucket = readBucket("public_visibility_manifest_read_failed");
        if (!bucket) {
          // Do not reflect a failing environment/guard-mode getter either.
          let mode: ReturnType<typeof resolvePublicVisibilityGuardMode>;
          try {
            mode = resolvePublicVisibilityGuardMode(c.env?.PUBLIC_VISIBILITY_GUARD_MODE);
          } catch {
            throw new Error("public_visibility_manifest_read_failed");
          }
          if (mode === "enforce") {
            throw new Error("public_visibility_manifest_bucket_missing");
          }
          // CURRENT publicVisibilityManifest.ts logs only the telemetry outcome,
          // never an R2 key, user input or provider exception.
          if (mode === "observe") {
            // Missing-manifest telemetry is best-effort. A broken diagnostic
            // sink must not turn observe mode into a failed manifest read.
            try {
              console.warn(JSON.stringify({
                service: "public-visibility-guard",
                mode,
                result: "manifest_bucket_missing",
              }));
            } catch {
              // Keep the CURRENT observe-mode fallback even when logging fails.
            }
          }
          return {
            manifest: emptyPublicVisibilityBlockedEntitiesManifest(Math.floor(Date.now() / 1000)),
            etag: null,
          };
        }
        try {
          return await readVisibilityManifestObject(auditManifestReadPort(bucket));
        } catch (error) {
          throw safeAuditManifestError(error, "public_visibility_manifest_read_failed");
        }
      },
      write: async (manifest, options) => {
        const bucket = readBucket("public_visibility_manifest_put_failed");
        if (!bucket) throw new Error("public_visibility_manifest_bucket_missing");
        try {
          // A malformed options accessor or Proxy trap must not bypass #717
          // redaction before reaching the R2 CAS provider.
          const conditional = options != null && Object.prototype.hasOwnProperty.call(options, "ifMatchEtag");
          const ifMatchEtag = conditional ? options.ifMatchEtag ?? null : undefined;
          // Shared manifestR2 currently treats an empty-string condition as
          // falsy and would PUT unconditionally, bypassing the existing R2
          // fence token's compare-and-swap. An observed R2 object must never
          // be overwritten without a nonblank ETag precondition. Reject
          // malformed runtime options too (the TypeScript caller is trusted,
          // but an untrusted binding/provider may return a malformed ETag).
          if (
            ifMatchEtag != null &&
            (typeof ifMatchEtag !== "string" || ifMatchEtag.trim().length === 0)
          ) {
            throw new Error("public_visibility_manifest_precondition_failed");
          }
          await putVisibilityManifestWithCas(
            {
              ...auditManifestReadPort(bucket),
              put: async (key, value, putOptions) => {
                // The shared CAS loop may replace the original condition
                // with an ETag obtained from a subsequent provider GET.
                // Recheck the actual outgoing match condition on every
                // attempt, not just the caller's first condition.
                const onlyIf = putOptions?.onlyIf;
                if (onlyIf !== undefined && !(onlyIf instanceof Headers)) {
                  const etag = onlyIf.etagMatches;
                  if (typeof etag !== "string" || etag.trim().length === 0) {
                    throw new Error("public_visibility_manifest_precondition_failed");
                  }
                }
                const receipt = await bucket.put(key, value, putOptions);
                // The native R2 contract is R2Object on success, null for a
                // lost conditional write. The shared helper treats every
                // non-null result as success; malformed adapter receipts must
                // not accidentally authorize continuation into the D1 phase.
                return validateAuditManifestPutReceipt(receipt);
              },
            },
            manifest,
            ifMatchEtag,
            options?.mutateOnConflict,
          );
        } catch (error) {
          throw safeAuditManifestError(error, "public_visibility_manifest_put_failed");
        }
      },
    },
    publicCacheKeys: {
      // Give each provisional host its own array. A caller retaining or
      // modifying its key receipt must not affect later restores.
      staticObjectKeys: [...STATIC_CACHE_KEYS],
      userMaxPages: USER_MAX_PAGES,
      eventObjectKeys: (eventId) => [
        eventComposedObjectKey(eventId),
        eventBaseObjectKey(eventId),
        eventSlotsObjectKey(eventId),
        eventReleaseObjectKey(eventId),
      ],
    },
    deletePublicJsonCaches: deleteCachedKeys,
    invalidateEventExportCache: async (eventId) => {
      const keys = (["v5", "legacy"] as const).flatMap((format) =>
        EVENT_EXPORT_REFRESH_MINUTES.map((minutes) =>
          eventExportPayloadCacheKey(eventId, format, minutes),
        ),
      );
      await deleteCachedKeys(keys);
    },
    // D-13-41: Hono has no Queue producer binding. Mutation already persists
    // D1 queue records; a post-commit wake must not be invented here.
    loadQueueWakeHost: async () => ({
      readEnv: () => null,
      readWaitUntil: () => null,
      readKv: () => null,
    }),
  };
}

const AUDIT_RESTORE_HOST_UTF8_DECODER = new TextDecoder();
