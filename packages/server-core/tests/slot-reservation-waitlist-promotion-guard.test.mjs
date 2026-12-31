import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_MAX_ID_LENGTH,
  DEFAULT_MAX_PRIORITY,
  DEFAULT_MAX_PROMOTIONS_PER_SWEEP,
  DEFAULT_MAX_WAITLIST_DEPTH,
  DEFAULT_MIN_PRIORITY,
  DEFAULT_PROMOTION_OFFER_TTL_MS,
  MAX_VALID_TIMESTAMP_MS,
  MIN_VALID_TIMESTAMP_MS,
  SlotWaitlistPromotionError,
  evaluateWaitlistPromotion,
  normalizeWaitlistEntry,
  planSlotWaitlistPromotions,
  selectWaitlistPromotionCandidates,
  validateWaitlistConfig,
} from '../src/slot/slot-reservation-waitlist-promotion-guard.ts';

const NOW = 1_767_200_000_000;
const EVENT_ID = 'evt_2026_alpha';

function makeEntry(overrides = {}) {
  return {
    entryId: 'wl_001',
    eventId: EVENT_ID,
    userId: 'usr_a',
    joinedAtMs: NOW - 60_000,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Constants & error class (1-5)
// ---------------------------------------------------------------------------

test('01: default constants have expected positive values', () => {
  assert.equal(DEFAULT_MAX_WAITLIST_DEPTH, 500);
  assert.equal(DEFAULT_PROMOTION_OFFER_TTL_MS, 900_000);
  assert.equal(DEFAULT_MAX_PROMOTIONS_PER_SWEEP, 25);
  assert.equal(DEFAULT_MAX_ID_LENGTH, 128);
  assert.equal(DEFAULT_MIN_PRIORITY, 0);
  assert.equal(DEFAULT_MAX_PRIORITY, 1000);
  assert.equal(MIN_VALID_TIMESTAMP_MS, 0);
  assert.equal(MAX_VALID_TIMESTAMP_MS, 8_640_000_000_000_000);
});

test('02: SlotWaitlistPromotionError exposes frozen code and details', () => {
  const details = { field: 'test', nested: { count: 2 } };
  const err = new SlotWaitlistPromotionError('INVALID_CONFIG', 'bad config', details);
  assert.ok(err instanceof Error);
  assert.ok(err instanceof SlotWaitlistPromotionError);
  assert.equal(err.name, 'SlotWaitlistPromotionError');
  assert.equal(err.code, 'INVALID_CONFIG');
  assert.equal(err.message, 'bad config');
  assert.deepEqual(err.details, { field: 'test', nested: { count: 2 } });
  assert.equal(Object.isFrozen(err), true);
  assert.equal(Object.isFrozen(err.details), true);
  assert.equal(Object.isFrozen(err.details.nested), true);
});

test('03: SlotWaitlistPromotionError clones details so caller mutation does not leak', () => {
  const details = { list: ['a'] };
  const err = new SlotWaitlistPromotionError('INVALID_INPUT', 'oops', details);
  details.list.push('b');
  assert.deepEqual(err.details.list, ['a']);
});

test('04: SlotWaitlistPromotionError defaults details to empty frozen object', () => {
  const err = new SlotWaitlistPromotionError('INVALID_ID', 'missing');
  assert.deepEqual(err.details, {});
  assert.equal(Object.isFrozen(err.details), true);
});

test('05: mutating frozen SlotWaitlistPromotionError throws in strict mode', () => {
  const err = new SlotWaitlistPromotionError('INVALID_ID', 'bad');
  assert.throws(() => {
    err.code = 'INVALID_INPUT';
  }, TypeError);
});

// ---------------------------------------------------------------------------
// validateWaitlistConfig (6-16)
// ---------------------------------------------------------------------------

test('06: validateWaitlistConfig returns defaults when omitted', () => {
  const cfg = validateWaitlistConfig();
  assert.deepEqual(cfg, {
    maxWaitlistDepth: DEFAULT_MAX_WAITLIST_DEPTH,
    offerTtlMs: DEFAULT_PROMOTION_OFFER_TTL_MS,
    maxPromotionsPerSweep: DEFAULT_MAX_PROMOTIONS_PER_SWEEP,
    maxIdLength: DEFAULT_MAX_ID_LENGTH,
    minPriority: DEFAULT_MIN_PRIORITY,
    maxPriority: DEFAULT_MAX_PRIORITY,
    strictDepth: true,
  });
  assert.equal(Object.isFrozen(cfg), true);
});

test('07: validateWaitlistConfig accepts valid custom overrides', () => {
  const cfg = validateWaitlistConfig({
    maxWaitlistDepth: 10,
    offerTtlMs: 30_000,
    maxPromotionsPerSweep: 3,
    maxIdLength: 64,
    minPriority: -5,
    maxPriority: 50,
    strictDepth: false,
  });
  assert.equal(cfg.maxWaitlistDepth, 10);
  assert.equal(cfg.offerTtlMs, 30_000);
  assert.equal(cfg.maxPromotionsPerSweep, 3);
  assert.equal(cfg.maxIdLength, 64);
  assert.equal(cfg.minPriority, -5);
  assert.equal(cfg.maxPriority, 50);
  assert.equal(cfg.strictDepth, false);
});

test('08: validateWaitlistConfig allows maxPromotionsPerSweep = 0 (kill-switch)', () => {
  const cfg = validateWaitlistConfig({ maxPromotionsPerSweep: 0 });
  assert.equal(cfg.maxPromotionsPerSweep, 0);
});

test('09: validateWaitlistConfig rejects non-object config', () => {
  assert.throws(
    () => validateWaitlistConfig(null),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_CONFIG',
  );
  assert.throws(
    () => validateWaitlistConfig([]),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_CONFIG',
  );
});

test('10: validateWaitlistConfig rejects maxWaitlistDepth < 1 or non-integer', () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '10']) {
    assert.throws(
      () => validateWaitlistConfig({ maxWaitlistDepth: bad }),
      (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_CONFIG',
    );
  }
});

