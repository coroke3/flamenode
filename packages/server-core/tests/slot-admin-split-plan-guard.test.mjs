import test from "node:test";
import assert from "node:assert/strict";
import {
  SLOT_ADMIN_SPLIT_MIN_PARTS,
  SLOT_ADMIN_SPLIT_MAX_PARTS,
  SLOT_ADMIN_SPLIT_MAX_LABEL_LENGTH,
  SLOT_ADMIN_SPLIT_DEFAULT_MAX_EVENT_SLOTS,
  SLOT_ADMIN_SPLIT_MAX_CAPACITY,
  SLOT_ADMIN_SPLIT_MAX_DURATION_SECONDS,
  SLOT_ADMIN_SPLIT_ERROR_CODES,
  SlotAdminSplitPlanError,
  validateSplitPartSpecs,
  planSlotAdminSplit,
  evaluateSlotAdminSplitPlan,
  assertSlotAdminSplitAllowed,
} from "../src/slot/slot-admin-split-plan-guard.ts";

function makeBaseParent(overrides = {}) {
  return {
    slotId: "slot-parent-1",
    eventId: "event-2026-01",
    capacity: 10,
    durationSeconds: 3600,
    orderIndex: 3,
    status: "active",
    ...overrides,
  };
}

function makeBaseParts(overrides = {}) {
  return [
    { label: "Part A", capacity: 6, durationSeconds: 2000, ...overrides.a },
    { label: "Part B", capacity: 4, durationSeconds: 1600, ...overrides.b },
  ];
}

// --- 1. Constants ---

test("01: exports expected numeric default bounds", () => {
  assert.equal(SLOT_ADMIN_SPLIT_MIN_PARTS, 2);
  assert.equal(SLOT_ADMIN_SPLIT_MAX_PARTS, 16);
  assert.equal(SLOT_ADMIN_SPLIT_MAX_LABEL_LENGTH, 120);
  assert.equal(SLOT_ADMIN_SPLIT_DEFAULT_MAX_EVENT_SLOTS, 200);
  assert.equal(SLOT_ADMIN_SPLIT_MAX_CAPACITY, 10_000);
  assert.equal(SLOT_ADMIN_SPLIT_MAX_DURATION_SECONDS, 86_400);
});

test("02: SLOT_ADMIN_SPLIT_ERROR_CODES is frozen and contains required codes", () => {
  assert.equal(Object.isFrozen(SLOT_ADMIN_SPLIT_ERROR_CODES), true);
  assert.equal(SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_ARCHIVED, "PARENT_ARCHIVED");
  assert.equal(SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_LOCKED, "PARENT_LOCKED");
  assert.equal(
    SLOT_ADMIN_SPLIT_ERROR_CODES.CAPACITY_CONSERVATION_MISMATCH,
    "CAPACITY_CONSERVATION_MISMATCH",
  );
  assert.equal(SLOT_ADMIN_SPLIT_ERROR_CODES.EVENT_SLOT_CAP_EXCEEDED, "EVENT_SLOT_CAP_EXCEEDED");
  assert.equal(SLOT_ADMIN_SPLIT_ERROR_CODES.ORPHANED_ACTIVE_ITEM, "ORPHANED_ACTIVE_ITEM");
  assert.equal(SLOT_ADMIN_SPLIT_ERROR_CODES.CHILD_CAPACITY_EXCEEDED, "CHILD_CAPACITY_EXCEEDED");
});

// --- 2. validateSplitPartSpecs happy paths ---

test("03: validateSplitPartSpecs accepts minimal 2-part split without durations", () => {
  const res = validateSplitPartSpecs([
    { label: "Alpha", capacity: 5 },
    { label: "Beta", capacity: 5 },
  ]);
  assert.equal(res.partCount, 2);
  assert.equal(res.totalCapacity, 10);
  assert.equal(res.totalDurationSeconds, null);
  assert.equal(res.parts[0].partKey, "part-1");
  assert.equal(res.parts[1].partKey, "part-2");
  assert.equal(res.parts[0].orderIndex, 0);
  assert.equal(res.parts[1].orderIndex, 1);
});

