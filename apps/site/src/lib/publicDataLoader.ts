/**
 * Build-only snapshot projection PoC (MIG-0401).
 * This is NOT a request handler or a replacement for the request-time visibility gateway.
 * Runtime reads are injected so Astro builds can use local fixtures or a read-only R2 client.
 */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

export type SnapshotKind = "video" | "user" | "event";

/**
 * Public DTOs (MIG-0403). Field names follow the CURRENT columns the three
 * public pages read (`app/(public)/[id]`, `event/[id]`, `user/[id]`), so the
 * snapshot generator can project them 1:1. Only public-page fields; values
 * that change faster than a build (likes, slot counts, viewer state) are
 * Island/API data (D-09) and never part of the snapshot.
 */
export interface BasePublicSnapshot {
  readonly kind: SnapshotKind;
  readonly id: string;
  readonly title: string;
}

export interface VideoPublicSnapshot extends BasePublicSnapshot {
  readonly kind: "video";
  /** `youtube_video_id`; also the alias URL `/{youtubeVideoId}` and the canonical path. */
  readonly youtubeVideoId?: string;
  /** `creator_display_name`. */
  readonly creatorName?: string;
  /** `creator_x_user_id`. */
  readonly creatorXUserId?: string;
  /** `creator_icon_url` (already the public projected icon). */
  readonly creatorIconUrl?: string;
  /** CURRENT `creatorHref` condition: the creator has a public profile. */
  readonly creatorHasPublicProfile?: boolean;
  readonly creatorYoutubeChannelUrl?: string;
  /** `scheduled_time`, unix seconds. */
  readonly scheduledTime?: number;
  readonly music?: string;
  readonly credit?: string;
  readonly introComment?: string;
  readonly highlights?: string;
}

export interface UserPublicSnapshot extends BasePublicSnapshot {
  readonly kind: "user";
  /** `x_name`. */
  readonly name?: string;
  /** `icon_url` (already the public projected icon). */
  readonly iconUrl?: string;
  readonly profileText?: string;
  readonly youtubeChannelUrl?: string;
}

export interface EventPublicSnapshot extends BasePublicSnapshot {
  readonly kind: "event";
  readonly explanation?: string;
  /** `img_url`. */
  readonly imageUrl?: string;
  /** `icon_url`. */
  readonly iconUrl?: string;
  /** Build-time `eventStatusLabel(computeEventStatus(event))` (live status is MIG-0502). */
  readonly statusLabel?: string;
  readonly periodLabel?: string;
  /** CURRENT entry action at build time: reserve / submit / none. */
  readonly entryAction?: "reserve" | "submit";
}

export type PublicSnapshot = VideoPublicSnapshot | UserPublicSnapshot | EventPublicSnapshot;

export type SnapshotSource = Readonly<{
  read(key: string): Promise<Uint8Array | null>;
}>;
export type SnapshotManifest = Readonly<{
  schemaVersion: 1;
  generation: string;
  allowedKeys: readonly string[];
  blockedKeys: readonly string[];
}>;
export type SnapshotBuildMetrics = {
  reads: number;
  bytes: number;
  parseMs: number;
  accepted: number;
  rejected: number;
};
export type SnapshotLoadOptions = Readonly<{
  manifest: SnapshotManifest | null;
  generation: string;
  maxBytes?: number;
  metrics?: SnapshotBuildMetrics;
}>;
type SnapshotEnvelope = {
  schemaVersion: number;
  generation: string;
  key: string;
  visibility: string;
  sha256: string;
  payload: unknown;
};

export const MAX_OBJECT_BYTES = 2 * 1024 * 1024;
// CURRENT ids may start with `_` or `-`: X handles `[a-z0-9_]{1,20}`, event ids
// `[A-Za-z0-9_-]{1,64}` (src/lib/event/eventForm.ts) and `v_<uuid>` video ids. Same leading set as
// routeMap.ts SAFE_ID_PATTERN; `.`, `/` and backslash stay rejected so ids are never path segments.
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const HEX_256 = /^[a-f0-9]{64}$/;
const decode = new TextDecoder("utf-8", { fatal: true });

