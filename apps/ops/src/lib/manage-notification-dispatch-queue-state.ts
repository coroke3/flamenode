export const NOTIFICATION_CHANNELS = [
  "discord_dm",
  "discord_channel",
  "email",
] as const;

export const NOTIFICATION_DELIVERY_STATUSES = [
  "queued",
  "sent",
  "failed",
  "dead_letter",
] as const;

export const NOTIFICATION_DISPATCH_STATUSES = [
  "idle",
  "submitting",
  "success",
  "error",
] as const;

export const NOTIFICATION_CHANNEL_FILTERS = [
  "all",
  "discord_dm",
  "discord_channel",
  "email",
] as const;

export const NOTIFICATION_STATUS_FILTERS = [
  "all",
  "queued",
  "sent",
  "failed",
  "dead_letter",
] as const;

export const DEFAULT_MAX_BATCH_RETRY = 25;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_RESEND_COOLDOWN_MS = 60_000;
export const MIN_RETRY_REASON_LENGTH = 3;
export const MAX_RETRY_REASON_LENGTH = 500;
export const MAX_SEARCH_QUERY_LENGTH = 200;

export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];
export type NotificationDeliveryStatus = (typeof NOTIFICATION_DELIVERY_STATUSES)[number];
export type NotificationDispatchStatus = (typeof NOTIFICATION_DISPATCH_STATUSES)[number];
export type NotificationChannelFilter = (typeof NOTIFICATION_CHANNEL_FILTERS)[number];
export type NotificationStatusFilter = (typeof NOTIFICATION_STATUS_FILTERS)[number];

export type RetryIneligibilityReason =
  | "not_found"
  | "already_sent"
  | "already_queued"
  | "dead_letter"
  | "max_attempts_exceeded"
  | "in_cooldown";

export type NotificationRetryValidationCode =
  | "dispatch_in_progress"
  | "empty_selection"
  | "batch_limit_exceeded"
  | "reason_too_short"
  | "reason_too_long"
  | "item_not_found"
  | "item_already_sent"
  | "item_already_queued"
  | "item_dead_letter"
  | "item_max_attempts_exceeded"
  | "item_in_cooldown"
  | "duplicate_dedupe_key"
  | "invalid_timestamp";

export interface NotificationQueueItem {
  readonly id: string;
  readonly channel: NotificationChannel;
  readonly status: NotificationDeliveryStatus;
  readonly attemptCount: number;
  readonly lastAttemptAtMs: number | null;
  readonly dedupeKey: string;
}

export interface NotificationQueueFilters {
  readonly channel: NotificationChannelFilter;
  readonly status: NotificationStatusFilter;
  readonly search: string;
}

export interface NotificationRetryPolicy {
  readonly maxBatchRetry: number;
  readonly maxAttempts: number;
  readonly resendCooldownMs: number;
}

export interface NotificationRetryValidationIssue {
  readonly code: NotificationRetryValidationCode;
  readonly itemId: string | null;
  readonly message: string;
}

export interface NotificationRetryValidationResult {
  readonly ok: boolean;
  readonly issues: readonly NotificationRetryValidationIssue[];
  readonly eligibleIds: readonly string[];
  readonly blockedIds: readonly string[];
}

export interface NotificationRetryPayloadItem {
  readonly id: string;
  readonly channel: NotificationChannel;
  readonly dedupeKey: string;
  readonly nextAttempt: number;
}

export interface NotificationRetryPayload {
  readonly version: 1;
  readonly requestedAtMs: number;
  readonly reason: string;
  readonly items: readonly NotificationRetryPayloadItem[];
}

export type NotificationDispatchOutcome =
  | "requeued"
  | "sent"
  | "failed"
  | "dead_letter"
  | "skipped";

export interface NotificationDispatchResultEntry {
  readonly id: string;
  readonly outcome: NotificationDispatchOutcome;
  readonly attemptCount?: number;
  readonly attemptedAtMs?: number | null;
  readonly error?: string | null;
}

export interface NotificationDispatchResult {
  readonly results: readonly NotificationDispatchResultEntry[];
  readonly error?: string | null;
}

