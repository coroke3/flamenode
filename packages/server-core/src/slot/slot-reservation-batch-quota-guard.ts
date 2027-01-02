/**
 * Pure zero-dependency reservation batch quota & Cloudflare D1 fan-out guard
 * for `/event/[id]/slots` viewer panels and batch admission planning.
 *
 * Compatible with ES2022, NodeNext, `--experimental-strip-types`, and
 * Cloudflare Workers free-tier / ZERO_1102 environments (no `node:*` imports).
 */

export const DEFAULT_MAX_SLOTS_PER_USER = 5;
export const DEFAULT_COOLDOWN_MS = 10_000;
export const DEFAULT_MAX_D1_WRITES_PER_REQUEST = 50;
export const DEFAULT_D1_WRITES_PER_RESERVATION = 2;
export const DEFAULT_D1_BASE_WRITE_OVERHEAD = 1;
export const DEFAULT_MAX_BATCH_SIZE = 20;

export const REJECTION_REASONS = {
  INVALID_SLOT_ID: 'INVALID_SLOT_ID',
  DUPLICATE_SLOT_ID: 'DUPLICATE_SLOT_ID',
  SLOT_NOT_FOUND: 'SLOT_NOT_FOUND',
  INVALID_SLOT_WINDOW: 'INVALID_SLOT_WINDOW',
  SLOT_NOT_OPEN_YET: 'SLOT_NOT_OPEN_YET',
  SLOT_CLOSED: 'SLOT_CLOSED',
  SLOT_EXPIRED: 'SLOT_EXPIRED',
  ALREADY_RESERVED: 'ALREADY_RESERVED',
  SLOT_FULL: 'SLOT_FULL',
  TIME_WINDOW_OVERLAP_EXISTING: 'TIME_WINDOW_OVERLAP_EXISTING',
  TIME_WINDOW_OVERLAP_BATCH: 'TIME_WINDOW_OVERLAP_BATCH',
  COOLDOWN_ACTIVE: 'COOLDOWN_ACTIVE',
  USER_QUOTA_EXCEEDED: 'USER_QUOTA_EXCEEDED',
  D1_WRITE_BUDGET_EXCEEDED: 'D1_WRITE_BUDGET_EXCEEDED',
  ATOMIC_ROLLBACK: 'ATOMIC_ROLLBACK',
} as const;

export type RejectionReason =
  (typeof REJECTION_REASONS)[keyof typeof REJECTION_REASONS];

export type ReservationBatchMode = 'atomic' | 'partial';

export type AdmissionStatus = 'ACCEPTED' | 'PARTIAL' | 'REJECTED' | 'EMPTY';

export type SlotViewerStatus =
  | 'OPEN'
  | 'FULL'
  | 'CLOSED'
  | 'EXPIRED'
  | 'NOT_OPEN_YET'
  | 'ALREADY_RESERVED'
  | 'OVERLAPPING'
  | 'COOLDOWN_LOCKED'
  | 'QUOTA_REACHED'
  | 'INVALID_WINDOW';

export interface EventSlotDefinition {
  readonly id: string;
  readonly label?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly capacity: number;
  readonly reservedCount: number;
  readonly isClosed?: boolean;
  readonly opensAtMs?: number;
  readonly closesAtMs?: number;
}

export interface ExistingUserReservation {
  readonly slotId: string;
  readonly startMs: number;
  readonly endMs: number;
}

export interface ReservationQuotaPolicy {
  readonly maxSlotsPerUser?: number;
  readonly cooldownMs?: number;
  readonly maxD1WritesPerRequest?: number;
  readonly d1WritesPerReservation?: number;
  readonly d1BaseWriteOverhead?: number;
  readonly maxBatchSize?: number;
  readonly allowAdjacentWindows?: boolean;
}

export interface ResolvedReservationQuotaPolicy {
  readonly maxSlotsPerUser: number;
  readonly cooldownMs: number;
  readonly maxD1WritesPerRequest: number;
  readonly d1WritesPerReservation: number;
  readonly d1BaseWriteOverhead: number;
  readonly maxBatchSize: number;
  readonly allowAdjacentWindows: boolean;
}

