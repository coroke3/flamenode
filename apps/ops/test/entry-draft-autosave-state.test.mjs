import assert from "node:assert/strict";
import test from "node:test";

import {
  CONFLICT_RESOLUTION_STRATEGIES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  ENTRY_DRAFT_AUTOSAVE_STATUSES,
  ENTRY_DRAFT_EDITABLE_FIELDS,
  ENTRY_DRAFT_MODES,
  MAX_DESCRIPTION_LENGTH,
  MAX_DRAFT_BYTES,
  MAX_SLOT_ID_LENGTH,
  MAX_TAG_LENGTH,
  MAX_TAGS,
  MAX_TITLE_LENGTH,
  MAX_URL_LENGTH,
  areEntryDraftFieldsEqual,
  buildAutosavePayload,
  computeDirtyFields,
  computeRetryBackoffDelayMs,
  createEntryDraftAutosaveState,
  deepFreeze,
  discardLocalDraftChanges,
  editDraftField,
  getUtf8ByteLength,
  markDraftSaveConflict,
  markDraftSaveError,
  markDraftSaveStarted,
  markDraftSaveSucceeded,
  normalizeEntryDraftFields,
  patchDraftFields,
  reduceEntryDraftAutosaveState,
  resetDraftBaseline,
  resolveDraftConflict,
  selectEntryDraftAutosaveSummary,
  serializeAutosavePayload,
  validateEntryDraftForAutosave,
} from "../.test-dist/apps/ops/src/lib/entry-draft-autosave-state.js";

const T0 = "2026-12-31T09:00:00.000Z";
const T1 = "2026-12-31T09:01:00.000Z";
const T2 = "2026-12-31T09:02:00.000Z";
const T3 = "2026-12-31T09:03:00.000Z";
const T4 = "2026-12-31T09:04:00.000Z";

function baseState(overrides = {}) {
  return createEntryDraftAutosaveState({
    mode: "slotted",
    draftId: "draft-1",
    revision: 3,
    updatedAt: T0,
    initialFields: {
      title: "Initial Title",
      url: "https://example.com/video/1",
      description: "Initial description",
      tags: ["news", "music"],
      slotId: "slot-a",
    },
    ...overrides,
  });
}

// 1-4: Constants
test("exports expected entry draft modes", () => {
  assert.deepEqual(ENTRY_DRAFT_MODES, ["slotted", "unslotted"]);
});

test("exports expected autosave statuses", () => {
  assert.deepEqual(ENTRY_DRAFT_AUTOSAVE_STATUSES, [
    "idle",
    "dirty",
    "saving",
    "saved",
    "conflict",
    "error",
  ]);
});

test("exports expected conflict resolution strategies", () => {
  assert.deepEqual(CONFLICT_RESOLUTION_STRATEGIES, [
    "keep_local",
    "accept_server",
  ]);
});

test("exports expected editable fields and numeric limits", () => {
  assert.deepEqual(ENTRY_DRAFT_EDITABLE_FIELDS, [
    "title",
    "url",
    "description",
    "tags",
    "slotId",
  ]);
  assert.equal(MAX_TITLE_LENGTH, 200);
  assert.equal(MAX_URL_LENGTH, 2048);
  assert.equal(MAX_DESCRIPTION_LENGTH, 4000);
  assert.equal(MAX_TAG_LENGTH, 50);
  assert.equal(MAX_TAGS, 20);
  assert.equal(MAX_SLOT_ID_LENGTH, 128);
  assert.equal(MAX_DRAFT_BYTES, 16384);
  assert.equal(DEFAULT_RETRY_BASE_DELAY_MS, 1000);
  assert.equal(DEFAULT_RETRY_MAX_DELAY_MS, 60000);
  assert.equal(DEFAULT_MAX_RETRIES, 5);
});

// 5-9: deepFreeze & normalization
test("deepFreeze freezes nested objects and arrays", () => {
  const value = deepFreeze({ nested: { list: [1, { a: "x" }] } });
  assert.equal(Object.isFrozen(value), true);
  assert.equal(Object.isFrozen(value.nested), true);
  assert.equal(Object.isFrozen(value.nested.list), true);
  assert.equal(Object.isFrozen(value.nested.list[1]), true);
});

test("deepFreeze handles null and primitive values safely", () => {
  assert.equal(deepFreeze(null), null);
  assert.equal(deepFreeze(undefined), undefined);
  assert.equal(deepFreeze(42), 42);
  assert.equal(deepFreeze("hello"), "hello");
  assert.equal(deepFreeze(true), true);
});

test("normalizeEntryDraftFields fills defaults when called with undefined", () => {
  const fields = normalizeEntryDraftFields();
  assert.deepEqual(fields, {
    title: "",
    url: "",
    description: "",
    tags: [],
    slotId: null,
  });
  assert.equal(Object.isFrozen(fields), true);
  assert.equal(Object.isFrozen(fields.tags), true);
});

test("normalizeEntryDraftFields clones tags array and does not reflect later caller mutation", () => {
  const sourceTags = ["a", "b"];
  const fields = normalizeEntryDraftFields({ tags: sourceTags, slotId: "s1" });
  sourceTags.push("c");
  assert.deepEqual(fields.tags, ["a", "b"]);
  assert.equal(fields.slotId, "s1");
});

