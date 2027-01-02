import test from "node:test";
import assert from "node:assert/strict";

import {
  BULK_SLOT_ACTIONS,
  createInitialSelectionState,
  isSelected,
  selectSlot,
  selectRange,
  selectAllVisible,
  clearSelection,
  invertVisibleSelection,
  pruneSelectionToVisible,
  reconcileVisibleSlots,
  areSlotsContiguous,
  areSlotTimesContiguous,
  computeSelectionSummary,
  computeActionEligibility,
  getBulkSelectionSnapshot,
} from "../.test-dist/apps/ops/src/lib/manage-slots-bulk-selection-state.js";

function makeSlots() {
  return [
    {
      id: "s1",
      startTime: "2027-01-10T09:00:00Z",
      endTime: "2027-01-10T10:00:00Z",
      groupId: "gA",
      status: "open",
      capacity: 10,
      reservedCount: 0,
      label: "09:00-10:00",
    },
    {
      id: "s2",
      startTime: "2027-01-10T10:00:00Z",
      endTime: "2027-01-10T11:00:00Z",
      groupId: "gA",
      status: "open",
      capacity: 10,
      reservedCount: 0,
      label: "10:00-11:00",
    },
    {
      id: "s3",
      startTime: "2027-01-10T11:00:00Z",
      endTime: "2027-01-10T12:00:00Z",
      groupId: "gA",
      status: "open",
      capacity: 8,
      reservedCount: 3,
      label: "11:00-12:00",
    },
    {
      id: "s4",
      startTime: "2027-01-10T12:00:00Z",
      endTime: "2027-01-10T13:00:00Z",
      groupId: "gA",
      status: "locked",
      capacity: 12,
      reservedCount: 0,
      label: "12:00-13:00",
    },
    {
      id: "s5",
      startTime: "2027-01-10T13:00:00Z",
      endTime: "2027-01-10T14:00:00Z",
      groupId: "gB",
      status: "full",
      capacity: 6,
      reservedCount: 6,
      label: "13:00-14:00",
    },
    {
      id: "s6",
      startTime: "2027-01-10T14:00:00Z",
      endTime: "2027-01-10T15:00:00Z",
      groupId: "gB",
      status: "cancelled",
      capacity: 4,
      reservedCount: 0,
      label: "14:00-15:00",
    },
  ];
}

// ============================================================
// 1. Initial state & constants
// ============================================================

test("BULK_SLOT_ACTIONS lists all 5 supported actions in canonical order", () => {
  assert.deepEqual(BULK_SLOT_ACTIONS, [
    "lock",
    "unlock",
    "delete",
    "merge",
    "adjustCapacity",
  ]);
});

test("createInitialSelectionState returns empty state with null anchors", () => {
  const s = createInitialSelectionState();
  assert.deepEqual(s.selectedIds, []);
  assert.equal(s.anchorId, null);
  assert.equal(s.lastClickedId, null);
  assert.equal(s.allVisibleSelected, false);
  assert.equal(s.someVisibleSelected, false);
  assert.equal(s.visibleCount, 0);
  assert.equal(s.hiddenSelectedCount, 0);
});

test("isSelected returns false on initial state", () => {
  const s = createInitialSelectionState();
  assert.equal(isSelected(s, "s1"), false);
});

test("isSelected returns true after selecting a slot", () => {
  const slots = makeSlots();
  const s = selectSlot(createInitialSelectionState(), slots, "s2");
  assert.equal(isSelected(s, "s2"), true);
  assert.equal(isSelected(s, "s1"), false);
});

// ============================================================
// 2. Single toggle / explicit mode / unknown IDs
// ============================================================

test("selectSlot toggles on a single unselected slot and sets anchors", () => {
  const slots = makeSlots();
  const s = selectSlot(createInitialSelectionState(), slots, "s1");
  assert.deepEqual(s.selectedIds, ["s1"]);
  assert.equal(s.anchorId, "s1");
  assert.equal(s.lastClickedId, "s1");
  assert.equal(s.someVisibleSelected, true);
  assert.equal(s.allVisibleSelected, false);
  assert.equal(s.visibleCount, 6);
  assert.equal(s.hiddenSelectedCount, 0);
});

test("selectSlot toggles off an already selected slot", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s1");
  s = selectSlot(s, slots, "s1");
  assert.deepEqual(s.selectedIds, []);
  assert.equal(s.someVisibleSelected, false);
  assert.equal(s.allVisibleSelected, false);
});

test("selectSlot supports selecting multiple non-contiguous slots", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s1");
  s = selectSlot(s, slots, "s4");
  assert.deepEqual(s.selectedIds, ["s1", "s4"]);
  assert.equal(s.anchorId, "s4");
  assert.equal(s.lastClickedId, "s4");
});

test("selectSlot mode='select' is idempotent on already selected slot", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s2", { mode: "select" });
  s = selectSlot(s, slots, "s2", { mode: "select" });
  assert.deepEqual(s.selectedIds, ["s2"]);
});

test("selectSlot mode='deselect' removes selected slot without adding unselected", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s2", { mode: "select" });
  s = selectSlot(s, slots, "s2", { mode: "deselect" });
  assert.deepEqual(s.selectedIds, []);
  s = selectSlot(s, slots, "s3", { mode: "deselect" });
  assert.deepEqual(s.selectedIds, []);
});

