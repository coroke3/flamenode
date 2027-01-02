/**
 * Video Submit / Update Payload Depth & Byte Guard (SA-086, SA-088, SA-089)
 *
 * Pure zero-dependency strict TypeScript module safe for Cloudflare Workers
 * free-tier / ZERO_1102 execution limits (no `node:*` imports, no `eval`,
 * no backtracking-heavy regexes, iterative depth/cycle traversal).
 */

export const ZERO_1102_LIMITS = {
  /** Maximum UTF-8 byte length of the serialized JSON payload. */
  MAX_PAYLOAD_BYTES: 32 * 1024,
  /** Maximum JSON nesting depth (root object = depth 1). */
  MAX_JSON_DEPTH: 6,
  /** Maximum total visited nodes (objects + arrays + primitives) during guard scan. */
  MAX_TOTAL_NODES: 512,
  /** Maximum number of own keys allowed on any single object. */
  MAX_OBJECT_KEYS: 64,
  /** Maximum length of any generic array during guard scan. */
  MAX_GENERIC_ARRAY_LENGTH: 50,
  /** Title length bounds (UTF-16 code points / UTF-8 bytes). */
  MIN_TITLE_CHARS: 1,
  MAX_TITLE_CHARS: 120,
  MAX_TITLE_BYTES: 360,
  /** Description length bounds. */
  MAX_DESCRIPTION_CHARS: 4000,
  MAX_DESCRIPTION_BYTES: 12000,
  /** eventId / slotId length bounds. */
  MIN_ID_CHARS: 1,
  MAX_ID_CHARS: 64,
  /** Tags limits. */
  MAX_TAGS: 15,
  MIN_TAG_CHARS: 1,
  MAX_TAG_CHARS: 32,
  MAX_TAG_BYTES: 96,
  /** Credits / collaborators limits. */
  MAX_CREDITS: 20,
  MAX_CREDIT_NAME_CHARS: 80,
  MAX_CREDIT_NAME_BYTES: 240,
  MAX_CREDIT_ROLE_CHARS: 48,
  MAX_CREDIT_ROLE_BYTES: 144,
  MAX_CREDIT_HANDLE_CHARS: 40,
  MAX_CREDIT_URL_CHARS: 512,
  /** Raw YouTube input URL/ID limit. */
  MAX_YOUTUBE_INPUT_CHARS: 2048,
} as const;

export const VIDEO_SUBMIT_ERROR_CODES = {
  INVALID_ROOT: 'INVALID_ROOT',
  PAYLOAD_BYTE_CAP_EXCEEDED: 'PAYLOAD_BYTE_CAP_EXCEEDED',
  PAYLOAD_INVALID_JSON: 'PAYLOAD_INVALID_JSON',
  MAX_DEPTH_EXCEEDED: 'MAX_DEPTH_EXCEEDED',
  MAX_NODES_EXCEEDED: 'MAX_NODES_EXCEEDED',
  MAX_OBJECT_KEYS_EXCEEDED: 'MAX_OBJECT_KEYS_EXCEEDED',
  CIRCULAR_REFERENCE: 'CIRCULAR_REFERENCE',
  PROTOTYPE_POLLUTION_KEY: 'PROTOTYPE_POLLUTION_KEY',
  UNKNOWN_FIELD: 'UNKNOWN_FIELD',
  EMPTY_UPDATE: 'EMPTY_UPDATE',
  REQUIRED: 'REQUIRED',
  INVALID_TYPE: 'INVALID_TYPE',
  CONTROL_CHAR: 'CONTROL_CHAR',
  EMPTY_AFTER_TRIM: 'EMPTY_AFTER_TRIM',
  TOO_SHORT: 'TOO_SHORT',
  TOO_LONG: 'TOO_LONG',
  UTF8_BYTE_CAP_EXCEEDED: 'UTF8_BYTE_CAP_EXCEEDED',
  INVALID_IDENTIFIER: 'INVALID_IDENTIFIER',
  INVALID_YOUTUBE_URL: 'INVALID_YOUTUBE_URL',
  INVALID_YOUTUBE_ID: 'INVALID_YOUTUBE_ID',
  UNSUPPORTED_YOUTUBE_HOST: 'UNSUPPORTED_YOUTUBE_HOST',
  INVALID_URL_SCHEME: 'INVALID_URL_SCHEME',
  URL_CREDENTIALS_NOT_ALLOWED: 'URL_CREDENTIALS_NOT_ALLOWED',
  INVALID_URL: 'INVALID_URL',
  ARRAY_TOO_LONG: 'ARRAY_TOO_LONG',
  INVALID_TAG: 'INVALID_TAG',
  INVALID_CREDIT_HANDLE: 'INVALID_CREDIT_HANDLE',
} as const;

export type VideoSubmitErrorCode =
  (typeof VIDEO_SUBMIT_ERROR_CODES)[keyof typeof VIDEO_SUBMIT_ERROR_CODES];

export type VideoSubmitMode = 'submit' | 'update';

export interface VideoSubmitGuardOptions {
  /** Whether validating a full submission (`submit`) or partial update (`update`). */
  mode?: VideoSubmitMode;
  /** Override byte cap for the whole payload (cannot be <= 0). */
  maxPayloadBytes?: number;
  /** Override max JSON nesting depth. */
  maxDepth?: number;
  /** Override max visited nodes. */
  maxNodes?: number;
  /** Override max object keys per object. */
  maxObjectKeys?: number;
  /** Override max generic array length. */
  maxGenericArrayLength?: number;
  /** Override max tags count. */
  maxTags?: number;
  /** Override max credits count. */
  maxCredits?: number;
  /** Reject unknown top-level or credit keys when true (default: true). */
  strictKeys?: boolean;
  /** Lowercase normalized tags when true (default: true). */
  lowercaseTags?: boolean;
  /** Deduplicate normalized tags when true (default: true). */
  dedupeTags?: boolean;
}

export interface FieldValidationError {
  readonly field: string;
  readonly code: VideoSubmitErrorCode;
  readonly message: string;
  readonly meta?: Readonly<Record<string, string | number | boolean>>;
}

export interface VideoCreditDto {
  readonly name: string;
  readonly role?: string;
  readonly handle?: string;
  readonly url?: string;
}

export interface VideoSubmitDto {
  readonly title: string;
  readonly description: string;
  readonly youtubeVideoId: string;
  readonly youtubeUrl: string;
  readonly youtubeShortUrl: string;
  readonly youtubeEmbedUrl: string;
  readonly eventId: string;
  readonly slotId?: string;
  readonly tags: readonly string[];
  readonly credits: readonly VideoCreditDto[];
}

