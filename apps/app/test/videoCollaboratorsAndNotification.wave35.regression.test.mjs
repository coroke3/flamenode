import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeCollaboratorVideoId,
  validEditPermissionsReceipt,
} from "../.test-dist/apps/app/src/api/videoCollaborators.js";
import {
  notificationUrlEnvFromBuild,
} from "../.test-dist/apps/app/src/lib/videoPermissionNotification.js";

test("encodeCollaboratorVideoId rejects non-string values", () => {
  assert.equal(encodeCollaboratorVideoId(123), null);
  assert.equal(encodeCollaboratorVideoId({}), null);
  assert.equal(encodeCollaboratorVideoId(Symbol("v")), null);
  assert.equal(encodeCollaboratorVideoId("vid_1"), "vid_1");
});

test("validEditPermissionsReceipt handles malformed receipt, sparse privilegeModes, and getter-backed x_user_id", () => {
  assert.equal(validEditPermissionsReceipt(null, "vid_1", []), false);
  assert.equal(validEditPermissionsReceipt({ kind: "ok", video: null, subjects: [], publicMembers: [] }, "vid_1", []), false);

  const sparseModes = new Array(1);
  assert.equal(validEditPermissionsReceipt({ kind: "no_access", privilegeMode: "admin" }, "vid_1", sparseModes), true);

  let reads = 0;
  const getterSubject = {
    get x_user_id() {
      reads += 1;
      return reads === 1 ? "alice" : "bob";
    },
    user_id: null,
    can_notify: false,
    has_discord_link: false,
    can_edit: 1,
    is_public_member: 1,
  };
  const ok = validEditPermissionsReceipt(
    {
      kind: "ok",
      privilegeMode: "normal",
      showCollabSection: true,
      truncated: false,
      video: { id: "vid_1", collaboration_type: "collab" },
      subjects: [getterSubject],
      publicMembers: [],
    },
    "vid_1",
    [],
  );
  assert.equal(ok, true);
  assert.equal(reads, 1);
});

test("notificationUrlEnvFromBuild guards null input and single-reads runtimeMode", () => {
  assert.throws(() => notificationUrlEnvFromBuild(null), /NOTIFICATION_RUNTIME_MODE_MISSING/);
  let reads = 0;
  const env = notificationUrlEnvFromBuild({
    publicSiteUrl: "https://example.com",
    get runtimeMode() {
      reads += 1;
      return reads === 1 ? "production" : "invalid";
    },
  });
  assert.equal(env.NODE_ENV, "production");
  assert.equal(reads, 1);
});