test("selectSlot ignores unknown slot ID not present in visibleSlots", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s1");
  const next = selectSlot(s, slots, "does-not-exist");
  assert.deepEqual(next.selectedIds, ["s1"]);
  assert.equal(next.anchorId, "s1");
  assert.equal(next.lastClickedId, "s1");
});

test("selectSlot deduplicates visibleCount when visibleSlots has duplicate IDs", () => {
  const slots = makeSlots().slice(0, 2);
  const duped = [slots[0], slots[0], slots[1]];
  const s = selectSlot(createInitialSelectionState(), duped, "s1");
  assert.equal(s.visibleCount, 2);
  assert.equal(s.someVisibleSelected, true);
  assert.equal(s.allVisibleSelected, false);
});

test("selectSlot does not mutate input state", () => {
  const slots = makeSlots();
  const initial = createInitialSelectionState();
  const frozen = Object.freeze({ ...initial, selectedIds: Object.freeze([]) });
  const next = selectSlot(frozen, slots, "s1");
  assert.deepEqual(frozen.selectedIds, []);
  assert.deepEqual(next.selectedIds, ["s1"]);
});

// ============================================================
// 3. Shift+click contiguous range selection
// ============================================================

test("selectSlot with shiftKey selects contiguous forward range from anchor", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s2");
  s = selectSlot(s, slots, "s4", { shiftKey: true });
  assert.deepEqual(new Set(s.selectedIds), new Set(["s2", "s3", "s4"]));
  assert.equal(s.anchorId, "s2");
  assert.equal(s.lastClickedId, "s4");
});

test("selectSlot with shiftKey selects contiguous backward range from anchor", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s5");
  s = selectSlot(s, slots, "s3", { shiftKey: true });
  assert.deepEqual(new Set(s.selectedIds), new Set(["s3", "s4", "s5"]));
  assert.equal(s.anchorId, "s5");
  assert.equal(s.lastClickedId, "s3");
});

test("selectSlot with shiftKey keeps anchor stable on consecutive shift-clicks", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s2");
  s = selectSlot(s, slots, "s3", { shiftKey: true });
  s = selectSlot(s, slots, "s5", { shiftKey: true });
  assert.deepEqual(new Set(s.selectedIds), new Set(["s2", "s3", "s4", "s5"]));
  assert.equal(s.anchorId, "s2");
  assert.equal(s.lastClickedId, "s5");
});

test("selectSlot with shiftKey and replaceRange=true replaces prior selection", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s1");
  s = selectSlot(s, slots, "s4");
  s = selectSlot(s, slots, "s6", { shiftKey: true, replaceRange: true });
  assert.deepEqual(new Set(s.selectedIds), new Set(["s4", "s5", "s6"]));
  assert.equal(s.anchorId, "s4");
  assert.equal(s.lastClickedId, "s6");
});

test("selectSlot with shiftKey is additive by default", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s1");
  s = selectSlot(s, slots, "s4");
  s = selectSlot(s, slots, "s6", { shiftKey: true });
  assert.deepEqual(new Set(s.selectedIds), new Set(["s1", "s4", "s5", "s6"]));
});

test("selectSlot with shiftKey falls back to single select when anchor is null", () => {
  const slots = makeSlots();
  const s = selectSlot(createInitialSelectionState(), slots, "s3", { shiftKey: true });
  assert.deepEqual(s.selectedIds, ["s3"]);
  assert.equal(s.anchorId, "s3");
  assert.equal(s.lastClickedId, "s3");
});

test("selectSlot with shiftKey falls back to lastClickedId when anchor is hidden", () => {
  const slots = makeSlots();
  const custom = {
    ...createInitialSelectionState(),
    selectedIds: ["s2"],
    anchorId: "hidden-id",
    lastClickedId: "s2",
  };
  const s = selectSlot(custom, slots, "s4", { shiftKey: true });
  assert.deepEqual(new Set(s.selectedIds), new Set(["s2", "s3", "s4"]));
  assert.equal(s.anchorId, "s2");
  assert.equal(s.lastClickedId, "s4");
});

// ============================================================
// 4. selectRange direct API
// ============================================================

test("selectRange selects inclusive range in forward order", () => {
  const slots = makeSlots();
  const s = selectRange(createInitialSelectionState(), slots, "s1", "s3");
  assert.deepEqual(new Set(s.selectedIds), new Set(["s1", "s2", "s3"]));
  assert.equal(s.anchorId, "s1");
  assert.equal(s.lastClickedId, "s3");
});

test("selectRange selects inclusive range in reverse order", () => {
  const slots = makeSlots();
  const s = selectRange(createInitialSelectionState(), slots, "s4", "s2");
  assert.deepEqual(new Set(s.selectedIds), new Set(["s2", "s3", "s4"]));
  assert.equal(s.anchorId, "s4");
  assert.equal(s.lastClickedId, "s2");
});

test("selectRange with same fromId and toId selects that single slot", () => {
  const slots = makeSlots();
  const s = selectRange(createInitialSelectionState(), slots, "s3", "s3");
  assert.deepEqual(s.selectedIds, ["s3"]);
});

test("selectRange additive=false replaces previous selection", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s6");
  s = selectRange(s, slots, "s1", "s2", { additive: false });
  assert.deepEqual(new Set(s.selectedIds), new Set(["s1", "s2"]));
});

test("selectRange leaves state unchanged if fromId is missing", () => {
  const slots = makeSlots();
  const s = selectSlot(createInitialSelectionState(), slots, "s1");
  const next = selectRange(s, slots, "missing", "s3");
  assert.deepEqual(next.selectedIds, ["s1"]);
});

