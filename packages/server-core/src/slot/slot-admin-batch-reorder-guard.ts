/**
 * Slot Admin APIs (SA-056..064) batch reorder, sort-order compaction,
 * and lock-integrity guard.
 *
 * Pure zero-dependency TypeScript (ES2022 / NodeNext).
 * Cloudflare Workers free-tier / ZERO_1102 safe (no node:* imports, no I/O).
 */

export type SortOrderMode = 'contiguous' | 'gap';

export type ReorderViolationCode =
  | 'INVALID_EVENT_ID'
  | 'INVALID_SLOT_ID'
  | 'INVALID_EXISTING_SLOT'
  | 'INVALID_SORT_ORDER_OPTIONS'
  | 'EMPTY_REQUEST'
  | 'BATCH_LIMIT_EXCEEDED'
  | 'MISSING_SLOT_ID'
  | 'UNKNOWN_SLOT_ID'
  | 'FOREIGN_EVENT_SLOT'
  | 'DUPLICATE_SLOT_ID'
  | 'LOCKED_SLOT_MOVED'
  | 'SORT_ORDER_OVERFLOW'
  | 'D1_WRITE_LIMIT_EXCEEDED';

export interface SlotRecord {
  readonly id: string;
  readonly eventId: string;
  readonly sortOrder: number;
  readonly locked?: boolean;
  readonly published?: boolean;
  readonly status?: string;
}

export interface ReorderViolation {
  readonly code: ReorderViolationCode;
  readonly message: string;
  readonly slotId?: string;
  readonly eventId?: string;
  readonly expectedIndex?: number;
  readonly actualIndex?: number;
  readonly fromSortOrder?: number;
  readonly toSortOrder?: number;
}

export interface ReorderOptions {
  readonly mode?: SortOrderMode;
  readonly startOrder?: number;
  readonly gapStep?: number;
  readonly maxBatchSlots?: number;
  readonly maxD1Writes?: number;
  readonly lockPublished?: boolean;
  readonly lockedStatuses?: readonly string[];
  readonly allowNoOp?: boolean;
}

export interface NormalizedReorderOptions {
  readonly mode: SortOrderMode;
  readonly startOrder: number;
  readonly gapStep: number;
  readonly maxBatchSlots: number;
  readonly maxD1Writes: number;
  readonly lockPublished: boolean;
  readonly lockedStatuses: ReadonlySet<string>;
  readonly allowNoOp: boolean;
}

export interface SlotSortOrderUpdate {
  readonly slotId: string;
  readonly eventId: string;
  readonly previousSortOrder: number;
  readonly nextSortOrder: number;
  readonly previousIndex: number;
  readonly nextIndex: number;
}

export interface RollbackEntry {
  readonly slotId: string;
  readonly previousSortOrder: number;
  readonly appliedSortOrder: number;
}

export interface BatchReorderPlan {
  readonly ok: true;
  readonly eventId: string;
  readonly mode: SortOrderMode;
  readonly startOrder: number;
  readonly gapStep: number;
  readonly orderedSlotIds: readonly string[];
  readonly updates: readonly SlotSortOrderUpdate[];
  readonly unchangedSlotIds: readonly string[];
  readonly rollbackMap: Readonly<Record<string, number>>;
  readonly rollbackEntries: readonly RollbackEntry[];
  readonly d1WriteCount: number;
  readonly totalSlots: number;
  readonly isNoOp: boolean;
  readonly compacted: boolean;
}

export interface BatchReorderFailure {
  readonly ok: false;
  readonly eventId: string;
  readonly violations: readonly ReorderViolation[];
}

export type BatchReorderResult = BatchReorderPlan | BatchReorderFailure;

export interface PermutationValidationResult {
  readonly ok: boolean;
  readonly eventId: string;
  readonly violations: readonly ReorderViolation[];
  readonly currentOrderedSlots: readonly SlotRecord[];
  readonly normalizedOptions: NormalizedReorderOptions | null;
}

export interface RollbackVerificationResult {
  readonly ok: boolean;
  readonly mismatches: readonly string[];
}

export const DEFAULT_CONTIGUOUS_START = 0;
export const DEFAULT_GAP_START = 10;
export const DEFAULT_GAP_STEP = 10;
export const DEFAULT_MAX_BATCH_SLOTS = 500;
export const DEFAULT_MAX_D1_WRITES = 100;
export const MAX_SAFE_SORT_ORDER = 1_000_000;

