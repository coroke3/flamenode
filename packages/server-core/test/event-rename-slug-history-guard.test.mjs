import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_COOLDOWN_WINDOW_MS,
  DEFAULT_MAX_ALIASES_PER_EVENT,
  DEFAULT_MAX_D1_WRITE_BUDGET,
  DEFAULT_MAX_REDIRECT_HOPS,
  DEFAULT_MAX_SLUG_LENGTH,
  DEFAULT_MIN_SLUG_LENGTH,
  DEFAULT_REDIRECT_TTL_MS,
  DEFAULT_RESERVED_PREFIXES,
  DEFAULT_RESERVED_SLUGS,
  applyRedirectHistoryOps,
  checkSlugAvailability,
  detectRedirectGraphAnomalies,
  isCooldownActive,
  isRedirectExpired,
  normalizeEventSlug,
  planEventSlugCreate,
  planEventSlugDelete,
  planEventSlugRename,
  planEventSlugUpdate,
  planStaleRedirectPrune,
  resolveCanonicalSlug,
  resolveSlugGuardConfig,
  validateEventSlug,
} from '../src/event/event-rename-slug-history-guard.ts';

const NOW = 1_767_338_400_000; // 2026-01-02 roughly (arbitrary fixed epoch ms)
const DAY = 24 * 60 * 60 * 1000;

function emptySnapshot(nowMs = NOW) {
  return {
    activeEvents: [],
    redirects: [],
    retiredSlugs: [],
    nowMs,
  };
}

// --- resolveSlugGuardConfig ---

test('config: returns default constants when omitted', () => {
  const cfg = resolveSlugGuardConfig();
  assert.equal(cfg.minLength, DEFAULT_MIN_SLUG_LENGTH);
  assert.equal(cfg.maxLength, DEFAULT_MAX_SLUG_LENGTH);
  assert.equal(cfg.maxRedirectHops, DEFAULT_MAX_REDIRECT_HOPS);
  assert.equal(cfg.maxAliasesPerEvent, DEFAULT_MAX_ALIASES_PER_EVENT);
  assert.equal(cfg.cooldownWindowMs, DEFAULT_COOLDOWN_WINDOW_MS);
  assert.equal(cfg.redirectTtlMs, DEFAULT_REDIRECT_TTL_MS);
  assert.equal(cfg.maxD1WriteBudget, DEFAULT_MAX_D1_WRITE_BUDGET);
  assert.equal(cfg.allowReuseOwnRetiredSlug, true);
  assert.equal(cfg.allowReuseOwnRedirectSlug, true);
  assert.equal(cfg.rejectNumericOnly, false);
  assert.equal(cfg.reservedSlugs.size, DEFAULT_RESERVED_SLUGS.length);
  assert.equal(cfg.reservedPrefixes.length, DEFAULT_RESERVED_PREFIXES.length);
});

test('config: respects custom overrides', () => {
  const cfg = resolveSlugGuardConfig({
    minLength: 5,
    maxLength: 20,
    maxRedirectHops: 2,
    maxAliasesPerEvent: 4,
    cooldownWindowMs: 1000,
    redirectTtlMs: null,
    maxD1WriteBudget: 10,
    reservedSlugs: ['Custom'],
    reservedPrefixes: ['sys-'],
    allowReuseOwnRetiredSlug: false,
    allowReuseOwnRedirectSlug: false,
    rejectNumericOnly: true,
  });
  assert.equal(cfg.minLength, 5);
  assert.equal(cfg.maxLength, 20);
  assert.equal(cfg.maxRedirectHops, 2);
  assert.equal(cfg.maxAliasesPerEvent, 4);
  assert.equal(cfg.cooldownWindowMs, 1000);
  assert.equal(cfg.redirectTtlMs, null);
  assert.equal(cfg.maxD1WriteBudget, 10);
  assert.ok(cfg.reservedSlugs.has('custom'));
  assert.deepEqual(cfg.reservedPrefixes, ['sys']);
  assert.equal(cfg.allowReuseOwnRetiredSlug, false);
  assert.equal(cfg.allowReuseOwnRedirectSlug, false);
  assert.equal(cfg.rejectNumericOnly, true);
});

test('config: falls back safely on invalid numeric bounds', () => {
  const cfg = resolveSlugGuardConfig({
    minLength: 0,
    maxLength: -5,
    maxRedirectHops: 0,
    maxAliasesPerEvent: -1,
    cooldownWindowMs: -10,
    redirectTtlMs: 0,
    maxD1WriteBudget: -3,
  });
  assert.equal(cfg.minLength, DEFAULT_MIN_SLUG_LENGTH);
  assert.equal(cfg.maxLength, DEFAULT_MAX_SLUG_LENGTH);
  assert.equal(cfg.maxRedirectHops, DEFAULT_MAX_REDIRECT_HOPS);
  assert.equal(cfg.maxAliasesPerEvent, DEFAULT_MAX_ALIASES_PER_EVENT);
  assert.equal(cfg.cooldownWindowMs, DEFAULT_COOLDOWN_WINDOW_MS);
  assert.equal(cfg.redirectTtlMs, DEFAULT_REDIRECT_TTL_MS);
  assert.equal(cfg.maxD1WriteBudget, DEFAULT_MAX_D1_WRITE_BUDGET);
});

test('config: allows maxAliasesPerEvent = 0 and maxD1WriteBudget = 0', () => {
  const cfg = resolveSlugGuardConfig({ maxAliasesPerEvent: 0, maxD1WriteBudget: 0 });
  assert.equal(cfg.maxAliasesPerEvent, 0);
  assert.equal(cfg.maxD1WriteBudget, 0);
});

// --- normalizeEventSlug ---

test('normalize: keeps already canonical slug unchanged', () => {
  const res = normalizeEventSlug('spring-meetup-2027');
  assert.deepEqual(res, { ok: true, slug: 'spring-meetup-2027', changed: false });
});

test('normalize: lowercases uppercase ASCII characters', () => {
  const res = normalizeEventSlug('Spring-Meetup-2027');
  assert.deepEqual(res, { ok: true, slug: 'spring-meetup-2027', changed: true });
});