test("04: validateSplitPartSpecs accepts max 16 parts", () => {
  const parts = Array.from({ length: 16 }, (_, i) => ({
    label: `Part ${i + 1}`,
    capacity: 2,
  }));
  const res = validateSplitPartSpecs(parts, { expectedParentCapacity: 32 });
  assert.equal(res.partCount, 16);
  assert.equal(res.totalCapacity, 32);
  assert.equal(res.parts[15].partKey, "part-16");
});

test("05: validateSplitPartSpecs trims labels and partKeys", () => {
  const res = validateSplitPartSpecs([
    { label: "  First Half  ", partKey: "  first  ", capacity: 3 },
    { label: "\tSecond Half\t", partKey: " second ", capacity: 7 },
  ]);
  assert.equal(res.parts[0].label, "First Half");
  assert.equal(res.parts[0].partKey, "first");
  assert.equal(res.parts[1].label, "Second Half");
  assert.equal(res.parts[1].partKey, "second");
});

test("06: validateSplitPartSpecs computes totalDurationSeconds when provided for all parts", () => {
  const res = validateSplitPartSpecs(makeBaseParts(), {
    expectedParentCapacity: 10,
    expectedParentDurationSeconds: 3600,
  });
  assert.equal(res.totalCapacity, 10);
  assert.equal(res.totalDurationSeconds, 3600);
});

test("07: validateSplitPartSpecs respects baseOrderIndex option", () => {
  const res = validateSplitPartSpecs(
    [
      { label: "A", capacity: 1 },
      { label: "B", capacity: 1 },
    ],
    { baseOrderIndex: 10 },
  );
  assert.equal(res.parts[0].orderIndex, 10);
  assert.equal(res.parts[1].orderIndex, 11);
});

test("08: validateSplitPartSpecs preserves explicit part orderIndex", () => {
  const res = validateSplitPartSpecs([
    { label: "A", capacity: 1, orderIndex: 42 },
    { label: "B", capacity: 1, orderIndex: 7 },
  ]);
  assert.equal(res.parts[0].orderIndex, 42);
  assert.equal(res.parts[1].orderIndex, 7);
});

test("09: validateSplitPartSpecs allows label at exact maxLabelLength", () => {
  const label = "x".repeat(SLOT_ADMIN_SPLIT_MAX_LABEL_LENGTH);
  const res = validateSplitPartSpecs([
    { label, capacity: 1 },
    { label: "Short", capacity: 1 },
  ]);
  assert.equal(res.parts[0].label.length, SLOT_ADMIN_SPLIT_MAX_LABEL_LENGTH);
});

// --- 3. Part count bounds & options validation ---

test("10: rejects empty parts array", () => {
  assert.throws(
    () => validateSplitPartSpecs([]),
    (err) =>
      err instanceof SlotAdminSplitPlanError &&
      err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PART_COUNT_OUT_OF_RANGE,
  );
});

