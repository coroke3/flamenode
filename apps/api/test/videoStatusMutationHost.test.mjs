import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { AuditMutationError, asBatchRunnable } from "@flamenode/server-core/audit/mutate";
import { loadManageVideoStatusSnapshot, planManageVideoStatusCommitAssertion } from "@flamenode/server-core/video/manageStatusAccess";
import { planVideoVisibilityTransition } from "@flamenode/server-core/visibility/videoTransition";
import { STATIC_REBUILD_BULK_UPSERT_ROWS } from "@flamenode/server-core/staticRebuild/enqueue";
import { createVideoVisibilityTransitionHost } from "../src/visibility/videoTransitionHost.ts";
import * as schema from "@flamenode/db/schema";
import { createSqlite } from "./support/personalHarness.mjs";
import { seed } from "./support/manageSeed.mjs";
import { createVideoStatusD1 } from "./support/videoStatusD1.mjs";
import {
  createVideoVisibilityStatusMutationHost,
  executeHonoVideoVisibilityStatusMutation,
} from "../src/visibility/videoStatusMutationHost.ts";

test("Hono status mutation adapter keeps audit preloads and never wakes either queue", async () => {
  let received;
  const context = {
    env: {},
    get(key) {
      if (key === "auditSettings") return { enabled: true, retentionDays: 90 };
      if (key === "actorSnapshotJsonById") return { admin: '{"role":"admin"}' };
      throw new Error(`unexpected context read: ${key}`);
    },
  };
  const host = createVideoVisibilityStatusMutationHost(context, {
    mutateWithAudit: async (db, input) => {
      received = { db, input };
      return ["audit-1"];
    },
    createTraceId: () => "trace-test",
  });
  const db = { marker: "request-db" };
  await host.mutate(db, {
    preMutationAssertions: ["trusted-first-batch-authz"],
    callerQueryCount: 3,
    mutationStatements: ["mutation"],
    expectedMutationChanges: [1],
    audits: [{ table_name: "videos", target_id: "v-1", operation: "UPDATE" }],
    notificationWakeSource: "admin_video_status",
    staticRebuildWakeSource: "admin_video_status",
  });

  assert.equal(received.db, db);
  assert.equal(received.input.callerQueryCount, 3);
  assert.deepEqual(received.input.preMutationAssertions, ["trusted-first-batch-authz"],
    "adapter forwards the server-owned authorization guard to mutateWithAudit");
  assert.deepEqual(received.input.mutationStatements, ["mutation"]);
  assert.deepEqual(received.input.expectedMutationChanges, [1]);
  assert.equal(received.input.preloaded.settings.enabled, true);
  assert.deepEqual(received.input.preloaded.actorSnapshotJsonById, {
    admin: '{"role":"admin"}',
  });
  assert.equal(Object.hasOwn(received.input, "notificationWakeSource"), false);
  assert.equal(Object.hasOwn(received.input, "staticRebuildWakeSource"), false);
  assert.equal(host.createTraceId(), "trace-test");
});

test("Hono status mutation adapter recognizes visibility fence failures only", () => {
  const context = { env: {}, get() { return {}; } };
  const host = createVideoVisibilityStatusMutationHost(context, {
    mutateWithAudit: async () => [],
  });
  assert.equal(host.isVisibilityPrecommitFailure(new Error("public_visibility_manifest_missing")), true);
  assert.equal(host.isVisibilityPrecommitFailure(new Error("database unavailable")), false);
});


test("Hono executor composes the shared status core with the durable-outbox zero-wake policy", async () => {
  let mutationInput;
  const context = {
    env: {},
    get(key) {
      if (key === "auditSettings") return { enabled: true, retentionDays: 90 };
      if (key === "actorSnapshotJsonById") return { admin: '{"role":"admin"}' };
      throw new Error(`unexpected context read: ${key}`);
    },
  };
  const host = createVideoVisibilityStatusMutationHost(context, {
    mutateWithAudit: async (_db, input) => {
      mutationInput = input;
      return [];
    },
    createTraceId: () => "trace-composed",
  });
  const result = await executeHonoVideoVisibilityStatusMutation({
    db: { marker: "request-db" },
    videoId: "v-1",
    requestedStatus: "private",
    reason: "review",
    logTag: "admin-video-status",
    preMutationAssertions: ["frozen-current-event-authz"],
    transition: {
      mutationStatements: ["video-update"],
      expectedMutationChanges: [1],
      audits: [{ table_name: "videos", target_id: "v-1", operation: "UPDATE" }],
      notificationBatch: { statements: ["notification-outbox"], expectedChanges: [1] },
      queueBatch: { statements: ["static-rebuild-outbox"] },
      visibilityChanged: true,
      fenceToken: null,
      depublicizedFromPublic: true,
      publicCacheKeys: [],
      exportEventIds: [],
    },
  }, host);

  assert.deepEqual(result, {
    ok: true,
    message: "ステータスを更新しました。",
    pendingPublicReflection: true,
  });
  assert.deepEqual(mutationInput.preMutationAssertions, ["frozen-current-event-authz"],
    "the executor preserves the trusted assertion for the Hono audit transaction");
  assert.deepEqual(mutationInput.mutationStatements, ["video-update", "notification-outbox"]);
  assert.deepEqual(mutationInput.expectedMutationChanges, [1, 1]);
  assert.equal(Object.hasOwn(mutationInput, "notificationWakeSource"), false);
  assert.equal(Object.hasOwn(mutationInput, "staticRebuildWakeSource"), false);
  assert.equal(mutationInput.preloaded.settings.enabled, true);
  assert.equal(Object.hasOwn(mutationInput, "callerQueryCount"), false,
    "legacy caller keeps the existing conservative reservation");
});



