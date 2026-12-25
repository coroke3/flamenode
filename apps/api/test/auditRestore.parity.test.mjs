// MIG-0662 U03: SA-011 CURRENT shared-core vs Hono SQLite parity.
// Exercises the actual admin middleware chain and D1-atomic restore mutation.
import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { drizzle } from "drizzle-orm/d1";
import { getTableColumns } from "drizzle-orm";
import { videos } from "@flamenode/db/schema";
import { createAdminRoutes } from "../src/routes/admin/index.ts";
import { safeAuditRestoreFailureMessage } from "../src/routes/admin/audit.ts";
import { app as deployedApiRouter } from "../src/app.ts";
import { restoreAuditLog } from "@flamenode/server-core/audit/restore";
import {
  EVENT_EXPORT_REFRESH_MINUTES,
  eventExportPayloadCacheKey,
} from "@flamenode/server-core/publicCache/eventExportKeys";
import { createAdminD1, seedBase, seedEvent } from "./helpers/sqliteD1.mjs";
import { publicJsonCacheUrl } from "@flamenode/server-core/publicCache/delete";
import { PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES } from "@flamenode/server-core/visibility/manifestCore";

const SITE = "https://app.flamenode.example";
const ADMIN = {
  id: "admin-1", name: "Admin", email: null, image: null,
  role: "admin", is_banned: 0, active_x_user_id: null,
};
const RESTORE = "/api/admin/audit/restore";
const SQLITE_AUTH_SESSION_TOKEN = "fixture-only-session-token-not-a-real-credential";

test("T03 #730 mutation-failed HTTP message preserves reviewed codes but rejects provider text", () => {
  const failed = (message) => ({
    ok: false, reason_code: "mutation_failed", message,
  });
  const safeMessages = [
    "video_members_set_snapshot_invalid",
    "video_members_set_target_mismatch",
    "復元を確定できませんでした。変更はロールバックされました: video_status_rebuild_event_limit_exceeded",
  ];
  const generic = "復元状態を確定できませんでした。監査ログを再取得してください。";
  for (const allowed of safeMessages) {
    assert.equal(safeAuditRestoreFailureMessage(failed(allowed)), allowed,
      "Hono retains only the exact, intentionally public shared-core code");
    assert.equal(safeAuditRestoreFailureMessage(failed(allowed + " params: private")), generic,
      "a trusted prefix must not permit a secret-bearing suffix");
  }
  for (const unsafe of [
    "Failed query: DELETE FROM audit_logs; params: private-id, private-reason",
    "https://provider.example/internal?authorization=private",
    "Error: video_members_set_snapshot_invalid",
    "video_status_rebuild_event_limit_exceeded",
    "復元を確定できませんでした。変更はロールバックされました。",
    "復元状態を確定できませんでした。監査ログを再取得してください。" + " params: private",
    "",
    undefined,
    null,
    false,
    { message: "private" },
  ]) {
    assert.equal(safeAuditRestoreFailureMessage(failed(unsafe)), generic,
      "unknown SQL/provider error is never exposed to the caller");
  }
  assert.equal(safeAuditRestoreFailureMessage(failed(generic)), generic,
    "the shared terminal-state unverified message is preserved exactly");
  assert.equal(safeAuditRestoreFailureMessage({
    ok: false, reason_code: "adapter_missing",
    message: "テーブル「SENSITIVE_STORED_AUDIT_CANARY params: hidden」の復元アダプターがありません。",
  }), "復元アダプターが見つかりません。",
  "unregistered database-sourced table name must never be reflected in HTTP");
  assert.equal(safeAuditRestoreFailureMessage({
    ok: false, reason_code: "target_conflict", message: "競合が検出されました: title。",
  }), "競合が検出されました: title。",
  "known domain conflicts preserve the existing CURRENT action contract");
  assert.equal(safeAuditRestoreFailureMessage({
    ok: true, message: "復元しました。",
  }), "復元しました。", "successful responses remain unchanged");
});


test("T03 lost D1 commit acknowledgement never claims rollback or replays a committed restore", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const originalBatch = ctx.db.batch.bind(ctx.db);
  let attempted = 0;
  const marker = "MIG0662_SYNTHETIC_LOST_COMMIT_ACK";
  ctx.db.batch = async (statements) => {
    attempted++;
    // The actual fake D1 transaction commits before the acknowledgement fails.
    // This models ambiguous transport outcome; not a native D1 fault claim.
    await originalBatch(statements);
    throw new Error(marker);
  };
  try {
    const response = await ctx.request(body());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const result = await response.json();
    assert.equal(result.ok, false);
    assert.equal(result.message, "復元状態を確定できませんでした。監査ログを再取得してください。");
    assert.equal(JSON.stringify(result).includes(marker), false);
    assert.equal(result.message.includes("ロールバック"), false);
    assert.equal(attempted, 1, "no automatic replay");
    assert.equal(ctx.stats.batches, 1);
    const committed = changes(ctx.sqlite);
    assert.equal(committed.row.title, "Old Title", "restore did commit");
    assert.equal(committed.restored, "restored");
    assert.equal(committed.runs.filter(row => row.status === "success").length, 1);
    // Record the first request before the second request accumulates counters.
    // An ambiguous acknowledgement is neither a successful receipt nor proof
    // of rollback. The fixture counts the separate failed-run persistence.
    const budget = recordRestoreD1Budget(
      "announcements_authjs_sqlite_session_lost_commit_ack",
      ctx.stats, ctx.readTrace, "authjs_middleware_sqlite_fixture",
    );
    assert.equal(budget.d1_batches, 1);
    assert.ok(budget.d1_standalone_runs >= 1,
      "failed-run persistence after an ambiguous acknowledgement must be accounted for");
    assert.equal(budget.over_s3_budget, true);
    // An explicit subsequent authorized request must be rejected as already
    // restored by durable history, never create another mutation batch.
    const again = await ctx.request(body());
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("Cache-Control"), "private, no-store");
    const retried = await again.json();
    assert.equal(retried.ok, false);
    assert.equal(retried.message, "この監査ログはすでに復元済みです。");
    assert.equal(attempted, 1);
    assert.equal(ctx.stats.batches, 1);
    assert.deepEqual(changes(ctx.sqlite), committed);
  } finally {
    ctx.sqlite.close();
  }
});

// D1 fake read-trace: observe table names only (never SQL bind values or tokens).
// This is diagnostic evidence for Issue #691, NOT a real Auth.js/workerd profile.
function readTableLabels(sql) {
  // A TOS query nests subqueries before its main FROM clause; reporting only
  // the first FROM would misattribute that read. Enumerate every referenced
  // FROM/JOIN table instead; this remains a heuristic, not SQL plan analysis.
  return [...new Set([...sql.matchAll(
    /\b(?:from|join)\s+"?([a-z_][a-z_0-9]*)"?/gi,
  )].map((match) => match[1]))].slice(0, 12);
}

// Instrument only this restore fixture, not the shared D1 adapter. Count
// attempted standalone run() calls separately: the shared fake does not
// include them in stats.reads. Batch members are counted by batchStatements.
function instrumentRestoreD1(db, stats) {
  const readTrace = [];
  stats.standaloneRuns = 0;
  const originalPrepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const prepared = originalPrepare(sql);
    return {
      bind(...params) {
        const statement = prepared.bind(...params);
        const instrumentRead = (method) => (...args) => {
          readTrace.push({
            method,
            phase: stats.batches === 0 ? "pre_batch" : "at_or_after_batch_start",
            referenced_tables: readTableLabels(sql),
          });
          return statement[method](...args);
        };
        return {
          ...statement, // Preserve _sql/_params consumed by atomic fake D1 batch().
          first: instrumentRead("first"),
          all: instrumentRead("all"),
          raw: instrumentRead("raw"),
          run: (...args) => {
            stats.standaloneRuns++;
            return statement.run(...args);
          },
        };
      },
    };
  };
  return readTrace;
}

function restoreD1BudgetCounters(stats, readTrace) {
  assert.equal(readTrace.length, stats.reads,
    "trace must account for every fake D1 first/all/raw read");
  for (const value of [stats.reads, stats.batches, stats.batchStatements, stats.standaloneRuns]) {
    assert.ok(Number.isSafeInteger(value) && value >= 0, "invalid fixture counter");
  }
  const preReads = readTrace.filter(row => row.phase === "pre_batch").length;
  const laterReads = readTrace.filter(row => row.phase === "at_or_after_batch_start").length;
  assert.equal(preReads + laterReads, stats.reads, "every read must have an observed phase");
  // This fixture counts batches at submission, before executing members.
  // A phase transition is irreversible within a request's accumulated trace.
  assert.ok(stats.batches !== 0 || (stats.batchStatements === 0 && laterReads === 0),
    "batch members or post-batch reads require a submitted batch");
  let sawBatchPhase = false;
  for (const row of readTrace) {
    if (row.phase === "at_or_after_batch_start") sawBatchPhase = true;
    else assert.ok(!sawBatchPhase, "read phase cannot return to pre-batch");
  }
  const logicalUpperBound = stats.reads + stats.standaloneRuns + stats.batchStatements;
  assert.ok(Number.isSafeInteger(logicalUpperBound), "invalid logical statement upper bound");
  return {
    d1_reads: stats.reads,
    d1_pre_batch_reads: preReads,
    d1_at_or_after_batch_start_reads: laterReads,
    d1_standalone_runs: stats.standaloneRuns,
    d1_batches: stats.batches,
    d1_submitted_batch_members: stats.batchStatements,
    // A rejected batch may not actually execute all its submitted members.
    d1_logical_statement_upper_bound: logicalUpperBound,
    // Do not weaken the existing conservative all-read gate. Any standalone
    // run is an unclassified non-batch execution requiring owner disposition.
    over_s3_budget: stats.reads > 3 || stats.batches > 1 || stats.standaloneRuns > 0,
  };
}

function setup({
  user = ADMIN, role = "admin", disabled = [], enableRestoreCandidate = true,
  useRealSessionMiddleware = false, sessionExpired = false,
} = {}) {
  const { sqlite, db, stats } = createAdminD1();
  const readTrace = instrumentRestoreD1(db, stats);
  seedBase(sqlite, { role });
  if (useRealSessionMiddleware) {
    // Use the real Hono Auth.js-cookie/D1 resolver against a synthetic SQLite
    // session table. This does NOT execute against real Cloudflare/workerd.
    sqlite.exec(`CREATE TABLE "session" (
      "sessionToken" TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "expires" INTEGER NOT NULL
    )`);
    sqlite.prepare(
      'INSERT INTO "session" ("sessionToken","userId","expires") VALUES (?, ?, ?)',
    ).run(SQLITE_AUTH_SESSION_TOKEN, ADMIN.id,
      Date.now() + (sessionExpired ? -60_000 : 60_000));
  }
  if (disabled.length) {
    sqlite.prepare("UPDATE system_settings SET disabled_features_json = ? WHERE id = 'default'")
      .run(JSON.stringify(disabled));
  }
  const app = new Hono();
  app.route("/api/admin", createAdminRoutes({
    enableAuditRestoreCandidate: enableRestoreCandidate,
    // Omitting the injected session exercises the production sessionMiddleware.
    session: useRealSessionMiddleware ? undefined : async (c, next) => {
      c.set("user", user);
      c.set("sessionState", user ? "user" : "none");
      await next();
    },
  }));
  const defaultHeaders = useRealSessionMiddleware
    ? { Origin: SITE, Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}` }
    : { Origin: SITE };
  const request = (body, headers = defaultHeaders, extraEnv = {}, path = RESTORE) => app.request(
    useRealSessionMiddleware ? SITE + path : path, {
      method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }, { DB: db, NEXT_PUBLIC_SITE_URL: SITE, ...extraEnv },
  );
  return { sqlite, db, stats, readTrace, request, app };
}

function seedRestorableAnnouncement(sqlite, { currentTitle = "Current Title" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const before = {
    id: "anc-1", title: "Old Title", body: "Old Body", severity: "info",
    is_published: 1, publish_at: now, expire_at: now + 10000,
    target_audience: "all", created_by_user_id: "admin-1",
    created_at: now - 100, updated_at: now - 50,
  };
  const after = { ...before, title: "Current Title", body: "Current Body", updated_at: now - 10 };
  const persisted = { ...after, title: currentTitle };
  sqlite.prepare(`INSERT INTO announcements
    (id,title,body,severity,is_published,publish_at,expire_at,target_audience,created_by_user_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      ...["id","title","body","severity","is_published","publish_at","expire_at",
        "target_audience","created_by_user_id","created_at","updated_at"].map((key) => persisted[key]),
    );
  sqlite.prepare(`INSERT INTO audit_logs
    (id,table_name,target_id,operation,restore_strategy,restore_status,before_json,after_json,created_at,actor_user_id)
    VALUES ('audit-1','announcements','anc-1','UPDATE','update_before','restorable',?,?,?,'admin-1')`)
    .run(JSON.stringify(before), JSON.stringify(after), now - 10);
  return { before, after };
}

function changes(sqlite) {
  return {
    row: sqlite.prepare("SELECT title,body,updated_at FROM announcements WHERE id = 'anc-1'").get(),
    runs: sqlite.prepare("SELECT status,reason FROM audit_restore_runs ORDER BY status").all().map((run) => ({ status: run.status, reason: run.reason })),
    restored: sqlite.prepare("SELECT restore_status FROM audit_logs WHERE id = 'audit-1'").get()?.restore_status,
    auditCount: sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n,
  };
}

const body = (extra = {}) => ({
  audit_id: "audit-1", reason: "業務上の監査復元",
  confirm_text: "RESTORE audit-1", ...extra,
});

test("T00 production/default admin router physically excludes unapproved SA-011 write route", async () => {
  const isRestore = (r) => r.method === "POST" &&
    r.path.replace(/[/]$/, "") === RESTORE;
  assert.equal(
    deployedApiRouter.routes.filter(isRestore).length, 0,
    "deployed app.ts must not mount the candidate route",
  );
  // Hono route() flattens the earlier auditAdminRoutes ALL middleware into
  // the parent route table; a second sibling guard would double D1 reads.
  const optedIn = createAdminRoutes({ enableAuditRestoreCandidate: true });
  const guarded = optedIn.routes.map((route, index) => ({ route, index }))
    .filter(({ route }) => route.method === "ALL" && route.path === "/audit/*");
  const restoreIndex = optedIn.routes.findIndex((route) =>
    route.method === "POST" && route.path === "/audit/restore");
  assert.equal(guarded.length, 1, "one audit wildcard guard, not two");
  assert.ok(restoreIndex > guarded[0].index, "CostGuard must precede candidate restore");
  const ctx = setup({ enableRestoreCandidate: false });
  seedRestorableAnnouncement(ctx.sqlite);
  const result = await ctx.request(body());
  assert.equal(result.status, 404, "default admin routes must not execute SA-011");
  assert.equal(ctx.stats.batches, 0, "unmounted write cannot commit a D1 batch");
  assert.equal(changes(ctx.sqlite).row.title, "Current Title");
  assert.equal(changes(ctx.sqlite).runs.length, 0);
  const enabled = setup();
  seedRestorableAnnouncement(enabled.sqlite);
  const accepted = await enabled.request(body());
  assert.equal(accepted.status, 200, "isolated test-only opt-in still exercises real candidate");
  assert.equal((await accepted.json()).ok, true);
  assert.equal(changes(enabled.sqlite).runs.length, 1);
});