test("normalizeEntryDraftFields normalizes empty slotId string to null", () => {
  const fields = normalizeEntryDraftFields({ slotId: "" });
  assert.equal(fields.slotId, null);
});

// 10-14: Equality, dirty fields, UTF-8 byte length
test("areEntryDraftFieldsEqual returns true for identical fields", () => {
  const a = normalizeEntryDraftFields({
    title: "T",
    url: "https://a.example",
    description: "D",
    tags: ["x", "y"],
    slotId: "s",
  });
  const b = normalizeEntryDraftFields({ ...a, tags: ["x", "y"] });
  assert.equal(areEntryDraftFieldsEqual(a, b), true);
});

test("areEntryDraftFieldsEqual detects tag order change", () => {
  const a = normalizeEntryDraftFields({ tags: ["x", "y"] });
  const b = normalizeEntryDraftFields({ tags: ["y", "x"] });
  assert.equal(areEntryDraftFieldsEqual(a, b), false);
});

test("computeDirtyFields returns empty frozen array when fields match", () => {
  const a = normalizeEntryDraftFields({ title: "Same", tags: ["t"] });
  const b = normalizeEntryDraftFields({ title: "Same", tags: ["t"] });
  const dirty = computeDirtyFields(a, b);
  assert.deepEqual(dirty, []);
  assert.equal(Object.isFrozen(dirty), true);
});

test("computeDirtyFields reports all changed fields in canonical order", () => {
  const a = normalizeEntryDraftFields({
    title: "A",
    url: "https://a.example",
    description: "da",
    tags: ["1"],
    slotId: "s1",
  });
  const b = normalizeEntryDraftFields({
    title: "B",
    url: "https://b.example",
    description: "db",
    tags: ["1", "2"],
    slotId: null,
  });
  assert.deepEqual(computeDirtyFields(a, b), [
    "title",
    "url",
    "description",
    "tags",
    "slotId",
  ]);
});

test("getUtf8ByteLength measures ASCII and multibyte UTF-8 characters accurately", () => {
  assert.equal(getUtf8ByteLength("abc"), 3);
  assert.equal(getUtf8ByteLength("あいう"), 9);
  assert.equal(getUtf8ByteLength("🔥"), 4);
});

// 15-20: createEntryDraftAutosaveState
test("createEntryDraftAutosaveState initializes slotted idle state", () => {
  const state = baseState();
  assert.equal(state.mode, "slotted");
  assert.equal(state.draftId, "draft-1");
  assert.equal(state.status, "idle");
  assert.equal(state.revision, 3);
  assert.equal(state.hasUnsavedChanges, false);
  assert.deepEqual(state.dirtyFields, []);
  assert.equal(state.inFlight, null);
  assert.equal(state.inFlightRevision, null);
  assert.equal(state.serverSnapshot, null);
  assert.equal(state.lastSavedAt, T0);
  assert.equal(state.lastEditedAt, null);
  assert.equal(state.lastSaveStartedAt, null);
  assert.equal(state.lastError, null);
  assert.equal(state.retry.retryCount, 0);
  assert.equal(state.retry.canRetry, true);
  assert.equal(state.retry.nextRetryDelayMs, null);
});

test("createEntryDraftAutosaveState initializes unslotted mode with empty defaults", () => {
  const state = createEntryDraftAutosaveState({
    mode: "unslotted",
    draftId: "draft-u",
  });
  assert.equal(state.mode, "unslotted");
  assert.equal(state.revision, 0);
  assert.equal(state.lastSavedAt, null);
  assert.equal(state.baseline.slotId, null);
  assert.equal(state.local.slotId, null);
});

test("createEntryDraftAutosaveState deeply freezes entire state tree", () => {
  const state = baseState();
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.baseline), true);
  assert.equal(Object.isFrozen(state.baseline.tags), true);
  assert.equal(Object.isFrozen(state.local), true);
  assert.equal(Object.isFrozen(state.local.tags), true);
  assert.equal(Object.isFrozen(state.dirtyFields), true);
  assert.equal(Object.isFrozen(state.retry), true);
});

test("createEntryDraftAutosaveState isolates state from input mutations", () => {
  const tags = ["alpha"];
  const initialFields = { title: "Orig", tags };
  const state = createEntryDraftAutosaveState({
    mode: "slotted",
    draftId: "d-iso",
    initialFields,
  });
  tags.push("beta");
  initialFields.title = "Mutated";
  assert.equal(state.baseline.title, "Orig");
  assert.deepEqual(state.baseline.tags, ["alpha"]);
  assert.deepEqual(state.local.tags, ["alpha"]);
});

test("createEntryDraftAutosaveState sanitizes negative revision and invalid retry config", () => {
  const state = createEntryDraftAutosaveState({
    mode: "slotted",
    draftId: "d-neg",
    revision: -5,
    maxRetries: -2,
    baseDelayMs: -10,
    maxDelayMs: 500,
  });
  assert.equal(state.revision, 0);
  assert.equal(state.retry.maxRetries, DEFAULT_MAX_RETRIES);
  assert.equal(state.retry.baseDelayMs, DEFAULT_RETRY_BASE_DELAY_MS);
  assert.equal(state.retry.maxDelayMs, DEFAULT_RETRY_BASE_DELAY_MS);
});

