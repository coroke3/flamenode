// MIG-0652 U04 (SA-021): Hono event ID rename parity suite against the real
// SQLite migration schema, real admin middleware stack, and R2 manifest host.
// Mounts only the unmounted candidate router (never app.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { D1_MAX_BATCH_QUERIES } from "@flamenode/server-core/audit/mutateBudget";
import { createSqlite, insert } from "./support/personalHarness.mjs";
import { eventRenameRoutes } from "../src/eventLifecycle/renameRoute.ts";
import { d1QueryMeterMiddleware } from "../src/middleware/d1QueryMeter.ts";
import { dbMiddleware } from "../src/middleware/db.ts";
import {
  originGuardMiddleware,
  writeGuardMiddleware,
} from "../src/middleware/writeOrigin.ts";
import { sessionMiddleware } from "../src/auth/session.ts";

const ADMIN = { id: "u_admin", role: "admin", name: "Admin", is_banned: 0 };
const USER = { id: "u_member", role: "user", name: "Member", is_banned: 0 };
const SITE = "https://app.flamenode.example";
const OLD_ID = "ev_old_001";
const NEW_ID = "ev_new_001";
const SESSION_ADMIN = "11111111-1111-4111-8111-111111111111";
const SESSION_USER = "22222222-2222-4222-8222-222222222222";
const COOKIE_ADMIN = "__Secure-authjs.session-token=" + SESSION_ADMIN;
const COOKIE_USER = "__Secure-authjs.session-token=" + SESSION_USER;
const MANIFEST_KEY = "visibility/blocked-entities.v1.json";