export const DEFAULT_LOCKED_STATUSES: readonly string[] = Object.freeze([
  'published',
  'locked',
  'archived',
  'finalized',
]);

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isNonEmptyTrimmedId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim() === value;
}

/**
 * Returns true if the slot is immutable for reorder/compaction operations.
 */
export function isSlotLocked(
  slot: SlotRecord,
  options?: Pick<ReorderOptions, 'lockPublished' | 'lockedStatuses'>,
): boolean {
  if (slot.locked === true) {
    return true;
  }
  const lockPublished = options?.lockPublished ?? true;
  if (lockPublished && slot.published === true) {
    return true;
  }
  if (typeof slot.status === 'string' && slot.status.length > 0) {
    const normalizedStatus = slot.status.trim().toLowerCase();
    const statuses = options?.lockedStatuses ?? DEFAULT_LOCKED_STATUSES;
    for (const candidate of statuses) {
      if (candidate.trim().toLowerCase() === normalizedStatus) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates and normalizes reorder options into deterministic defaults.
 */
export function normalizeSortOrderOptions(
  options?: ReorderOptions,
): { ok: true; value: NormalizedReorderOptions } | { ok: false; violations: readonly ReorderViolation[] } {
  const violations: ReorderViolation[] = [];
  const mode: SortOrderMode = options?.mode ?? 'gap';

  if (mode !== 'contiguous' && mode !== 'gap') {
    violations.push({
      code: 'INVALID_SORT_ORDER_OPTIONS',
      message: `Unsupported sort order mode: ${String(mode)}`,
    });
  }

  const defaultStart = mode === 'contiguous' ? DEFAULT_CONTIGUOUS_START : DEFAULT_GAP_START;
  const startOrder = options?.startOrder ?? defaultStart;
  const rawGapStep = mode === 'contiguous' ? 1 : (options?.gapStep ?? DEFAULT_GAP_STEP);

  if (!Number.isSafeInteger(startOrder) || startOrder < 0) {
    violations.push({
      code: 'INVALID_SORT_ORDER_OPTIONS',
      message: `startOrder must be a non-negative safe integer (received ${String(startOrder)})`,
    });
  }

  if (mode === 'contiguous' && options?.gapStep !== undefined && options.gapStep !== 1) {
    violations.push({
      code: 'INVALID_SORT_ORDER_OPTIONS',
      message: `gapStep must be 1 in contiguous mode (received ${String(options.gapStep)})`,
    });
  }

  if (!Number.isSafeInteger(rawGapStep) || rawGapStep < 1) {
    violations.push({
      code: 'INVALID_SORT_ORDER_OPTIONS',
      message: `gapStep must be a positive safe integer (received ${String(rawGapStep)})`,
    });
  }

  const maxBatchSlots = options?.maxBatchSlots ?? DEFAULT_MAX_BATCH_SLOTS;
  if (!Number.isSafeInteger(maxBatchSlots) || maxBatchSlots < 1) {
    violations.push({
      code: 'INVALID_SORT_ORDER_OPTIONS',
      message: `maxBatchSlots must be a positive safe integer (received ${String(maxBatchSlots)})`,
    });
  }

  const maxD1Writes = options?.maxD1Writes ?? DEFAULT_MAX_D1_WRITES;
  if (!Number.isSafeInteger(maxD1Writes) || maxD1Writes < 0) {
    violations.push({
      code: 'INVALID_SORT_ORDER_OPTIONS',
      message: `maxD1Writes must be a non-negative safe integer (received ${String(maxD1Writes)})`,
    });
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }

  const lockedStatusSource = options?.lockedStatuses ?? DEFAULT_LOCKED_STATUSES;
  const lockedStatuses = new Set<string>(
    lockedStatusSource
      .filter((s) => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim().toLowerCase()),
  );

  return {
    ok: true,
    value: {
      mode,
      startOrder,
      gapStep: rawGapStep,
      maxBatchSlots,
      maxD1Writes,
      lockPublished: options?.lockPublished ?? true,
      lockedStatuses,
      allowNoOp: options?.allowNoOp ?? true,
    },
  };
}

/**
 * Computes the deterministic target sortOrder for a zero-based slot index.
 */
export function computeTargetSortOrder(
  index: number,
  options: Pick<NormalizedReorderOptions, 'mode' | 'startOrder' | 'gapStep'>,
): number {
  const step = options.mode === 'contiguous' ? 1 : options.gapStep;
  return options.startOrder + index * step;
}

/**
 * Deterministically sorts slots by ascending sortOrder, breaking ties by id code units.
 */
export function sortSlotsByCurrentOrder(slots: readonly SlotRecord[]): SlotRecord[] {
  return [...slots].sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) {
      return a.sortOrder - b.sortOrder;
    }
    return compareCodeUnits(a.id, b.id);
  });
}

