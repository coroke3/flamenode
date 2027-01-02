import test from "node:test";
import assert from "node:assert/strict";
import { parseAdminVideoMembersHttpInput } from "../src/video/adminMemberHttpInput.ts";
import {
  prepareCollaboratorPermissionIntents,
  parseVideoCollaboratorDeleteInput,
} from "../src/video/collaboratorPermissionInput.ts";

test("MIG-0650 Wave 28: parseAdminVideoMembersHttpInput reads is_collab array elements once and ignores custom Symbol.iterator", () => {
  let reads = 0;
  const checkbox = [];
  Object.defineProperty(checkbox, 0, {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return reads === 1 ? "false" : "true";
    },
  });
  Object.defineProperty(checkbox, Symbol.iterator, {
    value() {
      throw new Error("iterator must not be invoked");
    },
  });
  const parsed = parseAdminVideoMembersHttpInput("vid-1", {
    is_collab: checkbox,
    members_json: "[]",
  });
  assert.equal(parsed.ok, true);
  assert.equal(reads, 1);
  assert.deepEqual(parsed.formData.getAll("is_collab"), ["false"]);
});

test("MIG-0650 Wave 28: prepareCollaboratorPermissionIntents rejects sparse arrays, prototype pollution, and invalid intent values", () => {
  Object.defineProperty(Array.prototype, 0, {
    value: { x_user_id: "alice", display_name: "Alice", intent: "on" },
    writable: true,
    configurable: true,
  });
  try {
    const sparse = new Array(1);
    assert.equal(prepareCollaboratorPermissionIntents(sparse).ok, false);
  } finally {
    delete Array.prototype[0];
  }

  assert.equal(
    prepareCollaboratorPermissionIntents([{ x_user_id: "alice", display_name: "Alice", intent: "grant" }]).ok,
    false,
  );
});

test("MIG-0650 Wave 28: parseVideoCollaboratorDeleteInput reads video_id and x_user_id once (TOCTOU safe)", () => {
  let vReads = 0;
  let xReads = 0;
  const res = parseVideoCollaboratorDeleteInput({
    get video_id() {
      vReads += 1;
      return vReads === 1 ? "vid-1" : Symbol("boom");
    },
    get x_user_id() {
      xReads += 1;
      return xReads === 1 ? "alice" : Symbol("boom");
    },
  });
  assert.deepEqual(res, { ok: true, videoId: "vid-1", xUserId: "alice" });
  assert.equal(vReads, 1);
  assert.equal(xReads, 1);
});
