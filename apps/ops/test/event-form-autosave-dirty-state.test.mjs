import test from 'node:test';
import assert from 'node:assert/strict';
import * as eventFormMod from '../.test-dist/apps/ops/src/lib/event-form-autosave-dirty-state.js';

const {
  EVENT_FORM_FIELDS,
  EVENT_FORM_VISIBILITIES,
  DRAFT_SCHEMA_VERSION,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_DRAFT_TTL_MS,
  DRAFT_KEY_PREFIX,
  DEFAULT_AUTOSAVE_CONFIG,
  createDefaultEventFormValues,
  cloneEventFormValues,
  areFieldValuesEqual,
  isFieldDirty,
  getDirtyFields,
  hasDirtyFields,
  computeNextAutosaveDeadline,
  shouldTriggerAutosave,
  classifySyncState,
  createEventFormState,
  buildDraftStorageKey,
  isDraftExpired,
  serializeDraft,
  deserializeDraft,
  editField,
  markSaveStarted,
  markSaveSucceeded,
  markSaveFailed,
  markServerRevisionAdvanced,
  restoreDraft,
  discardChanges,
  shouldWarnBeforeUnload,
} = eventFormMod;

function sampleBaseline(overrides = {}) {
  return createDefaultEventFormValues({
    title: 'Winter Meetup',
    slug: 'winter-meetup',
    description: 'Annual community gathering',
    startsAt: '2027-02-01T10:00:00Z',
    endsAt: '2027-02-01T12:00:00Z',
    timezone: 'Asia/Tokyo',
    visibility: 'public',
    allowUnslotted: false,
    maxSlotsPerUser: 2,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// 1. Constants, defaults, cloning (6 tests)
// ---------------------------------------------------------------------------

test('EVENT_FORM_FIELDS lists all 9 EventForm fields in stable order', () => {
  assert.deepEqual(EVENT_FORM_FIELDS, [
    'title',
    'slug',
    'description',
    'startsAt',
    'endsAt',
    'timezone',
    'visibility',
    'allowUnslotted',
    'maxSlotsPerUser',
  ]);
});

test('EVENT_FORM_VISIBILITIES contains public, unlisted, and private', () => {
  assert.deepEqual(EVENT_FORM_VISIBILITIES, ['public', 'unlisted', 'private']);
});

test('default autosave config matches exported default constants', () => {
  assert.equal(DEFAULT_AUTOSAVE_CONFIG.debounceMs, DEFAULT_DEBOUNCE_MS);
  assert.equal(DEFAULT_AUTOSAVE_CONFIG.maxWaitMs, DEFAULT_MAX_WAIT_MS);
  assert.equal(DEFAULT_AUTOSAVE_CONFIG.draftTtlMs, DEFAULT_DRAFT_TTL_MS);
  assert.ok(DEFAULT_MAX_WAIT_MS >= DEFAULT_DEBOUNCE_MS);
  assert.equal(DRAFT_SCHEMA_VERSION, 1);
  assert.equal(DRAFT_KEY_PREFIX, 'ops:event-form-draft:v1:');
});

test('createDefaultEventFormValues provides safe baseline defaults', () => {
  const values = createDefaultEventFormValues();
  assert.equal(values.title, '');
  assert.equal(values.slug, '');
  assert.equal(values.description, '');
  assert.equal(values.startsAt, '');
  assert.equal(values.endsAt, '');
  assert.equal(values.timezone, 'UTC');
  assert.equal(values.visibility, 'private');
  assert.equal(values.allowUnslotted, false);
  assert.equal(values.maxSlotsPerUser, null);
});

test('createDefaultEventFormValues applies partial overrides', () => {
  const values = createDefaultEventFormValues({ title: 'Demo', allowUnslotted: true, maxSlotsPerUser: 5 });
  assert.equal(values.title, 'Demo');
  assert.equal(values.allowUnslotted, true);
  assert.equal(values.maxSlotsPerUser, 5);
  assert.equal(values.timezone, 'UTC');
});

test('cloneEventFormValues returns a distinct shallow copy', () => {
  const orig = sampleBaseline();
  const copy = cloneEventFormValues(orig);
  assert.deepEqual(copy, orig);
  assert.notEqual(copy, orig);
  copy.title = 'Mutated';
  assert.equal(orig.title, 'Winter Meetup');
});

// ---------------------------------------------------------------------------
// 2. Dirty field diffing & equality (16 tests)
// ---------------------------------------------------------------------------

test('getDirtyFields returns empty array when baseline and working match', () => {
  const base = sampleBaseline();
  assert.deepEqual(getDirtyFields(base, cloneEventFormValues(base)), []);
  assert.equal(hasDirtyFields(base, cloneEventFormValues(base)), false);
});

test('isFieldDirty detects title change', () => {
  const base = sampleBaseline();
  const work = { ...base, title: 'Spring Meetup' };
  assert.equal(isFieldDirty(base, work, 'title'), true);
  assert.equal(isFieldDirty(base, work, 'slug'), false);
  assert.deepEqual(getDirtyFields(base, work), ['title']);
});

test('isFieldDirty detects slug change', () => {
  const base = sampleBaseline();
  const work = { ...base, slug: 'spring-meetup' };
  assert.deepEqual(getDirtyFields(base, work), ['slug']);
});

test('isFieldDirty detects description change', () => {
  const base = sampleBaseline();
  const work = { ...base, description: 'Updated desc' };
  assert.deepEqual(getDirtyFields(base, work), ['description']);
});

test('isFieldDirty detects startsAt change', () => {
  const base = sampleBaseline();
  const work = { ...base, startsAt: '2027-02-02T10:00:00Z' };
  assert.deepEqual(getDirtyFields(base, work), ['startsAt']);
});

test('isFieldDirty detects endsAt change', () => {
  const base = sampleBaseline();
  const work = { ...base, endsAt: '2027-02-01T14:00:00Z' };
  assert.deepEqual(getDirtyFields(base, work), ['endsAt']);
});

test('isFieldDirty detects timezone change', () => {
  const base = sampleBaseline();
  const work = { ...base, timezone: 'UTC' };
  assert.deepEqual(getDirtyFields(base, work), ['timezone']);
});

test('isFieldDirty detects visibility change', () => {
  const base = sampleBaseline();
  const work = { ...base, visibility: 'unlisted' };
  assert.deepEqual(getDirtyFields(base, work), ['visibility']);
});

test('isFieldDirty detects allowUnslotted toggle', () => {
  const base = sampleBaseline();
  const work = { ...base, allowUnslotted: true };
  assert.deepEqual(getDirtyFields(base, work), ['allowUnslotted']);
});

test('isFieldDirty detects maxSlotsPerUser numeric change', () => {
  const base = sampleBaseline();
  const work = { ...base, maxSlotsPerUser: 4 };
  assert.deepEqual(getDirtyFields(base, work), ['maxSlotsPerUser']);
});

test('isFieldDirty detects maxSlotsPerUser number to null transition', () => {
  const base = sampleBaseline({ maxSlotsPerUser: 2 });
  const work = { ...base, maxSlotsPerUser: null };
  assert.deepEqual(getDirtyFields(base, work), ['maxSlotsPerUser']);
});

test('isFieldDirty detects maxSlotsPerUser null to number transition', () => {
  const base = sampleBaseline({ maxSlotsPerUser: null });
  const work = { ...base, maxSlotsPerUser: 0 };
  assert.deepEqual(getDirtyFields(base, work), ['maxSlotsPerUser']);
});

test('areFieldValuesEqual treats NaN equal to NaN', () => {
  assert.equal(areFieldValuesEqual('maxSlotsPerUser', Number.NaN, Number.NaN), true);
  assert.equal(areFieldValuesEqual('maxSlotsPerUser', Number.NaN, 1), false);
});

test('areFieldValuesEqual treats -0 equal to +0', () => {
  assert.equal(areFieldValuesEqual('maxSlotsPerUser', -0, 0), true);
});

test('getDirtyFields returns multiple changed fields in canonical order', () => {
  const base = sampleBaseline();
  const work = {
    ...base,
    maxSlotsPerUser: 10,
    title: 'Changed',
    visibility: 'private',
  };
  assert.deepEqual(getDirtyFields(base, work), ['title', 'visibility', 'maxSlotsPerUser']);
  assert.equal(hasDirtyFields(base, work), true);
});

test('getDirtyFields recognizes all 9 fields changed simultaneously', () => {
  const base = sampleBaseline();
  const work = {
    title: 'T2',
    slug: 's2',
    description: 'd2',
    startsAt: '2027-03-01T10:00:00Z',
    endsAt: '2027-03-01T12:00:00Z',
    timezone: 'America/Los_Angeles',
    visibility: 'private',
    allowUnslotted: true,
    maxSlotsPerUser: null,
  };
  assert.deepEqual(getDirtyFields(base, work), EVENT_FORM_FIELDS);
});

// ---------------------------------------------------------------------------
// 3. Debounce / trailing + maxWait scheduling (12 tests)
// ---------------------------------------------------------------------------

test('computeNextAutosaveDeadline returns null when firstDirtyAt is null', () => {
  assert.equal(computeNextAutosaveDeadline(null, 1000), null);
});

test('computeNextAutosaveDeadline returns null when lastEditedAt is null', () => {
  assert.equal(computeNextAutosaveDeadline(1000, null), null);
});

test('computeNextAutosaveDeadline uses trailing debounce before maxWait cap', () => {
  const deadline = computeNextAutosaveDeadline(1000, 1500, { debounceMs: 1200, maxWaitMs: 5000 });
  assert.equal(deadline, 2700);
});

test('computeNextAutosaveDeadline caps deadline at firstDirtyAt + maxWaitMs', () => {
  const deadline = computeNextAutosaveDeadline(1000, 5500, { debounceMs: 1200, maxWaitMs: 5000 });
  assert.equal(deadline, 6000);
});

test('computeNextAutosaveDeadline clamps negative debounceMs to 0', () => {
  const deadline = computeNextAutosaveDeadline(1000, 1000, { debounceMs: -100, maxWaitMs: 5000 });
  assert.equal(deadline, 1000);
});

test('computeNextAutosaveDeadline ensures maxWaitMs >= debounceMs', () => {
  const deadline = computeNextAutosaveDeadline(1000, 1000, { debounceMs: 2000, maxWaitMs: 500 });
  assert.equal(deadline, 3000);
});

test('shouldTriggerAutosave is false for clean idle state', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  assert.equal(shouldTriggerAutosave(state, 999999), false);
});

test('shouldTriggerAutosave is false before deadline', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'New', 1000, { debounceMs: 1200, maxWaitMs: 5000 });
  assert.equal(shouldTriggerAutosave(state, 2199), false);
});