test("selectRange leaves state unchanged if toId is missing", () => {
  const slots = makeSlots();
  const s = selectSlot(createInitialSelectionState(), slots, "s1");
  const next = selectRange(s, slots, "s1", "missing");
  assert.deepEqual(next.selectedIds, ["s1"]);
});

// ============================================================
// 5. selectAllVisible / clearSelection / invertVisibleSelection
// ============================================================

test("selectAllVisible selects all visible slots and sets allVisibleSelected", () => {
  const slots = makeSlots();
  const s = selectAllVisible(createInitialSelectionState(), slots);
  assert.equal(s.selectedIds.length, 6);
  assert.equal(s.allVisibleSelected, true);
  assert.equal(s.someVisibleSelected, false);
  assert.equal(s.anchorId, "s1");
  assert.equal(s.lastClickedId, "s6");
});

test("selectAllVisible handles empty visibleSlots gracefully", () => {
  const s = selectAllVisible(createInitialSelectionState(), []);
  assert.deepEqual(s.selectedIds, []);
  assert.equal(s.allVisibleSelected, false);
  assert.equal(s.visibleCount, 0);
});

test("selectAllVisible preserves previously selected hidden slots", () => {
  const slots = makeSlots();
  const base = {
    ...createInitialSelectionState(),
    selectedIds: ["s6"],
  };
  const visible = slots.slice(0, 2);
  const s = selectAllVisible(base, visible);
  assert.deepEqual(new Set(s.selectedIds), new Set(["s1", "s2", "s6"]));
  assert.equal(s.allVisibleSelected, true);
  assert.equal(s.hiddenSelectedCount, 1);
});

test("clearSelection resets selection and anchors", () => {
  const slots = makeSlots();
  const s = clearSelection(slots);
  assert.deepEqual(s.selectedIds, []);
  assert.equal(s.anchorId, null);
  assert.equal(s.lastClickedId, null);
  assert.equal(s.visibleCount, 6);
  assert.equal(s.allVisibleSelected, false);
});

test("clearSelection defaults visibleSlots to empty array", () => {
  const s = clearSelection();
  assert.deepEqual(s.selectedIds, []);
  assert.equal(s.visibleCount, 0);
});

test("invertVisibleSelection selects all when none are selected", () => {
  const slots = makeSlots();
  const s = invertVisibleSelection(createInitialSelectionState(), slots);
  assert.equal(s.selectedIds.length, 6);
  assert.equal(s.allVisibleSelected, true);
});

test("invertVisibleSelection deselects all when all are selected", () => {
  const slots = makeSlots();
  const all = selectAllVisible(createInitialSelectionState(), slots);
  const s = invertVisibleSelection(all, slots);
  assert.deepEqual(s.selectedIds, []);
  assert.equal(s.anchorId, null);
  assert.equal(s.lastClickedId, null);
});

test("invertVisibleSelection flips partial selection", () => {
  const slots = makeSlots();
  let s = selectRange(createInitialSelectionState(), slots, "s1", "s2");
  s = invertVisibleSelection(s, slots);
  assert.deepEqual(new Set(s.selectedIds), new Set(["s3", "s4", "s5", "s6"]));
  assert.equal(s.someVisibleSelected, true);
});

test("invertVisibleSelection preserves hidden selections", () => {
  const slots = makeSlots();
  const base = {
    ...createInitialSelectionState(),
    selectedIds: ["s1", "s6"],
    anchorId: "s1",
    lastClickedId: "s1",
  };
  const visible = slots.slice(0, 3);
  const s = invertVisibleSelection(base, visible);
  assert.deepEqual(new Set(s.selectedIds), new Set(["s2", "s3", "s6"]));
  assert.equal(s.hiddenSelectedCount, 1);
  assert.equal(s.anchorId, null);
});

test("invertVisibleSelection handles duplicate IDs in visibleSlots without double toggling", () => {
  const slots = makeSlots().slice(0, 2);
  const duped = [slots[0], slots[0], slots[1]];
  const s = invertVisibleSelection(createInitialSelectionState(), duped);
  assert.deepEqual(new Set(s.selectedIds), new Set(["s1", "s2"]));
});

// ============================================================
// 6. pruneSelectionToVisible & reconcileVisibleSlots
// ============================================================

test("pruneSelectionToVisible keeps all IDs when filter includes them", () => {
  const slots = makeSlots();
  const s = selectRange(createInitialSelectionState(), slots, "s1", "s3");
  const pruned = pruneSelectionToVisible(s, slots);
  assert.deepEqual(new Set(pruned.selectedIds), new Set(["s1", "s2", "s3"]));
  assert.equal(pruned.hiddenSelectedCount, 0);
});

test("pruneSelectionToVisible drops hidden IDs when filter narrows list", () => {
  const slots = makeSlots();
  const s = selectRange(createInitialSelectionState(), slots, "s1", "s4");
  const filtered = slots.slice(2, 5); // s3, s4, s5
  const pruned = pruneSelectionToVisible(s, filtered);
  assert.deepEqual(new Set(pruned.selectedIds), new Set(["s3", "s4"]));
  assert.equal(pruned.hiddenSelectedCount, 0);
  assert.equal(pruned.visibleCount, 3);
});