test("createEntryDraftAutosaveState floors fractional revision", () => {
  const state = createEntryDraftAutosaveState({
    mode: "unslotted",
    draftId: "d-frac",
    revision: 4.9,
  });
  assert.equal(state.revision, 4);
});

// 21-28: editDraftField & patchDraftFields
test("editDraftField updates title and marks state dirty", () => {
  const s0 = baseState();
  const s1 = editDraftField(s0, {
    type: "edit_field",
    field: "title",
    value: "New Title",
    editedAt: T1,
  });
  assert.equal(s1.status, "dirty");
  assert.equal(s1.local.title, "New Title");
  assert.equal(s1.baseline.title, "Initial Title");
  assert.deepEqual(s1.dirtyFields, ["title"]);
  assert.equal(s1.hasUnsavedChanges, true);
  assert.equal(s1.lastEditedAt, T1);
  assert.equal(s0.local.title, "Initial Title");
});

test("editDraftField updates url", () => {
  const s1 = editDraftField(baseState(), {
    type: "edit_field",
    field: "url",
    value: "https://example.com/video/2",
    editedAt: T1,
  });
  assert.equal(s1.local.url, "https://example.com/video/2");
  assert.deepEqual(s1.dirtyFields, ["url"]);
});

test("editDraftField updates description", () => {
  const s1 = editDraftField(baseState(), {
    type: "edit_field",
    field: "description",
    value: "Updated description",
    editedAt: T1,
  });
  assert.equal(s1.local.description, "Updated description");
  assert.deepEqual(s1.dirtyFields, ["description"]);
});

test("editDraftField updates tags without retaining caller array reference", () => {
  const tags = ["live", "rock"];
  const s1 = editDraftField(baseState(), {
    type: "edit_field",
    field: "tags",
    value: tags,
    editedAt: T1,
  });
  tags.push("mutated");
  assert.deepEqual(s1.local.tags, ["live", "rock"]);
  assert.deepEqual(s1.dirtyFields, ["tags"]);
});

test("editDraftField updates slotId to new value and back to null", () => {
  const s1 = editDraftField(baseState(), {
    type: "edit_field",
    field: "slotId",
    value: null,
    editedAt: T1,
  });
  assert.equal(s1.local.slotId, null);
  assert.deepEqual(s1.dirtyFields, ["slotId"]);
});

test("editing a field back to baseline transitions dirty -> idle", () => {
  const s1 = editDraftField(baseState(), {
    type: "edit_field",
    field: "title",
    value: "Temp",
    editedAt: T1,
  });
  const s2 = editDraftField(s1, {
    type: "edit_field",
    field: "title",
    value: "Initial Title",
    editedAt: T2,
  });
  assert.equal(s2.status, "idle");
  assert.equal(s2.hasUnsavedChanges, false);
  assert.deepEqual(s2.dirtyFields, []);
});

test("patchDraftFields applies multiple field updates atomically", () => {
  const s1 = patchDraftFields(
    baseState(),
    { title: "Multi", tags: ["one", "two"], slotId: "slot-b" },
    T1,
  );
  assert.equal(s1.status, "dirty");
  assert.deepEqual(s1.dirtyFields, ["title", "tags", "slotId"]);
  assert.equal(s1.local.url, "https://example.com/video/1");
});

test("patchDraftFields clears prior non-conflict error when reverted to baseline", () => {
  const s1 = editDraftField(baseState(), {
    type: "edit_field",
    field: "title",
    value: "Temp",
    editedAt: T1,
  });
  const sErr = markDraftSaveError(s1, {
    code: "NETWORK",
    message: "offline",
    retryable: true,
    occurredAt: T2,
  });
  const sBack = patchDraftFields(sErr, { title: "Initial Title" }, T3);
  assert.equal(sBack.status, "idle");
  assert.equal(sBack.lastError, null);
});

// 29-35: save_started & save_succeeded
test("markDraftSaveStarted snapshots local fields as inFlight", () => {
  const s1 = editDraftField(baseState(), {
    type: "edit_field",
    field: "title",
    value: "Saving Title",
    editedAt: T1,
  });
  const s2 = markDraftSaveStarted(s1, T2);
  assert.equal(s2.status, "saving");
  assert.equal(s2.inFlightRevision, 3);
  assert.equal(s2.lastSaveStartedAt, T2);
  assert.deepEqual(s2.inFlight, s1.local);
  assert.equal(Object.isFrozen(s2.inFlight), true);
});

test("markDraftSaveStarted is a no-op while in conflict state", () => {
  const sConflict = markDraftSaveConflict(
    editDraftField(baseState(), {
      type: "edit_field",
      field: "title",
      value: "Local",
      editedAt: T1,
    }),
    {
      revision: 4,
      fields: { title: "Server", url: "", description: "", tags: [], slotId: null },
      updatedAt: T2,
    },
    T2,
  );
  const sAfter = markDraftSaveStarted(sConflict, T3);
  assert.equal(sAfter.status, "conflict");
  assert.equal(sAfter.inFlight, null);
});