test("11: rejects single part (below min 2)", () => {
  assert.throws(
    () => validateSplitPartSpecs([{ label: "Only", capacity: 5 }]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PART_COUNT_OUT_OF_RANGE,
  );
});

test("12: rejects 17 parts (above max 16)", () => {
  const parts = Array.from({ length: 17 }, (_, i) => ({
    label: `P${i}`,
    capacity: 1,
  }));
  assert.throws(
    () => validateSplitPartSpecs(parts),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PART_COUNT_OUT_OF_RANGE,
  );
});

test("13: enforces custom minParts and maxParts", () => {
  const parts = [
    { label: "A", capacity: 1 },
    { label: "B", capacity: 1 },
  ];
  assert.throws(
    () => validateSplitPartSpecs(parts, { minParts: 3 }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PART_COUNT_OUT_OF_RANGE,
  );
  const threeParts = [
    { label: "A", capacity: 1 },
    { label: "B", capacity: 1 },
    { label: "C", capacity: 1 },
  ];
  assert.throws(
    () => validateSplitPartSpecs(threeParts, { maxParts: 2 }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PART_COUNT_OUT_OF_RANGE,
  );
});

test("14: rejects invalid options minParts < 2 or maxParts < minParts", () => {
  const parts = makeBaseParts();
  assert.throws(
    () => validateSplitPartSpecs(parts, { minParts: 1 }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => validateSplitPartSpecs(parts, { minParts: 5, maxParts: 3 }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT,
  );
});

test("15: rejects non-array parts input", () => {
  assert.throws(
    () => validateSplitPartSpecs(null),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_SPECS,
  );
  assert.throws(
    () => validateSplitPartSpecs({ 0: { label: "A", capacity: 1 } }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_SPECS,
  );
});

test("16: rejects non-plain options input", () => {
  assert.throws(
    () => validateSplitPartSpecs(makeBaseParts(), []),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT,
  );
});

test("17: rejects negative baseOrderIndex", () => {
  assert.throws(
    () => validateSplitPartSpecs(makeBaseParts(), { baseOrderIndex: -1 }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT,
  );
});

test("18: rejects non-object element in parts", () => {
  assert.throws(
    () => validateSplitPartSpecs([{ label: "A", capacity: 1 }, null]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_SPECS,
  );
});

// --- 4. Label & key validation ---

test("19: rejects empty label", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "", capacity: 5 },
        { label: "B", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_LABEL,
  );
});

test("20: rejects whitespace-only label", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "   \n\t  ", capacity: 5 },
        { label: "B", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_LABEL,
  );
});

test("21: rejects non-string label", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: 123, capacity: 5 },
        { label: "B", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_LABEL,
  );
});

test("22: rejects label exceeding maxLabelLength", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "a".repeat(SLOT_ADMIN_SPLIT_MAX_LABEL_LENGTH + 1), capacity: 5 },
        { label: "B", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_LABEL,
  );
});

test("23: rejects label containing control characters", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "Part\u0000A", capacity: 5 },
        { label: "B", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_LABEL,
  );
});

test("24: rejects duplicate labels case-insensitively after trimming", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "  Main Stage ", capacity: 5 },
        { label: "main stage", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.DUPLICATE_PART_LABEL,
  );
});

test("25: rejects empty or forbidden partKey", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "A", partKey: "   ", capacity: 5 },
        { label: "B", partKey: "ok", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_KEY,
  );
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "A", partKey: "__proto__", capacity: 5 },
        { label: "B", partKey: "ok", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_KEY,
  );
});

test("26: rejects duplicate partKey case-insensitively", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "A", partKey: "alpha", capacity: 5 },
        { label: "B", partKey: "ALPHA", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.DUPLICATE_PART_KEY,
  );
});

// --- 5. Capacity & duration validation & conservation ---

test("27: rejects zero capacity", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "A", capacity: 0 },
        { label: "B", capacity: 10 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_CAPACITY,
  );
});

test("28: rejects negative capacity", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "A", capacity: -2 },
        { label: "B", capacity: 12 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_CAPACITY,
  );
});

test("29: rejects fractional/NaN/Infinity capacity", () => {
  for (const bad of [2.5, Number.NaN, Number.POSITIVE_INFINITY, "5"]) {
    assert.throws(
      () =>
        validateSplitPartSpecs([
          { label: "A", capacity: bad },
          { label: "B", capacity: 5 },
        ]),
      (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_CAPACITY,
    );
  }
});

test("30: rejects capacity above SLOT_ADMIN_SPLIT_MAX_CAPACITY", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "A", capacity: SLOT_ADMIN_SPLIT_MAX_CAPACITY + 1 },
        { label: "B", capacity: 1 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_CAPACITY,
  );
});

test("31: rejects capacity conservation mismatch (sum too low)", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs(
        [
          { label: "A", capacity: 4 },
          { label: "B", capacity: 5 },
        ],
        { expectedParentCapacity: 10 },
      ),
    (err) =>
      err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.CAPACITY_CONSERVATION_MISMATCH &&
      err.details.totalCapacity === 9 &&
      err.details.expectedParentCapacity === 10,
  );
});

test("32: rejects capacity conservation mismatch (sum too high)", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs(
        [
          { label: "A", capacity: 6 },
          { label: "B", capacity: 5 },
        ],
        { expectedParentCapacity: 10 },
      ),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.CAPACITY_CONSERVATION_MISMATCH,
  );
});

test("33: rejects partial durationSeconds (only some parts specify it)", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "A", capacity: 5, durationSeconds: 1800 },
        { label: "B", capacity: 5 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_DURATION,
  );
});