test("Hono status execution actually rolls back first-batch authz after a revoked X grant", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    sqlite.exec(`INSERT INTO system_settings
      (id,operation_mode,disabled_features_json,cost_guard_exception_until,cost_guard_exception_features_json)
      VALUES ('default','normal',NULL,NULL,NULL)
      ON CONFLICT(id) DO UPDATE SET operation_mode='normal',disabled_features_json=NULL,
        cost_guard_exception_until=NULL,cost_guard_exception_features_json=NULL`);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const actor = { id: "u_mgr", role: "user" };
    const snapshot = await loadManageVideoStatusSnapshot(db, actor, "evA", "v1");
    assert.equal(snapshot.ok, true, "legitimate reviewer had a complete trusted preload");
    assert.deepEqual(snapshot.rebuildEventIds, ["evA"]);

    let auditedBatchCalls = 0;
    const host = createVideoVisibilityStatusMutationHost({
      env: {},
      get(key) {
        if (key === "auditSettings") return { enabled: true, retentionDays: 90 };
        if (key === "actorSnapshotJsonById") return { u_mgr: '{"role":"user"}' };
        throw new Error("unexpected context key: " + key);
      },
    }, {
      createTraceId: () => "trace-guard-wiring",
      // This callback executes the real transactional SQLite/D1 batch with
      // production asBatchRunnable conversions, not the full audit logger.
      // The fixture includes explicit audit/outbox INSERTs as mutation DML.
      mutateWithAudit: async (requestDb, payload) => {
        auditedBatchCalls++;
        assert.equal(payload.preMutationAssertions?.length, 1,
          "trusted authorization must be the first statement inside the batch");
        assert.equal(payload.mutationStatements.length, 3,
          "status, audit and notification outbox must share the batch");
        assert.equal(payload.audits.length, 1);
        await requestDb.batch([
          ...payload.preMutationAssertions,
          ...payload.mutationStatements,
        ].map(stmt => asBatchRunnable(requestDb, stmt)));
        return ["guard-wiring-audit"];
      },
    });
    const logs = [];
    host.log = (level, tag, details) => logs.push([level, tag, details]);
    const transition = {
      mutationStatements: [
        db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
        db.run(sql`INSERT INTO audit_logs
          (id,table_name,target_id,operation,actor_user_id,created_at)
          VALUES ('status-wiring-audit','videos','v1','UPDATE','u_mgr',1000)`),
      ],
      expectedMutationChanges: [1, 1],
      audits: [{ table_name: "videos", target_id: "v1",
        operation: "UPDATE", actor_user_id: "u_mgr" }],
      notificationBatch: {
        statements: [db.run(sql`INSERT INTO notification_outbox
          (id,type,payload_json,status,created_at)
          VALUES ('status-wiring-outbox','video_posted','{}','pending',1000)`)],
        expectedChanges: [1],
      },
      queueBatch: { statements: [], expectedChanges: [] },
      fenceToken: null,
      depublicizedFromPublic: false,
      visibilityChanged: true,
      publicCacheKeys: [],
      exportEventIds: [],
    };
    const execute = () => executeHonoVideoVisibilityStatusMutation({
      db, videoId: "v1", requestedStatus: "public",
      reason: "review", logTag: "status-guard-wiring",
      preMutationAssertions: [
        planManageVideoStatusCommitAssertion(
          db, actor, "evA", "v1", "tok-mgr", "manage_video_status",
          snapshot.rebuildEventIds),
      ],
      transition,
    }, host);

    // A concurrent writer revokes the formerly valid approved X AFTER
    // preload but BEFORE the video status transaction.
    sqlite.exec("UPDATE x_users SET approval_status='rejected' WHERE id='mgr_x'");
    const deniedStart = d1.stats.statements;
    const denied = await execute();
    assert.equal(denied.ok, false, "revoked reviewer cannot update through Hono executor");
    assert.equal(denied.errorCode, "status_unverified");
    assert.equal(denied.retryable, false, "revoked grant cannot be retried without reauthorization");
    assert.equal(d1.stats.statements - deniedStart, 1,
      "first batch assertion rejects before all three mutation statements");
    assert.equal(d1.stats.batches, 1);
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'")
      .get().visibility_status, "pending");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE id='status-wiring-audit'")
      .get().n, 0, "the audit INSERT is rolled back");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id='status-wiring-outbox'")
      .get().n, 0, "the notification outbox INSERT is rolled back");
    assert.equal(auditedBatchCalls, 1);

    // Restoring the previously trusted X privilege makes the exact same
    // frozen preflight and status/audit/outbox transaction valid again.
    sqlite.exec("UPDATE x_users SET approval_status='approved' WHERE id='mgr_x'");
    const allowedStart = d1.stats.statements;
    const allowed = await execute();
    assert.equal(allowed.ok, true);
    assert.equal(d1.stats.statements - allowedStart, 4,
      "one trusted guard and three DML writes, no additional D1 pre-read");
    assert.equal(d1.stats.batches, 2);
    assert.equal(auditedBatchCalls, 2);
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'")
      .get().visibility_status, "public");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE id='status-wiring-audit'")
      .get().n, 1);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id='status-wiring-outbox'")
      .get().n, 1);
    assert.ok(d1.stats.maxBinds <= 100, "first-batch guard and DML remain D1-bind-bounded");
    assert.deepEqual(logs, [[
      "warn", "[status-guard-wiring] guarded status mutation unverified",
      { traceId: "trace-guard-wiring", error_code: "status_guard_or_mutation_failed" },
    ]], "revoked guard emits only a redacted, non-retryable error code");
  } finally {
    sqlite.close();
  }
});

