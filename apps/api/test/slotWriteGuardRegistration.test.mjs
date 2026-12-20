// MIG-0656 U02c-1b/U03g: D-15-10 guard registration and mounted slot-write reachability.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { manageRoutes } from "../src/routes/manage/index.ts";
import { createAdminD1, seedBase } from "./helpers/sqliteD1.mjs";
import { SLOT_GENERATE_CHUNK_SCOPE_SQL } from "../src/routes/manage/slotGeneratedChunk.ts";
import { SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL } from "../src/routes/manage/slotAvailableDeleteChunkSnapshot.ts";
import { SLOT_BATCH_WRITE_SNAPSHOT_SQL } from "../src/routes/manage/slotWriteScopedRead.ts";
import { SLOT_BATCH_RELEASE_SNAPSHOT_SQL } from "../src/routes/manage/slotWriteGroupSnapshot.ts";
import { SLOT_SINGLE_RELEASE_SNAPSHOT_SQL } from "../src/routes/manage/slotSingleReleaseSnapshot.ts";


const SITE = "https://app.flamenode.example";
const CANDIDATES = [
  ["POST", "/api/manage/events/ev-1/slots/batch-delete"],
  ["POST", "/api/manage/events/ev-1/slots/batch-release"],
  ["POST", "/api/manage/events/ev-1/slots/generate-chunk"],
  ["POST", "/api/manage/events/ev-1/slots/delete-available-chunk"],
  ["PATCH", "/api/manage/events/ev-1/slots/labels"],
  ["DELETE", "/api/manage/events/ev-1/slots/a"],
  ["POST", "/api/manage/events/ev-1/slots/a/release"],
  ["POST", "/api/manage/events/ev-1/slots/a/force-release-submitted"],
  ["POST", "/api/manage/events/ev-1/slots/a/release-video-keep-reservation"],
];

const content = readFileSync(new URL("../src/routes/manage/index.ts", import.meta.url), "utf8");
const make = () => {
  let dbPrepares = 0;
  const app = new Hono();
  app.route("/api/manage", manageRoutes);
  const perform = (method, path, origin, siteUrl = SITE) => app.request(
    SITE + path,
    {
      method, headers: origin === null ? {} : { Origin: origin },
      body: JSON.stringify({slot_ids:["a"],label:"ok"}),
    },
    {
      DB: {prepare() { dbPrepares++; throw new Error("DB must not be read before origin"); }},
      NEXT_PUBLIC_SITE_URL: siteUrl,
    },
  );
  return { perform, getDbPrepares: () => dbPrepares };
};

test("MIG-0656 U02c-1b: D-15-10 nine slot write methods use Origin before any session/D1 lookup", async () => {
  const t = make();
  for (const [method,path] of CANDIDATES) {
    for (const origin of ["https://evil.example", null]) {
      const res = await t.perform(method,path,origin);
      assert.equal(res.status,403,method+" "+path);
      assert.equal((await res.json()).reason,"invalid_origin");
      assert.equal(res.headers.get("Cache-Control"),"private, no-store");
    }
  }
  assert.equal(t.getDbPrepares(),0);
});

test("MIG-0656 U03g: valid Origin without Auth.js session rejects before any D1 read", async () => {
  const t = make();
  for (const [method, path] of CANDIDATES) {
    const res = await t.perform(method, path, SITE);
    assert.equal(res.status, 401, method + " " + path);
    assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  }
  assert.equal(t.getDbPrepares(), 0);
});

test("MIG-0656 U02c-1b: missing site origin fails closed before D1", async () => {
  const t = make();
  for (const [method,path] of CANDIDATES) {
    const missing = await t.perform(method,path,SITE,"");
    assert.equal(missing.status,503);
    assert.equal((await missing.json()).reason,"origin_verification_unavailable");
  }
  assert.equal(t.getDbPrepares(),0);
});

