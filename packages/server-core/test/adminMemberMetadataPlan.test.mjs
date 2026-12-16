import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { buildAdminVideoMemberMetadataPlan } from "../src/video/adminMemberMetadataPlan.ts";

const dialect = new SQLiteSyncDialect();
const target = {
  id: "video-1", collaboration_type: "individual", updated_at: 42,
};
function capture() {
  const calls = [];
  const db = {
    update(table) {
      return {
        set(values) {
          return {
            where(condition) {
              const query = dialect.sqlToQuery(condition);
              const statement = { table, values, query };
              calls.push(statement);
              return statement;
            },
          };
        },
      };
    },
  };
  return { db, calls };
}
const args = extra => ({
  target, actorUserId: "admin-1", nextCollaborationType: "collab",
  now: 12345, publicContentChanged: true, ...extra,
});

test("MIG-0650 U03p: complete no-op returns empty D1/strict audit/expected-count plans", () => {
  const { db, calls } = capture();
  const plan = buildAdminVideoMemberMetadataPlan(db, args({publicContentChanged: false}));
  assert.deepEqual(plan, {statements: [], expectedChanges: [], audits: []});
  assert.equal(calls.length, 0);
});

test("MIG-0650 U03p: video metadata update scopes bound WHERE by server-read ID", () => {
  const { db, calls } = capture();
  const plan = buildAdminVideoMemberMetadataPlan(db, args());
  assert.equal(calls.length, 1);
  assert.equal(plan.statements[0], calls[0]);
  assert.deepEqual(calls[0].values, {collaboration_type:"collab", updated_at:12345});
  assert.match(calls[0].query.sql, /"id" = \?/);
  assert.deepEqual(calls[0].query.params, ["video-1"]);
  assert.deepEqual(plan.expectedChanges, [1], "one row must change inside atomic D1 batch");
});

test("MIG-0650 SA-085: Hono metadata CAS binds audited revision and fanout snapshot", () => {
  for (const [creator, primaryEventId] of [
    [null, null],
    ["", "ev-1"],
    ["alice", "EV-1"],
    ["旧\u0000名", "ev_old"],
    ["😀", null],
  ]) {
    const { db, calls } = capture();
    const plan = buildAdminVideoMemberMetadataPlan(db, args({
      authorizedSnapshot: { visibilityStatus: "public", creatorXUserId: creator, primaryEventId },
    }));
    assert.deepEqual(plan.expectedChanges, [1]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].query.params, ["video-1", 42, "individual", "public", creator, primaryEventId]);
    assert.match(calls[0].query.sql, /"primary_event_id" COLLATE BINARY IS \?/);
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec("CREATE TABLE videos(id TEXT PRIMARY KEY, updated_at INTEGER, collaboration_type TEXT, visibility_status TEXT, creator_x_user_id TEXT, primary_event_id TEXT); CREATE TABLE probe(id TEXT)");
      const changes = [
        null, ["updated_at", 43], ["collaboration_type", "collab"],
        ["visibility_status", "private"], ["creator_x_user_id", creator === null ? "" : null],
        ["creator_x_user_id", creator === "ALICE" ? "alice" : "ALICE"],
        ["primary_event_id", primaryEventId === null ? "" : null],
        ["primary_event_id", primaryEventId === "ev-1" ? "EV-1" : "ev-1"],
      ];
      for (const drift of changes) {
        sqlite.exec("DELETE FROM videos; DELETE FROM probe");
        sqlite.prepare("INSERT INTO videos VALUES (?, ?, ?, ?, ?, ?)").run("video-1", 42, "individual", "public", creator, primaryEventId);
        if (drift) sqlite.prepare("UPDATE videos SET " + drift[0] + "=? WHERE id='video-1'").run(drift[1]);
        const before = sqlite.prepare("SELECT *, hex(CAST(creator_x_user_id AS BLOB)) AS creator_hex, hex(CAST(primary_event_id AS BLOB)) AS primary_event_hex FROM videos").get();
        sqlite.exec("BEGIN");
        sqlite.prepare("INSERT INTO probe VALUES ('member-write')").run();
        const result = sqlite.prepare("UPDATE videos SET collaboration_type=?, updated_at=? WHERE " + calls[0].query.sql)
          .run("collab", 12345, ...calls[0].query.params);
        assert.equal(result.changes, drift ? 0 : 1);
        if (drift) {
          sqlite.exec("ROLLBACK");
          assert.deepEqual(sqlite.prepare("SELECT *, hex(CAST(creator_x_user_id AS BLOB)) AS creator_hex, hex(CAST(primary_event_id AS BLOB)) AS primary_event_hex FROM videos").get(), before);
          assert.equal(sqlite.prepare("SELECT count(*) AS n FROM probe").get().n, 0);
        } else {
          sqlite.exec("COMMIT");
          assert.equal(sqlite.prepare("SELECT updated_at FROM videos").get().updated_at, 12345);
          assert.equal(sqlite.prepare("SELECT count(*) AS n FROM probe").get().n, 1);
        }
      }
    } finally { sqlite.close(); }
  }
});

