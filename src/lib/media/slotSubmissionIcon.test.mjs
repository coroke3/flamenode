import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  isValidSlotSubmissionIconSlotId,
  resolveSlotSubmissionIconAccess,
  serveSlotSubmissionIcon,
  SLOT_SUBMISSION_ICON_LOOKUP_SQL,
} from "./slotSubmissionIcon.ts";

const VALID_SLOT_ID = "slot_11111111-1111-4111-8111-111111111111";

test("slot submission icon slotIdはpath traversalと不正形式を拒否する", () => {
  assert.equal(isValidSlotSubmissionIconSlotId(VALID_SLOT_ID), true);
  assert.equal(isValidSlotSubmissionIconSlotId("../slot_x"), false);
  assert.equal(isValidSlotSubmissionIconSlotId("slot_short"), false);
  assert.equal(isValidSlotSubmissionIconSlotId(""), false);
});

test("slot submission icon ACLはsubmitted・public event・icon必須", () => {
  const base = {
    slot_status: "submitted",
    reserved_by_user_id: "user-1",
    slot_x_user_id: "xid-1",
    slot_visibility_mode: "public_name",
    event_visibility_status: "public",
    creator_icon_url: "/api/media/video-icons/xid-1/vid/icon.webp",
  };
  assert.equal(resolveSlotSubmissionIconAccess(base, null).allowed, true);
  assert.equal(resolveSlotSubmissionIconAccess({ ...base, slot_status: "reserved" }, null).allowed, false);
  assert.equal(resolveSlotSubmissionIconAccess({ ...base, event_visibility_status: "private" }, null).allowed, false);
  assert.equal(resolveSlotSubmissionIconAccess({ ...base, creator_icon_url: null }, null).allowed, false);
});

test("public_nameは匿名でも許可しprivate cacheは使わない", () => {
  const access = resolveSlotSubmissionIconAccess(
    {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "xid-1",
      slot_visibility_mode: "public_name",
      event_visibility_status: "public",
      creator_icon_url: "/api/media/video-icons/xid-1/vid/icon.webp",
    },
    null,
  );
  assert.equal(access.allowed, true);
  if (access.allowed) {
    assert.equal(access.cacheControl, "no-store");
  }
});

test("anonymous modeは所有者のみ許可しno-store cache", () => {
  const row = {
    slot_status: "submitted",
    reserved_by_user_id: "user-1",
    slot_x_user_id: "xid-1",
    slot_visibility_mode: "anonymous",
    event_visibility_status: "public",
    creator_icon_url: "/api/media/video-icons/xid-1/vid/icon.webp",
  };
  assert.equal(resolveSlotSubmissionIconAccess(row, null).allowed, false);
  assert.equal(
    resolveSlotSubmissionIconAccess(row, {
      id: "other-user",
      active_x_user_id: "xid-1",
    }).allowed,
    false,
  );
  const owner = resolveSlotSubmissionIconAccess(row, {
    id: "user-1",
    active_x_user_id: "xid-1",
  });
  assert.equal(owner.allowed, true);
  if (owner.allowed) {
    assert.match(owner.cacheControl, /no-store/);
  }
  // Active 切替で account_other でも reserved_by_user_id 一致なら許可
  assert.equal(
    resolveSlotSubmissionIconAccess(row, {
      id: "user-1",
      active_x_user_id: "other-x",
    }).allowed,
    true,
  );
});

test("slot submission icon lookup SQLはslots+events+videosを1 queryで結合する", () => {
  assert.match(SLOT_SUBMISSION_ICON_LOOKUP_SQL, /FROM slots s/);
  assert.match(SLOT_SUBMISSION_ICON_LOOKUP_SQL, /INNER JOIN events e/);
  assert.match(SLOT_SUBMISSION_ICON_LOOKUP_SQL, /LEFT JOIN videos v/);
  assert.match(SLOT_SUBMISSION_ICON_LOOKUP_SQL, /WHERE s\.id = \?1/);
});

