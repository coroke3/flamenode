/**
 * Pure, zero-dependency bulk selection and action-eligibility state machine
 * for `/manage/events/:id/slots` (SA-056..064).
 *
 * Designed for ES2022 / NodeNext / browser SPA environments (no `node:*` imports)
 * and compatible with Node 22 `--experimental-strip-types`.
 */

export type SlotStatus = "open" | "locked" | "full" | "cancelled";

export type BulkSlotAction =
  | "lock"
  | "unlock"
  | "delete"
  | "merge"
  | "adjustCapacity";

export const BULK_SLOT_ACTIONS: readonly BulkSlotAction[] = [
  "lock",
  "unlock",
  "delete",
  "merge",
  "adjustCapacity",
] as const;

export interface SlotSelectionItem {
  readonly id: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly groupId: string;
  readonly status: SlotStatus;
  readonly capacity: number;
  readonly reservedCount: number;
  readonly rowIndex?: number;
  readonly label?: string;
}

export interface BulkSelectionState {
  readonly selectedIds: readonly string[];
  readonly anchorId: string | null;
  readonly lastClickedId: string | null;
  readonly allVisibleSelected: boolean;
  readonly someVisibleSelected: boolean;
  readonly visibleCount: number;
  readonly hiddenSelectedCount: number;
}

export interface SelectSlotOptions {
  readonly shiftKey?: boolean;
  readonly mode?: "toggle" | "select" | "deselect";
  /** When shift-selecting, replace existing selection instead of adding the range. */
  readonly replaceRange?: boolean;
}

export interface SelectRangeOptions {
  /** When true (default), merge range into existing selection; when false, replace selection. */
  readonly additive?: boolean;
}

export interface SelectionSummary {
  readonly totalSelected: number;
  /** Number of selected slots that have at least one active reservation. */
  readonly reservedCount: number;
  /** Number of selected slots with status "open" and zero active reservations. */
  readonly openCount: number;
  readonly lockedCount: number;
  readonly fullCount: number;
  readonly cancelledCount: number;
  readonly totalCapacity: number;
  readonly totalReservedSeats: number;
  readonly remainingCapacity: number;
  readonly distinctGroupCount: number;
}

export interface ActionEligibility {
  readonly action: BulkSlotAction;
  readonly enabled: boolean;
  readonly affectedCount: number;
  readonly skippedCount: number;
  readonly disabledReasons: readonly string[];
  readonly affectedIds: readonly string[];
}

export type BulkActionEligibilityMap = Record<BulkSlotAction, ActionEligibility>;

export interface BulkSelectionSnapshot {
  readonly state: BulkSelectionState;
  readonly summary: SelectionSummary;
  readonly eligibility: BulkActionEligibilityMap;
}

function buildState(
  selectedSet: ReadonlySet<string>,
  visibleSlots: readonly SlotSelectionItem[],
  anchorId: string | null,
  lastClickedId: string | null,
): BulkSelectionState {
  const visibleIds = new Set<string>();
  let visibleSelectedCount = 0;

  for (const slot of visibleSlots) {
    if (!visibleIds.has(slot.id)) {
      visibleIds.add(slot.id);
      if (selectedSet.has(slot.id)) {
        visibleSelectedCount += 1;
      }
    }
  }

  const visibleCount = visibleIds.size;
  const selectedIds = Array.from(selectedSet);
  const hiddenSelectedCount = selectedIds.length - visibleSelectedCount;

  return {
    selectedIds,
    anchorId,
    lastClickedId,
    allVisibleSelected: visibleCount > 0 && visibleSelectedCount === visibleCount,
    someVisibleSelected: visibleSelectedCount > 0 && visibleSelectedCount < visibleCount,
    visibleCount,
    hiddenSelectedCount,
  };
}

function indexVisibleSlots(
  visibleSlots: readonly SlotSelectionItem[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < visibleSlots.length; i += 1) {
    const id = visibleSlots[i]!.id;
    if (!map.has(id)) {
      map.set(id, i);
    }
  }
  return map;
}

function parseTimestamp(value: string): number {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? NaN : ms;
}

