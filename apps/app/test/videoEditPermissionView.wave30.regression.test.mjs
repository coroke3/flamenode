import assert from "node:assert/strict";
import test from "node:test";
import {
  formatPermissionBadge,
  formatPermissionGroupBadge,
  formatVideoFieldPermissionReason,
  resolveVideoPermissionGroupState,
} from "../.test-dist/apps/app/src/lib/videoEditPermissionView.js";

test("MIG-0715 wave30: resolveVideoPermissionGroupState handles null rows, sparse holes, prototype pollution, and non-boolean editable", () => {
  Object.defineProperty(Array.prototype, 0, {
    value: { editable: true, source: "admin", reason: "allowed", label: "x" },
    writable: true,
    configurable: true,
  });
  try {
    const sparse = new Array(2);
    sparse[1] = { editable: true, source: "admin", reason: "allowed", label: "x" };
    assert.equal(resolveVideoPermissionGroupState(sparse), "mixed");
  } finally {
    delete Array.prototype[0];
  }

  assert.equal(resolveVideoPermissionGroupState(null), "locked");
  assert.equal(
    resolveVideoPermissionGroupState([
      null,
      { editable: true, source: "admin", reason: "allowed", label: "x" },
    ]),
    "mixed",
  );
  assert.equal(
    resolveVideoPermissionGroupState([
      { editable: "false", source: "none", reason: "not_owner", label: "x" },
    ]),
    "locked",
  );
  assert.deepEqual(formatPermissionGroupBadge(null), { kind: "locked", text: "編集不可" });
});

test("MIG-0715 wave30: formatVideoFieldPermissionReason and formatPermissionBadge guard null/non-object inputs and non-string label", () => {
  assert.equal(formatVideoFieldPermissionReason(null), "");
  assert.equal(
    formatVideoFieldPermissionReason({
      editable: false,
      source: "none",
      reason: "event_permission_denied",
      label: 123,
    }),
    "この操作に必要なイベント運営権限が付与されていません。",
  );
  assert.deepEqual(formatPermissionBadge(null), { kind: "locked", text: "編集不可" });
});
