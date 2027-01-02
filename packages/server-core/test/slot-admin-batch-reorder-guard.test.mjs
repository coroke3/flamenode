import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_CONTIGUOUS_START,
  DEFAULT_GAP_START,
  DEFAULT_GAP_STEP,
  DEFAULT_LOCKED_STATUSES,
  DEFAULT_MAX_BATCH_SLOTS,
  DEFAULT_MAX_D1_WRITES,
  MAX_SAFE_SORT_ORDER,
  applyRollbackMap,
  applySlotSortOrderUpdates,
  buildRollbackMap,
  computeTargetSortOrder,
  isSlotLocked,
  needsSortOrderCompaction,
  normalizeSortOrderOptions,
  planSlotBatchReorder,
  planSortOrderCompaction,
  sortSlotsByCurrentOrder,
  summarizeBatchReorder,
  validateSlotPermutation,
  verifyRollbackIntegrity,
} from '../src/slot/slot-admin-batch-reorder-guard.ts';

function makeSlots(eventId, count, step = 10, start = 10) {
  return Array.from({ length: count }, (_, i) => ({
    id: `slot-${i + 1}`,
    eventId,
    sortOrder: start + i * step,
  }));
}

// --- Constants ---

test('constants have expected safe defaults', () => {
  assert.equal(DEFAULT_CONTIGUOUS_START, 0);
  assert.equal(DEFAULT_GAP_START, 10);
  assert.equal(DEFAULT_GAP_STEP, 10);
  assert.equal(DEFAULT_MAX_BATCH_SLOTS, 500);
  assert.equal(DEFAULT_MAX_D1_WRITES, 100);
  assert.equal(MAX_SAFE_SORT_ORDER, 1_000_000);
});

test('DEFAULT_LOCKED_STATUSES is frozen and contains expected statuses', () => {
  assert.equal(Object.isFrozen(DEFAULT_LOCKED_STATUSES), true);
  assert.deepEqual([...DEFAULT_LOCKED_STATUSES], ['published', 'locked', 'archived', 'finalized']);
});

// --- isSlotLocked ---

test('isSlotLocked returns false for unlocked draft slot', () => {
  assert.equal(isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10, status: 'draft' }), false);
});

test('isSlotLocked returns false when no lock flags or status are present', () => {
  assert.equal(isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10 }), false);
});

test('isSlotLocked returns true when locked is true', () => {
  assert.equal(isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10, locked: true }), true);
});

test('isSlotLocked returns true when published is true by default', () => {
  assert.equal(isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10, published: true }), true);
});

test('isSlotLocked returns false when published is true and lockPublished is false', () => {
  assert.equal(
    isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10, published: true }, { lockPublished: false }),
    false,
  );
});

test('isSlotLocked still locks explicit locked:true even when lockPublished is false', () => {
  assert.equal(
    isSlotLocked(
      { id: 's1', eventId: 'e1', sortOrder: 10, locked: true, published: true },
      { lockPublished: false },
    ),
    true,
  );
});

test('isSlotLocked matches status case-insensitively with trimming', () => {
  assert.equal(isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10, status: '  Published ' }), true);
  assert.equal(isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10, status: 'LOCKED' }), true);
  assert.equal(isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10, status: 'Archived' }), true);
  assert.equal(isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10, status: 'FINALIZED' }), true);
});

test('isSlotLocked supports custom lockedStatuses list', () => {
  const slot = { id: 's1', eventId: 'e1', sortOrder: 10, status: 'frozen' };
  assert.equal(isSlotLocked(slot), false);
  assert.equal(isSlotLocked(slot, { lockedStatuses: ['frozen'] }), true);
});

test('isSlotLocked allows overriding lockedStatuses to empty array', () => {
  const slot = { id: 's1', eventId: 'e1', sortOrder: 10, status: 'published' };
  assert.equal(isSlotLocked(slot, { lockedStatuses: [] }), false);
});

test('isSlotLocked ignores empty status string', () => {
  assert.equal(isSlotLocked({ id: 's1', eventId: 'e1', sortOrder: 10, status: '' }), false);
});

// --- normalizeSortOrderOptions ---

test('normalizeSortOrderOptions defaults to gap mode', () => {
  const res = normalizeSortOrderOptions();
  assert.equal(res.ok, true);
  assert.equal(res.value.mode, 'gap');
  assert.equal(res.value.startOrder, 10);
  assert.equal(res.value.gapStep, 10);
  assert.equal(res.value.maxBatchSlots, 500);
  assert.equal(res.value.maxD1Writes, 100);
  assert.equal(res.value.lockPublished, true);
  assert.equal(res.value.allowNoOp, true);
});

test('normalizeSortOrderOptions configures contiguous mode defaults', () => {
  const res = normalizeSortOrderOptions({ mode: 'contiguous' });
  assert.equal(res.ok, true);
  assert.equal(res.value.mode, 'contiguous');
  assert.equal(res.value.startOrder, 0);
  assert.equal(res.value.gapStep, 1);
});

test('normalizeSortOrderOptions accepts custom gap mode parameters', () => {
  const res = normalizeSortOrderOptions({ mode: 'gap', startOrder: 100, gapStep: 25 });
  assert.equal(res.ok, true);
  assert.equal(res.value.startOrder, 100);
  assert.equal(res.value.gapStep, 25);
});

