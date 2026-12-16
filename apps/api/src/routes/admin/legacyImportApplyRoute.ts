/**
 * MIG-0645 U02: UNMOUNTED apply HTTP boundary for independently reviewed D1 step adapters.
 *
 * Only the authenticated, same-origin, admin-write parent may mount this route.
 * The caller MUST inject a D1 operation which atomically commits the import
 * mutation, step marker and audit logs and recovers already-committed steps.
 * DO NOT register this route in createAdminRoutes before workerd/R2 acceptance.
 */
import { Hono } from "hono";
import { isTransientDbError } from "@flamenode/domain/db/transientError";
import {
  LegacyImportPreviewError,
  type LegacyImportApplyProgress,
} from "@flamenode/server-core/legacyImport/previewStore";
import {
  MAX_LEGACY_IMPORT_STEP_BYTES,
  MAX_LEGACY_VIDEO_EVENTS_PER_VIDEO,
} from "@flamenode/server-core/legacyImport/cpuBudget";
import type { AppEnv } from "../../env.ts";
import type { PreloadedAuditContext } from "@flamenode/server-core/audit/logger";
import type { EnvValues, QueueWakeHostLoader } from "@flamenode/server-core/ports";
import type { VisibilityFenceHost } from "@flamenode/server-core/visibility/manifestHost";
import {
  upsertBlockedEntityInManifest,
  type PublicVisibilityBlockedEntitiesManifest,
} from "@flamenode/server-core/visibility/manifestCore";
import {
  readVisibilityManifestObject,
  putVisibilityManifestWithCas,
  type VisibilityManifestBucket,
} from "@flamenode/server-core/visibility/manifestR2";
import {
  deletePublicJsonCaches,
  type PublicJsonCacheDeleteHost,
} from "@flamenode/server-core/publicCache/delete";
import {
  EVENT_EXPORT_REFRESH_MINUTES,
  eventExportPayloadCacheKey,
} from "@flamenode/server-core/publicCache/eventExportKeys";
import {
  eventBaseObjectKey,
  eventSlotsObjectKey,
  eventComposedObjectKey,
  eventReleaseObjectKey,
} from "@flamenode/server-core/publicData/eventDetailCore";
import { costGuardMiddleware } from "../../middleware/costGuard.ts";
import { onlyMutating } from "../../middleware/writeOrigin.ts";
import { runLegacyImportApplyPipeline } from "./legacyImportApplyPipeline.ts";
import { legacyImportD1PreflightAdapter } from "./legacyImportD1PreflightAdapter.ts";
import { runLegacyImportPreviewPipeline } from "./legacyImportPreviewPipeline.ts";
import { legacyImportR2Adapter } from "./legacyImportR2Adapter.ts";

type PipelineStep = Parameters<typeof runLegacyImportApplyPipeline<LegacyImportApplyProgress>>[0]["applyStep"];
type AtomicD1Step = (input: Parameters<PipelineStep>[0] & {
  db: AppEnv["Variables"]["db"];
  preloaded: PreloadedAuditContext;
  loadWakeHost: QueueWakeHostLoader;
  eventEffects: ReturnType<typeof createLegacyImportEventEffects>;
}) => ReturnType<PipelineStep>;

/**
 * U02aq: import-local precommit for event/video visibility fences.
 * Unlike a general transition helper, an import cannot assume ownership of an
 * existing manifest token. Fail closed on initial read, CAS retry, and
 * confirmation; preserve an identical token's original blocked_at/reason.
 * This helper alone does not authorize any D1 transition or compensation.
 */
export async function precommitLegacyImportVisibilityFence(input: {
  entityType: "event" | "video";
  entityId: string;
  fenceToken: string;
  reason?: string | null;
}, host: VisibilityFenceHost): Promise<void> {
  if (!input.entityId || !input.fenceToken) {
    throw new Error("public_visibility_fence_token_mismatch");
  }
  function ownedEntry(manifest: PublicVisibilityBlockedEntitiesManifest) {
    const entries = manifest.entities.filter((entry) =>
      entry.entity_type === input.entityType && entry.entity_id === input.entityId);
    if (entries.length > 1 ||
        entries.some((entry) => entry.fence_token !== input.fenceToken)) {
      throw new Error("public_visibility_fence_token_mismatch");
    }
    return entries[0] ?? null;
  }
  function addIfAbsent(manifest: PublicVisibilityBlockedEntitiesManifest) {
    if (ownedEntry(manifest)) return manifest;
    const now = Math.floor(Date.now() / 1000);
    return upsertBlockedEntityInManifest(manifest, {
      entity_type: input.entityType,
      entity_id: input.entityId,
      fence_token: input.fenceToken,
      blocked_at: now,
      reason: input.reason ?? null,
    }, now);
  }
  const { manifest, etag } = await host.manifest.read();
  if (ownedEntry(manifest)) return;
  await host.manifest.write(addIfAbsent(manifest), {
    ifMatchEtag: etag,
    mutateOnConflict: addIfAbsent,
  });
  const { manifest: confirmed } = await host.manifest.read();
  if (!ownedEntry(confirmed)) {
    throw new Error("public_visibility_fence_token_mismatch");
  }
}