test('11: validateWaitlistConfig rejects offerTtlMs <= 0 or oversized', () => {
  for (const bad of [0, -100, 12.3, Number.NaN, Number.POSITIVE_INFINITY, MAX_VALID_TIMESTAMP_MS + 1]) {
    assert.throws(
      () => validateWaitlistConfig({ offerTtlMs: bad }),
      (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_CONFIG',
    );
  }
});

test('12: validateWaitlistConfig rejects negative or non-integer maxPromotionsPerSweep', () => {
  for (const bad of [-1, 0.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => validateWaitlistConfig({ maxPromotionsPerSweep: bad }),
      (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_CONFIG',
    );
  }
});

test('13: validateWaitlistConfig rejects maxIdLength outside [1, 1024]', () => {
  for (const bad of [0, -5, 1025, 4.2, Number.NaN]) {
    assert.throws(
      () => validateWaitlistConfig({ maxIdLength: bad }),
      (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_CONFIG',
    );
  }
});

test('14: validateWaitlistConfig rejects minPriority > maxPriority', () => {
  assert.throws(
    () => validateWaitlistConfig({ minPriority: 10, maxPriority: 5 }),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_CONFIG',
  );
});

test('15: validateWaitlistConfig rejects non-boolean strictDepth', () => {
  assert.throws(
    () => validateWaitlistConfig({ strictDepth: 'true' }),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_CONFIG',
  );
});

test('16: validateWaitlistConfig accepts minPriority === maxPriority', () => {
  const cfg = validateWaitlistConfig({ minPriority: 5, maxPriority: 5 });
  assert.equal(cfg.minPriority, 5);
  assert.equal(cfg.maxPriority, 5);
});

// ---------------------------------------------------------------------------
// normalizeWaitlistEntry (17-29)
// ---------------------------------------------------------------------------

test('17: normalizeWaitlistEntry applies defaults and trims IDs', () => {
  const entry = normalizeWaitlistEntry({
    entryId: '  wl_1  ',
    eventId: `  ${EVENT_ID}  `,
    userId: '  usr_1  ',
    joinedAtMs: NOW - 1000,
  });
  assert.deepEqual(entry, {
    entryId: 'wl_1',
    eventId: EVENT_ID,
    userId: 'usr_1',
    joinedAtMs: NOW - 1000,
    priority: 0,
    expiresAtMs: null,
    preferredSlotIds: [],
    eligible: true,
  });
  assert.equal(Object.isFrozen(entry), true);
  assert.equal(Object.isFrozen(entry.preferredSlotIds), true);
});

test('18: normalizeWaitlistEntry deduplicates preferredSlotIds preserving order', () => {
  const entry = normalizeWaitlistEntry(
    makeEntry({ preferredSlotIds: [' s2 ', 's1', 's2', 's3', 's1'] }),
  );
  assert.deepEqual(entry.preferredSlotIds, ['s2', 's1', 's3']);
});

test('19: normalizeWaitlistEntry does not mutate caller preferredSlotIds', () => {
  const prefs = ['s1', 's2', 's1'];
  const input = makeEntry({ preferredSlotIds: prefs });
  normalizeWaitlistEntry(input);
  assert.deepEqual(prefs, ['s1', 's2', 's1']);
});

test('20: normalizeWaitlistEntry rejects non-plain object entry', () => {
  for (const bad of [null, undefined, [], 'entry', 42]) {
    assert.throws(
      () => normalizeWaitlistEntry(bad),
      (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_INPUT',
    );
  }
});

test('21: normalizeWaitlistEntry rejects empty or whitespace-only IDs', () => {
  for (const field of ['entryId', 'eventId', 'userId']) {
    for (const bad of ['', '   ', '\t\n']) {
      assert.throws(
        () => normalizeWaitlistEntry(makeEntry({ [field]: bad })),
        (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_ID',
      );
    }
  }
});

test('22: normalizeWaitlistEntry rejects oversized IDs', () => {
  const oversized = 'x'.repeat(DEFAULT_MAX_ID_LENGTH + 1);
  for (const field of ['entryId', 'eventId', 'userId']) {
    assert.throws(
      () => normalizeWaitlistEntry(makeEntry({ [field]: oversized })),
      (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_ID',
    );
  }
});

test('23: normalizeWaitlistEntry accepts exact maxIdLength ID', () => {
  const exact = 'a'.repeat(16);
  const entry = normalizeWaitlistEntry(makeEntry({ userId: exact }), { maxIdLength: 16 });
  assert.equal(entry.userId, exact);
});

test('24: normalizeWaitlistEntry rejects malformed joinedAtMs', () => {
  for (const bad of [-1, 1.1, Number.NaN, Number.POSITIVE_INFINITY, '1000', MAX_VALID_TIMESTAMP_MS + 1]) {
    assert.throws(
      () => normalizeWaitlistEntry(makeEntry({ joinedAtMs: bad })),
      (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_TIMESTAMP',
    );
  }
});

test('25: normalizeWaitlistEntry rejects expiresAtMs earlier than joinedAtMs', () => {
  assert.throws(
    () => normalizeWaitlistEntry(makeEntry({ joinedAtMs: NOW - 1000, expiresAtMs: NOW - 1001 })),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_TIMESTAMP',
  );
});

test('26: normalizeWaitlistEntry accepts expiresAtMs equal to joinedAtMs', () => {
  const entry = normalizeWaitlistEntry(makeEntry({ joinedAtMs: NOW - 1000, expiresAtMs: NOW - 1000 }));
  assert.equal(entry.expiresAtMs, NOW - 1000);
});

test('27: normalizeWaitlistEntry rejects priority outside configured bounds', () => {
  assert.throws(
    () => normalizeWaitlistEntry(makeEntry({ priority: -1 })),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_NUMBER',
  );
  assert.throws(
    () => normalizeWaitlistEntry(makeEntry({ priority: DEFAULT_MAX_PRIORITY + 1 })),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_NUMBER',
  );
  assert.throws(
    () => normalizeWaitlistEntry(makeEntry({ priority: 1.5 })),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_NUMBER',
  );
});

test('28: normalizeWaitlistEntry rejects non-array preferredSlotIds', () => {
  assert.throws(
    () => normalizeWaitlistEntry(makeEntry({ preferredSlotIds: 'slot_1' })),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_INPUT',
  );
});

test('29: normalizeWaitlistEntry rejects non-boolean eligible', () => {
  assert.throws(
    () => normalizeWaitlistEntry(makeEntry({ eligible: 1 })),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_INPUT',
  );
});

// ---------------------------------------------------------------------------
// selectWaitlistPromotionCandidates (30-46)
// ---------------------------------------------------------------------------

test('30: selects candidates in FIFO order when priorities tie', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    entries: [
      makeEntry({ entryId: 'e3', userId: 'u3', joinedAtMs: NOW - 100 }),
      makeEntry({ entryId: 'e1', userId: 'u1', joinedAtMs: NOW - 300 }),
      makeEntry({ entryId: 'e2', userId: 'u2', joinedAtMs: NOW - 200 }),
    ],
  });
  assert.deepEqual(res.candidates.map((c) => c.userId), ['u1', 'u2', 'u3']);
  assert.equal(res.skipped.length, 0);
  assert.equal(res.evaluatedCount, 3);
});

test('31: orders by priority descending before joinedAtMs ascending', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    entries: [
      makeEntry({ entryId: 'e_low_old', userId: 'u_low', priority: 1, joinedAtMs: NOW - 10_000 }),
      makeEntry({ entryId: 'e_high_new', userId: 'u_high', priority: 10, joinedAtMs: NOW - 100 }),
      makeEntry({ entryId: 'e_mid', userId: 'u_mid', priority: 5, joinedAtMs: NOW - 5_000 }),
    ],
  });
  assert.deepEqual(res.candidates.map((c) => c.userId), ['u_high', 'u_mid', 'u_low']);
});

test('32: breaks priority and joinedAtMs ties using binary UTF-16 userId ascending', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    entries: [
      makeEntry({ entryId: 'e1', userId: 'user_b', priority: 5, joinedAtMs: NOW - 500 }),
      makeEntry({ entryId: 'e2', userId: 'user_A', priority: 5, joinedAtMs: NOW - 500 }),
      makeEntry({ entryId: 'e3', userId: 'user_a', priority: 5, joinedAtMs: NOW - 500 }),
      makeEntry({ entryId: 'e4', userId: 'user_1', priority: 5, joinedAtMs: NOW - 500 }),
    ],
  });
  // Binary UTF-16 order: '1' (49) < 'A' (65) < 'a' (97) < 'b' (98)
  assert.deepEqual(res.candidates.map((c) => c.userId), ['user_1', 'user_A', 'user_a', 'user_b']);
});