test('normalizeSortOrderOptions rejects unsupported mode', () => {
  const res = normalizeSortOrderOptions({ mode: 'exponential' });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'INVALID_SORT_ORDER_OPTIONS');
});

test('normalizeSortOrderOptions rejects negative startOrder', () => {
  const res = normalizeSortOrderOptions({ startOrder: -1 });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'INVALID_SORT_ORDER_OPTIONS');
});

test('normalizeSortOrderOptions rejects non-integer startOrder', () => {
  const res = normalizeSortOrderOptions({ startOrder: 1.5 });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'INVALID_SORT_ORDER_OPTIONS');
});

test('normalizeSortOrderOptions rejects gapStep != 1 in contiguous mode', () => {
  const res = normalizeSortOrderOptions({ mode: 'contiguous', gapStep: 10 });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'INVALID_SORT_ORDER_OPTIONS');
});

test('normalizeSortOrderOptions allows gapStep === 1 in contiguous mode', () => {
  const res = normalizeSortOrderOptions({ mode: 'contiguous', gapStep: 1, startOrder: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.value.startOrder, 1);
  assert.equal(res.value.gapStep, 1);
});

test('normalizeSortOrderOptions rejects zero or negative gapStep in gap mode', () => {
  assert.equal(normalizeSortOrderOptions({ mode: 'gap', gapStep: 0 }).ok, false);
  assert.equal(normalizeSortOrderOptions({ mode: 'gap', gapStep: -5 }).ok, false);
});

test('normalizeSortOrderOptions rejects non-positive maxBatchSlots', () => {
  assert.equal(normalizeSortOrderOptions({ maxBatchSlots: 0 }).ok, false);
  assert.equal(normalizeSortOrderOptions({ maxBatchSlots: -10 }).ok, false);
});

test('normalizeSortOrderOptions rejects negative maxD1Writes', () => {
  assert.equal(normalizeSortOrderOptions({ maxD1Writes: -1 }).ok, false);
});

test('normalizeSortOrderOptions allows maxD1Writes === 0', () => {
  const res = normalizeSortOrderOptions({ maxD1Writes: 0 });
  assert.equal(res.ok, true);
  assert.equal(res.value.maxD1Writes, 0);
});

test('normalizeSortOrderOptions lowercases and filters lockedStatuses', () => {
  const res = normalizeSortOrderOptions({ lockedStatuses: ['  Custom ', '', '   ', 'LOCK'] });
  assert.equal(res.ok, true);
  assert.deepEqual([...res.value.lockedStatuses], ['custom', 'lock']);
});

// --- computeTargetSortOrder ---

test('computeTargetSortOrder computes gap-spaced values', () => {
  const opts = { mode: 'gap', startOrder: 10, gapStep: 10 };
  assert.equal(computeTargetSortOrder(0, opts), 10);
  assert.equal(computeTargetSortOrder(1, opts), 20);
  assert.equal(computeTargetSortOrder(4, opts), 50);
});

test('computeTargetSortOrder computes contiguous values', () => {
  const opts = { mode: 'contiguous', startOrder: 0, gapStep: 1 };
  assert.equal(computeTargetSortOrder(0, opts), 0);
  assert.equal(computeTargetSortOrder(1, opts), 1);
  assert.equal(computeTargetSortOrder(5, opts), 5);
});

test('computeTargetSortOrder respects non-zero contiguous startOrder', () => {
  const opts = { mode: 'contiguous', startOrder: 1, gapStep: 1 };
  assert.equal(computeTargetSortOrder(0, opts), 1);
  assert.equal(computeTargetSortOrder(2, opts), 3);
});

test('computeTargetSortOrder handles custom gapStep', () => {
  const opts = { mode: 'gap', startOrder: 100, gapStep: 50 };
  assert.equal(computeTargetSortOrder(0, opts), 100);
  assert.equal(computeTargetSortOrder(3, opts), 250);
});

// --- sortSlotsByCurrentOrder ---

test('sortSlotsByCurrentOrder sorts by ascending sortOrder without mutating input', () => {
  const input = [
    { id: 'c', eventId: 'e1', sortOrder: 30 },
    { id: 'a', eventId: 'e1', sortOrder: 10 },
    { id: 'b', eventId: 'e1', sortOrder: 20 },
  ];
  const sorted = sortSlotsByCurrentOrder(input);
  assert.deepEqual(sorted.map((s) => s.id), ['a', 'b', 'c']);
  assert.deepEqual(input.map((s) => s.id), ['c', 'a', 'b']);
});

test('sortSlotsByCurrentOrder breaks sortOrder ties deterministically by id code units', () => {
  const input = [
    { id: 'slot-b', eventId: 'e1', sortOrder: 10 },
    { id: 'slot-a', eventId: 'e1', sortOrder: 10 },
    { id: 'slot-A', eventId: 'e1', sortOrder: 10 },
  ];
  const sorted = sortSlotsByCurrentOrder(input);
  assert.deepEqual(sorted.map((s) => s.id), ['slot-A', 'slot-a', 'slot-b']);
});

// --- validateSlotPermutation ---

test('validateSlotPermutation accepts valid permutation', () => {
  const slots = makeSlots('evt-1', 3);
  const res = validateSlotPermutation('evt-1', slots, ['slot-3', 'slot-1', 'slot-2']);
  assert.equal(res.ok, true);
  assert.equal(res.violations.length, 0);
  assert.equal(res.currentOrderedSlots.length, 3);
});

test('validateSlotPermutation rejects empty or whitespace eventId', () => {
  const slots = makeSlots('evt-1', 2);
  assert.equal(validateSlotPermutation('', slots, ['slot-1', 'slot-2']).violations[0].code, 'INVALID_EVENT_ID');
  assert.equal(validateSlotPermutation('  evt-1', slots, ['slot-1', 'slot-2']).violations[0].code, 'INVALID_EVENT_ID');
});

test('validateSlotPermutation rejects empty request with EMPTY_REQUEST', () => {
  const slots = makeSlots('evt-1', 2);
  const res = validateSlotPermutation('evt-1', slots, []);
  assert.equal(res.ok, false);
  const codes = res.violations.map((v) => v.code);
  assert.ok(codes.includes('EMPTY_REQUEST'));
  assert.ok(codes.includes('MISSING_SLOT_ID'));
});

test('validateSlotPermutation rejects empty request even when event has no slots', () => {
  const res = validateSlotPermutation('evt-empty', [], []);
  assert.equal(res.ok, false);
  assert.deepEqual(res.violations.map((v) => v.code), ['EMPTY_REQUEST']);
});

test('validateSlotPermutation detects missing slot IDs', () => {
  const slots = makeSlots('evt-1', 3);
  const res = validateSlotPermutation('evt-1', slots, ['slot-1', 'slot-2']);
  assert.equal(res.ok, false);
  const missing = res.violations.filter((v) => v.code === 'MISSING_SLOT_ID');
  assert.equal(missing.length, 1);
  assert.equal(missing[0].slotId, 'slot-3');
  assert.equal(missing[0].expectedIndex, 2);
});

test('validateSlotPermutation detects unknown slot IDs', () => {
  const slots = makeSlots('evt-1', 2);
  const res = validateSlotPermutation('evt-1', slots, ['slot-1', 'slot-2', 'slot-999']);
  assert.equal(res.ok, false);
  const unknown = res.violations.filter((v) => v.code === 'UNKNOWN_SLOT_ID');
  assert.equal(unknown.length, 1);
  assert.equal(unknown[0].slotId, 'slot-999');
  assert.equal(unknown[0].actualIndex, 2);
});

test('validateSlotPermutation detects foreign-event slot IDs distinctly from unknown', () => {
  const slots = [
    ...makeSlots('evt-1', 2),
    { id: 'foreign-1', eventId: 'evt-2', sortOrder: 10 },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-1', 'foreign-1', 'slot-2']);
  assert.equal(res.ok, false);
  const foreign = res.violations.filter((v) => v.code === 'FOREIGN_EVENT_SLOT');
  assert.equal(foreign.length, 1);
  assert.equal(foreign[0].slotId, 'foreign-1');
  assert.equal(foreign[0].eventId, 'evt-2');
});

test('validateSlotPermutation ignores foreign-event slots when not referenced in request', () => {
  const slots = [
    ...makeSlots('evt-1', 2),
    { id: 'foreign-1', eventId: 'evt-2', sortOrder: 10 },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-2', 'slot-1']);
  assert.equal(res.ok, true);
  assert.equal(res.currentOrderedSlots.length, 2);
});

test('validateSlotPermutation detects duplicate slot IDs in request', () => {
  const slots = makeSlots('evt-1', 3);
  const res = validateSlotPermutation('evt-1', slots, ['slot-1', 'slot-1', 'slot-2']);
  assert.equal(res.ok, false);
  const dup = res.violations.filter((v) => v.code === 'DUPLICATE_SLOT_ID');
  const miss = res.violations.filter((v) => v.code === 'MISSING_SLOT_ID');
  assert.equal(dup.length, 1);
  assert.equal(dup[0].slotId, 'slot-1');
  assert.equal(miss.length, 1);
  assert.equal(miss[0].slotId, 'slot-3');
});

test('validateSlotPermutation detects duplicate existing slot IDs', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10 },
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 20 },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-1']);
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.code === 'DUPLICATE_SLOT_ID'));
});

