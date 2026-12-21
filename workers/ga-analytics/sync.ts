/**
 * GA4 trending 同期: D1 公開作品 → GA4 report → rank → analytics/trending.json。
 * D1失敗時はR2 putしない。GA4失敗時は旧ランキングの公開撤回をR2へ反映する。
 */
import { cancelR2BodyBestEffort } from "../../src/lib/r2Body.ts";
import { ExternalRequestBudget } from "../shared/externalApi.ts";
import { safeErrorSummary } from "../shared/safeLog.ts";
import {
  STATIC_R2_MAX_AGE_SEC,
  staticR2CacheControl,
} from "../shared/staticR2CacheControl.ts";
import {
  fetchVideoViewPeriods,
  formatGa4QuotaLogFields,
} from "./dataApi.ts";
import type { Ga4DataApiEnv, VideoViewPeriods } from "./dataApi.ts";
import { rankTrendingItems } from "./ranking.ts";
import {
  normalizeStaticTrending,
  TRENDING_MAX_FUTURE_SKEW_SEC,
} from "../../src/lib/publicData/staticTrendingCore.ts";
import { loadRecentListFromD1 } from "./recentFromD1.ts";
import type { RecentListPayload, TrendingItem } from "./ranking.ts";

export const GA4_TRENDING_OUTPUT_KEY = "analytics/trending.json";
export const GA4_TRENDING_CACHE_CONTROL = staticR2CacheControl(
  STATIC_R2_MAX_AGE_SEC.trending,
  3600,
);
export const GA4_TRENDING_MAX_OBJECT_BYTES = 1024 * 1024;
export const TRENDING_SCHEMA_VERSION = 1;
// An old artifact generated in the far future never becomes stale on the
// public reader (it clamps negative age to zero). Do not let GA4 failure or
// an orphan-only report preserve its freshness forever.
export { TRENDING_MAX_FUTURE_SKEW_SEC };

function hasTrustworthyTrendingTimestamp(generatedAt: number): boolean {
  return Number.isSafeInteger(generatedAt) &&
    generatedAt >= 0 &&
    generatedAt <= Math.floor(Date.now() / 1000) + TRENDING_MAX_FUTURE_SKEW_SEC;
}
export const TRENDING_RANKING_RULE = [
  "views_2d_desc",
  "views_5d_desc",
  "views_7d_desc",
  "views_30d_desc",
  "video_id_asc",
] as const;

export interface TrendingWindowRange {
  start_date: string;
  end_date: string;
}

export interface TrendingOutputPayload {
  schema_version: number;
  generated_at: number;
  source: "ga4";
  ranking_rule: readonly string[];
  windows: {
    views_2d: TrendingWindowRange;
    views_5d: TrendingWindowRange;
    views_7d: TrendingWindowRange;
    views_30d: TrendingWindowRange;
  };
  items: TrendingItem[];
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function utcDaysAgo(days: number, now = new Date()): string {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() - days);
  return formatUtcDate(date);
}

export function buildTrendingWindows(now = new Date()): TrendingOutputPayload["windows"] {
  const endDate = formatUtcDate(now);
  return {
    views_2d: { start_date: utcDaysAgo(1, now), end_date: endDate },
    views_5d: { start_date: utcDaysAgo(4, now), end_date: endDate },
    views_7d: { start_date: utcDaysAgo(6, now), end_date: endDate },
    views_30d: { start_date: utcDaysAgo(29, now), end_date: endDate },
  };
}

export function publicRecentIds(recent: RecentListPayload): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(recent.items)) return ids;
  for (const item of recent.items) {
    if (item && typeof item === "object" && !Array.isArray(item) &&
      "status" in item && item.status === "public" &&
      "id" in item && typeof item.id === "string" && item.id.trim() &&
      "title" in item && typeof item.title === "string" && item.title.trim()) {
      ids.add(item.id.trim());
    }
  }
  return ids;
}

