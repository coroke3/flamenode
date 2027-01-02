// MIG-0652 U03 (SA-023): Hono event update parity suite against the real
// SQLite migration schema, real /api/manage mutating middleware stack, and
// R2 manifest host. Mounts only the unmounted candidate router.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { D1_MAX_BATCH_QUERIES } from "@flamenode/server-core/audit/mutateBudget";
import {
  EventUpdateBodySchema,
  EventUpdateFormBodySchema,
} from "@flamenode/contracts";
import { createSqlite, insert } from "./support/personalHarness.mjs";
import { eventUpdateRoutes } from "../src/eventLifecycle/updateRoute.ts";
import { d1QueryMeterMiddleware } from "../src/middleware/d1QueryMeter.ts";
import { dbMiddleware } from "../src/middleware/db.ts";
import {
  originGuardMiddleware,
  writeGuardMiddleware,
} from "../src/middleware/writeOrigin.ts";
import { requireAuth, sessionMiddleware } from "../src/auth/session.ts";

const SITE = "https://app.flamenode.example";
const EVENT_ID = "ev_update_001";
const ADMIN_ID = "u_admin";
const STAFF_ID = "u_staff";
const OTHER_ID = "u_other";
const SESSION_ADMIN = "11111111-1111-4111-8111-111111111111";
const SESSION_STAFF = "22222222-2222-4222-8222-222222222222";
const SESSION_OTHER = "33333333-3333-4333-8333-333333333333";
const COOKIE_ADMIN = "__Secure-authjs.session-token=" + SESSION_ADMIN;
const COOKIE_STAFF = "__Secure-authjs.session-token=" + SESSION_STAFF;
const COOKIE_OTHER = "__Secure-authjs.session-token=" + SESSION_OTHER;
const MANIFEST_KEY = "visibility/blocked-entities.v1.json";