test('33: excludes users with active holds from array', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    activeHoldUserIds: ['u1'],
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', joinedAtMs: NOW - 300 }),
      makeEntry({ entryId: 'e2', userId: 'u2', joinedAtMs: NOW - 200 }),
    ],
  });
  assert.deepEqual(res.candidates.map((c) => c.userId), ['u2']);
  assert.deepEqual(res.skipped, [{ entryId: 'e1', userId: 'u1', reason: 'ACTIVE_HOLD' }]);
});

test('34: excludes users with active holds from Set', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    activeHoldUserIds: new Set(['u2']),
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', joinedAtMs: NOW - 300 }),
      makeEntry({ entryId: 'e2', userId: 'u2', joinedAtMs: NOW - 200 }),
    ],
  });
  assert.deepEqual(res.candidates.map((c) => c.userId), ['u1']);
  assert.deepEqual(res.skipped, [{ entryId: 'e2', userId: 'u2', reason: 'ACTIVE_HOLD' }]);
});

test('35: excludes duplicate lower-ranked user entries keeping highest-ranked', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    entries: [
      makeEntry({ entryId: 'e_old_low', userId: 'u1', priority: 1, joinedAtMs: NOW - 900 }),
      makeEntry({ entryId: 'e_new_high', userId: 'u1', priority: 10, joinedAtMs: NOW - 100 }),
      makeEntry({ entryId: 'e_u2', userId: 'u2', priority: 5, joinedAtMs: NOW - 500 }),
    ],
  });
  assert.deepEqual(res.candidates.map((c) => c.entryId), ['e_new_high', 'e_u2']);
  assert.deepEqual(res.skipped, [{ entryId: 'e_old_low', userId: 'u1', reason: 'DUPLICATE_USER' }]);
});

