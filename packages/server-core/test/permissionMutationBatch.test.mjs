import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { buildPermissionMutationBatch } from "../src/video/permissionMutationBatch.ts";
import { planVideoPermissionChanges } from "../src/video/permissionPlan.ts";

const dialect = new SQLiteSyncDialect();
const member = (id, xid, isPublic, canEdit) => ({
  id, video_id: "v1", x_user_id: xid, name: id, role: null, comment: null,
  order_index: 0, can_edit: canEdit, is_public_member: isPublic,
  edit_granted_by_auth_user_id: null, edit_granted_at: null, edit_updated_at: null,
});
function collector() {
  const queries = [];
  return {
    db: { run: (stmt) => {
      const query = dialect.sqlToQuery(stmt);
      queries.push(query);
      return { query };
    }},
    queries,
  };
}
function makePlan(intents, rows, profiles, count) {
  return planVideoPermissionChanges({
    intents: new Map(intents), rowsByXid: new Map(rows),
    existingProfileIds: new Set(profiles),
    actorId: "actor", videoId: "v1", now: 1700000000,
    notify: true, makeMemberId: () => "new-member",
    currentHiddenEditorCount: count,
  });
}

test("SA-084 D1 mutation plan preserves guard-before-DML order and exact changes assertions", () => {
  const publicRow = member("pub", "alice", 1, 0);
  const hiddenRow = member("hidden", "charlie", 0, 1);
  const plan = makePlan([
    ["alice", { displayName: "Alice", intent: "on" }],
    ["bob", { displayName: "Bob", intent: "on" }],
    ["charlie", { displayName: "Charlie", intent: "off" }],
  ], [
    ["alice", [publicRow]],
    ["charlie", [hiddenRow]],
  ], ["alice", "charlie"], 1);
  const c = collector();
  const out = buildPermissionMutationBatch(c.db, {
    videoId: "v1", xids: ["alice", "bob", "charlie"], grantXids: ["alice", "bob"],
    existingRows: [publicRow, hiddenRow], currentHiddenEditorCount: 1, plan,
  });
  assert.equal(out.statements.length, 6);
  assert.deepEqual(out.expectedChanges, [null, null, 1, 1, 1, 1]);
  assert.equal(c.queries.length, 6, "none of the statements is executed by the builder");
  assert.match(c.queries[0].sql, /SELECT CASE/);
  assert.match(c.queries[0].sql, /video_members/);
  assert.match(c.queries[1].sql, /SELECT CASE/);
  assert.match(c.queries[2].sql, /INSERT INTO x_users/i);
  assert.match(c.queries[3].sql, /UPDATE video_members/i);
  assert.match(c.queries[4].sql, /INSERT INTO video_members/i);
  assert.match(c.queries[5].sql, /DELETE FROM video_members/i);
  assert.equal(c.queries[0].params.includes("v1"), true);
});

test("SA-084 public-only editor grant avoids hidden count guard, bulk insert and deletion", () => {
  const old = member("pub", "alice", 1, 0);
  const plan = makePlan([
    ["alice", { displayName: "Alice", intent: "on" }],
  ], [["alice", [old]]], ["alice"], 100);
  const c = collector();
  const out = buildPermissionMutationBatch(c.db, {
    videoId: "v1", xids: ["alice"], grantXids: ["alice"], existingRows: [old],
    currentHiddenEditorCount: 100, plan,
  });
  assert.deepEqual(out.expectedChanges, [null, 1]);
  assert.equal(out.statements.length, 2);
  assert.match(c.queries[1].sql, /UPDATE video_members/i);
});

test("SA-084 pure builder never interpolates malicious X ID into SQL text", () => {
  const id = "alice'); DROP TABLE video_members;--";
  const plan = makePlan([
    [id, { displayName: "Alice", intent: "off" }],
  ], [], [id], 0);
  const c = collector();
  buildPermissionMutationBatch(c.db, {
    videoId: "v1", xids: [id], grantXids: [], existingRows: [],
    currentHiddenEditorCount: 0, plan,
  });
  assert.equal(c.queries.length, 1);
  assert.equal(c.queries[0].sql.includes("DROP TABLE"), false);
  assert.ok(c.queries[0].params.some(p => typeof p === "string" && p.includes("DROP TABLE")));
});

test("SA-084 no-op permission intent retains only snapshot CAS and schedules no DML", () => {
  const old = member("pub", "alice", 1, 1);
  const plan = makePlan([
    ["alice", { displayName: "Alice", intent: "on" }],
  ], [["alice", [old]]], ["alice"], 0);
  const c = collector();
  const out = buildPermissionMutationBatch(c.db, {
    videoId: "v1", xids: ["alice"], grantXids: ["alice"], existingRows: [old],
    currentHiddenEditorCount: 0, plan,
  });
  assert.deepEqual(out.expectedChanges, [null]);
  assert.equal(out.statements.length, 1);
  assert.equal(c.queries.length, 1);
  assert.match(c.queries[0].sql, /SELECT CASE/);
  assert.doesNotMatch(c.queries[0].sql, /INSERT INTO|UPDATE video_members|DELETE FROM/i);
});