function eventSnapshotCacheKeys(eventId: string): string[] {
  return [
    eventComposedObjectKey(eventId), eventBaseObjectKey(eventId),
    eventSlotsObjectKey(eventId), eventReleaseObjectKey(eventId),
  ];
}

// Conservative Free-plan ceiling pending the shared visibility/Cache API
// acceptance decision (#733). This is not the total request budget: callers
// must supply the number of cache calls still available BEFORE precommit.
const LEGACY_IMPORT_CACHE_API_MAX_CALLS = 50;

type LegacyImportVideoCacheInput = {
  videoId: string;
  beforeYoutubeId: string | null;
  afterYoutubeId: string | null;
  beforeEventIds: readonly string[];
  afterEventIds: readonly string[];
  remainingCacheCalls: number;
};

/**
 * U02at: preflight the entire video cache fanout before any visibility mutation.
 * CURRENT deletes old/new video alias keys and four event snapshot keys.
 * Include the canonical ID and both old/new relation/primary sets so a removed
 * event or alias is not omitted. Do not add export/global keys here: those are
 * not part of CURRENT's video-import cache delete path, and any expanded
 * invalidation requires a new reviewed budget. The caller must separately
 * establish cross-colo/read-time fence safety and actual request headroom.
 *
 * This pure planner neither authorizes transitions nor truncates the set.
 */
export function planLegacyImportVideoCacheInvalidation(input: LegacyImportVideoCacheInput) {
  const invalid = () => new Error("legacy_import_video_cache_plan_invalid");
  // Capture only own data fields. The byte admission and cache key plan must
  // use the same values, not reread a retained DTO or invoke its toJSON hook.
  const field = (object: unknown, key: string | number): unknown => {
    try {
      if (!object || typeof object !== "object") throw invalid();
      const property = Object.getOwnPropertyDescriptor(object, key);
      if (!property || !("value" in property)) throw invalid();
      return property.value;
    } catch {
      throw invalid();
    }
  };
  const videoId = field(input, "videoId");
  const beforeYoutubeId = field(input, "beforeYoutubeId");
  const afterYoutubeId = field(input, "afterYoutubeId");
  const beforeEventIds = field(input, "beforeEventIds");
  const afterEventIds = field(input, "afterEventIds");
  const remainingCacheCalls = field(input, "remainingCacheCalls");
  // The aggregate UTF-16 length is a lower bound on the serialized UTF-8
  // bytes for valid scalar IDs. Refuse before scanning/serializing a large
  // vector, even when every individual identifier fits the per-cell bound.
  let idCodeUnits = 0;
  // Cache keys must be encodable without replacing an identifier's spelling.
  // Keep the scan compatible with the ES2022 library target.
  const validId = (id: unknown): id is string => {
    if (typeof id !== "string" || id.length === 0 || id.length > MAX_LEGACY_IMPORT_STEP_BYTES) return false;
    idCodeUnits += id.length;
    if (idCodeUnits > MAX_LEGACY_IMPORT_STEP_BYTES) return false;
    for (let i = 0; i < id.length; i++) {
      const unit = id.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        if (++i >= id.length) return false;
        const low = id.charCodeAt(i);
        if (low < 0xdc00 || low > 0xdfff) return false;
      } else if (unit >= 0xdc00 && unit <= 0xdfff) {
        return false;
      }
    }
    return true;
  };
  const maxEvents = MAX_LEGACY_VIDEO_EVENTS_PER_VIDEO + 1; // primary plus relations
  // Array.every skips holes; collect only the validated own indexed values.
  // Do not depend on an input array's iterator when building the deletion set.
  const collectEventIds = (ids: unknown): string[] | null => {
    if (!Array.isArray(ids)) return null;
    const length = field(ids, "length");
    if (typeof length !== "number" || !Number.isSafeInteger(length) ||
        length < 0 || length > maxEvents) return null;
    const out: string[] = [];
    for (let i = 0; i < length; i++) {
      const id = field(ids, i);
      if (!validId(id)) return null;
      out.push(id);
    }
    return out;
  };
  const beforeIds = collectEventIds(beforeEventIds);
  const afterIds = collectEventIds(afterEventIds);
  if (!validId(videoId) ||
      (beforeYoutubeId !== null && !validId(beforeYoutubeId)) ||
      (afterYoutubeId !== null && !validId(afterYoutubeId)) ||
      beforeIds === null || afterIds === null ||
      typeof remainingCacheCalls !== "number" || !Number.isSafeInteger(remainingCacheCalls) ||
      remainingCacheCalls < 0 || remainingCacheCalls > LEGACY_IMPORT_CACHE_API_MAX_CALLS) {
    throw invalid();
  }
  // These six canonical fields are the entire planner contract. Do not count
  // unused metadata or trust caller-provided serialization of admitted IDs.
  const captured = { videoId, beforeYoutubeId, afterYoutubeId,
    beforeEventIds: beforeIds, afterEventIds: afterIds, remainingCacheCalls };
  if (new TextEncoder().encode(JSON.stringify(captured)).byteLength > MAX_LEGACY_IMPORT_STEP_BYTES) {
    throw invalid();
  }
  const videoIds = [...new Set([videoId, beforeYoutubeId, afterYoutubeId]
    .filter((id): id is string => id !== null))];
  const eventIds = [...new Set([...beforeIds, ...afterIds])];
  const keys = [...new Set([
    ...videoIds.map((id) => `videos/${id}.json`),
    ...eventIds.flatMap(eventSnapshotCacheKeys),
  ])];
  return {
    keys, requiredDeletes: keys.length, remainingCacheCalls,
    fitsBudget: keys.length <= remainingCacheCalls,
  };
}

