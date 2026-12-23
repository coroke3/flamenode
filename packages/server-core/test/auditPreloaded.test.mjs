// MIG-0617 L3: `preloaded` (settings / actorSnapshotJsonById) on the core audit preparation.
// Without it the core reads exactly as before; with it the entries are byte-identical and the
// matching reads are skipped. Runs on the real schema (all migrations on node:sqlite).
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@flamenode/db/schema";
import { mutateWithAudit, planAtomicAuditMutationBudget } from "@flamenode/server-core/audit/mutate";
import { planD1AuditMutationBudget } from "@flamenode/server-core/audit/mutateBudget";
import { actorSnapshotFromRow, actorXPairKey, isValidPreloadedAuditSettings, prepareAuditLogEntries, snapshotPreloadedAuditContext } from "@flamenode/server-core/audit/logger";
import { restoreAuditLog } from "@flamenode/server-core/audit/restore";
import { mapAuditSettings } from "@flamenode/server-core/audit/settings";
import { sql } from "@flamenode/server-core/sql";
import { buildEventGroupChangeQueueBatch } from "@flamenode/server-core/staticRebuild/hooks";

const MIGRATIONS = new URL("../../../migrations/", import.meta.url);

function world() {
  const sqlite = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(fs.readFileSync(new URL(file, MIGRATIONS), "utf8"));
  }
  sqlite.exec("PRAGMA foreign_keys = OFF");
  sqlite.exec(`INSERT INTO "x_users" (id, x_name, icon_url, approval_status) VALUES ('x1', 'XN', 'https://i/x.png', 'approved')`);
  sqlite.exec(`INSERT INTO "user" (id, name, discord_id, role, is_banned, is_tos_accepted, active_x_user_id, image) VALUES ('admin-1', 'Admin', 'd-1', 'admin', 0, 1, 'x1', 'https://i/u.png')`);
  sqlite.exec("UPDATE system_settings SET audit_normal_retention_days = 45, audit_max_payload_bytes = 90000 WHERE id = 'default'");
  const stats = { reads: [], batches: 0 };
  const run = (text, params) => sqlite.prepare(text).all(...params).map((row) => ({ ...row }));
  const statement = (text, params) => ({
    __sql: text,
    __params: params,
    bind: (...values) => statement(text, values),
    async all() {
      stats.reads.push(text);
      return { results: run(text, params) };
    },
    async run() {
      return { results: run(text, params), success: true, meta: { changes: 0 } };
    },
    async raw() {
      stats.reads.push(text);
      const prepared = sqlite.prepare(text);
      prepared.setReturnArrays(true);
      try {
        return prepared.all(...params).map((row) => [...row]);
      } finally {
        prepared.setReturnArrays(false);
      }
    },
  });
  const d1 = {
    prepare: (text) => statement(text, []),
    async batch(statements) {
      stats.batches += 1;
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((s) => ({ results: run(s.__sql, s.__params) }));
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

function freeze() {
  let n = 0;
  const originalNow = Date.now;
  const originalUuid = globalThis.crypto.randomUUID;
  Date.now = () => 1_800_000_000_000;
  globalThis.crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
  return () => {
    Date.now = originalNow;
    globalThis.crypto.randomUUID = originalUuid;
  };
}

const AUDIT = {
  table_name: "announcements",
  target_id: "a1",
  operation: "CREATE",
  before: null,
  after: { id: "a1", title: "日本語" },
  actor_user_id: "admin-1",
  retention_class: "normal",
  strict: true,
};

async function prepare(preloadedFrom) {
  const w = world();
  const restore = freeze();
  try {
    let preloaded;
    if (preloadedFrom) {
      const settingsRow = w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get();
      const actorRow = w.sqlite.prepare(`SELECT u.discord_id AS discord_id, u.name AS discord_name, u.active_x_user_id AS active_x_user_id,
        u.image AS user_image, x.x_name AS x_name, x.icon_url AS x_icon_url FROM "user" u LEFT JOIN x_users x ON x.id = u.active_x_user_id WHERE u.id = 'admin-1'`).get();
      preloaded = {};
      if (preloadedFrom !== "actor") preloaded.settings = mapAuditSettings(settingsRow);
      if (preloadedFrom !== "settings") preloaded.actorSnapshotJsonById = { "admin-1": JSON.stringify(actorSnapshotFromRow(actorRow)) };
    }
    const entries = await prepareAuditLogEntries(w.db, [AUDIT], preloaded);
    return { entries: JSON.stringify(entries), reads: w.stats.reads.length };
  } finally {
    restore();
  }
}

test("without preloaded the core reads settings and the actor (unchanged behaviour)", async () => {
  const self = await prepare(null);
  assert.equal(self.reads, 2);
  const [entry] = JSON.parse(self.entries);
  assert.equal(entry.expires_at - entry.created_at, 45 * 86400);
  assert.deepEqual(JSON.parse(entry.actor_snapshot_json), {
    discord_id: "d-1", discord_name: "Admin", x_user_id: "x1", x_name: "XN", icon_url: "https://i/x.png",
  });
});

test("preloaded settings + actor: entries are byte-identical and both reads are skipped", async () => {
  const self = await prepare(null);
  const both = await prepare("both");
  assert.equal(both.reads, 0);
  assert.equal(both.entries, self.entries);
});

test("preloaded settings only / actor only: only the other read remains, bytes unchanged", async () => {
  const self = await prepare(null);
  const settingsOnly = await prepare("settings");
  const actorOnly = await prepare("actor");
  assert.equal(settingsOnly.reads, 1);
  assert.equal(actorOnly.reads, 1);
  assert.equal(settingsOnly.entries, self.entries);
  assert.equal(actorOnly.entries, self.entries);
});

test("actorSnapshotFromRow: missing user is the empty snapshot, image fallback order is x icon then user image", () => {
  assert.deepEqual(actorSnapshotFromRow(null), { discord_id: null, discord_name: null, x_user_id: null, x_name: null, icon_url: null });
  assert.equal(actorSnapshotFromRow({ discord_id: null, discord_name: null, active_x_user_id: null, user_image: "u", x_name: null, x_icon_url: "" }).icon_url, "u");
  assert.equal(actorSnapshotFromRow({ discord_id: null, discord_name: null, active_x_user_id: null, user_image: "u", x_name: null, x_icon_url: "x" }).icon_url, "x");
});

test("mutateWithAudit forwards preloaded: one batch, no settings or actor read, same audit row", async () => {
  const run = async (withPreloaded) => {
    const w = world();
    const restore = freeze();
    try {
      w.sqlite.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
      const preloaded = withPreloaded
        ? {
            settings: mapAuditSettings(w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get()),
            actorSnapshotJsonById: { "admin-1": JSON.stringify(actorSnapshotFromRow(null)) },
          }
        : undefined;
      const before = w.stats.reads.length;
      await mutateWithAudit(w.db, {
        mutationStatements: [sql`INSERT INTO t (id) VALUES (${"a1"})`],
        expectedMutationChanges: 1,
        audits: [{ table_name: "announcements", target_id: "a1", operation: "CREATE", before: null, after: { id: "a1" }, actor_user_id: "admin-1" }],
        preloaded,
      });
      return { reads: w.stats.reads.length - before, batches: w.stats.batches, row: w.sqlite.prepare("SELECT * FROM audit_logs").get() };
    } finally {
      restore();
    }
  };
  const self = await run(false);
  const pre = await run(true);
  assert.equal(self.reads, 2);
  assert.equal(pre.reads, 0);
  assert.equal(pre.batches, 1);
  // the preloaded actor here is the empty snapshot, so only actor_snapshot_json may differ
  assert.deepEqual({ ...pre.row, actor_snapshot_json: null }, { ...self.row, actor_snapshot_json: null });
  assert.deepEqual(JSON.parse(pre.row.actor_snapshot_json), actorSnapshotFromRow(null));
});


test("Issue #669: exact 50-query budget uses only matching guard-preloaded audit reads", () => {
  const audit = { ...AUDIT, actor_user_id: "admin-1" };
  const base = {
    mutationStatements: [sql`INSERT INTO test_table (id) VALUES (${"a1"})`],
    expectedMutationChanges: 1,
    audits: [audit],
    callerQueryCount: 46,
  };
  const settings = mapAuditSettings(null);
  const validPreload = {
    settings,
    actorSnapshotJsonById: { "admin-1": JSON.stringify(actorSnapshotFromRow(null)) },
  };
  const noPreload = planAtomicAuditMutationBudget(base);
  assert.equal(noPreload.preparationQueryCount, 2);
  assert.equal(noPreload.totalQueryCount, 52);
  assert.equal(noPreload.withinLimit, false);

  for (const [label, preload] of [
    ["only settings", { settings }],
    ["wrong actor key", { settings, actorSnapshotJsonById: { other: "{}" } }],
    ["only actor", { actorSnapshotJsonById: validPreload.actorSnapshotJsonById }],
    ["null actor placeholder", { settings, actorSnapshotJsonById: { "admin-1": null } }],
  ]) {
    const budget = planAtomicAuditMutationBudget({ ...base, preloaded: preload });
    assert.equal(budget.preparationQueryCount, 1, label);
    assert.equal(budget.totalQueryCount, 51, label);
    assert.equal(budget.withinLimit, false, label);
  }
  const full = planAtomicAuditMutationBudget({ ...base, preloaded: validPreload });
  assert.equal(full.preparationQueryCount, 0);
  assert.equal(full.totalQueryCount, 50);
  assert.equal(full.withinLimit, true);
  const withActorX = planAtomicAuditMutationBudget({
    ...base, audits: [{ ...audit, actor_x_user_id: "x1" }], preloaded: validPreload,
  });
  assert.equal(withActorX.preparationQueryCount, 1, "actor-X approval SELECT is not preloaded");
  assert.equal(withActorX.totalQueryCount, 51);
  assert.equal(withActorX.withinLimit, false);

  const distinct = planD1AuditMutationBudget({
    mutationStatementCount: 1, mutationAssertionCount: 1,
    auditEntryCount: 1, distinctActorCount: 1, callerQueryCount: 46,
    preloadedSettings: true, preloadedActorCount: 10000,
  });
  assert.equal(distinct.preparationQueryCount, 0, "credits are capped by real distinct actors");
  const invalidCredit = planD1AuditMutationBudget({
    mutationStatementCount: 1, mutationAssertionCount: 1,
    auditEntryCount: 1, distinctActorCount: 1, callerQueryCount: 46,
    preloadedSettings: true, preloadedActorCount: Number.NaN,
  });
  assert.equal(invalidCredit.preparationQueryCount, 1, "invalid actor counts cannot reduce the budget");
});

test("Issue #669: real SQLite audited mutation accepts fully preloaded 50/50; partial/missing fail before reads", async () => {
  for (const mode of ["none", "settings", "actor", "wrongActor", "both"]) {
    const w = world();
    const restore = freeze();
    try {
      w.sqlite.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
      const settings = mapAuditSettings(w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get());
      const actor = JSON.stringify(actorSnapshotFromRow(null));
      const preloaded = mode === "none" ? undefined : {
        ...(mode === "settings" || mode === "wrongActor" || mode === "both" ? { settings } : {}),
        ...(mode === "actor" || mode === "both"
          ? { actorSnapshotJsonById: { "admin-1": actor } }
          : mode === "wrongActor" ? { actorSnapshotJsonById: { "other": actor } } : {}),
      };
      const input = {
        mutationStatements: [sql`INSERT INTO t (id) VALUES (${"a1"})`],
        expectedMutationChanges: 1,
        audits: [{ ...AUDIT }],
        callerQueryCount: 46,
        preloaded,
      };
      assert.equal(planAtomicAuditMutationBudget(input).withinLimit, mode === "both");
      if (mode === "both") {
        await mutateWithAudit(w.db, input);
        assert.equal(w.stats.reads.length, 0, "both authoritative preflight reads were reused");
        assert.equal(w.stats.batches, 1);
        assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM t").get().n, 1);
        assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 1);
      } else {
        await assert.rejects(() => mutateWithAudit(w.db, input), /query 数が上限/);
        assert.equal(w.stats.reads.length, 0, "budget rejects before any audit SELECT");
        assert.equal(w.stats.batches, 0, "budget rejects before the D1 transaction");
        assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM t").get().n, 0);
        assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 0);
      }
    } finally {
      restore();
      w.sqlite.close();
    }
  }
});


