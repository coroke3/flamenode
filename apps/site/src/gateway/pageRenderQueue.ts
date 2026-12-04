/**
 * Queue consumer: visibility-fenced DELETE and tracker closure (MIG-0411 / D-11).
 * No HTML generation or R2 PUT is permitted. It reads the route shards
 * (Static Assets) to verify the canonical identity of a page:
 *   key  = r2HtmlKey(<route key>)            e.g. `abc/index.html`, `user/x/index.html`
 *   meta = { kind, id, key, generation }   id = internal row id (videos.id), key = route key
 *          (video: the YouTube id slug); the gateway serves on kind/id/key, generation is diagnostic
 *
 * Accepted messages (anything else is acked as invalid):
 *   - RebuildRequest from r2Html.ts (gateway, HTML missing / stale / unreadable)
 *   - PageRenderDoorbell `{ type: "render-page", kind, id }` (update API S3, recovery)
 *
 * Producer contract (update API S3): in the same D1 batch as the entity write, run
 * `requestPageRenderStatement` (adds 1 to request_version), then send one doorbell after
 * the commit. NOT WIRED: no CURRENT update path calls it yet (see the work item).
 *
 * Versions, not timestamps: the tracker CAS is `WHERE request_version = <read>` and a row
 * is pending while `request_version > rendered_version`. requested_at / rendered_at are
 * kept for ordering and diagnostics only.
 *
 * Public pages are left to the build (MIG-0509): complete the tracker as
 * excluded_kind. Only unpublished / revoked / unrouted pages are deleted.
 *
 * Per message, bounded: D1 ≤ 3 statements (tracker, entity row LIMIT 1, CAS update),
 * 1 route shard read (2 for a video alias), 1 KV read, and at most 1 R2 DELETE.
 * Unrouted, revoked or non-public pages have their R2 HTML deleted.
 *
 * Ordering: the queue must be consumed with max_batch_size = 1 and max_concurrency = 1.
 * With one consumer at a time, a render that raced an unpublish loses its CAS and the
 * unpublish doorbell, processed next, deletes the HTML; meanwhile the gateway already
 * refuses the page through the revocation entry.
 */
import {
  isPublicVideoDirect,
  normalizePublicEventVisibility,
} from "../../../../src/lib/publicData/visibility.ts";
import { PUBLIC_LISTABLE_X_APPROVAL_STATUSES } from "../../../../src/lib/utils/publicXUser.ts";
import { r2HtmlKey, type RebuildRequest } from "./r2Html.ts";
import { isPageRenderEntityId, type PageRenderEntityKind } from "./pageRenderRecovery.ts";
export { MAX_RECOVERY_DOORBELLS, recoverPendingPageRenders } from "./pageRenderRecovery.ts";
export type { PageRenderEntityKind, PageRenderQueueSender } from "./pageRenderRecovery.ts";
import { canonicalEntityId, isValidResolution, revocationKey, routeKeyFromPath } from "./routeShards.ts";
import type { RouteLookup } from "./visibility.ts";

const MAX_PAGE_RENDERS_PER_INVOCATION = 1;

export interface PageRenderR2Bucket {
  delete: (key: string) => Promise<unknown>;
}

export interface D1PreparedStatementLike {
  bind: (...values: unknown[]) => D1PreparedStatementLike;
  first: <T = unknown>(colName?: string) => Promise<T | null>;
  all: <T = unknown>() => Promise<{ results?: T[] }>;
  run: () => Promise<{ success?: boolean; meta?: { changes?: number }; changes?: number }>;
}

export interface D1DatabaseLike {
  prepare: (query: string) => D1PreparedStatementLike;
}


export interface PageRenderEnv {
  DB?: D1DatabaseLike;
  R2_STORAGE?: PageRenderR2Bucket;
  VISIBILITY_KV?: { get: (key: string) => Promise<string | null> };
}

export type PageRenderDoorbell = Readonly<{ type: "render-page"; kind: PageRenderEntityKind; id: string }>;

export type PageRenderMessage =
  | Readonly<{ source: "gateway"; kind: PageRenderEntityKind; id: string; key: string }>
  | Readonly<{ source: "doorbell"; kind: PageRenderEntityKind; id: string; key: string }>;

export type PageRenderOutcome =
  | Readonly<{ action: "deleted"; kind: PageRenderEntityKind; id: string; key: string; reason: "not_routed" | "revoked" | "not_public" }>
  | Readonly<{ action: "excluded_kind"; kind: PageRenderEntityKind; id: string }>
  | Readonly<{ action: "skipped_up_to_date"; kind: PageRenderEntityKind; id: string }>
  | Readonly<{ action: "conflict_newer_request"; kind: PageRenderEntityKind; id: string }>
  | Readonly<{ action: "skipped_invalid_message" }>
  | Readonly<{ action: "retry"; reason: string }>;

