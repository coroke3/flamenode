import test from "node:test";
import assert from "node:assert/strict";

import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_DELIVERY_STATUSES,
  NOTIFICATION_DISPATCH_STATUSES,
  NOTIFICATION_CHANNEL_FILTERS,
  NOTIFICATION_STATUS_FILTERS,
  DEFAULT_MAX_BATCH_RETRY,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RESEND_COOLDOWN_MS,
  MIN_RETRY_REASON_LENGTH,
  MAX_RETRY_REASON_LENGTH,
  MAX_SEARCH_QUERY_LENGTH,
  normalizeSearchQuery,
  normalizeRetryReason,
  createNotificationDispatchQueueState,
  getRetryIneligibilityReason,
  isRetryEligible,
  filterNotificationQueueItems,
  getEligibleNotificationItems,
  validateNotificationRetryBatch,
  buildNotificationRetryPayload,
  serializeNotificationRetryPayload,
  selectNotificationDispatchQueueSummary,
  reduceNotificationDispatchQueueState,
} from "../.test-dist/apps/ops/src/lib/manage-notification-dispatch-queue-state.js";

const NOW = 1_700_000_000_000;

function makeItem(overrides = {}) {
  return {
    id: "notif-1",
    channel: "discord_dm",
    status: "failed",
    attemptCount: 1,
    lastAttemptAtMs: NOW - 120_000,
    dedupeKey: "dk-notif-1",
    ...overrides,
  };
}

function makeItems(count, overridesFn = () => ({})) {
  const items = [];
  for (let i = 1; i <= count; i += 1) {
    items.push(
      makeItem({
        id: `notif-${String(i).padStart(2, "0")}`,
        dedupeKey: `dk-${String(i).padStart(2, "0")}`,
        ...overridesFn(i),
      }),
    );
  }
  return items;
}

// 1-4: Constants
test("01: NOTIFICATION_CHANNELS contains expected channels", () => {
  assert.deepEqual(NOTIFICATION_CHANNELS, [
    "discord_dm",
    "discord_channel",
    "email",
  ]);
});

test("02: NOTIFICATION_DELIVERY_STATUSES contains expected statuses", () => {
  assert.deepEqual(NOTIFICATION_DELIVERY_STATUSES, [
    "queued",
    "sent",
    "failed",
    "dead_letter",
  ]);
});

test("03: NOTIFICATION_DISPATCH_STATUSES contains expected statuses", () => {
  assert.deepEqual(NOTIFICATION_DISPATCH_STATUSES, [
    "idle",
    "submitting",
    "success",
    "error",
  ]);
});

test("04: filter constants include all plus domain values", () => {
  assert.deepEqual(NOTIFICATION_CHANNEL_FILTERS, [
    "all",
    "discord_dm",
    "discord_channel",
    "email",
  ]);
  assert.deepEqual(NOTIFICATION_STATUS_FILTERS, [
    "all",
    "queued",
    "sent",
    "failed",
    "dead_letter",
  ]);
});

test("05: numeric policy constants have expected defaults", () => {
  assert.equal(DEFAULT_MAX_BATCH_RETRY, 25);
  assert.equal(DEFAULT_MAX_ATTEMPTS, 5);
  assert.equal(DEFAULT_RESEND_COOLDOWN_MS, 60_000);
  assert.equal(MIN_RETRY_REASON_LENGTH, 3);
  assert.equal(MAX_RETRY_REASON_LENGTH, 500);
  assert.equal(MAX_SEARCH_QUERY_LENGTH, 200);
});

// 6-14: Initialization & deep freeze
test("06: createNotificationDispatchQueueState returns default empty state", () => {
  const state = createNotificationDispatchQueueState();
  assert.deepEqual(state.items, []);
  assert.deepEqual(state.filters, {
    channel: "all",
    status: "all",
    search: "",
  });
  assert.deepEqual(state.selectedIds, []);
  assert.equal(state.retryReason, "");
  assert.equal(state.dispatchStatus, "idle");
  assert.equal(state.lastError, null);
  assert.deepEqual(state.lastBatchIds, []);
  assert.equal(state.lastReconciledAtMs, null);
  assert.deepEqual(state.policy, {
    maxBatchRetry: DEFAULT_MAX_BATCH_RETRY,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    resendCooldownMs: DEFAULT_RESEND_COOLDOWN_MS,
  });
});

test("07: initial state is deeply frozen", () => {
  const state = createNotificationDispatchQueueState({
    items: [makeItem()],
    selectedIds: ["notif-1"],
  });
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.items), true);
  assert.equal(Object.isFrozen(state.items[0]), true);
  assert.equal(Object.isFrozen(state.filters), true);
  assert.equal(Object.isFrozen(state.selectedIds), true);
  assert.equal(Object.isFrozen(state.lastBatchIds), true);
  assert.equal(Object.isFrozen(state.policy), true);
});

