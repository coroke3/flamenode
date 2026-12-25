import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import {
  XIdLinkReviewRequestIdSchema,
  XIdLinkApproveBodySchema,
  XIdLinkRejectBodySchema,
  XIdLinkReviewResultSchema,
} from "../../../packages/contracts/src/xidLinkRequest.ts";

test("SA-090/091: URL id preserves CURRENT FormData trim and missing-id denial", () => {
  for (const value of ["  req-01 ", "\treq-02\n", "申請-3"]) {
    const form = new FormData();
    form.set("request_id", value);
    const current = String(form.get("request_id") ?? "").trim();
    assert.equal(XIdLinkReviewRequestIdSchema.parse(value), current);
  }
  assert.equal(XIdLinkReviewRequestIdSchema.safeParse("").success, false);
  assert.equal(XIdLinkReviewRequestIdSchema.safeParse(" \n ").success, false);
  assert.equal(XIdLinkReviewRequestIdSchema.safeParse(null).success, false);
  assert.equal(XIdLinkReviewRequestIdSchema.safeParse(123).success, false);
});

test("SA-090: approval accepts only an empty JSON object; path is authoritative", () => {
  assert.deepEqual(XIdLinkApproveBodySchema.parse({}), {});
  for (const input of [null, [], "", { request_id: "spoof" }, { reason: "unexpected" }]) {
    assert.equal(XIdLinkApproveBodySchema.safeParse(input).success, false);
  }
});

test("SA-091: reject reason is optional, trimmed then truncated at 500 characters", () => {
  assert.deepEqual(XIdLinkRejectBodySchema.parse({}), { reason: "" });
  assert.deepEqual(XIdLinkRejectBodySchema.parse({ reason: "  insufficient proof \n" }),
    { reason: "insufficient proof" });
  for (const text of ["\t" + "a".repeat(504) + "  ", "　理由".repeat(260) + "  "]) {
    const form = new FormData();
    form.set("reason", text);
    const current = String(form.get("reason") ?? "").trim().slice(0, 500);
    assert.equal(XIdLinkRejectBodySchema.parse({ reason: text }).reason, current);
  }
});

test("SA-091: reject body fails closed on invalid types and unsolicited mutation keys", () => {
  for (const input of [null, [], { reason: null }, { reason: 5 },
    { reason: "", request_id: "spoof" }, { actor_x_user_id: "attacker" }]) {
    assert.equal(XIdLinkRejectBodySchema.safeParse(input).success, false);
  }
});

test("SA-090/091: result DTO is closed and carries only CURRENT result fields", () => {
  assert.deepEqual(XIdLinkReviewResultSchema.parse({ ok: true, message: "却下しました。" }),
    { ok: true, message: "却下しました。" });
  assert.deepEqual(XIdLinkReviewResultSchema.parse({ ok: false }), { ok: false });
  assert.equal(XIdLinkReviewResultSchema.safeParse({ ok: "true" }).success, false);
  assert.equal(XIdLinkReviewResultSchema.safeParse({ ok: true, actor_x_user_id: "spoof" }).success, false);
});

import { drizzle } from "drizzle-orm/d1";
import { executeXIdLinkApproval, executeXIdSlotBindContinuation, prepareXIdLinkApprovalMutation } from "@flamenode/server-core/xid/linkRequestReview";
import { createSqlite, insert } from "./support/personalHarness.mjs";
import { atomicD1, seedChapterWorld } from "./support/chapterSeed.mjs";
import {
  authorizeXIdLinkRequestReview,
  createXIdLinkApprovalRoutes,
  createXIdLinkApprovalCandidateRoutes,
  createXIdLinkApprovalHostRoutes,
  createXIdLinkApprovalSnapshotHostRoutes,
  createXIdLinkRejectionRoutes,
  createXIdLinkRejectionHostRoutes,
  createXIdLinkRejectionCombinedGuard,
  xidLinkRequestReviewAuthorizationMiddleware,
} from "../src/routes/xid/linkRequests.ts";
import { app as mountedApiApp } from "../src/app.ts";
import { xidWriteStack } from "../src/routes/xid/index.ts";

test("SA-090/091 T08: review authorization allows admin and explicitly authorized approved-X staff only", async () => {
  const sqlite = createSqlite();
  seedChapterWorld(sqlite);
  insert(sqlite, "event_staff", {
    id: "s_xid_reviewer",
    event_id: "ev2",
    x_user_id: "x_staff",
    display_name: "X ID reviewer",
    permission_preset: "xid_reviewer",
  });
  const d1 = atomicD1(sqlite);
  const db = drizzle(d1);

  const admin = await authorizeXIdLinkRequestReview(db, {
    id: "u_admin", role: "admin", active_x_user_id: "x_admin",
  });
  assert.deepEqual(admin, { allowed: true, actorXUserId: null });

  const authorizedStaff = await authorizeXIdLinkRequestReview(db, {
    id: "u_staff", role: "user", active_x_user_id: "x_staff",
  });
  assert.deepEqual(authorizedStaff, { allowed: true, actorXUserId: "x_staff" });

  // The approved X that granted permission need not be the user's selected
  // Active X. The fixture has two approved links; selected x_m1 is not the
  // granting x_staff. Keep CURRENT audit actor attribution separately reviewed.
  const differentSelectedX = await authorizeXIdLinkRequestReview(db, {
    id: "u_multi", role: "user", active_x_user_id: "x_m1",
  });
  assert.deepEqual(differentSelectedX, { allowed: true, actorXUserId: "x_staff" });
  assert.notEqual(differentSelectedX.actorXUserId, "x_m1");

  const unauthorizedStaff = await authorizeXIdLinkRequestReview(db, {
    id: "u_other", role: "user", active_x_user_id: "x_other",
  });
  assert.deepEqual(unauthorizedStaff, {
    allowed: false,
    actorXUserId: null,
    message: "X ID 申請を処理する権限がありません。",
  });

  assert.equal(d1.stats.batches, 0, "authorization must not write or batch any D1 statements");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM x_identity_requests").get().count, 0);
  sqlite.close();
});


test("SA-090/091 SEC: review DB failures deny 503 without logging provider SQL or credentials", async () => {
  const secret = "token=private-review-secret";
  const badDb = new Proxy({}, {
    get(_target, property) {
      if (property === "select") {
        throw new Error("SELECT * FROM private_accounts " + secret);
      }
      return undefined;
    },
  });
  let downstreamCalls = 0;
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("user", { id: "u_staff", role: "user", active_x_user_id: "x_staff" });
    c.set("db", badDb);
    await next();
  });
  app.use("*", xidLinkRequestReviewAuthorizationMiddleware);
  app.get("/review", (c) => {
    downstreamCalls++;
    return c.json({ ok: true });
  });
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const response = await app.request("/review");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      ok: false, message: "時間をおいて再試行してください。",
    });
    assert.equal(downstreamCalls, 0, "a broken authorization query must not call the handler");
    assert.deepEqual(logged, [["[xid] review authorization failed"]]);
    assert.doesNotMatch(JSON.stringify(logged), /private-review-secret|private_accounts|SELECT|token=/);
  } finally {
    console.error = originalError;
  }
});

test("SA-090/091 SEC: throwing authorization diagnostic sink preserves controlled 503", async () => {
  const canary = "SYNTHETIC_REVIEW_PROVIDER_CANARY";
  let authorizationCalls = 0;
  const badDb = new Proxy({}, {
    get(_target, property) {
      if (property === "select") {
        authorizationCalls++;
        throw new Error("SELECT * FROM private_accounts " + canary);
      }
      return undefined;
    },
  });
  let downstreamCalls = 0;
  let unhandledErrors = 0;
  let actorAtExit;
  const app = new Hono();
  app.onError((_error, c) => {
    unhandledErrors++;
    return c.json({ ok: false, message: "unexpected_error" }, 500);
  });
  app.use("*", async (c, next) => {
    c.set("user", { id: "u_staff", role: "user", active_x_user_id: "x_staff" });
    c.set("db", badDb);
    await next();
    actorAtExit = c.get("xidLinkRequestActorXUserId");
  });
  app.use("*", xidLinkRequestReviewAuthorizationMiddleware);
  app.get("/review", (c) => {
    downstreamCalls++;
    return c.json({ ok: true });
  });
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => {
    logged.push(args);
    throw new Error("SYNTHETIC_DIAGNOSTIC_SINK_CANARY");
  };
  try {
    const response = await app.request("/review");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      ok: false, message: "時間をおいて再試行してください。",
    });
    assert.ok(authorizationCalls > 0, "provider fault must be exercised");
    assert.equal(downstreamCalls, 0);
    assert.equal(unhandledErrors, 0);
    assert.equal(actorAtExit, undefined);
    assert.deepEqual(logged, [["[xid] review authorization failed"]]);
  } finally {
    console.error = originalError;
  }
});

test("SA-090/091 SEC: downstream failures remain separate from authorization failures", async () => {
  const app = new Hono();
  app.onError((_error, c) => c.json({ ok: false, error: "mutation_failed" }, 502));
  app.use("*", async (c, next) => {
    c.set("user", { id: "u_admin", role: "admin", active_x_user_id: null });
    await next();
  });
  app.use("*", xidLinkRequestReviewAuthorizationMiddleware);
  app.get("/review", () => { throw new Error("mutation failure after permission was granted"); });
  const response = await app.request("/review");
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { ok: false, error: "mutation_failed" });
});

test("SA-090/091 T08 middleware carries the exact authorizing X identity and denies unauthorized staff", async () => {
  const sqlite = createSqlite();
  seedChapterWorld(sqlite);
  insert(sqlite, "event_staff", {
    id: "s_xid_reviewer",
    event_id: "ev2",
    x_user_id: "x_staff",
    display_name: "X ID reviewer",
    permission_preset: "xid_reviewer",
  });
  const d1 = atomicD1(sqlite);
  const db = drizzle(d1);

  async function requestAs(user) {
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("db", db);
      c.set("user", user);
      await next();
    });
    app.use("*", xidLinkRequestReviewAuthorizationMiddleware);
    app.get("/review", (c) => c.json({
      actorXUserId: c.get("xidLinkRequestActorXUserId"),
    }));
    return app.request("/review");
  }

  const admin = await requestAs({ id: "u_admin", role: "admin", active_x_user_id: "x_admin" });
  assert.equal(admin.status, 200);
  assert.deepEqual(await admin.json(), { actorXUserId: null });

  const reviewer = await requestAs({ id: "u_staff", role: "user", active_x_user_id: "x_staff" });
  assert.equal(reviewer.status, 200);
  assert.deepEqual(await reviewer.json(), { actorXUserId: "x_staff" });

  // The selected Active X is not always the identity that grants this permission.
  // Middleware must carry the resolver's granting X into the audit context.
  const differentSelectedX = await requestAs({
    id: "u_multi", role: "user", active_x_user_id: "x_m1",
  });
  assert.equal(differentSelectedX.status, 200);
  assert.deepEqual(await differentSelectedX.json(), { actorXUserId: "x_staff" });

  const denied = await requestAs({ id: "u_other", role: "user", active_x_user_id: "x_other" });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), {
    ok: false,
    message: "X ID 申請を処理する権限がありません。",
  });

  assert.equal(d1.stats.batches, 0, "authorization middleware must not mutate D1");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM x_identity_requests").get().count, 0);
  sqlite.close();
});

import { notificationOutbox } from "@flamenode/db/schema";
import { mutateWithAudit } from "@flamenode/server-core/audit/mutate";
import { createXIdLinkApprovalNotificationPorts, createXIdLinkApprovalSnapshotPorts, createXIdLinkRejectionNotificationPorts, createXIdLinkRejectionSnapshotPorts, createXIdLinkReviewAuthorityQuery, executeXIdLinkRejection, planXIdLinkRejection, resolveXIdLinkRequestAuthorizationCandidate, resolveXIdLinkReviewAuthorityReceipt } from "@flamenode/server-core/xid/linkRequestReview";

// Exercise the actual shared plan and atomic audit implementation against the
// migrated schema. These are deliberately synthetic outbox envelopes: payload
// rendering, transport authorization, and Queue delivery have separate gates.
test("SA-091 atomic rejection preserves committed outbox and rolls back CAS or late failures", async () => {
  const cases = [
    { name: "no notifications", routes: [], commit: true, actorX: null },
    { name: "both notifications", routes: ["dm", "channel"], commit: true, actorX: "x_staff" },
    { name: "duplicate DM is idempotent", routes: ["dm", "channel"], duplicate: true, commit: true, actorX: "x_staff" },
    { name: "concurrent approval", routes: ["dm", "channel"], race: "approved", commit: false, actorX: "x_staff" },
    { name: "missing request", routes: ["dm", "channel"], race: "missing", commit: false, actorX: "x_staff" },
    { name: "late channel insert failure", routes: ["dm", "channel"], fault: "channel", commit: false, actorX: "x_staff" },
    { name: "late strict audit failure", routes: ["dm", "channel"], fault: "audit", commit: false, actorX: "x_staff" },
    { name: "audit insert silently skipped", routes: ["dm", "channel"], fault: "audit-assertion", commit: false, actorX: "x_staff" },
  ];
  for (const scenario of cases) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      sqlite.exec("UPDATE system_settings SET audit_max_payload_bytes = 90000 WHERE id = 'default'");
      insert(sqlite, "x_identity_requests", {
        id: "reject-fixture", request_type: "new_link",
        requested_by_auth_user_id: "u_other", requested_x_id: "candidate",
        status: "pending", requested_at: 10, updated_at: 10,
      });
      insert(sqlite, "x_identity_requests", {
        id: "unrelated-fixture", request_type: "new_link",
        requested_by_auth_user_id: "u_other", requested_x_id: "unrelated",
        status: "pending", requested_at: 11, updated_at: 11,
      });
      const readRequest = () => sqlite.prepare("SELECT * FROM x_identity_requests WHERE id = 'reject-fixture'").get();
      const readOutbox = () => sqlite.prepare("SELECT id, delivery_route, dedupe_key, payload_json FROM notification_outbox ORDER BY id").all();
      const readAudits = () => sqlite.prepare("SELECT * FROM audit_logs WHERE table_name = 'x_identity_requests' ORDER BY id").all();
      const request = { ...readRequest() };
      const d1 = atomicD1(sqlite);
      const db = drizzle(d1);
      const actorUserId = scenario.actorX === null ? "u_admin" : "u_staff";
      const envelope = (route, id = route + "-fixture") => ({
        id, recipient_user_id: route === "dm" ? "u_other" : actorUserId,
        type: route === "dm" ? "x_id_rejected" : "discord_webhook",
        payload_json: JSON.stringify({ fixture: route }),
        delivery_route: route, status: "pending", created_at: 20,
        dedupe_key: "reject-fixture:" + route,
      });
      if (scenario.duplicate) insert(sqlite, "notification_outbox", envelope("dm", "original-dm"));
      const plan = planXIdLinkRejection(db, {
        request, actorUserId, actorXUserId: scenario.actorX,
        reason: "manual decision", now: 20,
        notificationStatements: scenario.routes.map((route) =>
          db.insert(notificationOutbox).values(envelope(route)).onConflictDoNothing()),
      });
      if (scenario.race === "approved") {
        sqlite.exec("UPDATE x_identity_requests SET status='approved', updated_at=30 WHERE id='reject-fixture'");
      } else if (scenario.race === "missing") {
        sqlite.exec("DELETE FROM x_identity_requests WHERE id='reject-fixture'");
      }
      // Observe the exact injected trigger even when the transaction rolls back.
      // A generic rejection before the intended late fault must not pass.
      const faultHits = [];
      sqlite.function("fixture_fault_hit", (stage) => { faultHits.push(stage); return 0; });
      if (scenario.fault === "channel") {
        sqlite.exec("CREATE TRIGGER fail_channel BEFORE INSERT ON notification_outbox WHEN NEW.delivery_route='channel' BEGIN SELECT fixture_fault_hit('channel'); SELECT RAISE(ABORT, 'fixture channel failure'); END");
      } else if (scenario.fault === "audit") {
        sqlite.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs WHEN NEW.table_name='x_identity_requests' BEGIN SELECT fixture_fault_hit('audit'); SELECT RAISE(ABORT, 'fixture audit failure'); END");
      } else if (scenario.fault === "audit-assertion") {
        // The INSERT itself succeeds with zero rows; the audit count assertion
        // must fail closed and undo the earlier request and outbox mutations.
        sqlite.exec("CREATE TRIGGER skip_audit BEFORE INSERT ON audit_logs WHEN NEW.table_name='x_identity_requests' BEGIN SELECT fixture_fault_hit('audit-assertion'); SELECT RAISE(IGNORE); END");
      }
      const beforeRequest = readRequest();
      const beforeOutbox = readOutbox();
      const beforeAudits = readAudits();
      const beforeUnrelated = sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='unrelated-fixture'").get();
      if (scenario.commit) {
        const ids = await mutateWithAudit(db, plan);
        assert.equal(ids.length, 1, scenario.name);
        const after = readRequest();
        assert.equal(after.status, "rejected", scenario.name);
        assert.equal(after.updated_at, 20, scenario.name);
        assert.equal(after.decided_at, 20, scenario.name);
        assert.equal(after.decided_by_auth_user_id, actorUserId, scenario.name);
        assert.equal(after.decision_reason, "manual decision", scenario.name);
        assert.equal(after.slot_bind_status, request.slot_bind_status, scenario.name);
        const rows = readOutbox();
        assert.equal(rows.length, scenario.routes.length, scenario.name);
        for (const route of scenario.routes) {
          const row = rows.find((item) => item.delivery_route === route);
          assert.equal(row?.id, route === "dm" && scenario.duplicate ? "original-dm" : route + "-fixture", scenario.name);
          assert.equal(row?.dedupe_key, "reject-fixture:" + route, scenario.name);
          assert.deepEqual(JSON.parse(row.payload_json), { fixture: route }, scenario.name);
        }
        const audits = readAudits();
        assert.equal(audits.length, 1, scenario.name);
        const audit = audits[0];
        assert.equal(audit.id, ids[0], scenario.name);
        assert.equal(audit.actor_user_id, actorUserId, scenario.name);
        assert.equal(audit.actor_x_user_id, scenario.actorX, scenario.name);
        assert.equal(audit.target_id, request.id, scenario.name);
        assert.equal(audit.operation, "UPDATE", scenario.name);
        assert.equal(audit.retention_class, "long_audit", scenario.name);
        assert.equal(audit.reason, "manual decision", scenario.name);
        assert.equal(JSON.parse(audit.before_json).status, "pending", scenario.name);
        assert.equal(JSON.parse(audit.after_json).status, "rejected", scenario.name);
        assert.equal(JSON.parse(audit.after_json).decided_by_auth_user_id, actorUserId, scenario.name);
        // A replay of the stale plan must not append another audit or outbox row.
        await assert.rejects(() => mutateWithAudit(db, plan), scenario.name);
        assert.deepEqual(readRequest(), after, scenario.name);
        assert.deepEqual(readOutbox(), rows, scenario.name);
        assert.deepEqual(readAudits(), audits, scenario.name);
        assert.equal(d1.stats.batches, 2, scenario.name);
      } else {
        await assert.rejects(() => mutateWithAudit(db, plan), scenario.name);
        assert.deepEqual(readRequest(), beforeRequest, scenario.name);
        assert.deepEqual(readOutbox(), beforeOutbox, scenario.name);
        assert.deepEqual(readAudits(), beforeAudits, scenario.name);
        assert.equal(d1.stats.batches, 1, scenario.name);
      }
      assert.deepEqual(faultHits, scenario.fault ? [scenario.fault] : [], scenario.name);
      assert.deepEqual(sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='unrelated-fixture'").get(), beforeUnrelated, scenario.name);
    } finally {
      sqlite.close();
    }
  }
});