export function countMatchedVideos(
  recent: RecentListPayload,
  periods: readonly Pick<VideoViewPeriods, "video_id" | "views_2d" | "views_5d" | "views_7d" | "views_30d">[],
): number {
  const recentIds = publicRecentIds(recent);
  const matchedIds = new Set<string>();
  for (const period of periods) {
    // Count the same valid public inputs that the ranking boundary admits,
    // rather than reporting malformed other windows as successful matches.
    if (
      Number.isSafeInteger(period.views_2d) && period.views_2d >= 0 &&
      Number.isSafeInteger(period.views_5d) && period.views_5d >= 0 &&
      Number.isSafeInteger(period.views_7d) && period.views_7d >= 0 &&
      Number.isSafeInteger(period.views_30d) && period.views_30d >= 1 &&
      recentIds.has(period.video_id)
    ) {
      matchedIds.add(period.video_id);
    }
  }
  return matchedIds.size;
}

export interface Ga4TrendingSyncEnv extends Ga4DataApiEnv {
  DB: D1Database;
  R2: R2Bucket;
  GA4_SYNC_ENABLED?: string;
}

export interface Ga4TrendingSyncResult {
  processed: number;
  failed: number;
  skipped: number;
  external_api_calls: number;
  d1_changes: number;
  retry_count: number;
}

function isGa4SyncEnabled(env: Ga4TrendingSyncEnv): boolean {
  return env.GA4_SYNC_ENABLED?.trim() === "1";
}

function hasRequiredGa4Config(env: Ga4TrendingSyncEnv): boolean {
  return Boolean(
    env.GA4_PROPERTY_ID?.trim() &&
      env.GA4_SERVICE_ACCOUNT_EMAIL?.trim() &&
      env.GA4_SERVICE_ACCOUNT_PRIVATE_KEY?.trim() &&
      env.R2 &&
      env.DB &&
      env.KV,
  );
}

function emptyResult(
  counters: Pick<Ga4TrendingSyncResult, "processed" | "failed" | "skipped">,
): Ga4TrendingSyncResult {
  return {
    ...counters,
    external_api_calls: 0,
    d1_changes: 0,
    retry_count: 0,
  };
}

function logGa4TrendingEvent(
  event: Record<string, unknown>,
): void {
  console.log(JSON.stringify(event));
}

function isOversizedR2Object(
  object: { size?: number },
  maxBytes: number,
): boolean {
  return (
    typeof object.size === "number" &&
    (!Number.isSafeInteger(object.size) || object.size < 0 || object.size > maxBytes)
  );
}

const GA4_SYNC_UTF8_ENCODER = new TextEncoder();

function isOversizedUtf8Text(text: string, maxBytes: number): boolean {
  // UTF-8 never uses fewer bytes than UTF-16 code units. Avoid encoding the
  // usual small ASCII artifact; count real bytes when multibyte is possible.
  return (
    text.length > maxBytes ||
    (text.length * 3 > maxBytes &&
      GA4_SYNC_UTF8_ENCODER.encode(text).byteLength > maxBytes)
  );
}

// Keep the original R2 bytes only when they contain known public fields.
// The public reader normalizes/strips unknown keys: comparing its DTO with
// D1 cannot prove that the underlying R2 JSON is free of private metadata.
// A duplicate JSON key is also dangerous: JSON.parse discards an earlier
// value which remains readable in the raw public R2 object.
const RETAINED_TRENDING_TOP_KEYS = new Set([
  "schema_version", "generated_at", "source", "ranking_rule", "windows", "items",
]);
const RETAINED_TRENDING_ITEM_KEYS = new Set([
  "id", "title", "youtube_video_id", "display_name", "icon_url",
  "primary_event_id", "primary_event_title", "scheduled_time", "status",
  "views_2d", "views_5d", "views_7d", "views_30d", "rank", "video_id",
]);
const RETAINED_TRENDING_WINDOW_KEYS = new Set([
  "views_2d", "views_5d", "views_7d", "views_30d",
]);
const RETAINED_TRENDING_DATE_KEYS = new Set(["start_date", "end_date"]);

function hasOnlyRetainedKeys(value: unknown, allowed: ReadonlySet<string>): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.has(key));
}