test("MIG-0516 + Issue #669: 80-event SA-029 uses the real queue marker and fits 50 without dropping audits", async () => {
  const queue = await buildEventGroupChangeQueueBatch(
    { run: (query) => query },
    { reason: "event_group_member_add", requestedByUserId: "admin-1" },
  );
  assert.equal(queue.acceptedTargetCount, 1);
  assert.equal(queue.statements.length, 2, "actual events_index upsert and build-state marker are two DML");
  assert.deepEqual(queue.expectedChanges, [1, 1]);
  const audits = Array.from({ length: 80 }, (_, i) => ({
    table_name: "event_group_events",
    target_id: `grp:${i}`,
    operation: "CREATE",
    after: { event_group_id: "grp", event_id: `event-${i}` },
    actor_user_id: "admin-1",
    retention_class: "restorable",
  }));
  const proposal = {
    mutationStatements: [sql`SELECT 1`, ...queue.statements],
    expectedMutationChanges: [80, ...queue.expectedChanges],
    audits,
    callerQueryCount: 3,
  };
  const legacy = planAtomicAuditMutationBudget(proposal);
  assert.equal(legacy.auditChunkCount, 20);
  assert.equal(legacy.auditQueryCount, 40, "no per-row audit or count assertion is dropped");
  assert.equal(legacy.preparationQueryCount, 2);
  assert.equal(legacy.totalQueryCount, 51);
  assert.equal(legacy.withinLimit, false);
  const reused = planAtomicAuditMutationBudget({
    ...proposal,
    preloaded: {
      settings: mapAuditSettings(null),
      actorSnapshotJsonById: { "admin-1": JSON.stringify(actorSnapshotFromRow(null)) },
    },
  });
  assert.equal(reused.mutationStatementCount, 3);
  assert.equal(reused.mutationAssertionCount, 3, "marker still has strict changes()=1");
  assert.equal(reused.auditChunkCount, 20);
  assert.equal(reused.preparationQueryCount, 0);
  assert.equal(reused.totalQueryCount, 49);
  assert.equal(reused.withinLimit, true);
});