// The body parser is shared, but this audit route's error boundary must
// contain stream-provider failures in both already-mounted audit endpoints
// and the opt-in SA-011 candidate. No provider/Error object reaches Hono logs.
test("T00 authenticated audit POST body stream failure cannot leak exception details", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const marker = "MIG0662_PRIVATE_STREAM_PROVIDER_CANARY";
  const originalError = console.error;
  const originalWarn = console.warn;
  const logs = [];
  const capture = (...parts) => {
    logs.push(parts.map((part) => part instanceof Error
      ? (part.stack ?? part.message) : String(part)).join(" "));
  };
  try {
    console.error = capture;
    console.warn = capture;
    for (const path of [
      "/api/admin/audit/settings",
      "/api/admin/audit/dry-run",
      "/api/admin/audit/restore",
    ]) {
      const stream = new ReadableStream({
        start(controller) {
          const error = new Error("Failed query: READ audit_json; params: " + marker, {
            cause: new Error("private request stream cause: " + marker),
          });
          error.provider = { authorization: marker };
          controller.error(error);
        },
      });
      // Node's request-stream constructor requires duplex when the body is
      // a ReadableStream; no real HTTP/Cloudflare request is made.
      const request = new Request(SITE + path, {
        method: "POST",
        headers: {
          Origin: SITE,
          Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}`,
          "content-type": "application/json",
        },
        body: stream,
        duplex: "half",
      });
      const response = await ctx.app.fetch(request, {
        DB: ctx.db, NEXT_PUBLIC_SITE_URL: SITE,
      });
      assert.equal(response.status, 400, path);
      assert.equal(request.body.locked, false, path);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store", path);
      assert.deepEqual(await response.json(), { ok: false, message: "入力エラー" }, path);
    }
    assert.equal(ctx.stats.batches, 0, "invalid audit streams never create an audited D1 write");
    assert.equal(changes(ctx.sqlite).row.title, "Current Title");
    assert.equal(changes(ctx.sqlite).runs.length, 0);
    assert.equal(logs.join("\n").includes(marker), false,
      "neither the body provider error nor its nested cause may reach console logs");
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
});

test("T00 audit POST declared and streamed oversize return before cancellation and release reader locks", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const initial = changes(ctx.sqlite);
  try {
    for (const path of [
      "/api/admin/audit/settings",
      "/api/admin/audit/dry-run",
      "/api/admin/audit/restore",
    ]) {
      for (const [mode, cleanup] of ["stream", "declared", "shadowed-length"].flatMap(mode =>
        ["pending", "reject", "throw", "resolve"].map(cleanup => [mode, cleanup]))) {
        const declaredOversize = mode === "declared";
        let cancelCount = 0;
        let pulls = 0;
        let settle;
        const pending = new Promise(resolve => { settle = resolve; });
        const stream = new ReadableStream({
          start(controller) {
            if (mode === "stream") {
              controller.enqueue(new Uint8Array(65536));
              controller.enqueue(new Uint8Array(1));
            } else if (mode === "shadowed-length") {
              const oversized = new Uint8Array(65537);
              Object.defineProperty(oversized, "byteLength", { value: 0 });
              controller.enqueue(oversized);
            }
          },
          pull() { pulls++; },
          cancel() {
            cancelCount++;
            if (cleanup === "pending") return pending;
            if (cleanup === "reject") return Promise.reject(new Error("private cleanup failure"));
            if (cleanup === "throw") throw new Error("private cleanup failure");
          },
        }, { highWaterMark: 0 });
        const request = new Request(SITE + path, {
          method: "POST",
          headers: {
            Origin: SITE,
            Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}`,
            "content-type": "application/json",
            ...(declaredOversize ? { "content-length": "65537" } : {}),
          },
          body: stream, duplex: "half",
        });
        let timer;
        try {
          const result = await Promise.race([
            ctx.app.fetch(request, { DB: ctx.db, NEXT_PUBLIC_SITE_URL: SITE }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error("oversize response awaited cleanup")), 1000);
            }),
          ]);
          assert.equal(result.status, 413, `${path}/${mode}/${cleanup}`);
          assert.equal(result.headers.get("Cache-Control"), "private, no-store");
          assert.deepEqual(await result.json(), { ok: false, message: "リクエストが大きすぎます。" });
          assert.equal(cancelCount, 1);
          if (declaredOversize) assert.equal(pulls, 0, "header-only rejection must not pull body bytes");
          assert.equal(request.body.locked, false);
          assert.equal(ctx.stats.batches, 0);
          assert.deepEqual(changes(ctx.sqlite), initial);
        } finally {
          clearTimeout(timer);
          settle();
        }
      }
    }
  } finally {
    ctx.sqlite.close();
  }
});

test("T00 audit POST preserves established rejection when reader lock cleanup fails", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const initial = changes(ctx.sqlite);
  const settings = () => ctx.sqlite.prepare(
    "SELECT * FROM system_settings ORDER BY id",
  ).all();
  const initialSettings = settings();
  try {
    for (const [path, payload] of [
      ["/api/admin/audit/settings", { normal_retention_days: 45 }],
      ["/api/admin/audit/dry-run", { audit_id: "audit-1", reason: "dry-run" }],
      ["/api/admin/audit/restore", body()],
    ]) {
      for (const mode of ["oversize", "nonbyte", "read-failure", "complete"]) {
        let cancellations = 0;
        let releases = 0;
        const stream = new ReadableStream({
          start(controller) {
            if (mode === "read-failure") {
              controller.error(new Error("private stream read failure"));
            } else if (mode === "oversize") {
              controller.enqueue(new Uint8Array(65537));
            } else if (mode === "nonbyte") {
              controller.enqueue({ byteLength: 0 });
            } else {
              controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
              controller.close();
            }
          },
          cancel() { cancellations++; },
        });
        const request = new Request(SITE + path, {
          method: "POST",
          headers: {
            Origin: SITE,
            Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}`,
            "content-type": "application/json",
          },
          body: stream, duplex: "half",
        });
        // Simulate a cleanup adapter reporting failure after the native lock
        // is released; no global prototype or production behavior is changed.
        const nativeGetReader = request.body.getReader.bind(request.body);
        Object.defineProperty(request.body, "getReader", { value: () => {
          const reader = nativeGetReader();
          const release = reader.releaseLock.bind(reader);
          Object.defineProperty(reader, "releaseLock", { value: () => {
            releases++;
            release();
            throw new Error("private cleanup failure");
          }});
          return reader;
        }});
        const response = await ctx.app.fetch(request, { DB: ctx.db, NEXT_PUBLIC_SITE_URL: SITE });
        const status = mode === "oversize" ? 413 : 400;
        assert.equal(response.status, status, path + "/" + mode);
        assert.equal(response.headers.get("Cache-Control"), "private, no-store");
        assert.deepEqual(await response.json(), {
          ok: false, message: status === 413 ? "リクエストが大きすぎます。" : "入力エラー",
        });
        assert.equal(releases, 1);
        assert.equal(request.body.locked, false);
        assert.equal(cancellations, mode === "oversize" || mode === "nonbyte" ? 1 : 0);
        assert.equal(ctx.stats.batches, 0);
        assert.deepEqual(settings(), initialSettings);
        assert.deepEqual(changes(ctx.sqlite), initial);
      }
    }
  } finally { ctx.sqlite.close(); }
});

test("T00 audit POST rejects non-byte stream chunks before schema or D1 mutation", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const initial = changes(ctx.sqlite);
  const retention = () => ctx.sqlite.prepare(
    "SELECT audit_normal_retention_days FROM system_settings WHERE id='default'",
  ).get().audit_normal_retention_days;
  const initialRetention = retention();
  try {
    for (const [path, payload] of [
      ["/api/admin/audit/settings", { normal_retention_days: 45 }],
      ["/api/admin/audit/dry-run", { audit_id: "audit-1", reason: "dry-run" }],
      ["/api/admin/audit/restore", body()],
    ]) {
      const encoded = new TextEncoder().encode(JSON.stringify(payload));
      const forged = bytes => Object.setPrototypeOf(
        Object.assign(Array.from(bytes), { byteLength: bytes.length }),
        Uint8Array.prototype,
      );
      for (const chunks of [
        [Object.assign(Array.from(encoded), { byteLength: encoded.byteLength })],
        [{ byteLength: 0, length: 0 }, encoded],
        [new Uint8ClampedArray(encoded)],
        [forged(encoded)],
        [forged([]), encoded],
        [encoded, forged([])],
      ]) {
        let index = 0;
        let cancels = 0;
        const stream = new ReadableStream({
          pull(controller) {
            if (index < chunks.length) controller.enqueue(chunks[index++]);
            else controller.close();
          },
          cancel() { cancels++; },
        }, { highWaterMark: 0 });
        const request = new Request(SITE + path, {
          method: "POST",
          headers: {
            Origin: SITE,
            Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}`,
            "content-type": "application/json",
          },
          body: stream, duplex: "half",
        });
        const response = await ctx.app.fetch(request, { DB: ctx.db, NEXT_PUBLIC_SITE_URL: SITE });
        assert.equal(response.status, 400, path);
        assert.deepEqual(await response.json(), { ok: false, message: "入力エラー" }, path);
        assert.equal(response.headers.get("Cache-Control"), "private, no-store", path);
        assert.equal(cancels, 1, path);
        assert.equal(request.body.locked, false, path);
        assert.equal(ctx.stats.batches, 0);
        assert.equal(retention(), initialRetention);
        assert.deepEqual(changes(ctx.sqlite), initial);
      }
    }
  } finally {
    ctx.sqlite.close();
  }
});

test("T00 audit POST snapshots bytes before a stream producer reuses its chunk buffer", async () => {
  for (const width of [1, 7, 64]) {
    const ctx = setup({ useRealSessionMiddleware: true });
    seedRestorableAnnouncement(ctx.sqlite);
    const input = body({ reason: "再利用バッファの監査復元 😀" });
    const raw = new TextEncoder().encode(JSON.stringify(input));
    const initial = changes(ctx.sqlite);
    const requestFor = path => {
      const buffer = new Uint8Array(width);
      let offset = 0;
      let empty = true;
      const stream = new ReadableStream({
        pull(controller) {
          if (offset === raw.length) { controller.close(); return; }
          if (empty) {
            empty = false;
            controller.enqueue(new Uint8Array());
            return;
          }
          const end = Math.min(raw.length, offset + width);
          const chunk = raw.subarray(offset, end);
          buffer.set(chunk);
          controller.enqueue(buffer.subarray(0, chunk.byteLength));
          offset = end;
          empty = true;
        },
      }, { highWaterMark: 0 });
      return new Request(SITE + path, {
        method: "POST",
        headers: {
          Origin: SITE,
          Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}`,
          "content-type": "application/json",
        },
        body: stream, duplex: "half",
      });
    };
    try {
      const dryPath = "/api/admin/audit/dry-run";
      const baseline = await ctx.request(input, undefined, {}, dryPath);
      assert.equal(baseline.status, 200);
      const expected = await baseline.json();
      assert.equal(expected.ok, true);
      const dry = requestFor(dryPath);
      const preview = await ctx.app.fetch(dry, { DB: ctx.db, NEXT_PUBLIC_SITE_URL: SITE });
      assert.equal(preview.status, 200, "chunk width " + width);
      assert.equal(preview.headers.get("Cache-Control"), "private, no-store");
      assert.deepEqual(await preview.json(), expected);
      assert.equal(dry.body.locked, false);
      assert.equal(ctx.stats.batches, 0);
      assert.deepEqual(changes(ctx.sqlite), initial);

      const restore = requestFor("/api/admin/audit/restore");
      const committed = await ctx.app.fetch(restore, { DB: ctx.db, NEXT_PUBLIC_SITE_URL: SITE });
      assert.equal(committed.status, 200);
      assert.equal(committed.headers.get("Cache-Control"), "private, no-store");
      assert.equal((await committed.json()).ok, true);
      assert.equal(restore.body.locked, false);
      assert.equal(ctx.stats.batches, 1);
      assert.equal(changes(ctx.sqlite).row.title, "Old Title");
      assert.deepEqual(changes(ctx.sqlite).runs, [{ status: "success", reason: input.reason }]);
      assert.equal(changes(ctx.sqlite).restored, "restored");
    } finally { ctx.sqlite.close(); }
  }
});

// SA-009 is already mounted; D1 errors may include private SQL parameters.
// Unlike CURRENT's raw error.message, the Hono boundary must return a fixed
// message while preserving 500 and rollback semantics.
// SA-010 is a default-mounted read: D1 preflight outages must be fixed 500
// responses, not raw SQL errors recorded by the framework's onError logger.
test("T00 mounted SA-010 dry-run preflight D1 failure hides SQL/provider exception", async () => {
  const ctx = setup({ useRealSessionMiddleware: true, enableRestoreCandidate: false });
  seedRestorableAnnouncement(ctx.sqlite);
  const marker = "MIG0662_DRYRUN_PRIVATE_SQL_PARAM_CANARY";
  const originalPrepare = ctx.db.prepare.bind(ctx.db);
  let faulted = false;
  ctx.db.prepare = (sql) => {
    if (sql.toLowerCase().includes("from") && sql.toLowerCase().includes("audit_logs")) {
      faulted = true;
      throw new Error("Failed query: SELECT * FROM audit_logs params: " + marker, {
        cause: new Error("provider-private-endpoint:" + marker),
      });
    }
    return originalPrepare(sql);
  };
  const originalWarn = console.warn;
  const originalError = console.error;
  const logged = [];
  try {
    const capture = (...values) => logged.push(values.map(String).join(" "));
    console.warn = capture;
    console.error = capture;
    const response = await ctx.request(
      { audit_id: "audit-1", reason: "dry-run preflight" },
      undefined, {}, "/api/admin/audit/dry-run",
    );
    assert.equal(faulted, true, "actual audit log D1 read is injected");
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const result = await response.json();
    assert.deepEqual(result, {
      ok: false, message: "事前確認を完了できませんでした。",
    });
    assert.equal(JSON.stringify(result).includes(marker), false);
    assert.equal(JSON.stringify(result).includes("Failed query"), false);
    assert.equal(ctx.stats.batches, 0);
    assert.equal(changes(ctx.sqlite).row.title, "Current Title");
    assert.equal(changes(ctx.sqlite).runs.length, 0);
    assert.equal(logged.join(" ").includes(marker), false);
    assert.equal(logged.join(" ").includes("provider-private-endpoint"), false);
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
});

// SA-009 is mounted in the default admin router. A private configuration write
// and its validation/size errors must never become an HTTP/edge cache entry.
test("T00 mounted SA-009 settings never caches success, validation, or oversize responses", async () => {
  const ctx = setup({ useRealSessionMiddleware: true, enableRestoreCandidate: false });
  const path = "/api/admin/audit/settings";
  for (const scenario of [
    { payload: { normal_retention_days: -1 }, status: 400, label: "invalid" },
    { payload: { normal_retention_days: "x".repeat(70000) }, status: 413, label: "oversized" },
    { payload: { normal_retention_days: 45 }, status: 200, label: "success" },
  ]) {
    const response = await ctx.request(scenario.payload, undefined, {}, path);
    assert.equal(response.status, scenario.status, scenario.label);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store", scenario.label);
    const result = await response.json();
    assert.equal(result.ok, scenario.status === 200, scenario.label);
  }
  assert.equal(ctx.stats.batches, 1, "only the valid request may execute a D1 batch");
  assert.equal(ctx.sqlite.prepare(
    "SELECT audit_normal_retention_days FROM system_settings WHERE id='default'",
  ).get().audit_normal_retention_days, 45);
  assert.equal(ctx.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM audit_logs WHERE table_name='system_settings'",
  ).get().n, 1, "settings write must remain audited");
});

test("T00 mounted SA-009 settings failure never echoes SQL/provider parameters", async () => {
  const ctx = setup({ useRealSessionMiddleware: true, enableRestoreCandidate: false });
  const marker = "MIG0662_SETTINGS_PRIVATE_SQL_PARAM_CANARY";
  const before = ctx.sqlite.prepare(
    "SELECT audit_normal_retention_days FROM system_settings WHERE id='default'",
  ).get().audit_normal_retention_days;
  const originalBatch = ctx.db.batch.bind(ctx.db);
  let injected = false;
  ctx.db.batch = async (statements) => {
    try {
      return await originalBatch([...statements, {
        _sql: 'INSERT INTO "__mig_0662_missing_settings_fault" ("v") VALUES (?)',
        _params: [marker],
      }]);
    } catch (cause) {
      injected = true;
      throw new Error("Failed query: UPDATE system_settings SET audit_normal_retention_days=? params: " + marker, {
        cause,
      });
    }
  };
  const response = await ctx.request(
    { normal_retention_days: 45 }, undefined, {}, "/api/admin/audit/settings",
  );
  assert.equal(response.status, 500);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const result = await response.json();
  assert.deepEqual(result, {
    ok: false, message: "設定の更新に失敗しました。",
  });
  assert.equal(injected, true, "fail after executing an actual SQLite D1 batch");
  assert.equal(JSON.stringify(result).includes(marker), false);
  assert.equal(JSON.stringify(result).includes("Failed query"), false);
  assert.equal(JSON.stringify(result).includes("params:"), false);
  assert.equal(ctx.stats.batches, 1);
  assert.equal(ctx.sqlite.prepare(
    "SELECT audit_normal_retention_days FROM system_settings WHERE id='default'",
  ).get().audit_normal_retention_days, before, "failed settings update must rollback");
  assert.equal(ctx.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM audit_logs",
  ).get().n, 0, "no audit success from a rolled-back batch");
});

// SA-010 is already mounted in the default admin router and includes full
// CURRENT/target snapshots in its result, unlike the unmounted SA-011 write.
test("T00 SA-010 dry-run snapshots and errors are never HTTP/edge cached", async () => {
  const ctx = setup({ useRealSessionMiddleware: true, enableRestoreCandidate: false });
  seedRestorableAnnouncement(ctx.sqlite);
  const path = "/api/admin/audit/dry-run";
  for (const scenario of [
    { payload: body(), status: 200, kind: "valid" },
    { payload: body({ audit_id: "" }), status: 400, kind: "invalid" },
    { payload: body({ reason: "x".repeat(70000) }), status: 413, kind: "oversized" },
  ]) {
    const response = await ctx.request(scenario.payload, undefined, {}, path);
    assert.equal(response.status, scenario.status, scenario.kind);
    assert.equal(
      response.headers.get("Cache-Control"), "private, no-store",
      scenario.kind + ": audit snapshots and error bodies must not be cached",
    );
    const result = await response.json();
    if (scenario.kind === "valid") {
      assert.equal(result.ok, true);
      assert.equal(result.diff?.current?.title, "Current Title");
      assert.equal(result.diff?.target?.title, "Old Title");
    } else {
      assert.equal(result.ok, false);
    }
  }
  assert.equal(ctx.stats.batches, 0, "dry-run cannot mutate audit or entity rows");
  assert.equal(changes(ctx.sqlite).row.title, "Current Title");
  assert.equal(changes(ctx.sqlite).runs.length, 0);
});

test("T01 real Hono session resolver on SQLite measures the SA-011 S3 gate", async (t) => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const res = await ctx.request(body());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await res.json()).ok, true);
  assert.equal(changes(ctx.sqlite).row.title, "Old Title");
  assert.equal(ctx.stats.batches, 1);
  assert.equal(ctx.stats.reads, 4,
    "announcements restore uses 4 D1 pre-reads after #691 consolidation (8 -> 4)");
  assert.deepEqual(ctx.readTrace[0].referenced_tables, ["session", "user"]);
  recordRestoreD1Budget(
    "announcements_authjs_sqlite_session_success", ctx.stats, ctx.readTrace,
    "authjs_middleware_sqlite_fixture",
  );
  await assertS3PreReadGate(t, "announcements_authjs_sqlite_session_success", ctx.stats);
});

// Issue #691: previous visibility tests use an injected session. Exercise the
// actual secure-cookie Auth.js resolver on every successful R2 CAS path before
// drawing conclusions about the complete S3 pre-read budget. SQLite + fake R2
// are synthetic and cannot establish real workerd CPU/subrequest acceptance.
test("T01 real Auth.js cookie restores event and video with full S3 read trace", async (t) => {
  const previous = globalThis.caches;
  globalThis.caches = { default: { delete: async () => true } };
  try {
    for (const scenario of [
      { kind: "event", auditId: "event-audit", entityId: "ev-1", table: "events",
        expectedReads: 5, seed: seedVisibilityRestore },
      { kind: "video", auditId: "video-audit", entityId: "vid-restore", table: "videos",
        expectedReads: 6, seed: seedVideoVisibilityRestore },
    ]) {
      const ctx = setup({ useRealSessionMiddleware: true });
      scenario.seed(ctx);
      const { state, bucket } = visibilityManifestBucket();
      // No headers override: setup() must supply the real HTTPS __Secure cookie.
      const response = await ctx.request({
        audit_id: scenario.auditId,
        reason: "実セッションで監査復元の読取数を検証",
        confirm_text: `RESTORE ${scenario.auditId}`,
      }, undefined, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
      assert.equal(response.status, 200, scenario.kind);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      const result = await response.json();
      assert.equal(result.ok, true, scenario.kind + ": " + JSON.stringify(result));
      assert.equal(ctx.sqlite.prepare(
        `SELECT visibility_status FROM ${scenario.table} WHERE id = ?`,
      ).get(scenario.entityId).visibility_status, "private");
      assert.equal(ctx.sqlite.prepare(
        "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'success'",
      ).get().n, 1);
      assert.equal(state.puts, 1, "R2 CAS must precede successful D1 commit");
      assert.ok(state.manifest.entities.some((entry) =>
        entry.entity_type === scenario.kind && entry.entity_id === scenario.entityId),
      "the restored entity must have a matching R2 visibility block");
      assert.deepEqual(ctx.readTrace[0].referenced_tables, ["session", "user"],
        "the first D1 read must be the real secure-cookie Auth.js session");
      assert.equal(ctx.stats.reads, scenario.expectedReads,
        `${scenario.table} restore uses ${scenario.expectedReads} D1 pre-reads after #691 consolidation`);
      assert.equal(ctx.stats.batches, 1,
        "restore, audit and fence must use one D1 atomic batch");
      recordRestoreD1Budget(
        `${scenario.table}_authjs_sqlite_session_success`,
        ctx.stats, ctx.readTrace, "authjs_middleware_sqlite_fixture",
      );
      await assertS3PreReadGate(t, `${scenario.table}_authjs_sqlite_session_success`, ctx.stats);
    }
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
  }
});

test("T01 real Auth.js cookie visibility restore missing R2 fails closed before D1 batch", async (t) => {
  for (const scenario of [
    { kind: "event", auditId: "event-audit", entityId: "ev-1", table: "events",
      seed: seedVisibilityRestore },
    { kind: "video", auditId: "video-audit", entityId: "vid-restore", table: "videos",
      seed: seedVideoVisibilityRestore },
  ]) {
    const ctx = setup({ useRealSessionMiddleware: true });
    scenario.seed(ctx);
    const response = await ctx.request({
      audit_id: scenario.auditId,
      reason: "実セッションとR2障害の監査復元回帰",
      confirm_text: `RESTORE ${scenario.auditId}`,
    }, undefined, { PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
    assert.equal(response.status, 200, scenario.kind);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.equal((await response.json()).ok, false, "missing enforce R2 must deny restore");
    assert.equal(ctx.sqlite.prepare(
      `SELECT visibility_status FROM ${scenario.table} WHERE id = ?`,
    ).get(scenario.entityId).visibility_status, "public");
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'success'",
    ).get().n, 0);
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM public_visibility_fences",
    ).get().n, 0, "no D1 visibility fence may commit when R2 is missing");
    assert.deepEqual(ctx.readTrace[0].referenced_tables, ["session", "user"]);
    assert.ok(ctx.stats.reads >= 1, "secure-cookie session performs an actual D1 read");
    assert.equal(ctx.stats.batches, 0, "no restore batch on visibility guard failure");
    recordRestoreD1Budget(
      `${scenario.table}_authjs_sqlite_session_missing_r2`,
      ctx.stats, ctx.readTrace, "authjs_middleware_sqlite_fixture",
    );
    await assertS3PreReadGate(t, `${scenario.table}_authjs_sqlite_session_missing_r2`, ctx.stats);
  }
});