function createAtomicD1(sqlite, timeline, { beforeBatch = null, failBatch = false } = {}) {
  const stats = { batches: 0, statements: 0, preReads: 0, batchStatements: 0, queries: [] };
  const run = (query, params, arrays = false, inBatch = false) => {
    stats.statements++;
    if (inBatch) {
      stats.batchStatements++;
    } else if (stats.batches === 0) {
      stats.preReads++;
      stats.queries.push(query.replace(/\s+/g, " ").trim().slice(0, 120));
    }
    const statement = sqlite.prepare(query);
    if (arrays) statement.setReturnArrays(true);
    try {
      const rows = statement.all(...params);
      return arrays ? rows.map((r) => [...r]) : rows.map((r) => ({ ...r }));
    } finally {
      if (arrays) statement.setReturnArrays(false);
    }
  };
  const prepare = (query, params = []) => ({
    bind: (...values) => prepare(query, values),
    all: async () => ({ results: run(query, params), success: true, meta: {} }),
    first: async () => run(query, params)[0] ?? null,
    raw: async () => run(query, params, true),
    run: async () => ({ results: run(query, params), success: true, meta: {} }),
    _sql: query,
    _params: params,
  });
  return {
    stats,
    prepare: (query) => prepare(query),
    batch: async (statements) => {
      stats.batches++;
      timeline.push("d1.batch");
      if (beforeBatch) beforeBatch(sqlite);
      if (failBatch) throw new Error("simulated_d1_batch_failure");
      sqlite.exec("BEGIN");
      try {
        const result = statements.map((s) => ({
          results: run(s._sql, s._params, false, true),
          success: true,
          meta: { changes: sqlite.prepare("SELECT changes() AS n").get().n },
        }));
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function createR2(
  timeline,
  { seedManifest = null, failPutIndex = null } = {},
) {
  let body = seedManifest === null ? null : JSON.stringify(seedManifest);
  let etag = seedManifest === null ? null : "etag-seed";
  let version = 0;
  let putCalls = 0;
  return {
    get manifest() {
      return body === null ? null : JSON.parse(body);
    },
    get putCalls() {
      return putCalls;
    },
    async get(path) {
      assert.equal(path, MANIFEST_KEY);
      timeline.push("r2.get");
      if (body === null) return null;
      const snapshot = body;
      const currentEtag = etag;
      return {
        etag: currentEtag,
        text: async () => snapshot,
        json: async () => JSON.parse(snapshot),
      };
    },
    async put(path, value, options = {}) {
      assert.equal(path, MANIFEST_KEY);
      putCalls++;
      timeline.push("r2.put:" + putCalls);
      if (failPutIndex !== null && putCalls === failPutIndex) {
        throw new Error("simulated_r2_put_failure");
      }
      if (options.onlyIf && Object.prototype.hasOwnProperty.call(options.onlyIf, "etagMatches")) {
        if (options.onlyIf.etagMatches !== etag) return null;
      }
      if (options.onlyIf && Object.prototype.hasOwnProperty.call(options.onlyIf, "etagDoesNotMatch")) {
        if (etag !== null) return null;
      }
      body = String(value);
      etag = "etag-" + ++version;
      return { etag };
    },
  };
}

function setup({
  eventId = OLD_ID,
  visibility = "public",
  seedFence = null,
  targetTombstone = null,
  duplicateId = null,
  activePlaylistLease = false,
  linkedVideoCount = 1,
  withRelatedRows = false,
  r2 = true,
  r2Options = {},
  beforeBatch = null,
  failBatch = false,
  directMountWithoutParent = false,
} = {}) {
  const sqlite = createSqlite();
  const timestamp = Math.floor(Date.now() / 1000) - 600;
  const expiresMs = Date.now() + 3600_000;

  insert(sqlite, "user", {
    id: ADMIN.id,
    name: ADMIN.name,
    discord_id: "d-admin",
    role: "admin",
    created_at: timestamp,
    is_banned: 0,
    is_tos_accepted: 1,
  });
  insert(sqlite, "user", {
    id: USER.id,
    name: USER.name,
    discord_id: "d-user",
    role: "user",
    created_at: timestamp,
    is_banned: 0,
    is_tos_accepted: 1,
  });
  insert(sqlite, "session", {
    sessionToken: SESSION_ADMIN,
    userId: ADMIN.id,
    expires: expiresMs,
  });
  insert(sqlite, "session", {
    sessionToken: SESSION_USER,
    userId: USER.id,
    expires: expiresMs,
  });
  const settingsUpdated = sqlite.prepare(`
    UPDATE system_settings
    SET operation_mode = 'normal',
        audit_normal_retention_days = 30,
        audit_restorable_retention_days = 180,
        audit_long_retention_days = 365,
        audit_max_payload_bytes = 120000,
        audit_compact_after_days = 30
    WHERE id = 'default'
  `).run();
  assert.equal(settingsUpdated.changes, 1, "migrations must seed default system_settings");

  insert(sqlite, "events", {
    id: eventId,
    title: "Rename Source Event",
    visibility_status: visibility,
    created_at: timestamp,
    updated_at: timestamp,
    start_time: timestamp - 3600,
    end_time: timestamp + 3600,
    slot_part_gap_minutes: 10,
    parts_json: "[]",
  });
  if (duplicateId) {
    insert(sqlite, "events", {
      id: duplicateId,
      title: "Existing Target",
      visibility_status: "private",
      created_at: timestamp,
      updated_at: timestamp,
      start_time: timestamp - 3600,
      end_time: timestamp + 3600,
      slot_part_gap_minutes: 10,
      parts_json: "[]",
    });
  }
  if (seedFence) {
    insert(sqlite, "public_visibility_fences", {
      entity_type: "event",
      entity_id: eventId,
      fence_token: seedFence.fence_token,
      state: seedFence.state,
      reason: seedFence.reason ?? null,
      requirements_json: null,
      blocked_at: seedFence.blocked_at ?? timestamp,
      release_requested_at: null,
      requested_by_auth_user_id: ADMIN.id,
      updated_at: timestamp,
    });
  }
  if (targetTombstone) {
    insert(sqlite, "public_visibility_fences", {
      entity_type: "event",
      entity_id: NEW_ID,
      fence_token: targetTombstone.fence_token ?? "vf_target_tomb",
      state: "blocked",
      reason: "event_id_rename_old_cleanup",
      requirements_json: null,
      blocked_at: targetTombstone.blocked_at ?? timestamp - 86400 * 30,
      release_requested_at: null,
      requested_by_auth_user_id: ADMIN.id,
      updated_at: timestamp,
    });
  }
  if (activePlaylistLease) {
    insert(sqlite, "event_youtube_playlist_sync", {
      event_id: eventId,
      playlist_id: "PL123",
      run_lease_token: "lease-active",
      run_lease_expires_at: Math.floor(Date.now() / 1000) + 3600,
      created_at: timestamp,
      updated_at: timestamp,
    });
  }

  for (let i = 0; i < linkedVideoCount; i++) {
    const vid = "vid_" + (i + 1);
    const ytid = "yt_" + String(i + 1).padStart(8, "0");
    insert(sqlite, "videos", {
      id: vid,
      youtube_video_id: ytid,
      submitted_by_user_id: ADMIN.id,
      creator_display_name: "Creator",
      title: "Video " + (i + 1),
      primary_event_id: i % 2 === 0 ? eventId : null,
      visibility_status: "public",
      created_at: timestamp,
      updated_at: timestamp,
    });
    if (i % 2 === 1) {
      insert(sqlite, "video_events", {
        video_id: vid,
        event_id: eventId,
      });
    }
  }

  if (withRelatedRows) {
    insert(sqlite, "x_users", {
      id: "12345",
      x_name: "Owner",
      approval_status: "approved",
    });
    insert(sqlite, "event_staff", {
      id: "es_1",
      event_id: eventId,
      x_user_id: "12345",
      display_name: "Owner",
      permission_preset: "owner",
      created_at: timestamp,
      updated_at: timestamp,
    });
    insert(sqlite, "event_groups", {
      id: "eg_1",
      name: "Group 1",
      slug: "group-1",
      created_at: timestamp,
      updated_at: timestamp,
    });
    insert(sqlite, "event_group_events", {
      event_group_id: "eg_1",
      event_id: eventId,
      created_at: timestamp,
      updated_at: timestamp,
    });
    insert(sqlite, "event_templates", {
      id: "et_1",
      name: "Tpl 1",
      settings_json: "{}",
      source_event_id: eventId,
      created_by_user_id: ADMIN.id,
      created_at: timestamp,
      updated_at: timestamp,
    });
    insert(sqlite, "notification_outbox", {
      id: "no_1",
      event_id: eventId,
      type: "test",
      payload_json: JSON.stringify({ event_id: eventId, url: `/event/${eventId}/slots` }),
      status: "pending",
      created_at: timestamp,
    });
    insert(sqlite, "static_artifacts", {
      id: "sa_1",
      target_type: "event",
      target_id: eventId,
      object_key: `events/${eventId}.json`,
      content_hash: "abc",
      schema_version: 1,
      generated_at: timestamp,
    });
  }

  const timeline = [];
  const d1 = createAtomicD1(sqlite, timeline, { beforeBatch, failBatch });
  const bucket = createR2(timeline, r2Options);
  const queueWakes = [];

  const app = new Hono();
  if (!directMountWithoutParent) {
    app.use("*", d1QueryMeterMiddleware);
    app.use(
      "*",
      originGuardMiddleware({
        loadSiteUrl: () => SITE,
        allowLocalPreview: () => false,
      }),
    );
    app.use("*", sessionMiddleware());
    app.use(
      "*",
      writeGuardMiddleware({
        loadSiteUrl: () => SITE,
        allowLocalPreview: () => false,
      }),
    );
    app.use("*", dbMiddleware);
  }
  app.route("/api/admin/events", eventRenameRoutes);

  const env = {
    DB: d1,
    NEXT_PUBLIC_SITE_URL: SITE,
    STATIC_REBUILD_QUEUE: {
      send: async (msg) => {
        queueWakes.push(msg);
      },
    },
    ...(r2 ? { BUCKET: bucket } : {}),
  };

  const request = (
    routeEventId = eventId,
    body = { old_event_id: eventId, new_event_id: NEW_ID, confirm: eventId },
    { origin = SITE, cookie = COOKIE_ADMIN, rawBody = undefined } = {},
  ) =>
    app.request(
      `${SITE}/api/admin/events/${encodeURIComponent(routeEventId)}/rename`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(origin === null ? {} : { Origin: origin }),
          ...(cookie === null ? {} : { Cookie: cookie }),
        },
        body: rawBody !== undefined ? rawBody : JSON.stringify(body),
      },
      env,
    );

  const read = (table, where = "") =>
    sqlite.prepare(`SELECT * FROM ${table} ${where}`).all();

  return { sqlite, d1, timeline, bucket, queueWakes, request, read, timestamp };
}

test("SA-021 auth & origin: anonymous 401, non-admin 403, cross-origin 403, direct mount 403", async () => {
  const f = setup();

  const anon = await f.request(OLD_ID, undefined, { cookie: null });
  assert.equal(anon.status, 401);
  assert.equal(f.d1.stats.batches, 0);
  assert.equal(f.bucket.putCalls, 0);

  const member = await f.request(OLD_ID, undefined, { cookie: COOKIE_USER });
  assert.equal(member.status, 403);
  assert.equal(f.d1.stats.batches, 0);
  assert.equal(f.bucket.putCalls, 0);

  const crossOrigin = await f.request(OLD_ID, undefined, { origin: "https://evil.example" });
  assert.equal(crossOrigin.status, 403);
  assert.equal(f.d1.stats.batches, 0);

  const direct = setup({ directMountWithoutParent: true });
  const directRes = await direct.request();
  assert.equal(directRes.status, 403);
  assert.equal(directRes.headers.get("cache-control"), "private, no-store");
  assert.equal(direct.d1.stats.statements, 0);
});

test("SA-021 validation & precedence: 413 oversize, 400 malformed/extra/invalid/mismatch/confirm, 200 noop", async () => {
  const f = setup();

  const tooLarge = await f.request(OLD_ID, undefined, {
    rawBody: JSON.stringify({
      old_event_id: OLD_ID,
      new_event_id: NEW_ID,
      confirm: "x".repeat(70000),
    }),
  });
  assert.equal(tooLarge.status, 413);

  const badJson = await f.request(OLD_ID, undefined, { rawBody: "{not-json" });
  assert.equal(badJson.status, 400);

  const extraKey = await f.request(OLD_ID, {
    old_event_id: OLD_ID,
    new_event_id: NEW_ID,
    confirm: OLD_ID,
    extra: "nope",
  });
  assert.equal(extraKey.status, 400);

  const emptyId = await f.request(OLD_ID, {
    old_event_id: "",
    new_event_id: NEW_ID,
    confirm: OLD_ID,
  });
  assert.equal(emptyId.status, 400);
  assert.equal((await emptyId.json()).message, "変更前・変更後のイベントIDが必要です。");

  const badPattern = await f.request(OLD_ID, {
    old_event_id: OLD_ID,
    new_event_id: "bad/id!",
    confirm: OLD_ID,
  });
  assert.equal(badPattern.status, 400);
  assert.equal(
    (await badPattern.json()).message,
    "イベントIDは64文字以内の半角英数字・_・-のみ使用できます。",
  );

  const mismatch = await f.request(OLD_ID, {
    old_event_id: "other_event",
    new_event_id: NEW_ID,
    confirm: "other_event",
  });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).message, "イベントIDが一致しません。");

  const badConfirm = await f.request(OLD_ID, {
    old_event_id: OLD_ID,
    new_event_id: NEW_ID,
    confirm: "wrong",
  });
  assert.equal(badConfirm.status, 400);
  assert.equal(
    (await badConfirm.json()).message,
    "確認のため、現在のイベントIDと同じ文字列を入力してください。",
  );

  const beforeNoopReads = f.d1.stats.preReads;
  const noop = await f.request(OLD_ID, {
    old_event_id: OLD_ID,
    new_event_id: OLD_ID,
    confirm: "ignored",
  });
  assert.equal(noop.status, 200);
  assert.deepEqual(await noop.json(), {
    ok: true,
    eventId: OLD_ID,
    message: "イベントIDは変更されていません。",
  });
  // No-op skips event snapshot read (only session + writeGuard = 2 reads).
  assert.equal(f.d1.stats.preReads - beforeNoopReads, 2);
  assert.equal(f.d1.stats.batches, 0);
  assert.equal(f.bucket.putCalls, 0);
});

