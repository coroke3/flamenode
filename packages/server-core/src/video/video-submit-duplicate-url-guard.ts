/**
 * Pure deterministic duplicate video URL / canonical media ID guard
 * for video submit/update APIs (SA-086, SA-088, SA-089).
 *
 * Micro-unit: MIG-0651-u18
 * Zero external dependencies. No input mutation. Deeply frozen outputs.
 */

export const MAX_VIDEO_URL_LENGTH = 2048;
export const MAX_ID_LENGTH = 128;
export const MAX_DUPLICATE_CHECK_VIDEOS = 500;

export const SUPPORTED_VIDEO_PLATFORMS = Object.freeze([
  "youtube",
  "niconico",
  "bilibili",
] as const);

export type VideoPlatform = (typeof SUPPORTED_VIDEO_PLATFORMS)[number];

export const DEFAULT_IGNORED_STATUSES = Object.freeze([
  "withdrawn",
  "rejected",
] as const);

export type DuplicateUrlErrorCode =
  | "OK"
  | "INVALID_INPUT"
  | "INVALID_EVENT_ID"
  | "INVALID_VIDEO_ID"
  | "INVALID_URL"
  | "DISALLOWED_SCHEME"
  | "CONTROL_CHAR_DETECTED"
  | "URL_TOO_LONG"
  | "UNSUPPORTED_PLATFORM"
  | "MALFORMED_MEDIA_ID"
  | "INVALID_RECORDS"
  | "INVALID_RECORD_ENTRY"
  | "RECORD_LIMIT_EXCEEDED"
  | "DUPLICATE_CANONICAL_URL";

export interface CanonicalVideoMedia {
  readonly platform: VideoPlatform;
  readonly mediaId: string;
  readonly canonicalKey: string;
  readonly canonicalUrl: string;
}

export type CanonicalizeVideoUrlSuccess = {
  readonly ok: true;
  readonly platform: VideoPlatform;
  readonly mediaId: string;
  readonly canonicalKey: string;
  readonly canonicalUrl: string;
  readonly originalUrl: string;
};

export type CanonicalizeVideoUrlFailure = {
  readonly ok: false;
  readonly code: Exclude<DuplicateUrlErrorCode, "OK" | "INVALID_EVENT_ID" | "INVALID_VIDEO_ID" | "INVALID_RECORDS" | "INVALID_RECORD_ENTRY" | "RECORD_LIMIT_EXCEEDED" | "DUPLICATE_CANONICAL_URL">;
  readonly reason: string;
};

export type CanonicalizeVideoUrlResult =
  | CanonicalizeVideoUrlSuccess
  | CanonicalizeVideoUrlFailure;

export interface ExistingEventVideoRecord {
  readonly videoId: string;
  readonly eventId: string;
  readonly url: string;
  readonly status?: string;
}

export interface DuplicateUrlPolicy {
  readonly ignoreStatuses?: readonly string[];
  readonly maxExistingVideos?: number;
  readonly enforceUniqueCanonical?: boolean;
}

export interface EvaluateVideoSubmitDuplicateUrlInput {
  readonly eventId: string;
  readonly candidateUrl: string;
  readonly candidateVideoId?: string;
  readonly existingVideos: readonly ExistingEventVideoRecord[];
  readonly policy?: DuplicateUrlPolicy;
}

export interface VideoSubmitDuplicateUrlDecision {
  readonly allowed: boolean;
  readonly code: DuplicateUrlErrorCode;
  readonly reason: string;
  readonly eventId: string | null;
  readonly candidateVideoId: string | null;
  readonly canonicalMedia: CanonicalVideoMedia | null;
  readonly checkedCount: number;
  readonly ignoredSelfCount: number;
  readonly ignoredStatusCount: number;
  readonly ignoredOtherEventCount: number;
  readonly duplicateVideoIds: readonly string[];
}

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const DANGEROUS_SCHEME_RE = /^(?:javascript|data|vbscript|file|blob):/i;
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const NICONICO_ID_RE = /^sm[0-9]{1,12}$/;
const BILIBILI_ID_RE = /^BV[0-9A-Za-z]{10}$/;

const YOUTUBE_HOSTS = new Set<string>([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
]);

const YOUTU_BE_HOSTS = new Set<string>(["youtu.be", "www.youtu.be"]);

