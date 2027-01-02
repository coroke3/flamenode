import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MAX_SLOTS_PER_USER,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_MAX_D1_WRITES_PER_REQUEST,
  DEFAULT_D1_WRITES_PER_RESERVATION,
  DEFAULT_D1_BASE_WRITE_OVERHEAD,
  DEFAULT_MAX_BATCH_SIZE,
  REJECTION_REASONS,
  SlotReservationGuardError,
  resolvePolicy,
  doTimeWindowsOverlap,
  computeCooldownRemainingMs,
  computeIdempotencyFingerprint,
  evaluateReservationBatch,
  summarizeSlotViewerPanel,
} from '../src/slot/slot-reservation-batch-quota-guard.ts';

const NOW = 1_700_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

function makeSlot(id, offsetHours = 1, durationHours = 1, overrides = {}) {
  const startMs = NOW + offsetHours * HOUR;
  return {
    id,
    label: `Slot ${id}`,
    startMs,
    endMs: startMs + durationHours * HOUR,
    capacity: 10,
    reservedCount: 0,
    ...overrides,
  };
}

function makeBaseSlots() {
  return [
    makeSlot('s1', 1, 1),
    makeSlot('s2', 2, 1),
    makeSlot('s3', 3, 1),
    makeSlot('s4', 4, 1),
    makeSlot('s5', 5, 1),
    makeSlot('s6', 6, 1),
  ];
}

function makeInput(overrides = {}) {
  return {
    eventId: 'evt-1',
    userId: 'usr-1',
    nowMs: NOW,
    mode: 'partial',
    requestedSlotIds: ['s1'],
    slots: makeBaseSlots(),
    ...overrides,
  };
}

describe('resolvePolicy', () => {
  it('returns documented defaults when policy is omitted', () => {
    const p = resolvePolicy();
    assert.deepEqual(p, {
      maxSlotsPerUser: DEFAULT_MAX_SLOTS_PER_USER,
      cooldownMs: DEFAULT_COOLDOWN_MS,
      maxD1WritesPerRequest: DEFAULT_MAX_D1_WRITES_PER_REQUEST,
      d1WritesPerReservation: DEFAULT_D1_WRITES_PER_RESERVATION,
      d1BaseWriteOverhead: DEFAULT_D1_BASE_WRITE_OVERHEAD,
      maxBatchSize: DEFAULT_MAX_BATCH_SIZE,
      allowAdjacentWindows: true,
    });
  });

  it('overrides selected fields while keeping remaining defaults', () => {
    const p = resolvePolicy({ maxSlotsPerUser: 3, allowAdjacentWindows: false });
    assert.equal(p.maxSlotsPerUser, 3);
    assert.equal(p.allowAdjacentWindows, false);
    assert.equal(p.cooldownMs, DEFAULT_COOLDOWN_MS);
    assert.equal(p.maxD1WritesPerRequest, DEFAULT_MAX_D1_WRITES_PER_REQUEST);
  });

  it('accepts zero for quota, cooldown, and D1 write costs', () => {
    const p = resolvePolicy({
      maxSlotsPerUser: 0,
      cooldownMs: 0,
      maxD1WritesPerRequest: 0,
      d1WritesPerReservation: 0,
      d1BaseWriteOverhead: 0,
      maxBatchSize: 1,
    });
    assert.equal(p.maxSlotsPerUser, 0);
    assert.equal(p.cooldownMs, 0);
    assert.equal(p.maxD1WritesPerRequest, 0);
    assert.equal(p.d1WritesPerReservation, 0);
    assert.equal(p.d1BaseWriteOverhead, 0);
  });

  it('rejects null policy', () => {
    assert.throws(() => resolvePolicy(null), (err) => {
      return err instanceof SlotReservationGuardError && err.code === 'INVALID_POLICY';
    });
  });

  it('rejects negative maxSlotsPerUser', () => {
    assert.throws(() => resolvePolicy({ maxSlotsPerUser: -1 }), SlotReservationGuardError);
  });

  it('rejects non-integer cooldownMs', () => {
    assert.throws(() => resolvePolicy({ cooldownMs: 1.5 }), SlotReservationGuardError);
  });

  it('rejects NaN maxD1WritesPerRequest', () => {
    assert.throws(() => resolvePolicy({ maxD1WritesPerRequest: Number.NaN }), SlotReservationGuardError);
  });

  it('rejects Infinity d1WritesPerReservation', () => {
    assert.throws(() => resolvePolicy({ d1WritesPerReservation: Number.POSITIVE_INFINITY }), SlotReservationGuardError);
  });

  it('rejects negative d1BaseWriteOverhead', () => {
    assert.throws(() => resolvePolicy({ d1BaseWriteOverhead: -2 }), SlotReservationGuardError);
  });

  it('rejects maxBatchSize equal to 0', () => {
    assert.throws(() => resolvePolicy({ maxBatchSize: 0 }), (err) => {
      return err instanceof SlotReservationGuardError && err.code === 'INVALID_POLICY';
    });
  });

  it('rejects negative maxBatchSize', () => {
    assert.throws(() => resolvePolicy({ maxBatchSize: -3 }), SlotReservationGuardError);
  });
});