test("34: rejects invalid durationSeconds (zero/negative/float/over max)", () => {
  for (const bad of [0, -10, 10.5, SLOT_ADMIN_SPLIT_MAX_DURATION_SECONDS + 1]) {
    assert.throws(
      () =>
        validateSplitPartSpecs([
          { label: "A", capacity: 5, durationSeconds: bad },
          { label: "B", capacity: 5, durationSeconds: 100 },
        ]),
      (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_DURATION,
    );
  }
});

test("35: rejects duration conservation mismatch", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs(
        [
          { label: "A", capacity: 5, durationSeconds: 1000 },
          { label: "B", capacity: 5, durationSeconds: 2000 },
        ],
        { expectedParentCapacity: 10, expectedParentDurationSeconds: 3600 },
      ),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.DURATION_CONSERVATION_MISMATCH,
  );
});

test("36: rejects negative part orderIndex", () => {
  assert.throws(
    () =>
      validateSplitPartSpecs([
        { label: "A", capacity: 5, orderIndex: -1 },
        { label: "B", capacity: 5, orderIndex: 1 },
      ]),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PART_SPECS,
  );
});

// --- 6. planSlotAdminSplit happy paths ---

test("37: plans split with no existing items", () => {
  const plan = planSlotAdminSplit({
    parentSlot: makeBaseParent(),
    parts: makeBaseParts(),
    currentEventSlotCount: 10,
    maxEventSlots: 50,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.parentSlotId, "slot-parent-1");
  assert.equal(plan.eventId, "event-2026-01");
  assert.equal(plan.totalParts, 2);
  assert.equal(plan.totalCapacity, 10);
  assert.equal(plan.totalDurationSeconds, 3600);
  assert.equal(plan.currentEventSlotCount, 10);
  assert.equal(plan.resultingEventSlotCount, 11);
  assert.equal(plan.maxEventSlots, 50);
  assert.equal(plan.activeItemCount, 0);
  assert.equal(plan.assignedItemCount, 0);
  assert.deepEqual(plan.ignoredInactiveItemIds, []);
  assert.deepEqual(plan.reassignments, []);
  assert.equal(plan.children[0].orderIndex, 3);
  assert.equal(plan.children[1].orderIndex, 4);
  assert.equal(plan.children[0].remainingCapacity, 6);
  assert.equal(plan.children[1].remainingCapacity, 4);
});

test("38: plans split reassigning active reservations and submitted videos by partKey and index", () => {
  const plan = planSlotAdminSplit({
    parentSlot: makeBaseParent(),
    parts: [
      { label: "Morning", partKey: "morning", capacity: 6, durationSeconds: 2000 },
      { label: "Afternoon", partKey: "afternoon", capacity: 4, durationSeconds: 1600 },
    ],
    currentEventSlotCount: 5,
    existingItems: [
      { id: "res-1", kind: "reservation", status: "active" },
      { id: "vid-1", kind: "video", status: "submitted" },
      { id: "res-2", kind: "reservation" },
      { id: "res-old", kind: "reservation", status: "cancelled" },
      { id: "vid-old", kind: "video", status: "withdrawn" },
    ],
    assignments: {
      "res-1": "MORNING",
      "vid-1": 0,
      "res-2": "afternoon",
    },
  });
  assert.equal(plan.activeItemCount, 3);
  assert.equal(plan.assignedItemCount, 3);
  assert.deepEqual(plan.ignoredInactiveItemIds, ["res-old", "vid-old"]);
  assert.deepEqual(plan.children[0].assignedItemIds, ["res-1", "vid-1"]);
  assert.equal(plan.children[0].assignedCount, 2);
  assert.equal(plan.children[0].remainingCapacity, 4);
  assert.deepEqual(plan.children[1].assignedItemIds, ["res-2"]);
  assert.equal(plan.children[1].assignedCount, 1);
  assert.equal(plan.children[1].remainingCapacity, 3);
  assert.equal(plan.reassignments.length, 3);
  assert.equal(plan.reassignments[0].itemId, "res-1");
  assert.equal(plan.reassignments[1].itemId, "res-2");
  assert.equal(plan.reassignments[2].itemId, "vid-1");
});

test("39: allows child part to be filled to exact capacity", () => {
  const plan = planSlotAdminSplit({
    parentSlot: makeBaseParent({ capacity: 3, durationSeconds: 300 }),
    parts: [
      { label: "A", partKey: "a", capacity: 2, durationSeconds: 200 },
      { label: "B", partKey: "b", capacity: 1, durationSeconds: 100 },
    ],
    currentEventSlotCount: 1,
    existingItems: [
      { id: "i1", kind: "reservation" },
      { id: "i2", kind: "video" },
      { id: "i3", kind: "reservation" },
    ],
    assignments: { i1: "a", i2: "a", i3: "b" },
  });
  assert.equal(plan.children[0].remainingCapacity, 0);
  assert.equal(plan.children[1].remainingCapacity, 0);
});

test("40: allows opting out of duration conservation", () => {
  const plan = planSlotAdminSplit({
    parentSlot: makeBaseParent({ durationSeconds: 3600 }),
    parts: [
      { label: "A", capacity: 5 },
      { label: "B", capacity: 5 },
    ],
    currentEventSlotCount: 2,
    requireDurationConservation: false,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.totalDurationSeconds, null);
});

test("41: allows resultingEventSlotCount equal to exact maxEventSlots", () => {
  const plan = planSlotAdminSplit({
    parentSlot: makeBaseParent(),
    parts: [
      { label: "A", capacity: 5, durationSeconds: 1800 },
      { label: "B", capacity: 5, durationSeconds: 1800 },
    ],
    currentEventSlotCount: 9,
    maxEventSlots: 10,
  });
  assert.equal(plan.resultingEventSlotCount, 10);
  assert.equal(plan.maxEventSlots, 10);
});

test("42: treats rejected, deleted, canceled, archived items as inactive", () => {
  const plan = planSlotAdminSplit({
    parentSlot: makeBaseParent(),
    parts: makeBaseParts(),
    currentEventSlotCount: 2,
    existingItems: [
      { id: "i-rejected", kind: "video", status: "rejected" },
      { id: "i-deleted", kind: "reservation", status: "deleted" },
      { id: "i-canceled", kind: "reservation", status: "canceled" },
      { id: "i-archived", kind: "video", status: "ARCHIVED" },
    ],
  });
  assert.equal(plan.activeItemCount, 0);
  assert.deepEqual(plan.ignoredInactiveItemIds, [
    "i-archived",
    "i-canceled",
    "i-deleted",
    "i-rejected",
  ]);
});

// --- 7. Parent slot rejection ---

test("43: rejects archived parent via boolean flag", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ archived: true }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_ARCHIVED,
  );
});

