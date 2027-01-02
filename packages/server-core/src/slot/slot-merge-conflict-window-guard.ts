/**
 * Slot merge-conflict and reservation-group window guard (SA-065..068).
 *
 * Pure, zero-dependency, strict TypeScript module designed for
 * Cloudflare Workers free-tier (ZERO_1102 safe, no `node:*` imports).
 *
 * Validates merging two or more adjacent/selected slots belonging to the
 * same event and reservation group, checks ownership conflicts, submitted
 * video attachment conflicts, contiguity/gap rules, max merged duration/span
 * cap, and combined capacity invariants, and emits a deterministic merged
 * slot descriptor, retired source slot IDs, reservation re-binding plan, and
 * D1 atomic batch statement count estimate.
 */

export const SA_SLOT_API_IDS = ['SA-065', 'SA-066', 'SA-067', 'SA-068'] as const;

export const DEFAULT_MIN_MERGE_SLOT_COUNT = 2;
export const DEFAULT_MAX_MERGE_SLOT_COUNT = 12;
export const DEFAULT_MAX_MERGED_DURATION_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_MAX_GAP_MS = 0;
export const DEFAULT_MAX_COMBINED_CAPACITY = 1000;
export const DEFAULT_MAX_D1_BATCH_STATEMENTS = 100;

export type SlotStatus =
  | 'open'
  | 'reserved'
  | 'locked'
  | 'cancelled'
  | 'merged'
  | 'completed';

export type ReservationStatus =
  | 'active'
  | 'pending'
  | 'released'
  | 'expired'
  | 'cancelled';

export type CapacityAggregationMode = 'sum' | 'max' | 'min';

export type SlotMergeErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_POLICY'
  | 'INSUFFICIENT_SLOTS'
  | 'TOO_MANY_SLOTS'
  | 'DUPLICATE_SLOT_ID'
  | 'CROSS_EVENT_MERGE'
  | 'CROSS_GROUP_MERGE'
  | 'MISSING_RESERVATION_GROUP'
  | 'INVALID_SLOT_STATUS'
  | 'INVALID_TIME_RANGE'
  | 'OVERLAPPING_SLOTS'
  | 'NON_CONTIGUOUS_SLOTS'
  | 'SPAN_CAP_EXCEEDED'
  | 'CAPACITY_INVARIANT_VIOLATION'
  | 'MULTI_OWNER_CONFLICT'
  | 'SUBMITTED_VIDEO_CONFLICT'
  | 'MULTIPLE_SUBMITTED_VIDEOS'
  | 'D1_BATCH_LIMIT_EXCEEDED';

export interface SlotReservationRecord {
  readonly reservationId: string;
  readonly slotId: string;
  readonly ownerId: string;
  readonly status: ReservationStatus;
  readonly submittedVideoId?: string | null;
  readonly headcount?: number;
  readonly createdAtMs?: number;
}

export interface MergeCandidateSlot {
  readonly slotId: string;
  readonly eventId: string;
  readonly reservationGroupId: string | null;
  readonly startAtMs: number;
  readonly endAtMs: number;
  readonly capacity: number;
  readonly status: SlotStatus;
  readonly reservations?: readonly SlotReservationRecord[];
  readonly label?: string | null;
  readonly metadataRevision?: number;
}

export interface SlotMergePolicy {
  readonly allowNonContiguous?: boolean;
  readonly maxGapMs?: number;
  readonly maxMergedDurationMs?: number;
  readonly maxMergeSlotCount?: number;
  readonly minMergeSlotCount?: number;
  readonly allowDistinctOwners?: boolean;
  readonly allowSubmittedVideoMerge?: boolean;
  readonly allowMultipleSubmittedVideos?: boolean;
  readonly capacityMode?: CapacityAggregationMode;
  readonly maxCombinedCapacity?: number;
  readonly requireReservationGroup?: boolean;
  readonly allowCancelledOrMergedSlots?: boolean;
  readonly maxD1BatchStatements?: number;
  readonly includeAuditStatement?: boolean;
  readonly includeGroupWindowUpdate?: boolean;
  readonly targetSlotIdOverride?: string;
}

export interface NormalizedSlotMergePolicy {
  readonly allowNonContiguous: boolean;
  readonly maxGapMs: number;
  readonly maxMergedDurationMs: number;
  readonly maxMergeSlotCount: number;
  readonly minMergeSlotCount: number;
  readonly allowDistinctOwners: boolean;
  readonly allowSubmittedVideoMerge: boolean;
  readonly allowMultipleSubmittedVideos: boolean;
  readonly capacityMode: CapacityAggregationMode;
  readonly maxCombinedCapacity: number;
  readonly requireReservationGroup: boolean;
  readonly allowCancelledOrMergedSlots: boolean;
  readonly maxD1BatchStatements: number;
  readonly includeAuditStatement: boolean;
  readonly includeGroupWindowUpdate: boolean;
  readonly targetSlotIdOverride: string | null;
}