// TARGET audit actor is authorization evidence, not necessarily the active X.
// This synthetic host exercises the real middleware, shared plan and atomic
// mutation against the migrated schema; it is not a mounted production endpoint.
test("SA-091 authorization evidence reaches persisted audit without trusting active X alone", async () => {
  const cases = [
    { name: "admin with active X", id: "u_admin", role: "admin", active: "x_admin", actor: null },
    { name: "admin without active X", id: "u_admin", role: "admin", active: null, actor: null },
    { name: "staff active X authorizes", id: "u_staff", role: "user", active: "x_staff", actor: "x_staff" },
    { name: "staff other linked X authorizes", id: "u_multi", role: "user", active: "x_m1", actor: "x_staff" },
    { name: "staff no active X", id: "u_multi", role: "user", active: null, actor: "x_staff" },
    { name: "multiple authorizing X prefer active", id: "u_multi", role: "user", active: "x_staff", both: true, actor: "x_staff" },
    { name: "multiple authorizing X deterministic fallback", id: "u_multi", role: "user", active: null, both: true, actor: "x_m1" },
    { name: "linked but unauthorized staff", id: "u_other", role: "user", active: "x_other", denied: 403 },
    { name: "foreign active X cannot authorize", id: "u_other", role: "user", active: "x_staff", denied: 403 },
    { name: "no linked X", id: "u_nox", role: "user", active: null, denied: 403 },
    { name: "anonymous", id: null, role: null, active: null, denied: 401 },
  ];
  for (const scenario of cases) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      sqlite.exec("UPDATE system_settings SET audit_max_payload_bytes = 90000 WHERE id = 'default'");
      insert(sqlite, "event_staff", {
        id: "s_xid_reviewer", event_id: "ev2", x_user_id: "x_staff",
        display_name: "X reviewer", permission_preset: "xid_reviewer",
      });
      if (scenario.both) {
        insert(sqlite, "event_staff", {
          id: "s_xid_reviewer_second", event_id: "ev2", x_user_id: "x_m1",
          display_name: "Second X reviewer", permission_preset: "xid_reviewer",
        });
      }
      // For normal receipts mirror the selected X in the stored session fixture.
      // The foreign-active case deliberately supplies only a synthetic session
      // mismatch; it must not create an approved account link or any authority.
      if (scenario.id && !scenario.denied) {
        sqlite.prepare("UPDATE user SET active_x_user_id = ? WHERE id = ?").run(scenario.active, scenario.id);
      }
      insert(sqlite, "x_identity_requests", {
        id: "actor-fixture", request_type: "new_link",
        requested_by_auth_user_id: "u_other", requested_x_id: "candidate",
        status: "pending", requested_at: 10, updated_at: 10,
      });
      const readRequest = () => sqlite.prepare("SELECT * FROM x_identity_requests WHERE id = 'actor-fixture'").get();
      const before = readRequest();
      const d1 = atomicD1(sqlite);
      const db = drizzle(d1);
      const app = new Hono();
      let handlerCalls = 0;
      app.route("/", createXIdLinkRejectionRoutes(
        async (c, next) => {
          c.set("db", db);
          c.set("user", scenario.id ? {
            id: scenario.id, role: scenario.role, active_x_user_id: scenario.active,
          } : null);
          await next();
        },
        async (executionDb, input) => {
          handlerCalls++;
          assert.strictEqual(executionDb, db);
          assert.equal(input.requestId, "actor-fixture");
          assert.equal(input.reason, "actor fixture");
          return executeXIdLinkRejection(executionDb, {
            ...input, now: () => 20,
            buildDm: async () => null,
            loadChannel: async () => ({
              resolveActor: async () => null,
              build: async ({ actorUserId, dedupeKey }) => ({
                statement: executionDb.insert(notificationOutbox).values({
                  id: "actor-outbox", recipient_user_id: actorUserId,
                  type: "discord_webhook", payload_json: JSON.stringify({ operatorUserId: actorUserId }),
                  delivery_route: "channel", status: "pending", created_at: 20,
                  dedupe_key: dedupeKey,
                }).onConflictDoNothing(),
              }),
            }),
            loadWakeHost: async () => ({
              readEnv: () => ({ QUEUE_DISPATCH_ENABLED: "0" }),
              readWaitUntil: () => null, readKv: () => null,
            }),
          });
        },
      ));
      const response = await app.request("/link-requests/actor-fixture/reject", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "  actor fixture  " }),
      });
      assert.equal(response.headers.get("cache-control"), "private, no-store", scenario.name);
      const audits = sqlite.prepare("SELECT * FROM audit_logs WHERE table_name = 'x_identity_requests' AND target_id = 'actor-fixture'").all();
      const outbox = sqlite.prepare("SELECT recipient_user_id, payload_json FROM notification_outbox WHERE id = 'actor-outbox'").all();
      if (scenario.denied) {
        assert.equal(response.status, scenario.denied, scenario.name);
        assert.equal((await response.json()).ok, false, scenario.name);
        assert.equal(handlerCalls, 0, scenario.name);
        assert.equal(d1.stats.batches, 0, scenario.name);
        assert.deepEqual(readRequest(), before, scenario.name);
        assert.equal(audits.length, 0, scenario.name);
        assert.equal(outbox.length, 0, scenario.name);
      } else {
        assert.equal(response.status, 200, scenario.name);
        assert.deepEqual(await response.json(), { ok: true, message: "却下しました。" }, scenario.name);
        assert.equal(handlerCalls, 1, scenario.name);
        assert.equal(d1.stats.batches, 1, scenario.name);
        const after = readRequest();
        assert.equal(after.status, "rejected", scenario.name);
        assert.equal(after.decided_by_auth_user_id, scenario.id, scenario.name);
        assert.equal(after.slot_bind_status, before.slot_bind_status, scenario.name);
        assert.equal(audits.length, 1, scenario.name);
        assert.equal(audits[0].actor_user_id, scenario.id, scenario.name);
        assert.equal(audits[0].actor_x_user_id, scenario.actor, scenario.name);
        assert.equal(audits[0].operation, "UPDATE", scenario.name);
        assert.equal(audits[0].retention_class, "long_audit", scenario.name);
        assert.equal(JSON.parse(audits[0].before_json).status, "pending", scenario.name);
        assert.equal(JSON.parse(audits[0].after_json).status, "rejected", scenario.name);
        assert.equal(outbox.length, 1, scenario.name);
        assert.equal(outbox[0].recipient_user_id, scenario.id, scenario.name);
        assert.deepEqual(JSON.parse(outbox[0].payload_json), { operatorUserId: scenario.id }, scenario.name);
      }
    } finally {
      sqlite.close();
    }
  }
});

test("SA-091 unmounted transport enforces guard, body limits, path and closed input before execution", async () => {
  const app = new Hono();
  const db = {};
  let calls = 0;
  const seen = [];
  const canary = "SYNTHETIC_REJECTION_PROVIDER_SECRET";
  const diagnostic = console.error;
  const logs = [];
  app.route("/", createXIdLinkRejectionRoutes(
    async (c, next) => {
      if (c.req.header("x-fixture-deny") === "yes") {
        return c.json({ ok: false, message: "guard denied" }, 403);
      }
      c.set("db", db);
      c.set("user", { id: "u_admin", role: "admin", active_x_user_id: "ignored-active" });
      await next();
    },
    async (executionDb, input) => {
      calls++;
      assert.strictEqual(executionDb, db);
      seen.push(input);
      if (input.requestId === "provider-failure") throw new Error(canary);
      return { status: 409, body: { ok: false, message: "already processed" } };
    },
  ));
  const cases = [
    ["guard denied", "req", "{}", 403, { "x-fixture-deny": "yes" }],
    ["blank id", "%20", "{}", 400, {}],
    ["missing body", "req", undefined, 400, {}],
    ["invalid json", "req", "{", 400, {}],
    ["array", "req", "[]", 400, {}],
    ["invalid reason", "req", '{"reason":null}', 400, {}],
    ["spoofed actor", "req", '{"actor_x_user_id":"spoof"}', 400, {}],
    ["spoofed id", "req", '{"request_id":"spoof"}', 400, {}],
    ["declared oversize", "req", "{}", 413, { "Content-Length": "65537" }],
    ["actual oversize", "req", JSON.stringify({ reason: "a".repeat(65536) }), 413, { "Content-Length": "2" }],
  ];
  const post = (id, body, headers = {}) => app.request("/link-requests/" + id + "/reject", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body,
  });
  for (const [label, id, body, status, headers] of cases) {
    const response = await post(id, body, headers);
    assert.equal(response.status, status, label);
    assert.equal(response.headers.get("cache-control"), "private, no-store", label);
    assert.equal((await response.json()).ok, false, label);
    assert.equal(calls, 0, label);
  }
  const valid = await post("%20req%20", JSON.stringify({ reason: "  " + "a".repeat(510) + "  " }));
  assert.equal(valid.status, 409);
  assert.deepEqual(await valid.json(), { ok: false, message: "already processed" });
  assert.equal(valid.headers.get("cache-control"), "private, no-store");
  assert.equal(calls, 1);
  assert.equal(seen[0].requestId, "req");
  assert.equal(seen[0].reason, "a".repeat(500));
  assert.equal(seen[0].actorUserId, "u_admin");
  assert.equal(seen[0].actorXUserId, null);
  try {
    console.error = (...args) => { logs.push(args); throw new Error("diagnostic sink failed"); };
    const failed = await post("provider-failure", "{}");
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await failed.json(), { ok: false, message: "時間をおいて再試行してください。" });
    assert.equal(calls, 2);
    assert.deepEqual(logs, [["[xid] rejection execution failed"]]);
    assert.doesNotMatch(JSON.stringify(logs), new RegExp(canary));
  } finally {
    console.error = diagnostic;
  }
});

test("SA-090 unmounted transport enforces guard, body limits, path and closed input before execution", async () => {
  const app = new Hono();
  const db = {};
  let calls = 0;
  const seen = [];
  const canary = "SYNTHETIC_APPROVAL_PROVIDER_SECRET";
  const diagnostic = console.error;
  const logs = [];
  app.route("/", createXIdLinkApprovalRoutes(
    async (c, next) => {
      if (c.req.header("x-fixture-deny") === "yes") {
        return c.json({ ok: false, message: "guard denied" }, 403);
      }
      c.set("db", db);
      c.set("user", { id: "u_admin", role: "admin", active_x_user_id: "ignored-active" });
      await next();
    },
    async (executionDb, input) => {
      calls++;
      assert.strictEqual(executionDb, db);
      seen.push(input);
      if (input.requestId === "provider-failure") throw new Error(canary);
      return { status: 409, body: { ok: false, message: "already processed" } };
    },
  ));
  const cases = [
    ["guard denied", "req", "{}", 403, { "x-fixture-deny": "yes" }],
    ["blank id", "%20", "{}", 400, {}],
    ["missing body", "req", undefined, 400, {}],
    ["invalid json", "req", "{", 400, {}],
    ["array", "req", "[]", 400, {}],
    ["unexpected reason", "req", '{"reason":"unexpected"}', 400, {}],
    ["spoofed actor", "req", '{"actor_x_user_id":"spoof"}', 400, {}],
    ["spoofed id", "req", '{"request_id":"spoof"}', 400, {}],
    ["declared oversize", "req", "{}", 413, { "Content-Length": "65537" }],
    ["actual oversize", "req", JSON.stringify({ payload: "a".repeat(65536) }), 413, { "Content-Length": "2" }],
  ];
  const post = (id, body, headers = {}) => app.request("/link-requests/" + id + "/approve", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body,
  });
  for (const [label, id, body, status, headers] of cases) {
    const response = await post(id, body, headers);
    assert.equal(response.status, status, label);
    assert.equal(response.headers.get("cache-control"), "private, no-store", label);
    assert.equal((await response.json()).ok, false, label);
    assert.equal(calls, 0, label);
  }
  const valid = await post("%20req%20", JSON.stringify({}));
  assert.equal(valid.status, 409);
  assert.deepEqual(await valid.json(), { ok: false, message: "already processed" });
  assert.equal(valid.headers.get("cache-control"), "private, no-store");
  assert.equal(calls, 1);
  assert.equal(seen[0].requestId, "req");
  assert.equal(seen[0].actorUserId, "u_admin");
  assert.equal(seen[0].actorXUserId, null);
  try {
    console.error = (...args) => { logs.push(args); throw new Error("diagnostic sink failed"); };
    const failed = await post("provider-failure", "{}");
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await failed.json(), { ok: false, message: "時間をおいて再試行してください。" });
    assert.equal(calls, 2);
    assert.deepEqual(logs, [["[xid] approval execution failed"]]);
    assert.doesNotMatch(JSON.stringify(logs), new RegExp(canary));
  } finally {
    console.error = diagnostic;
  }
});

test("SA-090 approval candidate consumes the combined guard's one-use authority receipt", async () => {
  const cases = [
    { name: "administrator", user: "u_admin", status: 409, actor: null, calls: 1 },
    { name: "authorized staff with different selected X", user: "u_multi", status: 409, actor: "x_staff", calls: 1 },
    { name: "staff without review permission", user: "u_other", status: 403, calls: 0 },
    { name: "missing session", status: 401, calls: 0 },
  ];
  for (const scenario of cases) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      insert(sqlite, "event_staff", {
        id: "approval-candidate-reviewer", event_id: "ev2", x_user_id: "x_staff",
        display_name: "Approval candidate reviewer", permission_preset: "xid_reviewer",
      });
      if (scenario.user) insert(sqlite, "session", {
        sessionToken: "tok_approval_candidate", userId: scenario.user,
        expires: Date.now() + 3_600_000,
      });
      const d1 = atomicD1(sqlite);
      const auditCountBefore = sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs").get().count;
      const app = new Hono();
      const site = "https://app.flamenode.example";
      let calls = 0;
      const seen = [];
      app.route("/api/xid", createXIdLinkApprovalCandidateRoutes(
        createXIdLinkRejectionCombinedGuard(),
        async (db, input) => {
          calls++;
          assert.equal(typeof db.select, "function");
          seen.push(input);
          return { status: 409, body: { ok: false, message: "candidate only" } };
        },
      ));
      const response = await app.request(site + "/api/xid/link-requests/candidate-fixture/approve", {
        method: "POST",
        headers: {
          Origin: site,
          "Content-Type": "application/json",
          ...(scenario.user ? { Cookie: "__Secure-authjs.session-token=tok_approval_candidate" } : {}),
        },
        body: "{}",
      }, { DB: d1, NEXT_PUBLIC_SITE_URL: site });
      assert.equal(response.status, scenario.status, scenario.name);
      assert.equal(response.headers.get("cache-control"), "private, no-store", scenario.name);
      assert.equal((await response.json()).ok, false, scenario.name);
      assert.equal(calls, scenario.calls, scenario.name);
      if (scenario.calls) {
        assert.equal(seen.length, 1, scenario.name);
        assert.equal(seen[0].requestId, "candidate-fixture", scenario.name);
        assert.equal(seen[0].actorUserId, scenario.user, scenario.name);
        assert.equal(seen[0].actorXUserId, scenario.actor, scenario.name);
      }
      assert.equal(d1.stats.batches, 0, scenario.name);
      assert.equal(
        sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs").get().count,
        auditCountBefore,
        scenario.name + " must not add audit rows",
      );
    } finally {
      sqlite.close();
    }
  }
});


test("SA-090 U05x-B prepares and commits new-link approval, sibling cancellation, audit and rebuild atomically", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "x_identity_requests", {
      id: "approve-new", request_type: "new_link", requested_by_auth_user_id: "u_nox",
      requested_x_id: "NewX", status: "pending", requested_at: 10, updated_at: 10,
    });
    insert(sqlite, "x_identity_requests", {
      id: "approve-sibling", request_type: "new_link", requested_by_auth_user_id: "u_nox",
      requested_x_id: "newx", status: "pending", requested_at: 9, updated_at: 9,
    });
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const request = sqlite.prepare("SELECT * FROM x_identity_requests WHERE id = ?").get("approve-new");
    const prepared = await prepareXIdLinkApprovalMutation(db, {
      request,
      actorUserId: "u_admin",
      actorXUserId: null,
      now: 200,
      buildDm: async () => null,
      loadChannel: async () => ({ resolveActor: async () => null, build: async () => null }),
    });
    assert.equal(prepared.ok, true);
    if (!prepared.ok) throw new Error(prepared.message);
    assert.equal(prepared.submittedXUserId, "newx");
    assert.equal(prepared.bindTargetXUserId, "newx");
    assert.equal(prepared.notificationXUserId, "newx");
    assert.deepEqual(prepared.mutation.audits.map(row => row.table_name), [
      "x_users", "x_user_account_links", "user", "x_identity_requests", "x_identity_requests",
    ]);
    assert.ok(prepared.mutation.audits.every(row => row.actor_user_id === "u_admin" && row.actor_x_user_id === null));
    assert.equal(prepared.mutation.notificationWakeSource, undefined);
    assert.equal(prepared.mutation.staticRebuildWakeSource, "admin");
    assert.equal(d1.stats.batches, 0, "preparation must not execute writes");
    assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id = ?").get("approve-new").status, "pending");

    const loadWakeHost = async () => ({
      readEnv: () => null,
      readWaitUntil: () => null,
      readKv: () => null,
    });
    await mutateWithAudit(db, prepared.mutation, loadWakeHost);

    assert.equal(d1.stats.batches, 1);
    assert.equal(sqlite.prepare("SELECT approval_status FROM x_users WHERE id = ?").get("newx").approval_status, "approved");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM x_user_account_links WHERE auth_user_id = ? AND x_user_id = ?").get("u_nox", "newx").count, 1);
    assert.equal(sqlite.prepare("SELECT active_x_user_id FROM user WHERE id = ?").get("u_nox").active_x_user_id, "newx");
    assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id = ?").get("approve-new").status, "approved");
    assert.equal(sqlite.prepare("SELECT slot_bind_status FROM x_identity_requests WHERE id = ?").get("approve-new").slot_bind_status, "pending");
    assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id = ?").get("approve-sibling").status, "cancelled");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE actor_user_id = 'u_admin' AND context = 'x-identity-request'").get().count, 5);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM notification_outbox").get().count, 0);
    const targets = sqlite.prepare("SELECT target_type, target_id FROM static_rebuild_queue ORDER BY target_type, target_id").all()
      .map(row => row.target_type + ":" + row.target_id);
    assert.deepEqual(targets, ["member_suggestions:global", "user:newx", "users_index:global"]);
  } finally {
    sqlite.close();
  }
});

test("SA-090 U05x-B prepares alias approval against an approved canonical owner without creating a new X user", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "x_identity_requests", {
      id: "approve-alias", request_type: "alias", requested_by_auth_user_id: "u_owner",
      requested_x_id: "NewAlias", target_x_user_id: "x_owner",
      status: "pending", requested_at: 10, updated_at: 10,
    });
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const request = sqlite.prepare("SELECT * FROM x_identity_requests WHERE id = ?").get("approve-alias");
    const prepared = await prepareXIdLinkApprovalMutation(db, {
      request,
      actorUserId: "u_admin",
      actorXUserId: null,
      now: 201,
      buildDm: async () => null,
      loadChannel: async () => ({ resolveActor: async () => null, build: async () => null }),
    });
    assert.equal(prepared.ok, true);
    if (!prepared.ok) throw new Error(prepared.message);
    assert.equal(prepared.submittedXUserId, "newalias");
    assert.equal(prepared.bindTargetXUserId, "x_owner");
    assert.equal(prepared.notificationXUserId, "x_owner");
    assert.deepEqual(prepared.mutation.audits.map(row => row.table_name), ["x_user_aliases", "x_identity_requests"]);
    assert.equal(d1.stats.batches, 0);

    const loadWakeHost = async () => ({
      readEnv: () => null,
      readWaitUntil: () => null,
      readKv: () => null,
    });
    await mutateWithAudit(db, prepared.mutation, loadWakeHost);

    assert.equal(sqlite.prepare("SELECT x_user_id FROM x_user_aliases WHERE alias_x_id = ?").get("newalias").x_user_id, "x_owner");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM x_users WHERE id = ?").get("newalias").count, 0);
    assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id = ?").get("approve-alias").status, "approved");
    const targets = sqlite.prepare("SELECT target_type, target_id FROM static_rebuild_queue").all()
      .map(row => row.target_type + ":" + row.target_id);
    assert.deepEqual(targets, ["member_suggestions:global"]);
  } finally {
    sqlite.close();
  }
});


