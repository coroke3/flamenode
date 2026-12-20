// MIG-0636 SA-098, SA-102..105: real CURRENT Server Actions (src/lib/actions/xid.ts) vs mounted Hono app
// on the real migrated SQLite schema. Only Next/router/auth/env ports are replaced; DB, audit, queue and actions stay real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runUnderRootTsx, createSqlite, insert } from "./support/personalHarness.mjs";

if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  const stubs = {
    "server-only": "export {}",
    "next/cache": "export function revalidatePath() {}",
    "next/navigation": "export function unstable_rethrow() {} export function redirect() {} export function notFound() {}",
    "@/lib/auth/writeGuard": "export async function writeGuard(o) { return globalThis.__xidGuard(o); }",
    "@/lib/cloudflare": "export function getEnv() { return { BUCKET: globalThis.__xidBucket }; }",
    "@/lib/serverCore/nextPorts":
      "export const nextQueueWakeHost = { readEnv: () => globalThis.__wakeEnv(), readWaitUntil: () => null, readKv: () => null };",
  };
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier in stubs) {
        return {
          url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });

  const { drizzle } = await import("drizzle-orm/d1");
  const { atomicD1, seedChapterWorld, SITE } = await import("./support/chapterSeed.mjs");
  const { app: mountedApp } = await import("../src/app.ts");
  const current = await import("../../../src/lib/actions/xid.ts");
  const { QUEUE_BINDING_NAMES, QUEUE_FEATURE_FLAG_NAMES } = await import(
    "../../../packages/server-core/src/queues/wakeBudget.ts"
  );
  const { WRITE_FEATURE_KEYS } = await import("@flamenode/domain/admin");
  const { XIdWriteResultSchema } = await import("@flamenode/contracts");
  process.env.NEXT_PUBLIC_SITE_URL = SITE;

  const buildPng = () => {
    const parts = [137, 80, 78, 71, 13, 10, 26, 10];
    const chunk = (name, data) => {
      const n = data.length;
      parts.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255,
        ...Array.from(name, (c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0);
    };
    const ihdr = new Uint8Array(13);
    new DataView(ihdr.buffer).setUint32(0, 64);
    new DataView(ihdr.buffer).setUint32(4, 64);
    ihdr[8] = 8;
    ihdr[9] = 2;
    chunk("IHDR", ihdr);
    chunk("IDAT", new Uint8Array([0x78, 1, 1, 0, 0, 255, 255]));
    chunk("IEND", new Uint8Array(0));
    return new Uint8Array(parts);
  };

  function createBucket() {
    const objects = new Map([["xicons/x_owner/old.png", new Uint8Array([1, 2, 3])]]);
    const ops = { puts: [], deletes: [] };
    return {
      objects,
      ops,
      put: async (key, data, opts) => {
        ops.puts.push(key);
        objects.set(key, new Uint8Array(data));
        void opts;
      },
      delete: async (key) => {
        ops.deletes.push(key);
        objects.delete(key);
      },
    };
  }

  function world() {
    const sqlite = createSqlite();
    seedChapterWorld(sqlite);
    sqlite.prepare("UPDATE x_users SET icon_url = ? WHERE id = ?")
      .run("/api/media/xicons/x_owner/old.png", "x_owner");
    insert(sqlite, "videos", {
      id: "v_icon_pub",
      submitted_by_user_id: "u_owner",
      creator_display_name: "Creator",
      creator_x_user_id: "x_owner",
      creator_icon_url: "https://cdn.example/pub-icon.png",
      title: "Pub Icon Video",
      visibility_status: "public",
      created_at: 500,
    });
    insert(sqlite, "videos", {
      id: "v_icon_priv",
      submitted_by_user_id: "u_owner",
      creator_display_name: "Creator",
      creator_x_user_id: "x_owner",
      creator_icon_url: "https://cdn.example/priv-icon.png",
      title: "Priv Icon Video",
      visibility_status: "private",
      created_at: 600,
    });
    // Free unlinked-dependency X ID for u_multi to test SA-103 unlink parity
    insert(sqlite, "x_users", { id: "x_free", x_name: "Free X", approval_status: "approved" });
    insert(sqlite, "x_user_account_links", { auth_user_id: "u_multi", x_user_id: "x_free", link_role: "owner" });
    // Session tokens for real Auth.js sessionMiddleware resolution
    for (const userId of ["u_owner", "u_multi", "u_pend"]) {
      insert(sqlite, "session", {
        sessionToken: `tok_${userId}`,
        userId,
        expires: 2_000_000_000_000,
      });
    }
    // Pin schema unixepoch() default timestamps so sequential world() calls never straddle a second boundary.
    sqlite.exec(`
      UPDATE "user" SET created_at = 1800000000 WHERE created_at IS NOT NULL;
      UPDATE x_user_account_links SET created_at = 1800000000, updated_at = 1800000000;
      UPDATE videos SET created_at = 1800000000, updated_at = 1800000000 WHERE id NOT IN ('v_icon_pub', 'v_icon_priv');
      UPDATE videos SET updated_at = 1800000000 WHERE id IN ('v_icon_pub', 'v_icon_priv');
      UPDATE events SET created_at = 1800000000, updated_at = 1800000000;
      UPDATE system_settings SET audit_updated_at = 1800000000;
    `);
    return { sqlite, d1: atomicD1(sqlite), bucket: createBucket() };
  }

  const freeze = (initialId = 0) => {
    const originalNow = Date.now;
    const originalUuid = globalThis.crypto.randomUUID;
    let n = initialId;
    Date.now = () => 1_800_000_000_000;
    globalThis.crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    return () => {
      Date.now = originalNow;
      globalThis.crypto.randomUUID = originalUuid;
    };
  };

  const quiet = async (fn) => {
    const original = { warn: console.warn, log: console.log, info: console.info, error: console.error };
    console.warn = () => {}; console.log = () => {}; console.info = () => {}; console.error = () => {};
    try { return await fn(); } finally { Object.assign(console, original); }
  };

  function snapshot(w) {
    return {
      users: w.sqlite.prepare('SELECT id, active_x_user_id FROM "user" ORDER BY id').all(),
      xUsers: w.sqlite.prepare("SELECT * FROM x_users ORDER BY id").all(),
      links: w.sqlite.prepare("SELECT * FROM x_user_account_links ORDER BY x_user_id, auth_user_id").all(),
      audits: w.sqlite
        .prepare(
          "SELECT table_name, target_id, operation, before_json, after_json, changed_keys_json, actor_user_id, actor_x_user_id, actor_snapshot_json, reason, retention_class FROM audit_logs ORDER BY rowid",
        )
        .all(),
      queue: w.sqlite
        .prepare("SELECT target_type, target_id, reason, priority, status, requested_by_user_id FROM static_rebuild_queue ORDER BY target_type, target_id")
        .all(),
      r2Keys: [...w.bucket.objects.keys()].sort(),
    };
  }

  async function runCurrent(w, userId, action, formEntries) {
    const row = w.sqlite.prepare("SELECT id, name, role, active_x_user_id FROM user WHERE id = ?").get(userId);
    const wakes = [];
    globalThis.__wakeEnv = () => ({
      [QUEUE_FEATURE_FLAG_NAMES.dispatch]: "1",
      [QUEUE_BINDING_NAMES.notificationWake]: { send: async (payload) => wakes.push(payload) },
      [QUEUE_BINDING_NAMES.staticRebuildWake]: { send: async (payload) => wakes.push(payload) },
    });
    globalThis.__xidBucket = w.bucket;
    globalThis.__xidGuard = async (opts) => {
      assert.equal(opts.feature, "xid_links");
      return {
        ok: true,
        db: drizzle(w.d1),
        user: { id: row.id, name: row.name, role: row.role, active_x_user_id: row.active_x_user_id },
        activeXId: row.active_x_user_id,
        approvedXIds: [],
        hasPendingXRequest: false,
      };
    };
    const form = new FormData();
    for (const [k, v] of formEntries) form.set(k, v);
    const result = await quiet(() => action(form));
    return { result: JSON.parse(JSON.stringify(result)), wakes: wakes.length };
  }

  async function runHono(w, userId, method, path, body, { multipart = false } = {}) {
    const headers = {
      Origin: SITE,
      Cookie: `__Secure-authjs.session-token=tok_${userId}`,
    };
    let reqBody;
    if (multipart) {
      const form = new FormData();
      for (const [k, v] of body) form.set(k, v);
      reqBody = form;
    } else {
      headers["Content-Type"] = "application/json";
      reqBody = JSON.stringify(body);
    }
    const res = await mountedApp.request(
      SITE + path,
      { method, headers, body: reqBody },
      { DB: w.d1, BUCKET: w.bucket, NEXT_PUBLIC_SITE_URL: SITE },
    );
    const json = await res.json();
    assert.equal(res.headers.get("cache-control"), "private, no-store");
    assert.equal(XIdWriteResultSchema.safeParse(json).success, true);
    return { status: res.status, result: json };
  }


  test("SEC-726: SA-098 valid 128-codepoint legacy IDs survive the next Auth.js session", async () => {
    const { resolveSessionUser } = await import("../src/auth/session.ts");
    for (const [label, id] of [
      ["Japanese128", "あ".repeat(128)],
      ["Emoji128", "🌀".repeat(128)],
    ]) {
      const w = world();
      insert(w.sqlite, "x_users", { id, x_name: label, approval_status: "approved" });
      insert(w.sqlite, "x_user_account_links", {
        x_user_id: id, auth_user_id: "u_multi", link_role: "manager",
      });
      const beforeReads = w.d1.stats.reads;
      const beforeBatches = w.d1.stats.batches;
      const thaw = freeze(800);
      let response;
      try {
        response = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: id });
      } finally {
        thaw();
      }
      assert.equal(response.status, 200, label);
      assert.equal(response.result.ok, true, label);
      assert.equal(w.d1.stats.reads - beforeReads, 3, "S3 auth + selected identity + guard");
      assert.equal(w.d1.stats.batches - beforeBatches, 1, "one atomic user+audit batch");
      assert.equal(w.sqlite.prepare('SELECT active_x_user_id FROM "user" WHERE id = ?')
        .get("u_multi").active_x_user_id, id, label);
      const session = await resolveSessionUser(w.d1, "tok_u_multi", { now: 1_800_000_000_000 });
      assert.equal(session?.active_x_user_id, id, "next valid cookie sees the selected Unicode identity");
      assert.equal(w.bucket.ops.puts.length + w.bucket.ops.deletes.length, 0);
    }
  });

  test("SEC-726: unsafe normalized-equal Active X arriving after session read never reports idempotent success", async () => {
    for (const [label, id, raw] of [
      ["prefix over 128 codepoints", "a".repeat(128), "@" + "a".repeat(128)],
      ["trim over 128 codepoints", "b".repeat(128), " " + "b".repeat(128)],
      ["prefix over 512 UTF8 bytes", "🌀".repeat(128), "@" + "🌀".repeat(128)],
    ]) {
      const w = world();
      try {
        insert(w.sqlite, "x_users", { id, x_name: label, approval_status: "approved" });
        insert(w.sqlite, "x_user_account_links", {
          x_user_id: id, auth_user_id: "u_multi", link_role: "manager",
        });
        // Inject a concurrent legacy writer AFTER the actual session SELECT.
        // This isolates SA-098's own boundary even after SEC-713 lands.
        const initial = snapshot(w);
        let afterConcurrentWrite;
        let injected = 0;
        w.d1 = atomicD1(w.sqlite, {
          beforeRead(sql, sqlite) {
            if (!sql.includes('FROM "session" s')) return;
            assert.equal(++injected, 1, "one real session read");
            assert.equal(sqlite.prepare('SELECT active_x_user_id FROM "user" WHERE id = ?')
              .get("u_multi").active_x_user_id, "x_m1", "session starts valid");
            sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?')
              .run(raw, "u_multi");
            afterConcurrentWrite = snapshot(w);
          },
        });
        const reads = w.d1.stats.reads;
        const batches = w.d1.stats.batches;
        const response = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: id });
        assert.equal(response.status, 503, label);
        assert.equal(response.result.ok, false, label);
        assert.equal(response.result.reason, "db_unavailable", label);
        assert.equal(w.d1.stats.reads - reads, 2, "session + selected identity only: " + label);
        assert.equal(w.d1.stats.batches - batches, 0, "no user/audit batch: " + label);
        assert.equal(injected, 1, label);
        assert.ok(afterConcurrentWrite, "external race was exercised");
        const expected = { ...initial, users: initial.users.map((row) =>
          row.id === "u_multi" ? { ...row, active_x_user_id: raw } : row) };
        assert.deepEqual(snapshot(w), afterConcurrentWrite, "no implicit repair, audit or queue: " + label);
        assert.deepEqual(JSON.parse(JSON.stringify(afterConcurrentWrite)), JSON.parse(JSON.stringify(expected)),
          "only the injected external write changed the fixture: " + label);
        assert.equal(w.bucket.ops.puts.length + w.bucket.ops.deletes.length, 0, label);
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("SEC-726 / SEC-713: preexisting unsafe Active X is denied at the applicable reader or writer boundary", async () => {
    // Auth changes cannot be stacked (GIT_WORKFLOW §11). Before #714 is
    // merged, this tests the SA-098 fallback; once its explicit bounded
    // reader contract is present, the SAME mounted test must prove the
    // one-read initial-session denial. Never select expectations from the
    // returned response or silently skip the scenario.
    const session = await import("../src/auth/session.ts");
    const boundedReader = Object.hasOwn(session, "MAX_LEGACY_SESSION_ACTIVE_X_ID_CODEPOINTS");
    if (boundedReader) {
      assert.equal(session.MAX_LEGACY_SESSION_ACTIVE_X_ID_CODEPOINTS, 128);
      assert.equal(session.MAX_LEGACY_SESSION_ACTIVE_X_ID_BYTES, 512);
    }
    for (const [label, id, raw] of [
      ["prefix over 128 codepoints", "a".repeat(128), "@" + "a".repeat(128)],
      ["trim over 128 codepoints", "b".repeat(128), " " + "b".repeat(128)],
      ["prefix over 512 UTF8 bytes", "🌀".repeat(128), "@" + "🌀".repeat(128)],
    ]) {
      const w = world();
      try {
        insert(w.sqlite, "x_users", { id, x_name: label, approval_status: "approved" });
        insert(w.sqlite, "x_user_account_links", {
          x_user_id: id, auth_user_id: "u_multi", link_role: "manager",
        });
        w.sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?')
          .run(raw, "u_multi");
        const before = snapshot(w);
        const reads = w.d1.stats.reads;
        const batches = w.d1.stats.batches;
        const response = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: id });
        assert.equal(response.status, 503, label);
        assert.equal(response.result.ok, false, label);
        assert.equal(response.result.reason, boundedReader ? "database_unavailable" : "db_unavailable", label);
        assert.equal(w.d1.stats.reads - reads, boundedReader ? 1 : 2, "reader or writer boundary: " + label);
        if (boundedReader) assert.ok(w.d1.stats.readSql.every((sql) => sql.includes('FROM "session" s')), "no selected-identity read");
        assert.equal(w.d1.stats.batches - batches, 0, "no user/audit batch: " + label);
        assert.deepEqual(snapshot(w), before, "no implicit repair, audit or queue: " + label);
        assert.equal(w.bucket.ops.puts.length + w.bucket.ops.deletes.length, 0, label);
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("SEC-726: session-safe persisted Active X remains idempotent, including exact 512 UTF8 bytes", async () => {
    for (const [label, id, raw] of [
      ["exact 128 ASCII", "a".repeat(128), "a".repeat(128)],
      ["exact 512 UTF8 bytes", "🌀".repeat(128), "🌀".repeat(128)],
      ["safe legacy spelling", "c".repeat(127), "@" + "C".repeat(127)],
    ]) {
      const w = world();
      try {
        insert(w.sqlite, "x_users", { id, x_name: label, approval_status: "approved" });
        insert(w.sqlite, "x_user_account_links", {
          x_user_id: id, auth_user_id: "u_multi", link_role: "manager",
        });
        w.sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?')
          .run(raw, "u_multi");
        const before = snapshot(w);
        const reads = w.d1.stats.reads;
        const batches = w.d1.stats.batches;
        const response = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: id });
        assert.equal(response.status, 200, label);
        assert.deepEqual(response.result, { ok: true, message: "すでにこの X ID がアクティブです。" }, label);
        const { resolveSessionUser } = await import("../src/auth/session.ts");
        const readsAfterNoOp = w.d1.stats.reads;
        assert.equal(w.d1.stats.reads - reads, 2, "session + selected identity only: " + label);
        assert.equal(w.d1.stats.batches - batches, 0, label);
        assert.deepEqual(snapshot(w), before, "CURRENT safe no-op is unchanged: " + label);
        const nextSession = await resolveSessionUser(w.d1, "tok_u_multi", { now: 1_800_000_000_000 });
        assert.equal(nextSession?.active_x_user_id, raw, "next real session preserves valid legacy spelling: " + label);
        assert.equal(w.d1.stats.reads - readsAfterNoOp, 1, label);
        assert.equal(w.bucket.ops.puts.length + w.bucket.ops.deletes.length, 0, label);
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("SEC-726: oversized, embedded-NUL and normalized-invalid selected X IDs fail before mutation", async () => {
    for (const [label, id] of [
      ["ASCII129", "x".repeat(129)],
      ["Japanese129", "あ".repeat(129)],
      ["Emoji129", "🌀".repeat(129)],
      ["LeadingNul", "\0" + "x".repeat(20)],
      ["EmbeddedNul", "valid\0invalid"],
      ["UnpairedSurrogateAndOverCap", "x".repeat(129) + "\uD800"],
      ["LoneHighSurrogate", "\uD800"],
      ["LoneLowSurrogate", "\uDC00"],
    ]) {
      const w = world();
      insert(w.sqlite, "x_users", { id, x_name: label, approval_status: "approved" });
      insert(w.sqlite, "x_user_account_links", {
        x_user_id: id, auth_user_id: "u_multi", link_role: "owner",
      });
      const before = snapshot(w);
      const beforeBatches = w.d1.stats.batches;
      const response = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: id });
      assert.equal(response.status, 403, label);
      assert.equal(response.result.ok, false, label);
      assert.equal(w.d1.stats.batches - beforeBatches, 0, "zero mutation/audit batches: " + label);
      assert.deepEqual(snapshot(w), before, "preserve linked identity, audit and queues: " + label);
    }
  });

  test("SEC-726: resolved identity requires the exact canonical auth-user link", async () => {
    const canonical = "sec726_link_probe";
    const alias = "sec726_link_alias";
    for (const raw of [canonical, canonical.toUpperCase(), "@" + canonical,
      " " + canonical + " ", "@@" + canonical.toUpperCase()]) {
      for (const viaAlias of raw === canonical ? [false] : [false, true]) {
        const label = JSON.stringify({ raw, viaAlias });
        const w = world();
        try {
          insert(w.sqlite, "x_users", { id: raw, x_name: "Link probe", approval_status: "approved" });
          insert(w.sqlite, "x_user_account_links", {
            x_user_id: raw, auth_user_id: "u_multi", link_role: "manager",
          });
          if (viaAlias) insert(w.sqlite, "x_user_aliases", { alias_x_id: alias, x_user_id: raw });
          // A normalized-equal legacy selection must not turn a noncanonical
          // membership row into an exact canonical link, even on a no-op.
          w.sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?')
            .run(raw, "u_multi");
          const requested = viaAlias ? alias : canonical;
          const before = snapshot(w);
          const legacy = await runCurrent(w, "u_multi", current.setActiveXId, [["x_user_id", requested]]);
          const expected = raw === canonical
            ? { ok: true, message: "すでにこの X ID がアクティブです。" }
            : { ok: false, message: "この X ID は現在のアカウントに紐づいていません。" };
          assert.deepEqual(legacy.result, expected, label + " CURRENT exact membership");
          assert.equal(legacy.wakes, 0, label);
          assert.deepEqual(snapshot(w), before, label + " CURRENT no writes");
          const reads = w.d1.stats.reads, batches = w.d1.stats.batches;
          let received;
          const prepare = w.d1.prepare.bind(w.d1);
          w.d1.prepare = (statement) => {
            const stmt = prepare(statement);
            if (!statement.includes("AS linked_approval_status")) return stmt;
            const bind = stmt.bind.bind(stmt);
            stmt.bind = (...args) => {
              const bound = bind(...args);
              const first = bound.first.bind(bound);
              bound.first = async () => {
                received = await first();
                return received;
              };
              return bound;
            };
            return stmt;
          };
          const response = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: requested });
          assert.equal(received?.resolved_x_user_id, canonical, label + " identity resolves");
          assert.equal(received?.linked_approval_status, raw === canonical ? "approved" : null, label);
          assert.equal(response.status, raw === canonical ? 200 : 403, label);
          assert.deepEqual(response.result, legacy.result, label + " parity");
          assert.equal(w.d1.stats.reads - reads, 2, label + " session + identity");
          assert.equal(w.d1.stats.batches - batches, 0, label + " no mutation/audit");
          assert.deepEqual(snapshot(w), before, label + " no stored state change");
          assert.equal(w.bucket.ops.puts.length + w.bucket.ops.deletes.length, 0, label);
        } finally {
          w.sqlite.close();
        }
      }
    }
  });

  // CURRENT SQL candidate selection and final JS normalization are separate.
  // These cases require identical final authorization, not just a matching
  // SQL-normalized ID. Every approved case is an exact direct no-op so the
  // regression does not also depend on the separate alias-write semantics.
  test("SEC-726: SQL candidate selection preserves CURRENT final identity decisions", async (t) => {
    const canonical = "sec726_norm_target";
    const alias = "sec726_norm_alias";
    const other = "sec726_norm_other";
    const cases = [
      { name: "exact direct", ids: [canonical], aliases: [], request: canonical, active: canonical, linked: true, ok: true },
      { name: "post-prefix-space direct candidate", ids: [canonical, "@ " + canonical], aliases: [], request: canonical, active: canonical, linked: true, ok: true },
      { name: "post-prefix-space alias ignored beside direct", ids: [canonical, other], aliases: [["@ " + canonical, other]], request: canonical, active: canonical, linked: true, ok: true },
      { name: "post-prefix-space alias alone", ids: [canonical], aliases: [["@ " + alias, canonical]], request: alias, active: canonical, linked: true, ok: false },
      { name: "multiple-at post-prefix-space alias", ids: [canonical], aliases: [["@@ " + alias, canonical]], request: alias, active: canonical, linked: true, ok: false },
      { name: "joined alias target is ambiguous after JS normalization", ids: [canonical, "@ " + canonical], aliases: [[alias, canonical]], request: alias, active: canonical, linked: true, ok: false },
      { name: "exact account membership still required", ids: [canonical], aliases: [["@ " + alias, canonical]], request: alias, active: "x_free", linked: false, ok: false },
      { name: "absent alias", ids: [canonical], aliases: [], request: alias, active: canonical, linked: true, ok: false },
      // SQL discovery still uses the legacy expression; the final JS
      // decision recognizes these leading whitespace spellings of a target.
      ...["\t", "\u00a0", "\ufeff"].flatMap((space, i) => [
        { name: "direct plus whitespace target " + i, ids: [canonical, space + canonical], aliases: [[canonical, space + canonical]], request: canonical, active: canonical, linked: true, ok: true },
        { name: "multiple alias rows same JS target " + i, ids: [canonical, space + canonical], aliases: [[canonical, canonical], [canonical, space + canonical]], request: canonical, active: canonical, linked: true, ok: true },
      ]),
      { name: "multiple different targets", ids: [canonical, other], aliases: [[canonical, canonical], [canonical, other]], request: canonical, active: canonical, linked: true, ok: false },
    ];
    for (const fixture of cases) {
      await t.test(fixture.name, async () => {
        const w = world();
        try {
          for (const id of fixture.ids) {
            insert(w.sqlite, "x_users", { id, x_name: "Normalization probe", approval_status: "approved" });
          }
          for (const [aliasId, targetId] of fixture.aliases) {
            insert(w.sqlite, "x_user_aliases", { alias_x_id: aliasId, x_user_id: targetId });
          }
          if (fixture.linked) insert(w.sqlite, "x_user_account_links", {
            x_user_id: canonical, auth_user_id: "u_multi", link_role: "manager",
          });
          w.sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?').run(fixture.active, "u_multi");
          assert.deepEqual(w.sqlite.prepare("PRAGMA foreign_key_check").all(), []);
          const before = snapshot(w);
          const expected = fixture.ok
            ? { ok: true, message: "すでにこの X ID がアクティブです。" }
            : { ok: false, message: "この X ID は現在のアカウントに紐づいていません。" };
          const legacy = await runCurrent(w, "u_multi", current.setActiveXId, [["x_user_id", fixture.request]]);
          assert.deepEqual(legacy.result, expected, "CURRENT final resolution");
          assert.equal(legacy.wakes, 0);
          assert.deepEqual(snapshot(w), before, "CURRENT no mutation");
          const reads = w.d1.stats.reads, batches = w.d1.stats.batches;
          const response = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: fixture.request });
          assert.equal(w.d1.stats.reads - reads, 2, "session + identity");
          assert.equal(w.d1.stats.batches - batches, 0, "no mutation or audit batch");
          assert.deepEqual(snapshot(w), before, "no user/identity/audit/queue changes");
          assert.equal(w.bucket.ops.puts.length + w.bucket.ops.deletes.length, 0);
          assert.equal(response.status, fixture.ok ? 200 : 403, "TARGET status parity");
          assert.deepEqual(response.result, expected, "TARGET result parity");
        } finally {
          w.sqlite.close();
        }
      });
    }
  });

  test("SEC-726: SA-098 update fences exact approved membership after audit preparation", async (t) => {
    const cases = [
      ["unchanged", "", true],
      ["manager remains linked", "UPDATE x_user_account_links SET link_role='manager' WHERE auth_user_id='u_multi' AND x_user_id='x_free'", true],
      ["selected link deleted", "DELETE FROM x_user_account_links WHERE auth_user_id='u_multi' AND x_user_id='x_free'", false],
      ["selected X becomes pending", "UPDATE x_users SET approval_status='pending' WHERE id='x_free'", false],
      ["other account owns selected X", "DELETE FROM x_user_account_links WHERE auth_user_id='u_multi' AND x_user_id='x_free'; INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES ('u_other','x_free','owner')", false],
      ["competing user row", "UPDATE user SET name='Competing' WHERE id='u_multi'", false],
    ];
    for (const [label, change, allowed] of cases) {
      await t.test(label, async () => {
        const w = world();
        const originalBatch = w.d1.batch.bind(w.d1);
        let competing;
        let calls = 0;
        const readsBefore = w.d1.stats.reads;
        w.d1.batch = async (statements) => {
          calls++;
          // The selected identity and strict audit actor pair have already
          // been loaded. This competing write is outside the impending batch.
          if (change) w.sqlite.exec(change);
          competing = snapshot(w);
          return originalBatch(statements);
        };
        const thaw = freeze(1600);
        try {
          const response = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: "x_free" });
          assert.equal(calls, 1, "reached mutation batch after preparation");
          assert.equal(w.d1.stats.reads - readsBefore, 3, "no added pre-read");
          assert.equal(w.d1.stats.batches, 1);
          if (allowed) {
            assert.equal(response.status, 200);
            assert.equal(response.result.ok, true);
            assert.equal(w.sqlite.prepare("SELECT active_x_user_id FROM user WHERE id='u_multi'").get().active_x_user_id, "x_free");
            assert.equal(snapshot(w).audits.length, competing.audits.length + 1);
          } else {
            assert.equal(response.status, 500);
            assert.deepEqual(response.result, { ok: false, message: "アクティブ X ID の変更に失敗しました。再読み込みしてお試しください。" });
            assert.deepEqual(snapshot(w), competing, "competing commit retained, no new mutation or audit");
            assert.equal(w.sqlite.prepare("SELECT active_x_user_id FROM user WHERE id='u_multi'").get().active_x_user_id, "x_m1");
            if (label === "competing user row") {
              assert.equal(w.sqlite.prepare("SELECT name FROM user WHERE id='u_multi'").get().name, "Competing");
            }
          }
          assert.equal(w.bucket.ops.puts.length + w.bucket.ops.deletes.length, 0);
        } finally {
          thaw();
          w.sqlite.close();
        }
      });
    }
  });

  test("SEC-726: proof whitespace replacement cannot splice malformed UTF-8", async () => {
    const w = world();
    try {
      w.sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?').run("x_free", "u_multi");
      const before = snapshot(w);
      const reads = w.d1.stats.reads, batches = w.d1.stats.batches;
      let query = null;
      let identityError = null;
      let identityBinds = null;
      const prepare = w.d1.prepare.bind(w.d1);
      w.d1.prepare = (sql) => {
        if (!/\bresolution_scope\s+AS\s+(?:MATERIALIZED\s+)?\(/.test(sql)) return prepare(sql);
        query = sql;
        // Synthetic migrated-schema fixture only. The production handler
        // intentionally returns a fixed private error rather than DB text.
        try {
          const statement = prepare(sql);
          const bind = statement.bind.bind(statement);
          statement.bind = (...values) => {
            identityBinds = values.length;
            try {
              const bound = bind(...values);
              const first = bound.first.bind(bound);
              bound.first = async (...args) => {
                try { return await first(...args); }
                catch (error) { identityError = error; throw error; }
              };
              return bound;
            } catch (error) { identityError = error; throw error; }
          };
          return statement;
        } catch (error) { identityError = error; throw error; }
      };
      const response = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: "x_free" });
      assert.ifError(identityError);
      assert.equal(identityBinds, 4, "complete selected-identity statement bind arity");
      assert.equal(response.status, 200);
      assert.equal(response.result.ok, true);
      assert.equal(w.d1.stats.reads - reads, 2);
      assert.equal(w.d1.stats.batches - batches, 0);
      assert.deepEqual(snapshot(w), before);
      assert.equal(typeof query, "string");
      // Execute the actual route's proof CTE, substituting only its candidate
      // input so malformed TEXT bytes never have to cross the JS/D1 boundary.
      const start = query.indexOf("resolution_proof_stage_1 AS MATERIALIZED (");
      const end = query.indexOf("direct_matches AS (", start);
      assert.ok(start >= 0 && end > start);
      const scopeCte = query.slice(start, end).trim().replace(/,$/, "");
      const proof = w.sqlite.prepare("WITH resolution_proof_inputs(value) AS (VALUES (CAST(? AS TEXT))), " +
        scopeCte + " SELECT exact_scope FROM resolution_scope");
      const spaces = Array.from("\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff",
        space => Buffer.from(space));
      const fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      let spliceCases = 0;
      for (let i = 1; i < spaces.length; i++) {
        for (let j = 0; j < i; j++) {
          for (let split = 1; split < spaces[i].length; split++) {
            const raw = Buffer.concat([spaces[i].subarray(0, split), spaces[j],
              spaces[i].subarray(split), Buffer.from("alpha")]);
            assert.throws(() => fatal.decode(raw), TypeError);
            assert.equal(proof.get(raw, 1).exact_scope, 0, raw.toString("hex"));
            spliceCases++;
          }
        }
      }
      assert.equal(spliceCases, 342);
      for (const space of spaces) {
        const raw = Buffer.concat([space, Buffer.from("@alpha"), space]);
        assert.equal(proof.get(raw, 1).exact_scope, 1);
      }
      assert.equal(proof.get(Buffer.from("alpha"), 1).exact_scope, 1);
      assert.equal(proof.get(Buffer.from("alpha"), 0).exact_scope, 0);
      assert.equal(proof.get(Buffer.from("a\0b"), 1).exact_scope, 0);
      assert.equal(proof.get(Buffer.alloc(512, 97), 1).exact_scope, 1);
      assert.equal(proof.get(Buffer.alloc(513, 97), 1).exact_scope, 0);
    } finally {
      w.sqlite.close();
    }
  });

  test("SEC-726: a short approved alias to an oversized target is bounded in the SQL D1 row", async () => {
    const w = world();
    const unsafe = "🌀".repeat(129);
    insert(w.sqlite, "x_users", { id: unsafe, x_name: "Legacy", approval_status: "approved" });
    insert(w.sqlite, "x_user_account_links", {
      x_user_id: unsafe, auth_user_id: "u_multi", link_role: "manager",
    });
    insert(w.sqlite, "x_user_aliases", { alias_x_id: "safe_short_alias", x_user_id: unsafe });
    let boundedRead = 0;
    const prepare = w.d1.prepare.bind(w.d1);
    w.d1.prepare = (sql) => {
      const stmt = prepare(sql);
      if (!sql.includes("AS resolved_x_user_id")) return stmt;
      assert.match(sql, /bounded_resolved AS/);
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (...values) => {
        const bound = bind(...values);
        const first = bound.first.bind(bound);
        bound.first = async () => {
          const row = await first();
          boundedRead++;
          assert.equal(row?.resolved_x_user_id, null,
            "D1 must not project an oversized alias target to JS");
          assert.equal(row?.linked_approval_status, null,
            "unsafe target cannot be authorized through its short alias");
          assert.ok(Buffer.byteLength(JSON.stringify(row)) < 64 * 1024);
          assert.ok(!JSON.stringify(row).includes(unsafe));
          return row;
        };
        return bound;
      };
      return stmt;
    };
    const before = snapshot(w);
    const beforeBatches = w.d1.stats.batches;
    const response = await runHono(w, "u_multi", "POST", "/api/xid/active", {
      x_user_id: "safe_short_alias",
    });
    assert.equal(boundedRead, 1, "exactly one inspected identity SELECT");
    assert.equal(response.status, 403);
    assert.equal(w.d1.stats.batches - beforeBatches, 0);
    assert.deepEqual(snapshot(w), before, "no user, audit, queue or X-link mutation");
  });

  test("SEC-726: valid short alias remains authorized; TOS and origin failures do not mutate", async () => {
    const valid = "🌀".repeat(128);
    const w = world();
    insert(w.sqlite, "x_users", { id: valid, x_name: "Legacy valid", approval_status: "approved" });
    insert(w.sqlite, "x_user_account_links", {
      x_user_id: valid, auth_user_id: "u_multi", link_role: "manager",
    });
    insert(w.sqlite, "x_user_aliases", { alias_x_id: "legacy_alias", x_user_id: valid });

    const before = snapshot(w);
    w.sqlite.prepare('UPDATE "user" SET is_tos_accepted = 0 WHERE id = ?').run("u_multi");
    const noTos = snapshot(w);
    const deniedTos = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: "legacy_alias" });
    assert.equal(deniedTos.result.ok, false);
    assert.deepEqual(snapshot(w), noTos, "ToS denial must not mutate");
    w.sqlite.prepare('UPDATE "user" SET is_tos_accepted = 1 WHERE id = ?').run("u_multi");
    assert.deepEqual(snapshot(w), before);

    // A valid alias must not bypass the existing CostGuard release gate.
    w.sqlite.prepare("UPDATE system_settings SET operation_mode = ? WHERE id = 'default'")
      .run("maintenance");
    const deniedCost = await runHono(w, "u_multi", "POST", "/api/xid/active", {
      x_user_id: "legacy_alias",
    });
    assert.equal(deniedCost.status, 503, "maintenance mode must block SA-098");
    assert.equal(deniedCost.result.ok, false);
    assert.deepEqual(snapshot(w), before, "CostGuard denial has no user/audit/queue mutation");
    w.sqlite.prepare("UPDATE system_settings SET operation_mode = ? WHERE id = 'default'")
      .run("normal");

    const crossOrigin = await mountedApp.request(
      SITE + "/api/xid/active",
      { method: "POST", headers: {
        Origin: "https://attacker.example",
        Cookie: "__Secure-authjs.session-token=tok_u_multi",
        "Content-Type": "application/json",
      }, body: JSON.stringify({ x_user_id: "legacy_alias" }) },
      { DB: w.d1, BUCKET: w.bucket, NEXT_PUBLIC_SITE_URL: SITE },
    );
    assert.equal(crossOrigin.status, 403);
    assert.deepEqual(snapshot(w), before, "origin denial must not mutate");

    const batchBefore = w.d1.stats.batches;
    const thaw = freeze(1000);
    let result;
    try {
      result = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: "legacy_alias" });
    } finally {
      thaw();
    }
    assert.equal(result.status, 200, "valid alias preserves CURRENT linked approval");
    assert.equal(w.d1.stats.batches - batchBefore, 1);
    assert.equal(w.sqlite.prepare('SELECT active_x_user_id FROM "user" WHERE id = ?')
      .get("u_multi").active_x_user_id, valid);
  });

  test("SEC-726 / S3: selected identity read preserves the full canonical user row field order", async () => {
    const w = world();
    const expected = w.sqlite.prepare('PRAGMA table_info("user")').all().map((r) => r.name);
    let observed = 0;
    const oldPrepare = w.d1.prepare.bind(w.d1);
    w.d1.prepare = (sql) => {
      const stmt = oldPrepare(sql);
      if (!sql.includes("AS invalid_gate_snapshot") ||
          !sql.includes("AS linked_approval_status")) return stmt;
      const oldBind = stmt.bind.bind(stmt);
      stmt.bind = (...args) => {
        const bound = oldBind(...args);
        const oldFirst = bound.first.bind(bound);
        bound.first = async () => {
          const row = await oldFirst();
          observed++;
          assert.equal(row?.invalid_gate_snapshot, 0);
          assert.deepEqual(Object.keys(row).filter((k) => expected.includes(k)), expected,
            "audit before_json must retain all canonical user columns in the original order");
          assert.equal(row?.id, "u_owner");
          return row;
        };
        return bound;
      };
      return stmt;
    };
    const response = await runHono(w, "u_owner", "POST", "/api/xid/active", {
      x_user_id: "x_owner",
    });
    assert.equal(response.status, 200);
    assert.equal(observed, 1);
  });

  test("SEC-726 / S3: oversized or wrong-type actor and CostGuard fields fail before the D1 wire and mutation", async () => {
    const huge = "\u0001".repeat(180_000);
    for (const [label, mutate, nullColumn] of [
      ["active x icon", (w) => w.sqlite.prepare(
        'UPDATE x_users SET icon_url = ? WHERE id = ?').run(huge, "x_owner"),
        "actor_x_icon_url"],
      ["CostGuard flags JSON", (w) => w.sqlite.prepare(
        'UPDATE system_settings SET disabled_features_json = ? WHERE id = ?')
        .run(huge, "default"), "cg_disabled_features_json"],
      ["invalid numeric audit config", (w) => w.sqlite.prepare(
        'UPDATE system_settings SET audit_normal_retention_days = ? WHERE id = ?')
        .run("not-an-integer", "default"), "cg_audit_normal_retention_days"],
    ]) {
      const w = world();
      mutate(w);
      // Keep the oversized actor rejection on an actual mutation, where the
      // complete audit snapshot is required. Other invalid fields are still
      // rejected even for an exact no-op.
      let requested = "x_owner";
      if (label === "active x icon") {
        requested = "x_new_owner_target";
        insert(w.sqlite, "x_users", { id: requested, x_name: "New target", approval_status: "approved" });
        insert(w.sqlite, "x_user_account_links", { auth_user_id: "u_owner", x_user_id: requested, link_role: "manager" });
      }
      const before = snapshot(w);
      const beforeBatches = w.d1.stats.batches;
      const beforeReads = w.d1.stats.reads;
      let inspected = 0;
      const prepare = w.d1.prepare.bind(w.d1);
      w.d1.prepare = (sql) => {
        const stmt = prepare(sql);
        if (!sql.includes("AS invalid_gate_snapshot") ||
            !sql.includes("AS linked_approval_status")) return stmt;
        const bind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = bind(...args);
          const first = bound.first.bind(bound);
          bound.first = async () => {
            const row = await first();
            inspected++;
            assert.equal(row?.invalid_gate_snapshot, 1, label);
            assert.equal(row?.[nullColumn], null,
              label + " must be NULL before D1 materializes the first row");
            const json = JSON.stringify(row);
            assert.ok(Buffer.byteLength(json) < 64 * 1024,
              label + " stays below first-row D1 response limit");
            assert.ok(!json.includes(huge.slice(0, 256)),
              label + " cannot leak the unbounded raw value to JS");
            return row;
          };
          return bound;
        };
        return stmt;
      };
      const response = await runHono(w, "u_owner", "POST", "/api/xid/active", {
        x_user_id: requested,
      });
      assert.equal(inspected, 1, label);
      assert.equal(response.status, 503, label);
      assert.equal(response.result.ok, false, label);
      assert.equal(w.d1.stats.reads - beforeReads, 2,
        label + " session + one bounded identity first row, no extra reads");
      assert.equal(w.d1.stats.batches, beforeBatches, label + " no update/audit batch");
      assert.deepEqual(snapshot(w), before, label + " no stored state change");
    }
  });

  test("SEC-726: direct no-op can omit oversized TEXT actor snapshot fields only, never authorization or mutation data", async () => {
    const longUrl = "https://cdn.example/" + "x".repeat(2100);
    const hugeControls = "\u0001".repeat(180_000);
    const cases = [
      { label: "actor name 768 ASCII bytes", icon: "https://cdn.example/icon", actorName: "n".repeat(768), invalid: 0, status: 200, current: true },
      { label: "actor name 769 ASCII bytes", icon: "https://cdn.example/icon", actorName: "n".repeat(769), nameOmitted: 1, invalid: 0, status: 200, current: true },
      { label: "actor name 768 UTF-8 bytes", icon: "https://cdn.example/icon", actorName: "\u754c".repeat(256), invalid: 0, status: 200, current: true },
      { label: "actor name 771 UTF-8 bytes", icon: "https://cdn.example/icon", actorName: "\u754c".repeat(257), nameOmitted: 1, invalid: 0, status: 200, current: true },
      { label: "actor name 768 emoji UTF-8 bytes", icon: "https://cdn.example/icon", actorName: "\u{1f642}".repeat(192), invalid: 0, status: 200, current: true },
      { label: "actor name 772 emoji UTF-8 bytes", icon: "https://cdn.example/icon", actorName: "\u{1f642}".repeat(193), nameOmitted: 1, invalid: 0, status: 200, current: true },
      { label: "all oversized actor fields exact", icon: longUrl, actorImage: longUrl, actorName: hugeControls, omitted: 1, actorImageOmitted: 1, nameOmitted: 1, invalid: 0, status: 200, current: true },
      { label: "actor name oversized raw NUL exact", icon: "https://cdn.example/icon", actorName: "x\0" + "y".repeat(768), nameOmitted: 1, invalid: 0, status: 200, current: true },
      { label: "actor name BLOB remains invalid", icon: "https://cdn.example/icon", actorName: Buffer.alloc(769, 120), nameInvalid: true, invalid: 1, status: 503, reason: "db_unavailable" },
      { label: "actor name on different target is not exempt", icon: "https://cdn.example/icon", actorName: "n".repeat(769), nameInvalid: true, invalid: 1, status: 503, requested: "x_new_owner_target",
        change: w => {
          insert(w.sqlite, "x_users", { id: "x_new_owner_target", x_name: "New target", approval_status: "approved" });
          insert(w.sqlite, "x_user_account_links", { auth_user_id: "u_owner", x_user_id: "x_new_owner_target", link_role: "manager" });
        } },
      { label: "actor name alias-only is not exempt", icon: "https://cdn.example/icon", actorName: "n".repeat(769), nameInvalid: true, invalid: 1, status: 503, requested: "x_owner_alias",
        change: w => insert(w.sqlite, "x_user_aliases", { alias_x_id: "x_owner_alias", x_user_id: "x_owner" }) },
      { label: "actor name omission still denies TOS", icon: "https://cdn.example/icon", actorName: "n".repeat(769), nameOmitted: 1, invalid: 0, status: 403, reason: "tos_required",
        change: w => w.sqlite.exec('UPDATE "user" SET is_tos_accepted = 0 WHERE id = \'u_owner\'') },
      { label: "actor name omission still denies CostGuard", icon: "https://cdn.example/icon", actorName: "n".repeat(769), nameOmitted: 1, invalid: 0, status: 503, reason: "cost_guard_blocked",
        change: w => w.sqlite.prepare("UPDATE system_settings SET disabled_features_json = ? WHERE id = 'default'").run(JSON.stringify(["xid_links"])) },
      { label: "actor name omission still requires link", icon: "https://cdn.example/icon", actorName: "n".repeat(769), nameOmitted: 1, invalid: 0, status: 403,
        change: w => w.sqlite.exec("DELETE FROM x_user_account_links WHERE auth_user_id = 'u_owner' AND x_user_id = 'x_owner'") },
      { label: "actor name omission still requires approval", icon: "https://cdn.example/icon", actorName: "n".repeat(769), nameOmitted: 1, invalid: 0, status: 403,
        change: w => w.sqlite.exec("UPDATE x_users SET approval_status = 'pending' WHERE id = 'x_owner'") },
      { label: "ordinary exact", icon: "https://cdn.example/icon", omitted: 0, invalid: 0, status: 200, current: true },
      { label: "valid long exact", icon: longUrl, omitted: 1, invalid: 0, status: 200, current: true },
      { label: "valid long actor image exact", icon: "https://cdn.example/icon", actorImage: longUrl, actorImageOmitted: 1, invalid: 0, status: 200, current: true },
      { label: "both oversized actor fields exact", icon: longUrl, actorImage: longUrl, omitted: 1, actorImageOmitted: 1, invalid: 0, status: 200, current: true },
      { label: "actor image BLOB remains invalid", icon: "https://cdn.example/icon", actorImage: Buffer.alloc(8, 120), actorImageInvalid: true, invalid: 1, status: 503, reason: "db_unavailable" },
      { label: "actor image on different target is not exempt", icon: "https://cdn.example/icon", actorImage: longUrl, actorImageInvalid: true, invalid: 1, status: 503, requested: "x_new_owner_target",
        change: w => {
          insert(w.sqlite, "x_users", { id: "x_new_owner_target", x_name: "New target", approval_status: "approved" });
          insert(w.sqlite, "x_user_account_links", { auth_user_id: "u_owner", x_user_id: "x_new_owner_target", link_role: "manager" });
        } },
      { label: "actor image alias-only is not exempt", icon: "https://cdn.example/icon", actorImage: longUrl, actorImageInvalid: true, invalid: 1, status: 503, requested: "x_owner_alias",
        change: w => insert(w.sqlite, "x_user_aliases", { alias_x_id: "x_owner_alias", x_user_id: "x_owner" }) },
      { label: "oversized controls exact no-op", icon: hugeControls, omitted: 1, invalid: 0, status: 200, current: true },
      { label: "BLOB still invalid", icon: Buffer.alloc(8, 120), omitted: 0, iconInvalid: true, invalid: 1, status: 503, reason: "db_unavailable" },
      { label: "TOS still denied", icon: longUrl, omitted: 1, actorImage: longUrl, actorImageOmitted: 1, invalid: 0, status: 403, reason: "tos_required",
        change: w => w.sqlite.exec('UPDATE "user" SET is_tos_accepted = 0 WHERE id = \'u_owner\'') },
      { label: "CostGuard still denied", icon: longUrl, omitted: 1, actorImage: longUrl, actorImageOmitted: 1, invalid: 0, status: 503, reason: "cost_guard_blocked",
        change: w => w.sqlite.prepare("UPDATE system_settings SET disabled_features_json = ? WHERE id = 'default'").run(JSON.stringify(["xid_links"])) },
      { label: "link still required", icon: longUrl, omitted: 1, invalid: 0, status: 403,
        change: w => w.sqlite.exec("DELETE FROM x_user_account_links WHERE auth_user_id = 'u_owner' AND x_user_id = 'x_owner'") },
      { label: "approval still required", icon: longUrl, omitted: 1, invalid: 0, status: 403,
        change: w => w.sqlite.exec("UPDATE x_users SET approval_status = 'pending' WHERE id = 'x_owner'") },
      { label: "other audit field still invalid", icon: longUrl, omitted: 1, invalid: 1, status: 503, reason: "db_unavailable",
        change: w => w.sqlite.prepare('UPDATE "user" SET email = ? WHERE id = ?').run("e".repeat(513), "u_owner") },
      { label: "alias-only not exempt", icon: longUrl, omitted: 0, iconInvalid: true, invalid: 1, status: 503, reason: "db_unavailable", requested: "x_owner_alias",
        change: w => insert(w.sqlite, "x_user_aliases", { alias_x_id: "x_owner_alias", x_user_id: "x_owner" }) },
    ];
    for (const fixture of cases) {
      const w = world();
      try {
        w.sqlite.prepare("UPDATE x_users SET icon_url = ? WHERE id = ?").run(fixture.icon, "x_owner");
        if (fixture.actorImage !== undefined) {
          w.sqlite.prepare('UPDATE "user" SET image = ? WHERE id = ?').run(fixture.actorImage, "u_owner");
        }
        if (fixture.actorName !== undefined) {
          w.sqlite.prepare("UPDATE x_users SET x_name = ? WHERE id = ?").run(fixture.actorName, "x_owner");
        }
        fixture.change?.(w);
        const before = snapshot(w);
        let receipt;
        const prepare = w.d1.prepare.bind(w.d1);
        w.d1.prepare = (statement) => {
          const stmt = prepare(statement);
          if (!statement.includes("AS actor_icon_omitted")) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...args) => {
            const bound = bind(...args);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              receipt = row;
              return row;
            };
            return bound;
          };
          return stmt;
        };
        const reads = w.d1.stats.reads;
        const batches = w.d1.stats.batches;
        const response = await runHono(w, "u_owner", "POST", "/api/xid/active", {
          x_user_id: fixture.requested ?? "x_owner",
        });
        assert.equal(response.status, fixture.status, fixture.label);
        assert.equal(receipt?.actor_icon_omitted, fixture.omitted ?? 0, fixture.label);
        assert.equal(receipt?.actor_name_omitted, fixture.nameOmitted ?? 0, fixture.label);
        if (fixture.nameOmitted || fixture.nameInvalid) assert.equal(receipt.actor_x_name, null, fixture.label);
        else if (fixture.actorName !== undefined) assert.equal(receipt.actor_x_name, fixture.actorName, fixture.label);
        assert.equal(receipt?.actor_user_image_omitted, fixture.actorImageOmitted ?? 0, fixture.label);
        assert.equal(receipt?.invalid_gate_snapshot, fixture.invalid, fixture.label);
        if (fixture.omitted || fixture.iconInvalid) assert.equal(receipt.actor_x_icon_url, null, fixture.label);
        else assert.equal(receipt.actor_x_icon_url, fixture.icon, fixture.label);
        if (fixture.actorImageOmitted || fixture.actorImageInvalid) assert.equal(receipt.image, null, fixture.label);
        else if (fixture.actorImage !== undefined) assert.deepEqual(receipt.image, fixture.actorImage, fixture.label);
        assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 64 * 1024, fixture.label);
        if (fixture.status === 200) {
          assert.deepEqual(response.result, { ok: true, message: "すでにこの X ID がアクティブです。" }, fixture.label);
        } else {
          assert.equal(response.result.ok, false, fixture.label);
          if (fixture.reason) assert.equal(response.result.reason, fixture.reason, fixture.label);
        }
        assert.equal(w.d1.stats.reads - reads, 2, fixture.label);
        assert.equal(w.d1.stats.batches - batches, 0, fixture.label);
        if (fixture.actorName !== undefined) {
          // node:sqlite returns a Uint8Array for BLOB, not the bound Buffer,
          // and may truncate TEXT at raw NUL. Compare persisted storage bytes.
          const stored = w.sqlite.prepare(
            "SELECT typeof(x_name) AS kind, hex(CAST(x_name AS BLOB)) AS hex FROM x_users WHERE id = ?",
          ).get("x_owner");
          assert.equal(stored.kind, typeof fixture.actorName === "string" ? "text" : "blob", fixture.label);
          assert.equal(stored.hex, Buffer.from(fixture.actorName).toString("hex").toUpperCase(), fixture.label);
        }
        assert.deepEqual(snapshot(w), before, fixture.label);
        assert.equal(w.bucket.ops.puts.length + w.bucket.ops.deletes.length, 0, fixture.label);
        if (fixture.current) {
          const legacy = await runCurrent(w, "u_owner", current.setActiveXId, [["x_user_id", "x_owner"]]);
          assert.deepEqual(legacy.result, response.result, fixture.label);
          assert.equal(legacy.wakes, 0, fixture.label);
          assert.deepEqual(snapshot(w), before, fixture.label);
        }
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("SEC-726 / S3: valid SA-019 full WRITE_FEATURE_KEYS JSON (>768B) and SA-018 xid_links override remain permitted", async () => {
    const nonXidDisabledJson = JSON.stringify(WRITE_FEATURE_KEYS.filter((k) => k !== "xid_links"));
    const allDisabledJson = JSON.stringify(WRITE_FEATURE_KEYS);
    assert.ok(Buffer.byteLength(nonXidDisabledJson) > 768,
      "42 non-xid_links WRITE_FEATURE_KEYS must exceed the old 768-byte cap");
    assert.ok(Buffer.byteLength(allDisabledJson) > 768,
      "all 43 WRITE_FEATURE_KEYS must exceed the old 768-byte cap");

    // (a) 42 non-xid_links features disabled (912B): xid_links remains enabled -> 200 OK
    {
      const w = world();
      w.sqlite.prepare("UPDATE system_settings SET disabled_features_json = ? WHERE id = 'default'")
        .run(nonXidDisabledJson);
      const thaw = freeze(900);
      let res;
      try {
        res = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: "x_free" });
      } finally {
        thaw();
      }
      assert.equal(res.status, 200);
      assert.equal(res.result.ok, true);
      assert.equal(w.sqlite.prepare('SELECT active_x_user_id FROM "user" WHERE id = ?')
        .get("u_multi").active_x_user_id, "x_free");
    }

    // (b) All 43 features disabled (924B): without override -> 503 cost_guard_blocked (never db_unavailable);
    //     with active SA-018 ["xid_links"] override -> 200 OK
    {
      const w = world();
      w.sqlite.prepare("UPDATE system_settings SET disabled_features_json = ? WHERE id = 'default'")
        .run(allDisabledJson);
      const before = snapshot(w);
      const thaw1 = freeze(910);
      let blocked;
      try {
        blocked = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: "x_free" });
      } finally {
        thaw1();
      }
      assert.equal(blocked.status, 503);
      assert.equal(blocked.result.ok, false);
      assert.equal(blocked.result.reason, "cost_guard_blocked");
      assert.deepEqual(snapshot(w), before, "full CostGuard lockdown must not mutate");

      w.sqlite.prepare(
        "UPDATE system_settings SET cost_guard_exception_until = ?, cost_guard_exception_features_json = ? WHERE id = 'default'",
      ).run(1_800_000_900, JSON.stringify(["xid_links"]));
      const thaw2 = freeze(920);
      let allowed;
      try {
        allowed = await runHono(w, "u_multi", "POST", "/api/xid/active", { x_user_id: "x_free" });
      } finally {
        thaw2();
      }
      assert.equal(allowed.status, 200);
      assert.equal(allowed.result.ok, true);
      assert.equal(w.sqlite.prepare('SELECT active_x_user_id FROM "user" WHERE id = ?')
        .get("u_multi").active_x_user_id, "x_free");
    }
  });

  test("SA-098, SA-102..105 full differential parity vs CURRENT on real migrated schema (3 D1 pre-reads + 1 batch)", async () => {
    const a = world();
    const b = world();

    // 1. SA-098: u_multi switches active X from x_m1 to x_free
    {
      const readsBefore = b.d1.stats.reads;
      const batchesBefore = b.d1.stats.batches;
      const t1 = freeze(0);
      const cur = await runCurrent(a, "u_multi", current.setActiveXId, [["x_user_id", "x_free"]]);
      t1();
      const t2 = freeze(0);
      const hon = await runHono(b, "u_multi", "POST", "/api/xid/active", { x_user_id: "x_free" });
      t2();
      assert.equal(hon.status, 200);
      assert.deepEqual(hon.result, cur.result);
      assert.deepEqual(snapshot(b), snapshot(a));
      assert.equal(b.d1.stats.reads - readsBefore, 3, "SA-098 real session uses 3 D1 pre-reads");
      assert.equal(b.d1.stats.batches - batchesBefore, 1, "SA-098 uses 1 atomic batch");
    }

    // 2. SA-102: u_owner updates x_owner profile (DOCUMENTED DIFFERENCE D-0603-1: wake 0 vs CURRENT 1)
    {
      const readsBefore = b.d1.stats.reads;
      const batchesBefore = b.d1.stats.batches;
      const payload = {
        x_user_id: "x_owner",
        x_name: "Updated Owner",
        profile_text: "Motion creator",
        portfolio_contact: "dm@example.com",
        youtube_channel_url: "https://www.youtube.com/@owner",
        other_social_links: JSON.stringify([{ type: "X", url: "https://x.com/x_owner" }]),
      };
      const t1 = freeze(10);
      const cur = await runCurrent(a, "u_owner", current.updateXIdProfile, Object.entries(payload));
      t1();
      const t2 = freeze(10);
      const hon = await runHono(b, "u_owner", "PATCH", "/api/xid/x_owner/profile", payload);
      t2();
      assert.equal(hon.status, 200);
      assert.deepEqual(hon.result, cur.result);
      assert.deepEqual(snapshot(b), snapshot(a));
      assert.equal(cur.wakes, 1, "DOCUMENTED DIFFERENCE D-0603-1: CURRENT wakes static rebuild");
      assert.equal(b.d1.stats.reads - readsBefore, 3, "SA-102 real session uses 3 D1 pre-reads");
      assert.equal(b.d1.stats.batches - batchesBefore, 1);
    }

    // 3. SA-104: u_owner selects public video icon & deletes unreferenced old R2 icon post-commit
    {
      const readsBefore = b.d1.stats.reads;
      const batchesBefore = b.d1.stats.batches;
      const t1 = freeze(20);
      const cur = await runCurrent(a, "u_owner", current.setXIdIcon, [
        ["x_user_id", "x_owner"],
        ["icon_url", "https://cdn.example/pub-icon.png"],
      ]);
      t1();
      const t2 = freeze(20);
      const hon = await runHono(b, "u_owner", "PUT", "/api/xid/x_owner/icon", {
        x_user_id: "x_owner",
        icon_url: "https://cdn.example/pub-icon.png",
      });
      t2();
      assert.equal(hon.status, 200);
      assert.deepEqual(hon.result, cur.result);
      assert.deepEqual(snapshot(b), snapshot(a));
      assert.equal(cur.wakes, 1, "DOCUMENTED DIFFERENCE D-0603-1: CURRENT wakes static rebuild");
      // 3 pre-reads + 1 post-commit orphan cleanup reference check = 4 total reads (3 pre-reads before batch).
      assert.equal(b.d1.stats.reads - readsBefore, 4, "SA-104: 3 pre-reads + 1 post-commit orphan check");
      assert.equal(b.d1.stats.batches - batchesBefore, 1);
      assert.equal(b.bucket.objects.has("xicons/x_owner/old.png"), false);
    }

    // 4. SA-105: u_owner uploads PNG icon (staging + final R2, strict audit, rebuild queue, staging cleanup)
    {
      const readsBefore = b.d1.stats.reads;
      const batchesBefore = b.d1.stats.batches;
      const pngBytes = buildPng();
      const fileA = new File([pngBytes], "icon.png", { type: "image/png" });
      const fileB = new File([pngBytes], "icon.png", { type: "image/png" });
      const t1 = freeze(30);
      const cur = await runCurrent(a, "u_owner", current.uploadXIdIcon, [
        ["x_user_id", "x_owner"],
        ["icon_file", fileA],
      ]);
      t1();
      // CURRENT allocates one traceId UUID before generateId("xicon").
      const t2 = freeze(31);
      const hon = await runHono(
        b,
        "u_owner",
        "POST",
        "/api/xid/x_owner/icon/upload",
        [
          ["x_user_id", "x_owner"],
          ["icon_file", fileB],
        ],
        { multipart: true },
      );
      t2();
      assert.equal(hon.status, 200);
      assert.deepEqual(hon.result, cur.result);
      assert.deepEqual(snapshot(b), snapshot(a));
      assert.equal(cur.wakes, 1, "DOCUMENTED DIFFERENCE D-0603-1: CURRENT wakes static rebuild");
      // Old icon is https://cdn.example/pub-icon.png (not /api/media/), so post-commit cleanup skips D1 check -> 3 reads total!
      assert.equal(b.d1.stats.reads - readsBefore, 3, "SA-105 real session uses 3 D1 pre-reads");
      assert.equal(b.d1.stats.batches - batchesBefore, 1);
    }

    // 5. SA-103: u_multi unlinks active x_free -> resets active_x_user_id and writes 2 strict audits
    {
      const readsBefore = b.d1.stats.reads;
      const batchesBefore = b.d1.stats.batches;
      const t1 = freeze(40);
      const cur = await runCurrent(a, "u_multi", current.deleteLinkedXId, [
        ["x_user_id", "x_free"],
        ["confirm", "DELETE x_free"],
      ]);
      t1();
      const t2 = freeze(40);
      const hon = await runHono(b, "u_multi", "DELETE", "/api/xid/x_free", {
        x_user_id: "x_free",
        confirm: "DELETE x_free",
      });
      t2();
      assert.equal(hon.status, 200);
      assert.deepEqual(hon.result, cur.result);
      assert.deepEqual(snapshot(b), snapshot(a));
      assert.equal(b.d1.stats.reads - readsBefore, 3, "SA-103 real session uses 3 D1 pre-reads");
      assert.equal(b.d1.stats.batches - batchesBefore, 1);
    }

    // 6. SA-103 blocker parity: u_owner cannot unlink x_owner when event owner/video dependency exists
    {
      insert(a.sqlite, "event_staff", {
        id: "es_own",
        event_id: "ev1",
        x_user_id: "x_owner",
        display_name: "Owner",
        permission_preset: "owner",
        created_at: 1_800_000_000,
        updated_at: 1_800_000_000,
      });
      insert(b.sqlite, "event_staff", {
        id: "es_own",
        event_id: "ev1",
        x_user_id: "x_owner",
        display_name: "Owner",
        permission_preset: "owner",
        created_at: 1_800_000_000,
        updated_at: 1_800_000_000,
      });
      const cur = await runCurrent(a, "u_owner", current.deleteLinkedXId, [
        ["x_user_id", "x_owner"],
        ["confirm", "DELETE x_owner"],
      ]);
      const hon = await runHono(b, "u_owner", "DELETE", "/api/xid/x_owner", {
        x_user_id: "x_owner",
        confirm: "DELETE x_owner",
      });
      assert.equal(hon.status, 409);
      assert.deepEqual(hon.result, cur.result);
      assert.deepEqual(snapshot(b), snapshot(a));
    }

    // 7. SA-102, SA-104, SA-105 canonical-alias collision parity: both CURRENT and Hono fail closed (403)
    {
      insert(a.sqlite, "x_user_aliases", { x_user_id: "x_other", alias_x_id: "x_owner" });
      insert(b.sqlite, "x_user_aliases", { x_user_id: "x_other", alias_x_id: "x_owner" });

      const curProfile = await runCurrent(a, "u_owner", current.updateXIdProfile, [
        ["x_user_id", "x_owner"],
        ["x_name", "Hijacked"],
      ]);
      const honProfile = await runHono(b, "u_owner", "PATCH", "/api/xid/x_owner/profile", {
        x_user_id: "x_owner",
        x_name: "Hijacked",
      });
      assert.equal(honProfile.status, 403);
      assert.deepEqual(honProfile.result, curProfile.result);

      const curIcon = await runCurrent(a, "u_owner", current.setXIdIcon, [
        ["x_user_id", "x_owner"],
        ["icon_url", "https://cdn.example/pub-icon.png"],
      ]);
      const honIcon = await runHono(b, "u_owner", "PUT", "/api/xid/x_owner/icon", {
        x_user_id: "x_owner",
        icon_url: "https://cdn.example/pub-icon.png",
      });
      assert.equal(honIcon.status, 403);
      assert.deepEqual(honIcon.result, curIcon.result);

      const pngBytes = buildPng();
      const curUpload = await runCurrent(a, "u_owner", current.uploadXIdIcon, [
        ["x_user_id", "x_owner"],
        ["icon_file", new File([pngBytes], "icon.png", { type: "image/png" })],
      ]);
      const honUpload = await runHono(
        b,
        "u_owner",
        "POST",
        "/api/xid/x_owner/icon/upload",
        [
          ["x_user_id", "x_owner"],
          ["icon_file", new File([pngBytes], "icon.png", { type: "image/png" })],
        ],
        { multipart: true },
      );
      assert.equal(honUpload.status, 403);
      assert.deepEqual(honUpload.result, curUpload.result);
      assert.deepEqual(snapshot(b), snapshot(a));
    }
  });
} else {
  test("xidWrite parity (tsx child process)", () => {});
}
