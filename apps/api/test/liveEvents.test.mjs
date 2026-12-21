// MIG-0604 U02: RH-020..022 live APIs (CURRENT liveGuard/liveApi contract).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { app } from "../src/app.ts";
import { resetIsolateMicroCacheForTests } from "../src/routes/live/microCache.ts";
import { resetOperationModeCachesForTests } from "../src/routes/live/operationMode.ts";
import { handleLiveApiGet } from "../src/routes/live/events.ts";

function createDb({ failAll = false } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE system_settings (id TEXT PRIMARY KEY, operation_mode TEXT);
    CREATE TABLE events (id TEXT PRIMARY KEY, visibility_status TEXT, slot_visibility_mode TEXT, start_time INTEGER, end_time INTEGER);
    CREATE TABLE slots (id TEXT PRIMARY KEY, event_id TEXT, status TEXT, video_id TEXT, display_name TEXT, start_time INTEGER);
    CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT);
    CREATE TABLE videos (id TEXT PRIMARY KEY, visibility_status TEXT, title TEXT, creator_display_name TEXT, creator_x_user_id TEXT, updated_at INTEGER);
    CREATE TABLE video_events (video_id TEXT, event_id TEXT);
    INSERT INTO system_settings VALUES ('default', 'normal');
    INSERT INTO events VALUES ('ev-1', 'public', 'public_name', 1000, 2000);
    INSERT INTO events VALUES ('ev-anon', 'public', 'anonymous', 1000, 2000);
    INSERT INTO events VALUES ('ev-priv', 'private', 'public_name', 1000, 2000);
    INSERT INTO events VALUES ('ev-empty', 'public', 'public_name', NULL, NULL);
    INSERT INTO x_users VALUES ('u-approved', 'approved');
    INSERT INTO videos VALUES ('v-pub', 'public', 'T1', 'C1', 'u-approved', 50);
    INSERT INTO videos VALUES ('v-priv', 'private', 'T2', 'C2', NULL, 60);
    INSERT INTO slots VALUES ('s1', 'ev-1', 'submitted', 'v-pub', 'Alice', 1);
    INSERT INTO slots VALUES ('s2', 'ev-1', 'reserved', 'v-priv', 'Bob', 2);
    INSERT INTO slots VALUES ('s3', 'ev-1', 'available', NULL, NULL, 3);
    INSERT INTO slots VALUES ('a1', 'ev-anon', 'reserved', 'v-pub', 'Secret', 1);
    INSERT INTO video_events VALUES ('v-pub', 'ev-1');
    INSERT INTO video_events VALUES ('v-priv', 'ev-1');
  `);
  let queries = 0;
  const db = {
    prepare: (sql) => ({
      bind: (...p) => ({
        first: async () => {
          queries += 1;
          if (failAll) throw new Error("boom");
          return sqlite.prepare(sql).get(...p) ?? null;
        },
        all: async () => {
          queries += 1;
          if (failAll) throw new Error("boom");
          return { results: sqlite.prepare(sql).all(...p) };
        },
      }),
    }),
  };
  return { db, sqlite, queries: () => queries };
}

const get = (path, env) => app.request(path, {}, env);

beforeEach(() => {
  resetIsolateMicroCacheForTests();
  resetOperationModeCachesForTests();
});

test("slots: public_name exposes only public video ids; no-store prevents CDN stale privacy", async () => {
  const { db } = createDb();
  const res = await get("/api/live/events/ev-1/slots", { DB: db });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store", "live event bodies must not remain public in CDN caches");
  assert.match(res.headers.get("content-type"), /application\/json/);
  const body = await res.json();
  assert.equal(body.event_id, "ev-1");
  assert.equal(body.truncated, false);
  assert.deepEqual(body.slots, [
    { id: "s1", status: "submitted", video_id: "v-pub", display_name: "Alice" },
    { id: "s2", status: "reserved", video_id: null, display_name: "Bob" },
    { id: "s3", status: "available", video_id: null, display_name: null },
  ]);
});

test("slots: non public_name visibility hides identity", async () => {
  const { db } = createDb();
  const body = await (await get("/api/live/events/ev-anon/slots", { DB: db })).json();
  assert.deepEqual(body.slots, [{ id: "a1", status: "reserved", video_id: null, display_name: null }]);
});

test("slots: event with no slots -> 200 with empty list; private/unknown -> 404 no-store", async () => {
  const { db } = createDb();
  const empty = await get("/api/live/events/ev-empty/slots", { DB: db });
  assert.equal(empty.status, 200);
  assert.deepEqual((await empty.json()).slots, []);
  for (const id of ["ev-priv", "missing"]) {
    const res = await get(`/api/live/events/${id}/slots`, { DB: db });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), { error: "not_found", message: "イベントが見つかりません。" });
  }
});

test("submissions: only public videos, newest first; summary counts slots by status", async () => {
  const { db, sqlite } = createDb();
  sqlite.exec("INSERT INTO videos VALUES ('v-new', 'public', 'T3', 'C3', NULL, 90); INSERT INTO video_events VALUES ('v-new', 'ev-1');");
  const sub = await (await get("/api/live/events/ev-1/submissions", { DB: db })).json();
  assert.deepEqual(sub.submissions.map((s) => s.video_id), ["v-new", "v-pub"]);
  const sum = await (await get("/api/live/events/ev-1/summary", { DB: db })).json();
  assert.equal(sum.open_slots, 1);
  assert.equal(sum.reserved_slots, 1);
  assert.equal(sum.submitted, 1);
  assert.equal(sum.freshness, "ended");
  assert.equal((await (await get("/api/live/events/ev-priv/summary", { DB: db })).json()).error, "not_found");
});

test("submissions: masks rejected creator display_name (case-insensitive X ID)", async () => {
  const { db, sqlite } = createDb();
  sqlite.exec(`
    INSERT INTO x_users VALUES ('u-rejected', 'rejected');
    INSERT INTO videos VALUES ('v-rej', 'public', 'T-Rej', 'HiddenName', 'U-REJECTED', 95);
    INSERT INTO video_events VALUES ('v-rej', 'ev-1');
  `);
  const sub = await (await get("/api/live/events/ev-1/submissions", { DB: db })).json();
  const rejRow = sub.submissions.find((s) => s.video_id === "v-rej");
  const okRow = sub.submissions.find((s) => s.video_id === "v-pub");
  assert.equal(rejRow?.creator_display_name, null);
  assert.equal(okRow?.creator_display_name, "C1");
});

test("summary: active within 24h grace after end", async () => {
  const { db, sqlite } = createDb();
  const now = Math.floor(Date.now() / 1000);
  sqlite.prepare("UPDATE events SET end_time = ? WHERE id = 'ev-1'").run(now - 3600);
  assert.equal((await (await get("/api/live/events/ev-1/summary", { DB: db })).json()).freshness, "active");
});

test("invalid id -> 400; no DB -> 503 db_unavailable (no-store)", async () => {
  const { db } = createDb();
  const long = "x".repeat(129);
  const bad = await get(`/api/live/events/${long}/slots`, { DB: db });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "invalid_event_id");
  const noDb = await get("/api/live/events/ev-1/slots", {});
  assert.equal(noDb.status, 503);
  assert.equal(noDb.headers.get("cache-control"), "no-store");
  assert.equal((await noDb.json()).error, "db_unavailable");
});

test("operation mode gate: static_only / maintenance disabled per request, read_only allowed", async () => {
  for (const [mode, status] of [["static_only", 503], ["maintenance", 503], ["read_only", 200], ["economy", 200]]) {
    resetOperationModeCachesForTests();
    const { db, sqlite } = createDb();
    sqlite.prepare("UPDATE system_settings SET operation_mode = ?").run(mode);
    const res = await get("/api/live/events/ev-1/slots", { DB: db });
    assert.equal(res.status, status, mode);
    if (status === 503) {
      assert.equal((await res.json()).error, "live_api_disabled");
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
  }
});

test("FORCE_STATIC_ONLY env and KV mirror take precedence over D1", async () => {
  const { db } = createDb();
  const forced = await get("/api/live/events/ev-1/slots", { DB: db, FORCE_STATIC_ONLY: "Yes" });
  assert.equal(forced.status, 503);
  resetOperationModeCachesForTests();
  const kv = { get: async () => JSON.stringify({ mode: "maintenance", updated_at: 1 }) };
  assert.equal((await get("/api/live/events/ev-1/slots", { DB: db, KV: kv })).status, 503);
  resetOperationModeCachesForTests();
  const badKv = { get: async () => "not json" };
  assert.equal((await get("/api/live/events/ev-1/slots", { DB: db, KV: badKv })).status, 200);
});

test("summary micro-cache rechecks visibility, but identity-sensitive routes always query D1", async () => {
  const { db, queries } = createDb();
  await get("/api/live/events/ev-1/summary", { DB: db });
  const afterFirst = queries();
  await get("/api/live/events/ev-1/summary", { DB: db });
  await get("/api/live/events/ev-1/summary", { DB: db });
  assert.equal(queries() - afterFirst, 2, "summary HIT re-checks event visibility with one SELECT");
  for (const route of ["slots", "submissions"]) {
    const before = queries();
    await get(`/api/live/events/ev-1/${route}`, { DB: db });
    await get(`/api/live/events/ev-1/${route}`, { DB: db });
    assert.equal(queries() - before, 2, route + ": never reuse cached video identities");
  }
  const before = queries();
  await get("/api/live/events/missing/slots", { DB: db });
  await get("/api/live/events/missing/slots", { DB: db });
  assert.equal(queries() - before, 2, "404 is re-queried each time");
});

test("privacy regression: cached live responses turn 404 immediately after event is made private", async () => {
  for (const route of ["slots", "submissions", "summary"]) {
    const { db, sqlite, queries } = createDb();
    const url = `/api/live/events/ev-1/${route}`;
    const initial = await get(url, { DB: db });
    assert.equal(initial.status, 200, route + ": initial public payload");
    assert.equal(initial.headers.get("cache-control"), "no-store",
      route + ": no intermediary stale caching of private-boundary responses");
    const beforeHit = queries();
    const warm = await get(url, { DB: db });
    assert.equal(warm.status, 200, route + ": warm cache");
    assert.equal(queries() - beforeHit, 1, route + ": fresh visibility SELECT for cache HIT");
    sqlite.prepare("UPDATE events SET visibility_status = 'private' WHERE id = 'ev-1'").run();
    const afterPrivate = await get(url, { DB: db });
    assert.equal(afterPrivate.status, 404, route + ": cache must not outlive public visibility");
    assert.equal(afterPrivate.headers.get("cache-control"), "no-store");
    assert.deepEqual(await afterPrivate.json(),
      { error: "not_found", message: "イベントが見つかりません。" });
    resetIsolateMicroCacheForTests();
    sqlite.close();
  }
});

test("privacy regression: video is privatized while its event stays public", async () => {
  for (const route of ["slots", "submissions"]) {
    resetIsolateMicroCacheForTests();
    const { db, sqlite } = createDb();
    const url = `/api/live/events/ev-1/${route}`;
    const before = await (await get(url, { DB: db })).json();
    assert.ok(JSON.stringify(before).includes("v-pub"), route + ": initially public ID visible");
    sqlite.prepare("UPDATE videos SET visibility_status = 'private' WHERE id = 'v-pub'").run();
    const after = await get(url, { DB: db });
    assert.equal(after.status, 200, route);
    assert.equal(after.headers.get("cache-control"), "no-store");
    assert.ok(!JSON.stringify(await after.json()).includes("v-pub"),
      route + ": a cached ID must not survive video privatization");
    sqlite.close();
  }
});

test("privacy regression: private→public transition never revives old cached responses", async () => {
  for (const route of ["slots", "submissions", "summary"]) {
    resetIsolateMicroCacheForTests();
    const { db, sqlite } = createDb();
    const url = `/api/live/events/ev-1/${route}`;
    assert.equal((await get(url, { DB: db })).status, 200, route);
    sqlite.prepare("UPDATE events SET visibility_status = 'private' WHERE id = 'ev-1'").run();
    assert.equal((await get(url, { DB: db })).status, 404, route);
    sqlite.prepare("UPDATE videos SET visibility_status = 'private' WHERE id = 'v-pub'").run();
    sqlite.prepare("UPDATE slots SET status = 'reserved' WHERE id = 's3'").run();
    sqlite.prepare("UPDATE events SET visibility_status = 'public' WHERE id = 'ev-1'").run();
    const after = await get(url, { DB: db });
    assert.equal(after.status, 200, route);
    const payload = await after.json();
    if (route === "summary") {
      assert.equal(payload.open_slots, 0, "stale summary was invalidated on private result");
      assert.equal(payload.reserved_slots, 2);
    } else {
      assert.ok(!JSON.stringify(payload).includes("v-pub"), route + ": private video no longer leaked");
    }
    sqlite.close();
  }
});

test("Hono live DB binding getter failure returns sanitized 503 and never calls a loader", async () => {
  let loaderCalls = 0;
  const env = Object.defineProperty({}, "DB", {
    get() { throw new Error("provider-sensitive-binding-info"); },
  });
  for (const route of ["slots", "submissions", "summary"]) {
    const response = await handleLiveApiGet(env, "ev-1", async () => {
      loaderCalls++;
      return { event_id: "ev-1" };
    }, route);
    assert.equal(response.status, 503, route);
    assert.equal(response.headers.get("cache-control"), "no-store", route);
    const body = await response.text();
    assert.deepEqual(JSON.parse(body), {
      error: "db_unavailable", message: "データベースに接続できません。",
    });
    assert.doesNotMatch(body, /provider-sensitive-binding-info/, route);
  }
  assert.equal(loaderCalls, 0);
});

test("SEC-572: Hono live failures never log SQL, provider exception text or event identifiers", async () => {
  const { db, sqlite } = createDb();
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args);
  try {
    const res = await handleLiveApiGet({ DB: db }, "ev-1", async () => {
      throw new Error("SQL SELECT * FROM private_table; secret=visible-in-logs");
    }, "slots");
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.deepEqual(await res.json(), {
      error: "live_api_error",
      message: "ライブデータの取得に失敗しました。しばらくしてから再度お試しください。",
    });
    assert.deepEqual(logged, [["[live-api] GET failed"]], "stable diagnostic only");
    assert.doesNotMatch(JSON.stringify(logged), /secret=|private_table|ev-1|SELECT/);
  } finally {
    console.error = originalError;
    sqlite.close();
  }
});

test("D1 failure -> 503 live_api_error no-store; operation-mode D1 failure falls back to normal", async () => {
  const { db } = createDb({ failAll: true });
  const res = await get("/api/live/events/ev-1/slots", { DB: db });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal((await res.json()).error, "live_api_error");
});
