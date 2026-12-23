import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  getPublicMediaNamespace,
  isValidPublicMediaKey,
  isPublicMediaObjectSafe,
  MAX_PUBLIC_MEDIA_BYTES,
  normalizePublicMediaContentType,
  PUBLIC_MEDIA_ACCESS_SQL,
  PUBLIC_MEDIA_CACHE_CONTROL,
  clearPublicMediaAccessCacheForTest,
  servePublicMedia,
  getMediaByteCacheKey,
  readCachedMediaBytes,
  putPublicMediaCacheCopy,
  isValidMediaEtag,
  matchesMediaIfNoneMatch,
  MAX_CACHED_MEDIA_CHUNKS,
} from "./publicMedia.ts";

beforeEach(() => clearPublicMediaAccessCacheForTest());

test("public media namespaceは固定prefixと空でないkeyだけを許可する", () => {
  assert.equal(getPublicMediaNamespace("video-icons/user/icon.webp"), "video-icons");
  assert.equal(getPublicMediaNamespace("xicons/user/icon.png"), "xicons");
  assert.equal(getPublicMediaNamespace("event-banners/event/banner.jpg"), "event-banners");
  assert.equal(getPublicMediaNamespace("private/user/icon.png"), null);
  assert.equal(getPublicMediaNamespace("video-icons/"), null);
  assert.equal(isValidPublicMediaKey("video-icons/user/icon.webp"), true);
  assert.equal(isValidPublicMediaKey("video-icons/../private/icon.webp"), false);
  assert.equal(isValidPublicMediaKey("video-icons/user\\icon.webp"), false);
});