test("SA-084 new pending X profile requires exact DML row-change assertion", () => {
  const plan = makePlan([
    ["new-x", { displayName: "New", intent: "on" }],
  ], [], [], 0);
  const c = collector();
  const out = buildPermissionMutationBatch(c.db, {
    videoId: "v1", xids: ["new-x"], grantXids: ["new-x"], existingRows: [],
    currentHiddenEditorCount: 0, plan,
  });
  const index = c.queries.findIndex(q => /INSERT INTO x_users/i.test(q.sql));
  assert.ok(index > 0, "profile INSERT must occur after a snapshot guard");
  assert.equal(out.expectedChanges[index], 1, "zero changed rows must fail the enclosing strict transaction");
  assert.ok(c.queries[index].params.some(p => typeof p === "string" && p.includes('"id":"new-x"')), "bulk X profile must be bound as JSON");
});

test("SA-084 shared batch: raced rejection of an existing X profile rolls back the grant and prior outbox writes", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT);
    CREATE TABLE video_members (
      id TEXT PRIMARY KEY, video_id TEXT, x_user_id TEXT, name TEXT,
      role TEXT, comment TEXT, order_index INTEGER, can_edit INTEGER,
      is_public_member INTEGER, edit_granted_by_auth_user_id TEXT,
      edit_granted_at INTEGER, edit_updated_at INTEGER
    ); CREATE TABLE notification_outbox (id TEXT PRIMARY KEY)`);
    const original = member("pub", "alice", 1, 0);
    const insert = sqlite.prepare(`INSERT INTO video_members VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const values = row => [
      row.id, row.video_id, row.x_user_id, row.name, row.role, row.comment,
      row.order_index, row.can_edit, row.is_public_member,
      row.edit_granted_by_auth_user_id, row.edit_granted_at, row.edit_updated_at,
    ];
    insert.run(...values(original));
    sqlite.prepare("INSERT INTO x_users (id, approval_status) VALUES (?, ?)").run("alice", "approved");
    const plan = makePlan([
      ["alice", { displayName: "Alice", intent: "on" }],
    ], [["alice", [original]]], ["alice"], 0);
    const c = collector();
    const batch = buildPermissionMutationBatch(c.db, {
      videoId: "v1", xids: ["alice"], grantXids: ["alice"],
      existingRows: [original], currentHiddenEditorCount: 0, plan,
    });
    assert.deepEqual(batch.expectedChanges, [null, 1], "profile freshness stays inside the existing member CAS statement");
    assert.equal(batch.statements.length, 2, "no extra D1 batch statement is added");
    const execute = () => {
      c.queries.forEach((query, index) => {
        const stmt = sqlite.prepare(query.sql);
        if (batch.expectedChanges[index] === null) stmt.get(...query.params);
        else assert.equal(stmt.run(...query.params).changes, batch.expectedChanges[index]);
      });
    };

    // A separate moderation write rejects the existing profile after preflight.
    sqlite.exec("UPDATE x_users SET approval_status = 'rejected' WHERE id = 'alice'");
    sqlite.exec("BEGIN");
    try {
      sqlite.exec("INSERT INTO notification_outbox VALUES ('should-rollback')");
      assert.throws(execute, /./, "grant must not commit from a stale approved-profile snapshot");
    } finally {
      sqlite.exec("ROLLBACK");
    }
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notification_outbox").get().n, 0);
    assert.equal(sqlite.prepare("SELECT can_edit FROM video_members WHERE id = 'pub'").get().can_edit, 0);
    assert.equal(sqlite.prepare("SELECT approval_status FROM x_users WHERE id = 'alice'").get().approval_status, "rejected");
  } finally {
    sqlite.close();
  }
});

