import assert from "node:assert/strict";
import test from "node:test";
import { normalizeMemberChapters } from "../src/video/adminMemberSubmission.ts";
import { selectVideoPermissionNotificationTargets } from "../src/video/permissionNotificationTargets.ts";

test("MIG-0650 wave29: normalizeMemberChapters rejects sparse holes and ignores Array.prototype pollution", () => {
  Object.defineProperty(Array.prototype, 0, {
    value: { time: "0:10", label: "forged", note: "" },
    writable: true,
    configurable: true,
  });
  try {
    const sparseChapters = new Array(1);
    const res = normalizeMemberChapters(
      { name: "Alice", x_user_id: "alice", role: "", comment: "", chapters: sparseChapters },
      0,
    );
    assert.equal(res.ok, false);
  } finally {
    delete Array.prototype[0];
  }
});

test("MIG-0650 wave29: normalizeMemberChapters handles non-string time/label/note without throwing", () => {
  const badTime = normalizeMemberChapters(
    { name: "Alice", x_user_id: "alice", role: "Editor", comment: "", chapters: [{ time: 123, label: "", note: "" }] },
    0,
  );
  assert.equal(badTime.ok, false);

  const nonStringMeta = normalizeMemberChapters(
    { name: "Alice", x_user_id: "alice", role: "Editor", comment: "", chapters: [{ time: "1:05", label: 999, note: null }] },
    0,
  );
  assert.equal(nonStringMeta.ok, true);
  assert.deepEqual(nonStringMeta.chapters, [
    { time_seconds: 65, label: "Editor", note: "", order_index: 0 },
  ]);
});

test("MIG-0650 wave29: selectVideoPermissionNotificationTargets ignores sparse/polluted slots and non-string fields", () => {
  Object.defineProperty(Array.prototype, 0, {
    value: { x_user_id: "polluted", auth_user_id: "user-polluted" },
    writable: true,
    configurable: true,
  });
  try {
    const sparse = new Array(2);
    sparse[1] = { x_user_id: "valid_x", auth_user_id: "user-2" };
    const out = selectVideoPermissionNotificationTargets(sparse, "user-1", "vid-1");
    assert.deepEqual(out, [
      {
        recipientUserId: "user-2",
        dedupeKey: "video_edit_permission_granted:vid-1:x:valid_x:user:user-2",
      },
    ]);
  } finally {
    delete Array.prototype[0];
  }

  assert.deepEqual(
    selectVideoPermissionNotificationTargets(
      [
        { x_user_id: null, auth_user_id: "user-2" },
        { x_user_id: "x1", auth_user_id: 42 },
      ],
      "user-1",
      "vid-1",
    ),
    [],
  );
  assert.deepEqual(selectVideoPermissionNotificationTargets(null, "user-1", "vid-1"), []);
  assert.deepEqual(selectVideoPermissionNotificationTargets([], null, null), []);
});
