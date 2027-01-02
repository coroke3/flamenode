/**
 * Pure zero-dependency autosave draft & dirty-field state coordinator for
 * Ops `EventForm` (`/manage/events/:id/edit` and `/admin/events/new`).
 *
 * Browser/SPA safe (ES2022, NodeNext, no `node:*` imports).
 */

export type EventVisibility = 'public' | 'unlisted' | 'private';

export const EVENT_FORM_VISIBILITIES: readonly EventVisibility[] = [
  'public',
  'unlisted',
  'private',
] as const;

export interface EventFormValues {
  title: string;
  slug: string;
  description: string;
  startsAt: string;
  endsAt: string;
  timezone: string;
  visibility: EventVisibility;
  allowUnslotted: boolean;
  maxSlotsPerUser: number | null;
}

export type EventFormField = keyof EventFormValues;

export const EVENT_FORM_FIELDS: readonly EventFormField[] = [
  'title',
  'slug',
  'description',
  'startsAt',
  'endsAt',
  'timezone',
  'visibility',
  'allowUnslotted',
  'maxSlotsPerUser',
] as const;

export type EventFormMode = 'create' | 'edit';

export type AutosaveStatus = 'idle' | 'scheduled' | 'saving' | 'saved' | 'error';

export type SyncConflictStatus = 'clean' | 'dirty' | 'stale-draft' | 'server-ahead';

export const DRAFT_SCHEMA_VERSION = 1;
export const DEFAULT_DEBOUNCE_MS = 1200;
export const DEFAULT_MAX_WAIT_MS = 5000;
export const DEFAULT_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DRAFT_KEY_PREFIX = 'ops:event-form-draft:v1:';

export interface AutosaveConfig {
  debounceMs: number;
  maxWaitMs: number;
  draftTtlMs: number;
}

export const DEFAULT_AUTOSAVE_CONFIG: Readonly<AutosaveConfig> = {
  debounceMs: DEFAULT_DEBOUNCE_MS,
  maxWaitMs: DEFAULT_MAX_WAIT_MS,
  draftTtlMs: DEFAULT_DRAFT_TTL_MS,
};

export interface EventFormState {
  mode: EventFormMode;
  eventId: string | null;
  baseline: EventFormValues;
  working: EventFormValues;
  dirtyFields: readonly EventFormField[];
  isDirty: boolean;
  baselineRevision: number;
  serverRevision: number;
  version: number;
  autosaveStatus: AutosaveStatus;
  firstDirtyAt: number | null;
  lastEditedAt: number | null;
  nextAutosaveAt: number | null;
  inFlightVersion: number | null;
  inFlightValues: EventFormValues | null;
  inFlightStartedAt: number | null;
  lastSavedAt: number | null;
  lastError: string | null;
  pendingFollowUpSave: boolean;
  restoredFromDraft: boolean;
  draftSavedAt: number | null;
  draftBaseRevision: number | null;
  conflictStatus: SyncConflictStatus;
}

export interface CreateEventFormStateInput {
  mode: EventFormMode;
  eventId?: string | null;
  baseline: EventFormValues;
  baselineRevision?: number;
  serverRevision?: number;
}

export interface MarkSaveSucceededInput {
  savedRevision: number;
  now: number;
  savedValues?: EventFormValues;
}

export interface MarkSaveFailedInput {
  error: string;
  now: number;
  retryAt?: number | null;
}

export interface EventFormDraftPayload {
  schemaVersion: number;
  mode: EventFormMode;
  eventId: string | null;
  baseRevision: number;
  savedAt: number;
  expiresAt: number;
  values: EventFormValues;
}

export type DeserializeDraftFailureReason =
  | 'empty'
  | 'invalid-json'
  | 'invalid-shape'
  | 'schema-mismatch'
  | 'expired'
  | 'invalid-values';

export type DeserializeDraftResult =
  | { ok: true; draft: EventFormDraftPayload }
  | { ok: false; reason: DeserializeDraftFailureReason };

export function createDefaultEventFormValues(
  overrides?: Partial<EventFormValues>,
): EventFormValues {
  return {
    title: '',
    slug: '',
    description: '',
    startsAt: '',
    endsAt: '',
    timezone: 'UTC',
    visibility: 'private',
    allowUnslotted: false,
    maxSlotsPerUser: null,
    ...overrides,
  };
}

