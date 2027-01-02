import test from "node:test";
import assert from "node:assert/strict";
import { canonicalizeResolvedPermissionIntents } from "../src/video/permissionCanonicalize.ts";
import { loadNotifiableRecipientLinks } from "../src/video/permissionRecipients.ts";
import { preparePermissionNotificationBulkBatch } from "../src/video/permissionNotificationBatch.ts";
import { permissionRebuildTargets } from "../src/video/permissionRebuildTargets.ts";
import { adminVideoMembersRebuildTargets } from "../src/video/adminMemberRebuildTargets.ts";
import { buildVideoMemberManagedChapterRows } from "../src/video/memberChapterRows.ts";
import { buildChapterAuditSummary, managedChapterRowsEqual } from "../src/video/memberChapterAudit.ts";
import { buildAdminVideoMemberMetadataPlan } from "../src/video/adminMemberMetadataPlan.ts";
import { inspectVideoAtomicWritePlanBudget } from "../src/video/videoAtomicBudget.ts";

test("canonicalizeResolvedPermissionIntents rejects sparse arrays and non-string x_user_id", () => {
  const sparse = new Array(1);
  assert.throws(
    () => canonicalizeResolvedPermissionIntents(sparse, new Map()),
    /video_permission_intents_invalid/,
  );
  assert.throws(
    () => canonicalizeResolvedPermissionIntents([{ x_user_id: null, display_name: "a", intent: "on" }], new Map()),
    /video_permission_intents_invalid/,
  );
});

test("loadNotifiableRecipientLinks rejects sparse or blank xids before querying DB", async () => {
  let queried = false;
  const db = { select() { queried = true; throw new Error("should_not_query"); } };
  const sparse = new Array(1);
  await assert.rejects(() => loadNotifiableRecipientLinks(db, sparse), /notification_recipient_invalid_input/);
  await assert.rejects(() => loadNotifiableRecipientLinks(db, ["   "]), /notification_recipient_invalid_input/);
  assert.equal(queried, false);
});

test("preparePermissionNotificationBulkBatch validates now, type, duplicate IDs, __proto__, and surrogate truncation", () => {
  const validInput = {
    recipientUserId: "u1",
    type: "video_edit_permission_granted",
    payload: { videoId: "v1" },
  };
  assert.throws(
    () => preparePermissionNotificationBulkBatch([validInput], () => ({ ok: true }), { now: -1 }),
    /notification_invalid_now/,
  );
  assert.throws(
    () => preparePermissionNotificationBulkBatch([validInput], () => ({ ok: true }), { now: Number.NaN }),
    /notification_invalid_now/,
  );
  assert.throws(
    () => preparePermissionNotificationBulkBatch([{ ...validInput, type: "   " }], () => ({ ok: true })),
    /notification_type_required/,
  );
  assert.throws(
    () => preparePermissionNotificationBulkBatch(
      [validInput, { ...validInput, recipientUserId: "u2" }],
      () => ({ ok: true }),
      { newId: () => "dup-id", now: 100 },
    ),
    /notification_duplicate_id/,
  );
  const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.throws(
    () => preparePermissionNotificationBulkBatch([{ ...validInput, payload: protoPayload }], () => ({ ok: true })),
    /通知 payload が不正です/,
  );
  // 159 ASCII chars + surrogate pair emoji (2 UTF-16 units) -> truncated to 159 without lone high surrogate
  const corr = "a".repeat(159) + "\u{1F680}";
  const batch = preparePermissionNotificationBulkBatch(
    [{ ...validInput, correlationId: corr }],
    () => ({ ok: true }),
    { now: 100 },
  );
  assert.equal(batch.rows[0].correlation_id.length, 159);
  assert.equal(batch.rows[0].correlation_id, "a".repeat(159));
});

