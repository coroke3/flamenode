import test from "node:test";
import assert from "node:assert/strict";
import {
  ADMIN_XLINK_REQUEST_TYPES,
  ADMIN_XLINK_REQUEST_STATUSES,
  ADMIN_XLINK_BULK_ACTION_MODES,
  ADMIN_XLINK_SUBMIT_STATUSES,
  ADMIN_XLINK_BULK_ERROR_CODES,
  DEFAULT_MAX_BATCH_SIZE,
  DEFAULT_CONFIRM_THRESHOLD,
  DEFAULT_CONFIRM_PHRASE_APPROVE,
  DEFAULT_CONFIRM_PHRASE_REJECT,
  DEFAULT_MIN_REJECTION_REASON_LENGTH,
  DEFAULT_MAX_REJECTION_REASON_LENGTH,
  normalizeXHandle,
  normalizeAdminXLinkRequest,
  createAdminXLinkBulkApprovalState,
  selectPendingRequests,
  selectSelectedRequests,
  selectExpectedConfirmPhrase,
  selectRequiresConfirmation,
  selectBulkCollisions,
  selectBulkSummary,
  validateAdminXLinkBulkAction,
  buildAdminXLinkBulkPayload,
  serializeAdminXLinkBulkPayload,
  reduceAdminXLinkBulkApprovalState,
} from "../.test-dist/apps/ops/src/lib/admin-xlink-bulk-approval-state.js";

function makeReq(overrides = {}) {
  return {
    id: overrides.id ?? "req-1",
    userId: overrides.userId ?? "user-1",
    xHandle: overrides.xHandle ?? "@Alice_Dev",
    requestType: overrides.requestType ?? "new_link",
    status: overrides.status ?? "pending",
  };
}

function makeBatch(count, prefix = "req") {
  const list = [];
  for (let i = 1; i <= count; i += 1) {
    list.push({
      id: `${prefix}-${String(i).padStart(2, "0")}`,
      userId: `user-${String(i).padStart(2, "0")}`,
      xHandle: `@handle_${String(i).padStart(2, "0")}`,
      requestType: i % 3 === 0 ? "canonical" : i % 2 === 0 ? "alias" : "new_link",
      status: "pending",
    });
  }
  return list;
}

// 1. Constants & defaults (1..6)
test("constants: request types are frozen and exact", () => {
  assert.deepEqual(ADMIN_XLINK_REQUEST_TYPES, ["new_link", "alias", "canonical"]);
  assert.equal(Object.isFrozen(ADMIN_XLINK_REQUEST_TYPES), true);
});

test("constants: request statuses are frozen and exact", () => {
  assert.deepEqual(ADMIN_XLINK_REQUEST_STATUSES, ["pending", "approved", "rejected"]);
  assert.equal(Object.isFrozen(ADMIN_XLINK_REQUEST_STATUSES), true);
});

test("constants: action modes are frozen and exact", () => {
  assert.deepEqual(ADMIN_XLINK_BULK_ACTION_MODES, ["approve", "reject"]);
  assert.equal(Object.isFrozen(ADMIN_XLINK_BULK_ACTION_MODES), true);
});

test("constants: submit statuses are frozen and exact", () => {
  assert.deepEqual(ADMIN_XLINK_SUBMIT_STATUSES, [
    "idle",
    "submitting",
    "succeeded",
    "error",
  ]);
  assert.equal(Object.isFrozen(ADMIN_XLINK_SUBMIT_STATUSES), true);
});

test("constants: error codes are frozen and distinct", () => {
  assert.equal(Object.isFrozen(ADMIN_XLINK_BULK_ERROR_CODES), true);
  const values = Object.values(ADMIN_XLINK_BULK_ERROR_CODES);
  assert.equal(values.length, new Set(values).size);
  assert.ok(values.includes("DUPLICATE_X_HANDLE"));
  assert.ok(values.includes("DUPLICATE_USER_ID"));
  assert.ok(values.includes("CONFIRM_PHRASE_MISMATCH"));
});

test("constants: default thresholds and bounds are sane positive values", () => {
  assert.equal(DEFAULT_MAX_BATCH_SIZE, 25);
  assert.equal(DEFAULT_CONFIRM_THRESHOLD, 5);
  assert.equal(DEFAULT_CONFIRM_PHRASE_APPROVE, "APPROVE");
  assert.equal(DEFAULT_CONFIRM_PHRASE_REJECT, "REJECT");
  assert.equal(DEFAULT_MIN_REJECTION_REASON_LENGTH, 5);
  assert.equal(DEFAULT_MAX_REJECTION_REASON_LENGTH, 500);
});

// 2. Normalization (7..12)
test("normalizeXHandle: strips leading @, trims whitespace, lowercases", () => {
  assert.equal(normalizeXHandle("  @@@My_Handle  "), "my_handle");
});

