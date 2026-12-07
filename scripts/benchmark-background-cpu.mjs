#!/usr/bin/env node
/**
 * MIG-0609 U01. LOCAL ONLY. No deployment, account API, remote D1 or R2.
 * Workerd V8 profiler samples (not wall time) are used for CPU.
 * The wrapper blocks ALL outbound fetches before importing a worker entry.
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { aggregate, judge, MIN_SAMPLES, summarize } from "./benchmark-api-cpu.mjs";
import { materializeD1CompatibleMigrations } from "./d1-migration-compat.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BUDGET_MS = 8;
export const FIXED_TIME = 1760000000000;
export const WORKERS = Object.freeze([
  { id: "content", entry: "workers/content-jobs/index.ts", cron: "15 * * * *", queue: "flamenode-static-rebuild-wake", wakeKind: "static_rebuild_available" },
  { id: "fast", entry: "workers/fast-jobs/index.ts", cron: "0 * * * *", queue: "flamenode-notification-wake", wakeKind: "notification_available" },
  { id: "sync", entry: "workers/sync-jobs/index.ts", cron: "7,52 * * * *", queue: "flamenode-youtube-sync-wake", wakeKind: "youtube_sync_pending" },
]);
export const plan = () => WORKERS.flatMap(w => [
  { id: w.id + ".scheduled", worker: w.id, kind: "scheduled", cron: w.cron, inputMax: 1 },
  { id: w.id + ".queue", worker: w.id, kind: "queue", queue: w.queue, wakeKind: w.wakeKind, inputMax: 10 },
]);

// ---------------------------------------------------------------------------------------------
// U02 named per-job fixtures. Each job runs the CURRENT job function directly inside the wrapper
// (no job code is edited) against a freshly seeded LOCAL D1/R2/KV before EVERY sample.
// `run` is inlined into the wrapper; `seed(kind)` -> seed spec; `check(kind, result)` proves the
// job really processed the seeded input (an empty/skipped run is NOT a valid measurement).
// ---------------------------------------------------------------------------------------------
export const seedNow = () => Math.floor(Date.now() / 1000);
/** Tables any fixture may touch. Cleared (FK-deferred) before every seed so jobs never see each other's rows. */
export const RESET_TABLES = Object.freeze([
  "public_page_renders", "notification_outbox", "spreadsheet_import_runs", "event_youtube_playlist_sync_runs",
  "event_youtube_playlist_items", "event_youtube_playlist_sync", "audit_logs", "slots",
  "video_youtube_metadata", "static_rebuild_queue", "static_artifacts", "videos", "events", "x_identity_requests",
  "x_user_account_links", "x_user_aliases", "x_users", "worker_leases", "external_api_quota_usage",
  "system_settings", "public_build_state", "user",
]);
/** Multi-row INSERT without a payload: rows i = 1..n come from a recursive CTE; extra binds follow n. */
export function gen(n, table, columns, exprs, ...binds) {
  return ["WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO " +
    table + " (" + columns.join(", ") + ") SELECT " + exprs.join(", ") + " FROM n", n, ...binds];
}
const benchUser = ["INSERT INTO \"user\" (id, name, discord_id, is_notification_enabled) VALUES ('bench-user', 'Bench user', '900000000000000001', 1)"];
const seedBase = (spec = {}) => ({ clearTables: [...RESET_TABLES], ...spec, sql: [benchUser, ...(spec.sql ?? [])] });
const NONCE = "printf('%08x-0000-0000-0000-%012x', i, i)";
const HEX64 = "printf('%064x', i)";
const ONE = kind => (kind === "normal" ? 1 : 0);

