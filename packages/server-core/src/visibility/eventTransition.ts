import { eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { events } from "@flamenode/db/schema";
import { planEventVisibilityFence } from "@flamenode/domain/event";
import type { ServerCoreDb } from "../db.ts";
import { generateId } from "../id.ts";
import { logStuckPublicVisibilityFenceCandidate } from "./compensationLog.ts";
import { getPublicVisibilityFence, type PublicVisibilityFenceRow } from "./fenceStore.ts";
import { buildPublicVisibilityFenceUpsertStatement } from "./fenceTransition.ts";
import type { VisibilityFenceHost } from "./manifestHost.ts";
import {
  isEntityBlockedInManifest,
  releaseBlockedEntityInManifest,
  upsertBlockedEntityInManifest,
  type PublicVisibilityBlockedEntity,
  type PublicVisibilityBlockedEntitiesManifest,
} from "./manifestCore.ts";

type EventVisibilityStatus = typeof events.$inferSelect["visibility_status"];

export type EventVisibilityTransitionPlan = {
  mutationStatements: BatchItem<"sqlite">[];
  expectedMutationChanges: (number | null)[];
  fenceToken: string | null;
  depublicizedFromPublic: boolean;
};

export type EventVisibilityFenceRenamePrecommit = {
  oldEventId: string;
  newEventId: string;
  fenceToken: string;
  previousOldEntry: PublicVisibilityBlockedEntity | null;
  /** Exact new-ID R2 entry produced by the successful CAS write. Never
   * compensate a later same-token update as if it were this copy. */
  writtenNewEntry: PublicVisibilityBlockedEntity;
};

/**
 * Event ID を変更した後も、旧 ID に残った R2 artifact を公開しないための
 * tombstone pre-commit。旧 ID は D1 から消えるため、D1 fence の有無だけでは
 * public loader を止められない。成功後は旧 URL を再利用しても古い payload を
 * 返さないよう block を残し、D1 が rollback した場合だけ元の entry を戻す。
 */
export type EventVisibilityRenameTombstonePrecommit = {
  eventId: string;
  fenceToken: string;
  previousEntry: PublicVisibilityBlockedEntity | null;
  /** R2 tombstone confirmed after CAS. Compensation must not erase a newer
   * same-token update to the old ID's block metadata. */
  writtenEntry: PublicVisibilityBlockedEntity;
};

function logEventVisibilityCompensationFailure(
  flow: string,
  eventId: string,
  fenceToken: string,
  error: unknown,
): void {
  logStuckPublicVisibilityFenceCandidate({
    flow,
    entityType: "event",
    entityId: eventId,
    fenceToken,
    error,
  });
}

/**
 * イベントの公開状態変更に伴うフェンス行を、イベント本体と同じ D1 batch
 * に追加する。再公開時も一度 blocked として manifest に載せ、event artifact
 * の生成が完了するまで古い成果物を公開しない。
 */
export async function planEventVisibilityTransition(input: {
  db: ServerCoreDb;
  eventId: string;
  previousStatus: EventVisibilityStatus;
  nextStatus: EventVisibilityStatus;
  actorUserId: string;
  reason?: string | null;
  now: number;
  /** A fence read atomically with the event before-image, or null for an observed absence. */
  observedFence?: Pick<PublicVisibilityFenceRow, "fence_token" | "state"> | null;
}): Promise<EventVisibilityTransitionPlan> {
  const fence = planEventVisibilityFence(input);
  if (!fence) {
    return {
      mutationStatements: [],
      expectedMutationChanges: [],
      fenceToken: null,
      depublicizedFromPublic: false,
    };
  }

  // Existing blocked/release_pending D1 fence already owns the R2 manifest
  // token. Reuse it or the precommit's foreign-token protection would also
  // reject a legitimate private -> public transition after a prior block.
  const existing = input.observedFence === undefined
    ? await getPublicVisibilityFence(input.db, "event", input.eventId)
    : input.observedFence;
  const reusableToken = existing &&
    (existing.state === "blocked" || existing.state === "release_pending")
    ? existing.fence_token : null;
  const fenceToken = reusableToken || generateId("vf");
  const { state, depublicizedFromPublic } = fence;

  return {
    mutationStatements: [
      buildPublicVisibilityFenceUpsertStatement(input.db, {
        entityType: "event",
        entityId: input.eventId,
        fenceToken,
        observedFence: existing
          ? { fenceToken: existing.fence_token, state: existing.state }
          : null,
        state,
        reason: input.reason,
        actorUserId: input.actorUserId,
        now: input.now,
      }),
    ],
    expectedMutationChanges: [1],
    fenceToken,
    depublicizedFromPublic,
  };
}

/** D1 のイベント更新前に R2 の公開 manifest を block する。 */
export async function preCommitEventVisibilityTransition(
  input: {
    eventId: string;
    fenceToken: string;
    reason?: string | null;
  },
  host: VisibilityFenceHost,
): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const { manifest, etag } = await host.manifest.read();
  // The first CAS write can succeed without invoking mutateOnConflict. Guard
  // its initial snapshot too, or a later D1 rollback may release a prior
  // writer's block after overwriting that writer's manifest token.
  if (manifest.entities.some(
    (entry) => entry.entity_type === "event" &&
      entry.entity_id === input.eventId && entry.fence_token !== input.fenceToken,
  )) {
    throw new Error("public_visibility_fence_token_mismatch");
  }
  const updated = upsertBlockedEntityInManifest(
    manifest,
    {
      entity_type: "event",
      entity_id: input.eventId,
      fence_token: input.fenceToken,
      blocked_at: now,
      reason: input.reason ?? null,
    },
    now,
  );
  await host.manifest.write(updated, {
    ifMatchEtag: etag,
    mutateOnConflict: (latest) => {
      if (latest.entities.some(
        (entry) => entry.entity_type === "event" &&
          entry.entity_id === input.eventId && entry.fence_token !== input.fenceToken,
      )) {
        throw new Error("public_visibility_fence_token_mismatch");
      }
      return upsertBlockedEntityInManifest(
        latest,
        {
          entity_type: "event",
          entity_id: input.eventId,
          fence_token: input.fenceToken,
          blocked_at: Math.floor(Date.now() / 1000),
          reason: input.reason ?? null,
        },
        Math.floor(Date.now() / 1000),
      );
    },
  });

  const { manifest: confirmed } =
    await host.manifest.read();
  if (
    !isEntityBlockedInManifest(confirmed, "event", input.eventId) ||
    !confirmed.entities.some(
      (entry) =>
        entry.entity_type === "event" &&
        entry.entity_id === input.eventId &&
        entry.fence_token === input.fenceToken,
    ) ||
    confirmed.entities.some(
      (entry) => entry.entity_type === "event" &&
        entry.entity_id === input.eventId && entry.fence_token !== input.fenceToken,
    )
  ) {
    throw new Error("public_visibility_fence_token_mismatch");
  }
}