const KINDS: ReadonlySet<string> = new Set(["video", "user", "event"]);

/** Route key the build gives an entity (routeMap.ts entityKey + gateway normalisation). */
export function canonicalRouteKey(kind: PageRenderEntityKind, id: string): string | null {
  if (!KINDS.has(kind) || !isPageRenderEntityId(id)) return null;
  // The raw alias can be lexically valid while CURRENT's user
  // normalization removes the whole id (e.g. "@@") or expands it beyond
  // the stored doorbell limit. Never route or track that identity.
  const entityId = canonicalEntityId(kind, id);
  if (!isPageRenderEntityId(entityId)) return null;
  return routeKeyFromPath(kind === "video" ? `/${entityId}` : `/${kind}/${entityId}`);
}

export function parsePageRenderMessage(body: unknown): PageRenderMessage | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.kind !== "string" || !KINDS.has(b.kind) || typeof b.id !== "string") return null;
  const kind = b.kind as PageRenderEntityKind;
  const key = canonicalRouteKey(kind, b.id);
  if (!key) return null;
  if (b.type === "rebuild-page") {
    // The gateway sends its decision key. It is this entity's canonical key, except a video
    // whose URL slug is its YouTube id (id = videos.id, key = slug): processPageRender then
    // checks the key against the route shard (kind and id must match).
    const request = b as Partial<RebuildRequest>;
    const sentKey = request.key;
    const valid = kind === "video"
      ? typeof sentKey === "string" && !sentKey.includes("/") && canonicalRouteKey("video", sentKey) === sentKey
      : sentKey === key;
    if (!valid || typeof sentKey !== "string") return null;
    return { source: "gateway", kind, id: b.id, key: sentKey };
  }
  // A video doorbell carries only videos.id; processPageRender follows the route alias to the slug key.
  if (b.type === "render-page") return { source: "doorbell", kind, id: b.id, key };
  return null;
}

type Tracker = { request_version: number; rendered_version: number };

const REQUEST_PAGE_RENDER_SQL = `INSERT INTO public_page_renders (entity, entity_id, requested_at, request_version)
  VALUES (?, ?, ?, 1)
  ON CONFLICT (entity, entity_id) DO UPDATE SET
    request_version = public_page_renders.request_version + 1,
    requested_at = excluded.requested_at`;

/**
 * Producer statement for the caller's D1 batch (same batch as the entity write). The id is
 * stored canonical (user ids lower-cased), as the consumer reads it.
 */
export function requestPageRenderStatement(
  db: D1DatabaseLike,
  kind: PageRenderEntityKind,
  id: string,
  now = Date.now(),
): D1PreparedStatementLike {
  // This helper is intended for the future atomic entity-write batch.
  // Refuse an unusable tracker before preparing SQL, rather than creating
  // a persistent oldest pending row that the recovery stage cannot send.
  if (!KINDS.has(kind) || typeof id !== "string" ||
      !Number.isSafeInteger(now) || now < 0) {
    throw new Error("page render: invalid tracker request");
  }
  const entityId = canonicalEntityId(kind, id);
  if (!canonicalRouteKey(kind, entityId)) {
    throw new Error("page render: invalid tracker request");
  }
  return db.prepare(REQUEST_PAGE_RENDER_SQL).bind(kind, entityId, now);
}

const ENTITY_SQL: Record<PageRenderEntityKind, string> = {
  video: "SELECT id, visibility_status FROM videos WHERE id = ? LIMIT 1",
  // CURRENT normalises X ids case-insensitively.
  user: "SELECT id, approval_status FROM x_users WHERE lower(id) = ? LIMIT 1",
  event: "SELECT id, visibility_status FROM events WHERE id = ? LIMIT 1",
};

const LISTABLE_USER: ReadonlySet<string> = new Set(PUBLIC_LISTABLE_X_APPROVAL_STATUSES);

/** CURRENT's public rules (src/lib/publicData/visibility.ts, src/lib/utils/publicXUser.ts). Fail-closed. */
function isPublicRow(kind: PageRenderEntityKind, row: Record<string, unknown> | null): boolean {
  if (!row) return false;
  switch (kind) {
    case "video":
      return isPublicVideoDirect(row.visibility_status);
    case "event":
      return normalizePublicEventVisibility(row.visibility_status) === "public";
    case "user":
      return typeof row.approval_status === "string" && LISTABLE_USER.has(row.approval_status);
  }
}