export interface VideoUpdateDto {
  readonly title?: string;
  readonly description?: string;
  readonly youtubeVideoId?: string;
  readonly youtubeUrl?: string;
  readonly youtubeShortUrl?: string;
  readonly youtubeEmbedUrl?: string;
  readonly eventId?: string;
  readonly slotId?: string | null;
  readonly tags?: readonly string[];
  readonly credits?: readonly VideoCreditDto[];
}

export interface GuardMetrics {
  readonly payloadBytes: number;
  readonly maxDepthObserved: number;
  readonly nodeCount: number;
}

export interface ValidationSuccess<T> {
  readonly ok: true;
  readonly data: T;
  readonly errors: readonly [];
  readonly metrics: GuardMetrics;
}

export interface ValidationFailure {
  readonly ok: false;
  readonly data: null;
  readonly errors: readonly FieldValidationError[];
  readonly metrics: GuardMetrics;
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

export interface ParsedYouTubeReference {
  readonly videoId: string;
  readonly canonicalUrl: string;
  readonly shortUrl: string;
  readonly embedUrl: string;
  readonly sourceFormat: 'raw-id' | 'watch' | 'short-url' | 'shorts' | 'embed' | 'live' | 'legacy-v';
}

export interface YouTubeParseSuccess {
  readonly ok: true;
  readonly value: ParsedYouTubeReference;
}

export interface YouTubeParseFailure {
  readonly ok: false;
  readonly code: VideoSubmitErrorCode;
  readonly message: string;
}

export type YouTubeParseResult = YouTubeParseSuccess | YouTubeParseFailure;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'youtubeUrl',
  'youtubeId',
  'youtubeVideoId',
  'eventId',
  'slotId',
  'tags',
  'credits',
  'collaborators',
]);

const ALLOWED_CREDIT_KEYS: ReadonlySet<string> = new Set([
  'name',
  'role',
  'handle',
  'url',
]);

const YOUTUBE_WATCH_HOSTS: ReadonlySet<string> = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

const YOUTUBE_SHORT_HOSTS: ReadonlySet<string> = new Set([
  'youtu.be',
  'www.youtu.be',
]);

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const HANDLE_RE = /^@?[A-Za-z0-9_.-]{1,39}$/;

const textEncoder = new TextEncoder();

/** Compute exact UTF-8 byte length without Node Buffer. */
export function utf8ByteLength(input: string): number {
  return textEncoder.encode(input).byteLength;
}

/** Check whether a key is a prototype-pollution vector. */
export function isPrototypePollutionKey(key: string): boolean {
  return FORBIDDEN_KEYS.has(key);
}

/**
 * Returns true if the string contains disallowed control characters.
 * When `allowMultiline` is true, `\t` (0x09), `\n` (0x0A), and `\r` (0x0D) are allowed.
 * Always rejects NUL (0x00), other C0 controls (0x01–0x1F), DEL (0x7F), and C1 controls (0x80–0x9F).
 */
export function hasDisallowedControlChars(input: string, allowMultiline = false): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (allowMultiline && (code === 0x09 || code === 0x0a || code === 0x0d)) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Collapse horizontal/vertical whitespace into single spaces and trim. */
export function normalizeSingleLine(input: string): string {
  return input.replace(/\s+/g, ' ').trim();
}

/** Normalize CRLF/CR to LF, trim trailing spaces per line, cap consecutive blank lines at 2, and trim outer edges. */
export function normalizeMultiline(input: string): string {
  const unified = input.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = unified.split('\n').map((line) => line.replace(/[ \t]+$/g, ''));
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function safeHasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Compute code-point length (handles surrogate pairs such as emoji accurately).
 */
function charLength(input: string): number {
  let count = 0;
  for (const _ of input) {
    count += 1;
  }
  return count;
}

/**
 * Parse and normalize a YouTube video ID or URL across watch, youtu.be,
 * shorts, embed, live, and legacy `/v/` formats.
 */
export function parseYouTubeVideoReference(rawInput: string): YouTubeParseResult {
  if (typeof rawInput !== 'string') {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
      message: 'YouTube URL or video ID must be a string.',
    };
  }

  if (hasDisallowedControlChars(rawInput, false)) {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR,
      message: 'YouTube URL or video ID contains disallowed control characters.',
    };
  }

  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.EMPTY_AFTER_TRIM,
      message: 'YouTube URL or video ID must not be empty.',
    };
  }

  if (trimmed.length > ZERO_1102_LIMITS.MAX_YOUTUBE_INPUT_CHARS) {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.TOO_LONG,
      message: `YouTube URL exceeds maximum length of ${ZERO_1102_LIMITS.MAX_YOUTUBE_INPUT_CHARS} characters.`,
    };
  }

  // Raw 11-char video ID (no slashes, colons, dots, or query delimiters).
  if (YOUTUBE_ID_RE.test(trimmed)) {
    return buildYouTubeSuccess(trimmed, 'raw-id');
  }

  // Bare URL without scheme: only accept known YouTube host prefixes.
  let candidate = trimmed;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate)) {
    if (
      /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com|youtu\.be)\//i.test(candidate)
    ) {
      candidate = `https://${candidate}`;
    } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)) {
      return {
        ok: false,
        code: VIDEO_SUBMIT_ERROR_CODES.INVALID_URL_SCHEME,
        message: 'Only http:// and https:// YouTube URLs are allowed.',
      };
    } else {
      return {
        ok: false,
        code: VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_ID,
        message: 'Invalid YouTube video ID or URL.',
      };
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_URL,
      message: 'Malformed YouTube URL.',
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_URL_SCHEME,
      message: 'Only http:// and https:// YouTube URLs are allowed.',
    };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.URL_CREDENTIALS_NOT_ALLOWED,
      message: 'YouTube URL must not contain embedded credentials.',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter((s) => s.length > 0);

  let videoId: string | null = null;
  let sourceFormat: ParsedYouTubeReference['sourceFormat'] | null = null;

  if (YOUTUBE_SHORT_HOSTS.has(hostname)) {
    if (segments.length === 1) {
      videoId = segments[0] ?? null;
      sourceFormat = 'short-url';
    }
  } else if (YOUTUBE_WATCH_HOSTS.has(hostname)) {
    const first = (segments[0] ?? '').toLowerCase();
    const second = segments[1] ?? null;

    if (first === 'watch') {
      const vParams = parsed.searchParams.getAll('v');
      if (vParams.length === 1) {
        videoId = vParams[0] ?? null;
        sourceFormat = 'watch';
      } else if (vParams.length > 1) {
        return {
          ok: false,
          code: VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_URL,
          message: 'YouTube watch URL must contain exactly one v parameter.',
        };
      }
    } else if (first === 'shorts' && second !== null && segments.length === 2) {
      videoId = second;
      sourceFormat = 'shorts';
    } else if (first === 'embed' && second !== null && segments.length === 2) {
      videoId = second;
      sourceFormat = 'embed';
    } else if (first === 'live' && second !== null && segments.length === 2) {
      videoId = second;
      sourceFormat = 'live';
    } else if (first === 'v' && second !== null && segments.length === 2) {
      videoId = second;
      sourceFormat = 'legacy-v';
    }
  } else {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.UNSUPPORTED_YOUTUBE_HOST,
      message: `Unsupported host "${hostname}". Expected a YouTube domain.`,
    };
  }

  if (videoId === null) {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_URL,
      message: 'Could not extract a YouTube video ID from the provided URL.',
    };
  }

  if (!YOUTUBE_ID_RE.test(videoId)) {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_YOUTUBE_ID,
      message: 'Extracted YouTube video ID must be exactly 11 URL-safe characters.',
    };
  }

  return buildYouTubeSuccess(videoId, sourceFormat ?? 'watch');
}