test("pruneSelectionToVisible clears hidden anchorId and preserves visible lastClickedId", () => {
  const slots = makeSlots();
  let s = selectSlot(createInitialSelectionState(), slots, "s1");
  s = selectSlot(s, slots, "s4", { shiftKey: true }); // anchor=s1, last=s4
  const pruned = pruneSelectionToVisible(s, slots.slice(2, 6)); // s3..s6
  assert.equal(pruned.anchorId, null);
  assert.equal(pruned.lastClickedId, "s4");
});

test("pruneSelectionToVisible empties selection when filtered list is empty", () => {
  const slots = makeSlots();
  const s = selectAllVisible(createInitialSelectionState(), slots);
  const pruned = pruneSelectionToVisible(s, []);
  assert.deepEqual(pruned.selectedIds, []);
  assert.equal(pruned.anchorId, null);
  assert.equal(pruned.lastClickedId, null);
  assert.equal(pruned.visibleCount, 0);
});

test("reconcileVisibleSlots updates hiddenSelectedCount without pruning", () => {
  const slots = makeSlots();
  const s = selectRange(createInitialSelectionState(), slots, "s1", "s4");
  const reconciled = reconcileVisibleSlots(s, slots.slice(3, 6)); // s4..s6
  assert.equal(reconciled.selectedIds.length, 4);
  assert.equal(reconciled.hiddenSelectedCount, 3);
  assert.equal(reconciled.someVisibleSelected, true);
  assert.equal(reconciled.allVisibleSelected, false);
});

test("reconcileVisibleSlots sets allVisibleSelected when all visible are in hidden+visible selection", () => {
  const slots = makeSlots();
  const s = selectRange(createInitialSelectionState(), slots, "s1", "s4");
  const reconciled = reconcileVisibleSlots(s, slots.slice(1, 3)); // s2, s3
  assert.equal(reconciled.allVisibleSelected, true);
  assert.equal(reconciled.someVisibleSelected, false);
  assert.equal(reconciled.hiddenSelectedCount, 2);
});

// ============================================================
// 7. Contiguity helpers
// ============================================================

test("areSlotsContiguous returns false for empty selection", () => {
  assert.equal(areSlotsContiguous([], makeSlots()), false);
});

test("areSlotsContiguous returns true for single visible slot", () => {
  const slots = makeSlots();
  assert.equal(areSlotsContiguous([slots[2]], slots), true);
});

test("areSlotsContiguous returns false for single hidden slot", () => {
  const slots = makeSlots();
  assert.equal(areSlotsContiguous([slots[5]], slots.slice(0, 3)), false);
});

test("areSlotsContiguous returns true for adjacent slots", () => {
  const slots = makeSlots();
  assert.equal(areSlotsContiguous([slots[0], slots[1]], slots), true);
});

test("areSlotsContiguous returns true regardless of input order", () => {
  const slots = makeSlots();
  assert.equal(areSlotsContiguous([slots[3], slots[1], slots[2]], slots), true);
});

test("areSlotsContiguous returns false when there is a gap", () => {
  const slots = makeSlots();
  assert.equal(areSlotsContiguous([slots[0], slots[2]], slots), false);
});

test("areSlotsContiguous returns false when a selected slot is missing from visibleSlots", () => {
  const slots = makeSlots();
  assert.equal(areSlotsContiguous([slots[0], slots[1]], slots.slice(1)), false);
});

test("areSlotsContiguous returns false when only duplicate single slot is passed", () => {
  const slots = makeSlots();
  assert.equal(areSlotsContiguous([slots[0], slots[0]], slots), false);
});

test("areSlotTimesContiguous returns false for empty array", () => {
  assert.equal(areSlotTimesContiguous([]), false);
});

test("areSlotTimesContiguous returns true for single slot", () => {
  assert.equal(areSlotTimesContiguous([makeSlots()[0]]), true);
});

test("areSlotTimesContiguous returns true for back-to-back ISO timestamps", () => {
  const slots = makeSlots();
  assert.equal(areSlotTimesContiguous([slots[0], slots[1], slots[2]]), true);
});

test("areSlotTimesContiguous handles unsorted input", () => {
  const slots = makeSlots();
  assert.equal(areSlotTimesContiguous([slots[2], slots[0], slots[1]]), true);
});

test("areSlotTimesContiguous handles equivalent timestamps with different offsets", () => {
  const a = {
    id: "tz1",
    startTime: "2027-01-10T09:00:00Z",
    endTime: "2027-01-10T10:00:00Z",
    groupId: "gA",
    status: "open",
    capacity: 4,
    reservedCount: 0,
  };
  const b = {
    id: "tz2",
    startTime: "2027-01-10T19:00:00+09:00",
    endTime: "2027-01-10T20:00:00+09:00",
    groupId: "gA",
    status: "open",
    capacity: 4,
    reservedCount: 0,
  };
  assert.equal(areSlotTimesContiguous([a, b]), true);
});

test("areSlotTimesContiguous returns false for time gap", () => {
  const slots = makeSlots();
  assert.equal(areSlotTimesContiguous([slots[0], slots[2]]), false);
});

test("areSlotTimesContiguous returns false for overlapping slots", () => {
  const a = {
    id: "o1",
    startTime: "2027-01-10T09:00:00Z",
    endTime: "2027-01-10T10:30:00Z",
    groupId: "gA",
    status: "open",
    capacity: 4,
    reservedCount: 0,
  };
  const b = {
    id: "o2",
    startTime: "2027-01-10T10:00:00Z",
    endTime: "2027-01-10T11:00:00Z",
    groupId: "gA",
    status: "open",
    capacity: 4,
    reservedCount: 0,
  };
  assert.equal(areSlotTimesContiguous([a, b]), false);
});

