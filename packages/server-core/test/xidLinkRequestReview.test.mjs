import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/d1";
import { and, asc, eq, getTableColumns, isNull, or, sql } from "drizzle-orm";
import { buildXIdSlotBindCandidateQuery, XID_SLOT_BIND_PAGE_SIZE, beginXIdSlotBindAttempt, completeXIdSlotBind, planXIdLinkRequestApprovalDecision, pendingXIdRequestSnapshotCondition, planXIdAccountLinkInsert, planXIdAliasApproval, planXIdCanonicalApproval, planXIdInitialActiveSelection, planXIdLinkRejection, planXIdSiblingCancellation, groupXIdSlotBindChunks, planXIdSlotBindBatchBudget, planXIdSlotBindPage, planXIdSlotBindAttempt, planXIdSlotBindComplete, prepareXIdLinkRejectionMutation, prepareXIdReviewNotifications } from "../src/xid/linkRequestReview.ts";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { assertChanges } from "../src/audit/mutate.ts";
import { D1_RESERVED_CALLER_QUERIES, planD1AuditMutationBudget } from "../src/audit/mutateBudget.ts";
import { slots, users, xIdentityRequests, xUserAccountLinks, xUsers } from "@flamenode/db/schema";
import { expectedRowCondition } from "../src/audit/expectedRowCondition.ts";

// No D1 methods should run during planning; only the generated UPDATE is
// compiled. The SQLite fixture below tests its actual pending-status CAS.
const db = drizzle({
  prepare() { throw new Error("planning must not access D1"); },
  batch() { throw new Error("planning must not batch D1"); },
});
const request = {
  id: "req-1", request_type: "new_link", status: "pending",
  requested_by_auth_user_id: "applicant", requested_x_id: "candidate",
  updated_at: 10, decision_reason: null, decided_by_auth_user_id: null, decided_at: null,
};
const makePlan = (overrides = {}) => planXIdLinkRejection(db, {
  request, actorUserId: "reviewer", actorXUserId: "reviewer-x",
  reason: "", now: 20, notificationStatements: [], ...overrides,
});

test("SA-091 preserves exact CURRENT before/after audit and default reason", () => {
  const plan = makePlan();
  assert.equal(plan.mutationStatements.length, 1);
  assert.deepEqual(plan.expectedMutationChanges, [1]);
  assert.deepEqual(plan.audits, [{
    table_name: "x_identity_requests", target_id: "req-1", operation: "UPDATE",
    before: request, after: {
      ...request, status: "rejected", updated_at: 20,
      decision_reason: "X ID申請を却下", decided_by_auth_user_id: "reviewer", decided_at: 20,
    },
    actor_user_id: "reviewer", actor_x_user_id: "reviewer-x",
    reason: "X ID申請を却下", context: "x-identity-request", retention_class: "long_audit",
  }]);
  assert.equal(request.status, "pending");
  assert.equal(request.decision_reason, null);
  assert.notStrictEqual(plan.audits[0].before, request);
});

test("SA-091 preserves explicit null audit actor and optional notification order/count", () => {
  // The host creates real outbox statements; the planner retains identity and
  // order and allows idempotent outbox inserts to affect zero rows.
  const direct = { fixture: "direct-notification" };
  const channel = { fixture: "channel-notification" };
  for (const notifications of [[], [direct], [channel], [direct, channel]]) {
    const plan = makePlan({ reason: "manual decision", actorXUserId: null, notificationStatements: notifications });
    assert.equal(plan.audits[0].actor_x_user_id, null);
    assert.equal(plan.audits[0].reason, "manual decision");
    assert.equal(plan.audits[0].after.decision_reason, "manual decision");
    assert.deepEqual(plan.expectedMutationChanges, [1, ...notifications.map(() => null)]);
    assert.equal(plan.mutationStatements.length, 1 + notifications.length);
    notifications.forEach((statement, i) => assert.strictEqual(plan.mutationStatements[i + 1], statement));
    assert.equal(plan.notificationWakeSource, undefined, "host owns Queue wake");
  }
});

test("SA-091 refuses non-pending and merge/revert plans before any D1 access", () => {
  for (const bad of [
    { status: "approved" }, { status: "rejected" }, { status: "cancelled" },
    { request_type: "merge" }, { request_type: "revert_merge" },
  ]) {
    assert.throws(() => makePlan({ request: { ...request, ...bad } }), /Invalid link-request rejection plan/);
  }
});

test("SA-091 generated UPDATE executes once for exact pending ID, never overwrites terminal or other rows", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`CREATE TABLE x_identity_requests (
      id TEXT PRIMARY KEY, request_type TEXT NOT NULL, requested_by_auth_user_id TEXT NOT NULL,
      requested_x_id TEXT, status TEXT NOT NULL, updated_at INTEGER NOT NULL,
      decision_reason TEXT, decided_by_auth_user_id TEXT, decided_at INTEGER
    );
    INSERT INTO x_identity_requests VALUES ('req-1','new_link','applicant','candidate','pending',10,NULL,NULL,NULL);
    INSERT INTO x_identity_requests VALUES ('other','new_link','applicant','other','pending',11,NULL,NULL,NULL);`);
    const { sql, params } = makePlan({ reason: "rejected by reviewer" }).mutationStatements[0].toSQL();
    const update = sqlite.prepare(sql);
    assert.equal(Number(update.run(...params).changes), 1);
    assert.deepEqual({ ...sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='req-1'").get() }, {
      id: "req-1", request_type: "new_link", requested_by_auth_user_id: "applicant",
      requested_x_id: "candidate", status: "rejected", updated_at: 20, decision_reason: "rejected by reviewer",
      decided_by_auth_user_id: "reviewer", decided_at: 20,
    });
    assert.equal(Number(update.run(...params).changes), 0, "replay must fail expected-one CAS");
    assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id='other'").get().status, "pending");
    sqlite.exec("UPDATE x_identity_requests SET status='approved',updated_at=30 WHERE id='req-1'");
    assert.equal(Number(update.run(...params).changes), 0, "concurrent terminal decision must win");
    assert.equal(sqlite.prepare("SELECT updated_at FROM x_identity_requests WHERE id='req-1'").get().updated_at, 30);
  } finally {
    sqlite.close();
  }
});


test("SA-091 full pending snapshot CAS rejects target FK loss and other stale request fields", async () => {
  const row = {
    ...request, request_type: "alias", source_x_user_id: null, target_x_user_id: "target",
    parent_request_id: null, restore_snapshot_json: null, revert_deadline_at: null,
    slot_bind_status: "complete", slot_bind_attempt_count: 0, slot_bind_updated_at: null,
    requested_at: 9,
  };
  assert.deepEqual(Object.keys(row).sort(), Object.keys(getTableColumns(xIdentityRequests)).sort());
  const cases = [
    ["unchanged", "", true],
    ["target FK set null", "DELETE FROM x_users WHERE id='target'", false],
    ["changed requester", "UPDATE x_identity_requests SET requested_by_auth_user_id='other'", false],
    ["changed requested ID", "UPDATE x_identity_requests SET requested_x_id='different'", false],
    ["changed type", "UPDATE x_identity_requests SET request_type='new_link'", false],
    ["changed timestamp", "UPDATE x_identity_requests SET updated_at=11", false],
    ["changed decision metadata", "UPDATE x_identity_requests SET decision_reason='competing'", false],
    ["terminal status", "UPDATE x_identity_requests SET status='approved'", false],
    ["deleted request", "DELETE FROM x_identity_requests", false],
  ];
  const expectedAfter = {
    ...row, status: "rejected", updated_at: 20,
    decision_reason: "deny", decided_by_auth_user_id: "reviewer", decided_at: 20,
  };
  const expectedAudit = {
    table_name: "x_identity_requests", target_id: row.id, operation: "UPDATE",
    before: row, after: expectedAfter, actor_user_id: "reviewer", actor_x_user_id: null,
    reason: "deny", context: "x-identity-request", retention_class: "long_audit",
  };
  for (const [hasDm, hasChannel] of [[false, false], [true, false], [false, true], [true, true]]) {
    // Exercise the actual shared preparation consumed by the CURRENT host.
    // The injected outbox builders use synthetic SQLite rows, not the real
    // notification provider. Execute the returned statements, in their order.
    const notificationIds = [
      ...(hasDm ? ["xid_rejected:req-1"] : []),
      ...(hasChannel ? ["xid_reject_webhook:req-1"] : []),
    ];
    const buildOutbox = (dedupeKey) => ({
      statement: db.run(sql`INSERT OR IGNORE INTO outbox(id) VALUES (${dedupeKey})`),
    });
    const plan = await prepareXIdLinkRejectionMutation(db, {
      request: row, actorUserId: "reviewer", actorXUserId: null, reason: "deny", now: 20,
      buildDm: async ({ dedupeKey }) => hasDm ? buildOutbox(dedupeKey) : null,
      loadChannel: async () => ({
        resolveActor: async () => null,
        build: async ({ dedupeKey }) => hasChannel ? buildOutbox(dedupeKey) : null,
      }),
    });
    assert.deepEqual(plan.audits, [expectedAudit]);
    assert.deepEqual(plan.expectedMutationChanges, [1, ...notificationIds.map(() => null)]);
    assert.equal(plan.notificationWakeSource, hasDm || hasChannel ? "admin" : undefined);
    assert.equal(plan.staticRebuildWakeSource, undefined);
    const query = plan.mutationStatements[0].toSQL();
    const dialect = new SQLiteSyncDialect();
    const check = dialect.sqlToQuery(assertChanges(plan.expectedMutationChanges[0]));
    const outboxQueries = plan.mutationStatements.slice(1).map(statement => dialect.sqlToQuery(statement.getSQL()));
    assert.deepEqual(outboxQueries.map(q => q.params), notificationIds.map(id => [id]));
    for (const [label, race, allowed] of cases) {
      for (const lateFailure of [false, true]) {
        const sqlite = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
        try {
          sqlite.exec(`CREATE TABLE x_users(id TEXT PRIMARY KEY);
            CREATE TABLE x_identity_requests (
              id TEXT PRIMARY KEY, request_type TEXT NOT NULL, requested_by_auth_user_id TEXT NOT NULL,
              requested_x_id TEXT, source_x_user_id TEXT, target_x_user_id TEXT REFERENCES x_users(id) ON DELETE SET NULL,
              parent_request_id TEXT, restore_snapshot_json TEXT, revert_deadline_at INTEGER,
              status TEXT NOT NULL, decision_reason TEXT, decided_by_auth_user_id TEXT, decided_at INTEGER,
              slot_bind_status TEXT NOT NULL, slot_bind_attempt_count INTEGER NOT NULL,
              slot_bind_updated_at INTEGER, requested_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            );
            CREATE TABLE outbox(id TEXT PRIMARY KEY);
            CREATE TABLE audit(receipt TEXT NOT NULL);
            INSERT INTO x_users VALUES ('target');`);
          const columns = Object.keys(row);
          sqlite.prepare("INSERT INTO x_identity_requests (" + columns.join(",") + ") VALUES (" +
            columns.map(() => "?").join(",") + ")").run(...columns.map(key => row[key]));
          if (race) sqlite.exec(race);
          if (lateFailure) sqlite.exec("CREATE TRIGGER abort_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'late failure'); END");
          const before = sqlite.prepare("SELECT * FROM x_identity_requests").all();
          sqlite.exec("BEGIN");
          const changes = Number(sqlite.prepare(query.sql).run(...query.params).changes);
          assert.equal(changes, allowed ? 1 : 0, label);
          if (!allowed) {
            assert.throws(() => sqlite.prepare(check.sql).get(...check.params), label);
            sqlite.exec("ROLLBACK");
          } else {
            sqlite.prepare(check.sql).get(...check.params);
            for (const q of outboxQueries) {
              assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), 1, label);
            }
            const persistAudit = () => sqlite.prepare("INSERT INTO audit VALUES(?)").run(JSON.stringify(plan.audits[0]));
            if (lateFailure) {
              assert.throws(persistAudit, /late failure/, label);
              sqlite.exec("ROLLBACK");
            } else {
              persistAudit();
              sqlite.exec("COMMIT");
            }
          }
          const committed = allowed && !lateFailure;
          assert.deepEqual(
            sqlite.prepare("SELECT id FROM outbox ORDER BY id").all().map(item => item.id),
            committed ? [...notificationIds].sort() : [],
            label,
          );
          const receipts = sqlite.prepare("SELECT receipt FROM audit").all();
          assert.deepEqual(receipts.map(item => JSON.parse(item.receipt)), committed ? [expectedAudit] : [], label);
          if (committed) {
            assert.deepEqual({ ...sqlite.prepare("SELECT * FROM x_identity_requests").get() }, expectedAfter, label);
            assert.equal(Number(sqlite.prepare(query.sql).run(...query.params).changes), 0, "replay must fail expected-one CAS");
          } else {
            assert.deepEqual(sqlite.prepare("SELECT * FROM x_identity_requests").all(), before, label);
          }
          assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), [], label);
        } finally { sqlite.close(); }
      }
    }
  }
});

const makeAliasPlan = (overrides = {}) => planXIdAliasApproval(db, {
  targetXUserId: "target", submittedXUserId: "candidate",
  actorUserId: "reviewer", actorXUserId: null, ...overrides,
});
const compileAlias = (plan) => new SQLiteSyncDialect().sqlToQuery(plan.statement.getSQL());

test("SA-090 alias planner preserves exact audit attribution and bound collision predicate", () => {
  for (const actorXUserId of [null, "reviewer-x"]) {
    const plan = makeAliasPlan({ actorXUserId });
    assert.equal(plan.expectedChanges, 1);
    assert.deepEqual(plan.audit, {
      table_name: "x_user_aliases", target_id: "target:candidate",
      operation: "CREATE", before: null,
      after: { x_user_id: "target", alias_x_id: "candidate" },
      actor_user_id: "reviewer", actor_x_user_id: actorXUserId,
      reason: "X名義の別名申請を承認", context: "x-identity-request",
      retention_class: "long_audit",
    });
    const query = compileAlias(plan);
    assert.deepEqual(query.params, ["target", "candidate", "target", "candidate", "candidate"]);
    assert.doesNotMatch(query.sql, /candidate|reviewer/);
  }
});

test("SA-090 alias conditional INSERT loses races and rolls back preceding mutation", () => {
  const cases = [
    ["approved", "", 1],
    ["missing target", "DELETE FROM x_users WHERE id='target'", 0],
    ["rejected target", "UPDATE x_users SET approval_status='rejected' WHERE id='target'", 0],
    ["pending target", "UPDATE x_users SET approval_status='pending' WHERE id='target'", 0],
    ["canonical collision", "INSERT INTO x_users VALUES (' @CaNdIdAtE ', 'rejected')", 0],
    ["alias collision", "INSERT INTO x_user_aliases VALUES ('other', ' @CaNdIdAtE ')", 0],
    ["exact alias replay", "INSERT INTO x_user_aliases VALUES ('target', 'candidate')", 0],
  ];
  const plan = makeAliasPlan();
  const q = compileAlias(plan);
  const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(plan.expectedChanges));
  for (const [label, race, expected] of cases) {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT NOT NULL);
        CREATE TABLE x_user_aliases (x_user_id TEXT NOT NULL, alias_x_id TEXT PRIMARY KEY);
        CREATE TABLE marker (n INTEGER NOT NULL);
        INSERT INTO x_users VALUES ('target','approved'), ('other','approved');
        INSERT INTO x_user_aliases VALUES ('other','unrelated');
        INSERT INTO marker VALUES (0);`);
      if (race) sqlite.exec(race);
      const before = sqlite.prepare("SELECT * FROM x_user_aliases ORDER BY alias_x_id").all();
      sqlite.exec("BEGIN");
      sqlite.exec("UPDATE marker SET n=1");
      assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), expected, label);
      if (expected === 1) {
        assert.doesNotThrow(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("COMMIT");
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 1);
        assert.equal(sqlite.prepare("SELECT x_user_id FROM x_user_aliases WHERE alias_x_id='candidate'").get().x_user_id, "target");
        assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), 0, "replay cannot insert twice");
      } else {
        assert.throws(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("ROLLBACK");
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 0, label);
        assert.deepEqual(sqlite.prepare("SELECT * FROM x_user_aliases ORDER BY alias_x_id").all(), before, label);
      }
      assert.equal(sqlite.prepare("SELECT x_user_id FROM x_user_aliases WHERE alias_x_id='unrelated'").get().x_user_id, "other");
    } finally { sqlite.close(); }
  }
});

const canonicalPlan = (xUser, actorXUserId = null) => planXIdCanonicalApproval(db, {
  effectiveXUserId: "candidate", xUser, actorUserId: "reviewer", actorXUserId,
});

test("SA-090 canonical approval preserves CURRENT insert/update/no-op and exact audit", () => {
  const created = {
    id: "candidate", x_name: "@candidate", icon_url: null, profile_text: null,
    portfolio_contact: null, youtube_channel_url: null, other_social_links: null,
    creative_start_date: null, approval_status: "approved",
  };
  const create = canonicalPlan(null);
  assert.equal(create.expectedChanges, 1);
  assert.deepEqual(create.statement.toSQL(), db.insert(xUsers).values(created).toSQL());
  assert.deepEqual(create.audit, {
    table_name: "x_users", target_id: "candidate", operation: "CREATE",
    before: null, after: created, actor_user_id: "reviewer", actor_x_user_id: null,
    reason: "新規X名義申請を承認", context: "x-identity-request",
    retention_class: "long_audit",
  });
  for (const status of ["pending", "rejected", "imported", "approved"]) {
    const row = { ...created, x_name: "Existing", profile_text: "keep", approval_status: status };
    const before = { ...row };
    const plan = canonicalPlan(row, "reviewer-x");
    if (status === "approved") {
      assert.equal(plan, null);
    } else {
      assert.equal(plan.expectedChanges, 1);
      assert.deepEqual(plan.statement.toSQL(), db.update(xUsers).set({ approval_status: "approved" })
        .where(expectedRowCondition({ expectedCurrent: row })).toSQL());
      assert.deepEqual(plan.audit, {
        table_name: "x_users", target_id: "candidate", operation: "UPDATE",
        before, after: { ...before, approval_status: "approved" },
        actor_user_id: "reviewer", actor_x_user_id: "reviewer-x",
        reason: "既存X名義の連携申請を承認", context: "x-identity-request",
        retention_class: "long_audit",
      });
      assert.notStrictEqual(plan.audit.before, row);
    }
    assert.deepEqual(row, before);
  }
});

test("SA-090 canonical approval CAS preserves newer rows and rolls back preceding mutation", () => {
  const row = { id: "candidate", x_name: "Original", approval_status: "rejected", profile_text: null };
  const plan = canonicalPlan(row);
  const q = plan.statement.toSQL();
  const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(plan.expectedChanges));
  for (const [label, race, expected] of [
    ["stable", null, 1],
    ["newer name", "UPDATE x_users SET x_name='Newer' WHERE id='candidate'", 0],
    ["newer profile", "UPDATE x_users SET profile_text='Newer' WHERE id='candidate'", 0],
    ["concurrent approval", "UPDATE x_users SET approval_status='approved' WHERE id='candidate'", 0],
    ["deleted", "DELETE FROM x_users WHERE id='candidate'", 0],
  ]) {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE x_users (id TEXT PRIMARY KEY, x_name TEXT, approval_status TEXT, profile_text TEXT);
        CREATE TABLE marker (n INTEGER NOT NULL);
        INSERT INTO x_users VALUES ('candidate','Original','rejected',NULL), ('other','Original','rejected',NULL);
        INSERT INTO marker VALUES (0);`);
      if (race) sqlite.exec(race);
      const before = sqlite.prepare("SELECT * FROM x_users ORDER BY id").all();
      sqlite.exec("BEGIN");
      sqlite.exec("UPDATE marker SET n=1");
      assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), expected, label);
      if (expected === 1) {
        assert.doesNotThrow(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("COMMIT");
        assert.equal(sqlite.prepare("SELECT approval_status FROM x_users WHERE id='candidate'").get().approval_status, "approved");
        assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), 0, "stale replay must not update");
      } else {
        assert.throws(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("ROLLBACK");
        assert.deepEqual(sqlite.prepare("SELECT * FROM x_users ORDER BY id").all(), before, label);
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 0, label);
      }
      assert.equal(sqlite.prepare("SELECT approval_status FROM x_users WHERE id='other'").get().approval_status, "rejected");
    } finally { sqlite.close(); }
  }
});

const initialSelection = (authUser, overrides = {}) => planXIdInitialActiveSelection(db, {
  authUser, effectiveXUserId: "candidate", requestedAuthUserId: "applicant",
  xName: null, actorUserId: "reviewer", actorXUserId: null, ...overrides,
});

test("SA-090 initial Active X preserves exact CURRENT full-row audit and notification overlay", () => {
  const row = { id: "applicant", active_x_user_id: null, name: "Original",
    emailVerified: new Date(1700000000123), is_banned: 0 };
  const before = { ...row };
  assert.equal(initialSelection(null), null);
  assert.equal(initialSelection({ ...row, active_x_user_id: "existing" }), null);
  for (const selected of [null, ""]) {
    const current = { ...row, active_x_user_id: selected };
    for (const [xName, actorXUserId] of [[null, null], ["", "reviewer-x"], ["Display", null]]) {
      const plan = initialSelection(current, { xName, actorXUserId });
      assert.equal(plan.expectedChanges, 1);
      assert.deepEqual(plan.statement.toSQL(), db.update(users).set({ active_x_user_id: "candidate" })
        .where(expectedRowCondition({ expectedCurrent: current })).toSQL());
      assert.deepEqual(plan.audit, {
        table_name: "user", target_id: "applicant", operation: "UPDATE",
        before: current, after: { ...current, active_x_user_id: "candidate" },
        actor_user_id: "reviewer", actor_x_user_id: actorXUserId,
        reason: "初回連携X名義をアクティブに設定", context: "x-identity-request",
        retention_class: "normal",
      });
      assert.deepEqual(plan.notificationActiveX, { activeXId: "candidate", activeXName: xName ?? "@candidate" });
      assert.notStrictEqual(plan.audit.before, current);
      assert.equal(current.active_x_user_id, selected);
    }
  }
  assert.deepEqual(row, before);
});