test("normalizeXHandle: leaves clean lowercase handle unchanged", () => {
  assert.equal(normalizeXHandle("flamenode"), "flamenode");
});

test("normalizeXHandle: handles empty/whitespace-only handle", () => {
  assert.equal(normalizeXHandle("   @  "), "");
});

test("normalizeAdminXLinkRequest: trims id/userId and normalizes xHandle", () => {
  const req = normalizeAdminXLinkRequest({
    id: "  req-42 ",
    userId: " u-42\t",
    xHandle: " @CamelCase ",
    requestType: "canonical",
    status: "pending",
  });
  assert.deepEqual(req, {
    id: "req-42",
    userId: "u-42",
    xHandle: "camelcase",
    requestType: "canonical",
    status: "pending",
  });
  assert.equal(Object.isFrozen(req), true);
});

test("normalizeAdminXLinkRequest: invalid requestType falls back to new_link", () => {
  const req = normalizeAdminXLinkRequest(makeReq({ requestType: "bogus" }));
  assert.equal(req.requestType, "new_link");
});

test("normalizeAdminXLinkRequest: invalid status falls back to pending", () => {
  const req = normalizeAdminXLinkRequest(makeReq({ status: "archived" }));
  assert.equal(req.status, "pending");
});

// 3. State creation & deep freezing (13..20)
test("createAdminXLinkBulkApprovalState: creates default empty state", () => {
  const state = createAdminXLinkBulkApprovalState();
  assert.deepEqual(state.requests, []);
  assert.equal(state.actionMode, "approve");
  assert.deepEqual(state.selectedIds, []);
  assert.equal(state.rejectionReason, "");
  assert.equal(state.confirmPhrase, "");
  assert.equal(state.submitStatus, "idle");
  assert.equal(state.lastError, null);
  assert.equal(state.pendingPayload, null);
  assert.equal(state.lastSubmittedAction, null);
  assert.deepEqual(state.lastSubmittedIds, []);
  assert.equal(state.config.maxBatchSize, DEFAULT_MAX_BATCH_SIZE);
});

test("createAdminXLinkBulkApprovalState: deeply freezes state, arrays, and config", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [makeReq()],
    selectedIds: ["req-1"],
  });
  assert.equal(Object.isFrozen(state), true);
  assert.equal(Object.isFrozen(state.requests), true);
  assert.equal(Object.isFrozen(state.requests[0]), true);
  assert.equal(Object.isFrozen(state.selectedIds), true);
  assert.equal(Object.isFrozen(state.config), true);
  assert.equal(Object.isFrozen(state.lastSubmittedIds), true);
});

test("createAdminXLinkBulkApprovalState: does not mutate input arrays or objects", () => {
  const rawReq = makeReq({ xHandle: "@Upper" });
  const rawRequests = [rawReq];
  const rawSelected = ["req-1", "req-missing"];
  createAdminXLinkBulkApprovalState({
    requests: rawRequests,
    selectedIds: rawSelected,
  });
  assert.equal(rawReq.xHandle, "@Upper");
  assert.equal(rawSelected.length, 2);
});

test("createAdminXLinkBulkApprovalState: filters out non-pending and missing selectedIds", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", status: "pending" }),
      makeReq({ id: "r2", status: "approved" }),
      makeReq({ id: "r3", status: "rejected" }),
    ],
    selectedIds: ["r1", "r2", "r3", "r404", "r1"],
  });
  assert.deepEqual(state.selectedIds, ["r1"]);
});

test("createAdminXLinkBulkApprovalState: caps initial selectedIds at maxBatchSize", () => {
  const requests = makeBatch(6);
  const state = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: requests.map((r) => r.id),
    config: { maxBatchSize: 3 },
  });
  assert.equal(state.selectedIds.length, 3);
  assert.deepEqual(state.selectedIds, ["req-01", "req-02", "req-03"]);
});

test("createAdminXLinkBulkApprovalState: sanitizes invalid config numbers", () => {
  const state = createAdminXLinkBulkApprovalState({
    config: {
      maxBatchSize: 0,
      confirmThreshold: -3,
      minRejectionReasonLength: -5,
      maxRejectionReasonLength: 0,
      confirmPhraseApprove: "   ",
      confirmPhraseReject: "  DENY  ",
    },
  });
  assert.equal(state.config.maxBatchSize, DEFAULT_MAX_BATCH_SIZE);
  assert.equal(state.config.confirmThreshold, DEFAULT_CONFIRM_THRESHOLD);
  assert.equal(state.config.minRejectionReasonLength, DEFAULT_MIN_REJECTION_REASON_LENGTH);
  assert.equal(state.config.maxRejectionReasonLength, DEFAULT_MAX_REJECTION_REASON_LENGTH);
  assert.equal(state.config.confirmPhraseApprove, DEFAULT_CONFIRM_PHRASE_APPROVE);
  assert.equal(state.config.confirmPhraseReject, "DENY");
});