test("44: rejects archived parent via status string", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ status: " Archived " }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_ARCHIVED,
  );
});

test("45: rejects locked parent via boolean flag", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ locked: true }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_LOCKED,
  );
});

test("46: rejects locked parent via status string", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ status: "LOCKED" }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_LOCKED,
  );
});

test("47: rejects non-splittable parent", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ splittable: false }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_NOT_SPLITTABLE,
  );
});

test("48: rejects malformed parentSlot", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: null,
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
  );
});

test("49: rejects invalid parent slotId or eventId", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ slotId: "  " }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
  );
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ eventId: "__proto__" }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
  );
});

test("50: rejects non-boolean archived/locked/splittable flags", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ archived: "true" }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
  );
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ locked: 1 }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
  );
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ splittable: 0 }),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_PARENT_SLOT,
  );
});

// --- 8. Event slot cap enforcement ---

test("51: rejects split exceeding maxEventSlots", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 10,
        maxEventSlots: 10,
      }),
    (err) =>
      err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.EVENT_SLOT_CAP_EXCEEDED &&
      err.details.resultingEventSlotCount === 11 &&
      err.details.maxEventSlots === 10,
  );
});

test("52: enforces default maxEventSlots of 200", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 200,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.EVENT_SLOT_CAP_EXCEEDED,
  );
});

test("53: rejects invalid currentEventSlotCount or maxEventSlots", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 0,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EVENT_SLOT_LIMIT,
  );
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 2,
        maxEventSlots: -5,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EVENT_SLOT_LIMIT,
  );
});

// --- 9. Existing items & assignments validation ---