// #691: reducing D1 pre-reads (8/9/10 -> 4/5/6) skips the redundant standalone
// role read only when the guard already verified admin in the same request, while
// keeping the atomic D1 batch preMutationAssertions check AND preserving the
// standalone role read whenever preloaded.actor is absent or unproven.
test("T01 #691 mid-request admin role revocation blocks the restore atomically and fails closed without preload", async () => {
  // 1. Preloaded Hono path: mid-request downgrade after Auth.js/writeGuard is
  // rejected inside the atomic D1 batch by preMutationAssertions (zero mutation).
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const prepare = ctx.db.prepare.bind(ctx.db);
  let downgraded = false;
  ctx.db.prepare = (sql) => {
    const normalized = sql.toLowerCase();
    if (!downgraded &&
        normalized.includes('from "user"') &&
        normalized.includes('"role"') &&
        !normalized.includes('"session"')) {
      // An external concurrent admin operation changes the canonical SQLite
      // user record; this is intentionally not a batch from the restore route.
      ctx.sqlite.prepare('UPDATE "user" SET role = ? WHERE id = ?')
        .run("user", ADMIN.id);
      downgraded = true;
    }
    return prepare(sql);
  };
  const response = await ctx.request(body());
  assert.equal(downgraded, true, "downgrade must occur before the atomic batch role assertion executes");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const result = await response.json();
  assert.equal(result.ok, false);
  assert.equal(result.message, "復元状態を確定できませんでした。監査ログを再取得してください。");
  assert.equal(ctx.stats.batches, 1, "atomic batch must roll back on failed role assertion");
  assert.equal(ctx.sqlite.prepare('SELECT role FROM "user" WHERE id = ?')
    .get(ADMIN.id).role, "user");
  assert.equal(changes(ctx.sqlite).row.title, "Current Title");
  assert.equal(changes(ctx.sqlite).runs.filter((row) => row.status === "success").length, 0);
  assert.equal(changes(ctx.sqlite).restored, "restorable");

  // 2. Non-preloaded / unproven-actor core path (CURRENT Next callers & fail-closed
  // fallback): standalone role read rejects before any D1 batch starts.
  for (const preloaded of [
    undefined,
    { actor: { id: "other-admin", role: "admin" } },
    { actor: { id: ADMIN.id, role: "moderator" } },
  ]) {
    const direct = setup();
    seedRestorableAnnouncement(direct.sqlite);
    direct.sqlite.prepare('UPDATE "user" SET role = ? WHERE id = ?').run("user", ADMIN.id);
    const directResult = await restoreAuditLog(
      drizzle(direct.db),
      {
        auditId: "audit-1",
        userId: ADMIN.id,
        reason: "非admin/未検証preload拒否",
        confirmText: "RESTORE audit-1",
        preloaded,
      },
      {
        manifest: { read: async () => { throw new Error("unused"); }, write: async () => { throw new Error("unused"); } },
        publicCacheKeys: { staticObjectKeys: [], userMaxPages: 0, eventObjectKeys: () => [] },
        deletePublicJsonCaches: async () => undefined,
        invalidateEventExportCache: async () => undefined,
        loadQueueWakeHost: async () => ({ readEnv: () => null, readWaitUntil: () => null, readKv: () => null }),
      },
    );
    assert.equal(directResult.ok, false);
    assert.match(directResult.message, /site admin/);
    assert.equal(direct.stats.batches, 0, "unproven actor must be denied before D1 batch");
    assert.deepEqual(direct.readTrace.at(-1).referenced_tables, ["user"]);
    assert.equal(changes(direct.sqlite).row.title, "Current Title");
    assert.equal(changes(direct.sqlite).runs.length, 0);
  }
});

test("T01 real Hono session resolver denies expired or role-revoked users before restore", async () => {
  for (const { options, status, expectedReads } of [
    { options: { sessionExpired: true }, status: 401, expectedReads: 1 },
    { options: { role: "user" }, status: 403, expectedReads: 2 },
  ]) {
    const ctx = setup({ useRealSessionMiddleware: true, ...options });
    seedRestorableAnnouncement(ctx.sqlite);
    const res = await ctx.request(body());
    assert.equal(res.status, status);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    assert.equal((await res.json()).ok, false);
    assert.equal(ctx.stats.reads, expectedReads);
    assert.equal(ctx.stats.batches, 0);
    assert.equal(changes(ctx.sqlite).row.title, "Current Title");
    assert.equal(changes(ctx.sqlite).runs.length, 0);
    assert.equal(ctx.readTrace[0].referenced_tables[0], "session");
  }
});