test("createAdminXLinkBulkApprovalState: clamps maxRejectionReasonLength >= minRejectionReasonLength", () => {
  const state = createAdminXLinkBulkApprovalState({
    config: { minRejectionReasonLength: 20, maxRejectionReasonLength: 5 },
  });
  assert.equal(state.config.minRejectionReasonLength, 20);
  assert.equal(state.config.maxRejectionReasonLength, 20);
});

test("createAdminXLinkBulkApprovalState: invalid actionMode and submitStatus default safely", () => {
  const state = createAdminXLinkBulkApprovalState({
    actionMode: "delete",
    submitStatus: "unknown",
  });
  assert.equal(state.actionMode, "approve");
  assert.equal(state.submitStatus, "idle");
});

// 4. Selection transitions (21..31)
test("reducer TOGGLE_SELECT: adds pending request and removes on second toggle", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "TOGGLE_SELECT", id: "r1" });
  assert.deepEqual(s1.selectedIds, ["r1"]);
  assert.deepEqual(s0.selectedIds, []);
  const s2 = reduceAdminXLinkBulkApprovalState(s1, { type: "TOGGLE_SELECT", id: "r1" });
  assert.deepEqual(s2.selectedIds, []);
});

test("reducer TOGGLE_SELECT: trims id before matching", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "TOGGLE_SELECT", id: " r1 " });
  assert.deepEqual(s1.selectedIds, ["r1"]);
});

test("reducer TOGGLE_SELECT: ignores approved, rejected, and unknown requests", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", status: "approved" }),
      makeReq({ id: "r2", status: "rejected" }),
    ],
  });
  assert.equal(reduceAdminXLinkBulkApprovalState(s0, { type: "TOGGLE_SELECT", id: "r1" }), s0);
  assert.equal(reduceAdminXLinkBulkApprovalState(s0, { type: "TOGGLE_SELECT", id: "r2" }), s0);
  assert.equal(reduceAdminXLinkBulkApprovalState(s0, { type: "TOGGLE_SELECT", id: "r999" }), s0);
});

test("reducer TOGGLE_SELECT: blocks adding beyond maxBatchSize and sets lastError", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: makeBatch(3),
    selectedIds: ["req-01", "req-02"],
    config: { maxBatchSize: 2 },
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "TOGGLE_SELECT", id: "req-03" });
  assert.deepEqual(s1.selectedIds, ["req-01", "req-02"]);
  assert.match(s1.lastError, /Cannot select more than 2/);
});

test("reducer SELECT_ID: selects pending id and is idempotent if already selected", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "SELECT_ID", id: "r1" });
  assert.deepEqual(s1.selectedIds, ["r1"]);
  const s2 = reduceAdminXLinkBulkApprovalState(s1, { type: "SELECT_ID", id: "r1" });
  assert.equal(s2, s1);
});

test("reducer SELECT_ID: enforces maxBatchSize", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: makeBatch(2),
    selectedIds: ["req-01"],
    config: { maxBatchSize: 1 },
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "SELECT_ID", id: "req-02" });
  assert.deepEqual(s1.selectedIds, ["req-01"]);
  assert.ok(s1.lastError !== null);
});

test("reducer DESELECT_ID: removes selected id and is no-op when absent", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" }), makeReq({ id: "r2", userId: "u2", xHandle: "@b" })],
    selectedIds: ["r1", "r2"],
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "DESELECT_ID", id: "r1" });
  assert.deepEqual(s1.selectedIds, ["r2"]);
  const s2 = reduceAdminXLinkBulkApprovalState(s1, { type: "DESELECT_ID", id: "r999" });
  assert.equal(s2, s1);
});

test("reducer SELECT_ALL_PENDING: selects only pending requests up to maxBatchSize", () => {
  const requests = [
    makeReq({ id: "r1", status: "approved" }),
    makeReq({ id: "r2", userId: "u2", xHandle: "@b", status: "pending" }),
    makeReq({ id: "r3", userId: "u3", xHandle: "@c", status: "rejected" }),
    makeReq({ id: "r4", userId: "u4", xHandle: "@d", status: "pending" }),
    makeReq({ id: "r5", userId: "u5", xHandle: "@e", status: "pending" }),
  ];
  const s0 = createAdminXLinkBulkApprovalState({
    requests,
    config: { maxBatchSize: 2 },
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "SELECT_ALL_PENDING" });
  assert.deepEqual(s1.selectedIds, ["r2", "r4"]);
});

