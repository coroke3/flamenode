/**
 * Pure deterministic event schedule window & sibling overlap guard (SA-021..024).
 *
 * Zero external dependencies. No I/O, no clocks, no input mutation.
 * All returned objects and arrays are deeply frozen.
 * Fail-closed on any malformed input or configuration.
 */

export const MS_PER_MINUTE = 60_000;
export const MS_PER_HOUR = 3_600_000;
export const MS_PER_DAY = 86_400_000;

export const DEFAULT_MIN_SUBMISSION_DURATION_MS = MS_PER_MINUTE;
export const DEFAULT_MIN_REVIEW_DURATION_MS = 0;
export const DEFAULT_MIN_PUBLISH_DURATION_MS = MS_PER_MINUTE;
export const DEFAULT_MAX_TOTAL_SPAN_MS = 365 * MS_PER_DAY;
export const DEFAULT_BUFFER_GAP_MS = 0;
export const DEFAULT_MAX_SIBLING_COUNT = 500;

export const DEFAULT_IGNORED_SIBLING_STATUSES: readonly string[] = Object.freeze([
  "archived",
  "cancelled",
]);

export const EVENT_SCHEDULE_ERROR_CODES = Object.freeze({
  INVALID_INPUT: "INVALID_INPUT",
  INVALID_CONFIG: "INVALID_CONFIG",
  INVALID_TIMESTAMP: "INVALID_TIMESTAMP",
  INVALID_PHASE_ORDER: "INVALID_PHASE_ORDER",
  PHASE_DURATION_TOO_SHORT: "PHASE_DURATION_TOO_SHORT",
  TOTAL_SPAN_EXCEEDED: "TOTAL_SPAN_EXCEEDED",
  SIBLING_LIMIT_EXCEEDED: "SIBLING_LIMIT_EXCEEDED",
  INVALID_SIBLING_RECORD: "INVALID_SIBLING_RECORD",
  SIBLING_OVERLAP: "SIBLING_OVERLAP",
  BUFFER_GAP_VIOLATION: "BUFFER_GAP_VIOLATION",
} as const);

export type EventScheduleErrorCode =
  (typeof EVENT_SCHEDULE_ERROR_CODES)[keyof typeof EVENT_SCHEDULE_ERROR_CODES];