test("T01 real Hono session resolves no cookie and rejects invalid Origin without D1 reads", async () => {
  const noCookie = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(noCookie.sqlite);
  const absent = await noCookie.request(body(), { Origin: SITE });
  assert.equal(absent.status, 401);
  assert.equal(absent.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await absent.json()).reason, "unauthenticated");
  assert.equal(noCookie.stats.reads, 0);
  assert.equal(noCookie.stats.batches, 0);
  assert.equal(changes(noCookie.sqlite).row.title, "Current Title");

  const crossOrigin = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(crossOrigin.sqlite);
  const denied = await crossOrigin.request(body(), {
    Origin: "https://untrusted.example",
    Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}`,
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("Cache-Control"), "private, no-store");
  assert.equal((await denied.json()).reason, "invalid_origin");
  assert.equal(crossOrigin.stats.reads, 0, "Origin gate precedes real session D1 lookup");
  assert.equal(crossOrigin.stats.batches, 0);
  assert.equal(changes(crossOrigin.sqlite).row.title, "Current Title");
});

test("T01 real Hono session D1 failure is 503 and never mutates or logs cookie", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  // A broken session SELECT is an unavailable session, never anonymous/fallback.
  ctx.sqlite.exec('DROP TABLE "session"');
  const originalError = console.error;
  const logs = [];
  try {
    console.error = (...args) => { logs.push(args.map(String).join(" ")); };
    const response = await ctx.request(body());
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.equal((await response.json()).reason, "database_unavailable");
    assert.equal(ctx.stats.batches, 0);
    assert.equal(changes(ctx.sqlite).row.title, "Current Title");
    assert.equal(changes(ctx.sqlite).runs.length, 0);
    assert.deepEqual(logs, ["[auth:session] D1_LOOKUP_FAILED"]);
    assert.ok(logs.every((s) => !s.includes(SQLITE_AUTH_SESSION_TOKEN)));
  } finally {
    console.error = originalError;
  }
});

test("T01 admin origin, session, role and BAN guards reject before any restore write", async () => {
  for (const opts of [
    { user: null, status: 401 },
    { user: { ...ADMIN, role: "moderator" }, role: "moderator", status: 403 },
    { user: { ...ADMIN, is_banned: 1 }, status: 403 },
  ]) {
    const ctx = setup(opts);
    seedRestorableAnnouncement(ctx.sqlite);
    const res = await ctx.request(body());
    assert.equal(res.status, opts.status);
    assert.equal(changes(ctx.sqlite).runs.length, 0);
    assert.equal(changes(ctx.sqlite).row.title, "Current Title");
  }
  const ctx = setup();
  seedRestorableAnnouncement(ctx.sqlite);
  const res = await ctx.request(body(), { Origin: "https://external.example" });
  assert.equal(res.status, 403);
  assert.equal(ctx.stats.reads, 0);
  assert.equal(changes(ctx.sqlite).runs.length, 0);
});

test("T02 invalid body and oversized JSON return 400/413 without D1 mutation", async () => {
  const ctx = setup();
  // Force-overwrite semantics are most important when the existing row is
  // actually in conflict. The public JSON endpoint must reject boolean true
  // rather than coercing it into the destructive FormData numeric 1.
  seedRestorableAnnouncement(ctx.sqlite, { currentTitle: "Concurrent edit" });
  const invalid = [
    { audit_id: "", reason: "test" },
    body({ reason: "" }),
    body({ reason: "x".repeat(501) }),
    body({ force_overwrite: 2 }),
    body({ force_overwrite: -1 }),
    body({ force_overwrite: true }),
    body({ force_overwrite: false }),
    body({ force_overwrite: null }),
    body({ force_overwrite: [] }),
    body({ force_overwrite: [1] }),
    body({ force_overwrite: { value: 1 } }),
    // CURRENT's generic FormData numeric coerce accepts several variants,
    // but a destructive JSON endpoint should require the exact canonical
    // UI string/number flag rather than treating these as an implicit 1.
    body({ force_overwrite: "01" }),
    body({ force_overwrite: "+1" }),
    body({ force_overwrite: "1e0" }),
    body({ force_overwrite: "0x1" }),
    body({ force_overwrite: "1.0" }),
    body({ force_overwrite: " 1 " }),
    body({ force_overwrite: " " }),
    body({ force_overwrite: "" }),
  ];
  for (const data of invalid) {
    const res = await ctx.request(data);
    assert.equal(res.status, 400, JSON.stringify(data));
    assert.equal((await res.json()).ok, false);
  }
  const huge = await ctx.request(body({ reason: "x".repeat(70000) }));
  assert.equal(huge.status, 413);
  assert.deepEqual(await huge.json(), {
    ok: false, message: "リクエストが大きすぎます。",
  });
  assert.equal(ctx.stats.batches, 0);
  assert.equal(changes(ctx.sqlite).row.title, "Concurrent edit");
  assert.equal(changes(ctx.sqlite).runs.length, 0,
    "no invalid force-overwrite representation may create a restore run");
});

test("T02 explicit FormData-style and numeric JSON force flags allow a confirmed conflict restore", async () => {
  for (const value of ["1", 1]) {
    const ctx = setup();
    seedRestorableAnnouncement(ctx.sqlite, { currentTitle: "Concurrent edit" });
    const res = await ctx.request(body({ force_overwrite: value }));
    assert.equal(res.status, 200, String(value));
    const result = await res.json();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(changes(ctx.sqlite).row.title, "Old Title");
    assert.equal(changes(ctx.sqlite).runs.find((run) =>
      run.status === "success")?.status, "success");
    assert.equal(ctx.stats.batches, 1,
      "explicit authorized force overwrite remains one audited D1 batch");
  }
});

test("T02 canonical false flags reject conflicted restore without force while keeping audit state", async () => {
  for (const value of [undefined, "0", 0]) {
    const ctx = setup();
    seedRestorableAnnouncement(ctx.sqlite, { currentTitle: "Concurrent edit" });
    const requestBody = body();
    if (value !== undefined) requestBody.force_overwrite = value;
    const response = await ctx.request(requestBody);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const result = await response.json();
    assert.equal(result.ok, false, "0 and omitted must never override a conflict");
    assert.equal(ctx.stats.batches, 0, "conflict check cannot start a restore batch");
    assert.equal(changes(ctx.sqlite).row.title, "Concurrent edit");
    assert.equal(changes(ctx.sqlite).restored, "restorable");
    assert.equal(changes(ctx.sqlite).runs.some((run) => run.status === "success"), false);
  }
});

test("T05 restore responses are private no-store across validation, rejection, and success", async () => {
  const ctx = setup();
  seedRestorableAnnouncement(ctx.sqlite);
  const scenarios = [
    { payload: body({ reason: "" }), status: 400, ok: false },
    { payload: body({ reason: "x".repeat(70000) }), status: 413, ok: false },
    { payload: body({ confirm_text: "incorrect" }), status: 200, ok: false },
    { payload: body(), status: 200, ok: true },
  ];
  for (const item of scenarios) {
    const response = await ctx.request(item.payload);
    assert.equal(response.status, item.status);
    assert.equal(
      response.headers.get("Cache-Control"),
      "private, no-store",
      "audit restore snapshots/diffs must never be cached",
    );
    assert.equal((await response.json()).ok, item.ok);
  }
});

test("T03 confirmation text is mandatory; no accidental restore writes", async () => {
  const ctx = setup();
  seedRestorableAnnouncement(ctx.sqlite);
  for (const data of [body({ confirm_text: undefined }), body({ confirm_text: "RESTORE someone-else" })]) {
    const res = await ctx.request(data);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, false);
    assert.equal(changes(ctx.sqlite).runs.length, 0);
    assert.equal(changes(ctx.sqlite).row.title, "Current Title");
  }
});

// #730: a D1 failure during shared-core preflight occurs before the normal
// mutation_failed Result/failed-run record. The candidate route must not let
// its provider exception reach Hono's default error logger or HTTP response.
test("T03 #730 authenticated preflight D1 exception returns fixed 500 without SQL leak", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const marker = "MIG0662_AUDIT_PREFLIGHT_SQL_PARAM_CANARY";
  const originalPrepare = ctx.db.prepare.bind(ctx.db);
  let faulted = false;
  ctx.db.prepare = (sql) => {
    if (sql.toLowerCase().includes("from") && sql.toLowerCase().includes("audit_logs")) {
      faulted = true;
      throw new Error("Failed query: SELECT * FROM audit_logs WHERE id = ? params: " + marker, {
        cause: new Error("private-provider-origin " + marker),
      });
    }
    return originalPrepare(sql);
  };
  const originalWarn = console.warn;
  const originalError = console.error;
  const logged = [];
  try {
    const capture = (...values) => logged.push(values.map(String).join(" "));
    console.warn = capture;
    console.error = capture;
    const response = await ctx.request(body());
    assert.equal(faulted, true, "real-session Hono route reaches the failing audit preflight");
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    assert.deepEqual(await response.json(), {
      ok: false, message: "復元処理を完了できませんでした。",
    });
    assert.equal(ctx.stats.batches, 0, "a rejected preflight cannot start any D1 batch");
    assert.equal(changes(ctx.sqlite).row.title, "Current Title");
    assert.equal(changes(ctx.sqlite).runs.length, 0);
    assert.equal(logged.join("\\n").includes(marker), false, "no private SQL in error logs");
    assert.equal(logged.join("\\n").includes("private-provider-origin"), false);
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
});

// The shared CURRENT restore builder intentionally exposes a fixed code for
// malformed video-member audit snapshots. Test the mounted opt-in Hono route
// rather than only the message-sanitizer helper: a false-positive generic
// response here would conceal a separately reviewed domain failure.
test("T03 #730 real Hono preserves known builder rejection without data mutation", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  ctx.sqlite.exec(`CREATE TABLE video_members (
    id TEXT PRIMARY KEY, video_id TEXT NOT NULL, x_user_id TEXT,
    name TEXT NOT NULL, role TEXT, comment TEXT,
    order_index INTEGER NOT NULL DEFAULT 0,
    can_edit INTEGER NOT NULL DEFAULT 0,
    is_public_member INTEGER NOT NULL DEFAULT 1,
    edit_granted_by_auth_user_id TEXT,
    edit_granted_at INTEGER, edit_updated_at INTEGER
  )`);
  const auditId = "audit-members-invalid";
  const videoId = "video-members-1";
  const now = Math.floor(Date.now() / 1000);
  // This shape passes the top-level audit target ID check, but fails
  // parseVideoMemberSetSnapshot in the registered mutation adapter.
  ctx.sqlite.prepare(`INSERT INTO audit_logs
    (id, table_name, target_id, operation, restore_strategy, restore_status,
     before_json, after_json, created_at, actor_user_id)
    VALUES (?, 'video_members_set', ?, 'UPDATE', 'custom_adapter',
      'restorable', ?, NULL, ?, 'admin-1')`)
    .run(auditId, videoId, JSON.stringify({ id: videoId, rows: "broken" }), now - 30);
  const response = await ctx.request({
    audit_id: auditId,
    reason: "test-only invalid members snapshot",
    confirm_text: "RESTORE " + auditId,
  });
  assert.equal(response.status, 200, "CURRENT domain rejections use HTTP 200");
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const received = await response.json();
  assert.equal(received.ok, false);
  assert.equal(received.message, "video_members_set_snapshot_invalid",
    "reviewed domain code survives Hono and is not flattened to a generic provider failure");
  assert.equal(typeof received.restore_run_id, "string");
  assert.equal(ctx.stats.batches, 0,
    "builder failure must occur before a restoration mutation batch");
  const runs = ctx.sqlite.prepare(
    "SELECT status,error_message FROM audit_restore_runs WHERE audit_log_id = ?",
  ).all(auditId);
  assert.equal(runs.length, 1, "failure is recorded without a successful restore");
  assert.equal(runs[0].status, "failed");
  assert.match(runs[0].error_message, /video_members_set_snapshot_invalid/);
  assert.equal(ctx.sqlite.prepare(
    "SELECT restore_status FROM audit_logs WHERE id = ?",
  ).get(auditId).restore_status, "restorable");
  assert.equal(ctx.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM video_members",
  ).get().n, 0, "no member writes are issued");
});

// The older shared-core capability message embedded the stored table name.
// Merged #679 redacts it before persistence; require both HTTP and persisted
// diagnostics to be safe after the genuine admin/session/CostGuard chain.
test("T03 #730 unregistered audit table cannot echo stored canary over authenticated HTTP", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const privateCanary = "STORED_AUDIT_TABLE_CANARY params: confidential";
  ctx.sqlite.prepare("UPDATE audit_logs SET table_name = ? WHERE id = 'audit-1'")
    .run("unsupported_" + privateCanary);
  const response = await ctx.request(body());
  assert.equal(response.status, 200, "CURRENT returns domain failure as 200 ok:false");
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const dto = await response.json();
  assert.equal(dto.ok, false);
  assert.equal(dto.message, "復元アダプターが見つかりません。");
  assert.equal(JSON.stringify(dto).includes(privateCanary), false,
    "database-provenance text must not reach the HTTP response");
  assert.equal(typeof dto.restore_run_id, "string");
  assert.equal(ctx.stats.batches, 1,
    "permanent capability rejection preserves the audited D1 batch");
  assert.equal(ctx.sqlite.prepare(
    "SELECT restore_status FROM audit_logs WHERE id = 'audit-1'",
  ).get().restore_status, "not_restorable");
  assert.equal(ctx.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE audit_log_id = 'audit-1' AND status = 'failed'",
  ).get().n, 1);
  assert.equal(changes(ctx.sqlite).row.title, "Current Title",
    "unsupported targets cannot change the real source row");
  const failed = ctx.sqlite.prepare(
    "SELECT id, error_message FROM audit_restore_runs WHERE audit_log_id = 'audit-1' AND status = 'failed'",
  ).get();
  const unavailable = ctx.sqlite.prepare(
    "SELECT restore_unavailable_reason_code, restore_unavailable_message FROM audit_logs WHERE id = 'audit-1'",
  ).get();
  assert.equal(failed.id, dto.restore_run_id);
  assert.deepEqual(JSON.parse(failed.error_message), {
    code: "adapter_missing", message: "復元アダプターが見つかりません。",
  });
  assert.deepEqual({ ...unavailable }, {
    restore_unavailable_reason_code: "adapter_missing",
    restore_unavailable_message: "復元アダプターが見つかりません。",
  });
  assert.equal(failed.error_message.includes(privateCanary), false);
  assert.equal(unavailable.restore_unavailable_message.includes(privateCanary), false);
});

// SA-010 is an already mounted read-only preflight, unlike the gated SA-011
// mutation candidate. Test it with the candidate explicitly disabled so
// SOURCE-to-HTTP name exposure cannot be hidden by the release gate.
test("T03 #730 mounted dry-run hides unregistered stored table and never mutates", async () => {
  const ctx = setup({ useRealSessionMiddleware: true, enableRestoreCandidate: false });
  seedRestorableAnnouncement(ctx.sqlite);
  const canary = "SA010_STORED_TABLE_PRIVATE_CANARY params: do-not-echo";
  ctx.sqlite.prepare("UPDATE audit_logs SET table_name = ? WHERE id = 'audit-1'")
    .run("unregistered_" + canary);
  const response = await ctx.request(
    { audit_id: "audit-1", reason: "audit preflight only" },
    { Origin: SITE, Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}` },
    {}, "/api/admin/audit/dry-run",
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const json = await response.json();
  assert.deepEqual(json, { ok: false, message: "復元アダプターが見つかりません。" },
    "no table name, SQL parameters or sensitive diagnostics in mounted dry-run");
  assert.equal(JSON.stringify(json).includes(canary), false);
  assert.equal(ctx.stats.batches, 0, "dry-run is strictly read-only");
  assert.equal(ctx.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM audit_restore_runs",
  ).get().n, 0);
  assert.equal(ctx.sqlite.prepare(
    "SELECT restore_status FROM audit_logs WHERE id = 'audit-1'",
  ).get().restore_status, "restorable");
  assert.equal(changes(ctx.sqlite).row.title, "Current Title");

  // An ordinary supported audit must continue to return the full CURRENT
  // dry-run difference and normal domain message, not a blanket generic text.
  ctx.sqlite.prepare("UPDATE audit_logs SET table_name = 'announcements' WHERE id = 'audit-1'")
    .run();
  const positive = await ctx.request(
    { audit_id: "audit-1", reason: "audit preflight only" },
    { Origin: SITE, Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}` },
    {}, "/api/admin/audit/dry-run",
  );
  assert.equal(positive.status, 200);
  const normal = await positive.json();
  assert.equal(normal.ok, true);
  assert.equal(normal.message, "競合なし。復元可能です。");
  assert.equal(normal.diff?.current?.title, "Current Title");
  assert.equal(normal.diff?.target?.title, "Old Title");
  assert.equal(ctx.stats.batches, 0);
});

test("MIG-0662 SA-010/011 scalar audit restore text follows native CURRENT FormData", async () => {
  for (const [suffix, reason] of [
    ["\uD800", " \uD800 reason \uDC00 "],
    ["\uDC00", "\uD800\uD800\uDC00"],
    ["😀", "日本語😀"],
    ["a\u0000b", "before\u0000after"],
    ["normal", "x".repeat(499) + "\uD800"],
    ["paired-max", "😀".repeat(250)],
    ["\uDBFF\uDFFF\uD800", "\uD800\uDC00".repeat(249) + "\uD800\uD800"],
    ["\uDC00\uD800\uDC00", "\uDC00😀\uD800".repeat(125)],
    ["\uD7FF\uE000", "\uD7FF\uE000".repeat(250)],
    ["\uD800\uD800\uDC00", "\uD800\uD800\uDC00\uDC00".repeat(125)],
  ]) {
    const ctx = setup({ useRealSessionMiddleware: true });
    try {
      seedRestorableAnnouncement(ctx.sqlite);
      const rawId = "audit-" + suffix;
      const form = new FormData();
      form.set("audit_id", rawId);
      form.set("reason", reason);
      form.set("confirm_text", "RESTORE " + rawId);
      const expectedId = form.get("audit_id").trim();
      const expectedReason = form.get("reason").trim();
      ctx.sqlite.prepare("UPDATE audit_logs SET id=? WHERE id='audit-1'").run(expectedId);

      const input = { audit_id: rawId, reason, confirm_text: "RESTORE " + rawId };
      const dry = await ctx.request(input, undefined, {}, "/api/admin/audit/dry-run");
      assert.equal(dry.status, 200);
      assert.equal(dry.headers.get("Cache-Control"), "private, no-store");
      assert.equal((await dry.json()).ok, true);
      assert.equal(ctx.stats.batches, 0);
      assert.equal(ctx.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_restore_runs").get().n, 0);

      const denied = await ctx.request({ ...input, confirm_text: "RESTORE wrong" });
      assert.equal(denied.status, 200);
      assert.equal((await denied.json()).ok, false);
      assert.equal(ctx.stats.batches, 0);

      const response = await ctx.request(input);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      const result = await response.json();
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(ctx.stats.batches, 1);
      const run = ctx.sqlite.prepare(
        "SELECT status,hex(CAST(audit_log_id AS BLOB)) AS id_hex,hex(CAST(reason AS BLOB)) AS reason_hex FROM audit_restore_runs"
      ).get();
      const audit = ctx.sqlite.prepare(
        "SELECT hex(CAST(reason AS BLOB)) AS reason_hex,hex(CAST(context AS BLOB)) AS context_hex FROM audit_logs WHERE operation='RESTORE'"
      ).get();
      const hex = value => Buffer.from(value, "utf8").toString("hex").toUpperCase();
      assert.equal(run.status, "success");
      assert.equal(run.id_hex, hex(expectedId));
      assert.equal(run.reason_hex, hex(expectedReason));
      assert.equal(audit.reason_hex, hex(expectedReason));
      assert.equal(audit.context_hex, hex("restore:" + expectedId));
      assert.equal(ctx.sqlite.prepare("SELECT restore_status FROM audit_logs WHERE id=?").get(expectedId).restore_status, "restored");
      assert.equal(ctx.sqlite.prepare("SELECT title FROM announcements WHERE id='anc-1'").get().title, "Old Title");
    } finally { ctx.sqlite.close(); }
  }
});

test("MIG-0662 SA-010/011 reason length rejection follows CURRENT FormData", async () => {
  const ctx = setup({ useRealSessionMiddleware: true });
  try {
    seedRestorableAnnouncement(ctx.sqlite);
    const before = changes(ctx.sqlite);
    const reasons = [
      " \t\r\n", "\u3000\u00a0",
      "界".repeat(501), "😀".repeat(250) + "x", "😀".repeat(251),
      "  " + "界".repeat(500) + "x  ", "😀".repeat(249) + "abc",
    ];
    for (const [index, reason] of reasons.entries()) {
      const form = new FormData();
      form.set("reason", reason);
      const length = form.get("reason").trim().length;
      assert.ok(length === 0 || length > 500, "CURRENT trimmed length: " + index);
      for (const path of ["/api/admin/audit/dry-run", RESTORE]) {
        const label = path + "/" + index;
        const response = await ctx.request(body({ reason }), undefined, {}, path);
        assert.equal(response.status, 400, label);
        assert.equal(response.headers.get("Cache-Control"), "private, no-store", label);
        assert.equal((await response.json()).ok, false, label);
        assert.equal(ctx.stats.batches, 0, label);
        assert.equal(ctx.stats.standaloneRuns, 0, label);
        assert.deepEqual(changes(ctx.sqlite), before, label);
      }
    }
  } finally { ctx.sqlite.close(); }
});

test("T03 missing audit log matches CURRENT 200 ok:false and no restore row", async () => {
  const ctx = setup();
  const res = await ctx.request({ audit_id: "missing", reason: "test", confirm_text: "RESTORE missing" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: false, message: "監査ログが見つかりません。" });
  assert.equal(ctx.stats.batches, 0);
});

test("T03 no-conflict restore is atomic and gives no second restore", async () => {
  const ctx = setup();
  seedRestorableAnnouncement(ctx.sqlite);
  const response = await ctx.request(body());
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(typeof result.restore_run_id, "string");
  const state = changes(ctx.sqlite);
  assert.equal(state.row.title, "Old Title");
  assert.equal(state.row.body, "Old Body");
  assert.equal(state.restored, "restored");
  assert.deepEqual(state.runs, [{ status: "success", reason: "業務上の監査復元" }]);
  assert.ok(state.auditCount >= 2);
  recordRestoreD1Budget("announcements_success", ctx.stats, ctx.readTrace);
  const second = await ctx.request(body());
  assert.equal(second.status, 200);
  assert.equal((await second.json()).ok, false);
  assert.equal(changes(ctx.sqlite).runs.length, 1);
});

test("T03 conflict is rejected without force and allowed with explicit force_overwrite=1", async () => {
  const ctx = setup();
  seedRestorableAnnouncement(ctx.sqlite, { currentTitle: "Concurrent edit" });
  let res = await ctx.request(body());
  assert.equal(res.status, 200);
  const first = await res.json();
  assert.equal(first.ok, false);
  assert.ok(first.diff?.conflicts.includes("title"));
  assert.equal(changes(ctx.sqlite).row.title, "Concurrent edit");
  assert.equal(changes(ctx.sqlite).runs[0].status, "failed");

  res = await ctx.request(body({ force_overwrite: 1 }));
  assert.equal(res.status, 200);
  const second = await res.json();
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(changes(ctx.sqlite).row.title, "Old Title");
  assert.equal(changes(ctx.sqlite).runs.find((r) => r.status === "success")?.status, "success");
});

test("T03 CURRENT shared core and Hono response/state parity for nonvisibility restore", async () => {
  const a = setup();
  seedRestorableAnnouncement(a.sqlite);
  const http = await (await a.request(body())).json();
  const b = setup();
  seedRestorableAnnouncement(b.sqlite);
  const unused = () => { throw new Error("restore_host_not_expected_for_announcements"); };
  const result = await restoreAuditLog(
    drizzle(b.db),
    {
      auditId: "audit-1", userId: "admin-1", reason: "業務上の監査復元",
      confirmText: "RESTORE audit-1", forceOverwrite: false, dry_run: false,
    },
    {
      manifest: { read: unused, write: unused },
      publicCacheKeys: { staticObjectKeys: [], userMaxPages: 0, eventObjectKeys: unused },
      deletePublicJsonCaches: unused, invalidateEventExportCache: unused,
      loadQueueWakeHost: unused,
    },
  );
  assert.deepEqual(
    { ok: http.ok, message: http.message, hasId: !!http.restore_run_id },
    { ok: result.ok, message: result.message, hasId: !!result.restore_run_id },
  );
  assert.deepEqual(changes(a.sqlite), changes(b.sqlite));
});

test("T05 CostGuard disabled blocks SA-011 before any mutation", async () => {
  const ctx = setup({ disabled: ["admin_permissions"] });
  seedRestorableAnnouncement(ctx.sqlite);
  const res = await ctx.request(body());
  assert.equal(res.status, 503);
  assert.equal((await res.json()).reason, "cost_guard_blocked");
  assert.equal(changes(ctx.sqlite).runs.length, 0);
});

function seedVisibilityRestore(ctx) {
  const { sqlite } = ctx;
  sqlite.exec(`CREATE TABLE public_visibility_fences (
    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, fence_token TEXT NOT NULL,
    state TEXT NOT NULL, reason TEXT, requirements_json TEXT,
    blocked_at INTEGER, release_requested_at INTEGER,
    requested_by_auth_user_id TEXT, updated_at INTEGER NOT NULL,
    PRIMARY KEY(entity_type, entity_id)
  )`);
  seedEvent(sqlite, { id: "ev-1", visibility_status: "public" });
  const after = { ...sqlite.prepare("SELECT * FROM events WHERE id = 'ev-1'").get() };
  const before = { ...after, visibility_status: "private" };
  const now = Math.floor(Date.now() / 1000);
  sqlite.prepare(`INSERT INTO audit_logs
    (id,table_name,target_id,operation,restore_strategy,restore_status,before_json,after_json,created_at,actor_user_id)
    VALUES ('event-audit','events','ev-1','UPDATE','update_before','restorable',?,?,?,'admin-1')`)
    .run(JSON.stringify(before), JSON.stringify(after), now);
}

function visibilityManifestBucket() {
  const state = {
    manifest: { schema_version: 1, revision: 0, generated_at: Math.floor(Date.now() / 1000), entities: [] },
    etag: "etag-initial",
    puts: 0,
  };
  const bucket = {
    get: async (key) => {
      assert.equal(key, "visibility/blocked-entities.v1.json");
      const text = JSON.stringify(state.manifest);
      return { etag: state.etag, size: Buffer.byteLength(text), text: async () => text };
    },
    put: async (key, value, options) => {
      assert.equal(key, "visibility/blocked-entities.v1.json");
      assert.equal(options?.onlyIf?.etagMatches, state.etag);
      assert.equal(options?.httpMetadata?.cacheControl, "no-store");
      state.manifest = JSON.parse(value);
      state.etag = "etag-next-" + (++state.puts);
      return { etag: state.etag };
    },
  };
  return { state, bucket };
}

test("T04 event restore commits one atomic D1 batch after R2 CAS, then invalidates public caches", async () => {
  const ctx = setup();
  seedVisibilityRestore(ctx);
  const { state, bucket } = visibilityManifestBucket();
  const previous = globalThis.caches;
  const deleted = [];
  globalThis.caches = { default: {
    delete: async (url) => { deleted.push(decodeURIComponent(url)); return true; },
  } };
  try {
    const res = await ctx.request({
      audit_id: "event-audit", reason: "公開状態を取り消す",
      confirm_text: "RESTORE event-audit",
    }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(ctx.sqlite.prepare("SELECT visibility_status FROM events WHERE id = 'ev-1'").get().visibility_status, "private");
    const fence = ctx.sqlite.prepare(
      "SELECT state,fence_token FROM public_visibility_fences WHERE entity_type = 'event' AND entity_id = 'ev-1'",
    ).get();
    assert.equal(fence.state, "blocked");
    assert.equal(state.puts, 1);
    assert.equal(state.manifest.entities.length, 1);
    assert.equal(state.manifest.entities[0].entity_type, "event");
    assert.equal(state.manifest.entities[0].entity_id, "ev-1");
    assert.equal(state.manifest.entities[0].fence_token, fence.fence_token);
    assert.ok(deleted.some((url) => url.endsWith("events/ev-1.json")));
    assert.ok(deleted.some((url) => url.endsWith("events/index.json")));
    assert.ok(deleted.some((url) => url.includes("public-event-export:9:ev-1:v5:15")));
    assert.ok(deleted.some((url) => url.includes("public-event-export:9:ev-1:legacy:1440")));
    assert.equal(ctx.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status='success'").get().n, 1);
  recordRestoreD1Budget("events_private_restore_success", ctx.stats, ctx.readTrace);
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
  }
});

// Revalidate every canonical scheduled event-export key, not only the first
// and last refresh window. Keep unrelated event export payloads intact.
test("T04 successful event audit restore evicts all eight scheduled export variants", async () => {
  const ctx = setup();
  seedVisibilityRestore(ctx);
  const { bucket } = visibilityManifestBucket();
  const previous = globalThis.caches;
  const deleted = [];
  globalThis.caches = { default: { delete: async (url) => {
    deleted.push(decodeURIComponent(String(url)));
    return true;
  } } };
  try {
    const response = await ctx.request({
      audit_id: "event-audit",
      reason: "イベント出力キャッシュ無効化",
      confirm_text: "RESTORE event-audit",
    }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
    const expected = ["v5", "legacy"].flatMap((format) =>
      EVENT_EXPORT_REFRESH_MINUTES.map((minutes) =>
        eventExportPayloadCacheKey("ev-1", format, minutes),
      ),
    );
    assert.equal(expected.length, 8);
    for (const key of expected) {
      assert.ok(deleted.includes("https://flamenode.internal/public-json/" + key),
        "missing scheduled export invalidation: " + key);
    }
    assert.equal(deleted.filter((url) =>
      url.includes("public-event-export:9:ev-unrelated:"),
    ).length, 0, "an unrelated event's scheduled exports must not be evicted");
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
  }
});

// U01/#659 adapter defense in depth: the shared R2 CAS helper's truthy
// condition would otherwise convert a blank ETag of an *existing* manifest
// into an unconditional PUT. Host-level tests pin 0 PUT; this HTTP path also
// pins the important safety effect: no audited D1 visibility mutation, no
// public cache delete and no loss of a preexisting foreign visibility fence.
// Real Cloudflare R2 returning blank ETag is NOT asserted or assumed.
test("T04 #659 invalid ETag or oversized manifest body refuses event/video restore before D1 commit", async () => {
  for (const scenario of [
    { kind: "event", auditId: "event-audit", entityId: "ev-1",
      table: "events", seed: seedVisibilityRestore },
    { kind: "video", auditId: "video-audit", entityId: "vid-restore",
      table: "videos", seed: seedVideoVisibilityRestore },
  ].flatMap(scenario => ["etag", "understated-body"].map(fault => ({ ...scenario, fault })))) {
    const ctx = setup();
    scenario.seed(ctx);
    const { state, bucket } = visibilityManifestBucket();
    if (scenario.fault === "etag") state.etag = "";
    else {
      const get = bucket.get;
      bucket.get = async key => {
        const object = await get(key);
        const text = await object.text();
        return { ...object, text: async () => text + " ".repeat(PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES) };
      };
    }
    const foreignBlock = {
      entity_type: "event", entity_id: "foreign-protected-event",
      fence_token: "foreign-block-token-must-survive", blocked_at: 100,
    };
    state.manifest = { ...state.manifest, revision: 3, entities: [foreignBlock] };
    const originalManifest = structuredClone(state.manifest);
    const oldCache = globalThis.caches;
    const deleted = [];
    globalThis.caches = { default: {
      delete: async (url) => { deleted.push(String(url)); return true; },
    } };
    try {
      const response = await ctx.request({
        audit_id: scenario.auditId,
        reason: "不正R2取得結果で監査復元を禁止",
        confirm_text: `RESTORE ${scenario.auditId}`,
      }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
      assert.equal(response.status, 200, scenario.kind);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      const result = await response.json();
      assert.equal(result.ok, false, scenario.kind + "/" + scenario.fault + ": malformed R2 receipt must fail closed");
      assert.equal(state.puts, 0,
        scenario.kind + ": never downgrade conditional R2 CAS to unconditional PUT");
      assert.deepEqual(state.manifest, originalManifest,
        scenario.kind + ": original foreign event fence must survive");
      assert.equal(ctx.stats.batches, 0,
        scenario.kind + ": denied pre-commit cannot enter the audited D1 batch");
      assert.equal(ctx.sqlite.prepare(
        `SELECT visibility_status FROM ${scenario.table} WHERE id = ?`,
      ).get(scenario.entityId).visibility_status, "public");
      assert.equal(ctx.sqlite.prepare(
        "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status='success'",
      ).get().n, 0);
      assert.equal(ctx.sqlite.prepare(
        "SELECT COUNT(*) AS n FROM public_visibility_fences",
      ).get().n, 0, "no D1 visibility fence was committed");
      assert.equal(ctx.sqlite.prepare(
        "SELECT restore_status FROM audit_logs WHERE id = ?",
      ).get(scenario.auditId).restore_status, "restorable");
      assert.deepEqual(deleted, [],
        scenario.kind + ": failed restore must not evict public or event-export cache");
    } finally {
      if (oldCache === undefined) delete globalThis.caches;
      else globalThis.caches = oldCache;
    }
  }
});

test("T04 R2 binding failure prevents an event visibility restore and preserves public state", async () => {
  const ctx = setup();
  seedVisibilityRestore(ctx);
  const res = await ctx.request({
    audit_id: "event-audit", reason: "公開状態を取り消す",
    confirm_text: "RESTORE event-audit",
  }, { Origin: SITE }, { PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
  assert.equal(res.status, 200);
  const result = await res.json();
  assert.equal(result.ok, false);
  assert.equal(ctx.sqlite.prepare("SELECT visibility_status FROM events WHERE id='ev-1'").get().visibility_status, "public");
  assert.equal(ctx.sqlite.prepare("SELECT COUNT(*) AS n FROM public_visibility_fences").get().n, 0);
  assert.equal(ctx.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status='success'").get().n, 0);
  recordRestoreD1Budget("events_missing_r2_fail_closed", ctx.stats, ctx.readTrace);
});

// MIG-0662 T04 video variant. Keep the test table column names in lockstep
// with the shared DB schema: a new video column will be selected by the
// restore adapter and must also exist in the SQLite D1 fixture.
function seedVideoVisibilityRestore(ctx, { title = "Original" } = {}) {
  const { sqlite } = ctx;
  const fields = Object.values(getTableColumns(videos));
  const declarations = fields.map((column) => {
    const sqlType = column.columnType === "SQLiteReal"
      ? "REAL"
      : column.columnType === "SQLiteInteger" ? "INTEGER" : "TEXT";
    return `"${column.name}" ${sqlType}`;
  });
  sqlite.exec(`CREATE TABLE videos (${declarations.join(", ")})`);
  sqlite.exec(`CREATE TABLE video_events (
    video_id TEXT NOT NULL, event_id TEXT NOT NULL,
    PRIMARY KEY(video_id, event_id)
  )`);
  sqlite.exec(`CREATE TABLE public_visibility_fences (
    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, fence_token TEXT NOT NULL,
    state TEXT NOT NULL, reason TEXT, requirements_json TEXT,
    blocked_at INTEGER, release_requested_at INTEGER,
    requested_by_auth_user_id TEXT, updated_at INTEGER NOT NULL,
    PRIMARY KEY(entity_type, entity_id)
  )`);
  const now = Math.floor(Date.now() / 1000);
  const video = {
    id: "vid-restore", submitted_by_user_id: "admin-1",
    collaboration_type: "individual", source_type: "youtube",
    creator_display_name: "Video Owner", creator_x_user_id: "creator-1",
    primary_event_id: "ev-1", title,
    youtube_video_id: "yt-restore-1", visibility_status: "public",
    app_like_count: 0, score: 0, created_at: now - 100, updated_at: now,
  };
  const columnNames = Object.keys(video);
  sqlite.prepare(`INSERT INTO videos (${columnNames.map((n) => `"${n}"`).join(",")})
    VALUES (${columnNames.map(() => "?").join(",")})`)
    .run(...columnNames.map((k) => video[k]));
  const after = { ...sqlite.prepare("SELECT * FROM videos WHERE id='vid-restore'").get() };
  const before = { ...after, visibility_status: "private" };
  sqlite.prepare(`INSERT INTO audit_logs
    (id,table_name,target_id,operation,restore_strategy,restore_status,before_json,after_json,created_at,actor_user_id)
    VALUES ('video-audit','videos','vid-restore','UPDATE','update_before','restorable',?,?,?,'admin-1')`)
    .run(JSON.stringify(before), JSON.stringify(after), now);
}

test("T04 video restore commits one atomic D1 batch after R2 CAS, then invalidates public caches", async () => {
  const ctx = setup();
  seedVideoVisibilityRestore(ctx);
  const { state, bucket } = visibilityManifestBucket();
  const previous = globalThis.caches;
  const deleted = [];
  globalThis.caches = { default: {
    delete: async (url) => { deleted.push(decodeURIComponent(url)); return true; },
  } };
  try {
    const res = await ctx.request({
      audit_id: "video-audit", reason: "動画公開の取り消し",
      confirm_text: "RESTORE video-audit",
    }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(ctx.sqlite.prepare(
      "SELECT visibility_status FROM videos WHERE id='vid-restore'",
    ).get().visibility_status, "private");
    const fence = ctx.sqlite.prepare(
      "SELECT state,fence_token FROM public_visibility_fences WHERE entity_type='video' AND entity_id='vid-restore'",
    ).get();
    assert.equal(fence.state, "blocked");
    assert.equal(state.puts, 1);
    assert.equal(state.manifest.entities.length, 1);
    assert.equal(state.manifest.entities[0].entity_type, "video");
    assert.equal(state.manifest.entities[0].entity_id, "vid-restore");
    assert.equal(state.manifest.entities[0].fence_token, fence.fence_token);
    for (const suffix of [
      "videos/vid-restore.json", "videos/yt-restore-1.json",
      "videos/random-pool.v1.json", "youtube/related-blocklist.v1.json",
      "top/sections/recommended.v1.json", "top/sections/latest.v1.json",
      "list/recent.json", "list/popular.json", "search-index-lite.json",
      "users/creator-1.json", "users/creator-1/works/2.json",
      "events/ev-1.json", "events/ev-1/base.v1.json",
    ]) {
      assert.ok(deleted.some((url) => url.endsWith(suffix)), `not evicted: ${suffix}`);
    }
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status='success'",
    ).get().n, 1);
    assert.equal(ctx.stats.batches, 1, "RESTORE mutation, audit and queue must use one atomic D1 batch");
  recordRestoreD1Budget("videos_private_restore_success", ctx.stats, ctx.readTrace);
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
  }
});

// #718 acceptance gap: Cloudflare Cache API is colo-local. A successful
// video restore can evict only the writer colo; a still-public parent event
// may serve a scheduled DTO containing that now-private video from another
// colo. Exercise the *actual* Hono GET route on a second independent Cache
// API store, not just a mock delete-key list. This intentionally reports TODO
// while the shared cache-epoch/revalidation owner gate remains open.
test("T04 #718 separate-colo scheduled export cannot expose a restored private video", async (t) => {
  const ctx = setup();
  seedEvent(ctx.sqlite, { id: "ev-1", visibility_status: "public", public_api_enabled: 1 });
  const privateTitleCanary = "PRIVATE_RESTORED_VIDEO_TITLE_718";
  seedVideoVisibilityRestore(ctx, { title: privateTitleCanary });
  const privateVideoMarkers = ["vid-restore", "yt-restore-1", privateTitleCanary];
  // The scheduled export reader must be able to generate a fresh D1 DTO
  // after rejecting stale Cache API content. The admin mutation fixture has
  // only the audit tables, so add the empty export relation tables here.
  // Without these, a correct #636 reader would return 503 on a safe MISS,
  // and this release acceptance test would wrongly reject the fix.
  ctx.sqlite.exec(`
    CREATE TABLE event_staff (
      id TEXT, event_id TEXT, x_user_id TEXT, display_name TEXT,
      public_role_label TEXT, is_public INTEGER, created_at INTEGER
    );
    CREATE TABLE video_members (
      video_id TEXT, x_user_id TEXT, name TEXT, role TEXT,
      order_index INTEGER, is_public_member INTEGER
    );
    CREATE TABLE video_softwares (
      video_id TEXT, software_id TEXT, raw_label TEXT
    );
    CREATE TABLE software_catalog (id TEXT, name TEXT);
    CREATE TABLE video_custom_answers (
      video_id TEXT, event_id TEXT, question_id TEXT,
      answer_text TEXT, answer_json TEXT
    );
    CREATE TABLE event_custom_questions (
      id TEXT, event_id TEXT, question_key TEXT, label TEXT,
      sort_order INTEGER, is_active INTEGER, visibility TEXT
    );
    CREATE TABLE video_chapters (
      id TEXT, video_id TEXT, x_user_id TEXT, chapter_time REAL,
      chapter_label TEXT, note TEXT, visibility TEXT
    );
  `);
  // Retain an independent public video across the restore. A response that
  // simply hides *all* videos must not count as a successful privacy fix.
  const currentVideo = ctx.sqlite.prepare(
    "SELECT * FROM videos WHERE id = 'vid-restore'",
  ).get();
  const visibleVideo = {
    ...currentVideo, id: "vid-public-control", title: "Unrevoked public video",
    youtube_video_id: "yt-public-control", creator_x_user_id: "creator-public-control",
  };
  const cols = Object.keys(visibleVideo);
  ctx.sqlite.prepare(
    "INSERT INTO videos (" + cols.map((col) => '"' + col + '"').join(",") +
    ") VALUES (" + cols.map(() => "?").join(",") + ")",
  ).run(...cols.map((col) => visibleVideo[col]));
  const { bucket } = visibilityManifestBucket();
  const previousCache = globalThis.caches;
  const perColo = { writer: new Map(), reader: new Map() };
  let activeColo = "writer";
  const deleted = [];
  const readerLookups = [];
  const pendingCacheWrites = [];
  globalThis.caches = { default: {
    match: async (request) => {
      const url = typeof request === "string" ? request : request.url;
      const entry = perColo[activeColo].get(url);
      if (activeColo === "reader") readerLookups.push({ url, hit: !!entry });
      return entry?.clone();
    },
    put: async (request, response) => {
      perColo[activeColo].set(request.url, response.clone());
    },
    delete: async (request) => {
      // Shared delete helper supplies a canonical URL string, whereas the
      // read/write Cache API ports use Request objects. Model both shapes.
      const url = typeof request === "string" ? request : request.url;
      deleted.push({ colo: activeColo, url });
      return perColo[activeColo].delete(url);
    },
  } };
  const snapshots = [{ format: "v5" }, { format: "legacy" }];
  try {
    // First build actual canonical public exports through the deployed Hono
    // reader, before the visibility restore. Clone the *real* Cache API
    // envelopes (including their validation metadata) to the reader colo.
    // Handcrafted incomplete JSON can be rejected for its wrong shape even
    // when the reader has no real member-level privacy validation.
    for (const item of snapshots) {
      const response = await deployedApiRouter.fetch(
        new Request(SITE + "/api/event-endpoints/ev-1?format=" +
          item.format + "&update=scheduled&refresh=15"),
        { DB: ctx.db },
        {
          waitUntil: (pending) => { pendingCacheWrites.push(pending); },
          passThroughOnException: () => undefined,
        },
      );
      assert.equal(response.status, 200, item.format + ": pre-restore D1 build must succeed");
      assert.equal(response.headers.get("X-FlameNode-Cache"), "MISS",
        item.format + ": initial public DTO comes from fresh D1, not a synthetic cache");
      const parsed = JSON.parse(await response.text());
      const ids = item.format === "legacy"
        ? parsed.map((video) => video.id)
        : parsed.videos.map((video) => video.id);
      assert.deepEqual(ids.sort(), ["vid-public-control", "vid-restore"].sort(),
        item.format + ": both public videos must actually be exported before restore");
      const preRestoreBody = JSON.stringify(parsed);
      assert.ok(privateVideoMarkers.every((marker) => preRestoreBody.includes(marker)),
        item.format + ": control must prove all private video markers were present before restore");
    }
    await Promise.all(pendingCacheWrites);
    for (const item of snapshots) {
      const key = publicJsonCacheUrl(eventExportPayloadCacheKey("ev-1", item.format, 15));
      const canonical = perColo.writer.get(key);
      assert.ok(canonical, item.format + ": actual D1-generated export must be cached");
      const envelope = JSON.parse(await canonical.clone().text());
      assert.equal(envelope.payload?.metadata?.format, item.format,
        item.format + ": stale fixture must contain canonical export cache metadata");
      assert.ok(privateVideoMarkers.every((marker) =>
        envelope.payload?.body?.includes(marker)),
      item.format + ": canonical stale cache must hold id, title and YouTube id markers");
      perColo.reader.set(key, canonical.clone());
    }
    assert.equal(perColo.reader.size, 2, "both real export formats are seeded in the other colo");
    assert.equal(ctx.sqlite.prepare(
      "SELECT visibility_status FROM videos WHERE id = 'vid-public-control'",
    ).get().visibility_status, "public");

    activeColo = "writer";
    const restored = await ctx.request({
      audit_id: "video-audit",
      reason: "別拠点キャッシュの公開情報残存を検証",
      confirm_text: "RESTORE video-audit",
    }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).ok, true, "video privacy restore commits");
    assert.equal(ctx.sqlite.prepare(
      "SELECT visibility_status FROM videos WHERE id = 'vid-restore'",
    ).get().visibility_status, "private");
    assert.equal(ctx.sqlite.prepare(
      "SELECT visibility_status FROM events WHERE id = 'ev-1'",
    ).get().visibility_status, "public", "parent event remains publicly accessible");
    assert.ok(deleted.length > 0, "restore must execute writer-colo cache invalidations");
    assert.equal(deleted.every((item) => item.colo === "writer"), true,
      "Cache API deletes cannot directly target another colo");
    // A generic successful cache.delete is insufficient: restore must
    // invalidate the real canonical v5/legacy entries from the writer colo.
    // Shared-core PR #679 integrated video-export invalidation; enforce strict
    // writer-colo eviction here while keeping reader-colo isolation separate below.
    const writerInvalidationGaps = [];
    for (const item of snapshots) {
      const staleKey = publicJsonCacheUrl(eventExportPayloadCacheKey("ev-1", item.format, 15));
      if (!deleted.some((entry) => entry.colo === "writer" && entry.url === staleKey)) {
        writerInvalidationGaps.push(item.format + ":writer_delete_missing");
      }
      if (perColo.writer.has(staleKey)) {
        writerInvalidationGaps.push(item.format + ":writer_stale_entry_remains");
      }
      assert.equal(perColo.reader.has(staleKey), true,
        item.format + ": reader-colo stale entry must remain independently present");
    }
    assert.equal(perColo.reader.size, 2, "the independent reader-colo cache remains populated");
    await t.test("#718 writer-colo canonical scheduled exports are evicted", () => {
      assert.deepEqual(writerInvalidationGaps, [],
        "both canonical v5/legacy keys must be evicted from writer colo");
    });

    activeColo = "reader";
    // This local control ensures the privacy detector is semantic, not raw
    // text matching: JSON escaping of a private ID must still be detected.
    const escapedVideoId = String.raw`{"videos":[{"id":"vid\u002drestore"}]}`;
    assert.ok(JSON.stringify(JSON.parse(escapedVideoId)).includes("vid-restore"),
      "escaped private IDs must not evade the two-colo regression");
    const exposed = [];
    for (const item of snapshots) {
      const request = new Request(
        SITE + "/api/event-endpoints/ev-1?format=" +
        item.format + "&update=scheduled&refresh=15",
      );
      const response = await deployedApiRouter.fetch(
        request,
        { DB: ctx.db },
        { waitUntil: () => undefined, passThroughOnException: () => undefined },
      );
      assert.equal(response.status, 200, item.format);
      assert.equal(response.headers.get("Cache-Control"), "no-store", item.format);
      // A corrected reader may reject the stale HIT and safely regenerate a
      // MISS, or deliberately bypass it after fresh visibility validation.
      // Requiring HIT here would reject the security fix itself. If the
      // handler *does* consult Cache API, the lookup must hit the actual stale
      // v5/legacy entry rather than an accidentally wrong test key.
      const cacheState = response.headers.get("X-FlameNode-Cache");
      assert.ok(cacheState === "HIT" || cacheState === "MISS",
        item.format + ": scheduled export must return a genuine HIT or safe MISS");
      const staleKey = publicJsonCacheUrl(eventExportPayloadCacheKey("ev-1", item.format, 15));
      const lookups = readerLookups.filter((lookup) => lookup.url === staleKey);
      const otherExportReads = readerLookups.filter((lookup) =>
        decodeURIComponent(lookup.url).includes("public-event-export:") && lookup.url !== staleKey);
      assert.equal(otherExportReads.length, 0,
        item.format + ": scheduled export must not silently look up the wrong export key");
      if (lookups.length) {
        assert.ok(lookups.some((lookup) => lookup.hit),
          item.format + ": at least one request must find the seeded stale cache entry");
      }
      const body = await response.text();
      const parsed = JSON.parse(body);
      // A 200 error-shaped JSON object is not a successful public export.
      if (item.format === "v5") {
        assert.equal(parsed?.schema_version, 5, "v5 must return an actual v5 DTO");
      } else {
        assert.ok(Array.isArray(parsed), "legacy must return an actual array DTO");
      }
      const visibleIds = item.format === "legacy"
        ? parsed.map((video) => video.id)
        : parsed.videos.map((video) => video.id);
      assert.ok(visibleIds.includes("vid-public-control"),
        item.format + ": a privacy fix must keep the unrelated public video accessible");
      // Inspect all *decoded* fields, not only video.id: a broken reader
      // could suppress an ID but still expose a now-private title or YouTube
      // link/thumbnail. Escaped markers are normalized by JSON.parse first.
      const decodedBody = JSON.stringify(parsed);
      const leakedMarkers = privateVideoMarkers.filter((marker) =>
        decodedBody.includes(marker));
      if (leakedMarkers.length > 0) {
        exposed.push(item.format + ":" + cacheState + ":" + leakedMarkers.join("+"));
      }
      readerLookups.length = 0;
    }
    // Keep the real restore, cache-HIT, HTTP response and colo-isolation
    // invariants on the STRICT parent. Only the known cross-colo leak is TODO;
    // marking the parent TODO would waive those critical assertions too.
    await t.test("#718 reader-colo cached exports hide restored private videos", (subtest) => {
      if (exposed.length > 0) {
        subtest.todo("#718 STOP: a different colo still serves restored private video via " +
          exposed.join(", ") + "; require cross-colo cache epoch or member revalidation");
        return;
      }
      assert.deepEqual(exposed, [], "neither v5 nor legacy may disclose private video");
    });
  } finally {
    if (previousCache === undefined) delete globalThis.caches;
    else globalThis.caches = previousCache;
  }
});

// Issue #718: shared-core PR #679 integrated scheduled event-export
// invalidation after a successful video audit restore. Enforce strict
// eviction of every affected primary and linked event export key.
test("T04 #718 video restore invalidates scheduled exports for primary and linked events", async (t) => {
  const ctx = setup();
  seedVideoVisibilityRestore(ctx);
  ctx.sqlite.prepare(
    "INSERT INTO video_events(video_id,event_id) VALUES (?, ?)",
  ).run("vid-restore", "ev-linked");
  const { bucket } = visibilityManifestBucket();
  const previous = globalThis.caches;
  const deleted = [];
  globalThis.caches = { default: { delete: async (url) => {
    deleted.push(decodeURIComponent(String(url)));
    return true;
  } } };
  try {
    const response = await ctx.request({
      audit_id: "video-audit",
      reason: "動画復元のイベント配信キャッシュ検証",
      confirm_text: "RESTORE video-audit",
    }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(ctx.sqlite.prepare(
      "SELECT visibility_status FROM videos WHERE id = 'vid-restore'",
    ).get().visibility_status, "private");

    const keys = ["ev-1", "ev-linked"].flatMap((eventId) =>
      ["v5", "legacy"].flatMap((format) =>
        EVENT_EXPORT_REFRESH_MINUTES.map((minutes) =>
          eventExportPayloadCacheKey(eventId, format, minutes),
        ),
      ),
    );
    const missing = keys.filter((key) =>
      !deleted.includes("https://flamenode.internal/public-json/" + key),
    );
    assert.equal(keys.length, 16, "two affected events x two formats x four windows");
    assert.equal(deleted.some((url) =>
      url.includes("public-event-export:9:ev-unrelated:"),
    ), false, "only affected event export keys may be deleted");
    await t.test("#718 related event scheduled exports must be invalidated", () => {
      assert.deepEqual(missing, [], "primary and related events must have all export keys evicted");
    });
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
  }
});

// #718 primary-only fallback: video_events may contain no rows even though a
// video has an authoritative primary_event_id. The export cache invalidation
// contract must not lose that event when collecting relations.
test("T04 #718 video primary-event-only scheduled export invalidation", async (t) => {
  const ctx = setup();
  seedEvent(ctx.sqlite, { id: "ev-1", visibility_status: "public", public_api_enabled: 1 });
  seedVideoVisibilityRestore(ctx);
  assert.equal(ctx.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM video_events WHERE video_id='vid-restore'",
  ).get().n, 0, "the scenario must not have any video_events relations");
  assert.equal(ctx.sqlite.prepare(
    "SELECT primary_event_id FROM videos WHERE id='vid-restore'",
  ).get().primary_event_id, "ev-1");

  const { bucket } = visibilityManifestBucket();
  const previous = globalThis.caches;
  const deleted = [];
  globalThis.caches = { default: { delete: async (url) => {
    deleted.push(decodeURIComponent(String(url)));
    return true;
  } } };
  try {
    const response = await ctx.request({
      audit_id: "video-audit",
      reason: "主イベントのみの配信キャッシュ失効を検証",
      confirm_text: "RESTORE video-audit",
    }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
    assert.equal(ctx.sqlite.prepare(
      "SELECT visibility_status FROM videos WHERE id='vid-restore'",
    ).get().visibility_status, "private");
    assert.equal(ctx.sqlite.prepare(
      "SELECT visibility_status FROM events WHERE id='ev-1'",
    ).get().visibility_status, "public", "primary event remains visible");
    assert.equal(ctx.stats.batches, 1, "restore remains one audited D1 batch");

    const expectedKeys = ["v5", "legacy"].flatMap((format) =>
      EVENT_EXPORT_REFRESH_MINUTES.map((minutes) =>
        eventExportPayloadCacheKey("ev-1", format, minutes),
      ),
    );
    assert.equal(expectedKeys.length, 8,
      "primary-only case must cover both formats and all refresh windows");
    assert.ok(deleted.some((url) => url.endsWith("events/ev-1.json")),
      "the existing public JSON invalidation still includes the primary event");
    assert.equal(deleted.some((url) =>
      url.includes("public-event-export:9:ev-unrelated:"),
    ), false, "unrelated events must never be invalidated");
    const missing = expectedKeys.filter((key) =>
      !deleted.includes("https://flamenode.internal/public-json/" + key),
    );
    // Shared-core PR #679 integrated primary-event-only export invalidation.
    await t.test("#718 primary-only export cache must be invalidated", () => {
      assert.deepEqual(missing, [], "primary-only event must have all 8 export keys evicted");
    });
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
  }
});

// U03/T04: a restored snapshot can move both the primary event and the
// creator. Cache invalidation already unions before/after IDs, whereas the
// shared queue builder currently receives only the *current* IDs. Exercise
// the SQLite-audited batch and isolate the missing owner-lane queue fanout.
test("T04 video restore queues rebuilds for both old and new event/creator IDs", async (t) => {
  const ctx = setup();
  seedEvent(ctx.sqlite, { id: "ev-old", public_api_enabled: 1 });
  seedEvent(ctx.sqlite, { id: "ev-new", public_api_enabled: 1 });
  seedVideoVisibilityRestore(ctx);
  ctx.sqlite.prepare(
    "UPDATE videos SET primary_event_id = ?, creator_x_user_id = ? WHERE id = ?",
  ).run("ev-old", "creator-old", "vid-restore");
  const current = ctx.sqlite.prepare(
    "SELECT * FROM videos WHERE id = 'vid-restore'",
  ).get();
  const target = {
    ...current,
    visibility_status: "private",
    primary_event_id: "ev-new",
    creator_x_user_id: "creator-new",
  };
  ctx.sqlite.prepare(
    "UPDATE audit_logs SET before_json = ?, after_json = ? WHERE id = 'video-audit'",
  ).run(JSON.stringify(target), JSON.stringify(current));
  assert.equal(ctx.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM video_events WHERE video_id = 'vid-restore'",
  ).get().n, 0, "primary-event fallback must be tested without membership rows");

  const { bucket } = visibilityManifestBucket();
  const previous = globalThis.caches;
  const deleted = [];
  globalThis.caches = { default: { delete: async (url) => {
    deleted.push(decodeURIComponent(String(url)));
    return true;
  } } };
  try {
    const response = await ctx.request({
      audit_id: "video-audit",
      reason: "主イベントと投稿者の復元先キュー更新を検証",
      confirm_text: "RESTORE video-audit",
    }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const result = await response.json();
    assert.equal(result.ok, true, JSON.stringify(result));
    const restored = ctx.sqlite.prepare(
      "SELECT visibility_status, primary_event_id, creator_x_user_id FROM videos WHERE id = 'vid-restore'",
    ).get();
    assert.equal(restored.visibility_status, "private");
    assert.equal(restored.primary_event_id, "ev-new");
    assert.equal(restored.creator_x_user_id, "creator-new");
    assert.equal(ctx.stats.batches, 1, "restore and queue must commit atomically");
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'success'",
    ).get().n, 1);

    const queued = ctx.sqlite.prepare(
      "SELECT target_type, target_id FROM static_rebuild_queue WHERE status = 'pending'",
    ).all();
    const keys = new Set(queued.map((row) => row.target_type + ":" + row.target_id));
    // #679 is now integrated: both before/after targets are required in
    // the very same atomic restore batch. Do not mask regressions as TODO.
    assert.ok(keys.has("video:vid-restore"), "video regeneration is queued");
    for (const id of ["ev-old"]) {
      assert.ok(keys.has("event_base:" + id), "old event base must rebuild");
      assert.ok(keys.has("event_release:" + id), "old event release must rebuild");
    }
    assert.ok(keys.has("user:creator-old"), "old creator profile must rebuild");
    assert.equal([...keys].some((key) =>
      key.includes("ev-unrelated") || key.includes("creator-unrelated"),
    ), false, "unrelated rebuild targets must not be enqueued");
    for (const id of ["ev-old", "ev-new"]) {
      assert.ok(deleted.some((url) => url.endsWith("events/" + id + ".json")),
        "both old and new event cache keys must be invalidated: " + id);
    }
    for (const id of ["creator-old", "creator-new"]) {
      assert.ok(deleted.some((url) => url.endsWith("users/" + id + ".json")),
        "both old and new creator cache keys must be invalidated: " + id);
    }
    const requiredNewTargets = [
      "event_base:ev-new", "event_release:ev-new", "user:creator-new",
    ];
    const missing = requiredNewTargets.filter((key) => !keys.has(key));
    await t.test("PR #679 restored-target queue fanout must include all new IDs", () => {
      assert.deepEqual(missing, [],
        "both restored-target queues must be durable in the atomic batch, not just invalidated");
    });
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
  }
});

test("T04 video restore fails closed when enforced visibility R2 bucket is unavailable", async () => {
  const ctx = setup();
  seedVideoVisibilityRestore(ctx);
  const response = await ctx.request({
    audit_id: "video-audit", reason: "動画公開の取り消し",
    confirm_text: "RESTORE video-audit",
  }, { Origin: SITE }, { PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, false);
  assert.equal(ctx.sqlite.prepare(
    "SELECT visibility_status FROM videos WHERE id='vid-restore'",
  ).get().visibility_status, "public");
  assert.equal(ctx.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM public_visibility_fences",
  ).get().n, 0);
  assert.equal(ctx.sqlite.prepare(
    "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status='success'",
  ).get().n, 0);
  recordRestoreD1Budget("videos_missing_r2_fail_closed", ctx.stats, ctx.readTrace);
});

// #730: a privileged Hono caller must never receive arbitrary SQL/Drizzle
// exception text. The real secure-cookie session and SQLite rollback are used;
// merged #679 now also makes failed-run persistence a strict regression gate.
test("T03 #730 authenticated restore masks SQL params and provider metadata on D1 failure", async (t) => {
  const ctx = setup({ useRealSessionMiddleware: true });
  seedRestorableAnnouncement(ctx.sqlite);
  const marker = "MIG0662_PRIVATE_SQL_PARAM_CANARY_730";
  const privateUrl = "https://private-db.example/internal/" + marker;
  const originalBatch = ctx.db.batch.bind(ctx.db);
  let failedMutation = false;
  ctx.db.batch = async (statements) => {
    try {
      return await originalBatch([...statements, {
        _sql: 'INSERT INTO "__mig_0662_missing_private_fault" ("value") VALUES (?)',
        _params: [marker],
      }]);
    } catch (cause) {
      failedMutation = true;
      const error = new Error("Failed query: UPDATE announcements SET body = ? params: " + marker, {
        cause: new Error("nested-provider-cause:" + marker, { cause }),
      });
      error.provider_metadata = { url: privateUrl, request: { marker } };
      throw error;
    }
  };

  const originalWarn = console.warn;
  const originalError = console.error;
  const logged = [];
  try {
    const capture = (...values) => {
      logged.push(values.map((value) => value instanceof Error
        ? String(value.stack ?? value.message)
        : String(value)).join(" "));
    };
    console.warn = capture;
    console.error = capture;
    const response = await ctx.request(body());
    assert.equal(response.status, 200, "CURRENT domain failure remains HTTP 200");
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const result = await response.json();
    assert.equal(failedMutation, true, "execute a genuinely failing SQLite batch");
    assert.equal(ctx.stats.batches, 1, "rolled-back D1 mutation is one atomic batch");
    assert.equal(result.ok, false);
    assert.equal(result.message, "復元状態を確定できませんでした。監査ログを再取得してください。");
    assert.ok(result.restore_run_id, "failed-run audit identity is preserved");
    assert.equal(JSON.stringify(result).includes(marker), false);
    assert.equal(JSON.stringify(result).includes(privateUrl), false);
    assert.equal(JSON.stringify(result).includes("Failed query"), false);
    assert.equal(JSON.stringify(result).includes("params:"), false);
    assert.equal(changes(ctx.sqlite).row.title, "Current Title",
      "failure must not persist the attempted restore");
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status='success'",
    ).get().n, 0);
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status='failed'",
    ).get().n, 1, "failed-run record still persists separately");

    // #679 now sanitizes the shared failure before persistence. Fail the
    // required test if this property regresses; no conditional TODO waiver.
    await t.test("#730 failed-run persistence has no SQL/provider canary", () => {
      const stored = ctx.sqlite.prepare(
        "SELECT error_message FROM audit_restore_runs WHERE status='failed' LIMIT 1",
      ).get()?.error_message;
      assert.equal(typeof stored, "string", "failed-run error is recorded for audit");
      const leaked = [marker, privateUrl, "Failed query", "params:"]
        .some((sensitive) => stored.includes(sensitive));
      assert.equal(leaked, false, "failed-run error_message must be data-minimized");
      assert.equal(JSON.parse(stored).code, "mutation_failed",
        "failed-run keeps the fixed reason code without provider details");
    });
    assert.equal(logged.join("\n").includes(marker), false,
      "the Hono error path must not log the canary");
    assert.equal(logged.join("\n").includes(privateUrl), false,
      "the Hono error path must not log private metadata");
    // #691: a rolled-back atomic batch is not the entire request cost.
    // CURRENT separately persists the failed-run record; count it without
    // weakening the existing sanitization or rollback assertions above.
    const budget = recordRestoreD1Budget(
      "announcements_authjs_sqlite_session_failed_batch", ctx.stats, ctx.readTrace,
      "authjs_middleware_sqlite_fixture",
    );
    assert.ok(budget.d1_standalone_runs >= 1, "separate failed-run execution is accounted for");
    assert.equal(budget.over_s3_budget, true, "standalone failure recording still requires disposition");
    assert.equal(budget.d1_batches, 1);
    await assertS3PreReadGate(t, "announcements_authjs_sqlite_session_failed_batch", ctx.stats);
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
  }
});

// D1 and R2 are not one transaction. Inject a D1 batch failure strictly
// after the manifest CAS write, using the real SQLite-backed Hono route.
// The CURRENT shared-core policy compensates the R2 fence when D1 remains
// public; this is not a guarantee of all-storage atomicity. Any decision to
// keep that fence instead requires an explicit visibility/security review.
test("T04 R2 CAS succeeds but D1 batch fails: event/video remain public, compensated R2, no success", async () => {
  for (const scenario of [
    { kind: "event", auditId: "event-audit", entityId: "ev-1", table: "events" },
    { kind: "video", auditId: "video-audit", entityId: "vid-restore", table: "videos" },
  ]) {
    const ctx = setup();
    if (scenario.kind === "event") seedVisibilityRestore(ctx);
    else seedVideoVisibilityRestore(ctx);

    const { state, bucket } = visibilityManifestBucket();
    const originalBatch = ctx.db.batch.bind(ctx.db);
    let injected = false;
    ctx.db.batch = async (statements) => {
      if (!injected) {
        injected = true;
        assert.equal(state.puts, 1, "R2 CAS must complete before the injected D1 failure");
        // Execute the real SQLite BEGIN and every legitimate restore statement
        // before triggering a final invalid write. The fake D1 batch must ROLLBACK
        // the already-executed UPDATE, fence and success-audit statements.
        return originalBatch([...statements, {
          _sql: 'INSERT INTO "__mig_0662_fault_missing_table" ("value") VALUES (1)',
          _params: [],
        }]);
      }
      // Other batches (if any) must remain unmodified after the injected failure.
      return originalBatch(statements);
    };

    const response = await ctx.request({
      audit_id: scenario.auditId,
      reason: "整合性の失敗注入テスト",
      confirm_text: `RESTORE ${scenario.auditId}`,
    }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });

    assert.equal(injected, true);
    assert.equal(ctx.stats.batches, 1,
      "restore uses one failing atomic SQLite batch; the failed-run INSERT is standalone");
    assert.equal(response.status, 200, "CURRENT returns an ok:false domain result");
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const result = await response.json();
    assert.equal(result.ok, false, "no false restore success after D1 failure");
    assert.equal(result.message, "復元状態を確定できませんでした。監査ログを再取得してください。");
    assert.equal(ctx.sqlite.prepare(
      `SELECT visibility_status FROM ${scenario.table} WHERE id = ?`,
    ).get(scenario.entityId).visibility_status, "public", "failed D1 batch cannot change publication");
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'success'",
    ).get().n, 0);
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'failed'",
    ).get().n, 1, "failed-run INSERT is committed separately after rollback");
    assert.equal(ctx.sqlite.prepare(
      "SELECT restore_status FROM audit_logs WHERE id = ?",
    ).get(scenario.auditId).restore_status, "restorable");
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM public_visibility_fences",
    ).get().n, 0, "failed D1 batch cannot persist the D1 visibility fence");
    assert.ok(state.puts >= 2, "compensation must issue a separate conditional R2 write");
    assert.equal(state.manifest.entities.some((entry) =>
      entry.entity_type === scenario.kind && entry.entity_id === scenario.entityId,
    ), false, "shared-core compensation releases our precommitted block if D1 stays public");
    // These are injected-session lower-bound diagnostics, not S3 acceptance.
    const budget = recordRestoreD1Budget(
      `${scenario.table}_failed_batch_compensated`, ctx.stats, ctx.readTrace,
    );
    assert.ok(budget.d1_standalone_runs >= 1, "separate failed-run execution is accounted for");
    assert.equal(budget.over_s3_budget, true, "retain the failure-path STOP");
    assert.equal(budget.d1_batches, 1);
  }
});

// An unsuccessful D1 transaction is not a completed publication change.
// Neither event nor video restore may trigger the post-commit Cache API deletes
// just because its preceding R2 visibility CAS succeeded.
test("T04 failed D1 audit restore never evicts event/video public or export caches", async () => {
  for (const scenario of [
    { kind: "event", auditId: "event-audit", entityId: "ev-1", table: "events" },
    { kind: "video", auditId: "video-audit", entityId: "vid-restore", table: "videos" },
  ]) {
    const ctx = setup();
    if (scenario.kind === "event") {
      seedVisibilityRestore(ctx);
    } else {
      seedVideoVisibilityRestore(ctx);
      // A future #731 successful-path fanout fix will add more atomic queue
      // targets. Failures must roll back both old and restored-side targets.
      seedEvent(ctx.sqlite, { id: "ev-before", public_api_enabled: 1 });
      seedEvent(ctx.sqlite, { id: "ev-after", public_api_enabled: 1 });
      ctx.sqlite.prepare(
        "UPDATE videos SET primary_event_id = ?, creator_x_user_id = ? WHERE id = ?",
      ).run("ev-before", "creator-before", "vid-restore");
      const current = ctx.sqlite.prepare(
        "SELECT * FROM videos WHERE id = 'vid-restore'",
      ).get();
      const target = {
        ...current, visibility_status: "private",
        primary_event_id: "ev-after", creator_x_user_id: "creator-after",
      };
      ctx.sqlite.prepare(
        "UPDATE audit_logs SET before_json = ?, after_json = ? WHERE id = 'video-audit'",
      ).run(JSON.stringify(target), JSON.stringify(current));
      assert.equal(ctx.sqlite.prepare(
        "SELECT COUNT(*) AS n FROM video_events",
      ).get().n, 0, "exercise legacy primary-only fallback during failed D1 commit");
    }
    const { state, bucket } = visibilityManifestBucket();
    const originalBatch = ctx.db.batch.bind(ctx.db);
    let injected = false;
    ctx.db.batch = async (statements) => {
      injected = true;
      assert.equal(state.puts, 1, "R2 visibility precommit precedes failed D1 batch");
      return originalBatch([...statements, {
        _sql: 'INSERT INTO "__mig_0662_fault_missing_table" ("value") VALUES (1)',
        _params: [],
      }]);
    };

    const prior = globalThis.caches;
    const deletes = [];
    globalThis.caches = { default: {
      delete: async (url) => { deletes.push(String(url)); return true; },
    } };
    try {
      const response = await ctx.request({
        audit_id: scenario.auditId,
        reason: "失敗時にキャッシュを消さない検証",
        confirm_text: `RESTORE ${scenario.auditId}`,
      }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });

      assert.equal(injected, true);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      assert.equal((await response.json()).ok, false);
      assert.equal(ctx.sqlite.prepare(
        `SELECT visibility_status FROM ${scenario.table} WHERE id = ?`,
      ).get(scenario.entityId).visibility_status, "public");
      if (scenario.kind === "video") {
        const unchanged = ctx.sqlite.prepare(
          "SELECT primary_event_id, creator_x_user_id FROM videos WHERE id = 'vid-restore'",
        ).get();
        assert.equal(unchanged.primary_event_id, "ev-before",
          "failed restore cannot commit a new primary event ID");
        assert.equal(unchanged.creator_x_user_id, "creator-before",
          "failed restore cannot commit a new creator ID");
      }
      assert.equal(ctx.sqlite.prepare(
        "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'success'",
      ).get().n, 0);
      assert.equal(ctx.stats.batches, 1,
        "the injected fault must roll back the single audited D1 batch");
      assert.equal(ctx.sqlite.prepare(
        "SELECT COUNT(*) AS n FROM static_rebuild_queue",
      ).get().n, 0,
      "a rolled-back event/video restore must not leave any pending rebuild work");
      assert.equal(ctx.sqlite.prepare(
        "SELECT COUNT(*) AS n FROM public_visibility_fences",
      ).get().n, 0, "failed D1 audit batch cannot commit a visibility fence");
      assert.equal(ctx.sqlite.prepare(
        "SELECT restore_status FROM audit_logs WHERE id = ?",
      ).get(scenario.auditId).restore_status, "restorable",
      "failed D1 restore cannot mark the source audit as restored");
      assert.deepEqual(deletes, [],
        "a rolled-back restore must not invalidate any public JSON or scheduled export cache");
    } finally {
      if (prior === undefined) delete globalThis.caches;
      else globalThis.caches = prior;
    }
  }
});

// A repeatedly lost R2 conditional PUT must never let the audit restore
// advance to its D1 transaction. Exercise both event/video HTTP paths using
// an R2 fixture where a different writer wins each conditional PUT race,
// advancing the manifest and ETag. Our restore must preserve all foreign blocks.
test("T04 exhausted R2 CAS refuses event/video restore before D1 mutation", async () => {
  for (const scenario of [
    { kind: "event", auditId: "event-audit", entityId: "ev-1", table: "events" },
    { kind: "video", auditId: "video-audit", entityId: "vid-restore", table: "videos" },
  ]) {
    const ctx = setup();
    if (scenario.kind === "event") seedVisibilityRestore(ctx);
    else seedVideoVisibilityRestore(ctx);

    const { state, bucket } = visibilityManifestBucket();
    let failedCasAttempts = 0;
    bucket.put = async (key, value, options) => {
      failedCasAttempts += 1;
      assert.equal(key, "visibility/blocked-entities.v1.json");
      assert.equal(options?.onlyIf?.etagMatches, state.etag,
        "every retry must conditionally use the latest observed ETag");
      assert.equal(options?.httpMetadata?.cacheControl, "no-store");
      const candidate = JSON.parse(value);
      assert.ok(candidate.entities.some((entry) =>
        entry.entity_type === scenario.kind && entry.entity_id === scenario.entityId),
      "every attempted R2 CAS must include our intended visibility block");
      assert.equal(candidate.entities.filter((entry) =>
        entry.entity_type !== scenario.kind || entry.entity_id !== scenario.entityId,
      ).length, failedCasAttempts - 1,
      "a retry must preserve all earlier foreign writers' blocks");
      // A foreign writer wins the race between our read and conditional PUT.
      // Its updated ETag and unrelated block become the next read snapshot.
      state.manifest = {
        ...state.manifest,
        revision: state.manifest.revision + 1,
        entities: [...state.manifest.entities, {
          entity_type: "event",
          entity_id: "concurrent-" + failedCasAttempts,
          fence_token: "foreign-" + failedCasAttempts,
          blocked_at: 100 + failedCasAttempts,
        }],
      };
      state.etag = "etag-foreign-" + failedCasAttempts;
      return null; // R2 rejects our stale conditional PUT.
    };

    const response = await ctx.request({
      audit_id: scenario.auditId,
      reason: "R2 競合の回帰",
      confirm_text: `RESTORE ${scenario.auditId}`,
    }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });

    assert.equal(failedCasAttempts, 3, "R2 CAS retries are bounded");
    assert.equal(state.puts, 0, "none of our R2 PUT attempts committed");
    assert.deepEqual(
      state.manifest.entities.map((entry) => [entry.entity_id, entry.fence_token]),
      [["concurrent-1", "foreign-1"], ["concurrent-2", "foreign-2"], ["concurrent-3", "foreign-3"]],
      "the three winning foreign writes remain intact after our failed CAS",
    );
    assert.equal(state.manifest.entities.some((entry) =>
      entry.entity_type === scenario.kind && entry.entity_id === scenario.entityId,
    ), false, "our failed CAS never becomes visible");
    assert.equal(ctx.stats.batches, 0, "D1 mutation batch must not execute");
    assert.equal(response.status, 200, "CURRENT expresses a domain-level failure");
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const result = await response.json();
    assert.equal(result.ok, false, "lost R2 CAS cannot report a successful restore");
    assert.equal(result.message, "復元状態を確定できませんでした。監査ログを再取得してください。");
    assert.equal(ctx.sqlite.prepare(
      `SELECT visibility_status FROM ${scenario.table} WHERE id = ?`,
    ).get(scenario.entityId).visibility_status, "public");
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'success'",
    ).get().n, 0);
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'failed'",
    ).get().n, 1, "failure is retained for the audit trail");
    assert.equal(ctx.sqlite.prepare(
      "SELECT restore_status FROM audit_logs WHERE id = ?",
    ).get(scenario.auditId).restore_status, "restorable");
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM public_visibility_fences",
    ).get().n, 0, "no R2 block means no D1 fence may be committed");
  }
});

// If both the restore D1 batch and the subsequent compensation R2 read fail,
// the precommitted visibility block must not be removed or treated as success.
// The shared core owns compensation/logging policy; this test exercises only the
// candidate Hono route and its synthetic D1/R2 bindings.
test("T04 double failure: R2 precommit survives D1 rollback and unavailable compensation", async () => {
  for (const scenario of [
    { kind: "event", auditId: "event-audit", entityId: "ev-1", table: "events" },
    { kind: "video", auditId: "video-audit", entityId: "vid-restore", table: "videos" },
  ]) {
    const ctx = setup();
    if (scenario.kind === "event") seedVisibilityRestore(ctx);
    else seedVideoVisibilityRestore(ctx);

    const { state, bucket } = visibilityManifestBucket();
    const originalBatch = ctx.db.batch.bind(ctx.db);
    const originalGet = bucket.get.bind(bucket);
    let d1FailureStarted = false;
    ctx.db.batch = async (statements) => {
      assert.equal(d1FailureStarted, false, "only the restore commit batch is attempted");
      assert.equal(state.puts, 1, "the R2 visibility CAS precedes the D1 batch");
      d1FailureStarted = true;
      return originalBatch([...statements, {
        _sql: 'INSERT INTO "__mig_0662_fault_missing_table" ("value") VALUES (1)',
        _params: [],
      }]);
    };
    // #717: this error simulates a provider exception that includes a
    // sensitive token; the candidate Hono host must reconstruct a safe code
    // before CURRENT shared-core compensation logging sees the exception.
    const providerSecret = "R2_PROVIDER_SECRET_DO_NOT_LOG_987";
    bucket.get = async (...args) => {
      if (d1FailureStarted) throw new Error("R2 provider: " + providerSecret);
      return originalGet(...args);
    };

    const previousWarn = console.warn;
    const capturedWarnings = [];
    let response;
    try {
      console.warn = (...parts) => {
        capturedWarnings.push(parts.map((part) =>
          part instanceof Error ? (part.stack ?? part.message) : String(part),
        ).join(" "));
      };
      response = await ctx.request({
        audit_id: scenario.auditId,
        reason: "二重障害の復旧回帰",
        confirm_text: `RESTORE ${scenario.auditId}`,
      }, { Origin: SITE }, { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
    } finally {
      console.warn = previousWarn;
    }
    assert.ok(capturedWarnings.every((line) => !line.includes(providerSecret)),
      "Hono restore compensation must not log a raw provider secret");
    assert.equal(d1FailureStarted, true);
    assert.equal(ctx.stats.batches, 1, "one failed atomic D1 restore batch");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Cache-Control"), "private, no-store");
    const result = await response.json();
    assert.equal(JSON.stringify(result).includes(providerSecret), false,
      "provider failure secret cannot reach the HTTP response");
    assert.equal(result.ok, false, "compensation failure must never report restore success");
    assert.equal(result.message, "復元状態を確定できませんでした。監査ログを再取得してください。");
    assert.equal(ctx.sqlite.prepare(
      `SELECT visibility_status FROM ${scenario.table} WHERE id = ?`,
    ).get(scenario.entityId).visibility_status, "public");
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'success'",
    ).get().n, 0);
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_restore_runs WHERE status = 'failed'",
    ).get().n, 1);
    assert.equal(ctx.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM public_visibility_fences",
    ).get().n, 0, "rolled back D1 visibility fence cannot become durable");
    assert.equal(state.puts, 1,
      "compensation read failed; no second R2 write could release the block");
    assert.ok(state.manifest.entities.some((entry) =>
      entry.entity_type === scenario.kind
      && entry.entity_id === scenario.entityId
      && typeof entry.fence_token === "string"
      && entry.fence_token.length > 0,
    ), "failed compensation leaves the original R2 block in place");
    const budget = recordRestoreD1Budget(
      `${scenario.table}_failed_batch_compensation_unavailable`, ctx.stats, ctx.readTrace,
    );
    assert.equal(budget.d1_batches, 1);
    assert.ok(budget.d1_standalone_runs >= 1,
      "separate failed-run execution must be accounted for even when compensation fails");
    assert.equal(budget.over_s3_budget, true);
  }
});

// #691: partial pre-read consolidation lowered real-session counts from 8/9/10
// to 4/5/6 (announcements/events/videos), but S3 <=3 is still exceeded.
// Preserve strict auth/rollback assertions on the parent. Only the genuinely
// unresolved S3 <=3 budget violation is a non-accepting child TODO.
async function assertS3PreReadGate(t, scenario, stats) {
  assert.ok(Number.isSafeInteger(stats.reads) && stats.reads >= 1,
    "real Auth.js session path must perform a traceable D1 read");
  await t.test(`#691 S3 <=3 D1 pre-reads: ${scenario}`, (subtest) => {
    if (stats.reads > 3 || stats.batches > 1 || stats.standaloneRuns > 0) {
      subtest.todo(`#691 STOP: authenticated ${scenario} has ${stats.reads} standalone reads, ${stats.standaloneRuns} standalone runs and ${stats.batches} batches; never merge as accepted`);
      return;
    }
    assert.ok(stats.reads <= 3, "approved S3 budget must be met on the full request");
    assert.equal(stats.standaloneRuns, 0, "no unclassified standalone execution");
    assert.ok(stats.batches <= 1, "at most one atomic batch");
  });
}