test("markDraftSaveSucceeded advances revision and clears dirty when unchanged during save", () => {
  const s1 = editDraftField(baseState(), {
    type: "edit_field",
    field: "title",
    value: "Saved Title",
    editedAt: T1,
  });
  const s2 = markDraftSaveStarted(s1, T2);
  const s3 = markDraftSaveSucceeded(s2, 4, T3);
  assert.equal(s3.status, "saved");
  assert.equal(s3.revision, 4);
  assert.equal(s3.baseline.title, "Saved Title");
  assert.equal(s3.local.title, "Saved Title");
  assert.equal(s3.hasUnsavedChanges, false);
  assert.deepEqual(s3.dirtyFields, []);
  assert.equal(s3.inFlight, null);
  assert.equal(s3.inFlightRevision, null);
  assert.equal(s3.lastSavedAt, T3);
  assert.equal(s3.lastError, null);
  assert.equal(s3.retry.retryCount, 0);
});

test("editing while save is in flight stays in saving status", () => {
  const s1 = markDraftSaveStarted(
    editDraftField(baseState(), {
      type: "edit_field",
      field: "title",
      value: "V1",
      editedAt: T1,
    }),
    T2,
  );
  const s2 = editDraftField(s1, {
    type: "edit_field",
    field: "title",
    value: "V2",
    editedAt: T3,
  });
  assert.equal(s2.status, "saving");
  assert.equal(s2.inFlight.title, "V1");
  assert.equal(s2.local.title, "V2");
});

test("markDraftSaveSucceeded keeps dirty status if user edited during save", () => {
  const s1 = markDraftSaveStarted(
    editDraftField(baseState(), {
      type: "edit_field",
      field: "title",
      value: "V1",
      editedAt: T1,
    }),
    T2,
  );
  const s2 = editDraftField(s1, {
    type: "edit_field",
    field: "title",
    value: "V2",
    editedAt: T3,
  });
  const s3 = markDraftSaveSucceeded(s2, 4, T4);
  assert.equal(s3.status, "dirty");
  assert.equal(s3.revision, 4);
  assert.equal(s3.baseline.title, "V1");
  assert.equal(s3.local.title, "V2");
  assert.equal(s3.hasUnsavedChanges, true);
  assert.deepEqual(s3.dirtyFields, ["title"]);
  assert.equal(s3.inFlight, null);
  assert.equal(s3.lastSavedAt, T4);
});

test("markDraftSaveSucceeded adopts canonical serverFields when provided", () => {
  const s1 = markDraftSaveStarted(
    editDraftField(baseState(), {
      type: "edit_field",
      field: "title",
      value: "  Trimmed  ",
      editedAt: T1,
    }),
    T2,
  );
  const serverFields = {
    title: "Trimmed",
    url: s1.local.url,
    description: s1.local.description,
    tags: s1.local.tags,
    slotId: s1.local.slotId,
  };
  const s2 = markDraftSaveSucceeded(s1, 4, T3, serverFields);
  assert.equal(s2.status, "saved");
  assert.equal(s2.baseline.title, "Trimmed");
  assert.equal(s2.local.title, "Trimmed");
});

test("markDraftSaveSucceeded never regresses revision number", () => {
  const s1 = markDraftSaveStarted(baseState({ revision: 10 }), T1);
  const s2 = markDraftSaveSucceeded(s1, 7, T2);
  assert.equal(s2.revision, 10);
});

// 36-42: conflict & resolution
test("markDraftSaveConflict stores server snapshot and disables retry", () => {
  const s1 = markDraftSaveStarted(
    editDraftField(baseState(), {
      type: "edit_field",
      field: "title",
      value: "Local Edit",
      editedAt: T1,
    }),
    T2,
  );
  const serverSnapshot = {
    revision: 5,
    fields: {
      title: "Server Edit",
      url: "https://example.com/server",
      description: "Server desc",
      tags: ["srv"],
      slotId: "slot-s",
    },
    updatedAt: T3,
  };
  const s2 = markDraftSaveConflict(s1, serverSnapshot, T3);
  assert.equal(s2.status, "conflict");
  assert.equal(s2.local.title, "Local Edit");
  assert.deepEqual(s2.serverSnapshot, serverSnapshot);
  assert.equal(s2.inFlight, null);
  assert.equal(s2.retry.canRetry, false);
  assert.equal(s2.retry.nextRetryDelayMs, null);
  assert.equal(Object.isFrozen(s2.serverSnapshot), true);
});

test("editing while in conflict preserves conflict status", () => {
  const sConflict = markDraftSaveConflict(
    editDraftField(baseState(), {
      type: "edit_field",
      field: "title",
      value: "Local 1",
      editedAt: T1,
    }),
    {
      revision: 5,
      fields: {
        title: "Server 1",
        url: "https://example.com/video/1",
        description: "Initial description",
        tags: ["news", "music"],
        slotId: "slot-a",
      },
      updatedAt: T2,
    },
    T2,
  );
  const sEdited = editDraftField(sConflict, {
    type: "edit_field",
    field: "title",
    value: "Local 2",
    editedAt: T3,
  });
  assert.equal(sEdited.status, "conflict");
  assert.equal(sEdited.local.title, "Local 2");
  assert.equal(sEdited.serverSnapshot.revision, 5);
});