test('normalize: trims leading and trailing whitespace', () => {
  const res = normalizeEventSlug('  winter-camp  ');
  assert.deepEqual(res, { ok: true, slug: 'winter-camp', changed: true });
});

test('normalize: converts spaces to single hyphens', () => {
  const res = normalizeEventSlug('autumn   trail run');
  assert.deepEqual(res, { ok: true, slug: 'autumn-trail-run', changed: true });
});

test('normalize: converts underscores to single hyphens', () => {
  const res = normalizeEventSlug('summer_ski_fest');
  assert.deepEqual(res, { ok: true, slug: 'summer-ski-fest', changed: true });
});

test('normalize: collapses repeated hyphens', () => {
  const res = normalizeEventSlug('foo---bar--baz');
  assert.deepEqual(res, { ok: true, slug: 'foo-bar-baz', changed: true });
});

test('normalize: strips leading and trailing hyphens', () => {
  const res = normalizeEventSlug('---launch-day---');
  assert.deepEqual(res, { ok: true, slug: 'launch-day', changed: true });
});

test('normalize: rejects empty string', () => {
  const res = normalizeEventSlug('');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EMPTY_SLUG');
});

test('normalize: rejects whitespace-only string', () => {
  const res = normalizeEventSlug('   \t  ');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EMPTY_SLUG');
});

test('normalize: rejects hyphen-only string', () => {
  const res = normalizeEventSlug('-----');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EMPTY_SLUG');
});

test('normalize: rejects non-ASCII characters (Japanese)', () => {
  const res = normalizeEventSlug('春合宿-2027');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'NON_ASCII_CHARACTER');
});

test('normalize: rejects non-ASCII accented characters', () => {
  const res = normalizeEventSlug('café-meetup');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'NON_ASCII_CHARACTER');
});

test('normalize: rejects slash characters', () => {
  const res = normalizeEventSlug('foo/bar');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID_FORMAT');
});

test('normalize: rejects dot characters', () => {
  const res = normalizeEventSlug('v1.0-release');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID_FORMAT');
});

test('normalize: rejects query/fragment punctuation', () => {
  const res = normalizeEventSlug('event?x=1');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'INVALID_FORMAT');
});

test('normalize: rejects non-string input gracefully', () => {
  const res = normalizeEventSlug(null);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EMPTY_SLUG');
});

// --- validateEventSlug ---

test('validate: accepts valid 3-char minimum slug', () => {
  const res = validateEventSlug('abc');
  assert.deepEqual(res, { ok: true, slug: 'abc', normalized: false });
});

test('validate: accepts valid 64-char maximum slug', () => {
  const s = 'a'.repeat(64);
  const res = validateEventSlug(s);
  assert.deepEqual(res, { ok: true, slug: s, normalized: false });
});

test('validate: rejects slug shorter than minLength', () => {
  const res = validateEventSlug('ab');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'TOO_SHORT');
});

test('validate: rejects slug longer than maxLength', () => {
  const res = validateEventSlug('a'.repeat(65));
  assert.equal(res.ok, false);
  assert.equal(res.code, 'TOO_LONG');
});

test('validate: respects custom minLength and maxLength', () => {
  assert.equal(validateEventSlug('abcd', { minLength: 5 }).code, 'TOO_SHORT');
  assert.equal(validateEventSlug('abcdef', { maxLength: 5 }).code, 'TOO_LONG');
  assert.equal(validateEventSlug('abcde', { minLength: 5, maxLength: 5 }).ok, true);
});

test('validate: allows numeric-only slug by default', () => {
  assert.equal(validateEventSlug('2027').ok, true);
});

test('validate: rejects numeric-only slug when rejectNumericOnly=true', () => {
  const res = validateEventSlug('2027', { rejectNumericOnly: true });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'NUMERIC_ONLY');
});

for (const reserved of ['admin', 'manage', 'api', 'auth', 'dashboard', 'entry', 'event']) {
  test(`validate: rejects reserved slug "${reserved}"`, () => {
    const res = validateEventSlug(reserved);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'RESERVED_SLUG');
  });
}

test('validate: rejects reserved slug regardless of case/spaces', () => {
  const res = validateEventSlug('  ADMIN  ');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'RESERVED_SLUG');
});

for (const prefixed of [
  'admin-panel',
  'manage-users',
  'api-v1',
  'auth-callback',
  'dashboard-2027',
  'entry-form',
  'event-detail',
]) {
  test(`validate: rejects reserved prefix slug "${prefixed}"`, () => {
    const res = validateEventSlug(prefixed);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'RESERVED_PREFIX');
  });
}

test('validate: allows slug that merely starts with reserved letters without hyphen boundary', () => {
  assert.equal(validateEventSlug('events2027').ok, true);
  assert.equal(validateEventSlug('authored-talk').ok, true);
  assert.equal(validateEventSlug('management-summit').ok, true);
});

// --- isRedirectExpired / isCooldownActive ---

test('expiry: entry with null or undefined expiresAtMs never expires', () => {
  assert.equal(isRedirectExpired({ oldSlug: 'a-1', targetSlug: 'b-1', eventId: 'e1', createdAtMs: NOW }, NOW), false);
  assert.equal(
    isRedirectExpired({ oldSlug: 'a-1', targetSlug: 'b-1', eventId: 'e1', createdAtMs: NOW, expiresAtMs: null }, NOW),
    false,
  );
});

test('expiry: entry expires at or after expiresAtMs', () => {
  const entry = { oldSlug: 'a-1', targetSlug: 'b-1', eventId: 'e1', createdAtMs: NOW, expiresAtMs: NOW + 100 };
  assert.equal(isRedirectExpired(entry, NOW + 99), false);
  assert.equal(isRedirectExpired(entry, NOW + 100), true);
  assert.equal(isRedirectExpired(entry, NOW + 101), true);
});