test("08: createNotificationDispatchQueueState does not mutate input arrays/objects", () => {
  const rawItem = makeItem();
  const rawItems = [rawItem];
  const rawSelected = ["notif-1"];
  const rawFilters = { channel: "email", status: "failed", search: "  dk  " };
  const state = createNotificationDispatchQueueState({
    items: rawItems,
    selectedIds: rawSelected,
    filters: rawFilters,
  });
  assert.notEqual(state.items, rawItems);
  assert.notEqual(state.items[0], rawItem);
  assert.equal(rawFilters.search, "  dk  ");
  rawItems.push(makeItem({ id: "notif-2" }));
  assert.equal(state.items.length, 1);
});

test("09: createNotificationDispatchQueueState deduplicates items by trimmed id", () => {
  const state = createNotificationDispatchQueueState({
    items: [
      makeItem({ id: " a ", dedupeKey: "k1" }),
      makeItem({ id: "a", dedupeKey: "k2" }),
      makeItem({ id: "   ", dedupeKey: "k3" }),
    ],
  });
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].id, "a");
  assert.equal(state.items[0].dedupeKey, "k1");
});

test("10: createNotificationDispatchQueueState clamps policy values", () => {
  const state = createNotificationDispatchQueueState({
    policy: {
      maxBatchRetry: 0,
      maxAttempts: -3,
      resendCooldownMs: -100,
    },
  });
  assert.deepEqual(state.policy, {
    maxBatchRetry: 1,
    maxAttempts: 1,
    resendCooldownMs: 0,
  });
});

test("11: createNotificationDispatchQueueState handles non-finite policy numbers", () => {
  const state = createNotificationDispatchQueueState({
    policy: {
      maxBatchRetry: Number.NaN,
      maxAttempts: Number.POSITIVE_INFINITY,
      resendCooldownMs: Number.NEGATIVE_INFINITY,
    },
  });
  assert.deepEqual(state.policy, {
    maxBatchRetry: DEFAULT_MAX_BATCH_RETRY,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    resendCooldownMs: DEFAULT_RESEND_COOLDOWN_MS,
  });
});

test("12: createNotificationDispatchQueueState drops unknown and duplicate selectedIds and caps by maxBatchRetry", () => {
  const state = createNotificationDispatchQueueState({
    items: makeItems(5),
    selectedIds: ["notif-01", "notif-01", "missing", "notif-02", "notif-03"],
    policy: { maxBatchRetry: 2 },
  });
  assert.deepEqual(state.selectedIds, ["notif-01", "notif-02"]);
});

test("13: createNotificationDispatchQueueState normalizes invalid item fields safely", () => {
  const state = createNotificationDispatchQueueState({
    items: [
      {
        id: " x ",
        channel: "unknown",
        status: "weird",
        attemptCount: -2.7,
        lastAttemptAtMs: -50,
        dedupeKey: "  key  ",
      },
    ],
  });
  assert.deepEqual(state.items[0], {
    id: "x",
    channel: "email",
    status: "failed",
    attemptCount: 0,
    lastAttemptAtMs: null,
    dedupeKey: "key",
  });
});

test("14: normalizeSearchQuery collapses whitespace and truncates at MAX_SEARCH_QUERY_LENGTH", () => {
  assert.equal(normalizeSearchQuery("  foo   bar\tbaz  "), "foo bar baz");
  const long = "a".repeat(MAX_SEARCH_QUERY_LENGTH + 50);
  assert.equal(normalizeSearchQuery(long).length, MAX_SEARCH_QUERY_LENGTH);
});

test("15: normalizeRetryReason trims and collapses whitespace", () => {
  assert.equal(
    normalizeRetryReason("  manual   retry\nrequest  "),
    "manual retry request",
  );
});

// 16-24: Eligibility rules
test("16: failed item past cooldown and under maxAttempts is eligible", () => {
  const item = makeItem({
    status: "failed",
    attemptCount: 2,
    lastAttemptAtMs: NOW - 60_000,
  });
  const policy = {
    maxBatchRetry: 10,
    maxAttempts: 5,
    resendCooldownMs: 60_000,
  };
  assert.equal(getRetryIneligibilityReason(item, policy, NOW), null);
  assert.equal(isRetryEligible(item, policy, NOW), true);
});

test("17: failed item with null lastAttemptAtMs is eligible", () => {
  const item = makeItem({ status: "failed", attemptCount: 0, lastAttemptAtMs: null });
  const policy = createNotificationDispatchQueueState().policy;
  assert.equal(isRetryEligible(item, policy, NOW), true);
});