function isCanonicalRetainedTrendingWire(raw: string, payload: TrendingOutputPayload): boolean {
  if (!hasOnlyRetainedKeys(payload, RETAINED_TRENDING_TOP_KEYS)) return false;
  // JSON.parse silently accepts duplicate keys. Never keep the original wire
  // bytes if they contain data that a parsed/normalized comparison cannot see.
  if (JSON.stringify(payload) !== raw) return false;
  if (payload.source !== undefined && payload.source !== "ga4") return false;
  if (payload.ranking_rule !== undefined && (
    !Array.isArray(payload.ranking_rule) ||
    payload.ranking_rule.some((rule) => !TRENDING_RANKING_RULE.some((allowed) => allowed === rule))
  )) return false;
  if (payload.windows !== undefined) {
    if (!hasOnlyRetainedKeys(payload.windows, RETAINED_TRENDING_WINDOW_KEYS)) return false;
    for (const value of Object.values(payload.windows)) {
      if (!hasOnlyRetainedKeys(value, RETAINED_TRENDING_DATE_KEYS) ||
        typeof value.start_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.start_date) ||
        typeof value.end_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value.end_date)) {
        return false;
      }
    }
  }
  return Array.isArray(payload.items) &&
    payload.items.every((item) => {
      if (!hasOnlyRetainedKeys(item, RETAINED_TRENDING_ITEM_KEYS)) return false;
      // The GA4 writer emits safe nonnegative integer counters. The public
      // normalizer preserves legacy null/empty defaults, decimal strings and
      // fractions, but rejects booleans/objects; even its valid normalized DTO
      // cannot authorize retaining those noncanonical raw R2 bytes after
      // a privacy-repair audit. Re-emit canonical counters from D1+views.
      const views = [item.views_2d, item.views_5d, item.views_7d, item.views_30d];
      if (!views.every((value) =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
      ) || typeof item.views_30d !== "number" || item.views_30d < 1) return false;

      // Normalization intentionally converts malformed optional display
      // fields to null/unknown. An object hidden under an allowed key such as
      // icon_url or primary_event_title could therefore compare equal to the
      // current public D1 DTO while raw R2 still leaks nested private fields.
      // Only retain primitive writer-compatible wire values; otherwise
      // regenerate the DTO rather than preserving uninspected original bytes.
      const requiredStrings = ["id", "title", "display_name", "status", "video_id"];
      if (requiredStrings.some((key) =>
        key in item && (typeof item[key] !== "string" || !item[key].trim()),
      )) return false;
      const optionalStrings = [
        "youtube_video_id", "icon_url", "primary_event_id", "primary_event_title",
      ];
      if (optionalStrings.some((key) =>
        key in item && item[key] !== null &&
        (typeof item[key] !== "string" || !item[key].trim()),
      )) return false;
      if ("scheduled_time" in item && item.scheduled_time !== null &&
        (typeof item.scheduled_time !== "number" ||
          !Number.isSafeInteger(item.scheduled_time) || item.scheduled_time < 0)
      ) return false;
      if ("rank" in item && (typeof item.rank !== "number" ||
        !Number.isSafeInteger(item.rank) || item.rank < 1)) return false;
      return true;
    });
}

async function loadRecentListPayload(
  env: Ga4TrendingSyncEnv,
  signal?: AbortSignal,
): Promise<RecentListPayload> {
  return loadRecentListFromD1(env.DB, {}, signal);
}