function createAtomicD1(sqlite, timeline, { beforeBatch = null, failBatch = false } = {}) {
  const stats = { batches: 0, statements: 0, preReads: 0, batchStatements: 0, maxBatchParams: 0, queries: [] };
  const run = (query, params, arrays = false, inBatch = false) => {
    stats.statements++;
    if (inBatch) {
      stats.batchStatements++;
      if (params.length > stats.maxBatchParams) {
        stats.maxBatchParams = params.length;
      }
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

function createR2(timeline, { seedManifest = null } = {}) {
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
  visibility = "public",
  staffPreset = "custom",
  staffKeys = ["event.basic"],
  seedStageQuestion = false,
  seedStageAnswer = false,
  seedGeneralQuestion = false,
  r2 = true,
  beforeBatch = null,
  failBatch = false,
} = {}) {
  const sqlite = createSqlite();
  const timestamp = Math.floor(Date.now() / 1000) - 600;
  const expiresMs = Date.now() + 3600_000;

  for (const [id, name, role, discordId] of [
    [ADMIN_ID, "Admin", "admin", "d-admin"],
    [STAFF_ID, "Staff", "user", "d-staff"],
    [OTHER_ID, "Other", "user", "d-other"],
  ]) {
    insert(sqlite, "user", {
      id,
      name,
      discord_id: discordId,
      role,
      created_at: timestamp,
      is_banned: 0,
      is_tos_accepted: 1,
    });
  }
  for (const [token, userId] of [
    [SESSION_ADMIN, ADMIN_ID],
    [SESSION_STAFF, STAFF_ID],
    [SESSION_OTHER, OTHER_ID],
  ]) {
    insert(sqlite, "session", { sessionToken: token, userId, expires: expiresMs });
  }
  sqlite.prepare(`
    UPDATE system_settings
    SET operation_mode = 'normal',
        audit_normal_retention_days = 30,
        audit_restorable_retention_days = 180,
        audit_long_retention_days = 365,
        audit_max_payload_bytes = 120000,
        audit_compact_after_days = 30
    WHERE id = 'default'
  `).run();

  insert(sqlite, "events", {
    id: EVENT_ID,
    title: "Original Title",
    explanation: "Original Explanation",
    visibility_status: visibility,
    created_at: timestamp,
    updated_at: timestamp,
    start_time: timestamp - 3600,
    end_time: timestamp + 3600,
    slot_part_gap_minutes: 10,
    parts_json: "[]",
    max_slots_per_video: 1,
  });

  // Delegated approved staff user linked to approved X identity.
  insert(sqlite, "x_users", {
    id: "x_staff_1",
    x_name: "Staff X",
    approval_status: "approved",
  });
  insert(sqlite, "x_user_account_links", {
    auth_user_id: STAFF_ID,
    x_user_id: "x_staff_1",
    link_role: "owner",
    created_at: timestamp,
  });
  insert(sqlite, "event_staff", {
    id: "es_staff_1",
    event_id: EVENT_ID,
    x_user_id: "x_staff_1",
    display_name: "Staff X",
    permission_preset: staffPreset,
    custom_permission_keys_json: JSON.stringify(staffKeys),
    created_at: timestamp,
    updated_at: timestamp,
  });

  if (seedStageQuestion) {
    insert(sqlite, "event_custom_questions", {
      id: "ecq_stage_old",
      event_id: EVENT_ID,
      question_key: "stage_permission",
      label: "Old Stage Label",
      description: "Old desc",
      type: "textarea",
      required: 0,
      options_json: null,
      placeholder: "Old placeholder",
      max_length: 1000,
      sort_order: 0,
      is_active: 1,
      visibility: "review",
      created_at: timestamp,
      updated_at: timestamp,
    });
    if (seedStageAnswer) {
      insert(sqlite, "videos", {
        id: "vid_ans_1",
        youtube_video_id: "yt_ans_0001",
        submitted_by_user_id: ADMIN_ID,
        creator_display_name: "Creator",
        title: "Answered Video",
        primary_event_id: EVENT_ID,
        visibility_status: "public",
        created_at: timestamp,
        updated_at: timestamp,
      });
      insert(sqlite, "video_custom_answers", {
        video_id: "vid_ans_1",
        event_id: EVENT_ID,
        question_id: "ecq_stage_old",
        answer_text: "Approved stage",
        answer_json: null,
        created_at: timestamp,
        updated_at: timestamp,
      });
    }
  }

  if (seedGeneralQuestion) {
    insert(sqlite, "event_custom_questions", {
      id: "ecq_gen_old",
      event_id: EVENT_ID,
      question_key: "custom_note",
      label: "Old Note",
      description: null,
      type: "text",
      required: 0,
      options_json: null,
      placeholder: null,
      max_length: 200,
      sort_order: 0,
      is_active: 1,
      visibility: "review",
      created_at: timestamp,
      updated_at: timestamp,
    });
  }

  const timeline = [];
  const d1 = createAtomicD1(sqlite, timeline, { beforeBatch, failBatch });
  const bucket = createR2(timeline);
  const queueWakes = [];

  const app = new Hono();
  app.use("*", d1QueryMeterMiddleware);
  app.use(
    "*",
    originGuardMiddleware({
      loadSiteUrl: () => SITE,
      allowLocalPreview: () => false,
    }),
  );
  app.use("*", sessionMiddleware());
  app.use("*", requireAuth());
  app.use(
    "*",
    writeGuardMiddleware({
      loadSiteUrl: () => SITE,
      allowLocalPreview: () => false,
      requiredRole: null,
    }),
  );
  app.use("*", dbMiddleware);
  app.route("/api/manage/events", eventUpdateRoutes);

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
    routeId = EVENT_ID,
    body = {
      id: EVENT_ID,
      title: "Updated Title",
      revision: String(timestamp),
      visibility_status: visibility,
    },
    { origin = SITE, cookie = COOKIE_ADMIN, rawBody = undefined } = {},
  ) =>
    app.request(
      `${SITE}/api/manage/events/${encodeURIComponent(routeId)}`,
      {
        method: "PATCH",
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

test("SA-023 auth & validation: 401 anonymous, 403 unauthorized staff, 403 cross-origin, 413 oversize, 400 mismatch/invalid, 409 stale revision", async () => {
  const f = setup();

  assert.equal((await f.request(EVENT_ID, undefined, { cookie: null })).status, 401);
  assert.equal((await f.request(EVENT_ID, undefined, { origin: "https://evil.example" })).status, 403);

  const unauthStaff = await f.request(EVENT_ID, undefined, { cookie: COOKIE_OTHER });
  assert.equal(unauthStaff.status, 403);
  assert.equal((await unauthStaff.json()).message, "このイベント設定を変更する権限がありません。");
  assert.equal(f.d1.stats.batches, 0);

  const oversize = await f.request(EVENT_ID, undefined, {
    rawBody: JSON.stringify({ id: EVENT_ID, title: "x".repeat(70000), revision: String(f.timestamp) }),
  });
  assert.equal(oversize.status, 413);

  const badJson = await f.request(EVENT_ID, undefined, { rawBody: "{bad" });
  assert.equal(badJson.status, 400);

  const mismatch = await f.request(EVENT_ID, {
    id: "other_event",
    title: "Updated",
    revision: String(f.timestamp),
  });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).message, "イベントIDが一致しません。");

  const stale = await f.request(EVENT_ID, {
    id: EVENT_ID,
    title: "Updated",
    revision: String(f.timestamp - 1),
  });
  assert.equal(stale.status, 409);
  assert.equal(f.d1.stats.batches, 0);
});

test("SA-023 delegated staff permission scoping: event.basic updates title only without changing visibility", async () => {
  const f = setup({
    visibility: "public",
    staffPreset: "custom",
    staffKeys: ["event.basic"],
  });
  const oldCaches = globalThis.caches;
  globalThis.caches = { default: { delete: async () => true } };
  let res;
  try {
    res = await f.request(
      EVENT_ID,
      {
        id: EVENT_ID,
        title: "Staff Renamed",
        explanation: "Staff Explanation",
        visibility_status: "private", // Must be ignored because staff lacks event.publish!
        revision: String(f.timestamp),
      },
      { cookie: COOKIE_STAFF },
    );
  } finally {
    globalThis.caches = oldCaches;
  }

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal(f.d1.stats.preReads, 3, JSON.stringify(f.d1.stats.queries));
  assert.equal(f.d1.stats.batches, 1);
  assert.ok(f.d1.stats.preReads + f.d1.stats.batchStatements <= D1_MAX_BATCH_QUERIES);
  assert.equal(f.queueWakes.length, 0);
  assert.equal(f.bucket.putCalls, 0); // No visibility change -> no R2 write.

  const row = f.read("events", `WHERE id = '${EVENT_ID}'`)[0];
  assert.equal(row.title, "Staff Renamed");
  assert.equal(row.explanation, "Staff Explanation");
  assert.equal(row.visibility_status, "public"); // Denied section unchanged!
  assert.ok(row.updated_at > f.timestamp);
});

test("SA-023 admin visibility transition (public -> private): R2 fence pre-commit before D1 batch, strictly 3 pre-reads, wake=0", async () => {
  const f = setup({ visibility: "public" });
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
    res = await f.request(EVENT_ID, {
      id: EVENT_ID,
      title: "Hidden Event",
      visibility_status: "private",
      revision: String(f.timestamp),
    });
  } finally {
    globalThis.caches = oldCaches;
  }

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, {
    ok: true,
    eventId: EVENT_ID,
    pendingPublicReflection: true,
  });

  assert.equal(f.d1.stats.preReads, 3, JSON.stringify(f.d1.stats.queries));
  assert.equal(f.d1.stats.batches, 1);
  assert.equal(f.queueWakes.length, 0);
  assert.deepEqual(f.timeline.slice(0, 4), ["r2.get", "r2.put:1", "r2.get", "d1.batch"]);

  const row = f.read("events", `WHERE id = '${EVENT_ID}'`)[0];
  assert.equal(row.visibility_status, "private");
  const fence = f.read("public_visibility_fences", `WHERE entity_id = '${EVENT_ID}'`)[0];
  assert.ok(fence);
  assert.equal(fence.state, "blocked");
  assert.equal(
    f.bucket.manifest.entities.find((e) => e.entity_id === EVENT_ID).fence_token,
    fence.fence_token,
  );
  assert.ok(deletedCacheUrls.some((u) => u.includes(encodeURIComponent(`events/${EVENT_ID}.json`))));
});