test('shouldTriggerAutosave is true exactly at deadline', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'New', 1000, { debounceMs: 1200, maxWaitMs: 5000 });
  assert.equal(shouldTriggerAutosave(state, 2200), true);
});

test('shouldTriggerAutosave is true after deadline', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'New', 1000, { debounceMs: 1200, maxWaitMs: 5000 });
  assert.equal(shouldTriggerAutosave(state, 5000), true);
});

test('shouldTriggerAutosave is false while save is in flight', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'New', 1000);
  state = markSaveStarted(state, 2200);
  assert.equal(shouldTriggerAutosave(state, 999999), false);
});

test('continuous rapid edits trigger at maxWait deadline', () => {
  const cfg = { debounceMs: 1000, maxWaitMs: 3000 };
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'A', 1000, cfg);
  assert.equal(state.nextAutosaveAt, 2000);
  state = editField(state, 'title', 'AB', 1800, cfg);
  assert.equal(state.nextAutosaveAt, 2800);
  state = editField(state, 'title', 'ABC', 2600, cfg);
  assert.equal(state.nextAutosaveAt, 3600);
  state = editField(state, 'title', 'ABCD', 3400, cfg);
  assert.equal(state.nextAutosaveAt, 4000); // capped at 1000 + 3000
  assert.equal(shouldTriggerAutosave(state, 3999), false);
  assert.equal(shouldTriggerAutosave(state, 4000), true);
});