test("SA-090 U05x-B: alias approval atomically rechecks applicant link after preparation", async () => {
  const scenarios = [
    { name: "unchanged", ok: true },
    { name: "manager role remains authorized", role: "manager", ok: true },
    { name: "role changed but link retained", change: "UPDATE x_user_account_links SET link_role='manager' WHERE auth_user_id='u_owner' AND x_user_id='x_owner'", ok: true },
    { name: "unrelated link removed", change: "DELETE FROM x_user_account_links WHERE auth_user_id='u_other' AND x_user_id='x_other'", ok: true },
    { name: "applicant link revoked", change: "DELETE FROM x_user_account_links WHERE auth_user_id='u_owner' AND x_user_id='x_owner'", ok: false },
    { name: "same X now linked only to other user", change: "DELETE FROM x_user_account_links WHERE auth_user_id='u_owner' AND x_user_id='x_owner'; INSERT INTO x_user_account_links(auth_user_id,x_user_id,link_role) VALUES('u_other','x_owner','owner')", ok: false },
    { name: "applicant has different approved X only", change: "DELETE FROM x_user_account_links WHERE auth_user_id='u_owner' AND x_user_id='x_owner'; INSERT INTO x_user_account_links(auth_user_id,x_user_id,link_role) VALUES('u_owner','x_other','owner')", ok: false },
    { name: "target approval revoked", change: "UPDATE x_users SET approval_status='pending' WHERE id='x_owner'", ok: false },
  ];
  let baselineReads;
  for (const scenario of scenarios) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      if (scenario.role) sqlite.prepare("UPDATE x_user_account_links SET link_role=? WHERE auth_user_id='u_owner' AND x_user_id='x_owner'").run(scenario.role);
      insert(sqlite, "x_identity_requests", {
        id: "alias-link-fence", request_type: "alias", requested_by_auth_user_id: "u_owner",
        requested_x_id: "NewAlias", target_x_user_id: "x_owner",
        status: "pending", requested_at: 10, updated_at: 10,
      });
      const native = atomicD1(sqlite);
      const db = drizzle(native);
      const outbox = (route, recipientUserId, type, dedupeKey, payload) => ({
        statement: db.insert(notificationOutbox).values({
          id: "alias-fence-" + route, recipient_user_id: recipientUserId, type,
          payload_json: JSON.stringify(payload), delivery_route: route,
          status: "pending", created_at: 201, dedupe_key: dedupeKey,
        }).onConflictDoNothing(),
      });
      const request = sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='alias-link-fence'").get();
      const prepared = await prepareXIdLinkApprovalMutation(db, {
        request, actorUserId: "u_admin", actorXUserId: null, now: 201,
        buildDm: async ({recipientUserId, type, dedupeKey, template}) =>
          outbox("dm", recipientUserId, type, dedupeKey, template),
        loadChannel: async () => ({
          resolveActor: async () => null,
          build: async ({actorUserId, dedupeKey, template}) =>
            outbox("channel", actorUserId, "discord_webhook", dedupeKey, template),
        }),
      });
      assert.equal(prepared.ok, true, scenario.name);
      assert.equal(prepared.mutation.preMutationAssertions.length, 1);
      assert.equal(native.stats.batches, 0);
      baselineReads ??= native.stats.reads;
      assert.equal(native.stats.reads, baselineReads, "same preflight reads");
      if (scenario.change) sqlite.exec(scenario.change);
      const readState = () => Object.fromEntries([
        "x_users", "x_user_account_links", "x_identity_requests", "x_user_aliases",
        "audit_logs", "notification_outbox", "static_rebuild_queue", "public_build_state",
      ].map(table => [table, sqlite.prepare("SELECT * FROM " + table + " ORDER BY rowid").all()]));
      const before = readState();
      let wakes = 0;
      const wake = async () => {
        wakes++;
        return { readEnv: () => null, readWaitUntil: () => null, readKv: () => null };
      };
      if (scenario.ok) {
        await mutateWithAudit(db, prepared.mutation, wake);
        assert.equal(sqlite.prepare("SELECT x_user_id FROM x_user_aliases WHERE alias_x_id='newalias'").get().x_user_id, "x_owner");
        assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id='alias-link-fence'").get().status, "approved");
        const after = readState();
        assert.equal(after.audit_logs.length - before.audit_logs.length, 2);
        assert.equal(after.notification_outbox.length - before.notification_outbox.length, 2);
        assert.equal(after.static_rebuild_queue.length - before.static_rebuild_queue.length, 1);
      } else {
        await assert.rejects(() => mutateWithAudit(db, prepared.mutation, wake), scenario.name);
        assert.deepEqual(readState(), before, scenario.name + " must roll back every planned mutation");
        assert.equal(wakes, 0);
      }
      assert.equal(native.stats.batches, 1);
      assert.ok(native.stats.maxBinds <= 100);
    } finally { sqlite.close(); }
  }
});

test("SA-091 candidate execution replans once and reconciles ambiguous commits without duplicate side effects", async () => {
  const cases = [
    { name: "normal (http maxAttempts=1)", maxAttempts: 1, status: 200, message: "却下しました。", attempts: 1, batches: 1, audit: 1, outbox: 2, wake: 1 },
    { name: "already rejected", initial: "rejected", status: 200, message: "この申請はすでに却下済みです。", attempts: 0, batches: 0, audit: 0, outbox: 0, wake: 0 },
    { name: "already approved", initial: "approved", status: 409, attempts: 0, batches: 0, audit: 0, outbox: 0, wake: 0 },
    { name: "missing before attempt", initial: "missing", status: 404, attempts: 0, batches: 0, audit: 0, outbox: 0, wake: 0 },
    { name: "changed pending snapshot (legacy maxAttempts=2)", maxAttempts: 2, race: "changed", status: 200, message: "却下しました。", attempts: 2, batches: 2, audit: 1, outbox: 2, wake: 1 },
    { name: "changed pending snapshot (http maxAttempts=1)", maxAttempts: 1, race: "changed", status: 503, attempts: 1, batches: 1, audit: 0, outbox: 0, wake: 0 },
    { name: "concurrent approval", race: "approved", status: 409, attempts: 1, batches: 1, audit: 0, outbox: 0, wake: 0 },
    { name: "concurrent deletion", race: "deleted", status: 404, attempts: 1, batches: 1, audit: 0, outbox: 0, wake: 0 },
    { name: "lost committed response (http maxAttempts=1)", maxAttempts: 1, fault: "after-commit", status: 200, message: "この申請はすでに却下済みです。", attempts: 1, batches: 1, audit: 1, outbox: 2, wake: 0 },
    { name: "retryable precommit error twice (legacy maxAttempts=2)", maxAttempts: 2, fault: "before-commit", status: 503, attempts: 2, batches: 0, audit: 0, outbox: 0, wake: 0 },
    { name: "retryable precommit error once (http maxAttempts=1)", maxAttempts: 1, fault: "before-commit", status: 503, attempts: 1, batches: 0, audit: 0, outbox: 0, wake: 0 },
  ];
  for (const scenario of cases) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      sqlite.exec("UPDATE system_settings SET audit_max_payload_bytes = 90000 WHERE id = 'default'");
      if (scenario.initial !== "missing") {
        insert(sqlite, "x_identity_requests", {
          id: "retry-fixture", request_type: "new_link",
          requested_by_auth_user_id: "u_other", requested_x_id: "candidate",
          status: scenario.initial ?? "pending", requested_at: 10, updated_at: 10,
        });
      }
      insert(sqlite, "x_identity_requests", {
        id: "unrelated-retry", request_type: "new_link", requested_by_auth_user_id: "u_other",
        requested_x_id: "other", status: "pending", requested_at: 10, updated_at: 10,
      });
      const readRequest = () => sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='retry-fixture'").get();
      const other = sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='unrelated-retry'").get();
      const native = atomicD1(sqlite);
      const db = drizzle({
        ...native,
        async batch(statements) {
          if (scenario.fault === "before-commit") throw new Error("Network connection lost.");
          const result = await native.batch(statements);
          if (scenario.fault === "after-commit") throw new Error("Network connection lost.");
          return result;
        },
      });
      const labels = [];
      const wakeReceipts = [];
      const outbox = (route, recipientUserId, type, dedupeKey, payload) => ({
        statement: db.insert(notificationOutbox).values({
          id: "retry-" + route, recipient_user_id: recipientUserId, type,
          payload_json: JSON.stringify(payload), delivery_route: route,
          status: "pending", created_at: 20, dedupe_key: dedupeKey,
        }).onConflictDoNothing(),
      });
      const outcome = await executeXIdLinkRejection(db, {
        requestId: "retry-fixture", actorUserId: "u_admin", actorXUserId: null,
        reason: "manual decision", now: () => 20,
        ...(scenario.maxAttempts ? { maxAttempts: scenario.maxAttempts } : {}),
        buildDm: async ({ recipientUserId, type, template, dedupeKey }) => {
          labels.push(template.requestedXId);
          // Inject another writer after the selected snapshot, before the
          // actual prepared CAS. The second attempt must not reuse that plan.
          if (labels.length === 1) {
            if (scenario.race === "changed") {
              sqlite.exec("UPDATE x_identity_requests SET requested_x_id='new-candidate',updated_at=11 WHERE id='retry-fixture'");
            } else if (scenario.race === "approved") {
              sqlite.exec("UPDATE x_identity_requests SET status='approved',updated_at=11 WHERE id='retry-fixture'");
            } else if (scenario.race === "deleted") {
              sqlite.exec("DELETE FROM x_identity_requests WHERE id='retry-fixture'");
            }
          }
          return outbox("dm", recipientUserId, type, dedupeKey, template);
        },
        loadChannel: async () => ({
          resolveActor: async () => null,
          build: async ({ actorUserId, dedupeKey, template }) =>
            outbox("channel", actorUserId, "discord_webhook", dedupeKey, template),
        }),
        loadWakeHost: async () => {
          wakeReceipts.push({
            status: readRequest()?.status,
            outbox: sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n,
          });
          return { readEnv: () => ({ QUEUE_DISPATCH_ENABLED: "0" }), readWaitUntil: () => null, readKv: () => null };
        },
      });
      assert.equal(outcome.status, scenario.status, scenario.name);
      assert.equal(outcome.body.ok, scenario.status === 200, scenario.name);
      if (scenario.message) assert.equal(outcome.body.message, scenario.message, scenario.name);
      assert.equal(labels.length, scenario.attempts, scenario.name);
      assert.equal(native.stats.batches, scenario.batches, scenario.name);
      if (scenario.maxAttempts === 1) {
        assert.ok(labels.length <= 1, `${scenario.name} HTTP host attempt ceiling`);
        assert.ok(native.stats.batches <= 1, `${scenario.name} HTTP host batch ceiling`);
      }
      // Wake callbacks are best-effort: assert the observed receipt outside.
      assert.deepEqual(wakeReceipts, scenario.wake ? [{ status: "rejected", outbox: 2 }] : [], scenario.name);
      const audits = sqlite.prepare("SELECT * FROM audit_logs WHERE table_name='x_identity_requests' AND target_id='retry-fixture'").all();
      const notices = sqlite.prepare("SELECT * FROM notification_outbox ORDER BY delivery_route").all();
      assert.equal(audits.length, scenario.audit, scenario.name);
      assert.equal(notices.length, scenario.outbox, scenario.name);
      if (scenario.audit) {
        const expectedLabel = scenario.race === "changed" ? "new-candidate" : "candidate";
        if (scenario.race === "changed") assert.deepEqual(labels, ["candidate", "new-candidate"], scenario.name);
        assert.equal(readRequest().status, "rejected", scenario.name);
        assert.equal(readRequest().requested_x_id, expectedLabel, scenario.name);
        assert.equal(JSON.parse(audits[0].before_json).requested_x_id, expectedLabel, scenario.name);
        assert.equal(JSON.parse(audits[0].after_json).requested_x_id, expectedLabel, scenario.name);
        assert.deepEqual(notices.map(n => n.dedupe_key), ["xid_reject_webhook:retry-fixture", "xid_rejected:retry-fixture"], scenario.name);
        assert.equal(JSON.parse(notices[0].payload_json).requestedXId, expectedLabel, scenario.name);
        assert.equal(JSON.parse(notices[1].payload_json).requestedXId, expectedLabel, scenario.name);
      } else {
        const expectedStatus = scenario.race === "deleted" || scenario.initial === "missing" ? undefined
          : scenario.race === "approved" ? "approved" : scenario.initial ?? "pending";
        assert.equal(readRequest()?.status, expectedStatus, scenario.name);
      }
      assert.deepEqual(sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='unrelated-retry'").get(), other, scenario.name);
    } finally {
      sqlite.close();
    }
  }
});

test("SA-091 actual candidate notification ports preserve DM preference, dedupe, payload and forced channel atomicity", async () => {
  const cases = [
    { name: "both notifications", dm: true },
    { name: "DM disabled, forced channel remains", disabled: true },
    { name: "active DM pending", existingDm: "pending" },
    { name: "active DM sent", existingDm: "sent" },
    { name: "active DM processing", existingDm: "processing" },
    { name: "existing channel, DM still prepared", existingChannel: true, dm: true },
    { name: "empty reason defaults", dm: true, emptyReason: true },
    { name: "invalid site", invalidOrigin: true },
    { name: "late audit failure", dm: true, auditFault: true },
  ];
  for (const scenario of cases) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      sqlite.exec("UPDATE system_settings SET audit_max_payload_bytes = 90000 WHERE id = 'default'");
      if (scenario.disabled) sqlite.exec("UPDATE user SET is_notification_enabled=0 WHERE id IN ('u_other','u_admin')");
      insert(sqlite, "x_identity_requests", {
        id: "notice-fixture", request_type: "new_link", requested_by_auth_user_id: "u_other",
        requested_x_id: "candidate", status: "pending", requested_at: 10, updated_at: 10,
      });
      if (scenario.existingDm) insert(sqlite, "notification_outbox", {
        id: "original-dm", recipient_user_id: "u_other", type: "x_id_rejected",
        payload_json: '{"content":"original dm"}', delivery_route: "dm",
        dedupe_key: "xid_rejected:notice-fixture", status: scenario.existingDm, created_at: 1,
      });
      if (scenario.existingChannel) insert(sqlite, "notification_outbox", {
        id: "original-channel", recipient_user_id: "u_admin", type: "discord_webhook",
        payload_json: '{"content":"original channel"}', delivery_route: "channel",
        dedupe_key: "xid_reject_webhook:notice-fixture", status: "pending", created_at: 1,
      });
      if (scenario.auditFault) sqlite.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit_logs WHEN NEW.target_id='notice-fixture' BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END");
      const before = sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='notice-fixture'").get();
      const beforeOutbox = sqlite.prepare("SELECT * FROM notification_outbox ORDER BY id").all();
      const d1 = atomicD1(sqlite);
      const db = drizzle(d1);
      const origin = "https://app.flamenode.example";
      const reason = scenario.emptyReason ? "" : "要確認 @everyone <@123>";
      const ports = createXIdLinkRejectionNotificationPorts(db, {
        siteUrl: scenario.invalidOrigin ? origin + "/unexpected" : origin,
      }, "u_admin");
      const readReceipts = [];
      let attemptStart;
      const measuredPorts = {
        buildDm: async (input) => {
          attemptStart = d1.stats.reads;
          return ports.buildDm(input);
        },
        loadChannel: async () => {
          const channel = await ports.loadChannel();
          return {
            resolveActor: channel.resolveActor,
            build: async (input) => {
              const statement = await channel.build(input);
              readReceipts.push(d1.stats.reads - attemptStart);
              return statement;
            },
          };
        },
      };
      const observedWake = [];
      const outcome = await executeXIdLinkRejection(db, {
        ...measuredPorts, requestId: "notice-fixture", actorUserId: "u_admin", actorXUserId: null,
        reason, now: () => 20,
        loadWakeHost: async () => {
          observedWake.push(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id='notice-fixture'").get()?.status);
          return { readEnv: () => ({ QUEUE_DISPATCH_ENABLED: "0" }), readWaitUntil: () => null, readKv: () => null };
        },
      });
      const rows = sqlite.prepare("SELECT * FROM notification_outbox ORDER BY delivery_route,id").all();
      const audits = sqlite.prepare("SELECT * FROM audit_logs WHERE table_name='x_identity_requests' AND target_id='notice-fixture'").all();
      if (scenario.invalidOrigin || scenario.auditFault) {
        assert.equal(outcome.status, 503, scenario.name);
        assert.deepEqual(sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='notice-fixture'").get(), before, scenario.name);
        assert.deepEqual(rows, beforeOutbox, scenario.name);
        assert.equal(audits.length, 0, scenario.name);
        assert.deepEqual(observedWake, [], scenario.name);
        assert.deepEqual(readReceipts, scenario.invalidOrigin ? [] : [1], scenario.name);
        continue;
      }
      assert.equal(outcome.status, 200, scenario.name);
      assert.equal(audits.length, 1, scenario.name);
      assert.equal(d1.stats.batches, 1, scenario.name);
      assert.deepEqual(observedWake, ["rejected"], scenario.name);
      assert.deepEqual(readReceipts, [1], scenario.name + " notification preparation read budget");
      const dm = rows.find((r) => r.delivery_route === "dm");
      const channel = rows.find((r) => r.delivery_route === "channel");
      assert.equal(rows.length, scenario.dm || scenario.existingDm ? 2 : 1, scenario.name);
      if (scenario.existingDm) {
        assert.deepEqual(dm, beforeOutbox[0], scenario.name);
      } else if (scenario.dm) {
        assert.equal(dm.type, "x_id_rejected", scenario.name);
        assert.equal(dm.recipient_user_id, "u_other", scenario.name);
        assert.equal(dm.dedupe_key, "xid_rejected:notice-fixture", scenario.name);
        const payload = JSON.parse(dm.payload_json);
        assert.deepEqual(Object.keys(payload), ["content", "url"], scenario.name);
        assert.equal(payload.url, origin + "/dashboard/settings", scenario.name);
        assert.ok(payload.content.includes("申請いただいた X ID @\u200bcandidate の連携は承認されませんでした。"), scenario.name);
        assert.ok(payload.content.includes(scenario.emptyReason ? "理由の詳細は運営側で確認中です。" : reason), scenario.name);
        assert.ok(payload.content.includes("X ID 設定を開く\n" + payload.url), scenario.name);
      } else assert.equal(dm, undefined, scenario.name);
      if (scenario.existingChannel) {
        assert.deepEqual(channel, beforeOutbox[0], scenario.name);
      } else {
        assert.equal(channel.type, "discord_webhook", scenario.name);
        assert.equal(channel.recipient_user_id, "u_admin", scenario.name);
        assert.equal(channel.dedupe_key, "xid_reject_webhook:notice-fixture", scenario.name);
        const payload = JSON.parse(channel.payload_json);
        assert.deepEqual(Object.keys(payload), ["content", "allowed_mentions", "url", "webhook_target", "thread_name"], scenario.name);
        assert.deepEqual(payload.allowed_mentions, { parse: [] }, scenario.name);
        assert.equal(payload.url, "/admin/x-link-requests", scenario.name);
        assert.equal(payload.webhook_target, "account", scenario.name);
        assert.equal(payload.thread_name, "[X ID却下] @candidate / @x_other", scenario.name);
        assert.ok(payload.content.includes("■ 申請者\n\nActive X: name_x_other (@\u200bx_other)"), scenario.name);
        assert.ok(payload.content.includes("■ 処理者\n\nActive X: name_x_admin (@\u200bx_admin)"), scenario.name);
        assert.ok(payload.content.includes("申請種別: 新規 X ID 連携"), scenario.name);
        assert.ok(payload.content.includes(scenario.emptyReason ? "理由の入力なし" : "要確認 @\u200beveryone \\<@\u200b123\\>"), scenario.name);
        assert.ok(payload.content.includes("X ID 申請管理を開く\n" + origin + payload.url), scenario.name);
      }
      assert.equal(JSON.parse(audits[0].after_json).decision_reason, reason || "X ID申請を却下", scenario.name);
      const replay = await executeXIdLinkRejection(db, {
        ...ports, requestId: "notice-fixture", actorUserId: "u_admin", actorXUserId: null,
        reason: "changed", loadWakeHost: async () => { observedWake.push("unexpected"); throw new Error("unexpected wake"); },
      });
      assert.equal(replay.status, 200, scenario.name);
      assert.deepEqual(sqlite.prepare("SELECT * FROM notification_outbox ORDER BY delivery_route,id").all(), rows, scenario.name);
      assert.equal(d1.stats.batches, 1, scenario.name);
      assert.deepEqual(observedWake, ["rejected"], scenario.name);
    } finally {
      sqlite.close();
    }
  }
});

