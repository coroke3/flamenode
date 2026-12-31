export const ENTRY_DRAFT_MODES = ["slotted", "unslotted"] as const;

export const ENTRY_DRAFT_AUTOSAVE_STATUSES = [
  "idle",
  "dirty",
  "saving",
  "saved",
  "conflict",
  "error",
] as const;

export const CONFLICT_RESOLUTION_STRATEGIES = [
  "keep_local",
  "accept_server",
] as const;

export const ENTRY_DRAFT_EDITABLE_FIELDS = [
  "title",
  "url",
  "description",
  "tags",
  "slotId",
] as const;

export const MAX_TITLE_LENGTH = 200;
export const MAX_URL_LENGTH = 2048;
export const MAX_DESCRIPTION_LENGTH = 4000;
export const MAX_TAG_LENGTH = 50;
export const MAX_TAGS = 20;
export const MAX_SLOT_ID_LENGTH = 128;
export const MAX_DRAFT_BYTES = 16384;

export const DEFAULT_RETRY_BASE_DELAY_MS = 1000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 60000;
export const DEFAULT_MAX_RETRIES = 5;

export type EntryDraftMode = (typeof ENTRY_DRAFT_MODES)[number];
export type EntryDraftAutosaveStatus =
  (typeof ENTRY_DRAFT_AUTOSAVE_STATUSES)[number];
export type ConflictResolutionStrategy =
  (typeof CONFLICT_RESOLUTION_STRATEGIES)[number];
export type EntryDraftEditableField =
  (typeof ENTRY_DRAFT_EDITABLE_FIELDS)[number];

export interface EntryDraftFields {
  readonly title: string;
  readonly url: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly slotId: string | null;
}

export interface EntryDraftFieldPatch {
  readonly title?: string;
  readonly url?: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly slotId?: string | null;
}

export interface EntryDraftSnapshot {
  readonly revision: number;
  readonly fields: EntryDraftFields;
  readonly updatedAt: string | null;
}

export interface EntryDraftErrorInfo {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly occurredAt: string;
}

export interface EntryDraftRetryMetadata {
  readonly retryCount: number;
  readonly maxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly nextRetryDelayMs: number | null;
  readonly canRetry: boolean;
}

export interface EntryDraftValidationLimits {
  readonly maxTitleLength?: number;
  readonly maxUrlLength?: number;
  readonly maxDescriptionLength?: number;
  readonly maxTags?: number;
  readonly maxTagLength?: number;
  readonly maxSlotIdLength?: number;
  readonly maxBytes?: number;
}

export interface EntryDraftValidationIssue {
  readonly field: EntryDraftEditableField | "draft";
  readonly code:
    | "MAX_LENGTH_EXCEEDED"
    | "MAX_TAGS_EXCEEDED"
    | "MAX_TAG_LENGTH_EXCEEDED"
    | "EMPTY_TAG"
    | "MAX_BYTES_EXCEEDED";
  readonly message: string;
  readonly actual: number;
  readonly limit: number;
}

export interface EntryDraftValidationResult {
  readonly valid: boolean;
  readonly byteLength: number;
  readonly maxBytes: number;
  readonly issues: readonly EntryDraftValidationIssue[];
}

export interface EntryDraftAutosaveState {
  readonly mode: EntryDraftMode;
  readonly draftId: string;
  readonly status: EntryDraftAutosaveStatus;
  readonly revision: number;
  readonly baseline: EntryDraftFields;
  readonly local: EntryDraftFields;
  readonly inFlight: EntryDraftFields | null;
  readonly inFlightRevision: number | null;
  readonly serverSnapshot: EntryDraftSnapshot | null;
  readonly dirtyFields: readonly EntryDraftEditableField[];
  readonly hasUnsavedChanges: boolean;
  readonly lastEditedAt: string | null;
  readonly lastSaveStartedAt: string | null;
  readonly lastSavedAt: string | null;
  readonly lastError: EntryDraftErrorInfo | null;
  readonly retry: EntryDraftRetryMetadata;
}