// ---------------------------------------------------------------------------
// 4. State initialization (6 tests)
// ---------------------------------------------------------------------------

test('createEventFormState initializes create mode with null eventId', () => {
  const state = createEventFormState({ mode: 'create', eventId: 'ignored', baseline: sampleBaseline() });
  assert.equal(state.mode, 'create');
  assert.equal(state.eventId, null);
  assert.equal(state.isDirty, false);
  assert.equal(state.autosaveStatus, 'idle');
  assert.equal(state.conflictStatus, 'clean');
  assert.equal(state.version, 0);
});

test('createEventFormState initializes edit mode with eventId', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-42', baseline: sampleBaseline(), baselineRevision: 3 });
  assert.equal(state.mode, 'edit');
  assert.equal(state.eventId, 'evt-42');
  assert.equal(state.baselineRevision, 3);
  assert.equal(state.serverRevision, 3);
  assert.equal(state.conflictStatus, 'clean');
});

test('createEventFormState detects server-ahead on initial state', () => {
  const state = createEventFormState({
    mode: 'edit',
    eventId: 'evt-42',
    baseline: sampleBaseline(),
    baselineRevision: 2,
    serverRevision: 5,
  });
  assert.equal(state.conflictStatus, 'server-ahead');
});

test('createEventFormState clones baseline so external mutation cannot affect state', () => {
  const base = sampleBaseline();
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: base });
  base.title = 'External mutation';
  assert.equal(state.baseline.title, 'Winter Meetup');
  assert.equal(state.working.title, 'Winter Meetup');
});

test('createEventFormState defaults baselineRevision and serverRevision to 0', () => {
  const state = createEventFormState({ mode: 'create', baseline: createDefaultEventFormValues() });
  assert.equal(state.baselineRevision, 0);
  assert.equal(state.serverRevision, 0);
});

test('createEventFormState starts with no in-flight save and no draft metadata', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  assert.equal(state.inFlightVersion, null);
  assert.equal(state.inFlightValues, null);
  assert.equal(state.inFlightStartedAt, null);
  assert.equal(state.restoredFromDraft, false);
  assert.equal(state.draftSavedAt, null);
  assert.equal(state.draftBaseRevision, null);
  assert.equal(state.pendingFollowUpSave, false);
});

// ---------------------------------------------------------------------------
// 5. editField reducer (10 tests)
// ---------------------------------------------------------------------------

test('editField is a strict reference no-op when value is unchanged', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  const next = editField(state, 'title', 'Winter Meetup', 1000);
  assert.equal(next, state);
});

test('editField transitions state from clean to dirty and scheduled', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  const next = editField(state, 'title', 'Updated Meetup', 1000);
  assert.equal(next.isDirty, true);
  assert.deepEqual(next.dirtyFields, ['title']);
  assert.equal(next.autosaveStatus, 'scheduled');
  assert.equal(next.conflictStatus, 'dirty');
  assert.equal(next.version, 1);
  assert.equal(next.firstDirtyAt, 1000);
  assert.equal(next.lastEditedAt, 1000);
  assert.equal(next.nextAutosaveAt, 1000 + DEFAULT_DEBOUNCE_MS);
});