export interface BatchReservationInput {
  readonly eventId: string;
  readonly userId: string;
  readonly nowMs: number;
  readonly mode: ReservationBatchMode;
  readonly requestedSlotIds: readonly string[];
  readonly slots: readonly EventSlotDefinition[];
  readonly existingReservations?: readonly ExistingUserReservation[];
  readonly lastUserReservationAtMs?: number | null;
  readonly policy?: ReservationQuotaPolicy;
}

export interface AcceptedSlotItem {
  readonly index: number;
  readonly slotId: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly estimatedD1Writes: number;
}

export interface RejectedSlotItem {
  readonly index: number;
  readonly slotId: string;
  readonly reason: RejectionReason;
  readonly message: string;
  readonly conflictsWithSlotId?: string;
}

export interface ReservationAdmissionPlan {
  readonly eventId: string;
  readonly userId: string;
  readonly mode: ReservationBatchMode;
  readonly status: AdmissionStatus;
  readonly accepted: readonly AcceptedSlotItem[];
  readonly rejected: readonly RejectedSlotItem[];
  readonly remainingUserQuota: number;
  readonly estimatedD1Writes: number;
  readonly remainingD1WriteBudget: number;
  readonly cooldownRemainingMs: number;
  readonly fingerprint: string;
  readonly policy: ResolvedReservationQuotaPolicy;
}

export interface SlotViewerPanelInput {
  readonly eventId: string;
  readonly userId: string;
  readonly nowMs: number;
  readonly slots: readonly EventSlotDefinition[];
  readonly existingReservations?: readonly ExistingUserReservation[];
  readonly lastUserReservationAtMs?: number | null;
  readonly policy?: ReservationQuotaPolicy;
}

export interface SlotViewerItem {
  readonly slotId: string;
  readonly label: string | null;
  readonly startMs: number;
  readonly endMs: number;
  readonly capacity: number;
  readonly reservedCount: number;
  readonly remainingCapacity: number;
  readonly status: SlotViewerStatus;
  readonly canReserve: boolean;
  readonly disabledReason: RejectionReason | null;
}

export interface SlotViewerPanelSummary {
  readonly eventId: string;
  readonly userId: string;
  readonly totalSlots: number;
  readonly openSlots: number;
  readonly reservableSlots: number;
  readonly fullSlots: number;
  readonly closedOrExpiredSlots: number;
  readonly remainingUserQuota: number;
  readonly cooldownRemainingMs: number;
  readonly maxReservationsAllowedNow: number;
  readonly items: readonly SlotViewerItem[];
}

export type GuardErrorCode =
  | 'INVALID_EVENT_ID'
  | 'INVALID_USER_ID'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_MODE'
  | 'INVALID_POLICY'
  | 'INVALID_REQUEST_LIST'
  | 'INVALID_SLOT_LIST'
  | 'BATCH_SIZE_EXCEEDED';

export class SlotReservationGuardError extends Error {
  readonly code: GuardErrorCode;

  constructor(code: GuardErrorCode, message: string) {
    super(message);
    this.name = 'SlotReservationGuardError';
    this.code = code;
  }
}

function assertNonEmptyString(
  value: unknown,
  code: GuardErrorCode,
  fieldName: string,
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SlotReservationGuardError(
      code,
      `${fieldName} must be a non-empty string`,
    );
  }
  return value.trim();
}

function assertFiniteNonNegativeInteger(
  value: number,
  fieldName: string,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < 0
  ) {
    throw new SlotReservationGuardError(
      'INVALID_POLICY',
      `${fieldName} must be a finite non-negative integer`,
    );
  }
  return value;
}

function assertFiniteTimestamp(
  value: unknown,
  fieldName: string,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new SlotReservationGuardError(
      'INVALID_TIMESTAMP',
      `${fieldName} must be a finite non-negative timestamp in milliseconds`,
    );
  }
  return value;
}