/**
 * Validates a requested permutation of slot IDs against existing slots for an event.
 * Detects invalid IDs, foreign-event IDs, unknown IDs, duplicates, missing IDs,
 * batch limit violations, and locked/published slot position changes.
 */
export function validateSlotPermutation(
  eventId: string,
  existingSlots: readonly SlotRecord[],
  requestedSlotIds: readonly string[],
  options?: ReorderOptions,
): PermutationValidationResult {
  const violations: ReorderViolation[] = [];

  if (!isNonEmptyTrimmedId(eventId)) {
    violations.push({
      code: 'INVALID_EVENT_ID',
      message: 'eventId must be a non-empty trimmed string',
    });
  }

  const normalizedResult = normalizeSortOrderOptions(options);
  if (!normalizedResult.ok) {
    violations.push(...normalizedResult.violations);
    return {
      ok: false,
      eventId,
      violations,
      currentOrderedSlots: [],
      normalizedOptions: null,
    };
  }
  const norm = normalizedResult.value;

  const eventSlots: SlotRecord[] = [];
  const allExistingById = new Map<string, SlotRecord>();
  const seenExistingIds = new Set<string>();

  for (const slot of existingSlots) {
    if (
      !slot ||
      !isNonEmptyTrimmedId(slot.id) ||
      !isNonEmptyTrimmedId(slot.eventId) ||
      !Number.isSafeInteger(slot.sortOrder)
    ) {
      violations.push({
        code: 'INVALID_EXISTING_SLOT',
        message: `Existing slot record is invalid (id=${String(slot?.id)})`,
        slotId: typeof slot?.id === 'string' ? slot.id : undefined,
        eventId: typeof slot?.eventId === 'string' ? slot.eventId : undefined,
      });
      continue;
    }

    if (seenExistingIds.has(slot.id)) {
      violations.push({
        code: 'DUPLICATE_SLOT_ID',
        message: `Duplicate existing slot ID detected: ${slot.id}`,
        slotId: slot.id,
        eventId: slot.eventId,
      });
      continue;
    }

    seenExistingIds.add(slot.id);
    allExistingById.set(slot.id, slot);

    if (slot.eventId === eventId) {
      eventSlots.push(slot);
    }
  }

  const currentOrderedSlots = sortSlotsByCurrentOrder(eventSlots);
  const eventSlotById = new Map<string, SlotRecord>();
  const currentIndexById = new Map<string, number>();

  for (let i = 0; i < currentOrderedSlots.length; i += 1) {
    const slot = currentOrderedSlots[i];
    eventSlotById.set(slot.id, slot);
    currentIndexById.set(slot.id, i);
  }

  if (requestedSlotIds.length === 0) {
    if (currentOrderedSlots.length > 0) {
      for (const slot of currentOrderedSlots) {
        violations.push({
          code: 'MISSING_SLOT_ID',
          message: `Missing slot ID in reorder request: ${slot.id}`,
          slotId: slot.id,
          eventId,
          expectedIndex: currentIndexById.get(slot.id),
        });
      }
    }
    violations.push({
      code: 'EMPTY_REQUEST',
      message: 'requestedSlotIds must not be empty',
      eventId,
    });
    return {
      ok: false,
      eventId,
      violations,
      currentOrderedSlots,
      normalizedOptions: norm,
    };
  }

  if (requestedSlotIds.length > norm.maxBatchSlots) {
    violations.push({
      code: 'BATCH_LIMIT_EXCEEDED',
      message: `Requested batch size ${requestedSlotIds.length} exceeds maxBatchSlots ${norm.maxBatchSlots}`,
      eventId,
    });
  }

  const requestedIndexById = new Map<string, number>();
  const seenRequestedIds = new Set<string>();

  for (let i = 0; i < requestedSlotIds.length; i += 1) {
    const rawId = requestedSlotIds[i];
    if (!isNonEmptyTrimmedId(rawId)) {
      violations.push({
        code: 'INVALID_SLOT_ID',
        message: `requestedSlotIds[${i}] must be a non-empty trimmed string`,
        actualIndex: i,
      });
      continue;
    }

    if (seenRequestedIds.has(rawId)) {
      violations.push({
        code: 'DUPLICATE_SLOT_ID',
        message: `Duplicate slot ID in reorder request: ${rawId}`,
        slotId: rawId,
        eventId,
        actualIndex: i,
      });
      continue;
    }

    seenRequestedIds.add(rawId);
    requestedIndexById.set(rawId, i);

    if (!eventSlotById.has(rawId)) {
      const foreign = allExistingById.get(rawId);
      if (foreign) {
        violations.push({
          code: 'FOREIGN_EVENT_SLOT',
          message: `Slot ${rawId} belongs to event ${foreign.eventId}, not ${eventId}`,
          slotId: rawId,
          eventId: foreign.eventId,
          actualIndex: i,
        });
      } else {
        violations.push({
          code: 'UNKNOWN_SLOT_ID',
          message: `Unknown slot ID in reorder request: ${rawId}`,
          slotId: rawId,
          eventId,
          actualIndex: i,
        });
      }
    }
  }

  for (let i = 0; i < currentOrderedSlots.length; i += 1) {
    const slot = currentOrderedSlots[i];
    if (!seenRequestedIds.has(slot.id)) {
      violations.push({
        code: 'MISSING_SLOT_ID',
        message: `Missing slot ID in reorder request: ${slot.id}`,
        slotId: slot.id,
        eventId,
        expectedIndex: i,
      });
    }
  }

  // Enforce lock/publish immutability only when the slot is present in both sets.
  const lockedOptions = {
    lockPublished: norm.lockPublished,
    lockedStatuses: Array.from(norm.lockedStatuses),
  };

  for (let expectedIndex = 0; expectedIndex < currentOrderedSlots.length; expectedIndex += 1) {
    const slot = currentOrderedSlots[expectedIndex];
    if (!isSlotLocked(slot, lockedOptions)) {
      continue;
    }
    const actualIndex = requestedIndexById.get(slot.id);
    if (actualIndex !== undefined && actualIndex !== expectedIndex) {
      violations.push({
        code: 'LOCKED_SLOT_MOVED',
        message: `Locked slot ${slot.id} cannot move from index ${expectedIndex} to ${actualIndex}`,
        slotId: slot.id,
        eventId,
        expectedIndex,
        actualIndex,
        fromSortOrder: slot.sortOrder,
      });
    }
  }

  return {
    ok: violations.length === 0,
    eventId,
    violations,
    currentOrderedSlots,
    normalizedOptions: norm,
  };
}

