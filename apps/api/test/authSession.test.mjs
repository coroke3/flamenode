import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import {
  extractSessionToken,
  parseCookieHeader,
  resolveSessionUser,
  sessionMiddleware,
  requireAuth,
  MAX_SESSION_COOKIE_CHUNKS,
  MAX_SESSION_TOKEN_LENGTH,
  MAX_SESSION_COOKIE_NAMES,
  MAX_LEGACY_SESSION_ACTIVE_X_ID_CODEPOINTS,
  MAX_LEGACY_SESSION_ACTIVE_X_ID_BYTES,
} from "../src/auth/session.ts";
import {
  USERS,
  SESSIONS,
  BASELINE_COOKIES,
  BASELINE_NOW_MS,
} from "../../../src/lib/auth/authBaseline.fixture.mjs";

/**
 * Creates in-memory SQLite database matching the D1 baseline schema for session and user.
 */
function createTestD1() {
  const sqlite = new DatabaseSync(":memory:");

  sqlite.exec(`
    CREATE TABLE "user" (
      id TEXT PRIMARY KEY,
      name TEXT,
      email TEXT,
      image TEXT,
      role TEXT DEFAULT 'user',
      is_banned INTEGER DEFAULT 0,
      discord_id TEXT,
      active_x_user_id TEXT
    );

    CREATE TABLE "session" (
      "sessionToken" TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      expires INTEGER NOT NULL
    );
  `);

  // Insert users from shared baseline fixtures
  for (const user of Object.values(USERS)) {
    sqlite
      .prepare(
        `INSERT INTO "user" (id, name, email, image, role, is_banned, discord_id, active_x_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        user.id,
        user.name,
        user.email,
        user.image ?? null,
        user.role,
        user.is_banned,
        user.discord_id,
        user.active_x_user_id,
      );
  }

  // Insert sessions from shared baseline fixtures
  for (const session of Object.values(SESSIONS)) {
    if (typeof session === "string") continue;
    sqlite
      .prepare(`INSERT INTO "session" ("sessionToken", "userId", expires) VALUES (?, ?, ?)`)
      .run(session.sessionToken, session.userId, session.expiresMs);
  }

  let queryCount = 0;

  const d1 = {
    prepare(query) {
      return {
        bind(...params) {
          return {
            first: async () => {
              queryCount++;
              const stmt = sqlite.prepare(query);
              return stmt.get(...params) ?? null;
            },
            all: async () => {
              queryCount++;
              const stmt = sqlite.prepare(query);
              return { results: stmt.all(...params) };
            },
          };
        },
      };
    },
    getQueryCount: () => queryCount,
    resetQueryCount: () => {
      queryCount = 0;
    },
    setActiveX: (userId, xId) => sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?').run(xId, userId),
    setActiveXTextBytes: (userId, bytes) => sqlite.prepare('UPDATE "user" SET active_x_user_id = CAST(? AS TEXT) WHERE id = ?').run(bytes, userId),
    setBan: (userId, value) => sqlite.prepare('UPDATE "user" SET is_banned = ? WHERE id = ?').run(value, userId),
    setBanTextBytes: (userId, bytes) => sqlite.prepare('UPDATE "user" SET is_banned = CAST(? AS TEXT) WHERE id = ?').run(bytes, userId),
    readBan: (userId) => sqlite.prepare(
      'SELECT is_banned AS value, typeof(is_banned) AS kind, hex(CAST(is_banned AS BLOB)) AS bytes, total_changes() AS changes FROM "user" WHERE id = ?',
    ).get(userId),
    close: () => sqlite.close(),
  };

  return d1;
}

test("Cookie extraction and parsing", async (t) => {
  await t.test("parses cookies with various formats and whitespace, keeping quotes like Auth.js", () => {
    const parsed = parseCookieHeader(
      '__Secure-authjs.session-token="token-with-quotes"; theme=dark; authjs.session-token=dev-token',
    );
    assert.equal(parsed["__Secure-authjs.session-token"], '"token-with-quotes"');
    assert.equal(parsed["theme"], "dark");
    assert.equal(parsed["authjs.session-token"], "dev-token");
  });

  await t.test("https reads only the __Secure- cookie, like Auth.js useSecureCookies", () => {
    const header = "authjs.session-token=dev-token; __Secure-authjs.session-token=secure-token";
    assert.equal(extractSessionToken(header, { secure: true }), "secure-token");
    assert.equal(extractSessionToken("authjs.session-token=tossed", { secure: true }), null);
  });

  await t.test("http reads only the unprefixed cookie", () => {
    const header = "__Secure-authjs.session-token=secure-token; authjs.session-token=dev-token";
    assert.equal(extractSessionToken(header, { secure: false }), "dev-token");
  });

  await t.test("Auth.js v4 cookie names are not read (CURRENT never reads them)", () => {
    assert.equal(extractSessionToken("__Secure-next-auth.session-token=v4", { secure: true }), null);
    assert.equal(extractSessionToken("next-auth.session-token=v4", { secure: false }), null);
  });

  await t.test("first occurrence of a duplicated cookie wins", () => {
    const header = "__Secure-authjs.session-token=FIRST; __Secure-authjs.session-token=SECOND";
    assert.equal(parseCookieHeader(header)["__Secure-authjs.session-token"], "FIRST");
    assert.equal(extractSessionToken(header, { secure: true }), "FIRST");
  });

  await t.test("joins every cookie starting with the session name, by chunk index (Auth.js SessionStore)", () => {
    const name = "__Secure-authjs.session-token";
    assert.equal(extractSessionToken(`${name}=abc; ${name}.1=def`, { secure: true }), "abcdef");
    assert.equal(extractSessionToken(`${name}.1=def; ${name}.0=abc`, { secure: true }), "abcdef");
    assert.equal(extractSessionToken(`${name}.0=abc`, { secure: true }), "abc");
    assert.equal(extractSessionToken(`${name}=abc; ${name}x=zzz`, { secure: true }), "abczzz");
    assert.equal(extractSessionToken(`${name}=; theme=dark`, { secure: true }), null);
  });

  await t.test("a single matching cookie is returned as is, whatever its suffix", () => {
    const name = "__Secure-authjs.session-token";
    assert.equal(extractSessionToken(`theme=dark; ${name}.7=abc; visitor=anon`, { secure: true }), "abc");
    assert.equal(extractSessionToken(`${name}=; ${name}.x=abc`, { secure: true }), "abc");
  });

  await t.test("the session name inside another cookie's value is not a cookie", () => {
    const name = "__Secure-authjs.session-token";
    for (const header of [`a= ${name}=abc`, `a=x ${name}=abc`, `a=\t${name}=abc`, `a=${name}=abc`]) {
      assert.equal(extractSessionToken(header, { secure: true }), null, header);
    }
    assert.equal(extractSessionToken(`a=1; \t ${name}=abc`, { secure: true }), "abc");
  });

  await t.test("chunk count cap: cap-1 and cap chunks join, cap+1 fails closed", () => {
    const name = "__Secure-authjs.session-token";
    // Header lists chunks in reverse index order; chunk k carries the digit k % 10.
    const header = (count) =>
      Array.from({ length: count }, (_, i) => count - 1 - i)
        .map((k) => `${name}.${k}=${k % 10}`)
        .join("; ");
    const joined = (count) => Array.from({ length: count }, (_, k) => k % 10).join("");
    for (const count of [MAX_SESSION_COOKIE_CHUNKS - 1, MAX_SESSION_COOKIE_CHUNKS]) {
      assert.equal(extractSessionToken(header(count), { secure: true }), joined(count), String(count));
    }
    assert.equal(extractSessionToken(header(MAX_SESSION_COOKIE_CHUNKS + 1), { secure: true }), null);
    // Empty chunks are not read by Auth.js and do not count.
    const withEmpty = `${header(MAX_SESSION_COOKIE_CHUNKS)}; ${name}.999=`;
    assert.equal(extractSessionToken(withEmpty, { secure: true }), joined(MAX_SESSION_COOKIE_CHUNKS));
  });

  await t.test("joined token length cap: cap chars are read, cap+1 fails closed", () => {
    const name = "__Secure-authjs.session-token";
    const atCap = "a".repeat(MAX_SESSION_TOKEN_LENGTH);
    assert.equal(extractSessionToken(`${name}=${atCap}`, { secure: true }), atCap);
    assert.equal(extractSessionToken(`${name}=${atCap}b`, { secure: true }), null);
    const half = "a".repeat(MAX_SESSION_TOKEN_LENGTH / 2);
    assert.equal(extractSessionToken(`${name}.0=${half}; ${name}.1=${half}`, { secure: true }), half + half);
    assert.equal(extractSessionToken(`${name}.0=${half}; ${name}.1=${half}b`, { secure: true }), null);
  });

  await t.test("URI decoding is bounded by the remaining joined-token budget without changing Auth.js parity", () => {
    const cap = MAX_SESSION_TOKEN_LENGTH;
    for (const secure of [true, false]) {
      const name = secure ? "__Secure-authjs.session-token" : "authjs.session-token";
      for (const unit of ["a", "é", "あ", "🚀", "\u0000", "%", " ", "\t"]) {
        for (const size of [cap - 1, cap, cap + 1]) {
          const value = unit.repeat(Math.floor(size / unit.length)) + "a".repeat(size % unit.length);
          const encoded = encodeURIComponent(value);
          const header = name + "=" + encoded;
          assert.equal(parseCookieHeader(header)[name], value);
          assert.equal(extractSessionToken(header, { secure }), size <= cap ? value : null);
        }
      }
      // Percent encoding can legitimately shrink nine raw units to one.
      const bmp = "%E3%81%82";
      const half = cap / 2;
      assert.equal(extractSessionToken(name + ".1=" + bmp.repeat(half) + "; " + name + ".0=" + "a".repeat(half), { secure }), "a".repeat(half) + "あ".repeat(half));
      assert.equal(extractSessionToken(name + ".0=" + "a".repeat(half) + "; " + name + ".1=" + bmp.repeat(half + 1), { secure }), null);
      assert.equal(extractSessionToken(name + ".0=" + "a".repeat(cap) + "; " + name + ".1= \t", { secure }), "a".repeat(cap));
      for (const raw of ["%GG", "%E3%81", "%ED%A0%80", "%41%GG", "%", "%00%GG"]) {
        assert.equal(extractSessionToken(name + "=" + raw, { secure }), raw);
      }
      // Do not decode rejected large values or any duplicate-cookie value.
      const decode = globalThis.decodeURIComponent;
      const decodedLengths = [];
      globalThis.decodeURIComponent = (value) => { decodedLengths.push(value.length); return decode(value); };
      try {
        const oversized = "%41".repeat(40000);
        assert.equal(extractSessionToken(name + "=" + oversized, { secure }), null);
        assert.deepEqual(decodedLengths, []);
        assert.equal(extractSessionToken(name + ".0=%61; " + name + ".0=" + oversized + "; " + name + ".1=%62", { secure }), "ab");
        assert.deepEqual(decodedLengths, [3, 3]);
        assert.equal(extractSessionToken(name + ".0=" + "a".repeat(cap - 1) + "; " + name + ".1=" + bmp, { secure }), "a".repeat(cap - 1) + "あ");
        assert.equal(decodedLengths.at(-1), 9);
        assert.equal(extractSessionToken(name + ".0=" + "a".repeat(cap - 1) + "; " + name + ".1=" + bmp + "%61", { secure }), null);
        assert.equal(decodedLengths.at(-1), 9);
      } finally {
        globalThis.decodeURIComponent = decode;
      }
      // Preserve parseInt suffix semantics, including NaN and a final dot,
      // without splitting a potentially header-sized dotted name.
      const dotted = name + ".".repeat(60000);
      assert.equal(extractSessionToken(dotted + "2=c; " + name + ".0=a; " + name + ".1=b", { secure }), "abc");
      assert.equal(extractSessionToken(dotted + "=a; " + name + ".1=b", { secure }), "ab");
    }
  });

  await t.test("a 32KB header of ~900 shuffled chunks fails closed", () => {
    const name = "__Secure-authjs.session-token";
    const count = 900;
    // 7919 is coprime with 900, so this visits every index once, out of order.
    const header = Array.from({ length: count }, (_, i) => `${name}.${(i * 7919) % count}=xx`).join("; ");
    assert.ok(header.length >= 32 * 1024, String(header.length));
    assert.equal(extractSessionToken(header, { secure: true }), null);
  });

  await t.test("session-prefixed name cap counts empty and repeated names, and fails closed above it", () => {
    const name = "__Secure-authjs.session-token";
    const empties = (count) => Array.from({ length: count }, (_, i) => `${name}.${i + 1}=`).join("; ");
    const atCap = `${empties(MAX_SESSION_COOKIE_NAMES - 1)}; ${name}=abc`;
    assert.equal(extractSessionToken(atCap, { secure: true }), "abc");
    assert.equal(extractSessionToken(`${empties(MAX_SESSION_COOKIE_NAMES)}; ${name}=abc`, { secure: true }), null);
    const repeated = Array.from({ length: MAX_SESSION_COOKIE_NAMES + 1 }, () => `${name}=abc`).join("; ");
    assert.equal(extractSessionToken(repeated, { secure: true }), null);
  });

  await t.test("a 128KB header (Cloudflare's request header limit) stays within the S4 2ms budget", () => {
    const name = "__Secure-authjs.session-token";
    const token = "t".repeat(36);
    const junk = (count) => Array.from({ length: count }, (_, i) => `c${i}=v`).join("; ");
    const cases = [
      [junk(12000), null],
      [`${junk(11000)}; ${name}=${token}`, token],
      [`${name}=${"a".repeat(MAX_SESSION_TOKEN_LENGTH)}; ${junk(11000)}`, "a".repeat(MAX_SESSION_TOKEN_LENGTH)],
      [Array.from({ length: 3400 }, (_, i) => `${name}.${(i * 7919) % 3400}=xx`).join("; "), null],
      // Empty and repeated chunks are skipped by Auth.js but still matched by name.
      [Array.from({ length: 3500 }, (_, i) => `${name}.${i}=`).join("; "), null],
      [Array.from({ length: 3500 }, () => `${name}=${token}`).join("; "), null],
      // Prefixed segments without `=` are skipped in one jump, not rescanned per match.
      [`${Array.from({ length: 4500 }, () => name).join("; ")}; a=b`, null],
      // The prefix inside values, and after another name, is not a session cookie name.
      [Array.from({ length: 4500 }, (_, i) => `c${i}=${name}`).join("; "), null],
      [Array.from({ length: 4500 }, () => `x${name}=${token}`).join("; "), null],
      // Long space and tab runs around the name and value are trimmed like Auth.js.
      [`${" \t".repeat(32 * 1024)}${name}${" ".repeat(16 * 1024)}=${" ".repeat(16 * 1024)}${token}\t`, token],
    ];
    for (const [header, expected] of cases) {
      assert.ok(header.length >= 64 * 1024, String(header.length));
      assert.equal(extractSessionToken(header, { secure: true }), expected);
      // Best of 20, as in scripts/migration-gateway.test.mjs: the max of a wall clock is GC and
      // parallel-runner noise here. This pins the per-header cost (the full parse cost 4-6ms).
      let best = Infinity;
      for (let r = 0; r < 20; r++) {
        const start = performance.now();
        extractSessionToken(header, { secure: true });
        best = Math.min(best, performance.now() - start);
      }
      assert.ok(best < 2, `${header.length} bytes took ${best.toFixed(3)}ms`);
    }
  });

  await t.test("prototype keys are ordinary cookie names", () => {
    const parsed = parseCookieHeader("__proto__=x; constructor=y");
    assert.equal(parsed["__proto__"], "x");
    assert.equal(parsed["constructor"], "y");
  });

  await t.test("returns null for empty or missing cookie header", () => {
    for (const header of [null, undefined, "", "theme=dark; visitor=anon"]) {
      assert.equal(extractSessionToken(header, { secure: true }), null);
    }
  });
});

test("T01: valid Next session cookie resolves to the same user", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());

  const user = await resolveSessionUser(d1, SESSIONS.valid.sessionToken, {
    now: BASELINE_NOW_MS,
  });

  assert.ok(user, "valid session must resolve a user");
  assert.equal(user.id, USERS.valid.id);
  assert.equal(user.name, USERS.valid.name);
  assert.equal(user.email, USERS.valid.email);
  assert.equal(user.role, "user");
  assert.equal(user.is_banned, 0);
  assert.equal(user.active_x_user_id, USERS.valid.active_x_user_id);
});

test("SEC-713: legacy Active X storage and decoded identity are bounded, without changing normal sessions", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());

  const token = SESSIONS.valid.sessionToken;
  const opts = { now: BASELINE_NOW_MS };
  const bound = MAX_LEGACY_SESSION_ACTIVE_X_ID_CODEPOINTS;
  const byteBound = MAX_LEGACY_SESSION_ACTIVE_X_ID_BYTES;
  assert.equal(bound, 128);
  assert.equal(byteBound, 512, "128 four-byte Unicode codepoints must remain allowed");
  const projected = [];
  const inspectingD1 = {
    prepare(sql) {
      const prepared = d1.prepare(sql);
      return {
        bind(...args) {
          const statement = prepared.bind(...args);
          return {
            async first() {
              const row = await statement.first();
              projected.push(row);
              return row;
            },
          };
        },
      };
    },
  };

  // Preserve CURRENT's valid selected identity, including legacy Unicode
  // values that may be longer than 128 UTF-8 bytes but <=128 codepoints.
  d1.resetQueryCount();
  const normal = await resolveSessionUser(inspectingD1, token, opts);
  assert.equal(normal?.active_x_user_id, USERS.valid.active_x_user_id);
  assert.equal(projected.at(-1).user_active_x_id_invalid, 0);
  assert.equal(d1.getQueryCount(), 1);

  const edge = "x".repeat(bound);
  d1.setActiveX(USERS.valid.id, edge);
  d1.resetQueryCount();
  const atBoundary = await resolveSessionUser(inspectingD1, token, opts);
  assert.equal(atBoundary?.active_x_user_id, edge, "legacy IDs at the cap preserve their value");
  assert.equal(projected.at(-1).user_active_x_id_invalid, 0);
  assert.equal(d1.getQueryCount(), 1);

  // Validate CURRENT's full Unicode boundary against real D1 SQLite rows.
  // 128 Japanese codepoints use 384 UTF-8 bytes; 128 emoji use exactly 512.
  for (const [label, accepted] of [
    ["43 Japanese (129 bytes)", "あ".repeat(43)],
    ["128 Japanese (384 bytes)", "あ".repeat(bound)],
    ["128 emoji (512 bytes)", "🌀".repeat(bound)],
    ["128 valid replacement characters (384 bytes)", "\uFFFD".repeat(bound)],
    ["unchanged legacy spelling", "@" + "C".repeat(bound - 1)],
    ["empty persisted selection", ""],
  ]) {
    assert.ok(Array.from(accepted).length <= bound, label);
    assert.ok(Buffer.byteLength(accepted, "utf8") <= byteBound, label);
    d1.setActiveX(USERS.valid.id, accepted);
    projected.length = 0;
    d1.resetQueryCount();
    const valid = await resolveSessionUser(inspectingD1, token, opts);
    assert.equal(valid?.active_x_user_id, accepted, label + " survives session resolution");
    assert.equal(projected.at(-1).user_active_x_id_invalid, 0, label);
    assert.equal(d1.getQueryCount(), 1, label);
  }

  // SQLite length(TEXT) can count one malformed UTF-8 sequence while D1
  // decodes several replacement characters. The decoded identity must also
  // meet the limit, without rejecting genuine U+FFFD or rewriting spelling.
  for (const [label, hex, decodedCodepoints] of [
    ["surrogate sequence", "eda080".repeat(43), 129],
    ["overlong sequence", "c080".repeat(65), 130],
    ["out-of-range sequence", "f4908080".repeat(128), 512],
  ]) {
    d1.setActiveXTextBytes(USERS.valid.id, Buffer.from(hex, "hex"));
    projected.length = 0;
    d1.resetQueryCount();
    await assert.rejects(
      () => resolveSessionUser(inspectingD1, token, opts),
      (error) => error.name === "SessionUnavailableError" && error.code === "database_unavailable",
      label + " must not grant a session with an oversized decoded identity",
    );
    assert.equal(d1.getQueryCount(), 1, label);
    assert.equal(projected.length, 1, label);
    const row = projected[0];
    assert.equal(row.user_active_x_id_invalid, 0, label + " passes the SQL storage bounds");
    assert.equal(Array.from(row.user_active_x_user_id).length, decodedCodepoints, label);
    assert.ok(decodedCodepoints > bound, label);
    assert.ok(Buffer.from(hex, "hex").length <= byteBound, label);
  }

  // length(TEXT) counts Unicode codepoints but stops at the first embedded
  // NUL; the independent NUL/type and CAST(... AS BLOB) checks remain mandatory.
  for (const oversized of [
    "x".repeat(bound + 1), "あ".repeat(bound + 1), "🌀".repeat(bound + 1),
    "\0" + "x".repeat(180_000), "x".repeat(180_000),
  ]) {
    d1.setActiveX(USERS.valid.id, oversized);
    projected.length = 0;
    d1.resetQueryCount();
    await assert.rejects(
      () => resolveSessionUser(inspectingD1, token, opts),
      (error) => error.name === "SessionUnavailableError" && error.code === "database_unavailable",
      "an invalid selected X must never become a successful session with null/other Active X",
    );
    assert.equal(d1.getQueryCount(), 1, "no extra D1 lookup to validate selected X");
    assert.equal(projected.length, 1);
    const row = projected[0];
    assert.equal(row.user_active_x_id_invalid, 1);
    assert.equal(row.user_active_x_user_id, null, "D1 must remove the giant field before transport");
    assert.ok(Buffer.byteLength(JSON.stringify(row)) < 2048,
      "actual SQLite projection must stay small even for the 180K legacy row");
  }

  // SQLite permits BLOB values inside a TEXT-affinity column. A small BLOB
  // passes a byte-length-only check, but must never become SessionUser's
  // declared string Active X identity. Embedded NUL is likewise not a valid
  // X identifier even when its byte length is below the legacy cap.
  for (const invalidTypedValue of [
    new Uint8Array([0x00, 0xff, 0x41]),
    new Uint8Array([0x78, 0x2d, 0x31]),
    "\0x-short",
  ]) {
    d1.setActiveX(USERS.valid.id, invalidTypedValue);
    projected.length = 0;
    d1.resetQueryCount();
    await assert.rejects(
      () => resolveSessionUser(inspectingD1, token, opts),
      (error) => error.name === "SessionUnavailableError" && error.code === "database_unavailable",
    );
    assert.equal(d1.getQueryCount(), 1);
    assert.equal(projected.length, 1);
    assert.equal(projected[0].user_active_x_id_invalid, 1);
    assert.equal(projected[0].user_active_x_user_id, null,
      "invalid storage types and NUL-terminated text must be rejected by the SQL projection");
  }

  const utf8WithinByteLimit = "あ".repeat(42); // 126 bytes
  d1.setActiveX(USERS.valid.id, utf8WithinByteLimit);
  d1.resetQueryCount();
  const unicodeAtBoundary = await resolveSessionUser(inspectingD1, token, opts);
  assert.equal(unicodeAtBoundary?.active_x_user_id, utf8WithinByteLimit);
  assert.equal(projected.at(-1).user_active_x_id_invalid, 0);
  assert.equal(d1.getQueryCount(), 1);

  d1.setActiveX(USERS.valid.id, null);
  d1.resetQueryCount();
  const noSelection = await resolveSessionUser(inspectingD1, token, opts);
  assert.equal(noSelection?.active_x_user_id, null, "a genuinely null Active X stays null");
  assert.equal(projected.at(-1).user_active_x_id_invalid, 0);
  assert.equal(d1.getQueryCount(), 1);
});

test("SEC-713: malformed projected Active X receipts fail closed after session expiry", async (t) => {
  const db = createTestD1();
  t.after(() => db.close());
  const validToken = SESSIONS.valid.sessionToken;
  const expiredToken = SESSIONS.expired.sessionToken;
  const opts = { now: BASELINE_NOW_MS };
  const poison = "SYNTHETIC_PRIVATE_ACTIVE_X_RECEIPT";
  const invalid = [
    ["flag missing", undefined, "x"],
    ["flag null", null, null],
    ["flag string zero", "0", null],
    ["flag string one", "1", null],
    ["flag boolean", true, null],
    ["flag false", false, "x"],
    ["flag other", 2, "x"],
    ["flag one and text", 1, "x"],
    ["flag one and null", 1, null],
    ["value missing", 0, undefined],
    ["value array", 0, ["x"]],
    ["value bytes", 0, new Uint8Array([120])],
    ["value number", 0, 0],
    ["value object", 0, { [Symbol.iterator]() { throw Error(poison); } }],
    ["embedded NUL", 0, "x\0" + poison],
    ["unpaired surrogate", 0, "\ud800"],
    ["unpaired low surrogate", 0, "\udc00"],
    ["excess decoded codepoints", 0, "🙂".repeat(129)],
  ];
  const valid = [null, "", "x", "@Legacy", "\ufeffx",
    "\ufffd".repeat(128), "あ".repeat(128), "🙂".repeat(128)];
  let projection = {};
  const adapter = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return { bind(...params) {
        const bound = stmt.bind(...params);
        return { async first() {
          const row = await bound.first();
          if (row == null) return row;
          return { ...row, ...projection };
        } };
      } };
    },
  };
  const logs = [];
  const savedError = console.error;
  console.error = (...args) => logs.push(args);
  try {
    // Explicit undefined and absent fields are equivalent failures at this
    // boundary; neither is SQL NULL with numeric marker 0.
    for (const [label, marker, value] of invalid) {
      projection = { user_active_x_id_invalid: marker, user_active_x_user_id: value };
      db.resetQueryCount(); logs.length = 0;
      await assert.rejects(() => resolveSessionUser(adapter, validToken, opts), error => {
        assert.equal(error.name, "SessionUnavailableError", label);
        assert.equal(error.code, "database_unavailable", label);
        assert.equal(error.cause, undefined, label);
        assert.doesNotMatch(String(error.stack), new RegExp(poison), label);
        return true;
      });
      assert.equal(db.getQueryCount(), 1, label);
      assert.deepEqual(logs, [["[auth:session] INVALID_ACTIVE_X_ID_VALUE"]], label);
      // Expired sessions remain anonymous, even if the selected X receipt
      // is invalid. The old lookup/expiry precedence is unchanged.
      logs.length = 0; db.resetQueryCount();
      assert.equal(await resolveSessionUser(adapter, expiredToken, opts), null, label);
      assert.equal(db.getQueryCount(), 1, label);
      assert.deepEqual(logs, [], label);
    }
    for (const value of valid) {
      projection = { user_active_x_id_invalid: 0, user_active_x_user_id: value };
      logs.length = 0; db.resetQueryCount();
      const user = await resolveSessionUser(adapter, validToken, opts);
      assert.equal(user?.active_x_user_id, value);
      assert.equal(db.getQueryCount(), 1);
      assert.deepEqual(logs, []);
    }

    // Check the real middleware/guard mapping, not just the resolver throw.
    projection = { user_active_x_id_invalid: undefined, user_active_x_user_id: null };
    let grants = 0;
    const app = new Hono();
    app.use("*", sessionMiddleware({ now: () => BASELINE_NOW_MS }));
    app.get("/api/me", requireAuth(), c => { grants++; return c.json({ ok: true }); });
    const request = token => app.request("https://flamenode.net/api/me", {
      headers: { Cookie: BASELINE_COOKIES.sessionToken.name + "=" + token },
    }, { DB: adapter });
    db.resetQueryCount(); logs.length = 0;
    const denied = await request(validToken);
    assert.equal(denied.status, 503);
    assert.equal(denied.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await denied.json(), { error: "database_unavailable" });
    assert.equal(grants, 0);
    assert.equal(db.getQueryCount(), 1);
    assert.deepEqual(logs, [["[auth:session] INVALID_ACTIVE_X_ID_VALUE"]]);
  } finally {
    console.error = savedError;
  }
});

test("SEC-713: invalid persisted Active X is logged with a fixed code, not as a D1 outage or secret", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());
  const malformedId = "x".repeat(180_000) + "SENSITIVE_SUFFIX";
  d1.setActiveX(USERS.valid.id, malformedId);

  const originalConsoleError = console.error;
  const messages = [];
  console.error = (...args) => { messages.push(args.join(" ")); };
  try {
    await assert.rejects(
      () => resolveSessionUser(d1, SESSIONS.valid.sessionToken, { now: BASELINE_NOW_MS }),
      (error) => error.name === "SessionUnavailableError" && error.code === "database_unavailable",
    );
  } finally {
    console.error = originalConsoleError;
  }

  assert.deepEqual(messages, ["[auth:session] INVALID_ACTIVE_X_ID_VALUE"],
    "distinguish malformed persisted identity from a genuine D1 lookup failure");
  assert.ok(!messages.join(" ").includes("SENSITIVE_SUFFIX"));
  assert.ok(!messages.join(" ").includes(malformedId));
});

test("SEC-713: corrupt Active X causes private 503, not anonymous 401 or an authorization grant", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());
  d1.setActiveX(USERS.valid.id, "x".repeat(180_000));
  d1.resetQueryCount();

  const values = new Map();
  const headers = new Map();
  const context = {
    req: {
      url: "https://flamenode.net/api/me",
      header(name) {
        return name.toLowerCase() === "cookie"
          ? `${BASELINE_COOKIES.sessionToken.name}=${SESSIONS.valid.sessionToken}`
          : undefined;
      },
    },
    env: { DB: d1 },
    set: (key, val) => values.set(key, val),
    get: (key) => values.get(key),
    header: (key, val) => headers.set(key.toLowerCase(), val),
    json: (body, status) => ({ body, status }),
  };
  await sessionMiddleware({ now: () => BASELINE_NOW_MS })(context, async () => {});
  assert.equal(values.get("sessionState"), "unavailable");
  assert.equal(values.get("sessionInvalidActiveXId"), true);
  assert.equal(values.get("user"), null);
  assert.equal(values.get("session"), null);
  assert.equal(d1.getQueryCount(), 1, "middleware must use the existing single session read");
  let reached = false;
  const denied = await requireAuth()(context, async () => { reached = true; });
  assert.equal(reached, false);
  assert.equal(denied.status, 503);
  assert.equal(denied.body.error, "database_unavailable");
  assert.equal(headers.get("cache-control"), "private, no-store");
});

test("SEC-713: throwing diagnostics cannot replace mounted private authentication responses", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());
  const app = new Hono();
  let grants = 0;
  let state;
  app.use("*", sessionMiddleware({ now: () => BASELINE_NOW_MS }));
  app.use("*", async (c, next) => {
    state = { sessionState: c.get("sessionState"), invalidActiveXId: c.get("sessionInvalidActiveXId"), user: c.get("user"), session: c.get("session") };
    await next();
  });
  app.get("/api/me", requireAuth(), (c) => {
    grants++;
    return c.json({ id: c.get("user").id });
  });

  // Provider rejection may itself be a hostile proxy: never inspect it.
  const hostile = new Proxy(new Error("SENSITIVE_PROVIDER_VALUE"), {
    get() { throw new Error("provider property inspected"); },
    getPrototypeOf() { throw new Error("provider prototype inspected"); },
  });
  let failedReads = 0;
  let bindingReads = 0;
  const failingDb = {
    prepare() {
      return {
        bind() {
          return {
            async first() {
              failedReads++;
              throw hostile;
            },
          };
        },
      };
    },
  };
  const brokenBinding = {
    get DB() {
      bindingReads++;
      throw hostile;
    },
  };

  const logs = [];
  const originalConsoleError = console.error;
  console.error = (...args) => {
    logs.push(args);
    throw new Error("diagnostic sink unavailable");
  };
  const request = (token, env) =>
    app.request("https://flamenode.net/api/me", {
      headers: { Cookie: `${BASELINE_COOKIES.sessionToken.name}=${token}` },
    }, env);

  try {
    for (const [label, env, code, expectedReads, prepare] of [
      ["invalid identity", { DB: d1 }, "INVALID_ACTIVE_X_ID_VALUE", 1,
        () => d1.setActiveX(USERS.valid.id, "x".repeat(129))],
      ["oversized decoded identity", { DB: d1 }, "INVALID_ACTIVE_X_ID_VALUE", 1,
        () => d1.setActiveXTextBytes(USERS.valid.id, Buffer.from("eda080".repeat(43), "hex"))],
      ["rejected lookup", { DB: failingDb }, "D1_LOOKUP_FAILED", 0],
      ["missing binding", {}, "D1_BINDING_MISSING", 0],
      ["throwing binding", brokenBinding, "D1_BINDING_FAILED", 0],
    ]) {
      prepare?.();
      logs.length = 0;
      d1.resetQueryCount();
      const response = await request(SESSIONS.valid.sessionToken, env);
      assert.equal(response.status, 503, label);
      assert.equal(response.headers.get("cache-control"), "private, no-store", label);
      assert.deepEqual(await response.json(), { error: "database_unavailable" }, label);
      assert.deepEqual(state, { sessionState: "unavailable", invalidActiveXId: code === "INVALID_ACTIVE_X_ID_VALUE", user: null, session: null }, label);
      assert.equal(grants, 0, label);
      assert.equal(d1.getQueryCount(), expectedReads, label);
      assert.deepEqual(logs, [[`[auth:session] ${code}`]], label);
    }
    assert.equal(failedReads, 1);
    assert.equal(bindingReads, 1);

    logs.length = 0;
    d1.setActiveX(USERS.valid.id, USERS.valid.active_x_user_id);
    d1.resetQueryCount();
    const valid = await request(SESSIONS.valid.sessionToken, { DB: d1 });
    assert.equal(valid.status, 200);
    assert.deepEqual(await valid.json(), { id: USERS.valid.id });
    assert.equal(state.sessionState, "user");
    assert.equal(state.invalidActiveXId, false);
    assert.equal(grants, 1);
    assert.equal(d1.getQueryCount(), 1);

    d1.resetQueryCount();
    const expired = await request(SESSIONS.expired.sessionToken, { DB: d1 });
    assert.equal(expired.status, 401);
    assert.equal(expired.headers.get("cache-control"), "private, no-store");
    assert.equal(state.sessionState, "none");
    assert.equal(state.invalidActiveXId, false);
    assert.equal(grants, 1);
    assert.equal(d1.getQueryCount(), 1);
    assert.deepEqual(logs, []);
  } finally {
    console.error = originalConsoleError;
  }
});

test("T02: expired session resolves to null (unauthenticated)", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());

  const user = await resolveSessionUser(d1, SESSIONS.expired.sessionToken, {
    now: BASELINE_NOW_MS,
  });

  assert.equal(user, null, "expired session must return null");
});

test("T02: deleted / non-existent session token resolves to null", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());

  const user = await resolveSessionUser(d1, SESSIONS.deletedToken, {
    now: BASELINE_NOW_MS,
  });

  assert.equal(user, null, "deleted/unknown session token must return null");
});

test("T03: banned user is resolved with is_banned=1 and rejected by requireAuth", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());

  const user = await resolveSessionUser(d1, SESSIONS.banned.sessionToken, {
    now: BASELINE_NOW_MS,
  });

  assert.ok(user, "banned session must still resolve user object");
  assert.equal(user.id, USERS.banned.id);
  assert.equal(user.is_banned, 1);

  // Test requireAuth guard rejection for banned user
  let nextCalled = false;
  const mockContext = {
    get: (key) => (key === "user" ? user : null),
    json: (body, status) => ({ body, status }),
  };

  const guard = requireAuth();
  const response = await guard(mockContext, async () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false, "banned user must not proceed to next handler");
  assert.equal(response.status, 403, "banned user must receive 403 Forbidden");
  assert.equal(response.body.error, "Forbidden");
});


test("SEC-713: local Workerd D1 BAN and role transport parity after compact BAN projection adoption", { timeout:120_000 }, async () => {
  const fs=await import("node:fs");
  const path=await import("node:path");
  const net=await import("node:net");
  const {fileURLToPath}=await import("node:url");
  const {spawn,spawnSync}=await import("node:child_process");
  const root=fileURLToPath(new URL("../../../",import.meta.url));
  const wrangler=path.join(root,"node_modules","wrangler","bin","wrangler.js");
  assert.ok(fs.existsSync(wrangler),"wrangler CLI missing from root node_modules");
  async function freePort() {
    const server=net.createServer();
    await new Promise((resolve,reject)=>{
      server.once("error",reject);
      server.listen(0,"127.0.0.1",resolve);
    });
    const port=server.address().port;
    await new Promise(resolve=>server.close(resolve));
    return port;
  }
  const dir=fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)),".sec713-ban-d1-"));
  let child;
  try {
    // Disposable loopback Worker, reduced session schema, no remote bindings.
    fs.writeFileSync(path.join(dir,"probe.mjs"),String.raw`import { Hono } from "hono";
import { sessionMiddleware, requireAuth } from "../../src/auth/session.ts";

const cases = [
  ["zero", "0", 0], ["one", "1", 1], ["null", "NULL", 0],
  ["numeric text", "'1'", 1], ["fraction", "1.5", 0], ["negative", "-1", 0],
  ["near one", "1.0000000000000002", 0],
  ["safe integer max", "9007199254740991", 0],
  ["unsafe integer", "9007199254740992", 0],
  ["int64 max", "9223372036854775807", 0],
  ["int64 min", "-9223372036854775808", 0],
  ["positive infinity", "1e999", 0], ["negative infinity", "-1e999", 0],
  ["raw NUL TEXT", "CAST(X'31007461696C' AS TEXT)", 0],
  ["malformed UTF8 TEXT", "CAST(X'FF80' AS TEXT)", 0],
  ["BLOB", "X'31'", 0],
  ["large TEXT", "replace(hex(zeroblob(90000)), '0','x')", 0],
  ["large BLOB", "zeroblob(180000)", 0],
];
const roleCases = [
  ["admin", "'admin'", "admin"], ["moderator", "'moderator'", "moderator"],
  ["user", "'user'", "user"], ["null", "NULL", "user"],
  ["upper", "'ADMIN'", "user"], ["space", "'admin '", "user"],
  ["empty", "''", "user"], ["BOM", "char(65279)||'admin'", null],
  ["BOM moderator", "char(65279)||'moderator'", null],
  ["BOM admin NUL", "char(65279)||'admin'||char(0)", null],
  ["BOM moderator NUL tail", "char(65279)||'moderator'||char(0)||'tail'", null],
  ["BOM admin NUL huge", "char(65279)||'admin'||char(0)||replace(hex(zeroblob(90000)),'0','x')", null],
  ["double BOM admin", "char(65279)||char(65279)||'admin'", null],
  ["double BOM moderator NUL", "char(65279)||char(65279)||'moderator'||char(0)", null],
  ["admin NUL", "'admin'||char(0)", null],
  ["moderator NUL tail", "'moderator'||char(0)||'tail'", null],
  ["admin NUL huge", "'admin'||char(0)||replace(hex(zeroblob(90000)),'0','x')", null],
  ["leading NUL", "char(0)||'admin'", "user"],
  ["malformed", "CAST(X'61646D696EFF80' AS TEXT)", "user"],
  ["BLOB admin", "X'61646D696E'", "user"],
  ["BLOB moderator", "X'6D6F64657261746F72'", "user"],
  ["large text", "replace(hex(zeroblob(90000)),'0','x')", "user"],
  ["large blob", "zeroblob(180000)", "user"],
  ["number", "1", "user"],
];
const rawRole = 'u."role" AS user_role,';
// Preserve exact roles and the BOM/NUL boundary without retaining a large
// suffix. The diagnostic must observe provider decoding, not strip a BOM or
// derive authority from a raw prefix. The unchanged resolver still compares
// the decoded value to "admin" or "moderator" exactly.
const compactRole = [
  'CASE WHEN typeof(u."role") = \'text\' AND CAST(u."role" AS BLOB) IN (CAST(\'admin\' AS BLOB),CAST(\'moderator\' AS BLOB)) THEN u."role"',
  'WHEN typeof(u."role") = \'text\' AND substr(CAST(u."role" AS BLOB),1,6)=CAST(\'admin\'||char(0) AS BLOB) THEN \'admin\'||char(0)',
  'WHEN typeof(u."role") = \'text\' AND substr(CAST(u."role" AS BLOB),1,10)=CAST(\'moderator\'||char(0) AS BLOB) THEN \'moderator\'||char(0)',
  'WHEN typeof(u."role") = \'text\' AND CAST(u."role" AS BLOB) IN (CAST(char(65279)||\'admin\' AS BLOB),CAST(char(65279)||\'moderator\' AS BLOB)) THEN u."role"',
  'WHEN typeof(u."role") = \'text\' AND substr(CAST(u."role" AS BLOB),1,9)=CAST(char(65279)||\'admin\'||char(0) AS BLOB) THEN char(65279)||\'admin\'||char(0)',
  'WHEN typeof(u."role") = \'text\' AND substr(CAST(u."role" AS BLOB),1,13)=CAST(char(65279)||\'moderator\'||char(0) AS BLOB) THEN char(65279)||\'moderator\'||char(0)',
  'ELSE \'user\' END AS user_role,',
].join(" ");
const raw = 'u."is_banned" AS user_is_banned,';
const compact = 'CASE WHEN typeof(u."is_banned") IN (\'integer\',\'real\') AND u."is_banned" = 1 THEN 1 ELSE 0 END AS user_is_banned,';
async function run(db, sql) {
  const result = await db.prepare(sql).run();
  if (!result.success) throw new Error("SEC713_FIXTURE_WRITE_FAILED");
}
function describeValue(row) {
  if (row === null) return {kind:"missing"};
  const v = row.user_is_banned;
  return {
    kind:v===null?"null":Array.isArray(v)?"array":typeof v,
    one:v===1, numeric:typeof v==="number"?String(v):null,
    size:typeof v==="string"||Array.isArray(v)?v.length:null,
  };
}
function describeRole(row) {
  if (row === null) return {kind:"missing"};
  const value=row.user_role;
  return {
    kind:value===null?"null":Array.isArray(value)?"array":typeof value,
    role:value==="admin"||value==="moderator"?value:"user",
    size:typeof value==="string"||Array.isArray(value)?value.length:null,
  };
}
async function request(db, token, mode, field="ban") {
  let reads = 0, receipt = null, providerFailed = false, session = null;
  const oldProjection=field==="role"?rawRole:raw;
  // Only the hypothetical SQL projection changes. Both requests execute the
  // existing session middleware/requireAuth and actual D1 .first() transport.
  const observed = {
    prepare(sql) {
      // Match the actual compact BAN expression, including its source line
      // break. Do not normalize the full SQL (string literals are significant).
      const matches = field === "ban"
        ? [...sql.matchAll(/CASE WHEN typeof\(u\."is_banned"\) IN \('integer','real'\)\s+AND u\."is_banned" = 1 THEN 1 ELSE 0 END AS user_is_banned,/g)]
        : [];
      const actualProjection = field === "ban"
        ? (matches.length === 1 ? matches[0][0] : null)
        : (sql.split(compactRole).length === 2 ? compactRole : null);
      if (!/^\s*SELECT\b/i.test(sql) || actualProjection === null) {
        throw new Error("SEC713_UNEXPECTED_QUERY");
      }
      // Compact mode executes the current runtime SQL unchanged; raw mode
      // reconstructs only the legacy projection for comparison.
      const selectedSql = mode === "raw"
        ? sql.replace(actualProjection, oldProjection)
        : sql;
      const statement = db.prepare(selectedSql);
      return {bind(...args) {
        const bound = statement.bind(...args);
        return {async first() {
          reads++;
          let row;
          try { row = await bound.first(); }
          catch (error) { providerFailed=true; throw error; }
          receipt=field==="role"?describeRole(row):describeValue(row);
          return row;
        }};
      }};
    },
  };
  const app = new Hono();
  app.use("*", sessionMiddleware({now:()=>1000}));
  app.use("*", async (c,next) => {
    session={state:c.get("sessionState"),user:c.get("user")};
    await next();
  });
  app.get("/auth", requireAuth(), c=>c.json({user:c.get("user")}));
  const response=await app.request("https://fixture.invalid/auth",{
    headers:{cookie:"__Secure-authjs.session-token="+token},
  },{DB:observed});
  return {reads,receipt,providerFailed,outcome:{
    session,status:response.status,cache:response.headers.get("cache-control"),
    body:await response.json(),
  }};
}
async function probe(db) {
  await run(db,'CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT, email TEXT, image TEXT, role TEXT DEFAULT \'user\', is_banned INTEGER DEFAULT 0, active_x_user_id TEXT)');
  await run(db,'CREATE TABLE "session" ("sessionToken" TEXT PRIMARY KEY,"userId" TEXT NOT NULL REFERENCES "user"(id),expires INTEGER NOT NULL)');
  await run(db,'INSERT INTO "user" VALUES (\'probe\',\'Synthetic\',NULL,NULL,\'user\',0,\'probe_x\')');
  await run(db,'INSERT INTO "session" VALUES (\'valid\',\'probe\',2000),(\'expired\',\'probe\',1000)');
  const stored = () => db.prepare('SELECT typeof(is_banned) AS kind,length(CAST(is_banned AS BLOB)) AS bytes,hex(CAST(is_banned AS BLOB)) AS hex FROM "user" WHERE id=\'probe\'').first();
  const results=[];
  for (const [label,expr,banned] of cases) {
    await run(db,'UPDATE "user" SET is_banned='+expr+' WHERE id=\'probe\'');
    const before=await stored();
    const receipts=[];
    for (const token of ["valid","expired","missing"]) {
      const old=await request(db,token,"raw");
      const proposed=await request(db,token,"compact");
      receipts.push({token,old,proposed,parity:JSON.stringify(old.outcome)===JSON.stringify(proposed.outcome)});
    }
    const after=await stored();
    results.push({label,banned,stored:{kind:before.kind,bytes:before.bytes,hexPrefix:before.hex.slice(0,32)},
      unchanged:before.kind===after.kind&&before.bytes===after.bytes&&before.hex===after.hex,receipts});
  }
  // Reuse this same disposable Worker and tables; isolate role from BAN.
  await run(db,'UPDATE "user" SET is_banned=0 WHERE id=\'probe\'');
  const storedRole=()=>db.prepare('SELECT typeof(role) AS kind,length(CAST(role AS BLOB)) AS bytes,hex(CAST(role AS BLOB)) AS hex FROM "user" WHERE id=\'probe\'').first();
  const roleResults=[];
  for(const [label,expr,expectedRole] of roleCases){
    await run(db,'UPDATE "user" SET role='+expr+' WHERE id=\'probe\'');
    const before=await storedRole();
    const receipts=[];
    for(const token of ["valid","expired","missing"]){
      const old=await request(db,token,"raw","role");
      const proposed=await request(db,token,"compact","role");
      receipts.push({token,old,proposed,parity:JSON.stringify(old.outcome)===JSON.stringify(proposed.outcome)});
    }
    const after=await storedRole();
    roleResults.push({label,expectedRole,stored:{kind:before.kind,bytes:before.bytes,hexPrefix:before.hex===null?null:before.hex.slice(0,32)},
      unchanged:before.kind===after.kind&&before.bytes===after.bytes&&before.hex===after.hex,receipts});
  }
  return {results,roleResults,productionRowsScanned:0};
}
export default {async fetch(request,env) {
  const path=new URL(request.url).pathname;
  if(path==="/health") return new Response("ok");
  if(path!=="/probe") return new Response("not found",{status:404});
  try {return Response.json(await probe(env.DB));}
  catch(error) {return Response.json({error:String(error)},{status:500});}
}};`);
    const config=path.join(dir,"wrangler.toml");
    fs.writeFileSync(config,[
      'name = "flamenode-sec713-ban-d1"',
      'main = "./probe.mjs"',
      'compatibility_date = "2026-07-21"',
      'compatibility_flags = ["nodejs_compat"]',
      'workers_dev = false',
      '',
      '[[d1_databases]]',
      'binding = "DB"',
      'database_name = "sec713-ban-d1"',
      'database_id = "00000000-0000-0000-0000-000000000000"',
      '',
    ].join("\n"));
    const port=await freePort(),inspectorPort=await freePort();
    assert.notEqual(port,inspectorPort);
    const base="http://127.0.0.1:"+port;
    let log="",spawnError;
    child=spawn(process.execPath,[wrangler,"dev","--local","--config",config,
      "--persist-to",path.join(dir,"state"),"--port",String(port),"--ip","127.0.0.1",
      "--inspector-port",String(inspectorPort)],{
      cwd:root,stdio:["ignore","pipe","pipe"],
      env:{...process.env,WRANGLER_SEND_METRICS:"false"},
    });
    child.on("error",error=>{spawnError=error;});
    for(const stream of [child.stdout,child.stderr]) stream.on("data",chunk=>{log=(log+chunk).slice(-4000);});
    const deadline=Date.now()+60_000;
    let ready=false;
    while(Date.now()<deadline&&child.exitCode===null&&!spawnError){
      try {if((await fetch(base+"/health",{signal:AbortSignal.timeout(1000)})).ok){ready=true;break;}} catch {}
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    assert.ok(ready,"local wrangler did not start: "+log);
    const response=await fetch(base+"/probe",{signal:AbortSignal.timeout(45_000)});
    const result=await response.json();
    console.log("SEC713_ACTUAL_LOCAL_D1_BAN_TRANSPORT",JSON.stringify({results:result.results,productionRowsScanned:result.productionRowsScanned}));
    console.log("SEC713_ACTUAL_LOCAL_D1_ROLE_TRANSPORT",JSON.stringify({results:result.roleResults,productionRowsScanned:result.productionRowsScanned}));
    assert.equal(response.status,200,JSON.stringify(result));
    assert.equal(result.productionRowsScanned,0);
    assert.equal(result.results.length,18);
    assert.deepEqual(result.results.map(r=>r.label),[
      "zero","one","null","numeric text","fraction","negative","near one",
      "safe integer max","unsafe integer","int64 max","int64 min","positive infinity","negative infinity",
      "raw NUL TEXT","malformed UTF8 TEXT","BLOB","large TEXT","large BLOB",
    ]);
    for(const row of result.results){
      assert.equal(row.unchanged,true,row.label);
      if(row.label==="large TEXT"||row.label==="large BLOB") assert.equal(row.stored.bytes,180000,row.label);
      if(row.label==="raw NUL TEXT") assert.deepEqual(row.stored,{kind:"text",bytes:6,hexPrefix:"31007461696C"});
      if(row.label==="malformed UTF8 TEXT") assert.deepEqual(row.stored,{kind:"text",bytes:2,hexPrefix:"FF80"});
      if(row.label==="int64 max"||row.label==="int64 min") assert.equal(row.stored.kind,"integer",row.label);
      if(row.label.endsWith("infinity")) assert.equal(row.stored.kind,"real",row.label);
      assert.deepEqual(row.receipts.map(x=>x.token),["valid","expired","missing"]);
      for(const {token,old,proposed,parity} of row.receipts){
        const label=row.label+" / "+token;
        for(const attempt of [old,proposed]){
          assert.equal(attempt.reads,1,label);
          assert.equal(attempt.outcome.cache,"private, no-store",label);
          if(attempt.providerFailed){
            assert.equal(attempt.receipt,null,label);
            assert.deepEqual(attempt.outcome.session,{state:"unavailable",user:null},label);
            assert.equal(attempt.outcome.status,503,label);
            assert.deepEqual(attempt.outcome.body,{error:"database_unavailable"},label);
          }else if(token!=="valid"){
            assert.deepEqual(attempt.outcome.session,{state:"none",user:null},label);
            assert.equal(attempt.outcome.status,401,label);
          }else{
            const banned=attempt.receipt.one?1:0;
            const user={id:"probe",name:"Synthetic",email:null,image:null,role:"user",is_banned:banned,active_x_user_id:"probe_x"};
            assert.deepEqual(attempt.outcome.session,{state:"user",user},label);
            assert.equal(attempt.outcome.status,banned?403:200,label);
            assert.deepEqual(attempt.outcome.body,banned?{error:"Forbidden",message:"User is banned"}:{user},label);
          }
        }
        assert.equal(proposed.providerFailed,false,label);
        if(token==="missing") assert.deepEqual(proposed.receipt,{kind:"missing"},label);
        else {
          assert.equal(proposed.receipt.kind,"number",label);
          assert.equal(proposed.receipt.numeric,String(row.banned),label);
        }
        assert.equal(proposed.outcome.status,token==="valid"?(row.banned?403:200):401,label);
        assert.equal(parity,JSON.stringify(old.outcome)===JSON.stringify(proposed.outcome),label);
        // Every stored shape must preserve the legacy resolver outcome;
        // a provider error or any authorization/status divergence blocks adoption.
        assert.equal(parity,true,label);
      }
    }
    assert.equal(result.roleResults.length,24);
    assert.deepEqual(result.roleResults.map(r=>r.label),[
      "admin","moderator","user","null","upper","space","empty","BOM",
      "BOM moderator","BOM admin NUL","BOM moderator NUL tail","BOM admin NUL huge",
      "double BOM admin","double BOM moderator NUL",
      "admin NUL","moderator NUL tail","admin NUL huge","leading NUL",
      "malformed","BLOB admin","BLOB moderator","large text","large blob","number",
    ]);
    for(const row of result.roleResults){
      assert.equal(row.unchanged,true,row.label);
      if(row.label==="admin NUL huge") assert.equal(row.stored.bytes,180006,row.label);
      if(row.label==="BOM") assert.deepEqual(row.stored,{kind:"text",bytes:8,hexPrefix:"EFBBBF61646D696E"});
      if(row.label==="BOM moderator") assert.deepEqual(row.stored,{kind:"text",bytes:12,hexPrefix:"EFBBBF6D6F64657261746F72"});
      if(row.label==="BOM admin NUL") assert.deepEqual(row.stored,{kind:"text",bytes:9,hexPrefix:"EFBBBF61646D696E00"});
      if(row.label==="BOM moderator NUL tail") assert.deepEqual(row.stored,{kind:"text",bytes:17,hexPrefix:"EFBBBF6D6F64657261746F7200746169"});
      if(row.label==="BOM admin NUL huge") assert.deepEqual(row.stored,{kind:"text",bytes:180009,hexPrefix:"EFBBBF61646D696E0078787878787878"});
      if(row.label==="double BOM admin") assert.deepEqual(row.stored,{kind:"text",bytes:11,hexPrefix:"EFBBBFEFBBBF61646D696E"});
      if(row.label==="double BOM moderator NUL") assert.deepEqual(row.stored,{kind:"text",bytes:16,hexPrefix:"EFBBBFEFBBBF6D6F64657261746F7200"});
      if(row.label==="large text"||row.label==="large blob") assert.equal(row.stored.bytes,180000,row.label);
      if(row.label==="admin NUL") assert.deepEqual(row.stored,{kind:"text",bytes:6,hexPrefix:"61646D696E00"});
      if(row.label==="moderator NUL tail") assert.deepEqual(row.stored,{kind:"text",bytes:14,hexPrefix:"6D6F64657261746F72007461696C"});
      if(row.label==="malformed") assert.deepEqual(row.stored,{kind:"text",bytes:7,hexPrefix:"61646D696EFF80"});
      if(row.label.startsWith("BLOB")) assert.equal(row.stored.kind,"blob",row.label);
      assert.deepEqual(row.receipts.map(x=>x.token),["valid","expired","missing"]);
      for(const {token,old,proposed,parity} of row.receipts){
        const label=row.label+" / "+token;
        for(const attempt of [old,proposed]){
          assert.equal(attempt.reads,1,label);
          assert.equal(attempt.outcome.cache,"private, no-store",label);
          if(attempt.providerFailed){
            assert.equal(attempt.receipt,null,label);
            assert.deepEqual(attempt.outcome.session,{state:"unavailable",user:null},label);
            assert.equal(attempt.outcome.status,503,label);
            assert.deepEqual(attempt.outcome.body,{error:"database_unavailable"},label);
          }else if(token!=="valid"){
            assert.deepEqual(attempt.outcome.session,{state:"none",user:null},label);
            assert.equal(attempt.outcome.status,401,label);
            assert.deepEqual(attempt.outcome.body,{error:"Unauthorized"},label);
          }else{
            const user={id:"probe",name:"Synthetic",email:null,image:null,role:attempt.receipt.role,is_banned:0,active_x_user_id:"probe_x"};
            assert.deepEqual(attempt.outcome.session,{state:"user",user},label);
            assert.equal(attempt.outcome.status,200,label);
            assert.deepEqual(attempt.outcome.body,{user},label);
          }
        }
        assert.equal(proposed.providerFailed,false,label);
        if(token==="missing") assert.deepEqual(proposed.receipt,{kind:"missing"},label);
        else {
          assert.equal(proposed.receipt.kind,"string",label);
          // At most 13 stored UTF-8 bytes, i.e. one BOM, nine ASCII role
          // characters and NUL (11 decoded UTF-16 code units). Preserve the
          // provider's actual decoder outcome rather than hard-code BOM removal.
          assert.ok(proposed.receipt.size<=11,label);
          if(row.expectedRole!==null) assert.equal(proposed.receipt.role,row.expectedRole,label);
        }
        assert.equal(parity,JSON.stringify(old.outcome)===JSON.stringify(proposed.outcome),label);
        assert.equal(parity,true,label);
        // Every stored role shape must preserve the legacy resolver outcome.
      }
    }
  } finally {
    if(child&&child.exitCode===null&&child.pid){
      if(process.platform==="win32") spawnSync("taskkill",["/pid",String(child.pid),"/T","/F"],{stdio:"ignore"});
      else child.kill("SIGTERM");
      await new Promise(resolve=>{
        if(child.exitCode!==null)return resolve();
        const timer=setTimeout(()=>{if(child.exitCode===null)child.kill("SIGKILL");resolve();},2500);
        child.once("exit",()=>{clearTimeout(timer);resolve();});
      });
    }
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:300});
  }
});

test("SEC-713: compact BAN receipt preserves strict numeric-one semantics and session ordering", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());
  const projected = [];
  const inspectingD1 = {
    prepare(sql) {
      const prepared = d1.prepare(sql);
      return {
        bind(...args) {
          const statement = prepared.bind(...args);
          return {
            async first() {
              const row = await statement.first();
              projected.push(row);
              return row;
            },
          };
        },
      };
    },
  };
  const cases = [
    ["zero", 0], ["one", 1], ["two", 2], ["negative", -1],
    ["null", null], ["fraction", 1.5],
    ["numeric text", "1"], ["numeric leading zero", "01"],
    ["numeric exponent", "1e0"], ["numeric padded", " 1 "],
    ["non-numeric text", "true"], ["raw NUL suffix", "1\u0000suffix"],
    ["raw NUL prefix", "\u00001"], ["raw NUL nonnumeric suffix", "x\u0000suffix"],
    ["binary one", Buffer.from([1])],
    ["text-like BLOB", Buffer.from("1")],
    ["large TEXT", "x".repeat(180_000)], ["large BLOB", Buffer.alloc(180_000, 1)],
    ["large numeric padding", "1" + " ".repeat(180_000)],
    ["positive overflow", "1e999"], ["negative overflow", "-1e999"],
    ["non-numeric NaN", "NaN"], ["non-numeric Infinity", "Infinity"],
  ];
  for (const [label, value] of cases) {
    // Bind bytes and cast inside SQLite for the NUL fixtures. Some native
    // string bind implementations truncate at NUL before SQLite sees TEXT.
    if (label === "raw NUL suffix" || label === "raw NUL prefix" || label === "raw NUL nonnumeric suffix") {
      d1.setBanTextBytes(USERS.valid.id, Buffer.from(value, "utf8"));
    } else {
      d1.setBan(USERS.valid.id, value);
    }
    const before = d1.readBan(USERS.valid.id);
    if (label === "raw NUL suffix") {
      // INTEGER affinity may coerce the numeric prefix before NUL to INTEGER
      // on some SQLite builds. Accept only that exact receipt or the original
      // byte-preserved TEXT value; the resolver oracle below uses before.value.
      const exactText = before.kind === "text" && before.bytes === "3100737566666978";
      const affinityInteger = before.kind === "integer" && before.value === 1 && before.bytes === "31";
      assert.ok(exactText || affinityInteger, label + ": expected exact TEXT or INTEGER-affinity receipt");
    } else if (label === "raw NUL prefix") {
      assert.equal(before.kind, "text", label + ": preserved TEXT storage");
      assert.equal(before.bytes, "0031", label);
    } else if (label === "raw NUL nonnumeric suffix") {
      assert.equal(before.kind, "text", label + ": preserved TEXT storage");
      assert.equal(before.bytes, "7800737566666978", label);
    }
    // Compare the actual legacy SELECT result, not the bound fixture value:
    // SQLite INTEGER affinity and provider decoding can differ.
    const expected = before.value === 1 ? 1 : 0;
    for (const [session, active] of [
      [SESSIONS.valid.sessionToken, true],
      [SESSIONS.expired.sessionToken, false],
      [SESSIONS.deletedToken, false],
    ]) {
      projected.length = 0;
      d1.resetQueryCount();
      const user = await resolveSessionUser(inspectingD1, session, { now: BASELINE_NOW_MS });
      assert.equal(d1.getQueryCount(), 1, label + " one read");
      assert.equal(projected.length, 1, label + " one receipt");
      if (session === SESSIONS.deletedToken) {
        assert.equal(projected[0], null, label + " missing row");
      } else {
        assert.equal(projected[0].user_is_banned, expected, label + " numeric receipt");
      }
      if (active) {
        assert.equal(user?.id, USERS.valid.id, label);
        assert.equal(user?.is_banned, expected, label + " decision");
        assert.equal(user?.active_x_user_id, USERS.valid.active_x_user_id, label + " identity");
      } else {
        assert.equal(user, null, label + " expired/missing session");
      }
      assert.deepEqual(d1.readBan(USERS.valid.id), before, label + " unchanged storage");
    }
  }
});

test("T04: tampered cookie is rejected with at most 1 D1 query", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());

  d1.resetQueryCount();
  const tamperedToken = "malicious_token_with_'--DROP_TABLE";
  const user = await resolveSessionUser(d1, tamperedToken, {
    now: BASELINE_NOW_MS,
  });

  assert.equal(user, null);
  assert.equal(d1.getQueryCount(), 1, "tampered cookie must require at most 1 query");
});

test("T05: safe logging never leaks sessionToken on database errors", async (t) => {
  const secretToken = "very_sensitive_synthetic_session_token_12345";
  const failingDb = {
    prepare() {
      return {
        bind() {
          return {
            first: async () => {
              throw new Error(`D1 lookup failed for bound token: ${secretToken}`);
            },
          };
        },
      };
    },
  };

  const originalConsoleError = console.error;
  let loggedOutput = "";
  console.error = (...args) => {
    loggedOutput += args.join(" ");
  };

  try {
    // C-1: a D1 failure is "unavailable" (throws), never "no session" (null).
    await assert.rejects(
      () => resolveSessionUser(failingDb, secretToken),
      (error) => error.name === "SessionUnavailableError" && error.code === "database_unavailable" && !String(error.stack).includes(secretToken) && error.cause === undefined,
    );
    assert.ok(
      loggedOutput.includes("D1_LOOKUP_FAILED"),
      "error should be logged",
    );
    assert.ok(
      !loggedOutput.includes(secretToken),
      "SECURITY VIOLATION: sessionToken was logged in error output!",
    );
  } finally {
    console.error = originalConsoleError;
  }
});

test("Hono sessionMiddleware attaches user and session per-request", async (t) => {
  const d1 = createTestD1();
  t.after(() => d1.close());

  const middleware = sessionMiddleware({ now: () => BASELINE_NOW_MS });

  await t.test("authenticates valid request from __Secure- cookie", async () => {
    const contextMap = new Map();
    const mockContext = {
      req: {
        url: "https://flamenode.net/api/me",
        header: (name) =>
          name.toLowerCase() === "cookie"
            ? `${BASELINE_COOKIES.sessionToken.name}=${SESSIONS.valid.sessionToken}`
            : undefined,
      },
      env: { DB: d1 },
      set: (key, val) => contextMap.set(key, val),
    };

    let nextCalled = false;
    await middleware(mockContext, async () => {
      nextCalled = true;
    });

    assert.ok(nextCalled);
    const user = contextMap.get("user");
    const session = contextMap.get("session");
    assert.ok(user);
    assert.equal(user.id, USERS.valid.id);
    assert.deepEqual(session, { user });
  });

  await t.test("handles unauthenticated request gracefully", async () => {
    const contextMap = new Map();
    const mockContext = {
      req: {
        url: "https://flamenode.net/api/me",
        header: () => undefined,
      },
      env: { DB: d1 },
      set: (key, val) => contextMap.set(key, val),
    };

    let nextCalled = false;
    await middleware(mockContext, async () => {
      nextCalled = true;
    });

    assert.ok(nextCalled);
    assert.equal(contextMap.get("user"), null);
    assert.equal(contextMap.get("session"), null);
  });
});

test("requireAuth rejects unauthenticated requests with 401", async () => {
  let nextCalled = false;
  const mockContext = {
    get: (key) => (key === "user" ? null : undefined),
    json: (body, status) => ({ body, status }),
  };

  const guard = requireAuth();
  const response = await guard(mockContext, async () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(response.status, 401);
  assert.equal(response.body.error, "Unauthorized");
});

test("Issue #979: authjs imports @flamenode/server-core/notifications/opsOutbox cleanly under Node ESM", async () => {
  const [opsOutbox, authjs] = await Promise.all([
    import("@flamenode/server-core/notifications/opsOutbox"),
    import("../src/auth/authjs.ts"),
  ]);

  assert.equal(typeof opsOutbox.buildOpsChannelWebhookStatement, "function");
  assert.equal(typeof authjs.buildUnmountedAuthConfig, "function");
});