test('editField does not mutate previous state', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  editField(state, 'title', 'Changed', 1000);
  assert.equal(state.working.title, 'Winter Meetup');
  assert.equal(state.isDirty, false);
  assert.equal(state.version, 0);
});

test('editField reverting back to baseline clears dirty state and autosave timers', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'Temp', 1000);
  state = editField(state, 'title', 'Winter Meetup', 1200);
  assert.equal(state.isDirty, false);
  assert.deepEqual(state.dirtyFields, []);
  assert.equal(state.autosaveStatus, 'idle');
  assert.equal(state.conflictStatus, 'clean');
  assert.equal(state.firstDirtyAt, null);
  assert.equal(state.lastEditedAt, null);
  assert.equal(state.nextAutosaveAt, null);
  assert.equal(state.version, 2);
});

test('editField reverting to baseline clears lastError', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'Temp', 1000);
  state = markSaveFailed(state, { error: 'Network error', now: 2000 });
  assert.equal(state.lastError, 'Network error');
  state = editField(state, 'title', 'Winter Meetup', 2100);
  assert.equal(state.lastError, null);
});

test('editField preserves firstDirtyAt across sequential edits', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'A', 1000);
  state = editField(state, 'slug', 'a', 1500);
  assert.equal(state.firstDirtyAt, 1000);
  assert.equal(state.lastEditedAt, 1500);
  assert.deepEqual(state.dirtyFields, ['title', 'slug']);
});

test('editField while save is in flight keeps status saving and flags pendingFollowUpSave', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'v1', 1000);
  state = markSaveStarted(state, 2200);
  state = editField(state, 'title', 'v2', 2400);
  assert.equal(state.autosaveStatus, 'saving');
  assert.equal(state.pendingFollowUpSave, true);
  assert.equal(state.version, 2);
  assert.equal(state.inFlightVersion, 1);
  assert.equal(state.inFlightValues.title, 'v1');
});

test('editField reverting to baseline while saving clears pendingFollowUpSave', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'v1', 1000);
  state = markSaveStarted(state, 2200);
  state = editField(state, 'title', 'Winter Meetup', 2400);
  assert.equal(state.autosaveStatus, 'saving');
  assert.equal(state.pendingFollowUpSave, false);
  assert.equal(state.isDirty, false);
});

test('editField can switch visibility enum values', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'visibility', 'private', 1000);
  assert.equal(state.working.visibility, 'private');
  assert.deepEqual(state.dirtyFields, ['visibility']);
});

test('editField preserves server-ahead conflict status when dirty', () => {
  let state = createEventFormState({
    mode: 'edit',
    eventId: 'evt-1',
    baseline: sampleBaseline(),
    baselineRevision: 1,
    serverRevision: 2,
  });
  state = editField(state, 'title', 'Local change', 1000);
  assert.equal(state.isDirty, true);
  assert.equal(state.conflictStatus, 'server-ahead');
});

// ---------------------------------------------------------------------------
// 6. In-flight save coalescing (14 tests)
// ---------------------------------------------------------------------------

test('markSaveStarted captures snapshot of version and values', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'Saved Title', 1000);
  state = markSaveStarted(state, 2200);
  assert.equal(state.autosaveStatus, 'saving');
  assert.equal(state.inFlightVersion, 1);
  assert.equal(state.inFlightValues.title, 'Saved Title');
  assert.equal(state.inFlightStartedAt, 2200);
  assert.equal(state.nextAutosaveAt, null);
});

test('markSaveStarted is idempotent when a save is already in flight', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'Saved Title', 1000);
  const started = markSaveStarted(state, 2200);
  const second = markSaveStarted(started, 2500);
  assert.equal(second, started);
});

test('markSaveSucceeded commits snapshot and resets dirty state when no follow-up edits', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 1 });
  state = editField(state, 'title', 'v1', 1000);
  state = markSaveStarted(state, 2200);
  state = markSaveSucceeded(state, { savedRevision: 2, now: 2600 });
  assert.equal(state.isDirty, false);
  assert.deepEqual(state.dirtyFields, []);
  assert.equal(state.baseline.title, 'v1');
  assert.equal(state.baselineRevision, 2);
  assert.equal(state.serverRevision, 2);
  assert.equal(state.autosaveStatus, 'saved');
  assert.equal(state.conflictStatus, 'clean');
  assert.equal(state.inFlightVersion, null);
  assert.equal(state.inFlightValues, null);
  assert.equal(state.lastSavedAt, 2600);
  assert.equal(state.nextAutosaveAt, null);
});

test('markSaveSucceeded coalesces follow-up edits made during in-flight save', () => {
  const cfg = { debounceMs: 1000, maxWaitMs: 4000 };
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 1 });
  state = editField(state, 'title', 'v1', 1000, cfg);
  state = markSaveStarted(state, 2000);
  state = editField(state, 'title', 'v2', 2200, cfg);
  state = markSaveSucceeded(state, { savedRevision: 2, now: 2500 }, cfg);

  assert.equal(state.baseline.title, 'v1');
  assert.equal(state.working.title, 'v2');
  assert.equal(state.isDirty, true);
  assert.deepEqual(state.dirtyFields, ['title']);
  assert.equal(state.autosaveStatus, 'scheduled');
  assert.equal(state.nextAutosaveAt, 3500);
  assert.equal(state.inFlightVersion, null);
  assert.equal(state.pendingFollowUpSave, false);
  assert.equal(state.lastSavedAt, 2500);
});