test("resolveDraftConflict accept_server adopts server revision and fields", () => {
  const sConflict = markDraftSaveConflict(
    editDraftField(baseState(), {
      type: "edit_field",
      field: "title",
      value: "Local Edit",
      editedAt: T1,
    }),
    {
      revision: 5,
      fields: {
        title: "Server Edit",
        url: "https://example.com/server",
        description: "Server desc",
        tags: ["srv"],
        slotId: "slot-s",
      },
      updatedAt: T2,
    },
    T2,
  );
  const sResolved = resolveDraftConflict(sConflict, "accept_server", T3);
  assert.equal(sResolved.status, "saved");
  assert.equal(sResolved.revision, 5);
  assert.equal(sResolved.baseline.title, "Server Edit");
  assert.equal(sResolved.local.title, "Server Edit");
  assert.equal(sResolved.serverSnapshot, null);
  assert.equal(sResolved.hasUnsavedChanges, false);
  assert.deepEqual(sResolved.dirtyFields, []);
  assert.equal(sResolved.lastSavedAt, T3);
  assert.equal(sResolved.retry.canRetry, true);
  assert.equal(sResolved.retry.retryCount, 0);
});

test("resolveDraftConflict keep_local rebases onto server revision and stays dirty", () => {
  const sConflict = markDraftSaveConflict(
    editDraftField(baseState(), {
      type: "edit_field",
      field: "title",
      value: "Local Edit",
      editedAt: T1,
    }),
    {
      revision: 5,
      fields: {
        title: "Server Edit",
        url: "https://example.com/video/1",
        description: "Initial description",
        tags: ["news", "music"],
        slotId: "slot-a",
      },
      updatedAt: T2,
    },
    T2,
  );
  const sResolved = resolveDraftConflict(sConflict, "keep_local", T3);
  assert.equal(sResolved.status, "dirty");
  assert.equal(sResolved.revision, 5);
  assert.equal(sResolved.baseline.title, "Server Edit");
  assert.equal(sResolved.local.title, "Local Edit");
  assert.equal(sResolved.serverSnapshot, null);
  assert.equal(sResolved.hasUnsavedChanges, true);
  assert.deepEqual(sResolved.dirtyFields, ["title"]);
  assert.equal(sResolved.retry.canRetry, true);
  assert.equal(sResolved.retry.retryCount, 0);
});

test("resolveDraftConflict keep_local transitions to saved when local equals server", () => {
  const sameFields = {
    title: "Same",
    url: "https://example.com/video/1",
    description: "Initial description",
    tags: ["news", "music"],
    slotId: "slot-a",
  };
  const sConflict = markDraftSaveConflict(
    patchDraftFields(baseState(), sameFields, T1),
    { revision: 6, fields: sameFields, updatedAt: T2 },
    T2,
  );
  const sResolved = resolveDraftConflict(sConflict, "keep_local", T3);
  assert.equal(sResolved.status, "saved");
  assert.equal(sResolved.hasUnsavedChanges, false);
  assert.equal(sResolved.lastSavedAt, T3);
});

test("resolveDraftConflict is a no-op outside conflict status", () => {
  const s0 = baseState();
  const s1 = resolveDraftConflict(s0, "accept_server", T1);
  assert.equal(s1.status, "idle");
  assert.equal(s1.revision, 3);
});

test("save conflict followed by keep_local then save_succeeded clears conflict and dirty", () => {
  const s1 = editDraftField(baseState(), {
    type: "edit_field",
    field: "title",
    value: "Merged Local",
    editedAt: T1,
  });
  const s2 = markDraftSaveConflict(
    s1,
    { revision: 4, fields: { ...s1.baseline, title: "Server" }, updatedAt: T2 },
    T2,
  );
  const s3 = resolveDraftConflict(s2, "keep_local", T3);
  const s4 = markDraftSaveStarted(s3, T3);
  const s5 = markDraftSaveSucceeded(s4, 5, T4);
  assert.equal(s5.status, "saved");
  assert.equal(s5.revision, 5);
  assert.equal(s5.local.title, "Merged Local");
  assert.equal(s5.hasUnsavedChanges, false);
});

// 43-50: retry backoff & save_error
test("computeRetryBackoffDelayMs computes bounded exponential backoff", () => {
  assert.equal(computeRetryBackoffDelayMs(0, 1000, 60000), 0);
  assert.equal(computeRetryBackoffDelayMs(1, 1000, 60000), 1000);
  assert.equal(computeRetryBackoffDelayMs(2, 1000, 60000), 2000);
  assert.equal(computeRetryBackoffDelayMs(3, 1000, 60000), 4000);
  assert.equal(computeRetryBackoffDelayMs(4, 1000, 60000), 8000);
  assert.equal(computeRetryBackoffDelayMs(5, 1000, 60000), 16000);
  assert.equal(computeRetryBackoffDelayMs(6, 1000, 60000), 32000);
  assert.equal(computeRetryBackoffDelayMs(7, 1000, 60000), 60000);
  assert.equal(computeRetryBackoffDelayMs(100, 1000, 60000), 60000);
});