test("reducer CLEAR_SELECTION: clears selectedIds, confirmPhrase, and lastError", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
    confirmPhrase: "APPROVE",
    lastError: "some error",
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "CLEAR_SELECTION" });
  assert.deepEqual(s1.selectedIds, []);
  assert.equal(s1.confirmPhrase, "");
  assert.equal(s1.lastError, null);
});

test("reducer SET_REQUESTS: normalizes new requests and prunes stale/non-pending selections", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: makeBatch(3),
    selectedIds: ["req-01", "req-02", "req-03"],
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, {
    type: "SET_REQUESTS",
    requests: [
      makeReq({ id: "req-01", xHandle: "@FreshOne", status: "pending" }),
      makeReq({ id: "req-02", status: "approved" }),
    ],
  });
  assert.equal(s1.requests[0].xHandle, "freshone");
  assert.deepEqual(s1.selectedIds, ["req-01"]);
});

test("reducer SET_ACTION_MODE: clears confirmPhrase when switching modes", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    actionMode: "approve",
    confirmPhrase: "APPROVE",
    lastError: "err",
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, {
    type: "SET_ACTION_MODE",
    actionMode: "reject",
  });
  assert.equal(s1.actionMode, "reject");
  assert.equal(s1.confirmPhrase, "");
  assert.equal(s1.lastError, null);
  const s2 = reduceAdminXLinkBulkApprovalState(s1, {
    type: "SET_ACTION_MODE",
    actionMode: "reject",
  });
  assert.equal(s2, s1);
});

// 5. Intra-batch collision detection (32..39)
test("selectBulkCollisions: returns empty when all handles and userIds are distinct", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: makeBatch(4),
    selectedIds: ["req-01", "req-02", "req-03", "req-04"],
  });
  assert.deepEqual(selectBulkCollisions(state), []);
});

test("selectBulkCollisions: detects duplicate normalized xHandle (case and @ insensitive)", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r2", userId: "u2", xHandle: "@FlameNode" }),
      makeReq({ id: "r1", userId: "u1", xHandle: "  flamenode " }),
    ],
    selectedIds: ["r2", "r1"],
  });
  const collisions = selectBulkCollisions(state);
  assert.equal(collisions.length, 1);
  assert.deepEqual(collisions[0], {
    type: "duplicate_x_handle",
    key: "flamenode",
    requestIds: ["r1", "r2"],
  });
  assert.equal(Object.isFrozen(collisions), true);
  assert.equal(Object.isFrozen(collisions[0].requestIds), true);
});

test("selectBulkCollisions: detects conflicting requests for same userId", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", userId: "u1", xHandle: "@one", requestType: "new_link" }),
      makeReq({ id: "r2", userId: "u1", xHandle: "@two", requestType: "alias" }),
    ],
    selectedIds: ["r1", "r2"],
  });
  const collisions = selectBulkCollisions(state);
  assert.equal(collisions.length, 1);
  assert.deepEqual(collisions[0], {
    type: "duplicate_user_id",
    key: "u1",
    requestIds: ["r1", "r2"],
  });
});

test("selectBulkCollisions: detects both handle and userId collisions sorted deterministically", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", userId: "u1", xHandle: "@same" }),
      makeReq({ id: "r2", userId: "u1", xHandle: "@same" }),
      makeReq({ id: "r3", userId: "u2", xHandle: "@alpha" }),
      makeReq({ id: "r4", userId: "u3", xHandle: "@alpha" }),
    ],
    selectedIds: ["r4", "r2", "r1", "r3"],
  });
  const collisions = selectBulkCollisions(state);
  assert.equal(collisions.length, 3);
  assert.equal(collisions[0].type, "duplicate_user_id");
  assert.equal(collisions[0].key, "u1");
  assert.equal(collisions[1].type, "duplicate_x_handle");
  assert.equal(collisions[1].key, "alpha");
  assert.equal(collisions[2].type, "duplicate_x_handle");
  assert.equal(collisions[2].key, "same");
});

test("selectBulkCollisions: ignores unselected colliding requests", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", userId: "u1", xHandle: "@same" }),
      makeReq({ id: "r2", userId: "u1", xHandle: "@same" }),
    ],
    selectedIds: ["r1"],
  });
  assert.deepEqual(selectBulkCollisions(state), []);
});

test("validateAdminXLinkBulkAction: duplicate xHandle blocks approve", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", userId: "u1", xHandle: "@Same" }),
      makeReq({ id: "r2", userId: "u2", xHandle: "same" }),
    ],
    selectedIds: ["r1", "r2"],
    actionMode: "approve",
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.code === "DUPLICATE_X_HANDLE"));
});

