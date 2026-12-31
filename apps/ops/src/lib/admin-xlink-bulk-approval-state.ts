/**
 * Pure, immutable, zero-dependency UI state machine for `/admin/x-link-requests`
 * bulk approval/rejection bar (SA-090..091 / MIG-0732-u13).
 *
 * Guarantees:
 * - Zero external dependencies and zero side effects.
 * - All state objects and returned structures are deeply frozen.
 * - Strict normalization of X handles (trim, strip leading `@`, lowercase).
 * - Intra-batch collision detection (duplicate normalized `xHandle` or
 *   multiple requests for the same `userId`) blocks bulk `approve`, while
 *   still allowing bulk `reject`.
 * - Deterministic payload building and canonical JSON serialization.
 */

export const ADMIN_XLINK_REQUEST_TYPES = Object.freeze([
  "new_link",
  "alias",
  "canonical",
] as const);

export const ADMIN_XLINK_REQUEST_STATUSES = Object.freeze([
  "pending",
  "approved",
  "rejected",
] as const);

export const ADMIN_XLINK_BULK_ACTION_MODES = Object.freeze([
  "approve",
  "reject",
] as const);

export const ADMIN_XLINK_SUBMIT_STATUSES = Object.freeze([
  "idle",
  "submitting",
  "succeeded",
  "error",
] as const);

export const DEFAULT_MAX_BATCH_SIZE = 25;
export const DEFAULT_CONFIRM_THRESHOLD = 5;
export const DEFAULT_CONFIRM_PHRASE_APPROVE = "APPROVE";
export const DEFAULT_CONFIRM_PHRASE_REJECT = "REJECT";
export const DEFAULT_MIN_REJECTION_REASON_LENGTH = 5;
export const DEFAULT_MAX_REJECTION_REASON_LENGTH = 500;

export const ADMIN_XLINK_BULK_ERROR_CODES = Object.freeze({
  EMPTY_SELECTION: "EMPTY_SELECTION",
  EXCEEDS_MAX_BATCH_SIZE: "EXCEEDS_MAX_BATCH_SIZE",
  NON_PENDING_SELECTED: "NON_PENDING_SELECTED",
  MISSING_REQUEST_ID: "MISSING_REQUEST_ID",
  DUPLICATE_X_HANDLE: "DUPLICATE_X_HANDLE",
  DUPLICATE_USER_ID: "DUPLICATE_USER_ID",
  MISSING_REJECTION_REASON: "MISSING_REJECTION_REASON",
  REJECTION_REASON_TOO_SHORT: "REJECTION_REASON_TOO_SHORT",
  REJECTION_REASON_TOO_LONG: "REJECTION_REASON_TOO_LONG",
  CONFIRM_PHRASE_REQUIRED: "CONFIRM_PHRASE_REQUIRED",
  CONFIRM_PHRASE_MISMATCH: "CONFIRM_PHRASE_MISMATCH",
  SUBMIT_IN_PROGRESS: "SUBMIT_IN_PROGRESS",
  INVALID_ACTION_MODE: "INVALID_ACTION_MODE",
} as const);

export type AdminXLinkRequestType = (typeof ADMIN_XLINK_REQUEST_TYPES)[number];
export type AdminXLinkRequestStatus = (typeof ADMIN_XLINK_REQUEST_STATUSES)[number];
export type AdminXLinkBulkActionMode = (typeof ADMIN_XLINK_BULK_ACTION_MODES)[number];
export type AdminXLinkSubmitStatus = (typeof ADMIN_XLINK_SUBMIT_STATUSES)[number];
export type AdminXLinkBulkErrorCode =
  (typeof ADMIN_XLINK_BULK_ERROR_CODES)[keyof typeof ADMIN_XLINK_BULK_ERROR_CODES];

export interface AdminXLinkRequestInput {
  readonly id: string;
  readonly userId: string;
  readonly xHandle: string;
  readonly requestType: AdminXLinkRequestType;
  readonly status: AdminXLinkRequestStatus;
}

export interface AdminXLinkRequest {
  readonly id: string;
  readonly userId: string;
  readonly xHandle: string;
  readonly requestType: AdminXLinkRequestType;
  readonly status: AdminXLinkRequestStatus;
}

