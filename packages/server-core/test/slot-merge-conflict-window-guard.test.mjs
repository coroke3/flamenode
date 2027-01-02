import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SA_SLOT_API_IDS,
  DEFAULT_MIN_MERGE_SLOT_COUNT,
  DEFAULT_MAX_MERGE_SLOT_COUNT,
  DEFAULT_MAX_MERGED_DURATION_MS,
  DEFAULT_MAX_GAP_MS,
  DEFAULT_MAX_COMBINED_CAPACITY,
  DEFAULT_MAX_D1_BATCH_STATEMENTS,
  SlotMergeGuardError,
  isReservationActiveForConflict,
  normalizeMergePolicy,
  validateMergePolicy,
  computeMergeFingerprint,
  computeDeterministicSlotId,
  estimateD1BatchStatements,
  evaluateSlotMergeWindow,
  assertSlotMergeWindow,
} from '../src/slot/slot-merge-conflict-window-guard.ts';

const BASE_TIME = 1_767_331_200_000; // 2026-01-02T00:00:00.000Z
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeSlot(overrides = {}) {
  return {
    slotId: 'slot_a',
    eventId: 'evt_1',
    reservationGroupId: 'grp_1',
    startAtMs: BASE_TIME,
    endAtMs: BASE_TIME + 30 * MIN,
    capacity: 10,
    status: 'open',
    reservations: [],
    metadataRevision: 1,
    ...overrides,
  };
}

function makeRes(overrides = {}) {
  return {
    reservationId: 'res_1',
    slotId: 'slot_a',
    ownerId: 'user_1',
    status: 'active',
    submittedVideoId: null,
    headcount: 1,
    ...overrides,
  };
}

function makeAdjacentPair(overridesA = {}, overridesB = {}) {
  const a = makeSlot({
    slotId: 'slot_a',
    startAtMs: BASE_TIME,
    endAtMs: BASE_TIME + 30 * MIN,
    ...overridesA,
  });
  const b = makeSlot({
    slotId: 'slot_b',
    startAtMs: BASE_TIME + 30 * MIN,
    endAtMs: BASE_TIME + 60 * MIN,
    ...overridesB,
  });
  return [a, b];
}

// --- Constants & exports ---

test('constants: SA_SLOT_API_IDS includes SA-065..068', () => {
  assert.deepEqual(SA_SLOT_API_IDS, ['SA-065', 'SA-066', 'SA-067', 'SA-068']);
});

test('constants: defaults are positive expected values', () => {
  assert.equal(DEFAULT_MIN_MERGE_SLOT_COUNT, 2);
  assert.equal(DEFAULT_MAX_MERGE_SLOT_COUNT, 12);
  assert.equal(DEFAULT_MAX_MERGED_DURATION_MS, 4 * HOUR);
  assert.equal(DEFAULT_MAX_GAP_MS, 0);
  assert.equal(DEFAULT_MAX_COMBINED_CAPACITY, 1000);
  assert.equal(DEFAULT_MAX_D1_BATCH_STATEMENTS, 100);
});

// --- isReservationActiveForConflict ---

test('isReservationActiveForConflict: active returns true', () => {
  assert.equal(isReservationActiveForConflict(makeRes({ status: 'active' })), true);
});

test('isReservationActiveForConflict: pending returns true', () => {
  assert.equal(isReservationActiveForConflict(makeRes({ status: 'pending' })), true);
});

test('isReservationActiveForConflict: released returns false', () => {
  assert.equal(isReservationActiveForConflict(makeRes({ status: 'released' })), false);
});

test('isReservationActiveForConflict: expired returns false', () => {
  assert.equal(isReservationActiveForConflict(makeRes({ status: 'expired' })), false);
});

test('isReservationActiveForConflict: cancelled returns false', () => {
  assert.equal(isReservationActiveForConflict(makeRes({ status: 'cancelled' })), false);
});

// --- normalizeMergePolicy & validateMergePolicy ---

test('normalizeMergePolicy: populates all defaults when omitted', () => {
  const p = normalizeMergePolicy();
  assert.equal(p.allowNonContiguous, false);
  assert.equal(p.maxGapMs, 0);
  assert.equal(p.maxMergedDurationMs, 4 * HOUR);
  assert.equal(p.maxMergeSlotCount, 12);
  assert.equal(p.minMergeSlotCount, 2);
  assert.equal(p.allowDistinctOwners, false);
  assert.equal(p.allowSubmittedVideoMerge, false);
  assert.equal(p.allowMultipleSubmittedVideos, false);
  assert.equal(p.capacityMode, 'sum');
  assert.equal(p.maxCombinedCapacity, 1000);
  assert.equal(p.requireReservationGroup, true);
  assert.equal(p.allowCancelledOrMergedSlots, false);
  assert.equal(p.maxD1BatchStatements, 100);
  assert.equal(p.includeAuditStatement, true);
  assert.equal(p.includeGroupWindowUpdate, true);
  assert.equal(p.targetSlotIdOverride, null);
});

test('normalizeMergePolicy: trims targetSlotIdOverride', () => {
  const p = normalizeMergePolicy({ targetSlotIdOverride: '  slot_keep  ' });
  assert.equal(p.targetSlotIdOverride, 'slot_keep');
});

test('normalizeMergePolicy: blank targetSlotIdOverride becomes null', () => {
  const p = normalizeMergePolicy({ targetSlotIdOverride: '   ' });
  assert.equal(p.targetSlotIdOverride, null);
});

test('validateMergePolicy: default policy has no issues', () => {
  assert.deepEqual(validateMergePolicy(normalizeMergePolicy()), []);
});