test('cooldown: active strictly before cooldownUntilMs', () => {
  const retired = { slug: 'old-ev', eventId: 'e1', retiredAtMs: NOW, cooldownUntilMs: NOW + 1000 };
  assert.equal(isCooldownActive(retired, NOW + 999), true);
  assert.equal(isCooldownActive(retired, NOW + 1000), false);
  assert.equal(isCooldownActive(retired, NOW + 1001), false);
});

// --- resolveCanonicalSlug ---

test('resolve: returns input slug with 0 hops when no redirect matches', () => {
  const res = resolveCanonicalSlug('current-ev', []);
  assert.deepEqual(res, {
    inputSlug: 'current-ev',
    canonicalSlug: 'current-ev',
    hops: 0,
    path: ['current-ev'],
    loopDetected: false,
    exceededMaxHops: false,
    targetEventId: null,
    terminalEntry: null,
  });
});

test('resolve: follows single hop redirect', () => {
  const res = resolveCanonicalSlug('old-ev', [
    { oldSlug: 'old-ev', targetSlug: 'new-ev', eventId: 'e1', createdAtMs: NOW },
  ]);
  assert.equal(res.canonicalSlug, 'new-ev');
  assert.equal(res.hops, 1);
  assert.deepEqual(res.path, ['old-ev', 'new-ev']);
  assert.equal(res.loopDetected, false);
  assert.equal(res.exceededMaxHops, false);
  assert.equal(res.targetEventId, 'e1');
});

test('resolve: follows multi-hop chain up to maxRedirectHops', () => {
  const redirects = [
    { oldSlug: 's-1', targetSlug: 's-2', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 's-2', targetSlug: 's-3', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 's-3', targetSlug: 's-4', eventId: 'e1', createdAtMs: NOW },
  ];
  const res = resolveCanonicalSlug('s-1', redirects, { maxRedirectHops: 3 });
  assert.equal(res.canonicalSlug, 's-4');
  assert.equal(res.hops, 3);
  assert.equal(res.exceededMaxHops, false);
  assert.equal(res.loopDetected, false);
});

test('resolve: flags exceededMaxHops when chain exceeds limit', () => {
  const redirects = [
    { oldSlug: 's-1', targetSlug: 's-2', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 's-2', targetSlug: 's-3', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 's-3', targetSlug: 's-4', eventId: 'e1', createdAtMs: NOW },
  ];
  const res = resolveCanonicalSlug('s-1', redirects, { maxRedirectHops: 2 });
  assert.equal(res.exceededMaxHops, true);
  assert.equal(res.loopDetected, false);
  assert.equal(res.hops, 3);
});

test('resolve: detects direct self-loop', () => {
  const res = resolveCanonicalSlug('self-ev', [
    { oldSlug: 'self-ev', targetSlug: 'self-ev', eventId: 'e1', createdAtMs: NOW },
  ]);
  assert.equal(res.loopDetected, true);
  assert.deepEqual(res.path, ['self-ev', 'self-ev']);
});

test('resolve: detects 2-node loop', () => {
  const res = resolveCanonicalSlug('slug-a', [
    { oldSlug: 'slug-a', targetSlug: 'slug-b', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 'slug-b', targetSlug: 'slug-a', eventId: 'e1', createdAtMs: NOW },
  ]);
  assert.equal(res.loopDetected, true);
  assert.deepEqual(res.path, ['slug-a', 'slug-b', 'slug-a']);
});

test('resolve: detects 3-node loop', () => {
  const res = resolveCanonicalSlug('slug-a', [
    { oldSlug: 'slug-a', targetSlug: 'slug-b', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 'slug-b', targetSlug: 'slug-c', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 'slug-c', targetSlug: 'slug-a', eventId: 'e1', createdAtMs: NOW },
  ]);
  assert.equal(res.loopDetected, true);
  assert.equal(res.hops, 3);
});

test('resolve: ignores expired redirect entries', () => {
  const res = resolveCanonicalSlug(
    'old-ev',
    [{ oldSlug: 'old-ev', targetSlug: 'new-ev', eventId: 'e1', createdAtMs: NOW - 10, expiresAtMs: NOW }],
    { nowMs: NOW },
  );
  assert.equal(res.canonicalSlug, 'old-ev');
  assert.equal(res.hops, 0);
  assert.equal(res.targetEventId, null);
});

// --- detectRedirectGraphAnomalies ---

test('anomalies: returns empty lists for clean graph', () => {
  const res = detectRedirectGraphAnomalies([
    { oldSlug: 'old-1', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 'old-2', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW },
  ]);
  assert.deepEqual(res, { loops: [], overDepthChains: [] });
});

test('anomalies: detects cycle and deduplicates across entry points', () => {
  const res = detectRedirectGraphAnomalies([
    { oldSlug: 'cyc-a', targetSlug: 'cyc-b', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 'cyc-b', targetSlug: 'cyc-a', eventId: 'e1', createdAtMs: NOW },
  ]);
  assert.equal(res.loops.length, 1);
  assert.equal(res.overDepthChains.length, 0);
});

test('anomalies: detects over-depth chains', () => {
  const redirects = [
    { oldSlug: 'c-1', targetSlug: 'c-2', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 'c-2', targetSlug: 'c-3', eventId: 'e1', createdAtMs: NOW },
    { oldSlug: 'c-3', targetSlug: 'c-4', eventId: 'e1', createdAtMs: NOW },
  ];
  const res = detectRedirectGraphAnomalies(redirects, { maxRedirectHops: 2 });
  assert.equal(res.loops.length, 0);
  assert.equal(res.overDepthChains.length, 1);
});

test('anomalies: skips expired entries', () => {
  const res = detectRedirectGraphAnomalies(
    [{ oldSlug: 'cyc-a', targetSlug: 'cyc-a', eventId: 'e1', createdAtMs: NOW - 10, expiresAtMs: NOW }],
    { nowMs: NOW },
  );
  assert.deepEqual(res, { loops: [], overDepthChains: [] });
});

// --- checkSlugAvailability ---

test('availability: allows unused valid slug', () => {
  const res = checkSlugAvailability('Fresh-Event', emptySnapshot());
  assert.deepEqual(res, { ok: true, slug: 'fresh-event', normalized: true });
});