test("SA-090 approval notification candidate preserves deferred DM and forced channel", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const origin = "https://app.flamenode.example";
    const ports = createXIdLinkApprovalNotificationPorts(db, { siteUrl: origin }, "u_admin");
    await assert.rejects(ports.loadChannel(), /snapshot unavailable/);
    const start = d1.stats.reads;
    const dmInput = { recipientUserId: "u_other", type: "x_id_approved",
      template: { xUserId: "candidate", requestId: "notice" }, dedupeKey: "xid_approved:notice" };
    const dm = await ports.buildDm(dmInput);
    assert.ok(dm?.statement);
    const channel = await ports.loadChannel();
    const requester = await channel.resolveActor("u_other");
    const operator = await channel.resolveActor("u_admin");
    const input = { target: "account", threadXId: "candidate", actorUserId: "u_admin",
      template: { requestId: "notice", requestType: "new_link", requestedXId: "candidate",
        sourceXUserId: null, targetXUserId: null, requester, operator, approvedAt: 20 },
      dedupeKey: "xid_approve_webhook:notice" };
    await assert.rejects(channel.build({ ...input, actorUserId: "u_other" }), /actor mismatch/);
    const ops = await channel.build(input);
    assert.ok(ops?.statement);
    assert.equal(d1.stats.reads - start, 1);
    assert.equal(d1.stats.batches, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM notification_outbox").get().count, 0);
    await db.batch([dm.statement, ops.statement]);
    const rows = sqlite.prepare("SELECT * FROM notification_outbox ORDER BY delivery_route").all();
    assert.equal(rows.length, 2);
    const [opsRow, dmRow] = rows;
    assert.equal(dmRow.type, "x_id_approved");
    assert.equal(dmRow.recipient_user_id, "u_other");
    assert.equal(dmRow.dedupe_key, dmInput.dedupeKey);
    const dmPayload = JSON.parse(dmRow.payload_json);
    assert.deepEqual(Object.keys(dmPayload), ["content", "url"]);
    assert.equal(dmPayload.url, origin + "/dashboard/settings");
    assert.ok(dmPayload.content.includes("申請いただいた X ID @\u200bcandidate の連携が承認されました。"));
    assert.equal(opsRow.type, "discord_webhook");
    assert.equal(opsRow.recipient_user_id, "u_admin");
    assert.equal(opsRow.dedupe_key, input.dedupeKey);
    const payload = JSON.parse(opsRow.payload_json);
    assert.deepEqual(Object.keys(payload), ["content", "allowed_mentions", "url", "webhook_target", "thread_name"]);
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
    assert.equal(payload.url, "/admin/x-link-requests");
    assert.equal(payload.webhook_target, "account");
    assert.equal(payload.thread_name, "[X ID承認] @candidate / @x_other");
    assert.ok(payload.content.includes("結果: 承認"));
    assert.ok(payload.content.includes(origin + payload.url));
    assert.equal(await ports.buildDm(dmInput), null);
    assert.ok((await (await ports.loadChannel()).build(input)).statement);
    const alias = await ports.buildDm({ ...dmInput, type: "x_id_alias_approved",
      template: { ...dmInput.template, requestId: "alias" }, dedupeKey: "xid_approved:alias" });
    assert.ok(alias?.statement);
    await db.batch([alias.statement]);
    const aliasRow = sqlite.prepare("SELECT * FROM notification_outbox WHERE dedupe_key='xid_approved:alias'").get();
    assert.equal(aliasRow.type, "x_id_alias_approved");
    assert.ok(JSON.parse(aliasRow.payload_json).content.includes("追加申請いただいた X ID @\u200bcandidate が別名として承認されました。"));
    sqlite.exec("UPDATE user SET is_notification_enabled=0, name='updated requester' WHERE id='u_other'");
    assert.equal(await ports.buildDm({ ...dmInput, dedupeKey: "xid_approved:disabled" }), null);
    const renewed = await ports.loadChannel();
    assert.equal((await renewed.resolveActor("u_other")).discordName, "updated requester");
    assert.equal((await channel.resolveActor("u_other")).discordName, requester.discordName);
    assert.ok((await renewed.build(input)).statement);
    assert.equal(d1.stats.reads - start, 4);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM notification_outbox").get().count, 3);
  } finally {
    sqlite.close();
  }
});

test("SA-091 one-read notification snapshot is renewed on retry and never executes deferred statements", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const ports = createXIdLinkRejectionNotificationPorts(db, { siteUrl: "https://app.flamenode.example" }, "u_admin");
    const prepareDm = () => ports.buildDm({
      recipientUserId: "u_other", type: "x_id_rejected",
      template: { requestedXId: "candidate", requestId: "snapshot", reason: null },
      dedupeKey: "xid_rejected:snapshot",
    });
    const before = d1.stats.reads;
    assert.ok(await prepareDm());
    const first = await ports.loadChannel();
    assert.equal((await first.resolveActor("u_other")).discordName, "u_other");
    assert.equal((await first.resolveActor("u_admin")).discordName, "u_admin");
    assert.equal(d1.stats.reads - before, 1);
    sqlite.exec("UPDATE user SET is_notification_enabled=0, name='new requester' WHERE id='u_other'");
    sqlite.exec("UPDATE user SET name='new operator' WHERE id='u_admin'");
    assert.equal(await prepareDm(), null);
    const second = await ports.loadChannel();
    assert.equal((await second.resolveActor("u_other")).discordName, "new requester");
    assert.equal((await second.resolveActor("u_admin")).discordName, "new operator");
    assert.equal((await first.resolveActor("u_other")).discordName, "u_other");
    assert.equal(d1.stats.reads - before, 2);
    const channel = await second.build({
      target: "account", threadXId: "candidate", actorUserId: "u_admin",
      template: {
        requestId: "snapshot", requestType: "new_link", requestedXId: "candidate",
        sourceXUserId: null, targetXUserId: null, requester: await second.resolveActor("u_other"),
        operator: await second.resolveActor("u_admin"), reason: null, rejectedAt: 20,
      },
      dedupeKey: "xid_reject_webhook:snapshot",
    });
    assert.ok(channel.statement);
    assert.equal(d1.stats.reads - before, 2);
    assert.equal(d1.stats.batches, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM notification_outbox").get().count, 0);
  } finally {
    sqlite.close();
  }
});

// Isolated candidate with the real origin/session/TOS/CostGuard/authorization
// stack, core executor, notification builders, strict audit and wake chain.
// Compare the legacy separate identity/settings reads with the shared combined
// snapshot. Both are isolated, not production-mounted; expected read receipts
// characterize the remaining S3 gap rather than claiming acceptance.
test("SA-091 guarded host compares legacy and combined real-cookie guards, audit/outboxes and wake", async () => {
  const cases = [
    { name: "administrator", user: "u_admin", status: 200, actor: null, reads: 5, commit: true },
    { name: "staff different selected X", user: "u_multi", status: 200, actor: "x_staff", reads: 7, commit: true },
    { name: "queue provider failure after commit", user: "u_admin", status: 200, actor: null, reads: 5, commit: true, wakeFault: true },
    { name: "wake loader failure after commit", user: "u_admin", status: 200, actor: null, reads: 5, commit: true, loaderFault: true },
    { name: "missing cookie", status: 401, reads: 0 },
    { name: "foreign origin", user: "u_admin", status: 403, reads: 0, crossOrigin: true },
    { name: "banned session", user: "u_admin", status: 403, reads: 2, banned: true },
    { name: "TOS not accepted", user: "u_admin", status: 403, reads: 2, tos: false },
    { name: "CostGuard blocked", user: "u_admin", status: 503, reads: 3, maintenance: true },
    { name: "staff without review permission", user: "u_other", status: 403, reads: 5 },
    { name: "bad body", user: "u_admin", status: 400, reads: 3, badBody: true },
    { name: "missing request", user: "u_admin", status: 404, reads: 4, missing: true },
    { name: "already rejected", user: "u_admin", status: 200, reads: 4, initial: "rejected" },
    { name: "already approved", user: "u_admin", status: 409, reads: 4, initial: "approved" },
  ];
  for (const scenario of cases.flatMap((item) => [
    { ...item, name: item.name + " (legacy guard)", combined: false, reads: (item.reads >= 3 ? item.reads - 1 : item.reads) - (item.commit ? 1 : 0) - (["u_multi", "u_other"].includes(item.user) ? 1 : 0) },
    {
      ...item,
      name: item.name + " (combined guard)",
      combined: true,
      // One settings read, one request/notification read, and both legacy
      // staff-authority reads are coalesced. Actor-X validation is in the batch.
      reads: (item.reads >= 3 ? item.reads - 1 : item.reads) - (item.commit ? 1 : 0) - (["u_multi", "u_other"].includes(item.user) ? 2 : 0),
    },
  ])) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      sqlite.exec("UPDATE system_settings SET audit_max_payload_bytes = 90000 WHERE id='default'");
      insert(sqlite, "event_staff", {
        id: "host-reviewer", event_id: "ev2", x_user_id: "x_staff",
        display_name: "Host reviewer", permission_preset: "xid_reviewer",
      });
      if (scenario.user) insert(sqlite, "session", {
        sessionToken: "tok_host", userId: scenario.user, expires: Date.now() + 3_600_000,
      });
      if (scenario.banned) sqlite.prepare("UPDATE user SET is_banned=1 WHERE id=?").run(scenario.user);
      if (scenario.tos === false) sqlite.prepare("UPDATE user SET is_tos_accepted=0 WHERE id=?").run(scenario.user);
      if (scenario.maintenance) sqlite.exec("UPDATE system_settings SET operation_mode='maintenance' WHERE id='default'");
      if (!scenario.missing) insert(sqlite, "x_identity_requests", {
        id: "host-fixture", request_type: "new_link", requested_by_auth_user_id: "u_owner",
        requested_x_id: "candidate", status: scenario.initial ?? "pending", requested_at: 10, updated_at: 10,
      });
      const receipt = () => ({
        request: sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='host-fixture'").get(),
        outbox: sqlite.prepare("SELECT * FROM notification_outbox ORDER BY delivery_route,id").all(),
        audits: sqlite.prepare("SELECT * FROM audit_logs WHERE table_name='x_identity_requests' AND target_id='host-fixture'").all(),
      });
      const before = receipt();
      const d1 = atomicD1(sqlite);
      const app = new Hono();
      const site = "https://app.flamenode.example";
      const wakeLoads = [];
      const sends = [];
      const guard = scenario.combined ? createXIdLinkRejectionCombinedGuard() : xidWriteStack();
      app.route("/api/xid", createXIdLinkRejectionHostRoutes(guard, async (c) => {
        const state = receipt();
        wakeLoads.push({
          db: c.env.DB === d1,
          user: c.get("user")?.id,
          status: state.request?.status,
          outbox: state.outbox.length,
          audits: state.audits.length,
        });
        if (scenario.loaderFault) throw new Error("fixture wake loader failure");
        return {
          readEnv: () => ({
            QUEUE_DISPATCH_ENABLED: "1",
            NOTIFICATION_WAKE_QUEUE: {
              send: async (payload) => {
                const committed = receipt();
                sends.push({ payload, status: committed.request?.status, outbox: committed.outbox.length, audits: committed.audits.length });
                if (scenario.wakeFault) throw new Error("fixture queue send failure");
              },
            },
          }),
          readWaitUntil: () => null,
          readKv: () => null,
        };
      }));
      const post = (body = { reason: "  host reason  " }) => app.request(site + "/api/xid/link-requests/host-fixture/reject", {
        method: "POST",
        headers: {
          Origin: scenario.crossOrigin ? "https://foreign.example" : site,
          "Content-Type": "application/json",
          ...(scenario.user ? { Cookie: "__Secure-authjs.session-token=tok_host" } : {}),
        },
        body: JSON.stringify(body),
      }, { DB: d1, NEXT_PUBLIC_SITE_URL: site });
      const response = await post(scenario.badBody ? { actor_x_user_id: "spoof" } : undefined);
      assert.equal(response.status, scenario.status, scenario.name + " " + await response.text());
      assert.equal(response.headers.get("cache-control"), "private, no-store", scenario.name);
      assert.equal(d1.stats.reads, scenario.reads, scenario.name + " D1 read characterization (not S3 acceptance)");
      if (scenario.combined && scenario.commit) assertDecisionBudget(d1.stats.reads, d1.stats.batches, scenario.name);
      if (scenario.combined) {
        const snapshots = d1.stats.readSql.filter((sql) => sql.includes("_cg_settings_id"));
        assert.equal(snapshots.length, scenario.reads >= 2 ? 1 : 0, scenario.name + " combined guard snapshot");
        if (snapshots.length) {
          assert.match(snapshots[0], /required_major/);
          assert.match(snapshots[0], /LEFT JOIN system_settings/);
        }
      }
      const after = receipt();
      if (!scenario.commit) {
        assert.deepEqual(after, before, scenario.name);
        assert.equal(d1.stats.batches, 0, scenario.name);
        assert.deepEqual(wakeLoads, [], scenario.name);
        assert.deepEqual(sends, [], scenario.name);
        continue;
      }
      assert.equal(d1.stats.batches, 1, scenario.name);
      assert.ok(d1.stats.maxBinds <= 100, scenario.name);
      assert.equal(after.request.status, "rejected", scenario.name);
      assert.equal(after.request.decision_reason, "host reason", scenario.name);
      assert.equal(after.request.decided_by_auth_user_id, scenario.user, scenario.name);
      assert.equal(after.audits.length, 1, scenario.name);
      assert.equal(after.audits[0].actor_user_id, scenario.user, scenario.name);
      assert.equal(after.audits[0].actor_x_user_id, scenario.actor, scenario.name);
      assert.equal(after.outbox.length, 2, scenario.name);
      assert.deepEqual(after.outbox.map((row) => row.dedupe_key),
        ["xid_reject_webhook:host-fixture", "xid_rejected:host-fixture"], scenario.name);
      assert.equal(after.outbox[0].recipient_user_id, scenario.user, scenario.name);
      assert.equal(after.outbox[1].recipient_user_id, "u_owner", scenario.name);
      assert.deepEqual(wakeLoads, [{ db: true, user: scenario.user, status: "rejected", outbox: 2, audits: 1 }], scenario.name);
      assert.equal(sends.length, scenario.loaderFault ? 0 : 1, scenario.name);
      if (sends.length) {
        const { payload, status, outbox, audits } = sends[0];
        assert.deepEqual([status, outbox, audits], ["rejected", 2, 1], scenario.name);
        assert.equal(payload.kind, "notification_available", scenario.name);
        assert.equal(payload.source, "admin", scenario.name);
        assert.equal(payload.version, 1, scenario.name);
        assert.deepEqual(Object.keys(payload).sort(), ["kind", "requested_at", "source", "trace_id", "version"], scenario.name);
      }
      const replay = await post({ reason: "different" });
      assert.equal(replay.status, 200, scenario.name);
      assert.deepEqual(receipt(), after, scenario.name);
      assert.equal(d1.stats.batches, 1, scenario.name);
      assert.equal(wakeLoads.length, 1, scenario.name);
      assert.equal(sends.length, scenario.loaderFault ? 0 : 1, scenario.name);
    } finally {
      sqlite.close();
    }
  }
});

test("SA-091 combined guard fails closed on provider error before authority, input or mutation", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "session", {
      sessionToken: "tok_guard_failure", userId: "u_admin", expires: Date.now() + 3_600_000,
    });
    insert(sqlite, "x_identity_requests", {
      id: "guard-fault", request_type: "new_link", requested_by_auth_user_id: "u_owner",
      requested_x_id: "candidate", status: "pending", requested_at: 10, updated_at: 10,
    });
    const d1 = atomicD1(sqlite, {
      beforeRead(sql) {
        if (sql.includes("_cg_settings_id")) throw new Error("provider-secret-fixture");
      },
    });
    let wakeCalls = 0;
    const app = new Hono();
    app.route("/api/xid", createXIdLinkRejectionHostRoutes(createXIdLinkRejectionCombinedGuard(), async () => {
      wakeCalls++;
      throw new Error("unexpected wake");
    }));
    const site = "https://app.flamenode.example";
    const response = await app.request(site + "/api/xid/link-requests/guard-fault/reject", {
      method: "POST",
      headers: { Origin: site, Cookie: "__Secure-authjs.session-token=tok_guard_failure", "Content-Type": "application/json" },
      // Invalid input still cannot bypass a failed guard.
      body: "{",
    }, { DB: d1, NEXT_PUBLIC_SITE_URL: site });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.doesNotMatch(await response.text(), /provider-secret-fixture|SELECT/);
    assert.equal(d1.stats.reads, 2);
    assert.equal(d1.stats.batches, 0);
    assert.equal(wakeCalls, 0);
    assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id='guard-fault'").get().status, "pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE table_name='x_identity_requests' AND target_id='guard-fault'").get().n, 0);
  } finally {
    sqlite.close();
  }
});

test("SA-091 combined request snapshot preserves the full request and renews notification receipt on every attempt", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "x_identity_requests", {
      id: "joined-fixture", request_type: "new_link", requested_by_auth_user_id: "u_other",
      requested_x_id: "candidate", status: "pending", requested_at: 10, updated_at: 10,
    });
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const ports = createXIdLinkRejectionSnapshotPorts(db, { siteUrl: "https://app.flamenode.example" }, "u_admin");
    const dm = (requestedXId = "candidate") => ports.buildDm({
      recipientUserId: "u_other", type: "x_id_rejected",
      template: { requestedXId, requestId: "joined-fixture", reason: null },
      dedupeKey: "xid_rejected:joined-fixture",
    });
    const first = await ports.loadRequest("joined-fixture");
    assert.deepEqual(first, { ...sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='joined-fixture'").get() });
    assert.equal(d1.stats.reads, 1);
    await assert.rejects(ports.loadChannel(), /snapshot unavailable/);
    assert.ok(await dm());
    const firstChannel = await ports.loadChannel();
    assert.equal((await firstChannel.resolveActor("u_other")).discordName, "u_other");
    assert.equal(d1.stats.reads, 1);
    await assert.rejects(dm(), /attempt receipt mismatch/);
    await assert.rejects(ports.loadChannel(), /snapshot unavailable/);
    sqlite.exec("UPDATE user SET is_notification_enabled=0, name='fresh requester' WHERE id='u_other'");
    sqlite.exec("UPDATE x_identity_requests SET requested_x_id='new_label', updated_at=11 WHERE id='joined-fixture'");
    const second = await ports.loadRequest("joined-fixture");
    assert.equal(second.requested_x_id, "new_label");
    assert.equal(second.updated_at, 11);
    await assert.rejects(ports.loadChannel(), /snapshot unavailable/);
    await assert.rejects(dm(), /attempt receipt mismatch/);
    await assert.rejects(ports.loadChannel(), /snapshot unavailable/);
    await ports.loadRequest("joined-fixture");
    assert.equal(await dm("new_label"), null);
    const secondChannel = await ports.loadChannel();
    assert.equal((await secondChannel.resolveActor("u_other")).discordName, "fresh requester");
    assert.equal((await firstChannel.resolveActor("u_other")).discordName, "u_other");
    assert.equal(d1.stats.reads, 3);
    assert.equal(await ports.loadRequest("missing"), null);
    await assert.rejects(ports.loadChannel(), /snapshot unavailable/);
    await assert.rejects(dm(), /attempt receipt mismatch/);
    sqlite.exec("UPDATE x_identity_requests SET status='approved' WHERE id='joined-fixture'");
    const terminal = await ports.loadRequest("joined-fixture");
    assert.equal(terminal.status, "approved");
    await assert.rejects(dm(), /attempt receipt mismatch/);
    assert.equal(d1.stats.reads, 5);
    assert.equal(d1.stats.batches, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='joined-fixture'").get().n, 0);
  } finally {
    sqlite.close();
  }
});