function buildYouTubeSuccess(
  videoId: string,
  sourceFormat: ParsedYouTubeReference['sourceFormat'],
): YouTubeParseSuccess {
  return {
    ok: true,
    value: {
      videoId,
      canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      shortUrl: `https://youtu.be/${videoId}`,
      embedUrl: `https://www.youtube-nocookie.com/embed/${videoId}`,
      sourceFormat,
    },
  };
}

/**
 * Normalize an external credit/collaborator URL (http/https only, no credentials, no control chars).
 */
export function normalizeExternalUrl(
  rawUrl: string,
): { ok: true; url: string } | { ok: false; code: VideoSubmitErrorCode; message: string } {
  if (hasDisallowedControlChars(rawUrl, false)) {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR,
      message: 'URL contains disallowed control characters.',
    };
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.EMPTY_AFTER_TRIM,
      message: 'URL must not be empty.',
    };
  }

  if (trimmed.length > ZERO_1102_LIMITS.MAX_CREDIT_URL_CHARS) {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.TOO_LONG,
      message: `URL exceeds maximum length of ${ZERO_1102_LIMITS.MAX_CREDIT_URL_CHARS} characters.`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_URL,
      message: 'Malformed URL.',
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && protocol !== 'http:') {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_URL_SCHEME,
      message: 'Only http:// and https:// URLs are allowed.',
    };
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return {
      ok: false,
      code: VIDEO_SUBMIT_ERROR_CODES.URL_CREDENTIALS_NOT_ALLOWED,
      message: 'URL must not contain embedded credentials.',
    };
  }

  return { ok: true, url: parsed.toString() };
}

interface ResolvedOptions {
  readonly mode: VideoSubmitMode;
  readonly maxPayloadBytes: number;
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly maxObjectKeys: number;
  readonly maxGenericArrayLength: number;
  readonly maxTags: number;
  readonly maxCredits: number;
  readonly strictKeys: boolean;
  readonly lowercaseTags: boolean;
  readonly dedupeTags: boolean;
}

function resolveOptions(options?: VideoSubmitGuardOptions): ResolvedOptions {
  return {
    mode: options?.mode ?? 'submit',
    maxPayloadBytes:
      options?.maxPayloadBytes && options.maxPayloadBytes > 0
        ? options.maxPayloadBytes
        : ZERO_1102_LIMITS.MAX_PAYLOAD_BYTES,
    maxDepth:
      options?.maxDepth && options.maxDepth > 0
        ? options.maxDepth
        : ZERO_1102_LIMITS.MAX_JSON_DEPTH,
    maxNodes:
      options?.maxNodes && options.maxNodes > 0
        ? options.maxNodes
        : ZERO_1102_LIMITS.MAX_TOTAL_NODES,
    maxObjectKeys:
      options?.maxObjectKeys && options.maxObjectKeys > 0
        ? options.maxObjectKeys
        : ZERO_1102_LIMITS.MAX_OBJECT_KEYS,
    maxGenericArrayLength:
      options?.maxGenericArrayLength && options.maxGenericArrayLength > 0
        ? options.maxGenericArrayLength
        : ZERO_1102_LIMITS.MAX_GENERIC_ARRAY_LENGTH,
    maxTags:
      options?.maxTags && options.maxTags > 0 ? options.maxTags : ZERO_1102_LIMITS.MAX_TAGS,
    maxCredits:
      options?.maxCredits && options.maxCredits > 0
        ? options.maxCredits
        : ZERO_1102_LIMITS.MAX_CREDITS,
    strictKeys: options?.strictKeys ?? true,
    lowercaseTags: options?.lowercaseTags ?? true,
    dedupeTags: options?.dedupeTags ?? true,
  };
}

interface ScanFrame {
  readonly value: unknown;
  readonly path: string;
  readonly depth: number;
}

/**
 * Iterative depth, node-count, key-count, array-length, cycle, and
 * prototype-pollution scanner safe for ZERO_1102 Workers execution.
 */