// JSON.parse validates syntax but silently retains the last duplicate member.
// The producer writes JSON.stringify output, so duplicate names (including
// equivalent escaped spellings) cannot be an unambiguous snapshot receipt.
// Scan the validated text iteratively; separate objects may reuse names.
export function parseUniqueSnapshotJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const stack: (Set<string> | null)[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? new Set() : null);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === '"') {
      const start = i++;
      let escaped = false;
      while (text[i] !== '"') {
        if (text[i] === "\\") { escaped = true; i++; }
        i++;
      }
      let next = i + 1;
      while (text[next] === " " || text[next] === "\t" ||
          text[next] === "\r" || text[next] === "\n") next++;
      if (text[next] !== ":") continue;
      const members = stack[stack.length - 1];
      const key = escaped ? JSON.parse(text.slice(start, i + 1)) : text.slice(start + 1, i);
      if (!members || members.has(key)) throw new Error("Ambiguous snapshot JSON member");
      members.add(key);
    }
  }
  return parsed;
}

export class SnapshotBuildError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "SnapshotBuildError";
  }
}

export function newSnapshotBuildMetrics(): SnapshotBuildMetrics {
  return { reads: 0, bytes: 0, parseMs: 0, accepted: 0, rejected: 0 };
}

function reject(metrics: SnapshotBuildMetrics, code: string, message: string): never {
  metrics.rejected += 1;
  throw new SnapshotBuildError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

/** Clamp text; anything that is not a non-empty string is dropped. */
function text(value: unknown, max: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.slice(0, max) : undefined;
}

/** http(s) URL or same-site path only; never let URL-parser normalization turn a path into an external host. */
function publicUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const url = value.trim();
  if (!url || url.length > 2048) return undefined;
  if (url.startsWith("/")) {
    // Network-path references can match the synthetic base origin while
    // still selecting a different host when rendered on the real site.
    if (url.startsWith("//")) return undefined;
    // WHATWG URL strips embedded tabs/CR/LF, so "/\\t/evil.example" resolves
    // to "//evil.example" unless forbidden characters are rejected first.
    if (/[\\\u0000-\u0020\u007f]/.test(url)) return undefined;
    try {
      const base = "https://snapshot.invalid";
      return new URL(url, base).origin === base ? url : undefined;
    } catch {
      return undefined;
    }
  }
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function withDefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

function validatedPublicDto(value: unknown): PublicSnapshot | null {
  if (!isRecord(value)) return null;
  const { kind, id, title } = value;
  if (
    !["video", "user", "event"].includes(String(kind)) ||
    typeof id !== "string" || !ID_PATTERN.test(id) ||
    typeof title !== "string" || title.length === 0 || title.length > 300
  ) return null;
  // Strict projection. Never forward unknown metadata or private attributes.
  if (kind === "video") {
    const youtubeVideoId = typeof value.youtubeVideoId === "string" && YOUTUBE_ID_PATTERN.test(value.youtubeVideoId)
      ? value.youtubeVideoId
      : undefined;
    const scheduledTime = Number.isSafeInteger(value.scheduledTime) && (value.scheduledTime as number) > 0
      ? value.scheduledTime as number
      : undefined;
    return withDefined<VideoPublicSnapshot>({
      kind: "video", id, title,
      youtubeVideoId,
      creatorName: text(value.creatorName, 100),
      // Same pattern as the user page id: CURRENT stores handles up to 64 chars (legacy/normalize.ts)
      // and renders any stored value as `/user/${id}`, so a stricter X-handle check would drop creators.
      creatorXUserId: typeof value.creatorXUserId === "string" && ID_PATTERN.test(value.creatorXUserId) ? value.creatorXUserId : undefined,
      creatorIconUrl: publicUrl(value.creatorIconUrl),
      creatorHasPublicProfile: value.creatorHasPublicProfile === true ? true : undefined,
      creatorYoutubeChannelUrl: publicUrl(value.creatorYoutubeChannelUrl),
      scheduledTime,
      music: text(value.music, 500),
      credit: text(value.credit, 500),
      introComment: text(value.introComment, 5000),
      highlights: text(value.highlights, 5000),
    });
  }
  if (kind === "user") {
    return withDefined<UserPublicSnapshot>({
      kind: "user", id, title,
      name: text(value.name, 100),
      iconUrl: publicUrl(value.iconUrl),
      profileText: text(value.profileText, 5000),
      youtubeChannelUrl: publicUrl(value.youtubeChannelUrl),
    });
  }
  return withDefined<EventPublicSnapshot>({
    kind: "event", id, title,
    explanation: text(value.explanation, 5000),
    imageUrl: publicUrl(value.imageUrl),
    iconUrl: publicUrl(value.iconUrl),
    statusLabel: text(value.statusLabel, 50),
    periodLabel: text(value.periodLabel, 200),
    entryAction: value.entryAction === "reserve" || value.entryAction === "submit" ? value.entryAction : undefined,
  });
}

function checkedManifest(manifest: SnapshotManifest | null, generation: string, metrics: SnapshotBuildMetrics): SnapshotManifest {
  if (!manifest || manifest.schemaVersion !== 1 ||
    typeof manifest.generation !== "string" || manifest.generation !== generation ||
    !Array.isArray(manifest.allowedKeys) || !Array.isArray(manifest.blockedKeys) ||
    !manifest.allowedKeys.every(k => typeof k === "string") ||
    !manifest.blockedKeys.every(k => typeof k === "string")) {
    return reject(metrics, "MANIFEST_UNAVAILABLE", "Snapshot build visibility manifest missing, stale or invalid");
  }
  return manifest;
}

const ENTITY_KEY_PATTERN = /^snapshot\/(video|user|event)\/[a-zA-Z0-9_-]+\.json$/;
/** CURRENT `GET /api/public/about-stats` (RH-026) as one build-time object. */
export const ABOUT_STATS_KEY = "snapshot/about-stats/current.json";

export type AboutStatsSnapshot = Readonly<{ publicVideos: number; creators: number; events: number }>;

/** CURRENT `AboutStats.normalizeStats`: three safe non-negative integers or nothing. */
function validatedAboutStats(value: unknown): AboutStatsSnapshot | null {
  if (!isRecord(value)) return null;
  const publicVideos = Number(value.publicVideos);
  const creators = Number(value.creators);
  const events = Number(value.events);
  for (const n of [publicVideos, creators, events]) {
    if (!Number.isSafeInteger(n) || n < 0) return null;
  }
  return { publicVideos, creators, events };
}

/**
 * Verified envelope payload: manifest, key, size, JSON, generation, visibility and digest checks.
 * Shared by every snapshot kind; the caller projects the payload strictly.
 */
async function readVerifiedPayload(
  source: SnapshotSource,
  key: string,
  options: SnapshotLoadOptions,
  metrics: SnapshotBuildMetrics,
  keyPattern: RegExp,
): Promise<unknown> {
  // A readonly view does not freeze an injected caller's configuration.
  // Pin this read's generation, manifest membership arrays and byte limit.
  const { generation, manifest: configuredManifest, maxBytes: configuredMaxBytes } = options;
  const manifest = checkedManifest(configuredManifest, generation, metrics);
  const { allowedKeys, blockedKeys } = manifest;
  if (typeof key !== "string" || !keyPattern.test(key)) {
    return reject(metrics, "INVALID_KEY", "Invalid snapshot key");
  }
  if (blockedKeys.includes(key) || !allowedKeys.includes(key)) {
    return reject(metrics, "NOT_PUBLIC", "Snapshot denied by visibility manifest");
  }
  const maxBytes = configuredMaxBytes ?? MAX_OBJECT_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_OBJECT_BYTES) {
    return reject(metrics, "INVALID_LIMIT", "Invalid snapshot byte limit");
  }
  metrics.reads += 1;
  let bytes: Uint8Array | null;
  try {
    bytes = await source.read(key);
  } catch {
    return reject(metrics, "SOURCE_UNAVAILABLE", "Snapshot source unavailable");
  }
  // Do not let an asynchronous source switch the admitted generation or
  // policy while bytes are pending. Recheck this key's membership in-place
  // as well, without copying or revalidating the whole inventory per read.
  if (options.generation !== generation || options.manifest !== manifest ||
      manifest.schemaVersion !== 1 || manifest.generation !== generation ||
      manifest.allowedKeys !== allowedKeys || manifest.blockedKeys !== blockedKeys) {
    return reject(metrics, "MANIFEST_UNAVAILABLE", "Snapshot admission changed during source read");
  }
  if (options.maxBytes !== configuredMaxBytes) {
    return reject(metrics, "INVALID_LIMIT", "Snapshot byte limit changed during source read");
  }
  if (blockedKeys.includes(key) || !allowedKeys.includes(key)) {
    return reject(metrics, "NOT_PUBLIC", "Snapshot denied by visibility manifest");
  }
  // Only the explicit null source sentinel denotes an optional missing object.
  // Do not turn malformed adapter receipts into a silent sitemap omission.
  if (bytes === null) return reject(metrics, "SNAPSHOT_MISSING", "Public snapshot missing");
  const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
  const tag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
  const byteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
  if (tag.call(bytes) !== "Uint8Array") {
    return reject(metrics, "INVALID_SIZE", "Snapshot exceeds build size limit or is invalid");
  }
  // The decoder consumes the intrinsic byte view, not an instance's
  // shadowable byteLength. Bind both the cap and metrics to that same view.
  const size = byteLength.call(bytes) as number;
  if (size > maxBytes || size === 0) {
    return reject(metrics, "INVALID_SIZE", "Snapshot exceeds build size limit or is invalid");
  }
  metrics.bytes += size;
  const start = performance.now();
  let parsed: unknown;
  try {
    parsed = parseUniqueSnapshotJson(decode.decode(bytes));
  } catch {
    return reject(metrics, "INVALID_JSON", "Snapshot is not valid JSON/UTF-8");
  } finally {
    metrics.parseMs += performance.now() - start;
  }
  if (!isRecord(parsed)) return reject(metrics, "INVALID_ENVELOPE", "Snapshot envelope invalid");
  const envelope = parsed as SnapshotEnvelope;
  if (envelope.schemaVersion !== 1 || envelope.generation !== generation || envelope.key !== key) {
    return reject(metrics, "GENERATION_MISMATCH", "Snapshot generation, schema or key mismatch");
  }
  if (envelope.visibility !== "public") return reject(metrics, "NOT_PUBLIC", "Snapshot marked nonpublic");
  if (typeof envelope.sha256 !== "string" || !HEX_256.test(envelope.sha256)) {
    return reject(metrics, "INVALID_HASH", "Snapshot digest missing");
  }
  if (!Object.hasOwn(envelope, "payload")) {
    return reject(metrics, "INVALID_ENVELOPE", "Snapshot payload missing");
  }
  let actualHash: string;
  try {
    // JSON.parse admits overflowed numeric literals, but JSON.stringify
    // silently serializes Infinity as null. The producer cannot emit that
    // representation. Reject it instead of verifying a different payload.
    const serialized = JSON.stringify(envelope.payload, (_key, value) => {
      if (typeof value === "number" && !Number.isFinite(value)) throw new Error("nonfinite snapshot number");
      return value;
    });
    actualHash = createHash("sha256").update(serialized).digest("hex");
  } catch {
    return reject(metrics, "INVALID_PAYLOAD", "Snapshot payload cannot be hashed safely");
  }
  if (actualHash !== envelope.sha256) return reject(metrics, "HASH_MISMATCH", "Snapshot digest mismatch");
  return envelope.payload;
}