export interface CreateEntryDraftAutosaveStateInput {
  readonly mode: EntryDraftMode;
  readonly draftId: string;
  readonly revision?: number;
  readonly initialFields?: EntryDraftFieldPatch;
  readonly updatedAt?: string | null;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
}

export type EntryDraftEditFieldAction =
  | {
      readonly type: "edit_field";
      readonly field: "title" | "url" | "description";
      readonly value: string;
      readonly editedAt: string;
    }
  | {
      readonly type: "edit_field";
      readonly field: "tags";
      readonly value: readonly string[];
      readonly editedAt: string;
    }
  | {
      readonly type: "edit_field";
      readonly field: "slotId";
      readonly value: string | null;
      readonly editedAt: string;
    };

export type EntryDraftAutosaveAction =
  | EntryDraftEditFieldAction
  | {
      readonly type: "patch_fields";
      readonly patch: EntryDraftFieldPatch;
      readonly editedAt: string;
    }
  | {
      readonly type: "save_started";
      readonly startedAt: string;
    }
  | {
      readonly type: "save_succeeded";
      readonly revision: number;
      readonly savedAt: string;
      readonly serverFields?: EntryDraftFields;
    }
  | {
      readonly type: "save_conflict";
      readonly serverSnapshot: EntryDraftSnapshot;
      readonly detectedAt: string;
    }
  | {
      readonly type: "resolve_conflict";
      readonly strategy: ConflictResolutionStrategy;
      readonly resolvedAt: string;
    }
  | {
      readonly type: "save_error";
      readonly code: string;
      readonly message: string;
      readonly retryable: boolean;
      readonly occurredAt: string;
    }
  | {
      readonly type: "discard_local";
      readonly discardedAt?: string;
    }
  | {
      readonly type: "reset_baseline";
      readonly snapshot: EntryDraftSnapshot;
      readonly resetAt?: string;
    };

export interface AutosavePayload {
  readonly draftId: string;
  readonly mode: EntryDraftMode;
  readonly baseRevision: number;
  readonly fields: EntryDraftFields;
}

export interface EntryDraftAutosaveSummary {
  readonly status: EntryDraftAutosaveStatus;
  readonly mode: EntryDraftMode;
  readonly draftId: string;
  readonly revision: number;
  readonly hasUnsavedChanges: boolean;
  readonly dirtyFields: readonly EntryDraftEditableField[];
  readonly dirtyFieldCount: number;
  readonly isSaving: boolean;
  readonly hasConflict: boolean;
  readonly serverRevision: number | null;
  readonly hasError: boolean;
  readonly retryCount: number;
  readonly canRetry: boolean;
  readonly nextRetryDelayMs: number | null;
  readonly canDiscard: boolean;
  readonly byteLength: number;
  readonly isValid: boolean;
  readonly validationIssueCount: number;
}

const UTF8_ENCODER = new TextEncoder();

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const prop = obj[key];
    if (prop !== null && typeof prop === "object") {
      deepFreeze(prop);
    }
  }
  return Object.freeze(value);
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

function normalizeSlotId(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  return value.length === 0 ? null : value;
}

export function normalizeEntryDraftFields(
  input?: EntryDraftFieldPatch,
): EntryDraftFields {
  const tagsSource = Array.isArray(input?.tags) ? input.tags : [];
  const tagsCopy: string[] = [];
  for (let i = 0; i < tagsSource.length; i += 1) {
    tagsCopy.push(String(tagsSource[i]));
  }
  return deepFreeze({
    title: typeof input?.title === "string" ? input.title : "",
    url: typeof input?.url === "string" ? input.url : "",
    description: typeof input?.description === "string" ? input.description : "",
    tags: tagsCopy,
    slotId: normalizeSlotId(input?.slotId),
  });
}

function normalizeSnapshot(snapshot: EntryDraftSnapshot): EntryDraftSnapshot {
  return deepFreeze({
    revision: normalizeNonNegativeInt(snapshot.revision, 0),
    fields: normalizeEntryDraftFields(snapshot.fields),
    updatedAt: typeof snapshot.updatedAt === "string" ? snapshot.updatedAt : null,
  });
}