test('validateSlotPermutation detects invalid slot ID in request (blank or untrimmed)', () => {
  const slots = makeSlots('evt-1', 2);
  const res = validateSlotPermutation('evt-1', slots, ['slot-1', ' slot-2 ']);
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.code === 'INVALID_SLOT_ID'));
});

test('validateSlotPermutation detects invalid existing slot record', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10 },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: NaN },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-1']);
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.code === 'INVALID_EXISTING_SLOT'));
});

test('validateSlotPermutation rejects batch exceeding maxBatchSlots', () => {
  const slots = makeSlots('evt-1', 4);
  const res = validateSlotPermutation(
    'evt-1',
    slots,
    ['slot-1', 'slot-2', 'slot-3', 'slot-4'],
    { maxBatchSlots: 3 },
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.code === 'BATCH_LIMIT_EXCEEDED'));
});

test('validateSlotPermutation allows locked slot staying at exact same index', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10, locked: true },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: 20 },
    { id: 'slot-3', eventId: 'evt-1', sortOrder: 30 },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-1', 'slot-3', 'slot-2']);
  assert.equal(res.ok, true);
});

test('validateSlotPermutation rejects moving locked slot', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10, locked: true },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: 20 },
    { id: 'slot-3', eventId: 'evt-1', sortOrder: 30 },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-2', 'slot-1', 'slot-3']);
  assert.equal(res.ok, false);
  const locked = res.violations.filter((v) => v.code === 'LOCKED_SLOT_MOVED');
  assert.equal(locked.length, 1);
  assert.equal(locked[0].slotId, 'slot-1');
  assert.equal(locked[0].expectedIndex, 0);
  assert.equal(locked[0].actualIndex, 1);
  assert.equal(locked[0].fromSortOrder, 10);
});