test("SA-023 D1 batch failure after visibility transition rolls back D1 and compensates R2 fence", async () => {
  const f = setup({ visibility: "public", failBatch: true });
  const oldError = console.error;
  console.error = () => {};
  let res;
  try {
    res = await f.request(EVENT_ID, {
      id: EVENT_ID,
      title: "Will Fail",
      visibility_status: "private",
      revision: String(f.timestamp),
    });
  } finally {
    console.error = oldError;
  }

  assert.equal(res.status, 500);
  assert.equal(f.d1.stats.preReads, 3);
  assert.equal(f.d1.stats.batches, 1);
  assert.equal(f.read("events", `WHERE id = '${EVENT_ID}'`)[0].visibility_status, "public");
  assert.equal(f.read("public_visibility_fences").length, 0);
  assert.equal(f.bucket.manifest.entities.length, 0);
});

test("SA-023 stage question reconciliation (obsolete delete + answer delete + insert) in 3 pre-reads and 1 atomic batch", async () => {
  const f = setup({
    visibility: "private",
    seedStageQuestion: true,
    seedStageAnswer: true,
  });
  const oldCaches = globalThis.caches;
  globalThis.caches = { default: { delete: async () => true } };
  let res;
  try {
    res = await f.request(EVENT_ID, {
      id: EVENT_ID,
      title: "Stage Q Updated",
      visibility_status: "private",
      revision: String(f.timestamp),
      // Replace old `stage_permission` with new `stage_permission_2`.
      custom_questions_present: "1",
      custom_question_id: ["stage_permission_2"],
      custom_question_enabled: ["1"],
      custom_question_required: ["1"],
      custom_question_label: ["New Stage Check"],
      custom_question_description: ["New desc"],
      custom_question_placeholder: ["New placeholder"],
    });
  } finally {
    globalThis.caches = oldCaches;
  }

  assert.equal(res.status, 200);
  assert.equal(f.d1.stats.preReads, 3, JSON.stringify(f.d1.stats.queries));
  assert.equal(f.d1.stats.batches, 1);
  assert.ok(f.d1.stats.preReads + f.d1.stats.batchStatements <= D1_MAX_BATCH_QUERIES);
  assert.equal(f.queueWakes.length, 0);

  // Obsolete stage question AND its answer deleted atomically; new question inserted.
  assert.equal(f.read("video_custom_answers", "WHERE question_id = 'ecq_stage_old'").length, 0);
  assert.equal(f.read("event_custom_questions", "WHERE id = 'ecq_stage_old'").length, 0);
  const questions = f.read("event_custom_questions", `WHERE event_id = '${EVENT_ID}'`);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].question_key, "stage_permission_2");
  assert.equal(questions[0].label, "New Stage Check");
  assert.equal(questions[0].required, 1);

  const audits = f.read("audit_logs", "ORDER BY created_at, id");
  assert.ok(audits.some((a) => a.context === "event-update:removed-stage-question-answer" && a.operation === "DELETE"));
  assert.ok(audits.some((a) => a.context === "event-update:removed-stage-question" && a.operation === "DELETE"));
  assert.ok(audits.some((a) => a.context === "event-update:stage-question" && a.operation === "CREATE"));

  console.log("SA-023 stage-reconcile D1 counters:", JSON.stringify({
    preReads: f.d1.stats.preReads,
    batches: f.d1.stats.batches,
    batchStatements: f.d1.stats.batchStatements,
    totalStatements: f.d1.stats.preReads + f.d1.stats.batchStatements,
  }));
});