test("18: sent item is ineligible with already_sent", () => {
  const item = makeItem({ status: "sent" });
  const policy = createNotificationDispatchQueueState().policy;
  assert.equal(getRetryIneligibilityReason(item, policy, NOW), "already_sent");
  assert.equal(isRetryEligible(item, policy, NOW), false);
});

test("19: queued item is ineligible with already_queued", () => {
  const item = makeItem({ status: "queued" });
  const policy = createNotificationDispatchQueueState().policy;
  assert.equal(getRetryIneligibilityReason(item, policy, NOW), "already_queued");
  assert.equal(isRetryEligible(item, policy, NOW), false);
});

test("20: dead_letter item is ineligible with dead_letter", () => {
  const item = makeItem({ status: "dead_letter" });
  const policy = createNotificationDispatchQueueState().policy;
  assert.equal(getRetryIneligibilityReason(item, policy, NOW), "dead_letter");
  assert.equal(isRetryEligible(item, policy, NOW), false);
});

test("21: item at or above maxAttempts is ineligible with max_attempts_exceeded", () => {
  const policy = {
    maxBatchRetry: 10,
    maxAttempts: 3,
    resendCooldownMs: 60_000,
  };
  const atLimit = makeItem({ attemptCount: 3 });
  const overLimit = makeItem({ attemptCount: 5 });
  assert.equal(
    getRetryIneligibilityReason(atLimit, policy, NOW),
    "max_attempts_exceeded",
  );
  assert.equal(
    getRetryIneligibilityReason(overLimit, policy, NOW),
    "max_attempts_exceeded",
  );
});

test("22: item within resend cooldown is ineligible with in_cooldown", () => {
  const policy = {
    maxBatchRetry: 10,
    maxAttempts: 5,
    resendCooldownMs: 60_000,
  };
  const item = makeItem({ lastAttemptAtMs: NOW - 59_999 });
  assert.equal(getRetryIneligibilityReason(item, policy, NOW), "in_cooldown");
  assert.equal(isRetryEligible(item, policy, NOW), false);
});

test("23: resendCooldownMs=0 disables cooldown exclusion", () => {
  const policy = {
    maxBatchRetry: 10,
    maxAttempts: 5,
    resendCooldownMs: 0,
  };
  const item = makeItem({ lastAttemptAtMs: NOW });
  assert.equal(isRetryEligible(item, policy, NOW), true);
});

test("24: isRetryEligible returns false for invalid nowMs", () => {
  const item = makeItem();
  const policy = createNotificationDispatchQueueState().policy;
  assert.equal(isRetryEligible(item, policy, Number.NaN), false);
  assert.equal(isRetryEligible(item, policy, -1), false);
});

// 25-30: Filtering
test("25: filterNotificationQueueItems returns all items when filters are default", () => {
  const items = makeItems(3);
  const res = filterNotificationQueueItems(items, {
    channel: "all",
    status: "all",
    search: "",
  });
  assert.equal(res.length, 3);
  assert.equal(Object.isFrozen(res), true);
});

test("26: filterNotificationQueueItems filters by channel", () => {
  const items = [
    makeItem({ id: "a", channel: "discord_dm" }),
    makeItem({ id: "b", channel: "discord_channel" }),
    makeItem({ id: "c", channel: "email" }),
  ];
  const res = filterNotificationQueueItems(items, {
    channel: "discord_channel",
    status: "all",
    search: "",
  });
  assert.deepEqual(res.map((i) => i.id), ["b"]);
});

test("27: filterNotificationQueueItems filters by status", () => {
  const items = [
    makeItem({ id: "a", status: "queued" }),
    makeItem({ id: "b", status: "sent" }),
    makeItem({ id: "c", status: "failed" }),
    makeItem({ id: "d", status: "dead_letter" }),
  ];
  const res = filterNotificationQueueItems(items, {
    channel: "all",
    status: "dead_letter",
    search: "",
  });
  assert.deepEqual(res.map((i) => i.id), ["d"]);
});

test("28: filterNotificationQueueItems searches id, dedupeKey, and channel case-insensitively", () => {
  const items = [
    makeItem({ id: "Alpha-1", dedupeKey: "k-one", channel: "email" }),
    makeItem({ id: "Beta-2", dedupeKey: "ORDER-99", channel: "discord_dm" }),
    makeItem({ id: "Gamma-3", dedupeKey: "k-three", channel: "discord_channel" }),
  ];
  assert.deepEqual(
    filterNotificationQueueItems(items, {
      channel: "all",
      status: "all",
      search: "  alpha  ",
    }).map((i) => i.id),
    ["Alpha-1"],
  );
  assert.deepEqual(
    filterNotificationQueueItems(items, {
      channel: "all",
      status: "all",
      search: "order-99",
    }).map((i) => i.id),
    ["Beta-2"],
  );
  assert.deepEqual(
    filterNotificationQueueItems(items, {
      channel: "all",
      status: "all",
      search: "DISCORD_CHANNEL",
    }).map((i) => i.id),
    ["Gamma-3"],
  );
});