export function resolvePolicy(
  policy?: ReservationQuotaPolicy,
): ResolvedReservationQuotaPolicy {
  if (policy !== undefined && (typeof policy !== 'object' || policy === null)) {
    throw new SlotReservationGuardError(
      'INVALID_POLICY',
      'policy must be an object when provided',
    );
  }

  const maxSlotsPerUser = assertFiniteNonNegativeInteger(
    policy?.maxSlotsPerUser ?? DEFAULT_MAX_SLOTS_PER_USER,
    'policy.maxSlotsPerUser',
  );
  const cooldownMs = assertFiniteNonNegativeInteger(
    policy?.cooldownMs ?? DEFAULT_COOLDOWN_MS,
    'policy.cooldownMs',
  );
  const maxD1WritesPerRequest = assertFiniteNonNegativeInteger(
    policy?.maxD1WritesPerRequest ?? DEFAULT_MAX_D1_WRITES_PER_REQUEST,
    'policy.maxD1WritesPerRequest',
  );
  const d1WritesPerReservation = assertFiniteNonNegativeInteger(
    policy?.d1WritesPerReservation ?? DEFAULT_D1_WRITES_PER_RESERVATION,
    'policy.d1WritesPerReservation',
  );
  const d1BaseWriteOverhead = assertFiniteNonNegativeInteger(
    policy?.d1BaseWriteOverhead ?? DEFAULT_D1_BASE_WRITE_OVERHEAD,
    'policy.d1BaseWriteOverhead',
  );
  const maxBatchSize = assertFiniteNonNegativeInteger(
    policy?.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE,
    'policy.maxBatchSize',
  );

  if (maxBatchSize === 0) {
    throw new SlotReservationGuardError(
      'INVALID_POLICY',
      'policy.maxBatchSize must be at least 1',
    );
  }

  const allowAdjacentWindows =
    policy?.allowAdjacentWindows === undefined
      ? true
      : Boolean(policy.allowAdjacentWindows);

  return {
    maxSlotsPerUser,
    cooldownMs,
    maxD1WritesPerRequest,
    d1WritesPerReservation,
    d1BaseWriteOverhead,
    maxBatchSize,
    allowAdjacentWindows,
  };
}

export function doTimeWindowsOverlap(
  startA: number,
  endA: number,
  startB: number,
  endB: number,
  allowAdjacent = true,
): boolean {
  if (
    !Number.isFinite(startA) ||
    !Number.isFinite(endA) ||
    !Number.isFinite(startB) ||
    !Number.isFinite(endB)
  ) {
    return false;
  }
  if (endA <= startA || endB <= startB) {
    return false;
  }
  if (allowAdjacent) {
    return startA < endB && startB < endA;
  }
  return startA <= endB && startB <= endA;
}

export function computeCooldownRemainingMs(
  nowMs: number,
  lastUserReservationAtMs: number | null | undefined,
  cooldownMs: number,
): number {
  if (cooldownMs <= 0) {
    return 0;
  }
  if (
    lastUserReservationAtMs === null ||
    lastUserReservationAtMs === undefined ||
    !Number.isFinite(lastUserReservationAtMs)
  ) {
    return 0;
  }
  if (lastUserReservationAtMs > nowMs) {
    return cooldownMs;
  }
  const elapsed = nowMs - lastUserReservationAtMs;
  return elapsed >= cooldownMs ? 0 : cooldownMs - elapsed;
}

/**
 * Pure JS deterministic 128-bit hex fingerprint using two independent
 * 64-bit FNV-1a passes over canonicalized UTF-8 bytes (no `node:crypto`).
 */
function fnv1a64Hex(input: string, offsetBasis: bigint): string {
  const FNV_PRIME = 0x100000001b3n;
  const MASK_64 = 0xffffffffffffffffn;
  let hash = offsetBasis;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    hash ^= BigInt(code & 0xff);
    hash = (hash * FNV_PRIME) & MASK_64;
    hash ^= BigInt((code >> 8) & 0xff);
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return hash.toString(16).padStart(16, '0');
}