// Heaviest of the 7 whole-catalogue targets probed on 300 public videos (search_index 674 ms vs 100-208 ms for the rest).
const REBUILD_NORMAL_TARGET = ["list_recent", "global"], REBUILD_LIMIT_TARGET = ["search_index", "global"];
export const JOBS = Object.freeze([
  {
    id: "cache-cleanup", worker: "content", label: "OpenNext incremental cache cleanup", limit: 200,
    modules: ["workers/cleanup/incrementalCache.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/cleanup/incrementalCache.ts'); return await m.cleanupIncrementalCache({ R2: env.R2, KV: env.KV }, undefined, Date.now() + 31 * 86400000); }",
    seed: kind => seedBase({
      clearR2: "incremental-cache/", kv: { "cleanup:incremental-cache:v1": null },
      r2Count: kind === "limit" ? 201 : kind === "invalid" ? 10 : 1,
      r2Prefix: "incremental-cache/bench/", r2Hex: kind !== "invalid", r2Suffix: kind === "invalid" ? ".txt" : ".cache",
    }),
    check: (kind, r) => Boolean(r) && r.skipped === false && (kind === "invalid" ? r.deleted === 0 && r.scanned === 10
      : kind === "limit" ? r.deleted === 200 && r.scanned === 200 && r.hasMore === true : r.deleted === 1 && r.scanned === 1),
  },
  {
    id: "audit-cleanup", worker: "content", label: "Retention / audit cleanup", limit: 500,
    modules: ["workers/cleanup/index.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/cleanup/index.ts'); return await m.runCleanupWithRetry(env); }",
    seed: (kind, now = seedNow()) => {
      const n = kind === "limit" ? 600 : 1;
      const old = now - 400 * 86400;
      // invalid = rows that match NO retention predicate (too new / wrong status) and a corrupt retention setting.
      const bad = kind === "invalid";
      const sql = [["INSERT INTO events (id, title) VALUES ('bench-event', 'Bench event')"],
        ["INSERT INTO system_settings (id, audit_compact_after_days) VALUES ('default', ?)", bad ? -5 : 30]];
      const outboxAt = bad ? now : old;
      sql.push(gen(n, "notification_outbox", ["id", "recipient_user_id", "type", "payload_json", "status", "created_at"],
        ["'sent-' || i", "'bench-user'", "'dm'", "'{}'", "'sent'", "?"], outboxAt));
      sql.push(gen(n, "notification_outbox", ["id", "recipient_user_id", "type", "payload_json", "status", "created_at"],
        ["'failed-' || i", "'bench-user'", "'dm'", "'{}'", "'failed'", "?"], outboxAt));
      sql.push(gen(n, "spreadsheet_import_runs", ["nonce", "operator_user_id", "table_name", "mode", "payload_hash", "schema_fingerprint", "expires_at", "consumed_at", "created_at"],
        [NONCE, "'bench-user'", "'videos'", "'insert'", HEX64, HEX64, "?", bad ? "NULL" : "?", "?"], ...(bad ? [now + 86400, now - 10] : [old + 10, old + 5, old])));
      sql.push(gen(n, "event_youtube_playlist_sync_runs", ["run_id", "event_id", "playlist_id", "trigger", "dispatch_source", "status", "started_at", "created_at"],
        ["'stale-' || i", "'bench-event'", "'PLbench'", "'scheduled'", "'cron'", bad ? "'succeeded'" : "'running'", "?", "?"], bad ? now : old, bad ? now : old));
      sql.push(gen(n, "event_youtube_playlist_sync_runs", ["run_id", "event_id", "playlist_id", "trigger", "dispatch_source", "status", "started_at", "finished_at", "created_at"],
        ["'done-' || i", "'bench-event'", "'PLbench'", "'scheduled'", "'cron'", "'succeeded'", "?", bad ? "NULL" : "?", "?"], ...(bad ? [now, now] : [old, old, old])));
      sql.push(gen(n, "audit_logs", ["id", "table_name", "target_id", "operation", "actor_user_id", "restore_status", "expires_at", "created_at"],
        ["'restorable-' || i", "'videos'", "'v'", "'UPDATE'", "'bench-user'", bad ? "'not_restorable'" : "'restorable'", bad ? "NULL" : "?", "?"], ...(bad ? [now] : [old, now])));
      sql.push(gen(n, "audit_logs", ["id", "table_name", "target_id", "operation", "actor_user_id", "expires_at", "created_at"],
        ["'expired-' || i", "'videos'", "'v'", "'UPDATE'", "'bench-user'", bad ? "NULL" : "?", "?"], ...(bad ? [now] : [old, now])));
      sql.push(gen(n, "audit_logs", ["id", "table_name", "target_id", "operation", "before_json", "actor_user_id", "created_at"],
        ["'compact-' || i", "'videos'", "'v'", "'UPDATE'", bad ? "NULL" : "'{\"title\":\"before\"}'", "'bench-user'", "?"], bad ? now : old));
      return seedBase({ sql });
    },
    // normal/limit: every retention statement must change rows (limit: each statement capped at 500).
    check: (kind, r) => Boolean(r) && r.processed === 1 && r.failed === 0 && r.retry_count === 0 &&
      (kind === "invalid" ? r.d1_changes === 0 : kind === "limit" ? r.d1_changes === 4000 : r.d1_changes === 10),
  },
  {
    id: "slot-reminders", worker: "fast", label: "Slot deadline reminders", limit: 50,
    modules: ["workers/notification-dispatcher/reminders.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/notification-dispatcher/reminders.ts'); return { enqueued: await m.enqueueSlotDeadlineReminders({ ...env, NEXT_PUBLIC_SITE_URL: 'https://bench.example.com' }) }; }",
    seed: kind => {
      const n = kind === "limit" ? 60 : 1;
      const now = seedNow();
      const qualifies = kind !== "invalid"; // invalid: deadline already passed + notifications disabled
      return seedBase({ sql: [
        gen(n, "\"user\"", ["id", "name", "is_notification_enabled"], ["'rem-user-' || i", "'Reminder user ' || i", qualifies ? "1" : "0"]),
        gen(n, "events", ["id", "title", "visibility_status", "entry_start_time", "entry_end_time"],
          ["'rem-event-' || i", "'Reminder event ' || i", "'public'", "?", "?"], now - 86400, qualifies ? now + 3600 * 12 + 0 : now - 60),
        gen(n * 2, "slots", ["id", "event_id", "reserved_by_user_id", "status", "start_time"],
          ["'rem-slot-' || i", "'rem-event-' || ((i + 1) / 2)", "'rem-user-' || ((i + 1) / 2)", "'reserved'", "?"], now + 86400 * 3),
      ] });
    },
    check: (kind, r) => Boolean(r) && (kind === "invalid" ? r.enqueued === 0 : kind === "limit" ? r.enqueued === 50 : r.enqueued === 1),
  },
  {
    id: "score-recalc", worker: "sync", label: "Score recalculation", limit: 150,
    modules: ["workers/score-recalc/index.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/score-recalc/index.ts'); return await m.recalcScoreBatch(env); }",
    seed: (kind, now = seedNow()) => {
      const n = kind === "limit" ? 200 : 1;
      const visible = kind !== "invalid"; // invalid: not public -> not eligible
      return seedBase({ sql: [
        gen(n, "videos", ["id", "submitted_by_user_id", "creator_display_name", "title", "visibility_status", "scheduled_time", "app_like_count", "updated_at"],
          ["'score-video-' || i", "'bench-user'", "'Creator'", "'Video ' || i", visible ? "'public'" : "'pending'", "? - i * 3600", "i % 7", "?"], now - 86400, now - 100),
        gen(n, "video_youtube_metadata", ["video_id", "view_count", "sync_status", "updated_at"], ["'score-video-' || i", "i * 11", "'synced'", "?"], now - 90),
      ] });
    },
    check: (kind, r) => Boolean(r) && r.failed === 0 && (kind === "invalid" ? r.processed === 0 && r.skipped === 1
      : kind === "limit" ? r.processed === 150 : r.processed === 1),
  },

  {
    id: "page-render-recovery", worker: "fast", label: "Pending page render recovery (local doorbells)", limit: 5,
    expectedD1: 1,
    modules: ["workers/fast-jobs/index.ts"],
    // The producer is a local recorder, never a provisioned Queue. Run the
    // exact Cron stage with a binding, unlike the generic scheduled fixture.
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/fast-jobs/index.ts'); const doorbells = []; const result = await m.runPageRenderRecoveryStage({ DB: env.DB, PAGE_RENDER_QUEUE: { async send(body) { if (doorbells.length >= 5) throw Error('page render recovery cap exceeded'); doorbells.push(body); } } }); return { ...result, doorbells }; }",
    seed: kind => seedBase({ sql: [
      // Complete row sorts before every pending row. The stage must skip it
      // even though its timestamps look pending (version, not time, wins).
      ["INSERT INTO public_page_renders (entity, entity_id, requested_at, rendered_at, request_version, rendered_version) VALUES ('video','pr-complete',0,-1,2,2)"],
      ...(kind === "invalid" ? [] : [gen(kind === "limit" ? 6 : 1, "public_page_renders",
        ["entity","entity_id","requested_at","rendered_at","request_version","rendered_version"],
        ["CASE i % 3 WHEN 1 THEN 'video' WHEN 2 THEN 'user' ELSE 'event' END",
          "'pr-bench-' || i", "i", "i + 100", "2", "1"])]),
    ] }),
    check: (kind, r) => {
      const n = kind === "invalid" ? 0 : kind === "limit" ? 5 : 1;
      return Boolean(r) && r.processed === n && r.skipped === (n === 0 ? 1 : 0) &&
        Array.isArray(r.doorbells) && r.doorbells.length === n &&
        Array.from({ length: n }, (_, i) => i).every(i => {
          const message = r.doorbells[i];
          return message !== null && typeof message === "object" && Object.keys(message).length === 3 &&
            message.type === "render-page" && message.kind === ["video", "user", "event"][i % 3] &&
            message.id === "pr-bench-" + (i + 1);
        });
    },
  },
  {
    id: "notification-dispatch", worker: "fast", label: "Notification lease recovery + Discord DM dispatch", limit: 6,
    modules: ["workers/notification-dispatcher/dispatch.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/notification-dispatcher/dispatch.ts'); return await m.processNotificationQueue({ ...env, DISCORD_BOT_TOKEN: 'bench-bot-token' }); }",
    seed: kind => {
      // Unique discord ids per seed: the dispatcher caches DM channels in memory, so reusing ids
      // would silently skip the "open DM channel" request and under-measure the worst case.
      const tag = String(Math.floor(Math.random() * 1e9)).padStart(9, "0");
      const now = seedNow();
      const rows = kind === "limit" ? 8 : 1;
      const leases = kind === "limit" ? 6 : 0;
      const bad = kind === "invalid"; // payload is not a Discord message body -> permanent failure, 0 external requests
      const total = rows + leases;
      return seedBase({ sql: [
        gen(total, "\"user\"", ["id", "name", "discord_id", "is_notification_enabled"], ["'nd-user-' || i", "'Notify ' || i", "? || printf('%09d', i)", "1"], "7" + tag),
        gen(rows, "notification_outbox", ["id", "recipient_user_id", "type", "payload_json", "delivery_route", "status", "created_at"],
          ["'nd-pending-' || i", "'nd-user-' || i", "'dm'", bad ? "'not json'" : "'{\"content\":\"FlameNode bench notification\"}'", "'dm'", "'pending'", "? + i"], now - 600),
        ...(leases > 0 ? [gen(leases, "notification_outbox", ["id", "recipient_user_id", "type", "payload_json", "delivery_route", "status", "attempt_count", "lease_token", "lease_expires_at", "processing_started_at", "created_at"],
          ["'nd-lease-' || i", "'nd-user-' || (CAST(? AS INTEGER) + i)", "'dm'", "'{\"content\":\"lease bench\"}'", "'dm'", "'processing'", "1", "'old-lease'", "?", "?", "?"], rows, now - 3600, now - 4000, now - 5000)] : []),
      ] });
    },
    check: (kind, r) => Boolean(r) && (kind === "invalid" ? r.failed === 1 && r.processed === 0 && r.external_api_calls === 0
      : kind === "limit" ? r.processed === 6 && r.failed === 0 && r.external_api_calls === 12
        : r.processed === 1 && r.failed === 0 && r.external_api_calls === 2),
  },
  {
    id: "youtube-sync", worker: "sync", label: "YouTube metadata sync (scheduled)", limit: 200,
    modules: ["workers/youtube-sync/index.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/youtube-sync/index.ts'); const r = await m.syncBatch({ ...env, YOUTUBE_API_KEY: 'bench-api-key' }, undefined, undefined, { mode: 'scheduled_only', includePending: true }); return { processed: r.processed, failed: r.failed, skipped: r.skipped, external_api_calls: r.external_api_calls, d1_changes: r.d1_changes, quota_stopped: r.quota_stopped, changed: r.changed_video_ids.length }; }",
    seed: kind => {
      const n = kind === "limit" ? 200 : 1;
      const now = seedNow();
      const ytId = kind === "invalid" ? "'missing-' || printf('%011d', i)" : "printf('yt%09d', i)"; // invalid: API returns no item
      return seedBase({ kv: { "external-api:youtube:quota-cooldown-until": null }, sql: [
        gen(n, "videos", ["id", "submitted_by_user_id", "creator_display_name", "title", "visibility_status", "youtube_video_id", "scheduled_time", "updated_at"],
          ["'yt-video-' || i", "'bench-user'", "'Creator'", "'Video ' || i", "'public'", ytId, "? - i", "?"], now - 86400, now - 100),
        // first half pending, second half synced 2 days ago (default scheduled lane) when n is large.
        gen(n, "video_youtube_metadata", ["video_id", "sync_status", "synced_at", "view_count", "updated_at"],
          ["'yt-video-' || i", "CASE WHEN i * 2 <= " + n + " OR " + n + " = 1 THEN 'pending' ELSE 'synced' END", "CASE WHEN i * 2 <= " + n + " OR " + n + " = 1 THEN NULL ELSE ? END", "5", "?"], now - 2 * 86400, now - 2 * 86400),
      ] });
    },
    check: (kind, r) => Boolean(r) && r.failed === 0 && r.quota_stopped === false && (kind === "limit"
      ? r.processed === 200 && r.external_api_calls === 4 : r.processed === 1 && r.external_api_calls === 1),
  },
  {
    id: "youtube-blocked-recheck", worker: "sync", label: "Blocked (private/missing) YouTube recheck", limit: 10,
    modules: ["workers/youtube-sync/index.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/youtube-sync/index.ts'); const r = await m.syncBatch({ ...env, YOUTUBE_API_KEY: 'bench-api-key' }, undefined, undefined, { mode: 'blocked_recheck_only' }); return { processed: r.processed, failed: r.failed, skipped: r.skipped, external_api_calls: r.external_api_calls, d1_changes: r.d1_changes, quota_stopped: r.quota_stopped }; }",
    seed: kind => {
      const n = kind === "limit" ? 14 : 1;
      const now = seedNow();
      // invalid = blocked rows that were rechecked within the last week -> not due -> nothing to fetch.
      const checkedAt = kind === "invalid" ? now - 3600 : now - 8 * 86400;
      return seedBase({ kv: { "external-api:youtube:quota-cooldown-until": null }, sql: [
        gen(n, "videos", ["id", "submitted_by_user_id", "creator_display_name", "title", "visibility_status", "youtube_video_id", "updated_at"],
          ["'yb-video-' || i", "'bench-user'", "'Creator'", "'Blocked ' || i", "'public'", "printf('yb%09d', i)", "?"], now - 9 * 86400),
        gen(n, "video_youtube_metadata", ["video_id", "youtube_privacy_status", "youtube_availability_status", "sync_status", "synced_at", "updated_at"],
          ["'yb-video-' || i", "'private'", "'private'", "'failed'", "?", "?"], checkedAt, checkedAt),
      ] });
    },
    check: (kind, r) => Boolean(r) && r.failed === 0 && (kind === "invalid" ? r.processed === 0 && r.skipped === 1 && r.external_api_calls === 0
      : kind === "limit" ? r.processed === 10 && r.external_api_calls === 1 : r.processed === 1 && r.external_api_calls === 1),
  },
  {
    id: "ga4-ranking", worker: "sync", label: "GA4 trending ranking sync", limit: 200,
    modules: ["workers/ga-analytics/sync.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/ga-analytics/sync.ts'); const r = await m.syncGa4Trending({ ...env, GA4_SYNC_ENABLED: '1', GA4_PROPERTY_ID: '123456789', GA4_SERVICE_ACCOUNT_EMAIL: 'bench@bench.iam.gserviceaccount.com', GA4_SERVICE_ACCOUNT_PRIVATE_KEY: globalThis.__ga4?.pem ?? '' }); return { processed: r.processed, failed: r.failed, skipped: r.skipped, external_api_calls: r.external_api_calls }; }",
    seed: kind => {
      // limit: 1000 public videos, every one with 4 GA4 date-range rows -> ranking truncates to the 200-item cap.
      const n = kind === "limit" ? 1000 : 1;
      const now = seedNow();
      return seedBase({ kv: { "ga4:access-token:v1": null }, clearR2: "analytics/", ga4: { videos: n, unknown: kind === "invalid" },
        sql: [gen(n, "videos", ["id", "submitted_by_user_id", "creator_display_name", "title", "visibility_status", "scheduled_time", "updated_at"],
          ["'ga-video-' || i", "'bench-user'", "'Creator'", "'GA video ' || i", "'public'", "? - i", "?"], now - 86400, now - 100)] });
    },
    check: (kind, r) => Boolean(r) && r.failed === 0 && r.skipped === 0 && (kind === "limit" ? r.processed === 200
      : kind === "invalid" ? r.processed === 0 : r.processed === 1),
  },
  {
    id: "daily-top-enqueue", worker: "content", label: "Daily nostalgic top shuffle enqueue (G18)", limit: 1,
    modules: ["workers/json-generator/rebuild.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/json-generator/rebuild.ts'); const added = await m.ensureDailyTopNostalgicShuffle(env); const row = await env.DB.prepare(\"SELECT COUNT(*) AS n FROM static_rebuild_queue WHERE target_type = 'top_nostalgic'\").first(); return { added, queued: row?.n ?? 0 }; }",
    seed: kind => seedBase({ kv: { "static:top_nostalgic_shuffle_day": kind === "invalid" ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date()) : null }, sql: [] }),
    // invalid = today's shuffle was already recorded -> job must be a no-op.
    check: (kind, r) => Boolean(r) && (kind === "invalid" ? r.added === 0 && r.queued === 0 : r.added === 1 && r.queued === 1),
  },
  {
    id: "x-slot-bind-recovery", worker: "content", label: "X ID slot bind recovery", limit: 5,
    modules: ["workers/content-jobs/xIdSlotBindRecovery.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/content-jobs/xIdSlotBindRecovery.ts'); return await m.reconcilePendingXIdSlotBinds({ DB: env.DB }, undefined, { d1_changes: 0 }); }",
    seed: kind => {
      // limit = the CURRENT caps: 5 requests x 30 slots (X_ID_SLOT_BIND_RECOVERY_REQUEST_LIMIT / _SLOT_LIMIT).
      // invalid = approved request whose X ID has no approved x_users row -> no bind target -> completes with 0 bound.
      const requests = kind === "limit" ? 5 : 1, perRequest = kind === "limit" ? 30 : 1;
      const now = seedNow();
      const approved = kind !== "invalid";
      return seedBase({ sql: [
        ["INSERT INTO events (id, title, visibility_status) VALUES ('sb-event-1', 'Bind 1', 'public'), ('sb-event-2', 'Bind 2', 'public'), ('sb-event-3', 'Bind 3', 'public')"],
        gen(requests, "\"user\"", ["id", "name"], ["'xb-user-' || i", "'Bind user ' || i"]),
        gen(requests, "x_users", ["id", "x_name", "approval_status"], ["'xid' || i", "'X name ' || i", approved ? "'approved'" : "'pending'"]),
        gen(requests, "x_identity_requests", ["id", "request_type", "requested_by_auth_user_id", "requested_x_id", "status", "slot_bind_status", "slot_bind_attempt_count", "requested_at", "updated_at"],
          ["'xr-' || i", "'new_link'", "'xb-user-' || i", "'xid' || i", "'approved'", "'pending'", "0", "?", "?"], now - 600, now - 300),
        gen(requests, "x_user_account_links", ["x_user_id", "auth_user_id"], ["'xid' || i", "'xb-user-' || i"]),
        gen(requests * perRequest, "slots", ["id", "event_id", "reserved_by_user_id", "reserved_x_id_snapshot", "status", "start_time", "sort_order"],
          ["'sb-slot-' || i", "'sb-event-' || (((i - 1) % " + perRequest + ") / 10 + 1)", "'xb-user-' || ((i - 1) / " + perRequest + " + 1)", "'xid' || ((i - 1) / " + perRequest + " + 1)", "'reserved'", "? + i * 60", "i"], now + 86400),
      ] });
    },
    check: (kind, r) => Boolean(r) && r.failed === 0 && (kind === "limit" ? r.processed === 5 && r.completed === 5 && r.bound === 150
      : kind === "invalid" ? r.processed === 1 && r.completed === 1 && r.bound === 0 : r.processed === 1 && r.completed === 1 && r.bound === 1),
  },
  {
    id: "static-rebuild-queue", worker: "content", label: "Static rebuild queue processing (retired by MIG-0907)", limit: 1,
    modules: ["workers/json-generator/queue.ts", "workers/shared/rebuildEnvironment.ts"],
    run: "async (env, ctx, kind, imp) => { const q = await imp('workers/json-generator/queue.ts'); const re = await imp('workers/shared/rebuildEnvironment.ts'); const r = await q.processStaticRebuildQueue(re.rebuildEnvironment(env)); return { processed: r.processed, failed: r.failed, skipped: r.skipped, d1_changes: r.d1_changes, hasMore: r.hasMore }; }",
    seed: kind => {
      // CURRENT cap = MAX_QUEUE_ITEMS_PER_RUN = 1 row per run. normal = one small 'list_recent' row (3 videos);
      // limit = the heaviest probed single target ('search_index') over 300 public videos; invalid = unknown target_type.
      const videos = kind === "limit" ? 300 : 3;
      const now = seedNow();
      const target = kind === "limit" ? REBUILD_LIMIT_TARGET : kind === "invalid" ? ["no_such_target", "x"] : REBUILD_NORMAL_TARGET;
      return seedBase({ clearR2: "", r2Json: { "youtube/related-blocklist.v1.json": JSON.stringify({ schema_version: 1, generated_at: now, blocked: {} }) }, sql: [
        gen(videos, "videos", ["id", "submitted_by_user_id", "creator_display_name", "title", "visibility_status", "youtube_video_id", "scheduled_time", "updated_at"],
          ["'reb-video-' || i", "'bench-user'", "'Creator'", "'Rebuild video ' || i", "'public'", "printf('rb%09d', i)", "? - i * 60", "?"], now - 86400, now - 100),
        gen(videos, "video_youtube_metadata", ["video_id", "sync_status", "synced_at", "view_count", "duration_seconds", "youtube_privacy_status", "updated_at"],
          ["'reb-video-' || i", "'synced'", "?", "i * 3", "200", "'public'", "?"], now - 90, now - 90),
        ["INSERT INTO static_rebuild_queue (id, target_type, target_id, reason, priority, status, created_at, updated_at) VALUES ('reb-q-1', ?, ?, 'bench', 'high', 'pending', ?, ?)", target[0], target[1], now - 10, now - 10],
      ] });
    },
    check: (kind, r) => Boolean(r) && (kind === "invalid" ? r.failed === 1 && r.processed === 0 : r.processed === 1 && r.failed === 0),
  },
  {
    id: "playlist-sync", worker: "sync", label: "YouTube playlist sync (1 event)", limit: 5000,
    modules: ["workers/youtube-playlist-sync/index.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/youtube-playlist-sync/index.ts'); const r = await m.syncEventPlaylists({ ...env, YOUTUBE_OAUTH_CLIENT_ID: 'bench-client', YOUTUBE_OAUTH_CLIENT_SECRET: 'bench-secret', YOUTUBE_OAUTH_REFRESH_TOKEN: 'bench-refresh', YOUTUBE_DAILY_QUOTA_LIMIT: '1000000' }, undefined, undefined, { runId: crypto.randomUUID(), trigger: 'scheduled', dispatchSource: 'bench' }); return { processed: r.processed, skipped: r.skipped, failed: r.failed, external_api_calls: r.external_api_calls, d1_changes: r.d1_changes, quota_stopped: r.quota_stopped }; }",
    seed: kind => {
      // limit = the CURRENT source cap (5,000 public videos in the event) with the playlist already scanned
      // (no scan page needed), so the run does the full 5,000-row diff + the playlist inserts the CURRENT code allows (3 inserts + 1 OAuth call).
      // invalid = a sync config with an empty playlist id -> not due -> nothing is fetched.
      const sources = kind === "limit" ? 5000 : 1;
      const now = seedNow();
      const remote = kind === "limit" ? 200 : 0;
      return seedBase({ sql: [
        ["INSERT INTO events (id, title, visibility_status) VALUES ('pl-event', 'Playlist event', 'public')"],
        ["INSERT INTO event_youtube_playlist_sync (event_id, playlist_id, enabled, sync_mode, sync_interval_minutes, sync_status, last_full_scan_at, updated_at) VALUES ('pl-event', ?, 1, 'append_only', 720, 'synced', ?, ?)",
          kind === "invalid" ? "" : "PLbenchplaylist", now - 100, now - 100],
        gen(sources, "videos", ["id", "primary_event_id", "submitted_by_user_id", "creator_display_name", "title", "visibility_status", "youtube_video_id", "scheduled_time", "updated_at"],
          ["'pl-video-' || i", "'pl-event'", "'bench-user'", "'Creator'", "'Playlist video ' || i", "'public'", "printf('pv%09d', i)", "? + i", "?"], now - 86400, now - 100),
        ...(remote > 0 ? [gen(remote, "event_youtube_playlist_items", ["event_id", "playlist_item_id", "youtube_video_id", "seen_at"],
          ["'pl-event'", "'pli-' || i", "printf('plr%09d', i)", "?"], now - 100)] : []),
      ] });
    },
    check: (kind, r) => Boolean(r) && r.failed === 0 && (kind === "invalid" ? r.processed === 0 && r.skipped === 1 && r.external_api_calls === 0
      : kind === "limit" ? r.processed === 1 && r.external_api_calls >= 3 && r.external_api_calls <= 4 : r.processed === 1 && r.external_api_calls >= 1 && r.external_api_calls <= 2), // OAuth token is cached per isolate
  },
  {
    // NOT measured for CPU. G18 golden: fixed seed (609) + fixed date -> deterministic daily top selection hash,
    // the MIG-0610 T01b baseline. Run twice per report to prove determinism.
    id: "g18-golden", golden: true, worker: "content", label: "G18 daily top fixed seed/date output hash", limit: 1,
    modules: ["src/lib/publicData/topNostalgicDaily.ts", "workers/json-generator/rebuild.ts"],
    run: "async (env, ctx, kind, imp) => { const d = await imp('src/lib/publicData/topNostalgicDaily.ts'); const r = await imp('workers/json-generator/rebuild.ts'); let st = 609 >>> 0; const rnd = () => { st = (st + 0x6D2B79F5) >>> 0; let t = st; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; const orig = Math.random; Math.random = rnd; let sel; try { const pool = Array.from({ length: 60 }, (_, i) => ({ id: 'g18-video-' + String(i + 1).padStart(2, '0') })); sel = d.resolveNostalgicDisplaySelection({ pool, previous: null, now: 1760000000, limit: 20, rehydrateById: () => [] }); } finally { Math.random = orig; } const added = await r.ensureDailyTopNostalgicShuffle(env); const q = await env.DB.prepare(\"SELECT target_type, target_id, reason, priority FROM static_rebuild_queue WHERE target_type = 'top_nostalgic'\").first(); const ids = sel.display.map(x => x.id); const payload = JSON.stringify({ seed: 609, now: 1760000000, selectionDay: sel.selectionDay, isNew: sel.isNewDaySelection, ids, enqueue: q }); const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))); return { added, hash: [...digest].map(b => b.toString(16).padStart(2, '0')).join(''), selectionDay: sel.selectionDay, ids, enqueue: q }; }",
    seed: () => seedBase({ kv: { "static:top_nostalgic_shuffle_day": null }, sql: [] }),
    check: (kind, r) => Boolean(r) && r.added === 1 && r.ids.length === 20 && /^[0-9a-f]{64}$/.test(r.hash),
  },
  {
    id: "queue-consumer-content", worker: "content", label: "Queue consumer flamenode-static-rebuild-wake (batch 10)", limit: 10,
    modules: ["workers/content-jobs/staticRebuildWakeQueue.ts", "workers/json-generator/queue.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/content-jobs/staticRebuildWakeQueue.ts'); const n = kind === 'limit' ? 10 : 1; const res = await m.handleStaticRebuildWakeQueue(batch('static_rebuild_available', kind !== 'invalid', n), env); return { n, acked: counts.acked, retried: counts.retried, processed: res.processed, failed: res.failed, retryBatch: res.retryBatch }; }",
    seed: kind => jobById("static-rebuild-queue").seed(kind === "invalid" ? "normal" : kind === "limit" ? "limit" : "normal"),
    // 10 duplicate wakes coalesce into ONE drain of the (cap 1) rebuild queue; malformed wakes are acked and do no work.
    check: (kind, r) => Boolean(r) && r.retried === 0 && r.retryBatch === false && (kind === "invalid"
      ? r.acked === 1 && r.processed === 0 : r.acked === r.n && r.processed === 1 && r.failed === 0),
  },
  {
    id: "queue-consumer-fast", worker: "fast", label: "Queue consumer flamenode-notification-wake (batch 10)", limit: 10,
    modules: ["workers/fast-jobs/notificationQueueConsumer.ts", "workers/notification-dispatcher/dispatch.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/fast-jobs/notificationQueueConsumer.ts'); const n = kind === 'limit' ? 10 : 1; const s0 = synthetic; await m.handleNotificationWakeQueue(batch('notification_available', kind !== 'invalid', n), { ...env, DISCORD_BOT_TOKEN: 'bench-bot-token' }); return { n, acked: counts.acked, retried: counts.retried, discord: synthetic - s0 }; }",
    seed: kind => jobById("notification-dispatch").seed(kind === "invalid" ? "invalid" : kind === "limit" ? "limit" : "normal"),
    // limit: 10 duplicate wakes -> one drain of MAX_NOTIFICATION_BATCH (6) rows = 12 Discord requests (lease recovery is cron-only).
    check: (kind, r) => Boolean(r) && r.retried === 0 && (kind === "invalid"
      ? r.acked === 1 && r.discord === 0 : kind === "limit" ? r.acked === 10 && r.discord === 12 : r.acked === 1 && r.discord === 2),
  },
  {
    id: "queue-consumer-sync", worker: "sync", label: "Queue consumer flamenode-youtube-sync-wake (batch 10)", limit: 10,
    modules: ["workers/sync-jobs/index.ts"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/sync-jobs/index.ts'); const n = kind === 'limit' ? 10 : 1; const s0 = synthetic; const res = await m.handleYoutubeSyncWakeQueue(batch('youtube_sync_pending', kind !== 'invalid', n), { ...env, YOUTUBE_API_KEY: 'bench-api-key' }); return { n, acked: counts.acked, retried: counts.retried, processed: res.processed, failed: res.failed, youtube: synthetic - s0 }; }",
    seed: kind => {
      // pending_only drain: YOUTUBE_PENDING_MAX_VIDEOS_PER_RUN (50) pending rows in 1 API batch.
      const n = kind === "limit" ? 60 : 1, now = seedNow();
      return seedBase({ kv: { "external-api:youtube:quota-cooldown-until": null }, sql: [
        gen(n, "videos", ["id", "submitted_by_user_id", "creator_display_name", "title", "visibility_status", "youtube_video_id", "scheduled_time", "updated_at"],
          ["'qs-video-' || i", "'bench-user'", "'Creator'", "'Pending ' || i", "'public'", "printf('qs%09d', i)", "? - i", "?"], now - 86400, now - 100),
        gen(n, "video_youtube_metadata", ["video_id", "sync_status", "view_count", "updated_at"], ["'qs-video-' || i", "'pending'", "0", "?"], now - 3600),
      ] });
    },
    check: (kind, r) => Boolean(r) && r.retried === 0 && r.failed === 0 && (kind === "invalid"
      ? r.acked === 1 && r.processed === 0 && r.youtube === 0
      : r.acked === r.n && r.youtube === 1 && r.processed === (kind === "limit" ? 50 : 1)),
  },
]);
export const jobById = id => JOBS.find(j => j.id === id);


// Canonicalize method arguments before recording AND forwarding. Never let
// a getter or custom serialization diverge from what the provider sees.
// Snapshot binary binds once, and forward the same bytes used in the trace.
// A deferred provider must never see later caller mutations or a forged iterator.
// Local diagnostic admission policy, NOT a production D1 or wire-size limit.
// Charge UTF-8 text/binary bytes plus conservative per-value/container overhead.
// The measured harness must reject, not truncate, an oversized trace.
const D1_TRACE_TOTAL_BUDGET = 16 * 1024 * 1024;
const D1_TRACE_PART_BUDGET = 2 * 1024 * 1024;
const D1_TRACE_TEXT_LIMIT = 256 * 1024;
const D1_TRACE_BINARY_BIND_LIMIT = 64 * 1024;
const D1_TRACE_MAX_ITEMS = 65536;
const D1_TRACE_ENTRY_OVERHEAD = 128;
// The first safe replay mode certifies only non-overlapping D1 calls.
// Unversioned older captures could have been recorded with concurrent I/O.
const D1_TRACE_SETTLEMENT_MODE = "serial-v1";
// Experimental D1-only causal tape. This preserves recorded D1 dispatch and
// fulfillment order, not scheduling relative to KV/R2/fetch or host timing.
const D1_TRACE_CAUSAL_MODE = "causal-v2";
function requireD1SettlementMode(mode) {
  if (mode !== D1_TRACE_SETTLEMENT_MODE && mode !== D1_TRACE_CAUSAL_MODE)
    throw Error("invalid D1 replay trace: unsupported settlement mode");
}
function d1TraceTextBytes(value) {
  if (value.length > D1_TRACE_TEXT_LIMIT) throw Error("D1 trace byte budget exceeded");
  let n = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x80) n++;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < value.length &&
        value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { n += 4; i++; }
    else n += 3;
    if (n > D1_TRACE_TEXT_LIMIT) throw Error("D1 trace byte budget exceeded");
  }
  return n;
}
function d1TraceOwnValue(obj, key, requireEnumerable = false, requireOrdinaryDescriptor = false) {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  // structuredClone does not preserve non-enumerable record properties or
  // array elements. A consumer could observe them during capture but not replay.
  // Array length is structural metadata, not a cloned enumerable field.
  if (!d || !Object.hasOwn(d, "value") || (requireEnumerable && !d.enumerable))
    throw Error("invalid D1 trace data");
  if (requireOrdinaryDescriptor && (!d.writable || !d.configurable))
    throw Error("invalid D1 trace data: unsupported result descriptor");
  return d.value;
}
function d1TraceBufferBytes(buffer) {
  const n = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get.call(buffer);
  new Uint8Array(buffer, 0, 0); // reject detached storage without copying it
  return n;
}
function measureD1TracePart(value, limit = D1_TRACE_PART_BUDGET, requireResultCloneParity = false) {
  let bytes = 0;
  const active = new Set();
  const charge = n => {
    bytes += n;
    if (bytes > limit) throw Error("D1 trace byte budget exceeded");
  };
  const visit = (v, depth) => {
    if (depth > 32) throw Error("invalid D1 trace data: nesting");
    charge(16);
    if (v == null || typeof v === "boolean") return;
    if (typeof v === "number" && Number.isFinite(v)) return;
    if (typeof v === "string") { charge(d1TraceTextBytes(v)); return; }
    if (typeof v !== "object") throw Error("invalid D1 trace data");
    // Capture exposes the original provider result, replay exposes its
    // clone. Reject observable prototype/descriptor/extensibility changes
    // in RESULT graphs before copying; generic request/evidence sizing is
    // unchanged. This is a conservative diagnostic admission contract.
    if (requireResultCloneParity && !Object.isExtensible(v))
      throw Error("invalid D1 trace data: unsupported result extensibility");
    if (v instanceof Uint8Array || v instanceof ArrayBuffer) {
      const isBuffer = v instanceof ArrayBuffer;
      const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
      const buffer = isBuffer ? v : Object.getOwnPropertyDescriptor(typedArray, "buffer").get.call(v);
      // structuredClone copies a typed view's entire backing buffer.
      const n = d1TraceBufferBytes(buffer);
      if (n > D1_TRACE_TEXT_LIMIT) throw Error("D1 trace byte budget exceeded");
      charge(n);
      if (requireResultCloneParity && !Object.isExtensible(buffer))
        throw Error("invalid D1 trace data: unsupported result extensibility");
      // The cloned binary value must retain its observable storage kind and
      // metadata. Native clone drops added properties and custom prototypes.
      // D1 trace evidence supports fixed-length, undecorated intrinsic buffers
      // and Uint8Array views only; ordinary binary bind snapshotting is separate.
      if (Object.getPrototypeOf(buffer) !== ArrayBuffer.prototype ||
          Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get.call(buffer) === true ||
          Reflect.ownKeys(buffer).length !== 0 ||
          (!isBuffer && (Object.getPrototypeOf(v) !== Uint8Array.prototype ||
            Reflect.ownKeys(v).length !== Object.getOwnPropertyDescriptor(typedArray, "length").get.call(v)))) {
        throw Error("invalid D1 trace data: unsupported binary metadata");
      }
      return;
    }
    if (active.has(v)) throw Error("invalid D1 trace data: cycle");
    const array = Array.isArray(v);
    const prototype = Object.getPrototypeOf(v);
    if (requireResultCloneParity && prototype !== (array ? Array.prototype : Object.prototype))
      throw Error("invalid D1 trace data: unsupported result prototype");
    if (!array && ![Object.prototype, null].includes(prototype))
      throw Error("invalid D1 trace data");
    active.add(v);
    if (array) {
      const length = d1TraceOwnValue(v, "length");
      if (requireResultCloneParity && !Object.getOwnPropertyDescriptor(v, "length").writable)
        throw Error("invalid D1 trace data: unsupported result descriptor");
      if (length > D1_TRACE_MAX_ITEMS) throw Error("D1 trace byte budget exceeded");
      charge(length * 8);
      for (const key of Reflect.ownKeys(v)) {
        if (key === "length") continue;
        if (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) ||
            Number(key) >= length) throw Error("invalid D1 trace array property");
        visit(d1TraceOwnValue(v, key, true, requireResultCloneParity), depth + 1);
      }
    } else {
      const keys = Reflect.ownKeys(v);
      if (keys.length > D1_TRACE_MAX_ITEMS) throw Error("D1 trace byte budget exceeded");
      for (const key of keys) {
        if (typeof key !== "string") throw Error("invalid D1 trace data");
        charge(16 + d1TraceTextBytes(key));
        visit(d1TraceOwnValue(v, key, true, requireResultCloneParity), depth + 1);
      }
    }
    active.delete(v);
  };
  visit(value, 0);
  return bytes;
}
// Both inputs have already passed bounded trace-data admission. The expected
// request is built by the adapter from canonical SQL/method/bind descriptors.
// JSON.stringify is not injective: it omits undefined record members and
// converts signed zero. Compare the actual own structure without coercion.
// Retain the existing record-key order and byte-array signature contract.
function sameD1TraceRequest(actual, expected) {
  if (Object.is(actual, expected)) return true;
  if (actual === null || expected === null || typeof actual !== "object" ||
      typeof expected !== "object") return false;
  const array = Array.isArray(expected);
  if (Array.isArray(actual) !== array ||
      (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(actual))))
    return false;
  const actualKeys = Reflect.ownKeys(actual), expectedKeys = Reflect.ownKeys(expected);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (let i = 0; i < expectedKeys.length; i++) {
    const key = expectedKeys[i];
    if (actualKeys[i] !== key) return false;
    const enumerable = !(array && key === "length");
    if (!sameD1TraceRequest(d1TraceOwnValue(actual, key, enumerable),
        d1TraceOwnValue(expected, key, enumerable))) return false;
  }
  return true;
}

function validateD1TraceInput(trace, settlementMode) {
  requireD1SettlementMode(settlementMode);
  const causal = settlementMode === D1_TRACE_CAUSAL_MODE;
  if (!Array.isArray(trace)) throw Error("invalid D1 replay trace");
  const length = d1TraceOwnValue(trace, "length");
  if (length > 2000) throw Error("invalid D1 replay trace");
  if (Reflect.ownKeys(trace).length !== length + 1) throw Error("invalid D1 replay trace");
  let total = 0;
  const events = causal ? Array(length * 2) : null;
  let lastDispatch = -1;
  const allowedKeys = causal
    ? ["request", "result", "settlement", "dispatchOrder", "settlementOrder"]
    : ["request", "result", "settlement"];
  for (let i = 0; i < length; i++) {
    const entry = d1TraceOwnValue(trace, String(i), true);
    if (!entry || ![Object.prototype, null].includes(Object.getPrototypeOf(entry)) ||
        Reflect.ownKeys(entry).some(key => !allowedKeys.includes(key)))
      throw Error("invalid D1 replay trace");
    if (d1TraceOwnValue(entry, "settlement", true) !== settlementMode)
      throw Error("invalid D1 replay trace: unsupported settlement mode");
    if (causal) {
      const dispatch = d1TraceOwnValue(entry, "dispatchOrder", true);
      const settle = d1TraceOwnValue(entry, "settlementOrder", true);
      if (!Number.isSafeInteger(dispatch) || !Number.isSafeInteger(settle) ||
          dispatch <= lastDispatch || settle <= dispatch || settle >= events.length ||
          events[dispatch] !== undefined || events[settle] !== undefined ||
          !Object.hasOwn(entry, "result"))
        throw Error("invalid D1 causal event order");
      events[dispatch] = { kind: "dispatch", index: i };
      events[settle] = { kind: "settle", index: i };
      lastDispatch = dispatch;
    }
    total += D1_TRACE_ENTRY_OVERHEAD + measureD1TracePart(d1TraceOwnValue(entry, "request", true));
    if (Object.hasOwn(entry, "result")) total += measureD1TracePart(d1TraceOwnValue(entry, "result", true), D1_TRACE_PART_BUDGET, true);
    if (total > D1_TRACE_TOTAL_BUDGET) throw Error("D1 trace byte budget exceeded");
  }
  // Two unique, in-range events per entry imply a complete event permutation.
  return events;
}

function canonicalD1TraceBind(value) {
  if (value === null) return { signature: ["null"], forwarded: value };
  if (typeof value === "string") {
    d1TraceTextBytes(value);
    return { signature: ["str", value], forwarded: value };
  }
  if (typeof value === "boolean") return { signature: ["bool", value], forwarded: value };
  if (typeof value === "number" && Number.isFinite(value))
    return { signature: ["num", value], forwarded: value };
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    const asBuffer = value instanceof ArrayBuffer;
    const buffer = asBuffer ? value : Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(Uint8Array.prototype), "buffer").get.call(value);
    // Check the intrinsic brand, rejecting shared memory (no stable snapshot)
    // and forged/proxied buffer objects. The typed-array copy also rejects detachment.
    const bufferBytes = d1TraceBufferBytes(buffer);
    const length = asBuffer ? bufferBytes : Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(Uint8Array.prototype), "byteLength").get.call(value);
    if (length > D1_TRACE_BINARY_BIND_LIMIT) throw Error("D1 trace byte budget exceeded");
    const bytes = new Uint8Array(asBuffer ? new Uint8Array(value) : value);
    return { signature: ["bytes", [...bytes]], forwarded: asBuffer ? bytes.buffer : bytes };
  }
  throw Error("unsupported D1 replay bind type");
}

function canonicalD1TraceBinds(values) {
  if (values.length > D1_TRACE_MAX_ITEMS) throw Error("D1 trace byte budget exceeded");
  const canonical = [];
  let remaining = D1_TRACE_PART_BUDGET;
  for (const value of values) {
    const item = canonicalD1TraceBind(value);
    remaining -= measureD1TracePart(item.signature, remaining);
    canonical.push(item);
  }
  return canonical;
}

function canonicalD1TraceMethodArgs(method, args) {
  if (method === "all" || method === "run") {
    if (args.length !== 0) throw Error("unsupported D1 trace method arguments");
    return [];
  }
  if ((method !== "first" && method !== "raw") || args.length > 1)
    throw Error("unsupported D1 trace method arguments");
  const value = args[0];
  if (value === undefined) return [];
  if (method === "first") {
    if (typeof value !== "string") throw Error("unsupported D1 first column");
    return [value];
  }
  if (!value || typeof value !== "object" ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    throw Error("unsupported D1 raw options");
  if (Reflect.ownKeys(value).some(key => key !== "columnNames"))
    throw Error("unsupported D1 raw options");
  const desc = Object.getOwnPropertyDescriptor(value, "columnNames");
  if (!desc) return [{}];
  if (!Object.hasOwn(desc, "value") ||
      (desc.value !== undefined && typeof desc.value !== "boolean"))
    throw Error("unsupported D1 raw columnNames");
  return [desc.value === undefined ? {} : { columnNames: desc.value }];
}

// Only statements actually returned by this adapter may enter a batch.
// Own data indices avoid holes/accessors and caller-overridden array methods.
function strictD1BatchStatements(statements, descriptors, message) {
  if (!Array.isArray(statements)) throw Error(message);
  const length = Object.getOwnPropertyDescriptor(statements, "length")?.value;
  if (!Number.isSafeInteger(length) || length <= 0 || length > 2000) throw Error(message);
  const wrapped = [];
  for (let i = 0; i < length; i++) {
    const property = Object.getOwnPropertyDescriptor(statements, String(i));
    const descriptor = property && Object.hasOwn(property, "value")
      ? descriptors.get(property.value) : undefined;
    if (!descriptor) throw Error(message);
    wrapped.push(descriptor);
  }
  return wrapped;
}

// D1 responses are bounded separately by measureD1TracePart. Validate the
// method-specific envelope without coercion, getters or invented provider data.
// The local synthetic diagnostic still does not certify native D1 receipt parity.
function validateD1TraceResult(request, result) {
  const fail = () => { throw Error("invalid or unsuccessful D1 trace result"); };
  const ownValue = (obj, key) => {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    if (!d || !Object.hasOwn(d, "value")) return fail();
    return d.value;
  };
  const isRecord = value => value !== null && typeof value === "object" &&
    !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
  const denseArray = (value, visit) => {
    if (!Array.isArray(value)) return fail();
    if (value.length > D1_TRACE_MAX_ITEMS) throw Error("D1 trace byte budget exceeded");
    for (let i = 0; i < value.length; i++) visit(ownValue(value, String(i)), i);
  };
  const noError = value => {
    const error = Object.getOwnPropertyDescriptor(value, "error");
    if (error && (!Object.hasOwn(error, "value") || error.value != null)) return fail();
  };
  const nonnegativeNumber = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
  const receipt = (value, requireRows = false) => {
    if (!isRecord(value) || ownValue(value, "success") !== true) return fail();
    noError(value);
    if (requireRows || Object.hasOwn(value, "results")) {
      denseArray(ownValue(value, "results"), row => { if (!isRecord(row)) fail(); });
    }
    // Validate known counters if present, while leaving provider-specific
    // metadata intact. No defaults or fabricated success fields.
    if (Object.hasOwn(value, "meta")) {
      const meta = ownValue(value, "meta");
      if (!isRecord(meta)) return fail();
      for (const key of ["changes", "rows_read", "rows_written"]) {
        if (Object.hasOwn(meta, key) && !nonnegativeInteger(ownValue(meta, key))) return fail();
      }
      if (Object.hasOwn(meta, "duration") && !nonnegativeNumber(ownValue(meta, "duration"))) return fail();
    }
  };
  if (request.op === "all" || request.op === "run") {
    receipt(result, request.op === "all");
  } else if (request.op === "batch") {
    if (!Array.isArray(result) || result.length !== request.statements.length) return fail();
    denseArray(result, value => receipt(value));
  } else if (request.op === "first") {
    // No column argument: a row or null. A named column: a scalar or
    // binary value (D1 blobs may be represented as byte arrays/views).
    if (request.args.length === 0) {
      if (result !== null && !isRecord(result)) return fail();
    } else if (result !== null && typeof result !== "string" &&
        !(typeof result === "number" && Number.isFinite(result)) &&
        typeof result !== "boolean" &&
        !(result instanceof Uint8Array) && !(result instanceof ArrayBuffer)) {
      denseArray(result, byte => {
        if (!Number.isInteger(byte) || byte < 0 || byte > 255) fail();
      });
    }
  } else if (request.op === "raw") {
    // Allow an empty result. Nonempty rows must be rectangular; a requested
    // column-name row consists of strings. Never silently fill sparse cells.
    let width;
    denseArray(result, (row, index) => {
      if (!Array.isArray(row)) return fail();
      if (width === undefined) width = row.length;
      if (width !== row.length) return fail();
      denseArray(row, cell => {
        if (index === 0 && request.args[0]?.columnNames === true && typeof cell !== "string") fail();
        if (cell === undefined) fail();
      });
    });
  } else if (request.op === "exec") {
    if (!isRecord(result) || !nonnegativeInteger(ownValue(result, "count")) ||
        !nonnegativeNumber(ownValue(result, "duration"))) return fail();
    noError(result);
  } else {
    fail();
  }
}

/**
 * MIG-0610 T00a: strict, deterministic D1 trace replay primitive.
 * A caller must record traces from the SAME seeded synthetic job independently.
 * It is deliberately not connected to --run yet: no CPU verdict is authorized.
 * Unsupported D1 operations, altered SQL/binds/method order, missing or surplus
 * trace steps and batch boundary changes must never produce a valid sample.
 */
export function createStrictD1TraceReplay(trace, { settlementMode = D1_TRACE_SETTLEMENT_MODE } = {}) {
  requireD1SettlementMode(settlementMode);
  const causal = settlementMode === D1_TRACE_CAUSAL_MODE;
  // Admit a bounded data graph BEFORE cloning (including accessor/cycle checks).
  // Validate the clone again; only the private bounded copy is ever replayed.
  let immutableInput, events;
  try {
    validateD1TraceInput(trace, settlementMode);
    immutableInput = structuredClone(trace);
    events = validateD1TraceInput(immutableInput, settlementMode);
  } catch (error) { throw Error("invalid D1 replay trace: " + error.message); }
  trace = immutableInput;
  let cursor = 0;
  let invalid = false;
  let closed = false;
  let pending = false;
  const causalPending = new Map();
  let eventCursor = 0;
  let settlementScheduled = false;
  const poison = error => {
    invalid = true;
    if (causal) {
      for (const receipt of causalPending.values()) receipt.reject(error);
      causalPending.clear();
    }
  };
  const reject = message => { const error = Error(message); poison(error); throw error; };
  const guard = fn => {
    if (closed) return reject("D1 replay sealed or aborted");
    try { return fn(); }
    catch (error) { poison(error); throw error; }
  };
  const descriptors = new WeakMap();
  const binds = values => guard(() => canonicalD1TraceBinds(values).map(value => value.signature));
  const step = signature => guard(() => {
    if (invalid) return reject("D1 replay previously invalidated");
    measureD1TracePart(signature);
    const item = trace[cursor];
    if (!item || !Object.hasOwn(item, "result") ||
        !sameD1TraceRequest(item.request, signature)) {
      return reject("D1 replay trace mismatch at step " + cursor);
    }
    validateD1TraceResult(signature, item.result);
    // No trace result may be mutated by a consumer and reused as a future response.
    const result = structuredClone(item.result);
    cursor++;
    return result;
  });
  // Release consecutive recorded settlements together, stopping at the next
  // required dispatch. Never fulfill a receipt ahead of its captured event.
  // A caller awaiting a receipt that needs an absent future dispatch must be
  // terminated by the outer benchmark watchdog (abort rejects pending calls).
  const scheduleCausalSettlements = () => {
    if (settlementScheduled || invalid || events[eventCursor]?.kind !== "settle") return;
    settlementScheduled = true;
    Promise.resolve().then(() => {
      settlementScheduled = false;
      if (invalid) return;
      while (events[eventCursor]?.kind === "settle") {
        const { index } = events[eventCursor];
        const receipt = causalPending.get(index);
        if (!receipt) {
          poison(Error("D1 causal settlement without pending dispatch"));
          return;
        }
        eventCursor++;
        causalPending.delete(index);
        receipt.resolve(receipt.result);
      }
    });
  };
  // The default mode keeps its in-flight gate; causal mode is explicit and
  // checks both dispatch order and the intervening recorded settlements.
  const dispatch = signature => guard(() => {
    if (invalid) return reject("D1 replay previously invalidated");
    if (causal) {
      const event = events[eventCursor];
      if (event?.kind !== "dispatch" || event.index !== cursor)
        return reject("D1 causal replay dispatch out of order");
      const index = cursor;
      const result = step(signature);
      eventCursor++;
      const promise = new Promise((resolve, reject) =>
        causalPending.set(index, { resolve, reject, result }));
      scheduleCausalSettlements();
      return promise;
    }
    if (pending) return reject("D1 replay overlap");
    pending = true;
    let result;
    try { result = step(signature); }
    catch (error) { pending = false; throw error; }
    return Promise.resolve().then(() => {
      pending = false;
      if (closed) return reject("D1 replay aborted before settlement");
      return result;
    });
  });
  const prepared = (sql, values = []) => {
    if (typeof sql !== "string" || !sql) return reject("invalid D1 replay SQL");
    const desc = guard(() => {
      d1TraceTextBytes(sql);
      return { sql, binds: binds(values) };
    });
    const invoke = (method, args) => guard(() => dispatch({ op: method, ...desc, args: canonicalD1TraceMethodArgs(method, args) }));
    const stmt = Object.freeze({
      bind(...args) { return prepared(sql, args); },
      first: (...args) => invoke("first", args),
      all: (...args) => invoke("all", args),
      run: (...args) => invoke("run", args),
      raw: (...args) => invoke("raw", args),
    });
    descriptors.set(stmt, desc);
    return stmt;
  };
  const db = Object.freeze({
    prepare: sql => prepared(sql),
    batch: statements => guard(() => {
      const wrapped = strictD1BatchStatements(statements, descriptors, "invalid D1 replay batch");
      return dispatch({ op: "batch", statements: wrapped });
    }),
    exec: sql => {
      if (typeof sql !== "string" || !sql) return reject("invalid D1 replay exec SQL");
      return dispatch({ op: "exec", sql });
    },
  });
  const assertExhausted = () => {
    if (invalid) throw Error("D1 replay invalidated");
    if (pending || causalPending.size !== 0) throw Error("incomplete D1 replay");
    if (cursor !== trace.length) return reject("unconsumed D1 replay trace: " + (trace.length - cursor));
    if (causal && eventCursor !== events.length) return reject("unconsumed D1 causal events");
  };
  return Object.freeze({
    db,
    consumed: () => cursor,
    abort() { closed = true; poison(Error("D1 replay aborted")); },
    // Exhaustion is a diagnostic observation, not an invocation boundary.
    assertExhausted,
    seal() {
      closed = true;
      try { assertExhausted(); }
      catch (error) { poison(error); throw error; }
    },
    assertSealed() {
      if (!closed) return reject("D1 replay not sealed");
      assertExhausted();
    },
  });
}


/**
 * MIG-0610 T00b1: record D1 calls only around a previously seeded job.
 * This adapter is intentionally NOT wired into the benchmark runner yet.
 * A trace is usable only after every operation has succeeded and settled.
 * Serial mode rejects overlap. Explicit causal-v2 records a bounded pair of
 * dispatch/settlement ordinals per successful operation. Neither mode proves
 * ordering relative to other bindings or timing equivalence.
 */
export function createStrictD1TraceRecorder(realDb, { settlementMode = D1_TRACE_SETTLEMENT_MODE } = {}) {
  requireD1SettlementMode(settlementMode);
  const causal = settlementMode === D1_TRACE_CAUSAL_MODE;
  if (!realDb || typeof realDb.prepare !== "function" ||
      typeof realDb.batch !== "function" || typeof realDb.exec !== "function") {
    throw Error("invalid D1 trace recording database");
  }
  const trace = [];
  const descriptors = new WeakMap();
  let pending = 0;
  let failed = false;
  let closed = false;
  let traceBytes = 0;
  let eventOrder = 0;
  const reserve = bytes => {
    if (traceBytes + bytes > D1_TRACE_TOTAL_BUDGET) throw Error("D1 trace byte budget exceeded");
    traceBytes += bytes;
  };
  const invalidate = message => { failed = true; throw Error(message); };
  const guard = fn => {
    if (failed) return invalidate("D1 trace recording already invalid");
    if (closed) return invalidate("D1 trace recording sealed or aborted");
    try { return fn(); }
    catch (error) { failed = true; throw error; }
  };
  const record = (request, call) => {
    if (failed) throw Error("D1 trace recording already invalid");
    if (closed) return invalidate("D1 trace recording sealed or aborted");
    if (!causal && pending !== 0) return invalidate("D1 trace recording overlap");
    if (trace.length >= 2000) return invalidate("D1 trace recording exhausted");
    let entry;
    try {
      reserve(D1_TRACE_ENTRY_OVERHEAD + measureD1TracePart(request));
      entry = { settlement: settlementMode, request: structuredClone(request) };
      if (causal) entry.dispatchOrder = eventOrder++;
    } catch (error) { failed = true; throw error; }
    trace.push(entry);
    pending++;
    let operation;
    try {
      operation = call();
    } catch (error) {
      failed = true;
      pending--;
      throw error;
    }
    return Promise.resolve(operation).then(result => {
      try {
        // A provider already dispatched may finish after abort. It cannot be
        // cancelled or rolled back by this adapter; never admit its receipt.
        if (closed) return invalidate("D1 trace recording aborted before settlement");
        validateD1TraceResult(entry.request, result);
        const bytes = measureD1TracePart(result, Math.min(D1_TRACE_PART_BUDGET, D1_TRACE_TOTAL_BUDGET - traceBytes), true);
        const savedResult = structuredClone(result);
        reserve(Math.max(bytes, measureD1TracePart(savedResult, D1_TRACE_PART_BUDGET, true)));
        validateD1TraceResult(entry.request, savedResult);
        entry.result = savedResult;
        if (causal) entry.settlementOrder = eventOrder++;
        return result;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        pending--;
      }
    }, error => {
      failed = true;
      pending--;
      throw error;
    });
  };
  const prepared = (sql, binds, original) => {
    if (typeof sql !== "string" || !sql) return invalidate("invalid D1 replay SQL");
    const descriptor = { sql, binds };
    const invoke = (method, args) => guard(() => {
      const methodArgs = canonicalD1TraceMethodArgs(method, args);
      if (typeof original[method] !== "function") return invalidate("unsupported D1 trace method " + method);
      return record({ op: method, ...descriptor, args: methodArgs },
        () => original[method](...methodArgs));
    });
    const stmt = Object.freeze({
      bind(...values) {
        return guard(() => {
          const canonical = canonicalD1TraceBinds(values); // reject before provider I/O
          const binds = canonical.map(value => value.signature);
          measureD1TracePart({ sql, binds });
          return prepared(sql, binds, original.bind(...canonical.map(value => value.forwarded)));
        });
      },
      first(...args) { return invoke("first", args); },
      all(...args) { return invoke("all", args); },
      run(...args) { return invoke("run", args); },
      raw(...args) { return invoke("raw", args); },
    });
    descriptors.set(stmt, { descriptor, original });
    return stmt;
  };
  const db = Object.freeze({
    prepare(sql) {
      if (typeof sql !== "string" || !sql) return invalidate("invalid D1 replay SQL");
      return guard(() => {
        d1TraceTextBytes(sql);
        return prepared(sql, [], realDb.prepare(sql));
      });
    },
    batch(statements) {
      return guard(() => {
        const wrapped = strictD1BatchStatements(statements, descriptors, "invalid D1 trace batch");
        return record({ op: "batch", statements: wrapped.map(s => s.descriptor) },
          () => realDb.batch(wrapped.map(s => s.original)));
      });
    },
    exec(sql) {
      if (typeof sql !== "string" || !sql) return invalidate("invalid D1 replay exec SQL");
      return record({ op: "exec", sql }, () => realDb.exec(sql));
    },
  });
  const assertComplete = () => {
    if (failed || pending !== 0 || trace.some(t => !Object.hasOwn(t, "result"))) {
      throw Error("incomplete or failed D1 trace recording");
    }
  };
  const snapshot = () => {
    assertComplete();
    if (causal) validateD1TraceInput(trace, settlementMode);
    return structuredClone(trace);
  };
  return Object.freeze({
    db,
    // Nonterminal diagnostic copy; the runner must explicitly seal.
    snapshot,
    seal() {
      // Close admission first, even if the final receipt cannot be accepted.
      closed = true;
      try { return snapshot(); }
      catch (error) { failed = true; throw error; }
    },
    abort() { closed = true; failed = true; },
    assertSealed() {
      if (!closed) return invalidate("D1 trace recording not sealed");
      assertComplete();
    },
  });
}

// Invocation boundary: seal only after all supported work has settled. A
// caught post-seal operation poisons the adapter, but cannot retroactively
// retract a previously exported receipt. The runner must isolate each job,
// track waitUntil work and terminate/discard timed-out targets before accepting
// a sample; abort is not cancellation of already-dispatched provider effects.
//
// Invocation-scoped logical inputs for a future seeded D1 record/replay pair.
// Never patch global Date/crypto/Math here: real profiler clocks, deadlines,
// cancellation, other requests and job concurrency must remain independent.
const JOB_INPUT_TAPE_LIMIT = 16384;
const JOB_INPUT_KINDS = ["now", "randomUUID", "random"];
function validateJobInput(kind, value, uuids) {
  if (kind === "now" && Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000) return;
  if (kind === "random" && typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 1) return;
  if (kind === "randomUUID" && typeof value === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value) &&
      !uuids.has(value)) {
    uuids.add(value);
    return;
  }
  throw Error("invalid job input tape value: " + kind);
}
function jobInputPorts(call) {
  return Object.freeze({
    now: () => call("now"),
    randomUUID: () => call("randomUUID"),
    random: () => call("random"),
  });
}
/** Explicit synchronous input ports; each invocation gets a fresh recorder. */
export function createStrictJobInputRecorder(ports) {
  if (!ports || JOB_INPUT_KINDS.some(kind => typeof ports[kind] !== "function"))
    throw Error("invalid job input ports");
  const entries = [], uuids = new Set();
  let failed = false, pending = false, closed = false;
  const invalidate = message => { failed = true; throw Error(message); };
  const inputs = jobInputPorts(kind => {
    if (failed) return invalidate("job input recording invalidated");
    if (closed) return invalidate("job input recording sealed or aborted");
    if (pending || entries.length >= JOB_INPUT_TAPE_LIMIT)
      return invalidate("job input recording overlap or limit");
    pending = true;
    try {
      const value = ports[kind]();
      validateJobInput(kind, value, uuids);
      if (failed) return invalidate("job input recording invalidated");
      entries.push({ kind, value });
      return value;
    } catch (error) {
      failed = true;
      throw error;
    } finally { pending = false; }
  });
  const assertComplete = () => {
    if (failed || pending) throw Error("incomplete or failed job input recording");
  };
  const snapshot = () => {
    assertComplete();
    return entries.map(entry => ({ ...entry }));
  };
  return Object.freeze({
    inputs,
    snapshot,
    seal() {
      closed = true;
      try { return snapshot(); }
      catch (error) { failed = true; throw error; }
    },
    abort() { closed = true; failed = true; },
    assertSealed() {
      if (!closed) return invalidate("job input recording not sealed");
      assertComplete();
    },
  });
}
/** A replay has its own immutable, bounded tape and exact global call order. */
export function createStrictJobInputReplay(tape) {
  const entries = [];
  try {
    if (!Array.isArray(tape)) throw Error("expected array");
    const length = d1TraceOwnValue(tape, "length");
    if (length > JOB_INPUT_TAPE_LIMIT || Reflect.ownKeys(tape).length !== length + 1)
      throw Error("invalid tape length");
    const uuids = new Set();
    for (let i = 0; i < length; i++) {
      const entry = d1TraceOwnValue(tape, String(i));
      if (!entry || ![Object.prototype, null].includes(Object.getPrototypeOf(entry)) ||
          Reflect.ownKeys(entry).length !== 2) throw Error("invalid tape entry");
      const kind = d1TraceOwnValue(entry, "kind"), value = d1TraceOwnValue(entry, "value");
      validateJobInput(kind, value, uuids);
      entries.push({ kind, value });
    }
  } catch (error) { throw Error("invalid job input tape: " + error.message); }
  let cursor = 0, failed = false, closed = false;
  const invalidate = message => { failed = true; throw Error(message); };
  const inputs = jobInputPorts(kind => {
    if (failed) return invalidate("job input replay invalidated");
    if (closed) return invalidate("job input replay sealed or aborted");
    const entry = entries[cursor];
    if (!entry || entry.kind !== kind) return invalidate("job input tape mismatch at step " + cursor);
    cursor++;
    return entry.value;
  });
  const assertExhausted = () => {
    if (failed) throw Error("job input replay invalidated");
    if (cursor !== entries.length) return invalidate("unconsumed job input tape");
  };
  return Object.freeze({
    inputs,
    consumed: () => cursor,
    assertExhausted,
    seal() {
      closed = true;
      assertExhausted();
    },
    abort() { closed = true; failed = true; },
    assertSealed() {
      if (!closed) return invalidate("job input replay not sealed");
      assertExhausted();
    },
  });
}

// Score-recalc is the deliberately narrow first T00b2 execution pair:
// one logical clock read, one D1 UPDATE, no other effects. The caller must
// supply a seeded LOCAL target, the pinned source SQL and an invocation
// using explicit logical input ports. This diagnostic does not run the
// profiler, seed/verify persisted state, or establish a native CPU verdict.
function expectedScoreResult(kind) {
  if (!["normal", "limit", "invalid"].includes(kind)) throw Error("unsupported score diagnostic kind");
  const processed = kind === "normal" ? 1 : kind === "limit" ? 150 : 0;
  return { processed, failed: 0, skipped: processed ? 0 : 1,
    external_api_calls: 0, d1_changes: processed, retry_count: 0,
    quota_stopped: false, quota_stop_reason: null };
}
function assertScoreResult(kind, result) {
  const expected = expectedScoreResult(kind);
  measureD1TracePart(result);
  if (!result || ![Object.prototype, null].includes(Object.getPrototypeOf(result)) ||
      Reflect.ownKeys(result).length !== Object.keys(expected).length ||
      Object.keys(expected).some(key => !Object.is(d1TraceOwnValue(result, key), expected[key])))
    throw Error("score diagnostic output mismatch");
}
function assertScoreFixtureIdentity(kind, nowMs, expectedSql) {
  expectedScoreResult(kind);
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || nowMs > 8640000000000000 ||
      typeof expectedSql !== "string" || !/^UPDATE videos\s/.test(expectedSql))
    throw Error("invalid score diagnostic identity");
  d1TraceTextBytes(expectedSql);
}
function assertScoreCapture(capture, kind, nowMs, expectedSql) {
  assertScoreFixtureIdentity(kind, nowMs, expectedSql);
  measureD1TracePart(capture, D1_TRACE_TOTAL_BUDGET);
  if (!capture || ![Object.prototype, null].includes(Object.getPrototypeOf(capture)) ||
      Reflect.ownKeys(capture).length !== 5 ||
      d1TraceOwnValue(capture, "kind") !== kind ||
      d1TraceOwnValue(capture, "nowMs") !== nowMs)
    throw Error("score diagnostic capture identity mismatch");
  assertScoreResult(kind, d1TraceOwnValue(capture, "result"));
  const trace = d1TraceOwnValue(capture, "trace");
  const inputs = d1TraceOwnValue(capture, "inputs");
  validateD1TraceInput(trace, D1_TRACE_SETTLEMENT_MODE);
  if (trace.length !== 1 || !Array.isArray(inputs) || inputs.length !== 1 ||
      Reflect.ownKeys(inputs).length !== 2)
    throw Error("score diagnostic requires one D1 run and one time input");
  const input = d1TraceOwnValue(inputs, "0");
  if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
      Reflect.ownKeys(input).length !== 2 ||
      d1TraceOwnValue(input, "kind") !== "now" || d1TraceOwnValue(input, "value") !== nowMs)
    throw Error("score diagnostic logical input mismatch");
  const entry = trace[0];
  const request = { op: "run", sql: expectedSql,
    binds: [["num", Math.floor(nowMs / 1000)], ["num", 259200], ["num", 150]], args: [] };
  if (!sameD1TraceRequest(entry.request, request))
    throw Error("score diagnostic D1 request mismatch");
  validateD1TraceResult(request, entry.result);
  const meta = d1TraceOwnValue(entry.result, "meta");
  if (!meta || d1TraceOwnValue(meta, "changes") !== expectedScoreResult(kind).processed)
    throw Error("score diagnostic D1 change receipt mismatch");
}
function strictScoreScope(db) {
  let invalid = false;
  const unsupported = () => { invalid = true; throw Error("unsupported score diagnostic effect"); };
  const guard = target => new Proxy(Object.freeze(target), {
    get(target, key) { if (!Object.hasOwn(target, key)) return unsupported(); return target[key]; },
    set: unsupported, defineProperty: unsupported, deleteProperty: unsupported,
    setPrototypeOf: unsupported,
  });
  return {
    env: guard({ DB: db }),
    ctx: guard({ waitUntil: unsupported, passThroughOnException: unsupported }),
    assertClean() { if (invalid) throw Error("score diagnostic effect invalidated"); },
  };
}
/** Unprofiled capture of a single restricted job invocation. */
export async function captureStrictScoreDiagnostic({ db, kind, nowMs, expectedSql, invoke }) {
  assertScoreFixtureIdentity(kind, nowMs, expectedSql);
  if (typeof invoke !== "function") throw Error("missing score diagnostic invocation");
  const d1 = createStrictD1TraceRecorder(db);
  const unavailable = () => { throw Error("unsupported score diagnostic input"); };
  const inputs = createStrictJobInputRecorder({ now: () => nowMs, random: unavailable, randomUUID: unavailable });
  const scope = strictScoreScope(d1.db);
  try {
    const result = await invoke(scope.env, scope.ctx, inputs.inputs);
    scope.assertClean();
    assertScoreResult(kind, result);
    const receipt = { kind, nowMs, result: structuredClone(result), trace: d1.seal(), inputs: inputs.seal() };
    assertScoreCapture(receipt, kind, nowMs, expectedSql);
    d1.assertSealed(); inputs.assertSealed(); scope.assertClean();
    return receipt;
  } catch (error) {
    d1.abort(); inputs.abort();
    throw error;
  }
}
/** Replay the restricted invocation without any real D1 binding. */
export async function replayStrictScoreDiagnostic({ capture, kind, nowMs, expectedSql, invoke }) {
  if (typeof invoke !== "function") throw Error("missing score diagnostic invocation");
  assertScoreCapture(capture, kind, nowMs, expectedSql);
  const receipt = structuredClone(capture);
  assertScoreCapture(receipt, kind, nowMs, expectedSql);
  const d1 = createStrictD1TraceReplay(receipt.trace);
  const inputs = createStrictJobInputReplay(receipt.inputs);
  const scope = strictScoreScope(d1.db);
  try {
    const result = await invoke(scope.env, scope.ctx, inputs.inputs);
    scope.assertClean();
    assertScoreResult(kind, result);
    d1.seal(); inputs.seal();
    d1.assertSealed(); inputs.assertSealed(); scope.assertClean();
    return structuredClone(result);
  } catch (error) {
    d1.abort(); inputs.abort();
    throw error;
  }
}

// Third restricted T00b2 diagnostic: the actual page-render recovery stage
// has one bounded SELECT and a local doorbell transcript. No provisioned
// Queue, clock input, or provider access during replay; never a CPU verdict.
const PAGE_RENDER_DIAGNOSTIC_SQL = "SELECT entity, entity_id FROM public_page_renders WHERE request_version > rendered_version ORDER BY requested_at ASC LIMIT ?";
function pageRenderDiagnosticExpected(kind) {
  if (!["normal", "limit", "invalid"].includes(kind)) throw Error("unsupported page render diagnostic kind");
  const n = kind === "normal" ? 1 : kind === "limit" ? 5 : 0;
  const rows = Array.from({length:n}, (_,i) => ({
    entity:["video","user","event"][i%3], entity_id:"pr-bench-"+(i+1),
  }));
  return {
    request:{op:"all",sql:PAGE_RENDER_DIAGNOSTIC_SQL,binds:[["num",5]],args:[]},
    rows, result:{processed:n,skipped:n===0?1:0},
    doorbells:rows.map(row=>({type:"render-page",kind:row.entity,id:row.entity_id})),
  };
}
function assertPageRenderDiagnosticRecord(value, expected, label) {
  measureD1TracePart(value);
  if (!value || ![Object.prototype,null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length!==Object.keys(expected).length ||
      Object.keys(expected).some(k=>!Object.is(d1TraceOwnValue(value,k,true),expected[k])))
    throw Error("page render diagnostic "+label+" mismatch");
}
function assertPageRenderDiagnosticRows(value, expected) {
  validateD1TraceResult(expected.request,value);
  const rows=d1TraceOwnValue(value,"results",true);
  if(rows.length!==expected.rows.length)throw Error("page render diagnostic row count mismatch");
  for(let i=0;i<rows.length;i++)assertPageRenderDiagnosticRecord(rows[i],expected.rows[i],"row");
}
function assertPageRenderDiagnosticCapture(capture,kind) {
  const expected=pageRenderDiagnosticExpected(kind);
  measureD1TracePart(capture,D1_TRACE_TOTAL_BUDGET);
  if(!capture||![Object.prototype,null].includes(Object.getPrototypeOf(capture))||
      Reflect.ownKeys(capture).length!==5||
      d1TraceOwnValue(capture,"kind",true)!==kind||
      d1TraceOwnValue(capture,"verdict",true)!=="NOT_MEASURED")
    throw Error("page render diagnostic capture identity mismatch");
  assertPageRenderDiagnosticRecord(d1TraceOwnValue(capture,"result",true),expected.result,"result");
  const trace=d1TraceOwnValue(capture,"trace",true),doorbells=d1TraceOwnValue(capture,"doorbells",true);
  validateD1TraceInput(trace,D1_TRACE_SETTLEMENT_MODE);
  if(trace.length!==1||!sameD1TraceRequest(trace[0].request,expected.request))
    throw Error("page render diagnostic D1 request mismatch");
  assertPageRenderDiagnosticRows(trace[0].result,expected);
  if(!Array.isArray(doorbells)||doorbells.length!==expected.doorbells.length||
      Reflect.ownKeys(doorbells).length!==doorbells.length+1)
    throw Error("page render diagnostic doorbell count mismatch");
  for(let i=0;i<doorbells.length;i++)assertPageRenderDiagnosticRecord(
    d1TraceOwnValue(doorbells,String(i),true),expected.doorbells[i],"doorbell");
}
function pageRenderDiagnosticScope(d1,kind) {
  const expected=pageRenderDiagnosticExpected(kind),doorbells=[];
  let prepared=false,bound=false,started=false,settled=false,closed=false,invalid=false;
  const fail=message=>{invalid=true;throw Error("page render diagnostic "+message);};
  const open=()=>{if(invalid||closed)fail("scope invalidated");};
  const guard=target=>new Proxy(Object.freeze(target),{
    get(target,key){open();if(!Object.hasOwn(target,key))fail("unsupported effect");return target[key];},
    set(){return fail("unsupported effect");},defineProperty(){return fail("unsupported effect");},
    deleteProperty(){return fail("unsupported effect");},setPrototypeOf(){return fail("unsupported effect");},
  });
  const db=guard({prepare(...args){
    open();
    if(prepared||args.length!==1||args[0]!==expected.request.sql)fail("D1 request mismatch");
    prepared=true;
    const statement=d1.db.prepare(args[0]);
    return guard({bind(...values){
      open();
      if(bound||values.length!==1||values[0]!==5)fail("D1 binds mismatch");
      bound=true;
      const query=statement.bind(...values);
      return guard({async all(...methodArgs){
        open();
        if(started||methodArgs.length!==0)fail("D1 method mismatch");
        started=true;
        try{
          const receipt=await query.all();
          open();assertPageRenderDiagnosticRows(receipt,expected);settled=true;return receipt;
        }catch(error){invalid=true;throw error;}
      }});
    }});
  }});
  const queue=guard({async send(...args){
    open();
    if(!settled||args.length!==1||doorbells.length>=expected.doorbells.length)fail("doorbell order/count mismatch");
    try{assertPageRenderDiagnosticRecord(args[0],expected.doorbells[doorbells.length],"doorbell");}
    catch(error){invalid=true;throw error;}
    // Queue delivery is deliberately not attempted; retain the exact local
    // transcript independent of later mutation of the supplied message.
    doorbells.push(structuredClone(args[0]));
  }});
  return {
    env:guard({DB:db,PAGE_RENDER_QUEUE:queue}),
    finish(result){
      open();closed=true;
      if(!settled||doorbells.length!==expected.doorbells.length)fail("incomplete invocation");
      assertPageRenderDiagnosticRecord(result,expected.result,"result");
      return {result:structuredClone(result),doorbells:structuredClone(doorbells)};
    },
    assertClean(){if(invalid)throw Error("page render diagnostic scope invalidated");},
    abort(){closed=true;invalid=true;},
  };
}
export async function captureStrictPageRenderRecoveryDiagnostic({db,kind,invoke}) {
  pageRenderDiagnosticExpected(kind);
  if(typeof invoke!=="function")throw Error("missing page render diagnostic invocation");
  const d1=createStrictD1TraceRecorder(db),scope=pageRenderDiagnosticScope(d1,kind);
  try{
    const output=scope.finish(await invoke(scope.env));
    const capture={kind,verdict:"NOT_MEASURED",...output,trace:d1.seal()};
    assertPageRenderDiagnosticCapture(capture,kind);
    d1.assertSealed();scope.assertClean();return capture;
  }catch(error){scope.abort();d1.abort();throw error;}
}
export async function replayStrictPageRenderRecoveryDiagnostic({capture,kind,invoke}) {
  if(typeof invoke!=="function")throw Error("missing page render diagnostic invocation");
  assertPageRenderDiagnosticCapture(capture,kind);
  const saved=structuredClone(capture);
  assertPageRenderDiagnosticCapture(saved,kind);
  const d1=createStrictD1TraceReplay(saved.trace),scope=pageRenderDiagnosticScope(d1,kind);
  try{
    const output=scope.finish(await invoke(scope.env));
    d1.seal();d1.assertSealed();scope.assertClean();
    return {verdict:"NOT_MEASURED",...output};
  }catch(error){scope.abort();d1.abort();throw error;}
}

// Fresh migrated local targets for both phases. LIMIT 8 detects surplus
// rows beyond the complete seven-row maximum fixture.
const PAGE_RENDER_STATE_SQL = "SELECT entity, entity_id, requested_at, rendered_at, request_version, rendered_version FROM public_page_renders ORDER BY requested_at ASC, entity COLLATE BINARY, entity_id COLLATE BINARY LIMIT 8";
function pageRenderDiagnosticState(kind) {
  pageRenderDiagnosticExpected(kind);
  const n=kind==="limit"?6:kind==="normal"?1:0;
  return [{entity:"video",entity_id:"pr-complete",requested_at:0,rendered_at:-1,request_version:2,rendered_version:2},
    ...Array.from({length:n},(_,j)=>{const i=j+1;return {
      entity:["video","user","event"][j%3],entity_id:"pr-bench-"+i,requested_at:i,
      rendered_at:i+100,request_version:2,rendered_version:1,
    };})];
}
function assertPageRenderDiagnosticState(rows,kind) {
  const expected=pageRenderDiagnosticState(kind);
  measureD1TracePart(rows);
  if(!Array.isArray(rows)||rows.length!==expected.length||
      Reflect.ownKeys(rows).length!==rows.length+1)throw Error("page render diagnostic state row count mismatch");
  for(let i=0;i<rows.length;i++)assertPageRenderDiagnosticRecord(
    d1TraceOwnValue(rows,String(i),true),expected[i],"state row");
}
function assertPageRenderDiagnosticReplayOutput(output,kind) {
  const expected=pageRenderDiagnosticExpected(kind);
  measureD1TracePart(output);
  if(!output||![Object.prototype,null].includes(Object.getPrototypeOf(output))||
      Reflect.ownKeys(output).length!==3||d1TraceOwnValue(output,"verdict",true)!=="NOT_MEASURED")
    throw Error("page render diagnostic replay output mismatch");
  assertPageRenderDiagnosticRecord(d1TraceOwnValue(output,"result",true),expected.result,"result");
  const messages=d1TraceOwnValue(output,"doorbells",true);
  if(!Array.isArray(messages)||messages.length!==expected.doorbells.length||
      Reflect.ownKeys(messages).length!==messages.length+1)throw Error("page render diagnostic doorbell count mismatch");
  for(let i=0;i<messages.length;i++)assertPageRenderDiagnosticRecord(
    d1TraceOwnValue(messages,String(i),true),expected.doorbells[i],"doorbell");
}
export async function runPageRenderRecoveryDiagnosticPair({kind,createTarget,profileReplay=false}) {
  pageRenderDiagnosticExpected(kind);
  if(typeof createTarget!=="function")throw Error("missing local page render target");
  let capture,replay,measurement;
  for(const mode of ["capture","replay"]){
    const target=await createTarget(mode);
    try{
      await target.pageRenderSeed(kind);
      assertPageRenderDiagnosticState(await target.pageRenderState(kind),kind);
      const input={mode,kind,...(mode==="replay"?{capture:structuredClone(capture)}:{})};
      let reply;
      if(profileReplay&&mode==="replay"){
        const receipt=await target.pageRenderProfile(input);
        // Recompute from the raw CDP profile instead of trusting reported ms.
        const profile=structuredClone(receipt.profile);
        measurement={scope:"LOCAL_CDP_COLD_REPLAY_HTTP",samples:1,baseline:"NOT_MEASURED",
          inspectorAssociation:"NOT_VERIFIED",...cpuFromProfile(profile),profile};
        reply=receipt.reply;
      }else reply=await target.pageRenderRequest(input);
      if(!reply||reply.ok!==true||reply.verdict!=="NOT_MEASURED"||reply.mode!==mode)
        throw Error("page render diagnostic response mismatch");
      if(mode==="capture"){
        assertPageRenderDiagnosticCapture(reply.value,kind);
        capture=structuredClone(reply.value);
      }else{
        assertPageRenderDiagnosticReplayOutput(reply.value,kind);
        replay=structuredClone(reply.value);
      }
      assertPageRenderDiagnosticState(await target.pageRenderState(kind),kind);
    }finally{await target.cleanup();}
  }
  return {job:"page-render-recovery",kind,verdict:"NOT_MEASURED",stateVerified:true,
    captureStateUnchanged:true,replayStateUnchanged:true,capture,replay,
    ...(profileReplay?{measurement}:{} )};
}

// Restricted second T00b2 candidate: pinned cleanup source, nine serial D1
// operations and explicit time/UUID. Not connected to --run or CPU acceptance.
const AUDIT_CLEANUP_SOURCE_BLOB = "1a78b34678e38bc0a3c365e4a5065e3f401df339";
const AUDIT_CLEANUP_DIAGNOSTIC_UUID = "00000000-0000-4000-8000-000000000609";
export function auditCleanupDiagnosticJobSource(source, rootDir = ROOT) {
  if (typeof source !== "string") throw Error("missing audit cleanup source");
  const bytes = Buffer.from(source, "utf8");
  const blob = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  if (blob !== AUDIT_CLEANUP_SOURCE_BLOB) throw Error("audit cleanup source drift");
  const boundary = source.indexOf("export interface Env {");
  if (boundary < 0) throw Error("audit cleanup source boundary drift");
  const imports = source.slice(0, boundary), body = source.slice(boundary);
  if (body.split("Date.now()").length !== 5 || body.split("crypto.randomUUID()").length !== 2)
    throw Error("audit cleanup logical input drift");
  const sql = [...body.matchAll(/\.prepare\(\s*\x60([^\x60]+)\x60/g)].map(match => match[1]);
  if (sql.length !== 9 || !sql[0].startsWith("SELECT audit_compact_after_days") ||
      sql.slice(1).some(query => !/^(DELETE|UPDATE) /.test(query)))
    throw Error("audit cleanup SQL inventory drift");
  const resolved = imports.replace(/from "(\.\.?\/[^"]+)"/g, (_match, rel) =>
    "from " + JSON.stringify(path.resolve(rootDir, "workers/cleanup", rel).replaceAll("\\", "/")));
  return { sql, source: resolved + "\nexport async function auditCleanupDiagnosticJob(env, _ctx, inputs) {\n" +
    body.replace(/^export /gm, "").replaceAll("Date.now()", "inputs.now()")
      .replaceAll("crypto.randomUUID()", "inputs.randomUUID()") +
    "\nreturn runCleanupWithRetry(env);\n}\n" };
}
function auditCleanupDiagnosticContract(kind, nowMs, sql) {
  if (!["normal", "limit", "invalid"].includes(kind) || nowMs !== FIXED_TIME ||
      !Array.isArray(sql) || sql.length !== 9 || Reflect.ownKeys(sql).length !== 10 ||
      sql.some(query => typeof query !== "string" || !query))
    throw Error("invalid audit cleanup diagnostic identity");
  const now = Math.floor(nowMs / 1000), cap = 500;
  const changes = kind === "normal" ? [1,1,1,1,2,1,2,1] :
    Array(8).fill(kind === "limit" ? cap : 0);
  const params = [[], [now-14*86400,cap], [now-30*86400,cap], [now,cap],
    [now,now-15*60,cap], [now-30*86400,cap], [now,cap], [now,cap], [now-30*86400,cap]];
  return {
    inputs: [{kind:"now",value:nowMs},{kind:"randomUUID",value:AUDIT_CLEANUP_DIAGNOSTIC_UUID},{kind:"now",value:nowMs}],
    requests: sql.map((query,i) => ({op:i===0?"first":"run",sql:query,binds:params[i].map(value=>["num",value]),args:[]})),
    setting: kind === "invalid" ? -5 : 30,
    changes,
    result: {processed:1,failed:0,d1_changes:changes.reduce((sum,n)=>sum+n,0),retry_count:0,external_api_calls:0,quota_stopped:false},
  };
}
function assertAuditCleanupDiagnosticResult(actual, expected) {
  measureD1TracePart(actual);
  if (!actual || ![Object.prototype,null].includes(Object.getPrototypeOf(actual)) ||
      Reflect.ownKeys(actual).length !== Object.keys(expected).length ||
      Object.keys(expected).some(key => !Object.is(d1TraceOwnValue(actual,key),expected[key])))
    throw Error("audit cleanup diagnostic output mismatch");
}
function assertAuditCleanupDiagnosticCapture(capture, kind, nowMs, sql) {
  const contract = auditCleanupDiagnosticContract(kind, nowMs, sql);
  measureD1TracePart(capture,D1_TRACE_TOTAL_BUDGET);
  if (!capture || ![Object.prototype,null].includes(Object.getPrototypeOf(capture)) ||
      Reflect.ownKeys(capture).length !== 5 || d1TraceOwnValue(capture,"kind") !== kind ||
      d1TraceOwnValue(capture,"nowMs") !== nowMs)
    throw Error("audit cleanup diagnostic capture identity mismatch");
  assertAuditCleanupDiagnosticResult(d1TraceOwnValue(capture,"result"),contract.result);
  const inputs = d1TraceOwnValue(capture,"inputs"), trace = d1TraceOwnValue(capture,"trace");
  const inputReplay = createStrictJobInputReplay(inputs);
  if (inputs.length !== contract.inputs.length ||
      contract.inputs.some(entry => !Object.is(inputReplay.inputs[entry.kind](),entry.value)))
    throw Error("audit cleanup diagnostic input mismatch");
  inputReplay.seal();
  validateD1TraceInput(trace,D1_TRACE_SETTLEMENT_MODE);
  if (trace.length !== contract.requests.length) throw Error("audit cleanup diagnostic D1 count mismatch");
  for (let i=0;i<trace.length;i++) {
    const entry=trace[i], request=d1TraceOwnValue(entry,"request"), result=d1TraceOwnValue(entry,"result");
    if (!sameD1TraceRequest(request, contract.requests[i]))
      throw Error("audit cleanup diagnostic D1 request mismatch");
    validateD1TraceResult(request,result);
    if (i===0) {
      if (!result || Reflect.ownKeys(result).length !== 1 ||
          d1TraceOwnValue(result,"audit_compact_after_days") !== contract.setting)
        throw Error("audit cleanup diagnostic setting mismatch");
    } else if (d1TraceOwnValue(d1TraceOwnValue(result,"meta"),"changes") !== contract.changes[i-1]) {
      throw Error("audit cleanup diagnostic per-statement changes mismatch");
    }
  }
}
export async function captureStrictAuditCleanupDiagnostic({db,kind,nowMs,sql,invoke}) {
  const contract = auditCleanupDiagnosticContract(kind,nowMs,sql);
  if (typeof invoke !== "function") throw Error("missing audit cleanup invocation");
  const d1 = createStrictD1TraceRecorder(db);
  const inputs = createStrictJobInputRecorder({now:()=>nowMs,randomUUID:()=>AUDIT_CLEANUP_DIAGNOSTIC_UUID,
    random:()=>{throw Error("unsupported audit cleanup input");}});
  const scope = strictScoreScope(d1.db);
  try {
    const result = await invoke(scope.env,scope.ctx,inputs.inputs);
    scope.assertClean();
    assertAuditCleanupDiagnosticResult(result,contract.result);
    const capture = {kind,nowMs,result:structuredClone(result),trace:d1.seal(),inputs:inputs.seal()};
    assertAuditCleanupDiagnosticCapture(capture,kind,nowMs,sql);
    d1.assertSealed(); inputs.assertSealed(); scope.assertClean();
    return capture;
  } catch(error) {d1.abort();inputs.abort();throw error;}
}
export async function replayStrictAuditCleanupDiagnostic({capture,kind,nowMs,sql,invoke}) {
  const contract = auditCleanupDiagnosticContract(kind,nowMs,sql);
  if (typeof invoke !== "function") throw Error("missing audit cleanup invocation");
  assertAuditCleanupDiagnosticCapture(capture,kind,nowMs,sql);
  const receipt = structuredClone(capture);
  assertAuditCleanupDiagnosticCapture(receipt,kind,nowMs,sql);
  const d1=createStrictD1TraceReplay(receipt.trace), inputs=createStrictJobInputReplay(receipt.inputs);
  const scope=strictScoreScope(d1.db);
  try {
    const result=await invoke(scope.env,scope.ctx,inputs.inputs);
    scope.assertClean();
    assertAuditCleanupDiagnosticResult(result,contract.result);
    d1.seal();inputs.seal();d1.assertSealed();inputs.assertSealed();scope.assertClean();
    return structuredClone(result);
  } catch(error) {d1.abort();inputs.abort();throw error;}
}

// Independent persisted-state projection for the restricted cleanup fixture.
// Unordered SQL LIMIT may choose different valid IDs. Verify category counts,
// changed fields and total coverage without inventing a provider ordering.
export function auditCleanupDiagnosticStateSql(kind) {
  if (!["normal","limit","invalid"].includes(kind)) throw Error("invalid audit cleanup state kind");
  const now=Math.floor(FIXED_TIME/1000),old=now-400*86400,bad=kind==="invalid";
  const at=bad?now:old,expiry=bad?"expires_at IS NULL":"expires_at = "+old;
  const playlist="event_youtube_playlist_sync_runs";
  const pbase="event_id='bench-event' AND playlist_id='PLbench' AND trigger='scheduled' AND dispatch_source='cron' AND started_at="+at+" AND created_at="+at;
  const abase="table_name='videos' AND target_id='v' AND operation='UPDATE' AND actor_user_id='bench-user'";
  const columns=[];
  const add=(key,table,where="1")=>columns.push("(SELECT COUNT(*) FROM "+table+" WHERE "+where+") AS "+key);
  add("settingsTotal","system_settings");
  add("settingsMatch","system_settings","id='default' AND audit_compact_after_days="+(bad?-5:30));
  add("eventsTotal","events");
  add("eventsMatch","events","id='bench-event' AND title='Bench event'");
  add("outboxTotal","notification_outbox");
  for(const status of ["sent","failed"])add(status,"notification_outbox","id LIKE '"+status+"-%' AND status='"+status+"' AND recipient_user_id='bench-user' AND type='dm' AND payload_json='{}' AND created_at="+at);
  add("importsTotal","spreadsheet_import_runs");
  add("importsMatch","spreadsheet_import_runs","operator_user_id='bench-user' AND table_name='videos' AND mode='insert' AND "+(bad?"consumed_at IS NULL AND expires_at="+(now+86400)+" AND created_at="+(now-10):"consumed_at="+(old+5)+" AND expires_at="+(old+10)+" AND created_at="+old));
  add("playlistTotal",playlist);
  add("staleRunning",playlist,pbase+" AND run_id LIKE 'stale-%' AND status='running' AND finished_at IS NULL");
  add("staleSkipped",playlist,pbase+" AND run_id LIKE 'stale-%' AND status='skipped' AND finished_at="+now+" AND duration_ms="+((now-old)*1000)+" AND detail_code='lease_expired'");
  add("staleInvalid",playlist,pbase+" AND run_id LIKE 'stale-%' AND status='succeeded' AND finished_at IS NULL");
  add("done",playlist,pbase+" AND run_id LIKE 'done-%' AND status='succeeded' AND "+(bad?"finished_at IS NULL":"finished_at="+old));
  add("auditTotal","audit_logs");
  for(const [key,status] of [["restorablePending","restorable"],["restorableExpired","expired"],["restorableInvalid","not_restorable"]])
    add(key,"audit_logs",abase+" AND id LIKE 'restorable-%' AND restore_status='"+status+"' AND "+expiry+" AND created_at="+now);
  add("expiredRows","audit_logs",abase+" AND id LIKE 'expired-%' AND "+expiry+" AND created_at="+now);
  add("compactBefore","audit_logs",abase+" AND id LIKE 'compact-%' AND created_at="+old+" AND before_json='{\"title\":\"before\"}'");
  add("compactAfter","audit_logs",abase+" AND id LIKE 'compact-%' AND created_at="+old+" AND before_json IS NULL AND after_json IS NULL AND inverse_patch_json IS NULL");
  add("compactInvalid","audit_logs",abase+" AND id LIKE 'compact-%' AND created_at="+now+" AND before_json IS NULL AND after_json IS NULL AND inverse_patch_json IS NULL");
  return "SELECT "+columns.join(", ");
}
export function assertAuditCleanupDiagnosticState(rows,kind,phase) {
  if(!["normal","limit","invalid"].includes(kind)||!["seed","capture"].includes(phase))
    throw Error("invalid audit cleanup state identity");
  const count=kind==="limit"?600:1,bad=kind==="invalid",after=phase==="capture"&&!bad;
  const remain=after?count-Math.min(count,500):count;
  const expected={settingsTotal:1,settingsMatch:1,eventsTotal:1,eventsMatch:1,
    outboxTotal:remain*2,sent:remain,failed:remain,importsTotal:remain,importsMatch:remain,
    playlistTotal:after?(kind==="limit"?700:0):count*2,
    staleRunning:bad?0:remain,staleSkipped:0,staleInvalid:bad?count:0,done:after?0:count,
    auditTotal:after?(kind==="limit"?1300:1):count*3,
    restorablePending:bad?0:remain,restorableExpired:0,restorableInvalid:bad?count:0,
    expiredRows:after?0:count,compactBefore:bad?0:remain,
    compactAfter:after?Math.min(count,500):0,compactInvalid:bad?count:0};
  measureD1TracePart(rows);
  if(!Array.isArray(rows)||rows.length!==1||Reflect.ownKeys(rows).length!==2)
    throw Error("audit cleanup state row count mismatch");
  const row=d1TraceOwnValue(rows,"0"), keys=Object.keys(expected);
  if(!row||![Object.prototype,null].includes(Object.getPrototypeOf(row))||Reflect.ownKeys(row).length!==keys.length)
    throw Error("audit cleanup state shape mismatch");
  const variable=after&&kind==="limit"?new Set(["staleSkipped","done","restorablePending","restorableExpired","expiredRows"]):new Set();
  const got={};
  for(const key of keys){
    const v=d1TraceOwnValue(row,key);
    if(!Number.isSafeInteger(v)||v<0||(!variable.has(key)&&v!==expected[key]))
      throw Error("audit cleanup state mismatch: "+key);
    got[key]=v;
  }
  if(variable.size&&(got.staleSkipped>500||got.done<100||got.done>600||got.staleSkipped+got.done!==600||
      got.restorablePending>100||got.restorableExpired>500||got.expiredRows<100||got.expiredRows>600||
      got.restorablePending+got.restorableExpired+got.expiredRows!==700))
    throw Error("audit cleanup bounded state distribution mismatch");
  return got;
}
// Diagnostic-only fingerprints of deterministic fixture columns. Omit volatile
// schema defaults: this is not a full-table hash or native provider parity.
const AUDIT_CLEANUP_STATE_COLUMNS = Object.freeze({
  user:["id","name","discord_id","is_notification_enabled"],
  system_settings:["id","audit_compact_after_days"],
  events:["id","title"],
  notification_outbox:["id","recipient_user_id","type","payload_json","status","created_at"],
  spreadsheet_import_runs:["nonce","operator_user_id","table_name","mode","payload_hash","schema_fingerprint","expires_at","consumed_at","created_at"],
  event_youtube_playlist_sync_runs:["run_id","event_id","playlist_id","trigger","dispatch_source","status","started_at","created_at","finished_at","duration_ms","detail_code"],
  audit_logs:["id","table_name","target_id","operation","actor_user_id","restore_status","expires_at","created_at","before_json","after_json","inverse_patch_json"],
});
const AUDIT_CLEANUP_STATE_CAPS = Object.freeze({
  user:1,system_settings:1,events:1,notification_outbox:1200,spreadsheet_import_runs:600,
  event_youtube_playlist_sync_runs:1200,audit_logs:1800,
});
const AUDIT_CLEANUP_STATE_COUNT_KEYS = Object.freeze({
  user:null,system_settings:"settingsTotal",events:"eventsTotal",notification_outbox:"outboxTotal",
  spreadsheet_import_runs:"importsTotal",event_youtube_playlist_sync_runs:"playlistTotal",audit_logs:"auditTotal",
});
export async function auditCleanupDiagnosticFingerprints(db) {
  const fingerprints={};
  for(const [table,columns] of Object.entries(AUDIT_CLEANUP_STATE_COLUMNS)){
    const cap=AUDIT_CLEANUP_STATE_CAPS[table];
    const sql="SELECT "+columns.map(key=>'"'+key+'"').join(", ")+" FROM \""+table+
      "\" ORDER BY \""+columns[0]+"\" COLLATE BINARY LIMIT "+(cap+1);
    const result=await db.prepare(sql).all();
    if(result?.success!==true||!Array.isArray(result.results)||result.results.length>cap||
        Reflect.ownKeys(result.results).length!==result.results.length+1)
      throw Error("audit cleanup fingerprint query mismatch: "+table);
    const rows=[];
    let previous=null,bytesUsed=0;
    for(let i=0;i<result.results.length;i++){
      const row=d1TraceOwnValue(result.results,String(i));
      if(!row||![Object.prototype,null].includes(Object.getPrototypeOf(row))||
          Reflect.ownKeys(row).length!==columns.length)throw Error("audit cleanup fingerprint row shape: "+table);
      bytesUsed+=measureD1TracePart(row);
      if(bytesUsed>D1_TRACE_PART_BUDGET)throw Error("audit cleanup fingerprint byte budget exceeded");
      const values=columns.map(key=>{
        const value=d1TraceOwnValue(row,key);
        if(value!==null&&typeof value!=="string"&&
            !(typeof value==="number"&&Number.isSafeInteger(value)&&!Object.is(value,-0)))
          throw Error("audit cleanup fingerprint cell: "+table+"."+key);
        return value;
      });
      const id=values[0];
      // Fixture IDs are ASCII, so BINARY and JS ordering agree.
      if(typeof id!=="string"||!/^[\x21-\x7e]+$/.test(id)||(previous!==null&&id<=previous))
        throw Error("audit cleanup fingerprint identity/order: "+table);
      previous=id;rows.push(values);
    }
    // Canonical arrays use pinned column order, not provider object order.
    const bytes=new TextEncoder().encode(JSON.stringify([table,columns,rows]));
    if(bytes.byteLength>D1_TRACE_PART_BUDGET)throw Error("audit cleanup fingerprint byte budget exceeded");
    const digest=new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
    const sha256=Array.from(digest,b=>b.toString(16).padStart(2,"0")).join("");
    fingerprints[table]={count:rows.length,sha256};
  }
  return fingerprints;
}
function assertAuditCleanupDiagnosticSnapshot(snapshot,kind,phase) {
  measureD1TracePart(snapshot);
  if(!snapshot||snapshot.ok!==true||Reflect.ownKeys(snapshot).length!==3)
    throw Error("audit cleanup snapshot shape mismatch");
  const projection=assertAuditCleanupDiagnosticState(d1TraceOwnValue(snapshot,"rows"),kind,phase);
  const raw=d1TraceOwnValue(snapshot,"fingerprints"),tables=Object.keys(AUDIT_CLEANUP_STATE_COLUMNS);
  if(!raw||![Object.prototype,null].includes(Object.getPrototypeOf(raw))||Reflect.ownKeys(raw).length!==tables.length)
    throw Error("audit cleanup fingerprint set mismatch");
  const fingerprints={};
  for(const table of tables){
    const entry=d1TraceOwnValue(raw,table),key=AUDIT_CLEANUP_STATE_COUNT_KEYS[table];
    if(!entry||![Object.prototype,null].includes(Object.getPrototypeOf(entry))||Reflect.ownKeys(entry).length!==2)
      throw Error("audit cleanup fingerprint receipt shape: "+table);
    const count=d1TraceOwnValue(entry,"count"),sha256=d1TraceOwnValue(entry,"sha256");
    if(count!==(key===null?1:projection[key])||typeof sha256!=="string"||!/^[a-f0-9]{64}$/.test(sha256))
      throw Error("audit cleanup fingerprint receipt mismatch: "+table);
    fingerprints[table]={count,sha256};
  }
  return {projection,fingerprints};
}
function assertAuditCleanupDiagnosticFingerprintEquality(before,after,tables,message) {
  for(const table of tables)
    if(before[table].count!==after[table].count||before[table].sha256!==after[table].sha256)
      throw Error(message+": "+table);
}

export async function runAuditCleanupDiagnosticPair({kind,sql,createTarget}) {
  const nowMs=FIXED_TIME;
  auditCleanupDiagnosticContract(kind,nowMs,sql);
  if(typeof createTarget!=="function")throw Error("missing local audit cleanup target");
  let capture,captureState,captureSeed;
  const tables=Object.keys(AUDIT_CLEANUP_STATE_COLUMNS);
  for(const mode of ["capture","replay"]){
    const target=await createTarget(mode);
    try{
      await target.auditSeed(kind);
      const seeded=assertAuditCleanupDiagnosticSnapshot(await target.auditState(kind),kind,"seed");
      if(mode==="capture")captureSeed=seeded;
      else assertAuditCleanupDiagnosticFingerprintEquality(captureSeed.fingerprints,seeded.fingerprints,tables,"audit cleanup seeded fingerprint mismatch");
      const reply=await target.auditRequest({mode,kind,nowMs,...(mode==="replay"?{capture}:{})});
      if(!reply||reply.ok!==true||reply.verdict!=="NOT_MEASURED"||reply.mode!==mode)
        throw Error("audit cleanup diagnostic response mismatch");
      if(mode==="capture"){
        assertAuditCleanupDiagnosticCapture(reply.value,kind,nowMs,sql);
        capture=structuredClone(reply.value);
      }else assertAuditCleanupDiagnosticResult(reply.value,auditCleanupDiagnosticContract(kind,nowMs,sql).result);
      const state=assertAuditCleanupDiagnosticSnapshot(await target.auditState(kind),kind,mode==="capture"?"capture":"seed");
      if(mode==="capture"){
        assertAuditCleanupDiagnosticFingerprintEquality(seeded.fingerprints,state.fingerprints,
          kind==="invalid"?tables:["user","events","system_settings"],"audit cleanup capture changed immutable fixture fingerprint");
        captureState=state.projection;
      }else{
        if(JSON.stringify(state.projection)!==JSON.stringify(seeded.projection))throw Error("audit cleanup replay changed projected state");
        assertAuditCleanupDiagnosticFingerprintEquality(seeded.fingerprints,state.fingerprints,tables,"audit cleanup replay changed fixture fingerprint");
      }
    }finally{await target.cleanup();}
  }
  return {job:"audit-cleanup",kind,verdict:"NOT_MEASURED",projectedStateVerified:true,
    replayProjectionUnchanged:true,seedFingerprintsMatch:true,replayFixtureFingerprintsUnchanged:true,
    captureState,result:capture.result};
}
const AUDIT_CLEANUP_DIAGNOSTIC_DEPENDENCIES = Object.freeze({
  "workers/cleanup/retention.ts":"591f9f12890da77aa9ff925e5d14f21eeaa7eb4e",
  "workers/shared/safeLog.ts":"abcc639bfe5d02218cb5e506551a760a03a7c595",
  "workers/shared/abort.ts":"881ecee465ce0e87e3359ef9735977be355db86a",
});
function readAuditCleanupDiagnosticSource(rootDir=ROOT){
  for(const [rel,sha] of Object.entries(AUDIT_CLEANUP_DIAGNOSTIC_DEPENDENCIES)){
    const bytes=fs.readFileSync(path.join(rootDir,rel));
    if(createHash("sha1").update("blob "+bytes.length+"\0").update(bytes).digest("hex")!==sha)
      throw Error("audit cleanup dependency drift: "+rel);
  }
  const source=fs.readFileSync(path.join(rootDir,"workers/cleanup/index.ts"),"utf8");
  auditCleanupDiagnosticJobSource(source,rootDir);
  return source;
}

// Bound each requested phase before any Worker, D1 fixture or profiler starts.
// The default/minimum 50-sample campaign and small explicit probes remain valid.
export const MAX_BACKGROUND_PHASE_SAMPLES = 500;
export function parseArgs(args) {
  const opts = { dryRun: false, run: false, samples: MIN_SAMPLES, coldSamples: MIN_SAMPLES,
    warmup: 10, port: 8789, inspectorPort: 9240, out: null, probe: false, only: null, scoreDiagnostic: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = () => { const v = args[++i]; if (!v || v.startsWith("--")) throw Error(arg + " requires value"); return v; };
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--run") opts.run = true;
    else if (arg === "--score-diagnostic") opts.scoreDiagnostic = true;
    else if (arg === "--audit-cleanup-diagnostic") opts.auditCleanupDiagnostic = true;
    else if (arg === "--page-render-diagnostic") opts.pageRenderDiagnostic = true;
    else if (arg === "--profile-replay") opts.profileReplay = true;
    else if (arg === "--samples") opts.samples = Number(value());
    else if (arg === "--cold-samples") opts.coldSamples = Number(value());
    else if (arg === "--warmup") opts.warmup = Number(value());
    else if (arg === "--port") opts.port = Number(value());
    else if (arg === "--inspector-port") opts.inspectorPort = Number(value());
    else if (arg === "--out") opts.out = value();
    else if (arg === "--probe") opts.probe = true;
    else if (arg === "--render") opts.render = value();
    else if (arg === "--only") opts.only = value().split(",");
    else throw Error("Unsupported argument (remote options prohibited): " + arg);
  }
  if (opts.profileReplay && !opts.pageRenderDiagnostic) throw Error("--profile-replay requires --page-render-diagnostic");
  if (opts.scoreDiagnostic || opts.auditCleanupDiagnostic || opts.pageRenderDiagnostic) {
    if ([opts.scoreDiagnostic,opts.auditCleanupDiagnostic,opts.pageRenderDiagnostic].filter(Boolean).length!==1) throw Error("choose exactly one restricted diagnostic");
    const flag = opts.scoreDiagnostic ? "--score-diagnostic" : opts.auditCleanupDiagnostic ? "--audit-cleanup-diagnostic" : "--page-render-diagnostic";
    for (let i=0; i<args.length; i++) {
      if (args[i] === "--port" || args[i] === "--out" ||
          (opts.profileReplay&&args[i]==="--inspector-port")) { i++; continue; }
      if (opts.profileReplay&&args[i]==="--profile-replay") continue;
      if (args[i] !== flag) throw Error((opts.scoreDiagnostic ? "score diagnostic" : opts.auditCleanupDiagnostic ? "audit cleanup diagnostic" : "page render diagnostic") + " accepts only --port and --out");
    }
    if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535 || opts.port === opts.inspectorPort ||
        !Number.isInteger(opts.inspectorPort) || opts.inspectorPort < 1024 || opts.inspectorPort > 65535)
      throw Error("invalid local port");
    return opts;
  }
  if (opts.render) {
    // Rendering persisted evidence is offline and never performs a campaign.
    // Reject mixed modes and ignored campaign options before reading a file.
    if (args.length !== 2 || args[0] !== "--render")
      throw Error("--render accepts only a report filename; measurement options are not allowed");
    return opts;
  }
  if (opts.dryRun === opts.run) throw Error("choose exactly one of --dry-run and --run");
  for (const k of ["samples", "coldSamples", "warmup", "port", "inspectorPort"])
    if (!Number.isSafeInteger(opts[k]) || opts[k] < 0) throw Error(k + " must be a non-negative integer within the safe range");
  for (const k of ["samples", "coldSamples", "warmup"])
    if (opts[k] > MAX_BACKGROUND_PHASE_SAMPLES) throw Error(k + " exceeds phase sample cap " + MAX_BACKGROUND_PHASE_SAMPLES);
  if (!opts.probe && (opts.samples < MIN_SAMPLES || opts.coldSamples < MIN_SAMPLES)) throw Error("50+ samples per kind required");
  // An ordinary campaign with fewer than the required discarded warmups
  // cannot qualify even if all measured samples succeed. Reject it before
  // acquiring a Worker target; retain the small diagnostic probe and dry run.
  if (opts.run && !opts.probe && !validBackgroundWarmupCount(opts.warmup))
    throw Error(MIN_BACKGROUND_WARMUP + "+ warmups per warm kind required for a campaign");
  if (opts.probe && !opts.run) throw Error("--probe requires --run");
  if (opts.probe && opts.only === null) throw Error("--probe requires explicit --only measured jobs");
  if (opts.only !== null) {
    // Empty IDs take precedence over duplicates, including "," and ",,".
    if (opts.only.some(id => !id)) throw Error("--only requires nonempty measured job IDs");
    if (new Set(opts.only).size !== opts.only.length) throw Error("--only requires unique measured job IDs");
    for (const id of opts.only) {
      const job = jobById(id);
      if (!job) throw Error("unknown job: " + id);
      if (job.golden) throw Error("--only requires measured job IDs, not golden-only: " + id);
    }
  }
  if (opts.port < 1024 || opts.port > 65535 || opts.inspectorPort < 1024 ||
      opts.inspectorPort > 65535 || opts.port === opts.inspectorPort) throw Error("invalid local port");
  return opts;
}
export function limitRecommendation(oneItemMaxMs) {
  return Number.isFinite(oneItemMaxMs) && oneItemMaxMs > 0 ? Math.floor(7 / oneItemMaxMs) : null;
}
/**
 * D-14-1: judge() on the MAX, plus: when the same-run BASELINE max is >= 4 ms and the measured max is
 * 4-12 ms the number is not trustworthy -> INCONCLUSIVE (never an approval).
 */
export function backgroundVerdict(maxMs, noiseMs = 0, resolutionMs = 0) {
  if (maxMs != null && noiseMs >= 4 && maxMs >= 4 && maxMs <= 12) return "INCONCLUSIVE";
  // cpuFromProfile emits integer microseconds divided by 1000. Preserve
  // those exact receipts at the strict budget boundary; a decimal
  // subtraction such as 8.001 - 0.001 can round below 8 in binary64.
  // Do not quantize arbitrary historical non-microsecond observations.
  const exactUs = ms => {
    if (!Number.isFinite(ms) || ms < 0) return null;
    const us = Math.round(ms * 1000);
    return Number.isSafeInteger(us) && us / 1000 === ms ? us : null;
  };
  const maxUs = exactUs(maxMs), noiseUs = exactUs(noiseMs), resolutionUs = exactUs(resolutionMs);
  if (maxUs !== null && noiseUs !== null && resolutionUs !== null) {
    const budgetUs = BUDGET_MS * 1000;
    // Subtract from the bounded budget rather than adding large integers.
    if (maxUs < budgetUs - resolutionUs) return "PASS";
    if (maxUs - noiseUs >= budgetUs) return "FAIL";
    return "INCONCLUSIVE";
  }
  return judge(maxMs, BUDGET_MS, { kind: "lt", noiseMs, resolutionMs });
}
export function judgeBackground(values, noiseMs = 0, resolutionMs = 0) {
  const stats = summarize(values);
  return { ...stats, noiseMs, resolutionMs,
    verdict: backgroundVerdict(stats.max, noiseMs, resolutionMs) };
}

// Fixed synthetic bodies for allow-listed hosts. Active only while a named job runs; every
// other host still fails closed. Written as one function expression so it can be inlined.
export const SYNTHETIC_RESPONDER = `(url, init) => {
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const host = url.hostname, p = url.pathname;
  if (host === "discord.com") {
    if (/\\/users\\/@me\\/channels$/.test(p)) return json({ id: "1000000000000000001" });
    if (/\\/channels\\/[0-9]+\\/messages$/.test(p)) return json({ id: "1000000000000000002" });
    return null;
  }
  if (host === "www.googleapis.com" && p === "/youtube/v3/videos") {
    const ids = (url.searchParams.get("id") ?? "").split(",").filter(id => id && !id.startsWith("missing-"));
    return json({ items: ids.map(id => ({ id,
      status: { privacyStatus: "public", uploadStatus: "processed", embeddable: true },
      contentDetails: { duration: "PT3M20S" }, statistics: { viewCount: "1234" } })) });
  }
  if (host === "www.googleapis.com" && p === "/youtube/v3/playlistItems") {
    return init?.method === "POST" ? json({ id: "bench-pli-" + Math.random().toString(36).slice(2) }) : json({ items: [] });
  }
  if (host === "oauth2.googleapis.com" && p === "/token") return json({ access_token: "bench-access-token", expires_in: 3600 });
  if (host === "analyticsdata.googleapis.com" && p.endsWith(":runReport")) {
    const pages = globalThis.__ga4pages ?? [];
    let offset = 0;
    try { offset = Number(JSON.parse(init?.body ?? "{}").offset ?? 0); } catch { offset = 0; }
    const page = pages[Math.floor(offset / 10000)];
    return page === undefined ? json({ error: "bench page missing" }, 500) : new Response(page, { status: 200, headers: { "content-type": "application/json" } });
  }
  return null;
}`;

/**
 * Ephemeral Worker generated as a file. It imports the entry only after
 * assigning fetch's fail-closed trap, and only exposes localhost bench routes.
 */
// T00b2 restricted local-only score diagnostic. Do not alter production
// imports or global Date. Fail closed on any drift in the pinned job source.
const SCORE_DIAGNOSTIC_SOURCE_BLOB = "c4294048c025b42e441e6543b709b20ff91c7ad6";
export function scoreDiagnosticJobSource(source, rootDir = ROOT) {
  if (typeof source !== "string") throw Error("missing score diagnostic source");
  const bytes = Buffer.from(source, "utf8");
  const blob = createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  if (blob !== SCORE_DIAGNOSTIC_SOURCE_BLOB) throw Error("score diagnostic source drift");
  const signature = "export async function recalcScoreBatch(\n  env: Env,\n  signal?: AbortSignal,\n): Promise<ScoreBatchResult> {";
  const start = source.indexOf(signature);
  if (start < 0 || source.indexOf(signature, start + 1) !== -1)
    throw Error("score diagnostic signature drift");
  const body = source.slice(start + signature.length);
  const clock = "Math.floor(Date.now() / 1000)";
  if (body.split(clock).length !== 2) throw Error("score diagnostic clock drift");
  const sql = body.match(/\x60(UPDATE videos[\s\S]*?)\x60/);
  if (!sql) throw Error("score diagnostic SQL drift");
  const resolve = p => JSON.stringify(path.join(rootDir, p).replaceAll("\\", "/"));
  return {
    sql: sql[1],
    // Actual pinned function body; only signature and its single logical
    // clock expression are rewritten. Native imports and abort guard remain.
    source: [
      "import { safeErrorSummary } from " + resolve("workers/shared/safeLog.ts") + ";",
      "import { abortGuard } from " + resolve("workers/shared/abort.ts") + ";",
      'const throwIfAborted = abortGuard("score recalculation aborted");',
      "const SCORE_FORCE_REFRESH_SEC = 72 * 60 * 60;",
      "const SCORE_RECALC_BATCH_SIZE = 150;",
      "async function scoreDiagnosticJob(env, _ctx, inputs) {",
      "  const signal = undefined;",
      body.replace(clock, "Math.floor(inputs.now() / 1000)"),
    ].join("\n"),
  };
}
// The Worker must not import this Node-only benchmark entry. Serialize the
// same explicitly enumerated helper functions and data, not a second adapter.
function scoreDiagnosticPrelude(jobSource, rootDir) {
  const job = scoreDiagnosticJobSource(jobSource, rootDir);
  const constants = { D1_TRACE_TOTAL_BUDGET, D1_TRACE_PART_BUDGET, D1_TRACE_TEXT_LIMIT,
    D1_TRACE_BINARY_BIND_LIMIT, D1_TRACE_MAX_ITEMS, D1_TRACE_ENTRY_OVERHEAD,
    D1_TRACE_SETTLEMENT_MODE, D1_TRACE_CAUSAL_MODE, JOB_INPUT_TAPE_LIMIT, JOB_INPUT_KINDS };
  const functions = [
    requireD1SettlementMode, d1TraceTextBytes, d1TraceOwnValue, d1TraceBufferBytes,
    measureD1TracePart, sameD1TraceRequest, validateD1TraceInput, canonicalD1TraceBind, canonicalD1TraceBinds,
    canonicalD1TraceMethodArgs, strictD1BatchStatements, validateD1TraceResult,
    createStrictD1TraceReplay, createStrictD1TraceRecorder, validateJobInput, jobInputPorts,
    createStrictJobInputRecorder, createStrictJobInputReplay, expectedScoreResult,
    assertScoreResult, assertScoreFixtureIdentity, assertScoreCapture, strictScoreScope,
    captureStrictScoreDiagnostic, replayStrictScoreDiagnostic, scoreDiagnosticWireJson, readScoreDiagnosticText,
  ];
  return [
    job.source,
    ...Object.entries(constants).map(([key, value]) => "const " + key + " = " + JSON.stringify(value) + ";"),
    ...functions.map(fn => fn.toString()),
    "const scoreDiagnosticSql = " + JSON.stringify(job.sql) + ";",
    "let scoreDiagnosticBusy = false;",
  ].join("\n");
}
export async function readScoreDiagnosticText(message, maxBytes = D1_TRACE_PART_BUDGET) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > D1_TRACE_PART_BUDGET) throw Error("invalid score diagnostic wire budget");
  if (message.body === null) return "";
  if (!message.body || typeof message.body.getReader !== "function") throw Error("invalid score diagnostic wire body");
  const reader = message.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  // This helper is also embedded in generated diagnostic Workers. Keep the
  // independent local iteration limit here; empty chunks count as reads.
  const maxChunks = 65_536;
  let bytes = 0, chunks = 0, text = "", complete = false;
  try {
    while (true) {
      const receipt = await reader.read();
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
          typeof receipt.done !== "boolean" || (receipt.done && receipt.value !== undefined)) {
        throw Error("invalid score diagnostic wire receipt");
      }
      const { done, value } = receipt;
      if (done) break;
      if (!(value instanceof Uint8Array) || value.byteLength > maxBytes - bytes) throw Error("score diagnostic wire budget exceeded");
      if (++chunks > maxChunks) throw Error("score diagnostic wire chunk limit exceeded");
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    complete = true;
    return text;
  } finally {
    // Do not await cancellation or let synchronous/rejected cleanup replace
    // an invalid receipt's original failure. A successful read still requires
    // its reader to be released normally.
    if (!complete) {
      try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* best effort */ }
    }
    try { reader.releaseLock(); } catch (error) { if (complete) throw error; }
  }
}