test("54: rejects orphaned active item", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: [
          { id: "r1", kind: "reservation" },
          { id: "v1", kind: "video" },
        ],
        assignments: { r1: "part-1" },
      }),
    (err) =>
      err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.ORPHANED_ACTIVE_ITEM &&
      err.details.orphanedItemIds[0] === "v1",
  );
});

test("55: reports multiple orphaned active items in sorted order", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: [
          { id: "z-item", kind: "video" },
          { id: "a-item", kind: "reservation" },
        ],
      }),
    (err) =>
      err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.ORPHANED_ACTIVE_ITEM &&
      err.details.orphanedItemIds.join(",") === "a-item,z-item",
  );
});

test("56: rejects child capacity overflow", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent({ capacity: 4, durationSeconds: 400 }),
        parts: [
          { label: "Small", partKey: "small", capacity: 1, durationSeconds: 100 },
          { label: "Large", partKey: "large", capacity: 3, durationSeconds: 300 },
        ],
        currentEventSlotCount: 5,
        existingItems: [
          { id: "r1", kind: "reservation" },
          { id: "r2", kind: "reservation" },
        ],
        assignments: { r1: "small", r2: "small" },
      }),
    (err) =>
      err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.CHILD_CAPACITY_EXCEEDED &&
      err.details.partKey === "small" &&
      err.details.assignedCount === 2 &&
      err.details.capacity === 1,
  );
});

test("57: rejects assignment referencing unknown item id", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: [],
        assignments: { ghost: "part-1" },
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.UNKNOWN_ASSIGNMENT_ITEM,
  );
});

test("58: rejects assignment referencing inactive item id", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: [{ id: "old", kind: "reservation", status: "cancelled" }],
        assignments: { old: "part-1" },
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INACTIVE_ASSIGNMENT_ITEM,
  );
});

test("59: rejects invalid target partKey and out-of-range numeric target index", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: [{ id: "r1", kind: "reservation" }],
        assignments: { r1: "nonexistent" },
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_ASSIGNMENT_TARGET,
  );
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: [{ id: "r1", kind: "reservation" }],
        assignments: { r1: 2 },
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_ASSIGNMENT_TARGET,
  );
});

test("60: rejects duplicate existing item ids", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: [
          { id: "dup", kind: "reservation" },
          { id: "dup", kind: "video" },
        ],
        assignments: { dup: "part-1" },
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.DUPLICATE_ITEM_ID,
  );
});

test("61: rejects invalid existing item kind and non-array existingItems", () => {
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: [{ id: "x1", kind: "other" }],
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EXISTING_ITEMS,
  );
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: "invalid",
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_EXISTING_ITEMS,
  );
});

test("62: rejects non-plain assignments object and non-plain plan input", () => {
  assert.throws(
    () => planSlotAdminSplit(null),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        assignments: [],
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_ASSIGNMENTS,
  );
});

test("63: rejects forbidden prototype keys in assignments", () => {
  const assignments = Object.create(null);
  assignments["__proto__"] = "part-1";
  assert.throws(
    () =>
      planSlotAdminSplit({
        parentSlot: makeBaseParent(),
        parts: makeBaseParts(),
        currentEventSlotCount: 5,
        existingItems: [],
        assignments,
      }),
    (err) => err.code === SLOT_ADMIN_SPLIT_ERROR_CODES.INVALID_ASSIGNMENTS,
  );
});

// --- 10. evaluateSlotAdminSplitPlan & assertSlotAdminSplitAllowed ---

test("64: evaluateSlotAdminSplitPlan returns allowed:true with plan on valid input", () => {
  const ev = evaluateSlotAdminSplitPlan({
    parentSlot: makeBaseParent(),
    parts: makeBaseParts(),
    currentEventSlotCount: 4,
  });
  assert.equal(ev.allowed, true);
  assert.equal(ev.code, "OK");
  assert.deepEqual(ev.issues, []);
  assert.equal(ev.plan.parentSlotId, "slot-parent-1");
});

