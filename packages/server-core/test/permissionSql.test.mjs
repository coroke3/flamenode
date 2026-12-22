import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import {
  buildHiddenEditorCountGuardSql,
  buildHiddenMemberBulkDeleteSql,
  buildMemberPermissionBulkUpdateSql,
  buildPermissionSetGuardSql,
  buildXUsersBulkInsertSql,
} from "../src/video/permissionSql.ts";

const dialect = new SQLiteSyncDialect();
const COLS = [
  "id", "video_id", "x_user_id", "name", "role", "comment",
  "order_index", "can_edit", "is_public_member",
  "edit_granted_by_auth_user_id", "edit_granted_at", "edit_updated_at",
];
const member = (id, videoId, xId, overrides = {}) => ({
  id, video_id: videoId, x_user_id: xId, name: id, role: null, comment: null,
  order_index: 0, can_edit: 1, is_public_member: 1,
  edit_granted_by_auth_user_id: null, edit_granted_at: null,
  edit_updated_at: null, ...overrides,
});

function world() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("CREATE TABLE video_members (" + COLS.map((c) => (
    '"' + c + '" ' + (["order_index", "can_edit", "is_public_member",
      "edit_granted_at", "edit_updated_at"].includes(c) ? "INTEGER" : "TEXT")
  )).join(", ") + ")");
  sqlite.exec(`CREATE TABLE x_users (
    id TEXT PRIMARY KEY, x_name TEXT, icon_url TEXT, profile_text TEXT,
    portfolio_contact TEXT, youtube_channel_url TEXT, other_social_links TEXT,
    creative_start_date TEXT, approval_status TEXT
  )`);
  sqlite.exec(`CREATE TABLE videos (
    id TEXT PRIMARY KEY, creator_x_user_id TEXT, primary_event_id TEXT,
    visibility_status TEXT, submitted_by_user_id TEXT, title TEXT
  )`);
  sqlite.exec("CREATE TABLE video_events (video_id TEXT NOT NULL, event_id TEXT NOT NULL, PRIMARY KEY(video_id,event_id))");
  const add = (row) => sqlite.prepare(
    "INSERT INTO video_members (" + COLS.join(", ") + ") VALUES (" +
      COLS.map(() => "?").join(", ") + ")",
  ).run(...COLS.map((key) => row[key]));
  const execGuard = (condition) => {
    const query = dialect.sqlToQuery(condition);
    return sqlite.prepare(query.sql).get(...query.params);
  };
  return { sqlite, add, execGuard };
}

