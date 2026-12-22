import assert from "node:assert/strict";
import test from "node:test";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { createSqlite, insert } from "../../../apps/api/test/support/personalHarness.mjs";
import { assertChanges } from "../src/audit/mutate.ts";
import { videos, videoYoutubeMetadata } from "@flamenode/db/schema";
import { buildFreeVideoInsertPlan, buildFreeVideoYoutubeMetadataInsertPlan } from "@flamenode/server-core/video/freeVideoInsertPlan";
import { buildFreeVideoRow } from "@flamenode/server-core/video/freeVideoRow";

const args = {
  videoId: "v:A", eventId: "ev:1", activeX: "x-user", userId: "auth-user",
  data: { display_name: "Artist", title: "Video", is_collab: true, part: " A " },
  iconUrl: null, creatorYoutubeChannelUrl: null, creatorOtherSocialLinks: null,
  youtubeId: "abcdefghijk", scheduledTime: 1770000001, now: 1770000000,
};

test("MIG-0651 U02: videos INSERT is planned once with full 30-column row and strict audit", () => {
  const row = buildFreeVideoRow(args);
  let executions = 0;
  const builder = { table: null, values: null };
  const db = { insert: (table) => {
    builder.table = table;
    return { values: (value) => {
      builder.values = value;
      return { query: "video-insert" };
    } };
  }, batch: () => { executions++; throw new Error("must not execute"); } };
  const plan = buildFreeVideoInsertPlan(db, row, args.userId);
  assert.strictEqual(builder.table, videos);
  assert.strictEqual(builder.values, row);
  assert.deepEqual(plan.statements, [{ query: "video-insert" }]);
  assert.deepEqual(plan.expectedChanges, [1]);
  assert.equal(executions, 0);
  assert.deepEqual(plan.audits, [{
    table_name: "videos",
    target_id: row.id,
    operation: "CREATE",
    before: null,
    after: row,
    actor_user_id: args.userId,
    context: "video-save:create-free",
    retention_class: "normal",
    strict: true,
  }]);
  assert.notStrictEqual(plan.audits[0].after, row);
  assert.equal(Object.keys(plan.audits[0].after).length, 30);
});
test("MIG-0651 U02: snapshot is immutable relative to subsequent row mutations; no shared plan state", () => {
  const row = buildFreeVideoRow(args);
  const db = { insert: () => ({ values: () => ({ query: "insert" }) }) };
  const first = buildFreeVideoInsertPlan(db, row, args.userId);
  const second = buildFreeVideoInsertPlan(db, row, args.userId);
  row.title = "Updated outside transaction";
  assert.equal(first.audits[0].after.title, "Video");
  assert.equal(second.audits[0].after.title, "Video");
  assert.notStrictEqual(first.audits, second.audits);
  assert.notStrictEqual(first.statements, second.statements);
});

test("MIG-0651 U02: new YouTube pending metadata is one prepared INSERT and strict audit", () => {
  let count = 0;
  const calls = [];
  const db = {
    insert(table) {
      return {
        values(row) {
          count++;
          calls.push({ table, row });
          return { sql: "pending-video-youtube-metadata" };
        },
      };
    },
    batch() { throw new Error("no D1 execution allowed in plan"); },
  };
  const plan = buildFreeVideoYoutubeMetadataInsertPlan(db, {
    videoId: "v:1", actorUserId: "auth-user", now: 1700000000,
  });
  assert.equal(count, 1);
  assert.strictEqual(calls[0].table, videoYoutubeMetadata);
  assert.deepEqual(calls[0].row, {
    video_id: "v:1",
    youtube_privacy_status: null,
    youtube_availability_status: null,
    duration_seconds: null, view_count: 0,
    synced_at: null, sync_status: "pending",
    sync_error: null, updated_at: 1700000000,
  });
  assert.deepEqual(plan.statements, [{ sql: "pending-video-youtube-metadata" }]);
  assert.deepEqual(plan.expectedChanges, [1]);
  assert.deepEqual(plan.audits, [{
    table_name: "video_youtube_metadata",
    target_id: "v:1",
    operation: "CREATE", before: null,
    after: calls[0].row,
    actor_user_id: "auth-user",
    context: "video-save:youtube-metadata",
    retention_class: "normal",
    strict: true,
  }]);
  assert.notStrictEqual(plan.audits[0].after, calls[0].row);
  for (const input of [
    { videoId: "", actorUserId: "auth-user", now: 1700000000 },
    { videoId: "v:1", actorUserId: "", now: 1700000000 },
    { videoId: "v:1", actorUserId: "auth-user", now: NaN },
    { videoId: "v:1", actorUserId: "auth-user", now: -1 },
  ]) assert.throws(() => buildFreeVideoYoutubeMetadataInsertPlan(db, input), /metadata_plan_invalid/);
  assert.equal(count, 1, "invalid arguments produce no DB statement");
});


