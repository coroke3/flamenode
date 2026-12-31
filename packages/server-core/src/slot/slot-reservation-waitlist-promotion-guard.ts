/**
 * Pure deterministic slot reservation waitlist promotion guard for `/event/[id]/slots`.
 *
 * When one or more slots are released or expire, this module deterministically selects
 * eligible waitlist entries, applies FIFO/priority ordering with binary `userId` tie-breaking,
 * enforces depth and per-sweep promotion caps, computes offer TTL expiry timestamps, and
 * emits deeply frozen promotion plans with skip reasons and telemetry.
 *
 * Constraints:
 * - Zero external dependencies (no Node, DOM, or Cloudflare APIs).
 * - No implicit clock (`Date.now()`) or randomness (`Math.random()`).
 * - No input mutation; all returned structures are deeply frozen.
 * - Fail-closed on malformed timestamps, invalid numbers, empty/oversized IDs, or invalid config.
 */

export const DEFAULT_MAX_WAITLIST_DEPTH = 500;
export const DEFAULT_PROMOTION_OFFER_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_PROMOTIONS_PER_SWEEP = 25;
export const DEFAULT_MAX_ID_LENGTH = 128;
export const DEFAULT_MIN_PRIORITY = 0;
export const DEFAULT_MAX_PRIORITY = 1000;

export const MIN_VALID_TIMESTAMP_MS = 0;
export const MAX_VALID_TIMESTAMP_MS = 8_640_000_000_000_000;

export type SlotWaitlistPromotionErrorCode =
  | 'INVALID_CONFIG'
  | 'INVALID_INPUT'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_ID'
  | 'INVALID_NUMBER'
  | 'WAITLIST_DEPTH_EXCEEDED'
  | 'DUPLICATE_ENTRY_ID'
  | 'DUPLICATE_SLOT_ID';

export type WaitlistSkipReason =
  | 'ACTIVE_HOLD'
  | 'DUPLICATE_USER'
  | 'INELIGIBLE_USER'
  | 'EXPIRED_ENTRY'
  | 'NO_OPEN_SLOT'
  | 'SWEEP_CAP_REACHED';

export interface WaitlistConfigInput {
  readonly maxWaitlistDepth?: number;
  readonly offerTtlMs?: number;
  readonly maxPromotionsPerSweep?: number;
  readonly maxIdLength?: number;
  readonly minPriority?: number;
  readonly maxPriority?: number;
  readonly strictDepth?: boolean;
}

export interface NormalizedWaitlistConfig {
  readonly maxWaitlistDepth: number;
  readonly offerTtlMs: number;
  readonly maxPromotionsPerSweep: number;
  readonly maxIdLength: number;
  readonly minPriority: number;
  readonly maxPriority: number;
  readonly strictDepth: boolean;
}

export interface WaitlistEntryInput {
  readonly entryId: string;
  readonly eventId: string;
  readonly userId: string;
  readonly joinedAtMs: number;
  readonly priority?: number;
  readonly expiresAtMs?: number | null;
  readonly preferredSlotIds?: readonly string[];
  readonly eligible?: boolean;
}

export interface NormalizedWaitlistEntry {
  readonly entryId: string;
  readonly eventId: string;
  readonly userId: string;
  readonly joinedAtMs: number;
  readonly priority: number;
  readonly expiresAtMs: number | null;
  readonly preferredSlotIds: readonly string[];
  readonly eligible: boolean;
}

export interface SkippedWaitlistEntry {
  readonly entryId: string;
  readonly userId: string;
  readonly reason: WaitlistSkipReason;
}

export interface WaitlistPromotionOffer {
  readonly slotId: string;
  readonly entryId: string;
  readonly eventId: string;
  readonly userId: string;
  readonly priority: number;
  readonly joinedAtMs: number;
  readonly offeredAtMs: number;
  readonly offerExpiresAtMs: number;
  readonly rank: number;
  readonly matchedPreference: boolean;
}