/**
 * event ID rename は D1 の fence 主キーも移動するため、blocked / release_pending
 * の R2 manifest entry も同じ token で移動してから D1 を更新する。これを省くと
 * release worker が新 ID の entry を見つけられず、release_pending が永続化する。
 */
export async function preCommitEventVisibilityFenceRename(
  input: {
    oldEventId: string;
    newEventId: string;
    fenceToken: string;
    reason?: string | null;
  },
  host: VisibilityFenceHost,
): Promise<EventVisibilityFenceRenamePrecommit> {
  const now = Math.floor(Date.now() / 1000);
  const { manifest, etag } = await host.manifest.read();
  // The destination must be unclaimed before we copy a blocked source.
  // Even an existing destination with the SAME token is not our copy: erasing
  // it on D1 rollback could expose a pre-existing block. The caller's target
  // tombstone reuse precommit must release its R2 owner before this stage.
  // Check the first GET and every ETag-CAS retry, not only foreign tokens.
  const hasUnsafeRenameOwnership = (snapshot: PublicVisibilityBlockedEntitiesManifest) =>
    snapshot.entities.some(
      (entry) => entry.entity_type === "event" &&
        ((entry.entity_id === input.oldEventId &&
          entry.fence_token !== input.fenceToken) ||
          entry.entity_id === input.newEventId),
    );
  // After our CAS has written the destination, its presence is expected.
  // Confirmation must still reject foreign token duplicates at either ID.
  const hasForeignRenameToken = (snapshot: PublicVisibilityBlockedEntitiesManifest) =>
    snapshot.entities.some(
      (entry) => entry.entity_type === "event" &&
        (entry.entity_id === input.oldEventId || entry.entity_id === input.newEventId) &&
        entry.fence_token !== input.fenceToken,
    );
  // The successful CAS retry may have observed a newer same-owner snapshot.
  // Compensation must restore that snapshot, not the stale initial GET.
  let previousOldEntry =
    manifest.entities.find(
      (entry) =>
        entry.entity_type === "event" && entry.entity_id === input.oldEventId,
    ) ?? null;
  if (hasUnsafeRenameOwnership(manifest)) {
    throw new Error("public_visibility_fence_token_mismatch");
  }

  // Keep the old entry during this first write. The caller subsequently
  // replaces it with an old-ID tombstone, but retaining it here closes the
  // crash window between the fence-copy and that tombstone write.
  const withoutNewEventId = {
    ...manifest,
    entities: manifest.entities.filter(
      (entry) =>
        !(
          entry.entity_type === "event" &&
          entry.entity_id === input.newEventId
        ),
    ),
  };
  const next = upsertBlockedEntityInManifest(
    withoutNewEventId,
    {
      entity_type: "event",
      entity_id: input.newEventId,
      fence_token: input.fenceToken,
      blocked_at: previousOldEntry?.blocked_at ?? now,
      reason: previousOldEntry?.reason ?? input.reason ?? null,
    },
    now,
  );
  // The confirmation GET may already contain a different same-token
  // writer's metadata. Only the actual successful CAS write is our lease.
  let writtenNewEntry = next.entities.find((entry) =>
    entry.entity_type === "event" && entry.entity_id === input.newEventId
  )!;
  await host.manifest.write(next, {
    ifMatchEtag: etag,
    mutateOnConflict: (latest) => {
      const previous = latest.entities.find(
        (entry) =>
          entry.entity_type === "event" && entry.entity_id === input.oldEventId,
      ) ?? null;
      if (hasUnsafeRenameOwnership(latest)) {
        throw new Error("public_visibility_fence_token_mismatch");
      }
      previousOldEntry = previous;
      const withoutNew = {
        ...latest,
        entities: latest.entities.filter(
          (entry) =>
            !(
              entry.entity_type === "event" &&
              entry.entity_id === input.newEventId
            ),
        ),
      };
      const merged = upsertBlockedEntityInManifest(
        withoutNew,
        {
          entity_type: "event",
          entity_id: input.newEventId,
          fence_token: input.fenceToken,
          blocked_at: previous?.blocked_at ?? Math.floor(Date.now() / 1000),
          reason: previous?.reason ?? input.reason ?? null,
        },
        Math.floor(Date.now() / 1000),
      );
      writtenNewEntry = merged.entities.find((entry) =>
        entry.entity_type === "event" && entry.entity_id === input.newEventId
      )!;
      return merged;
    },
  });

  const { manifest: confirmed } =
    await host.manifest.read();
  const confirmedEntry = confirmed.entities.find(
    (entry) =>
      entry.entity_type === "event" && entry.entity_id === input.newEventId,
  );
  if (
    !confirmedEntry ||
    confirmedEntry.fence_token !== input.fenceToken ||
    hasForeignRenameToken(confirmed) ||
    previousOldEntry !== null &&
    !confirmed.entities.some(
      (entry) =>
        entry.entity_type === "event" && entry.entity_id === input.oldEventId,
    )
  ) {
    throw new Error("public_visibility_fence_token_mismatch");
  }
  return {
    oldEventId: input.oldEventId,
    newEventId: input.newEventId,
    fenceToken: input.fenceToken,
    previousOldEntry,
    writtenNewEntry,
  };
}