test('markSaveSucceeded allows follow-up edit of a different field', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 1 });
  state = editField(state, 'title', 'v1', 1000);
  state = markSaveStarted(state, 2200);
  state = editField(state, 'slug', 'v1-slug', 2300);
  state = markSaveSucceeded(state, { savedRevision: 2, now: 2500 });

  assert.equal(state.baseline.title, 'v1');
  assert.equal(state.baseline.slug, 'winter-meetup');
  assert.deepEqual(state.dirtyFields, ['slug']);
  assert.equal(state.autosaveStatus, 'scheduled');
});

test('markSaveSucceeded with explicit savedValues uses server-normalized payload', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 1 });
  state = editField(state, 'slug', 'My Event!', 1000);
  state = markSaveStarted(state, 2200);
  const normalized = sampleBaseline({ slug: 'my-event' });
  state = markSaveSucceeded(state, { savedRevision: 2, now: 2500, savedValues: normalized });

  assert.equal(state.baseline.slug, 'my-event');
  assert.equal(state.working.slug, 'My Event!');
  assert.equal(state.isDirty, true);
  assert.deepEqual(state.dirtyFields, ['slug']);
});

test('markSaveSucceeded does not regress baselineRevision or serverRevision', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 5, serverRevision: 6 });
  state = editField(state, 'title', 'v1', 1000);
  state = markSaveStarted(state, 2200);
  state = markSaveSucceeded(state, { savedRevision: 4, now: 2500 });
  assert.equal(state.baselineRevision, 5);
  assert.equal(state.serverRevision, 6);
});

test('markSaveSucceeded clears restoredFromDraft when fully saved', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  const raw = serializeDraft(editField(state, 'title', 'Draft', 1000), 1000);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  state = restoreDraft(state, parsed.draft, 1500);
  assert.equal(state.restoredFromDraft, true);
  state = markSaveStarted(state, 3000);
  state = markSaveSucceeded(state, { savedRevision: 3, now: 3200 });
  assert.equal(state.restoredFromDraft, false);
  assert.equal(state.draftSavedAt, null);
  assert.equal(state.draftBaseRevision, null);
});

test('markSaveSucceeded keeps restoredFromDraft if follow-up edits remain', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  const raw = serializeDraft(editField(state, 'title', 'Draft', 1000), 1000);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  state = restoreDraft(state, parsed.draft, 1500);
  state = markSaveStarted(state, 3000);
  state = editField(state, 'description', 'More', 3100);
  state = markSaveSucceeded(state, { savedRevision: 3, now: 3200 });
  assert.equal(state.restoredFromDraft, true);
  assert.equal(state.isDirty, true);
});

test('markSaveFailed sets error status and preserves dirty working values', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'Unsaved', 1000);
  state = markSaveStarted(state, 2200);
  state = markSaveFailed(state, { error: '503 Service Unavailable', now: 2600 });
  assert.equal(state.autosaveStatus, 'error');
  assert.equal(state.lastError, '503 Service Unavailable');
  assert.equal(state.inFlightVersion, null);
  assert.equal(state.inFlightValues, null);
  assert.equal(state.isDirty, true);
  assert.equal(state.working.title, 'Unsaved');
  assert.equal(state.nextAutosaveAt, null);
});

test('markSaveFailed supports explicit retryAt timestamp', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'Unsaved', 1000);
  state = markSaveStarted(state, 2200);
  state = markSaveFailed(state, { error: 'Timeout', now: 2600, retryAt: 5600 });
  assert.equal(state.nextAutosaveAt, 5600);
});

test('markSaveFailed clears pendingFollowUpSave', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'v1', 1000);
  state = markSaveStarted(state, 2200);
  state = editField(state, 'title', 'v2', 2300);
  assert.equal(state.pendingFollowUpSave, true);
  state = markSaveFailed(state, { error: 'Offline', now: 2600 });
  assert.equal(state.pendingFollowUpSave, false);
});

test('markSaveSucceeded after prior failure clears lastError', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 1 });
  state = editField(state, 'title', 'v1', 1000);
  state = markSaveStarted(state, 2200);
  state = markSaveFailed(state, { error: 'Temp error', now: 2400 });
  state = markSaveStarted(state, 3000);
  state = markSaveSucceeded(state, { savedRevision: 2, now: 3200 });
  assert.equal(state.lastError, null);
  assert.equal(state.autosaveStatus, 'saved');
});

test('markSaveSucceeded handles being called with no inFlightValues snapshot', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 1 });
  state = editField(state, 'title', 'Direct', 1000);
  state = markSaveSucceeded(state, { savedRevision: 2, now: 2000 });
  assert.equal(state.baseline.title, 'Direct');
  assert.equal(state.isDirty, false);
  assert.equal(state.autosaveStatus, 'saved');
});

// ---------------------------------------------------------------------------
// 7. Draft storage key, serialization, deserialization & TTL (14 tests)
// ---------------------------------------------------------------------------