test("SA-090 initial Active X CAS cannot overwrite a changed user or commit a preceding mutation", () => {
  const row = { id: "applicant", name: "Original", active_x_user_id: null,
    emailVerified: new Date(1700000000123), is_banned: 0 };
  const plan = initialSelection(row);
  const q = plan.statement.toSQL();
  const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(plan.expectedChanges));
  for (const [label, race, expected] of [
    ["stable", null, 1],
    ["selected elsewhere", "UPDATE user SET active_x_user_id='other-x' WHERE id='applicant'", 0],
    ["changed name", "UPDATE user SET name='Newer' WHERE id='applicant'", 0],
    ["changed verification", "UPDATE user SET emailVerified=1700000000456 WHERE id='applicant'", 0],
    ["changed BAN", "UPDATE user SET is_banned=1 WHERE id='applicant'", 0],
    ["deleted", "DELETE FROM user WHERE id='applicant'", 0],
  ]) {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE user (id TEXT PRIMARY KEY, name TEXT, active_x_user_id TEXT,
          emailVerified INTEGER, is_banned INTEGER);
        CREATE TABLE marker (n INTEGER NOT NULL);
        INSERT INTO user VALUES ('applicant','Original',NULL,1700000000123,0),
          ('other','Original',NULL,1700000000123,0);
        INSERT INTO marker VALUES (0);`);
      if (race) sqlite.exec(race);
      const before = sqlite.prepare("SELECT * FROM user ORDER BY id").all();
      sqlite.exec("BEGIN");
      sqlite.exec("UPDATE marker SET n=1");
      assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), expected, label);
      if (expected) {
        assert.doesNotThrow(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("COMMIT");
        assert.equal(sqlite.prepare("SELECT active_x_user_id FROM user WHERE id='applicant'").get().active_x_user_id, "candidate");
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 1);
        assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), 0, "stale replay must not update");
      } else {
        assert.throws(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("ROLLBACK");
        assert.deepEqual(sqlite.prepare("SELECT * FROM user ORDER BY id").all(), before, label);
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 0, label);
      }
      assert.equal(sqlite.prepare("SELECT active_x_user_id FROM user WHERE id='other'").get().active_x_user_id, null);
    } finally { sqlite.close(); }
  }
});

test("SA-090 initial Active X CAS checks every user schema column and fails closed for unsupported snapshots", () => {
  // Full current schema shape, not a hand-picked projection of the SELECT row.
  const row = {
    id: "applicant", name: "Original", email: "original@example.invalid",
    emailVerified: new Date(1700000000123), image: null, discord_id: "123456",
    role: "user", can_create_events: 0, is_tos_accepted: 1,
    accepted_terms_version_id: "v1", terms_reaccept_required: 0,
    is_banned: 0, is_notification_enabled: 1, active_x_user_id: null,
    onboarding_completed_at: 1700000000, last_guild_check: null, created_at: 1690000000,
  };
  assert.deepEqual(Object.keys(row).sort(), Object.keys(getTableColumns(users)).sort());
  const stored = Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key, value instanceof Date ? value.getTime() : value]));
  const columns = Object.keys(stored);
  const integers = new Set(["emailVerified", "can_create_events", "is_tos_accepted",
    "terms_reaccept_required", "is_banned", "is_notification_enabled",
    "onboarding_completed_at", "last_guild_check", "created_at"]);
  const plan = initialSelection(row);
  const q = plan.statement.toSQL();
  const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(plan.expectedChanges));
  const races = Object.entries(stored).map(([key, value]) => ({
    label: `changed ${key}`, key,
    value: value === null ? (integers.has(key) ? 1700000001 : "changed")
      : typeof value === "number" ? value + 1 : key === "role" ? "admin" : `${value}-changed`,
  }));
  const scenarios = [
    { label: "stable" }, ...races, { label: "deleted" },
    { label: "unsupported value", snapshot: { ...row, unsupported: {} } },
    { label: "empty snapshot", snapshot: {} },
    { label: "invalid Date", snapshot: { ...row, emailVerified: new Date(NaN) } },
  ];
  for (const scenario of scenarios) {
    const { label, key, value, snapshot } = scenario;
    const sqlite = new DatabaseSync(":memory:");
    try {
      const definitions = columns.map((column) =>
        `"${column}" ${integers.has(column) ? "INTEGER" : "TEXT"}${column === "id" ? " PRIMARY KEY" : ""}`);
      sqlite.exec(`CREATE TABLE user (${definitions.join(", ")});
        CREATE TABLE marker (n INTEGER NOT NULL);
        INSERT INTO marker VALUES (0);`);
      const insert = sqlite.prepare(`INSERT INTO user VALUES (${columns.map(() => "?").join(", ")})`);
      insert.run(...Object.values(stored));
      insert.run(...Object.values({ ...stored, id: "other" }));
      if (key) sqlite.prepare(`UPDATE user SET "${key}"=? WHERE id='applicant'`).run(value);
      if (label === "deleted") sqlite.exec("DELETE FROM user WHERE id='applicant'");
      const before = sqlite.prepare("SELECT * FROM user ORDER BY id").all();
      const query = snapshot ? initialSelection(snapshot).statement.toSQL() : q;
      sqlite.exec("BEGIN; UPDATE marker SET n=1;");
      const changes = Number(sqlite.prepare(query.sql).run(...query.params).changes);
      if (label === "stable") {
        assert.equal(changes, 1);
        assert.doesNotThrow(() => sqlite.prepare(check.sql).get(...check.params));
        sqlite.exec("COMMIT");
        assert.deepEqual(sqlite.prepare("SELECT * FROM user WHERE id='applicant'").get(),
          Object.assign(Object.create(null), stored, { active_x_user_id: "candidate" }));
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 1);
        assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), 0, "stale replay");
      } else {
        assert.equal(changes, 0, label);
        assert.throws(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("ROLLBACK");
        assert.deepEqual(sqlite.prepare("SELECT * FROM user ORDER BY id").all(), before, label);
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 0, label);
      }
      assert.equal(sqlite.prepare("SELECT active_x_user_id FROM user WHERE id='other'").get().active_x_user_id, null);
    } finally { sqlite.close(); }
  }
});

const ownerLinkRow = {
  x_user_id: "candidate", auth_user_id: "applicant", link_role: "owner",
  created_by_request_id: "req-1", created_at: 20, updated_at: 20,
};
const accountLinkPlan = (link = ownerLinkRow, actorXUserId = null) =>
  planXIdAccountLinkInsert(db, { link, actorUserId: "reviewer", actorXUserId });

test("SA-090 account link preserves exact CURRENT composite key, owner provenance and audit", () => {
  assert.deepEqual(Object.keys(ownerLinkRow).sort(), Object.keys(getTableColumns(xUserAccountLinks)).sort());
  for (const link of [
    { ...ownerLinkRow },
    { ...ownerLinkRow, x_user_id: "case_sensitive", auth_user_id: "other", created_by_request_id: "req-2", created_at: 21, updated_at: 21 },
  ]) {
    const before = { ...link };
    for (const actorXUserId of [null, "reviewer-x"]) {
      const plan = accountLinkPlan(link, actorXUserId);
      assert.equal(plan.expectedChanges, 1);
      assert.deepEqual(plan.statement.toSQL(), db.insert(xUserAccountLinks).values(link).toSQL());
      assert.deepEqual(plan.audit, {
        table_name: "x_user_account_links", target_id: `${link.x_user_id}:${link.auth_user_id}`,
        operation: "CREATE", before: null, after: before,
        actor_user_id: "reviewer", actor_x_user_id: actorXUserId,
        reason: "X名義と認証ユーザーを連携", context: "x-identity-request",
        retention_class: "long_audit",
      });
      assert.deepEqual(link, before);
    }
  }
});

test("SA-090 account link inserts a distinct pair and rolls back on duplicate or missing FK", () => {
  const scenarios = [
    { label: "new owner", succeeds: true },
    { label: "same X another owner", succeeds: true, seed: ["candidate", "other", "owner", "req-2", 10, 10] },
    { label: "same auth another X", succeeds: true, seed: ["other-x", "applicant", "manager", "req-2", 10, 10] },
    { label: "concurrent owner", seed: ["candidate", "applicant", "owner", "req-2", 10, 10] },
    { label: "concurrent manager", seed: ["candidate", "applicant", "manager", "req-2", 10, 10] },
    { label: "missing X", remove: "DELETE FROM x_users WHERE id='candidate'" },
    { label: "missing auth user", remove: "DELETE FROM user WHERE id='applicant'" },
    { label: "missing request", remove: "DELETE FROM x_identity_requests WHERE id='req-1'" },
  ];
  const plan = accountLinkPlan();
  const q = plan.statement.toSQL();
  const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(plan.expectedChanges));
  for (const { label, seed, remove, succeeds } of scenarios) {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE x_users (id TEXT PRIMARY KEY);
        CREATE TABLE user (id TEXT PRIMARY KEY);
        CREATE TABLE x_identity_requests (id TEXT PRIMARY KEY);
        CREATE TABLE x_user_account_links (
          x_user_id TEXT NOT NULL REFERENCES x_users(id) ON DELETE CASCADE,
          auth_user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
          link_role TEXT NOT NULL DEFAULT 'owner',
          created_by_request_id TEXT REFERENCES x_identity_requests(id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (x_user_id, auth_user_id)
        );
        CREATE TABLE marker (n INTEGER NOT NULL);
        INSERT INTO marker VALUES (0);
        INSERT INTO x_users VALUES ('candidate'), ('other-x');
        INSERT INTO user VALUES ('applicant'), ('other');
        INSERT INTO x_identity_requests VALUES ('req-1'), ('req-2');`);
      if (seed) sqlite.prepare("INSERT INTO x_user_account_links VALUES (?, ?, ?, ?, ?, ?)").run(...seed);
      if (remove) sqlite.exec(remove);
      const read = () => sqlite.prepare("SELECT * FROM x_user_account_links ORDER BY x_user_id, auth_user_id").all();
      const before = read();
      sqlite.exec("BEGIN; UPDATE marker SET n=1;");
      if (succeeds) {
        assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), 1, label);
        assert.doesNotThrow(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("COMMIT");
        const inserted = sqlite.prepare("SELECT * FROM x_user_account_links WHERE x_user_id='candidate' AND auth_user_id='applicant'").get();
        assert.deepEqual({ ...inserted }, ownerLinkRow, label);
        assert.equal(read().length, before.length + 1, label);
        assert.deepEqual(read().filter(r => r.x_user_id !== "candidate" || r.auth_user_id !== "applicant"), before, label);
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 1, label);
        const committed = read();
        sqlite.exec("BEGIN; UPDATE marker SET n=2;");
        assert.throws(() => sqlite.prepare(q.sql).run(...q.params), undefined, "replay must not overwrite");
        sqlite.exec("ROLLBACK");
        assert.deepEqual(read(), committed, label);
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 1, label);
      } else {
        assert.throws(() => sqlite.prepare(q.sql).run(...q.params), undefined, label);
        sqlite.exec("ROLLBACK");
        assert.deepEqual(read(), before, label);
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 0, label);
      }
    } finally { sqlite.close(); }
  }
});

const siblingReason = "同一X IDの重複pending申請を取り消す";
const siblingCancellation = (sibling, actorXUserId) =>
  planXIdSiblingCancellation({
    sibling, actorUserId: "reviewer", actorXUserId, reason: siblingReason, now: 20,
  });

test("SA-090 sibling cancellation preserves CURRENT decision fields and exact audit snapshot", () => {
  for (const request_type of ["new_link", "existing_link"]) {
    for (const actorXUserId of [null, "reviewer-x"]) {
      const sibling = { ...request, id: "sibling", request_type, slot_bind_status: "complete",
        slot_bind_updated_at: null, decision_reason: "legacy reason" };
      const before = { ...sibling };
      const plan = siblingCancellation(sibling, actorXUserId);
      const update = {
        status: "cancelled", updated_at: 20, decision_reason: siblingReason,
        decided_by_auth_user_id: "reviewer", decided_at: 20,
      };
      assert.deepEqual(plan.update, update);
      assert.deepEqual(plan.audit, {
        table_name: "x_identity_requests", target_id: sibling.id, operation: "UPDATE",
        before, after: { ...before, ...update }, actor_user_id: "reviewer",
        actor_x_user_id: actorXUserId, reason: siblingReason,
        context: "x-identity-request", retention_class: "long_audit",
      });
      assert.deepEqual(sibling, before);
      assert.notStrictEqual(plan.audit.before, sibling);
    }
  }
});

test("SA-090 sibling cancellation pending-status baseline rolls back on a late sibling conflict", () => {
  const siblings = ["sibling-a", "sibling-b"].map(id => ({ ...request, id }));
  // Minimal historical ID/pending baseline for terminal-status conflicts.
  // The full host snapshot predicate is exercised by the additional test below.
  const queries = siblings.map(sibling => db.update(xIdentityRequests)
    .set(siblingCancellation(sibling, null).update)
    .where(and(eq(xIdentityRequests.id, sibling.id), eq(xIdentityRequests.status, "pending")))
    .toSQL());
  const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(1));
  for (const [label, race] of [
    ["both pending", null],
    ["second approved", "UPDATE x_identity_requests SET status='approved' WHERE id='sibling-b'"],
    ["second rejected", "UPDATE x_identity_requests SET status='rejected' WHERE id='sibling-b'"],
    ["second cancelled", "UPDATE x_identity_requests SET status='cancelled' WHERE id='sibling-b'"],
    ["second deleted", "DELETE FROM x_identity_requests WHERE id='sibling-b'"],
  ]) {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE x_identity_requests (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL,
        decision_reason TEXT, decided_by_auth_user_id TEXT, decided_at INTEGER
      );
      INSERT INTO x_identity_requests VALUES
        ('sibling-a','pending',10,NULL,NULL,NULL),
        ('sibling-b','pending',10,NULL,NULL,NULL),
        ('request','pending',11,NULL,NULL,NULL);
      CREATE TABLE marker (n INTEGER NOT NULL);
      INSERT INTO marker VALUES (0);`);
      if (race) sqlite.exec(race);
      const read = () => sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all();
      const before = read();
      sqlite.exec("BEGIN; UPDATE marker SET n=1;");
      const changes = queries.map((q, i) => {
        const count = Number(sqlite.prepare(q.sql).run(...q.params).changes);
        if (i === 0) assert.doesNotThrow(() => sqlite.prepare(check.sql).get(...check.params));
        return count;
      });
      assert.deepEqual(changes, [1, race ? 0 : 1], label);
      if (race) {
        assert.throws(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("ROLLBACK");
        assert.deepEqual(read(), before, label);
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 0, label);
      } else {
        assert.doesNotThrow(() => sqlite.prepare(check.sql).get(...check.params), label);
        sqlite.exec("COMMIT");
        assert.equal(sqlite.prepare("SELECT count(*) AS n FROM x_identity_requests WHERE status='cancelled'").get().n, 2);
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 1);
        for (const q of queries) {
          assert.equal(Number(sqlite.prepare(q.sql).run(...q.params).changes), 0, "replay must not change a terminal row");
        }
      }
      assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id='request'").get().status, "pending");
    } finally { sqlite.close(); }
  }
});

test("SA-090 sibling cancellation rolls back when the final request pending CAS fails", () => {
  const siblings = ["sibling-a", "sibling-b"].map(id => ({ ...request, id }));
  const siblingQueries = siblings.map(sibling => db.update(xIdentityRequests)
    .set(siblingCancellation(sibling, null).update)
    .where(and(eq(xIdentityRequests.id, sibling.id), eq(xIdentityRequests.status, "pending")))
    .toSQL());
  // Historical minimal pending-status baseline; full snapshot test below.
  const finalQuery = db.update(xIdentityRequests).set({
    status: "approved",
    slot_bind_status: "pending",
    slot_bind_updated_at: 20,
    updated_at: 20,
    decision_reason: "X ID申請を承認",
    decided_by_auth_user_id: "reviewer",
    decided_at: 20,
  }).where(and(eq(xIdentityRequests.id, request.id), eq(xIdentityRequests.status, "pending"))).toSQL();
  const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(1));
  for (const race of [null, "approved", "rejected", "cancelled", "done", "deleted"]) {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE x_identity_requests (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL,
        decision_reason TEXT, decided_by_auth_user_id TEXT, decided_at INTEGER,
        slot_bind_status TEXT NOT NULL DEFAULT 'complete',
        slot_bind_updated_at INTEGER, slot_bind_attempt_count INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO x_identity_requests(id,status,updated_at,slot_bind_attempt_count) VALUES
        ('sibling-a','pending',10,2), ('sibling-b','pending',10,3),
        ('req-1','pending',11,1), ('unrelated','pending',12,0);
      CREATE TABLE marker (n INTEGER NOT NULL);
      INSERT INTO marker VALUES (0);`);
      if (race === "deleted") {
        sqlite.prepare("DELETE FROM x_identity_requests WHERE id=?").run(request.id);
      } else if (race !== null) {
        sqlite.prepare("UPDATE x_identity_requests SET status=? WHERE id=?").run(race, request.id);
      }
      const read = () => sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all();
      const before = read();
      const run = q => Number(sqlite.prepare(q.sql).run(...q.params).changes);
      const assertOne = () => sqlite.prepare(check.sql).get(...check.params);
      sqlite.exec("BEGIN; UPDATE marker SET n=1;");
      for (const q of siblingQueries) {
        assert.equal(run(q), 1);
        assert.doesNotThrow(assertOne);
      }
      assert.equal(run(finalQuery), race === null ? 1 : 0, String(race));
      if (race !== null) {
        assert.throws(assertOne);
        sqlite.exec("ROLLBACK");
        assert.deepEqual(read(), before, String(race));
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 0);
      } else {
        assert.doesNotThrow(assertOne);
        sqlite.exec("COMMIT");
        const after = read();
        for (const prior of before) {
          const row = after.find(r => r.id === prior.id);
          if (prior.id === request.id) {
            assert.deepEqual({ ...row }, { ...prior, status: "approved", updated_at: 20,
              decision_reason: "X ID申請を承認", decided_by_auth_user_id: "reviewer",
              decided_at: 20, slot_bind_status: "pending", slot_bind_updated_at: 20 });
          } else if (prior.id.startsWith("sibling-")) {
            assert.deepEqual({ ...row }, { ...prior, ...siblingCancellation(prior, null).update });
          } else {
            assert.deepEqual(row, prior);
          }
        }
        assert.equal(sqlite.prepare("SELECT n FROM marker").get().n, 1);
      }
    } finally { sqlite.close(); }
  }
});

test("SA-090 final approval audit preserves the full CURRENT row and committed slot-bind decision", () => {
  const reason = "X ID申請を承認";
  const update = {
    status: "approved", slot_bind_status: "pending", slot_bind_updated_at: 20,
    updated_at: 20, decision_reason: reason, decided_by_auth_user_id: "reviewer",
    decided_at: 20,
  };
  const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(1));
  for (const request_type of ["new_link", "existing_link", "alias"]) {
    for (const actorXUserId of [null, "reviewer-x"]) {
      for (const attempts of [0, 3]) {
        const row = Object.freeze({
          ...request, request_type,
          source_x_user_id: null,
          target_x_user_id: request_type === "alias" ? "target" : null,
          parent_request_id: null, restore_snapshot_json: null, revert_deadline_at: null,
          requested_at: 1,
          decision_reason: attempts ? "legacy" : null,
          decided_by_auth_user_id: attempts ? "previous" : null,
          decided_at: attempts ? 8 : null,
          slot_bind_status: attempts ? "pending" : "complete",
          slot_bind_attempt_count: attempts, slot_bind_updated_at: attempts ? 9 : null,
        });
        assert.deepEqual(Object.keys(row).sort(), Object.keys(getTableColumns(xIdentityRequests)).sort());
        const plan = planXIdLinkRequestApprovalDecision(db, {
          request: row, actorUserId: "reviewer", actorXUserId, update,
        });
        assert.equal(plan.expectedChanges, 1);
        assert.deepEqual(plan.update, update);
        const audit = plan.audit;
        assert.deepEqual(audit, {
          table_name: "x_identity_requests", target_id: row.id, operation: "UPDATE",
          before: { ...row }, after: { ...row, ...update },
          actor_user_id: "reviewer", actor_x_user_id: actorXUserId,
          reason, context: "x-identity-request", retention_class: "long_audit",
        });
        assert.notStrictEqual(audit.before, row);
        assert.notStrictEqual(audit.after, row);
        assert.throws(() => planXIdLinkRequestApprovalDecision(db, {
          request: { ...row, status: "approved" }, actorUserId: "reviewer", actorXUserId, update,
        }), /Invalid link-request approval plan/);
        assert.throws(() => planXIdLinkRequestApprovalDecision(db, {
          request: { ...row, request_type: "merge" }, actorUserId: "reviewer", actorXUserId, update,
        }), /Invalid link-request approval plan/);
        assert.throws(() => planXIdLinkRequestApprovalDecision(db, {
          request: { ...row, request_type: "revert_merge" }, actorUserId: "reviewer", actorXUserId, update,
        }), /Invalid link-request approval plan/);
        for (const mismatch of [
          { status: "rejected" }, { slot_bind_status: "complete" },
          { decided_by_auth_user_id: "other" }, { decision_reason: "other" },
          { decided_at: 21 }, { slot_bind_updated_at: 21 }, { updated_at: 21 },
        ]) {
          assert.throws(() => planXIdLinkRequestApprovalDecision(db, {
            request: row, actorUserId: "reviewer", actorXUserId,
            update: { ...update, ...mismatch },
          }), /Invalid link-request approval update/);
        }
        const query = plan.statement.toSQL();
        const sqlite = new DatabaseSync(":memory:");
        try {
          sqlite.exec(`CREATE TABLE x_identity_requests (
            id TEXT PRIMARY KEY, request_type TEXT NOT NULL, requested_by_auth_user_id TEXT NOT NULL,
            requested_x_id TEXT, source_x_user_id TEXT, target_x_user_id TEXT,
            parent_request_id TEXT, restore_snapshot_json TEXT, revert_deadline_at INTEGER,
            status TEXT NOT NULL, decision_reason TEXT, decided_by_auth_user_id TEXT, decided_at INTEGER,
            slot_bind_status TEXT NOT NULL, slot_bind_attempt_count INTEGER NOT NULL, slot_bind_updated_at INTEGER,
            requested_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          );`);
          const keys = Object.keys(row);
          const insert = sqlite.prepare(`INSERT INTO x_identity_requests (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`);
          insert.run(...Object.values(row));
          insert.run(...Object.values({ ...row, id: "unrelated" }));
          sqlite.exec("BEGIN");
          assert.equal(Number(sqlite.prepare(query.sql).run(...query.params).changes), 1);
          assert.doesNotThrow(() => sqlite.prepare(check.sql).get(...check.params));
          sqlite.exec("COMMIT");
          assert.deepEqual({ ...sqlite.prepare("SELECT * FROM x_identity_requests WHERE id=?").get(row.id) }, audit.after);
          assert.deepEqual({ ...sqlite.prepare("SELECT * FROM x_identity_requests WHERE id=?").get("unrelated") }, { ...row, id: "unrelated" });
          sqlite.exec("BEGIN");
          assert.equal(Number(sqlite.prepare(query.sql).run(...query.params).changes), 0);
          assert.throws(() => sqlite.prepare(check.sql).get(...check.params));
          sqlite.exec("ROLLBACK");
          assert.deepEqual({ ...sqlite.prepare("SELECT * FROM x_identity_requests WHERE id=?").get(row.id) }, audit.after);
        } finally { sqlite.close(); }
      }
    }
  }
});