test("slot submission icon lookup SQLはACL条件を満たす行だけ返す前提で使う", () => {
  const db = new DatabaseSync(":memory:");
  const createTable = ["CREATE", "TABLE"].join(" ");
  db.exec(`
    ${createTable} events (
      id TEXT PRIMARY KEY,
      visibility_status TEXT,
      slot_visibility_mode TEXT
    );
    ${createTable} videos (
      id TEXT PRIMARY KEY,
      visibility_status TEXT,
      creator_icon_url TEXT
    );
    ${createTable} slots (
      id TEXT PRIMARY KEY,
      event_id TEXT,
      video_id TEXT,
      status TEXT,
      reserved_by_user_id TEXT,
      x_user_id TEXT
    );
    INSERT INTO events VALUES ('evt-1', 'public', 'public_name');
    INSERT INTO videos VALUES ('vid-1', 'public', '/api/media/video-icons/x/icon.webp');
    INSERT INTO slots VALUES ('${VALID_SLOT_ID}', 'evt-1', 'vid-1', 'submitted', 'user-1', 'x');
  `);
  const row = db.prepare(SLOT_SUBMISSION_ICON_LOOKUP_SQL).get(VALID_SLOT_ID);
  assert.equal(row?.slot_status, "submitted");
  assert.equal(row?.creator_icon_url, "/api/media/video-icons/x/icon.webp");
  // A submitted video's private transition must immediately revoke anonymous
  // public_name icon access without waiting for any Cache API or R2 expiry.
  db.prepare("UPDATE videos SET visibility_status = 'private' WHERE id = 'vid-1'").run();
  const hidden = db.prepare(SLOT_SUBMISSION_ICON_LOOKUP_SQL).get(VALID_SLOT_ID);
  assert.equal(hidden?.creator_icon_url, null, "private video icon is not publicly readable");
  assert.equal(resolveSlotSubmissionIconAccess(hidden, null).allowed, false);
  // Owner-only anonymous mode keeps the existing private-icon relation; it
  // still requires the separate auth/slot-owner gate before any response.
  db.prepare("UPDATE events SET slot_visibility_mode = 'anonymous' WHERE id = 'evt-1'").run();
  const ownerOnly = db.prepare(SLOT_SUBMISSION_ICON_LOOKUP_SQL).get(VALID_SLOT_ID);
  assert.equal(ownerOnly?.creator_icon_url, "/api/media/video-icons/x/icon.webp");
  assert.equal(resolveSlotSubmissionIconAccess(ownerOnly, null).allowed, false);
  assert.equal(resolveSlotSubmissionIconAccess(ownerOnly, { id: "user-1", active_x_user_id: "x" }).allowed, true);
  db.close();
});