function scanPayloadStructure(
  root: unknown,
  opts: ResolvedOptions,
  errors: FieldValidationError[],
): { maxDepthObserved: number; nodeCount: number; aborted: boolean } {
  const stack: ScanFrame[] = [{ value: root, path: '$', depth: 1 }];
  const activeAncestors = new WeakSet<object>();
  // Track exit markers so WeakSet accurately detects cycles (not shared DAG refs).
  const exitStack: Array<object | null> = [];

  let maxDepthObserved = 0;
  let nodeCount = 0;
  let aborted = false;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) {
      break;
    }

    if (frame.path === '__EXIT__') {
      const exiting = exitStack.pop();
      if (exiting !== undefined && exiting !== null) {
        activeAncestors.delete(exiting);
      }
      continue;
    }

    nodeCount += 1;
    if (nodeCount > opts.maxNodes) {
      errors.push({
        field: frame.path === '$' ? 'payload' : frame.path,
        code: VIDEO_SUBMIT_ERROR_CODES.MAX_NODES_EXCEEDED,
        message: `Payload exceeds maximum node budget of ${opts.maxNodes}.`,
        meta: { maxNodes: opts.maxNodes },
      });
      aborted = true;
      break;
    }

    if (frame.depth > maxDepthObserved) {
      maxDepthObserved = frame.depth;
    }

    if (frame.depth > opts.maxDepth) {
      errors.push({
        field: frame.path === '$' ? 'payload' : frame.path,
        code: VIDEO_SUBMIT_ERROR_CODES.MAX_DEPTH_EXCEEDED,
        message: `Payload exceeds maximum JSON nesting depth of ${opts.maxDepth}.`,
        meta: { depth: frame.depth, maxDepth: opts.maxDepth },
      });
      continue;
    }

    const val = frame.value;
    if (typeof val !== 'object' || val === null) {
      continue;
    }

    if (activeAncestors.has(val)) {
      errors.push({
        field: frame.path === '$' ? 'payload' : frame.path,
        code: VIDEO_SUBMIT_ERROR_CODES.CIRCULAR_REFERENCE,
        message: 'Circular reference detected in payload.',
      });
      aborted = true;
      break;
    }

    activeAncestors.add(val);
    exitStack.push(val);
    stack.push({ value: null, path: '__EXIT__', depth: frame.depth });

    if (Array.isArray(val)) {
      if (val.length > opts.maxGenericArrayLength) {
        errors.push({
          field: frame.path === '$' ? 'payload' : frame.path,
          code: VIDEO_SUBMIT_ERROR_CODES.ARRAY_TOO_LONG,
          message: `Array exceeds maximum length of ${opts.maxGenericArrayLength}.`,
          meta: { length: val.length, maxLength: opts.maxGenericArrayLength },
        });
      }
      const limit = Math.min(val.length, opts.maxGenericArrayLength);
      for (let i = limit - 1; i >= 0; i -= 1) {
        stack.push({
          value: val[i],
          path: `${frame.path}[${i}]`,
          depth: frame.depth + 1,
        });
      }
    } else if (isPlainObject(val)) {
      const keys = Object.keys(val);
      if (keys.length > opts.maxObjectKeys) {
        errors.push({
          field: frame.path === '$' ? 'payload' : frame.path,
          code: VIDEO_SUBMIT_ERROR_CODES.MAX_OBJECT_KEYS_EXCEEDED,
          message: `Object exceeds maximum key count of ${opts.maxObjectKeys}.`,
          meta: { keyCount: keys.length, maxKeys: opts.maxObjectKeys },
        });
      }
      // Always check every own property name for prototype pollution keys (even non-enumerable if present).
      const propNames = Object.getOwnPropertyNames(val);
      for (let i = 0; i < propNames.length; i += 1) {
        const key = propNames[i];
        if (key !== undefined && isPrototypePollutionKey(key)) {
          errors.push({
            field: frame.path === '$' ? key : `${frame.path}.${key}`,
            code: VIDEO_SUBMIT_ERROR_CODES.PROTOTYPE_POLLUTION_KEY,
            message: `Forbidden key "${key}" detected.`,
            meta: { key },
          });
        }
      }
      const keyLimit = Math.min(keys.length, opts.maxObjectKeys);
      for (let i = keyLimit - 1; i >= 0; i -= 1) {
        const key = keys[i];
        if (key === undefined || isPrototypePollutionKey(key)) {
          continue;
        }
        const childPath = frame.path === '$' ? key : `${frame.path}.${key}`;
        stack.push({
          value: val[key],
          path: childPath,
          depth: frame.depth + 1,
        });
      }
    }
  }

  return { maxDepthObserved, nodeCount, aborted };
}

function validateIdentifier(
  value: unknown,
  field: string,
  errors: FieldValidationError[],
): string | null {
  if (typeof value !== 'string') {
    errors.push({
      field,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
      message: `${field} must be a string.`,
    });
    return null;
  }
  if (hasDisallowedControlChars(value, false)) {
    errors.push({
      field,
      code: VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR,
      message: `${field} contains disallowed control characters.`,
    });
    return null;
  }
  const normalized = normalizeSingleLine(value);
  if (normalized.length < ZERO_1102_LIMITS.MIN_ID_CHARS) {
    errors.push({
      field,
      code: VIDEO_SUBMIT_ERROR_CODES.EMPTY_AFTER_TRIM,
      message: `${field} must not be empty.`,
    });
    return null;
  }
  if (normalized.length > ZERO_1102_LIMITS.MAX_ID_CHARS) {
    errors.push({
      field,
      code: VIDEO_SUBMIT_ERROR_CODES.TOO_LONG,
      message: `${field} exceeds maximum length of ${ZERO_1102_LIMITS.MAX_ID_CHARS} characters.`,
      meta: { maxChars: ZERO_1102_LIMITS.MAX_ID_CHARS, actualChars: normalized.length },
    });
    return null;
  }
  if (!IDENTIFIER_RE.test(normalized)) {
    errors.push({
      field,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_IDENTIFIER,
      message: `${field} must start with an alphanumeric character and contain only letters, digits, ".", "_", ":", or "-".`,
    });
    return null;
  }
  return normalized;
}

function validateTitle(value: unknown, errors: FieldValidationError[]): string | null {
  if (typeof value !== 'string') {
    errors.push({
      field: 'title',
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
      message: 'title must be a string.',
    });
    return null;
  }
  if (hasDisallowedControlChars(value, false)) {
    errors.push({
      field: 'title',
      code: VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR,
      message: 'title contains disallowed control characters.',
    });
    return null;
  }
  const normalized = normalizeSingleLine(value);
  const chars = charLength(normalized);
  if (chars < ZERO_1102_LIMITS.MIN_TITLE_CHARS) {
    errors.push({
      field: 'title',
      code: VIDEO_SUBMIT_ERROR_CODES.EMPTY_AFTER_TRIM,
      message: 'title must not be empty.',
    });
    return null;
  }
  if (chars > ZERO_1102_LIMITS.MAX_TITLE_CHARS) {
    errors.push({
      field: 'title',
      code: VIDEO_SUBMIT_ERROR_CODES.TOO_LONG,
      message: `title exceeds maximum length of ${ZERO_1102_LIMITS.MAX_TITLE_CHARS} characters.`,
      meta: { maxChars: ZERO_1102_LIMITS.MAX_TITLE_CHARS, actualChars: chars },
    });
    return null;
  }
  const bytes = utf8ByteLength(normalized);
  if (bytes > ZERO_1102_LIMITS.MAX_TITLE_BYTES) {
    errors.push({
      field: 'title',
      code: VIDEO_SUBMIT_ERROR_CODES.UTF8_BYTE_CAP_EXCEEDED,
      message: `title exceeds maximum UTF-8 byte length of ${ZERO_1102_LIMITS.MAX_TITLE_BYTES} bytes.`,
      meta: { maxBytes: ZERO_1102_LIMITS.MAX_TITLE_BYTES, actualBytes: bytes },
    });
    return null;
  }
  return normalized;
}