async function loadExistingTrendingItemCount(
  env: Ga4TrendingSyncEnv,
  recent: RecentListPayload,
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  const object = await env.R2.get(GA4_TRENDING_OUTPUT_KEY);
  if (signal?.aborted) {
    await cancelR2BodyBestEffort(object);
    signal.throwIfAborted();
  }
  if (!object) return 0;
  if (isOversizedR2Object(object, GA4_TRENDING_MAX_OBJECT_BYTES)) {
    await cancelR2BodyBestEffort(object);
    return 0;
  }
  const text = await object.text();
  signal?.throwIfAborted();
  // R2 object.size may be absent in mocks/proxies or disagree with the body.
  // Never JSON.parse an oversized artifact, even when metadata looked safe.
  if (isOversizedUtf8Text(text, GA4_TRENDING_MAX_OBJECT_BYTES)) return 0;
  try {
    const payload = JSON.parse(text) as TrendingOutputPayload;
    // Retain only artifacts where the public reader can render every item.
    // ID/status alone are insufficient: title, view windows, rank and video_id
    // also affect the public reader's acceptance of each row.
    const normalized = normalizeStaticTrending(payload);
    if (normalized && !hasTrustworthyTrendingTimestamp(normalized.generatedAt)) return 0;
    if (!isCanonicalRetainedTrendingWire(text, payload)) return 0;
    if (
      !normalized ||
      !Array.isArray(payload.items) ||
      payload.items.length === 0 ||
      normalized.items.length !== payload.items.length
    ) return 0;
    // A last-success ranking may outlive a video's public visibility. Only
    // preserve the artifact if ALL its IDs are still in the current D1
    // allow-list; keeping one old private/deleted row would leak stale data.
    const publicIds = publicRecentIds(recent);
    const retainedIds = new Set<string>();
    for (const item of normalized.items) {
      // The producer emits one ranked row per video. A corrupted old R2
      // artifact with duplicate IDs must not be retained on an empty report.
      if (!publicIds.has(item.id) || retainedIds.has(item.id)) return 0;
      retainedIds.add(item.id);
    }
    // A video can remain public while its linked event has become private.
    // Matching the ID alone would preserve the now-private event title in R2
    // whenever GA4 responds with zero/orphan-only views. Cross-check old
    // display metadata against the CURRENT D1 public projection too.
    const currentRows = rankTrendingItems(recent, normalized.items.map((item) => ({
      video_id: item.id,
      views_2d: item.views_2d,
      views_5d: item.views_5d,
      views_7d: item.views_7d,
      views_30d: item.views_30d,
    })));
    if (currentRows.length !== normalized.items.length) return 0;
    const currentById = new Map(currentRows.map((item) => [item.id, item]));
    for (const item of normalized.items) {
      const current = currentById.get(item.id);
      if (
        !current ||
        // A valid public artifact can still carry a stale/misordered rank.
        // Refuse a last-good short-circuit when the D1-public projection and
        // retained GA4 counters would assign a different canonical rank.
        (item.rank != null && item.rank !== current.rank) ||
        item.title !== current.title ||
        item.icon_url !== current.icon_url ||
        item.primary_event_id !== current.primary_event_id ||
        item.primary_event_title !== current.primary_event_title ||
        item.scheduled_time !== current.scheduled_time ||
        (item.display_name !== "unknown" && item.display_name !== current.display_name) ||
        (item.youtube_video_id !== null && item.youtube_video_id !== current.youtube_video_id)
      ) return 0;
    }
    return normalized.items.length;
  } catch {
    return 0;
  }
}

async function putTrendingPayload(
  env: Ga4TrendingSyncEnv,
  payload: TrendingOutputPayload,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const body = JSON.stringify(payload);
  // The public consumer rejects analytics/trending.json above this cap.
  // Count UTF-8 bytes (not JS UTF-16 units) before replacing last-good R2.
  if (isOversizedUtf8Text(body, GA4_TRENDING_MAX_OBJECT_BYTES)) {
    throw new Error("ga4_trending_output_exceeds_size_limit");
  }
  signal?.throwIfAborted();
  await env.R2.put(GA4_TRENDING_OUTPUT_KEY, body, {
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
      cacheControl: GA4_TRENDING_CACHE_CONTROL,
    },
  });
  // R2 PUT is the commit point. If cancellation arrives while it succeeds,
  // do not report an unwritten failure and trigger duplicate retries.
}

/**
 * A GA4 outage must not preserve an R2 ranking with IDs revoked since its
 * previous generation. D1 has already supplied a complete, current public
 * allow-list (or the caller would have failed before reaching GA4).
 *
 * This is a writer-side safety repair, not a CDN/SSG invalidation guarantee.
 * No extra D1 read is made; a healthy last-good public-only ranking is kept.
 */