test("29: filterNotificationQueueItems combines channel, status, and search", () => {
  const items = [
    makeItem({ id: "n1", channel: "email", status: "failed", dedupeKey: "evt-1" }),
    makeItem({ id: "n2", channel: "email", status: "sent", dedupeKey: "evt-1" }),
    makeItem({ id: "n3", channel: "discord_dm", status: "failed", dedupeKey: "evt-1" }),
  ];
  const res = filterNotificationQueueItems(items, {
    channel: "email",
    status: "failed",
    search: "evt-1",
  });
  assert.deepEqual(res.map((i) => i.id), ["n1"]);
});

test("30: getEligibleNotificationItems excludes ineligible items", () => {
  const items = [
    makeItem({ id: "ok", status: "failed", attemptCount: 1, lastAttemptAtMs: NOW - 120_000 }),
    makeItem({ id: "sent", status: "sent" }),
    makeItem({ id: "queued", status: "queued" }),
    makeItem({ id: "dl", status: "dead_letter" }),
    makeItem({ id: "cool", status: "failed", lastAttemptAtMs: NOW - 1_000 }),
    makeItem({ id: "max", status: "failed", attemptCount: 5 }),
  ];
  const policy = createNotificationDispatchQueueState().policy;
  const res = getEligibleNotificationItems(items, policy, NOW);
  assert.deepEqual(res.map((i) => i.id), ["ok"]);
  assert.equal(Object.isFrozen(res), true);
});

// 31-43: Reducer filter & selection transitions
test("31: SET_CHANNEL_FILTER updates channel filter immutably", () => {
  const s0 = createNotificationDispatchQueueState();
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SET_CHANNEL_FILTER",
    channel: "email",
  });
  assert.equal(s0.filters.channel, "all");
  assert.equal(s1.filters.channel, "email");
  assert.equal(Object.isFrozen(s1), true);
});

test("32: SET_CHANNEL_FILTER ignores invalid channel value", () => {
  const s0 = createNotificationDispatchQueueState({ filters: { channel: "email" } });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SET_CHANNEL_FILTER",
    channel: "sms",
  });
  assert.equal(s1.filters.channel, "email");
});

test("33: SET_STATUS_FILTER updates status filter", () => {
  const s0 = createNotificationDispatchQueueState();
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SET_STATUS_FILTER",
    status: "failed",
  });
  assert.equal(s1.filters.status, "failed");
});

test("34: SET_SEARCH_FILTER normalizes search query", () => {
  const s0 = createNotificationDispatchQueueState();
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SET_SEARCH_FILTER",
    search: "  hello   world  ",
  });
  assert.equal(s1.filters.search, "hello world");
});

test("35: RESET_FILTERS resets all filters to defaults", () => {
  const s0 = createNotificationDispatchQueueState({
    filters: { channel: "discord_dm", status: "queued", search: "abc" },
  });
  const s1 = reduceNotificationDispatchQueueState(s0, { type: "RESET_FILTERS" });
  assert.deepEqual(s1.filters, { channel: "all", status: "all", search: "" });
});

test("36: TOGGLE_ITEM_SELECTION selects eligible failed item", () => {
  const s0 = createNotificationDispatchQueueState({ items: [makeItem({ id: "a" })] });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "TOGGLE_ITEM_SELECTION",
    itemId: "a",
    nowMs: NOW,
  });
  assert.deepEqual(s1.selectedIds, ["a"]);
});

test("37: TOGGLE_ITEM_SELECTION unselects already selected item", () => {
  const s0 = createNotificationDispatchQueueState({
    items: [makeItem({ id: "a" })],
    selectedIds: ["a"],
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "TOGGLE_ITEM_SELECTION",
    itemId: "a",
    nowMs: NOW,
  });
  assert.deepEqual(s1.selectedIds, []);
});

test("38: TOGGLE_ITEM_SELECTION refuses sent, queued, dead_letter, cooldown, maxAttempts, and missing items", () => {
  const items = [
    makeItem({ id: "sent", status: "sent" }),
    makeItem({ id: "queued", status: "queued" }),
    makeItem({ id: "dl", status: "dead_letter" }),
    makeItem({ id: "cool", status: "failed", lastAttemptAtMs: NOW - 10_000 }),
    makeItem({ id: "max", status: "failed", attemptCount: 5 }),
  ];
  const s0 = createNotificationDispatchQueueState({ items });
  for (const id of ["sent", "queued", "dl", "cool", "max", "missing", "  "]) {
    const s1 = reduceNotificationDispatchQueueState(s0, {
      type: "TOGGLE_ITEM_SELECTION",
      itemId: id,
      nowMs: NOW,
    });
    assert.deepEqual(s1.selectedIds, [], `should not select ${id}`);
  }
});