export interface EventScheduleViolation {
  readonly code: EventScheduleErrorCode;
  readonly field: string;
  readonly message: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export interface EventScheduleWindowPolicy {
  readonly minSubmissionDurationMs?: number;
  readonly minReviewDurationMs?: number;
  readonly minPublishDurationMs?: number;
  readonly maxTotalSpanMs?: number;
}

export interface EventScheduleWindowInput {
  readonly submissionStartMs: number;
  readonly submissionEndMs: number;
  readonly reviewStartMs?: number | null;
  readonly reviewEndMs?: number | null;
  readonly publishStartMs: number;
  readonly publishEndMs: number;
}

export interface NormalizedEventScheduleWindow {
  readonly submissionStartMs: number;
  readonly submissionEndMs: number;
  readonly reviewStartMs: number | null;
  readonly reviewEndMs: number | null;
  readonly publishStartMs: number;
  readonly publishEndMs: number;
  readonly submissionDurationMs: number;
  readonly reviewDurationMs: number | null;
  readonly publishDurationMs: number;
  readonly totalSpanMs: number;
  readonly overallStartMs: number;
  readonly overallEndMs: number;
}

export interface EventScheduleWindowValidationResult {
  readonly ok: boolean;
  readonly window: Readonly<NormalizedEventScheduleWindow> | null;
  readonly violations: readonly Readonly<EventScheduleViolation>[];
}

export interface SiblingOverlapCandidateInput {
  readonly eventId: string;
  readonly seriesId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly status?: string | null;
}

export interface SiblingEventScheduleInput {
  readonly eventId: string;
  readonly seriesId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly status?: string | null;
}

export interface SiblingOverlapConfig {
  readonly bufferGapMs?: number;
  readonly ignoreArchived?: boolean;
  readonly ignoreCancelled?: boolean;
  readonly ignoredStatuses?: readonly string[];
  readonly maxSiblingCount?: number;
  readonly includeCrossSeries?: boolean;
}

export type SiblingScheduleConflictKind = "overlap" | "buffer_gap";

export interface SiblingScheduleConflict {
  readonly eventId: string;
  readonly seriesId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly status: string | null;
  readonly kind: SiblingScheduleConflictKind;
  readonly overlapMs: number;
  readonly gapMs: number;
  readonly requiredBufferGapMs: number;
}

export interface SiblingOverlapCheckResult {
  readonly ok: boolean;
  readonly candidateEventId: string | null;
  readonly candidateSeriesId: string | null;
  readonly candidateStartMs: number | null;
  readonly candidateEndMs: number | null;
  readonly checkedSiblingCount: number;
  readonly ignoredSiblingCount: number;
  readonly excludedSelfCount: number;
  readonly conflicts: readonly Readonly<SiblingScheduleConflict>[];
  readonly violations: readonly Readonly<EventScheduleViolation>[];
}

export interface EventScheduleCandidateInput extends EventScheduleWindowInput {
  readonly eventId: string;
  readonly seriesId: string;
  readonly status?: string | null;
}

export interface EventSchedulePlanInput {
  readonly candidate: EventScheduleCandidateInput;
  readonly siblings: readonly SiblingEventScheduleInput[];
  readonly policy?: EventScheduleWindowPolicy;
  readonly overlapConfig?: SiblingOverlapConfig;
}

export interface EventSchedulePlanResult {
  readonly ok: boolean;
  readonly windowResult: Readonly<EventScheduleWindowValidationResult>;
  readonly overlapResult: Readonly<SiblingOverlapCheckResult> | null;
  readonly violations: readonly Readonly<EventScheduleViolation>[];
}

export const DEFAULT_SCHEDULE_POLICY: Readonly<Required<EventScheduleWindowPolicy>> = Object.freeze({
  minSubmissionDurationMs: DEFAULT_MIN_SUBMISSION_DURATION_MS,
  minReviewDurationMs: DEFAULT_MIN_REVIEW_DURATION_MS,
  minPublishDurationMs: DEFAULT_MIN_PUBLISH_DURATION_MS,
  maxTotalSpanMs: DEFAULT_MAX_TOTAL_SPAN_MS,
});

export const DEFAULT_SIBLING_OVERLAP_CONFIG = Object.freeze({
  bufferGapMs: DEFAULT_BUFFER_GAP_MS,
  ignoreArchived: true,
  ignoreCancelled: true,
  maxSiblingCount: DEFAULT_MAX_SIBLING_COUNT,
  includeCrossSeries: false,
});

export class EventScheduleOverlapError extends Error {
  readonly code: EventScheduleErrorCode;
  readonly violations: readonly Readonly<EventScheduleViolation>[];
  readonly conflicts: readonly Readonly<SiblingScheduleConflict>[];

  constructor(
    message: string,
    code: EventScheduleErrorCode,
    violations: readonly EventScheduleViolation[] = [],
    conflicts: readonly SiblingScheduleConflict[] = [],
  ) {
    super(message);
    this.name = "EventScheduleOverlapError";
    this.code = code;
    this.violations = deepFreeze(violations.map((v) => cloneViolation(v)));
    this.conflicts = deepFreeze(conflicts.map((c) => ({ ...c })));
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const obj = value as object;
  if (seen.has(obj)) {
    return value;
  }
  seen.add(obj);

  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      deepFreeze(obj[i], seen);
    }
  } else {
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i += 1) {
      deepFreeze((obj as Record<string, unknown>)[keys[i]], seen);
    }
  }
  return Object.freeze(value);
}

