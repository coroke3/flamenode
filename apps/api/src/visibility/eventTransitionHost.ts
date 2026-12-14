/**
 * MIG-0652 U02 — Hono Event visibility-fence host (not a mounted route).
 * CURRENT: src/lib/publicData/visibilityManifestHost.ts.
 *
 * The R2 binding belongs to the request, never to ambient getEnv().
 * Every event transition precommit and compensation operation in server-core
 * receives this same host. Missing R2 cannot turn a private/renamed event
 * public by silently skipping the manifest fence.
 */
import type { Bindings } from "../env.ts";
import type { VisibilityFenceHost } from "@flamenode/server-core/visibility/manifestHost";
import {
  readVisibilityManifestObject,
  putVisibilityManifestWithCas,
} from "@flamenode/server-core/visibility/manifestR2";

export const EVENT_VISIBILITY_MANIFEST_MISSING_BUCKET =
  "public_visibility_manifest_bucket_missing";

/** The transition host is built per request; do not cache it across Workers. */
export function createEventVisibilityFenceHost(
  env: Pick<Bindings, "BUCKET">,
): VisibilityFenceHost {
  let bucketResolved = false;
  let bucket: R2Bucket | undefined;
  function requireBucket(): R2Bucket {
    if (!bucketResolved) {
      bucketResolved = true;
      try {
        bucket = env.BUCKET;
      } catch {
        throw new Error(EVENT_VISIBILITY_MANIFEST_MISSING_BUCKET);
      }
    }
    if (!bucket) throw new Error(EVENT_VISIBILITY_MANIFEST_MISSING_BUCKET);
    return bucket;
  }
  return {
    manifest: {
      // Unlike a public read in observe mode, a mutation must always fail
      // closed when R2 is unavailable: it cannot safely commit D1 first.
      // Keep binding-resolution errors inside the Promise contract.
      read: async () => readVisibilityManifestObject(requireBucket()),
      write: async (manifest, options) => {
        // All event precommit/rollback paths use read + ETag CAS. Never
        // permit an unconditional PUT to clobber another operator's fence.
        if (!options || !Object.prototype.hasOwnProperty.call(options, "ifMatchEtag")) {
          throw new Error("public_visibility_manifest_cas_required");
        }
        const etag = options.ifMatchEtag;
        if (etag !== null && (typeof etag !== "string" || etag.trim().length === 0)) {
          throw new Error("public_visibility_manifest_precondition_failed");
        }

        const binding = requireBucket();
        const replan = options.mutateOnConflict;
        const preconditionFailed = new Error("public_visibility_manifest_precondition_failed");
        let stop: { error: unknown } | null = null;
        return putVisibilityManifestWithCas({
          get: (key) => binding.get(key),
          put: async (key, value, putOptions) => {
            if (stop) throw stop.error;
            // Only a definitively rejected CAS and a successful fresh plan may
            // issue another provider PUT. A thrown or malformed receipt may
            // already have changed R2. Let the caller reconcile ownership.
            stop = { error: preconditionFailed };
            try {
              const receipt = await binding.put(key, value, putOptions);
              if (receipt === null) {
                // Compensation supplies its own re-read and no mutator.
                if (!replan) throw preconditionFailed;
              } else if (typeof receipt !== "object" || Array.isArray(receipt)) {
                throw new Error("public_visibility_manifest_put_failed");
              }
              return receipt;
            } catch (error) {
              stop = { error };
              throw error;
            }
          },
        }, manifest, etag, replan && ((latest) => {
          try {
            const replacement = replan(latest);
            stop = null;
            return replacement;
          } catch (error) {
            stop = { error };
            throw error;
          }
        }));
      },
    },
  };
}