test("39: TOGGLE_ITEM_SELECTION enforces maxBatchRetry cap", () => {
  const s0 = createNotificationDispatchQueueState({
    items: makeItems(3),
    selectedIds: ["notif-01", "notif-02"],
    policy: { maxBatchRetry: 2 },
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "TOGGLE_ITEM_SELECTION",
    itemId: "notif-03",
    nowMs: NOW,
  });
  assert.deepEqual(s1.selectedIds, ["notif-01", "notif-02"]);
});

test("40: TOGGLE_ITEM_SELECTION is locked while submitting", () => {
  const s0 = createNotificationDispatchQueueState({
    items: makeItems(2),
    selectedIds: ["notif-01"],
    dispatchStatus: "submitting",
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "TOGGLE_ITEM_SELECTION",
    itemId: "notif-01",
    nowMs: NOW,
  });
  assert.deepEqual(s1.selectedIds, ["notif-01"]);
});

test("41: SELECT_ELIGIBLE_VISIBLE selects only visible eligible items up to maxBatchRetry", () => {
  const items = [
    makeItem({ id: "dm-1", channel: "discord_dm" }),
    makeItem({ id: "dm-2", channel: "discord_dm" }),
    makeItem({ id: "dm-3", channel: "discord_dm" }),
    makeItem({ id: "dm-sent", channel: "discord_dm", status: "sent" }),
    makeItem({ id: "email-1", channel: "email" }),
  ];
  const s0 = createNotificationDispatchQueueState({
    items,
    filters: { channel: "discord_dm" },
    policy: { maxBatchRetry: 2 },
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SELECT_ELIGIBLE_VISIBLE",
    nowMs: NOW,
  });
  assert.deepEqual(s1.selectedIds, ["dm-1", "dm-2"]);
});

test("42: SELECT_ELIGIBLE_VISIBLE is locked while submitting", () => {
  const s0 = createNotificationDispatchQueueState({
    items: makeItems(2),
    selectedIds: ["notif-01"],
    dispatchStatus: "submitting",
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SELECT_ELIGIBLE_VISIBLE",
    nowMs: NOW,
  });
  assert.deepEqual(s1.selectedIds, ["notif-01"]);
});

test("43: CLEAR_SELECTION clears selectedIds", () => {
  const s0 = createNotificationDispatchQueueState({
    items: makeItems(2),
    selectedIds: ["notif-01", "notif-02"],
  });
  const s1 = reduceNotificationDispatchQueueState(s0, { type: "CLEAR_SELECTION" });
  assert.deepEqual(s1.selectedIds, []);
});

// 44-47: Reason & item replacement
test("44: SET_RETRY_REASON updates retryReason", () => {
  const s0 = createNotificationDispatchQueueState();
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SET_RETRY_REASON",
    reason: "Provider outage resolved",
  });
  assert.equal(s1.retryReason, "Provider outage resolved");
});

test("45: SET_RETRY_REASON is locked while submitting", () => {
  const s0 = createNotificationDispatchQueueState({
    retryReason: "locked",
    dispatchStatus: "submitting",
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SET_RETRY_REASON",
    reason: "new reason",
  });
  assert.equal(s1.retryReason, "locked");
});

test("46: REPLACE_ITEMS drops removed items from selectedIds", () => {
  const s0 = createNotificationDispatchQueueState({
    items: makeItems(3),
    selectedIds: ["notif-01", "notif-02"],
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "REPLACE_ITEMS",
    items: [makeItem({ id: "notif-02" }), makeItem({ id: "notif-03" })],
  });
  assert.deepEqual(s1.selectedIds, ["notif-02"]);
  assert.deepEqual(s1.items.map((i) => i.id), ["notif-02", "notif-03"]);
});

test("47: REPLACE_ITEMS with nowMs prunes newly ineligible items from selection", () => {
  const s0 = createNotificationDispatchQueueState({
    items: makeItems(2),
    selectedIds: ["notif-01", "notif-02"],
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "REPLACE_ITEMS",
    items: [
      makeItem({ id: "notif-01", status: "sent" }),
      makeItem({ id: "notif-02", status: "failed" }),
    ],
    nowMs: NOW,
  });
  assert.deepEqual(s1.selectedIds, ["notif-02"]);
});