test("public media objectはMIMEと5MiB上限をfail-closedで検査する", () => {
  assert.equal(normalizePublicMediaContentType("IMAGE/PNG; charset=binary"), "image/png");
  assert.equal(isPublicMediaObjectSafe({ size: 1, contentType: "image/webp" }), true);
  assert.equal(
    isPublicMediaObjectSafe({ size: MAX_PUBLIC_MEDIA_BYTES + 1, contentType: "image/jpeg" }),
    false,
  );
  assert.equal(isPublicMediaObjectSafe({ size: 100, contentType: "image/svg+xml" }), false);
  assert.equal(isPublicMediaObjectSafe({ size: 100, contentType: null }), false);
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

test("公開可否が変わる画像をブラウザ/CDNは保持しない", () => {
  assert.equal(PUBLIC_MEDIA_CACHE_CONTROL, "no-store");
});

test("public media access queryはartifactとentity visibilityを1 statementで照合する", () => {
  assert.match(PUBLIC_MEDIA_ACCESS_SQL, /static_artifacts[\s\S]+deleted_at IS NULL/);
  assert.match(PUBLIC_MEDIA_ACCESS_SQL, /x_users[\s\S]+approval_status = 'approved'/);
  assert.match(PUBLIC_MEDIA_ACCESS_SQL, /videos[\s\S]+visibility_status = 'public'/);
  assert.match(PUBLIC_MEDIA_ACCESS_SQL, /events[\s\S]+visibility_status = 'public'/);
});

test("public media access SQLはprivate/unknownを拒否し公開entityだけを許可する", () => {
  const db = new DatabaseSync(":memory:");
  const createTable = ["CREATE", "TABLE"].join(" ");
  db.exec(`
    ${createTable} static_artifacts (object_key TEXT, target_type TEXT, deleted_at INTEGER);
    ${createTable} x_users (id TEXT, icon_url TEXT, approval_status TEXT);
    ${createTable} videos (creator_icon_url TEXT, visibility_status TEXT);
    ${createTable} events (icon_url TEXT, img_url TEXT, visibility_status TEXT);
    ${createTable} event_groups (icon_url TEXT, img_url TEXT, visibility_status TEXT);
    INSERT INTO events VALUES
      ('/api/media/event-icons/public/a.png', NULL, 'public'),
      ('/api/media/event-icons/private/a.png', NULL, 'private');
    INSERT INTO x_users VALUES
      ('approved-x', '/api/media/xicons/approved/a.png', 'approved'),
      ('pending-x', '/api/media/xicons/pending/a.png', 'pending');
    INSERT INTO static_artifacts VALUES
      ('event-banners/public/a.jpg', 'public_media', NULL),
      ('event-banners/deleted/a.jpg', 'public_media', 123);
  `);
  const lookup = db.prepare(PUBLIC_MEDIA_ACCESS_SQL);
  const allowed = (key, namespace) =>
    lookup.get({ 1: key, 2: namespace, 3: `/api/media/${key}` })?.allowed ?? null;
  assert.equal(allowed("event-icons/public/a.png", "event-icons"), 1);
  assert.equal(allowed("event-icons/private/a.png", "event-icons"), null);
  assert.equal(allowed("xicons/approved/a.png", "xicons"), 1);
  assert.equal(allowed("xicons/pending/a.png", "xicons"), null);
  assert.equal(allowed("event-banners/public/a.jpg", "event-banners"), 1);
  assert.equal(allowed("event-banners/deleted/a.jpg", "event-banners"), null);
  assert.equal(allowed("event-icons/missing/a.png", "event-icons"), null);
  db.close();
});

async function requestMedia({
  key,
  allowed,
  contentType = "image/webp",
  request,
  body = new Uint8Array([1, 2, 3]),
  size = body.byteLength ?? 128,
  etag = '"etag"',
  contentEncoding,
  exists = true,
  headError,
}) {
  const state = { prepares: 0, gets: 0, heads: 0, bindings: null };
  const env = {
    DB: {
      prepare(sql) {
        state.prepares += 1;
        assert.equal(sql, PUBLIC_MEDIA_ACCESS_SQL);
        return {
          bind(...bindings) {
            state.bindings = bindings;
            return {
              async first() {
                return allowed ? { allowed: 1 } : null;
              },
            };
          },
        };
      },
    },
    BUCKET: {
      async head() {
        state.heads += 1;
        if (headError) throw headError;
        if (!exists) return null;
        return {
          size,
          httpEtag: etag,
          httpMetadata: { contentType, contentEncoding },
        };
      },
      async get() {
        state.gets += 1;
        if (!exists) return null;
        return {
          size,
          body,
          httpEtag: etag,
          httpMetadata: { contentType, contentEncoding },
        };
      },
    },
  };
  const response = await servePublicMedia(env, key, request);
  return { response, state };
}

test("unknown namespaceはD1/R2へ触れず404", async () => {
    const { response, state } = await requestMedia({ key: "private/a.png", allowed: true });
    assert.equal(response.status, 404);
    assert.deepEqual({ prepares: state.prepares, gets: state.gets }, { prepares: 0, gets: 0 });
});

test("D1で非公開ならR2へ触れず404", async () => {
    const { response, state } = await requestMedia({
      key: "video-icons/user/a.webp",
      allowed: false,
    });
    assert.equal(response.status, 404);
    assert.deepEqual({ prepares: state.prepares, gets: state.gets }, { prepares: 1, gets: 0 });
});

test("RH-023: a temporary 404 cannot remain cached after the image is republished", async () => {
  const key = "event-icons/republish/a.png";
  const denied = await requestMedia({ key, allowed: false });
  assert.equal(denied.response.status, 404);
  assert.equal(denied.response.headers.get("cache-control"), "no-store");
  assert.equal(denied.response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(denied.state.gets, 0, "ACL denial still skips R2");
  const republished = await requestMedia({ key, allowed: true });
  assert.equal(republished.response.status, 200);
  assert.equal(republished.response.headers.get("cache-control"), "no-store");

  const invalid = await requestMedia({ key: "private/a.png", allowed: true });
  assert.equal(invalid.response.status, 404);
  assert.equal(invalid.response.headers.get("cache-control"), "no-store");
  assert.equal(invalid.state.prepares, 0);

  for (const unsafe of [
    { size: MAX_PUBLIC_MEDIA_BYTES + 1, contentType: "image/png" },
    { size: 128, contentType: "image/svg+xml" },
  ]) {
    const blocked = await requestMedia({ key, allowed: true, ...unsafe });
    assert.equal(blocked.response.status, 404);
    assert.equal(blocked.response.headers.get("cache-control"), "no-store");
  }
});

test("RH-023: an R2 missing-object 404 is not shared-cacheable", async () => {
  let reads = 0;
  const response = await servePublicMedia({
    DB: { prepare() {
      reads++;
      return { bind() { return { first: async () => ({ allowed: 1 }) }; } };
    } },
    BUCKET: { get: async () => null },
  }, "event-icons/republish/missing.png");
  assert.equal(reads, 1);
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("公開entityは単一D1 lookup後に安全な画像だけ返す", async () => {
    const key = "event-icons/event/a.png";
    const { response, state } = await requestMedia({ key, allowed: true });
    assert.equal(response.status, 200);
    assert.deepEqual(state.bindings, [key, "event-icons", `/api/media/${key}`]);
    assert.deepEqual({ prepares: state.prepares, gets: state.gets }, { prepares: 1, gets: 1 });
    assert.equal(response.headers.get("content-type"), "image/webp");
    assert.equal(response.headers.get("cache-control"), PUBLIC_MEDIA_CACHE_CONTROL);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
});

test("public mediaはACL確認後にIf-None-Match一致を304へ変換する", async () => {
  const first = await requestMedia({
    key: "event-icons/event/a.png",
    allowed: true,
  });
  const etag = first.response.headers.get("etag");
  const second = await requestMedia({
    key: "event-icons/event/a.png",
    allowed: true,
    request: new Request("https://example.test/api/media/event-icons/event/a.png", {
      headers: { "If-None-Match": `"other", W/${etag}` },
    }),
  });
  assert.equal(second.response.status, 304);
  assert.equal(second.response.body, null);
  assert.equal(second.response.headers.get("cache-control"), PUBLIC_MEDIA_CACHE_CONTROL);
});

test("public mediaはACL拒否時にIf-None-Match一致でも304を返さない", async () => {
  const result = await requestMedia({
    key: "event-icons/event/a.png",
    allowed: false,
    request: new Request("https://example.test/api/media/event-icons/event/a.png", {
      headers: { "If-None-Match": '"etag"' },
    }),
  });
  assert.equal(result.response.status, 404);
  assert.equal(result.state.gets, 0);
});

test("公開状態の変化は次のリクエストで反映され、isolate ACLを再利用しない", async () => {
  const key = "event-icons/event/acl-cache.png";
  const first = await requestMedia({ key, allowed: true });
  const second = await requestMedia({ key, allowed: false });
  assert.equal(first.state.prepares, 1);
  assert.equal(second.state.prepares, 1);
  assert.equal(second.response.status, 404);
  assert.equal(second.state.gets, 0);
});

test("公開entityでも危険MIMEまたは上限超過objectは404", async () => {
    const svg = await requestMedia({
      key: "event-icons/event/a.svg",
      allowed: true,
      contentType: "image/svg+xml",
    });
    assert.equal(svg.response.status, 404);
    const large = await requestMedia({
      key: "event-banners/event/a.jpg",
      allowed: true,
      contentType: "image/jpeg",
      size: MAX_PUBLIC_MEDIA_BYTES + 1,
    });
    assert.equal(large.response.status, 404);
});

test("R2読み取り障害は公開mediaを503へfail-closedする", async () => {
  const response = await servePublicMedia(
    {
      DB: {
        prepare() {
          return {
            bind() {
              return {
                async first() {
                  return { allowed: 1 };
                },
              };
            },
          };
        },
      },
      BUCKET: {
        async get() {
          throw new Error(
            "Network connection lost token=super-secret https://user:pass@example.test/api?sql=private",
          );
        },
      },
    },
    "event-icons/event/failing.png",
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("retry-after"), "30");
});

test("public media障害ログは秘密情報とスタックを含めない", async () => {
  const originalError = console.error;
  const logLines = [];
  console.error = (...args) => logLines.push(args.map(String).join(" "));
  try {
    await servePublicMedia(
      {
        DB: {
          prepare() {
            return {
              bind() {
                return { async first() { return { allowed: 1 }; } };
              },
            };
          },
        },
        BUCKET: {
          async get() {
            throw new Error(
              "token=super-secret https://user:pass@example.test/api?sql=private",
            );
          },
        },
      },
      "event-icons/event/log-test.png",
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(logLines.length, 1);
  assert.doesNotMatch(logLines[0], /super-secret|user:pass|private/);
  assert.doesNotMatch(logLines[0], /Error:|at servePublicMedia/);
  assert.match(logLines[0], /REDACTED/);
});

test("Cache APIはD1の再判定後だけR2 byteを再利用しno-storeを返す", async () => {
  const store = new Map();
  const mockCache = {
    async match(req) {
      const entry = store.get(req.url);
      if (!entry) return null;
      return new Response(entry.body, { headers: new Headers(entry.headers) });
    },
    async put(req, res) {
      const body = await res.arrayBuffer();
      const headers = {};
      res.headers.forEach((v, k) => {
        headers[k] = v;
      });
      store.set(req.url, { body, headers });
    },
  };
  globalThis.caches = { default: mockCache };

  try {
    const key = "event-icons/event/cached-icon.png";
    const req = new Request(`https://example.test/api/media/${key}?cache-buster=one`);
    const first = await requestMedia({ key, allowed: true, request: req });
    assert.equal(first.response.status, 200);
    assert.equal(first.state.prepares, 1);
    assert.equal(first.state.gets, 1);
    assert.deepEqual(
      [...store.keys()],
      [`https://example.test/_flamenode_internal/media-cache-v2/public/${Buffer.from(key, "utf16le").swap16().toString("hex")}`],
    );

    // D1は毎回検証し、R2だけをCache APIから再利用する
    const second = await requestMedia({
      key,
      allowed: true,
      request: new Request(`https://example.test/api/media/${key}?cache-buster=two`),
    });
    assert.equal(second.response.status, 200);
    assert.equal(second.state.prepares, 1);
    assert.equal(second.state.gets, 0);
    assert.equal(second.response.headers.get("cache-control"), "no-store");
    assert.equal(second.response.headers.get("etag"), '"etag"');

    // 3回目: 304もfresh D1確認後だけ返し、共有キャッシュ可能にしない
    const reqWithEtag = new Request(`https://example.test/api/media/${key}?cache-buster=three`, {
      headers: { "If-None-Match": '"etag"' },
    });
    const third = await requestMedia({ key, allowed: true, request: reqWithEtag });
    assert.equal(third.response.status, 304);
    assert.equal(third.state.prepares, 1);
    assert.equal(third.state.gets, 0);
    assert.equal(third.response.headers.get("cache-control"), "no-store");
  } finally {
    delete globalThis.caches;
  }
});

test("revocation: Cache APIに旧200が残っていても非公開化後は404でR2を読まない", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "caches");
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
    const key = "event-icons/event/revoked.png";
    const request = new Request(`https://example.test/api/media/${key}`);
    const first = await requestMedia({ key, request, allowed: true });
    assert.equal(first.response.status, 200);
    assert.equal(store.size, 1);
    const revoked = await requestMedia({ key, request, allowed: false });
    assert.equal(revoked.response.status, 404);
    assert.equal(revoked.state.prepares, 1, "Cache API must not skip D1");
    assert.equal(revoked.state.gets, 0);
    const conditional = await requestMedia({
      key, request: new Request(request.url, { headers: { "If-None-Match": '"etag"' } }), allowed: false,
    });
    assert.equal(conditional.response.status, 404, "old ETag cannot yield 304 after revocation");
  } finally {
    if (original) Object.defineProperty(globalThis, "caches", original);
    else delete globalThis.caches;
  }
});

test("CURRENT Cache API ignores poisoned statuses/MIME/size and strips response headers after D1 ACL", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached = null;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match() {
          if (!cached) return null;
          // Cache API returns an independent body stream. Avoid Response.clone()
          // tee branches here: cancelling an oversized returned body must not wait
          // for an unread sibling branch in this in-memory test double.
          return new Response(await cached.clone().arrayBuffer(), {
            status: cached.status,
            headers: new Headers(cached.headers),
          });
        },
        async put(_key, response) {
          cached = new Response(await response.arrayBuffer(), {
            status: response.status,
            headers: new Headers(response.headers),
          });
        },
      },
    },
  });
  try {
    const key = "event-icons/event/cached-security.png";
    const req = new Request("https://example.test/api/media/" + key);
    const make = (request = req, opts = {}) => requestMedia({ key, allowed: true, request, ...opts });
    cached = new Response(null, { status: 302, headers: { location: "https://attacker.invalid/" } });
    const redirect = await make();
    assert.equal(redirect.response.status, 200);
    assert.equal(redirect.response.headers.get("location"), null);
    assert.equal(redirect.state.gets, 1);
    await redirect.response.arrayBuffer();

    cached = new Response(new Uint8Array([1, 2, 3]), {
      headers: { "content-type": "text/html", etag: '"unsafe"' },
    });
    const unsafeMime = await make();
    assert.equal(unsafeMime.state.gets, 1);
    assert.equal(unsafeMime.response.headers.get("content-type"), "image/webp");
    await unsafeMime.response.arrayBuffer();

    cached = new Response(new Uint8Array([1, 2, 3]), {
      headers: {
        "content-type": "image/png", etag: '"cached"',
        "content-length": String(MAX_PUBLIC_MEDIA_BYTES + 1),
      },
    });
    const oversized = await make();
    assert.equal(oversized.state.gets, 1, "cache content-length over the media limit is not reusable");
    await oversized.response.arrayBuffer();

    // Legacy cache entries can omit Content-Length or lie about it. The streamed
    // body, not the header, must enforce the 5 MiB limit.
    for (const headers of [
      { "content-type": "image/png", etag: '"cached-no-length"' },
      { "content-type": "image/png", etag: '"cached-underreported"', "content-length": "1" },
    ]) {
      cached = new Response(new Uint8Array(MAX_PUBLIC_MEDIA_BYTES + 1), { headers });
      const actualOversized = await make();
      assert.equal(actualOversized.state.gets, 1, "actual cached bytes over 5 MiB must fall back to R2");
      assert.equal(actualOversized.response.status, 200);
      await actualOversized.response.arrayBuffer();
    }

    cached = new Response(new Uint8Array([1, 2, 3]), {
      headers: {
        "content-type": "image/png", etag: '"cached"',
        "set-cookie": "session=do-not-forward",
        location: "https://attacker.invalid/",
        "content-disposition": "attachment; filename=unsafe.html",
        "cache-control": "public, max-age=604800",
      },
    });
    const hit = await make(req, { etag: '"cached"', contentType: "image/png", size: 3 });
    assert.equal(hit.response.status, 200);
    assert.equal(hit.state.prepares, 1, "authorization occurs before each cached hit");
    assert.equal(hit.state.gets, 0);
    assert.equal(hit.response.headers.get("content-type"), "image/png");
    assert.equal(hit.response.headers.get("cache-control"), "no-store");
    assert.equal(hit.response.headers.get("x-content-type-options"), "nosniff");
    for (const header of ["set-cookie", "location", "content-disposition"]) {
      assert.equal(hit.response.headers.get(header), null, header);
    }
    await hit.response.arrayBuffer();

    const conditional = await make(new Request(req.url, {
      headers: { "If-None-Match": '"cached"' },
    }), { etag: '"cached"', contentType: "image/png", size: 3 });
    assert.equal(conditional.response.status, 304);
    assert.equal(conditional.state.prepares, 1);
    assert.equal(conditional.state.gets, 0);
    assert.equal(conditional.response.headers.get("cache-control"), "no-store");
    assert.equal(conditional.response.headers.get("set-cookie"), null);
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});