test("areSlotTimesContiguous falls back to string equality for non-ISO tokens", () => {
  const a = {
    id: "t1",
    startTime: "P1",
    endTime: "P2",
    groupId: "gA",
    status: "open",
    capacity: 4,
    reservedCount: 0,
  };
  const b = {
    id: "t2",
    startTime: "P2",
    endTime: "P3",
    groupId: "gA",
    status: "open",
    capacity: 4,
    reservedCount: 0,
  };
  assert.equal(areSlotTimesContiguous([a, b]), true);
});

// ============================================================
// 8. computeSelectionSummary
// ============================================================

test("computeSelectionSummary returns zeros for empty selection", () => {
  const summary = computeSelectionSummary(makeSlots(), []);
  assert.deepEqual(summary, {
    totalSelected: 0,
    reservedCount: 0,
    openCount: 0,
    lockedCount: 0,
    fullCount: 0,
    cancelledCount: 0,
    totalCapacity: 0,
    totalReservedSeats: 0,
    remainingCapacity: 0,
    distinctGroupCount: 0,
  });
});

test("computeSelectionSummary aggregates all slots accurately", () => {
  const slots = makeSlots();
  const summary = computeSelectionSummary(
    slots,
    slots.map((s) => s.id),
  );
  assert.equal(summary.totalSelected, 6);
  assert.equal(summary.reservedCount, 2); // s3 (3), s5 (6)
  assert.equal(summary.openCount, 2); // s1, s2 (open with 0 reserved)
  assert.equal(summary.lockedCount, 1); // s4
  assert.equal(summary.fullCount, 1); // s5
  assert.equal(summary.cancelledCount, 1); // s6
  assert.equal(summary.totalCapacity, 10 + 10 + 8 + 12 + 6 + 4);
  assert.equal(summary.totalReservedSeats, 9);
  assert.equal(summary.remainingCapacity, 41);
  assert.equal(summary.distinctGroupCount, 2);
});

test("computeSelectionSummary deduplicates duplicate selected IDs", () => {
  const slots = makeSlots();
  const summary = computeSelectionSummary(slots, ["s1", "s1", "s2"]);
  assert.equal(summary.totalSelected, 2);
  assert.equal(summary.totalCapacity, 20);
});

test("computeSelectionSummary ignores unknown selected IDs", () => {
  const slots = makeSlots();
  const summary = computeSelectionSummary(slots, ["s1", "ghost"]);
  assert.equal(summary.totalSelected, 1);
  assert.equal(summary.totalCapacity, 10);
});

test("computeSelectionSummary clamps negative capacity/reserved and overbooking remainingCapacity", () => {
  const weird = [
    {
      id: "w1",
      startTime: "2027-01-10T09:00:00Z",
      endTime: "2027-01-10T10:00:00Z",
      groupId: "gX",
      status: "full",
      capacity: 4,
      reservedCount: 6,
    },
    {
      id: "w2",
      startTime: "2027-01-10T10:00:00Z",
      endTime: "2027-01-10T11:00:00Z",
      groupId: "gX",
      status: "open",
      capacity: -5,
      reservedCount: -1,
    },
  ];
  const summary = computeSelectionSummary(weird, ["w1", "w2"]);
  assert.equal(summary.totalCapacity, 4);
  assert.equal(summary.totalReservedSeats, 6);
  assert.equal(summary.remainingCapacity, 0);
});

// ============================================================
// 9. Eligibility: lock
// ============================================================

test("lock is disabled when nothing is selected", () => {
  const el = computeActionEligibility(makeSlots(), []).lock;
  assert.equal(el.enabled, false);
  assert.equal(el.affectedCount, 0);
  assert.equal(el.skippedCount, 0);
  assert.equal(el.disabledReasons.length, 1);
  assert.match(el.disabledReasons[0], /Select at least one slot to lock/);
});

test("lock is enabled for open slot", () => {
  const el = computeActionEligibility(makeSlots(), ["s1"]).lock;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 1);
  assert.equal(el.skippedCount, 0);
  assert.deepEqual(el.affectedIds, ["s1"]);
});

test("lock is enabled for full slot", () => {
  const el = computeActionEligibility(makeSlots(), ["s5"]).lock;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 1);
  assert.deepEqual(el.affectedIds, ["s5"]);
});

test("lock skips already locked and cancelled slots in mixed selection", () => {
  const el = computeActionEligibility(makeSlots(), ["s1", "s4", "s6"]).lock;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 1);
  assert.equal(el.skippedCount, 2);
  assert.deepEqual(el.affectedIds, ["s1"]);
});

test("lock is disabled with specific reason when all selected are already locked", () => {
  const el = computeActionEligibility(makeSlots(), ["s4"]).lock;
  assert.equal(el.enabled, false);
  assert.equal(el.affectedCount, 0);
  assert.equal(el.skippedCount, 1);
  assert.match(el.disabledReasons[0], /already locked/);
});

test("lock is disabled with specific reason when all selected are cancelled", () => {
  const el = computeActionEligibility(makeSlots(), ["s6"]).lock;
  assert.equal(el.enabled, false);
  assert.match(el.disabledReasons[0], /Cancelled slots cannot be locked/);
});