test("Hono status real mutateWithAudit keeps revoked reviewer writes and audit completely atomic", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    sqlite.exec(`INSERT INTO system_settings
      (id,operation_mode,disabled_features_json,cost_guard_exception_until,cost_guard_exception_features_json)
      VALUES ('default','normal',NULL,NULL,NULL)
      ON CONFLICT(id) DO UPDATE SET operation_mode='normal',disabled_features_json=NULL,
        cost_guard_exception_until=NULL,cost_guard_exception_features_json=NULL`);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const actor = { id: "u_mgr", role: "user" };
    const snapshot = await loadManageVideoStatusSnapshot(db, actor, "evA", "v1");
    assert.equal(snapshot.ok, true);
    assert.deepEqual(snapshot.rebuildEventIds, ["evA"]);

    // These snapshots are canonical five-field values from the trusted
    // user/settings guard, not the user's body or a partial test shortcut.
    const actorSnapshot = {
      discord_id: "d_mgr", discord_name: "Name mgr", x_user_id: null,
      x_name: null, icon_url: null,
    };
    const auditSettings = {
      normal_retention_days: 30, restorable_retention_days: 180,
      long_audit_retention_days: 365, max_payload_bytes: 120_000,
      compact_after_days: 30,
    };
    const host = createVideoVisibilityStatusMutationHost({
      env: {},
      get(key) {
        if (key === "auditSettings") return auditSettings;
        if (key === "actorSnapshotJsonById") {
          return { u_mgr: JSON.stringify(actorSnapshot) };
        }
        throw new Error("unexpected audit context key: " + key);
      },
    }, { createTraceId: () => "trace-real-audit-status" });
    const logs = [];
    host.log = (level, tag, details) => logs.push([level, tag, details]);

    const transition = {
      mutationStatements: [
        db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
      ],
      expectedMutationChanges: [1],
      audits: [{
        table_name: "videos", target_id: "v1", operation: "UPDATE",
        before: { id: "v1", visibility_status: "pending" },
        after: { id: "v1", visibility_status: "public" },
        actor_user_id: "u_mgr", reason: "review", context: "manage_video_status",
        retention_class: "normal", restore_strategy: "none",
      }],
      notificationBatch: {
        statements: [db.run(sql`INSERT INTO notification_outbox
          (id,type,payload_json,status,created_at)
          VALUES ('real-audit-status-outbox','video_posted','{}','pending',1000)`)],
        expectedChanges: [1],
      },
      queueBatch: { statements: [], expectedChanges: [] },
      fenceToken: null, depublicizedFromPublic: false,
      visibilityChanged: true, publicCacheKeys: [], exportEventIds: [],
    };
    const execute = (callerQueryCount) => executeHonoVideoVisibilityStatusMutation({
      db, videoId: "v1", requestedStatus: "public",
      reason: "review", logTag: "real-audit-status", callerQueryCount,
      preMutationAssertions: [
        planManageVideoStatusCommitAssertion(db, actor, "evA", "v1",
          "tok-mgr", "manage_video_status", snapshot.rebuildEventIds),
      ],
      transition,
    }, host);

    // The existing exact seven-query batch plus an actual caller count of 44
    // exceeds the invocation's 50-query budget. Keep the real audit planner
    // authoritative; no D1 statement or batch may execute on this refusal.
    const overStart = { statements: d1.stats.statements, batches: d1.stats.batches };
    const over = await execute(44);
    assert.equal(over.ok, false);
    assert.equal(over.errorCode, "status_unverified");
    assert.equal(over.retryable, false);
    assert.equal(d1.stats.statements, overStart.statements);
    assert.equal(d1.stats.batches, overStart.batches);
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'")
      .get().visibility_status, "pending");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE table_name='videos' AND target_id='v1'").get().n, 0);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id='real-audit-status-outbox'").get().n, 0);

    // Revocation after a legitimate read-only preload, before the audited
    // commit. This uses the REAL mutateWithAudit, not an injected writer.
    sqlite.exec("UPDATE x_users SET approval_status='rejected' WHERE id='mgr_x'");
    const beforeDeny = d1.stats.statements;
    const denied = await execute();
    assert.equal(denied.ok, false, "no stale grant can authorize status");
    assert.equal(denied.errorCode, "status_unverified");
    assert.equal(denied.retryable, false);
    assert.equal(d1.stats.statements - beforeDeny, 1,
      "valid canonical audit preloads avoid extra D1 reads; guard fails first");
    assert.equal(d1.stats.batches, 1, "one atomic aborted audited batch");
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'")
      .get().visibility_status, "pending");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE table_name='videos' AND target_id='v1'")
      .get().n, 0, "real audit logger cannot persist a denied action");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id='real-audit-status-outbox'")
      .get().n, 0, "no notification survives a denied action");

    sqlite.exec("UPDATE x_users SET approval_status='approved' WHERE id='mgr_x'");
    const beforeAllow = d1.stats.statements;
    const allowed = await execute(43); // 43 prior + seven in this batch = exact limit
    assert.equal(allowed.ok, true);
    assert.equal(d1.stats.statements - beforeAllow, 7,
      "guard + update/CAS assertion + notification/CAS assertion + audit insert/assertion");
    assert.equal(d1.stats.batches, 2);
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'")
      .get().visibility_status, "public");
    const audit = sqlite.prepare(`SELECT before_json,after_json,changed_keys_json,actor_snapshot_json,reason,context
      FROM audit_logs WHERE table_name='videos' AND target_id='v1'`).get();
    assert.ok(audit, "production mutateWithAudit persisted one strict audit row");
    assert.deepEqual(JSON.parse(audit.before_json), { id: "v1", visibility_status: "pending" });
    assert.deepEqual(JSON.parse(audit.after_json), { id: "v1", visibility_status: "public" });
    assert.deepEqual(JSON.parse(audit.changed_keys_json), ["visibility_status"]);
    assert.deepEqual(JSON.parse(audit.actor_snapshot_json), actorSnapshot);
    assert.equal(audit.reason, "review");
    assert.equal(audit.context, "manage_video_status");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE table_name='videos' AND target_id='v1'")
      .get().n, 1);
    assert.equal(sqlite.prepare("SELECT status FROM notification_outbox WHERE id='real-audit-status-outbox'")
      .get().status, "pending");
    assert.ok(d1.stats.maxBinds <= 100,
      "production audit chunks and trusted guard stay below D1 bind cap");
    assert.ok(logs.every(([_level, _tag, details]) =>
      !Object.values(details).some(value => /token|password|secret/i.test(String(value)))),
      "structured logs cannot expose credentials");
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: full quiet-status planner, real audited D1 queue and stale grant are atomic", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    sqlite.exec(`INSERT INTO system_settings
      (id,operation_mode,disabled_features_json,cost_guard_exception_until,cost_guard_exception_features_json)
      VALUES ('default','normal',NULL,NULL,NULL)
      ON CONFLICT(id) DO UPDATE SET operation_mode='normal',disabled_features_json=NULL,
        cost_guard_exception_until=NULL,cost_guard_exception_features_json=NULL`);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const actor = { id: "u_mgr", role: "user" };
    const preloadStart = d1.stats.statements;
    const snapshot = await loadManageVideoStatusSnapshot(db, actor, "evA", "v1");
    assert.equal(snapshot.ok, true);
    assert.equal(d1.stats.statements - preloadStart, 2,
      "manager grant and exact video+full linked-ID snapshot use exactly two D1 reads");
    assert.deepEqual(snapshot.rebuildEventIds, ["evA"]);

    const visibilityHost = createVideoVisibilityTransitionHost({
      env: { NEXT_PUBLIC_SITE_URL: "https://flamenode.example.test" },
    });
    const planStart = d1.stats.statements;
    const transition = await planVideoVisibilityTransition(db, {
      video: snapshot.video,
      nextStatus: "private",
      actorUserId: actor.id,
      context: "manage_video_status",
      reason: "private review",
      eventIds: snapshot.rebuildEventIds,
      notificationEventId: "evA",
    }, visibilityHost);
    assert.equal(d1.stats.statements - planStart, 0,
      "quiet pending-to-private status builds the real queue without a fourth read");
    assert.equal(transition.validationError, undefined);
    assert.equal(transition.fenceToken, null,
      "pending-to-private must not precommit a public R2 visibility fence");
    assert.equal(transition.notificationBatch.statements.length, 0,
      "private changes do not notify recipients");
    assert.equal(transition.audits.length, 1);
    assert.ok(transition.queueBatch.acceptedTargetCount >= 10,
      "the real planner retains global, event and video targets");
    assert.ok(transition.queueBatch.acceptedTargetCount <= STATIC_REBUILD_BULK_UPSERT_ROWS,
      "this fixture stays within one bounded JSON1 UPSERT chunk");
    assert.equal(transition.queueBatch.statements.length, 2,
      "one bounded bulk UPSERT plus one atomic public-build generation invalidation");
    assert.deepEqual(transition.queueBatch.expectedChanges,
      [transition.queueBatch.acceptedTargetCount, 1],
      "the UPSERT accounts for every deduped target and the generation update changes one row");

    const actorSnapshot = {
      discord_id: "d_mgr", discord_name: "Name mgr",
      x_user_id: null, x_name: null, icon_url: null,
    };
    const host = createVideoVisibilityStatusMutationHost({
      env: { NEXT_PUBLIC_SITE_URL: "https://flamenode.example.test" },
      get(key) {
        if (key === "auditSettings") {
          return {
            normal_retention_days: 30, restorable_retention_days: 180,
            long_audit_retention_days: 365, max_payload_bytes: 120_000,
            compact_after_days: 30,
          };
        }
        if (key === "actorSnapshotJsonById") {
          return { u_mgr: JSON.stringify(actorSnapshot) };
        }
        throw new Error("unexpected context key: " + key);
      },
    }, { createTraceId: () => "trace-quiet-planned-status" });
    const logs = [];
    host.log = (level, tag, details) => logs.push([level, tag, details]);
    const execute = () => executeHonoVideoVisibilityStatusMutation({
      db, videoId: "v1", requestedStatus: "private",
      reason: "private review", logTag: "quiet-planned-status",
      preMutationAssertions: [
        planManageVideoStatusCommitAssertion(
          db, actor, "evA", "v1", "tok-mgr", "manage_video_status",
          snapshot.rebuildEventIds),
      ],
      transition,
    }, host);

    // Real planner and real production audit are now joined through a Hono
    // adapter. Revoke between reads and the first atomic D1 statement.
    sqlite.exec("UPDATE x_users SET approval_status='rejected' WHERE id='mgr_x'");
    const deniedStart = d1.stats.statements;
    const denied = await execute();
    assert.equal(denied.ok, false);
    assert.equal(denied.errorCode, "status_unverified");
    assert.equal(denied.retryable, false);
    assert.equal(d1.stats.statements - deniedStart, 1,
      "revoked privilege rejects at the first D1 statement before the real queue UPSERT");
    assert.equal(d1.stats.batches, 1);
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'")
      .get().visibility_status, "pending");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE table_name='videos' AND target_id='v1'")
      .get().n, 0);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM static_rebuild_queue").get().n, 0,
      "all real static-rebuild targets must roll back when the grant expires");

    sqlite.exec("UPDATE x_users SET approval_status='approved' WHERE id='mgr_x'");
    const allowedStart = d1.stats.statements;
    const allowed = await execute();
    assert.equal(allowed.ok, true);
    assert.equal(allowed.pendingPublicReflection, true,
      "one committed static-rebuild UPSERT signals eventual public reflection");
    assert.equal(d1.stats.statements - allowedStart, 9,
      "one guard + video UPDATE/assert + queue UPSERT/assert + public-build generation UPDATE/assert + audit INSERT/assert");
    assert.equal(d1.stats.batches, 2, "only one atomic attempt per invocation");
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'")
      .get().visibility_status, "private");
    const audit = sqlite.prepare(`SELECT before_json,after_json,changed_keys_json,actor_snapshot_json,
      reason,context FROM audit_logs WHERE table_name='videos' AND target_id='v1'`).get();
    assert.ok(audit, "real strict production audit must be present");
    assert.equal(JSON.parse(audit.before_json).visibility_status, "pending");
    assert.equal(JSON.parse(audit.after_json).visibility_status, "private");
    assert.ok(JSON.parse(audit.changed_keys_json).includes("visibility_status"));
    assert.deepEqual(JSON.parse(audit.actor_snapshot_json), actorSnapshot);
    assert.equal(audit.reason, "private review");
    assert.equal(audit.context, "manage_video_status");
    const targets = sqlite.prepare(`SELECT target_type,target_id,status
      FROM static_rebuild_queue ORDER BY target_type,target_id`).all();
    assert.equal(targets.length, transition.queueBatch.acceptedTargetCount,
      "all deduped real planner queue targets are durable");
    assert.ok(targets.every(t => t.status === "pending"));
    assert.ok(targets.some(t => t.target_type === "video" && t.target_id === "v1"));
    assert.ok(d1.stats.maxBinds <= 100);
    assert.ok(logs.every(([_level, _tag, details]) =>
      !Object.values(details).some(v => /tok-mgr|secret/i.test(String(v)))),
      "no user session token or provider error may be logged");
  } finally {
    sqlite.close();
  }
});

test("Hono status mutation host rereads visibility from the migrated SQLite D1 schema", async () => {
  const sqlite = createSqlite();
  try {
    sqlite.prepare(`
      INSERT INTO videos (
        id, submitted_by_user_id, creator_display_name, title,
        visibility_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("video-reread", "missing-user", "Creator", "Video", "public", 1000, 1000);

    const db = drizzle(createVideoStatusD1(sqlite), { schema });
    const host = createVideoVisibilityStatusMutationHost(
      { env: {}, get: () => ({}) },
      { mutateWithAudit: async () => [] },
    );

    assert.equal(await host.rereadStatus(db, "video-reread"), "public");
    sqlite.prepare("UPDATE videos SET visibility_status = ? WHERE id = ?")
      .run("private", "video-reread");
    assert.equal(await host.rereadStatus(db, "video-reread"), "private");
    assert.equal(await host.rereadStatus(db, "missing-video"), undefined);
  } finally {
    sqlite.close();
  }
});