export function computeIdempotencyFingerprint(
  eventId: string,
  userId: string,
  mode: ReservationBatchMode,
  requestedSlotIds: readonly string[],
  policy: ResolvedReservationQuotaPolicy,
): string {
  const normalizedIds = Array.from(
    new Set(
      requestedSlotIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ).sort();

  const canonical = JSON.stringify({
    e: eventId.trim(),
    u: userId.trim(),
    m: mode,
    s: normalizedIds,
    p: [
      policy.maxSlotsPerUser,
      policy.cooldownMs,
      policy.maxD1WritesPerRequest,
      policy.d1WritesPerReservation,
      policy.d1BaseWriteOverhead,
      policy.allowAdjacentWindows ? 1 : 0,
    ],
  });

  const hi = fnv1a64Hex(canonical, 0xcbf29ce484222325n);
  const lo = fnv1a64Hex(`salt:${canonical}`, 0x84222325cbf29ce4n);
  return `${hi}${lo}`;
}

function getSlotWindowError(
  slot: EventSlotDefinition,
  nowMs: number,
): { reason: RejectionReason; message: string } | null {
  if (
    typeof slot.startMs !== 'number' ||
    typeof slot.endMs !== 'number' ||
    !Number.isFinite(slot.startMs) ||
    !Number.isFinite(slot.endMs) ||
    slot.endMs <= slot.startMs
  ) {
    return {
      reason: REJECTION_REASONS.INVALID_SLOT_WINDOW,
      message: `Slot ${slot.id} has an invalid time window`,
    };
  }
  if (
    typeof slot.capacity !== 'number' ||
    !Number.isFinite(slot.capacity) ||
    slot.capacity < 0 ||
    typeof slot.reservedCount !== 'number' ||
    !Number.isFinite(slot.reservedCount) ||
    slot.reservedCount < 0
  ) {
    return {
      reason: REJECTION_REASONS.INVALID_SLOT_WINDOW,
      message: `Slot ${slot.id} has invalid capacity counts`,
    };
  }
  if (slot.isClosed === true) {
    return {
      reason: REJECTION_REASONS.SLOT_CLOSED,
      message: `Slot ${slot.id} is closed for reservations`,
    };
  }
  if (slot.opensAtMs !== undefined && Number.isFinite(slot.opensAtMs) && nowMs < slot.opensAtMs) {
    return {
      reason: REJECTION_REASONS.SLOT_NOT_OPEN_YET,
      message: `Slot ${slot.id} reservation window has not opened yet`,
    };
  }
  if (slot.closesAtMs !== undefined && Number.isFinite(slot.closesAtMs) && nowMs >= slot.closesAtMs) {
    return {
      reason: REJECTION_REASONS.SLOT_CLOSED,
      message: `Slot ${slot.id} reservation window has closed`,
    };
  }
  if (nowMs >= slot.endMs) {
    return {
      reason: REJECTION_REASONS.SLOT_EXPIRED,
      message: `Slot ${slot.id} has already ended`,
    };
  }
  return null;
}

function indexSlots(
  slots: readonly EventSlotDefinition[],
): Map<string, EventSlotDefinition> {
  const map = new Map<string, EventSlotDefinition>();
  for (const slot of slots) {
    if (slot && typeof slot.id === 'string' && slot.id.trim().length > 0) {
      map.set(slot.id.trim(), slot);
    }
  }
  return map;
}

export function evaluateReservationBatch(
  input: BatchReservationInput,
): ReservationAdmissionPlan {
  if (!input || typeof input !== 'object') {
    throw new SlotReservationGuardError(
      'INVALID_REQUEST_LIST',
      'input must be an object',
    );
  }

  const eventId = assertNonEmptyString(
    input.eventId,
    'INVALID_EVENT_ID',
    'eventId',
  );
  const userId = assertNonEmptyString(
    input.userId,
    'INVALID_USER_ID',
    'userId',
  );
  const nowMs = assertFiniteTimestamp(input.nowMs, 'nowMs');

  if (input.mode !== 'atomic' && input.mode !== 'partial') {
    throw new SlotReservationGuardError(
      'INVALID_MODE',
      'mode must be either "atomic" or "partial"',
    );
  }

  if (!Array.isArray(input.requestedSlotIds)) {
    throw new SlotReservationGuardError(
      'INVALID_REQUEST_LIST',
      'requestedSlotIds must be an array',
    );
  }

  if (!Array.isArray(input.slots)) {
    throw new SlotReservationGuardError(
      'INVALID_SLOT_LIST',
      'slots must be an array',
    );
  }

  const policy = resolvePolicy(input.policy);

  if (input.requestedSlotIds.length > policy.maxBatchSize) {
    throw new SlotReservationGuardError(
      'BATCH_SIZE_EXCEEDED',
      `Batch size ${input.requestedSlotIds.length} exceeds maxBatchSize ${policy.maxBatchSize}`,
    );
  }

  const existingReservations = input.existingReservations ?? [];
  const existingSlotIds = new Set<string>();
  for (const res of existingReservations) {
    if (res && typeof res.slotId === 'string' && res.slotId.trim().length > 0) {
      existingSlotIds.add(res.slotId.trim());
    }
  }

  const initialRemainingUserQuota = Math.max(
    0,
    policy.maxSlotsPerUser - existingReservations.length,
  );
  const cooldownRemainingMs = computeCooldownRemainingMs(
    nowMs,
    input.lastUserReservationAtMs,
    policy.cooldownMs,
  );
  const fingerprint = computeIdempotencyFingerprint(
    eventId,
    userId,
    input.mode,
    input.requestedSlotIds,
    policy,
  );

  if (input.requestedSlotIds.length === 0) {
    return {
      eventId,
      userId,
      mode: input.mode,
      status: 'EMPTY',
      accepted: [],
      rejected: [],
      remainingUserQuota: initialRemainingUserQuota,
      estimatedD1Writes: 0,
      remainingD1WriteBudget: policy.maxD1WritesPerRequest,
      cooldownRemainingMs,
      fingerprint,
      policy,
    };
  }

  const slotMap = indexSlots(input.slots);
  const seenSlotIds = new Set<string>();
  const accepted: AcceptedSlotItem[] = [];
  const rejected: RejectedSlotItem[] = [];

  let remainingUserQuota = initialRemainingUserQuota;
  let estimatedD1Writes = 0;

  for (let index = 0; index < input.requestedSlotIds.length; index += 1) {
    const rawId = input.requestedSlotIds[index];
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      rejected.push({
        index,
        slotId: typeof rawId === 'string' ? rawId : '',
        reason: REJECTION_REASONS.INVALID_SLOT_ID,
        message: `Slot ID at index ${index} must be a non-empty string`,
      });
      continue;
    }

    const slotId = rawId.trim();

    if (seenSlotIds.has(slotId)) {
      rejected.push({
        index,
        slotId,
        reason: REJECTION_REASONS.DUPLICATE_SLOT_ID,
        message: `Slot ${slotId} appears more than once in this batch`,
      });
      continue;
    }
    seenSlotIds.add(slotId);

    const slot = slotMap.get(slotId);
    if (!slot) {
      rejected.push({
        index,
        slotId,
        reason: REJECTION_REASONS.SLOT_NOT_FOUND,
        message: `Slot ${slotId} does not exist for event ${eventId}`,
      });
      continue;
    }

    const windowError = getSlotWindowError(slot, nowMs);
    if (windowError) {
      rejected.push({
        index,
        slotId,
        reason: windowError.reason,
        message: windowError.message,
      });
      continue;
    }

    if (existingSlotIds.has(slotId)) {
      rejected.push({
        index,
        slotId,
        reason: REJECTION_REASONS.ALREADY_RESERVED,
        message: `User ${userId} already reserved slot ${slotId}`,
      });
      continue;
    }

    const remainingCapacity = slot.capacity - slot.reservedCount;
    if (remainingCapacity <= 0) {
      rejected.push({
        index,
        slotId,
        reason: REJECTION_REASONS.SLOT_FULL,
        message: `Slot ${slotId} has no remaining capacity`,
      });
      continue;
    }

    let overlapExisting: ExistingUserReservation | undefined;
    for (const existing of existingReservations) {
      if (
        doTimeWindowsOverlap(
          slot.startMs,
          slot.endMs,
          existing.startMs,
          existing.endMs,
          policy.allowAdjacentWindows,
        )
      ) {
        overlapExisting = existing;
        break;
      }
    }
    if (overlapExisting) {
      rejected.push({
        index,
        slotId,
        reason: REJECTION_REASONS.TIME_WINDOW_OVERLAP_EXISTING,
        message: `Slot ${slotId} overlaps existing reservation ${overlapExisting.slotId}`,
        conflictsWithSlotId: overlapExisting.slotId,
      });
      continue;
    }

    let overlapBatch: AcceptedSlotItem | undefined;
    for (const prev of accepted) {
      if (
        doTimeWindowsOverlap(
          slot.startMs,
          slot.endMs,
          prev.startMs,
          prev.endMs,
          policy.allowAdjacentWindows,
        )
      ) {
        overlapBatch = prev;
        break;
      }
    }
    if (overlapBatch) {
      rejected.push({
        index,
        slotId,
        reason: REJECTION_REASONS.TIME_WINDOW_OVERLAP_BATCH,
        message: `Slot ${slotId} overlaps another slot in this batch (${overlapBatch.slotId})`,
        conflictsWithSlotId: overlapBatch.slotId,
      });
      continue;
    }

    if (cooldownRemainingMs > 0) {
      rejected.push({
        index,
        slotId,
        reason: REJECTION_REASONS.COOLDOWN_ACTIVE,
        message: `Reservation cooldown active (${cooldownRemainingMs}ms remaining)`,
      });
      continue;
    }

    if (remainingUserQuota <= 0) {
      rejected.push({
        index,
        slotId,
        reason: REJECTION_REASONS.USER_QUOTA_EXCEEDED,
        message: `User ${userId} has reached the quota of ${policy.maxSlotsPerUser} slots`,
      });
      continue;
    }

    const itemWriteCost =
      accepted.length === 0
        ? policy.d1BaseWriteOverhead + policy.d1WritesPerReservation
        : policy.d1WritesPerReservation;
    const projectedWrites = estimatedD1Writes + itemWriteCost;

    if (projectedWrites > policy.maxD1WritesPerRequest) {
      rejected.push({
        index,
        slotId,
        reason: REJECTION_REASONS.D1_WRITE_BUDGET_EXCEEDED,
        message: `Accepting slot ${slotId} requires ${projectedWrites} D1 writes, exceeding cap ${policy.maxD1WritesPerRequest}`,
      });
      continue;
    }

    estimatedD1Writes = projectedWrites;
    remainingUserQuota -= 1;
    accepted.push({
      index,
      slotId,
      startMs: slot.startMs,
      endMs: slot.endMs,
      estimatedD1Writes: itemWriteCost,
    });
  }

  if (input.mode === 'atomic' && rejected.length > 0 && accepted.length > 0) {
    const rolledBack: RejectedSlotItem[] = accepted.map((item) => ({
      index: item.index,
      slotId: item.slotId,
      reason: REJECTION_REASONS.ATOMIC_ROLLBACK,
      message: `Rolled back slot ${item.slotId} because atomic batch had rejected items`,
    }));

    const combinedRejected = [...rejected, ...rolledBack].sort(
      (a, b) => a.index - b.index,
    );

    return {
      eventId,
      userId,
      mode: input.mode,
      status: 'REJECTED',
      accepted: [],
      rejected: combinedRejected,
      remainingUserQuota: initialRemainingUserQuota,
      estimatedD1Writes: 0,
      remainingD1WriteBudget: policy.maxD1WritesPerRequest,
      cooldownRemainingMs,
      fingerprint,
      policy,
    };
  }

  let status: AdmissionStatus;
  if (accepted.length === 0) {
    status = 'REJECTED';
  } else if (rejected.length === 0) {
    status = 'ACCEPTED';
  } else {
    status = 'PARTIAL';
  }

  return {
    eventId,
    userId,
    mode: input.mode,
    status,
    accepted,
    rejected,
    remainingUserQuota,
    estimatedD1Writes,
    remainingD1WriteBudget: Math.max(
      0,
      policy.maxD1WritesPerRequest - estimatedD1Writes,
    ),
    cooldownRemainingMs,
    fingerprint,
    policy,
  };
}