export interface NotificationDispatchQueueState {
  readonly items: readonly NotificationQueueItem[];
  readonly filters: NotificationQueueFilters;
  readonly selectedIds: readonly string[];
  readonly retryReason: string;
  readonly dispatchStatus: NotificationDispatchStatus;
  readonly lastError: string | null;
  readonly lastBatchIds: readonly string[];
  readonly lastReconciledAtMs: number | null;
  readonly policy: NotificationRetryPolicy;
}

export interface NotificationDispatchQueueSummary {
  readonly total: number;
  readonly filtered: number;
  readonly selected: number;
  readonly eligible: number;
  readonly inCooldown: number;
  readonly exhaustedAttempts: number;
  readonly byChannel: Readonly<Record<NotificationChannel, number>>;
  readonly byStatus: Readonly<Record<NotificationDeliveryStatus, number>>;
  readonly canSubmit: boolean;
}

export interface CreateNotificationDispatchQueueStateInput {
  readonly items?: readonly NotificationQueueItem[];
  readonly filters?: Partial<NotificationQueueFilters>;
  readonly selectedIds?: readonly string[];
  readonly retryReason?: string;
  readonly dispatchStatus?: NotificationDispatchStatus;
  readonly lastError?: string | null;
  readonly lastBatchIds?: readonly string[];
  readonly lastReconciledAtMs?: number | null;
  readonly policy?: Partial<NotificationRetryPolicy>;
}

export type NotificationDispatchQueueAction =
  | { readonly type: "SET_CHANNEL_FILTER"; readonly channel: NotificationChannelFilter }
  | { readonly type: "SET_STATUS_FILTER"; readonly status: NotificationStatusFilter }
  | { readonly type: "SET_SEARCH_FILTER"; readonly search: string }
  | { readonly type: "RESET_FILTERS" }
  | {
      readonly type: "TOGGLE_ITEM_SELECTION";
      readonly itemId: string;
      readonly nowMs: number;
    }
  | { readonly type: "SELECT_ELIGIBLE_VISIBLE"; readonly nowMs: number }
  | { readonly type: "CLEAR_SELECTION" }
  | { readonly type: "SET_RETRY_REASON"; readonly reason: string }
  | {
      readonly type: "REPLACE_ITEMS";
      readonly items: readonly NotificationQueueItem[];
      readonly nowMs?: number;
    }
  | { readonly type: "SUBMIT_BATCH_RETRY"; readonly nowMs: number }
  | {
      readonly type: "RECONCILE_DISPATCH_RESULT";
      readonly result: NotificationDispatchResult;
      readonly reconciledAtMs: number;
    }
  | { readonly type: "FAIL_DISPATCH"; readonly error: string }
  | { readonly type: "RESET_DISPATCH_STATUS" };

function freezeDeep<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    freezeDeep(record[key]);
  }
  return value;
}

function clampNonNegativeInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value));
}

function clampPositiveInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.floor(value));
}

function isNotificationChannel(value: unknown): value is NotificationChannel {
  return (
    value === "discord_dm" ||
    value === "discord_channel" ||
    value === "email"
  );
}

function isNotificationDeliveryStatus(
  value: unknown,
): value is NotificationDeliveryStatus {
  return (
    value === "queued" ||
    value === "sent" ||
    value === "failed" ||
    value === "dead_letter"
  );
}

function isNotificationChannelFilter(
  value: unknown,
): value is NotificationChannelFilter {
  return value === "all" || isNotificationChannel(value);
}

function isNotificationStatusFilter(
  value: unknown,
): value is NotificationStatusFilter {
  return value === "all" || isNotificationDeliveryStatus(value);
}

function isNotificationDispatchStatus(
  value: unknown,
): value is NotificationDispatchStatus {
  return (
    value === "idle" ||
    value === "submitting" ||
    value === "success" ||
    value === "error"
  );
}

export function normalizeSearchQuery(search: string): string {
  return search.trim().replace(/\s+/g, " ").slice(0, MAX_SEARCH_QUERY_LENGTH);
}

export function normalizeRetryReason(reason: string): string {
  return reason.trim().replace(/\s+/g, " ");
}