test("lock is disabled with mixed reason when selection is only locked and cancelled", () => {
  const el = computeActionEligibility(makeSlots(), ["s4", "s6"]).lock;
  assert.equal(el.enabled, false);
  assert.equal(el.skippedCount, 2);
  assert.match(el.disabledReasons[0], /already locked or cancelled/);
});

// ============================================================
// 10. Eligibility: unlock
// ============================================================

test("unlock is disabled when nothing is selected", () => {
  const el = computeActionEligibility(makeSlots(), []).unlock;
  assert.equal(el.enabled, false);
  assert.match(el.disabledReasons[0], /Select at least one slot to unlock/);
});

test("unlock is enabled for locked slot", () => {
  const el = computeActionEligibility(makeSlots(), ["s4"]).unlock;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 1);
  assert.equal(el.skippedCount, 0);
  assert.deepEqual(el.affectedIds, ["s4"]);
});

test("unlock skips non-locked slots in mixed selection", () => {
  const el = computeActionEligibility(makeSlots(), ["s1", "s4", "s5"]).unlock;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 1);
  assert.equal(el.skippedCount, 2);
  assert.deepEqual(el.affectedIds, ["s4"]);
});

test("unlock is disabled when no selected slots are locked", () => {
  const el = computeActionEligibility(makeSlots(), ["s1", "s2", "s6"]).unlock;
  assert.equal(el.enabled, false);
  assert.equal(el.skippedCount, 3);
  assert.match(el.disabledReasons[0], /No selected slots are currently locked/);
});

// ============================================================
// 11. Eligibility: delete
// ============================================================

test("delete is disabled when nothing is selected", () => {
  const el = computeActionEligibility(makeSlots(), []).delete;
  assert.equal(el.enabled, false);
  assert.match(el.disabledReasons[0], /Select at least one slot to delete/);
});

test("delete is enabled for unreserved open slots", () => {
  const el = computeActionEligibility(makeSlots(), ["s1", "s2"]).delete;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 2);
  assert.equal(el.skippedCount, 0);
  assert.deepEqual(el.affectedIds, ["s1", "s2"]);
});

test("delete is enabled for unreserved locked and cancelled slots", () => {
  const el = computeActionEligibility(makeSlots(), ["s4", "s6"]).delete;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 2);
});

test("delete is disabled with singular message when 1 selected slot has active reservations", () => {
  const el = computeActionEligibility(makeSlots(), ["s1", "s3"]).delete;
  assert.equal(el.enabled, false);
  assert.equal(el.affectedCount, 0);
  assert.equal(el.skippedCount, 2);
  assert.match(el.disabledReasons[0], /1 selected slot with active reservations/);
});

test("delete is disabled with plural message when multiple selected slots have active reservations", () => {
  const el = computeActionEligibility(makeSlots(), ["s3", "s5"]).delete;
  assert.equal(el.enabled, false);
  assert.equal(el.affectedCount, 0);
  assert.equal(el.skippedCount, 2);
  assert.match(el.disabledReasons[0], /2 selected slots with active reservations/);
});

// ============================================================
// 12. Eligibility: merge
// ============================================================

test("merge is disabled when nothing is selected", () => {
  const el = computeActionEligibility(makeSlots(), []).merge;
  assert.equal(el.enabled, false);
  assert.match(el.disabledReasons[0], /at least 2 slots to merge/);
});

test("merge is disabled when only 1 slot is selected", () => {
  const el = computeActionEligibility(makeSlots(), ["s1"]).merge;
  assert.equal(el.enabled, false);
  assert.equal(el.skippedCount, 1);
  assert.match(el.disabledReasons[0], /at least 2 slots to merge/);
});

test("merge is enabled for 2 contiguous same-group open unreserved slots", () => {
  const slots = makeSlots();
  const el = computeActionEligibility(slots, ["s1", "s2"], slots).merge;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 2);
  assert.equal(el.skippedCount, 0);
  assert.deepEqual(el.disabledReasons, []);
  assert.deepEqual(el.affectedIds, ["s1", "s2"]);
});

test("merge orders affectedIds chronologically even if selected in reverse", () => {
  const slots = makeSlots();
  const el = computeActionEligibility(slots, ["s2", "s1"], slots).merge;
  assert.equal(el.enabled, true);
  assert.deepEqual(el.affectedIds, ["s1", "s2"]);
});

test("merge works for 3 contiguous same-group open unreserved slots", () => {
  const slots = [
    {
      id: "m1",
      startTime: "2027-01-10T09:00:00Z",
      endTime: "2027-01-10T10:00:00Z",
      groupId: "g1",
      status: "open",
      capacity: 4,
      reservedCount: 0,
    },
    {
      id: "m2",
      startTime: "2027-01-10T10:00:00Z",
      endTime: "2027-01-10T11:00:00Z",
      groupId: "g1",
      status: "open",
      capacity: 4,
      reservedCount: 0,
    },
    {
      id: "m3",
      startTime: "2027-01-10T11:00:00Z",
      endTime: "2027-01-10T12:00:00Z",
      groupId: "g1",
      status: "open",
      capacity: 4,
      reservedCount: 0,
    },
  ];
  const el = computeActionEligibility(slots, ["m3", "m1", "m2"], slots).merge;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 3);
  assert.deepEqual(el.affectedIds, ["m1", "m2", "m3"]);
});