const NICONICO_HOSTS = new Set<string>([
  "nicovideo.jp",
  "www.nicovideo.jp",
  "sp.nicovideo.jp",
]);

const NICO_MS_HOSTS = new Set<string>(["nico.ms", "www.nico.ms"]);

const BILIBILI_HOSTS = new Set<string>([
  "bilibili.com",
  "www.bilibili.com",
  "m.bilibili.com",
]);

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    const prop = obj[key];
    if (prop !== null && typeof prop === "object" && !Object.isFrozen(prop)) {
      deepFreeze(prop);
    }
  }
  return Object.freeze(value);
}

function isValidIdentifier(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ID_LENGTH) {
    return false;
  }
  if (trimmed !== value) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(value)) {
    return false;
  }
  return true;
}

function buildCanonicalFailure(
  code: CanonicalizeVideoUrlFailure["code"],
  reason: string
): CanonicalizeVideoUrlFailure {
  return deepFreeze({ ok: false, code, reason });
}

function buildCanonicalSuccess(
  platform: VideoPlatform,
  mediaId: string,
  originalUrl: string
): CanonicalizeVideoUrlSuccess {
  let canonicalUrl: string;
  if (platform === "youtube") {
    canonicalUrl = `https://www.youtube.com/watch?v=${mediaId}`;
  } else if (platform === "niconico") {
    canonicalUrl = `https://www.nicovideo.jp/watch/${mediaId}`;
  } else {
    canonicalUrl = `https://www.bilibili.com/video/${mediaId}`;
  }
  return deepFreeze({
    ok: true,
    platform,
    mediaId,
    canonicalKey: `${platform}:${mediaId}`,
    canonicalUrl,
    originalUrl,
  });
}

function normalizePathSegments(pathname: string): readonly string[] {
  return pathname.split("/").filter((segment) => segment.length > 0);
}

function extractYouTubeId(
  host: string,
  pathname: string,
  searchParams: URLSearchParams
): string | null {
  const segments = normalizePathSegments(pathname);

  if (YOUTU_BE_HOSTS.has(host)) {
    if (segments.length !== 1) {
      return null;
    }
    return segments[0];
  }

  if (YOUTUBE_HOSTS.has(host)) {
    if (pathname === "/watch" || pathname === "/watch/") {
      const vParams = searchParams.getAll("v");
      if (vParams.length !== 1) {
        return null;
      }
      return vParams[0];
    }

    if (
      segments.length === 2 &&
      (segments[0] === "shorts" ||
        segments[0] === "embed" ||
        segments[0] === "live")
    ) {
      return segments[1];
    }
  }

  return null;
}

function extractNiconicoId(host: string, pathname: string): string | null {
  const segments = normalizePathSegments(pathname);

  if (NICO_MS_HOSTS.has(host)) {
    if (segments.length !== 1) {
      return null;
    }
    return segments[0];
  }

  if (NICONICO_HOSTS.has(host)) {
    if (segments.length === 2 && segments[0] === "watch") {
      return segments[1];
    }
  }

  return null;
}

function extractBilibiliId(host: string, pathname: string): string | null {
  const segments = normalizePathSegments(pathname);
  if (BILIBILI_HOSTS.has(host)) {
    if (segments.length === 2 && segments[0] === "video") {
      return segments[1];
    }
  }
  return null;
}

/**
 * Deterministically canonicalizes a supported video media URL.
 * Strips tracking query parameters and URL fragments.
 * Rejects non-https, dangerous schemes, control chars, embedded credentials,
 * non-443 ports, unsupported hosts, and malformed media IDs.
 */