test("SA-090 approval and sibling cancellation share full pending-snapshot CAS; late failure rolls back", () => {
  const row = {
    ...request, request_type: "alias", source_x_user_id: null, target_x_user_id: "target",
    parent_request_id: null, restore_snapshot_json: null, revert_deadline_at: null,
    slot_bind_status: "complete", slot_bind_attempt_count: 0, slot_bind_updated_at: null,
    requested_at: 9,
  };
  assert.deepEqual(Object.keys(row).sort(), Object.keys(getTableColumns(xIdentityRequests)).sort());
  const changes = {
    id: "changed-id", request_type: "new_link", requested_by_auth_user_id: "other",
    requested_x_id: "changed", source_x_user_id: "other", target_x_user_id: "other",
    parent_request_id: "parent", restore_snapshot_json: "{}", revert_deadline_at: 40,
    status: "rejected", decision_reason: "changed", decided_by_auth_user_id: "other",
    decided_at: 40, slot_bind_status: "pending", slot_bind_attempt_count: 1,
    slot_bind_updated_at: 40, requested_at: 40, updated_at: 40,
  };
  assert.deepEqual(Object.keys(changes).sort(), Object.keys(row).sort());
  const cases = [
    ["unchanged", null], ["target FK set null", "DELETE FROM x_users WHERE id='target'"],
    ["deleted", "DELETE FROM x_identity_requests"],
    ...Object.entries(changes).map(([key, value]) => [key, { key, value }]),
  ];
  for (const action of ["approve", "cancel"]) {
    const update = action === "approve" ? {
      status: "approved", slot_bind_status: "pending", slot_bind_updated_at: 20,
      updated_at: 20, decision_reason: "X ID申請を承認",
      decided_by_auth_user_id: "reviewer", decided_at: 20,
    } : siblingCancellation(row, null).update;
    // Exercise the actual shared approval planner, not a separately built UPDATE.
    const approval = action === "approve" ? planXIdLinkRequestApprovalDecision(db, {
      request: row, actorUserId: "reviewer", actorXUserId: "reviewer-x", update,
    }) : null;
    if (approval) {
      assert.equal(approval.expectedChanges, 1);
      assert.deepEqual(approval.update, update);
      assert.deepEqual(approval.audit.before, { ...row });
      assert.deepEqual(approval.audit.after, { ...row, ...update });
      assert.equal(approval.audit.actor_user_id, "reviewer");
      assert.equal(approval.audit.actor_x_user_id, "reviewer-x");
    }
    const statement = approval ? approval.statement : db.update(xIdentityRequests).set(update)
      .where(pendingXIdRequestSnapshotCondition(row));
    const query = statement.toSQL();
    const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(approval?.expectedChanges ?? 1));
    assert.ok(query.params.length <= 100);
    for (const [label, race] of cases) {
      for (const lateFailure of [false, true]) {
        const sqlite = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
        try {
          sqlite.exec(`CREATE TABLE x_users(id TEXT PRIMARY KEY);
            INSERT INTO x_users VALUES ('target'),('other');
            CREATE TABLE x_identity_requests (
              id TEXT PRIMARY KEY, request_type TEXT NOT NULL, requested_by_auth_user_id TEXT NOT NULL,
              requested_x_id TEXT, source_x_user_id TEXT REFERENCES x_users(id) ON DELETE SET NULL,
              target_x_user_id TEXT REFERENCES x_users(id) ON DELETE SET NULL,
              parent_request_id TEXT, restore_snapshot_json TEXT, revert_deadline_at INTEGER,
              status TEXT NOT NULL, decision_reason TEXT, decided_by_auth_user_id TEXT, decided_at INTEGER,
              slot_bind_status TEXT NOT NULL, slot_bind_attempt_count INTEGER NOT NULL, slot_bind_updated_at INTEGER,
              requested_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
            );
            CREATE TABLE side_effect(n INTEGER);
            CREATE TABLE outbox(n INTEGER);
            CREATE TABLE audit(n INTEGER, before_json TEXT, after_json TEXT,
               actor_user_id TEXT, actor_x_user_id TEXT);`);
          const keys = Object.keys(row);
          sqlite.prepare("INSERT INTO x_identity_requests (" + keys.join(",") + ") VALUES (" +
            keys.map(() => "?").join(",") + ")").run(...keys.map(key => row[key]));
          if (typeof race === "string") sqlite.exec(race);
          else if (race) sqlite.prepare('UPDATE x_identity_requests SET "' + race.key + '"=?').run(race.value);
          if (lateFailure) sqlite.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT,'late failure'); END");
          const read = () => sqlite.prepare("SELECT * FROM x_identity_requests").all();
          const before = read();
          sqlite.exec("BEGIN; INSERT INTO side_effect VALUES(1)");
          const changed = Number(sqlite.prepare(query.sql).run(...query.params).changes);
          assert.equal(changed, race === null ? 1 : 0, action + "/" + label);
          const assertOne = () => sqlite.prepare(check.sql).get(...check.params);
          if (race !== null) {
            assert.throws(assertOne);
            sqlite.exec("ROLLBACK");
          } else {
            assert.doesNotThrow(assertOne);
            sqlite.exec("INSERT INTO outbox VALUES(1)");
            const writeAudit = () => approval
              ? sqlite.prepare("INSERT INTO audit(n,before_json,after_json,actor_user_id,actor_x_user_id) VALUES(1,?,?,?,?)")
                .run(JSON.stringify(approval.audit.before), JSON.stringify(approval.audit.after),
                  approval.audit.actor_user_id, approval.audit.actor_x_user_id)
              : sqlite.exec("INSERT INTO audit(n) VALUES(1)");
            if (lateFailure) {
              assert.throws(writeAudit);
              sqlite.exec("ROLLBACK");
            } else {
              writeAudit();
              sqlite.exec("COMMIT");
            }
          }
          const committed = race === null && !lateFailure;
          for (const table of ["side_effect", "outbox", "audit"]) {
            assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM " + table).get().n, Number(committed), label);
          }
          if (committed) {
            assert.deepEqual({ ...read()[0] }, { ...row, ...update }, label);
            if (approval) {
              const audit = sqlite.prepare("SELECT * FROM audit").get();
              assert.deepEqual(JSON.parse(audit.before_json), { ...row }, label);
              assert.deepEqual(JSON.parse(audit.after_json), { ...row, ...update }, label);
              assert.deepEqual(JSON.parse(audit.after_json), { ...read()[0] }, label);
              assert.equal(audit.actor_user_id, "reviewer", label);
              assert.equal(audit.actor_x_user_id, "reviewer-x", label);
            }
          } else assert.deepEqual(read(), before, label);
          assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
        } finally { sqlite.close(); }
      }
    }
  }
});

test("SA-090/091 notification preparation preserves CURRENT order and deferred statement envelopes", async () => {
  const actor = { userId: "requester", discordId: null, discordName: null,
    activeXId: null, activeXName: null };
  const operator = { ...actor, userId: "operator", activeXId: "operator-x" };
  for (const overlay of [false, true]) {
    for (const hasDm of [false, true]) {
      for (const hasChannel of [false, true]) {
        const calls = [];
        const neverAwait = { then() { assert.fail("raw statement awaited"); } };
        const dm = hasDm ? { statement: neverAwait } : null;
        const channel = hasChannel ? { statement: neverAwait } : null;
        const projected = { ...actor, activeXId: "candidate" };
        const result = await prepareXIdReviewNotifications({
          requesterUserId: "requester", operatorUserId: "operator",
          buildDm: async () => { calls.push("dm"); return dm; },
          loadChannel: async () => {
            calls.push("load");
            return {
              resolveActor: async id => {
                calls.push(id);
                return id === "requester" ? actor : operator;
              },
              ...(overlay ? { overlayRequester: value => {
                calls.push("overlay");
                assert.strictEqual(value, actor);
                return projected;
              } } : {}),
              build: async (requester, reviewer) => {
                calls.push("channel");
                assert.strictEqual(requester, overlay ? projected : actor);
                assert.strictEqual(reviewer, operator);
                return channel;
              },
            };
          },
        });
        assert.deepEqual(calls, ["dm", "load", "requester",
          ...(overlay ? ["overlay"] : []), "operator", "channel"]);
        assert.strictEqual(result.notification, dm);
        assert.strictEqual(result.channelNotification, channel);
      }
    }
  }
});

test("SA-090/091 notification preparation stops at the original failed boundary", async () => {
  const phases = ["dm", "load", "requester", "overlay", "operator", "channel"];
  for (const phase of phases) {
    const calls = [];
    const error = new Error(phase);
    const hit = name => {
      calls.push(name);
      if (name === phase) throw error;
    };
    await assert.rejects(prepareXIdReviewNotifications({
      requesterUserId: "requester", operatorUserId: "operator",
      buildDm: async () => { hit("dm"); return null; },
      loadChannel: async () => {
        hit("load");
        return {
          resolveActor: async id => { hit(id); return null; },
          overlayRequester: actor => { hit("overlay"); return actor; },
          build: async () => { hit("channel"); return null; },
        };
      },
    }), value => value === error);
    assert.deepEqual(calls, phases.slice(0, phases.indexOf(phase) + 1));
  }
});

test("SA-091 shared mutation preparation matches CURRENT plan, notification order and wake policy", async () => {
  // The last three inputs exercise CURRENT nullish (not truthy) label fallback.
  for (const [requestType, requestedXId, sourceXUserId, targetXUserId] of [
    ["new_link", "candidate", null, null],
    ["existing_link", "candidate", null, "target"],
    ["alias", "候補@everyone", null, "target"],
    ["alias", null, "source", "target"],
    ["new_link", null, null, null],
    ["existing_link", "", "source", "target"],
  ]) {
    for (const actorXUserId of [null, "reviewer-x"]) {
      for (const reason of ["", "manual decision"]) {
        for (const hasDm of [false, true]) {
          for (const hasChannel of [false, true]) {
            const row = { ...request, request_type: requestType, requested_x_id: requestedXId,
              source_x_user_id: sourceXUserId, target_x_user_id: targetXUserId };
            const label = requestedXId ?? sourceXUserId ?? "不明";
            const calls = [];
            const dm = { fixture: "dm", then() { assert.fail("raw DM statement awaited"); } };
            const channel = { fixture: "channel", then() { assert.fail("raw channel statement awaited"); } };
            const actor = { userId: row.requested_by_auth_user_id };
            const reviewer = { userId: "reviewer" };
            const input = {
              request: row, actorUserId: "reviewer", actorXUserId, reason, now: 20,
              buildDm: async (args) => {
                calls.push("dm");
                assert.deepEqual(args, {
                  recipientUserId: row.requested_by_auth_user_id,
                  type: "x_id_rejected",
                  template: { requestedXId: label, requestId: row.id, reason: reason || null },
                  dedupeKey: `xid_rejected:${row.id}`,
                });
                return hasDm ? { statement: dm } : null;
              },
              loadChannel: async () => {
                calls.push("load");
                return {
                  resolveActor: async (id) => {
                    calls.push(id);
                    return id === row.requested_by_auth_user_id ? actor : reviewer;
                  },
                  build: async (args) => {
                    calls.push("channel");
                    assert.deepEqual(args, {
                      target: "account", threadXId: label, actorUserId: "reviewer",
                      template: {
                        requestId: row.id, requestType, requestedXId, sourceXUserId, targetXUserId,
                        requester: actor, operator: reviewer, reason: reason || null, rejectedAt: 20,
                      },
                      dedupeKey: `xid_reject_webhook:${row.id}`,
                    });
                    assert.strictEqual(args.template.requester, actor);
                    assert.strictEqual(args.template.operator, reviewer);
                    return hasChannel ? { statement: channel } : null;
                  },
                };
              },
            };
            const statements = [...(hasDm ? [dm] : []), ...(hasChannel ? [channel] : [])];
            const original = {
              ...planXIdLinkRejection(db, { ...input, notificationStatements: statements }),
              notificationWakeSource: hasDm || hasChannel ? "admin" : undefined,
            };
            const prepared = await prepareXIdLinkRejectionMutation(db, input);
            assert.deepEqual(calls, ["dm", "load", row.requested_by_auth_user_id, "reviewer", "channel"]);
            assert.deepEqual(prepared.mutationStatements[0].toSQL(), original.mutationStatements[0].toSQL());
            assert.deepEqual(prepared.expectedMutationChanges, original.expectedMutationChanges);
            assert.deepEqual(prepared.audits, original.audits);
            assert.equal(prepared.notificationWakeSource, original.notificationWakeSource);
            assert.equal(prepared.staticRebuildWakeSource, undefined);
            assert.equal(prepared.mutationStatements.length, 1 + statements.length);
            statements.forEach((statement, i) => assert.strictEqual(prepared.mutationStatements[i + 1], statement));
            assert.equal(row.status, "pending");
          }
        }
      }
    }
  }
});

test("SA-091 shared mutation preparation fails at the original notification boundary without a plan", async () => {
  for (const invalid of [
    { status: "approved" }, { request_type: "merge" }, { request_type: "revert_merge" },
  ]) {
    await assert.rejects(prepareXIdLinkRejectionMutation({}, {
      request: { ...request, ...invalid }, actorUserId: "reviewer", actorXUserId: null,
      reason: "", now: 20,
      buildDm: async () => { assert.fail("invalid plan must not build DM"); },
      loadChannel: async () => { assert.fail("invalid plan must not load channel"); },
    }), /Invalid link-request rejection plan/);
  }
  const phases = ["dm", "load", "applicant", "reviewer", "channel"];
  for (const phase of phases) {
    const calls = [];
    const error = new Error(phase);
    const hit = name => {
      calls.push(name);
      if (name === phase) throw error;
    };
    // The actual planning database must not be touched on notification failure.
    const neverPlan = new Proxy({}, { get() { assert.fail("planned after a notification failure"); } });
    await assert.rejects(prepareXIdLinkRejectionMutation(neverPlan, {
      request, actorUserId: "reviewer", actorXUserId: null, reason: "", now: 20,
      buildDm: async () => { hit("dm"); return null; },
      loadChannel: async () => {
        hit("load");
        return {
          resolveActor: async id => { hit(id); return null; },
          build: async () => { hit("channel"); return null; },
        };
      },
    }), value => value === error);
    assert.deepEqual(calls, phases.slice(0, phases.indexOf(phase) + 1));
  }
});

function fakeSlotBindDb(row) {
  return {
    select() {
      return {
        from() {
          return {
            where() {
              return { limit: async () => row ? [row] : [] };
            },
          };
        },
      };
    },
    update(table) { return db.update(table); },
  };
}

test("SA-090 shared slot-bind attempt orchestration owns the read, CAS plan and token", async () => {
  const current = {
    ...request, status: "approved", slot_bind_status: "pending",
    slot_bind_attempt_count: 3, slot_bind_updated_at: 15,
  };
  let captured = null;
  const token = await beginXIdSlotBindAttempt(fakeSlotBindDb(current), {
    requestId: current.id, actorUserId: "reviewer", actorXUserId: "reviewer-x", now: 20,
  }, async (mutation) => { captured = mutation; });
  assert.deepEqual(token, { updatedAt: 20, attemptCount: 4 });
  assert.deepEqual(captured.expectedMutationChanges, [1]);
  assert.equal(captured.audits[0].before.slot_bind_attempt_count, 3);
  assert.equal(captured.audits[0].after.slot_bind_attempt_count, 4);
  assert.equal(captured.audits[0].actor_x_user_id, "reviewer-x");

  let executed = false;
  const stale = await beginXIdSlotBindAttempt(fakeSlotBindDb({
    ...current, status: "pending",
  }), {
    requestId: current.id, actorUserId: "reviewer", actorXUserId: null, now: 21,
  }, async () => { executed = true; });
  assert.equal(stale, null);
  assert.equal(executed, false);
  assert.equal(await beginXIdSlotBindAttempt(fakeSlotBindDb(null), {
    requestId: current.id, actorUserId: "reviewer", actorXUserId: null, now: 21,
  }, async () => { executed = true; }), null);
  assert.equal(executed, false);
});

test("SA-090 shared slot-bind completion retains caller CAS token and current-token fallback", async () => {
  const current = {
    ...request, status: "approved", slot_bind_status: "pending",
    slot_bind_attempt_count: 4, slot_bind_updated_at: 20,
  };
  let captured = null;
  assert.equal(await completeXIdSlotBind(fakeSlotBindDb(current), {
    requestId: current.id,
    expectedToken: { updatedAt: 15, attemptCount: 3 },
    actorUserId: "reviewer", actorXUserId: "reviewer-x", now: 30,
  }, async (mutation) => { captured = mutation; }), true);
  assert.deepEqual(captured.expectedMutationChanges, [1]);
  assert.equal(captured.audits[0].after.slot_bind_status, "complete");
  assert.equal(captured.audits[0].after.slot_bind_updated_at, 30);
  const callerTokenSql = captured.mutationStatements[0].toSQL();
  assert.ok(callerTokenSql.params.includes(3));
  assert.ok(callerTokenSql.params.includes(15));

  captured = null;
  assert.equal(await completeXIdSlotBind(fakeSlotBindDb(current), {
    requestId: current.id, actorUserId: "reviewer", actorXUserId: null, now: 31,
  }, async (mutation) => { captured = mutation; }), true);
  const currentTokenSql = captured.mutationStatements[0].toSQL();
  assert.ok(currentTokenSql.params.includes(4));
  assert.ok(currentTokenSql.params.includes(20));

  let executed = false;
  assert.equal(await completeXIdSlotBind(fakeSlotBindDb({
    ...current, slot_bind_status: "complete",
  }), {
    requestId: current.id, actorUserId: "reviewer", actorXUserId: null,
  }, async () => { executed = true; }), true);
  assert.equal(executed, false);
  assert.equal(await completeXIdSlotBind(fakeSlotBindDb({
    ...current, status: "pending",
  }), {
    requestId: current.id, actorUserId: "reviewer", actorXUserId: null,
  }, async () => { executed = true; }), false);
  assert.equal(await completeXIdSlotBind(fakeSlotBindDb(null), {
    requestId: current.id, actorUserId: "reviewer", actorXUserId: null,
  }, async () => { executed = true; }), false);
  assert.equal(executed, false);
});

test("SA-090 slot-bind attempt preserves CURRENT marker CAS, audit, and rollback", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE x_identity_requests (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, slot_bind_status TEXT NOT NULL,
        slot_bind_attempt_count INTEGER NOT NULL, slot_bind_updated_at INTEGER
      );
      CREATE TABLE marker_audit (receipt TEXT NOT NULL);
    `);
    for (const timestamp of [null, 0, 15, 20]) {
      for (const count of [0, 1, 5]) {
        for (const actorXUserId of [null, "reviewer-x"]) {
          const current = { ...request, status: "approved", slot_bind_status: "pending",
            slot_bind_attempt_count: count, slot_bind_updated_at: timestamp };
          const plan = planXIdSlotBindAttempt(db, {
            current, actorUserId: "reviewer", actorXUserId, now: 20,
          });
          assert.deepEqual(plan.expectedMutationChanges, [1]);
          assert.equal(plan.mutationStatements.length, 1);
          assert.deepEqual(plan.audits, [{
            table_name: "x_identity_requests", target_id: current.id, operation: "UPDATE",
            before: current, after: { ...current, slot_bind_attempt_count: count + 1,
              slot_bind_updated_at: 20 },
            actor_user_id: "reviewer", actor_x_user_id: actorXUserId,
            reason: "承認済みX IDの予約枠bindを開始",
            context: "x-identity-request:slot-bind", retention_class: "normal",
          }]);
          assert.notStrictEqual(plan.audits[0].before, current);
          assert.equal(plan.notificationWakeSource, undefined);
          assert.equal(plan.staticRebuildWakeSource, undefined);
          assert.equal(current.slot_bind_attempt_count, count);
          const update = plan.mutationStatements[0].toSQL();
          const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(1));
          const scenarios = [
            ["match", current.id, "approved", "pending", count, timestamp, true],
            ["wrong-id", "other", "approved", "pending", count, timestamp, false],
            ["status", current.id, "rejected", "pending", count, timestamp, false],
            ["complete", current.id, "approved", "complete", count, timestamp, false],
            ["count", current.id, "approved", "pending", count + 1, timestamp, false],
            ["timestamp", current.id, "approved", "pending", count, timestamp === null ? 0 : null, false],
            ["same-second-other-attempt", current.id, "approved", "pending", count + 1, 20, false],
            ["audit-fault", current.id, "approved", "pending", count, timestamp, true],
            ["missing", null, "approved", "pending", count, timestamp, false],
          ];
          for (const [label, id, status, bindStatus, actualCount, actualTimestamp, matches] of scenarios) {
            sqlite.exec("DELETE FROM x_identity_requests; DELETE FROM marker_audit;");
            if (id !== null) {
              sqlite.prepare("INSERT INTO x_identity_requests VALUES (?, ?, ?, ?, ?)")
                .run(id, status, bindStatus, actualCount, actualTimestamp);
            }
            const before = sqlite.prepare("SELECT * FROM x_identity_requests").all();
            sqlite.exec("BEGIN");
            const changes = sqlite.prepare(update.sql).run(...update.params).changes;
            assert.equal(Number(changes), Number(matches), label);
            const committed = matches && label !== "audit-fault";
            if (committed) {
              sqlite.prepare(check.sql).get(...check.params);
              sqlite.prepare("INSERT INTO marker_audit VALUES (?)").run(JSON.stringify(plan.audits[0]));
              sqlite.exec("COMMIT");
              assert.equal(sqlite.prepare("SELECT slot_bind_attempt_count FROM x_identity_requests").get().slot_bind_attempt_count, count + 1);
              assert.equal(sqlite.prepare("SELECT slot_bind_updated_at FROM x_identity_requests").get().slot_bind_updated_at, 20);
              assert.equal(Number(sqlite.prepare(update.sql).run(...update.params).changes), 0, "old attempt token cannot replay");
            } else {
              if (matches) {
                sqlite.prepare(check.sql).get(...check.params);
                assert.throws(() => sqlite.prepare("INSERT INTO marker_audit VALUES (NULL)").run(), label);
              } else {
                assert.throws(() => sqlite.prepare(check.sql).get(...check.params), label);
              }
              sqlite.exec("ROLLBACK");
              assert.deepEqual(sqlite.prepare("SELECT * FROM x_identity_requests").all(), before, label);
            }
            assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM marker_audit").get().n, Number(committed), label);
          }
        }
      }
    }
    for (const invalid of [{ status: "pending" }, { slot_bind_status: "complete" }]) {
      assert.throws(() => planXIdSlotBindAttempt(db, {
        current: { ...request, status: "approved", slot_bind_status: "pending", ...invalid },
        actorUserId: "reviewer", actorXUserId: null, now: 20,
      }), /Invalid slot-bind attempt plan/);
    }
  } finally {
    sqlite.close();
  }
});

test("SA-090 slot-bind completion uses the caller token, not a newly read token", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE x_identity_requests (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, slot_bind_status TEXT NOT NULL,
        slot_bind_attempt_count INTEGER NOT NULL, slot_bind_updated_at INTEGER
      );
      CREATE TABLE marker_audit (receipt TEXT NOT NULL);
    `);
    for (const timestamp of [null, 0, 15, 20]) {
      for (const count of [0, 1, 5]) {
        for (const actorXUserId of [null, "reviewer-x"]) {
          const update = { slot_bind_status: "complete", slot_bind_updated_at: 20 };
          for (const stale of [false, true]) {
            const current = { ...request, status: "approved", slot_bind_status: "pending",
              slot_bind_attempt_count: count + Number(stale),
              slot_bind_updated_at: stale ? 20 : timestamp };
            const plan = planXIdSlotBindComplete(db, {
              current, expectedSlotBindUpdatedAt: timestamp, expectedSlotBindAttemptCount: count,
              actorUserId: "reviewer", actorXUserId, update,
            });
            assert.deepEqual(plan.expectedMutationChanges, [1]);
            assert.equal(plan.mutationStatements.length, 1);
            assert.deepEqual(plan.audits, [{
              table_name: "x_identity_requests", target_id: current.id, operation: "UPDATE",
              before: current, after: { ...current, ...update },
              actor_user_id: "reviewer", actor_x_user_id: actorXUserId,
              reason: "承認済みX IDの予約枠bindを完了",
              context: "x-identity-request:slot-bind", retention_class: "normal",
            }]);
            assert.notStrictEqual(plan.audits[0].before, current);
            assert.equal(plan.notificationWakeSource, undefined);
            assert.equal(plan.staticRebuildWakeSource, undefined);
            assert.equal(current.slot_bind_status, "pending");
            const query = plan.mutationStatements[0].toSQL();
            const check = new SQLiteSyncDialect().sqlToQuery(assertChanges(1));
            const scenarios = stale ? [
              ["caller-stale-after-new-attempt", current.id, "approved", "pending",
                current.slot_bind_attempt_count, current.slot_bind_updated_at, false],
            ] : [
              ["match", current.id, "approved", "pending", count, timestamp, true],
              ["wrong-id", "other", "approved", "pending", count, timestamp, false],
              ["status", current.id, "rejected", "pending", count, timestamp, false],
              ["complete", current.id, "approved", "complete", count, timestamp, false],
              ["count", current.id, "approved", "pending", count + 1, timestamp, false],
              ["timestamp", current.id, "approved", "pending", count, timestamp === null ? 0 : null, false],
              ["same-second-other-attempt", current.id, "approved", "pending", count + 1, 20, false],
              ["audit-fault", current.id, "approved", "pending", count, timestamp, true],
              ["missing", null, "approved", "pending", count, timestamp, false],
            ];
            for (const [label, id, status, bindStatus, actualCount, actualTimestamp, matches] of scenarios) {
              sqlite.exec("DELETE FROM x_identity_requests; DELETE FROM marker_audit;");
              if (id !== null) {
                sqlite.prepare("INSERT INTO x_identity_requests VALUES (?, ?, ?, ?, ?)")
                  .run(id, status, bindStatus, actualCount, actualTimestamp);
              }
              const before = sqlite.prepare("SELECT * FROM x_identity_requests").all();
              sqlite.exec("BEGIN");
              const changes = sqlite.prepare(query.sql).run(...query.params).changes;
              assert.equal(Number(changes), Number(matches), label);
              const committed = matches && label !== "audit-fault";
              if (committed) {
                sqlite.prepare(check.sql).get(...check.params);
                sqlite.prepare("INSERT INTO marker_audit VALUES (?)").run(JSON.stringify(plan.audits[0]));
                sqlite.exec("COMMIT");
                const row = sqlite.prepare("SELECT * FROM x_identity_requests").get();
                assert.equal(row.slot_bind_status, "complete");
                assert.equal(row.slot_bind_attempt_count, count, "completion must not increment attempt count");
                assert.equal(row.slot_bind_updated_at, 20);
                assert.equal(Number(sqlite.prepare(query.sql).run(...query.params).changes), 0, "old marker cannot replay");
              } else {
                if (matches) {
                  sqlite.prepare(check.sql).get(...check.params);
                  assert.throws(() => sqlite.prepare("INSERT INTO marker_audit VALUES (NULL)").run(), label);
                } else {
                  assert.throws(() => sqlite.prepare(check.sql).get(...check.params), label);
                }
                sqlite.exec("ROLLBACK");
                assert.deepEqual(sqlite.prepare("SELECT * FROM x_identity_requests").all(), before, label);
              }
              assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM marker_audit").get().n, Number(committed), label);
            }
          }
        }
      }
    }
    for (const invalid of [{ status: "pending" }, { slot_bind_status: "complete" }]) {
      assert.throws(() => planXIdSlotBindComplete(db, {
        current: { ...request, status: "approved", slot_bind_status: "pending", ...invalid },
        expectedSlotBindUpdatedAt: null, expectedSlotBindAttemptCount: 0,
        actorUserId: "reviewer", actorXUserId: null,
        update: { slot_bind_status: "complete", slot_bind_updated_at: 20 },
      }), /Invalid slot-bind completion plan/);
    }
  } finally {
    sqlite.close();
  }
});