test('buildDraftStorageKey returns canonical key for create mode', () => {
  assert.equal(buildDraftStorageKey('create', null), 'ops:event-form-draft:v1:new');
  assert.equal(buildDraftStorageKey('create', 'abc'), 'ops:event-form-draft:v1:new');
});

test('buildDraftStorageKey URL-encodes eventId for edit mode', () => {
  assert.equal(buildDraftStorageKey('edit', 'evt-123'), 'ops:event-form-draft:v1:event:evt-123');
  assert.equal(buildDraftStorageKey('edit', 'a/b c'), 'ops:event-form-draft:v1:event:a%2Fb%20c');
});

test('buildDraftStorageKey falls back to unknown when edit eventId is empty', () => {
  assert.equal(buildDraftStorageKey('edit', null), 'ops:event-form-draft:v1:event:unknown');
  assert.equal(buildDraftStorageKey('edit', '   '), 'ops:event-form-draft:v1:event:unknown');
});

test('serializeDraft and deserializeDraft round-trip valid state', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-9', baseline: sampleBaseline(), baselineRevision: 4 });
  state = editField(state, 'title', 'Draft Title', 1000);
  const raw = serializeDraft(state, 2000, 60_000);
  const result = deserializeDraft(raw, 5000);
  assert.equal(result.ok, true);
  assert.equal(result.draft.schemaVersion, DRAFT_SCHEMA_VERSION);
  assert.equal(result.draft.mode, 'edit');
  assert.equal(result.draft.eventId, 'evt-9');
  assert.equal(result.draft.baseRevision, 4);
  assert.equal(result.draft.savedAt, 2000);
  assert.equal(result.draft.expiresAt, 62_000);
  assert.equal(result.draft.values.title, 'Draft Title');
});

test('isDraftExpired returns false strictly before expiresAt and true at/after', () => {
  assert.equal(isDraftExpired({ expiresAt: 5000 }, 4999), false);
  assert.equal(isDraftExpired({ expiresAt: 5000 }, 5000), true);
  assert.equal(isDraftExpired({ expiresAt: 5000 }, 5001), true);
});

test('deserializeDraft returns empty for null, undefined, or whitespace', () => {
  assert.deepEqual(deserializeDraft(null, 1000), { ok: false, reason: 'empty' });
  assert.deepEqual(deserializeDraft(undefined, 1000), { ok: false, reason: 'empty' });
  assert.deepEqual(deserializeDraft('   ', 1000), { ok: false, reason: 'empty' });
});

test('deserializeDraft returns invalid-json on malformed JSON', () => {
  assert.deepEqual(deserializeDraft('{bad json', 1000), { ok: false, reason: 'invalid-json' });
});

test('deserializeDraft returns invalid-shape on array or primitive JSON', () => {
  assert.deepEqual(deserializeDraft('[]', 1000), { ok: false, reason: 'invalid-shape' });
  assert.deepEqual(deserializeDraft('"hello"', 1000), { ok: false, reason: 'invalid-shape' });
  assert.deepEqual(deserializeDraft('123', 1000), { ok: false, reason: 'invalid-shape' });
});

test('deserializeDraft returns schema-mismatch on wrong schemaVersion', () => {
  const payload = JSON.stringify({
    schemaVersion: 99,
    mode: 'create',
    eventId: null,
    baseRevision: 0,
    savedAt: 1000,
    expiresAt: 9000,
    values: sampleBaseline(),
  });
  assert.deepEqual(deserializeDraft(payload, 2000), { ok: false, reason: 'schema-mismatch' });
});

test('deserializeDraft returns invalid-shape on negative or fractional baseRevision', () => {
  const neg = JSON.stringify({
    schemaVersion: 1,
    mode: 'edit',
    eventId: 'evt-1',
    baseRevision: -1,
    savedAt: 1000,
    expiresAt: 9000,
    values: sampleBaseline(),
  });
  const frac = JSON.stringify({
    schemaVersion: 1,
    mode: 'edit',
    eventId: 'evt-1',
    baseRevision: 1.5,
    savedAt: 1000,
    expiresAt: 9000,
    values: sampleBaseline(),
  });
  assert.deepEqual(deserializeDraft(neg, 2000), { ok: false, reason: 'invalid-shape' });
  assert.deepEqual(deserializeDraft(frac, 2000), { ok: false, reason: 'invalid-shape' });
});

test('deserializeDraft returns expired when now >= expiresAt', () => {
  const state = createEventFormState({ mode: 'create', baseline: sampleBaseline() });
  const raw = serializeDraft(state, 1000, 5000);
  assert.deepEqual(deserializeDraft(raw, 6000), { ok: false, reason: 'expired' });
  assert.deepEqual(deserializeDraft(raw, 9000), { ok: false, reason: 'expired' });
});

test('deserializeDraft returns invalid-values for bad visibility', () => {
  const payload = JSON.stringify({
    schemaVersion: 1,
    mode: 'edit',
    eventId: 'evt-1',
    baseRevision: 1,
    savedAt: 1000,
    expiresAt: 9000,
    values: { ...sampleBaseline(), visibility: 'friends-only' },
  });
  assert.deepEqual(deserializeDraft(payload, 2000), { ok: false, reason: 'invalid-values' });
});