/**
 * Strictly read a versioned, SHA-verified public-only projection.
 * Fail closed on private, stale, invalid, missing or oversized inputs.
 * Does not call D1, Queue, HTTP or production Workers.
 */
export async function loadPublicBuildSnapshot(
  source: SnapshotSource,
  key: string,
  options: SnapshotLoadOptions,
): Promise<PublicSnapshot> {
  const metrics = options.metrics ?? newSnapshotBuildMetrics();
  const payload = await readVerifiedPayload(source, key, options, metrics, ENTITY_KEY_PATTERN);
  const dto = validatedPublicDto(payload);
  if (!dto) return reject(metrics, "INVALID_PAYLOAD", "Snapshot public DTO invalid");
  const expectedKey = `snapshot/${dto.kind}/${dto.id}.json`;
  if (expectedKey !== key) return reject(metrics, "ENTITY_MISMATCH", "Snapshot entity ID does not match key");
  metrics.accepted += 1;
  return dto;
}

/** Listing artifacts rendered at build time by `/list`, `/recommend`, `/trending` (MIG-0505). */
/** Build-time public video URL candidates for sitemap, from CURRENT recent list (MIG-0621). */
export const SITEMAP_VIDEOS_KEY = "snapshot/sitemap/videos.json";

export interface SitemapVideoRow {
  id: string;
  youtube_video_id: string | null;
  scheduled_time: number | null;
}