export interface SelectWaitlistCandidatesInput {
  readonly eventId: string;
  readonly entries: readonly WaitlistEntryInput[];
  readonly nowMs: number;
  readonly activeHoldUserIds?: readonly string[] | ReadonlySet<string>;
  readonly suspendedUserIds?: readonly string[] | ReadonlySet<string>;
  readonly config?: WaitlistConfigInput;
}

export interface WaitlistSelectionResult {
  readonly candidates: readonly NormalizedWaitlistEntry[];
  readonly skipped: readonly SkippedWaitlistEntry[];
  readonly evaluatedCount: number;
}

export interface PlanWaitlistPromotionsInput {
  readonly eventId: string;
  readonly releasedSlotIds: readonly string[];
  readonly entries: readonly WaitlistEntryInput[];
  readonly nowMs: number;
  readonly activeHoldUserIds?: readonly string[] | ReadonlySet<string>;
  readonly suspendedUserIds?: readonly string[] | ReadonlySet<string>;
  readonly config?: WaitlistConfigInput;
}

export interface WaitlistPromotionTelemetry {
  readonly openSlotCount: number;
  readonly totalEntries: number;
  readonly eligibleCandidateCount: number;
  readonly promotedCount: number;
  readonly skippedCount: number;
  readonly remainingOpenSlotCount: number;
  readonly sweepCapReached: boolean;
  readonly skipReasons: Readonly<Record<WaitlistSkipReason, number>>;
}

export interface WaitlistPromotionPlan {
  readonly eventId: string;
  readonly nowMs: number;
  readonly offerExpiresAtMs: number;
  readonly promotions: readonly WaitlistPromotionOffer[];
  readonly skipped: readonly SkippedWaitlistEntry[];
  readonly remainingSlotIds: readonly string[];
  readonly telemetry: WaitlistPromotionTelemetry;
}

export type WaitlistPromotionEvaluation =
  | {
      readonly ok: true;
      readonly plan: WaitlistPromotionPlan;
    }
  | {
      readonly ok: false;
      readonly code: SlotWaitlistPromotionErrorCode;
      readonly message: string;
      readonly details: Readonly<Record<string, unknown>>;
    };

export class SlotWaitlistPromotionError extends Error {
  readonly code: SlotWaitlistPromotionErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: SlotWaitlistPromotionErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'SlotWaitlistPromotionError';
    this.code = code;
    this.details = deepFreeze(clonePlainData(details));
    Object.freeze(this);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clonePlainData<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => clonePlainData(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    out[key] = clonePlainData((value as Record<string, unknown>)[key]);
  }
  return out as T;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      deepFreeze(value[i]);
    }
  } else {
    const keys = Object.keys(value as Record<string, unknown>);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      deepFreeze((value as Record<string, unknown>)[k]);
    }
  }
  return value;
}

function compareBinary(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function assertFiniteSafeInteger(
  value: unknown,
  field: string,
  code: SlotWaitlistPromotionErrorCode = 'INVALID_NUMBER',
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
    throw new SlotWaitlistPromotionError(code, `${field} must be a finite safe integer`, {
      field,
      receivedType: typeof value,
      receivedValue: typeof value === 'number' ? String(value) : value,
    });
  }
  return value;
}

function assertTimestampMs(value: unknown, field: string): number {
  const ts = assertFiniteSafeInteger(value, field, 'INVALID_TIMESTAMP');
  if (ts < MIN_VALID_TIMESTAMP_MS || ts > MAX_VALID_TIMESTAMP_MS) {
    throw new SlotWaitlistPromotionError(
      'INVALID_TIMESTAMP',
      `${field} must be within [${MIN_VALID_TIMESTAMP_MS}, ${MAX_VALID_TIMESTAMP_MS}]`,
      { field, value: ts },
    );
  }
  return ts;
}

function assertId(value: unknown, field: string, maxIdLength: number): string {
  if (typeof value !== 'string') {
    throw new SlotWaitlistPromotionError('INVALID_ID', `${field} must be a string`, {
      field,
      receivedType: typeof value,
    });
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new SlotWaitlistPromotionError('INVALID_ID', `${field} must not be empty`, {
      field,
    });
  }
  if (trimmed.length > maxIdLength) {
    throw new SlotWaitlistPromotionError(
      'INVALID_ID',
      `${field} exceeds max length of ${maxIdLength}`,
      { field, length: trimmed.length, maxIdLength },
    );
  }
  return trimmed;
}