test("MIG-0650 U03p: exact CURRENT strict video audit includes pre/post collaboration snapshot", () => {
  const { db } = capture();
  const plan = buildAdminVideoMemberMetadataPlan(db, args());
  assert.deepEqual(plan.audits, [{
    table_name: "videos", target_id: "video-1", operation: "UPDATE",
    before: {id:"video-1", collaboration_type:"individual", updated_at:42},
    after: {id:"video-1", collaboration_type:"collab", updated_at:12345},
    actor_user_id: "admin-1", context:"admin-video-members",
    reason: "参加者設定から合作区分を同期",
    retention_class:"normal", restore_strategy:"none", strict:true,
  }]);
  assert.deepEqual(target, {id:"video-1", collaboration_type:"individual", updated_at:42});
});

test("MIG-0650 U03p: chapter-only change still produces video dirty/audit even if collaboration type unchanged", () => {
  const { db, calls } = capture();
  const plan = buildAdminVideoMemberMetadataPlan(db, args({
    target: {...target, collaboration_type:"collab"},
    nextCollaborationType:"collab",
    publicContentChanged:true,
  }));
  assert.equal(calls.length, 1);
  assert.deepEqual(plan.expectedChanges, [1]);
  assert.deepEqual(plan.audits[0].before.collaboration_type, "collab");
  assert.deepEqual(plan.audits[0].after.collaboration_type, "collab");
});

test("MIG-0650 U03p: Next imports the shared metadata planner, no duplicate local video audit", async () => {
  const next = await readFile(new URL("../../../src/lib/actions/video/adminMembers.ts", import.meta.url), "utf8");
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.exports["./video/adminMemberMetadataPlan"], "./src/video/adminMemberMetadataPlan.ts");
  assert.match(next, /buildAdminVideoMemberMetadataPlan\(db, \{/);
  assert.match(next, /appendVideoAtomicWritePlan\(plan, metadataPlan\)/);
  assert.doesNotMatch(next, /reason: "参加者設定から合作区分を同期"/);
});

test("MIG-0650 SA-085: Hono metadata CAS fences video_events linked-event set against concurrent drift", () => {
  for (const invalid of [["ev-1", "ev-1"], [" ev-1"], [""], ["e1","e2","e3","e4","e5","e6","e7","e8","e9"]]) {
    const { db } = capture();
    assert.throws(() => buildAdminVideoMemberMetadataPlan(db, args({
      authorizedSnapshot: { visibilityStatus: "public", creatorXUserId: "alice", primaryEventId: "ev-p", linkedEventIds: invalid },
    })), RangeError);
  }
  const { db, calls } = capture();
  const plan = buildAdminVideoMemberMetadataPlan(db, args({
    authorizedSnapshot: { visibilityStatus: "public", creatorXUserId: "alice", primaryEventId: "ev-p", linkedEventIds: ["ev-1", "ev-2"] },
  }));
  assert.deepEqual(plan.expectedChanges, [1]);
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec("CREATE TABLE videos(id TEXT PRIMARY KEY, updated_at INTEGER, collaboration_type TEXT, visibility_status TEXT, creator_x_user_id TEXT, primary_event_id TEXT); CREATE TABLE video_events(video_id TEXT, event_id TEXT); CREATE TABLE probe(id TEXT)");
    for (const drift of ["none", "extra", "delete", "case"]) {
      sqlite.exec("DELETE FROM videos; DELETE FROM video_events; DELETE FROM probe");
      sqlite.prepare("INSERT INTO videos VALUES (?, ?, ?, ?, ?, ?)").run("video-1", 42, "individual", "public", "alice", "ev-p");
      sqlite.prepare("INSERT INTO video_events VALUES (?, ?), (?, ?)").run("video-1", "ev-1", "video-1", "ev-2");
      if (drift === "extra") sqlite.prepare("INSERT INTO video_events VALUES ('video-1', 'ev-3')").run();
      if (drift === "delete") sqlite.prepare("DELETE FROM video_events WHERE video_id = 'video-1' AND event_id = 'ev-2'").run();
      if (drift === "case") sqlite.prepare("UPDATE video_events SET event_id = 'EV-1' WHERE video_id = 'video-1' AND event_id = 'ev-1'").run();
      sqlite.exec("BEGIN");
      sqlite.prepare("INSERT INTO probe VALUES ('member-write')").run();
      const result = sqlite.prepare("UPDATE videos SET collaboration_type=?, updated_at=? WHERE " + calls[0].query.sql).run("collab", 12345, ...calls[0].query.params);
      assert.equal(result.changes, drift === "none" ? 1 : 0);
      if (drift === "none") { sqlite.exec("COMMIT"); assert.equal(sqlite.prepare("SELECT count(*) AS n FROM probe").get().n, 1); }
      else { sqlite.exec("ROLLBACK"); assert.equal(sqlite.prepare("SELECT count(*) AS n FROM probe").get().n, 0); }
    }
  } finally { sqlite.close(); }
});