function normalizeQueueItem(item: NotificationQueueItem): NotificationQueueItem {
  const attemptCount = clampNonNegativeInteger(item.attemptCount, 0);
  const lastAttemptAtMs =
    typeof item.lastAttemptAtMs === "number" &&
    Number.isFinite(item.lastAttemptAtMs) &&
    item.lastAttemptAtMs >= 0
      ? Math.floor(item.lastAttemptAtMs)
      : null;
  return freezeDeep({
    id: item.id.trim(),
    channel: isNotificationChannel(item.channel) ? item.channel : "email",
    status: isNotificationDeliveryStatus(item.status) ? item.status : "failed",
    attemptCount,
    lastAttemptAtMs,
    dedupeKey: item.dedupeKey.trim(),
  });
}

function dedupeItemsById(
  items: readonly NotificationQueueItem[],
): readonly NotificationQueueItem[] {
  const seen = new Set<string>();
  const normalized: NotificationQueueItem[] = [];
  for (const rawItem of items) {
    const item = normalizeQueueItem(rawItem);
    if (item.id.length === 0 || seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    normalized.push(item);
  }
  return normalized;
}

function dedupeIds(
  ids: readonly string[],
  validIds?: ReadonlySet<string>,
): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const rawId of ids) {
    const id = rawId.trim();
    if (id.length === 0 || seen.has(id)) {
      continue;
    }
    if (validIds !== undefined && !validIds.has(id)) {
      continue;
    }
    seen.add(id);
    result.push(id);
  }
  return result;
}

function normalizePolicy(
  policy?: Partial<NotificationRetryPolicy>,
): NotificationRetryPolicy {
  return freezeDeep({
    maxBatchRetry: clampPositiveInteger(
      policy?.maxBatchRetry,
      DEFAULT_MAX_BATCH_RETRY,
    ),
    maxAttempts: clampPositiveInteger(
      policy?.maxAttempts,
      DEFAULT_MAX_ATTEMPTS,
    ),
    resendCooldownMs: clampNonNegativeInteger(
      policy?.resendCooldownMs,
      DEFAULT_RESEND_COOLDOWN_MS,
    ),
  });
}

function normalizeFilters(
  filters?: Partial<NotificationQueueFilters>,
): NotificationQueueFilters {
  const channel = isNotificationChannelFilter(filters?.channel)
    ? filters.channel
    : "all";
  const status = isNotificationStatusFilter(filters?.status)
    ? filters.status
    : "all";
  const search =
    typeof filters?.search === "string"
      ? normalizeSearchQuery(filters.search)
      : "";
  return freezeDeep({ channel, status, search });
}

export function createNotificationDispatchQueueState(
  input: CreateNotificationDispatchQueueStateInput = {},
): NotificationDispatchQueueState {
  const policy = normalizePolicy(input.policy);
  const items = dedupeItemsById(input.items ?? []);
  const itemIds = new Set<string>(items.map((item) => item.id));
  const selectedIds = dedupeIds(input.selectedIds ?? [], itemIds).slice(
    0,
    policy.maxBatchRetry,
  );
  const filters = normalizeFilters(input.filters);
  const retryReason =
    typeof input.retryReason === "string"
      ? input.retryReason
      : "";
  const dispatchStatus = isNotificationDispatchStatus(input.dispatchStatus)
    ? input.dispatchStatus
    : "idle";
  const lastError =
    typeof input.lastError === "string" && input.lastError.trim().length > 0
      ? input.lastError.trim()
      : null;
  const lastBatchIds = dedupeIds(input.lastBatchIds ?? []);
  const lastReconciledAtMs =
    typeof input.lastReconciledAtMs === "number" &&
    Number.isFinite(input.lastReconciledAtMs) &&
    input.lastReconciledAtMs >= 0
      ? Math.floor(input.lastReconciledAtMs)
      : null;

  return freezeDeep({
    items,
    filters,
    selectedIds,
    retryReason,
    dispatchStatus,
    lastError,
    lastBatchIds,
    lastReconciledAtMs,
    policy,
  });
}

export function getRetryIneligibilityReason(
  item: NotificationQueueItem,
  policy: NotificationRetryPolicy,
  nowMs: number,
): RetryIneligibilityReason | null {
  if (item.status === "sent") {
    return "already_sent";
  }
  if (item.status === "queued") {
    return "already_queued";
  }
  if (item.status === "dead_letter") {
    return "dead_letter";
  }
  if (item.attemptCount >= policy.maxAttempts) {
    return "max_attempts_exceeded";
  }
  if (
    item.lastAttemptAtMs !== null &&
    policy.resendCooldownMs > 0 &&
    nowMs - item.lastAttemptAtMs < policy.resendCooldownMs
  ) {
    return "in_cooldown";
  }
  return null;
}