// Only an actual null D1 receipt means no entity. Do not delete HTML or
// close a tracker using a malformed or unrelated row. Preserve CURRENT's
// visibility semantics for all string values (and legacy null values).
function checkedEntityRow(
  kind: PageRenderEntityKind,
  entityId: string,
  row: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (row === null) return null;
  if (!row || typeof row !== "object" || Array.isArray(row) || typeof row.id !== "string") {
    throw new Error("page render: invalid entity receipt");
  }
  // The user SELECT matches lower(id), not the route's broader @/trim normalization.
  const rowId = kind === "user" ? row.id.toLowerCase() : row.id;
  const status = kind === "user" ? row.approval_status : row.visibility_status;
  if (rowId !== entityId || (status !== null && typeof status !== "string")) {
    throw new Error("page render: invalid entity receipt");
  }
  return row;
}

// D1 returns null for no row. An invalid or imprecise version receipt is
// neither a duplicate nor proof of a missing tracker. Capture the CAS version
// before any route/KV/R2 await; never coerce strings or retain a mutable row.
function checkedTracker(row: Tracker | null): Tracker | null {
  if (row === null) return null;
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("page render: invalid tracker receipt");
  }
  const { request_version, rendered_version } = row;
  if (!Number.isSafeInteger(request_version) || request_version < 1 ||
      !Number.isSafeInteger(rendered_version) || rendered_version < 0 ||
      rendered_version > request_version) {
    throw new Error("page render: invalid tracker receipt");
  }
  return { request_version, rendered_version };
}

// Only an explicit successful zero-change CAS is a newer-request conflict.
// An absent, failed or contradictory update receipt must retry instead of ack.
function changesOf(result: { success?: boolean; meta?: { changes?: number }; changes?: number }): number {
  const invalid = () => new Error("page render: invalid tracker update receipt");
  if (!result || typeof result !== "object" || Array.isArray(result) ||
      (result.success !== undefined && result.success !== true)) throw invalid();
  const { meta, changes } = result;
  if (meta !== undefined && (!meta || typeof meta !== "object" || Array.isArray(meta))) throw invalid();
  const metaChanges = meta?.changes;
  if ((metaChanges !== undefined && metaChanges !== 0 && metaChanges !== 1) ||
      (changes !== undefined && changes !== 0 && changes !== 1) ||
      (metaChanges !== undefined && changes !== undefined && metaChanges !== changes)) throw invalid();
  const count = metaChanges ?? changes;
  if (count !== 0 && count !== 1) throw invalid();
  return count;
}

/**
 * Delete a page that is not positively public, or close the tracker for build-owned HTML.
 * Throws only for retryable binding/route/KV/D1/R2 failures.
 */