test("MIG-0656 U02c-1b: all 9 slot write handlers are mounted with scoped guards", () => {
  assert.match(content,/const slotWritePaths = \[/);
  assert.ok(content.includes("const singleSlotDeletePath = \"/events/:id/slots/:slotId\""));
  for (const suffix of ["/events/:id/slots/batch-delete","/events/:id/slots/batch-release","/events/:id/slots/labels","/events/:id/slots/:slotId/release","/events/:id/slots/generate-chunk","/events/:id/slots/delete-available-chunk"]) {
    assert.ok(content.includes(suffix));
  }
  for (const suffix of ["/events/:id/slots/:slotId/force-release-submitted", "/events/:id/slots/:slotId/release-video-keep-reservation"]) {
    assert.ok(content.includes(suffix));
  }
  for (const router of [
    "slotGeneratedChunkRoutes",
    "slotAvailableDeleteChunkRoutes",
    "slotBatchReservedReleaseRoutes",
    "slotBatchLabelWriteRoutes",
    "slotBatchAvailableDeleteRoutes",
    "slotSingleReleaseRoutes",
    "slotSubmittedDangerRoutes",
  ]) {
    assert.match(content, new RegExp(`manageRoutes\\.route\\("/events/:id/slots",\\s*${router}\\)`));
  }
  assert.match(content,/const scopedWritePaths = \[\.\.\.playlistWritePaths, \.\.\.slotWritePaths, \.\.\.submittedDangerWritePaths\]/);
  assert.equal((content.match(/for \(const path of scopedWritePaths\)/g)||[]).length,2);
});


const PARENT_GUARDED_MOUNTED_PATHS = CANDIDATES;
const EXPECTED_HANDLER_STATUS_WITHOUT_SLOTS_TABLE = new Map([
  ["POST /api/manage/events/ev-1/slots/batch-delete", 400],
  ["POST /api/manage/events/ev-1/slots/batch-release", 400],
  ["POST /api/manage/events/ev-1/slots/generate-chunk", 400],
  ["POST /api/manage/events/ev-1/slots/delete-available-chunk", 400],
  ["PATCH /api/manage/events/ev-1/slots/labels", 400],
  ["DELETE /api/manage/events/ev-1/slots/a", 503],
  ["POST /api/manage/events/ev-1/slots/a/release", 503],
  ["POST /api/manage/events/ev-1/slots/a/force-release-submitted", 503],
  ["POST /api/manage/events/ev-1/slots/a/release-video-keep-reservation", 503],
]);

/**
 * Drive all nine actual manageRoutes write handlers through the real secure
 * Auth.js database-session cookie and SQLite-backed D1 parent stack. The
 * fixture intentionally has no slots table and sends no body: handlers stop
 * at validation or their first bounded read, while batch/audit/queue effects
 * must remain zero. This proves parent-guard reachability, not write acceptance.
 */
function realAuthHarness() {
  const { db, sqlite, stats } = createAdminD1();
  seedBase(sqlite);
  sqlite.exec('CREATE TABLE "session" ("sessionToken" TEXT PRIMARY KEY, "userId" TEXT, "expires" INTEGER)');
  sqlite.exec("CREATE TABLE event_staff (event_id TEXT, x_user_id TEXT, permission_preset TEXT, custom_permission_keys_json TEXT)");
  const token = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  sqlite.prepare('INSERT INTO "session" ("sessionToken", "userId", "expires") VALUES (?, ?, ?)')
    .run(token, "admin-1", Date.now() + 60_000);
  const app = new Hono();
  app.route("/api/manage", manageRoutes);
  const request = (method, path, override = {}) => app.request(SITE + path, {
    method,
    headers: {
      Origin: SITE,
      Cookie: "__Secure-authjs.session-token=" + token,
      ...(override.headers ?? {}),
    },
    ...(override.body === undefined ? {} : { body: override.body }),
  }, { DB: db, NEXT_PUBLIC_SITE_URL: SITE });
  const effects = () => ({
    batches: stats.batches,
    audits: sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n,
    queue: sqlite.prepare("SELECT COUNT(*) AS n FROM static_rebuild_queue").get().n,
  });
  return { db, sqlite, stats, request, effects, token };
}

test("MIG-0656 U03g-3: signed-in requests with unconfigured site Origin fail before D1", async () => {
  const h = realAuthHarness();
  try {
    const app = new Hono();
    app.route("/api/manage", manageRoutes);
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      const before = h.stats.prepares;
      const res = await app.request(SITE + path, {
        method,
        headers: { Origin: SITE, Cookie: "__Secure-authjs.session-token=" + h.token },
      }, { DB: h.db, NEXT_PUBLIC_SITE_URL: "" });
      assert.equal(res.status, 503, path);
      assert.equal((await res.json()).reason, "origin_verification_unavailable");
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
      assert.equal(h.stats.prepares, before, path + ": unavailable site must not touch D1");
    }
    assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
  } finally { h.sqlite.close(); }
});