test('36: excludes suspended users and entries with eligible=false', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    suspendedUserIds: ['u2'],
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', eligible: false }),
      makeEntry({ entryId: 'e2', userId: 'u2', eligible: true }),
      makeEntry({ entryId: 'e3', userId: 'u3', eligible: true }),
    ],
  });
  assert.deepEqual(res.candidates.map((c) => c.userId), ['u3']);
  assert.equal(res.skipped.length, 2);
  assert.equal(res.skipped[0].reason, 'INELIGIBLE_USER');
  assert.equal(res.skipped[1].reason, 'INELIGIBLE_USER');
});

test('37: excludes expired entries including exact boundary expiresAtMs === nowMs', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    entries: [
      makeEntry({ entryId: 'e_past', userId: 'u1', expiresAtMs: NOW - 1 }),
      makeEntry({ entryId: 'e_exact', userId: 'u2', expiresAtMs: NOW }),
      makeEntry({ entryId: 'e_future', userId: 'u3', expiresAtMs: NOW + 1 }),
      makeEntry({ entryId: 'e_none', userId: 'u4', expiresAtMs: null }),
    ],
  });
  assert.deepEqual(res.candidates.map((c) => c.userId), ['u3', 'u4']);
  assert.deepEqual(res.skipped.map((s) => s.entryId), ['e_past', 'e_exact']);
  assert.ok(res.skipped.every((s) => s.reason === 'EXPIRED_ENTRY'));
});