test("SA-021 conflicts & fail-closed guards: 404 missing, 409 duplicate/playlist/release_pending/old-tombstone/too-many-videos, 503 target tombstone", async () => {
  const missing = setup();
  const rMissing = await missing.request("no_such_event", {
    old_event_id: "no_such_event",
    new_event_id: NEW_ID,
    confirm: "no_such_event",
  });
  assert.equal(rMissing.status, 404);
  assert.equal(missing.d1.stats.preReads, 3);
  assert.equal(missing.bucket.putCalls, 0);

  const dup = setup({ duplicateId: NEW_ID });
  const rDup = await dup.request();
  assert.equal(rDup.status, 409);
  assert.equal((await rDup.json()).message, `ID「${NEW_ID}」は既に存在します。`);
  assert.equal(dup.d1.stats.preReads, 3);
  assert.equal(dup.bucket.putCalls, 0);

  const playlist = setup({ activePlaylistLease: true });
  const rPlaylist = await playlist.request();
  assert.equal(rPlaylist.status, 409);
  assert.equal(playlist.d1.stats.preReads, 3);
  assert.equal(playlist.bucket.putCalls, 0);

  const pending = setup({
    seedFence: { fence_token: "vf_pend", state: "release_pending", reason: "event_publish" },
  });
  const rPending = await pending.request();
  assert.equal(rPending.status, 409);
  assert.equal(pending.d1.stats.preReads, 3);
  assert.equal(pending.bucket.putCalls, 0);

  const oldTomb = setup({
    seedFence: { fence_token: "vf_old_tomb", state: "blocked", reason: "event_id_rename_old_cleanup" },
  });
  const rOldTomb = await oldTomb.request();
  assert.equal(rOldTomb.status, 409);
  assert.equal((await rOldTomb.json()).message, "event_id_reserved_by_old_tombstone");
  assert.equal(oldTomb.d1.stats.preReads, 3);
  assert.equal(oldTomb.bucket.putCalls, 0);

  const tooMany = setup({ linkedVideoCount: 71 });
  const rTooMany = await tooMany.request();
  assert.equal(rTooMany.status, 409);
  assert.equal(tooMany.d1.stats.preReads, 3);
  assert.equal(tooMany.bucket.putCalls, 0);

  const targetTomb = setup({ targetTombstone: { fence_token: "vf_t" } });
  const rTargetTomb = await targetTomb.request();
  assert.equal(rTargetTomb.status, 503);
  assert.equal(targetTomb.d1.stats.preReads, 3);
  assert.equal(targetTomb.d1.stats.batches, 0);
  assert.equal(targetTomb.bucket.putCalls, 0);
});