function normalizeUserIdSet(
  input: readonly string[] | ReadonlySet<string> | undefined,
  field: string,
  maxIdLength: number,
): Set<string> {
  const result = new Set<string>();
  if (input === undefined) {
    return result;
  }
  if (input instanceof Set) {
    for (const item of input) {
      result.add(assertId(item, field, maxIdLength));
    }
    return result;
  }
  if (!Array.isArray(input)) {
    throw new SlotWaitlistPromotionError(
      'INVALID_INPUT',
      `${field} must be an array or Set of user IDs`,
      { field },
    );
  }
  for (let i = 0; i < input.length; i += 1) {
    result.add(assertId(input[i], `${field}[${i}]`, maxIdLength));
  }
  return result;
}

function createEmptySkipReasonCounts(): Record<WaitlistSkipReason, number> {
  return {
    ACTIVE_HOLD: 0,
    DUPLICATE_USER: 0,
    INELIGIBLE_USER: 0,
    EXPIRED_ENTRY: 0,
    NO_OPEN_SLOT: 0,
    SWEEP_CAP_REACHED: 0,
  };
}

/**
 * Validates and normalizes waitlist promotion guard configuration.
 */
export function validateWaitlistConfig(config?: WaitlistConfigInput): NormalizedWaitlistConfig {
  if (config !== undefined && !isPlainRecord(config)) {
    throw new SlotWaitlistPromotionError('INVALID_CONFIG', 'config must be a plain object', {
      receivedType: typeof config,
    });
  }

  const maxIdLength =
    config?.maxIdLength === undefined
      ? DEFAULT_MAX_ID_LENGTH
      : assertFiniteSafeInteger(config.maxIdLength, 'config.maxIdLength', 'INVALID_CONFIG');
  if (maxIdLength < 1 || maxIdLength > 1024) {
    throw new SlotWaitlistPromotionError(
      'INVALID_CONFIG',
      'config.maxIdLength must be between 1 and 1024',
      { field: 'config.maxIdLength', value: maxIdLength },
    );
  }

  const maxWaitlistDepth =
    config?.maxWaitlistDepth === undefined
      ? DEFAULT_MAX_WAITLIST_DEPTH
      : assertFiniteSafeInteger(
          config.maxWaitlistDepth,
          'config.maxWaitlistDepth',
          'INVALID_CONFIG',
        );
  if (maxWaitlistDepth < 1) {
    throw new SlotWaitlistPromotionError(
      'INVALID_CONFIG',
      'config.maxWaitlistDepth must be >= 1',
      { field: 'config.maxWaitlistDepth', value: maxWaitlistDepth },
    );
  }

  const offerTtlMs =
    config?.offerTtlMs === undefined
      ? DEFAULT_PROMOTION_OFFER_TTL_MS
      : assertFiniteSafeInteger(config.offerTtlMs, 'config.offerTtlMs', 'INVALID_CONFIG');
  if (offerTtlMs < 1 || offerTtlMs > MAX_VALID_TIMESTAMP_MS) {
    throw new SlotWaitlistPromotionError(
      'INVALID_CONFIG',
      `config.offerTtlMs must be within [1, ${MAX_VALID_TIMESTAMP_MS}]`,
      { field: 'config.offerTtlMs', value: offerTtlMs },
    );
  }

  const maxPromotionsPerSweep =
    config?.maxPromotionsPerSweep === undefined
      ? DEFAULT_MAX_PROMOTIONS_PER_SWEEP
      : assertFiniteSafeInteger(
          config.maxPromotionsPerSweep,
          'config.maxPromotionsPerSweep',
          'INVALID_CONFIG',
        );
  if (maxPromotionsPerSweep < 0) {
    throw new SlotWaitlistPromotionError(
      'INVALID_CONFIG',
      'config.maxPromotionsPerSweep must be >= 0',
      { field: 'config.maxPromotionsPerSweep', value: maxPromotionsPerSweep },
    );
  }

  const minPriority =
    config?.minPriority === undefined
      ? DEFAULT_MIN_PRIORITY
      : assertFiniteSafeInteger(config.minPriority, 'config.minPriority', 'INVALID_CONFIG');

  const maxPriority =
    config?.maxPriority === undefined
      ? DEFAULT_MAX_PRIORITY
      : assertFiniteSafeInteger(config.maxPriority, 'config.maxPriority', 'INVALID_CONFIG');

  if (minPriority > maxPriority) {
    throw new SlotWaitlistPromotionError(
      'INVALID_CONFIG',
      'config.minPriority must be <= config.maxPriority',
      { minPriority, maxPriority },
    );
  }

  let strictDepth = true;
  if (config?.strictDepth !== undefined) {
    if (typeof config.strictDepth !== 'boolean') {
      throw new SlotWaitlistPromotionError(
        'INVALID_CONFIG',
        'config.strictDepth must be a boolean',
        { field: 'config.strictDepth', receivedType: typeof config.strictDepth },
      );
    }
    strictDepth = config.strictDepth;
  }

  return deepFreeze({
    maxWaitlistDepth,
    offerTtlMs,
    maxPromotionsPerSweep,
    maxIdLength,
    minPriority,
    maxPriority,
    strictDepth,
  });
}

