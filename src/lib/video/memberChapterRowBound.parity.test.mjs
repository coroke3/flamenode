import assert from "node:assert/strict";
import { test } from "node:test";
import { cookie, createD1, createSqlite, insert, runUnderRootTsx } from "../../../apps/api/test/support/personalHarness.mjs";
import { seed } from "../../../apps/api/test/support/adminReadSeed.mjs";

// This focused acceptance test is under src/** so the required migration-workspaces
// test:unit glob executes it. The broader adminReadC parity suite lives under apps/api/test
// and is not part of the root test:unit command.
if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: "data:text/javascript,export%20{}", shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const { app } = await import("../../../apps/api/src/app.ts");
  const { AdminVideoMembersResponseSchema } = await import("../../../packages/contracts/src/adminRead.ts");
  const { parseVideoMemberInputs, normalizeMemberChapters } = await import("./memberInputs.ts");

  const sqlite = createSqlite();
  seed(sqlite);
  const T0 = 1_700_000_000;
  const SECRET = "test-secret-mig-0625";

  async function call(path) {
    const d1 = createD1(sqlite);
    const response = await app.request(
      "/api/admin-read" + path,
      { method: "GET", headers: cookie("tok-root") },
      { DB: d1, AUTH_SECRET: SECRET },
    );
    const bodyText = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: JSON.parse(bodyText),
      stats: d1.stats,
    };
  }

  test("SEC-924: complete CURRENT 100 x 30 member-chapter snapshot is bounded and fails closed at N+1", async () => {
    const videoId = "av-924-chapter-row-cap-root";
    const path = "/videos/" + videoId + "/members";
    const base = sqlite.prepare("SELECT * FROM videos WHERE id = ?").get("av-pending-1");
    sqlite.exec("SAVEPOINT issue924_chapter_row_cap_root");
    try {
      insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
      const input = Array.from({ length: 100 }, (_, i) => ({
        name: "Member " + i,
        x_user_id: "cap_member_" + String(i).padStart(3, "0"),
        role: "Illustrator",
        comment: "",
        chapters: Array.from({ length: 30 }, (_, j) => ({
          time: String(j) + ":00",
          label: "Chapter " + j,
          note: "",
        })),
      }));
      const parsed = parseVideoMemberInputs(JSON.stringify(input), true);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.members.length, 100);
      assert.ok(parsed.members.every((member) => member.chapters.length === 30));

      for (const [i, member] of parsed.members.entries()) {
        const memberId = "vm-924-cap-root-" + String(i).padStart(3, "0");
        insert(sqlite, "x_users", {
          id: member.x_user_id,
          x_name: member.name,
          approval_status: "approved",
        });
        const normalized = normalizeMemberChapters(member, i);
        assert.equal(normalized.ok, true);
        insert(sqlite, "video_members", {
          id: memberId,
          video_id: videoId,
          name: member.name,
          x_user_id: member.x_user_id,
          role: member.role,
          comment: member.comment,
          is_public_member: 1,
          order_index: i,
          can_edit: 0,
        });
        for (const chapter of normalized.chapters) {
          insert(sqlite, "video_chapters", {
            id: memberId + ":member:" + chapter.order_index,
            video_id: videoId,
            x_user_id: member.x_user_id,
            chapter_time: chapter.time_seconds,
            chapter_label: chapter.label,
            note: chapter.note,
            created_at: T0,
            updated_at: T0,
          });
        }
      }

      const accepted = await call(path);
      assert.equal(accepted.status, 200, "the complete CURRENT-valid 100 x 30 snapshot remains editable");
      const acceptedBody = AdminVideoMembersResponseSchema.parse(accepted.body);
      assert.equal(acceptedBody.initialMembers.length, 100);
      assert.equal(
        acceptedBody.initialMembers.reduce((total, member) => total + member.chapters.length, 0),
        3000,
      );
      assert.ok(acceptedBody.initialMembers.every((member) => member.chapters.length === 30));
      assert.equal(accepted.stats.statements, 3);
      assert.equal(accepted.stats.writes, 0);
      assert.equal(accepted.stats.batches, 0);
      assert.ok(accepted.stats.maxBinds <= 100);
      assert.equal(accepted.headers.get("cache-control"), "private, no-store");

      insert(sqlite, "video_chapters", {
        id: "vm-924-cap-root-000:member:overflow",
        video_id: videoId,
        x_user_id: "cap_member_000",
        chapter_time: 30,
        chapter_label: "Overflow",
        note: "",
        created_at: T0,
        updated_at: T0,
      });
      const overflow = await call(path);
      assert.equal(overflow.status, 503, "the 3001st chapter fails closed instead of returning a partial replacement snapshot");
      assert.ok(!Object.hasOwn(overflow.body, "initialMembers"));
      assert.equal(overflow.stats.statements, 3);
      assert.equal(overflow.stats.writes, 0);
      assert.equal(overflow.stats.batches, 0);
      assert.equal(overflow.headers.get("cache-control"), "private, no-store");
    } finally {
      sqlite.exec("ROLLBACK TO issue924_chapter_row_cap_root; RELEASE issue924_chapter_row_cap_root");
      sqlite.close();
    }
  });
}
