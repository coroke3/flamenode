import test from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { videoChapters, videoMembers } from "@flamenode/db/schema";
import { loadMemberSubmissionBaseline } from "@flamenode/server-core/video/memberSubmissionBaseline";
import {
  loadMemberSubmissionBaseline as legacyLoadMemberSubmissionBaseline,
} from "../../../src/lib/video/memberSubmissionBaseline.ts";

const dialect = new SQLiteSyncDialect();

function fakeDb(memberRows, chapterRows) {
  const queries = [];
  const db = {
    select() {
      const state = {};
      let executed = false;
      const execute = () => {
        if (!executed) {
          executed = true;
          queries.push(state);
        }
        return Promise.resolve(state.table === videoMembers ? memberRows : chapterRows);
      };
      const builder = {
        from(table) { state.table = table; return builder; },
        where(where) { state.where = where; return builder; },
        orderBy(...terms) { state.orderBy = terms; return builder; },
        limit(limit) { state.limit = limit; return execute(); },
        then(resolve, reject) { return execute().then(resolve, reject); },
      };
      return builder;
    },
  };
  return { db, queries };
}

test("MIG-0651 SA-089: CURRENT module is a direct compatibility bridge to the server-core baseline reader", () => {
  assert.strictEqual(legacyLoadMemberSubmissionBaseline, loadMemberSubmissionBaseline);
});

test("MIG-0651 SA-089: empty public-member set performs one read and skips managed chapters", async () => {
  const { db, queries } = fakeDb([], []);
  const result = await loadMemberSubmissionBaseline(db, "video-empty");
  assert.deepEqual(result.members, []);
  assert.deepEqual([...result.chaptersByIndex], []);
  assert.equal(queries.length, 1);
  assert.strictEqual(queries[0].table, videoMembers);
  assert.equal(queries[0].limit, 101);
  assert.deepEqual(
    dialect.sqlToQuery(queries[0].where),
    dialect.sqlToQuery(and(
      eq(videoMembers.video_id, "video-empty"),
      eq(videoMembers.is_public_member, 1),
    )),
  );
});

test("MIG-0651 SA-089: member baseline preserves CURRENT row/chapter order and normalized chapter maps", async () => {
  const members = [
    {
      id: "member-a", video_id: "video-1", is_public_member: 1, order_index: 0,
      name: "Alice", x_user_id: "alice", role: "Editor", comment: " bio ",
    },
    {
      id: "member-b", video_id: "video-1", is_public_member: 1, order_index: 1,
      name: "Bob", x_user_id: null, role: null, comment: null,
    },
  ];
  const chapters = [
    {
      id: "member-a:legacy:chapter-1", video_id: "video-1",
      chapter_time: 62, chapter_label: "", note: null,
    },
    {
      id: "member-a:member:chapter-2", video_id: "video-1",
      chapter_time: 125, chapter_label: "Outro", note: " note ",
    },
    {
      id: "unmanaged-row", video_id: "video-1",
      chapter_time: 180, chapter_label: "Ignored", note: null,
    },
  ];
  const { db, queries } = fakeDb(members, chapters);
  const result = await loadMemberSubmissionBaseline(db, "video-1");

  assert.deepEqual(result.members, [
    {
      name: "Alice", x_user_id: "alice", role: "Editor", comment: " bio ",
      chapters: [
        { time: "1:02", label: "", note: "" },
        { time: "2:05", label: "Outro", note: " note " },
      ],
    },
    { name: "Bob", x_user_id: "", role: "", comment: "", chapters: [] },
  ]);
  assert.deepEqual([...result.chaptersByIndex.entries()], [
    [0, [
      { time_seconds: 62, label: "Editor", note: "", order_index: 0 },
      { time_seconds: 125, label: "Outro", note: "note", order_index: 1 },
    ]],
    [1, []],
  ]);

  assert.equal(queries.length, 2);
  assert.strictEqual(queries[0].table, videoMembers);
  assert.equal(queries[0].limit, 101);
  assert.strictEqual(queries[1].table, videoChapters);
  assert.equal(queries[1].limit, undefined);
  const chapterQuery = dialect.sqlToQuery(queries[1].where);
  assert.match(chapterQuery.sql, /json_each/);
  assert.match(chapterQuery.sql, /:legacy:/);
  assert.match(chapterQuery.sql, /:member:/);
  assert.ok(chapterQuery.params.includes("video-1"));
  assert.ok(chapterQuery.params.includes(JSON.stringify(["member-a", "member-b"])));
  assert.equal(queries[0].orderBy.length, 2);
  assert.equal(queries[1].orderBy.length, 2);
});

test("MIG-0651 SA-089: managed chapter marker precedence retains CURRENT attribution and ordering", async () => {
  // Use the historical CURRENT extraction rule as a local independent oracle.
  // Mixed marker kinds, repeated markers and a leading marker must not move
  // stored chapters to a different member after migration.
  const historicalMemberId = raw => {
    const id = raw.trim();
    const indexes = [id.indexOf(":member:"), id.indexOf(":legacy:")].filter(index => index > 0);
    return indexes.length ? id.slice(0, Math.min(...indexes)).trim() || null : null;
  };
  const memberIds = ["a", "b", "a:member:x", "a:legacy:x", ":member:x", ":legacy:x", "日本😀"];
  const prefixes = ["", ...memberIds, "unknown", " a ", "　日本😀　"];
  const markers = ["", ":member:", ":legacy:", ":Member:", ":member::legacy:", ":legacy::member:"];
  const suffixes = ["", "chapter", ":member:tail", ":legacy:tail", "  "];
  const members = memberIds.map((id, index) => ({
    id, name: "Member " + index, x_user_id: "user" + index,
    role: "", comment: "", order_index: index, video_id: "video-1", is_public_member: 1,
  }));
  const chapters = [];
  for (const prefix of prefixes) for (const marker of markers) for (const suffix of suffixes) {
    const id = prefix + marker + suffix;
    // The fake port supplies a deterministic projection of historical IDs.
    // Query shape itself is covered by the existing tests above.
    const index = chapters.length;
    chapters.push({ id, video_id: "video-1", chapter_time: index,
      chapter_label: "label-" + index, note: "note-" + index });
  }
  const { db, queries } = fakeDb(members, chapters);
  const result = await loadMemberSubmissionBaseline(db, "video-1");
  assert.equal(queries.length, 2);
  assert.deepEqual(result.members.map(member => member.name), members.map(member => member.name));
  for (let i = 0; i < members.length; i++) {
    const expected = chapters.filter(chapter => historicalMemberId(chapter.id) === members[i].id);
    assert.deepEqual(result.members[i].chapters, expected.map(chapter => ({
      time: Math.floor(chapter.chapter_time / 60) + ":" + String(chapter.chapter_time % 60).padStart(2, "0"),
      label: chapter.chapter_label, note: chapter.note,
    })));
    assert.deepEqual(result.chaptersByIndex.get(i), expected.map((chapter, order_index) => ({
      time_seconds: chapter.chapter_time, label: chapter.chapter_label, note: chapter.note, order_index,
    })));
  }
});