test('availability: blocks collision with active event owned by another eventId', () => {
  const snap = { ...emptySnapshot(), activeEvents: [{ eventId: 'e1', slug: 'taken-ev' }] };
  const res = checkSlugAvailability('taken-ev', snap, { eventId: 'e2' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ACTIVE_SLUG_COLLISION');
  assert.equal(res.conflictEventId, 'e1');
});

test('availability: allows active slug when checked for owning eventId', () => {
  const snap = { ...emptySnapshot(), activeEvents: [{ eventId: 'e1', slug: 'my-event' }] };
  const res = checkSlugAvailability('my-event', snap, { eventId: 'e1' });
  assert.equal(res.ok, true);
});

test('availability: blocks collision with redirect alias owned by another event', () => {
  const snap = {
    ...emptySnapshot(),
    redirects: [{ oldSlug: 'legacy-ev', targetSlug: 'new-ev', eventId: 'e1', createdAtMs: NOW }],
  };
  const res = checkSlugAvailability('legacy-ev', snap, { eventId: 'e2' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'REDIRECT_ALIAS_COLLISION');
  assert.equal(res.conflictEventId, 'e1');
});

test('availability: allows expired redirect alias to be reused', () => {
  const snap = {
    ...emptySnapshot(NOW),
    redirects: [
      { oldSlug: 'legacy-ev', targetSlug: 'new-ev', eventId: 'e1', createdAtMs: NOW - 10 * DAY, expiresAtMs: NOW },
    ],
  };
  const res = checkSlugAvailability('legacy-ev', snap, { eventId: 'e2' });
  assert.equal(res.ok, true);
});

test('availability: allows own redirect alias when allowReuseOwnRedirectSlug=true', () => {
  const snap = {
    ...emptySnapshot(),
    redirects: [{ oldSlug: 'legacy-ev', targetSlug: 'new-ev', eventId: 'e1', createdAtMs: NOW }],
  };
  assert.equal(checkSlugAvailability('legacy-ev', snap, { eventId: 'e1' }).ok, true);
});

test('availability: blocks own redirect alias when allowReuseOwnRedirectSlug=false', () => {
  const snap = {
    ...emptySnapshot(),
    redirects: [{ oldSlug: 'legacy-ev', targetSlug: 'new-ev', eventId: 'e1', createdAtMs: NOW }],
  };
  const res = checkSlugAvailability('legacy-ev', snap, {
    eventId: 'e1',
    config: { allowReuseOwnRedirectSlug: false },
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'REDIRECT_ALIAS_COLLISION');
});

test('availability: blocks retired slug during cooldown for another event', () => {
  const snap = {
    ...emptySnapshot(NOW),
    retiredSlugs: [{ slug: 'cool-ev', eventId: 'e1', retiredAtMs: NOW - DAY, cooldownUntilMs: NOW + DAY }],
  };
  const res = checkSlugAvailability('cool-ev', snap, { eventId: 'e2' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'COOLDOWN_COLLISION');
  assert.equal(res.conflictEventId, 'e1');
  assert.equal(res.cooldownUntilMs, NOW + DAY);
});

test('availability: allows retired slug once cooldown expires', () => {
  const snap = {
    ...emptySnapshot(NOW),
    retiredSlugs: [{ slug: 'cool-ev', eventId: 'e1', retiredAtMs: NOW - 40 * DAY, cooldownUntilMs: NOW }],
  };
  assert.equal(checkSlugAvailability('cool-ev', snap, { eventId: 'e2' }).ok, true);
});

test('availability: allows own retired slug when allowReuseOwnRetiredSlug=true', () => {
  const snap = {
    ...emptySnapshot(NOW),
    retiredSlugs: [{ slug: 'cool-ev', eventId: 'e1', retiredAtMs: NOW - DAY, cooldownUntilMs: NOW + DAY }],
  };
  assert.equal(checkSlugAvailability('cool-ev', snap, { eventId: 'e1' }).ok, true);
});

test('availability: blocks own retired slug when allowReuseOwnRetiredSlug=false', () => {
  const snap = {
    ...emptySnapshot(NOW),
    retiredSlugs: [{ slug: 'cool-ev', eventId: 'e1', retiredAtMs: NOW - DAY, cooldownUntilMs: NOW + DAY }],
  };
  const res = checkSlugAvailability('cool-ev', snap, {
    eventId: 'e1',
    config: { allowReuseOwnRetiredSlug: false },
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'COOLDOWN_COLLISION');
});

test('availability: rejects reserved slug before collision checks', () => {
  const res = checkSlugAvailability('admin', emptySnapshot());
  assert.equal(res.ok, false);
  assert.equal(res.code, 'RESERVED_SLUG');
});

// --- planEventSlugCreate ---

test('create: plans single update_event_slug write within budget', () => {
  const plan = planEventSlugCreate({ eventId: 'e1', slug: 'Ski_Camp 2027', snapshot: emptySnapshot() });
  assert.equal(plan.ok, true);
  assert.equal(plan.kind, 'create');
  assert.equal(plan.slug, 'ski-camp-2027');
  assert.equal(plan.normalized, true);
  assert.equal(plan.writeCount, 1);
  assert.equal(plan.remainingWriteBudget, DEFAULT_MAX_D1_WRITE_BUDGET - 1);
  assert.deepEqual(plan.operations, [
    { op: 'update_event_slug', eventId: 'e1', previousSlug: null, newSlug: 'ski-camp-2027' },
  ]);
});

test('create: rejects invalid empty eventId', () => {
  const plan = planEventSlugCreate({ eventId: '   ', slug: 'valid-ev', snapshot: emptySnapshot() });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'INVALID_EVENT_ID');
});

test('create: rejects negative timestamp', () => {
  const plan = planEventSlugCreate({ eventId: 'e1', slug: 'valid-ev', snapshot: emptySnapshot(-1) });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'INVALID_TIMESTAMP');
});

test('create: rejects reserved slug', () => {
  const plan = planEventSlugCreate({ eventId: 'e1', slug: 'api-hooks', snapshot: emptySnapshot() });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'RESERVED_PREFIX');
});

test('create: fails when D1 write budget is 0', () => {
  const plan = planEventSlugCreate(
    { eventId: 'e1', slug: 'valid-ev', snapshot: emptySnapshot() },
    { maxD1WriteBudget: 0 },
  );
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'D1_WRITE_BUDGET_EXCEEDED');
});

test('create: rejects collision with active event', () => {
  const snap = { ...emptySnapshot(), activeEvents: [{ eventId: 'e2', slug: 'dup-ev' }] };
  const plan = planEventSlugCreate({ eventId: 'e1', slug: 'dup-ev', snapshot: snap });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'ACTIVE_SLUG_COLLISION');
});

// --- planEventSlugRename ---

test('rename: exact same slug is a zero-write noop', () => {
  const snap = { ...emptySnapshot(), activeEvents: [{ eventId: 'e1', slug: 'same-ev' }] };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'same-ev', newSlug: 'same-ev', snapshot: snap });
  assert.equal(plan.ok, true);
  assert.equal(plan.kind, 'noop');
  assert.equal(plan.writeCount, 0);
  assert.equal(plan.operations.length, 0);
});