function cloneViolation(v: EventScheduleViolation): EventScheduleViolation {
  if (v.detail === undefined) {
    return { code: v.code, field: v.field, message: v.message };
  }
  return { code: v.code, field: v.field, message: v.message, detail: { ...v.detail } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidNonNegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function compareBinary(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function resolveWindowPolicy(
  policy: EventScheduleWindowPolicy | undefined,
  violations: EventScheduleViolation[],
): Required<EventScheduleWindowPolicy> {
  if (policy === undefined) {
    return {
      minSubmissionDurationMs: DEFAULT_MIN_SUBMISSION_DURATION_MS,
      minReviewDurationMs: DEFAULT_MIN_REVIEW_DURATION_MS,
      minPublishDurationMs: DEFAULT_MIN_PUBLISH_DURATION_MS,
      maxTotalSpanMs: DEFAULT_MAX_TOTAL_SPAN_MS,
    };
  }
  if (!isPlainObject(policy)) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
      field: "policy",
      message: "Schedule window policy must be a plain object.",
    });
    return {
      minSubmissionDurationMs: DEFAULT_MIN_SUBMISSION_DURATION_MS,
      minReviewDurationMs: DEFAULT_MIN_REVIEW_DURATION_MS,
      minPublishDurationMs: DEFAULT_MIN_PUBLISH_DURATION_MS,
      maxTotalSpanMs: DEFAULT_MAX_TOTAL_SPAN_MS,
    };
  }

  const readNonNegInt = (key: keyof EventScheduleWindowPolicy, fallback: number): number => {
    const raw = policy[key];
    if (raw === undefined) {
      return fallback;
    }
    if (!isValidNonNegativeSafeInt(raw)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
        field: `policy.${key}`,
        message: `Policy field "${key}" must be a non-negative safe integer.`,
        detail: { value: typeof raw === "number" ? String(raw) : typeof raw },
      });
      return fallback;
    }
    return normalizeZero(raw);
  };

  return {
    minSubmissionDurationMs: readNonNegInt(
      "minSubmissionDurationMs",
      DEFAULT_MIN_SUBMISSION_DURATION_MS,
    ),
    minReviewDurationMs: readNonNegInt("minReviewDurationMs", DEFAULT_MIN_REVIEW_DURATION_MS),
    minPublishDurationMs: readNonNegInt("minPublishDurationMs", DEFAULT_MIN_PUBLISH_DURATION_MS),
    maxTotalSpanMs: readNonNegInt("maxTotalSpanMs", DEFAULT_MAX_TOTAL_SPAN_MS),
  };
}

