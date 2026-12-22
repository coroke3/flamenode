import test from "node:test";
import assert from "node:assert/strict";
import {
  bindPreviewPermissionInput,
  bindPreviewSaveFormData,
} from "../.test-dist/apps/ops/src/routes/admin/AdminVideoMembersEditorPreview.js";

test("MIG-0730 Wave 26: bindPreviewSaveFormData & bindPreviewPermissionInput reject DEL (0x7f) video IDs before touching input", () => {
  let reads = 0;
  const injectedForm = {
    getAll() { reads += 1; throw new Error("PRIVATE_FORM"); },
    forEach() { reads += 1; throw new Error("PRIVATE_KEYS"); },
  };
  const injectedPerm = {
    get videoId() { reads += 1; throw new Error("PRIVATE_ID"); },
    get intents() { reads += 1; throw new Error("PRIVATE_INTENTS"); },
  };
  assert.equal(bindPreviewSaveFormData(injectedForm, "v1\x7fbad"), null);
  assert.equal(bindPreviewPermissionInput(injectedPerm, "v1\x7fbad"), null);
  assert.equal(reads, 0);
});

test("MIG-0730 Wave 26: bindPreviewSaveFormData & bindPreviewPermissionInput reject sparse arrays even under Array.prototype[0] pollution", () => {
  const pollutedIntent = { x_user_id: "alice", display_name: "Alice", intent: "on" };
  Object.defineProperty(Array.prototype, 0, {
    value: pollutedIntent,
    writable: true,
    configurable: true,
  });
  try {
    const sparseIntents = new Array(1);
    assert.equal(
      bindPreviewPermissionInput({ videoId: "v1", notify: true, intents: sparseIntents }, "v1"),
      null,
    );

    Object.defineProperty(Array.prototype, 0, {
      value: "v1",
      writable: true,
      configurable: true,
    });
    const sparseIds = new Array(1);
    const fakeForm = {
      getAll(key) {
        if (key === "video_id") return sparseIds;
        if (key === "is_collab") return ["false"];
        if (key === "members_json") return ["[]"];
        return [];
      },
      forEach() {},
    };
    assert.equal(bindPreviewSaveFormData(fakeForm, "v1"), null);
  } finally {
    delete Array.prototype[0];
  }
});