// A trace may contain binary or undefined in the generic adapter. This
// diagnostic uses JSON over localhost; reject lossy wire values explicitly.
function scoreDiagnosticWireJson(value) {
  measureD1TracePart(value, D1_TRACE_TOTAL_BUDGET);
  const visit = v => {
    if (v === null || typeof v === "string" || typeof v === "boolean") return;
    if (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0)) return;
    if (!v || typeof v !== "object") throw Error("non-JSON score diagnostic value");
    if (Array.isArray(v)) {
      if (Reflect.ownKeys(v).length !== v.length + 1) throw Error("non-JSON score diagnostic array");
      for (let i = 0; i < v.length; i++) visit(d1TraceOwnValue(v, String(i)));
      return;
    }
    if (![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw Error("non-JSON score diagnostic object");
    for (const key of Reflect.ownKeys(v)) {
      const descriptor = Object.getOwnPropertyDescriptor(v, key);
      if (typeof key !== "string" || !descriptor?.enumerable) throw Error("non-JSON score diagnostic key");
      visit(d1TraceOwnValue(v, key));
    }
  };
  visit(value);
  const text = JSON.stringify(value);
  if (text.length > D1_TRACE_PART_BUDGET || new TextEncoder().encode(text).byteLength > D1_TRACE_PART_BUDGET) throw Error("score diagnostic wire budget exceeded");
  return text;
}
const SCORE_DIAGNOSTIC_ROUTE = [
  "  if (url.pathname === '/__bench/score-diagnostic' && req.method === 'POST') {",
  "    if (scoreDiagnosticBusy) return Response.json({ok:false, reason:'diagnostic_busy'}, {status:409});",
  "    scoreDiagnosticBusy = true;",
  "    const before = outbound, beforeSyn = synthetic;",
  "    try {",
  "      const text = await readScoreDiagnosticText(req);",
  "      const input = JSON.parse(text);",
  "      const { mode, kind, nowMs, capture } = input;",
  "      const keys = mode === 'capture' ? ['mode','kind','nowMs'] : mode === 'replay' ? ['mode','kind','nowMs','capture'] : [];",
  "      if (!keys.length || !input || Object.keys(input).length !== keys.length || keys.some(k => !Object.hasOwn(input,k))) throw Error('diagnostic request shape');",
  "      const spec = {kind, nowMs, expectedSql:scoreDiagnosticSql, invoke:scoreDiagnosticJob};",
  "      const value = mode === 'capture' ? await captureStrictScoreDiagnostic({...spec,db:env.DB}) : await replayStrictScoreDiagnostic({...spec,capture});",
  "      if (outbound !== before || synthetic !== beforeSyn) throw Error('diagnostic external effect');",
  "      return new Response(scoreDiagnosticWireJson({ok:true,verdict:'NOT_MEASURED',mode,value}), {headers:{'content-type':'application/json'}});",
  "    } catch { return Response.json({ok:false,verdict:'NOT_MEASURED',reason:'score_diagnostic_failed'}, {status:422}); }",
  "    finally { scoreDiagnosticBusy = false; }",
  "  }",
];

// Projected persisted state of the bounded score fixture; this does not
// certify effects on arbitrary tables or other jobs.
const SCORE_STATE_SQL = "SELECT v.id, v.visibility_status, v.scheduled_time, v.app_like_count, v.updated_at, v.score, v.score_updated_at, ym.view_count, ym.updated_at AS metadata_updated_at, ym.sync_status FROM videos v LEFT JOIN video_youtube_metadata ym ON ym.video_id=v.id ORDER BY v.id COLLATE BINARY LIMIT 201";
export function scoreDiagnosticExpectedState(kind, phase, nowMs = FIXED_TIME) {
  expectedScoreResult(kind);
  if (nowMs !== FIXED_TIME || !["seed","capture"].includes(phase)) throw Error("invalid score state identity");
  const now = Math.floor(nowMs/1000), n = kind === "limit" ? 200 : 1;
  const rows = Array.from({length:n}, (_,j) => {
    const i=j+1;
    return {id:"score-video-"+i,visibility_status:kind==="invalid"?"pending":"public",
      scheduled_time:now-86400-i*3600,app_like_count:i%7,updated_at:now-100,
      score:0,score_updated_at:null,view_count:i*11,metadata_updated_at:now-90,sync_status:"synced"};
  }).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  if(phase==="capture" && kind!=="invalid") for(const row of rows.slice(0,150)) {
    row.score=row.view_count+row.app_like_count*5-(now-row.scheduled_time)/86400*0.1;
    row.score_updated_at=now;
  }
  return rows;
}
function assertScoreDiagnosticState(actual, kind, phase) {
  const expected=scoreDiagnosticExpectedState(kind,phase);
  measureD1TracePart(actual);
  if(!Array.isArray(actual)||actual.length!==expected.length||Reflect.ownKeys(actual).length!==expected.length+1)
    throw Error("score diagnostic state row count mismatch");
  for(let i=0;i<expected.length;i++) {
    const got=d1TraceOwnValue(actual,String(i)),want=expected[i];
    if(!got||![Object.prototype,null].includes(Object.getPrototypeOf(got))||Reflect.ownKeys(got).length!==Object.keys(want).length)
      throw Error("score diagnostic state row shape mismatch");
    for(const key of Object.keys(want)) {
      const value=d1TraceOwnValue(got,key);
      const equal=key==="score"&&phase==="capture"&&want.score_updated_at!==null
        ? typeof value==="number"&&Number.isFinite(value)&&Math.abs(value-want[key])<=1e-9 : Object.is(value,want[key]);
      if(!equal) throw Error("score diagnostic state mismatch: "+want.id+" "+key);
    }
  }
}
/** Separate fresh local target per phase. Cleanup precedes any acceptance. */
export async function runScoreDiagnosticPair({kind,expectedSql,createTarget}) {
  const nowMs=FIXED_TIME;
  assertScoreFixtureIdentity(kind,nowMs,expectedSql);
  if(typeof createTarget!=="function") throw Error("missing local score target");
  let capture;
  for(const mode of ["capture","replay"]) {
    const target=await createTarget(mode);
    try {
      await target.scoreSeed(kind);
      assertScoreDiagnosticState(await target.scoreState(),kind,"seed");
      const input={mode,kind,nowMs,...(mode==="replay"?{capture}:{})};
      const reply=await target.scoreRequest(input);
      if(!reply||reply.ok!==true||reply.verdict!=="NOT_MEASURED"||reply.mode!==mode)
        throw Error("score diagnostic response mismatch");
      if(mode==="capture") {
        assertScoreCapture(reply.value,kind,nowMs,expectedSql);
        capture=structuredClone(reply.value);
      } else assertScoreResult(kind,reply.value);
      assertScoreDiagnosticState(await target.scoreState(),kind,mode==="capture"?"capture":"seed");
    } finally { await target.cleanup(); }
  }
  return {job:"score-recalc",kind,verdict:"NOT_MEASURED",stateVerified:true,
    captureChanges:capture.result.d1_changes,replayStateUnchanged:true,result:capture.result};
}
// Bind every restricted capture/replay/seed/state response (including
// explicit errors) to the same local invocation that passed startup.
function diagnosticBuildExport(buildTag) {
  return [
    "export default { async fetch(req, env, ctx) {",
    "  const response = await diagnosticHandler.fetch(req, env, ctx);",
    "  response.headers.set('X-FlameNode-Bench-Build', " + JSON.stringify(buildTag) + ");",
    "  return response;",
    "} };",
  ];
}

function scoreDiagnosticWrapperSource(scoreSource,rootDir,buildTag) {
  const specs=Object.fromEntries(["normal","limit","invalid"].map(kind=>
    [kind,jobById("score-recalc").seed(kind,Math.floor(FIXED_TIME/1000))]));
  return [
    "// LOCAL SCORE DIAGNOSTIC ONLY",
    scoreDiagnosticPrelude(scoreSource,rootDir),
    "let outbound=0, synthetic=0;",
    "globalThis.fetch=async()=>{outbound++;throw Error('external HTTP forbidden');};",
    "const scoreSeeds="+JSON.stringify(specs)+";",
    "const scoreStateSql="+JSON.stringify(SCORE_STATE_SQL)+";",
    "const diagnosticHandler = { async fetch(req, env) {",
    "  const url=new URL(req.url);",
    "  if(url.pathname==='/__bench/build') return new Response("+JSON.stringify(buildTag)+");",
    "  if(url.pathname==='/__bench/score-seed' && req.method==='POST') {",
    "    if(scoreDiagnosticBusy) return Response.json({ok:false},{status:409});",
    "    scoreDiagnosticBusy=true;",
    "    try {",
    "      const kind=await readScoreDiagnosticText(req,7);if(!Object.hasOwn(scoreSeeds,kind))throw Error('invalid fixture');",
    "      const spec=scoreSeeds[kind];",
    "      for(const t of spec.clearTables){const r=await env.DB.prepare('DELETE FROM '+JSON.stringify(t)).run();if(r.success!==true)throw Error('seed delete failed');}",
    "      for(let i=0;i<spec.sql.length;i+=40){const chunk=spec.sql.slice(i,i+40);const r=await env.DB.batch(chunk.map(([q,...b])=>env.DB.prepare(q).bind(...b)));if(!Array.isArray(r)||r.length!==chunk.length||r.some(x=>x.success!==true))throw Error('seed batch failed');}",
    "      return Response.json({ok:true});",
    "    }catch{return Response.json({ok:false},{status:422});}finally{scoreDiagnosticBusy=false;}",
    "  }",
    "  if(url.pathname==='/__bench/score-state' && req.method==='POST') {",
    "    if(scoreDiagnosticBusy)return Response.json({ok:false},{status:409});",
    "    scoreDiagnosticBusy=true;",
    "    try{const r=await env.DB.prepare(scoreStateSql).all();if(r.success!==true||!Array.isArray(r.results))throw Error('state read failed');",
    "      return new Response(scoreDiagnosticWireJson({ok:true,rows:r.results}),{headers:{'content-type':'application/json'}});",
    "    }catch{return Response.json({ok:false},{status:422});}finally{scoreDiagnosticBusy=false;}",
    "  }",
    ...SCORE_DIAGNOSTIC_ROUTE,
    "  return new Response('Not found',{status:404});",
    "} };",
    ...diagnosticBuildExport(buildTag),
  ].join("\n");
}

// Local diagnostic counter: attempted terminal executions (including failures).
// Prepare/bind are not executions; a batch contributes each member once.
// Ambiguous exec/session/dump are unsupported, not provider billing estimates.
export const BACKGROUND_D1_COUNT_SEMANTICS = "execution-requests-v1";
export function createBackgroundD1Counter(env) {
  let count = 0, invalid = false;
  const originals = new WeakMap();
  const reject = () => { invalid = true; throw Error("unsupported background D1 counter operation"); };
  const add = n => {
    if (!Number.isSafeInteger(count + n)) return reject();
    count += n;
  };
  const wrap = native => {
    if (!native || typeof native !== "object") return reject();
    const stmt = {};
    for (const name of ["bind", "first", "all", "run", "raw"]) {
      stmt[name] = (...args) => {
        const method = native[name];
        if (typeof method !== "function") return reject();
        if (name === "bind") return wrap(Reflect.apply(method, native, args));
        add(1);
        return Reflect.apply(method, native, args);
      };
    }
    originals.set(stmt, native);
    return Object.freeze(stmt);
  };
  const db = env.DB;
  if (!db) return { env, receipt: () => count };
  const facade = Object.freeze({
    prepare(...args) {
      if (typeof db.prepare !== "function") return reject();
      return wrap(Reflect.apply(db.prepare, db, args));
    },
    batch(list) {
      if (!Array.isArray(list) || typeof db.batch !== "function") return reject();
      const native = [];
      for (const stmt of list) {
        if (!originals.has(stmt)) return reject();
        native.push(originals.get(stmt));
      }
      add(native.length);
      return Reflect.apply(db.batch, db, [native]);
    },
    exec: reject,
    withSession: reject,
    dump: reject,
  });
  return { env: { ...env, DB: facade }, receipt: () => invalid ? null : count };
}

// Dedicated, unprofiled local Worker. The generated cleanup body contains
// TypeScript annotations, so localTarget writes a .ts entry for this mode.
export function auditCleanupDiagnosticWrapperSource(source,rootDir=ROOT,buildTag="b0"){
  const job=auditCleanupDiagnosticJobSource(source,rootDir);
  const kinds=["normal","limit","invalid"];
  const specs=Object.fromEntries(kinds.map(kind=>[kind,jobById("audit-cleanup").seed(kind,Math.floor(FIXED_TIME/1000))]));
  const stateSql=Object.fromEntries(kinds.map(kind=>[kind,auditCleanupDiagnosticStateSql(kind)]));
  const constants={FIXED_TIME,AUDIT_CLEANUP_DIAGNOSTIC_UUID,D1_TRACE_TOTAL_BUDGET,D1_TRACE_PART_BUDGET,D1_TRACE_TEXT_LIMIT,
    D1_TRACE_BINARY_BIND_LIMIT,D1_TRACE_MAX_ITEMS,D1_TRACE_ENTRY_OVERHEAD,D1_TRACE_SETTLEMENT_MODE,D1_TRACE_CAUSAL_MODE,JOB_INPUT_TAPE_LIMIT,JOB_INPUT_KINDS,
    AUDIT_CLEANUP_STATE_COLUMNS,AUDIT_CLEANUP_STATE_CAPS};
  const functions=[requireD1SettlementMode,d1TraceTextBytes,d1TraceOwnValue,d1TraceBufferBytes,measureD1TracePart,
    sameD1TraceRequest,validateD1TraceInput,canonicalD1TraceBind,canonicalD1TraceBinds,canonicalD1TraceMethodArgs,strictD1BatchStatements,
    validateD1TraceResult,createStrictD1TraceReplay,createStrictD1TraceRecorder,validateJobInput,jobInputPorts,
    createStrictJobInputRecorder,createStrictJobInputReplay,strictScoreScope,auditCleanupDiagnosticContract,
    assertAuditCleanupDiagnosticResult,assertAuditCleanupDiagnosticCapture,captureStrictAuditCleanupDiagnostic,
    replayStrictAuditCleanupDiagnostic,auditCleanupDiagnosticFingerprints,scoreDiagnosticWireJson,readScoreDiagnosticText];
  return [
    "// LOCAL AUDIT CLEANUP DIAGNOSTIC ONLY",job.source,
    ...Object.entries(constants).map(([key,value])=>"const "+key+" = "+JSON.stringify(value)+";"),
    ...functions.map(fn=>fn.toString()),
    "const seeds="+JSON.stringify(specs)+";const stateSql="+JSON.stringify(stateSql)+";",
    "const expectedSql="+JSON.stringify(job.sql)+";",
    "let busy=false,outbound=0;",
    "globalThis.fetch=async()=>{outbound++;throw Error('external HTTP forbidden');};",
    "const diagnosticHandler = {async fetch(req,env){",
    " const url=new URL(req.url);if(url.pathname==='/__bench/build')return new Response("+JSON.stringify(buildTag)+");",
    " if(req.method!=='POST'||!['/__bench/audit-seed','/__bench/audit-state','/__bench/audit-diagnostic'].includes(url.pathname))return new Response('Not found',{status:404});",
    " if(busy)return Response.json({ok:false},{status:409});busy=true;const before=outbound;",
    " try{",
    "  if(url.pathname==='/__bench/audit-seed'||url.pathname==='/__bench/audit-state'){",
    "   const kind=await readScoreDiagnosticText(req,7);if(!Object.hasOwn(seeds,kind))throw Error('invalid fixture');",
    "   if(url.pathname==='/__bench/audit-state'){const r=await env.DB.prepare(stateSql[kind]).all();if(r.success!==true||!Array.isArray(r.results))throw Error('state read failed');",
    "    const fingerprints=await auditCleanupDiagnosticFingerprints(env.DB);",
    "    return new Response(scoreDiagnosticWireJson({ok:true,rows:r.results,fingerprints}),{headers:{'content-type':'application/json'}});}",
    "   const spec=seeds[kind];for(const t of spec.clearTables){const r=await env.DB.prepare('DELETE FROM '+JSON.stringify(t)).run();if(r.success!==true)throw Error('seed delete failed');}",
    "   for(let i=0;i<spec.sql.length;i+=40){const chunk=spec.sql.slice(i,i+40);const r=await env.DB.batch(chunk.map(([q,...b])=>env.DB.prepare(q).bind(...b)));if(!Array.isArray(r)||r.length!==chunk.length||r.some(x=>x.success!==true))throw Error('seed batch failed');}",
    "   return Response.json({ok:true});",
    "  }",
    "  const input=JSON.parse(await readScoreDiagnosticText(req));const {mode,kind,nowMs,capture}=input;",
    "  const keys=mode==='capture'?['mode','kind','nowMs']:mode==='replay'?['mode','kind','nowMs','capture']:[];",
    "  if(!keys.length||!input||Object.keys(input).length!==keys.length||keys.some(k=>!Object.hasOwn(input,k)))throw Error('diagnostic request shape');",
    "  const spec={kind,nowMs,sql:expectedSql,invoke:auditCleanupDiagnosticJob};",
    "  const value=mode==='capture'?await captureStrictAuditCleanupDiagnostic({...spec,db:env.DB}):await replayStrictAuditCleanupDiagnostic({...spec,capture});",
    "  if(outbound!==before)throw Error('diagnostic external effect');",
    "  return new Response(scoreDiagnosticWireJson({ok:true,verdict:'NOT_MEASURED',mode,value}),{headers:{'content-type':'application/json'}});",
    " }catch{return Response.json({ok:false,verdict:'NOT_MEASURED',reason:'audit_cleanup_diagnostic_failed'},{status:422});}finally{busy=false;}",
    "}};",
    ...diagnosticBuildExport(buildTag),
  ].join("\n");
}

// Dedicated local-only recovery diagnostic: load the actual stage only
// after the outbound HTTP block and request admission.
export function pageRenderDiagnosticWrapperSource(rootDir=ROOT,buildTag="b0"){
  const constants={PAGE_RENDER_DIAGNOSTIC_SQL,PAGE_RENDER_STATE_SQL,D1_TRACE_TOTAL_BUDGET,D1_TRACE_PART_BUDGET,
    D1_TRACE_TEXT_LIMIT,D1_TRACE_BINARY_BIND_LIMIT,D1_TRACE_MAX_ITEMS,D1_TRACE_ENTRY_OVERHEAD,
    D1_TRACE_SETTLEMENT_MODE,D1_TRACE_CAUSAL_MODE};
  const functions=[requireD1SettlementMode,d1TraceTextBytes,d1TraceOwnValue,d1TraceBufferBytes,measureD1TracePart,
    sameD1TraceRequest,validateD1TraceInput,canonicalD1TraceBind,canonicalD1TraceBinds,canonicalD1TraceMethodArgs,
    strictD1BatchStatements,validateD1TraceResult,createStrictD1TraceReplay,createStrictD1TraceRecorder,
    pageRenderDiagnosticExpected,assertPageRenderDiagnosticRecord,assertPageRenderDiagnosticRows,
    assertPageRenderDiagnosticCapture,pageRenderDiagnosticScope,captureStrictPageRenderRecoveryDiagnostic,
    replayStrictPageRenderRecoveryDiagnostic,pageRenderDiagnosticState,assertPageRenderDiagnosticState,
    scoreDiagnosticWireJson,readScoreDiagnosticText];
  const entry=path.join(rootDir,"workers/fast-jobs/index.ts").replaceAll("\\","/");
  return [
    "// LOCAL PAGE RENDER RECOVERY DIAGNOSTIC ONLY",
    ...Object.entries(constants).map(([k,v])=>"const "+k+"="+JSON.stringify(v)+";"),
    ...functions.map(fn=>fn.toString()),
    "let busy=false,outbound=0,seededKind=null,invoked=false;",
    "globalThis.fetch=async()=>{outbound++;throw Error('external HTTP forbidden');};",
    "const diagnosticHandler={async fetch(req,env){",
    " const route=new URL(req.url).pathname;",
    " if(route==='/__bench/build')return new Response("+JSON.stringify(buildTag)+");",
    " if(req.method!=='POST'||!['/__bench/page-render-seed','/__bench/page-render-state','/__bench/page-render-diagnostic'].includes(route))return new Response('Not found',{status:404});",
    " if(busy)return Response.json({ok:false},{status:409});busy=true;const before=outbound;",
    " try{",
    "  if(route!=='/__bench/page-render-diagnostic'){",
    "   const kind=await readScoreDiagnosticText(req,7);const rows=pageRenderDiagnosticState(kind);",
    "   if(route==='/__bench/page-render-state'){if(seededKind!==kind)throw Error('fixture not seeded');",
    "    const r=await env.DB.prepare(PAGE_RENDER_STATE_SQL).all();if(r.success!==true)throw Error('state read failed');",
    "    assertPageRenderDiagnosticState(r.results,kind);",
    "    return new Response(scoreDiagnosticWireJson({ok:true,rows:r.results}),{headers:{'content-type':'application/json'}});}",
    "   if(seededKind!==null)throw Error('fixture already seeded');",
    "   const initial=await env.DB.prepare(PAGE_RENDER_STATE_SQL).all();if(initial.success!==true||!Array.isArray(initial.results)||initial.results.length!==0)throw Error('fixture target must be empty');",
    "   const insert='INSERT INTO public_page_renders (entity,entity_id,requested_at,rendered_at,request_version,rendered_version) VALUES (?,?,?,?,?,?)';",
    "   const r=await env.DB.batch(rows.map(row=>env.DB.prepare(insert).bind(...Object.values(row))));",
    "   if(!Array.isArray(r)||r.length!==rows.length||r.some(x=>x.success!==true))throw Error('seed batch failed');",
    "   seededKind=kind;return Response.json({ok:true});",
    "  }",
    "  const input=JSON.parse(await readScoreDiagnosticText(req));const {mode,kind,capture}=input;",
    "  const keys=mode==='capture'?['mode','kind']:mode==='replay'?['mode','kind','capture']:[];",
    "  if(!keys.length||!input||Object.keys(input).length!==keys.length||keys.some(k=>!Object.hasOwn(input,k))||seededKind!==kind||invoked)throw Error('diagnostic request shape or fixture identity');",
    "  if(mode==='replay')assertPageRenderDiagnosticCapture(capture,kind);",
    "  invoked=true;",
    "  const {runPageRenderRecoveryStage:invoke}=await import("+JSON.stringify(entry)+");",
    "  const value=mode==='capture'?await captureStrictPageRenderRecoveryDiagnostic({db:env.DB,kind,invoke}):await replayStrictPageRenderRecoveryDiagnostic({capture,kind,invoke});",
    "  if(outbound!==before)throw Error('diagnostic external effect');",
    "  return new Response(scoreDiagnosticWireJson({ok:true,verdict:'NOT_MEASURED',mode,value}),{headers:{'content-type':'application/json'}});",
    " }catch{return Response.json({ok:false,verdict:'NOT_MEASURED',reason:'page_render_diagnostic_failed'},{status:422});}finally{busy=false;}",
    "}};",
    ...diagnosticBuildExport(buildTag),
  ].join("\n");
}

export function wrapperSource(entry, rootDir = ROOT, jobs = [], buildTag = "b0", scoreSource = null) {
  if (scoreSource !== null) return scoreDiagnosticWrapperSource(scoreSource,rootDir,buildTag);
  const fullPath = path.join(rootDir, entry).replaceAll("\\", "/");
  return [
    "// LOCAL BENCH ONLY - MIG-0609",
    "Object.defineProperty(globalThis, '__flamenodeBackgroundBuildTag', { value: " + JSON.stringify(buildTag) + ", configurable: true });",
    "let outbound = 0, synthetic = 0, activeJob = null;",
    "const syntheticResponse = " + SYNTHETIC_RESPONDER + ";",
    "globalThis.fetch = async (input, init) => {",
    "  const synth = activeJob && syntheticResponse(new URL(typeof input === 'string' ? input : input.url ?? String(input)), init);",
    "  if (synth) { synthetic++; return synth; }",
    "  outbound++; throw Error('external HTTP forbidden');",
    "};",
    "let entry;",
    "const getEntry = async () => entry ??= (await import(" + JSON.stringify(fullPath) + ")).default;",
    "const fixedTime = " + FIXED_TIME + ";",
    "const counts = { acked: 0, retried: 0 };",
    "const d1CountSemantics = " + JSON.stringify(BACKGROUND_D1_COUNT_SEMANTICS) + ";",
    createBackgroundD1Counter.toString(),
    "// Canonical wake body (parseQueueWakeMessage); invalid = deliberately malformed, must be skipped.",
    "const wakeBody = (wakeKind, valid, i) => valid",
    "  ? { version:1, kind:wakeKind, source:'recovery', requested_at: Math.floor(fixedTime/1000), trace_id:'bench-' + i }",
    "  : { kind:'recovery', version:1 };",
    "const batch = (wakeKind, valid, n) => ({",
    "  queue: 'flamenode-bench-local',",
    "  messages: Array.from({length:n}, (_,i)=>({",
    "    id:'bench-'+i, timestamp:new Date(fixedTime),",
    "    body:wakeBody(wakeKind, valid, i), attempts:1,",
    "    ack(){ counts.acked++; }, retry(){ counts.retried++; }",
    "  })), ackAll(){}, retryAll(){}",
    "});",
    "// Literal import() calls so wrangler/esbuild bundles each job module; evaluated lazily (cold cost lands in the job run).",
    "const IMPORTERS = {",
    ...[...new Set(jobs.flatMap(j => j.modules))].map(m => "  " + JSON.stringify(m) + ": () => import(" + JSON.stringify(path.join(rootDir, m).replaceAll("\\", "/")) + "),"),
    "};",
    "const imp = rel => { if (!IMPORTERS[rel]) throw Error('undeclared job module ' + rel); return IMPORTERS[rel](); };",
    "const JOB_RUNNERS = {",
    ...jobs.map(j => "  " + JSON.stringify(j.id) + ": " + j.run + ","),
    "};",
    "const prepGa4 = async spec => {",
    "  if (!globalThis.__ga4) {",
    "    const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);",
    "    const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey)); let bin = ''; for (const b of der) bin += String.fromCharCode(b);",
    "    globalThis.__ga4 = { pem: '-----BEGIN PRIVATE KEY-----\\n' + btoa(bin).replace(/.{64}/g, '$&\\n') + '\\n-----END PRIVATE KEY-----' };",
    "  }",
    "  const names = ['last_2_days', 'last_5', 'last_7', 'last_30'], rows = [];",
    "  for (let i = 1; i <= spec.videos; i++) names.forEach((name, k) => rows.push({ dimensionValues: [{ value: (spec.unknown ? 'unknown-' : 'ga-video-') + i }, { value: name }], metricValues: [{ value: String((1000 - i) % 997 + 10 + k) }] }));",
    "  const page = r => JSON.stringify({ dimensionHeaders: [{ name: 'customEvent:video_id' }, { name: 'dateRange' }], metricHeaders: [{ name: 'eventCount' }], rows: r, rowCount: spec.videos });",
    "  const pages = []; for (let o = 0; o < rows.length; o += 10000) pages.push(page(rows.slice(o, o + 10000)));",
    "  if (rows.length === 0 || rows.length % 10000 === 0) pages.push(page([]));",
    "  globalThis.__ga4pages = pages;",
    "};",
    "const seedEnv = async (env, spec) => {",
    "  for (const t of spec.clearTables ?? []) { try { const r = await env.DB.prepare('DELETE FROM ' + JSON.stringify(t)).run(); if (r?.success !== true) throw Error('D1 seed delete unsuccessful'); } catch (e) { throw Error('clear ' + t + ': ' + (e?.message ?? e)); } }",
    "  if (spec.clearR2 !== undefined) { let c; do { const page = await env.R2.list({ prefix: spec.clearR2, limit: 500, cursor: c }); if (page.objects.length) await env.R2.delete(page.objects.map(o => o.key)); c = page.truncated ? page.cursor : undefined; } while (c); }",
    "  for (const [k, v] of Object.entries(spec.r2Json ?? {})) await env.R2.put(k, v);",
    "  for (let i = 0; i < (spec.r2Count ?? 0); i++) await env.R2.put(spec.r2Prefix + (spec.r2Hex ? i.toString(16).padStart(64, '0') : String(i)) + spec.r2Suffix, 'x');",
    "  for (const [k, v] of Object.entries(spec.kv ?? {})) { if (v === null) await env.KV.delete(k); else await env.KV.put(k, v); }",
    "  if (spec.ga4) await prepGa4(spec.ga4);",
    "  const stmts = spec.sql ?? [];",
    "  for (let i = 0; i < stmts.length; i += 40) { try { const chunk = stmts.slice(i, i + 40); const r = await env.DB.batch(chunk.map(([q, ...b]) => env.DB.prepare(q).bind(...b))); if (!Array.isArray(r) || r.length !== chunk.length || Array.from(r).some(x => x?.success !== true)) throw Error('D1 seed batch unsuccessful'); } catch (e) { throw Error('seed chunk ' + i + ' (' + stmts.slice(i, i + 40).map(x => x[0].slice(0, 60)).join(' | ').slice(0, 300) + '): ' + (e?.message ?? e)); } }",
    "};",
    "const handler = { async fetch(req, env, ctx) {",
    "  const url = new URL(req.url);",
    "  if (url.pathname === '/__bench/ping') return new Response('ready');",
    "  if (url.pathname === '/__bench/build') return new Response(" + JSON.stringify(buildTag) + ");",
    "  if (url.pathname === '/__bench/seed' && req.method === 'POST') {",
    "    try { const spec = await req.json(); await seedEnv(env, spec); return Response.json({ ok: true }); }",
    "    catch (e) { return Response.json({ ok: false, reason: 'seed_failed', error: String(e?.message ?? e).slice(0, 300) }, { status: 500 }); }",
    "  }",
    "  if (url.pathname === '/__bench/job' && req.method === 'POST') {",
    "    const id = url.searchParams.get('job') ?? '';",
    "    const runner = JOB_RUNNERS[id];",
    "    if (!runner) return Response.json({ ok: false, reason: 'unknown_job' }, { status: 404 });",
    "    const before = outbound, beforeSyn = synthetic;",
    "    counts.acked = 0; counts.retried = 0;",
    "    const measured = createBackgroundD1Counter(env);",
    "    activeJob = id;",
    "    try {",
    "      const result = await runner(measured.env, ctx, url.searchParams.get('kind') || 'normal', imp);",
    "      if (outbound > before) return Response.json({ ok: false, reason: 'external_blocked', outbound: outbound - before }, { status: 502 });",
    "      return Response.json({ ok: true, outbound: 0, synthetic: synthetic - beforeSyn, d1: measured.receipt(), d1CountSemantics, result: result ?? null });",
    "    } catch (e) { return Response.json({ ok: false, reason: 'job_failed', error: String(e?.stack ?? e).slice(0, 600), outbound: outbound - before }, { status: 500 }); }",
    "    finally { activeJob = null; }",
    "  }",
    "  if (url.pathname === '/__bench/noop') return new Response('ok');",
    "  if (url.pathname === '/__bench/d1') {",
    "    const raw = url.searchParams.get('n'); const n = raw === null || raw === '1' ? 1 : raw === '17' ? 17 : null;",
    "    if (n === null) return new Response('invalid calibration count', {status:400});",
    "    try { for (let i = 0; i < n; i++) { const row = await env.DB.prepare('SELECT 1 AS x').first(); if (row?.x !== 1) throw Error('invalid calibration row'); } }",
    "    catch { return new Response('invalid calibration read', {status:500}); }",
    "    return new Response('ok');",
    "  }",
    "  if (req.method !== 'POST') return new Response('Not found', {status:404});",
    "  const before = outbound;",
    "  counts.acked = 0; counts.retried = 0;",
    "  const measured = createBackgroundD1Counter(env);",
    "  const benchEnv = measured.env;",
    "  try {",
    "    const current = await getEntry();",
    "    const kind = url.searchParams.get('kind') || 'normal';",
    "    if (url.pathname === '/__bench/scheduled') {",
    "      await current.scheduled({ cron:url.searchParams.get('cron') || '0 * * * *', scheduledTime:fixedTime, type:'scheduled' }, benchEnv, ctx);",
    "    } else if (url.pathname === '/__bench/queue') {",
    "      const body = await req.json();",
    "      if (!Number.isInteger(body.count) || body.count < 0 || body.count > 10) return new Response('invalid count', {status:400});",
    "      await current.queue(batch(url.searchParams.get('wake') || '', kind !== 'invalid', body.count), benchEnv, ctx);",
    "    } else return new Response('Not found', {status:404});",
    "    if (outbound > before) return Response.json({ok:false, reason:'external_blocked', outbound:outbound-before}, {status:502});",
    "    return Response.json({ok:true, outbound:0, acked:counts.acked, retried:counts.retried, d1:measured.receipt(),d1CountSemantics});",
    "  } catch { return Response.json({ok:false, reason:'job_failed', outbound:outbound-before}, {status:500}); }",
    "} };",
    "export default { async fetch(req, env, ctx) {",
    "  const response = await handler.fetch(req, env, ctx);",
    "  response.headers.set('X-FlameNode-Bench-Build', " + JSON.stringify(buildTag) + ");",
    "  return response;",
    "} };",
  ].join("\n");
}
export function seedForKind(scenario, kind) {
  if (scenario.kind === "scheduled") {
    return { path: "/__bench/scheduled?cron=" + encodeURIComponent(scenario.cron) +
      "&kind=" + kind, body: "{}" };
  }
  const count = kind === "limit" ? scenario.inputMax : 1;
  return { path: "/__bench/queue?kind=" + kind + "&wake=" + scenario.wakeKind, body: JSON.stringify({count}), count };
}
/**
 * A queue sample is valid only if the consumer really ran: valid wakes touch D1 and are acked;
 * malformed wakes are acked without any D1 statement. HTTP 200 alone proves nothing.
 */
export function validateSample(spec, status, responseText) {
  if (status !== 200) return false;
  let body;
  try { body = JSON.parse(responseText); } catch { return false; }
  if (body?.ok !== true || body.outbound !== 0 || !validBackgroundD1Count(body)) return false;
  if (!spec.path.startsWith("/__bench/queue")) return true;
  if (body.retried !== 0 || body.acked !== spec.count) return false;
  return spec.path.includes("kind=invalid") ? body.d1 === 0 : body.d1 > 0;
}
export function requireBackgroundInspectorResult(reply, method) {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)
    || !Number.isSafeInteger(reply.id) || reply.id < 1 || reply.error !== undefined
    || !reply.result || typeof reply.result !== "object" || Array.isArray(reply.result)) {
    throw new Error("invalid inspector receipt: " + method);
  }
  return reply.result;
}
// Check the same build identity outside the measured profiling interval.
export async function requireBackgroundInspectorBuild(call, tag) {
  const reply = await call("Runtime.evaluate", {
    expression: "globalThis.__flamenodeBackgroundBuildTag",
    returnByValue: true,
    silent: true,
  }, 8000);
  const result = requireBackgroundInspectorResult(reply, "Runtime.evaluate");
  if (result.exceptionDetails !== undefined ||
      result.result?.type !== "string" || result.result.value !== tag) {
    throw Error("local inspector build mismatch");
  }
}