export interface SlotMergeIssue {
  readonly code: SlotMergeErrorCode;
  readonly message: string;
  readonly slotIds: readonly string[];
  readonly detail?: string;
}

export type ReservationRebindingAction =
  | 'rebind'
  | 'preserve_video_link'
  | 'dedupe_noop';

export interface ReservationRebindingEntry {
  readonly reservationId: string;
  readonly sourceSlotId: string;
  readonly targetSlotId: string;
  readonly ownerId: string;
  readonly status: ReservationStatus;
  readonly submittedVideoId: string | null;
  readonly headcount: number;
  readonly action: ReservationRebindingAction;
}

export interface MergedSlotDescriptor {
  readonly targetSlotId: string;
  readonly eventId: string;
  readonly reservationGroupId: string | null;
  readonly startAtMs: number;
  readonly endAtMs: number;
  readonly durationMs: number;
  readonly spanMs: number;
  readonly totalGapMs: number;
  readonly capacity: number;
  readonly capacityMode: CapacityAggregationMode;
  readonly activeHeadcount: number;
  readonly status: SlotStatus;
  readonly sourceSlotIds: readonly string[];
  readonly retiredSlotIds: readonly string[];
  readonly primaryOwnerId: string | null;
  readonly distinctOwnerIds: readonly string[];
  readonly submittedVideoIds: readonly string[];
  readonly mergeFingerprint: string;
  readonly metadataRevision: number;
}

export interface D1BatchStatementEstimate {
  readonly insertOrUpsertMergedSlot: number;
  readonly retireSourceSlots: number;
  readonly rebindReservations: number;
  readonly relinkSubmittedVideos: number;
  readonly updateReservationGroupWindow: number;
  readonly appendAuditEvent: number;
  readonly totalStatements: number;
  readonly withinLimit: boolean;
  readonly maxAllowed: number;
}

export interface SlotMergeConflictResult {
  readonly ok: boolean;
  readonly issues: readonly SlotMergeIssue[];
  readonly mergedSlot: MergedSlotDescriptor | null;
  readonly retiredSourceSlotIds: readonly string[];
  readonly rebindingPlan: readonly ReservationRebindingEntry[];
  readonly d1BatchEstimate: D1BatchStatementEstimate | null;
  readonly normalizedPolicy: NormalizedSlotMergePolicy;
}

export interface SlotMergeConflictSuccess extends SlotMergeConflictResult {
  readonly ok: true;
  readonly issues: readonly [];
  readonly mergedSlot: MergedSlotDescriptor;
  readonly d1BatchEstimate: D1BatchStatementEstimate;
}

export class SlotMergeGuardError extends Error {
  readonly issues: readonly SlotMergeIssue[];
  readonly codes: readonly SlotMergeErrorCode[];

  constructor(issues: readonly SlotMergeIssue[]) {
    const summary = issues.map((issue) => `${issue.code}: ${issue.message}`).join('; ');
    super(`Slot merge guard rejected request (${summary})`);
    this.name = 'SlotMergeGuardError';
    this.issues = issues;
    this.codes = Array.from(new Set(issues.map((issue) => issue.code)));
  }
}

const VALID_SLOT_STATUSES: ReadonlySet<string> = new Set<SlotStatus>([
  'open',
  'reserved',
  'locked',
  'cancelled',
  'merged',
  'completed',
]);

const VALID_RESERVATION_STATUSES: ReadonlySet<string> = new Set<ReservationStatus>([
  'active',
  'pending',
  'released',
  'expired',
  'cancelled',
]);