test("RH-023: v2 byte-cache identity is lossless and never reuses legacy paths", () => {
  const req = new Request("https://example.test/api/media/x?b=1");
  const keys = ["video-icons/x/a.png", "video-icons/x/./a.png", "video-icons/x//a.png",
    "video-icons/x/%2F.png", "video-icons/x/%2e/a.png", "video-icons/x/a?b#c.png",
    "video-icons/x/é.png", "video-icons/x/e\u0301.png", "video-icons/x/😀.png",
    "video-icons/x/\ud800.png", "video-icons/x/\ufffd.png"];
  const urls = [];
  for (const kind of ["public", "slot"]) {
    for (const key of keys) {
      const url = getMediaByteCacheKey(req, key, kind).url;
      assert.equal(url, `https://example.test/_flamenode_internal/media-cache-v2/${kind}/${Buffer.from(key, "utf16le").swap16().toString("hex")}`);
      assert.equal(getMediaByteCacheKey(new Request("https://example.test/else?b=2"), key, kind).url, url);
      urls.push(url);
    }
  }
  assert.equal(new Set(urls).size, urls.length);
  assert.ok(getMediaByteCacheKey(req, "x".repeat(1024), "public"));
  assert.equal(getMediaByteCacheKey(req, "x".repeat(1025), "public"), null);
});

