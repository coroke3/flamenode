import assert from "node:assert/strict";
import test from "node:test";
import { parseSocialLinks } from "../.test-dist/apps/app/src/lib/socialLinks.js";
import { validSlottedEntryOption } from "../.test-dist/apps/app/src/api/personal.js";

test("parseSocialLinks fails closed to empty array on oversized (>32 KiB) input", () => {
  const oversized = JSON.stringify([{ type: "Web", url: "https://example.com/" + "a".repeat(35_000) }]);
  assert.deepEqual(parseSocialLinks(oversized), []);
});

test("validSlottedEntryOption fails closed on oversized (>64 KiB) video_form_settings_json", () => {
  const oversized = JSON.stringify({
    stage_permissions: [{
      id: "stage_permission",
      enabled: true,
      required: false,
      label: "L",
      description: "D".repeat(70_000),
      placeholder: "",
    }],
  });
  const ok = validSlottedEntryOption({
    id: "ev-1",
    name: "Event",
    start_at: 1,
    end_at: 2,
    slot_type: "normal",
    status: "open",
    is_public: 1,
    video_form_settings_json: oversized,
    custom_questions: [],
  });
  assert.equal(ok, false);
});