test("MIG-0656 U03g-3: signed-in requests with a missing D1 binding return 503, never 401", async () => {
  const h = realAuthHarness();
  try {
    const app = new Hono();
    app.route("/api/manage", manageRoutes);
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      const res = await app.request(SITE + path, {
        method,
        headers: { Origin: SITE, Cookie: "__Secure-authjs.session-token=" + h.token },
      }, { NEXT_PUBLIC_SITE_URL: SITE });
      assert.equal(res.status, 503, path);
      assert.deepEqual(await res.json(), { error: "database_unavailable" });
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    }
    assert.equal(h.stats.prepares, 0);
    assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
  } finally { h.sqlite.close(); }
});

test("MIG-0656 U03g-2: hostile Origin with a valid Auth.js cookie aborts before the session D1 lookup", async () => {
  const h = realAuthHarness();
  try {
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      const before = h.stats.prepares;
      const res = await h.request(method, path, { headers: { Origin: "https://evil.example" } });
      assert.equal(res.status, 403, path);
      assert.equal((await res.json()).reason, "invalid_origin");
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
      assert.equal(h.stats.prepares, before, path + ": session D1 must not be consulted");
    }
    assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
  } finally { h.sqlite.close(); }
});

test("MIG-0656 U03g: real Auth.js session + accepted TOS passes both guards into mounted handlers", async () => {
  const h = realAuthHarness();
  try {
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      const res = await h.request(method, path);
      assert.equal(res.status, EXPECTED_HANDLER_STATUS_WITHOUT_SLOTS_TABLE.get(method + " " + path), path + ": reaches mounted handler");
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    }
    assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
  } finally { h.sqlite.close(); }
});

test("MIG-0656: all five empty-body routes reject malformed or oversized input before any target read", async () => {
  const h = realAuthHarness();
  try {
    for (const [method, path] of CANDIDATES.filter(([, route]) =>
      /(?:delete-available-chunk|\/a|\/release|force-release-submitted|release-video-keep-reservation)$/.test(route))) {
      for (const [body, expected] of [
        ['{"slot_id":"different"}', 400], ["null", 400], ["[]", 400], ["{", 400],
        [" ".repeat(65_536) + "{}", 413],
      ]) {
        const before = h.stats.reads;
        const response = await h.request(method, path, { body, headers: { "content-type": "application/json" } });
        assert.equal(response.status, expected, method + " " + path);
        assert.equal(response.headers.get("Cache-Control"), "private, no-store");
        assert.equal(h.stats.reads - before, 2, "session and admission reads only");
      }
      for (const body of [undefined, "", " { } "]) {
        const response = await h.request(method, path + (path.endsWith("-chunk") ? "?operationId=op" : ""), { body });
        assert.equal(response.status, 503, "accepted empty body reaches the missing target table");
      }
    }
    assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
  } finally { h.sqlite.close(); }
});

test("MIG-0656 U03g: real Auth.js session enforces CURRENT TOS and latest major consent", async () => {
  const h = realAuthHarness();
  try {
    h.sqlite.prepare('UPDATE "user" SET is_tos_accepted=0 WHERE id=?').run("admin-1");
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      const res = await h.request(method, path);
      assert.equal(res.status, 403, path);
      assert.equal((await res.json()).reason, "tos_required");
    }
    h.sqlite.prepare('UPDATE "user" SET is_tos_accepted=1 WHERE id=?').run("admin-1");
    h.sqlite.prepare('INSERT INTO terms_versions (id, severity, published_at, updated_at) VALUES (?,?,?,?)')
      .run("current-major", "major", 1000, 1000);
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      const res = await h.request(method, path);
      assert.equal(res.status, 403, path);
      assert.equal((await res.json()).reason, "tos_reaccept_required");
    }
    h.sqlite.prepare('UPDATE "user" SET accepted_terms_version_id=? WHERE id=?')
      .run("current-major", "admin-1");
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      assert.equal((await h.request(method, path)).status, EXPECTED_HANDLER_STATUS_WITHOUT_SLOTS_TABLE.get(method + " " + path), path);
    }
    assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
  } finally { h.sqlite.close(); }
});

test("MIG-0656 U03g: real banned/expired sessions cannot reach guarded mounted writes", async () => {
  const h = realAuthHarness();
  try {
    h.sqlite.prepare('UPDATE "user" SET is_banned=1 WHERE id=?').run("admin-1");
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      assert.equal((await h.request(method, path)).status, 403, path);
    }
    h.sqlite.prepare('UPDATE "user" SET is_banned=0 WHERE id=?').run("admin-1");
    h.sqlite.prepare('UPDATE "session" SET expires=? WHERE sessionToken=?')
      .run(Date.now() - 60_000, h.token);
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      assert.equal((await h.request(method, path)).status, 401, path);
    }
    assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
  } finally { h.sqlite.close(); }
});