test("65: evaluateSlotAdminSplitPlan returns allowed:false without throwing on invalid input", () => {
  const ev = evaluateSlotAdminSplitPlan({
    parentSlot: makeBaseParent({ locked: true }),
    parts: makeBaseParts(),
    currentEventSlotCount: 4,
  });
  assert.equal(ev.allowed, false);
  assert.equal(ev.code, SLOT_ADMIN_SPLIT_ERROR_CODES.PARENT_LOCKED);
  assert.equal(ev.plan, null);
  assert.equal(ev.issues.length, 1);
  assert.equal(Object.isFrozen(ev), true);
  assert.equal(Object.isFrozen(ev.issues), true);
  assert.equal(Object.isFrozen(ev.issues[0]), true);
});

test("66: assertSlotAdminSplitAllowed returns plan on valid input and throws on invalid", () => {
  const plan = assertSlotAdminSplitAllowed({
    parentSlot: makeBaseParent(),
    parts: makeBaseParts(),
    currentEventSlotCount: 4,
  });
  assert.equal(plan.ok, true);
  assert.throws(
    () =>
      assertSlotAdminSplitAllowed({
        parentSlot: makeBaseParent({ archived: true }),
        parts: makeBaseParts(),
        currentEventSlotCount: 4,
      }),
    SlotAdminSplitPlanError,
  );
});

// --- 11. Determinism & deep immutability ---

test("67: produces byte-identical output regardless of input item/assignment order", () => {
  const a = planSlotAdminSplit({
    parentSlot: makeBaseParent(),
    parts: makeBaseParts(),
    currentEventSlotCount: 5,
    existingItems: [
      { id: "v-2", kind: "video" },
      { id: "r-1", kind: "reservation" },
      { id: "i-z", kind: "video", status: "cancelled" },
      { id: "i-a", kind: "reservation", status: "withdrawn" },
    ],
    assignments: { "v-2": "part-1", "r-1": "part-2" },
  });
  const b = planSlotAdminSplit({
    parentSlot: makeBaseParent(),
    parts: makeBaseParts(),
    currentEventSlotCount: 5,
    existingItems: [
      { id: "i-a", kind: "reservation", status: "withdrawn" },
      { id: "r-1", kind: "reservation" },
      { id: "i-z", kind: "video", status: "cancelled" },
      { id: "v-2", kind: "video" },
    ],
    assignments: { "r-1": "part-2", "v-2": "part-1" },
  });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test("68: deeply freezes plan output and nested arrays/objects", () => {
  const plan = planSlotAdminSplit({
    parentSlot: makeBaseParent(),
    parts: makeBaseParts(),
    currentEventSlotCount: 5,
    existingItems: [{ id: "r-1", kind: "reservation" }],
    assignments: { "r-1": "part-1" },
  });
  assert.equal(Object.isFrozen(plan), true);
  assert.equal(Object.isFrozen(plan.children), true);
  assert.equal(Object.isFrozen(plan.children[0]), true);
  assert.equal(Object.isFrozen(plan.children[0].assignedItemIds), true);
  assert.equal(Object.isFrozen(plan.reassignments), true);
  assert.equal(Object.isFrozen(plan.reassignments[0]), true);
  assert.equal(Object.isFrozen(plan.ignoredInactiveItemIds), true);
});

test("69: does not mutate caller input objects or arrays", () => {
  const input = {
    parentSlot: makeBaseParent(),
    parts: [
      { label: "  Part A  ", capacity: 6, durationSeconds: 2000 },
      { label: "  Part B  ", capacity: 4, durationSeconds: 1600 },
    ],
    currentEventSlotCount: 5,
    existingItems: [{ id: "r-1", kind: "reservation" }],
    assignments: { "r-1": "part-1" },
  };
  const before = JSON.stringify(input);
  planSlotAdminSplit(input);
  assert.equal(JSON.stringify(input), before);
});

test("70: SlotAdminSplitPlanError deeply freezes issues and details", () => {
  let caught;
  try {
    planSlotAdminSplit({
      parentSlot: makeBaseParent(),
      parts: [
        { label: "A", capacity: 1, durationSeconds: 1800 },
        { label: "B", capacity: 2, durationSeconds: 1800 },
      ],
      currentEventSlotCount: 5,
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof SlotAdminSplitPlanError);
  assert.equal(caught.name, "SlotAdminSplitPlanError");
  assert.equal(Object.isFrozen(caught.issues), true);
  assert.equal(Object.isFrozen(caught.issues[0]), true);
  assert.equal(Object.isFrozen(caught.details), true);
});