test('validateSlotPermutation rejects moving published slot by default', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10, published: true },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: 20 },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-2', 'slot-1']);
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'LOCKED_SLOT_MOVED');
});

test('validateSlotPermutation allows moving published slot when lockPublished is false', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10, published: true },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: 20 },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-2', 'slot-1'], { lockPublished: false });
  assert.equal(res.ok, true);
});

test('validateSlotPermutation rejects moving slot with locked status', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10, status: 'finalized' },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: 20, status: 'draft' },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-2', 'slot-1']);
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'LOCKED_SLOT_MOVED');
});

test('validateSlotPermutation reports multiple moved locked slots', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10, locked: true },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: 20, locked: true },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-2', 'slot-1']);
  assert.equal(res.ok, false);
  assert.equal(res.violations.filter((v) => v.code === 'LOCKED_SLOT_MOVED').length, 2);
});

// --- planSlotBatchReorder (minimal D1 writes, gap & contiguous) ---

test('planSlotBatchReorder produces zero writes for no-op canonical order', () => {
  const slots = makeSlots('evt-1', 4);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-1', 'slot-2', 'slot-3', 'slot-4']);
  assert.equal(plan.ok, true);
  assert.equal(plan.isNoOp, true);
  assert.equal(plan.d1WriteCount, 0);
  assert.equal(plan.updates.length, 0);
  assert.equal(plan.unchangedSlotIds.length, 4);
  assert.deepEqual(plan.rollbackMap, {});
});

test('planSlotBatchReorder rejects no-op when allowNoOp is false', () => {
  const slots = makeSlots('evt-1', 2);
  const res = planSlotBatchReorder('evt-1', slots, ['slot-1', 'slot-2'], { allowNoOp: false });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'EMPTY_REQUEST');
});

test('planSlotBatchReorder computes minimal updates when only two slots swap', () => {
  const slots = makeSlots('evt-1', 5);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-1', 'slot-4', 'slot-3', 'slot-2', 'slot-5']);
  assert.equal(plan.ok, true);
  assert.equal(plan.d1WriteCount, 2);
  assert.deepEqual(plan.unchangedSlotIds, ['slot-1', 'slot-3', 'slot-5']);
  assert.deepEqual(plan.updates, [
    {
      slotId: 'slot-4',
      eventId: 'evt-1',
      previousSortOrder: 40,
      nextSortOrder: 20,
      previousIndex: 3,
      nextIndex: 1,
    },
    {
      slotId: 'slot-2',
      eventId: 'evt-1',
      previousSortOrder: 20,
      nextSortOrder: 40,
      previousIndex: 1,
      nextIndex: 3,
    },
  ]);
  assert.deepEqual(plan.rollbackMap, { 'slot-4': 40, 'slot-2': 20 });
});

test('planSlotBatchReorder reverses 4 slots in gap mode', () => {
  const slots = makeSlots('evt-1', 4);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-4', 'slot-3', 'slot-2', 'slot-1']);
  assert.equal(plan.ok, true);
  assert.equal(plan.d1WriteCount, 4);
  assert.deepEqual(
    plan.updates.map((u) => [u.slotId, u.previousSortOrder, u.nextSortOrder]),
    [
      ['slot-4', 40, 10],
      ['slot-3', 30, 20],
      ['slot-2', 20, 30],
      ['slot-1', 10, 40],
    ],
  );
});

test('planSlotBatchReorder keeps middle slot unchanged on 3-slot reverse', () => {
  const slots = makeSlots('evt-1', 3);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-3', 'slot-2', 'slot-1']);
  assert.equal(plan.ok, true);
  assert.equal(plan.d1WriteCount, 2);
  assert.deepEqual(plan.unchangedSlotIds, ['slot-2']);
});

test('planSlotBatchReorder supports contiguous re-indexing starting at 0', () => {
  const slots = makeSlots('evt-1', 3, 10, 10);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-1', 'slot-3', 'slot-2'], { mode: 'contiguous' });
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, 'contiguous');
  assert.equal(plan.startOrder, 0);
  assert.equal(plan.gapStep, 1);
  assert.equal(plan.d1WriteCount, 3);
  assert.deepEqual(
    plan.updates.map((u) => [u.slotId, u.nextSortOrder]),
    [
      ['slot-1', 0],
      ['slot-3', 1],
      ['slot-2', 2],
    ],
  );
});