export function cpuFromProfile(profile, initialResolutionMs = 0.1) {
  const invalid = () => { throw new Error("malformed CPU profile"); };
  if (!Number.isFinite(initialResolutionMs) || initialResolutionMs < 0
    || !profile || typeof profile !== "object" || Array.isArray(profile)
    || !Number.isSafeInteger(profile.startTime) || profile.startTime < 0
    || !Number.isSafeInteger(profile.endTime) || profile.endTime < profile.startTime
    || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)
    || !Array.isArray(profile.timeDeltas) || profile.samples.length === 0
    || profile.samples.length !== profile.timeDeltas.length) invalid();
  const names = new Map();
  for (const n of profile.nodes) {
    if (!n || typeof n !== "object" || Array.isArray(n)
      || !Number.isSafeInteger(n.id) || n.id < 1 || names.has(n.id)
      || !n.callFrame || typeof n.callFrame !== "object" || Array.isArray(n.callFrame)
      || typeof n.callFrame.functionName !== "string") invalid();
    names.set(n.id, n.callFrame.functionName);
  }
  let busyUs = 0, maxDeltaUs = 0;
  // CDP clock endpoints and sample deltas are microseconds. A trailing
  // unsampled interval is allowed, but even idle deltas must fit the clock.
  const durationUs = profile.endTime - profile.startTime;
  let remainingUs = durationUs;
  for (let i = 0; i < profile.samples.length; i++) {
    const id = profile.samples[i], us = profile.timeDeltas[i];
    if (!Number.isSafeInteger(id) || !names.has(id)
      || !Number.isSafeInteger(us) || us < 0 || us > remainingUs) invalid();
    remainingUs -= us;
    // An idle sample observes the stack at the sample instant, not the
    // whole preceding interval. Include every interval in uncertainty.
    maxDeltaUs = Math.max(maxDeltaUs, us);
    if (names.get(id) === "(idle)") continue;
    // The validated profile lifetime bounds the sum to a safe integer.
    busyUs += us;
  }
  // No positive sampled time is missing measurement evidence, not zero CPU.
  // Positive idle-only sampling still supplies a valid zero-busy receipt.
  if (remainingUs === durationUs) throw new Error("CPU profiler returned no positive sampled time");
  // An unobserved tail is uncertainty, not measured busy CPU. Convert the
  // sampler floor conservatively to integer microseconds, and add the tail
  // before converting to ms. Never accumulate fractional milliseconds.
  const floorUs = Math.ceil(initialResolutionMs * 1000);
  const resolutionUs = Math.max(floorUs, maxDeltaUs) + remainingUs;
  if (!Number.isSafeInteger(floorUs) || !Number.isSafeInteger(resolutionUs)) invalid();
  return {cpuMs: busyUs / 1000, resolutionMs: resolutionUs / 1000};
}
// Never substitute nominal sampler resolution for the observed largest
// interval across all samples. Validate before aggregate() can filter bad measurements.
export function aggregateBackgroundSamples(rows, noiseMs, baselineResolutionMs) {
  if (!Number.isFinite(noiseMs) || noiseMs < 0
    || !Number.isFinite(baselineResolutionMs) || baselineResolutionMs < 0.1
    || !Array.isArray(rows) || !rows.length) {
    throw new Error("invalid background measurement receipt");
  }
  // Every observation must belong to the four background measurement kinds.
  // Array iteration also exposes holes that Array.some would silently skip.
  for (const row of rows) {
    if (!row || !["normal", "limit", "invalid", "cold"].includes(row.kind)
      || !Number.isFinite(row.cpuMs) || row.cpuMs < 0
      || !Number.isFinite(row.resolutionMs) || row.resolutionMs < 0.1) {
      throw new Error("invalid background measurement receipt");
    }
  }
  const resolutionMs = rows.reduce((max, r) => Math.max(max, r.resolutionMs), baselineResolutionMs);
  const summary = aggregate(rows, { runtimeClass: "S3", resolutionMs, noiseMs });
  // Background D-09/D-14-1 uses all four measured kinds, including cold.
  // The shared API aggregate may intentionally exclude cold from its own maximum.
  const maxima = ["normal", "limit", "invalid", "cold"]
    .map(kind => summary.kinds[kind]?.max).filter(max => max != null);
  const overallMax = maxima.length ? Math.max(...maxima) : null;
  return { ...summary, overallMax, resolutionMs, verdict: backgroundVerdict(overallMax, noiseMs, resolutionMs) };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const T0 = Date.now();
const progress = msg => process.stderr.write("[" + ((Date.now() - T0) / 1000).toFixed(0) + "s] " + msg + "\n");
function kill(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {stdio:"ignore"});
  else { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
}

export async function terminateScoreDiagnosticGroup(child, timeoutMs = 5000) {
  if (!child?.pid) return;
  if (process.platform !== "linux" || !Number.isSafeInteger(child.pid) || child.pid <= 1
      || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw Error("invalid score diagnostic process group");
  try { process.kill(-child.pid, "SIGKILL"); }
  catch (error) { if (error.code !== "ESRCH") throw error; }
  const deadline = performance.now() + timeoutMs;
  while (true) {
    try { process.kill(-child.pid, 0); }
    catch (error) { if (error.code === "ESRCH") return; throw error; }
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw Error("score diagnostic target process group still present");
    await sleep(Math.min(50, remaining));
  }
}

export async function runScoreDiagnosticMigration(command, args, { cwd, timeoutMs = 120000 } = {}) {
  if (process.platform !== "linux" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120000)
    throw Error("invalid score diagnostic migration deadline");
  const child = spawn(command, args, { cwd, detached: true, stdio: "ignore",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("score diagnostic migration timed out")), timeoutMs);
      // Keep the error handler installed after timeout so a late spawn error is handled.
      child.once("error", () => { clearTimeout(timer); reject(Error("score diagnostic migration spawn failed")); });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (code === 0 && signal === null) resolve();
        else reject(Error("score diagnostic migration failed"));
      });
    });
  } finally {
    // Even a successful parent exit is insufficient if its process group survives.
    await terminateScoreDiagnosticGroup(child);
  }
}