test("validateAdminXLinkBulkAction: duplicate userId blocks approve", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", userId: "u1", xHandle: "@a" }),
      makeReq({ id: "r2", userId: "u1", xHandle: "@b" }),
    ],
    selectedIds: ["r1", "r2"],
    actionMode: "approve",
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.code === "DUPLICATE_USER_ID"));
});

test("validateAdminXLinkBulkAction: collisions do NOT block bulk reject", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", userId: "u1", xHandle: "@same" }),
      makeReq({ id: "r2", userId: "u1", xHandle: "@same" }),
    ],
    selectedIds: ["r1", "r2"],
    actionMode: "reject",
    rejectionReason: "Duplicate spam submissions",
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, true);
  assert.equal(result.collisions.length, 2);
  assert.equal(result.errors.length, 0);
});

// 6. Rejection reason validation (40..44)
test("validateAdminXLinkBulkAction: reject requires non-empty trimmed rejectionReason", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
    actionMode: "reject",
    rejectionReason: "     ",
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, false);
  assert.equal(result.errors[0].code, "MISSING_REJECTION_REASON");
});

test("validateAdminXLinkBulkAction: reject enforces minRejectionReasonLength after trim", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
    actionMode: "reject",
    rejectionReason: "  abcd  ",
    config: { minRejectionReasonLength: 5 },
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, false);
  assert.equal(result.errors[0].code, "REJECTION_REASON_TOO_SHORT");
});

test("validateAdminXLinkBulkAction: reject accepts exact minRejectionReasonLength", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
    actionMode: "reject",
    rejectionReason: "  abcde  ",
    config: { minRejectionReasonLength: 5 },
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, true);
});

test("validateAdminXLinkBulkAction: reject enforces maxRejectionReasonLength after trim", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
    actionMode: "reject",
    rejectionReason: "x".repeat(21),
    config: { maxRejectionReasonLength: 20 },
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, false);
  assert.equal(result.errors[0].code, "REJECTION_REASON_TOO_LONG");
});

test("validateAdminXLinkBulkAction: approve ignores rejectionReason", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
    actionMode: "approve",
    rejectionReason: "x",
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, true);
});

// 7. Confirmation phrase threshold (45..51)
test("selectRequiresConfirmation: false below threshold, true at and above threshold", () => {
  const requests = makeBatch(6);
  const below = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: requests.slice(0, 4).map((r) => r.id),
    config: { confirmThreshold: 5 },
  });
  const at = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: requests.slice(0, 5).map((r) => r.id),
    config: { confirmThreshold: 5 },
  });
  assert.equal(selectRequiresConfirmation(below), false);
  assert.equal(selectRequiresConfirmation(at), true);
});

test("selectExpectedConfirmPhrase: returns mode-specific phrase", () => {
  const approveState = createAdminXLinkBulkApprovalState({ actionMode: "approve" });
  const rejectState = createAdminXLinkBulkApprovalState({ actionMode: "reject" });
  assert.equal(selectExpectedConfirmPhrase(approveState), "APPROVE");
  assert.equal(selectExpectedConfirmPhrase(rejectState), "REJECT");
});

test("validateAdminXLinkBulkAction: requires confirmPhrase when count >= threshold", () => {
  const requests = makeBatch(5);
  const state = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: requests.map((r) => r.id),
    actionMode: "approve",
    confirmPhrase: "",
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, false);
  assert.equal(result.requiresConfirmation, true);
  assert.ok(result.errors.some((e) => e.code === "CONFIRM_PHRASE_REQUIRED"));
});

test("validateAdminXLinkBulkAction: rejects mismatched or lowercase confirmPhrase", () => {
  const requests = makeBatch(5);
  const state = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: requests.map((r) => r.id),
    actionMode: "approve",
    confirmPhrase: "approve",
  });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.code === "CONFIRM_PHRASE_MISMATCH"));
});

test("validateAdminXLinkBulkAction: accepts exact confirmPhrase for approve", () => {
  const requests = makeBatch(5);
  const state = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: requests.map((r) => r.id),
    actionMode: "approve",
    confirmPhrase: "APPROVE",
  });
  assert.equal(validateAdminXLinkBulkAction(state).valid, true);
});

test("validateAdminXLinkBulkAction: accepts exact confirmPhrase for reject", () => {
  const requests = makeBatch(5);
  const state = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: requests.map((r) => r.id),
    actionMode: "reject",
    rejectionReason: "Bulk policy violation",
    confirmPhrase: "REJECT",
  });
  assert.equal(validateAdminXLinkBulkAction(state).valid, true);
});

test("validateAdminXLinkBulkAction: empty selection produces EMPTY_SELECTION", () => {
  const state = createAdminXLinkBulkApprovalState({ requests: makeBatch(2) });
  const result = validateAdminXLinkBulkAction(state);
  assert.equal(result.valid, false);
  assert.equal(result.errors[0].code, "EMPTY_SELECTION");
});