test("MIG-0651 CURRENT linked INSERT: same event eligibility and strict rollback with one fewer statement", () => {
  const dialect = new SQLiteSyncDialect();
  const eventId = "ev:1";
  const now = args.now;
  for (const [visibility, allowed, end, accepted] of [
    ["public", 1, now + 1, true],
    ["public", 0, now - 1, true],
    ["public", 0, now, true],
    ["public", 0, now + 1, false],
    ["public", 0, null, false],
    ["private", 1, now - 1, false],
    [null, 0, null, false],
  ]) {
    const sqlite = createSqlite();
    try {
      insert(sqlite, "user", { id: args.userId });
      insert(sqlite, "x_users", { id: args.activeX, x_name: "Artist", approval_status: "approved" });
      if (visibility !== null) insert(sqlite, "events", {
        id: eventId, title: "Event", visibility_status: visibility,
        allow_unslotted_posts: allowed, end_time: end,
      });
      const row = buildFreeVideoRow({ ...args, data: { ...args.data, title: "bound ' title 日" } });
      const db = { run: expr => ({ expr }) };
      const plan = buildFreeVideoInsertPlan(db, row, args.userId, now);
      assert.deepEqual(plan.expectedChanges, [1]);
      assert.equal(plan.statements.length, 1);
      assert.deepEqual(plan.audits[0].after, row);
      const compiled = dialect.sqlToQuery(plan.statements[0].expr);
      const check = dialect.sqlToQuery(assertChanges(1));
      assert.ok(compiled.params.length <= 100);
      assert.ok(compiled.params.includes(row.title));
      assert.ok(!compiled.sql.includes(row.title));
      sqlite.exec("BEGIN");
      try {
        sqlite.prepare(compiled.sql).run(...compiled.params);
        if (!accepted) {
          assert.throws(() => sqlite.prepare(check.sql).get(...check.params), /malformed JSON/i);
          sqlite.exec("ROLLBACK");
          assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM videos").get().n, 0);
        } else {
          sqlite.prepare(check.sql).get(...check.params);
          sqlite.exec("COMMIT");
          assert.deepEqual({ ...sqlite.prepare("SELECT * FROM videos WHERE id=?").get(row.id) }, row);
        }
      } catch (error) {
        if (sqlite.isTransaction) sqlite.exec("ROLLBACK");
        throw error;
      }
    } finally { sqlite.close(); }
  }
  const db = { run() { throw Error("invalid arguments must not prepare SQL"); } };
  const row = buildFreeVideoRow(args);
  assert.throws(() => buildFreeVideoInsertPlan(db, { ...row, primary_event_id: null }, args.userId, now), /arguments_invalid/);
  assert.throws(() => buildFreeVideoInsertPlan(db, row, args.userId, NaN), /arguments_invalid/);
  const { title, ...partial } = row;
  assert.throws(() => buildFreeVideoInsertPlan(db, partial, args.userId, now), /row_shape_invalid/);
});
