import assert from "node:assert/strict";
import test from "node:test";
import { parseCostFeatures } from "../src/routes/admin/costGuardFeatures.ts";
import { summarizeNotificationPayload } from "../src/components/notifications/notificationDisplay.ts";

test("parseCostFeatures marks oversized JSON (>16 KiB) as malformed without parsing", () => {
  const oversized = JSON.stringify(["post_video_unslotted", "x".repeat(20_000)]);
  assert.deepEqual(parseCostFeatures(oversized), { features: [], malformed: true });
  assert.deepEqual(parseCostFeatures('["post_video_unslotted"]'), {
    features: ["post_video_unslotted"],
    malformed: false,
  });
});

test("summarizeNotificationPayload handles oversized, null, and array payloads safely", () => {
  const oversized = JSON.stringify({ content: "a".repeat(70_000) });
  assert.deepEqual(summarizeNotificationPayload(oversized), { preview: "—", fullContent: "—" });
  assert.deepEqual(summarizeNotificationPayload("null"), { preview: "—", fullContent: "—" });
  assert.deepEqual(summarizeNotificationPayload("[]"), { preview: "—", fullContent: "—" });
  assert.equal(summarizeNotificationPayload('{"content":"Hello"}').preview, "Hello");
});