// Test-first legacy decoder parity: deliberately exercise the actual native
// fixture adapter, not a claim about the Cloudflare D1 decoder. No DML is
// executed by the notification planners.
test("SA-091 combined notification snapshot preserves decoded recipient lookup parity", async () => {
  const outcomes = [];
  for (const scenario of [
    { name: "ordinary", raw: Buffer.from("legacy_notify"), fast: true },
    { name: "trimmed", raw: Buffer.from(" u_other "), fast: true },
    { name: "ASCII boundary", raw: Buffer.from("a".repeat(128)), fast: true },
    { name: "above ASCII boundary", raw: Buffer.from("a".repeat(129)) },
    { name: "Unicode trim", raw: Buffer.from("\u00a0u_other\u00a0") },
    { name: "BOM trim", raw: Buffer.from("\ufeffu_other") },
    { name: "astral", raw: Buffer.from("notify_😀") },
    { name: "NUL suffix with decoded decoy", raw: Buffer.from("u_other\u0000legacy") },
    { name: "NUL suffix without decoded row", raw: Buffer.from("missing_notify\u0000legacy") },
    { name: "malformed UTF-8", raw: Buffer.from([0x6c, 0x65, 0x67, 0xff]) },
  ]) {
    for (const enabled of [0, 1]) {
      const sqlite = createSqlite();
      try {
        seedChapterWorld(sqlite);
        insert(sqlite, "user", {
          id: "raw-notify-seed", name: "legacy requester", discord_id: "d_legacy_notify",
          role: "user", is_banned: 0, is_tos_accepted: 1,
          is_notification_enabled: enabled,
        });
        sqlite.prepare('UPDATE "user" SET id=CAST(? AS TEXT) WHERE id=?')
          .run(scenario.raw, "raw-notify-seed");
        sqlite.prepare('UPDATE "user" SET is_notification_enabled=? WHERE id=?')
          .run(1 - enabled, "u_other");
        insert(sqlite, "x_identity_requests", {
          id: "legacy-notify-request", request_type: "new_link",
          requested_by_auth_user_id: "u_other", requested_x_id: "candidate",
          status: "pending", requested_at: 10, updated_at: 10,
        });
        sqlite.prepare("UPDATE x_identity_requests SET requested_by_auth_user_id=CAST(? AS TEXT) WHERE id=?")
          .run(scenario.raw, "legacy-notify-request");
        const stored = sqlite.prepare("SELECT requested_by_auth_user_id, hex(CAST(requested_by_auth_user_id AS BLOB)) AS raw_hex FROM x_identity_requests WHERE id=?")
          .get("legacy-notify-request");
        assert.equal(stored.raw_hex, scenario.raw.toString("hex").toUpperCase());
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
        const d1 = atomicD1(sqlite);
        const db = drizzle(d1);
        const origin = { siteUrl: "https://app.flamenode.example" };
        const separate = createXIdLinkRejectionNotificationPorts(db, origin, "u_admin");
        const combined = createXIdLinkRejectionSnapshotPorts(db, origin, "u_admin");
        const request = await combined.loadRequest("legacy-notify-request");
        assert.equal(request.requested_by_auth_user_id, stored.requested_by_auth_user_id);
        const recipient = request.requested_by_auth_user_id;
        const input = {
          recipientUserId: recipient, type: "x_id_rejected",
          template: { requestedXId: "candidate", requestId: request.id, reason: null },
          dedupeKey: "xid_rejected:" + request.id,
        };
        async function read(ports) {
          const dm = await ports.buildDm(input);
          const channel = await ports.loadChannel();
          return {
            dm: dm !== null,
            requester: await channel.resolveActor(recipient),
            operator: await channel.resolveActor("u_admin"),
          };
        }
        const expected = await read(separate);
        const readsBeforeCombined = d1.stats.reads;
        const actual = await read(combined);
        assert.equal(d1.stats.reads - readsBeforeCombined, scenario.fast ? 0 : 1, scenario.name);
        outcomes.push({ scenario: scenario.name, enabled, expected, actual });
        await assert.rejects(combined.buildDm(input), /attempt receipt mismatch/);
        await assert.rejects(combined.loadChannel(), /snapshot unavailable/);
        assert.equal(d1.stats.batches, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id=?").get(request.id).n, 0);
        assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id=?").get(request.id).status, "pending");
      } finally {
        sqlite.close();
      }
    }
  }
  assert.deepEqual(outcomes.map(({ scenario, enabled, actual }) => ({ scenario, enabled, result: actual })),
    outcomes.map(({ scenario, enabled, expected }) => ({ scenario, enabled, result: expected })));
});

test("SA-091 bounded staff authority fast path matches canonical resolver and preserves overflow compatibility", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const check = async (user, expected, expectedReads) => {
      const canonical = await authorizeXIdLinkRequestReview(db, user);
      const before = d1.stats.reads;
      const candidate = await resolveXIdLinkRequestAuthorizationCandidate(db, user);
      assert.deepEqual(candidate, { allowed: canonical.allowed, actorXUserId: canonical.actorXUserId });
      assert.deepEqual(candidate, expected);
      assert.equal(d1.stats.reads - before, expectedReads);
    };
    const user = (id, active_x_user_id, role = "user") => ({ id, role, active_x_user_id });
    const denied = { allowed: false, actorXUserId: null };
    const staff = { allowed: true, actorXUserId: "x_staff" };
    await check(user("u_admin", "x_admin", "admin"), { allowed: true, actorXUserId: null }, 0);
    await check(user("u_nox", null), denied, 1);
    await check(user("u_other", "x_other"), denied, 1);
    await check(user("u_pend", "x_pend"), denied, 1);
    insert(sqlite, "event_staff", {
      id: "fast-reviewer", event_id: "ev2", x_user_id: "x_staff",
      display_name: "reviewer", permission_preset: "xid_reviewer",
    });
    await check(user("u_staff", "x_staff"), staff, 1);
    await check(user("u_multi", "x_m1"), staff, 1);
    insert(sqlite, "event_staff", {
      id: "fast-custom", event_id: "ev1", x_user_id: "x_m1",
      display_name: "custom", permission_preset: "custom",
      custom_permission_keys_json: '["xid.link_requests", null, "unrecognized"]',
    });
    await check(user("u_multi", " x_m1 "), { allowed: true, actorXUserId: "x_m1" }, 1);
    await check(user("u_multi", null), { allowed: true, actorXUserId: "x_m1" }, 1);
    sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json=? WHERE id='fast-custom'").run("{invalid");
    await check(user("u_multi", "x_m1"), staff, 1);
    sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json=? WHERE id='fast-custom'").run('["xid.link_requests"]' + " ".repeat(8192));
    await check(user("u_multi", "x_m1"), { allowed: true, actorXUserId: "x_m1" }, 3);
    sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json=? WHERE id='fast-custom'").run('["xid.link_requests"]');
    // 129 distinct permission projections: retain exact canonical behavior,
    // not the selected actor from a truncated subset.
    for (let i = 0; i < 129; i++) {
      insert(sqlite, "events", { id: "overflow-" + i, title: "Overflow " + i });
      insert(sqlite, "event_staff", {
        id: "overflow-staff-" + i, event_id: "overflow-" + i, x_user_id: "x_staff",
        display_name: "custom", permission_preset: "custom",
        custom_permission_keys_json: JSON.stringify(["xid.link_requests", "fixture-" + i]),
      });
    }
    await check(user("u_multi", "x_m1"), { allowed: true, actorXUserId: "x_m1" }, 3);
    sqlite.exec("DELETE FROM x_user_account_links WHERE auth_user_id='u_multi' AND x_user_id='x_m1'");
    await check(user("u_multi", "x_m1"), staff, 3);
    assert.equal(d1.stats.batches, 0);
  } finally {
    sqlite.close();
  }
});

test("SA-091 combined guard receipt enforces bounded authority, exact selection and overflow sentinel", () => {
  const user = { id: "u_multi", role: "user", active_x_user_id: " x_m1 " };
  const row = (id, preset = "xid_reviewer", custom = null, oversized = 0) => ({
    x_user_id: id, permission_preset: preset, custom_permission_keys_json: custom, oversized,
  });
  const resolve = (rows) => resolveXIdLinkReviewAuthorityReceipt(user, JSON.stringify(rows));
  assert.deepEqual(resolve([]), { allowed: false, actorXUserId: null });
  assert.deepEqual(resolve([row("x_staff"), row("x_m1", "custom", '["xid.link_requests"]')]),
    { allowed: true, actorXUserId: "x_m1" });
  assert.deepEqual(resolve([row("x_m1", "custom", "{bad"), row("x_staff")]),
    { allowed: true, actorXUserId: "x_staff" });
  assert.equal(resolveXIdLinkReviewAuthorityReceipt(user, null), null);
  assert.equal(resolve([row("x_m1", "custom", null, 1)]), null);
  assert.equal(resolve(Array.from({ length: 129 }, () => row("x_staff"))), null);
  // SQL only emits bounded raw ASCII IDs/presets and printable custom text.
  // A malformed decoded receipt must not become fast-path authority.
  for (const id of [" x_m1 ", "x_m1\n", "x_m1\u0000", "@x_m1", "x_m1\u00a0",
    "a".repeat(16), "", "x-é"]) {
    assert.throws(() => resolve([row(id)]), /Invalid X ID review authority receipt/);
  }
  for (const preset of ["XID_REVIEWER", "xid_reviewer\n", "xid_reviewer\u0000",
    "a".repeat(33), null]) {
    assert.throws(() => resolve([row("x_m1", preset)]), /Invalid X ID review authority receipt/);
  }
  for (const rows of [
    [row("x_m1", "xid_reviewer", "[]")],
    [row("x_m1", "custom", '["xid.link_requests"]\n')],
    [row("x_m1", "custom", '["xid.link_requests","漢"]')],
    [row("x_m1", "custom", '["xid.link_requests"]' + " ".repeat(8192))],
    [row("x_m1", "custom", '["xid.link_requests"]' + " ".repeat(4096)),
      row("x_a", "custom", "[]" + " ".repeat(4096))],
  ]) {
    assert.throws(() => resolve(rows), /Invalid X ID review authority receipt/);
  }
  assert.deepEqual(resolve([row("x_m1", "custom", '["xid.link_requests"]'.padEnd(8192, " "))]),
    { allowed: true, actorXUserId: "x_m1" });
  assert.deepEqual(resolve([row("x_m1", ""), row("x_staff", "unknown")]),
    { allowed: false, actorXUserId: null });
  for (const bad of ["{bad", "null", "{}", '[{"oversized":0}]', JSON.stringify([row("x_staff", "custom", null, 2)]),
    JSON.stringify(Array.from({ length: 130 }, () => row("x_staff"))), " ".repeat(65537), undefined]) {
    assert.throws(() => resolveXIdLinkReviewAuthorityReceipt(user, bad));
  }
});

test("SA-090/091 combined guard oversized authority fails closed within S3 (<= 3 reads, 0 writes)", async () => {
  for (const action of ["approve", "reject"]) {
    for (const mode of ["aggregate-custom-bytes", "staff-row-cap"]) {
      const sqlite = createSqlite();
      try {
        seedChapterWorld(sqlite);
        insert(sqlite, "session", { sessionToken: "tok_review_overflow", userId: "u_multi", expires: Date.now() + 3600000 });
        if (mode === "aggregate-custom-bytes") {
          for (let i = 0; i < 10; i++) {
            insert(sqlite, "events", { id: "large-permission-" + i, title: "Fixture " + i });
            insert(sqlite, "event_staff", {
              id: "large-staff-" + i, event_id: "large-permission-" + i, x_user_id: "x_staff",
              display_name: "Fixture", permission_preset: "custom",
              custom_permission_keys_json: JSON.stringify(["xid.link_requests", "fixture-" + i + "a".repeat(7000)]),
            });
          }
          insert(sqlite, "event_staff", { id: "chosen-x", event_id: "ev1", x_user_id: "x_m1", display_name: "Chosen", permission_preset: "xid_reviewer" });
        } else {
          for (let i = 0; i < 129; i++) {
            insert(sqlite, "events", { id: "cap-ev-" + i, title: "Cap " + i });
            insert(sqlite, "event_staff", {
              id: "cap-staff-" + i, event_id: "cap-ev-" + i, x_user_id: "x_staff",
              display_name: "Cap", permission_preset: "xid_reviewer",
            });
          }
        }
        insert(sqlite, "x_identity_requests", {
          id: "overflow-request", request_type: "new_link", requested_by_auth_user_id: "u_owner",
          requested_x_id: "candidate", status: "pending", requested_at: 10, updated_at: 10,
        });
        const d1 = atomicD1(sqlite);
        const app = new Hono();
        let wakes = 0;
        const loadWakeHost = async () => {
          wakes++;
          return { readEnv: () => null, readWaitUntil: () => null, readKv: () => null };
        };
        const guard = createXIdLinkRejectionCombinedGuard();
        app.route("/api/xid", action === "approve"
          ? createXIdLinkApprovalSnapshotHostRoutes(guard, { loadWakeHost })
          : createXIdLinkRejectionHostRoutes(guard, loadWakeHost));
        const site = "https://app.flamenode.example";
        const originalError = console.error;
        const logs = [];
        console.error = (...args) => logs.push(args);
        let response;
        try {
          response = await app.request(`${site}/api/xid/link-requests/overflow-request/${action}`, {
            method: "POST",
            headers: {
              Origin: site,
              Cookie: "__Secure-authjs.session-token=tok_review_overflow",
              "Content-Type": "application/json",
            },
            body: action === "approve" ? "{}" : JSON.stringify({ reason: "fixture" }),
          }, { DB: d1, NEXT_PUBLIC_SITE_URL: site });
        } finally {
          console.error = originalError;
        }
        const label = `${action}/${mode}`;
        assert.equal(response.status, 503, label);
        assert.equal(response.headers.get("cache-control"), "private, no-store", label);
        assert.deepEqual(await response.json(), { ok: false, message: "時間をおいて再試行してください。" }, label);
        assert.equal(d1.stats.reads, 2, `${label}: oversized authority fails closed without extra canonical reads`);
        assert.equal(d1.stats.batches, 0, `${label}: no mutation batch on oversized authority`);
        assert.equal(wakes, 0, label);
        assert.deepEqual(logs, [["[xid] review authorization failed"]], label);
        assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id='overflow-request'").get().status, "pending", label);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='overflow-request'").get().n, 0, label);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0, label);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM static_rebuild_queue").get().n, 0, label);
      } finally {
        sqlite.close();
      }
    }
  }
});

test("SA-091 authority receipt gates raw legacy links and JSON storage before aggregation", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const user = { id: "u_multi", role: "user", active_x_user_id: "x_m1" };
    insert(sqlite, "event_staff", {
      id: "legacy-guard-staff", event_id: "ev2", x_user_id: "x_m1",
      display_name: "Fixture", permission_preset: "custom", custom_permission_keys_json: '["xid.link_requests"]',
    });
    const raw = async () => {
      const rows = await createXIdLinkReviewAuthorityQuery(db, user.id);
      assert.equal(rows.length, 1);
      return rows[0].payload;
    };
    const parity = async (fallback) => {
      const payload = await raw();
      assert.equal(payload === null, fallback);
      const canonical = await authorizeXIdLinkRequestReview(db, user);
      const before = d1.stats.reads;
      assert.deepEqual(await resolveXIdLinkRequestAuthorizationCandidate(db, user),
        { allowed: canonical.allowed, actorXUserId: canonical.actorXUserId });
      assert.equal(d1.stats.reads - before, fallback ? 3 : 1);
    };
    const putCustom = (value) => sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json=? WHERE id='legacy-guard-staff'").run(value);
    await parity(false);
    for (const bytes of [8191, 8192, 8193]) {
      const base = '["xid.link_requests"]';
      putCustom(base + " ".repeat(bytes - base.length));
      await parity(bytes > 8192);
    }
    for (const bad of [Buffer.from('["xid.link_requests"]'), '["xid.link_requests","é"]', '["xid.link_requests"]\u0000']) {
      putCustom(bad);
      await parity(true);
    }
    putCustom('["xid.link_requests"]');
    // Preserve legacy semantics even for identifiers the native adapter
    // decodes differently: compare with actual canonical resolver, not a
    // hard-coded interpretation of invalid UTF-8 or embedded NUL.
    for (const hex of ["20786d", "786d007461696c", "786dff", "efbbbf786d"]) {
      sqlite.exec("INSERT INTO x_users(id,x_name,approval_status) VALUES(CAST(X'" + hex + "' AS TEXT),'fixture','approved')");
      sqlite.exec("INSERT INTO x_user_account_links(auth_user_id,x_user_id) VALUES('u_multi',CAST(X'" + hex + "' AS TEXT))");
      await parity(true);
      sqlite.exec("DELETE FROM x_user_account_links WHERE auth_user_id='u_multi' AND CAST(x_user_id AS BLOB)=X'" + hex + "'");
      sqlite.exec("DELETE FROM x_users WHERE CAST(id AS BLOB)=X'" + hex + "'");
    }
    await parity(false);
    assert.equal(d1.stats.batches, 0);
  } finally {
    sqlite.close();
  }
});

test("SA-091 unsafe custom BLOB cannot supersede earlier combined identity/CostGuard denial", async () => {
  for (const scenario of ["banned", "terms", "maintenance"]) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      insert(sqlite, "session", { sessionToken: "tok_legacy_gate", userId: "u_multi", expires: Date.now() + 3600000 });
      insert(sqlite, "event_staff", {
        id: "unsafe-custom", event_id: "ev2", x_user_id: "x_m1",
        display_name: "Fixture", permission_preset: "custom",
        custom_permission_keys_json: '["xid.link_requests"]',
      });
      sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json=? WHERE id='unsafe-custom'").run(Buffer.from('["xid.link_requests"]'));
      if (scenario === "banned") sqlite.exec("UPDATE user SET is_banned=1 WHERE id='u_multi'");
      if (scenario === "terms") sqlite.exec("UPDATE user SET is_tos_accepted=0 WHERE id='u_multi'");
      if (scenario === "maintenance") sqlite.exec("UPDATE system_settings SET operation_mode='maintenance' WHERE id='default'");
      insert(sqlite, "x_identity_requests", {
        id: "legacy-gate-request", request_type: "new_link", requested_by_auth_user_id: "u_owner",
        requested_x_id: "candidate", status: "pending", requested_at: 10, updated_at: 10,
      });
      const results = [];
      for (const combined of [false, true]) {
        const d1 = atomicD1(sqlite);
        const app = new Hono();
        let wakes = 0;
        app.route("/api/xid", createXIdLinkRejectionHostRoutes(
          combined ? createXIdLinkRejectionCombinedGuard() : xidWriteStack(), async () => {
            wakes++;
            throw new Error("unexpected wake");
          },
        ));
        const site = "https://app.flamenode.example";
        const response = await app.request(site + "/api/xid/link-requests/legacy-gate-request/reject", {
          method: "POST", headers: { Origin: site, Cookie: "__Secure-authjs.session-token=tok_legacy_gate", "Content-Type": "application/json" },
          body: "{}",
        }, { DB: d1, NEXT_PUBLIC_SITE_URL: site });
        assert.equal(response.status, scenario === "maintenance" ? 503 : 403, scenario);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        results.push(await response.json());
        assert.equal(d1.stats.reads, 2);
        assert.equal(d1.stats.batches, 0);
        assert.equal(wakes, 0);
      }
      assert.deepEqual(results[1], results[0], scenario + ": preserve earlier denial body");
      assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id='legacy-gate-request'").get().status, "pending");
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='legacy-gate-request'").get().n, 0);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0);
    } finally {
      sqlite.close();
    }
  }
});

test("SA-091 raw authority traversal sentinel precedes approval filtering and DISTINCT", async (t) => {
  for (const mode of ["pending-links", "duplicate-staff"]) {
    await t.test(mode, async () => {
      const sqlite = createSqlite();
      try {
        seedChapterWorld(sqlite);
        const d1 = atomicD1(sqlite);
        const db = drizzle(d1);
        const user = { id: "u_multi", role: "user", active_x_user_id: "x_m1" };
        insert(sqlite, "event_staff", {
          id: "raw-cap-reviewer", event_id: "ev2", x_user_id: "x_staff",
          display_name: "Reviewer", permission_preset: "xid_reviewer",
        });
        const check = async (fallback, actor) => {
          const rows = await createXIdLinkReviewAuthorityQuery(db, user.id);
          assert.equal(rows.length, 1);
          assert.equal(rows[0].payload === null, fallback);
          const canonical = await authorizeXIdLinkRequestReview(db, user);
          assert.deepEqual({ allowed: canonical.allowed, actorXUserId: canonical.actorXUserId },
            { allowed: true, actorXUserId: actor });
          const before = d1.stats.reads;
          assert.deepEqual(await resolveXIdLinkRequestAuthorizationCandidate(db, user),
            { allowed: true, actorXUserId: actor });
          assert.equal(d1.stats.reads - before, fallback ? 3 : 1);
          assert.equal(d1.stats.batches, 0);
        };
        const rawCount = () => mode === "pending-links"
          ? sqlite.prepare("SELECT COUNT(*) AS n FROM x_user_account_links WHERE auth_user_id=?").get(user.id).n
          : sqlite.prepare(`SELECT COUNT(*) AS n FROM event_staff s
              JOIN x_user_account_links l ON l.x_user_id=s.x_user_id
              JOIN x_users x ON x.id=l.x_user_id
              WHERE l.auth_user_id=? AND x.approval_status='approved'`).get(user.id).n;
        const add = i => {
          if (mode === "pending-links") {
            const id = "cap_p_" + String(i).padStart(3, "0");
            insert(sqlite, "x_users", { id, x_name: "Pending fixture", approval_status: "pending" });
            insert(sqlite, "x_user_account_links", { auth_user_id: user.id, x_user_id: id });
          } else {
            const id = "raw-cap-event-" + i;
            insert(sqlite, "events", { id, title: "Raw cap fixture" });
            insert(sqlite, "event_staff", {
              id: "raw-cap-staff-" + i, event_id: id, x_user_id: "x_staff",
              display_name: "Reviewer", permission_preset: "xid_reviewer",
            });
          }
        };
        const initial = rawCount();
        assert.ok(initial > 0 && initial < 128);
        for (let i = initial; i < 128; i++) add(i);
        assert.equal(rawCount(), 128);
        await check(false, "x_staff");
        add(128);
        assert.equal(rawCount(), 129);
        await check(true, "x_staff");
        // The fallback must still find a different, selected authorizing X.
        insert(sqlite, "event_staff", {
          id: "raw-cap-selected", event_id: "ev1", x_user_id: "x_m1",
          display_name: "Selected reviewer", permission_preset: "xid_reviewer",
        });
        await check(true, "x_m1");
      } finally {
        sqlite.close();
      }
    });
  }
});