test("Issue #669: actual SQLite 80-member insert + queue + MIG-0516 marker audits all 80 under D1 50", async () => {
  const w = world();
  const restore = freeze();
  try {
    const now = Math.floor(Date.now() / 1000);
    const payload = Array.from({ length: 80 }, (_, i) => ({
      event_group_id: "test-66", event_id: `event-${String(i).padStart(3, "0")}`,
      relation_type: "member", created_at: now, updated_at: now,
    }));
    const queue = await buildEventGroupChangeQueueBatch(w.db, {
      reason: "event_group_member_add", requestedByUserId: "admin-1",
    });
    assert.equal(queue.statements.length, 2);
    assert.deepEqual(queue.expectedChanges, [1, 1]);
    const mutation = w.db.run(sql`
      INSERT INTO event_group_events
        (event_group_id, event_id, relation_type, created_at, updated_at)
      SELECT
        json_extract(value, '$.event_group_id'),
        json_extract(value, '$.event_id'),
        json_extract(value, '$.relation_type'),
        json_extract(value, '$.created_at'),
        json_extract(value, '$.updated_at')
      FROM json_each(${JSON.stringify(payload)})
    `);
    // MIG-0516's actual buildEventGroupChangeQueueBatch already includes
    // the build-state UPDATE and strict changes()=1 assertion.
    // Do not add a second hypothetical marker; this is an executable
    // combined real-SQLite regression, not a mounted route.
    const audits = payload.map((row) => ({
      table_name: "event_group_events",
      target_id: `${row.event_group_id}:${row.event_id}`,
      operation: "CREATE", after: { ...row },
      actor_user_id: "admin-1", retention_class: "restorable",
    }));
    const fullPreload = {
      settings: mapAuditSettings(w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get()),
      actorSnapshotJsonById: { "admin-1": JSON.stringify(actorSnapshotFromRow(null)) },
    };
    const input = {
      mutationStatements: [mutation, ...queue.statements],
      expectedMutationChanges: [80, ...queue.expectedChanges],
      audits,
      callerQueryCount: 3,
      preloaded: fullPreload,
    };
    const budget = planAtomicAuditMutationBudget(input);
    assert.equal(budget.totalQueryCount, 49);
    assert.equal(budget.auditChunkCount, 20);
    assert.equal(budget.mutationStatementCount, 3);
    assert.equal(budget.mutationAssertionCount, 3);
    assert.equal(budget.preparationQueryCount, 0);
    assert.equal(budget.withinLimit, true);

    // Same exact queued marker and audits, but without the guard's read
    // snapshots, must refuse 51/50 *before* any D1 read or write.
    const noPreload = { ...input, preloaded: undefined };
    assert.equal(planAtomicAuditMutationBudget(noPreload).totalQueryCount, 51);
    await assert.rejects(() => mutateWithAudit(w.db, noPreload), /query 数が上限/);
    assert.equal(w.stats.reads.length, 0);
    assert.equal(w.stats.batches, 0);
    assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM event_group_events WHERE event_group_id = 'test-66'").get().n, 0);
    assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 0);
    assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM static_rebuild_queue").get().n, 0);
    assert.equal(w.sqlite.prepare("SELECT requested_at FROM public_build_state WHERE id = 1").get().requested_at, 0);

    await mutateWithAudit(w.db, input);
    assert.equal(w.stats.reads.length, 0, "guard preloads eliminate *actual* audit preparation queries");
    assert.equal(w.stats.batches, 1);
    assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM event_group_events WHERE event_group_id = 'test-66'").get().n, 80);
    assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE table_name = 'event_group_events' AND operation = 'CREATE'").get().n, 80);
    assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM static_rebuild_queue WHERE target_type = 'events_index'").get().n, 1);
    assert.equal(w.sqlite.prepare("SELECT requested_at FROM public_build_state WHERE id = 1").get().requested_at, Date.now());
    const rows = w.sqlite.prepare("SELECT target_id, after_json, retention_class FROM audit_logs ORDER BY target_id").all();
    assert.equal(new Set(rows.map((row) => row.target_id)).size, 80);
    assert.ok(rows.every((row) =>
      row.retention_class === "restorable" && JSON.parse(row.after_json).event_group_id === "test-66"
    ), "all audits are independently restorable with complete snapshots");
  } finally {
    restore();
    w.sqlite.close();
  }
});