const VALID_CAPACITY_MODES: ReadonlySet<string> = new Set<CapacityAggregationMode>([
  'sum',
  'max',
  'min',
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
}

/**
 * Returns true if the reservation holds an active claim that participates
 * in ownership, video-submission, headcount, and re-binding conflict checks.
 */
export function isReservationActiveForConflict(
  reservation: SlotReservationRecord,
): boolean {
  return reservation.status === 'active' || reservation.status === 'pending';
}

/**
 * Normalizes a partial policy object into explicit deterministic defaults.
 */
export function normalizeMergePolicy(
  policy?: SlotMergePolicy,
): NormalizedSlotMergePolicy {
  const overrideRaw = policy?.targetSlotIdOverride;
  const targetSlotIdOverride =
    typeof overrideRaw === 'string' && overrideRaw.trim().length > 0
      ? overrideRaw.trim()
      : null;

  return {
    allowNonContiguous: policy?.allowNonContiguous ?? false,
    maxGapMs: policy?.maxGapMs ?? DEFAULT_MAX_GAP_MS,
    maxMergedDurationMs: policy?.maxMergedDurationMs ?? DEFAULT_MAX_MERGED_DURATION_MS,
    maxMergeSlotCount: policy?.maxMergeSlotCount ?? DEFAULT_MAX_MERGE_SLOT_COUNT,
    minMergeSlotCount: policy?.minMergeSlotCount ?? DEFAULT_MIN_MERGE_SLOT_COUNT,
    allowDistinctOwners: policy?.allowDistinctOwners ?? false,
    allowSubmittedVideoMerge: policy?.allowSubmittedVideoMerge ?? false,
    allowMultipleSubmittedVideos: policy?.allowMultipleSubmittedVideos ?? false,
    capacityMode: policy?.capacityMode ?? 'sum',
    maxCombinedCapacity: policy?.maxCombinedCapacity ?? DEFAULT_MAX_COMBINED_CAPACITY,
    requireReservationGroup: policy?.requireReservationGroup ?? true,
    allowCancelledOrMergedSlots: policy?.allowCancelledOrMergedSlots ?? false,
    maxD1BatchStatements: policy?.maxD1BatchStatements ?? DEFAULT_MAX_D1_BATCH_STATEMENTS,
    includeAuditStatement: policy?.includeAuditStatement ?? true,
    includeGroupWindowUpdate: policy?.includeGroupWindowUpdate ?? true,
    targetSlotIdOverride,
  };
}

/**
 * Validates normalized policy values before inspecting candidate slots.
 */
export function validateMergePolicy(
  policy: NormalizedSlotMergePolicy,
): SlotMergeIssue[] {
  const issues: SlotMergeIssue[] = [];

  if (!isFiniteInteger(policy.minMergeSlotCount) || policy.minMergeSlotCount < 2) {
    issues.push({
      code: 'INVALID_POLICY',
      message: 'minMergeSlotCount must be an integer >= 2.',
      slotIds: [],
    });
  }

  if (
    !isFiniteInteger(policy.maxMergeSlotCount) ||
    policy.maxMergeSlotCount < policy.minMergeSlotCount
  ) {
    issues.push({
      code: 'INVALID_POLICY',
      message: 'maxMergeSlotCount must be an integer >= minMergeSlotCount.',
      slotIds: [],
    });
  }

  if (!isFiniteInteger(policy.maxGapMs) || policy.maxGapMs < 0) {
    issues.push({
      code: 'INVALID_POLICY',
      message: 'maxGapMs must be a non-negative integer.',
      slotIds: [],
    });
  }

  if (!isFiniteInteger(policy.maxMergedDurationMs) || policy.maxMergedDurationMs <= 0) {
    issues.push({
      code: 'INVALID_POLICY',
      message: 'maxMergedDurationMs must be a positive integer.',
      slotIds: [],
    });
  }

  if (!VALID_CAPACITY_MODES.has(policy.capacityMode)) {
    issues.push({
      code: 'INVALID_POLICY',
      message: `Unsupported capacityMode "${String(policy.capacityMode)}".`,
      slotIds: [],
    });
  }

  if (!isFiniteInteger(policy.maxCombinedCapacity) || policy.maxCombinedCapacity <= 0) {
    issues.push({
      code: 'INVALID_POLICY',
      message: 'maxCombinedCapacity must be a positive integer.',
      slotIds: [],
    });
  }

  if (!isFiniteInteger(policy.maxD1BatchStatements) || policy.maxD1BatchStatements < 2) {
    issues.push({
      code: 'INVALID_POLICY',
      message: 'maxD1BatchStatements must be an integer >= 2.',
      slotIds: [],
    });
  }

  return issues;
}

/**
 * Pure, ZERO_1102-safe 64-bit hex fingerprint using dual 32-bit FNV-1a passes.
 */
export function computeMergeFingerprint(canonicalInput: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;

  for (let i = 0; i < canonicalInput.length; i += 1) {
    const code = canonicalInput.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }

  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${part1}${part2}`;
}

/**
 * Computes a deterministic target slot ID for a merged slot descriptor.
 */
export function computeDeterministicSlotId(
  eventId: string,
  reservationGroupId: string | null,
  sortedSourceSlotIds: readonly string[],
  startAtMs: number,
  endAtMs: number,
): string {
  const canonical = [
    eventId,
    reservationGroupId ?? 'nogroup',
    String(startAtMs),
    String(endAtMs),
    sortedSourceSlotIds.join(','),
  ].join('|');
  const fingerprint = computeMergeFingerprint(canonical);
  return `slot_m_${fingerprint}`;
}

/**
 * Computes the D1 atomic batch statement count estimate for executing a merge.
 */
export function estimateD1BatchStatements(params: {
  readonly retiredSourceCount: number;
  readonly rebindingCount: number;
  readonly relinkedVideoCount: number;
  readonly hasReservationGroup: boolean;
  readonly includeGroupWindowUpdate: boolean;
  readonly includeAuditStatement: boolean;
  readonly maxAllowed: number;
}): D1BatchStatementEstimate {
  const insertOrUpsertMergedSlot = 1;
  const retireSourceSlots = Math.max(0, params.retiredSourceCount);
  const rebindReservations = Math.max(0, params.rebindingCount);
  const relinkSubmittedVideos = Math.max(0, params.relinkedVideoCount);
  const updateReservationGroupWindow =
    params.includeGroupWindowUpdate && params.hasReservationGroup ? 1 : 0;
  const appendAuditEvent = params.includeAuditStatement ? 1 : 0;

  const totalStatements =
    insertOrUpsertMergedSlot +
    retireSourceSlots +
    rebindReservations +
    relinkedVideoCountSafe(relinkSubmittedVideos) +
    updateReservationGroupWindow +
    appendAuditEvent;

  return {
    insertOrUpsertMergedSlot,
    retireSourceSlots,
    rebindReservations,
    relinkSubmittedVideos,
    updateReservationGroupWindow,
    appendAuditEvent,
    totalStatements,
    withinLimit: totalStatements <= params.maxAllowed,
    maxAllowed: params.maxAllowed,
  };
}

function relinkedVideoCountSafe(value: number): number {
  return Math.max(0, value);
}

function aggregateCapacity(
  slots: readonly MergeCandidateSlot[],
  mode: CapacityAggregationMode,
): number {
  if (slots.length === 0) {
    return 0;
  }
  if (mode === 'sum') {
    let total = 0;
    for (const slot of slots) {
      total += slot.capacity;
    }
    return total;
  }
  if (mode === 'max') {
    let best = slots[0].capacity;
    for (let i = 1; i < slots.length; i += 1) {
      if (slots[i].capacity > best) {
        best = slots[i].capacity;
      }
    }
    return best;
  }
  let smallest = slots[0].capacity;
  for (let i = 1; i < slots.length; i += 1) {
    if (slots[i].capacity < smallest) {
      smallest = slots[i].capacity;
    }
  }
  return smallest;
}

function sortSlotsDeterministically(
  slots: readonly MergeCandidateSlot[],
): MergeCandidateSlot[] {
  return [...slots].sort((a, b) => {
    if (a.startAtMs !== b.startAtMs) {
      return a.startAtMs - b.startAtMs;
    }
    if (a.endAtMs !== b.endAtMs) {
      return a.endAtMs - b.endAtMs;
    }
    return a.slotId < b.slotId ? -1 : a.slotId > b.slotId ? 1 : 0;
  });
}

function resolveMergedStatus(
  slots: readonly MergeCandidateSlot[],
  activeReservationsCount: number,
): SlotStatus {
  if (slots.some((slot) => slot.status === 'locked')) {
    return 'locked';
  }
  if (
    activeReservationsCount > 0 ||
    slots.some((slot) => slot.status === 'reserved')
  ) {
    return 'reserved';
  }
  return 'open';
}

function normalizeReservationHeadcount(record: SlotReservationRecord): number {
  if (record.headcount === undefined) {
    return 1;
  }
  return record.headcount;
}

function rejectResult(
  issues: readonly SlotMergeIssue[],
  normalizedPolicy: NormalizedSlotMergePolicy,
): SlotMergeConflictResult {
  return {
    ok: false,
    issues,
    mergedSlot: null,
    retiredSourceSlotIds: [],
    rebindingPlan: [],
    d1BatchEstimate: null,
    normalizedPolicy,
  };
}

/**
 * Validates and plans merging two or more slots belonging to the same event
 * and reservation group.
 */
export function evaluateSlotMergeWindow(
  slots: readonly MergeCandidateSlot[],
  policy?: SlotMergePolicy,
): SlotMergeConflictResult {
  const normalizedPolicy = normalizeMergePolicy(policy);
  const policyIssues = validateMergePolicy(normalizedPolicy);
  if (policyIssues.length > 0) {
    return rejectResult(policyIssues, normalizedPolicy);
  }

  if (!Array.isArray(slots)) {
    return rejectResult(
      [
        {
          code: 'INVALID_INPUT',
          message: 'slots must be an array.',
          slotIds: [],
        },
      ],
      normalizedPolicy,
    );
  }

  const issues: SlotMergeIssue[] = [];

  if (slots.length < normalizedPolicy.minMergeSlotCount) {
    issues.push({
      code: 'INSUFFICIENT_SLOTS',
      message: `At least ${normalizedPolicy.minMergeSlotCount} slots are required to merge (received ${slots.length}).`,
      slotIds: slots.map((s) => (typeof s?.slotId === 'string' ? s.slotId : '')),
    });
    return rejectResult(issues, normalizedPolicy);
  }

  if (slots.length > normalizedPolicy.maxMergeSlotCount) {
    issues.push({
      code: 'TOO_MANY_SLOTS',
      message: `Cannot merge ${slots.length} slots; maximum allowed is ${normalizedPolicy.maxMergeSlotCount}.`,
      slotIds: slots.map((s) => (typeof s?.slotId === 'string' ? s.slotId : '')),
    });
    return rejectResult(issues, normalizedPolicy);
  }

  const seenSlotIds = new Set<string>();
  const duplicateIds: string[] = [];

  for (const slot of slots) {
    if (!slot || typeof slot !== 'object') {
      issues.push({
        code: 'INVALID_INPUT',
        message: 'Each slot entry must be a non-null object.',
        slotIds: [],
      });
      continue;
    }

    if (!isNonEmptyString(slot.slotId)) {
      issues.push({
        code: 'INVALID_INPUT',
        message: 'Each slot must have a non-empty slotId.',
        slotIds: [],
      });
    } else if (seenSlotIds.has(slot.slotId)) {
      duplicateIds.push(slot.slotId);
    } else {
      seenSlotIds.add(slot.slotId);
    }

    if (!isNonEmptyString(slot.eventId)) {
      issues.push({
        code: 'INVALID_INPUT',
        message: `Slot "${String(slot.slotId)}" must have a non-empty eventId.`,
        slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
      });
    }

    if (
      slot.reservationGroupId !== null &&
      !isNonEmptyString(slot.reservationGroupId)
    ) {
      issues.push({
        code: 'INVALID_INPUT',
        message: `Slot "${String(slot.slotId)}" reservationGroupId must be null or a non-empty string.`,
        slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
      });
    }

    if (!VALID_SLOT_STATUSES.has(slot.status)) {
      issues.push({
        code: 'INVALID_SLOT_STATUS',
        message: `Slot "${String(slot.slotId)}" has invalid status "${String(slot.status)}".`,
        slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
      });
    } else if (
      !normalizedPolicy.allowCancelledOrMergedSlots &&
      (slot.status === 'cancelled' ||
        slot.status === 'merged' ||
        slot.status === 'completed')
    ) {
      issues.push({
        code: 'INVALID_SLOT_STATUS',
        message: `Slot "${slot.slotId}" with status "${slot.status}" cannot be merged.`,
        slotIds: [slot.slotId],
      });
    }

    if (
      !isFiniteInteger(slot.startAtMs) ||
      !isFiniteInteger(slot.endAtMs) ||
      slot.endAtMs <= slot.startAtMs
    ) {
      issues.push({
        code: 'INVALID_TIME_RANGE',
        message: `Slot "${String(slot.slotId)}" must have finite integer startAtMs < endAtMs.`,
        slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
      });
    }

    if (!isFiniteInteger(slot.capacity) || slot.capacity <= 0) {
      issues.push({
        code: 'CAPACITY_INVARIANT_VIOLATION',
        message: `Slot "${String(slot.slotId)}" capacity must be a positive integer.`,
        slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
      });
    }

    if (slot.metadataRevision !== undefined) {
      if (!isFiniteInteger(slot.metadataRevision) || slot.metadataRevision < 0) {
        issues.push({
          code: 'INVALID_INPUT',
          message: `Slot "${String(slot.slotId)}" metadataRevision must be a non-negative integer.`,
          slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
        });
      }
    }

    if (slot.reservations !== undefined) {
      if (!Array.isArray(slot.reservations)) {
        issues.push({
          code: 'INVALID_INPUT',
          message: `Slot "${String(slot.slotId)}" reservations must be an array.`,
          slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
        });
      } else {
        for (const res of slot.reservations) {
          if (!res || typeof res !== 'object') {
            issues.push({
              code: 'INVALID_INPUT',
              message: `Slot "${String(slot.slotId)}" contains an invalid reservation entry.`,
              slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
            });
            continue;
          }
          if (!isNonEmptyString(res.reservationId)) {
            issues.push({
              code: 'INVALID_INPUT',
              message: `Reservation on slot "${String(slot.slotId)}" must have a non-empty reservationId.`,
              slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
            });
          }
          if (!isNonEmptyString(res.ownerId)) {
            issues.push({
              code: 'INVALID_INPUT',
              message: `Reservation "${String(res.reservationId)}" must have a non-empty ownerId.`,
              slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
            });
          }
          if (res.slotId !== slot.slotId) {
            issues.push({
              code: 'INVALID_INPUT',
              message: `Reservation "${String(res.reservationId)}" slotId "${String(res.slotId)}" does not match parent slot "${String(slot.slotId)}".`,
              slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
            });
          }
          if (!VALID_RESERVATION_STATUSES.has(res.status)) {
            issues.push({
              code: 'INVALID_INPUT',
              message: `Reservation "${String(res.reservationId)}" has invalid status "${String(res.status)}".`,
              slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
            });
          }
          if (res.headcount !== undefined) {
            if (!isFiniteInteger(res.headcount) || res.headcount <= 0) {
              issues.push({
                code: 'CAPACITY_INVARIANT_VIOLATION',
                message: `Reservation "${String(res.reservationId)}" headcount must be a positive integer.`,
                slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
              });
            }
          }
          if (
            res.submittedVideoId !== undefined &&
            res.submittedVideoId !== null &&
            !isNonEmptyString(res.submittedVideoId)
          ) {
            issues.push({
              code: 'INVALID_INPUT',
              message: `Reservation "${String(res.reservationId)}" submittedVideoId must be null or a non-empty string.`,
              slotIds: isNonEmptyString(slot.slotId) ? [slot.slotId] : [],
            });
          }
        }
      }
    }
  }

  if (duplicateIds.length > 0) {
    issues.push({
      code: 'DUPLICATE_SLOT_ID',
      message: `Duplicate slot IDs found: ${Array.from(new Set(duplicateIds)).sort().join(', ')}.`,
      slotIds: Array.from(new Set(duplicateIds)).sort(),
    });
  }

  // Stop early if structural input errors prevent safe downstream comparisons.
  if (issues.length > 0) {
    return rejectResult(issues, normalizedPolicy);
  }

  const sortedSlots = sortSlotsDeterministically(slots);
  const allSlotIds = sortedSlots.map((slot) => slot.slotId);

  // 1. Cross-event guard.
  const distinctEvents = Array.from(
    new Set(sortedSlots.map((slot) => slot.eventId)),
  ).sort();
  if (distinctEvents.length > 1) {
    issues.push({
      code: 'CROSS_EVENT_MERGE',
      message: `Cannot merge slots across different events: ${distinctEvents.join(', ')}.`,
      slotIds: allSlotIds,
      detail: distinctEvents.join(','),
    });
  }

  // 2. Reservation-group guard.
  const missingGroupSlots = sortedSlots
    .filter((slot) => slot.reservationGroupId === null)
    .map((slot) => slot.slotId);
  if (normalizedPolicy.requireReservationGroup && missingGroupSlots.length > 0) {
    issues.push({
      code: 'MISSING_RESERVATION_GROUP',
      message: `Slots missing required reservationGroupId: ${missingGroupSlots.join(', ')}.`,
      slotIds: missingGroupSlots,
    });
  }

  const distinctGroups = Array.from(
    new Set(
      sortedSlots
        .map((slot) => slot.reservationGroupId)
        .filter((groupId): groupId is string => groupId !== null),
    ),
  ).sort();
  const hasMixedNullAndNamedGroup =
    distinctGroups.length > 0 && missingGroupSlots.length > 0;
  if (distinctGroups.length > 1 || hasMixedNullAndNamedGroup) {
    issues.push({
      code: 'CROSS_GROUP_MERGE',
      message: 'Cannot merge slots belonging to different reservation groups.',
      slotIds: allSlotIds,
      detail: distinctGroups.join(','),
    });
  }

  // 3. Overlap and contiguity / gap guard.
  let totalGapMs = 0;
  let totalSlotDurationMs = 0;
  for (let i = 0; i < sortedSlots.length; i += 1) {
    const current = sortedSlots[i];
    totalSlotDurationMs += current.endAtMs - current.startAtMs;
    if (i === 0) {
      continue;
    }
    const prev = sortedSlots[i - 1];
    const gapMs = current.startAtMs - prev.endAtMs;
    if (gapMs < 0) {
      issues.push({
        code: 'OVERLAPPING_SLOTS',
        message: `Slots "${prev.slotId}" and "${current.slotId}" overlap by ${Math.abs(gapMs)}ms.`,
        slotIds: [prev.slotId, current.slotId],
        detail: String(gapMs),
      });
    } else if (gapMs > 0) {
      totalGapMs += gapMs;
      const allowedGap = normalizedPolicy.allowNonContiguous
        ? normalizedPolicy.maxGapMs
        : 0;
      if (gapMs > allowedGap) {
        issues.push({
          code: 'NON_CONTIGUOUS_SLOTS',
          message: `Gap of ${gapMs}ms between "${prev.slotId}" and "${current.slotId}" exceeds max allowed gap of ${allowedGap}ms.`,
          slotIds: [prev.slotId, current.slotId],
          detail: String(gapMs),
        });
      }
    }
  }

  // 4. Span / merged duration cap guard.
  const mergedStartAtMs = sortedSlots[0].startAtMs;
  const mergedEndAtMs = sortedSlots[sortedSlots.length - 1].endAtMs;
  const spanMs = mergedEndAtMs - mergedStartAtMs;
  if (spanMs > normalizedPolicy.maxMergedDurationMs) {
    issues.push({
      code: 'SPAN_CAP_EXCEEDED',
      message: `Merged span of ${spanMs}ms exceeds maxMergedDurationMs of ${normalizedPolicy.maxMergedDurationMs}ms.`,
      slotIds: allSlotIds,
      detail: `${spanMs}/${normalizedPolicy.maxMergedDurationMs}`,
    });
  }

  // 5. Collect active reservations, ownership conflicts, submitted videos, headcount.
  const activeReservations: SlotReservationRecord[] = [];
  for (const slot of sortedSlots) {
    if (!slot.reservations) {
      continue;
    }
    for (const res of slot.reservations) {
      if (isReservationActiveForConflict(res)) {
        activeReservations.push(res);
      }
    }
  }

  const distinctOwnersSet = new Set<string>();
  const ownerSlotMap = new Map<string, Set<string>>();
  const submittedVideoIdsSet = new Set<string>();
  const videoSlotIdsSet = new Set<string>();
  let activeHeadcount = 0;

  for (const res of activeReservations) {
    distinctOwnersSet.add(res.ownerId);
    const ownerSlots = ownerSlotMap.get(res.ownerId) ?? new Set<string>();
    ownerSlots.add(res.slotId);
    ownerSlotMap.set(res.ownerId, ownerSlots);
    activeHeadcount += normalizeReservationHeadcount(res);

    if (res.submittedVideoId) {
      submittedVideoIdsSet.add(res.submittedVideoId);
      videoSlotIdsSet.add(res.slotId);
    }
  }

  const distinctOwnerIds = Array.from(distinctOwnersSet).sort();
  if (distinctOwnerIds.length > 1 && !normalizedPolicy.allowDistinctOwners) {
    issues.push({
      code: 'MULTI_OWNER_CONFLICT',
      message: `Active reservations belong to multiple distinct owners: ${distinctOwnerIds.join(', ')}.`,
      slotIds: Array.from(
        new Set(activeReservations.map((res) => res.slotId)),
      ).sort(),
      detail: distinctOwnerIds.join(','),
    });
  }

  const submittedVideoIds = Array.from(submittedVideoIdsSet).sort();
  if (submittedVideoIds.length > 0 && !normalizedPolicy.allowSubmittedVideoMerge) {
    issues.push({
      code: 'SUBMITTED_VIDEO_CONFLICT',
      message: `Cannot merge slots with submitted video attachments: ${submittedVideoIds.join(', ')}.`,
      slotIds: Array.from(videoSlotIdsSet).sort(),
      detail: submittedVideoIds.join(','),
    });
  }

  if (
    submittedVideoIds.length > 1 &&
    normalizedPolicy.allowSubmittedVideoMerge &&
    !normalizedPolicy.allowMultipleSubmittedVideos
  ) {
    issues.push({
      code: 'MULTIPLE_SUBMITTED_VIDEOS',
      message: `Cannot merge slots with multiple distinct submitted videos: ${submittedVideoIds.join(', ')}.`,
      slotIds: Array.from(videoSlotIdsSet).sort(),
      detail: submittedVideoIds.join(','),
    });
  }

  // 6. Capacity invariants.
  const combinedCapacity = aggregateCapacity(
    sortedSlots,
    normalizedPolicy.capacityMode,
  );
  if (combinedCapacity <= 0) {
    issues.push({
      code: 'CAPACITY_INVARIANT_VIOLATION',
      message: 'Combined capacity must be greater than zero.',
      slotIds: allSlotIds,
    });
  }
  if (combinedCapacity > normalizedPolicy.maxCombinedCapacity) {
    issues.push({
      code: 'CAPACITY_INVARIANT_VIOLATION',
      message: `Combined capacity ${combinedCapacity} exceeds maxCombinedCapacity ${normalizedPolicy.maxCombinedCapacity}.`,
      slotIds: allSlotIds,
      detail: `${combinedCapacity}/${normalizedPolicy.maxCombinedCapacity}`,
    });
  }
  if (activeHeadcount > combinedCapacity) {
    issues.push({
      code: 'CAPACITY_INVARIANT_VIOLATION',
      message: `Active reservation headcount ${activeHeadcount} exceeds combined capacity ${combinedCapacity}.`,
      slotIds: allSlotIds,
      detail: `${activeHeadcount}/${combinedCapacity}`,
    });
  }

  if (issues.length > 0) {
    return rejectResult(issues, normalizedPolicy);
  }

  const eventId = sortedSlots[0].eventId;
  const reservationGroupId = sortedSlots[0].reservationGroupId;
  const targetSlotId =
    normalizedPolicy.targetSlotIdOverride ??
    computeDeterministicSlotId(
      eventId,
      reservationGroupId,
      allSlotIds,
      mergedStartAtMs,
      mergedEndAtMs,
    );

  const retiredSourceSlotIds = allSlotIds.filter((id) => id !== targetSlotId);

  const maxRevision = sortedSlots.reduce(
    (max, slot) => Math.max(max, slot.metadataRevision ?? 0),
    0,
  );

  // Build deterministic reservation re-binding plan.
  const sortedActiveReservations = [...activeReservations].sort((a, b) => {
    if (a.slotId !== b.slotId) {
      return a.slotId < b.slotId ? -1 : 1;
    }
    return a.reservationId < b.reservationId
      ? -1
      : a.reservationId > b.reservationId
        ? 1
        : 0;
  });

  const seenReservationIds = new Set<string>();
  const rebindingPlan: ReservationRebindingEntry[] = [];
  let rebindStatementCount = 0;
  let relinkVideoCount = 0;

  for (const res of sortedActiveReservations) {
    const isDuplicate = seenReservationIds.has(res.reservationId);
    seenReservationIds.add(res.reservationId);
    const hasVideo = Boolean(res.submittedVideoId);
    let action: ReservationRebindingAction;
    if (isDuplicate || res.slotId === targetSlotId) {
      action = 'dedupe_noop';
    } else if (hasVideo) {
      action = 'preserve_video_link';
      rebindStatementCount += 1;
      relinkVideoCount += 1;
    } else {
      action = 'rebind';
      rebindStatementCount += 1;
    }

    rebindingPlan.push({
      reservationId: res.reservationId,
      sourceSlotId: res.slotId,
      targetSlotId,
      ownerId: res.ownerId,
      status: res.status,
      submittedVideoId: res.submittedVideoId ?? null,
      headcount: normalizeReservationHeadcount(res),
      action,
    });
  }

  const d1BatchEstimate = estimateD1BatchStatements({
    retiredSourceCount: retiredSourceSlotIds.length,
    rebindingCount: rebindStatementCount,
    relinkedVideoCount: relinkVideoCount,
    hasReservationGroup: reservationGroupId !== null,
    includeGroupWindowUpdate: normalizedPolicy.includeGroupWindowUpdate,
    includeAuditStatement: normalizedPolicy.includeAuditStatement,
    maxAllowed: normalizedPolicy.maxD1BatchStatements,
  });

  if (!d1BatchEstimate.withinLimit) {
    issues.push({
      code: 'D1_BATCH_LIMIT_EXCEEDED',
      message: `Estimated D1 atomic batch requires ${d1BatchEstimate.totalStatements} statements, exceeding limit of ${d1BatchEstimate.maxAllowed}.`,
      slotIds: allSlotIds,
      detail: `${d1BatchEstimate.totalStatements}/${d1BatchEstimate.maxAllowed}`,
    });
    return {
      ok: false,
      issues,
      mergedSlot: null,
      retiredSourceSlotIds: [],
      rebindingPlan: [],
      d1BatchEstimate,
      normalizedPolicy,
    };
  }

  const primaryOwnerId = distinctOwnerIds.length === 1 ? distinctOwnerIds[0] : null;
  const mergeFingerprint = computeMergeFingerprint(
    [
      targetSlotId,
      eventId,
      reservationGroupId ?? 'nogroup',
      String(mergedStartAtMs),
      String(mergedEndAtMs),
      String(combinedCapacity),
      normalizedPolicy.capacityMode,
      allSlotIds.join(','),
      distinctOwnerIds.join(','),
      submittedVideoIds.join(','),
    ].join('|'),
  );

  const mergedSlot: MergedSlotDescriptor = {
    targetSlotId,
    eventId,
    reservationGroupId,
    startAtMs: mergedStartAtMs,
    endAtMs: mergedEndAtMs,
    durationMs: totalSlotDurationMs,
    spanMs,
    totalGapMs,
    capacity: combinedCapacity,
    capacityMode: normalizedPolicy.capacityMode,
    activeHeadcount,
    status: resolveMergedStatus(sortedSlots, sortedActiveReservations.length),
    sourceSlotIds: allSlotIds,
    retiredSlotIds: retiredSourceSlotIds,
    primaryOwnerId,
    distinctOwnerIds,
    submittedVideoIds,
    mergeFingerprint,
    metadataRevision: maxRevision + 1,
  };

  return {
    ok: true,
    issues: [],
    mergedSlot,
    retiredSourceSlotIds,
    rebindingPlan,
    d1BatchEstimate,
    normalizedPolicy,
  };
}

/**
 * Same as evaluateSlotMergeWindow, but throws SlotMergeGuardError when
 * validation fails.
 */
export function assertSlotMergeWindow(
  slots: readonly MergeCandidateSlot[],
  policy?: SlotMergePolicy,
): SlotMergeConflictSuccess {
  const result = evaluateSlotMergeWindow(slots, policy);
  if (!result.ok || result.mergedSlot === null || result.d1BatchEstimate === null) {
    throw new SlotMergeGuardError(result.issues);
  }
  return result as SlotMergeConflictSuccess;
}