export function cloneEventFormValues(values: EventFormValues): EventFormValues {
  return {
    title: values.title,
    slug: values.slug,
    description: values.description,
    startsAt: values.startsAt,
    endsAt: values.endsAt,
    timezone: values.timezone,
    visibility: values.visibility,
    allowUnslotted: values.allowUnslotted,
    maxSlotsPerUser: values.maxSlotsPerUser,
  };
}

export function areFieldValuesEqual<K extends EventFormField>(
  _field: K,
  a: EventFormValues[K],
  b: EventFormValues[K],
): boolean {
  if (a === b) {
    return true;
  }
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isNaN(a) && Number.isNaN(b);
  }
  return false;
}

export function isFieldDirty(
  baseline: EventFormValues,
  working: EventFormValues,
  field: EventFormField,
): boolean {
  return !areFieldValuesEqual(field, baseline[field], working[field]);
}

export function getDirtyFields(
  baseline: EventFormValues,
  working: EventFormValues,
): EventFormField[] {
  const dirty: EventFormField[] = [];
  for (const field of EVENT_FORM_FIELDS) {
    if (isFieldDirty(baseline, working, field)) {
      dirty.push(field);
    }
  }
  return dirty;
}

export function hasDirtyFields(
  baseline: EventFormValues,
  working: EventFormValues,
): boolean {
  for (const field of EVENT_FORM_FIELDS) {
    if (isFieldDirty(baseline, working, field)) {
      return true;
    }
  }
  return false;
}

function resolveAutosaveConfig(config?: Partial<AutosaveConfig>): AutosaveConfig {
  const debounceMs = Math.max(0, config?.debounceMs ?? DEFAULT_AUTOSAVE_CONFIG.debounceMs);
  const maxWaitMs = Math.max(debounceMs, config?.maxWaitMs ?? DEFAULT_AUTOSAVE_CONFIG.maxWaitMs);
  const draftTtlMs = Math.max(0, config?.draftTtlMs ?? DEFAULT_AUTOSAVE_CONFIG.draftTtlMs);
  return { debounceMs, maxWaitMs, draftTtlMs };
}

export function computeNextAutosaveDeadline(
  firstDirtyAt: number | null,
  lastEditedAt: number | null,
  config?: Partial<AutosaveConfig>,
): number | null {
  if (firstDirtyAt === null || lastEditedAt === null) {
    return null;
  }
  const resolved = resolveAutosaveConfig(config);
  const trailingDeadline = lastEditedAt + resolved.debounceMs;
  const maxWaitDeadline = firstDirtyAt + resolved.maxWaitMs;
  return Math.min(trailingDeadline, maxWaitDeadline);
}

export function shouldTriggerAutosave(state: EventFormState, now: number): boolean {
  return (
    state.isDirty &&
    state.autosaveStatus === 'scheduled' &&
    state.inFlightVersion === null &&
    state.nextAutosaveAt !== null &&
    now >= state.nextAutosaveAt
  );
}

export function classifySyncState(input: {
  isDirty: boolean;
  baselineRevision: number;
  serverRevision: number;
  restoredFromDraft: boolean;
  draftBaseRevision?: number | null;
}): SyncConflictStatus {
  const draftBehindServer =
    input.restoredFromDraft &&
    input.draftBaseRevision !== undefined &&
    input.draftBaseRevision !== null &&
    input.draftBaseRevision < input.serverRevision;

  if (draftBehindServer) {
    return 'stale-draft';
  }

  if (input.serverRevision > input.baselineRevision) {
    return input.restoredFromDraft ? 'stale-draft' : 'server-ahead';
  }

  if (input.isDirty) {
    return 'dirty';
  }

  return 'clean';
}