describe('doTimeWindowsOverlap', () => {
  it('detects partial overlap', () => {
    assert.equal(doTimeWindowsOverlap(100, 200, 150, 250), true);
  });

  it('detects reverse partial overlap', () => {
    assert.equal(doTimeWindowsOverlap(150, 250, 100, 200), true);
  });

  it('detects full containment', () => {
    assert.equal(doTimeWindowsOverlap(100, 300, 150, 200), true);
  });

  it('detects identical windows', () => {
    assert.equal(doTimeWindowsOverlap(100, 200, 100, 200), true);
  });

  it('allows adjacent windows by default', () => {
    assert.equal(doTimeWindowsOverlap(100, 200, 200, 300), false);
    assert.equal(doTimeWindowsOverlap(200, 300, 100, 200), false);
  });

  it('flags adjacent windows when allowAdjacent is false', () => {
    assert.equal(doTimeWindowsOverlap(100, 200, 200, 300, false), true);
    assert.equal(doTimeWindowsOverlap(200, 300, 100, 200, false), true);
  });

  it('returns false for disjoint windows', () => {
    assert.equal(doTimeWindowsOverlap(100, 200, 300, 400), false);
  });

  it('returns false for zero-length or inverted windows', () => {
    assert.equal(doTimeWindowsOverlap(100, 100, 100, 200), false);
    assert.equal(doTimeWindowsOverlap(200, 100, 100, 200), false);
  });

  it('returns false for non-finite timestamps', () => {
    assert.equal(doTimeWindowsOverlap(Number.NaN, 200, 100, 200), false);
    assert.equal(doTimeWindowsOverlap(100, Number.POSITIVE_INFINITY, 100, 200), false);
  });
});

describe('computeCooldownRemainingMs', () => {
  it('returns 0 when cooldownMs is 0', () => {
    assert.equal(computeCooldownRemainingMs(NOW, NOW - 1000, 0), 0);
  });

  it('returns 0 when lastUserReservationAtMs is null or undefined', () => {
    assert.equal(computeCooldownRemainingMs(NOW, null, 10_000), 0);
    assert.equal(computeCooldownRemainingMs(NOW, undefined, 10_000), 0);
  });

  it('returns 0 when lastUserReservationAtMs is non-finite', () => {
    assert.equal(computeCooldownRemainingMs(NOW, Number.NaN, 10_000), 0);
  });

  it('returns exact remaining cooldown when active', () => {
    assert.equal(computeCooldownRemainingMs(NOW, NOW - 3_500, 10_000), 6_500);
  });

  it('returns 0 at exact cooldown expiration boundary', () => {
    assert.equal(computeCooldownRemainingMs(NOW, NOW - 10_000, 10_000), 0);
  });

  it('returns 0 after cooldown has elapsed', () => {
    assert.equal(computeCooldownRemainingMs(NOW, NOW - 15_000, 10_000), 0);
  });

  it('returns full cooldown if lastUserReservationAtMs is in the future', () => {
    assert.equal(computeCooldownRemainingMs(NOW, NOW + 5_000, 10_000), 10_000);
  });
});

describe('computeIdempotencyFingerprint', () => {
  const policy = resolvePolicy();

  it('produces a 32-character lowercase hex digest', () => {
    const fp = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', ['s1', 's2'], policy);
    assert.match(fp, /^[0-9a-f]{32}$/);
  });

  it('is deterministic and order-independent', () => {
    const a = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', ['s2', 's1'], policy);
    const b = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', ['s1', 's2'], policy);
    assert.equal(a, b);
  });

  it('deduplicates and trims slot IDs', () => {
    const a = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', [' s1 ', 's1', ''], policy);
    const b = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', ['s1'], policy);
    assert.equal(a, b);
  });

  it('changes when eventId differs', () => {
    const a = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', ['s1'], policy);
    const b = computeIdempotencyFingerprint('evt-2', 'usr-1', 'partial', ['s1'], policy);
    assert.notEqual(a, b);
  });

  it('changes when userId differs', () => {
    const a = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', ['s1'], policy);
    const b = computeIdempotencyFingerprint('evt-1', 'usr-2', 'partial', ['s1'], policy);
    assert.notEqual(a, b);
  });

  it('changes when mode differs', () => {
    const a = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', ['s1'], policy);
    const b = computeIdempotencyFingerprint('evt-1', 'usr-1', 'atomic', ['s1'], policy);
    assert.notEqual(a, b);
  });

  it('changes when policy changes', () => {
    const p2 = resolvePolicy({ maxSlotsPerUser: 9 });
    const a = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', ['s1'], policy);
    const b = computeIdempotencyFingerprint('evt-1', 'usr-1', 'partial', ['s1'], p2);
    assert.notEqual(a, b);
  });
});

