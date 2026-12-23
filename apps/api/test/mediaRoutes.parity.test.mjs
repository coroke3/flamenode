// MIG-0646 RH-023/024/025: Hono integration on fake Cloudflare bindings.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SLOT_SUBMISSION_ICON_LOOKUP_SQL } from "../src/routes/media/slotSubmissionIcon.ts";
import { app } from "../src/app.ts";
import {
  clearPublicMediaAccessCacheForTest,
  PUBLIC_MEDIA_CACHE_CONTROL,
  readCachedMediaBytes,
  putPublicMediaCacheCopy,
  normalizePublicMediaContentType,
  isPublicMediaObjectSafe,
} from "../src/routes/media/publicMedia.ts";
import { createManageXIconUrl } from "../src/routes/media/manageXIcon.ts";

const SLOT = "slot_11111111-1111-4111-8111-111111111111";
const SIGNING_SECRET = "test-only-local-secret";
const bytes = new Uint8Array([1, 2, 3, 4]);
const validRow = {
  slot_status: "submitted",
  reserved_by_user_id: "u_owner",
  slot_x_user_id: "x_owner",
  slot_visibility_mode: "public_name",
  event_visibility_status: "public",
  creator_icon_url: "/api/media/video-icons/owner/icon.png",
};

function bindings({ objectBytes = bytes, allowed = 1, row = validRow, r2Fail = false, r2Missing = false, d1Fail = false, sessionUser = null, bucket = true } = {}) {
  const calls = { queries: [], objects: [], session: 0 };
  const env = {
    AUTH_SECRET: SIGNING_SECRET,
    DB: {
      prepare(sql) {
        calls.queries.push(sql);
        return {
          bind(...args) {
            return {
              async first() {
                if (d1Fail) throw Error("db down");
                if (sql.includes("FROM slots s")) return row;
                if (sql.includes('FROM "session" s')) {
                  calls.session++;
                  return sessionUser
                    ? {
                      session_expires: Date.now() + 100000,
                      user_id: sessionUser.id,
                      user_name: "user",
                      user_email: null,
                      user_image: null,
                      user_role: "user",
                      user_is_banned: sessionUser.banned ? 1 : 0,
                      user_active_x_user_id: sessionUser.xId,
                      user_active_x_id_invalid: 0,
                    }
                    : null;
                }
                return allowed ? { allowed: 1 } : null;
              },
            };
          },
        };
      },
    },
    ...(bucket ? { BUCKET: {
      async head(key) {
        calls.heads = calls.heads ?? [];
        calls.heads.push(key);
        if (r2Fail) throw Error("r2 down");
        if (r2Missing) return null;
        return {
          size: objectBytes.byteLength,
          httpEtag: '"test-etag"',
          httpMetadata: { contentType: "image/png" },
        };
      },
      async get(key) {
        calls.objects.push(key);
        if (r2Fail) throw Error("r2 down");
        if (r2Missing) return null;
        return {
          size: objectBytes.byteLength,
          body: objectBytes,
          httpEtag: '"test-etag"',
          httpMetadata: { contentType: "image/png" },
        };
      },
    } } : {}),
  };
  return { env, calls };
}

const request = (path, env, headers = {}) =>
  app.request(`https://flamenode.net${path}`, { method: "GET", headers }, env);

test.beforeEach(() => clearPublicMediaAccessCacheForTest());

test("T01 public image: valid artifact, byte payload, type/TTL, 304 etag", async () => {
  const { env, calls } = bindings();
  const key = "/api/media/video-icons/owner/icon.png";
  const res = await request(key, env);
  assert.equal(res.status, 200);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
  assert.equal(res.headers.get("cache-control"), PUBLIC_MEDIA_CACHE_CONTROL);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(calls.queries.length, 1);
  assert.deepEqual(calls.objects, ["video-icons/owner/icon.png"]);
  const conditional = await request(key, env, { "If-None-Match": '"test-etag"' });
  assert.equal(conditional.status, 304);
});

test("RH-023/RH-024/RH-025: media MIME normalization admits only HTTP OWS and valid image tokens", () => {
  for (const [raw, expected] of [
    ["image/png", "image/png"], ["\tIMAGE/JPEG \t; charset=binary", "image/jpeg"],
    ["image/webp; x=opaque", "image/webp"], [" image/png\t", "image/png"],
  ]) {
    assert.equal(normalizePublicMediaContentType(raw), expected);
    assert.equal(isPublicMediaObjectSafe({ size: 1, contentType: raw }), true);
  }
  for (const raw of [
    ...["\u00a0", "\u2003", "\ufeff", "\u2028", "\v", "\f", "\r", "\n"].flatMap(ws => [ws + "image/png", "image/png" + ws + "; x=y"]),
    "image/png; x=\r\nvalue", "image/png; x=\0value", "image/png; x=\x7fvalue",
    "image /png", "image/png, image/jpeg", "text/html", "image/svg+xml",
    "", null, undefined, 7, { split: () => ["image/png"] },
  ]) {
    assert.equal(normalizePublicMediaContentType(raw), null);
    assert.equal(isPublicMediaObjectSafe({ size: 1, contentType: raw }), false);
  }
});

test("T01 invalid external/traversal key rejects before touching D1/R2", async () => {
  const { env, calls } = bindings();
  for (const path of [
    "/api/media/private/hidden.png",
    "/api/media/video-icons/%2e%2e/private.png",
    "/api/media/video-icons/evil%5csecret.png",
    "/api/media/video-icons/%00evil.png",
    "/api/media/video-icons/",
  ]) {
    const res = await request(path, env);
    assert.equal(res.status, 404, path);
  }
  assert.equal(calls.queries.length, 0);
  assert.equal(calls.objects.length, 0);
});