// A successful HTTP status alone does not establish a completed fixture seed.
export function validBackgroundSeedResponse(status, text) {
  if (status !== 200 || typeof text !== "string") return false;
  try {
    const body = JSON.parse(text);
    return body !== null && typeof body === "object" && !Array.isArray(body) &&
      Object.keys(body).length === 1 && Object.hasOwn(body, "ok") && body.ok === true;
  } catch { return false; }
}

// Reject ambiguous transport receipts before reading any diagnostic or
// measured body. Keep ordinary complete non-200 responses available for
// existing invalid-sample diagnostics; HTTP 206 is never a complete receipt.
function completeBackgroundHttpReceipt(response, tag) {
  try {
    return response?.redirected === false && response.status !== 206 &&
      typeof response.headers?.has === "function" &&
      response.headers.has("content-range") === false &&
      (tag === undefined || response.headers.get("X-FlameNode-Bench-Build") === tag);
  } catch {
    return false;
  }
}

// An HTTP 200 on a reused localhost port is not evidence that the spawned
// Worker is the intended build. Use an invocation-specific opaque tag and a
// bounded, exact body receipt before connecting to the inspector.
export async function waitForBackgroundBuild({
  base, tag, isAlive, timeoutMs = 60000, attempts = 300, intervalMs = 150,
  fetchImpl = fetch, clock = () => performance.now(), pause = sleep,
}) {
  const deadline = clock() + timeoutMs;
  for (let n = 0; n < attempts; n++) {
    const remaining = Math.floor(deadline - clock());
    if (!isAlive() || remaining <= 0) return false;
    let matched = false;
    try {
      const response = await fetchImpl(base + "/__bench/build", {
        signal: AbortSignal.timeout(Math.min(1000, remaining)), redirect: "error",
      });
      if (response.status === 200 && completeBackgroundHttpReceipt(response)) {
        matched = await readScoreDiagnosticText(response, tag.length) === tag;
      } else {
        try { void response.body?.cancel().catch(() => {}); } catch { /* best effort */ }
      }
    } catch { /* startup/reload not yet ready */ }
    if (!isAlive() || clock() >= deadline) return false;
    if (matched) return true;
    if (n + 1 < attempts) await pause(Math.min(intervalMs, Math.max(0, deadline - clock())));
  }
  return false;
}