test("SA-021 happy path (unblocked): exactly 3 D1 pre-reads, 1 atomic batch, wake=0, full DB/audit/queue/R2/cache parity", async () => {
  const f = setup({ linkedVideoCount: 2, withRelatedRows: true });
  const deletedCacheUrls = [];
  const oldCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      delete: async (req) => {
        deletedCacheUrls.push(typeof req === "string" ? req : String(req?.url ?? req));
        return true;
      },
    },
  };

  let res;
  try {
    res = await f.request();
  } finally {
    globalThis.caches = oldCaches;
  }

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  const body = await res.json();
  assert.deepEqual(body, {
    ok: true,
    eventId: NEW_ID,
    message: `イベントIDを「${OLD_ID}」から「${NEW_ID}」へ変更しました。`,
    pendingPublicReflection: true,
  });

  // Strict S3 budget & D-0603-1 invariants.
  assert.equal(f.d1.stats.preReads, 3, `Expected 3 pre-reads, got ${f.d1.stats.preReads}: ${JSON.stringify(f.d1.stats.queries)}`);
  assert.equal(f.d1.stats.batches, 1);
  assert.ok(f.d1.stats.preReads + f.d1.stats.batchStatements <= D1_MAX_BATCH_QUERIES);
  assert.equal(f.queueWakes.length, 0);

  // R2 tombstone written and confirmed strictly BEFORE d1.batch.
  const firstBatchIdx = f.timeline.indexOf("d1.batch");
  assert.ok(firstBatchIdx > 0);
  assert.deepEqual(f.timeline.slice(0, 3), ["r2.get", "r2.put:1", "r2.get"]);
  assert.equal(firstBatchIdx, 3);

  // D1 row & references moved; static_artifacts intentionally preserved on OLD_ID.
  assert.equal(f.read("events", `WHERE id = '${OLD_ID}'`).length, 0);
  const movedEvent = f.read("events", `WHERE id = '${NEW_ID}'`)[0];
  assert.ok(movedEvent);
  assert.ok(movedEvent.updated_at > f.timestamp);
  assert.equal(f.read("event_staff", `WHERE event_id = '${NEW_ID}'`).length, 1);
  assert.equal(f.read("event_group_events", `WHERE event_id = '${NEW_ID}'`).length, 1);
  assert.equal(f.read("event_templates", `WHERE source_event_id = '${NEW_ID}'`).length, 1);
  assert.equal(f.read("videos", `WHERE primary_event_id = '${NEW_ID}'`).length, 1);
  assert.equal(f.read("video_events", `WHERE event_id = '${NEW_ID}'`).length, 1);
  const outbox = f.read("notification_outbox", "WHERE id = 'no_1'")[0];
  assert.equal(outbox.event_id, NEW_ID);
  assert.equal(
    outbox.payload_json,
    JSON.stringify({ event_id: NEW_ID, url: `/event/${NEW_ID}/slots` }),
  );
  assert.equal(f.read("static_artifacts", `WHERE target_id = '${OLD_ID}'`).length, 1);

  // Old-ID tombstone persisted in both D1 and R2 manifest.
  const oldFence = f.read(
    "public_visibility_fences",
    `WHERE entity_type = 'event' AND entity_id = '${OLD_ID}'`,
  )[0];
  assert.equal(oldFence.state, "blocked");
  assert.equal(oldFence.reason, "event_id_rename_old_cleanup");
  const r2Old = f.bucket.manifest.entities.find(
    (e) => e.entity_type === "event" && e.entity_id === OLD_ID,
  );
  assert.equal(r2Old.fence_token, oldFence.fence_token);

  // Strict audit row matches CURRENT context/operation/before/after.
  const audits = f.read("audit_logs", `WHERE table_name = 'events' AND target_id = '${NEW_ID}'`);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].operation, "UPDATE");
  assert.equal(audits[0].context, "event-id-rename");
  assert.equal(JSON.parse(audits[0].before_json).id, OLD_ID);
  assert.equal(JSON.parse(audits[0].after_json).id, NEW_ID);

  // Queue contains old cleanup (including composed 'event'), new event, and linked videos.
  const q = f.read("static_rebuild_queue");
  assert.ok(q.some((r) => r.target_type === "event" && r.target_id === OLD_ID && r.reason === "event_id_rename_old_cleanup"));
  assert.ok(q.some((r) => r.target_type === "event_base" && r.target_id === NEW_ID && r.reason === "event_id_rename"));
  assert.ok(q.some((r) => r.target_type === "video" && r.target_id === "vid_1" && r.reason === "event_id_rename"));
  assert.ok(q.some((r) => r.target_type === "video" && r.target_id === "vid_2" && r.reason === "event_id_rename"));

  // Post-commit cache invalidation covered old/new events, globals, exports, and linked videos.
  const hasCacheKey = (key) => deletedCacheUrls.some((u) => u.includes(encodeURIComponent(key)));
  assert.ok(hasCacheKey(`events/${OLD_ID}.json`), JSON.stringify(deletedCacheUrls));
  assert.ok(hasCacheKey(`events/${NEW_ID}.json`), JSON.stringify(deletedCacheUrls));
  assert.ok(hasCacheKey("events/index.json"), JSON.stringify(deletedCacheUrls));
  assert.ok(hasCacheKey("videos/vid_1.json"), JSON.stringify(deletedCacheUrls));
  assert.ok(hasCacheKey("videos/yt_00000001.json"), JSON.stringify(deletedCacheUrls));
});