export function getUtf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function areStringArraysEqual(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export function areEntryDraftFieldsEqual(
  a: EntryDraftFields,
  b: EntryDraftFields,
): boolean {
  return (
    a.title === b.title &&
    a.url === b.url &&
    a.description === b.description &&
    a.slotId === b.slotId &&
    areStringArraysEqual(a.tags, b.tags)
  );
}

export function computeDirtyFields(
  baseline: EntryDraftFields,
  local: EntryDraftFields,
): readonly EntryDraftEditableField[] {
  const dirty: EntryDraftEditableField[] = [];
  if (baseline.title !== local.title) {
    dirty.push("title");
  }
  if (baseline.url !== local.url) {
    dirty.push("url");
  }
  if (baseline.description !== local.description) {
    dirty.push("description");
  }
  if (!areStringArraysEqual(baseline.tags, local.tags)) {
    dirty.push("tags");
  }
  if (baseline.slotId !== local.slotId) {
    dirty.push("slotId");
  }
  return deepFreeze(dirty);
}

export function computeRetryBackoffDelayMs(
  retryCount: number,
  baseDelayMs: number = DEFAULT_RETRY_BASE_DELAY_MS,
  maxDelayMs: number = DEFAULT_RETRY_MAX_DELAY_MS,
): number {
  const normalizedBase = normalizeNonNegativeInt(
    baseDelayMs,
    DEFAULT_RETRY_BASE_DELAY_MS,
  );
  const normalizedMax = Math.max(
    normalizedBase,
    normalizeNonNegativeInt(maxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS),
  );
  const count = normalizeNonNegativeInt(retryCount, 0);
  if (count === 0 || normalizedBase === 0) {
    return 0;
  }
  const exponent = Math.min(count - 1, 53);
  const raw = normalizedBase * Math.pow(2, exponent);
  if (!Number.isFinite(raw) || raw >= normalizedMax) {
    return normalizedMax;
  }
  return Math.floor(raw);
}

function createResetRetryMetadata(
  prev: EntryDraftRetryMetadata,
): EntryDraftRetryMetadata {
  return deepFreeze({
    retryCount: 0,
    maxRetries: prev.maxRetries,
    baseDelayMs: prev.baseDelayMs,
    maxDelayMs: prev.maxDelayMs,
    nextRetryDelayMs: null,
    canRetry: true,
  });
}

export function createEntryDraftAutosaveState(
  input: CreateEntryDraftAutosaveStateInput,
): EntryDraftAutosaveState {
  const baseline = normalizeEntryDraftFields(input.initialFields);
  const local = normalizeEntryDraftFields(baseline);
  const baseDelayMs = normalizeNonNegativeInt(
    input.baseDelayMs,
    DEFAULT_RETRY_BASE_DELAY_MS,
  );
  const maxDelayMs = Math.max(
    baseDelayMs,
    normalizeNonNegativeInt(input.maxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS),
  );
  const maxRetries = normalizeNonNegativeInt(
    input.maxRetries,
    DEFAULT_MAX_RETRIES,
  );
  const updatedAt =
    typeof input.updatedAt === "string" ? input.updatedAt : null;

  return deepFreeze({
    mode: input.mode,
    draftId: input.draftId,
    status: "idle" as const,
    revision: normalizeNonNegativeInt(input.revision, 0),
    baseline,
    local,
    inFlight: null,
    inFlightRevision: null,
    serverSnapshot: null,
    dirtyFields: [] as readonly EntryDraftEditableField[],
    hasUnsavedChanges: false,
    lastEditedAt: null,
    lastSaveStartedAt: null,
    lastSavedAt: updatedAt,
    lastError: null,
    retry: {
      retryCount: 0,
      maxRetries,
      baseDelayMs,
      maxDelayMs,
      nextRetryDelayMs: null,
      canRetry: true,
    },
  });
}

export function patchDraftFields(
  state: EntryDraftAutosaveState,
  patch: EntryDraftFieldPatch,
  editedAt: string,
): EntryDraftAutosaveState {
  const nextLocal = normalizeEntryDraftFields({
    title: patch.title !== undefined ? patch.title : state.local.title,
    url: patch.url !== undefined ? patch.url : state.local.url,
    description:
      patch.description !== undefined
        ? patch.description
        : state.local.description,
    tags: patch.tags !== undefined ? patch.tags : state.local.tags,
    slotId: patch.slotId !== undefined ? patch.slotId : state.local.slotId,
  });

  const dirtyFields = computeDirtyFields(state.baseline, nextLocal);
  const hasUnsavedChanges = dirtyFields.length > 0;

  let nextStatus: EntryDraftAutosaveStatus = state.status;
  let nextError: EntryDraftErrorInfo | null = state.lastError;
  if (state.status !== "conflict" && state.status !== "saving") {
    nextStatus = hasUnsavedChanges ? "dirty" : "idle";
    if (!hasUnsavedChanges) {
      nextError = null;
    } else if (state.status === "error") {
      nextError = state.lastError;
    } else {
      nextError = null;
    }
  }

  return deepFreeze({
    ...state,
    status: nextStatus,
    local: nextLocal,
    dirtyFields,
    hasUnsavedChanges,
    lastEditedAt: editedAt,
    lastError: nextError,
  });
}

export function editDraftField(
  state: EntryDraftAutosaveState,
  action: EntryDraftEditFieldAction,
): EntryDraftAutosaveState {
  switch (action.field) {
    case "title":
      return patchDraftFields(state, { title: action.value }, action.editedAt);
    case "url":
      return patchDraftFields(state, { url: action.value }, action.editedAt);
    case "description":
      return patchDraftFields(
        state,
        { description: action.value },
        action.editedAt,
      );
    case "tags":
      return patchDraftFields(state, { tags: action.value }, action.editedAt);
    case "slotId":
      return patchDraftFields(state, { slotId: action.value }, action.editedAt);
  }
}

export function markDraftSaveStarted(
  state: EntryDraftAutosaveState,
  startedAt: string,
): EntryDraftAutosaveState {
  if (state.status === "conflict") {
    return deepFreeze(state);
  }
  return deepFreeze({
    ...state,
    status: "saving" as const,
    inFlight: normalizeEntryDraftFields(state.local),
    inFlightRevision: state.revision,
    lastSaveStartedAt: startedAt,
  });
}

export function markDraftSaveSucceeded(
  state: EntryDraftAutosaveState,
  revision: number,
  savedAt: string,
  serverFields?: EntryDraftFields,
): EntryDraftAutosaveState {
  const nextRevision = Math.max(
    state.revision,
    normalizeNonNegativeInt(revision, state.revision),
  );
  const committedFields = normalizeEntryDraftFields(
    serverFields ?? state.inFlight ?? state.local,
  );
  const changedDuringSave =
    state.inFlight !== null &&
    !areEntryDraftFieldsEqual(state.local, state.inFlight);

  const nextLocal = changedDuringSave
    ? normalizeEntryDraftFields(state.local)
    : committedFields;
  const dirtyFields = computeDirtyFields(committedFields, nextLocal);
  const hasUnsavedChanges = dirtyFields.length > 0;
  const nextStatus: EntryDraftAutosaveStatus = hasUnsavedChanges
    ? "dirty"
    : "saved";

  return deepFreeze({
    ...state,
    status: nextStatus,
    revision: nextRevision,
    baseline: committedFields,
    local: nextLocal,
    inFlight: null,
    inFlightRevision: null,
    serverSnapshot: null,
    dirtyFields,
    hasUnsavedChanges,
    lastSavedAt: savedAt,
    lastError: null,
    retry: createResetRetryMetadata(state.retry),
  });
}

export function markDraftSaveConflict(
  state: EntryDraftAutosaveState,
  serverSnapshot: EntryDraftSnapshot,
  detectedAt: string,
): EntryDraftAutosaveState {
  const normalizedServer = normalizeSnapshot(serverSnapshot);
  const dirtyFields = computeDirtyFields(state.baseline, state.local);

  return deepFreeze({
    ...state,
    status: "conflict" as const,
    inFlight: null,
    inFlightRevision: null,
    serverSnapshot: normalizedServer,
    dirtyFields,
    hasUnsavedChanges: dirtyFields.length > 0,
    lastError: null,
    lastSaveStartedAt: state.lastSaveStartedAt ?? detectedAt,
    retry: {
      retryCount: state.retry.retryCount,
      maxRetries: state.retry.maxRetries,
      baseDelayMs: state.retry.baseDelayMs,
      maxDelayMs: state.retry.maxDelayMs,
      nextRetryDelayMs: null,
      canRetry: false,
    },
  });
}

export function resolveDraftConflict(
  state: EntryDraftAutosaveState,
  strategy: ConflictResolutionStrategy,
  resolvedAt: string,
): EntryDraftAutosaveState {
  if (state.status !== "conflict" || state.serverSnapshot === null) {
    return deepFreeze(state);
  }

  const serverFields = normalizeEntryDraftFields(state.serverSnapshot.fields);
  const serverRevision = Math.max(
    state.revision,
    state.serverSnapshot.revision,
  );

  if (strategy === "accept_server") {
    return deepFreeze({
      ...state,
      status: "saved" as const,
      revision: serverRevision,
      baseline: serverFields,
      local: serverFields,
      inFlight: null,
      inFlightRevision: null,
      serverSnapshot: null,
      dirtyFields: [] as readonly EntryDraftEditableField[],
      hasUnsavedChanges: false,
      lastSavedAt: resolvedAt,
      lastError: null,
      retry: createResetRetryMetadata(state.retry),
    });
  }

  const localFields = normalizeEntryDraftFields(state.local);
  const dirtyFields = computeDirtyFields(serverFields, localFields);
  const hasUnsavedChanges = dirtyFields.length > 0;

  return deepFreeze({
    ...state,
    status: hasUnsavedChanges ? ("dirty" as const) : ("saved" as const),
    revision: serverRevision,
    baseline: serverFields,
    local: localFields,
    inFlight: null,
    inFlightRevision: null,
    serverSnapshot: null,
    dirtyFields,
    hasUnsavedChanges,
    lastEditedAt: resolvedAt,
    lastSavedAt: hasUnsavedChanges ? state.lastSavedAt : resolvedAt,
    lastError: null,
    retry: createResetRetryMetadata(state.retry),
  });
}

export function markDraftSaveError(
  state: EntryDraftAutosaveState,
  error: EntryDraftErrorInfo,
): EntryDraftAutosaveState {
  const nextRetryCount = state.retry.retryCount + 1;
  const canRetry =
    error.retryable && nextRetryCount <= state.retry.maxRetries;
  const nextRetryDelayMs = canRetry
    ? computeRetryBackoffDelayMs(
        nextRetryCount,
        state.retry.baseDelayMs,
        state.retry.maxDelayMs,
      )
    : null;

  return deepFreeze({
    ...state,
    status: "error" as const,
    inFlight: null,
    inFlightRevision: null,
    lastError: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      occurredAt: error.occurredAt,
    },
    retry: {
      retryCount: nextRetryCount,
      maxRetries: state.retry.maxRetries,
      baseDelayMs: state.retry.baseDelayMs,
      maxDelayMs: state.retry.maxDelayMs,
      nextRetryDelayMs,
      canRetry,
    },
  });
}