test('validateMergePolicy: rejects minMergeSlotCount < 2', () => {
  const issues = validateMergePolicy(normalizeMergePolicy({ minMergeSlotCount: 1 }));
  assert.equal(issues.length >= 1, true);
  assert.equal(issues[0].code, 'INVALID_POLICY');
});

test('validateMergePolicy: rejects maxMergeSlotCount < minMergeSlotCount', () => {
  const issues = validateMergePolicy(
    normalizeMergePolicy({ minMergeSlotCount: 4, maxMergeSlotCount: 3 }),
  );
  assert.equal(issues[0].code, 'INVALID_POLICY');
});

test('validateMergePolicy: rejects negative maxGapMs', () => {
  const issues = validateMergePolicy(normalizeMergePolicy({ maxGapMs: -1 }));
  assert.equal(issues[0].code, 'INVALID_POLICY');
});

test('validateMergePolicy: rejects non-integer maxGapMs', () => {
  const issues = validateMergePolicy(normalizeMergePolicy({ maxGapMs: 1.5 }));
  assert.equal(issues[0].code, 'INVALID_POLICY');
});

test('validateMergePolicy: rejects non-positive maxMergedDurationMs', () => {
  const issues = validateMergePolicy(normalizeMergePolicy({ maxMergedDurationMs: 0 }));
  assert.equal(issues[0].code, 'INVALID_POLICY');
});

test('validateMergePolicy: rejects unknown capacityMode', () => {
  const issues = validateMergePolicy(normalizeMergePolicy({ capacityMode: 'avg' }));
  assert.equal(issues[0].code, 'INVALID_POLICY');
});

test('validateMergePolicy: rejects non-positive maxCombinedCapacity', () => {
  const issues = validateMergePolicy(normalizeMergePolicy({ maxCombinedCapacity: 0 }));
  assert.equal(issues[0].code, 'INVALID_POLICY');
});

test('validateMergePolicy: rejects maxD1BatchStatements < 2', () => {
  const issues = validateMergePolicy(normalizeMergePolicy({ maxD1BatchStatements: 1 }));
  assert.equal(issues[0].code, 'INVALID_POLICY');
});

// --- Fingerprinting & deterministic IDs ---

test('computeMergeFingerprint: deterministic 16-char lowercase hex', () => {
  const fp1 = computeMergeFingerprint('evt_1|grp_1|slot_a,slot_b');
  const fp2 = computeMergeFingerprint('evt_1|grp_1|slot_a,slot_b');
  assert.equal(fp1, fp2);
  assert.match(fp1, /^[0-9a-f]{16}$/);
});

test('computeMergeFingerprint: distinct inputs produce distinct fingerprints', () => {
  const fp1 = computeMergeFingerprint('evt_1|grp_1|slot_a,slot_b');
  const fp2 = computeMergeFingerprint('evt_1|grp_1|slot_a,slot_c');
  assert.notEqual(fp1, fp2);
});

test('computeDeterministicSlotId: prefixes with slot_m_ and is stable', () => {
  const id1 = computeDeterministicSlotId('evt_1', 'grp_1', ['slot_a', 'slot_b'], BASE_TIME, BASE_TIME + HOUR);
  const id2 = computeDeterministicSlotId('evt_1', 'grp_1', ['slot_a', 'slot_b'], BASE_TIME, BASE_TIME + HOUR);
  assert.equal(id1, id2);
  assert.match(id1, /^slot_m_[0-9a-f]{16}$/);
});

test('computeDeterministicSlotId: changes when group changes', () => {
  const id1 = computeDeterministicSlotId('evt_1', 'grp_1', ['slot_a', 'slot_b'], BASE_TIME, BASE_TIME + HOUR);
  const id2 = computeDeterministicSlotId('evt_1', 'grp_2', ['slot_a', 'slot_b'], BASE_TIME, BASE_TIME + HOUR);
  assert.notEqual(id1, id2);
});

test('computeDeterministicSlotId: handles null reservation group', () => {
  const id = computeDeterministicSlotId('evt_1', null, ['slot_a', 'slot_b'], BASE_TIME, BASE_TIME + HOUR);
  assert.match(id, /^slot_m_[0-9a-f]{16}$/);
});

// --- D1 batch statement estimate ---

test('estimateD1BatchStatements: calculates exact statement breakdown', () => {
  const est = estimateD1BatchStatements({
    retiredSourceCount: 3,
    rebindingCount: 2,
    relinkedVideoCount: 1,
    hasReservationGroup: true,
    includeGroupWindowUpdate: true,
    includeAuditStatement: true,
    maxAllowed: 100,
  });
  assert.equal(est.insertOrUpsertMergedSlot, 1);
  assert.equal(est.retireSourceSlots, 3);
  assert.equal(est.rebindReservations, 2);
  assert.equal(est.relinkSubmittedVideos, 1);
  assert.equal(est.updateReservationGroupWindow, 1);
  assert.equal(est.appendAuditEvent, 1);
  assert.equal(est.totalStatements, 9);
  assert.equal(est.withinLimit, true);
});

test('estimateD1BatchStatements: omits group update when no reservation group', () => {
  const est = estimateD1BatchStatements({
    retiredSourceCount: 2,
    rebindingCount: 0,
    relinkedVideoCount: 0,
    hasReservationGroup: false,
    includeGroupWindowUpdate: true,
    includeAuditStatement: true,
    maxAllowed: 10,
  });
  assert.equal(est.updateReservationGroupWindow, 0);
  assert.equal(est.totalStatements, 4);
});

test('estimateD1BatchStatements: omits audit statement when disabled', () => {
  const est = estimateD1BatchStatements({
    retiredSourceCount: 2,
    rebindingCount: 0,
    relinkedVideoCount: 0,
    hasReservationGroup: true,
    includeGroupWindowUpdate: false,
    includeAuditStatement: false,
    maxAllowed: 10,
  });
  assert.equal(est.updateReservationGroupWindow, 0);
  assert.equal(est.appendAuditEvent, 0);
  assert.equal(est.totalStatements, 3);
});