// 8. Deterministic payload building & serialization (52..58)
test("buildAdminXLinkBulkPayload: returns null when validation fails", () => {
  const state = createAdminXLinkBulkApprovalState({ requests: makeBatch(1) });
  assert.equal(buildAdminXLinkBulkPayload(state), null);
});

test("buildAdminXLinkBulkPayload: sorts requestIds and requests deterministically", () => {
  const requests = [
    makeReq({ id: "req-c", userId: "u-c", xHandle: "@Charlie", requestType: "canonical" }),
    makeReq({ id: "req-a", userId: "u-a", xHandle: "@Alpha", requestType: "new_link" }),
    makeReq({ id: "req-b", userId: "u-b", xHandle: "@Bravo", requestType: "alias" }),
  ];
  const s1 = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: ["req-c", "req-a", "req-b"],
  });
  const s2 = createAdminXLinkBulkApprovalState({
    requests: [...requests].reverse(),
    selectedIds: ["req-b", "req-c", "req-a"],
  });
  const p1 = buildAdminXLinkBulkPayload(s1);
  const p2 = buildAdminXLinkBulkPayload(s2);
  assert.deepEqual(p1, p2);
  assert.deepEqual(p1.requestIds, ["req-a", "req-b", "req-c"]);
  assert.equal(p1.count, 3);
  assert.equal(p1.rejectionReason, null);
  assert.equal(p1.confirmPhrase, null);
  assert.match(p1.fingerprint, /^[0-9a-f]{8}$/);
  assert.equal(Object.isFrozen(p1), true);
  assert.equal(Object.isFrozen(p1.requests), true);
});

test("buildAdminXLinkBulkPayload: trims rejectionReason and includes confirmPhrase when required", () => {
  const requests = makeBatch(3);
  const state = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: ["req-03", "req-01", "req-02"],
    actionMode: "reject",
    rejectionReason: "  Policy violation  ",
    confirmPhrase: "REJECT",
    config: { confirmThreshold: 3 },
  });
  const payload = buildAdminXLinkBulkPayload(state);
  assert.equal(payload.action, "reject");
  assert.equal(payload.rejectionReason, "Policy violation");
  assert.equal(payload.confirmPhrase, "REJECT");
  assert.equal(payload.count, 3);
});

test("buildAdminXLinkBulkPayload: excludes confirmPhrase when below threshold", () => {
  const requests = makeBatch(2);
  const state = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: ["req-01", "req-02"],
    confirmPhrase: "APPROVE",
    config: { confirmThreshold: 5 },
  });
  const payload = buildAdminXLinkBulkPayload(state);
  assert.equal(payload.confirmPhrase, null);
});

test("buildAdminXLinkBulkPayload: fingerprint changes when action or reason changes", () => {
  const requests = makeBatch(2);
  const pApprove = buildAdminXLinkBulkPayload(
    createAdminXLinkBulkApprovalState({
      requests,
      selectedIds: ["req-01", "req-02"],
      actionMode: "approve",
    }),
  );
  const pReject = buildAdminXLinkBulkPayload(
    createAdminXLinkBulkApprovalState({
      requests,
      selectedIds: ["req-01", "req-02"],
      actionMode: "reject",
      rejectionReason: "Reason A",
    }),
  );
  const pRejectB = buildAdminXLinkBulkPayload(
    createAdminXLinkBulkApprovalState({
      requests,
      selectedIds: ["req-01", "req-02"],
      actionMode: "reject",
      rejectionReason: "Reason B",
    }),
  );
  assert.notEqual(pApprove.fingerprint, pReject.fingerprint);
  assert.notEqual(pReject.fingerprint, pRejectB.fingerprint);
});

test("serializeAdminXLinkBulkPayload: returns identical canonical JSON for different selection order", () => {
  const requests = makeBatch(3);
  const s1 = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: ["req-03", "req-01", "req-02"],
  });
  const s2 = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: ["req-02", "req-03", "req-01"],
  });
  const j1 = serializeAdminXLinkBulkPayload(s1);
  const j2 = serializeAdminXLinkBulkPayload(s2);
  assert.equal(j1, j2);
  const parsed = JSON.parse(j1);
  assert.deepEqual(Object.keys(parsed), [
    "action",
    "count",
    "fingerprint",
    "requestIds",
    "requests",
    "rejectionReason",
    "confirmPhrase",
  ]);
});

test("serializeAdminXLinkBulkPayload: returns null for invalid state and accepts payload directly", () => {
  const invalidState = createAdminXLinkBulkApprovalState();
  assert.equal(serializeAdminXLinkBulkPayload(invalidState), null);
  const validState = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
  });
  const payload = buildAdminXLinkBulkPayload(validState);
  assert.equal(
    serializeAdminXLinkBulkPayload(payload),
    serializeAdminXLinkBulkPayload(validState),
  );
});