export function isRetryEligible(
  item: NotificationQueueItem,
  policy: NotificationRetryPolicy,
  nowMs: number,
): boolean {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    return false;
  }
  return getRetryIneligibilityReason(item, policy, nowMs) === null;
}

export function filterNotificationQueueItems(
  items: readonly NotificationQueueItem[],
  filters: NotificationQueueFilters,
): readonly NotificationQueueItem[] {
  const needle = normalizeSearchQuery(filters.search).toLowerCase();
  const filtered: NotificationQueueItem[] = [];
  for (const item of items) {
    if (filters.channel !== "all" && item.channel !== filters.channel) {
      continue;
    }
    if (filters.status !== "all" && item.status !== filters.status) {
      continue;
    }
    if (needle.length > 0) {
      const idMatch = item.id.toLowerCase().includes(needle);
      const dedupeMatch = item.dedupeKey.toLowerCase().includes(needle);
      const channelMatch = item.channel.toLowerCase().includes(needle);
      if (!idMatch && !dedupeMatch && !channelMatch) {
        continue;
      }
    }
    filtered.push(item);
  }
  return freezeDeep(filtered);
}

export function getEligibleNotificationItems(
  items: readonly NotificationQueueItem[],
  policy: NotificationRetryPolicy,
  nowMs: number,
): readonly NotificationQueueItem[] {
  const eligible: NotificationQueueItem[] = [];
  for (const item of items) {
    if (isRetryEligible(item, policy, nowMs)) {
      eligible.push(item);
    }
  }
  return freezeDeep(eligible);
}

function mapIneligibilityToValidation(
  reason: RetryIneligibilityReason,
  itemId: string,
): NotificationRetryValidationIssue {
  switch (reason) {
    case "not_found":
      return {
        code: "item_not_found",
        itemId,
        message: `Notification item "${itemId}" was not found in the queue.`,
      };
    case "already_sent":
      return {
        code: "item_already_sent",
        itemId,
        message: `Notification item "${itemId}" has already been sent.`,
      };
    case "already_queued":
      return {
        code: "item_already_queued",
        itemId,
        message: `Notification item "${itemId}" is already queued for dispatch.`,
      };
    case "dead_letter":
      return {
        code: "item_dead_letter",
        itemId,
        message: `Notification item "${itemId}" is in dead_letter state and cannot be retried.`,
      };
    case "max_attempts_exceeded":
      return {
        code: "item_max_attempts_exceeded",
        itemId,
        message: `Notification item "${itemId}" has reached the maximum retry attempts.`,
      };
    case "in_cooldown":
      return {
        code: "item_in_cooldown",
        itemId,
        message: `Notification item "${itemId}" is still within the resend cooldown window.`,
      };
  }
}