/**
 * Validates and normalizes a single waitlist entry into a deeply frozen canonical record.
 */
export function normalizeWaitlistEntry(
  entry: WaitlistEntryInput,
  config?: WaitlistConfigInput,
): NormalizedWaitlistEntry {
  const cfg = validateWaitlistConfig(config);
  return normalizeWaitlistEntryWithConfig(entry, cfg, 0);
}

function normalizeWaitlistEntryWithConfig(
  entry: WaitlistEntryInput,
  cfg: NormalizedWaitlistConfig,
  index: number,
): NormalizedWaitlistEntry {
  if (!isPlainRecord(entry)) {
    throw new SlotWaitlistPromotionError('INVALID_INPUT', 'waitlist entry must be a plain object', {
      index,
      receivedType: typeof entry,
    });
  }

  const entryId = assertId(entry.entryId, `entries[${index}].entryId`, cfg.maxIdLength);
  const eventId = assertId(entry.eventId, `entries[${index}].eventId`, cfg.maxIdLength);
  const userId = assertId(entry.userId, `entries[${index}].userId`, cfg.maxIdLength);
  const joinedAtMs = assertTimestampMs(entry.joinedAtMs, `entries[${index}].joinedAtMs`);

  const priority =
    entry.priority === undefined
      ? 0
      : assertFiniteSafeInteger(entry.priority, `entries[${index}].priority`, 'INVALID_NUMBER');
  if (priority < cfg.minPriority || priority > cfg.maxPriority) {
    throw new SlotWaitlistPromotionError(
      'INVALID_NUMBER',
      `entries[${index}].priority must be within [${cfg.minPriority}, ${cfg.maxPriority}]`,
      {
        index,
        entryId,
        priority,
        minPriority: cfg.minPriority,
        maxPriority: cfg.maxPriority,
      },
    );
  }

  let expiresAtMs: number | null = null;
  if (entry.expiresAtMs !== undefined && entry.expiresAtMs !== null) {
    expiresAtMs = assertTimestampMs(entry.expiresAtMs, `entries[${index}].expiresAtMs`);
    if (expiresAtMs < joinedAtMs) {
      throw new SlotWaitlistPromotionError(
        'INVALID_TIMESTAMP',
        `entries[${index}].expiresAtMs must be >= joinedAtMs`,
        { index, entryId, joinedAtMs, expiresAtMs },
      );
    }
  }

  const preferredSlotIds: string[] = [];
  if (entry.preferredSlotIds !== undefined) {
    if (!Array.isArray(entry.preferredSlotIds)) {
      throw new SlotWaitlistPromotionError(
        'INVALID_INPUT',
        `entries[${index}].preferredSlotIds must be an array`,
        { index, entryId },
      );
    }
    const seenSlots = new Set<string>();
    for (let i = 0; i < entry.preferredSlotIds.length; i += 1) {
      const slotId = assertId(
        entry.preferredSlotIds[i],
        `entries[${index}].preferredSlotIds[${i}]`,
        cfg.maxIdLength,
      );
      if (!seenSlots.has(slotId)) {
        seenSlots.add(slotId);
        preferredSlotIds.push(slotId);
      }
    }
  }

  let eligible = true;
  if (entry.eligible !== undefined) {
    if (typeof entry.eligible !== 'boolean') {
      throw new SlotWaitlistPromotionError(
        'INVALID_INPUT',
        `entries[${index}].eligible must be a boolean`,
        { index, entryId, receivedType: typeof entry.eligible },
      );
    }
    eligible = entry.eligible;
  }

  return deepFreeze({
    entryId,
    eventId,
    userId,
    joinedAtMs,
    priority,
    expiresAtMs,
    preferredSlotIds,
    eligible,
  });
}