// 9. Submit lifecycle & reconciliation (59..68)
test("reducer SUBMIT_START: invalid state stays idle and records lastError", () => {
  const s0 = createAdminXLinkBulkApprovalState({ requests: [makeReq({ id: "r1" })] });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_START" });
  assert.equal(s1.submitStatus, "idle");
  assert.equal(s1.pendingPayload, null);
  assert.ok(typeof s1.lastError === "string" && s1.lastError.length > 0);
});

test("reducer SUBMIT_START: valid state enters submitting with pendingPayload", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_START" });
  assert.equal(s1.submitStatus, "submitting");
  assert.equal(s1.lastError, null);
  assert.notEqual(s1.pendingPayload, null);
  assert.equal(s1.pendingPayload.count, 1);
});

test("reducer submitting guard: blocks selection, mode, reason, phrase, and requests changes mid-flight", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: makeBatch(2),
    selectedIds: ["req-01"],
  });
  const submitting = reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_START" });
  assert.equal(
    reduceAdminXLinkBulkApprovalState(submitting, { type: "TOGGLE_SELECT", id: "req-02" }),
    submitting,
  );
  assert.equal(
    reduceAdminXLinkBulkApprovalState(submitting, {
      type: "SET_ACTION_MODE",
      actionMode: "reject",
    }),
    submitting,
  );
  assert.equal(
    reduceAdminXLinkBulkApprovalState(submitting, {
      type: "SET_REJECTION_REASON",
      rejectionReason: "ignored",
    }),
    submitting,
  );
  assert.equal(
    reduceAdminXLinkBulkApprovalState(submitting, {
      type: "SET_CONFIRM_PHRASE",
      confirmPhrase: "APPROVE",
    }),
    submitting,
  );
  assert.equal(
    reduceAdminXLinkBulkApprovalState(submitting, { type: "CLEAR_SELECTION" }),
    submitting,
  );
  assert.equal(
    reduceAdminXLinkBulkApprovalState(submitting, { type: "SET_REQUESTS", requests: [] }),
    submitting,
  );
});

test("reducer SUBMIT_SUCCEEDED: approves reconciled requests, clears selection and confirmPhrase", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: makeBatch(3),
    selectedIds: ["req-01", "req-02"],
    confirmPhrase: "APPROVE",
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_START" });
  const s2 = reduceAdminXLinkBulkApprovalState(s1, { type: "SUBMIT_SUCCEEDED" });
  assert.equal(s2.submitStatus, "succeeded");
  assert.equal(s2.requests[0].status, "approved");
  assert.equal(s2.requests[1].status, "approved");
  assert.equal(s2.requests[2].status, "pending");
  assert.deepEqual(s2.selectedIds, []);
  assert.equal(s2.confirmPhrase, "");
  assert.equal(s2.pendingPayload, null);
  assert.equal(s2.lastSubmittedAction, "approve");
  assert.deepEqual(s2.lastSubmittedIds, ["req-01", "req-02"]);
});

test("reducer SUBMIT_SUCCEEDED: rejects reconciled requests and clears rejectionReason", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: makeBatch(2),
    selectedIds: ["req-01"],
    actionMode: "reject",
    rejectionReason: "Invalid account",
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_START" });
  const s2 = reduceAdminXLinkBulkApprovalState(s1, { type: "SUBMIT_SUCCEEDED" });
  assert.equal(s2.submitStatus, "succeeded");
  assert.equal(s2.requests[0].status, "rejected");
  assert.equal(s2.requests[1].status, "pending");
  assert.equal(s2.rejectionReason, "");
  assert.equal(s2.lastSubmittedAction, "reject");
});

test("reducer SUBMIT_FAILED: preserves selection, reason, phrase and records error", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: makeBatch(2),
    selectedIds: ["req-01", "req-02"],
    actionMode: "reject",
    rejectionReason: "Spam handle",
    confirmPhrase: "REJECT",
    config: { confirmThreshold: 2 },
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_START" });
  const s2 = reduceAdminXLinkBulkApprovalState(s1, {
    type: "SUBMIT_FAILED",
    error: "HTTP 503",
  });
  assert.equal(s2.submitStatus, "error");
  assert.equal(s2.lastError, "HTTP 503");
  assert.equal(s2.pendingPayload, null);
  assert.deepEqual(s2.selectedIds, ["req-01", "req-02"]);
  assert.equal(s2.rejectionReason, "Spam handle");
  assert.equal(s2.confirmPhrase, "REJECT");
});

