import assert from "node:assert/strict";
import test from "node:test";
import { saveAdminVideoMembers } from "../.test-dist/apps/ops/src/api/adminVideoMemberSave.js";
import { applyAdminVideoMemberPermissionBatch } from "../.test-dist/apps/ops/src/api/adminVideoMemberPermissions.js";

function memberForm(videoId = "video-1") {
  const data = new FormData();
  data.set("video_id", videoId);
  data.append("is_collab", "false");
  data.append("is_collab", "true");
  data.set("members_json", JSON.stringify([{ name: "Alice" }]));
  return data;
}

function permInput(videoId = "video-1") {
  return {
    videoId,
    notify: true,
    intents: [{ x_user_id: "alice", display_name: "Alice", intent: "on" }],
  };
}

test("MIG-0730 Wave 13: saveAdminVideoMembers rejects opaque/error types, Content-Range, and prototype receipts", async () => {
  for (const type of ["opaque", "opaqueredirect", "error"]) {
    const res = await saveAdminVideoMembers("video-1", memberForm(), async () => ({
      status: 200,
      type,
      json: async () => ({ ok: true, videoId: "video-1" }),
    }));
    assert.equal(res.ok, false, `type=${type} must be rejected`);
  }

  const ranged = await saveAdminVideoMembers("video-1", memberForm(), async () =>
    new Response(JSON.stringify({ ok: true, videoId: "video-1" }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-range": "bytes 0-10/100",
      },
    }),
  );
  assert.equal(ranged.ok, false);

  const protoForged = Object.create({ ok: true, videoId: "video-1", message: "forged" });
  const protoRes = await saveAdminVideoMembers("video-1", memberForm(), async () => ({
    status: 200,
    json: async () => protoForged,
  }));
  assert.equal(protoRes.ok, false);
});

test("MIG-0730 Wave 13: applyAdminVideoMemberPermissionBatch rejects opaque/error types, Content-Range, and prototype receipts", async () => {
  for (const type of ["opaque", "opaqueredirect", "error"]) {
    const res = await applyAdminVideoMemberPermissionBatch(permInput(), async () => ({
      status: 200,
      type,
      json: async () => ({ ok: true, videoId: "video-1" }),
    }));
    assert.equal(res.ok, false, `type=${type} must be rejected`);
  }

  const ranged = await applyAdminVideoMemberPermissionBatch(permInput(), async () =>
    new Response(JSON.stringify({ ok: true, videoId: "video-1" }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-range": "bytes 0-10/100",
      },
    }),
  );
  assert.equal(ranged.ok, false);

  const protoForged = Object.create({ ok: true, videoId: "video-1", message: "forged" });
  const protoRes = await applyAdminVideoMemberPermissionBatch(permInput(), async () => ({
    status: 200,
    json: async () => protoForged,
  }));
  assert.equal(protoRes.ok, false);
});