test("RH-023: Hono never caches temporary public-image 404 before later republish", async () => {
  const url = "/api/media/event-icons/republish/image.png";
  const invalid = bindings();
  const badPath = await request("/api/media/private/hidden.png", invalid.env);
  assert.equal(badPath.status, 404);
  assert.equal(badPath.headers.get("cache-control"), "no-store");
  assert.equal(badPath.headers.get("x-content-type-options"), "nosniff");
  assert.equal(invalid.calls.queries.length, 0);
  const restricted = bindings({ allowed: 0 });
  const denied = await request(url, restricted.env, { "If-None-Match": '"test-etag"' });
  assert.equal(denied.status, 404, "conditional GET must not transform a revoked image into 304");
  assert.equal(denied.headers.get("cache-control"), "no-store");
  assert.equal(denied.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(restricted.calls.objects, []);
  const missing = bindings({ r2Missing: true });
  const missingResponse = await request(url, missing.env);
  assert.equal(missingResponse.status, 404);
  assert.equal(missingResponse.headers.get("cache-control"), "no-store");
  assert.deepEqual(missing.calls.objects, ["event-icons/republish/image.png"]);
  const republished = bindings({ allowed: 1 });
  const restored = await request(url, republished.env);
  assert.equal(restored.status, 200);
  assert.equal(restored.headers.get("cache-control"), "no-store");
  assert.equal(republished.calls.queries.length, 1);
});

test("T04 public ACL before R2 and failure -> 503 with retry header", async () => {
  const p = bindings({ allowed: 0 });
  assert.equal((await request("/api/media/video-icons/owner/icon.png", p.env)).status, 404);
  assert.equal(p.calls.objects.length, 0);
  clearPublicMediaAccessCacheForTest();
  const broken = bindings({ d1Fail: true });
  const denied = await request("/api/media/video-icons/owner/icon.png", broken.env);
  assert.equal(denied.status, 503);
  assert.equal(denied.headers.get("retry-after"), "30");
  assert.equal(denied.headers.get("cache-control"), "no-store");
  assert.equal(broken.calls.objects.length, 0);
  clearPublicMediaAccessCacheForTest();
  const r2 = bindings({ r2Fail: true });
  const error = await request("/api/media/video-icons/owner/icon.png", r2.env);
  assert.equal(error.status, 503);
  assert.equal(error.headers.get("retry-after"), "30");
});

test("T02 signed X icon: valid GET/304 and tampered/expired/missing secret -> 404, never R2", async () => {
  const valid = await createManageXIconUrl("xicons/u/icon.png", SIGNING_SECRET);
  assert.ok(valid);
  const ok = bindings();
  const res = await request(valid, ok.env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.match(res.headers.get("cache-control"), /^private, max-age=\d+, must-revalidate$/);
  assert.deepEqual(ok.calls.objects, ["xicons/u/icon.png"]);
  const notModified = await request(valid, ok.env, { "If-None-Match": '"test-etag"' });
  assert.equal(notModified.status, 304);

  const bad = bindings();
  const corrupted = new URL(valid, "https://flamenode.net");
  corrupted.searchParams.set("sig", "corrupted");
  assert.equal((await request(corrupted.pathname + corrupted.search, bad.env)).status, 404);
  assert.equal((await request("/api/media/manage-x-icon/xicons/u/icon.png", bad.env)).status, 404);
  const expired = new URL(valid, "https://flamenode.net");
  expired.searchParams.set("exp", "1");
  assert.equal((await request(expired.pathname + expired.search, bad.env)).status, 404);
  const withoutSecret = { ...bad.env, AUTH_SECRET: undefined };
  assert.equal((await request(valid, withoutSecret)).status, 404);
  assert.deepEqual(bad.calls.objects, []);
});

test("T03 slot icon rejects poisoned Cache API metadata and falls back to R2", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached = new Response(bytes, {
    headers: {
      "content-type": "text/html",
      etag: '"poisoned"',
      "set-cookie": "session=attacker",
      location: "https://attacker.invalid",
      "content-disposition": "attachment; filename=bad.html",
      "cache-control": "public, max-age=604800",
    },
  });
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match() { return cached?.clone() ?? null; },
        async put(_key, response) { cached = response.clone(); },
      },
    },
  });
  try {
    const { env, calls } = bindings({
      row: { ...validRow, creator_icon_url: "/api/media/video-icons/owner/icon.png" },
    });
    const response = await request(`/api/media/slot-submission-icon/${SLOT}`, env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("content-disposition"), null);
    assert.equal(calls.queries.length, 1, "D1 ACL must be checked before cache lookup");
    assert.equal(calls.objects.length, 1, "poisoned Cache API entry must fall back to R2");
    await response.arrayBuffer();

    cached = new Response(new Uint8Array(5 * 1024 * 1024 + 1), {
      headers: {
        "content-type": "image/png",
        etag: '"oversized"',
      },
    });
    const oversizedBindings = bindings({
      row: { ...validRow, creator_icon_url: "/api/media/video-icons/owner/icon.png" },
    });
    const oversized = await request(`/api/media/slot-submission-icon/${SLOT}`, oversizedBindings.env);
    assert.equal(oversized.status, 200);
    assert.equal(oversized.headers.get("content-type"), "image/png");
    assert.equal(oversized.headers.get("cache-control"), "no-store");
    assert.equal(oversizedBindings.calls.queries.length, 1, "D1 ACL must be checked before oversized cache body");
    assert.equal(oversizedBindings.calls.objects.length, 1, "oversized cache body must fall back to R2");
    await oversized.arrayBuffer();
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("T03 public slot icon cache HIT cannot bypass a fresh slot/event visibility probe", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const store = new Map();
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match(req) { return store.get(req.url)?.clone() ?? null; },
        async put(req, response) { store.set(req.url, response.clone()); },
      },
    },
  });
  try {
    const key = `/api/media/slot-submission-icon/${SLOT}`;
    const first = bindings();
    const publicResponse = await request(key, first.env);
    assert.equal(publicResponse.status, 200);
    await publicResponse.arrayBuffer();
    assert.equal(store.size, 1, "public response bytes are cached internally");
    assert.equal(first.calls.queries.length, 1);
    assert.equal(first.calls.objects.length, 1);

    // The same URL is now private. The next request must stop at the fresh D1
    // slot/event probe and must not read the previously cached image or R2.
    const revoked = bindings({
      row: { ...validRow, event_visibility_status: "private" },
    });
    const denied = await request(key, revoked.env);
    assert.equal(denied.status, 404);
    assert.equal(denied.headers.get("cache-control"), "no-store");
    assert.equal(revoked.calls.queries.length, 1, "visibility is re-read before Cache API");
    assert.equal(revoked.calls.objects.length, 0, "revoked slot must not read R2");
    assert.equal(store.size, 1, "denial does not overwrite or return the stale cache entry");
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("T03 public slot icon requires only one D1 probe, no session; private hides from guests", async () => {
  const pub = bindings({ row: { ...validRow, creator_icon_url: "https://images.example/p.png" } });
  const image = await request(`/api/media/slot-submission-icon/${SLOT}`, pub.env);
  assert.equal(image.status, 302);
  assert.equal(image.headers.get("location"), "https://images.example/p.png");
  assert.equal(pub.calls.queries.length, 1);
  assert.equal(pub.calls.session, 0);

  const privateIcon = bindings({ row: { ...validRow, slot_visibility_mode: "anonymous" } });
  const hidden = await request(`/api/media/slot-submission-icon/${SLOT}`, privateIcon.env);
  assert.equal(hidden.status, 404);
  assert.equal(hidden.headers.get("cache-control"), "no-store");
  assert.equal(privateIcon.calls.objects.length, 0);
});

test("T03 private slot icon owner session allowed, other/banned users denied and not cached", async () => {
  for (const [sessionUser, expected] of [
    [{ id: "u_owner", xId: "other-x", banned: false }, 200],
    [{ id: "u_other", xId: "other-x", banned: false }, 404],
    [{ id: "u_owner", xId: "x_owner", banned: true }, 404],
  ]) {
    const { env, calls } = bindings({
      row: { ...validRow, slot_visibility_mode: "anonymous" },
      sessionUser,
    });
    const response = await request(`/api/media/slot-submission-icon/${SLOT}`, env, {
      cookie: "__Secure-authjs.session-token=test-session",
    });
    assert.equal(response.status, expected);
    assert.equal(calls.queries.length, 2, "D1 slot probe then Auth.js session lookup");
    assert.equal(calls.session, 1);
    if (expected === 200) {
      assert.match(response.headers.get("cache-control"), /no-store/);
      assert.deepEqual(calls.objects, ["video-icons/owner/icon.png"]);
    } else {
      assert.equal(calls.objects.length, 0);
    }
  }
});

test("T04 invalid slot and storage outage, no storage on malformed id", async () => {
  const { env, calls } = bindings();
  const bad = await request("/api/media/slot-submission-icon/bad", env);
  assert.equal(bad.status, 404);
  assert.equal(calls.queries.length, 0);
  const storage = bindings({ d1Fail: true });
  const denied = await request(`/api/media/slot-submission-icon/${SLOT}`, storage.env);
  assert.equal(denied.status, 503);
  assert.equal(denied.headers.get("retry-after"), "30");
  const missing = await request(`/api/media/slot-submission-icon/${SLOT}`, { DB: env.DB });
  assert.equal(missing.status, 503);
});

test("T04: throwing Cloudflare binding getters fail closed without leaking provider errors", async () => {
  const sentinel = "PRIVATE_MEDIA_GETTER_SENTINEL";
  for (const key of ["DB", "BUCKET"]) {
    const { env, calls } = bindings();
    Object.defineProperty(env, key, {
      configurable: true,
      get() { throw new Error(sentinel); },
    });
    for (const path of [
      "/api/media/video-icons/owner/icon.png",
      `/api/media/slot-submission-icon/${SLOT}`,
    ]) {
      clearPublicMediaAccessCacheForTest();
      const response = await request(path, env);
      assert.equal(response.status, 503, key + " " + path);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("retry-after"), "30");
      assert.doesNotMatch(await response.text(), /PRIVATE_MEDIA_GETTER_SENTINEL/);
    }
    assert.equal(calls.queries.length, 0);
    assert.equal(calls.objects.length, 0);
  }
  for (const key of ["BUCKET", "AUTH_SECRET"]) {
    const { env, calls } = bindings();
    Object.defineProperty(env, key, {
      configurable: true,
      get() { throw new Error(sentinel); },
    });
    const response = await request("/api/media/manage-x-icon/xicons/u/icon.png", env);
    assert.equal(response.status, 404, key);
    assert.doesNotMatch(await response.text(), /PRIVATE_MEDIA_GETTER_SENTINEL/);
    assert.deepEqual(calls.objects, []);
    assert.deepEqual(calls.queries, []);
  }
});

test("T04: cached public image must fail closed when D1 binding is missing", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const { env, calls } = bindings();
  const sentinel = "CACHE_HIT_MUST_NOT_READ_BINDINGS";
  for (const key of ["DB", "BUCKET"]) {
    Object.defineProperty(env, key, {
      configurable: true,
      get() { throw new Error(sentinel); },
    });
  }
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match() {
          return new Response(new Uint8Array(bytes), {
            headers: { "content-type": "image/png", "etag": '"cached"' },
          });
        },
      },
    },
  });
  try {
    const response = await request("/api/media/video-icons/owner/icon.png", env);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(calls.queries.length, 0);
    assert.equal(calls.objects.length, 0);
  } finally {
    if (original) Object.defineProperty(globalThis, "caches", original);
    else delete globalThis.caches;
  }
});