export function discardLocalDraftChanges(
  state: EntryDraftAutosaveState,
  discardedAt?: string,
): EntryDraftAutosaveState {
  const baseline = normalizeEntryDraftFields(state.baseline);
  return deepFreeze({
    ...state,
    status: "idle" as const,
    local: baseline,
    inFlight: null,
    inFlightRevision: null,
    serverSnapshot: null,
    dirtyFields: [] as readonly EntryDraftEditableField[],
    hasUnsavedChanges: false,
    lastEditedAt:
      typeof discardedAt === "string" ? discardedAt : state.lastEditedAt,
    lastError: null,
    retry: createResetRetryMetadata(state.retry),
  });
}

export function resetDraftBaseline(
  state: EntryDraftAutosaveState,
  snapshot: EntryDraftSnapshot,
  resetAt?: string,
): EntryDraftAutosaveState {
  const normalized = normalizeSnapshot(snapshot);
  return deepFreeze({
    ...state,
    status: "idle" as const,
    revision: normalized.revision,
    baseline: normalized.fields,
    local: normalized.fields,
    inFlight: null,
    inFlightRevision: null,
    serverSnapshot: null,
    dirtyFields: [] as readonly EntryDraftEditableField[],
    hasUnsavedChanges: false,
    lastEditedAt: typeof resetAt === "string" ? resetAt : state.lastEditedAt,
    lastSavedAt: normalized.updatedAt ?? state.lastSavedAt,
    lastError: null,
    retry: createResetRetryMetadata(state.retry),
  });
}