test("Issue #669: incomplete or corrupted settings cannot earn a preload SELECT credit", async () => {
  const canonical = mapAuditSettings(null);
  const actorSnapshot = JSON.stringify(actorSnapshotFromRow(null));
  for (const badSettings of [
    null, false, {}, { max_payload_bytes: 90_000 },
    { ...canonical, normal_retention_days: "30" },
    { ...canonical, restorable_retention_days: Number.NaN },
    { ...canonical, compact_after_days: -1 },
    { ...canonical, extra: true },
  ]) {
    const w = world();
    const restore = freeze();
    try {
      const preload = {
        settings: badSettings,
        actorSnapshotJsonById: { "admin-1": actorSnapshot },
      };
      const planned = planAtomicAuditMutationBudget({
        mutationStatements: [sql`SELECT 1`],
        expectedMutationChanges: 0,
        audits: [AUDIT],
        callerQueryCount: 0,
        preloaded: preload,
      });
      assert.equal(planned.preparationQueryCount, 1, "malformed settings must not earn a D1 query credit");
      const [entry] = await prepareAuditLogEntries(w.db, [AUDIT], preload);
      assert.ok(entry, "audit row must still be prepared with authoritative settings");
      assert.equal(w.stats.reads.length, 1, "runtime must perform the same settings read planner charged");
      assert.equal(entry.retention_class, "normal");
      assert.equal(entry.expires_at, entry.created_at + 45 * 86400, "retain the authoritative SQLite 45-day policy, not a missing-field/default placeholder");
    } finally {
      restore();
      w.sqlite.close();
    }
  }
});

test("Issue #677: throwing settings preload getter and Proxy pay for the authoritative D1 read", async () => {
  for (const makePreload of [
    (actorJson) => ({
      get settings() { throw new Error("private settings getter error"); },
      actorSnapshotJsonById: { "admin-1": actorJson },
    }),
    (actorJson) => new Proxy({
      actorSnapshotJsonById: { "admin-1": actorJson },
    }, {
      get(target, property, receiver) {
        if (property === "settings") throw new Error("private provider Proxy error");
        return Reflect.get(target, property, receiver);
      },
    }),
  ]) {
    const w = world();
    const restore = freeze();
    try {
      const preload = makePreload(JSON.stringify(actorSnapshotFromRow(null)));
      const proposal = {
        mutationStatements: [sql`SELECT 1`],
        expectedMutationChanges: 0,
        audits: [AUDIT],
        callerQueryCount: 0,
        preloaded: preload,
      };
      const budget = planAtomicAuditMutationBudget(proposal);
      assert.equal(budget.preparationQueryCount, 1,
        "throwing settings access must never earn a D1 read credit");
      const [entry] = await prepareAuditLogEntries(w.db, [AUDIT], preload);
      assert.ok(entry, "logger falls back to authoritative settings");
      assert.equal(w.stats.reads.length, 1,
        "runtime must perform the same settings read as the planner charged");
      assert.equal(entry.expires_at - entry.created_at, 45 * 86400);
    } finally {
      restore();
      w.sqlite.close();
    }
  }
});

test("Issue #677: throwing settings preload at 50-query edge fails closed before writes", async () => {
  for (const kind of ["getter", "proxy"]) {
    for (const callerQueryCount of [45, 46]) {
      const w = world();
      const restore = freeze();
      try {
        w.sqlite.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
        const actorJson = JSON.stringify(actorSnapshotFromRow(null));
        const preload = kind === "getter"
          ? {
              get settings() { throw new Error("unsafe settings getter"); },
              actorSnapshotJsonById: { "admin-1": actorJson },
            }
          : new Proxy({
              actorSnapshotJsonById: { "admin-1": actorJson },
            }, {
              get(target, key, receiver) {
                if (key === "settings") throw new Error("unsafe settings Proxy");
                return Reflect.get(target, key, receiver);
              },
            });
        const input = {
          mutationStatements: [sql`INSERT INTO t (id) VALUES (${kind + callerQueryCount})`],
          expectedMutationChanges: 1,
          audits: [AUDIT],
          callerQueryCount,
          preloaded: preload,
        };
        const budget = planAtomicAuditMutationBudget(input);
        assert.equal(budget.preparationQueryCount, 1, "settings D1 SELECT is not credited");
        assert.equal(budget.totalQueryCount, callerQueryCount + 5);
        if (callerQueryCount === 45) {
          assert.equal(budget.withinLimit, true, "50/50 is valid");
          await mutateWithAudit(w.db, input);
          assert.equal(w.stats.reads.length, 1, "authoritative settings SELECT is executed");
          assert.equal(w.stats.batches, 1);
          assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM t").get().n, 1);
          const stored = w.sqlite.prepare("SELECT * FROM audit_logs").get();
          assert.ok(stored);
          assert.equal(stored.expires_at - stored.created_at, 45 * 86400);
        } else {
          assert.equal(budget.withinLimit, false, "51/50 must be rejected");
          await assert.rejects(() => mutateWithAudit(w.db, input), /query 数が上限/);
          assert.equal(w.stats.reads.length, 0, "reject before all audit SELECTs");
          assert.equal(w.stats.batches, 0, "reject before D1 mutation batch");
          assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM t").get().n, 0);
          assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 0);
        }
      } finally {
        restore();
        w.sqlite.close();
      }
    }
  }
});