test("SA-023 general custom question reconciliation (replace old with new) in 3 pre-reads and 1 atomic batch", async () => {
  const f = setup({
    visibility: "private",
    seedGeneralQuestion: true,
  });
  const oldCaches = globalThis.caches;
  globalThis.caches = { default: { delete: async () => true } };
  let res;
  try {
    res = await f.request(EVENT_ID, {
      id: EVENT_ID,
      title: "General Q Updated",
      visibility_status: "private",
      revision: String(f.timestamp),
      general_custom_questions_present: "1",
      general_custom_question_key: ["credit_memo"],
      general_custom_question_enabled: ["1"],
      general_custom_question_required: ["1"],
      general_custom_question_type: ["text"],
      general_custom_question_label: ["Credit Memo"],
      general_custom_question_description: [""],
      general_custom_question_placeholder: [""],
      general_custom_question_options: [""],
    });
  } finally {
    globalThis.caches = oldCaches;
  }

  assert.equal(res.status, 200);
  assert.equal(f.d1.stats.preReads, 3, JSON.stringify(f.d1.stats.queries));
  assert.equal(f.d1.stats.batches, 1);

  assert.equal(f.read("event_custom_questions", "WHERE id = 'ecq_gen_old'").length, 0);
  const questions = f.read("event_custom_questions", `WHERE event_id = '${EVENT_ID}'`);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].question_key, "credit_memo");
  assert.equal(questions[0].label, "Credit Memo");
});