export function reduceEntryDraftAutosaveState(
  state: EntryDraftAutosaveState,
  action: EntryDraftAutosaveAction,
): EntryDraftAutosaveState {
  switch (action.type) {
    case "edit_field":
      return editDraftField(state, action);
    case "patch_fields":
      return patchDraftFields(state, action.patch, action.editedAt);
    case "save_started":
      return markDraftSaveStarted(state, action.startedAt);
    case "save_succeeded":
      return markDraftSaveSucceeded(
        state,
        action.revision,
        action.savedAt,
        action.serverFields,
      );
    case "save_conflict":
      return markDraftSaveConflict(
        state,
        action.serverSnapshot,
        action.detectedAt,
      );
    case "resolve_conflict":
      return resolveDraftConflict(state, action.strategy, action.resolvedAt);
    case "save_error":
      return markDraftSaveError(state, {
        code: action.code,
        message: action.message,
        retryable: action.retryable,
        occurredAt: action.occurredAt,
      });
    case "discard_local":
      return discardLocalDraftChanges(state, action.discardedAt);
    case "reset_baseline":
      return resetDraftBaseline(state, action.snapshot, action.resetAt);
  }
}

function serializeCanonicalDraftFields(fields: EntryDraftFields): string {
  return JSON.stringify({
    title: fields.title,
    url: fields.url,
    description: fields.description,
    tags: fields.tags,
    slotId: fields.slotId,
  });
}