export async function preCommitEventVisibilityRenameTombstone(
  input: {
    eventId: string;
    fenceToken: string;
    reason?: string | null;
    /** Required previous R2 owner (or null when absent). Callers may not
     * rotate a tombstone with an unobserved owner, even on the first CAS. */
    expectedPreviousFenceToken: string | null;
  },
  host: VisibilityFenceHost,
): Promise<EventVisibilityRenameTombstonePrecommit> {
  const now = Math.floor(Date.now() / 1000);
  const { manifest, etag } = await host.manifest.read();
  // A rename may rotate exactly the old-ID token observed by its caller.
  // Reject a missing ownership expectation at runtime as well as via TypeScript:
  // an unguarded direct JS call must never overwrite a foreign R2 block.
  // A null expectation means the caller observed no old-ID owner.
  const hasUnexpectedOldIdToken = (snapshot: PublicVisibilityBlockedEntitiesManifest) => {
    const tokens = snapshot.entities
      .filter((entry) => entry.entity_type === "event" && entry.entity_id === input.eventId)
      .map((entry) => entry.fence_token);
    if (tokens.some((token) => token !== tokens[0])) return true;
    if (input.expectedPreviousFenceToken === undefined) return true;
    if (input.expectedPreviousFenceToken === null) return tokens.length > 0;
    return tokens.length === 0 ||
      tokens.some((token) => token !== input.expectedPreviousFenceToken);
  };
  if (hasUnexpectedOldIdToken(manifest)) {
    throw new Error("public_visibility_fence_token_mismatch");
  }
  // A successful CAS conflict retry may observe a newer same-owner entry.
  // Preserve the entry actually replaced so D1 rollback restores its metadata.
  let previousEntry =
    manifest.entities.find(
      (entry) =>
        entry.entity_type === "event" && entry.entity_id === input.eventId,
    ) ?? null;
  const next = upsertBlockedEntityInManifest(
    manifest,
    {
      entity_type: "event",
      entity_id: input.eventId,
      fence_token: input.fenceToken,
      blocked_at: previousEntry?.blocked_at ?? now,
      reason: previousEntry?.reason ?? input.reason ?? "event_id_rename",
    },
    now,
  );
  // Keep the exact candidate produced by our successful CAS attempt.
  // A same-token writer may refresh metadata before confirmation, and that
  // newer snapshot must not become our rollback lease.
  let writtenEntry = next.entities.find((entry) =>
    entry.entity_type === "event" && entry.entity_id === input.eventId
  )!;
  await host.manifest.write(next, {
    ifMatchEtag: etag,
    mutateOnConflict: (latest) => {
      if (hasUnexpectedOldIdToken(latest)) {
        throw new Error("public_visibility_fence_token_mismatch");
      }
      const previous = latest.entities.find(
        (entry) =>
          entry.entity_type === "event" && entry.entity_id === input.eventId,
      ) ?? null;
      previousEntry = previous;
      const merged = upsertBlockedEntityInManifest(
        latest,
        {
          entity_type: "event",
          entity_id: input.eventId,
          fence_token: input.fenceToken,
          blocked_at: previous?.blocked_at ?? Math.floor(Date.now() / 1000),
          reason:
            previous?.reason ?? input.reason ?? "event_id_rename_old_cleanup",
        },
        Math.floor(Date.now() / 1000),
      );
      writtenEntry = merged.entities.find((entry) =>
        entry.entity_type === "event" && entry.entity_id === input.eventId
      )!;
      return merged;
    },
  });

  const { manifest: confirmed } =
    await host.manifest.read();
  const confirmedEntry = confirmed.entities.find(
    (entry) =>
      entry.entity_type === "event" && entry.entity_id === input.eventId,
  );
  if (
    !confirmedEntry || confirmedEntry.fence_token !== input.fenceToken ||
    confirmed.entities.some((entry) =>
      entry.entity_type === "event" && entry.entity_id === input.eventId &&
      entry.fence_token !== input.fenceToken)
  ) {
    throw new Error("public_visibility_fence_token_mismatch");
  }
  return {
    eventId: input.eventId,
    fenceToken: input.fenceToken,
    previousEntry,
    writtenEntry,
  };
}