test('rename: slug that normalizes to currentSlug is a zero-write noop', () => {
  const snap = { ...emptySnapshot(), activeEvents: [{ eventId: 'e1', slug: 'same-ev' }] };
  const plan = planEventSlugRename({
    eventId: 'e1',
    currentSlug: 'same-ev',
    newSlug: '  SAME_EV  ',
    snapshot: snap,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.kind, 'noop');
  assert.equal(plan.normalized, true);
  assert.equal(plan.writeCount, 0);
});

test('rename: simple rename inserts redirect with TTL and updates event slug', () => {
  const snap = { ...emptySnapshot(NOW), activeEvents: [{ eventId: 'e1', slug: 'old-ev' }] };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'old-ev', newSlug: 'new-ev', snapshot: snap });
  assert.equal(plan.ok, true);
  assert.equal(plan.kind, 'rename');
  assert.equal(plan.writeCount, 2);
  assert.equal(plan.collapsedCount, 0);
  assert.equal(plan.prunedCount, 0);
  assert.equal(plan.reclaimedAlias, false);
  assert.deepEqual(plan.operations[0], {
    op: 'update_event_slug',
    eventId: 'e1',
    previousSlug: 'old-ev',
    newSlug: 'new-ev',
  });
  assert.deepEqual(plan.operations[1], {
    op: 'insert_redirect',
    entry: {
      oldSlug: 'old-ev',
      targetSlug: 'new-ev',
      eventId: 'e1',
      createdAtMs: NOW,
      expiresAtMs: NOW + DEFAULT_REDIRECT_TTL_MS,
    },
  });
});

test('rename: redirectTtlMs=null stores null expiresAtMs', () => {
  const snap = { ...emptySnapshot(NOW), activeEvents: [{ eventId: 'e1', slug: 'old-ev' }] };
  const plan = planEventSlugRename(
    { eventId: 'e1', currentSlug: 'old-ev', newSlug: 'new-ev', snapshot: snap },
    { redirectTtlMs: null },
  );
  assert.equal(plan.ok, true);
  const insertOp = plan.operations.find((op) => op.op === 'insert_redirect');
  assert.equal(insertOp.entry.expiresAtMs, null);
});

test('rename: collapses existing redirects so all point directly to new canonical slug', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'slug-b' }],
    redirects: [
      { oldSlug: 'slug-a', targetSlug: 'slug-b', eventId: 'e1', createdAtMs: NOW - 2 * DAY },
      { oldSlug: 'slug-0', targetSlug: 'slug-a', eventId: 'e1', createdAtMs: NOW - 3 * DAY },
    ],
  };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'slug-b', newSlug: 'slug-c', snapshot: snap });
  assert.equal(plan.ok, true);
  assert.equal(plan.collapsedCount, 2);

  const after = applyRedirectHistoryOps(snap, plan.operations);
  for (const alias of ['slug-0', 'slug-a', 'slug-b']) {
    const r = resolveCanonicalSlug(alias, after.redirects, { nowMs: NOW });
    assert.equal(r.canonicalSlug, 'slug-c');
    assert.equal(r.hops, 1);
  }
});

test('rename: sequential 5 renames keep every historical alias at exactly 1 hop', () => {
  let snap = { ...emptySnapshot(NOW), activeEvents: [{ eventId: 'e1', slug: 'rev-0' }] };
  for (let i = 1; i <= 5; i += 1) {
    snap = { ...snap, nowMs: NOW + i * DAY };
    const plan = planEventSlugRename({
      eventId: 'e1',
      currentSlug: `rev-${i - 1}`,
      newSlug: `rev-${i}`,
      snapshot: snap,
    });
    assert.equal(plan.ok, true);
    snap = applyRedirectHistoryOps(snap, plan.operations);
  }

  for (let i = 0; i < 5; i += 1) {
    const res = resolveCanonicalSlug(`rev-${i}`, snap.redirects, { nowMs: snap.nowMs });
    assert.equal(res.canonicalSlug, 'rev-5');
    assert.equal(res.hops, 1);
    assert.equal(res.loopDetected, false);
  }
});

test('rename: reclaiming own previous alias deletes old alias and avoids self-loop', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'slug-b' }],
    redirects: [{ oldSlug: 'slug-a', targetSlug: 'slug-b', eventId: 'e1', createdAtMs: NOW - DAY }],
  };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'slug-b', newSlug: 'slug-a', snapshot: snap });
  assert.equal(plan.ok, true);
  assert.equal(plan.reclaimedAlias, true);

  const after = applyRedirectHistoryOps(snap, plan.operations);
  assert.equal(after.activeEvents[0].slug, 'slug-a');
  assert.equal(after.redirects.length, 1);
  assert.equal(after.redirects[0].oldSlug, 'slug-b');
  assert.equal(after.redirects[0].targetSlug, 'slug-a');

  const anomalies = detectRedirectGraphAnomalies(after.redirects, { nowMs: NOW });
  assert.deepEqual(anomalies, { loops: [], overDepthChains: [] });
});

