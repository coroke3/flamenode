/**
 * MIG-0652 U02 — Event visibility precommit / D1 mutation boundary for Hono.
 *
 * CURRENT: src/lib/actions/event-admin.ts#updateEvent and #deleteEvent.
 * This helper never reads D1, calls a Queue, or performs post-commit effects.
 * A caller MUST supply its audited, atomic D1 mutation in \`commit\`, and its
 * existing D1-aware fence compensation in \`compensateOnFailure\`.
 */
import type { VisibilityFenceHost } from "@flamenode/server-core/visibility/manifestHost";
import type {
  PublicVisibilityBlockedEntitiesManifest,
  PublicVisibilityBlockedEntity,
} from "@flamenode/server-core/visibility/manifestCore";
import { preCommitEventVisibilityTransition } from "@flamenode/server-core/visibility/eventTransition";

/**
 * Guarantee a committed visibility-changing event write never starts before
 * the R2 block is acknowledged and independently re-read by server-core.
 *
 * If the R2 precommit or the D1 transaction fails after a possible owned write,
 * attempt CURRENT's D1-aware compensation. Even a failed rollback preserves
 * the original error for the request handler.
 * A null fence token is a no-op boundary (same-status update / safe create).
 */
export async function runEventWriteBehindVisibilityFence<T>(args: {
  eventId: string;
  fenceToken: string | null;
  reason?: string | null;
  visibilityHost: VisibilityFenceHost;
  commit: () => Promise<T>;
  /** The token already belongs to the authoritative D1 fence. */
  reusesFenceToken?: boolean;
  compensateOnFailure: (host: VisibilityFenceHost) => Promise<void>;
}): Promise<T> {
  if (!args.fenceToken) {
    return args.commit();
  }

  const fenceToken = args.fenceToken;

  const targetEntries = (manifest: PublicVisibilityBlockedEntitiesManifest) =>
    manifest.entities.filter((entry) =>
      entry.entity_type === "event" && entry.entity_id === args.eventId
    );
  const ownershipError = () => new Error("public_visibility_fence_token_mismatch");
  const ownershipChanged = ownershipError();
  const hasWrittenBlock = (
    entries: PublicVisibilityBlockedEntity[],
    expected: PublicVisibilityBlockedEntity,
  ) => {
    const current = entries[0];
    return entries.length === 1 && current.fence_token === expected.fence_token &&
      current.blocked_at === expected.blocked_at &&
      (current.reason ?? null) === (expected.reason ?? null);
  };
  let observedExistingBlock = false;
  let attemptedBlock: PublicVisibilityBlockedEntity | undefined;

  const guardedHost: VisibilityFenceHost = {
    manifest: {
      read: async () => {
        const snapshot = await args.visibilityHost.manifest.read();
        const entries = targetEntries(snapshot.manifest);
        if (entries.length > 1 || (entries[0] && entries[0].fence_token !== fenceToken)) {
          throw ownershipError();
        }
        if (attemptedBlock && !hasWrittenBlock(entries, attemptedBlock)) {
          throw ownershipError();
        }
        if (entries[0] && !attemptedBlock) {
          if (!args.reusesFenceToken) throw ownershipError();
          observedExistingBlock = true;
        }
        return snapshot;
      },
      write: async (manifest, options) => {
        // An existing, authoritative same-token block already satisfies the
        // fence. Preserve its metadata and let the planner independently confirm it.
        if (observedExistingBlock) return;
        attemptedBlock = targetEntries(manifest)[0];
        const retry = options?.mutateOnConflict;
        await args.visibilityHost.manifest.write(manifest, {
          ...options,
          mutateOnConflict: retry && ((latest) => {
            const entries = targetEntries(latest);
            if (entries.length !== 0) {
              // A failed PUT receipt may follow a committed write. Retain only
              // our exact candidate for D1-aware compensation, never overwrite.
              if (!attemptedBlock || !hasWrittenBlock(entries, attemptedBlock)) {
                attemptedBlock = undefined;
              }
              throw ownershipError();
            }
            const replacement = retry(latest);
            attemptedBlock = targetEntries(replacement)[0];
            return replacement;
          }),
        });
      },
    },
  };

  const compensateBestEffort = async (): Promise<void> => {
    const ownedBlock = attemptedBlock;
    // A read-only denial or a reused D1 token has no owned R2 change to undo.
    if (!ownedBlock || args.reusesFenceToken) return;
    try {
      await args.compensateOnFailure({
        manifest: {
          read: async () => {
            const snapshot = await args.visibilityHost.manifest.read();
            // Revalidate the exact written entry on every retry. Sharing a
            // token does not make another writer's later metadata our lease.
            if (!hasWrittenBlock(targetEntries(snapshot.manifest), ownedBlock)) {
              throw ownershipChanged;
            }
            return snapshot;
          },
          write: (manifest, options) => {
            const retry = options?.mutateOnConflict;
            return args.visibilityHost.manifest.write(manifest, {
              ...options,
              mutateOnConflict: retry && ((latest) => {
                if (!hasWrittenBlock(targetEntries(latest), ownedBlock)) {
                  throw ownershipChanged;
                }
                return retry(latest);
              }),
            });
          },
        },
      });
    } catch (error) {
      if (error === ownershipChanged) return;
      // Never log provider messages, credentials or the user-supplied event ID.
      // A diagnostic sink is also best-effort and must not replace the original failure.
      try {
        console.warn("[MIG-0652] event visibility compensation failed");
      } catch {
        // Preserve the precommit/D1 error even when the logging provider is unavailable.
      }
    }
  };

  try {
    await preCommitEventVisibilityTransition(
      {
        eventId: args.eventId,
        fenceToken,
        reason: args.reason ?? null,
      },
      guardedHost,
    );
  } catch (error) {
    // A PUT may have succeeded before its verification read failed.
    await compensateBestEffort();
    throw error;
  }

  try {
    return await args.commit();
  } catch (error) {
    await compensateBestEffort();
    throw error;
  }
}