export interface AdminXLinkBulkConfigInput {
  readonly maxBatchSize?: number;
  readonly confirmThreshold?: number;
  readonly confirmPhraseApprove?: string;
  readonly confirmPhraseReject?: string;
  readonly minRejectionReasonLength?: number;
  readonly maxRejectionReasonLength?: number;
}

export interface AdminXLinkBulkConfig {
  readonly maxBatchSize: number;
  readonly confirmThreshold: number;
  readonly confirmPhraseApprove: string;
  readonly confirmPhraseReject: string;
  readonly minRejectionReasonLength: number;
  readonly maxRejectionReasonLength: number;
}

export type AdminXLinkCollisionType = "duplicate_x_handle" | "duplicate_user_id";

export interface AdminXLinkBulkCollision {
  readonly type: AdminXLinkCollisionType;
  readonly key: string;
  readonly requestIds: readonly string[];
}

export interface AdminXLinkBulkValidationIssue {
  readonly code: AdminXLinkBulkErrorCode;
  readonly message: string;
  readonly requestIds: readonly string[];
}

export interface AdminXLinkBulkValidationResult {
  readonly valid: boolean;
  readonly errors: readonly AdminXLinkBulkValidationIssue[];
  readonly collisions: readonly AdminXLinkBulkCollision[];
  readonly requiresConfirmation: boolean;
  readonly expectedConfirmPhrase: string;
}

export interface AdminXLinkBulkPayloadRequest {
  readonly id: string;
  readonly userId: string;
  readonly xHandle: string;
  readonly requestType: AdminXLinkRequestType;
}

export interface AdminXLinkBulkPayload {
  readonly action: AdminXLinkBulkActionMode;
  readonly requestIds: readonly string[];
  readonly requests: readonly AdminXLinkBulkPayloadRequest[];
  readonly rejectionReason: string | null;
  readonly confirmPhrase: string | null;
  readonly count: number;
  readonly fingerprint: string;
}

export interface AdminXLinkBulkSummary {
  readonly totalCount: number;
  readonly pendingCount: number;
  readonly approvedCount: number;
  readonly rejectedCount: number;
  readonly selectedCount: number;
  readonly remainingCapacity: number;
  readonly actionMode: AdminXLinkBulkActionMode;
  readonly hasCollisions: boolean;
  readonly collisionCount: number;
  readonly requiresConfirmation: boolean;
  readonly canSubmit: boolean;
  readonly submitStatus: AdminXLinkSubmitStatus;
}

export interface AdminXLinkBulkApprovalState {
  readonly requests: readonly AdminXLinkRequest[];
  readonly actionMode: AdminXLinkBulkActionMode;
  readonly selectedIds: readonly string[];
  readonly rejectionReason: string;
  readonly confirmPhrase: string;
  readonly submitStatus: AdminXLinkSubmitStatus;
  readonly lastError: string | null;
  readonly pendingPayload: AdminXLinkBulkPayload | null;
  readonly lastSubmittedAction: AdminXLinkBulkActionMode | null;
  readonly lastSubmittedIds: readonly string[];
  readonly config: AdminXLinkBulkConfig;
}

export interface CreateAdminXLinkBulkApprovalStateInput {
  readonly requests?: readonly AdminXLinkRequestInput[];
  readonly actionMode?: AdminXLinkBulkActionMode;
  readonly selectedIds?: readonly string[];
  readonly rejectionReason?: string;
  readonly confirmPhrase?: string;
  readonly submitStatus?: AdminXLinkSubmitStatus;
  readonly lastError?: string | null;
  readonly config?: AdminXLinkBulkConfigInput;
}

export type AdminXLinkBulkApprovalEvent =
  | { readonly type: "SET_REQUESTS"; readonly requests: readonly AdminXLinkRequestInput[] }
  | { readonly type: "TOGGLE_SELECT"; readonly id: string }
  | { readonly type: "SELECT_ID"; readonly id: string }
  | { readonly type: "DESELECT_ID"; readonly id: string }
  | { readonly type: "SELECT_ALL_PENDING" }
  | { readonly type: "CLEAR_SELECTION" }
  | { readonly type: "SET_ACTION_MODE"; readonly actionMode: AdminXLinkBulkActionMode }
  | { readonly type: "SET_REJECTION_REASON"; readonly rejectionReason: string }
  | { readonly type: "SET_CONFIRM_PHRASE"; readonly confirmPhrase: string }
  | { readonly type: "SUBMIT_START" }
  | {
      readonly type: "SUBMIT_SUCCEEDED";
      readonly reconciledIds?: readonly string[];
    }
  | {
      readonly type: "SUBMIT_FAILED";
      readonly error: string;
      readonly reconciledSucceededIds?: readonly string[];
    }
  | { readonly type: "RESET_SUBMIT_STATUS" };

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Object.isFrozen(value)) {
    return value;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (key !== undefined) {
      deepFreeze(obj[key]);
    }
  }
  return Object.freeze(value);
}

