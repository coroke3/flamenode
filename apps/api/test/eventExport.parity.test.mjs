import assert from "node:assert/strict";
import { test } from "node:test";
import { runUnderRootTsx, createSqlite, createD1 } from "./support/personalHarness.mjs";

// Compare the *real* CURRENT Next handler and the Hono route against the same
// SQLite schema, timestamp, Cache API host and event visibility state.
if (runUnderRootTsx(import.meta.url)) {
  const stub = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: stub("export {}"), shortCircuit: true };
      if (specifier === "@/lib/cloudflare") return {
        url: stub(`
          export class CloudflareBindingsUnavailableError extends Error {}
          export function getDatabase() {
            if (globalThis.__eventExport.dbError) throw new Error("database_error");
            return globalThis.__eventExport.db;
          }
        `), shortCircuit: true,
      };
      if (specifier === "@opennextjs/cloudflare") return {
        url: stub(`
          export function getCloudflareContext() {
            return { ctx: { waitUntil: (p) => globalThis.__eventExport.pending.push(p) } };
          }
        `), shortCircuit: true,
      };
      return nextResolve(specifier, context);
    },
  });
  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const { schema } = await import("@flamenode/db");
  const { app } = await import("../src/app.ts");
  const { GET: currentGet } = await import("../../../app/api/event-endpoints/[id]/route.ts");
  const { clearPublicApiRateLimitForTests } = await import("@flamenode/server-core/publicData/publicApi");
  const { resetIsolateMicroCacheForTests, isolateMicroCacheGet: honoMicroCacheGet } = await import("../src/routes/live/microCache.ts");
  const { resetIsolateMicroCacheForTests: resetCurrentMicroCache, isolateMicroCacheGet: currentMicroCacheGet } = await import("../../../src/lib/api/isolateMicroCache.ts");
  const { resetPublicJsonIsolateCacheForTests } = await import("../../../src/lib/publicData/publicCacheIsolate.ts");

  const sqlite = createSqlite();
  // Real Cloudflare D1 implements .raw() for Drizzle's typed select() reads.
  // Keep the test's in-memory D1 faithful without mutating the shared harness.
  const baseD1 = createD1(sqlite);
  const isVideoRelationRead = (query) => /\bfrom\s+["\x27]?videos\b/i.test(query);
  const injectedRelationError = () => {
    globalThis.__eventExport.relationReadFaults += 1;
    throw new Error("private-SQL-params-575-must-not-be-returned");
  };
  const d1 = {
    ...baseD1,
    prepare(query) {
      if (globalThis.__eventExport?.failVideoRelationRead && isVideoRelationRead(query)) injectedRelationError();
      const original = baseD1.prepare(query);
      return {
        ...original,
        bind(...params) {
          const bound = original.bind(...params);
          return {
            ...bound,
            async raw() {
              baseD1.stats.statements += 1;
              baseD1.stats.maxBinds = Math.max(baseD1.stats.maxBinds, params.length);
              const prepared = sqlite.prepare(query);
              prepared.setReturnArrays(true);
              try {
                return prepared.all(...params).map((row) => [...row]);
              } finally {
                prepared.setReturnArrays(false);
              }
            },
          };
        },
      };
    },
  };
  const proxyDb = drizzle(async (query, values, method) => {
    if (globalThis.__eventExport.dbError) throw new Error("database_error");
    if (globalThis.__eventExport.failVideoRelationRead && isVideoRelationRead(query)) injectedRelationError();
    const rows = sqlite.prepare(query).all(...values);
    return { rows: method === "all" || method === "values" ? rows.map(row => Object.values(row)) : rows };
  }, { schema });
  const map = new Map();
  const edgeCache = {
    async match(request) { const r = map.get(request.url); return r?.clone(); },
    async put(request, response) { map.set(request.url, response.clone()); },
    async delete(request) { return map.delete(typeof request === "string" ? request : request.url); },
  };
  globalThis.caches = { default: edgeCache };
  globalThis.__eventExport = { db: proxyDb, pending: [], dbError: false, failVideoRelationRead: false, relationReadFaults: 0 };
  const clock = Date.now;
  Date.now = () => 1700000200000;
  sqlite.exec(`
    DELETE FROM events;
    INSERT INTO events (id, title, visibility_status, start_time, end_time, created_at, updated_at, max_slots_per_video, public_api_enabled)
    VALUES ('export-event', '公開イベント', 'public', 1700000000, 1700003600, 100, 1700000100, 1, 1),
           ('hidden-event', '非公開イベント', 'private', 1700000000, 1700003600, 100, 1700000100, 1, 1),
           ('disabled-event', 'API無効', 'public', 1700000000, 1700003600, 100, 1700000100, 1, 0);
    INSERT INTO videos (id, title, submitted_by_user_id, creator_display_name, primary_event_id, visibility_status, scheduled_time)
    VALUES ('public-video', '公開作品', 'submitter', '制作者', 'export-event', 'public', 1700000110),
           ('private-video', '非公開作品', 'submitter', '制作者', 'export-event', 'private', 1700000120);
  `);
  const origin = "http://localhost/api/event-endpoints/";
  function reset() {
    map.clear();
    globalThis.__eventExport.pending = [];
    globalThis.__eventExport.dbError = false;
    globalThis.__eventExport.failVideoRelationRead = false;
    globalThis.__eventExport.relationReadFaults = 0;
    d1.stats.statements = 0;
    d1.stats.writes = 0;
    clearPublicApiRateLimitForTests();
    resetIsolateMicroCacheForTests();
    resetCurrentMicroCache();
    resetPublicJsonIsolateCacheForTests();
  }
  const ctx = {
    waitUntil(p) { globalThis.__eventExport.pending.push(p); },
    passThroughOnException() {},
  };
  async function hono(path, extra = {}) {
    return app.fetch(new Request(origin + path, extra), { DB: d1 }, ctx);
  }
  async function current(path, extra = {}) {
    const [id] = path.split("?");
    return currentGet(new Request(origin + path, extra), { params: Promise.resolve({ id }) });
  }
  async function normalized(response) {
    return {
      status: response.status, body: await response.text(),
      headers: Object.fromEntries([
        "Cache-Control", "Content-Type", "ETag", "X-FlameNode-Schema-Version",
        "X-FlameNode-Format", "X-FlameNode-Update-Mode",
        "X-FlameNode-Refresh-Minutes", "X-FlameNode-Cache",
      ].map(key => [key, response.headers.get(key)])),
    };
  }
  test("T01: v5/legacy aliases + realtime/scheduled share CURRENT exact bytes/headers", async () => {
    for (const path of [
      "export-event", "export-event?format=new", "export-event?format=v1",
      "export-event?format=legacy&update=realtime",
      "export-event?format=v5&update=scheduled&refresh=15",
      "export-event?format=old&update=economy&refresh=360",
    ]) {
      reset();
      const a = await normalized(await current(path));
      reset();
      const b = await normalized(await hono(path));
      assert.deepEqual(b, a, path);
      assert.equal(b.status, 200);
      assert.equal(a.headers["Cache-Control"], "no-store",
        path + ": CURRENT must not permit CDN to retain event data after privacy changes");
      assert.equal(b.headers["Cache-Control"], "no-store",
        path + ": Hono must not permit shared CDN caching");
      assert.doesNotMatch(b.body, /private-video|submitted_by_user_id/);
    }
  });
  test("SEC-575: hidden primary event id must not leak from public video linked to another public event", async () => {
    // Even when a public video belongs to the exported public event via
    // video_events, its primary_event_id may still point to a private event.
    // event_ids is visibility-filtered; primary_event_id must be as well.
    try {
      sqlite.exec(`
        INSERT INTO videos (id, title, submitted_by_user_id, creator_display_name,
          primary_event_id, visibility_status, scheduled_time)
        VALUES ('shared-primary-575', '別イベントの共有公開作品575', 'submitter', '制作者',
          'hidden-event', 'public', 1700000130);
        INSERT INTO video_events (video_id, event_id)
        VALUES ('shared-primary-575', 'export-event');
      `);
      for (const [runtime, request] of [["CURRENT", current], ["Hono", hono]]) {
        for (const updateMode of ["scheduled", "realtime"]) {
          for (const format of ["v5", "legacy"]) {
            reset();
            const path = `export-event?format=${format}&update=${updateMode}&refresh=1440`;
            const response = await request(path);
            assert.equal(response.status, 200, runtime + " " + updateMode + " " + format);
            assert.equal(response.headers.get("Cache-Control"), "no-store");
            const body = await response.text();
            assert.doesNotMatch(body, /hidden-event|非公開イベント/,
              "the private primary event identifier must never be included");
            assert.match(body, /別イベントの共有公開作品575/,
              "the public video itself must remain visible");
            if (format === "v5") {
              const parsed = JSON.parse(body);
              const shared = parsed.videos.find((v) => v.id === "shared-primary-575");
              assert.ok(shared, "shared video remains in the public export");
              assert.deepEqual(shared.event_ids, ["export-event"],
                "visibility-filtered relation IDs still include the public target");
              assert.equal(shared.primary_event_id, null,
                "an event ID not proven public cannot be emitted as primary");
              assert.equal(parsed.videos.find((v) => v.id === "public-video")?.primary_event_id,
                "export-event", "valid public primary IDs must not be removed");
            }
            assert.equal(d1.stats.writes, 0, "export reads remain read-only");
            await Promise.all(globalThis.__eventExport.pending.splice(0));
          }
        }
      }
    } finally {
      sqlite.exec("DELETE FROM video_events WHERE video_id='shared-primary-575'");
      sqlite.exec("DELETE FROM videos WHERE id='shared-primary-575'");
      reset();
    }
  });

  test("T02: format / update / refresh invalid values and 404 status parity", async () => {
    for (const path of [
      "export-event?format=foo", "export-event?update=now",
      "export-event?refresh=7", "export-event?refresh=1.5",
      "hidden-event", "disabled-event", "unknown-event",
    ]) {
      reset();
      const a = await normalized(await current(path));
      reset();
      assert.deepEqual(await normalized(await hono(path)), a, path);
    }
  });
  test("T03: D1 gate denies a private event even on a seeded Cache API HIT", async () => {
    reset();
    const path = "export-event?update=scheduled";
    const first = await hono(path);
    assert.equal(first.status, 200);
    await Promise.all(globalThis.__eventExport.pending);
    const cacheHit = await hono(path);
    assert.equal(cacheHit.headers.get("X-FlameNode-Cache"), "HIT",
      "private Cache API reuse remains enabled inside the origin");
    assert.equal(cacheHit.headers.get("Cache-Control"), "no-store",
      "CDN must not reuse cached scheduled export without a fresh D1 gate");
    sqlite.exec("UPDATE events SET visibility_status='private' WHERE id='export-event'");
    const denied = await hono(path);
    assert.equal(denied.status, 404);
    assert.equal(await denied.text(), '{"error":"not_found"}');
    sqlite.exec("UPDATE events SET visibility_status='public' WHERE id='export-event'");

    reset();
    const currentFirst = await current(path);
    assert.equal(currentFirst.status, 200);
    assert.equal(currentFirst.headers.get("Cache-Control"), "no-store");
    await Promise.all(globalThis.__eventExport.pending);
    const currentHit = await current(path);
    assert.equal(currentHit.headers.get("X-FlameNode-Cache"), "HIT");
    assert.equal(currentHit.headers.get("Cache-Control"), "no-store");
    sqlite.exec("UPDATE events SET visibility_status='private' WHERE id='export-event'");
    const currentDenied = await current(path);
    assert.equal(currentDenied.status, 404, "CURRENT fresh D1 gate denies cached private event");
    sqlite.exec("UPDATE events SET visibility_status='public' WHERE id='export-event'");
  });
  test("SEC-575: scheduled/realtimeのキャッシュHITでも非公開化作品を再配信しない", async () => {
    const paths = [
      "export-event?format=v5&update=scheduled&refresh=1440",
      "export-event?format=legacy&update=scheduled&refresh=1440",
      "export-event?format=v5&update=realtime",
      "export-event?format=legacy&update=realtime",
    ];
    for (const request of [current, hono]) {
      for (const path of paths) {
        reset();
        sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
        const first = await request(path);
        assert.equal(first.status, 200);
        assert.match(await first.text(), /public-video/);
        await Promise.all(globalThis.__eventExport.pending);
        sqlite.exec("UPDATE videos SET visibility_status='private' WHERE id='public-video'");
        const revoked = await request(path);
        assert.equal(revoked.status, 200);
        assert.doesNotMatch(await revoked.text(), /public-video|公開作品/, path);
        sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
      }
    }
    reset();
  });

  test("SEC-575: disabling public_api_enabled rejects cached export and re-enabled event never restores revoked video", async () => {
    // A scheduled Cache API HIT must never bypass the event-level public API
    // opt-out. Re-enabling an event must also re-check video visibility rather
    // than replay a payload written before that event's opt-out.
    try {
      for (const [runtime, request] of [["CURRENT", current], ["Hono", hono]]) {
        for (const format of ["v5", "legacy"]) {
          reset();
          sqlite.exec("UPDATE events SET public_api_enabled=1, visibility_status='public' WHERE id='export-event'");
          sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
          const path = `export-event?format=${format}&update=scheduled&refresh=1440`;
          const cacheKey = `public-event-export:9:export-event:${format}:1440`;
          const cacheUrl = "https://flamenode.internal/public-json/" + encodeURIComponent(cacheKey);
          const first = await request(path);
          assert.equal(first.status, 200, runtime + " " + format);
          assert.equal(first.headers.get("X-FlameNode-Cache"), "MISS");
          assert.match(await first.text(), /public-video/);
          await Promise.all(globalThis.__eventExport.pending.splice(0));
          assert.equal((await request(path)).headers.get("X-FlameNode-Cache"), "HIT",
            "test requires a genuinely populated scheduled Cache API entry");

          // Deliberately retain the origin cached response while disabling the
          // API, so the denial cannot be explained by cache invalidation.
          sqlite.exec("UPDATE events SET public_api_enabled=0 WHERE id='export-event'");
          const denied = await request(path);
          assert.equal(denied.status, 404, runtime + " " + format + " API opt-out");
          assert.equal(await denied.text(), '{"error":"not_found"}');
          assert.equal(denied.headers.get("X-FlameNode-Cache"), null);
          assert.equal(map.has(cacheUrl), true,
            "opt-out 404 must be proven against a retained stale origin Cache API entry");

          // The old cache still contains the public video. Restore the API
          // only after that video becomes private; no stale row may reappear.
          sqlite.exec("UPDATE videos SET visibility_status='private' WHERE id='public-video'");
          sqlite.exec("UPDATE events SET public_api_enabled=1 WHERE id='export-event'");
          const restored = await request(path);
          assert.equal(restored.status, 200, runtime + " " + format);
          assert.equal(restored.headers.get("X-FlameNode-Cache"), "MISS");
          assert.equal(restored.headers.get("Cache-Control"), "no-store");
          assert.doesNotMatch(await restored.text(), /public-video|公開作品/);
          assert.equal(d1.stats.writes, 0, "event export GET is D1 read-only");
          await Promise.all(globalThis.__eventExport.pending.splice(0));
        }
      }
    } finally {
      sqlite.exec("UPDATE events SET public_api_enabled=1, visibility_status='public' WHERE id='export-event'");
      sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
      reset();
    }
  });

  test("SEC-718: writer-colo deletion does not invalidate a reader-colo cached video (CURRENT/Hono, v5/legacy)", async () => {
    // Cloudflare Cache API entries are colo-local. A successful writer-side
    // delete must not be mistaken for a global invalidation of another colo.
    // Use independent fake Cache stores against the same real SQLite D1.
    const originalCache = globalThis.caches.default;
    const makeColo = () => {
      const rows = new Map();
      return {
        rows,
        cache: {
          async match(request) { return rows.get(request.url)?.clone(); },
          async put(request, response) { rows.set(request.url, response.clone()); },
          async delete(request) { return rows.delete(request.url); },
        },
      };
    };
    try {
      // An unrelated still-public video must survive revocation. A handler
      // returning an empty list for every request would otherwise falsely PASS.
      sqlite.exec("INSERT INTO videos (id, title, submitted_by_user_id, creator_display_name, primary_event_id, visibility_status, scheduled_time) VALUES ('safe-public-718', '別件の公開動画', 'submitter', '別制作者', 'export-event', 'public', 1700000140)");
      sqlite.exec("INSERT INTO event_staff (id, event_id, x_user_id, display_name, is_public, created_at, updated_at) VALUES ('revoked-staff-718', 'export-event', 'x-revoked-718', '失効スタッフ718', 1, 1700000000, 1700000000), ('safe-staff-718', 'export-event', 'x-safe-718', '公開スタッフ718', 1, 1700000000, 1700000000)");
      for (const [runtime, request] of [["CURRENT", current], ["Hono", hono]]) {
        for (const format of ["v5", "legacy"]) {
          reset();
          sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
          sqlite.exec("UPDATE event_staff SET is_public=1 WHERE id='revoked-staff-718'");
          const writer = makeColo();
          const reader = makeColo();
          const path = `export-event?format=${format}&update=scheduled&refresh=1440`;
          const key = `public-event-export:9:export-event:${format}:1440`;
          const cacheRequest = new Request(
            "https://flamenode.internal/public-json/" + encodeURIComponent(key),
          );

          // Both colos separately cache the initially public video.
          for (const colo of [writer, reader]) {
            globalThis.caches.default = colo.cache;
            const primed = await request(path);
            assert.equal(primed.status, 200, runtime + " " + format);
            assert.equal(primed.headers.get("X-FlameNode-Cache"), "MISS");
            const initialBody = await primed.text();
            assert.match(initialBody, /public-video/);
            assert.match(initialBody, /safe-public-718/, "unrelated public video is included");
            if (format === "v5") {
              assert.match(initialBody, /失効スタッフ718/, "revocable staff must appear in initial v5");
              assert.match(initialBody, /公開スタッフ718/, "unrelated staff must appear in initial v5");
            } else {
              assert.doesNotMatch(initialBody, /失効スタッフ718|公開スタッフ718/,
                "CURRENT legacy format does not include public staff");
            }
            await Promise.all(globalThis.__eventExport.pending.splice(0));
            assert.equal(colo.rows.has(cacheRequest.url), true, "colo holds the original scheduled payload");
          }
          globalThis.caches.default = reader.cache;
          const warm = await request(path);
          assert.equal(warm.headers.get("X-FlameNode-Cache"), "HIT",
            runtime + " " + format + " requires a genuine warm reader-colo cache");
          const warmBody = await warm.text();
          assert.match(warmBody, /public-video/);
          if (format === "v5") assert.match(warmBody, /失効スタッフ718/);

          // A separate writer commits the private transition. Its local
          // invalidation does not touch the reader's old Cache API response.
          sqlite.exec("UPDATE videos SET visibility_status='private' WHERE id='public-video'");
          sqlite.exec("UPDATE event_staff SET is_public=0 WHERE id='revoked-staff-718'");
          globalThis.caches.default = writer.cache;
          assert.equal(await writer.cache.delete(cacheRequest), true);
          assert.equal(writer.rows.has(cacheRequest.url), false);
          assert.equal(reader.rows.has(cacheRequest.url), true,
            "reader colo must still contain the stale, previously-public response");

          // The real reader must check fresh D1 visibility, refuse stale HIT
          // and produce a public-only replacement for each legacy/v5 format.
          globalThis.caches.default = reader.cache;
          const after = await request(path);
          assert.equal(after.status, 200, runtime + " " + format);
          assert.equal(after.headers.get("X-FlameNode-Cache"), "MISS",
            "stale remote-colo HIT cannot be used after video revocation");
          assert.equal(after.headers.get("Cache-Control"), "no-store");
          const refreshedBody = await after.text();
          assert.doesNotMatch(refreshedBody, /public-video|公開作品/,
            "private video metadata must not be disclosed from a stale reader colo");
          assert.match(refreshedBody, /safe-public-718/,
            "unrelated public video remains present after stale cache denial");
          assert.doesNotMatch(refreshedBody, /失効スタッフ718/,
            "revoked staff cannot be replayed from another colo's stale response");
          if (format === "v5") assert.match(refreshedBody, /公開スタッフ718/,
            "independent public staff must remain in v5 export");
          assert.equal(d1.stats.writes, 0, "GET cannot write D1");
          await Promise.all(globalThis.__eventExport.pending.splice(0));
          const safeWarm = await request(path);
          assert.equal(safeWarm.headers.get("X-FlameNode-Cache"), "HIT",
            "safe replacement can still be cached after revocation");
          assert.doesNotMatch(await safeWarm.text(), /public-video|公開作品/);
        }
      }
    } finally {
      globalThis.caches.default = originalCache;
      sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
      sqlite.exec("DELETE FROM videos WHERE id='safe-public-718'");
      sqlite.exec("DELETE FROM event_staff WHERE id IN ('revoked-staff-718', 'safe-staff-718')");
      reset();
    }
  });

  test("SEC-575: staff-only cross-colo revocation rejects a stale HIT without changing video visibility", async () => {
    // Independent negative control: the SEC-718 scenario revokes video AND
    // staff at the same time. A broken staff check could therefore appear
    // correct simply because the video change forces a cache MISS.
    // Keep the public video completely unchanged for this privacy regression.
    const previousCache = globalThis.caches.default;
    const makeColo = () => {
      const stored = new Map();
      return {
        stored,
        cache: {
          async match(request) { return stored.get(request.url)?.clone(); },
          async put(request, response) { stored.set(request.url, response.clone()); },
          async delete(request) { return stored.delete(request.url); },
        },
      };
    };
    try {
      sqlite.exec("INSERT INTO event_staff (id, event_id, x_user_id, display_name, is_public, created_at, updated_at) VALUES ('revoked-staff-only-575', 'export-event', 'x-revoked-only-575', '単独失効スタッフ575', 1, 1700000000, 1700000000), ('safe-staff-only-575', 'export-event', 'x-safe-only-575', '継続公開スタッフ575', 1, 1700000000, 1700000000)");
      for (const [runtime, request] of [["CURRENT", current], ["Hono", hono]]) {
        reset();
        sqlite.exec("UPDATE events SET public_api_enabled=1, visibility_status='public' WHERE id='export-event'");
        sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
        sqlite.exec("UPDATE event_staff SET is_public=1 WHERE id='revoked-staff-only-575'");
        const writer = makeColo();
        const reader = makeColo();
        const path = "export-event?format=v5&update=scheduled&refresh=1440";
        const key = "public-event-export:9:export-event:v5:1440";
        const cacheRequest = new Request(
          "https://flamenode.internal/public-json/" + encodeURIComponent(key),
        );
        for (const colo of [writer, reader]) {
          globalThis.caches.default = colo.cache;
          const seeded = await request(path);
          assert.equal(seeded.status, 200, runtime + " initial response");
          assert.equal(seeded.headers.get("X-FlameNode-Cache"), "MISS");
          const initial = await seeded.text();
          assert.match(initial, /public-video/, "public video must remain visible");
          assert.match(initial, /単独失効スタッフ575/, "staff to revoke is initially public");
          assert.match(initial, /継続公開スタッフ575/, "unrelated staff is initially public");
          await Promise.all(globalThis.__eventExport.pending.splice(0));
          assert.equal(colo.stored.has(cacheRequest.url), true, "each colo must hold a real cached body");
        }
        globalThis.caches.default = reader.cache;
        const hit = await request(path);
        assert.equal(hit.headers.get("X-FlameNode-Cache"), "HIT",
          runtime + " requires a real warm reader-colo cache HIT");
        assert.match(await hit.text(), /単独失効スタッフ575/);

        // Only staff visibility changes. The video row and event updated_at
        // stay untouched, so a video-only cache fence cannot pass this test.
        sqlite.exec("UPDATE event_staff SET is_public=0 WHERE id='revoked-staff-only-575'");
        globalThis.caches.default = writer.cache;
        assert.equal(await writer.cache.delete(cacheRequest), true);
        assert.equal(writer.stored.has(cacheRequest.url), false);
        assert.equal(reader.stored.has(cacheRequest.url), true,
          "writer-side invalidation must not wipe reader-colo cache");
        assert.match(await reader.stored.get(cacheRequest.url).clone().text(), /単独失効スタッフ575/,
          "stale reader cache must demonstrably retain revoked staff");

        globalThis.caches.default = reader.cache;
        const fresh = await request(path);
        assert.equal(fresh.status, 200);
        assert.equal(fresh.headers.get("X-FlameNode-Cache"), "MISS",
          runtime + " must reject staff-only stale cache without a video change");
        assert.equal(fresh.headers.get("Cache-Control"), "no-store");
        const safeBody = await fresh.text();
        assert.doesNotMatch(safeBody, /単独失効スタッフ575/,
          "revoked staff must never be returned from the unchanged-video cache");
        assert.match(safeBody, /継続公開スタッフ575/,
          "unrelated still-public staff must not be discarded");
        assert.match(safeBody, /public-video/,
          "unchanged public video must remain visible");
        assert.equal(d1.stats.writes, 0, "event export GET must not modify D1");
        await Promise.all(globalThis.__eventExport.pending.splice(0));
        const safeHit = await request(path);
        assert.equal(safeHit.headers.get("X-FlameNode-Cache"), "HIT");
        const safeHitBody = await safeHit.text();
        assert.match(safeHitBody, /継続公開スタッフ575/, "still-public staff survives a later cache HIT");
        assert.match(safeHitBody, /public-video/, "unchanged public video survives a later cache HIT");
        assert.doesNotMatch(safeHitBody, /単独失効スタッフ575/);
      }
    } finally {
      globalThis.caches.default = previousCache;
      sqlite.exec("DELETE FROM event_staff WHERE id IN ('revoked-staff-only-575', 'safe-staff-only-575')");
      reset();
    }
  });

  test("SEC-575: stale scheduled origin body is evicted even when replacement Cache.put fails", async () => {
    // The D1-derived response can reject a revoked video without deleting the
    // previous Cache API entry. Simulate a best-effort cache write failure to
    // prove that a rejected sensitive entry is itself removed, not merely
    // overwritten. Cloudflare Cache API accepts either Request or URL string.
    const originalPut = edgeCache.put;
    try {
      for (const [runtime, request] of [["CURRENT", current], ["Hono", hono]]) {
        for (const format of ["v5", "legacy"]) {
          reset();
          sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
          const path = `export-event?format=${format}&update=scheduled&refresh=1440`;
          const key = `public-event-export:9:export-event:${format}:1440`;
          const cacheUrl = "https://flamenode.internal/public-json/" + encodeURIComponent(key);
          const first = await request(path);
          assert.equal(first.status, 200, runtime + " " + format);
          assert.equal(first.headers.get("X-FlameNode-Cache"), "MISS");
          assert.match(await first.text(), /public-video/);
          await Promise.all(globalThis.__eventExport.pending.splice(0));
          assert.equal(map.has(cacheUrl), true, "test must start from a real cached body");
          assert.equal((await request(path)).headers.get("X-FlameNode-Cache"), "HIT");

          sqlite.exec("UPDATE videos SET visibility_status='private' WHERE id='public-video'");
          // A rejected put must not serve as an excuse to keep the old
          // private-transition body at rest in the reader colo.
          edgeCache.put = async () => { throw new Error("simulated-cache-put-unavailable"); };
          const safe = await request(path);
          assert.equal(safe.status, 200);
          assert.equal(safe.headers.get("X-FlameNode-Cache"), "MISS");
          assert.equal(safe.headers.get("Cache-Control"), "no-store");
          assert.doesNotMatch(await safe.text(), /public-video|公開作品/);
          await Promise.all(globalThis.__eventExport.pending.splice(0));
          assert.equal(map.has(cacheUrl), false,
            runtime + " " + format + " must erase the stale colo-local cache even if put fails");
          assert.equal(d1.stats.writes, 0, "Cache.delete must not write D1");
          edgeCache.put = originalPut;
        }
      }
    } finally {
      edgeCache.put = originalPut;
      sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
      reset();
    }
  });

  test("SEC-575: cached export fails closed when the post-gate video D1 read throws", async () => {
    // A live scheduled Cache API HIT cannot become a fallback when D1 video
    // visibility cannot be checked, even if the event gate itself succeeded.
    // Inject the failure only on SELECT ... FROM videos, not on events.
    for (const [runtime, request] of [["CURRENT", current], ["Hono", hono]]) {
      for (const format of ["v5", "legacy"]) {
        reset();
        const path = `export-event?format=${format}&update=scheduled&refresh=1440`;
        const key = `public-event-export:9:export-event:${format}:1440`;
        const cacheUrl = "https://flamenode.internal/public-json/" + encodeURIComponent(key);
        const primed = await request(path);
        assert.equal(primed.status, 200, runtime + " " + format);
        assert.equal(primed.headers.get("X-FlameNode-Cache"), "MISS");
        assert.match(await primed.text(), /public-video/);
        await Promise.all(globalThis.__eventExport.pending.splice(0));
        assert.equal(map.has(cacheUrl), true, "a real scheduled body must be cached");
        const warm = await request(path);
        assert.equal(warm.headers.get("X-FlameNode-Cache"), "HIT");
        assert.match(await warm.text(), /public-video/);

        globalThis.__eventExport.failVideoRelationRead = true;
        try {
          const denied = await request(path);
          assert.equal(denied.status, 503, runtime + " " + format);
          assert.equal(denied.headers.get("Cache-Control"), "no-store");
          const text = await denied.text();
          assert.equal(text, '{"error":"database_unavailable"}');
          assert.doesNotMatch(text, /public-video|公開作品|private-SQL-params-575/,
            "neither cached video data nor internal D1 parameters may leak");
          assert.ok(globalThis.__eventExport.relationReadFaults >= 1,
            "the error must arise after the event gate on a video relation SELECT");
          assert.equal(map.has(cacheUrl), true,
            "the old cached response is retained, but must not be used as a fallback");
          assert.equal(d1.stats.writes, 0, "fail-closed GET performs zero D1 writes");
        } finally {
          globalThis.__eventExport.failVideoRelationRead = false;
        }
        const recovered = await request(path);
        assert.equal(recovered.status, 200);
        assert.equal(recovered.headers.get("X-FlameNode-Cache"), "HIT",
          "a healthy D1 read can reuse an unchanged cached snapshot");
        assert.match(await recovered.text(), /public-video/);
      }
    }
    reset();
  });

  test("SEC-575: staff-only realtime isolate cache cannot replay revoked staff when event timestamp is unchanged", async () => {
    // Scheduled Cache API and realtime isolate cache are independent paths.
    // Test staff-only revocation without any video or event-row change, and
    // directly prove that the isolate still holds the pre-revocation string.
    try {
      sqlite.exec("INSERT INTO event_staff (id, event_id, x_user_id, display_name, is_public, created_at, updated_at) VALUES ('staff-realtime-revoke-575', 'export-event', 'x-rt-revoke-575', 'リアルタイム失効スタッフ575', 1, 1700000000, 1700000000), ('staff-realtime-safe-575', 'export-event', 'x-rt-safe-575', 'リアルタイム継続公開575', 1, 1700000000, 1700000000)");
      for (const [runtime, request, microGet] of [
        ["CURRENT", current, currentMicroCacheGet],
        ["Hono", hono, honoMicroCacheGet],
      ]) {
        reset();
        sqlite.exec("UPDATE events SET public_api_enabled=1, visibility_status='public' WHERE id='export-event'");
        sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
        sqlite.exec("UPDATE event_staff SET is_public=1 WHERE id='staff-realtime-revoke-575'");
        const updatedAt = sqlite.prepare("SELECT updated_at FROM events WHERE id='export-event'").get().updated_at;
        const cacheKey = `export:export-event:v5:${updatedAt}`;
        const path = "export-event?format=v5&update=realtime";
        const initial = await request(path);
        assert.equal(initial.status, 200, runtime);
        assert.equal(initial.headers.get("X-FlameNode-Cache"), "BYPASS");
        assert.equal(initial.headers.get("Cache-Control"), "no-store");
        const firstBody = await initial.text();
        assert.match(firstBody, /リアルタイム失効スタッフ575/);
        assert.match(firstBody, /リアルタイム継続公開575/);
        assert.match(firstBody, /public-video/);
        assert.match(microGet(cacheKey), /リアルタイム失効スタッフ575/,
          runtime + " isolate must actually hold the old private-transition candidate");

        // Only the staff public flag changes: no video transition and no
        // event.updated_at bump to invalidate the old isolate cache key.
        sqlite.exec("UPDATE event_staff SET is_public=0 WHERE id='staff-realtime-revoke-575'");
        assert.equal(sqlite.prepare("SELECT updated_at FROM events WHERE id='export-event'").get().updated_at, updatedAt);
        assert.match(microGet(cacheKey), /リアルタイム失効スタッフ575/,
          "revoked staff must still exist in isolate cache before the read");

        const after = await request(path);
        assert.equal(after.status, 200, runtime);
        assert.equal(after.headers.get("X-FlameNode-Cache"), "BYPASS");
        assert.equal(after.headers.get("Cache-Control"), "no-store");
        const body = await after.text();
        assert.doesNotMatch(body, /リアルタイム失効スタッフ575/,
          "cached realtime staff must not bypass fresh relation authorization");
        assert.match(body, /リアルタイム継続公開575/,
          "unaffected public staff remains available");
        assert.match(body, /public-video/,
          "unchanged public video must not be removed to force a fake PASS");
        assert.doesNotMatch(microGet(cacheKey), /リアルタイム失効スタッフ575/,
          "stale isolate entry must be replaced by a newly validated body");
        assert.match(microGet(cacheKey), /リアルタイム継続公開575/);
        assert.equal(d1.stats.writes, 0, "GET remains read-only against D1");
      }
    } finally {
      sqlite.exec("DELETE FROM event_staff WHERE id IN ('staff-realtime-revoke-575','staff-realtime-safe-575')");
      reset();
    }
  });

  test("SEC-575: スタッフ公開フラグ解除とイベント再公開後に旧キャッシュを再配信しない", async () => {
    for (const request of [current, hono]) {
      for (const format of ["v5", "legacy"]) {
        reset();
        sqlite.exec("INSERT OR REPLACE INTO event_staff (id, event_id, x_user_id, display_name, is_public, created_at, updated_at) VALUES ('staff-575', 'export-event', 'x-staff-575', '機密スタッフ', 1, 1700000000, 1700000000)");
        const path = `export-event?format=${format}&update=scheduled&refresh=1440`;
        const first = await request(path);
        assert.equal(first.status, 200);
        const firstBody = await first.text();
        if (format === "v5") {
          assert.match(firstBody, /機密スタッフ/);
        } else {
          assert.doesNotMatch(firstBody, /機密スタッフ/, "legacy export has no staff field");
        }
        await Promise.all(globalThis.__eventExport.pending);
        sqlite.exec("UPDATE event_staff SET is_public=0 WHERE id='staff-575'");
        const revoked = await request(path);
        assert.equal(revoked.status, 200);
        assert.doesNotMatch(await revoked.text(), /機密スタッフ/);
        sqlite.exec("UPDATE events SET visibility_status='private' WHERE id='export-event'");
        assert.equal((await request(path)).status, 404);
        sqlite.exec("UPDATE events SET visibility_status='public' WHERE id='export-event'");
        assert.doesNotMatch(await (await request(path)).text(), /機密スタッフ/);
        sqlite.exec("DELETE FROM event_staff WHERE id='staff-575'");
      }
    }
    reset();
  });

  test("T04: corrupt legacy cache is evicted; MISS regenerates from D1", async () => {
    reset();
    const key = "public-event-export:9:export-event:legacy:60";
    const cacheRequest = new Request("https://flamenode.internal/public-json/" + encodeURIComponent(key));
    await edgeCache.put(cacheRequest, new Response(JSON.stringify({
      payload: { body: '[{"auth_user_id":"private"}]' }, stored_at: 1700000200,
    })));
    const result = await hono("export-event?format=legacy&update=scheduled");
    assert.equal(result.headers.get("X-FlameNode-Cache"), "MISS");
    assert.doesNotMatch(await result.text(), /auth_user_id/);
    await Promise.all(globalThis.__eventExport.pending);
  });
  test("WO-T07: full response header set (incl. CORS) matches CURRENT; no OPTIONS handler", async () => {
    const all = (r) => [...r.headers.entries()].map(([k, v]) => `${k}: ${v}`).sort();
    for (const path of ["export-event", "export-event?format=legacy&update=scheduled&refresh=15"]) {
      reset();
      const a = await current(path);
      reset();
      const b = await hono(path);
      assert.deepEqual(all(b), all(a), path);
    }
    // CURRENT exports GET only: Hono must not add an OPTIONS/CORS preflight handler.
    reset();
    const preflight = await hono("export-event", { method: "OPTIONS", headers: { origin: "https://example.test", "access-control-request-method": "GET" } });
    assert.notEqual(preflight.status, 200);
    assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), null);
  });
  test("WO-T05: leak gate source guard: forbidden key in built payload returns 503 public_payload_unavailable", async () => {
    // The built payload is sanitized upstream (answers/social links drop FORBIDDEN_PUBLIC_KEYS), so the
    // 503 gate is defense in depth with no reachable data path; guard that it stays fail-closed.
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/routes/events/export.ts", import.meta.url), "utf8");
    assert.match(src, /try \{\s*const payload = buildEventExportPayloadForFormat\(snapshot, format, generatedAt, updateMode\);\s*assertNoForbiddenKeys\(payload\);\s*body = JSON\.stringify\(payload\);\s*\} catch \{\s*return publicJsonResponse\(req, \{ error: "public_payload_unavailable" \}, "no-store", 503\);\s*\}/);
  });
  test("SEC-575: fresh export serialization failures never reuse a scheduled or realtime cache", async () => {
    const originalStringify = JSON.stringify;
    const originalMatch = edgeCache.match;
    const originalPut = edgeCache.put;
    const originalDelete = edgeCache.delete;
    const originalError = console.error;
    try {
      for (const [runtime, request] of [["CURRENT", current], ["Hono", hono]]) {
        for (const format of ["v5", "legacy"]) {
          for (const update of ["scheduled", "realtime"]) {
            reset();
            const path = `export-event?format=${format}&update=${update}`;
            const primed = await request(path);
            assert.equal(primed.status, 200, runtime + " " + format + " " + update);
            assert.match(await primed.text(), /public-video/);
            await Promise.all(globalThis.__eventExport.pending.splice(0));
            if (update === "scheduled") {
              assert.equal((await request(path)).headers.get("X-FlameNode-Cache"), "HIT");
            } else {
              const cacheGet = runtime === "CURRENT" ? currentMicroCacheGet : honoMicroCacheGet;
              assert.match(cacheGet(`export:export-event:${format}:1700000100`), /public-video/);
            }
            let failures = 0, cacheCalls = 0;
            JSON.stringify = function(value, ...args) {
              const exportDto = format === "v5"
                ? value?.schema_version === 5 && value?.format === "flamenode-event-export"
                : Array.isArray(value) && value.some(row => row?.id === "public-video" && row?.eventid === "export-event");
              if (exportDto) { failures++; throw new Error("private-export-fault-575"); }
              return originalStringify.call(this, value, ...args);
            };
            edgeCache.match = async (...args) => { cacheCalls++; return originalMatch.apply(edgeCache, args); };
            edgeCache.put = async (...args) => { cacheCalls++; return originalPut.apply(edgeCache, args); };
            edgeCache.delete = async (...args) => { cacheCalls++; return originalDelete.apply(edgeCache, args); };
            // Even a failing diagnostic sink must leave the public 503 intact.
            console.error = () => { throw new Error("diagnostic-unavailable"); };
            let denied;
            try { denied = await request(path); }
            finally {
              JSON.stringify = originalStringify;
              console.error = originalError;
              edgeCache.match = originalMatch;
              edgeCache.put = originalPut;
              edgeCache.delete = originalDelete;
            }
            assert.equal(failures, 1, "fault must occur only at fresh export serialization");
            assert.equal(denied.status, 503);
            assert.equal(denied.headers.get("Cache-Control"), "no-store");
            assert.equal(denied.headers.get("X-FlameNode-Cache"), null);
            assert.equal(await denied.text(), '{"error":"public_payload_unavailable"}');
            assert.equal(cacheCalls, 0, "no Cache API operation after a fresh projection failure");
            assert.equal(globalThis.__eventExport.pending.length, 0);
            assert.equal(d1.stats.writes, 0);
            const recovered = await request(path);
            assert.equal(recovered.status, 200);
            assert.equal(recovered.headers.get("X-FlameNode-Cache"), update === "scheduled" ? "HIT" : "BYPASS");
            assert.match(await recovered.text(), /public-video/);
          }
        }
      }
    } finally {
      JSON.stringify = originalStringify;
      console.error = originalError;
      edgeCache.match = originalMatch;
      edgeCache.put = originalPut;
      edgeCache.delete = originalDelete;
      reset();
    }
  });


  test("SEC-575: scheduled export rejects mismatched cache bytes before inner DTO parsing", async () => {
    const parse = JSON.parse;
    const warn = console.warn;
    const del = edgeCache.delete;
    const put = edgeCache.put;
    try {
      for (const [runtime, request] of [["CURRENT", current], ["Hono", hono]]) {
        for (const format of ["v5", "legacy"]) {
          reset();
          const path = "export-event?format=" + format + "&update=scheduled";
          const fresh = await normalized(await request(path));
          assert.equal(fresh.status, 200);
          await Promise.all(globalThis.__eventExport.pending.splice(0));
          const key = "public-event-export:9:export-event:" + format + ":60";
          const cacheRequest = new Request("https://flamenode.internal/public-json/" + encodeURIComponent(key));
          const valid = { marker: "public-export-validated-v1", format, schema_version: format === "v5" ? 5 : 1 };
          const poison = format === "v5"
            ? fresh.body.slice(0, -1) + ',"auth_user_id":"private-575-' + "a".repeat(100_000) + '"}'
            : '[{"auth_user_id":"private-575-' + "a".repeat(100_000) + '"}]';
          for (const [body, metadata, expectedCache, expectedParses] of [
            [poison, valid, "MISS", 0],
            ["{invalid JSON", valid, "MISS", 0],
            [fresh.body, { ...valid, marker: "invalid" }, "MISS", 0],
            [fresh.body, valid, "HIT", 1],
          ]) {
            await put.call(edgeCache, cacheRequest, new Response(JSON.stringify({
              payload: { body, metadata }, stored_at: 1700000200,
            })));
            let innerParses = 0, deletions = 0, warnings = 0;
            JSON.parse = function(value, ...args) {
              if (value === body) innerParses++;
              return parse.call(this, value, ...args);
            };
            console.warn = () => { warnings++; throw new Error("diagnostic-unavailable"); };
            edgeCache.delete = async (...args) => { deletions++; return del.apply(edgeCache, args); };
            // Do not hide a missed invalidation behind a successful replacement put.
            edgeCache.put = async () => { throw new Error("synthetic-cache-put-failure"); };
            let result;
            try { result = await normalized(await request(path)); }
            finally {
              JSON.parse = parse;
              console.warn = warn;
              edgeCache.delete = del;
              edgeCache.put = put;
            }
            await Promise.all(globalThis.__eventExport.pending.splice(0));
            assert.equal(result.status, 200, runtime + " " + format);
            assert.equal(result.body, fresh.body);
            assert.equal(result.headers["Cache-Control"], "no-store");
            assert.equal(result.headers["X-FlameNode-Cache"], expectedCache);
            assert.equal(innerParses, expectedParses);
            assert.equal(deletions, expectedCache === "MISS" ? 1 : 0);
            assert.equal(warnings, metadata.marker === "invalid" ? 1 : 0);
            assert.equal(map.has(cacheRequest.url), expectedCache === "HIT");
            assert.equal(d1.stats.writes, 0);
          }
        }
      }
    } finally {
      JSON.parse = parse;
      console.warn = warn;
      edgeCache.delete = del;
      edgeCache.put = put;
      reset();
    }
  });


  test("SEC-575: scheduled export rejects inconsistent envelope generation receipts", async () => {
    const originalPut=edgeCache.put, originalDelete=edgeCache.delete, parse=JSON.parse;
    const base=1700000200, now=base+120;
    const bodyAt=(body,second)=>{
      const value=parse(body);
      value.generated_at=new Date(second*1000).toISOString();
      value.generated_at_unix=second;
      return JSON.stringify(value);
    };
    try {
      for(const [runtime,request] of [["CURRENT",current],["Hono",hono]]) {
        for(const format of ["v5","legacy"]) {
          reset();Date.now=()=>base*1000;
          const path="export-event?format="+format+"&update=scheduled";
          const primed=await normalized(await request(path));
          assert.equal(primed.status,200);
          await Promise.all(globalThis.__eventExport.pending.splice(0));
          const cacheRequest=new Request("https://flamenode.internal/public-json/"+
            encodeURIComponent("public-event-export:9:export-event:"+format+":60"));
          const envelope=await map.get(cacheRequest.url).clone().json();
          assert.equal(envelope.stored_at,base);
          Date.now=()=>now*1000;
          const freshBody=format==="v5"?bodyAt(primed.body,now):primed.body;
          const cases=[
            {body:primed.body,storedAt:base,hit:true},
            {body:freshBody,storedAt:now,hit:true},
            {body:primed.body,storedAt:base+0.5,hit:false},
          ];
          if(format==="v5")cases.push(
            {body:primed.body,storedAt:base+1,hit:false},
            {body:freshBody,storedAt:base,hit:false},
            {body:bodyAt(primed.body,now+3600),storedAt:base,hit:false},
            {body:bodyAt(primed.body,0),storedAt:base,hit:false},
          );
          for(const {body,storedAt,hit} of cases){
            await originalPut.call(edgeCache,cacheRequest,new Response(JSON.stringify({
              payload:{...envelope.payload,body},stored_at:storedAt,
            })));
            let deletes=0,innerParses=0;
            edgeCache.delete=async(...args)=>{deletes++;return originalDelete.apply(edgeCache,args);};
            edgeCache.put=async()=>{throw Error("synthetic replacement failure");};
            JSON.parse=function(value,...args){if(value===body)innerParses++;return parse.call(this,value,...args);};
            let result;
            try{result=await normalized(await request(path));}
            finally{edgeCache.delete=originalDelete;edgeCache.put=originalPut;JSON.parse=parse;}
            await Promise.all(globalThis.__eventExport.pending.splice(0));
            assert.equal(result.status,200,runtime+" "+format);
            assert.equal(result.headers["Cache-Control"],"no-store");
            assert.equal(result.headers["X-FlameNode-Cache"],hit?"HIT":"MISS");
            assert.equal(result.body,hit?body:freshBody);
            assert.equal(deletes,hit?0:1);
            assert.equal(innerParses,hit?1:0);
            assert.equal(map.has(cacheRequest.url),hit);
            assert.equal(d1.stats.writes,0);
          }
        }
      }
    }finally{
      edgeCache.put=originalPut;edgeCache.delete=originalDelete;JSON.parse=parse;
      Date.now=()=>base*1000;reset();
    }
  });

  test("T08: matching cache metadata never bypasses private DTO validation in CURRENT/Hono (v5/legacy)", async () => {
    for (const [format, body, schemaVersion] of [
      ["v5", '{"schema_version":5,"auth_user_id":"secret"}', 5],
      ["legacy", '[{"auth_user_id":"secret"}]', 1],
    ]) {
      for (const [runtime, request] of [["CURRENT", current], ["Hono", hono]]) {
        reset();
        const key = "public-event-export:9:export-event:" + format + ":60";
        const cacheRequest = new Request("https://flamenode.internal/public-json/" + encodeURIComponent(key));
        await edgeCache.put(cacheRequest, new Response(JSON.stringify({
          payload: {
            body,
            metadata: { marker: "public-export-validated-v1", format, schema_version: schemaVersion },
          },
          stored_at: 1700000200,
        })));
        const result = await request("export-event?format=" + format + "&update=scheduled");
        assert.equal(result.status, 200, runtime + " " + format);
        assert.equal(result.headers.get("X-FlameNode-Cache"), "MISS",
          runtime + " must reject poisoned cache even with matching metadata");
        assert.doesNotMatch(await result.text(), /auth_user_id|secret/, runtime + " " + format);
        await Promise.all(globalThis.__eventExport.pending);
        assert.equal(d1.stats.writes, 0, runtime + " must not write D1");
      }
    }
  });
  test("T05: fail closed on D1 error; GET performs no D1 writes", async () => {
    reset();
    const ok = await hono("export-event");
    assert.equal(ok.status, 200);
    assert.equal(d1.stats.writes, 0);
    globalThis.__eventExport.dbError = true;
    const error = await hono("export-event");
    assert.equal(error.status, 200, "direct D1 fake is independent of CURRENT proxy error");
    const missing = await app.fetch(new Request(origin + "export-event"), { DB: null }, ctx);
    assert.equal(missing.status, 503);
    assert.equal(await missing.text(), '{"error":"db_unavailable"}');
    const throwingEnv = {};
    Object.defineProperty(throwingEnv, "DB", {
      get() { throw new Error("secret-D1-provider-detail"); },
    });
    const bindingFailure = await app.fetch(new Request(origin + "export-event"), throwingEnv, ctx);
    assert.equal(bindingFailure.status, 503);
    assert.equal(bindingFailure.headers.get("Cache-Control"), "no-store");
    const failureBody = await bindingFailure.text();
    assert.equal(failureBody, '{"error":"db_unavailable"}');
    assert.doesNotMatch(failureBody, /secret-D1-provider-detail/);
    assert.equal(d1.stats.writes, 0);
  });
  test("SEC-575: v5 scheduledキャッシュは生成時刻が変わってもCURRENT/HonoでHITする", async () => {
    const path = "export-event?format=v5&update=scheduled&refresh=1440";
    for (const request of [current, hono]) {
      reset();
      Date.now = () => 1700000200000;
      try {
        const first = await normalized(await request(path));
        assert.equal(first.status, 200);
        assert.equal(first.headers["X-FlameNode-Cache"], "MISS");
        await Promise.all(globalThis.__eventExport.pending);
        Date.now = () => 1700000320000;
        const next = await normalized(await request(path));
        assert.equal(next.status, 200);
        assert.equal(next.headers["X-FlameNode-Cache"], "HIT");
        assert.equal(next.body, first.body, "cached generated_at provenance must not change on HIT");
        assert.equal(next.headers.ETag, first.headers.ETag);
        assert.equal(d1.stats.writes, 0);
      } finally {
        Date.now = () => 1700000200000;
      }
    }
    reset();
  });
  test("SEC-575: v5 realtime micro-cache can reuse a snapshot after 2 seconds, but never revoked data", async () => {
    const path = "export-event?format=v5&update=realtime";
    for (const request of [current, hono]) {
      reset();
      Date.now = () => 1700000200000;
      try {
        const first = await normalized(await request(path));
        assert.equal(first.status, 200);
        Date.now = () => 1700000202000;
        const next = await normalized(await request(path));
        assert.equal(next.status, 200);
        assert.equal(next.body, first.body, "micro-cache must reuse the original v5 body across generated_at drift");
        sqlite.exec("UPDATE videos SET visibility_status='private' WHERE id='public-video'");
        const revoked = await normalized(await request(path));
        assert.equal(revoked.status, 200);
        assert.doesNotMatch(revoked.body, /public-video|公開作品/);
        sqlite.exec("UPDATE videos SET visibility_status='public' WHERE id='public-video'");
      } finally {
        Date.now = () => 1700000200000;
      }
    }
    reset();
  });

  test("T07: Cache API HIT is gated and keeps status/ETag/refresh headers", async () => {
    reset();
    const path = "export-event?format=v5&update=scheduled&refresh=1440";
    const first = await normalized(await hono(path));
    await Promise.all(globalThis.__eventExport.pending);
    const next = await normalized(await hono(path));
    assert.equal(first.status, 200);
    assert.equal(first.headers["X-FlameNode-Cache"], "MISS");
    assert.equal(next.headers["X-FlameNode-Cache"], "HIT");
    assert.equal(next.body, first.body);
    assert.equal(next.headers.ETag, first.headers.ETag);
    assert.equal(d1.stats.writes, 0);
  });

  test("SEC-575 staged single-statement export matches CURRENT relations and rejects revoked visibility", async () => {
    const { drizzle: drizzleD1 } = await import("drizzle-orm/d1");
    const { loadEventExportSnapshot, loadEventExportSnapshotSingleReadCandidate } =
      await import("@flamenode/server-core/eventExport/data");
    const { buildEventExportPayloadForFormat } = await import("@flamenode/server-core/eventExport/payload");
    const db = drizzleD1(d1, { schema });
    reset();
    sqlite.exec("SAVEPOINT export_single_statement");
    try {
      sqlite.exec(`
        INSERT INTO events (id, title, visibility_status, created_at, updated_at, max_slots_per_video, public_api_enabled)
          VALUES ('empty-575', 'Empty', 'public', 100, 100, 1, 1);
        INSERT INTO event_staff (id, event_id, x_user_id, display_name, is_public, created_at, updated_at)
          VALUES ('ss-public', 'export-event', 'ss-x', 'Public staff', 1, 100, 100),
                 ('ss-private', 'export-event', 'ss-private-x', 'Private staff', 0, 101, 101);
        INSERT INTO video_members (id, video_id, x_user_id, name, role, order_index, is_public_member)
          VALUES ('ss-m1', 'public-video', 'ss-x', '公開メンバー', 'music', 1, 1),
                 ('ss-m2', 'public-video', NULL, 'Anonymous', NULL, 2, 1),
                 ('ss-m3', 'public-video', NULL, 'private-member-canary', NULL, 3, 0);
        INSERT INTO software_catalog (id, name, normalized_name)
          VALUES ('ss-soft1', 'Z software', 'ss-soft1'), ('ss-soft2', 'A software', 'ss-soft2');
        INSERT INTO video_softwares (video_id, software_id, raw_label)
          VALUES ('public-video', 'ss-soft1', 'Z label'), ('public-video', 'ss-soft2', 'A label');
        INSERT INTO event_custom_questions (id, event_id, question_key, label, sort_order, visibility, is_active)
          VALUES ('ss-q1','export-event','public_q','Public',1,'public',1),
                 ('ss-q2','export-event','review_q','Review',2,'review',1),
                 ('ss-q3','export-event','private_q','private-question-canary',3,'private',1),
                 ('ss-q4','export-event','inactive_q','inactive-question-canary',4,'public',0);
        INSERT INTO video_custom_answers (video_id,event_id,question_id,answer_text,answer_json)
          VALUES ('public-video','export-event','ss-q1','quoted "雪"',NULL),
                 ('public-video','export-event','ss-q2',NULL,'["yes","no"]'),
                 ('public-video','export-event','ss-q3','private-answer-canary',NULL),
                 ('public-video','export-event','ss-q4','inactive-answer-canary',NULL);
        INSERT INTO video_chapters (id,video_id,x_user_id,chapter_time,chapter_label,note,visibility,created_at,updated_at)
          VALUES ('ss-c1','public-video','ss-x',0.5,'Public chapter',NULL,'public',100,100),
                 ('ss-c2','public-video','ss-x',1.25,'private-chapter-canary',NULL,'private',100,100);
        INSERT INTO video_events (video_id,event_id) VALUES ('public-video','export-event'), ('public-video','hidden-event');
        INSERT INTO videos (id,title,submitted_by_user_id,creator_display_name,primary_event_id,visibility_status,scheduled_time)
          VALUES ('ss-shared','Shared','submitter','Creator','hidden-event','public',1700000130);
        INSERT INTO video_events (video_id,event_id) VALUES ('ss-shared','export-event');
      `);
      const check = async (id, expectedReads) => {
        const start = d1.stats.statements;
        const old = await loadEventExportSnapshot(db, id);
        assert.equal(d1.stats.statements - start, expectedReads);
        const before = d1.stats.statements;
        const next = await loadEventExportSnapshotSingleReadCandidate(db, id);
        assert.equal(d1.stats.statements - before, 1, "one logical D1 read");
        assert.deepEqual(next, old, "exact same snapshot values and ordering");
        if (next) {
          for (const format of ["v5", "legacy"]) {
            assert.equal(JSON.stringify(buildEventExportPayloadForFormat(next, format, 1700000200, "scheduled")),
              JSON.stringify(buildEventExportPayloadForFormat(old, format, 1700000200, "scheduled")));
          }
        }
        return next;
      };
      for (const id of ["hidden-event", "disabled-event", "missing-575"]) assert.equal(await check(id, 1), null);
      assert.deepEqual((await check("empty-575", 3)).videos, []);
      const first = await check("export-event", 8);
      assert.equal(first.videos.length, 2);
      assert.equal(first.event.public_staff.length, 1);
      assert.equal(first.videos[0].members.length, 2);
      assert.equal(first.videos[0].answers.length, 2);
      assert.equal(first.videos[0].chapters.length, 1);
      assert.equal(first.videos[0].softwares.length, 2);
      // 0043 removes video_softwares.order_index. The public DTO synthesizes
      // this order from software name / raw label, not legacy stored order.
      assert.deepEqual(first.videos[0].softwares.map(({ name, order_index }) => [name, order_index]),
        [["A software", 0], ["Z software", 1]]);
      assert.deepEqual(first.videos[0].event_ids, ["export-event"]);
      const fixtureText = JSON.stringify(first);
      assert.doesNotMatch(fixtureText, /private-member-canary|private-answer-canary|inactive-answer-canary|private-chapter-canary/);
      // Simulate independently revoked fields without changing the event's timestamp.
      sqlite.exec("UPDATE event_staff SET is_public=0 WHERE id='ss-public'; UPDATE video_members SET is_public_member=0 WHERE id='ss-m1'; UPDATE video_chapters SET visibility='private' WHERE id='ss-c1'");
      const after = await check("export-event", 8);
      assert.equal(after.event.public_staff.length, 0);
      assert.equal(after.videos[0].members.length, 1);
      assert.equal(after.videos[0].chapters.length, 0);
      sqlite.exec("UPDATE videos SET visibility_status='private' WHERE id='public-video'");
      assert.deepEqual((await check("export-event", 8)).videos.map(v=>v.id), ["ss-shared"]);
      sqlite.exec("UPDATE events SET public_api_enabled=0 WHERE id='export-event'");
      assert.equal(await check("export-event", 1), null);
      sqlite.exec("UPDATE events SET public_api_enabled=1 WHERE id='export-event'; UPDATE videos SET visibility_status='public' WHERE id='public-video'");
      // Preserve raw REAL precision; SQLite json_array can round these values.
      sqlite.prepare("UPDATE videos SET score=? WHERE id='public-video'").run(0.12345678901234567);
      const precision = await check("export-event", 8);
      assert.equal(precision.videos[0].score, 0.12345678901234567);
      const nulId = "ss-nul\u0000tail";
      sqlite.prepare("INSERT INTO videos (id,title,submitted_by_user_id,creator_display_name,primary_event_id,visibility_status,scheduled_time) VALUES (?,?,'submitter','Creator','export-event','public',1700000001)").run(nulId,"ambiguous");
      let beforeBad = d1.stats.statements;
      await assert.rejects(loadEventExportSnapshotSingleReadCandidate(db,"export-event"), /event_export_snapshot_invalid_receipt/);
      assert.equal(d1.stats.statements-beforeBad,1);
      sqlite.prepare("DELETE FROM videos WHERE id=?").run(nulId);
      const originalTitle = sqlite.prepare("SELECT title FROM videos WHERE id='public-video'").get().title;
      sqlite.prepare("UPDATE videos SET title=? WHERE id='public-video'").run("prefix\u0000ambiguous-suffix");
      beforeBad = d1.stats.statements;
      await assert.rejects(loadEventExportSnapshotSingleReadCandidate(db,"export-event"), /event_export_snapshot_invalid_receipt/);
      assert.equal(d1.stats.statements-beforeBad,1);
      sqlite.prepare("UPDATE videos SET title=? WHERE id='public-video'").run(originalTitle);
      const insertBulk = sqlite.prepare("INSERT INTO videos (id,title,submitted_by_user_id,creator_display_name,primary_event_id,visibility_status,scheduled_time) VALUES (?,?,'submitter','Creator','export-event','public',?)");
      for (let i=0;i<501;i++) insertBulk.run("ss-bulk-"+i,"bulk "+i,1700000300+i);
      const bounded = await check("export-event", 8);
      assert.equal(bounded.videos.length,500);
      assert.equal(bounded.truncated,true);
      assert.equal(d1.stats.writes,0);
    } finally {
      sqlite.exec("ROLLBACK TO export_single_statement; RELEASE export_single_statement");
    }
  });

  test("T06: upper bound 500 public videos; record response byte budget (64 KiB)", async () => {
    reset();
    const stmt = sqlite.prepare("INSERT INTO videos (id, title, submitted_by_user_id, creator_display_name, primary_event_id, visibility_status, scheduled_time) VALUES (?, ?, 'submitter', 'creator', 'export-event', 'public', ?)");
    for (let i = 0; i < 500; i++) stmt.run(`bulk-${i}`, `upper bound video ${i}`, 1700000200 + i);
    const started = performance.now();
    const result = await hono("export-event?format=v5");
    const cpuWallMs = performance.now() - started;
    const body = await result.text();
    const bytes = Buffer.byteLength(body);
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(body).videos.length, 500);
    assert.equal(JSON.parse(body).meta.truncated, true);
    assert.equal(d1.stats.writes, 0);
    console.log(`MIG-0632 upper-bound: payload_bytes=${bytes}, wall_ms=${cpuWallMs.toFixed(2)} (wall-clock, NOT authoritative CPU)`);
    assert.ok(bytes > 0);
  });
}