function compareSlotsByTime(a: SlotSelectionItem, b: SlotSelectionItem): number {
  const ta = parseTimestamp(a.startTime);
  const tb = parseTimestamp(b.startTime);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return ta - tb;
  }
  if (a.startTime !== b.startTime) {
    return a.startTime < b.startTime ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function collectSelectedSlots(
  slots: readonly SlotSelectionItem[],
  selectedIds: readonly string[],
): SlotSelectionItem[] {
  if (selectedIds.length === 0 || slots.length === 0) {
    return [];
  }
  const wanted = new Set(selectedIds);
  const seen = new Set<string>();
  const result: SlotSelectionItem[] = [];
  for (const slot of slots) {
    if (wanted.has(slot.id) && !seen.has(slot.id)) {
      seen.add(slot.id);
      result.push(slot);
    }
  }
  return result;
}

/** Create an empty initial selection state. */
export function createInitialSelectionState(): BulkSelectionState {
  return {
    selectedIds: [],
    anchorId: null,
    lastClickedId: null,
    allVisibleSelected: false,
    someVisibleSelected: false,
    visibleCount: 0,
    hiddenSelectedCount: 0,
  };
}

/** Check whether a given slot ID is currently selected. */
export function isSelected(state: BulkSelectionState, slotId: string): boolean {
  return state.selectedIds.includes(slotId);
}

/**
 * Select, toggle, deselect, or shift-range select a slot in `visibleSlots`.
 * Unknown slot IDs (not present in `visibleSlots`) leave the state unchanged.
 */
export function selectSlot(
  state: BulkSelectionState,
  visibleSlots: readonly SlotSelectionItem[],
  slotId: string,
  options?: SelectSlotOptions,
): BulkSelectionState {
  const indexMap = indexVisibleSlots(visibleSlots);
  if (!indexMap.has(slotId)) {
    return buildState(
      new Set(state.selectedIds),
      visibleSlots,
      state.anchorId,
      state.lastClickedId,
    );
  }

  const shiftKey = options?.shiftKey === true;
  const mode = options?.mode ?? "toggle";

  if (shiftKey) {
    const anchorCandidate =
      state.anchorId !== null && indexMap.has(state.anchorId)
        ? state.anchorId
        : state.lastClickedId !== null && indexMap.has(state.lastClickedId)
          ? state.lastClickedId
          : null;

    if (anchorCandidate !== null) {
      const ranged = selectRange(state, visibleSlots, anchorCandidate, slotId, {
        additive: options?.replaceRange !== true,
      });
      return buildState(
        new Set(ranged.selectedIds),
        visibleSlots,
        anchorCandidate,
        slotId,
      );
    }
  }

  const next = new Set(state.selectedIds);
  if (mode === "select") {
    next.add(slotId);
  } else if (mode === "deselect") {
    next.delete(slotId);
  } else if (next.has(slotId)) {
    next.delete(slotId);
  } else {
    next.add(slotId);
  }

  return buildState(next, visibleSlots, slotId, slotId);
}

/**
 * Select a contiguous visual range of slots between `fromId` and `toId`
 * (inclusive, direction-independent) within `visibleSlots`.
 */
export function selectRange(
  state: BulkSelectionState,
  visibleSlots: readonly SlotSelectionItem[],
  fromId: string,
  toId: string,
  options?: SelectRangeOptions,
): BulkSelectionState {
  const indexMap = indexVisibleSlots(visibleSlots);
  const fromIdx = indexMap.get(fromId);
  const toIdx = indexMap.get(toId);

  if (fromIdx === undefined || toIdx === undefined) {
    return buildState(
      new Set(state.selectedIds),
      visibleSlots,
      state.anchorId,
      state.lastClickedId,
    );
  }

  const start = Math.min(fromIdx, toIdx);
  const end = Math.max(fromIdx, toIdx);
  const additive = options?.additive !== false;
  const next = additive ? new Set(state.selectedIds) : new Set<string>();

  for (let i = start; i <= end; i += 1) {
    next.add(visibleSlots[i]!.id);
  }

  return buildState(next, visibleSlots, fromId, toId);
}

/** Select every slot currently visible while preserving any hidden selections. */
export function selectAllVisible(
  state: BulkSelectionState,
  visibleSlots: readonly SlotSelectionItem[],
): BulkSelectionState {
  const next = new Set(state.selectedIds);
  for (const slot of visibleSlots) {
    next.add(slot.id);
  }
  const anchorId =
    state.anchorId !== null && visibleSlots.some((s) => s.id === state.anchorId)
      ? state.anchorId
      : visibleSlots.length > 0
        ? visibleSlots[0]!.id
        : null;
  const lastClickedId =
    visibleSlots.length > 0 ? visibleSlots[visibleSlots.length - 1]!.id : state.lastClickedId;
  return buildState(next, visibleSlots, anchorId, lastClickedId);
}

/** Clear all selections and anchor references. */
export function clearSelection(
  visibleSlots: readonly SlotSelectionItem[] = [],
): BulkSelectionState {
  return buildState(new Set(), visibleSlots, null, null);
}

/** Invert the selection state of all currently visible slots (hidden selections remain). */
export function invertVisibleSelection(
  state: BulkSelectionState,
  visibleSlots: readonly SlotSelectionItem[],
): BulkSelectionState {
  const next = new Set(state.selectedIds);
  const seen = new Set<string>();

  for (const slot of visibleSlots) {
    if (seen.has(slot.id)) {
      continue;
    }
    seen.add(slot.id);
    if (next.has(slot.id)) {
      next.delete(slot.id);
    } else {
      next.add(slot.id);
    }
  }

  const nextAnchor = state.anchorId !== null && next.has(state.anchorId) ? state.anchorId : null;
  const nextLast =
    state.lastClickedId !== null && next.has(state.lastClickedId)
      ? state.lastClickedId
      : null;

  return buildState(next, visibleSlots, nextAnchor, nextLast);
}

/**
 * Remove any selected IDs that are not present in `visibleSlots` (e.g. after a filter change).
 * Clears `anchorId` / `lastClickedId` if they are no longer visible.
 */
export function pruneSelectionToVisible(
  state: BulkSelectionState,
  visibleSlots: readonly SlotSelectionItem[],
): BulkSelectionState {
  const visibleIds = new Set(visibleSlots.map((s) => s.id));
  const next = new Set<string>();
  for (const id of state.selectedIds) {
    if (visibleIds.has(id)) {
      next.add(id);
    }
  }
  const anchorId = state.anchorId !== null && visibleIds.has(state.anchorId) ? state.anchorId : null;
  const lastClickedId =
    state.lastClickedId !== null && visibleIds.has(state.lastClickedId)
      ? state.lastClickedId
      : null;

  return buildState(next, visibleSlots, anchorId, lastClickedId);
}

/**
 * Refresh derived visibility flags (`allVisibleSelected`, `someVisibleSelected`,
 * `visibleCount`, `hiddenSelectedCount`) without pruning hidden selections.
 */
export function reconcileVisibleSlots(
  state: BulkSelectionState,
  visibleSlots: readonly SlotSelectionItem[],
): BulkSelectionState {
  return buildState(
    new Set(state.selectedIds),
    visibleSlots,
    state.anchorId,
    state.lastClickedId,
  );
}

/**
 * Determine whether `selectedSlots` occupy a contiguous range of visual indices
 * inside `visibleSlots`.
 */
export function areSlotsContiguous(
  selectedSlots: readonly SlotSelectionItem[],
  visibleSlots: readonly SlotSelectionItem[],
): boolean {
  if (selectedSlots.length === 0) {
    return false;
  }
  if (selectedSlots.length === 1) {
    return visibleSlots.some((s) => s.id === selectedSlots[0]!.id);
  }

  const indexMap = indexVisibleSlots(visibleSlots);
  const indices: number[] = [];
  const seen = new Set<string>();

  for (const slot of selectedSlots) {
    if (seen.has(slot.id)) {
      continue;
    }
    seen.add(slot.id);
    const idx = indexMap.get(slot.id);
    if (idx === undefined) {
      return false;
    }
    indices.push(idx);
  }

  if (indices.length < 2) {
    return false;
  }

  indices.sort((a, b) => a - b);
  for (let i = 1; i < indices.length; i += 1) {
    if (indices[i]! !== indices[i - 1]! + 1) {
      return false;
    }
  }
  return true;
}

/**
 * Determine whether `selectedSlots` are temporally contiguous when ordered by `startTime`
 * (each slot's `endTime` equals the next slot's `startTime`).
 */
export function areSlotTimesContiguous(
  selectedSlots: readonly SlotSelectionItem[],
): boolean {
  if (selectedSlots.length === 0) {
    return false;
  }
  if (selectedSlots.length === 1) {
    return true;
  }

  const sorted = [...selectedSlots].sort(compareSlotsByTime);
  for (let i = 1; i < sorted.length; i += 1) {
    const prevEnd = parseTimestamp(sorted[i - 1]!.endTime);
    const currStart = parseTimestamp(sorted[i]!.startTime);
    if (!Number.isNaN(prevEnd) && !Number.isNaN(currStart)) {
      if (prevEnd !== currStart) {
        return false;
      }
    } else if (sorted[i - 1]!.endTime !== sorted[i]!.startTime) {
      return false;
    }
  }
  return true;
}

/** Compute aggregate counts and capacity totals for the selected slots. */
export function computeSelectionSummary(
  slots: readonly SlotSelectionItem[],
  selectedIds: readonly string[],
): SelectionSummary {
  const selected = collectSelectedSlots(slots, selectedIds);
  let reservedCount = 0;
  let openCount = 0;
  let lockedCount = 0;
  let fullCount = 0;
  let cancelledCount = 0;
  let totalCapacity = 0;
  let totalReservedSeats = 0;
  let remainingCapacity = 0;
  const groups = new Set<string>();

  for (const slot of selected) {
    const capacity = Math.max(0, slot.capacity);
    const reserved = Math.max(0, slot.reservedCount);
    totalCapacity += capacity;
    totalReservedSeats += reserved;
    remainingCapacity += Math.max(0, capacity - reserved);
    groups.add(slot.groupId);

    if (reserved > 0) {
      reservedCount += 1;
    }
    if (slot.status === "open" && reserved === 0) {
      openCount += 1;
    } else if (slot.status === "locked") {
      lockedCount += 1;
    } else if (slot.status === "full") {
      fullCount += 1;
    } else if (slot.status === "cancelled") {
      cancelledCount += 1;
    }
  }

  return {
    totalSelected: selected.length,
    reservedCount,
    openCount,
    lockedCount,
    fullCount,
    cancelledCount,
    totalCapacity,
    totalReservedSeats,
    remainingCapacity,
    distinctGroupCount: groups.size,
  };
}

/**
 * Compute eligibility, affected counts, and disabled reason messages for all
 * bulk slot actions (`lock`, `unlock`, `delete`, `merge`, `adjustCapacity`).
 */
export function computeActionEligibility(
  slots: readonly SlotSelectionItem[],
  selectedIds: readonly string[],
  visibleSlots?: readonly SlotSelectionItem[],
): BulkActionEligibilityMap {
  const selected = collectSelectedSlots(slots, selectedIds);
  const totalSelected = selected.length;

  // --- lock ---
  let lockEligibility: ActionEligibility;
  if (totalSelected === 0) {
    lockEligibility = {
      action: "lock",
      enabled: false,
      affectedCount: 0,
      skippedCount: 0,
      disabledReasons: ["Select at least one slot to lock."],
      affectedIds: [],
    };
  } else {
    const lockable = selected.filter(
      (s) => s.status === "open" || s.status === "full",
    );
    if (lockable.length === 0) {
      const allLocked = selected.every((s) => s.status === "locked");
      const allCancelled = selected.every((s) => s.status === "cancelled");
      const reason = allLocked
        ? "All selected slots are already locked."
        : allCancelled
          ? "Cancelled slots cannot be locked."
          : "No selected slots can be locked (already locked or cancelled).";
      lockEligibility = {
        action: "lock",
        enabled: false,
        affectedCount: 0,
        skippedCount: totalSelected,
        disabledReasons: [reason],
        affectedIds: [],
      };
    } else {
      lockEligibility = {
        action: "lock",
        enabled: true,
        affectedCount: lockable.length,
        skippedCount: totalSelected - lockable.length,
        disabledReasons: [],
        affectedIds: lockable.map((s) => s.id),
      };
    }
  }

  // --- unlock ---
  let unlockEligibility: ActionEligibility;
  if (totalSelected === 0) {
    unlockEligibility = {
      action: "unlock",
      enabled: false,
      affectedCount: 0,
      skippedCount: 0,
      disabledReasons: ["Select at least one slot to unlock."],
      affectedIds: [],
    };
  } else {
    const unlockable = selected.filter((s) => s.status === "locked");
    if (unlockable.length === 0) {
      unlockEligibility = {
        action: "unlock",
        enabled: false,
        affectedCount: 0,
        skippedCount: totalSelected,
        disabledReasons: ["No selected slots are currently locked."],
        affectedIds: [],
      };
    } else {
      unlockEligibility = {
        action: "unlock",
        enabled: true,
        affectedCount: unlockable.length,
        skippedCount: totalSelected - unlockable.length,
        disabledReasons: [],
        affectedIds: unlockable.map((s) => s.id),
      };
    }
  }

  // --- delete ---
  let deleteEligibility: ActionEligibility;
  if (totalSelected === 0) {
    deleteEligibility = {
      action: "delete",
      enabled: false,
      affectedCount: 0,
      skippedCount: 0,
      disabledReasons: ["Select at least one slot to delete."],
      affectedIds: [],
    };
  } else {
    const withReservations = selected.filter((s) => s.reservedCount > 0);
    if (withReservations.length > 0) {
      const noun = withReservations.length === 1 ? "slot" : "slots";
      deleteEligibility = {
        action: "delete",
        enabled: false,
        affectedCount: 0,
        skippedCount: totalSelected,
        disabledReasons: [
          `Cannot delete ${withReservations.length} selected ${noun} with active reservations.`,
        ],
        affectedIds: [],
      };
    } else {
      deleteEligibility = {
        action: "delete",
        enabled: true,
        affectedCount: totalSelected,
        skippedCount: 0,
        disabledReasons: [],
        affectedIds: selected.map((s) => s.id),
      };
    }
  }

  // --- merge ---
  const mergeReasons: string[] = [];
  if (totalSelected < 2) {
    mergeReasons.push("Select at least 2 slots to merge.");
  } else {
    const firstGroup = selected[0]!.groupId;
    if (selected.some((s) => s.groupId !== firstGroup)) {
      mergeReasons.push("Selected slots must belong to the same group to merge.");
    }
    if (selected.some((s) => s.reservedCount > 0)) {
      mergeReasons.push("Cannot merge slots with active reservations.");
    }
    if (selected.some((s) => s.status === "locked")) {
      mergeReasons.push("Locked slots cannot be merged. Unlock them first.");
    }
    if (selected.some((s) => s.status === "cancelled")) {
      mergeReasons.push("Cancelled slots cannot be merged.");
    }
    if (selected.some((s) => s.status === "full" && s.reservedCount === 0)) {
      mergeReasons.push("Only open, unreserved slots can be merged.");
    }
    const isContiguous =
      visibleSlots !== undefined
        ? areSlotsContiguous(selected, visibleSlots) && areSlotTimesContiguous(selected)
        : areSlotTimesContiguous(selected);
    if (!isContiguous) {
      mergeReasons.push("Selected slots must be contiguous to merge.");
    }
  }

  const orderedForMerge =
    mergeReasons.length === 0
      ? [...selected].sort(compareSlotsByTime).map((s) => s.id)
      : [];

  const mergeEligibility: ActionEligibility = {
    action: "merge",
    enabled: mergeReasons.length === 0,
    affectedCount: mergeReasons.length === 0 ? totalSelected : 0,
    skippedCount: mergeReasons.length === 0 ? 0 : totalSelected,
    disabledReasons: mergeReasons,
    affectedIds: orderedForMerge,
  };

  // --- adjustCapacity ---
  let adjustCapacityEligibility: ActionEligibility;
  if (totalSelected === 0) {
    adjustCapacityEligibility = {
      action: "adjustCapacity",
      enabled: false,
      affectedCount: 0,
      skippedCount: 0,
      disabledReasons: ["Select at least one slot to adjust capacity."],
      affectedIds: [],
    };
  } else {
    const adjustable = selected.filter((s) => s.status !== "cancelled");
    if (adjustable.length === 0) {
      adjustCapacityEligibility = {
        action: "adjustCapacity",
        enabled: false,
        affectedCount: 0,
        skippedCount: totalSelected,
        disabledReasons: ["Cancelled slots cannot have their capacity adjusted."],
        affectedIds: [],
      };
    } else {
      adjustCapacityEligibility = {
        action: "adjustCapacity",
        enabled: true,
        affectedCount: adjustable.length,
        skippedCount: totalSelected - adjustable.length,
        disabledReasons: [],
        affectedIds: adjustable.map((s) => s.id),
      };
    }
  }

  return {
    lock: lockEligibility,
    unlock: unlockEligibility,
    delete: deleteEligibility,
    merge: mergeEligibility,
    adjustCapacity: adjustCapacityEligibility,
  };
}

/** Build a combined snapshot of selection state, summary counts, and action eligibility. */
export function getBulkSelectionSnapshot(
  state: BulkSelectionState,
  visibleSlots: readonly SlotSelectionItem[],
  allSlots: readonly SlotSelectionItem[] = visibleSlots,
): BulkSelectionSnapshot {
  const reconciled = reconcileVisibleSlots(state, visibleSlots);
  return {
    state: reconciled,
    summary: computeSelectionSummary(allSlots, reconciled.selectedIds),
    eligibility: computeActionEligibility(allSlots, reconciled.selectedIds, visibleSlots),
  };
}