function isActionMode(value: unknown): value is AdminXLinkBulkActionMode {
  return value === "approve" || value === "reject";
}

function isSubmitStatus(value: unknown): value is AdminXLinkSubmitStatus {
  return (
    value === "idle" ||
    value === "submitting" ||
    value === "succeeded" ||
    value === "error"
  );
}

function isRequestType(value: unknown): value is AdminXLinkRequestType {
  return value === "new_link" || value === "alias" || value === "canonical";
}

function isRequestStatus(value: unknown): value is AdminXLinkRequestStatus {
  return value === "pending" || value === "approved" || value === "rejected";
}

function toPositiveInteger(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const floored = Math.floor(value);
  return floored >= 1 ? floored : fallback;
}

function toNonNegativeInteger(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const floored = Math.floor(value);
  return floored >= 0 ? floored : fallback;
}

function normalizeConfig(input?: AdminXLinkBulkConfigInput): AdminXLinkBulkConfig {
  const maxBatchSize = toPositiveInteger(input?.maxBatchSize, DEFAULT_MAX_BATCH_SIZE);
  const confirmThreshold = toPositiveInteger(
    input?.confirmThreshold,
    DEFAULT_CONFIRM_THRESHOLD,
  );
  const confirmPhraseApprove =
    typeof input?.confirmPhraseApprove === "string" &&
    input.confirmPhraseApprove.trim().length > 0
      ? input.confirmPhraseApprove.trim()
      : DEFAULT_CONFIRM_PHRASE_APPROVE;
  const confirmPhraseReject =
    typeof input?.confirmPhraseReject === "string" &&
    input.confirmPhraseReject.trim().length > 0
      ? input.confirmPhraseReject.trim()
      : DEFAULT_CONFIRM_PHRASE_REJECT;
  const minRejectionReasonLength = toNonNegativeInteger(
    input?.minRejectionReasonLength,
    DEFAULT_MIN_REJECTION_REASON_LENGTH,
  );
  const rawMaxReason = toPositiveInteger(
    input?.maxRejectionReasonLength,
    DEFAULT_MAX_REJECTION_REASON_LENGTH,
  );
  const maxRejectionReasonLength =
    rawMaxReason < minRejectionReasonLength ? minRejectionReasonLength : rawMaxReason;

  return deepFreeze({
    maxBatchSize,
    confirmThreshold,
    confirmPhraseApprove,
    confirmPhraseReject,
    minRejectionReasonLength,
    maxRejectionReasonLength,
  });
}

export function normalizeXHandle(rawHandle: string): string {
  return rawHandle.trim().replace(/^@+/, "").toLowerCase();
}

export function normalizeAdminXLinkRequest(
  input: AdminXLinkRequestInput,
): AdminXLinkRequest {
  const requestType: AdminXLinkRequestType = isRequestType(input.requestType)
    ? input.requestType
    : "new_link";
  const status: AdminXLinkRequestStatus = isRequestStatus(input.status)
    ? input.status
    : "pending";
  return deepFreeze({
    id: input.id.trim(),
    userId: input.userId.trim(),
    xHandle: normalizeXHandle(input.xHandle),
    requestType,
    status,
  });
}

function buildRequestMap(
  requests: readonly AdminXLinkRequest[],
): Map<string, AdminXLinkRequest> {
  const map = new Map<string, AdminXLinkRequest>();
  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i];
    if (req !== undefined) {
      map.set(req.id, req);
    }
  }
  return map;
}

function sanitizeSelectedIds(
  rawSelectedIds: readonly string[] | undefined,
  requests: readonly AdminXLinkRequest[],
  maxBatchSize: number,
): readonly string[] {
  if (!rawSelectedIds || rawSelectedIds.length === 0) {
    return deepFreeze([]);
  }
  const map = buildRequestMap(requests);
  const seen = new Set<string>();
  const result: string[] = [];
  for (let i = 0; i < rawSelectedIds.length; i += 1) {
    if (result.length >= maxBatchSize) {
      break;
    }
    const rawId = rawSelectedIds[i];
    if (typeof rawId !== "string") {
      continue;
    }
    const id = rawId.trim();
    if (id.length === 0 || seen.has(id)) {
      continue;
    }
    const req = map.get(id);
    if (req !== undefined && req.status === "pending") {
      seen.add(id);
      result.push(id);
    }
  }
  return deepFreeze(result);
}