describe('evaluateReservationBatch - empty & basic admission', () => {
  it('returns EMPTY status for empty request list', () => {
    const plan = evaluateReservationBatch(makeInput({ requestedSlotIds: [] }));
    assert.equal(plan.status, 'EMPTY');
    assert.deepEqual(plan.accepted, []);
    assert.deepEqual(plan.rejected, []);
    assert.equal(plan.estimatedD1Writes, 0);
    assert.equal(plan.remainingUserQuota, DEFAULT_MAX_SLOTS_PER_USER);
    assert.equal(plan.remainingD1WriteBudget, DEFAULT_MAX_D1_WRITES_PER_REQUEST);
  });

  it('accepts a single valid slot and computes D1 overhead', () => {
    const plan = evaluateReservationBatch(makeInput({ requestedSlotIds: ['s1'] }));
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.accepted.length, 1);
    assert.equal(plan.rejected.length, 0);
    assert.equal(plan.accepted[0].estimatedD1Writes, 3); // 1 base + 2 per reservation
    assert.equal(plan.estimatedD1Writes, 3);
    assert.equal(plan.remainingD1WriteBudget, 47);
    assert.equal(plan.remainingUserQuota, 4);
  });

  it('accepts multiple non-overlapping slots and charges base overhead only once', () => {
    const plan = evaluateReservationBatch(makeInput({ requestedSlotIds: ['s1', 's2', 's3'] }));
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.accepted.length, 3);
    assert.equal(plan.accepted[0].estimatedD1Writes, 3);
    assert.equal(plan.accepted[1].estimatedD1Writes, 2);
    assert.equal(plan.accepted[2].estimatedD1Writes, 2);
    assert.equal(plan.estimatedD1Writes, 7);
    assert.equal(plan.remainingUserQuota, 2);
  });

  it('trims whitespace around valid eventId, userId, and slotIds', () => {
    const plan = evaluateReservationBatch(makeInput({
      eventId: '  evt-1  ',
      userId: '  usr-1  ',
      requestedSlotIds: ['  s1  '],
    }));
    assert.equal(plan.eventId, 'evt-1');
    assert.equal(plan.userId, 'usr-1');
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.accepted[0].slotId, 's1');
  });
});

describe('evaluateReservationBatch - capacity boundaries', () => {
  it('accepts a slot with exactly 1 remaining capacity', () => {
    const slots = [makeSlot('s1', 1, 1, { capacity: 5, reservedCount: 4 })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.accepted.length, 1);
  });

  it('rejects a slot at exact full capacity with SLOT_FULL', () => {
    const slots = [makeSlot('s1', 1, 1, { capacity: 5, reservedCount: 5 })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_FULL);
  });

  it('rejects an overbooked slot with SLOT_FULL', () => {
    const slots = [makeSlot('s1', 1, 1, { capacity: 5, reservedCount: 7 })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_FULL);
  });

  it('rejects a zero-capacity slot with SLOT_FULL', () => {
    const slots = [makeSlot('s1', 1, 1, { capacity: 0, reservedCount: 0 })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_FULL);
  });

  it('accepts available slots and rejects full slots in partial mode', () => {
    const slots = [
      makeSlot('s1', 1, 1, { capacity: 2, reservedCount: 2 }),
      makeSlot('s2', 2, 1, { capacity: 2, reservedCount: 1 }),
    ];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1', 's2'] }));
    assert.equal(plan.status, 'PARTIAL');
    assert.deepEqual(plan.accepted.map((a) => a.slotId), ['s2']);
    assert.equal(plan.rejected[0].slotId, 's1');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_FULL);
  });
});

describe('evaluateReservationBatch - quota caps', () => {
  it('accepts up to exact per-user quota', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2', 's3'],
      policy: { maxSlotsPerUser: 3 },
    }));
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.accepted.length, 3);
    assert.equal(plan.remainingUserQuota, 0);
  });

  it('rejects slots exceeding per-user quota in partial mode', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2', 's3'],
      policy: { maxSlotsPerUser: 2 },
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.deepEqual(plan.accepted.map((a) => a.slotId), ['s1', 's2']);
    assert.equal(plan.rejected[0].slotId, 's3');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.USER_QUOTA_EXCEEDED);
    assert.equal(plan.remainingUserQuota, 0);
  });

  it('accounts for existing reservations when calculating remaining quota', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2'],
      existingReservations: [
        { slotId: 'prev-1', startMs: NOW + 10 * HOUR, endMs: NOW + 11 * HOUR },
        { slotId: 'prev-2', startMs: NOW + 12 * HOUR, endMs: NOW + 13 * HOUR },
      ],
      policy: { maxSlotsPerUser: 3 },
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.deepEqual(plan.accepted.map((a) => a.slotId), ['s1']);
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.USER_QUOTA_EXCEEDED);
    assert.equal(plan.remainingUserQuota, 0);
  });

  it('rejects all slots when maxSlotsPerUser is 0', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1'],
      policy: { maxSlotsPerUser: 0 },
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.USER_QUOTA_EXCEEDED);
  });

  it('reports 0 remainingUserQuota when existing reservations exceed policy', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: [],
      existingReservations: [
        { slotId: 'p1', startMs: NOW + 10 * HOUR, endMs: NOW + 11 * HOUR },
        { slotId: 'p2', startMs: NOW + 12 * HOUR, endMs: NOW + 13 * HOUR },
      ],
      policy: { maxSlotsPerUser: 1 },
    }));
    assert.equal(plan.remainingUserQuota, 0);
  });
});