export interface SitemapVideoSnapshot {
  generated_at: number | null;
  videos: SitemapVideoRow[];
}

/** Same manifest/generation/hash/visibility checks as every other public build snapshot. */
export async function loadSitemapVideosSnapshot(
  source: SnapshotSource,
  options: SnapshotLoadOptions,
): Promise<SitemapVideoSnapshot> {
  const metrics = options.metrics ?? newSnapshotBuildMetrics();
  const payload = await readVerifiedPayload(
    source, SITEMAP_VIDEOS_KEY, options, metrics, /^snapshot\/sitemap\/videos\.json$/,
  );
  if (!isRecord(payload) ||
    !(payload.generated_at === null || typeof payload.generated_at === "number" && Number.isFinite(payload.generated_at)) ||
    !Array.isArray(payload.videos) || payload.videos.length > 500 ||
    !payload.videos.every((row: unknown) =>
      isRecord(row) &&
      typeof row.id === "string" && row.id.length > 0 &&
      (row.youtube_video_id === null || typeof row.youtube_video_id === "string") &&
      (row.scheduled_time === null || typeof row.scheduled_time === "number" && Number.isFinite(row.scheduled_time))
    )) {
    return reject(metrics, "INVALID_PAYLOAD", "Sitemap video snapshot payload invalid");
  }
  metrics.accepted += 1;
  return payload as unknown as SitemapVideoSnapshot;
}