export async function processPageRender(
  message: PageRenderMessage,
  env: PageRenderEnv,
  lookup: RouteLookup,
  now = Date.now(),
): Promise<PageRenderOutcome> {
  const db = env.DB;
  const r2 = env.R2_STORAGE;
  const kv = env.VISIBILITY_KV;
  if (!db || !r2 || !kv) throw new Error("page render: DB, R2_STORAGE and VISIBILITY_KV are required");

  const { kind } = message;
  let key = message.key;
  const entityId = canonicalEntityId(kind, message.id);

  const tracker = checkedTracker(await db
    .prepare(
      "SELECT request_version, rendered_version FROM public_page_renders WHERE entity = ? AND entity_id = ? LIMIT 1",
    )
    .bind(kind, entityId)
    .first<Tracker>());
  // A doorbell with nothing newer than the last render is a duplicate (T04). A gateway
  // request is not: the HTML can be missing or from an older build although rendered.
  if (message.source === "doorbell" && tracker && tracker.request_version === tracker.rendered_version) {
    return { action: "skipped_up_to_date", kind, id: entityId };
  }

  const finish = async (outcome: PageRenderOutcome): Promise<PageRenderOutcome> => {
    if (!tracker) return outcome;
    const updated = await db
      .prepare(
        "UPDATE public_page_renders SET rendered_version = request_version, rendered_at = ? WHERE entity = ? AND entity_id = ? AND request_version = ?",
      )
      .bind(now, kind, entityId, tracker.request_version)
      .run();
    // A newer request arrived while this one ran (request_version moved on, even within the
    // same millisecond): leave rendered_version behind so its own doorbell (or recovery)
    // rebuilds the page (T03).
    return changesOf(updated) === 1 ? outcome : { action: "conflict_newer_request", kind, id: entityId };
  };
  const remove = async (reason: "not_routed" | "revoked" | "not_public") => {
    await r2.delete(r2HtmlKey(key));
    return finish({ action: "deleted", kind, id: entityId, key, reason });
  };

  let route = await lookup(key);
  if (!route) throw new Error("page render: route data unavailable");
  // A missing or malformed generation is not an authoritative route receipt,
  // even when its resolution is null. Match the public gateway's admission
  // rule before any KV lookup, R2 DELETE or tracker closure.
  if (typeof route !== "object" || Array.isArray(route) ||
      typeof route.generation !== "string" || !route.generation.trim()) {
    throw new Error("page render: invalid route generation");
  }
  const generation = route.generation;
  if (route.resolution !== null && !isValidResolution(route.resolution)) {
    throw new Error("page render: invalid route resolution");
  }
  // Follow an internal video-id alias only after proving the target belongs
  // to the same video and build. Never delete another entity's canonical HTML.
  if (message.source === "doorbell" && kind === "video" && route.resolution?.type === "redirect" && route.resolution.reason === "alias") {
    const slugKey = routeKeyFromPath(route.resolution.targetPath.split(/[?#]/, 1)[0]);
    if (!slugKey || slugKey === key || canonicalRouteKey("video", slugKey) !== slugKey) {
      throw new Error("page render: invalid video alias target");
    }
    const target = await lookup(slugKey);
    if (!target || typeof target !== "object" || Array.isArray(target) || target.generation !== generation ||
        !isValidResolution(target.resolution) || target.resolution.type !== "canonical" ||
        target.resolution.kind !== kind || canonicalEntityId(kind, target.resolution.id) !== entityId) {
      throw new Error("page render: video alias identity unavailable");
    }
    key = slugKey;
    route = target;
  }
  const resolution = route.resolution;
  if (resolution?.type === "canonical") {
    if (resolution.kind !== kind || canonicalEntityId(kind, resolution.id) !== entityId) {
      // A stale gateway message or a reassigned key is not proof of an orphan.
      // Keep the tracker pending; retry/recovery must not remove the new owner.
      throw new Error("page render: canonical route identity mismatch");
    }
    // A canonical entry must name the key that was actually looked up,
    // including after a video alias hop. A different path is an inconsistent
    // manifest receipt, not authority to delete HTML or close a tracker.
    // Normalize user casing as the shard builder does, without extra reads.
    if (/[?#]/.test(resolution.canonicalPath) ||
        routeKeyFromPath(resolution.canonicalPath) !== key) {
      throw new Error("page render: canonical route path mismatch");
    }
  }
  if (!resolution || resolution.type !== "canonical") {
    // A valid absent or redirect entry is not served as HTML at this key.
    return remove("not_routed");
  }
  const revocation = await kv.get(revocationKey(kind, entityId));
  if (revocation !== null && typeof revocation !== "string") {
    throw new Error("page render: invalid revocation receipt");
  }
  if (revocation !== null) return remove("revoked");

  const row = checkedEntityRow(kind, entityId,
    await db.prepare(ENTITY_SQL[kind]).bind(entityId).first<Record<string, unknown>>());
  if (!isPublicRow(kind, row)) return remove("not_public");
  // D-11: the build owns every Island HTML document; this consumer never PUTs.
  return finish({ action: "excluded_kind", kind, id: entityId });
}

export interface QueueMessage<T = unknown> {
  body: T;
  ack?: () => void;
  retry?: () => void;
}

export interface QueueBatch<T = unknown> {
  messages: readonly QueueMessage<T>[];
}

/**
 * Queue handler. Handles MAX_PAGE_RENDERS_PER_INVOCATION messages and retries the rest,
 * so one invocation stays within the per-message CPU budget even if the consumer is
 * misconfigured with a larger batch. Never throws: a failure retries that message only.
 */
export async function handlePageRenderQueue(
  batch: QueueBatch,
  env: PageRenderEnv,
  lookup: RouteLookup,
): Promise<PageRenderOutcome[]> {
  const outcomes: PageRenderOutcome[] = [];
  batch.messages.forEach((message, index) => {
    if (index >= MAX_PAGE_RENDERS_PER_INVOCATION) message.retry?.();
  });
  for (const message of batch.messages.slice(0, MAX_PAGE_RENDERS_PER_INVOCATION)) {
    const parsed = parsePageRenderMessage(message.body);
    if (!parsed) {
      outcomes.push({ action: "skipped_invalid_message" });
      message.ack?.();
      continue;
    }
    try {
      outcomes.push(await processPageRender(parsed, env, lookup));
      message.ack?.();
    } catch {
      // Provider errors may have throwing getters or contain secrets. A failed
      // diagnostic must never prevent the Queue retry after a D1/R2/KV failure.
      outcomes.push({ action: "retry", reason: "processing_failed" });
      message.retry?.();
    }
  }
  return outcomes;
}