test('estimateD1BatchStatements: marks withinLimit false when exceeded', () => {
  const est = estimateD1BatchStatements({
    retiredSourceCount: 5,
    rebindingCount: 5,
    relinkedVideoCount: 1,
    hasReservationGroup: true,
    includeGroupWindowUpdate: true,
    includeAuditStatement: true,
    maxAllowed: 10,
  });
  assert.equal(est.totalStatements, 14);
  assert.equal(est.withinLimit, false);
});

// --- Basic happy paths ---

test('evaluateSlotMergeWindow: merges two adjacent open slots', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair());
  assert.equal(result.ok, true);
  assert.deepEqual(result.issues, []);
  assert.ok(result.mergedSlot);
  assert.equal(result.mergedSlot.eventId, 'evt_1');
  assert.equal(result.mergedSlot.reservationGroupId, 'grp_1');
  assert.equal(result.mergedSlot.startAtMs, BASE_TIME);
  assert.equal(result.mergedSlot.endAtMs, BASE_TIME + HOUR);
  assert.equal(result.mergedSlot.durationMs, HOUR);
  assert.equal(result.mergedSlot.spanMs, HOUR);
  assert.equal(result.mergedSlot.totalGapMs, 0);
  assert.equal(result.mergedSlot.capacity, 20);
  assert.equal(result.mergedSlot.status, 'open');
  assert.equal(result.mergedSlot.activeHeadcount, 0);
  assert.equal(result.mergedSlot.metadataRevision, 2);
  assert.deepEqual(result.retiredSourceSlotIds, ['slot_a', 'slot_b']);
  assert.equal(result.rebindingPlan.length, 0);
  assert.equal(result.d1BatchEstimate?.totalStatements, 5);
});

test('evaluateSlotMergeWindow: merges three adjacent slots cleanly', () => {
  const slots = [
    makeSlot({ slotId: 's1', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 20 * MIN, capacity: 5 }),
    makeSlot({ slotId: 's2', startAtMs: BASE_TIME + 20 * MIN, endAtMs: BASE_TIME + 40 * MIN, capacity: 7 }),
    makeSlot({ slotId: 's3', startAtMs: BASE_TIME + 40 * MIN, endAtMs: BASE_TIME + 60 * MIN, capacity: 8 }),
  ];
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.capacity, 20);
  assert.equal(result.mergedSlot?.durationMs, HOUR);
  assert.equal(result.retiredSourceSlotIds.length, 3);
  assert.equal(result.d1BatchEstimate?.totalStatements, 6);
});

test('evaluateSlotMergeWindow: output is identical regardless of input slot order', () => {
  const [a, b] = makeAdjacentPair();
  const r1 = evaluateSlotMergeWindow([a, b]);
  const r2 = evaluateSlotMergeWindow([b, a]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r1.mergedSlot?.targetSlotId, r2.mergedSlot?.targetSlotId);
  assert.equal(r1.mergedSlot?.mergeFingerprint, r2.mergedSlot?.mergeFingerprint);
  assert.deepEqual(r1.retiredSourceSlotIds, r2.retiredSourceSlotIds);
});

test('evaluateSlotMergeWindow: targetSlotIdOverride keeps that slot out of retired list', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair(), {
    targetSlotIdOverride: 'slot_a',
  });
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.targetSlotId, 'slot_a');
  assert.deepEqual(result.retiredSourceSlotIds, ['slot_b']);
  assert.equal(result.d1BatchEstimate?.retireSourceSlots, 1);
});

test('evaluateSlotMergeWindow: metadataRevision increments from max source revision', () => {
  const slots = makeAdjacentPair({ metadataRevision: 3 }, { metadataRevision: 9 });
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.metadataRevision, 10);
});

test('evaluateSlotMergeWindow: missing metadataRevision defaults to 0 -> 1', () => {
  const slots = makeAdjacentPair({ metadataRevision: undefined }, { metadataRevision: undefined });
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.metadataRevision, 1);
});

test('evaluateSlotMergeWindow: locked status wins over reserved and open', () => {
  const slots = makeAdjacentPair({ status: 'locked' }, { status: 'reserved' });
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.status, 'locked');
});

test('evaluateSlotMergeWindow: reserved status wins over open', () => {
  const slots = makeAdjacentPair({ status: 'open' }, { status: 'reserved' });
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.status, 'reserved');
});

test('evaluateSlotMergeWindow: active reservation upgrades open slots to reserved', () => {
  const slots = makeAdjacentPair(
    { status: 'open', reservations: [makeRes({ slotId: 'slot_a' })] },
    { status: 'open' },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.status, 'reserved');
});

// --- Input & structural validation ---

test('evaluateSlotMergeWindow: rejects non-array input', () => {
  const result = evaluateSlotMergeWindow(null);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'INVALID_INPUT');
});

test('evaluateSlotMergeWindow: rejects empty array', () => {
  const result = evaluateSlotMergeWindow([]);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'INSUFFICIENT_SLOTS');
});

test('evaluateSlotMergeWindow: rejects single slot', () => {
  const result = evaluateSlotMergeWindow([makeSlot()]);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'INSUFFICIENT_SLOTS');
});

test('evaluateSlotMergeWindow: respects custom minMergeSlotCount', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair(), { minMergeSlotCount: 3 });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'INSUFFICIENT_SLOTS');
});

test('evaluateSlotMergeWindow: rejects exceeding maxMergeSlotCount', () => {
  const slots = Array.from({ length: 13 }, (_, i) =>
    makeSlot({
      slotId: `s_${i}`,
      startAtMs: BASE_TIME + i * 10 * MIN,
      endAtMs: BASE_TIME + (i + 1) * 10 * MIN,
    }),
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'TOO_MANY_SLOTS');
});