export function validateEventScheduleWindow(
  input: EventScheduleWindowInput,
  policy?: EventScheduleWindowPolicy,
): Readonly<EventScheduleWindowValidationResult> {
  const violations: EventScheduleViolation[] = [];
  const resolvedPolicy = resolveWindowPolicy(policy, violations);

  if (!isPlainObject(input)) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      field: "window",
      message: "Schedule window input must be a plain object.",
    });
    return deepFreeze({ ok: false, window: null, violations });
  }

  const requiredFields = [
    "submissionStartMs",
    "submissionEndMs",
    "publishStartMs",
    "publishEndMs",
  ] as const;

  for (const field of requiredFields) {
    const val = input[field];
    if (!isValidNonNegativeSafeInt(val)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP,
        field,
        message: `Timestamp "${field}" must be a non-negative safe integer.`,
        detail: { value: typeof val === "number" ? String(val) : typeof val },
      });
    }
  }

  const rawReviewStart = input.reviewStartMs;
  const rawReviewEnd = input.reviewEndMs;
  const hasReviewStart = rawReviewStart !== undefined && rawReviewStart !== null;
  const hasReviewEnd = rawReviewEnd !== undefined && rawReviewEnd !== null;

  if (hasReviewStart !== hasReviewEnd) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER,
      field: hasReviewStart ? "reviewEndMs" : "reviewStartMs",
      message: "Both reviewStartMs and reviewEndMs must be provided together when specifying a review window.",
    });
  } else if (hasReviewStart && hasReviewEnd) {
    if (!isValidNonNegativeSafeInt(rawReviewStart)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP,
        field: "reviewStartMs",
        message: 'Timestamp "reviewStartMs" must be a non-negative safe integer.',
        detail: { value: typeof rawReviewStart === "number" ? String(rawReviewStart) : typeof rawReviewStart },
      });
    }
    if (!isValidNonNegativeSafeInt(rawReviewEnd)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP,
        field: "reviewEndMs",
        message: 'Timestamp "reviewEndMs" must be a non-negative safe integer.',
        detail: { value: typeof rawReviewEnd === "number" ? String(rawReviewEnd) : typeof rawReviewEnd },
      });
    }
  }

  if (violations.length > 0) {
    return deepFreeze({ ok: false, window: null, violations });
  }

  const submissionStartMs = normalizeZero(input.submissionStartMs);
  const submissionEndMs = normalizeZero(input.submissionEndMs);
  const publishStartMs = normalizeZero(input.publishStartMs);
  const publishEndMs = normalizeZero(input.publishEndMs);
  const reviewStartMs = hasReviewStart ? normalizeZero(rawReviewStart as number) : null;
  const reviewEndMs = hasReviewEnd ? normalizeZero(rawReviewEnd as number) : null;

  if (!(submissionStartMs < submissionEndMs)) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER,
      field: "submissionEndMs",
      message: "submissionStartMs must be strictly less than submissionEndMs.",
      detail: { submissionStartMs, submissionEndMs },
    });
  }

  if (reviewStartMs !== null && reviewEndMs !== null) {
    if (!(submissionEndMs <= reviewStartMs)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER,
        field: "reviewStartMs",
        message: "submissionEndMs must be less than or equal to reviewStartMs.",
        detail: { submissionEndMs, reviewStartMs },
      });
    }
    if (!(reviewStartMs < reviewEndMs)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER,
        field: "reviewEndMs",
        message: "reviewStartMs must be strictly less than reviewEndMs.",
        detail: { reviewStartMs, reviewEndMs },
      });
    }
    if (!(reviewEndMs <= publishStartMs)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER,
        field: "publishStartMs",
        message: "reviewEndMs must be less than or equal to publishStartMs.",
        detail: { reviewEndMs, publishStartMs },
      });
    }
  } else if (!(submissionEndMs <= publishStartMs)) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER,
      field: "publishStartMs",
      message: "submissionEndMs must be less than or equal to publishStartMs.",
      detail: { submissionEndMs, publishStartMs },
    });
  }

  if (!(publishStartMs < publishEndMs)) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER,
      field: "publishEndMs",
      message: "publishStartMs must be strictly less than publishEndMs.",
      detail: { publishStartMs, publishEndMs },
    });
  }

  const submissionDurationMs = submissionEndMs - submissionStartMs;
  const reviewDurationMs =
    reviewStartMs !== null && reviewEndMs !== null ? reviewEndMs - reviewStartMs : null;
  const publishDurationMs = publishEndMs - publishStartMs;
  const totalSpanMs = publishEndMs - submissionStartMs;

  if (
    submissionDurationMs >= 0 &&
    submissionDurationMs < resolvedPolicy.minSubmissionDurationMs
  ) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.PHASE_DURATION_TOO_SHORT,
      field: "submissionDurationMs",
      message: `Submission duration (${submissionDurationMs}ms) is shorter than minimum (${resolvedPolicy.minSubmissionDurationMs}ms).`,
      detail: {
        actualMs: submissionDurationMs,
        minMs: resolvedPolicy.minSubmissionDurationMs,
      },
    });
  }

  if (
    reviewDurationMs !== null &&
    reviewDurationMs >= 0 &&
    reviewDurationMs < resolvedPolicy.minReviewDurationMs
  ) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.PHASE_DURATION_TOO_SHORT,
      field: "reviewDurationMs",
      message: `Review duration (${reviewDurationMs}ms) is shorter than minimum (${resolvedPolicy.minReviewDurationMs}ms).`,
      detail: {
        actualMs: reviewDurationMs,
        minMs: resolvedPolicy.minReviewDurationMs,
      },
    });
  }

  if (publishDurationMs >= 0 && publishDurationMs < resolvedPolicy.minPublishDurationMs) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.PHASE_DURATION_TOO_SHORT,
      field: "publishDurationMs",
      message: `Publish duration (${publishDurationMs}ms) is shorter than minimum (${resolvedPolicy.minPublishDurationMs}ms).`,
      detail: {
        actualMs: publishDurationMs,
        minMs: resolvedPolicy.minPublishDurationMs,
      },
    });
  }

  if (totalSpanMs > resolvedPolicy.maxTotalSpanMs) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.TOTAL_SPAN_EXCEEDED,
      field: "totalSpanMs",
      message: `Total schedule span (${totalSpanMs}ms) exceeds maximum (${resolvedPolicy.maxTotalSpanMs}ms).`,
      detail: {
        actualMs: totalSpanMs,
        maxMs: resolvedPolicy.maxTotalSpanMs,
      },
    });
  }

  if (violations.length > 0) {
    return deepFreeze({ ok: false, window: null, violations });
  }

  return deepFreeze({
    ok: true,
    window: {
      submissionStartMs,
      submissionEndMs,
      reviewStartMs,
      reviewEndMs,
      publishStartMs,
      publishEndMs,
      submissionDurationMs,
      reviewDurationMs,
      publishDurationMs,
      totalSpanMs,
      overallStartMs: submissionStartMs,
      overallEndMs: publishEndMs,
    },
    violations: [],
  });
}