test('38: duplicate user entry with expired higher-ranked row still allows valid later row', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    entries: [
      makeEntry({ entryId: 'e_exp', userId: 'u1', priority: 10, expiresAtMs: NOW - 1 }),
      makeEntry({ entryId: 'e_ok', userId: 'u1', priority: 1, expiresAtMs: NOW + 5000 }),
    ],
  });
  assert.deepEqual(res.candidates.map((c) => c.entryId), ['e_ok']);
  assert.deepEqual(res.skipped, [{ entryId: 'e_exp', userId: 'u1', reason: 'EXPIRED_ENTRY' }]);
});

test('39: skip precedence checks ACTIVE_HOLD before INELIGIBLE_USER and EXPIRED_ENTRY', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    activeHoldUserIds: ['u1'],
    suspendedUserIds: ['u1'],
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', eligible: false, expiresAtMs: NOW - 1 }),
    ],
  });
  assert.deepEqual(res.skipped, [{ entryId: 'e1', userId: 'u1', reason: 'ACTIVE_HOLD' }]);
});

test('40: rejects entry with mismatched eventId', () => {
  assert.throws(
    () =>
      selectWaitlistPromotionCandidates({
        eventId: EVENT_ID,
        nowMs: NOW,
        entries: [makeEntry({ eventId: 'evt_other' })],
      }),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_INPUT',
  );
});

test('41: rejects entry with joinedAtMs in the future relative to nowMs', () => {
  assert.throws(
    () =>
      selectWaitlistPromotionCandidates({
        eventId: EVENT_ID,
        nowMs: NOW,
        entries: [makeEntry({ joinedAtMs: NOW + 1 })],
      }),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_TIMESTAMP',
  );
});

test('42: rejects duplicate entryId', () => {
  assert.throws(
    () =>
      selectWaitlistPromotionCandidates({
        eventId: EVENT_ID,
        nowMs: NOW,
        entries: [
          makeEntry({ entryId: 'dup_1', userId: 'u1' }),
          makeEntry({ entryId: 'dup_1', userId: 'u2' }),
        ],
      }),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'DUPLICATE_ENTRY_ID',
  );
});

test('43: enforces maxWaitlistDepth when strictDepth is true (default)', () => {
  assert.throws(
    () =>
      selectWaitlistPromotionCandidates({
        eventId: EVENT_ID,
        nowMs: NOW,
        config: { maxWaitlistDepth: 2 },
        entries: [
          makeEntry({ entryId: 'e1', userId: 'u1' }),
          makeEntry({ entryId: 'e2', userId: 'u2' }),
          makeEntry({ entryId: 'e3', userId: 'u3' }),
        ],
      }),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'WAITLIST_DEPTH_EXCEEDED',
  );
});

test('44: allows exceeding maxWaitlistDepth when strictDepth is false', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    config: { maxWaitlistDepth: 2, strictDepth: false },
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1' }),
      makeEntry({ entryId: 'e2', userId: 'u2' }),
      makeEntry({ entryId: 'e3', userId: 'u3' }),
    ],
  });
  assert.equal(res.candidates.length, 3);
});

test('45: returns empty result for empty waitlist', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    entries: [],
  });
  assert.deepEqual(res.candidates, []);
  assert.deepEqual(res.skipped, []);
  assert.equal(res.evaluatedCount, 0);
});