test("RH-023: distinct raw keys cannot share bytes or ETags after revocation", async () => {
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
    const a = "video-icons/x/a.png", b = "video-icons/x/./a.png";
    const request = (key, etag) => new Request("https://example.test/api/media/" + encodeURIComponent(key),
      { headers: etag ? { "If-None-Match": etag } : {} });
    // Seed a stale legacy path to prove it is not reused even for a normal key.
    store.set("https://example.test/api/media/" + a, { body: Uint8Array.of(9), headers: { "content-type": "image/webp", etag: '"b"' } });
    const warm = await requestMedia({ key: b, allowed: true, request: request(b), body: Uint8Array.of(2), etag: '"b"' });
    assert.equal(warm.response.status, 200);
    assert.equal(warm.state.gets, 1);
    assert.deepEqual([...new Uint8Array(await warm.response.arrayBuffer())], [2]);
    const denied = await requestMedia({ key: b, allowed: false, request: request(b, '"b"') });
    assert.equal(denied.response.status, 404);
    assert.equal(denied.state.gets, 0);
    const fresh = await requestMedia({ key: a, allowed: true, request: request(a, '"b"'), body: Uint8Array.of(1), etag: '"a"' });
    assert.equal(fresh.response.status, 200);
    assert.equal(fresh.state.prepares, 1);
    assert.equal(fresh.state.gets, 1);
    assert.equal(fresh.response.headers.get("etag"), '"a"');
    assert.equal(fresh.response.headers.get("cache-control"), "no-store");
    assert.deepEqual([...new Uint8Array(await fresh.response.arrayBuffer())], [1]);
    const hit = await requestMedia({ key: a, allowed: true, request: request(a, '"a"'), etag: '"a"', size: 1 });
    assert.equal(hit.response.status, 304);
    assert.equal(hit.state.gets, 0);
    assert.equal(hit.state.prepares, 1);
    assert.equal(store.size, 3);
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-023 CURRENT: rejected Cache API bodies are cancelled without delaying R2 fallback", { timeout: 10000 }, async () => {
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
      { status: 200, headers: { "content-type": "image/png", etag: '"old"', "content-range": "bytes 0-2/6" } },
      { status: 200, headers: { "content-type": "image/png", etag: '"old"', "content-range": "" } },
      { status: 200, headers: { "content-type": "image/png", etag: '"old"', "content-encoding": "gzip" } },
      { status: 200, headers: { "content-type": "image/png", etag: '"old"', "content-encoding": "br" } },
      { status: 200, headers: { "content-type": "image/png", etag: '"old"', "content-encoding": "identity, gzip" } },
      { status: 200, headers: { "content-type": "image/png", etag: '"old"', "content-encoding": "" } },
      { status: 200, headers: { "content-type": "text/html", etag: '"old"' } },
      { status: 200, headers: { "content-type": "image/png\u00a0; x=y", etag: '"old"' } },
      { status: 200, headers: { "content-type": "image/png" } },
      { status: 200, headers: { "content-type": "image/png", etag: "unquoted" } },
      { status: 200, headers: { "content-type": "image/png", etag: '"first", "second"' } },
      { status: 200, headers: { "content-type": "image/png", etag: "*" } },
      { status: 200, headers: { "content-type": "image/png", etag: 'W/ "old"' } },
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
        const key = "event-icons/event/discard.png";
        const { response, state } = await requestMedia({ key, allowed: true, request: new Request("https://example.test/api/media/" + key) });
        assert.deepEqual([state.prepares, state.gets], [1, 1]);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("content-type"), "image/webp");
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
        assert.equal(matches, 1);
        assert.equal(cancels, 1, `${init.status}/${mode}: discard exactly once`);
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-023 CURRENT: failed response construction releases the unused R2 body", { timeout: 10000 }, async () => {
  for (const [cancellation, etag] of [
    ["normal", '"bad\netag"'], ["throw", '"tag"\r\n'], ["reject", ' "tag" '], ["pending", '*'],
  ]) {
    let cancels = 0;
    const body = new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(1, 2, 3)); },
      cancel() {
        cancels++;
        if (cancellation === "throw") throw new Error("fixture cleanup");
        if (cancellation === "reject") return Promise.reject(new Error("fixture cleanup"));
        if (cancellation === "pending") return new Promise(() => {});
      },
    });
    await assert.rejects(requestMedia({ key: "video-icons/user/icon.webp", allowed: true, body, etag }), TypeError);
    assert.equal(cancels, 1, cancellation);
  }
});