export function createEventFormState(input: CreateEventFormStateInput): EventFormState {
  const baseline = cloneEventFormValues(input.baseline);
  const working = cloneEventFormValues(input.baseline);
  const baselineRevision = input.baselineRevision ?? 0;
  const serverRevision = input.serverRevision ?? baselineRevision;
  const conflictStatus = classifySyncState({
    isDirty: false,
    baselineRevision,
    serverRevision,
    restoredFromDraft: false,
    draftBaseRevision: null,
  });

  return {
    mode: input.mode,
    eventId: input.mode === 'edit' ? (input.eventId ?? null) : null,
    baseline,
    working,
    dirtyFields: [],
    isDirty: false,
    baselineRevision,
    serverRevision,
    version: 0,
    autosaveStatus: 'idle',
    firstDirtyAt: null,
    lastEditedAt: null,
    nextAutosaveAt: null,
    inFlightVersion: null,
    inFlightValues: null,
    inFlightStartedAt: null,
    lastSavedAt: null,
    lastError: null,
    pendingFollowUpSave: false,
    restoredFromDraft: false,
    draftSavedAt: null,
    draftBaseRevision: null,
    conflictStatus,
  };
}

export function buildDraftStorageKey(mode: EventFormMode, eventId: string | null): string {
  if (mode === 'create') {
    return `${DRAFT_KEY_PREFIX}new`;
  }
  const normalizedId = eventId && eventId.trim().length > 0 ? eventId.trim() : 'unknown';
  return `${DRAFT_KEY_PREFIX}event:${encodeURIComponent(normalizedId)}`;
}

export function isDraftExpired(
  draft: Pick<EventFormDraftPayload, 'expiresAt'>,
  now: number,
): boolean {
  return now >= draft.expiresAt;
}