async function requestIcon({ slotId, row, viewer, bucket = true, db = true, body = new Uint8Array([1, 2, 3]), etag = '"etag"', size = body.byteLength ?? 128, contentType = "image/webp", contentEncoding, exists = true }) {
  const state = { prepares: 0, heads: 0, gets: 0 };
  const env = {
    DB: db ? {
      prepare(sql) {
        state.prepares += 1;
        assert.equal(sql, SLOT_SUBMISSION_ICON_LOOKUP_SQL);
        return {
          bind() {
            return {
              async first() {
                return row;
              },
            };
          },
        };
      },
    } : null,
    BUCKET: bucket === "error"
      ? {
          async head() {
            state.heads += 1;
            throw new Error("R2 unavailable");
          },
          async get() {
            state.gets += 1;
            throw new Error("R2 unavailable");
          },
        }
      : bucket
      ? {
          async head() {
            state.heads += 1;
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
        }
      : null,
  };
  const response = await serveSlotSubmissionIcon(
    env,
    slotId,
    viewer,
    new Request(`https://example.test/api/media/slot-submission-icon/${slotId}`),
  );
  return { response, state };
}

test("invalid slotIdはD1へ触れず404", async () => {
  const { response, state } = await requestIcon({
    slotId: "../bad",
    row: null,
    viewer: null,
  });
  assert.equal(response.status, 404);
  assert.equal(state.prepares, 0);
});

test("https外部iconは302、httpは404", async () => {
  const https = await requestIcon({
    slotId: VALID_SLOT_ID,
    row: {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "x",
      slot_visibility_mode: "public_name",
      event_visibility_status: "public",
      creator_icon_url: "https://cdn.example/icon.png",
    },
    viewer: null,
  });
  assert.equal(https.response.status, 302);
  assert.equal(https.response.headers.get("location"), "https://cdn.example/icon.png");
  assert.equal(https.response.headers.get("cache-control"), "no-store");
  assert.equal(https.response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(https.state.gets, 0);

  const http = await requestIcon({
    slotId: VALID_SLOT_ID,
    row: {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "x",
      slot_visibility_mode: "public_name",
      event_visibility_status: "public",
      creator_icon_url: "http://cdn.example/icon.png",
    },
    viewer: null,
  });
  assert.equal(http.response.status, 404);
});

test("非公開slotの外部icon redirectはACL由来のprivate no-storeを維持する", async () => {
  const { response, state } = await requestIcon({
    slotId: VALID_SLOT_ID,
    row: {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "x",
      slot_visibility_mode: "anonymous",
      event_visibility_status: "public",
      creator_icon_url: "https://cdn.example/private-icon.png",
    },
    viewer: { id: "user-1", active_x_user_id: "x" },
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "https://cdn.example/private-icon.png");
  assert.match(response.headers.get("cache-control") ?? "", /private, no-store/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(state.gets, 0);
});

test("R2 iconはACL通過後に安全objectだけ返す", async () => {
  const { response, state } = await requestIcon({
    slotId: VALID_SLOT_ID,
    row: {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "x",
      slot_visibility_mode: "public_name",
      event_visibility_status: "public",
      creator_icon_url: "/api/media/video-icons/x/icon.webp",
    },
    viewer: null,
  });
  assert.equal(response.status, 200);
  assert.equal(state.prepares, 1);
  assert.equal(state.gets, 1);
  assert.equal(response.headers.get("content-type"), "image/webp");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("public slot iconはD1 ACLを再確認した後にR2 Cache hitを使う", async () => {
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(request) {
        const entry = store.get(request.url);
        return entry
          ? new Response(entry.body, { headers: new Headers(entry.headers) })
          : null;
      },
      async put(request, response) {
        const body = await response.arrayBuffer();
        const headers = {};
        response.headers.forEach((value, name) => {
          headers[name] = value;
        });
        store.set(request.url, { body, headers });
      },
    },
  };

  try {
    const options = {
      slotId: VALID_SLOT_ID,
      row: {
        slot_status: "submitted",
        reserved_by_user_id: "user-1",
        slot_x_user_id: "x",
        slot_visibility_mode: "public_name",
        event_visibility_status: "public",
        creator_icon_url: "/api/media/video-icons/x/icon.webp",
      },
      viewer: null,
    };
    const first = await requestIcon(options);
    const second = await requestIcon(options);
    assert.equal(first.response.status, 200);
    assert.equal(first.state.prepares, 1);
    assert.equal(first.state.gets, 1);
    assert.equal(second.response.status, 200);
    assert.equal(second.response.headers.get("cache-control"), "no-store");
    assert.equal(second.state.prepares, 1);
    assert.equal(second.state.gets, 0);
    assert.deepEqual(
      [...store.keys()],
      [`https://example.test/_flamenode_internal/media-cache-v2/slot/${Buffer.from("video-icons/x/icon.webp", "utf16le").swap16().toString("hex")}`],
    );

    // Missing or self-consistent Content-Length cannot override the current R2 HEAD.
    const [cacheKey] = store.keys();
    for (const length of [2, 4]) {
      const headers = new Headers({ "content-type": "image/webp", etag: '"etag"' });
      if (length === 4) headers.set("content-length", String(length));
      store.set(cacheKey, { body: new Uint8Array(length), headers });
      const { response, state } = await requestIcon(options);
      assert.deepEqual([state.prepares, state.heads, state.gets], [1, 1, 1]);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(1, 2, 3));
    }

    // Poisoned legacy cache metadata must not escape; invalid MIME falls back to R2.
    store.set(`https://example.test/_flamenode_internal/media-cache-v2/slot/${Buffer.from("video-icons/x/icon.webp", "utf16le").swap16().toString("hex")}`, {
      body: new Uint8Array([9, 9, 9]).buffer,
      headers: {
        "content-type": "text/html",
        etag: '"poisoned"',
        "set-cookie": "session=attacker",
        location: "https://attacker.invalid",
        "content-disposition": "attachment; filename=bad.html",
        "cache-control": "public, max-age=604800",
      },
    });
    const poisoned = await requestIcon(options);
    assert.equal(poisoned.response.status, 200);
    assert.equal(poisoned.response.headers.get("content-type"), "image/webp");
    assert.equal(poisoned.response.headers.get("cache-control"), "no-store");
    for (const header of ["set-cookie", "location", "content-disposition"]) {
      assert.equal(poisoned.response.headers.get(header), null, header);
    }
    assert.equal(poisoned.state.gets, 1, "poisoned cache entry must fall back to R2");

    // A syntactically valid image cache entry is still untrusted when its streamed
    // body exceeds the public-media ceiling; reject it and read the bounded R2 object.
    store.set(`https://example.test/_flamenode_internal/media-cache-v2/slot/${Buffer.from("video-icons/x/icon.webp", "utf16le").swap16().toString("hex")}`, {
      body: new Uint8Array(5 * 1024 * 1024 + 1).buffer,
      headers: {
        "content-type": "image/webp",
        etag: '"oversized"',
      },
    });
    const oversized = await requestIcon(options);
    assert.equal(oversized.response.status, 200);
    assert.equal(oversized.response.headers.get("content-type"), "image/webp");
    assert.equal(oversized.response.headers.get("cache-control"), "no-store");
    assert.equal(oversized.state.gets, 1, "oversized cache body must fall back to R2");
  } finally {
    delete globalThis.caches;
  }
});

test("R2読み取り障害はslot iconを503へfail-closedする", async () => {
  const { response, state } = await requestIcon({
    slotId: VALID_SLOT_ID,
    bucket: "error",
    row: {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "x",
      slot_visibility_mode: "public_name",
      event_visibility_status: "public",
      creator_icon_url: "/api/media/video-icons/x/icon.webp",
    },
    viewer: null,
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("retry-after"), "30");
  assert.equal(state.gets, 1);
});

test("slot icon binding欠損は503/no-storeで返す", async () => {
  const missingDb = await requestIcon({
    slotId: VALID_SLOT_ID,
    row: null,
    viewer: null,
    db: false,
  });
  assert.equal(missingDb.response.status, 503);
  assert.equal(missingDb.response.headers.get("cache-control"), "no-store");
  assert.equal(missingDb.response.headers.get("retry-after"), "30");

  const missingBucket = await requestIcon({
    slotId: VALID_SLOT_ID,
    row: {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "x",
      slot_visibility_mode: "public_name",
      event_visibility_status: "public",
      creator_icon_url: "/api/media/video-icons/x/icon.webp",
    },
    viewer: null,
    bucket: false,
  });
  assert.equal(missingBucket.response.status, 503);
  assert.equal(missingBucket.response.headers.get("cache-control"), "no-store");
  assert.equal(missingBucket.response.headers.get("retry-after"), "30");
});


test("RH-025: distinct stored R2 keys cannot share public slot bytes after revocation", async () => {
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
    const row = { slot_status: "submitted", reserved_by_user_id: "user-1", slot_x_user_id: "x",
      slot_visibility_mode: "public_name", event_visibility_status: "public" };
    const a = { ...row, creator_icon_url: "/api/media/video-icons/x/a.png" };
    const b = { ...row, creator_icon_url: "/api/media/video-icons/x/./a.png" };
    const options = { slotId: VALID_SLOT_ID, viewer: null };
    const warm = await requestIcon({ ...options, row: b, body: Uint8Array.of(2), etag: '"b"' });
    assert.equal(warm.response.status, 200);
    assert.equal(warm.state.gets, 1);
    assert.deepEqual([...new Uint8Array(await warm.response.arrayBuffer())], [2]);
    const denied = await requestIcon({ ...options, row: { ...b, event_visibility_status: "private" } });
    assert.equal(denied.response.status, 404);
    assert.equal(denied.state.gets, 0);
    const fresh = await requestIcon({ ...options, row: a, body: Uint8Array.of(1), etag: '"a"' });
    assert.equal(fresh.response.status, 200);
    assert.equal(fresh.state.prepares, 1);
    assert.equal(fresh.state.gets, 1);
    assert.equal(fresh.response.headers.get("etag"), '"a"');
    assert.equal(fresh.response.headers.get("cache-control"), "no-store");
    assert.deepEqual([...new Uint8Array(await fresh.response.arrayBuffer())], [1]);
    const hit = await requestIcon({ ...options, row: a, body: Uint8Array.of(1), etag: '"a"' });
    assert.equal(hit.state.gets, 0);
    assert.deepEqual([...new Uint8Array(await hit.response.arrayBuffer())], [1]);
    assert.equal(store.size, 2);
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-025 CURRENT: rejected Cache API bodies are cancelled without delaying R2 fallback", { timeout: 10000 }, async () => {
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
      { status: 200, headers: { "content-type": "image/png" } },
      { status: 200, headers: { "content-type": "image/png", etag: "unquoted" } },
      { status: 200, headers: { "content-type": "image/png", etag: '"first", "second"' } },
      { status: 200, headers: { "content-type": "image/png", etag: "*" } },
      { status: 200, headers: { "content-type": "image/png", etag: 'W/ "old"' } },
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
        const { response, state } = await requestIcon({ slotId: VALID_SLOT_ID, viewer: null, row: {
          slot_status: "submitted", reserved_by_user_id: "user-1", slot_x_user_id: "x",
          slot_visibility_mode: "public_name", event_visibility_status: "public",
          creator_icon_url: "/api/media/video-icons/x/icon.webp",
        } });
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


test("RH-025 CURRENT provider exceptions keep fixed outage log and response receipts", async (t) => {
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
      let prepares = 0, gets = 0;
      const env = {
        DB: { prepare(sql) {
          prepares++;
          assert.equal(sql, SLOT_SUBMISSION_ICON_LOOKUP_SQL);
          return { bind() { return { async first() {
            if (stage === "D1") throw failure;
            return {
              slot_status: "submitted", reserved_by_user_id: "user-1", slot_x_user_id: "x",
              slot_visibility_mode: "public_name", event_visibility_status: "public",
              creator_icon_url: "/api/media/video-icons/x/icon.webp",
            };
          } }; } };
        } },
        BUCKET: { async head() { throw failure; }, async get() { gets++; throw failure; } },
      };
      const response = await serveSlotSubmissionIcon(env, VALID_SLOT_ID, null);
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

test("RH-025 CURRENT: failed response construction releases the unused R2 body", { timeout: 10000 }, async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "caches", { configurable: true, value: undefined });
  try {
    for (const mode of ["public_name", "anonymous"]) {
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
        await assert.rejects(requestIcon({
          slotId: VALID_SLOT_ID, body, etag,
          row: { slot_status: "submitted", reserved_by_user_id: "user-1", slot_x_user_id: "x",
            slot_visibility_mode: mode, event_visibility_status: "public",
            creator_icon_url: "/api/media/video-icons/x/icon.webp" },
          viewer: mode === "anonymous" ? { id: "user-1", active_x_user_id: "x" } : null,
        }), TypeError);
        assert.equal(cancels, 1, mode + "/" + cancellation);
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-025 CURRENT: unsafe R2 icon does not wait for pending body cancellation", { timeout: 10000 }, async () => {
  let cancels = 0;
  const body = new ReadableStream({
    cancel() { cancels++; return new Promise(() => {}); },
  }, { highWaterMark: 0 });
  const result = await requestIcon({
    slotId: VALID_SLOT_ID,
    row: { slot_status: "submitted", reserved_by_user_id: "user-1", slot_x_user_id: "x",
      slot_visibility_mode: "public_name", event_visibility_status: "public",
      creator_icon_url: "/api/media/video-icons/x/icon.webp" },
    viewer: null, body, contentType: "image/svg+xml",
  });
  assert.equal(result.response.status, 404);
  assert.equal(result.response.headers.get("cache-control"), "no-store");
  assert.equal(result.response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(cancels, 1);
  assert.deepEqual([result.state.prepares, result.state.gets], [1, 1]);
});


test("RH-025 CURRENT: public and owner-only R2 icons refuse nonidentity encoding", { timeout: 10000 }, async () => {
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
    for (const mode of ["public_name", "anonymous"]) {
      for (const [contentEncoding, valid] of [
        [undefined, true], [null, true], ["identity", true], [" IDENTITY ", true],
      [" \tIdEnTiTy\t ", true], ["\nidentity", false], ["identity\r\n", false],
      ["\videntity", false], ["identity\f", false], ["\u00a0identity", false],
      ["identity\u2003", false], ["\ufeffidentity", false],
        ["", false], ["gzip", false], ["br", false], ["deflate", false],
        ["identity, identity", false], ["identity, gzip", false],
        [0, false], [false, false], [{}, false], [["identity"], false],
      ]) {
        let reads = 0;
        let cancels = 0;
        puts = 0;
        matches = 0;
        const body = new ReadableStream({
          pull(controller) { reads++; controller.enqueue(Uint8Array.of(1, 2, 3)); controller.close(); },
          cancel() { cancels++; return new Promise(() => {}); },
        }, { highWaterMark: 0 });
        const { response, state } = await requestIcon({
          slotId: VALID_SLOT_ID,
          body,
          contentEncoding,
          row: {
            slot_status: "submitted",
            reserved_by_user_id: "user-1",
            slot_x_user_id: "x",
            slot_visibility_mode: mode,
            event_visibility_status: "public",
            creator_icon_url: "/api/media/video-icons/x/icon.webp",
          },
          viewer: mode === "anonymous" ? { id: "user-1", active_x_user_id: "x" } : null,
        });
        assert.equal(response.status, valid ? 200 : 404);
        assert.match(response.headers.get("cache-control"), /no-store/);
        assert.equal(response.headers.get("content-encoding"), null);
        assert.equal(response.headers.get("etag"), valid ? '"etag"' : null);
        if (valid) {
          assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(1, 2, 3));
        } else {
          await response.text();
        }
        assert.equal(state.prepares, 1);
        assert.equal(state.gets, 1);
        assert.equal(matches, mode === "public_name" ? 1 : 0);
        assert.equal(puts, mode === "public_name" && valid ? 1 : 0);
        assert.equal(reads, valid ? 1 : 0);
        assert.equal(cancels, valid ? 0 : 1);
      }
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});


test("RH-025: warm-cache same-key overwrite refreshes cache and subsequent HEAD match skips GET", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const store = new Map();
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
          return store.delete(req.url);
        },
      },
    },
  });
  try {
    const row = {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "x",
      slot_visibility_mode: "public_name",
      event_visibility_status: "public",
      creator_icon_url: "/api/media/video-icons/x/icon.webp",
    };
    const v1 = await requestIcon({ slotId: VALID_SLOT_ID, row, viewer: null, body: Uint8Array.of(1), etag: '"v1"' });
    assert.equal(v1.response.status, 200);
    assert.equal(v1.response.headers.get("etag"), '"v1"');
    assert.deepEqual([...new Uint8Array(await v1.response.arrayBuffer())], [1]);
    assert.deepEqual([v1.state.heads, v1.state.gets], [0, 1]);

    const v2 = await requestIcon({ slotId: VALID_SLOT_ID, row, viewer: null, body: Uint8Array.of(2, 3), etag: '"v2"' });
    assert.equal(v2.response.status, 200);
    assert.equal(v2.response.headers.get("etag"), '"v2"');
    assert.equal(v2.response.headers.get("cache-control"), "no-store");
    assert.equal(v2.response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual([...new Uint8Array(await v2.response.arrayBuffer())], [2, 3]);
    assert.deepEqual([v2.state.heads, v2.state.gets], [1, 1]);

    const hit = await requestIcon({ slotId: VALID_SLOT_ID, row, viewer: null, body: Uint8Array.of(2, 3), etag: '"v2"' });
    assert.equal(hit.response.status, 200);
    assert.equal(hit.response.headers.get("etag"), '"v2"');
    assert.equal(hit.response.headers.get("cache-control"), "no-store");
    assert.equal(hit.response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual([...new Uint8Array(await hit.response.arrayBuffer())], [2, 3]);
    assert.deepEqual([hit.state.heads, hit.state.gets], [1, 0]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-025: warm-cache R2 deletion returns 404 no-store with nosniff and evicts cache", async () => {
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
    const row = {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "x",
      slot_visibility_mode: "public_name",
      event_visibility_status: "public",
      creator_icon_url: "/api/media/video-icons/x/icon.webp",
    };
    const warm = await requestIcon({ slotId: VALID_SLOT_ID, row, viewer: null, body: Uint8Array.of(1, 2), etag: '"v1"' });
    assert.equal(warm.response.status, 200);
    assert.equal(store.size, 1);

    const deleted = await requestIcon({ slotId: VALID_SLOT_ID, row, viewer: null, exists: false });
    assert.equal(deleted.response.status, 404);
    assert.equal(deleted.response.headers.get("cache-control"), "no-store");
    assert.equal(deleted.response.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual([deleted.state.heads, deleted.state.gets], [1, 0]);
    assert.equal(deletes, 1);
    assert.equal(store.size, 0);
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-025: BUCKET.head throw returns 503 no-store with fixed log marker and no raw error leak", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  const logs = [];
  t.mock.method(console, "error", (...args) => { logs.push(args); });
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match() {
          return new Response(Uint8Array.of(1, 2, 3), {
            status: 200,
            headers: { "content-type": "image/webp", etag: '"v1"' },
          });
        },
        async put(_req, res) { await res.arrayBuffer(); },
        async delete() { return true; },
      },
    },
  });
  try {
    const failure = new Error("fixture-secret-head-token");
    let heads = 0;
    let gets = 0;
    const env = {
      DB: {
        prepare(sql) {
          assert.equal(sql, SLOT_SUBMISSION_ICON_LOOKUP_SQL);
          return {
            bind() {
              return {
                async first() {
                  return {
                    slot_status: "submitted",
                    reserved_by_user_id: "user-1",
                    slot_x_user_id: "x",
                    slot_visibility_mode: "public_name",
                    event_visibility_status: "public",
                    creator_icon_url: "/api/media/video-icons/x/icon.webp",
                  };
                },
              };
            },
          };
        },
      },
      BUCKET: {
        async head() { heads += 1; throw failure; },
        async get() { gets += 1; throw new Error("unexpected get"); },
      },
    };
    const response = await serveSlotSubmissionIcon(
      env,
      VALID_SLOT_ID,
      null,
      new Request(`https://example.test/api/media/slot-submission-icon/${VALID_SLOT_ID}`),
    );
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("retry-after"), "30");
    assert.equal(await response.text(), "Media storage unavailable");
    assert.deepEqual([heads, gets], [1, 0]);
    assert.deepEqual(
      logs.filter((args) => typeof args[0] === "string" && args[0].startsWith("[slot-submission-icon]")),
      [["[slot-submission-icon] R2 head failed"]],
    );
    assert.ok(!logs.some((args) => args.length > 1 || JSON.stringify(args).includes("fixture-secret-head-token")));
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-025: unsafe cached entry with Content-Range or Content-Encoding falls back to R2 GET", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "caches");
  let cached;
  Object.defineProperty(globalThis, "caches", {
    configurable: true,
    value: {
      default: {
        async match() { return cached; },
        async put(_req, res) { await res.arrayBuffer(); },
        async delete() { return true; },
      },
    },
  });
  try {
    const row = {
      slot_status: "submitted",
      reserved_by_user_id: "user-1",
      slot_x_user_id: "x",
      slot_visibility_mode: "public_name",
      event_visibility_status: "public",
      creator_icon_url: "/api/media/video-icons/x/icon.webp",
    };
    for (const badHeaders of [
      { "content-type": "image/webp", etag: '"etag"', "content-range": "bytes 0-2/6" },
      { "content-type": "image/webp", etag: '"etag"', "content-encoding": "gzip" },
    ]) {
      cached = new Response(Uint8Array.of(9, 9, 9), { status: 200, headers: badHeaders });
      const { response, state } = await requestIcon({ slotId: VALID_SLOT_ID, row, viewer: null });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/webp");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("content-range"), null);
      assert.equal(response.headers.get("content-encoding"), null);
      assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [1, 2, 3]);
      assert.deepEqual([state.heads, state.gets], [0, 1]);
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "caches", previous);
    else delete globalThis.caches;
  }
});

test("RH-025: unsafe creator_icon_url schemes return 404 no-store with 0 R2 calls", async () => {
  for (const creator_icon_url of [
    "javascript:alert(1)",
    "data:image/png;base64,AA==",
    "//evil.example/a.png",
  ]) {
    const { response, state } = await requestIcon({
      slotId: VALID_SLOT_ID,
      row: {
        slot_status: "submitted",
        reserved_by_user_id: "user-1",
        slot_x_user_id: "x",
        slot_visibility_mode: "public_name",
        event_visibility_status: "public",
        creator_icon_url,
      },
      viewer: null,
    });
    assert.equal(response.status, 404, creator_icon_url);
    assert.equal(response.headers.get("cache-control"), "no-store", creator_icon_url);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", creator_icon_url);
    assert.equal(response.headers.get("location"), null, creator_icon_url);
    assert.deepEqual([state.heads, state.gets], [0, 0], creator_icon_url);
  }
});