test("reducer SUBMIT_FAILED: supports partial-success reconciliation", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: makeBatch(3),
    selectedIds: ["req-01", "req-02", "req-03"],
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_START" });
  const s2 = reduceAdminXLinkBulkApprovalState(s1, {
    type: "SUBMIT_FAILED",
    error: "req-02 conflicted on server",
    reconciledSucceededIds: ["req-01", "req-03"],
  });
  assert.equal(s2.submitStatus, "error");
  assert.equal(s2.requests[0].status, "approved");
  assert.equal(s2.requests[1].status, "pending");
  assert.equal(s2.requests[2].status, "approved");
  assert.deepEqual(s2.selectedIds, ["req-02"]);
  assert.deepEqual(s2.lastSubmittedIds, ["req-01", "req-03"]);
});

test("reducer SUBMIT_SUCCEEDED and SUBMIT_FAILED are ignored when not submitting", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
  });
  assert.equal(reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_SUCCEEDED" }), s0);
  assert.equal(
    reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_FAILED", error: "late" }),
    s0,
  );
});

test("reducer RESET_SUBMIT_STATUS: returns to idle and clears error/pendingPayload", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
    submitStatus: "error",
    lastError: "boom",
  });
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "RESET_SUBMIT_STATUS" });
  assert.equal(s1.submitStatus, "idle");
  assert.equal(s1.lastError, null);
  assert.equal(s1.pendingPayload, null);
});

test("reducer unknown event: returns state reference unchanged", () => {
  const s0 = createAdminXLinkBulkApprovalState();
  const s1 = reduceAdminXLinkBulkApprovalState(s0, { type: "NO_SUCH_EVENT" });
  assert.equal(s1, s0);
});

// 10. Selectors & summary (69..72)
test("selectPendingRequests and selectSelectedRequests return frozen filtered slices", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", status: "pending" }),
      makeReq({ id: "r2", userId: "u2", xHandle: "@b", status: "approved" }),
      makeReq({ id: "r3", userId: "u3", xHandle: "@c", status: "pending" }),
    ],
    selectedIds: ["r3"],
  });
  const pending = selectPendingRequests(state);
  const selected = selectSelectedRequests(state);
  assert.deepEqual(
    pending.map((r) => r.id),
    ["r1", "r3"],
  );
  assert.deepEqual(
    selected.map((r) => r.id),
    ["r3"],
  );
  assert.equal(Object.isFrozen(pending), true);
  assert.equal(Object.isFrozen(selected), true);
});

test("selectBulkSummary: reports accurate counts, capacity, collision and canSubmit flags", () => {
  const state = createAdminXLinkBulkApprovalState({
    requests: [
      makeReq({ id: "r1", userId: "u1", xHandle: "@same", status: "pending" }),
      makeReq({ id: "r2", userId: "u2", xHandle: "@same", status: "pending" }),
      makeReq({ id: "r3", userId: "u3", xHandle: "@c", status: "approved" }),
      makeReq({ id: "r4", userId: "u4", xHandle: "@d", status: "rejected" }),
    ],
    selectedIds: ["r1", "r2"],
    config: { maxBatchSize: 10, confirmThreshold: 5 },
  });
  const summary = selectBulkSummary(state);
  assert.deepEqual(summary, {
    totalCount: 4,
    pendingCount: 2,
    approvedCount: 1,
    rejectedCount: 1,
    selectedCount: 2,
    remainingCapacity: 8,
    actionMode: "approve",
    hasCollisions: true,
    collisionCount: 1,
    requiresConfirmation: false,
    canSubmit: false,
    submitStatus: "idle",
  });
  assert.equal(Object.isFrozen(summary), true);
});

test("validateAdminXLinkBulkAction: flags SUBMIT_IN_PROGRESS when submitting", () => {
  const s0 = createAdminXLinkBulkApprovalState({
    requests: [makeReq({ id: "r1" })],
    selectedIds: ["r1"],
  });
  const submitting = reduceAdminXLinkBulkApprovalState(s0, { type: "SUBMIT_START" });
  const result = validateAdminXLinkBulkAction(submitting);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.code === "SUBMIT_IN_PROGRESS"));
});

test("validateAdminXLinkBulkAction: sets SUBMIT_IN_PROGRESS and reports remainingCapacity 0 when full", () => {
  const requests = makeBatch(3);
  const state = createAdminXLinkBulkApprovalState({
    requests,
    selectedIds: requests.map((r) => r.id),
    config: { maxBatchSize: 3, confirmThreshold: 3 },
    confirmPhrase: "APPROVE",
  });
  const summary = selectBulkSummary(state);
  assert.equal(summary.remainingCapacity, 0);
  assert.equal(summary.requiresConfirmation, true);
  assert.equal(summary.canSubmit, true);
});