test("SA-023 regression: commit-time delegated permission verification rolls back atomically on concurrent revoke", async () => {
  const f = setup({
    visibility: "private",
    staffPreset: "custom",
    staffKeys: ["event.basic"],
    beforeBatch: (sqlite) => {
      sqlite
        .prepare("DELETE FROM event_staff WHERE event_id = ?")
        .run(EVENT_ID);
    },
  });
  const oldCaches = globalThis.caches;
  globalThis.caches = { default: { delete: async () => true } };
  let res;
  try {
    res = await f.request(
      EVENT_ID,
      {
        id: EVENT_ID,
        title: "Should Roll Back",
        visibility_status: "private",
        revision: String(f.timestamp),
      },
      { cookie: COOKIE_STAFF },
    );
  } finally {
    globalThis.caches = oldCaches;
  }

  assert.equal(res.status, 500);
  const [ev] = f.read("events", `WHERE id = '${EVENT_ID}'`);
  assert.notEqual(ev.title, "Should Roll Back");
  assert.equal(f.read("audit_logs").length, 0);
});

test("SA-023 regression: staffJsonExpr LIMIT 101 fails closed with 503 and zero writes", async () => {
  const f = setup({
    visibility: "private",
    staffPreset: "custom",
    staffKeys: ["event.basic"],
  });
  for (let i = 0; i < 101; i++) {
    const xid = `x_staff_cap_${i}`;
    insert(f.sqlite, "x_users", {
      id: xid,
      x_name: `Staff Cap ${i}`,
      approval_status: "approved",
    });
    insert(f.sqlite, "x_user_account_links", {
      auth_user_id: STAFF_ID,
      x_user_id: xid,
      link_role: "owner",
      created_at: f.timestamp,
    });
    insert(f.sqlite, "event_staff", {
      id: `es_cap_${i}`,
      event_id: EVENT_ID,
      x_user_id: xid,
      display_name: `Staff Cap ${i}`,
      permission_preset: "custom",
      custom_permission_keys_json: JSON.stringify(["event.basic"]),
      created_at: f.timestamp,
      updated_at: f.timestamp,
    });
  }
  const res = await f.request(
    EVENT_ID,
    {
      id: EVENT_ID,
      title: "Oversized Staff Authority",
      visibility_status: "private",
      revision: String(f.timestamp),
    },
    { cookie: COOKIE_STAFF },
  );

  assert.equal(res.status, 503);
  assert.equal(f.d1.stats.batches, 0);
  const [ev] = f.read("events", `WHERE id = '${EVENT_ID}'`);
  assert.notEqual(ev.title, "Oversized Staff Authority");
});