test("RH-023 CURRENT: bounded byte reader preserves fragmented receipts and unlocks on refusal", async () => {
  const input = Uint8Array.from({ length: 16385 }, (_, i) => (i * 37 + 11) & 255);
  let offset = 0, blank = false;
  const body = new ReadableStream({
    pull(controller) {
      if (offset === input.length) { controller.close(); return; }
      if (!blank) { blank = true; controller.enqueue(new Uint8Array(0)); return; }
      blank = false;
      controller.enqueue(input.subarray(offset, ++offset));
    },
  }, { highWaterMark: 0 });
  assert.deepEqual(await readCachedMediaBytes(body), input);
  assert.equal(body.locked, false);
  for (const chunk of [new Uint8Array(MAX_PUBLIC_MEDIA_BYTES + 1), "not bytes"]) {
    let cancels = 0;
    const bad = new ReadableStream({
      pull(controller) { controller.enqueue(chunk); },
      cancel() { cancels++; return new Promise(() => {}); },
    }, { highWaterMark: 0 });
    assert.equal(await readCachedMediaBytes(bad), null);
    assert.equal(cancels, 1);
    assert.equal(bad.locked, false);
  }
});


test("RH-023/RH-025: cached byte reader rejects inconsistent declared lengths", async () => {
  const input = new Uint8Array([1, 2, 3, 4]);
  for (const [length, accepted] of [[null, true], ["4", true], ["04", true],
    ["1", false], ["3", false], ["5", false], ["0", false], ["-1", false],
    ["4.0", false], ["4, 4", false], ["bogus", false], ["", false],
    [String(MAX_PUBLIC_MEDIA_BYTES + 1), false]]) {
    const body = new Response(input).body;
    assert.deepEqual(await readCachedMediaBytes(body, length), accepted ? input : null, String(length));
    assert.equal(body.locked, false);
  }
  let cancels = 0;
  const overflow = new ReadableStream({
    pull(controller) { controller.enqueue(input); },
    cancel() { cancels++; return new Promise(() => {}); },
  }, { highWaterMark: 0 });
  assert.equal(await readCachedMediaBytes(overflow, "3"), null);
  assert.equal(cancels, 1);
  assert.equal(overflow.locked, false);
});