test('planSlotBatchReorder supports contiguous re-indexing with custom startOrder', () => {
  const slots = makeSlots('evt-1', 3, 1, 1);
  const plan = planSlotBatchReorder(
    'evt-1',
    slots,
    ['slot-1', 'slot-3', 'slot-2'],
    { mode: 'contiguous', startOrder: 1 },
  );
  assert.equal(plan.ok, true);
  assert.equal(plan.d1WriteCount, 2);
  assert.deepEqual(plan.unchangedSlotIds, ['slot-1']);
});

test('planSlotBatchReorder supports custom gap spacing', () => {
  const slots = makeSlots('evt-1', 3, 10, 10);
  const plan = planSlotBatchReorder(
    'evt-1',
    slots,
    ['slot-1', 'slot-2', 'slot-3'],
    { mode: 'gap', startOrder: 100, gapStep: 100 },
  );
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.updates.map((u) => [u.slotId, u.nextSortOrder]),
    [
      ['slot-1', 100],
      ['slot-2', 200],
      ['slot-3', 300],
    ],
  );
});

test('planSlotBatchReorder never emits D1 write for locked slot even if its sortOrder differs from target', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 5, locked: true },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: 20 },
    { id: 'slot-3', eventId: 'evt-1', sortOrder: 30 },
  ];
  const plan = planSlotBatchReorder(
    'evt-1',
    slots,
    ['slot-1', 'slot-3', 'slot-2'],
    { mode: 'contiguous', startOrder: 0 },
  );
  assert.equal(plan.ok, true);
  assert.ok(!plan.updates.some((u) => u.slotId === 'slot-1'));
  assert.ok(plan.unchangedSlotIds.includes('slot-1'));
  assert.equal(plan.d1WriteCount, 2);
});

