import test from "node:test";
import assert from "node:assert/strict";
import {
  prepareCollaboratorPermissionIntents,
  parseVideoCollaboratorDeleteInput,
} from "../../../packages/domain/src/video/collaboratorPermissionInput.ts";
import { parseVideoMemberInputs } from "../../../packages/domain/src/video/adminMemberSubmission.ts";
import { createAdminMemberD1ReadMeter } from "../src/routes/videos/adminMemberD1ReadMeter.ts";

test("prepareCollaboratorPermissionIntents handles sparse arrays without throwing", () => {
  const sparse = new Array(1);
  assert.equal(prepareCollaboratorPermissionIntents(sparse).ok, false);
});

test("parseVideoCollaboratorDeleteInput rejects objects and null-prototype inputs without throwing", () => {
  for (const bad of [{}, Object.create(null), ["v1"], Symbol("s")]) {
    assert.equal(parseVideoCollaboratorDeleteInput({ video_id: bad, x_user_id: "alice" }).ok, false);
    assert.equal(parseVideoCollaboratorDeleteInput({ video_id: "v1", x_user_id: bad }).ok, false);
  }
  assert.deepEqual(
    parseVideoCollaboratorDeleteInput({ video_id: "v1", x_user_id: "@Alice" }),
    { ok: true, videoId: "v1", xUserId: "alice" },
  );
});

test("parseVideoMemberInputs rejects >30 chapters before Zod element traversal", () => {
  const raw = JSON.stringify([
    {
      name: "Alice",
      x_user_id: "",
      chapters: Array.from({ length: 31 }, () => ({ time: "0:01", label: "p" })),
    },
  ]);
  const res = parseVideoMemberInputs(raw, true);
  assert.equal(res.ok, false);
});

test("createAdminMemberD1ReadMeter blocks table-valued pragmas and dangerous SQLite functions", () => {
  const fakeDb = {
    prepare() {
      return {
        bind() { return this; },
        async first() { return null; },
        async all() { return { results: [] }; },
        async raw() { return []; },
      };
    },
  };
  const meter = createAdminMemberD1ReadMeter(fakeDb);
  for (const sql of [
    "SELECT * FROM pragma_database_list",
    "SELECT * FROM pragma_table_info('users')",
    "SELECT readfile('/etc/passwd')",
    "SELECT edit('a', 'b')",
    "SELECT fts3_tokenizer('simple')",
  ]) {
    assert.throws(() => meter.binding.prepare(sql), RangeError);
  }
  assert.doesNotThrow(() => meter.binding.prepare("SELECT id FROM videos WHERE id = ?"));
});