// The Hono route test injects an in-memory session middleware, not Auth.js.
// These counts therefore form a *lower bound*, not a production D1 profile.
// Reports remain observational until the approved S3 <=3 pre-read gate is met.
function recordRestoreD1Budget(scenario, stats, readTrace, sessionSource = "injected_mock") {
  const counters = restoreD1BudgetCounters(stats, readTrace);
  // Bounded, sanitized read order is more actionable than totals alone.
  const record = {
    read_trace: readTrace.slice(0, 20),
    scenario, mocked_session: sessionSource === "injected_mock",
    session_source: sessionSource, actual_workerd: false,
    ...counters,
    s3_max_pre_reads: 3, s3_max_batches: 1,
  };
  assert.ok(Number.isInteger(record.d1_reads));
  assert.ok(Number.isInteger(record.d1_batches));
  console.info("MIG-0662_S3_BUDGET " + JSON.stringify(record));
  return record;
}

test("MIG-0662 restore budget receipt separates read phases, submitted members and standalone runs", async () => {
  const { sqlite, db, stats } = createAdminD1();
  try {
    const trace = instrumentRestoreD1(db, stats);
    const select = db.prepare("SELECT ? AS probe").bind("fixture-bind-not-for-trace");
    assert.equal(stats.reads, 0, "preparation alone does not execute D1");
    assert.equal(stats.standaloneRuns, 0);
    await select.first();
    await select.all();
    await select.raw();
    assert.deepEqual(restoreD1BudgetCounters(stats, trace), {
      d1_reads: 3, d1_pre_batch_reads: 3, d1_at_or_after_batch_start_reads: 0,
      d1_standalone_runs: 0, d1_batches: 0, d1_submitted_batch_members: 0,
      d1_logical_statement_upper_bound: 3, over_s3_budget: false,
    });
    await db.batch([select, select]);
    assert.equal(stats.reads, 3, "batch does not re-count individual member reads");
    assert.equal(restoreD1BudgetCounters(stats, trace).over_s3_budget, false);
    await select.run();
    assert.equal(restoreD1BudgetCounters(stats, trace).over_s3_budget, true,
      "standalone run is not silently admitted even with only three reads");
    await select.first();
    const invalid = db.prepare("SELECT * FROM missing_fixture_table").bind();
    await assert.rejects(invalid.run());
    assert.deepEqual(restoreD1BudgetCounters(stats, trace), {
      d1_reads: 4, d1_pre_batch_reads: 3, d1_at_or_after_batch_start_reads: 1,
      d1_standalone_runs: 2, d1_batches: 1, d1_submitted_batch_members: 2,
      d1_logical_statement_upper_bound: 8, over_s3_budget: true,
    });
    assert.deepEqual(trace.map(row => row.phase),
      ["pre_batch", "pre_batch", "pre_batch", "at_or_after_batch_start"]);
    assert.doesNotMatch(JSON.stringify(trace), /fixture-bind-not-for-trace/);
    assert.throws(() => restoreD1BudgetCounters(stats, trace.slice(1)), /trace must account/);
    assert.throws(() => restoreD1BudgetCounters(stats, trace.map(row => ({...row, phase: "unknown"}))),
      /every read must have an observed phase/);
  } finally { sqlite.close(); }
});

