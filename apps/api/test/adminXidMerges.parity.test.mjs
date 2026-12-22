// MIG-0644 U01 + U02/U03: transport/inventory contracts AND full SQLite + mounted Hono
// differential parity (SA-092..097, SA-110) against real CURRENT xid-merge-admin.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createSqlite, insert, runUnderRootTsx } from "./support/personalHarness.mjs";
import { seed } from "./support/adminReadSeed.mjs";
import {
  AdminXIdMergeCreateBodySchema,
  AdminXIdMergeDecisionBodySchema,
  AdminXIdMergeConfirmBodySchema,
  AdminXIdMergeResultSchema,
} from "../../../packages/contracts/src/admin/xidMerges.ts";

if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  const STUBS = {
    "server-only": "export {}",
    "next/cache": "export function revalidatePath(p) { globalThis.__mig0644Cur?.revalidated.push(p); }",
    "next/navigation": "export function unstable_rethrow() {}",
    "@opennextjs/cloudflare": `
      export function getCloudflareContext() {
        return { ctx: { waitUntil(p) { globalThis.__mig0644Cur?.waitUntils.push(p); } } };
      }
    `,
    "@/lib/cloudflare": `
      export function getEnv() {
        const s = globalThis.__mig0644Cur;
        if (!s) throw new Error("getEnv outside CURRENT parity case");
        return s.env;
      }
    `,
    "@/lib/serverCore/nextPorts": `
      export const nextQueueWakeHost = {
        readEnv: () => globalThis.__mig0644Cur?.env ?? null,
        readWaitUntil: () => (p) => globalThis.__mig0644Cur?.waitUntils.push(p),
        readKv: () => globalThis.__mig0644Cur?.env?.KV ?? null,
      };
    `,
    "@/lib/auth/writeGuard": `
      import { evaluateWriteIdentity } from "@flamenode/domain/admin";
      export async function requireAdminWrite(feature) {
        const s = globalThis.__mig0644Cur;
        if (!s) throw new Error("requireAdminWrite outside CURRENT parity case");
        if (!s.user) return { ok: false, message: "ログインが必要です。" };
        const userRow = s.sqlite.prepare('SELECT is_tos_accepted, accepted_terms_version_id FROM "user" WHERE id = ?').get(s.user.id);
        const major = s.sqlite.prepare("SELECT id, published_at FROM terms_versions WHERE severity = 'major' AND published_at IS NOT NULL ORDER BY published_at DESC, updated_at DESC LIMIT 1").get();
        let reaccept = 0;
        if (userRow?.is_tos_accepted === 1 && major?.published_at != null) {
          const ok = s.sqlite.prepare('SELECT 1 FROM "user" u WHERE u.id = ? AND (EXISTS (SELECT 1 FROM terms_versions t WHERE t.id = u.accepted_terms_version_id AND t.published_at IS NOT NULL AND (t.id = ? OR t.published_at > ?)) OR EXISTS (SELECT 1 FROM user_tos_consents c INNER JOIN terms_versions ct ON ct.id = c.terms_version_id WHERE c.user_id = u.id AND ct.published_at IS NOT NULL AND (ct.id = ? OR ct.published_at > ?)))').get(s.user.id, major.id, major.published_at, major.id, major.published_at);
          if (!ok) reaccept = 1;
        }
        const identity = evaluateWriteIdentity({ role: s.user.role, is_banned: s.user.is_banned, is_tos_accepted: userRow?.is_tos_accepted ?? 0, terms_reaccept_required: reaccept }, "admin");
        if (identity) return { ok: false, message: identity };
        const settings = s.sqlite.prepare("SELECT operation_mode, disabled_features_json FROM system_settings WHERE id = 'default'").get();
        if (!settings || settings.operation_mode === "maintenance" || settings.operation_mode === "static_only") {
          return { ok: false, message: "maintenance_mode" };
        }
        const disabled = settings.disabled_features_json ? JSON.parse(settings.disabled_features_json) : [];
        if (Array.isArray(disabled) && disabled.includes(feature)) {
          return { ok: false, message: "cost_guard_blocked" };
        }
        return { ok: true, db: s.db, user: s.user, activeXId: s.user.active_x_user_id ?? null, approvedXIds: [], hasPendingXRequest: false };
      }
    `,
  };
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (Object.prototype.hasOwnProperty.call(STUBS, specifier)) {
        return { url: `data:text/javascript,${encodeURIComponent(STUBS[specifier])}`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  const { drizzle } = await import("drizzle-orm/d1");
  const schema = await import("../../../src/lib/db/schema.ts");
  const current = await import("../../../src/lib/actions/xid-merge-admin.ts");
  const { app } = await import("../src/app.ts");

  const SITE = "https://app.flamenode.example";
  const AUTH_SECRET = "test-auth-secret-mig-0644";
  const READ_RE = /^\s*(SELECT|WITH|PRAGMA)\b/i;

  // Fixed lexical table hints for synthetic fixture accounting only, not SQL
  // parsing, data access, or production telemetry. Never emit SQL/binds/rows.
  const TRACE_TABLES = new Set([
    "session", "sessions", "user", "users", "system_settings", "terms_versions",
    "user_tos_consents", "x_users", "x_user_account_links", "x_user_aliases",
    "x_identity_requests", "videos", "video_events", "video_members", "video_chapters",
    "slots", "slot_reservation_groups", "video_moderation_cases",
    "video_interactions", "events", "event_staff", "audit_logs",
    "static_rebuild_queue", "notifications", "public_visibility_fences",
  ]);
  function readTableHints(sqlText) {
    const hints = new Set();
    for (const m of sqlText.matchAll(/\b(?:FROM|JOIN)\s+(?:"([a-z_]+)"(?!")|([a-z_][a-z_0-9$]*)(?![a-z_0-9$\u0080-\uFFFF]))(?!\s*\.)/gi)) {
      const name = (m[1] ?? m[2]).toLowerCase();
      if (TRACE_TABLES.has(name)) hints.add(name);
    }
    return hints.size ? [...hints].sort() : ["other"];
  }

  function createAtomicD1(sqlite) {
    const stats = { statements: 0, reads: 0, writes: 0, batches: 0, maxBinds: 0 };
    const readTrace = [];
    function recordRead(sqlText, method) {
      stats.reads += 1;
      readTrace.push({ method, batchOrdinal: stats.batches, tables: readTableHints(sqlText) });
    }
    function execSync(sqlText, params, inBatch = false, method = "batch") {
      if (!inBatch) {
        if (READ_RE.test(sqlText)) recordRead(sqlText, method);
        else stats.writes += 1;
      }
      stats.statements += 1;
      stats.maxBinds = Math.max(stats.maxBinds, params.length);
      const results = sqlite.prepare(sqlText).all(...params).map((row) => ({ ...row }));
      return { results, success: true, meta: {} };
    }
    function statement(sqlText, params) {
      const self = {
        bind(...values) {
          return statement(sqlText, values);
        },
        async all() {
          return execSync(sqlText, params, false, "all");
        },
        async first() {
          return execSync(sqlText, params, false, "first").results[0] ?? null;
        },
        async run() {
          return execSync(sqlText, params, false, "run");
        },
        async raw() {
          recordRead(sqlText, "raw");
          stats.statements += 1;
          stats.maxBinds = Math.max(stats.maxBinds, params.length);
          const prepared = sqlite.prepare(sqlText);
          prepared.setReturnArrays(true);
          try {
            return prepared.all(...params).map((row) => [...row]);
          } finally {
            prepared.setReturnArrays(false);
          }
        },
      };
      self.__sql = sqlText;
      self.__params = params;
      return self;
    }
    return {
      stats,
      readTrace,
      prepare: (sqlText) => statement(sqlText, []),
      async batch(statements) {
        stats.batches += 1;
        sqlite.exec("BEGIN");
        try {
          const out = statements.map((s) => execSync(s.__sql, s.__params, true));
          sqlite.exec("COMMIT");
          return out;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
    };
  }

  function readTraceReceipt(d1, before) {
    const entries = d1.readTrace.slice(before.reads);
    assert.equal(entries.length, d1.stats.reads - before.reads,
      "standalone read trace must reconcile with existing counter");
    assert.equal(d1.stats.batches - before.batches, 1);
    const reads = entries.map(({ method, batchOrdinal, tables }) => {
      assert.ok(batchOrdinal === before.batches || batchOrdinal === before.batches + 1,
        "read must be before or after the single mutation batch");
      return { method, phase: batchOrdinal === before.batches ? "before" : "after", tables };
    });
    return {
      before: reads.filter(row => row.phase === "before").length,
      after: reads.filter(row => row.phase === "after").length,
      reads,
    };
  }

  test("MIG-0644: read-phase receipts reconcile across consecutive native SQLite batches", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec("CREATE TABLE videos (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO videos VALUES (1, 'initial')");
      const d1 = createAtomicD1(sqlite);
      const select = () => d1.prepare("SELECT value FROM videos WHERE id = ?").bind(1);
      const update = value => d1.prepare("UPDATE videos SET value = ? WHERE id = ?").bind(value, 1);
      const before = { ...d1.stats };
      assert.deepEqual(await select().first(), { value: "initial" });
      assert.deepEqual(await select().raw(), [["initial"]]);
      await d1.batch([update("committed"), select()]);
      assert.deepEqual((await select().all()).results, [{ value: "committed" }]);
      assert.deepEqual(readTraceReceipt(d1, before), { before: 2, after: 1, reads: [
        { method: "first", phase: "before", tables: ["videos"] },
        { method: "raw", phase: "before", tables: ["videos"] },
        { method: "all", phase: "after", tables: ["videos"] },
      ] });
      assert.deepEqual(d1.stats, { statements: 5, reads: 3, writes: 0, batches: 1, maxBinds: 2 });

      const next = { ...d1.stats };
      assert.deepEqual((await select().run()).results, [{ value: "committed" }]);
      await assert.rejects(d1.prepare("SELECT value FROM missing_table").first(), /no such table/);
      await assert.rejects(d1.batch([update("rolled back"),
        d1.prepare("INSERT INTO videos VALUES (?, ?)").bind(1, "duplicate")]), /UNIQUE constraint failed/);
      assert.deepEqual(await select().first(), { value: "committed" });
      assert.deepEqual(readTraceReceipt(d1, next), { before: 2, after: 1, reads: [
        { method: "run", phase: "before", tables: ["videos"] },
        { method: "first", phase: "before", tables: ["other"] },
        { method: "first", phase: "after", tables: ["videos"] },
      ] });
      assert.deepEqual(d1.stats, { statements: 10, reads: 6, writes: 0, batches: 2, maxBinds: 2 });
      assert.equal(d1.readTrace.length, d1.stats.reads);
    } finally {
      sqlite.close();
    }
  });

  test("MIG-0644: standalone read hints retain video-event and visibility-fence resource classification", () => {
    assert.deepEqual(readTableHints("SELECT video_id FROM video_events"), ["video_events"]);
    assert.deepEqual(readTableHints('SELECT "video_id" FROM "video_events"'), ["video_events"]);
    assert.deepEqual(readTableHints("SELECT COUNT(*) FROM VIDEO_EVENTS"), ["video_events"]);
    assert.deepEqual(readTableHints("SELECT COUNT(*) FROM video_events WHERE video_id IN (SELECT id FROM videos UNION SELECT video_id FROM video_members)"), ["video_events", "video_members", "videos"]);
    assert.deepEqual(readTableHints('SELECT 1 FROM "video_events" JOIN "events" ON 1 = 1 JOIN video_events AS v ON 1 = 1'), ["events", "video_events"]);
    assert.deepEqual(readTableHints("SELECT 1 FROM other_table"), ["other"]);
    assert.deepEqual(readTableHints("SELECT 1 FROM x_identity_requests"), ["x_identity_requests"]);
    // The execute/revert visibility-transition planner reads its existing
    // fence independently of the snapshot and audit-preparation reads.
    assert.deepEqual(readTableHints('SELECT 1 FROM "public_visibility_fences"'), ["public_visibility_fences"]);
    assert.deepEqual(readTableHints("SELECT 1 FROM PUBLIC_VISIBILITY_FENCES"), ["public_visibility_fences"]);
    assert.deepEqual(readTableHints('SELECT 1 FROM "public_visibility_fences" JOIN "x_users" ON 1 = 1'), ["public_visibility_fences", "x_users"]);
    assert.deepEqual(readTableHints("SELECT 1 FROM public_visibility_fences_archive"), ["other"]);
    // A bare identifier can include digits, dollar signs or non-ASCII
    // characters. Never attribute a distinct table to its known prefix.
    for (const table of TRACE_TABLES) {
      for (const suffix of ["0", "2", "99", "$archive", "_archive", "é", "あ"]) {
        const distinct = table + suffix;
        assert.deepEqual(readTableHints("SELECT 1 FROM " + distinct), ["other"]);
        assert.deepEqual(readTableHints('SELECT 1 FROM "' + distinct + '"'), ["other"]);
        assert.deepEqual(readTableHints("SELECT 1 FROM " + distinct.toUpperCase()), ["other"]);
      }
    }
    assert.deepEqual(readTableHints("SELECT 1 FROM videos2 JOIN x_users ON 1=1"), ["x_users"]);
    assert.deepEqual(readTableHints("SELECT 1 FROM videos JOIN x_users9 ON 1=1"), ["videos"]);
    // Schema-qualified names are outside this bounded lexical hint contract.
    // Do not classify a schema or a quoted identifier's escaped prefix as a table.
    for (const table of TRACE_TABLES) {
      for (const form of [table, table.toUpperCase(), '"' + table + '"']) {
        assert.deepEqual(readTableHints("SELECT 1 FROM " + form + " AS t"), [table]);
        for (const separator of [".", " . ", "\t.\n"]) {
          assert.deepEqual(readTableHints("SELECT 1 FROM " + form + separator + "other"), ["other"]);
        }
      }
      assert.deepEqual(readTableHints('SELECT 1 FROM "' + table + '""archive"'), ["other"]);
      assert.deepEqual(readTableHints('SELECT 1 FROM "' + table + '" . other JOIN videos ON 1=1'), ["videos"]);
    }
  });

  function createMemoryBucket() {
    const store = new Map();
    let version = 0;
    return {
      store,
      async get(key) {
        const entry = store.get(key);
        if (!entry) return null;
        return {
          etag: entry.etag,
          size: Buffer.byteLength(entry.text, "utf8"),
          text: async () => entry.text,
          json: async () => JSON.parse(entry.text),
        };
      },
      async head(key) {
        const entry = store.get(key);
        return entry ? { etag: entry.etag, size: Buffer.byteLength(entry.text, "utf8") } : null;
      },
      async put(key, value, options) {
        const existing = store.get(key);
        const condition = options?.onlyIf;
        // Match the R2 conditional PUT result contract used by manifestR2:
        // create-if-absent is expressed as Headers, and a failed condition
        // resolves null (no write), rather than throwing a provider error.
        if (condition instanceof Headers) {
          if (condition.get("if-none-match") === "*" && existing) return null;
        } else {
          if (condition?.etagMatches !== undefined && existing?.etag !== condition.etagMatches) return null;
          if (condition?.etagDoesNotMatch === "*" && existing) return null;
        }
        version += 1;
        const text = typeof value === "string" ? value : new TextDecoder().decode(value);
        const etag = `"etag-${version}"`;
        store.set(key, { text, etag });
        return { etag };
      },
    };
  }

  test("MIG-0644: memory R2 fixture models lost create/update CAS without overwriting the winner", async () => {
    const { putVisibilityManifestWithCas, readVisibilityManifestObject } =
      await import("@flamenode/server-core/visibility/manifestR2");
    const key = "visibility/blocked-entities.v1.json";
    const entry = (entity_id, fence_token) => ({
      entity_type: "x_user", entity_id, fence_token, blocked_at: 100,
    });
    const manifest = (entities, revision = 1) => ({
      schema_version: 1, revision, generated_at: 100, entities,
    });
    const winner = manifest([entry("src_winner", "vf-winner")]);
    const candidate = manifest([entry("src_candidate", "vf-candidate")]);
    const bucket = createMemoryBucket();
    const create = { onlyIf: new Headers({ "If-None-Match": "*" }) };
    const first = await bucket.put(key, JSON.stringify(winner), create);
    assert.ok(first?.etag);
    const original = { ...bucket.store.get(key) };
    assert.equal(await bucket.put(key, JSON.stringify(candidate), create), null);
    assert.deepEqual(bucket.store.get(key), original);
    assert.equal(await bucket.put(key, JSON.stringify(candidate), { onlyIf: { etagMatches: "stale" } }), null);
    assert.deepEqual(bucket.store.get(key), original);

    // Exercise the actual shared CAS helper (not a test-only merge).
    // The losing initial creation must re-read and preserve the winner.
    const puts = [];
    const originalPut = bucket.put.bind(bucket);
    bucket.put = async (k, value, options) => {
      const result = await originalPut(k, value, options);
      puts.push({ condition: options.onlyIf, result });
      return result;
    };
    await putVisibilityManifestWithCas(bucket, candidate, null);
    assert.equal(puts.length, 2);
    assert.equal(puts[0].condition.get("if-none-match"), "*");
    assert.equal(puts[0].result, null);
    assert.deepEqual(puts[1].condition, { etagMatches: original.etag });
    assert.ok(puts[1].result?.etag);
    const saved = await readVisibilityManifestObject(bucket);
    assert.equal(saved.manifest.revision, 2);
    assert.deepEqual(saved.manifest.entities.map(({entity_id, fence_token}) => [entity_id, fence_token]),
      [["src_winner", "vf-winner"], ["src_candidate", "vf-candidate"]]);

    const committed = { ...bucket.store.get(key) };
    await assert.rejects(() => putVisibilityManifestWithCas(bucket, winner, original.etag),
      /public_visibility_manifest_precondition_failed/);
    assert.equal(puts.length, 5, "three stale retries must all lose");
    assert.ok(puts.slice(2).every(({result}) => result === null));
    assert.deepEqual(bucket.store.get(key), committed);
    // Success controls: a current ETag updates; an unconditional write
    // remains a different operation from an if-absent creation.
    assert.ok(await originalPut(key, JSON.stringify(winner), { onlyIf: { etagMatches: committed.etag } }));
    assert.ok(await originalPut(key, JSON.stringify(candidate)));
    assert.equal(JSON.parse(bucket.store.get(key).text).entities[0].entity_id, "src_candidate");
  });


  test("MIG-0644: memory R2 reports UTF-8 size and preserves competing fence during CAS retry", async () => {
    const { putVisibilityManifestWithCas, readVisibilityManifestObject } =
      await import("@flamenode/server-core/visibility/manifestR2");
    const key = "visibility/blocked-entities.v1.json";
    const entry = (entity_id, fence_token, entity_type = "x_user") => ({
      entity_type, entity_id, fence_token, blocked_at: 100,
    });
    const winner = { schema_version: 1, revision: 1, generated_at: 100,
      entities: [entry("MiXeD", "vf-winner"), entry("雪😀", "vf-unicode")] };
    const candidate = { ...winner, entities: [entry("mixed", "vf-stale"), entry("東京", "vf-new")] };
    const bucket = createMemoryBucket();
    const first = await bucket.put(key, JSON.stringify(winner),
      { onlyIf: new Headers({ "If-None-Match": "*" }) });
    const original = { ...bucket.store.get(key) };
    const size = Buffer.byteLength(original.text, "utf8");
    assert.ok(size > original.text.length, "UTF-8 size is not UTF-16 length");
    assert.equal((await bucket.get(key)).size, size);
    assert.equal((await bucket.head(key)).size, size);
    assert.equal(await bucket.put(key, JSON.stringify(candidate),
      { onlyIf: { etagDoesNotMatch: "*" } }), null);
    assert.deepEqual(bucket.store.get(key), original);

    // First-create conflict merges only missing entity keys, not a stale
    // case-equivalent X-ID token. Preserve exact existing winner bytes on loss.
    await putVisibilityManifestWithCas(bucket, candidate, null);
    const latest = await readVisibilityManifestObject(bucket);
    assert.equal(latest.manifest.revision, 2);
    assert.deepEqual(latest.manifest.entities.map(({entity_id, fence_token}) => [entity_id, fence_token]),
      [["MiXeD", "vf-winner"], ["雪😀", "vf-unicode"], ["東京", "vf-new"]]);
    assert.notEqual(latest.etag, first.etag);

    // A different API path uses a supplied mutator to reapply its intended
    // change after a stale update CAS, without losing concurrent entities.
    let mutatorCalls = 0;
    const calls = [];
    const put = bucket.put.bind(bucket);
    bucket.put = async (k, value, options) => {
      const before = { ...bucket.store.get(k) };
      const result = await put(k, value, options);
      if (result === null) assert.deepEqual(bucket.store.get(k), before);
      calls.push({ condition: options.onlyIf, result });
      return result;
    };
    await putVisibilityManifestWithCas(bucket, candidate, first.etag, current => {
      mutatorCalls++;
      assert.equal(current.revision, 2);
      assert.deepEqual(current.entities, latest.manifest.entities);
      return { ...current, revision: current.revision + 1,
        entities: [...current.entities, entry("unrelated", "vf-added", "video")] };
    });
    assert.equal(mutatorCalls, 1);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].condition, { etagMatches: first.etag });
    assert.equal(calls[0].result, null);
    assert.deepEqual(calls[1].condition, { etagMatches: latest.etag });
    assert.ok(calls[1].result?.etag);
    const final = await readVisibilityManifestObject(bucket);
    assert.equal(final.manifest.revision, 3);
    assert.deepEqual(final.manifest.entities.map(({fence_token}) => fence_token),
      ["vf-winner", "vf-unicode", "vf-new", "vf-added"]);
    const text = bucket.store.get(key).text;
    assert.equal((await bucket.get(key)).size, Buffer.byteLength(text, "utf8"));
    assert.equal((await bucket.head(key)).size, Buffer.byteLength(text, "utf8"));
  });

  function createSide() {
    const sqlite = createSqlite();
    seed(sqlite);
    const d1 = createAtomicD1(sqlite);
    const db = drizzle(d1, { schema });
    const bucket = createMemoryBucket();
    const kv = new Map();
    const queueWakes = [];
    const env = {
      DB: d1,
      BUCKET: bucket,
      KV: {
        get: async (k) => kv.get(k) ?? null,
        put: async (k, v) => { kv.set(k, v); },
        delete: async (k) => { kv.delete(k); },
      },
      NEXT_PUBLIC_SITE_URL: SITE,
      AUTH_SECRET,
      QUEUE_DISPATCH_ENABLED: "1",
      STATIC_REBUILD_WAKE_QUEUE: {
        send: async (msg) => { queueWakes.push(msg); },
      },
    };
    return { sqlite, d1, db, bucket, env, queueWakes, revalidated: [], waitUntils: [] };
  }

  async function runCurrentAction(side, actionFn, formFields, userId = "u_root") {
    const user = userId
      ? side.sqlite.prepare('SELECT id, role, is_banned, active_x_user_id FROM "user" WHERE id = ?').get(userId)
      : null;
    globalThis.__mig0644Cur = { ...side, user };
    try {
      const fd = new FormData();
      for (const [key, val] of Object.entries(formFields)) {
        if (val !== undefined && val !== null) fd.set(key, String(val));
      }
      const res = await actionFn(fd);
      await Promise.allSettled(side.waitUntils);
      side.waitUntils.length = 0;
      return res;
    } finally {
      delete globalThis.__mig0644Cur;
    }
  }

  async function callHono(side, path, body, { token = "root", headers = { Origin: SITE }, envOverride } = {}) {
    const hasBody = body !== undefined;
    const res = await app.request(
      `${SITE}/api/admin/x-id-merges${path}`,
      {
        method: "POST",
        headers: {
          ...(token ? { cookie: `__Secure-authjs.session-token=tok-${token}` } : {}),
          ...(hasBody ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        body: hasBody ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
      },
      envOverride ?? side.env,
    );
    return { status: res.status, headers: res.headers, body: await res.json() };
  }

  test("MIG-0689: mounted X ID merge uses shared feature admission without skipping denial or fallback", async () => {
    for (const [mode, failJoined, status, reason, sqliteReads, attemptedReads] of [
      ["missing", false, 503, "maintenance_mode", 2, 2],
      ["disabled", false, 503, "cost_guard_blocked", 2, 2],
      ["disabled", true, 503, "cost_guard_blocked", 3, 4],
      ["normal", false, 404, null, 3, 3],
      ["normal", true, 404, null, 4, 5],
    ]) {
      const side = createSide();
      try {
        if (mode === "missing") {
          side.sqlite.exec("DELETE FROM system_settings WHERE id = 'default'");
        } else if (mode === "disabled") {
          side.sqlite.prepare("UPDATE system_settings SET operation_mode = 'normal', disabled_features_json = ? WHERE id = 'default'")
            .run(JSON.stringify(["xid_links"]));
        }
        let failedJoinedAttempts = 0;
        const originalPrepare = side.d1.prepare.bind(side.d1);
        if (failJoined) {
          side.d1.prepare = query => {
            const statement = originalPrepare(query);
            if (!query.includes('LEFT JOIN "system_settings" s')) return statement;
            return {
              ...statement,
              bind(...values) {
                const bound = statement.bind(...values);
                return {
                  ...bound,
                  async first() {
                    failedJoinedAttempts++;
                    throw new Error("combined admission provider failure");
                  },
                };
              },
            };
          };
        }
        const state = () => ({
          requests: side.sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all(),
          audits: side.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n,
          bucket: [...side.bucket.store.entries()],
          wakes: [...side.queueWakes],
          writes: side.d1.stats.writes,
          batches: side.d1.stats.batches,
        });
        const before = state();
        const start = side.d1.stats.reads;
        const response = await callHono(side, "/missing/approve", {});
        const label = mode + " fallback=" + failJoined;
        assert.equal(response.status, status, label);
        assert.equal(response.headers.get("cache-control"), "private, no-store", label);
        if (reason !== null) assert.equal(response.body.reason, reason, label);
        else assert.equal(response.body.ok, false, label);
        const executedReads = side.d1.stats.reads - start;
        assert.equal(executedReads, sqliteReads, label + " SQLite reads");
        assert.equal(failedJoinedAttempts, failJoined ? 1 : 0, label);
        // The injected rejection bypasses execSync's counters. Count that
        // attempted provider read separately; a fallback is not an S3 pass.
        assert.equal(executedReads + failedJoinedAttempts, attemptedReads, label + " attempted D1 reads");
        assert.deepEqual(state(), before, label);
      } finally {
        side.sqlite.close();
      }
    }
  });

  test("MIG-0644: forged zero Content-Length does not bypass JSON validation", async () => {
    const side = createSide();
    const writesBefore = side.d1.stats.writes;
    const batchesBefore = side.d1.stats.batches;
    const response = await callHono(side, "/missing/reject", "{malformed", {
      headers: { Origin: SITE, "content-length": "0" },
    });
    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.equal(response.body.message, "入力エラー");
    assert.equal(response.headers.get("cache-control"), "private, no-store");

    // The same malformed stream must fail for the create endpoint, too;
    // a forged zero header cannot turn it into a valid empty payload.
    const create = await callHono(side, "", "{malformed", {
      headers: { Origin: SITE, "content-length": "0" },
    });
    assert.equal(create.status, 400, JSON.stringify(create.body));
    assert.equal(create.body.message, "入力エラー");
    assert.equal(create.headers.get("cache-control"), "private, no-store");

    // A forged zero must not bypass the actual 64 KiB stream limit either.
    const oversized = await callHono(side, "", JSON.stringify({
      from_x_user_id: "a".repeat(65536),
      to_x_user_id: "target",
    }), { headers: { Origin: SITE, "content-length": "0" } });
    assert.equal(oversized.status, 413, JSON.stringify(oversized.body));
    assert.equal(oversized.body.message, "リクエストが大きすぎます。");
    assert.equal(oversized.headers.get("cache-control"), "private, no-store");
    assert.equal(side.d1.stats.writes, writesBefore, "invalid requests must not write D1");
    assert.equal(side.d1.stats.batches, batchesBefore, "invalid requests must not open a D1 mutation batch");
    assert.deepEqual(side.queueWakes, [], "invalid requests must not wake the queue");

    // A valid JSON stream with the same forged header must still be parsed;
    // the nonexistent request ID is then rejected by the domain lookup.
    const valid = await callHono(side, "/missing/reject", "{}", {
      headers: { Origin: SITE, "content-length": "0" },
    });
    assert.equal(valid.status, 404, JSON.stringify(valid.body));
    assert.equal(valid.body.message, "対象の申請が見つかりません。");

    // The optional decision body remains optional when no stream exists.
    const absent = await callHono(side, "/missing/reject", undefined);
    assert.equal(absent.status, 404, JSON.stringify(absent.body));
  });

  function seedMergeScenario(sqlite, { source = "src_x", target = "tgt_x", rowCount = 1 } = {}) {
    const NOW = Math.floor(Date.now() / 1000);
    insert(sqlite, "x_users", { id: source, x_name: "Source X", approval_status: "approved" });
    insert(sqlite, "x_users", { id: target, x_name: "Target X", approval_status: "approved" });
    insert(sqlite, "user", {
      id: "u_holder",
      name: "Holder",
      email: "holder@example.test",
      role: "user",
      discord_id: "d_holder",
      is_tos_accepted: 1,
      active_x_user_id: `@${source}`,
      created_at: NOW,
    });
    insert(sqlite, "x_user_account_links", {
      x_user_id: source,
      auth_user_id: "u_holder",
      link_role: "owner",
      created_at: NOW,
      updated_at: NOW,
    });
    insert(sqlite, "x_user_aliases", { x_user_id: source, alias_x_id: "old_src_alias" });
    insert(sqlite, "videos", {
      id: "v-mrg-1",
      title: "Merge Video",
      submitted_by_user_id: "u_holder",
      creator_display_name: "Source X",
      creator_x_user_id: source,
      youtube_video_id: "yt-mrg-1",
      visibility_status: "public",
      created_at: NOW,
    });
    insert(sqlite, "video_members", {
      id: "vm-mrg-1",
      video_id: "v-mrg-1",
      name: "Src",
      role: "Editor",
      x_user_id: source,
      is_public_member: 1,
      order_index: 0,
      can_edit: 1,
    });
    insert(sqlite, "video_chapters", {
      id: "vc-mrg-1",
      video_id: "v-mrg-1",
      chapter_time: 12,
      chapter_label: "Intro",
      note: "",
      x_user_id: source,
      created_at: NOW,
      updated_at: NOW,
    });
    insert(sqlite, "slots", {
      id: "slot-mrg-1",
      event_id: "a-open",
      sort_order: 10,
      slot_label: "Merge Slot",
      status: "submitted",
      x_user_id: source,
      reserved_x_id_snapshot: `@${source}`,
      video_id: "v-mrg-1",
    });
    insert(sqlite, "slot_reservation_groups", {
      id: "srg-mrg-1",
      event_id: "a-open",
      x_user_id: source,
      reserved_by_auth_user_id: "u_holder",
      display_name: "Src Group",
      created_at: NOW,
      updated_at: NOW,
      version: 1,
    });
    insert(sqlite, "video_moderation_cases", {
      id: "vmc-mrg-1",
      video_id: "v-mrg-1",
      case_type: "duplicate",
      status: "open",
      related_x_user_id: source,
      created_at: NOW,
      attempt_count: 0,
    });
    insert(sqlite, "video_interactions", {
      video_id: "v-mrg-1",
      x_user_id: source,
      interaction_type: "like",
      created_at: NOW,
    });
    // Event staff + optional >100 bulk references across events/slots to test #376.
    for (let i = 0; i < rowCount; i += 1) {
      const eventId = `ev-mrg-${i}`;
      insert(sqlite, "events", { id: eventId, title: `Merge Event ${i}`, visibility_status: "private" });
      insert(sqlite, "event_staff", {
        id: `es-src-${i}`,
        event_id: eventId,
        x_user_id: source,
        display_name: "Src",
        permission_preset: "owner",
        is_public: 1,
        created_at: NOW,
        updated_at: NOW,
      });
      if (i > 0) {
        insert(sqlite, "event_staff", {
          id: `es-tgt-${i}`,
          event_id: eventId,
          x_user_id: target,
          display_name: "Tgt",
          permission_preset: "staff",
          is_public: 1,
          created_at: NOW,
          updated_at: NOW,
        });
      }
    }
    return { NOW };
  }

  test("MIG-0644 T01 & T02: full lifecycle (create -> approve -> execute -> revert) matches CURRENT field-for-field with wake=0", async () => {
    const cur = createSide();
    const hon = createSide();
    const { NOW } = seedMergeScenario(cur.sqlite);
    seedMergeScenario(hon.sqlite);

    // 1. SA-092 createXIdMergeRequest (check S3 D1 read budget: 3 pre-reads + 1 batch)
    const curCreate = await runCurrentAction(cur, current.createXIdMergeRequest, {
      from_x_user_id: "@src_x",
      to_x_user_id: "tgt_x",
    });
    const d1BeforeCreate = { ...hon.d1.stats };
    const honCreate = await callHono(hon, "", { from_x_user_id: "@src_x", to_x_user_id: "tgt_x" });
    assert.equal(curCreate.ok, true);
    assert.equal(honCreate.status, 200);
    assert.equal(honCreate.headers.get("cache-control"), "private, no-store");
    assert.equal(honCreate.body.ok, true);
    assert.equal(honCreate.body.message, curCreate.message);
    // 3 pre-reads (session + joined writeGuard/CostGuard with approved_actor_x_user_id + 1 IN lookup);
    // approvedActorXPairs skips loadApprovedActorXPairs in mutateWithAudit (S3 <= 3 met!).
    assert.equal(hon.d1.stats.reads - d1BeforeCreate.reads, 3);
    assert.equal(hon.d1.stats.batches - d1BeforeCreate.batches, 1);
    console.log("[MIG-0644] SA-092 standalone read trace:", JSON.stringify(readTraceReceipt(hon.d1, d1BeforeCreate)));

    // Also verify reject path on a second request (SA-094).
    const curRejCreate = await runCurrentAction(cur, current.createXIdMergeRequest, {
      from_x_user_id: "src_x",
      to_x_user_id: "tgt_x",
    });
    const honRejCreate = await callHono(hon, "", { from_x_user_id: "src_x", to_x_user_id: "tgt_x" });
    const curRej = await runCurrentAction(cur, current.rejectXIdMergeRequest, { id: curRejCreate.id });
    const d1BeforeReject = { ...hon.d1.stats };
    const honRej = await callHono(hon, `/${honRejCreate.body.id}/reject`, {});
    const honRejectPreReads = hon.d1.stats.reads - d1BeforeReject.reads;
    console.log("[MIG-0644] SA-094 D1 pre-read baseline:", honRejectPreReads);
    assert.ok(Number.isInteger(honRejectPreReads) && honRejectPreReads >= 0);
    assert.equal(honRejectPreReads, 3, "SA-094 S3 pre-read budget met (<= 3)");
    assert.equal(hon.d1.stats.batches - d1BeforeReject.batches, 1);
    console.log("[MIG-0644] SA-094 standalone read trace:", JSON.stringify(readTraceReceipt(hon.d1, d1BeforeReject)));
    assert.equal(curRej.ok, true);
    assert.equal(honRej.status, 200);
    assert.equal(honRej.body.message, curRej.message);

    // 2. SA-093 approveXIdMergeRequest (3 pre-reads + 1 batch, empty body allowed)
    const curApp = await runCurrentAction(cur, current.approveXIdMergeRequest, { id: curCreate.id });
    const d1BeforeApp = { ...hon.d1.stats };
    const honApp = await callHono(hon, `/${honCreate.body.id}/approve`);
    assert.equal(curApp.ok, true);
    assert.equal(honApp.status, 200);
    assert.equal(honApp.body.message, curApp.message);
    assert.equal(hon.d1.stats.reads - d1BeforeApp.reads, 3, "SA-093 S3 pre-read budget met (<= 3)");
    assert.equal(hon.d1.stats.batches - d1BeforeApp.batches, 1);
    console.log("[MIG-0644] SA-093 standalone read trace:", JSON.stringify(readTraceReceipt(hon.d1, d1BeforeApp)));

    // 3. SA-096 executeXIdMergeRequest (check R2 fence, D1 tables, audit_logs, static_rebuild_queue, wake=0)
    const curExec = await runCurrentAction(cur, current.executeXIdMergeRequest, {
      id: curCreate.id,
      confirm: "MERGE",
    });
    const d1BeforeExec = { ...hon.d1.stats };
    const honExec = await callHono(hon, `/${honCreate.body.id}/execute`, { confirm: "MERGE" });
    const honExecPreReads = hon.d1.stats.reads - d1BeforeExec.reads;
    // Forwarding auditPreloaded(c) skips settings + actor snapshot reads (20 -> 18).
    // Still over the S3 limit of 3; records the current exact-head cost.
    assert.equal(honExecPreReads, 18, "SA-096 current mounted path read baseline (shared admission + preloaded audit)");
    assert.equal(hon.d1.stats.batches - d1BeforeExec.batches, 1);
    console.log("[MIG-0644] SA-096 standalone read trace:", JSON.stringify(readTraceReceipt(hon.d1, d1BeforeExec)));
    assert.equal(curExec.ok, true, curExec.message);
    assert.equal(honExec.status, 200, JSON.stringify(honExec.body));
    assert.equal(honExec.body.ok, true);
    assert.equal(honExec.body.message, curExec.message);

    // Attribution moved from src_x -> tgt_x in both DBs; src_x rejected + alias recorded.
    for (const side of [cur, hon]) {
      assert.equal(side.sqlite.prepare("SELECT approval_status FROM x_users WHERE id = 'src_x'").get().approval_status, "rejected");
      assert.equal(side.sqlite.prepare("SELECT creator_x_user_id FROM videos WHERE id = 'v-mrg-1'").get().creator_x_user_id, "tgt_x");
      assert.equal(side.sqlite.prepare("SELECT x_user_id FROM video_members WHERE id = 'vm-mrg-1'").get().x_user_id, "tgt_x");
      assert.equal(side.sqlite.prepare("SELECT x_user_id FROM video_chapters WHERE id = 'vc-mrg-1'").get().x_user_id, "tgt_x");
      assert.equal(side.sqlite.prepare("SELECT x_user_id, reserved_x_id_snapshot FROM slots WHERE id = 'slot-mrg-1'").get().x_user_id, "tgt_x");
      assert.equal(side.sqlite.prepare("SELECT x_user_id FROM slot_reservation_groups WHERE id = 'srg-mrg-1'").get().x_user_id, "tgt_x");
      assert.equal(side.sqlite.prepare("SELECT related_x_user_id FROM video_moderation_cases WHERE id = 'vmc-mrg-1'").get().related_x_user_id, "tgt_x");
      assert.equal(side.sqlite.prepare("SELECT x_user_id FROM video_interactions WHERE video_id = 'v-mrg-1'").get().x_user_id, "tgt_x");
      assert.equal(side.sqlite.prepare("SELECT x_user_id FROM event_staff WHERE id = 'es-src-0'").get().x_user_id, "tgt_x");
      assert.equal(side.sqlite.prepare('SELECT active_x_user_id FROM "user" WHERE id = \'u_holder\'').get().active_x_user_id, "tgt_x");
      assert.ok(side.sqlite.prepare("SELECT 1 FROM x_user_aliases WHERE x_user_id = 'tgt_x' AND alias_x_id = 'src_x'").get());
    }
    // D-0603-1: queue rows identical; Hono sends 0 wakes while CURRENT sent >= 1.
    const queueSql = "SELECT target_type, target_id, reason, status, requested_by_user_id FROM static_rebuild_queue ORDER BY target_type, target_id";
    assert.deepEqual(hon.sqlite.prepare(queueSql).all(), cur.sqlite.prepare(queueSql).all());
    assert.equal(hon.queueWakes.length, 0, "D-0603-1: Hono must not wake Queue");
    assert.ok(cur.queueWakes.length >= 1);

    // R2 manifest parity (src_x marked non-public in visibility manifest).
    assert.ok(hon.bucket.store.size > 0);
    assert.equal(hon.bucket.store.size, cur.bucket.store.size);

    // Audit field-level parity (ignore random id / timestamp seconds).
    const auditSql = "SELECT table_name, target_id, operation, actor_user_id, actor_x_user_id, retention_class, context FROM audit_logs ORDER BY rowid ASC";
    const stripReqId = (rows) =>
      rows.map((r) => ({
        ...r,
        target_id: r.table_name === "x_identity_requests" ? "<req>" : r.target_id,
      }));
    assert.deepEqual(stripReqId(hon.sqlite.prepare(auditSql).all()), stripReqId(cur.sqlite.prepare(auditSql).all()));

    // 4. SA-095 rejectXIdMergeRevert + SA-097 approveXIdMergeRevert (attribution restored!)
    const seedReverts = (side, parentId) => {
      insert(side.sqlite, "x_identity_requests", {
        id: "rev-rej",
        request_type: "revert_merge",
        requested_by_auth_user_id: "u_root",
        parent_request_id: parentId,
        revert_deadline_at: NOW + 3600,
        status: "pending",
        requested_at: NOW,
        updated_at: NOW,
      });
      insert(side.sqlite, "x_identity_requests", {
        id: "rev-ok",
        request_type: "revert_merge",
        requested_by_auth_user_id: "u_root",
        parent_request_id: parentId,
        revert_deadline_at: NOW + 3600,
        status: "pending",
        requested_at: NOW,
        updated_at: NOW,
      });
    };
    seedReverts(cur, curCreate.id);
    seedReverts(hon, honCreate.body.id);

    const curRevRej = await runCurrentAction(cur, current.rejectXIdMergeRevert, { id: "rev-rej" });
    const d1BeforeRevertReject = { ...hon.d1.stats };
    const honRevRej = await callHono(hon, "/reverts/rev-rej/reject", {});
    const honRevertRejectPreReads = hon.d1.stats.reads - d1BeforeRevertReject.reads;
    console.log("[MIG-0644] SA-095 D1 pre-read baseline:", honRevertRejectPreReads);
    assert.ok(Number.isInteger(honRevertRejectPreReads) && honRevertRejectPreReads >= 0);
    assert.equal(honRevertRejectPreReads, 3, "SA-095 S3 pre-read budget met (<= 3)");
    assert.equal(hon.d1.stats.batches - d1BeforeRevertReject.batches, 1);
    console.log("[MIG-0644] SA-095 standalone read trace:", JSON.stringify(readTraceReceipt(hon.d1, d1BeforeRevertReject)));
    assert.equal(curRevRej.ok, true);
    assert.equal(honRevRej.status, 200);
    assert.equal(honRevRej.body.message, curRevRej.message);

    const curRev = await runCurrentAction(cur, current.approveXIdMergeRevert, {
      id: "rev-ok",
      confirm: "REVERT",
    });
    const d1BeforeRev = { ...hon.d1.stats };
    const honRev = await callHono(hon, "/reverts/rev-ok/approve", { confirm: "REVERT" });
    const honRevPreReads = hon.d1.stats.reads - d1BeforeRev.reads;
    // The paired child/parent SELECT, shared admission, and forwarded auditPreloaded(c)
    // remove the prior settings + actor snapshot reads (6 -> 4). Still over the S3 limit of 3.
    console.log("[MIG-0644] SA-097 D1 pre-read baseline:", honRevPreReads);
    assert.equal(honRevPreReads, 4, "SA-097 fused resource, shared admission, and preloaded audit reads; S3 gate remains open");
    assert.equal(curRev.ok, true, curRev.message);
    assert.equal(honRev.status, 200, JSON.stringify(honRev.body));
    assert.equal(honRev.body.message, curRev.message);
    assert.equal(hon.d1.stats.batches - d1BeforeRev.batches, 1);
    console.log("[MIG-0644] SA-097 standalone read trace:", JSON.stringify(readTraceReceipt(hon.d1, d1BeforeRev)));

    for (const side of [cur, hon]) {
      assert.equal(side.sqlite.prepare("SELECT approval_status FROM x_users WHERE id = 'src_x'").get().approval_status, "approved");
      assert.equal(side.sqlite.prepare("SELECT creator_x_user_id FROM videos WHERE id = 'v-mrg-1'").get().creator_x_user_id, "src_x");
      assert.equal(side.sqlite.prepare("SELECT x_user_id FROM video_members WHERE id = 'vm-mrg-1'").get().x_user_id, "src_x");
      assert.equal(side.sqlite.prepare("SELECT x_user_id FROM event_staff WHERE id = 'es-src-0'").get().x_user_id, "src_x");
      assert.equal(side.sqlite.prepare('SELECT active_x_user_id FROM "user" WHERE id = \'u_holder\'').get().active_x_user_id, "@src_x");
    }
    assert.equal(hon.queueWakes.length, 0);
  });

  test("S3 approvedActorXPairs: unlinked or non-approved admin active_x_user_id still fails closed via D1", async () => {
    for (const [label, status, linked] of [
      ["unlinked approved", "approved", false],
      ["linked pending", "pending", true],
      ["linked rejected", "rejected", true],
    ]) {
      const side = createSide();
      try {
        seedMergeScenario(side.sqlite);
        side.sqlite.prepare("UPDATE x_users SET approval_status = ? WHERE id = 'alice_x'").run(status);
        if (!linked) {
          side.sqlite.exec("DELETE FROM x_user_account_links WHERE auth_user_id = 'u_root' AND x_user_id = 'alice_x'");
        }
        const before = { ...side.d1.stats };
        const res = await callHono(side, "", { from_x_user_id: "src_x", to_x_user_id: "tgt_x" });
        assert.equal(res.status, 409, `${label}: strict audit must fail closed with 409`);
        assert.equal(
          side.d1.stats.reads - before.reads,
          4,
          `${label}: must fall through to D1 loadApprovedActorXPairs (4th pre-read)`,
        );
        assert.equal(
          side.d1.stats.batches - before.batches,
          0,
          `${label}: rejected strict audit must not open a D1 mutation batch`,
        );
      } finally {
        side.sqlite.close();
      }
    }
  });


  test("MIG-0644 SA-095/097: concurrent reject and restore preserve the committed winner", async () => {
    // Interpose only at the outer request's real D1 batch boundary. Run the
    // competing mounted route before allowing the stale batch to execute.
    // No direct SQL write is used to manufacture a competitor.
    for (const winner of ["reject", "approve"]) {
      const side = createSide();
      try {
        // createSide intentionally seeds historical orphans with FK enforcement
        // disabled. Establish that baseline before adding the race scenario;
        // every subsequent stage must preserve the exact violation set.
        const foreignKeyViolations = () => side.sqlite.prepare("PRAGMA foreign_key_check").all()
          .map(({table, rowid, parent, fkid}) => JSON.stringify([table, rowid, parent, fkid])).sort();
        const initialForeignKeyViolations = foreignKeyViolations();
        assert.ok(initialForeignKeyViolations.length > 0, "shared legacy seed has pre-existing FK violations");
        const assertForeignKeysUnchanged = stage =>
          assert.deepEqual(foreignKeyViolations(), initialForeignKeyViolations, winner + ": FK baseline changed at " + stage);
        const { NOW } = seedMergeScenario(side.sqlite);
        assertForeignKeysUnchanged("race seed");
        const created = await callHono(side, "", { from_x_user_id: "src_x", to_x_user_id: "tgt_x" });
        assert.equal(created.status, 200, JSON.stringify(created.body));
        assertForeignKeysUnchanged("create");
        const parentId = created.body.id;
        const approved = await callHono(side, `/${parentId}/approve`);
        assert.equal(approved.status, 200, JSON.stringify(approved.body));
        assertForeignKeysUnchanged("approve");
        const merged = await callHono(side, `/${parentId}/execute`, { confirm: "MERGE" });
        assert.equal(merged.status, 200, JSON.stringify(merged.body));
        assertForeignKeysUnchanged("merge");
        insert(side.sqlite, "x_identity_requests", {
          id: "rev-race", request_type: "revert_merge", requested_by_auth_user_id: "u_root",
          parent_request_id: parentId, revert_deadline_at: NOW + 3600,
          status: "pending", requested_at: NOW, updated_at: NOW,
        });

        assertForeignKeysUnchanged("revert seed");
        const tables = [
          "x_identity_requests", "x_users", "videos", "video_members", "video_chapters",
          "slots", "slot_reservation_groups", "video_moderation_cases", "video_interactions",
          "event_staff", "x_user_aliases", "x_user_account_links", "user",
          "audit_logs", "static_rebuild_queue", "notification_outbox", "public_visibility_fences",
        ];
        const dbState = () => Object.fromEntries(tables.map(table => [table,
          side.sqlite.prepare('SELECT * FROM "' + table + '"').all()
            .map(row => JSON.stringify(row)).sort()]));
        const request = () => side.sqlite.prepare("SELECT * FROM x_identity_requests WHERE id=?").get("rev-race");
        const parent = () => side.sqlite.prepare("SELECT * FROM x_identity_requests WHERE id=?").get(parentId);
        const creator = () => side.sqlite.prepare("SELECT creator_x_user_id FROM videos WHERE id='v-mrg-1'").get().creator_x_user_id;
        const auditCount = () => side.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n;
        const initialParent = parent();
        const initialAudit = auditCount();
        assert.equal(request().status, "pending");
        assert.equal(creator(), "tgt_x");
        const invoke = kind => callHono(side, `/reverts/rev-race/${kind}`,
          kind === "approve" ? { confirm: "REVERT" } : {});
        const originalBatch = side.d1.batch.bind(side.d1);
        let interposed = false;
        let committed;
        let winnerState;
        const batchesBefore = side.d1.stats.batches;
        side.d1.batch = async statements => {
          if (!interposed) {
            interposed = true;
            committed = await invoke(winner);
            winnerState = dbState();
            assertForeignKeysUnchanged("committed winner");
          }
          return originalBatch(statements);
        };
        let losing;
        try {
          losing = await invoke(winner === "reject" ? "approve" : "reject");
        } finally {
          side.d1.batch = originalBatch;
        }

        assert.equal(interposed, true, winner);
        assert.equal(committed?.status, 200, JSON.stringify(committed?.body));
        assert.equal(committed.body.ok, true);
        assert.equal(losing.status, 409, JSON.stringify(losing.body));
        assert.equal(losing.body.ok, false);
        assert.equal(losing.headers.get("cache-control"), "private, no-store");
        assert.equal(side.d1.stats.batches - batchesBefore, 2, "both prepared attempts reach the batch boundary");
        assert.deepEqual(dbState(), winnerState, "loser must not alter winner's canonical D1, audit, queue or outbox state");
        assert.equal(request().status, winner === "reject" ? "rejected" : "done");
        assert.equal(creator(), winner === "reject" ? "tgt_x" : "src_x");
        assert.equal(auditCount() - initialAudit, winner === "reject" ? 1 : 2);
        if (winner === "reject") assert.deepEqual(parent(), initialParent);
        assert.deepEqual(side.queueWakes, [], "candidate Hono path must not wake Queue");
        assertForeignKeysUnchanged("losing batch");

        // A failed restore can perform R2 precommit and compensation. Compare
        // the safety token rather than byte-identical manifest timestamps.
        const fence = side.sqlite.prepare("SELECT fence_token, state FROM public_visibility_fences WHERE entity_type='x_user' AND entity_id='src_x'").get();
        assert.ok(fence);
        assert.equal(fence.state, winner === "reject" ? "blocked" : "release_pending");
        const entries = [...side.bucket.store.values()].flatMap(value => {
          const parsed = JSON.parse(value.text);
          return Array.isArray(parsed.entities) ? parsed.entities : [];
        }).filter(entry => entry.entity_type === "x_user" && entry.entity_id === "src_x");
        assert.equal(entries.length, 1);
        assert.equal(entries[0].fence_token, fence.fence_token);
      } finally {
        side.sqlite.close();
      }
    }
  });

  test("MIG-0644 SA-097 paired read retains CURRENT rejection precedence and no side effects", async () => {
    const cur = createSide();
    const hon = createSide();
    const NOW = Math.floor(Date.now() / 1000);
    const row = (id, overrides = {}) => ({
      id, request_type: "revert_merge", requested_by_auth_user_id: "u_root",
      parent_request_id: "parent-empty", revert_deadline_at: NOW + 3600,
      status: "pending", requested_at: NOW, updated_at: NOW,
      ...overrides,
    });
    const mergeRow = (id, overrides = {}) => row(id, {
      request_type: "merge", source_x_user_id: "alice_x", target_x_user_id: "orph_x",
      parent_request_id: null, revert_deadline_at: null, ...overrides,
    });
    const records = [
      mergeRow("parent-empty", { status: "done" }),
      mergeRow("parent-bad", { status: "done", restore_snapshot_json: "{}" }),
      mergeRow("parent-pending", { restore_snapshot_json: "{}" }),
      mergeRow("wrong-kind"),
      row("blank-id", { parent_request_id: "\u00a0\ufeff\u2003\t" }),
      row("bad-deadline", { revert_deadline_at: 0 }),
      row("fractional-deadline", { revert_deadline_at: NOW + 0.5 }),
      // INTEGER affinity permits finite integral REALs outside signed int64.
      // CURRENT Number.isInteger admits them, so parent lookup must not skip them.
      row("real-deadline-empty", { revert_deadline_at: 2 ** 63 }),
      row("real-deadline-invalid-snapshot", { revert_deadline_at: Number.MAX_VALUE, parent_request_id: "parent-bad" }),
      row("real-deadline-missing-parent", { revert_deadline_at: 1e40, parent_request_id: "missing-parent" }),
      row("expired", { parent_request_id: "missing-parent", revert_deadline_at: NOW - 5 }),
      row("missing-parent-child", { parent_request_id: "missing-parent" }),
      row("empty-parent-child"),
      row("invalid-snapshot", { parent_request_id: "parent-bad" }),
      row("parent-not-done", { parent_request_id: "parent-pending" }),
      row("self-parent", { parent_request_id: "self-parent", restore_snapshot_json: "{}" }),
      row("invalid-child-status", { parent_request_id: "parent-pending", status: "rejected" }),
    ];
    for (const side of [cur, hon]) {
      for (const record of records) insert(side.sqlite, "x_identity_requests", record);
      for (const id of ["real-deadline-empty", "real-deadline-invalid-snapshot", "real-deadline-missing-parent"]) {
        const stored = side.sqlite.prepare("SELECT typeof(revert_deadline_at) AS storage, revert_deadline_at AS deadline FROM x_identity_requests WHERE id = ?").get(id);
        assert.equal(stored.storage, "real", id);
        assert.equal(Number.isInteger(stored.deadline), true, id);
      }
      // Canonical migration 0043 rejects a revert without a parent ID.
      // Explicitly simulate that one corrupt legacy row in the isolated fixture,
      // rather than disabling constraints for otherwise valid test data.
      const corrupt = row("missing-id", { parent_request_id: null, revert_deadline_at: 0 });
      assert.equal(side.sqlite.prepare("PRAGMA ignore_check_constraints").get().ignore_check_constraints, 0);
      assert.throws(() => insert(side.sqlite, "x_identity_requests", corrupt), /x_identity_requests_shape_check/);
      side.sqlite.exec("PRAGMA ignore_check_constraints = ON");
      try {
        insert(side.sqlite, "x_identity_requests", corrupt);
      } finally {
        side.sqlite.exec("PRAGMA ignore_check_constraints = OFF");
      }
      assert.equal(side.sqlite.prepare("PRAGMA ignore_check_constraints").get().ignore_check_constraints, 0);
    }
    const cases = [
      ["absent", 404], ["wrong-kind", 404], ["missing-id", 400],
      ["blank-id", 400], ["bad-deadline", 400], ["fractional-deadline", 400],
      ["real-deadline-empty", 400], ["real-deadline-invalid-snapshot", 409],
      ["real-deadline-missing-parent", 404],
      ["expired", 400], ["missing-parent-child", 404], ["empty-parent-child", 400],
      ["invalid-snapshot", 409], ["parent-not-done", 409], ["self-parent", 409],
      ["invalid-child-status", 409],
    ];
    const state = side => ({
      requests: side.sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all(),
      audits: side.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n,
      bucket: [...side.bucket.store.entries()],
      wakes: [...side.queueWakes],
      writes: side.d1.stats.writes, batches: side.d1.stats.batches,
    });
    const before = state(hon);
    for (const [id, status] of cases) {
      const expected = await runCurrentAction(cur, current.approveXIdMergeRevert, { id, confirm: "REVERT" });
      const reads = hon.d1.stats.reads;
      const actual = await callHono(hon, `/reverts/${id}/approve`, { confirm: "REVERT" });
      assert.equal(expected.ok, false, id);
      assert.equal(actual.status, status, id);
      assert.equal(actual.body.ok, false, id);
      assert.equal(actual.body.message, expected.message, id);
      assert.equal(actual.headers.get("cache-control"), "private, no-store", id);
      assert.equal(hon.d1.stats.reads - reads, 3, id + " shared guard + paired resource read");
      assert.deepEqual(state(hon), before, id + " must not mutate any state");
    }
    cur.sqlite.close();
    hon.sqlite.close();
  });

  test("MIG-0644 SA-097 parent lookup preserves the decoded CURRENT key", async () => {
    const now = Math.floor(Date.now() / 1000);
    const rawIds = [
      ["ASCII", Buffer.from("pair-ascii"), true],
      ["Unicode", Buffer.from("pair-日本"), false],
      ["BOM", Buffer.from("\ufeffpair-bom"), false],
      ["malformed", Buffer.from([112, 97, 105, 114, 45, 255, 120]), false],
      ["truncated", Buffer.from([112, 97, 105, 114, 45, 226, 130]), false],
      ["NUL", Buffer.from([112, 97, 105, 114, 45, 0, 120]), false],
    ];
    for (const [label, raw, keySafe] of rawIds) {
      for (const decoy of [false, true]) {
        const cur = createSide(), hon = createSide();
        try {
          let decodedKey, sameBytes;
          for (const side of [cur, hon]) {
            side.sqlite.prepare("INSERT INTO x_identity_requests (id, request_type, requested_by_auth_user_id, source_x_user_id, target_x_user_id, restore_snapshot_json, status, requested_at, updated_at) VALUES (CAST(? AS TEXT), 'merge', 'u_root', 'alice_x', 'orph_x', '{}', 'done', ?, ?)")
              .run(raw, now, now);
            side.sqlite.prepare("INSERT INTO x_identity_requests (id, request_type, requested_by_auth_user_id, parent_request_id, revert_deadline_at, status, requested_at, updated_at) VALUES ('pair-child', 'revert_merge', 'u_root', CAST(? AS TEXT), ?, 'pending', ?, ?)")
              .run(raw, now + 3600, now, now);
            const key = side.sqlite.prepare("SELECT parent_request_id FROM x_identity_requests WHERE id='pair-child'").get().parent_request_id;
            const identical = Buffer.from(key, "utf8").equals(raw);
            if (decodedKey === undefined) { decodedKey = key; sameBytes = identical; }
            else { assert.equal(key, decodedKey); assert.equal(identical, sameBytes); }
            if (decoy && !identical) {
              insert(side.sqlite, "x_identity_requests", {
                id: key, request_type: "merge", requested_by_auth_user_id: "u_root",
                source_x_user_id: "alice_x", target_x_user_id: "orph_x",
                status: "done", requested_at: now, updated_at: now,
              });
            }
          }
          const state = side => ({
            requests: side.sqlite.prepare("SELECT hex(CAST(id AS BLOB)) AS key, hex(CAST(parent_request_id AS BLOB)) AS parent, restore_snapshot_json, status, updated_at FROM x_identity_requests ORDER BY id").all(),
            audits: side.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n,
            bucket: [...side.bucket.store.entries()], wakes: [...side.queueWakes],
            writes: side.d1.stats.writes, batches: side.d1.stats.batches,
          });
          const before = state(hon), beforeCurrent = state(cur);
          const expected = await runCurrentAction(cur, current.approveXIdMergeRevert, { id: "pair-child", confirm: "REVERT" });
          const reads = hon.d1.stats.reads;
          const actual = await callHono(hon, "/reverts/pair-child/approve", { confirm: "REVERT" });
          assert.equal(expected.ok, false, label);
          assert.equal(actual.status, sameBytes ? 409 : decoy ? 400 : 404, label);
          assert.equal(actual.body.ok, false, label);
          assert.equal(actual.body.message, expected.message, label);
          assert.equal(actual.headers.get("cache-control"), "private, no-store", label);
          assert.equal(hon.d1.stats.reads - reads, keySafe ? 3 : 4, label + " only uncertain keys need fallback");
          assert.deepEqual(state(hon), before, label);
          assert.deepEqual(state(cur), beforeCurrent, label);
        } finally {
          cur.sqlite.close();
          hon.sqlite.close();
        }
      }
    }
  });

  test("MIG-0644 SA-097 paired lookup provider failure preserves private 503", async () => {
    const side = createSide();
    const originalPrepare = side.d1.prepare;
    let pairAttempts = 0;
    side.d1.prepare = sqlText => {
      if (sqlText.startsWith("WITH requested_revert AS")) {
        pairAttempts += 1;
        throw new Error("PRIVATE_PAIR_PROVIDER_CANARY");
      }
      return originalPrepare(sqlText);
    };
    try {
      const before = { ...side.d1.stats };
      const response = await callHono(side, "/reverts/missing/approve", { confirm: "REVERT" });
      assert.equal(pairAttempts, 1);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(response.body, {
        ok: false, message: "管理操作を処理できませんでした。再度お試しください。",
      });
      assert.equal(side.d1.stats.writes, before.writes);
      assert.equal(side.d1.stats.batches, before.batches);
      assert.equal(side.bucket.store.size, 0);
      assert.deepEqual(side.queueWakes, []);
    } finally {
      side.d1.prepare = originalPrepare;
      side.sqlite.close();
    }
  });

  test("MIG-0644 SA-097 paired receipt rejects incomplete or forged rows before side effects", async () => {
    const side = createSide();
    const now = Math.floor(Date.now() / 1000);
    const base = { requested_by_auth_user_id: "u_root", requested_at: now, updated_at: now };
    insert(side.sqlite, "x_identity_requests", {
      ...base, id: "receipt-parent", request_type: "merge", status: "done",
      source_x_user_id: "alice_x", target_x_user_id: "orph_x",
    });
    insert(side.sqlite, "x_identity_requests", {
      ...base, id: "receipt-child", request_type: "revert_merge", status: "pending",
      parent_request_id: "receipt-parent", revert_deadline_at: now + 3600,
    });
    const originalPrepare = side.d1.prepare;
    let getterCalls = 0;
    const faults = [
      (r) => ({ ...r, success: false }),
      (r) => ({ ...r, success: 1 }),
      (r) => ({ results: r.results }),
      (r) => Object.defineProperty({ ...r }, "success", { get() { getterCalls += 1; throw new Error("PAIR_CANARY"); } }),
      (r) => Object.defineProperty({ ...r }, "results", { get() { getterCalls += 1; throw new Error("PAIR_CANARY"); } }),
      (r) => ({ ...r, results: Object.defineProperty([...r.results], "0", { get() { getterCalls += 1; throw new Error("PAIR_CANARY"); } }) }),
      (r) => ({ ...r, results: new Array(2) }),
      (r) => ({ ...r, results: null }),
      (r, child, parent) => ({ ...r, results: [child, parent, child] }),
      (r, child) => ({ ...r, results: [child, child] }),
      (r, child, parent) => ({ ...r, results: [parent] }),
      // A child-only result is valid only when SQL reports no paired parent.
      (r, child) => ({ ...r, results: [child] }),
      (r, child, parent) => ({ ...r, results: [{ ...child, pair_parent_present: 0 }, parent] }),
      (r, child, parent) => ({ ...r, results: [child, { ...parent, pair_parent_present: 0 }] }),
      (r, child, parent) => ({ ...r, results: [{ ...child, pair_parent_present: "1" }, parent] }),
      (r, child, parent) => ({ ...r, results: [child, { ...parent, pair_parent_present: null }] }),
      (r, child, parent) => {
        const { pair_parent_present, ...partial } = child;
        return { ...r, results: [partial, parent] };
      },
      (r, child, parent) => {
        const { pair_parent_present, ...partial } = parent;
        return { ...r, results: [child, partial] };
      },
      (r, child, parent) => ({ ...r, results: [Object.defineProperty({ ...child }, "pair_parent_present", {
        get() { getterCalls += 1; throw new Error("PAIR_CANARY"); },
      }), parent] }),
      (r, child, parent) => ({ ...r, results: [child, Object.defineProperty({ ...parent }, "pair_parent_present", {
        get() { getterCalls += 1; throw new Error("PAIR_CANARY"); },
      })] }),
      (r, child, parent) => ({ ...r, results: [{ ...child, id: "other" }, parent] }),
      (r, child, parent) => ({ ...r, results: [child, { ...parent, id: "other" }] }),
      (r, child, parent) => ({ ...r, results: [{ ...child, pair_key_safe: 0 }, parent] }),
      (r, child, parent) => ({ ...r, results: [child, { ...parent, pair_key_safe: 0 }] }),
      (r, child, parent) => ({ ...r, results: [{ ...child, pair_key_safe: "1" }, parent] }),
      (r, child, parent) => {
        const { pair_key_safe, ...partial } = child;
        return { ...r, results: [partial, parent] };
      },
      (r, child, parent) => ({ ...r, results: [Object.defineProperty({ ...child }, "pair_key_safe", {
        get() { getterCalls += 1; throw new Error("PAIR_CANARY"); },
      }), parent] }),
      (r, child, parent) => {
        const { restore_snapshot_json, ...partial } = parent;
        return { ...r, results: [child, partial] };
      },
      (r, child, parent) => ({ ...r, results: [Object.create(child), parent] }),
      (r, child, parent) => ({
        ...r, results: [child, Object.defineProperty({ ...parent }, "restore_snapshot_json", {
          get() { getterCalls += 1; throw new Error("PAIR_CANARY"); },
        })],
      }),
      (r, child, parent) => ({
        ...r, results: [Object.defineProperty({ ...child }, "row_kind", {
          get() { getterCalls += 1; throw new Error("PAIR_CANARY"); },
        }), parent],
      }),
      (r, child, parent) => ({ ...r, results: [{ ...child, status: { invalid: true } }, parent] }),
      (r, child, parent) => ({ ...r, results: [child, new Proxy(parent, {
        getOwnPropertyDescriptor() { throw new Error("PAIR_CANARY"); },
      })] }),
    ];
    const state = () => ({
      requests: side.sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all(),
      audits: side.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n,
      bucket: [...side.bucket.store.entries()],
      wakes: [...side.queueWakes],
      writes: side.d1.stats.writes,
      batches: side.d1.stats.batches,
    });
    const before = state();
    try {
      for (const fault of faults) {
        let attempts = 0;
        side.d1.prepare = sqlText => {
          const prepared = originalPrepare(sqlText);
          if (!sqlText.startsWith("WITH requested_revert AS")) return prepared;
          return {
            ...prepared,
            bind(...params) {
              assert.equal(params.length, 3);
              const bound = prepared.bind(...params);
              return {
                ...bound,
                async all() {
                  const result = await bound.all();
                  attempts += 1;
                  assert.equal(result.results.length, 2);
                  const child = result.results.find(row => row.row_kind === "request");
                  const parent = result.results.find(row => row.row_kind === "parent");
                  assert.ok(child && parent);
                  assert.equal(child.pair_parent_present, 1);
                  assert.equal(parent.pair_parent_present, 1);
                  return fault(result, child, parent);
                },
              };
            },
          };
        };
        const reads = side.d1.stats.reads;
        const response = await callHono(side, "/reverts/receipt-child/approve", { confirm: "REVERT" });
        assert.equal(attempts, 1);
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(response.body, {
          ok: false, message: "管理操作を処理できませんでした。再度お試しください。",
        });
        assert.equal(side.d1.stats.reads - reads, 3, "shared guard + one paired query");
        assert.deepEqual(state(), before);
      }
      assert.equal(getterCalls, 0, "row accessors must not run");
      side.d1.prepare = originalPrepare;
      const healthy = await callHono(side, "/reverts/receipt-child/approve", { confirm: "REVERT" });
      assert.equal(healthy.status, 400);
      assert.equal(healthy.body.message, "親統合申請に差し戻し用snapshotがありません。");
      assert.deepEqual(state(), before);
    } finally {
      side.d1.prepare = originalPrepare;
      side.sqlite.close();
    }
  });

  test("MIG-0644: single request and X identity receipts reject malformed provider data", async () => {
    const side = createSide();
    seedMergeScenario(side.sqlite);
    const originalPrepare = side.d1.prepare;
    let getterCalls = 0;
    const getter = (object, key) => Object.defineProperty(object, key, {
      get() { getterCalls += 1; throw new Error("RECEIPT_PRIVATE_CANARY"); },
    });
    try {
      const createBody = { from_x_user_id: "src_x", to_x_user_id: "tgt_x" };
      const created = await callHono(side, "", createBody);
      assert.equal(created.status, 200);
      const id = created.body.id;
      const state = () => ({
        requests: side.sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all(),
        audits: side.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n,
        bucket: [...side.bucket.store.entries()],
        wakes: [...side.queueWakes],
        writes: side.d1.stats.writes,
        batches: side.d1.stats.batches,
      });
      const before = state();
      const singleFaults = [
        () => undefined,
        row => ({ ...row, id: "different-request" }),
        row => Object.create(row),
        row => { const { restore_snapshot_json, ...partial } = row; return partial; },
        row => ({ ...row, status: { invalid: true } }),
        row => getter({ ...row }, "restore_snapshot_json"),
      ];
      const allFaults = [
        r => ({ ...r, success: false }),
        r => getter({ ...r }, "success"),
        r => getter({ ...r }, "results"),
        r => Object.create(r),
        r => ({ ...r, results: [r.results[0], r.results[0]] }),
        r => ({ ...r, results: [{ id: "unexpected" }, r.results[1]] }),
        r => ({ ...r, results: [getter({ ...r.results[0] }, "id"), r.results[1]] }),
        r => ({ ...r, results: getter([...r.results], "0") }),
        r => ({ ...r, results: new Array(2) }),
      ];
      for (const [method, sqlPrefix, path, body, faults] of [
        ["all", "SELECT id FROM x_users WHERE id IN", "", createBody, allFaults],
        ["first", "SELECT id, request_type, requested_by_auth_user_id", "/" + id + "/approve", {}, singleFaults],
        ["first", "SELECT id, request_type, requested_by_auth_user_id", "/" + id + "/execute", { confirm: "MERGE" }, singleFaults],
      ]) {
        for (const fault of faults) {
          let attempts = 0;
          side.d1.prepare = sqlText => {
            const prepared = originalPrepare(sqlText);
            if (!sqlText.startsWith(sqlPrefix)) return prepared;
            return {
              ...prepared,
              bind(...params) {
                const bound = prepared.bind(...params);
                return {
                  ...bound,
                  async [method]() {
                    const result = await bound[method]();
                    attempts += 1;
                    assert.ok(result);
                    return fault(result);
                  },
                };
              },
            };
          };
          const reads = side.d1.stats.reads;
          const response = await callHono(side, path, body);
          assert.equal(attempts, 1);
          assert.equal(response.status, 503);
          assert.equal(response.headers.get("cache-control"), "private, no-store");
          assert.deepEqual(response.body, {
            ok: false, message: "管理操作を処理できませんでした。再度お試しください。",
          });
          assert.equal(side.d1.stats.reads - reads, 3);
          assert.deepEqual(state(), before);
        }
      }
      assert.equal(getterCalls, 0);
      side.d1.prepare = originalPrepare;
      const missing = await callHono(side, "/missing/approve", {});
      assert.equal(missing.status, 404);
      const missingX = await callHono(side, "", { ...createBody, to_x_user_id: "missing_x" });
      assert.equal(missingX.status, 404);
      assert.deepEqual(state(), before);
      const approved = await callHono(side, "/" + id + "/approve", {});
      assert.equal(approved.status, 200);
      assert.equal(side.sqlite.prepare("SELECT status FROM x_identity_requests WHERE id=?").get(id).status, "approved");
    } finally {
      side.d1.prepare = originalPrepare;
      side.sqlite.close();
    }
  });

  test("MIG-0644 SA-093/094/095: conflict responses never reflect unknown receipt status", async () => {
    const side = createSide();
    seedMergeScenario(side.sqlite);
    const originalPrepare = side.d1.prepare;
    try {
      const created = await callHono(side, "", { from_x_user_id: "src_x", to_x_user_id: "tgt_x" });
      assert.equal(created.status, 200);
      const id = created.body.id;
      const now = Math.floor(Date.now() / 1000);
      const revertId = "status-conflict-revert";
      insert(side.sqlite, "x_identity_requests", {
        id: revertId, request_type: "revert_merge", status: "pending",
        requested_by_auth_user_id: "u_root", parent_request_id: id,
        revert_deadline_at: now + 3600, requested_at: now, updated_at: now,
      });
      const state = () => ({
        requests: side.sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all(),
        audits: side.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n,
        bucket: [...side.bucket.store.entries()],
        wakes: [...side.queueWakes],
        writes: side.d1.stats.writes,
        batches: side.d1.stats.batches,
      });
      const before = state();
      const valid = ["approved", "rejected", "done", "cancelled"];
      const invalid = ["PRIVATE_STATUS_CANARY", "", "approved ", "APPROVED", "pending\u0000PRIVATE_STATUS_CANARY",
        "unknown\nPRIVATE_STATUS_CANARY", null, 0, 1.5];
      for (const [path, expectedId] of [
        ["/" + id + "/approve", id], ["/" + id + "/reject", id],
        ["/reverts/" + revertId + "/reject", revertId],
      ]) {
        for (const status of [...valid, ...invalid]) {
          let attempts = 0;
          side.d1.prepare = sqlText => {
            const prepared = originalPrepare(sqlText);
            if (!sqlText.startsWith("SELECT id, request_type, requested_by_auth_user_id")) return prepared;
            return {
              ...prepared,
              bind(...params) {
                const bound = prepared.bind(...params);
                return {
                  ...bound,
                  async first() {
                    const result = await bound.first();
                    assert.equal(result.id, expectedId);
                    attempts += 1;
                    return { ...result, status };
                  },
                };
              },
            };
          };
          const reads = side.d1.stats.reads;
          const response = await callHono(side, path, {});
          const message = valid.includes(status)
            ? "status=" + status + " は変更できません。"
            : "状態不明の申請は変更できません。";
          assert.equal(attempts, 1);
          assert.equal(response.status, 409);
          assert.equal(response.headers.get("cache-control"), "private, no-store");
          assert.deepEqual(response.body, { ok: false, message });
          assert.equal(side.d1.stats.reads - reads, 3);
          assert.deepEqual(state(), before);
        }
      }
      side.d1.prepare = originalPrepare;
      assert.equal((await callHono(side, "/" + id + "/approve", {})).status, 200);
      assert.equal(side.sqlite.prepare("SELECT status FROM x_identity_requests WHERE id=?").get(id).status, "approved");
    } finally {
      side.d1.prepare = originalPrepare;
      side.sqlite.close();
    }
  });

  test("MIG-0644 SA-097 backwards clock correction retains eligible parent lookup", async () => {
    const side = createSide();
    const NOW = Math.floor(Date.now() / 1000);
    const base = { requested_by_auth_user_id: "u_root", requested_at: NOW, updated_at: NOW };
    insert(side.sqlite, "x_identity_requests", {
      ...base, id: "clock-parent", request_type: "merge", status: "done",
      source_x_user_id: "alice_x", target_x_user_id: "orph_x",
    });
    insert(side.sqlite, "x_identity_requests", {
      ...base, id: "clock-child", request_type: "revert_merge", status: "pending",
      parent_request_id: "clock-parent", revert_deadline_at: NOW - 1,
    });
    const originalNow = Date.now;
    const originalPrepare = side.d1.prepare;
    let clock = NOW * 1000;
    let pairReads = 0;
    Date.now = () => clock;
    side.d1.prepare = sqlText => {
      const prepared = originalPrepare(sqlText);
      if (!sqlText.startsWith("WITH requested_revert AS")) return prepared;
      return {
        ...prepared,
        bind(...params) {
          const bound = prepared.bind(...params);
          return {
            ...bound,
            async all() {
              const result = await bound.all();
              pairReads += 1;
              assert.equal(result.results.length, 1, "expired at SQL lookup start");
              clock -= 2000;
              return result;
            },
          };
        },
      };
    };
    try {
      const before = { ...side.d1.stats };
      const response = await callHono(side, "/reverts/clock-child/approve", { confirm: "REVERT" });
      assert.equal(pairReads, 1);
      assert.equal(response.status, 400);
      assert.equal(response.body.message, "親統合申請に差し戻し用snapshotがありません。");
      assert.equal(side.d1.stats.reads - before.reads, 4);
      assert.equal(side.d1.stats.writes, before.writes);
      assert.equal(side.d1.stats.batches, before.batches);
      assert.deepEqual(side.queueWakes, []);
    } finally {
      Date.now = originalNow;
      side.d1.prepare = originalPrepare;
      side.sqlite.close();
    }
  });

  test("MIG-0644 SA-096: malformed existing manifest receipts never enable an unconditional write", async () => {
    const side = createSide();
    seedMergeScenario(side.sqlite);
    const originalGet = side.bucket.get;
    const originalPut = side.bucket.put;
    try {
      const created = await callHono(side, "", { from_x_user_id: "src_x", to_x_user_id: "tgt_x" });
      assert.equal(created.status, 200);
      const id = created.body.id;
      assert.equal((await callHono(side, "/" + id + "/approve", {})).status, 200);
      const text = JSON.stringify({ schema_version: 1, revision: 1, generated_at: 1, entities: [] });
      const before = {
        writes: side.d1.stats.writes, batches: side.d1.stats.batches,
        requests: side.sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all(),
        bucket: [...side.bucket.store.entries()], wakes: [...side.queueWakes],
      };
      const faults = [
        { etag: "" }, { etag: " \t" }, { etag: undefined }, { etag: null }, { etag: 1 },
        { size: -1 }, { size: 0.5 }, { size: 1024 * 1024 + 1 }, { size: "20" },
        { get etag() { throw Error("PRIVATE_ETAG_CANARY"); } },
        { get size() { throw Error("PRIVATE_SIZE_CANARY"); } },
      ];
      for (const fault of faults) {
        let gets = 0, reads = 0, cancels = 0, puts = 0;
        side.bucket.get = async () => {
          gets++;
          const object = { etag: "existing", size: Buffer.byteLength(text),
            text: async () => { reads++; return text; },
            body: { cancel: async () => { cancels++; } },
          };
          Object.defineProperties(object, Object.getOwnPropertyDescriptors(fault));
          return object;
        };
        side.bucket.put = async () => { puts++; throw Error("unexpected write"); };
        const result = await callHono(side, "/" + id + "/execute", { confirm: "MERGE" });
        assert.equal(result.status, 409);
        assert.deepEqual(result.body, { ok: false, id, message: "X ID統合を安全に確定できませんでした。" });
        assert.equal(result.headers.get("cache-control"), "private, no-store");
        assert.ok(gets >= 1);
        assert.equal(reads, 0);
        assert.equal(cancels, gets);
        assert.equal(puts, 0);
        assert.deepEqual({
          writes: side.d1.stats.writes, batches: side.d1.stats.batches,
          requests: side.sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all(),
          bucket: [...side.bucket.store.entries()], wakes: [...side.queueWakes],
        }, before);
      }
      // Metadata can understate or overstate a valid JSON receipt. Even a
      // schema-valid manifest must not reach CAS or the atomic identity batch
      // unless its supplied byte count matches the actual UTF-8 body.
      const unicodeText = JSON.stringify({ schema_version: 1, revision: 1, generated_at: 1,
        entities: [], extra: "日本語😀" });
      const oversizedText = text + " ".repeat(1024 * 1024);
      for (const [actualText, declaredSize] of [
        [text, Buffer.byteLength(text) - 1],
        [text, Buffer.byteLength(text) + 1],
        [text, 0],
        [unicodeText, unicodeText.length],
        [oversizedText, Buffer.byteLength(text)],
        [oversizedText, undefined],
      ]) {
        let gets = 0, reads = 0, cancels = 0, puts = 0;
        side.bucket.get = async () => {
          gets++;
          return { etag: "existing", size: declaredSize,
            text: async () => { reads++; return actualText; },
            body: { cancel: async () => { cancels++; } },
          };
        };
        side.bucket.put = async () => { puts++; throw Error("unexpected write"); };
        const result = await callHono(side, "/" + id + "/execute", { confirm: "MERGE" });
        assert.equal(result.status, 409);
        assert.deepEqual(result.body, { ok: false, id, message: "X ID統合を安全に確定できませんでした。" });
        assert.equal(result.headers.get("cache-control"), "private, no-store");
        assert.ok(gets >= 1);
        assert.equal(reads, gets);
        assert.equal(cancels, gets);
        assert.equal(puts, 0);
        assert.deepEqual({
          writes: side.d1.stats.writes, batches: side.d1.stats.batches,
          requests: side.sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all(),
          bucket: [...side.bucket.store.entries()], wakes: [...side.queueWakes],
        }, before);
      }
      // A rejected native text() also releases the body; failure to cancel
      // must not replace the route's fixed response or reach the D1 batch.
      let gets = 0, reads = 0, cancels = 0, puts = 0;
      side.bucket.get = async () => {
        gets++;
        return { etag: "existing", size: Buffer.byteLength(text),
          text: async () => { reads++; throw Error("PRIVATE_TEXT_CANARY"); },
          body: { cancel: async () => { cancels++; throw Error("PRIVATE_CANCEL_CANARY"); } },
        };
      };
      side.bucket.put = async () => { puts++; throw Error("unexpected write"); };
      const failed = await callHono(side, "/" + id + "/execute", { confirm: "MERGE" });
      assert.equal(failed.status, 409);
      assert.deepEqual(failed.body, { ok: false, id, message: "X ID統合を安全に確定できませんでした。" });
      assert.ok(gets >= 1);
      assert.equal(reads, gets);
      assert.equal(cancels, gets);
      assert.equal(puts, 0);
      assert.deepEqual({
        writes: side.d1.stats.writes, batches: side.d1.stats.batches,
        requests: side.sqlite.prepare("SELECT * FROM x_identity_requests ORDER BY id").all(),
        bucket: [...side.bucket.store.entries()], wakes: [...side.queueWakes],
      }, before);
      side.bucket.get = originalGet;
      side.bucket.put = originalPut;
      assert.equal((await callHono(side, "/" + id + "/execute", { confirm: "MERGE" })).status, 200);
    } finally {
      side.bucket.get = originalGet;
      side.bucket.put = originalPut;
      side.sqlite.close();
    }
  });

  test("SEC: hostile diagnostics cannot replace fixed X merge failure responses", async () => {
    const side = createSide();
    seedMergeScenario(side.sqlite);
    const originalConsoleError = console.error;
    console.error = () => {
      throw new Error("diagnostic sink failure must not escape");
    };

    try {
      // SA-092: a failed atomic batch still returns the fixed 409 when logging throws.
      const originalBatch = side.d1.batch;
      side.d1.batch = async () => {
        throw new Error("private database failure");
      };
      const beforeCreateCount = side.sqlite.prepare(
        "SELECT COUNT(*) AS n FROM x_identity_requests",
      ).get().n;
      const createFailure = await callHono(side, "", {
        from_x_user_id: "src_x",
        to_x_user_id: "tgt_x",
      });
      assert.equal(createFailure.status, 409);
      assert.deepEqual(createFailure.body, {
        ok: false,
        message: "更新が競合したか、監査記録に失敗しました。再読み込みしてお試しください。",
      });
      assert.equal(
        side.sqlite.prepare("SELECT COUNT(*) AS n FROM x_identity_requests").get().n,
        beforeCreateCount,
      );
      side.d1.batch = originalBatch;

      // SA-093: the decision path has the same fixed-response guarantee.
      const created = await callHono(side, "", {
        from_x_user_id: "src_x",
        to_x_user_id: "tgt_x",
      });
      assert.equal(created.status, 200);
      side.d1.batch = async () => {
        throw new Error("private decision batch failure");
      };
      const approveFailure = await callHono(side, `/${created.body.id}/approve`, {});
      assert.equal(approveFailure.status, 409);
      assert.deepEqual(approveFailure.body, {
        ok: false,
        message: "更新が競合したか、監査記録に失敗しました。再読み込みしてお試しください。",
      });
      assert.equal(
        side.sqlite.prepare("SELECT status FROM x_identity_requests WHERE id = ?").get(created.body.id).status,
        "pending",
      );
      side.d1.batch = originalBatch;

      const approved = await callHono(side, `/${created.body.id}/approve`, {});
      assert.equal(approved.status, 200);

      // SA-096: an Error with a throwing message getter is classified as unknown.
      const errorWithThrowingMessage = new Error("must not be read");
      Object.defineProperty(errorWithThrowingMessage, "message", {
        configurable: true,
        get() {
          throw new Error("message getter failure");
        },
      });
      const writesBeforeGetterFailure = side.d1.stats.writes;
      const batchesBeforeGetterFailure = side.d1.stats.batches;
      side.bucket.get = async () => {
        throw errorWithThrowingMessage;
      };
      const getterFailure = await callHono(
        side,
        `/${created.body.id}/execute`,
        { confirm: "MERGE" },
      );
      assert.equal(getterFailure.status, 409);
      assert.deepEqual(getterFailure.body, {
        ok: false,
        id: created.body.id,
        message: "X ID統合を安全に確定できませんでした。",
      });
      assert.equal(side.d1.stats.writes, writesBeforeGetterFailure);
      assert.equal(side.d1.stats.batches, batchesBeforeGetterFailure);

      // A Proxy getPrototypeOf trap must likewise be treated as an unknown failure.
      side.bucket.get = async () => {
        throw new Proxy({}, {
          getPrototypeOf() {
            throw new Error("hostile getPrototypeOf trap");
          },
        });
      };
      const proxyFailure = await callHono(
        side,
        `/${created.body.id}/execute`,
        { confirm: "MERGE" },
      );
      assert.equal(proxyFailure.status, 409);
      assert.deepEqual(proxyFailure.body, {
        ok: false,
        id: created.body.id,
        message: "X ID統合を安全に確定できませんでした。",
      });
      assert.equal(side.d1.stats.writes, writesBeforeGetterFailure);
      assert.equal(side.d1.stats.batches, batchesBeforeGetterFailure);
      assert.equal(side.queueWakes.length, 0);
    } finally {
      console.error = originalConsoleError;
    }
  });

  test("MIG-0644 T03: guards reject non-admin, anonymous, cross-origin, CostGuard stop, and bad confirm with 0 writes", async () => {
    const side = createSide();
    seedMergeScenario(side.sqlite);
    const NOW = Math.floor(Date.now() / 1000);
    insert(side.sqlite, "x_identity_requests", {
      id: "req-pending",
      request_type: "merge",
      requested_by_auth_user_id: "u_root",
      source_x_user_id: "src_x",
      target_x_user_id: "tgt_x",
      status: "approved",
      requested_at: NOW,
      updated_at: NOW,
    });

    const beforeWrites = () => ({
      writes: side.d1.stats.writes,
      batches: side.d1.stats.batches,
      audits: side.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n,
    });
    const baseline = beforeWrites();

    // 1. Cross-origin -> 403 invalid_origin, 0 D1 reads/writes
    const r0 = side.d1.stats.reads;
    const badOrigin = await callHono(side, "", { from_x_user_id: "src_x", to_x_user_id: "tgt_x" }, {
      headers: { Origin: "https://evil.invalid" },
    });
    assert.equal(badOrigin.status, 403);
    assert.equal(side.d1.stats.reads, r0);

    // 2. Anonymous -> 401; non-admin / moderator / banned -> 403
    assert.equal((await callHono(side, "", { from_x_user_id: "src_x", to_x_user_id: "tgt_x" }, { token: null })).status, 401);
    for (const tok of ["alice", "bob", "badmin"]) {
      const r = await callHono(side, "/req-pending/execute", { confirm: "MERGE" }, { token: tok });
      assert.equal(r.status, 403, `token ${tok} must be denied`);
    }

    // 3. CostGuard maintenance -> 503
    side.sqlite.prepare("UPDATE system_settings SET operation_mode = 'maintenance' WHERE id = 'default'").run();
    const maint = await callHono(side, "", { from_x_user_id: "src_x", to_x_user_id: "tgt_x" });
    assert.equal(maint.status, 503);
    side.sqlite.prepare("UPDATE system_settings SET operation_mode = 'normal' WHERE id = 'default'").run();

    // 4. Missing/wrong confirm -> 400 matching CURRENT domain message
    const badConfirm = await callHono(side, "/req-pending/execute", { confirm: "NOPE" });
    assert.equal(badConfirm.status, 400);
    assert.deepEqual(badConfirm.body, { ok: false, message: "確認文字列 MERGE が必要です。" });

    // 5. Missing BUCKET on public fence transition fails closed with 503 and 0 D1 writes
    const noBucket = await callHono(
      side,
      "/req-pending/execute",
      { confirm: "MERGE" },
      { envOverride: { ...side.env, BUCKET: undefined } },
    );
    assert.equal(noBucket.status, 503);
    assert.equal(noBucket.body.ok, false);

    assert.deepEqual(beforeWrites(), baseline, "rejected requests must perform 0 DB writes");
  });

  test("MIG-0644 T04: #376 regression merging >100 X references succeeds without SQL bind limit failure", async () => {
    const side = createSide();
    // 115 event_staff rows (with 114 promoted target owners > 100 bind ceiling) across 15 events? Wait: 115 events * 3 = 345 targets > 100 queue target limit!
    // Instead: seed 115 video_chapters + 20 slots on 2 videos / 1 event -> >135 X references within 100 static_rebuild target limit!
    const { NOW } = seedMergeScenario(side.sqlite);
    for (let i = 0; i < 120; i += 1) {
      insert(side.sqlite, "video_chapters", {
        id: `vc-bulk-${i}`,
        video_id: "v-mrg-1",
        chapter_time: 100 + i,
        chapter_label: `Chapter ${i}`,
        note: "",
        x_user_id: "src_x",
        created_at: NOW,
        updated_at: NOW,
      });
    }
    const created = await callHono(side, "", { from_x_user_id: "src_x", to_x_user_id: "tgt_x" });
    assert.equal(created.status, 200);
    const approved = await callHono(side, `/${created.body.id}/approve`, {});
    assert.equal(approved.status, 200);
    const executed = await callHono(side, `/${created.body.id}/execute`, { confirm: "MERGE" });
    assert.equal(executed.status, 200, JSON.stringify(executed.body));
    assert.equal(executed.body.ok, true);
    assert.equal(
      side.sqlite.prepare("SELECT COUNT(*) AS n FROM video_chapters WHERE x_user_id = 'tgt_x'").get().n,
      121,
    );
    assert.equal(
      side.sqlite.prepare("SELECT COUNT(*) AS n FROM video_chapters WHERE x_user_id = 'src_x'").get().n,
      0,
    );
  });
} else {
  test("U01: create schema uses the two CURRENT FormData keys", () => {
  assert.deepEqual(
    AdminXIdMergeCreateBodySchema.parse({
      from_x_user_id: "@source",
      to_x_user_id: "@target",
    }),
    { from_x_user_id: "@source", to_x_user_id: "@target" },
  );
  // CURRENT handles missing/null values in the domain validator rather than
  // turning them into an unrelated transport error.
  assert.deepEqual(AdminXIdMergeCreateBodySchema.parse({}), {});
  assert.deepEqual(
    AdminXIdMergeCreateBodySchema.parse({
      from_x_user_id: null,
      to_x_user_id: 123,
    }),
    { from_x_user_id: null, to_x_user_id: 123 },
  );
  assert.equal(
    AdminXIdMergeCreateBodySchema.safeParse({
      from_x_user_id: { unexpected: "object" },
      to_x_user_id: "target",
    }).success,
    false,
  );
});

test("U01: IDs are path params, not JSON body fields", () => {
  assert.deepEqual(
    AdminXIdMergeDecisionBodySchema.parse({ id: "malicious-body-id" }),
    {},
  );
  assert.deepEqual(
    AdminXIdMergeConfirmBodySchema.parse({
      id: "body-id",
      confirm: "MERGE",
    }),
    { confirm: "MERGE" },
  );
  // Preserve CURRENT's domain-level missing/incorrect confirm messages.
  assert.deepEqual(AdminXIdMergeConfirmBodySchema.parse({}), {});
  assert.deepEqual(
    AdminXIdMergeConfirmBodySchema.parse({ confirm: "WRONG" }),
    { confirm: "WRONG" },
  );
});

test("U01: result contract keeps CURRENT success and failure shapes", () => {
  assert.deepEqual(
    AdminXIdMergeResultSchema.parse({
      ok: true,
      id: "xmerge-1",
      message: "created",
    }),
    { ok: true, id: "xmerge-1", message: "created" },
  );
  assert.deepEqual(
    AdminXIdMergeResultSchema.parse({ ok: false, message: "denied" }),
    { ok: false, message: "denied" },
  );
  assert.equal(AdminXIdMergeResultSchema.safeParse({ id: "no-ok" }).success, false);
});

test("U01: all six CURRENT actions and SA-110 dispatcher are present", () => {
  const source = readFileSync(
    new URL("../../../src/lib/actions/xid-merge-admin.ts", import.meta.url),
    "utf8",
  );
  for (const action of [
    "createXIdMergeRequest",
    "approveXIdMergeRequest",
    "rejectXIdMergeRequest",
    "rejectXIdMergeRevert",
    "executeXIdMergeRequest",
    "approveXIdMergeRevert",
  ]) {
    assert.match(source, new RegExp(`export async function ${action}\\(formData: FormData\\)`));
  }
  assert.match(source, /requireAdminWrite\("xid_links"\)/);
  const page = readFileSync(
    new URL("../../../app/(admin)/admin/x-id-merges/page.tsx", import.meta.url),
    "utf8",
  );
  assert.match(page, /async function run\(action:/);
  assert.match(page, /await action\(formData\)/);
});

test("U01: documented D-17-4 method/URL agreement remains unchanged", () => {
  const decisions = readFileSync(
    new URL("../../../docs/migration/OPEN_DECISIONS.md", import.meta.url),
    "utf8",
  );
  const contractLine = decisions.split("\n").find((line) =>
    line.includes("- MIG-0644: SA-092"),
  );
  assert.ok(contractLine, "MIG-0644 D-17-4 path agreement must exist");
  for (const path of [
    "POST /api/admin/x-id-merges`",
    "POST /api/admin/x-id-merges/:id/approve",
    "POST /api/admin/x-id-merges/:id/reject",
    "POST /api/admin/x-id-merges/:id/execute",
    "POST /api/admin/x-id-merges/reverts/:id/approve",
    "POST /api/admin/x-id-merges/reverts/:id/reject",
  ]) {
    assert.ok(contractLine.includes(path), `Missing agreed endpoint: ${path}`);
  }
});

test("U01: nested JSON payloads never become legacy FormData scalars", () => {
  const nested = [{}, [], ["MERGE"], { confirmation: "MERGE" }];
  for (const value of nested) {
    assert.equal(
      AdminXIdMergeCreateBodySchema.safeParse({ from_x_user_id: value, to_x_user_id: "target" }).success,
      false,
      "from_x_user_id nested payload must be rejected",
    );
    assert.equal(
      AdminXIdMergeCreateBodySchema.safeParse({ from_x_user_id: "source", to_x_user_id: value }).success,
      false,
      "to_x_user_id nested payload must be rejected",
    );
    assert.equal(
      AdminXIdMergeConfirmBodySchema.safeParse({ confirm: value }).success,
      false,
      "confirm nested payload must be rejected",
    );
  }
  // CURRENT stringifies scalar FormData values after the authorization gate.
  // A valid transport scalar must reach domain validation unmodified.
    for (const scalar of [null, "", " ", false, 0]) {
      assert.deepEqual(AdminXIdMergeConfirmBodySchema.parse({ confirm: scalar }), { confirm: scalar });
    }
  });
}