test('planSlotBatchReorder rejects when d1WriteCount exceeds maxD1Writes', () => {
  const slots = makeSlots('evt-1', 5);
  const res = planSlotBatchReorder(
    'evt-1',
    slots,
    ['slot-5', 'slot-4', 'slot-3', 'slot-2', 'slot-1'],
    { maxD1Writes: 3 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'D1_WRITE_LIMIT_EXCEEDED');
});

test('planSlotBatchReorder succeeds when d1WriteCount equals maxD1Writes exactly', () => {
  const slots = makeSlots('evt-1', 4);
  const res = planSlotBatchReorder(
    'evt-1',
    slots,
    ['slot-4', 'slot-3', 'slot-2', 'slot-1'],
    { maxD1Writes: 4 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.d1WriteCount, 4);
});

test('planSlotBatchReorder succeeds with maxD1Writes=0 for no-op reorder', () => {
  const slots = makeSlots('evt-1', 3);
  const res = planSlotBatchReorder(
    'evt-1',
    slots,
    ['slot-1', 'slot-2', 'slot-3'],
    { maxD1Writes: 0 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.d1WriteCount, 0);
});

test('planSlotBatchReorder detects SORT_ORDER_OVERFLOW', () => {
  const slots = makeSlots('evt-1', 2);
  const res = planSlotBatchReorder(
    'evt-1',
    slots,
    ['slot-1', 'slot-2'],
    { mode: 'gap', startOrder: MAX_SAFE_SORT_ORDER, gapStep: 10 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'SORT_ORDER_OVERFLOW');
});

test('planSlotBatchReorder produces matching rollbackEntries and rollbackMap', () => {
  const slots = makeSlots('evt-1', 4);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-2', 'slot-1', 'slot-4', 'slot-3']);
  assert.equal(plan.ok, true);
  assert.equal(plan.rollbackEntries.length, plan.updates.length);
  for (const entry of plan.rollbackEntries) {
    assert.equal(plan.rollbackMap[entry.slotId], entry.previousSortOrder);
  }
});

test('planSlotBatchReorder handles single-slot event', () => {
  const slots = [{ id: 'only', eventId: 'evt-1', sortOrder: 10 }];
  const plan = planSlotBatchReorder('evt-1', slots, ['only']);
  assert.equal(plan.ok, true);
  assert.equal(plan.isNoOp, true);
  assert.equal(plan.totalSlots, 1);
});

test('planSlotBatchReorder re-indexes single-slot event when sortOrder differs from target', () => {
  const slots = [{ id: 'only', eventId: 'evt-1', sortOrder: 99 }];
  const plan = planSlotBatchReorder('evt-1', slots, ['only'], { mode: 'contiguous' });
  assert.equal(plan.ok, true);
  assert.equal(plan.d1WriteCount, 1);
  assert.equal(plan.updates[0].nextSortOrder, 0);
  assert.deepEqual(plan.rollbackMap, { only: 99 });
});

test('planSlotBatchReorder sets compacted to false', () => {
  const slots = makeSlots('evt-1', 2);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-2', 'slot-1']);
  assert.equal(plan.ok, true);
  assert.equal(plan.compacted, false);
});

test('planSlotBatchReorder handles negative existing sortOrders cleanly', () => {
  const slots = [
    { id: 's1', eventId: 'evt-1', sortOrder: -50 },
    { id: 's2', eventId: 'evt-1', sortOrder: -10 },
  ];
  const plan = planSlotBatchReorder('evt-1', slots, ['s1', 's2']);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.rollbackMap, { s1: -50, s2: -10 });
  assert.deepEqual(plan.updates.map((u) => u.nextSortOrder), [10, 20]);
});

test('planSlotBatchReorder returns orderedSlotIds as a defensive copy', () => {
  const slots = makeSlots('evt-1', 2);
  const req = ['slot-2', 'slot-1'];
  const plan = planSlotBatchReorder('evt-1', slots, req);
  req.push('mutated');
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.orderedSlotIds, ['slot-2', 'slot-1']);
});

test('planSlotBatchReorder handles duplicate sortOrders in existing slots', () => {
  const slots = [
    { id: 'b', eventId: 'evt-1', sortOrder: 10 },
    { id: 'a', eventId: 'evt-1', sortOrder: 10 },
    { id: 'c', eventId: 'evt-1', sortOrder: 10 },
  ];
  const plan = planSlotBatchReorder('evt-1', slots, ['a', 'b', 'c']);
  assert.equal(plan.ok, true);
  // a keeps 10, b->20, c->30
  assert.equal(plan.d1WriteCount, 2);
  assert.deepEqual(plan.unchangedSlotIds, ['a']);
});

// --- needsSortOrderCompaction & planSortOrderCompaction ---

test('needsSortOrderCompaction returns false for canonical gap sequence', () => {
  assert.equal(needsSortOrderCompaction(makeSlots('evt-1', 4)), false);
});

test('needsSortOrderCompaction returns true for sparse sequence', () => {
  const slots = [
    { id: 's1', eventId: 'evt-1', sortOrder: 10 },
    { id: 's2', eventId: 'evt-1', sortOrder: 500 },
  ];
  assert.equal(needsSortOrderCompaction(slots), true);
});

test('needsSortOrderCompaction returns true for duplicate sortOrders', () => {
  const slots = [
    { id: 's1', eventId: 'evt-1', sortOrder: 10 },
    { id: 's2', eventId: 'evt-1', sortOrder: 10 },
  ];
  assert.equal(needsSortOrderCompaction(slots), true);
});

test('needsSortOrderCompaction returns false for empty list', () => {
  assert.equal(needsSortOrderCompaction([]), false);
});

test('needsSortOrderCompaction ignores locked slots with non-canonical sortOrder', () => {
  const slots = [
    { id: 's1', eventId: 'evt-1', sortOrder: 7, locked: true },
    { id: 's2', eventId: 'evt-1', sortOrder: 20 },
  ];
  assert.equal(needsSortOrderCompaction(slots), false);
});

test('needsSortOrderCompaction returns false when options are invalid', () => {
  assert.equal(needsSortOrderCompaction(makeSlots('evt-1', 2), { gapStep: 0 }), false);
});

test('planSortOrderCompaction compacts sparse slots in gap mode with minimal writes', () => {
  const slots = [
    { id: 's1', eventId: 'evt-1', sortOrder: 10 },
    { id: 's2', eventId: 'evt-1', sortOrder: 20 },
    { id: 's3', eventId: 'evt-1', sortOrder: 95 },
    { id: 's4', eventId: 'evt-1', sortOrder: 210 },
  ];
  const plan = planSortOrderCompaction('evt-1', slots);
  assert.equal(plan.ok, true);
  assert.equal(plan.compacted, true);
  assert.equal(plan.d1WriteCount, 2);
  assert.deepEqual(plan.unchangedSlotIds, ['s1', 's2']);
  assert.deepEqual(plan.updates.map((u) => [u.slotId, u.nextSortOrder]), [
    ['s3', 30],
    ['s4', 40],
  ]);
});

test('planSortOrderCompaction compacts slots into contiguous indices', () => {
  const slots = [
    { id: 's1', eventId: 'evt-1', sortOrder: 100 },
    { id: 's2', eventId: 'evt-1', sortOrder: 500 },
    { id: 's3', eventId: 'evt-1', sortOrder: 900 },
  ];
  const plan = planSortOrderCompaction('evt-1', slots, { mode: 'contiguous' });
  assert.equal(plan.ok, true);
  assert.equal(plan.compacted, true);
  assert.deepEqual(plan.updates.map((u) => u.nextSortOrder), [0, 1, 2]);
  assert.deepEqual(plan.rollbackMap, { s1: 100, s2: 500, s3: 900 });
});

test('planSortOrderCompaction handles empty event slots as no-op success', () => {
  const plan = planSortOrderCompaction('evt-empty', []);
  assert.equal(plan.ok, true);
  assert.equal(plan.compacted, true);
  assert.equal(plan.isNoOp, true);
  assert.equal(plan.totalSlots, 0);
  assert.equal(plan.d1WriteCount, 0);
});

test('planSortOrderCompaction ignores slots from other events', () => {
  const slots = [
    { id: 's1', eventId: 'evt-1', sortOrder: 100 },
    { id: 'f1', eventId: 'evt-2', sortOrder: 999 },
  ];
  const plan = planSortOrderCompaction('evt-1', slots);
  assert.equal(plan.ok, true);
  assert.equal(plan.totalSlots, 1);
  assert.equal(plan.updates[0].slotId, 's1');
  assert.equal(plan.updates[0].nextSortOrder, 10);
});

test('planSortOrderCompaction preserves locked slot sortOrder during compaction', () => {
  const slots = [
    { id: 's1', eventId: 'evt-1', sortOrder: 3, locked: true },
    { id: 's2', eventId: 'evt-1', sortOrder: 50 },
    { id: 's3', eventId: 'evt-1', sortOrder: 200 },
  ];
  const plan = planSortOrderCompaction('evt-1', slots, { mode: 'gap', startOrder: 10, gapStep: 10 });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.updates.map((u) => [u.slotId, u.nextSortOrder]), [
    ['s2', 20],
    ['s3', 30],
  ]);
  assert.ok(plan.unchangedSlotIds.includes('s1'));
});

test('planSortOrderCompaction rejects invalid eventId', () => {
  const res = planSortOrderCompaction('  ', []);
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'INVALID_EVENT_ID');
});