test("computeRetryBackoffDelayMs returns 0 when baseDelayMs is 0", () => {
  assert.equal(computeRetryBackoffDelayMs(3, 0, 5000), 0);
});

test("computeRetryBackoffDelayMs handles negative retry count safely", () => {
  assert.equal(computeRetryBackoffDelayMs(-3, 1000, 60000), 0);
});

test("markDraftSaveError increments retryCount and sets exponential delay", () => {
  let s = baseState({ maxRetries: 3, baseDelayMs: 500, maxDelayMs: 1500 });
  s = markDraftSaveError(s, {
    code: "TIMEOUT",
    message: "request timed out",
    retryable: true,
    occurredAt: T1,
  });
  assert.equal(s.status, "error");
  assert.equal(s.retry.retryCount, 1);
  assert.equal(s.retry.canRetry, true);
  assert.equal(s.retry.nextRetryDelayMs, 500);
  assert.equal(s.lastError.code, "TIMEOUT");

  s = markDraftSaveError(s, {
    code: "TIMEOUT",
    message: "again",
    retryable: true,
    occurredAt: T2,
  });
  assert.equal(s.retry.retryCount, 2);
  assert.equal(s.retry.canRetry, true);
  assert.equal(s.retry.nextRetryDelayMs, 1000);

  s = markDraftSaveError(s, {
    code: "TIMEOUT",
    message: "third",
    retryable: true,
    occurredAt: T3,
  });
  assert.equal(s.retry.retryCount, 3);
  assert.equal(s.retry.canRetry, true);
  assert.equal(s.retry.nextRetryDelayMs, 1500);
});

test("markDraftSaveError disables retry once maxRetries is exceeded", () => {
  let s = baseState({ maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 10000 });
  for (let i = 0; i < 3; i += 1) {
    s = markDraftSaveError(s, {
      code: "503",
      message: "unavailable",
      retryable: true,
      occurredAt: T1,
    });
  }
  assert.equal(s.retry.retryCount, 3);
  assert.equal(s.retry.canRetry, false);
  assert.equal(s.retry.nextRetryDelayMs, null);
});

test("markDraftSaveError disables retry immediately for non-retryable error", () => {
  const s = markDraftSaveError(baseState(), {
    code: "VALIDATION",
    message: "invalid url",
    retryable: false,
    occurredAt: T1,
  });
  assert.equal(s.status, "error");
  assert.equal(s.retry.retryCount, 1);
  assert.equal(s.retry.canRetry, false);
  assert.equal(s.retry.nextRetryDelayMs, null);
});

test("markDraftSaveError clears inFlight snapshot", () => {
  const s1 = markDraftSaveStarted(baseState(), T1);
  const s2 = markDraftSaveError(s1, {
    code: "NET",
    message: "drop",
    retryable: true,
    occurredAt: T2,
  });
  assert.equal(s2.inFlight, null);
  assert.equal(s2.inFlightRevision, null);
});

test("save_succeeded after errors resets retryCount and clears lastError", () => {
  let s = markDraftSaveError(baseState(), {
    code: "503",
    message: "temp",
    retryable: true,
    occurredAt: T1,
  });
  s = markDraftSaveStarted(s, T2);
  s = markDraftSaveSucceeded(s, 4, T3);
  assert.equal(s.status, "saved");
  assert.equal(s.retry.retryCount, 0);
  assert.equal(s.retry.canRetry, true);
  assert.equal(s.retry.nextRetryDelayMs, null);
  assert.equal(s.lastError, null);
});

// 51-53: discard_local & reset_baseline
test("discardLocalDraftChanges restores baseline and resets conflict/error/retry", () => {
  let s = editDraftField(baseState(), {
    type: "edit_field",
    field: "title",
    value: "Dirty",
    editedAt: T1,
  });
  s = markDraftSaveError(s, {
    code: "ERR",
    message: "fail",
    retryable: true,
    occurredAt: T2,
  });
  const d = discardLocalDraftChanges(s, T3);
  assert.equal(d.status, "idle");
  assert.deepEqual(d.local, d.baseline);
  assert.equal(d.hasUnsavedChanges, false);
  assert.deepEqual(d.dirtyFields, []);
  assert.equal(d.lastError, null);
  assert.equal(d.serverSnapshot, null);
  assert.equal(d.retry.retryCount, 0);
  assert.equal(d.retry.canRetry, true);
  assert.equal(d.lastEditedAt, T3);
});

test("discardLocalDraftChanges preserves previous lastEditedAt when omitted", () => {
  const s = editDraftField(baseState(), {
    type: "edit_field",
    field: "title",
    value: "Dirty",
    editedAt: T1,
  });
  const d = discardLocalDraftChanges(s);
  assert.equal(d.lastEditedAt, T1);
});