test('deserializeDraft returns invalid-values for non-boolean allowUnslotted', () => {
  const payload = JSON.stringify({
    schemaVersion: 1,
    mode: 'edit',
    eventId: 'evt-1',
    baseRevision: 1,
    savedAt: 1000,
    expiresAt: 9000,
    values: { ...sampleBaseline(), allowUnslotted: 'yes' },
  });
  assert.deepEqual(deserializeDraft(payload, 2000), { ok: false, reason: 'invalid-values' });
});

test('deserializeDraft returns invalid-values for invalid maxSlotsPerUser', () => {
  const payload = JSON.stringify({
    schemaVersion: 1,
    mode: 'edit',
    eventId: 'evt-1',
    baseRevision: 1,
    savedAt: 1000,
    expiresAt: 9000,
    values: { ...sampleBaseline(), maxSlotsPerUser: '2' },
  });
  assert.deepEqual(deserializeDraft(payload, 2000), { ok: false, reason: 'invalid-values' });
});

// ---------------------------------------------------------------------------
// 8. Server-revision conflict classification (8 tests)
// ---------------------------------------------------------------------------

test('classifySyncState returns clean when unchanged and revisions match', () => {
  assert.equal(
    classifySyncState({ isDirty: false, baselineRevision: 2, serverRevision: 2, restoredFromDraft: false }),
    'clean',
  );
});

test('classifySyncState returns dirty when edited and revisions match', () => {
  assert.equal(
    classifySyncState({ isDirty: true, baselineRevision: 2, serverRevision: 2, restoredFromDraft: false }),
    'dirty',
  );
});

test('classifySyncState returns server-ahead when serverRevision > baselineRevision and not from draft', () => {
  assert.equal(
    classifySyncState({ isDirty: false, baselineRevision: 2, serverRevision: 3, restoredFromDraft: false }),
    'server-ahead',
  );
  assert.equal(
    classifySyncState({ isDirty: true, baselineRevision: 2, serverRevision: 3, restoredFromDraft: false }),
    'server-ahead',
  );
});

test('classifySyncState returns stale-draft when draftBaseRevision < serverRevision', () => {
  assert.equal(
    classifySyncState({
      isDirty: true,
      baselineRevision: 3,
      serverRevision: 3,
      restoredFromDraft: true,
      draftBaseRevision: 2,
    }),
    'stale-draft',
  );
});

test('classifySyncState returns stale-draft when restoredFromDraft and server ahead', () => {
  assert.equal(
    classifySyncState({
      isDirty: true,
      baselineRevision: 2,
      serverRevision: 4,
      restoredFromDraft: true,
      draftBaseRevision: 2,
    }),
    'stale-draft',
  );
});

test('markServerRevisionAdvanced updates serverRevision and conflictStatus', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  const advanced = markServerRevisionAdvanced(state, 4);
  assert.equal(advanced.serverRevision, 4);
  assert.equal(advanced.conflictStatus, 'server-ahead');
});

test('markServerRevisionAdvanced is a no-op when revision is not higher', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2, serverRevision: 3 });
  assert.equal(markServerRevisionAdvanced(state, 3), state);
  assert.equal(markServerRevisionAdvanced(state, 1), state);
});

test('markServerRevisionAdvanced transitions restored draft to stale-draft', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  const raw = serializeDraft(editField(state, 'title', 'Draft', 1000), 1000);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  state = restoreDraft(state, parsed.draft, 1500);
  assert.equal(state.conflictStatus, 'dirty');
  state = markServerRevisionAdvanced(state, 3);
  assert.equal(state.conflictStatus, 'stale-draft');
});

// ---------------------------------------------------------------------------
// 9. restoreDraft reducer (7 tests)
// ---------------------------------------------------------------------------

test('restoreDraft applies draft values, marks dirty, and schedules autosave when current', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  const raw = serializeDraft(editField(state, 'title', 'Recovered', 1000), 1000);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  state = restoreDraft(state, parsed.draft, 1500, { debounceMs: 800, maxWaitMs: 3000 });

  assert.equal(state.working.title, 'Recovered');
  assert.equal(state.isDirty, true);
  assert.deepEqual(state.dirtyFields, ['title']);
  assert.equal(state.restoredFromDraft, true);
  assert.equal(state.draftSavedAt, 1000);
  assert.equal(state.draftBaseRevision, 2);
  assert.equal(state.conflictStatus, 'dirty');
  assert.equal(state.autosaveStatus, 'scheduled');
  assert.equal(state.nextAutosaveAt, 2300);
});

test('restoreDraft marks stale-draft and does NOT auto-schedule overwrite', () => {
  const older = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 1 });
  const raw = serializeDraft(editField(older, 'title', 'Stale', 1000), 1000);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);

  const current = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 3 });
  const restored = restoreDraft(current, parsed.draft, 1500);
  assert.equal(restored.working.title, 'Stale');
  assert.equal(restored.isDirty, true);
  assert.equal(restored.conflictStatus, 'stale-draft');
  assert.equal(restored.autosaveStatus, 'idle');
  assert.equal(restored.nextAutosaveAt, null);
});