/** Unmounted RH-002 event/video replacement effects. Construction is I/O-free. */
export function createLegacyImportEventEffects(
  bucket: VisibilityManifestBucket | null | undefined,
  readEdgeCache: PublicJsonCacheDeleteHost["readEdgeCache"] =
    () => (caches as unknown as { default: Cache }).default,
) {
  function requireBucket(): VisibilityManifestBucket {
    if (!bucket) throw new Error("public_visibility_manifest_bucket_missing");
    return bucket;
  }
  const fenceHost: VisibilityFenceHost = {
    manifest: {
      read: async () => readVisibilityManifestObject(requireBucket()),
      write: async (manifest, options) => {
        // Import fences are never unconditional writes. Explicit null
        // is an observed absence; an omitted/undefined receipt is not.
        const receipt = options && Object.getOwnPropertyDescriptor(options, "ifMatchEtag");
        if (!receipt || !("value" in receipt) ||
            (receipt.value !== null && (typeof receipt.value !== "string" ||
              receipt.value.trim().length === 0))) {
          throw new Error("public_visibility_manifest_cas_required");
        }
        await putVisibilityManifestWithCas(
          requireBucket(),
          manifest,
          receipt.value,
          options?.mutateOnConflict,
        );
      },
    },
  };
  const cacheHost: PublicJsonCacheDeleteHost = {
    // No Next isolate-local cache map exists in this Hono host.
    // Cache API deletes are local-colo best effort.
    dropIsolateEntry: () => {},
    readEdgeCache,
  };
  return {
    fenceHost,
    // Preparation is I/O-free, before the future R2 fence/D1 transaction.
    // An over-budget plan has no executable cache effect. No partial delete.
    prepareVideoCacheInvalidation: (input: LegacyImportVideoCacheInput) => {
      const plan = planLegacyImportVideoCacheInvalidation(input);
      if (!plan.fitsBudget) {
        return { status: "blocked" as const, requiredDeletes: plan.requiredDeletes };
      }
      // Keep a private immutable copy; callers cannot alter the approved set.
      const keys = [...plan.keys];
      return {
        status: "ready" as const,
        requiredDeletes: plan.requiredDeletes,
        invalidateAfterCommit: () => deletePublicJsonCaches(keys, cacheHost),
      };
    },
    invalidateEventCaches: async (eventId: string) => {
      const exportKeys = (["v5", "legacy"] as const).flatMap((format) =>
        EVENT_EXPORT_REFRESH_MINUTES.map((refreshMinutes) =>
          eventExportPayloadCacheKey(eventId, format, refreshMinutes),
        ),
      );
      await deletePublicJsonCaches([
        ...eventSnapshotCacheKeys(eventId),
        ...exportKeys,
      ], cacheHost);
    },
  };
}

/**
 * Creates a route only when an audit-atomic D1 step has been provided.
 * Never mount merely to test the R2 claim API without the audit and replay
 * contract. HTTP executes at most one already-verified D1 step per request.
 */