// Startup attests only the listener at that instant. Bind every ordinary
// measured/seed response to the expected invocation, including after reload.
export async function readBackgroundBuildResponse({
  url, tag, isAlive, body, fetchImpl = fetch,
}) {
  if (!isAlive()) throw Error("local benchmark target exited");
  const response = await fetchImpl(url, {
    method: "POST", body, headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(120000), redirect: "error",
  });
  if (!isAlive() || !completeBackgroundHttpReceipt(response, tag)) {
    try { void Promise.resolve(response.body?.cancel()).catch(() => {}); } catch { /* best effort */ }
    throw Error("local benchmark response build mismatch or target exited");
  }
  const bytes = await readBackgroundResponseBytes(response);
  if (!isAlive()) throw Error("local benchmark target exited");
  return { status: response.status, body: bytes };
}

// Restricted D1 replay diagnostics also have a bounded JSON wire contract.
// Check identity before draining
// the body and liveness again after the complete read.
export async function readBackgroundDiagnosticResponse({
  url, tag, isAlive, body, fetchImpl = fetch,
}) {
  if (!isAlive()) throw Error("local diagnostic target exited");
  const response = await fetchImpl(url, {
    method:"POST", body, headers:{"content-type":"application/json"},
    signal:AbortSignal.timeout(30000), redirect:"error",
  });
  if (!isAlive() || !completeBackgroundHttpReceipt(response, tag) ||
      response.status !== 200 || response.ok !== true) {
    try { void Promise.resolve(response.body?.cancel()).catch(() => {}); } catch { /* best effort */ }
    throw Error("local diagnostic response build/status mismatch or target exited");
  }
  const text = await readScoreDiagnosticText(response);
  if (!isAlive()) throw Error("local diagnostic target exited");
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value) || value.ok !== true)
    throw Error("local diagnostic response failed");
  return value;
}