test('planSortOrderCompaction rejects invalid options', () => {
  const res = planSortOrderCompaction('evt-1', makeSlots('evt-1', 2), { gapStep: -1 });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'INVALID_SORT_ORDER_OPTIONS');
});

test('planSortOrderCompaction enforces maxD1Writes limit', () => {
  const slots = makeSlots('evt-1', 5, 100, 100);
  const res = planSortOrderCompaction('evt-1', slots, { mode: 'contiguous', maxD1Writes: 2 });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'D1_WRITE_LIMIT_EXCEEDED');
});

// --- Rollback helpers ---

test('buildRollbackMap maps each slotId to previousSortOrder', () => {
  const map = buildRollbackMap([
    { slotId: 'a', eventId: 'e1', previousSortOrder: 10, nextSortOrder: 20, previousIndex: 0, nextIndex: 1 },
    { slotId: 'b', eventId: 'e1', previousSortOrder: 20, nextSortOrder: 10, previousIndex: 1, nextIndex: 0 },
  ]);
  assert.deepEqual(map, { a: 10, b: 20 });
});

test('buildRollbackMap returns empty object for empty updates', () => {
  assert.deepEqual(buildRollbackMap([]), {});
});

test('applySlotSortOrderUpdates applies updates without mutating input array or objects', () => {
  const slots = makeSlots('evt-1', 3);
  const updated = applySlotSortOrderUpdates(slots, [
    { slotId: 'slot-2', eventId: 'evt-1', previousSortOrder: 20, nextSortOrder: 99, previousIndex: 1, nextIndex: 1 },
  ]);
  assert.equal(updated[1].sortOrder, 99);
  assert.equal(slots[1].sortOrder, 20);
  assert.notEqual(updated[0], slots[0]);
});

test('applyRollbackMap restores only keys present in rollbackMap without mutating input', () => {
  const slots = makeSlots('evt-1', 3, 10, 100);
  const restored = applyRollbackMap(slots, { 'slot-2': 20 });
  assert.equal(restored[0].sortOrder, 100);
  assert.equal(restored[1].sortOrder, 20);
  assert.equal(restored[2].sortOrder, 120);
  assert.equal(slots[1].sortOrder, 110);
});

test('verifyRollbackIntegrity returns ok:true for valid plan rollback', () => {
  const slots = makeSlots('evt-1', 5);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-5', 'slot-1', 'slot-3', 'slot-2', 'slot-4']);
  assert.equal(plan.ok, true);
  const check = verifyRollbackIntegrity(slots, plan.updates, plan.rollbackMap);
  assert.equal(check.ok, true);
  assert.deepEqual(check.mismatches, []);
});

test('verifyRollbackIntegrity detects tampered rollbackMap', () => {
  const slots = makeSlots('evt-1', 3);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-3', 'slot-2', 'slot-1']);
  assert.equal(plan.ok, true);
  const tampered = { ...plan.rollbackMap, 'slot-3': 999 };
  const check = verifyRollbackIntegrity(slots, plan.updates, tampered);
  assert.equal(check.ok, false);
  assert.equal(check.mismatches.length, 1);
  assert.ok(check.mismatches[0].includes('slot-3'));
});

test('verifyRollbackIntegrity detects missing rollback entry', () => {
  const slots = makeSlots('evt-1', 3);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-3', 'slot-2', 'slot-1']);
  assert.equal(plan.ok, true);
  const incomplete = { 'slot-3': plan.rollbackMap['slot-3'] };
  const check = verifyRollbackIntegrity(slots, plan.updates, incomplete);
  assert.equal(check.ok, false);
  assert.equal(check.mismatches.length, 1);
  assert.ok(check.mismatches[0].includes('slot-1'));
});

test('end-to-end roundtrip: reorder -> apply -> rollback equals original order', () => {
  const original = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10, locked: true },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: 20 },
    { id: 'slot-3', eventId: 'evt-1', sortOrder: 30 },
    { id: 'slot-4', eventId: 'evt-1', sortOrder: 40 },
  ];
  const plan = planSlotBatchReorder('evt-1', original, ['slot-1', 'slot-4', 'slot-2', 'slot-3']);
  assert.equal(plan.ok, true);
  const after = applySlotSortOrderUpdates(original, plan.updates);
  assert.deepEqual(
    sortSlotsByCurrentOrder(after).map((s) => s.id),
    ['slot-1', 'slot-4', 'slot-2', 'slot-3'],
  );
  const rolledBack = applyRollbackMap(after, plan.rollbackMap);
  assert.deepEqual(rolledBack, original);
});