test("RH-023/RH-025: cache reader rejects fragment amplification before reusing bytes or ETag", async () => {
  const input = Uint8Array.of(1, 2, 3, 4);
  const empty = new Uint8Array(0);
  for (const length of [null, "4"]) {
    for (const count of [1, MAX_CACHED_MEDIA_CHUNKS - 1, MAX_CACHED_MEDIA_CHUNKS, MAX_CACHED_MEDIA_CHUNKS + 1, MAX_CACHED_MEDIA_CHUNKS + 2]) {
      for (const emptyFirst of [false, true]) {
        let reads = 0, cancels = 0, releases = 0;
        const body = {getReader() {return {
          async read() {
            if (++reads > count) return {done:true};
            return {done:false,value:reads === (emptyFirst ? count : 1) ? input : empty};
          },
          cancel() {cancels++;return new Promise(() => {});},
          releaseLock() {releases++;},
        };}};
        const result = await readCachedMediaBytes(body, length);
        const accepted = count <= MAX_CACHED_MEDIA_CHUNKS;
        assert.deepEqual(result, accepted ? input : null);
        assert.equal(reads, accepted ? count + 1 : MAX_CACHED_MEDIA_CHUNKS + 1);
        assert.equal(cancels, accepted ? 0 : 1);
        assert.equal(releases, 1);
      }
    }
  }
  for (const mode of ["resolve", "reject", "throw", "pending"]) {
    let reads=0,cancels=0,releases=0;
    const body = {getReader(){return {
      async read(){reads++;return {done:false,value:empty};},
      cancel(){cancels++;if(mode==="throw")throw Error("cancel");
        if(mode==="reject")return Promise.reject(Error("cancel"));
        if(mode==="pending")return new Promise(()=>{});
        return Promise.resolve();},
      releaseLock(){releases++;},
    };}};
    assert.equal(await readCachedMediaBytes(body), null);
    assert.deepEqual([reads,cancels,releases],[MAX_CACHED_MEDIA_CHUNKS+1,1,1]);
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

test("RH-023: entity-tag lists use complete opaque quoted tokens and weak comparison", () => {
  for (const valid of ['"a"', 'W/"a"', '""', '"a,b"', '"a,*,b"', '"a\\b"', '"\xff"']) {
    assert.equal(isValidMediaEtag(valid), true, valid);
    assert.equal(matchesMediaIfNoneMatch(valid, valid), true, valid);
    assert.equal(matchesMediaIfNoneMatch("*", valid), true, valid);
    const strong = valid.replace(/^W\//, "");
    assert.equal(matchesMediaIfNoneMatch("W/"+strong, strong), true, valid);
    assert.equal(matchesMediaIfNoneMatch('"other", , W/'+strong+',', valid), true, valid);
  }
  for (const invalid of [null, undefined, "", "*", "a", '"a" "b"', '"a", "b"', 'W/ "a"', 'w/"a"', '"a b"', '"a\tb"', '"a\n"', '"a"\n', '"a\x7f"', '"a\u0100"', '"a']) {
    assert.equal(isValidMediaEtag(invalid), false, String(invalid));
    assert.equal(matchesMediaIfNoneMatch("*", invalid), false, String(invalid));
  }
  for (const [condition, etag, expected] of [
    [null, '"a"', false], ["", '"a"', false], [", ,", '"a"', false],
    ['"other,*,tag"', '"a"', false],
    ['"other,*,tag"', '"other,*,tag"', true],
    ['"a,b"', '"a,b"', true], ['W/"a,b"', '"a,b"', true],
    ['"a,b", W/"a"', '"a"', true],
    ['"a" "b"', '"a"', false], ['"a", garbage', '"a"', false],
    ['garbage, "a"', '"a"', false], ['"a", *', '"a"', false],
    ['*, "a"', '"a"', false], ['"a", "unclosed', '"a"', false],
    ['w/"a"', '"a"', false], ['W/ "a"', '"a"', false],
    ['"a", "b"tail', '"a"', false], ['"a,\tb"', '"a"', false],
    [' \t* \t', '"a"', true], [' \t,\t"a"\t, ', 'W/"a"', true],
    ['"a\\b"', '"a\\b"', true], ['"a\\"b"', '"a\\b"', false],
  ]) assert.equal(matchesMediaIfNoneMatch(condition, etag), expected, String(condition));
});

test("RH-023 CURRENT: malformed conditional lists never produce cached or origin 304", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached, matches = 0;
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { default: {
    async match() { matches++; return cached; },
    async put(_key, response) { await response.arrayBuffer(); },
  } } });
  try {
    const key = "video-icons/owner/conditional.png";
    for (const [etag, condition, accepted, matched] of [
      ['"a,b"', '"a,b"', true, true],
      ['W/"a,b"', 'W/"a,b"', true, true],
      ['"a"', '"other,*,tag"', true, false],
      ['"a"', '"a", garbage', true, false],
      ['"a"', '*, "a"', true, false],
      ['"a"', '"other", W/"a"', true, true],
      ['"a"', '*', true, true],
      ['"a", "b"', '"a"', false, false],
      ['unquoted', 'unquoted', false, false],
      ['*', '*', false, true],
    ]) {
      for (const allowed of [true, false]) {
        let reads = 0, cancels = 0;
        cached = new Response(new ReadableStream({
          pull(controller) { reads++; controller.enqueue(Uint8Array.of(9)); controller.close(); },
          cancel() { cancels++; },
        }, { highWaterMark: 0 }), {headers:{"content-type":"image/png",etag,"content-length":"1"}});
        matches = 0;
        const req = new Request("https://example.test/api/media/"+key,{headers:{"If-None-Match":condition}});
        const result = await requestMedia({ key, allowed, request: req, ...(accepted ? { etag, contentType: "image/png", size: 1 } : {}) });
        assert.equal(result.response.status, !allowed?404:matched?304:200, condition);
        assert.equal(result.response.headers.get("cache-control"),"no-store");
        assert.deepEqual([result.state.prepares,result.state.gets,matches],[1,allowed&&!accepted?1:0,allowed?1:0]);
        assert.equal(reads,allowed&&accepted?1:0);
        assert.equal(cancels,allowed&&!accepted?1:0);
        if(allowed) {
          assert.equal(result.response.headers.get("etag"),accepted?etag:'"etag"');
          assert.deepEqual([...new Uint8Array(await result.response.arrayBuffer())],matched?[]:accepted?[9]:[1,2,3]);
        }
      }
    }
    // A miss must use exactly the same list parser against the origin ETag.
    for(const [condition,expected] of [['"a,b"',304],['"other,*,tag"',200],['"a,b", garbage',200],['*',304]]) {
      cached=undefined;
      const {response,state}=await requestMedia({key,allowed:true,etag:'"a,b"',
        request:new Request("https://example.test/api/media/"+key,{headers:{"If-None-Match":condition}})});
      assert.equal(response.status,expected);
      assert.deepEqual([state.prepares,state.gets],[1,1]);
      assert.deepEqual([...new Uint8Array(await response.arrayBuffer())],expected===304?[]:[1,2,3]);
    }
  } finally {
    if(previous)Object.defineProperty(globalThis,"caches",previous);
    else delete globalThis.caches;
  }
});

test("RH-023 CURRENT: unsafe R2 objects and conditional 304 do not wait for pending body cancellation", { timeout: 10000 }, async () => {
  const pendingBody = () => {
    let cancels = 0;
    const body = new ReadableStream({
      cancel() { cancels++; return new Promise(() => {}); },
    }, { highWaterMark: 0 });
    return { body, get cancels() { return cancels; } };
  };
  const key = "event-icons/pending-cancel/icon.png";
  for (const unsafe of [
    { contentType: "image/svg+xml", size: 128 },
    { contentType: "image/png\u00a0; x=y", size: 128 },
    { contentType: "image/png; x=\r\nvalue", size: 128 },
    { contentType: "image/png", size: MAX_PUBLIC_MEDIA_BYTES + 1 },
  ]) {
    const pending = pendingBody();
    const result = await requestMedia({ key, allowed: true, body: pending.body, ...unsafe });
    assert.equal(result.response.status, 404);
    assert.equal(result.response.headers.get("cache-control"), "no-store");
    assert.equal(pending.cancels, 1);
    assert.deepEqual([result.state.prepares, result.state.gets], [1, 1]);
  }
  const pending304 = pendingBody();
  const conditional = await requestMedia({
    key, allowed: true, body: pending304.body, etag: '"pending-etag"',
    request: new Request("https://example.test/api/media/" + key, {
      headers: { "If-None-Match": '"pending-etag"' },
    }),
  });
  assert.equal(conditional.response.status, 304);
  assert.equal(conditional.response.body, null);
  assert.equal(pending304.cancels, 1);
  assert.deepEqual([conditional.state.prepares, conditional.state.gets], [1, 1]);
});


test("RH-023 CURRENT: refuse encoded R2 origins before conditional response or cache put", { timeout: 10000 }, async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let puts = 0;
  let matches = 0;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: { default: {
      async match() { matches++; return undefined; },
      async put(_key, response) { puts++; await response.arrayBuffer(); },
    } },
  });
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
      for (const condition of [null, '"etag"', '"other"', "*"]) {
        let reads = 0;
        let cancels = 0;
        puts = 0;
        matches = 0;
        const body = new ReadableStream({
          pull(controller) { reads++; controller.enqueue(Uint8Array.of(1, 2, 3)); controller.close(); },
          cancel() { cancels++; return valid ? undefined : new Promise(() => {}); },
        }, { highWaterMark: 0 });
        const request = new Request("https://example.test/api/media/video-icons/user/icon.webp", {
          headers: condition === null ? {} : { "If-None-Match": condition },
        });
        const { response, state } = await requestMedia({
          key: "video-icons/user/icon.webp", allowed: true, size: 3, body, request, contentEncoding,
        });
        const status = !valid ? 404 : condition === '"etag"' || condition === "*" ? 304 : 200;
        assert.equal(response.status, status);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("content-encoding"), null);
        assert.equal(response.headers.get("etag"), valid ? '"etag"' : null);
        if (status === 200) {
          assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(1, 2, 3));
        } else {
          await response.text();
        }
        assert.equal(state.prepares, 1);
        assert.equal(state.gets, 1);
        assert.equal(matches, 1);
        assert.equal(puts, status === 200 ? 1 : 0);
        assert.equal(reads, status === 200 ? 1 : 0);
        assert.equal(cancels, status === 200 ? 0 : 1);
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});