test("Hono R2 compensation confirmation requires a real ETag and no blocked video", async () => {
  const original = {
    entity_type: "video", entity_id: "video-one",
    fence_token: "vf-own", blocked_at: 100, reason: "blocked",
  };
  const foreign = { ...original, fence_token: "vf-other" };
  const unrelated = { ...original, entity_id: "video-other" };
  let entities = [original, unrelated];
  let mode = "persisted";
  const bucket = {
    get: async (key) => {
      assert.equal(key, "visibility/blocked-entities.v1.json");
      if (mode === "missing") return null;
      if (mode === "error") throw new Error("R2 manifest GET failed");
      const body = JSON.stringify({
        schema_version: 1, revision: 2, generated_at: 100, entities,
      });
      return {
        etag: mode === "etag-missing" ? undefined : "etag-current",
        size: Buffer.byteLength(body),
        text: async () => body,
      };
    },
  };
  const host = createVideoVisibilityStatusMutationHost({
    env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
    get: () => ({}),
  }, { mutateWithAudit: async () => [] });

  assert.equal(await host.confirmCompensation("video-one"), false,
    "our own video block still exists after a silently failed R2 CAS retry");
  entities = [foreign, unrelated];
  assert.equal(await host.confirmCompensation("video-one"), false,
    "a different writer's block also forbids claiming the video is public");
  entities = [unrelated];
  assert.equal(await host.confirmCompensation("video-one"), true,
    "a persisted R2 snapshot without the target block certifies cleanup");
  mode = "etag-missing";
  await assert.rejects(host.confirmCompensation("video-one"), {
    message: "public_visibility_manifest_precondition_failed",
  }, "malformed existing-object ETag must fail closed");
  mode = "missing";
  assert.equal(await host.confirmCompensation("video-one"), false,
    "missing R2 manifest is not evidence of a confirmed rollback");
  mode = "error";
  await assert.rejects(host.confirmCompensation("video-one"), {
    message: "public_visibility_manifest_read_failed",
  },
    "R2 readback outage must reach shared executor's fail-closed path");
});