describe('evaluateReservationBatch - duplicate & invalid slot IDs', () => {
  it('rejects duplicate slot IDs within the batch', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's1', 's2'],
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.deepEqual(plan.accepted.map((a) => a.slotId), ['s1', 's2']);
    assert.equal(plan.rejected.length, 1);
    assert.equal(plan.rejected[0].index, 1);
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.DUPLICATE_SLOT_ID);
  });

  it('detects duplicates even with surrounding whitespace', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', ' s1 '],
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.DUPLICATE_SLOT_ID);
  });

  it('rejects unknown slot IDs with SLOT_NOT_FOUND', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['does-not-exist'],
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_NOT_FOUND);
  });

  it('rejects empty string slot ID with INVALID_SLOT_ID', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: [''],
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.INVALID_SLOT_ID);
  });

  it('rejects whitespace-only slot ID with INVALID_SLOT_ID', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['   ', 's1'],
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.INVALID_SLOT_ID);
    assert.equal(plan.accepted[0].slotId, 's1');
  });

  it('rejects non-string slot ID with INVALID_SLOT_ID', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: [123, 's1'],
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.INVALID_SLOT_ID);
    assert.equal(plan.accepted[0].slotId, 's1');
  });

  it('rejects slot that user already reserved with ALREADY_RESERVED', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1'],
      existingReservations: [{ slotId: 's1', startMs: NOW + HOUR, endMs: NOW + 2 * HOUR }],
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.ALREADY_RESERVED);
  });
});

describe('evaluateReservationBatch - slot windows (closed, expired, not open yet, invalid)', () => {
  it('rejects explicitly closed slot with SLOT_CLOSED', () => {
    const slots = [makeSlot('s1', 1, 1, { isClosed: true })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_CLOSED);
  });

  it('rejects slot before opensAtMs with SLOT_NOT_OPEN_YET', () => {
    const slots = [makeSlot('s1', 2, 1, { opensAtMs: NOW + 5 * MIN })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_NOT_OPEN_YET);
  });

  it('accepts slot at exact opensAtMs boundary', () => {
    const slots = [makeSlot('s1', 2, 1, { opensAtMs: NOW })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.status, 'ACCEPTED');
  });

  it('rejects slot at exact closesAtMs boundary with SLOT_CLOSED', () => {
    const slots = [makeSlot('s1', 2, 1, { closesAtMs: NOW })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_CLOSED);
  });

  it('rejects slot after closesAtMs with SLOT_CLOSED', () => {
    const slots = [makeSlot('s1', 2, 1, { closesAtMs: NOW - 1000 })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_CLOSED);
  });

  it('rejects slot that already ended with SLOT_EXPIRED', () => {
    const slots = [makeSlot('s1', -2, 1)];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_EXPIRED);
  });

  it('rejects slot ending at exact nowMs with SLOT_EXPIRED', () => {
    const slots = [makeSlot('s1', -1, 1)];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_EXPIRED);
  });

  it('rejects slot with inverted start/end times with INVALID_SLOT_WINDOW', () => {
    const slots = [{ id: 's1', startMs: NOW + 2 * HOUR, endMs: NOW + HOUR, capacity: 5, reservedCount: 0 }];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.INVALID_SLOT_WINDOW);
  });

  it('rejects slot with negative capacity with INVALID_SLOT_WINDOW', () => {
    const slots = [makeSlot('s1', 1, 1, { capacity: -1 })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.INVALID_SLOT_WINDOW);
  });

  it('rejects slot with negative reservedCount with INVALID_SLOT_WINDOW', () => {
    const slots = [makeSlot('s1', 1, 1, { reservedCount: -1 })];
    const plan = evaluateReservationBatch(makeInput({ slots, requestedSlotIds: ['s1'] }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.INVALID_SLOT_WINDOW);
  });
});