function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function createAdminXLinkBulkApprovalState(
  input?: CreateAdminXLinkBulkApprovalStateInput,
): AdminXLinkBulkApprovalState {
  const config = normalizeConfig(input?.config);
  const requests = deepFreeze(
    (input?.requests ?? []).map((item) => normalizeAdminXLinkRequest(item)),
  );
  const actionMode: AdminXLinkBulkActionMode = isActionMode(input?.actionMode)
    ? input.actionMode
    : "approve";
  const selectedIds = sanitizeSelectedIds(
    input?.selectedIds,
    requests,
    config.maxBatchSize,
  );
  const rejectionReason =
    typeof input?.rejectionReason === "string" ? input.rejectionReason : "";
  const confirmPhrase =
    typeof input?.confirmPhrase === "string" ? input.confirmPhrase : "";
  const submitStatus: AdminXLinkSubmitStatus = isSubmitStatus(input?.submitStatus)
    ? input.submitStatus
    : "idle";
  const lastError = typeof input?.lastError === "string" ? input.lastError : null;

  return deepFreeze({
    requests,
    actionMode,
    selectedIds,
    rejectionReason,
    confirmPhrase,
    submitStatus,
    lastError,
    pendingPayload: null,
    lastSubmittedAction: null,
    lastSubmittedIds: deepFreeze([]),
    config,
  });
}

export function selectPendingRequests(
  state: AdminXLinkBulkApprovalState,
): readonly AdminXLinkRequest[] {
  const pending: AdminXLinkRequest[] = [];
  for (let i = 0; i < state.requests.length; i += 1) {
    const req = state.requests[i];
    if (req !== undefined && req.status === "pending") {
      pending.push(req);
    }
  }
  return deepFreeze(pending);
}

export function selectSelectedRequests(
  state: AdminXLinkBulkApprovalState,
): readonly AdminXLinkRequest[] {
  const map = buildRequestMap(state.requests);
  const selected: AdminXLinkRequest[] = [];
  for (let i = 0; i < state.selectedIds.length; i += 1) {
    const id = state.selectedIds[i];
    if (id !== undefined) {
      const req = map.get(id);
      if (req !== undefined) {
        selected.push(req);
      }
    }
  }
  return deepFreeze(selected);
}

export function selectExpectedConfirmPhrase(
  state: AdminXLinkBulkApprovalState,
): string {
  return state.actionMode === "reject"
    ? state.config.confirmPhraseReject
    : state.config.confirmPhraseApprove;
}

export function selectRequiresConfirmation(
  state: AdminXLinkBulkApprovalState,
): boolean {
  return state.selectedIds.length >= state.config.confirmThreshold;
}

export function selectBulkCollisions(
  state: AdminXLinkBulkApprovalState,
): readonly AdminXLinkBulkCollision[] {
  const map = buildRequestMap(state.requests);
  const byHandle = new Map<string, string[]>();
  const byUser = new Map<string, string[]>();

  const seenIds = new Set<string>();
  for (let i = 0; i < state.selectedIds.length; i += 1) {
    const id = state.selectedIds[i];
    if (id === undefined || seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);
    const req = map.get(id);
    if (req === undefined || req.status !== "pending") {
      continue;
    }

    if (req.xHandle.length > 0) {
      const handleGroup = byHandle.get(req.xHandle);
      if (handleGroup !== undefined) {
        handleGroup.push(req.id);
      } else {
        byHandle.set(req.xHandle, [req.id]);
      }
    }

    if (req.userId.length > 0) {
      const userGroup = byUser.get(req.userId);
      if (userGroup !== undefined) {
        userGroup.push(req.id);
      } else {
        byUser.set(req.userId, [req.id]);
      }
    }
  }

  const collisions: AdminXLinkBulkCollision[] = [];

  for (const [handle, ids] of byHandle.entries()) {
    if (ids.length >= 2) {
      collisions.push({
        type: "duplicate_x_handle",
        key: handle,
        requestIds: [...ids].sort(compareStrings),
      });
    }
  }

  for (const [userId, ids] of byUser.entries()) {
    if (ids.length >= 2) {
      collisions.push({
        type: "duplicate_user_id",
        key: userId,
        requestIds: [...ids].sort(compareStrings),
      });
    }
  }

  collisions.sort((a, b) => {
    const typeDiff = compareStrings(a.type, b.type);
    if (typeDiff !== 0) {
      return typeDiff;
    }
    return compareStrings(a.key, b.key);
  });

  return deepFreeze(collisions);
}