async function repairTrendingAfterGa4Failure(
  env: Ga4TrendingSyncEnv,
  recent: RecentListPayload,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const old = await env.R2.get(GA4_TRENDING_OUTPUT_KEY);
  if (signal?.aborted) {
    await cancelR2BodyBestEffort(old);
    signal.throwIfAborted();
  }
  if (!old) return false;

  let retained: TrendingItem[] | null = null;
  let retainedGeneratedAt: number | null = null;
  let shouldRewrite = true;
  if (isOversizedR2Object(old, GA4_TRENDING_MAX_OBJECT_BYTES)) {
    await cancelR2BodyBestEffort(old);
  } else {
    const body = await old.text();
    signal?.throwIfAborted();
    if (!isOversizedUtf8Text(body, GA4_TRENDING_MAX_OBJECT_BYTES)) {
      try {
        const payload = JSON.parse(body) as TrendingOutputPayload;
        const normalized = normalizeStaticTrending(payload);
        if (
          normalized &&
          hasTrustworthyTrendingTimestamp(normalized.generatedAt) &&
          Array.isArray(payload.items) &&
          normalized.items.length === payload.items.length &&
          normalized.items.length <= 200
        ) {
          const publicIds = publicRecentIds(recent);
          const distinct = new Set(normalized.items.map((item) => item.id));
          if (distinct.size === normalized.items.length) {
            const visible = normalized.items.filter((item) => publicIds.has(item.id));
            // Even if all video IDs remain public, a linked event may have
            // become private, or its title/creator/icon may have changed.
            // Build using the CURRENT D1 public DTO, not cached R2 metadata.
            const periods = visible.map((item) => ({
              video_id: item.id,
              views_2d: item.views_2d,
              views_5d: item.views_5d,
              views_7d: item.views_7d,
              views_30d: item.views_30d,
            }));
            const current = rankTrendingItems(recent, periods);
            const displayFields = [
              "id", "title", "youtube_video_id", "display_name",
              "icon_url", "primary_event_id", "primary_event_title",
              "scheduled_time", "status", "rank", "video_id",
            ] as const;
            const entirelyCurrent =
              isCanonicalRetainedTrendingWire(body, payload) &&
              visible.length === normalized.items.length &&
              current.length === normalized.items.length &&
              current.every((row, index) => {
                const prior = normalized.items[index];
                return displayFields.every(
                  (field) => row[field] === (field === "video_id"
                    ? (prior.video_id ?? prior.id)
                    : prior[field]),
                );
              });
            if (entirelyCurrent) {
              shouldRewrite = false;
            } else {
              retained = current;
              // Reused GA4 counters are still old measurements. A privacy
              // rewrite must not masquerade as a freshly collected report.
              const oldDate = new Date(normalized.generatedAt * 1000);
              if (retained.length > 0 && Number.isFinite(oldDate.getTime())) {
                retainedGeneratedAt = normalized.generatedAt;
              } else {
                retained = [];
              }
            }
          }
        }
      } catch {
        // Malformed/untrustworthy old artifact: replace it with an empty,
        // reader-compatible payload rather than keeping unknown public IDs.
      }
    }
  }

  if (!shouldRewrite) return false;
  const generatedAt = retainedGeneratedAt ?? Math.floor(Date.now() / 1000);
  const rewritten: TrendingOutputPayload = {
    schema_version: TRENDING_SCHEMA_VERSION,
    generated_at: generatedAt,
    source: "ga4",
    ranking_rule: [...TRENDING_RANKING_RULE],
    windows: buildTrendingWindows(new Date(generatedAt * 1000)),
    items: retained ?? [],
  };
  try {
    await putTrendingPayload(env, rewritten, signal);
  } catch (error) {
    if (!(error instanceof Error) ||
      error.message !== "ga4_trending_output_exceeds_size_limit") throw error;
    // A valid public title may grow beyond the R2 public-reader 1 MiB cap.
    // Leaving the old object would also leave any revoked private rows.
    // Publish a bounded empty artifact instead of silently failing repair.
    const clearedAt = Math.floor(Date.now() / 1000);
    await putTrendingPayload(env, {
      ...rewritten,
      generated_at: clearedAt,
      windows: buildTrendingWindows(new Date(clearedAt * 1000)),
      items: [],
    }, signal);
  }
  return true;
}