/**
 * Selects eligible waitlist promotion candidates ordered deterministically by:
 * 1. `priority` descending
 * 2. `joinedAtMs` ascending (FIFO)
 * 3. binary `userId` ascending (UTF-16 code unit order)
 * 4. binary `entryId` ascending (deterministic tie-breaker for duplicate user entries)
 *
 * Excludes users with active holds, duplicate lower-ranked user entries,
 * suspended/ineligible users, and expired waitlist entries.
 */
export function selectWaitlistPromotionCandidates(
  input: SelectWaitlistCandidatesInput,
): WaitlistSelectionResult {
  if (!isPlainRecord(input)) {
    throw new SlotWaitlistPromotionError('INVALID_INPUT', 'input must be a plain object');
  }
  const cfg = validateWaitlistConfig(input.config);
  return selectWithConfig(input, cfg);
}

function selectWithConfig(
  input: SelectWaitlistCandidatesInput,
  cfg: NormalizedWaitlistConfig,
): WaitlistSelectionResult {
  const eventId = assertId(input.eventId, 'eventId', cfg.maxIdLength);
  const nowMs = assertTimestampMs(input.nowMs, 'nowMs');

  if (!Array.isArray(input.entries)) {
    throw new SlotWaitlistPromotionError('INVALID_INPUT', 'entries must be an array');
  }

  if (cfg.strictDepth && input.entries.length > cfg.maxWaitlistDepth) {
    throw new SlotWaitlistPromotionError(
      'WAITLIST_DEPTH_EXCEEDED',
      `waitlist length ${input.entries.length} exceeds maxWaitlistDepth ${cfg.maxWaitlistDepth}`,
      {
        length: input.entries.length,
        maxWaitlistDepth: cfg.maxWaitlistDepth,
      },
    );
  }

  const activeHoldUsers = normalizeUserIdSet(
    input.activeHoldUserIds,
    'activeHoldUserIds',
    cfg.maxIdLength,
  );
  const suspendedUsers = normalizeUserIdSet(
    input.suspendedUserIds,
    'suspendedUserIds',
    cfg.maxIdLength,
  );

  const normalizedEntries: NormalizedWaitlistEntry[] = [];
  const seenEntryIds = new Set<string>();

  for (let i = 0; i < input.entries.length; i += 1) {
    const entry = normalizeWaitlistEntryWithConfig(input.entries[i], cfg, i);
    if (entry.eventId !== eventId) {
      throw new SlotWaitlistPromotionError(
        'INVALID_INPUT',
        `entries[${i}].eventId (${entry.eventId}) does not match target eventId (${eventId})`,
        { index: i, entryId: entry.entryId, entryEventId: entry.eventId, eventId },
      );
    }
    if (entry.joinedAtMs > nowMs) {
      throw new SlotWaitlistPromotionError(
        'INVALID_TIMESTAMP',
        `entries[${i}].joinedAtMs (${entry.joinedAtMs}) is in the future relative to nowMs (${nowMs})`,
        { index: i, entryId: entry.entryId, joinedAtMs: entry.joinedAtMs, nowMs },
      );
    }
    if (seenEntryIds.has(entry.entryId)) {
      throw new SlotWaitlistPromotionError(
        'DUPLICATE_ENTRY_ID',
        `duplicate waitlist entryId: ${entry.entryId}`,
        { index: i, entryId: entry.entryId },
      );
    }
    seenEntryIds.add(entry.entryId);
    normalizedEntries.push(entry);
  }

  normalizedEntries.sort((a, b) => {
    if (a.priority !== b.priority) {
      return b.priority - a.priority;
    }
    if (a.joinedAtMs !== b.joinedAtMs) {
      return a.joinedAtMs - b.joinedAtMs;
    }
    const userCmp = compareBinary(a.userId, b.userId);
    if (userCmp !== 0) {
      return userCmp;
    }
    return compareBinary(a.entryId, b.entryId);
  });

  const candidates: NormalizedWaitlistEntry[] = [];
  const skipped: SkippedWaitlistEntry[] = [];
  const seenUsers = new Set<string>();

  for (let i = 0; i < normalizedEntries.length; i += 1) {
    const entry = normalizedEntries[i];
    if (activeHoldUsers.has(entry.userId)) {
      skipped.push({ entryId: entry.entryId, userId: entry.userId, reason: 'ACTIVE_HOLD' });
      continue;
    }
    if (!entry.eligible || suspendedUsers.has(entry.userId)) {
      skipped.push({ entryId: entry.entryId, userId: entry.userId, reason: 'INELIGIBLE_USER' });
      continue;
    }
    if (entry.expiresAtMs !== null && entry.expiresAtMs <= nowMs) {
      skipped.push({ entryId: entry.entryId, userId: entry.userId, reason: 'EXPIRED_ENTRY' });
      continue;
    }
    if (seenUsers.has(entry.userId)) {
      skipped.push({ entryId: entry.entryId, userId: entry.userId, reason: 'DUPLICATE_USER' });
      continue;
    }
    seenUsers.add(entry.userId);
    candidates.push(entry);
  }

  return deepFreeze({
    candidates,
    skipped,
    evaluatedCount: normalizedEntries.length,
  });
}