test("GET-only and CURRENT signature 404 contract despite task card T02 saying 403", async () => {
  const { env } = bindings();
  const res = await app.request("https://flamenode.net/api/media/video-icons/owner/icon.png", { method: "POST" }, env);
  assert.equal(res.status, 404);
  const nextRoute = readFileSync(new URL("../../../app/api/media/manage-x-icon/[...key]/route.ts", import.meta.url), "utf8");
  const currentSource = readFileSync(new URL("../../../src/lib/media/manageXIcon.ts", import.meta.url), "utf8");
  assert.match(nextRoute, /serveManageXIcon/);
  assert.match(currentSource, /if \(!validSignature\)\s*\{\s*return new Response\("Not found", \{ status: 404 \}\)/);
});

test("T04 privacy: cache entries cannot inject redirects, cookies, MIME or stale public headers", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached = null;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match() { return cached?.clone() ?? null; },
        async put(_key, response) { cached = response.clone(); },
      },
    },
  });
  try {
    const { env, calls } = bindings();
    const key = "/api/media/video-icons/owner/icon.png";
    cached = new Response(null, {
      status: 302,
      headers: { location: "https://attacker.invalid", "cache-control": "public, max-age=604800" },
    });
    const ignoredRedirect = await request(key, env);
    assert.equal(ignoredRedirect.status, 200, "cached redirects are not public media");
    assert.equal(ignoredRedirect.headers.get("location"), null);
    assert.equal(calls.objects.length, 1, "invalid cached response causes a fresh R2 read");
    await ignoredRedirect.arrayBuffer();

    cached = new Response(bytes, {
      status: 200,
      headers: { "content-type": "text/html", etag: '"bad-type"' },
    });
    const ignoredHtml = await request(key, env);
    assert.equal(ignoredHtml.status, 200);
    assert.equal(ignoredHtml.headers.get("content-type"), "image/png");
    assert.equal(calls.objects.length, 2, "invalid cached MIME falls back to R2");
    await ignoredHtml.arrayBuffer();

    cached = new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "image/png", etag: '"test-etag"',
        "set-cookie": "session=should-not-forward",
        location: "https://attacker.invalid",
        "content-disposition": "attachment; filename=bad.html",
        "cache-control": "public, max-age=604800",
      },
    });
    const safeHit = await request(key, env);
    assert.equal(safeHit.status, 200);
    assert.equal(safeHit.headers.get("content-type"), "image/png");
    assert.equal(safeHit.headers.get("cache-control"), "no-store");
    assert.equal(safeHit.headers.get("x-content-type-options"), "nosniff");
    for (const header of ["set-cookie", "location", "content-disposition"]) {
      assert.equal(safeHit.headers.get(header), null, header + " must not escape the edge cache");
    }
    assert.equal(calls.objects.length, 2, "valid cached bytes do not reread R2");
    await safeHit.arrayBuffer();

    // The actual stream length is authoritative; old entries may omit or
    // under-report Content-Length. Oversized bytes must never be served.
    for (const [index, headers] of [
      { "content-type": "image/png", etag: '"cached-no-length"' },
      { "content-type": "image/png", etag: '"cached-underreported"', "content-length": "1" },
    ].entries()) {
      cached = new Response(new Uint8Array(5 * 1024 * 1024 + 1), { headers });
      const oversized = await request(key, env);
      assert.equal(oversized.status, 200);
      assert.equal(calls.objects.length, 3 + index, "oversized cache body must fall back to R2");
      await oversized.arrayBuffer();
    }

    // The oversized legacy cache entry is replaced by the fresh R2 response, so
    // conditional validation must use the R2 ETag rather than the rejected cache ETag.
    const conditional = await request(key, env, { "If-None-Match": '"test-etag"' });
    assert.equal(conditional.status, 304);
    assert.equal(conditional.headers.get("cache-control"), "no-store");
    assert.equal(conditional.headers.get("set-cookie"), null);
    assert.equal(conditional.headers.get("location"), null);
    assert.equal(calls.queries.length, 6, "every conditional, cache hit, and oversized-cache fallback still rechecks the D1 ACL");
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("T04 privacy: an existing image cache HIT never bypasses a revoked D1 ACL", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const store = new Map();
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match(req) { return store.get(req.url)?.clone() ?? null; },
        async put(req, res) { store.set(req.url, res.clone()); },
      },
    },
  });
  try {
    const { env, calls } = bindings();
    let allowed = true;
    env.DB.prepare = (sql) => {
      calls.queries.push(sql);
      return { bind: () => ({ first: async () => allowed ? { allowed: 1 } : null }) };
    };
    const key = "/api/media/event-icons/event/revoked.png";
    const first = await request(key, env);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.equal(store.size, 1);
    allowed = false;
    const revoked = await request(key, env);
    assert.equal(revoked.status, 404);
    assert.equal(calls.queries.length, 2, "every request must recheck visibility in D1");
    assert.equal(calls.objects.length, 1, "revocation must not read cached/R2 bytes");
    const conditional = await request(key, env, { "If-None-Match": '"test-etag"' });
    assert.equal(conditional.status, 404, "revoked media must not return 304");
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});