/**
 * Builds a rollback map mapping each modified slotId to its previous sortOrder.
 */
export function buildRollbackMap(updates: readonly SlotSortOrderUpdate[]): Record<string, number> {
  const rollbackMap: Record<string, number> = {};
  for (const update of updates) {
    rollbackMap[update.slotId] = update.previousSortOrder;
  }
  return rollbackMap;
}

function buildPlanFromValidated(
  eventId: string,
  currentOrderedSlots: readonly SlotRecord[],
  orderedSlotIds: readonly string[],
  norm: NormalizedReorderOptions,
  compacted: boolean,
): BatchReorderResult {
  const currentById = new Map<string, SlotRecord>();
  const currentIndexById = new Map<string, number>();

  for (let i = 0; i < currentOrderedSlots.length; i += 1) {
    const slot = currentOrderedSlots[i];
    currentById.set(slot.id, slot);
    currentIndexById.set(slot.id, i);
  }

  const lockedOptions = {
    lockPublished: norm.lockPublished,
    lockedStatuses: Array.from(norm.lockedStatuses),
  };

  const violations: ReorderViolation[] = [];
  const updates: SlotSortOrderUpdate[] = [];
  const unchangedSlotIds: string[] = [];
  const rollbackEntries: RollbackEntry[] = [];

  for (let nextIndex = 0; nextIndex < orderedSlotIds.length; nextIndex += 1) {
    const slotId = orderedSlotIds[nextIndex];
    const slot = currentById.get(slotId);
    const previousIndex = currentIndexById.get(slotId);

    if (!slot || previousIndex === undefined) {
      violations.push({
        code: 'UNKNOWN_SLOT_ID',
        message: `Slot ${slotId} missing from validated map`,
        slotId,
        eventId,
      });
      continue;
    }

    // Locked slots are strictly immutable: never emit a D1 write for them.
    if (isSlotLocked(slot, lockedOptions)) {
      unchangedSlotIds.push(slotId);
      continue;
    }

    const nextSortOrder = computeTargetSortOrder(nextIndex, norm);
    if (!Number.isSafeInteger(nextSortOrder) || nextSortOrder > MAX_SAFE_SORT_ORDER) {
      violations.push({
        code: 'SORT_ORDER_OVERFLOW',
        message: `Computed sortOrder ${nextSortOrder} for slot ${slotId} exceeds MAX_SAFE_SORT_ORDER (${MAX_SAFE_SORT_ORDER})`,
        slotId,
        eventId,
        actualIndex: nextIndex,
        toSortOrder: nextSortOrder,
      });
      continue;
    }

    if (slot.sortOrder === nextSortOrder) {
      unchangedSlotIds.push(slotId);
    } else {
      updates.push({
        slotId,
        eventId,
        previousSortOrder: slot.sortOrder,
        nextSortOrder,
        previousIndex,
        nextIndex,
      });
      rollbackEntries.push({
        slotId,
        previousSortOrder: slot.sortOrder,
        appliedSortOrder: nextSortOrder,
      });
    }
  }

  if (violations.length > 0) {
    return { ok: false, eventId, violations };
  }

  if (updates.length > norm.maxD1Writes) {
    return {
      ok: false,
      eventId,
      violations: [
        {
          code: 'D1_WRITE_LIMIT_EXCEEDED',
          message: `Minimal update count ${updates.length} exceeds maxD1Writes budget ${norm.maxD1Writes}`,
          eventId,
        },
      ],
    };
  }

  const isNoOp = updates.length === 0;
  if (isNoOp && !norm.allowNoOp) {
    return {
      ok: false,
      eventId,
      violations: [
        {
          code: 'EMPTY_REQUEST',
          message: 'Reorder produced no sortOrder changes and allowNoOp is false',
          eventId,
        },
      ],
    };
  }

  return {
    ok: true,
    eventId,
    mode: norm.mode,
    startOrder: norm.startOrder,
    gapStep: norm.gapStep,
    orderedSlotIds: [...orderedSlotIds],
    updates,
    unchangedSlotIds,
    rollbackMap: buildRollbackMap(updates),
    rollbackEntries,
    d1WriteCount: updates.length,
    totalSlots: orderedSlotIds.length,
    isNoOp,
    compacted,
  };
}