test("merge is disabled when slots belong to different groups", () => {
  const slots = [
    {
      id: "d1",
      startTime: "2027-01-10T09:00:00Z",
      endTime: "2027-01-10T10:00:00Z",
      groupId: "gA",
      status: "open",
      capacity: 4,
      reservedCount: 0,
    },
    {
      id: "d2",
      startTime: "2027-01-10T10:00:00Z",
      endTime: "2027-01-10T11:00:00Z",
      groupId: "gB",
      status: "open",
      capacity: 4,
      reservedCount: 0,
    },
  ];
  const el = computeActionEligibility(slots, ["d1", "d2"], slots).merge;
  assert.equal(el.enabled, false);
  assert.ok(el.disabledReasons.some((r) => /same group/.test(r)));
});

test("merge is disabled when any selected slot has active reservations", () => {
  const slots = makeSlots();
  const el = computeActionEligibility(slots, ["s2", "s3"], slots).merge;
  assert.equal(el.enabled, false);
  assert.ok(el.disabledReasons.some((r) => /active reservations/.test(r)));
});

test("merge is disabled when any selected slot is locked", () => {
  const slots = [
    {
      id: "l1",
      startTime: "2027-01-10T09:00:00Z",
      endTime: "2027-01-10T10:00:00Z",
      groupId: "gA",
      status: "open",
      capacity: 4,
      reservedCount: 0,
    },
    {
      id: "l2",
      startTime: "2027-01-10T10:00:00Z",
      endTime: "2027-01-10T11:00:00Z",
      groupId: "gA",
      status: "locked",
      capacity: 4,
      reservedCount: 0,
    },
  ];
  const el = computeActionEligibility(slots, ["l1", "l2"], slots).merge;
  assert.equal(el.enabled, false);
  assert.ok(el.disabledReasons.some((r) => /Locked slots cannot be merged/.test(r)));
});

test("merge is disabled when any selected slot is cancelled", () => {
  const slots = [
    {
      id: "c1",
      startTime: "2027-01-10T09:00:00Z",
      endTime: "2027-01-10T10:00:00Z",
      groupId: "gA",
      status: "open",
      capacity: 4,
      reservedCount: 0,
    },
    {
      id: "c2",
      startTime: "2027-01-10T10:00:00Z",
      endTime: "2027-01-10T11:00:00Z",
      groupId: "gA",
      status: "cancelled",
      capacity: 4,
      reservedCount: 0,
    },
  ];
  const el = computeActionEligibility(slots, ["c1", "c2"], slots).merge;
  assert.equal(el.enabled, false);
  assert.ok(el.disabledReasons.some((r) => /Cancelled slots cannot be merged/.test(r)));
});

test("merge is disabled when a slot has status full even with zero reservations", () => {
  const slots = [
    {
      id: "f1",
      startTime: "2027-01-10T09:00:00Z",
      endTime: "2027-01-10T10:00:00Z",
      groupId: "gA",
      status: "open",
      capacity: 4,
      reservedCount: 0,
    },
    {
      id: "f2",
      startTime: "2027-01-10T10:00:00Z",
      endTime: "2027-01-10T11:00:00Z",
      groupId: "gA",
      status: "full",
      capacity: 0,
      reservedCount: 0,
    },
  ];
  const el = computeActionEligibility(slots, ["f1", "f2"], slots).merge;
  assert.equal(el.enabled, false);
  assert.ok(el.disabledReasons.some((r) => /Only open, unreserved slots/.test(r)));
});

test("merge is disabled when slots are not visually contiguous", () => {
  const slots = makeSlots();
  // s1 and s2 are adjacent in time, but insert a visual spacer row between them
  const visualOrder = [slots[0], slots[5], slots[1]];
  const el = computeActionEligibility(slots, ["s1", "s2"], visualOrder).merge;
  assert.equal(el.enabled, false);
  assert.ok(el.disabledReasons.some((r) => /contiguous/.test(r)));
});

test("merge is disabled when slots have a time gap even if visually adjacent", () => {
  const slots = makeSlots();
  const visualOrder = [slots[0], slots[2]]; // 09:00-10:00 and 11:00-12:00
  const el = computeActionEligibility(slots, ["s1", "s3"], visualOrder).merge;
  assert.equal(el.enabled, false);
  assert.ok(el.disabledReasons.some((r) => /contiguous/.test(r)));
});

test("merge reports multiple disabled reasons simultaneously", () => {
  const slots = makeSlots();
  const el = computeActionEligibility(slots, ["s1", "s5"], slots).merge;
  assert.equal(el.enabled, false);
  assert.ok(el.disabledReasons.length >= 3);
  assert.ok(el.disabledReasons.some((r) => /same group/.test(r)));
  assert.ok(el.disabledReasons.some((r) => /active reservations/.test(r)));
  assert.ok(el.disabledReasons.some((r) => /contiguous/.test(r)));
});

test("merge falls back to time contiguity when visibleSlots argument is omitted", () => {
  const slots = makeSlots();
  const el = computeActionEligibility(slots, ["s1", "s2"]).merge;
  assert.equal(el.enabled, true);
  assert.deepEqual(el.affectedIds, ["s1", "s2"]);
});

// ============================================================
// 13. Eligibility: adjustCapacity
// ============================================================

test("adjustCapacity is disabled when nothing is selected", () => {
  const el = computeActionEligibility(makeSlots(), []).adjustCapacity;
  assert.equal(el.enabled, false);
  assert.match(el.disabledReasons[0], /Select at least one slot to adjust capacity/);
});