export function validateEntryDraftForAutosave(
  fields: EntryDraftFields,
  limits?: EntryDraftValidationLimits,
): EntryDraftValidationResult {
  const normalized = normalizeEntryDraftFields(fields);
  const maxTitleLength = limits?.maxTitleLength ?? MAX_TITLE_LENGTH;
  const maxUrlLength = limits?.maxUrlLength ?? MAX_URL_LENGTH;
  const maxDescriptionLength =
    limits?.maxDescriptionLength ?? MAX_DESCRIPTION_LENGTH;
  const maxTags = limits?.maxTags ?? MAX_TAGS;
  const maxTagLength = limits?.maxTagLength ?? MAX_TAG_LENGTH;
  const maxSlotIdLength = limits?.maxSlotIdLength ?? MAX_SLOT_ID_LENGTH;
  const maxBytes = limits?.maxBytes ?? MAX_DRAFT_BYTES;

  const issues: EntryDraftValidationIssue[] = [];

  if (normalized.title.length > maxTitleLength) {
    issues.push({
      field: "title",
      code: "MAX_LENGTH_EXCEEDED",
      message: `title exceeds max length ${maxTitleLength}`,
      actual: normalized.title.length,
      limit: maxTitleLength,
    });
  }

  if (normalized.url.length > maxUrlLength) {
    issues.push({
      field: "url",
      code: "MAX_LENGTH_EXCEEDED",
      message: `url exceeds max length ${maxUrlLength}`,
      actual: normalized.url.length,
      limit: maxUrlLength,
    });
  }

  if (normalized.description.length > maxDescriptionLength) {
    issues.push({
      field: "description",
      code: "MAX_LENGTH_EXCEEDED",
      message: `description exceeds max length ${maxDescriptionLength}`,
      actual: normalized.description.length,
      limit: maxDescriptionLength,
    });
  }

  if (normalized.tags.length > maxTags) {
    issues.push({
      field: "tags",
      code: "MAX_TAGS_EXCEEDED",
      message: `tags count exceeds max ${maxTags}`,
      actual: normalized.tags.length,
      limit: maxTags,
    });
  }

  for (let i = 0; i < normalized.tags.length; i += 1) {
    const tag = normalized.tags[i];
    if (tag.trim().length === 0) {
      issues.push({
        field: "tags",
        code: "EMPTY_TAG",
        message: `tag at index ${i} is empty`,
        actual: 0,
        limit: 1,
      });
    } else if (tag.length > maxTagLength) {
      issues.push({
        field: "tags",
        code: "MAX_TAG_LENGTH_EXCEEDED",
        message: `tag at index ${i} exceeds max length ${maxTagLength}`,
        actual: tag.length,
        limit: maxTagLength,
      });
    }
  }

  if (normalized.slotId !== null && normalized.slotId.length > maxSlotIdLength) {
    issues.push({
      field: "slotId",
      code: "MAX_LENGTH_EXCEEDED",
      message: `slotId exceeds max length ${maxSlotIdLength}`,
      actual: normalized.slotId.length,
      limit: maxSlotIdLength,
    });
  }

  const byteLength = getUtf8ByteLength(serializeCanonicalDraftFields(normalized));
  if (byteLength > maxBytes) {
    issues.push({
      field: "draft",
      code: "MAX_BYTES_EXCEEDED",
      message: `serialized draft exceeds max bytes ${maxBytes}`,
      actual: byteLength,
      limit: maxBytes,
    });
  }

  return deepFreeze({
    valid: issues.length === 0,
    byteLength,
    maxBytes,
    issues,
  });
}