/**
 * Validates a batch reorder request and produces a minimal D1 write plan
 * along with an audit rollback map.
 */
export function planSlotBatchReorder(
  eventId: string,
  existingSlots: readonly SlotRecord[],
  requestedSlotIds: readonly string[],
  options?: ReorderOptions,
): BatchReorderResult {
  const validation = validateSlotPermutation(eventId, existingSlots, requestedSlotIds, options);
  if (!validation.ok || !validation.normalizedOptions) {
    return {
      ok: false,
      eventId,
      violations: validation.violations,
    };
  }

  return buildPlanFromValidated(
    eventId,
    validation.currentOrderedSlots,
    requestedSlotIds,
    validation.normalizedOptions,
    false,
  );
}

/**
 * Checks whether an event's slots deviate from the canonical target sortOrder sequence.
 */
export function needsSortOrderCompaction(
  existingSlots: readonly SlotRecord[],
  options?: Pick<ReorderOptions, 'mode' | 'startOrder' | 'gapStep' | 'lockPublished' | 'lockedStatuses'>,
): boolean {
  const normalized = normalizeSortOrderOptions(options);
  if (!normalized.ok) {
    return false;
  }
  const norm = normalized.value;
  const ordered = sortSlotsByCurrentOrder(existingSlots);
  const lockedOptions = {
    lockPublished: norm.lockPublished,
    lockedStatuses: Array.from(norm.lockedStatuses),
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const slot = ordered[i];
    if (isSlotLocked(slot, lockedOptions)) {
      continue;
    }
    const target = computeTargetSortOrder(i, norm);
    if (slot.sortOrder !== target) {
      return true;
    }
  }
  return false;
}

/**
 * Plans a deterministic sort-order compaction preserving current relative ordering
 * and leaving locked/published slots untouched.
 */