test("permissionRebuildTargets and adminVideoMembersRebuildTargets enforce bounds and skip blank/duplicate IDs", () => {
  const tooMany = Array.from({ length: 9 }, (_, i) => `ev-${i}`);
  assert.throws(
    () => permissionRebuildTargets({ hasNewXUsers: false, visibilityStatus: "public", eventIds: tooMany, actorUserId: "u1" }),
    /video_permission_rebuild_target_limit_exceeded/,
  );
  const sparse = ["ev-1", , "  ", "ev-1", " ev-2 "];
  const targets = permissionRebuildTargets({
    hasNewXUsers: false, visibilityStatus: "public", eventIds: sparse, actorUserId: "u1",
  });
  assert.deepEqual(
    targets.filter(t => t.targetType === "event_release").map(t => t.targetId),
    ["ev-1", "ev-2"],
  );
  const adminTargets = adminVideoMembersRebuildTargets({
    videoId: "v1", actorUserId: "u1", publicContentChanged: true, membersPlanChanged: false,
    eventIds: ["ev-1", "  ", "ev-1"], isPublicVideo: true, affectedCreatorIds: new Set(["  "]),
  });
  assert.equal(adminTargets.some(t => t.targetType === "users_index"), false);
  assert.deepEqual(
    adminTargets.filter(t => t.targetType === "event_release").map(t => t.targetId),
    ["ev-1"],
  );
});

test("memberChapterRows and memberChapterAudit tolerate sparse arrays and non-finite chapter_time", () => {
  const sparseMembers = new Array(1);
  assert.deepEqual(
    buildVideoMemberManagedChapterRows({
      videoId: "v1", existingManagedChapters: [], nextMembers: sparseMembers,
    }),
    [],
  );
  const summary = buildChapterAuditSummary("v1", [
    { id: "c1", video_id: "v1", x_user_id: "x1", chapter_time: Number.NaN, chapter_label: "a", note: null, visibility: "public", created_at: 1, updated_at: 1 },
    { id: "c2", video_id: "v1", x_user_id: "x1", chapter_time: 42, chapter_label: "b", note: "n", visibility: "public", created_at: 1, updated_at: 1 },
  ]);
  assert.equal(summary.min_time, 42);
  assert.equal(summary.max_time, 42);
  assert.equal(summary.note_count, 1);

  const left = [{ id: "a", video_id: "v1", x_user_id: "x1", chapter_time: 10, chapter_label: "L", note: null, visibility: "public", created_at: 1, updated_at: 1 }];
  const right = [{ id: "あ", video_id: "v1", x_user_id: "x1", chapter_time: 10, chapter_label: "L", note: null, visibility: "public", created_at: 1, updated_at: 1 }];
  assert.equal(managedChapterRowsEqual(left, right), false);
});

test("buildAdminVideoMemberMetadataPlan rejects non-finite now and sparse linkedEventIds", () => {
  const fakeDb = { update() { return { set() { return { where() { return {}; } }; } }; } };
  assert.throws(
    () => buildAdminVideoMemberMetadataPlan(fakeDb, {
      target: { id: "v1", collaboration_type: "individual", updated_at: 10 },
      nextCollaborationType: "collab",
      now: Number.NaN,
      actorUserId: "u1",
      publicContentChanged: true,
    }),
    /video_admin_member_metadata_invalid_now/,
  );
  const sparseEvents = new Array(1);
  assert.throws(
    () => buildAdminVideoMemberMetadataPlan(fakeDb, {
      target: { id: "v1", collaboration_type: "individual", updated_at: 10 },
      nextCollaborationType: "collab",
      now: 20,
      actorUserId: "u1",
      publicContentChanged: true,
      authorizedSnapshot: {
        visibilityStatus: "public", creatorXUserId: "x1", primaryEventId: null, linkedEventIds: sparseEvents,
      },
    }),
    /video_admin_member_metadata_invalid_linked_events/,
  );
});

test("inspectVideoAtomicWritePlanBudget rejects sparse statements and audits arrays", () => {
  const sparseStatements = new Array(1);
  assert.throws(
    () => inspectVideoAtomicWritePlanBudget({ statements: sparseStatements, expectedChanges: [1], audits: [] }),
    /video_atomic_invalid_plan_arrays/,
  );
  const sparseAudits = new Array(1);
  assert.throws(
    () => inspectVideoAtomicWritePlanBudget({ statements: [{}], expectedChanges: [1], audits: sparseAudits }),
    /video_atomic_invalid_plan_arrays/,
  );
});