test("SA-021 max fan-out (70 linked videos): strictly 3 pre-reads and fits D1 50-query hard cap in 1 batch", async () => {
  const f = setup({ linkedVideoCount: 70 });
  const oldCaches = globalThis.caches;
  globalThis.caches = { default: { delete: async () => true } };
  let res;
  try {
    res = await f.request();
  } finally {
    globalThis.caches = oldCaches;
  }
  assert.equal(res.status, 200);
  assert.equal(f.d1.stats.preReads, 3);
  assert.equal(f.d1.stats.batches, 1);
  assert.ok(f.d1.stats.preReads + f.d1.stats.batchStatements <= D1_MAX_BATCH_QUERIES);
  assert.equal(f.read("static_rebuild_queue", "WHERE target_type = 'video'").length, 70);
  console.log("SA-021 max-70 D1 counters:", JSON.stringify({
    preReads: f.d1.stats.preReads,
    batches: f.d1.stats.batches,
    batchStatements: f.d1.stats.batchStatements,
    totalStatements: f.d1.stats.preReads + f.d1.stats.batchStatements,
  }));
});

test("SA-021 happy path (blocked fence): copies old fence token to new ID and installs old-ID tombstone before D1 batch", async () => {
  const originalToken = "vf_existing_block";
  const f = setup({
    visibility: "private",
    seedFence: { fence_token: originalToken, state: "blocked", reason: "event_private" },
    r2Options: {
      seedManifest: {
        schema_version: 1,
        revision: 3,
        generated_at: 1000,
        entities: [
          {
            entity_type: "event",
            entity_id: OLD_ID,
            fence_token: originalToken,
            blocked_at: 1000,
            reason: "event_private",
          },
        ],
      },
    },
  });

  const oldCaches = globalThis.caches;
  globalThis.caches = { default: { delete: async () => true } };
  let res;
  try {
    res = await f.request();
  } finally {
    globalThis.caches = oldCaches;
  }

  assert.equal(res.status, 200);
  assert.equal(f.d1.stats.preReads, 3);
  assert.equal(f.d1.stats.batches, 1);

  const newFence = f.read(
    "public_visibility_fences",
    `WHERE entity_type = 'event' AND entity_id = '${NEW_ID}'`,
  )[0];
  const oldFence = f.read(
    "public_visibility_fences",
    `WHERE entity_type = 'event' AND entity_id = '${OLD_ID}'`,
  )[0];
  assert.equal(newFence.fence_token, originalToken);
  assert.equal(newFence.state, "blocked");
  assert.equal(oldFence.state, "blocked");
  assert.equal(oldFence.reason, "event_id_rename_old_cleanup");
  assert.notEqual(oldFence.fence_token, originalToken);

  // R2 manifest retains both entries with matching tokens.
  const r2New = f.bucket.manifest.entities.find((e) => e.entity_id === NEW_ID);
  const r2Old = f.bucket.manifest.entities.find((e) => e.entity_id === OLD_ID);
  assert.equal(r2New.fence_token, originalToken);
  assert.equal(r2Old.fence_token, oldFence.fence_token);
  assert.equal(f.bucket.putCalls, 2);
});