test("MIG-0650 SA-082..084: CAS guard ignores other videos, but detects a changed member", () => {
  const w = world();
  try {
    const before = member("m1", "v1", "ALICE");
    w.add(before);
    w.add(member("m2", "v2", "alice"));
    const guard = buildPermissionSetGuardSql("v1", ["alice"], [before]);
    assert.doesNotThrow(() => w.execGuard(guard));
    w.sqlite.prepare("UPDATE video_members SET can_edit = 0 WHERE id = 'm1'").run();
    assert.throws(() => w.execGuard(guard), /./, "changed permission snapshot must fail closed");
    w.sqlite.prepare("UPDATE video_members SET can_edit = 1 WHERE id = 'm1'").run();
    assert.doesNotThrow(() => w.execGuard(guard));
    w.add(member("m3", "v1", "alice"));
    assert.throws(() => w.execGuard(guard), /./, "concurrent member insertion must fail CAS");
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 SA-082..084: empty selected X IDs match no rows, case-insensitive selection", () => {
  const w = world();
  try {
    w.add(member("m1", "v1", "BoB"));
    assert.doesNotThrow(() => w.execGuard(buildPermissionSetGuardSql("v1", [], [])));
    assert.doesNotThrow(() => w.execGuard(buildPermissionSetGuardSql(
      "v1", ["bOb"], [member("m1", "v1", "BoB")],
    )));
    assert.throws(() => w.execGuard(buildPermissionSetGuardSql(
      "v1", ["BoB"], [],
    )), /./, "empty expected snapshot must not authorize a real row");
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 SA-082..084: hidden editor count is an atomic fail-closed precondition", () => {
  const w = world();
  try {
    w.add(member("p1", "v1", "public", { is_public_member: 1 }));
    w.add(member("h1", "v1", "secret", { is_public_member: 0 }));
    w.add(member("other", "v2", "secret", { is_public_member: 0 }));
    const guard = buildHiddenEditorCountGuardSql("v1", 1);
    assert.doesNotThrow(() => w.execGuard(guard));
    w.add(member("h2", "v1", "second", { is_public_member: 0 }));
    assert.throws(() => w.execGuard(guard), /./, "hidden editor race must fail closed");
    assert.doesNotThrow(() => w.execGuard(buildHiddenEditorCountGuardSql("v1", 2)));
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 SA-082..084: bulk permission patch updates only listed rows", () => {
  const w = world();
  try {
    w.add(member("m1", "v1", "alice"));
    w.add(member("m2", "v1", "bob"));
    w.add(member("m3", "v2", "alice"));
    const after = member("m1", "v1", "alice", {
      can_edit: 0, edit_updated_at: 1730000000,
    });
    const q = dialect.sqlToQuery(buildMemberPermissionBulkUpdateSql([after]));
    const result = w.sqlite.prepare(q.sql).run(...q.params);
    assert.equal(result.changes, 1);
    assert.deepEqual(
      w.sqlite.prepare("SELECT id, can_edit FROM video_members ORDER BY id").all().map((row) => ({ ...row })),
      [{ id: "m1", can_edit: 0 }, { id: "m2", can_edit: 1 }, { id: "m3", can_edit: 1 }],
    );
    const empty = dialect.sqlToQuery(buildMemberPermissionBulkUpdateSql([]));
    assert.equal(w.sqlite.prepare(empty.sql).run(...empty.params).changes, 0);
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 SA-082..084: hidden removal is bounded by video ID and public flag", () => {
  const w = world();
  try {
    w.add(member("public", "v1", "alice"));
    w.add(member("hidden", "v1", "bob", { is_public_member: 0 }));
    w.add(member("elsewhere", "v2", "carol", { is_public_member: 0 }));
    const q = dialect.sqlToQuery(buildHiddenMemberBulkDeleteSql(
      "v1", ["hidden", "public", "elsewhere"],
    ));
    assert.equal(w.sqlite.prepare(q.sql).run(...q.params).changes, 1);
    assert.deepEqual(
      w.sqlite.prepare("SELECT id FROM video_members ORDER BY id").all().map((row) => ({ ...row })),
      [{ id: "elsewhere" }, { id: "public" }],
    );
    const empty = dialect.sqlToQuery(buildHiddenMemberBulkDeleteSql("v1", []));
    assert.equal(w.sqlite.prepare(empty.sql).run(...empty.params).changes, 0);
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 SA-082..084: rejected existing profile after preflight aborts grant CAS but not revoke CAS", () => {
  const w = world();
  try {
    const before = member("m1", "v1", "ALICE");
    w.add(before);
    w.sqlite.prepare("INSERT INTO x_users (id, approval_status) VALUES (?, ?)").run("alice", "approved");
    const grantGuard = buildPermissionSetGuardSql("v1", ["alice"], [before], ["ALICE"]);
    assert.doesNotThrow(() => w.execGuard(grantGuard), "approved profile passes the grant precondition");

    // A different request rejects the profile after this request's preflight.
    w.sqlite.prepare("UPDATE x_users SET approval_status = 'rejected' WHERE id = ?").run("alice");
    w.sqlite.exec("CREATE TABLE notification_outbox (id TEXT PRIMARY KEY)");
    w.sqlite.exec("BEGIN");
    w.sqlite.exec("INSERT INTO notification_outbox VALUES ('pending-notice')");
    try {
      assert.throws(() => w.execGuard(grantGuard), /./, "stale grant must fail closed inside the atomic batch");
    } finally {
      w.sqlite.exec("ROLLBACK");
    }
    assert.deepEqual(w.sqlite.prepare("SELECT id FROM notification_outbox").all(), []);
    assert.equal(w.sqlite.prepare("SELECT can_edit FROM video_members WHERE id = 'm1'").get().can_edit, 1);
    assert.equal(w.sqlite.prepare("SELECT approval_status FROM x_users WHERE id = 'alice'").get().approval_status, "rejected");

    // Revoke-only work keeps CURRENT's ability to remove an existing grant.
    assert.doesNotThrow(() => w.execGuard(buildPermissionSetGuardSql("v1", ["alice"], [before], [])));
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 SA-082..084: X profile bulk upsert never revives rejected status", () => {
  const w = world();
  try {

    w.sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, ?)")
      .run("rejected", "Original", "rejected");
    const inserts = [
      { id: "rejected", x_name: "Overwritten", approval_status: "pending" },
      { id: "new", x_name: "New", approval_status: "pending" },
    ];
    const q = dialect.sqlToQuery(buildXUsersBulkInsertSql(inserts));
    w.sqlite.prepare(q.sql).run(...q.params);
    assert.deepEqual(
      w.sqlite.prepare("SELECT id, x_name, approval_status FROM x_users ORDER BY id").all().map((row) => ({ ...row })),
      [
        { id: "new", x_name: "New", approval_status: "pending" },
        { id: "rejected", x_name: "Original", approval_status: "rejected" },
      ],
    );
    const repeat = w.sqlite.prepare(q.sql).run(...q.params);
    assert.ok(repeat.changes <= 1, "rejected X identity must not be overwritten");
    assert.deepEqual(
      w.sqlite.prepare("SELECT id, x_name, approval_status FROM x_users ORDER BY id").all().map((row) => ({ ...row })),
      [
        { id: "new", x_name: "New", approval_status: "pending" },
        { id: "rejected", x_name: "Original", approval_status: "rejected" },
      ],
      "repeated upsert must not change the rejected or existing identity",
    );
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 SA-082..084: stale permission CAS aborts an entire SQLite mutation transaction", () => {
  const w = world();
  try {
    const before = member("member-1", "video-1", "alice");
    w.add(before);
    w.sqlite.exec("CREATE TABLE notification_outbox (id TEXT PRIMARY KEY)");
    const stale = buildPermissionSetGuardSql("video-1", ["alice"], [before]);
    w.sqlite.exec("UPDATE video_members SET can_edit = 0 WHERE id = 'member-1'");

    w.sqlite.exec("BEGIN");
    // An earlier write must also be undone when an in-batch CAS fails.
    w.sqlite.exec("INSERT INTO notification_outbox (id) VALUES ('pending-notice')");
    try {
      assert.throws(() => w.execGuard(stale), /./);
    } finally {
      w.sqlite.exec("ROLLBACK");
    }
    assert.deepEqual(w.sqlite.prepare("SELECT id FROM notification_outbox").all(), []);
    assert.equal(
      w.sqlite.prepare("SELECT can_edit FROM video_members WHERE id = ?").get("member-1").can_edit,
      0,
      "the concurrent update must remain, rather than being overwritten",
    );
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 SA-082..084: exact permission CAS permits the matched SQLite write transaction", () => {
  const w = world();
  try {
    const before = member("member-1", "video-1", "alice");
    const after = member("member-1", "video-1", "alice", { can_edit: 0 });
    w.add(before);
    const query = dialect.sqlToQuery(buildMemberPermissionBulkUpdateSql([after]));
    w.sqlite.exec("BEGIN");
    try {
      w.execGuard(buildPermissionSetGuardSql("video-1", ["ALICE"], [before]));
      assert.equal(w.sqlite.prepare(query.sql).run(...query.params).changes, 1);
      w.sqlite.exec("COMMIT");
    } catch (error) {
      w.sqlite.exec("ROLLBACK");
      throw error;
    }
    assert.equal(
      w.sqlite.prepare("SELECT can_edit FROM video_members WHERE id = ?").get("member-1").can_edit,
      0,
    );
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 rejected X profile race rolls back preceding writes in one strict transaction", () => {
  const w = world();
  try {

    w.sqlite.exec("CREATE TABLE notification_outbox (id TEXT PRIMARY KEY)");
    // The preflight observed no profile, but a competing writer rejected it.
    w.sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, ?)")
      .run("raced", "Rejected", "rejected");
    const query = dialect.sqlToQuery(buildXUsersBulkInsertSql([
      { id: "raced", x_name: "Pending", approval_status: "pending" },
    ]));
    w.sqlite.exec("BEGIN");
    try {
      w.sqlite.exec("INSERT INTO notification_outbox (id) VALUES ('queued')");
      const result = w.sqlite.prepare(query.sql).run(...query.params);
      // Same exact expectedChanges=1 gate as the permission mutation batch.
      if (result.changes !== 1) throw new Error("strict expectedChanges mismatch");
      w.sqlite.exec("COMMIT");
      assert.fail("rejected identity must abort the strict mutation");
    } catch (error) {
      w.sqlite.exec("ROLLBACK");
      assert.match(String(error), /strict expectedChanges mismatch/);
    }
    assert.deepEqual(w.sqlite.prepare("SELECT id FROM notification_outbox").all(), []);
    assert.deepEqual(
      { ...w.sqlite.prepare("SELECT x_name, approval_status FROM x_users WHERE id = ?").get("raced") },
      { x_name: "Rejected", approval_status: "rejected" },
    );
  } finally {
    w.sqlite.close();
  }
});

test("MIG-0650 SA-082..084 target witness rejects late video changes in the same permission CAS", () => {
  for (const initial of [
    ["x_owner", "ev1", "public", "u_owner", "title"],
    [null, null, "private", "u_owner", "題名"],
  ]) {
    const w = world();
    try {
      const keys = ["creator_x_user_id", "primary_event_id", "visibility_status", "submitted_by_user_id", "title"];
      const snapshot = { id: "v1", ...Object.fromEntries(keys.map((key, i) => [key, initial[i]])) };
      w.sqlite.prepare("INSERT INTO videos VALUES (?, ?, ?, ?, ?, ?)").run("v1", ...initial);
      w.sqlite.prepare("INSERT INTO videos VALUES (?, ?, ?, ?, ?, ?)").run("v2", ...initial);
      const row = member("m1", "v1", "alice");
      w.add(row);
      const guard = buildPermissionSetGuardSql("v1", ["alice"], [row], [], snapshot);
      const legacy = buildPermissionSetGuardSql("v1", ["alice"], [row]);
      assert.doesNotThrow(() => w.execGuard(guard));
      assert.throws(() => buildPermissionSetGuardSql("v1", ["alice"], [row], [], {...snapshot, id:"v2"}),
        /permission_mutation_target_mismatch/);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i], other = initial[i] === null ? "changed" : null;
        w.sqlite.prepare("UPDATE videos SET " + key + "=? WHERE id='v2'").run(other);
        assert.doesNotThrow(() => w.execGuard(guard), "unrelated video must not invalidate target");
        w.sqlite.prepare("UPDATE videos SET " + key + "=? WHERE id='v1'").run(other);
        assert.doesNotThrow(() => w.execGuard(legacy), "legacy member CAS does not witness video");
        assert.throws(() => w.execGuard(guard), /./, key);
        w.sqlite.prepare("UPDATE videos SET " + key + "=? WHERE id='v1'").run(initial[i]);
        assert.doesNotThrow(() => w.execGuard(guard));
      }
      w.sqlite.prepare("DELETE FROM videos WHERE id='v1'").run();
      assert.throws(() => w.execGuard(guard), /./, "missing target");
    } finally { w.sqlite.close(); }
  }
});

test("MIG-0650 SA-082..084: bounded permission CAS still detects every excess or missing selected row", () => {
  for (const count of [0, 1, 20, 200]) {
    const w = world();
    try {
      const rows = Array.from({ length: count }, (_, i) =>
        member("m-" + String(i).padStart(3, "0") + (i % 2 ? "😀" : "é"), "v1",
          i % 2 ? "ALICE" : "alice", { comment: "日本語\u0000tail" }));
      for (const row of rows) w.add(row);
      w.add(member("outside-video", "v2", "alice"));
      w.add(member("outside-selection", "v1", "bob"));
      const guard = buildPermissionSetGuardSql("v1", ["alice"], [...rows].reverse());
      const compiled = dialect.sqlToQuery(guard);
      assert.match(compiled.sql, /ORDER BY id ASC\s+LIMIT \?/);
      assert.ok(compiled.params.includes(count + 1));
      assert.doesNotThrow(() => w.execGuard(guard), "exact selected rows");
      for (const id of ["!first", "zz-last"]) {
        w.add(member(id, "v1", "ALICE"));
        assert.throws(() => w.execGuard(guard), /./, "surplus row " + id);
        w.sqlite.prepare("DELETE FROM video_members WHERE id=?").run(id);
        assert.doesNotThrow(() => w.execGuard(guard));
      }
      // A large late insert cannot be truncated into a successful CAS.
      for (let i = 0; i < 257; i++) w.add(member("zz-extra-" + i, "v1", "alice"));
      assert.throws(() => w.execGuard(guard), /./, "surplus selected rows");
      w.sqlite.prepare("DELETE FROM video_members WHERE id LIKE 'zz-extra-%'").run();
      if (count > 0) {
        w.sqlite.prepare("DELETE FROM video_members WHERE id=?").run(rows[0].id);
        assert.throws(() => w.execGuard(guard), /./, "missing selected row");
        w.add(rows[0]);
        w.sqlite.prepare("UPDATE video_members SET can_edit=0 WHERE id=?").run(rows[0].id);
        assert.throws(() => w.execGuard(guard), /./, "same-cardinality changed row");
        w.sqlite.prepare("UPDATE video_members SET can_edit=1 WHERE id=?").run(rows[0].id);
      }
      assert.doesNotThrow(() => w.execGuard(guard), "restored matching set");
    } finally { w.sqlite.close(); }
  }
});

test("SA-082..084 public fanout CAS witnesses exact raw event set and preserves legacy SQL", () => {
  const w = world();
  try {
    const row = member("m1", "v1", "alice");
    w.add(row);
    const video = { id: "v1", creator_x_user_id: "owner", primary_event_id: "primary",
      visibility_status: "public", submitted_by_user_id: "u", title: "Title" };
    w.sqlite.prepare("INSERT INTO videos VALUES (?,?,?,?,?,?)")
      .run(...Object.values(video));
    const insert = w.sqlite.prepare("INSERT INTO video_events VALUES (?,?)");
    const del = w.sqlite.prepare("DELETE FROM video_events WHERE video_id=? AND event_id=?");
    const legacy = buildPermissionSetGuardSql("v1", ["alice"], [row], [], video);
    for (const ids of [[], ["e"], ["e", "primary", ""], Array.from({length:8}, (_,i)=>"e"+i),
      ["", ...Array.from({length:8}, (_,i)=>"e"+i)]]) {
      w.sqlite.prepare("DELETE FROM video_events").run();
      for (const id of ids) insert.run("v1", id);
      const guard = buildPermissionSetGuardSql("v1", ["alice"], [row], [], video, [...ids].reverse());
      assert.equal(dialect.sqlToQuery(guard).params.length, dialect.sqlToQuery(legacy).params.length + 5);
      assert.doesNotThrow(() => w.execGuard(guard));
      insert.run("other", "e-other");
      assert.doesNotThrow(() => w.execGuard(guard));
      insert.run("v1", "phantom");
      assert.throws(() => w.execGuard(guard), /malformed JSON/i);
      assert.doesNotThrow(() => w.execGuard(legacy), "legacy CURRENT caller unchanged");
      del.run("v1", "phantom");
      if (ids.length) {
        del.run("v1", ids[0]);
        assert.throws(() => w.execGuard(guard), /malformed JSON/i);
        insert.run("v1", "replacement");
        assert.throws(() => w.execGuard(guard), /malformed JSON/i);
        del.run("v1", "replacement");
        insert.run("v1", ids[0]);
      }
      assert.doesNotThrow(() => w.execGuard(guard));
    }
    for (const invalid of [["e","e"], [null], Array.from({length:10}, (_,i)=>"x"+i)]) {
      assert.throws(() => buildPermissionSetGuardSql("v1", ["alice"], [row], [], video, invalid),
        /video_permission_event_receipt_invalid/);
    }
  } finally { w.sqlite.close(); }
});
