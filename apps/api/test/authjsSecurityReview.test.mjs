/** MIG-0804 U02: unmounted @auth/core security regression; synthetic SQLite only. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runTestWithTsx } from "../../../src/lib/testing/runTestWithTsx.mjs";
import { loadAuthBaseline } from "../../../src/lib/auth/authBaselineHarness.mjs";
import {
  AUTH_BASELINE_ENV, BASELINE_COOKIES, SESSIONS, USERS,
} from "../../../src/lib/auth/authBaseline.fixture.mjs";

process.env.TSX_TSCONFIG_PATH ??= fileURLToPath(new URL("../../../tsconfig.json", import.meta.url));

if (runTestWithTsx(import.meta.url)) {
  const { createHarness, setCookies, buildAuthConfig } = await loadAuthBaseline();
  const { buildUnmountedAuthConfig } = await import("../src/auth/authjs.ts");
  const { createUnmountedAuthRoutes, handleUnmountedAuthRequest } = await import("../src/routes/auth.ts");
  const { createUnmountedAuthCompleteRoutes } = await import("../src/routes/authComplete.ts");

  const origin = AUTH_BASELINE_ENV.AUTH_URL;
  function credentials(d1) {
    return {
      d1,
      authSecret: AUTH_BASELINE_ENV.AUTH_SECRET,
      discordClientId: AUTH_BASELINE_ENV.AUTH_DISCORD_ID,
      discordClientSecret: AUTH_BASELINE_ENV.AUTH_DISCORD_SECRET,
      authOrigin: origin,
      siteOrigin: AUTH_BASELINE_ENV.NEXT_PUBLIC_SITE_URL,
    };
  }

  test("MIG-0804 U02 T01: Auth.js redirect callback rejects external origins and unsafe schemes", async (t) => {
    const { d1 } = createHarness(t);
    const callback = buildUnmountedAuthConfig(credentials(d1)).callbacks.redirect;
    assert.equal(typeof callback, "function");
    for (const input of [
      "https://evil.example/path",
      "https://flamenode.example.evil.example/path",
      "javascript:alert(1)",
      "data:text/html,evil",
      "https://evil.example@attacker.invalid/path",
    ]) {
      const target = await callback({ url: input, baseUrl: origin });
      assert.equal(target, origin + "/dashboard", input);
    }
    // A protocol-relative string is interpreted by this CURRENT callback as
    // a path on the *configured* origin; it must never become an external host.
    const doubleSlash = await callback({ url: "//attacker.invalid/path", baseUrl: origin });
    assert.equal(new URL(doubleSlash).origin, origin);
    assert.equal(await callback({ url: "/dashboard?next=%2Fabout", baseUrl: origin }),
      origin + "/dashboard?next=%2Fabout");
  });

  test("MIG-0804 U02 T02: spoofed Host headers cannot redirect or set cookies for another origin", async (t) => {
    async function readSession(extraHeaders = {}) {
      // Separate identical fixtures keep sliding renewal from changing the baseline.
      // The user table defaults created_at to unixepoch(); pin the synthetic
      // row so a second boundary cannot masquerade as a Host-header difference.
      const { d1, sqlite } = createHarness(t);
      const createdAt = 1_700_000_000;
      assert.equal(sqlite.prepare('UPDATE "user" SET created_at = ? WHERE id = ?')
        .run(createdAt, USERS.valid.id).changes, 1);
      const app = createUnmountedAuthRoutes(credentials(d1));
      const res = await app.request(origin + "/api/auth/session", {
        headers: {
          cookie: BASELINE_COOKIES.sessionToken.name + "=" + SESSIONS.valid.sessionToken,
          ...extraHeaders,
        },
      });
      assert.equal(res.status, 200, "the valid session must actually resolve");
      const body = await res.json();
      assert.equal(body?.user?.id, SESSIONS.valid.userId);
      assert.equal(body.user.created_at, createdAt);
      const redirect = res.headers.get("location");
      if (redirect) assert.equal(new URL(redirect, origin).origin, origin);
      const rawCookies = res.headers.getSetCookie().join("\n").toLowerCase();
      assert.doesNotMatch(rawCookies, /domain\s*=\s*attacker\.invalid/);
      const cookies = Object.fromEntries(Object.entries(setCookies(res)).map(([name, cookie]) => {
        const { expires, ...attributes } = cookie.attributes;
        // CSRF values and expiry timestamps vary; their presence and attributes do not.
        const value = name === BASELINE_COOKIES.csrfToken.name ? Boolean(cookie.value) : cookie.value;
        return [name, { value, attributes, hasExpires: expires !== undefined }];
      }));
      assert.deepEqual(cookies[BASELINE_COOKIES.sessionToken.name], {
        value: SESSIONS.valid.sessionToken,
        ...BASELINE_COOKIES.sessionToken.observedOnRead,
      });
      return {
        body, redirect, cookies,
        contentType: res.headers.get("content-type"),
        cacheControl: res.headers.get("cache-control"),
      };
    }
    const baseline = await readSession();
    const spoofed = await readSession({
      host: "attacker.invalid",
      "x-forwarded-host": "attacker.invalid",
    });
    assert.deepEqual(spoofed, baseline, "Host headers must not change the configured-origin contract");
  });

  test("MIG-0804 U02 T03: D1 runtime exception fails closed as private 503 (not an empty login)", async (t) => {
    const { d1 } = createHarness(t);
    const providerSentinel = "SENTINEL_AUTH_D1_PROVIDER_PRIVATE";
    const brokenD1 = {
      ...d1,
      prepare() { throw new Error(providerSentinel); },
      batch() { throw new Error(providerSentinel); },
    };
    const app = createUnmountedAuthRoutes(credentials(brokenD1));
    const res = await app.request(origin + "/api/auth/session", {
      headers: {
        cookie: BASELINE_COOKIES.sessionToken.name + "=" + SESSIONS.valid.sessionToken,
      },
    });
    const body = await res.text();
    assert.equal(res.status, 503, "a provider outage cannot be represented as a logged-out 200 session");
    assert.match(res.headers.get("cache-control") ?? "", /no-store/i);
    assert.doesNotMatch(body, new RegExp(providerSentinel));
  });

  test("MIG-0804 U02: configuration error classification preserves known codes and original unknown errors", async () => {
    const codes = ["AUTH_DATABASE_UNAVAILABLE", "AUTH_SECRET_MISSING",
      "AUTH_DISCORD_CONFIG_MISSING", "AUTH_ORIGIN_INVALID", "AUTH_ORIGIN_MISMATCH"];
    const privateSentinel = "SYNTHETIC_PRIVATE_AUTH_CONFIG_ACCESSOR";
    const throwField = (object, field) => {
      Object.defineProperty(object, field, { get() { throw new Error(privateSentinel); } });
      return object;
    };
    const fixtures = [];
    for (const code of codes) {
      for (const nested of ["cause", "err"]) {
        for (const bad of ["message", nested === "cause" ? "err" : "cause"]) {
          fixtures.push({ known: true, label: code + "/" + nested + "/" + bad,
            make: () => throwField({ [nested]: new Error(code) }, bad) });
        }
      }
      fixtures.push({ known: true, label: code + "/message once", make: () => {
        let reads = 0;
        return { get message() { return ++reads === 1 ? code : "changed"; } };
      } });
      fixtures.push({ known: true, label: code + "/cause once", make: () => {
        let reads = 0;
        return { get cause() { return ++reads === 1 ? new Error(code) : undefined; } };
      } });
      for (const depth of [7, 8]) {
        fixtures.push({ known: depth === 7, label: code + "/depth " + depth, make: () => {
          let error = new Error(code);
          for (let i = 0; i < depth; i++) error = { cause: error };
          return error;
        } });
      }
    }
    for (const field of ["message", "cause", "err"]) {
      fixtures.push({ known: false, label: "unknown/" + field, make: () =>
        throwField(new Error("unclassified"), field) });
      fixtures.push({ known: false, label: "proxy/" + field, make: () =>
        new Proxy({}, { get(_target, key) {
          if (key === field) throw new Error(privateSentinel);
          return undefined;
        } }) });
    }
    fixtures.push({ known: false, label: "cyclic unknown", make: () => {
      const error = new Error("unclassified");
      error.cause = error;
      error.err = error;
      return error;
    } });
    for (const route of [
      { path: "/api/auth/session", method: "GET" },
      { path: "/api/auth/csrf", method: "GET" },
      { path: "/api/auth/signout", method: "POST" },
    ]) {
      for (const fixture of fixtures) {
        const error = fixture.make();
        let configReads = 0, databaseReads = 0;
        const inputs = {
          ...credentials(null),
          get authOrigin() { configReads++; throw error; },
          get d1() { databaseReads++; throw new Error(privateSentinel); },
        };
        const request = new Request(origin + route.path, { method: route.method,
          headers: { cookie: BASELINE_COOKIES.sessionToken.name + "=" + SESSIONS.valid.sessionToken } });
        const label = route.path + " " + fixture.label;
        if (fixture.known) {
          const response = await createUnmountedAuthRoutes(inputs).request(request);
          assert.equal(response.status, 503, label);
          assert.equal(response.headers.get("cache-control"), "private, no-store", label);
          assert.deepEqual(response.headers.getSetCookie(), [], label);
          assert.equal(await response.text(), '{"error":"auth_temporarily_unavailable"}', label);
        } else {
          // Inspect the actual handler's exception, before Hono's error handler.
          let thrown = false, observed;
          try { await handleUnmountedAuthRequest(request, inputs); }
          catch (caught) { thrown = true; observed = caught; }
          assert.equal(thrown, true, label);
          assert.equal(observed === error, true, label + " original error identity");
        }
        assert.equal(configReads, 1, label);
        assert.equal(databaseReads, 0, label);
      }
    }
  });

  function countD1Statements(d1) {
    const ops = [];
    const receipts = [];
    const unsupported = [];
    const statements = new WeakMap();
    function reject(reason) {
      unsupported.push(reason);
      throw new Error("unsupported D1 receipt shape: " + reason);
    }
    async function record(label, method, submittedStatements, invoke) {
      ops.push(label);
      const receipt = { method, submittedStatements, outcome: "pending" };
      receipts.push(receipt);
      try {
        const result = await invoke();
        receipt.outcome = "returned";
        return result;
      } catch (error) {
        receipt.outcome = "threw";
        throw error;
      }
    }
    const wrapStmt = (sql, stmt) => {
      // Keep the historical SQL-token labels for the existing fixed queries.
      // They are not a general SQL read/write classifier or billed operation count.
      const label = String(sql).trim().split(/\s+/)[0].toUpperCase();
      // Mirror the database facade's explicit allowlist. Spreading a
      // provider statement could expose uninstrumented execution methods
      // (or evaluate enumerable getters) before a receipt is recorded.
      const wrapped = {
        bind(...args) { return wrapStmt(sql, stmt.bind(...args)); },
      };
      for (const method of ["first", "all", "raw", "run"]) {
        wrapped[method] = (...args) => record(label, method, 1, () => stmt[method](...args));
      }
      statements.set(wrapped, stmt);
      return wrapped;
    };
    return {
      ops, receipts, unsupported,
      d1: {
        // Explicit allowlist: never spread a D1Database object into the receipt facade.
        // New provider methods must be deliberately instrumented before they are exposed.
        prepare: (sql) => wrapStmt(sql, d1.prepare(sql)),
        async batch(list) {
          if (!Array.isArray(list)) reject("batch-empty-or-invalid");
          const count = list.length;
          if (!Number.isSafeInteger(count) || count < 1) reject("batch-empty-or-invalid");
          const underlying = [];
          for (let i = 0; i < count; i++) {
            if (!Object.hasOwn(list, i)) reject("batch-foreign-or-sparse");
            const statement = list[i];
            if (!statements.has(statement)) reject("batch-foreign-or-sparse");
            underlying.push(statements.get(statement));
          }
          return record("BATCH", "batch", underlying.length, () => d1.batch(underlying));
        },
        exec() { reject("exec"); },
        withSession() { reject("withSession"); },
      },
    };
  }

  test("MIG-0804 U01: D1 receipts cover unbound/rebound execution and batch attempts", async (t) => {
    const { d1, sqlite } = createHarness(t);
    sqlite.exec("CREATE TABLE receipt_probe (id INTEGER PRIMARY KEY, value TEXT NOT NULL UNIQUE); INSERT INTO receipt_probe VALUES (1, 'a'), (2, 'b')");
    const tracked = countD1Statements(d1);
    const select = tracked.d1.prepare("SELECT value FROM receipt_probe ORDER BY id");
    const lookup = tracked.d1.prepare("SELECT value FROM receipt_probe WHERE id = ?");
    const rebound = lookup.bind(2).bind(1);
    assert.deepEqual(tracked.receipts, []);
    assert.equal(await select.first("value"), "a");
    assert.deepEqual((await select.all()).results.map(row => row.value), ["a", "b"]);
    assert.deepEqual(await select.raw(), [["a"], ["b"]]);
    assert.equal(await rebound.first("value"), "a");
    await tracked.d1.prepare("UPDATE receipt_probe SET value = 'c' WHERE id = 1").run();
    const batch = await tracked.d1.batch([lookup.bind(1), lookup.bind(2)]);
    assert.deepEqual(batch.map(row => row.results[0].value), ["c", "b"]);
    await assert.rejects(tracked.d1.batch([
      tracked.d1.prepare("UPDATE receipt_probe SET value = 'd' WHERE id = 1"),
      tracked.d1.prepare("INSERT INTO receipt_probe VALUES (3, 'b')"),
    ]));
    await assert.rejects(tracked.d1.prepare("INSERT INTO receipt_probe VALUES (3, 'b')").run());
    assert.deepEqual(sqlite.prepare("SELECT value FROM receipt_probe ORDER BY id").all().map(row => row.value), ["c", "b"]);
    assert.deepEqual(tracked.ops, ["SELECT", "SELECT", "SELECT", "SELECT", "UPDATE", "BATCH", "BATCH", "INSERT"]);
    assert.deepEqual(tracked.receipts, [
      { method: "first", submittedStatements: 1, outcome: "returned" },
      { method: "all", submittedStatements: 1, outcome: "returned" },
      { method: "raw", submittedStatements: 1, outcome: "returned" },
      { method: "first", submittedStatements: 1, outcome: "returned" },
      { method: "run", submittedStatements: 1, outcome: "returned" },
      { method: "batch", submittedStatements: 2, outcome: "returned" },
      { method: "batch", submittedStatements: 2, outcome: "threw" },
      { method: "run", submittedStatements: 1, outcome: "threw" },
    ]);
    await assert.rejects(tracked.d1.batch([]), /unsupported D1 receipt shape/);
    await assert.rejects(tracked.d1.batch([d1.prepare("SELECT 1")]), /unsupported D1 receipt shape/);
    await assert.rejects(tracked.d1.batch(new Array(1)), /unsupported D1 receipt shape/);
    assert.deepEqual(Object.keys(tracked.d1).sort(), ["batch", "exec", "prepare", "withSession"]);
    assert.throws(() => tracked.d1.exec("SELECT 1"), /unsupported D1 receipt shape/);
    assert.throws(() => tracked.d1.withSession("first-primary"), /unsupported D1 receipt shape/);
    assert.deepEqual(tracked.unsupported, ["batch-empty-or-invalid", "batch-foreign-or-sparse", "batch-foreign-or-sparse", "exec", "withSession"]);
    assert.equal(tracked.receipts.length, 8);
    assert.deepEqual(sqlite.prepare("SELECT value FROM receipt_probe ORDER BY id").all().map(row => row.value), ["c", "b"]);
  });

  test("MIG-0804 U01: statement facade and batch snapshot cannot bypass execution receipts", async () => {
    let prepared = 0, metadataReads = 0, untrackedCalls = 0;
    const executed = [], batches = [];
    function providerStatement(sql, args = []) {
      const s = {
        sql, args,
        get futureMetadata() { metadataReads++; return "not a receipt"; },
        futureExecute() { untrackedCalls++; },
        bind(...values) {
          assert.equal(this, s);
          return providerStatement(sql, values);
        },
      };
      for (const method of ["first", "all", "raw", "run"]) {
        s[method] = async function(...parameters) {
          assert.equal(this, s);
          executed.push({ sql, args, method, parameters });
          return method;
        };
      }
      return s;
    }
    const provider = {
      prepare(sql) { assert.equal(this, provider); prepared++; return providerStatement(sql); },
      async batch(list) {
        assert.equal(this, provider);
        batches.push(list.map(s => ({ sql: s.sql, args: s.args })));
        return ["batch-result"];
      },
    };
    const tracked = countD1Statements(provider);
    const statement = tracked.d1.prepare("SELECT ?");
    const bound = statement.bind(1);
    for (const item of [statement, bound, bound.bind(2)]) {
      assert.deepEqual(Object.keys(item).sort(), ["all", "bind", "first", "raw", "run"]);
      assert.equal(item.futureExecute, undefined);
      assert.equal(item.futureMetadata, undefined);
    }
    assert.equal(prepared, 1);
    assert.equal(metadataReads, 0);
    assert.equal(untrackedCalls, 0);
    assert.deepEqual(tracked.receipts, []);
    for (const method of ["first", "all", "raw", "run"]) {
      assert.equal(await bound[method]("test"), method);
    }
    assert.deepEqual(executed, ["first", "all", "raw", "run"].map(method => ({
      sql: "SELECT ?", args: [1], method, parameters: ["test"],
    })));
    let lengthReads = 0, itemReads = 0;
    const unstable = new Proxy([bound, statement], {
      get(target, key, receiver) {
        if (key === "length") { lengthReads++; return lengthReads === 1 ? 2 : 0; }
        if (key === "0" || key === "1") {
          itemReads++;
          // A second read must not substitute an untracked provider statement.
          if (itemReads > 2) return providerStatement("UNTRACKED");
        }
        return Reflect.get(target, key, receiver);
      },
    });
    assert.deepEqual(await tracked.d1.batch(unstable), ["batch-result"]);
    assert.equal(lengthReads, 1);
    assert.equal(itemReads, 2);
    assert.deepEqual(batches, [[{sql: "SELECT ?", args: [1]}, {sql: "SELECT ?", args: []}]]);
    for (const invalid of [undefined, null, NaN, 0, -1, 0.5, 1.5, "1", true,
      Infinity, Number.MAX_SAFE_INTEGER + 1, 1n, Symbol("length")]) {
      let reads = 0;
      const proxy = new Proxy([bound], {
        get(target, key, receiver) {
          if (key === "length") return invalid;
          if (key === "0") reads++;
          return Reflect.get(target, key, receiver);
        },
      });
      await assert.rejects(tracked.d1.batch(proxy), /unsupported D1 receipt shape: batch-empty-or-invalid/);
      assert.equal(reads, 0);
    }
    let slotReads = 0;
    const changingSlot = new Proxy([bound], {
      get(target, key, receiver) {
        if (key === "0") {
          slotReads++;
          return slotReads === 1 ? bound : providerStatement("UNTRACKED");
        }
        return Reflect.get(target, key, receiver);
      },
    });
    assert.deepEqual(await tracked.d1.batch(changingSlot), ["batch-result"]);
    assert.equal(slotReads, 1);
    assert.deepEqual(batches[1], [{sql: "SELECT ?", args: [1]}]);
    await assert.rejects(tracked.d1.batch([providerStatement("UNTRACKED")]), /batch-foreign-or-sparse/);
    await assert.rejects(tracked.d1.batch(new Array(1)), /batch-foreign-or-sparse/);
    assert.deepEqual(tracked.ops, ["SELECT", "SELECT", "SELECT", "SELECT", "BATCH", "BATCH"]);
    assert.deepEqual(tracked.receipts, [
      ...["first", "all", "raw", "run"].map(method => ({method, submittedStatements: 1, outcome: "returned"})),
      {method: "batch", submittedStatements: 2, outcome: "returned"},
      {method: "batch", submittedStatements: 1, outcome: "returned"},
    ]);
    assert.deepEqual(tracked.unsupported, [
      ...Array(13).fill("batch-empty-or-invalid"), "batch-foreign-or-sparse", "batch-foreign-or-sparse",
    ]);
  });

  test("MIG-0804 U01: inherited user adapter lifecycle preserves canonical X ownership and request history", async (t) => {
    const subject = "mig0804-lifecycle-user", peer = "mig0804-lifecycle-peer";
    const targetX = "mig0804-lifecycle-x", peerX = "mig0804-lifecycle-peer-x";
    const snapshots = sqlite => Object.fromEntries([
      ["user", "id"], ["account", "provider, providerAccountId"], ["session", "sessionToken"],
      ["x_users", "id"], ["x_identity_requests", "id"], ["x_user_account_links", "x_user_id, auth_user_id"],
      ["event_staff", "id"],
    ].map(([table, order]) => [table, sqlite.prepare(`SELECT * FROM "${table}" ORDER BY ${order}`).all().map(row => ({ ...row }))]));
    for (const runtime of ["CURRENT", "TARGET"]) {
      for (const restriction of [null, "pending", "approved", "rejected"]) {
        const label = `${runtime}/${restriction ?? "unrestricted"}`;
        const { sqlite, d1 } = createHarness(t);
        sqlite.exec(`
          INSERT INTO "user" (id, name, email, image, discord_id, role, is_banned, active_x_user_id)
          VALUES ('${subject}', 'Before', 'lifecycle@example.invalid', 'https://example.invalid/before', 'mig0804-discord', 'admin', 1, '${targetX}'),
                 ('${peer}', 'Peer', 'lifecycle-peer@example.invalid', NULL, 'mig0804-peer-discord', 'user', 0, '${peerX}');
          INSERT INTO x_users (id, x_name) VALUES ('${targetX}', 'Owner X'), ('${peerX}', 'Peer X');
          INSERT INTO "account" ("userId", type, provider, "providerAccountId")
          VALUES ('${subject}', 'oauth', 'discord', 'mig0804-discord'), ('${peer}', 'oauth', 'discord', 'mig0804-peer-discord');
          INSERT INTO "session" ("sessionToken", "userId", expires)
          VALUES ('mig0804-session-a', '${subject}', 10), ('mig0804-session-b', '${subject}', 20), ('mig0804-session-peer', '${peer}', 30);
          INSERT INTO x_user_account_links (x_user_id, auth_user_id) VALUES ('${targetX}', '${subject}'), ('${peerX}', '${peer}');
          INSERT INTO x_identity_requests (id, request_type, requested_by_auth_user_id, requested_x_id, status, requested_at, updated_at, decided_by_auth_user_id, decided_at)
          VALUES ('mig0804-peer-request', 'existing_link', '${peer}', '${targetX}', 'approved', 1, 2, '${subject}', 2);
          INSERT INTO events (id, title) VALUES ('mig0804-lifecycle-event', 'Lifecycle fixture');
          INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, approved_by_auth_user_id)
          VALUES ('mig0804-owner', 'mig0804-lifecycle-event', '${targetX}', 'Owner X', 'owner', '${subject}');
        `);
        if (restriction) sqlite.prepare(`INSERT INTO x_identity_requests
          (id, request_type, requested_by_auth_user_id, requested_x_id, status, requested_at, updated_at)
          VALUES ('mig0804-subject-request', 'existing_link', ?, ?, ?, 1, 2)`).run(subject, targetX, restriction);
        const config = runtime === "CURRENT" ? await buildAuthConfig() : buildUnmountedAuthConfig(credentials(d1));
        const adapter = config.adapter;
        assert.equal(typeof adapter?.updateUser, "function", label);
        assert.equal(typeof adapter?.deleteUser, "function", label);
        const before = snapshots(sqlite);
        const result = await adapter.updateUser({ id: subject, name: "After", image: "https://example.invalid/after" });
        assert.equal(result.id, subject, label);
        assert.equal(result.name, "After", label);
        assert.equal(result.image, "https://example.invalid/after", label);
        const updated = structuredClone(before);
        const updatedUser = updated.user.find(row => row.id === subject);
        updatedUser.name = "After";
        updatedUser.image = "https://example.invalid/after";
        assert.deepEqual(snapshots(sqlite), updated, `${label}: profile-only update`);
        if (restriction) {
          await assert.rejects(() => adapter.deleteUser(subject), `${label}: requested-by history must restrict deletion`);
          assert.deepEqual(snapshots(sqlite), updated, `${label}: no partial deletion or nulling`);
        } else {
          await adapter.deleteUser(subject);
          updated.user = updated.user.filter(row => row.id !== subject);
          updated.account = updated.account.filter(row => row.userId !== subject);
          updated.session = updated.session.filter(row => row.userId !== subject);
          updated.x_user_account_links = updated.x_user_account_links.filter(row => row.auth_user_id !== subject);
          updated.x_identity_requests.find(row => row.id === "mig0804-peer-request").decided_by_auth_user_id = null;
          updated.event_staff.find(row => row.id === "mig0804-owner").approved_by_auth_user_id = null;
          assert.deepEqual(snapshots(sqlite), updated, `${label}: cascade only user-owned rows and preserve X owner`);
        }
        assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), [], label);
      }
    }
  });

  // Validate semantic success on the same request as the D1 receipt.
  // Direct SQLite snapshots are fixture verification, not application D1 reads.
  async function assertU01Outcome(res, before, after, expected) {
    let csrfProof = null;
    const sessionCookie = () => setCookies(res)[BASELINE_COOKIES.sessionToken.name];
    const cookieFamily = name => res.headers.getSetCookie().filter(line =>
      line.split(";", 1)[0].split("=", 1)[0].trim().startsWith(name));
    const cookieShape = cookie => {
      assert.ok(cookie);
      const { expires, ...attributes } = cookie.attributes;
      return { attributes, hasExpires: expires !== undefined };
    };
    if (expected.kind === "session") {
      assert.equal(res.status, 200);
      const family = cookieFamily(BASELINE_COOKIES.sessionToken.name);
      const body = await res.json();
      if (expected.userId) {
        assert.equal(body?.user?.id, expected.userId);
        assert.deepEqual({
          role: body.user.role,
          is_banned: body.user.is_banned,
          active_x_user_id: body.user.active_x_user_id,
        }, {
          role: USERS.valid.role,
          is_banned: USERS.valid.is_banned,
          active_x_user_id: USERS.valid.active_x_user_id,
        });
        assert.equal(family.length, 1, "session read must emit exactly one session-family cookie");
        assert.equal(sessionCookie()?.value, SESSIONS.valid.sessionToken);
        assert.deepEqual(cookieShape(sessionCookie()), BASELINE_COOKIES.sessionToken.observedOnRead);
      } else {
        // CURRENT missing/unknown/expired sessions return JSON null, not a
        // partial user or arbitrary payload with no id.
        assert.equal(body, null);
        // An anonymous result may clear a presented invalid token, never issue
        // a live token or duplicate/chunked session-family cookies.
        assert.ok(family.length <= 1, "anonymous session cannot duplicate session-family cookies");
        if (expected.change === "delete") assert.equal(family.length, 1);
        if (family.length === 1) {
          assert.equal(sessionCookie()?.value, "");
          assert.deepEqual(cookieShape(sessionCookie()), BASELINE_COOKIES.sessionToken.observedOnSignOut);
        }
      }
    } else if (expected.kind === "csrf") {
      assert.equal(res.status, 200);
      assert.equal(cookieFamily(BASELINE_COOKIES.sessionToken.name).length, 0,
        "fresh CSRF request cannot issue a session-family cookie");
      assert.equal(cookieFamily(BASELINE_COOKIES.csrfToken.name).length, 1,
        "fresh CSRF request must emit exactly one CSRF-family cookie");
      const body = await res.json();
      assert.equal(typeof body?.csrfToken, "string");
      assert.ok(body.csrfToken.length > 0);
      const csrfCookie = setCookies(res)[BASELINE_COOKIES.csrfToken.name];
      assert.ok(csrfCookie?.value);
      assert.deepEqual(cookieShape(csrfCookie), BASELINE_COOKIES.csrfToken.observed);
      csrfProof = { csrfToken: body.csrfToken, csrfCookie: csrfCookie.value };
    } else if (expected.kind === "complete") {
      assert.equal(res.status, 303, "completion must be a navigation redirect");
      const location = res.headers.get("location");
      assert.ok(location);
      const target = new URL(location, origin);
      assert.equal(target.origin, origin);
      assert.equal(target.pathname + target.search + target.hash, expected.destination);
      assert.match(res.headers.get("cache-control") ?? "", /\bprivate\b/i);
      assert.match(res.headers.get("cache-control") ?? "", /\bno-store\b/i);
      assert.match(res.headers.get("vary") ?? "", /(?:^|,)\s*cookie\s*(?:,|$)/i);
      // Raw lines are essential: setCookies() collapses duplicate names.
      const allCookies = res.headers.getSetCookie();
      const family = allCookies.filter(line => {
        const name = line.split(";", 1)[0].split("=", 1)[0].trim();
        return name.startsWith(BASELINE_COOKIES.sessionToken.name);
      });
      if (expected.destination === "/entry?error=auth_temporarily_unavailable") {
        assert.deepEqual(allCookies, [], "failed completion cannot forward partial-attempt cookies");
      }
      if (expected.sessionReceipt === "read") {
        assert.equal(family.length, 1, "completion must forward exactly one session-family cookie");
        assert.equal(sessionCookie()?.value, expected.token, "completion must forward its own session token");
        assert.deepEqual(cookieShape(sessionCookie()), BASELINE_COOKIES.sessionToken.observedOnRead);
      } else if (expected.sessionReceipt === "clear-or-none") {
        // Missing/expired may clear a presented token, never issue a live token.
        assert.ok(family.length <= 1, "missing completion cannot duplicate session-family cookies");
        if (family.length === 1) {
          assert.equal(sessionCookie()?.value, "");
          assert.deepEqual(cookieShape(sessionCookie()), BASELINE_COOKIES.sessionToken.observedOnSignOut);
        }
      } else {
        assert.equal(expected.sessionReceipt, "none", "completion receipt must declare cookie policy");
        assert.deepEqual(family, [], "completion must not issue session-family cookies");
      }
    } else if (expected.kind === "signout") {
      const location = res.headers.get("location");
      assert.ok(location, "signout redirect requires Location");
      const target = new URL(location, origin);
      assert.equal(target.origin, origin, "signout redirect must stay on configured origin");
      const denied = target.pathname === "/entry" && target.searchParams.has("error");
      assert.equal(denied, expected.change !== "delete", "signout redirect must reflect the CSRF outcome");
      // The fixed measured signout sends a single short session cookie, not chunks.
      // setCookies() collapses duplicate names; inspect the raw receipt as well.
      const sessionFamily = res.headers.getSetCookie().filter(line => {
        const name = line.split(";", 1)[0].split("=", 1)[0].trim();
        return name.startsWith(BASELINE_COOKIES.sessionToken.name);
      });
      assert.equal(sessionFamily.length, expected.change === "delete" ? 1 : 0,
        "signout must clear exactly one session cookie on success and none on CSRF denial");
      if (expected.change === "delete") {
        assert.equal(sessionCookie()?.value, "");
        assert.deepEqual(cookieShape(sessionCookie()), BASELINE_COOKIES.sessionToken.observedOnSignOut);
      }
    } else {
      assert.fail("unknown U01 outcome kind");
    }
    if (expected.change === "delete") {
      assert.ok(before.some(row => row.sessionToken === expected.token));
      assert.deepEqual(after, before.filter(row => row.sessionToken !== expected.token),
        "only the targeted session may be deleted");
    } else if (expected.change === "renew") {
      const previous = before.find(row => row.sessionToken === expected.token);
      const renewed = after.find(row => row.sessionToken === expected.token);
      assert.ok(previous && renewed);
      assert.ok(Number.isFinite(renewed.expires) && renewed.expires > previous.expires,
        "renewal must actually extend the persisted expiry");
      assert.deepEqual(after, before.map(row => row.sessionToken === expected.token
        ? { ...row, expires: renewed.expires } : row), "only the targeted expiry may change");
    } else {
      assert.deepEqual(after, before, "read/denial must not change persisted sessions");
    }
    return csrfProof;
  }

  // Prove the pair from the measured response, not a separately issued token.
  // The caller supplies an independent synthetic fixture, outside the counter.
  async function verifyMeasuredCsrfPair(proof, requestSignout, snapshot) {
    assert.ok(proof, "measured CSRF receipt must carry its original token and cookie");
    const before = snapshot();
    const res = await requestSignout(proof);
    assert.equal(res.status, 302, "the measured CSRF pair must authorize POST signout");
    await assertU01Outcome(res, before, snapshot(), {
      kind: "signout", change: "delete", token: SESSIONS.valid.sessionToken,
    });
  }

  test("MIG-0804 U01: measured signout receipt must bind redirect to CSRF outcome", async () => {
    const token = SESSIONS.valid.sessionToken;
    const before = [{ sessionToken: token, expires: 100 }, { sessionToken: "peer", expires: 200 }];
    const cleared = `${BASELINE_COOKIES.sessionToken.name}=; Max-Age=0; HttpOnly; Path=/; SameSite=Lax; Secure`;
    const response = (location, remove, extraCookies = [], afterClear = false) => {
      const headers = new Headers();
      if (location !== null) headers.set("location", location);
      if (!afterClear) for (const cookie of extraCookies) headers.append("set-cookie", cookie);
      if (remove) headers.append("set-cookie", cleared);
      if (afterClear) for (const cookie of extraCookies) headers.append("set-cookie", cookie);
      return new Response(null, { status: 302, headers });
    };
    const denied = { kind: "signout" };
    const success = { kind: "signout", change: "delete", token };
    const cases = [
      ["/entry?error=MissingCSRF", false, true],
      [origin + "/entry?error=MissingCSRF", false, true],
      ["/dashboard", true, true],
      [origin + "/", true, true],
      [null, false, false], [null, true, false],
      ["/entry", false, false], ["/dashboard", false, false],
      ["/entry?error=MissingCSRF", true, false],
      ["https://evil.invalid/entry?error=MissingCSRF", false, false],
      ["https://evil.invalid/", true, false],
      ["//evil.invalid/entry?error=MissingCSRF", false, false],
      ["javascript:alert(1)", true, false],
      [origin + ".evil.invalid/entry?error=MissingCSRF", false, false],
      ["https://[", false, false],
    ];
    for (const [location, remove, valid] of cases) {
      const invoke = () => assertU01Outcome(response(location, remove), before,
        remove ? before.slice(1) : before, remove ? success : denied);
      if (valid) await invoke();
      else await assert.rejects(invoke, String(location));
    }
    await assert.rejects(() => assertU01Outcome(response("/dashboard", true), before, before, success));
    await assert.rejects(() => assertU01Outcome(response("/entry?error=MissingCSRF", false), before, [], denied));
    const name = BASELINE_COOKIES.sessionToken.name;
    const unexpectedSessionCookies = [
      cleared,
      `${name}=replacement; Path=/; Secure`,
      `${name}.0=chunk; Path=/; Secure`,
      `${name}.1=; Max-Age=0; Path=/; Secure`,
      `${name}-legacy=x; Path=/; Secure`,
      `${name}=; Max-Age=0; Path=/entry; Secure`,
      `${name}=x; Path=/; Domain=flamenode.example; Secure`,
    ];
    for (const cookie of unexpectedSessionCookies) {
      await assert.rejects(() => assertU01Outcome(
        response("/entry?error=MissingCSRF", false, [cookie]), before, before, denied),
        /signout must clear exactly one session cookie/);
      for (const afterClear of [false, true]) {
        await assert.rejects(() => assertU01Outcome(
          response("/dashboard", true, [cookie], afterClear), before, before.slice(1), success),
          /signout must clear exactly one session cookie/);
      }
    }
    // Auth.js may also emit CSRF/callback cookies; do not reject unrelated names.
    const unrelated = [
      "__Host-authjs.csrf-token=proof; Path=/; Secure",
      "__Secure-authjs.callback-url=https%3A%2F%2Fflamenode.example; Path=/; Secure",
    ];
    await assertU01Outcome(response("/entry?error=MissingCSRF", false, unrelated), before, before, denied);
    await assertU01Outcome(response("/dashboard", true, unrelated), before, before.slice(1), success);
  });

  test("MIG-0804 U01: measured anonymous session must be exact null", async () => {
    const before = [{ sessionToken: SESSIONS.valid.sessionToken, expires: 100 }];
    const expected = { kind: "session" };
    await assertU01Outcome(Response.json(null), before, before, expected);
    for (const body of [{}, [], false, true, 0, 1, "", "anonymous",
      { user: null }, { user: {} }, { user: { id: null } },
      { user: { role: "admin" } }, { user: { id: "" } },
      { user: { id: SESSIONS.valid.userId } }, { error: "unavailable" }]) {
      await assert.rejects(() => assertU01Outcome(Response.json(body), before, before, expected));
    }
    await assert.rejects(() => assertU01Outcome(Response.json(null), before, [], expected));
  });

  test("MIG-0804 U01: measured session and fresh CSRF validate raw cookie families", async () => {
    const name = BASELINE_COOKIES.sessionToken.name;
    const csrfName = BASELINE_COOKIES.csrfToken.name;
    const token = SESSIONS.valid.sessionToken;
    const before = [{ sessionToken: token, expires: 100 }, { sessionToken: "peer", expires: 200 }];
    const read = name + "=" + token + "; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; Path=/; SameSite=Lax; Secure";
    const clear = name + "=; Max-Age=0; HttpOnly; Path=/; SameSite=Lax; Secure";
    const csrf = csrfName + "=proof; HttpOnly; Path=/; SameSite=Lax; Secure";
    const callback = "__Secure-authjs.callback-url=https%3A%2F%2Fflamenode.example; Path=/; Secure";
    const body = { user: { id: SESSIONS.valid.userId, role: USERS.valid.role,
      is_banned: USERS.valid.is_banned, active_x_user_id: USERS.valid.active_x_user_id } };
    const ok = { kind: "session", userId: SESSIONS.valid.userId };
    const anonymous = { kind: "session" };
    const expired = { kind: "session", change: "delete", token };
    const freshCsrf = { kind: "csrf" };
    const response = (value, cookies, status = 200) => {
      const headers = new Headers();
      for (const cookie of cookies) headers.append("Set-Cookie", cookie);
      return Response.json(value, { headers, status });
    };
    const check = (expected, value, cookies, status = 200) =>
      assertU01Outcome(response(value, cookies, status), before,
        expected.change === "delete" ? before.slice(1) : before, expected);
    for (const cookies of [[read], [csrf, callback, read]]) await check(ok, body, cookies);
    for (const cookies of [[], [read, read], [clear, read], [read, clear],
      [name + ".0=chunk; Secure", read], [read, name + "-legacy=x; Secure"]]) {
      await assert.rejects(() => check(ok, body, cookies));
    }
    for (const cookies of [[], [clear], [csrf, callback], [clear, csrf]]) await check(anonymous, null, cookies);
    for (const cookies of [[read], [clear, clear], [read, clear], [name + ".0=; Max-Age=0; Secure"],
      [clear.replace("Max-Age=0", "Max-Age=1")], [clear.replace("; Secure", "")]]) {
      await assert.rejects(() => check(anonymous, null, cookies));
    }
    await check(expired, null, [clear]);
    await assert.rejects(() => check(expired, null, []));
    await assert.rejects(() => check(expired, null, [clear, clear]));
    await assert.rejects(() => check(ok, body, [read], 503));
    await assert.rejects(() => check(anonymous, null, [], 503));
    for (const cookies of [[csrf], [csrf, callback]]) {
      assert.deepEqual(await check(freshCsrf, { csrfToken: "token" }, cookies),
        { csrfToken: "token", csrfCookie: "proof" });
    }
    for (const cookies of [[], [csrf, csrf], [csrfName + ".0=chunk; Secure", csrf],
      [csrf, read], [csrf, clear], [csrf.replace("; Secure", "")]]) {
      await assert.rejects(() => check(freshCsrf, { csrfToken: "token" }, cookies));
    }
    await assert.rejects(() => check(freshCsrf, { csrfToken: "token" }, [csrf], 503));
  });

  test("MIG-0804 U01: measured completion binds status, destination and raw cookie receipt", async () => {
    const name = BASELINE_COOKIES.sessionToken.name;
    const valid = SESSIONS.valid.sessionToken;
    const banned = SESSIONS.banned.sessionToken;
    const before = [{ sessionToken: valid, expires: 100 }, { sessionToken: banned, expires: 200 }];
    const read = token => name + "=" + token + "; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; Path=/; SameSite=Lax; Secure";
    const clear = name + "=; Max-Age=0; HttpOnly; Path=/; SameSite=Lax; Secure";
    const unrelated = BASELINE_COOKIES.csrfToken.name + "=proof; HttpOnly; Path=/; SameSite=Lax; Secure";
    const response = (location, cookies = [], status = 303) => {
      const headers = new Headers({ location, "cache-control": "private, no-store", vary: "Cookie" });
      for (const cookie of cookies) headers.append("Set-Cookie", cookie);
      return new Response(null, { status, headers });
    };
    const success = { kind: "complete", destination: "/dashboard", sessionReceipt: "read", token: valid };
    const denied = { kind: "complete", destination: "/entry?error=AccessDenied", sessionReceipt: "read", token: banned };
    const missing = { kind: "complete", destination: "/entry", sessionReceipt: "clear-or-none" };
    const anonymous = { ...missing, sessionReceipt: "none" };
    const unavailable = { kind: "complete", destination: "/entry?error=auth_temporarily_unavailable", sessionReceipt: "none" };
    const check = (expected, cookies, status = 303, location = expected.destination) =>
      assertU01Outcome(response(location, cookies, status), before, before, expected);
    for (const [expected, cookies] of [[success,[read(valid)]],[denied,[read(banned)]],
      [missing,[]],[missing,[clear]],[anonymous,[]],[anonymous,[unrelated]],[unavailable,[]]]) {
      await check(expected, cookies);
    }
    for (const [expected, cookies] of [[success,[]],[success,[read(banned)]],
      [success,[read(valid),read(valid)]],[success,[read(valid),read(banned)]],
      [success,[read(valid),name+".0=chunk; Secure"]],[success,[read(valid).replace("; Secure","")]],
      [denied,[read(valid)]],[missing,[read(valid)]],[missing,[clear,clear]],
      [missing,[name+".0=; Max-Age=0; Secure"]],[missing,[clear.replace("Max-Age=0","Max-Age=1")]],
      [anonymous,[clear]],[unavailable,[unrelated]],[unavailable,[read(valid)]]]) {
      await assert.rejects(() => check(expected,cookies));
    }
    await assert.rejects(() => check(success,[read(valid)],200));
    await assert.rejects(() => check(success,[read(valid)],303,"https://other.example/dashboard"));
    await assert.rejects(() => assertU01Outcome(response("/entry",[]), before, [], missing));
  });

  test("MIG-0804 U01: per-request D1 query counts across session, csrf, signout, and complete", async (t) => {
    const cookieName = BASELINE_COOKIES.sessionToken.name;
    const csrfName = BASELINE_COOKIES.csrfToken.name;
    const validCookie = `${cookieName}=${SESSIONS.valid.sessionToken}`;

    async function measure(fn, expected, prepare = () => {}) {
      const { d1, sqlite } = createHarness(t);
      prepare(sqlite);
      const snapshotRows = db => db.prepare('SELECT * FROM "session" ORDER BY "sessionToken"').all()
        .map(row => ({ ...row }));
      const snapshot = () => snapshotRows(sqlite);
      const before = snapshot();
      const tracked = countD1Statements(d1);
      const res = await fn(tracked.d1, sqlite, d1);
      const proof = await assertU01Outcome(res, before, snapshot(), expected);
      assert.deepEqual(tracked.unsupported, [], "unsupported D1 receipt invalidates the sample");
      assert.equal(tracked.receipts.length, tracked.ops.length);
      assert.ok(tracked.receipts.every(receipt => receipt.submittedStatements === 1 && receipt.method !== "batch" &&
        receipt.outcome === "returned"), "expected one returned statement per recorded invocation");
      const measured = { status: res.status, ops: [...tracked.ops] };
      if (expected.kind === "csrf") {
        const verifier = createHarness(t);
        await verifyMeasuredCsrfPair(proof, ({ csrfToken, csrfCookie }) =>
          createUnmountedAuthRoutes(credentials(verifier.d1)).request(`${origin}/api/auth/signout`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              cookie: `${validCookie}; ${csrfName}=${csrfCookie}`,
            },
            body: new URLSearchParams({ csrfToken }),
          }), () => snapshotRows(verifier.sqlite));
        assert.deepEqual(tracked.ops, measured.ops, "CSRF consumer probe must not alter measured D1 receipts");
        assert.deepEqual(snapshot(), before, "CSRF consumer probe must not mutate measured fixture");
      }
      return measured;
    }

    assert.deepEqual(
      await measure((d1) => createUnmountedAuthRoutes(credentials(d1)).request(`${origin}/api/auth/session`), { kind: "session" }),
      { status: 200, ops: [] },
    );
    assert.deepEqual(
      await measure((d1) => createUnmountedAuthRoutes(credentials(d1)).request(`${origin}/api/auth/session`, {
        headers: { cookie: `${cookieName}=${SESSIONS.deletedToken}` },
      }), { kind: "session" }),
      { status: 200, ops: ["SELECT"] },
    );
    assert.deepEqual(
      await measure((d1) => createUnmountedAuthRoutes(credentials(d1)).request(`${origin}/api/auth/session`, {
        headers: { cookie: `${cookieName}=${SESSIONS.expired.sessionToken}` },
      }), { kind: "session", change: "delete", token: SESSIONS.expired.sessionToken }),
      { status: 200, ops: ["SELECT", "DELETE"] },
    );
    assert.deepEqual(
      await measure((d1) => {
        return createUnmountedAuthRoutes(credentials(d1)).request(`${origin}/api/auth/session`, {
          headers: { cookie: validCookie },
        });
      }, { kind: "session", userId: SESSIONS.valid.userId }, sqlite => {
        sqlite.prepare('UPDATE "session" SET expires = ? WHERE "sessionToken" = ?')
          .run(Date.now() + 29.9 * 86_400_000, SESSIONS.valid.sessionToken);
      }),
      { status: 200, ops: ["SELECT"] },
    );
    assert.deepEqual(
      await measure((d1) => {
        return createUnmountedAuthRoutes(credentials(d1)).request(`${origin}/api/auth/session`, {
          headers: { cookie: validCookie },
        });
      }, { kind: "session", userId: SESSIONS.valid.userId, change: "renew", token: SESSIONS.valid.sessionToken }, sqlite => {
        sqlite.prepare('UPDATE "session" SET expires = ? WHERE "sessionToken" = ?')
          .run(Date.now() + 2 * 86_400_000, SESSIONS.valid.sessionToken);
      }),
      { status: 200, ops: ["SELECT", "UPDATE"] },
    );
    assert.deepEqual(
      await measure((d1) => createUnmountedAuthRoutes(credentials(d1)).request(`${origin}/api/auth/csrf`), { kind: "csrf" }),
      { status: 200, ops: [] },
    );
    assert.deepEqual(
      await measure(async (d1, _sqlite, setupD1) => {
        const setupApp = createUnmountedAuthRoutes(credentials(setupD1));
        const csrf = await setupApp.request(`${origin}/api/auth/csrf`);
        assert.equal(csrf.status, 200);
        const app = createUnmountedAuthRoutes(credentials(d1));
        const csrfCookie = setCookies(csrf)[csrfName]?.value;
        assert.ok(csrfCookie);
        return app.request(`${origin}/api/auth/signout`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            cookie: `${validCookie}; ${csrfName}=${csrfCookie}`,
          },
          body: new URLSearchParams({ csrfToken: "invalid-csrf-token" }),
        });
      }, { kind: "signout" }),
      { status: 302, ops: [] },
    );
    assert.deepEqual(
      await measure(async (d1, _sqlite, setupD1) => {
        const setupApp = createUnmountedAuthRoutes(credentials(setupD1));
        const csrf = await setupApp.request(`${origin}/api/auth/csrf`);
        assert.equal(csrf.status, 200);
        const app = createUnmountedAuthRoutes(credentials(d1));
        const { csrfToken } = await csrf.json();
        assert.equal(typeof csrfToken, "string");
        assert.ok(csrfToken.length > 0);
        const csrfCookie = setCookies(csrf)[csrfName]?.value;
        assert.ok(csrfCookie);
        return app.request(`${origin}/api/auth/signout`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            cookie: `${validCookie}; ${csrfName}=${csrfCookie}`,
          },
          body: new URLSearchParams({ csrfToken }),
        });
      }, { kind: "signout", change: "delete", token: SESSIONS.valid.sessionToken }),
      { status: 302, ops: ["DELETE"] },
    );
    assert.deepEqual(
      await measure((d1) => {
        return createUnmountedAuthCompleteRoutes(credentials(d1), async () => {}).request(
          `${origin}/auth/complete?next=%2Fdashboard`,
          { headers: { cookie: validCookie } },
        );
      }, { kind: "complete", destination: "/dashboard", sessionReceipt: "read", token: SESSIONS.valid.sessionToken }, sqlite => {
        sqlite.prepare('UPDATE "session" SET expires = ? WHERE "sessionToken" = ?')
          .run(Date.now() + 29.9 * 86_400_000, SESSIONS.valid.sessionToken);
      }),
      { status: 303, ops: ["SELECT"] },
    );
    assert.deepEqual(
      await measure((d1) => createUnmountedAuthCompleteRoutes(credentials(d1), async () => {}).request(
        `${origin}/auth/complete?next=%2Fdashboard`,
        { headers: { cookie: `${cookieName}=${SESSIONS.deletedToken}` } },
      ), { kind: "complete", destination: "/entry", sessionReceipt: "clear-or-none" }),
      { status: 303, ops: ["SELECT", "SELECT", "SELECT", "SELECT"] },
    );
    // Seed outside the measured D1 port; retain writes and retry costs.
    for (const fixture of [
      { label: "anonymous", token: null, destination: "/entry", sessionReceipt: "none",
        ops: [], waits: [80,160,320] },
      { label: "renewal", token: SESSIONS.valid.sessionToken, destination: "/dashboard", sessionReceipt: "read",
        change: "renew", expiry: 2, ops: ["SELECT","UPDATE"], waits: [] },
      { label: "banned", token: SESSIONS.banned.sessionToken, destination: "/entry?error=AccessDenied", sessionReceipt: "read",
        expiry: 29.9, ops: ["SELECT"], waits: [] },
      { label: "expired", token: SESSIONS.expired.sessionToken, destination: "/entry", sessionReceipt: "clear-or-none",
        change: "delete", expiry: -1, ops: ["SELECT","DELETE","SELECT","SELECT","SELECT"], waits: [80,160,320] },
    ]) {
      const waits = [];
      const result = await measure((d1) => createUnmountedAuthCompleteRoutes(credentials(d1), async ms => {
        waits.push(ms);
      }).request(`${origin}/auth/complete?next=%2Fdashboard`, fixture.token
        ? { headers: { cookie: `${cookieName}=${fixture.token}` } } : {}),
        { kind: "complete", destination: fixture.destination, sessionReceipt: fixture.sessionReceipt,
          change: fixture.change, token: fixture.token }, sqlite => {
          if (fixture.expiry !== undefined) {
            sqlite.prepare('UPDATE "session" SET expires = ? WHERE "sessionToken" = ?')
              .run(Date.now() + fixture.expiry * 86_400_000, fixture.token);
          }
        });
      assert.deepEqual(result, { status: 303, ops: fixture.ops }, fixture.label);
      assert.deepEqual(waits, fixture.waits, fixture.label);
    }
  });
}