test("SA-090 U05x-B1 existing-link approval preserves an existing account-link row", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "x_identity_requests", {
      id: "approve-existing-link",
      request_type: "existing_link",
      requested_by_auth_user_id: "u_owner",
      requested_x_id: "x_owner",
      status: "pending",
      requested_at: 10,
      updated_at: 10,
    });
    const beforeLink = sqlite.prepare(
      "SELECT * FROM x_user_account_links WHERE auth_user_id = ? AND x_user_id = ?",
    ).get("u_owner", "x_owner");
    const beforeXUser = sqlite.prepare("SELECT * FROM x_users WHERE id = ?").get("x_owner");
    assert.ok(beforeLink);
    assert.ok(beforeXUser);

    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const request = sqlite.prepare("SELECT * FROM x_identity_requests WHERE id = ?")
      .get("approve-existing-link");
    const prepared = await prepareXIdLinkApprovalMutation(db, {
      request,
      actorUserId: "u_admin",
      actorXUserId: null,
      now: 202,
      buildDm: async () => null,
      loadChannel: async () => ({ resolveActor: async () => null, build: async () => null }),
    });
    assert.equal(prepared.ok, true);
    if (!prepared.ok) throw new Error(prepared.message);
    assert.equal(prepared.submittedXUserId, "x_owner");
    assert.equal(prepared.bindTargetXUserId, "x_owner");
    assert.equal(prepared.notificationXUserId, "x_owner");
    assert.deepEqual(prepared.mutation.audits.map(row => row.table_name), ["x_identity_requests"]);
    assert.equal(prepared.mutation.notificationWakeSource, undefined);
    assert.equal(prepared.mutation.staticRebuildWakeSource, "admin");
    assert.equal(d1.stats.batches, 0, "preparation must not execute writes");

    const loadWakeHost = async () => ({
      readEnv: () => null,
      readWaitUntil: () => null,
      readKv: () => null,
    });
    await mutateWithAudit(db, prepared.mutation, loadWakeHost);

    assert.equal(d1.stats.batches, 1);
    const afterLink = sqlite.prepare(
      "SELECT * FROM x_user_account_links WHERE auth_user_id = ? AND x_user_id = ?",
    ).get("u_owner", "x_owner");
    const afterXUser = sqlite.prepare("SELECT * FROM x_users WHERE id = ?").get("x_owner");
    assert.deepEqual({ ...afterLink }, { ...beforeLink }, "existing link role/provenance must not be overwritten");
    assert.deepEqual({ ...afterXUser }, { ...beforeXUser }, "approved canonical X row must remain unchanged");
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM x_user_account_links WHERE auth_user_id = ? AND x_user_id = ?",
    ).get("u_owner", "x_owner").count, 1);
    assert.equal(sqlite.prepare(
      "SELECT status FROM x_identity_requests WHERE id = ?",
    ).get("approve-existing-link").status, "approved");
    assert.equal(sqlite.prepare(
      "SELECT slot_bind_status FROM x_identity_requests WHERE id = ?",
    ).get("approve-existing-link").slot_bind_status, "pending");
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE table_name = 'x_identity_requests' AND target_id = ?",
    ).get("approve-existing-link").count, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM notification_outbox").get().count, 0);
    const targets = sqlite.prepare(
      "SELECT target_type, target_id FROM static_rebuild_queue ORDER BY target_type, target_id",
    ).all().map(row => row.target_type + ":" + row.target_id);
    assert.deepEqual(targets, ["member_suggestions:global"]);
  } finally {
    sqlite.close();
  }
});


test("SA-090 U05x-B1: retained canonical approval and existing link are rechecked inside the identity batch", async () => {
  const cases = [
    { approved: true, linked: true, ok: true },
    { approved: true, linked: true, change: "UPDATE x_user_account_links SET link_role='manager' WHERE auth_user_id='u_owner' AND x_user_id='x_owner'", ok: true },
    { approved: true, linked: true, change: "UPDATE x_users SET x_name='Renamed' WHERE id='x_owner'", ok: true },
    { approved: true, linked: true, change: "DELETE FROM x_user_account_links WHERE auth_user_id='u_owner' AND x_user_id='x_owner'", ok: false },
    { approved: true, linked: true, change: "UPDATE x_users SET approval_status='rejected' WHERE id='x_owner'", ok: false },
    { approved: true, linked: false, ok: true },
    { approved: true, linked: false, change: "UPDATE x_users SET approval_status='rejected' WHERE id='x_owner'", ok: false },
    { approved: false, linked: true, ok: true },
    { approved: false, linked: true, change: "DELETE FROM x_user_account_links WHERE auth_user_id='u_owner' AND x_user_id='x_owner'", ok: false },
    { approved: false, linked: false, ok: true },
  ];
  const readsByInitialState = new Map();
  for (const requestType of ["existing_link", "new_link"]) {
    for (const scenario of cases) {
      const sqlite = createSqlite();
      try {
        seedChapterWorld(sqlite);
        if (!scenario.approved) sqlite.exec("UPDATE x_users SET approval_status='pending' WHERE id='x_owner'");
        if (!scenario.linked) sqlite.exec("DELETE FROM x_user_account_links WHERE auth_user_id='u_owner' AND x_user_id='x_owner'");
        insert(sqlite, "x_identity_requests", {
          id: "retained-approval-fence", request_type: requestType,
          requested_by_auth_user_id: "u_owner", requested_x_id: "x_owner",
          status: "pending", requested_at: 10, updated_at: 10,
        });
        const native = atomicD1(sqlite);
        const db = drizzle(native);
        const prepared = await prepareXIdLinkApprovalMutation(db, {
          request: sqlite.prepare("SELECT * FROM x_identity_requests WHERE id='retained-approval-fence'").get(),
          actorUserId: "u_admin", actorXUserId: null, now: 202,
          buildDm: async () => null,
          loadChannel: async () => ({ resolveActor: async () => null, build: async () => null }),
        });
        const label = requestType + " " + JSON.stringify(scenario);
        assert.equal(prepared.ok, true, label);
        assert.equal(prepared.mutation.preMutationAssertions?.length ?? 0,
          1, label + " canonical resolution always checked");
        assert.equal(native.stats.batches, 0);
        const key = requestType + "/" + scenario.approved + "/" + scenario.linked;
        if (!readsByInitialState.has(key)) readsByInitialState.set(key, native.stats.reads);
        assert.equal(native.stats.reads, readsByInitialState.get(key));
        if (scenario.change) sqlite.exec(scenario.change);
        const state = () => Object.fromEntries([
          "x_users", "x_user_account_links", "user", "x_identity_requests",
          "audit_logs", "notification_outbox", "static_rebuild_queue", "public_build_state",
        ].map(table => [table, sqlite.prepare("SELECT * FROM " + table + " ORDER BY rowid").all()]));
        const before = state();
        let wakes = 0;
        const wake = async () => {
          wakes++;
          return { readEnv: () => null, readWaitUntil: () => null, readKv: () => null };
        };
        if (scenario.ok) {
          await mutateWithAudit(db, prepared.mutation, wake);
          assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id='retained-approval-fence'").get().status, "approved");
          assert.equal(sqlite.prepare("SELECT approval_status FROM x_users WHERE id='x_owner'").get().approval_status, "approved");
          assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM x_user_account_links WHERE auth_user_id='u_owner' AND x_user_id='x_owner'").get().n, 1);
          if (scenario.linked) assert.deepEqual(state().x_user_account_links, before.x_user_account_links);
          if (scenario.approved) assert.deepEqual(state().x_users, before.x_users);
        } else {
          await assert.rejects(() => mutateWithAudit(db, prepared.mutation, wake), label);
          assert.deepEqual(state(), before, label + " atomic rollback");
          assert.equal(wakes, 0);
        }
        assert.equal(native.stats.batches, 1, label);
        assert.ok(native.stats.maxBinds <= 100, label);
      } finally { sqlite.close(); }
    }
  }
});

test("SA-090 U05x-B1 existing-link approval rejects a missing X user before notification preparation", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "x_identity_requests", {
      id: "approve-missing-existing-link",
      request_type: "existing_link",
      requested_by_auth_user_id: "u_owner",
      requested_x_id: "missing-x",
      status: "pending",
      requested_at: 10,
      updated_at: 10,
    });
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const request = sqlite.prepare("SELECT * FROM x_identity_requests WHERE id = ?")
      .get("approve-missing-existing-link");
    const auditCountBefore = sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs").get().count;
    let notificationCalls = 0;
    const prepared = await prepareXIdLinkApprovalMutation(db, {
      request,
      actorUserId: "u_admin",
      actorXUserId: null,
      now: 203,
      buildDm: async () => { notificationCalls++; return null; },
      loadChannel: async () => {
        notificationCalls++;
        return { resolveActor: async () => null, build: async () => null };
      },
    });
    assert.deepEqual(prepared, {
      ok: false,
      message: "既存連携申請の X ID が見つからないか、統合済みで無効です。",
    });
    assert.equal(notificationCalls, 0);
    assert.equal(d1.stats.batches, 0);
    assert.equal(sqlite.prepare(
      "SELECT status FROM x_identity_requests WHERE id = ?",
    ).get("approve-missing-existing-link").status, "pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs").get().count, auditCountBefore);
  } finally {
    sqlite.close();
  }
});


test("SA-090 U05x-B1c existing-link approval creates a missing owner link to an existing pending X", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    const beforeXUser = sqlite.prepare("SELECT * FROM x_users WHERE id = ?").get("x_pend");
    const beforeUser = sqlite.prepare("SELECT * FROM user WHERE id = ?").get("u_nox");
    assert.ok(beforeXUser);
    assert.equal(beforeXUser.approval_status, "pending");
    assert.ok(beforeUser);
    assert.equal(beforeUser.active_x_user_id, null);
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM x_user_account_links WHERE auth_user_id = ? AND x_user_id = ?",
    ).get("u_nox", "x_pend").count, 0);

    insert(sqlite, "x_identity_requests", {
      id: "approve-existing-link-missing-link",
      request_type: "existing_link",
      requested_by_auth_user_id: "u_nox",
      requested_x_id: "x_pend",
      status: "pending",
      requested_at: 10,
      updated_at: 10,
    });
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const request = sqlite.prepare("SELECT * FROM x_identity_requests WHERE id = ?")
      .get("approve-existing-link-missing-link");
    const prepared = await prepareXIdLinkApprovalMutation(db, {
      request,
      actorUserId: "u_admin",
      actorXUserId: null,
      now: 204,
      buildDm: async () => null,
      loadChannel: async () => ({ resolveActor: async () => null, build: async () => null }),
    });
    assert.equal(prepared.ok, true);
    if (!prepared.ok) throw new Error(prepared.message);
    assert.equal(prepared.submittedXUserId, "x_pend");
    assert.equal(prepared.bindTargetXUserId, "x_pend");
    assert.equal(prepared.notificationXUserId, "x_pend");
    assert.deepEqual(prepared.mutation.audits.map(row => row.table_name), [
      "x_users", "x_user_account_links", "user", "x_identity_requests",
    ]);
    assert.equal(prepared.mutation.notificationWakeSource, undefined);
    assert.equal(prepared.mutation.staticRebuildWakeSource, "admin");
    assert.equal(d1.stats.batches, 0, "preparation must not execute writes");
    assert.deepEqual({ ...sqlite.prepare("SELECT * FROM x_users WHERE id = ?").get("x_pend") }, { ...beforeXUser });
    assert.deepEqual({ ...sqlite.prepare("SELECT * FROM user WHERE id = ?").get("u_nox") }, { ...beforeUser });

    const loadWakeHost = async () => ({
      readEnv: () => null,
      readWaitUntil: () => null,
      readKv: () => null,
    });
    await mutateWithAudit(db, prepared.mutation, loadWakeHost);

    assert.equal(d1.stats.batches, 1);
    const afterXUser = sqlite.prepare("SELECT * FROM x_users WHERE id = ?").get("x_pend");
    const afterUser = sqlite.prepare("SELECT * FROM user WHERE id = ?").get("u_nox");
    const afterLink = sqlite.prepare(
      "SELECT * FROM x_user_account_links WHERE auth_user_id = ? AND x_user_id = ?",
    ).get("u_nox", "x_pend");
    assert.equal(afterXUser.approval_status, "approved");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM x_users WHERE id = ?").get("x_pend").count, 1);
    assert.equal(afterLink.link_role, "owner");
    assert.equal(afterLink.created_by_request_id, "approve-existing-link-missing-link");
    assert.equal(afterUser.active_x_user_id, "x_pend");
    assert.equal(sqlite.prepare(
      "SELECT status FROM x_identity_requests WHERE id = ?",
    ).get("approve-existing-link-missing-link").status, "approved");
    assert.equal(sqlite.prepare(
      "SELECT slot_bind_status FROM x_identity_requests WHERE id = ?",
    ).get("approve-existing-link-missing-link").slot_bind_status, "pending");
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM audit_logs WHERE context = 'x-identity-request' AND actor_user_id = 'u_admin'",
    ).get().count, 4);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM notification_outbox").get().count, 0);
    const targets = sqlite.prepare(
      "SELECT target_type, target_id FROM static_rebuild_queue ORDER BY target_type, target_id",
    ).all().map(row => row.target_type + ":" + row.target_id);
    assert.deepEqual(targets, ["member_suggestions:global", "user:x_pend", "users_index:global"]);
  } finally {
    sqlite.close();
  }
});


test("SA-090 U05x-B2 approval executor commits the identity decision before delegating the slot-bind receipt", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "x_identity_requests", {
      id: "approve-executor",
      request_type: "new_link",
      requested_by_auth_user_id: "u_nox",
      requested_x_id: "ExecutorX",
      status: "pending",
      requested_at: 10,
      updated_at: 10,
    });
    const d1 = atomicD1(sqlite);
    const db = drizzle(d1);
    const bindCalls = [];
    const outcome = await executeXIdLinkApproval(db, {
      requestId: "approve-executor",
      actorUserId: "u_admin",
      actorXUserId: null,
      now: () => 204,
      buildDm: async () => null,
      loadChannel: async () => ({ resolveActor: async () => null, build: async () => null }),
      loadWakeHost: async () => ({
        readEnv: () => null,
        readWaitUntil: () => null,
        readKv: () => null,
      }),
      bindSlots: async (_db, receipt) => {
        bindCalls.push(receipt);
        const row = sqlite.prepare("SELECT status, slot_bind_status FROM x_identity_requests WHERE id = ?")
          .get("approve-executor");
        assert.equal(row.status, "approved");
        assert.equal(row.slot_bind_status, "pending");
      },
    });
    assert.equal(outcome.status, 200);
    assert.deepEqual(outcome.body, { ok: true, message: "連携を承認しました。" });
    assert.equal(d1.stats.batches, 1);
    assert.equal(bindCalls.length, 1);
    assert.equal(bindCalls[0].prepared.submittedXUserId, "executorx");
    assert.equal(bindCalls[0].prepared.bindTargetXUserId, "executorx");
    assert.equal(bindCalls[0].prepared.requesterPostApprovalActiveX.activeXId, "executorx");
    assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id = ?").get("approve-executor").status, "approved");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE context = 'x-identity-request'").get().count, 4);
  } finally {
    sqlite.close();
  }
});


test("SA-090/091 decision receipts cannot bind or report a different request", async () => {
  const requestId = "expected-review";
  const correct = { id: requestId, request_type: "new_link", status: "approved", slot_bind_status: "pending" };
  const foreign = { ...correct, id: "different-review" };
  const terminal = { ...correct, slot_bind_status: "complete" };
  const cases = [
    { rows: [foreign] },
    { rows: [{ ...correct, status: "unknown" }] },
    { rows: [{ ...correct, status: null }] },
    { rows: [Object.defineProperty({ ...correct }, "status", {
      get() { throw new Error("untrusted status accessor"); },
    })] },
    { rows: [{ ...foreign, status: "pending" }] },
    { rows: [terminal, foreign] },
    { rows: [null] },
    { rows: [Object.create(terminal)] },
    { rows: [Object.defineProperty({ ...terminal }, "id", {
      get() { throw new Error("untrusted receipt accessor"); },
    })] },
    { rows: new Array(1) },
    { rows: null },
    { rows: [], expected: 404 },
  ];
  for (const decision of ["approve", "reject"]) {
    for (const reconcile of [false, true]) {
      for (const { rows, expected = 503 } of cases) {
        const reads = [], effects = [];
        const unexpected = () => {
          effects.push("unexpected");
          throw new Error("invalid receipt reached a side-effect port");
        };
        const db = {
          select(projection) {
            reads.push(projection);
            return { from: () => ({ where: () => ({
              limit: async () => {
                if (reconcile && reads.length === 1) throw new Error("Network connection lost.");
                if (reads.length > (reconcile ? 2 : 1)) throw new Error("unexpected retry");
                return rows;
              },
            }) }) };
          },
          insert: unexpected, update: unexpected, delete: unexpected, run: unexpected, batch: unexpected,
        };
        const input = {
          requestId, actorUserId: "u_admin", actorXUserId: null, reason: "review",
          buildDm: unexpected, loadChannel: unexpected, loadWakeHost: unexpected, bindSlots: unexpected,
        };
        const outcome = await (decision === "approve"
          ? executeXIdLinkApproval(db, input) : executeXIdLinkRejection(db, input));
        assert.equal(outcome.status, expected, decision + "/" + reconcile);
        assert.equal(outcome.body.ok, false);
        assert.equal(reads.length, reconcile ? 2 : 1, "no retry of an inconsistent receipt");
        assert.deepEqual(effects, [], "invalid receipt must not invoke side-effect ports");
        if (reconcile) assert.ok(Object.hasOwn(reads[1], "id"), "reconciliation projects exact identity");
      }
    }
  }
  // Approval must not turn a malformed slot-bind marker into a terminal success.
  for (const reconcile of [false, true]) {
    for (const row of [
      { ...correct, slot_bind_status: null },
      { ...correct, slot_bind_status: "unknown" },
      { ...correct, slot_bind_status: undefined },
      Object.defineProperty({ ...correct }, "slot_bind_status", {
        get() { throw new Error("untrusted slot-bind marker accessor"); },
      }),
    ]) {
      let reads = 0, effects = 0;
      const unexpected = () => { effects++; throw new Error("unexpected side effect"); };
      const db = {
        select() { return { from: () => ({ where: () => ({
          limit: async () => {
            reads++;
            if (reconcile && reads === 1) throw new Error("Network connection lost.");
            return [row];
          },
        }) }) }; },
        insert: unexpected, update: unexpected, delete: unexpected, run: unexpected, batch: unexpected,
      };
      const result = await executeXIdLinkApproval(db, {
        requestId, actorUserId: "u_admin", actorXUserId: null,
        buildDm: unexpected, loadChannel: unexpected, loadWakeHost: unexpected, bindSlots: unexpected,
      });
      assert.equal(result.status, 503);
      assert.equal(result.body.ok, false);
      assert.equal(reads, reconcile ? 2 : 1);
      assert.equal(effects, 0);
    }
  }
  // The combined rejection read also has to return the requested identity.
  let unexpectedReads = 0;
  const outcome = await executeXIdLinkRejection({
    select() { unexpectedReads++; throw new Error("foreign combined receipt must not trigger another read"); },
  }, {
    requestId, actorUserId: "u_admin", actorXUserId: null, reason: "review",
    loadRequest: async () => foreign,
    buildDm() { assert.fail("wrong request"); }, loadChannel() { assert.fail("wrong request"); },
    loadWakeHost() { assert.fail("wrong request"); },
  });
  assert.equal(outcome.status, 503);
  assert.equal(unexpectedReads, 0);
});