function slotBindVersionedWhere(eventId, rows, status) {
  return and(
    eq(slots.event_id, eventId),
    eq(slots.status, status),
    or(...rows.map(row => and(
      eq(slots.id, row.id),
      eq(slots.version, row.version),
      eq(slots.updated_at, row.updated_at),
      sql`${slots.reserved_x_id_snapshot} IS ${row.reserved_x_id_snapshot ?? null}`,
    ))),
  );
}

test("U05x-C2b shared page plan preserves per-event CAS, audit snapshots and rebuild targets", () => {
  const rows = [
    { id: "slot-a1", event_id: "event-a", version: 2, updated_at: 10, reserved_x_id_snapshot: "submitted-x" },
    { id: "slot-a2", event_id: "event-a", version: 4, updated_at: 11, reserved_x_id_snapshot: null },
    { id: "slot-b1", event_id: "event-b", version: 7, updated_at: 12, reserved_x_id_snapshot: "@submitted-x" },
  ];
  const calls = [];
  const plan = planXIdSlotBindPage(db, {
    chunks: [[rows[0], rows[1]], [rows[2]]],
    bindTargetXUserId: "canonical-x",
    actorUserId: "reviewer",
    actorXUserId: null,
    now: 30,
    versionedWhere: (eventId, chunk, status) => {
      calls.push({ eventId, ids: chunk.map(row => row.id), status });
      return slotBindVersionedWhere(eventId, chunk, status);
    },
  });
  assert.deepEqual(calls, [
    { eventId: "event-a", ids: ["slot-a1", "slot-a2"], status: "reserved" },
    { eventId: "event-b", ids: ["slot-b1"], status: "reserved" },
  ]);
  assert.equal(plan.mutationStatements.length, 2);
  assert.deepEqual(plan.expectedMutationChanges, [2, 1]);
  assert.deepEqual(plan.eventIds, ["event-a", "event-b"]);
  assert.deepEqual(plan.rebuildTargets, [
    { targetType: "event_slots", targetId: "event-a", reason: "x_id_approved_slot_bind",
      priority: "high", requestedByUserId: "reviewer" },
    { targetType: "event_slots", targetId: "event-b", reason: "x_id_approved_slot_bind",
      priority: "high", requestedByUserId: "reviewer" },
  ]);
  assert.deepEqual(plan.audits, rows.map(before => ({
    table_name: "slots", target_id: before.id, operation: "UPDATE",
    before: { ...before },
    after: { ...before, x_user_id: "canonical-x", updated_at: 30, version: before.version + 1 },
    actor_user_id: "reviewer", actor_x_user_id: null,
    reason: "slot bind on X approve", context: "x-identity-request", retention_class: "normal",
  })));
  assert.notStrictEqual(plan.audits[0].before, rows[0]);
  assert.notStrictEqual(plan.audits[0].after, rows[0]);
  assert.equal(rows[0].x_user_id, undefined, "planning never mutates the pre-read row");
  const compiled = plan.mutationStatements.map(statement => statement.toSQL());
  assert.ok(compiled[0].sql.toUpperCase().includes("UPDATE"));
  assert.ok(compiled[0].params.includes("event-a"));
  assert.ok(compiled[1].params.includes("event-b"));
  assert.throws(() => planXIdSlotBindPage(db, {
    chunks: [[]], bindTargetXUserId: "canonical-x", actorUserId: "reviewer",
    actorXUserId: null, now: 30, versionedWhere: slotBindVersionedWhere,
  }), /Invalid empty X ID slot-bind page chunk/);
  assert.throws(() => planXIdSlotBindPage(db, {
    chunks: [[rows[0], rows[2]]], bindTargetXUserId: "canonical-x", actorUserId: "reviewer",
    actorXUserId: null, now: 30, versionedWhere: slotBindVersionedWhere,
  }), /Invalid mixed-event X ID slot-bind chunk/);
});