// Opt-in, single cold HTTP replay diagnostic. The profiler surrounds only
// the replay request, including its wire admission, lazy module import and
// strict tape verification. Seed, capture and state checks are outside this
// interval. HTTP build identity is checked by request(); the existing
// local CDP connection is not an independent attestation of isolate identity.
// These raw observations are never eligible for the background CPU gate.
export async function profilePageRenderReplay({input,call,request,isAlive}) {
  if(input?.mode!=="replay")throw Error("page render profile requires replay");
  if(!isAlive())throw Error("local page render profile target exited");
  requireBackgroundInspectorResult(await call("Profiler.start"),"Profiler.start");
  let reply,stop;
  try{
    if(!isAlive())throw Error("local page render profile target exited");
    reply=await request(input);
  }finally{
    // Do not leave a profiler running if transport/admission fails.
    stop=requireBackgroundInspectorResult(await call("Profiler.stop"),"Profiler.stop");
  }
  if(!isAlive())throw Error("local page render profile target exited");
  if(!reply||reply.ok!==true||reply.mode!=="replay"||reply.verdict!=="NOT_MEASURED")
    throw Error("page render profile response mismatch");
  cpuFromProfile(stop.profile);
  return {reply,profile:stop.profile};
}

export function requireBackgroundInspectorUrl(targets, inspectorPort) {
  if (!Number.isSafeInteger(inspectorPort) || inspectorPort < 1024 || inspectorPort > 65535 ||
      !Array.isArray(targets) || targets.length !== 1) {
    throw Error("ambiguous local inspector target");
  }
  const row = Object.getOwnPropertyDescriptor(targets, "0");
  const target = row && Object.hasOwn(row, "value") ? row.value : null;
  const property = target && typeof target === "object" && !Array.isArray(target)
    ? Object.getOwnPropertyDescriptor(target, "webSocketDebuggerUrl") : null;
  if (!property || !Object.hasOwn(property, "value") || typeof property.value !== "string") {
    throw Error("invalid local inspector target");
  }
  let url;
  try { url = new URL(property.value); } catch { throw Error("invalid local inspector target"); }
  if (url.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.port !== String(inspectorPort) || url.username || url.password || url.hash) {
    throw Error("invalid local inspector target");
  }
  // Discovery was via the configured IPv4 loopback endpoint. Do not resolve
  // a returned hostname or connect to an alternate address family/listener.
  url.hostname = "127.0.0.1";
  return url.href;
}

export async function readBackgroundInspectorDiscovery({ inspectorPort, fetchImpl = fetch }) {
  if (!Number.isSafeInteger(inspectorPort) || inspectorPort < 1024 || inspectorPort > 65535)
    throw Error("invalid local inspector port");
  const url = "http://127.0.0.1:" + inspectorPort + "/json";
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
  if (response?.status !== 200 || response.ok !== true || response.url !== url ||
      !completeBackgroundHttpReceipt(response)) {
    try { void Promise.resolve(response?.body?.cancel()).catch(() => {}); } catch { /* best effort */ }
    throw Error("invalid local inspector discovery receipt");
  }
  const targets = JSON.parse(await readScoreDiagnosticText(response, 64 * 1024));
  return requireBackgroundInspectorUrl(targets, inspectorPort);
}

// Ordinary samples must release the profiler even when the tagged HTTP
// receipt cannot be admitted. Do not export a partial sample on any failure.
export async function profileBackgroundSample({tag,call,request,isAlive}) {
  if (!isAlive()) throw Error("local benchmark target exited");
  await requireBackgroundInspectorBuild(call, tag);
  requireBackgroundInspectorResult(await call("Profiler.start"), "Profiler.start");
  let response, result;
  try {
    response = await request();
  } finally {
    result = requireBackgroundInspectorResult(await call("Profiler.stop"), "Profiler.stop");
  }
  await requireBackgroundInspectorBuild(call, tag);
  if (!isAlive()) throw Error("local benchmark target exited");
  return {status:response.status, ...decodeBackgroundResponseBody(response.body),
    ...cpuFromProfile(result.profile)};
}

async function localTarget(worker, opts) {
  const require = createRequire(path.join(ROOT,"package.json"));
  const wranglerBin = path.join(path.dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");
  const WebSocket = createRequire(require.resolve("wrangler/package.json"))("ws");
  const scoreSource=opts.scoreDiagnostic?fs.readFileSync(path.join(ROOT,"workers/score-recalc/index.ts"),"utf8"):null;
  const auditSource=opts.auditCleanupDiagnostic?readAuditCleanupDiagnosticSource():null;
  const diagnostic=Boolean(opts.scoreDiagnostic||opts.auditCleanupDiagnostic||opts.pageRenderDiagnostic);
  const profileReplay=Boolean(opts.pageRenderDiagnostic&&opts.profileReplay);
  let pageRenderPorts;
  const buildTag=randomUUID();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "fn-background-bench-"));
  const state = path.join(workDir, "state");
  let mig = null;
  const toml = path.join(workDir, "wrangler.toml");
  const workerPath = path.join(workDir, auditSource!==null?"worker.ts":"worker.mjs");
  let child, socket, seq = 0, log = "", build = 0, spawnFailed = false;
  const pending = new Map();
  const cleanup = async () => {
    try { socket?.terminate(); } catch { /* ignore */ }
    if(process.platform==="linux") await terminateScoreDiagnosticGroup(child);
    else{kill(child);await sleep(1000);}
    fs.rmSync(workDir, {recursive:true, force:true, maxRetries:10, retryDelay:300});
  };
  try {
    mig = await materializeD1CompatibleMigrations(path.join(ROOT,"migrations"));
    fs.writeFileSync(workerPath, opts.pageRenderDiagnostic?pageRenderDiagnosticWrapperSource(ROOT,buildTag):auditSource!==null?auditCleanupDiagnosticWrapperSource(auditSource,ROOT,buildTag):wrapperSource(worker.entry, ROOT, JOBS.filter(j => j.worker === worker.id), buildTag, scoreSource));
    fs.writeFileSync(toml, [
      'name = "flamenode-background-bench-local"',
      "main = "+JSON.stringify(path.basename(workerPath)),
      'compatibility_date = "2025-01-09"',
      'compatibility_flags = ["nodejs_compat"]',
      "[vars]", 'BUILD_COMMIT_SHA = "'+"a".repeat(40)+'"',
      "[[d1_databases]]", 'binding = "DB"', 'database_name = "flamenode_db"',
      'database_id = "00000000-0000-0000-0000-000000000000"',
      "migrations_dir = " + JSON.stringify(mig.outputDir.replaceAll("\\","/")),
      "[[r2_buckets]]", 'binding = "R2"', 'bucket_name = "flamenode-bench-local"',
      "[[kv_namespaces]]", 'binding = "KV"', 'id = "00000000-0000-0000-0000-000000000000"',
    ].join("\n"));
    progress("migrations apply (" + worker.id + ")");
    const migrationArgs = [wranglerBin,"d1","migrations","apply","flamenode_db",
      "--local","--config",toml,"--persist-to",state];
    if (process.platform === "linux") {
      await runScoreDiagnosticMigration(process.execPath, migrationArgs, {cwd:workDir});
    } else {
      const apply = spawnSync(process.execPath, migrationArgs, {cwd:workDir, encoding:"utf8", timeout:120000,
        killSignal:"SIGKILL", maxBuffer:1024*1024, env:{...process.env,WRANGLER_SEND_METRICS:"false"}});
      if (apply.error || apply.signal || apply.status !== 0) throw Error("local D1 migration failed");
    }
    const base = "http://127.0.0.1:" + opts.port;
    child = spawn(process.execPath, [wranglerBin,"dev","--local","--config",toml,
      "--persist-to",state,"--port",String(opts.port),"--ip","127.0.0.1",
      "--inspector-port",String(opts.inspectorPort)], {
      cwd:workDir, env:{...process.env,WRANGLER_SEND_METRICS:"false"},stdio:["ignore","pipe","pipe"],detached:process.platform!=="win32" });
    child.on("error", () => { spawnFailed = true; });
    const isAlive = () => !spawnFailed && Number.isSafeInteger(child.pid) && child.pid > 1 &&
      child.exitCode === null && child.signalCode === null;
    const logChunk = d => {
      log += d.toString().slice(-400);
      log = log.slice(-2000);
    };
    child.stdout.on("data", logChunk);
    child.stderr.on("data", logChunk);
    progress("wrangler dev start (" + worker.id + ")");
    const ready = await waitForBackgroundBuild({ base, tag: buildTag, isAlive });
    if (!ready) throw Error(diagnostic ? "score diagnostic target startup failed" : "localhost Wrangler startup failed: "+log.slice(-500));
    if(diagnostic){
      const request=(route,body)=>readBackgroundDiagnosticResponse({
        url:base+route,tag:buildTag,isAlive,body,
      });
      // If removal fails, the outer catch must still terminate the live target.
      fs.rmSync(mig.workspace,{recursive:true,force:true});
      mig = null;
      if(opts.pageRenderDiagnostic){
        pageRenderPorts={
          pageRenderSeed:async kind=>{await request("/__bench/page-render-seed",kind);},
          pageRenderState:async kind=>(await request("/__bench/page-render-state",kind)).rows,
          pageRenderRequest:input=>request("/__bench/page-render-diagnostic",scoreDiagnosticWireJson(input)),cleanup};
        if(!profileReplay)return pageRenderPorts;
      }else if(auditSource!==null)return {auditSeed:async kind=>{await request("/__bench/audit-seed",kind);},
        auditState:async kind=>request("/__bench/audit-state",kind),
        auditRequest:input=>request("/__bench/audit-diagnostic",scoreDiagnosticWireJson(input)),cleanup};
      else return {scoreSeed:async kind=>{await request("/__bench/score-seed",kind);},
        scoreState:async()=> (await request("/__bench/score-state","{}")).rows,
        scoreRequest:input=>request("/__bench/score-diagnostic",scoreDiagnosticWireJson(input)),cleanup};
    }
    const call=(method, params={}, timeoutMs=60000)=>new Promise((resolve,reject)=>{
      const id=++seq;
      const timer=setTimeout(()=>{pending.delete(id);reject(Error("inspector call timed out: "+method));},timeoutMs);
      pending.set(id,data=>{clearTimeout(timer);resolve(data);});
      socket.send(JSON.stringify({id,method,params}));
    });
    const connect = async (tag) => {
      try {socket?.terminate();} catch { /* ignore */ }
      for(let n=0;n<200;n++) {
        if (!isAlive()) throw Error("local benchmark target exited");
        try {
          const inspectorUrl = await readBackgroundInspectorDiscovery({ inspectorPort: opts.inspectorPort });
          socket = new WebSocket(inspectorUrl, { followRedirects: false, handshakeTimeout: 5000 });
          await new Promise((ok,err)=>{const t=setTimeout(()=>err(Error("inspector ws open timeout")),5000);socket.once("open",()=>{clearTimeout(t);ok();});socket.once("error",e=>{clearTimeout(t);err(e);});});
          socket.on("message", raw => {
            const data=JSON.parse(raw.toString()), cb=pending.get(data.id);
            if(cb) {pending.delete(data.id);cb(data);}
          });
          if (!diagnostic) await requireBackgroundInspectorBuild(call, tag);
          requireBackgroundInspectorResult(await call("Profiler.enable",{},8000), "Profiler.enable");
          requireBackgroundInspectorResult(await call("Profiler.setSamplingInterval",{interval:100},8000), "Profiler.setSamplingInterval");
          if (!isAlive()) throw Error("local benchmark target exited");
          return;
        } catch {try {socket?.terminate();} catch { /* ignore */ } await sleep(300);}
      }
      throw Error("local V8 inspector unavailable");
    };
    progress("worker ready; connecting inspector");
    await connect(buildTag);
    progress("inspector connected");
    if(profileReplay)return {...pageRenderPorts,pageRenderProfile:input=>profilePageRenderReplay({
      input,call,request:pageRenderPorts.pageRenderRequest,isAlive})};
    let expectedTag = buildTag;
    const run=async(spec)=>profileBackgroundSample({
      tag:expectedTag,call,isAlive,
      request:()=>readBackgroundBuildResponse({
        url: base + spec.path, tag: expectedTag, isAlive, body: spec.body,
      }),
    });
    const reload=async()=>{
      build++;
      if (!isAlive()) throw Error("local benchmark target exited");
      const tag=buildTag+"-"+build;
      fs.writeFileSync(workerPath, wrapperSource(worker.entry, ROOT, JOBS.filter(j => j.worker === worker.id), tag));
      if (!await waitForBackgroundBuild({ base, tag, isAlive, intervalMs: 100 }))
        throw Error("local Worker reload did not complete");
      await connect(tag);
      expectedTag = tag;
    };
    const seed=async(spec)=>{
      const response = await readBackgroundBuildResponse({
        url: base + "/__bench/seed", tag: expectedTag, isAlive, body: JSON.stringify(spec),
      });
      const { responseText: text } = decodeBackgroundResponseBody(response.body);
      if(!validBackgroundSeedResponse(response.status,text)) throw Error("seed failed: "+text.slice(0,400));
    };
    return {run,reload,seed,cleanup};
  } catch(error) {
    await cleanup();
    throw error;
  } finally {
    if (mig) fs.rmSync(mig.workspace,{recursive:true,force:true});
  }
}
/** A job sample is valid only if the real job ran its seeded input (see each job's check()). */
export function validateJobSample(job, kind, status, responseText) {
  if (status !== 200) return false;
  let body;
  try { body = JSON.parse(responseText); } catch { return false; }
  if (body?.ok !== true || body.outbound !== 0 ||
      !validBackgroundD1Count(body) ||
      (job.expectedD1 !== undefined && body.d1 !== job.expectedD1)) return false;
  try { return job.check(kind, body.result) === true; } catch { return false; }
}
// Unknown/legacy/invalid counts are not synthetic zero.
function validBackgroundD1Count(body) {
  return body?.d1CountSemantics === BACKGROUND_D1_COUNT_SEMANTICS &&
    Number.isSafeInteger(body.d1) && body.d1 >= 0;
}
const d1Of = text => {
  try {
    const body = JSON.parse(text);
    return validBackgroundD1Count(body) ? body.d1 : null;
  } catch { return null; }
};

// Bound ordinary local HTTP payloads before decoding; keep the geometric
// buffer and strict completion rules used by diagnostic reads.
export async function readBackgroundResponseBytes(message, maxBytes = D1_TRACE_PART_BUDGET) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > D1_TRACE_PART_BUDGET) {
    throw Error("invalid background response budget");
  }
  if (message.body === null) return new Uint8Array(0);
  if (!message.body || typeof message.body.getReader !== "function") throw Error("invalid background response body");
  const reader = message.body.getReader();
  let buffer = new Uint8Array(0), used = 0, chunks = 0, complete = false;
  try {
    while (true) {
      const receipt = await reader.read();
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
          typeof receipt.done !== "boolean" || (receipt.done && receipt.value !== undefined)) {
        throw Error("invalid background response stream receipt");
      }
      const { done, value } = receipt;
      if (done) break;
      if (++chunks > 65_536) throw Error("background response chunk limit exceeded");
      if (!(value instanceof Uint8Array) || value.byteLength > maxBytes - used) {
        throw Error("background response budget exceeded or non-byte chunk");
      }
      const next = used + value.byteLength;
      if (next > buffer.byteLength) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(8192, next, buffer.byteLength * 2)));
        grown.set(buffer.subarray(0, used));
        buffer = grown;
      }
      buffer.set(value, used);
      used = next;
    }
    complete = true;
    return buffer.subarray(0, used);
  } finally {
    if (!complete) {
      try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch { /* best effort */ }
    }
    try { reader.releaseLock(); } catch (error) { if (complete) throw error; }
  }
}

// Decode the actual complete HTTP payload without replacing invalid UTF-8 or
// stripping a BOM. The profiler has already stopped after the body was drained.
// This is decoded HTTP payload size, not provider-billed D1 transfer.
export function decodeBackgroundResponseBody(body) {
  const responseText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
  return { bytes: body.byteLength, responseText };
}

export function validBackgroundReceipt(r) {
  return r != null && typeof r.responseText === "string"
    // The ordinary HTTP reader cannot yield more than the wire cap. Reject
    // impossible claimed sizes before another full UTF-8 byte count.
    && Number.isSafeInteger(r.bytes) && r.bytes >= 0 && r.bytes <= D1_TRACE_PART_BUDGET
    && r.responseText.length <= r.bytes && r.bytes === Buffer.byteLength(r.responseText, "utf8")
    && Number.isFinite(r.cpuMs) && r.cpuMs >= 0
    && Number.isFinite(r.resolutionMs) && r.resolutionMs >= 0.1;
}

export const G18_BASELINE_HASH = "6073f44d80fceb3e694ee68b1574b219cb07ec82942b0136ba8cbc7dc66fcc3d";

function validG18GoldenResult(result) {
  if (!result || result.selectionDay !== "2025-10-09" || !Array.isArray(result.ids)
    || result.ids.length !== 20 || new Set(result.ids).size !== 20
    || result.ids.some(id => typeof id !== "string" || !/^g18-video-(?:0[1-9]|[1-5][0-9]|60)$/.test(id))
    || result.enqueue?.target_type !== "top_nostalgic" || result.enqueue?.target_id !== "global"
    || result.enqueue?.reason !== "nostalgic_daily_shuffle" || result.enqueue?.priority !== "normal"
    || typeof result.hash !== "string") return false;
  // The fixed fixture always starts without a previous selection. Recompute the
  // digest from the returned payload, not just two identical hash strings.
  const payload = JSON.stringify({ seed: 609, now: 1760000000, selectionDay: result.selectionDay,
    isNew: true, ids: result.ids, enqueue: result.enqueue });
  return result.hash === createHash("sha256").update(payload).digest("hex");
}

export async function measureG18Golden(target) {
  const golden = jobById("g18-golden"), runs = [];
  for (let i = 0; i < 2; i++) {
    await target.seed(golden.seed("normal"));
    const r = await target.run({ path: "/__bench/job?job=g18-golden&kind=normal", body: "{}" });
    const result = validBackgroundReceipt(r) && validateJobSample(golden, "normal", r.status, r.responseText)
      ? JSON.parse(r.responseText).result : null;
    runs.push(validG18GoldenResult(result) ? result : null);
  }
  const deterministic = Boolean(runs[0] && runs[1] && runs[0].hash === runs[1].hash);
  // Reproducible but changed output is not the recorded T01b baseline.
  const matchesBaseline = deterministic && runs[0].hash === G18_BASELINE_HASH;
  return deterministic
    ? { ...runs[0], runs: 2, receipts: runs, deterministic, matchesBaseline, expectedHash: G18_BASELINE_HASH, seed: 609, nowSec: 1760000000 }
    : { deterministic, matchesBaseline, expectedHash: G18_BASELINE_HASH, runs };
}

// No-op and D1 calibration routes both return exactly the literal "ok".
export async function measureOkSamples(target, spec, warmup, samples, label) {
  const rows = [];
  for (const [stage, count] of [["warmup", warmup], ["measured", samples]]) {
    for (let i = 0; i < count; i++) {
      const r = await target.run(spec);
      if (!validBackgroundReceipt(r) || r.status !== 200 || r.responseText !== "ok" || r.bytes !== 2)
        throw new Error("invalid " + label + " " + stage + " receipt");
      if (stage === "measured") rows.push(r);
    }
  }
  return rows;
}

// A standard campaign discards at least ten validated warmups per warm kind.
const BACKGROUND_WARM_KINDS = ["normal", "limit", "invalid"];
const MIN_BACKGROUND_WARMUP = 10;
const emptyWarmupCounts = () => Object.fromEntries(BACKGROUND_WARM_KINDS.map(kind => [kind, 0]));
function validBackgroundWarmupCount(n) {
  return Number.isSafeInteger(n) && n >= MIN_BACKGROUND_WARMUP && n <= MAX_BACKGROUND_PHASE_SAMPLES;
}
function validBackgroundWarmupCounts(counts, requested) {
  return counts !== null && typeof counts === "object" && !Array.isArray(counts)
    && Object.keys(counts).length === BACKGROUND_WARM_KINDS.length
    && BACKGROUND_WARM_KINDS.every(kind => Object.hasOwn(counts, kind) && counts[kind] === requested);
}

export async function measureScheduledTriggers(target, w, scenarios, opts, noiseMs, baselineResolutionMs, results) {
  const scenariosForWorker = scenarios.filter(s => s.worker === w.id && s.kind === "scheduled");
  progress("generic trigger probes (" + w.id + ")");
  const rows = new Map(scenariosForWorker.map(s => [s.id, []]));
  const invalid = new Map();
  const warmupCounts = new Map(scenariosForWorker.map(s => [s.id, emptyWarmupCounts()]));
  const accept = (s, spec, r, kind, stage) => {
    const unexpected = !validBackgroundReceipt(r) || !validateSample(spec, r.status, r.responseText);
    if (unexpected && !invalid.has(s.id)) invalid.set(s.id, { kind, stage, status: r?.status ?? null,
      body: typeof r?.responseText === "string" ? r.responseText.slice(0, 500) : "" });
    if (stage === "warmup" && !unexpected) warmupCounts.get(s.id)[kind]++;
    if (stage !== "warmup") rows.get(s.id).push({ kind, cpuMs: r?.cpuMs, resolutionMs: r?.resolutionMs,
      status: r?.status, bytes: r?.bytes, d1: d1Of(r?.responseText), unexpected });
  };
  for (const s of scenariosForWorker) {
    for (const kind of ["normal", "limit", "invalid"]) {
      const spec = seedForKind(s, kind);
      for (let i = 0; i < opts.warmup; i++) accept(s, spec, await target.run(spec), kind, "warmup");
      for (let i = 0; i < opts.samples; i++) accept(s, spec, await target.run(spec), kind, "measured");
    }
  }
  for (let i = 0; i < opts.coldSamples; i++) {
    for (const s of scenariosForWorker) {
      await target.reload();
      const spec = seedForKind(s, "normal");
      accept(s, spec, await target.run(spec), "cold", "cold");
    }
  }
  for (const [id, samples] of rows) {
    const summary = aggregateBackgroundSamples(samples, noiseMs, baselineResolutionMs);
    const firstInvalidSample = invalid.get(id) ?? null;
    if (firstInvalidSample) summary.verdict = "INVALID";
    results.push({ id, worker: w.id, noiseMs, summary, warmupCounts: warmupCounts.get(id),
      validMeasure: !firstInvalidSample, firstInvalidSample });
  }
}

export async function measureJobs(target, w, opts, noiseMs, baselineResolutionMs, results) {
  for (const job of JOBS.filter(j => !j.golden && j.worker === w.id && (!opts.only || opts.only.includes(j.id)))) {
    progress("job " + job.id + " (" + w.id + ")");
    const rows = [];
    const warmupCounts = emptyWarmupCounts();
    let firstBad = null;
    const sample = async (kind, kindLabel = kind, reload = false) => {
      const spec = { path: "/__bench/job?job=" + job.id + "&kind=" + kind, body: "{}" };
      if (reload) await target.reload();
      await target.seed(job.seed(kind));
      const r = await target.run(spec);
      return { kind: kindLabel, cpuMs: r.cpuMs, resolutionMs: r.resolutionMs, status: r.status, bytes: r.bytes, d1: d1Of(r.responseText),
        unexpected: !validBackgroundReceipt(r) || !validateJobSample(job, kind, r.status, r.responseText), text: r.responseText };
    };
    const accept = (row, stage) => {
      if (row.unexpected && !firstBad) firstBad = { kind: row.kind, stage, status: row.status,
        body: typeof row.text === "string" ? row.text.slice(0, 500) : "" };
      if (stage === "warmup" && !row.unexpected) warmupCounts[row.kind]++;
      if (stage !== "warmup") rows.push(row);
    };
    for (const kind of ["normal", "limit", "invalid"]) {
      progress("  " + job.id + " " + kind);
      for (let i = 0; i < opts.warmup; i++) accept(await sample(kind), "warmup");
      for (let i = 0; i < opts.samples; i++) accept(await sample(kind), "measured");
    }
    progress("  " + job.id + " cold");
    for (let i = 0; i < opts.coldSamples; i++) accept(await sample("normal", "cold", true), "cold");
    const summary = aggregateBackgroundSamples(rows, noiseMs, baselineResolutionMs);
    // For jobs with an exact execution-count contract, the maximum alone
    // cannot distinguish one correct sample from a mix of zero and one.
    // Retain the minimum from every measured sample in each kind; a
    // missing/invalid counter is not a synthetic zero or a valid minimum.
    if (job.expectedD1 !== undefined) {
      for (const kind of ["normal", "limit", "invalid", "cold"]) {
        const counts = rows.filter(row => row.kind === kind).map(row => row.d1);
        summary.kinds[kind].minD1Statements =
          counts.length > 0 && counts.every(n => Number.isSafeInteger(n) && n >= 0)
            ? counts.reduce((min, n) => Math.min(min, n), Infinity) : null;
      }
    }
    if (firstBad) summary.verdict = "INVALID";
    results.push({ id: job.id, worker: w.id, label: job.label, limitItems: job.limit, noiseMs,
      summary, warmupCounts, validMeasure: !firstBad, firstInvalidSample: firstBad });
  }
}

const fmt = v => (v == null ? "-" : Number(v).toFixed(2));
/**
 * Local D1 simulator cost, from the calibration routes: per trivial read = (p50(17) - p50(1)) / 16 and the
 * fixed per-request overhead of the bench route = p50(1) - per read. Mean of the workers' calibrations.
 */