test("real Hono R2 compensator silently exhausts CAS yet manifest readback rejects false success", async () => {
  const sqlite = createSqlite();
  const savedWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    sqlite.prepare(`
      INSERT INTO videos (
        id, submitted_by_user_id, creator_display_name, title,
        visibility_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("video-r2-stuck", "missing-user", "Creator", "Video", "public", 1000, 1000);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const initial = {
      schema_version: 1, revision: 1, generated_at: 1000,
      entities: [{
        entity_type: "video", entity_id: "video-r2-stuck",
        fence_token: "vf-r2-stuck", blocked_at: 1000, reason: "status_update",
      }],
    };
    const raw = JSON.stringify(initial);
    let putCalls = 0;
    const bucket = {
      get: async (key) => {
        assert.equal(key, "visibility/blocked-entities.v1.json");
        return {
          size: Buffer.byteLength(raw),
          etag: "etag-still-fenced",
          text: async () => raw,
        };
      },
      put: async (key, _body, options) => {
        assert.equal(key, "visibility/blocked-entities.v1.json");
        assert.deepEqual(options.onlyIf, { etagMatches: "etag-still-fenced" });
        putCalls += 1;
        return null; // all R2 CAS writes lose; persisted fence stays.
      },
    };
    const host = createVideoVisibilityStatusMutationHost({
      env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
      get: () => ({}),
    }, { mutateWithAudit: async () => [] });

    // This is the actual production compensator, not a stubbed callback.
    // It exhausts both its own 3 tries and the shared R2 writer's 3 tries
    // per attempt, logs the failure, but still resolves without throwing.
    await host.compensate(db, {
      videoId: "video-r2-stuck",
      fenceToken: "vf-r2-stuck",
      traceId: "trace-r2-stuck",
      allowNonPublicRollback: false,
    });
    assert.equal(putCalls, 9, "three compensator attempts x three R2 CAS retries");
    assert.equal(await host.confirmCompensation("video-r2-stuck"), false,
      "successful Promise<void> from compensator does not certify unfenced R2");
    assert.equal(await host.rereadStatus(db, "video-r2-stuck"), "public",
      "D1 can read public even while R2 still blocks this video");
    assert.equal(warnings.some((line) =>
      line.some((entry) => String(entry).includes('"stuck_fence_candidate":true'))), true);
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    console.warn = savedWarn;
    sqlite.close();
  }
});

test("Hono full status executor fails closed after successful R2 precommit and silently exhausted rollback", async () => {
  const sqlite = createSqlite();
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args);
  try {
    sqlite.prepare(`
      INSERT INTO videos (
        id, submitted_by_user_id, creator_display_name, title,
        visibility_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("video-failed-rollback", "missing-user", "Creator", "Video", "public", 1000, 1000);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    let stored = {
      schema_version: 1, revision: 1, generated_at: 1000, entities: [],
    };
    let etag = "etag-initial";
    let precommitWrites = 0;
    let rejectedRollbackWrites = 0;
    let mutationCalls = 0;
    let rereadCalls = 0;
    const bucket = {
      get: async (key) => {
        assert.equal(key, "visibility/blocked-entities.v1.json");
        const body = JSON.stringify(stored);
        return { size: Buffer.byteLength(body), etag, text: async () => body };
      },
      put: async (key, body, options) => {
        assert.equal(key, "visibility/blocked-entities.v1.json");
        const next = JSON.parse(body);
        if (next.entities.some((entity) =>
          entity.entity_type === "video" && entity.entity_id === "video-failed-rollback")) {
          assert.equal(precommitWrites++, 0, "the visibility fence precommit must happen exactly once");
          assert.deepEqual(options.onlyIf, { etagMatches: "etag-initial" });
          stored = next;
          etag = "etag-after-precommit";
          return { etag };
        }
        assert.deepEqual(options.onlyIf, { etagMatches: "etag-after-precommit" });
        rejectedRollbackWrites += 1;
        return null; // Conditional R2 writes lose; prior precommit remains durable.
      },
    };
    const diagnostics = [];
    const host = createVideoVisibilityStatusMutationHost({
      env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
      get: (key) => {
        if (key === "auditSettings") return { enabled: true, retentionDays: 90 };
        if (key === "actorSnapshotJsonById") return { admin: '{"role":"admin"}' };
        throw new Error("unexpected context read: " + key);
      },
    }, {
      createTraceId: () => "trace-complete",
      mutateWithAudit: async () => {
        mutationCalls += 1;
        throw new Error("D1 transport timeout Authorization:Bearer private-token");
      },
    });
    const realReread = host.rereadStatus;
    host.rereadStatus = async (requestDb, videoId) => {
      rereadCalls += 1;
      return realReread(requestDb, videoId);
    };
    host.log = (level, tag, details) => diagnostics.push([level, tag, details]);

    const result = await executeHonoVideoVisibilityStatusMutation({
      db,
      videoId: "video-failed-rollback",
      requestedStatus: "private",
      preMutationAssertions: ["trusted-guard"],
      transition: {
        mutationStatements: ["video-update"],
        expectedMutationChanges: [1],
        audits: [{ table_name: "videos", target_id: "video-failed-rollback", operation: "UPDATE" }],
        notificationBatch: { statements: [], expectedChanges: [] },
        queueBatch: { statements: [], expectedChanges: [] },
        visibilityChanged: true,
        fenceToken: "vf-executor-owned",
        depublicizedFromPublic: true,
        publicCacheKeys: [],
        exportEventIds: [],
      },
      reason: "moderation",
      logTag: "admin-video-status",
    }, host);
    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified",
      traceId: "trace-complete",
      retryable: false,
    });
    assert.equal(precommitWrites, 1, "R2 precommit persisted before the D1 failure");
    assert.equal(mutationCalls, 1, "one audited mutation was attempted, no retry");
    assert.equal(rejectedRollbackWrites, 9, "real nested R2 CAS retries all failed");
    assert.equal(rereadCalls, 0, "no D1 idempotent success or extra D1 query after unknown R2 rollback");
    assert.equal(stored.entities.length, 1);
    assert.equal(stored.entities[0].fence_token, "vf-executor-owned",
      "an unreleased visibility fence must never be reported as public");
    assert.equal(await realReread(db, "video-failed-rollback"), "public",
      "the observed D1 value alone is not sufficient proof of public visibility");
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
    assert.deepEqual(diagnostics, [[
      "warn", "[admin-video-status] visibility compensation failed",
      { traceId: "trace-complete", error_code: "visibility_compensation_failed" },
    ]]);
    assert.equal(warnings.some((entries) =>
      entries.some((entry) => String(entry).includes('"stuck_fence_candidate":true'))), true);
    assert.doesNotMatch(JSON.stringify({ result, diagnostics }), /Bearer|private-token|D1 transport timeout/);
  } finally {
    console.warn = originalWarn;
    sqlite.close();
  }
});