test('evaluateSlotMergeWindow: rejects duplicate slot IDs', () => {
  const slots = makeAdjacentPair({ slotId: 'dup' }, { slotId: 'dup' });
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'DUPLICATE_SLOT_ID'), true);
});

test('evaluateSlotMergeWindow: rejects blank slotId', () => {
  const slots = makeAdjacentPair({ slotId: '  ' }, { slotId: 'slot_b' });
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects blank eventId', () => {
  const slots = makeAdjacentPair({ eventId: '' }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects blank reservationGroupId string', () => {
  const slots = makeAdjacentPair({ reservationGroupId: ' ' }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects invalid slot status string', () => {
  const slots = makeAdjacentPair({ status: 'bogus' }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_SLOT_STATUS'), true);
});

test('evaluateSlotMergeWindow: rejects cancelled slot by default', () => {
  const slots = makeAdjacentPair({ status: 'cancelled' }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'INVALID_SLOT_STATUS');
});

test('evaluateSlotMergeWindow: rejects already merged slot by default', () => {
  const slots = makeAdjacentPair({ status: 'merged' }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'INVALID_SLOT_STATUS');
});

test('evaluateSlotMergeWindow: rejects completed slot by default', () => {
  const slots = makeAdjacentPair({ status: 'completed' }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'INVALID_SLOT_STATUS');
});

test('evaluateSlotMergeWindow: allows cancelled slot when allowCancelledOrMergedSlots is true', () => {
  const slots = makeAdjacentPair({ status: 'cancelled' }, { status: 'open' });
  const result = evaluateSlotMergeWindow(slots, { allowCancelledOrMergedSlots: true });
  assert.equal(result.ok, true);
});

test('evaluateSlotMergeWindow: rejects startAtMs >= endAtMs', () => {
  const slots = makeAdjacentPair({ startAtMs: BASE_TIME + 30 * MIN, endAtMs: BASE_TIME + 30 * MIN }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_TIME_RANGE'), true);
});

test('evaluateSlotMergeWindow: rejects non-integer timestamps', () => {
  const slots = makeAdjacentPair({ startAtMs: BASE_TIME + 0.5 }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_TIME_RANGE'), true);
});

test('evaluateSlotMergeWindow: rejects zero or negative slot capacity', () => {
  const slots = makeAdjacentPair({ capacity: 0 }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CAPACITY_INVARIANT_VIOLATION'), true);
});

test('evaluateSlotMergeWindow: rejects negative metadataRevision', () => {
  const slots = makeAdjacentPair({ metadataRevision: -1 }, {});
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects reservation with mismatched slotId', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ slotId: 'wrong_slot' })] },
    {},
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects reservation with invalid status', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ status: 'paused' })] },
    {},
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects reservation with non-positive headcount', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ headcount: 0 })] },
    {},
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CAPACITY_INVARIANT_VIOLATION'), true);
});

test('evaluateSlotMergeWindow: rejects reservation with empty submittedVideoId string', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ submittedVideoId: '  ' })] },
    {},
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: propagates invalid policy', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair(), { maxGapMs: -10 });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'INVALID_POLICY');
});

// --- Cross-event & reservation group guards ---

test('evaluateSlotMergeWindow: rejects cross-event merge', () => {
  const slots = makeAdjacentPair({ eventId: 'evt_1' }, { eventId: 'evt_2' });
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CROSS_EVENT_MERGE'), true);
});

test('evaluateSlotMergeWindow: rejects cross-group merge', () => {
  const slots = makeAdjacentPair(
    { reservationGroupId: 'grp_1' },
    { reservationGroupId: 'grp_2' },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CROSS_GROUP_MERGE'), true);
});

test('evaluateSlotMergeWindow: rejects missing reservationGroupId by default', () => {
  const slots = makeAdjacentPair(
    { reservationGroupId: null },
    { reservationGroupId: null },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'MISSING_RESERVATION_GROUP'), true);
});

test('evaluateSlotMergeWindow: rejects mixed null and named reservation group even if not required', () => {
  const slots = makeAdjacentPair(
    { reservationGroupId: 'grp_1' },
    { reservationGroupId: null },
  );
  const result = evaluateSlotMergeWindow(slots, { requireReservationGroup: false });
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CROSS_GROUP_MERGE'), true);
});

test('evaluateSlotMergeWindow: allows both null reservation groups when requireReservationGroup is false', () => {
  const slots = makeAdjacentPair(
    { reservationGroupId: null },
    { reservationGroupId: null },
  );
  const result = evaluateSlotMergeWindow(slots, { requireReservationGroup: false });
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.reservationGroupId, null);
  assert.equal(result.d1BatchEstimate?.updateReservationGroupWindow, 0);
});

// --- Overlap & contiguity / gap rules ---

test('evaluateSlotMergeWindow: rejects overlapping slots', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 40 * MIN }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 30 * MIN, endAtMs: BASE_TIME + 60 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'OVERLAPPING_SLOTS'), true);
});

test('evaluateSlotMergeWindow: rejects identical start/end windows as overlap', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 30 * MIN }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 30 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'OVERLAPPING_SLOTS'), true);
});

test('evaluateSlotMergeWindow: rejects non-contiguous gap by default', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 30 * MIN }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 31 * MIN, endAtMs: BASE_TIME + 60 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'NON_CONTIGUOUS_SLOTS'), true);
});

test('evaluateSlotMergeWindow: rejects gap even if maxGapMs > 0 when allowNonContiguous is false', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 30 * MIN }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 35 * MIN, endAtMs: BASE_TIME + 60 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots, { allowNonContiguous: false, maxGapMs: 10 * MIN });
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'NON_CONTIGUOUS_SLOTS'), true);
});

