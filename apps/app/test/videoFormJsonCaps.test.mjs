import assert from "node:assert/strict";
import test from "node:test";
import { parseStagePermissionAnswers, parseVideoFormSettings } from "../.test-dist/apps/app/src/lib/videoFormSettings.js";

test("parseVideoFormSettings and parseStagePermissionAnswers fail closed on oversized (>64 KiB) payloads", () => {
  const oversized = JSON.stringify({ stage_permissions: [], pad: "x".repeat(70_000) });
  assert.deepEqual(parseVideoFormSettings(oversized), {});
  assert.deepEqual(parseStagePermissionAnswers(oversized), []);
});