interface ResolvedOverlapConfig {
  bufferGapMs: number;
  ignoredStatusSet: Set<string>;
  maxSiblingCount: number;
  includeCrossSeries: boolean;
}

function resolveOverlapConfig(
  config: SiblingOverlapConfig | undefined,
  violations: EventScheduleViolation[],
): ResolvedOverlapConfig {
  const defaultIgnored = new Set<string>([...DEFAULT_IGNORED_SIBLING_STATUSES, "canceled"]);
  if (config === undefined) {
    return {
      bufferGapMs: DEFAULT_BUFFER_GAP_MS,
      ignoredStatusSet: defaultIgnored,
      maxSiblingCount: DEFAULT_MAX_SIBLING_COUNT,
      includeCrossSeries: false,
    };
  }
  if (!isPlainObject(config)) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
      field: "overlapConfig",
      message: "Sibling overlap config must be a plain object.",
    });
    return {
      bufferGapMs: DEFAULT_BUFFER_GAP_MS,
      ignoredStatusSet: defaultIgnored,
      maxSiblingCount: DEFAULT_MAX_SIBLING_COUNT,
      includeCrossSeries: false,
    };
  }

  let bufferGapMs = DEFAULT_BUFFER_GAP_MS;
  if (config.bufferGapMs !== undefined) {
    if (!isValidNonNegativeSafeInt(config.bufferGapMs)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
        field: "overlapConfig.bufferGapMs",
        message: 'Config field "bufferGapMs" must be a non-negative safe integer.',
        detail: { value: typeof config.bufferGapMs === "number" ? String(config.bufferGapMs) : typeof config.bufferGapMs },
      });
    } else {
      bufferGapMs = normalizeZero(config.bufferGapMs);
    }
  }

  let maxSiblingCount = DEFAULT_MAX_SIBLING_COUNT;
  if (config.maxSiblingCount !== undefined) {
    if (!isValidNonNegativeSafeInt(config.maxSiblingCount)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
        field: "overlapConfig.maxSiblingCount",
        message: 'Config field "maxSiblingCount" must be a non-negative safe integer.',
        detail: { value: typeof config.maxSiblingCount === "number" ? String(config.maxSiblingCount) : typeof config.maxSiblingCount },
      });
    } else {
      maxSiblingCount = normalizeZero(config.maxSiblingCount);
    }
  }

  let includeCrossSeries = false;
  if (config.includeCrossSeries !== undefined) {
    if (typeof config.includeCrossSeries !== "boolean") {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
        field: "overlapConfig.includeCrossSeries",
        message: 'Config field "includeCrossSeries" must be a boolean.',
      });
    } else {
      includeCrossSeries = config.includeCrossSeries;
    }
  }

  let ignoreArchived = true;
  if (config.ignoreArchived !== undefined) {
    if (typeof config.ignoreArchived !== "boolean") {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
        field: "overlapConfig.ignoreArchived",
        message: 'Config field "ignoreArchived" must be a boolean.',
      });
    } else {
      ignoreArchived = config.ignoreArchived;
    }
  }

  let ignoreCancelled = true;
  if (config.ignoreCancelled !== undefined) {
    if (typeof config.ignoreCancelled !== "boolean") {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
        field: "overlapConfig.ignoreCancelled",
        message: 'Config field "ignoreCancelled" must be a boolean.',
      });
    } else {
      ignoreCancelled = config.ignoreCancelled;
    }
  }

  const ignoredStatusSet = new Set<string>();
  if (config.ignoredStatuses !== undefined) {
    if (!Array.isArray(config.ignoredStatuses)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
        field: "overlapConfig.ignoredStatuses",
        message: 'Config field "ignoredStatuses" must be an array of non-empty strings.',
      });
    } else {
      for (let i = 0; i < config.ignoredStatuses.length; i += 1) {
        const s = config.ignoredStatuses[i];
        if (!isNonEmptyString(s)) {
          violations.push({
            code: EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG,
            field: `overlapConfig.ignoredStatuses[${i}]`,
            message: "Each ignored status must be a non-empty string.",
          });
        } else {
          ignoredStatusSet.add(s.trim().toLowerCase());
        }
      }
    }
  } else {
    if (ignoreArchived) ignoredStatusSet.add("archived");
    if (ignoreCancelled) {
      ignoredStatusSet.add("cancelled");
      ignoredStatusSet.add("canceled");
    }
  }

  return {
    bufferGapMs,
    ignoredStatusSet,
    maxSiblingCount,
    includeCrossSeries,
  };
}

