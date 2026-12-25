import assert from "node:assert/strict";
import { test } from "node:test";
import { createSqlite, insert, runUnderRootTsx } from "./support/personalHarness.mjs";
import { seed } from "./support/adminReadSeed.mjs";

// MIG-0638 parity & atomicity suite: RH-004 PATCH /data, RH-005 POST /data,
// RH-006 DELETE /data, RH-008 POST /import, plus F-1 (/export?page=) and F-5.
if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") {
        return { url: "data:text/javascript,export%20{}", shortCircuit: true };
      }
      const resolved = nextResolve(specifier, context);
      if (resolved.url.endsWith("/src/lib/admin/spreadsheet/guard.ts")) {
        const stub =
          "export const isAdminSpreadsheetEnabled=()=>true;" +
          'export const requireAdminSpreadsheetApi=async()=>({ok:true,session:{userId:"u_root"}});' +
          'export const requireAdminSpreadsheetWriteApi=async()=>({ok:true,session:{userId:"u_root"}});';
        return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
      }
      return resolved;
    },
  });

  const { app } = await import("../src/app.ts");
  const { Hono } = await import("hono");
  const { invalidateSpreadsheetCaches } = await import("../src/routes/admin/spreadsheet/catalog.ts");
  const {
    createSpreadsheetWriteParityRoutes,
    invalidateSpreadsheetWriteCaches,
    resolveSpreadsheetWriteTableContext,
    spreadsheetV1Admission,
  } = await import("../src/routes/admin/spreadsheet/write.ts");
  const { createSpreadsheetImportParityRoutes } = await import("../src/routes/admin/spreadsheet/import.ts");
  const { buildSpreadsheetAuditHistoryLookup, classifySpreadsheetAuditHistoryCandidate } =
    await import("../src/routes/admin/spreadsheet/auditTargetId.ts");
  const parityApp = new Hono();
  parityApp.route("/api/admin/spreadsheet", createSpreadsheetWriteParityRoutes());
  parityApp.route("/api/admin/spreadsheet", createSpreadsheetImportParityRoutes());
  parityApp.route("/", app);
  const currentDiscovery = await import("../../../src/lib/admin/spreadsheet/discovery.ts");
  const currentColumns = await import("../../../src/lib/admin/spreadsheet/tableContext.ts");
  const currentDataRoute = await import("../../../app/api/admin/spreadsheet/data/route.ts");
  const currentImportRoute = await import("../../../app/api/admin/spreadsheet/import/route.ts");
  const contracts = await import("@flamenode/contracts");

  const SITE = "https://app.flamenode.example";
  const AUTH_SECRET = "test-auth-secret-mig-0638-parity";
  const PREVIEW_SECRET = "test-preview-secret-mig-0638-0123456789abcdef";

  process.env.NEXT_PUBLIC_SITE_URL = SITE;
  process.env.SPREADSHEET_IMPORT_PREVIEW_SECRET = PREVIEW_SECRET;

  function createAtomicD1(sqlite) {
    const stats = { statements: 0, reads: 0, writes: 0, batches: 0, maxBinds: 0 };
    const READ_RE = /^\s*(SELECT|WITH|PRAGMA)\b/i;

    function execSync(sql, params, inBatch = false) {
      if (!inBatch) {
        if (READ_RE.test(sql)) {
          stats.reads += 1;
        } else {
          stats.writes += 1;
        }
      }
      stats.statements += 1;
      stats.maxBinds = Math.max(stats.maxBinds, params.length);
      const results = sqlite.prepare(sql).all(...params).map((row) => ({ ...row }));
      return { results, success: true, meta: {} };
    }

    function statement(sql, params) {
      const self = {
        bind(...values) {
          return statement(sql, values);
        },
        async all() {
          return execSync(sql, params);
        },
        async first() {
          return execSync(sql, params).results[0] ?? null;
        },
        async run() {
          return execSync(sql, params);
        },
        async raw() {
          stats.reads += 1;
          stats.statements += 1;
          stats.maxBinds = Math.max(stats.maxBinds, params.length);
          const prepared = sqlite.prepare(sql);
          prepared.setReturnArrays(true);
          try {
            return prepared.all(...params).map((row) => [...row]);
          } finally {
            prepared.setReturnArrays(false);
          }
        },
      };
      self.__sql = sql;
      self.__params = params;
      return self;
    }

    return {
      stats,
      prepare: (sql) => statement(sql, []),
      async batch(statements) {
        stats.batches += 1;
        sqlite.exec("BEGIN");
        try {
          const out = statements.map((s) => execSync(s.__sql, s.__params, true));
          sqlite.exec("COMMIT");
          return out;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
    };
  }

  function resetAllCaches() {
    invalidateSpreadsheetCaches();
    invalidateSpreadsheetWriteCaches();
    currentDiscovery.invalidateSpreadsheetTableCache();
    currentColumns.invalidateSpreadsheetColumnCache();
  }

  function createFixture() {
    const curSqlite = createSqlite();
    seed(curSqlite);
    const honoSqlite = createSqlite();
    seed(honoSqlite);

    // Ensure FK-clean software_catalog + slots rows exist in both DBs.
    for (const db of [curSqlite, honoSqlite]) {
      insert(db, "software_catalog", {
        id: "sw-base",
        name: "Base Soft",
        normalized_name: "base soft",
        created_at: 100,
        updated_at: 100,
      });
      insert(db, "slots", {
        id: "slot-base",
        event_id: "a-open",
        sort_order: 1,
        slot_label: "Slot 1",
        status: "available",
      });
    }

    const baseCurD1 = createAtomicD1(curSqlite);
    const curD1 = {
      stats: baseCurD1.stats,
      batch: baseCurD1.batch,
      prepare: (sql) =>
        baseCurD1.prepare(sql.replace("pragma_table_info(name)", "pragma_table_info(sqlite_master.name)")),
    };
    const honoD1 = createAtomicD1(honoSqlite);

    globalThis.__FLAMENODE_LOCAL_BINDINGS = {
      DB: curD1,
      BUCKET: { get: async () => null, put: async () => null, delete: async () => null },
      KV: { get: async () => null, put: async () => null, delete: async () => null },
      SPREADSHEET_IMPORT_PREVIEW_SECRET: PREVIEW_SECRET,
    };

    const honoEnv = {
      DB: honoD1,
      AUTH_SECRET,
      NEXT_PUBLIC_SITE_URL: SITE,
      ADMIN_SPREADSHEET_ENABLED: "1",
      SPREADSHEET_IMPORT_PREVIEW_SECRET: PREVIEW_SECRET,
    };

    async function callHono(method, path, body, {
      token = "root", headers = { Origin: SITE }, env = honoEnv, targetApp = parityApp,
    } = {}) {
      const reqHeaders = {
        ...(token ? { cookie: `__Secure-authjs.session-token=tok-${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      };
      const res = await targetApp.request(
        `${SITE}/api/admin/spreadsheet${path}`,
        {
          method,
          headers: reqHeaders,
          body: typeof body === "string" ? body : body !== undefined ? JSON.stringify(body) : undefined,
        },
        env,
      );
      const text = await res.text();
      let json = text;
      try {
        json = JSON.parse(text);
      } catch {
        /* text/csv */
      }
      return { status: res.status, headers: res.headers, text, body: json };
    }

    async function callCurrent(routeMod, method, path, body) {
      const req = new Request(`${SITE}/api/admin/spreadsheet${path}`, {
        method,
        headers: {
          Origin: SITE,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: typeof body === "string" ? body : body !== undefined ? JSON.stringify(body) : undefined,
      });
      const res = await routeMod[method](req);
      const text = await res.text();
      let json = text;
      try {
        json = JSON.parse(text);
      } catch {
        /* text */
      }
      return { status: res.status, headers: res.headers, text, body: json };
    }

    return { curSqlite, honoSqlite, curD1, honoD1, honoEnv, callHono, callCurrent };
  }

  function latestAudit(sqlite) {
    return sqlite.prepare("SELECT * FROM audit_logs ORDER BY rowid DESC LIMIT 1").get();
  }

  function allAudits(sqlite) {
    return sqlite.prepare("SELECT * FROM audit_logs ORDER BY rowid ASC").all();
  }

  function allQueueRows(sqlite) {
    return sqlite
      .prepare("SELECT target_type, target_id, reason, priority, status, requested_by_user_id FROM static_rebuild_queue ORDER BY rowid ASC")
      .all();
  }

  test("MIG-0638 V1: 3 reads and 1 batch, edit-start CAS, audit identity, and excluded routes", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, honoEnv, callHono } = createFixture();
    const send = (method, path, body, env = honoEnv, token = "root") =>
      callHono(method, path, body, { targetApp: app, env, token });
    const target = {
      table: "software_catalog", primaryKey: { id: "sw-base" }, column: "name",
      expectedValue: "Base Soft", value: "Changed",
    };
    async function measure(method, path, body, status, reads, batches, env = honoEnv, token = "root") {
      const before = { ...honoD1.stats };
      const response = await send(method, path, body, env, token);
      assert.equal(response.status, status, response.text);
      assert.equal(honoD1.stats.reads - before.reads, reads);
      assert.equal(honoD1.stats.writes - before.writes, 0);
      assert.equal(honoD1.stats.batches - before.batches, batches);
      assert.match(response.headers.get("cache-control"), /private.*no-store/);
      return response.body;
    }
    const baselineAudits = allAudits(honoSqlite);
    const baselineQueue = allQueueRows(honoSqlite);
    try {
      await measure("PATCH", "/data", target, 404, 0, 0, { ...honoEnv, ADMIN_SPREADSHEET_ENABLED: undefined });
      for (const [method, path] of [["POST", "/data"], ["DELETE", "/data"], ["POST", "/import"]]) {
        const unauth = await measure(method, path, target, 401, 0, 0, honoEnv, null);
        assert.equal(unauth.ok, false);
        assert.equal(unauth.reason, "unauthenticated");
        const banned = await measure(method, path, target, 403, 2, 0, honoEnv, "badmin");
        assert.equal(banned.ok, false);
        assert.equal(banned.reason, "banned");
        assert.deepEqual(await measure(method, path, target, 501, 2, 0), { error: "spreadsheet_v1_unsupported" });
      }
      await measure("PATCH", "/data", { ...target, table: "video_members" }, 501, 2, 0);
      await measure("PATCH", "/data", { ...target, expectedValue: undefined }, 428, 2, 0);
      await measure("PATCH", "/data", { ...target, expectedValue: "old stale value" }, 409, 3, 0);
      await measure("PATCH", "/data", target, 200, 3, 1);
      await measure("PATCH", "/data", { ...target, expectedValue: "Changed", value: "雪" }, 200, 3, 1);

      const lookup = buildSpreadsheetAuditHistoryLookup("software_catalog", { id: "sw-base" });
      const logs = allAudits(honoSqlite).slice(baselineAudits.length);
      assert.equal(logs.length, 2);
      for (const log of logs) {
        assert.equal(log.context, lookup.v1.context);
        assert.equal(log.target_id, lookup.v1.target_id);
        assert.equal(log.restore_strategy, "none");
        assert.equal(log.restore_status, "not_restorable");
        assert.equal(classifySpreadsheetAuditHistoryCandidate(lookup, log), "v1_exact");
      }
      const legacyLog = { ...logs[0], ...lookup.legacy, id: "historical-software-audit" };
      insert(honoSqlite, "audit_logs", legacyLog);
      assert.equal(classifySpreadsheetAuditHistoryCandidate(lookup, legacyLog), "legacy_snapshot_exact");
      const historyRequest = (path, body) => app.request(SITE + path, {
        method: body ? "POST" : "GET",
        headers: { Origin: SITE, cookie: "__Secure-authjs.session-token=tok-root", "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }, honoEnv);
      for (const [identity, expectedIds] of [[lookup.legacy, [legacyLog.id]], [lookup.v1, logs.map(row => row.id)]]) {
        const list = await historyRequest("/api/admin-read/audit?table=software_catalog&record=" +
          encodeURIComponent(identity.target_id));
        assert.equal(list.status, 200);
        assert.deepEqual((await list.json()).rows.map(row => row.id).sort(), expectedIds.sort());
      }
      for (const id of [legacyLog.id, logs[0].id]) {
        const detail = await historyRequest("/api/admin-read/audit/" + id);
        assert.equal(detail.status, 200);
        assert.equal((await detail.json()).row.id, id);
        const dryRun = await historyRequest("/api/admin/audit/dry-run", { audit_id: id, reason: "compatibility" });
        assert.equal(dryRun.status, 200);
        assert.equal((await dryRun.json()).ok, false);
      }
      assert.equal(honoSqlite.prepare("SELECT name FROM software_catalog WHERE id = 'sw-base'").get().name, "雪");
      assert.deepEqual(allQueueRows(honoSqlite), baselineQueue);
      const auditsBeforeRace = allAudits(honoSqlite);

      // Simulate a real competing writer between the third read and the batch.
      // The rejection must preserve the competitor and roll back this audit.
      const batch = honoD1.batch;
      honoD1.batch = async statements => {
        honoSqlite.exec("UPDATE software_catalog SET name='Competitor' WHERE id='sw-base'");
        return batch(statements);
      };
      const errorLogs = [];
      const previousError = console.error;
      try {
        console.error = (...args) => errorLogs.push(args.join(" "));
        assert.deepEqual(
          await measure("PATCH", "/data", { ...target, expectedValue: "雪" }, 409, 3, 1),
          { error: "spreadsheet_edit_conflict" },
        );
        assert.deepEqual(errorLogs, []);

        // Non-CAS provider batch errors must remain 500 internal_error with fixed log marker.
        honoD1.batch = async () => {
          honoD1.stats.batches += 1;
          throw new Error("provider batch outage");
        };
        assert.deepEqual(
          await measure("PATCH", "/data", { ...target, expectedValue: "Competitor" }, 500, 3, 1),
          { error: "internal_error" },
        );
        assert.deepEqual(errorLogs, ["[spreadsheet] WRITE_FAILED"]);
      } finally {
        console.error = previousError;
        honoD1.batch = batch;
      }
      assert.equal(honoSqlite.prepare("SELECT name FROM software_catalog WHERE id = 'sw-base'").get().name, "Competitor");
      assert.deepEqual(allAudits(honoSqlite), auditsBeforeRace);

      // isSpreadsheetV1CasConflict cause-chain depth, cycle, primitive, and throwing-getter edge cases.
      const casLogs = [];
      const prevErr = console.error;
      try {
        console.error = (...args) => casLogs.push(args.join(" "));
        const depth3 = new Error("l0", {
          cause: new Error("l1", {
            cause: new Error("l2", { cause: new Error("MALFORMED json") }),
          }),
        });
        const nonStringMsgWithCause = { message: 123, cause: { message: "malformed JSON" } };
        for (const err of [depth3, nonStringMsgWithCause]) {
          casLogs.length = 0;
          honoD1.batch = async () => {
            honoD1.stats.batches += 1;
            throw err;
          };
          assert.deepEqual(
            await measure("PATCH", "/data", { ...target, expectedValue: "Competitor" }, 409, 3, 1),
            { error: "spreadsheet_edit_conflict" },
          );
          assert.deepEqual(casLogs, []);
        }

        const depth4 = new Error("l0", {
          cause: new Error("l1", {
            cause: new Error("l2", {
              cause: new Error("l3", { cause: new Error("malformed JSON") }),
            }),
          }),
        });
        const cycle = new Error("cycle");
        cycle.cause = cycle;
        const throwingMsg = Object.defineProperty({}, "message", { get() { throw new Error("boom"); } });
        const throwingCause = Object.defineProperty({ message: "ok" }, "cause", { get() { throw new Error("boom"); } });
        for (const err of [depth4, cycle, "malformed JSON", null, throwingMsg, throwingCause]) {
          casLogs.length = 0;
          honoD1.batch = async () => {
            honoD1.stats.batches += 1;
            throw err;
          };
          assert.deepEqual(
            await measure("PATCH", "/data", { ...target, expectedValue: "Competitor" }, 500, 3, 1),
            { error: "internal_error" },
          );
          assert.deepEqual(casLogs, ["[spreadsheet] WRITE_FAILED"]);
        }
      } finally {
        console.error = prevErr;
        honoD1.batch = batch;
      }

      // V1 PATCH /data non-V1 column, validCell bounds, missing row, and excluded-route origin/disabled/text-plain checks.
      assert.deepEqual(
        await measure("PATCH", "/data", { ...target, column: "normalized_name", expectedValue: "base" }, 501, 2, 0),
        { error: "spreadsheet_v1_unsupported" },
      );
      for (const badPatch of [
        { ...target, expectedValue: null },
        { ...target, expectedValue: "" },
        { ...target, value: null },
        { ...target, value: "" },
        { ...target, expectedValue: "Competitor", value: "a".repeat(4097) },
        { ...target, expectedValue: "Competitor", value: "a\u0000b" },
        { ...target, expectedValue: "Competitor", value: "a\uD800b" },
        { ...target, primaryKey: { id: "sw-base", extra: "1" }, expectedValue: "Competitor" },
        { ...target, primaryKey: { id: "   " }, expectedValue: "Competitor" },
      ]) {
        assert.deepEqual(
          await measure("PATCH", "/data", badPatch, 400, 2, 0),
          { error: "invalid_row" },
        );
      }
      assert.deepEqual(
        await measure("PATCH", "/data", { ...target, primaryKey: { id: "sw-missing" }, expectedValue: "Competitor" }, 404, 3, 0),
        { error: "row_not_found" },
      );
      assert.deepEqual(
        await measure("PATCH", "/data", { ...target, expectedValue: "Competitor", value: "Competitor" }, 200, 3, 0),
        { ok: true, pendingPublicReflection: false },
      );
      for (const [method, path] of [["POST", "/import"], ["POST", "/data"], ["DELETE", "/data"]]) {
        const before = { ...honoD1.stats };
        const badOrigin = await callHono(method, path, {}, {
          targetApp: app,
          headers: { Origin: "https://evil.invalid", "content-type": "application/json" },
        });
        assert.equal(badOrigin.status, 403);
        assert.equal(honoD1.stats.reads - before.reads, 0);

        const disabled = await callHono(method, path, {}, {
          targetApp: app,
          token: null,
          env: { ...honoEnv, ADMIN_SPREADSHEET_ENABLED: "0" },
        });
        assert.equal(disabled.status, 404);
        assert.deepEqual(disabled.body, { error: "spreadsheet_disabled" });
        assert.equal(honoD1.stats.reads - before.reads, 0);

        const textPlain = await callHono(method, path, "not-json{", {
          targetApp: app,
          headers: { Origin: SITE, "content-type": "text/plain" },
        });
        assert.equal(textPlain.status, 501);
        assert.deepEqual(textPlain.body, { error: "spreadsheet_v1_unsupported" });
        assert.equal(honoD1.stats.reads - before.reads, 2);
        assert.equal(honoD1.stats.batches - before.batches, 0);
      }
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 V1 / SEC-0807-01: spreadsheetV1Admission checks session and auth before touching DB binding", async () => {
    const adminUser = { id: "u_root", name: "Root", role: "admin", isAdmin: true };
    for (const { user, sessionState, status, reason } of [
      { user: null, sessionState: "none", status: 401, reason: "unauthenticated" },
      { user: null, sessionState: "unavailable", status: 503, reason: "database_unavailable" },
      { user: adminUser, sessionState: "unavailable", status: 503, reason: "database_unavailable" },
    ]) {
      let dbAccesses = 0;
      const env = {
        get DB() {
          dbAccesses += 1;
          throw new Error("DB getter must not be called");
        },
      };
      let reached = 0;
      const testApp = new Hono();
      testApp.use("/data", async (c, next) => {
        c.set("user", user);
        c.set("sessionState", sessionState);
        await next();
      });
      testApp.patch("/data", spreadsheetV1Admission, (c) => {
        reached += 1;
        return c.json({ ok: true });
      });
      const res = await testApp.request(`${SITE}/data`, {
        method: "PATCH",
        headers: { Origin: SITE, "Content-Type": "application/json" },
        body: JSON.stringify({
          table: "software_catalog",
          primaryKey: { id: "sw-base" },
          column: "name",
          expectedValue: "Base",
          value: "Next",
        }),
      }, env);
      assert.equal(res.status, status);
      assert.equal((await res.json()).reason, reason);
      assert.equal(dbAccesses, 0);
      assert.equal(reached, 0);
    }
  });

  test("MIG-0638 parity: DELETE on FK-bearing table with orphaned outgoing FK matches CURRENT without false 400", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callCurrent, callHono } = createFixture();
    try {
      for (const db of [curSqlite, honoSqlite]) {
        db.exec("PRAGMA foreign_keys = OFF");
        insert(db, "slots", {
          id: "slot-orphan-del",
          event_id: "ev-missing-fk",
          sort_order: 99,
          slot_label: "Orphan Slot",
          status: "available",
        });
        db.exec("PRAGMA foreign_keys = ON");
      }
      // Warm write context cache for slots first.
      await resolveSpreadsheetWriteTableContext(honoD1, "slots");
      const before = { ...honoD1.stats };
      const payload = { table: "slots", primaryKey: { id: "slot-orphan-del" } };
      const curRes = await callCurrent(currentDataRoute, "DELETE", "/data", payload);
      const honoRes = await callHono("DELETE", "/data", payload);
      assert.equal(curRes.status, 200);
      assert.equal(honoRes.status, 200);
      assert.equal(honoD1.stats.reads - before.reads, 3, "2 middleware + 1 before-image read, 0 outgoing FK reads");
      assert.equal(honoD1.stats.batches - before.batches, 1);
      assert.equal(honoSqlite.prepare("SELECT COUNT(*) AS n FROM slots WHERE id = 'slot-orphan-del'").get().n, 0);
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 V1: combined admission failure and invalid audit preloads do not reread D1", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const call = () => callHono("PATCH", "/data", {
      table: "software_catalog", primaryKey: { id: "sw-base" }, column: "name",
      expectedValue: "Base Soft", value: "Never written",
    }, { targetApp: app });
    const prepare = honoD1.prepare;
    let failedAttempts = 0;
    const baselineAudits = allAudits(honoSqlite);
    try {
      // An executed provider call can return an error before it reaches SQLite.
      honoD1.prepare = sql => {
        const stmt = prepare(sql);
        if (sql.includes("AS cost_guard_settings_id")) {
          const bind = stmt.bind;
          stmt.bind = (...args) => ({
            ...bind(...args),
            async first() {
              failedAttempts++;
              throw new Error("provider error");
            },
          });
        }
        return stmt;
      };
      assert.equal((await call()).status, 503);
      assert.equal(honoD1.stats.reads + failedAttempts, 2);
      assert.equal(failedAttempts, 1);
      honoD1.prepare = prepare;

      honoSqlite.exec("UPDATE system_settings SET audit_compact_after_days = -0.5 WHERE id = 'default'");
      let before = honoD1.stats.reads;
      assert.equal((await call()).status, 503);
      assert.equal(honoD1.stats.reads - before, 2);
      honoSqlite.exec("UPDATE system_settings SET audit_compact_after_days = 30 WHERE id = 'default'");
      honoSqlite.exec("UPDATE user SET name = X'1234' WHERE id = 'u_root'");
      before = honoD1.stats.reads;
      assert.equal((await call()).status, 503);
      assert.equal(honoD1.stats.reads - before, 2);
      assert.equal(honoD1.stats.batches, 0);
      assert.deepEqual(allAudits(honoSqlite), baselineAudits);
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 guards: origin, ADMIN_SPREADSHEET_ENABLED=0, auth, role, CostGuard, preview secret", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, honoEnv, callHono } = createFixture();
    const writeTargets = [
      ["PATCH", "/data", { table: "software_catalog", primaryKey: { id: "sw-base" }, column: "name", value: "X" }],
      ["POST", "/data", { table: "software_catalog", row: { id: "sw-new", name: "N", normalized_name: "n", created_at: "1", updated_at: "1" } }],
      ["DELETE", "/data", { table: "software_catalog", primaryKey: { id: "sw-base" } }],
      ["POST", "/import", { table: "software_catalog", dryRun: true, rows: [{ id: "sw-i", name: "I", normalized_name: "i", created_at: "1", updated_at: "1" }] }],
    ];

    for (const [method, path, body] of writeTargets) {
      // 1. Cross-origin / missing origin -> 403 invalid_origin, 0 D1 reads/writes
      const beforeOrigin = honoD1.stats.statements;
      const badOrigin = await callHono(method, path, body, { headers: { Origin: "https://evil.invalid" } });
      assert.equal(badOrigin.status, 403, `${method} ${path} bad origin`);
      assert.equal(badOrigin.body.reason, "invalid_origin");
      assert.equal(honoD1.stats.statements, beforeOrigin, "bad origin must touch 0 D1 statements");

      // 2. Disabled flag -> 404 spreadsheet_disabled BEFORE session/auth (0 D1 reads)
      const beforeDisabled = honoD1.stats.statements;
      const disabledAnon = await callHono(method, path, body, {
        token: null,
        env: { ...honoEnv, ADMIN_SPREADSHEET_ENABLED: "0" },
      });
      assert.equal(disabledAnon.status, 404, `${method} ${path} disabled`);
      assert.deepEqual(disabledAnon.body, { error: "spreadsheet_disabled" });
      assert.equal(honoD1.stats.statements, beforeDisabled, "disabled must not read session/D1");

      // 3. Anonymous -> 401
      const anon = await callHono(method, path, body, { token: null });
      assert.equal(anon.status, 401, `${method} ${path} anon`);

      // 4. Non-admin / moderator / banned -> 403
      for (const tok of ["alice", "bob", "badmin"]) {
        const denied = await callHono(method, path, body, { token: tok });
        assert.equal(denied.status, 403, `${method} ${path} ${tok}`);
      }

      // 5. CostGuard maintenance -> 503
      honoSqlite.prepare("UPDATE system_settings SET operation_mode = 'maintenance' WHERE id = 'default'").run();
      const maint = await callHono(method, path, body);
      assert.equal(maint.status, 503, `${method} ${path} maintenance`);
      assert.equal(maint.body.reason, "maintenance_mode");
      honoSqlite.prepare("UPDATE system_settings SET operation_mode = 'normal' WHERE id = 'default'").run();
    }

    // 6. Missing preview secret on /import -> 503 preview_unavailable
    const noSecret = await callHono("POST", "/import", writeTargets[3][2], {
      env: { ...honoEnv, SPREADSHEET_IMPORT_PREVIEW_SECRET: "short" },
    });
    assert.equal(noSecret.status, 503);
    assert.deepEqual(noSecret.body, { error: "preview_unavailable" });
    assert.equal(honoD1.stats.writes, 0);
  });

  test("MIG-0638 T01: CRUD parity + secret/readonly/blocklist/owner protection + audit byte parity", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, callHono, callCurrent } = createFixture();

    // 1. POST /data (non-public table: software_catalog -> pendingPublicReflection: false)
    const postCatalog = {
      table: "software_catalog",
      row: { id: "sw-added", name: "Added Soft", normalized_name: "added soft", created_at: "200", updated_at: "200" },
    };
    const curPost = await callCurrent(currentDataRoute, "POST", "/data", postCatalog);
    const honoPost = await callHono("POST", "/data", postCatalog);
    assert.equal(curPost.status, 200);
    assert.equal(honoPost.status, 200);
    assert.deepEqual(honoPost.body, curPost.body);
    assert.equal(honoPost.body.pendingPublicReflection, false);

    // Audit byte parity on CREATE
    const curAuditPost = latestAudit(curSqlite);
    const honoAuditPost = latestAudit(honoSqlite);
    for (const field of [
      "table_name", "target_id", "operation", "before_json", "after_json",
      "changed_keys_json", "inverse_patch_json", "actor_user_id",
      "retention_class", "context", "payload_size_bytes",
    ]) {
      assert.equal(honoAuditPost[field], curAuditPost[field], `POST audit.${field}`);
    }
    assert.equal(honoAuditPost.expires_at - honoAuditPost.created_at, curAuditPost.expires_at - curAuditPost.created_at);

    // 2. PATCH /data (public table: x_users -> pendingPublicReflection: true + static_rebuild_queue)
    const patchXUser = {
      table: "x_users",
      primaryKey: { id: "orph_x" },
      column: "x_name",
      value: "Renamed Orphan",
    };
    const curPatch = await callCurrent(currentDataRoute, "PATCH", "/data", patchXUser);
    const honoPatch = await callHono("PATCH", "/data", patchXUser);
    assert.equal(curPatch.status, 200);
    assert.equal(honoPatch.status, 200);
    assert.deepEqual(honoPatch.body, curPatch.body);
    assert.equal(honoPatch.body.pendingPublicReflection, true);

    const curAuditPatch = latestAudit(curSqlite);
    const honoAuditPatch = latestAudit(honoSqlite);
    for (const field of [
      "table_name", "target_id", "operation", "before_json", "after_json",
      "changed_keys_json", "inverse_patch_json", "actor_user_id",
      "retention_class", "context", "payload_size_bytes",
    ]) {
      assert.equal(honoAuditPatch[field], curAuditPatch[field], `PATCH audit.${field}`);
    }
    assert.deepEqual(allQueueRows(honoSqlite), allQueueRows(curSqlite));

    // 3. DELETE /data (software_catalog)
    const delCatalog = { table: "software_catalog", primaryKey: { id: "sw-added" } };
    const curDel = await callCurrent(currentDataRoute, "DELETE", "/data", delCatalog);
    const honoDel = await callHono("DELETE", "/data", delCatalog);
    assert.equal(curDel.status, 200);
    assert.equal(honoDel.status, 200);
    assert.deepEqual(honoDel.body, curDel.body);
    const curAuditDel = latestAudit(curSqlite);
    const honoAuditDel = latestAudit(honoSqlite);
    for (const field of [
      "table_name", "target_id", "operation", "before_json", "after_json",
      "changed_keys_json", "inverse_patch_json", "actor_user_id",
      "retention_class", "context", "payload_size_bytes",
    ]) {
      assert.equal(honoAuditDel[field], curAuditDel[field], `DELETE audit.${field}`);
    }

    // 4. Policy protection parity: secret/readonly columns, readonly/blocklist tables, physical delete block, FK
    const policyCases = [
      // Readonly & secret tables
      ["PATCH", { table: "session", primaryKey: { sessionToken: "tok-root" }, column: "sessionToken", value: "new" }, 400, "table_readonly"],
      ["PATCH", { table: "account", primaryKey: { provider: "discord", providerAccountId: "d" }, column: "access_token", value: "x" }, 400, "table_readonly"],
      ["PATCH", { table: "user", primaryKey: { id: "u_alice" }, column: "role", value: "admin" }, 400, "table_readonly"],
      ["PATCH", { table: "event_staff", primaryKey: { id: "es-1" }, column: "permission_preset", value: "owner" }, 400, "table_readonly"],
      // Blocklisted / unknown tables
      ["PATCH", { table: "d1_migrations", primaryKey: { id: "1" }, column: "name", value: "x" }, 400, "unknown_table"],
      ["POST", { table: "static_artifacts", row: { key: "k" } }, 400, "unknown_table"],
      ["DELETE", { table: "sqlite_master", primaryKey: { name: "user" } }, 400, "unknown_table"],
      // visibility_status / approval_status column protection on PATCH and POST
      ["PATCH", { table: "events", primaryKey: { id: "a-open" }, column: "visibility_status", value: "private" }, 400, "column_not_editable"],
      ["PATCH", { table: "x_users", primaryKey: { id: "orph_x" }, column: "approval_status", value: "rejected" }, 400, "column_not_editable"],
      ["POST", { table: "events", row: { id: "ev-bad", title: "Bad", visibility_status: "public" } }, 400, "column_not_editable"],
      // Physical delete block (events, event_groups, system_settings, videos, x_users)
      ["DELETE", { table: "events", primaryKey: { id: "a-open" } }, 400, "physical_delete_requires_visibility_status"],
      ["DELETE", { table: "x_users", primaryKey: { id: "orph_x" } }, 400, "physical_delete_requires_visibility_status"],
      ["DELETE", { table: "videos", primaryKey: { id: "av-private" } }, 400, "physical_delete_requires_visibility_status"],
      // Row not found (404)
      ["PATCH", { table: "software_catalog", primaryKey: { id: "missing" }, column: "name", value: "X" }, 404, "row_not_found"],
      ["DELETE", { table: "software_catalog", primaryKey: { id: "missing" } }, 404, "row_not_found"],
      // Foreign key violation (400)
      ["PATCH", { table: "slots", primaryKey: { id: "slot-base" }, column: "event_id", value: "no-such-event" }, 400, "foreign_key_violation"],
      // Unknown column (400)
      ["PATCH", { table: "software_catalog", primaryKey: { id: "sw-base" }, column: "nope_col", value: "X" }, 400, "unknown_column"],
    ];

    const curCountBefore = allAudits(curSqlite).length;
    const honoCountBefore = allAudits(honoSqlite).length;
    for (const [method, payload, expectedStatus, expectedCode] of policyCases) {
      const curR = await callCurrent(currentDataRoute, method, "/data", payload);
      const honoR = await callHono(method, "/data", payload);
      assert.equal(curR.status, expectedStatus, `${method} ${payload.table} CUR`);
      assert.equal(honoR.status, expectedStatus, `${method} ${payload.table} HONO`);
      assert.deepEqual(honoR.body, { error: expectedCode }, `${method} ${payload.table}`);
      assert.deepEqual(curR.body, { error: expectedCode }, `${method} ${payload.table}`);
    }
    assert.equal(allAudits(curSqlite).length, curCountBefore);
    assert.equal(allAudits(honoSqlite).length, honoCountBefore);
  });

  test("MIG-0638 RH-004/006: CURRENT column policy and normalized PK validation precedence", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, curD1, honoD1, callHono, callCurrent } = createFixture();
    const snapshot = db => ({
      catalog: db.prepare("SELECT * FROM software_catalog ORDER BY id").all(),
      events: db.prepare("SELECT * FROM events ORDER BY id").all(),
      audit: allAudits(db),
      queue: allQueueRows(db),
    });
    const beforeCur = snapshot(curSqlite);
    const beforeHono = snapshot(honoSqlite);
    const writesCur = curD1.stats.writes;
    const writesHono = honoD1.stats.writes;
    const batchesCur = curD1.stats.batches;
    const batchesHono = honoD1.stats.batches;
    const longKey = "x".repeat(100_001);
    const cases = [
      ["PATCH", { table: "software_catalog", primaryKey: {}, column: "nope_col", value: "X" }, 400, "unknown_column"],
      ["PATCH", { table: "events", primaryKey: {}, column: "visibility_status", value: "private" }, 400, "column_not_editable"],
      ["DELETE", { table: "events", primaryKey: {} }, 400, "physical_delete_requires_visibility_status"],
      ["PATCH", { table: "software_catalog", primaryKey: { id: longKey }, column: "name", value: "X" }, 400, "value_too_long"],
      ["DELETE", { table: "software_catalog", primaryKey: { id: longKey } }, 400, "value_too_long"],
      ["PATCH", { table: "software_catalog", primaryKey: { id: "" }, column: "name", value: "X" }, 400, "missing_primary_key"],
      ["PATCH", { table: "software_catalog", primaryKey: { id: "missing" }, column: "name", value: "X" }, 404, "row_not_found"],
      ["DELETE", { table: "software_catalog", primaryKey: { id: "missing" } }, 404, "row_not_found"],
    ];
    try {
      for (const [method, payload, status, error] of cases) {
        const current = await callCurrent(currentDataRoute, method, "/data", payload);
        const target = await callHono(method, "/data", payload);
        assert.equal(current.status, status, method + " CURRENT " + error);
        assert.deepEqual(current.body, { error });
        assert.equal(target.status, status, method + " TARGET " + error);
        assert.deepEqual(target.body, current.body);
        assert.match(target.headers.get("cache-control"), /private.*no-store/);
      }
      assert.equal(curD1.stats.writes, writesCur);
      assert.equal(honoD1.stats.writes, writesHono);
      assert.equal(curD1.stats.batches, batchesCur);
      assert.equal(honoD1.stats.batches, batchesHono);
      assert.deepEqual(snapshot(curSqlite), beforeCur);
      assert.deepEqual(snapshot(honoSqlite), beforeHono);
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });


  test("MIG-0638 RH-008: readonly table rejection precedes import content preparation like CURRENT", async () => {
    resetAllCaches();
    const {curSqlite,honoSqlite,honoD1,callHono,callCurrent}=createFixture();
    const snapshot=db=>({
      settings:db.prepare("SELECT * FROM system_settings ORDER BY id").all(),
      audit:allAudits(db),
      queue:allQueueRows(db),
      nonces:db.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY rowid").all(),
      software:db.prepare("SELECT * FROM software_catalog ORDER BY id").all(),
    });
    try {
      const beforeCur=snapshot(curSqlite),beforeHono=snapshot(honoSqlite);
      const writes=honoD1.stats.writes,batches=honoD1.stats.batches;
      const cases=[
        {},
        {rows:[]},
        {text:"   "},
        {rows:[{id:"default"}]},
        {text:"x".repeat(2_000_001)},
      ];
      for(const table of ["system_settings","audit_logs"]){
        for(const mode of ["insert","upsert"])for(const dryRun of [true,false]){
          for(const payload of cases){
            const body={table,mode,dryRun,...payload};
            const current=await callCurrent(currentImportRoute,"POST","/import",body);
            const result=await callHono("POST","/import",body);
            assert.equal(current.status,400,table);
            assert.deepEqual(current.body,{error:"table_readonly"},table);
            assert.equal(result.status,current.status,table);
            assert.deepEqual(result.body,current.body,table);
            assert.equal(result.headers.get("cache-control"),"private, no-store, no-cache, must-revalidate",table);
            assert.equal(honoD1.stats.writes,writes);
            assert.equal(honoD1.stats.batches,batches);
          }
        }
      }
      // Preserve the existing error precedence for absent/unknown tables,
      // editable input failures and the transport-level malformed row guard.
      for(const [body,code] of [
        [{table:"__absent",dryRun:true},"unknown_table"],
        [{table:"software_catalog",dryRun:true},"no_rows"],
        [{table:"software_catalog",dryRun:true,text:"x".repeat(2_000_001)},"payload_too_large"],
        [{table:"system_settings",dryRun:true,rows:[{id:123}]},"invalid_row"],
      ]){
        const result=await callHono("POST","/import",body);
        assert.equal(result.status,400,code);
        assert.deepEqual(result.body,{error:code},code);
      }
      assert.equal(honoD1.stats.writes,writes);
      assert.equal(honoD1.stats.batches,batches);
      assert.deepEqual(snapshot(honoSqlite),beforeHono);
      assert.deepEqual(snapshot(curSqlite),beforeCur);
      const healthy=await callHono("POST","/import",{table:"software_catalog",mode:"insert",dryRun:true,
        rows:[{id:"readonly-control",name:"Control",normalized_name:"control"}]});
      assert.equal(healthy.status,200);
      assert.equal(healthy.body.rowCount,1);
      assert.equal(healthy.body.preview.length,1);
      assert.equal(snapshot(honoSqlite).nonces.length,beforeHono.nonces.length+1);
      assert.equal(honoD1.stats.batches,batches);
    }finally{curSqlite.close();honoSqlite.close();}
  });

  test("MIG-0638 T02: import dryRun + apply parity, nonce replay, and partial-failure full rollback", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, callHono, callCurrent } = createFixture();

    const importRows = [
      { id: "sw-imp-1", name: "Imp 1", normalized_name: "imp 1", created_at: "10", updated_at: "10" },
      { id: "sw-imp-2", name: "Imp 2", normalized_name: "imp 2", created_at: "10", updated_at: "10" },
    ];

    // 1. Apply without previewToken -> 409 preview_required
    const noTokenCur = await callCurrent(currentImportRoute, "POST", "/import", {
      table: "software_catalog", mode: "insert", rows: importRows,
    });
    const noTokenHono = await callHono("POST", "/import", {
      table: "software_catalog", mode: "insert", rows: importRows,
    });
    assert.equal(noTokenCur.status, 409);
    assert.equal(noTokenHono.status, 409);
    assert.deepEqual(noTokenHono.body, { error: "preview_required" });

    // 2. Dry run on both CURRENT and Hono
    const dryCur = await callCurrent(currentImportRoute, "POST", "/import", {
      table: "software_catalog", mode: "insert", dryRun: true, rows: importRows,
    });
    const dryHono = await callHono("POST", "/import", {
      table: "software_catalog", mode: "insert", dryRun: true, rows: importRows,
    });
    assert.equal(dryCur.status, 200);
    assert.equal(dryHono.status, 200);
    contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(dryHono.body);
    assert.equal(dryHono.body.rowCount, 2);
    assert.equal(dryHono.body.applyMaxRows, 7);

    // Tampered rows with valid token -> 409 preview_required before any table write
    const tampered = await callHono("POST", "/import", {
      table: "software_catalog",
      mode: "insert",
      previewToken: dryHono.body.previewToken,
      rows: [importRows[0], { ...importRows[1], name: "Tampered" }],
    });
    assert.equal(tampered.status, 409);
    assert.deepEqual(tampered.body, { error: "preview_required" });

    // 3. Valid apply on both
    const applyCur = await callCurrent(currentImportRoute, "POST", "/import", {
      table: "software_catalog", mode: "insert", previewToken: dryCur.body.previewToken, rows: importRows,
    });
    const applyHono = await callHono("POST", "/import", {
      table: "software_catalog", mode: "insert", previewToken: dryHono.body.previewToken, rows: importRows,
    });
    assert.equal(applyCur.status, 200);
    assert.equal(applyHono.status, 200);
    contracts.AdminSpreadsheetImportApplyResponseSchema.parse(applyHono.body);
    assert.deepEqual(applyHono.body, applyCur.body);
    assert.equal(applyHono.body.inserted, 2);
    assert.equal(applyHono.body.errors.length, 0);

    // 4. Nonce replay -> rejected (500 internal_error), no duplicate audit
    const auditBeforeReplay = allAudits(honoSqlite).length;
    const origErr = console.error;
    console.error = () => {};
    try {
      const replay = await callHono("POST", "/import", {
        table: "software_catalog", mode: "insert", previewToken: dryHono.body.previewToken, rows: importRows,
      });
      assert.equal(replay.status, 500);
      assert.deepEqual(replay.body, { error: "internal_error" });
    } finally {
      console.error = origErr;
    }
    assert.equal(allAudits(honoSqlite).length, auditBeforeReplay);

    // 5. T02 Partial failure FULL ROLLBACK:
    // Row 0 is brand new ("sw-rb-ok"), Row 1 collides with existing "sw-base" (UNIQUE constraint failed in batch)
    const partialRows = [
      { id: "sw-rb-ok", name: "Should Rollback", normalized_name: "should rollback", created_at: "10", updated_at: "10" },
      { id: "sw-base", name: "Collision", normalized_name: "collision", created_at: "10", updated_at: "10" },
    ];
    const dryRb = await callHono("POST", "/import", {
      table: "software_catalog", mode: "insert", dryRun: true, rows: partialRows,
    });
    assert.equal(dryRb.status, 200);
    const auditsBeforeRb = allAudits(honoSqlite).length;
    const failApply = await callHono("POST", "/import", {
      table: "software_catalog", mode: "insert", previewToken: dryRb.body.previewToken, rows: partialRows,
    });
    assert.equal(failApply.status, 400);
    assert.deepEqual(failApply.body, { error: "unique_violation" });
    assert.equal(
      honoSqlite.prepare("SELECT COUNT(*) AS n FROM software_catalog WHERE id = 'sw-rb-ok'").get().n,
      0,
      "partial failure must roll back row 0",
    );
    assert.equal(allAudits(honoSqlite).length, auditsBeforeRb, "partial failure must roll back all audits");
    const rbNonce = honoSqlite
      .prepare("SELECT consumed_at FROM spreadsheet_import_runs ORDER BY rowid DESC LIMIT 1")
      .get();
    assert.equal(rbNonce.consumed_at, null, "partial failure must roll back nonce consumption");

    // 6. T02 Upsert mixed insert + update + skip parity
    const upsertRows = [
      { id: "sw-imp-1", name: "Imp 1 Updated", normalized_name: "imp 1", created_at: "10", updated_at: "20" },
      { id: "sw-imp-3", name: "Imp 3", normalized_name: "imp 3", created_at: "10", updated_at: "10" },
      { id: "sw-imp-2" }, // PK-only -> skipped
    ];
    const dryUpCur = await callCurrent(currentImportRoute, "POST", "/import", {
      table: "software_catalog", mode: "upsert", dryRun: true, rows: upsertRows,
    });
    const dryUpHono = await callHono("POST", "/import", {
      table: "software_catalog", mode: "upsert", dryRun: true, rows: upsertRows,
    });
    const upCur = await callCurrent(currentImportRoute, "POST", "/import", {
      table: "software_catalog", mode: "upsert", previewToken: dryUpCur.body.previewToken, rows: upsertRows,
    });
    const upHono = await callHono("POST", "/import", {
      table: "software_catalog", mode: "upsert", previewToken: dryUpHono.body.previewToken, rows: upsertRows,
    });
    assert.equal(upHono.status, 200);
    assert.deepEqual(upHono.body, upCur.body);
    assert.equal(upHono.body.inserted, 1);
    assert.equal(upHono.body.updated, 1);
    assert.equal(upHono.body.skipped, 1);
    assert.equal(
      honoSqlite.prepare("SELECT name FROM software_catalog WHERE id = 'sw-imp-1'").get().name,
      curSqlite.prepare("SELECT name FROM software_catalog WHERE id = 'sw-imp-1'").get().name,
    );
    // The same 257-character legacy event PK must work for ordinary CRUD,
    // not just import. One event produces eight Queue targets.
    const legacyCrudId = "legacy-" + "d".repeat(250);
    for (const db of [curSqlite, honoSqlite]) {
      insert(db, "events", { id: legacyCrudId, title: "Before", visibility_status: "private" });
    }
    const patch = { table: "events", primaryKey: { id: legacyCrudId },
      column: "title", value: "After CRUD" };
    const crudCurrent = await callCurrent(currentDataRoute, "PATCH", "/data", patch);
    const crudHono = await callHono("PATCH", "/data", patch);
    assert.equal(crudCurrent.status, 200);
    assert.equal(crudHono.status, 200);
    assert.deepEqual(crudHono.body, crudCurrent.body);
    for (const db of [curSqlite, honoSqlite]) {
      assert.equal(db.prepare("SELECT title FROM events WHERE id=?").get(legacyCrudId).title, "After CRUD");
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM static_rebuild_queue WHERE target_id=?").get(legacyCrudId).n, 3);
    }
    // A legacy event ID must survive both eight-target (one event)
    // and eleven-target (two events) imports, as in CURRENT.
    const legacyEvents = ["legacy-" + "a".repeat(250), "legacy-" + "b".repeat(250),
      "legacy-" + "c".repeat(250)];
    for (const db of [curSqlite, honoSqlite]) {
      for (const id of legacyEvents) {
        insert(db, "events", { id, title: "Before", visibility_status: "private" });
      }
    }
    for (const ids of [legacyEvents.slice(0, 1), legacyEvents.slice(1)]) {
      const rows = ids.map(id => ({ id, title: "After" }));
      const input = { table: "events", mode: "upsert", rows };
      const previewCur = await callCurrent(currentImportRoute, "POST", "/import", { ...input, dryRun: true });
      const previewHono = await callHono("POST", "/import", { ...input, dryRun: true });
      assert.equal(previewCur.status, 200);
      assert.equal(previewHono.status, 200);
      const current = await callCurrent(currentImportRoute, "POST", "/import", {
        ...input, previewToken: previewCur.body.previewToken,
      });
      const migrated = await callHono("POST", "/import", {
        ...input, previewToken: previewHono.body.previewToken,
      });
      assert.equal(current.status, 200);
      assert.equal(migrated.status, 200);
      assert.deepEqual(migrated.body, current.body);
      assert.equal(migrated.body.updated, ids.length);
      for (const db of [curSqlite, honoSqlite]) {
        for (const id of ids) {
          assert.equal(db.prepare("SELECT title FROM events WHERE id = ?").get(id).title, "After");
          const targets = db.prepare("SELECT target_type, target_id FROM static_rebuild_queue WHERE target_id = ? ORDER BY target_type")
            .all(id).map(row => ({ ...row }));
          assert.deepEqual(targets, ["event_base", "event_release", "event_slots"].map(target_type => ({ target_type, target_id: id })));
        }
      }
    }
  });

  test("MIG-0638 F-1 & F-5: /export?page= pagination and failure console.error logging with fixed 500 body", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    for (let i = 0; i < 130; i += 1) {
      insert(honoSqlite, "software_catalog", {
        id: `pg-${String(i).padStart(3, "0")}`,
        name: `Page ${i}`,
        normalized_name: `page ${i}`,
        created_at: 1,
        updated_at: 1,
      });
    }

    const beforeReads = honoD1.stats.reads;
    const page1 = await callHono("GET", "/export?table=software_catalog&page=1", undefined, { headers: {} });
    assert.equal(page1.status, 200);
    assert.equal(page1.headers.get("x-spreadsheet-truncated"), "1");
    assert.match(page1.headers.get("content-disposition"), /filename="software_catalog-partial\.csv"/);
    assert.equal(page1.text.split("\n").length, 1 + 99);
    assert.equal(honoD1.stats.reads - beforeReads, 3, "S2: session + catalog + export");

    const beforePage2 = honoD1.stats.reads;
    const page2 = await callHono("GET", "/export?table=software_catalog&page=2", undefined, { headers: {} });
    assert.equal(page2.status, 200);
    assert.equal(page2.headers.get("x-spreadsheet-truncated"), "0");
    assert.match(page2.headers.get("content-disposition"), /filename="software_catalog\.csv"/);
    assert.equal(page2.text.split("\n").length, 1 + 32, "131 total rows - 99 = 32 remaining rows");
    assert.equal(honoD1.stats.reads - beforePage2, 2, "S2 warm cache: session + export");

    // F-5: failure() logs a fixed diagnostic without provider details.
    const logs = [];
    const origError = console.error;
    console.error = (...args) => logs.push(args.join(" "));
    try {
      honoSqlite.exec('DROP TABLE "software_catalog"');
      invalidateSpreadsheetCaches();
      const broken = await callHono("GET", "/export?table=software_catalog&page=2", undefined, { headers: {} });
      assert.equal(broken.status, 400);
      assert.deepEqual(broken.body, { error: "unknown_table" });

      // Trigger a runtime query error after cached context resolution
      const cached = await callHono("GET", "/data?table=x_users", undefined, { headers: {} });
      assert.equal(cached.status, 200);
      honoSqlite.exec('ALTER TABLE "x_users" RENAME TO "x_users_hidden"');
      const errRes = await callHono("GET", "/data?table=x_users", undefined, { headers: {} });
      assert.equal(errRes.status, 500);
      assert.deepEqual(errRes.body, { error: "internal_error" });
      assert.deepEqual(logs, ["[spreadsheet] READ_FAILED"]);
    } finally {
      console.error = origError;
    }
  });

  test("MIG-0638 F-5: GET data/export provider faults preserve fixed no-store responses and diagnostics", async () => {
    resetAllCaches();
    const { honoD1, callHono } = createFixture();
    const paths = ["/data?table=software_catalog", "/export?table=software_catalog&page=2"];
    const options = { headers: {} };
    for (const path of paths) {
      assert.equal((await callHono("GET", path, undefined, options)).status, 200);
    }
    const originalPrepare = honoD1.prepare;
    const originalError = console.error;
    const canary = "MIG0638_READ_PROVIDER_CANARY";
    const faults = [
      new Error("provider params: " + canary),
      Object.defineProperty(new Error(), "message", { get() { throw new Error(canary); } }),
      new Proxy({}, { getPrototypeOf() { throw new Error(canary); } }),
      { toString() { throw new Error(canary); } },
    ];
    const before = { ...honoD1.stats };
    const logs = [];
    let injected = 0;
    try {
      console.error = (...args) => logs.push(args);
      for (const fault of faults) {
        honoD1.prepare = (sql) => {
          if (sql.startsWith('SELECT * FROM "software_catalog" ORDER BY ')) {
            injected++;
            throw fault;
          }
          return originalPrepare(sql);
        };
        for (const path of paths) {
          const result = await callHono("GET", path, undefined, options);
          assert.equal(result.status, 500);
          assert.deepEqual(result.body, { error: "internal_error" });
          assert.match(result.headers.get("cache-control"), /private.*no-store/);
        }
      }
      assert.equal(injected, faults.length * paths.length);
      assert.deepEqual(logs, Array.from({ length: injected }, () => ["[spreadsheet] READ_FAILED"]));
      console.error = () => { throw new Error(canary); };
      for (const path of paths) {
        const result = await callHono("GET", path, undefined, options);
        assert.equal(result.status, 500);
        assert.deepEqual(result.body, { error: "internal_error" });
        assert.match(result.headers.get("cache-control"), /private.*no-store/);
      }
      assert.equal(injected, (faults.length + 1) * paths.length);
    } finally {
      honoD1.prepare = originalPrepare;
      console.error = originalError;
    }
    assert.equal(honoD1.stats.batches, before.batches);
    assert.equal(honoD1.stats.writes, before.writes);
    for (const path of paths) {
      assert.equal((await callHono("GET", path, undefined, options)).status, 200);
    }
  });

  test("MIG-0638 / MIG-0689: future actor revision rejects client assignment before nonce, DML or audit", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const column = "actor_snapshot_version";
    const actor = "orph_x";
    const patch = (value) => ({ table: "x_users", primaryKey: { id: actor }, column, value });
    try {
      const absent = await callHono("PATCH", "/data", patch("1"));
      assert.equal(absent.status, 400);
      assert.deepEqual(absent.body, { error: "unknown_column" });
      // Disposable fixture only: the actual schema/allocator is not adopted.
      honoSqlite.exec("ALTER TABLE x_users ADD COLUMN actor_snapshot_version INTEGER NOT NULL DEFAULT 0");
      honoSqlite.prepare("UPDATE x_users SET actor_snapshot_version=? WHERE id=?").run(17, actor);
      assert.equal(honoSqlite.prepare("SELECT actor_snapshot_version AS v FROM x_users WHERE id=?").get(actor).v, 17);
      resetAllCaches();
      const rows = [{ id: actor, x_name: "ordinary-field-preview" }];
      const good = await callHono("POST", "/import", { table: "x_users", mode: "upsert", dryRun: true, rows });
      assert.equal(good.status, 200);
      assert.equal(typeof good.body.previewToken, "string");
      const snapshot = () => ({
        actors: honoSqlite.prepare("SELECT * FROM x_users ORDER BY id").all(),
        audits: allAudits(honoSqlite),
        queue: allQueueRows(honoSqlite),
        nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
      });
      const before = snapshot();
      const stats = { ...honoD1.stats };
      const cases = [];
      for (const value of ["0", "17", "999", null]) {
        cases.push(["PATCH", "/data", patch(value), "column_not_editable"]);
        cases.push(["POST", "/data", { table: "x_users", row: { id: "actor-version-forged", x_name: "fixture", [column]: value } }, "column_not_editable"]);
        for (const mode of ["insert", "upsert"]) {
          const forgedRows = [{ ...rows[0], [column]: value }];
          cases.push(["POST", "/import", { table: "x_users", mode, dryRun: true, rows: forgedRows }, "column_not_editable:" + column]);
          cases.push(["POST", "/import", { table: "x_users", mode, previewToken: good.body.previewToken, rows: forgedRows }, "column_not_editable:" + column]);
        }
      }
      cases.push(["POST", "/import", {
        table: "x_users", mode: "upsert", dryRun: true, hasHeader: true, delimiter: "csv",
        text: "id,x_name,actor_snapshot_version\n" + actor + ",fixture,999",
      }, "column_not_editable:" + column]);
      // A valid token for an ordinary payload must not authorize a protected field.
      for (const [method, path, payload, error] of cases) {
        const result = await callHono(method, path, payload);
        assert.equal(result.status, 400, method + " " + path);
        assert.deepEqual(result.body, { error });
        const cacheControl = new Set((result.headers.get("cache-control") ?? "")
          .split(",").map((value) => value.trim().toLowerCase()));
        assert.ok(cacheControl.has("private"), "future system-owned cell denial stays private");
        assert.ok(cacheControl.has("no-store"), "future system-owned cell denial is never shared-cached");
        assert.deepEqual(snapshot(), before, "no actor/audit/queue/nonce side effects");
        assert.equal(honoD1.stats.writes, stats.writes);
        assert.equal(honoD1.stats.batches, stats.batches);
      }
      assert.equal(cases.length, 25);
      assert.equal(honoSqlite.prepare("SELECT actor_snapshot_version AS v FROM x_users WHERE id=?").get(actor).v, 17);
      // Do not apply an otherwise legal mutation on this hypothetical schema:
      // trigger-aware default/audit-image/CAS behavior remains a rollout gate.
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 U02: write/import provider diagnostics never reflect forged column details", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono, callCurrent } = createFixture();
    // Genuine RH-008 validation retains the detailed CURRENT error envelope.
    for (const [table, row, expected] of [
      ["software_catalog", { not_a_column: "x" }, "unknown_column:not_a_column"],
      ["events", { visibility_status: "private" }, "column_not_editable:visibility_status"],
    ]) {
      const body = { table, dryRun: true, rows: [row] };
      const current = await callCurrent(currentImportRoute, "POST", "/import", body);
      const target = await callHono("POST", "/import", body);
      assert.equal(current.status, 400);
      assert.equal(target.status, 400);
      assert.deepEqual(current.body, { error: expected });
      assert.deepEqual(target.body, current.body);
    }

    const beforeAudits = allAudits(honoSqlite);
    const beforeQueue = allQueueRows(honoSqlite);
    const beforeRows = honoSqlite.prepare("SELECT * FROM software_catalog ORDER BY id").all();
    const beforeBatches = honoD1.stats.batches;
    const beforeWrites = honoD1.stats.writes;
    const originalPrepare = honoD1.prepare;
    const originalError = console.error;
    const canary = "MIG0638_PROVIDER_CANARY";
    const hostileMessage = Object.defineProperty(new Error(), "message", {
      get() { throw new Error(canary); },
    });
    const hostilePrototype = new Proxy({}, {
      getPrototypeOf() { throw new Error(canary); },
    });
    const forged = [
      new Error("unknown_column:" + canary),
      new Error("column_not_editable:" + canary),
      new Error("provider params: " + canary),
      // A catalog SELECT cannot establish any of these client/constraint errors.
      new Error("preview_required"),
      new Error("row_not_found"),
      new Error("unknown_table"),
      new Error("db_unavailable"),
      new Error("batch_too_large"),
      new Error("UNIQUE constraint failed: " + canary),
      hostileMessage,
      hostilePrototype,
    ];
    const row = { id: "sw-redaction", name: "New", normalized_name: "new", created_at: "1", updated_at: "1" };
    const logs = [];
    let injected = 0;
    try {
      console.error = (...args) => logs.push(args);
      const stages = ["prepare", "bind", "all"];
      for (const fault of forged) {
        for (const stage of stages) {
          for (const [method, path, body] of [
            ["POST", "/data", { table: "software_catalog", row }],
            ["PATCH", "/data", { table: "software_catalog", primaryKey: { id: "sw-base" }, column: "name", value: "Fault candidate" }],
            ["DELETE", "/data", { table: "software_catalog", primaryKey: { id: "sw-base" } }],
            ["POST", "/import", { table: "software_catalog", dryRun: true, rows: [row] }],
          ]) {
            resetAllCaches();
            honoD1.prepare = (sql) => {
              if (!sql.includes("FROM pragma_table_xinfo(?) AS x")) return originalPrepare(sql);
              if (stage === "prepare") {
                injected++;
                throw fault;
              }
              const stmt = originalPrepare(sql);
              return {
                ...stmt,
                bind(...params) {
                  if (stage === "bind") {
                    injected++;
                    throw fault;
                  }
                  return {
                    ...stmt.bind(...params),
                    all: async () => {
                      injected++;
                      throw fault;
                    },
                  };
                },
              };
            };
            const result = await callHono(method, path, body);
            assert.equal(result.status, 500, stage);
            assert.deepEqual(result.body, { error: "internal_error" });
            assert.match(result.headers.get("cache-control"), /private.*no-store/);
          }
        }
      }
      assert.equal(injected, forged.length * stages.length * 4);
      assert.deepEqual(logs, Array.from({ length: injected }, () => ["[spreadsheet] WRITE_FAILED"]));

      // Even a broken diagnostic sink must not replace the response.
      resetAllCaches();
      console.error = () => { throw new Error(canary); };
      const result = await callHono("POST", "/data", { table: "software_catalog", row });
      assert.equal(result.status, 500);
      assert.deepEqual(result.body, { error: "internal_error" });
      assert.match(result.headers.get("cache-control"), /private.*no-store/);
      assert.equal(injected, forged.length * stages.length * 4 + 1);
    } finally {
      honoD1.prepare = originalPrepare;
      console.error = originalError;
    }
    assert.equal(honoD1.stats.batches, beforeBatches);
    assert.equal(honoD1.stats.writes, beforeWrites);
    assert.deepEqual(allAudits(honoSqlite), beforeAudits);
    assert.deepEqual(allQueueRows(honoSqlite), beforeQueue);
    assert.deepEqual(honoSqlite.prepare("SELECT * FROM software_catalog ORDER BY id").all(), beforeRows);
  });

  test("MIG-0638 U01/U02: row, FK and UPSERT preflight provider errors are internal failures", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    const upsert = {
      table: "software_catalog", mode: "upsert",
      rows: [{ id: "sw-base", name: "After preflight", normalized_name: "base soft", created_at: "100", updated_at: "101" }],
    };
    const preview = await callHono("POST", "/import", { ...upsert, dryRun: true });
    assert.equal(preview.status, 200);
    contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview.body);
    const apply = { ...upsert, previewToken: preview.body.previewToken };
    const slotsUpsert = {
      table: "slots", mode: "upsert",
      rows: [{ id: "slot-provider-fault", event_id: "a-open", reserved_by_user_id: "u_root", x_user_id: "alice_x", slot_label: "Provider fault" }],
    };
    const slotsPreview = await callHono("POST", "/import", { ...slotsUpsert, dryRun: true });
    assert.equal(slotsPreview.status, 200);
    const slotsApply = { ...slotsUpsert, previewToken: slotsPreview.body.previewToken };
    // Cold eligible PATCH/DELETE now use one WITH catalog+snapshot statement; keep the legacy SELECT fallback covered too.
    const rowRead = sql => sql.startsWith('SELECT * FROM "software_catalog" WHERE "id" = ? LIMIT ') ||
      (sql.startsWith("WITH catalog AS (") && sql.includes('snapshot AS (') && sql.includes('"software_catalog"'));
    const cases = [
      ["PATCH", "/data", { table: "software_catalog", primaryKey: { id: "sw-base" }, column: "name", value: "changed" }, rowRead],
      ["DELETE", "/data", { table: "software_catalog", primaryKey: { id: "sw-base" } }, rowRead],
      ["PATCH", "/data", { table: "slots", primaryKey: { id: "slot-base" }, column: "event_id", value: "a-open" },
        sql => sql.startsWith('SELECT "id" AS value FROM "events" WHERE "id" IN (') ||
        (sql.startsWith("WITH snapshot AS (") &&
          /fk_\d+ AS \(SELECT "id" AS value FROM "events"/.test(sql))],
      ["POST", "/import", apply, rowRead],
      ["POST", "/import", slotsApply, sql => sql.startsWith("WITH requested") && sql.includes('"slots"')],
    ];
    const snapshot = () => ({
      rows: honoSqlite.prepare("SELECT * FROM software_catalog ORDER BY id").all(),
      slots: honoSqlite.prepare("SELECT * FROM slots ORDER BY id").all(),
      nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
      audits: allAudits(honoSqlite),
      queue: allQueueRows(honoSqlite),
    });
    const before = snapshot();
    const beforeBatches = honoD1.stats.batches;
    const beforeWrites = honoD1.stats.writes;
    const originalPrepare = honoD1.prepare;
    const originalError = console.error;
    const faults = [
      new Error("preview_required"),
      new Error("row_not_found"),
      new Error("FOREIGN KEY constraint failed: PREFLIGHT_CANARY"),
      Object.defineProperty(new Error(), "message", { get() { throw new Error("PREFLIGHT_CANARY"); } }),
    ];
    const stages = ["prepare", "bind", "all"];
    const logs = [];
    let injected = 0;
    try {
      console.error = (...args) => logs.push(args);
      for (const [method, path, body, matches] of cases) {
        for (const fault of faults) {
          for (const stage of stages) {
            resetAllCaches();
            const prior = injected;
            honoD1.prepare = sql => {
              if (!matches(sql)) return originalPrepare(sql);
              if (stage === "prepare") { injected++; throw fault; }
              const stmt = originalPrepare(sql);
              return {
                ...stmt,
                bind(...params) {
                  if (stage === "bind") { injected++; throw fault; }
                  return {
                    ...stmt.bind(...params),
                    async all() { injected++; throw fault; },
                  };
                },
              };
            };
            const result = await callHono(method, path, body);
            assert.equal(injected, prior + 1, method + " " + path + " " + stage);
            assert.equal(result.status, 500);
            assert.deepEqual(result.body, { error: "internal_error" });
            assert.match(result.headers.get("cache-control"), /private.*no-store/);
          }
        }
      }
      assert.equal(injected, cases.length * faults.length * stages.length);
      assert.deepEqual(logs, Array.from({ length: injected }, () => ["[spreadsheet] WRITE_FAILED"]));
    } finally {
      honoD1.prepare = originalPrepare;
      console.error = originalError;
    }
    assert.equal(honoD1.stats.batches, beforeBatches);
    assert.equal(honoD1.stats.writes, beforeWrites);
    assert.deepEqual(snapshot(), before);

    // The same signed preview is still usable: failed reads must not consume
    // the nonce, create audits or prevent a legitimate retry.
    const recovered = await callHono("POST", "/import", apply);
    assert.equal(recovered.status, 200);
    contracts.AdminSpreadsheetImportApplyResponseSchema.parse(recovered.body);
    assert.equal(recovered.body.updated, 1);
    assert.equal(honoSqlite.prepare("SELECT name FROM software_catalog WHERE id = 'sw-base'").get().name, "After preflight");
    assert.equal(honoD1.stats.batches, beforeBatches + 1);
  });

  test("MIG-0638 U02: slots signed Import UPSERT fails closed on FK and malformed snapshot receipts", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    const snapshot = () => ({
      slots: honoSqlite.prepare("SELECT * FROM slots ORDER BY id").all(),
      nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
      audits: allAudits(honoSqlite),
      queue: allQueueRows(honoSqlite),
    });
    const invalidFkBody = {
      table: "slots",
      mode: "upsert",
      rows: [{
        id: "slot-invalid-fk",
        event_id: "missing-event",
        reserved_by_user_id: "u_root",
        x_user_id: "alice_x",
        slot_label: "Invalid FK",
      }],
    };
    const invalidFkPreview = await callHono("POST", "/import", { ...invalidFkBody, dryRun: true });
    assert.equal(invalidFkPreview.status, 200);
    const invalidFkApply = { ...invalidFkBody, previewToken: invalidFkPreview.body.previewToken };
    const beforeInvalidFk = snapshot();
    const writesBeforeInvalidFk = honoD1.stats.writes;
    const batchesBeforeInvalidFk = honoD1.stats.batches;
    const invalidFk = await callHono("POST", "/import", invalidFkApply);
    assert.equal(invalidFk.status, 400);
    assert.deepEqual(invalidFk.body, { error: "foreign_key_violation" });
    assert.deepEqual(snapshot(), beforeInvalidFk, "FK rejection must not consume the nonce or mutate rows/audit/Queue");
    assert.equal(honoD1.stats.writes, writesBeforeInvalidFk);
    assert.equal(honoD1.stats.batches, batchesBeforeInvalidFk);

    const malformedBody = {
      table: "slots",
      mode: "upsert",
      rows: [{
        id: "slot-malformed-receipt",
        event_id: "a-open",
        reserved_by_user_id: "u_root",
        x_user_id: "alice_x",
        slot_label: "Malformed receipt",
      }],
    };
    const malformedPreview = await callHono("POST", "/import", { ...malformedBody, dryRun: true });
    assert.equal(malformedPreview.status, 200);
    const malformedApply = { ...malformedBody, previewToken: malformedPreview.body.previewToken };
    const beforeMalformed = snapshot();
    const writesBeforeMalformed = honoD1.stats.writes;
    const batchesBeforeMalformed = honoD1.stats.batches;
    const originalPrepare = honoD1.prepare;
    let getterCalls = 0, injected = 0;
    const accessor = (row, key) => Object.defineProperty({ ...row }, key, {
      get() { getterCalls++; return row[key]; },
    });
    const replaceRow = (rows, kind, transform) => {
      const index = rows.findIndex(row => row.kind === kind);
      assert.ok(index >= 0, kind);
      const copy = [...rows];
      copy[index] = transform(rows[index]);
      return copy;
    };
    const faults = [
      rows => replaceRow(rows, "snapshot", row => {
        const copy = { ...row };
        delete copy["__mig0638_snapshot_id"];
        return copy;
      }),
      ...["kind", "rowIndex", "snapshotCount", "__mig0638_snapshot_id"].map(key =>
        rows => replaceRow(rows, "snapshot", row => accessor(row, key))),
      ...["fkIndex", "value"].map(key =>
        rows => replaceRow(rows, "fk", row => accessor(row, key))),
      rows => Object.defineProperty([...rows], "0", {
        get() { getterCalls++; return rows[0]; },
      }),
      rows => {
        const copy = [...rows];
        delete copy[0];
        return Object.setPrototypeOf(copy, Object.assign(Object.create(Array.prototype), { 0: rows[0] }));
      },
      rows => replaceRow(rows, "snapshot", row => new Proxy(row, {
        getOwnPropertyDescriptor() { throw new Error("PRIVATE_DESCRIPTOR_CANARY"); },
      })),
    ];
    try {
      for (const [index, fault] of faults.entries()) {
        resetAllCaches();
        honoD1.prepare = (sql) => {
          const statement = originalPrepare(sql);
          if (!sql.startsWith("WITH requested") || !sql.includes('"slots"')) return statement;
          return {
            ...statement,
            bind(...params) {
              const bound = statement.bind(...params);
              return {
                ...bound,
                async all() {
                  const receipt = await bound.all();
                  injected++;
                  return { ...receipt, results: fault(receipt.results) };
                },
              };
            },
          };
        };
        const malformed = await callHono("POST", "/import", malformedApply);
        assert.equal(injected, index + 1);
        assert.equal(malformed.status, 500, "fault " + index);
        assert.deepEqual(malformed.body, { error: "internal_error" });
        assert.match(malformed.headers.get("cache-control"), /private.*no-store/);
        assert.deepEqual(snapshot(), beforeMalformed, "malformed D1 receipt must fail before nonce/audit/Queue mutation");
        assert.equal(honoD1.stats.writes, writesBeforeMalformed);
        assert.equal(honoD1.stats.batches, batchesBeforeMalformed);
      }
    } finally {
      honoD1.prepare = originalPrepare;
    }
    assert.equal(getterCalls, 0);
  });


  test("MIG-0638 U02: video_chapters signed Import UPSERT combines snapshot and both FK groups", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    insert(honoSqlite, "video_chapters", {
      id: "chapter-base",
      video_id: "av-pending-1",
      x_user_id: "alice_x",
      chapter_time: 5,
      chapter_label: "Before",
      note: null,
      visibility: "public",
      created_at: 100,
      updated_at: 100,
    });

    const coldBody = {
      table: "video_chapters",
      mode: "upsert",
      rows: [
        {
          id: "chapter-base",
          video_id: "av-pending-1",
          x_user_id: "alice_x",
          chapter_time: "5",
          chapter_label: "Updated chapter",
          updated_at: "200",
        },
        {
          id: "chapter-import-cold",
          video_id: "av-pending-1",
          chapter_time: "12.5",
          chapter_label: "Inserted chapter",
          created_at: "101",
          updated_at: "101",
        },
      ],
    };
    const originalPrepare = honoD1.prepare;
    const combinedSql = [];
    honoD1.prepare = (sql) => {
      if (sql.startsWith("WITH catalog AS (") && sql.includes('JOIN "video_chapters"')) {
        combinedSql.push(sql);
      }
      return originalPrepare(sql);
    };
    try {
      const coldPreview = await callHono("POST", "/import", { ...coldBody, dryRun: true });
      assert.equal(coldPreview.status, 200);
      contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(coldPreview.body);

      // The combined statement carries the live catalog and all preflight receipts.
      resetAllCaches();
      const beforeCold = { ...honoD1.stats };
      const coldApply = await callHono("POST", "/import", {
        ...coldBody,
        previewToken: coldPreview.body.previewToken,
      });
      assert.equal(coldApply.status, 200);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(coldApply.body);
      assert.deepEqual(
        [coldApply.body.inserted, coldApply.body.updated, coldApply.body.skipped],
        [1, 1, 0],
      );
      assert.equal(honoD1.stats.reads - beforeCold.reads, 3,
        "cold video_chapters Import uses 3 middleware + one combined catalog/snapshot/two-FK read");
      assert.equal(honoD1.stats.batches - beforeCold.batches, 1);
      assert.ok(honoD1.stats.maxBinds <= 100);
      assert.equal(combinedSql.length, 1);
      assert.match(combinedSql[0], /fk_0 AS/);
      assert.match(combinedSql[0], /fk_1 AS/);
      assert.match(combinedSql[0], /JOIN "video_chapters"/);
      assert.match(combinedSql[0], /FROM "videos"/);
      assert.match(combinedSql[0], /FROM "x_users"/);

      const updated = honoSqlite.prepare(
        "SELECT * FROM video_chapters WHERE id = 'chapter-base'",
      ).get();
      const inserted = honoSqlite.prepare(
        "SELECT * FROM video_chapters WHERE id = 'chapter-import-cold'",
      ).get();
      assert.equal(updated.chapter_label, "Updated chapter");
      assert.equal(updated.updated_at, 200);
      assert.equal(inserted.visibility, "public", "CURRENT static default is preserved");
      assert.equal(inserted.x_user_id, null, "nullable x_user_id remains nullable");
      assert.equal(inserted.created_at, 101);
      assert.equal(inserted.updated_at, 101);

      const warmBody = {
        table: "video_chapters",
        mode: "upsert",
        rows: [{
          id: "chapter-import-warm",
          video_id: "av-pending-1",
          chapter_time: "15",
          chapter_label: "Warm chapter",
          created_at: "102",
          updated_at: "102",
        }],
      };
      const warmPreview = await callHono("POST", "/import", { ...warmBody, dryRun: true });
      assert.equal(warmPreview.status, 200);
      const beforeWarm = { ...honoD1.stats };
      const warmApply = await callHono("POST", "/import", {
        ...warmBody,
        previewToken: warmPreview.body.previewToken,
      });
      assert.equal(warmApply.status, 200);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(warmApply.body);
      assert.equal(warmApply.body.inserted, 1);
      assert.equal(honoD1.stats.reads - beforeWarm.reads, 3,
        "warm video_chapters Import uses 3 middleware + one combined catalog/snapshot/two-FK read");
      assert.equal(honoD1.stats.batches - beforeWarm.batches, 1);
      assert.equal(combinedSql.length, 2);
      const warmInserted = honoSqlite.prepare(
        "SELECT * FROM video_chapters WHERE id = 'chapter-import-warm'",
      ).get();
      assert.equal(warmInserted.visibility, "public");
      assert.equal(warmInserted.x_user_id, null);
    } finally {
      honoD1.prepare = originalPrepare;
    }
  });

  test("MIG-0638 U02: video_chapters Import UPSERT fails closed on both FK groups and malformed snapshot receipts", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    const { resolveSpreadsheetWriteTableContext } = await import("../src/routes/admin/spreadsheet/write.ts");
    const prefix = "__mig0638_video_chapters_";
    const snapshot = () => ({
      chapters: honoSqlite.prepare("SELECT * FROM video_chapters ORDER BY id").all(),
      nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
      audits: allAudits(honoSqlite),
      queue: allQueueRows(honoSqlite),
    });

    const originalPrepare = honoD1.prepare;
    let corruptReceipt = null;
    let getterCalls = 0;
    honoD1.prepare = (sql) => {
      const statement = originalPrepare(sql);
      if (!corruptReceipt || !sql.startsWith("WITH catalog AS (") ||
          !sql.includes('JOIN "video_chapters"')) return statement;
      return {
        ...statement,
        bind(...params) {
          const bound = statement.bind(...params);
          return {
            ...bound,
            async all() {
              const receipt = await bound.all();
              return {
                ...receipt,
                results: corruptReceipt(receipt.results),
              };
            },
          };
        },
      };
    };
    try {
      for (const invalid of [
        { id: "chapter-missing-video", video_id: "missing-video", x_user_id: "alice_x" },
        { id: "chapter-missing-x-user", video_id: "av-pending-1", x_user_id: "missing-x" },
      ]) {
      const body = {
        table: "video_chapters",
        mode: "upsert",
        rows: [{
          ...invalid,
          chapter_time: "20",
          chapter_label: "Invalid FK",
          created_at: "110",
          updated_at: "110",
        }],
      };
      const preview = await callHono("POST", "/import", { ...body, dryRun: true });
      assert.equal(preview.status, 200);
      const apply = { ...body, previewToken: preview.body.previewToken };
      const before = snapshot();
      const writesBefore = honoD1.stats.writes;
      const batchesBefore = honoD1.stats.batches;
      const rejected = await callHono("POST", "/import", apply);
      assert.equal(rejected.status, 400);
      assert.deepEqual(rejected.body, { error: "foreign_key_violation" });
      assert.deepEqual(snapshot(), before, "FK rejection must not consume nonce or mutate chapter/audit/Queue");
      assert.equal(honoD1.stats.writes, writesBefore);
      assert.equal(honoD1.stats.batches, batchesBefore);
    }

    const malformedBody = {
      table: "video_chapters",
      mode: "upsert",
      rows: [0, 1].map(index => ({
        id: "chapter-malformed-receipt-" + index,
        video_id: "av-pending-1",
        chapter_time: String(21 + index),
        chapter_label: "Malformed receipt",
        created_at: "111",
        updated_at: "111",
      })),
    };
    const malformedPreview = await callHono("POST", "/import", { ...malformedBody, dryRun: true });
    assert.equal(malformedPreview.status, 200);
    const malformedApply = { ...malformedBody, previewToken: malformedPreview.body.previewToken };
    const beforeMalformed = snapshot();
    const writesBeforeMalformed = honoD1.stats.writes;
    const batchesBeforeMalformed = honoD1.stats.batches;
    const faults = [
      rows => rows.map(({ [prefix + "fk_0_values_json"]: _omitted, ...row }) => row),
      rows => {
        assert.equal(rows[0][prefix + "snapshot_request_index"], 0);
        assert.equal(rows[2][prefix + "snapshot_request_index"], 0);
        assert.notEqual(rows[0][prefix + "cid"], rows[2][prefix + "cid"]);
        // Keep both the global and per-request row counts unchanged.
        return [rows[0], rows[1], rows[0], ...rows.slice(3)];
      },
      rows => rows.map((row, index) => {
        if (index !== 0) return row;
        const copy = { ...row };
        Object.defineProperty(copy, prefix + "name", {
          get() { getterCalls++; throw Error("preview_required"); },
        });
        return copy;
      }),
      rows => rows.map((row, index) => {
        if (index !== 0) return row;
        const copy = { ...row };
        Object.defineProperty(copy, "chapter_label", {
          get() { getterCalls++; throw Error("preview_required"); },
        });
        return copy;
      }),
      rows => rows.map(row => ({ ...row, chapter_label: "not an absent row" })),
      rows => rows.map(row => ({ ...row, [prefix + "fk_0_values_json"]: '["unrequested-video"]' })),
    ];
    for (const warm of [false, true]) {
      for (const fault of faults) {
        corruptReceipt = null;
        resetAllCaches();
        const prior = warm ? await resolveSpreadsheetWriteTableContext(honoD1, "video_chapters") : null;
        corruptReceipt = fault;
        const reads = honoD1.stats.reads;
        const malformed = await callHono("POST", "/import", malformedApply);
        corruptReceipt = null;
        assert.equal(malformed.status, 500, malformed.text);
        assert.deepEqual(malformed.body, { error: "internal_error" });
        assert.match(malformed.headers.get("cache-control"), /private.*no-store/);
        assert.equal(honoD1.stats.reads - reads, 3);
        assert.deepEqual(snapshot(), beforeMalformed,
          "malformed snapshot receipt must fail before nonce/audit/Queue mutation");
        assert.equal(honoD1.stats.writes, writesBeforeMalformed);
        assert.equal(honoD1.stats.batches, batchesBeforeMalformed);
        const resolved = await resolveSpreadsheetWriteTableContext(honoD1, "video_chapters");
        assert.equal(resolved.fromCache, warm);
        if (prior) assert.equal(resolved.ctx, prior.ctx);
      }
    }
    assert.equal(getterCalls, 0);
    const recovered = await callHono("POST", "/import", malformedApply);
    assert.equal(recovered.status, 200, recovered.text);
    assert.equal(recovered.body.inserted, 2);
    assert.equal(honoD1.stats.batches, batchesBeforeMalformed + 1);
    } finally {
      honoD1.prepare = originalPrepare;
    }
  });


  test("MIG-0638 U02: video_youtube_metadata signed Import UPSERT combines snapshot and video FK receipt", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    const { resolveSpreadsheetWriteTableContext } = await import("../src/routes/admin/spreadsheet/write.ts");
    const prefix = "__mig0638$video_youtube_metadata$";
    insert(honoSqlite, "video_youtube_metadata", {
      video_id: "av-pending-1",
      youtube_privacy_status: "public",
      youtube_availability_status: "available",
      duration_seconds: 120,
      view_count: 5,
      synced_at: 100,
      sync_status: "synced",
      sync_error: null,
      updated_at: 100,
    });
    const input = {
      table: "video_youtube_metadata",
      mode: "upsert",
      rows: [
        {
          video_id: "av-pending-1",
          youtube_privacy_status: "private",
          youtube_availability_status: "available",
          duration_seconds: "125",
          view_count: "10",
          updated_at: "200",
        },
        {
          video_id: "av-pending-2",
          youtube_privacy_status: "public",
          youtube_availability_status: "available",
          duration_seconds: "240",
          view_count: "20",
          updated_at: "201",
        },
      ],
    };
    const snapshot = () => ({
      metadata: honoSqlite.prepare("SELECT * FROM video_youtube_metadata ORDER BY video_id").all(),
      nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
      audits: allAudits(honoSqlite),
      queue: allQueueRows(honoSqlite),
    });
    const originalPrepare = honoD1.prepare;
    const combinedSql = [];
    let corruptReceipt = null;
    let getterCalls = 0;
    let corruptInjected = 0;
    honoD1.prepare = (sql) => {
      const statement = originalPrepare(sql);
      const isCombined = sql.startsWith("WITH catalog AS (") &&
        sql.includes('JOIN "video_youtube_metadata"');
      if (isCombined) combinedSql.push(sql);
      if (!corruptReceipt || !isCombined) return statement;
      return {
        ...statement,
        bind(...params) {
          const bound = statement.bind(...params);
          return {
            ...bound,
            async all() {
              corruptInjected += 1;
              const receipt = await bound.all();
              return {
                ...receipt,
                results: corruptReceipt(receipt.results),
              };
            },
          };
        },
      };
    };
    try {
      const preview = await callHono("POST", "/import", { ...input, dryRun: true });
      assert.equal(preview.status, 200);
      contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview.body);
      resetAllCaches();

      const beforeAudits = allAudits(honoSqlite);
      const beforeQueue = allQueueRows(honoSqlite);
      const beforeCold = { ...honoD1.stats };
      honoD1.stats.maxBinds = 0;
      const coldApply = await callHono("POST", "/import", {
        ...input,
        previewToken: preview.body.previewToken,
      });
      assert.equal(coldApply.status, 200, coldApply.text);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(coldApply.body);
      assert.deepEqual(
        [coldApply.body.inserted, coldApply.body.updated, coldApply.body.skipped],
        [1, 1, 0],
      );
      assert.equal(honoD1.stats.reads - beforeCold.reads, 3,
        "cold video_youtube_metadata Import uses 3 middleware + one combined catalog/snapshot/FK read");
      assert.equal(honoD1.stats.batches, beforeCold.batches + 1);
      assert.ok(honoD1.stats.maxBinds > 0 && honoD1.stats.maxBinds <= 100);
      assert.equal(combinedSql.length, 1);
      assert.match(combinedSql[0], /JOIN "video_youtube_metadata"/);
      assert.match(combinedSql[0], /FROM "videos"/);
      assert.match(combinedSql[0], /fk_values_json/);
      assert.equal(
        honoSqlite.prepare("SELECT youtube_privacy_status FROM video_youtube_metadata WHERE video_id = ?")
          .get("av-pending-1").youtube_privacy_status,
        "private",
      );
      const inserted = honoSqlite.prepare(
        "SELECT sync_status, view_count, youtube_privacy_status FROM video_youtube_metadata WHERE video_id = ?",
      ).get("av-pending-2");
      assert.ok(inserted);
      assert.equal(inserted.sync_status, "pending");
      assert.equal(inserted.view_count, 20);
      assert.equal(inserted.youtube_privacy_status, "public");
      assert.equal(allAudits(honoSqlite).length, beforeAudits.length + 3);
      const queuePairs = new Set(allQueueRows(honoSqlite).map(row => row.target_type + ":" + row.target_id));
      assert.ok(queuePairs.has("video:av-pending-1"));
      assert.ok(queuePairs.has("video:av-pending-2"));
      assert.ok(queuePairs.has("youtube_related_blocklist:global"));
      assert.ok(queuePairs.has("random_video_pool:global"));
      assert.ok(allQueueRows(honoSqlite).length > beforeQueue.length);

      const warmInput = {
        table: "video_youtube_metadata",
        mode: "upsert",
        rows: [{
          video_id: "av-pending-2",
          youtube_privacy_status: "private",
          updated_at: "202",
        }],
      };
      const warmPreview = await callHono("POST", "/import", { ...warmInput, dryRun: true });
      assert.equal(warmPreview.status, 200);
      const beforeWarm = { ...honoD1.stats };
      const warmApply = await callHono("POST", "/import", {
        ...warmInput,
        previewToken: warmPreview.body.previewToken,
      });
      assert.equal(warmApply.status, 200, warmApply.text);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(warmApply.body);
      assert.deepEqual(
        [warmApply.body.inserted, warmApply.body.updated, warmApply.body.skipped],
        [0, 1, 0],
      );
      assert.equal(honoD1.stats.reads - beforeWarm.reads, 3,
        "warm video_youtube_metadata Import uses 3 middleware + one combined catalog/snapshot/FK read");
      assert.equal(honoD1.stats.batches, beforeWarm.batches + 1);
      assert.equal(combinedSql.length, 2);

      const malformedBody = {
        table: "video_youtube_metadata",
        mode: "upsert",
        rows: ["av-pending-1", "av-pending-2"].map(video_id => ({
          video_id, youtube_privacy_status: "public", updated_at: "203",
        })),
      };
      const malformedPreview = await callHono("POST", "/import", { ...malformedBody, dryRun: true });
      assert.equal(malformedPreview.status, 200);
      const beforeMalformed = snapshot();
      const writesBeforeMalformed = honoD1.stats.writes;
      const batchesBeforeMalformed = honoD1.stats.batches;
      const faults = [
        rows => rows.map(({ [prefix + "fk_values_json"]: _omitted, ...row }) => row),
        rows => {
          assert.equal(rows[0][prefix + "cid"], rows[1][prefix + "cid"]);
          assert.notEqual(rows[0].video_id, rows[1].video_id);
          return [rows[0], rows[0], ...rows.slice(2)];
        },
        rows => rows.map((row, index) => {
          if (index !== 0) return row;
          const copy = { ...row };
          Object.defineProperty(copy, prefix + "name", {
            get() { getterCalls++; throw Error("preview_required"); },
          });
          return copy;
        }),
        rows => rows.map((row, index) => {
          if (index !== 0) return row;
          const copy = { ...row };
          Object.defineProperty(copy, "view_count", {
            get() { getterCalls++; throw Error("preview_required"); },
          });
          return copy;
        }),
        rows => rows.map((row, index) => index === 0 ? { ...row, view_count: 99999 } : row),
        rows => rows.map(row => ({ ...row, [prefix + "fk_values_json"]: '["av-pending-1","unrequested"]' })),
      ];
      for (const warm of [false, true]) {
        for (const fault of faults) {
          corruptReceipt = null;
          resetAllCaches();
          const prior = warm ? await resolveSpreadsheetWriteTableContext(honoD1, "video_youtube_metadata") : null;
          const readsBeforeMalformed = honoD1.stats.reads;
          corruptReceipt = fault;
          let malformed;
          try {
            malformed = await callHono("POST", "/import", {
              ...malformedBody,
              previewToken: malformedPreview.body.previewToken,
            });
          } finally {
            corruptReceipt = null;
          }
          assert.equal(malformed.status, 500, malformed.text);
          assert.deepEqual(malformed.body, { error: "internal_error" });
          assert.match(malformed.headers.get("cache-control"), /private.*no-store/);
          assert.equal(honoD1.stats.reads - readsBeforeMalformed, 3);
          assert.equal(honoD1.stats.writes, writesBeforeMalformed);
          assert.equal(honoD1.stats.batches, batchesBeforeMalformed);
          assert.deepEqual(snapshot(), beforeMalformed,
            "malformed receipt must fail before metadata/audit/Queue/nonce mutation");
          const resolved = await resolveSpreadsheetWriteTableContext(honoD1, "video_youtube_metadata");
          assert.equal(resolved.fromCache, warm);
          if (prior) assert.equal(resolved.ctx, prior.ctx);
        }
      }
      assert.equal(corruptInjected, 2 * faults.length);
      assert.equal(getterCalls, 0);

      const missingBody = {
        table: "video_youtube_metadata",
        mode: "upsert",
        rows: [{ video_id: "missing-video", updated_at: "204" }],
      };
      const missingPreview = await callHono("POST", "/import", { ...missingBody, dryRun: true });
      assert.equal(missingPreview.status, 200);
      const beforeMissing = snapshot();
      const writesBeforeMissing = honoD1.stats.writes;
      const batchesBeforeMissing = honoD1.stats.batches;
      const readsBeforeMissing = honoD1.stats.reads;
      const missing = await callHono("POST", "/import", {
        ...missingBody,
        previewToken: missingPreview.body.previewToken,
      });
      assert.equal(missing.status, 400);
      assert.deepEqual(missing.body, { error: "foreign_key_violation" });
      assert.equal(honoD1.stats.reads - readsBeforeMissing, 3);
      assert.equal(honoD1.stats.writes, writesBeforeMissing);
      assert.equal(honoD1.stats.batches, batchesBeforeMissing);
      assert.deepEqual(snapshot(), beforeMissing,
        "missing videos.id must not consume the signed nonce or mutate metadata/audit/Queue");
      assert.equal(combinedSql.length, 3 + 2 * faults.length);

      // A valid absent-row sentinel is all-null, not just a null PK.
      resetAllCaches();
      corruptReceipt = rows => rows.map(row => ({ ...row, view_count: 1 }));
      const missingMalformed = await callHono("POST", "/import", {
        ...missingBody,
        previewToken: missingPreview.body.previewToken,
      });
      corruptReceipt = null;
      assert.equal(missingMalformed.status, 500, missingMalformed.text);
      assert.deepEqual(missingMalformed.body, { error: "internal_error" });
      assert.equal((await resolveSpreadsheetWriteTableContext(honoD1, "video_youtube_metadata")).fromCache, false);
      assert.deepEqual(snapshot(), beforeMissing);
      assert.equal(honoD1.stats.writes, writesBeforeMissing);
      assert.equal(honoD1.stats.batches, batchesBeforeMissing);

      // Reusing the original signed token after malformed receipts is safe.
      const recovered = await callHono("POST", "/import", {
        ...malformedBody,
        previewToken: malformedPreview.body.previewToken,
      });
      assert.equal(recovered.status, 200, recovered.text);
      assert.equal(recovered.body.updated, 2);
      assert.equal(honoD1.stats.batches, batchesBeforeMalformed + 1);
    } finally {
      honoD1.prepare = originalPrepare;
    }
  });

  test("MIG-0638 fallback release lookup distinguishes absent videos from incomplete receipts", async () => {
    const { loadSpreadsheetVideoReleaseEvents } = await import("../src/routes/admin/spreadsheet/write.ts");
    const sqlite = createSqlite();
    try {
      seed(sqlite);
      insert(sqlite, "video_events", { video_id: "av-pending-1", event_id: "a-ended" });
      sqlite.prepare("UPDATE videos SET primary_event_id='a-ended' WHERE id='av-pending-1'").run();
      const d1 = createAtomicD1(sqlite);
      const ids = ["av-pending-1", "new-video-absent", "av-overflow"];
      const audits = ids.map(id => ({ table_name:"videos", before:null, after:{id} }));
      const expectedRows = sqlite.prepare(
        'SELECT v.id AS videoId,ve.event_id AS eventId,v.primary_event_id AS primaryEventId ' +
        'FROM videos v LEFT JOIN video_events ve ON ve.video_id=v.id WHERE v.id IN (?,?,?) LIMIT 257'
      ).all(...ids);
      const expected = new Map();
      for (const row of expectedRows) {
        const events = new Set(expected.get(row.videoId) ?? []);
        for (const id of [row.eventId,row.primaryEventId]) if (id?.trim()) events.add(id.trim());
        expected.set(row.videoId,[...events]);
      }
      let reads = 0, getters = 0;
      const run = transform => loadSpreadsheetVideoReleaseEvents({
        prepare(query) {
          return { bind(...params) {
            assert.deepEqual(params,ids,"same three binds");
            assert.match(query,/WITH requested\(videoId\) AS \(VALUES/i);
            return { all: async () => {
              reads++;
              const receipt = await d1.prepare(query).bind(...params).all();
              return { ...receipt, results: transform(receipt.results) };
            } };
          } };
        },
      }, audits);
      const identity = rows => rows;
      assert.deepEqual(await run(identity), {eventIdsByVideo:expected,reads:1});
      assert.ok(expected.has("av-pending-1"));
      assert.ok(!expected.has("new-video-absent"));
      const validReads = reads;
      // Verify the intended fault fixture outside the loader's catch block.
      assert.ok(expectedRows.some(row => row.videoId === "av-pending-1" && row.eventId === "a-open"));
      assert.ok(expectedRows.some(row => row.videoId === "av-pending-1" && row.eventId === "a-ended"));
      const faults = [
        () => [],
        // Keep another row for this video: ID coverage alone cannot detect
        // the loss of one event link.
        rows => rows.filter(row => !(row.videoId === "av-pending-1" && row.eventId === "a-open")),
        // Preserve selectedCount and video coverage; manufacture a NULL
        // LEFT JOIN placeholder alongside a real event in both row orders.
        rows => rows.map(row => row.videoId === "av-pending-1" && row.eventId === "a-open"
          ? {...row,eventId:null} : row),
        rows => rows.map(row => row.videoId === "av-pending-1" && row.eventId === "a-ended"
          ? {...row,eventId:null} : row),
        rows => rows.map((row,i) => i === 0 ? {...row,selectedCount:row.selectedCount + 1} : row),
        ...[undefined, null, "3", -1, 1.5, 258, Infinity, true].map(selectedCount =>
          rows => rows.map(row => ({...row,selectedCount}))),
        rows => rows.map((row,i) => i === 0 ? Object.defineProperty({...row},"selectedCount",{
          get(){getters++;return row.selectedCount},
        }) : row),
        rows => rows.map(row => ({...row, selectedCount:0})),
        rows => rows.filter(row => row.videoId !== "av-pending-1"),
        rows => rows.filter(row => row.present !== 0),
        rows => [...rows,rows[0]],
        rows => [...rows,rows.find(row => row.present === 0)],
        rows => [...rows,{videoId:"av-pending-1",eventId:null,primaryEventId:null,present:0,selectedCount:rows[0].selectedCount}],
        rows => rows.map(row => row.present === 0 ? {...row,eventId:"wrong"} : row),
        rows => rows.map((row,i) => i === 0 ? {...row,present:true} : row),
        rows => rows.map((row,i) => i === 0 ? {...row,videoId:"unrequested"} : row),
        rows => {
          const result = [...rows]; delete result[0]; return result;
        },
        rows => {
          const result = [...rows];
          Object.defineProperty(result,0,{get(){getters++;return rows[0]}});
          return result;
        },
        rows => rows.map((row,i) => i === 0 ? Object.create(row) : row),
        rows => rows.map((row,i) => i === 0 ? Object.defineProperty({...row},"eventId",{
          get(){getters++;return row.eventId},
        }) : row),
        rows => rows.map((row,i) => i === 0 ? {...row,eventId:42} : row),
      ];
      for (const transform of faults) {
        await assert.rejects(run(transform),/spreadsheet_release_lookup_failed/);
      }
      assert.equal(reads,validReads+faults.length);
      assert.equal(getters,0);
      assert.equal(d1.stats.reads,reads);
      assert.equal(d1.stats.batches,0);
      assert.equal(d1.stats.writes,0);
      assert.deepEqual(await loadSpreadsheetVideoReleaseEvents(d1,[]),{eventIdsByVideo:new Map(),reads:0});
    } finally { sqlite.close(); }
  });

  test("MIG-0638 fallback release cap excludes explicit absence markers", async () => {
    const { loadSpreadsheetVideoReleaseEvents, SPREADSHEET_STATIC_REBUILD_SPLIT_REQUIRED } =
      await import("../src/routes/admin/spreadsheet/write.ts");
    const ids = Array.from({length:80},(_,i) => "cap-video-" + i);
    const audits = ids.map(id => ({table_name:"videos",before:null,after:{id}}));
    for (const n of [0,255,256,257]) {
      let reads = 0;
      const absent = (n === 0 ? ids : ids.slice(1)).map(videoId =>
        ({videoId,eventId:null,primaryEventId:null,present:0,selectedCount:n}));
      const present = Array.from({length:n},(_,i) =>
        ({videoId:ids[0],eventId:"event-"+i,primaryEventId:null,present:1,selectedCount:n}));
      const d1 = {prepare(sql) {
        assert.match(sql,/LIMIT 257\b/);
        return {bind(...params) {
          assert.deepEqual(params,ids);
          return {all:async () => {
            reads++;
            return {success:true,results:[...present,...absent]};
          }};
        }};
      }};
      if (n <= 256) {
        const result = await loadSpreadsheetVideoReleaseEvents(d1,audits);
        assert.equal(result.reads,1);
        assert.deepEqual(result.eventIdsByVideo,n === 0 ? new Map() : new Map([[ids[0],present.map(row=>row.eventId)]]));
      } else {
        await assert.rejects(loadSpreadsheetVideoReleaseEvents(d1,audits),
          {message:SPREADSHEET_STATIC_REBUILD_SPLIT_REQUIRED});
      }
      assert.equal(reads,1);
      // A lost overflow sentinel must not look like a complete 256-row receipt.
      if (n === 257) {
        const truncated = {prepare() {
          return {bind() {return {all:async () => ({
            success:true,results:[...present.slice(0,256),...absent],
          })}}};
        }};
        await assert.rejects(loadSpreadsheetVideoReleaseEvents(truncated,audits),
          /spreadsheet_release_lookup_failed/);
      }
    }
  });

  test("MIG-0638 U01/U02: release lookup rejects malformed receipts before mutation and nonce consumption", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    // The fixture already links av-pending-1 to a-open. A second link and
    // primary event exercise repeated video IDs and distinct event targets.
    insert(honoSqlite, "video_events", { video_id: "av-pending-1", event_id: "a-ended" });
    honoSqlite.prepare("UPDATE videos SET primary_event_id = 'a-ended' WHERE id = 'av-pending-1'").run();
    const patch = { table: "video_members", primaryKey: { id: "vm-1" }, column: "name", value: "Edited Member" };
    const upsert = { table: "video_members", mode: "upsert", rows: [{ id: "vm-1", video_id: "av-pending-1", name: "Imported Member" }] };
    const preview = await callHono("POST", "/import", { ...upsert, dryRun: true });
    assert.equal(preview.status, 200);
    contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview.body);
    const apply = { ...upsert, previewToken: preview.body.previewToken };
    const snapshot = () => ({
      members: honoSqlite.prepare("SELECT * FROM video_members ORDER BY id").all(),
      audits: allAudits(honoSqlite),
      queue: allQueueRows(honoSqlite),
      nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
    });
    const before = snapshot();
    const beforeWrites = honoD1.stats.writes;
    const beforeBatches = honoD1.stats.batches;
    const originalPrepare = honoD1.prepare;
    const originalError = console.error;
    // POST /import (video_members upsert) now uses the combined requested snapshot + FK + release CTE.
    // Transform actual receipts just like snapshotFaults while preserving every malformed release-row failure mode.
    const invalidImport = [
      () => ({ success: true }),
      receipt => ({ ...receipt, success: false }),
      receipt => ({ ...receipt, results: null }),
      receipt => ({ ...receipt, results: "not-an-array" }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => {
          if (row.kind !== "release") return row;
          const copy = { ...row };
          delete copy.primaryEventId;
          return copy;
        }),
      }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => (row.kind === "release" ? { ...row, videoId: "unrequested" } : row)),
      }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => (row.kind === "release" ? { ...row, eventId: 42 } : row)),
      }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => (row.kind === "release" ? Object.assign(Object.create(row), { kind: "release" }) : row)),
      }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row =>
          row.kind === "release"
            ? Object.defineProperty({ ...row }, "eventId", { get() { throw new Error("preview_required"); } })
            : row,
        ),
      }),
      () => Object.defineProperty({ success: true }, "results", {
        get() { throw new Error("row_not_found"); },
      }),
    ];
    let validGetterCalls = 0;
    const accessor = (object, key) => Object.defineProperty({ ...object }, key, {
      get() { validGetterCalls++; return object[key]; },
    });
    const forgeAbsent = row => {
      const copy = { ...row, __mig0638_snapshot_count: 0 };
      for (const key of Object.keys(copy)) {
        if (!key.startsWith("__mig0638_")) copy[key] = null;
      }
      return copy;
    };
    const invalidSnapshot = [
      // A valid-looking accessor is not a data receipt.
      receipt => accessor(receipt, "success"),
      receipt => accessor(receipt, "results"),
      ...["id", "__mig0638_snapshot_count", "__mig0638_fk_0_count",
        "__mig0638_release_event_id"].map(key => receipt => ({
        ...receipt, results: receipt.results.map(row => accessor(row, key)),
      })),
      receipt => ({
        ...receipt, results: Object.defineProperty([...receipt.results], "0", {
          get() { validGetterCalls++; return receipt.results[0]; },
        }),
      }),
      receipt => {
        const results = [...receipt.results];
        delete results[0];
        return { ...receipt, results };
      },
      receipt => ({
        ...receipt, results: [new Proxy(receipt.results[0], {
          getOwnPropertyDescriptor() { throw new Error("PRIVATE_RECEIPT_CANARY"); },
        }), ...receipt.results.slice(1)],
      }),
      // A zero snapshot cannot have a release count or any FK witness.
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => {
          const copy = forgeAbsent(row);
          for (const key of Object.keys(copy)) {
            if (key.startsWith("__mig0638_fk_")) copy[key] = key.endsWith("_count") ? 0 : null;
          }
          return copy;
        }),
      }),
      receipt => ({
        ...receipt,
        results: [{
          ...forgeAbsent(receipt.results[0]),
          __mig0638_release_count: 0,
          __mig0638_release_video_id: null,
          __mig0638_release_event_id: null,
          __mig0638_release_primary_event_id: null,
        }],
      }),
      () => ({ success: true }),
      receipt => ({ ...receipt, success: false }),
      receipt => ({ ...receipt, results: null }),
      receipt => ({ ...receipt, results: "not-an-array" }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => {
          const copy = { ...row };
          delete copy.id;
          return copy;
        }),
      }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => ({ ...row, __mig0638_snapshot_count: 3 })),
      }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => ({ ...row, __mig0638_fk_0_expected: "unrequested" })),
      }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => ({ ...row, __mig0638_release_event_id: 42 })),
      }),
      receipt => ({
        ...receipt,
        results: receipt.results.map(row => Object.defineProperty(
          { ...row },
          "__mig0638_release_event_id",
          { get() { throw new Error("preview_required"); } },
        )),
      }),
      () => Object.defineProperty({ success: true }, "results", {
        get() { throw new Error("row_not_found"); },
      }),
    ];
    const providerFaults = ["prepare", "bind", "all"].map(stage => ({
      stage,
      error: new Error("FOREIGN KEY constraint failed: RELEASE_CANARY"),
    }));
    const importFaults = [
      ...invalidImport.map(receipt => ({ stage: "all", receipt })),
      ...providerFaults,
    ];
    const snapshotFaults = [
      ...invalidSnapshot.map(receipt => ({ stage: "all", receipt })),
      ...providerFaults,
    ];
    const logs = [];
    let injected = 0;
    try {
      console.error = (...args) => logs.push(args);
      const deleteBody = { table: "video_members", primaryKey: { id: "vm-1" } };
      for (const [method, path, body] of [
        ["PATCH", "/data", patch],
        ["DELETE", "/data", deleteBody],
        ["POST", "/import", apply],
      ]) {
        const snapshotCte = method !== "POST";
        const methodFaults = snapshotCte ? snapshotFaults : importFaults;
        const schemaFkColumns = honoSqlite
          .prepare('PRAGMA foreign_key_list("video_members")')
          .all()
          .map(row => row.from);
        for (const [faultIndex, fault] of methodFaults.entries()) {
          resetAllCaches();
          // Keep this original member-only receipt matrix on the warm path.
          // Separate cold tagged-receipt tests cover fusion.
          if (snapshotCte) {
            honoD1.prepare = originalPrepare;
            await resolveSpreadsheetWriteTableContext(honoD1, "video_members");
          }
          const prior = injected;
          let actualReadError = null;
          honoD1.prepare = sql => {
            const releaseLookup = sql.includes('LEFT JOIN "video_events" ve ON ve."video_id" = v."id"');
            const combinedLookup = snapshotCte
              ? sql.startsWith("WITH snapshot AS (")
              : sql.startsWith("WITH requested (");
            if (!releaseLookup || !combinedLookup) return originalPrepare(sql);
            if (fault.stage === "prepare") { injected++; throw fault.error; }
            const stmt = originalPrepare(sql);
            return {
              ...stmt,
              bind(...params) {
                if (method === "POST") {
                  assert.equal(params[0], "vm-1");
                  assert.equal(params.length, 2 + 2 * schemaFkColumns.length);
                  assert.deepEqual(params.slice(1, -1).filter(v => v !== null), ["av-pending-1", "av-pending-1"]);
                  assert.ok(typeof params[params.length - 1] === "string" && params[params.length - 1].includes(" "));
                } else {
                  assert.deepEqual(params.slice(0, 3), [
                    "vm-1",
                    method === "PATCH" ? "name" : null,
                    method === "PATCH" ? "Edited Member" : null,
                  ]);
                  assert.equal(params.length, 4 + schemaFkColumns.length);
                  assert.deepEqual([...params.slice(3, -1)].sort(), [...schemaFkColumns].sort());
                  assert.ok(typeof params[params.length - 1] === "string" && params[params.length - 1].includes(" "));
                }
                if (fault.stage === "bind") { injected++; throw fault.error; }
                return {
                  ...stmt.bind(...params),
                  async all() {
                    injected++;
                    if (fault.error) throw fault.error;
                    try {
                      const actual = await stmt.bind(...params).all();
                      return fault.receipt(actual);
                    } catch (error) {
                      actualReadError = error instanceof Error ? error.message : String(error);
                      throw error;
                    }
                  },
                };
              },
            };
          };
          const response = await callHono(method, path, body);
          assert.equal(injected, prior + 1, method + " " + path + " " + fault.stage);
          if (fault.stage === "all" && !fault.error) {
            assert.equal(actualReadError, null, method + " " + path + " underlying snapshot CTE read");
          }
          const diagnostic = method + " " + path + " fault " + faultIndex + " (" + fault.stage + ")";
          assert.equal(response.status, 500, diagnostic);
          assert.deepEqual(response.body, { error: "internal_error" }, diagnostic);
          assert.match(response.headers.get("cache-control"), /private.*no-store/);
        }
      }
      assert.equal(injected, snapshotFaults.length * 2 + importFaults.length);
      assert.equal(validGetterCalls, 0, "valid-looking provider accessors are never invoked");
      assert.deepEqual(logs, Array.from({ length: injected }, () => ["[spreadsheet] WRITE_FAILED"]));
    } finally {
      honoD1.prepare = originalPrepare;
      console.error = originalError;
    }
    assert.equal(honoD1.stats.writes, beforeWrites);
    assert.equal(honoD1.stats.batches, beforeBatches);
    assert.deepEqual(snapshot(), before);

    // A coherent missing member still returns CURRENT's genuine 404.
    for (const [method, body] of [
      ["PATCH", { ...patch, primaryKey: { id: "vm-missing-receipt-control" } }],
      ["DELETE", { table: "video_members", primaryKey: { id: "vm-missing-receipt-control" } }],
    ]) {
      const missing = await callHono(method, "/data", body);
      assert.equal(missing.status, 404);
      assert.deepEqual(missing.body, { error: "row_not_found" });
    }
    assert.equal(honoD1.stats.writes, beforeWrites);
    assert.equal(honoD1.stats.batches, beforeBatches);
    assert.deepEqual(snapshot(), before);

    // A legitimate retry with the same token must enqueue both release targets.
    const recovered = await callHono("POST", "/import", apply);
    assert.equal(recovered.status, 200);
    contracts.AdminSpreadsheetImportApplyResponseSchema.parse(recovered.body);
    assert.equal(recovered.body.updated, 1);
    assert.equal(honoD1.stats.batches, beforeBatches + 1);
    assert.equal(honoSqlite.prepare("SELECT name FROM video_members WHERE id = 'vm-1'").get().name, "Imported Member");
    const queue = allQueueRows(honoSqlite);
    for (const [type, id] of [["video", "av-pending-1"], ["users_index", "global"], ["event_release", "a-open"], ["event_release", "a-ended"]]) {
      assert.ok(queue.some(row => row.target_type === type && row.target_id === id), type + ":" + id);
    }
    assert.equal(queue.filter(row => row.target_type === "event_release").length, 2);

    // A genuine LEFT JOIN null row remains writable and adds no event target.
    const noLink = await callHono("PATCH", "/data", {
      table: "video_members", primaryKey: { id: "vm-ov-0" }, column: "name", value: "No linked event",
    });
    assert.equal(noLink.status, 200);
    assert.equal(honoD1.stats.batches, beforeBatches + 2);
    assert.deepEqual(allQueueRows(honoSqlite).filter(row => row.target_type === "event_release"),
      queue.filter(row => row.target_type === "event_release"));
  });

  test("MIG-0638 U01/U02: counted read receipt failures never authorize writes or masquerade as absence", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    const upsert = {
      table: "software_catalog", mode: "upsert",
      rows: [{ id: "sw-base", name: "After receipt check", normalized_name: "base soft", created_at: "100", updated_at: "101" }],
    };
    const preview = await callHono("POST", "/import", { ...upsert, dryRun: true });
    assert.equal(preview.status, 200);
    contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview.body);
    const apply = { ...upsert, previewToken: preview.body.previewToken };
    const patch = { table: "software_catalog", primaryKey: { id: "sw-base" }, column: "name", value: "changed" };
    // Cold eligible PATCH/DELETE now use one WITH catalog+snapshot statement; keep the legacy SELECT fallback covered too.
    const rowRead = sql => sql.startsWith('SELECT * FROM "software_catalog" WHERE "id" = ? LIMIT ') ||
      (sql.startsWith("WITH catalog AS (") && sql.includes('snapshot AS (') && sql.includes('"software_catalog"'));
    const cases = [
      ["PATCH", "/data", patch, rowRead],
      ["DELETE", "/data", { table: "software_catalog", primaryKey: { id: "sw-base" } }, rowRead],
      ["PATCH", "/data", { table: "slots", primaryKey: { id: "slot-base" }, column: "event_id", value: "a-open" },
        sql => sql.startsWith('SELECT "id" AS value FROM "events" WHERE "id" IN (') ||
        (sql.startsWith("WITH snapshot AS (") &&
          /fk_\d+ AS \(SELECT "id" AS value FROM "events"/.test(sql))],
      ["POST", "/import", apply, rowRead],
      ["PATCH", "/data", patch, sql => sql.includes("FROM pragma_table_xinfo(?) AS x")],
    ];
    const snapshot = () => ({
      rows: honoSqlite.prepare("SELECT * FROM software_catalog ORDER BY id").all(),
      slots: honoSqlite.prepare("SELECT * FROM slots ORDER BY id").all(),
      nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
      audits: allAudits(honoSqlite), queue: allQueueRows(honoSqlite),
    });
    const before = snapshot();
    const beforeWrites = honoD1.stats.writes;
    const beforeBatches = honoD1.stats.batches;
    const originalPrepare = honoD1.prepare;
    const originalError = console.error;
    let getterCalls = 0;
    const faults = [
      // A counted provider envelope must not sanitize accessor-backed or
      // inherited data into an apparently successful downstream receipt.
      ...["success", "results"].map(key => receipt =>
        Object.defineProperty({ ...receipt }, key, {
          get() { getterCalls++; return receipt[key]; },
        })),
      receipt => Object.assign(Object.create(receipt), { meta: receipt.meta }),
      receipt => new Proxy(receipt, {
        getOwnPropertyDescriptor() { throw new Error("PRIVATE_DESCRIPTOR_CANARY"); },
      }),
      receipt => ({ ...receipt, success: false }),
      receipt => ({ ...receipt, success: false, results: [] }),
      receipt => ({ results: receipt.results, meta: receipt.meta }),
      receipt => ({ success: true, meta: receipt.meta }),
      receipt => ({ ...receipt, results: null }),
      receipt => ({ ...receipt, results: "invalid" }),
      receipt => Object.defineProperty({ ...receipt }, "results", { get() { throw new Error("row_not_found"); } }),
      receipt => Object.defineProperty({ ...receipt }, "success", { get() { throw new Error("preview_required"); } }),
    ];
    let injected = 0;
    const logs = [];
    try {
      console.error = (...args) => logs.push(args);
      for (const [method, path, body, matches] of cases) {
        for (const [faultIndex, fault] of faults.entries()) {
          resetAllCaches();
          const prior = injected;
          honoD1.prepare = sql => {
            const stmt = originalPrepare(sql);
            if (!matches(sql)) return stmt;
            return { ...stmt, bind(...params) {
              const bound = stmt.bind(...params);
              return { ...bound, async all() {
                injected++;
                return fault(await bound.all());
              } };
            } };
          };
          const result = await callHono(method, path, body);
          assert.equal(injected, prior + 1, method + " " + path);
          assert.equal(result.status, 500, method + " " + path + " fault " + faultIndex);
          assert.deepEqual(result.body, { error: "internal_error" });
          assert.match(result.headers.get("cache-control"), /private.*no-store/);
        }
      }
      assert.equal(injected, cases.length * faults.length);
      assert.equal(getterCalls, 0, "provider accessors must not execute");
      assert.deepEqual(logs, Array.from({ length: injected }, () => ["[spreadsheet] WRITE_FAILED"]));
    } finally {
      honoD1.prepare = originalPrepare;
      console.error = originalError;
    }
    assert.equal(honoD1.stats.writes, beforeWrites);
    assert.equal(honoD1.stats.batches, beforeBatches);
    assert.deepEqual(snapshot(), before);

    // A legitimate retry with the same signed token and a plain D1 receipt
    // must still succeed after all malformed-envelope refusals.
    resetAllCaches();
    const recovered = await callHono("POST", "/import", apply);
    assert.equal(recovered.status, 200);
    contracts.AdminSpreadsheetImportApplyResponseSchema.parse(recovered.body);
    assert.equal(recovered.body.updated, 1);
    assert.equal(honoD1.stats.batches, beforeBatches + 1);
    assert.equal(honoSqlite.prepare("SELECT name FROM software_catalog WHERE id = 'sw-base'").get().name, "After receipt check");
    const missing = await callHono("PATCH", "/data", { ...patch, primaryKey: { id: "not-present" } });
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { error: "row_not_found" });
    const fkMissing = await callHono("PATCH", "/data", {
      table: "slots", primaryKey: { id: "slot-base" }, column: "event_id", value: "not-present",
    });
    assert.equal(fkMissing.status, 400);
    assert.deepEqual(fkMissing.body, { error: "foreign_key_violation" });
    assert.equal(honoD1.stats.batches, beforeBatches + 1);
  });


  test("MIG-0638 U01/U02: missing snapshot cannot be forged by inconsistent FK receipt", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    const snapshot = () => ({
      slots: honoSqlite.prepare("SELECT * FROM slots ORDER BY id").all(),
      audits: allAudits(honoSqlite),
      queue: allQueueRows(honoSqlite),
    });
    const before = snapshot();
    const beforeWrites = honoD1.stats.writes;
    const beforeBatches = honoD1.stats.batches;
    const originalPrepare = honoD1.prepare;
    let injected = 0;
    try {
      honoD1.prepare = sql => {
        const stmt = originalPrepare(sql);
        if (!sql.startsWith("WITH snapshot AS (") || !sql.includes('FROM "slots"')) return stmt;
        return { ...stmt, bind(...params) {
          const bound = stmt.bind(...params);
          return { ...bound, async all() {
            injected++;
            const receipt = await bound.all();
            return {
              ...receipt,
              results: receipt.results.map(row => {
                const forged = { ...row, __mig0638_snapshot_count: 0 };
                for (const key of Object.keys(forged)) {
                  if (!key.startsWith("__mig0638_")) forged[key] = null;
                }
                for (let index = 0; index < 8; index++) {
                  forged["__mig0638_fk_" + index + "_expected"] = "forged";
                  forged["__mig0638_fk_" + index + "_count"] = 1;
                  forged["__mig0638_fk_" + index + "_found"] = "a-open";
                }
                return forged;
              }),
            };
          } };
        } };
      };
      const forged = await callHono("PATCH", "/data", {
        table: "slots",
        primaryKey: { id: "slot-base" },
        column: "event_id",
        value: "a-open",
      });
      assert.equal(injected, 1);
      assert.equal(forged.status, 500);
      assert.deepEqual(forged.body, { error: "internal_error" });
    } finally {
      honoD1.prepare = originalPrepare;
    }
    assert.equal(honoD1.stats.writes, beforeWrites);
    assert.equal(honoD1.stats.batches, beforeBatches);
    assert.deepEqual(snapshot(), before);

    resetAllCaches();
    const missing = await callHono("PATCH", "/data", {
      table: "slots",
      primaryKey: { id: "slot-missing" },
      column: "event_id",
      value: "a-open",
    });
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { error: "row_not_found" });
    assert.equal(honoD1.stats.writes, beforeWrites);
    assert.equal(honoD1.stats.batches, beforeBatches);
  });

  test("MIG-0638 U01: general CRUD snapshot FK receipt rejects accessors and inherited rows before mutation", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    const snapshot = () => ({
      slots: honoSqlite.prepare("SELECT * FROM slots ORDER BY id").all(),
      audits: allAudits(honoSqlite), queue: allQueueRows(honoSqlite),
    });
    const before = snapshot();
    const beforeWrites = honoD1.stats.writes;
    const beforeBatches = honoD1.stats.batches;
    const originalPrepare = honoD1.prepare;
    const body = { table: "slots", primaryKey: { id: "slot-base" }, column: "event_id", value: "a-open" };
    let getterCalls = 0, injected = 0;
    const accessor = (object, key) => Object.defineProperty({ ...object }, key, {
      get() { getterCalls++; return object[key]; },
    });
    const faults = [
      ...["id", "event_id", "__mig0638_snapshot_count", "__mig0638_fk_0_expected",
        "__mig0638_fk_0_count", "__mig0638_fk_0_found"].map(key => rows => {
        assert.ok(Object.hasOwn(rows[0], key), key);
        return [accessor(rows[0], key)];
      }),
      rows => Object.defineProperty([...rows], "0", {
        get() { getterCalls++; return rows[0]; },
      }),
      rows => Object.setPrototypeOf(new Array(1), Object.assign(Object.create(Array.prototype), { 0: rows[0] })),
      rows => [Object.create(rows[0])],
      rows => [new Proxy(rows[0], {
        getOwnPropertyDescriptor() { throw new Error("PRIVATE_DESCRIPTOR_CANARY"); },
      })],
    ];
    try {
      for (const [index, fault] of faults.entries()) {
        resetAllCaches();
        honoD1.prepare = sql => {
          const stmt = originalPrepare(sql);
          if (!sql.startsWith("WITH snapshot AS (") || !sql.includes('FROM "slots"')) return stmt;
          return { ...stmt, bind(...params) {
            const bound = stmt.bind(...params);
            return { ...bound, async all() {
              const receipt = await bound.all();
              injected++;
              assert.equal(receipt.results.length, 1);
              return { ...receipt, results: fault(receipt.results) };
            } };
          } };
        };
        const r = await callHono("PATCH", "/data", body);
        assert.equal(injected, index + 1);
        assert.equal(r.status, 500, "fault " + index);
        assert.deepEqual(r.body, { error: "internal_error" });
        assert.match(r.headers.get("cache-control"), /private.*no-store/);
        assert.equal(honoD1.stats.writes, beforeWrites);
        assert.equal(honoD1.stats.batches, beforeBatches);
        assert.deepEqual(snapshot(), before);
      }
    } finally {
      honoD1.prepare = originalPrepare;
    }
    assert.equal(getterCalls, 0);
    resetAllCaches();
    const healthy = await callHono("PATCH", "/data", body);
    assert.equal(healthy.status, 200);
    assert.equal(honoD1.stats.batches, beforeBatches + 1);
  });

  test("MIG-0638 U01/U02: migrated editable catalog preserves real PRAGMA column and explicit FK facts", async () => {
    resetAllCaches();
    const sqlite = createSqlite();
    try {
      const { resolveSpreadsheetWriteTableContext } = await import("../src/routes/admin/spreadsheet/write.ts");
      const { buildSpreadsheetTableDefs } = await import("../src/routes/admin/spreadsheet/registry.ts");
      const { SPREADSHEET_SCHEMA_TABLES } = await import("../src/routes/admin/spreadsheet/schemaCatalog.ts");
      const names = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name);
      const eligible = buildSpreadsheetTableDefs(names, SPREADSHEET_SCHEMA_TABLES).filter(def => def.mode === "editable");
      const d1 = createAtomicD1(sqlite);
      const verified = [];
      for (const def of eligible) {
        const columns = sqlite.prepare("SELECT * FROM pragma_table_xinfo(?) ORDER BY cid").all(def.table);
        // Preserve the existing UNKNOWN_TABLE contract for generated/no-PK tables.
        if (!columns.some(column => column.pk > 0) || columns.some(column => column.hidden !== 0)) continue;
        const fks = sqlite.prepare('SELECT "from" AS column, "table" AS referencedTable, "to" AS referencedColumn FROM pragma_foreign_key_list(?)').all(def.table).map(row => ({ ...row }));
        const before = d1.stats.reads;
        const resolved = await resolveSpreadsheetWriteTableContext(d1, def.table);
        assert.equal(resolved.fromCache, false, def.table);
        assert.equal(d1.stats.reads - before, 1, def.table);
        assert.deepEqual(resolved.ctx.columnNames, columns.map(column => column.name), def.table);
        assert.deepEqual(resolved.ctx.primaryKeys, columns.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => column.name), def.table);
        const ordered = values => values.map(value => JSON.stringify(value)).sort();
        assert.deepEqual(ordered(resolved.foreignKeys), ordered(fks), def.table);
        assert.equal((await resolveSpreadsheetWriteTableContext(d1, def.table)).fromCache, true, def.table);
        assert.equal(d1.stats.reads - before, 1, def.table + " cache");
        verified.push(def.table);
      }
      assert.ok(verified.includes("slots") && verified.includes("software_catalog"));
      assert.equal(d1.stats.writes, 0);
      assert.equal(d1.stats.batches, 0);
    } finally {
      invalidateSpreadsheetWriteCaches();
      sqlite.close();
    }
  });

  test("MIG-0638 U01/U02: malformed catalog projections never become cached schema or absent foreign keys", async () => {
    resetAllCaches();
    const { honoSqlite, honoD1, callHono } = createFixture();
    const upsert = {
      table: "software_catalog", mode: "upsert",
      rows: [{ id: "sw-base", name: "Catalog recovered", normalized_name: "base soft", created_at: "100", updated_at: "101" }],
    };
    const preview = await callHono("POST", "/import", { ...upsert, dryRun: true });
    assert.equal(preview.status, 200);
    contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview.body);
    const apply = { ...upsert, previewToken: preview.body.previewToken };
    const patch = { table: "slots", primaryKey: { id: "slot-base" }, column: "slot_label", value: "catalog fixture" };
    const snapshot = () => ({
      software: honoSqlite.prepare("SELECT * FROM software_catalog ORDER BY id").all(),
      slots: honoSqlite.prepare("SELECT * FROM slots ORDER BY id").all(),
      nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
      audits: allAudits(honoSqlite), queue: allQueueRows(honoSqlite),
    });
    const before = snapshot();
    const beforeWrites = honoD1.stats.writes;
    const beforeBatches = honoD1.stats.batches;
    const originalPrepare = honoD1.prepare;
    const originalError = console.error;
    const catalogKey = (row, field) => {
      const prefixed = "__mig0638_catalog_" + field;
      return Object.hasOwn(row, prefixed) ? prefixed : field;
    };
    const catalogValue = (row, field) => row[catalogKey(row, field)];
    const setCatalogField = (row, field, value) => ({ ...row, [catalogKey(row, field)]: value });
    const replaceFk = (rows, value) => rows.map(row => setCatalogField(row, "foreign_keys_json", value));
    const faults = [
      rows => replaceFk(rows, null),
      rows => replaceFk(rows, ""),
      rows => replaceFk(rows, "["),
      rows => replaceFk(rows, "{}"),
      rows => replaceFk(rows, "[null]"),
      rows => replaceFk(rows, JSON.stringify([{ column: rows[0].name, referencedTable: "events" }])),
      rows => replaceFk(rows, JSON.stringify([{ column: catalogValue(rows[0], "name"), referencedTable: "events", referencedColumn: null }])),
      rows => replaceFk(rows, JSON.stringify([{ column: "not_a_catalog_column", referencedTable: "events", referencedColumn: "id" }])),
      rows => replaceFk(rows, JSON.stringify([{ column: catalogValue(rows[0], "name"), referencedTable: "invalid table", referencedColumn: "id" }])),
      rows => rows.map((row, i) => i === 1 ? setCatalogField(row, "foreign_keys_json", "invalid") : row),
      rows => rows.map((row, i) => {
        if (i !== 0) return row;
        const copy = { ...row };
        Object.defineProperty(copy, catalogKey(row, "foreign_keys_json"), {
          get() { throw new Error("preview_required"); },
        });
        return copy;
      }),
      rows => rows.map((row, i) => i === 0 ? Object.create(row) : row),
      rows => [rows[0], rows[0], ...rows.slice(1)],
      rows => rows.map((row, i) => i === 0 ? setCatalogField(row, "not_null", "1") : row),
      rows => rows.map(row => setCatalogField(row, "pk", 0)),
      rows => rows.map(row => setCatalogField(row, "pk", 1)),
      rows => rows.map(row => catalogValue(row, "pk") > 0 ? setCatalogField(row, "pk", catalogValue(row, "pk") + 1) : row),
      rows => rows.map(row => catalogValue(row, "pk") > 0 ? setCatalogField(row, "pk", null) : row),
      rows => rows.map(row => catalogValue(row, "pk") > 0 ? setCatalogField(row, "pk", Number.MAX_SAFE_INTEGER) : row),
    ];
    const logs = [];
    let injected = 0;
    try {
      console.error = (...args) => logs.push(args);
      for (const [method, path, body] of [["PATCH", "/data", patch], ["POST", "/import", apply]]) {
        for (const fault of faults) {
          resetAllCaches();
          const prior = injected;
          honoD1.prepare = sql => {
            const stmt = originalPrepare(sql);
            if (!sql.includes("FROM pragma_table_xinfo(?) AS x")) return stmt;
            return { ...stmt, bind(...params) {
              const bound = stmt.bind(...params);
              return { ...bound, async all() {
                const receipt = await bound.all();
                injected++;
                return { ...receipt, results: fault(receipt.results) };
              } };
            } };
          };
          const res = await callHono(method, path, body);
          assert.equal(injected, prior + 1);
          assert.equal(res.status, 500, method + " " + path);
          assert.deepEqual(res.body, { error: "internal_error" });
          assert.match(res.headers.get("cache-control"), /private.*no-store/);
        }
      }
      assert.equal(injected, faults.length * 2);
      assert.deepEqual(logs, Array.from({ length: injected }, () => ["[spreadsheet] WRITE_FAILED"]));
    } finally {
      honoD1.prepare = originalPrepare;
      console.error = originalError;
    }
    assert.equal(honoD1.stats.writes, beforeWrites);
    assert.equal(honoD1.stats.batches, beforeBatches);
    assert.deepEqual(snapshot(), before);
    // No cache reset: a malformed catalog was never cached. The same signed
    // token must still authorize its original import after a healthy read.
    const recovered = await callHono("POST", "/import", apply);
    assert.equal(recovered.status, 200);
    contracts.AdminSpreadsheetImportApplyResponseSchema.parse(recovered.body);
    assert.equal(recovered.body.updated, 1);
    assert.equal(honoSqlite.prepare("SELECT name FROM software_catalog WHERE id = 'sw-base'").get().name, "Catalog recovered");
    const missing = await callHono("PATCH", "/data", { ...patch, column: "event_id", value: "not-present" });
    assert.equal(missing.status, 400);
    assert.deepEqual(missing.body, { error: "foreign_key_violation" });
    assert.equal(honoD1.stats.batches, beforeBatches + 1);
  });

  test("MIG-0638 U02: no-FK import receipt requires a complete matrix before publishing catalog cache", async () => {
    const { resolveSpreadsheetSoftwareCatalogImportUpsert, resolveSpreadsheetWriteTableContext } =
      await import("../src/routes/admin/spreadsheet/write.ts");
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const originalPrepare = honoD1.prepare;
    const originalError = console.error;
    const cid = "__mig0638_catalog_cid";
    const inputs = [
      { id: "sw-base", name: "Base changed", normalized_name: "base soft", created_at: "100", updated_at: "101" },
      { id: "sw-second", name: "Second changed", normalized_name: "second soft", created_at: "100", updated_at: "101" },
    ];
    let getterCalls = 0;
    function intercept(fault) {
      honoD1.prepare = statement => {
        const stmt = originalPrepare(statement);
        if (!statement.includes("__mig0638_catalog_snapshot_count")) return stmt;
        return { ...stmt, bind(...params) {
          const bound = stmt.bind(...params);
          return { ...bound, async all() {
            const receipt = await bound.all();
            return { ...receipt, results: fault(receipt.results) };
          } };
        } };
      };
    }
    try {
      insert(honoSqlite, "software_catalog", {
        id: "sw-second", name: "Second Soft", normalized_name: "second soft", created_at: 100, updated_at: 100,
      });
      const preview = await callHono("POST", "/import", {
        table: "software_catalog", mode: "upsert", rows: inputs, dryRun: true,
      });
      assert.equal(preview.status, 200);
      const apply = { table: "software_catalog", mode: "upsert", rows: inputs, previewToken: preview.body.previewToken };
      const snapshot = () => ({
        rows: honoSqlite.prepare("SELECT * FROM software_catalog ORDER BY id").all(),
        nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
        audits: allAudits(honoSqlite), queue: allQueueRows(honoSqlite),
      });
      const before = snapshot();
      const beforeBatches = honoD1.stats.batches;
      const beforeWrites = honoD1.stats.writes;
      const faults = [
        rows => {
          assert.equal(rows[0][cid], rows[1][cid]);
          assert.notEqual(rows[0].id, rows[1].id);
          return [rows[0], rows[0], ...rows.slice(2)];
        },
        rows => rows.map((row, i) => i === 0 ? { ...row, name: "inconsistent before-image" } : row),
        rows => rows.map((row, i) => {
          if (i !== 0) return row;
          const copy = { ...row };
          Object.defineProperty(copy, "name", { get() { getterCalls++; throw Error("preview_required"); } });
          return copy;
        }),
        rows => rows.map(row => row.id === "sw-base" ? { ...row, id: "sw-base\u0000other" } : row),
      ];
      console.error = () => {};
      for (const warm of [false, true]) {
        for (const fault of faults) {
          honoD1.prepare = originalPrepare;
          resetAllCaches();
          const cached = warm ? await resolveSpreadsheetWriteTableContext(honoD1, "software_catalog") : null;
          intercept(fault);
          const response = await callHono("POST", "/import", apply);
          assert.equal(response.status, 500);
          assert.deepEqual(response.body, { error: "internal_error" });
          assert.match(response.headers.get("cache-control"), /private.*no-store/);
          assert.equal(honoD1.stats.batches, beforeBatches);
          assert.equal(honoD1.stats.writes, beforeWrites);
          assert.deepEqual(snapshot(), before);
          honoD1.prepare = originalPrepare;
          const resolved = await resolveSpreadsheetWriteTableContext(honoD1, "software_catalog");
          assert.equal(resolved.fromCache, warm);
          if (cached) assert.equal(resolved.ctx, cached.ctx);
        }
      }
      // An empty LEFT JOIN receipt must have null for every data column.
      resetAllCaches();
      intercept(rows => rows.map(row => ({ ...row, name: "not an absent row" })));
      await assert.rejects(resolveSpreadsheetSoftwareCatalogImportUpsert(honoD1,
        [{ id: "does-not-exist" }]), /invalid_snapshot/);
      honoD1.prepare = originalPrepare;
      assert.equal((await resolveSpreadsheetWriteTableContext(honoD1, "software_catalog")).fromCache, false);
      assert.equal(getterCalls, 0);
      assert.deepEqual(snapshot(), before);
      const recovered = await callHono("POST", "/import", apply);
      assert.equal(recovered.status, 200);
      assert.equal(recovered.body.updated, 2);
      assert.equal(honoD1.stats.batches, beforeBatches + 1);
    } finally {
      honoD1.prepare = originalPrepare;
      console.error = originalError;
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 U01/U02: composite key catalog completeness protects exact row identity and import nonce", async () => {
    for (const extra of [false, true]) {
      resetAllCaches();
      const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
      const originalPrepare = honoD1.prepare;
      const originalError = console.error;
      try {
        const video = "av-pending-1";
        const missing = { table: "video_events", primaryKey: { video_id: video, event_id: "a-point" } };
        if (extra) insert(honoSqlite, "video_events", { video_id: video, event_id: "a-ended" });
        const links = () => honoSqlite.prepare("SELECT event_id FROM video_events WHERE video_id = ? ORDER BY event_id").all(video).map(row => row.event_id);
        const originalLinks = extra ? ["a-ended", "a-open"] : ["a-open"];
        assert.deepEqual(links(), originalLinks);
        const input = { table: "video_events", mode: "insert", rows: [{ video_id: video, event_id: "a-point" }] };
        const preview = await callHono("POST", "/import", { ...input, dryRun: true });
        assert.equal(preview.status, 200);
        contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview.body);
        const apply = { ...input, previewToken: preview.body.previewToken };
        const snapshot = () => ({
          links: honoSqlite.prepare("SELECT * FROM video_events ORDER BY video_id, event_id").all(),
          audits: allAudits(honoSqlite),
          queue: allQueueRows(honoSqlite),
          nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
        });
        const before = snapshot();
        const beforeWrites = honoD1.stats.writes;
        const beforeBatches = honoD1.stats.batches;
        const setKeyList = (rows, value) => rows.map(row => ({ ...row, primary_keys_json: value }));
        const faults = [
          rows => rows.map(row => row.pk === 2 ? { ...row, pk: 0 } : row),
          rows => rows.filter(row => row.pk !== 2),
          rows => rows.map(row => ({ ...row, pk: 3 - row.pk })),
          rows => setKeyList(rows, '["video_id"]'),
          rows => setKeyList(rows, '["event_id","video_id"]'),
          rows => setKeyList(rows, '["video_id","video_id"]'),
          rows => setKeyList(rows, "["),
          rows => rows.map((row, i) => i === 1 ? { ...row, primary_keys_json: "[]" } : row),
          rows => rows.map(({ primary_keys_json: _missing, ...row }) => row),
        ];
        const logs = [];
        let injected = 0;
        console.error = (...args) => logs.push(args);
        for (const [method, path, body] of [["DELETE", "/data", missing], ["POST", "/import", apply]]) {
          for (const fault of faults) {
            resetAllCaches();
            const prior = injected;
            honoD1.prepare = sql => {
              const stmt = originalPrepare(sql);
              if (!sql.includes("FROM pragma_table_xinfo(?) AS x")) return stmt;
              return { ...stmt, bind(...params) {
                const bound = stmt.bind(...params);
                if (!params.every(value => value === "video_events")) return bound;
                return { ...bound, async all() {
                  const receipt = await bound.all();
                  injected++;
                  return { ...receipt, results: fault(receipt.results) };
                } };
              } };
            };
            const result = await callHono(method, path, body);
            assert.equal(injected, prior + 1);
            assert.equal(result.status, 500, method + " extra=" + extra);
            assert.deepEqual(result.body, { error: "internal_error" });
            assert.match(result.headers.get("cache-control"), /private.*no-store/);
          }
        }
        assert.equal(injected, faults.length * 2);
        assert.deepEqual(logs, Array.from({ length: injected }, () => ["[spreadsheet] WRITE_FAILED"]));
        assert.equal(honoD1.stats.writes, beforeWrites);
        assert.equal(honoD1.stats.batches, beforeBatches);
        assert.deepEqual(snapshot(), before);

        // No cache reset: a failed projection must not replace the healthy key.
        // A full-key miss is 404 even when one or several prefix rows exist.
        honoD1.prepare = originalPrepare;
        console.error = originalError;
        const absent = await callHono("DELETE", "/data", missing);
        assert.equal(absent.status, 404);
        assert.deepEqual(absent.body, { error: "row_not_found" });
        assert.deepEqual(snapshot(), before);
        const recovered = await callHono("POST", "/import", apply);
        assert.equal(recovered.status, 200);
        contracts.AdminSpreadsheetImportApplyResponseSchema.parse(recovered.body);
        assert.equal(recovered.body.inserted, 1);
        assert.deepEqual(links(), [...originalLinks, "a-point"]);
        const deleted = await callHono("DELETE", "/data", missing);
        assert.equal(deleted.status, 200);
        assert.deepEqual(links(), originalLinks);
        const audit = latestAudit(honoSqlite);
        assert.equal(audit.table_name, "video_events");
        assert.equal(audit.operation, "DELETE");
        assert.deepEqual(JSON.parse(audit.before_json), { video_id: video, event_id: "a-point" });
        assert.equal(honoD1.stats.batches, beforeBatches + 2);
      } finally {
        honoD1.prepare = originalPrepare;
        console.error = originalError;
        resetAllCaches();
        curSqlite.close();
        honoSqlite.close();
      }
    }
  });

  test("MIG-0638 U01/U02: oversized CRUD primary keys stay ahead of the cold catalog+snapshot read", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const originalPrepare = honoD1.prepare;
    const preparedSql = [];
    const oversizedId = "x".repeat(100_001);
    try {
      honoD1.prepare = (statement) => {
        preparedSql.push(statement);
        return originalPrepare(statement);
      };
      for (const [method, body] of [
        ["PATCH", { table: "software_catalog", primaryKey: { id: oversizedId }, column: "name", value: "Valid name" }],
        ["DELETE", { table: "software_catalog", primaryKey: { id: oversizedId } }],
      ]) {
        resetAllCaches();
        preparedSql.length = 0;
        const beforeRows = honoSqlite.prepare('SELECT * FROM "software_catalog" ORDER BY id').all();
        const beforeAudits = allAudits(honoSqlite);
        const beforeQueue = allQueueRows(honoSqlite);
        const result = await callHono(method, "/data", body);
        assert.equal(result.status, 400, method);
        assert.deepEqual(result.body, { error: "value_too_long" }, method);
        assert.ok(preparedSql.some(statement => statement.includes("FROM pragma_table_xinfo(?) AS x")), method + " still resolves the live catalog");
        assert.ok(!preparedSql.some(statement =>
          statement.includes('snapshot AS (') && statement.includes('"software_catalog"')
        ), method + " rejects the key before the combined snapshot query");
        assert.deepEqual(honoSqlite.prepare('SELECT * FROM "software_catalog" ORDER BY id').all(), beforeRows);
        assert.deepEqual(allAudits(honoSqlite), beforeAudits);
        assert.deepEqual(allQueueRows(honoSqlite), beforeQueue);
      }
    } finally {
      honoD1.prepare = originalPrepare;
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 T06: D1 statement budget (S2 reads <= 3, S3 writes pre-reads + 1 atomic batch)", async () => {
    resetAllCaches();
    const { honoD1, callHono } = createFixture();

    // Warm write context once so steady-state S3 pre-reads are measured cleanly.
    const warmPost = await callHono("POST", "/data", {
      table: "software_catalog",
      row: { id: "sw-warm", name: "Warm", normalized_name: "warm", created_at: "1", updated_at: "1" },
    });
    assert.equal(warmPost.status, 200);

    const snap = () => ({ ...honoD1.stats });
    const diff = (a, b) => ({
      reads: b.reads - a.reads,
      batches: b.batches - a.batches,
      maxBinds: b.maxBinds,
    });

    // POST warm without FK: session(1) + writeGuard(1) + costGuard(1) = 3 pre-reads + 1 batch
    const s0 = snap();
    const rPost = await callHono("POST", "/data", {
      table: "software_catalog",
      row: { id: "sw-s3", name: "S3", normalized_name: "s3", created_at: "1", updated_at: "1" },
    });
    assert.equal(rPost.status, 200);
    const dPost = diff(s0, snap());
    assert.equal(dPost.batches, 1);
    assert.equal(dPost.reads, 2, "warm POST without FK uses exactly 3 pre-reads (session+writeGuard+costGuard)");

    // PATCH warm without FK: session(1) + writeGuard(1) + costGuard(1) + before-image(1) = 4 pre-reads + 1 batch
    const s1 = snap();
    const rPatch = await callHono("PATCH", "/data", {
      table: "software_catalog",
      primaryKey: { id: "sw-s3" },
      column: "name",
      value: "S3 Updated",
    });
    assert.equal(rPatch.status, 200);
    const dPatch = diff(s1, snap());
    assert.equal(dPatch.batches, 1);
    assert.equal(dPatch.reads, 3, "warm PATCH adds 1 before-image read (4 total) + 1 atomic batch");

    // DELETE warm: 4 pre-reads + 1 batch
    const s2 = snap();
    const rDel = await callHono("DELETE", "/data", {
      table: "software_catalog",
      primaryKey: { id: "sw-s3" },
    });
    assert.equal(rDel.status, 200);
    const dDel = diff(s2, snap());
    assert.equal(dDel.batches, 1);
    assert.equal(dDel.reads, 3, "warm DELETE adds 1 before-image read (4 total) + 1 atomic batch");

    // Canonical event_id PATCH combines the catalog, before-image and FK
    // lookup on cold requests; warm requests use the existing CTE.
    resetAllCaches();
    const s3 = snap();
    const rSlotCold = await callHono("PATCH", "/data", {
      table: "slots",
      primaryKey: { id: "slot-base" },
      column: "event_id",
      value: "a-open",
    });
    assert.equal(rSlotCold.status, 200);
    const dSlotCold = diff(s3, snap());
    assert.equal(dSlotCold.batches, 1);
    assert.equal(dSlotCold.reads, 3, "cold slots PATCH uses 3 middleware + one combined catalog/snapshot/FK read");

    const s4 = snap();
    const rSlotWarm = await callHono("PATCH", "/data", {
      table: "slots",
      primaryKey: { id: "slot-base" },
      column: "event_id",
      value: "a-open",
    });
    assert.equal(rSlotWarm.status, 200);
    const dSlotWarm = diff(s4, snap());
    assert.equal(dSlotWarm.batches, 1);
    assert.equal(dSlotWarm.reads, 3, "warm slots PATCH uses 3 middleware + one combined snapshot/FK read");

    // Signed slots UPSERT uses one bounded before-image + four-FK read.
    const originalSlotsPrepare = honoD1.prepare;
    const combinedSlotsSql = [];
    honoD1.prepare = (sql) => {
      if (sql.startsWith("WITH requested") && sql.includes('"slots"')) combinedSlotsSql.push(sql);
      return originalSlotsPrepare(sql);
    };
    try {
      const slotsColdBody = {
        table: "slots",
        mode: "upsert",
        rows: [
          { id: "slot-base", event_id: "a-open", reserved_by_user_id: "u_root", x_user_id: "alice_x", slot_label: "Updated by import" },
          { id: "slot-import-cold", event_id: "a-ended", reserved_by_user_id: "u_root", x_user_id: "alice_x", slot_label: "Cold import" },
        ],
      };
      const slotsColdPreview = await callHono("POST", "/import", { ...slotsColdBody, dryRun: true });
      assert.equal(slotsColdPreview.status, 200);
      contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(slotsColdPreview.body);
      resetAllCaches();
      const s5 = snap();
      const slotsColdApply = await callHono("POST", "/import", {
        ...slotsColdBody, previewToken: slotsColdPreview.body.previewToken,
      });
      assert.equal(slotsColdApply.status, 200);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(slotsColdApply.body);
      assert.deepEqual(
        [slotsColdApply.body.inserted, slotsColdApply.body.updated, slotsColdApply.body.skipped],
        [1, 1, 0],
      );
      const dSlotsCold = diff(s5, snap());
      assert.equal(dSlotsCold.batches, 1);
      assert.equal(dSlotsCold.reads, 4, "cold slots Import uses 3 middleware + catalog + combined snapshot/FK reads");
      assert.ok(dSlotsCold.maxBinds <= 100);
      assert.equal(combinedSlotsSql.length, 1);
      for (const index of [0, 1, 2, 3]) assert.match(combinedSlotsSql[0], new RegExp("fk_" + index + " AS"));
      assert.equal(honoD1.stats.batches, s5.batches + 1);

      const slotsWarmBody = {
        table: "slots",
        mode: "upsert",
        rows: [
          { id: "slot-import-warm", event_id: "a-open", reserved_by_user_id: "u_root", x_user_id: "alice_x", slot_label: "Warm import" },
        ],
      };
      const slotsWarmPreview = await callHono("POST", "/import", { ...slotsWarmBody, dryRun: true });
      assert.equal(slotsWarmPreview.status, 200);
      const s6 = snap();
      const slotsWarmApply = await callHono("POST", "/import", {
        ...slotsWarmBody, previewToken: slotsWarmPreview.body.previewToken,
      });
      assert.equal(slotsWarmApply.status, 200);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(slotsWarmApply.body);
      assert.equal(slotsWarmApply.body.inserted, 1);
      const dSlotsWarm = diff(s6, snap());
      assert.equal(dSlotsWarm.batches, 1);
      assert.equal(dSlotsWarm.reads, 3, "warm slots Import uses 3 middleware + one combined snapshot/FK read");
      assert.ok(dSlotsWarm.maxBinds <= 100);
      assert.equal(combinedSlotsSql.length, 2);
    } finally {
      honoD1.prepare = originalSlotsPrepare;
    }
  });

  test("MIG-0638 U02: video_events import release receipt covers every requested video", async () => {
    const { validateSpreadsheetVideoEventsImportReleaseReceipt } = await import("../src/routes/admin/spreadsheet/write.ts");
    const releaseIds = ["video-1", "video-2"];
    const releaseRows = [
      { value: null, videoId: "video-1", eventId: "event-1", primaryEventId: "primary-1" },
      { value: null, videoId: "video-1", eventId: "event-2", primaryEventId: "primary-1" },
      { value: null, videoId: "video-2", eventId: null, primaryEventId: null },
    ];
    const result = validateSpreadsheetVideoEventsImportReleaseReceipt(releaseIds, releaseRows);
    assert.deepEqual(result.get("video-1"), ["event-1", "primary-1", "event-2"]);
    assert.deepEqual(result.get("video-2"), []);
    const release = (videoId,eventId,primaryEventId) => ({value:null,videoId,eventId,primaryEventId});
    for (const rows of [
      [release("video-1","a","p"),release("video-1","b","q"),releaseRows[2]],
      [release("video-1","a","p"),release("video-1","a","q"),releaseRows[2]],
      [release("video-1","a",null),release("video-1","b","p"),releaseRows[2]],
      [release("video-1",null,"p"),release("video-1","a","p"),releaseRows[2]],
      [release("video-1","a","p"),release("video-1",null,"p"),releaseRows[2]],
    ]) {
      assert.throws(() => validateSpreadsheetVideoEventsImportReleaseReceipt(releaseIds,rows),/invalid_snapshot/);
    }
    let getters = 0;
    for (const field of ["value","videoId","eventId","primaryEventId"]) {
      const row = Object.defineProperty({...releaseRows[0]},field,{
        enumerable:true,get(){getters++;return releaseRows[0][field];},
      });
      assert.throws(() => validateSpreadsheetVideoEventsImportReleaseReceipt(
        releaseIds,[row,...releaseRows.slice(1)]),/invalid_snapshot/);
    }
    assert.equal(getters,0);
    // A single no-link row with a primary event still contributes that event.
    assert.deepEqual([...validateSpreadsheetVideoEventsImportReleaseReceipt(
      releaseIds,[release("video-1",null,"p"),release("video-2",null,"p")])],
      [["video-1",["p"]],["video-2",["p"]]]);
    // Raw equality is independent of trimming into normalized target IDs.
    assert.deepEqual([...validateSpreadsheetVideoEventsImportReleaseReceipt(
      releaseIds,[release("video-1"," a ","p"),release("video-1","a","p"),releaseRows[2]])],
      [["video-1",["a","p"]],["video-2",[]]]);
    assert.throws(
      () => validateSpreadsheetVideoEventsImportReleaseReceipt(releaseIds, releaseRows.slice(0, 2)),
      /invalid_snapshot/,
    );
    assert.throws(
      () => validateSpreadsheetVideoEventsImportReleaseReceipt(releaseIds, [...releaseRows, releaseRows[0]]),
      /invalid_snapshot/,
    );
    assert.throws(
      () => validateSpreadsheetVideoEventsImportReleaseReceipt(["video-1"], [releaseRows[2]]),
      /invalid_snapshot/,
    );
  });

  test("MIG-0638 T06: bounded member FK/release SELECT plan (#893)", async () => {
    const { buildSpreadsheetMemberFkReleaseLookup, validateSpreadsheetMemberFkReleaseLookupReceipt } = await import("../src/routes/admin/spreadsheet/write.ts");
    const { assertSpreadsheetForeignKeyLookup } = await import("../src/routes/admin/spreadsheet/writeValidation.ts");
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    try {
      // Minimal isolated schema; mounted HTTP tests remain separate.
      db.exec("CREATE TABLE videos (id TEXT PRIMARY KEY, primary_event_id TEXT);" +
        "CREATE TABLE video_events (video_id TEXT, event_id TEXT, PRIMARY KEY(video_id,event_id));" +
        "CREATE TABLE x_users (id TEXT PRIMARY KEY);" +
        "CREATE TABLE users (id TEXT PRIMARY KEY);");
      const addVideo = db.prepare("INSERT INTO videos VALUES (?, ?)");
      const addEvent = db.prepare("INSERT INTO video_events VALUES (?, ?)");
      const addXUser = db.prepare("INSERT INTO x_users VALUES (?)");
      const addUser = db.prepare("INSERT INTO users VALUES (?)");
      for (const id of ["linked", "unlinked", "old", " spaced ", "spaced", "quote'--"]) {
        addVideo.run(id, id === "linked" ? "primary" : null);
      }
      for (const id of ["x-linked", "x-unlinked"]) addXUser.run(id);
      for (const id of ["u-linked", "u-unlinked"]) addUser.run(id);
      addEvent.run("linked", "extra");
      addEvent.run("old", "old-event");
      addEvent.run("spaced", "trimmed-event");
      const fk = { column: "video_id", referencedTable: "videos", referencedColumn: "id" };
      const other = { column: "x_user_id", referencedTable: "x_users", referencedColumn: "id" };
      const userFk = { column: "user_id", referencedTable: "users", referencedColumn: "id" };
      const audit = (before, after) => ({
        table_name: "video_members",
        before: before === null ? null : { video_id: before },
        after: after === null ? null : { video_id: after },
      });
      const execute = (values, audits, fks = [fk]) => {
        const rows = values.map(value => typeof value === "string" ? { video_id: value } : value);
        const plan = buildSpreadsheetMemberFkReleaseLookup(fks, rows, audits);
        assert.ok(plan);
        const receipts = db.prepare(plan.statement).all(...plan.binds);
        const fkRowsByIndex = plan.fkLookups.map((_, index) =>
          receipts.filter(row => row.kind === "fk" && row.fkIndex === index).map(row => ({ value: row.value })));
        const releaseRows = receipts.filter(row => row.kind === "release");
        return { plan, receipts, fkRowsByIndex, releaseRows };
      };
      const linked = execute([
        { video_id: "linked", x_user_id: "x-linked", user_id: "u-linked" },
        { video_id: "unlinked", x_user_id: "x-unlinked", user_id: "u-unlinked" },
        { video_id: "linked", x_user_id: "x-linked", user_id: "u-linked" },
      ], [audit("old", "linked"), audit(null, "unlinked")], [other, fk, userFk]);
      assert.equal(linked.plan.fkLookups.length, 3);
      assert.match(linked.plan.statement, /WITH fk_0 AS/);
      assert.match(linked.plan.statement, /fk_1 AS/);
      assert.match(linked.plan.statement, /fk_2 AS/);
      assert.deepEqual(linked.plan.binds,
        ["x-linked", "x-unlinked", "linked", "unlinked", "u-linked", "u-unlinked", "old", "linked", "unlinked"]);
      linked.plan.fkLookups.forEach((lookup, index) =>
        assertSpreadsheetForeignKeyLookup(lookup, linked.fkRowsByIndex[index]));
      const linkedValidated = validateSpreadsheetMemberFkReleaseLookupReceipt(linked.plan, {
        success: true, results: linked.receipts,
      });
      assert.deepEqual(linkedValidated.eventIdsByVideo.get("linked"), ["extra", "primary"]);
      assert.deepEqual(linked.releaseRows.map(row => [row.videoId, row.eventId, row.primaryEventId]).sort(),
        [["linked", "extra", "primary"], ["old", "old-event", null], ["unlinked", null, null]]);
      const spaced = execute([" spaced "], [audit(null, " spaced ")]);
      assertSpreadsheetForeignKeyLookup(spaced.plan.fkLookups[0], spaced.fkRowsByIndex[0]);
      assert.deepEqual(spaced.plan.binds, [" spaced ", "spaced"]);
      assert.equal(spaced.releaseRows[0].eventId, "trimmed-event");
      const missing = execute(["missing"], [audit("old", "missing")]);
      assert.throws(() => assertSpreadsheetForeignKeyLookup(missing.plan.fkLookups[0], missing.fkRowsByIndex[0]), /foreign_key_violation/);
      assert.equal(missing.releaseRows.length, 1);
      const quoted = execute(["quote'--"], [audit(null, "quote'--")]);
      assertSpreadsheetForeignKeyLookup(quoted.plan.fkLookups[0], quoted.fkRowsByIndex[0]);
      assert.ok(!quoted.plan.statement.includes("quote'--"));
      const plan = buildSpreadsheetMemberFkReleaseLookup;
      const multi = plan([fk, other], [{ video_id: "linked", x_user_id: "x-linked" }], [audit(null, "linked")]);
      assert.ok(multi);
      assert.equal(multi.fkLookups.length, 2);
      assert.deepEqual(multi.binds, ["linked", "x-linked", "linked"]);
      assert.match(multi.statement, /WITH fk_0 AS/);
      assert.equal(plan([other], [{ x_user_id: "linked" }], [audit(null, "linked")]), null);
      assert.equal(plan([fk], [{ video_id: "linked" }], [{ ...audit(null, "linked"), table_name: "videos" }]), null);
      assert.equal(plan([fk], [{ video_id: "linked" }], []), null);
      assert.equal(plan([fk], [{ video_id: "linked" }], [audit(null, "bad\0id")]), null);
      assert.equal(plan([fk], [{ video_id: "linked" }], Array.from({ length: 8 }, () => audit(null, "linked"))), null);
      const ids = Array.from({ length: 7 }, (_, i) => "v" + i);
      const max = plan([fk], ids.map(video_id => ({ video_id })), ids.map(id => audit("old-" + id, id)));
      assert.equal(max.binds.length, 21);
      assert.equal(max.fkLookups.length, 1);
      assert.match(max.statement, /LIMIT 265$/);
      for (let i = 0; i < 257; i++) addEvent.run("linked", "event-" + i);
      const overflow = execute(["linked"], [audit(null, "linked")]);
      assertSpreadsheetForeignKeyLookup(overflow.plan.fkLookups[0], overflow.fkRowsByIndex[0]);
      assert.equal(overflow.releaseRows.length, 257);
      assert.match(overflow.plan.statement, /LIMIT 259$/);
    } finally {
      db.close();
    }
  });

  test("MIG-0638 T06: bounded member FK/release receipt fails closed and preserves FK precedence", async () => {
    const { validateSpreadsheetMemberFkReleaseLookupReceipt } = await import("../src/routes/admin/spreadsheet/write.ts");
    const plan = {
      fkLookups: [{ statement: "SELECT ?", binds: ["video-1"], values: ["video-1"] }],
      releaseIds: ["video-1", "video-old"],
    };
    const fk = { kind: "fk", fkIndex: 0, value: "video-1", videoId: null, eventId: null, primaryEventId: null };
    const release = (videoId, eventId = null, primaryEventId = null) => ({
      kind: "release", fkIndex: null, value: null, videoId, eventId, primaryEventId,
    });
    const valid = validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [fk, release("video-1", " event-1 ", "event-2"), release("video-old")],
    });
    assert.deepEqual(valid.eventIdsByVideo.get("video-1"), ["event-1", "event-2"]);
    assert.deepEqual(valid.eventIdsByVideo.get("video-old"), []);
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [{ ...fk, fkIndex: 1 }],
    }), /invalid_snapshot/);
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [{ kind: "fk", value: "video-1", videoId: null, eventId: null, primaryEventId: null }],
    }), /invalid_snapshot/);
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [fk, { ...release("video-1"), fkIndex: 0 }],
    }), /invalid_snapshot/);
    // Exact duplicate release tuples fail closed; distinct rows sharing a primary event remain valid.
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [fk, release("video-1", "event-shared", "primary-shared"),
        release("video-1", "event-shared", "primary-shared")],
    }), /invalid_snapshot/);
    const sharedPrimary = validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [fk, release("video-1", "event-a", "primary-shared"),
        release("video-1", "event-b", "primary-shared")],
    });
    assert.deepEqual(sharedPrimary.eventIdsByVideo.get("video-1"), ["event-a", "primary-shared", "event-b"]);
    for (const rows of [
      [release("video-1","event-a","p"),release("video-1","event-b","q")],
      [release("video-1","event-a","p"),release("video-1","event-a","q")],
      [release("video-1",null,"p"),release("video-1","event-a","p")],
      [release("video-1","event-a","p"),release("video-1",null,"p")],
    ]) {
      assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan,{
        success:true,results:[fk,...rows],
      }),/invalid_snapshot/);
      // Missing FK remains the first domain rejection.
      assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan,{
        success:true,results:rows,
      }),/foreign_key_violation/);
    }
    const overflowRows = Array.from({ length: 257 }, (_, i) => release("video-1", "event-" + i));
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: overflowRows,
    }), /foreign_key_violation/);
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [fk, ...overflowRows],
    }), /静的再生成対象が多すぎます/);
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [fk, { ...release("video-1"), kind: "unknown" }],
    }), /invalid_snapshot/);
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [fk, release("not-requested")],
    }), /invalid_snapshot/);
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: true, results: [fk, release("video-1", 42)],
    }), /invalid_snapshot/);
    assert.throws(() => validateSpreadsheetMemberFkReleaseLookupReceipt(plan, {
      success: false, results: [fk],
    }), /invalid_snapshot/);
  });

  test("MIG-0638 T06: combined FK/release receipt snapshots own data without invoking accessors or iterators", async () => {
    const { validateSpreadsheetMemberFkReleaseLookupReceipt: validate } = await import("../src/routes/admin/spreadsheet/write.ts");
    const plan = {
      fkLookups: [{ statement: "SELECT ?", binds: ["v"], values: ["v"] }],
      releaseIds: ["v"],
    };
    const fk = { kind: "fk", fkIndex: 0, value: "v", videoId: null, eventId: null, primaryEventId: null };
    const link = { kind: "release", fkIndex: null, value: null, videoId: "v", eventId: "e", primaryEventId: "p" };
    const good = { success: true, results: [fk, link] };
    const expected = new Map([["v", ["e", "p"]]]);
    let calls = 0;
    const accessor = (object, key) => Object.defineProperty({ ...object }, key, {
      get() { calls++; return object[key]; },
    });
    const inherited = (object, key) => {
      const copy = { ...object }; delete copy[key];
      return Object.assign(Object.create({ [key]: object[key] }), copy);
    };
    const envelopes = [
      ...Object.keys(good).flatMap(key => [accessor(good, key), inherited(good, key)]),
      ...[fk, link].flatMap((row, index) => Object.keys(row).flatMap(key =>
        [accessor(row, key), inherited(row, key)].map(candidate => ({
          success: true, results: good.results.map((original, i) => i === index ? candidate : original),
        })))),
      { success: true, results: Object.defineProperty([fk, link], "0", {
        get() { calls++; return fk; },
      }) },
      { success: true, results: [fk, , link] },
      { success: true, results: [new Proxy(fk, {
        getOwnPropertyDescriptor() { throw Error("PRIVATE_RECEIPT_CANARY"); },
      }), link] },
      new Proxy(good, { getOwnPropertyDescriptor() { throw Error("PRIVATE_RECEIPT_CANARY"); } }),
    ];
    for (const result of envelopes) assert.throws(() => validate(plan, result), /^Error: invalid_snapshot$/);
    const overridden = [fk, link];
    overridden[Symbol.iterator] = function* () { calls++; yield fk; };
    const valid = [
      good,
      Object.assign(Object.create(null), { success: true, results: [
        Object.assign(Object.create(null), fk), Object.assign(Object.create(null), link),
      ] }),
      { success: true, results: overridden },
    ];
    for (const result of valid) assert.deepEqual(validate(plan, result).eventIdsByVideo, expected);
    assert.equal(calls, 0, "provider getters/iterators are never invoked");
    // Domain error precedence is unchanged for well-formed envelope rows.
    assert.throws(() => validate(plan, { success: true, results: [
      link, { ...link, eventId: null },
    ] }), /foreign_key_violation/);
    assert.throws(() => validate(plan, { success: true, results: [
      fk, link, { ...link, eventId: null },
    ] }), /invalid_snapshot/);
  });

  // #893: characterization only. These expectations deliberately record the
  // CURRENT TARGET costs, including over-budget requests. Do not interpret
  // a green test as compliance with the <=3 pre-read S3 gate.

  test("MIG-0638 U02: video_members UPSERT snapshot receipt fails closed before nonce or DML", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const input = {
      table: "video_members",
      mode: "upsert",
      rows: [{ id: "vm-1", video_id: "av-pending-1", name: "forged-import" }],
    };
    const preview = await callHono("POST", "/import", { ...input, dryRun: true });
    assert.equal(preview.status, 200);
    const nonce = honoSqlite.prepare(
      "SELECT nonce, consumed_at FROM spreadsheet_import_runs ORDER BY rowid DESC LIMIT 1",
    ).get();
    assert.ok(nonce);
    const beforeRows = honoSqlite.prepare('SELECT * FROM "video_members" ORDER BY id').all();
    const beforeAudits = allAudits(honoSqlite);
    const beforeQueue = allQueueRows(honoSqlite);
    const beforeWrites = honoD1.stats.writes;
    const beforeBatches = honoD1.stats.batches;
    const originalPrepare = honoD1.prepare;
    let injected = 0;
    try {
      honoD1.prepare = statement => {
        const stmt = originalPrepare(statement);
        if (!statement.startsWith("WITH requested (") ||
            !statement.includes('JOIN "video_members"')) return stmt;
        return { ...stmt, bind(...params) {
          const bound = stmt.bind(...params);
          return { ...bound, async all() {
            injected++;
            const receipt = await bound.all();
            return {
              ...receipt,
              results: receipt.results.map(row =>
                row.kind === "snapshot" ? { ...row, snapshotCount: 2 } : row,
              ),
            };
          } };
        } };
      };
      const applied = await callHono("POST", "/import", {
        ...input,
        previewToken: preview.body.previewToken,
      });
      assert.equal(injected, 1);
      assert.equal(applied.status, 500);
      assert.deepEqual(applied.body, { error: "internal_error" });
    } finally {
      honoD1.prepare = originalPrepare;
      resetAllCaches();
    }
    assert.equal(honoD1.stats.writes, beforeWrites);
    assert.equal(honoD1.stats.batches, beforeBatches);
    assert.deepEqual(honoSqlite.prepare('SELECT * FROM "video_members" ORDER BY id').all(), beforeRows);
    assert.deepEqual(allAudits(honoSqlite), beforeAudits);
    assert.deepEqual(allQueueRows(honoSqlite), beforeQueue);
    assert.equal(honoSqlite.prepare(
      "SELECT consumed_at FROM spreadsheet_import_runs WHERE nonce = ?",
    ).get(nonce.nonce).consumed_at, null);
    curSqlite.close();
    honoSqlite.close();
  });

  test("MIG-0638 U02: software_catalog UPSERT authenticates payload before one combined catalog/snapshot read", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const input = {
      table: "software_catalog",
      mode: "upsert",
      rows: [
        { id: "sw-base", name: "Combined update" },
        { id: "sw-combined-new", name: "Combined new", normalized_name: "combined new", created_at: "1", updated_at: "1" },
      ],
    };
    try {
      const preview = await callHono("POST", "/import", { ...input, dryRun: true });
      assert.equal(preview.status, 200);
      contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview.body);
      const beforeRows = honoSqlite.prepare('SELECT * FROM "software_catalog" ORDER BY id').all();
      const beforeAudits = allAudits(honoSqlite);
      const beforeQueue = allQueueRows(honoSqlite);
      const beforeNonces = honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY rowid").all();
      const nonce = beforeNonces.at(-1).nonce;
      const beforeReads = honoD1.stats.reads;
      const beforeWrites = honoD1.stats.writes;
      const beforeBatches = honoD1.stats.batches;

      // A correctly signed token with a changed payload is rejected before
      // the combined row-snapshot query, nonce consumption, audit or DML.
      const tampered = await callHono("POST", "/import", {
        ...input,
        rows: [{ ...input.rows[0], name: "Tampered" }, input.rows[1]],
        previewToken: preview.body.previewToken,
      });
      assert.equal(tampered.status, 409);
      assert.deepEqual(tampered.body, { error: "preview_required" });
      assert.equal(honoD1.stats.reads - beforeReads, 2, "only the three shared middleware reads run");
      assert.equal(honoD1.stats.writes, beforeWrites);
      assert.equal(honoD1.stats.batches, beforeBatches);
      assert.deepEqual(honoSqlite.prepare('SELECT * FROM "software_catalog" ORDER BY id').all(), beforeRows);
      assert.deepEqual(allAudits(honoSqlite), beforeAudits);
      assert.deepEqual(allQueueRows(honoSqlite), beforeQueue);
      assert.deepEqual(
        honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY rowid").all(),
        beforeNonces,
      );

      const beforeApplyReads = honoD1.stats.reads;
      honoD1.stats.maxBinds = 0;
      const applied = await callHono("POST", "/import", {
        ...input,
        previewToken: preview.body.previewToken,
      });
      assert.equal(applied.status, 200, applied.text);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(applied.body);
      assert.deepEqual([applied.body.inserted, applied.body.updated, applied.body.skipped], [1, 1, 0]);
      assert.deepEqual(applied.body.errors, []);
      assert.equal(honoD1.stats.reads - beforeApplyReads, 3, "three middleware reads plus one combined D1 read");
      assert.equal(honoD1.stats.batches, beforeBatches + 1);
      assert.ok(honoD1.stats.maxBinds > 0 && honoD1.stats.maxBinds <= 100);
      assert.equal(
        honoSqlite.prepare('SELECT name FROM "software_catalog" WHERE id = ?').get("sw-base").name,
        "Combined update",
      );
      assert.ok(honoSqlite.prepare('SELECT id FROM "software_catalog" WHERE id = ?').get("sw-combined-new"));
      assert.equal(allAudits(honoSqlite).length, beforeAudits.length + 3);
      assert.deepEqual(allQueueRows(honoSqlite), beforeQueue);
      assert.notEqual(
        honoSqlite.prepare("SELECT consumed_at FROM spreadsheet_import_runs WHERE nonce = ?").get(nonce).consumed_at,
        null,
      );
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 U02: software_aliases combined receipt validates FK set and complete before-image matrix before cache publication", async () => {
    const { resolveSpreadsheetSoftwareAliasesImportUpsert, resolveSpreadsheetWriteTableContext } =
      await import("../src/routes/admin/spreadsheet/write.ts");
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const originalPrepare = honoD1.prepare;
    const originalError = console.error;
    const prefix = "__mig0638$software_aliases$";
    const inputs = [
      { software_id: "sw-base", normalized_alias: "base alias", alias: "Changed first" },
      // normalized_alias is globally unique, even across different software IDs.
      { software_id: "sw-second", normalized_alias: "second alias", alias: "Changed second" },
    ];
    let getterCalls = 0;
    function intercept(fault) {
      honoD1.prepare = statement => {
        const stmt = originalPrepare(statement);
        if (!statement.includes(prefix + "snapshot_count")) return stmt;
        return { ...stmt, bind(...params) {
          const bound = stmt.bind(...params);
          return { ...bound, async all() {
            const receipt = await bound.all();
            return { ...receipt, results: fault(receipt.results) };
          } };
        } };
      };
    }
    try {
      insert(honoSqlite, "software_catalog", {
        id: "sw-second", name: "Second Soft", normalized_name: "second soft", created_at: 100, updated_at: 100,
      });
      for (const row of inputs) insert(honoSqlite, "software_aliases", { ...row, alias: "Before " + row.software_id });
      const request = { table: "software_aliases", mode: "upsert", rows: inputs };
      const preview = await callHono("POST", "/import", { ...request, dryRun: true });
      assert.equal(preview.status, 200);
      const apply = { ...request, previewToken: preview.body.previewToken };
      const snapshot = () => ({
        rows: honoSqlite.prepare("SELECT * FROM software_aliases ORDER BY software_id, normalized_alias").all(),
        nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
        audits: allAudits(honoSqlite), queue: allQueueRows(honoSqlite),
      });
      const before = snapshot();
      const beforeWrites = honoD1.stats.writes;
      const beforeBatches = honoD1.stats.batches;
      const faults = [
        rows => rows.map(row => ({ ...row, [prefix + "fk_values_json"]: '["sw-base","sw-base"]' })),
        rows => rows.map(row => ({ ...row, [prefix + "fk_values_json"]: '["sw-base","unrequested"]' })),
        rows => {
          assert.equal(rows[0][prefix + "cid"], rows[1][prefix + "cid"]);
          assert.notEqual(rows[0].software_id, rows[1].software_id);
          return [rows[0], rows[0], ...rows.slice(2)];
        },
        rows => rows.map((row, i) => {
          if (i !== 0) return row;
          const copy = { ...row };
          Object.defineProperty(copy, "alias", { get() { getterCalls++; throw Error("preview_required"); } });
          return copy;
        }),
        rows => rows.map((row, i) => i === 0 ? { ...row, alias: "different before" } : row),
      ];
      console.error = () => {};
      for (const warm of [false, true]) {
        for (const fault of faults) {
          honoD1.prepare = originalPrepare;
          resetAllCaches();
          const prior = warm ? await resolveSpreadsheetWriteTableContext(honoD1, "software_aliases") : null;
          intercept(fault);
          const reads = honoD1.stats.reads;
          const response = await callHono("POST", "/import", apply);
          assert.equal(response.status, 500, response.text);
          assert.deepEqual(response.body, { error: "internal_error" });
          assert.match(response.headers.get("cache-control"), /private.*no-store/);
          assert.equal(honoD1.stats.reads - reads, 3);
          assert.equal(honoD1.stats.writes, beforeWrites);
          assert.equal(honoD1.stats.batches, beforeBatches);
          assert.deepEqual(snapshot(), before);
          honoD1.prepare = originalPrepare;
          const resolved = await resolveSpreadsheetWriteTableContext(honoD1, "software_aliases");
          assert.equal(resolved.fromCache, warm);
          if (prior) assert.equal(resolved.ctx, prior.ctx);
        }
      }
      resetAllCaches();
      intercept(rows => rows.map(row => ({ ...row, alias: "not an absent row" })));
      await assert.rejects(resolveSpreadsheetSoftwareAliasesImportUpsert(honoD1,
        [{ software_id: "sw-base", normalized_alias: "absent alias", alias: "New" }]), /invalid_snapshot/);
      honoD1.prepare = originalPrepare;
      assert.equal((await resolveSpreadsheetWriteTableContext(honoD1, "software_aliases")).fromCache, false);
      assert.equal(getterCalls, 0);
      assert.deepEqual(snapshot(), before);
      const recovered = await callHono("POST", "/import", apply);
      assert.equal(recovered.status, 200, recovered.text);
      assert.equal(recovered.body.updated, 2);
      assert.equal(honoD1.stats.batches, beforeBatches + 1);
    } finally {
      honoD1.prepare = originalPrepare;
      console.error = originalError;
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 U02: globally unique software aliases roll back the entire composite-key upsert", async () => {
    for (const collision of ["inter-row", "existing-owner"]) {
      resetAllCaches();
      const { curSqlite, honoSqlite, honoD1, callHono, callCurrent } = createFixture();
      try {
        for (const db of [curSqlite, honoSqlite]) {
          insert(db, "software_catalog", {
            id: "sw-second", name: "Second Soft", normalized_name: "second soft", created_at: 100, updated_at: 100,
          });
          insert(db, "software_aliases", {
            software_id: "sw-base", normalized_alias: "base alias", alias: "Base alias",
          });
        }
        const input = {
          table: "software_aliases", mode: "upsert",
          rows: [
            { software_id: "sw-base", normalized_alias: "candidate alias", alias: "Must roll back" },
            { software_id: "sw-second", normalized_alias: collision === "inter-row" ? "candidate alias" : "base alias", alias: "Collision" },
          ],
        };
        const dryCur = await callCurrent(currentImportRoute, "POST", "/import", { ...input, dryRun: true });
        const dryHono = await callHono("POST", "/import", { ...input, dryRun: true });
        assert.equal(dryCur.status, 200, dryCur.text);
        assert.equal(dryHono.status, 200, dryHono.text);
        const snapshot = db => ({
          rows: db.prepare("SELECT * FROM software_aliases ORDER BY software_id, normalized_alias").all(),
          nonces: db.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY rowid").all(),
          audits: allAudits(db),
          queue: allQueueRows(db),
        });
        const beforeCur = snapshot(curSqlite);
        const beforeHono = snapshot(honoSqlite);
        assert.equal(beforeCur.nonces.at(-1).consumed_at, null);
        assert.equal(beforeHono.nonces.at(-1).consumed_at, null);
        const beforeBatches = honoD1.stats.batches;
        const beforeReads = honoD1.stats.reads;
        const beforeWrites = honoD1.stats.writes;
        const appliedCur = await callCurrent(currentImportRoute, "POST", "/import", {
          ...input, previewToken: dryCur.body.previewToken,
        });
        const appliedHono = await callHono("POST", "/import", {
          ...input, previewToken: dryHono.body.previewToken,
        });
        assert.equal(appliedCur.status, 400, appliedCur.text);
        assert.equal(appliedHono.status, appliedCur.status, appliedHono.text);
        assert.deepEqual(appliedHono.body, { error: "unique_violation" });
        assert.deepEqual(appliedHono.body, appliedCur.body);
        assert.match(appliedHono.headers.get("cache-control"), /private.*no-store/);
        assert.equal(honoD1.stats.batches, beforeBatches + 1, "collision is rejected inside the single atomic batch");
        assert.equal(honoD1.stats.reads - beforeReads, 3, "three middleware reads plus one combined preflight");
        assert.equal(honoD1.stats.writes, beforeWrites, "no out-of-batch write");
        assert.deepEqual(snapshot(curSqlite), beforeCur);
        assert.deepEqual(snapshot(honoSqlite), beforeHono);
        // The shared admin fixture intentionally contains unrelated orphan rows (e.g. videos).
        // Scope FK integrity to the child table mutated by this import.
        assert.deepEqual(curSqlite.prepare("PRAGMA foreign_key_check('software_aliases')").all(), []);
        assert.deepEqual(honoSqlite.prepare("PRAGMA foreign_key_check('software_aliases')").all(), []);
      } finally {
        resetAllCaches();
        curSqlite.close();
        honoSqlite.close();
      }
    }
  });

  test("MIG-0638 U02: software_aliases composite-key UPSERT combines snapshot and FK receipt", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    for (const db of [curSqlite, honoSqlite]) {
      insert(db, "software_aliases", {
        software_id: "sw-base",
        alias: "Base alias",
        normalized_alias: "base alias",
      });
    }
    const input = {
      table: "software_aliases",
      mode: "upsert",
      rows: [
        { software_id: "sw-base", normalized_alias: "base alias", alias: "Updated alias" },
        { software_id: "sw-base", normalized_alias: "new alias", alias: "New alias" },
      ],
    };
    try {
      const preview = await callHono("POST", "/import", { ...input, dryRun: true });
      assert.equal(preview.status, 200);
      contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview.body);
      const beforeRows = honoSqlite.prepare(
        'SELECT * FROM "software_aliases" ORDER BY software_id, normalized_alias',
      ).all();
      const beforeAudits = allAudits(honoSqlite);
      const beforeQueue = allQueueRows(honoSqlite);
      const beforeNonces = honoSqlite.prepare(
        "SELECT * FROM spreadsheet_import_runs ORDER BY rowid",
      ).all();
      const nonce = beforeNonces.at(-1).nonce;
      const beforeWrites = honoD1.stats.writes;
      const beforeBatches = honoD1.stats.batches;
      const beforeTamperReads = honoD1.stats.reads;

      // Signed payload mismatch is rejected before the combined snapshot/FK read.
      const tampered = await callHono("POST", "/import", {
        ...input,
        rows: [{ ...input.rows[0], alias: "Tampered alias" }, input.rows[1]],
        previewToken: preview.body.previewToken,
      });
      assert.equal(tampered.status, 409);
      assert.deepEqual(tampered.body, { error: "preview_required" });
      assert.equal(honoD1.stats.reads - beforeTamperReads, 2);
      assert.equal(honoD1.stats.writes, beforeWrites);
      assert.equal(honoD1.stats.batches, beforeBatches);
      assert.deepEqual(
        honoSqlite.prepare('SELECT * FROM "software_aliases" ORDER BY software_id, normalized_alias').all(),
        beforeRows,
      );
      assert.deepEqual(allAudits(honoSqlite), beforeAudits);
      assert.deepEqual(allQueueRows(honoSqlite), beforeQueue);
      assert.deepEqual(
        honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY rowid").all(),
        beforeNonces,
      );

      // A malformed provider FK receipt fails closed and leaves the preview nonce reusable.
      const beforeMalformedReads = honoD1.stats.reads;
      const originalPrepare = honoD1.prepare;
      let injected = 0;
      try {
        honoD1.prepare = statement => {
          const stmt = originalPrepare(statement);
          if (!statement.startsWith("WITH catalog AS") ||
              !statement.includes('FROM "software_aliases"')) return stmt;
          return { ...stmt, bind(...params) {
            const bound = stmt.bind(...params);
            return { ...bound, async all() {
              injected++;
              const receipt = await bound.all();
              return {
                ...receipt,
                results: receipt.results.map((row, index) => index === 0
                  ? { ...row, "__mig0638$software_aliases$fk_values_json": "not-json" }
                  : row),
              };
            } };
          } };
        };
        const malformed = await callHono("POST", "/import", {
          ...input,
          previewToken: preview.body.previewToken,
        });
        assert.equal(injected, 1);
        assert.equal(malformed.status, 500);
        assert.deepEqual(malformed.body, { error: "internal_error" });
      } finally {
        honoD1.prepare = originalPrepare;
      }
      assert.equal(honoD1.stats.reads - beforeMalformedReads, 3);
      assert.equal(honoD1.stats.writes, beforeWrites);
      assert.equal(honoD1.stats.batches, beforeBatches);
      assert.deepEqual(
        honoSqlite.prepare('SELECT * FROM "software_aliases" ORDER BY software_id, normalized_alias').all(),
        beforeRows,
      );
      assert.deepEqual(allAudits(honoSqlite), beforeAudits);
      assert.deepEqual(allQueueRows(honoSqlite), beforeQueue);
      assert.equal(
        honoSqlite.prepare("SELECT consumed_at FROM spreadsheet_import_runs WHERE nonce = ?")
          .get(nonce).consumed_at,
        null,
      );

      const beforeApplyReads = honoD1.stats.reads;
      honoD1.stats.maxBinds = 0;
      const applied = await callHono("POST", "/import", {
        ...input,
        previewToken: preview.body.previewToken,
      });
      assert.equal(applied.status, 200, applied.text);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(applied.body);
      assert.deepEqual([applied.body.inserted, applied.body.updated, applied.body.skipped], [1, 1, 0]);
      assert.deepEqual(applied.body.errors, []);
      assert.equal(honoD1.stats.reads - beforeApplyReads, 3, "three middleware reads plus one combined composite-PK/FK read");
      assert.equal(honoD1.stats.batches, beforeBatches + 1);
      assert.ok(honoD1.stats.maxBinds > 0 && honoD1.stats.maxBinds <= 100);
      assert.equal(
        honoSqlite.prepare(
          'SELECT alias FROM "software_aliases" WHERE software_id = ? AND normalized_alias = ?',
        ).get("sw-base", "base alias").alias,
        "Updated alias",
      );
      assert.ok(honoSqlite.prepare(
        'SELECT software_id FROM "software_aliases" WHERE software_id = ? AND normalized_alias = ?',
      ).get("sw-base", "new alias"));
      assert.equal(allAudits(honoSqlite).length, beforeAudits.length + 3);
      assert.deepEqual(allQueueRows(honoSqlite), beforeQueue);
      assert.notEqual(
        honoSqlite.prepare("SELECT consumed_at FROM spreadsheet_import_runs WHERE nonce = ?")
          .get(nonce).consumed_at,
        null,
      );

      // A structurally valid FK receipt missing a requested parent keeps the
      // existing post-plan foreign_key_violation response and consumes no nonce.
      const missingInput = {
        table: "software_aliases",
        mode: "upsert",
        rows: [{
          software_id: "sw-missing",
          normalized_alias: "orphan alias",
          alias: "Orphan alias",
        }],
      };
      const missingPreview = await callHono("POST", "/import", { ...missingInput, dryRun: true });
      assert.equal(missingPreview.status, 200);
      const missingNonce = honoSqlite.prepare(
        "SELECT nonce, consumed_at FROM spreadsheet_import_runs ORDER BY rowid DESC LIMIT 1",
      ).get();
      const rowsBeforeMissing = honoSqlite.prepare(
        'SELECT * FROM "software_aliases" ORDER BY software_id, normalized_alias',
      ).all();
      const auditsBeforeMissing = allAudits(honoSqlite);
      const queueBeforeMissing = allQueueRows(honoSqlite);
      const writesBeforeMissing = honoD1.stats.writes;
      const batchesBeforeMissing = honoD1.stats.batches;
      const readsBeforeMissing = honoD1.stats.reads;
      const missing = await callHono("POST", "/import", {
        ...missingInput,
        previewToken: missingPreview.body.previewToken,
      });
      assert.equal(missing.status, 400);
      assert.deepEqual(missing.body, { error: "foreign_key_violation" });
      assert.equal(honoD1.stats.reads - readsBeforeMissing, 3);
      assert.equal(honoD1.stats.writes, writesBeforeMissing);
      assert.equal(honoD1.stats.batches, batchesBeforeMissing);
      assert.deepEqual(
        honoSqlite.prepare('SELECT * FROM "software_aliases" ORDER BY software_id, normalized_alias').all(),
        rowsBeforeMissing,
      );
      assert.deepEqual(allAudits(honoSqlite), auditsBeforeMissing);
      assert.deepEqual(allQueueRows(honoSqlite), queueBeforeMissing);
      assert.equal(
        honoSqlite.prepare("SELECT consumed_at FROM spreadsheet_import_runs WHERE nonce = ?")
          .get(missingNonce.nonce).consumed_at,
        null,
      );
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });


  test("MIG-0638 RH-004: cold normalized-name PATCH shares catalog and before-image read", async () => {
    const { curSqlite, honoSqlite, honoD1, callHono, callCurrent } = createFixture();
    const snapshot = db => db.prepare("SELECT * FROM software_catalog WHERE id = 'sw-base'").get();
    const fields = [
      "table_name", "target_id", "operation", "before_json", "after_json",
      "changed_keys_json", "inverse_patch_json", "actor_user_id",
      "retention_class", "context", "payload_size_bytes",
    ];
    try {
      resetAllCaches();
      for (const [cold, value] of [[true, "雪 tool"], [false, "warm tool"], [true, "cold again"]]) {
        if (cold) resetAllCaches();
        const payload = { table: "software_catalog", primaryKey: { id: "sw-base" },
          column: "normalized_name", value };
        const queue = allQueueRows(honoSqlite);
        const count = allAudits(honoSqlite).length;
        const before = { ...honoD1.stats };
        const cur = await callCurrent(currentDataRoute, "PATCH", "/data", payload);
        const hono = await callHono("PATCH", "/data", payload);
        assert.equal(cur.status, 200, cur.text);
        assert.equal(hono.status, 200, hono.text);
        assert.deepEqual(hono.body, cur.body);
        assert.deepEqual(snapshot(honoSqlite), snapshot(curSqlite));
        assert.equal(snapshot(honoSqlite).normalized_name, value);
        assert.equal(honoD1.stats.reads - before.reads, 3, "three shared reads plus one handler read");
        assert.equal(honoD1.stats.writes - before.writes, 0);
        assert.equal(honoD1.stats.batches - before.batches, 1);
        assert.equal(allAudits(honoSqlite).length, count + 1);
        for (const field of fields) {
          assert.equal(latestAudit(honoSqlite)[field], latestAudit(curSqlite)[field], field);
        }
        assert.deepEqual(allQueueRows(honoSqlite), queue);
      }
      // Unknown rows still return the legacy error; malformed UTF-16 is
      // rejected by TARGET input validation ahead of a missing before-image.
      for (const cold of [true, false]) {
        if (cold) resetAllCaches();
        const before = { ...honoD1.stats };
        const count = allAudits(honoSqlite).length;
        const payload = { table: "software_catalog", primaryKey: { id: "not-present" },
          column: "normalized_name", value: "valid" };
        const cur = await callCurrent(currentDataRoute, "PATCH", "/data", payload);
        const hono = await callHono("PATCH", "/data", payload);
        assert.equal(cur.status, 404);
        assert.equal(hono.status, 404);
        assert.deepEqual(hono.body, cur.body);
        assert.deepEqual(hono.body, { error: "row_not_found" });
        assert.equal(honoD1.stats.reads - before.reads, 3);
        assert.equal(honoD1.stats.writes - before.writes, 0);
        assert.equal(honoD1.stats.batches - before.batches, 0);
        assert.equal(allAudits(honoSqlite).length, count);
      }
      for (const column of ["name", "normalized_name"]) {
        resetAllCaches();
        const before = { ...honoD1.stats };
        const count = allAudits(honoSqlite).length;
        const hono = await callHono("PATCH", "/data", {
          table: "software_catalog", primaryKey: { id: "not-present" },
          column, value: "\ud800",
        });
        assert.equal(hono.status, 400);
        assert.deepEqual(hono.body, { error: "invalid_row" });
        assert.equal(honoD1.stats.reads - before.reads, 3);
        assert.equal(honoD1.stats.writes - before.writes, 0);
        assert.equal(honoD1.stats.batches - before.batches, 0);
        assert.equal(allAudits(honoSqlite).length, count);
      }
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });


  test("MIG-0638 RH-004/006: failed combined catalog snapshot receipts never warm the write cache", async () => {
    for (const method of ["PATCH", "DELETE"]) {
      for (const fault of ["incomplete", "contradictory", "invalid-number", "inconsistent-absence", "absent-cell"]) {
        resetAllCaches();
        const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
        const originalPrepare = honoD1.prepare;
        let combinedReads = 0, injected = 0, fail = true;
        const state = () => ({
          rows: honoSqlite.prepare("SELECT * FROM software_catalog ORDER BY id").all(),
          audits: allAudits(honoSqlite), queue: allQueueRows(honoSqlite),
        });
        const before = state();
        const stats = { ...honoD1.stats };
        const payload = { table: "software_catalog", primaryKey: { id: "sw-base" },
          ...(method === "PATCH" ? { column: "normalized_name", value: "recovered" } : {}) };
        try {
          honoD1.prepare = sql => {
            const stmt = originalPrepare(sql);
            if (!sql.includes('SELECT * FROM "software_catalog" WHERE "id" = ? LIMIT 2') ||
                !sql.includes("__mig0638_catalog_snapshot_count")) return stmt;
            return { ...stmt, bind(...params) {
              const bound = stmt.bind(...params);
              return { ...bound, async all() {
                combinedReads++;
                const receipt = await bound.all();
                if (!fail) return receipt;
                injected++;
                const rows = receipt.results.map(row => ({ ...row }));
                assert.ok(rows.length > 1);
                if (fault === "incomplete") delete rows[0].normalized_name;
                if (fault === "contradictory") rows[1].normalized_name = "different";
                if (fault === "invalid-number") rows[0].created_at = Infinity;
                if (fault === "inconsistent-absence" || fault === "absent-cell") {
                  for (const row of rows) {
                    for (const key of Object.keys(row).filter(k => !k.startsWith("__mig0638_"))) {
                      row[key] = null;
                    }
                    row.__mig0638_catalog_snapshot_count = 0;
                  }
                  if (fault === "inconsistent-absence") {
                    for (const row of rows) row.name = "not an absence";
                  } else delete rows[0].name;
                }
                return { ...receipt, results: rows };
              } };
            } };
          };
          const rejected = await callHono(method, "/data", payload);
          assert.equal(rejected.status, 500, method + " " + fault);
          assert.deepEqual(rejected.body, { error: "internal_error" });
          assert.match(rejected.headers.get("cache-control"), /private.*no-store/);
          assert.equal(combinedReads, 1);
          assert.equal(injected, 1);
          assert.equal(honoD1.stats.reads - stats.reads, 3);
          assert.equal(honoD1.stats.writes, stats.writes);
          assert.equal(honoD1.stats.batches, stats.batches);
          assert.deepEqual(state(), before);
          fail = false;
          // Without resetting caches, a healthy request must take the same
          // combined cold read, not a warm path based on the failed receipt.
          const recovered = await callHono(method, "/data", payload);
          assert.equal(recovered.status, 200, recovered.text);
          assert.equal(combinedReads, 2);
          assert.equal(injected, 1);
          assert.equal(honoD1.stats.reads - stats.reads, 6);
          assert.equal(honoD1.stats.writes, stats.writes);
          assert.equal(honoD1.stats.batches, stats.batches + 1);
          assert.equal(allAudits(honoSqlite).length, before.audits.length + 1);
          assert.deepEqual(allQueueRows(honoSqlite), before.queue);
        } finally {
          honoD1.prepare = originalPrepare;
          resetAllCaches();
          curSqlite.close();
          honoSqlite.close();
        }
      }
    }
  });


  test("MIG-0638 RH-005: cold single-event slot INSERT combines catalog and FK lookup", async () => {
    const { curSqlite, honoSqlite, honoD1, callHono, callCurrent } = createFixture();
    try {
      for (const [cold, suffix, event] of [
        [true, "cold", "a-open"], [false, "warm", "a-open"], [true, "missing", "absent-event"],
      ]) {
        if (cold) resetAllCaches();
        const id = "slot-catalog-" + suffix;
        const payload = { table: "slots", row: { id, event_id: event, slot_label: id, status: "available" } };
        const stats = { ...honoD1.stats };
        const before = allAudits(honoSqlite).length;
        const queue = allQueueRows(honoSqlite);
        const cur = await callCurrent(currentDataRoute, "POST", "/data", payload);
        const hono = await callHono("POST", "/data", payload);
        assert.equal(hono.status, suffix === "missing" ? 400 : 200, hono.text);
        assert.equal(hono.status, cur.status);
        assert.deepEqual(hono.body, cur.body);
        assert.equal(honoD1.stats.reads - stats.reads, 3);
        assert.equal(honoD1.stats.writes - stats.writes, 0);
        assert.equal(honoD1.stats.batches - stats.batches, suffix === "missing" ? 0 : 1);
        if (suffix === "missing") {
          assert.deepEqual(hono.body, { error: "foreign_key_violation" });
          assert.equal(allAudits(honoSqlite).length, before);
          assert.deepEqual(allQueueRows(honoSqlite), queue);
        } else {
          const sql = "SELECT * FROM slots WHERE id = ?";
          assert.deepEqual(honoSqlite.prepare(sql).get(id), curSqlite.prepare(sql).get(id));
          assert.equal(allAudits(honoSqlite).length, before + 1);
          for (const field of ["table_name", "target_id", "operation", "before_json", "after_json",
            "changed_keys_json", "inverse_patch_json", "actor_user_id", "retention_class",
            "context", "payload_size_bytes"]) {
            assert.equal(latestAudit(honoSqlite)[field], latestAudit(curSqlite)[field], field);
          }
          assert.deepEqual(allQueueRows(honoSqlite), allQueueRows(curSqlite));
        }
      }
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });


  test("MIG-0638 RH-004: cold slot event PATCH catalog receipt, CURRENT parity and failure recovery", async () => {
    const { curSqlite, honoSqlite, honoD1, callHono, callCurrent } = createFixture();
    const originalPrepare = honoD1.prepare;
    const state = () => ({
      rows: honoSqlite.prepare("SELECT * FROM slots ORDER BY id").all(),
      audits: allAudits(honoSqlite), queue: allQueueRows(honoSqlite),
    });
    const payload = { table: "slots", primaryKey: { id: "slot-base" }, column: "event_id", value: "a-ended" };
    let combined = 0, getterCalls = 0;
    const faults = [
      row => ({ ...row, __mig0638_catalog_count: 65 }),
      row => ({ ...row, __mig0638_catalog_json: "[" }),
      row => ({ ...row, __mig0638_catalog_json: "[]" }),
      row => Object.defineProperty({ ...row }, "__mig0638_catalog_json", {
        get() { getterCalls++; return row.__mig0638_catalog_json; },
      }),
      row => ({ ...row, __mig0638_catalog_json: JSON.stringify(
        JSON.parse(row.__mig0638_catalog_json).map((item, index) =>
          index === 0 ? { ...item, pk: 2 } : item)) }),
    ];
    try {
      for (const fault of faults) {
        resetAllCaches();
        const before = state(), stats = { ...honoD1.stats }, previous = combined;
        honoD1.prepare = statement => {
          const stmt = originalPrepare(statement);
          if (!statement.includes('AS "__mig0638_catalog_json"')) return stmt;
          return { ...stmt, bind(...args) {
            const bound = stmt.bind(...args);
            return { ...bound, async all() {
              combined++;
              const receipt = await bound.all();
              assert.equal(receipt.results.length, 1);
              return { ...receipt, results: receipt.results.map(fault) };
            } };
          } };
        };
        const rejected = await callHono("PATCH", "/data", payload);
        assert.equal(rejected.status, 500, rejected.text);
        assert.deepEqual(rejected.body, { error: "internal_error" });
        assert.equal(combined, previous + 1);
        assert.equal(honoD1.stats.reads - stats.reads, 3);
        assert.equal(honoD1.stats.batches, stats.batches);
        assert.equal(honoD1.stats.writes, stats.writes);
        assert.deepEqual(state(), before);
      }
      assert.equal(getterCalls, 0);
      // Do not clear the cache after the last malformed catalog.
      honoD1.prepare = statement => {
        if (statement.includes('AS "__mig0638_catalog_json"')) combined++;
        return originalPrepare(statement);
      };
      const stats = { ...honoD1.stats }, previous = combined;
      const cur = await callCurrent(currentDataRoute, "PATCH", "/data", payload);
      const hono = await callHono("PATCH", "/data", payload);
      assert.equal(hono.status, 200, hono.text);
      assert.equal(hono.status, cur.status);
      assert.deepEqual(hono.body, cur.body);
      assert.equal(combined, previous + 1);
      assert.equal(honoD1.stats.reads - stats.reads, 3);
      assert.equal(honoD1.stats.batches - stats.batches, 1);
      assert.equal(honoD1.stats.writes, stats.writes);
      assert.deepEqual(honoSqlite.prepare("SELECT * FROM slots ORDER BY id").all(),
        curSqlite.prepare("SELECT * FROM slots ORDER BY id").all());
      for (const field of ["table_name", "target_id", "operation", "before_json", "after_json",
        "changed_keys_json", "inverse_patch_json", "actor_user_id", "retention_class",
        "context", "payload_size_bytes"]) {
        assert.equal(latestAudit(honoSqlite)[field], latestAudit(curSqlite)[field], field);
      }
      assert.deepEqual(allQueueRows(honoSqlite), allQueueRows(curSqlite));
    } finally {
      honoD1.prepare = originalPrepare;
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 RH-005: cold member POST combines catalog, FK and release receipts without publishing incomplete cache", async () => {
    const { curSqlite, honoSqlite, honoD1, callHono, callCurrent } = createFixture();
    const originalPrepare = honoD1.prepare;
    const payload = { table: "video_members", row: { id: "cold-insert-member",
      video_id: "av-pending-1", name: "Cold member" } };
    const state = () => ({
      rows: honoSqlite.prepare("SELECT * FROM video_members ORDER BY id").all(),
      audits: allAudits(honoSqlite), queue: honoSqlite.prepare("SELECT * FROM static_rebuild_queue ORDER BY rowid").all(),
    });
    let combined = 0, getterCalls = 0;
    const isCombined = sql => sql.startsWith("WITH member_insert_receipt AS MATERIALIZED (");
    const faults = [
      rows => rows.filter(row => row.kind !== "catalog"),
      rows => [...rows, rows.find(row => row.kind === "catalog")],
      rows => rows.filter(row => row.kind !== "release"),
      rows => rows.map(row => row.kind !== "catalog" ? row :
        { ...row, __mig0638_receipt_count: 0 }),
      rows => rows.map(row => row.kind !== "catalog" ? row :
        Object.defineProperty({ ...row }, "__mig0638_catalog_json", {
          get() { getterCalls++; return row.__mig0638_catalog_json; },
        })),
    ];
    try {
      for (const fault of faults) {
        resetAllCaches();
        const before = state(), stats = { ...honoD1.stats }, previous = combined;
        honoD1.prepare = sql => {
          const stmt = originalPrepare(sql);
          if (!isCombined(sql)) return stmt;
          return { ...stmt, bind(...args) {
            assert.equal(args.length, 6);
            const bound = stmt.bind(...args);
            return { ...bound, async all() {
              combined++;
              const receipt = await bound.all();
              assert.equal(receipt.results.filter(row => row.kind === "catalog").length, 1);
              assert.ok(receipt.results.some(row => row.kind === "release"));
              return { ...receipt, results: fault(receipt.results) };
            } };
          } };
        };
        const rejected = await callHono("POST", "/data", payload);
        assert.equal(rejected.status, 500, rejected.text);
        assert.deepEqual(rejected.body, { error: "internal_error" });
        assert.equal(combined, previous + 1);
        assert.equal(honoD1.stats.reads - stats.reads, 3);
        assert.equal(honoD1.stats.batches, stats.batches);
        assert.equal(honoD1.stats.writes, stats.writes);
        assert.deepEqual(state(), before);
      }
      assert.equal(getterCalls, 0);
      // No cache reset after refusal: a failed receipt cannot warm the context.
      honoD1.prepare = sql => {
        if (isCombined(sql)) combined++;
        return originalPrepare(sql);
      };
      const before = state(), stats = { ...honoD1.stats }, previous = combined;
      const missing = await callHono("POST", "/data", { ...payload,
        row: { ...payload.row, video_id: "no-such-video" } });
      assert.equal(missing.status, 400, missing.text);
      assert.deepEqual(missing.body, { error: "foreign_key_violation" });
      assert.equal(combined, previous + 1);
      assert.equal(honoD1.stats.reads - stats.reads, 3);
      assert.equal(honoD1.stats.batches, stats.batches);
      assert.equal(honoD1.stats.writes, stats.writes);
      assert.deepEqual(state(), before);
      const cur = await callCurrent(currentDataRoute, "POST", "/data", payload);
      const nextStats = { ...honoD1.stats }, nextCombined = combined;
      const hono = await callHono("POST", "/data", payload);
      assert.equal(hono.status, 200, hono.text);
      assert.equal(hono.status, cur.status);
      assert.deepEqual(hono.body, cur.body);
      assert.equal(combined, nextCombined + 1);
      assert.equal(honoD1.stats.reads - nextStats.reads, 3);
      assert.equal(honoD1.stats.batches - nextStats.batches, 1);
      assert.equal(honoD1.stats.writes, nextStats.writes);
      assert.deepEqual(honoSqlite.prepare("SELECT * FROM video_members ORDER BY id").all(),
        curSqlite.prepare("SELECT * FROM video_members ORDER BY id").all());
      for (const field of ["table_name", "target_id", "operation", "before_json", "after_json",
        "changed_keys_json", "inverse_patch_json", "actor_user_id", "retention_class",
        "context", "payload_size_bytes"]) {
        assert.equal(latestAudit(honoSqlite)[field], latestAudit(curSqlite)[field], field);
      }
      assert.deepEqual(allQueueRows(honoSqlite), allQueueRows(curSqlite));
    } finally {
      honoD1.prepare = originalPrepare;
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 RH-006: cold member DELETE reads the catalog once and rejects incomplete tagged receipts", async () => {
    const { curSqlite, honoSqlite, honoD1, callHono, callCurrent } = createFixture();
    const originalPrepare = honoD1.prepare;
    const payload = { table: "video_members", primaryKey: { id: "vm-1" } };
    const state = () => ({
      rows: honoSqlite.prepare("SELECT * FROM video_members ORDER BY id").all(),
      audits: allAudits(honoSqlite), queue: allQueueRows(honoSqlite),
    });
    let combined = 0, getterCalls = 0;
    const isCombined = sql => sql.startsWith("WITH member_receipt AS (");
    const faults = [
      rows => rows.filter(row => row.__mig0638_catalog_count === null),
      rows => [...rows, rows.find(row => row.__mig0638_catalog_count !== null)],
      rows => rows.map(row => row.__mig0638_catalog_count === null ? row :
        { ...row, __mig0638_catalog_count: 65 }),
      rows => rows.map(row => row.__mig0638_catalog_count === null ? row :
        Object.defineProperty({ ...row }, "__mig0638_catalog_json", {
          get() { getterCalls++; return row.__mig0638_catalog_json; },
        })),
      rows => rows.map(row => row.__mig0638_catalog_count === null ? row :
        { ...row, __mig0638_catalog_json: "[" }),
    ];
    try {
      for (const fault of faults) {
        resetAllCaches();
        const before = state(), stats = { ...honoD1.stats }, previous = combined;
        honoD1.prepare = sql => {
          const stmt = originalPrepare(sql);
          if (!isCombined(sql)) return stmt;
          return { ...stmt, bind(...args) {
            const bound = stmt.bind(...args);
            return { ...bound, async all() {
              combined++;
              const receipt = await bound.all();
              assert.equal(receipt.results.filter(row => row.__mig0638_catalog_count !== null).length, 1);
              assert.ok(receipt.results.length >= 2);
              return { ...receipt, results: fault(receipt.results) };
            } };
          } };
        };
        const response = await callHono("DELETE", "/data", payload);
        assert.equal(response.status, 500, response.text);
        assert.deepEqual(response.body, { error: "internal_error" });
        assert.equal(combined, previous + 1);
        assert.equal(honoD1.stats.reads - stats.reads, 3);
        assert.equal(honoD1.stats.batches, stats.batches);
        assert.equal(honoD1.stats.writes, stats.writes);
        assert.deepEqual(state(), before);
      }
      assert.equal(getterCalls, 0);
      // A rejected receipt cannot warm the catalog. Recover without clearing it.
      honoD1.prepare = sql => {
        if (isCombined(sql)) combined++;
        return originalPrepare(sql);
      };
      const stats = { ...honoD1.stats }, previous = combined;
      const cur = await callCurrent(currentDataRoute, "DELETE", "/data", payload);
      const hono = await callHono("DELETE", "/data", payload);
      assert.equal(hono.status, 200, hono.text);
      assert.equal(hono.status, cur.status);
      assert.deepEqual(hono.body, cur.body);
      assert.equal(combined, previous + 1);
      assert.equal(honoD1.stats.reads - stats.reads, 3);
      assert.equal(honoD1.stats.batches - stats.batches, 1);
      assert.equal(honoD1.stats.writes, stats.writes);
      assert.deepEqual(honoSqlite.prepare("SELECT * FROM video_members ORDER BY id").all(),
        curSqlite.prepare("SELECT * FROM video_members ORDER BY id").all());
      for (const field of ["table_name", "target_id", "operation", "before_json", "after_json",
        "changed_keys_json", "inverse_patch_json", "actor_user_id", "retention_class",
        "context", "payload_size_bytes"]) {
        assert.equal(latestAudit(honoSqlite)[field], latestAudit(curSqlite)[field], field);
      }
      assert.deepEqual(allQueueRows(honoSqlite), allQueueRows(curSqlite));
    } finally {
      honoD1.prepare = originalPrepare;
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 RH-004: cold member PATCH binds effective FK and preserves release targets", async () => {
    const { curSqlite, honoSqlite, honoD1, callHono, callCurrent } = createFixture();
    const originalPrepare = honoD1.prepare;
    const state = () => ({
      rows: honoSqlite.prepare("SELECT * FROM video_members ORDER BY id").all(),
      audits: allAudits(honoSqlite), queue: allQueueRows(honoSqlite),
    });
    let reads = 0, getterCalls = 0;
    try {
      for (const [column, value] of [["name", "Renamed 日本"], ["video_id", "av-overflow"]]) {
        const payload = { table: "video_members", primaryKey: { id: "vm-1" }, column, value };
        resetAllCaches();
        const before = state(), stats = { ...honoD1.stats };
        honoD1.prepare = statement => {
          const stmt = originalPrepare(statement);
          if (!statement.startsWith("WITH member_receipt AS (")) return stmt;
          return { ...stmt, bind(...args) {
            assert.deepEqual(args.slice(0, 3), ["vm-1", column, value]);
            assert.equal(args.length, 11);
            const bound = stmt.bind(...args);
            return { ...bound, async all() {
              reads++;
              const receipt = await bound.all();
              const members = receipt.results.filter(row => row.__mig0638_catalog_count === null);
              assert.ok(members.length > 0);
              assert.ok(members.every(row => row.video_id === "av-pending-1"));
              assert.ok(members.every(row => row.__mig0638_fk_0_expected ===
                (column === "video_id" ? value : "av-pending-1")));
              return { ...receipt, results: receipt.results.map(row =>
                row.__mig0638_catalog_count !== null ? row :
                Object.defineProperty({ ...row }, "__mig0638_fk_0_expected", {
                  get() { getterCalls++; return "av-pending-1"; },
                })) };
            } };
          } };
        };
        const denied = await callHono("PATCH", "/data", payload);
        assert.equal(denied.status, 500, denied.text);
        assert.deepEqual(denied.body, { error: "internal_error" });
        assert.equal(honoD1.stats.reads - stats.reads, 3);
        assert.equal(honoD1.stats.batches, stats.batches);
        assert.equal(honoD1.stats.writes, stats.writes);
        assert.deepEqual(state(), before);
        assert.equal(getterCalls, 0);
        // Failure must not warm the catalog; recover without a cache reset.
        honoD1.prepare = statement => {
          if (statement.startsWith("WITH member_receipt AS (")) reads++;
          return originalPrepare(statement);
        };
        const nextStats = { ...honoD1.stats }, priorReads = reads;
        const cur = await callCurrent(currentDataRoute, "PATCH", "/data", payload);
        const hono = await callHono("PATCH", "/data", payload);
        assert.equal(hono.status, 200, hono.text);
        assert.equal(hono.status, cur.status);
        assert.deepEqual(hono.body, cur.body);
        assert.equal(reads, priorReads + 1);
        assert.equal(honoD1.stats.reads - nextStats.reads, 3);
        assert.equal(honoD1.stats.batches - nextStats.batches, 1);
        assert.equal(honoD1.stats.writes, nextStats.writes);
        assert.deepEqual(honoSqlite.prepare("SELECT * FROM video_members ORDER BY id").all(),
          curSqlite.prepare("SELECT * FROM video_members ORDER BY id").all());
        for (const field of ["table_name", "target_id", "operation", "before_json", "after_json",
          "changed_keys_json", "inverse_patch_json", "actor_user_id", "retention_class",
          "context", "payload_size_bytes"]) {
          assert.equal(latestAudit(honoSqlite)[field], latestAudit(curSqlite)[field], field);
        }
        assert.deepEqual(allQueueRows(honoSqlite), allQueueRows(curSqlite));
      }
      assert.equal(reads, 4);
    } finally {
      honoD1.prepare = originalPrepare;
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 T06: cold/warm CRUD, FK, release and signed import read accounting (#893)", async (t) => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const reports = [];
    const tableRows = table => honoSqlite.prepare('SELECT * FROM "' + table + '" ORDER BY id').all();
    const nonces = () => honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY rowid").all();
    const queueSnapshot = () => honoSqlite.prepare("SELECT * FROM static_rebuild_queue ORDER BY rowid").all();
    const activeQueue = () => new Map(honoSqlite.prepare(
      "SELECT target_type, target_id, updated_at FROM static_rebuild_queue WHERE status IN ('pending', 'processing')"
    ).all().map(row => [row.target_type + ":" + row.target_id, row.updated_at]));
    function assertQueueAdvanced(before, keys) {
      const after = activeQueue();
      for (const key of keys) {
        assert.ok(after.has(key), key);
        if (before.has(key)) assert.ok(after.get(key) > before.get(key), key + " generation must advance");
      }
      // An unrelated existing target must not be coalesced or added.
      const unrelated = map => [...map].filter(([key]) => !keys.includes(key));
      assert.deepEqual(new Map(unrelated(after)), new Map(unrelated(before)));
    }
    function assertMemberQueue(before, video, linked) {
      const expected = ["video:" + video, "users_index:global", ...(linked ? ["event_release:a-open"] : [])];
      assertQueueAdvanced(before, expected);
    }
    async function measure(label, method, path, payload, { cold, reads, writes = 0, batches = 1, coldReadExtra = 1 }) {
      if (cold) resetAllCaches();
      const before = { ...honoD1.stats };
      // maxBinds is a high-water mark, not a counter: reset it per request.
      honoD1.stats.maxBinds = 0;
      const response = await callHono(method, path, payload);
      const actual = {
        reads: honoD1.stats.reads - before.reads,
        writes: honoD1.stats.writes - before.writes,
        batches: honoD1.stats.batches - before.batches,
        statements: honoD1.stats.statements - before.statements,
        maxBinds: honoD1.stats.maxBinds,
      };
      const report = { label, cold, ...actual, overS3: actual.reads > 3 };
      reports.push(report);
      t.diagnostic("S3 characterization " + JSON.stringify(report));
      assert.equal(response.status, 200, label + " " + response.text);
      assert.match(response.headers.get("cache-control"), /private.*no-store/, label);
      assert.equal(actual.reads, reads - 1 + (cold ? coldReadExtra : 0), label + " pre-reads");
      assert.equal(actual.writes, writes, label + " standalone writes");
      assert.equal(actual.batches, batches, label + " batches");
      assert.ok(actual.maxBinds > 0 && actual.maxBinds <= 100, label + " binds");
      assert.ok(actual.statements >= actual.reads + actual.writes + actual.batches, label);
      return response.body;
    }
    async function crud(label, method, payload, cold, reads, check, coldReadExtra = 1) {
      const beforeAudit = allAudits(honoSqlite).length;
      const beforeNonces = nonces();
      const beforeQueue = queueSnapshot();
      const beforeActive = activeQueue();
      const body = await measure(label, method, "/data", payload, { cold, reads, coldReadExtra });
      contracts.AdminSpreadsheetMutationResponseSchema.parse(body);
      const added = allAudits(honoSqlite).slice(beforeAudit);
      assert.equal(added.length, 1, label);
      assert.equal(added[0].table_name, payload.table, label);
      assert.equal(added[0].operation, { POST: "CREATE", PATCH: "UPDATE", DELETE: "DELETE" }[method], label);
      assert.equal(added[0].actor_user_id, "u_root", label);
      assert.deepEqual(nonces(), beforeNonces, label);
      check(body, beforeQueue, beforeActive);
    }
    try {
      const catalogRow = id => ({ id, name: id, normalized_name: id, created_at: "1", updated_at: "1" });
      for (const cold of [true, false]) {
        const event = cold ? "a-ended" : "a-open";
        await crud("slots FK PATCH " + event, "PATCH", { table: "slots", primaryKey: { id: "slot-base" }, column: "event_id", value: event }, cold, 4,
          (_body, _queue) => {
            assert.equal(tableRows("slots").find(row => row.id === "slot-base").event_id, event);
          }, 0);
      }

      for (const cold of [true, false]) {
        const id = cold ? "s3-slot-cold" : "s3-slot-warm";
        await crud("slots FK POST " + id, "POST", {
          table: "slots", row: { id, event_id: "a-open", slot_label: id, status: "available" },
        }, cold, 4, () => {
          assert.equal(tableRows("slots").find(row => row.id === id).event_id, "a-open");
        }, 0);
      }

      // Both linked and unlinked video rows require the release lookup; the
      // genuine no-link receipt must not add an event target.
      for (const [id, video, linked] of [["vm-ov-0", "av-overflow", false], ["vm-1", "av-pending-1", true]]) {
        for (const cold of [true, false]) {
          const name = id + (cold ? "-cold" : "-warm");
          await crud("member PATCH " + name, "PATCH", { table: "video_members", primaryKey: { id }, column: "name", value: name }, cold, 4,
            (body, _queue, beforeActive) => {
              assert.equal(body.pendingPublicReflection, true);
              assert.equal(tableRows("video_members").find(row => row.id === id).name, name);
              assertMemberQueue(beforeActive, video, linked);
            }, 0);
        }
      }

      // Canonical member POST/PATCH/DELETE share the bounded tagged FK +
      // release lookup. PATCH/DELETE retain their full before-image read.
      for (const [video, linked] of [["av-overflow", false], ["av-pending-1", true]]) {
        for (const method of ["POST", "DELETE"]) {
          for (const cold of [true, false]) {
            const id = "s3-member-" + video + (cold ? "-cold" : "-warm");
            const payload = method === "POST"
              ? { table: "video_members", row: { id, video_id: video, name: id } }
              : { table: "video_members", primaryKey: { id } };
            await crud("member " + method + " " + id, method, payload, cold, 4,
              (body, _queue, beforeActive) => {
                assert.equal(body.pendingPublicReflection, true);
                assert.equal(tableRows("video_members").some(row => row.id === id), method === "POST");
                assertMemberQueue(beforeActive, video, linked);
              }, 0);
          }
        }
      }

      // A PATCH that changes video_id previously needed a separate FK read
      // and release read. The tagged CTE keeps that to one handler read while
      // preserving the before-image, after-image and Queue target semantics.
      for (const cold of [true, false]) {
        const targetVideo = cold ? "av-overflow" : "av-pending-1";
        await crud("member PATCH FK change " + targetVideo, "PATCH", {
          table: "video_members", primaryKey: { id: "vm-1" }, column: "video_id", value: targetVideo,
        }, cold, 4, (body, _queue, beforeActive) => {
          assert.equal(body.pendingPublicReflection, true);
          assert.equal(tableRows("video_members").find(row => row.id === "vm-1").video_id, targetVideo);
          assertQueueAdvanced(beforeActive, ["video:" + targetVideo, "users_index:global", "event_release:a-open"]);
        }, 0);
      }

      // Non-enqueue cases must run with existing active targets, otherwise a
      // spurious coalescing UPDATE could not be distinguished from no enqueue.
      assert.ok(activeQueue().has("video:av-pending-1"));
      assert.ok(activeQueue().has("event_release:a-open"));
      // Each cold request clears both schema caches. The immediately following
      // request to the same table measures the warm context with a new mutation.
      for (const cold of [true, false]) {
        const id = cold ? "s3-cold" : "s3-warm";
        await crud("catalog POST " + id, "POST", { table: "software_catalog", row: catalogRow(id) }, cold, 3,
          (body, queue) => {
            assert.equal(body.pendingPublicReflection, false);
            assert.ok(tableRows("software_catalog").some(row => row.id === id));
            assert.deepEqual(queueSnapshot(), queue);
          });
      }
      for (const cold of [true, false]) {
        const id = cold ? "s3-cold" : "s3-warm";
        // Cold misses combine live catalog metadata and the complete before-image in one bounded read.
        await crud("catalog PATCH " + id, "PATCH", { table: "software_catalog", primaryKey: { id }, column: "name", value: id + "-updated" }, cold, 4,
          (body, queue) => {
            assert.equal(body.pendingPublicReflection, false);
            assert.equal(tableRows("software_catalog").find(row => row.id === id).name, id + "-updated");
            assert.deepEqual(queueSnapshot(), queue);
          }, 0);
      }
      for (const cold of [true, false]) {
        const id = cold ? "s3-cold" : "s3-warm";
        // The cold catalog+snapshot CTE is also used for DELETE; warm cache still costs one before-image read.
        await crud("catalog DELETE " + id, "DELETE", { table: "software_catalog", primaryKey: { id } }, cold, 4,
          (body, queue) => {
            assert.equal(body.pendingPublicReflection, false);
            assert.ok(!tableRows("software_catalog").some(row => row.id === id));
            assert.deepEqual(queueSnapshot(), queue);
          }, 0);
      }

      async function importPair(label, input, cold, reads, counts, check, coldReadExtra = 1) {
        const beforeRows = tableRows(input.table);
        const beforeAudit = allAudits(honoSqlite).length;
        const beforeQueue = queueSnapshot();
        const beforeActive = activeQueue();
        const beforeNonces = nonces();
        const preview = await measure(label + " preview", "POST", "/import", { ...input, dryRun: true },
          { cold, reads: 3, writes: 1, batches: 0 });
        contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview);
        assert.equal(preview.rowCount, input.rows.length);
        assert.deepEqual(tableRows(input.table), beforeRows, label + " preview must not mutate rows");
        assert.equal(allAudits(honoSqlite).length, beforeAudit, label + " preview must not audit mutations");
        assert.deepEqual(queueSnapshot(), beforeQueue, label + " preview must not enqueue");
        const issued = nonces();
        assert.equal(issued.length, beforeNonces.length + 1);
        assert.equal(issued.at(-1).consumed_at, null);
        const nonce = issued.at(-1).nonce;
        const applied = await measure(label + " apply", "POST", "/import", { ...input, previewToken: preview.previewToken },
          { cold, reads, coldReadExtra });
        contracts.AdminSpreadsheetImportApplyResponseSchema.parse(applied);
        assert.deepEqual([applied.inserted, applied.updated, applied.skipped], counts, label);
        assert.deepEqual(applied.errors, [], label);
        const audits = allAudits(honoSqlite).slice(beforeAudit);
        assert.equal(audits.length, counts[0] + counts[1] + 1, label + " rows plus nonce audit");
        assert.ok(audits.every(row => row.actor_user_id === "u_root"), label);
        assert.equal(audits.filter(row => row.table_name === input.table).length, counts[0] + counts[1]);
        assert.equal(audits.filter(row => row.table_name === "spreadsheet_import_runs").length, 1);
        assert.equal(nonces().length, issued.length);
        assert.notEqual(nonces().find(row => row.nonce === nonce).consumed_at, null);
        check(applied, beforeQueue, beforeActive);
      }
      for (const cold of [true, false]) {
        const id = cold ? "s3-imp-cold" : "s3-imp-warm";
        const rows = [catalogRow(id + "-1"), catalogRow(id + "-2")];
        await importPair("catalog insert " + id, { table: "software_catalog", mode: "insert", rows }, cold, 3, [2, 0, 0],
          (body, queue) => {
            assert.equal(body.pendingPublicReflection, false);
            assert.ok(rows.every(row => tableRows("software_catalog").some(saved => saved.id === row.id)));
            assert.deepEqual(queueSnapshot(), queue);
          });
      }
      for (const cold of [true, false]) {
        const id = cold ? "s3-imp-cold" : "s3-imp-warm";
        const rows = [{ id: id + "-1", name: id + "-updated" }, catalogRow(id + "-3"), { id: id + "-2" }];
        await importPair("catalog mixed upsert " + id, { table: "software_catalog", mode: "upsert", rows }, cold, 4, [1, 1, 1],
          (body, queue) => {
            assert.equal(body.pendingPublicReflection, false);
            assert.equal(tableRows("software_catalog").find(row => row.id === id + "-1").name, id + "-updated");
            assert.ok(tableRows("software_catalog").some(row => row.id === id + "-3"));
            assert.deepEqual(queueSnapshot(), queue);
          }, 0);
      }
      for (const cold of [true, false]) {
        const suffix = cold ? "cold" : "warm";
        const existingId = "s3-announcements-" + suffix + "-existing";
        const unchangedId = "s3-announcements-" + suffix + "-unchanged";
        const newId = "s3-announcements-" + suffix + "-new";
        const existing = {
          id: existingId, title: "old title", body: "old body",
          severity: "info", target_audience: "all",
        };
        const unchanged = {
          id: unchangedId, title: "unchanged title", body: "unchanged body",
          severity: "info", target_audience: "all",
        };
        for (const db of [curSqlite, honoSqlite]) {
          insert(db, "announcements", existing);
          insert(db, "announcements", unchanged);
        }
        const rows = [
          {
            id: existingId, title: "updated title", body: "updated body",
            severity: "warning", target_audience: "admins",
          },
          {
            id: newId, title: "new title", body: "new body",
            severity: "info", target_audience: "all",
          },
          {
            id: unchangedId, title: "unchanged title", body: "unchanged body",
            severity: "info", target_audience: "all",
          },
        ];
        await importPair("announcements mixed upsert " + suffix, {
          table: "announcements", mode: "upsert", rows,
        }, cold, 4, [1, 2, 0], (body, queue) => {
          assert.equal(body.pendingPublicReflection, false);
          assert.equal(tableRows("announcements").find(row => row.id === existingId).title, "updated title");
          assert.ok(tableRows("announcements").some(row => row.id === newId));
          assert.equal(tableRows("announcements").find(row => row.id === unchangedId).title, "unchanged title");
          assert.deepEqual(queueSnapshot(), queue);
        }, 0);
      }

      for (const cold of [true, false]) {
        const suffix = cold ? "-import-cold" : "-import-warm";
        const rows = [
          { id: "vm-1", video_id: "av-pending-1", name: "linked" + suffix },
          { id: "vm-import-new" + suffix, video_id: "av-overflow", name: "unlinked" + suffix },
        ];
        // one combined snapshot + FK + release CTE read
        await importPair("member FK upsert " + suffix, { table: "video_members", mode: "upsert", rows }, cold, 4, [1, 1, 0],
          (body, _queue, beforeActive) => {
            assert.equal(body.pendingPublicReflection, true);
            for (const row of rows) assert.equal(tableRows("video_members").find(saved => saved.id === row.id).name, row.name);
            assertQueueAdvanced(beforeActive, ["video:av-pending-1", "video:av-overflow", "users_index:global", "event_release:a-open"]);
          });
      }
      assert.equal(reports.length, 40);
      assert.equal(reports.filter(row => row.cold).length, 20);
      assert.ok(reports.some(row => row.overS3), "#893 remains over budget");
    } finally {
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 U02: video_events composite-key signed Import UPSERT combines catalog, before-images, both FKs and release rows", async (t) => {
    resetAllCaches();
    // Count only spreadsheet-preview HMAC verification, not auth/session
    // crypto, and delegate to the real WebCrypto operation.
    let previewVerifications = 0;
    let previewPayloadDigests = 0;
    let previewSchemaDigests = 0;
    const originalDigest = globalThis.crypto.subtle.digest;
    t.mock.method(globalThis.crypto.subtle, "digest", function (algorithm, data) {
      // Count only the stable preview-binding payload and schema digests.
      // The route also hashes unrelated audit/rebuild data.
      try {
        const value = JSON.parse(new TextDecoder().decode(data));
        if (value?.table === "video_events") {
          if (value.mode === "upsert" && Array.isArray(value.rows)) previewPayloadDigests++;
          else if (Array.isArray(value.columns) && Array.isArray(value.primaryKeys)) previewSchemaDigests++;
        }
      } catch { /* unrelated non-JSON digest input */ }
      return originalDigest.call(this, algorithm, data);
    });
    const originalVerify = globalThis.crypto.subtle.verify;
    t.mock.method(globalThis.crypto.subtle, "verify", function (algorithm, key, signature, data) {
      if (new TextDecoder().decode(data).startsWith("flamenode/spreadsheet-import-preview/v1\0")) {
        previewVerifications++;
      }
      return originalVerify.call(this, algorithm, key, signature, data);
    });
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const originalPrepare = honoD1.prepare;
    const combinedSql = [];
    honoD1.prepare = (sql) => {
      if (sql.startsWith("WITH catalog AS (") && sql.includes('JOIN "video_events"') &&
          sql.includes('FROM "events"') && sql.includes("release_rows AS")) {
        combinedSql.push(sql);
      }
      return originalPrepare(sql);
    };
    try {
      const input = {
        table: "video_events",
        mode: "upsert",
        rows: [
          { video_id: "av-pending-1", event_id: "a-open" },
          { video_id: "av-pending-1", event_id: "a-ended" },
          { video_id: "av-pending-2", event_id: "a-open" },
        ],
      };
      const preview = await callHono("POST", "/import", { ...input, dryRun: true });
      assert.equal(preview.status, 200);
      contracts.AdminSpreadsheetImportDryRunResponseSchema.parse(preview.body);
      resetAllCaches();

      const beforeAudits = allAudits(honoSqlite);
      const beforeQueue = allQueueRows(honoSqlite);
      const beforeCold = { ...honoD1.stats };
      const beforeColdVerifications = previewVerifications;
      const beforeColdDigests = [previewPayloadDigests, previewSchemaDigests];
      honoD1.stats.maxBinds = 0;
      const applied = await callHono("POST", "/import", {
        ...input,
        previewToken: preview.body.previewToken,
      });
      assert.equal(previewVerifications - beforeColdVerifications, 1,
        "cold apply authenticates the signed envelope exactly once");
      assert.deepEqual([
        previewPayloadDigests - beforeColdDigests[0],
        previewSchemaDigests - beforeColdDigests[1],
      ], [1, 1], "cold apply computes payload and live schema exactly once each");
      assert.equal(applied.status, 200, applied.text);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(applied.body);
      assert.deepEqual(
        [applied.body.inserted, applied.body.updated, applied.body.skipped],
        [2, 0, 1],
      );
      assert.equal(honoD1.stats.reads - beforeCold.reads, 3,
        "three middleware reads plus one combined catalog/snapshot/two-FK/release read");
      assert.equal(honoD1.stats.batches, beforeCold.batches + 1);
      assert.ok(honoD1.stats.maxBinds > 0 && honoD1.stats.maxBinds <= 100);
      assert.equal(combinedSql.length, 1);
      assert.match(combinedSql[0], /JOIN "video_events"/);
      assert.match(combinedSql[0], /FROM "videos"/);
      assert.match(combinedSql[0], /FROM "events"/);
      assert.match(combinedSql[0], /LEFT JOIN "video_events"/);
      assert.deepEqual(
        honoSqlite.prepare("SELECT event_id FROM video_events WHERE video_id = ? ORDER BY event_id")
          .all("av-pending-1").map(row => row.event_id),
        ["a-ended", "a-open"],
      );
      assert.deepEqual(
        honoSqlite.prepare("SELECT event_id FROM video_events WHERE video_id = ? ORDER BY event_id")
          .all("av-pending-2").map(row => row.event_id),
        ["a-ended", "a-open"],
      );
      assert.equal(allAudits(honoSqlite).length, beforeAudits.length + 3,
        "one nonce-consumption audit plus two CREATE audits");
      const queuePairs = new Set(allQueueRows(honoSqlite).map(row => row.target_type + ":" + row.target_id));
      assert.ok(queuePairs.has("video:av-pending-1"));
      assert.ok(queuePairs.has("video:av-pending-2"));
      assert.ok(queuePairs.has("event_base:a-open"));
      assert.ok(queuePairs.has("event_release:a-open"));
      assert.ok(queuePairs.has("event_base:a-ended"));
      assert.ok(queuePairs.has("event_release:a-ended"));
      assert.ok(queuePairs.has("random_video_pool:global"));
      assert.ok(allQueueRows(honoSqlite).length > beforeQueue.length);

      const warmInput = {
        table: "video_events",
        mode: "upsert",
        rows: [{ video_id: "av-pending-2", event_id: "a-point" }],
      };
      const warmPreview = await callHono("POST", "/import", { ...warmInput, dryRun: true });
      assert.equal(warmPreview.status, 200);
      const beforeWarm = { ...honoD1.stats };
      const beforeWarmVerifications = previewVerifications;
      const beforeWarmDigests = [previewPayloadDigests, previewSchemaDigests];
      const warmApplied = await callHono("POST", "/import", {
        ...warmInput,
        previewToken: warmPreview.body.previewToken,
      });
      assert.equal(previewVerifications - beforeWarmVerifications, 1,
        "warm apply authenticates the signed envelope exactly once");
      assert.deepEqual([
        previewPayloadDigests - beforeWarmDigests[0],
        previewSchemaDigests - beforeWarmDigests[1],
      ], [1, 1], "warm apply computes payload and live schema exactly once each");
      assert.equal(warmApplied.status, 200, warmApplied.text);
      contracts.AdminSpreadsheetImportApplyResponseSchema.parse(warmApplied.body);
      assert.deepEqual(
        [warmApplied.body.inserted, warmApplied.body.updated, warmApplied.body.skipped],
        [1, 0, 0],
      );
      assert.equal(honoD1.stats.reads - beforeWarm.reads, 3,
        "warm video_events Import still uses one combined handler read");
      assert.equal(honoD1.stats.batches, beforeWarm.batches + 1);
      assert.equal(combinedSql.length, 2);
      assert.ok(honoSqlite.prepare(
        "SELECT event_id FROM video_events WHERE video_id = ? AND event_id = ?",
      ).get("av-pending-2", "a-point"));
    } finally {
      honoD1.prepare = originalPrepare;
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });

  test("MIG-0638 U02: video_events Import rejects either missing FK and malformed combined receipts before mutation", async () => {
    resetAllCaches();
    const { curSqlite, honoSqlite, honoD1, callHono } = createFixture();
    const originalPrepare = honoD1.prepare;
    let corruptReceipt = false;
    let corruptInjected = 0;
    honoD1.prepare = (sql) => {
      const statement = originalPrepare(sql);
      const isCombined = sql.startsWith("WITH catalog AS (") &&
        sql.includes('JOIN "video_events"') && sql.includes("release_rows AS");
      if (!corruptReceipt || !isCombined) return statement;
      return {
        ...statement,
        bind(...params) {
          const bound = statement.bind(...params);
          return {
            ...bound,
            async all() {
              corruptInjected += 1;
              const receipt = await bound.all();
              return {
                ...receipt,
                results: receipt.results.map((row) => {
                  const copy = { ...row };
                  delete copy["__mig0638$video_events$fk_event_values_json"];
                  return copy;
                }),
              };
            },
          };
        },
      };
    };
    const snapshot = () => ({
      links: honoSqlite.prepare("SELECT * FROM video_events ORDER BY video_id, event_id").all(),
      nonces: honoSqlite.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
      audits: allAudits(honoSqlite),
      queue: allQueueRows(honoSqlite),
    });
    try {
      for (const invalidRow of [
        { video_id: "missing-video", event_id: "a-open" },
        { video_id: "av-pending-1", event_id: "missing-event" },
      ]) {
        const body = { table: "video_events", mode: "upsert", rows: [invalidRow] };
        const preview = await callHono("POST", "/import", { ...body, dryRun: true });
        assert.equal(preview.status, 200);
        resetAllCaches();
        const before = snapshot();
        const writesBefore = honoD1.stats.writes;
        const batchesBefore = honoD1.stats.batches;
        const readsBefore = honoD1.stats.reads;
        const result = await callHono("POST", "/import", {
          ...body,
          previewToken: preview.body.previewToken,
        });
        assert.equal(result.status, 400);
        assert.deepEqual(result.body, { error: "foreign_key_violation" });
        assert.equal(honoD1.stats.reads - readsBefore, 3);
        assert.equal(honoD1.stats.writes, writesBefore);
        assert.equal(honoD1.stats.batches, batchesBefore);
        assert.deepEqual(snapshot(), before, "missing video or event FK must not consume nonce or mutate links/audit/Queue");
      }

      const malformedBody = {
        table: "video_events",
        mode: "upsert",
        rows: [{ video_id: "av-pending-1", event_id: "a-open" }],
      };
      const malformedPreview = await callHono("POST", "/import", { ...malformedBody, dryRun: true });
      assert.equal(malformedPreview.status, 200);
      resetAllCaches();
      const beforeMalformed = snapshot();
      const writesBeforeMalformed = honoD1.stats.writes;
      const batchesBeforeMalformed = honoD1.stats.batches;
      const readsBeforeMalformed = honoD1.stats.reads;
      corruptReceipt = true;
      let malformed;
      try {
        malformed = await callHono("POST", "/import", {
          ...malformedBody,
          previewToken: malformedPreview.body.previewToken,
        });
      } finally {
        corruptReceipt = false;
      }
      assert.equal(corruptInjected, 1);
      assert.equal(malformed.status, 500);
      assert.deepEqual(malformed.body, { error: "internal_error" });
      assert.equal(honoD1.stats.reads - readsBeforeMalformed, 3);
      assert.equal(honoD1.stats.writes, writesBeforeMalformed);
      assert.equal(honoD1.stats.batches, batchesBeforeMalformed);
      assert.deepEqual(snapshot(), beforeMalformed,
        "malformed FK receipt must fail before nonce/links/audit/Queue mutation");
    } finally {
      honoD1.prepare = originalPrepare;
      resetAllCaches();
      curSqlite.close();
      honoSqlite.close();
    }
  });


  test("MIG-0638 RH-008: live-binding preview TTL and CURRENT clock skew after async preflight", async () => {
    const cases = [
      { table: "software_catalog", rows: [{ id: "sw-base", name: "After preflight" }], updated: 1, inserted: 0, skipped: 0 },
      { table: "software_catalog", rows: [{ id: "sw-base" }], updated: 0, inserted: 0, skipped: 1 },
      { table: "video_chapters", rows: [{ id: "chapter-ttl", video_id: "av-pending-1", chapter_time: "12.5", chapter_label: "TTL", created_at: "101", updated_at: "101" }], updated: 0, inserted: 1, skipped: 0 },
    ];
    for (const scenario of cases) {
      for (const boundary of ["before-expiry", "at-expiry", "after-expiry", "at-issued", "before-issued", "skew-limit", "outside-skew"]) {
        const label = scenario.table + "/" + scenario.updated + "/" + scenario.inserted + "/" + boundary;
        resetAllCaches();
        const { curSqlite, honoSqlite, curD1, honoD1, callHono, callCurrent } = createFixture();
        const originalNow = Date.now;
        const originalPrepare = honoD1.prepare;
        try {
          const body = { table: scenario.table, mode: "upsert", rows: scenario.rows };
          const preview = await callHono("POST", "/import", { ...body, dryRun: true });
          assert.equal(preview.status, 200);
          const nonce = honoSqlite.prepare(
            "SELECT nonce, created_at, expires_at FROM spreadsheet_import_runs ORDER BY rowid DESC LIMIT 1",
          ).get();
          const targetSeconds = boundary === "at-issued" ? nonce.created_at
            : boundary === "before-issued" ? nonce.created_at - 1
            : boundary === "skew-limit" ? nonce.created_at - 30
            : boundary === "outside-skew" ? nonce.created_at - 31
            : nonce.expires_at + (boundary === "before-expiry" ? -1 : boundary === "after-expiry" ? 1 : 0);
          let clockMs = (nonce.created_at + 1) * 1000;
          Date.now = () => clockMs;
          let preflights = 0;
          honoD1.prepare = (sql) => {
            const statement = originalPrepare(sql);
            const combined = sql.startsWith("WITH catalog AS (") &&
              (scenario.table === "software_catalog"
                ? sql.includes('SELECT * FROM "software_catalog"')
                : sql.includes('JOIN "video_chapters"'));
            if (!combined) return statement;
            return {
              ...statement,
              bind(...params) {
                const bound = statement.bind(...params);
                return {
                  ...bound,
                  async all() {
                    const receipt = await bound.all();
                    preflights++;
                    clockMs = targetSeconds * 1000;
                    return receipt;
                  },
                };
              },
            };
          };
          const snapshot = (db = honoSqlite) => ({
            rows: db.prepare('SELECT * FROM "' + scenario.table + '" ORDER BY id').all(),
            nonces: db.prepare("SELECT * FROM spreadsheet_import_runs ORDER BY nonce").all(),
            audits: allAudits(db),
            queue: allQueueRows(db),
          });
          resetAllCaches();
          const before = snapshot();
          const stats = { ...honoD1.stats };
          const result = await callHono("POST", "/import", { ...body, previewToken: preview.body.previewToken });
          assert.equal(preflights, 1, label);
          assert.match(result.headers.get("cache-control"), /private.*no-store/);
          assert.equal(honoD1.stats.reads - stats.reads, 3, "no additional D1 reads; known S3 overrun remains");
          const saved = honoSqlite.prepare("SELECT consumed_at FROM spreadsheet_import_runs WHERE nonce = ?").get(nonce.nonce);
          if (boundary === "at-expiry" || boundary === "after-expiry" || boundary === "outside-skew") {
            assert.equal(result.status, 409, label);
            assert.deepEqual(result.body, { error: "preview_required" });
            assert.equal(saved.consumed_at, null);
            assert.equal(honoD1.stats.writes, stats.writes);
            assert.equal(honoD1.stats.batches, stats.batches);
            assert.deepEqual(snapshot(), before, "expired or outside-skew token cannot mutate any state");
          } else if (boundary === "before-issued" || boundary === "skew-limit") {
            // Authentication allows this clock skew, but the canonical nonce
            // table CHECK rejects persistence. Keep CURRENT's failed batch,
            // rather than treating a verified signature as a committed nonce.
            assert.equal(result.status, 500, label + " " + result.text);
            assert.deepEqual(result.body, { error: "internal_error" });
            assert.equal(saved.consumed_at, null);
            assert.equal(honoD1.stats.writes, stats.writes);
            assert.equal(honoD1.stats.batches, stats.batches + 1);
            assert.deepEqual(snapshot(), before, label + ": atomic rollback");

            // Compare the real CURRENT route at the same verification and
            // consumption time, with its own signed nonce and database.
            clockMs = nonce.created_at * 1000;
            resetAllCaches();
            const currentPreview = await callCurrent(currentImportRoute, "POST", "/import", { ...body, dryRun: true });
            assert.equal(currentPreview.status, 200, label + " CURRENT preview");
            const beforeCurrent = snapshot(curSqlite);
            assert.equal(beforeCurrent.nonces.at(-1).created_at, nonce.created_at);
            const currentBatches = curD1.stats.batches;
            clockMs = targetSeconds * 1000;
            const current = await callCurrent(currentImportRoute, "POST", "/import", {
              ...body, previewToken: currentPreview.body.previewToken,
            });
            assert.equal(current.status, result.status, label + " CURRENT status");
            assert.equal(curD1.stats.batches, currentBatches + 1);
            assert.deepEqual(snapshot(curSqlite), beforeCurrent, label + ": CURRENT rollback");

            // Both original tokens remain unconsumed. Retry without the
            // injected clock jump, at the exact issuance boundary.
            honoD1.prepare = originalPrepare;
            clockMs = nonce.created_at * 1000;
            resetAllCaches();
            const retried = await callHono("POST", "/import", { ...body, previewToken: preview.body.previewToken });
            const retriedCurrent = await callCurrent(currentImportRoute, "POST", "/import", {
              ...body, previewToken: currentPreview.body.previewToken,
            });
            assert.equal(retried.status, 200, label + " Hono retry " + retried.text);
            assert.equal(retriedCurrent.status, 200, label + " CURRENT retry");
            for (const retry of [retried, retriedCurrent]) {
              assert.deepEqual([retry.body.updated, retry.body.inserted, retry.body.skipped],
                [scenario.updated, scenario.inserted, scenario.skipped], label);
            }
            assert.equal(honoD1.stats.batches, stats.batches + 2);
            assert.equal(curD1.stats.batches, currentBatches + 2);
            assert.equal(honoSqlite.prepare("SELECT consumed_at FROM spreadsheet_import_runs WHERE nonce = ?").get(nonce.nonce).consumed_at, nonce.created_at);
            assert.equal(snapshot(curSqlite).nonces.at(-1).consumed_at, nonce.created_at);
            assert.equal(allAudits(honoSqlite).length - before.audits.length, 1 + scenario.updated + scenario.inserted);
            assert.equal(allAudits(curSqlite).length - beforeCurrent.audits.length, 1 + scenario.updated + scenario.inserted);
          } else {
            assert.equal(result.status, 200, label + " " + JSON.stringify(result.body));
            contracts.AdminSpreadsheetImportApplyResponseSchema.parse(result.body);
            assert.deepEqual([result.body.updated, result.body.inserted, result.body.skipped],
              [scenario.updated, scenario.inserted, scenario.skipped]);
            assert.equal(saved.consumed_at, targetSeconds);
            assert.equal(honoD1.stats.batches - stats.batches, 1);
            assert.equal(allAudits(honoSqlite).length - before.audits.length, 1 + scenario.updated + scenario.inserted);
          }
        } finally {
          Date.now = originalNow;
          honoD1.prepare = originalPrepare;
          resetAllCaches();
          curSqlite.close();
          honoSqlite.close();
        }
      }
    }
  });

}