test("MIG-0656 main reconciliation: preserve MIG-0654 staff write routes, dual contract exports, and mounted slot routes", async () => {
  const index = readFileSync(new URL("../src/routes/manage/index.ts", import.meta.url), "utf8");
  const barrel = readFileSync(new URL("../../../packages/contracts/src/index.ts", import.meta.url), "utf8");
  assert.match(index, /const staffWritePaths = \["\/events\/:id\/staff", "\/events\/:id\/staff\/:staffId", "\/events\/:id\/owner-transfer"\]/);
  assert.match(index, /for \(const path of staffWritePaths\)[\s\S]*?originGuardMiddleware/);
  assert.match(index, /for \(const path of staffWritePaths\)[\s\S]*?writeGuardMiddleware[\s\S]*?dbMiddleware/);
  assert.match(index, /registerStaffWriteRoutes\(manageRoutes\)/);
  assert.match(index, /manageRoutes\.route\("\/events\/:id\/staff", manageStaffRoutes\)/);
  assert.match(barrel, /export \* from "\.\/manageStaffWrite\.ts"/);
  assert.match(barrel, /export \* from "\.\/slotAdminWrite\.ts"/);
  assert.match(index, /manageRoutes\.route\("\/events\/:id\/slots", slotBatchAvailableDeleteRoutes\)/);
  assert.match(index, /manageRoutes\.route\("\/events\/:id\/slots", slotSubmittedDangerRoutes\)/);
});