test("resetDraftBaseline replaces revision, baseline, and local cleanly", () => {
  const s = editDraftField(baseState(), {
    type: "edit_field",
    field: "title",
    value: "Dirty",
    editedAt: T1,
  });
  const r = resetDraftBaseline(
    s,
    {
      revision: 9,
      fields: {
        title: "Fresh",
        url: "https://example.com/fresh",
        description: "",
        tags: ["fresh"],
        slotId: null,
      },
      updatedAt: T4,
    },
    T4,
  );
  assert.equal(r.status, "idle");
  assert.equal(r.revision, 9);
  assert.equal(r.baseline.title, "Fresh");
  assert.equal(r.local.title, "Fresh");
  assert.equal(r.lastSavedAt, T4);
  assert.equal(r.hasUnsavedChanges, false);
});

// 54-58: reduceEntryDraftAutosaveState
test("reduceEntryDraftAutosaveState dispatches full happy-path lifecycle", () => {
  let s = baseState();
  s = reduceEntryDraftAutosaveState(s, {
    type: "edit_field",
    field: "title",
    value: "Step 1",
    editedAt: T1,
  });
  assert.equal(s.status, "dirty");
  s = reduceEntryDraftAutosaveState(s, {
    type: "patch_fields",
    patch: { description: "Step 2" },
    editedAt: T1,
  });
  s = reduceEntryDraftAutosaveState(s, { type: "save_started", startedAt: T2 });
  assert.equal(s.status, "saving");
  s = reduceEntryDraftAutosaveState(s, {
    type: "save_succeeded",
    revision: 4,
    savedAt: T3,
  });
  assert.equal(s.status, "saved");
  assert.equal(s.revision, 4);
});

test("reduceEntryDraftAutosaveState dispatches conflict and accept_server", () => {
  let s = baseState();
  s = reduceEntryDraftAutosaveState(s, {
    type: "save_conflict",
    serverSnapshot: {
      revision: 8,
      fields: { ...s.baseline, title: "Remote" },
      updatedAt: T2,
    },
    detectedAt: T2,
  });
  assert.equal(s.status, "conflict");
  s = reduceEntryDraftAutosaveState(s, {
    type: "resolve_conflict",
    strategy: "accept_server",
    resolvedAt: T3,
  });
  assert.equal(s.status, "saved");
  assert.equal(s.local.title, "Remote");
});

test("reduceEntryDraftAutosaveState dispatches save_error", () => {
  const s = reduceEntryDraftAutosaveState(baseState(), {
    type: "save_error",
    code: "HTTP_500",
    message: "boom",
    retryable: true,
    occurredAt: T1,
  });
  assert.equal(s.status, "error");
  assert.equal(s.lastError.code, "HTTP_500");
});

test("reduceEntryDraftAutosaveState dispatches discard_local", () => {
  let s = reduceEntryDraftAutosaveState(baseState(), {
    type: "edit_field",
    field: "url",
    value: "https://changed.example",
    editedAt: T1,
  });
  s = reduceEntryDraftAutosaveState(s, {
    type: "discard_local",
    discardedAt: T2,
  });
  assert.equal(s.status, "idle");
  assert.equal(s.local.url, "https://example.com/video/1");
});

test("reduceEntryDraftAutosaveState dispatches reset_baseline", () => {
  const s = reduceEntryDraftAutosaveState(baseState(), {
    type: "reset_baseline",
    snapshot: {
      revision: 12,
      fields: { title: "R", url: "", description: "", tags: [], slotId: null },
      updatedAt: T3,
    },
    resetAt: T3,
  });
  assert.equal(s.revision, 12);
  assert.equal(s.local.title, "R");
});

// 59-67: validateEntryDraftForAutosave
test("validateEntryDraftForAutosave accepts valid draft and freezes result", () => {
  const res = validateEntryDraftForAutosave(baseState().local);
  assert.equal(res.valid, true);
  assert.deepEqual(res.issues, []);
  assert.equal(res.maxBytes, MAX_DRAFT_BYTES);
  assert.ok(res.byteLength > 0);
  assert.equal(Object.isFrozen(res), true);
  assert.equal(Object.isFrozen(res.issues), true);
});

test("validateEntryDraftForAutosave rejects title exceeding max length", () => {
  const res = validateEntryDraftForAutosave(
    normalizeEntryDraftFields({ title: "x".repeat(MAX_TITLE_LENGTH + 1) }),
  );
  assert.equal(res.valid, false);
  assert.equal(res.issues[0].field, "title");
  assert.equal(res.issues[0].code, "MAX_LENGTH_EXCEEDED");
});

test("validateEntryDraftForAutosave rejects url exceeding max length", () => {
  const res = validateEntryDraftForAutosave(
    normalizeEntryDraftFields({ url: "u".repeat(MAX_URL_LENGTH + 1) }),
  );
  assert.equal(res.valid, false);
  assert.equal(res.issues[0].field, "url");
  assert.equal(res.issues[0].code, "MAX_LENGTH_EXCEEDED");
});

test("validateEntryDraftForAutosave rejects description exceeding max length", () => {
  const res = validateEntryDraftForAutosave(
    normalizeEntryDraftFields({
      description: "d".repeat(MAX_DESCRIPTION_LENGTH + 1),
    }),
  );
  assert.equal(res.valid, false);
  assert.equal(res.issues[0].field, "description");
  assert.equal(res.issues[0].code, "MAX_LENGTH_EXCEEDED");
});