test("adjustCapacity is enabled for open slot", () => {
  const el = computeActionEligibility(makeSlots(), ["s1"]).adjustCapacity;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 1);
  assert.equal(el.skippedCount, 0);
});

test("adjustCapacity is enabled for reserved and full slots", () => {
  const el = computeActionEligibility(makeSlots(), ["s3", "s5"]).adjustCapacity;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 2);
  assert.deepEqual(el.affectedIds, ["s3", "s5"]);
});

test("adjustCapacity is enabled for locked slot", () => {
  const el = computeActionEligibility(makeSlots(), ["s4"]).adjustCapacity;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 1);
});

test("adjustCapacity is disabled when only cancelled slots are selected", () => {
  const el = computeActionEligibility(makeSlots(), ["s6"]).adjustCapacity;
  assert.equal(el.enabled, false);
  assert.equal(el.skippedCount, 1);
  assert.match(el.disabledReasons[0], /Cancelled slots cannot have their capacity adjusted/);
});

test("adjustCapacity skips cancelled slots in mixed selection", () => {
  const el = computeActionEligibility(makeSlots(), ["s1", "s4", "s6"]).adjustCapacity;
  assert.equal(el.enabled, true);
  assert.equal(el.affectedCount, 2);
  assert.equal(el.skippedCount, 1);
  assert.deepEqual(el.affectedIds, ["s1", "s4"]);
});

// ============================================================
// 14. getBulkSelectionSnapshot & end-to-end flows
// ============================================================

test("getBulkSelectionSnapshot returns state, summary, and eligibility together", () => {
  const slots = makeSlots();
  const st = selectRange(createInitialSelectionState(), slots, "s1", "s2");
  const snap = getBulkSelectionSnapshot(st, slots);
  assert.equal(snap.state.selectedIds.length, 2);
  assert.equal(snap.summary.totalSelected, 2);
  assert.equal(snap.summary.totalCapacity, 20);
  assert.equal(snap.eligibility.merge.enabled, true);
  assert.equal(snap.eligibility.lock.enabled, true);
  assert.equal(snap.eligibility.unlock.enabled, false);
  assert.equal(snap.eligibility.delete.enabled, true);
  assert.equal(snap.eligibility.adjustCapacity.enabled, true);
});

test("getBulkSelectionSnapshot accounts for hidden selected slots when allSlots is passed", () => {
  const slots = makeSlots();
  const st = selectRange(createInitialSelectionState(), slots, "s1", "s3");
  const visible = slots.slice(2, 6); // s3..s6
  const snap = getBulkSelectionSnapshot(st, visible, slots);
  assert.equal(snap.state.hiddenSelectedCount, 2);
  assert.equal(snap.summary.totalSelected, 3);
  assert.equal(snap.summary.reservedCount, 1);
  assert.equal(snap.eligibility.delete.enabled, false);
});

test("end-to-end: select all, filter, prune, then verify updated eligibility", () => {
  const slots = makeSlots();
  let st = selectAllVisible(createInitialSelectionState(), slots);
  assert.equal(computeActionEligibility(slots, st.selectedIds, slots).delete.enabled, false);

  const openUnreservedOnly = slots.filter((s) => s.status === "open" && s.reservedCount === 0);
  st = pruneSelectionToVisible(st, openUnreservedOnly);
  const el = computeActionEligibility(slots, st.selectedIds, openUnreservedOnly);
  assert.equal(st.selectedIds.length, 2);
  assert.equal(el.delete.enabled, true);
  assert.equal(el.merge.enabled, true);
  assert.equal(el.lock.enabled, true);
  assert.equal(el.unlock.enabled, false);
});

test("end-to-end: shift-select across reserved slot disables delete and merge", () => {
  const slots = makeSlots();
  let st = selectSlot(createInitialSelectionState(), slots, "s1");
  st = selectSlot(st, slots, "s3", { shiftKey: true });
  const snap = getBulkSelectionSnapshot(st, slots);
  assert.equal(snap.summary.totalSelected, 3);
  assert.equal(snap.summary.reservedCount, 1);
  assert.equal(snap.eligibility.delete.enabled, false);
  assert.equal(snap.eligibility.merge.enabled, false);
  assert.equal(snap.eligibility.lock.enabled, true);
  assert.equal(snap.eligibility.lock.affectedCount, 3);
});

test("all 5 actions are always present on computeActionEligibility output", () => {
  const map = computeActionEligibility(makeSlots(), ["s1"]);
  for (const action of BULK_SLOT_ACTIONS) {
    assert.ok(action in map);
    assert.equal(map[action].action, action);
  }
});

test("no disabled action reports positive affectedCount", () => {
  const slots = makeSlots();
  const cases = [
    [],
    ["s1"],
    ["s3"],
    ["s4"],
    ["s5"],
    ["s6"],
    ["s1", "s3"],
    ["s4", "s6"],
    slots.map((s) => s.id),
  ];
  for (const ids of cases) {
    const map = computeActionEligibility(slots, ids, slots);
    for (const action of BULK_SLOT_ACTIONS) {
      if (!map[action].enabled) {
        assert.equal(map[action].affectedCount, 0);
        assert.ok(map[action].disabledReasons.length > 0);
      } else {
        assert.ok(map[action].affectedCount > 0);
        assert.deepEqual(map[action].disabledReasons, []);
      }
    }
  }
});