export function detectSiblingScheduleOverlaps(
  candidate: SiblingOverlapCandidateInput,
  siblings: readonly SiblingEventScheduleInput[],
  config?: SiblingOverlapConfig,
): Readonly<SiblingOverlapCheckResult> {
  const violations: EventScheduleViolation[] = [];
  const resolvedConfig = resolveOverlapConfig(config, violations);

  let candidateEventId: string | null = null;
  let candidateSeriesId: string | null = null;
  let candidateStartMs: number | null = null;
  let candidateEndMs: number | null = null;

  if (!isPlainObject(candidate)) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      field: "candidate",
      message: "Candidate event must be a plain object.",
    });
  } else {
    if (!isNonEmptyString(candidate.eventId)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_INPUT,
        field: "candidate.eventId",
        message: "Candidate eventId must be a non-empty string.",
      });
    } else {
      candidateEventId = candidate.eventId;
    }

    if (!isNonEmptyString(candidate.seriesId)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_INPUT,
        field: "candidate.seriesId",
        message: "Candidate seriesId must be a non-empty string.",
      });
    } else {
      candidateSeriesId = candidate.seriesId;
    }

    const startValid = isValidNonNegativeSafeInt(candidate.startMs);
    const endValid = isValidNonNegativeSafeInt(candidate.endMs);
    if (!startValid) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP,
        field: "candidate.startMs",
        message: "Candidate startMs must be a non-negative safe integer.",
      });
    }
    if (!endValid) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP,
        field: "candidate.endMs",
        message: "Candidate endMs must be a non-negative safe integer.",
      });
    }
    if (startValid && endValid) {
      candidateStartMs = normalizeZero(candidate.startMs);
      candidateEndMs = normalizeZero(candidate.endMs);
      if (!(candidateStartMs < candidateEndMs)) {
        violations.push({
          code: EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER,
          field: "candidate.endMs",
          message: "Candidate startMs must be strictly less than endMs.",
          detail: { startMs: candidateStartMs, endMs: candidateEndMs },
        });
      }
    }
  }

  if (!Array.isArray(siblings)) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      field: "siblings",
      message: "Siblings list must be an array.",
    });
    return deepFreeze({
      ok: false,
      candidateEventId,
      candidateSeriesId,
      candidateStartMs,
      candidateEndMs,
      checkedSiblingCount: 0,
      ignoredSiblingCount: 0,
      excludedSelfCount: 0,
      conflicts: [],
      violations,
    });
  }

  if (siblings.length > resolvedConfig.maxSiblingCount) {
    violations.push({
      code: EVENT_SCHEDULE_ERROR_CODES.SIBLING_LIMIT_EXCEEDED,
      field: "siblings",
      message: `Sibling count (${siblings.length}) exceeds maximum allowed (${resolvedConfig.maxSiblingCount}).`,
      detail: { actualCount: siblings.length, maxCount: resolvedConfig.maxSiblingCount },
    });
    return deepFreeze({
      ok: false,
      candidateEventId,
      candidateSeriesId,
      candidateStartMs,
      candidateEndMs,
      checkedSiblingCount: 0,
      ignoredSiblingCount: 0,
      excludedSelfCount: 0,
      conflicts: [],
      violations,
    });
  }

  if (violations.length > 0) {
    return deepFreeze({
      ok: false,
      candidateEventId,
      candidateSeriesId,
      candidateStartMs,
      candidateEndMs,
      checkedSiblingCount: 0,
      ignoredSiblingCount: 0,
      excludedSelfCount: 0,
      conflicts: [],
      violations,
    });
  }

  const cEventId = candidateEventId as string;
  const cSeriesId = candidateSeriesId as string;
  const cStartMs = candidateStartMs as number;
  const cEndMs = candidateEndMs as number;

  let checkedSiblingCount = 0;
  let ignoredSiblingCount = 0;
  let excludedSelfCount = 0;
  const conflicts: SiblingScheduleConflict[] = [];

  for (let i = 0; i < siblings.length; i += 1) {
    const sibling = siblings[i];
    if (!isPlainObject(sibling)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_SIBLING_RECORD,
        field: `siblings[${i}]`,
        message: `Sibling record at index ${i} must be a plain object.`,
      });
      continue;
    }

    if (!isNonEmptyString(sibling.eventId)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_SIBLING_RECORD,
        field: `siblings[${i}].eventId`,
        message: `Sibling record at index ${i} must have a non-empty eventId.`,
      });
      continue;
    }

    if (!isNonEmptyString(sibling.seriesId)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_SIBLING_RECORD,
        field: `siblings[${i}].seriesId`,
        message: `Sibling record at index ${i} must have a non-empty seriesId.`,
      });
      continue;
    }

    if (
      sibling.status !== undefined &&
      sibling.status !== null &&
      typeof sibling.status !== "string"
    ) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_SIBLING_RECORD,
        field: `siblings[${i}].status`,
        message: `Sibling record at index ${i} has non-string status.`,
      });
      continue;
    }

    if (
      !isValidNonNegativeSafeInt(sibling.startMs) ||
      !isValidNonNegativeSafeInt(sibling.endMs)
    ) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_SIBLING_RECORD,
        field: `siblings[${i}]`,
        message: `Sibling "${sibling.eventId}" must have non-negative safe integer startMs and endMs.`,
      });
      continue;
    }

    const sStartMs = normalizeZero(sibling.startMs);
    const sEndMs = normalizeZero(sibling.endMs);
    if (!(sStartMs < sEndMs)) {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.INVALID_SIBLING_RECORD,
        field: `siblings[${i}]`,
        message: `Sibling "${sibling.eventId}" must have startMs strictly less than endMs.`,
        detail: { eventId: sibling.eventId, startMs: sStartMs, endMs: sEndMs },
      });
      continue;
    }

    if (sibling.eventId === cEventId) {
      excludedSelfCount += 1;
      continue;
    }

    if (!resolvedConfig.includeCrossSeries && sibling.seriesId !== cSeriesId) {
      ignoredSiblingCount += 1;
      continue;
    }

    const normalizedStatus =
      typeof sibling.status === "string" ? sibling.status.trim().toLowerCase() : null;
    if (normalizedStatus !== null && resolvedConfig.ignoredStatusSet.has(normalizedStatus)) {
      ignoredSiblingCount += 1;
      continue;
    }

    checkedSiblingCount += 1;

    const overlaps = cStartMs < sEndMs && sStartMs < cEndMs;
    if (overlaps) {
      const overlapMs = Math.min(cEndMs, sEndMs) - Math.max(cStartMs, sStartMs);
      conflicts.push({
        eventId: sibling.eventId,
        seriesId: sibling.seriesId,
        startMs: sStartMs,
        endMs: sEndMs,
        status: sibling.status ?? null,
        kind: "overlap",
        overlapMs,
        gapMs: 0,
        requiredBufferGapMs: resolvedConfig.bufferGapMs,
      });
    } else if (resolvedConfig.bufferGapMs > 0) {
      const gapMs = Math.max(cStartMs - sEndMs, sStartMs - cEndMs);
      if (gapMs < resolvedConfig.bufferGapMs) {
        conflicts.push({
          eventId: sibling.eventId,
          seriesId: sibling.seriesId,
          startMs: sStartMs,
          endMs: sEndMs,
          status: sibling.status ?? null,
          kind: "buffer_gap",
          overlapMs: 0,
          gapMs,
          requiredBufferGapMs: resolvedConfig.bufferGapMs,
        });
      }
    }
  }

  conflicts.sort((a, b) => {
    if (a.startMs !== b.startMs) {
      return a.startMs - b.startMs;
    }
    return compareBinary(a.eventId, b.eventId);
  });

  for (let i = 0; i < conflicts.length; i += 1) {
    const c = conflicts[i];
    if (c.kind === "overlap") {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.SIBLING_OVERLAP,
        field: "siblings",
        message: `Schedule overlaps sibling event "${c.eventId}" by ${c.overlapMs}ms.`,
        detail: {
          siblingEventId: c.eventId,
          siblingSeriesId: c.seriesId,
          overlapMs: c.overlapMs,
          startMs: c.startMs,
          endMs: c.endMs,
        },
      });
    } else {
      violations.push({
        code: EVENT_SCHEDULE_ERROR_CODES.BUFFER_GAP_VIOLATION,
        field: "siblings",
        message: `Schedule violates buffer gap (${c.gapMs}ms < ${c.requiredBufferGapMs}ms) with sibling event "${c.eventId}".`,
        detail: {
          siblingEventId: c.eventId,
          siblingSeriesId: c.seriesId,
          gapMs: c.gapMs,
          requiredBufferGapMs: c.requiredBufferGapMs,
          startMs: c.startMs,
          endMs: c.endMs,
        },
      });
    }
  }

  return deepFreeze({
    ok: violations.length === 0,
    candidateEventId: cEventId,
    candidateSeriesId: cSeriesId,
    candidateStartMs: cStartMs,
    candidateEndMs: cEndMs,
    checkedSiblingCount,
    ignoredSiblingCount,
    excludedSelfCount,
    conflicts,
    violations,
  });
}