test('evaluateSlotMergeWindow: allows gap exactly equal to maxGapMs when allowNonContiguous is true', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 30 * MIN }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 40 * MIN, endAtMs: BASE_TIME + 70 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots, { allowNonContiguous: true, maxGapMs: 10 * MIN });
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.durationMs, 60 * MIN);
  assert.equal(result.mergedSlot?.spanMs, 70 * MIN);
  assert.equal(result.mergedSlot?.totalGapMs, 10 * MIN);
});

test('evaluateSlotMergeWindow: rejects gap exceeding maxGapMs by 1ms', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 30 * MIN }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 40 * MIN + 1, endAtMs: BASE_TIME + 70 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots, { allowNonContiguous: true, maxGapMs: 10 * MIN });
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'NON_CONTIGUOUS_SLOTS'), true);
});

test('evaluateSlotMergeWindow: sums multiple allowed gaps into totalGapMs', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 20 * MIN }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 25 * MIN, endAtMs: BASE_TIME + 45 * MIN }),
    makeSlot({ slotId: 'c', startAtMs: BASE_TIME + 55 * MIN, endAtMs: BASE_TIME + 75 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots, { allowNonContiguous: true, maxGapMs: 10 * MIN });
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.durationMs, 60 * MIN);
  assert.equal(result.mergedSlot?.spanMs, 75 * MIN);
  assert.equal(result.mergedSlot?.totalGapMs, 15 * MIN);
});

// --- Span / duration caps ---

test('evaluateSlotMergeWindow: allows span equal to default 4h cap', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 2 * HOUR }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 2 * HOUR, endAtMs: BASE_TIME + 4 * HOUR }),
  ];
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.spanMs, 4 * HOUR);
});

test('evaluateSlotMergeWindow: rejects span exceeding default 4h cap by 1ms', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 2 * HOUR }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 2 * HOUR, endAtMs: BASE_TIME + 4 * HOUR + 1 }),
  ];
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'SPAN_CAP_EXCEEDED'), true);
});

test('evaluateSlotMergeWindow: span cap includes gaps', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 30 * MIN }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 50 * MIN, endAtMs: BASE_TIME + 80 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots, {
    allowNonContiguous: true,
    maxGapMs: 25 * MIN,
    maxMergedDurationMs: 70 * MIN,
  });
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'SPAN_CAP_EXCEEDED'), true);
});

// --- Multi-owner conflicts ---

test('evaluateSlotMergeWindow: allows same owner across both slots', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', ownerId: 'u1' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', ownerId: 'u1' })] },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.primaryOwnerId, 'u1');
  assert.deepEqual(result.mergedSlot?.distinctOwnerIds, ['u1']);
});

test('evaluateSlotMergeWindow: rejects distinct active owners by default', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', ownerId: 'u1' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', ownerId: 'u2' })] },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'MULTI_OWNER_CONFLICT'), true);
});

test('evaluateSlotMergeWindow: rejects active owner mixed with distinct pending owner', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', ownerId: 'u1', status: 'active' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', ownerId: 'u2', status: 'pending' })] },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'MULTI_OWNER_CONFLICT'), true);
});

test('evaluateSlotMergeWindow: ignores released/expired/cancelled reservations for ownership check', () => {
  const slots = makeAdjacentPair(
    {
      reservations: [
        makeRes({ reservationId: 'r1', slotId: 'slot_a', ownerId: 'u1', status: 'active' }),
        makeRes({ reservationId: 'r2', slotId: 'slot_a', ownerId: 'u2', status: 'released' }),
      ],
    },
    {
      reservations: [
        makeRes({ reservationId: 'r3', slotId: 'slot_b', ownerId: 'u3', status: 'expired' }),
        makeRes({ reservationId: 'r4', slotId: 'slot_b', ownerId: 'u4', status: 'cancelled' }),
      ],
    },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.primaryOwnerId, 'u1');
  assert.deepEqual(result.mergedSlot?.distinctOwnerIds, ['u1']);
});

test('evaluateSlotMergeWindow: allows distinct owners when allowDistinctOwners is true', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', ownerId: 'u2' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', ownerId: 'u1' })] },
  );
  const result = evaluateSlotMergeWindow(slots, { allowDistinctOwners: true });
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.primaryOwnerId, null);
  assert.deepEqual(result.mergedSlot?.distinctOwnerIds, ['u1', 'u2']);
});

test('evaluateSlotMergeWindow: open slots with no reservations have null primaryOwnerId', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair());
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.primaryOwnerId, null);
  assert.deepEqual(result.mergedSlot?.distinctOwnerIds, []);
});

// --- Submitted video attachment guards ---

test('evaluateSlotMergeWindow: rejects single submitted video by default', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', submittedVideoId: 'vid_1' })] },
    {},
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'SUBMITTED_VIDEO_CONFLICT'), true);
});

test('evaluateSlotMergeWindow: allows single submitted video when allowSubmittedVideoMerge is true', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', submittedVideoId: 'vid_1' })] },
    {},
  );
  const result = evaluateSlotMergeWindow(slots, { allowSubmittedVideoMerge: true });
  assert.equal(result.ok, true);
  assert.deepEqual(result.mergedSlot?.submittedVideoIds, ['vid_1']);
  assert.equal(result.rebindingPlan[0].action, 'preserve_video_link');
  assert.equal(result.d1BatchEstimate?.relinkSubmittedVideos, 1);
});

test('evaluateSlotMergeWindow: rejects multiple distinct submitted videos even if allowSubmittedVideoMerge is true', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', submittedVideoId: 'vid_1' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', submittedVideoId: 'vid_2' })] },
  );
  const result = evaluateSlotMergeWindow(slots, { allowSubmittedVideoMerge: true });
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'MULTIPLE_SUBMITTED_VIDEOS'), true);
});