export function serializeDraft(
  state: EventFormState,
  now: number,
  ttlMs: number = DEFAULT_DRAFT_TTL_MS,
): string {
  const safeTtlMs = Math.max(0, ttlMs);
  const payload: EventFormDraftPayload = {
    schemaVersion: DRAFT_SCHEMA_VERSION,
    mode: state.mode,
    eventId: state.eventId,
    baseRevision: state.baselineRevision,
    savedAt: now,
    expiresAt: now + safeTtlMs,
    values: cloneEventFormValues(state.working),
  };
  return JSON.stringify(payload);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEventVisibility(value: unknown): value is EventVisibility {
  return (
    typeof value === 'string' &&
    (EVENT_FORM_VISIBILITIES as readonly string[]).includes(value)
  );
}

function isValidEventFormValues(value: unknown): value is EventFormValues {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (
    typeof value['title'] !== 'string' ||
    typeof value['slug'] !== 'string' ||
    typeof value['description'] !== 'string' ||
    typeof value['startsAt'] !== 'string' ||
    typeof value['endsAt'] !== 'string' ||
    typeof value['timezone'] !== 'string' ||
    !isEventVisibility(value['visibility']) ||
    typeof value['allowUnslotted'] !== 'boolean'
  ) {
    return false;
  }
  const maxSlots = value['maxSlotsPerUser'];
  if (maxSlots !== null && (typeof maxSlots !== 'number' || !Number.isFinite(maxSlots))) {
    return false;
  }
  return true;
}

export function deserializeDraft(
  raw: string | null | undefined,
  now: number,
): DeserializeDraftResult {
  if (raw === null || raw === undefined || raw.trim().length === 0) {
    return { ok: false, reason: 'empty' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, reason: 'invalid-shape' };
  }

  if (parsed['schemaVersion'] !== DRAFT_SCHEMA_VERSION) {
    return { ok: false, reason: 'schema-mismatch' };
  }

  const mode = parsed['mode'];
  const eventId = parsed['eventId'];
  const baseRevision = parsed['baseRevision'];
  const savedAt = parsed['savedAt'];
  const expiresAt = parsed['expiresAt'];

  if (
    (mode !== 'create' && mode !== 'edit') ||
    (eventId !== null && typeof eventId !== 'string') ||
    typeof baseRevision !== 'number' ||
    !Number.isInteger(baseRevision) ||
    baseRevision < 0 ||
    typeof savedAt !== 'number' ||
    !Number.isFinite(savedAt) ||
    typeof expiresAt !== 'number' ||
    !Number.isFinite(expiresAt)
  ) {
    return { ok: false, reason: 'invalid-shape' };
  }

  if (now >= expiresAt) {
    return { ok: false, reason: 'expired' };
  }

  if (!isValidEventFormValues(parsed['values'])) {
    return { ok: false, reason: 'invalid-values' };
  }

  return {
    ok: true,
    draft: {
      schemaVersion: DRAFT_SCHEMA_VERSION,
      mode,
      eventId,
      baseRevision,
      savedAt,
      expiresAt,
      values: cloneEventFormValues(parsed['values']),
    },
  };
}

export function editField<K extends EventFormField>(
  state: EventFormState,
  field: K,
  value: EventFormValues[K],
  now: number,
  config?: Partial<AutosaveConfig>,
): EventFormState {
  if (areFieldValuesEqual(field, state.working[field], value)) {
    return state;
  }

  const working = cloneEventFormValues(state.working);
  working[field] = value;

  const dirtyFields = getDirtyFields(state.baseline, working);
  const isDirty = dirtyFields.length > 0;
  const version = state.version + 1;
  const isSaving = state.inFlightVersion !== null;

  const firstDirtyAt = isDirty ? (state.firstDirtyAt ?? now) : null;
  const lastEditedAt = isDirty ? now : null;
  const nextAutosaveAt = isDirty
    ? computeNextAutosaveDeadline(firstDirtyAt, lastEditedAt, config)
    : null;

  const autosaveStatus: AutosaveStatus = isSaving
    ? 'saving'
    : isDirty
      ? 'scheduled'
      : 'idle';

  const pendingFollowUpSave = isSaving && isDirty ? true : false;
  const conflictStatus = classifySyncState({
    isDirty,
    baselineRevision: state.baselineRevision,
    serverRevision: state.serverRevision,
    restoredFromDraft: state.restoredFromDraft,
    draftBaseRevision: state.draftBaseRevision,
  });

  return {
    ...state,
    working,
    dirtyFields,
    isDirty,
    version,
    autosaveStatus,
    firstDirtyAt,
    lastEditedAt,
    nextAutosaveAt,
    lastError: isDirty ? state.lastError : null,
    pendingFollowUpSave,
    conflictStatus,
  };
}

export function markSaveStarted(state: EventFormState, now: number): EventFormState {
  if (state.inFlightVersion !== null) {
    return state;
  }

  return {
    ...state,
    autosaveStatus: 'saving',
    inFlightVersion: state.version,
    inFlightValues: cloneEventFormValues(state.working),
    inFlightStartedAt: now,
    nextAutosaveAt: null,
    lastError: null,
    pendingFollowUpSave: false,
  };
}

export function markSaveSucceeded(
  state: EventFormState,
  input: MarkSaveSucceededInput,
  config?: Partial<AutosaveConfig>,
): EventFormState {
  const baseline = input.savedValues
    ? cloneEventFormValues(input.savedValues)
    : state.inFlightValues
      ? cloneEventFormValues(state.inFlightValues)
      : cloneEventFormValues(state.working);

  const baselineRevision = Math.max(state.baselineRevision, input.savedRevision);
  const serverRevision = Math.max(state.serverRevision, input.savedRevision);
  const dirtyFields = getDirtyFields(baseline, state.working);
  const isDirty = dirtyFields.length > 0;

  const hasFollowUp = isDirty;
  const firstDirtyAt = hasFollowUp ? input.now : null;
  const lastEditedAt = hasFollowUp ? (state.lastEditedAt ?? input.now) : null;
  const nextAutosaveAt = hasFollowUp
    ? computeNextAutosaveDeadline(firstDirtyAt, input.now, config)
    : null;
  const autosaveStatus: AutosaveStatus = hasFollowUp ? 'scheduled' : 'saved';

  const restoredFromDraft = hasFollowUp ? state.restoredFromDraft : false;
  const draftSavedAt = hasFollowUp ? state.draftSavedAt : null;
  const draftBaseRevision = hasFollowUp ? state.draftBaseRevision : null;

  const conflictStatus = classifySyncState({
    isDirty,
    baselineRevision,
    serverRevision,
    restoredFromDraft,
    draftBaseRevision,
  });

  return {
    ...state,
    baseline,
    dirtyFields,
    isDirty,
    baselineRevision,
    serverRevision,
    autosaveStatus,
    firstDirtyAt,
    lastEditedAt,
    nextAutosaveAt,
    inFlightVersion: null,
    inFlightValues: null,
    inFlightStartedAt: null,
    lastSavedAt: input.now,
    lastError: null,
    pendingFollowUpSave: false,
    restoredFromDraft,
    draftSavedAt,
    draftBaseRevision,
    conflictStatus,
  };
}

export function markSaveFailed(
  state: EventFormState,
  input: MarkSaveFailedInput,
): EventFormState {
  const conflictStatus = classifySyncState({
    isDirty: state.isDirty,
    baselineRevision: state.baselineRevision,
    serverRevision: state.serverRevision,
    restoredFromDraft: state.restoredFromDraft,
    draftBaseRevision: state.draftBaseRevision,
  });

  return {
    ...state,
    autosaveStatus: 'error',
    inFlightVersion: null,
    inFlightValues: null,
    inFlightStartedAt: null,
    lastError: input.error,
    nextAutosaveAt: input.retryAt !== undefined ? input.retryAt : null,
    pendingFollowUpSave: false,
    conflictStatus,
  };
}

export function markServerRevisionAdvanced(
  state: EventFormState,
  serverRevision: number,
): EventFormState {
  if (serverRevision <= state.serverRevision) {
    return state;
  }

  const conflictStatus = classifySyncState({
    isDirty: state.isDirty,
    baselineRevision: state.baselineRevision,
    serverRevision,
    restoredFromDraft: state.restoredFromDraft,
    draftBaseRevision: state.draftBaseRevision,
  });

  return {
    ...state,
    serverRevision,
    conflictStatus,
  };
}

export function restoreDraft(
  state: EventFormState,
  draft: EventFormDraftPayload,
  now: number,
  config?: Partial<AutosaveConfig>,
): EventFormState {
  const working = cloneEventFormValues(draft.values);
  const dirtyFields = getDirtyFields(state.baseline, working);
  const isDirty = dirtyFields.length > 0;
  const isStale = draft.baseRevision < state.serverRevision;
  const isSaving = state.inFlightVersion !== null;

  const canSchedule = isDirty && !isStale && !isSaving;
  const firstDirtyAt = canSchedule ? now : null;
  const lastEditedAt = canSchedule ? now : null;
  const nextAutosaveAt = canSchedule
    ? computeNextAutosaveDeadline(firstDirtyAt, lastEditedAt, config)
    : null;

  const autosaveStatus: AutosaveStatus = isSaving
    ? 'saving'
    : canSchedule
      ? 'scheduled'
      : 'idle';

  const conflictStatus = classifySyncState({
    isDirty,
    baselineRevision: state.baselineRevision,
    serverRevision: state.serverRevision,
    restoredFromDraft: true,
    draftBaseRevision: draft.baseRevision,
  });

  return {
    ...state,
    working,
    dirtyFields,
    isDirty,
    version: state.version + 1,
    autosaveStatus,
    firstDirtyAt,
    lastEditedAt,
    nextAutosaveAt,
    lastError: null,
    pendingFollowUpSave: false,
    restoredFromDraft: true,
    draftSavedAt: draft.savedAt,
    draftBaseRevision: draft.baseRevision,
    conflictStatus,
  };
}

export function discardChanges(state: EventFormState): EventFormState {
  const working = cloneEventFormValues(state.baseline);
  const isSaving = state.inFlightVersion !== null;
  const conflictStatus = classifySyncState({
    isDirty: false,
    baselineRevision: state.baselineRevision,
    serverRevision: state.serverRevision,
    restoredFromDraft: false,
    draftBaseRevision: null,
  });

  return {
    ...state,
    working,
    dirtyFields: [],
    isDirty: false,
    version: state.version + 1,
    autosaveStatus: isSaving ? 'saving' : 'idle',
    firstDirtyAt: null,
    lastEditedAt: null,
    nextAutosaveAt: null,
    lastError: null,
    pendingFollowUpSave: false,
    restoredFromDraft: false,
    draftSavedAt: null,
    draftBaseRevision: null,
    conflictStatus,
  };
}

export function shouldWarnBeforeUnload(state: EventFormState): boolean {
  return (
    state.isDirty ||
    state.inFlightVersion !== null ||
    state.autosaveStatus === 'saving'
  );
}
