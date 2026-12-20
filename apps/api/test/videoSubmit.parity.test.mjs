// MIG-0651 U02 SA-086: real CURRENT createFreeVideo vs mounted Hono POST /api/videos/free.
// Only Next/env/guard host ports are replaced; DB, domain, server-core, audit,
// queue rows, R2 icon upload/compensation and notification templates run for real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runUnderRootTsx, createSqlite, insert } from "./support/personalHarness.mjs";

if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  const stubs = {
    "server-only": "export {}",
    "next/cache": "export function revalidatePath() {}",
    "next/navigation": "export function unstable_rethrow() {} export function redirect() {} export function notFound() {}",
    "@/lib/auth/writeGuard": "export async function writeGuard(o) { return globalThis.__submitGuard(o); }",
    "@/lib/cloudflare": "export function getEnv() { return globalThis.__cfEnv(); }",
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
  const { Hono } = await import("hono");
  const { createVideosRoutes } = await import("../src/routes/videos/index.ts");
  const { NOOP_SA086_WAKE_HOST, validateFreeVideoDbReadPreflight, createFreeVideoSubmitRoutes, countFreeVideoCallerQueries } = await import("../src/routes/videos/submit.ts");
  const { UnslottedEventSyncError } = await import("@flamenode/domain/video");
  const { atomicD1, SITE, SESSION_USER } = await import("./support/chapterSeed.mjs");
  const { createFreeVideo } = await import("../../../src/lib/actions/video/createFreeVideo.ts");
  const { QUEUE_BINDING_NAMES, QUEUE_FEATURE_FLAG_NAMES } = await import("../../../packages/server-core/src/queues/wakeBudget.ts");
  const { VideoSubmitResultSchema } = await import("@flamenode/contracts");

  function buildPng({ width = 64, height = 64 } = {}) {
    const parts = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const pushChunk = (type, data) => {
      const length = data.length;
      parts.push((length >> 24) & 0xff, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff);
      for (let i = 0; i < 4; i += 1) parts.push(type.charCodeAt(i));
      for (const byte of data) parts.push(byte);
      parts.push(0, 0, 0, 0);
    };
    const ihdr = new Uint8Array(13);
    const view = new DataView(ihdr.buffer);
    view.setUint32(0, width);
    view.setUint32(4, height);
    ihdr[8] = 8;
    ihdr[9] = 2;
    pushChunk("IHDR", ihdr);
    pushChunk("IDAT", new Uint8Array([0x78, 0x01, 0x01, 0x00, 0x00, 0xff, 0xff]));
    pushChunk("IEND", new Uint8Array(0));
    return new Uint8Array(parts);
  }

  function createMemoryBucket() {
    const objects = new Map();
    const puts = [];
    const deletes = [];
    return {
      objects,
      puts,
      deletes,
      async put(key, value, options) {
        const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer ?? value);
        puts.push({ key, byteLength: bytes.byteLength, options });
        objects.set(key, { bytes: new Uint8Array(bytes), options });
      },
      async delete(key) {
        deletes.push(key);
        objects.delete(key);
      },
    };
  }

  function seedWorld(options = {}) {
    const sqlite = createSqlite();
    sqlite.prepare("UPDATE system_settings SET operation_mode = 'normal', disabled_features_json = '[]' WHERE id = 'default'").run();
    insert(sqlite, "user", {
      id: "u_owner",
      name: "Owner User",
      discord_id: "disc_owner",
      role: "user",
      active_x_user_id: "x_owner",
      is_banned: 0,
      is_tos_accepted: 1,
    });
    insert(sqlite, "x_users", {
      id: "x_owner",
      x_name: "Owner X",
      approval_status: "approved",
      icon_url: "/api/media/xicons/x_owner/current.png",
    });
    insert(sqlite, "x_user_account_links", {
      x_user_id: "x_owner",
      auth_user_id: "u_owner",
      link_role: "owner",
    });
    insert(sqlite, "user", {
      id: "u_banned",
      name: "Banned",
      role: "user",
      active_x_user_id: "x_banned",
      is_banned: 1,
      is_tos_accepted: 1,
    });
    insert(sqlite, "x_users", { id: "x_banned", x_name: "Banned", approval_status: "approved" });
    insert(sqlite, "x_user_account_links", { x_user_id: "x_banned", auth_user_id: "u_banned", link_role: "owner" });
    insert(sqlite, "user", {
      id: "u_notos",
      name: "NoTos",
      role: "user",
      active_x_user_id: "x_notos",
      is_banned: 0,
      is_tos_accepted: 0,
    });
    insert(sqlite, "x_users", { id: "x_notos", x_name: "NoTos", approval_status: "approved" });
    insert(sqlite, "x_user_account_links", { x_user_id: "x_notos", auth_user_id: "u_notos", link_role: "owner" });
    insert(sqlite, "user", {
      id: "u_nox",
      name: "NoX",
      role: "user",
      active_x_user_id: null,
      is_banned: 0,
      is_tos_accepted: 1,
    });
    insert(sqlite, "user", {
      id: "u_pend",
      name: "PendX",
      role: "user",
      active_x_user_id: "x_pend",
      is_banned: 0,
      is_tos_accepted: 1,
    });
    insert(sqlite, "x_users", { id: "x_pend", x_name: "Pend", approval_status: "pending" });
    insert(sqlite, "x_user_account_links", { x_user_id: "x_pend", auth_user_id: "u_pend", link_role: "owner" });

    // Collaborator alias & software catalog for rich submission parity
    insert(sqlite, "x_users", { id: "x_canon", x_name: "Canonical", approval_status: "approved" });
    insert(sqlite, "x_user_aliases", { alias_x_id: "x_alias", x_user_id: "x_canon" });
    insert(sqlite, "software_catalog", {
      id: "sw_ae",
      name: "After Effects",
      normalized_name: "after effects",
      is_active: 1,
      is_verified: 1,
      created_at: 100,
      updated_at: 100,
    });
    insert(sqlite, "software_aliases", {
      software_id: "sw_ae",
      alias: "AE",
      normalized_alias: "ae",
    });

    insert(sqlite, "events", {
      id: "ev_open",
      title: "Open Festival",
      visibility_status: "public",
      allow_unslotted_posts: 1,
      end_time: 2_000_000_000,
      required_video_fields_json: '["music"]',
      created_at: 100,
      updated_at: 100,
    });
    insert(sqlite, "event_custom_questions", {
      id: "q_reason",
      event_id: "ev_open",
      question_key: "reason",
      label: "応募理由",
      type: "text",
      is_active: 1,
      required: 1,
      sort_order: 1,
      visibility: "review",
      updated_at: 100,
    });
    insert(sqlite, "events", {
      id: "ev_closed",
      title: "Closed Festival",
      visibility_status: "public",
      allow_unslotted_posts: 0,
      created_at: 100,
      updated_at: 100,
    });

    return { sqlite, d1: atomicD1(sqlite, options), bucket: createMemoryBucket() };
  }

  const freezeClockAndUuids = (fixedMs = 1_800_000_000_000) => {
    const originalNow = Date.now;
    const originalUuid = globalThis.crypto.randomUUID;
    let seq = 0;
    Date.now = () => fixedMs;
    globalThis.crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
    return () => {
      Date.now = originalNow;
      globalThis.crypto.randomUUID = originalUuid;
    };
  };

  function submitApp(d1, userId, bucket, wakesOut = null) {
    const app = new Hono();
    app.route("/api/videos", createVideosRoutes({
      session: async (c, next) => {
        if (userId) {
          c.set("user", { ...SESSION_USER(userId), is_banned: userId === "u_banned" ? 1 : 0 });
          c.set("sessionState", "user");
        } else {
          c.set("user", null);
          c.set("sessionState", "none");
        }
        await next();
      },
    }));
    return (formData, { origin = SITE, extraHeaders = {} } = {}) => {
      const headers = new Headers(extraHeaders);
      if (origin !== null) headers.set("Origin", origin);
      const env = {
        DB: d1,
        NEXT_PUBLIC_SITE_URL: SITE,
        ...(bucket !== undefined ? { BUCKET: bucket } : {}),
        ...(wakesOut
          ? {
              [QUEUE_FEATURE_FLAG_NAMES.dispatch]: "1",
              [QUEUE_BINDING_NAMES.notificationWake]: { send: async (p) => wakesOut.push(p) },
              [QUEUE_BINDING_NAMES.staticRebuildWake]: { send: async (p) => wakesOut.push(p) },
              [QUEUE_BINDING_NAMES.youtubeSyncWake]: { send: async (p) => wakesOut.push(p) },
            }
          : {}),
      };
      return app.fetch(new Request(`${SITE}/api/videos/free`, { method: "POST", headers, body: formData }), env);
    };
  }

  async function runCurrentCreateFreeVideo(world, userId, formData) {
    const prevSiteUrl = process.env.NEXT_PUBLIC_SITE_URL;
    process.env.NEXT_PUBLIC_SITE_URL = SITE;
    const wakes = [];
    const userRow = world.sqlite.prepare("SELECT id, name, role, active_x_user_id FROM user WHERE id = ?").get(userId);
    const approvedRows = world.sqlite.prepare(
      `SELECT l.x_user_id FROM x_user_account_links l
       JOIN x_users x ON x.id = l.x_user_id
       WHERE l.auth_user_id = ? AND x.approval_status = 'approved'`,
    ).all(userId).map((r) => r.x_user_id);

    globalThis.__cfEnv = () => ({
      DB: world.d1,
      BUCKET: world.bucket,
      NEXT_PUBLIC_SITE_URL: SITE,
      [QUEUE_FEATURE_FLAG_NAMES.dispatch]: "1",
      [QUEUE_BINDING_NAMES.notificationWake]: { send: async (p) => wakes.push({ kind: "notification", p }) },
      [QUEUE_BINDING_NAMES.staticRebuildWake]: { send: async (p) => wakes.push({ kind: "rebuild", p }) },
      [QUEUE_BINDING_NAMES.youtubeSyncWake]: { send: async (p) => wakes.push({ kind: "youtube", p }) },
    });
    globalThis.__wakeEnv = () => globalThis.__cfEnv();
    globalThis.__submitGuard = async (opts) => {
      assert.equal(opts.feature, "post_video_unslotted");
      assert.equal(opts.requireApprovedActiveXId, true);
      return {
        ok: true,
        db: drizzle(world.d1),
        user: {
          id: userRow.id,
          name: userRow.name,
          role: userRow.role,
          active_x_user_id: userRow.active_x_user_id,
        },
        activeXId: userRow.active_x_user_id,
        approvedXIds: approvedRows,
        hasPendingXRequest: false,
      };
    };

    const origWarn = console.warn;
    let atomicFailure = null;
    // Capture only fixed diagnostic classification and numeric budget fields.
    // The fixture must distinguish a pre-batch budget rejection from a SQL
    // rollback without printing raw provider errors or input.
    console.warn = (label, error) => {
      if (label !== "[createFreeVideo] atomic save rejected") return;
      const budget = error?.name === "VideoAtomicPlanBudgetError" ? error.budget : null;
      atomicFailure = budget
        ? {
            kind: "video_atomic_plan_budget_exceeded",
            caller: budget.callerQueryCount,
            preparation: budget.preparationQueryCount,
            batch: budget.batchQueryCount,
            total: budget.totalQueryCount,
            limit: budget.limit,
          }
        : { kind: "other_atomic_rejection" };
    };
    try {
      const result = await createFreeVideo(formData);
      return { result: JSON.parse(JSON.stringify(result)), wakes, atomicFailure };
    } finally {
      console.warn = origWarn;
      if (prevSiteUrl === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
      else process.env.NEXT_PUBLIC_SITE_URL = prevSiteUrl;
    }
  }

  function snapshotDb(sqlite) {
    const stripVolatile = (rows, dropKeys = []) =>
      rows.map((r) => {
        const copy = { ...r };
        for (const k of dropKeys) delete copy[k];
        return copy;
      });
    const outbox = stripVolatile(
      sqlite.prepare("SELECT * FROM notification_outbox ORDER BY dedupe_key").all(),
      ["id"],
    );
    const rebuild = stripVolatile(
      sqlite.prepare("SELECT * FROM static_rebuild_queue ORDER BY target_type, target_id, reason").all(),
      ["id"],
    );
    const members = stripVolatile(
      sqlite.prepare("SELECT * FROM video_members ORDER BY order_index").all(),
      ["id"],
    );
    const chapters = stripVolatile(
      sqlite.prepare("SELECT * FROM video_chapters ORDER BY x_user_id, chapter_time, chapter_label").all(),
      ["id"],
    );
    const answers = stripVolatile(
      sqlite.prepare("SELECT * FROM video_custom_answers ORDER BY event_id, question_id").all(),
      ["id"],
    );
    const softwareCatalog = sqlite.prepare("SELECT * FROM software_catalog ORDER BY normalized_name").all();
    const videoSoftwares = sqlite.prepare("SELECT * FROM video_softwares ORDER BY video_id, software_id").all();
    const audits = sqlite
      .prepare("SELECT table_name, target_id, operation, before_json, after_json, changed_keys_json, actor_user_id, actor_snapshot_json, restore_strategy, restore_status, retention_class, context FROM audit_logs")
      .all()
      .map((a) => ({
        ...a,
        // Normalize synthetic IDs embedded inside after_json for generated member/answer/catalog rows when comparing cross-impl
        target_id: a.target_id.startsWith("vm_") ? "<vm>" : a.target_id.startsWith("vca_") ? "<vca>" : a.target_id,
      }))
      .sort((a, b) => `${a.table_name}:${a.context}`.localeCompare(`${b.table_name}:${b.context}`));
    return {
      videos: sqlite.prepare("SELECT * FROM videos ORDER BY id").all(),
      ytMeta: sqlite.prepare("SELECT * FROM video_youtube_metadata ORDER BY video_id").all(),
      videoEvents: sqlite.prepare("SELECT * FROM video_events ORDER BY video_id, event_id").all(),
      members,
      chapters,
      answers,
      softwareCatalog,
      videoSoftwares,
      xUsers: sqlite.prepare("SELECT id, x_name, approval_status FROM x_users ORDER BY id").all(),
      outbox,
      rebuild,
      auditsSummary: audits.map((a) => ({
        table_name: a.table_name,
        operation: a.operation,
        before_json: a.before_json,
        actor_user_id: a.actor_user_id,
        actor_snapshot_json: a.actor_snapshot_json,
        restore_strategy: a.restore_strategy,
        restore_status: a.restore_status,
        retention_class: a.retention_class,
        context: a.context,
      })),
    };
  }

  function baseForm({ eventId = null, youtubeUrl = "https://youtu.be/dQw4w9WgXcQ" } = {}) {
    const fd = new FormData();
    fd.set("active_x_snapshot", "@x_owner");
    fd.set("display_name", "Owner Display");
    fd.set("title", "Parity Test Video");
    fd.set("youtube_url", youtubeUrl);
    fd.set("icon_mode", "none");
    fd.set("scheduled_time", "2026-11-25T10:30");
    if (eventId !== null) fd.set("event_ids", eventId);
    return fd;
  }

  test("T01: writeGuard denies (origin / auth / banned / TOS / CostGuard / missing or unapproved active X) never mutate D1 or R2", async () => {
    const w = seedWorld();
    try {
      // Cross-origin
      let res = await submitApp(w.d1, "u_owner", w.bucket)(baseForm(), { origin: "https://evil.example" });
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { ok: false, reason: "invalid_origin" });

      // Unauthenticated
      res = await submitApp(w.d1, null, w.bucket)(baseForm());
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { ok: false, reason: "unauthenticated", message: "ログインが必要です。" });

      // Banned
      res = await submitApp(w.d1, "u_banned", w.bucket)(baseForm());
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { ok: false, reason: "banned", message: "現在、このアカウントは利用停止中です。" });

      // TOS required
      res = await submitApp(w.d1, "u_notos", w.bucket)(baseForm());
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { ok: false, reason: "tos_required", message: "利用規約への同意が必要です。" });

      // No active X
      res = await submitApp(w.d1, "u_nox", w.bucket)(baseForm());
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { ok: false, reason: "active_x_required", message: "X ID を選択してから操作してください。" });

      // Pending (unapproved) active X
      res = await submitApp(w.d1, "u_pend", w.bucket)(baseForm());
      assert.equal(res.status, 403);
      assert.deepEqual(await res.json(), { ok: false, reason: "active_x_not_approved", message: "承認済みの X ID が必要です。" });

      // CostGuard disabled feature
      w.sqlite.prepare("UPDATE system_settings SET disabled_features_json = ?").run('["post_video_unslotted"]');
      res = await submitApp(w.d1, "u_owner", w.bucket)(baseForm());
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), {
        ok: false,
        reason: "cost_guard_blocked",
        message: "現在、この機能の書き込みは一時的に無効化されています。",
      });

      assert.equal(w.d1.stats.batches, 0);
      assert.equal(w.bucket.puts.length, 0);
    } finally {
      w.sqlite.close();
    }
  });

  test("T02: 8 MiB body limit, active_x_snapshot conflict, duplicate YouTube (archived blocks, voided allows) and required fields", async () => {
    const w = seedWorld();
    try {
      const send = submitApp(w.d1, "u_owner", w.bucket);

      // 8 MiB + 1 byte -> 413 body_too_large before DB writes
      const tooBig = new Uint8Array(8 * 1024 * 1024 + 1);
      const res413 = await send(tooBig, {
        extraHeaders: { "content-type": "multipart/form-data; boundary=x", "content-length": String(tooBig.byteLength) },
      });
      assert.equal(res413.status, 413);
      assert.deepEqual(await res413.json(), { ok: false, reason: "body_too_large" });

      // active_x_snapshot stale -> 409
      const staleFd = baseForm();
      staleFd.set("active_x_snapshot", "@other");
      const resSnap = await send(staleFd);
      assert.equal(resSnap.status, 409);
      assert.equal((await resSnap.json()).ok, false);

      // Required music field missing on ev_open -> 400
      const missingMusic = baseForm({ eventId: "ev_open" });
      missingMusic.set("custom_answer:ev_open:reason", "because");
      const resMissing = await send(missingMusic);
      assert.equal(resMissing.status, 400);
      assert.deepEqual(await resMissing.json(), { ok: false, message: "「使用楽曲」は必須です。" });

      // Ineligible event -> 400
      const resIneligible = await send(baseForm({ eventId: "ev_closed" }));
      assert.equal(resIneligible.status, 400);
      assert.match((await resIneligible.json()).message, /受け付けていません/);

      // Archived YouTube video still blocks (409)
      insert(w.sqlite, "videos", {
        id: "v_archived",
        creator_x_user_id: "x_owner",
        submitted_by_user_id: "u_owner",
        creator_display_name: "Owner",
        title: "Old",
        youtube_video_id: "dQw4w9WgXcQ",
        visibility_status: "public",
        created_at: 100,
        updated_at: 100,
      });
      w.sqlite.prepare("UPDATE videos SET visibility_status = 'archived' WHERE id = 'v_archived'").run();
      const resDup = await send(baseForm());
      assert.equal(resDup.status, 409);
      assert.deepEqual(await resDup.json(), { ok: false, message: "このYouTube動画は既に登録されています。" });

      // Voided YouTube video allows new submission (200)
      w.sqlite.prepare("UPDATE videos SET visibility_status = 'voided' WHERE id = 'v_archived'").run();
      const resVoidedOk = await send(baseForm());
      assert.equal(resVoidedOk.status, 200);
      const bodyOk = await resVoidedOk.json();
      assert.equal(VideoSubmitResultSchema.safeParse(bodyOk).success, true);
      assert.equal(bodyOk.ok, true);
      assert.equal(bodyOk.youtubeVideoId, "dQw4w9WgXcQ");
      assert.equal(bodyOk.pendingPublicReflection, true);
    } finally {
      w.sqlite.close();
    }
  });

  test("T03a: differential parity vs CURRENT createFreeVideo for base unaffiliated submission (S3 <= 3 reads, 1 batch, wake=0)", async () => {
    const wCurrent = seedWorld();
    const wHono = seedWorld();
    const honoWakes = [];

    try {
      const thawA = freezeClockAndUuids();
      let cur;
      try {
        cur = await runCurrentCreateFreeVideo(wCurrent, "u_owner", baseForm());
      } finally {
        thawA();
      }

      const thawB = freezeClockAndUuids();
      let res;
      let honoBody;
      try {
        res = await submitApp(wHono.d1, "u_owner", wHono.bucket, honoWakes)(baseForm());
        honoBody = await res.json();
      } finally {
        thawB();
      }

      assert.equal(res.status, 200);
      assert.equal(VideoSubmitResultSchema.safeParse(honoBody).success, true);
      assert.deepEqual(honoBody, cur.result);

      // S3 & D-0603-1 checks
      assert.equal(wHono.d1.stats.reads, 2, "S3 <= 3 pre-batch D1 reads (1 joined guard + 1 duplicate probe)");
      assert.equal(wHono.d1.stats.batches, 1);
      assert.ok(cur.wakes.length > 0, "CURRENT sends queue wakes");
      assert.equal(NOOP_SA086_WAKE_HOST.wakeCount, 0);
      assert.equal(honoWakes.length, 0, "DOCUMENTED DIFFERENCE D-0603-1: Hono sends 0 queue wakes");

      // Exact row-by-row parity (videos, metadata, outbox DM + ops channel, rebuild queue, strict audits)
      assert.deepEqual(snapshotDb(wHono.sqlite), snapshotDb(wCurrent.sqlite));

      // Caller budget explicitly counts the real cookie session lookup (1),
      // post-#901 joined writeGuard (1), preflight (1), and optional lookups.
      for (const iconReads of [0, 1]) {
        for (const members of [false, true]) {
          for (const software of [false, true]) {
            assert.equal(
              countFreeVideoCallerQueries(iconReads, members, software),
              3 + iconReads + Number(members) + Number(software),
            );
          }
        }
      }

      // Exercise the real Hono sessionMiddleware with a DB session cookie so
      // actual pre-batch D1 reads (session + joined writeGuard + preflight)
      // match countFreeVideoCallerQueries(0, false, false).
      const wCookie = seedWorld();
      try {
        wCookie.sqlite.exec('CREATE TABLE IF NOT EXISTS "session" ("sessionToken" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "expires" INTEGER NOT NULL)');
        insert(wCookie.sqlite, "session", {
          sessionToken: "tok_sa086_real_cookie_budget",
          userId: "u_owner",
          expires: 1_900_000_000_000,
        });
        const beforeBatchReads = [];
        const origBatch = wCookie.d1.batch.bind(wCookie.d1);
        wCookie.d1.batch = async (statements) => {
          beforeBatchReads.push(wCookie.d1.stats.reads);
          return origBatch(statements);
        };
        const cookieApp = new Hono();
        cookieApp.route("/api/videos", createVideosRoutes());
        const thawC = freezeClockAndUuids();
        let cookieRes;
        try {
          cookieRes = await cookieApp.fetch(
            new Request(`${SITE}/api/videos/free`, {
              method: "POST",
              headers: {
                Origin: SITE,
                Cookie: "__Secure-authjs.session-token=tok_sa086_real_cookie_budget",
              },
              body: baseForm(),
            }),
            { DB: wCookie.d1, BUCKET: wCookie.bucket, NEXT_PUBLIC_SITE_URL: SITE },
          );
        } finally {
          thawC();
        }
        assert.equal(cookieRes.status, 200);
        assert.equal(beforeBatchReads.length, 1);
        assert.equal(
          beforeBatchReads[0],
          wHono.d1.stats.reads + 1,
          "real secure-cookie session lookup adds exactly 1 D1 read over injected session",
        );
        assert.equal(
          countFreeVideoCallerQueries(0, false, false),
          beforeBatchReads[0],
          "actual base real-cookie caller reads must match callerQueryCount",
        );
        assert.equal(wCookie.d1.stats.batches, 1);
        const totalD1 = wCookie.d1.stats.reads + wCookie.d1.stats.batchStatements;
        assert.ok(Number.isSafeInteger(totalD1) && totalD1 <= 50, "D1 invocation ceiling");
      } finally {
        wCookie.sqlite.close();
      }
    } finally {
      wCurrent.sqlite.close();
      wHono.sqlite.close();
    }
  });

  test("T03a: 120-unit title and DM preference retain exact CURRENT outbox bytes", async () => {
    const titles = ["a\"\\".repeat(40), "@日本😀<>".repeat(17) + "X"];
    for (const title of titles) {
      assert.equal(title.length, 120);
      for (const enabled of [0, 1]) {
        const wCurrent = seedWorld();
        const wHono = seedWorld();
        const honoWakes = [];
        const makeForm = () => {
          const form = baseForm();
          form.set("title", title);
          return form;
        };
        try {
          for (const world of [wCurrent, wHono]) {
            world.sqlite.prepare("UPDATE user SET is_notification_enabled=? WHERE id='u_owner'").run(enabled);
          }
          const thawA = freezeClockAndUuids();
          let current;
          try {
            current = await runCurrentCreateFreeVideo(wCurrent, "u_owner", makeForm());
          } finally {
            thawA();
          }
          const thawB = freezeClockAndUuids();
          let response, actual;
          try {
            response = await submitApp(wHono.d1, "u_owner", wHono.bucket, honoWakes)(makeForm());
            actual = await response.json();
          } finally {
            thawB();
          }
          assert.equal(current.result.ok, true, JSON.stringify(current.atomicFailure));
          assert.equal(response.status, 200);
          assert.deepEqual(actual, current.result);
          assert.equal(wHono.d1.stats.reads, 2);
          assert.equal(wHono.d1.stats.batches, 1);
          assert.equal(honoWakes.length, 0);
          const before = snapshotDb(wCurrent.sqlite);
          const after = snapshotDb(wHono.sqlite);
          assert.equal(after.videos[0].title, title);
          assert.deepEqual(after.outbox, before.outbox);
          assert.equal(after.outbox.filter(row => row.delivery_route === "channel").length, 1);
          const dm = after.outbox.filter(row => row.delivery_route === "dm");
          assert.equal(dm.length, enabled);
          if (enabled) {
            const payload = JSON.parse(dm[0].payload_json);
            assert.equal(dm[0].event_id, null);
            assert.equal(payload.video_id, after.videos[0].id);
            assert.equal(Object.hasOwn(payload, "event_id"), false);
            assert.ok(payload.content.length <= 2000);
            assert.ok(Buffer.byteLength(dm[0].payload_json, "utf8") <= 8192);
            if (title.includes("@")) assert.ok(payload.content.includes("@\u200b"));
          }
        } finally {
          wCurrent.sqlite.close();
          wHono.sqlite.close();
        }
      }
    }
  });

  test("T03a CURRENT: admitted DM and channel use one atomic outbox INSERT; metadata needs no existing-row read", async () => {
    for (const enabled of [0, 1]) {
      const w = seedWorld();
      const submitted = [];
      const priorBatch = w.d1.batch.bind(w.d1);
      w.sqlite.prepare("UPDATE user SET is_notification_enabled=? WHERE id='u_owner'").run(enabled);
      w.d1.batch = async (statements) => {
        submitted.push(...statements);
        return priorBatch(statements);
      };
      const thaw = freezeClockAndUuids();
      try {
        const current = await runCurrentCreateFreeVideo(w, "u_owner", baseForm());
        assert.equal(current.result.ok, true, JSON.stringify(current.atomicFailure));
        assert.equal(w.d1.stats.batches, 1);
        const inserts = submitted.filter(s => /^\s*insert\s+into\s+["`]?notification_outbox["`]?\s*\(/i.test(s.__sql));
        assert.equal(inserts.length, 1, "one outbox write even with two admitted rows");
        assert.ok(inserts[0].__params.length <= 100);
        const rows = w.sqlite.prepare("SELECT type,delivery_route FROM notification_outbox ORDER BY delivery_route").all()
          .map(row => [row.type, row.delivery_route]);
        assert.deepEqual(rows, enabled
          ? [["discord_webhook", "channel"], ["video_submitted", "dm"]]
          : [["discord_webhook", "channel"]]);
        assert.equal(w.sqlite.prepare("SELECT COUNT(*) n FROM video_youtube_metadata WHERE sync_status='pending'").get().n, 1);
        assert.ok(current.wakes.some(wake => wake.kind === "notification"));
      } finally {
        thaw();
        w.sqlite.close();
      }
    }
  });

  test("T03a CURRENT: linked event closes at batch edge; fused INSERT fails closed and compensates icon", async () => {
    const w = seedWorld();
    const priorBatch = w.d1.batch.bind(w.d1);
    const before = snapshotDb(w.sqlite);
    const markerBefore = w.sqlite.prepare("SELECT * FROM public_build_state ORDER BY id").all();
    let attempted = 0;
    w.d1.batch = async statements => {
      attempted++;
      w.sqlite.prepare("UPDATE events SET allow_unslotted_posts=0 WHERE id='ev_open'").run();
      const videoInserts = statements.filter(s => /^\s*insert\s+into\s+["`]?videos["`]?\s*\(/i.test(s.__sql));
      assert.equal(videoInserts.length, 1);
      assert.match(videoInserts[0].__sql, /WHERE EXISTS/i);
      return priorBatch(statements);
    };
    const thaw = freezeClockAndUuids();
    try {
      const fd = baseForm({ eventId: "ev_open" });
      fd.set("music", "Song");
      fd.set("custom_answer:ev_open:reason", "Answer");
      fd.set("icon_mode", "upload");
      fd.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
      const current = await runCurrentCreateFreeVideo(w, "u_owner", fd);
      assert.equal(current.result.ok, false);
      assert.equal(attempted, 1);
      assert.equal(w.d1.stats.batches, 1);
      assert.deepEqual(snapshotDb(w.sqlite), before);
      assert.deepEqual(w.sqlite.prepare("SELECT * FROM public_build_state ORDER BY id").all(), markerBefore);
      assert.equal(w.bucket.puts.length, 1);
      assert.deepEqual(w.bucket.deletes, [w.bucket.puts[0].key]);
      assert.equal(w.bucket.objects.size, 0);
      assert.deepEqual(current.wakes, []);
    } finally { thaw(); w.sqlite.close(); }
  });

  test("T03b: differential parity vs CURRENT createFreeVideo for linked event + collab + alias + chapters + software + custom answers + R2 PNG icon", async () => {
    const wCurrent = seedWorld();
    const wHono = seedWorld();
    const honoWakes = [];

    const buildRichForm = () => {
      const fd = baseForm({ eventId: "ev_open", youtubeUrl: "https://www.youtube.com/watch?v=9bZkp7q19f0" });
      fd.set("music", "Gangnam");
      fd.set("credit", "Director: Owner");
      fd.set("youtube_channel_url", "https://www.youtube.com/@ownerchannel");
      fd.set("other_social_links", JSON.stringify([{ type: "X", url: "https://x.com/owner" }]));
      fd.set("used_software", "AE, Blender");
      fd.set("is_collab", "on");
      fd.set(
        "members_json",
        JSON.stringify([
          {
            name: "Canonical Display",
            x_user_id: "@x_alias",
            role: "Editor",
            comment: "Great",
            chapters: [{ time: "01:15", label: "Intro", note: "Opening cut" }],
          },
          {
            name: "Newcomer",
            x_user_id: "new_x_user",
            role: "Effects",
            comment: "",
          },
          {
            name: "NameOnly Member",
            x_user_id: "",
            role: "Sound",
            comment: "",
          },
        ]),
      );
      fd.set("custom_answer:ev_open:reason", "Submitted for parity");
      fd.set("icon_mode", "upload");
      fd.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
      return fd;
    };

    try {
      const thawA = freezeClockAndUuids();
      let cur;
      try {
        cur = await runCurrentCreateFreeVideo(wCurrent, "u_owner", buildRichForm());
      } finally {
        thawA();
      }

      const thawB = freezeClockAndUuids();
      let res;
      let honoBody;
      try {
        res = await submitApp(wHono.d1, "u_owner", wHono.bucket, honoWakes)(buildRichForm());
        honoBody = await res.json();
      } finally {
        thawB();
      }

      assert.equal(res.status, 200);
      assert.equal(VideoSubmitResultSchema.safeParse(honoBody).success, true);
      assert.equal(cur.result.ok, true, JSON.stringify({
        currentAtomicFailure: cur.atomicFailure,
        currentReads: wCurrent.d1.stats.reads,
        currentBatches: wCurrent.d1.stats.batches,
        currentBatchStatements: wCurrent.d1.stats.batchStatements,
        honoReads: wHono.d1.stats.reads,
        honoBatches: wHono.d1.stats.batches,
        honoBatchStatements: wHono.d1.stats.batchStatements,
      }));
      assert.deepEqual(honoBody, cur.result);
      assert.equal(wHono.d1.stats.batches, 1);
      assert.equal(honoWakes.length, 0, "D-0603-1 wake=0");

      const snapA = snapshotDb(wCurrent.sqlite);
      const snapB = snapshotDb(wHono.sqlite);
      assert.deepEqual(snapB.videos, snapA.videos);
      assert.deepEqual(snapB.ytMeta, snapA.ytMeta);
      assert.deepEqual(snapB.videoEvents, snapA.videoEvents);
      assert.deepEqual(snapB.members, snapA.members);
      assert.deepEqual(snapB.chapters, snapA.chapters);
      assert.deepEqual(snapB.answers, snapA.answers);
      assert.deepEqual(snapB.xUsers, snapA.xUsers);
      assert.deepEqual(snapB.outbox, snapA.outbox);
      assert.deepEqual(snapB.rebuild, snapA.rebuild);
      assert.equal(snapB.videoSoftwares.length, 2);
      assert.equal(snapB.softwareCatalog.length, 2);
      assert.equal(wHono.bucket.objects.size, 1);
      assert.equal(wHono.bucket.deletes.length, 0);
      const [r2Key] = [...wHono.bucket.objects.keys()];
      assert.match(r2Key, /^video-icons\/x_owner\/v_/);
      assert.equal(snapB.videos[0].creator_icon_url, `/api/media/${r2Key}`);
      assert.deepEqual(wHono.bucket.objects.get(r2Key).bytes, buildPng());
    } finally {
      wCurrent.sqlite.close();
      wHono.sqlite.close();
    }
  });


  test("T04 PREP: notification preparation failure retires submission before R2 upload or D1 batch", async () => {
    // Isolated handler harness: intentionally inject malformed host receipts
    // after an admitted guard. The production guard is not replaced by this
    // test or by the candidate.
    const validActor={discord_id:"disc_owner",discord_name:"Owner User",x_name:"Owner X"};
    const cases=[
      ...["file:///tmp/video","data:text/plain,fixture","ftp://example.invalid",
        "blob:https://example.invalid/id","https://user:pass@example.invalid",
        "https://example.invalid/path","https://example.invalid/?q=1",
        "https://example.invalid/#section","not a URL",""].map(site=>({site,actor:validActor})),
      ...[{discord_id:123},{discord_name:false},{x_name:{private:"PRIVATE_ACTOR"}}].map(fields=>
        ({site:SITE,actor:{...validActor,...fields}})),
    ];
    for(const {site,actor} of cases) {
      const w=seedWorld();
      const before=snapshotDb(w.sqlite);
      try {
        const routes=createFreeVideoSubmitRoutes(async(c,next)=>{
          c.set("user",SESSION_USER("u_owner"));
          c.set("db",drizzle(w.d1));
          c.set("activeX",{activeXId:"x_owner",approvedXIds:["x_owner"]});
          c.set("actorSnapshotJsonById",{u_owner:JSON.stringify(actor)});
          await next();
        },{nowSec:()=>1_800_000_000});
        const app=new Hono();
        app.route("/api/videos",routes);
        const fd=baseForm();
        fd.set("icon_mode","upload");
        fd.set("icon_file",new File([buildPng()],"icon.png",{type:"image/png"}));
        const res=await app.fetch(new Request(`${SITE}/api/videos/free`,{
          method:"POST",headers:{Origin:SITE},body:fd,
        }),{DB:w.d1,BUCKET:w.bucket,NEXT_PUBLIC_SITE_URL:site});
        assert.equal(res.status,503);
        assert.match(res.headers.get("cache-control"),/private, no-store/);
        assert.deepEqual(await res.json(),{ok:false,message:"投稿処理中に一時的なエラーが発生しました。入力内容を確認して、もう一度お試しください。"});
        assert.equal(w.d1.stats.reads,1,"isolated guard contributes zero reads; only duplicate probe");
        assert.equal(w.d1.stats.batches,0);
        assert.equal(w.bucket.puts.length,0);
        assert.equal(w.bucket.deletes.length,0);
        assert.equal(w.bucket.objects.size,0);
        assert.deepEqual(snapshotDb(w.sqlite),before);
      } finally {w.sqlite.close();}
    }
  });

  test("T04 SA-086: recheck the latest published major terms inside the audited batch", async () => {
    for (const { scenario, published = 200, severity = "major", mirror, consent, consentUser = "u_owner", allowed } of [
      { scenario: "new major", allowed: false },
      { scenario: "same timestamp, newer revision", published: 100, allowed: false },
      { scenario: "accepted mirror", mirror: "new", allowed: true },
      { scenario: "consent history", consent: "new", allowed: true },
      { scenario: "later minor consent", consent: "later", allowed: true },
      { scenario: "other user's consent", consentUser: "u_notos", consent: "new", allowed: false },
      { scenario: "unpublished major", published: null, allowed: true },
      { scenario: "minor only", severity: "minor", allowed: true },
    ]) {
      const w = seedWorld();
      const wakes = [];
      const publish = (id, severity, published_at, updated_at) => insert(w.sqlite, "terms_versions", {
        id, version_label: id, body_markdown: id, created_by_user_id: "u_owner",
        status: published_at === null ? "draft" : "published", severity, published_at, updated_at,
      });
      try {
        publish("old", "major", 100, 100);
        w.sqlite.exec("UPDATE user SET accepted_terms_version_id='old' WHERE id='u_owner'");
        const before = snapshotDb(w.sqlite);
        const batch = w.d1.batch.bind(w.d1);
        w.d1.batch = async statements => {
          // Publishing does not flip the stored terms_reaccept_required flag.
          publish("new", severity, published, 200);
          if (mirror) {
            w.sqlite.prepare("UPDATE user SET accepted_terms_version_id=? WHERE id='u_owner'").run(mirror);
          }
          if (consent) {
            if (consent === "later") publish("later", "minor", 300, 300);
            insert(w.sqlite, "user_tos_consents", {
              id: "consent", user_id: consentUser, consent_context: "post", consented_at: 400,
              terms_version_id: consent,
            });
          }
          return batch(statements);
        };
        const form = baseForm();
        form.set("icon_mode", "upload");
        form.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
        const res = await submitApp(w.d1, "u_owner", w.bucket, wakes)(form);
        assert.equal(w.d1.stats.batches, 1, scenario);
        assert.equal(res.status, allowed ? 200 : 409, scenario);
        if (allowed) {
          assert.equal(snapshotDb(w.sqlite).videos.length, 1, scenario);
        } else {
          assert.deepEqual(snapshotDb(w.sqlite), before, scenario);
          assert.deepEqual(wakes, [], scenario);
          assert.deepEqual(w.bucket.deletes, [w.bucket.puts[0].key], scenario);
          assert.equal(w.bucket.objects.size, 0, scenario);
        }
      } finally { w.sqlite.close(); }
    }
  });

  test("T04 SA-086: a pending profile cannot shadow a legacy X ID or alias", async () => {
    for (const [stored, alias, concurrent] of [
      ["\t@@SKYE", false, false],
      ["SKYE\r\n", true, false],
      ["\u00a0@SKYE\u3000", true, true],
      ["sKye", false, true],
    ]) {
      const w = seedWorld();
      const wakes = [];
      const seed = () => alias
        ? insert(w.sqlite, "x_user_aliases", { alias_x_id: stored, x_user_id: "x_canon" })
        : insert(w.sqlite, "x_users", { id: stored, x_name: "Existing", approval_status: "approved" });
      try {
        if (!concurrent) seed();
        const batch = w.d1.batch.bind(w.d1);
        let before;
        w.d1.batch = async statements => {
          if (concurrent) seed();
          before = snapshotDb(w.sqlite);
          return batch(statements);
        };
        const form = baseForm();
        form.set("is_collab", "on");
        form.set("members_json", JSON.stringify([{ name: "Collaborator", x_user_id: "skye" }]));
        const res = await submitApp(w.d1, "u_owner", w.bucket, wakes)(form);
        assert.equal(res.status, 409, JSON.stringify(stored));
        assert.equal(w.d1.stats.batches, 1);
        assert.deepEqual(snapshotDb(w.sqlite), before);
        assert.deepEqual(wakes, []);
      } finally { w.sqlite.close(); }
    }
  });

  test("T04: R2 compensation delete when D1 batch fails (YouTube race), plus fail-closed missing BUCKET and invalid image", async () => {
    // 1. Missing BUCKET binding -> 503, 0 D1 batches
    {
      const w = seedWorld();
      try {
        const fd = baseForm();
        fd.set("icon_mode", "upload");
        fd.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
        const res = await submitApp(w.d1, "u_owner", undefined)(fd);
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { ok: false, message: "ストレージが利用できません。" });
        assert.equal(w.d1.stats.batches, 0);
      } finally {
        w.sqlite.close();
      }
    }

    // 2. Oversized (>2 MiB) or corrupt icon bytes -> 400, 0 R2 puts, 0 D1 batches
    {
      const w = seedWorld();
      try {
        const fdBig = baseForm();
        fdBig.set("icon_mode", "upload");
        fdBig.set("icon_file", new File([new Uint8Array(2 * 1024 * 1024 + 1)], "big.png", { type: "image/png" }));
        const resBig = await submitApp(w.d1, "u_owner", w.bucket)(fdBig);
        assert.equal(resBig.status, 400);
        assert.equal((await resBig.json()).message, "変換後の画像サイズが2MBを超えています。");
        assert.equal(w.bucket.puts.length, 0);
        assert.equal(w.d1.stats.batches, 0);
      } finally {
        w.sqlite.close();
      }
    }

    // 2b. Failed or unacknowledged R2 PUT compensates only the fresh UUID key and never starts a D1 batch.
    for (const outcome of ["reject-after", "null-after"]) {
      const w = seedWorld();
      const priorKey = "video-icons/x_owner/v_prior/keep.png";
      const prior = { bytes: new Uint8Array([1, 2, 3]) };
      w.bucket.objects.set(priorKey, prior);
      const before = snapshotDb(w.sqlite);
      const put = w.bucket.put.bind(w.bucket);
      w.bucket.put = async (...args) => {
        await put(...args);
        if (outcome === "null-after") return null;
        throw new Error("private-provider-detail");
      };
      try {
        const fd = baseForm();
        fd.set("icon_mode", "upload");
        fd.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
        const res = await submitApp(w.d1, "u_owner", w.bucket)(fd);
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { ok: false, message: "ストレージが利用できません。" });
        assert.equal(w.d1.stats.batches, 0);
        assert.equal(w.bucket.puts.length, 1);
        assert.deepEqual(w.bucket.deletes, [w.bucket.puts[0].key]);
        assert.deepEqual([...w.bucket.objects.keys()], [priorKey]);
        assert.equal(w.bucket.objects.get(priorKey), prior);
        assert.deepEqual(snapshotDb(w.sqlite), before);
      } finally {
        w.sqlite.close();
      }
    }

    // 3. Concurrent YouTube duplicate inserted at batch edge -> batch fails (409) AND R2 object deleted!
    {
      const w = seedWorld();
      const origBatch = w.d1.batch.bind(w.d1);
      let injected = false;
      w.d1.batch = async (statements) => {
        if (!injected) {
          injected = true;
          insert(w.sqlite, "videos", {
            id: "v_racer",
            creator_x_user_id: "x_owner",
            submitted_by_user_id: "u_owner",
            creator_display_name: "Racer",
            title: "Racer",
            youtube_video_id: "dQw4w9WgXcQ",
            visibility_status: "public",
            created_at: 100,
            updated_at: 100,
          });
        }
        return origBatch(statements);
      };
      try {
        const fd = baseForm();
        fd.set("icon_mode", "upload");
        fd.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
        const res = await submitApp(w.d1, "u_owner", w.bucket)(fd);
        assert.equal(res.status, 409);
        assert.equal(w.bucket.puts.length, 1, "R2 object was uploaded before batch");
        assert.equal(w.bucket.deletes.length, 1, "R2 compensation delete executed on batch failure");
        assert.equal(w.bucket.objects.size, 0, "no orphaned R2 icon remains");
        assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS c FROM videos").get().c, 1, "only racer video exists");
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("T04 SEC: failed R2 compensation and throwing diagnostic sink preserve original SA-086 conflict", async () => {
    const cleanupMarker = "video_icon_orphan_cleanup_failed";
    const unrelatedKey = "video-icons/x_other/v_unrelated/keep.png";
    for (const failure of ["duplicate", "audit-abort", "marker-missing"]) {
      for (const cleanup of ["deleted", "delete-rejected", "delete-and-log-rejected"]) {
        const label = failure + "/" + cleanup;
        const w = seedWorld();
        const wakes = [];
        const logs = [];
        const originalError = console.error;
        const origBatch = w.d1.batch.bind(w.d1);
        let attemptedBatches = 0;
        let expectedState = snapshotDb(w.sqlite);
        const unrelated = { bytes: new Uint8Array([1, 2, 3]) };
        w.bucket.objects.set(unrelatedKey, unrelated);
        // Abort inside the real SQLite transaction, after business statements
        // have been prepared. The duplicate case instead races at the batch edge.
        if (failure === "audit-abort") {
          w.sqlite.exec("CREATE TEMP TRIGGER reject_video_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_AUDIT_FAILURE'); END");
        }
        if (failure === "marker-missing") {
          // The queue UPSERT must have executed before the singleton's strict
          // changes assertion aborts. Seed an active row to verify coalescing
          // is rolled back, not merely that new rows are removed.
          insert(w.sqlite, "static_rebuild_queue", {
            id: "srb_preexisting", target_type: "list_recent", target_id: "global",
            reason: "video_create", priority: "low", status: "pending",
            attempt_count: 0, created_at: 100, updated_at: 100,
          });
          w.sqlite.prepare("DELETE FROM public_build_state WHERE id = 1").run();
          expectedState = snapshotDb(w.sqlite);
        }
        const markerBefore = w.sqlite.prepare("SELECT * FROM public_build_state ORDER BY id").all();
        const queueBefore = w.sqlite.prepare("SELECT * FROM static_rebuild_queue ORDER BY id").all();
        w.d1.batch = async (statements) => {
          attemptedBatches++;
          if (failure === "duplicate" && attemptedBatches === 1) {
            insert(w.sqlite, "videos", {
              id: "v_racer",
              creator_x_user_id: "x_owner",
              submitted_by_user_id: "u_owner",
              creator_display_name: "Racer",
              title: "Racer",
              youtube_video_id: "dQw4w9WgXcQ",
              visibility_status: "public",
              created_at: 100,
              updated_at: 100,
            });
            expectedState = snapshotDb(w.sqlite);
          }
          return origBatch(statements);
        };
        // Keep the real fixture deletion for the successful baseline.
        if (cleanup !== "deleted") {
          w.bucket.delete = async (key) => {
            w.bucket.deletes.push(key);
            throw new Error("SYNTHETIC_R2_DELETE_FAILURE");
          };
        }
        console.error = (...args) => {
          logs.push(args);
          if (cleanup === "delete-and-log-rejected") throw new Error("SYNTHETIC_DIAGNOSTIC_FAILURE");
        };
        try {
          const fd = baseForm();
          fd.set("icon_mode", "upload");
          fd.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
          const res = await submitApp(w.d1, "u_owner", w.bucket, wakes)(fd);
          assert.equal(res.status, 409, label);
          assert.equal(res.headers.get("cache-control"), "private, no-store");
          // A concurrent duplicate trips the leading atomic batch assertion,
          // not the UNIQUE classifier. T02 separately pins the preflight
          // duplicate-specific response. Neither cleanup outcome changes 409.
          assert.deepEqual(await res.json(), {
            ok: false,
            message: "イベント設定が変更されたか、保存内容が競合しました。入力内容を確認して再試行してください。",
          }, label);
          assert.equal(attemptedBatches, 1, "do not replay a failed mutation");
          assert.equal(w.d1.stats.batches, 1);
          assert.ok(w.d1.stats.batchStatements > 1);
          assert.deepEqual(snapshotDb(w.sqlite), expectedState, "no partial business/audit/outbox commit");
          assert.deepEqual(w.sqlite.prepare("SELECT * FROM public_build_state ORDER BY id").all(), markerBefore,
            "missing marker stays missing; a later audit failure restores the marker");
          assert.deepEqual(w.sqlite.prepare("SELECT * FROM static_rebuild_queue ORDER BY id").all(), queueBefore,
            "no partial queue insertion or coalescing of existing row");
          assert.deepEqual(wakes, []);
          assert.equal(w.bucket.puts.length, 1);
          const uploadedKey = w.bucket.puts[0].key;
          assert.match(uploadedKey, /^video-icons\/x_owner\/v_/);
          assert.deepEqual(w.bucket.deletes, [uploadedKey], "one attempt for only the new icon");
          if (cleanup === "deleted") {
            assert.equal(w.bucket.objects.size, 1, "successful compensation removes only the new icon");
            assert.equal(w.bucket.objects.has(uploadedKey), false);
            assert.deepEqual(logs, []);
          } else {
            assert.equal(w.bucket.objects.size, 2, "failed deletion leaves an orphan, not successful compensation");
            assert.ok(w.bucket.objects.has(uploadedKey));
            assert.deepEqual(logs, [[cleanupMarker]]);
          }
          assert.equal(w.bucket.objects.get(unrelatedKey), unrelated);
        } finally {
          console.error = originalError;
          w.sqlite.close();
        }
      }
    }
  });

  test("T04 SA-086: malformed collaborator identity read is temporary, compensates its icon and never starts the batch", async () => {
    for (const malformed of [null, "", 42]) {
      const w = seedWorld();
      const before = snapshotDb(w.sqlite);
      const wakes = [];
      const prepare = w.d1.prepare;
      let altered = 0;
      // Alter only the canonical member UNION's alias identity column.
      // Execute the real SELECT, preserving the remaining projected fields.
      w.d1.prepare = sql => {
        const prepared = prepare(sql);
        if (!/UNION ALL/i.test(sql) || !sql.includes("member_canonical_alias_target")) return prepared;
        const bind = prepared.bind;
        return { ...prepared, bind(...params) {
          const stmt = bind(...params);
          return { ...stmt,
            async raw() {
              const rows = await stmt.raw();
              return rows.map(row => {
                if (row[0] !== "alias") return row;
                altered++;
                return [row[0], malformed, ...row.slice(2)];
              });
            },
            async all() {
              const result = await stmt.all();
              return { ...result, results: result.results.map(row => {
                if (row.row_kind !== "alias") return row;
                altered++;
                return { ...row, alias_x_id: malformed };
              }) };
            },
          };
        } };
      };
      try {
        const form = baseForm();
        form.set("is_collab", "on");
        form.set("members_json", JSON.stringify([{ name: "Collaborator", x_user_id: "x_alias" }]));
        form.set("icon_mode", "upload");
        form.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
        const res = await submitApp(w.d1, "u_owner", w.bucket, wakes)(form);
        assert.equal(altered, 1);
        assert.equal(res.status, 503);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await res.json(), { ok: false, message:
          "投稿処理中に一時的なエラーが発生しました。入力内容を確認して、もう一度お試しください。" });
        assert.equal(w.d1.stats.batches, 0);
        assert.deepEqual(snapshotDb(w.sqlite), before);
        assert.equal(w.bucket.puts.length, 1);
        assert.deepEqual(w.bucket.deletes, [w.bucket.puts[0].key]);
        assert.equal(w.bucket.objects.size, 0);
        assert.deepEqual(wakes, []);
      } finally { w.sqlite.close(); }
    }
  });

  test("T04 SEC: hostile failed-batch error classification preserves SA-086 response and compensates upload", async () => {
    const genericConflict = "イベント設定が変更されたか、保存内容が競合しました。入力内容を確認して再試行してください。";
    const duplicateMessage = "このYouTube動画は既に登録されています。";
    const memberMessage = "合作メンバーの入力内容を確認してください。";
    const revoked = Proxy.revocable(new Error("synthetic"), {});
    revoked.revoke();
    const cases = [
      ["throwing message getter", Object.defineProperty(new Error(), "message", {
        get() { throw new Error("SYNTHETIC_MESSAGE_ACCESS"); },
      }), 409, genericConflict],
      ["non-string message", Object.defineProperty(new Error(), "message", { value: 7 }), 409, genericConflict],
      ["revoked proxy", revoked.proxy, 409, genericConflict],
      ["throwing prototype lookup", new Proxy({}, {
        getPrototypeOf() { throw new Error("SYNTHETIC_PROTOTYPE_ACCESS"); },
      }), 409, genericConflict],
      ["ordinary failure", new Error("SYNTHETIC_BATCH_FAILURE"), 409, genericConflict],
      ["member error", new Error("free_video_new_member_invalid"), 400, memberMessage],
      ["receipt-code after batch dispatch is not pre-batch provider evidence", new Error("free_video_new_member_identity_result_invalid"), 409, genericConflict],
      ["YouTube unique error", new Error("UNIQUE constraint failed: videos.youtube_video_id"), 409, duplicateMessage],
      ["non-Error duplicate string", "UNIQUE constraint failed: videos.youtube_video_id", 409, duplicateMessage],
      ["non-Error member string remains generic", "free_video_new_member_invalid", 409, genericConflict],
    ];
    for (const [label, error, status, message] of cases) {
      const w = seedWorld();
      const wakes = [];
      const before = snapshotDb(w.sqlite);
      let attemptedBatches = 0;
      const unrelatedKey = "video-icons/x_other/v_unrelated/keep.png";
      const unrelated = { bytes: new Uint8Array([1, 2, 3]) };
      w.bucket.objects.set(unrelatedKey, unrelated);
      // Reject at the D1 port before SQLite executes any statement. This
      // exercises actual route error handling, not an ambiguous commit.
      w.d1.batch = async () => {
        attemptedBatches++;
        throw error;
      };
      try {
        const fd = baseForm();
        fd.set("icon_mode", "upload");
        fd.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
        const res = await submitApp(w.d1, "u_owner", w.bucket, wakes)(fd);
        assert.equal(res.status, status, label);
        assert.equal(res.headers.get("cache-control"), "private, no-store", label);
        assert.deepEqual(await res.json(), { ok: false, message }, label);
        assert.equal(attemptedBatches, 1, label);
        assert.equal(w.d1.stats.batches, 0, label);
        assert.deepEqual(snapshotDb(w.sqlite), before, label);
        assert.deepEqual(wakes, [], label);
        assert.equal(w.bucket.puts.length, 1, label);
        const uploadedKey = w.bucket.puts[0].key;
        assert.match(uploadedKey, /^video-icons\/x_owner\/v_/);
        assert.deepEqual(w.bucket.deletes, [uploadedKey], label);
        assert.equal(w.bucket.objects.size, 1, label);
        assert.equal(w.bucket.objects.get(unrelatedKey), unrelated, label);
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("T02 SEC: event-read exception classification fails closed before any write", async () => {
    const temporary = "投稿処理中に一時的なエラーが発生しました。入力内容を確認して、もう一度お試しください。";
    const invalidSelection = "枠なし投稿で所属できるイベントは1件までです。";
    const notAllowed = "選択したイベントは枠なし投稿を受け付けていません。公開状態・終了日時・イベント設定を確認してください。";
    const revoked = Proxy.revocable(new Error("SYNTHETIC_REVOKED"), {});
    revoked.revoke();
    const poisonedCode = Object.defineProperty(
      new UnslottedEventSyncError("unslotted_event_not_allowed"), "code", {
        get() { throw new Error("SYNTHETIC_CODE_ACCESS"); },
      },
    );
    const cases = [
      ["revoked proxy", revoked.proxy, temporary],
      ["throwing prototype", new Proxy({}, {
        getPrototypeOf() { throw new Error("SYNTHETIC_PROTOTYPE_ACCESS"); },
      }), temporary],
      ["throwing typed code accessor", poisonedCode, temporary],
      ["unknown typed code", Object.defineProperty(new UnslottedEventSyncError("unslotted_event_not_allowed"), "code", { value: 7 }), temporary],
      ["ordinary provider error", new Error("SYNTHETIC_PROVIDER_FAILURE"), temporary],
      ["plain object imitating domain error", { code: "unslotted_event_not_allowed" }, temporary],
      ["non-Error rejection", "SYNTHETIC_PROVIDER_FAILURE", temporary],
      ["typed invalid selection", new UnslottedEventSyncError("unslotted_event_selection_invalid"), invalidSelection],
      ["typed not allowed", new UnslottedEventSyncError("unslotted_event_not_allowed"), notAllowed],
    ];
    // Exercise the real read helper at the exact throwing DB boundary without
    // relying on driver-specific wrapping/coercion of a rejected exception.
    for (const [label, error, message] of cases) {
      let selections = 0;
      const db = { select() { selections++; throw error; } };
      const result = await validateFreeVideoDbReadPreflight(db, {
        requestedEventId: "ev_open",
        videoForm: { youtube_url: "https://youtu.be/dQw4w9WgXcQ" },
      }, 1_800_000_000, true);
      assert.deepEqual(result, { ok: false, message }, label);
      assert.equal(selections, 1, label);
    }

    // Mounted HTTP path: fail only the combined event/required fields/duplicate
    // projection at D1 prepare; preserve the real guard and route/SQLite fixture.
    for (const [label, error] of cases.filter((entry) => entry[2] === temporary)) {
      const w = seedWorld();
      const before = snapshotDb(w.sqlite);
      const originalPrepare = w.d1.prepare;
      const wakes = [];
      let attempted = 0;
      w.d1.prepare = (sql) => {
        if (sql.includes("required_video_fields_json") && sql.includes("json_group_array") &&
            sql.includes("youtube_video_id") && sql.includes("event_custom_questions")) {
          attempted++;
          throw error;
        }
        return originalPrepare(sql);
      };
      try {
        const fd = baseForm({ eventId: "ev_open" });
        fd.set("music", "Track");
        fd.set("custom_answer:ev_open:reason", "Accepted");
        fd.set("icon_mode", "upload");
        fd.set("icon_file", new File([buildPng()], "icon.png", { type: "image/png" }));
        const res = await submitApp(w.d1, "u_owner", w.bucket, wakes)(fd);
        assert.equal(attempted, 1, label);
        assert.equal(res.status, 503, label);
        assert.equal(res.headers.get("cache-control"), "private, no-store", label);
        assert.deepEqual(await res.json(), { ok: false, message: temporary }, label);
        assert.equal(w.d1.stats.batches, 0, label);
        assert.deepEqual(snapshotDb(w.sqlite), before, label);
        assert.deepEqual(w.bucket.puts, [], label);
        assert.deepEqual(w.bucket.deletes, [], label);
        assert.deepEqual(wakes, [], label);
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("T05: icon_mode='existing' validates /api/media/... candidate ownership", async () => {
    const w = seedWorld();
    try {
      const send = submitApp(w.d1, "u_owner", w.bucket);

      // Foreign /api/media/ URL rejected (400)
      const fdBad = baseForm({ youtubeUrl: "https://youtu.be/oHg5SJYRHA0" });
      fdBad.set("icon_mode", "existing");
      fdBad.set("icon_url", "/api/media/xicons/other/evil.png");
      const resBad = await send(fdBad);
      assert.equal(resBad.status, 400);
      assert.deepEqual(await resBad.json(), { ok: false, message: "選択できないアイコンです。" });
      assert.equal(w.d1.stats.batches, 0);

      // Owned /api/media/ URL from x_users.icon_url accepted (200)
      const fdGood = baseForm({ youtubeUrl: "https://youtu.be/oHg5SJYRHA0" });
      fdGood.set("icon_mode", "existing");
      fdGood.set("icon_url", "/api/media/xicons/x_owner/current.png");
      const resGood = await send(fdGood);
      assert.equal(resGood.status, 200);
      const saved = w.sqlite.prepare("SELECT creator_icon_url FROM videos WHERE youtube_video_id = 'oHg5SJYRHA0'").get();
      assert.equal(saved.creator_icon_url, "/api/media/xicons/x_owner/current.png");
    } finally {
      w.sqlite.close();
    }
  });

  test("U03a SA-088: CURRENT slot identity and Active X snapshot precedence, no writes", async () => {
    const { submitSlotVideo } = await import("../../../src/lib/actions/video/submitSlotVideo.ts");
    const missing = "枠が見つかりません。";
    const stale =
      "投稿画面を開いた後にActive X IDが変更されました。最新の活動名義を確認してからもう一度投稿してください。";
    const chooseApproved = "承認済みのX IDを選択してください。";
    const own = { reserved_by_user_id: "u_owner", x_user_id: "x_owner" };
    const cases = [
      { name: "guard denial precedes missing ID", slotId: null, deny: true, reads: 0,
        expected: { ok: false, reason: "unauthenticated", message: "denied" } },
      { name: "missing slot ID", slotId: null, reads: 0,
        expected: { ok: false, message: "枠IDがありません。" } },
      { name: "unknown slot", reads: 1, expected: { ok: false, message: missing } },
      { name: "different account and X", row: { reserved_by_user_id: "u_notos", x_user_id: "x_notos" },
        snapshot: "@stale", reads: 1, expected: { ok: false, message: missing } },
      { name: "same account but different X", row: { ...own, x_user_id: "x_notos" },
        snapshot: "@stale", reads: 1, expected: { ok: false, message: missing } },
      { name: "no reserving account even with same X", row: { ...own, reserved_by_user_id: null, status: "available" },
        snapshot: "@stale", reads: 1, expected: { ok: false, message: missing } },
      { name: "other account with same approved X reaches snapshot check",
        row: { ...own, reserved_by_user_id: "u_notos" }, snapshot: "@stale", reads: 1,
        expected: { ok: false, message: stale } },
      { name: "own unassigned reservation reaches snapshot check", row: { ...own, x_user_id: null },
        snapshot: "@stale", reads: 1, expected: { ok: false, message: stale } },
      { name: "own reservation with stale snapshot", row: own, snapshot: "@stale", reads: 1,
        expected: { ok: false, message: stale } },
      { name: "valid snapshot still requires approved-list membership", row: own, approved: [],
        reads: 1, expected: { ok: false, message: chooseApproved } },
      { name: "normalized cross-account snapshot reaches approved-list check",
        row: { ...own, reserved_by_user_id: "u_notos" }, snapshot: " @X_OWNER ", approved: [],
        reads: 1, expected: { ok: false, message: chooseApproved } },
    ];
    const previousGuard = globalThis.__submitGuard;
    try {
      for (const scenario of cases) {
        const w = seedWorld();
        try {
          if (scenario.row) {
            insert(w.sqlite, "slots", {
              id: "slot_submit", event_id: "ev_closed", status: "reserved",
              updated_at: 100, version: 1, ...scenario.row,
            });
          }
          const before = snapshotDb(w.sqlite);
          const beforeSlots = w.sqlite.prepare("SELECT * FROM slots ORDER BY id").all();
          let guardCalls = 0;
          globalThis.__submitGuard = async (opts) => {
            guardCalls++;
            assert.deepEqual(opts, {
              requireApprovedActiveXId: true, feature: "post_video_slotted",
            });
            if (scenario.deny) return { ok: false, reason: "unauthenticated", message: "denied" };
            return {
              ok: true, db: drizzle(w.d1),
              user: { id: "u_owner", name: "Owner User", role: "user", active_x_user_id: "x_owner" },
              activeXId: "x_owner", approvedXIds: scenario.approved ?? ["x_owner"],
              hasPendingXRequest: false,
            };
          };
          const fd = new FormData();
          if (scenario.slotId !== null) fd.set("slot_id", "slot_submit");
          fd.set("active_x_snapshot", scenario.snapshot ?? "@x_owner");
          const actual = await submitSlotVideo(fd);
          assert.deepEqual(actual, scenario.expected, scenario.name);
          assert.equal(guardCalls, 1, scenario.name);
          assert.equal(w.d1.stats.reads, scenario.reads, scenario.name);
          assert.equal(w.d1.stats.batches, 0, scenario.name);
          assert.deepEqual(snapshotDb(w.sqlite), before, scenario.name);
          assert.deepEqual(w.sqlite.prepare("SELECT * FROM slots ORDER BY id").all(), beforeSlots, scenario.name);
          assert.deepEqual(w.bucket.puts, [], scenario.name);
          assert.deepEqual(w.bucket.deletes, [], scenario.name);
        } finally {
          w.sqlite.close();
        }
      }
    } finally {
      globalThis.__submitGuard = previousGuard;
    }
  });

  test("U03a SA-088: same-statement anchor and group receipt is complete or explicit overflow", async () => {
    const { readSlotSubmissionReceipt } = await import("@flamenode/server-core/video/requiredVideoFields");
    const cases = [
      { name: "missing anchor", count: 0, group: "g", missing: true },
      { name: "null group", count: 1, group: null },
      { name: "empty group", count: 1, group: "" },
      { name: "legacy singleton group", count: 1, group: "g" },
      { name: "two grouped rows", count: 2, group: "g" },
      { name: "twenty rows", count: 20, group: "g" },
      { name: "twenty-one rows", count: 21, group: "g" },
      { name: "overflow with late anchor", count: 40, group: "g", anchor: 39 },
      { name: "twenty rows with late anchor", count: 20, group: "g", anchor: 19 },
      { name: "anchor changes after the one read", count: 2, group: "g", mutate: true },
      { name: "existing video is preserved in all rows", count: 2, group: "g", linked: true },
    ];
    const columns = "id, event_id, reserved_by_user_id, x_user_id, reserved_x_id_snapshot, display_name, slot_label, start_time, sort_order, reservation_group_id, video_id, status, updated_at, version";
    for (const scenario of cases) {
      const slotId = scenario.missing ? "missing" : "receipt_" + (scenario.anchor ?? 0);
      const w = seedWorld({
        beforeRead(sql, sqlite) {
          if (scenario.mutate && sql.includes("WITH anchor AS")) {
            sqlite.prepare("UPDATE slots SET video_id='v_receipt', status='submitted', version=2 WHERE id=?").run(slotId);
          }
        },
      });
      try {
        if (scenario.mutate || scenario.linked) {
          insert(w.sqlite, "videos", {
            id: "v_receipt", submitted_by_user_id: "u_owner", creator_x_user_id: "x_owner",
            creator_display_name: "Owner", title: "Existing", visibility_status: "pending",
            created_at: 100, updated_at: 100,
          });
        }
        const add = (id, event, group, index) => insert(w.sqlite, "slots", {
          id, event_id: event, reservation_group_id: group, reserved_by_user_id: "u_owner",
          x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner", display_name: "Owner",
          slot_label: "slot", start_time: index % 2 ? 1000 + index : null, sort_order: index,
          status: "reserved", video_id: scenario.linked ? "v_receipt" : null, updated_at: 100, version: 1,
        });
        for (let i = 0; i < scenario.count; i++) add("receipt_" + i, "ev_closed", scenario.group, i);
        add("other_event", "ev_open", scenario.group, 0);
        add("other_group", "ev_closed", "different", 0);
        if (!scenario.group) add("unrelated", "ev_closed", scenario.group, 0);
        const before = w.sqlite.prepare("SELECT " + columns + " FROM slots WHERE id=?").get(slotId);
        const expectedRows = before?.reservation_group_id
          ? w.sqlite.prepare("SELECT " + columns + " FROM slots WHERE reservation_group_id=? AND event_id=? LIMIT 21")
            .all(before.reservation_group_id, before.event_id)
          : before ? [before] : [];
        const snapshot = snapshotDb(w.sqlite);
        const actual = await readSlotSubmissionReceipt(drizzle(w.d1), slotId);
        assert.equal(w.d1.stats.reads, 1, scenario.name);
        assert.equal(w.d1.stats.maxBinds, 2, scenario.name);
        assert.equal(w.d1.stats.batches, 0, scenario.name);
        assert.deepEqual(snapshotDb(w.sqlite), snapshot, scenario.name);
        assert.deepEqual(w.bucket.puts, [], scenario.name);
        assert.deepEqual(w.bucket.deletes, [], scenario.name);
        if (scenario.missing) {
          assert.equal(actual, null, scenario.name);
          continue;
        }
        assert.deepEqual(actual.anchor, { ...before }, scenario.name);
        if (scenario.count > 20) {
          assert.deepEqual(actual.group, { kind: "overflow" }, scenario.name);
          continue;
        }
        assert.equal(actual.group.kind, "ready", scenario.name);
        assert.deepEqual(actual.group.rows.map((row) => row.id).sort(), expectedRows.map((row) => row.id).sort(), scenario.name);
        for (const row of actual.group.rows) {
          assert.deepEqual(row, { ...expectedRows.find((expected) => expected.id === row.id) }, scenario.name);
        }
        assert.deepEqual(actual.group.rows.find((row) => row.id === slotId), actual.anchor, scenario.name);
        if (scenario.mutate) {
          assert.equal(actual.anchor.version, 1);
          assert.equal(w.sqlite.prepare("SELECT version FROM slots WHERE id=?").get(slotId).version, 2);
        }
      } finally {
        w.sqlite.close();
      }
    }
  });


  test("U03a SA-088: bounded part projection matches CURRENT and falls back without truncating", async () => {
    const {
      MAX_SLOT_PART_PROJECTION_ROWS,
      readSlotSubmissionReceipt,
      resolveSlotPartFromReceipt,
    } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { resolvePartFromSlot } = await import("../../../src/lib/video/slotPart.ts");
    const cases = [
      {
        name: "timed prefix excludes later timed and untimed rows",
        anchor: "anchor",
        kind: "bounded",
        expectedIds: ["p1a", "p1b", "p2a", "anchor"],
        rows: [
          { id: "p1a", start_time: 1000, sort_order: 0 },
          { id: "p1b", start_time: 1500, sort_order: 1 },
          { id: "p2a", start_time: 3000, sort_order: 0 },
          { id: "anchor", start_time: 3500, sort_order: 1 },
          { id: "future", start_time: 5000, sort_order: 0 },
          { id: "untimed", start_time: null, sort_order: 0 },
        ],
      },
      {
        name: "untimed anchor uses full-event fallback",
        anchor: "anchor",
        kind: "fallback",
        rows: [
          { id: "t1", start_time: 1000, sort_order: 0 },
          { id: "t2", start_time: 1500, sort_order: 1 },
          { id: "u1", start_time: null, sort_order: 0 },
          { id: "anchor", start_time: null, sort_order: 1 },
        ],
      },
      {
        name: "unsafe numeric prefix uses full-event fallback",
        anchor: "anchor",
        kind: "fallback",
        rows: [
          { id: "before", rawStartTimeSql: "CAST(-1e100 AS REAL)", sort_order: 0 },
          { id: "anchor", start_time: 1000, sort_order: 1 },
          { id: "future", start_time: 1500, sort_order: 2 },
        ],
      },
      {
        name: "unsafe anchor timestamp uses full-event fallback",
        anchor: "anchor",
        kind: "fallback",
        rows: [
          { id: "before", start_time: 1000, sort_order: 0 },
          { id: "anchor", rawStartTimeSql: "CAST(1e100 AS REAL)", sort_order: 1 },
          { id: "after", rawStartTimeSql: "CAST(2e100 AS REAL)", sort_order: 2 },
        ],
      },
      {
        name: "same-time tie crossing the projection cap uses full-event fallback",
        anchor: "tie_" + String(MAX_SLOT_PART_PROJECTION_ROWS).padStart(3, "0"),
        kind: "fallback",
        rows: Array.from({ length: MAX_SLOT_PART_PROJECTION_ROWS + 1 }, (_, index) => ({
          id: "tie_" + String(index).padStart(3, "0"),
          start_time: 1000,
          sort_order: 0,
        })),
      },
    ];
    for (const scenario of cases) {
      const w = seedWorld();
      try {
        w.sqlite.prepare(
          "UPDATE events SET parts_json=?, slot_part_gap_minutes=? WHERE id=?",
        ).run('["第一部","第二部","第三部","第四部"]', 15, "ev_open");
        for (let index = 0; index < scenario.rows.length; index += 1) {
          const row = scenario.rows[index];
          if (row.rawStartTimeSql) {
            w.sqlite.prepare(
              "INSERT INTO slots (id, event_id, reservation_group_id, start_time, sort_order, status, updated_at, version) VALUES (?, ?, NULL, " +
                row.rawStartTimeSql + ", ?, 'reserved', 100, 1)",
            ).run(row.id, "ev_open", row.sort_order ?? index);
          } else {
            insert(w.sqlite, "slots", {
              id: row.id,
              event_id: "ev_open",
              reservation_group_id: null,
              start_time: row.start_time,
              sort_order: row.sort_order ?? index,
              status: "reserved",
              updated_at: 100,
              version: 1,
            });
          }
        }
        const anchorRow = w.sqlite.prepare("SELECT * FROM slots WHERE id=?").get(scenario.anchor);
        assert.ok(anchorRow, scenario.name);
        const eventConfig = w.sqlite.prepare(
          "SELECT parts_json, slot_part_gap_minutes FROM events WHERE id=?",
        ).get("ev_open");
        const before = snapshotDb(w.sqlite);
        const current = await resolvePartFromSlot(drizzle(w.d1), anchorRow);
        const readsBeforeReceipt = w.d1.stats.reads;
        const receipt = await readSlotSubmissionReceipt(drizzle(w.d1), scenario.anchor);
        assert.ok(receipt, scenario.name);
        assert.equal(w.d1.stats.reads - readsBeforeReceipt, 1, scenario.name);
        assert.equal(receipt.partResolution.kind, scenario.kind, scenario.name);
        assert.equal(
          resolveSlotPartFromReceipt(receipt, eventConfig),
          current,
          scenario.name,
        );
        if (scenario.expectedIds) {
          assert.ok(receipt.partResolution.rows.length <= MAX_SLOT_PART_PROJECTION_ROWS, scenario.name);
          assert.deepEqual(
            receipt.partResolution.rows.map((row) => row.id).sort(),
            [...scenario.expectedIds].sort(),
            scenario.name,
          );
        } else {
          assert.equal(receipt.partResolution.rows.length, scenario.rows.length, scenario.name);
        }
        assert.equal(w.d1.stats.batches, 0, scenario.name);
        assert.deepEqual(snapshotDb(w.sqlite), before, scenario.name);
        assert.deepEqual(w.bucket.puts, [], scenario.name);
        assert.deepEqual(w.bucket.deletes, [], scenario.name);
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("U03a SA-088: reservation receipt CAS precedes audited mutation in one batch", async () => {
    const { readSlotSubmissionReceipt, buildSlotSubmissionReceiptAssertions } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { mutateWithAudit, assertCondition } = await import("@flamenode/server-core/audit/mutate");
    const { sql } = await import("drizzle-orm");
    const cases = [
      { name: "normal group", accept: true },
      { name: "maximum group and nonnull fields", count: 20, accept: true },
      { name: "null singleton", count: 1, group: null, accept: true },
      { name: "empty singleton", count: 1, group: "", accept: true },
      { name: "legacy singleton", count: 1, accept: true },
      { name: "other event same group", add: { id: "cross", event_id: "ev_open" }, accept: true },
      { name: "other group same event", add: { id: "other", reservation_group_id: "other" }, accept: true },
      { name: "sibling added", add: { id: "extra" } },
      { name: "sibling removed", remove: "cas_1" },
      { name: "same-count sibling replacement", remove: "cas_1", add: { id: "replacement" } },
      { name: "anchor status changes without version bump", change: { status: "submitted" } },
      { name: "anchor linked video changes without version bump", change: { video_id: null } },
      { name: "anchor X snapshot changes without version bump", change: { reserved_x_id_snapshot: "x_notos" } },
      { name: "anchor display name changes without version bump", change: { display_name: "New" } },
      { name: "last chunk changes", count: 20, target: "cas_19", change: { slot_label: "New" } },
      { name: "version changes", change: { version: 2 } },
      { name: "timestamp changes", change: { updated_at: 101 } },
      { name: "late failure rolls back resource and audit", lateFail: true },
    ];
    for (const scenario of cases) {
      const w = seedWorld();
      try {
        const group = Object.hasOwn(scenario, "group") ? scenario.group : "cas_group";
        insert(w.sqlite, "videos", {
          id: "v_cas", creator_x_user_id: "x_owner", submitted_by_user_id: "u_owner",
          creator_display_name: "Owner", title: "Before", visibility_status: "pending",
          created_at: 100, updated_at: 100,
        });
        const add = (id, i, extra = {}) => insert(w.sqlite, "slots", {
          id, event_id: "ev_closed", reservation_group_id: group, reserved_by_user_id: "u_owner",
          x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner", display_name: "Owner", slot_label: "slot",
          start_time: 1000 + i, sort_order: i, status: "reserved", video_id: "v_cas",
          updated_at: 100, version: 1, ...extra,
        });
        for (let i = 0; i < (scenario.count ?? 2); i++) add("cas_" + i, i);
        const receipt = await readSlotSubmissionReceipt(drizzle(w.d1), "cas_0");
        assert.equal(receipt.group.kind, "ready", scenario.name);
        assert.equal(w.d1.stats.reads, 1, scenario.name);
        const conditions = buildSlotSubmissionReceiptAssertions(receipt);
        assert.equal(conditions.length, Math.ceil((scenario.count ?? 2) / 6), scenario.name);
        if (scenario.remove) w.sqlite.prepare("DELETE FROM slots WHERE id=?").run(scenario.remove);
        if (scenario.add) add(scenario.add.id, 100, scenario.add);
        if (scenario.change) {
          const [column, value] = Object.entries(scenario.change)[0];
          w.sqlite.prepare("UPDATE slots SET " + column + "=? WHERE id=?").run(value, scenario.target ?? "cas_0");
        }
        const before = snapshotDb(w.sqlite);
        const beforeSlots = w.sqlite.prepare("SELECT * FROM slots ORDER BY id").all();
        const video = { ...w.sqlite.prepare("SELECT * FROM videos WHERE id='v_cas'").get() };
        const db = drizzle(w.d1);
        const write = () => mutateWithAudit(db, {
          preMutationAssertions: conditions.map((condition) => db.run(condition)),
          mutationStatements: [db.run(sql`UPDATE videos SET title='After' WHERE id='v_cas'`)],
          expectedMutationChanges: [1],
          audits: [{ table_name: "videos", target_id: "v_cas", operation: "UPDATE",
            before: video, after: { ...video, title: "After" }, actor_user_id: "u_owner",
            context: "video-save:submit-slot", retention_class: "normal", strict: true }],
          callerQueryCount: 1,
          ...(scenario.lateFail ? { postAuditStatements: [db.run(assertCondition(sql`0 = 1`))] } : {}),
        });
        if (scenario.accept) {
          const ids = await write();
          assert.equal(ids.length, 1, scenario.name);
          assert.equal(w.sqlite.prepare("SELECT title FROM videos WHERE id='v_cas'").get().title, "After", scenario.name);
          assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='v_cas' AND table_name='videos'").get().n, 1, scenario.name);
        } else {
          await assert.rejects(write, /malformed JSON/i, scenario.name);
          assert.deepEqual(snapshotDb(w.sqlite), before, scenario.name);
        }
        assert.equal(w.d1.stats.batches, 1, scenario.name);
        assert.ok(w.d1.stats.maxBinds <= 100, scenario.name);
        assert.deepEqual(w.sqlite.prepare("SELECT * FROM slots ORDER BY id").all(), beforeSlots, scenario.name);
        assert.deepEqual(w.bucket.puts, [], scenario.name);
        assert.deepEqual(w.bucket.deletes, [], scenario.name);
      } finally {
        w.sqlite.close();
      }
    }
  });


  test("U03a SA-088: part projection and event config freshness are asserted in the same batch", async () => {
    const {
      readSlotSubmissionReceipt,
      readSlotSubmissionVideoEventReceipt,
      buildSlotSubmissionPartAndEventAssertions,
    } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { mutateWithAudit } = await import("@flamenode/server-core/audit/mutate");
    const { sql } = await import("drizzle-orm");
    const cases = [
      { name: "unchanged bounded receipt", accept: true },
      {
        name: "prefix start time changes",
        mutate: (sqlite) => sqlite.prepare("UPDATE slots SET start_time=1200 WHERE id='part_before'").run(),
      },
      {
        name: "prefix sort order changes",
        mutate: (sqlite) => sqlite.prepare("UPDATE slots SET sort_order=9 WHERE id='part_before'").run(),
      },
      {
        name: "new numeric prefix row",
        mutate: (_sqlite, addSlot) => addSlot("part_added", 2000, 2),
      },
      {
        name: "prefix row removed",
        mutate: (sqlite) => sqlite.prepare("DELETE FROM slots WHERE id='part_before'").run(),
      },
      {
        name: "later timed row change does not alter bounded prefix",
        accept: true,
        mutate: (sqlite) => sqlite.prepare("UPDATE slots SET start_time=6000 WHERE id='part_future'").run(),
      },
      {
        name: "untimed fallback rechecks the full event row set",
        fallback: true,
        mutate: (_sqlite, addSlot) => addSlot("part_added", 2000, 2),
      },
      {
        name: "event parts policy changes",
        mutate: (sqlite) => sqlite.prepare("UPDATE events SET parts_json=? WHERE id='ev_open'").run('["Changed"]'),
      },
      {
        name: "event part gap changes",
        mutate: (sqlite) => sqlite.prepare("UPDATE events SET slot_part_gap_minutes=30 WHERE id='ev_open'").run(),
      },
      {
        name: "event required fields change",
        mutate: (sqlite) => sqlite.prepare("UPDATE events SET required_video_fields_json=? WHERE id='ev_open'").run('["videos.title"]'),
      },
      {
        name: "event notification title changes",
        mutate: (sqlite) => sqlite.prepare("UPDATE events SET title='Changed' WHERE id='ev_open'").run(),
      },
      {
        name: "secondary event policy changes",
        mutate: (sqlite) => sqlite.prepare("UPDATE events SET title='Changed secondary' WHERE id='ev_closed'").run(),
      },
      {
        name: "event deletion invalidates the receipt",
        mutate: (sqlite) => sqlite.prepare("DELETE FROM events WHERE id='ev_open'").run(),
      },
    ];
    for (const scenario of cases) {
      const w = seedWorld();
      try {
        w.sqlite.prepare(
          "UPDATE events SET parts_json=?, slot_part_gap_minutes=?, required_video_fields_json=? WHERE id=?",
        ).run('["First","Second"]', 15, "[]", "ev_open");
        insert(w.sqlite, "videos", {
          id: "v_freshness", creator_x_user_id: "x_owner", submitted_by_user_id: "u_owner",
          creator_display_name: "Owner", title: "Before", visibility_status: "pending",
          created_at: 100, updated_at: 100,
        });
        const addSlot = (id, start_time, sort_order) => insert(w.sqlite, "slots", {
          id, event_id: "ev_open", reservation_group_id: null, reserved_by_user_id: "u_owner",
          x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner", display_name: "Owner",
          slot_label: "slot", start_time, sort_order, status: "reserved", video_id: null,
          updated_at: 100, version: 1,
        });
        addSlot("part_before", 1000, 0);
        addSlot("part_middle", 1500, 1);
        addSlot("part_anchor", scenario.fallback ? null : 3500, 1);
        addSlot("part_future", 5000, 0);

        const db = drizzle(w.d1);
        const receipt = await readSlotSubmissionReceipt(db, "part_anchor");
        assert.ok(receipt, scenario.name);
        assert.equal(receipt.partResolution.kind, scenario.fallback ? "fallback" : "bounded", scenario.name);
        const videoEventReceipt = await readSlotSubmissionVideoEventReceipt(db, receipt.anchor, null, ["ev_open", "ev_closed"]);
        assert.equal(videoEventReceipt.event?.id, "ev_open", scenario.name);
        assert.equal(w.d1.stats.reads, 2, scenario.name);
        const assertions = buildSlotSubmissionPartAndEventAssertions(receipt, videoEventReceipt);
        assert.equal(assertions.length, 2, scenario.name);

        if (scenario.mutate) scenario.mutate(w.sqlite, addSlot);
        const before = snapshotDb(w.sqlite);
        const video = { ...w.sqlite.prepare("SELECT * FROM videos WHERE id='v_freshness'").get() };
        const write = () => mutateWithAudit(db, {
          preMutationAssertions: assertions.map((condition) => db.run(condition)),
          mutationStatements: [db.run(sql`UPDATE videos SET title='After' WHERE id='v_freshness'`)],
          expectedMutationChanges: [1],
          audits: [{
            table_name: "videos", target_id: "v_freshness", operation: "UPDATE",
            before: video, after: { ...video, title: "After" }, actor_user_id: "u_owner",
            context: "video-save:submit-slot", retention_class: "normal", strict: true,
          }],
          callerQueryCount: 2,
        });
        if (scenario.accept) {
          const ids = await write();
          assert.equal(ids.length, 1, scenario.name);
          assert.equal(
            w.sqlite.prepare("SELECT title FROM videos WHERE id='v_freshness'").get().title,
            "After",
            scenario.name,
          );
          assert.equal(
            w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='v_freshness' AND table_name='videos'").get().n,
            1,
            scenario.name,
          );
        } else {
          await assert.rejects(write, /malformed JSON/i, scenario.name);
          assert.deepEqual(snapshotDb(w.sqlite), before, scenario.name);
        }
        assert.equal(w.d1.stats.batches, 1, scenario.name);
        assert.ok(w.d1.stats.maxBinds <= 100, scenario.name);
      } finally {
        w.sqlite.close();
      }
    }
  });

test("U03a SA-088: multi-event stage/general policy receipt is one read and matches CURRENT", async () => {
    const {
      readSlotSubmissionVideoEventReceipt,
      decodeSlotSubmissionGeneralQuestions,
      resolveSlotSubmissionStagePermissionFields,
      buildSlotSubmissionStagePermissionSubmission,
      buildSlotSubmissionQuestionPolicyAssertions,
    } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { validateSlotSubmissionPolicies } = await import("../src/routes/videos/submit.ts");
    const { getStagePermissionFieldsForEvents, buildStagePermissionSubmission } =
      await import("../../../src/lib/video/stagePermissionSubmission.ts");
    const { validateCustomAnswersForEvents } =
      await import("../../../src/lib/video/submissionValidation.ts");
    const { fetchActiveCustomQuestionsForEvents } =
      await import("../../../src/lib/video/customQuestionAnswers.ts");
    const { mutateWithAudit } = await import("@flamenode/server-core/audit/mutate");
    const { sql } = await import("drizzle-orm");
    const eventIds = ["ev_open", "ev_closed"];
    const w = seedWorld();
    try {
      const addQuestion = (id, event_id, question_key, label, extra = {}) => insert(w.sqlite, "event_custom_questions", {
        id, event_id, question_key, label, description: null, type: "textarea",
        required: 0, options_json: null, placeholder: null, max_length: 1000,
        sort_order: 0, is_active: 1, visibility: "review", created_at: 100,
        updated_at: 100, ...extra,
      });
      addQuestion("stage_open", "ev_open", "stage_permission", "ステージ許諾", {
        description: "Open description", placeholder: "Open placeholder", required: 1,
      });
      addQuestion("stage_open_2", "ev_open", "stage_permission_2", "素材許諾", {
        sort_order: 1, description: "Second description",
      });
      addQuestion("stage_closed", "ev_closed", "stage_permission", "別イベントの表記", {
        description: "Closed description", required: 0,
      });
      addQuestion("stage_inactive", "ev_open", "stage_permission_legacy", "Inactive", {
        sort_order: 2, is_active: 0, required: 1,
      });
      addQuestion("general_open", "ev_open", "general_open", "一般質問", {
        type: "text", required: 1, max_length: 30,
      });
      addQuestion("general_closed", "ev_closed", "general_closed", "別イベント質問", {
        type: "select", options_json: '["A","B"]', sort_order: 1,
      });
      addQuestion("general_inactive", "ev_open", "general_inactive", "Inactive general", {
        is_active: 0, sort_order: 2,
      });

      insert(w.sqlite, "videos", {
        id: "v_policy_multi", creator_x_user_id: "x_owner",
        submitted_by_user_id: "u_owner", creator_display_name: "Owner",
        title: "Before", visibility_status: "pending",
        created_at: 100, updated_at: 100,
      });
      const db = drizzle(w.d1);
      const readsBefore = w.d1.stats.reads;
      const receipt = await readSlotSubmissionVideoEventReceipt(
        db, { event_id: "ev_open", video_id: "v_policy_multi" }, null, eventIds,
      );
      assert.equal(w.d1.stats.reads - readsBefore, 1);
      assert.deepEqual(receipt.events.map((event) => event.id), eventIds);
      assert.equal(receipt.event?.id, "ev_open");

      const candidateStageFields = resolveSlotSubmissionStagePermissionFields(
        eventIds, receipt.stageQuestions,
      );
      const currentStageFields = await getStagePermissionFieldsForEvents(db, eventIds);
      assert.deepEqual(candidateStageFields, currentStageFields);

      const candidateGeneral = decodeSlotSubmissionGeneralQuestions(receipt);
      const formData = new FormData();
      formData.append("custom_question_answer_id", "stage_permission");
      formData.append("custom_question_answer_value", "自作");
      formData.append("custom_question_answer_id", "stage_permission_2");
      formData.append("custom_question_answer_value", "");
      formData.append("custom_answer:ev_open:general_open", "answer");
      formData.append("custom_answer:ev_open:reason", "応募理由");

      const currentGeneral = await validateCustomAnswersForEvents(db, formData, eventIds);
      assert.equal(currentGeneral.ok, true);
      const currentQuestionsByEvent = await fetchActiveCustomQuestionsForEvents(db, eventIds);
      const currentGeneralQuestions = [...currentQuestionsByEvent.values()].flat();
      const questionSignature = (question) => [
        question.id, question.event_id, question.question_key, question.label,
        question.type, question.required, question.options, question.max_length,
      ];
      assert.deepEqual(
        candidateGeneral.map(questionSignature),
        currentGeneralQuestions.map(questionSignature),
      );

      const candidateStage = buildSlotSubmissionStagePermissionSubmission(formData, candidateStageFields);
      const currentStage = buildStagePermissionSubmission(formData, currentStageFields);
      assert.deepEqual(candidateStage, currentStage);
      assert.equal(candidateStage.ok, true);

      const validated = validateSlotSubmissionPolicies(
        receipt,
        formData,
        { display_name: "Owner", title: "Title", music: "Music" },
        "First",
        null,
      );
      assert.equal(validated.ok, true);
      if (validated.ok) {
        assert.deepEqual(validated.stagePermission, currentStage.value);
        assert.deepEqual(validated.customAnswerDrafts, currentGeneral.drafts);
        assert.equal(validated.event.id, "ev_open");
      }

      const assertions = buildSlotSubmissionQuestionPolicyAssertions(receipt);
      assert.equal(assertions.length, 2);
      const video = { ...w.sqlite.prepare("SELECT * FROM videos WHERE id='v_policy_multi'").get() };
      const auditIds = await mutateWithAudit(db, {
        preMutationAssertions: assertions.map((condition) => db.run(condition)),
        mutationStatements: [db.run(sql`UPDATE videos SET title='After' WHERE id='v_policy_multi'`)],
        expectedMutationChanges: [1],
        audits: [{
          table_name: "videos", target_id: "v_policy_multi", operation: "UPDATE",
          before: video, after: { ...video, title: "After" }, actor_user_id: "u_owner",
          context: "video-save:submit-slot", retention_class: "normal", strict: true,
        }],
        callerQueryCount: 1,
      });
      assert.equal(auditIds.length, 1);
      assert.equal(w.sqlite.prepare("SELECT title FROM videos WHERE id='v_policy_multi'").get().title, "After");
      assert.equal(w.d1.stats.batches, 1);
    } finally {
      w.sqlite.close();
    }
  });

  test("U03a SA-088: general-question receipt preserves CURRENT 80-event chunk order", async () => {
  const {
    readSlotSubmissionVideoEventReceipt,
    decodeSlotSubmissionGeneralQuestions,
  } = await import("@flamenode/server-core/video/requiredVideoFields");
  const { fetchActiveCustomQuestionsForEvents } =
    await import("../../../src/lib/video/customQuestionAnswers.ts");
  const firstChunk = Array.from({ length: 80 }, (_, index) =>
    "z_event_" + String(index).padStart(3, "0")
  );
  const eventIds = [...firstChunk, "a_event_080"];
  const w = seedWorld();
  try {
    for (const [index, eventId] of eventIds.entries()) {
      insert(w.sqlite, "events", {
        id: eventId,
        title: eventId,
        visibility_status: "public",
        allow_unslotted_posts: 1,
        end_time: 2_000_000_000,
        required_video_fields_json: null,
        created_at: 100,
        updated_at: 100,
      });
      const questionId = "question_" + String(index).padStart(3, "0");
      insert(w.sqlite, "event_custom_questions", {
        id: questionId,
        event_id: eventId,
        question_key: questionId,
        label: "Question " + index,
        description: null,
        type: "text",
        required: 0,
        options_json: null,
        placeholder: null,
        max_length: 1000,
        sort_order: 0,
        is_active: 1,
        visibility: "review",
        created_at: 100,
        updated_at: 100,
      });
    }

    const db = drizzle(w.d1);
    const readsBefore = w.d1.stats.reads;
    const receipt = await readSlotSubmissionVideoEventReceipt(
      db, { event_id: eventIds[0], video_id: null }, null, eventIds,
    );
    assert.equal(w.d1.stats.reads - readsBefore, 1);

    const candidate = decodeSlotSubmissionGeneralQuestions(receipt);
    const currentByEvent = await fetchActiveCustomQuestionsForEvents(db, eventIds);
    const current = [...currentByEvent.values()].flat();
    const signature = (question) => [
      question.id, question.event_id, question.question_key, question.label,
      question.type, question.required, question.options, question.max_length,
    ];
    assert.deepEqual(candidate.map(signature), current.map(signature));
    assert.deepEqual(candidate.map((question) => question.event_id), eventIds);
    assert.equal(w.d1.stats.reads - readsBefore, 3);
    assert.ok(w.d1.stats.maxBinds <= 100);
  } finally {
    w.sqlite.close();
  }
});

test("U03a SA-088: stage/general question policy changes fail the same audited batch", async () => {
    const {
      readSlotSubmissionVideoEventReceipt,
      buildSlotSubmissionQuestionPolicyAssertions,
    } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { mutateWithAudit } = await import("@flamenode/server-core/audit/mutate");
    const { sql } = await import("drizzle-orm");
    const cases = [
      { name: "unchanged stage/general policies", accept: true },
      {
        name: "general question label changes",
        mutate: (sqlite) => sqlite.prepare("UPDATE event_custom_questions SET label='Changed general' WHERE id='general_cas'").run(),
      },
      {
        name: "stage required flag changes",
        mutate: (sqlite) => sqlite.prepare("UPDATE event_custom_questions SET required=1 WHERE id='stage_cas'").run(),
      },
      {
        name: "stage question is added",
        mutate: (sqlite) => insert(sqlite, "event_custom_questions", {
          id: "stage_added", event_id: "ev_open", question_key: "stage_permission_2",
          label: "Added", type: "textarea", required: 0, sort_order: 1, is_active: 1,
          visibility: "review", created_at: 100, updated_at: 100,
        }),
      },
      {
        name: "general question is removed",
        mutate: (sqlite) => sqlite.prepare("DELETE FROM event_custom_questions WHERE id='general_cas'").run(),
      },
    ];
    for (const scenario of cases) {
      const w = seedWorld();
      try {
        insert(w.sqlite, "videos", {
          id: "v_policy", creator_x_user_id: "x_owner", submitted_by_user_id: "u_owner",
          creator_display_name: "Owner", title: "Before", visibility_status: "pending",
          created_at: 100, updated_at: 100,
        });
        insert(w.sqlite, "event_custom_questions", {
          id: "stage_cas", event_id: "ev_open", question_key: "stage_permission",
          label: "Stage", description: "desc", placeholder: "placeholder", type: "textarea",
          required: 0, sort_order: 0, is_active: 1, visibility: "review",
          created_at: 100, updated_at: 100,
        });
        insert(w.sqlite, "event_custom_questions", {
          id: "general_cas", event_id: "ev_open", question_key: "general",
          label: "General", type: "text", required: 0, max_length: 30,
          sort_order: 0, is_active: 1, visibility: "review", created_at: 100, updated_at: 100,
        });
        const db = drizzle(w.d1);
        const receipt = await readSlotSubmissionVideoEventReceipt(
          db, { event_id: "ev_open", video_id: "v_policy" }, null, ["ev_open"],
        );
        const assertions = buildSlotSubmissionQuestionPolicyAssertions(receipt);
        assert.equal(assertions.length, 2, scenario.name);
        if (scenario.mutate) scenario.mutate(w.sqlite);
        const before = snapshotDb(w.sqlite);
        const video = { ...w.sqlite.prepare("SELECT * FROM videos WHERE id='v_policy'").get() };
        const write = () => mutateWithAudit(db, {
          preMutationAssertions: assertions.map((condition) => db.run(condition)),
          mutationStatements: [db.run(sql`UPDATE videos SET title='After' WHERE id='v_policy'`)],
          expectedMutationChanges: [1],
          audits: [{
            table_name: "videos", target_id: "v_policy", operation: "UPDATE",
            before: video, after: { ...video, title: "After" }, actor_user_id: "u_owner",
            context: "video-save:submit-slot", retention_class: "normal", strict: true,
          }],
          callerQueryCount: 1,
        });
        if (scenario.accept) {
          const ids = await write();
          assert.equal(ids.length, 1, scenario.name);
          assert.equal(w.sqlite.prepare("SELECT title FROM videos WHERE id='v_policy'").get().title, "After", scenario.name);
          assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='v_policy' AND table_name='videos'").get().n, 1, scenario.name);
        } else {
          await assert.rejects(write, /malformed JSON/i, scenario.name);
          assert.deepEqual(snapshotDb(w.sqlite), before, scenario.name);
        }
        assert.equal(w.d1.stats.batches, 1, scenario.name);
        assert.ok(w.d1.stats.maxBinds <= 100, scenario.name);
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("U03a SA-088: incomplete or ambiguous receipt cannot build batch assertions", async () => {
    const { readSlotSubmissionReceipt, buildSlotSubmissionReceiptAssertions } = await import("@flamenode/server-core/video/requiredVideoFields");
    const w = seedWorld();
    try {
      for (let i = 0; i < 2; i++) insert(w.sqlite, "slots", {
        id: "invalid_cas_" + i, event_id: "ev_closed", reservation_group_id: "invalid_cas_group",
        reserved_by_user_id: "u_owner", x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner",
        display_name: "Owner", status: "reserved", updated_at: 100, version: 1,
      });
      const receipt = await readSlotSubmissionReceipt(drizzle(w.d1), "invalid_cas_0");
      const sibling = receipt.group.rows.find((row) => row.id !== receipt.anchor.id);
      const bad = [
        { ...receipt, group: { kind: "overflow" } },
        { ...receipt, group: { kind: "ready", rows: [] } },
        { ...receipt, group: { kind: "ready", rows: [receipt.anchor, receipt.anchor] } },
        { ...receipt, group: { kind: "ready", rows: [sibling] } },
        { ...receipt, anchor: { ...receipt.anchor, display_name: "different" } },
        { ...receipt, group: { kind: "ready", rows: [receipt.anchor, { ...sibling, event_id: "ev_open" }] } },
        { ...receipt, group: { kind: "ready", rows: [receipt.anchor, { ...sibling, extra: "unexpected" }] } },
        { ...receipt, group: { kind: "ready", rows: [receipt.anchor, { ...sibling, display_name: undefined }] } },
      ];
      for (const value of bad) assert.throws(() => buildSlotSubmissionReceiptAssertions(value), /slot_submission_receipt_invalid/);
      assert.equal(w.d1.stats.batches, 0);
    } finally {
      w.sqlite.close();
    }
  });

  test("U03a SA-088: receipt authorization and late group validation preserve CURRENT order", async () => {
    const { validateSlotSubmissionAnchor, validateSlotSubmissionGroup } = await import("../src/routes/videos/submit.ts");
    const { sortSlotsChronologically } = await import("../../../src/lib/utils/slotGroupingCore.ts");
    const actor = { authUserId: "u_owner", activeXId: "x_owner", approvedXIds: ["x_owner"] };
    const row = (index, override = {}) => ({
      id: "preflight_" + index, event_id: "ev_closed", reservation_group_id: "group_submit",
      reserved_by_user_id: "u_owner", x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner",
      display_name: "Owner", slot_label: null, start_time: 1000 + 100 * index, sort_order: index,
      status: "reserved", video_id: null, updated_at: 100, version: 1, ...override,
    });
    const receipt = (rows) => ({
      anchor: rows[0],
      group: rows.length > 20 ? { kind: "overflow" } : { kind: "ready", rows },
    });
    const hidden = "枠が見つかりません。";
    const stale = "投稿画面を開いた後にActive X IDが変更されました。最新の活動名義を確認してからもう一度投稿してください。";
    const inconsistent = "連続枠の予約者情報が不整合です。運営へ連絡してください。";
    const discontinuous = "連続していない枠をまとめて提出できません。";
    const good = receipt([row(0), row(1)]);
    const early = [
      [null, actor, "x_other", { ok: false, message: hidden }],
      [receipt([row(0, { reserved_by_user_id: "u_notos", x_user_id: "x_notos" })]), actor, "x_other", { ok: false, message: hidden }],
      [good, actor, "x_other", { ok: false, message: stale }],
      [good, { ...actor, approvedXIds: [] }, "x_owner", { ok: false, message: "承認済みのX IDを選択してください。" }],
      [good, actor, " @X_OWNER ", { ok: true, activeXId: "x_owner" }],
      [receipt([row(0, { reserved_by_user_id: "u_notos" })]), actor, "x_owner", { ok: true, activeXId: "x_owner" }],
      [receipt(Array.from({ length: 21 }, (_, i) => row(i))), actor, "x_other", { ok: false, message: stale }],
    ];
    for (const [r, a, snap, expected] of early) assert.deepEqual(validateSlotSubmissionAnchor(r, a, snap), expected);
    const cfg = { slot_part_gap_minutes: 15 };
    const late = [
      [good, null, "イベントが見つかりません。"],
      [receipt(Array.from({ length: 21 }, (_, i) => row(i))), cfg, "連続枠の件数が上限を超えています。"],
      [receipt([row(0), row(1, { reserved_x_id_snapshot: "x_notos", reserved_by_user_id: "u_notos" })]), cfg, "予約グループのX IDスナップショットが一致しません。"],
      [receipt([row(0), row(1, { reserved_by_user_id: "u_notos" })]), cfg, inconsistent],
      [receipt([row(0), row(1, { x_user_id: null })]), cfg, inconsistent],
      [receipt([row(0), row(1, { display_name: "Other" })]), cfg, inconsistent],
      [receipt([row(0), row(1, { status: "submitted", video_id: "v_other" })]), cfg, "予約中でない枠を含む連続枠は提出できません。"],
      [receipt([row(0), row(1, { video_id: "v_other" })]), cfg, "連続枠に別の作品が紐づいています。"],
      [receipt([row(0), row(1, { start_time: 1901 })]), cfg, discontinuous],
      [receipt([row(0, { start_time: 53999 }), row(1, { start_time: 54000 })]), cfg, discontinuous],
      [receipt([row(0, { start_time: null }), row(1, { start_time: null, sort_order: 2 })]), cfg, discontinuous],
      [receipt([row(0), row(1, { start_time: null })]), cfg, discontinuous],
      [receipt([row(0, { reservation_group_id: null, status: "submitted" })]), cfg, "予約中の枠だけ作品を提出できます。"],
      [receipt([row(0), row(1, { start_time: 1900 })]), cfg, null],
      [receipt(Array.from({ length: 20 }, (_, i) => row(i)).reverse()), cfg, null],
      [receipt([row(0, { start_time: null }), row(1, { start_time: null })]), cfg, null],
      [receipt([row(0, { reserved_by_user_id: "u_notos" }), row(1, { reserved_by_user_id: "u_notos" })]), cfg, null],
      [receipt([row(0, { x_user_id: null, reserved_x_id_snapshot: null }), row(1, { x_user_id: null, reserved_x_id_snapshot: null })]), cfg, null],
      [receipt([row(0, { reservation_group_id: "" })]), cfg, null],
      [receipt([row(0, { id: "z", start_time: 1000, sort_order: 0 }), row(1, { id: "ä", start_time: 1000, sort_order: 0 }), row(2, { id: "a", start_time: 1000, sort_order: 0 })]), cfg, null],
    ];
    for (const [r, e, message] of late) {
      const before = structuredClone(r);
      const actual = validateSlotSubmissionGroup(r, actor, e);
      if (message !== null) assert.deepEqual(actual, { ok: false, message });
      else {
        assert.equal(actual.ok, true);
        assert.deepEqual(actual.rows, sortSlotsChronologically(r.group.rows));
        assert.equal(actual.groupIdentity.targetXId, "x_owner");
        assert.equal(actual.groupIdentity.adoptNullRows, r.group.rows.some((x) => x.x_user_id === null));
      }
      assert.deepEqual(r, before);
    }
  });

  test("U03a SA-088: one video/event receipt preserves CURRENT independent read results", async () => {
    const { readSlotSubmissionVideoEventReceipt } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { checkYoutubeVideoDuplicate } = await import("@flamenode/server-core/video/youtubeDuplicate");
    const { videos, events } = await import("@flamenode/db/schema");
    const { eq } = await import("drizzle-orm");
    const w = seedWorld();
    try {
      w.sqlite.prepare("UPDATE events SET parts_json=?, slot_part_gap_minutes=?, required_video_fields_json=?, visibility_status='private', end_time=1 WHERE id='ev_closed'")
        .run('["A","B"]', 15, '["part","icon_url"]');
      const add = (id, youtube, status, icon = null) => insert(w.sqlite, "videos", {
        id, submitted_by_user_id: "u_owner", creator_x_user_id: "x_owner",
        creator_display_name: "Owner", title: "Existing " + id,
        visibility_status: status, creator_icon_url: icon, youtube_video_id: youtube,
        created_at: 100, updated_at: 100,
      });
      add("v_slot", "abcdefghijk", "public", "https://example.invalid/icon");
      add("v_voided", "voided_0001", "voided");
      add("v_private", "private0001", "private");
      add("v_no_youtube", null, "pending");
      const before = snapshotDb(w.sqlite);
      const db = drizzle(w.d1);
      for (const eventId of ["ev_closed", "ev_open", "missing", "' OR 1=1 --"]) {
        for (const videoId of [null, "", "v_slot", "v_no_youtube", "missing"]) {
          for (const youtubeId of [null, "abcdefghijk", "voided_0001", "private0001", "missing0001"]) {
            const video = videoId ? (await db.select().from(videos).where(eq(videos.id, videoId)).limit(1))[0] : null;
            const event = (await db.select({
              id: events.id, title: events.title, parts_json: events.parts_json,
              slot_part_gap_minutes: events.slot_part_gap_minutes,
              required_video_fields_json: events.required_video_fields_json,
            }).from(events).where(eq(events.id, eventId)).limit(1))[0] ?? null;
            const duplicate = youtubeId ? await checkYoutubeVideoDuplicate(db, youtubeId, video?.id) : false;
            const reads = w.d1.stats.reads;
            const actual = await readSlotSubmissionVideoEventReceipt(db, { event_id: eventId, video_id: videoId }, youtubeId);
            assert.equal(w.d1.stats.reads - reads, 1);
            assert.deepEqual({
              existing: actual.existing,
              event: actual.event,
              youtubeDuplicate: actual.youtubeDuplicate,
            }, {
              existing: videoId ? video ? { kind: "found", row: video } : { kind: "missing" } : { kind: "none" },
              event,
              youtubeDuplicate: duplicate,
            }, JSON.stringify([eventId, videoId, youtubeId]));
          }
        }
      }
      assert.ok(w.d1.stats.maxBinds <= 100);
      assert.equal(w.d1.stats.batches, 0);
      assert.deepEqual(snapshotDb(w.sqlite), before);
      assert.deepEqual(w.bucket.puts, []);
      assert.deepEqual(w.bucket.deletes, []);
    } finally {
      w.sqlite.close();
    }
  });

  test("U03a SA-088: canonical part and persisted icon drive the union of required fields", async () => {
    const { validateSlotSubmissionRequiredFields } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { unionRequiredVideoFields, firstMissingRequiredVideoField, missingRequiredVideoFieldMessage } = await import("@flamenode/domain/video");
    const cases = [
      { policy: ['["part"]'], values: { part: "" }, part: "Canonical", ok: true },
      { policy: ['["part"]'], values: { part: "Forged" }, part: null, message: "「部」は必須です。" },
      { policy: ['["icon_url"]'], values: { icon_mode: "keep" }, icon: "persisted", ok: true },
      { policy: ['["icon_url"]'], values: { icon_mode: "keep", icon_url: "client" }, message: "「アイコン」は必須です。" },
      { policy: ['["icon_url"]'], values: { icon_mode: "none", icon_url: "client" }, icon: "persisted", message: "「アイコン」は必須です。" },
      { policy: ['["icon_url"]'], values: { icon_mode: "upload" }, ok: true },
      { policy: ['["icon_url"]'], values: { icon_mode: "none" }, modes: ["keep", "none"], icon: "persisted", ok: true },
      { policy: ['["icon_url"]'], values: { icon_mode: "keep" }, modes: ["none", "keep"], icon: "persisted", message: "「アイコン」は必須です。" },
      { policy: ['["part"]','["music","icon_url"]'], values: {}, message: "「アイコン」は必須です。" },
      { policy: ['["part"]','["music"]'], values: {}, part: "A", message: "「使用楽曲」は必須です。" },
      { policy: ['["music"]','["music","part"]'], values: { music: "Song" }, part: "A", ok: true },
      { policy: ['["youtube_url"]'], values: { youtube_url: "" }, message: "「YouTube URL」は必須です。" },
      { policy: ['["other_social_links"]'], values: { other_social_links: "[]" }, message: "「その他のSNSリンク」は必須です。" },
      { policy: ['bad','{"music":true}',null], values: {}, ok: true },
      { policy: ['["unknown",5," part "]'], values: {}, part: "A", ok: true },
    ];
    for (const c of cases) {
      const form = new FormData();
      for (const mode of c.modes ?? []) form.append("icon_mode", mode);
      const oracleMissing = firstMissingRequiredVideoField(unionRequiredVideoFields(c.policy), {
        ...c.values, part: c.part ?? null, icon_mode: String(form.get("icon_mode") ?? c.values.icon_mode ?? ""),
        existing_icon_url: c.icon ?? null,
      });
      const oracle = oracleMissing ? { ok: false, message: missingRequiredVideoFieldMessage(oracleMissing) } : { ok: true };
      const actual = validateSlotSubmissionRequiredFields(c.policy, c.values, form, c.part ?? null, c.icon ?? null);
      assert.deepEqual(actual, oracle);
      assert.deepEqual(actual, c.ok ? { ok: true } : { ok: false, message: c.message });
    }
  });

  test("U03a SA-088: event link selection receipt preserves CURRENT caps and ordering", async () => {
    const { readSlotSubmissionEventSelection } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { resolveVideoEventSyncTargetIds } = await import("../../../src/lib/video/syncVideoEvents.ts");
    const scenarios = [
      { name: "new video", current: [], requested: [], expected: ["ev_closed"] },
      { name: "ordinary cannot add locked event", requested: ["ev_open"], expected: ["ev_closed"] },
      { name: "allow flag, not unslotted flag", requested: ["ev_open"], allow: ["ev_open"], expected: ["ev_closed","ev_open"] },
      { name: "retain existing locked link", current: ["ev_open"], requested: [], expected: ["ev_closed","ev_open"] },
      { name: "remove existing allowed link", current: ["ev_open"], requested: [], allow: ["ev_open"], expected: ["ev_closed"] },
      { name: "staff can link private event", requested: ["ev_open"], staff: [{ event: "ev_open", preset: "reviewer" }], expected: ["ev_closed","ev_open"] },
      { name: "public staff has no permission", requested: ["ev_open"], staff: [{ event: "ev_open", preset: "public_staff" }], expected: ["ev_closed"] },
      { name: "malformed custom preset", requested: ["ev_open"], staff: [{ event: "ev_open", preset: "custom", json: "{" }], expected: ["ev_closed"] },
      // SEC-930: inherited-only custom keys must not grant modification of
      // a locked event; existing locked links are retained. Mixed recognized
      // aliases and explicitly delegated keys keep CURRENT behavior.
      ...Object.getOwnPropertyNames(Object.prototype).flatMap((key) => [
        { name: "inherited-only cannot add " + key, requested: ["ev_open"], staff: [{ event: "ev_open", preset: "custom", json: JSON.stringify([key]) }], expected: ["ev_closed"] },
        { name: "inherited-only retains existing " + key, current: ["ev_open"], requested: [], staff: [{ event: "ev_open", preset: "custom", json: JSON.stringify([key]) }], expected: ["ev_closed","ev_open"] },
        { name: "valid legacy alias alongside " + key, requested: ["ev_open"], staff: [{ event: "ev_open", preset: "custom", json: JSON.stringify([key,"videos.title"]) }], expected: ["ev_closed","ev_open"] },
        { name: "explicit admin-only grant alongside " + key, requested: ["ev_open"], staff: [{ event: "ev_open", preset: "custom", json: JSON.stringify([key,"xid.link_requests"]) }], expected: ["ev_closed","ev_open"] },
      ]),
      { name: "unapproved other actor cannot link", requested: ["ev_open"], staff: [{ event: "ev_open", preset: "owner", x: "x_notos" }], expected: ["ev_closed"] },
      { name: "nonactive approved X staff", requested: ["ev_open"], staff: [{ event: "ev_open", preset: "manager", x: "x_canon" }], linkCanon: true, expected: ["ev_closed","ev_open"] },
      { name: "duplicate IDs dedupe", requested: ["ev_open","ev_open","ev_closed"], allow: ["ev_open"], expected: ["ev_closed","ev_open"] },
      { name: "unknown event not granted", requested: ["unknown"], expected: ["ev_closed"] },
      { name: "exact four universe", requested: ["ev_open","ev_2","ev_3"], allow: ["ev_open","ev_2","ev_3"], expected: ["ev_closed","ev_open","ev_2","ev_3"] },
      { name: "five universe rejected", requested: ["ev_open","ev_2","ev_3","ev_4"], error: "video_event_atomic_limit_exceeded" },
      { name: "existing five rejected for admin too", current: ["ev_closed","ev_open","ev_2","ev_3","ev_4"], admin: true, error: "video_event_existing_atomic_limit_exceeded" },
      { name: "admin retains anchor, may request unknown", current: ["ev_open"], requested: ["unknown","ev_3"], admin: true, expected: ["ev_closed","unknown","ev_3"] },
      { name: "admin target cap deferred to write plan", requested: ["ev_open","ev_2","ev_3","ev_4","ev_5"], admin: true, expected: ["ev_closed","ev_open","ev_2","ev_3","ev_4","ev_5"] },
    ];
    for (const scenario of scenarios) {
      const w = seedWorld();
      try {
        for (let i=2;i<=5;i++) insert(w.sqlite,"events",{id:"ev_"+i,title:"Extra "+i});
        w.sqlite.prepare("UPDATE events SET visibility_status='private',end_time=1,allow_unslotted_posts=1").run();
        w.sqlite.prepare("UPDATE events SET allow_user_video_event_links=0").run();
        for (const id of scenario.allow ?? []) w.sqlite.prepare("UPDATE events SET allow_user_video_event_links=1 WHERE id=?").run(id);
        if (scenario.linkCanon) insert(w.sqlite,"x_user_account_links",{auth_user_id:"u_owner",x_user_id:"x_canon",link_role:"manager"});
        for (const [i,s] of (scenario.staff??[]).entries()) insert(w.sqlite,"event_staff",{
          id:"staff_"+i,event_id:s.event,x_user_id:s.x??"x_owner",display_name:"Staff",permission_preset:s.preset,
          custom_permission_keys_json:s.json??null,
        });
        if ((scenario.current??[]).length) {
          insert(w.sqlite,"videos",{id:"v_link",submitted_by_user_id:"u_owner",creator_x_user_id:"x_owner",creator_display_name:"Owner",title:"Linked"});
          for (const id of scenario.current) insert(w.sqlite,"video_events",{video_id:"v_link",event_id:id});
        }
        const before = snapshotDb(w.sqlite);
        const db = drizzle(w.d1);
        const requested = scenario.requested ?? [];
        const role = scenario.admin ? "admin" : "user";
        const input = { videoId:"v_link", requested, anchorEventId:"ev_closed",isAdmin:!!scenario.admin,
          approvedXIds:scenario.linkCanon?["x_owner","x_canon"]:["x_owner"] };
        const current = () => resolveVideoEventSyncTargetIds(db,"v_link",{requested,alwaysInclude:["ev_closed"],user:{id:"u_owner",role}});
        const candidate = () => readSlotSubmissionEventSelection(db,input);
        if (scenario.error) {
          await assert.rejects(current, new RegExp(scenario.error), scenario.name);
          const reads = w.d1.stats.reads;
          await assert.rejects(candidate, new RegExp(scenario.error), scenario.name);
          assert.equal(w.d1.stats.reads-reads,1,scenario.name);
        } else {
          const oracle = await current();
          const reads = w.d1.stats.reads;
          const actual = await candidate();
          assert.deepEqual(actual.targetEventIds,oracle,scenario.name);
          assert.deepEqual(actual.targetEventIds,scenario.expected,scenario.name);
          assert.equal(w.d1.stats.reads-reads,1,scenario.name);
          assert.ok(actual.receipt.current.length<=4);
          assert.ok(actual.receipt.staffPolicies.length<=16);
        }
        assert.ok(w.d1.stats.maxBinds<=100,scenario.name);
        assert.equal(w.d1.stats.batches,0,scenario.name);
        assert.deepEqual(snapshotDb(w.sqlite),before,scenario.name);
        assert.deepEqual(w.bucket.puts,[]);
        assert.deepEqual(w.bucket.deletes,[]);
      } finally { w.sqlite.close(); }
    }
  });

  test("U03a SA-088: complete preflight receipt fuses slot, event selection and question policy into one D1 read", async () => {
    const {
      readSlotSubmissionCompleteReceipt,
      resolveSlotSubmissionCompleteReceipt,
      readSlotSubmissionReceipt,
      readSlotSubmissionEventSelection,
      readSlotSubmissionVideoEventReceipt,
    } = await import("@flamenode/server-core/video/requiredVideoFields");
    const w = seedWorld();
    try {
      w.sqlite.prepare("UPDATE events SET allow_user_video_event_links=1, parts_json=?, slot_part_gap_minutes=15 WHERE id='ev_closed'")
        .run(JSON.stringify(["Part 1"]));
      insert(w.sqlite, "event_custom_questions", {
        id: "q_stage_slot", event_id: "ev_closed", question_key: "stage_permission",
        label: "Stage permission", description: null, placeholder: null,
        type: "textarea", required: 1, is_active: 1, sort_order: 0,
        visibility: "review", updated_at: 100,
      });
      insert(w.sqlite, "videos", {
        id: "v_slot", submitted_by_user_id: "u_owner", creator_x_user_id: "x_owner",
        creator_display_name: "Owner", title: "Existing slot video",
        visibility_status: "pending", created_at: 100, updated_at: 100,
      });
      insert(w.sqlite, "videos", {
        id: "v_duplicate", submitted_by_user_id: "u_owner", creator_x_user_id: "x_owner",
        creator_display_name: "Owner", title: "Private duplicate",
        youtube_video_id: "dQw4w9WgXcQ", visibility_status: "private",
        created_at: 100, updated_at: 100,
      });
      w.sqlite.prepare("UPDATE events SET allow_user_video_event_links=1 WHERE id='ev_open'").run();
      // CURRENT sorts retained event links using JavaScript UTF-16 order,
      // which differs from SQLite BINARY for supplementary vs BMP IDs.
      for (const id of ["ev_\u{10000}", "ev_\uE000"]) {
        insert(w.sqlite, "events", {
          id, title: "Locked legacy event", visibility_status: "public",
          allow_unslotted_posts: 0, allow_user_video_event_links: 0,
          created_at: 100, updated_at: 100,
        });
        insert(w.sqlite, "video_events", { video_id: "v_slot", event_id: id });
      }
      insert(w.sqlite, "slots", {
        id: "slot_submit", event_id: "ev_closed", reservation_group_id: "group_submit",
        reserved_by_user_id: "u_owner", x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner",
        display_name: "Owner", status: "reserved", video_id: "v_slot",
        start_time: 1000, sort_order: 1, updated_at: 100, version: 1,
      });
      insert(w.sqlite, "slots", {
        id: "slot_sibling", event_id: "ev_closed", reservation_group_id: "group_submit",
        reserved_by_user_id: "u_owner", x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner",
        display_name: "Owner", status: "reserved", video_id: "v_slot",
        start_time: 1100, sort_order: 2, updated_at: 100, version: 1,
      });

      const db = drizzle(w.d1);
      const input = {
        slotId: "slot_submit", videoId: "v_slot", requestedEventIds: ["ev_open"],
        isAdmin: false, approvedXIds: ["x_owner"], submittedYoutubeId: "dQw4w9WgXcQ",
      };
      const before = snapshotDb(w.sqlite);
      const reads = w.d1.stats.reads;
      const combined = await readSlotSubmissionCompleteReceipt(db, input);
      assert.ok(combined);
      assert.equal(w.d1.stats.reads - reads, 1, "all SA-088 preflight projections use one D1 read");
      assert.ok(w.d1.stats.maxBinds <= 100);
      assert.equal(w.d1.stats.batches, 0);
      assert.equal(combined.video.youtubeDuplicate, true);

      const resolved = resolveSlotSubmissionCompleteReceipt(combined, {
        requestedEventIds: input.requestedEventIds, isAdmin: input.isAdmin,
      });
      const slot = await readSlotSubmissionReceipt(db, input.slotId);
      const selection = await readSlotSubmissionEventSelection(db, {
        videoId: input.videoId, requested: input.requestedEventIds,
        anchorEventId: slot.anchor.event_id, isAdmin: input.isAdmin, approvedXIds: input.approvedXIds,
      });
      const videoEvent = await readSlotSubmissionVideoEventReceipt(db, {
        event_id: slot.anchor.event_id, video_id: slot.anchor.video_id,
      }, input.submittedYoutubeId, selection.targetEventIds);

      assert.deepEqual(combined.slot.anchor, slot.anchor);
      assert.deepEqual(combined.slot.group.kind, slot.group.kind);
      assert.deepEqual(
        combined.slot.group.kind === "ready" ? [...combined.slot.group.rows].sort((a,b) => a.id.localeCompare(b.id)) : [],
        slot.group.kind === "ready" ? [...slot.group.rows].sort((a,b) => a.id.localeCompare(b.id)) : [],
      );
      assert.equal(combined.slot.partResolution.kind, slot.partResolution.kind);
      assert.deepEqual(
        [...combined.slot.partResolution.rows].sort((a,b) => a.id.localeCompare(b.id)),
        [...slot.partResolution.rows].sort((a,b) => a.id.localeCompare(b.id)),
      );
      assert.equal(combined.slot.partSnapshotJson, slot.partSnapshotJson);
      assert.deepEqual(combined.eventSelection, selection.receipt);
      assert.deepEqual(resolved.targetEventIds, selection.targetEventIds);
      assert.deepEqual(resolved.videoEvent, videoEvent);

      // SQLite JSON1 can represent REAL Infinity as an overflowing JSON
      // number. Preserve strict decoder semantics across the fused receipt's
      // intermediate serialization, including nullable fields.
      const infinities = JSON.parse(w.sqlite.prepare(
        "SELECT json_array(1e999,-1e999) AS value").get().value);
      assert.deepEqual(infinities, [Infinity, -Infinity]);
      const resolve = receipt => resolveSlotSubmissionCompleteReceipt(receipt, {
        requestedEventIds: input.requestedEventIds, isAdmin: input.isAdmin,
      });
      for (const value of infinities) {
        const badEvent = structuredClone(combined);
        badEvent.video.eventRows.find(tuple => tuple[0] === "ev_closed")[3] = value;
        assert.throws(() => resolve(badEvent), /slot_submission_event_policy_projection_invalid/);
        const badGeneral = structuredClone(combined);
        badGeneral.video.generalQuestionRows.push(["q-overflow-fixture", "ev_closed",
          "general_fixture", "General", "text", 0, null, value, 0, "review", 100]);
        assert.throws(() => resolve(badGeneral), /video_custom_question_projection_invalid/);
        const badStage = structuredClone(combined);
        badStage.video.stageQuestionRows.push(["q-stage-overflow-fixture", "ev_closed",
          "stage_permission_fixture", "Stage", value, null, 0, 1, 0, 100]);
        assert.throws(() => resolve(badStage), /slot_submission_stage_question_projection_invalid/);
      }
      const duplicate = structuredClone(combined);
      duplicate.video.eventRows.push([...duplicate.video.eventRows.find(tuple => tuple[0] === "ev_closed")]);
      assert.throws(() => resolve(duplicate), /slot_submission_event_policy_projection_invalid/);
      const ignored = structuredClone(combined);
      ignored.video.eventRows.push(["ev_never_selected", "Ignored", null, Infinity, null],
        ["ev_never_selected", "Duplicate ignored", null, -Infinity, null]);
      ignored.video.generalQuestionRows.push(["q-ignored", "ev_never_selected",
        "general", "Ignored", "text", 0, null, Infinity, 0, "review", 100]);
      ignored.video.stageQuestionRows.push(["q-stage-ignored", "ev_never_selected",
        "stage_permission", "Ignored", -Infinity, null, 0, 1, 0, 100]);
      assert.deepEqual(resolve(ignored), resolved, "unselected malformed tuples stay opaque");
      const nullable = structuredClone(combined);
      nullable.video.eventRows.find(tuple => tuple[0] === "ev_closed")[3] = null;
      nullable.video.generalQuestionRows.push(["q-nullable-fixture", "ev_closed",
        "general_fixture", "General", "text", 0, null, null, 0, "review", 100]);
      nullable.video.stageQuestionRows.push(["q-stage-nullable-fixture", "ev_closed",
        "stage_permission_fixture", "Stage", null, null, 0, 1, 0, 100]);
      const nullableResolved = resolve(nullable);
      assert.equal(nullableResolved.videoEvent.event.slot_part_gap_minutes, null);
      assert.ok(JSON.parse(nullableResolved.videoEvent.generalQuestionPolicyJson)
        .some(tuple => tuple[0] === "q-nullable-fixture" && tuple[7] === null));
      assert.ok(nullableResolved.videoEvent.stageQuestions
        .some(row => row.id === "q-stage-nullable-fixture" && row.description === null));

      // Empty YouTube input is CURRENT's null/no-probe case.
      const emptyYoutube = await readSlotSubmissionCompleteReceipt(db, {
        ...input, submittedYoutubeId: "",
      });
      assert.ok(emptyYoutube);
      assert.equal(emptyYoutube.video.youtubeDuplicate, false);
      const emptyYoutubeResolved = resolveSlotSubmissionCompleteReceipt(emptyYoutube, {
        requestedEventIds: input.requestedEventIds, isAdmin: input.isAdmin,
      });
      const emptyYoutubeOracle = await readSlotSubmissionVideoEventReceipt(db, {
        event_id: slot.anchor.event_id, video_id: slot.anchor.video_id,
      }, "", selection.targetEventIds);
      assert.deepEqual(emptyYoutubeResolved.videoEvent, emptyYoutubeOracle);

      // Missing anchor is a one-read null result, not a malformed partial receipt.
      const missingReads = w.d1.stats.reads;
      assert.equal(await readSlotSubmissionCompleteReceipt(db, {
        ...input, slotId: "slot_missing",
      }), null);
      assert.equal(w.d1.stats.reads - missingReads, 1);
      assert.deepEqual(snapshotDb(w.sqlite), before);

      // The group receipt preserves CURRENT's max+1 overflow sentinel.
      const { MAX_SLOTS_PER_VIDEO } = await import("@flamenode/domain/slots/limits");
      for (let index = 2; index <= MAX_SLOTS_PER_VIDEO; index++) {
        insert(w.sqlite, "slots", {
          id: "slot_overflow_" + index, event_id: "ev_closed",
          reservation_group_id: "group_submit", reserved_by_user_id: "u_owner",
          x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner",
          display_name: "Owner", status: "reserved", video_id: "v_slot",
          start_time: 1000 + index * 100, sort_order: index + 1,
          updated_at: 100, version: 1,
        });
      }
      const overflowBefore = snapshotDb(w.sqlite);
      const overflowReads = w.d1.stats.reads;
      const overflow = await readSlotSubmissionCompleteReceipt(db, input);
      assert.ok(overflow);
      assert.equal(overflow.slot.group.kind, "overflow");
      assert.equal(w.d1.stats.reads - overflowReads, 1);
      assert.deepEqual(snapshotDb(w.sqlite), overflowBefore);

      // An unselected event with malformed config must not preempt CURRENT's
      // selection result or be parsed as if it were part of the target receipt.
      w.sqlite.prepare("DELETE FROM video_events WHERE video_id='v_slot'").run();
      insert(w.sqlite, "events", {
        id: "ev_unselected", title: "Unselected malformed event",
        visibility_status: "private", allow_unslotted_posts: 0,
        allow_user_video_event_links: 0, created_at: 100, updated_at: 100,
      });
      w.sqlite.prepare("UPDATE events SET slot_part_gap_minutes='invalid' WHERE id='ev_unselected'").run();
      const unselectedInput = { ...input, requestedEventIds: ["ev_unselected"], submittedYoutubeId: null };
      const unselectedBefore = snapshotDb(w.sqlite);
      const unselected = await readSlotSubmissionCompleteReceipt(db, unselectedInput);
      assert.ok(unselected);
      const unselectedResolved = resolveSlotSubmissionCompleteReceipt(unselected, {
        requestedEventIds: unselectedInput.requestedEventIds, isAdmin: false,
      });
      const unselectedSelection = await readSlotSubmissionEventSelection(db, {
        videoId: input.videoId, requested: unselectedInput.requestedEventIds,
        anchorEventId: slot.anchor.event_id, isAdmin: false, approvedXIds: input.approvedXIds,
      });
      const unselectedVideoOracle = await readSlotSubmissionVideoEventReceipt(db, {
        event_id: slot.anchor.event_id, video_id: slot.anchor.video_id,
      }, null, unselectedSelection.targetEventIds);
      assert.deepEqual(unselectedResolved.targetEventIds, unselectedSelection.targetEventIds);
      assert.deepEqual(unselectedResolved.videoEvent, unselectedVideoOracle);
      assert.deepEqual(snapshotDb(w.sqlite), unselectedBefore);
      assert.deepEqual(w.bucket.puts, []);
      assert.deepEqual(w.bucket.deletes, []);
    } finally {
      w.sqlite.close();
    }
  });

  test("U03a SA-088: complete receipt assertions fence video and active-X snapshots before DML", async () => {
    const {
      readSlotSubmissionCompleteReceipt,
      resolveSlotSubmissionCompleteReceipt,
      buildSlotSubmissionCompleteAssertions,
    } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { mutateWithAudit } = await import("@flamenode/server-core/audit/mutate");
    const { sql } = await import("drizzle-orm");
    const w = seedWorld();
    try {
      insert(w.sqlite, "videos", {
        id: "v_slot", submitted_by_user_id: "u_owner", creator_x_user_id: "x_owner",
        creator_display_name: "Owner", title: "Before",
        visibility_status: "pending", created_at: 100, updated_at: 100,
      });
      insert(w.sqlite, "videos", {
        id: "v_duplicate", submitted_by_user_id: "u_owner", creator_x_user_id: "x_owner",
        creator_display_name: "Owner", title: "Private duplicate",
        youtube_video_id: "dQw4w9WgXcQ", visibility_status: "private",
        created_at: 100, updated_at: 100,
      });
      insert(w.sqlite, "slots", {
        id: "slot_submit", event_id: "ev_closed", reservation_group_id: null,
        reserved_by_user_id: "u_owner", x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner",
        display_name: "Owner", status: "reserved", video_id: "v_slot",
        start_time: 1000, sort_order: 1, updated_at: 100, version: 1,
      });
      const db = drizzle(w.d1);
      const readInput = {
        slotId: "slot_submit", videoId: "v_slot", requestedEventIds: [],
        isAdmin: false, approvedXIds: ["x_owner"], submittedYoutubeId: null,
      };
      const assertionInput = {
        actorUserId: "u_owner", videoId: "v_slot", requested: [],
        anchorEventId: "ev_closed", isAdmin: false, approvedXIds: ["x_owner"],
        trustedActiveXId: "x_owner",
      };
      const readAndPlan = async (submittedYoutubeId = null) => {
        const reads = w.d1.stats.reads;
        const receipt = await readSlotSubmissionCompleteReceipt(db, {
          ...readInput, submittedYoutubeId,
        });
        assert.ok(receipt);
        assert.equal(w.d1.stats.reads - reads, 1, "complete receipt is still one D1 read");
        const resolved = resolveSlotSubmissionCompleteReceipt(receipt, {
          requestedEventIds: readInput.requestedEventIds, isAdmin: false,
        });
        const assertions = buildSlotSubmissionCompleteAssertions(assertionInput, receipt, resolved);
        return { receipt, resolved, assertions };
      };
      const duplicate = await readSlotSubmissionCompleteReceipt(db, {
        ...readInput, submittedYoutubeId: "dQw4w9WgXcQ",
      });
      assert.ok(duplicate);
      assert.equal(duplicate.video.youtubeDuplicate, true);
      const duplicateResolved = resolveSlotSubmissionCompleteReceipt(duplicate, {
        requestedEventIds: readInput.requestedEventIds, isAdmin: false,
      });
      assert.throws(
        () => buildSlotSubmissionCompleteAssertions(assertionInput, duplicate, duplicateResolved),
        /slot_submission_duplicate_youtube_preflight/,
      );

      const execute = (assertions, before, nextTitle) => mutateWithAudit(db, {
        preMutationAssertions: assertions.map((condition) => db.run(condition)),
        mutationStatements: [db.run(sql`UPDATE videos SET title=${nextTitle} WHERE id='v_slot'`)],
        expectedMutationChanges: [1],
        audits: [{
          table_name: "videos", target_id: "v_slot", operation: "UPDATE",
          before, after: { ...before, title: nextTitle }, actor_user_id: "u_owner",
          context: "video-save:submit-slot", retention_class: "normal", strict: true,
        }],
        callerQueryCount: 1,
      });

      const first = await readAndPlan();
      assert.equal(first.receipt.video.existing.kind, "found");
      const firstIds = await execute(first.assertions, first.receipt.video.existing.row, "After");
      assert.equal(firstIds.length, 1);
      assert.equal(w.sqlite.prepare("SELECT title FROM videos WHERE id='v_slot'").get().title, "After");
      assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='v_slot' AND table_name='videos'").get().n, 1);

      // A concurrent video edit invalidates the complete snapshot and prevents
      // the later audited UPDATE from overwriting that concurrent value.
      const staleVideo = await readAndPlan();
      w.sqlite.prepare("UPDATE videos SET title='Concurrent' WHERE id='v_slot'").run();
      const beforeStaleVideo = snapshotDb(w.sqlite);
      await assert.rejects(
        () => execute(staleVideo.assertions, staleVideo.receipt.video.existing.row, "Ignored"),
        /malformed JSON/i,
      );
      assert.deepEqual(snapshotDb(w.sqlite), beforeStaleVideo);
      assert.equal(w.sqlite.prepare("SELECT title FROM videos WHERE id='v_slot'").get().title, "Concurrent");
      assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='v_slot' AND table_name='videos'").get().n, 1);

      // Ordinary SQLite JSON rounds adjacent REAL values; raw score and SQL-origin
      // token must both stay bound to the actual preflight snapshot.
      const scoreUpdate = w.sqlite.prepare("UPDATE videos SET score=? WHERE id='v_slot'");
      for (const [beforeScore, afterScore] of [[1, 1 + Number.EPSILON], [1e100, 1.0000000000000002e100], [0.1, 0.10000000000000002], [5e-324, 1e-323]]) {
        scoreUpdate.run(beforeScore);
        const staleScore = await readAndPlan();
        assert.equal(staleScore.receipt.video.existing.kind, "found");
        assert.equal(staleScore.receipt.video.existing.row.score, beforeScore);
        scoreUpdate.run(afterScore);
        const beforeStaleScore = snapshotDb(w.sqlite);
        await assert.rejects(
          () => execute(staleScore.assertions, staleScore.receipt.video.existing.row, "Ignored score"),
          /malformed JSON/i,
        );
        assert.deepEqual(snapshotDb(w.sqlite), beforeStaleScore);
      }
      scoreUpdate.run(0);

      const creditUpdate = w.sqlite.prepare("UPDATE videos SET credit=? WHERE id='v_slot'");
      for (const [beforeCredit, afterCredit] of [[null, ""], ["a\u0000x", "a\u0000y"]]) {
        creditUpdate.run(beforeCredit);
        const staleCredit = await readAndPlan();
        assert.equal(staleCredit.receipt.video.existing.kind, "found");
        assert.equal(staleCredit.receipt.video.existing.row.credit, beforeCredit);
        creditUpdate.run(afterCredit);
        const beforeStaleCredit = snapshotDb(w.sqlite);
        await assert.rejects(
          () => execute(staleCredit.assertions, staleCredit.receipt.video.existing.row, "Ignored credit"),
          /malformed JSON/i,
        );
        assert.deepEqual(snapshotDb(w.sqlite), beforeStaleCredit);
      }
      creditUpdate.run(null);

      // A business/audit row that JS cannot represent exactly is not a usable
      // receipt. No mutation is attempted for these legacy storage controls.
      w.sqlite.exec("UPDATE videos SET score_updated_at=9007199254740993 WHERE id='v_slot'");
      await assert.rejects(() => readAndPlan(), /slot_submission_existing_video_receipt_invalid/);
      w.sqlite.exec("UPDATE videos SET score_updated_at=NULL, credit=CAST(x'80' AS TEXT) WHERE id='v_slot'");
      await assert.rejects(() => readAndPlan(), /slot_submission_existing_video_receipt_invalid/);
      w.sqlite.exec("UPDATE videos SET credit=x'00' WHERE id='v_slot'");
      await assert.rejects(() => readAndPlan(), /slot_submission_existing_video_receipt_invalid/);
      creditUpdate.run(null);

      // The SQL-origin freshness token is bounded before hex/JSON creation.
      // Size from an empty credit to exercise the exact last admitted value
      // and the next byte-pair, without depending on fixed fixture overhead.
      creditUpdate.run("");
      const emptyCredit = await readAndPlan();
      const cap = 64 * 1024;
      const baseTokenBytes = Buffer.byteLength(emptyCredit.receipt.video.existingFreshness.json, "utf8");
      const maxAscii = Math.floor((cap - baseTokenBytes) / 2);
      assert.ok(maxAscii > 0);
      creditUpdate.run("x".repeat(maxAscii));
      const boundary = await readAndPlan();
      const boundaryBytes = Buffer.byteLength(boundary.receipt.video.existingFreshness.json, "utf8");
      assert.ok(boundaryBytes <= cap && boundaryBytes + 2 > cap);
      const beforeOversizedReads = w.d1.stats.reads;
      const beforeOversizedBatches = w.d1.stats.batches;
      creditUpdate.run("x".repeat(maxAscii + 1));
      await assert.rejects(() => readAndPlan(), /slot_submission_existing_video_receipt_too_large/);
      creditUpdate.run("日".repeat(11000));
      await assert.rejects(() => readAndPlan(), /slot_submission_existing_video_receipt_too_large/);
      const introUpdate = w.sqlite.prepare("UPDATE videos SET intro_comment=? WHERE id='v_slot'");
      const previousIntro = w.sqlite.prepare("SELECT intro_comment FROM videos WHERE id='v_slot'").get().intro_comment;
      creditUpdate.run("日".repeat(6000));
      introUpdate.run("日".repeat(6000));
      await assert.rejects(() => readAndPlan(), /slot_submission_existing_video_receipt_too_large/);
      assert.equal(w.d1.stats.reads - beforeOversizedReads, 3);
      assert.equal(w.d1.stats.batches, beforeOversizedBatches);
      introUpdate.run(previousIntro);
      creditUpdate.run(null);

      // The same SQL guard prevents a stale before-image from matching a
      // concurrently enlarged row. The audited batch must roll back.
      const staleWide = await readAndPlan();
      creditUpdate.run("x".repeat(60000));
      const beforeStaleWide = snapshotDb(w.sqlite);
      await assert.rejects(
        () => execute(staleWide.assertions, staleWide.receipt.video.existing.row, "Ignored oversized"),
        /malformed JSON/i,
      );
      assert.deepEqual(snapshotDb(w.sqlite), beforeStaleWide);
      creditUpdate.run(null);

      // A corrupted/oversized receipt from the caller cannot reach JSON.parse.
      const invalidToken = await readAndPlan();
      invalidToken.receipt.video.existingFreshness.json = " ".repeat(cap + 1);
      assert.throws(() => buildSlotSubmissionCompleteAssertions(assertionInput, invalidToken.receipt, invalidToken.resolved),
        /slot_submission_existing_video_receipt_invalid/);

      // An accidentally mutated decoded row is also rejected before DML.
      const mismatched = await readAndPlan();
      mismatched.receipt.video.existing.row.title = "not the SQL before-image";
      assert.throws(() => buildSlotSubmissionCompleteAssertions(assertionInput, mismatched.receipt, mismatched.resolved),
        /slot_submission_existing_video_receipt_invalid/);

      // A concurrent active-X switch invalidates the authenticated identity
      // receipt even when the approved-X set itself has not changed.
      const staleActiveX = await readAndPlan();
      w.sqlite.prepare("UPDATE user SET active_x_user_id=NULL WHERE id='u_owner'").run();
      const beforeStaleActiveX = snapshotDb(w.sqlite);
      await assert.rejects(
        () => execute(staleActiveX.assertions, staleActiveX.receipt.video.existing.row, "Ignored active X"),
        /malformed JSON/i,
      );
      assert.deepEqual(snapshotDb(w.sqlite), beforeStaleActiveX);
      assert.equal(w.sqlite.prepare("SELECT title FROM videos WHERE id='v_slot'").get().title, "Concurrent");
      assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='v_slot' AND table_name='videos'").get().n, 1);
      assert.equal(w.d1.stats.batches, 10);
      assert.ok(w.d1.stats.maxBinds <= 100);
    } finally {
      w.sqlite.close();
    }
  });

  test("U03a SA-088: event-selection receipt CAS rechecks links, policies and identity in one batch", async () => {
    const {
      readSlotSubmissionEventSelection,
      buildSlotSubmissionEventSelectionAssertions,
    } = await import("@flamenode/server-core/video/requiredVideoFields");
    const { mutateWithAudit } = await import("@flamenode/server-core/audit/mutate");
    const { sql } = await import("drizzle-orm");
    const cases = [
      { name: "unchanged non-admin receipt", isAdmin: false, accept: true },
      { name: "unchanged Unicode event and staff receipt", isAdmin: false, unicodeEvents: true, accept: true },
      { name: "unchanged Unicode admin receipt", isAdmin: true, initialRole: "admin", unicodeEvents: true, accept: true },
      {
        name: "Unicode event policy changes after receipt",
        isAdmin: false, unicodeEvents: true,
        mutate: (sqlite) => sqlite.prepare("UPDATE events SET allow_user_video_event_links=0 WHERE id=?").run("ev_\u{10000}"),
      },
      {
        name: "existing video-event link changes",
        isAdmin: false,
        mutate: (sqlite) => insert(sqlite, "video_events", { video_id: "v_link", event_id: "ev_open" }),
      },
      {
        name: "event allow policy changes",
        isAdmin: false,
        mutate: (sqlite) => sqlite.prepare("UPDATE events SET allow_user_video_event_links=1 WHERE id='ev_open'").run(),
      },
      {
        name: "approved-X staff policy changes",
        isAdmin: false,
        mutate: (sqlite) => sqlite.prepare("UPDATE event_staff SET permission_preset='public_staff' WHERE id='staff_link'").run(),
      },
      {
        name: "actor approved-X membership changes",
        isAdmin: false,
        mutate: (sqlite) => insert(sqlite, "x_user_account_links", {
          auth_user_id: "u_owner", x_user_id: "x_canon", link_role: "manager",
        }),
      },
      {
        name: "actor role changes from user to admin",
        isAdmin: false,
        mutate: (sqlite) => sqlite.prepare("UPDATE user SET role='admin' WHERE id='u_owner'").run(),
      },
      {
        name: "admin role is revoked",
        isAdmin: true,
        initialRole: "admin",
        mutate: (sqlite) => sqlite.prepare("UPDATE user SET role='user' WHERE id='u_owner'").run(),
      },
    ];
    for (const scenario of cases) {
      const w = seedWorld();
      try {
        if (scenario.initialRole) {
          w.sqlite.prepare("UPDATE user SET role=? WHERE id='u_owner'").run(scenario.initialRole);
        }
        insert(w.sqlite, "videos", {
          id: "v_link", submitted_by_user_id: "u_owner", creator_x_user_id: "x_owner",
          creator_display_name: "Owner", title: "Before", visibility_status: "pending",
          created_at: 100, updated_at: 100,
        });
        insert(w.sqlite, "event_staff", {
          id: "staff_link", event_id: "ev_open", x_user_id: "x_owner",
          display_name: "Staff", permission_preset: "reviewer",
          custom_permission_keys_json: null, created_at: 100, updated_at: 100,
        });
        if (scenario.unicodeEvents) {
          // JS UTF-16 sorts the supplementary character before U+E000;
          // SQLite BINARY orders these UTF-8 IDs the other way around.
          for (const id of ["ev_\u{10000}", "ev_\uE000"]) {
            insert(w.sqlite, "events", {
              id, title: "Legacy event", visibility_status: "public",
              allow_unslotted_posts: 0, allow_user_video_event_links: 1,
              created_at: 100, updated_at: 100,
            });
            insert(w.sqlite, "video_events", { video_id: "v_link", event_id: id });
            insert(w.sqlite, "event_staff", {
              id: "staff_" + id, event_id: id, x_user_id: "x_owner",
              display_name: "Staff", permission_preset: "reviewer",
              custom_permission_keys_json: null, created_at: 100, updated_at: 100,
            });
          }
        }
        const db = drizzle(w.d1);
        const input = {
          videoId: "v_link", requested: ["ev_open"], anchorEventId: "ev_closed",
          isAdmin: scenario.isAdmin, approvedXIds: ["x_owner"],
        };
        const { receipt } = await readSlotSubmissionEventSelection(db, input);
        const assertions = buildSlotSubmissionEventSelectionAssertions({
          ...input, actorUserId: "u_owner",
        }, receipt);
        assert.equal(assertions.length, 1, scenario.name);
        if (scenario.mutate) scenario.mutate(w.sqlite);
        const before = snapshotDb(w.sqlite);
        const video = { ...w.sqlite.prepare("SELECT * FROM videos WHERE id='v_link'").get() };
        const write = () => mutateWithAudit(db, {
          preMutationAssertions: assertions.map((condition) => db.run(condition)),
          mutationStatements: [db.run(sql`UPDATE videos SET title='After' WHERE id='v_link'`)],
          expectedMutationChanges: [1],
          audits: [{
            table_name: "videos", target_id: "v_link", operation: "UPDATE",
            before: video, after: { ...video, title: "After" }, actor_user_id: "u_owner",
            context: "video-save:submit-slot", retention_class: "normal", strict: true,
          }],
          callerQueryCount: 1,
        });
        if (scenario.accept) {
          const ids = await write();
          assert.equal(ids.length, 1, scenario.name);
          assert.equal(w.sqlite.prepare("SELECT title FROM videos WHERE id='v_link'").get().title, "After", scenario.name);
          assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='v_link' AND table_name='videos'").get().n, 1, scenario.name);
        } else {
          await assert.rejects(write, /malformed JSON/i, scenario.name);
          assert.deepEqual(snapshotDb(w.sqlite), before, scenario.name);
          assert.equal(w.sqlite.prepare("SELECT title FROM videos WHERE id='v_link'").get().title, "Before", scenario.name);
          assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE target_id='v_link' AND table_name='videos'").get().n, 0, scenario.name);
        }
        assert.equal(w.d1.stats.batches, 1, scenario.name);
        assert.ok(w.d1.stats.maxBinds <= 100, scenario.name);
      } finally {
        w.sqlite.close();
      }
    }
  });

  test("U03a SA-088: CURRENT reservation group denial order and absolute cap, no writes (including preflight)", async () => {
    const { submitSlotVideo } = await import("../../../src/lib/actions/video/submitSlotVideo.ts");
    const inconsistent = "連続枠の予約者情報が不整合です。運営へ連絡してください。";
    const cases = [
      { name: "21 rows rejected before identity checks", count: 21,
        sibling: { reserved_x_id_snapshot: "x_notos" },
        message: "連続枠の件数が上限を超えています。" },
      { name: "snapshot mismatch precedes mixed owner",
        sibling: { reserved_x_id_snapshot: "x_notos", reserved_by_user_id: "u_notos" },
        message: "予約グループのX IDスナップショットが一致しません。" },
      { name: "mixed owner", sibling: { reserved_by_user_id: "u_notos" }, message: inconsistent },
      { name: "mixed X", sibling: { x_user_id: "x_notos" }, message: inconsistent },
      { name: "mixed assigned and unassigned X", sibling: { x_user_id: null }, message: inconsistent },
      { name: "mixed display names", sibling: { display_name: "Other" }, message: inconsistent },
      { name: "status precedes mismatched video",
        sibling: { status: "submitted", video_id: "v_group_other" },
        message: "予約中でない枠を含む連続枠は提出できません。" },
      { name: "different video on still-reserved sibling",
        sibling: { video_id: "v_group_other" },
        message: "連続枠に別の作品が紐づいています。" },
      { name: "gap exceeds configured part boundary", sibling: { start_time: 1901 },
        message: "連続していない枠をまとめて提出できません。" },
      // A missing upload stops after reservation authorization and contiguity, before any mutation.
      // Reaching that error proves valid legacy group shapes are not rejected earlier.
      { name: "same X on a different Discord account reaches icon validation",
        anchor: { reserved_by_user_id: "u_notos" }, sibling: { reserved_by_user_id: "u_notos" },
        form: { icon_mode: "upload" }, message: "画像ファイルが必要です。" },
      { name: "20 slots grandfathered despite current event max of one",
        count: 20, form: { icon_mode: "upload" }, message: "画像ファイルが必要です。" },
      { name: "exact 900 second part gap reaches icon validation",
        sibling: { start_time: 1900 }, form: { icon_mode: "upload" },
        message: "画像ファイルが必要です。" },
      { name: "JST midnight breaks continuity even with a one-second gap",
        anchor: { start_time: 53999 }, sibling: { start_time: 54000 },
        message: "連続していない枠をまとめて提出できません。" },
      { name: "untimed consecutive sort orders reach icon validation",
        anchor: { start_time: null }, sibling: { start_time: null },
        form: { icon_mode: "upload" }, message: "画像ファイルが必要です。" },
      { name: "untimed nonconsecutive sort orders break continuity",
        anchor: { start_time: null }, sibling: { start_time: null, sort_order: 3 },
        message: "連続していない枠をまとめて提出できません。" },
      { name: "timed and untimed slots cannot share a submission",
        sibling: { start_time: null }, message: "連続していない枠をまとめて提出できません。" },
      // The same late group denial is deliberately present in each preflight fixture.
      // These cases lock CURRENT ordering without adding a new deadline or receipt policy.
      // 0044/0045 normalize legacy archived rows to private (or voided for duplicates).
      // The migrated schema rejects archived inserts; private is still a non-voided duplicate.
      { name: "private duplicate precedes invalid member JSON and group denial",
        duplicateStatus: "private", youtubeUrl: "https://youtu.be/dQw4w9WgXcQ",
        form: { is_collab: "true", members_json: "not-json" },
        sibling: { reserved_by_user_id: "u_notos" },
        message: "このYouTube動画は既に登録されています。" },
      { name: "voided duplicate does not mask invalid member JSON",
        duplicateStatus: "voided", youtubeUrl: "https://youtu.be/dQw4w9WgXcQ",
        form: { is_collab: "true", members_json: "not-json" },
        sibling: { reserved_by_user_id: "u_notos" },
        message: "合作メンバーの JSON が不正です。" },
      { name: "existing linked video is excluded from duplicate lookup",
        duplicateStatus: "public", youtubeUrl: "https://youtu.be/dQw4w9WgXcQ",
        anchor: { video_id: "v_group_other" },
        form: { is_collab: "true", members_json: "not-json" },
        sibling: { video_id: "v_group_other", reserved_by_user_id: "u_notos" },
        message: "合作メンバーの JSON が不正です。" },
      { name: "required custom answer precedes missing music and group denial",
        question: true, requiredFields: ["music"],
        sibling: { reserved_by_user_id: "u_notos" },
        message: "枠応募理由を入力してください。" },
      { name: "answered custom question reaches required music before group denial",
        question: true, requiredFields: ["music"],
        form: { "custom_answer:ev_closed:slot_reason": "応募します" },
        sibling: { reserved_by_user_id: "u_notos" },
        message: "「使用楽曲」は必須です。" },
      { name: "forged form part cannot satisfy missing authoritative part",
        requiredFields: ["part"], form: { part: "偽の部" },
        sibling: { reserved_by_user_id: "u_notos" },
        message: "「部」は必須です。" },
      { name: "configured slot part satisfies required part even with empty form part",
        requiredFields: ["part"], parts: ["第1部"], form: { part: "" },
        sibling: { reserved_by_user_id: "u_notos" }, message: inconsistent },
      // Stage-permission questions have a distinct multipart namespace and run
      // before general custom answers, required video fields and group checks.
      { name: "missing stage answer precedes all later denials",
        stage: {}, question: true, requiredFields: ["music"],
        sibling: { reserved_by_user_id: "u_notos" },
        message: "ステージ確認を入力してください。" },
      { name: "stage answer 1001 characters precedes general question",
        stage: {}, question: true, requiredFields: ["music"],
        stageIds: ["stage_permission"], stageValues: ["x".repeat(1001)],
        sibling: { reserved_by_user_id: "u_notos" },
        message: "ステージ確認は1000文字以内で入力してください。" },
      { name: "stage answer 1000 characters reaches general question",
        stage: {}, question: true, requiredFields: ["music"],
        stageIds: ["stage_permission"], stageValues: ["x".repeat(1000)],
        sibling: { reserved_by_user_id: "u_notos" },
        message: "枠応募理由を入力してください。" },
      { name: "both stage and general answers reach missing music",
        stage: {}, question: true, requiredFields: ["music"],
        stageIds: ["stage_permission"], stageValues: ["許諾済み"],
        form: { "custom_answer:ev_closed:slot_reason": "応募します" },
        sibling: { reserved_by_user_id: "u_notos" },
        message: "「使用楽曲」は必須です。" },
      { name: "duplicate stage IDs use last valid answer",
        stage: {}, requiredFields: ["music"],
        stageIds: ["stage_permission", "stage_permission"],
        stageValues: ["x".repeat(1001), " 許諾済み "],
        sibling: { reserved_by_user_id: "u_notos" },
        message: "「使用楽曲」は必須です。" },
      { name: "last duplicate stage answer can explicitly clear required value",
        stage: {}, question: true,
        stageIds: ["stage_permission", "stage_permission"],
        stageValues: ["許諾済み", "  "],
        sibling: { reserved_by_user_id: "u_notos" },
        message: "ステージ確認を入力してください。" },
      { name: "inactive required stage question is ignored",
        stage: { is_active: 0 }, question: true,
        sibling: { reserved_by_user_id: "u_notos" },
        message: "枠応募理由を入力してください。" },
      { name: "missing paired stage value is treated as empty",
        stage: {}, stageIds: ["stage_permission"],
        sibling: { reserved_by_user_id: "u_notos" },
        message: "ステージ確認を入力してください。" },
      { name: "general answer namespace cannot satisfy stage permission",
        stage: {}, question: true,
        form: { "custom_answer:ev_closed:stage_permission": "許諾済み",
          "custom_answer:ev_closed:slot_reason": "応募します" },
        sibling: { reserved_by_user_id: "u_notos" },
        message: "ステージ確認を入力してください。" },
      { name: "valid stage and general answers reach icon validation",
        stage: {}, question: true,
        stageIds: ["stage_permission"], stageValues: ["許諾済み"],
        form: { "custom_answer:ev_closed:slot_reason": "応募します", icon_mode: "upload" },
        message: "画像ファイルが必要です。" },
      { name: "single already-submitted slot", count: 1,
        anchor: { reservation_group_id: null, status: "submitted", video_id: "v_group_other" },
        message: "予約中の枠だけ作品を提出できます。" },
    ];
    const previousGuard = globalThis.__submitGuard;
    const previousEnv = globalThis.__cfEnv;
    const previousWake = globalThis.__wakeEnv;
    try {
      for (const scenario of cases) {
        const w = seedWorld();
        try {
          w.sqlite.prepare("UPDATE events SET slot_part_gap_minutes=15, max_slots_per_video=1, parts_json=?, required_video_fields_json=? WHERE id='ev_closed'")
            .run(scenario.parts ? JSON.stringify(scenario.parts) : null,
              scenario.requiredFields ? JSON.stringify(scenario.requiredFields) : null);
          if (scenario.stage) {
            insert(w.sqlite, "event_custom_questions", {
              id: "q_slot_stage", event_id: "ev_closed", question_key: "stage_permission",
              label: "ステージ確認", type: "textarea", max_length: 1000,
              is_active: 1, required: 1, sort_order: 0, visibility: "review", updated_at: 100,
              ...scenario.stage,
            });
          }
          if (scenario.question) {
            insert(w.sqlite, "event_custom_questions", {
              id: "q_slot_reason", event_id: "ev_closed", question_key: "slot_reason",
              label: "枠応募理由", type: "text", is_active: 1, required: 1,
              sort_order: 1, visibility: "review", updated_at: 100,
            });
          }
          if (scenario.anchor?.video_id || scenario.sibling?.video_id || scenario.duplicateStatus) {
            insert(w.sqlite, "videos", {
              id: "v_group_other", creator_x_user_id: "x_owner", submitted_by_user_id: "u_owner",
              creator_display_name: "Owner", title: "Previously linked",
              visibility_status: scenario.duplicateStatus ?? "pending",
              ...(scenario.duplicateStatus ? { youtube_video_id: "dQw4w9WgXcQ" } : {}),
              created_at: 100, updated_at: 100,
            });
          }
          for (let index = 0; index < (scenario.count ?? 2); index++) {
            insert(w.sqlite, "slots", {
              id: index === 0 ? "slot_submit" : "slot_sibling_" + index,
              event_id: "ev_closed", reservation_group_id: "group_submit",
              reserved_by_user_id: "u_owner", x_user_id: "x_owner", reserved_x_id_snapshot: "x_owner",
              display_name: "Owner", status: "reserved", video_id: null,
              start_time: 1000 + index * 100, sort_order: index + 1,
              updated_at: 100, version: 1,
              ...(index === 0 ? scenario.anchor : index === 1 ? scenario.sibling : undefined),
            });
          }
          const before = snapshotDb(w.sqlite);
          const beforeSlots = w.sqlite.prepare("SELECT * FROM slots ORDER BY id").all();
          let guardCalls = 0;
          const wakes = [];
          globalThis.__cfEnv = () => ({
            DB: w.d1, BUCKET: w.bucket, NEXT_PUBLIC_SITE_URL: SITE,
            [QUEUE_FEATURE_FLAG_NAMES.dispatch]: "1",
            [QUEUE_BINDING_NAMES.notificationWake]: { send: async (p) => wakes.push(p) },
            [QUEUE_BINDING_NAMES.staticRebuildWake]: { send: async (p) => wakes.push(p) },
            [QUEUE_BINDING_NAMES.youtubeSyncWake]: { send: async (p) => wakes.push(p) },
          });
          globalThis.__wakeEnv = () => globalThis.__cfEnv();
          globalThis.__submitGuard = async (opts) => {
            guardCalls++;
            assert.deepEqual(opts, { requireApprovedActiveXId: true, feature: "post_video_slotted" });
            return {
              ok: true, db: drizzle(w.d1),
              user: { id: "u_owner", name: "Owner User", role: "user", active_x_user_id: "x_owner" },
              activeXId: "x_owner", approvedXIds: ["x_owner"], hasPendingXRequest: false,
            };
          };
          const fd = baseForm({ youtubeUrl: scenario.youtubeUrl ?? "" });
          fd.set("slot_id", "slot_submit");
          for (const [key, value] of Object.entries(scenario.form ?? {})) fd.set(key, value);
          for (const id of scenario.stageIds ?? []) fd.append("custom_question_answer_id", id);
          for (const value of scenario.stageValues ?? []) fd.append("custom_question_answer_value", value);
          const actual = await submitSlotVideo(fd);
          assert.deepEqual(actual, { ok: false, message: scenario.message }, scenario.name);
          assert.equal(guardCalls, 1, scenario.name);
          assert.equal(w.d1.stats.batches, 0, scenario.name);
          assert.deepEqual(snapshotDb(w.sqlite), before, scenario.name);
          assert.deepEqual(w.sqlite.prepare("SELECT * FROM slots ORDER BY id").all(), beforeSlots, scenario.name);
          assert.deepEqual(w.bucket.puts, [], scenario.name);
          assert.deepEqual(w.bucket.deletes, [], scenario.name);
          assert.deepEqual(wakes, [], scenario.name);
        } finally {
          w.sqlite.close();
        }
      }
    } finally {
      globalThis.__submitGuard = previousGuard;
      globalThis.__cfEnv = previousEnv;
      globalThis.__wakeEnv = previousWake;
    }
  });
  test("T02b SA-086: MAX_ATOMIC_VIDEO_SOFTWARES boundary rejects 5-distinct and 21-distinct inputs with 400 and accepts 6 raw deduped to 4", async () => {
    // 1. 5 distinct software labels (> MAX_ATOMIC_VIDEO_SOFTWARES = 4) -> 400, 0 batches
    {
      const w = seedWorld();
      const before = snapshotDb(w.sqlite);
      try {
        const fd = baseForm();
        fd.set("used_software", "AE, Blender, AviUtl, Premiere, Resolve");
        const res = await submitApp(w.d1, "u_owner", w.bucket)(fd);
        assert.equal(res.status, 400);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await res.json(), { ok: false, message: "使用ソフトは最大4件です。" });
        assert.equal(w.d1.stats.batches, 0);
        assert.deepEqual(snapshotDb(w.sqlite), before);
      } finally {
        w.sqlite.close();
      }
    }

    // 2. 21 distinct software labels (exceeds SOFTWARE_LABEL_MAX_ITEMS=20 and MAX_ATOMIC_VIDEO_SOFTWARES=4) -> 400, 0 batches
    {
      const w = seedWorld();
      const before = snapshotDb(w.sqlite);
      try {
        const fd = baseForm();
        fd.set(
          "used_software",
          Array.from({ length: 21 }, (_, i) => `s${i + 1}`).join(","),
        );
        const res = await submitApp(w.d1, "u_owner", w.bucket)(fd);
        assert.equal(res.status, 400);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await res.json(), { ok: false, message: "使用ソフトは最大4件です。" });
        assert.equal(w.d1.stats.batches, 0);
        assert.deepEqual(snapshotDb(w.sqlite), before);
      } finally {
        w.sqlite.close();
      }
    }

    // 3. 6 raw entries with NFKC/case/whitespace duplicates collapsing to 4 distinct labels -> 200 and 4 video_softwares rows
    {
      const w = seedWorld();
      try {
        const fd = baseForm();
        fd.set("used_software", "AE, ａｅ,  ae , Blender, AviUtl, Premiere");
        const res = await submitApp(w.d1, "u_owner", w.bucket)(fd);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.ok, true);
        const linkedSoftwares = w.sqlite
          .prepare("SELECT software_id FROM video_softwares WHERE video_id = ?")
          .all(body.videoId);
        assert.equal(linkedSoftwares.length, 4);
      } finally {
        w.sqlite.close();
      }
    }
  });

}