// --- summarizeBatchReorder ---

test('summarizeBatchReorder formats successful reorder summary', () => {
  const slots = makeSlots('evt-1', 4);
  const plan = planSlotBatchReorder('evt-1', slots, ['slot-1', 'slot-3', 'slot-2', 'slot-4']);
  const summary = summarizeBatchReorder(plan);
  assert.equal(summary, 'REORDER_OK event=evt-1 mode=gap total=4 writes=2 unchanged=2 noop=false');
});

test('summarizeBatchReorder formats successful compaction summary', () => {
  const slots = [
    { id: 'slot-1', eventId: 'evt-1', sortOrder: 10 },
    { id: 'slot-2', eventId: 'evt-1', sortOrder: 90 },
  ];
  const plan = planSortOrderCompaction('evt-1', slots);
  const summary = summarizeBatchReorder(plan);
  assert.equal(summary, 'COMPACT_OK event=evt-1 mode=gap total=2 writes=1 unchanged=1 noop=false');
});

test('summarizeBatchReorder formats rejected reorder summary', () => {
  const slots = makeSlots('evt-1', 2);
  const res = planSlotBatchReorder('evt-1', slots, ['slot-1', 'unknown']);
  const summary = summarizeBatchReorder(res);
  assert.ok(summary.startsWith('REORDER_REJECTED event=evt-1'));
  assert.ok(summary.includes('UNKNOWN_SLOT_ID'));
  assert.ok(summary.includes('MISSING_SLOT_ID'));
});

// --- Scale / Cloudflare Workers free-tier boundary tests ---

test('planSlotBatchReorder handles 100 slots with 1 adjacent swap using only 2 D1 writes', () => {
  const slots = makeSlots('evt-big', 100);
  const req = slots.map((s) => s.id);
  const tmp = req[49];
  req[49] = req[50];
  req[50] = tmp;

  const plan = planSlotBatchReorder('evt-big', slots, req);
  assert.equal(plan.ok, true);
  assert.equal(plan.totalSlots, 100);
  assert.equal(plan.d1WriteCount, 2);
  assert.equal(plan.unchangedSlotIds.length, 98);
});

test('planSlotBatchReorder rejects 102-slot full reverse under default maxD1Writes=100', () => {
  const slots = makeSlots('evt-big', 102);
  const req = slots.map((s) => s.id).reverse();
  const res = planSlotBatchReorder('evt-big', slots, req);
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, 'D1_WRITE_LIMIT_EXCEEDED');
});

test('planSlotBatchReorder handles 500-slot batch limit boundary', () => {
  const slots = makeSlots('evt-max', 500);
  const req = slots.map((s) => s.id);
  const plan = planSlotBatchReorder('evt-max', slots, req);
  assert.equal(plan.ok, true);
  assert.equal(plan.totalSlots, 500);
  assert.equal(plan.d1WriteCount, 0);
});

test('planSlotBatchReorder rejects 501-slot batch under default maxBatchSlots=500', () => {
  const slots = makeSlots('evt-over', 501);
  const req = slots.map((s) => s.id);
  const res = planSlotBatchReorder('evt-over', slots, req);
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.code === 'BATCH_LIMIT_EXCEEDED'));
});

// --- Additional edge cases ---

test('validateSlotPermutation handles mixed unknown, foreign, duplicate, and missing in one pass', () => {
  const slots = [
    ...makeSlots('evt-1', 2),
    { id: 'for-1', eventId: 'evt-other', sortOrder: 10 },
  ];
  const res = validateSlotPermutation('evt-1', slots, ['slot-1', 'slot-1', 'for-1', 'ghost']);
  assert.equal(res.ok, false);
  const codes = new Set(res.violations.map((v) => v.code));
  assert.ok(codes.has('DUPLICATE_SLOT_ID'));
  assert.ok(codes.has('FOREIGN_EVENT_SLOT'));
  assert.ok(codes.has('UNKNOWN_SLOT_ID'));
  assert.ok(codes.has('MISSING_SLOT_ID'));
});

test('planSlotBatchReorder with multiple locked anchors allows reordering unlocked slots between them', () => {
  const slots = [
    { id: 'l1', eventId: 'evt-1', sortOrder: 10, locked: true },
    { id: 'u1', eventId: 'evt-1', sortOrder: 20 },
    { id: 'u2', eventId: 'evt-1', sortOrder: 30 },
    { id: 'l2', eventId: 'evt-1', sortOrder: 40, published: true },
    { id: 'u3', eventId: 'evt-1', sortOrder: 50 },
    { id: 'u4', eventId: 'evt-1', sortOrder: 60 },
  ];
  const plan = planSlotBatchReorder('evt-1', slots, ['l1', 'u2', 'u1', 'l2', 'u4', 'u3']);
  assert.equal(plan.ok, true);
  assert.equal(plan.d1WriteCount, 4);
  assert.deepEqual(plan.unchangedSlotIds, ['l1', 'l2']);
});

test('applyRollbackMap ignores inherited Object.prototype keys', () => {
  const slots = [{ id: 'toString', eventId: 'evt-1', sortOrder: 10 }];
  const restored = applyRollbackMap(slots, {});
  assert.equal(restored[0].sortOrder, 10);
});