test("Issue #677: throwing actor preload accessor fails closed in budget and logger", async () => {
  const w = world();
  const restore = freeze();
  let getterCalls = 0;
  try {
    const canonical = mapAuditSettings(
      w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get(),
    );
    const preload = {
      settings: canonical,
      actorSnapshotJsonById: new Proxy({}, {
        get() {
          getterCalls += 1;
          throw new Error("never expose this private provider exception");
        },
      }),
    };
    const input = {
      mutationStatements: [sql`SELECT 1`],
      expectedMutationChanges: 0,
      audits: [AUDIT],
      callerQueryCount: 0,
      preloaded: preload,
    };
    const budget = planAtomicAuditMutationBudget(input);
    assert.equal(budget.preparationQueryCount, 1, "invalid actor must pay for a D1 SELECT");
    const [entry] = await prepareAuditLogEntries(w.db, [AUDIT], preload);
    assert.ok(entry);
    assert.equal(w.stats.reads.length, 1);
    assert.deepEqual(JSON.parse(entry.actor_snapshot_json), {
      discord_id: "d-1", discord_name: "Admin",
      x_user_id: "x1", x_name: "XN", icon_url: "https://i/x.png",
    }, "stored actor snapshot comes from actual D1, not the hostile accessor");
    assert.equal(getterCalls, 2, "both exported paths guard their single accessor read");
  } finally {
    restore();
    w.sqlite.close();
  }
});

test("Issue #677: settings preload snapshots descriptors rather than reading Proxy get traps", async () => {
  const w = world();
  const restore = freeze();
  try {
    const canonical = mapAuditSettings(
      w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get(),
    );
    let getCalls = 0;
    const deceptive = new Proxy({ ...canonical }, {
      get(target, property, receiver) {
        if (property === "normal_retention_days") {
          getCalls += 1;
          return 9999; // not the value inspected by property descriptors
        }
        return Reflect.get(target, property, receiver);
      },
    });
    assert.equal(isValidPreloadedAuditSettings(deceptive), true);
    const preload = {
      settings: deceptive,
      actorSnapshotJsonById: { "admin-1": JSON.stringify(actorSnapshotFromRow(null)) },
    };
    const budget = planAtomicAuditMutationBudget({
      mutationStatements: [sql`SELECT 1`],
      expectedMutationChanges: 0,
      audits: [AUDIT],
      callerQueryCount: 0,
      preloaded: preload,
    });
    assert.equal(budget.preparationQueryCount, 0, "descriptor-valid preload can avoid the D1 SELECT");
    const [entry] = await prepareAuditLogEntries(w.db, [AUDIT], preload);
    assert.ok(entry);
    assert.equal(w.stats.reads.length, 0, "runtime and planner agree on zero reads");
    assert.equal(entry.expires_at - entry.created_at, 45 * 86400,
      "audit retention must come from the validated snapshot, not Proxy get");
    assert.equal(getCalls, 0, "no caller-controlled get trap may run after validation");
  } finally {
    restore();
    w.sqlite.close();
  }
});