export function validateAdminXLinkBulkAction(
  state: AdminXLinkBulkApprovalState,
): AdminXLinkBulkValidationResult {
  const errors: AdminXLinkBulkValidationIssue[] = [];
  const collisions = selectBulkCollisions(state);
  const requiresConfirmation = selectRequiresConfirmation(state);
  const expectedConfirmPhrase = selectExpectedConfirmPhrase(state);

  if (!isActionMode(state.actionMode)) {
    errors.push({
      code: ADMIN_XLINK_BULK_ERROR_CODES.INVALID_ACTION_MODE,
      message: "Action mode must be 'approve' or 'reject'.",
      requestIds: [],
    });
  }

  if (state.submitStatus === "submitting") {
    errors.push({
      code: ADMIN_XLINK_BULK_ERROR_CODES.SUBMIT_IN_PROGRESS,
      message: "A bulk request is already being submitted.",
      requestIds: [],
    });
  }

  if (state.selectedIds.length === 0) {
    errors.push({
      code: ADMIN_XLINK_BULK_ERROR_CODES.EMPTY_SELECTION,
      message: "Select at least one pending request.",
      requestIds: [],
    });
  }

  if (state.selectedIds.length > state.config.maxBatchSize) {
    errors.push({
      code: ADMIN_XLINK_BULK_ERROR_CODES.EXCEEDS_MAX_BATCH_SIZE,
      message: `Cannot process more than ${state.config.maxBatchSize} requests at once.`,
      requestIds: [...state.selectedIds],
    });
  }

  const map = buildRequestMap(state.requests);
  const missingIds: string[] = [];
  const nonPendingIds: string[] = [];
  for (let i = 0; i < state.selectedIds.length; i += 1) {
    const id = state.selectedIds[i];
    if (id === undefined) {
      continue;
    }
    const req = map.get(id);
    if (req === undefined) {
      missingIds.push(id);
    } else if (req.status !== "pending") {
      nonPendingIds.push(id);
    }
  }

  if (missingIds.length > 0) {
    errors.push({
      code: ADMIN_XLINK_BULK_ERROR_CODES.MISSING_REQUEST_ID,
      message: `Selected request(s) not found: ${missingIds.join(", ")}.`,
      requestIds: missingIds.sort(compareStrings),
    });
  }

  if (nonPendingIds.length > 0) {
    errors.push({
      code: ADMIN_XLINK_BULK_ERROR_CODES.NON_PENDING_SELECTED,
      message: `Only pending requests can be processed: ${nonPendingIds.join(", ")}.`,
      requestIds: nonPendingIds.sort(compareStrings),
    });
  }

  if (state.actionMode === "approve" && collisions.length > 0) {
    for (let i = 0; i < collisions.length; i += 1) {
      const collision = collisions[i];
      if (collision === undefined) {
        continue;
      }
      if (collision.type === "duplicate_x_handle") {
        errors.push({
          code: ADMIN_XLINK_BULK_ERROR_CODES.DUPLICATE_X_HANDLE,
          message: `Duplicate X handle "@${collision.key}" in batch (${collision.requestIds.join(", ")}).`,
          requestIds: [...collision.requestIds],
        });
      } else {
        errors.push({
          code: ADMIN_XLINK_BULK_ERROR_CODES.DUPLICATE_USER_ID,
          message: `Conflicting requests for user "${collision.key}" in batch (${collision.requestIds.join(", ")}).`,
          requestIds: [...collision.requestIds],
        });
      }
    }
  }

  if (state.actionMode === "reject") {
    const trimmedReason = state.rejectionReason.trim();
    if (trimmedReason.length === 0) {
      errors.push({
        code: ADMIN_XLINK_BULK_ERROR_CODES.MISSING_REJECTION_REASON,
        message: "Rejection reason is required when rejecting requests.",
        requestIds: [],
      });
    } else if (trimmedReason.length < state.config.minRejectionReasonLength) {
      errors.push({
        code: ADMIN_XLINK_BULK_ERROR_CODES.REJECTION_REASON_TOO_SHORT,
        message: `Rejection reason must be at least ${state.config.minRejectionReasonLength} characters.`,
        requestIds: [],
      });
    } else if (trimmedReason.length > state.config.maxRejectionReasonLength) {
      errors.push({
        code: ADMIN_XLINK_BULK_ERROR_CODES.REJECTION_REASON_TOO_LONG,
        message: `Rejection reason must be at most ${state.config.maxRejectionReasonLength} characters.`,
        requestIds: [],
      });
    }
  }

  if (requiresConfirmation) {
    if (state.confirmPhrase.length === 0) {
      errors.push({
        code: ADMIN_XLINK_BULK_ERROR_CODES.CONFIRM_PHRASE_REQUIRED,
        message: `Type "${expectedConfirmPhrase}" to confirm bulk ${state.actionMode} of ${state.selectedIds.length} requests.`,
        requestIds: [],
      });
    } else if (state.confirmPhrase !== expectedConfirmPhrase) {
      errors.push({
        code: ADMIN_XLINK_BULK_ERROR_CODES.CONFIRM_PHRASE_MISMATCH,
        message: `Confirmation phrase must exactly match "${expectedConfirmPhrase}".`,
        requestIds: [],
      });
    }
  }

  return deepFreeze({
    valid: errors.length === 0,
    errors,
    collisions,
    requiresConfirmation,
    expectedConfirmPhrase,
  });
}