/** D1 rename failure時に pre-commit した manifest entryを元のIDへ戻す。 */
export async function compensateEventVisibilityFenceRenameOnD1Failure(
  input: EventVisibilityFenceRenamePrecommit,
  host: VisibilityFenceHost,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { manifest, etag } =
      await host.manifest.read();
    const currentNewEntry = manifest.entities.find(
      (entry) =>
        entry.entity_type === "event" &&
        entry.entity_id === input.newEventId,
    );
    const previousOldEntry = input.previousOldEntry;
    if (
      !currentNewEntry || currentNewEntry.fence_token !== input.fenceToken ||
      // CAS ownership also includes the copied block's metadata. If another
      // same-token writer refreshed it, leave its block intact on rollback.
      manifest.entities.some((entry) =>
        entry.entity_type === "event" &&
        entry.entity_id === input.newEventId &&
        (entry.fence_token !== input.writtenNewEntry.fence_token ||
          entry.blocked_at !== input.writtenNewEntry.blocked_at ||
          (entry.reason ?? null) !== (input.writtenNewEntry.reason ?? null))) ||
      // Restoring the old ID via upsert removes *all* entries for that key.
      // A concurrent writer may now own the old ID: never erase its block
      // during a failed D1 rename compensation.
      (previousOldEntry !== null &&
        manifest.entities.some((entry) =>
          entry.entity_type === "event" &&
          entry.entity_id === input.oldEventId &&
          entry.fence_token !== previousOldEntry.fence_token))
    ) {
      return;
    }
    const withoutNew = {
      ...manifest,
      entities: manifest.entities.filter(
        (entry) =>
          !(
            entry.entity_type === "event" &&
            entry.entity_id === input.newEventId
          ),
      ),
    };
    // Copy precommit never removes the old-ID block. If another same-token
    // writer has refreshed it since our precommit, removing the temporary
    // new-ID copy must not replace that live metadata with our old snapshot.
    // Only restore the prior block if old-ID is now entirely absent.
    const oldIdStillBlocked = manifest.entities.some((entry) =>
      entry.entity_type === "event" && entry.entity_id === input.oldEventId
    );
    const restored = input.previousOldEntry && !oldIdStillBlocked
      ? upsertBlockedEntityInManifest(
          withoutNew,
          input.previousOldEntry,
          Math.floor(Date.now() / 1000),
        )
      : {
          ...withoutNew,
          revision: withoutNew.revision + 1,
          generated_at: Math.floor(Date.now() / 1000),
        };
    try {
      await host.manifest.write(restored, {
        ifMatchEtag: etag,
      });
      return;
    } catch (error) {
      if (attempt === 2) {
        logEventVisibilityCompensationFailure(
          "event_visibility_fence_rename",
          input.newEventId,
          input.fenceToken,
          error,
        );
        return;
      }
    }
  }
}

