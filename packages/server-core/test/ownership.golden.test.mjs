// MIG-0633 U01: Golden test suite for permissionResolver and owner 0 guard SQL.
// Invariant: owner 0 guard SQL and resolver semantics must remain byte-identical
// before and after moving from src/lib/** to packages/domain and packages/server-core.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { drizzle } from "drizzle-orm/d1";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { DEFAULT_AUDIT_LOG_SETTINGS } from "../src/audit/retention.ts";
import * as schema from "@flamenode/db/schema";
import {
  assertActorMayAssignOwner,
  deleteEventStaffWithProtection,
  prepareOwnershipTransfer,
  transferEventOwnership,
  LAST_OWNER_ERROR,
  operableOwnerXSql,
  remainingOperableEventOwnerSql,
} from "../src/event/eventOwnership.ts";

const dialect = new SQLiteSyncDialect();

test("T01 & STOP: operableOwnerXSql compiles to exact SQL and binds x_user_id", () => {
  const query = dialect.sqlToQuery(operableOwnerXSql("x_test_user"));
  const expectedSql = "\n    EXISTS (\n      SELECT 1\n      FROM x_users AS owner_xu\n      WHERE owner_xu.id = ?\n        AND owner_xu.approval_status = 'approved'\n        AND EXISTS (\n          SELECT 1\n          FROM x_user_account_links AS owner_link\n          WHERE owner_link.x_user_id = owner_xu.id\n            AND owner_link.link_role = 'owner'\n        )\n    )\n  ";
  // Literal compare, whitespace included (Work Order STOP: 1 character changed).
  assert.equal(query.sql, expectedSql);
  assert.deepEqual(query.params, ["x_test_user"]);
});

test("T01 & STOP: remainingOperableEventOwnerSql compiles to exact SQL with eventId and excludedStaffId", () => {
  const query = dialect.sqlToQuery(remainingOperableEventOwnerSql("evt-100", "staff-200"));
  const expectedSql = "\n    EXISTS (\n      SELECT 1\n      FROM event_staff AS remaining_owner\n      INNER JOIN x_users AS remaining_xu\n        ON remaining_xu.id = remaining_owner.x_user_id\n      WHERE remaining_owner.event_id = ?\n        AND remaining_owner.id <> ?\n        AND remaining_owner.permission_preset = 'owner'\n        AND remaining_xu.approval_status = 'approved'\n        AND EXISTS (\n          SELECT 1\n          FROM x_user_account_links AS remaining_link\n          WHERE remaining_link.x_user_id = remaining_owner.x_user_id\n            AND remaining_link.link_role = 'owner'\n        )\n    )\n  ";
  // Literal compare, whitespace included (Work Order STOP: 1 character changed).
  assert.equal(query.sql, expectedSql);
  assert.deepEqual(query.params, ["evt-100", "staff-200"]);
});