export function validateNotificationRetryBatch(
  state: NotificationDispatchQueueState,
  nowMs: number,
): NotificationRetryValidationResult {
  const issues: NotificationRetryValidationIssue[] = [];
  const eligibleIds: string[] = [];
  const blockedIds: string[] = [];

  if (!Number.isFinite(nowMs) || nowMs < 0) {
    issues.push({
      code: "invalid_timestamp",
      itemId: null,
      message: "Current timestamp must be a non-negative finite number.",
    });
  }

  if (state.dispatchStatus === "submitting") {
    issues.push({
      code: "dispatch_in_progress",
      itemId: null,
      message: "A batch retry request is already submitting.",
    });
  }

  const normalizedReason = normalizeRetryReason(state.retryReason);
  if (normalizedReason.length < MIN_RETRY_REASON_LENGTH) {
    issues.push({
      code: "reason_too_short",
      itemId: null,
      message: `Retry reason must be at least ${MIN_RETRY_REASON_LENGTH} characters.`,
    });
  } else if (normalizedReason.length > MAX_RETRY_REASON_LENGTH) {
    issues.push({
      code: "reason_too_long",
      itemId: null,
      message: `Retry reason must be at most ${MAX_RETRY_REASON_LENGTH} characters.`,
    });
  }

  if (state.selectedIds.length === 0) {
    issues.push({
      code: "empty_selection",
      itemId: null,
      message: "Select at least one failed notification to retry.",
    });
  } else if (state.selectedIds.length > state.policy.maxBatchRetry) {
    issues.push({
      code: "batch_limit_exceeded",
      itemId: null,
      message: `Batch retry selection exceeds limit of ${state.policy.maxBatchRetry}.`,
    });
  }

  const byId = new Map<string, NotificationQueueItem>();
  for (const item of state.items) {
    byId.set(item.id, item);
  }

  const seenDedupeKeys = new Set<string>();
  const safeNow = Number.isFinite(nowMs) && nowMs >= 0 ? nowMs : 0;

  for (const id of state.selectedIds) {
    const item = byId.get(id);
    if (item === undefined) {
      blockedIds.push(id);
      issues.push(mapIneligibilityToValidation("not_found", id));
      continue;
    }

    const ineligibility = getRetryIneligibilityReason(
      item,
      state.policy,
      safeNow,
    );
    if (ineligibility !== null) {
      blockedIds.push(id);
      issues.push(mapIneligibilityToValidation(ineligibility, id));
      continue;
    }

    if (item.dedupeKey.length > 0 && seenDedupeKeys.has(item.dedupeKey)) {
      blockedIds.push(id);
      issues.push({
        code: "duplicate_dedupe_key",
        itemId: id,
        message: `Duplicate dedupe key "${item.dedupeKey}" in batch selection.`,
      });
      continue;
    }

    if (item.dedupeKey.length > 0) {
      seenDedupeKeys.add(item.dedupeKey);
    }
    eligibleIds.push(id);
  }

  return freezeDeep({
    ok: issues.length === 0,
    issues,
    eligibleIds,
    blockedIds,
  });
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

export function buildNotificationRetryPayload(
  state: NotificationDispatchQueueState,
  nowMs: number,
): NotificationRetryPayload | null {
  const validation = validateNotificationRetryBatch(state, nowMs);
  if (!validation.ok) {
    return null;
  }

  const byId = new Map<string, NotificationQueueItem>();
  for (const item of state.items) {
    byId.set(item.id, item);
  }

  const payloadItems: NotificationRetryPayloadItem[] = [];
  for (const id of validation.eligibleIds) {
    const item = byId.get(id);
    if (item === undefined) {
      continue;
    }
    payloadItems.push({
      id: item.id,
      channel: item.channel,
      dedupeKey: item.dedupeKey,
      nextAttempt: item.attemptCount + 1,
    });
  }

  payloadItems.sort((a, b) => compareStrings(a.id, b.id));

  return freezeDeep({
    version: 1 as const,
    requestedAtMs: Math.floor(nowMs),
    reason: normalizeRetryReason(state.retryReason),
    items: payloadItems,
  });
}

export function serializeNotificationRetryPayload(
  payload: NotificationRetryPayload,
): string {
  const orderedItems = [...payload.items]
    .sort((a, b) => compareStrings(a.id, b.id))
    .map((item) => ({
      id: item.id,
      channel: item.channel,
      dedupeKey: item.dedupeKey,
      nextAttempt: item.nextAttempt,
    }));

  return JSON.stringify({
    version: payload.version,
    requestedAtMs: payload.requestedAtMs,
    reason: payload.reason,
    items: orderedItems,
  });
}

export function selectNotificationDispatchQueueSummary(
  state: NotificationDispatchQueueState,
  nowMs: number,
): NotificationDispatchQueueSummary {
  const filteredItems = filterNotificationQueueItems(state.items, state.filters);
  const byChannel: Record<NotificationChannel, number> = {
    discord_dm: 0,
    discord_channel: 0,
    email: 0,
  };
  const byStatus: Record<NotificationDeliveryStatus, number> = {
    queued: 0,
    sent: 0,
    failed: 0,
    dead_letter: 0,
  };

  let eligible = 0;
  let inCooldown = 0;
  let exhaustedAttempts = 0;

  for (const item of state.items) {
    byChannel[item.channel] += 1;
    byStatus[item.status] += 1;

    const reason = getRetryIneligibilityReason(item, state.policy, nowMs);
    if (reason === null && Number.isFinite(nowMs) && nowMs >= 0) {
      eligible += 1;
    } else if (reason === "in_cooldown") {
      inCooldown += 1;
    } else if (reason === "max_attempts_exceeded") {
      exhaustedAttempts += 1;
    }
  }

  const validation = validateNotificationRetryBatch(state, nowMs);

  return freezeDeep({
    total: state.items.length,
    filtered: filteredItems.length,
    selected: state.selectedIds.length,
    eligible,
    inCooldown,
    exhaustedAttempts,
    byChannel,
    byStatus,
    canSubmit: validation.ok,
  });
}

function outcomeToDeliveryStatus(
  outcome: NotificationDispatchOutcome,
  fallback: NotificationDeliveryStatus,
): NotificationDeliveryStatus {
  switch (outcome) {
    case "requeued":
      return "queued";
    case "sent":
      return "sent";
    case "failed":
      return "failed";
    case "dead_letter":
      return "dead_letter";
    case "skipped":
      return fallback;
  }
}

export function reduceNotificationDispatchQueueState(
  state: NotificationDispatchQueueState,
  action: NotificationDispatchQueueAction,
): NotificationDispatchQueueState {
  switch (action.type) {
    case "SET_CHANNEL_FILTER": {
      const channel = isNotificationChannelFilter(action.channel)
        ? action.channel
        : state.filters.channel;
      if (channel === state.filters.channel) {
        return freezeDeep(state);
      }
      return freezeDeep({
        ...state,
        filters: {
          ...state.filters,
          channel,
        },
      });
    }

    case "SET_STATUS_FILTER": {
      const status = isNotificationStatusFilter(action.status)
        ? action.status
        : state.filters.status;
      if (status === state.filters.status) {
        return freezeDeep(state);
      }
      return freezeDeep({
        ...state,
        filters: {
          ...state.filters,
          status,
        },
      });
    }

    case "SET_SEARCH_FILTER": {
      const search = normalizeSearchQuery(action.search);
      if (search === state.filters.search) {
        return freezeDeep(state);
      }
      return freezeDeep({
        ...state,
        filters: {
          ...state.filters,
          search,
        },
      });
    }

    case "RESET_FILTERS": {
      if (
        state.filters.channel === "all" &&
        state.filters.status === "all" &&
        state.filters.search === ""
      ) {
        return freezeDeep(state);
      }
      return freezeDeep({
        ...state,
        filters: {
          channel: "all",
          status: "all",
          search: "",
        },
      });
    }

    case "TOGGLE_ITEM_SELECTION": {
      if (state.dispatchStatus === "submitting") {
        return freezeDeep(state);
      }
      const targetId = action.itemId.trim();
      if (targetId.length === 0) {
        return freezeDeep(state);
      }
      if (state.selectedIds.includes(targetId)) {
        return freezeDeep({
          ...state,
          selectedIds: state.selectedIds.filter((id) => id !== targetId),
        });
      }
      if (state.selectedIds.length >= state.policy.maxBatchRetry) {
        return freezeDeep(state);
      }
      const item = state.items.find((entry) => entry.id === targetId);
      if (item === undefined) {
        return freezeDeep(state);
      }
      if (!isRetryEligible(item, state.policy, action.nowMs)) {
        return freezeDeep(state);
      }
      return freezeDeep({
        ...state,
        selectedIds: [...state.selectedIds, targetId],
      });
    }

    case "SELECT_ELIGIBLE_VISIBLE": {
      if (state.dispatchStatus === "submitting") {
        return freezeDeep(state);
      }
      const visible = filterNotificationQueueItems(state.items, state.filters);
      const selected: string[] = [];
      for (const item of visible) {
        if (selected.length >= state.policy.maxBatchRetry) {
          break;
        }
        if (isRetryEligible(item, state.policy, action.nowMs)) {
          selected.push(item.id);
        }
      }
      return freezeDeep({
        ...state,
        selectedIds: selected,
      });
    }

    case "CLEAR_SELECTION": {
      if (state.selectedIds.length === 0) {
        return freezeDeep(state);
      }
      return freezeDeep({
        ...state,
        selectedIds: [],
      });
    }

    case "SET_RETRY_REASON": {
      if (state.dispatchStatus === "submitting") {
        return freezeDeep(state);
      }
      return freezeDeep({
        ...state,
        retryReason: action.reason,
      });
    }

    case "REPLACE_ITEMS": {
      const items = dedupeItemsById(action.items);
      const byId = new Map<string, NotificationQueueItem>(
        items.map((item) => [item.id, item]),
      );
      const nextSelected: string[] = [];
      for (const id of state.selectedIds) {
        const item = byId.get(id);
        if (item === undefined) {
          continue;
        }
        if (
          action.nowMs !== undefined &&
          !isRetryEligible(item, state.policy, action.nowMs)
        ) {
          continue;
        }
        if (nextSelected.length < state.policy.maxBatchRetry) {
          nextSelected.push(id);
        }
      }
      return freezeDeep({
        ...state,
        items,
        selectedIds: nextSelected,
      });
    }

    case "SUBMIT_BATCH_RETRY": {
      const validation = validateNotificationRetryBatch(state, action.nowMs);
      if (!validation.ok) {
        const firstMessage =
          validation.issues[0]?.message ?? "Invalid retry batch.";
        return freezeDeep({
          ...state,
          dispatchStatus: "error",
          lastError: firstMessage,
        });
      }
      const batchIds = [...validation.eligibleIds].sort(compareStrings);
      return freezeDeep({
        ...state,
        dispatchStatus: "submitting",
        lastError: null,
        lastBatchIds: batchIds,
      });
    }

    case "RECONCILE_DISPATCH_RESULT": {
      const entryById = new Map<string, NotificationDispatchResultEntry>();
      for (const entry of action.result.results) {
        const id = entry.id.trim();
        if (id.length === 0) {
          continue;
        }
        entryById.set(id, entry);
      }

      const reconciledAtMs =
        Number.isFinite(action.reconciledAtMs) && action.reconciledAtMs >= 0
          ? Math.floor(action.reconciledAtMs)
          : state.lastReconciledAtMs;

      let failedCount = 0;
      const nextItems = state.items.map((item) => {
        const entry = entryById.get(item.id);
        if (entry === undefined) {
          return item;
        }
        const nextStatus = outcomeToDeliveryStatus(entry.outcome, item.status);
        const nextAttemptCount =
          typeof entry.attemptCount === "number" &&
          Number.isFinite(entry.attemptCount) &&
          entry.attemptCount >= 0
            ? Math.floor(entry.attemptCount)
            : entry.outcome === "skipped"
              ? item.attemptCount
              : item.attemptCount + 1;
        const nextLastAttemptAtMs =
          entry.attemptedAtMs !== undefined
            ? entry.attemptedAtMs === null
              ? null
              : Number.isFinite(entry.attemptedAtMs) && entry.attemptedAtMs >= 0
                ? Math.floor(entry.attemptedAtMs)
                : item.lastAttemptAtMs
            : entry.outcome === "skipped"
              ? item.lastAttemptAtMs
              : reconciledAtMs;

        if (entry.outcome === "failed" || entry.outcome === "dead_letter") {
          failedCount += 1;
        }

        return {
          ...item,
          status: nextStatus,
          attemptCount: nextAttemptCount,
          lastAttemptAtMs: nextLastAttemptAtMs,
        };
      });

      const resolvedError =
        typeof action.result.error === "string" &&
        action.result.error.trim().length > 0
          ? action.result.error.trim()
          : failedCount > 0
            ? `${failedCount} notification retry item(s) failed to dispatch.`
            : null;

      const hasFailure =
        failedCount > 0 ||
        (typeof action.result.error === "string" &&
          action.result.error.trim().length > 0);

      const nextSelected = state.selectedIds.filter((id) => {
        const entry = entryById.get(id);
        if (entry === undefined) {
          return true;
        }
        return entry.outcome === "failed";
      });

      return freezeDeep({
        ...state,
        items: nextItems,
        selectedIds: nextSelected,
        dispatchStatus: hasFailure ? "error" : "success",
        lastError: resolvedError,
        lastReconciledAtMs: reconciledAtMs,
      });
    }

    case "FAIL_DISPATCH": {
      const error =
        action.error.trim().length > 0
          ? action.error.trim()
          : "Batch retry dispatch failed.";
      return freezeDeep({
        ...state,
        dispatchStatus: "error",
        lastError: error,
      });
    }

    case "RESET_DISPATCH_STATUS": {
      return freezeDeep({
        ...state,
        dispatchStatus: "idle",
        lastError: null,
      });
    }
  }
}
