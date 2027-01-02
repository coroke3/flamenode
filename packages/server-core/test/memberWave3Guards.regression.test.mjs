import assert from "node:assert/strict";
import test from "node:test";
import {
  isValidAdminVideoMemberPathId,
  parseAdminVideoMembersHttpInput,
} from "../../domain/src/video/adminMemberHttpInput.ts";
import { selectVideoPermissionNotificationTargets } from "../../domain/src/video/permissionNotificationTargets.ts";
import {
  chunkRowsByJsonByteSize,
  jsonUtf8ByteLength,
  serializeManagedChapterSnapshotRows,
} from "../src/video/chapterJsonChunking.ts";
import { selectVideoMemberPermissionCarry } from "../src/video/memberPermissionCarry.ts";
import { buildVideoMemberReplacementRows } from "../src/video/memberReplacementRows.ts";

test("MIG-0650 regression: adminMemberHttpInput rejects DEL char, sparse is_collab, and non-plain objects", () => {
  assert.equal(isValidAdminVideoMemberPathId("vid\x7f1"), false);
  const sparse = [];
  sparse[1] = "on";
  assert.equal(parseAdminVideoMembersHttpInput("vid-1", { is_collab: sparse }).ok, false);
  const inherited = Object.create({ is_collab: "on" });
  assert.equal(parseAdminVideoMembersHttpInput("vid-1", inherited).ok, false);
  assert.equal(parseAdminVideoMembersHttpInput("vid-1", { is_collab: "x".repeat(65) }).ok, false);
});

test("MIG-0650 regression: permissionNotificationTargets handles sparse arrays, blank IDs, and trimmed actor matching", () => {
  const sparse = [];
  sparse[1] = { x_user_id: " x1 ", auth_user_id: " u1 " };
  assert.deepEqual(selectVideoPermissionNotificationTargets(sparse, "actor", "v1"), [
    { recipientUserId: "u1", dedupeKey: "video_edit_permission_granted:v1:x:x1:user:u1" },
  ]);
  assert.deepEqual(selectVideoPermissionNotificationTargets([{ x_user_id: "x1", auth_user_id: " u1 " }], "u1", "v1"), []);
  assert.deepEqual(selectVideoPermissionNotificationTargets([{ x_user_id: " ", auth_user_id: "u1" }], "actor", "v1"), []);
  assert.deepEqual(selectVideoPermissionNotificationTargets([{ x_user_id: "x1", auth_user_id: "u1" }], "actor", "   "), []);
});

test("MIG-0650 regression: chapterJsonChunking accounts for null serialization of undefined/sparse rows and rejects unsafe maxBytes", () => {
  assert.equal(jsonUtf8ByteLength(undefined), 4);
  const sparse = new Array(2);
  sparse[1] = [1];
  const serialized = serializeManagedChapterSnapshotRows(sparse, 256);
  assert.deepEqual(serialized, ["[null,[1]]"]);
  assert.deepEqual(JSON.parse(serialized[0]), [null, [1]]);

  const enc = new TextEncoder();
  const rows = [...Array(10).fill(undefined), "a".repeat(240)];
  const chunks = chunkRowsByJsonByteSize(rows, 256);
  assert.equal(chunks.length, 2);
  for (const chunk of chunks) {
    assert.ok(enc.encode(JSON.stringify(chunk)).byteLength <= 256);
  }
  assert.throws(() => chunkRowsByJsonByteSize([1], Number.MAX_SAFE_INTEGER + 1), /video_chapter_json_chunk_limit_invalid/);
});

test("MIG-0650 regression: memberPermissionCarry tolerates sparse arrays and NaN flags deterministically", () => {
  const sparse = [];
  sparse[1] = { id: "m1", x_user_id: "alice", can_edit: Number.NaN, is_public_member: 1 };
  sparse[2] = { id: "m2", x_user_id: "alice", can_edit: 1, is_public_member: 1 };
  const result = selectVideoMemberPermissionCarry(sparse, new Set(["alice"]), (raw) => raw ?? "");
  assert.equal(result.permissionCarryByXId.get("alice")?.id, "m2");
});

test("MIG-0650 regression: memberReplacementRows normalizes existingXIds, whitespace x_user_id fallback, NFKC-before-trim, and blank name fallback", () => {
  const result = buildVideoMemberReplacementRows({
    videoId: "vid-1",
    members: [
      { name: "   ", x_user_id: "@Alice", role: "", comment: "" },
      { name: "\u3099Bob", x_user_id: "", role: "", comment: "" },
    ],
    existingPublic: [
      { id: "row-bob", video_id: "vid-1", name: "\u309BBob", x_user_id: "   ", role: null, comment: null, order_index: 0, can_edit: 1, is_public_member: 1, edit_granted_by_auth_user_id: null, edit_granted_at: null, edit_updated_at: null },
    ],
    permissionCarryByXId: new Map(),
    existingXIds: new Set(["  @ALICE  "]),
    canonicalIdentity: (raw) => (raw ?? "").trim().replace(/^@+/, "").toLowerCase(),
    normalizeXId: (raw) => (raw ?? "").trim().replace(/^@+/, "").toLowerCase(),
    generateMemberId: () => "generated-id",
  });
  assert.deepEqual(result.newXUsers, []);
  assert.equal(result.nextMembers[0]?.name, "@alice");
  assert.equal(result.nextMembers[1]?.id, "row-bob");
});