// 48-56: Validation
test("48: validateNotificationRetryBatch passes for valid batch", () => {
  const state = createNotificationDispatchQueueState({
    items: makeItems(2),
    selectedIds: ["notif-01", "notif-02"],
    retryReason: "Manual retry after webhook fix",
  });
  const res = validateNotificationRetryBatch(state, NOW);
  assert.equal(res.ok, true);
  assert.deepEqual(res.issues, []);
  assert.deepEqual(res.eligibleIds, ["notif-01", "notif-02"]);
  assert.deepEqual(res.blockedIds, []);
  assert.equal(Object.isFrozen(res), true);
});

test("49: validateNotificationRetryBatch reports empty_selection", () => {
  const state = createNotificationDispatchQueueState({
    items: makeItems(1),
    retryReason: "Valid reason",
  });
  const res = validateNotificationRetryBatch(state, NOW);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === "empty_selection"));
});

test("50: validateNotificationRetryBatch reports reason_too_short", () => {
  const state = createNotificationDispatchQueueState({
    items: makeItems(1),
    selectedIds: ["notif-01"],
    retryReason: "  a ",
  });
  const res = validateNotificationRetryBatch(state, NOW);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === "reason_too_short"));
});

test("51: validateNotificationRetryBatch reports reason_too_long", () => {
  const state = createNotificationDispatchQueueState({
    items: makeItems(1),
    selectedIds: ["notif-01"],
    retryReason: "x".repeat(MAX_RETRY_REASON_LENGTH + 1),
  });
  const res = validateNotificationRetryBatch(state, NOW);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === "reason_too_long"));
});

test("52: validateNotificationRetryBatch reports dispatch_in_progress", () => {
  const state = createNotificationDispatchQueueState({
    items: makeItems(1),
    selectedIds: ["notif-01"],
    retryReason: "Valid reason",
    dispatchStatus: "submitting",
  });
  const res = validateNotificationRetryBatch(state, NOW);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === "dispatch_in_progress"));
});

test("53: validateNotificationRetryBatch reports invalid_timestamp", () => {
  const state = createNotificationDispatchQueueState({
    items: makeItems(1),
    selectedIds: ["notif-01"],
    retryReason: "Valid reason",
  });
  const res = validateNotificationRetryBatch(state, -10);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === "invalid_timestamp"));
});

test("54: validateNotificationRetryBatch reports duplicate_dedupe_key", () => {
  const state = createNotificationDispatchQueueState({
    items: [
      makeItem({ id: "n1", dedupeKey: "same-key" }),
      makeItem({ id: "n2", dedupeKey: "same-key" }),
    ],
    selectedIds: ["n1", "n2"],
    retryReason: "Valid reason",
  });
  const res = validateNotificationRetryBatch(state, NOW);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === "duplicate_dedupe_key" && i.itemId === "n2"));
  assert.deepEqual(res.eligibleIds, ["n1"]);
  assert.deepEqual(res.blockedIds, ["n2"]);
});

test("55: validateNotificationRetryBatch reports item_in_cooldown when time rewinds", () => {
  const state = createNotificationDispatchQueueState({
    items: [makeItem({ id: "n1", lastAttemptAtMs: NOW - 30_000 })],
    selectedIds: ["n1"],
    retryReason: "Valid reason",
  });
  const res = validateNotificationRetryBatch(state, NOW);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === "item_in_cooldown" && i.itemId === "n1"));
});

test("56: validateNotificationRetryBatch allows multiple empty dedupeKey items", () => {
  const state = createNotificationDispatchQueueState({
    items: [
      makeItem({ id: "n1", dedupeKey: "" }),
      makeItem({ id: "n2", dedupeKey: "" }),
    ],
    selectedIds: ["n1", "n2"],
    retryReason: "Valid reason",
  });
  const res = validateNotificationRetryBatch(state, NOW);
  assert.equal(res.ok, true);
  assert.deepEqual(res.eligibleIds, ["n1", "n2"]);
});

// 57-60: Payload building & deterministic serialization
test("57: buildNotificationRetryPayload returns null when validation fails", () => {
  const state = createNotificationDispatchQueueState({
    items: makeItems(1),
    selectedIds: [],
    retryReason: "Valid reason",
  });
  assert.equal(buildNotificationRetryPayload(state, NOW), null);
});

test("58: buildNotificationRetryPayload sorts items deterministically by id and increments attemptCount", () => {
  const state = createNotificationDispatchQueueState({
    items: [
      makeItem({ id: "z-item", channel: "email", attemptCount: 2, dedupeKey: "dk-z" }),
      makeItem({ id: "a-item", channel: "discord_dm", attemptCount: 0, dedupeKey: "dk-a" }),
    ],
    selectedIds: ["z-item", "a-item"],
    retryReason: "  retry   after   timeout  ",
  });
  const payload = buildNotificationRetryPayload(state, NOW + 0.9);
  assert.ok(payload !== null);
  assert.equal(Object.isFrozen(payload), true);
  assert.equal(Object.isFrozen(payload.items), true);
  assert.deepEqual(payload, {
    version: 1,
    requestedAtMs: NOW,
    reason: "retry after timeout",
    items: [
      { id: "a-item", channel: "discord_dm", dedupeKey: "dk-a", nextAttempt: 1 },
      { id: "z-item", channel: "email", dedupeKey: "dk-z", nextAttempt: 3 },
    ],
  });
});