test("private-video anonymous slot icon revocation: real SQLite joins and HTTP refuse stale public icon", async () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE events (id TEXT PRIMARY KEY, slot_visibility_mode TEXT, visibility_status TEXT);
      CREATE TABLE videos (id TEXT PRIMARY KEY, visibility_status TEXT, creator_icon_url TEXT);
      CREATE TABLE slots (
        id TEXT PRIMARY KEY, event_id TEXT, video_id TEXT,
        status TEXT, reserved_by_user_id TEXT, x_user_id TEXT
      );
      INSERT INTO events VALUES ('evt-1', 'public_name', 'public');
      INSERT INTO videos VALUES ('vid-1', 'public', 'https://images.example/icon.png');
      INSERT INTO slots VALUES ('${SLOT}', 'evt-1', 'vid-1', 'submitted', 'u_owner', 'x_owner');
    `);
    const state = { reads: 0, objects: 0 };
    const env = {
      DB: {
        prepare(query) {
          assert.equal(query, SLOT_SUBMISSION_ICON_LOOKUP_SQL);
          state.reads++;
          return {
            bind(slotId) {
              return { first: async () => sqlite.prepare(query).get(slotId) ?? null };
            },
          };
        },
      },
      BUCKET: {
        async get() { state.objects++; throw new Error("R2 must never be touched for external icon"); },
      },
    };
    const iconUrl = `/api/media/slot-submission-icon/${SLOT}`;
    const publiclyVisible = await request(iconUrl, env);
    assert.equal(publiclyVisible.status, 302);
    assert.equal(publiclyVisible.headers.get("location"), "https://images.example/icon.png");
    assert.equal(publiclyVisible.headers.get("cache-control"), "no-store");
    sqlite.prepare("UPDATE videos SET visibility_status = 'private' WHERE id = 'vid-1'").run();
    const revoked = await request(iconUrl, env);
    assert.equal(revoked.status, 404, "a private video must revoke anonymous icon access immediately");
    assert.equal(revoked.headers.get("cache-control"), "no-store");
    assert.equal(state.reads, 2, "one fresh D1 access proof per request");
    assert.equal(state.objects, 0, "neither HTTP response reads R2");
    sqlite.prepare("UPDATE events SET slot_visibility_mode = 'anonymous' WHERE id = 'evt-1'").run();
    const viewerRequired = await request(iconUrl, env);
    assert.equal(viewerRequired.status, 404, "existing owner-only private mode remains gated");
  } finally {
    sqlite.close();
  }
});


test("RH-023/RH-025: Hono isolates exact R2 keys and separate cache namespaces", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const store = new Map();
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { default: {
      async match(req) {
        const entry = store.get(req.url);
        return entry ? new Response(entry.body, { headers: entry.headers }) : null;
      },
      async put(req, res) {
        store.set(req.url, { body: await res.arrayBuffer(), headers: new Headers(res.headers) });
      },
    } },
  });
  try {
    const a = "video-icons/owner/icon.png", b = "video-icons/owner/./icon.png";
    const slotA = SLOT, slotB = "slot_22222222-2222-4222-8222-222222222222";
    let bPublic = true;
    const { env, calls } = bindings();
    env.DB.prepare = (sql) => {
      calls.queries.push(sql);
      return { bind: (...args) => ({ first: async () => {
        if (sql.includes("FROM slots s")) {
          const isB = args[0] === slotB;
          return { ...validRow, creator_icon_url: "/api/media/" + (isB ? b : a),
            event_visibility_status: !isB || bPublic ? "public" : "private" };
        }
        return args.includes(b) && !bPublic ? null : { allowed: 1 };
      } }) };
    };
    env.BUCKET.head = async (key) => {
      assert.ok(key === a || key === b, "exact R2 key");
      return { size: 1, httpEtag: key === a ? '"a"' : '"b"',
        httpMetadata: { contentType: "image/png" } };
    };
    env.BUCKET.get = async (key) => {
      calls.objects.push(key);
      assert.ok(key === a || key === b, "exact R2 key");
      return { size: 1, body: Uint8Array.of(key === a ? 1 : 2), httpEtag: key === a ? '"a"' : '"b"',
        httpMetadata: { contentType: "image/png" } };
    };
    const publicPath = key => "/api/media/" + encodeURIComponent(key);
    const slotPath = id => "/api/media/slot-submission-icon/" + id;
    for (const path of [publicPath(b), slotPath(slotB)]) {
      const warm = await request(path, env);
      assert.equal(warm.status, 200);
      assert.deepEqual([...new Uint8Array(await warm.arrayBuffer())], [2]);
    }
    assert.deepEqual(calls.objects, [b, b]);
    bPublic = false;
    for (const path of [publicPath(b), slotPath(slotB)]) {
      assert.equal((await request(path, env, { "If-None-Match": '"b"' })).status, 404);
    }
    assert.deepEqual(calls.objects, [b, b]);
    for (const path of [publicPath(a), slotPath(slotA)]) {
      const fresh = await request(path, env, { "If-None-Match": '"b"' });
      assert.equal(fresh.status, 200);
      assert.equal(fresh.headers.get("etag"), '"a"');
      assert.equal(fresh.headers.get("cache-control"), "no-store");
      assert.deepEqual([...new Uint8Array(await fresh.arrayBuffer())], [1]);
    }
    assert.deepEqual(calls.objects, [b, b, a, a]);
    assert.equal((await request(publicPath(a), env, { "If-None-Match": '"a"' })).status, 304);
    const hit = await request(slotPath(slotA), env);
    assert.deepEqual([...new Uint8Array(await hit.arrayBuffer())], [1]);
    assert.deepEqual(calls.objects, [b, b, a, a]);
    assert.equal(calls.queries.length, 8);
    assert.equal(store.size, 4);
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-023 Hono: rejected Cache API bodies are cancelled without delaying R2 fallback", { timeout: 10000 }, async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached;
  let cancels = 0;
  let matches = 0;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { default: {
      async match() { matches++; return cached; },
      async put(_key, response) { await response.arrayBuffer(); },
    } },
  });
  try {
    const invalid = [
      { status: 302, headers: { "content-type": "image/png", etag: '"old"' } },
      { status: 200, headers: { "content-type": "text/html", etag: '"old"' } },
      { status: 200, headers: { "content-type": "image/png\u00a0; x=y", etag: '"old"' } },
      { status: 200, headers: { "content-type": "image/png" } },
      { status: 200, headers: { "content-type": "image/png", etag: '"old"', "content-length": "bogus" } },
      { status: 200, headers: { "content-type": "image/png", etag: '"old"', "content-length": "5242881" } },
    ];
    for (const init of invalid) {
      for (const mode of ["ok", "throw", "reject", "pending"]) {
        cancels = 0;
        matches = 0;
        cached = new Response(new ReadableStream({
          cancel() {
            cancels++;
            if (mode === "throw") throw new Error("fixture cancellation");
            if (mode === "reject") return Promise.reject(new Error("fixture cancellation"));
            if (mode === "pending") return new Promise(() => {});
          },
        }), init);
        const { env, calls } = bindings();
        const response = await request("/api/media/video-icons/owner/icon.png", env);
        assert.deepEqual([calls.queries.length, calls.objects.length], [1, 1]);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "image/png");
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...bytes]);
        assert.equal(matches, 1);
        assert.equal(cancels, 1, `${init.status}/${mode}: discard exactly once`);
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-025 Hono: rejected Cache API bodies are cancelled without delaying R2 fallback", { timeout: 10000 }, async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached;
  let cancels = 0;
  let matches = 0;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { default: {
      async match() { matches++; return cached; },
      async put(_key, response) { await response.arrayBuffer(); },
    } },
  });
  try {
    const invalid = [
      { status: 302, headers: { "content-type": "image/png", etag: '"old"' } },
      { status: 200, headers: { "content-type": "text/html", etag: '"old"' } },
      { status: 200, headers: { "content-type": "image/png\u00a0; x=y", etag: '"old"' } },
      { status: 200, headers: { "content-type": "image/png" } },
    ];
    for (const init of invalid) {
      for (const mode of ["ok", "throw", "reject", "pending"]) {
        cancels = 0;
        matches = 0;
        cached = new Response(new ReadableStream({
          cancel() {
            cancels++;
            if (mode === "throw") throw new Error("fixture cancellation");
            if (mode === "reject") return Promise.reject(new Error("fixture cancellation"));
            if (mode === "pending") return new Promise(() => {});
          },
        }), init);
        const { env, calls } = bindings();
        const response = await request(`/api/media/slot-submission-icon/${SLOT}`, env);
        assert.deepEqual([calls.queries.length, calls.objects.length], [1, 1]);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "image/png");
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [...bytes]);
        assert.equal(matches, 1);
        assert.equal(cancels, 1, `${init.status}/${mode}: discard exactly once`);
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});


test("RH-023/RH-025 Hono: fragmented Cache API receipts keep ACL and byte cap with released locks", { timeout: 10000 }, async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached, matches = 0;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { default: {
      async match() { matches++; return cached; },
      async put(_key, response) { await response.arrayBuffer(); },
    } },
  });
  const image = Uint8Array.from({ length: 16385 }, (_, i) => (i * 37 + 11) & 255);
  try {
    for (const path of ["/api/media/video-icons/owner/icon.png", `/api/media/slot-submission-icon/${SLOT}`]) {
      for (const mode of ["fragmented", "truncated", "size-mismatch", "fragment-limit", "overflow", "invalid", "read-error"]) {
        let offset = 0, blank = false, cancels = 0, fragments = 0;
        const stream = new ReadableStream({
          pull(controller) {
            if (mode === "overflow") { controller.enqueue(new Uint8Array(5 * 1024 * 1024 + 1)); return; }
            if (mode === "invalid") { controller.enqueue("not bytes"); return; }
            if (mode === "read-error") { controller.error(new Error("synthetic read failure")); return; }
            if (mode === "size-mismatch") {
              controller.enqueue(image.subarray(0, 4));
              controller.enqueue(image.subarray(4));
              controller.close();
              return;
            }
            if (mode === "fragment-limit") {
              // Valid image bytes, but one more non-EOF fragment than the cache work bound.
              if (fragments === 65_537) { controller.close(); return; }
              controller.enqueue(fragments++ === 0 ? image : new Uint8Array(0));
              return;
            }
            if (offset === (mode === "truncated" ? 4 : image.length)) { controller.close(); return; }
            if (!blank) { blank = true; controller.enqueue(new Uint8Array(0)); return; }
            blank = false;
            controller.enqueue(image.subarray(offset, ++offset));
          },
          cancel() { cancels++; return new Promise(() => {}); },
        }, { highWaterMark: 0 });
        const headers = new Headers({ "content-type": "image/png", etag: '"test-etag"' });
        // HEAD and Content-Length agree, but the stream ends after four bytes.
        if (mode === "truncated") headers.set("content-length", String(image.byteLength));
        cached = new Response(stream, { headers });
        matches = 0;
        const objectBytes = ["fragmented", "truncated", "fragment-limit"].includes(mode) ? image : bytes;
        const { env, calls } = bindings({ objectBytes });
        const response = await request(path, env);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), objectBytes);
        assert.equal(calls.heads.length, 1);
        assert.deepEqual([calls.queries.length, calls.objects.length, matches], [1, mode === "fragmented" ? 0 : 1, 1]);
        assert.equal(cached.body.locked, false);
        assert.equal(cancels, mode === "overflow" || mode === "invalid" || mode === "fragment-limit" ? 1 : 0);
        if (mode === "fragment-limit") assert.equal(fragments, 65_537);
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-025 Hono provider exceptions keep fixed outage log and response receipts", async (t) => {
  const payloads = [
    new Error("fixture-secret-sql SELECT private_column", { cause: new Error("fixture-secret-cause") }),
    { message: "fixture-secret-binding", token: "fixture-secret-token" },
    "fixture-secret-string",
    null,
  ];
  const logs = [];
  t.mock.method(console, "error", (...args) => { logs.push(args); });
  for (const failure of payloads) {
    for (const stage of ["D1", "R2"]) {
      logs.length = 0;
      const { env, calls } = bindings();
      env.DB.prepare = function(sql) {
        calls.queries.push(sql);
        assert.equal(sql, SLOT_SUBMISSION_ICON_LOOKUP_SQL);
        return { bind() { return { async first() {
          if (stage === "D1") throw failure;
          return validRow;
        } }; } };
      };
      env.BUCKET.get = async key => { calls.objects.push(key); throw failure; };
      const response = await request("/api/media/slot-submission-icon/" + SLOT, env);
      const prepares = calls.queries.length, gets = calls.objects.length;
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("retry-after"), "30");
      assert.equal(await response.text(), stage === "D1" ? "Media access check unavailable" : "Media storage unavailable");
      assert.deepEqual([prepares, gets], [1, stage === "D1" ? 0 : 1]);
      const marker = stage === "D1" ? "D1 lookup failed" : "R2 read failed";
      assert.deepEqual(logs.filter(args => typeof args[0] === "string" &&
        args[0].startsWith("[slot-submission-icon]")), [["[slot-submission-icon] " + marker]]);
      assert.ok(!logs.some(args => args.length > 1 && args.slice(1).includes(failure)));
    }
  }
});


test("RH-025 Hono: rejected async response construction retains the fixed outage boundary", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let matches = 0, writes = 0, sinkThrows = false;
  const logs = [];
  t.mock.method(console, "error", (...args) => {
    logs.push(args);
    if (sinkThrows) throw new Error("fixture diagnostic unavailable");
  });
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { default: {
      async match() { matches++; return null; },
      async put(_key, response) { writes++; await response.arrayBuffer(); },
    } },
  });
  const path = "/api/media/slot-submission-icon/" + SLOT;
  try {
    for (const mode of ["public_name", "anonymous"]) {
      for (const shape of ["invalid-location", "invalid-etag", "valid-location", "valid-etag"]) {
        for (const brokenSink of [false, true]) {
          matches = 0; writes = 0; logs.length = 0; sinkThrows = brokenSink;
          const isPublic = mode === "public_name";
          const isLocation = shape.endsWith("location");
          const malformed = shape.startsWith("invalid");
          const location = malformed
            ? "https://example.invalid/fixture-secret-location\nnext"
            : "https://example.invalid/fixture%0Anext";
          const etag = malformed ? '"fixture-secret-etag\nnext"' : '"fixture-valid-etag"';
          const { env, calls } = bindings({
            row: { ...validRow, slot_visibility_mode: mode,
              creator_icon_url: isLocation ? location : validRow.creator_icon_url },
            sessionUser: { id: "u_owner", xId: "other-x", banned: false },
          });
          env.BUCKET.get = async key => {
            calls.objects.push(key);
            return { size: bytes.byteLength, body: bytes, httpEtag: etag,
              httpMetadata: { contentType: "image/png" } };
          };
          const response = await request(path, env, isPublic ? {} : {
            cookie: "__Secure-authjs.session-token=test-session",
          });
          const label = mode + "/" + shape + "/" + brokenSink;
          assert.equal(response.status, malformed ? 503 : isLocation ? 302 : 200, label);
          assert.deepEqual([calls.queries.length, calls.session, calls.objects.length],
            [isPublic ? 1 : 2, isPublic ? 0 : 1, isLocation ? 0 : 1], label);
          assert.equal(matches, isPublic && !isLocation ? 1 : 0, label);
          assert.equal(writes, isPublic && shape === "valid-etag" ? 1 : 0, label);
          if (malformed) {
            assert.equal(response.headers.get("cache-control"), "no-store", label);
            assert.equal(response.headers.get("retry-after"), "30", label);
            assert.equal(response.headers.get("location"), null, label);
            assert.equal(await response.text(), "Media temporarily unavailable", label);
            assert.deepEqual(logs.filter(args => String(args[0]).startsWith("[slot-submission-icon]")),
              [["[slot-submission-icon] media read failed"]], label);
            assert.ok(!JSON.stringify(logs).includes("fixture-secret"), label);
          } else if (isLocation) {
            assert.equal(response.headers.get("location"), location, label);
          } else {
            assert.equal(response.headers.get("etag"), etag, label);
            assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes, label);
          }
        }
      }
    }

    sinkThrows = false;
    for (const viewer of [null, { id: "u_other", xId: "other-x", banned: false },
      { id: "u_owner", xId: "x_owner", banned: true }]) {
      matches = 0; writes = 0; logs.length = 0;
      const { env, calls } = bindings({
        row: { ...validRow, slot_visibility_mode: "anonymous",
          creator_icon_url: "https://example.invalid/fixture-secret-location\nnext" },
        sessionUser: viewer,
      });
      const response = await request(path, env, viewer ? {
        cookie: "__Secure-authjs.session-token=test-session",
      } : {});
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual([calls.queries.length, calls.session, calls.objects.length, matches, writes],
        [viewer ? 2 : 1, viewer ? 1 : 0, 0, 0, 0]);
      assert.equal(response.headers.get("location"), null);
      assert.deepEqual(logs.filter(args => String(args[0]).startsWith("[slot-submission-icon]")), []);
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-023/RH-025 Hono: failed response construction releases the unused R2 body without waiting", { timeout: 10000 }, async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "caches", { configurable: true, value: undefined });
  t.mock.method(console, "error", () => {});
  try {
    for (const lane of ["public", "slot-public", "slot-private"]) {
      for (const cancellation of ["normal", "throw", "reject", "pending"]) {
        const isSlot = lane !== "public";
        const isPrivate = lane === "slot-private";
        const { env, calls } = bindings({
          row: { ...validRow, slot_visibility_mode: isPrivate ? "anonymous" : "public_name" },
          sessionUser: { id: "u_owner", xId: "x_owner", banned: false },
        });
        let cancels = 0;
        const stream = new ReadableStream({
          start(controller) { controller.enqueue(bytes); },
          cancel() {
            cancels++;
            if (cancellation === "throw") throw new Error("fixture cleanup");
            if (cancellation === "reject") return Promise.reject(new Error("fixture cleanup"));
            if (cancellation === "pending") return new Promise(() => {});
          },
        });
        env.BUCKET.get = async key => {
          calls.objects.push(key);
          return { size: bytes.byteLength, body: stream, httpEtag: '"fixture-secret\ninvalid"',
            httpMetadata: { contentType: "image/png" } };
        };
        const path = isSlot ? "/api/media/slot-submission-icon/" + SLOT : validRow.creator_icon_url;
        const res = await request(path, env, isPrivate ? { cookie: "__Secure-authjs.session-token=test-session" } : {});
        const label = lane + "/" + cancellation;
        assert.equal(res.status, 503, label);
        assert.equal(res.headers.get("cache-control"), "no-store", label);
        assert.equal(res.headers.get("retry-after"), "30", label);
        assert.equal(await res.text(), isSlot ? "Media temporarily unavailable" : "Storage temporarily unavailable", label);
        assert.equal(cancels, 1, label);
        assert.deepEqual([calls.queries.length, calls.session, calls.objects.length], [isPrivate ? 2 : 1, isPrivate ? 1 : 0, 1], label);
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});


test("RH-023/RH-025 Hono: contradictory cache length never serves bytes or a cached 304", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { default: {
      async match() { return cached; },
      async put(_key, response) { await response.arrayBuffer(); },
    } },
  });
  const payload = new Uint8Array([9, 8, 7, 6]);
  try {
    for (const path of ["/api/media/video-icons/owner/icon.png", `/api/media/slot-submission-icon/${SLOT}`]) {
      const publicMedia = path.startsWith("/api/media/video-icons/");
      for (const [length, accepted, headSize = payload.byteLength] of [
        [null, true], ["4", true], ["3", false], ["5", false], ["0", false], ["bogus", false], ["5242881", false],
        [null, false, 3], [null, false, 5], ["4", false, 3], ["4", false, 5],
      ]) {
        for (const conditional of publicMedia ? [false, true] : [false]) {
          const headers = { "content-type": "image/png", etag: '"cached-length"' };
          if (length !== null) headers["content-length"] = length;
          cached = new Response(payload, { headers });
          const { env, calls } = bindings();
          env.BUCKET.head = async () => ({ size: headSize, httpEtag: '"cached-length"', httpMetadata: { contentType: "image/png" } });
          const response = await request(path, env, conditional ? { "If-None-Match": '"cached-length"' } : {});
          assert.equal(response.status, accepted && conditional ? 304 : 200);
          assert.equal(response.headers.get("cache-control"), "no-store");
          assert.equal(response.headers.get("etag"), accepted ? '"cached-length"' : '"test-etag"');
          assert.deepEqual(new Uint8Array(await response.arrayBuffer()),
            accepted && conditional ? new Uint8Array() : accepted ? payload : bytes);
          assert.equal(calls.queries.length, 1);
          assert.equal(calls.objects.length, accepted ? 0 : 1);
          assert.equal(cached.body.locked, false);
        }
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});


test("RH-023/RH-025: failed cache writes dispose only the unused byte copy", { timeout: 3000 }, async () => {
  const key = new Request("https://example.test/internal-cache-key");
  for (const failure of ["throw", "reject", "late-reject", "header", "locked", "used", "clone"]) {
    const client = new Response("image", { headers: { "cache-control": "no-store" } });
    let cancels = 0, clones = 0, puts = 0, rejectWrite, lock;
    const receipts = [];
    // Independent native streams isolate cleanup scheduling from the host's tee implementation.
    const copy = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("image")); },
      cancel() { cancels++; return new Promise(() => {}); },
    }));
    if (failure === "header") Object.defineProperty(copy.headers, "set", { value() { throw Error("header"); } });
    Object.defineProperty(client, "clone", { value() {
      clones++;
      if (failure === "clone") throw Error("clone");
      return copy;
    } });
    const cache = { put(actualKey, actualCopy) {
      puts++;
      receipts.push([actualKey, actualCopy, actualCopy.headers.get("cache-control")]);
      if (failure === "throw") throw Error("put");
      if (failure === "late-reject") return new Promise((_resolve, reject) => { rejectWrite = reject; });
      if (failure === "locked") lock = copy.body.getReader();
      if (failure === "used") return (async () => {
        const reader = copy.body.getReader();
        await reader.read();
        reader.releaseLock();
        throw Error("put");
      })();
      return Promise.reject(Error("put"));
    } };
    const pending = putPublicMediaCacheCopy(cache, key, client);
    if (failure === "late-reject") {
      assert.equal(cancels, 0);
      rejectWrite(Error("late put"));
    }
    await pending;
    assert.equal(clones, 1, failure);
    assert.equal(puts, ["header", "clone"].includes(failure) ? 0 : 1, failure);
    assert.deepEqual(receipts, puts ? [[key, copy, "public, max-age=0, s-maxage=604800"]] : [], failure);
    assert.equal(cancels, ["locked", "used", "clone"].includes(failure) ? 0 : 1, failure);
    assert.equal(client.headers.get("cache-control"), "no-store", failure);
    assert.equal(await client.text(), "image", failure);
    if (lock) { lock.releaseLock(); void copy.body.cancel(); }
    if (failure === "clone" || failure === "used") void copy.body.cancel();
  }
  // A real successful clone stays independent of the client response headers.
  const client = new Response("image", { headers: { "cache-control": "no-store" } });
  const receipts = [];
  await putPublicMediaCacheCopy({ async put(actualKey, copy) {
    receipts.push([actualKey, copy.headers.get("cache-control"), await copy.text()]);
  } }, key, client);
  assert.deepEqual(receipts, [[key, "public, max-age=0, s-maxage=604800", "image"]]);
  assert.equal(client.headers.get("cache-control"), "no-store");
  assert.equal(await client.text(), "image");
});

test("RH-023/RH-025: cache reader requires exact EOF and actual native byte views", async () => {
  const bytes = Uint8Array.of(1, 2, 3, 4);
  const prefix = { done: false, value: bytes };
  const eof = { done: true, value: undefined };
  function transport(receipts) {
    let reads = 0, cancels = 0, releases = 0;
    const body = { getReader() { return {
      async read() { if (reads >= receipts.length) throw Error("extra read"); return receipts[reads++]; },
      cancel() { cancels++; return new Promise(() => {}); },
      releaseLock() { releases++; },
    }; } };
    return { body, counts: () => [reads, cancels, releases] };
  }
  for (const invalid of [
    { done: "true" }, { done: 1 }, { done: true, value: Uint8Array.of(9) },
    { done: true, value: null }, null, undefined, Object.assign([], { done: true }),
    { done: false, value: new Uint16Array([9]) }, { value: Uint8Array.of(9) },
  ]) {
    const { body, counts } = transport([prefix, invalid, eof]);
    assert.equal(await readCachedMediaBytes(body, "4"), null);
    assert.deepEqual(counts(), [2, 1, 1]);
  }
  for (const claimed of [0, 1]) {
    const extra = Uint8Array.of(8, 9);
    Object.defineProperty(extra, "byteLength", { value: claimed });
    const { body, counts } = transport([prefix, { done: false, value: extra }, eof]);
    assert.equal(await readCachedMediaBytes(body, "4"), null);
    assert.deepEqual(counts(), [2, 1, 1]);
  }
  const extra = Uint8Array.of(8, 9);
  Object.defineProperty(extra, "byteLength", { value: 0 });
  const { body, counts } = transport([prefix, { done: false, value: extra }, eof]);
  assert.deepEqual(await readCachedMediaBytes(body), Uint8Array.of(1, 2, 3, 4, 8, 9));
  assert.deepEqual(counts(), [3, 0, 1]);
  for (const view of [Uint8Array.of(9, 1, 2, 3, 4, 9).subarray(1, 5), Uint8Array.of(1, 2, 3, 4)]) {
    for (const property of ["byteLength", "byteOffset", "buffer"]) {
      Object.defineProperty(view, property, { get() { throw Error("shadowed view property"); } });
    }
    const { body, counts } = transport([{ done: false, value: view }, eof]);
    assert.deepEqual(await readCachedMediaBytes(body, "4"), bytes);
    assert.deepEqual(counts(), [2, 0, 1]);
  }
});

test("RH-023/RH-025 Hono: reject partial or encoded cached representations before reading bytes", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached, matches=0;
  Object.defineProperty(globalThis, "caches", {configurable:true,value:{default:{
    async match(){matches++;return cached;},
    async put(_key,response){await response.arrayBuffer();},
  }}});
  const payload=Uint8Array.of(9,8,7,6);
  const cases=[
    [{},true],
    [{"content-encoding":"identity"},true],
    [{"content-encoding":" IDENTITY "},true],
    [{"content-encoding":""},false],
    [{"content-encoding":"gzip"},false],
    [{"content-encoding":"br"},false],
    [{"content-encoding":"identity, gzip"},false],
    [{"content-encoding":"identity, identity"},false],
    [{"content-range":"bytes 0-3/8"},false],
    [{"content-range":"bytes 0-3/4"},false],
    [{"content-range":""},false],
    [{"content-range":"bytes 0-3/8","content-encoding":"identity"},false],
  ];
  try {
    for (const path of ["/api/media/video-icons/owner/icon.png", "/api/media/slot-submission-icon/"+SLOT]) {
      const publicMedia=path.startsWith("/api/media/video-icons/");
      for(const [metadata,accepted] of cases){
        for(const conditional of publicMedia?[null,'"cached-representation"','*']:[null]){
          for(const revoked of [false,true]){
            let reads=0,cancels=0;matches=0;
            cached=new Response(new ReadableStream({
              pull(controller){reads++;controller.enqueue(payload);controller.close();},
              cancel(){cancels++;return new Promise(()=>{});},
            },{highWaterMark:0}),{headers:{"content-type":"image/png",etag:'"cached-representation"',"content-length":"4",...metadata}});
            const {env,calls}=bindings(revoked?(publicMedia?{allowed:0}:{row:{...validRow,event_visibility_status:"private"}}):{});
            if(env.BUCKET)env.BUCKET.head=async()=>({size:bytes.byteLength,httpEtag:'"cached-representation"',httpMetadata:{contentType:"image/png"}});
            const response=await request(path,env,conditional?{"If-None-Match":conditional}:{});
            const cached304=!revoked&&accepted&&conditional!==null;
            const origin304=!revoked&&!accepted&&conditional==="*";
            assert.equal(response.status,revoked?404:cached304||origin304?304:200);
            assert.equal(response.headers.get("cache-control"),"no-store");
            assert.equal(response.headers.get("etag"),revoked?null:accepted?'"cached-representation"':'"test-etag"');
            const actual= new Uint8Array(await response.arrayBuffer());
            if(!revoked)assert.deepEqual(actual,cached304||origin304?new Uint8Array():accepted?payload:bytes);
            assert.equal(calls.queries.length,1);
            assert.equal(calls.objects.length,!revoked&&!accepted?1:0);
            assert.equal(matches,revoked?0:1);
            assert.equal(reads,!revoked&&accepted?1:0);
            assert.equal(cancels,!revoked&&!accepted?1:0);
            assert.equal(cached.body.locked,false);
            assert.equal(response.headers.get("content-range"),null);
            assert.equal(response.headers.get("content-encoding"),null);
          }
        }
      }
    }
  }finally{
    if(previous)Object.defineProperty(globalThis,"caches",previous);
    else delete globalThis.caches;
  }
});

test("RH-023/RH-025 Hono: strict cache entity-tags and complete conditional lists", async () => {
  const previous=Object.getOwnPropertyDescriptor(globalThis,"caches");
  let cached,matches=0;
  Object.defineProperty(globalThis,"caches",{configurable:true,value:{default:{
    async match(){matches++;return cached;},
    async put(_key,response){await response.arrayBuffer();},
  }}});
  const payload=Uint8Array.of(9);
  try {
    for(const path of ["/api/media/video-icons/owner/icon.png","/api/media/slot-submission-icon/"+SLOT]) {
      const isPublic=path.startsWith("/api/media/video-icons/");
      for(const [etag,condition,valid,matched] of [
        ['"a,b"','"a,b"',true,true],
        ['W/"a,b"','"a,b"',true,true],
        ['"a"','"other,*,tag"',true,false],
        ['"a"','"a", garbage',true,false],
        ['"a"','*, "a"',true,false],
        ['"a"','"other", W/"a"',true,true],
        ['"a"','*',true,true],
        ['"a", "b"','"a"',false,false],
        ['unquoted','unquoted',false,false],
        ['*','*',false,true],
        ['W/ "a"','"a"',false,false],
      ]) {
        for(const revoked of [false,true]) {
          let reads=0,cancels=0;matches=0;
          cached=new Response(new ReadableStream({
            pull(controller){reads++;controller.enqueue(payload);controller.close();},
            cancel(){cancels++;},
          },{highWaterMark:0}),{headers:{"content-type":"image/png",etag,"content-length":"1"}});
          const {env,calls}=bindings(revoked?(isPublic?{allowed:0}:{row:{...validRow,event_visibility_status:"private"}}):{});
          if(env.BUCKET)env.BUCKET.head=async()=>({size:payload.byteLength,httpEtag:etag,httpMetadata:{contentType:"image/png"}});
          const result=await request(path,env,{"If-None-Match":condition});
          const notModified=!revoked&&isPublic&&matched;
          assert.equal(result.status,revoked?404:notModified?304:200);
          assert.equal(result.headers.get("cache-control"),"no-store");
          assert.equal(result.headers.get("etag"),revoked?null:valid?etag:'"test-etag"');
          assert.equal(calls.queries.length,1);
          assert.equal(calls.objects.length,!revoked&&!valid?1:0);
          assert.equal(matches,revoked?0:1);
          assert.equal(reads,!revoked&&valid?1:0);
          assert.equal(cancels,!revoked&&!valid?1:0);
          if(!revoked)assert.deepEqual(new Uint8Array(await result.arrayBuffer()),notModified?new Uint8Array():valid?payload:bytes);
        }
      }
    }
    for(const [condition,expected] of [['"test-etag"',304],['"other,*,tag"',200],['"test-etag", garbage',200],['*',304]]) {
      cached=undefined;
      const {env,calls}=bindings();
      const result=await request("/api/media/video-icons/owner/icon.png",env,{"If-None-Match":condition});
      assert.equal(result.status,expected);
      assert.deepEqual([calls.queries.length,calls.objects.length],[1,1]);
      assert.deepEqual(new Uint8Array(await result.arrayBuffer()),expected===304?new Uint8Array():bytes);
    }
  } finally {
    if(previous)Object.defineProperty(globalThis,"caches",previous);
    else delete globalThis.caches;
  }
});

test("RH-023/RH-025 Hono: unsafe R2 objects and conditional 304 do not wait for pending body cancellation", { timeout: 10000 }, async () => {
  const pendingBody = () => {
    let cancels = 0;
    const body = new ReadableStream({
      cancel() { cancels++; return new Promise(() => {}); },
    }, { highWaterMark: 0 });
    return { body, get cancels() { return cancels; } };
  };
  const publicPath = "/api/media/video-icons/owner/icon.png";
  for (const contentType of ["image/svg+xml", "image/png\u00a0; x=y", "image/png; x=\r\nvalue"]) {
    const unsafe = bindings();
    const unsafeBody = pendingBody();
    unsafe.env.BUCKET.get = async key => {
      unsafe.calls.objects.push(key);
      return { size: bytes.byteLength, body: unsafeBody.body, httpEtag: '"pending-etag"',
        httpMetadata: { contentType } };
    };
    const unsafeResponse = await request(publicPath, unsafe.env, { "If-None-Match": '"pending-etag"' });
    assert.equal(unsafeResponse.status, 404);
    assert.equal(unsafeResponse.headers.get("cache-control"), "no-store");
    assert.equal(unsafeBody.cancels, 1);
    assert.deepEqual([unsafe.calls.queries.length, unsafe.calls.objects.length], [1, 1]);
  }

  const conditional = bindings();
  const conditionalBody = pendingBody();
  conditional.env.BUCKET.get = async key => {
    conditional.calls.objects.push(key);
    return { size: bytes.byteLength, body: conditionalBody.body, httpEtag: '"pending-etag"',
      httpMetadata: { contentType: "image/png" } };
  };
  const notModified = await request(publicPath, conditional.env, { "If-None-Match": '"pending-etag"' });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body, null);
  assert.equal(conditionalBody.cancels, 1);
  assert.deepEqual([conditional.calls.queries.length, conditional.calls.objects.length], [1, 1]);

  const slot = bindings();
  const slotBody = pendingBody();
  slot.env.BUCKET.get = async key => {
    slot.calls.objects.push(key);
    return { size: bytes.byteLength, body: slotBody.body, httpEtag: '"pending-etag"',
      httpMetadata: { contentType: "image/svg+xml" } };
  };
  const slotResponse = await request("/api/media/slot-submission-icon/" + SLOT, slot.env);
  assert.equal(slotResponse.status, 404);
  assert.equal(slotResponse.headers.get("cache-control"), "no-store");
  assert.equal(slotBody.cancels, 1);
  assert.deepEqual([slot.calls.queries.length, slot.calls.objects.length], [1, 1]);
});


test("RH-023/RH-025 Hono: reject malformed raw R2 entity-tags before 200, 304 or cache storage", async (t) => {
  t.mock.method(console, "error", () => {});
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let puts = 0;
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { default: {
    async match() {}, async put() { puts++; },
  } } });
  try {
    for (const lane of ["public", "slot-public", "slot-private"]) {
      const isPrivate = lane === "slot-private";
      const path = lane === "public" ? validRow.creator_icon_url : "/api/media/slot-submission-icon/" + SLOT;
      for (const httpEtag of [' "tag" ', '"tag"\r\n', '"a","b"', '*', 'unquoted', undefined, null, 1]) {
        const { env, calls } = bindings({
          row: isPrivate ? { ...validRow, slot_visibility_mode: "anonymous" } : validRow,
          sessionUser: { id: "u_owner", xId: "x_owner" },
        });
        let cancels = 0;
        env.BUCKET.get = async key => {
          calls.objects.push(key);
          return { size: 4, httpEtag, httpMetadata: { contentType: "image/png" },
            body: new ReadableStream({ cancel() { cancels++; } }, { highWaterMark: 0 }) };
        };
        const response = await request(path, env, isPrivate
          ? { cookie: "__Secure-authjs.session-token=test-session" } : { "If-None-Match": "*" });
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("retry-after"), "30");
        assert.equal(response.headers.get("etag"), null);
        assert.deepEqual([calls.objects.length, cancels, puts], [1, 1, 0]);
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-023/RH-025 Hono: R2 origin encoding never disappears from a served representation", { timeout: 10000 }, async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let matches = 0;
  let puts = 0;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { default: {
      async match() { matches++; return undefined; },
      async put(_key, response) { puts++; await response.arrayBuffer(); },
    } },
  });
  try {
    const encodings = [
      [undefined, true], [null, true], ["identity", true], [" IDENTITY ", true],
      [" \tIdEnTiTy\t ", true], ["\nidentity", false], ["identity\r\n", false],
      ["\videntity", false], ["identity\f", false], ["\u00a0identity", false],
      ["identity\u2003", false], ["\ufeffidentity", false],
      ["", false], ["gzip", false], ["br", false], ["deflate", false],
      ["identity, identity", false], ["identity, gzip", false],
      [0, false], [false, false], [{}, false], [["identity"], false],
    ];
    for (const lane of ["public", "slot-public", "slot-private"]) {
      const isSlot = lane !== "public";
      const isPrivate = lane === "slot-private";
      for (const [contentEncoding, valid] of encodings) {
        for (const condition of isSlot ? [null] : [null, '"test-etag"', "*"]) {
          for (const denied of [false, true]) {
            let reads = 0;
            let cancels = 0;
            matches = 0;
            puts = 0;
            const row = {
              ...validRow,
              slot_visibility_mode: isPrivate ? "anonymous" : "public_name",
              event_visibility_status: denied ? "private" : "public",
            };
            const { env, calls } = bindings({
              allowed: denied ? 0 : 1,
              row,
              sessionUser: { id: "u_owner", xId: "x_owner", banned: false },
            });
            env.BUCKET.get = async key => {
              calls.objects.push(key);
              return {
                size: bytes.byteLength,
                httpEtag: '"test-etag"',
                httpMetadata: { contentType: "image/png", contentEncoding },
                body: new ReadableStream({
                  pull(controller) { reads++; controller.enqueue(bytes); controller.close(); },
                  cancel() { cancels++; return valid ? undefined : new Promise(() => {}); },
                }, { highWaterMark: 0 }),
              };
            };
            const path = isSlot
              ? "/api/media/slot-submission-icon/" + SLOT
              : validRow.creator_icon_url;
            const headers = {
              ...(condition ? { "If-None-Match": condition } : {}),
              ...(isPrivate ? { cookie: "__Secure-authjs.session-token=test-session" } : {}),
            };
            const response = await request(path, env, headers);
            const status = denied || !valid ? 404 : condition ? 304 : 200;
            assert.equal(response.status, status);
            const expectedCacheControl = status === 200 && isPrivate
              ? "private, no-store, no-cache, must-revalidate"
              : "no-store";
            assert.equal(response.headers.get("cache-control"), expectedCacheControl);
            assert.equal(response.headers.get("content-encoding"), null);
            assert.equal(response.headers.get("etag"), status === 404 ? null : '"test-etag"');
            if (status === 200) {
              assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
            } else {
              await response.text();
            }
            assert.equal(calls.queries.length, !denied && isPrivate ? 2 : 1);
            assert.equal(calls.objects.length, denied ? 0 : 1);
            assert.equal(matches, !denied && !isPrivate ? 1 : 0);
            assert.equal(puts, !isPrivate && status === 200 ? 1 : 0);
            assert.equal(reads, status === 200 ? 1 : 0);
            assert.equal(cancels, !denied && status !== 200 ? 1 : 0);
          }
        }
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});


test("RH-023/RH-025 Hono parity: warm-cache overwrite, deletion, and HEAD failure", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const store = new Map();
  let deletes = 0;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match(req) {
          const entry = store.get(req.url);
          return entry ? new Response(entry.body, { headers: new Headers(entry.headers) }) : null;
        },
        async put(req, res) {
          store.set(req.url, { body: await res.arrayBuffer(), headers: new Headers(res.headers) });
        },
        async delete(req) {
          deletes += 1;
          return store.delete(req.url);
        },
      },
    },
  });
  try {
    let mode = "v1";
    const { env, calls } = bindings({ allowed: true, row: validRow });
    env.BUCKET.head = async (key) => {
      calls.heads = calls.heads ?? [];
      calls.heads.push(key);
      if (mode === "throw") throw new Error("head down");
      if (mode === "missing") return null;
      const etag = mode === "v1" ? '"v1"' : '"v2"';
      const size = mode === "v1" ? 1 : 2;
      return { size, httpEtag: etag, httpMetadata: { contentType: "image/png" } };
    };
    env.BUCKET.get = async (key) => {
      calls.objects.push(key);
      const body = mode === "v1" ? Uint8Array.of(1) : Uint8Array.of(2, 3);
      const etag = mode === "v1" ? '"v1"' : '"v2"';
      return { size: body.byteLength, body, httpEtag: etag, httpMetadata: { contentType: "image/png" } };
    };

    const publicPath = validRow.creator_icon_url;
    const slotPath = "/api/media/slot-submission-icon/" + SLOT;

    for (const path of [publicPath, slotPath]) {
      mode = "v1";
      const warm = await request(path, env);
      assert.equal(warm.status, 200);
      assert.equal(warm.headers.get("etag"), '"v1"');
      assert.deepEqual([...new Uint8Array(await warm.arrayBuffer())], [1]);

      mode = "v2";
      const overwritten = await request(path, env, { "If-None-Match": '"v1"' });
      assert.equal(overwritten.status, 200, path);
      assert.equal(overwritten.headers.get("etag"), '"v2"', path);
      assert.equal(overwritten.headers.get("cache-control"), "no-store", path);
      assert.deepEqual([...new Uint8Array(await overwritten.arrayBuffer())], [2, 3]);

      mode = "throw";
      const failed = await request(path, env, { "If-None-Match": '"v2"' });
      assert.equal(failed.status, 503, path);
      assert.equal(failed.headers.get("cache-control"), "no-store", path);
      assert.equal(failed.headers.get("retry-after"), "30", path);

      mode = "missing";
      const deleted = await request(path, env, { "If-None-Match": '"v2"' });
      assert.equal(deleted.status, 404, path);
      assert.equal(deleted.headers.get("cache-control"), "no-store", path);
      assert.equal(deleted.headers.get("x-content-type-options"), "nosniff", path);
      store.clear();
    }
    assert.ok(deletes >= 2);
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-024 Hono: signed R2 encoding and conditional admission preserve no-D1/no-cache access", { timeout: 10000 }, async () => {
  const key = "xicons/u/icon.png";
  const signed = await createManageXIconUrl(key, SIGNING_SECRET);
  assert.ok(signed);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cacheCalls = 0;
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { default: {
    async match() { cacheCalls++; }, async put() { cacheCalls++; },
  } } });
  try {
    for (const [contentEncoding, valid] of [
      [undefined, true], [null, true], ["identity", true], [" IDENTITY ", true],
      [" \tIdEnTiTy\t ", true], ["\nidentity", false], ["identity\r\n", false],
      ["\videntity", false], ["identity\f", false], ["\u00a0identity", false],
      ["identity\u2003", false], ["\ufeffidentity", false],
      ["", false], ["gzip", false], ["br", false], ["deflate", false],
      ["identity, identity", false], ["identity, gzip", false],
      [0, false], [false, false], [{}, false], [["identity"], false],
    ]) {
      for (const condition of [null, '"test-etag"', "*", 'W/"test-etag", broken']) {
        const { env, calls } = bindings();
        let reads = 0, cancels = 0;
        env.BUCKET.get = async actual => {
          calls.objects.push(actual);
          return {
            size: bytes.byteLength, httpEtag: '"test-etag"',
            httpMetadata: { contentType: "image/png", contentEncoding },
            body: new ReadableStream({
              pull(controller) { reads++; controller.enqueue(bytes); controller.close(); },
              cancel() { cancels++; return new Promise(() => {}); },
            }, { highWaterMark: 0 }),
          };
        };
        const response = await request(signed, env, condition ? { "If-None-Match": condition } : {});
        const status = !valid ? 404 : condition === "*" || condition === '"test-etag"' ? 304 : 200;
        assert.equal(response.status, status);
        assert.equal(response.headers.get("content-encoding"), null);
        assert.equal(response.headers.get("etag"), status === 404 ? null : '"test-etag"');
        if (status === 200) assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
        else if (status === 304) assert.equal(response.body, null);
        assert.deepEqual(calls.objects, [key]);
        assert.equal(calls.queries.length, 0);
        assert.equal(calls.session, 0);
        assert.equal(reads, status === 200 ? 1 : 0);
        assert.equal(cancels, status === 200 ? 0 : 1);
      }
    }
    assert.equal(cacheCalls, 0);
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});