describe('evaluateReservationBatch - time-window overlaps', () => {
  it('rejects slot overlapping an existing user reservation', () => {
    const slots = [makeSlot('s1', 2, 2)]; // [2h, 4h)
    const plan = evaluateReservationBatch(makeInput({
      slots,
      requestedSlotIds: ['s1'],
      existingReservations: [{ slotId: 'old', startMs: NOW + 3 * HOUR, endMs: NOW + 5 * HOUR }],
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.TIME_WINDOW_OVERLAP_EXISTING);
    assert.equal(plan.rejected[0].conflictsWithSlotId, 'old');
  });

  it('rejects slot overlapping an earlier accepted slot in the same batch', () => {
    const slots = [
      makeSlot('s1', 1, 2), // [1h, 3h)
      makeSlot('s2', 2, 2), // [2h, 4h) overlaps s1
      makeSlot('s3', 3, 1), // [3h, 4h) adjacent to s1 (should pass!)
    ];
    const plan = evaluateReservationBatch(makeInput({
      slots,
      requestedSlotIds: ['s1', 's2', 's3'],
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.deepEqual(plan.accepted.map((a) => a.slotId), ['s1', 's3']);
    assert.equal(plan.rejected[0].slotId, 's2');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.TIME_WINDOW_OVERLAP_BATCH);
    assert.equal(plan.rejected[0].conflictsWithSlotId, 's1');
  });

  it('rejects adjacent slots when allowAdjacentWindows is false', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2'],
      policy: { allowAdjacentWindows: false },
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.deepEqual(plan.accepted.map((a) => a.slotId), ['s1']);
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.TIME_WINDOW_OVERLAP_BATCH);
  });

  it('accepts adjacent slots when allowAdjacentWindows is true', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2'],
      policy: { allowAdjacentWindows: true },
    }));
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.accepted.length, 2);
  });
});

describe('evaluateReservationBatch - cooldown window', () => {
  it('rejects all valid slots when cooldown is active', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2'],
      lastUserReservationAtMs: NOW - 4_000,
      policy: { cooldownMs: 10_000 },
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.cooldownRemainingMs, 6_000);
    assert.equal(plan.rejected.length, 2);
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.COOLDOWN_ACTIVE);
    assert.equal(plan.rejected[1].reason, REJECTION_REASONS.COOLDOWN_ACTIVE);
  });

  it('allows reservations at exact cooldown end', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1'],
      lastUserReservationAtMs: NOW - 10_000,
      policy: { cooldownMs: 10_000 },
    }));
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.cooldownRemainingMs, 0);
  });
});

describe('evaluateReservationBatch - D1 ZERO_1102 write budget caps', () => {
  it('accepts up to exact D1 write cap', () => {
    // base=1, per=2 -> 2 slots = 5 writes
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2'],
      policy: { maxD1WritesPerRequest: 5, d1BaseWriteOverhead: 1, d1WritesPerReservation: 2 },
    }));
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.estimatedD1Writes, 5);
    assert.equal(plan.remainingD1WriteBudget, 0);
  });

  it('rejects slots exceeding D1 write cap in partial mode', () => {
    // base=1, per=2 -> 2 slots = 5 writes, 3rd = 7 writes > 6
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2', 's3'],
      policy: { maxD1WritesPerRequest: 6, d1BaseWriteOverhead: 1, d1WritesPerReservation: 2 },
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.deepEqual(plan.accepted.map((a) => a.slotId), ['s1', 's2']);
    assert.equal(plan.rejected[0].slotId, 's3');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.D1_WRITE_BUDGET_EXCEEDED);
    assert.equal(plan.estimatedD1Writes, 5);
    assert.equal(plan.remainingD1WriteBudget, 1);
  });

  it('rejects even the first slot when budget cannot cover base + 1 reservation', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1'],
      policy: { maxD1WritesPerRequest: 2, d1BaseWriteOverhead: 1, d1WritesPerReservation: 2 },
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.D1_WRITE_BUDGET_EXCEEDED);
    assert.equal(plan.estimatedD1Writes, 0);
  });

  it('handles zero d1WritesPerReservation cleanly', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2'],
      policy: { maxD1WritesPerRequest: 1, d1BaseWriteOverhead: 1, d1WritesPerReservation: 0 },
    }));
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.estimatedD1Writes, 1);
    assert.equal(plan.remainingD1WriteBudget, 0);
  });
});