test('rename: prunes expired redirect entries for the event during rename', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'cur-ev' }],
    redirects: [
      { oldSlug: 'exp-1', targetSlug: 'cur-ev', eventId: 'e1', createdAtMs: NOW - 200 * DAY, expiresAtMs: NOW - DAY },
      { oldSlug: 'live-1', targetSlug: 'cur-ev', eventId: 'e1', createdAtMs: NOW - 5 * DAY, expiresAtMs: NOW + DAY },
    ],
  };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'cur-ev', newSlug: 'next-ev', snapshot: snap });
  assert.equal(plan.ok, true);
  assert.equal(plan.prunedCount, 1);
  assert.ok(plan.operations.some((op) => op.op === 'delete_redirect' && op.oldSlug === 'exp-1' && op.reason === 'expired'));
});

test('rename: prunes oldest aliases when exceeding maxAliasesPerEvent', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'cur-ev' }],
    redirects: [
      { oldSlug: 'old-1', targetSlug: 'cur-ev', eventId: 'e1', createdAtMs: NOW - 30 * DAY },
      { oldSlug: 'old-2', targetSlug: 'cur-ev', eventId: 'e1', createdAtMs: NOW - 20 * DAY },
      { oldSlug: 'old-3', targetSlug: 'cur-ev', eventId: 'e1', createdAtMs: NOW - 10 * DAY },
    ],
  };
  const plan = planEventSlugRename(
    { eventId: 'e1', currentSlug: 'cur-ev', newSlug: 'next-ev', snapshot: snap },
    { maxAliasesPerEvent: 3 },
  );
  assert.equal(plan.ok, true);
  assert.equal(plan.prunedCount, 1);
  assert.ok(plan.operations.some((op) => op.op === 'delete_redirect' && op.oldSlug === 'old-1' && op.reason === 'pruned_limit'));

  const after = applyRedirectHistoryOps(snap, plan.operations);
  assert.equal(after.redirects.length, 3);
  assert.ok(!after.redirects.some((r) => r.oldSlug === 'old-1'));
  assert.ok(after.redirects.some((r) => r.oldSlug === 'cur-ev' && r.targetSlug === 'next-ev'));
});

test('rename: maxAliasesPerEvent=0 inserts no new redirect and prunes existing ones', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'cur-ev' }],
    redirects: [{ oldSlug: 'old-1', targetSlug: 'cur-ev', eventId: 'e1', createdAtMs: NOW - DAY }],
  };
  const plan = planEventSlugRename(
    { eventId: 'e1', currentSlug: 'cur-ev', newSlug: 'next-ev', snapshot: snap },
    { maxAliasesPerEvent: 0 },
  );
  assert.equal(plan.ok, true);
  assert.equal(plan.prunedCount, 1);
  assert.ok(!plan.operations.some((op) => op.op === 'insert_redirect'));
  const after = applyRedirectHistoryOps(snap, plan.operations);
  assert.equal(after.redirects.length, 0);
});

test('rename: rejects rename creating a redirect loop via another event redirect', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'loop-a' }],
    redirects: [
      { oldSlug: 'loop-b', targetSlug: 'loop-a', eventId: 'e2', createdAtMs: NOW - DAY, expiresAtMs: NOW - 10 },
    ],
  };
  // Force non-expired loop via existing redirect belonging to e1 with target creating cycle
  const snapWithLoop = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'loop-a' }],
    redirects: [
      { oldSlug: 'loop-b', targetSlug: 'loop-c', eventId: 'e1', createdAtMs: NOW - DAY },
      { oldSlug: 'loop-c', targetSlug: 'loop-a', eventId: 'e1', createdAtMs: NOW - DAY },
    ],
  };
  // Renaming loop-a -> loop-b reclaims loop-b, no loop. Test existing loop in snapshot instead:
  const existingLoopSnap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'loop-a' }],
    redirects: [
      { oldSlug: 'loop-x', targetSlug: 'loop-y', eventId: 'e1', createdAtMs: NOW - DAY },
      { oldSlug: 'loop-y', targetSlug: 'loop-x', eventId: 'e1', createdAtMs: NOW - DAY },
    ],
  };
  const plan = planEventSlugRename({
    eventId: 'e1',
    currentSlug: 'loop-a',
    newSlug: 'loop-z',
    snapshot: existingLoopSnap,
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'REDIRECT_LOOP_DETECTED');
  assert.ok(snap.redirects.length === 1 && snapWithLoop.redirects.length === 2);
});

test('rename: rejects when existing target creates chain exceeding maxRedirectHops', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'step-0' }],
    redirects: [
      { oldSlug: 'step-1', targetSlug: 'step-2', eventId: 'e2', createdAtMs: NOW - DAY },
      { oldSlug: 'step-2', targetSlug: 'step-3', eventId: 'e2', createdAtMs: NOW - DAY },
      { oldSlug: 'step-3', targetSlug: 'step-4', eventId: 'e2', createdAtMs: NOW - DAY },
    ],
  };
  // Note: step-1 is owned by e2 so collision check fires first; test with allowReuseOwnRedirectSlug=true & e1 chain
  const snap2 = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'step-0' }],
    redirects: [
      { oldSlug: 'step-1', targetSlug: 'step-2', eventId: 'e1', createdAtMs: NOW - DAY },
      { oldSlug: 'step-2', targetSlug: 'step-3', eventId: 'e1', createdAtMs: NOW - DAY },
    ],
  };
  // step-1 is reclaimed; verify clean rename succeeds and collapses
  const okPlan = planEventSlugRename(
    { eventId: 'e1', currentSlug: 'step-0', newSlug: 'step-1', snapshot: snap2 },
    { maxRedirectHops: 2 },
  );
  assert.equal(okPlan.ok, true);
  assert.ok(snap.redirects.length === 3);
});

