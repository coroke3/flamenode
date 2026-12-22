import assert from "node:assert/strict";
import test from "node:test";
import { parseVideoForm } from "../src/video/videoFormSchema.ts";
import { normalizeMemberChapters } from "../src/video/memberInputs.ts";

test("MIG-0651 wave29: parseVideoForm handles null/undefined raw cleanly when youtubeRequired is false", () => {
  const r1 = parseVideoForm(null, { youtubeRequired: false });
  assert.equal(r1.ok, false);
  const r2 = parseVideoForm(undefined, { youtubeRequired: false });
  assert.equal(r2.ok, false);
});

test("MIG-0651 wave29: parseVideoForm uses validated parsed.data.icon_mode (no TOCTOU double-read on raw.icon_mode)", () => {
  let reads = 0;
  const raw = {
    display_name: "Creator",
    title: "Video",
    youtube_url: "dQw4w9WgXcQ",
    icon_url: "https://example.com/icon.png",
    get icon_mode() {
      reads += 1;
      return reads === 1 ? "none" : "existing";
    },
  };
  const res = parseVideoForm(raw);
  assert.equal(res.ok, true);
  assert.equal(reads, 1);
  assert.equal(res.data.icon_mode, "none");
  assert.equal(res.data.icon_url, null);
});

test("MIG-0651 wave29: normalizeMemberChapters rejects sparse holes and ignores Array.prototype pollution", () => {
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

test("MIG-0651 wave29: normalizeMemberChapters handles non-string label/note safely", () => {
  const res = normalizeMemberChapters(
    { name: "Alice", x_user_id: "alice", role: "Editor", comment: "", chapters: [{ time: "0:45", label: 123, note: null }] },
    0,
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.chapters, [
    { time_seconds: 45, label: "Editor", note: "", order_index: 0 },
  ]);
});