test('restoreDraft with identical values stays clean and idle', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  const raw = serializeDraft(state, 1000);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  const restored = restoreDraft(state, parsed.draft, 1500);
  assert.equal(restored.isDirty, false);
  assert.deepEqual(restored.dirtyFields, []);
  assert.equal(restored.autosaveStatus, 'idle');
  assert.equal(restored.conflictStatus, 'clean');
  assert.equal(restored.restoredFromDraft, true);
});

test('restoreDraft increments version counter', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  const raw = serializeDraft(editField(state, 'title', 'V', 1000), 1000);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  const restored = restoreDraft(state, parsed.draft, 1500);
  assert.equal(restored.version, state.version + 1);
});

test('restoreDraft clears lastError', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  state = editField(state, 'title', 'Fail', 1000);
  state = markSaveFailed(state, { error: 'Boom', now: 1200 });
  const raw = serializeDraft(editField(state, 'title', 'Draft', 1300), 1300);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  state = restoreDraft(state, parsed.draft, 1500);
  assert.equal(state.lastError, null);
});

test('restoreDraft while saving keeps autosaveStatus saving and does not schedule', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  state = editField(state, 'title', 'InFlight', 1000);
  state = markSaveStarted(state, 1200);
  const raw = serializeDraft(editField(state, 'title', 'Draft', 1300), 1300);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  state = restoreDraft(state, parsed.draft, 1500);
  assert.equal(state.autosaveStatus, 'saving');
  assert.equal(state.nextAutosaveAt, null);
});

test('restoreDraft clones draft values so mutating draft later does not mutate state', () => {
  const state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  const raw = serializeDraft(editField(state, 'title', 'Draft', 1000), 1000);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  const restored = restoreDraft(state, parsed.draft, 1500);
  parsed.draft.values.title = 'Mutated';
  assert.equal(restored.working.title, 'Draft');
});

// ---------------------------------------------------------------------------
// 10. discardChanges & shouldWarnBeforeUnload (8 tests)
// ---------------------------------------------------------------------------

test('discardChanges resets working values back to baseline and clears dirty flags', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  state = editField(state, 'title', 'Dirty Title', 1000);
  state = editField(state, 'allowUnslotted', true, 1200);
  const discarded = discardChanges(state);

  assert.deepEqual(discarded.working, state.baseline);
  assert.equal(discarded.isDirty, false);
  assert.deepEqual(discarded.dirtyFields, []);
  assert.equal(discarded.autosaveStatus, 'idle');
  assert.equal(discarded.conflictStatus, 'clean');
  assert.equal(discarded.firstDirtyAt, null);
  assert.equal(discarded.lastEditedAt, null);
  assert.equal(discarded.nextAutosaveAt, null);
  assert.equal(discarded.lastError, null);
  assert.equal(discarded.version, state.version + 1);
});

test('discardChanges clears restoredFromDraft metadata', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  const raw = serializeDraft(editField(state, 'title', 'Draft', 1000), 1000);
  const parsed = deserializeDraft(raw, 1500);
  assert.equal(parsed.ok, true);
  state = restoreDraft(state, parsed.draft, 1500);
  state = discardChanges(state);
  assert.equal(state.restoredFromDraft, false);
  assert.equal(state.draftSavedAt, null);
  assert.equal(state.draftBaseRevision, null);
});

test('discardChanges preserves server-ahead conflict status', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2, serverRevision: 4 });
  state = editField(state, 'title', 'Local', 1000);
  state = discardChanges(state);
  assert.equal(state.isDirty, false);
  assert.equal(state.conflictStatus, 'server-ahead');
});

test('discardChanges while saving keeps autosaveStatus saving', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline(), baselineRevision: 2 });
  state = editField(state, 'title', 'Local', 1000);
  state = markSaveStarted(state, 1200);
  state = discardChanges(state);
  assert.equal(state.isDirty, false);
  assert.equal(state.autosaveStatus, 'saving');
});

test('shouldWarnBeforeUnload returns false for clean idle and saved states', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  assert.equal(shouldWarnBeforeUnload(state), false);
  state = editField(state, 'title', 'Saved', 1000);
  state = markSaveStarted(state, 1200);
  state = markSaveSucceeded(state, { savedRevision: 1, now: 1400 });
  assert.equal(shouldWarnBeforeUnload(state), false);
});

test('shouldWarnBeforeUnload returns true when form has dirty fields', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'Dirty', 1000);
  assert.equal(shouldWarnBeforeUnload(state), true);
});

test('shouldWarnBeforeUnload returns true while save is in flight even if discarded', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'InFlight', 1000);
  state = markSaveStarted(state, 1200);
  state = discardChanges(state);
  assert.equal(state.isDirty, false);
  assert.equal(shouldWarnBeforeUnload(state), true);
});

test('shouldWarnBeforeUnload returns true after failed save with dirty values', () => {
  let state = createEventFormState({ mode: 'edit', eventId: 'evt-1', baseline: sampleBaseline() });
  state = editField(state, 'title', 'Unsaved', 1000);
  state = markSaveStarted(state, 1200);
  state = markSaveFailed(state, { error: 'Network down', now: 1400 });
  assert.equal(shouldWarnBeforeUnload(state), true);
});