export function planSortOrderCompaction(
  eventId: string,
  existingSlots: readonly SlotRecord[],
  options?: ReorderOptions,
): BatchReorderResult {
  if (!isNonEmptyTrimmedId(eventId)) {
    return {
      ok: false,
      eventId,
      violations: [
        {
          code: 'INVALID_EVENT_ID',
          message: 'eventId must be a non-empty trimmed string',
        },
      ],
    };
  }

  const normalized = normalizeSortOrderOptions(options);
  if (!normalized.ok) {
    return { ok: false, eventId, violations: normalized.violations };
  }
  const norm = normalized.value;

  const eventSlots = existingSlots.filter((s) => s.eventId === eventId);
  const ordered = sortSlotsByCurrentOrder(eventSlots);
  const orderedIds = ordered.map((s) => s.id);

  if (orderedIds.length === 0) {
    return {
      ok: true,
      eventId,
      mode: norm.mode,
      startOrder: norm.startOrder,
      gapStep: norm.gapStep,
      orderedSlotIds: [],
      updates: [],
      unchangedSlotIds: [],
      rollbackMap: {},
      rollbackEntries: [],
      d1WriteCount: 0,
      totalSlots: 0,
      isNoOp: true,
      compacted: true,
    };
  }

  const validation = validateSlotPermutation(eventId, existingSlots, orderedIds, options);
  if (!validation.ok || !validation.normalizedOptions) {
    return {
      ok: false,
      eventId,
      violations: validation.violations,
    };
  }

  return buildPlanFromValidated(
    eventId,
    validation.currentOrderedSlots,
    orderedIds,
    validation.normalizedOptions,
    true,
  );
}

/**
 * Pure helper that applies planned updates to an array of SlotRecords.
 */
export function applySlotSortOrderUpdates(
  existingSlots: readonly SlotRecord[],
  updates: readonly SlotSortOrderUpdate[],
): SlotRecord[] {
  const nextById = new Map<string, number>();
  for (const update of updates) {
    nextById.set(update.slotId, update.nextSortOrder);
  }
  return existingSlots.map((slot) => {
    const nextOrder = nextById.get(slot.id);
    if (nextOrder === undefined) {
      return { ...slot };
    }
    return { ...slot, sortOrder: nextOrder };
  });
}

/**
 * Pure helper that restores sortOrder values from a rollback map.
 */
export function applyRollbackMap(
  slots: readonly SlotRecord[],
  rollbackMap: Readonly<Record<string, number>>,
): SlotRecord[] {
  return slots.map((slot) => {
    if (!Object.prototype.hasOwnProperty.call(rollbackMap, slot.id)) {
      return { ...slot };
    }
    return { ...slot, sortOrder: rollbackMap[slot.id] };
  });
}

/**
 * Verifies that applying updates followed by applying rollbackMap restores
 * every original slot's exact sortOrder.
 */
export function verifyRollbackIntegrity(
  originalSlots: readonly SlotRecord[],
  appliedUpdates: readonly SlotSortOrderUpdate[],
  rollbackMap: Readonly<Record<string, number>>,
): RollbackVerificationResult {
  const afterApply = applySlotSortOrderUpdates(originalSlots, appliedUpdates);
  const afterRollback = applyRollbackMap(afterApply, rollbackMap);
  const restoredById = new Map<string, number>();

  for (const slot of afterRollback) {
    restoredById.set(slot.id, slot.sortOrder);
  }

  const mismatches: string[] = [];
  for (const orig of originalSlots) {
    const restored = restoredById.get(orig.id);
    if (restored !== orig.sortOrder) {
      mismatches.push(
        `slot=${orig.id}: expected ${orig.sortOrder}, restored ${String(restored)}`,
      );
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
  };
}

/**
 * Returns a concise audit log summary string for a batch reorder result.
 */
export function summarizeBatchReorder(result: BatchReorderResult): string {
  if (!result.ok) {
    const codes = result.violations.map((v) => v.code).join(',');
    return `REORDER_REJECTED event=${result.eventId} violations=${result.violations.length} codes=[${codes}]`;
  }
  const kind = result.compacted ? 'COMPACT' : 'REORDER';
  return (
    `${kind}_OK event=${result.eventId} mode=${result.mode} ` +
    `total=${result.totalSlots} writes=${result.d1WriteCount} ` +
    `unchanged=${result.unchangedSlotIds.length} noop=${result.isNoOp}`
  );
}