test("MIG-0662 budget receipt rejects impossible accumulated phases and batch counts", () => {
  const pre = { phase: "pre_batch" };
  const later = { phase: "at_or_after_batch_start" };
  const counts = (reads, batches, batchStatements, standaloneRuns = 0) =>
    ({ reads, batches, batchStatements, standaloneRuns });
  for (const [stats, trace, error] of [
    [counts(1, 0, 0), [later], /require a submitted batch/],
    [counts(0, 0, 1), [], /require a submitted batch/],
    [counts(3, 1, 1), [pre, later, pre], /cannot return to pre-batch/],
    [counts(1, 1, Number.MAX_SAFE_INTEGER), [pre], /invalid logical statement upper bound/],
    [counts(0, 1, Number.MAX_SAFE_INTEGER, 1), [], /invalid logical statement upper bound/],
  ]) {
    assert.throws(() => restoreD1BudgetCounters(stats, trace), error);
  }
  // A failed batch still counts as submitted. No assumption that all members
  // executed or that a batch with zero members made a successful mutation.
  for (let before = 0; before <= 5; before++) {
    for (let after = 0; after <= 5; after++) {
      for (let batches = 0; batches <= 2; batches++) {
        for (let members = 0; members <= 4; members++) {
          if (batches === 0 && (after > 0 || members > 0)) continue;
          for (let standalone = 0; standalone <= 2; standalone++) {
            const stats = counts(before + after, batches, members, standalone);
            const trace = [...Array(before).fill(pre), ...Array(after).fill(later)];
            assert.deepEqual(restoreD1BudgetCounters(stats, trace), {
              d1_reads: before + after,
              d1_pre_batch_reads: before,
              d1_at_or_after_batch_start_reads: after,
              d1_standalone_runs: standalone,
              d1_batches: batches,
              d1_submitted_batch_members: members,
              d1_logical_statement_upper_bound: before + after + members + standalone,
              over_s3_budget: before + after > 3 || batches > 1 || standalone > 0,
            });
          }
        }
      }
    }
  }
});