test('evaluateSlotMergeWindow: allows multiple submitted videos when both video flags are true', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', submittedVideoId: 'vid_2' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', submittedVideoId: 'vid_1' })] },
  );
  const result = evaluateSlotMergeWindow(slots, {
    allowSubmittedVideoMerge: true,
    allowMultipleSubmittedVideos: true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.mergedSlot?.submittedVideoIds, ['vid_1', 'vid_2']);
  assert.equal(result.d1BatchEstimate?.relinkSubmittedVideos, 2);
});

test('evaluateSlotMergeWindow: same video ID across two reservations counts as one distinct video', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', submittedVideoId: 'vid_1' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', submittedVideoId: 'vid_1' })] },
  );
  const result = evaluateSlotMergeWindow(slots, {
    allowSubmittedVideoMerge: true,
    allowMultipleSubmittedVideos: false,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.mergedSlot?.submittedVideoIds, ['vid_1']);
});

test('evaluateSlotMergeWindow: ignores submitted video on released reservation', () => {
  const slots = makeAdjacentPair(
    {
      reservations: [
        makeRes({
          reservationId: 'r1',
          slotId: 'slot_a',
          status: 'released',
          submittedVideoId: 'vid_old',
        }),
      ],
    },
    {},
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.deepEqual(result.mergedSlot?.submittedVideoIds, []);
});

// --- Capacity aggregation & invariants ---

test('evaluateSlotMergeWindow: sum capacity mode sums slot capacities', () => {
  const slots = makeAdjacentPair({ capacity: 12 }, { capacity: 18 });
  const result = evaluateSlotMergeWindow(slots, { capacityMode: 'sum' });
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.capacity, 30);
  assert.equal(result.mergedSlot?.capacityMode, 'sum');
});

test('evaluateSlotMergeWindow: max capacity mode picks largest capacity', () => {
  const slots = makeAdjacentPair({ capacity: 12 }, { capacity: 18 });
  const result = evaluateSlotMergeWindow(slots, { capacityMode: 'max' });
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.capacity, 18);
  assert.equal(result.mergedSlot?.capacityMode, 'max');
});

test('evaluateSlotMergeWindow: min capacity mode picks smallest capacity', () => {
  const slots = makeAdjacentPair({ capacity: 12 }, { capacity: 18 });
  const result = evaluateSlotMergeWindow(slots, { capacityMode: 'min' });
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.capacity, 12);
  assert.equal(result.mergedSlot?.capacityMode, 'min');
});

test('evaluateSlotMergeWindow: rejects combined capacity exceeding maxCombinedCapacity', () => {
  const slots = makeAdjacentPair({ capacity: 600 }, { capacity: 500 });
  const result = evaluateSlotMergeWindow(slots, { maxCombinedCapacity: 1000 });
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CAPACITY_INVARIANT_VIOLATION'), true);
});

test('evaluateSlotMergeWindow: allows combined capacity equal to maxCombinedCapacity', () => {
  const slots = makeAdjacentPair({ capacity: 600 }, { capacity: 400 });
  const result = evaluateSlotMergeWindow(slots, { maxCombinedCapacity: 1000 });
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.capacity, 1000);
});

test('evaluateSlotMergeWindow: rejects activeHeadcount exceeding min aggregated capacity', () => {
  const slots = makeAdjacentPair(
    {
      capacity: 4,
      reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', headcount: 3 })],
    },
    {
      capacity: 5,
      reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', headcount: 2 })],
    },
  );
  const result = evaluateSlotMergeWindow(slots, { capacityMode: 'min' });
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CAPACITY_INVARIANT_VIOLATION'), true);
});

test('evaluateSlotMergeWindow: reservation without headcount defaults to 1', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', headcount: undefined })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', headcount: undefined })] },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.activeHeadcount, 2);
});

test('evaluateSlotMergeWindow: sums explicit headcounts accurately', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a', headcount: 4 })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b', headcount: 6 })] },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.activeHeadcount, 10);
});

// --- Re-binding plan ---

test('evaluateSlotMergeWindow: rebindingPlan sorts deterministically by slotId then reservationId', () => {
  const slots = makeAdjacentPair(
    {
      reservations: [
        makeRes({ reservationId: 'r9', slotId: 'slot_a' }),
        makeRes({ reservationId: 'r2', slotId: 'slot_a' }),
      ],
    },
    {
      reservations: [
        makeRes({ reservationId: 'r5', slotId: 'slot_b' }),
      ],
    },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.rebindingPlan.map((e) => `${e.sourceSlotId}:${e.reservationId}`),
    ['slot_a:r2', 'slot_a:r9', 'slot_b:r5'],
  );
  assert.ok(result.rebindingPlan.every((e) => e.action === 'rebind'));
});

test('evaluateSlotMergeWindow: marks reservations already on targetSlotIdOverride as dedupe_noop', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b' })] },
  );
  const result = evaluateSlotMergeWindow(slots, { targetSlotIdOverride: 'slot_a' });
  assert.equal(result.ok, true);
  assert.equal(result.rebindingPlan[0].action, 'dedupe_noop');
  assert.equal(result.rebindingPlan[1].action, 'rebind');
  assert.equal(result.d1BatchEstimate?.rebindReservations, 1);
});

test('evaluateSlotMergeWindow: marks duplicate reservationId across slots as dedupe_noop', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r_same', slotId: 'slot_a' })] },
    { reservations: [makeRes({ reservationId: 'r_same', slotId: 'slot_b' })] },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.rebindingPlan[0].action, 'rebind');
  assert.equal(result.rebindingPlan[1].action, 'dedupe_noop');
  assert.equal(result.d1BatchEstimate?.rebindReservations, 1);
});