export const LIST_FIRST_PAGE_KEY = "snapshot/list/first-page.json";
export const RECOMMEND_KEY = "snapshot/recommend/current.json";
export const TRENDING_KEY = "snapshot/trending/current.json";
/** CURRENT `top.json` as one build-time object for `/` (MIG-0506). */
export const TOP_KEY = "snapshot/top/current.json";
const LISTING_KEY_PATTERN = /^snapshot\/(list\/first-page|recommend\/current|trending\/current|top\/current)\.json$/;

/**
 * Verified payload of a listing snapshot (same manifest/generation/sha256/visibility checks as every kind).
 * The caller projects it with CURRENT's public-only normalizers, which drop every non-public row.
 */
export async function loadListingPayload(
  source: SnapshotSource,
  key: string,
  options: SnapshotLoadOptions,
): Promise<unknown> {
  const metrics = options.metrics ?? newSnapshotBuildMetrics();
  const payload = await readVerifiedPayload(source, key, options, metrics, LISTING_KEY_PATTERN);
  metrics.accepted += 1;
  return payload;
}

/** CURRENT `videos/{id}.json` artifact, one snapshot per public video (MIG-0507). */
const VIDEO_DETAIL_KEY = /^snapshot\/video-detail\/[A-Za-z0-9_-]{1,64}\.json$/;

/** Allowed, not blocked, well-formed video detail keys of a manifest. */
export function videoDetailKeys(manifest: SnapshotManifest): string[] {
  return manifest.allowedKeys.filter((key) => VIDEO_DETAIL_KEY.test(key) && !manifest.blockedKeys.includes(key));
}

export async function loadVideoDetailPayload(
  source: SnapshotSource,
  key: string,
  options: SnapshotLoadOptions,
): Promise<unknown> {
  const metrics = options.metrics ?? newSnapshotBuildMetrics();
  const payload = await readVerifiedPayload(source, key, options, metrics, VIDEO_DETAIL_KEY);
  metrics.accepted += 1;
  return payload;
}

/** Same fail-closed checks as entities; the payload is the three RH-026 counts (MIG-0501). */
export async function loadAboutStatsSnapshot(
  source: SnapshotSource,
  options: SnapshotLoadOptions,
): Promise<AboutStatsSnapshot> {
  const metrics = options.metrics ?? newSnapshotBuildMetrics();
  const payload = await readVerifiedPayload(source, ABOUT_STATS_KEY, options, metrics, /^snapshot\/about-stats\/current\.json$/);
  const stats = validatedAboutStats(payload);
  if (!stats) return reject(metrics, "INVALID_PAYLOAD", "About stats payload invalid");
  metrics.accepted += 1;
  return stats;
}

/** Optional build-time X icon map projection (MIG-0511).
 * Keep the manifest/generation/digest/private fences used by every snapshot.
 */
export const PUBLIC_X_ICON_MAP_KEY = "snapshot/public-x-icon-map/current.json";