test("SA-021 compensation: tombstone pre-commit failure restores copied fence without touching D1", async () => {
  const originalToken = "vf_existing_block";
  const f = setup({
    visibility: "private",
    seedFence: { fence_token: originalToken, state: "blocked", reason: "event_private" },
    r2Options: {
      // PUT #1 copies OLD_ID -> NEW_ID; PUT #2 (tombstone) fails; PUT #3 compensates copy.
      failPutIndex: 2,
      seedManifest: {
        schema_version: 1,
        revision: 3,
        generated_at: 1000,
        entities: [
          {
            entity_type: "event",
            entity_id: OLD_ID,
            fence_token: originalToken,
            blocked_at: 1000,
            reason: "event_private",
          },
        ],
      },
    },
  });

  const oldWarn = console.warn;
  console.warn = () => {};
  let res;
  try {
    res = await f.request();
  } finally {
    console.warn = oldWarn;
  }

  assert.equal(res.status, 503);
  assert.equal(f.d1.stats.batches, 0);
  // PUT #1 copied fence, PUT #2 tombstone failed, PUT #3 compensated copy.
  assert.equal(f.bucket.putCalls, 3);
  // Original block restored; temporary new-ID copy removed.
  assert.equal(f.bucket.manifest.entities.length, 1);
  assert.equal(f.bucket.manifest.entities[0].entity_id, OLD_ID);
  assert.equal(f.bucket.manifest.entities[0].fence_token, originalToken);
});