test('46: tie-breaks duplicate user entries deterministically by entryId asc', () => {
  const res = selectWaitlistPromotionCandidates({
    eventId: EVENT_ID,
    nowMs: NOW,
    entries: [
      makeEntry({ entryId: 'e_b', userId: 'u1', priority: 2, joinedAtMs: NOW - 100 }),
      makeEntry({ entryId: 'e_a', userId: 'u1', priority: 2, joinedAtMs: NOW - 100 }),
    ],
  });
  assert.deepEqual(res.candidates.map((c) => c.entryId), ['e_a']);
  assert.deepEqual(res.skipped.map((s) => s.entryId), ['e_b']);
});

// ---------------------------------------------------------------------------
// planSlotWaitlistPromotions (47-60)
// ---------------------------------------------------------------------------

test('47: happy path promotes eligible candidates to released slots with TTL expiry', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['slot_1', 'slot_2'],
    config: { offerTtlMs: 600_000 },
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', joinedAtMs: NOW - 300 }),
      makeEntry({ entryId: 'e2', userId: 'u2', joinedAtMs: NOW - 200 }),
      makeEntry({ entryId: 'e3', userId: 'u3', joinedAtMs: NOW - 100 }),
    ],
  });
  assert.equal(plan.eventId, EVENT_ID);
  assert.equal(plan.nowMs, NOW);
  assert.equal(plan.offerExpiresAtMs, NOW + 600_000);
  assert.equal(plan.promotions.length, 2);
  assert.deepEqual(plan.promotions[0], {
    slotId: 'slot_1',
    entryId: 'e1',
    eventId: EVENT_ID,
    userId: 'u1',
    priority: 0,
    joinedAtMs: NOW - 300,
    offeredAtMs: NOW,
    offerExpiresAtMs: NOW + 600_000,
    rank: 1,
    matchedPreference: false,
  });
  assert.equal(plan.promotions[1].slotId, 'slot_2');
  assert.equal(plan.promotions[1].userId, 'u2');
  assert.equal(plan.promotions[1].rank, 2);
  assert.deepEqual(plan.remainingSlotIds, []);
  assert.deepEqual(plan.skipped, [{ entryId: 'e3', userId: 'u3', reason: 'NO_OPEN_SLOT' }]);
  assert.deepEqual(plan.telemetry, {
    openSlotCount: 2,
    totalEntries: 3,
    eligibleCandidateCount: 3,
    promotedCount: 2,
    skippedCount: 1,
    remainingOpenSlotCount: 0,
    sweepCapReached: false,
    skipReasons: {
      ACTIVE_HOLD: 0,
      DUPLICATE_USER: 0,
      INELIGIBLE_USER: 0,
      EXPIRED_ENTRY: 0,
      NO_OPEN_SLOT: 1,
      SWEEP_CAP_REACHED: 0,
    },
  });
});

test('48: honors candidate preferredSlotIds when available', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['slot_1', 'slot_2', 'slot_3'],
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', preferredSlotIds: ['slot_3'], joinedAtMs: NOW - 200 }),
      makeEntry({ entryId: 'e2', userId: 'u2', preferredSlotIds: ['slot_3', 'slot_2'], joinedAtMs: NOW - 100 }),
    ],
  });
  assert.equal(plan.promotions[0].slotId, 'slot_3');
  assert.equal(plan.promotions[0].matchedPreference, true);
  assert.equal(plan.promotions[1].slotId, 'slot_2');
  assert.equal(plan.promotions[1].matchedPreference, true);
  assert.deepEqual(plan.remainingSlotIds, ['slot_1']);
});

test('49: falls back to first open slot when preferred slot is unavailable', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['slot_open'],
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', preferredSlotIds: ['slot_taken'] }),
    ],
  });
  assert.equal(plan.promotions[0].slotId, 'slot_open');
  assert.equal(plan.promotions[0].matchedPreference, false);
});

test('50: enforces maxPromotionsPerSweep and marks remaining as SWEEP_CAP_REACHED', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['s1', 's2', 's3'],
    config: { maxPromotionsPerSweep: 1 },
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', joinedAtMs: NOW - 300 }),
      makeEntry({ entryId: 'e2', userId: 'u2', joinedAtMs: NOW - 200 }),
      makeEntry({ entryId: 'e3', userId: 'u3', joinedAtMs: NOW - 100 }),
    ],
  });
  assert.equal(plan.promotions.length, 1);
  assert.deepEqual(plan.remainingSlotIds, ['s2', 's3']);
  assert.equal(plan.telemetry.sweepCapReached, true);
  assert.equal(plan.telemetry.skipReasons.SWEEP_CAP_REACHED, 2);
});