test('evaluateSlotMergeWindow: excludes released reservations from rebindingPlan', () => {
  const slots = makeAdjacentPair(
    {
      reservations: [
        makeRes({ reservationId: 'r1', slotId: 'slot_a', status: 'active' }),
        makeRes({ reservationId: 'r2', slotId: 'slot_a', status: 'released' }),
      ],
    },
    {},
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.rebindingPlan.length, 1);
  assert.equal(result.rebindingPlan[0].reservationId, 'r1');
});

// --- D1 batch limit guard ---

test('evaluateSlotMergeWindow: rejects when D1 batch estimate exceeds maxD1BatchStatements', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b' })] },
  );
  // 1 insert + 2 retire + 2 rebind + 1 group + 1 audit = 7
  const result = evaluateSlotMergeWindow(slots, { maxD1BatchStatements: 6 });
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'D1_BATCH_LIMIT_EXCEEDED');
  assert.equal(result.d1BatchEstimate?.totalStatements, 7);
  assert.equal(result.d1BatchEstimate?.withinLimit, false);
  assert.equal(result.mergedSlot, null);
});

test('evaluateSlotMergeWindow: allows exact D1 batch statement limit', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b' })] },
  );
  const result = evaluateSlotMergeWindow(slots, { maxD1BatchStatements: 7 });
  assert.equal(result.ok, true);
  assert.equal(result.d1BatchEstimate?.totalStatements, 7);
  assert.equal(result.d1BatchEstimate?.withinLimit, true);
});

test('evaluateSlotMergeWindow: disabling audit and group update lowers D1 statement count', () => {
  const slots = makeAdjacentPair(
    { reservations: [makeRes({ reservationId: 'r1', slotId: 'slot_a' })] },
    { reservations: [makeRes({ reservationId: 'r2', slotId: 'slot_b' })] },
  );
  const result = evaluateSlotMergeWindow(slots, {
    includeAuditStatement: false,
    includeGroupWindowUpdate: false,
    maxD1BatchStatements: 5,
  });
  assert.equal(result.ok, true);
  assert.equal(result.d1BatchEstimate?.totalStatements, 5);
});

// --- Multiple issues reported together ---

test('evaluateSlotMergeWindow: accumulates cross-event, multi-owner, and gap issues in one pass', () => {
  const slots = [
    makeSlot({
      slotId: 'a',
      eventId: 'evt_1',
      reservationGroupId: 'grp_1',
      startAtMs: BASE_TIME,
      endAtMs: BASE_TIME + 30 * MIN,
      reservations: [makeRes({ reservationId: 'r1', slotId: 'a', ownerId: 'u1' })],
    }),
    makeSlot({
      slotId: 'b',
      eventId: 'evt_2',
      reservationGroupId: 'grp_2',
      startAtMs: BASE_TIME + 45 * MIN,
      endAtMs: BASE_TIME + 75 * MIN,
      reservations: [makeRes({ reservationId: 'r2', slotId: 'b', ownerId: 'u2' })],
    }),
  ];
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  const codes = new Set(result.issues.map((i) => i.code));
  assert.equal(codes.has('CROSS_EVENT_MERGE'), true);
  assert.equal(codes.has('CROSS_GROUP_MERGE'), true);
  assert.equal(codes.has('NON_CONTIGUOUS_SLOTS'), true);
  assert.equal(codes.has('MULTI_OWNER_CONFLICT'), true);
});

// --- assertSlotMergeWindow & SlotMergeGuardError ---

test('assertSlotMergeWindow: returns success object on valid merge', () => {
  const res = assertSlotMergeWindow(makeAdjacentPair());
  assert.equal(res.ok, true);
  assert.ok(res.mergedSlot);
  assert.ok(res.d1BatchEstimate);
});

test('assertSlotMergeWindow: throws SlotMergeGuardError on invalid merge', () => {
  assert.throws(
    () => assertSlotMergeWindow(makeAdjacentPair({ eventId: 'evt_1' }, { eventId: 'evt_2' })),
    (err) => {
      assert.equal(err instanceof SlotMergeGuardError, true);
      assert.equal(err.name, 'SlotMergeGuardError');
      assert.equal(err.codes.includes('CROSS_EVENT_MERGE'), true);
      assert.equal(err.issues.length >= 1, true);
      assert.match(err.message, /CROSS_EVENT_MERGE/);
      return true;
    },
  );
});

test('assertSlotMergeWindow: deduplicates error codes in SlotMergeGuardError.codes', () => {
  const slots = [
    makeSlot({ slotId: 'a', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 10 * MIN }),
    makeSlot({ slotId: 'b', startAtMs: BASE_TIME + 20 * MIN, endAtMs: BASE_TIME + 30 * MIN }),
    makeSlot({ slotId: 'c', startAtMs: BASE_TIME + 40 * MIN, endAtMs: BASE_TIME + 50 * MIN }),
  ];
  assert.throws(
    () => assertSlotMergeWindow(slots),
    (err) => {
      assert.equal(err instanceof SlotMergeGuardError, true);
      assert.equal(err.issues.filter((i) => i.code === 'NON_CONTIGUOUS_SLOTS').length, 2);
      assert.deepEqual(err.codes, ['NON_CONTIGUOUS_SLOTS']);
      return true;
    },
  );
});

// --- Additional boundary & robustness tests ---

test('evaluateSlotMergeWindow: does not mutate caller input arrays', () => {
  const [a, b] = makeAdjacentPair();
  const input = [b, a];
  const result = evaluateSlotMergeWindow(input);
  assert.equal(result.ok, true);
  assert.equal(input[0].slotId, 'slot_b');
  assert.equal(input[1].slotId, 'slot_a');
});