test("59: serializeNotificationRetryPayload is deterministic regardless of input item order", () => {
  const p1 = {
    version: 1,
    requestedAtMs: NOW,
    reason: "retry",
    items: [
      { id: "b", channel: "email", dedupeKey: "k-b", nextAttempt: 2 },
      { id: "a", channel: "discord_dm", dedupeKey: "k-a", nextAttempt: 1 },
    ],
  };
  const p2 = {
    version: 1,
    requestedAtMs: NOW,
    reason: "retry",
    items: [
      { id: "a", channel: "discord_dm", dedupeKey: "k-a", nextAttempt: 1 },
      { id: "b", channel: "email", dedupeKey: "k-b", nextAttempt: 2 },
    ],
  };
  assert.equal(
    serializeNotificationRetryPayload(p1),
    serializeNotificationRetryPayload(p2),
  );
  const parsed = JSON.parse(serializeNotificationRetryPayload(p1));
  assert.deepEqual(parsed.items.map((i) => i.id), ["a", "b"]);
});

// 60-66: Dispatch lifecycle & reconciliation
test("60: SUBMIT_BATCH_RETRY sets error state when invalid", () => {
  const s0 = createNotificationDispatchQueueState({
    items: makeItems(1),
    selectedIds: [],
    retryReason: "Valid reason",
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SUBMIT_BATCH_RETRY",
    nowMs: NOW,
  });
  assert.equal(s1.dispatchStatus, "error");
  assert.ok(s1.lastError !== null && s1.lastError.length > 0);
});

test("61: SUBMIT_BATCH_RETRY transitions to submitting and records sorted lastBatchIds", () => {
  const s0 = createNotificationDispatchQueueState({
    items: [
      makeItem({ id: "b", dedupeKey: "dk-b" }),
      makeItem({ id: "a", dedupeKey: "dk-a" }),
    ],
    selectedIds: ["b", "a"],
    retryReason: "Valid retry reason",
    lastError: "previous error",
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "SUBMIT_BATCH_RETRY",
    nowMs: NOW,
  });
  assert.equal(s1.dispatchStatus, "submitting");
  assert.equal(s1.lastError, null);
  assert.deepEqual(s1.lastBatchIds, ["a", "b"]);
});

test("62: RECONCILE_DISPATCH_RESULT handles full success (requeued and sent)", () => {
  const s0 = createNotificationDispatchQueueState({
    items: [
      makeItem({ id: "a", attemptCount: 1, lastAttemptAtMs: NOW - 120_000 }),
      makeItem({ id: "b", attemptCount: 2, lastAttemptAtMs: NOW - 120_000 }),
    ],
    selectedIds: ["a", "b"],
    dispatchStatus: "submitting",
    lastBatchIds: ["a", "b"],
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "RECONCILE_DISPATCH_RESULT",
    reconciledAtMs: NOW,
    result: {
      results: [
        { id: "a", outcome: "requeued" },
        { id: "b", outcome: "sent", attemptCount: 3, attemptedAtMs: NOW + 10 },
      ],
    },
  });
  assert.equal(s1.dispatchStatus, "success");
  assert.equal(s1.lastError, null);
  assert.equal(s1.lastReconciledAtMs, NOW);
  assert.deepEqual(s1.selectedIds, []);
  assert.equal(s1.items[0].status, "queued");
  assert.equal(s1.items[0].attemptCount, 2);
  assert.equal(s1.items[0].lastAttemptAtMs, NOW);
  assert.equal(s1.items[1].status, "sent");
  assert.equal(s1.items[1].attemptCount, 3);
  assert.equal(s1.items[1].lastAttemptAtMs, NOW + 10);
});

test("63: RECONCILE_DISPATCH_RESULT handles partial failure keeping only failed item selected", () => {
  const s0 = createNotificationDispatchQueueState({
    items: [
      makeItem({ id: "a", attemptCount: 1 }),
      makeItem({ id: "b", attemptCount: 1 }),
      makeItem({ id: "c", attemptCount: 4 }),
    ],
    selectedIds: ["a", "b", "c"],
    dispatchStatus: "submitting",
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "RECONCILE_DISPATCH_RESULT",
    reconciledAtMs: NOW,
    result: {
      results: [
        { id: "a", outcome: "requeued" },
        { id: "b", outcome: "failed" },
        { id: "c", outcome: "dead_letter" },
      ],
    },
  });
  assert.equal(s1.dispatchStatus, "error");
  assert.equal(s1.lastError, "2 notification retry item(s) failed to dispatch.");
  assert.deepEqual(s1.selectedIds, ["b"]);
  assert.equal(s1.items[0].status, "queued");
  assert.equal(s1.items[1].status, "failed");
  assert.equal(s1.items[2].status, "dead_letter");
});