test("SA-084 shared batch: SQLite stale snapshot aborts earlier outbox write, fresh grant commits", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT);
    CREATE TABLE video_members (
      id TEXT PRIMARY KEY, video_id TEXT, x_user_id TEXT, name TEXT,
      role TEXT, comment TEXT, order_index INTEGER, can_edit INTEGER,
      is_public_member INTEGER, edit_granted_by_auth_user_id TEXT,
      edit_granted_at INTEGER, edit_updated_at INTEGER
    ); CREATE TABLE notification_outbox (id TEXT PRIMARY KEY)`);
    const original = member("pub", "alice", 1, 0);
    const insert = sqlite.prepare(`INSERT INTO video_members VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const values = row => [
      row.id, row.video_id, row.x_user_id, row.name, row.role, row.comment,
      row.order_index, row.can_edit, row.is_public_member,
      row.edit_granted_by_auth_user_id, row.edit_granted_at, row.edit_updated_at,
    ];
    insert.run(...values(original));
    sqlite.prepare("INSERT INTO x_users (id, approval_status) VALUES (?, ?)").run("alice", "approved");
    const plan = makePlan([
      ["alice", { displayName: "Alice", intent: "on" }],
    ], [["alice", [original]]], ["alice"], 0);
    const c = collector();
    const batch = buildPermissionMutationBatch(c.db, {
      videoId: "v1", xids: ["alice"], grantXids: ["alice"], existingRows: [original],
      currentHiddenEditorCount: 0, plan,
    });
    assert.deepEqual(batch.expectedChanges, [null, 1]);
    const execute = () => {
      c.queries.forEach((query, index) => {
        const stmt = sqlite.prepare(query.sql);
        if (batch.expectedChanges[index] === null) {
          stmt.get(...query.params);
        } else {
          assert.equal(stmt.run(...query.params).changes, batch.expectedChanges[index]);
        }
      });
    };
    // A competing writer changes the row after our preflight read.
    sqlite.exec("UPDATE video_members SET edit_updated_at = 42 WHERE id = 'pub'");
    sqlite.exec("BEGIN");
    try {
      sqlite.exec("INSERT INTO notification_outbox VALUES ('should-rollback')");
      assert.throws(execute, /./);
    } finally {
      sqlite.exec("ROLLBACK");
    }
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notification_outbox").get().n, 0);
    assert.equal(sqlite.prepare("SELECT can_edit FROM video_members WHERE id = 'pub'").get().can_edit, 0);
    // Restore the observed snapshot and verify the same shared plan commits.
    sqlite.exec("UPDATE video_members SET edit_updated_at = NULL WHERE id = 'pub'");
    sqlite.exec("BEGIN");
    try {
      execute();
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
    assert.equal(sqlite.prepare("SELECT can_edit FROM video_members WHERE id = 'pub'").get().can_edit, 1);
  } finally {
    sqlite.close();
  }
});


test("SA-084 shared batch rejects mutation targets outside its guarded member set before SQL preparation", () => {
  const pub = member("pub", "alice", 1, 0);
  const hidden = member("hidden", "charlie", 0, 1);
  const valid = makePlan([
    ["alice", { displayName: "Alice", intent: "on" }],
    ["bob", { displayName: "Bob", intent: "on" }],
    ["charlie", { displayName: "Charlie", intent: "off" }],
  ], [["alice", [pub]], ["charlie", [hidden]]], ["alice", "charlie"], 1);
  const base = { videoId: "v1", xids: ["alice", "bob", "charlie"],
    grantXids: ["alice", "bob"], existingRows: [pub, hidden],
    currentHiddenEditorCount: 1, plan: valid };
  const update = valid.updateRows[0];
  const insert = valid.insertHiddenRows[0];
  const cases = [
    { existingRows: [pub, hidden, { ...pub }] },
    { existingRows: [pub, { ...hidden, video_id: "v2" }] },
    { plan: { ...valid, updateRows: [{ ...update, id: "other-video-member", video_id: "v2" }] } },
    { plan: { ...valid, updateRows: [{ ...update, id: "unselected-same-video-member" }] } },
    { plan: { ...valid, updateRows: [{ ...update, video_id: "v2" }] } },
    { plan: { ...valid, updateRows: [{ ...update, name: "not written by permission SQL" }] } },
    { plan: { ...valid, updateRows: [{ ...update, is_public_member: 0 }] } },
    { plan: { ...valid, updateRows: [update, update] } },
    { plan: { ...valid, updateRows: Array(1) } },
    { plan: { ...valid, deleteHiddenIds: ["unselected-hidden"] } },
    { plan: { ...valid, deleteHiddenIds: ["pub"] } },
    { plan: { ...valid, deleteHiddenIds: ["hidden", "hidden"] } },
    { plan: { ...valid, updateRows: [update, { ...hidden, can_edit: 0 }] } },
    { plan: { ...valid, insertHiddenRows: [{ ...insert, video_id: "v2" }] } },
    { plan: { ...valid, insertHiddenRows: [{ ...insert, is_public_member: 1 }] } },
    { plan: { ...valid, insertHiddenRows: [{ ...insert, id: "pub" }] } },
    { plan: { ...valid, insertHiddenRows: [{ ...insert, id: "hidden" }] } },
    { plan: { ...valid, insertHiddenRows: [insert, insert] } },
  ];
  for (const overrides of cases) {
    const c = collector();
    assert.throws(() => buildPermissionMutationBatch(c.db, { ...base, ...overrides }),
      /permission_mutation_target_mismatch/);
    assert.equal(c.queries.length, 0);
  }
  const c = collector();
  assert.deepEqual(buildPermissionMutationBatch(c.db, base).expectedChanges,
    [null, null, 1, 1, 1, 1]);
  assert.equal(c.queries.length, 6);
});