test('evaluateSlotMergeWindow: handles maxMergeSlotCount exact boundary (12 slots)', () => {
  const slots = Array.from({ length: 12 }, (_, i) =>
    makeSlot({
      slotId: `s_${String(i).padStart(2, '0')}`,
      startAtMs: BASE_TIME + i * 10 * MIN,
      endAtMs: BASE_TIME + (i + 1) * 10 * MIN,
      capacity: 5,
    }),
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.mergedSlot?.sourceSlotIds.length, 12);
  assert.equal(result.mergedSlot?.capacity, 60);
  assert.equal(result.mergedSlot?.durationMs, 2 * HOUR);
});

test('evaluateSlotMergeWindow: handles unsorted reservations with mixed active/pending/released', () => {
  const slots = makeAdjacentPair(
    {
      reservations: [
        makeRes({ reservationId: 'r_rel', slotId: 'slot_a', status: 'released', ownerId: 'u_other' }),
        makeRes({ reservationId: 'r_pend', slotId: 'slot_a', status: 'pending', ownerId: 'u1' }),
      ],
    },
    {
      reservations: [
        makeRes({ reservationId: 'r_act', slotId: 'slot_b', status: 'active', ownerId: 'u1' }),
        makeRes({ reservationId: 'r_can', slotId: 'slot_b', status: 'cancelled', ownerId: 'u_other' }),
      ],
    },
  );
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, true);
  assert.equal(result.rebindingPlan.length, 2);
  assert.equal(result.mergedSlot?.primaryOwnerId, 'u1');
});

test('evaluateSlotMergeWindow: rejects null slot entry inside array', () => {
  const result = evaluateSlotMergeWindow([makeSlot(), null]);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects non-array reservations property', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair({ reservations: 'invalid' }, {}));
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects null entry inside reservations array', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair({ reservations: [null] }, {}));
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects reservation with blank reservationId', () => {
  const result = evaluateSlotMergeWindow(
    makeAdjacentPair({ reservations: [makeRes({ reservationId: '' })] }, {}),
  );
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects reservation with blank ownerId', () => {
  const result = evaluateSlotMergeWindow(
    makeAdjacentPair({ reservations: [makeRes({ ownerId: '  ' })] }, {}),
  );
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_INPUT'), true);
});

test('evaluateSlotMergeWindow: rejects NaN startAtMs', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair({ startAtMs: Number.NaN }, {}));
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_TIME_RANGE'), true);
});

test('evaluateSlotMergeWindow: rejects Infinity endAtMs', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair({ endAtMs: Number.POSITIVE_INFINITY }, {}));
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'INVALID_TIME_RANGE'), true);
});

test('evaluateSlotMergeWindow: rejects negative slot capacity', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair({ capacity: -5 }, {}));
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CAPACITY_INVARIANT_VIOLATION'), true);
});

test('evaluateSlotMergeWindow: rejects non-integer slot capacity', () => {
  const result = evaluateSlotMergeWindow(makeAdjacentPair({ capacity: 5.5 }, {}));
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CAPACITY_INVARIANT_VIOLATION'), true);
});

test('evaluateSlotMergeWindow: rejects non-integer reservation headcount', () => {
  const result = evaluateSlotMergeWindow(
    makeAdjacentPair({ reservations: [makeRes({ headcount: 1.2 })] }, {}),
  );
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CAPACITY_INVARIANT_VIOLATION'), true);
});

test('evaluateSlotMergeWindow: allows allowMultipleSubmittedVideos with distinct owners when both flags enabled', () => {
  const slots = makeAdjacentPair(
    {
      reservations: [
        makeRes({
          reservationId: 'r1',
          slotId: 'slot_a',
          ownerId: 'u1',
          submittedVideoId: 'vid_1',
        }),
      ],
    },
    {
      reservations: [
        makeRes({
          reservationId: 'r2',
          slotId: 'slot_b',
          ownerId: 'u2',
          submittedVideoId: 'vid_2',
        }),
      ],
    },
  );
  const result = evaluateSlotMergeWindow(slots, {
    allowDistinctOwners: true,
    allowSubmittedVideoMerge: true,
    allowMultipleSubmittedVideos: true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.mergedSlot?.distinctOwnerIds, ['u1', 'u2']);
  assert.deepEqual(result.mergedSlot?.submittedVideoIds, ['vid_1', 'vid_2']);
  assert.equal(result.d1BatchEstimate?.relinkSubmittedVideos, 2);
});

test('evaluateSlotMergeWindow: rejects multi-slot merge where only middle slot has cross-group ID', () => {
  const slots = [
    makeSlot({ slotId: 'a', reservationGroupId: 'grp_1', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 10 * MIN }),
    makeSlot({ slotId: 'b', reservationGroupId: 'grp_X', startAtMs: BASE_TIME + 10 * MIN, endAtMs: BASE_TIME + 20 * MIN }),
    makeSlot({ slotId: 'c', reservationGroupId: 'grp_1', startAtMs: BASE_TIME + 20 * MIN, endAtMs: BASE_TIME + 30 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues.some((i) => i.code === 'CROSS_GROUP_MERGE'), true);
});

test('evaluateSlotMergeWindow: deterministic tie-breaker sorts identical-time slots by slotId', () => {
  const slots = [
    makeSlot({ slotId: 'z_slot', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 30 * MIN }),
    makeSlot({ slotId: 'a_slot', startAtMs: BASE_TIME, endAtMs: BASE_TIME + 30 * MIN }),
  ];
  const result = evaluateSlotMergeWindow(slots);
  assert.equal(result.ok, false);
  assert.equal(result.issues[0].code, 'OVERLAPPING_SLOTS');
  assert.deepEqual(result.issues[0].slotIds, ['a_slot', 'z_slot']);
});