export function summarizeSlotViewerPanel(
  input: SlotViewerPanelInput,
): SlotViewerPanelSummary {
  if (!input || typeof input !== 'object') {
    throw new SlotReservationGuardError(
      'INVALID_SLOT_LIST',
      'input must be an object',
    );
  }

  const eventId = assertNonEmptyString(
    input.eventId,
    'INVALID_EVENT_ID',
    'eventId',
  );
  const userId = assertNonEmptyString(
    input.userId,
    'INVALID_USER_ID',
    'userId',
  );
  const nowMs = assertFiniteTimestamp(input.nowMs, 'nowMs');

  if (!Array.isArray(input.slots)) {
    throw new SlotReservationGuardError(
      'INVALID_SLOT_LIST',
      'slots must be an array',
    );
  }

  const policy = resolvePolicy(input.policy);
  const existingReservations = input.existingReservations ?? [];
  const existingSlotIds = new Set(
    existingReservations
      .filter((r) => r && typeof r.slotId === 'string')
      .map((r) => r.slotId.trim()),
  );

  const remainingUserQuota = Math.max(
    0,
    policy.maxSlotsPerUser - existingReservations.length,
  );
  const cooldownRemainingMs = computeCooldownRemainingMs(
    nowMs,
    input.lastUserReservationAtMs,
    policy.cooldownMs,
  );

  const maxByD1 =
    policy.d1WritesPerReservation === 0
      ? policy.maxBatchSize
      : policy.maxD1WritesPerRequest <
          policy.d1BaseWriteOverhead + policy.d1WritesPerReservation
        ? 0
        : Math.floor(
            (policy.maxD1WritesPerRequest - policy.d1BaseWriteOverhead) /
              policy.d1WritesPerReservation,
          );

  const maxReservationsAllowedNow =
    cooldownRemainingMs > 0
      ? 0
      : Math.min(remainingUserQuota, maxByD1, policy.maxBatchSize);

  let openSlots = 0;
  let reservableSlots = 0;
  let fullSlots = 0;
  let closedOrExpiredSlots = 0;
  const items: SlotViewerItem[] = [];

  for (const slot of input.slots) {
    const remainingCapacity =
      Number.isFinite(slot.capacity) && Number.isFinite(slot.reservedCount)
        ? Math.max(0, slot.capacity - slot.reservedCount)
        : 0;
    const windowError = getSlotWindowError(slot, nowMs);

    let status: SlotViewerStatus;
    let canReserve = false;
    let disabledReason: RejectionReason | null = null;

    if (windowError) {
      disabledReason = windowError.reason;
      if (windowError.reason === REJECTION_REASONS.INVALID_SLOT_WINDOW) {
        status = 'INVALID_WINDOW';
      } else if (windowError.reason === REJECTION_REASONS.SLOT_NOT_OPEN_YET) {
        status = 'NOT_OPEN_YET';
        closedOrExpiredSlots += 1;
      } else if (windowError.reason === REJECTION_REASONS.SLOT_EXPIRED) {
        status = 'EXPIRED';
        closedOrExpiredSlots += 1;
      } else {
        status = 'CLOSED';
        closedOrExpiredSlots += 1;
      }
    } else if (existingSlotIds.has(slot.id.trim())) {
      status = 'ALREADY_RESERVED';
      disabledReason = REJECTION_REASONS.ALREADY_RESERVED;
      openSlots += 1;
    } else if (remainingCapacity <= 0) {
      status = 'FULL';
      disabledReason = REJECTION_REASONS.SLOT_FULL;
      fullSlots += 1;
    } else {
      openSlots += 1;
      const overlaps = existingReservations.some((existing) =>
        doTimeWindowsOverlap(
          slot.startMs,
          slot.endMs,
          existing.startMs,
          existing.endMs,
          policy.allowAdjacentWindows,
        ),
      );
      if (overlaps) {
        status = 'OVERLAPPING';
        disabledReason = REJECTION_REASONS.TIME_WINDOW_OVERLAP_EXISTING;
      } else if (cooldownRemainingMs > 0) {
        status = 'COOLDOWN_LOCKED';
        disabledReason = REJECTION_REASONS.COOLDOWN_ACTIVE;
      } else if (remainingUserQuota <= 0) {
        status = 'QUOTA_REACHED';
        disabledReason = REJECTION_REASONS.USER_QUOTA_EXCEEDED;
      } else if (maxByD1 <= 0) {
        status = 'CLOSED';
        disabledReason = REJECTION_REASONS.D1_WRITE_BUDGET_EXCEEDED;
      } else {
        status = 'OPEN';
        canReserve = true;
        reservableSlots += 1;
      }
    }

    items.push({
      slotId: slot.id,
      label: slot.label ?? null,
      startMs: slot.startMs,
      endMs: slot.endMs,
      capacity: slot.capacity,
      reservedCount: slot.reservedCount,
      remainingCapacity,
      status,
      canReserve,
      disabledReason,
    });
  }

  return {
    eventId,
    userId,
    totalSlots: input.slots.length,
    openSlots,
    reservableSlots,
    fullSlots,
    closedOrExpiredSlots,
    remainingUserQuota,
    cooldownRemainingMs,
    maxReservationsAllowedNow,
    items,
  };
}