function validateDescription(value: unknown, errors: FieldValidationError[]): string | null {
  if (typeof value !== 'string') {
    errors.push({
      field: 'description',
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
      message: 'description must be a string.',
    });
    return null;
  }
  if (hasDisallowedControlChars(value, true)) {
    errors.push({
      field: 'description',
      code: VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR,
      message: 'description contains disallowed control characters.',
    });
    return null;
  }
  const normalized = normalizeMultiline(value);
  const chars = charLength(normalized);
  if (chars > ZERO_1102_LIMITS.MAX_DESCRIPTION_CHARS) {
    errors.push({
      field: 'description',
      code: VIDEO_SUBMIT_ERROR_CODES.TOO_LONG,
      message: `description exceeds maximum length of ${ZERO_1102_LIMITS.MAX_DESCRIPTION_CHARS} characters.`,
      meta: { maxChars: ZERO_1102_LIMITS.MAX_DESCRIPTION_CHARS, actualChars: chars },
    });
    return null;
  }
  const bytes = utf8ByteLength(normalized);
  if (bytes > ZERO_1102_LIMITS.MAX_DESCRIPTION_BYTES) {
    errors.push({
      field: 'description',
      code: VIDEO_SUBMIT_ERROR_CODES.UTF8_BYTE_CAP_EXCEEDED,
      message: `description exceeds maximum UTF-8 byte length of ${ZERO_1102_LIMITS.MAX_DESCRIPTION_BYTES} bytes.`,
      meta: { maxBytes: ZERO_1102_LIMITS.MAX_DESCRIPTION_BYTES, actualBytes: bytes },
    });
    return null;
  }
  return normalized;
}