export function canonicalizeVideoMediaUrl(
  inputUrl: unknown
): CanonicalizeVideoUrlResult {
  if (typeof inputUrl !== "string") {
    return buildCanonicalFailure("INVALID_URL", "URL must be a string.");
  }
  if (inputUrl.length === 0) {
    return buildCanonicalFailure("INVALID_URL", "URL must not be empty.");
  }
  if (CONTROL_CHAR_RE.test(inputUrl)) {
    return buildCanonicalFailure(
      "CONTROL_CHAR_DETECTED",
      "URL must not contain control characters."
    );
  }

  const trimmed = inputUrl.trim();
  if (trimmed.length === 0) {
    return buildCanonicalFailure("INVALID_URL", "URL must not be blank.");
  }
  if (trimmed.length > MAX_VIDEO_URL_LENGTH) {
    return buildCanonicalFailure(
      "URL_TOO_LONG",
      `URL exceeds maximum length of ${MAX_VIDEO_URL_LENGTH} characters.`
    );
  }
  if (DANGEROUS_SCHEME_RE.test(trimmed)) {
    return buildCanonicalFailure(
      "DISALLOWED_SCHEME",
      "Dangerous URL scheme is not permitted."
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return buildCanonicalFailure("INVALID_URL", "URL is malformed.");
  }

  if (parsed.protocol !== "https:") {
    return buildCanonicalFailure(
      "DISALLOWED_SCHEME",
      "Only https:// video URLs are permitted."
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return buildCanonicalFailure(
      "INVALID_URL",
      "Embedded credentials in URL are not permitted."
    );
  }
  if (parsed.port !== "" && parsed.port !== "443") {
    return buildCanonicalFailure(
      "INVALID_URL",
      "Non-default ports are not permitted."
    );
  }

  const host = parsed.hostname.toLowerCase();

  if (YOUTUBE_HOSTS.has(host) || YOUTU_BE_HOSTS.has(host)) {
    const rawId = extractYouTubeId(host, parsed.pathname, parsed.searchParams);
    if (rawId === null || !YOUTUBE_ID_RE.test(rawId)) {
      return buildCanonicalFailure(
        "MALFORMED_MEDIA_ID",
        "YouTube media ID is missing or malformed."
      );
    }
    return buildCanonicalSuccess("youtube", rawId, trimmed);
  }

  if (NICONICO_HOSTS.has(host) || NICO_MS_HOSTS.has(host)) {
    const rawId = extractNiconicoId(host, parsed.pathname);
    if (rawId === null || !NICONICO_ID_RE.test(rawId)) {
      return buildCanonicalFailure(
        "MALFORMED_MEDIA_ID",
        "Niconico media ID is missing or malformed."
      );
    }
    return buildCanonicalSuccess("niconico", rawId, trimmed);
  }

  if (BILIBILI_HOSTS.has(host)) {
    const rawId = extractBilibiliId(host, parsed.pathname);
    if (rawId === null || !BILIBILI_ID_RE.test(rawId)) {
      return buildCanonicalFailure(
        "MALFORMED_MEDIA_ID",
        "Bilibili media ID is missing or malformed."
      );
    }
    return buildCanonicalSuccess("bilibili", rawId, trimmed);
  }

  return buildCanonicalFailure(
    "UNSUPPORTED_PLATFORM",
    `Unsupported video host: ${host}`
  );
}

/**
 * Evaluates whether a candidate video URL duplicates an existing video
 * inside the same event. Fail-closed on invalid input/URL/eventId/records.
 */
export function evaluateVideoSubmitDuplicateUrl(
  input: EvaluateVideoSubmitDuplicateUrlInput
): VideoSubmitDuplicateUrlDecision {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return deepFreeze({
      allowed: false,
      code: "INVALID_INPUT",
      reason: "Input must be a non-null object.",
      eventId: null,
      candidateVideoId: null,
      canonicalMedia: null,
      checkedCount: 0,
      ignoredSelfCount: 0,
      ignoredStatusCount: 0,
      ignoredOtherEventCount: 0,
      duplicateVideoIds: [],
    });
  }

  if (!isValidIdentifier(input.eventId)) {
    return deepFreeze({
      allowed: false,
      code: "INVALID_EVENT_ID",
      reason: "eventId must be a valid non-empty identifier without control characters.",
      eventId: null,
      candidateVideoId: null,
      canonicalMedia: null,
      checkedCount: 0,
      ignoredSelfCount: 0,
      ignoredStatusCount: 0,
      ignoredOtherEventCount: 0,
      duplicateVideoIds: [],
    });
  }

  const eventId = input.eventId;
  let candidateVideoId: string | null = null;
  if (input.candidateVideoId !== undefined) {
    if (!isValidIdentifier(input.candidateVideoId)) {
      return deepFreeze({
        allowed: false,
        code: "INVALID_VIDEO_ID",
        reason: "candidateVideoId must be a valid non-empty identifier without control characters.",
        eventId,
        candidateVideoId: null,
        canonicalMedia: null,
        checkedCount: 0,
        ignoredSelfCount: 0,
        ignoredStatusCount: 0,
        ignoredOtherEventCount: 0,
        duplicateVideoIds: [],
      });
    }
    candidateVideoId = input.candidateVideoId;
  }

  const canonical = canonicalizeVideoMediaUrl(input.candidateUrl);
  if (!canonical.ok) {
    return deepFreeze({
      allowed: false,
      code: canonical.code,
      reason: canonical.reason,
      eventId,
      candidateVideoId,
      canonicalMedia: null,
      checkedCount: 0,
      ignoredSelfCount: 0,
      ignoredStatusCount: 0,
      ignoredOtherEventCount: 0,
      duplicateVideoIds: [],
    });
  }

  const canonicalMedia: CanonicalVideoMedia = {
    platform: canonical.platform,
    mediaId: canonical.mediaId,
    canonicalKey: canonical.canonicalKey,
    canonicalUrl: canonical.canonicalUrl,
  };

  if (!Array.isArray(input.existingVideos)) {
    return deepFreeze({
      allowed: false,
      code: "INVALID_RECORDS",
      reason: "existingVideos must be an array.",
      eventId,
      candidateVideoId,
      canonicalMedia,
      checkedCount: 0,
      ignoredSelfCount: 0,
      ignoredStatusCount: 0,
      ignoredOtherEventCount: 0,
      duplicateVideoIds: [],
    });
  }

  const policy = input.policy;
  const maxExistingVideos =
    policy?.maxExistingVideos !== undefined
      ? policy.maxExistingVideos
      : MAX_DUPLICATE_CHECK_VIDEOS;

  if (
    typeof maxExistingVideos !== "number" ||
    !Number.isInteger(maxExistingVideos) ||
    maxExistingVideos < 0
  ) {
    return deepFreeze({
      allowed: false,
      code: "INVALID_INPUT",
      reason: "policy.maxExistingVideos must be a non-negative integer.",
      eventId,
      candidateVideoId,
      canonicalMedia,
      checkedCount: 0,
      ignoredSelfCount: 0,
      ignoredStatusCount: 0,
      ignoredOtherEventCount: 0,
      duplicateVideoIds: [],
    });
  }

  if (input.existingVideos.length > maxExistingVideos) {
    return deepFreeze({
      allowed: false,
      code: "RECORD_LIMIT_EXCEEDED",
      reason: `existingVideos length (${input.existingVideos.length}) exceeds limit (${maxExistingVideos}).`,
      eventId,
      candidateVideoId,
      canonicalMedia,
      checkedCount: 0,
      ignoredSelfCount: 0,
      ignoredStatusCount: 0,
      ignoredOtherEventCount: 0,
      duplicateVideoIds: [],
    });
  }

  const enforceUniqueCanonical = policy?.enforceUniqueCanonical !== false;
  const rawIgnoreStatuses = policy?.ignoreStatuses ?? DEFAULT_IGNORED_STATUSES;
  if (!Array.isArray(rawIgnoreStatuses)) {
    return deepFreeze({
      allowed: false,
      code: "INVALID_INPUT",
      reason: "policy.ignoreStatuses must be an array of strings.",
      eventId,
      candidateVideoId,
      canonicalMedia,
      checkedCount: 0,
      ignoredSelfCount: 0,
      ignoredStatusCount: 0,
      ignoredOtherEventCount: 0,
      duplicateVideoIds: [],
    });
  }

  const ignoreStatuses = new Set<string>();
  for (const status of rawIgnoreStatuses) {
    if (typeof status !== "string") {
      return deepFreeze({
        allowed: false,
        code: "INVALID_INPUT",
        reason: "policy.ignoreStatuses entries must be strings.",
        eventId,
        candidateVideoId,
        canonicalMedia,
        checkedCount: 0,
        ignoredSelfCount: 0,
        ignoredStatusCount: 0,
        ignoredOtherEventCount: 0,
        duplicateVideoIds: [],
      });
    }
    ignoreStatuses.add(status.trim().toLowerCase());
  }

  let checkedCount = 0;
  let ignoredSelfCount = 0;
  let ignoredStatusCount = 0;
  let ignoredOtherEventCount = 0;
  const duplicateVideoIds: string[] = [];

  for (let i = 0; i < input.existingVideos.length; i += 1) {
    const record = input.existingVideos[i];
    if (record === null || typeof record !== "object" || Array.isArray(record)) {
      return deepFreeze({
        allowed: false,
        code: "INVALID_RECORD_ENTRY",
        reason: `existingVideos[${i}] must be a non-null object.`,
        eventId,
        candidateVideoId,
        canonicalMedia,
        checkedCount,
        ignoredSelfCount,
        ignoredStatusCount,
        ignoredOtherEventCount,
        duplicateVideoIds: [],
      });
    }

    if (!isValidIdentifier(record.videoId) || !isValidIdentifier(record.eventId)) {
      return deepFreeze({
        allowed: false,
        code: "INVALID_RECORD_ENTRY",
        reason: `existingVideos[${i}] has invalid videoId or eventId.`,
        eventId,
        candidateVideoId,
        canonicalMedia,
        checkedCount,
        ignoredSelfCount,
        ignoredStatusCount,
        ignoredOtherEventCount,
        duplicateVideoIds: [],
      });
    }

    if (record.status !== undefined && typeof record.status !== "string") {
      return deepFreeze({
        allowed: false,
        code: "INVALID_RECORD_ENTRY",
        reason: `existingVideos[${i}].status must be a string when provided.`,
        eventId,
        candidateVideoId,
        canonicalMedia,
        checkedCount,
        ignoredSelfCount,
        ignoredStatusCount,
        ignoredOtherEventCount,
        duplicateVideoIds: [],
      });
    }

    if (record.eventId !== eventId) {
      ignoredOtherEventCount += 1;
      continue;
    }

    if (candidateVideoId !== null && record.videoId === candidateVideoId) {
      ignoredSelfCount += 1;
      continue;
    }

    const normalizedStatus =
      record.status !== undefined ? record.status.trim().toLowerCase() : "";
    if (normalizedStatus !== "" && ignoreStatuses.has(normalizedStatus)) {
      ignoredStatusCount += 1;
      continue;
    }

    const existingCanonical = canonicalizeVideoMediaUrl(record.url);
    if (!existingCanonical.ok) {
      return deepFreeze({
        allowed: false,
        code: "INVALID_RECORD_ENTRY",
        reason: `existingVideos[${i}].url is invalid: ${existingCanonical.reason}`,
        eventId,
        candidateVideoId,
        canonicalMedia,
        checkedCount,
        ignoredSelfCount,
        ignoredStatusCount,
        ignoredOtherEventCount,
        duplicateVideoIds: [],
      });
    }

    checkedCount += 1;

    if (
      enforceUniqueCanonical &&
      existingCanonical.canonicalKey === canonicalMedia.canonicalKey
    ) {
      duplicateVideoIds.push(record.videoId);
    }
  }

  if (duplicateVideoIds.length > 0) {
    duplicateVideoIds.sort();
    return deepFreeze({
      allowed: false,
      code: "DUPLICATE_CANONICAL_URL",
      reason: `Duplicate canonical video URL (${canonicalMedia.canonicalKey}) already exists in event ${eventId}.`,
      eventId,
      candidateVideoId,
      canonicalMedia,
      checkedCount,
      ignoredSelfCount,
      ignoredStatusCount,
      ignoredOtherEventCount,
      duplicateVideoIds,
    });
  }

  return deepFreeze({
    allowed: true,
    code: "OK",
    reason: "Candidate video URL is unique for this event.",
    eventId,
    candidateVideoId,
    canonicalMedia,
    checkedCount,
    ignoredSelfCount,
    ignoredStatusCount,
    ignoredOtherEventCount,
    duplicateVideoIds: [],
  });
}

export class VideoSubmitDuplicateUrlError extends Error {
  readonly code: DuplicateUrlErrorCode;
  readonly decision: VideoSubmitDuplicateUrlDecision;

  constructor(decision: VideoSubmitDuplicateUrlDecision) {
    super(decision.reason);
    this.name = "VideoSubmitDuplicateUrlError";
    this.code = decision.code;
    this.decision = deepFreeze(decision);
    Object.freeze(this);
  }
}

/**
 * Throws VideoSubmitDuplicateUrlError when evaluation denies the submission;
 * otherwise returns the deeply frozen allow decision.
 */
export function assertVideoSubmitUrlUnique(
  input: EvaluateVideoSubmitDuplicateUrlInput
): VideoSubmitDuplicateUrlDecision {
  const decision = evaluateVideoSubmitDuplicateUrl(input);
  if (!decision.allowed) {
    throw new VideoSubmitDuplicateUrlError(decision);
  }
  return decision;
}