export async function syncGa4Trending(
  env: Ga4TrendingSyncEnv,
  signal?: AbortSignal,
): Promise<Ga4TrendingSyncResult> {
  signal?.throwIfAborted();
  const enabled = isGa4SyncEnabled(env);
  if (!enabled) {
    // Disabling GA4 stops external analytics calls, not public-visibility
    // revocations. Operators commonly switch the job off during a 429/outage;
    // a previous ranking must not keep now-private rows indefinitely.
    // This path uses one bounded D1 projection and R2 read when available,
    // but never attempts an OAuth or GA4 request.
    let privacyRewriteOnDisabled = false;
    let privacyRepairError: "privacy_repair_failed" | undefined;
    if (env.DB && env.R2) {
      try {
        const recent = await loadRecentListPayload(env, signal);
        if (!Array.isArray(recent.items)) throw new Error("ga4_recent_d1_invalid_result");
        privacyRewriteOnDisabled = await repairTrendingAfterGa4Failure(env, recent, signal);
      } catch {
        signal?.throwIfAborted();
        // D1 and R2 provider exception text may expose credentials or SQL.
        privacyRepairError = "privacy_repair_failed";
      }
    }
    logGa4TrendingEvent({
      service: "flamenode-sync-jobs",
      worker: "sync-jobs",
      job: "ga4-trending-sync",
      enabled: false,
      result: "skipped",
      r2_written: privacyRewriteOnDisabled,
      privacy_rewrite_on_disabled: privacyRewriteOnDisabled,
      ...(privacyRepairError ? { privacy_repair_error: privacyRepairError } : {}),
    });
    return emptyResult({ processed: 0, failed: 0, skipped: 1 });
  }
  if (!hasRequiredGa4Config(env)) {
    // Missing GA4 credentials/KV must not keep revoked videos visible in a
    // previously published R2 ranking. The D1 public projection and R2 may
    // still be available even when the GA4 configuration is incomplete.
    // A failed/partial D1 read cannot authorize rewriting the old ranking.
    let privacyRewriteOnConfigFailure = false;
    let privacyRepairError: "privacy_repair_failed" | undefined;
    if (env.DB && env.R2) {
      try {
        const recent = await loadRecentListPayload(env, signal);
        if (!Array.isArray(recent.items)) throw new Error("ga4_recent_d1_invalid_result");
        privacyRewriteOnConfigFailure = await repairTrendingAfterGa4Failure(
          env, recent, signal,
        );
      } catch (error) {
        signal?.throwIfAborted();
        // GA4 config is already missing; D1/R2 adapter exception messages may
        // include SQL, bound values or signed URLs. The structured log needs
        // only a fixed marker, never a provider-supplied diagnostic string.
        privacyRepairError = "privacy_repair_failed";
      }
    }
    logGa4TrendingEvent({
      service: "flamenode-sync-jobs",
      worker: "sync-jobs",
      job: "ga4-trending-sync",
      enabled: true,
      result: "failed",
      error_name: "config_missing",
      r2_written: privacyRewriteOnConfigFailure,
      privacy_rewrite_on_config_failure: privacyRewriteOnConfigFailure,
      ...(privacyRepairError ? { privacy_repair_error: privacyRepairError } : {}),
    });
    return emptyResult({ processed: 0, failed: 1, skipped: 0 });
  }

  // OAuth token exchange と runReport ページングで共有する外部 API 予算
  const budget = new ExternalRequestBudget(16);
  const startedAt = Date.now();
  let privacyRewriteOnGa4Failure = false;
  let privacyRepairFailedOnGa4Failure = false;

  try {
    const recent = await loadRecentListPayload(env, signal);
    // A successful D1 read with zero public videos invalidates every former
    // public ranking. Avoid a GA4 call, but publish an empty valid artifact so
    // removed/private video IDs cannot persist in R2.
    if (!Array.isArray(recent.items)) throw new Error("ga4_recent_d1_invalid_result");
    if (recent.items.length === 0) {
      const generatedAt = Math.floor(Date.now() / 1000);
      await putTrendingPayload(env, {
        schema_version: TRENDING_SCHEMA_VERSION,
        generated_at: generatedAt,
        source: "ga4",
        ranking_rule: [...TRENDING_RANKING_RULE],
        windows: buildTrendingWindows(new Date(generatedAt * 1000)),
        items: [],
      }, signal);
      logGa4TrendingEvent({
        service: "flamenode-sync-jobs",
        worker: "sync-jobs",
        job: "ga4-trending-sync",
        enabled: true,
        result: "ok",
        reason: "no_public_videos",
        generated_at: generatedAt,
        ranked_videos: 0,
        r2_written: true,
        external_api_calls: 0,
      });
      return emptyResult({ processed: 0, failed: 0, skipped: 0 });
    }
    let report: Awaited<ReturnType<typeof fetchVideoViewPeriods>>;
    try {
      report = await fetchVideoViewPeriods(env, budget, fetch, signal);
    } catch (ga4Error) {
      // A failure to reach GA4 cannot leave now-private R2 rows intact.
      // Still rethrow for normal job retry/error reporting.
      try {
        privacyRewriteOnGa4Failure = await repairTrendingAfterGa4Failure(
          env, recent, signal,
        );
      } catch {
        signal?.throwIfAborted();
        // R2 repair errors may include SQL, object keys or credentials.
        // Preserve the original GA4 retry cause; log only a fixed repair marker.
        privacyRepairFailedOnGa4Failure = true;
      }
      throw ga4Error;
    }
    const { periods, quota } = report;
    const items = rankTrendingItems(recent, periods);
    // A report with rows only for removed/private/unknown videos is just as
    // unusable as an empty GA4 report. Do not replace a working public ranking
    // with [] because the GA4 property temporarily reports unrelated IDs.
    if (items.length === 0) {
      const existingItemCount = await loadExistingTrendingItemCount(env, recent, signal);
      if (existingItemCount > 0) {
        throw new Error("ga4_empty_report_preserving_existing");
      }
    }
    const generatedAt = Math.floor(Date.now() / 1000);
    const outputPayload: TrendingOutputPayload = {
      schema_version: TRENDING_SCHEMA_VERSION,
      generated_at: generatedAt,
      source: "ga4",
      ranking_rule: [...TRENDING_RANKING_RULE],
      // Anchor the four reported windows to the same UTC second as generated_at.
      // Two independent clock reads can straddle UTC midnight.
      windows: buildTrendingWindows(new Date(generatedAt * 1000)),
      items,
    };
    await putTrendingPayload(env, outputPayload, signal);

    logGa4TrendingEvent({
      service: "flamenode-sync-jobs",
      worker: "sync-jobs",
      job: "ga4-trending-sync",
      enabled: true,
      result: "ok",
      generated_at: generatedAt,
      ga_rows: periods.length,
      matched_videos: countMatchedVideos(recent, periods),
      ranked_videos: items.length,
      r2_written: true,
      external_api_calls: budget.used,
      duration_ms: Date.now() - startedAt,
      ...formatGa4QuotaLogFields(quota),
    });

    return {
      processed: items.length,
      failed: 0,
      skipped: 0,
      external_api_calls: budget.used,
      d1_changes: 0,
      retry_count: 0,
    };
  } catch (error) {
    signal?.throwIfAborted();
    logGa4TrendingEvent({
      service: "flamenode-sync-jobs",
      worker: "sync-jobs",
      job: "ga4-trending-sync",
      enabled: true,
      result: "failed",
      r2_written: privacyRewriteOnGa4Failure,
      privacy_rewrite_on_ga4_failure: privacyRewriteOnGa4Failure,
      ...(privacyRepairFailedOnGa4Failure ? { privacy_repair_error: "privacy_repair_failed" } : {}),
      error: safeErrorSummary(error),
      external_api_calls: budget.used,
      duration_ms: Date.now() - startedAt,
    });
    throw error;
  }
}