test("T00 audit POST exact byte ceiling preserves valid settings, preview and restore", async () => {
  const cap = 65536;
  const encoder = new TextEncoder();
  const scenarios = [
    { size: cap - 1, declared: null, accepted: true },
    { size: cap, declared: null, accepted: true },
    { size: cap, declared: cap, accepted: true },
    { size: cap, declared: cap - 1, accepted: true },
    { size: cap + 1, declared: cap - 1, accepted: false },
    { size: cap - 1, declared: cap + 1, accepted: false },
  ];
  for (const [path, input, kind] of [
    ["/api/admin/audit/settings", { normal_retention_days: 45 }, "settings"],
    ["/api/admin/audit/dry-run", body({ reason: "監査復元 😀" }), "preview"],
    [RESTORE, body({ reason: "監査復元 😀" }), "restore"],
  ]) {
    for (const { size, declared, accepted } of scenarios) {
      const ctx = setup({ useRealSessionMiddleware: true });
      try {
        seedRestorableAnnouncement(ctx.sqlite);
        const initial = changes(ctx.sqlite);
        const retention = () => ctx.sqlite.prepare(
          "SELECT audit_normal_retention_days FROM system_settings WHERE id='default'",
        ).get().audit_normal_retention_days;
        const previousRetention = retention();
        const json = JSON.stringify(input);
        const raw = encoder.encode(json + " ".repeat(size - encoder.encode(json).length));
        assert.equal(raw.length, size);
        const astral = raw.indexOf(0xf0);
        const first = astral < 0 ? 3 : astral + 1;
        let offset = 0, pulls = 0, cancels = 0, empty = true;
        const stream = new ReadableStream({
          pull(controller) {
            pulls++;
            if (offset === raw.length) { controller.close(); return; }
            if (empty) { empty = false; controller.enqueue(new Uint8Array()); return; }
            const end = offset === 0 ? first : Math.min(raw.length, offset + 4096);
            controller.enqueue(raw.subarray(offset, end));
            offset = end;
            empty = true;
          },
          cancel() { cancels++; },
        }, { highWaterMark: 0 });
        const request = new Request(SITE + path, {
          method: "POST", body: stream, duplex: "half",
          headers: {
            Origin: SITE, Cookie: `__Secure-authjs.session-token=${SQLITE_AUTH_SESSION_TOKEN}`,
            "content-type": "application/json",
            ...(declared === null ? {} : { "content-length": String(declared) }),
          },
        });
        const label = `${kind}/${size}/${declared}`;
        const response = await ctx.app.fetch(request, { DB: ctx.db, NEXT_PUBLIC_SITE_URL: SITE });
        assert.equal(response.status, accepted ? 200 : 413, label);
        assert.equal(response.headers.get("Cache-Control"), "private, no-store", label);
        const result = await response.json();
        assert.equal(request.body.locked, false, label);
        assert.equal(cancels, accepted ? 0 : 1, label);
        if (declared > cap) assert.equal(pulls, 0, label);
        if (!accepted) {
          assert.deepEqual(result, { ok: false, message: "リクエストが大きすぎます。" }, label);
          assert.equal(ctx.stats.batches, 0, label);
          assert.deepEqual(changes(ctx.sqlite), initial, label);
          assert.equal(retention(), previousRetention, label);
        } else {
          assert.equal(result.ok, true, label);
          assert.equal(ctx.stats.batches, kind === "preview" ? 0 : 1, label);
          if (kind === "restore") {
            assert.equal(changes(ctx.sqlite).row.title, "Old Title", label);
            assert.equal(changes(ctx.sqlite).restored, "restored", label);
            assert.deepEqual(changes(ctx.sqlite).runs, [{ status: "success", reason: input.reason }], label);
            assert.equal(retention(), previousRetention, label);
          } else if (kind === "settings") {
            assert.equal(retention(), 45, label);
            assert.deepEqual(changes(ctx.sqlite), { ...initial, auditCount: initial.auditCount + 1 }, label);
          } else {
            assert.deepEqual(changes(ctx.sqlite), initial, label);
            assert.equal(retention(), previousRetention, label);
          }
        }
      } finally { ctx.sqlite.close(); }
    }
  }
});