/**
 * Matches released/open slot IDs to eligible waitlist candidates up to `maxPromotionsPerSweep`,
 * computes offer expiry `nowMs + offerTtlMs`, and returns deeply frozen promotions, skipped
 * entries with reasons, remaining unallocated slot IDs, and telemetry.
 */
export function planSlotWaitlistPromotions(
  input: PlanWaitlistPromotionsInput,
): WaitlistPromotionPlan {
  if (!isPlainRecord(input)) {
    throw new SlotWaitlistPromotionError('INVALID_INPUT', 'input must be a plain object');
  }
  const cfg = validateWaitlistConfig(input.config);
  const eventId = assertId(input.eventId, 'eventId', cfg.maxIdLength);
  const nowMs = assertTimestampMs(input.nowMs, 'nowMs');

  const offerExpiresAtMs = nowMs + cfg.offerTtlMs;
  if (!Number.isSafeInteger(offerExpiresAtMs) || offerExpiresAtMs > MAX_VALID_TIMESTAMP_MS) {
    throw new SlotWaitlistPromotionError(
      'INVALID_TIMESTAMP',
      'computed offerExpiresAtMs exceeds MAX_VALID_TIMESTAMP_MS',
      { nowMs, offerTtlMs: cfg.offerTtlMs },
    );
  }

  if (!Array.isArray(input.releasedSlotIds)) {
    throw new SlotWaitlistPromotionError('INVALID_INPUT', 'releasedSlotIds must be an array');
  }

  const availableSlots: string[] = [];
  const seenSlots = new Set<string>();
  for (let i = 0; i < input.releasedSlotIds.length; i += 1) {
    const slotId = assertId(
      input.releasedSlotIds[i],
      `releasedSlotIds[${i}]`,
      cfg.maxIdLength,
    );
    if (seenSlots.has(slotId)) {
      throw new SlotWaitlistPromotionError(
        'DUPLICATE_SLOT_ID',
        `duplicate released slotId: ${slotId}`,
        { index: i, slotId },
      );
    }
    seenSlots.add(slotId);
    availableSlots.push(slotId);
  }

  const selection = selectWithConfig(
    {
      eventId,
      entries: input.entries,
      nowMs,
      activeHoldUserIds: input.activeHoldUserIds,
      suspendedUserIds: input.suspendedUserIds,
      config: cfg,
    },
    cfg,
  );

  const openSlotSet = new Set(availableSlots);
  const promotions: WaitlistPromotionOffer[] = [];
  const skipped: SkippedWaitlistEntry[] = selection.skipped.map((item) => ({
    entryId: item.entryId,
    userId: item.userId,
    reason: item.reason,
  }));

  let sweepCapReached = false;

  for (let i = 0; i < selection.candidates.length; i += 1) {
    const candidate = selection.candidates[i];

    if (promotions.length >= cfg.maxPromotionsPerSweep) {
      sweepCapReached = openSlotSet.size > 0;
      skipped.push({
        entryId: candidate.entryId,
        userId: candidate.userId,
        reason: openSlotSet.size > 0 ? 'SWEEP_CAP_REACHED' : 'NO_OPEN_SLOT',
      });
      continue;
    }

    if (openSlotSet.size === 0) {
      skipped.push({
        entryId: candidate.entryId,
        userId: candidate.userId,
        reason: 'NO_OPEN_SLOT',
      });
      continue;
    }

    let chosenSlotId: string | null = null;
    let matchedPreference = false;

    for (let p = 0; p < candidate.preferredSlotIds.length; p += 1) {
      const pref = candidate.preferredSlotIds[p];
      if (openSlotSet.has(pref)) {
        chosenSlotId = pref;
        matchedPreference = true;
        break;
      }
    }

    if (chosenSlotId === null) {
      for (let s = 0; s < availableSlots.length; s += 1) {
        const slotId = availableSlots[s];
        if (openSlotSet.has(slotId)) {
          chosenSlotId = slotId;
          break;
        }
      }
    }

    if (chosenSlotId === null) {
      skipped.push({
        entryId: candidate.entryId,
        userId: candidate.userId,
        reason: 'NO_OPEN_SLOT',
      });
      continue;
    }

    openSlotSet.delete(chosenSlotId);
    promotions.push({
      slotId: chosenSlotId,
      entryId: candidate.entryId,
      eventId: candidate.eventId,
      userId: candidate.userId,
      priority: candidate.priority,
      joinedAtMs: candidate.joinedAtMs,
      offeredAtMs: nowMs,
      offerExpiresAtMs,
      rank: promotions.length + 1,
      matchedPreference,
    });
  }

  const remainingSlotIds = availableSlots.filter((slotId) => openSlotSet.has(slotId));
  const skipReasons = createEmptySkipReasonCounts();
  for (let i = 0; i < skipped.length; i += 1) {
    skipReasons[skipped[i].reason] += 1;
  }

  return deepFreeze({
    eventId,
    nowMs,
    offerExpiresAtMs,
    promotions,
    skipped,
    remainingSlotIds,
    telemetry: {
      openSlotCount: availableSlots.length,
      totalEntries: selection.evaluatedCount,
      eligibleCandidateCount: selection.candidates.length,
      promotedCount: promotions.length,
      skippedCount: skipped.length,
      remainingOpenSlotCount: remainingSlotIds.length,
      sweepCapReached,
      skipReasons,
    },
  });
}

/**
 * Non-throwing wrapper around `planSlotWaitlistPromotions`.
 * Returns `{ ok: true, plan }` or `{ ok: false, code, message, details }`.
 */
export function evaluateWaitlistPromotion(
  input: PlanWaitlistPromotionsInput,
): WaitlistPromotionEvaluation {
  try {
    const plan = planSlotWaitlistPromotions(input);
    return deepFreeze({ ok: true, plan });
  } catch (err: unknown) {
    if (err instanceof SlotWaitlistPromotionError) {
      return deepFreeze({
        ok: false,
        code: err.code,
        message: err.message,
        details: err.details,
      });
    }
    return deepFreeze({
      ok: false,
      code: 'INVALID_INPUT',
      message: err instanceof Error ? err.message : String(err),
      details: {},
    });
  }
}