test("SA-090 U05x-B2 approval executor reconciles a lost commit acknowledgement without replaying identity writes", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "x_identity_requests", {
      id: "approve-lost-ack",
      request_type: "new_link",
      requested_by_auth_user_id: "u_nox",
      requested_x_id: "LostAckX",
      status: "pending",
      requested_at: 10,
      updated_at: 10,
    });
    const native = atomicD1(sqlite);
    let loseFirstAck = true;
    const d1 = {
      ...native,
      async batch(statements) {
        const result = await native.batch(statements);
        if (loseFirstAck) {
          loseFirstAck = false;
          throw new Error("Network connection lost.");
        }
        return result;
      },
    };
    const db = drizzle(d1);
    let dmCalls = 0;
    let channelLoads = 0;
    const bindCalls = [];
    const outcome = await executeXIdLinkApproval(db, {
      requestId: "approve-lost-ack",
      actorUserId: "u_admin",
      actorXUserId: null,
      now: () => 205,
      buildDm: async () => { dmCalls++; return null; },
      loadChannel: async () => {
        channelLoads++;
        return { resolveActor: async () => null, build: async () => null };
      },
      loadWakeHost: async () => ({
        readEnv: () => null,
        readWaitUntil: () => null,
        readKv: () => null,
      }),
      bindSlots: async (_db, receipt) => {
        bindCalls.push(receipt);
        assert.equal(receipt.request.status, "approved");
        assert.equal(receipt.request.slot_bind_status, "pending");
      },
    });
    assert.equal(outcome.status, 200);
    assert.deepEqual(outcome.body, { ok: true, message: "承認済み申請の予約枠反映を再試行しました。" });
    assert.equal(d1.stats.batches, 1, "the committed identity batch must never be replayed");
    assert.equal(dmCalls, 1);
    assert.equal(channelLoads, 1);
    assert.equal(bindCalls.length, 1);
    assert.equal(bindCalls[0].prepared, null, "the retry receives a fresh approved request, not the old mutation plan");
    assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id = ?").get("approve-lost-ack").status, "approved");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE context = 'x-identity-request'").get().count, 4);
  } finally {
    sqlite.close();
  }
});

test("SA-090 unmounted approval host wires request-scoped ports and preserves committed approval when slot binding remains pending", async () => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "session", {
      sessionToken: "tok_approval_host",
      userId: "u_admin",
      expires: Date.now() + 3_600_000,
    });
    insert(sqlite, "x_identity_requests", {
      id: "approval-host-bind-failure",
      request_type: "new_link",
      requested_by_auth_user_id: "u_nox",
      requested_x_id: "ApprovalHostX",
      status: "pending",
      requested_at: 10,
      updated_at: 10,
    });
    const d1 = atomicD1(sqlite);
    const app = new Hono();
    const site = "https://app.flamenode.example";
    const events = [];
    const bindReceipts = [];
    app.route("/api/xid", createXIdLinkApprovalHostRoutes(
      createXIdLinkRejectionCombinedGuard(),
      {
        buildDm: async (context, input) => {
          events.push(["build-dm", context.get("user")?.id, input.recipientUserId, input.type]);
          assert.equal(input.recipientUserId, "u_nox");
          assert.equal(input.type, "x_id_approved");
          return null;
        },
        loadChannel: async (context) => {
          events.push(["load-channel", context.get("user")?.id]);
          return {
            resolveActor: async (userId) => {
              events.push(["resolve-actor", userId]);
              return userId === "u_nox"
                ? { userId, discordId: null, discordName: null, activeXId: null, activeXName: null }
                : null;
            },
            build: async (channelInput) => {
              events.push(["build-channel", channelInput.template.requester?.activeXId]);
              assert.equal(channelInput.template.requester?.activeXId, "approvalhostx",
                "CURRENT overlays the newly selected Active X into the pre-commit requester actor");
              return null;
            },
          };
        },
        loadWakeHost: async (context) => {
          const current = sqlite.prepare(
            "SELECT status, slot_bind_status FROM x_identity_requests WHERE id = ?",
          ).get("approval-host-bind-failure");
          events.push(["load-wake-host", context.get("user")?.id, current.status, current.slot_bind_status]);
          return {
            readEnv: () => ({ QUEUE_DISPATCH_ENABLED: "0" }),
            readWaitUntil: () => null,
            readKv: () => null,
          };
        },
        bindSlots: async (context, db, receipt) => {
          const current = sqlite.prepare(
            "SELECT status, slot_bind_status FROM x_identity_requests WHERE id = ?",
          ).get("approval-host-bind-failure");
          events.push(["bind-slots", context.get("user")?.id, receipt.request.status, receipt.prepared === null,
            current.status, current.slot_bind_status]);
          bindReceipts.push(receipt);
          assert.equal(current.status, "approved", "identity/audit batch must commit before slot binding");
          assert.equal(current.slot_bind_status, "pending");
          throw new Error("fixture slot bind remains pending");
        },
        now: () => 206,
      },
    ));

    const response = await app.request(
      site + "/api/xid/link-requests/approval-host-bind-failure/approve",
      {
        method: "POST",
        headers: {
          Origin: site,
          Cookie: "__Secure-authjs.session-token=tok_approval_host",
          "Content-Type": "application/json",
        },
        body: "{}",
      },
      { DB: d1, NEXT_PUBLIC_SITE_URL: site },
    );
    assert.equal(response.status, 503);
    // Trace notification preparation before checking the batch. If the
    // generic 503 is still pre-commit, this identifies the last host port
    // reached without exposing provider exception text.
    const preparationKinds = new Set(["build-dm", "load-channel", "resolve-actor", "build-channel"]);
    assert.deepEqual(events.filter(([kind]) => preparationKinds.has(kind)), [
      ["build-dm", "u_admin", "u_nox", "x_id_approved"],
      ["load-channel", "u_admin"],
      ["resolve-actor", "u_nox"],
      ["resolve-actor", "u_admin"],
      ["build-channel", "approvalhostx"],
    ], "CURRENT prepares both actors in order, overlays the requester Active X and never replays notification preparation");
    // Assert durable state and bind receipts before checking the public
    // response. These distinguish pre-commit from post-commit bind retry.
    assert.equal(d1.stats.batches, 1, "identity approval/audit/outbox/rebuild batch must commit once");
    const committedRequest = sqlite.prepare(
      "SELECT status, slot_bind_status FROM x_identity_requests WHERE id = ?",
    ).get("approval-host-bind-failure");
    assert.deepEqual({ ...committedRequest }, { status: "approved", slot_bind_status: "pending" });
    assert.equal(bindReceipts.length, 2, "the failed bind is retried once from a fresh request read");
    assert.equal(bindReceipts[0].request.status, "pending");
    assert.ok(bindReceipts[0].prepared);
    assert.equal(bindReceipts[1].request.status, "approved");
    assert.equal(bindReceipts[1].prepared, null, "retry uses the fresh approved row, not the old plan");
    assert.deepEqual(await response.json(), {
      ok: false,
      message: "承認は完了しましたが、予約枠の反映は再試行待ちです。",
    });
    assert.equal(events.filter(([kind]) => kind === "load-wake-host").length, 1);
    assert.deepEqual(events.filter(([kind]) => kind === "load-wake-host").map(x => x.slice(1)), [
      ["u_admin", "approved", "pending"],
    ]);
    const request = sqlite.prepare(
      "SELECT status, slot_bind_status FROM x_identity_requests WHERE id = ?",
    ).get("approval-host-bind-failure");
    assert.deepEqual({ ...request }, { status: "approved", slot_bind_status: "pending" });
    // Four distinct targets are audited by the one identity batch; only
    // the request UPDATE itself has the request ID as its target_id.
    const auditTargets = sqlite.prepare(
      "SELECT table_name, target_id, operation FROM audit_logs WHERE context = 'x-identity-request' AND actor_user_id = 'u_admin'",
    ).all().map(row => [row.table_name, row.target_id, row.operation].join(":")).sort();
    assert.deepEqual(auditTargets, [
      "user:u_nox:UPDATE",
      "x_identity_requests:approval-host-bind-failure:UPDATE",
      "x_user_account_links:approvalhostx:u_nox:CREATE",
      "x_users:approvalhostx:CREATE",
    ].sort(), "exactly one audit per identity mutation, with no replay");
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM notification_outbox WHERE dedupe_key LIKE '%approval-host-bind-failure%'",
    ).get().count, 0);
  } finally {
    sqlite.close();
  }
});

test("SA-090 decision host commits approval and durable pending work without inline slot binding", async (t) => {
  for (const { enabled, actorUserId, actorXUserId, loseAck } of [
    { enabled: 1, actorUserId: "u_admin", actorXUserId: null, loseAck: false },
    { enabled: 0, actorUserId: "u_multi", actorXUserId: "x_staff", loseAck: true },
  ]) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      insert(sqlite, "event_staff", {
        id: "decision-staff", event_id: "ev2", x_user_id: "x_staff",
        display_name: "Decision reviewer", permission_preset: "xid_reviewer",
      });
      sqlite.prepare("UPDATE user SET is_notification_enabled=? WHERE id='u_nox'").run(enabled);
      insert(sqlite, "session", {
        sessionToken: "tok_snapshot_approval", userId: actorUserId, expires: Date.now() + 3_600_000,
      });
      insert(sqlite, "x_identity_requests", {
        id: "snapshot-host-request", request_type: "new_link", requested_by_auth_user_id: "u_nox",
        requested_x_id: "SnapshotX", status: "pending", requested_at: 10, updated_at: 10,
      });
      const native = atomicD1(sqlite);
      const dispatchReadCounts = [];
      const d1 = {
        ...native,
        async batch(statements) {
          dispatchReadCounts.push(native.stats.reads);
          const result = await native.batch(statements);
          if (loseAck) throw new Error("Network connection lost.");
          return result;
        },
      };
      const app = new Hono();
      const site = "https://app.flamenode.example";
      const outbox = () => sqlite.prepare("SELECT * FROM notification_outbox ORDER BY delivery_route,id").all();
      const request = () => sqlite.prepare(
        "SELECT status,slot_bind_status FROM x_identity_requests WHERE id='snapshot-host-request'",
      ).get();
      const effects = [];
      app.route("/api/xid", createXIdLinkApprovalSnapshotHostRoutes(
        createXIdLinkRejectionCombinedGuard(),
        {
          loadWakeHost: async (context) => {
            effects.push(["wake", context.env.DB === d1, context.get("user")?.id,
              request().status, outbox().length]);
            return {
              readEnv: () => ({ QUEUE_DISPATCH_ENABLED: "0" }),
              readWaitUntil: () => null,
              readKv: () => null,
            };
          },
          now: () => 206,
        },
      ));
      const post = (cookie, origin = site, body = "{}") => app.request(
        site + "/api/xid/link-requests/snapshot-host-request/approve", {
          method: "POST",
          headers: { Origin: origin, "Content-Type": "application/json", ...(cookie ? {
            Cookie: "__Secure-authjs.session-token=tok_snapshot_approval",
          } : {}) },
          body,
        }, { DB: d1, NEXT_PUBLIC_SITE_URL: site },
      );
      for (const [cookie, origin, body, expected] of [
        [false, site, "{}", 401],
        [true, "https://foreign.example", "{}", 403],
        [true, site, '{"actor_x_user_id":"spoof"}', 400],
      ]) {
        const denied = await post(cookie, origin, body);
        assert.equal(denied.status, expected);
        assert.equal(denied.headers.get("cache-control"), "private, no-store");
        assert.equal(request().status, "pending");
        assert.equal(d1.stats.batches, 0);
        assert.deepEqual(outbox(), []);
        assert.deepEqual(effects, []);
      }
      const readsBeforeDecision = d1.stats.reads;
      const response = await post(true);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        ok: true, message: "承認は完了しました。予約枠の反映は処理待ちです。",
      });
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const decisionReads = dispatchReadCounts[0] - readsBeforeDecision;
      t.diagnostic(`${actorUserId} standalone reads before decision batch: ${decisionReads}`);
      assertDecisionBudget(decisionReads, d1.stats.batches, actorUserId);
      assert.deepEqual({ ...request() }, { status: "approved", slot_bind_status: "pending" });
      const committed = outbox();
      assert.equal(committed.length, 1 + enabled);
      assert.deepEqual(committed.map(row => row.dedupe_key), [
        "xid_approve_webhook:snapshot-host-request",
        ...(enabled ? ["xid_approved:snapshot-host-request"] : []),
      ]);
      const channel = committed[0];
      assert.equal(channel.type, "discord_webhook");
      assert.equal(channel.recipient_user_id, actorUserId);
      const channelPayload = JSON.parse(channel.payload_json);
      assert.equal(channelPayload.url, "/admin/x-link-requests");
      assert.equal(channelPayload.thread_name, "[X ID承認] @snapshotx / @snapshotx");
      assert.deepEqual(channelPayload.allowed_mentions, { parse: [] });
      if (enabled) {
        assert.equal(committed[1].type, "x_id_approved");
        assert.equal(committed[1].recipient_user_id, "u_nox");
        assert.equal(JSON.parse(committed[1].payload_json).url, site + "/dashboard/settings");
      }
      const expectedEffects = loseAck ? [] : [["wake", true, actorUserId, "approved", 1 + enabled]];
      assert.deepEqual(effects, expectedEffects);
      const readAudits = () => sqlite.prepare(
        "SELECT table_name,target_id,operation,actor_x_user_id FROM audit_logs WHERE context='x-identity-request' AND actor_user_id=? ORDER BY table_name,target_id",
      ).all(actorUserId);
      const audits = readAudits();
      assert.equal(audits.length, 4);
      assert.ok(audits.every(row => row.actor_x_user_id === actorXUserId));
      // A repeated HTTP decision with work pending does not run continuation.
      sqlite.prepare("UPDATE user SET is_notification_enabled=? WHERE id='u_nox'").run(1 - enabled);
      const retry = await post(true);
      assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), {
        ok: true, message: "承認は完了しました。予約枠の反映は処理待ちです。",
      });
      assert.deepEqual(outbox(), committed);
      assert.equal(d1.stats.batches, 1);
      assert.deepEqual(effects, expectedEffects);
      assert.deepEqual(readAudits(), audits);
    } finally {
      sqlite.close();
    }
  }
});

test("SA-090 continuation reserves both page outcomes before writing the attempt", async () => {
  for (const { actorUserId, actorXUserId, maxCallerQueries } of [
    { actorUserId: "u_admin", actorXUserId: null, maxCallerQueries: 24 },
    { actorUserId: "u_multi", actorXUserId: "x_staff", maxCallerQueries: 22 },
  ]) {
    for (const empty of [false, true]) {
      const sqlite = createSqlite();
      try {
        seedChapterWorld(sqlite);
        insert(sqlite, "x_identity_requests", {
          id: "budget-bind", request_type: "existing_link", requested_by_auth_user_id: "u_owner",
          requested_x_id: "x_owner", status: "approved", slot_bind_status: "pending",
          requested_at: 10, updated_at: 10, slot_bind_updated_at: 10,
        });
        if (!empty) {
          for (let index = 0; index < 3; index++) {
            insert(sqlite, "slots", {
              id: "budget-slot-" + index, event_id: "ev1", reserved_by_user_id: "u_owner",
              reserved_x_id_snapshot: "x_owner", status: "reserved",
              sort_order: index, start_time: index, updated_at: 10, version: 1,
            });
          }
        }
        const marker = () => sqlite.prepare(
          "SELECT slot_bind_status, slot_bind_attempt_count, slot_bind_updated_at FROM x_identity_requests WHERE id='budget-bind'",
        ).get();
        const auditCount = () => sqlite.prepare("SELECT count(*) AS n FROM audit_logs").get().n;
        const initial = marker();
        let wakeLoads = 0;
        async function invoke(reserve) {
          const d1 = atomicD1(sqlite);
          const outcome = await executeXIdSlotBindContinuation(drizzle(d1), {
            requestId: "budget-bind", actorUserId, actorXUserId, now: 20,
            callerQueryCountBeforeRead: reserve,
            loadWakeHost: async () => {
              wakeLoads++;
              return { readEnv: () => null, readWaitUntil: () => null, readKv: () => null };
            },
          });
          return { outcome, reads: d1.stats.reads, batches: d1.stats.batches, statements: d1.stats.batchStatements };
        }
        // The one-over case can afford a page write, but not an empty page
        // followed by the fresh guarded completion. A much larger reserve
        // can still afford the attempt alone.
        for (const reserve of [40, maxCallerQueries + 1]) {
          assert.deepEqual(await invoke(reserve), {
            outcome: { kind: "deferred", reason: "budget" }, reads: 1, batches: 0, statements: 0,
          });
          assert.deepEqual(marker(), initial);
          assert.equal(auditCount(), 0);
          assert.equal(wakeLoads, 0);
        }
        const admitted = await invoke(maxCallerQueries);
        assert.equal(admitted.outcome.kind, empty ? "complete" : "progress");
        assert.equal(admitted.batches, 2);
        const total = maxCallerQueries + admitted.reads + admitted.statements;
        assert.equal(total, empty ? 50 : 48);
        assert.equal(marker().slot_bind_attempt_count, 1);
        assert.equal(marker().slot_bind_status, empty ? "complete" : "pending");
        assert.equal(auditCount(), empty ? 2 : 4);
        if (empty) {
          // A terminal marker is still observable without reserving another
          // page or reopening the work.
          assert.deepEqual(await invoke(40), {
            outcome: { kind: "complete" }, reads: 1, batches: 0, statements: 0,
          });
          assert.equal(auditCount(), 2);
        }
      } finally {
        sqlite.close();
      }
    }
  }
});