test("U05x-C2b page CAS failure rolls back earlier event chunks and all audit writes", () => {
  const rows = [
    { id: "slot-a1", event_id: "event-a", version: 2, updated_at: 10, reserved_x_id_snapshot: "submitted-x" },
    { id: "slot-a2", event_id: "event-a", version: 4, updated_at: 11, reserved_x_id_snapshot: null },
    { id: "slot-b1", event_id: "event-b", version: 7, updated_at: 12, reserved_x_id_snapshot: "@submitted-x" },
  ];
  const plan = planXIdSlotBindPage(db, {
    chunks: [[rows[0], rows[1]], [rows[2]]],
    bindTargetXUserId: "canonical-x", actorUserId: "reviewer",
    actorXUserId: "reviewer-x", now: 30, versionedWhere: slotBindVersionedWhere,
  });
  const setup = () => {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE slots (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL, status TEXT NOT NULL,
        x_user_id TEXT, version INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        reserved_x_id_snapshot TEXT
      );
      CREATE TABLE marker_audit (
        target_id TEXT NOT NULL, before_json TEXT NOT NULL, after_json TEXT NOT NULL,
        actor_user_id TEXT NOT NULL, actor_x_user_id TEXT
      );
    `);
    for (const row of rows) {
      sqlite.prepare("INSERT INTO slots VALUES (?, ?, 'reserved', NULL, ?, ?, ?)")
        .run(row.id, row.event_id, row.version, row.updated_at, row.reserved_x_id_snapshot);
    }
    return sqlite;
  };
  const execute = (sqlite) => {
    const statements = plan.mutationStatements.map(statement => statement.toSQL());
    sqlite.exec("BEGIN");
    try {
      for (let index = 0; index < statements.length; index += 1) {
        sqlite.prepare(statements[index].sql).run(...statements[index].params);
        const assertion = new SQLiteSyncDialect().sqlToQuery(assertChanges(plan.expectedMutationChanges[index]));
        sqlite.prepare(assertion.sql).get(...assertion.params);
      }
      for (const audit of plan.audits) {
        sqlite.prepare("INSERT INTO marker_audit VALUES (?, ?, ?, ?, ?)")
          .run(audit.target_id, JSON.stringify(audit.before), JSON.stringify(audit.after),
            audit.actor_user_id, audit.actor_x_user_id);
      }
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  };
  const success = setup();
  try {
    execute(success);
    assert.deepEqual(success.prepare("SELECT id, x_user_id, version, updated_at FROM slots ORDER BY id").all().map(row => ({ ...row })), [
      { id: "slot-a1", x_user_id: "canonical-x", version: 3, updated_at: 30 },
      { id: "slot-a2", x_user_id: "canonical-x", version: 5, updated_at: 30 },
      { id: "slot-b1", x_user_id: "canonical-x", version: 8, updated_at: 30 },
    ]);
    assert.equal(success.prepare("SELECT COUNT(*) AS n FROM marker_audit").get().n, 3);
  } finally {
    success.close();
  }
  const stale = setup();
  try {
    // The second event's row changes after planning. The first event's update
    // executes, then the exact expected-one assertion aborts the whole batch.
    stale.prepare("UPDATE slots SET version = version + 1 WHERE id = 'slot-b1'").run();
    const before = stale.prepare("SELECT * FROM slots ORDER BY id").all().map(row => ({ ...row }));
    assert.throws(() => execute(stale));
    assert.deepEqual(stale.prepare("SELECT * FROM slots ORDER BY id").all().map(row => ({ ...row })), before);
    assert.equal(stale.prepare("SELECT COUNT(*) AS n FROM marker_audit").get().n, 0);
  } finally {
    stale.close();
  }
});

test("U05x-C slot-bind budget includes queue state invalidation and strict actor-X audit validation", () => {
  const rows = [];
  for (let event = 0; event < 7; event += 1) {
    for (let slot = 0; slot < 3; slot += 1) {
      rows.push({ event_id: `event-${event}`, id: `${event}-${slot}` });
    }
  }
  rows.push({ event_id: "event-7", id: "7-0" });
  rows.push({ event_id: "event-8", id: "8-0" });

  const chunks = groupXIdSlotBindChunks(rows, 3);
  assert.equal(chunks.length, 9);
  assert.deepEqual(chunks.map((chunk) => chunk.length), [3, 3, 3, 3, 3, 3, 3, 1, 1]);

  const budgetFor = (candidateChunks, actorXValidationQueryCount) => {
    const slotCount = candidateChunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const eventCount = new Set(candidateChunks.flatMap((chunk) => chunk.map((row) => row.event_id))).size;
    const queueStatementCount = Math.ceil(eventCount / 100) + 1;
    const mutationStatementCount = candidateChunks.length + queueStatementCount;
    return planD1AuditMutationBudget({
      mutationStatementCount,
      mutationAssertionCount: mutationStatementCount,
      auditEntryCount: slotCount,
      postAuditStatementCount: 0,
      distinctActorCount: 1,
      actorXValidationQueryCount,
      preloadedSettings: false,
      preloadedActorCount: 0,
      callerQueryCount: D1_RESERVED_CALLER_QUERIES,
    });
  };

  // Non-admin operator with an X audit actor: strict audit validation adds
  // one preparation query, so only six chunks / eighteen slots fit.
  const actorPlan = planXIdSlotBindBatchBudget(chunks, { actorXValidationQueryCount: 1 });
  assert.equal(actorPlan.chunks.length, 6);
  assert.equal(actorPlan.deferred, 5);
  assert.equal(actorPlan.chunks.flat().length, 18);
  const actorBudget = budgetFor(actorPlan.chunks, 1);
  assert.equal(actorBudget.totalQueryCount, 47);
  assert.equal(actorBudget.withinLimit, true);
  const actorNextCandidate = budgetFor(chunks.slice(0, 7), 1);
  assert.equal(actorNextCandidate.totalQueryCount, 51);
  assert.equal(actorNextCandidate.withinLimit, false);

  // Admin mutation has no actor-X validation query: seven chunks / twenty-one
  // slots fit exactly at 50, but the eighth candidate would require 52.
  const adminPlan = planXIdSlotBindBatchBudget(chunks, { actorXValidationQueryCount: 0 });
  assert.equal(adminPlan.chunks.length, 7);
  assert.equal(adminPlan.deferred, 2);
  assert.equal(adminPlan.chunks.flat().length, 21);
  const adminBudget = budgetFor(adminPlan.chunks, 0);
  assert.equal(adminBudget.totalQueryCount, 50);
  assert.equal(adminBudget.withinLimit, true);
  const adminNextCandidate = budgetFor(chunks.slice(0, 8), 0);
  assert.equal(adminNextCandidate.totalQueryCount, 52);
  assert.equal(adminNextCandidate.withinLimit, false);
});

test("U05x-C slot-bind budget preserves the maximal ordered prefix across event and audit boundaries", () => {
  // Frozen previous prefix-based oracle: count every accepted row and
  // distinct event from scratch, using the actual common budget planner.
  const previous = (chunks, options) => {
    const accepted = [];
    let acceptedCount = 0;
    const total = chunks.reduce((n, rows) => n + rows.length, 0);
    for (const chunk of chunks) {
      if (!chunk.length) throw new Error("Invalid empty X ID slot-bind chunk");
      const candidate = [...accepted, [...chunk]];
      const slotCount = acceptedCount + chunk.length;
      const events = new Set(candidate.flatMap(rows => rows.map(row => row.event_id)));
      const statements = candidate.length + Math.ceil(events.size / 100) + 1;
      const budget = planD1AuditMutationBudget({
        mutationStatementCount: statements, mutationAssertionCount: statements,
        preMutationAssertionCount: options.preMutationAssertionCount,
        auditEntryCount: slotCount, postAuditStatementCount: 0,
        distinctActorCount: 1,
        actorXValidationQueryCount: options.actorXValidationQueryCount,
        preloadedSettings: false, preloadedActorCount: 0,
        callerQueryCount: options.callerQueryCount ?? D1_RESERVED_CALLER_QUERIES,
      });
      if (!budget.withinLimit || budget.totalQueryCount > 50) break;
      accepted.push([...chunk]);
      acceptedCount = slotCount;
    }
    return { chunks: accepted, deferred: total - acceptedCount };
  };
  for (const size of [0, 1, 4, 5, 18, 21, 29, 30]) {
    for (const eventCount of [1, 2, 7, 30]) {
      const rows = Array.from({ length: size }, (_, index) => Object.freeze({
        event_id: "e" + (index % eventCount), id: "slot-" + index,
      }));
      for (const maxRows of [1, 2, 3]) {
        const chunks = groupXIdSlotBindChunks(rows, maxRows).map(Object.freeze);
        for (const actorXValidationQueryCount of [0, 1]) {
          for (const callerQueryCount of [undefined, 0, 3, 18, 25, 39, 49, 50]) {
            for (const preMutationAssertionCount of [0, 1, 3]) {
              const options = { actorXValidationQueryCount, callerQueryCount, preMutationAssertionCount };
              const actual = planXIdSlotBindBatchBudget(chunks, options);
              assert.deepEqual(actual, previous(chunks, options));
              assert.equal(actual.chunks.flat().length + actual.deferred, rows.length);
              actual.chunks.forEach((chunk, i) => {
                assert.notEqual(chunk, chunks[i]);
                assert.ok(chunk.every((row, j) => row === chunks[i][j]));
              });
            }
          }
        }
      }
    }
  }
  const row = { event_id: "e", id: "slot" };
  assert.throws(() => planXIdSlotBindBatchBudget([[row], []], {
    actorXValidationQueryCount: 0, callerQueryCount: 0,
  }), /Invalid empty X ID slot-bind chunk/);
  assert.deepEqual(planXIdSlotBindBatchBudget([[row], []], {
    actorXValidationQueryCount: 0, callerQueryCount: 50,
  }), { chunks: [], deferred: 1 });
});

test("U05x-C slot-bind grouping directly retains CURRENT event and row ordering across chunk sizes", () => {
  const historical = (rows, size) => {
    const byEvent = new Map();
    for (const row of rows) {
      const values = byEvent.get(row.event_id) ?? [];
      values.push(row); byEvent.set(row.event_id, values);
    }
    const chunks = [];
    for (const values of byEvent.values()) {
      for (let i = 0; i < values.length; i += size) chunks.push(values.slice(i, i + size));
    }
    return chunks;
  };
  const keys = ["e0", "e1", "e2", "e3", "日本", "😀", "A", "a", "0", "10"];
  const distributions = [
    i => 0, i => i % keys.length, i => i % 2,
    i => Math.floor(i / 4) % keys.length,
    i => (i * i + 3 * i) % keys.length,
    i => (keys.length - 1 - i % keys.length),
  ];
  for (let count = 0; count <= 30; count++) for (const keyFor of distributions) {
    const rows = Object.freeze(Array.from({ length: count }, (_, i) => Object.freeze({
      event_id: keys[keyFor(i)], id: "s" + i,
    })));
    for (const size of [1, 2, 3, 4, 7, 30, 31, Number.MAX_SAFE_INTEGER]) {
      const expected = historical(rows, size);
      const actual = groupXIdSlotBindChunks(rows, size);
      assert.deepEqual(actual, expected);
      assert.equal(actual.flat().length, count);
      assert.ok(actual.every(chunk => chunk.length > 0 && chunk.length <= size));
      assert.ok(actual.every((chunk, i) => chunk.every((row, j) => row === expected[i][j])));
      // Each returned chunk is independently allocated and never aliases the
      // caller array, including a single event fitting entirely in one chunk.
      assert.ok(actual.every(chunk => chunk !== rows));
      assert.equal(new Set(actual).size, actual.length);
      for (const chunk of actual) chunk.length = 0;
      assert.deepEqual(groupXIdSlotBindChunks(rows, size), expected);
    }
  }
  for (const invalid of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => groupXIdSlotBindChunks([], invalid), /Invalid X ID slot-bind chunk size/);
  }
});

test("U05x-C slot-bind budget admits the maximal whole-chunk prefix across 0..30 rows", () => {
  const distributions = [
    i => 0, i => i, i => i % 2, i => i % 5, i => Math.floor(i / 4),
  ];
  // Independent fixed accounting for the bounded <=30-row page:
  // one queue UPSERT + one generation UPDATE, each with a changes assertion,
  // two audit statements per four rows, settings and actor preparation.
  const queryCount = (chunks, caller, pre, actorX) =>
    caller + pre + 2 * (chunks.length + 2) +
    2 * Math.ceil(chunks.reduce((n, c) => n + c.length, 0) / 4) + 2 + actorX;
  for (const distribution of distributions) {
    for (let size = 0; size <= 30; size++) {
      const rows = Object.freeze(Array.from({ length: size }, (_, i) => Object.freeze({
        event_id: "e" + distribution(i), id: "s" + i,
      })));
      const expectedChunks = [];
      for (const event of [...new Set(rows.map(r => r.event_id))]) {
        const eventRows = rows.filter(r => r.event_id === event);
        for (let i = 0; i < eventRows.length; i += 3) expectedChunks.push(eventRows.slice(i, i + 3));
      }
      const chunks = groupXIdSlotBindChunks(rows, 3);
      assert.deepEqual(chunks, expectedChunks);
      Object.freeze(chunks.map(Object.freeze));
      for (const actorXValidationQueryCount of [0, 1]) {
        for (const preMutationAssertionCount of [0, 1, 2, 3]) {
          for (const callerQueryCount of [0, 1, 3, 18, 45, 50]) {
            let accepted = 0;
            for (let i = 1; i <= expectedChunks.length; i++) {
              if (queryCount(expectedChunks.slice(0, i), callerQueryCount,
                  preMutationAssertionCount, actorXValidationQueryCount) > 50) break;
              accepted = i;
            }
            const plan = planXIdSlotBindBatchBudget(chunks, {
              actorXValidationQueryCount, preMutationAssertionCount, callerQueryCount,
            });
            const prefix = expectedChunks.slice(0, accepted);
            assert.deepEqual(plan.chunks, prefix);
            assert.equal(plan.deferred, size - prefix.flat().length);
            assert.equal(plan.chunks.flat().length + plan.deferred, size);
            if (accepted > 0) assert.ok(queryCount(plan.chunks, callerQueryCount,
              preMutationAssertionCount, actorXValidationQueryCount) <= 50);
            if (accepted < chunks.length) assert.ok(queryCount(expectedChunks.slice(0, accepted + 1),
              callerQueryCount, preMutationAssertionCount, actorXValidationQueryCount) > 50);
          }
        }
      }
      assert.deepEqual(chunks, expectedChunks);
    }
  }
});

test("U05x-C slot-bind budget accounts for the exact 50-query boundary", () => {
  // Four audit rows occupy one INSERT/assertion chunk; the fifth adds a
  // second. Both event targets fit in a single queue UPSERT plus generation.
  const rows = Array.from({ length: 5 }, (_, i) =>
    Object.freeze({ event_id: i === 4 ? "e2" : "e1", id: "slot-" + i }));
  const chunks = [Object.freeze(rows.slice(0, 4)), Object.freeze(rows.slice(4))];
  for (const actorXValidationQueryCount of [0, 1]) {
    for (const preMutationAssertionCount of [0, 1, 3]) {
      const fixed = actorXValidationQueryCount + preMutationAssertionCount;
      for (const [callerQueryCount, accepted, deferred] of [
        [35 - fixed, 2, 0], [36 - fixed, 2, 0], [37 - fixed, 1, 1],
        [39 - fixed, 1, 1], [40 - fixed, 1, 1], [41 - fixed, 0, 5],
      ]) {
        const actual = planXIdSlotBindBatchBudget(chunks, {
          actorXValidationQueryCount, preMutationAssertionCount, callerQueryCount,
        });
        assert.deepEqual(actual, { chunks: chunks.slice(0, accepted), deferred });
        assert.equal(actual.chunks.flat().length + deferred, rows.length);
      }
    }
  }
});

test("U05x-C2c SA-090 shared candidate read retains CURRENT exact SQL, row cap, order and raw snapshot matching", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const columns = Object.values(getTableColumns(slots)).map(column => column.name);
    const integerFields = new Set(["start_time","sort_order","updated_at","version"]);
    const q = name => '"' + name.replaceAll('"','""') + '"';
    sqlite.exec("CREATE TABLE slots (" + columns.map(name =>
      q(name) + (integerFields.has(name) ? " INTEGER" : " TEXT")).join(",") + ")");
    const insert = sqlite.prepare("INSERT INTO slots (" + columns.map(q).join(",") +
      ") VALUES (" + columns.map(() => "?").join(",") + ")");
    const put = (id, overrides = {}) => {
      const row = { id, event_id:"a", reserved_by_user_id:"applicant", status:"reserved",
        x_user_id:null, reserved_x_id_snapshot:"mixed", start_time:10, sort_order:0,
        updated_at:1, version:1, ...overrides };
      insert.run(...columns.map(name => row[name] ?? null));
    };
    put("first",{start_time:null,reserved_x_id_snapshot:"@@MiXeD  "});
    put("second",{start_time:1,reserved_x_id_snapshot:"MIXED"});
    put("third",{start_time:1,sort_order:1,reserved_x_id_snapshot:"@mixed"});
    put("a-tie",{start_time:10});
    put("b-tie",{start_time:10});
    put("null",{start_time:0,reserved_x_id_snapshot:null});
    put("blank",{reserved_x_id_snapshot:""});
    put("leading-at",{reserved_x_id_snapshot:" @mixed "});
    put("other-x",{reserved_x_id_snapshot:"other"});
    put("other-owner",{reserved_by_user_id:"another"});
    put("available",{status:"available"});
    put("submitted",{status:"submitted"});
    put("already-bound",{x_user_id:"mixed"});
    for (let i=0;i<35;i++) put("p"+String(i).padStart(2,"0"),{event_id:"zz",start_time:i});
    const before = sqlite.prepare("SELECT * FROM slots ORDER BY id").all();
    for (const allowNullSnapshot of [false,true]) {
      const input = {requestedAuthUserId:"applicant",submittedXUserId:"mixed",allowNullSnapshot};
      const compiled = buildXIdSlotBindCandidateQuery(db,input).toSQL();
      // CURRENT expression before extraction (not JS normalization).
      const matching = sql`lower(trim(ltrim(${slots.reserved_x_id_snapshot}, '@'))) = ${input.submittedXUserId}`;
      const original = db.select().from(slots).where(and(
        eq(slots.reserved_by_user_id,input.requestedAuthUserId),eq(slots.status,"reserved"),
        isNull(slots.x_user_id),allowNullSnapshot?or(isNull(slots.reserved_x_id_snapshot),matching):matching,
      )).orderBy(asc(slots.event_id),asc(slots.start_time),asc(slots.sort_order),asc(slots.id)).limit(30).toSQL();
      assert.deepEqual(compiled.params,original.params);
      const rows = sqlite.prepare(compiled.sql).all(...compiled.params);
      const reference = sqlite.prepare(original.sql).all(...original.params);
      assert.deepEqual(rows,reference);
      const expected = ["first",...(allowNullSnapshot?["null"]:[]),"second","third","a-tie","b-tie"];
      expected.push(...Array.from({length:30-expected.length},(_,i)=>"p"+String(i).padStart(2,"0")));
      assert.equal(XID_SLOT_BIND_PAGE_SIZE,30);
      assert.deepEqual(rows.map(row=>row.id),expected);
      assert.equal(rows[0].reserved_x_id_snapshot,"@@MiXeD  ");
      assert.equal(Object.keys(rows[0]).length,columns.length);
      assert.ok(rows.every(row=>row.x_user_id===null && row.status==="reserved" && row.reserved_by_user_id==="applicant"));
    }
    for (const [requestedAuthUserId,submittedXUserId] of [
      ["applicant","missing"],["missing","mixed"],["applicant","mixed' OR 1=1 --"],
    ]) {
      const compiled=buildXIdSlotBindCandidateQuery(db,{requestedAuthUserId,submittedXUserId,allowNullSnapshot:false}).toSQL();
      assert.deepEqual(sqlite.prepare(compiled.sql).all(...compiled.params),[]);
    }
    assert.deepEqual(sqlite.prepare("SELECT * FROM slots ORDER BY id").all(),before);
  } finally { sqlite.close(); }
});

test("U05x-C2j staged slot snapshot CAS protects every column and rolls back earlier chunks", async () => {
  const { planXIdSlotBindSnapshotPage } = await import("../src/xid/linkRequestReview.ts");
  const first = { id: "a", event_id: "event-a", reserved_by_user_id: "applicant", x_user_id: null,
    reserved_x_id_snapshot: "@@MiXeD ", display_name: "name", slot_label: null,
    start_time: 10, sort_order: 0, reservation_group_id: "group", video_id: null,
    status: "reserved", updated_at: 10, version: 1 };
  const second = { ...first, id: "b", event_id: "event-b", reserved_x_id_snapshot: null };
  const input = { chunks: [[first], [second]], requestedAuthUserId: "applicant",
    authority: { kind: "ready", submittedXUserId: "mixed", bindTargetXUserId: "canonical", allowNullSnapshot: true },
    actorUserId: "reviewer", actorXUserId: null, now: 30 };
  const plan = planXIdSlotBindSnapshotPage(db, input);
  const compiled = plan.mutationStatements.map(statement => statement.toSQL());
  assert.deepEqual(plan.expectedMutationChanges, [1, 1]);
  assert.deepEqual(plan.eventIds, ["event-a", "event-b"]);
  assert.deepEqual(plan.audits.map(audit => audit.before), [first, second]);
  assert.deepEqual(plan.audits.map(audit => audit.after),
    [first, second].map(row => ({ ...row, x_user_id: "canonical", updated_at: 30, version: 2 })));
  const columns = Object.keys(getTableColumns(slots));
  assert.deepEqual([...columns].sort(), Object.keys(first).sort());
  const ints = new Set(["start_time", "sort_order", "updated_at", "version"]);
  const quote = name => '"' + name.replaceAll('"', '""') + '"';
  const changes = { id: "moved", event_id: "other", reserved_by_user_id: "other",
    x_user_id: "already", reserved_x_id_snapshot: "mixed", display_name: "other",
    slot_label: "label", start_time: 11, sort_order: 1, reservation_group_id: null,
    video_id: "video", status: "submitted", updated_at: 11, version: 2 };
  for (const field of [null, ...columns]) {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec("CREATE TABLE slots (" + columns.map(name => quote(name) +
        (name === "id" ? " TEXT PRIMARY KEY" : ints.has(name) ? " INTEGER" : " TEXT")).join(",") +
        "); CREATE TABLE audit_write (id TEXT PRIMARY KEY)");
      const insert = sqlite.prepare("INSERT INTO slots (" + columns.map(quote).join(",") +
        ") VALUES (" + columns.map(() => "?").join(",") + ")");
      for (const row of [first, second]) insert.run(...columns.map(name => row[name]));
      if (field) sqlite.prepare("UPDATE slots SET " + quote(field) + "=? WHERE id='b'").run(changes[field]);
      const before = sqlite.prepare("SELECT * FROM slots ORDER BY id").all();
      const execute = () => {
        sqlite.exec("BEGIN");
        try {
          for (let i = 0; i < compiled.length; i++) {
            sqlite.prepare(compiled[i].sql).run(...compiled[i].params);
            const assertion = new SQLiteSyncDialect().sqlToQuery(assertChanges(plan.expectedMutationChanges[i]));
            sqlite.prepare(assertion.sql).get(...assertion.params);
          }
          for (const audit of plan.audits) sqlite.prepare("INSERT INTO audit_write VALUES (?)").run(audit.target_id);
          sqlite.exec("COMMIT");
        } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
      };
      if (field) {
        assert.throws(execute, /malformed JSON/, field);
        assert.deepEqual(sqlite.prepare("SELECT * FROM slots ORDER BY id").all(), before, field);
      } else {
        execute();
        assert.deepEqual(sqlite.prepare("SELECT x_user_id, version, updated_at FROM slots ORDER BY id").all()
          .map(row => ({ ...row })), [{ x_user_id: "canonical", version: 2, updated_at: 30 },
            { x_user_id: "canonical", version: 2, updated_at: 30 }]);
      }
      assert.equal(sqlite.prepare("SELECT count(*) AS n FROM audit_write").get().n, field ? 0 : 2);
    } finally { sqlite.close(); }
  }
  const max = planXIdSlotBindSnapshotPage(db, { ...input, chunks: [[first,
    { ...first, id: "a2" }, { ...first, id: "a3" }]] });
  assert.ok(max.mutationStatements[0].toSQL().params.length <= 44);
  assert.deepEqual(max.expectedMutationChanges, [3]);
  for (const bad of [[], [[]], [[first, second]], [[first], [first]],
    [[first, { ...first, id: "a2" }, { ...first, id: "a3" }, { ...first, id: "a4" }]],
    [[{ ...first, reserved_by_user_id: "foreign" }]], [[{ ...first, display_name: undefined }]],
    [[{ ...first, get slot_label() { throw Error("private"); } }]]]) {
    assert.throws(() => planXIdSlotBindSnapshotPage(db, { ...input, chunks: bad }));
  }
  for (const field of ["id", "event_id", "reserved_by_user_id", "reserved_x_id_snapshot",
    "display_name", "slot_label", "reservation_group_id", "video_id", "status"]) {
    for (const value of ["prefix\u0000tail", "\uD800", "\uDC00"]) {
      assert.throws(() => planXIdSlotBindSnapshotPage(db, { ...input,
        chunks: [[{ ...first, [field]: value }]] }));
    }
  }
  // Valid Unicode scalars survive the exact audit image unchanged.
  for (const value of ["日本語😀", "\uFFFD", "  name  ", "\u0001"]) {
    const row = { ...first, display_name: value, slot_label: value };
    const unicode = planXIdSlotBindSnapshotPage(db, { ...input, chunks: [[row]] });
    assert.deepEqual(unicode.audits[0].before, row);
    assert.match(unicode.mutationStatements[0].toSQL().sql, /typeof\(.*\).*'text'/);
  }
  const copied = { ...first, extra: "not an audit column" };
  const stable = planXIdSlotBindSnapshotPage(db, { ...input, chunks: [[copied]] });
  copied.display_name = "changed";
  assert.deepEqual(stable.audits[0].before, first);
  assert.equal(stable.audits[0].after.display_name, "name");
});
 
test("U05x-C2j staged page rejects sparse or accessor chunk vectors before SQL planning", async () => {
  const { planXIdSlotBindSnapshotPage } = await import("../src/xid/linkRequestReview.ts");
  const first = { id: "a", event_id: "event-a", reserved_by_user_id: "applicant", x_user_id: null,
    reserved_x_id_snapshot: "mixed", display_name: null, slot_label: null,
    start_time: 10, sort_order: null, reservation_group_id: "group", video_id: null,
    status: "reserved", updated_at: 10, version: 1 };
  const second = { ...first, id: "b" };
  const input = { requestedAuthUserId: "applicant",
    authority: { kind: "ready", submittedXUserId: "mixed", bindTargetXUserId: "canonical", allowNullSnapshot: true },
    actorUserId: "reviewer", actorXUserId: null, now: 30 };
  let touches = 0, getters = 0;
  const noDb = new Proxy({}, { get() { touches++; throw Error("unexpected SQL planning"); } });
  const accessor = (value) => Object.defineProperty([], 0, {
    enumerable: true, configurable: true, get() { getters++; return value; },
  });
  const inherited = (value) => {
    const vector = new Array(1);
    Object.setPrototypeOf(vector, Object.assign(Object.create(Array.prototype), { 0: value }));
    return vector;
  };
  for (const chunks of [
    [[first, ,]], [[, first]], [[first, , second]], [[first, ,], [second]],
    [ , [first]], [[first], ,], [[first], [ , ]],
    [accessor(first)], accessor([first]), [inherited(first)], inherited([first]),
  ]) {
    assert.throws(() => planXIdSlotBindSnapshotPage(noDb, { ...input, chunks }),
      /Invalid X ID slot-bind snapshot page/);
  }
  assert.equal(touches, 0);
  assert.equal(getters, 0);
  const inner = [first, second];
  const outer = [inner];
  for (const vector of [inner, outer]) {
    for (const method of ["flat", "map", Symbol.iterator]) {
      Object.defineProperty(vector, method, { value() { throw Error("caller method"); } });
    }
  }
  const plan = planXIdSlotBindSnapshotPage(db, { ...input, chunks: outer });
  assert.deepEqual(plan.expectedMutationChanges, [2]);
  assert.deepEqual(plan.audits.map(audit => audit.before), [first, second]);
  assert.deepEqual(plan.eventIds, ["event-a"]);

  // Both vector layers expose only their own data descriptors. Ordinary
  // property reads (including repeated length reads) must not participate.
  const reads = [];
  const descriptorOnly = (values) => new Proxy(values, {
    get(_target, key) { throw Error("unexpected vector property: " + String(key)); },
    getOwnPropertyDescriptor(target, key) {
      reads.push(String(key));
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  for (let count = 1; count <= 30; count++) {
    for (const chunkSize of [1, 2, 3]) {
      const rows = Array.from({ length: count }, (_, n) => ({ ...first, id: "row-" + n }));
      const chunks = [];
      for (let offset = 0; offset < rows.length; offset += chunkSize) {
        chunks.push(rows.slice(offset, offset + chunkSize));
      }
      const expected = planXIdSlotBindSnapshotPage(db, { ...input, chunks });
      reads.length = 0;
      const actual = planXIdSlotBindSnapshotPage(db, {
        ...input, chunks: descriptorOnly(chunks.map(descriptorOnly)),
      });
      assert.equal(reads.filter(key => key === "length").length, chunks.length + 1);
      assert.equal(reads.length, chunks.length * 2 + count + 1);
      assert.deepEqual(actual.expectedMutationChanges, expected.expectedMutationChanges);
      assert.deepEqual(actual.audits, expected.audits);
      assert.deepEqual(actual.eventIds, expected.eventIds);
      assert.deepEqual(actual.audits.map(audit => audit.before), rows);
    }
  }
});

test("U05x-C2i staged page marker assertion aborts stale marker or target before slot and audit writes", async () => {
  const { planXIdSlotBindPageMarkerAssertion } = await import("../src/xid/linkRequestReview.ts");
  const request = { id: "req", request_type: "alias", status: "approved",
    requested_by_auth_user_id: "applicant", requested_x_id: " @MiXeD ",
    target_x_user_id: "legacy", slot_bind_status: "pending",
    slot_bind_attempt_count: 2, slot_bind_updated_at: 30, updated_at: 20 };
  const expectedToken = { attemptCount: 2, updatedAt: 30 };
  const authority = { kind: "ready", submittedXUserId: "mixed",
    bindTargetXUserId: "canonical", allowNullSnapshot: false };
  const input = { request, expectedToken, authority };
  const faults = [
    ["UPDATE x_identity_requests SET id='other'", "request id"],
    ["UPDATE x_identity_requests SET request_type='existing_link'", "type"],
    ["UPDATE x_identity_requests SET status='rejected'", "status"],
    ["UPDATE x_identity_requests SET slot_bind_status='complete'", "marker state"],
    ["UPDATE x_identity_requests SET requested_by_auth_user_id='other'", "owner"],
    ["UPDATE x_identity_requests SET requested_x_id='mixed'", "raw submitted identity"],
    ["UPDATE x_identity_requests SET target_x_user_id=NULL", "alias target"],
    ["UPDATE x_identity_requests SET slot_bind_attempt_count=3", "attempt"],
    ["UPDATE x_identity_requests SET slot_bind_updated_at=31", "timestamp"],
    ["UPDATE x_identity_requests SET slot_bind_updated_at=NULL", "null timestamp"],
    ["UPDATE x_identity_requests SET updated_at=21", "request update"],
    ["DELETE FROM x_identity_requests", "missing request"],
    ["UPDATE x_users SET approval_status='pending' WHERE id='canonical'", "unapproved target"],
    ["DELETE FROM x_users WHERE id='canonical'", "missing target"],
  ];
  const compiled = new SQLiteSyncDialect().sqlToQuery(planXIdSlotBindPageMarkerAssertion(db, input).getSQL());
  assert.ok(compiled.params.length <= 100);
  // A planning-only Drizzle client above rejects any actual D1 access.
  for (const [fault, label] of [[null, "healthy"], ...faults]) {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec("CREATE TABLE x_identity_requests (id TEXT PRIMARY KEY, request_type TEXT, status TEXT, " +
        "requested_by_auth_user_id TEXT, requested_x_id TEXT, target_x_user_id TEXT, slot_bind_status TEXT, " +
        "slot_bind_attempt_count INTEGER, slot_bind_updated_at INTEGER, updated_at INTEGER);" +
        "CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT);" +
        "CREATE TABLE slot_write (id TEXT PRIMARY KEY); CREATE TABLE audit_write (id TEXT PRIMARY KEY);" +
        "INSERT INTO x_users VALUES ('canonical','approved'),('legacy','approved');");
      sqlite.prepare("INSERT INTO x_identity_requests VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(request.id, request.request_type, request.status, request.requested_by_auth_user_id,
          request.requested_x_id, request.target_x_user_id, request.slot_bind_status,
          request.slot_bind_attempt_count, request.slot_bind_updated_at, request.updated_at);
      if (fault) sqlite.exec(fault);
      const before = sqlite.prepare("SELECT * FROM x_identity_requests").all();
      const execute = () => {
        sqlite.exec("BEGIN");
        try {
          sqlite.prepare(compiled.sql).get(...compiled.params);
          sqlite.exec("INSERT INTO slot_write VALUES ('slot'); INSERT INTO audit_write VALUES ('audit');");
          sqlite.exec("COMMIT");
        } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
      };
      if (fault) assert.throws(execute, /malformed JSON/, label);
      else execute();
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM slot_write").get().n, fault ? 0 : 1, label);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_write").get().n, fault ? 0 : 1, label);
      assert.deepEqual(sqlite.prepare("SELECT * FROM x_identity_requests").all(), before, label);
    } finally { sqlite.close(); }
  }
  for (const patch of [
    { expectedToken: { ...expectedToken, attemptCount: 3 } },
    { expectedToken: { ...expectedToken, updatedAt: null } },
    { request: { ...request, slot_bind_status: "complete" } },
    { request: { ...request, request_type: "merge" } },
    { request: { ...request, target_x_user_id: null } },
    { request: { ...request, requested_x_id: "other" } },
    { authority: { ...authority, bindTargetXUserId: "" } },
    { authority: { kind: "no_target" } },
  ]) assert.throws(() => planXIdSlotBindPageMarkerAssertion(db, { ...input, ...patch }), /Invalid X ID slot-bind page marker/);
  // NULL target is valid for ordinary link requests and compared NULL-safely.
  const ordinary = new SQLiteSyncDialect().sqlToQuery(planXIdSlotBindPageMarkerAssertion(db, {
    ...input, request: { ...request, request_type: "new_link", target_x_user_id: null },
  }).getSQL());
  assert.ok(ordinary.params.includes(null));
  assert.ok(ordinary.params.includes("new_link"));
});

test("U05x-C2h staged slot-bind page preserves the SELECT and budgets only validated full rows", async () => {
  const { prepareXIdSlotBindCandidatePage } = await import("../src/xid/linkRequestReview.ts");
  const columns = Object.values(getTableColumns(slots)).map(column => column.name);
  const makeRow = (id, patch = {}) => ({
    id, event_id: "event-a", reserved_by_user_id: "applicant", x_user_id: null,
    reserved_x_id_snapshot: "@@MiXeD  ", display_name: null, slot_label: null,
    start_time: 1, sort_order: 0, reservation_group_id: null, video_id: null,
    status: "reserved", updated_at: 10, version: 1, ...patch,
  });
  const authority = { kind: "ready", submittedXUserId: "mixed",
    bindTargetXUserId: "canonical", allowNullSnapshot: false };
  const input = { requestedAuthUserId: "applicant", authority, maxRowsPerChunk: 3,
    actorXValidationQueryCount: 1, callerQueryCountBeforePage: 17, preMutationAssertionCount: 2 };
  let reads = 0, batches = 0, query;
  const execute = (receipt, patch = {}) => {
    reads = 0; batches = 0; query = null;
    const statement = (sqlText, params = []) => ({
      bind: (...values) => statement(sqlText, values),
      async raw() {
        reads++; query = { sql: sqlText, params };
        if (receipt instanceof Error) throw receipt;
        return receipt.map(row => columns.map(name => row[name]));
      },
    });
    return prepareXIdSlotBindCandidatePage(drizzle({
      prepare: text => statement(text), batch() { batches++; throw Error("read-only"); },
    }), { ...input, ...patch });
  };
  const valid = Array.from({ length: 30 }, (_, i) => makeRow("s" + i, { event_id: "e" + Math.floor(i / 3) }));
  const plan = await execute(valid);
  assert.equal(plan.kind, "planned");
  const expected = planXIdSlotBindBatchBudget(groupXIdSlotBindChunks(valid, 3), {
    actorXValidationQueryCount: 1, callerQueryCount: 18, preMutationAssertionCount: 2,
  });
  assert.deepEqual(plan.chunks, expected.chunks);
  assert.equal(plan.deferred, expected.deferred);
  assert.equal(reads, 1); assert.equal(batches, 0);
  const compiled = buildXIdSlotBindCandidateQuery(db, {
    requestedAuthUserId: "applicant", submittedXUserId: "mixed", allowNullSnapshot: false,
  }).toSQL();
  assert.deepEqual(query.params, compiled.params, "staged wire guard adds no bind");
  assert.match(query.sql, /WITH page AS MATERIALIZED\s*\(\s*select\b/i, "exactly one CTE wrapper before SELECT");
  assert.match(query.sql, /raw_size AS MATERIALIZED/i);
  assert.deepEqual(await execute([]), { kind: "empty" });
  assert.equal(reads, 1);
  for (const bad of [
    [...valid, makeRow("overflow")], [valid[0], valid[0]],
    [makeRow("")], [makeRow("x", { event_id: "" })],
    [makeRow("x", { reserved_by_user_id: "other" })],
    [makeRow("x", { x_user_id: "already" })],
    [makeRow("x", { status: "submitted" })],
    [makeRow("x", { reserved_x_id_snapshot: null })],
    [makeRow("x", { reserved_x_id_snapshot: " @mixed " })],
    [makeRow("x", { reserved_x_id_snapshot: "mixed\n" })],
    [makeRow("x", { reserved_x_id_snapshot: "mixed\u0000" })],
    [makeRow("x", { version: Number.MAX_SAFE_INTEGER })],
    [makeRow("x", { version: 1.5 })],
    [makeRow("x", { updated_at: "10" })],
    [makeRow("x", { display_name: 123 })],
    ...["id", "event_id", "reserved_by_user_id", "reserved_x_id_snapshot",
      "display_name", "slot_label", "reservation_group_id", "video_id", "status"].flatMap(field =>
      ["prefix\u0000tail", "\uD800", "\uDC00"].map(value =>
        [makeRow("x", { [field]: value })])),
  ]) {
    assert.deepEqual(await execute(bad), { kind: "deferred", reason: "invalid_receipt" });
    assert.equal(reads, 1); assert.equal(batches, 0);
  }
  assert.equal((await execute([makeRow("null", { reserved_x_id_snapshot: null })], {
    authority: { ...authority, allowNullSnapshot: true },
  })).kind, "planned");
  assert.deepEqual(await execute(Error("PRIVATE_PROVIDER_ERROR")), { kind: "deferred", reason: "read_failed" });
  assert.deepEqual(await execute(valid, { callerQueryCountBeforePage: 49 }), { kind: "deferred", reason: "budget" });
  assert.equal(reads, 1);
  assert.deepEqual(await execute(valid, { callerQueryCountBeforePage: 50 }), { kind: "deferred", reason: "budget" });
  assert.equal(reads, 0);
  for (const patch of [{ callerQueryCountBeforePage: -1 }, { maxRowsPerChunk: 0 },
    { preMutationAssertionCount: -1 }, { authority: { kind: "no_target" } }]) {
    assert.deepEqual(await execute(valid, patch), { kind: "deferred", reason: "invalid_input" });
    assert.equal(reads, 0); assert.equal(batches, 0);
  }
});

test("U05x-C2h staged slot candidate page is byte-bounded before D1 transport", async () => {
  const { prepareXIdSlotBindCandidatePage } = await import("../src/xid/linkRequestReview.ts");
  const sqlite = new DatabaseSync(":memory:");
  try {
    const columns = Object.keys(getTableColumns(slots));
    const ints = new Set(["start_time","sort_order","updated_at","version"]);
    const quote = name => '"' + name.replaceAll('"','""') + '"';
    sqlite.exec("CREATE TABLE slots (" + columns.map(name =>
      quote(name) + (ints.has(name) ? " INTEGER" : " TEXT")).join(",") + ")");
    const insert = sqlite.prepare("INSERT INTO slots VALUES (" + columns.map(() => "?").join(",") + ")");
    const put = (i, patch = {}) => {
      const row = { id: "s" + String(i).padStart(2,"0"), event_id:"e",
        reserved_by_user_id:"applicant", x_user_id:null, reserved_x_id_snapshot:"@MiXeD ",
        display_name:null, slot_label:null, start_time:i, sort_order:0,
        reservation_group_id:null, video_id:null, status:"reserved", updated_at:10, version:1, ...patch };
      insert.run(...columns.map(name => row[name]));
    };
    let reads = 0, returned = [], lastParams, lastSql, readFailure;
    const statement = (text, params = []) => ({
      bind: (...values) => statement(text, values),
      async raw() {
        reads++; lastParams = params; lastSql = text;
        try {
          const stmt = sqlite.prepare(text);
          stmt.setReturnArrays(true);
          returned = stmt.all(...params);
          return returned;
        } catch (error) {
          readFailure = error;
          throw error;
        }
      },
    });
    const d1 = { prepare: text => statement(text), batch() { throw Error("read-only"); } };
    const authority = { kind:"ready", submittedXUserId:"mixed", bindTargetXUserId:"canonical", allowNullSnapshot:false };
    const input = { requestedAuthUserId:"applicant", authority, maxRowsPerChunk:3,
      actorXValidationQueryCount:0, callerQueryCountBeforePage:0, preMutationAssertionCount:3 };
    const execute = async (allowNullSnapshot = false) => {
      reads = 0; returned = []; lastSql = undefined; readFailure = undefined;
      const result = await prepareXIdSlotBindCandidatePage(drizzle(d1), {
        ...input, authority: { ...authority, allowNullSnapshot },
      });
      assert.equal(reads, 1);
      assert.match(lastSql, /WITH page AS MATERIALIZED\s*\(\s*select\b/i, "no nested CTE parentheses");
      assert.equal(readFailure, undefined, "native SQLite must execute the generated page SQL");
      assert.ok(Buffer.byteLength(JSON.stringify(returned), "utf8") <= 58 * 1024);
      const reference = buildXIdSlotBindCandidateQuery(db, {
        requestedAuthUserId:"applicant", submittedXUserId:"mixed", allowNullSnapshot,
      }).toSQL();
      assert.deepEqual(lastParams, reference.params);
      const stmt = sqlite.prepare(reference.sql);
      stmt.setReturnArrays(true);
      const original = stmt.all(...reference.params);
      assert.equal(returned.length, original.length, "never hide an over-budget nonempty page");
      if (result.kind === "planned" || result.kind === "empty") assert.deepEqual(returned, original);
      if (result.kind === "deferred") {
        assert.deepEqual(result, {kind:"deferred", reason:"invalid_receipt"});
        assert.ok(returned.length > 0 && returned.every(row => row.every(value => value === null)));
      }
      return result;
    };
    assert.deepEqual(await execute(), {kind:"empty"});
    for (const value of ["normal", "字".repeat(64), "😀".repeat(64), "\\\"".repeat(64), "\u0001".repeat(64)]) {
      sqlite.exec("DELETE FROM slots");
      for (let i=0;i<30;i++) put(i,{display_name:value});
      put(30,{display_name:"x".repeat(180000)}); // outside the exact bounded page
      put(31,{reserved_by_user_id:"other",display_name:"x".repeat(180000)});
      assert.equal((await execute()).kind,"planned");
      assert.equal((await execute(true)).kind,"planned");
    }
    for (const value of ["small\u0000tail", "x".repeat(180000), "\u0000"+"x".repeat(180000), "字".repeat(24000),
      "😀".repeat(18000), "\u0001".repeat(12000), Buffer.alloc(1, 1)]) {
      sqlite.exec("DELETE FROM slots");
      put(0,{display_name:"small"}); put(1,{slot_label:value});
      assert.equal((await execute()).kind,"deferred");
      assert.equal((await execute(true)).kind,"deferred");
    }
    // Individually small cells can collectively exceed the page budget.
    sqlite.exec("DELETE FROM slots");
    for (let i=0;i<30;i++) put(i,{display_name:"x".repeat(2048)});
    assert.equal((await execute()).kind,"deferred");
    // Infinity and a fractional numeric storage receipt cannot become JSON
    // or a misleading partial admitted page.
    for (const value of [Infinity, -Infinity, 1.5]) {
      sqlite.exec("DELETE FROM slots"); put(0,{version:value});
      assert.equal((await execute()).kind,"deferred");
    }
    sqlite.exec("DELETE FROM slots");
    put(0,{reserved_x_id_snapshot:null,display_name:"x".repeat(180000)});
    assert.deepEqual(await execute(false),{kind:"empty"});
    assert.equal((await execute(true)).kind,"deferred");
  } finally { sqlite.close(); }
});

test("U05x-C2d staged authority reads exact canonical identities and defers incomplete receipts", async () => {
  const { prepareXIdSlotBindAuthority, prepareXIdSlotBindAuthorityWithAssertions,
    XID_SLOT_BIND_AUTHORITY_MAX_ROWS: cap } = await import("../src/xid/linkRequestReview.ts");
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec("CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT);" +
      "CREATE TABLE x_user_account_links (auth_user_id TEXT, x_user_id TEXT);" +
      "CREATE TABLE x_identity_requests (requested_by_auth_user_id TEXT, requested_x_id TEXT, status TEXT, request_type TEXT);" +
      "CREATE TABLE x_user_aliases (alias_x_id TEXT, x_user_id TEXT);" +
      "INSERT INTO x_users VALUES ('canonical','approved'),('other','approved'),('pending','pending'),('imported','imported'),('old','rejected');" +
      "INSERT INTO x_user_account_links VALUES ('applicant','canonical'),('applicant','pending'),('other-user','other');" +
      "INSERT INTO x_user_aliases VALUES ('old','canonical'),('alias1','canonical');" +
      "INSERT INTO x_identity_requests VALUES ('applicant',' @OLD ','pending','alias'),('other-user','other','pending','new_link'),('applicant','other','rejected','new_link'),('applicant','other','pending','merge'),('applicant',NULL,'pending','new_link');");
    let reads = 0, maxBinds = 0, failureAt = 0;
    let corruptAt = 0, corrupt = rows => rows;
    const queries = [];
    const prepared = (sql, params = []) => ({
      bind: (...values) => prepared(sql, values),
      async raw() {
        reads++;
        maxBinds = Math.max(maxBinds, params.length);
        queries.push({ sql, params });
        if (reads === failureAt) throw Error("PRIVATE_PROVIDER_ERROR");
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        const rows = stmt.all(...params);
        return reads === corruptAt ? corrupt(rows) : rows;
      },
    });
    const d1 = { prepare: sql => prepared(sql), batch() { throw Error("read only"); } };
    const request = { status:"approved", slot_bind_status:"pending", request_type:"existing_link",
      requested_x_id:" @OLD ", target_x_user_id:null, requested_by_auth_user_id:"applicant" };
    const read = async (patch = {}, fail = 0, faultAt = 0, transform = rows => rows) => {
      reads = 0; maxBinds = 0; queries.length = 0; failureAt = fail;
      corruptAt = faultAt; corrupt = transform;
      return prepareXIdSlotBindAuthority(drizzle(d1), { ...request, ...patch });
    };
    const ready = allowNullSnapshot => ({
      kind:"ready", submittedXUserId:"old", bindTargetXUserId:"canonical", allowNullSnapshot,
    });
    assert.equal(cap,80);
    assert.deepEqual(await read(),ready(true));
    assert.equal(reads,3);
    assert.ok(maxBinds <= 82);
    assert.ok(queries.slice(0,2).every(q => /union all/i.test(q.sql) &&
      (q.sql.match(/limit \?/gi) ?? []).length === 2 &&
      q.params.filter(value => value === cap+1).length === 2));
    assert.match(queries[1].sql, /WITH candidates\(id\) AS \(VALUES/i);
    assert.equal(queries[2].params.at(-1),1);
    // Compose the three fences, full-row slot CAS and both queue updates
    // using the actual read-only Drizzle port; planning performs no D1 batch.
    const { prepareXIdSlotBindAtomicPage, executeXIdSlotBindAtomicPage } =
      await import("../src/xid/linkRequestReview.ts");
    const slotColumns = Object.keys(getTableColumns(slots));
    const slotInts = new Set(["start_time", "sort_order", "updated_at", "version"]);
    const quote = name => '"' + name.replaceAll('"', '""') + '"';
    sqlite.exec("CREATE TABLE slots (" + slotColumns.map(name => quote(name) +
      (name === "id" ? " TEXT PRIMARY KEY" : slotInts.has(name) ? " INTEGER" : " TEXT")).join(",") + ")");
    const slotRow = { id: "slot", event_id: "event", reserved_by_user_id: "applicant",
      x_user_id: null, reserved_x_id_snapshot: "@@OLD ", display_name: null, slot_label: null,
      start_time: 10, sort_order: 0, reservation_group_id: null, video_id: null,
      status: "reserved", updated_at: 10, version: 1 };
    sqlite.prepare("INSERT INTO slots VALUES (" + slotColumns.map(() => "?").join(",") + ")")
      .run(...slotColumns.map(name => slotRow[name]));
    const pageInput = { request: { ...request, id: "approved-request",
      slot_bind_attempt_count: 1, slot_bind_updated_at: 20, updated_at: 10 },
      expectedToken: { attemptCount: 1, updatedAt: 20 }, actorUserId: "reviewer",
      actorXUserId: null, now: 30, callerQueryCountBeforeAuthority: 18 };
    reads = 0; queries.length = 0;
    const atomic = await prepareXIdSlotBindAtomicPage(drizzle(d1), pageInput);
    assert.equal(atomic.kind, "prepared");
    assert.equal(reads, 4);
    assert.equal(atomic.mutation.preMutationAssertions.length, 3);
    assert.equal(atomic.mutation.mutationStatements.length, 3);
    assert.deepEqual(atomic.mutation.expectedMutationChanges, [1, 1, 1]);
    assert.deepEqual(atomic.eventIds, ["event"]);
    assert.equal(atomic.deferred, 0);
    assert.equal(atomic.mutation.callerQueryCount, 22);
    assert.equal(atomic.mutation.staticRebuildWakeSource, "admin");
    assert.deepEqual(atomic.mutation.audits[0].before, slotRow);
    assert.deepEqual(atomic.mutation.audits[0].after,
      { ...slotRow, x_user_id: "canonical", updated_at: 30, version: 2 });
    const dialect = new SQLiteSyncDialect();
    const composed = atomic.mutation.preMutationAssertions.map(statement => dialect.sqlToQuery(statement.getSQL()));
    assert.match(composed[0].sql, /slot_bind_attempt_count/i);
    assert.match(composed[1].sql, /x_user_account_links/i);
    assert.match(composed[2].sql, /x_user_aliases/i);
    assert.ok(composed.every(query => query.params.length <= 100));
    const queueSql = atomic.mutation.mutationStatements.slice(1).map(statement => dialect.sqlToQuery(statement.getSQL()));
    assert.match(queueSql[0].sql, /INSERT INTO static_rebuild_queue/i);
    assert.match(queueSql[1].sql, /UPDATE public_build_state/i);
    assert.deepEqual(await prepareXIdSlotBindAtomicPage(drizzle(d1), {
      ...pageInput, callerQueryCountBeforeAuthority: 50,
    }), { kind: "deferred", reason: "budget" });
    assert.equal(reads, 4);
    assert.deepEqual(await prepareXIdSlotBindAtomicPage(drizzle(d1), {
      ...pageInput, expectedToken: { attemptCount: 2, updatedAt: 20 },
    }), { kind: "deferred", reason: "invalid_input" });
    assert.equal(reads, 4);
    // No wake host, no dispatch or authority read.
    assert.deepEqual(await executeXIdSlotBindAtomicPage(drizzle(d1), pageInput),
      { kind: "deferred", reason: "invalid_input" });
    assert.equal(reads, 4);
    sqlite.exec("DELETE FROM slots");
    reads = 0;
    assert.deepEqual(await prepareXIdSlotBindAtomicPage(drizzle(d1), pageInput), { kind: "empty" });
    assert.equal(reads, 4);
    sqlite.exec("DROP TABLE slots");
    // Staged authority fences reuse the exact read queries. Both assertions
    // must accompany the request/target marker and mutation batch.
    const fenced = await prepareXIdSlotBindAuthorityWithAssertions(drizzle(d1), request);
    assert.equal(fenced.kind, "ready");
    assert.deepEqual(fenced.authority, ready(true));
    assert.equal(fenced.preMutationAssertions.length, 2);
    const fenceSql = fenced.preMutationAssertions.map(statement =>
      new SQLiteSyncDialect().sqlToQuery(statement.getSQL()));
    assert.deepEqual(fenceSql.map(query => query.params.length), [8, 4 + 1]);
    const fenceFaults = [
      [null, true, "unchanged"],
      ["INSERT INTO x_user_account_links VALUES ('other-user','canonical')", true, "irrelevant account"],
      ["INSERT INTO x_identity_requests VALUES ('applicant','other','rejected','new_link')", true, "irrelevant request"],
      ["DELETE FROM x_user_account_links WHERE auth_user_id='applicant' AND x_user_id='canonical'", false, "approved link removed"],
      ["INSERT INTO x_user_account_links VALUES ('applicant','canonical')", false, "approved duplicate"],
      ["INSERT INTO x_user_account_links VALUES ('applicant','other')", false, "approved link added"],
      ["INSERT INTO x_identity_requests VALUES ('applicant',' @OLD ','pending','alias')", false, "pending duplicate"],
      ["DELETE FROM x_identity_requests WHERE requested_x_id=' @OLD '", false, "pending removed"],
      ["INSERT INTO x_identity_requests VALUES ('applicant','unknown','pending','new_link')", false, "pending added"],
      ["UPDATE x_user_aliases SET x_user_id='other' WHERE alias_x_id='old'", false, "alias retarget"],
      ["INSERT INTO x_user_aliases VALUES ('old','canonical')", false, "alias duplicate"],
      ["INSERT INTO x_user_aliases VALUES (' OLD ','other')", false, "alias collision"],
      ["UPDATE x_users SET approval_status='approved' WHERE id='old'", false, "direct lifecycle changed"],
      ["UPDATE x_users SET approval_status='rejected' WHERE id='canonical'", false, "target demotion"],
    ];
    for (const [fault, allowed, label] of fenceFaults) {
      sqlite.exec("SAVEPOINT authority_fence_case");
      try {
        if (fault) sqlite.exec(fault);
        const check = () => fenceSql.forEach(query => sqlite.prepare(query.sql).get(...query.params));
        if (allowed) check();
        else assert.throws(check, /malformed JSON/, label);
      } finally {
        sqlite.exec("ROLLBACK TO authority_fence_case; RELEASE authority_fence_case");
      }
    }

    // A valid earlier read is not a byte bound on the transaction-time
    // receipt. Exercise both assertions using the real compiled SQL after
    // a concurrent change, and prove the lazy CASE skips the actual JSON
    // grouping entirely on a raw-byte or cardinality refusal.
    let serialized = 0;
    sqlite.function("observe_fence_tuple", value => { serialized++; return value; });
    const instrumentedFences = fenceSql.map(query => {
      assert.match(query.sql, /current_rows AS MATERIALIZED/i);
      assert.match(query.sql, /raw_size AS MATERIALIZED/i);
      assert.match(query.sql, /CASE WHEN n > 80 OR raw_bytes > 65536 THEN 0 ELSE/i);
      const instrumented = query.sql.replace(
        /SELECT (json_array\([^)]*\)) COLLATE BINARY AS row_key/i,
        "SELECT observe_fence_tuple($1) COLLATE BINARY AS row_key");
      assert.notEqual(instrumented,query.sql);
      return {...query,sql:instrumented};
    });
    for (const query of instrumentedFences) {
      serialized = 0;
      sqlite.prepare(query.sql).get(...query.params);
      assert.ok(serialized > 0, "normal multiset comparison executed");
    }
    sqlite.exec("CREATE TEMP TABLE staged_fence_effects (label TEXT)");
    for (const [label, which, mutate] of [
      ["authority giant ASCII",0,()=>sqlite.prepare("INSERT INTO x_identity_requests VALUES ('applicant',?,'pending','new_link')").run("x".repeat(70000))],
      ["authority giant escaped",0,()=>sqlite.prepare("INSERT INTO x_identity_requests VALUES ('applicant',?,'pending','new_link')").run("\u0001".repeat(70000))],
      ["authority giant UTF-8",0,()=>sqlite.prepare("INSERT INTO x_identity_requests VALUES ('applicant',?,'pending','new_link')").run("字".repeat(24000))],
      ["authority row overflow",0,()=>{for(let i=0;i<81;i++)sqlite.prepare("INSERT INTO x_identity_requests VALUES ('applicant',?,'pending','new_link')").run("late-"+i);}],
      ["resolution giant target",1,()=>{const id="😀".repeat(20000);sqlite.prepare("INSERT INTO x_users VALUES (?,'approved')").run(id);sqlite.prepare("INSERT INTO x_user_aliases VALUES ('old',?)").run(id);}],
      ["resolution row overflow",1,()=>{for(let i=0;i<81;i++)sqlite.prepare("INSERT INTO x_user_aliases VALUES ('old','canonical')").run();}],
    ]) {
      sqlite.exec("SAVEPOINT late_authority_change");
      try {
        mutate();
        serialized = 0;
        const query=instrumentedFences[which];
        sqlite.exec("SAVEPOINT modeled_batch");
        try {
          assert.throws(()=>{
            sqlite.prepare(query.sql).get(...query.params);
            for(const effect of ["slot","audit","rebuild"])sqlite.prepare("INSERT INTO staged_fence_effects VALUES (?)").run(effect);
          },/malformed JSON/,label);
          assert.equal(serialized,0,label+" no actual tuple JSON work");
        } finally { sqlite.exec("ROLLBACK TO modeled_batch; RELEASE modeled_batch"); }
        assert.equal(sqlite.prepare("SELECT count(*) AS n FROM staged_fence_effects").get().n,0,label);
      } finally { sqlite.exec("ROLLBACK TO late_authority_change; RELEASE late_authority_change"); }
    }
    sqlite.exec("DROP TABLE staged_fence_effects");
    // Staged-only admission must happen inside SQLite, not after a large
    // identity is transferred to the Worker. CURRENT read-only SQL remains
    // unchanged. Check the actual adapter receipt, not a synthetic sentinel.
    const boundedCases = [
      ["authority raw UTF-8", "字".repeat(24000), null, 1, "byte_overflow", "authority_overflow"],
      ["authority escaped bytes", "\u0001".repeat(12000), null, 1, "byte_overflow", "authority_overflow"],
      ["resolution raw UTF-8", null, "字".repeat(24000), 2, "byte_overflow", "authority_overflow"],
      ["resolution shared budget", "a".repeat(33000), "b".repeat(33000), 2, "byte_overflow", "authority_overflow"],
    ];
    for (const [label, identity, aliasTarget, stop, sentinel, reason] of boundedCases) {
      sqlite.exec("SAVEPOINT staged_authority_wire");
      try {
        if (identity !== null) {
          sqlite.prepare("INSERT INTO x_identity_requests VALUES ('applicant',?,'pending','new_link')").run(identity);
        }
        if (aliasTarget !== null) {
          sqlite.prepare("INSERT INTO x_users VALUES (?,'approved')").run(aliasTarget);
          sqlite.prepare("INSERT INTO x_user_aliases VALUES ('old',?)").run(aliasTarget);
        }
        reads = 0; queries.length = 0;
        const result = await prepareXIdSlotBindAuthorityWithAssertions(drizzle(d1), request);
        assert.deepEqual(result, {kind:"deferred",reason}, label);
        assert.equal(reads, stop, label);
        const q = queries.at(-1);
        const stmt = sqlite.prepare(q.sql);
        stmt.setReturnArrays(true);
        const raw = stmt.all(...q.params);
        assert.deepEqual(raw, [[sentinel, ...Array(stop === 1 ? 1 : 4).fill(null)]], label);
        assert.ok(q.params.length <= 82, label);
      } finally {
        sqlite.exec("ROLLBACK TO staged_authority_wire; RELEASE staged_authority_wire");
      }
    }
    // Exact multiset, including duplicate count and NULL/Unicode values;
    // failed capture must not create a writable receipt.
    const huge = "字".repeat(24000);
    assert.deepEqual(await (async () => {
      reads = 0; corruptAt = 1; corrupt = rows => [...rows, ["pending", huge]];
      try { return await prepareXIdSlotBindAuthorityWithAssertions(drizzle(d1), request); }
      finally { corruptAt = 0; }
    })(), { kind: "deferred", reason: "authority_overflow" });
    assert.deepEqual(await (async () => {
      reads = 0; corruptAt = 1; corrupt = rows => [...rows, ["pending", "x\u0000y"]];
      try { return await prepareXIdSlotBindAuthorityWithAssertions(drizzle(d1), request); }
      finally { corruptAt = 0; }
    })(), { kind: "deferred", reason: "read_failed" });
    assert.deepEqual(await read({request_type:"alias",requested_x_id:"alias2",target_x_user_id:" @OLD "}),
      {...ready(true),submittedXUserId:"alias2"});
    for (const id of ["missing","pending","imported"]) {
      assert.deepEqual(await read({requested_x_id:id}),{kind:"no_target"});
      assert.ok(reads <= 3);
    }
    for (const patch of [{status:"pending"},{slot_bind_status:"complete"},{requested_by_auth_user_id:""}]) {
      assert.deepEqual(await read(patch),{kind:"deferred",reason:"stale_request"});
      assert.equal(reads,0);
    }
    assert.deepEqual(await read({request_type:"merge"}),{kind:"no_target"});
    assert.equal(reads,0);
    sqlite.exec("INSERT INTO x_identity_requests VALUES ('applicant','unknown','pending','existing_link')");
    assert.deepEqual(await read(),ready(false));
    sqlite.exec("DELETE FROM x_identity_requests WHERE requested_x_id='unknown'");
    sqlite.exec("INSERT INTO x_user_account_links VALUES ('applicant','other')");
    assert.deepEqual(await read(),ready(false));
    sqlite.exec("DELETE FROM x_user_account_links WHERE auth_user_id='applicant' AND x_user_id='other'");
    sqlite.exec("INSERT INTO x_user_aliases VALUES (' OLD ','other')");
    assert.deepEqual(await read(),{kind:"no_target"});
    sqlite.exec("DELETE FROM x_user_aliases WHERE alias_x_id=' OLD '");
    for (let i=1;i<=3;i++) assert.deepEqual(await read({},i),{kind:"deferred",reason:"read_failed"});
    // Malformed provider scalars must not become empty authority, an
    // unresolvable alias, or a false negative exact-target receipt.
    const malformed = [
      [2, rows => [["alias", "old", "canonical", "approved", "not-a-candidate"], ...rows]],
      [2, rows => [["alias", "old", "canonical", "approved", null], ...rows]],
      [1, rows => [[rows[0][0], null], ...rows.slice(1)]],
      [1, rows => [[rows[0][0], 0], ...rows.slice(1)]],
      [1, rows => [[rows[0][0], { private: "CANARY" }], ...rows.slice(1)]],
      [2, rows => [["alias", null, "canonical", "approved", "old"], ...rows]],
      [2, rows => [["alias", "old", null, "approved", "old"], ...rows]],
      [2, rows => [["alias", "old", "canonical", null, "old"], ...rows]],
      [2, rows => [["alias", "old", 1, "approved", "old"], ...rows]],
      [2, rows => [["direct", "old", null, null, "old"], ...rows]],
      [2, rows => [["direct", "old", null, 1, "old"], ...rows]],
      [3, () => [["wrong-target", "approved"]]],
      [3, () => [["canonical", null]]],
      [3, () => [["canonical", 1]]],
      [3, rows => [...rows, ...rows]],
    ];
    // CURRENT target facade normalizes the submitted identity one extra
    // time for new/existing links, independently of the pending list.
    assert.deepEqual(await read({ requested_x_id: "@ OLD" }),
      { ...ready(true), submittedXUserId: " old" });
    assert.equal(reads, 3);
    sqlite.exec("SAVEPOINT xid_slot_bind_legacy_lookup");
    try {
      // A pending alias lookup is once-normalized to " old"; the CURRENT
      // resolver map is keyed by "old". Falling back to " old" prevents
      // NULL-snapshot authority even if another pending row resolves "old".
      sqlite.exec("INSERT INTO x_identity_requests VALUES ('applicant','@ old','pending','new_link')");
      assert.deepEqual(await read(), ready(false));
      assert.equal(reads, 3);
      const legacyFenced = await prepareXIdSlotBindAuthorityWithAssertions(drizzle(d1), request);
      assert.equal(legacyFenced.kind, "ready");
      assert.deepEqual(legacyFenced.authority, ready(false));
      assert.equal(legacyFenced.preMutationAssertions.length, 2);
      for (const statement of legacyFenced.preMutationAssertions) {
        const q = new SQLiteSyncDialect().sqlToQuery(statement.getSQL());
        assert.ok(q.params.length <= 100);
        sqlite.prepare(q.sql).get(...q.params);
      }
      // A stale receipt cannot survive a pending identity change.
      sqlite.exec("DELETE FROM x_identity_requests WHERE requested_x_id='@ old'");
      const stale = new SQLiteSyncDialect().sqlToQuery(legacyFenced.preMutationAssertions[0].getSQL());
      assert.throws(() => sqlite.prepare(stale.sql).get(...stale.params), /malformed JSON/);
      assert.deepEqual(await read(), ready(true));
      // Single malformed alias target: CURRENT's facade lookup misses the
      // twice-normalized map key even when another group selects the row.
      assert.deepEqual(await read({request_type:"alias", requested_x_id:"alias2", target_x_user_id:"@ old"}),
        {kind:"no_target"});
      assert.equal(reads, 0);
      sqlite.exec("DELETE FROM x_identity_requests WHERE requested_by_auth_user_id='applicant'");
      assert.deepEqual(await read({ requested_x_id: "@ OLD" }),
        { ...ready(true), submittedXUserId: " old" });
      assert.equal(reads, 3);
      sqlite.exec("INSERT INTO x_identity_requests VALUES ('applicant','@ old','pending','new_link')");
      assert.deepEqual(await read(), ready(false));
      // Exercise the same actual atomic-page preparer, fixture schema and
      // budget as the normal case above. Explicit matches remain eligible;
      // NULL snapshots never enter mutation/audit statements.
      sqlite.exec("CREATE TABLE slots (" + slotColumns.map(name => quote(name) +
        (name === "id" ? " TEXT PRIMARY KEY" : slotInts.has(name) ? " INTEGER" : " TEXT")).join(",") + ")");
      const insertSlot = sqlite.prepare("INSERT INTO slots VALUES (" + slotColumns.map(() => "?").join(",") + ")");
      const legacySlots = [
        { ...slotRow, id:"unassigned", reserved_x_id_snapshot:null, start_time:1 },
        { ...slotRow, id:"explicit", start_time:2 },
      ];
      for (const row of legacySlots) insertSlot.run(...slotColumns.map(name => row[name]));
      reads = 0;
      const legacyPage = await prepareXIdSlotBindAtomicPage(drizzle(d1), pageInput);
      assert.equal(legacyPage.kind, "prepared");
      assert.equal(reads, 4);
      assert.equal(legacyPage.mutation.audits.length, 1);
      assert.equal(legacyPage.mutation.audits[0].before.id, "explicit");
      assert.deepEqual(legacyPage.mutation.expectedMutationChanges, [1, 1, 1]);
      sqlite.exec("DELETE FROM slots WHERE id='explicit'");
      reads = 0;
      assert.deepEqual(await prepareXIdSlotBindAtomicPage(drizzle(d1), pageInput), {kind:"empty"});
      assert.equal(reads, 4);
      assert.equal(sqlite.prepare("SELECT x_user_id FROM slots WHERE id='unassigned'").get().x_user_id, null);
    } finally {
      sqlite.exec("ROLLBACK TO xid_slot_bind_legacy_lookup; RELEASE xid_slot_bind_legacy_lookup");
    }
    // Same-identity duplicates remain within the raw cap and must not
    // manufacture ambiguity. Keep both SQL limits and exact target read.
    sqlite.exec("SAVEPOINT xid_slot_bind_index_parity");
    try {
      const addRepeated = sqlite.prepare("INSERT INTO x_identity_requests VALUES ('applicant',?,'pending','new_link')");
      for (let i = 0; i < cap - 2; i++) addRepeated.run(i % 2 ? " @OLD " : "old");
      assert.deepEqual(await read(), ready(true));
      assert.equal(reads, 3);
      assert.equal(maxBinds, 7); // authority query: two user IDs, three types, two caps
      assert.equal(queries[1].params.length, 4); // two unique candidates + two caps
      // A duplicate alias with a different canonical target remains ambiguous.
      sqlite.exec("INSERT INTO x_user_aliases VALUES (' OLD ','other')");
      assert.deepEqual(await read(), { kind: "no_target" });
      assert.equal(reads, 2);
      sqlite.exec("DELETE FROM x_user_aliases WHERE alias_x_id=' OLD '");
      // One extra unresolved identity beyond the raw cap defers before resolution.
      addRepeated.run("unknown");
      assert.deepEqual(await read(), { kind: "deferred", reason: "authority_overflow" });
      assert.equal(reads, 1);
    } finally {
      sqlite.exec("ROLLBACK TO xid_slot_bind_index_parity; RELEASE xid_slot_bind_index_parity");
    }
    const storedBefore = sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY rowid").all();
    for (const [stage, transform] of malformed) {
      assert.deepEqual(await read({}, 0, stage, transform), {kind:"deferred",reason:"read_failed"});
      assert.equal(reads, stage);
      assert.ok(maxBinds <= 82);
      assert.deepEqual(sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY rowid").all(), storedBefore);
    }
    for (const patch of [{requested_x_id: 0}, {target_x_user_id: {}}, {requested_by_auth_user_id: 1}]) {
      assert.deepEqual(await read(patch), {kind:"deferred",reason:"stale_request"});
      assert.equal(reads, 0);
    }
    // Legitimate orphan alias, missing exact target and non-approved exact
    // target remain distinct from malformed transport.
    assert.deepEqual(await read({}, 0, 2, rows => [["alias", "old", null, null, "old"], ...rows]), {kind:"no_target"});
    assert.deepEqual(await read({}, 0, 3, () => []), {kind:"no_target"});
    assert.deepEqual(await read({}, 0, 3, () => [["canonical", "rejected"]]), {kind:"no_target"});
    assert.deepEqual(await read(), ready(true));
    assert.equal(reads, 3);
    const insertPending = sqlite.prepare("INSERT INTO x_identity_requests VALUES ('applicant',?,'pending','new_link')");
    for(let i=0;i<cap;i++) insertPending.run("old");
    assert.deepEqual(await read(),{kind:"deferred",reason:"authority_overflow"});
    assert.equal(reads,1);
    sqlite.exec("DELETE FROM x_identity_requests WHERE requested_x_id='old'");
    const insertAlias = sqlite.prepare("INSERT INTO x_user_aliases VALUES ('old','canonical')");
    for(let i=0;i<cap;i++) insertAlias.run();
    assert.deepEqual(await read(),{kind:"deferred",reason:"resolution_overflow"});
    assert.equal(reads,2);
    sqlite.exec("DELETE FROM x_user_aliases WHERE alias_x_id='old'");
    sqlite.exec("INSERT INTO x_user_aliases VALUES ('old','canonical')");
    assert.deepEqual(await read(),ready(true));
    assert.equal(reads,3);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM x_identity_requests").get().n,5);
    // Exercise 80 distinct candidate binds without duplicating the list.
    sqlite.exec("DELETE FROM x_identity_requests WHERE requested_by_auth_user_id='applicant'");
    const addPending = sqlite.prepare("INSERT INTO x_identity_requests VALUES ('applicant',?,'pending','new_link')");
    for (let i=0;i<78;i++) addPending.run("unknown-"+i);
    assert.deepEqual(await read(),ready(false));
    assert.equal(reads,3);
    assert.equal(maxBinds,82);
    assert.equal(queries[1].params.length,82);
    assert.equal(new Set(queries[1].params.slice(0,-2)).size,80);
    // One more distinct input defers before resolution, even though the
    // two lists themselves still fit the raw authority row cap.
    addPending.run("another-unknown");
    assert.deepEqual(await read(),{kind:"deferred",reason:"authority_overflow"});
    assert.equal(reads,1);
  } finally { sqlite.close(); }
});

test("U05x-C2m guarded completion uses fresh authority, absence and full request CAS", async () => {
  const { prepareXIdSlotBindGuardedCompletion } = await import("../src/xid/linkRequestReview.ts");
  const sqlite = new DatabaseSync(":memory:");
  try {
    const columns = Object.keys(getTableColumns(xIdentityRequests));
    const ints = new Set(["revert_deadline_at", "decided_at", "slot_bind_attempt_count",
      "slot_bind_updated_at", "requested_at", "updated_at"]);
    const quote = name => '"' + name.replaceAll('"', '""') + '"';
    sqlite.exec("CREATE TABLE x_identity_requests (" + columns.map(name => quote(name) +
      (name === "id" ? " TEXT PRIMARY KEY" : ints.has(name) ? " INTEGER" : " TEXT")).join(",") +
      "); CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT);" +
      "CREATE TABLE x_user_account_links (auth_user_id TEXT, x_user_id TEXT);" +
      "CREATE TABLE x_user_aliases (alias_x_id TEXT, x_user_id TEXT);" +
      "CREATE TABLE slots (id TEXT PRIMARY KEY, reserved_by_user_id TEXT, status TEXT, x_user_id TEXT, reserved_x_id_snapshot TEXT);" +
      "CREATE TABLE audit_write (id TEXT PRIMARY KEY);" +
      "INSERT INTO x_users VALUES ('canonical','approved'),('other','approved');" +
      "INSERT INTO x_user_account_links VALUES ('applicant','canonical');" +
      "INSERT INTO x_user_aliases VALUES ('old','canonical');");
    const requestRow = { ...Object.fromEntries(columns.map(name => [name, null])),
      id:"req", request_type:"existing_link", requested_by_auth_user_id:"applicant",
      requested_x_id:" @OLD ", status:"approved", decision_reason:"approved",
      slot_bind_status:"pending", slot_bind_attempt_count:2, slot_bind_updated_at:20,
      requested_at:1, updated_at:10 };
    sqlite.prepare("INSERT INTO x_identity_requests VALUES (" + columns.map(() => "?").join(",") + ")")
      .run(...columns.map(name => requestRow[name]));
    let reads = 0, batches = 0;
    const presenceReceipts = [];
    const statement = (text, params = []) => ({
      bind: (...values) => statement(text, values),
      async raw() {
        reads++;
        const stmt = sqlite.prepare(text);
        stmt.setReturnArrays(true);
        const result = stmt.all(...params);
        if (/from "slots"/i.test(text)) presenceReceipts.push(result);
        return result;
      },
    });
    const host = drizzle({ prepare: text => statement(text),
      batch() { batches++; throw Error("planning must not execute"); } });
    const input = { requestId:"req", expectedToken:{ attemptCount:2, updatedAt:20 },
      actorUserId:"reviewer", actorXUserId:null, now:30, callerQueryCountBeforeRead:18 };
    const plan = await prepareXIdSlotBindGuardedCompletion(host, input);
    assert.equal(plan.kind, "prepared");
    assert.equal(reads, 5); assert.equal(batches, 0);
    assert.equal(plan.mutation.callerQueryCount, 23);
    assert.equal(plan.mutation.preMutationAssertions.length, 4);
    assert.deepEqual(plan.mutation.expectedMutationChanges, [1]);
    assert.deepEqual(plan.mutation.audits[0].before, requestRow);
    assert.deepEqual(plan.mutation.audits[0].after, { ...requestRow,
      slot_bind_status:"complete", slot_bind_updated_at:30 });
    const dialect = new SQLiteSyncDialect();
    const assertions = plan.mutation.preMutationAssertions.map(s => dialect.sqlToQuery(s.getSQL()));
    const update = plan.mutation.mutationStatements[0].toSQL();
    const changes = dialect.sqlToQuery(assertChanges(1));
    assert.ok([...assertions, update, changes].every(q => q.params.length <= 100));
    assert.match(assertions[3].sql, /NOT EXISTS/i);
    const faults = [
      [null, true],
      ["INSERT INTO slots VALUES ('s','applicant','reserved',NULL,'@@OLD ')", false],
      ["INSERT INTO slots VALUES ('s','applicant','reserved',NULL,NULL)", false],
      ["INSERT INTO slots VALUES ('s','other','reserved',NULL,'old')", true],
      ["INSERT INTO slots VALUES ('s','applicant','available',NULL,'old')", true],
      ["INSERT INTO slots VALUES ('s','applicant','reserved','canonical','old')", true],
      ["INSERT INTO slots VALUES ('s','applicant','reserved',NULL,'different')", true],
      ["UPDATE x_identity_requests SET slot_bind_attempt_count=3", false],
      ["UPDATE x_identity_requests SET decision_reason='changed'", false],
      ["UPDATE x_identity_requests SET decided_at=5", false],
      ["INSERT INTO x_user_account_links VALUES ('applicant','other')", false],
      ["INSERT INTO x_user_aliases VALUES ('old','other')", false],
      ["UPDATE x_users SET approval_status='pending' WHERE id='canonical'", false],
    ];
    for (const [fault, allowed] of faults) {
      sqlite.exec("SAVEPOINT completion_case");
      try {
        if (fault) sqlite.exec(fault);
        const before = sqlite.prepare("SELECT * FROM x_identity_requests").get();
        const dispatch = () => {
          sqlite.exec("SAVEPOINT mutation");
          try {
            for (const q of assertions) sqlite.prepare(q.sql).get(...q.params);
            sqlite.prepare(update.sql).run(...update.params);
            sqlite.prepare(changes.sql).get(...changes.params);
            sqlite.exec("INSERT INTO audit_write VALUES ('req'); RELEASE mutation");
          } catch (error) {
            sqlite.exec("ROLLBACK TO mutation; RELEASE mutation");
            throw error;
          }
        };
        if (allowed) {
          dispatch();
          assert.equal(sqlite.prepare("SELECT slot_bind_status AS s FROM x_identity_requests").get().s,"complete");
        } else {
          assert.throws(dispatch, /malformed JSON/);
          assert.deepEqual(sqlite.prepare("SELECT * FROM x_identity_requests").get(),before);
        }
        assert.equal(sqlite.prepare("SELECT count(*) AS n FROM audit_write").get().n,allowed?1:0);
      } finally { sqlite.exec("ROLLBACK TO completion_case; RELEASE completion_case"); }
    }
    reads=0;
    assert.deepEqual(await prepareXIdSlotBindGuardedCompletion(host, {
      ...input, callerQueryCountBeforeRead:50,
    }), { kind:"deferred", reason:"budget" });
    assert.equal(reads,0);
    assert.deepEqual(await prepareXIdSlotBindGuardedCompletion(host, {
      ...input, expectedToken:{attemptCount:3,updatedAt:20},
    }), { kind:"deferred", reason:"stale_request" });
    assert.equal(reads,1);
    sqlite.exec("INSERT INTO slots VALUES ('s','applicant','reserved',NULL,'old')");
    reads=0;
    assert.deepEqual(await prepareXIdSlotBindGuardedCompletion(host,input), {kind:"remaining"});
    assert.equal(reads,5);
    // The completion probe must never transport the actual slot ID.
    // Nonempty malformed rows are not silently converted into absence.
    for (const [id, expected, receipt] of [
      ["s".repeat(1024 * 1024), { kind:"remaining" }, [[1]]],
      ["字😀", { kind:"remaining" }, [[1]]],
      ["\u0000", { kind:"remaining" }, [[1]]],
      ["", { kind:"deferred", reason:"invalid_receipt" }, [[null]]],
      [Buffer.from("legacy-blob"), { kind:"deferred", reason:"invalid_receipt" }, [[null]]],
      [null, { kind:"deferred", reason:"invalid_receipt" }, [[null]]],
    ]) {
      sqlite.exec("DELETE FROM slots");
      sqlite.prepare("INSERT INTO slots VALUES (?,'applicant','reserved',NULL,'old')").run(id);
      reads=0;
      presenceReceipts.length=0;
      assert.deepEqual(await prepareXIdSlotBindGuardedCompletion(host,input),expected);
      assert.equal(reads,5);
      assert.deepEqual(presenceReceipts,[receipt]);
      assert.equal(batches,0);
      assert.equal(sqlite.prepare("SELECT slot_bind_status AS s FROM x_identity_requests").get().s,"pending");
    }
    sqlite.exec("DELETE FROM slots; DELETE FROM x_user_aliases");
    assert.deepEqual(await prepareXIdSlotBindGuardedCompletion(host,input), {kind:"no_target"});
    assert.equal(batches,0);
  } finally { sqlite.close(); }
});

test("U05x-C2n staged guarded attempt uses complete request CAS, bounded token and explicit budget", async () => {
  const { prepareXIdSlotBindGuardedAttempt } = await import("../src/xid/linkRequestReview.ts");
  const sqlite = new DatabaseSync(":memory:");
  try {
    const columns = Object.keys(getTableColumns(xIdentityRequests));
    const ints = new Set(["revert_deadline_at", "decided_at", "slot_bind_attempt_count",
      "slot_bind_updated_at", "requested_at", "updated_at"]);
    const quote = name => '"' + name.replaceAll('"', '""') + '"';
    sqlite.exec("CREATE TABLE x_identity_requests (" + columns.map(name => quote(name) +
      (name === "id" ? " TEXT PRIMARY KEY" : ints.has(name) ? " INTEGER" : " TEXT")).join(",") +
      "); CREATE TABLE audit_write (receipt TEXT NOT NULL);");
    const row = { ...Object.fromEntries(columns.map(name => [name, null])),
      id: "req", request_type: "existing_link", status: "approved", requested_by_auth_user_id: "applicant",
      requested_x_id: "old", target_x_user_id: "canonical", decision_reason: "日本語",
      slot_bind_status: "pending", slot_bind_attempt_count: 2, slot_bind_updated_at: null,
      requested_at: 1, updated_at: 10 };
    sqlite.prepare("INSERT INTO x_identity_requests VALUES (" + columns.map(() => "?").join(",") + ")")
      .run(...columns.map(name => row[name]));
    let reads = 0, batches = 0;
    const statement = (text, params = []) => ({
      bind: (...values) => statement(text, values),
      async raw() {
        reads++;
        const stmt = sqlite.prepare(text);
        stmt.setReturnArrays(true);
        return stmt.all(...params);
      },
    });
    const host = drizzle({ prepare: text => statement(text),
      batch() { batches++; throw Error("planning must not execute"); } });
    const input = { requestId: row.id, actorUserId: "reviewer", actorXUserId: null,
      now: 30, callerQueryCountBeforeRead: 18 };
    const planned = await prepareXIdSlotBindGuardedAttempt(host, input);
    assert.equal(planned.kind, "prepared");
    assert.equal(reads, 1); assert.equal(batches, 0);
    assert.deepEqual(planned.token, { updatedAt: 30, attemptCount: 3 });
    assert.equal(planned.mutation.callerQueryCount, 19);
    assert.deepEqual(planned.mutation.expectedMutationChanges, [1]);
    assert.deepEqual(planned.mutation.audits[0].before, row);
    assert.deepEqual(planned.mutation.audits[0].after, { ...row, slot_bind_attempt_count: 3,
      slot_bind_updated_at: 30 });
    const update = planned.mutation.mutationStatements[0].toSQL();
    const changes = new SQLiteSyncDialect().sqlToQuery(assertChanges(1));
    assert.ok(update.params.length <= 100);
    for (const field of [null, ...columns, "nul_suffix", "audit_fault", "missing"]) {
      sqlite.exec("SAVEPOINT attempt_case");
      try {
        if (field === "missing") sqlite.exec("DELETE FROM x_identity_requests");
        else if (field === "nul_suffix") sqlite.prepare("UPDATE x_identity_requests SET decision_reason=?").run(row.decision_reason + "\u0000tail");
        else if (field !== null && field !== "audit_fault") {
          const changed = ints.has(field) ? (row[field] ?? 0) + 1 : String(row[field] ?? "") + "-drift";
          sqlite.prepare("UPDATE x_identity_requests SET " + quote(field) + "=?").run(changed);
        }
        const before = sqlite.prepare("SELECT *, hex(CAST(decision_reason AS BLOB)) AS reason_hex FROM x_identity_requests").all();
        const dispatch = () => {
          sqlite.exec("SAVEPOINT mutation");
          try {
            sqlite.prepare(update.sql).run(...update.params);
            sqlite.prepare(changes.sql).get(...changes.params);
            sqlite.prepare("INSERT INTO audit_write VALUES (?)").run(field === "audit_fault" ? null :
              JSON.stringify(planned.mutation.audits[0]));
            sqlite.exec("RELEASE mutation");
          } catch (error) {
            sqlite.exec("ROLLBACK TO mutation; RELEASE mutation");
            throw error;
          }
        };
        if (field === null) {
          dispatch();
          assert.equal(sqlite.prepare("SELECT slot_bind_attempt_count AS n FROM x_identity_requests").get().n, 3);
          assert.throws(dispatch, /malformed JSON/);
        } else {
          assert.throws(dispatch);
          assert.deepEqual(sqlite.prepare("SELECT *, hex(CAST(decision_reason AS BLOB)) AS reason_hex FROM x_identity_requests").all(), before);
        }
        assert.equal(sqlite.prepare("SELECT count(*) AS n FROM audit_write").get().n, field === null ? 1 : 0);
      } finally { sqlite.exec("ROLLBACK TO attempt_case; RELEASE attempt_case"); }
    }
    reads = 0;
    assert.deepEqual(await prepareXIdSlotBindGuardedAttempt(host, {
      ...input, callerQueryCountBeforeRead: 44,
    }), { kind: "deferred", reason: "budget" });
    assert.equal(reads, 0);
    assert.equal((await prepareXIdSlotBindGuardedAttempt(host, {
      ...input, callerQueryCountBeforeRead: 43,
    })).kind, "prepared");
    assert.equal(reads, 1);
    sqlite.prepare("UPDATE x_identity_requests SET slot_bind_attempt_count=?").run(Number.MAX_SAFE_INTEGER);
    assert.deepEqual(await prepareXIdSlotBindGuardedAttempt(host, input),
      { kind: "deferred", reason: "invalid_receipt" });
    assert.equal(batches, 0);
  } finally { sqlite.close(); }
});

test("SA-090 staged D1 vectors are bounded, dense own data before slot binding or completion", async () => {
  const { prepareXIdSlotBindCandidatePage, prepareXIdSlotBindGuardedCompletion,
    prepareXIdSlotBindGuardedAttempt, prepareXIdSlotBindAuthority, prepareXIdSlotBindAuthorityWithAssertions } =
    await import("../src/xid/linkRequestReview.ts");
  const requestRow = {
    ...Object.fromEntries(Object.keys(getTableColumns(xIdentityRequests)).map(key => [key, null])),
    id:"req", request_type:"existing_link", requested_by_auth_user_id:"applicant",
    requested_x_id:"old", status:"approved", slot_bind_status:"pending",
    slot_bind_attempt_count:2, slot_bind_updated_at:20, requested_at:1, updated_at:10,
  };
  const slot = {
    ...Object.fromEntries(Object.keys(getTableColumns(slots)).map(key => [key, null])),
    id:"s", event_id:"e", reserved_by_user_id:"applicant", status:"reserved",
    reserved_x_id_snapshot:"old", version:1, updated_at:10,
  };
  const authority = { kind:"ready", submittedXUserId:"old", bindTargetXUserId:"canonical",
    allowNullSnapshot:true };
  const authorityRows = [{ kind:"approved", identity_id:"canonical" }];
  const resolutionRows = [
    {kind:"alias", identity_id:"old", target_id:"canonical", approval_status:"approved", lookup_id:"old"},
    {kind:"direct", identity_id:"canonical", target_id:null, approval_status:"approved", lookup_id:"canonical"},
  ];
  const targetRows = [{id:"canonical", approval_status:"approved"}];
  let reads = 0, runs = 0, getterCalls = 0, pageCompiles = 0, requestCompiles = 0;
  function host(receipts) {
    reads = 0; runs = 0; pageCompiles = 0; requestCompiles = 0;
    return {
      select() {
        let source;
        const chain = {
          from(table) { source = table; return chain; }, where() { return chain; },
          orderBy() { return chain; }, limit() { return chain; },
          // Compile the exact real inner SELECT for either staged read. Only
          // bypass receipt mapping, not the underlying query-builder contract.
          getSQL() {
            if (source === xIdentityRequests) {
              requestCompiles++;
              return db.select().from(xIdentityRequests)
                .where(eq(xIdentityRequests.id, completionInput.requestId)).limit(1).getSQL();
            }
            pageCompiles++;
            return buildXIdSlotBindCandidateQuery(db, {
              requestedAuthUserId: pageInput.requestedAuthUserId,
              submittedXUserId: pageInput.authority.submittedXUserId,
              allowNullSnapshot: pageInput.authority.allowNullSnapshot,
            }).getSQL();
          },
          then(resolve, reject) {
            const receipt = receipts[reads++];
            return (receipt instanceof Error ? Promise.reject(receipt) : Promise.resolve(receipt))
              .then(resolve, reject);
          },
        };
        return chain;
      },
      run(statement) { runs++; return { getSQL: () => statement }; },
      update() { throw Error("must not plan marker update for malformed receipt"); },
      batch() { throw Error("must not execute"); },
    };
  }
  const pageInput = { requestedAuthUserId:"applicant", authority, maxRowsPerChunk:3,
    actorXValidationQueryCount:0, callerQueryCountBeforePage:0, preMutationAssertionCount:3 };
  const completionInput = { requestId:"req", expectedToken:{attemptCount:2,updatedAt:20},
    actorUserId:"reviewer", actorXUserId:null, now:30, callerQueryCountBeforeRead:0 };
  const invalid = value => {
    const inherited = new Array(1);
    Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), {"0":value}));
    const accessor = new Array(1);
    Object.defineProperty(accessor,"0",{get(){getterCalls++; return value;}});
    return [new Array(1), inherited, accessor, {length:0}, [value,value]];
  };
  const deferred = {kind:"deferred", reason:"invalid_receipt"};
  for (const receipt of invalid(requestRow)) {
    assert.deepEqual(await prepareXIdSlotBindGuardedAttempt(host([receipt]),completionInput),deferred);
    assert.equal(reads,1); assert.equal(runs,0); assert.equal(requestCompiles,1);
    assert.deepEqual(await prepareXIdSlotBindGuardedCompletion(host([receipt]),completionInput),deferred);
    assert.equal(reads,1); assert.equal(runs,0); assert.equal(requestCompiles,1);
  }
  for (const receipt of invalid(slot).slice(0,4)) {
    assert.deepEqual(await prepareXIdSlotBindCandidatePage(host([receipt]),pageInput),deferred);
    assert.equal(pageCompiles,1); assert.equal(reads,1); assert.equal(runs,0);
  }
  // A provider rejection, unlike a received invalid vector, is read_failed.
  assert.deepEqual(await prepareXIdSlotBindCandidatePage(host([new Error("synthetic read rejection")]),pageInput),
    {kind:"deferred",reason:"read_failed"});
  assert.equal(pageCompiles,1); assert.equal(reads,1); assert.equal(runs,0);
  // Do not call an adapter's iterator, even if it would hide or add rows.
  const visible = [slot];
  visible[Symbol.iterator] = function* () { getterCalls++; yield {...slot,id:"forged"}; };
  const page = await prepareXIdSlotBindCandidatePage(host([visible]),pageInput);
  assert.equal(page.kind,"planned"); assert.deepEqual(page.chunks,[[slot]]);
  assert.equal(pageCompiles,1); assert.equal(reads,1); assert.equal(runs,0);
  const authorityInputs = [authorityRows,resolutionRows,targetRows];
  for (let at=0; at<authorityInputs.length; at++) {
    for (const receipt of invalid(authorityInputs[at][0]).slice(0,4)) {
      const receipts = [...authorityInputs]; receipts[at] = receipt;
      const result = await prepareXIdSlotBindAuthorityWithAssertions(host(receipts),requestRow);
      assert.deepEqual(result,{kind:"deferred",reason:"read_failed"});
      assert.equal(reads,at+1); assert.equal(runs,0);
    }
  }
  // Both fence arrays share 64 KiB; stop before the next read on refusal.
  const large = "字".repeat(24000);
  const extraAuthority = identity_id => [...authorityRows, {kind:"pending",identity_id}];
  const extraResolution = identity_id => [...resolutionRows,
    {kind:"alias",identity_id,target_id:"canonical",approval_status:"approved",lookup_id:"old"}];
  for (const [receipts, count, reason] of [
    [[extraAuthority(large), resolutionRows, targetRows], 1, "authority_overflow"],
    [[extraAuthority("a\u0000b"), resolutionRows, targetRows], 1, "read_failed"],
    [[authorityRows, extraResolution(large), targetRows], 2, "authority_overflow"],
    [[authorityRows, extraResolution("a\u0000b"), targetRows], 2, "read_failed"],
    [[extraAuthority("a".repeat(33000)), extraResolution("b".repeat(33000)), targetRows], 2, "authority_overflow"],
    [[extraAuthority("\u0001".repeat(12000)), resolutionRows, targetRows], 1, "authority_overflow"],
  ]) {
    assert.deepEqual(await prepareXIdSlotBindAuthorityWithAssertions(host(receipts), requestRow),
      {kind:"deferred",reason});
    assert.equal(reads,count);
    assert.equal(runs,0);
  }
  assert.deepEqual(await prepareXIdSlotBindAuthority(
    host([extraAuthority(large),resolutionRows,targetRows]), requestRow),
    { ...authority,allowNullSnapshot:false });
  assert.equal(reads,3); assert.equal(runs,0);
  assert.deepEqual(await prepareXIdSlotBindAuthority(
    host([authorityRows,extraResolution(large),targetRows]), requestRow),authority);
  assert.equal(reads,3); assert.equal(runs,0);
  const admitted = await prepareXIdSlotBindAuthorityWithAssertions(
    host([authorityRows,resolutionRows,targetRows]),requestRow);
  assert.equal(admitted.kind,"ready");
  assert.deepEqual(admitted.authority,authority);
  assert.equal(admitted.preMutationAssertions.length,2);
  assert.equal(reads,3); assert.equal(runs,2);

  // Dense own indices alone do not establish the row projection. An
  // inherited field or accessor must not participate in authority or CAS.
  const rowFields = [
    ["kind", "identity_id"],
    ["kind", "identity_id", "target_id", "approval_status", "lookup_id"],
    ["id", "approval_status"],
  ];
  const invalidRows = (value, fields) => {
    const results = [null, 1, [], "row"];
    for (const key of fields) {
      const missing = { ...value };
      delete missing[key];
      const inherited = Object.assign(Object.create({ [key]: value[key] }), missing);
      const accessor = { ...missing };
      Object.defineProperty(accessor, key, { enumerable: true,
        get() { getterCalls++; return value[key]; },
      });
      const throwing = { ...missing };
      Object.defineProperty(throwing, key, { enumerable: true,
        get() { getterCalls++; throw Error("PRIVATE_RECEIPT_GETTER"); },
      });
      results.push(missing, inherited, accessor, throwing);
    }
    return results;
  };
  for (let at = 0; at < authorityInputs.length; at++) {
    for (const value of invalidRows(authorityInputs[at][0], rowFields[at])) {
      const receipts = [...authorityInputs];
      receipts[at] = [value, ...authorityInputs[at].slice(1)];
      for (const prepare of [prepareXIdSlotBindAuthority, prepareXIdSlotBindAuthorityWithAssertions]) {
        assert.deepEqual(await prepare(host(receipts), requestRow),
          { kind: "deferred", reason: "read_failed" });
        assert.equal(reads, at + 1);
        assert.equal(runs, 0);
      }
    }
  }
  const plain = await prepareXIdSlotBindAuthorityWithAssertions(host(authorityInputs), requestRow);
  const nullPrototype = await prepareXIdSlotBindAuthorityWithAssertions(host(
    authorityInputs.map(rows => rows.map(row => Object.assign(Object.create(null), row))),
  ), requestRow);
  assert.equal(plain.kind, "ready");
  assert.equal(nullPrototype.kind, "ready");
  assert.deepEqual(nullPrototype.authority, plain.authority);
  assert.equal(nullPrototype.preMutationAssertions.length, 2);
  assert.equal(reads, 3);
  assert.equal(runs, 2);
  const absenceRows = [
    ...invalid({present:1}), [Object.create({present:1})],
    [Object.defineProperty({},"present",{get(){getterCalls++;return 1;}})],
    ...[null, undefined, false, true, "1", 0, -1, 2, NaN, {}, []].map(present => [{present}]),
    [{id:"s"}], [{}],
  ];
  for (const receipt of absenceRows) {
    assert.deepEqual(await prepareXIdSlotBindGuardedCompletion(host([
      [requestRow],authorityRows,resolutionRows,targetRows,receipt,
    ]),completionInput),deferred);
    assert.equal(reads,5);
    assert.equal(runs,3,"only authority and marker assertions may be planned");
  }
  assert.deepEqual(await prepareXIdSlotBindGuardedCompletion(host([
    [requestRow],authorityRows,resolutionRows,targetRows,[{present:1}],
  ]),completionInput),{kind:"remaining"});
  assert.equal(reads,5); assert.equal(runs,3);

  // Each staged vector is admitted from its own data descriptors only.
  // A transparent adapter must not need its ordinary length getter.
  let lengthReads = 0, lengthDescriptors = 0;
  const ownLength = rows => new Proxy(rows, {
    get(target, key, receiver) {
      if (key === "length") { lengthReads++; throw Error("length must be captured as own data"); }
      return Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === "length") lengthDescriptors++;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  const exactPage = await prepareXIdSlotBindCandidatePage(host([ownLength([slot])]), pageInput);
  assert.equal(exactPage.kind,"planned");
  assert.deepEqual(exactPage.chunks,[[slot]]);
  assert.equal(reads,1); assert.equal(runs,0);
  assert.equal(lengthDescriptors,1);
  const exactAuthority = await prepareXIdSlotBindAuthorityWithAssertions(host(
    authorityInputs.map(ownLength)),requestRow);
  assert.equal(exactAuthority.kind,"ready");
  assert.deepEqual(exactAuthority.authority,authority);
  assert.equal(reads,3); assert.equal(runs,2);
  assert.equal(lengthDescriptors,4);
  assert.deepEqual(await prepareXIdSlotBindGuardedCompletion(host([
    [requestRow],authorityRows,resolutionRows,targetRows,[{present:1}],
  ].map(ownLength)),completionInput),{kind:"remaining"});
  assert.equal(reads,5); assert.equal(runs,3);
  assert.equal(lengthDescriptors,9);
  assert.deepEqual(await prepareXIdSlotBindCandidatePage(host([
    ownLength(new Array(31).fill(slot)),
  ]),pageInput),deferred);
  assert.equal(reads,1); assert.equal(runs,0);
  assert.equal(lengthDescriptors,10);
  assert.equal(lengthReads,0);
  assert.equal(getterCalls,0);
});

test("U05x-C2m/n bounded staged request SELECT preserves absence, full audit image and fail-closed overflow", async () => {
  const { prepareXIdSlotBindGuardedAttempt, prepareXIdSlotBindGuardedCompletion } =
    await import("../src/xid/linkRequestReview.ts");
  const sqlite = new DatabaseSync(":memory:");
  try {
    const columns = Object.keys(getTableColumns(xIdentityRequests));
    const ints = new Set(["revert_deadline_at","decided_at","slot_bind_attempt_count",
      "slot_bind_updated_at","requested_at","updated_at"]);
    const quote = name => '"' + name.replaceAll('"','""') + '"';
    sqlite.exec("CREATE TABLE x_identity_requests (" + columns.map(name => quote(name) +
      (name === "id" ? " TEXT PRIMARY KEY" : ints.has(name) ? " INTEGER" : " TEXT")).join(",") +
      "); CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT);" +
      "CREATE TABLE x_user_account_links (auth_user_id TEXT, x_user_id TEXT);" +
      "CREATE TABLE x_user_aliases (alias_x_id TEXT, x_user_id TEXT);" +
      "CREATE TABLE slots (id TEXT PRIMARY KEY, reserved_by_user_id TEXT, status TEXT, x_user_id TEXT, reserved_x_id_snapshot TEXT);" +
      "INSERT INTO x_users VALUES ('canonical','approved');" +
      "INSERT INTO x_user_account_links VALUES ('applicant','canonical');" +
      "INSERT INTO x_user_aliases VALUES ('old','canonical');");
    const base = {...Object.fromEntries(columns.map(k=>[k,null])),
      id:"req", request_type:"existing_link", requested_by_auth_user_id:"applicant",
      requested_x_id:"old", status:"approved", slot_bind_status:"pending",
      slot_bind_attempt_count:2, slot_bind_updated_at:20, requested_at:1, updated_at:10};
    const insert = row => sqlite.prepare("INSERT INTO x_identity_requests VALUES (" +
      columns.map(()=>"?").join(",") + ")").run(...columns.map(k=>row[k]));
    insert(base);
    insert({...base,id:"outside",restore_snapshot_json:"x".repeat(128*1024)});
    const input = {requestId:"req",expectedToken:{attemptCount:2,updatedAt:20},
      actorUserId:"reviewer",actorXUserId:null,now:30,callerQueryCountBeforeRead:0};
    let reads=[], batches=0, injected=null;
    const statement=(text,params=[])=>({
      bind:(...values)=>statement(text,values),
      async raw(){
        const stmt=sqlite.prepare(text);
        stmt.setReturnArrays(true);
        const result=stmt.all(...params);
        if (injected && /WITH request_row AS MATERIALIZED/i.test(text) && result.length === 1) {
          result[0][columns.indexOf(injected.field)] = injected.value;
        }
        reads.push({text,params,result});
        return result;
      }
    });
    const host=drizzle({prepare:text=>statement(text),batch(){batches++;throw Error("planning must not write")}});
    const cap=58*1024;
    const values=[
      ["ordinary","日本語😀\t",null,true],
      ["small multibyte",null,"あ".repeat(1000),true],
      ["raw under / escaped over",null,'\\"'.repeat(21000),false],
      ["raw oversized","x".repeat(cap+1),null,false],
      ["aggregate overflow","x".repeat(32000),"y".repeat(32000),false],
      ["astral overflow",null,"😀".repeat(16000),false],
      ["embedded NUL","prefix\u0000tail",null,false],
      ["BLOB",Buffer.from([0,1,2]),null,false],
    ];
    for (const [name,reason,restore,valid] of values) {
      sqlite.prepare("UPDATE x_identity_requests SET decision_reason=?, restore_snapshot_json=? WHERE id='req'").run(reason,restore);
      for(const prepare of [prepareXIdSlotBindGuardedAttempt,prepareXIdSlotBindGuardedCompletion]){
        reads=[];
        const outcome=await prepare(host,input);
        assert.equal(outcome.kind,valid?"prepared":"deferred",name);
        if(!valid) assert.equal(outcome.reason,"invalid_receipt",name);
        assert.equal(reads.length,valid&&prepare===prepareXIdSlotBindGuardedCompletion?5:1,name);
        const first=reads[0];
        assert.match(first.text,/WITH request_row AS MATERIALIZED\s*\(\s*select/i);
        assert.deepEqual(first.params,["req",1]);
        assert.equal(first.result.length,1,name+" presence witness");
        assert.ok(Buffer.byteLength(JSON.stringify(first.result))<=cap);
        if(valid) assert.deepEqual(outcome.mutation.audits[0].before,{...base,decision_reason:reason,restore_snapshot_json:restore});
        else assert.ok(first.result[0].every(v=>v===null),name+" fully masked");
      }
    }
    // D1 transport admission is not a substitute for validating the exact
    // decoded receipt that becomes the full-row CAS and audit before-image.
    sqlite.prepare("UPDATE x_identity_requests SET decision_reason=?,restore_snapshot_json=NULL WHERE id='req'").run("\uFFFD");
    for (const [field,value] of [
      ["decision_reason","\uD800"], ["decision_reason","x\uDC00"],
      ["decision_reason","prefix\u0000tail"], ["decision_reason",123],
      ["requested_at","1"], ["requested_at",null], ["updated_at",1.5],
      ["requested_by_auth_user_id",null],
    ]) {
      injected={field,value};
      for (const prepare of [prepareXIdSlotBindGuardedAttempt,prepareXIdSlotBindGuardedCompletion]) {
        reads=[];
        assert.deepEqual(await prepare(host,input),{kind:"deferred",reason:"invalid_receipt"},field);
        assert.equal(reads.length,1,field);
      }
    }
    injected=null;
    const attempt=await prepareXIdSlotBindGuardedAttempt(host,input);
    assert.equal(attempt.kind,"prepared");
    const update=attempt.mutation.mutationStatements[0].toSQL();
    assert.match(update.sql,/typeof\(.+\) = 'text'/);
    assert.match(update.sql,/CAST\(.+\s+AS BLOB\)/i);
    assert.match(update.sql,/typeof\(.+\) = 'integer'/);
    assert.ok(update.params.length<=100);
    for (const drift of [null,"CAST(x'FF' AS TEXT)","CAST(x'EFBFBD00' AS TEXT)","CAST(x'EFBFBD' AS BLOB)"]) {
      sqlite.exec("SAVEPOINT typed_request_cas");
      try {
        if(drift) sqlite.exec("UPDATE x_identity_requests SET decision_reason="+drift+" WHERE id='req'");
        const result=sqlite.prepare(update.sql).run(...update.params);
        assert.equal(Number(result.changes),drift?0:1,String(drift));
        assert.equal(sqlite.prepare("SELECT slot_bind_attempt_count AS n FROM x_identity_requests WHERE id='req'").get().n,drift?2:3);
      } finally { sqlite.exec("ROLLBACK TO typed_request_cas; RELEASE typed_request_cas"); }
    }
    sqlite.exec("DELETE FROM x_identity_requests WHERE id='req'");
    for(const prepare of [prepareXIdSlotBindGuardedAttempt,prepareXIdSlotBindGuardedCompletion]){
      reads=[];
      assert.deepEqual(await prepare(host,input),{kind:"deferred",reason:"stale_request"});
      assert.equal(reads.length,1); assert.deepEqual(reads[0].result,[]);
    }
    assert.equal(batches,0);
  } finally {sqlite.close();}
});