describe('evaluateReservationBatch - atomic vs partial modes', () => {
  it('accepts entire batch in atomic mode when all slots are valid', () => {
    const plan = evaluateReservationBatch(makeInput({
      mode: 'atomic',
      requestedSlotIds: ['s1', 's2'],
    }));
    assert.equal(plan.status, 'ACCEPTED');
    assert.equal(plan.accepted.length, 2);
    assert.equal(plan.rejected.length, 0);
  });

  it('rolls back provisionally accepted items in atomic mode when one fails', () => {
    const slots = [
      makeSlot('s1', 1, 1),
      makeSlot('s2', 2, 1, { capacity: 1, reservedCount: 1 }),
      makeSlot('s3', 3, 1),
    ];
    const plan = evaluateReservationBatch(makeInput({
      mode: 'atomic',
      slots,
      requestedSlotIds: ['s1', 's2', 's3'],
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.deepEqual(plan.accepted, []);
    assert.equal(plan.estimatedD1Writes, 0);
    assert.equal(plan.remainingD1WriteBudget, DEFAULT_MAX_D1_WRITES_PER_REQUEST);
    assert.equal(plan.remainingUserQuota, DEFAULT_MAX_SLOTS_PER_USER);
    assert.deepEqual(
      plan.rejected.map((r) => [r.index, r.slotId, r.reason]),
      [
        [0, 's1', REJECTION_REASONS.ATOMIC_ROLLBACK],
        [1, 's2', REJECTION_REASONS.SLOT_FULL],
        [2, 's3', REJECTION_REASONS.ATOMIC_ROLLBACK],
      ],
    );
  });

  it('rolls back atomic batch on D1 write budget overflow', () => {
    const plan = evaluateReservationBatch(makeInput({
      mode: 'atomic',
      requestedSlotIds: ['s1', 's2', 's3'],
      policy: { maxD1WritesPerRequest: 5, d1BaseWriteOverhead: 1, d1WritesPerReservation: 2 },
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.deepEqual(plan.accepted, []);
    assert.equal(plan.estimatedD1Writes, 0);
    assert.equal(plan.rejected.find((r) => r.slotId === 's3').reason, REJECTION_REASONS.D1_WRITE_BUDGET_EXCEEDED);
    assert.equal(plan.rejected.find((r) => r.slotId === 's1').reason, REJECTION_REASONS.ATOMIC_ROLLBACK);
  });

  it('does not add ATOMIC_ROLLBACK when all items already failed individually', () => {
    const slots = [makeSlot('s1', 1, 1, { isClosed: true })];
    const plan = evaluateReservationBatch(makeInput({
      mode: 'atomic',
      slots,
      requestedSlotIds: ['s1', 'missing'],
    }));
    assert.equal(plan.status, 'REJECTED');
    assert.equal(plan.rejected.length, 2);
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_CLOSED);
    assert.equal(plan.rejected[1].reason, REJECTION_REASONS.SLOT_NOT_FOUND);
  });
});

describe('evaluateReservationBatch - invalid top-level inputs', () => {
  it('throws on null input', () => {
    assert.throws(() => evaluateReservationBatch(null), SlotReservationGuardError);
  });

  it('throws INVALID_EVENT_ID on blank eventId', () => {
    assert.throws(() => evaluateReservationBatch(makeInput({ eventId: '   ' })), (e) => {
      return e instanceof SlotReservationGuardError && e.code === 'INVALID_EVENT_ID';
    });
  });

  it('throws INVALID_USER_ID on empty userId', () => {
    assert.throws(() => evaluateReservationBatch(makeInput({ userId: '' })), (e) => {
      return e instanceof SlotReservationGuardError && e.code === 'INVALID_USER_ID';
    });
  });

  it('throws INVALID_TIMESTAMP on negative nowMs', () => {
    assert.throws(() => evaluateReservationBatch(makeInput({ nowMs: -1 })), (e) => {
      return e instanceof SlotReservationGuardError && e.code === 'INVALID_TIMESTAMP';
    });
  });

  it('throws INVALID_TIMESTAMP on NaN nowMs', () => {
    assert.throws(() => evaluateReservationBatch(makeInput({ nowMs: Number.NaN })), (e) => {
      return e instanceof SlotReservationGuardError && e.code === 'INVALID_TIMESTAMP';
    });
  });

  it('throws INVALID_MODE on unknown mode', () => {
    assert.throws(() => evaluateReservationBatch(makeInput({ mode: 'best-effort' })), (e) => {
      return e instanceof SlotReservationGuardError && e.code === 'INVALID_MODE';
    });
  });

  it('throws INVALID_REQUEST_LIST when requestedSlotIds is not an array', () => {
    assert.throws(() => evaluateReservationBatch(makeInput({ requestedSlotIds: 's1' })), (e) => {
      return e instanceof SlotReservationGuardError && e.code === 'INVALID_REQUEST_LIST';
    });
  });

  it('throws INVALID_SLOT_LIST when slots is not an array', () => {
    assert.throws(() => evaluateReservationBatch(makeInput({ slots: null })), (e) => {
      return e instanceof SlotReservationGuardError && e.code === 'INVALID_SLOT_LIST';
    });
  });

  it('throws BATCH_SIZE_EXCEEDED when batch exceeds maxBatchSize', () => {
    assert.throws(
      () => evaluateReservationBatch(makeInput({
        requestedSlotIds: ['s1', 's2', 's3'],
        policy: { maxBatchSize: 2 },
      })),
      (e) => e instanceof SlotReservationGuardError && e.code === 'BATCH_SIZE_EXCEEDED',
    );
  });
});

describe('summarizeSlotViewerPanel', () => {
  it('returns empty summary for event with no slots', () => {
    const summary = summarizeSlotViewerPanel({
      eventId: 'evt-1',
      userId: 'usr-1',
      nowMs: NOW,
      slots: [],
    });
    assert.equal(summary.totalSlots, 0);
    assert.equal(summary.openSlots, 0);
    assert.equal(summary.reservableSlots, 0);
    assert.equal(summary.maxReservationsAllowedNow, DEFAULT_MAX_SLOTS_PER_USER);
    assert.deepEqual(summary.items, []);
  });

  it('classifies OPEN, FULL, CLOSED, EXPIRED, and NOT_OPEN_YET accurately', () => {
    const slots = [
      makeSlot('open', 1, 1, { capacity: 5, reservedCount: 2 }),
      makeSlot('full', 2, 1, { capacity: 5, reservedCount: 5 }),
      makeSlot('closed', 3, 1, { isClosed: true }),
      makeSlot('expired', -2, 1),
      makeSlot('future', 4, 1, { opensAtMs: NOW + 10 * MIN }),
    ];
    const summary = summarizeSlotViewerPanel({
      eventId: 'evt-1',
      userId: 'usr-1',
      nowMs: NOW,
      slots,
    });
    assert.equal(summary.totalSlots, 5);
    assert.equal(summary.openSlots, 1);
    assert.equal(summary.reservableSlots, 1);
    assert.equal(summary.fullSlots, 1);
    assert.equal(summary.closedOrExpiredSlots, 3);

    const byId = Object.fromEntries(summary.items.map((i) => [i.slotId, i]));
    assert.equal(byId.open.status, 'OPEN');
    assert.equal(byId.open.canReserve, true);
    assert.equal(byId.open.remainingCapacity, 3);
    assert.equal(byId.open.disabledReason, null);

    assert.equal(byId.full.status, 'FULL');
    assert.equal(byId.full.canReserve, false);
    assert.equal(byId.full.disabledReason, REJECTION_REASONS.SLOT_FULL);

    assert.equal(byId.closed.status, 'CLOSED');
    assert.equal(byId.expired.status, 'EXPIRED');
    assert.equal(byId.future.status, 'NOT_OPEN_YET');
  });

  it('marks ALREADY_RESERVED and OVERLAPPING slots', () => {
    const slots = [
      makeSlot('r1', 1, 2),
      makeSlot('ov', 2, 2),
      makeSlot('adj', 3, 1),
    ];
    const summary = summarizeSlotViewerPanel({
      eventId: 'evt-1',
      userId: 'usr-1',
      nowMs: NOW,
      slots,
      existingReservations: [{ slotId: 'r1', startMs: NOW + HOUR, endMs: NOW + 3 * HOUR }],
    });
    const byId = Object.fromEntries(summary.items.map((i) => [i.slotId, i]));
    assert.equal(byId.r1.status, 'ALREADY_RESERVED');
    assert.equal(byId.ov.status, 'OVERLAPPING');
    assert.equal(byId.adj.status, 'OPEN');
    assert.equal(byId.adj.canReserve, true);
  });

  it('locks all otherwise-open slots when cooldown is active', () => {
    const summary = summarizeSlotViewerPanel({
      eventId: 'evt-1',
      userId: 'usr-1',
      nowMs: NOW,
      slots: [makeSlot('s1', 1, 1)],
      lastUserReservationAtMs: NOW - 2_000,
      policy: { cooldownMs: 10_000 },
    });
    assert.equal(summary.cooldownRemainingMs, 8_000);
    assert.equal(summary.maxReservationsAllowedNow, 0);
    assert.equal(summary.items[0].status, 'COOLDOWN_LOCKED');
    assert.equal(summary.items[0].canReserve, false);
    assert.equal(summary.items[0].disabledReason, REJECTION_REASONS.COOLDOWN_ACTIVE);
  });

  it('marks open slots QUOTA_REACHED when remainingUserQuota is 0', () => {
    const summary = summarizeSlotViewerPanel({
      eventId: 'evt-1',
      userId: 'usr-1',
      nowMs: NOW,
      slots: [makeSlot('s1', 1, 1)],
      existingReservations: [{ slotId: 'prev', startMs: NOW + 10 * HOUR, endMs: NOW + 11 * HOUR }],
      policy: { maxSlotsPerUser: 1 },
    });
    assert.equal(summary.remainingUserQuota, 0);
    assert.equal(summary.maxReservationsAllowedNow, 0);
    assert.equal(summary.items[0].status, 'QUOTA_REACHED');
    assert.equal(summary.items[0].disabledReason, REJECTION_REASONS.USER_QUOTA_EXCEEDED);
  });

  it('marks INVALID_WINDOW on malformed slot', () => {
    const summary = summarizeSlotViewerPanel({
      eventId: 'evt-1',
      userId: 'usr-1',
      nowMs: NOW,
      slots: [{ id: 'bad', startMs: NOW + 2 * HOUR, endMs: NOW + HOUR, capacity: 5, reservedCount: 0 }],
    });
    assert.equal(summary.items[0].status, 'INVALID_WINDOW');
    assert.equal(summary.items[0].canReserve, false);
    assert.equal(summary.items[0].disabledReason, REJECTION_REASONS.INVALID_SLOT_WINDOW);
  });

  it('caps maxReservationsAllowedNow by D1 write budget', () => {
    const summary = summarizeSlotViewerPanel({
      eventId: 'evt-1',
      userId: 'usr-1',
      nowMs: NOW,
      slots: [makeSlot('s1', 1, 1)],
      policy: {
        maxSlotsPerUser: 10,
        maxBatchSize: 10,
        maxD1WritesPerRequest: 7,
        d1BaseWriteOverhead: 1,
        d1WritesPerReservation: 2,
      },
    });
    // (7 - 1) / 2 = 3
    assert.equal(summary.maxReservationsAllowedNow, 3);
  });

  it('marks open slots disabled with D1_WRITE_BUDGET_EXCEEDED when budget cannot fit 1 slot', () => {
    const summary = summarizeSlotViewerPanel({
      eventId: 'evt-1',
      userId: 'usr-1',
      nowMs: NOW,
      slots: [makeSlot('s1', 1, 1)],
      policy: {
        maxD1WritesPerRequest: 2,
        d1BaseWriteOverhead: 1,
        d1WritesPerReservation: 2,
      },
    });
    assert.equal(summary.maxReservationsAllowedNow, 0);
    assert.equal(summary.items[0].canReserve, false);
    assert.equal(summary.items[0].disabledReason, REJECTION_REASONS.D1_WRITE_BUDGET_EXCEEDED);
  });

  it('uses null label when slot label is omitted', () => {
    const slot = { id: 'no-label', startMs: NOW + HOUR, endMs: NOW + 2 * HOUR, capacity: 3, reservedCount: 1 };
    const summary = summarizeSlotViewerPanel({
      eventId: 'evt-1',
      userId: 'usr-1',
      nowMs: NOW,
      slots: [slot],
    });
    assert.equal(summary.items[0].label, null);
    assert.equal(summary.items[0].remainingCapacity, 2);
  });

  it('throws on invalid panel inputs', () => {
    assert.throws(() => summarizeSlotViewerPanel(null), SlotReservationGuardError);
    assert.throws(
      () => summarizeSlotViewerPanel({ eventId: '', userId: 'u', nowMs: NOW, slots: [] }),
      SlotReservationGuardError,
    );
    assert.throws(
      () => summarizeSlotViewerPanel({ eventId: 'e', userId: 'u', nowMs: NOW, slots: 'bad' }),
      SlotReservationGuardError,
    );
  });
});

describe('cross-cutting deterministic behavior & invariants', () => {
  it('never mutates input arrays or slot objects', () => {
    const slots = makeBaseSlots();
    const requestedSlotIds = ['s2', 's1'];
    const snapshotSlots = JSON.stringify(slots);
    const snapshotIds = JSON.stringify(requestedSlotIds);

    evaluateReservationBatch(makeInput({ slots, requestedSlotIds, mode: 'partial' }));
    evaluateReservationBatch(makeInput({ slots, requestedSlotIds, mode: 'atomic' }));

    assert.equal(JSON.stringify(slots), snapshotSlots);
    assert.equal(JSON.stringify(requestedSlotIds), snapshotIds);
  });

  it('keeps estimatedD1Writes + remainingD1WriteBudget === maxD1WritesPerRequest', () => {
    const plan = evaluateReservationBatch(makeInput({
      requestedSlotIds: ['s1', 's2', 's3'],
      policy: { maxD1WritesPerRequest: 15 },
    }));
    assert.equal(plan.estimatedD1Writes + plan.remainingD1WriteBudget, 15);
  });

  it('produces identical plans across repeated calls', () => {
    const input = makeInput({ requestedSlotIds: ['s1', 's2', 's1'] });
    assert.deepEqual(evaluateReservationBatch(input), evaluateReservationBatch(input));
  });

  it('allows non-overlapping slot after an overlapping slot is rejected', () => {
    const slots = [
      makeSlot('s1', 1, 2), // [1h, 3h) accepted
      makeSlot('s2', 1.5, 1), // [1.5h, 2.5h) rejected
      makeSlot('s3', 4, 1), // [4h, 5h) accepted
    ];
    const plan = evaluateReservationBatch(makeInput({
      slots,
      requestedSlotIds: ['s1', 's2', 's3'],
    }));
    assert.equal(plan.status, 'PARTIAL');
    assert.deepEqual(plan.accepted.map((a) => a.slotId), ['s1', 's3']);
    assert.equal(plan.rejected.length, 1);
    assert.equal(plan.rejected[0].slotId, 's2');
  });

  it('preserves original request index on accepted and rejected items', () => {
    const slots = [
      makeSlot('s1', 1, 1),
      makeSlot('s2', 2, 1, { isClosed: true }),
      makeSlot('s3', 3, 1),
    ];
    const plan = evaluateReservationBatch(makeInput({
      slots,
      requestedSlotIds: ['s1', 's2', 's3'],
    }));
    assert.deepEqual(plan.accepted.map((a) => a.index), [0, 2]);
    assert.deepEqual(plan.rejected.map((r) => r.index), [1]);
  });

  it('supports cooldown_active overriding overlap/quota checks only after capacity/window checks', () => {
    const slots = [makeSlot('s1', 1, 1, { isClosed: true }), makeSlot('s2', 2, 1)];
    const plan = evaluateReservationBatch(makeInput({
      slots,
      requestedSlotIds: ['s1', 's2'],
      lastUserReservationAtMs: NOW - 1000,
      policy: { cooldownMs: 5000 },
    }));
    assert.equal(plan.rejected[0].reason, REJECTION_REASONS.SLOT_CLOSED);
    assert.equal(plan.rejected[1].reason, REJECTION_REASONS.COOLDOWN_ACTIVE);
  });
});