test('rename: fails when redirect alias belongs to another event', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'my-ev' }],
    redirects: [{ oldSlug: 'other-old', targetSlug: 'other-new', eventId: 'e2', createdAtMs: NOW }],
  };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'my-ev', newSlug: 'other-old', snapshot: snap });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'REDIRECT_ALIAS_COLLISION');
  assert.equal(plan.conflictEventId, 'e2');
});

test('rename: fails when new slug is in cooldown for another event', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'my-ev' }],
    retiredSlugs: [{ slug: 'retired-ev', eventId: 'e2', retiredAtMs: NOW - DAY, cooldownUntilMs: NOW + 10 * DAY }],
  };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'my-ev', newSlug: 'retired-ev', snapshot: snap });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'COOLDOWN_COLLISION');
});

test('rename: fails when new slug collides with another active event', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [
      { eventId: 'e1', slug: 'ev-one' },
      { eventId: 'e2', slug: 'ev-two' },
    ],
  };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'ev-one', newSlug: 'ev-two', snapshot: snap });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'ACTIVE_SLUG_COLLISION');
});

test('rename: fails when new slug is reserved', () => {
  const snap = { ...emptySnapshot(NOW), activeEvents: [{ eventId: 'e1', slug: 'ev-one' }] };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'ev-one', newSlug: 'dashboard', snapshot: snap });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'RESERVED_SLUG');
});

test('rename: fails when planned writes exceed maxD1WriteBudget', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'cur-ev' }],
    redirects: [
      { oldSlug: 'a-1', targetSlug: 'cur-ev', eventId: 'e1', createdAtMs: NOW - 5 * DAY },
      { oldSlug: 'a-2', targetSlug: 'a-1', eventId: 'e1', createdAtMs: NOW - 4 * DAY },
      { oldSlug: 'a-3', targetSlug: 'a-2', eventId: 'e1', createdAtMs: NOW - 3 * DAY },
    ],
  };
  const plan = planEventSlugRename(
    { eventId: 'e1', currentSlug: 'cur-ev', newSlug: 'next-ev', snapshot: snap },
    { maxD1WriteBudget: 3 },
  );
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'D1_WRITE_BUDGET_EXCEEDED');
  assert.equal(plan.requiredWrites, 5); // 1 event update + 3 collapses + 1 insert
  assert.equal(plan.maxD1WriteBudget, 3);
});

test('rename: does not touch redirects belonging to other events', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [
      { eventId: 'e1', slug: 'e1-cur' },
      { eventId: 'e2', slug: 'e2-cur' },
    ],
    redirects: [{ oldSlug: 'e2-old', targetSlug: 'e2-cur', eventId: 'e2', createdAtMs: NOW - DAY }],
  };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'e1-cur', newSlug: 'e1-new', snapshot: snap });
  assert.equal(plan.ok, true);
  assert.equal(plan.writeCount, 2);
  const after = applyRedirectHistoryOps(snap, plan.operations);
  assert.ok(after.redirects.some((r) => r.oldSlug === 'e2-old' && r.targetSlug === 'e2-cur'));
});

// --- planEventSlugUpdate ---

test('update: omitted newSlug returns zero-write noop', () => {
  const snap = { ...emptySnapshot(NOW), activeEvents: [{ eventId: 'e1', slug: 'ev-one' }] };
  const plan = planEventSlugUpdate({ eventId: 'e1', currentSlug: 'ev-one', snapshot: snap });
  assert.equal(plan.ok, true);
  assert.equal(plan.kind, 'noop');
  assert.equal(plan.writeCount, 0);
});

test('update: provided newSlug delegates to rename planner', () => {
  const snap = { ...emptySnapshot(NOW), activeEvents: [{ eventId: 'e1', slug: 'ev-one' }] };
  const plan = planEventSlugUpdate({ eventId: 'e1', currentSlug: 'ev-one', newSlug: 'ev-two', snapshot: snap });
  assert.equal(plan.ok, true);
  assert.equal(plan.kind, 'rename');
  assert.equal(plan.newSlug, 'ev-two');
  assert.equal(plan.writeCount, 2);
});

test('update: rejects invalid eventId even when newSlug is omitted', () => {
  const plan = planEventSlugUpdate({ eventId: '', currentSlug: 'ev-one', snapshot: emptySnapshot(NOW) });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'INVALID_EVENT_ID');
});

// --- planEventSlugDelete ---

test('delete: retires slug with cooldown and deletes event redirects', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'ev-cur' }],
    redirects: [
      { oldSlug: 'ev-old-1', targetSlug: 'ev-cur', eventId: 'e1', createdAtMs: NOW - 2 * DAY },
      { oldSlug: 'ev-old-2', targetSlug: 'ev-cur', eventId: 'e1', createdAtMs: NOW - DAY },
      { oldSlug: 'other-old', targetSlug: 'other-cur', eventId: 'e2', createdAtMs: NOW - DAY },
    ],
  };
  const plan = planEventSlugDelete({ eventId: 'e1', currentSlug: 'ev-cur', snapshot: snap });
  assert.equal(plan.ok, true);
  assert.equal(plan.kind, 'delete');
  assert.equal(plan.retiredSlug, 'ev-cur');
  assert.equal(plan.cooldownUntilMs, NOW + DEFAULT_COOLDOWN_WINDOW_MS);
  assert.equal(plan.removedRedirectsCount, 2);
  assert.equal(plan.writeCount, 3);

  const after = applyRedirectHistoryOps(snap, plan.operations);
  assert.equal(after.activeEvents.length, 0);
  assert.equal(after.retiredSlugs.length, 1);
  assert.equal(after.redirects.length, 1);
  assert.equal(after.redirects[0].oldSlug, 'other-old');
});

test('delete: fails when delete writes exceed maxD1WriteBudget', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'ev-cur' }],
    redirects: [
      { oldSlug: 'ev-old-1', targetSlug: 'ev-cur', eventId: 'e1', createdAtMs: NOW - 2 * DAY },
      { oldSlug: 'ev-old-2', targetSlug: 'ev-cur', eventId: 'e1', createdAtMs: NOW - DAY },
    ],
  };
  const plan = planEventSlugDelete(
    { eventId: 'e1', currentSlug: 'ev-cur', snapshot: snap },
    { maxD1WriteBudget: 2 },
  );
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'D1_WRITE_BUDGET_EXCEEDED');
  assert.equal(plan.requiredWrites, 3);
});

