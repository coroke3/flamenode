import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("MIG-0627 U12: chapters, softwareSuggestions, templates, and slotSubmissionIcon do not log raw error objects", () => {
  for (const rel of [
    "../src/routes/videos/chapters.ts",
    "../src/routes/softwareSuggestions.ts",
    "../src/routes/events/templates.ts",
    "../src/routes/media/slotSubmissionIcon.ts",
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(src, /console\.error\([^)]*,\s*error\b/);
  }
});