function validateTags(
  value: unknown,
  opts: ResolvedOptions,
  errors: FieldValidationError[],
): string[] | null {
  if (!Array.isArray(value)) {
    errors.push({
      field: 'tags',
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
      message: 'tags must be an array of strings.',
    });
    return null;
  }

  if (value.length > opts.maxTags) {
    errors.push({
      field: 'tags',
      code: VIDEO_SUBMIT_ERROR_CODES.ARRAY_TOO_LONG,
      message: `tags exceeds maximum count of ${opts.maxTags}.`,
      meta: { maxLength: opts.maxTags, actualLength: value.length },
    });
  }

  const normalizedTags: string[] = [];
  const seen = new Set<string>();
  const limit = Math.min(value.length, opts.maxTags);

  for (let i = 0; i < limit; i += 1) {
    const item = value[i];
    const itemField = `tags[${i}]`;
    if (typeof item !== 'string') {
      errors.push({
        field: itemField,
        code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
        message: `${itemField} must be a string.`,
      });
      continue;
    }
    if (hasDisallowedControlChars(item, false)) {
      errors.push({
        field: itemField,
        code: VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR,
        message: `${itemField} contains disallowed control characters.`,
      });
      continue;
    }

    let cleaned = normalizeSingleLine(item).replace(/^#+/, '').trim();
    if (opts.lowercaseTags) {
      cleaned = cleaned.toLowerCase();
    }

    const chars = charLength(cleaned);
    if (chars < ZERO_1102_LIMITS.MIN_TAG_CHARS) {
      errors.push({
        field: itemField,
        code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TAG,
        message: `${itemField} must not be empty.`,
      });
      continue;
    }
    if (chars > ZERO_1102_LIMITS.MAX_TAG_CHARS) {
      errors.push({
        field: itemField,
        code: VIDEO_SUBMIT_ERROR_CODES.TOO_LONG,
        message: `${itemField} exceeds maximum length of ${ZERO_1102_LIMITS.MAX_TAG_CHARS} characters.`,
        meta: { maxChars: ZERO_1102_LIMITS.MAX_TAG_CHARS, actualChars: chars },
      });
      continue;
    }
    const bytes = utf8ByteLength(cleaned);
    if (bytes > ZERO_1102_LIMITS.MAX_TAG_BYTES) {
      errors.push({
        field: itemField,
        code: VIDEO_SUBMIT_ERROR_CODES.UTF8_BYTE_CAP_EXCEEDED,
        message: `${itemField} exceeds maximum UTF-8 byte length of ${ZERO_1102_LIMITS.MAX_TAG_BYTES} bytes.`,
        meta: { maxBytes: ZERO_1102_LIMITS.MAX_TAG_BYTES, actualBytes: bytes },
      });
      continue;
    }

    const dedupeKey = cleaned.toLowerCase();
    if (opts.dedupeTags && seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    normalizedTags.push(cleaned);
  }

  return normalizedTags;
}

function validateCredits(
  value: unknown,
  fieldPrefix: string,
  opts: ResolvedOptions,
  errors: FieldValidationError[],
): VideoCreditDto[] | null {
  if (!Array.isArray(value)) {
    errors.push({
      field: fieldPrefix,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
      message: `${fieldPrefix} must be an array of credit objects.`,
    });
    return null;
  }

  if (value.length > opts.maxCredits) {
    errors.push({
      field: fieldPrefix,
      code: VIDEO_SUBMIT_ERROR_CODES.ARRAY_TOO_LONG,
      message: `${fieldPrefix} exceeds maximum count of ${opts.maxCredits}.`,
      meta: { maxLength: opts.maxCredits, actualLength: value.length },
    });
  }

  const normalizedCredits: VideoCreditDto[] = [];
  const limit = Math.min(value.length, opts.maxCredits);

  for (let i = 0; i < limit; i += 1) {
    const item = value[i];
    const itemPath = `${fieldPrefix}[${i}]`;
    if (!isPlainObject(item)) {
      errors.push({
        field: itemPath,
        code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
        message: `${itemPath} must be a plain object.`,
      });
      continue;
    }

    if (opts.strictKeys) {
      for (const key of Object.keys(item)) {
        if (!isPrototypePollutionKey(key) && !ALLOWED_CREDIT_KEYS.has(key)) {
          errors.push({
            field: `${itemPath}.${key}`,
            code: VIDEO_SUBMIT_ERROR_CODES.UNKNOWN_FIELD,
            message: `Unknown credit field "${key}".`,
          });
        }
      }
    }

    // name (required)
    let name: string | null = null;
    if (!safeHasOwn(item, 'name') || item.name === undefined) {
      errors.push({
        field: `${itemPath}.name`,
        code: VIDEO_SUBMIT_ERROR_CODES.REQUIRED,
        message: `${itemPath}.name is required.`,
      });
    } else if (typeof item.name !== 'string') {
      errors.push({
        field: `${itemPath}.name`,
        code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
        message: `${itemPath}.name must be a string.`,
      });
    } else if (hasDisallowedControlChars(item.name, false)) {
      errors.push({
        field: `${itemPath}.name`,
        code: VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR,
        message: `${itemPath}.name contains disallowed control characters.`,
      });
    } else {
      const cleanedName = normalizeSingleLine(item.name);
      const nameChars = charLength(cleanedName);
      const nameBytes = utf8ByteLength(cleanedName);
      if (nameChars === 0) {
        errors.push({
          field: `${itemPath}.name`,
          code: VIDEO_SUBMIT_ERROR_CODES.EMPTY_AFTER_TRIM,
          message: `${itemPath}.name must not be empty.`,
        });
      } else if (nameChars > ZERO_1102_LIMITS.MAX_CREDIT_NAME_CHARS) {
        errors.push({
          field: `${itemPath}.name`,
          code: VIDEO_SUBMIT_ERROR_CODES.TOO_LONG,
          message: `${itemPath}.name exceeds maximum length of ${ZERO_1102_LIMITS.MAX_CREDIT_NAME_CHARS} characters.`,
          meta: { maxChars: ZERO_1102_LIMITS.MAX_CREDIT_NAME_CHARS, actualChars: nameChars },
        });
      } else if (nameBytes > ZERO_1102_LIMITS.MAX_CREDIT_NAME_BYTES) {
        errors.push({
          field: `${itemPath}.name`,
          code: VIDEO_SUBMIT_ERROR_CODES.UTF8_BYTE_CAP_EXCEEDED,
          message: `${itemPath}.name exceeds maximum UTF-8 byte length of ${ZERO_1102_LIMITS.MAX_CREDIT_NAME_BYTES} bytes.`,
          meta: { maxBytes: ZERO_1102_LIMITS.MAX_CREDIT_NAME_BYTES, actualBytes: nameBytes },
        });
      } else {
        name = cleanedName;
      }
    }

    // role (optional)
    let role: string | undefined;
    if (safeHasOwn(item, 'role') && item.role !== undefined && item.role !== null) {
      if (typeof item.role !== 'string') {
        errors.push({
          field: `${itemPath}.role`,
          code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
          message: `${itemPath}.role must be a string.`,
        });
      } else if (hasDisallowedControlChars(item.role, false)) {
        errors.push({
          field: `${itemPath}.role`,
          code: VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR,
          message: `${itemPath}.role contains disallowed control characters.`,
        });
      } else {
        const cleanedRole = normalizeSingleLine(item.role);
        const roleChars = charLength(cleanedRole);
        const roleBytes = utf8ByteLength(cleanedRole);
        if (roleChars > ZERO_1102_LIMITS.MAX_CREDIT_ROLE_CHARS) {
          errors.push({
            field: `${itemPath}.role`,
            code: VIDEO_SUBMIT_ERROR_CODES.TOO_LONG,
            message: `${itemPath}.role exceeds maximum length of ${ZERO_1102_LIMITS.MAX_CREDIT_ROLE_CHARS} characters.`,
            meta: { maxChars: ZERO_1102_LIMITS.MAX_CREDIT_ROLE_CHARS, actualChars: roleChars },
          });
        } else if (roleBytes > ZERO_1102_LIMITS.MAX_CREDIT_ROLE_BYTES) {
          errors.push({
            field: `${itemPath}.role`,
            code: VIDEO_SUBMIT_ERROR_CODES.UTF8_BYTE_CAP_EXCEEDED,
            message: `${itemPath}.role exceeds maximum UTF-8 byte length of ${ZERO_1102_LIMITS.MAX_CREDIT_ROLE_BYTES} bytes.`,
            meta: { maxBytes: ZERO_1102_LIMITS.MAX_CREDIT_ROLE_BYTES, actualBytes: roleBytes },
          });
        } else if (roleChars > 0) {
          role = cleanedRole;
        }
      }
    }

    // handle (optional)
    let handle: string | undefined;
    if (safeHasOwn(item, 'handle') && item.handle !== undefined && item.handle !== null) {
      if (typeof item.handle !== 'string') {
        errors.push({
          field: `${itemPath}.handle`,
          code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
          message: `${itemPath}.handle must be a string.`,
        });
      } else if (hasDisallowedControlChars(item.handle, false)) {
        errors.push({
          field: `${itemPath}.handle`,
          code: VIDEO_SUBMIT_ERROR_CODES.CONTROL_CHAR,
          message: `${itemPath}.handle contains disallowed control characters.`,
        });
      } else {
        const cleanedHandle = item.handle.trim();
        if (cleanedHandle.length > 0) {
          if (cleanedHandle.length > ZERO_1102_LIMITS.MAX_CREDIT_HANDLE_CHARS) {
            errors.push({
              field: `${itemPath}.handle`,
              code: VIDEO_SUBMIT_ERROR_CODES.TOO_LONG,
              message: `${itemPath}.handle exceeds maximum length of ${ZERO_1102_LIMITS.MAX_CREDIT_HANDLE_CHARS} characters.`,
            });
          } else if (!HANDLE_RE.test(cleanedHandle)) {
            errors.push({
              field: `${itemPath}.handle`,
              code: VIDEO_SUBMIT_ERROR_CODES.INVALID_CREDIT_HANDLE,
              message: `${itemPath}.handle contains invalid characters.`,
            });
          } else {
            handle = cleanedHandle.startsWith('@') ? cleanedHandle : `@${cleanedHandle}`;
          }
        }
      }
    }

    // url (optional)
    let url: string | undefined;
    if (safeHasOwn(item, 'url') && item.url !== undefined && item.url !== null) {
      if (typeof item.url !== 'string') {
        errors.push({
          field: `${itemPath}.url`,
          code: VIDEO_SUBMIT_ERROR_CODES.INVALID_TYPE,
          message: `${itemPath}.url must be a string.`,
        });
      } else if (item.url.trim().length > 0) {
        const urlResult = normalizeExternalUrl(item.url);
        if (!urlResult.ok) {
          errors.push({
            field: `${itemPath}.url`,
            code: urlResult.code,
            message: urlResult.message,
          });
        } else {
          url = urlResult.url;
        }
      }
    }

    if (name !== null) {
      const credit: { name: string; role?: string; handle?: string; url?: string } = { name };
      if (role !== undefined) {
        credit.role = role;
      }
      if (handle !== undefined) {
        credit.handle = handle;
      }
      if (url !== undefined) {
        credit.url = url;
      }
      normalizedCredits.push(credit);
    }
  }

  return normalizedCredits;
}

function measurePayloadBytes(
  rawInput: unknown,
): { ok: true; bytes: number; parsed: unknown } | { ok: false; bytes: number; code: VideoSubmitErrorCode; message: string } {
  if (typeof rawInput === 'string') {
    const bytes = utf8ByteLength(rawInput);
    if (bytes > ZERO_1102_LIMITS.MAX_PAYLOAD_BYTES) {
      return {
        ok: false,
        bytes,
        code: VIDEO_SUBMIT_ERROR_CODES.PAYLOAD_BYTE_CAP_EXCEEDED,
        message: `Payload UTF-8 size (${bytes} bytes) exceeds cap.`,
      };
    }
    try {
      const parsed: unknown = JSON.parse(rawInput);
      return { ok: true, bytes, parsed };
    } catch {
      return {
        ok: false,
        bytes,
        code: VIDEO_SUBMIT_ERROR_CODES.PAYLOAD_INVALID_JSON,
        message: 'Payload string is not valid JSON.',
      };
    }
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(rawInput);
  } catch {
    return {
      ok: false,
      bytes: 0,
      code: VIDEO_SUBMIT_ERROR_CODES.CIRCULAR_REFERENCE,
      message: 'Payload could not be serialized (possible circular reference).',
    };
  }

  if (serialized === undefined) {
    return {
      ok: false,
      bytes: 0,
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_ROOT,
      message: 'Payload must be a JSON object.',
    };
  }

  const bytes = utf8ByteLength(serialized);
  return { ok: true, bytes, parsed: rawInput };
}

function validateInternal(
  rawInput: unknown,
  options: VideoSubmitGuardOptions | undefined,
): ValidationResult<VideoSubmitDto | VideoUpdateDto> {
  const opts = resolveOptions(options);
  const errors: FieldValidationError[] = [];

  // For string inputs check against custom maxPayloadBytes before JSON.parse.
  if (typeof rawInput === 'string') {
    const rawBytes = utf8ByteLength(rawInput);
    if (rawBytes > opts.maxPayloadBytes) {
      errors.push({
        field: 'payload',
        code: VIDEO_SUBMIT_ERROR_CODES.PAYLOAD_BYTE_CAP_EXCEEDED,
        message: `Payload UTF-8 size (${rawBytes} bytes) exceeds limit of ${opts.maxPayloadBytes} bytes.`,
        meta: { actualBytes: rawBytes, maxBytes: opts.maxPayloadBytes },
      });
      return {
        ok: false,
        data: null,
        errors,
        metrics: { payloadBytes: rawBytes, maxDepthObserved: 0, nodeCount: 0 },
      };
    }
  }

  // Run structural scan before JSON.stringify for object inputs to catch cycles / depth bombs cheaply.
  let payloadBytes = 0;
  let root: unknown = rawInput;

  if (typeof rawInput === 'string') {
    const measured = measurePayloadBytes(rawInput);
    payloadBytes = measured.bytes;
    if (!measured.ok) {
      errors.push({
        field: 'payload',
        code: measured.code,
        message: measured.message,
        meta: { actualBytes: payloadBytes, maxBytes: opts.maxPayloadBytes },
      });
      return {
        ok: false,
        data: null,
        errors,
        metrics: { payloadBytes, maxDepthObserved: 0, nodeCount: 0 },
      };
    }
    root = measured.parsed;
  }

  const scan = scanPayloadStructure(root, opts, errors);

  if (typeof rawInput !== 'string' && !scan.aborted) {
    const measured = measurePayloadBytes(root);
    payloadBytes = measured.bytes;
    if (!measured.ok) {
      errors.push({
        field: 'payload',
        code: measured.code,
        message: measured.message,
      });
    } else if (payloadBytes > opts.maxPayloadBytes) {
      errors.push({
        field: 'payload',
        code: VIDEO_SUBMIT_ERROR_CODES.PAYLOAD_BYTE_CAP_EXCEEDED,
        message: `Payload UTF-8 size (${payloadBytes} bytes) exceeds limit of ${opts.maxPayloadBytes} bytes.`,
        meta: { actualBytes: payloadBytes, maxBytes: opts.maxPayloadBytes },
      });
    }
  }

  const metrics: GuardMetrics = {
    payloadBytes,
    maxDepthObserved: scan.maxDepthObserved,
    nodeCount: scan.nodeCount,
  };

  if (scan.aborted) {
    return { ok: false, data: null, errors, metrics };
  }

  if (!isPlainObject(root)) {
    errors.push({
      field: 'payload',
      code: VIDEO_SUBMIT_ERROR_CODES.INVALID_ROOT,
      message: 'Payload must be a plain JSON object.',
    });
    return { ok: false, data: null, errors, metrics };
  }

  // Reject unknown top-level keys if strictKeys is enabled.
  if (opts.strictKeys) {
    for (const key of Object.keys(root)) {
      if (!isPrototypePollutionKey(key) && !ALLOWED_TOP_LEVEL_KEYS.has(key)) {
        errors.push({
          field: key,
          code: VIDEO_SUBMIT_ERROR_CODES.UNKNOWN_FIELD,
          message: `Unknown field "${key}".`,
        });
      }
    }
  }

  const isSubmit = opts.mode === 'submit';

  // title
  const hasTitle = safeHasOwn(root, 'title') && root.title !== undefined;
  let title: string | undefined;
  if (hasTitle) {
    const validatedTitle = validateTitle(root.title, errors);
    if (validatedTitle !== null) {
      title = validatedTitle;
    }
  } else if (isSubmit) {
    errors.push({
      field: 'title',
      code: VIDEO_SUBMIT_ERROR_CODES.REQUIRED,
      message: 'title is required.',
    });
  }

  // description
  const hasDescription = safeHasOwn(root, 'description') && root.description !== undefined;
  let description: string | undefined;
  if (hasDescription) {
    const validatedDesc = validateDescription(root.description, errors);
    if (validatedDesc !== null) {
      description = validatedDesc;
    }
  } else if (isSubmit) {
    description = '';
  }

  // youtubeUrl / youtubeId / youtubeVideoId
  const rawYtField = safeHasOwn(root, 'youtubeUrl') && root.youtubeUrl !== undefined
    ? 'youtubeUrl'
    : safeHasOwn(root, 'youtubeVideoId') && root.youtubeVideoId !== undefined
      ? 'youtubeVideoId'
      : safeHasOwn(root, 'youtubeId') && root.youtubeId !== undefined
        ? 'youtubeId'
        : null;

  let youtubeRef: ParsedYouTubeReference | undefined;
  if (rawYtField !== null) {
    const parsedYt = parseYouTubeVideoReference(root[rawYtField] as string);
    if (!parsedYt.ok) {
      errors.push({
        field: rawYtField,
        code: parsedYt.code,
        message: parsedYt.message,
      });
    } else {
      youtubeRef = parsedYt.value;
    }
  } else if (isSubmit) {
    errors.push({
      field: 'youtubeUrl',
      code: VIDEO_SUBMIT_ERROR_CODES.REQUIRED,
      message: 'youtubeUrl (or youtubeId / youtubeVideoId) is required.',
    });
  }

  // eventId
  const hasEventId = safeHasOwn(root, 'eventId') && root.eventId !== undefined;
  let eventId: string | undefined;
  if (hasEventId) {
    const validatedEventId = validateIdentifier(root.eventId, 'eventId', errors);
    if (validatedEventId !== null) {
      eventId = validatedEventId;
    }
  } else if (isSubmit) {
    errors.push({
      field: 'eventId',
      code: VIDEO_SUBMIT_ERROR_CODES.REQUIRED,
      message: 'eventId is required.',
    });
  }

  // slotId (optional; null clears it on update)
  const hasSlotId = safeHasOwn(root, 'slotId') && root.slotId !== undefined;
  let slotId: string | null | undefined;
  if (hasSlotId) {
    if (root.slotId === null) {
      slotId = isSubmit ? undefined : null;
    } else {
      const validatedSlotId = validateIdentifier(root.slotId, 'slotId', errors);
      if (validatedSlotId !== null) {
        slotId = validatedSlotId;
      }
    }
  }

  // tags
  const hasTags = safeHasOwn(root, 'tags') && root.tags !== undefined;
  let tags: string[] | undefined;
  if (hasTags) {
    const validatedTags = validateTags(root.tags, opts, errors);
    if (validatedTags !== null) {
      tags = validatedTags;
    }
  } else if (isSubmit) {
    tags = [];
  }

  // credits / collaborators
  const creditsField = safeHasOwn(root, 'credits') && root.credits !== undefined
    ? 'credits'
    : safeHasOwn(root, 'collaborators') && root.collaborators !== undefined
      ? 'collaborators'
      : null;

  let credits: VideoCreditDto[] | undefined;
  if (creditsField !== null) {
    const validatedCredits = validateCredits(root[creditsField], creditsField, opts, errors);
    if (validatedCredits !== null) {
      credits = validatedCredits;
    }
  } else if (isSubmit) {
    credits = [];
  }

  // Ensure update payloads actually provide at least one updatable field.
  if (
    !isSubmit &&
    !hasTitle &&
    !hasDescription &&
    rawYtField === null &&
    !hasEventId &&
    !hasSlotId &&
    !hasTags &&
    creditsField === null
  ) {
    errors.push({
      field: 'payload',
      code: VIDEO_SUBMIT_ERROR_CODES.EMPTY_UPDATE,
      message: 'Update payload must include at least one valid field.',
    });
  }

  if (errors.length > 0) {
    return { ok: false, data: null, errors, metrics };
  }

  if (isSubmit) {
    const dto: {
      title: string;
      description: string;
      youtubeVideoId: string;
      youtubeUrl: string;
      youtubeShortUrl: string;
      youtubeEmbedUrl: string;
      eventId: string;
      slotId?: string;
      tags: readonly string[];
      credits: readonly VideoCreditDto[];
    } = {
      title: title as string,
      description: description ?? '',
      youtubeVideoId: (youtubeRef as ParsedYouTubeReference).videoId,
      youtubeUrl: (youtubeRef as ParsedYouTubeReference).canonicalUrl,
      youtubeShortUrl: (youtubeRef as ParsedYouTubeReference).shortUrl,
      youtubeEmbedUrl: (youtubeRef as ParsedYouTubeReference).embedUrl,
      eventId: eventId as string,
      tags: tags ?? [],
      credits: credits ?? [],
    };
    if (typeof slotId === 'string') {
      dto.slotId = slotId;
    }
    return { ok: true, data: dto, errors: [], metrics };
  }

  const patch: {
    title?: string;
    description?: string;
    youtubeVideoId?: string;
    youtubeUrl?: string;
    youtubeShortUrl?: string;
    youtubeEmbedUrl?: string;
    eventId?: string;
    slotId?: string | null;
    tags?: readonly string[];
    credits?: readonly VideoCreditDto[];
  } = {};

  if (title !== undefined) {
    patch.title = title;
  }
  if (description !== undefined) {
    patch.description = description;
  }
  if (youtubeRef !== undefined) {
    patch.youtubeVideoId = youtubeRef.videoId;
    patch.youtubeUrl = youtubeRef.canonicalUrl;
    patch.youtubeShortUrl = youtubeRef.shortUrl;
    patch.youtubeEmbedUrl = youtubeRef.embedUrl;
  }
  if (eventId !== undefined) {
    patch.eventId = eventId;
  }
  if (hasSlotId) {
    patch.slotId = slotId;
  }
  if (tags !== undefined) {
    patch.tags = tags;
  }
  if (credits !== undefined) {
    patch.credits = credits;
  }

  return { ok: true, data: patch, errors: [], metrics };
}

/**
 * Validate and normalize a full video submission payload (SA-086).
 */
export function validateVideoSubmitPayload(
  rawInput: unknown,
  options?: Omit<VideoSubmitGuardOptions, 'mode'>,
): ValidationResult<VideoSubmitDto> {
  return validateInternal(rawInput, { ...options, mode: 'submit' }) as ValidationResult<VideoSubmitDto>;
}

/**
 * Validate and normalize a partial video update payload (SA-088, SA-089).
 */
export function validateVideoUpdatePayload(
  rawInput: unknown,
  options?: Omit<VideoSubmitGuardOptions, 'mode'>,
): ValidationResult<VideoUpdateDto> {
  return validateInternal(rawInput, { ...options, mode: 'update' }) as ValidationResult<VideoUpdateDto>;
}