test("Hono guarded executor completes verified R2 rollback without status reread on D1 batch failure", async () => {
  const sqlite = createSqlite();
  try {
    sqlite.prepare(`
      INSERT INTO videos (
        id, submitted_by_user_id, creator_display_name, title,
        visibility_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run("video-rollback-ok", "missing-user", "Creator", "Video", "public", 1000, 1000);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const unrelated = {
      entity_type: "video", entity_id: "video-foreign",
      fence_token: "vf-foreign", blocked_at: 1000, reason: "other",
    };
    let stored = {
      schema_version: 1, revision: 1, generated_at: 1000, entities: [unrelated],
    };
    let revision = 1;
    let writes = 0;
    const bucket = {
      get: async () => {
        const body = JSON.stringify(stored);
        return {
          size: Buffer.byteLength(body), etag: "etag-" + revision,
          text: async () => body,
        };
      },
      put: async (_key, body, options) => {
        assert.deepEqual(options.onlyIf, { etagMatches: "etag-" + revision });
        const candidate = JSON.parse(body);
        const ownsFence = candidate.entities.some((entry) =>
          entry.entity_type === "video" && entry.entity_id === "video-rollback-ok");
        assert.equal(ownsFence, writes === 0,
          "first put precommits, second put removes exactly the target block");
        writes += 1;
        revision += 1;
        stored = candidate;
        return { etag: "etag-" + revision };
      },
    };
    let mutationCalls = 0;
    let rereadCalls = 0;
    const logs = [];
    const host = createVideoVisibilityStatusMutationHost({
      env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
      get: (key) => {
        if (key === "auditSettings") return { enabled: true, retentionDays: 90 };
        if (key === "actorSnapshotJsonById") return { admin: '{"role":"admin"}' };
        throw new Error("unexpected context read: " + key);
      },
    }, {
      createTraceId: () => "trace-rollback-success",
      mutateWithAudit: async () => {
        mutationCalls += 1;
        throw new AuditMutationError("forced D1 CAS mismatch");
      },
    });
    const realReread = host.rereadStatus;
    host.rereadStatus = async (requestDb, videoId) => {
      rereadCalls += 1;
      return realReread(requestDb, videoId);
    };
    host.log = (level, tag, details) => logs.push([level, tag, details]);

    const result = await executeHonoVideoVisibilityStatusMutation({
      db,
      videoId: "video-rollback-ok",
      requestedStatus: "private",
      preMutationAssertions: ["trusted-guard"],
      transition: {
        mutationStatements: ["video-update"],
        expectedMutationChanges: [1],
        audits: [{ table_name: "videos", target_id: "video-rollback-ok", operation: "UPDATE" }],
        notificationBatch: { statements: [], expectedChanges: [] },
        queueBatch: { statements: [], expectedChanges: [] },
        visibilityChanged: true,
        fenceToken: "vf-rollback-owned",
        depublicizedFromPublic: true,
        publicCacheKeys: [],
        exportEventIds: [],
      },
      reason: null,
      logTag: "admin-video-status",
    }, host);
    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified",
      traceId: "trace-rollback-success",
      retryable: false,
    }, "guarded Hono failure remains fail-closed even after verified R2 cleanup");
    assert.equal(writes, 2);
    assert.equal(mutationCalls, 1);
    assert.equal(rereadCalls, 0);
    assert.deepEqual(stored.entities, [unrelated], "foreign manifest entries remain untouched");
    assert.equal(await host.confirmCompensation("video-rollback-ok"), true);
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
    assert.deepEqual(logs, [[
      "warn", "[admin-video-status] guarded status mutation unverified",
      { traceId: "trace-rollback-success", error_code: "status_guard_or_mutation_failed" },
    ]], "verified rollback emits only the guarded unverified diagnostic");
  } finally {
    sqlite.close();
  }
});

test("MIG-0603 explicit query budget rejects before R2 and keeps the admitted audit receipt", async () => {
  const canonicalActor = JSON.stringify({
    discord_id: null, discord_name: null, x_user_id: null, x_name: null, icon_url: null,
  });
  for (const validSettings of [false, true]) {
    for (const validActor of [false, true]) {
      for (const linkedX of [false, true]) {
        // Two DML + two changes assertions + first guard + audit insert/assertion.
        const planned = 7 + Number(!validSettings) + Number(!validActor) + Number(linkedX);
        for (const overBudget of [false, true]) {
          // A guarded fenced path reserves the two compensation reads.
          const count = 48 - planned + Number(overBudget);
          const settings = validSettings ? {
            normal_retention_days: 30, restorable_retention_days: 180,
            long_audit_retention_days: 365, max_payload_bytes: 120000, compact_after_days: 30,
          } : { normal_retention_days: 30 };
          const actorMap = { admin: validActor ? canonicalActor : "{}" };
          const audit = { actor_user_id: "admin", actor_x_user_id: linkedX ? "x" : null };
          const events = [];
          const reads = [];
          let received;
          const host = createVideoVisibilityStatusMutationHost({
            env: {},
            get(key) {
              reads.push(key);
              if (key === "auditSettings") return settings;
              if (key === "actorSnapshotJsonById") return actorMap;
              throw new Error("unexpected context read");
            },
          }, {
            createTraceId: () => "trace-preflight",
            mutateWithAudit: async (_db, payload) => {
              events.push("mutate");
              received = payload;
              return [];
            },
          });
          host.preCommit = async () => {
            events.push("precommit");
            // The original mutable descriptors must not change the credit or
            // actor identity after the effect-free budget check.
            settings.normal_retention_days = -1;
            actorMap.admin = "{}";
            audit.actor_user_id = "other";
            audit.actor_x_user_id = "other-x";
          };
          host.compensate = async () => { events.push("compensate"); };
          host.confirmCompensation = async () => { events.push("confirm"); return true; };
          host.rereadStatus = async () => { events.push("reread"); return "private"; };
          const result = await executeHonoVideoVisibilityStatusMutation({
            db: {}, videoId: "v-1", requestedStatus: "private",
            reason: null, logTag: "budget", callerQueryCount: count,
            preMutationAssertions: ["guard"],
            transition: {
              mutationStatements: ["update"],
              expectedMutationChanges: [1],
              audits: [audit],
              notificationBatch: { statements: ["notice"], expectedChanges: [1] },
              queueBatch: { statements: [] },
              fenceToken: "fence", depublicizedFromPublic: true,
            },
          }, host);
          assert.deepEqual(reads, ["auditSettings", "actorSnapshotJsonById"]);
          if (overBudget) {
            assert.equal(result.ok, false);
            assert.equal(result.errorCode, "status_unverified");
            assert.equal(result.retryable, false);
            assert.deepEqual(events, []);
            assert.equal(received, undefined);
          } else {
            assert.equal(result.ok, true);
            assert.deepEqual(events, ["precommit", "mutate"]);
            assert.equal(received.callerQueryCount, count);
            assert.equal(received.audits[0].actor_user_id, "admin");
            assert.equal(received.audits[0].actor_x_user_id, linkedX ? "x" : null);
            assert.equal(received.preloaded.settings?.normal_retention_days, validSettings ? 30 : undefined);
            assert.equal(received.preloaded.actorSnapshotJsonById.admin, validActor ? canonicalActor : undefined);
            assert.equal(Object.hasOwn(received, "notificationWakeSource"), false);
            assert.equal(Object.hasOwn(received, "staticRebuildWakeSource"), false);
          }
        }
      }
    }
  }
});

test("MIG-0603 explicit Hono budget reserves late-failure recovery without inflating caller count", async () => {
  for (const fenced of [false, true]) {
    for (const mode of ["plain", "guarded", "compound", "both"]) {
      const guarded = mode === "guarded" || mode === "both";
      const compound = mode === "compound" || mode === "both";
      const recovery = Number(fenced) * 2 + Number(!guarded && !compound);
      const planned = 4 + Number(guarded) + Number(compound) * 2;
      for (const over of [false, true]) {
        const count = 50 - planned - recovery + Number(over);
        const events = [];
        const context = { env: {}, get(key) {
          if (key === "auditSettings") return {
            normal_retention_days: 30, restorable_retention_days: 180,
            long_audit_retention_days: 365, max_payload_bytes: 120000, compact_after_days: 30,
          };
          if (key === "actorSnapshotJsonById") return { admin: JSON.stringify({
            discord_id: null, discord_name: null, x_user_id: null, x_name: null, icon_url: null,
          }) };
          throw new Error("unexpected context key");
        }};
        const host = createVideoVisibilityStatusMutationHost(context, {
          createTraceId: () => "trace-recovery",
          mutateWithAudit: async (_db, payload) => {
            events.push("mutate");
            assert.equal(payload.callerQueryCount, count, "reserve must not replace actual count");
            throw new AuditMutationError("late batch failure");
          },
        });
        host.preCommit = async () => { events.push("precommit"); };
        host.compensate = async () => { events.push("compensate"); };
        host.confirmCompensation = async () => { events.push("confirm"); return true; };
        host.rereadStatus = async () => { events.push("reread"); return "pending"; };
        host.log = () => {};
        const result = await executeHonoVideoVisibilityStatusMutation({
          db: {}, videoId: "v-1", requestedStatus: "private",
          reason: null, logTag: "recovery", callerQueryCount: count,
          preMutationAssertions: guarded ? ["guard"] : [],
          extraStatements: compound ? ["case-update"] : [],
          extraExpected: compound ? [1] : [],
          transition: {
            mutationStatements: ["update"], expectedMutationChanges: [1],
            audits: [{ actor_user_id: "admin" }],
            notificationBatch: { statements: [], expectedChanges: [] },
            queueBatch: { statements: [] },
            fenceToken: fenced ? "fence" : null, depublicizedFromPublic: true,
          },
        }, host);
        const expected = !guarded || over ? [] : [
          ...(fenced ? ["precommit"] : []), "mutate",
          ...(fenced ? ["compensate", "confirm"] : []),
        ];
        assert.deepEqual(events, expected);
        assert.equal(result.ok, false);
        assert.equal(result.errorCode, "status_unverified");
        assert.equal(result.retryable, false);
      }
    }
  }
});

test("Hono status writes reject missing or empty commit-time authorization assertions with zero R2/D1 effects", async () => {
  for (const invalidAssertions of [undefined, [], [null], [undefined]]) {
    const events = [];
    const logs = [];
    const host = createVideoVisibilityStatusMutationHost({
      env: {
        BUCKET: {
          get: async () => { events.push("r2.get"); return null; },
          put: async () => { events.push("r2.put"); return { etag: "e1" }; },
        },
      },
      get(key) {
        events.push("context:" + key);
        if (key === "auditSettings") return { enabled: true, retentionDays: 90 };
        if (key === "actorSnapshotJsonById") return { admin: '{"role":"admin"}' };
        throw new Error("unexpected context read: " + key);
      },
    }, {
      createTraceId: () => "trace-missing-guard",
      mutateWithAudit: async () => {
        events.push("mutateWithAudit");
        return ["audit-should-not-run"];
      },
    });
    host.preCommit = async () => { events.push("preCommit"); };
    host.compensate = async () => { events.push("compensate"); };
    host.confirmCompensation = async () => { events.push("confirmCompensation"); return true; };
    host.rereadStatus = async () => { events.push("rereadStatus"); return "public"; };
    host.log = (level, tag, details) => logs.push([level, tag, details]);

    const result = await executeHonoVideoVisibilityStatusMutation({
      db: {},
      videoId: "v-1",
      requestedStatus: "private",
      reason: "moderation",
      logTag: "admin-video-status",
      ...(invalidAssertions === undefined ? {} : { preMutationAssertions: invalidAssertions }),
      transition: {
        targetVideoId: "v-1",
        targetStatus: "private",
        mutationStatements: ["video-update"],
        expectedMutationChanges: [1],
        audits: [{ table_name: "videos", target_id: "v-1", operation: "UPDATE" }],
        notificationBatch: { statements: ["notice"], expectedChanges: [1] },
        queueBatch: { statements: ["rebuild"] },
        visibilityChanged: true,
        fenceToken: "vf-1",
        depublicizedFromPublic: true,
        publicCacheKeys: [],
        exportEventIds: [],
      },
    }, host);

    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified",
      traceId: "trace-missing-guard",
      retryable: false,
    });
    assert.deepEqual(events, [], "missing/empty commit assertion must cause zero R2, D1, or context effects");
    assert.deepEqual(logs, [[
      "warn",
      "[admin-video-status] missing commit-time authorization assertion",
      { traceId: "trace-missing-guard", error_code: "status_authorization_assertion_missing" },
    ]]);

    await assert.rejects(
      async () => host.mutate({}, {
        preMutationAssertions: invalidAssertions,
        mutationStatements: ["video-update"],
        expectedMutationChanges: [1],
        audits: [{ table_name: "videos", target_id: "v-1", operation: "UPDATE" }],
      }),
      /status_authorization_assertion_missing/,
      "direct host.mutate also refuses missing/empty commit assertions",
    );
    assert.throws(
      () => host.prepareMutation({}, {
        preMutationAssertions: invalidAssertions,
        mutationStatements: ["video-update"],
        expectedMutationChanges: [1],
        audits: [{ table_name: "videos", target_id: "v-1", operation: "UPDATE" }],
      }, { fenced: true, statusRereadPossible: false }),
      /status_authorization_assertion_missing/,
      "direct host.prepareMutation also refuses missing/empty commit assertions",
    );
    assert.deepEqual(events, [], "defense-in-depth host checks never invoke mutateWithAudit");
  }
});

test("Hono status mutation rejects mismatched targetVideoId or targetStatus before any R2 or D1 effect", async () => {
  for (const mismatch of [
    { videoId: "v-other", requestedStatus: "private" },
    { videoId: "v-1", requestedStatus: "voided" },
  ]) {
    const events = [];
    const host = createVideoVisibilityStatusMutationHost({
      env: {},
      get() {
        events.push("context");
        return undefined;
      },
    }, {
      createTraceId: () => "trace-plan-mismatch",
      mutateWithAudit: async () => {
        events.push("mutate");
        return [];
      },
    });
    host.preCommit = async () => { events.push("preCommit"); };
    host.compensate = async () => { events.push("compensate"); };
    host.rereadStatus = async () => { events.push("reread"); return "public"; };

    const result = await executeHonoVideoVisibilityStatusMutation({
      db: {},
      videoId: mismatch.videoId,
      requestedStatus: mismatch.requestedStatus,
      reason: "mismatch",
      logTag: "admin-video-status",
      preMutationAssertions: ["trusted-guard"],
      transition: {
        targetVideoId: "v-1",
        targetStatus: "private",
        mutationStatements: ["video-update"],
        expectedMutationChanges: [1],
        audits: [{ table_name: "videos", target_id: "v-1", operation: "UPDATE" }],
        notificationBatch: { statements: [], expectedChanges: [] },
        queueBatch: { statements: [] },
        visibilityChanged: true,
        fenceToken: "vf-1",
        depublicizedFromPublic: true,
        publicCacheKeys: [],
        exportEventIds: [],
      },
    }, host);

    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified",
      traceId: "trace-plan-mismatch",
      retryable: false,
    });
    assert.deepEqual(events, [], "mismatched transition plan must never touch R2 or D1");
  }
});