test("T01: SQLite execution of remainingOperableEventOwnerSql matches owner presence", () => {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = new URL("../../../migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter((entry) => entry.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  sqlite.exec("PRAGMA foreign_keys = OFF");

  const NOW = 1_700_000_000;
  // Insert approved X user with owner link
  sqlite.prepare(
    "INSERT INTO x_users (id, x_name, approval_status) VALUES ('x_alice', 'Alice', 'approved')",
  ).run();
  sqlite.prepare(
    "INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_alice', 'u_alice', 'owner', ?, ?)",
  ).run(NOW, NOW);

  // Insert event staff
  sqlite.prepare(`
    INSERT INTO event_staff (
      id, event_id, x_user_id, display_name, permission_preset,
      custom_permission_keys_json, is_public, public_role_label,
      approved_by_auth_user_id, approved_at, created_at, updated_at
    ) VALUES ('staff-1', 'evt-1', 'x_alice', 'Alice', 'owner', NULL, 0, NULL, NULL, NULL, ?, ?)
  `).run(NOW, NOW);

  const query = dialect.sqlToQuery(remainingOperableEventOwnerSql("evt-1", "staff-1"));
  const rowExcluded = sqlite.prepare(`SELECT ${query.sql} AS has_remaining`).get(...query.params);
  assert.equal(rowExcluded.has_remaining, 0, "No remaining owner when staff-1 is excluded");

  const queryOther = dialect.sqlToQuery(remainingOperableEventOwnerSql("evt-1", "staff-999"));
  const rowOther = sqlite.prepare(`SELECT ${queryOther.sql} AS has_remaining`).get(...queryOther.params);
  assert.equal(rowOther.has_remaining, 1, "Owner staff-1 remains when staff-999 is excluded");

  sqlite.close();
});

test("T02: permissionResolver golden matrix matches preset permissions", async () => {
  // Can import from domain presets
  const { PRESET_DEFINITIONS, EVENT_STAFF_PRESETS } = await import("@flamenode/domain/auth/permissions/presets");

  // Verified snapshot of preset permission counts
  const expectedCounts = {
    owner: 14,
    manager: 13,
    reviewer: 2,
    slot_manager: 1,
    content_editor: 5,
    xid_reviewer: 1,
    public_staff: 0,
    custom: 0,
  };

  for (const preset of EVENT_STAFF_PRESETS) {
    const def = PRESET_DEFINITIONS[preset];
    assert.ok(def, `Preset ${preset} must have definition`);
    assert.equal(def.permissions.length, expectedCounts[preset], `Preset ${preset} count mismatch`);
  }
});

test("T02: resolveStaffPermissionKeys and getManageStaffRole golden matrix", async () => {
  const {
    resolveStaffPermissionKeys,
    getManageStaffRole,
    staffRowHasPermissionKey,
    normalizePermissionKeys,
    safeParseCustomPermissionKeys,
  } = await import("../../../src/lib/auth/permissions/permissionResolver.ts");

  // Owner preset
  const ownerKeys = resolveStaffPermissionKeys({ permission_preset: "owner" });
  assert.equal(ownerKeys.size, 14);
  assert.equal(getManageStaffRole({ permission_preset: "owner" }), "representative");
  assert.equal(staffRowHasPermissionKey({ permission_preset: "owner" }, "event.basic"), true);

  // Manager preset
  const managerKeys = resolveStaffPermissionKeys({ permission_preset: "manager" });
  assert.equal(managerKeys.size, 13);
  assert.equal(getManageStaffRole({ permission_preset: "manager" }), "editor");
  assert.equal(staffRowHasPermissionKey({ permission_preset: "manager" }, "event.basic"), true);

  // Custom preset with valid, alias, and unknown keys
  const customJson = JSON.stringify(["videos.title", "event.basic", "unknown.invalid.key", 123]);
  const customKeys = resolveStaffPermissionKeys({
    permission_preset: "custom",
    custom_permission_keys_json: customJson,
  });
  // 'videos.title' aliases to 'video.basics'
  assert.equal(customKeys.has("video.basics"), true);
  assert.equal(customKeys.has("event.basic"), true);
  assert.equal(customKeys.has("unknown.invalid.key"), false);
  assert.equal(getManageStaffRole({ permission_preset: "custom", custom_permission_keys_json: customJson }), "editor");

  // Empty staff row
  assert.equal(getManageStaffRole({ permission_preset: null }), null);
  assert.equal(getManageStaffRole({ permission_preset: "public_staff" }), null);

  // Safe parse
  assert.deepEqual(safeParseCustomPermissionKeys(null), []);
  assert.deepEqual(safeParseCustomPermissionKeys("not json"), []);
  assert.deepEqual(normalizePermissionKeys(["invalid", "video.basics"]), ["video.basics"]);
});

test("T02: every staff preset resolves to the golden key set and manage role", async () => {
  const { EVENT_STAFF_PRESETS } = await import("@flamenode/domain/auth/permissions/presets");
  const { resolveStaffPermissionKeys, getManageStaffRole } = await import("@flamenode/domain/auth/permissions/resolver");
  // Captured from src/lib/auth/permissions/permissionResolver.ts at main 16ba53a (before the move).
  const golden = {
    owner: ["representative", ["event.basic", "event.members", "event.notifications", "event.publish", "event.questions", "event.review", "event.slots", "video.basics", "video.credits", "video.descriptions", "video.member_chapters", "video.members", "video.permissions", "video.status"]],
    manager: ["editor", ["event.basic", "event.notifications", "event.publish", "event.questions", "event.review", "event.slots", "video.basics", "video.credits", "video.descriptions", "video.member_chapters", "video.members", "video.permissions", "video.status"]],
    slot_manager: ["editor", ["event.slots"]],
    content_editor: ["editor", ["video.basics", "video.credits", "video.descriptions", "video.member_chapters", "video.members"]],
    reviewer: ["editor", ["event.review", "video.status"]],
    xid_reviewer: ["editor", ["xid.link_requests"]],
    public_staff: [null, []],
    custom: [null, []],
  };
  assert.deepEqual([...EVENT_STAFF_PRESETS].sort(), Object.keys(golden).sort());
  for (const preset of EVENT_STAFF_PRESETS) {
    const [role, keys] = golden[preset];
    assert.deepEqual([...resolveStaffPermissionKeys({ permission_preset: preset })].sort(), keys, preset);
    assert.equal(getManageStaffRole({ permission_preset: preset }), role, preset);
  }
});

const NOW = 1_700_000_000;

function staffWorld({ owners, beforeBatch }) {
  const sqlite = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  const migrations = new URL("../../../migrations/", import.meta.url);
  for (const name of readdirSync(migrations).filter((entry) => entry.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }
  sqlite.exec("PRAGMA foreign_keys = OFF");
  sqlite.exec(`INSERT INTO "user" (id, name, discord_id, role, is_banned, is_tos_accepted) VALUES ('admin-1', 'Admin', 'd-1', 'admin', 0, 1)`);
  for (const [index, xUserId] of owners.entries()) {
    sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, 'approved')").run(xUserId, xUserId);
    sqlite.prepare(
      "INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES (?, ?, 'owner', ?, ?)",
    ).run(xUserId, `u_${xUserId}`, NOW, NOW);
    sqlite.prepare(`
      INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at)
      VALUES (?, 'evt-1', ?, ?, 'owner', 0, ?, ?)
    `).run(`staff-${index + 1}`, xUserId, xUserId, NOW, NOW);
  }
  const stats = { batches: 0, batchFailureIndex: null, reads: 0, operableLinkReads: [] };
  const noteRead = (text, rows) => {
    if (/\bFROM\s+"x_user_account_links"/i.test(text) &&
        /"x_user_account_links"\."link_role"\s*=\s*\?/i.test(text)) {
      stats.operableLinkReads.push({ sql: text, count: rows.length });
    }
    return rows;
  };
  const run = (text, params) => sqlite.prepare(text).all(...params).map((row) => ({ ...row }));
  const statement = (text, params) => ({
    __sql: text,
    __params: params,
    bind: (...values) => statement(text, values),
    async all() {
      stats.reads += 1;
      return { results: noteRead(text, run(text, params)) };
    },
    async run() {
      return { results: run(text, params), success: true, meta: { changes: 0 } };
    },
    async raw() {
      stats.reads += 1;
      const prepared = sqlite.prepare(text);
      prepared.setReturnArrays(true);
      try {
        return noteRead(text, prepared.all(...params).map((row) => [...row]));
      } finally {
        prepared.setReturnArrays(false);
      }
    },
  });
  const d1 = {
    prepare: (text) => statement(text, []),
    async batch(statements) {
      stats.batches += 1;
      beforeBatch?.(sqlite);
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((s, index) => {
          try {
            return { results: run(s.__sql, s.__params) };
          } catch (error) {
            stats.batchFailureIndex = index;
            throw error;
          }
        });
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { sqlite, stats, db: drizzle(d1, { schema }) };
}

const staffRow = (sqlite, id) => sqlite.prepare("SELECT * FROM event_staff WHERE id = ?").get(id);
const auditCount = (sqlite) => sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n;

test("T01: removing an owner while another operable owner remains succeeds (harness control)", async () => {
  const { sqlite, db } = staffWorld({ owners: ["x_alice", "x_bob"] });
  await deleteEventStaffWithProtection({
    db, existing: { ...staffRow(sqlite, "staff-1") }, actorUserId: "admin-1", reason: "test", confirmText: null,
  });
  assert.equal(staffRow(sqlite, "staff-1"), undefined);
  assert.equal(auditCount(sqlite), 1);
});

test("T01: removing the sole owner is rejected before any write", async () => {
  const { sqlite, stats, db } = staffWorld({ owners: ["x_alice"] });
  await assert.rejects(
    deleteEventStaffWithProtection({
      db, existing: { ...staffRow(sqlite, "staff-1") }, actorUserId: "admin-1", reason: "test", confirmText: null,
    }),
    (error) => error.message === LAST_OWNER_ERROR,
  );
  assert.equal(stats.batches, 0);
  assert.ok(staffRow(sqlite, "staff-1"));
});

test("T01: SQL guard rejects removing the last owner when the other owner vanished after the pre-check", async () => {
  // The pre-check sees staff-2 as the remaining owner; staff-2 is deleted right before the batch,
  // so only remainingOperableEventOwnerSql inside the DELETE can keep the event from losing its owner.
  const { sqlite, stats, db } = staffWorld({
    owners: ["x_alice", "x_bob"],
    beforeBatch: (s) => s.exec("DELETE FROM event_staff WHERE id = 'staff-2'"),
  });
  await assert.rejects(deleteEventStaffWithProtection({
    db, existing: { ...staffRow(sqlite, "staff-1") }, actorUserId: "admin-1", reason: "test", confirmText: null,
  }));
  assert.equal(stats.batches, 1);
  assert.ok(staffRow(sqlite, "staff-1"), "last owner row must survive");
  assert.equal(auditCount(sqlite), 0);
});

// SEC-933: actual shared core + migrated SQLite via the existing Drizzle D1
// harness. The competing write happens immediately before the atomic batch.
const transferRawSnapshot = (sqlite) => {
  const fields = ["id", "event_id", "x_user_id", "display_name", "permission_preset",
    "custom_permission_keys_json", "is_public", "public_role_label",
    "approved_by_auth_user_id", "approved_at", "created_at", "updated_at"];
  const projection = fields.flatMap((field) => [
    "typeof(" + field + ") AS " + field + "_type",
    "hex(CAST(" + field + " AS BLOB)) AS " + field + "_bytes",
  ]).join(", ");
  return sqlite.prepare("SELECT " + projection + " FROM event_staff ORDER BY id").all();
};

function transferWorld(beforeBatch) {
  const world = staffWorld({ owners: ["x_alice", "x_bob"], beforeBatch });
  world.sqlite.exec("UPDATE event_staff SET permission_preset='reviewer', is_public=1, public_role_label='Reviewer', approved_by_auth_user_id='admin-1', approved_at=" + NOW + " WHERE id='staff-2'");
  world.sqlite.exec("INSERT INTO x_users (id, x_name, approval_status) VALUES ('x_pending','Pending','pending')");
  return world;
}

const transferArgs = (db) => ({
  db, eventId: "evt-1", fromStaffId: "staff-1", toStaffId: "staff-2",
  actorUserId: "admin-1", isSiteAdmin: true,
  reason: "SEC-933 regression", confirmText: "TRANSFER evt-1", now: NOW,
});

// Mirror the same-request guard preloads supplied by the Hono adapter so this
// assertion isolates transfer-core reads rather than mutateWithAudit receipts.
const transferAuditPreloaded = {
  settings: DEFAULT_AUDIT_LOG_SETTINGS,
  actorSnapshotJsonById: {
    "admin-1": JSON.stringify({
      discord_id: "d-1", discord_name: "Admin", x_user_id: null, x_name: null, icon_url: null,
    }),
  },
};

test("SEC-933: actor admission is one coherent read and preserves manager-link semantics", async () => {
  const { sqlite, db, stats } = transferWorld();
  try {
    // CURRENT permits an actor's approved manager link to an operable event
    // owner; the owner-role anchor belongs to the X identity, not the actor.
    sqlite.prepare("INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_alice', 'admin-1', 'manager', ?, ?)").run(NOW, NOW);
    let before = stats.reads;
    await assertActorMayAssignOwner({ db, eventId: "evt-1", actorUserId: "admin-1", isSiteAdmin: false });
    assert.equal(stats.reads - before, 1, "one coherent SQL statement replaces the split owner/link reads");

    // A manager actor-link alone is insufficient when the X identity loses
    // its separate operable owner-role anchor.
    sqlite.prepare("DELETE FROM x_user_account_links WHERE x_user_id='x_alice' AND auth_user_id='u_x_alice' AND link_role='owner'").run();
    before = stats.reads;
    await assert.rejects(
      assertActorMayAssignOwner({ db, eventId: "evt-1", actorUserId: "admin-1", isSiteAdmin: false }),
      error => error.message === "代表権限を付与できるのはイベント代表者または管理者だけです。",
    );
    assert.equal(stats.reads - before, 1);

    before = stats.reads;
    await assertActorMayAssignOwner({ db, eventId: "evt-1", actorUserId: "admin-1", isSiteAdmin: true });
    assert.equal(stats.reads - before, 0, "site-admin bypass remains query-free");
  } finally { sqlite.close(); }
});

test("SEC-933: coherent actor admission preserves exact TEXT identity and operability", async () => {
  // Disposable migrated SQLite; FK enforcement is disabled by staffWorld so
  // deliberately noncanonical historical storage can be characterized.
  const remap = (x) =>
    "UPDATE event_staff SET x_user_id=" + x + " WHERE id='staff-1'; " +
    "UPDATE x_users SET id=" + x + " WHERE id='x_alice'; " +
    "UPDATE x_user_account_links SET x_user_id=" + x + " WHERE x_user_id='x_alice'";
  const scenarios = [
    ["actor link absent", "DELETE FROM x_user_account_links WHERE auth_user_id='admin-1'", false],
    ["owner anchor demoted", "UPDATE x_user_account_links SET link_role='manager' WHERE auth_user_id='u_x_alice'", false],
    ["pending X", "UPDATE x_users SET approval_status='pending' WHERE id='x_alice'", false],
    ["imported X", "UPDATE x_users SET approval_status='imported' WHERE id='x_alice'", false],
    ["staff demoted", "UPDATE event_staff SET permission_preset='manager' WHERE id='staff-1'", false],
    ["other event", "UPDATE event_staff SET event_id='evt-2' WHERE id='staff-1'", false],
    ["actor case mismatch", "UPDATE x_user_account_links SET auth_user_id='Admin-1' WHERE auth_user_id='admin-1'", false],
    ["X case mismatch", "UPDATE x_user_account_links SET x_user_id='X_ALICE' WHERE auth_user_id='admin-1'", false],
    ["actor BLOB", "UPDATE x_user_account_links SET auth_user_id=CAST('admin-1' AS BLOB) WHERE auth_user_id='admin-1'", false],
    ["actor NUL", "UPDATE x_user_account_links SET auth_user_id='admin-1'||char(0)||'tail' WHERE auth_user_id='admin-1'", false, "admin-1\0tail"],
    ["X BLOB", remap("X'785F616C696365'"), false],
    ["X NUL", remap("'x_alice'||char(0)||'tail'"), false],
    ["valid Unicode X", remap("'x_\u03b1\u00e9'"), true],
    ["distinct malformed X", remap("CAST(X'7880' AS TEXT)") +
      "; INSERT INTO x_users (id,x_name,approval_status) VALUES(CAST(X'7881' AS TEXT),'Other','approved'); UPDATE x_user_account_links SET x_user_id=CAST(X'7881' AS TEXT) WHERE auth_user_id='admin-1'", false],
    ["literal replacement versus malformed X", remap("CAST(X'7880' AS TEXT)") +
      "; INSERT INTO x_users (id,x_name,approval_status) VALUES(CAST(X'78EFBFBD' AS TEXT),'Other','approved'); UPDATE x_user_account_links SET x_user_id=CAST(X'78EFBFBD' AS TEXT) WHERE auth_user_id='admin-1'", false],
  ];
  for (const [label, mutation, allowed, actorUserId = "admin-1"] of scenarios) {
    const { sqlite, db, stats } = staffWorld({ owners: ["x_alice"] });
    try {
      sqlite.prepare("INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_alice', 'admin-1', 'manager', ?, ?)").run(NOW, NOW);
      sqlite.exec(mutation);
      const before = transferRawSnapshot(sqlite);
      const reads = stats.reads;
      const args = { db, eventId: "evt-1", actorUserId, isSiteAdmin: false };
      if (allowed) {
        await assertActorMayAssignOwner(args);
      } else {
        await assert.rejects(assertActorMayAssignOwner(args),
          error => error.message === "代表権限を付与できるのはイベント代表者または管理者だけです。", label);
      }
      assert.equal(stats.reads - reads, 1, label);
      assert.equal(stats.batches, 0, label);
      assert.equal(auditCount(sqlite), 0, label);
      assert.deepEqual(transferRawSnapshot(sqlite), before, label);
    } finally { sqlite.close(); }
  }
});

test("SEC-933: transfer final batch fences revocation or NUL-alias substitution of the actor's third-owner link", async () => {
  // The source is distinct from the third owner. A self-link check alone
  // cannot detect substitution of the actor's independent authority.
  for (const linkRole of ["owner", "manager"]) {
    for (const suffix of ["", "00", "0061", "00ff"]) {
      const label = linkRole + "/" + (suffix || "revoked");
      const alias = Buffer.from("785f636861726c6965" + suffix, "hex");
      const linkRows = s => s.prepare("SELECT typeof(x_user_id) AS kind, hex(CAST(x_user_id AS BLOB)) AS raw_id, auth_user_id, link_role FROM x_user_account_links ORDER BY x_user_id, auth_user_id").all();
      let competingLinks;
      const { sqlite, db, stats } = transferWorld(s => {
        s.exec("DELETE FROM x_user_account_links WHERE x_user_id='x_charlie' AND auth_user_id='admin-1'");
        if (suffix) {
          s.prepare("INSERT INTO x_users (id,x_name,approval_status) VALUES (CAST(? AS TEXT),'Legacy','approved')").run(alias);
          s.prepare("INSERT INTO x_user_account_links (x_user_id,auth_user_id,link_role,created_at,updated_at) VALUES (CAST(? AS TEXT),'admin-1',?,?,?)").run(alias, linkRole, NOW, NOW);
        }
        competingLinks = linkRows(s);
      });
      try {
        sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status) VALUES ('x_charlie', 'Charlie', 'approved')").run();
        sqlite.prepare("INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_charlie', 'u_x_charlie', 'owner', ?, ?)").run(NOW, NOW);
        sqlite.prepare("INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_charlie', 'admin-1', ?, ?, ?)").run(linkRole, NOW, NOW);
        sqlite.prepare("INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at) VALUES ('staff-3', 'evt-1', 'x_charlie', 'Charlie', 'owner', 0, ?, ?)").run(NOW, NOW);

        await assertActorMayAssignOwner({ db, eventId: "evt-1", actorUserId: "admin-1", isSiteAdmin: false });
        const before = transferRawSnapshot(sqlite);
        await assert.rejects(
          transferEventOwnership({ ...transferArgs(db), isSiteAdmin: false }),
          error => error.message === "event ownership transfer mutation failed" && Boolean(error.cause), label,
        );
        assert.equal(stats.batches, 1, label);
        assert.deepEqual(transferRawSnapshot(sqlite), before, label);
        assert.deepEqual(linkRows(sqlite), competingLinks, label);
        assert.equal(auditCount(sqlite), 0, label);
        assert.equal(sqlite.prepare("SELECT count(*) AS n FROM x_user_account_links WHERE auth_user_id='admin-1' AND x_user_id='x_charlie'").get().n, 0, label);
        if (suffix) {
          assert.ok(competingLinks.some(row => row.auth_user_id === "admin-1" &&
            row.kind === "text" && row.raw_id === alias.toString("hex").toUpperCase() &&
            row.link_role === linkRole), label);
        }
      } finally { sqlite.close(); }
    }
  }
});


test("SEC-933: transfer preparation combines actor eligibility and staff before-images; later reads follow validation order", async () => {
  const { sqlite, db, stats } = transferWorld();
  try {
    sqlite.prepare("INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_alice', 'admin-1', 'manager', ?, ?)").run(NOW, NOW);
    const before = stats.reads;
    const preparation = await prepareOwnershipTransfer({
      db, eventId: "evt-1", fromStaffId: "staff-1", toStaffId: "staff-2",
      actorUserId: "admin-1", isSiteAdmin: false,
    });
    assert.equal(stats.reads - before, 1, "actor eligibility and both staff before-images share one D1 statement");
    assert.equal(preparation.actorEligible, true);
    assert.equal(preparation.from?.id, "staff-1");
    assert.equal(preparation.to?.id, "staff-2");

    const readsAfterPreparation = stats.reads;
    const receipt = await transferEventOwnership({
      ...transferArgs(db),
      isSiteAdmin: false,
      selfConfirmText: "SELF CHANGE evt-1",
      preparation,
      preloaded: transferAuditPreloaded,
    });
    assert.ok(receipt.transferRunId);
    assert.equal(stats.reads - readsAfterPreparation, 2, "approved self-link and target-operability checks run only after their corresponding domain validation");
    assert.equal(stats.batches, 1);
    assert.equal(staffRow(sqlite, "staff-1").permission_preset, "manager");
    assert.equal(staffRow(sqlite, "staff-2").permission_preset, "owner");
    assert.equal(auditCount(sqlite), 2);
  } finally { sqlite.close(); }
});

test("SEC-933: prepared transfer preserves fail-closed actor and target denials at the correct validation stage", async () => {
  {
    const { sqlite, db, stats } = transferWorld();
    try {
      const preparation = await prepareOwnershipTransfer({
        db, eventId: "evt-1", fromStaffId: "staff-1", toStaffId: "staff-2",
        actorUserId: "admin-1", isSiteAdmin: false,
      });
      assert.equal(preparation.actorEligible, false);
      const readsAfterPreparation = stats.reads;
      await assert.rejects(
        transferEventOwnership({ ...transferArgs(db), isSiteAdmin: false, preparation }),
        error => error.message === "代表権限を付与できるのはイベント代表者または管理者だけです。",
      );
      assert.equal(stats.reads, readsAfterPreparation);
      assert.equal(stats.batches, 0);
      assert.equal(auditCount(sqlite), 0);
    } finally { sqlite.close(); }
  }
  {
    const { sqlite, db, stats } = transferWorld();
    try {
      sqlite.prepare("INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_alice', 'admin-1', 'manager', ?, ?)").run(NOW, NOW);
      sqlite.exec("UPDATE x_users SET approval_status='pending' WHERE id='x_bob'");
      const preparation = await prepareOwnershipTransfer({
        db, eventId: "evt-1", fromStaffId: "staff-1", toStaffId: "staff-2",
        actorUserId: "admin-1", isSiteAdmin: false,
      });
      assert.equal(preparation.actorEligible, true);
      const readsAfterPreparation = stats.reads;
      await assert.rejects(
        transferEventOwnership({
          ...transferArgs(db), isSiteAdmin: false,
          selfConfirmText: "SELF CHANGE evt-1",
          preparation,
        }),
        error => error.message === "イベント代表者には、承認済みX IDとowner roleのaccount linkが必要です。",
      );
      assert.equal(stats.reads - readsAfterPreparation, 2, "self-link and target-operability reads follow validated transfer input");
      assert.equal(stats.batches, 0);
      assert.equal(auditCount(sqlite), 0);
    } finally { sqlite.close(); }
  }
});

test("SEC-933: prepared transfer before-images remain protected by the final atomic CAS batch", async () => {
  let competing;
  const { sqlite, db, stats } = transferWorld((s) => {
    s.exec("UPDATE event_staff SET display_name='COMPETING' WHERE id='staff-2'");
    competing = transferRawSnapshot(s);
  });
  try {
    const preparation = await prepareOwnershipTransfer({
      db, eventId: "evt-1", fromStaffId: "staff-1", toStaffId: "staff-2",
      actorUserId: "admin-1", isSiteAdmin: true,
    });
    const readsAfterPreparation = stats.reads;
    await assert.rejects(transferEventOwnership({ ...transferArgs(db), preparation, preloaded: transferAuditPreloaded }));
    assert.equal(stats.reads - readsAfterPreparation, 2,
      "the ordered self-link and target checks still run before the final CAS; valid audit preloads suppress only audit fallback reads");
    assert.equal(stats.batches, 1);
    assert.deepEqual(transferRawSnapshot(sqlite), competing);
    assert.equal(auditCount(sqlite), 0);
  } finally { sqlite.close(); }
});

test("SEC-933: unchanged same-second transfer commits both rows and two audit records", async () => {
  const { sqlite, db, stats } = transferWorld();
  try {
    const receipt = await transferEventOwnership(transferArgs(db));
    assert.ok(receipt.transferRunId);
    assert.equal(stats.batches, 1);
    assert.equal(staffRow(sqlite, "staff-1").permission_preset, "manager");
    assert.equal(staffRow(sqlite, "staff-2").permission_preset, "owner");
    assert.equal(staffRow(sqlite, "staff-2").x_user_id, "x_bob");
    assert.equal(staffRow(sqlite, "staff-2").public_role_label, "Reviewer");
    assert.equal(auditCount(sqlite), 2);
  } finally { sqlite.close(); }
});

test("SEC-933: transfer target owner-link pre-read returns only one constant row", async () => {
  for (const [label, allowed] of [["many anchors", true], ["manager only", false], ["pending target", false]]) {
    const { sqlite, db, stats } = transferWorld();
    try {
      const insert = sqlite.prepare("INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_bob', ?, 'owner', ?, ?)");
      for (let i = 0; i < 100; i++) insert.run("extra-anchor-" + i, NOW, NOW);
      if (label === "manager only") {
        sqlite.exec("UPDATE x_user_account_links SET link_role='manager' WHERE x_user_id='x_bob'");
      } else if (label === "pending target") {
        sqlite.exec("UPDATE x_users SET approval_status='pending' WHERE id='x_bob'");
      }
      const before = transferRawSnapshot(sqlite);
      if (allowed) {
        const receipt = await transferEventOwnership(transferArgs(db));
        assert.ok(receipt.transferRunId, label);
        assert.equal(stats.batches, 1, label);
        assert.equal(auditCount(sqlite), 2, label);
        assert.equal(staffRow(sqlite, "staff-2").permission_preset, "owner", label);
      } else {
        await assert.rejects(transferEventOwnership(transferArgs(db)),
          error => error.message === "イベント代表者には、承認済みX IDとowner roleのaccount linkが必要です。", label);
        assert.equal(stats.batches, 0, label);
        assert.equal(auditCount(sqlite), 0, label);
        assert.deepEqual(transferRawSnapshot(sqlite), before, label);
      }
      assert.equal(stats.operableLinkReads.length, 1, label);
      const [targetRead] = stats.operableLinkReads;
      assert.match(targetRead.sql, /^select\s+1\s+from\b/i, label);
      assert.match(targetRead.sql, /\blimit\s+(?:\?|1)(?:\s|$)/i, label);
      assert.equal(targetRead.count, allowed ? 1 : 0, label);
    } finally { sqlite.close(); }
  }
});

test("SEC-933: audited transfer rejects same-second stale snapshots and keeps the competing write", async () => {
  const cases = [
    ["target X", "UPDATE event_staff SET x_user_id='x_pending' WHERE id='staff-2'"],
    ["target name", "UPDATE event_staff SET display_name='BOB' WHERE id='staff-2'"],
    ["source name", "UPDATE event_staff SET display_name='ALICE' WHERE id='staff-1'"],
    ["target preset", "UPDATE event_staff SET permission_preset='custom' WHERE id='staff-2'"],
    ["custom null vs empty", "UPDATE event_staff SET custom_permission_keys_json='' WHERE id='staff-2'"],
    ["public flag", "UPDATE event_staff SET is_public=0 WHERE id='staff-2'"],
    ["public label", "UPDATE event_staff SET public_role_label=NULL WHERE id='staff-2'"],
    ["approver", "UPDATE event_staff SET approved_by_auth_user_id=NULL WHERE id='staff-2'"],
    ["approval time", "UPDATE event_staff SET approved_at=approved_at+1 WHERE id='staff-2'"],
    ["creation time", "UPDATE event_staff SET created_at=created_at-1 WHERE id='staff-2'"],
    ["same-byte BLOB", "UPDATE event_staff SET display_name=CAST(display_name AS BLOB) WHERE id='staff-2'"],
    ["malformed TEXT", "UPDATE event_staff SET display_name=CAST(X'426F6280' AS TEXT) WHERE id='staff-2'"],
    ["NUL suffix", "UPDATE event_staff SET display_name=display_name||char(0)||'x' WHERE id='staff-2'"],
    ["REAL numeric", "UPDATE event_staff SET is_public=1.5 WHERE id='staff-2'"],
    ["later timestamp", "UPDATE event_staff SET updated_at=updated_at+1 WHERE id='staff-2'"],
    ["deleted target", "DELETE FROM event_staff WHERE id='staff-2'"],
    ["revoked target", "UPDATE x_users SET approval_status='pending' WHERE id='x_bob'"],
    ["removed owner link", "DELETE FROM x_user_account_links WHERE x_user_id='x_bob'"],
  ];
  for (const [name, competingSql] of cases) {
    let competingSnapshot;
    const { sqlite, db, stats } = transferWorld((s) => {
      s.exec(competingSql);
      competingSnapshot = transferRawSnapshot(s);
    });
    try {
      await assert.rejects(transferEventOwnership(transferArgs(db)), name);
      assert.equal(stats.batches, 1, name);
      assert.ok(competingSnapshot, name);
      assert.deepEqual(transferRawSnapshot(sqlite), competingSnapshot, name);
      assert.equal(staffRow(sqlite, "staff-1").permission_preset, "owner", name);
      assert.equal(auditCount(sqlite), 0, name);
    } finally { sqlite.close(); }
  }
});

test("SEC-933: transfer self-confirmation decision is fenced within the same atomic batch", async () => {
  const addSourceLink = (role) => "INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_alice', 'admin-1', '" + role + "', " + NOW + ", " + NOW + ")";
  const cases = [
    ["new manager self link", false, addSourceLink("manager"), false],
    ["new owner self link", false, addSourceLink("owner"), false],
    ["removed self link", true, "DELETE FROM x_user_account_links WHERE x_user_id='x_alice' AND auth_user_id='admin-1'", false],
    ["revoked self approval", true, "UPDATE x_users SET approval_status='pending' WHERE id='x_alice'", false],
    ["same self, different role", true, "UPDATE x_user_account_links SET link_role='owner' WHERE x_user_id='x_alice' AND auth_user_id='admin-1'", true],
    ["unrelated target link", false, "INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES ('x_bob', 'admin-1', 'manager', " + NOW + ", " + NOW + ")", true],
    ["unchanged confirmed self", true, "SELECT 1", true],
  ];
  const links = (sqlite) => sqlite.prepare("SELECT * FROM x_user_account_links ORDER BY x_user_id, auth_user_id").all();
  const approvals = (sqlite) => sqlite.prepare("SELECT id, approval_status FROM x_users ORDER BY id").all();
  for (const [name, initiallySelf, competingSql, commits] of cases) {
    let competingLinks, competingApprovals, competingStaff;
    const { sqlite, db, stats } = transferWorld((s) => {
      s.exec(competingSql);
      competingLinks = links(s);
      competingApprovals = approvals(s);
      competingStaff = transferRawSnapshot(s);
    });
    try {
      if (initiallySelf) sqlite.exec(addSourceLink("manager"));
      const args = { ...transferArgs(db), selfConfirmText: initiallySelf ? "SELF CHANGE evt-1" : null };
      if (commits) {
        const result = await transferEventOwnership(args);
        assert.ok(result.transferRunId, name);
        assert.equal(staffRow(sqlite, "staff-1").permission_preset, "manager", name);
        assert.equal(staffRow(sqlite, "staff-2").permission_preset, "owner", name);
      } else {
        await assert.rejects(transferEventOwnership(args), name);
        assert.deepEqual(transferRawSnapshot(sqlite), competingStaff, name);
        assert.equal(staffRow(sqlite, "staff-1").permission_preset, "owner", name);
      }
      assert.equal(stats.batches, 1, name);
      assert.deepEqual(links(sqlite), competingLinks, name);
      assert.deepEqual(approvals(sqlite), competingApprovals, name);
      assert.equal(auditCount(sqlite), commits ? 2 : 0, name);
    } finally { sqlite.close(); }
  }
});

test("SEC-933: complete before/after audit snapshots preserve every admitted staff field", async () => {
  for (const now of [NOW, NOW + 1]) {
    const { sqlite, db, stats } = transferWorld();
    try {
      // Include non-ASCII text, nullable and populated fields, and raw JSON text.
      // The target custom permissions are cleared on successful ownership transfer.
      sqlite.prepare("UPDATE event_staff SET display_name=?, public_role_label=? WHERE id='staff-1'")
        .run("代表者𠮷", "");
      sqlite.prepare("UPDATE event_staff SET display_name=?, permission_preset='custom', custom_permission_keys_json=? WHERE id='staff-2'")
        .run("移譲先é", '["event.basic", "video.basics"]');
      const ids = ["staff-1", "staff-2"];
      const before = ids.map((id) => ({ ...staffRow(sqlite, id) }));
      const expected = before.map((row, i) => ({
        ...row, permission_preset: i === 0 ? "manager" : "owner",
        custom_permission_keys_json: null, updated_at: now,
      }));
      const args = { ...transferArgs(db), now };
      const receipt = await transferEventOwnership(args);
      assert.ok(receipt.transferRunId);
      assert.equal(stats.batches, 1);
      assert.deepEqual(ids.map((id) => ({ ...staffRow(sqlite, id) })), expected);
      const audits = sqlite.prepare(
        "SELECT table_name, target_id, operation, before_json, after_json, changed_keys_json, inverse_patch_json, actor_user_id, reason, context, retention_class, restore_strategy FROM audit_logs ORDER BY target_id"
      ).all();
      assert.equal(audits.length, 2);
      for (let i = 0; i < audits.length; i++) {
        const audit = audits[i];
        assert.equal(audit.table_name, "event_staff");
        assert.equal(audit.target_id, ids[i]);
        assert.equal(audit.operation, "UPDATE");
        assert.equal(audit.actor_user_id, args.actorUserId);
        assert.equal(audit.reason, args.reason);
        assert.equal(audit.context, "ownership-transfer:" + receipt.transferRunId);
        assert.equal(audit.retention_class, "long_audit");
        assert.equal(audit.restore_strategy, "update_before");
        assert.deepEqual(JSON.parse(audit.before_json), before[i]);
        assert.deepEqual(JSON.parse(audit.after_json), expected[i]);
        const keys = ["permission_preset"];
        if (i === 1) keys.push("custom_permission_keys_json");
        if (now !== NOW) keys.push("updated_at");
        assert.deepEqual(JSON.parse(audit.changed_keys_json), keys);
        assert.deepEqual(JSON.parse(audit.inverse_patch_json), Object.fromEntries(keys.map((key) => [key, before[i][key]])));
      }
    } finally { sqlite.close(); }
  }
});

test("SEC-933: late audit INSERT abort or silent omission rolls back both ownership changes and permits an explicit retry", async () => {
  for (const targetId of ["staff-1", "staff-2"]) {
    for (const mode of ["abort", "ignore"]) {
      const name = targetId + " " + mode;
      const { sqlite, db, stats } = transferWorld();
      try {
        const before = transferRawSnapshot(sqlite);
        const ignoredOrAborted = [];
        sqlite.function("sec933_mark_audit_fault", (id) => {
          ignoredOrAborted.push(id);
          return null;
        });
        // Reach the fault only after both staff rows changed inside the batch.
        // IGNORE does not throw: the subsequent audit completeness assertion
        // must detect the missing entry and roll back the entire transaction.
        const fault = mode === "abort"
          ? "RAISE(ABORT, 'SEC933 audit insert after transfer')"
          : "RAISE(IGNORE)";
        sqlite.exec(`
          CREATE TRIGGER sec933_reject_transfer_audit BEFORE INSERT ON audit_logs
          WHEN NEW.table_name = 'event_staff' AND NEW.target_id = '${targetId}'
            AND (SELECT permission_preset FROM event_staff WHERE id='staff-1') = 'manager'
            AND (SELECT permission_preset FROM event_staff WHERE id='staff-2') = 'owner'
          BEGIN SELECT sec933_mark_audit_fault(NEW.target_id); SELECT ${fault}; END;
        `);
        const expectedError = mode === "abort" ? "SEC933 audit insert after transfer" : "malformed JSON";
        const args = { ...transferArgs(db), now: NOW + 1 };
        await assert.rejects(transferEventOwnership(args), (error) => {
          const seen = new Set();
          for (let current = error; current && !seen.has(current); current = current.cause) {
            seen.add(current);
            if (String(current.message).includes(expectedError)) return true;
          }
          return false;
        }, name);
        assert.deepEqual(ignoredOrAborted, [targetId], name);
        assert.equal(stats.batches, 1, name);
        assert.deepEqual(transferRawSnapshot(sqlite), before, name);
        assert.equal(auditCount(sqlite), 0, name);

        sqlite.exec("DROP TRIGGER sec933_reject_transfer_audit");
        const receipt = await transferEventOwnership(args);
        assert.ok(receipt.transferRunId, name);
        assert.equal(stats.batches, 2, name);
        assert.equal(staffRow(sqlite, "staff-1").permission_preset, "manager", name);
        assert.equal(staffRow(sqlite, "staff-2").permission_preset, "owner", name);
        assert.equal(staffRow(sqlite, "staff-1").updated_at, NOW + 1, name);
        assert.equal(staffRow(sqlite, "staff-2").updated_at, NOW + 1, name);
        assert.equal(auditCount(sqlite), 2, name);
        assert.deepEqual(ignoredOrAborted, [targetId], name);
      } finally { sqlite.close(); }
    }
  }
});

test("SEC-933: initial non-round-trippable legacy staff values cannot produce an audited transfer", async () => {
  // Corrupt values exist before the first read, not as a competing write.
  // Neither read rejection nor atomic assertion failure may modify the
  // original stored bytes or add an audit.
  const fixtures = [
    ["invalid UTF-8 name", "display_name=CAST(X'426F6280' AS TEXT)", false],
    ["name BLOB", "display_name=CAST(display_name AS BLOB)", false],
    ["invalid Unicode scalar label", "public_role_label=CAST(X'EDA080' AS TEXT)", false],
    ["invalid UTF-8 custom JSON", "custom_permission_keys_json=CAST(X'5BFF5D' AS TEXT)", false],
    ["NUL suffix lost by native SQLite reader", "display_name=display_name||char(0)||'x'", false],
    ["REAL public flag", "is_public=1.5", false],
    ["REAL approval time", "approved_at=1.5", false],
    ["unsafe creation time", "created_at=9007199254740993", false],
    ["unsafe update time", "updated_at=-9007199254740993", false],
    ["literal replacement character", "display_name=CAST(X'426F62EFBFBD' AS TEXT)", true],
    ["valid supplementary Unicode label", "public_role_label='日本🚀'", true],
    ["raw whitespace JSON", "custom_permission_keys_json=' [ ] '", true],
    ["nullable approval time", "approved_at=NULL", true],
    ["integer public flag", "is_public=0", true],
  ];
  const ids = ["staff-1", "staff-2"];
  for (const id of ids) {
    for (const [label, assignment, valid] of fixtures) {
      const name = id + " " + label;
      const { sqlite, db, stats } = transferWorld();
      try {
        sqlite.prepare("UPDATE event_staff SET " + assignment + " WHERE id=?").run(id);
        const rawBefore = transferRawSnapshot(sqlite);
        const args = { ...transferArgs(db), now: NOW + 1 };
        if (!valid) {
          // This is the native node:sqlite fixture, not an assertion about
          // how the remote D1 decoder represents malformed legacy values.
          const readFailure = label === "unsafe creation time" || label === "unsafe update time";
          await assert.rejects(transferEventOwnership(args), (error) => {
            if (readFailure && (error.name !== "EventOwnershipPreparationReadError" ||
                error.message !== "event ownership preparation read failed")) return false;
            const seen = new Set();
            for (let current = error; current && !seen.has(current); current = current.cause) {
              seen.add(current);
              if (readFailure && current.code === "ERR_OUT_OF_RANGE") return true;
              if (!readFailure && current.code === "ERR_SQLITE_ERROR" &&
                  current.message === "malformed JSON") return true;
            }
            return false;
          }, name);
          assert.equal(stats.batches, readFailure ? 0 : 1, name + " exact rejection stage, no implicit retry");
          assert.equal(stats.batchFailureIndex, readFailure ? null : 0, name + " pre-mutation assertion");
          // Do not read a full unsafe integer row merely to check rollback.
          assert.deepEqual(transferRawSnapshot(sqlite), rawBefore, name);
          assert.equal(sqlite.prepare("SELECT permission_preset FROM event_staff WHERE id='staff-1'").get().permission_preset, "owner", name);
          assert.equal(auditCount(sqlite), 0, name);
        } else {
          const before = ids.map(staffId => ({ ...staffRow(sqlite, staffId) }));
          const receipt = await transferEventOwnership(args);
          assert.ok(receipt.transferRunId, name);
          assert.equal(stats.batches, 1, name);
          const expected = before.map((row, i) => ({
            ...row, permission_preset: i === 0 ? "manager" : "owner",
            custom_permission_keys_json: null, updated_at: NOW + 1,
          }));
          assert.deepEqual(ids.map(staffId => ({ ...staffRow(sqlite, staffId) })), expected, name);
          const audits = sqlite.prepare("SELECT target_id, before_json, after_json FROM audit_logs ORDER BY target_id").all();
          assert.deepEqual(audits.map(a => a.target_id), ids, name);
          assert.deepEqual(audits.map(a => JSON.parse(a.before_json)), before, name);
          assert.deepEqual(audits.map(a => JSON.parse(a.after_json)), expected, name);
        }
      } finally { sqlite.close(); }
    }
  }
});

test("SEC-933: transfer audit payload limit is per entry and preserves existing overflow metadata", async () => {
  // Characterize the existing shared audit retention policy, not a new
  // acceptance rule: an over-limit payload still has a strict audit row.
  // Synthetic legacy names intentionally exceed normal input field bounds.
  const ids = ["staff-1", "staff-2"];
  const encodings = [["ASCII", "a"], ["Japanese", "日"], ["supplementary", "🚀"], ["escaped", '"\\\n']];
  const encoder = new TextEncoder();
  const bytes = (before, after) => encoder.encode(JSON.stringify(before)).byteLength
    + encoder.encode(JSON.stringify(after)).byteLength;
  for (const [encoding, chunk] of encodings) {
    for (const affected of [0, 1]) {
      for (const delta of [-1, 0, 1]) {
        const label = encoding + " / " + ids[affected] + " / cap delta " + delta;
        const { sqlite, db, stats } = transferWorld();
        try {
          sqlite.prepare("UPDATE event_staff SET display_name=? WHERE id=?").run(chunk.repeat(20000), ids[affected]);
          const before = ids.map(id => ({ ...staffRow(sqlite, id) }));
          const now = NOW + 1;
          const expected = before.map((row, i) => ({
            ...row, permission_preset: i === 0 ? "manager" : "owner",
            custom_permission_keys_json: null, updated_at: now,
          }));
          const sizes = before.map((row, i) => bytes(row, expected[i]));
          const cap = sizes[affected] + delta;
          assert.ok(sizes[1 - affected] < cap, label + " independent unaffected entry");
          const settingsUpdate = sqlite.prepare("UPDATE system_settings SET audit_max_payload_bytes=? WHERE id='default'").run(cap);
          assert.equal(settingsUpdate.changes, 1, label + " real settings row");
          const args = { ...transferArgs(db), now };
          const receipt = await transferEventOwnership(args);
          assert.ok(receipt.transferRunId, label);
          assert.equal(stats.batches, 1, label);
          assert.equal(stats.batchFailureIndex, null, label);
          assert.deepEqual(ids.map(id => ({ ...staffRow(sqlite, id) })), expected, label);
          const audits = sqlite.prepare(
            "SELECT table_name, target_id, operation, before_json, after_json, changed_keys_json, inverse_patch_json, payload_size_bytes, restore_status, restore_unavailable_reason_code, restore_unavailable_message, actor_user_id, reason, context, retention_class, restore_strategy FROM audit_logs ORDER BY target_id"
          ).all();
          assert.deepEqual(audits.map(audit => audit.target_id), ids, label);
          for (let i = 0; i < audits.length; i++) {
            const audit = audits[i];
            const omitted = i === affected && delta < 0;
            assert.equal(audit.table_name, "event_staff", label);
            assert.equal(audit.operation, "UPDATE", label);
            assert.equal(audit.actor_user_id, args.actorUserId, label);
            assert.equal(audit.reason, args.reason, label);
            assert.equal(audit.context, "ownership-transfer:" + receipt.transferRunId, label);
            assert.equal(audit.retention_class, "long_audit", label);
            assert.equal(audit.restore_strategy, "update_before", label);
            assert.equal(audit.payload_size_bytes, sizes[i], label);
            if (omitted) {
              assert.deepEqual([audit.before_json, audit.after_json, audit.changed_keys_json, audit.inverse_patch_json], [null, null, null, null], label);
              assert.equal(audit.restore_status, "not_restorable", label);
              assert.equal(audit.restore_unavailable_reason_code, "payload_exceeded", label);
              assert.ok(audit.restore_unavailable_message, label);
            } else {
              assert.deepEqual(JSON.parse(audit.before_json), before[i], label);
              assert.deepEqual(JSON.parse(audit.after_json), expected[i], label);
              assert.deepEqual(JSON.parse(audit.changed_keys_json), ["permission_preset", "updated_at"], label);
              assert.deepEqual(JSON.parse(audit.inverse_patch_json), {
                permission_preset: before[i].permission_preset, updated_at: before[i].updated_at,
              }, label);
              assert.equal(audit.restore_status, "restorable", label);
              assert.equal(audit.restore_unavailable_reason_code, null, label);
              assert.equal(audit.restore_unavailable_message, null, label);
            }
          }
        } finally { sqlite.close(); }
      }
    }
  }
});

test("SEC-933: transfer mutation failures retain cause without reflecting trusted denial text", async () => {
  const allowed = "代表権限を付与できるのはイベント代表者または管理者だけです。";
  const prompt = "確認のため「TRANSFER evt-1」と入力してください。";
  const hasCause = (error, predicate) => {
    assert.equal(error.message, "event ownership transfer mutation failed");
    const seen = new Set();
    for (let current = error.cause; current && !seen.has(current); current = current.cause) {
      seen.add(current);
      if (predicate(current)) return true;
    }
    return false;
  };
  for (const message of [allowed, prompt, "malformed JSON"]) {
    const provider = new Error(message);
    let inject = true;
    const { sqlite, db, stats } = transferWorld(() => { if (inject) throw provider; });
    try {
      const before = transferRawSnapshot(sqlite);
      const args = transferArgs(db);
      await assert.rejects(transferEventOwnership(args), error => hasCause(error, cause => cause === provider));
      assert.equal(stats.batches, 1);
      assert.deepEqual(transferRawSnapshot(sqlite), before);
      assert.equal(auditCount(sqlite), 0);
      await assert.rejects(transferEventOwnership({ ...args, confirmText: "wrong" }),
        error => error.message === prompt);
      assert.equal(stats.batches, 1);
      inject = false;
      const result = await transferEventOwnership(args);
      assert.ok(result.transferRunId);
      assert.equal(stats.batches, 2);
      assert.equal(auditCount(sqlite), 2);
      assert.equal(staffRow(sqlite, "staff-1").permission_preset, "manager");
      assert.equal(staffRow(sqlite, "staff-2").permission_preset, "owner");
    } finally { sqlite.close(); }
  }
  const { sqlite, db, stats } = transferWorld();
  try {
    const before = transferRawSnapshot(sqlite);
    sqlite.exec(`
      CREATE TRIGGER sec933_colliding_audit_error BEFORE INSERT ON audit_logs
      WHEN NEW.table_name='event_staff' AND NEW.target_id='staff-2'
        AND (SELECT permission_preset FROM event_staff WHERE id='staff-1')='manager'
        AND (SELECT permission_preset FROM event_staff WHERE id='staff-2')='owner'
      BEGIN SELECT RAISE(ABORT, '${allowed}'); END;
    `);
    await assert.rejects(transferEventOwnership(transferArgs(db)),
      error => hasCause(error, cause => String(cause.message).includes(allowed)));
    assert.equal(stats.batches, 1);
    assert.deepEqual(transferRawSnapshot(sqlite), before);
    assert.equal(auditCount(sqlite), 0);
  } finally { sqlite.close(); }
});

// SEC-933 feasibility only. Preserve the late JS membership decision, including
// legacy decoded TEXT. Neither this projection nor a new ID policy is deployed.
test("SEC-933: guarded late self-link projection retains decoded membership", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE x_users(id TEXT PRIMARY KEY, approval_status TEXT);
      CREATE TABLE x_user_account_links(x_user_id TEXT NOT NULL REFERENCES x_users(id),
        auth_user_id TEXT NOT NULL, link_role TEXT NOT NULL, PRIMARY KEY(x_user_id,auth_user_id));
      CREATE INDEX by_auth ON x_user_account_links(auth_user_id,link_role,x_user_id);
    `);
    const addX = sqlite.prepare("INSERT OR IGNORE INTO x_users VALUES(CAST(? AS TEXT),?)");
    const addLink = sqlite.prepare("INSERT INTO x_user_account_links VALUES(CAST(? AS TEXT),?,?)");
    const add = (actor, raw, role, approval = "approved") => {
      addX.run(raw, approval);
      addLink.run(raw, actor, role);
    };
    const base = "SELECT l.x_user_id FROM x_user_account_links l INNER JOIN x_users x ON x.id=l.x_user_id " +
      "WHERE l.auth_user_id=? AND x.approval_status='approved'";
    const ordinary = "(typeof(l.x_user_id)='text' AND length(CAST(l.x_user_id AS BLOB))=length(l.x_user_id) " +
      "AND l.x_user_id NOT GLOB '*[^a-zA-Z0-9_]*')";
    const projected = base + " AND (CAST(l.x_user_id AS BLOB)=CAST(? AS BLOB) OR NOT " + ordinary + ")";
    const full = sqlite.prepare(base);
    const filtered = sqlite.prepare(projected);
    const rawOnly = sqlite.prepare(base + " AND CAST(l.x_user_id AS BLOB)=CAST(? AS BLOB)");
    const eligible = id => typeof id === "string" && id.length >= 1 && id.length <= 15 && !/[^a-zA-Z0-9_]/.test(id);
    const ids = rows => rows.map(row => row.x_user_id);
    let comparisons = 0, aliases = 0;
    const compare = (actor, target, label) => {
      const before = ids(full.all(actor));
      const after = eligible(target) ? ids(filtered.all(actor,target)) : before;
      assert.equal(after.includes(target), before.includes(target), label);
      assert.ok(after.length <= before.length, label);
      if (!eligible(target)) assert.deepEqual(after,before,label);
      comparisons++;
      return { before, after };
    };
    const targetCases = ["id_0000","id_0099","id_0100","id_1499","absent","rejected","pending","imported","ID_0000","a".repeat(15),"a".repeat(16),"AB","ab","A","_","",null,"\uFFFD","\uFEFFAB","AB\0CD","\u{1f642}","\ud800"];
    for (const role of ["owner","manager"]) {
      for (const count of [0,1,100,101,1500]) {
        const actor = role + "-" + count;
        for (let i=0;i<count;i++) add(actor,"id_"+String(i).padStart(4,"0"),role);
        for (const approval of ["rejected","pending","imported"]) add(actor,approval,role,approval);
        // The opposite-role link of another actor cannot affect membership.
        add(actor+"-other","absent",role === "owner" ? "manager" : "owner");
        for (const target of targetCases) compare(actor,target,actor+"/"+String(target));
        const {before,after}=compare(actor,"id_0000",actor+"/receipt");
        assert.equal(before.length,count,actor);
        assert.equal(after.length,count===0?0:1,actor);
      }
    }
    const legacy = ["4142004344","414200","410042","5F00","616200FF","C181","E08181","F0808181",
      "80","FF","EFBBBF4142","4142FF","F09F9982","E697A5","EFBFBD","00"];
    for (const role of ["owner","manager"]) {
      for (const hex of legacy) {
        // Alias-only cases: no exact ordinary match can mask a lost decoded match.
        const actor = role + "-legacy-" + hex;
        add(actor,Buffer.from(hex,"hex"),role);
        const before = ids(full.all(actor));
        assert.equal(before.length,1,actor);
        for (const target of [...targetCases,...before]) {
          const {after}=compare(actor,target,actor+"/"+String(target));
          if (eligible(target)&&before.includes(target)&&!ids(rawOnly.all(actor,target)).includes(target)) {
            assert.ok(after.includes(target),actor+" decoded alias retained");
            aliases++;
          }
        }
      }
    }
    // No assertion on provider-specific alias count: the native decoder is the oracle.
    assert.equal(comparisons,966);
    assert.equal(sqlite.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(),[]);
    console.log("SEC933_LATE_LINK_PROJECTION "+JSON.stringify({comparisons,aliases,normalBefore:1500,normalAfter:1}));
  } finally { sqlite.close(); }
});

test("SEC-933: CURRENT transfer preparation errors cannot impersonate trusted domain conflicts", async () => {
  const coreSource = readFileSync(
    new URL("../src/event/eventOwnership.ts", import.meta.url),
    "utf8",
  );
  const actionSource = readFileSync(
    new URL("../../../src/lib/actions/event-staff-admin.ts", import.meta.url),
    "utf8",
  );
  const helperStart = coreSource.indexOf("class EventOwnershipPreparationReadError");
  const helperEnd = coreSource.indexOf("\n/**\n * 操作可能owner X", helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart,
    "extract the actual CURRENT shared-core preparation-read boundary");
  const helperSource = coreSource.slice(helperStart, helperEnd)
    .replace("constructor(cause: unknown)", "constructor(cause)")
    .replace(
      "async function ownershipPreparationRead<T>(read: () => Promise<T>): Promise<T>",
      "async function ownershipPreparationRead(read)",
    );
  assert.doesNotMatch(helperSource, /constructor\(cause: unknown\)|ownershipPreparationRead<T>/);
  const prepareRead = runInNewContext(
    helperSource + "\nownershipPreparationRead",
    { Error },
  );

  const policyStart = actionSource.indexOf("const STAFF_SAFE_ACTION_MESSAGES = new Set");
  const policyEnd = actionSource.indexOf("\nfunction staffPreparationError", policyStart);
  assert.ok(policyStart >= 0 && policyEnd > policyStart,
    "extract the actual CURRENT staff action response policy");
  const policySource = actionSource.slice(policyStart, policyEnd)
    .replace(
      /function staffSafeActionMessage\(\s*error: unknown,\s*fallback: string,\s*eventId\?: string,\s*explicitAllowed\?: readonly string\[\],\s*\): string \{/,
      "function staffSafeActionMessage(error, fallback, eventId, explicitAllowed) {",
    )
    .replace("let message: unknown;", "let message;");
  assert.doesNotMatch(policySource, /error: unknown|fallback: string|message: unknown/);
  const safeMessage = runInNewContext(
    policySource + "\nstaffSafeActionMessage",
    { Error },
  );

  const eventId = "ev-1";
  const fallback = "代表者を移譲できません。";
  const domainMessages = [
    "移譲元は現在の代表者である必要があります。",
    "確認のため「SELF CHANGE ev-1」と入力してください。",
    "イベント代表者には、承認済みX IDとowner roleのaccount linkが必要です。",
  ];
  for (const message of domainMessages) {
    const providerError = new Error(message);
    const wrapped = await prepareRead(async () => { throw providerError; })
      .then(() => null, error => error);
    assert.ok(wrapped instanceof Error);
    assert.equal(wrapped.message, "event ownership preparation read failed");
    assert.equal(wrapped.cause, providerError);
    assert.equal(safeMessage(wrapped, fallback, eventId), fallback,
      "a provider cause that collides with a trusted domain message stays private");
    assert.equal(safeMessage(new Error(message), fallback, eventId), message,
      "the genuine domain error retains its CURRENT UI wording");
  }

  const transferStart = coreSource.indexOf("export async function transferEventOwnership(");
  const transferSource = coreSource.slice(transferStart);
  assert.match(coreSource,
    /export async function getApprovedXIdsForUser[\s\S]*?return ownershipPreparationRead\(\(\) => getApprovedLinkedXUserIds/,
    "CURRENT self-link reads must use the fixed preparation-read wrapper");
  assert.match(transferSource, /await getApprovedXIdsForUser/,
    "the owner transfer must use the wrapped self-link read");
  assert.match(transferSource,
    /ownershipPreparationRead\(\(\) =>\s*hasOwnerRoleLinkForXUser/,
    "the target owner-link read must use the fixed preparation-read wrapper");
  assert.match(actionSource, /await transferEventOwnership/);
  assert.match(actionSource, /unstable_rethrow\(error\)/);
});

// SEC-933: actual local D1 decoding, not the native node:sqlite prefix model.
// This probes both coherent actor admission and the exact SQL self-link receipt
// consumed by the final transfer batch; it is not remote-provider or CPU acceptance.
test("SEC-933: actual local Workerd approved-link actor admission matches decoded CURRENT", {timeout:120_000}, async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const net = await import("node:net");
  const {fileURLToPath} = await import("node:url");
  const {spawn,spawnSync} = await import("node:child_process");
  const root = fileURLToPath(new URL("../../../",import.meta.url));
  const wrangler = path.join(root,"node_modules","wrangler","bin","wrangler.js");
  assert.ok(fs.existsSync(wrangler),"wrangler CLI missing from root node_modules");
  async function freePort() {
    const server = net.createServer();
    await new Promise((resolve,reject) => {
      server.once("error",reject);
      server.listen(0,"127.0.0.1",resolve);
    });
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
  }
  const dir = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)),".sec933-owner-d1-"));
  let child;
  try {
    const port = await freePort();
    let inspectorPort = await freePort();
    while (inspectorPort === port) inspectorPort = await freePort();
    const base = "http://127.0.0.1:"+port;
    fs.writeFileSync(path.join(dir,"probe.mjs"),"import { drizzle } from \"drizzle-orm/d1\";\nimport { sql } from \"drizzle-orm\";\nimport * as schema from \"@flamenode/db/schema\";\nimport { getApprovedLinkedXUserIds } from \"../../src/auth/approvedX.ts\";\nimport { assertActorMayAssignOwner, actorSourceSelfLinkSql } from \"../../src/event/eventOwnership.ts\";\n\nconst OWNER = \"owner_x\", ACTOR = \"actor\", EVENT = \"evt\";\nconst DENIED = \"代表権限を付与できるのはイベント代表者または管理者だけです。\";\nasync function run(db, sql, args = []) {\n  const result = await db.prepare(sql).bind(...args).run();\n  if (result.success !== true) throw new Error(\"SEC933_FIXTURE_RUN_FAILED\");\n}\nasync function all(db, sql, args = []) {\n  const result = await db.prepare(sql).bind(...args).all();\n  if (result.success !== true || !Array.isArray(result.results)) throw new Error(\"SEC933_FIXTURE_READ_FAILED\");\n  return result.results;\n}\nasync function eligible(db) {\n  try {\n    await assertActorMayAssignOwner({db,eventId:EVENT,actorUserId:ACTOR,isSiteAdmin:false});\n    return true;\n  } catch (error) {\n    if (error instanceof Error && error.message === DENIED) return false;\n    throw error;\n  }\n}\nasync function probe(raw) {\n  for (const statement of [\n    \"CREATE TABLE x_users (id TEXT PRIMARY KEY,x_name TEXT NOT NULL,approval_status TEXT)\",\n    \"CREATE TABLE x_user_account_links (x_user_id TEXT NOT NULL,auth_user_id TEXT NOT NULL,link_role TEXT NOT NULL,PRIMARY KEY(x_user_id,auth_user_id))\",\n    \"CREATE TABLE event_staff (id TEXT PRIMARY KEY,event_id TEXT NOT NULL,x_user_id TEXT,permission_preset TEXT)\",\n  ]) await run(raw,statement);\n  const db = drizzle(raw,{schema});\n  const cases = [\n    [\"canonical\",\"6f776e65725f78\",\"approved\",true],\n    [\"NUL\",\"6f776e65725f7800\",\"approved\",true],\n    [\"NUL suffix\",\"6f776e65725f780061\",\"approved\",true],\n    [\"NUL malformed suffix\",\"6f776e65725f7800ff\",\"approved\",true],\n    [\"different identity\",\"6f746865725f78\",\"approved\",true],\n    [\"pending NUL alias\",\"6f776e65725f780061\",\"pending\",true],\n    [\"canonical without anchor\",\"6f776e65725f78\",\"approved\",false],\n  ];\n  const receipts = [];\n  for (const linkRole of [\"owner\",\"manager\"]) {\n    for (const [label,hex,approval,anchor] of cases) {\n      // Local synthetic rows only. Hex literals come exclusively from the fixed\n      // cases above; do not bind decoded strings to seed a raw NUL identity.\n      for (const table of [\"event_staff\",\"x_user_account_links\",\"x_users\"]) await run(raw,\"DELETE FROM \"+table);\n      await run(raw,\"INSERT INTO x_users VALUES (?,'Owner','approved')\",[OWNER]);\n      await run(raw,\"INSERT INTO event_staff VALUES ('s-owner',?,?,'owner')\",[EVENT,OWNER]);\n      if (anchor) await run(raw,\"INSERT INTO x_user_account_links VALUES (?,'anchor','owner')\",[OWNER]);\n      if (hex !== \"6f776e65725f78\") {\n        await run(raw,\"INSERT INTO x_users VALUES (CAST(X'\"+hex+\"' AS TEXT),'Alias',?)\",[approval]);\n      }\n      await run(raw,\"INSERT INTO x_user_account_links VALUES (CAST(X'\"+hex+\"' AS TEXT),?,?)\",[ACTOR,linkRole]);\n      // CURRENT uses exact includes over the actual decoded approved link list,\n      // plus an operable owner-role anchor. The canonical owner is fixed here.\n      const ids = await getApprovedLinkedXUserIds(db,ACTOR);\n      const ownerRoleLinks = await all(raw,\"SELECT auth_user_id FROM x_user_account_links WHERE x_user_id=? AND link_role='owner'\",[OWNER]);\n      const currentSelf = ids.includes(OWNER);\n      const current = ownerRoleLinks.length > 0 && currentSelf;\n      const actual = await eligible(db);\n      const sourceSelfRows = await db.select({matches:sql\`CASE WHEN \${actorSourceSelfLinkSql({actorUserId:ACTOR,sourceXUserId:OWNER})} THEN 1 ELSE 0 END\`}).from(schema.eventStaff).limit(1);\n      const sourceSelf = sourceSelfRows[0]?.matches === 1;\n      const stored = await all(raw,\"SELECT hex(CAST(x_user_id AS BLOB)) AS hex,typeof(x_user_id) AS kind FROM x_user_account_links WHERE auth_user_id=?\",[ACTOR]);\n      // Revoke just the actor's link, preserving the independent anchor.\n      await run(raw,\"DELETE FROM x_user_account_links WHERE auth_user_id=?\",[ACTOR]);\n      const afterRevoke = await eligible(db);\n      const afterIds = await getApprovedLinkedXUserIds(db,ACTOR);\n      const afterRevokeSelfRows = await db.select({matches:sql\`CASE WHEN \${actorSourceSelfLinkSql({actorUserId:ACTOR,sourceXUserId:OWNER})} THEN 1 ELSE 0 END\`}).from(schema.eventStaff).limit(1);\n      const afterRevokeSelf = afterRevokeSelfRows[0]?.matches === 1;\n      receipts.push({label,linkRole,ids,currentSelf,current,actual,sourceSelf,stored,afterRevoke,afterIds,afterRevokeSelf});\n    }\n  }\n  return receipts;\n}\nexport default {async fetch(request,env) {\n  if (new URL(request.url).pathname === \"/health\") return new Response(\"ok\");\n  if (new URL(request.url).pathname !== \"/probe\") return new Response(\"not found\",{status:404});\n  return Response.json(await probe(env.DB));\n}};\n");
    const config = path.join(dir,"wrangler.toml");
    fs.writeFileSync(config,[
      'name = "flamenode-sec933-owner-d1"',
      'main = "./probe.mjs"',
      'compatibility_date = "2026-07-21"',
      'compatibility_flags = ["nodejs_compat"]',
      'workers_dev = false',
      '',
      '[[d1_databases]]',
      'binding = "DB"',
      'database_name = "sec933-owner-d1"',
      'database_id = "00000000-0000-0000-0000-000000000000"',
      '',
    ].join("\n"));
    let log = "", spawnError;
    child = spawn(process.execPath,[wrangler,"dev","--local","--config",config,
      "--persist-to",path.join(dir,"state"),"--port",String(port),"--ip","127.0.0.1",
      "--inspector-port",String(inspectorPort)],{
      cwd:root,stdio:["ignore","pipe","pipe"],env:{...process.env,WRANGLER_SEND_METRICS:"false"},
    });
    child.on("error",error => {spawnError=error;});
    for (const stream of [child.stdout,child.stderr]) stream.on("data",chunk => {log=(log+chunk).slice(-4000);});
    const deadline = Date.now()+60_000;
    let ready = false;
    while (Date.now()<deadline && child.exitCode===null && !spawnError) {
      try { if ((await fetch(base+"/health",{signal:AbortSignal.timeout(1000)})).ok) {ready=true;break;} } catch {}
      await new Promise(resolve => setTimeout(resolve,150));
    }
    assert.ok(ready,"local wrangler did not start: "+log);
    const response = await fetch(base+"/probe",{signal:AbortSignal.timeout(40_000)});
    const body = await response.json();
    assert.equal(response.status,200,JSON.stringify(body));
    assert.equal(body.length,14);
    console.log("SEC933_ACTUAL_D1_ACTOR_ADMISSION "+JSON.stringify(body));
    const labels = ["canonical","NUL","NUL suffix","NUL malformed suffix","different identity","pending NUL alias","canonical without anchor"];
    const hexes = ["6F776E65725F78","6F776E65725F7800","6F776E65725F780061","6F776E65725F7800FF","6F746865725F78","6F776E65725F780061","6F776E65725F78"];
    for (let i=0;i<body.length;i++) {
      const receipt=body[i], j=i%labels.length;
      assert.equal(receipt.label,labels[j]);
      assert.equal(receipt.linkRole,i<labels.length?"owner":"manager");
      assert.deepEqual(receipt.stored,[{hex:hexes[j],kind:"text"}]);
      assert.deepEqual(receipt.afterIds,[]);
      assert.equal(receipt.afterRevoke,false);
      if (j===0) assert.equal(receipt.current,true);
      if (j===4 || j===5) assert.equal(receipt.current,false);
      if (j===6) assert.equal(receipt.current,receipt.linkRole==="owner");
    }
    // Print all receipts before asserting parity so one mismatch cannot hide
    // the remaining decoder cases. A false grant is a hard test failure.
    assert.deepEqual(body.filter(row=>row.actual!==row.current).map(row=>({
      label:row.label,linkRole:row.linkRole,current:row.current,actual:row.actual,
    })),[],"SEC-933 actual provider-decoded admission mismatch");
    assert.deepEqual(body.filter(row=>row.sourceSelf!==row.currentSelf).map(row=>({
      label:row.label,linkRole:row.linkRole,currentSelf:row.currentSelf,sourceSelf:row.sourceSelf,
    })),[],"SEC-933 exact final self-link receipt differs from decoded CURRENT membership");
    assert.ok(body.every(row=>row.afterRevokeSelf===false),"final self-link receipt observes revocation");
  } finally {
    if (child && child.exitCode===null && child.pid) {
      if (process.platform==="win32") spawnSync("taskkill",["/pid",String(child.pid),"/T","/F"],{stdio:"ignore"});
      else child.kill("SIGTERM");
      await new Promise(resolve => {
        if (child.exitCode!==null) return resolve();
        const timer=setTimeout(()=>{if(child.exitCode===null)child.kill("SIGKILL");resolve();},2500);
        child.once("exit",()=>{clearTimeout(timer);resolve();});
      });
    }
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:2});
  }
});