export function buildAutosavePayload(
  state: EntryDraftAutosaveState,
): AutosavePayload {
  return deepFreeze({
    draftId: state.draftId,
    mode: state.mode,
    baseRevision: state.revision,
    fields: normalizeEntryDraftFields(state.local),
  });
}

export function serializeAutosavePayload(payload: AutosavePayload): string {
  const normalizedFields = normalizeEntryDraftFields(payload.fields);
  return JSON.stringify({
    draftId: payload.draftId,
    mode: payload.mode,
    baseRevision: normalizeNonNegativeInt(payload.baseRevision, 0),
    fields: {
      title: normalizedFields.title,
      url: normalizedFields.url,
      description: normalizedFields.description,
      tags: normalizedFields.tags,
      slotId: normalizedFields.slotId,
    },
  });
}

export function selectEntryDraftAutosaveSummary(
  state: EntryDraftAutosaveState,
): EntryDraftAutosaveSummary {
  const validation = validateEntryDraftForAutosave(state.local);
  return deepFreeze({
    status: state.status,
    mode: state.mode,
    draftId: state.draftId,
    revision: state.revision,
    hasUnsavedChanges: state.hasUnsavedChanges,
    dirtyFields: state.dirtyFields,
    dirtyFieldCount: state.dirtyFields.length,
    isSaving: state.status === "saving",
    hasConflict: state.status === "conflict",
    serverRevision: state.serverSnapshot ? state.serverSnapshot.revision : null,
    hasError: state.status === "error",
    retryCount: state.retry.retryCount,
    canRetry: state.retry.canRetry,
    nextRetryDelayMs: state.retry.nextRetryDelayMs,
    canDiscard:
      state.hasUnsavedChanges ||
      state.status === "conflict" ||
      state.status === "error",
    byteLength: validation.byteLength,
    isValid: validation.valid,
    validationIssueCount: validation.issues.length,
  });
}