export function createLegacyImportApplyRoutes(applyStep: AtomicD1Step) {
  const router = new Hono<AppEnv>();
  router.use("*", onlyMutating(costGuardMiddleware("admin_legacy_import")));
  router.onError((_cause, c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json({ ok: false, message: "旧形式インポートの確定処理を実行できませんでした。" }, 503);
  });
  router.post("/", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const user = c.get("user");
    const db = c.get("db");
    if (!user || user.role !== "admin" || !db) {
      return c.json({ ok: false, message: "forbidden" }, 403);
    }
    const formData = await c.req.raw.formData().catch(() => null);
    if (!formData) {
      return c.json({ ok: false, message: "multipart/form-data を読み取れませんでした。" }, 400);
    }
    // Claim, visibility precommit/compensation and progress must use the
    // same request binding. Never resolve BUCKET again after claiming.
    const bucket = c.env.BUCKET;
    const r2 = legacyImportR2Adapter(bucket);
    const response = await runLegacyImportApplyPipeline<LegacyImportApplyProgress>({
      formData,
      authUserId: user.id,
      claimPreview: r2.claimPreview,
      applyStep: (input) => applyStep({
        ...input,
        db,
        preloaded: {
          settings: c.get("auditSettings"),
          actorSnapshotJsonById: c.get("actorSnapshotJsonById"),
        },
        eventEffects: createLegacyImportEventEffects(bucket),
        loadWakeHost: async () => ({
          readEnv: () => c.env as unknown as EnvValues,
          readWaitUntil: () => {
            try {
              const executionCtx = (c as unknown as {
                executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void };
              }).executionCtx;
              const waitUntil = executionCtx?.waitUntil;
              return typeof waitUntil === "function" ? waitUntil.bind(executionCtx) : null;
            } catch {
              return null;
            }
          },
          readKv: () => c.env.KV ?? null,
        }),
      }),
      mapPreviewError: r2.mapPreviewError,
      isTransientApplyFailure: (cause) =>
        isTransientDbError(cause) ||
        (cause instanceof LegacyImportPreviewError && (
          cause.code === "already_claimed" ||
          cause.code === "bucket_unavailable" ||
          cause.code === "claim_conflict"
        )),
    });
    return c.json(response.body, response.status);
  });
  return router;
}

/**
 * MIG-0645 U02: unmounted single-path POST dispatcher matching CURRENT
 * `app/api/admin/import/legacy/route.ts` (`mode === "apply" ? "apply" : "preview"`).
 * Remains unmounted in `apps/api/src/routes/admin/index.ts` until acceptance.
 */
export function createLegacyImportRoutes(applyStep: AtomicD1Step) {
  const router = new Hono<AppEnv>();
  router.use("*", onlyMutating(costGuardMiddleware("admin_legacy_import")));
  router.onError((_cause, c) => {
    c.header("Cache-Control", "private, no-store");
    return c.json({ ok: false, message: "旧形式インポートを処理できませんでした。" }, 503);
  });
  router.post("/", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const user = c.get("user");
    const db = c.get("db");
    if (!user || user.role !== "admin" || !db) {
      return c.json({ ok: false, message: "forbidden" }, 403);
    }
    const formData = await c.req.raw.formData().catch(() => null);
    if (!formData) {
      return c.json({ ok: false, message: "multipart/form-data を読み取れませんでした。" }, 400);
    }
    const bucket = c.env.BUCKET;
    const r2 = legacyImportR2Adapter(bucket);
    if (formData.get("mode") !== "apply") {
      const files = formData.getAll("files").filter((value): value is File =>
        typeof value !== "string" && typeof value.text === "function" &&
        typeof value.size === "number");
      const d1 = legacyImportD1PreflightAdapter(db);
      const response = await runLegacyImportPreviewPipeline({
        formData,
        files,
        authUserId: user.id,
        preflight: d1.preflight,
        createPreview: r2.createPreview,
        mapStoreError: r2.mapStoreError,
      });
      return c.json(response.body, response.status);
    }
    const response = await runLegacyImportApplyPipeline<LegacyImportApplyProgress>({
      formData,
      authUserId: user.id,
      claimPreview: r2.claimPreview,
      applyStep: (input) => applyStep({
        ...input,
        db,
        preloaded: {
          settings: c.get("auditSettings"),
          actorSnapshotJsonById: c.get("actorSnapshotJsonById"),
        },
        eventEffects: createLegacyImportEventEffects(bucket),
        loadWakeHost: async () => ({
          readEnv: () => c.env as unknown as EnvValues,
          readWaitUntil: () => {
            try {
              const executionCtx = (c as unknown as {
                executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void };
              }).executionCtx;
              const waitUntil = executionCtx?.waitUntil;
              return typeof waitUntil === "function" ? waitUntil.bind(executionCtx) : null;
            } catch {
              return null;
            }
          },
          readKv: () => c.env.KV ?? null,
        }),
      }),
      mapPreviewError: r2.mapPreviewError,
      isTransientApplyFailure: (cause) =>
        isTransientDbError(cause) ||
        (cause instanceof LegacyImportPreviewError && (
          cause.code === "already_claimed" ||
          cause.code === "bucket_unavailable" ||
          cause.code === "claim_conflict"
        )),
    });
    return c.json(response.body, response.status);
  });
  return router;
}