test("validateEntryDraftForAutosave rejects tag count exceeding MAX_TAGS", () => {
  const tags = Array.from({ length: MAX_TAGS + 1 }, (_, i) => `t${i}`);
  const res = validateEntryDraftForAutosave(normalizeEntryDraftFields({ tags }));
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "MAX_TAGS_EXCEEDED"));
});

test("validateEntryDraftForAutosave rejects empty or whitespace-only tag", () => {
  const res = validateEntryDraftForAutosave(
    normalizeEntryDraftFields({ tags: ["ok", "   "] }),
  );
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "EMPTY_TAG"));
});

test("validateEntryDraftForAutosave rejects tag exceeding MAX_TAG_LENGTH", () => {
  const res = validateEntryDraftForAutosave(
    normalizeEntryDraftFields({ tags: ["z".repeat(MAX_TAG_LENGTH + 1)] }),
  );
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.code === "MAX_TAG_LENGTH_EXCEEDED"));
});

test("validateEntryDraftForAutosave rejects slotId exceeding MAX_SLOT_ID_LENGTH", () => {
  const res = validateEntryDraftForAutosave(
    normalizeEntryDraftFields({ slotId: "s".repeat(MAX_SLOT_ID_LENGTH + 1) }),
  );
  assert.equal(res.valid, false);
  assert.ok(
    res.issues.some(
      (i) => i.field === "slotId" && i.code === "MAX_LENGTH_EXCEEDED",
    ),
  );
});

test("validateEntryDraftForAutosave enforces total UTF-8 byte cap with multibyte text", () => {
  const fields = normalizeEntryDraftFields({
    description: "あ".repeat(100), // 300 UTF-8 bytes, only 100 UTF-16 chars
  });
  const res = validateEntryDraftForAutosave(fields, { maxBytes: 250 });
  assert.equal(res.valid, false);
  assert.ok(
    res.issues.some(
      (i) => i.field === "draft" && i.code === "MAX_BYTES_EXCEEDED",
    ),
  );
  assert.ok(res.byteLength > 250);
});

// 68-71: buildAutosavePayload, serializeAutosavePayload, selectEntryDraftAutosaveSummary
test("buildAutosavePayload produces frozen deterministic payload", () => {
  const s = baseState();
  const payload = buildAutosavePayload(s);
  assert.deepEqual(payload, {
    draftId: "draft-1",
    mode: "slotted",
    baseRevision: 3,
    fields: s.local,
  });
  assert.equal(Object.isFrozen(payload), true);
  assert.equal(Object.isFrozen(payload.fields), true);
});

test("serializeAutosavePayload produces identical canonical JSON regardless of object key order", () => {
  const p1 = {
    mode: "slotted",
    draftId: "draft-1",
    baseRevision: 3,
    fields: {
      slotId: "slot-a",
      tags: ["x"],
      description: "d",
      url: "https://e.example",
      title: "t",
    },
  };
  const p2 = {
    draftId: "draft-1",
    baseRevision: 3,
    mode: "slotted",
    fields: {
      title: "t",
      url: "https://e.example",
      description: "d",
      tags: ["x"],
      slotId: "slot-a",
    },
  };
  const s1 = serializeAutosavePayload(p1);
  const s2 = serializeAutosavePayload(p2);
  assert.equal(s1, s2);
  assert.equal(
    s1,
    '{"draftId":"draft-1","mode":"slotted","baseRevision":3,"fields":{"title":"t","url":"https://e.example","description":"d","tags":["x"],"slotId":"slot-a"}}',
  );
});

test("selectEntryDraftAutosaveSummary reflects idle valid state accurately", () => {
  const summary = selectEntryDraftAutosaveSummary(baseState());
  assert.equal(summary.status, "idle");
  assert.equal(summary.mode, "slotted");
  assert.equal(summary.draftId, "draft-1");
  assert.equal(summary.revision, 3);
  assert.equal(summary.hasUnsavedChanges, false);
  assert.equal(summary.dirtyFieldCount, 0);
  assert.equal(summary.isSaving, false);
  assert.equal(summary.hasConflict, false);
  assert.equal(summary.serverRevision, null);
  assert.equal(summary.hasError, false);
  assert.equal(summary.retryCount, 0);
  assert.equal(summary.canRetry, true);
  assert.equal(summary.nextRetryDelayMs, null);
  assert.equal(summary.canDiscard, false);
  assert.equal(summary.isValid, true);
  assert.equal(summary.validationIssueCount, 0);
  assert.equal(Object.isFrozen(summary), true);
});

test("selectEntryDraftAutosaveSummary reflects conflict and invalid draft flags", () => {
  let s = editDraftField(baseState(), {
    type: "edit_field",
    field: "title",
    value: "x".repeat(MAX_TITLE_LENGTH + 5),
    editedAt: T1,
  });
  s = markDraftSaveConflict(
    s,
    { revision: 9, fields: baseState().baseline, updatedAt: T2 },
    T2,
  );
  const summary = selectEntryDraftAutosaveSummary(s);
  assert.equal(summary.hasConflict, true);
  assert.equal(summary.serverRevision, 9);
  assert.equal(summary.canRetry, false);
  assert.equal(summary.canDiscard, true);
  assert.equal(summary.isValid, false);
  assert.equal(summary.validationIssueCount, 1);
});