test("64: RECONCILE_DISPATCH_RESULT preserves skipped item attemptCount and timestamp", () => {
  const prevTs = NOW - 120_000;
  const s0 = createNotificationDispatchQueueState({
    items: [makeItem({ id: "a", attemptCount: 2, lastAttemptAtMs: prevTs })],
    selectedIds: ["a"],
    dispatchStatus: "submitting",
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "RECONCILE_DISPATCH_RESULT",
    reconciledAtMs: NOW,
    result: {
      results: [{ id: "a", outcome: "skipped" }],
    },
  });
  assert.equal(s1.dispatchStatus, "success");
  assert.deepEqual(s1.selectedIds, []);
  assert.equal(s1.items[0].status, "failed");
  assert.equal(s1.items[0].attemptCount, 2);
  assert.equal(s1.items[0].lastAttemptAtMs, prevTs);
});

test("65: FAIL_DISPATCH sets error status and default fallback message", () => {
  const s0 = createNotificationDispatchQueueState({ dispatchStatus: "submitting" });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "FAIL_DISPATCH",
    error: "  network timeout  ",
  });
  assert.equal(s1.dispatchStatus, "error");
  assert.equal(s1.lastError, "network timeout");

  const s2 = reduceNotificationDispatchQueueState(s0, {
    type: "FAIL_DISPATCH",
    error: "   ",
  });
  assert.equal(s2.lastError, "Batch retry dispatch failed.");
});

test("66: RESET_DISPATCH_STATUS resets status to idle and clears lastError", () => {
  const s0 = createNotificationDispatchQueueState({
    dispatchStatus: "error",
    lastError: "boom",
    selectedIds: ["notif-01"],
    items: makeItems(1),
  });
  const s1 = reduceNotificationDispatchQueueState(s0, {
    type: "RESET_DISPATCH_STATUS",
  });
  assert.equal(s1.dispatchStatus, "idle");
  assert.equal(s1.lastError, null);
  assert.deepEqual(s1.selectedIds, ["notif-01"]);
});

// 67-68: Summary selectors
test("67: selectNotificationDispatchQueueSummary computes accurate counts and breakdowns", () => {
  const items = [
    makeItem({ id: "a", channel: "discord_dm", status: "failed", attemptCount: 1, lastAttemptAtMs: NOW - 120_000 }),
    makeItem({ id: "b", channel: "discord_channel", status: "failed", attemptCount: 1, lastAttemptAtMs: NOW - 10_000 }),
    makeItem({ id: "c", channel: "email", status: "failed", attemptCount: 5, lastAttemptAtMs: NOW - 120_000 }),
    makeItem({ id: "d", channel: "email", status: "sent", attemptCount: 1 }),
    makeItem({ id: "e", channel: "discord_dm", status: "queued", attemptCount: 0, lastAttemptAtMs: null }),
    makeItem({ id: "f", channel: "email", status: "dead_letter", attemptCount: 5 }),
  ];
  const state = createNotificationDispatchQueueState({
    items,
    filters: { channel: "email" },
    selectedIds: ["a"],
    retryReason: "Valid reason",
  });
  const summary = selectNotificationDispatchQueueSummary(state, NOW);
  assert.equal(Object.isFrozen(summary), true);
  assert.equal(summary.total, 6);
  assert.equal(summary.filtered, 3);
  assert.equal(summary.selected, 1);
  assert.equal(summary.eligible, 1);
  assert.equal(summary.inCooldown, 1);
  assert.equal(summary.exhaustedAttempts, 1);
  assert.deepEqual(summary.byChannel, {
    discord_dm: 2,
    discord_channel: 1,
    email: 3,
  });
  assert.deepEqual(summary.byStatus, {
    queued: 1,
    sent: 1,
    failed: 3,
    dead_letter: 1,
  });
  assert.equal(summary.canSubmit, true);
});

test("68: selectNotificationDispatchQueueSummary sets canSubmit false when reason missing", () => {
  const state = createNotificationDispatchQueueState({
    items: makeItems(1),
    selectedIds: ["notif-01"],
    retryReason: "",
  });
  const summary = selectNotificationDispatchQueueSummary(state, NOW);
  assert.equal(summary.canSubmit, false);
});