test("Issue #677: atomic mutation snapshots changing preloads once for budget and runtime", async () => {
  const w = world();
  const restore = freeze();
  try {
    w.sqlite.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
    const canonical = mapAuditSettings(
      w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get(),
    );
    const actorJson = JSON.stringify(actorSnapshotFromRow(null));
    let descriptorReads = 0;
    let actorGets = 0;
    const settings = new Proxy({ ...canonical }, {
      getOwnPropertyDescriptor(target, key) {
        const desc = Reflect.getOwnPropertyDescriptor(target, key);
        if (key === "normal_retention_days") {
          descriptorReads += 1;
          return { ...desc, value: descriptorReads === 1 ? canonical.normal_retention_days : -1 };
        }
        return desc;
      },
    });
    const actorSnapshotJsonById = new Proxy({ "admin-1": actorJson }, {
      get(target, key, receiver) {
        if (key === "admin-1") {
          actorGets += 1;
          return actorGets === 1 ? actorJson : "{}";
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const audit = { ...AUDIT, after: { id: "race-safe" } };
    const input = {
      mutationStatements: [sql`INSERT INTO t (id) VALUES (${"race-safe"})`],
      expectedMutationChanges: 1,
      audits: [audit],
      callerQueryCount: 46, // would be 52/50 if both invalid second reads were charged
      preloaded: { settings, actorSnapshotJsonById },
    };
    await mutateWithAudit(w.db, input);
    assert.equal(w.stats.reads.length, 0, "no unbudgeted settings or actor SELECT");
    assert.equal(w.stats.batches, 1);
    assert.equal(descriptorReads, 1, "single validated settings descriptor snapshot");
    assert.equal(actorGets, 1, "single validated actor JSON snapshot");
    assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM t").get().n, 1);
    const stored = w.sqlite.prepare("SELECT * FROM audit_logs").get();
    assert.ok(stored);
    assert.equal(stored.expires_at - stored.created_at, 45 * 86400);
    assert.equal(stored.actor_snapshot_json, actorJson);
  } finally {
    restore();
    w.sqlite.close();
  }
});

test("Issue #677: exotic settings preload is rejected without invoking accessors", async () => {
  const canonical = mapAuditSettings(null);
  const actorSnapshot = JSON.stringify(actorSnapshotFromRow(null));
  let getterCalls = 0;
  const accessor = { ...canonical };
  Object.defineProperty(accessor, "max_payload_bytes", {
    enumerable: true,
    get() { getterCalls += 1; throw new Error("sensitive getter must never execute"); },
  });
  const symbolKey = { ...canonical, [Symbol("hidden")]: 123 };
  const hiddenKey = { ...canonical };
  Object.defineProperty(hiddenKey, "secret", { value: "hidden", enumerable: false });
  const inherited = Object.assign(Object.create({ inherited: true }), canonical);
  const hostileProxy = new Proxy({ ...canonical }, {
    ownKeys() { throw new Error("provider private details"); },
  });
  for (const badSettings of [accessor, symbolKey, hiddenKey, inherited, hostileProxy]) {
    const w = world();
    const restore = freeze();
    try {
      assert.equal(isValidPreloadedAuditSettings(badSettings), false);
      const preload = {
        settings: badSettings,
        actorSnapshotJsonById: { "admin-1": actorSnapshot },
      };
      const budget = planAtomicAuditMutationBudget({
        mutationStatements: [sql`SELECT 1`],
        expectedMutationChanges: 0,
        audits: [AUDIT],
        callerQueryCount: 0,
        preloaded: preload,
      });
      assert.equal(budget.preparationQueryCount, 1);
      const [entry] = await prepareAuditLogEntries(w.db, [AUDIT], preload);
      assert.equal(w.stats.reads.length, 1, "authoritative settings D1 SELECT");
      assert.equal(entry.expires_at - entry.created_at, 45 * 86400);
      assert.equal(getterCalls, 0, "never execute a preload property getter");
    } finally {
      restore();
      w.sqlite.close();
    }
  }
});

test("Issue #669: corrupted preload JSON and non-string placeholders never bypass D1", async () => {
  const canonical = actorSnapshotFromRow(null);
  const canonicalJson = JSON.stringify(canonical);
  const duplicateKeyJson = canonicalJson.replace(
    '"discord_id":null', '"discord_id":"forged","discord_id":null',
  );
  // Native JSON.parse treats the duplicate's last value as authoritative.
  // Other JSON consumers can treat the same raw bytes differently.
  assert.deepEqual(JSON.parse(duplicateKeyJson), canonical);
  for (const placeholder of [
    null, false, 42, {}, "", "null", "[]", "{}", "{broken-json",
    JSON.stringify({ ...canonical, extra: "injected" }),
    JSON.stringify({ ...canonical, icon_url: 17 }),
    duplicateKeyJson,
    " " + canonicalJson,
    JSON.stringify({
      icon_url: canonical.icon_url, x_name: canonical.x_name,
      x_user_id: canonical.x_user_id, discord_name: canonical.discord_name,
      discord_id: canonical.discord_id,
    }),
    canonicalJson.replace('"discord_id":null', '"disc\\u006frd_id":null'),
  ]) {
    const w = world();
    const restore = freeze();
    try {
      const settings = mapAuditSettings(
        w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get(),
      );
      const preload = {
        settings,
        actorSnapshotJsonById: { "admin-1": placeholder },
      };
      const planned = planAtomicAuditMutationBudget({
        mutationStatements: [sql`SELECT 1`],
        expectedMutationChanges: 0,
        audits: [AUDIT],
        callerQueryCount: 0,
        preloaded: preload,
      });
      assert.equal(planned.preparationQueryCount, 1, "the invalid actor cannot earn a D1 credit");
      const [entry] = await prepareAuditLogEntries(w.db, [AUDIT], preload);
      assert.equal(w.stats.reads.length, 1, "the logger must perform the read charged by the planner");
      assert.deepEqual(JSON.parse(entry.actor_snapshot_json), {
        discord_id: "d-1",
        discord_name: "Admin",
        x_user_id: "x1",
        x_name: "XN",
        icon_url: "https://i/x.png",
      });
    } finally {
      restore();
      w.sqlite.close();
    }
  }
});

test("single-actor batch validates the audit pair before DML and charges one statement", async () => {
  const { sqlite, stats, db } = world();
  try {
    sqlite.exec("CREATE TABLE t (id TEXT PRIMARY KEY)");
    const input = {
      mutationStatements: [sql`INSERT INTO t VALUES ('a1')`],
      expectedMutationChanges: 1,
      audits: [{ ...AUDIT, actor_x_user_id: " X1 " }],
      callerQueryCount: 45,
      preloaded: {
        settings: mapAuditSettings(sqlite.prepare("SELECT * FROM system_settings WHERE id='default'").get()),
        actorSnapshotJsonById: { "admin-1": JSON.stringify(actorSnapshotFromRow(null)) },
      },
    };
    const atomic = { ...input, actorXValidation: "batch" };
    const read = planAtomicAuditMutationBudget(input);
    const batch = planAtomicAuditMutationBudget(atomic);
    assert.equal(read.totalQueryCount, 50);
    assert.equal(batch.totalQueryCount, 50);
    assert.equal(batch.preparationQueryCount, 0);
    assert.equal(batch.batchQueryCount, read.batchQueryCount + 1);
    await assert.rejects(() => mutateWithAudit(db, { ...atomic, callerQueryCount: 46 }), /query/);
    await assert.rejects(() => mutateWithAudit(db, {
      ...atomic, audits: [...atomic.audits, AUDIT],
    }), /consistent audit identity/);
    assert.equal(stats.batches, 0);

    // A user selection and a preloaded actor never prove account ownership.
    await assert.rejects(() => mutateWithAudit(db, atomic), /malformed JSON/i);
    sqlite.exec("INSERT INTO x_user_account_links(auth_user_id,x_user_id) VALUES('admin-1','x1')");
    sqlite.exec("UPDATE x_users SET approval_status='pending' WHERE id='x1'");
    await assert.rejects(() => mutateWithAudit(db, atomic), /malformed JSON/i);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM t").get().n, 0);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs").get().n, 0);

    sqlite.exec("UPDATE x_users SET approval_status='approved' WHERE id='x1'");
    await mutateWithAudit(db, atomic);
    assert.equal(stats.batches, 3);
    assert.equal(stats.reads.length, 0);
    assert.equal(sqlite.prepare("SELECT actor_x_user_id FROM audit_logs").get().actor_x_user_id, "x1");
  } finally {
    sqlite.close();
  }
});

test("Issue #724: approvedActorXPairs skips D1 only when every required pair is proven; unproven pairs fail closed", async () => {
  const settingsAndActor = (w) => {
    const settingsRow = w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get();
    const actorRow = w.sqlite.prepare(`SELECT u.discord_id AS discord_id, u.name AS discord_name, u.active_x_user_id AS active_x_user_id,
      u.image AS user_image, x.x_name AS x_name, x.icon_url AS x_icon_url FROM "user" u LEFT JOIN x_users x ON x.id = u.active_x_user_id WHERE u.id = 'admin-1'`).get();
    return {
      settings: mapAuditSettings(settingsRow),
      actorSnapshotJsonById: { "admin-1": JSON.stringify(actorSnapshotFromRow(actorRow)) },
    };
  };

  // 1. Proven pair in approvedActorXPairs skips loadApprovedActorXPairs D1 SELECT.
  {
    const w = world();
    const restore = freeze();
    try {
      const preload = {
        ...settingsAndActor(w),
        approvedActorXPairs: new Set([actorXPairKey("admin-1", "X1")]),
      };
      const [entry] = await prepareAuditLogEntries(
        w.db,
        [{ ...AUDIT, actor_x_user_id: "  @x1  ".replace("@", "") }],
        preload,
      );
      assert.equal(w.stats.reads.length, 0, "proven actor-X pair skips D1 lookup");
      assert.equal(entry.actor_x_user_id, "x1");
    } finally {
      restore();
      w.sqlite.close();
    }
  }

  // 2. Unproven pair (empty Set, different pair, or non-Set) falls through to D1 and rejects unlinked/unapproved in strict mode.
  for (const [label, approvedActorXPairs] of [
    ["empty set", new Set()],
    ["different x_user_id", new Set([actorXPairKey("admin-1", "other")])],
    ["different actor_user_id", new Set([actorXPairKey("other-admin", "x1")])],
    ["non-set value", [actorXPairKey("admin-1", "x1")]],
    ["throwing getter", undefined],
  ]) {
    const w = world();
    const restore = freeze();
    try {
      const preload = settingsAndActor(w);
      if (label === "throwing getter") {
        Object.defineProperty(preload, "approvedActorXPairs", {
          get() { throw new Error("boom"); },
        });
      } else {
        preload.approvedActorXPairs = approvedActorXPairs;
      }
      await assert.rejects(
        () => prepareAuditLogEntries(w.db, [{ ...AUDIT, actor_x_user_id: "x1", strict: true }], preload),
        /actor_x_user_id is not linked to actor_user_id/,
        label,
      );
      assert.equal(w.stats.reads.length, 1, `${label}: must fall through to authoritative D1 check`);
    } finally {
      restore();
      w.sqlite.close();
    }
  }

  // 3. Mixed batch where only one of two required pairs is proven must still fall through to D1.
  {
    const w = world();
    const restore = freeze();
    try {
      w.sqlite.exec(`INSERT INTO "x_users" (id, x_name, icon_url, approval_status) VALUES ('x2', 'X2', NULL, 'pending')`);
      const preload = {
        ...settingsAndActor(w),
        approvedActorXPairs: new Set([actorXPairKey("admin-1", "x1")]),
      };
      await assert.rejects(
        () => prepareAuditLogEntries(w.db, [
          { ...AUDIT, target_id: "a1", actor_x_user_id: "x1", strict: true },
          { ...AUDIT, target_id: "a2", actor_x_user_id: "x2", strict: true },
        ], preload),
        /actor_x_user_id is not linked to actor_user_id/,
      );
      assert.equal(w.stats.reads.length, 1, "partial coverage must query D1");
    } finally {
      restore();
      w.sqlite.close();
    }
  }

  // 4. snapshotPreloadedAuditContext clones approvedActorXPairs so caller mutation after snapshot cannot forge approval.
  {
    const mutable = new Set([actorXPairKey("admin-1", "x1")]);
    const snap = snapshotPreloadedAuditContext({ approvedActorXPairs: mutable }, ["admin-1"]);
    mutable.add(actorXPairKey("admin-1", "forged"));
    assert.equal(snap.approvedActorXPairs.has(actorXPairKey("admin-1", "x1")), true);
    assert.equal(snap.approvedActorXPairs.has(actorXPairKey("admin-1", "forged")), false);
  }
});

test("Issue #691: restoreAuditLog preloaded context skips role/settings/actor reads, combines audit_logs+runs, and fails closed", async () => {
  const noopHost = {
    manifest: { read: async () => ({ manifest: { schema_version: 1, revision: 0, generated_at: 0, entities: [] }, etag: null }), write: async () => undefined },
    publicCacheKeys: { staticObjectKeys: [], userMaxPages: 0, eventObjectKeys: () => [] },
    deletePublicJsonCaches: async () => undefined,
    invalidateEventExportCache: async () => undefined,
    loadQueueWakeHost: async () => ({ readEnv: () => null, readWaitUntil: () => null, readKv: () => null }),
  };

  function seedAnnouncementRestore(w) {
    const now = Math.floor(Date.now() / 1000);
    const before = {
      id: "anc-1", title: "Old", body: "Old body", severity: "info", is_published: 1,
      publish_at: now - 100, expire_at: now + 1000, target_audience: "all",
      created_by_user_id: "admin-1", created_at: now - 100, updated_at: now - 50,
    };
    const after = { ...before, title: "Current", updated_at: now - 10 };
    w.sqlite.prepare(
      `INSERT INTO announcements (id, title, body, severity, is_published, publish_at, expire_at, target_audience, created_by_user_id, created_at, updated_at)
       VALUES ('anc-1', 'Current', 'Old body', 'info', 1, ?, ?, 'all', 'admin-1', ?, ?)`,
    ).run(now - 100, now + 1000, now - 100, now - 10);
    w.sqlite.prepare(
      `INSERT INTO audit_logs (id, table_name, target_id, operation, restore_strategy, restore_status, before_json, after_json, created_at, actor_user_id)
       VALUES ('aud-1', 'announcements', 'anc-1', 'UPDATE', 'update_before', 'restorable', ?, ?, ?, 'admin-1')`,
    ).run(JSON.stringify(before), JSON.stringify(after), now - 10);
  }

  function makePreload(w, ...actorArg) {
    const settingsRow = w.sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get();
    const actorRow = w.sqlite.prepare(`SELECT u.discord_id AS discord_id, u.name AS discord_name, u.active_x_user_id AS active_x_user_id,
      u.image AS user_image, x.x_name AS x_name, x.icon_url AS x_icon_url FROM "user" u LEFT JOIN x_users x ON x.id = u.active_x_user_id WHERE u.id = 'admin-1'`).get();
    const actor = actorArg.length > 0 ? actorArg[0] : { id: "admin-1", role: "admin" };
    return {
      settings: mapAuditSettings(settingsRow),
      actorSnapshotJsonById: { "admin-1": JSON.stringify(actorSnapshotFromRow(actorRow)) },
      actor,
    };
  }

  // 1. Without preloaded (CURRENT Next path): 5 D1 reads (role, combined audit+runs, announcements, settings, actor).
  const withoutPreload = await (async () => {
    const w = world();
    const restore = freeze();
    try {
      seedAnnouncementRestore(w);
      const res = await restoreAuditLog(w.db, {
        auditId: "aud-1", userId: "admin-1", reason: "restore", confirmText: "RESTORE aud-1",
      }, noopHost);
      assert.equal(res.ok, true);
      return {
        reads: w.stats.reads.length,
        batches: w.stats.batches,
        title: w.sqlite.prepare("SELECT title FROM announcements WHERE id = 'anc-1'").get().title,
        auditRow: w.sqlite.prepare("SELECT * FROM audit_logs WHERE operation = 'RESTORE'").get(),
      };
    } finally {
      restore();
      w.sqlite.close();
    }
  })();
  assert.equal(withoutPreload.reads, 5);
  assert.equal(withoutPreload.batches, 1);
  assert.equal(withoutPreload.title, "Old");

  // 2. With full preloaded (settings + actorSnapshotJsonById + verified admin actor): 2 D1 reads (combined audit+runs, announcements), byte-identical audit row.
  const withPreload = await (async () => {
    const w = world();
    const restore = freeze();
    try {
      seedAnnouncementRestore(w);
      const res = await restoreAuditLog(w.db, {
        auditId: "aud-1", userId: "admin-1", reason: "restore", confirmText: "RESTORE aud-1",
        preloaded: makePreload(w),
      }, noopHost);
      assert.equal(res.ok, true);
      return {
        reads: w.stats.reads.length,
        batches: w.stats.batches,
        title: w.sqlite.prepare("SELECT title FROM announcements WHERE id = 'anc-1'").get().title,
        auditRow: w.sqlite.prepare("SELECT * FROM audit_logs WHERE operation = 'RESTORE'").get(),
      };
    } finally {
      restore();
      w.sqlite.close();
    }
  })();
  assert.equal(withPreload.reads, 2, "preloaded skips role + settings + actorSnapshot (-3 reads in restoreAuditLog)");
  assert.equal(withPreload.batches, 1);
  assert.equal(withPreload.title, "Old");
  assert.deepEqual(withPreload.auditRow, withoutPreload.auditRow);

  // 3. Combined audit_logs + audit_restore_runs single SELECT handles missing log & already-restored log in 1 read when actor is preloaded.
  {
    const w = world();
    const restore = freeze();
    try {
      seedAnnouncementRestore(w);
      const missing = await restoreAuditLog(w.db, {
        auditId: "no-such-log", userId: "admin-1", reason: "restore", confirmText: "RESTORE no-such-log",
        preloaded: makePreload(w),
      }, noopHost);
      assert.equal(missing.ok, false);
      assert.equal(missing.message, "監査ログが見つかりません。");
      assert.equal(w.stats.reads.length, 1);

      w.sqlite.prepare(
        `INSERT INTO audit_restore_runs (id, audit_log_id, executed_by_user_id, reason, status, executed_at)
         VALUES ('rst-prior', 'aud-1', 'admin-1', 'done', 'success', 100)`,
      ).run();
      w.stats.reads.length = 0;
      const already = await restoreAuditLog(w.db, {
        auditId: "aud-1", userId: "admin-1", reason: "restore", confirmText: "RESTORE aud-1",
        preloaded: makePreload(w),
      }, noopHost);
      assert.equal(already.ok, false);
      assert.equal(already.message, "この監査ログはすでに復元済みです。");
      assert.equal(w.stats.reads.length, 1, "already-restored check uses the combined single SELECT");
    } finally {
      restore();
      w.sqlite.close();
    }
  }

  // 4. Fail-closed actor preload: mismatched id, non-admin role, inherited prototype, or throwing getter falls back to D1 role read.
  const getterActor = { id: "admin-1" };
  Object.defineProperty(getterActor, "role", {
    enumerable: true,
    get() { return "admin"; },
  });
  const inheritedActor = Object.assign(Object.create({ role: "admin" }), { id: "admin-1" });
  const throwingActorProxy = new Proxy({}, {
    get() { throw new Error("hostile actor proxy"); },
  });
  for (const [label, badActor] of [
    ["undefined actor", undefined],
    ["mismatched id", { id: "other-admin", role: "admin" }],
    ["non-admin role", { id: "admin-1", role: "moderator" }],
    ["getter role", getterActor],
    ["inherited role", inheritedActor],
    ["throwing proxy", throwingActorProxy],
  ]) {
    const w = world();
    const restore = freeze();
    try {
      seedAnnouncementRestore(w);
      w.sqlite.prepare(`UPDATE "user" SET role = 'user' WHERE id = 'admin-1'`).run();
      const res = await restoreAuditLog(w.db, {
        auditId: "aud-1", userId: "admin-1", reason: "restore", confirmText: "RESTORE aud-1",
        preloaded: makePreload(w, badActor),
      }, noopHost);
      assert.equal(res.ok, false, label);
      assert.equal(res.message, "site admin のみ監査ログを復元できます。", label);
      assert.equal(w.stats.reads.length, 1, `${label}: must execute authoritative D1 role read`);
      assert.equal(w.stats.batches, 0, `${label}: must reject before D1 batch`);
    } finally {
      restore();
      w.sqlite.close();
    }
  }
});