export function d1SimulatorCost(calibration = [], expectedWorkers) {
  if (!Array.isArray(calibration) || calibration.length === 0) return null;
  const workerIds = new Set(WORKERS.map(w => w.id));
  const pairs = new Map();
  for (const row of calibration) {
    if (!row || !workerIds.has(row.worker) || row.route !== "d1-trivial-reads" ||
        (row.n !== 1 && row.n !== 17) ||
        !Number.isFinite(row.p50) || row.p50 < 0 ||
        !Number.isFinite(row.max) || row.max < row.p50) return null;
    const pair = pairs.get(row.worker) ?? new Map();
    if (pair.has(row.n)) return null;
    pair.set(row.n, row.p50);
    pairs.set(row.worker, pair);
  }
  if (expectedWorkers !== undefined &&
      (pairs.size !== expectedWorkers.size ||
       [...expectedWorkers].some(worker => !pairs.has(worker)))) return null;
  const per = [];
  for (const pair of pairs.values()) {
    if (!pair.has(1) || !pair.has(17)) return null;
    const one = pair.get(1), many = pair.get(17);
    const read = (many - one) / 16, overhead = one - read;
    // A negative fitted slope/intercept is a noisy or incoherent estimate,
    // not a physical cost. Do not silently average it with other workers.
    if (!Number.isFinite(read) || read < 0 ||
        !Number.isFinite(overhead) || overhead < 0) return null;
    per.push({ read, overhead });
  }
  const mean = key => per.reduce((sum, x) => sum + x[key] / per.length, 0);
  const perStatementMs = mean("read"), requestOverheadMs = mean("overhead");
  return Number.isFinite(perStatementMs) && Number.isFinite(requestOverheadMs)
    ? { perStatementMs, requestOverheadMs } : null;
}
// A persisted report is diagnostic data, not an independently trusted CPU receipt.
function backgroundReportRowVerdict(row, report) {
  if (row?.validMeasure !== true || row.firstInvalidSample != null) return "INVALID";
  const summary = row.summary;
  if (!summary || !Number.isFinite(row.noiseMs) || row.noiseMs < 0 ||
      (summary.noiseMs !== undefined && summary.noiseMs !== row.noiseMs)) return "INVALID";
  if (summary.verdict === "INVALID") return "INVALID";
  if (report.warmupDiscarded !== undefined) {
    if (!validBackgroundWarmupCount(report.warmupDiscarded)) return "INVALID";
    if (row.warmupCounts === undefined) return "NOT_MEASURED";
    if (!validBackgroundWarmupCounts(row.warmupCounts, report.warmupDiscarded)) return "INVALID";
  }
  if (summary.resolutionMs === undefined || summary.resolutionMs === null) return "NOT_MEASURED";
  if (!Number.isFinite(summary.resolutionMs) || summary.resolutionMs < 0.1) return "INVALID";
  const maxima = [];
  const job = jobById(row.id);
  // Bind a persisted named-job receipt to the current fixture's input cap.
  // An absent cap is missing evidence, not the current cap by inference.
  if (job && !job.golden) {
    if (row.limitItems === undefined) return "NOT_MEASURED";
    if (row.limitItems !== job.limit) return "INVALID";
  } else if (plan().some(scenario => scenario.kind === "scheduled" && scenario.id === row.id)
      && row.limitItems !== undefined) return "INVALID";
  const expectedD1 = job?.expectedD1;
  const measuredKinds = ["normal", "limit", "invalid", "cold"];
  // Do not let an extra persisted kind disappear from the background maximum.
  if (summary.kinds != null && (typeof summary.kinds !== "object" || Array.isArray(summary.kinds)
      || Object.keys(summary.kinds).some(kind => !measuredKinds.includes(kind)))) return "INVALID";
  for (const kind of measuredKinds) {
    const receipt = summary.kinds?.[kind];
    const requested = (kind === "cold" ? report.coldSamples : report.samples) ?? MIN_SAMPLES;
    if (!Number.isSafeInteger(requested) || requested < MIN_SAMPLES) return "INVALID";
    if (!receipt) return "NOT_MEASURED";
    if (!Number.isSafeInteger(receipt.n) || receipt.n < 0 ||
        receipt.unexpectedStatus !== 0
        || (receipt.invalidCpuSamples !== undefined && receipt.invalidCpuSamples !== 0)) return "INVALID";
    if (receipt.n < requested) return "NOT_MEASURED";
    if ((kind === "cold" ? report.coldSamples : report.samples) != null && receipt.n !== requested) return "INVALID";
    if (![receipt.p50, receipt.p95, receipt.max].every(v => Number.isFinite(v) && v >= 0) ||
        receipt.p50 > receipt.p95 || receipt.p95 > receipt.max ||
        !Number.isSafeInteger(receipt.maxD1Statements) || receipt.maxD1Statements < 0 ||
        (receipt.minD1Statements !== undefined && (!Number.isSafeInteger(receipt.minD1Statements) ||
          receipt.minD1Statements < 0 || receipt.minD1Statements > receipt.maxD1Statements)) ||
        (receipt.meetsMinSamples !== undefined && receipt.meetsMinSamples !== true) ||
        (receipt.p99 !== undefined && (!Number.isFinite(receipt.p99) ||
          receipt.p99 < receipt.p95 || receipt.p99 > receipt.max)) ||
        (receipt.maxBytes !== undefined && (!Number.isSafeInteger(receipt.maxBytes) ||
          receipt.maxBytes < 0 ||
          // Historical unscoped reports remain diagnostic; scoped campaigns
          // cannot claim a response larger than their bounded HTTP reader.
          (report.campaign !== undefined && receipt.maxBytes > D1_TRACE_PART_BUDGET)))) return "INVALID";
    if (expectedD1 !== undefined) {
      if (receipt.maxD1Statements !== expectedD1) return "INVALID";
      // A historical max-only receipt cannot establish exact per-sample
      // execution count. Keep it diagnostic rather than inferring the min.
      if (receipt.minD1Statements === undefined) return "NOT_MEASURED";
      if (receipt.minD1Statements !== expectedD1) return "INVALID";
    }
    maxima.push(receipt.max);
  }
  if (summary.overallMax !== Math.max(...maxima)) return "INVALID";
  const verdict = backgroundVerdict(summary.overallMax, row.noiseMs, summary.resolutionMs);
  if (summary.verdict !== undefined && summary.verdict !== verdict) return "INVALID";
  return verdict;
}

// A persisted campaign needs the two validated golden payloads, not only booleans.
// This checks internal consistency; it does not authenticate the report's origin.
function validPersistedG18Golden(g18) {
  return g18?.deterministic === true && g18.matchesBaseline === true &&
    g18.runs === 2 && g18.seed === 609 && g18.nowSec === 1760000000 &&
    g18.expectedHash === G18_BASELINE_HASH && g18.added === 1 &&
    g18.hash === G18_BASELINE_HASH && validG18GoldenResult(g18) &&
    Array.isArray(g18.receipts) && g18.receipts.length === 2 &&
    Array.from(g18.receipts).every((result, index) => Object.hasOwn(g18.receipts, index) && result?.added === 1 &&
      result.hash === G18_BASELINE_HASH && validG18GoldenResult(result));
}

// Scope is explicit in a new report; historical reports remain diagnostic.
// FULL/PARTIAL means complete execution evidence for that scope, not CPU PASS.
// Persist each worker's measured literal-ok baseline receipts. Recompute the
// noise maximum and resolution floor rather than trusting a row's summary.
function backgroundBaselineByWorker(report, expectedWorkers) {
  const entries = report.baselineReceipts;
  if (!Array.isArray(entries) || entries.length !== expectedWorkers.size) return null;
  const byWorker = new Map();
  for (const entry of entries) {
    if (!entry || !expectedWorkers.has(entry.worker) || byWorker.has(entry.worker) ||
        !Array.isArray(entry.samples) || entry.samples.length !== report.samples ||
        (report.warmupDiscarded !== undefined && entry.warmupDiscarded !== report.warmupDiscarded)) return null;
    let noiseMs = 0, resolutionMs = 0.1;
    for (const sample of entry.samples) {
      if (!validBackgroundReceipt(sample) || sample.status !== 200 ||
          sample.responseText !== "ok" || sample.bytes !== 2) return null;
      noiseMs = Math.max(noiseMs, sample.cpuMs);
      resolutionMs = Math.max(resolutionMs, sample.resolutionMs);
    }
    byWorker.set(entry.worker, { noiseMs, resolutionMs });
  }
  return byWorker;
}

function backgroundRowMatchesBaseline(row, baseline) {
  const reference = baseline?.get(row.worker);
  return reference !== undefined && row.noiseMs === reference.noiseMs &&
    row.summary.resolutionMs >= reference.resolutionMs;
}

const BACKGROUND_CALIBRATION_COUNTS = [1, 17];
const BACKGROUND_CALIBRATION_SAMPLES = 30;

// Capture the validated literal-ok observations before the next target await.
// These are local simulator diagnostics, not real D1 billing or CPU receipts.
export function captureBackgroundCalibration(worker, n, runs, warmupDiscarded) {
  const samples = runs.map(r => ({status:r.status, responseText:r.responseText,
    bytes:r.bytes, cpuMs:r.cpuMs, resolutionMs:r.resolutionMs}));
  const st = summarize(samples.map(r => r.cpuMs));
  const identity = {worker, route:"d1-trivial-reads", n};
  return { summary:{...identity, p50:st.p50, max:st.max},
    receipt:{...identity, warmupDiscarded, samples} };
}

function validBackgroundCalibrationReceipts(report, workers) {
  const entries = report.calibrationReceipts, summaries = report.calibration;
  const count = workers.size * BACKGROUND_CALIBRATION_COUNTS.length;
  if (!Array.isArray(entries) || entries.length !== count ||
      !Array.isArray(summaries) || summaries.length !== count) return false;
  const key = r => {
    if (!r || !workers.has(r.worker) || r.route !== "d1-trivial-reads" ||
        !BACKGROUND_CALIBRATION_COUNTS.includes(r.n)) return null;
    return r.worker + ":" + r.n;
  };
  const byKey = new Map();
  for (const row of summaries) {
    const id = key(row);
    if (id === null || byKey.has(id)) return false;
    byKey.set(id,row);
  }
  for (const row of entries) {
    const id = key(row), summary = byKey.get(id);
    if (!summary || !Array.isArray(row.samples) ||
        row.samples.length !== BACKGROUND_CALIBRATION_SAMPLES ||
        (report.warmupDiscarded !== undefined && row.warmupDiscarded !== report.warmupDiscarded)) return false;
    for (const sample of row.samples) {
      if (!validBackgroundReceipt(sample) || sample.status !== 200 ||
          sample.responseText !== "ok" || sample.bytes !== 2) return false;
    }
    const computed = summarize(row.samples.map(sample => sample.cpuMs));
    if (computed.n !== BACKGROUND_CALIBRATION_SAMPLES ||
        summary.p50 !== computed.p50 || summary.max !== computed.max) return false;
    byKey.delete(id);
  }
  return byKey.size === 0;
}

// A host receipt is descriptive provenance, not attestation of a quiet or
// eligible Linux/Workerd host. Missing legacy receipts cannot qualify a new
// scoped campaign or support a cap recommendation.
const BACKGROUND_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
function validBackgroundHostReceipt(host) {
  if (!host || typeof host !== "object" || Array.isArray(host)) return false;
  const text = v => typeof v === "string" && v.length > 0 &&
    v === v.trim() && !/[\x00-\x1f\x7f]/.test(v);
  return ["node", "os", "arch", "osRelease", "cpu", "wrangler"].every(
    key => Object.hasOwn(host, key) && text(host[key])) &&
    host.node.startsWith("v") && BACKGROUND_VERSION_PATTERN.test(host.node.slice(1)) &&
    BACKGROUND_VERSION_PATTERN.test(host.wrangler) && host.cpu.toLowerCase() !== "unknown" &&
    Object.hasOwn(host, "cpuCount") && Number.isSafeInteger(host.cpuCount) && host.cpuCount > 0;
}

export function backgroundCampaignReceipt(report) {
  if (!report || typeof report !== "object" || Array.isArray(report)) return "INVALID";
  if (report.campaign === undefined) return "LEGACY";
  if (report.host !== undefined && !validBackgroundHostReceipt(report.host)) return "INVALID";
  const only = report.campaign?.only;
  const semantics = report.d1CountSemantics;
  if (semantics !== undefined && semantics !== BACKGROUND_D1_COUNT_SEMANTICS) return "INVALID";
  if (only !== null && (!Array.isArray(only) || only.length === 0 ||
      new Set(only).size !== only.length ||
      Array.from(only).some((id, index) => !Object.hasOwn(only, index) ||
        typeof id !== "string" || !jobById(id) || jobById(id).golden))) return "INVALID";
  if (!Number.isSafeInteger(report.samples) || report.samples < MIN_SAMPLES ||
      report.samples > MAX_BACKGROUND_PHASE_SAMPLES ||
      !Number.isSafeInteger(report.coldSamples) || report.coldSamples < MIN_SAMPLES ||
      report.coldSamples > MAX_BACKGROUND_PHASE_SAMPLES) return "INVALID";
  const jobs = JOBS.filter(j => !j.golden && (only === null || only.includes(j.id)));
  const triggers = only === null ? plan().filter(s => s.kind === "scheduled") : [];
  const matches = (actual, expected) => {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    const remaining = new Map(expected.map(r => [r.id, r.worker]));
    for (const row of actual) {
      if (!row || !remaining.has(row.id) || remaining.get(row.id) !== row.worker ||
          ["INVALID", "NOT_MEASURED"].includes(backgroundReportRowVerdict(row, report))) return false;
      remaining.delete(row.id);
    }
    return remaining.size === 0;
  };
  if (!matches(report.jobs, jobs) || !matches(report.triggers, triggers)) return "INVALID";
  if (only === null ? !validPersistedG18Golden(report.g18) : report.g18 != null) return "INVALID";
  // Older reports cannot establish same-run noise/resolution. Keep them
  // diagnostic instead of fabricating baseline samples from row summaries.
  if (report.baselineReceipts === undefined) return "LEGACY";
  const expectedWorkers = new Set([...jobs, ...triggers].map(r => r.worker));
  const baseline = backgroundBaselineByWorker(report, expectedWorkers);
  if (!baseline) return "INVALID";
  for (const row of [...report.jobs, ...report.triggers]) {
    if (!backgroundRowMatchesBaseline(row, baseline)) return "INVALID";
  }
  if (report.calibrationReceipts !== undefined &&
      !validBackgroundCalibrationReceipts(report, expectedWorkers)) return "INVALID";
  if (semantics === undefined || report.warmupDiscarded === undefined ||
      report.calibrationReceipts === undefined || report.host === undefined) return "LEGACY";
  return only === null ? "FULL" : "PARTIAL";
}

/** Markdown for BACKGROUND_CPU.md (U03) from a report produced by --run --out. */
export function renderMarkdown(report) {
  const kinds = ["normal", "limit", "invalid", "cold"];
  const receipt = backgroundCampaignReceipt(report);
  const heading = "Campaign receipt: " + receipt +
    " (scope/receipt completeness only; row CPU verdicts are diagnostic, not acceptance).";
  if (!report || typeof report !== "object" || Array.isArray(report) ||
      (report.jobs != null && !Array.isArray(report.jobs)) ||
      (report.triggers != null && !Array.isArray(report.triggers)))
    return heading + "\n\nInvalid report structure; no row evidence rendered.";
  const rows = [...(report.jobs ?? []), ...(report.triggers ?? [])];
  if (rows.some(row => !row || typeof row !== "object" || Array.isArray(row)))
    return heading + "\n\nInvalid report row; no row evidence rendered.";
  const scoped = report.campaign !== undefined;
  const eligible = receipt === "FULL" || receipt === "PARTIAL";
  const calibrationVerified = scoped && eligible &&
    validBackgroundCalibrationReceipts(report, new Set(rows.map(r => r.worker)));
  // Old/unscoped reports may retain aggregate diagnostics, but a scoped
  // campaign must reconcile raw calibration before displaying its cost.
  const sim = (calibrationVerified || !scoped) && Array.isArray(report.calibration)
    && report.calibration.every(row => row && typeof row === "object")
    ? d1SimulatorCost(report.calibration, rows.length ? new Set(rows.map(r => r.worker)) : undefined) : null;
  const baseline = report.baselineReceipts === undefined ? undefined :
    backgroundBaselineByWorker(report, new Set(rows.map(row => row.worker)));
  const lines = [];
  lines.push(heading, "");
  if (scoped && !eligible) lines.push(
    "Campaign evidence is incomplete or invalid: passing row verdicts and cap recommendations are withheld.", "");
  lines.push(report.baselineReceipts === undefined
    ? "Baseline: historical report without persisted same-run samples; diagnostic only."
    : "Baseline: persisted same-run samples; campaign gate checks scope, noise and resolution.", "");
  lines.push(report.warmupDiscarded === undefined
    ? "Warmup: historical report without verified discarded counts; diagnostic only."
    : "Warmup: " + String(report.warmupDiscarded) + " declared per warm kind; campaign gate requires matching validated counts and at least ten.", "");
  if (scoped) lines.push(validBackgroundHostReceipt(report.host)
    ? "Host: recorded local environment and Wrangler version; quiet-host eligibility is not attested."
    : "Host: NOT_VERIFIED (missing or invalid local environment/version receipt).", "");
  if (scoped) lines.push(calibrationVerified
    ? "D1 calibration: persisted local observations reconcile with the per-worker summaries."
    : "D1 calibration: NOT_MEASURED for campaign eligibility (missing or inconsistent receipts).", "");
  const d1Label = report.d1CountSemantics === BACKGROUND_D1_COUNT_SEMANTICS
    ? "max D1 execution requests" : "max D1 legacy/unknown counter";
  lines.push("D1 counter: " + (report.d1CountSemantics === BACKGROUND_D1_COUNT_SEMANTICS
    ? "attempted terminal executions plus batch members; not billed usage"
    : "legacy or unknown semantics; not comparable with execution requests") + ".", "");
  lines.push("| Job | kind | n | p50 (ms) | p95 (ms) | max (ms) | unexpected | " + d1Label + " |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const r of rows) for (const kind of kinds) {
    const k = r.summary?.kinds?.[kind] ?? {};
    lines.push("| `" + r.id + "` | " + kind + " | " + (k.n ?? "-") + " | " + fmt(k.p50) + " | " + fmt(k.p95) + " | " + fmt(k.max) + " | " + (k.unexpectedStatus ?? "-") + " | " + (k.maxD1Statements ?? "-") + " |");
  }
  lines.push("");
  lines.push("| Job | worker | limit (items) | baseline max / noise (ms) | 1-item max (ms) | overall max (ms) | verdict | cap = floor(7 / 1-item max) |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | --- | ---: |");
  for (const r of rows) {
    const one = r.summary?.kinds?.normal?.max, overall = r.summary?.overallMax;
    const localVerdict = backgroundReportRowVerdict(r, report);
    const rowVerdict = baseline !== undefined &&
      !["INVALID", "NOT_MEASURED"].includes(localVerdict) &&
      !backgroundRowMatchesBaseline(r, baseline) ? "INVALID" : localVerdict;
    // Even a locally consistent row cannot claim PASS when the scoped
    // campaign's baseline, inventory, golden result or other evidence is
    // incomplete. Preserve adverse diagnostics but withhold recommendations.
    const verdict = scoped && !eligible && rowVerdict === "PASS" ? "NOT_MEASURED" : rowVerdict;
    // An inconclusive CPU observation or idle Cron trigger cannot justify a job cap.
    const cap = (report.jobs ?? []).includes(r) && Number.isSafeInteger(r.limitItems) &&
      r.limitItems > 0 && (!scoped || eligible) && verdict === "FAIL" &&
      overall >= BUDGET_MS ? limitRecommendation(one) : null;
    lines.push("| `" + r.id + "` | " + r.worker + " | " + (r.limitItems ?? "-") + " | " + fmt(r.noiseMs) + " | " + fmt(one) + " | " + fmt(overall) + " | **" + verdict + "** | " + (cap == null ? "-" : cap) + " |");
  }
  if (sim) {
    lines.push("");
    lines.push("Local D1 simulator calibration: " + fmt(sim.perStatementMs) + " ms CPU per trivial `SELECT 1`, " + fmt(sim.requestOverheadMs) + " ms fixed bench-request overhead (p50 of n=1 and n=17 reads, mean of " + new Set(report.calibration.map(c => c.worker)).size + " workers).");
    lines.push("Calibration is a local diagnostic fit only, not a CPU acceptance result or a value to subtract from measured CPU.");
  } else {
    lines.push("", "Local D1 simulator fit: NOT_VERIFIED (missing, incomplete, invalid or nonphysical paired estimates; no cost inferred).");
  }
  return lines.join("\n");
}

// Rendering old unscoped reports remains a read-only diagnostic operation.
// A scoped report that cannot establish its campaign receipt must not exit
// successfully when a caller uses --render in an evidence-checking script.
export function emitBackgroundMarkdown(report, log = console.log) {
  log(renderMarkdown(report));
  const receipt = backgroundCampaignReceipt(report);
  if (receipt === "FULL" || receipt === "PARTIAL") return 0;
  if (receipt === "LEGACY" && report?.campaign === undefined &&
      (report.jobs == null || Array.isArray(report.jobs)) &&
      (report.triggers == null || Array.isArray(report.triggers)) &&
      [...(report.jobs ?? []), ...(report.triggers ?? [])].every(row =>
        row && typeof row === "object" && !Array.isArray(row))) return 0;
  return 2;
}

export function readBackgroundWranglerVersion(bin, spawnImpl = spawnSync) {
  // A version receipt is required before a potentially long ordinary campaign.
  // Bound the subprocess and never include provider stdout/stderr in errors.
  let result;
  try {
    result = spawnImpl(process.execPath, [bin, "--version"], {
      encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024,
      killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"],
      env: {...process.env, WRANGLER_SEND_METRICS: "false"},
    });
  } catch {
    throw Error("local Wrangler version probe failed");
  }
  if (!result || result.error != null || result.signal != null || result.status !== 0 ||
      typeof result.stdout !== "string")
    throw Error("local Wrangler version probe failed");
  const version = result.stdout.trim();
  if (!BACKGROUND_VERSION_PATTERN.test(version))
    throw Error("invalid local Wrangler version receipt");
  return version;
}

function wranglerVersion() {
  const require = createRequire(path.join(ROOT, "package.json"));
  const bin = path.join(path.dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");
  return readBackgroundWranglerVersion(bin);
}

// Retain the diagnostic report even if its execution receipt is not eligible.
// G18 repeatability alone is not parity with the recorded golden baseline.
export function emitBackgroundReport(report, opts, writeFile = fs.writeFileSync, log = console.log) {
  const json = JSON.stringify(report, null, 2);
  if (opts.out) writeFile(opts.out, json);
  log(json);
  // Validate exactly the JSON that was written/logged, not the mutable
  // source object. JSON serialization can change sparse arrays and values.
  const persisted = typeof json === "string" ? JSON.parse(json) : null;
  const receipt = backgroundCampaignReceipt(persisted);
  const declared = persisted?.campaign?.only;
  const scopeMatches = opts.only === null ? declared === null :
    Array.isArray(opts.only) && Array.isArray(declared) &&
    new Set(opts.only).size === opts.only.length &&
    opts.only.length === declared.length && Array.from(opts.only).every((id, index) =>
      Object.hasOwn(opts.only, index) && declared.includes(id));
  return scopeMatches && (receipt === "FULL" || receipt === "PARTIAL") ? 0 : 2;
}

export async function main(args) {
  const opts = parseArgs(args), scenarios = plan();
  if(opts.pageRenderDiagnostic){
    if(process.platform!=="linux")throw Error("page render diagnostic requires Linux process-group isolation");
    const worker=WORKERS.find(w=>w.id==="fast"),cases=[];
    for(const kind of ["normal","limit","invalid"])
      cases.push(await runPageRenderRecoveryDiagnosticPair({kind,profileReplay:opts.profileReplay===true,
        createTarget:mode=>localTarget(worker,{...opts,profileReplay:opts.profileReplay===true&&mode==="replay"})}));
    const report={label:"LOCAL ONLY - PAGE RENDER RECOVERY DIAGNOSTIC",verdict:"NOT_MEASURED",
      ...(opts.profileReplay?{profileNote:"Single cold replay HTTP observation per kind; no matched baseline, isolate attestation, or CPU acceptance."}:{}),cases};
    if(opts.out)fs.writeFileSync(opts.out,JSON.stringify(report,null,2));
    console.log(JSON.stringify(report,null,2));return;
  }
  if(opts.auditCleanupDiagnostic){
    if(process.platform!=="linux")throw Error("audit cleanup diagnostic requires Linux process-group isolation");
    const worker=WORKERS.find(w=>w.id==="content");
    const job=auditCleanupDiagnosticJobSource(readAuditCleanupDiagnosticSource());
    const cases=[];
    for(const kind of ["normal","limit","invalid"])
      cases.push(await runAuditCleanupDiagnosticPair({kind,sql:job.sql,createTarget:()=>localTarget(worker,opts)}));
    const report={label:"LOCAL ONLY - AUDIT CLEANUP DIAGNOSTIC",verdict:"NOT_MEASURED",cases};
    if(opts.out)fs.writeFileSync(opts.out,JSON.stringify(report,null,2));
    console.log(JSON.stringify(report,null,2));return;
  }
  if(opts.scoreDiagnostic){
    if(process.platform!=="linux")throw Error("score diagnostic requires Linux process-group isolation");
    const worker=WORKERS.find(w=>w.id==="sync");
    const job=scoreDiagnosticJobSource(fs.readFileSync(path.join(ROOT,"workers/score-recalc/index.ts"),"utf8"));
    const cases=[];
    for(const kind of ["normal","limit","invalid"])
      cases.push(await runScoreDiagnosticPair({kind,expectedSql:job.sql,createTarget:()=>localTarget(worker,opts)}));
    const report={label:"LOCAL ONLY - SCORE DIAGNOSTIC",verdict:"NOT_MEASURED",cases};
    if(opts.out)fs.writeFileSync(opts.out,JSON.stringify(report,null,2));
    console.log(JSON.stringify(report,null,2));return;
  }
  if (opts.render) {
    const code = emitBackgroundMarkdown(JSON.parse(fs.readFileSync(opts.render, "utf8")));
    if (code !== 0) process.exitCode = code;
    return;
  }
  if (opts.dryRun) {
    const sample = Array.from({ length: MIN_SAMPLES }, (_, i) => i / 10);
    console.log("MIG-0609 local-only dry-run: no Worker/D1/R2/inspector/network started");
    for (const item of scenarios) console.log("  " + item.id + " " + (item.cron ?? item.queue));
    for (const job of JOBS.filter(j => !j.golden)) console.log("  job " + job.id + " (" + job.worker + ", limit " + job.limit + ") normal/limit/invalid/cold");
    console.log("synthetic-only verdict=" + judgeBackground(sample, 0.2, 0.1).verdict);
    return;
  }
  const wrangler = opts.probe ? null : wranglerVersion();
  const cpus = opts.probe ? [] : os.cpus();
  const host = opts.probe ? null : {
    node: process.version, os: process.platform, arch: os.arch(), osRelease: os.release(),
    cpu: cpus[0]?.model ?? "unknown", cpuCount: cpus.length, wrangler,
  };
  if (!opts.probe && !validBackgroundHostReceipt(host))
    throw Error("invalid local background CPU host receipt");
  const results = [], jobResults = [];
  let g18 = null;
  const calibration = [], calibrationReceipts = [], baselineReceipts = [];
  for (const w of WORKERS) {
    if (opts.only && !JOBS.some(j => j.worker === w.id && opts.only.includes(j.id))) continue;
    progress("worker " + w.id);
    const target = await localTarget(w, opts);
    try {
      const baseline = await measureOkSamples(target, { path: "/__bench/noop", body: "{}" },
        opts.warmup, opts.probe ? 3 : opts.samples, "baseline");
      const noiseMs = summarize(baseline.map(r => r.cpuMs)).max ?? 0;
      const baselineResolutionMs = baseline.reduce((max, r) => Math.max(max, r.resolutionMs), 0.1);
      if (!opts.probe) {
        baselineReceipts.push({ worker: w.id, warmupDiscarded: opts.warmup, samples: baseline.map(r => ({
          status: r.status, responseText: r.responseText, bytes: r.bytes,
          cpuMs: r.cpuMs, resolutionMs: r.resolutionMs,
        })) });
        for (const n of BACKGROUND_CALIBRATION_COUNTS) {
          const runs = await measureOkSamples(target, { path: "/__bench/d1?n=" + n, body: "{}" },
            opts.warmup, BACKGROUND_CALIBRATION_SAMPLES, "D1 calibration");
          const captured = captureBackgroundCalibration(w.id, n, runs, opts.warmup);
          calibration.push(captured.summary);
          calibrationReceipts.push(captured.receipt);
        }
      }
      if (opts.probe) {
        for (const job of JOBS.filter(j => j.worker === w.id && opts.only?.includes(j.id))) {
          for (const kind of ["normal", "limit", "invalid"]) {
            progress("probe " + job.id + " " + kind + ": seed");
            await target.seed(job.seed(kind));
            progress("probe " + job.id + " " + kind + ": run");
            const r = await target.run({ path: "/__bench/job?job=" + job.id + "&kind=" + kind, body: "{}" });
            console.log(job.id, kind, "cpuMs=" + r.cpuMs.toFixed(2), "valid=" + validateJobSample(job, kind, r.status, r.responseText), r.responseText.slice(0, 700));
          }
        }
        continue;
      }
      if (!opts.only) await measureScheduledTriggers(target, w, scenarios, opts, noiseMs, baselineResolutionMs, results);
      await measureJobs(target, w, opts, noiseMs, baselineResolutionMs, jobResults);
      if (w.id === "content" && !opts.only) g18 = await measureG18Golden(target);
    } finally { await target.cleanup(); }
  }
  if (opts.probe) return;
  const report = { label: "LOCAL ONLY - NOT PRODUCTION", host,
  note: "triggers[] = idle cron end-to-end (no due work); jobs[] = U02 named per-job fixtures incl. the 3 queue consumers; calibration[] = local D1 simulator cost per trivial read",
  kinds: ["normal", "limit", "invalid", "cold"], minSamples: MIN_SAMPLES, samples: opts.samples, coldSamples: opts.coldSamples,
  d1CountSemantics: BACKGROUND_D1_COUNT_SEMANTICS, warmupDiscarded: opts.warmup,
  campaign: { only: opts.only }, triggers: results, jobs: jobResults, g18, calibration, calibrationReceipts, baselineReceipts };
  const reportExitCode = emitBackgroundReport(report, opts);
  if (reportExitCode !== 0) process.exitCode = reportExitCode;
}
// Let Node drain stdout/stderr after the awaited cleanup; forced exit can truncate reports.
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url)
  main(process.argv.slice(2)).catch(e => { console.error(e); process.exitCode = 1; });