export function evaluateEventSchedulePlan(
  input: EventSchedulePlanInput,
): Readonly<EventSchedulePlanResult> {
  if (!isPlainObject(input)) {
    const violation: EventScheduleViolation = {
      code: EVENT_SCHEDULE_ERROR_CODES.INVALID_INPUT,
      field: "plan",
      message: "Schedule plan input must be a plain object.",
    };
    const windowResult: EventScheduleWindowValidationResult = {
      ok: false,
      window: null,
      violations: [violation],
    };
    return deepFreeze({
      ok: false,
      windowResult,
      overlapResult: null,
      violations: [violation],
    });
  }

  const windowResult = validateEventScheduleWindow(input.candidate, input.policy);
  if (!windowResult.ok || windowResult.window === null) {
    return deepFreeze({
      ok: false,
      windowResult,
      overlapResult: null,
      violations: windowResult.violations.map((v) => cloneViolation(v)),
    });
  }

  const overlapResult = detectSiblingScheduleOverlaps(
    {
      eventId: input.candidate.eventId,
      seriesId: input.candidate.seriesId,
      startMs: windowResult.window.overallStartMs,
      endMs: windowResult.window.overallEndMs,
      status: input.candidate.status ?? null,
    },
    input.siblings,
    input.overlapConfig,
  );

  const combinedViolations: EventScheduleViolation[] = [
    ...windowResult.violations.map((v) => cloneViolation(v)),
    ...overlapResult.violations.map((v) => cloneViolation(v)),
  ];

  return deepFreeze({
    ok: windowResult.ok && overlapResult.ok,
    windowResult,
    overlapResult,
    violations: combinedViolations,
  });
}

export function assertEventScheduleValid(
  input: EventSchedulePlanInput,
): Readonly<EventSchedulePlanResult> {
  const result = evaluateEventSchedulePlan(input);
  if (!result.ok) {
    const primaryCode =
      result.violations[0]?.code ?? EVENT_SCHEDULE_ERROR_CODES.INVALID_INPUT;
    const summary =
      result.violations[0]?.message ?? "Event schedule validation failed.";
    throw new EventScheduleOverlapError(
      summary,
      primaryCode,
      result.violations,
      result.overlapResult?.conflicts ?? [],
    );
  }
  return result;
}