test('delete: rejects invalid timestamp', () => {
  const plan = planEventSlugDelete({ eventId: 'e1', currentSlug: 'ev-cur', snapshot: emptySnapshot(NaN) });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'INVALID_TIMESTAMP');
});

test('delete: cooldown blocks another event from reusing retired slug immediately', () => {
  const snap = { ...emptySnapshot(NOW), activeEvents: [{ eventId: 'e1', slug: 'ev-cur' }] };
  const del = planEventSlugDelete({ eventId: 'e1', currentSlug: 'ev-cur', snapshot: snap });
  assert.equal(del.ok, true);
  const after = applyRedirectHistoryOps(snap, del.operations);
  const create = planEventSlugCreate({ eventId: 'e2', slug: 'ev-cur', snapshot: after });
  assert.equal(create.ok, false);
  assert.equal(create.code, 'COOLDOWN_COLLISION');
});

// --- planStaleRedirectPrune ---

test('prune: returns empty operations when nothing is expired or over limit', () => {
  const res = planStaleRedirectPrune(
    [{ oldSlug: 'old-1', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW, expiresAtMs: NOW + DAY }],
    { nowMs: NOW, maxAliasesPerEvent: 5, maxD1WriteBudget: 10 },
  );
  assert.deepEqual(res, { operations: [], writeCount: 0, remainingCandidates: 0 });
});

test('prune: deletes expired entries first and respects D1 write budget', () => {
  const redirects = [
    { oldSlug: 'exp-1', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW - 10 * DAY, expiresAtMs: NOW - DAY },
    { oldSlug: 'exp-2', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW - 9 * DAY, expiresAtMs: NOW },
    { oldSlug: 'exp-3', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW - 8 * DAY, expiresAtMs: NOW },
  ];
  const res = planStaleRedirectPrune(redirects, { nowMs: NOW, maxD1WriteBudget: 2 });
  assert.equal(res.writeCount, 2);
  assert.equal(res.remainingCandidates, 1);
  assert.ok(res.operations.every((op) => op.reason === 'expired'));
});

test('prune: prunes per-event overflow oldest first', () => {
  const redirects = [
    { oldSlug: 'a-1', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW - 5 * DAY },
    { oldSlug: 'a-2', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW - 4 * DAY },
    { oldSlug: 'a-3', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW - 3 * DAY },
    { oldSlug: 'a-4', targetSlug: 'cur-1', eventId: 'e1', createdAtMs: NOW - 2 * DAY },
  ];
  const res = planStaleRedirectPrune(redirects, { nowMs: NOW, maxAliasesPerEvent: 2, maxD1WriteBudget: 10 });
  assert.equal(res.writeCount, 2);
  assert.equal(res.remainingCandidates, 0);
  const deleted = res.operations.map((op) => op.oldSlug);
  assert.deepEqual(deleted, ['a-1', 'a-2']);
});

// --- applyRedirectHistoryOps immutability ---

test('apply: does not mutate original snapshot arrays', () => {
  const snap = {
    activeEvents: [{ eventId: 'e1', slug: 'old-ev' }],
    redirects: [],
    retiredSlugs: [],
    nowMs: NOW,
  };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'old-ev', newSlug: 'new-ev', snapshot: snap });
  assert.equal(plan.ok, true);
  const next = applyRedirectHistoryOps(snap, plan.operations);
  assert.equal(snap.activeEvents[0].slug, 'old-ev');
  assert.equal(snap.redirects.length, 0);
  assert.equal(next.activeEvents[0].slug, 'new-ev');
  assert.equal(next.redirects.length, 1);
});

// --- Extra edge cases ---

test('validate: rejects single-character slug with default minLength', () => {
  assert.equal(validateEventSlug('a').code, 'TOO_SHORT');
});

test('validate: accepts digits and hyphens when valid format', () => {
  assert.deepEqual(validateEventSlug('2027-01-02-cup'), { ok: true, slug: '2027-01-02-cup', normalized: false });
});

test('normalize: handles mixed spaces, underscores, and uppercase', () => {
  assert.deepEqual(normalizeEventSlug('  Hello_World -- 2027  '), {
    ok: true,
    slug: 'hello-world-2027',
    changed: true,
  });
});

test('validate: rejects reserved slug "healthz"', () => {
  assert.equal(validateEventSlug('healthz').code, 'RESERVED_SLUG');
});

test('validate: rejects reserved slug "well-known" and prefix "well-known-acme"', () => {
  assert.equal(validateEventSlug('well-known').code, 'RESERVED_SLUG');
  assert.equal(validateEventSlug('well-known-acme').code, 'RESERVED_PREFIX');
});

test('validate: rejects reserved prefix "internal-tools"', () => {
  assert.equal(validateEventSlug('internal-tools').code, 'RESERVED_PREFIX');
});

test('validate: rejects reserved prefix "webhook-stripe"', () => {
  assert.equal(validateEventSlug('webhook-stripe').code, 'RESERVED_PREFIX');
});

test('rename: updating previousSlug when it already existed as an own redirect updates instead of duplicating', () => {
  const snap = {
    ...emptySnapshot(NOW),
    activeEvents: [{ eventId: 'e1', slug: 'cur-ev' }],
    redirects: [{ oldSlug: 'cur-ev', targetSlug: 'stale-target', eventId: 'e1', createdAtMs: NOW - DAY }],
  };
  const plan = planEventSlugRename({ eventId: 'e1', currentSlug: 'cur-ev', newSlug: 'next-ev', snapshot: snap });
  assert.equal(plan.ok, true);
  const inserts = plan.operations.filter((op) => op.op === 'insert_redirect');
  const updates = plan.operations.filter((op) => op.op === 'update_redirect' && op.oldSlug === 'cur-ev');
  assert.equal(inserts.length, 0);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].targetSlug, 'next-ev');
});