async function withMemoryMediaCache(fn) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const store = new Map();
  const stats = { puts: 0, deletes: 0 };
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match(req) {
          const entry = store.get(req.url);
          return entry ? new Response(entry.body, { headers: new Headers(entry.headers) }) : null;
        },
        async put(req, res) {
          stats.puts += 1;
          store.set(req.url, { body: await res.arrayBuffer(), headers: new Headers(res.headers) });
        },
        async delete(req) {
          stats.deletes += 1;
          return store.delete(req.url);
        },
      },
    },
  });
  try {
    await fn({ store, stats });
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
}

test("RH-023: matching ETag cannot authorize a cache body of a different size, even for 304", async () => {
  await withMemoryMediaCache(async ({ store }) => {
    const key = "event-icons/size/icon.webp";
    const url = `https://example.test/api/media/${key}`;
    const cacheKey = getMediaByteCacheKey(new Request(url), key, "public");
    const body = Uint8Array.of(1, 2, 3);
    for (const length of [2, 4]) {
      for (const conditional of [false, true]) {
        const headers = new Headers({ "content-type": "image/webp", etag: '"etag"' });
        if (conditional) headers.set("content-length", String(length));
        store.set(cacheKey.url, { body: new Uint8Array(length), headers });
        const request = new Request(url, { headers: conditional ? { "If-None-Match": '"etag"' } : {} });
        const { response, state } = await requestMedia({ key, request, allowed: true, body });
        // Even a legitimate 304 must be decided by GET after the cache mismatch.
        assert.deepEqual([state.prepares, state.heads, state.gets], [1, 1, 1]);
        assert.equal(response.status, conditional ? 304 : 200);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual(new Uint8Array(await response.arrayBuffer()), conditional ? new Uint8Array() : body);
      }
    }
  });
});

test("RH-023: warm-cache same-key overwrite refreshes bytes and ETag instead of returning stale 304", async () => {
  await withMemoryMediaCache(async ({ store, stats }) => {
    const key = "event-icons/overwrite/icon.webp";
    const req = (etag) => new Request(`https://example.test/api/media/${key}`, {
      headers: etag ? { "If-None-Match": etag } : {},
    });

    const warm = await requestMedia({
      key, allowed: true, request: req(), body: Uint8Array.of(1, 1), size: 2, etag: '"v1"',
    });
    assert.equal(warm.response.status, 200);
    assert.deepEqual([warm.state.heads, warm.state.gets], [0, 1]);
    assert.deepEqual([...new Uint8Array(await warm.response.arrayBuffer())], [1, 1]);
    assert.equal(store.size, 1);

    const overwritten = await requestMedia({
      key, allowed: true, request: req('"v1"'), body: Uint8Array.of(2, 2, 2), size: 3, etag: '"v2"',
    });
    assert.equal(overwritten.response.status, 200);
    assert.equal(overwritten.response.headers.get("etag"), '"v2"');
    assert.equal(overwritten.response.headers.get("cache-control"), "no-store");
    assert.deepEqual([overwritten.state.prepares, overwritten.state.heads, overwritten.state.gets], [1, 1, 1]);
    assert.deepEqual([...new Uint8Array(await overwritten.response.arrayBuffer())], [2, 2, 2]);
    assert.equal(stats.puts, 2);

    const revalidated = await requestMedia({
      key, allowed: true, request: req('"v2"'), body: Uint8Array.of(2, 2, 2), size: 3, etag: '"v2"',
    });
    assert.equal(revalidated.response.status, 304);
    assert.equal(revalidated.response.body, null);
    assert.equal(revalidated.response.headers.get("etag"), '"v2"');
    assert.equal(revalidated.response.headers.get("cache-control"), "no-store");
    assert.deepEqual([revalidated.state.prepares, revalidated.state.heads, revalidated.state.gets], [1, 1, 0]);
  });
});