export async function loadPublicXIconMapPayload(
  source: SnapshotSource,
  options: SnapshotLoadOptions,
): Promise<unknown> {
  const metrics = options.metrics ?? newSnapshotBuildMetrics();
  const payload = await readVerifiedPayload(
    source,
    PUBLIC_X_ICON_MAP_KEY,
    options,
    metrics,
    /^snapshot\/public-x-icon-map\/current\.json$/,
  );
  metrics.accepted += 1;
  return payload;
}

/**
 * Public event object keys (MIG-0502). The payloads are CURRENT's `events/index.json`,
 * `events/{id}.json` and `events/{id}/release.v1.json` as they are; the normalizers stay CURRENT's
 * (`staticEvents*Core`, imported by `eventData.ts`) so the visibility fences cannot drift.
 */
export const EVENT_INDEX_KEY = "snapshot/event-index/current.json";
export const EVENT_DETAIL_KEY_PATTERN = /^snapshot\/event-detail\/([a-zA-Z0-9_-]{1,128})\.json$/;
export const EVENT_RELEASE_KEY_PATTERN = /^snapshot\/event-release\/([a-zA-Z0-9_-]{1,128})\.json$/;
export const eventDetailKey = (id: string): string => `snapshot/event-detail/${id}.json`;
export const eventReleaseKey = (id: string): string => `snapshot/event-release/${id}.json`;

/** Verified raw payload of one event object (manifest, generation, visibility, hash). Throws SnapshotBuildError. */
export async function loadEventPayloadSnapshot(
  source: SnapshotSource,
  key: string,
  options: SnapshotLoadOptions,
): Promise<unknown> {
  const metrics = options.metrics ?? newSnapshotBuildMetrics();
  const pattern = key === EVENT_INDEX_KEY
    ? /^snapshot\/event-index\/current\.json$/
    : key.startsWith("snapshot/event-release/") ? EVENT_RELEASE_KEY_PATTERN : EVENT_DETAIL_KEY_PATTERN;
  const payload = await readVerifiedPayload(source, key, options, metrics, pattern);
  metrics.accepted += 1;
  return payload;
}
/** CURRENT `users/index.json` (the R2 object `/user` reads) as one build-time object (MIG-0504). */
export const USERS_INDEX_KEY = "snapshot/users-index/current.json";
/**
 * CURRENT `users/<id>.json` and its paged siblings (`users/<id>/works/<n>.json`, `collabs/<n>.json`) as
 * build-time objects: `snapshot/user-profile/<x-id>[.works.<n>|.collabs.<n>].json` (n = 2..5).
 */
const USER_PROFILE_KEY_PATTERN = /^snapshot\/user-profile\/[a-z0-9_]{1,20}(\.(works|collabs)\.[2-9])?\.json$/;

export function userProfileSnapshotKey(xId: string, section?: "works" | "collabs", page?: number): string {
  return section && page
    ? `snapshot/user-profile/${xId}.${section}.${page}.json`
    : `snapshot/user-profile/${xId}.json`;
}

/**
 * Same fail-closed envelope checks as entities; the payload is returned as the CURRENT R2 JSON object.
 * The caller projects it with CURRENT `normalizeStaticUserProfile` / `normalizeStaticUsersIndex`, which
 * forward only known fields and drop non-public videos.
 */
async function loadPublicRecord(
  source: SnapshotSource,
  key: string,
  options: SnapshotLoadOptions,
  keyPattern: RegExp,
): Promise<Record<string, unknown>> {
  const metrics = options.metrics ?? newSnapshotBuildMetrics();
  const payload = await readVerifiedPayload(source, key, options, metrics, keyPattern);
  if (!isRecord(payload)) return reject(metrics, "INVALID_PAYLOAD", "Snapshot payload is not an object");
  metrics.accepted += 1;
  return payload;
}

export function loadUserProfileSnapshot(
  source: SnapshotSource,
  key: string,
  options: SnapshotLoadOptions,
): Promise<Record<string, unknown>> {
  return loadPublicRecord(source, key, options, USER_PROFILE_KEY_PATTERN);
}

export function loadUsersIndexSnapshot(
  source: SnapshotSource,
  options: SnapshotLoadOptions,
): Promise<Record<string, unknown>> {
  return loadPublicRecord(source, USERS_INDEX_KEY, options, /^snapshot\/users-index\/current\.json$/);
}