test("SA-023 regression: general question and answer deletion chunks stay within D1 100-bind limit", async () => {
  const f = setup({
    visibility: "private",
  });
  for (let i = 0; i < 18; i++) {
    insert(f.sqlite, "event_custom_questions", {
      id: `ecq_gen_bulk_${i}`,
      event_id: EVENT_ID,
      question_key: `bulk_q_${i}`,
      label: `Bulk Q ${i}`,
      description: `Desc ${i}`,
      type: "text",
      required: 0,
      options_json: null,
      placeholder: `Placeholder ${i}`,
      max_length: 200,
      sort_order: i,
      is_active: 1,
      visibility: "review",
      created_at: f.timestamp,
      updated_at: f.timestamp,
    });
  }
  for (let i = 0; i < 20; i++) {
    const vid = `vid_bulk_${i}`;
    const ytId = `bulk${String(i).padStart(7, "0")}`;
    insert(f.sqlite, "videos", {
      id: vid,
      youtube_video_id: ytId,
      submitted_by_user_id: ADMIN_ID,
      creator_display_name: "Creator",
      title: `Bulk Video ${i}`,
      primary_event_id: EVENT_ID,
      visibility_status: "public",
      created_at: f.timestamp,
      updated_at: f.timestamp,
    });
    insert(f.sqlite, "video_custom_answers", {
      video_id: vid,
      event_id: EVENT_ID,
      question_id: `ecq_gen_bulk_${i % 18}`,
      answer_text: `Answer ${i}`,
      answer_json: null,
      created_at: f.timestamp,
      updated_at: f.timestamp,
    });
  }

  const oldCaches = globalThis.caches;
  globalThis.caches = { default: { delete: async () => true } };
  let res;
  try {
    res = await f.request(EVENT_ID, {
      id: EVENT_ID,
      title: "Bulk Delete General Q",
      visibility_status: "private",
      revision: String(f.timestamp),
      general_custom_questions_present: "1",
    });
  } finally {
    globalThis.caches = oldCaches;
  }

  assert.equal(res.status, 200);
  assert.equal(f.d1.stats.batches, 1);
  assert.ok(
    f.d1.stats.maxBatchParams <= 100,
    `expected every batch statement <= 100 binds, got ${f.d1.stats.maxBatchParams}`,
  );
  assert.equal(f.read("event_custom_questions", `WHERE event_id = '${EVENT_ID}'`).length, 0);
  assert.equal(f.read("video_custom_answers", `WHERE event_id = '${EVENT_ID}'`).length, 0);
});

test("SA-023 regression: EventUpdateBodySchema and EventUpdateFormBodySchema align with updateRoute revision and partial payloads", () => {
  const numRev = EventUpdateBodySchema.safeParse({
    id: EVENT_ID,
    revision: 1700000000,
  });
  assert.equal(numRev.success, true);
  assert.equal(numRev.data.revision, 1700000000);

  const strRev = EventUpdateBodySchema.safeParse({
    id: EVENT_ID,
    revision: "1700000000",
  });
  assert.equal(strRev.success, true);
  assert.equal(strRev.data.revision, 1700000000);

  const formWithNumRev = EventUpdateFormBodySchema.safeParse({
    id: EVENT_ID,
    revision: 1700000000,
    title: "Updated",
    general_custom_question_key: ["k1"],
  });
  assert.equal(formWithNumRev.success, true);

  for (const badRevision of ["", "   ", false, true, null, 1.5, -1, "abc"]) {
    const bad = EventUpdateBodySchema.safeParse({
      id: EVENT_ID,
      revision: badRevision,
    });
    assert.equal(bad.success, false, `expected revision ${JSON.stringify(badRevision)} to fail`);
  }
});