test('51: maxPromotionsPerSweep = 0 promotes nobody and preserves all open slots', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['s1', 's2'],
    config: { maxPromotionsPerSweep: 0 },
    entries: [makeEntry({ entryId: 'e1', userId: 'u1' })],
  });
  assert.equal(plan.promotions.length, 0);
  assert.deepEqual(plan.remainingSlotIds, ['s1', 's2']);
  assert.equal(plan.telemetry.sweepCapReached, true);
  assert.equal(plan.skipped[0].reason, 'SWEEP_CAP_REACHED');
});

test('52: zero released slots leaves all eligible candidates skipped with NO_OPEN_SLOT', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: [],
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', joinedAtMs: NOW - 200 }),
      makeEntry({ entryId: 'e2', userId: 'u2', joinedAtMs: NOW - 100 }),
    ],
  });
  assert.equal(plan.promotions.length, 0);
  assert.equal(plan.telemetry.skipReasons.NO_OPEN_SLOT, 2);
  assert.equal(plan.telemetry.sweepCapReached, false);
});

test('53: rejects duplicate releasedSlotIds', () => {
  assert.throws(
    () =>
      planSlotWaitlistPromotions({
        eventId: EVENT_ID,
        nowMs: NOW,
        releasedSlotIds: ['s1', 's1'],
        entries: [],
      }),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'DUPLICATE_SLOT_ID',
  );
});

test('54: rejects offerExpiresAtMs overflowing MAX_VALID_TIMESTAMP_MS', () => {
  assert.throws(
    () =>
      planSlotWaitlistPromotions({
        eventId: EVENT_ID,
        nowMs: MAX_VALID_TIMESTAMP_MS - 10,
        releasedSlotIds: ['s1'],
        config: { offerTtlMs: 100 },
        entries: [],
      }),
    (err) => err instanceof SlotWaitlistPromotionError && err.code === 'INVALID_TIMESTAMP',
  );
});

test('55: exact TTL boundary nowMs + offerTtlMs === MAX_VALID_TIMESTAMP_MS succeeds', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: MAX_VALID_TIMESTAMP_MS - 100,
    releasedSlotIds: ['s1'],
    config: { offerTtlMs: 100 },
    entries: [],
  });
  assert.equal(plan.offerExpiresAtMs, MAX_VALID_TIMESTAMP_MS);
});

test('56: more released slots than candidates reports remainingSlotIds accurately', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['s1', 's2', 's3'],
    entries: [makeEntry({ entryId: 'e1', userId: 'u1' })],
  });
  assert.equal(plan.promotions.length, 1);
  assert.deepEqual(plan.remainingSlotIds, ['s2', 's3']);
  assert.equal(plan.telemetry.remainingOpenSlotCount, 2);
});

test('57: mixed skip reasons are all counted accurately in telemetry', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['s1'],
    activeHoldUserIds: ['u_hold'],
    suspendedUserIds: ['u_susp'],
    config: { maxPromotionsPerSweep: 1 },
    entries: [
      makeEntry({ entryId: 'e_hold', userId: 'u_hold', priority: 100 }),
      makeEntry({ entryId: 'e_susp', userId: 'u_susp', priority: 90 }),
      makeEntry({ entryId: 'e_exp', userId: 'u_exp', priority: 80, expiresAtMs: NOW - 1 }),
      makeEntry({ entryId: 'e_win', userId: 'u_ok', priority: 70 }),
      makeEntry({ entryId: 'e_dup', userId: 'u_ok', priority: 60 }),
      makeEntry({ entryId: 'e_noslot', userId: 'u_late', priority: 50 }),
    ],
  });
  assert.equal(plan.telemetry.promotedCount, 1);
  assert.equal(plan.promotions[0].userId, 'u_ok');
  assert.deepEqual(plan.telemetry.skipReasons, {
    ACTIVE_HOLD: 1,
    DUPLICATE_USER: 1,
    INELIGIBLE_USER: 1,
    EXPIRED_ENTRY: 1,
    NO_OPEN_SLOT: 1,
    SWEEP_CAP_REACHED: 0,
  });
  assert.equal(plan.telemetry.skippedCount, 5);
});