export function selectBulkSummary(
  state: AdminXLinkBulkApprovalState,
): AdminXLinkBulkSummary {
  let pendingCount = 0;
  let approvedCount = 0;
  let rejectedCount = 0;
  for (let i = 0; i < state.requests.length; i += 1) {
    const req = state.requests[i];
    if (req === undefined) {
      continue;
    }
    if (req.status === "pending") {
      pendingCount += 1;
    } else if (req.status === "approved") {
      approvedCount += 1;
    } else if (req.status === "rejected") {
      rejectedCount += 1;
    }
  }

  const validation = validateAdminXLinkBulkAction(state);
  const selectedCount = state.selectedIds.length;
  const remainingCapacity = Math.max(0, state.config.maxBatchSize - selectedCount);

  return deepFreeze({
    totalCount: state.requests.length,
    pendingCount,
    approvedCount,
    rejectedCount,
    selectedCount,
    remainingCapacity,
    actionMode: state.actionMode,
    hasCollisions: validation.collisions.length > 0,
    collisionCount: validation.collisions.length,
    requiresConfirmation: validation.requiresConfirmation,
    canSubmit: validation.valid,
    submitStatus: state.submitStatus,
  });
}

function serializePayloadObject(payload: AdminXLinkBulkPayload): string {
  const canonical = {
    action: payload.action,
    count: payload.count,
    fingerprint: payload.fingerprint,
    requestIds: payload.requestIds,
    requests: payload.requests.map((req) => ({
      id: req.id,
      userId: req.userId,
      xHandle: req.xHandle,
      requestType: req.requestType,
    })),
    rejectionReason: payload.rejectionReason,
    confirmPhrase: payload.confirmPhrase,
  };
  return JSON.stringify(canonical);
}

export function buildAdminXLinkBulkPayload(
  state: AdminXLinkBulkApprovalState,
): AdminXLinkBulkPayload | null {
  const validation = validateAdminXLinkBulkAction(state);
  if (!validation.valid) {
    return null;
  }

  const map = buildRequestMap(state.requests);
  const sortedIds = [...state.selectedIds].sort(compareStrings);
  const payloadRequests: AdminXLinkBulkPayloadRequest[] = [];
  for (let i = 0; i < sortedIds.length; i += 1) {
    const id = sortedIds[i];
    if (id === undefined) {
      continue;
    }
    const req = map.get(id);
    if (req !== undefined) {
      payloadRequests.push({
        id: req.id,
        userId: req.userId,
        xHandle: req.xHandle,
        requestType: req.requestType,
      });
    }
  }

  const rejectionReason =
    state.actionMode === "reject" ? state.rejectionReason.trim() : null;
  const confirmPhrase = validation.requiresConfirmation
    ? state.confirmPhrase
    : null;

  const baseForHash = JSON.stringify({
    action: state.actionMode,
    requestIds: sortedIds,
    requests: payloadRequests,
    rejectionReason,
    confirmPhrase,
  });
  const fingerprint = fnv1aHex(baseForHash);

  return deepFreeze({
    action: state.actionMode,
    requestIds: sortedIds,
    requests: payloadRequests,
    rejectionReason,
    confirmPhrase,
    count: sortedIds.length,
    fingerprint,
  });
}