test("RH-023: warm-cache R2 deletion returns 404 no-store and evicts cache without extra GET", async () => {
  await withMemoryMediaCache(async ({ store, stats }) => {
    const key = "event-icons/deleted/icon.webp";
    const req = (etag) => new Request(`https://example.test/api/media/${key}`, {
      headers: etag ? { "If-None-Match": etag } : {},
    });

    for (const [index, condition] of [null, '"v1"'].entries()) {
      const warm = await requestMedia({
        key, allowed: true, request: req(), body: Uint8Array.of(1, 2), size: 2, etag: '"v1"',
      });
      assert.equal(warm.response.status, 200);
      await warm.response.arrayBuffer();
      assert.equal(store.size, 1);

      const deleted = await requestMedia({
        key, allowed: true, request: req(condition), exists: false,
      });
      assert.equal(deleted.response.status, 404);
      assert.equal(deleted.response.headers.get("cache-control"), "no-store");
      assert.equal(deleted.response.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual([deleted.state.prepares, deleted.state.heads, deleted.state.gets], [1, 1, 0]);
      assert.equal(store.size, 0);
      assert.equal(stats.deletes, index + 1);
    }
  });
});

test("RH-023: warm-cache unsafe in-place overwrite returns 404 no-store and evicts cache", async () => {
  await withMemoryMediaCache(async ({ store, stats }) => {
    const key = "event-icons/unsafe-overwrite/icon.webp";
    const req = (etag) => new Request(`https://example.test/api/media/${key}`, {
      headers: etag ? { "If-None-Match": etag } : {},
    });

    const cases = [
      { contentType: "image/svg+xml", size: 128, etag: '"v2-svg"' },
      { contentType: "image/webp", size: MAX_PUBLIC_MEDIA_BYTES + 1, etag: '"v2-large"' },
      { contentType: "image/webp", size: 128, contentEncoding: "gzip", etag: '"v2-gzip"' },
    ];
    for (const [index, unsafe] of cases.entries()) {
      const warm = await requestMedia({
        key, allowed: true, request: req(), body: Uint8Array.of(1, 2, 3), size: 3, etag: '"v1"',
      });
      assert.equal(warm.response.status, 200);
      await warm.response.arrayBuffer();
      assert.equal(store.size, 1);

      const blocked = await requestMedia({
        key, allowed: true, request: req('"v1"'), ...unsafe,
      });
      assert.equal(blocked.response.status, 404);
      assert.equal(blocked.response.headers.get("cache-control"), "no-store");
      assert.equal(blocked.response.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual([blocked.state.prepares, blocked.state.heads, blocked.state.gets], [1, 1, 0]);
      assert.equal(store.size, 0);
      assert.equal(stats.deletes, index + 1);
    }
  });
});

test("RH-023: BUCKET.head failure returns 503 no-store with Retry-After 30 and never serves stale cache", async () => {
  await withMemoryMediaCache(async ({ store }) => {
    const key = "event-icons/head-error/icon.webp";
    const req = (etag) => new Request(`https://example.test/api/media/${key}`, {
      headers: etag ? { "If-None-Match": etag } : {},
    });

    const warm = await requestMedia({
      key, allowed: true, request: req(), body: Uint8Array.of(7, 8, 9), size: 3, etag: '"v1"',
    });
    assert.equal(warm.response.status, 200);
    await warm.response.arrayBuffer();
    assert.equal(store.size, 1);

    for (const condition of [null, '"v1"']) {
      const failed = await requestMedia({
        key,
        allowed: true,
        request: req(condition),
        headError: new Error("R2 head unavailable"),
      });
      assert.equal(failed.response.status, 503);
      assert.equal(failed.response.headers.get("cache-control"), "no-store");
      assert.equal(failed.response.headers.get("retry-after"), "30");
      assert.deepEqual([failed.state.prepares, failed.state.heads, failed.state.gets], [1, 1, 0]);
      assert.notDeepEqual([...new Uint8Array(await failed.response.arrayBuffer())], [7, 8, 9]);
    }
  });
});

test("PUBLIC_MEDIA_ACCESS_SQL uses URL partial indexes without ANALYZE and documents static_artifacts precedence", () => {
  const db = new DatabaseSync(":memory:");
  const createTable = ["CREATE", "TABLE"].join(" ");
  try {
    db.exec(`
      ${createTable} static_artifacts (object_key TEXT, target_type TEXT, deleted_at INTEGER);
      CREATE UNIQUE INDEX static_artifacts_live_key_uniq
        ON static_artifacts (object_key) WHERE deleted_at IS NULL;
      ${createTable} x_users (id TEXT, icon_url TEXT, approval_status TEXT);
      CREATE INDEX x_users_icon_url_idx ON x_users (icon_url) WHERE icon_url IS NOT NULL;
      ${createTable} videos (creator_icon_url TEXT, visibility_status TEXT);
      CREATE INDEX videos_creator_icon_url_idx
        ON videos (creator_icon_url) WHERE creator_icon_url IS NOT NULL;
      ${createTable} events (icon_url TEXT, img_url TEXT, visibility_status TEXT, start_time INTEGER);
      CREATE INDEX events_visibility_start_idx ON events (visibility_status, start_time DESC);
      CREATE INDEX events_icon_url_idx ON events (icon_url) WHERE icon_url IS NOT NULL;
      CREATE INDEX events_img_url_idx ON events (img_url) WHERE img_url IS NOT NULL;
      ${createTable} event_groups (icon_url TEXT, img_url TEXT, visibility_status TEXT, sort_order INTEGER);
      CREATE INDEX event_groups_visibility_sort_idx ON event_groups (visibility_status, sort_order);
      CREATE INDEX event_groups_icon_url_idx ON event_groups (icon_url) WHERE icon_url IS NOT NULL;
      CREATE INDEX event_groups_img_url_idx ON event_groups (img_url) WHERE img_url IS NOT NULL;
    `);

    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${PUBLIC_MEDIA_ACCESS_SQL}`)
      .all({ 1: "event-icons/e/a.png", 2: "event-icons", 3: "/api/media/event-icons/e/a.png" })
      .map((row) => row.detail)
      .join("\n");
    for (const idx of [
      "events_icon_url_idx",
      "events_img_url_idx",
      "event_groups_icon_url_idx",
      "event_groups_img_url_idx",
    ]) {
      assert.match(plan, new RegExp(`USING INDEX ${idx}\\b`), plan);
    }
    assert.doesNotMatch(plan, /events_visibility_start_idx/, plan);
    assert.doesNotMatch(plan, /event_groups_visibility_sort_idx/, plan);

    db.exec(`
      INSERT INTO events (icon_url, img_url, visibility_status, start_time) VALUES
        ('/api/media/event-icons/mixed/live.png', NULL, 'private', 1),
        ('/api/media/event-icons/mixed/deleted.png', NULL, 'private', 2);
      INSERT INTO static_artifacts (object_key, target_type, deleted_at) VALUES
        ('event-icons/mixed/live.png', 'public_media', NULL),
        ('event-icons/mixed/deleted.png', 'public_media', 1700000000);
    `);
    const lookup = db.prepare(PUBLIC_MEDIA_ACCESS_SQL);
    const allowed = (key) =>
      lookup.get({ 1: key, 2: "event-icons", 3: `/api/media/${key}` })?.allowed ?? null;
    assert.equal(allowed("event-icons/mixed/live.png"), 1);
    assert.equal(allowed("event-icons/mixed/deleted.png"), null);
  } finally {
    db.close();
  }
});
