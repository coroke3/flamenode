import test from "node:test";
import assert from "node:assert/strict";
import { readAdminVideoMembers } from "../.test-dist/apps/ops/src/api/adminVideoMembers.js";
import { saveAdminVideoMembers } from "../.test-dist/apps/ops/src/api/adminVideoMemberSave.js";

test("readAdminVideoMembers rejects opaque and error response types fail-closed", async () => {
  for (const type of ["opaque", "error", "opaqueredirect"]) {
    const res = await readAdminVideoMembers("vid-1", async () => ({
      status: 200,
      ok: true,
      type,
      redirected: false,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ video: { id: "vid-1" }, initialMembers: [] }),
    }));
    assert.equal(res.status, "unavailable");
  }
});

test("saveAdminVideoMembers single-reads response.type and response.headers (TOCTOU)", async () => {
  const form = new FormData();
  form.append("video_id", "vid-2");
  form.append("is_collab", "false");
  form.append("members_json", "[]");

  let typeReads = 0;
  let headerReads = 0;
  const res = await saveAdminVideoMembers("vid-2", form, async () => ({
    status: 200,
    ok: true,
    redirected: false,
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "basic" : "opaque";
    },
    get headers() {
      headerReads += 1;
      return headerReads === 1
        ? new Headers({ "content-type": "application/json" })
        : new Headers({ "content-range": "bytes 0-10/20" });
    },
    json: async () => ({ ok: true, videoId: "vid-2" }),
  }));
  assert.equal(res.ok, true);
  assert.equal(typeReads, 1);
  assert.equal(headerReads, 1);
});