export function serializeAdminXLinkBulkPayload(
  stateOrPayload: AdminXLinkBulkApprovalState | AdminXLinkBulkPayload,
): string | null {
  if ("selectedIds" in stateOrPayload) {
    const payload = buildAdminXLinkBulkPayload(stateOrPayload);
    if (payload === null) {
      return null;
    }
    return serializePayloadObject(payload);
  }
  return serializePayloadObject(stateOrPayload);
}

function reconcileRequests(
  requests: readonly AdminXLinkRequest[],
  targetIds: readonly string[],
  nextStatus: AdminXLinkRequestStatus,
): readonly AdminXLinkRequest[] {
  const targetSet = new Set<string>(targetIds);
  if (targetSet.size === 0) {
    return requests;
  }
  const updated: AdminXLinkRequest[] = [];
  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i];
    if (req === undefined) {
      continue;
    }
    if (targetSet.has(req.id) && req.status === "pending") {
      updated.push(
        deepFreeze({
          id: req.id,
          userId: req.userId,
          xHandle: req.xHandle,
          requestType: req.requestType,
          status: nextStatus,
        }),
      );
    } else {
      updated.push(req);
    }
  }
  return deepFreeze(updated);
}

export function reduceAdminXLinkBulkApprovalState(
  state: AdminXLinkBulkApprovalState,
  event: AdminXLinkBulkApprovalEvent,
): AdminXLinkBulkApprovalState {
  if (state.submitStatus === "submitting") {
    if (event.type === "SUBMIT_SUCCEEDED") {
      const targetIds = event.reconciledIds ?? state.selectedIds;
      const nextStatus: AdminXLinkRequestStatus =
        state.actionMode === "reject" ? "rejected" : "approved";
      const nextRequests = reconcileRequests(state.requests, targetIds, nextStatus);
      const targetSet = new Set<string>(targetIds);
      const remainingSelected = state.selectedIds.filter((id) => !targetSet.has(id));
      const cleanLastSubmitted = [...targetIds].sort(compareStrings);
      return deepFreeze({
        requests: nextRequests,
        actionMode: state.actionMode,
        selectedIds: remainingSelected,
        rejectionReason: state.actionMode === "reject" ? "" : state.rejectionReason,
        confirmPhrase: "",
        submitStatus: "succeeded",
        lastError: null,
        pendingPayload: null,
        lastSubmittedAction: state.actionMode,
        lastSubmittedIds: cleanLastSubmitted,
        config: state.config,
      });
    }

    if (event.type === "SUBMIT_FAILED") {
      const succeededIds = event.reconciledSucceededIds ?? [];
      const nextStatus: AdminXLinkRequestStatus =
        state.actionMode === "reject" ? "rejected" : "approved";
      const nextRequests =
        succeededIds.length > 0
          ? reconcileRequests(state.requests, succeededIds, nextStatus)
          : state.requests;
      const succeededSet = new Set<string>(succeededIds);
      const remainingSelected =
        succeededIds.length > 0
          ? state.selectedIds.filter((id) => !succeededSet.has(id))
          : state.selectedIds;
      return deepFreeze({
        requests: nextRequests,
        actionMode: state.actionMode,
        selectedIds: remainingSelected,
        rejectionReason: state.rejectionReason,
        confirmPhrase: state.confirmPhrase,
        submitStatus: "error",
        lastError: event.error,
        pendingPayload: null,
        lastSubmittedAction:
          succeededIds.length > 0 ? state.actionMode : state.lastSubmittedAction,
        lastSubmittedIds:
          succeededIds.length > 0
            ? [...succeededIds].sort(compareStrings)
            : state.lastSubmittedIds,
        config: state.config,
      });
    }

    if (event.type === "RESET_SUBMIT_STATUS") {
      return deepFreeze({
        ...state,
        submitStatus: "idle",
        lastError: null,
        pendingPayload: null,
      });
    }

    return state;
  }

  switch (event.type) {
    case "SET_REQUESTS": {
      const normalized = event.requests.map((item) => normalizeAdminXLinkRequest(item));
      const nextSelected = sanitizeSelectedIds(
        state.selectedIds,
        normalized,
        state.config.maxBatchSize,
      );
      return deepFreeze({
        ...state,
        requests: normalized,
        selectedIds: nextSelected,
        lastError: null,
      });
    }

    case "TOGGLE_SELECT": {
      const targetId = event.id.trim();
      const map = buildRequestMap(state.requests);
      const req = map.get(targetId);
      if (req === undefined || req.status !== "pending") {
        return state;
      }
      const exists = state.selectedIds.includes(targetId);
      if (exists) {
        const nextSelected = state.selectedIds.filter((id) => id !== targetId);
        return deepFreeze({
          ...state,
          selectedIds: nextSelected,
          lastError: null,
        });
      }
      if (state.selectedIds.length >= state.config.maxBatchSize) {
        return deepFreeze({
          ...state,
          lastError: `Cannot select more than ${state.config.maxBatchSize} requests at once.`,
        });
      }
      return deepFreeze({
        ...state,
        selectedIds: [...state.selectedIds, targetId],
        lastError: null,
      });
    }

    case "SELECT_ID": {
      const targetId = event.id.trim();
      if (state.selectedIds.includes(targetId)) {
        return state;
      }
      const map = buildRequestMap(state.requests);
      const req = map.get(targetId);
      if (req === undefined || req.status !== "pending") {
        return state;
      }
      if (state.selectedIds.length >= state.config.maxBatchSize) {
        return deepFreeze({
          ...state,
          lastError: `Cannot select more than ${state.config.maxBatchSize} requests at once.`,
        });
      }
      return deepFreeze({
        ...state,
        selectedIds: [...state.selectedIds, targetId],
        lastError: null,
      });
    }

    case "DESELECT_ID": {
      const targetId = event.id.trim();
      if (!state.selectedIds.includes(targetId)) {
        return state;
      }
      return deepFreeze({
        ...state,
        selectedIds: state.selectedIds.filter((id) => id !== targetId),
        lastError: null,
      });
    }

    case "SELECT_ALL_PENDING": {
      const nextSelected: string[] = [];
      for (let i = 0; i < state.requests.length; i += 1) {
        if (nextSelected.length >= state.config.maxBatchSize) {
          break;
        }
        const req = state.requests[i];
        if (req !== undefined && req.status === "pending") {
          nextSelected.push(req.id);
        }
      }
      return deepFreeze({
        ...state,
        selectedIds: nextSelected,
        lastError: null,
      });
    }

    case "CLEAR_SELECTION": {
      return deepFreeze({
        ...state,
        selectedIds: [],
        confirmPhrase: "",
        lastError: null,
      });
    }

    case "SET_ACTION_MODE": {
      if (!isActionMode(event.actionMode)) {
        return state;
      }
      if (event.actionMode === state.actionMode) {
        return state;
      }
      return deepFreeze({
        ...state,
        actionMode: event.actionMode,
        confirmPhrase: "",
        lastError: null,
      });
    }

    case "SET_REJECTION_REASON": {
      return deepFreeze({
        ...state,
        rejectionReason: event.rejectionReason,
        lastError: null,
      });
    }

    case "SET_CONFIRM_PHRASE": {
      return deepFreeze({
        ...state,
        confirmPhrase: event.confirmPhrase,
        lastError: null,
      });
    }

    case "SUBMIT_START": {
      const validation = validateAdminXLinkBulkAction(state);
      if (!validation.valid) {
        const firstError = validation.errors[0]?.message ?? "Bulk action validation failed.";
        return deepFreeze({
          ...state,
          lastError: firstError,
          pendingPayload: null,
        });
      }
      const payload = buildAdminXLinkBulkPayload(state);
      return deepFreeze({
        ...state,
        submitStatus: "submitting",
        lastError: null,
        pendingPayload: payload,
      });
    }

    case "SUBMIT_SUCCEEDED":
    case "SUBMIT_FAILED": {
      return state;
    }

    case "RESET_SUBMIT_STATUS": {
      return deepFreeze({
        ...state,
        submitStatus: "idle",
        lastError: null,
        pendingPayload: null,
      });
    }

    default: {
      return state;
    }
  }
}
