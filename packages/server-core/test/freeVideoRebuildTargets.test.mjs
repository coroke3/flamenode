import test from "node:test";
import assert from "node:assert/strict";
import { buildFreeVideoRebuildTargets } from "@flamenode/server-core/video/freeVideoRebuildTargets";

const videoId = "v-1";
const userId = "u-1";
const activeXId = "x-1";
const reason = "video_create";

function expectedCoreTargets() {
  return [
    { targetType: "video", targetId: videoId, reason, priority: "high", requestedByUserId: userId },
    { targetType: "list_recent", targetId: "global", reason },
    { targetType: "list_popular", targetId: "global", reason },
    { targetType: "search_index", targetId: "global", reason },
    { targetType: "users_index", targetId: "global", reason },
    { targetType: "member_suggestions", targetId: "global", reason },
    // Frozen from CURRENT 9db01be: staticRebuild/hooks.ts expands these
    // five entries in this order, with no explicit priority or requester.
    // Do not derive this expectation from the implementation under test.
    { targetType: "top_recommended", targetId: "global", reason },
    { targetType: "top_latest", targetId: "global", reason },
    { targetType: "top_nostalgic", targetId: "global", reason },
    { targetType: "top_stats", targetId: "global", reason },
    { targetType: "recommend_core", targetId: "global", reason },
    { targetType: "random_video_pool", targetId: "global", reason, priority: "normal", requestedByUserId: userId },
    { targetType: "user", targetId: activeXId, reason },
  ];
}
const args = { videoId, userId, activeXId };

test("MIG-0651 U02: no linked event preserves the exact 13 CURRENT queue targets and their order", () => {
  const targets = buildFreeVideoRebuildTargets({ ...args, eventId: null });
  assert.deepEqual(targets, expectedCoreTargets());
  assert.equal(targets.length, 13);
  assert.ok(targets.every((item) => item.reason === reason));
  assert.equal(targets.filter((item) => item.targetType.startsWith("event_")).length, 0);
});
test("MIG-0651 U02: linked event appends the three high-priority event targets, unchanged", () => {
  const eventId = "event-1";
  const targets = buildFreeVideoRebuildTargets({ ...args, eventId });
  assert.deepEqual(targets, [
    ...expectedCoreTargets(),
    { targetType: "event_base", targetId: eventId, reason, priority: "high" },
    { targetType: "event_slots", targetId: eventId, reason, priority: "high" },
    { targetType: "event_release", targetId: eventId, reason, priority: "high" },
  ]);
  assert.equal(targets.length, 16);
  assert.equal(new Set(targets.map(({ targetType, targetId }) => targetType + ":" + targetId)).size, 16);
});
test("MIG-0651 U02: building targets twice does not share mutable request state", () => {
  for (const eventId of [null, "event-1"]) {
    const a = buildFreeVideoRebuildTargets({ ...args, eventId });
    const b = buildFreeVideoRebuildTargets({ ...args, eventId });
    const before = structuredClone(b);
    assert.notStrictEqual(a, b);
    for (const [index, target] of a.entries()) {
      assert.notStrictEqual(target, b[index]);
      target.targetId = "changed";
      target.reason = "changed";
      target.priority = "low";
      target.requestedByUserId = "changed";
    }
    assert.deepEqual(b, before);
  }
});