/** D1 rename failure時だけ、旧ID tombstoneを元のmanifest entryへ戻す。 */
export async function compensateEventVisibilityRenameTombstoneOnD1Failure(
  input: EventVisibilityRenameTombstonePrecommit,
  host: VisibilityFenceHost,
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { manifest, etag } =
      await host.manifest.read();
    const currentEntry = manifest.entities.find(
      (entry) =>
        entry.entity_type === "event" && entry.entity_id === input.eventId,
    );
    // A concurrent same-owner R2 writer can refresh blocked_at/reason after
    // our precommit. Token equality alone is not a safe rollback lease:
    // only undo the exact tombstone snapshot we confirmed writing.
    if (
      !currentEntry || currentEntry.fence_token !== input.fenceToken ||
      manifest.entities.some((entry) =>
        entry.entity_type === "event" &&
        entry.entity_id === input.eventId &&
        (entry.fence_token !== input.writtenEntry.fence_token ||
          entry.blocked_at !== input.writtenEntry.blocked_at ||
          (entry.reason ?? null) !== (input.writtenEntry.reason ?? null)))
    ) {
      return;
    }
    const withoutCurrent = {
      ...manifest,
      entities: manifest.entities.filter(
        (entry) =>
          !(
            entry.entity_type === "event" && entry.entity_id === input.eventId
          ),
      ),
    };
    const restored = input.previousEntry
      ? upsertBlockedEntityInManifest(
          withoutCurrent,
          input.previousEntry,
          Math.floor(Date.now() / 1000),
        )
      : {
          ...withoutCurrent,
          revision: withoutCurrent.revision + 1,
          generated_at: Math.floor(Date.now() / 1000),
        };
    try {
      await host.manifest.write(restored, {
        ifMatchEtag: etag,
      });
      return;
    } catch (error) {
      if (attempt === 2) {
        logEventVisibilityCompensationFailure(
          "event_visibility_rename_tombstone",
          input.eventId,
          input.fenceToken,
          error,
        );
        return;
      }
    }
  }
}

/** D1 失敗時、イベントがまだ public の場合だけ先行 block を戻す。 */
export async function compensateEventVisibilityFenceOnD1Failure(
  db: ServerCoreDb,
  input: {
    eventId: string;
    fenceToken: string;
    allowNonPublicRollback?: boolean;
  },
  host: VisibilityFenceHost,
): Promise<void> {
  const event = (
    await db
      .select({ visibility_status: events.visibility_status })
      .from(events)
      .where(eq(events.id, input.eventId))
      .limit(1)
  )[0];
  const fence = await getPublicVisibilityFence(db, "event", input.eventId);
  // A different writer may own an active D1 fence while this failed
  // precommit still has its own R2 token. Never remove that R2 block while
  // ANY authoritative D1 owner requires the entity to remain blocked.
  // Preserve the same-token guard for released/legacy rows as well.
  if (
    fence?.fence_token === input.fenceToken ||
    fence?.state === "blocked" ||
    fence?.state === "release_pending"
  ) {
    return;
  }
  if (
    !event ||
    (event.visibility_status !== "public" && !input.allowNonPublicRollback)
  ) {
    return;
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { manifest, etag } =
      await host.manifest.read();
    const entry = manifest.entities.find(
      (row) =>
        row.entity_type === "event" && row.entity_id === input.eventId,
    );
    if (!entry || entry.fence_token !== input.fenceToken) return;
    const released = releaseBlockedEntityInManifest(
      manifest,
      "event",
      input.eventId,
      input.fenceToken,
      Math.floor(Date.now() / 1000),
    );
    if (!released) return;
    try {
      await host.manifest.write(released, {
        ifMatchEtag: etag,
      });
      return;
    } catch (error) {
      if (attempt === 2) {
        logEventVisibilityCompensationFailure(
          "event_visibility",
          input.eventId,
          input.fenceToken,
          error,
        );
        return;
      }
    }
  }
}