test("SA-090 separate continuation resumes approved work after an ambiguous attempt, page and completion", async (t) => {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "x_identity_requests", {
      id: "continue-bind", request_type: "existing_link", requested_by_auth_user_id: "u_owner",
      requested_x_id: "x_owner", status: "approved", slot_bind_status: "pending",
      requested_at: 10, updated_at: 10, slot_bind_updated_at: 10,
    });
    for (let index = 0; index < 36; index++) {
      insert(sqlite, "slots", {
        id: "continuation-slot-" + index,
        event_id: index % 2 === 0 ? "ev1" : "ev2",
        reserved_by_user_id: "u_owner",
        reserved_x_id_snapshot: index === 34 ? null : index === 35 ? "other" : "x_owner",
        status: "reserved", start_time: index, sort_order: index, updated_at: 10, version: 1,
      });
    }
    const marker = () => sqlite.prepare(
      "SELECT slot_bind_status AS status, slot_bind_attempt_count AS attempts FROM x_identity_requests WHERE id='continue-bind'",
    ).get();
    const boundCount = () => sqlite.prepare("SELECT count(*) AS n FROM slots WHERE x_user_id='x_owner'").get().n;
    const generation = () => sqlite.prepare("SELECT requested_at FROM public_build_state WHERE id=1").get().requested_at;
    let now = 220;
    const executedQueryCounts = [];
    async function invoke({ failBatch, committed = true, caller = 0, beforeBatch } = {}) {
      const native = atomicD1(sqlite);
      let batchNumber = 0;
      const db = drizzle({
        ...native,
        async batch(statements) {
          batchNumber++;
          beforeBatch?.(batchNumber);
          if (batchNumber === failBatch && !committed) throw Error("Network connection lost.");
          const result = await native.batch(statements);
          if (batchNumber === failBatch) throw Error("Network connection lost.");
          return result;
        },
      });
      const outcome = await executeXIdSlotBindContinuation(db, {
        requestId: "continue-bind", actorUserId: "u_admin", actorXUserId: null,
        now: now++, callerQueryCountBeforeRead: caller, loadWakeHost: async () => { throw Error("no wake"); },
      });
      const executedQueries = native.stats.reads + native.stats.batchStatements;
      executedQueryCounts.push(executedQueries);
      assert.ok(caller + executedQueries <= 50,
        JSON.stringify({ outcome, caller, reads: native.stats.reads, batchStatements: native.stats.batchStatements }));
      assert.ok(batchNumber <= 2);
      return outcome;
    }
    assert.deepEqual(await invoke({ caller: 50 }), { kind: "deferred", reason: "budget" });
    assert.deepEqual(await invoke({ failBatch: 1, committed: false }), { kind: "outcome_unknown", stage: "attempt" });
    assert.equal(marker().attempts, 0);
    assert.deepEqual(await invoke({ failBatch: 1 }), { kind: "outcome_unknown", stage: "attempt" });
    assert.equal(marker().attempts, 1);
    assert.equal(boundCount(), 0);
    assert.deepEqual(await invoke({ beforeBatch(batch) {
      if (batch === 2) sqlite.exec("UPDATE x_identity_requests SET slot_bind_attempt_count=3 WHERE id='continue-bind'");
    } }), { kind: "outcome_unknown", stage: "page" });
    assert.equal(boundCount(), 0);
    assert.deepEqual(await invoke({ failBatch: 2, committed: false }), { kind: "outcome_unknown", stage: "page" });
    assert.equal(boundCount(), 0);

    const startingGeneration = generation();
    assert.deepEqual(await invoke({ failBatch: 2 }), { kind: "outcome_unknown", stage: "page" });
    assert.ok(boundCount() > 0 && boundCount() < 35);
    const generationAfterFirstPage = generation();
    assert.ok(generationAfterFirstPage > startingGeneration);
    assert.equal(marker().status, "pending");
    for (let page = 0; page < 12 && boundCount() < 35; page++) {
      const before = boundCount();
      const outcome = await invoke();
      assert.equal(outcome.kind, "progress");
      assert.ok(boundCount() > before);
    }
    assert.equal(boundCount(), 35);
    assert.equal(marker().status, "pending");
    assert.deepEqual(await invoke({ failBatch: 2, committed: false }), { kind: "outcome_unknown", stage: "completion" });
    assert.equal(marker().status, "pending");
    assert.deepEqual(await invoke({ failBatch: 2 }), { kind: "outcome_unknown", stage: "completion" });
    assert.equal(marker().status, "complete");
    const complete = marker();
    assert.deepEqual(await invoke(), { kind: "complete" });
    assert.deepEqual(marker(), complete);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM slots WHERE version=2 AND x_user_id='x_owner'").get().n, 35);
    assert.equal(sqlite.prepare("SELECT version FROM slots WHERE id='continuation-slot-35'").get().version, 1);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM audit_logs WHERE table_name='slots'").get().n, 35);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM audit_logs WHERE target_id='continue-bind' AND json_extract(after_json,'$.slot_bind_status')='complete'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM static_rebuild_queue WHERE target_type='event_slots'").get().n, 2);
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notification_outbox").get().n, 0);
    t.diagnostic(`Continuation fixture maximum executed D1 logical statements per invocation: ${Math.max(...executedQueryCounts)}`);
  } finally {
    sqlite.close();
  }
});

test("SA-090 snapshot ports enforce #716 raw overflow, outer-quote overflow, row cap and emailVerified hydration", async () => {
  for (const [label, mutator] of [
    ["raw >58KiB", (sqlite) => sqlite.prepare("UPDATE x_identity_requests SET restore_snapshot_json=? WHERE id='req-raw'").run("a".repeat(60 * 1024))],
    ["embedded NUL", (sqlite) => sqlite.prepare("UPDATE x_identity_requests SET restore_snapshot_json=CAST(X'610062' AS TEXT) WHERE id='req-raw'").run()],
    ["outer-quote expansion", (sqlite) => sqlite.prepare("UPDATE x_identity_requests SET restore_snapshot_json=? WHERE id='req-raw'").run('"'.repeat(34 * 1024))],
  ]) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      insert(sqlite, "x_identity_requests", {
        id: "req-raw", request_type: "new_link", requested_by_auth_user_id: "u_nox",
        requested_x_id: "newx", status: "pending", requested_at: 10, updated_at: 10,
      });
      mutator(sqlite);
      const d1 = atomicD1(sqlite);
      const db = drizzle(d1);
      const ports = createXIdLinkApprovalSnapshotPorts(db, { siteUrl: "https://app.flamenode.example" }, "u_admin");
      await assert.rejects(() => ports.loadRequest("req-raw"), /snapshot rejected/, label);
      assert.equal(d1.stats.reads, 1, `${label}: single bounded read only`);
      assert.equal(d1.stats.batches, 0, `${label}: zero batches`);
    } finally {
      sqlite.close();
    }
  }

  {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      insert(sqlite, "x_identity_requests", {
        id: "req-cap", request_type: "new_link", requested_by_auth_user_id: "u_nox",
        requested_x_id: "capx", status: "pending", requested_at: 10, updated_at: 10,
      });
      for (let i = 0; i < 17; i += 1) {
        insert(sqlite, "x_identity_requests", {
          id: `sib-${i}`, request_type: "new_link", requested_by_auth_user_id: "u_nox",
          requested_x_id: "capx", status: "pending", requested_at: 10, updated_at: 10,
        });
      }
      const d1 = atomicD1(sqlite);
      const db = drizzle(d1);
      const ports = createXIdLinkApprovalSnapshotPorts(db, { siteUrl: "https://app.flamenode.example" }, "u_admin");
      await assert.rejects(() => ports.loadRequest("req-cap"), /row_overflow/);
      assert.equal(d1.stats.reads, 1);
      assert.equal(d1.stats.batches, 0);
    } finally {
      sqlite.close();
    }
  }

  {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      const verifiedMs = 1730000000000;
      sqlite.prepare("UPDATE user SET emailVerified=?, active_x_user_id=NULL WHERE id='u_nox'").run(verifiedMs);
      insert(sqlite, "x_identity_requests", {
        id: "req-ev", request_type: "new_link", requested_by_auth_user_id: "u_nox",
        requested_x_id: "evx", status: "pending", requested_at: 10, updated_at: 10,
      });
      const d1 = atomicD1(sqlite);
      const db = drizzle(d1);
      const ports = createXIdLinkApprovalSnapshotPorts(db, { siteUrl: "https://app.flamenode.example" }, "u_admin");
      const req = await ports.loadRequest("req-ev");
      assert.equal(req?.id, "req-ev");
      const snap = ports.consumeApprovalSnapshot("req-ev");
      assert.ok(snap.requesterUser?.emailVerified instanceof Date);
      assert.equal(snap.requesterUser?.emailVerified.getTime(), verifiedMs);
      assert.equal(d1.stats.reads, 1);
      assert.equal(d1.stats.batches, 0);
    } finally {
      sqlite.close();
    }
  }
});

test("SA-090 decision host enforces bounded pre-reads and 1 audited batch across new_link, existing_link and alias", async () => {
  const cases = [
    { requestType: "new_link", actorUserId: "u_admin", expectedReads: 3 },
    { requestType: "existing_link", actorUserId: "u_admin", expectedReads: 3 },
    { requestType: "alias", actorUserId: "u_admin", expectedReads: 3 },
    // Characterize normal reads independently of the S3 acceptance ceiling.
    { requestType: "new_link", actorUserId: "u_multi", expectedReads: 3 },
    { requestType: "existing_link", actorUserId: "u_multi", expectedReads: 3 },
    { requestType: "alias", actorUserId: "u_multi", expectedReads: 3 },
  ];
  for (const { requestType, actorUserId, expectedReads } of cases) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      insert(sqlite, "event_staff", {
        id: "decision-staff", event_id: "ev2", x_user_id: "x_staff",
        display_name: "Decision reviewer", permission_preset: "xid_reviewer",
      });
      insert(sqlite, "session", {
        sessionToken: "tok_s3_approve", userId: actorUserId, expires: Date.now() + 3_600_000,
      });
      if (requestType === "existing_link") {
        insert(sqlite, "x_users", { id: "existx", x_name: "Exist X", approval_status: "pending" });
      }
      if (requestType === "alias") {
        insert(sqlite, "x_users", { id: "ownerx", x_name: "Owner X", approval_status: "approved" });
        insert(sqlite, "x_user_account_links", {
          x_user_id: "ownerx", auth_user_id: "u_nox", link_role: "owner", created_at: 1, updated_at: 1,
        });
      }
      insert(sqlite, "x_identity_requests", {
        id: "req-s3",
        request_type: requestType,
        requested_by_auth_user_id: "u_nox",
        requested_x_id: requestType === "existing_link" ? "existx" : requestType === "alias" ? "aliasx" : "freshx",
        target_x_user_id: requestType === "alias" ? "ownerx" : null,
        status: "pending",
        requested_at: 10,
        updated_at: 10,
      });

      const native = atomicD1(sqlite);
      const dispatchReadCounts = [];
      const d1 = {
        ...native,
        async batch(statements) {
          dispatchReadCounts.push(native.stats.reads);
          return native.batch(statements);
        },
      };
      const app = new Hono();
      const site = "https://app.flamenode.example";
      app.route("/api/xid", createXIdLinkApprovalSnapshotHostRoutes(
        createXIdLinkRejectionCombinedGuard(),
        {
          loadWakeHost: async () => ({
            readEnv: () => ({ QUEUE_DISPATCH_ENABLED: "0" }),
            readWaitUntil: () => null,
            readKv: () => null,
          }),
          now: () => 206,
        },
      ));
      const res = await app.request(`${site}/api/xid/link-requests/req-s3/approve`, {
        method: "POST",
        headers: {
          Origin: site,
          "Content-Type": "application/json",
          Cookie: "__Secure-authjs.session-token=tok_s3_approve",
        },
        body: "{}",
      }, { DB: d1, NEXT_PUBLIC_SITE_URL: site });

      assert.equal(res.status, 200, `${actorUserId}/${requestType}`);
      assertDecisionBudget(dispatchReadCounts[0], d1.stats.batches, actorUserId + "/" + requestType);
      assert.equal(dispatchReadCounts[0], expectedReads, `${actorUserId}/${requestType}: pre-reads`);
      assert.equal(native.stats.reads, expectedReads, `${actorUserId}/${requestType}: no post-batch reads`);
    } finally {
      sqlite.close();
    }
  }
});

function assertDecisionBudget(reads, batches, label) {
  assert.ok(Number.isInteger(reads) && reads >= 0 && reads <= 3,
    `${label}: S3 allows at most 3 reads before dispatch, got ${reads}`);
  assert.equal(batches, 1, label + ": exactly one decision batch");
}

// Inject an independent commit after every guard, snapshot and audit pre-read.
// The injected change must survive, but no decision side effect may survive it.
async function raceDecision({ action, change, actor = "u_multi", custom = false, existing = false }) {
  const sqlite = createSqlite();
  try {
    seedChapterWorld(sqlite);
    insert(sqlite, "event_staff", {
      id: "review-grant", event_id: "ev2", x_user_id: "x_staff", display_name: "Reviewer",
      permission_preset: custom ? "custom" : "xid_reviewer",
      custom_permission_keys_json: custom ? '["xid.link_requests"]' : null,
    });
    insert(sqlite, "session", { sessionToken: "race", userId: actor, expires: Date.now() + 3600000 });
    if (existing) insert(sqlite, "x_user_aliases", { alias_x_id: "oldname", x_user_id: "x_owner" });
    insert(sqlite, "x_identity_requests", {
      id: "review-race", request_type: existing ? "existing_link" : "new_link",
      requested_by_auth_user_id: "u_nox", requested_x_id: "oldname",
      status: "pending", requested_at: 10, updated_at: 10,
    });
    const state = () => Object.fromEntries([
      "user", "x_identity_requests", "x_users", "x_user_aliases", "x_user_account_links",
      "event_staff", "audit_logs", "notification_outbox", "static_rebuild_queue", "public_build_state",
    ].map(table => [table, sqlite.prepare("SELECT * FROM " + table + " ORDER BY rowid").all()]));
    const native = atomicD1(sqlite);
    let before, reads, wakes = 0;
    const db = {
      ...native,
      async batch(statements) {
        reads = native.stats.reads;
        if (change) sqlite.exec(change);
        before = state();
        return native.batch(statements);
      },
    };
    const loadWakeHost = async () => {
      wakes++;
      return { readEnv: () => null, readWaitUntil: () => null, readKv: () => null };
    };
    const app = new Hono();
    const guard = createXIdLinkRejectionCombinedGuard();
    app.route("/api/xid", action === "approve"
      ? createXIdLinkApprovalSnapshotHostRoutes(guard, { loadWakeHost })
      : createXIdLinkRejectionHostRoutes(guard, loadWakeHost));
    const site = "https://app.flamenode.example";
    const response = await app.request(site + "/api/xid/link-requests/review-race/" + action, {
      method: "POST", body: "{}",
      headers: { Origin: site, "Content-Type": "application/json", Cookie: "__Secure-authjs.session-token=race" },
    }, { DB: db, NEXT_PUBLIC_SITE_URL: site });
    assert.ok(before, "race must reach the batch");
    assert.equal(native.stats.batches, 1);
    if (change) {
      assert.equal(response.status, 503);
      assert.equal((await response.json()).ok, false);
      assert.deepEqual(state(), before);
      assert.equal(wakes, 0);
    } else {
      assert.equal(response.status, 200);
      assert.equal(wakes, 1);
      assert.equal(state().audit_logs.at(-1).actor_x_user_id, "x_staff");
      assertDecisionBudget(reads, native.stats.batches, action);
    }
  } finally {
    sqlite.close();
  }
}

test("SA-090 canonical resolution is still unique and unchanged at commit", async t => {
  for (const [name, existing, change] of [
    ["stable alias", true, null],
    ["removed alias", true, "DELETE FROM x_user_aliases WHERE alias_x_id='oldname'"],
    ["retargeted alias", true, "UPDATE x_user_aliases SET x_user_id='x_other' WHERE alias_x_id='oldname'"],
    ["new alias collision", false, "INSERT INTO x_user_aliases (alias_x_id,x_user_id) VALUES ('oldname','x_owner')"],
    ["new direct collision", true, "INSERT INTO x_users (id,x_name,approval_status) VALUES ('oldname','New','approved')"],
    ["duplicate canonical target", true, "INSERT INTO x_users (id,x_name,approval_status) VALUES ('X_OWNER','Duplicate','approved')"],
  ]) await t.test(name, () => raceDecision({ action: "approve", existing, change }));
});

for (const action of ["approve", "reject"]) {
  test("SA-090/091 commit-time authority: " + action, async t => {
    for (const [name, options] of [
      ["custom grant", { custom: true }],
      ["staff removed", { change: "DELETE FROM event_staff WHERE id='review-grant'" }],
      ["staff downgraded", { change: "UPDATE event_staff SET permission_preset='reviewer' WHERE id='review-grant'" }],
      ["custom grant revoked", { custom: true, change: "UPDATE event_staff SET custom_permission_keys_json='[]' WHERE id='review-grant'" }],
      ["granting X unlinked", { change: "DELETE FROM x_user_account_links WHERE auth_user_id='u_multi' AND x_user_id='x_staff'" }],
      ["granting X unapproved", { change: "UPDATE x_users SET approval_status='pending' WHERE id='x_staff'" }],
      ["admin demoted", { actor: "u_admin", change: "UPDATE user SET role='user' WHERE id='u_admin'" }],
      ["reviewer banned", { change: "UPDATE user SET is_banned=1 WHERE id='u_multi'" }],
    ]) await t.test(name, () => raceDecision({ action, ...options }));
  });
}

test("SA-090/091 mounted on main Hono app enforce S3 (<= 3 pre-reads + 1 batch) and fail-closed security", async () => {
  const site = "https://app.flamenode.example";
  for (const scenario of [
    { name: "SA-090 admin approve", action: "approve", user: "u_admin", status: 200, reads: 3, batches: 1, actorX: null },
    { name: "SA-090 staff approve", action: "approve", user: "u_multi", status: 200, reads: 3, batches: 1, actorX: "x_staff" },
    { name: "SA-091 admin reject", action: "reject", user: "u_admin", status: 200, reads: 3, batches: 1, actorX: null },
    { name: "SA-091 staff reject", action: "reject", user: "u_multi", status: 200, reads: 3, batches: 1, actorX: "x_staff" },
    { name: "SA-090 unauthorized staff", action: "approve", user: "u_other", status: 403, reads: 2, batches: 0 },
    { name: "SA-091 unauthorized staff", action: "reject", user: "u_other", status: 403, reads: 2, batches: 0 },
    { name: "SA-090 anonymous", action: "approve", user: null, status: 401, reads: 0, batches: 0 },
    { name: "SA-091 cross-origin", action: "reject", user: "u_admin", crossOrigin: true, status: 403, reads: 0, batches: 0 },
    { name: "SA-090 oversized authority", action: "approve", user: "u_multi", overflow: true, status: 503, reads: 2, batches: 0 },
    { name: "SA-091 oversized authority", action: "reject", user: "u_multi", overflow: true, status: 503, reads: 2, batches: 0 },
  ]) {
    const sqlite = createSqlite();
    try {
      seedChapterWorld(sqlite);
      insert(sqlite, "event_staff", {
        id: "mounted-reviewer", event_id: "ev2", x_user_id: "x_staff",
        display_name: "Mounted reviewer", permission_preset: "xid_reviewer",
      });
      if (scenario.overflow) {
        for (let i = 0; i < 10; i++) {
          insert(sqlite, "events", { id: "mounted-ov-" + i, title: "Overflow " + i });
          insert(sqlite, "event_staff", {
            id: "mounted-ov-staff-" + i, event_id: "mounted-ov-" + i, x_user_id: "x_staff",
            display_name: "Overflow", permission_preset: "custom",
            custom_permission_keys_json: JSON.stringify(["xid.link_requests", "pad-" + i + "a".repeat(7000)]),
          });
        }
      }
      if (scenario.user) {
        insert(sqlite, "session", {
          sessionToken: "tok_mounted_review", userId: scenario.user, expires: Date.now() + 3_600_000,
        });
      }
      insert(sqlite, "x_identity_requests", {
        id: "mounted-req-1", request_type: "new_link", requested_by_auth_user_id: "u_nox",
        requested_x_id: "MountedX", status: "pending", requested_at: 10, updated_at: 10,
      });
      const d1 = atomicD1(sqlite);
      const originalError = console.error;
      if (scenario.overflow) console.error = () => {};
      let res;
      try {
        res = await mountedApiApp.request(`${site}/api/xid/link-requests/mounted-req-1/${scenario.action}`, {
          method: "POST",
          headers: {
            Origin: scenario.crossOrigin ? "https://evil.example" : site,
            "Content-Type": "application/json",
            ...(scenario.user ? { Cookie: "__Secure-authjs.session-token=tok_mounted_review" } : {}),
          },
          body: scenario.action === "approve" ? "{}" : JSON.stringify({ reason: "mounted check" }),
        }, { DB: d1, NEXT_PUBLIC_SITE_URL: site });
      } finally {
        console.error = originalError;
      }
      assert.equal(res.status, scenario.status, scenario.name);
      assert.equal(res.headers.get("cache-control"), "private, no-store", scenario.name);
      assert.equal(d1.stats.reads, scenario.reads, `${scenario.name}: pre-reads`);
      assert.equal(d1.stats.batches, scenario.batches, `${scenario.name}: batches`);
      if (scenario.batches === 1) {
        assertDecisionBudget(d1.stats.reads, d1.stats.batches, scenario.name);
        const reqRow = sqlite.prepare("SELECT status, slot_bind_status FROM x_identity_requests WHERE id='mounted-req-1'").get();
        assert.equal(reqRow.status, scenario.action === "approve" ? "approved" : "rejected", scenario.name);
        if (scenario.action === "approve") assert.equal(reqRow.slot_bind_status, "pending", scenario.name);
        const audit = sqlite.prepare("SELECT actor_user_id, actor_x_user_id FROM audit_logs WHERE table_name='x_identity_requests' AND target_id='mounted-req-1'").get();
        assert.equal(audit.actor_user_id, scenario.user, scenario.name);
        assert.equal(audit.actor_x_user_id, scenario.actorX, scenario.name);
      } else {
        assert.equal(sqlite.prepare("SELECT status FROM x_identity_requests WHERE id='mounted-req-1'").get().status, "pending", scenario.name);
        assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 0, scenario.name);
      }
    } finally {
      sqlite.close();
    }
  }

  // Non-POST methods must preserve 404 semantics without touching D1.
  const getApprove = await mountedApiApp.request(`${site}/api/xid/link-requests/mounted-req-1/approve`, { method: "GET" });
  const getReject = await mountedApiApp.request(`${site}/api/xid/link-requests/mounted-req-1/reject`, { method: "GET" });
  assert.equal(getApprove.status, 404);
  assert.equal(getReject.status, 404);
});