test('58: output plan is deeply frozen at every nesting level', () => {
  const plan = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['s1', 's2'],
    entries: [
      makeEntry({ entryId: 'e1', userId: 'u1', joinedAtMs: NOW - 200 }),
      makeEntry({ entryId: 'e2', userId: 'u2', joinedAtMs: NOW - 100, eligible: false }),
    ],
  });
  assert.equal(Object.isFrozen(plan), true);
  assert.equal(Object.isFrozen(plan.promotions), true);
  assert.equal(Object.isFrozen(plan.promotions[0]), true);
  assert.equal(Object.isFrozen(plan.skipped), true);
  assert.equal(Object.isFrozen(plan.skipped[0]), true);
  assert.equal(Object.isFrozen(plan.remainingSlotIds), true);
  assert.equal(Object.isFrozen(plan.telemetry), true);
  assert.equal(Object.isFrozen(plan.telemetry.skipReasons), true);
});

test('59: determinism — identical inputs in reversed order produce identical plans', () => {
  const entries = [
    makeEntry({ entryId: 'e1', userId: 'u_c', priority: 5, joinedAtMs: NOW - 500 }),
    makeEntry({ entryId: 'e2', userId: 'u_a', priority: 5, joinedAtMs: NOW - 500 }),
    makeEntry({ entryId: 'e3', userId: 'u_b', priority: 5, joinedAtMs: NOW - 500 }),
    makeEntry({ entryId: 'e4', userId: 'u_d', priority: 10, joinedAtMs: NOW - 100 }),
  ];
  const p1 = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['s1', 's2', 's3'],
    entries,
  });
  const p2 = planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['s1', 's2', 's3'],
    entries: [...entries].reverse(),
  });
  assert.deepEqual(p1, p2);
});

test('60: does not mutate input arrays or entry objects', () => {
  const entries = [
    makeEntry({ entryId: 'e2', userId: 'u2', joinedAtMs: NOW - 100 }),
    makeEntry({ entryId: 'e1', userId: 'u1', joinedAtMs: NOW - 200 }),
  ];
  const releasedSlotIds = ['s1'];
  const activeHoldUserIds = ['u9'];
  const suspendedUserIds = ['u8'];
  const snapshot = structuredClone({ entries, releasedSlotIds, activeHoldUserIds, suspendedUserIds });

  planSlotWaitlistPromotions({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds,
    entries,
    activeHoldUserIds,
    suspendedUserIds,
  });

  assert.deepEqual({ entries, releasedSlotIds, activeHoldUserIds, suspendedUserIds }, snapshot);
});

// ---------------------------------------------------------------------------
// evaluateWaitlistPromotion wrapper (61-64)
// ---------------------------------------------------------------------------

test('61: evaluateWaitlistPromotion returns { ok: true, plan } on valid input', () => {
  const res = evaluateWaitlistPromotion({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: ['s1'],
    entries: [makeEntry({ entryId: 'e1', userId: 'u1' })],
  });
  assert.equal(res.ok, true);
  assert.equal(res.plan.promotions.length, 1);
  assert.equal(Object.isFrozen(res), true);
  assert.equal(Object.isFrozen(res.plan), true);
});

test('62: evaluateWaitlistPromotion catches SlotWaitlistPromotionError without throwing', () => {
  const res = evaluateWaitlistPromotion({
    eventId: '',
    nowMs: NOW,
    releasedSlotIds: ['s1'],
    entries: [],
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID_ID');
  assert.equal(typeof res.message, 'string');
  assert.equal(Object.isFrozen(res), true);
  assert.equal(Object.isFrozen(res.details), true);
});

test('63: evaluateWaitlistPromotion catches invalid releasedSlotIds type without throwing', () => {
  const res = evaluateWaitlistPromotion({
    eventId: EVENT_ID,
    nowMs: NOW,
    releasedSlotIds: null,
    entries: [],
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID_INPUT');
});

test('64: evaluateWaitlistPromotion catches non-object root input without throwing', () => {
  const res = evaluateWaitlistPromotion(undefined);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID_INPUT');
});