test("SA-021 compensation: D1 batch failure rolls back D1 and compensates both R2 tombstone and fence copy", async () => {
  const originalToken = "vf_existing_block";
  const f = setup({
    visibility: "private",
    seedFence: { fence_token: originalToken, state: "blocked", reason: "event_private" },
    failBatch: true,
    r2Options: {
      seedManifest: {
        schema_version: 1,
        revision: 3,
        generated_at: 1000,
        entities: [
          {
            entity_type: "event",
            entity_id: OLD_ID,
            fence_token: originalToken,
            blocked_at: 1000,
            reason: "event_private",
          },
        ],
      },
    },
  });

  const oldError = console.error;
  console.error = () => {};
  let res;
  try {
    res = await f.request();
  } finally {
    console.error = oldError;
  }

  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), {
    ok: false,
    message: "イベントID変更を取り消しました。",
  });
  assert.equal(f.d1.stats.batches, 1);
  assert.equal(f.read("events", `WHERE id = '${OLD_ID}'`).length, 1);
  assert.equal(f.read("events", `WHERE id = '${NEW_ID}'`).length, 0);

  // R2 manifest reverted to the exact pre-rename entry.
  assert.equal(f.bucket.manifest.entities.length, 1);
  assert.equal(f.bucket.manifest.entities[0].entity_id, OLD_ID);
  assert.equal(f.bucket.manifest.entities[0].fence_token, originalToken);
  assert.equal(f.bucket.manifest.entities[0].reason, "event_private");
});

test("SA-021 CAS rollback: concurrent event mutation before D1 batch aborts atomically and removes unblocked R2 tombstone", async () => {
  const f = setup({
    beforeBatch: (sqlite) => {
      sqlite.prepare("UPDATE events SET title = 'Concurrent Edit' WHERE id = ?").run(OLD_ID);
    },
  });

  const oldError = console.error;
  console.error = () => {};
  let res;
  try {
    res = await f.request();
  } finally {
    console.error = oldError;
  }

  assert.equal(res.status, 500);
  assert.equal(f.d1.stats.batches, 1);
  assert.equal(f.read("events", `WHERE id = '${OLD_ID}'`).length, 1);
  assert.equal(f.read("events", `WHERE id = '${NEW_ID}'`).length, 0);
  assert.equal(f.read("audit_logs").length, 0);
  assert.equal(f.read("static_rebuild_queue").length, 0);
  assert.equal(f.bucket.manifest.entities.length, 0);
});