test("MIG-0656: SA-058 through SA-064 scoped read failures keep fixed private responses even if diagnostics fail", async () => {
  const cases = [
    ["POST", "/generate-chunk?operationId=op", { mode: "count", count: 1, start_index: 1 },
      SLOT_GENERATE_CHUNK_SCOPE_SQL, "枠の生成", "[MIG-0656] SA-058 generated chunk failed"],
    ["POST", "/delete-available-chunk?operationId=op", undefined,
      SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL, "空き枠の削除", "[MIG-0656] SA-059 one-chunk deletion failed"],
    ["DELETE", "/a", undefined,
      SLOT_BATCH_WRITE_SNAPSHOT_SQL, "枠の削除", "[MIG-0656] slot batch available delete failed"],
    ["POST", "/batch-delete", { slot_ids: ["a"] },
      SLOT_BATCH_WRITE_SNAPSHOT_SQL, "枠の削除", "[MIG-0656] slot batch available delete failed"],
    ["POST", "/batch-release", { slot_ids: ["a"] },
      SLOT_BATCH_RELEASE_SNAPSHOT_SQL, "予約枠の解放", "[MIG-0656] batch reserved release failed"],
    ["PATCH", "/labels", { slot_ids: ["a"], label: "ok" },
      SLOT_BATCH_WRITE_SNAPSHOT_SQL, "枠の更新", "[MIG-0656] slot labels update failed"],
    ["POST", "/a/release", undefined,
      SLOT_SINGLE_RELEASE_SNAPSHOT_SQL, "予約枠の解放", "[MIG-0656] single reserved release failed"],
  ];
  const faults = [
    [() => new Error("provider private-canary"), 503],
    [() => new Error("malformed JSON: private-canary"), 409],
    [() => new Error("UNIQUE constraint failed: private-canary"), 409],
    [() => new Proxy(new Error("private-canary"), {
      getPrototypeOf() { throw new Error("private-canary"); },
    }), 503],
    [() => new Proxy(new Error("private-canary"), {
      get(target, key, receiver) {
        if (key === "message") throw new Error("private-canary");
        return Reflect.get(target, key, receiver);
      },
    }), 503],
  ];
  for (const [method, suffix, body, snapshotSql, prefix, diagnostic] of cases) {
    for (const [fault, status] of faults) {
      for (const sinkThrows of [false, true]) {
        const h = realAuthHarness();
        const originalError = console.error;
        const originalPrepare = h.db.prepare;
        let injected = 0, diagnostics = [];
        try {
          h.db.prepare = (sql) => {
            if (sql === snapshotSql) { injected++; throw fault(); }
            return originalPrepare(sql);
          };
          console.error = (...args) => {
            if (args[0] !== diagnostic) return originalError.apply(console, args);
            diagnostics.push(args);
            if (sinkThrows) throw new Error("diagnostic private-canary");
          };
          const app = new Hono();
          app.route("/api/manage", manageRoutes);
          const res = await app.request(SITE + "/api/manage/events/ev-1/slots" + suffix, {
            method,
            headers: { Origin: SITE, Cookie: "__Secure-authjs.session-token=" + h.token,
              ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }, { DB: h.db, NEXT_PUBLIC_SITE_URL: SITE });
          assert.equal(injected, 1, method + " " + suffix + ": reached scoped read");
          assert.equal(res.status, status, method + " " + suffix);
          assert.equal(res.headers.get("Cache-Control"), "private, no-store");
          assert.deepEqual(await res.json(), {
            ok: false, message: prefix + "に失敗しました。再読み込み後にお試しください。",
          });
          assert.deepEqual(diagnostics, [[diagnostic]]);
          assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
        } finally {
          console.error = originalError;
          h.db.prepare = originalPrepare;
          h.sqlite.close();
        }
      }
    }
  }
});

test("MIG-0656: interrupted JSON bodies keep fixed private failure receipts on four mounted slot routes", async () => {
  const cases = [
    ["POST", "/generate-chunk", "枠の生成"],
    ["POST", "/batch-delete", "枠の削除"],
    ["POST", "/batch-release", "予約枠の解放"],
    ["PATCH", "/labels", "枠の更新"],
  ];
  const faults = [
    [false, () => new Error("private-canary")],
    [true, () => new Error("malformed JSON: private-canary")],
    [true, () => new Error("UNIQUE constraint failed: private-canary")],
    [false, () => "private-canary"],
    [true, () => null],
  ];
  for (const [method, suffix, prefix] of cases) {
    const h = realAuthHarness();
    try {
      const path = "/api/manage/events/ev-1/slots" + suffix;
      const app = new Hono();
      app.route("/api/manage", manageRoutes);
      const beforeInvalid = h.stats.reads;
      const malformed = await h.request(method, path, {
        headers: { "Content-Type": "application/json" }, body: "{",
      });
      assert.equal(malformed.status, 400, path);
      assert.deepEqual(await malformed.json(), { ok: false, message: "入力エラー" });
      const guardReads = h.stats.reads - beforeInvalid;
      assert.ok(guardReads <= 3);
      for (const [partial, failure] of faults) {
        let pulls = 0;
        const body = new ReadableStream({
          pull(controller) {
            if (partial && pulls++ === 0) {
              controller.enqueue(new TextEncoder().encode('{"partial":'));
            } else {
              controller.error(failure());
            }
          },
        });
        const before = h.stats.reads;
        const request = new Request(SITE + path, {
          method, headers: { Origin: SITE, Cookie: "__Secure-authjs.session-token=" + h.token,
            "Content-Type": "application/json" }, body, duplex: "half",
        });
        const res = await app.fetch(request, { DB: h.db, NEXT_PUBLIC_SITE_URL: SITE });
        assert.equal(res.status, 503, path);
        assert.equal(res.headers.get("Cache-Control"), "private, no-store");
        assert.deepEqual(await res.json(), {
          ok: false, message: prefix + "に失敗しました。再読み込み後にお試しください。",
        });
        assert.equal(h.stats.reads - before, guardReads, path + ": no scoped read");
        assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
      }
      const oversize = await h.request(method, path, {
        headers: { "Content-Type": "application/json" }, body: " ".repeat(65537),
      });
      assert.equal(oversize.status, 413, path);
      assert.deepEqual(await oversize.json(), { ok: false, message: "リクエストが大きすぎます。" });
      assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
    } finally { h.sqlite.close(); }
  }
});

test("MIG-0656 H2: empty-body slot routes return 503 on stream error and 413 on declared Content-Length > 64KB", async () => {
  const emptyBodyRoutes = CANDIDATES.filter(([, route]) =>
    /(?:delete-available-chunk|\/a|\/release|force-release-submitted|release-video-keep-reservation)$/.test(route));
  assert.equal(emptyBodyRoutes.length, 5);
  for (const [method, path] of emptyBodyRoutes) {
    const h = realAuthHarness();
    try {
      const app = new Hono();
      app.route("/api/manage", manageRoutes);
      for (const partial of [false, true]) {
        let pulls = 0;
        const body = new ReadableStream({
          pull(controller) {
            if (partial && pulls++ === 0) controller.enqueue(new TextEncoder().encode("{"));
            else controller.error(new Error("stream private-canary"));
          },
        });
        const before = h.stats.reads;
        const req = new Request(SITE + path, {
          method,
          headers: {
            Origin: SITE,
            Cookie: "__Secure-authjs.session-token=" + h.token,
            "Content-Type": "application/json",
          },
          body,
          duplex: "half",
        });
        const res = await app.fetch(req, { DB: h.db, NEXT_PUBLIC_SITE_URL: SITE });
        assert.equal(res.status, 503, method + " " + path + " partial=" + partial);
        assert.equal(res.headers.get("Cache-Control"), "private, no-store");
        assert.equal((await res.json()).ok, false);
        assert.equal(h.stats.reads - before, 2, method + " " + path + ": session + admission only");
      }
      const beforeCl = h.stats.reads;
      const clRes = await h.request(method, path, {
        headers: { "Content-Length": "65537", "Content-Type": "application/json" },
        body: "",
      });
      assert.equal(clRes.status, 413, method + " " + path + " Content-Length: 65537");
      assert.equal(clRes.headers.get("Cache-Control"), "private, no-store");
      assert.deepEqual(await clRes.json(), { ok: false, message: "リクエストが大きすぎます。" });
      assert.equal(h.stats.reads - beforeCl, 2, method + " " + path + ": no target read on 413");
      assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
    } finally {
      h.sqlite.close();
    }
  }
});

test("MIG-0656 H3: DELETE on the five static slot subpaths runs writeGuard only once", async () => {
  const staticSlotPaths = [
    "/api/manage/events/ev-1/slots/batch-delete",
    "/api/manage/events/ev-1/slots/batch-release",
    "/api/manage/events/ev-1/slots/labels",
    "/api/manage/events/ev-1/slots/generate-chunk",
    "/api/manage/events/ev-1/slots/delete-available-chunk",
  ];
  const h = realAuthHarness();
  const originalPrepare = h.db.prepare;
  let admissionPrepares = 0;
  try {
    h.db.prepare = (sql) => {
      if (sql.includes("is_tos_accepted")) admissionPrepares++;
      return originalPrepare(sql);
    };
    const app = new Hono();
    app.route("/api/manage", manageRoutes);
    for (const path of staticSlotPaths) {
      const before = admissionPrepares;
      const res = await app.request(SITE + path, {
        method: "DELETE",
        headers: { Origin: SITE, Cookie: "__Secure-authjs.session-token=" + h.token },
      }, { DB: h.db, NEXT_PUBLIC_SITE_URL: SITE });
      assert.equal(admissionPrepares - before, 1, "DELETE " + path + " must execute writeGuard once");
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
    }
    assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
  } finally {
    h.db.prepare = originalPrepare;
    h.sqlite.close();
  }
});

test("MIG-0656 Gap: requireCombinedAdmission fails closed with 503 and performs no fallback D1 read", async () => {
  const h = realAuthHarness();
  const originalPrepare = h.db.prepare;
  let admissionPrepares = 0;
  let fallbackSettingsPrepares = 0;
  try {
    h.db.prepare = (sql) => {
      if (sql.includes("is_tos_accepted")) {
        admissionPrepares++;
        throw new Error("combined admission D1 failure");
      }
      if (sql.includes("FROM system_settings")) fallbackSettingsPrepares++;
      return originalPrepare(sql);
    };
    const app = new Hono();
    app.route("/api/manage", manageRoutes);
    for (const [method, path] of PARENT_GUARDED_MOUNTED_PATHS) {
      const before = admissionPrepares;
      const res = await app.request(SITE + path, {
        method,
        headers: { Origin: SITE, Cookie: "__Secure-authjs.session-token=" + h.token },
      }, { DB: h.db, NEXT_PUBLIC_SITE_URL: SITE });
      assert.equal(res.status, 503, method + " " + path);
      assert.equal(res.headers.get("Cache-Control"), "private, no-store");
      assert.equal((await res.json()).reason, "db_unavailable");
      assert.equal(admissionPrepares - before, 1, method + " " + path + ": no ToS-only retry");
    }
    assert.equal(fallbackSettingsPrepares, 0, "no fallback CostGuard D1 read");
    assert.deepEqual(h.effects(), { batches: 0, audits: 0, queue: 0 });
  } finally {
    h.db.prepare = originalPrepare;
    h.sqlite.close();
  }
});
