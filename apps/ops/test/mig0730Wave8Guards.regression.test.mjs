import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseAdminVideoMembersReceipt, readAdminVideoMembers } from "../.test-dist/apps/ops/src/api/adminVideoMembers.js";
import { applyAdminVideoMemberPermissionBatch } from "../.test-dist/apps/ops/src/api/adminVideoMemberPermissions.js";
import { saveAdminVideoMembers } from "../.test-dist/apps/ops/src/api/adminVideoMemberSave.js";
import { AdminVideoMembersReadView } from "../.test-dist/apps/ops/src/routes/admin/AdminVideoMembers.js";
import { AdminVideoMembersEditorPreview } from "../.test-dist/apps/ops/src/routes/admin/AdminVideoMembersEditorPreview.js";

test("MIG-0730 Wave8: DEL (\\x7f) in videoId fails closed across read, permissions, save, and views", async () => {
  const delId = "vid\x7f1";
  let fetched = false;
  const failFetch = async () => { fetched = true; throw new Error("should not fetch"); };

  const readRes = await readAdminVideoMembers(delId, failFetch);
  assert.equal(readRes.status, "unavailable");

  const permRes = await applyAdminVideoMemberPermissionBatch(
    { videoId: delId, notify: true, intents: [{ x_user_id: "@a", display_name: "A", intent: "on" }] },
    failFetch,
  );
  assert.equal(permRes.ok, false);

  const form = new FormData();
  form.set("video_id", delId);
  form.append("is_collab", "false");
  form.set("members_json", "[]");
  const saveRes = await saveAdminVideoMembers(delId, form, failFetch);
  assert.equal(saveRes.ok, false);
  assert.equal(fetched, false);

  const viewHtml = renderToStaticMarkup(
    React.createElement(AdminVideoMembersReadView, {
      videoId: delId,
      data: { video: { id: delId, title: "t", is_collab: 0 }, initialMembers: [] },
    }),
  );
  assert.match(viewHtml, /参加者データを表示できません/);

  const previewHtml = renderToStaticMarkup(
    React.createElement(AdminVideoMembersEditorPreview, {
      videoId: delId,
      data: { video: { id: delId, title: "t", is_collab: 0 }, initialMembers: [] },
    }),
  );
  assert.match(previewHtml, /参加者データを表示できません/);
});

test("MIG-0730 Wave8: sparse arrays fail closed in receipt parser, permissions batch, and FormData adapter", async () => {
  const sparseMembers = new Array(1);
  assert.equal(
    parseAdminVideoMembersReceipt({ video: { id: "v1", title: "T", is_collab: 1 }, initialMembers: sparseMembers }, "v1"),
    null,
  );

  const sparseIntents = new Array(1);
  const permRes = await applyAdminVideoMemberPermissionBatch(
    { videoId: "v1", notify: true, intents: sparseIntents },
    async () => { throw new Error("should not fetch"); },
  );
  assert.equal(permRes.ok, false);

  const hostileForm = {
    getAll(name) {
      if (name === "video_id") return new Array(1);
      if (name === "is_collab") return ["false"];
      if (name === "members_json") return ["[]"];
      return [];
    },
    forEach() {},
  };
  const saveRes = await saveAdminVideoMembers("v1", hostileForm, async () => { throw new Error("should not fetch"); });
  assert.equal(saveRes.ok, false);
});
