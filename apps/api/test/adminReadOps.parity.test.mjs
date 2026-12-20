import assert from "node:assert/strict";
import { test } from "node:test";
import { cookie, createD1, createSqlite, runUnderRootTsx } from "./support/personalHarness.mjs";
import { seed } from "./support/personalSeed.mjs";
import { insert } from "./support/personalHarness.mjs";

// MIG-0626 parity: the same seed is read by CURRENT's loaders (the real src/** functions plus the drizzle queries
// copied from app/(admin)/admin/**/page.tsx) and by the Hono /api/admin-read/* routes.
if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: "data:text/javascript,export%20{}", shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const { and, asc, desc, eq, gt, gte, inArray, isNull, like, lte, lt, or, sql } = await import("drizzle-orm");
  const S = await import("../../../src/lib/db/schema.ts");
  const { app } = await import("../src/app.ts");
  const { getLatestPublishedMajorTerms, termsReacceptRequiredCondition } = await import("../../../src/lib/terms/reaccept.ts");
  const { getAuditLogSettings } = await import("../../../src/lib/audit/settings.ts");
  const { readAuditQueryValue, readAuditActorFilter, readAuditLimit, readAuditDateBoundary } =
    await import("../../../src/lib/admin/auditQuery.ts");
  const { drizzleNotificationCategoryCondition } = await import("../../../src/lib/notifications/display.ts");
  const { lookupNotificationRecipients } = await import("../../../src/lib/notifications/recipient.ts");
  const { TERMINAL_NOTIFICATION_FAILURE_STATUSES } = await import("@flamenode/domain/admin");
  const { ADMIN_NOTIFICATION_CATEGORY_OPTIONS } = await import("../../../src/lib/notifications/types.ts");
  const { normalizeVideoVisibilityFilter, videoVisibilityStatusesForFilter } = await import(
    "../../../src/lib/admin/videoVisibilityLabels.ts"
  );

  const T0 = 1_700_000_000;
  const sqlite = createSqlite();
  seed(sqlite);
  const ins = (table, row) => insert(sqlite, table, row);
  const refDb = drizzle(async (text, params, method) => {
    const statement = sqlite.prepare(text);
    if (method === "run") {
      statement.run(...params);
      return { rows: [] };
    }
    statement.setReturnArrays(true); // duplicate column names (id, id) must not collapse
    const rows = statement.all(...params).map((row) => [...row]);
    return { rows: method === "get" ? rows[0] : rows };
  });
  const canon = (value) => JSON.parse(JSON.stringify(value ?? null));
  const pick = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k] ?? null]));

  // ---------------- admin-only seed ----------------
  ins("user", { id: "u_mod", name: "Mod", email: "mod@example.test", role: "moderator", created_at: T0 });
  ins("session", { sessionToken: "tok-mod", userId: "u_mod", expires: Date.now() + 3_600_000 });
  const ADMIN = "tok-carol"; // personalSeed: carol is the admin

  for (let i = 0; i < 56; i += 1) {
    ins("announcements", {
      id: `ann-${String(i).padStart(2, "0")}`,
      title: `Announcement ${i}`,
      body: `Body ${i}`,
      severity: i % 3 === 0 ? "warning" : "info",
      is_published: i % 2,
      publish_at: i % 4 === 0 ? T0 + i : null,
      expire_at: i % 5 === 0 ? T0 + 9999 : null,
      target_audience: ["all", "creators", "admins"][i % 3],
      created_by_user_id: "u_carol",
      created_at: T0 + i * 7,
      updated_at: T0 + i * 11,
    });
  }
  ins("terms_versions", { id: "D1", version_label: "draft-1", body_markdown: "# draft", status: "draft", severity: "minor", published_at: null, created_by_user_id: "u_carol", updated_at: 4000 });
  ins("terms_versions", { id: "A1", version_label: "arch-1", body_markdown: "# arch", status: "archived", severity: "major", published_at: 500, created_by_user_id: "u_carol", updated_at: 600 });
  for (let i = 0; i < 22; i += 1) {
    ins("terms_versions", { id: `DX${i}`, version_label: `dx-${i}`, body_markdown: "x", status: "draft", severity: "minor", published_at: null, created_by_user_id: "u_carol", updated_at: 5000 + i });
  }

  ins("events", { id: "ev3", title: "Event Three", start_time: 300, updated_at: T0 + 30 });
  ins("events", { id: "ev4", title: "Event Four", start_time: 200, updated_at: T0 + 40 });
  ins("events", { id: "ev5", title: "Event Five", start_time: 200, updated_at: T0 + 50 });
  for (const [id, name, slug, type, vis, order] of [
    ["g1", "Series A", "series-a", "series", "public", 2],
    ["g2", "Genre B", "genre-b", "genre", "private", 1],
    ["g3", "Other C", "other-c", "other", "archived", 1],
    ["g4", "Empty D", "empty-d", "series", "public", 3],
  ]) {
    ins("event_groups", { id, name, slug, group_type: type, visibility_status: vis, sort_order: order, description: `${name} desc`, icon_url: null, accent_color: "#123456", created_at: T0, updated_at: T0 + order });
  }
  for (const [g, e] of [["g1", "ev3"], ["g1", "ev4"], ["g1", "ev5"], ["g1", "ev2"], ["g2", "ev1"], ["g3", "ev3"]]) {
    ins("event_group_events", { event_group_id: g, event_id: e });
  }
  for (let i = 0; i < 3; i += 1) {
    ins("event_templates", { id: `tpl-${i}`, name: `Template ${i}`, description: i === 1 ? null : `desc ${i}`, source_event_id: i === 0 ? "ev1" : null, settings_json: JSON.stringify({ version: 1, n: i }), created_by_user_id: "u_carol", created_at: T0, updated_at: T0 + i * 5 });
  }

  // audit logs (distinct created_at except where noted by tests)
  const audits = [
    ["a1", "videos", "v1", "UPDATE", "u_carol", "restorable", T0 + 10, { title: "a" }, { title: "b" }],
    ["a2", "videos", "v1", "UPDATE", "u_alice", "restored", T0 + 20, { title: "b" }, { title: "c" }],
    ["a3", "events", "ev1", "CREATE", "u_carol", "not_restorable", T0 + 30, null, { id: "ev1" }],
    ["a4", "users", "u_bob", "STATUS_CHANGE", "u_ghost", "expired", T0 + 40, { role: "user" }, { role: "admin" }],
    ["a5", "videos", "v1", "DELETE", "u_carol", "blocked", T0 + 50, { title: "c" }, null],
    ["a6", "x_users", "x1", "MERGE", "u_alice", "failed", T0 + 60, null, null],
    ["a7", "system_settings", "default", "SYSTEM", "u_carol", "not_restorable", T0 + 70, null, { audit_x: 1 }],
    ["a8", "videos", "v2", "RESTORE", "u_bob", "restorable", T0 + 80, { t: 1 }, { t: 2 }],
  ];
  for (const [id, table, target, op, actor, rs, at, before, after] of audits) {
    ins("audit_logs", {
      id, table_name: table, target_id: target, operation: op, actor_user_id: actor, restore_status: rs, created_at: at,
      before_json: before ? JSON.stringify(before) : null, after_json: after ? JSON.stringify(after) : null,
      changed_keys_json: before && after ? JSON.stringify(Object.keys(after)) : null,
      actor_snapshot_json: JSON.stringify({ discord_name: `d-${actor}` }), reason: `reason ${id}`, context: `ctx ${id}`,
      payload_size_bytes: 10, expires_at: rs === "restorable" ? T0 + 9999 : null,
    });
  }
  ins("audit_restore_runs", { id: "rr1", audit_log_id: "a1", executed_by_user_id: "u_carol", reason: "r1", status: "success", executed_at: T0 + 100 });
  ins("audit_restore_runs", { id: "rr2", audit_log_id: "a-gone", executed_by_user_id: "u_carol", reason: "r2", status: "failed", error_message: "boom", executed_at: T0 + 200 });
  ins("audit_restore_runs", { id: "rr3", audit_log_id: "a2", executed_by_user_id: "u_alice", reason: "r3", status: "success", executed_at: T0 + 150 });

  const nowS = Math.floor(Date.now() / 1000);
  const notif = (id, type, status, o = {}) =>
    ins("notification_outbox", {
      id, type, status, recipient_user_id: o.recipient === undefined ? "u_alice" : o.recipient,
      payload_json: JSON.stringify({ message: `msg ${id}`, ...(o.payload ?? {}) }), event_id: o.event ?? null,
      attempt_count: o.attempts ?? 0, next_attempt_at: o.next ?? null, lease_expires_at: o.lease ?? null,
      last_error: o.error ?? null, dedupe_key: o.dedupe ?? null, created_at: o.at,
    });
  notif("n1", "video_approved", "pending", { at: T0 + 1 });
  notif("n2", "slot_force_released", "processing", { at: T0 + 2, lease: nowS - 100 });
  notif("n3", "x_id_approved", "processing", { at: T0 + 3, lease: nowS + 1000 });
  notif("n4", "discord_webhook", "failed", { at: T0 + 4, recipient: null, error: "http 500", attempts: 3, event: "ev1" });
  notif("n5", "video_pending", "dead_letter", { at: T0 + 5, error: "gone", attempts: 4 });
  notif("n6", "mystery_type", "sent", { at: T0 + 6, dedupe: "dd-1", payload: { needle: "findme" } });
  notif("n7", "event_created", "cancelled", { at: T0 + 7, recipient: "u_missing" });
  notif("n8", "chapter_added", "processing", { at: T0 + 8, lease: null });
  notif("n9", "announcement_x", "pending", { at: T0 + 9, recipient: "u_bob" });
  for (let i = 0; i < 105; i += 1) notif(`nb${i}`, "video_bulk", "sent", { at: T0 + 100 + i });

  sqlite.exec("DELETE FROM video_youtube_metadata"); // the personal seed's rows are not part of this scenario
  const ytMeta = (videoId, o) =>
    ins("video_youtube_metadata", { video_id: videoId, view_count: o.views ?? 0, sync_status: o.status, synced_at: o.synced ?? null, sync_error: o.error ?? null, youtube_privacy_status: o.privacy ?? "public", youtube_availability_status: o.avail ?? "available", duration_seconds: o.dur ?? 60, updated_at: o.updated });
  ytMeta("va1", { status: "synced", synced: nowS - 100, updated: T0 + 1 });
  ytMeta("va2", { status: "failed", error: "quota", synced: nowS - 20 * 86400, updated: T0 + 2, privacy: "private", avail: "unavailable" });
  ytMeta("va3", { status: "pending", synced: null, updated: T0 + 3, privacy: "unlisted" });
  ytMeta("va4", { status: "synced", synced: nowS - 30 * 86400, updated: T0 + 4, views: 99 });
  ins("videos", { id: "vnoyt", title: "No YT", submitted_by_user_id: "u_zed_user", creator_display_name: "n", youtube_video_id: null, visibility_status: "pending", created_at: T0 + 5000 });
  ins("videos", { id: "vemptyyt", title: "Empty YT", submitted_by_user_id: "u_zed_user", creator_display_name: "n", youtube_video_id: "", visibility_status: "private", created_at: T0 + 5001 });

  async function call(path, token, options = {}) {
    const d1 = options.d1 ?? createD1(sqlite);
    const response = await app.request(path, { method: options.method ?? "GET", headers: token ? cookie(token) : {} }, { DB: d1, ...(options.env ?? {}) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : null, stats: d1.stats };
  }
  const get = async (path, options = {}) => {
    const r = await call(`/api/admin-read${path}`, ADMIN, options);
    assert.equal(r.status, 200, path + " " + r.text.slice(0, 200));
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    assert.equal(r.stats.writes, 0, `${path}: GET must not write`);
    assert.ok(r.stats.maxBinds <= 100, `${path}: ${r.stats.maxBinds} binds`);
    assert.ok(r.stats.statements <= 3, `${path}: ${r.stats.statements} D1 statements (ZERO_1102 S2 allows 3 incl. the session lookup)`);
    const wireBytes = Buffer.byteLength(r.text, "utf8");
    assert.ok(wireBytes <= 64 * 1024, `${path}: ${wireBytes} bytes > 64 KiB`);
    return r;
  };

  // ---------------- CURRENT reference loaders ----------------
  async function refAnnouncements(sp) {
    const audienceFilter = sp.audience === "all" || sp.audience === "creators" || sp.audience === "admins" ? sp.audience : "any";
    const statusFilter = sp.status === "published" || sp.status === "draft" ? sp.status : "any";
    const conditions = [
      audienceFilter !== "any" ? eq(S.announcements.target_audience, audienceFilter) : undefined,
      statusFilter === "published" ? eq(S.announcements.is_published, 1) : statusFilter === "draft" ? eq(S.announcements.is_published, 0) : undefined,
    ].filter((c) => c !== undefined);
    const where = conditions.length === 0 ? undefined : conditions.length === 1 ? conditions[0] : and(...conditions);
    const rows = await refDb.select().from(S.announcements).where(where).orderBy(desc(S.announcements.created_at)).limit(50);
    return canon({
      audience: audienceFilter,
      status: statusFilter,
      items: rows.map((r) => pick(r, ["id", "title", "is_published", "publish_at", "expire_at", "updated_at"])),
    });
  }

  async function refRules(status) {
    const statusFilter = status === "published" || status === "draft" || status === "archived" ? status : "any";
    const [rows, currentPublishedRows] = await Promise.all([
      refDb.select().from(S.termsVersions).where(statusFilter === "any" ? undefined : eq(S.termsVersions.status, statusFilter)).orderBy(desc(S.termsVersions.updated_at)).limit(20),
      refDb.select().from(S.termsVersions).where(eq(S.termsVersions.status, "published")).orderBy(desc(S.termsVersions.published_at), desc(S.termsVersions.updated_at)).limit(1),
    ]);
    const currentPublished = currentPublishedRows[0] ?? null;
    let count = 0;
    let lower = false;
    const requiredMajor = await getLatestPublishedMajorTerms(refDb);
    const reacceptRows = requiredMajor
      ? await refDb.select({ id: S.users.id }).from(S.users).where(termsReacceptRequiredCondition(requiredMajor)).orderBy(S.users.id).limit(31)
      : [];
    lower = reacceptRows.length > 30;
    count = Math.min(reacceptRows.length, 30);
    return canon({
      status: statusFilter,
      items: rows.map((r) => pick(r, ["id", "version_label", "status", "severity", "published_at", "updated_at"])),
      currentPublished: currentPublished ? { id: currentPublished.id, version_label: currentPublished.version_label } : null,
      reacceptRequiredCount: count,
      reacceptCountIsLowerBound: lower,
    });
  }

  const AUDIT_OPERATIONS = ["CREATE", "UPDATE", "DELETE", "RESTORE", "STATUS_CHANGE", "MERGE", "SYSTEM"];
  const RESTORE_STATUSES = ["restorable", "restored", "expired", "not_restorable", "blocked", "failed"];
  async function refAudit(sp) {
    // Use the actual CURRENT query helper, not a copy of the old Hono parser.
    const tableFilter = readAuditQueryValue(sp.table);
    const operationFilter = readAuditQueryValue(sp.operation).toUpperCase();
    const actorFilter = readAuditActorFilter(sp.actor, sp.operator);
    const recordFilter = readAuditQueryValue(sp.record);
    const restoreStatusFilter = readAuditQueryValue(sp.restore_status);
    const sinceUnix = readAuditDateBoundary(readAuditQueryValue(sp.since), false);
    const untilUnix = readAuditDateBoundary(readAuditQueryValue(sp.until), true);
    const limit = readAuditLimit(sp.limit);
    const conds = [];
    if (tableFilter) conds.push(eq(S.auditLogs.table_name, tableFilter));
    if (AUDIT_OPERATIONS.includes(operationFilter)) conds.push(eq(S.auditLogs.operation, operationFilter));
    if (actorFilter) conds.push(eq(S.auditLogs.actor_user_id, actorFilter));
    if (recordFilter) conds.push(eq(S.auditLogs.target_id, recordFilter));
    if (RESTORE_STATUSES.includes(restoreStatusFilter)) conds.push(eq(S.auditLogs.restore_status, restoreStatusFilter));
    if (sinceUnix != null) conds.push(gte(S.auditLogs.created_at, sinceUnix));
    if (untilUnix != null) conds.push(lte(S.auditLogs.created_at, untilUnix));
    const rows = await refDb.select().from(S.auditLogs).where(conds.length > 0 ? and(...conds) : undefined).orderBy(desc(S.auditLogs.created_at)).limit(limit);
    const actorIds = Array.from(new Set(rows.map((r) => r.actor_user_id).filter(Boolean)));
    let operators = [];
    if (actorIds.length > 0) {
      operators = await refDb
        .select({ id: S.users.id, name: S.users.name, active_x_user_id: S.users.active_x_user_id, x_name: S.xUsers.x_name })
        .from(S.users)
        .leftJoin(S.xUsers, sql`lower(${S.xUsers.id}) = lower(${S.users.active_x_user_id})`)
        .where(inArray(S.users.id, actorIds));
    }
    const listRows = rows.map(({ before_json, after_json, inverse_patch_json, ...row }) => ({
      ...row,
      payload: { before: before_json == null ? null : [...before_json].length, after: after_json == null ? null : [...after_json].length, inverse: inverse_patch_json == null ? null : [...inverse_patch_json].length },
    }));
    return canon({ limit, truncated: false, rows: listRows, operators });
  }

  async function refAuditDetail(auditId) {
    const row = (await refDb.select().from(S.auditLogs).where(eq(S.auditLogs.id, auditId)).limit(1))[0];
    if (!row) return null;
    const [prevRows, nextRows] = await Promise.all([
      refDb.select({ id: S.auditLogs.id, created_at: S.auditLogs.created_at }).from(S.auditLogs).where(and(eq(S.auditLogs.table_name, row.table_name), eq(S.auditLogs.target_id, row.target_id), or(lt(S.auditLogs.created_at, row.created_at), and(eq(S.auditLogs.created_at, row.created_at), lt(S.auditLogs.id, row.id))))).orderBy(desc(S.auditLogs.created_at), desc(S.auditLogs.id)).limit(1),
      refDb.select({ id: S.auditLogs.id, created_at: S.auditLogs.created_at }).from(S.auditLogs).where(and(eq(S.auditLogs.table_name, row.table_name), eq(S.auditLogs.target_id, row.target_id), or(gt(S.auditLogs.created_at, row.created_at), and(eq(S.auditLogs.created_at, row.created_at), gt(S.auditLogs.id, row.id))))).orderBy(asc(S.auditLogs.created_at), asc(S.auditLogs.id)).limit(1),
    ]);
    return canon({ row, prev: prevRows[0] ?? null, next: nextRows[0] ?? null });
  }

  async function refAuditRestore() {
    const runs = await refDb.select().from(S.auditRestoreRuns).orderBy(desc(S.auditRestoreRuns.executed_at)).limit(50);
    const auditIds = Array.from(new Set(runs.map((r) => r.audit_log_id)));
    const auditMap = new Map();
    if (auditIds.length > 0) {
      for (const row of await refDb.select().from(S.auditLogs).where(inArray(S.auditLogs.id, auditIds))) auditMap.set(row.id, row);
    }
    return canon({
      runs: runs.map((run) => {
        const log = auditMap.get(run.audit_log_id);
        return {
          id: run.id, audit_log_id: run.audit_log_id, status: run.status, executed_at: run.executed_at,
          executed_by_user_id: run.executed_by_user_id, reason: run.reason, error_message: run.error_message ?? null,
          log: log ? { table_name: log.table_name, target_id: log.target_id } : null,
        };
      }),
    });
  }

  async function refNotifications(sp) {
    const scalar = (v) => typeof v === "string" ? v : "";
    const statusOf = (v) => (["pending", "processing", "sent", "failed", "cancelled"].includes(v) ? v : "all");
    const status = statusOf(scalar(sp.status));
    const typeFilter = scalar(sp.type).trim();
    const eventFilter = scalar(sp.event).trim();
    const qRaw = scalar(sp.q).trim().slice(0, 100);
    const qFilter = /[\uD800-\uDBFF]$/.test(qRaw) ? qRaw.slice(0, -1) : qRaw;
    const allowed = ADMIN_NOTIFICATION_CATEGORY_OPTIONS.map((o) => o.key);
    const catFilter = allowed.includes(scalar(sp.cat).trim()) ? scalar(sp.cat).trim() : "all";
    const conditions = [];
    if (status === "failed") conditions.push(inArray(S.notificationOutbox.status, [...TERMINAL_NOTIFICATION_FAILURE_STATUSES]));
    else if (status !== "all") conditions.push(eq(S.notificationOutbox.status, status));
    if (typeFilter) conditions.push(eq(S.notificationOutbox.type, typeFilter));
    if (eventFilter) conditions.push(eq(S.notificationOutbox.event_id, eventFilter));
    if (qFilter) conditions.push(like(S.notificationOutbox.payload_json, `%${qFilter}%`));
    if (catFilter !== "all") conditions.push(drizzleNotificationCategoryCondition(catFilter, S.notificationOutbox.type));
    const where = conditions.length === 0 ? undefined : conditions.length === 1 ? conditions[0] : and(...conditions);
    const now = Math.floor(Date.now() / 1000);
    const list = await refDb.select().from(S.notificationOutbox).where(where).orderBy(desc(S.notificationOutbox.created_at)).limit(100);
    const [operational] = await refDb
      .select({
        pending: sql`SUM(CASE WHEN ${S.notificationOutbox.status} = 'pending' THEN 1 ELSE 0 END)`,
        processing: sql`SUM(CASE WHEN ${S.notificationOutbox.status} = 'processing' THEN 1 ELSE 0 END)`,
        failed: sql`SUM(CASE WHEN ${S.notificationOutbox.status} = 'failed' THEN 1 ELSE 0 END)`,
        deadLetter: sql`SUM(CASE WHEN ${S.notificationOutbox.status} = 'dead_letter' THEN 1 ELSE 0 END)`,
      })
      .from(S.notificationOutbox)
      .where(inArray(S.notificationOutbox.status, ["pending", "processing", "failed", "dead_letter"]));
    const [unhealthy] = await refDb
      .select({ count: sql`COUNT(*)` })
      .from(S.notificationOutbox)
      .where(and(eq(S.notificationOutbox.status, "processing"), or(isNull(S.notificationOutbox.lease_expires_at), lte(S.notificationOutbox.lease_expires_at, now))));
    const recipients = await lookupNotificationRecipients(refDb, list.map((r) => r.recipient_user_id).filter((id) => id != null));
    return canon({
      status,
      category: catFilter,
      truncated: false,
      error: null,
      counts: {
        pending: Number(operational?.pending ?? 0),
        processing: Number(operational?.processing ?? 0),
        failed: Number(operational?.failed ?? 0),
        deadLetter: Number(operational?.deadLetter ?? 0),
        unhealthyLease: Number(unhealthy?.count ?? 0),
      },
      rows: list.map((r) => ({
        ...pick(r, ["id", "type", "status", "payload_json", "event_id", "recipient_user_id", "attempt_count", "next_attempt_at", "created_at", "last_error", "dedupe_key"]),
        recipient: r.recipient_user_id == null ? null : recipients.get(r.recipient_user_id) ?? null,
      })),
    });
  }

  async function refYoutubeSync(sp) {
    const first = (v) => (typeof v === "string" ? v.trim() : "");
    const syncStatus = first(sp.sync_status);
    const privacy = first(sp.privacy);
    const availability = first(sp.availability);
    const visibility = normalizeVideoVisibilityFilter(sp.visibility);
    const failedOnly = first(sp.failed) === "1";
    const staleOnly = first(sp.stale) === "1";
    const missingOnly = first(sp.missing) === "1";
    const now = Math.floor(Date.now() / 1000);
    const STALE = 14 * 24 * 60 * 60;
    const conds = [];
    if (syncStatus === "pending" || syncStatus === "synced" || syncStatus === "failed") conds.push(eq(S.videoYoutubeMetadata.sync_status, syncStatus));
    if (privacy) conds.push(eq(S.videoYoutubeMetadata.youtube_privacy_status, privacy));
    if (availability) conds.push(eq(S.videoYoutubeMetadata.youtube_availability_status, availability));
    const statuses = videoVisibilityStatusesForFilter(visibility);
    if (statuses && statuses.length > 1) conds.push(inArray(S.videos.visibility_status, statuses));
    else if (statuses?.[0]) conds.push(eq(S.videos.visibility_status, statuses[0]));
    if (failedOnly) conds.push(eq(S.videoYoutubeMetadata.sync_status, "failed"));
    if (staleOnly) conds.push(or(sql`${S.videoYoutubeMetadata.synced_at} IS NULL`, lt(S.videoYoutubeMetadata.synced_at, now - STALE)));
    if (missingOnly) conds.push(or(sql`${S.videos.youtube_video_id} IS NULL`, eq(S.videos.youtube_video_id, "")));
    const result = await refDb
      .select({
        video_id: S.videos.id, title: S.videos.title, creator_name: S.videos.creator_display_name, youtube_video_id: S.videos.youtube_video_id,
        visibility_status: S.videos.visibility_status, youtube_privacy_status: S.videoYoutubeMetadata.youtube_privacy_status,
        youtube_availability_status: S.videoYoutubeMetadata.youtube_availability_status, duration_seconds: S.videoYoutubeMetadata.duration_seconds,
        view_count: S.videoYoutubeMetadata.view_count, sync_status: S.videoYoutubeMetadata.sync_status, sync_error: S.videoYoutubeMetadata.sync_error,
        synced_at: S.videoYoutubeMetadata.synced_at, updated_at: S.videoYoutubeMetadata.updated_at,
      })
      .from(S.videos)
      .leftJoin(S.videoYoutubeMetadata, eq(S.videoYoutubeMetadata.video_id, S.videos.id))
      .where(conds.length > 0 ? and(...conds) : undefined)
      .orderBy(desc(sql`COALESCE(${S.videoYoutubeMetadata.updated_at}, ${S.videos.updated_at}, ${S.videos.created_at})`))
      .limit(101);
    return canon({
      filters: { sync_status: syncStatus, privacy, availability, visibility, failed: failedOnly, stale: staleOnly, missing: missingOnly },
      hasMore: result.length > 100,
      truncated: false,
      rows: result.slice(0, 100),
    });
  }

  const { readAdminSystemSettings } = await import("../../../src/lib/admin/adminSystemSettings.ts");
  const { resolveOperationMode } = await import("../../../src/lib/operationMode/resolve.ts");
  async function refCostGuard() {
    let mode = "normal";
    let isMaintenance = false;
    let reason = null;
    let updatedAt = null;
    let exceptionUntil = null;
    let exceptionFeaturesJson = null;
    let disabledFeaturesJson = null;
    const settings = await readAdminSystemSettings(refDb);
    if (settings) {
      mode = resolveOperationMode(settings);
      isMaintenance = mode === "maintenance";
      reason = settings.cost_guard_reason;
      updatedAt = settings.cost_guard_updated_at ?? null;
      exceptionUntil = settings.cost_guard_exception_until ?? null;
      exceptionFeaturesJson = settings.cost_guard_exception_features_json;
      disabledFeaturesJson = settings.disabled_features_json;
    }
    const history = await refDb
      .select()
      .from(S.auditLogs)
      .where(and(eq(S.auditLogs.table_name, "system_settings"), eq(S.auditLogs.operation, "UPDATE")))
      .orderBy(desc(S.auditLogs.created_at))
      .limit(20);
    return canon({
      mode, isMaintenance, reason, updatedAt, exceptionUntil, exceptionFeaturesJson, disabledFeaturesJson, truncated: false,
      history: history.map((h) => pick(h, ["id", "created_at", "actor_user_id", "target_id", "before_json", "after_json"])),
    });
  }

  const { fetchAdminTopSnapshot } = await import("../../../src/lib/admin/adminPendingCounts.ts");

  // Concatenates /audit/:id/payload/:field chunks; null when the column is SQL NULL (404).
  async function readPayload(id, field) {
    let offset = 0;
    let text = "";
    for (;;) {
      const r = await call(`/api/admin-read/audit/${id}/payload/${field}?offset=${offset}`, ADMIN);
      if (r.status === 404) return null;
      assert.equal(r.status, 200);
      assert.ok(Buffer.byteLength(r.text, "utf8") <= 64 * 1024, "chunk response <= 64 KiB UTF-8");
      assert.equal(r.stats.statements, 2);
      assert.equal(r.stats.writes, 0);
      text += r.body.chunk;
      if (r.body.nextOffset == null) return text;
      offset = r.body.nextOffset;
    }
  }

  // ---------------- T03 authz ----------------
  const ENDPOINTS = [
    "/announcements", "/announcements/ann-01", "/rules", "/rules/T2",
    "/audit-settings", "/audit", "/audit/a1", "/audit/restore", "/ops/notifications", "/ops/youtube-sync", "/ops/cost-guard", "/ops/top", "/api-endpoints", "/ops/youtube-quota", "/ops/youtube-playlists", "/ops/workers", "/ops/static-builds", "/ops/health", "/permissions/simulator?event_id=ev1&x_user_id=sx",
  ];

  test("T03 guest (no cookie, expired, unknown token) -> 401, no-store, one D1 statement at most", async () => {
    for (const path of ENDPOINTS) {
      for (const token of [null, "tok-expired", "tok-nope"]) {
        const r = await call(`/api/admin-read${path}`, token);
        assert.equal(r.status, 401, `${path} ${token}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(r.body, { error: "Unauthorized" });
        assert.ok(r.stats.statements <= 1);
      }
    }
  });

  test("T03 non-admin (user, moderator) -> 403 and banned -> 403, before any page query", async () => {
    for (const path of ENDPOINTS) {
      for (const token of ["tok-alice", "tok-mod", "tok-banned"]) {
        const r = await call(`/api/admin-read${path}`, token);
        assert.equal(r.status, 403, `${path} ${token}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.equal(r.stats.statements, 1, "only the session lookup ran");
      }
    }
  });

  test("T03 only GET is routed (writes under /api/admin-read are 404)", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await call("/api/admin-read/announcements", ADMIN, { method });
      assert.equal(r.status, 404, method);
      assert.equal(r.stats.writes, 0);
    }
  });

  test("T03 D1 failure -> 503 {error:unavailable}, no-store, no internals", async () => {
    for (const [path, match] of [
      ["/announcements", /FROM announcements/],
      ["/rules", /terms_versions/],
      ["/audit", /FROM audit_logs/],
      ["/audit/restore", /audit_restore_runs/],
      ["/audit-settings", /system_settings/],
      ["/ops/youtube-sync", /video_youtube_metadata/],
    ]) {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      d1.prepare = (text) => {
        if (match.test(text)) throw new Error("secret-internal tok-carol");
        return prepare(text);
      };
      const r = await call(`/api/admin-read${path}`, ADMIN, { d1 });
      assert.equal(r.status, 503, path);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(r.body, { error: "unavailable" });
      assert.doesNotMatch(r.text, /secret-internal|tok-carol/);
    }
  });

  // ---------------- announcements ----------------
  test("T02 announcements list equals CURRENT for every filter (limit 50, newest created first)", async () => {
    for (const sp of [{}, { audience: "creators" }, { status: "published" }, { status: "draft", audience: "admins" }, { audience: "bogus", status: "bogus" }]) {
      const query = new URLSearchParams(sp).toString();
      const r = await get(`/announcements${query ? `?${query}` : ""}`);
      assert.deepEqual(r.body, await refAnnouncements(sp), JSON.stringify(sp));
    }
    assert.equal((await get("/announcements")).body.items.length, 50);
  });

  test("MIG-0626 settings list filters ignore repeated scalar keys like CURRENT", async () => {
    const queries = [
      "audience=all&audience=creators", "audience=admins&audience=admins",
      "audience=creators&%61udience=admins", "audience=&audience=admins",
      "audience=%20admins%20", "status=published&status=draft",
      "status=published&status=published", "status=draft&%73tatus=draft",
      "status=&status=published", "status=archived&status=published",
      "status=%20published%20", "status=%70ublished",
      "audience=admins&status=published&status=draft",
      "audience=all&audience=creators&status=draft",
      "audience=creators&audience=creators&status=draft&status=draft",
      "unrelated=1&unrelated=2&audience=admins&status=published",
      "audience=admins&status=archived", "status=archived",
    ];
    for (const query of queries) {
      const params = new URLSearchParams(query);
      const scalarOrArray = key => {
        const values = params.getAll(key);
        return values.length === 0 ? undefined : values.length === 1 ? values[0] : values;
      };
      const sp = { audience: scalarOrArray("audience"), status: scalarOrArray("status") };
      const announcements = await get("/announcements?" + query);
      assert.deepEqual(announcements.body, await refAnnouncements(sp), query);
      assert.equal(announcements.stats.statements, 2, query);
      const rules = await get("/rules?" + query);
      assert.deepEqual(rules.body, await refRules(sp.status), query);
      assert.equal(rules.stats.statements, 3, query);
    }
  });

  test("T02 announcement detail equals CURRENT; missing id -> 404", async () => {
    const r = await get("/announcements/ann-07");
    const row = (await refDb.select().from(S.announcements).where(eq(S.announcements.id, "ann-07")).limit(1))[0];
    assert.deepEqual(r.body, { item: canon(pick(row, ["id", "title", "body", "severity", "target_audience", "is_published", "publish_at", "expire_at", "updated_at"])) });
    const missing = await call("/api/admin-read/announcements/nope", ADMIN);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("cache-control"), "private, no-store");
  });

  // ---------------- rules ----------------
  test("T02 rules list equals CURRENT for every status (limit 20, current published, reaccept count)", async () => {
    for (const status of [undefined, "published", "draft", "archived", "bogus"]) {
      const r = await get(`/rules${status ? `?status=${status}` : ""}`);
      assert.deepEqual(r.body, await refRules(status), String(status));
    }
    const base = (await get("/rules")).body;
    assert.equal(base.items.length, 20);
    assert.equal(base.currentPublished.id, "T2");
    assert.equal(base.reacceptRequiredCount, 1, "bob accepted an older major only");
    assert.equal(base.reacceptCountIsLowerBound, false);
  });

  test("T02 rules reaccept count stops at 30 and flags a lower bound (31 stale users)", async () => {
    for (let i = 0; i < 35; i += 1) {
      ins("user", { id: `u_stale${String(i).padStart(2, "0")}`, name: "s", email: `s${i}@example.test`, role: "user", is_tos_accepted: 1, accepted_terms_version_id: "T1", created_at: T0 });
    }
    const r = await get("/rules");
    assert.deepEqual(r.body, await refRules(undefined));
    assert.equal(r.body.reacceptRequiredCount, 30);
    assert.equal(r.body.reacceptCountIsLowerBound, true);
  });

  test("T05 rules: a failing reaccept count is swallowed like CURRENT's try/catch (200, count 0)", async () => {
    const d1 = createD1(sqlite);
    const prepare = d1.prepare;
    d1.prepare = (text) => {
      if (/required_major AS/.test(text) && !/UNION ALL/.test(text)) throw new Error("boom");
      return prepare(text);
    };
    const r = await call("/api/admin-read/rules", ADMIN, { d1 });
    assert.equal(r.status, 200);
    assert.equal(r.body.reacceptRequiredCount, 0);
    assert.equal(r.body.reacceptCountIsLowerBound, false);
    assert.ok(r.body.items.length > 0);
  });

  test("T05 rules: malformed count receipts preserve CURRENT fallback without coercion", async () => {
    let getters = 0, conversions = 0;
    const accessor = Object.defineProperty({}, "n", {
      get() { getters++; return 31; },
    });
    const conversion = { valueOf() { conversions++; return 31; } };
    const cases = [
      ...[0, 1, 29, 30, 31].map(n => ({ receipt: { n }, count: Math.min(n, 30), lower: n === 31 })),
      { receipt: Object.assign(Object.create(null), { n: 31 }), count: 30, lower: true },
      ...[null, {}, Object.create({ n: 31 }), accessor, { n: conversion },
        { n: null }, { n: "31" }, { n: "bad" }, { n: true }, { n: -1 },
        { n: 0.5 }, { n: 32 }, { n: NaN }, { n: Infinity },
        Object.assign([], { n: 31 })].map(receipt => ({ receipt, count: 0, lower: false })),
    ];
    const baseline = (await get("/rules")).body;
    for (const { receipt, count, lower } of cases) {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      d1.prepare = (text) => {
        const statement = prepare(text);
        if (!/required_major AS/.test(text)) return statement;
        const bind = statement.bind;
        statement.bind = (...params) => {
          const bound = bind(...params);
          const first = bound.first;
          bound.first = async () => {
            await first();
            return receipt;
          };
          return bound;
        };
        return statement;
      };
      const r = await call("/api/admin-read/rules", ADMIN, { d1 });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(r.body, { ...baseline, reacceptRequiredCount: count, reacceptCountIsLowerBound: lower });
      assert.equal(r.stats.statements, 3);
      assert.equal(r.stats.writes, 0);
      assert.equal(r.stats.batches, 0);
    }
    assert.equal(getters, 0);
    assert.equal(conversions, 0);
  });

  test("T02 rule detail equals CURRENT; missing -> 404", async () => {
    const r = await get("/rules/T2");
    const row = (await refDb.select().from(S.termsVersions).where(eq(S.termsVersions.id, "T2")).limit(1))[0];
    assert.deepEqual(r.body, { item: canon(pick(row, ["id", "version_label", "body_markdown", "severity", "status"])) });
    assert.equal((await call("/api/admin-read/rules/nope", ADMIN)).status, 404);
  });

  // ---------------- audit settings ----------------
  test("T02 audit settings: defaults without a row, stored values with one (CURRENT getAuditLogSettings)", async () => {
    sqlite.exec("DELETE FROM system_settings WHERE id = 'default'");
    const noRow = (await get("/audit-settings")).body;
    assert.deepEqual(noRow, { settings: canon(await getAuditLogSettings(refDb)) });
    assert.deepEqual(noRow.settings, { normal_retention_days: 30, restorable_retention_days: 180, long_audit_retention_days: 365, max_payload_bytes: 120000, compact_after_days: 30 });
    ins("system_settings", { id: "default", audit_normal_retention_days: 11, audit_restorable_retention_days: 222, audit_long_retention_days: 333, audit_max_payload_bytes: 44444, audit_compact_after_days: 5 });
    const r = await get("/audit-settings");
    assert.deepEqual(r.body, { settings: canon(await getAuditLogSettings(refDb)) });
    assert.equal(r.body.settings.audit_max_payload_bytes, undefined);
    assert.equal(r.body.settings.max_payload_bytes, 44444);
  });

  // ---------------- audit ----------------
  test("T02 audit list equals CURRENT for every filter (JST day boundaries, legacy operator, limit clamp, actors)", async () => {
    for (const sp of [
      {}, { table: "videos" }, { operation: "update" }, { operation: "BOGUS" }, { actor: "u_carol" }, { operator: "u_alice" },
      { record: "v1" }, { restore_status: "restorable" }, { restore_status: "bogus" }, { limit: "3" }, { limit: "9999" }, { limit: "-4" },
      { since: "2023-11-15", until: "2023-11-15" }, { since: "2023-11-14", until: "2023-11-14" }, { since: "bogus" },
      { table: "videos", operation: "UPDATE", actor: "u_alice" },
    ]) {
      const query = new URLSearchParams(sp).toString();
      const r = await get(`/audit${query ? `?${query}` : ""}`);
      assert.deepEqual(r.body, await refAudit(sp), JSON.stringify(sp));
    }
    const base = (await get("/audit")).body;
    assert.equal(base.rows[0].id, "a8", "newest first");
    assert.ok(base.operators.some((o) => o.id === "u_alice"));
  });

  test("MIG-0626 U01 audit list scalar filters and calendar bounds match the actual CURRENT helper", async () => {
    const cases = [
      "limit=0.1", "limit=0.999", "limit=1.9", "limit=1e-2", "limit=100.1",
      "limit=2&limit=3", "limit=2&%6cimit=3", "limit=0", "limit=Infinity",
      "table=videos&table=events", "table=videos&table=videos",
      "operation=UPDATE&operation=DELETE", "record=v1&record=v2",
      "restore_status=restorable&restore_status=restored",
      "actor=u_carol&actor=u_alice", "actor=u_carol&%61ctor=u_alice&operator=u_alice",
      "actor=u_carol&actor=u_alice&operator=u_carol&operator=u_alice",
      "actor=&operator=u_alice", "actor=%20&operator=u_alice",
      "actor=u_carol&operator=u_alice", "operator=u_carol&operator=u_alice",
      "since=2024-02-30", "until=2023-02-29", "since=2023-04-31",
      "since=2024-02-29", "until=2023-11-15", "since=2023-11-14&since=2023-11-15",
      "until=2023-11-14&%75ntil=2023-11-15", "since=1900-02-29", "since=2000-02-29",
      "table=%20videos%20&operation=update&actor=u_alice&limit=0.1",
      "table=videos&actor=u_carol&actor=u_alice&operator=u_alice&limit=3",
    ];
    const keys = ["table", "operation", "actor", "operator", "record", "restore_status", "since", "until", "limit"];
    for (const query of cases) {
      const params = new URLSearchParams(query);
      const sp = Object.fromEntries(keys.map(key => {
        const values = params.getAll(key);
        return [key, values.length === 0 ? undefined : values.length === 1 ? values[0] : values];
      }));
      const r = await get("/audit?" + query);
      assert.equal(r.status, 200, query);
      assert.equal(r.headers.get("cache-control"), "private, no-store", query);
      assert.deepEqual(r.body, await refAudit(sp), query);
    }
  });

  test("T05 audit list shows rows exactly as stored (no extra columns, redacted payloads stay redacted)", async () => {
    ins("audit_logs", { id: "a-red", table_name: "user", target_id: "u1", operation: "UPDATE", actor_user_id: "u_carol", created_at: T0 + 999, before_json: JSON.stringify({ email: "[REDACTED]" }), after_json: JSON.stringify({ email: "[REDACTED]" }) });
    const r = await get("/audit?record=u1");
    assert.deepEqual(r.body, await refAudit({ record: "u1" }));
    assert.deepEqual(Object.keys(r.body.rows[0]).sort(), Object.keys((await refAudit({ record: "u1" })).rows[0]).sort());
    assert.equal(r.body.rows[0].after_json, undefined, "list rows never carry payload bodies");
    assert.equal(r.body.rows[0].payload.after, JSON.stringify({ email: "[REDACTED]" }).length);
    assert.match(await readPayload("a-red", "after"), /REDACTED/, "redacted body stays reachable via the chunk endpoint");
  });

  test("MIG-0626 staged audit list diff admission preserves CURRENT summaries and masks unavailable bodies", async () => {
    const { buildStagedAuditListDiffSql, summarizeStagedAuditListDiff,
      STAGED_DIFF_ROW_WEIGHT_LIMIT, STAGED_DIFF_TOTAL_WEIGHT_LIMIT } =
      await import("../src/routes/adminRead/audit.ts");
    const db = createSqlite();
    try {
      const put = db.prepare("INSERT INTO audit_logs (id,table_name,target_id,operation,actor_user_id,created_at,before_json,after_json,changed_keys_json) VALUES (?, 'videos', ?, ?, 'u_carol', ?, ?, ?, ?)");
      const query = db.prepare(buildStagedAuditListDiffSql(" WHERE target_id = ?"));
      // Expected keys are independently fixed CURRENT outcomes. Wrong stored
      // metadata must never determine the admitted summary.
      const fixtures = [
        [null, null, []],
        [null, "", []],
        ["{}", '{"a":null}', ["a"]],
        ['{"a":1}', '{"a":1}', []],
        ['{"a":1}', '{"a":2}', ["a"]],
        ['{"a":1}', '{"a":x}', []],
        ["[1]", "[2]", ["value"]],
        ["1", "1.0", []],
        ['{"a":9007199254740992}', '{"a":9007199254740993}', []],
        ['{"a":1,"a":2}', '{"a":2}', []],
        ['{"a":{"x":1,"y":2}}', '{"a":{"y":2,"x":1}}', ["a"]],
        ['{"__proto__":0}', '{"__proto__":1}', ["__proto__"]],
        ["{}", '{"z":1,"a":2,"b":3,"c":4,"d":5,"e":6,"f":7,"😀":8}', ["a","b","c","d","e","f","z","😀"]],
        ["{}", '{"a":"日本😀\\u0000"}', ["a"]],
        ['{"a":1}', "a\u0000b", null],
        [Buffer.from([1,2]), null, null],
        ["x".repeat(20000), null, null],
        ["{}", "{}", null, "CREATE"],
      ];
      for (const [i, [before, after, , op = "UPDATE"]] of fixtures.entries()) {
        put.run("f"+i, "fixture", op, T0+i, before, after, '["wrong"]');
      }
      const reference = db.prepare("SELECT id, operation, changed_keys_json, length(before_json) AS before_len, length(after_json) AS after_len FROM audit_logs WHERE target_id = ? ORDER BY created_at DESC LIMIT ?");
      for (const limit of [1,5,18,100]) {
        const rows = query.all("fixture",limit);
        assert.deepEqual(canon(rows.map(({id,operation,changed_keys_json,before_len,after_len})=>
          ({id,operation,changed_keys_json,before_len,after_len}))), canon(reference.all("fixture",limit)));
        for (const row of rows) {
          const [before,after,keys] = fixtures[Number(row.id.slice(1))];
          assert.equal(row.diff_admitted,keys===null?0:1);
          if (keys===null) {
            assert.deepEqual([row.diff_before,row.diff_after],[null,null]);
            assert.deepEqual(summarizeStagedAuditListDiff(row),{status:"unavailable"});
          } else {
            assert.deepEqual([row.diff_before,row.diff_after],[before,after]);
            assert.deepEqual(summarizeStagedAuditListDiff(row),
              {status:"known",count:keys.length,keys:keys.slice(0,6)});
          }
        }
      }
      // Exercise cumulative transfer admission, including escape expansion,
      // astral UTF-8, a first row above the per-row cap and 100 selected rows.
      for (const size of [0,1,100,700,1000,1500,2600,2700,10000]) {
        for (const count of [0,1,2,5,20,100]) {
          for (const glyph of ["a","日","😀","\u0001"]) {
            db.exec("DELETE FROM audit_logs WHERE target_id='budget'");
            const value=JSON.stringify({v:glyph.repeat(size)});
            for(let i=0;i<count;i++)put.run("b"+i,"budget","UPDATE",T0+i,null,value,null);
            const rows=query.all("budget",100);
            assert.equal(rows.length,count);
            assert.deepEqual(rows.map(row=>row.id),Array.from({length:count},(_,i)=>"b"+(count-i-1)));
            const weight=128+6*Buffer.byteLength(value,"utf8");
            let cumulative=0, returned=0;
            for (const row of rows) {
              if(weight<=STAGED_DIFF_ROW_WEIGHT_LIMIT)cumulative+=weight;
              const admitted=weight<=STAGED_DIFF_ROW_WEIGHT_LIMIT && cumulative<=STAGED_DIFF_TOTAL_WEIGHT_LIMIT;
              assert.equal(row.diff_admitted,admitted?1:0);
              assert.equal(row.diff_before,null);
              if(admitted){
                returned+=weight;
                assert.equal(row.diff_after,value);
                assert.deepEqual(summarizeStagedAuditListDiff(row),{status:"known",count:1,keys:["v"]});
              }else{
                assert.equal(row.diff_after,null);
                assert.deepEqual(summarizeStagedAuditListDiff(row),{status:"unavailable"});
              }
            }
            assert.ok(returned<=STAGED_DIFF_TOTAL_WEIGHT_LIMIT);
          }
        }
      }
      for (const invalid of [
        {diff_admitted:0,diff_before:"{}",diff_after:"{}"},
        {diff_admitted:1,diff_before:undefined,diff_after:null},
        {diff_admitted:1,diff_before:"x\u0000y",diff_after:null},
        {diff_admitted:1,diff_before:"x".repeat(3000),diff_after:null},
        {diff_admitted:"1",diff_before:null,diff_after:null},
      ]) assert.deepEqual(summarizeStagedAuditListDiff(invalid),{status:"unavailable"});
      assert.equal(db.prepare("PRAGMA quick_check").get().quick_check,"ok");
    } finally {
      db.close();
    }
  });


  test("MIG-0626 staged audit metadata receipt keeps an oversized first row addressable before transfer", async () => {
    const {
      buildStagedAuditListMetadataSql,
      decodeStagedAuditMetadataIds,
      decodeStagedAuditSnapshotReceipt,
      isStagedAuditMetadataNumericReceiptSafe,
      STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT,
      STAGED_AUDIT_METADATA_TOTAL_WEIGHT_LIMIT,
      STAGED_AUDIT_METADATA_HEADER_WEIGHT,
    } = await import("../src/routes/adminRead/audit.ts");
    const db = createSqlite();
    try {
      const put = db.prepare(
        "INSERT INTO audit_logs (id,table_name,target_id,operation,actor_user_id,created_at," +
        "before_json,after_json,inverse_patch_json,changed_keys_json,actor_snapshot_json,reason,context," +
        "restore_unavailable_reason_code,restore_unavailable_message) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      );
      const rawQuery = db.prepare(buildStagedAuditListMetadataSql(" WHERE target_id = ?"));
      // Existing valid-row assertions operate on the strictly decoded IDs.
      // Keep raw receipts for transfer accounting and malformed-byte controls.
      const query = { all: (...args) => rawQuery.all(...args).map(row => {
        if (row.kind !== 1) return row;
        const ids = decodeStagedAuditMetadataIds(row);
        assert.ok(ids, "existing valid fixture must have an exact ID receipt");
        return { ...row, ...ids };
      }) };
      const add = (id, target, at, fields = {}) => put.run(
        id, "videos", target, "UPDATE", "u_carol", at,
        fields.before ?? "{}", fields.after ?? "{}", fields.inverse ?? "{}",
        fields.changed ?? null, fields.actor ?? null, fields.reason ?? null,
        fields.context ?? null, fields.reasonCode ?? null, fields.unavailable ?? null,
      );

      const huge = "x".repeat(60000);
      add("wide-first", "wide", T0 + 10, {
        before: "{}", after: "{}",
        changed: JSON.stringify(["wide"]),
        actor: JSON.stringify({ discord_name: huge }),
        reason: huge, context: huge, unavailable: huge,
      });
      const wideRows = query.all("wide", 10);
      const wideHeader = wideRows[0];
      const wide = wideRows.find(row => row.kind === 1);
      assert.equal(wideHeader.kind, 0);
      assert.equal(wideHeader.selected_count, 1);
      assert.equal(wideHeader.first_identity_unavailable, 0);
      assert.equal(wideHeader.truncated, 0);
      assert.ok(wide);
      assert.equal(wide.id, "wide-first", "oversized first row keeps its stable audit ID");
      assert.equal(wide.actor_user_id, "u_carol", "immutable actor ID remains available");
      assert.equal(wide.target_id, "wide");
      assert.equal(wide.details_unavailable, 1);
      for (const field of [
        "changed_keys_json", "reason", "context",
        "restore_unavailable_reason_code", "restore_unavailable_message",
      ]) assert.equal(wide[field], null, field + " must be masked in SQL before D1 returns it");
      assert.equal(wide.metadata_weight, STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT + 1,
        "raw-size overflow uses the early rejection sentinel, not an escaped oversized string");
      assert.ok(wideHeader.transfer_weight_total <= STAGED_AUDIT_METADATA_TOTAL_WEIGHT_LIMIT);
      assert.deepEqual([wide.before_len, wide.after_len, wide.inverse_len], [2, 2, 2]);

      add("ordinary", "ordinary", T0 + 20, {
        changed: '["title"]',
        actor: JSON.stringify({ discord_name: "immutable actor" }),
        reason: "approved", context: "context",
      });
      const ordinaryRows = query.all("ordinary", 10);
      const ordinary = ordinaryRows.find(row => row.kind === 1);
      assert.equal(ordinary.details_unavailable, 0);
      assert.equal(ordinary.reason, "approved");
      assert.equal(ordinary.context, "context");
      assert.equal(ordinary.actor_snapshot_storage, "text");
      assert.equal(ordinary.actor_snapshot_byte_length,
        Buffer.byteLength(JSON.stringify({ discord_name: "immutable actor" }), "utf8"));
      assert.deepEqual(decodeStagedAuditSnapshotReceipt(ordinary), {
        status: "deferred", storage: "text",
        byteLength: Buffer.byteLength(JSON.stringify({ discord_name: "immutable actor" }), "utf8"),
      });
      assert.equal(ordinary.changed_keys_json, '["title"]');

      // SQLite accepts invalid UTF-8 TEXT independently of JSON/JS decoding.
      // The raw projection must carry the exact ASCII hex, not replacement text.
      db.exec("INSERT INTO audit_logs (id,table_name,target_id,operation,actor_user_id,created_at) " +
        "VALUES (CAST(X'80' AS TEXT),'videos','bad-id-bytes','UPDATE','u_carol',1700000000)," +
        "('bad-actor','videos','bad-actor-bytes','UPDATE',CAST(X'80' AS TEXT),1700000000)," +
        "(CAST(X'EFBBBFE697A5F09F9880' AS TEXT),'videos','valid-id-bytes','UPDATE',CAST(X'EFBFBD' AS TEXT),1700000000)");
      const rawDetails = target => {
        const rows = rawQuery.all(target, 10);
        assert.equal(rows[0].selected_count, 1);
        assert.equal(rows[0].truncated, 0);
        assert.ok(Buffer.byteLength(JSON.stringify(rows), "utf8") <= rows[0].transfer_weight_total);
        const detail = rows.find(row => row.kind === 1);
        assert.ok(detail);
        assert.equal(Object.hasOwn(detail, "id"), false);
        assert.equal(Object.hasOwn(detail, "actor_user_id"), false);
        return detail;
      };
      const badId = rawDetails("bad-id-bytes");
      assert.equal(badId.id_hex, "80");
      assert.equal(decodeStagedAuditMetadataIds(badId), null);
      const badActor = rawDetails("bad-actor-bytes");
      assert.equal(badActor.actor_user_id_hex, "80");
      assert.equal(decodeStagedAuditMetadataIds(badActor), null);
      const validIds = rawDetails("valid-id-bytes");
      assert.deepEqual(decodeStagedAuditMetadataIds(validIds),
        { id: "\ufeff日😀", actor_user_id: "\ufffd" });
      assert.equal(validIds.actor_user_id_hex, "EFBFBD", "real U+FFFD is not invalid UTF-8");
      assert.equal(decodeStagedAuditMetadataIds({kind:1,id_hex:"",actor_user_id_hex:""}),
        null, "empty legacy identities remain raw bytes but are not addressable for deferred recovery");
      for (const invalid of [null, {}, [], {kind:0,id_hex:"61",actor_user_id_hex:"62"},
        {kind:1,id_hex:"61",actor_user_id_hex:null},
        {kind:1,id_hex:"00",actor_user_id_hex:"62"},
        {kind:1,id_hex:"61",actor_user_id_hex:"EDA080"},
        {kind:1,id_hex:"GG",actor_user_id_hex:"62"}]) {
        assert.equal(decodeStagedAuditMetadataIds(invalid), null);
      }

      // No oversized identity or trap-backed value reaches the hex decoder.
      const exact = {kind:1,id_hex:"61".repeat(510),actor_user_id_hex:"62"};
      assert.deepEqual(decodeStagedAuditMetadataIds(exact), {id:"a".repeat(510),actor_user_id:"b"});
      assert.equal(decodeStagedAuditMetadataIds({...exact,id_hex:"61".repeat(511)}), null);
      assert.deepEqual(decodeStagedAuditMetadataIds({...exact,id_hex:"61".repeat(507),actor_user_id_hex:"F09F9880"}),
        {id:"a".repeat(507),actor_user_id:"😀"});
      assert.equal(decodeStagedAuditMetadataIds({...exact,id_hex:"61".repeat(508),actor_user_id_hex:"F09F9880"}), null);
      let identityGetterCalls = 0;
      for (const key of ["kind","id_hex","actor_user_id_hex"]) {
        const accessor = {...exact};
        Object.defineProperty(accessor,key,{get(){identityGetterCalls++; return exact[key];}});
        assert.equal(decodeStagedAuditMetadataIds(accessor), null);
      }
      assert.equal(identityGetterCalls,0);
      assert.equal(decodeStagedAuditMetadataIds(Object.create(exact)), null);
      assert.equal(decodeStagedAuditMetadataIds(new Proxy(exact,{
        getOwnPropertyDescriptor(){throw Error("PRIVATE_DESCRIPTOR");},
      })), null);
      const revokedIdentity = Proxy.revocable(exact,{});
      revokedIdentity.revoke();
      assert.equal(decodeStagedAuditMetadataIds(revokedIdentity.proxy), null);

      // D1's JavaScript Number receipt must be exact for every returned INTEGER.
      // Audit rows are immutable in this fixture; insert exact SQL integer literals
      // rather than UPDATE-ing an existing audit row after creation.
      const addNumeric = (id, createdAt, payloadSize, expiresAt, target = id) => db.exec(
        `INSERT INTO audit_logs (
          id,table_name,target_id,operation,actor_user_id,created_at,
          payload_size_bytes,expires_at,before_json,after_json,inverse_patch_json,
          changed_keys_json,actor_snapshot_json,reason,context,
          restore_unavailable_reason_code,restore_unavailable_message
        ) VALUES (
          '${id}','videos','${target}','UPDATE','u_carol',${createdAt},${payloadSize},${expiresAt},
          '{}','{}','{}',NULL,NULL,'numeric receipt',NULL,NULL,NULL
        )`,
      );
      for (const [id, literal, expected] of [
        ["safe-numeric", "9007199254740991", Number.MAX_SAFE_INTEGER],
        ["safe-negative-numeric", "-9007199254740991", Number.MIN_SAFE_INTEGER],
      ]) {
        // Representability only; negative size/date semantics are not a public DTO decision.
        addNumeric(id, literal, literal, literal);
        const rows = query.all(id, 10);
        const safeNumeric = rows.find(row => row.kind === 1);
        assert.ok(safeNumeric, id + " remains admissible");
        assert.equal(safeNumeric.created_at, expected);
        assert.equal(safeNumeric.payload_size_bytes, expected);
        assert.equal(safeNumeric.expires_at, expected);
        assert.equal(isStagedAuditMetadataNumericReceiptSafe(safeNumeric), true);
      }
      assert.equal(ordinary.expires_at, null);
      assert.equal(isStagedAuditMetadataNumericReceiptSafe(ordinary), true);
      const unsafeNumericLiterals = [
        ["pos53", "9007199254740992"], ["posadj", "9007199254740993"],
        ["neg53", "-9007199254740992"], ["negadj", "-9007199254740993"],
        ["int64max", "9223372036854775807"], ["int64min", "-9223372036854775808"],
        ["real", "1.5"],
      ];
      for (const field of ["created_at", "payload_size_bytes", "expires_at"]) {
        for (const [name, literal] of unsafeNumericLiterals) {
          const id = "unsafe-" + field + "-" + name;
          addNumeric(id, field === "created_at" ? literal : String(T0 + 26),
            field === "payload_size_bytes" ? literal : "0",
            field === "expires_at" ? literal : "NULL");
          const rows = query.all(id, 10);
          assert.equal(rows[0].selected_count, 1, id + " fixture is selected");
          assert.equal(rows[0].identity_cutoff, 1);
          assert.equal(rows[0].first_identity_unavailable, 1);
          assert.equal(rows[0].truncated, 1);
          assert.equal(rows.filter(row => row.kind === 1).length, 0, id + " returns no rounded detail row");
        }
      }
      // A later unsafe row must stop the prefix, not hide the first safe row or skip ahead.
      const numericPrefixTarget = "numeric-prefix";
      addNumeric("numeric-prefix-safe", String(T0 + 100), "0", "NULL", numericPrefixTarget);
      addNumeric("numeric-prefix-unsafe", String(T0 + 99), "9007199254740993", "NULL", numericPrefixTarget);
      addNumeric("numeric-prefix-older", String(T0 + 98), "0", "NULL", numericPrefixTarget);
      const numericPrefixRows = query.all(numericPrefixTarget, 10);
      assert.equal(numericPrefixRows[0].selected_count, 3);
      assert.equal(numericPrefixRows[0].identity_cutoff, 2);
      assert.equal(numericPrefixRows[0].first_identity_unavailable, 0);
      assert.equal(numericPrefixRows[0].truncated, 1);
      assert.deepEqual(numericPrefixRows.filter(row => row.kind === 1).map(row => row.id), ["numeric-prefix-safe"]);

      // Synthetic provider-decoded receipts: no silent coercion of missing/invalid numbers.
      const decodedBase = { created_at: 0, payload_size_bytes: 0, expires_at: null };
      assert.equal(isStagedAuditMetadataNumericReceiptSafe(decodedBase), true);
      for (const field of Object.keys(decodedBase)) {
        for (const value of [
          Number.MIN_SAFE_INTEGER, -1, 0, 1, Number.MAX_SAFE_INTEGER,
          Number.MIN_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER + 1, 1.5, -1.5,
          NaN, Infinity, -Infinity, "1", 1n, undefined, null, {}, [],
        ]) {
          assert.equal(isStagedAuditMetadataNumericReceiptSafe({ ...decodedBase, [field]: value }),
            Number.isSafeInteger(value) || (field === "expires_at" && value === null), field);
        }
      }
      for (const invalid of [null, undefined, [], 1, "x", {}, true]) {
        assert.equal(isStagedAuditMetadataNumericReceiptSafe(invalid), false);
      }

      // Raw size fits but JSON escaping does not: the second-stage quoted
      // weight still denies the verbose fields without dropping the identity.
      const controlHeavy = String.fromCharCode(1).repeat(1500);
      add("escaped-overflow", "escaped-overflow", T0 + 21, { reason: controlHeavy });
      const escaped = query.all("escaped-overflow", 10).find(row => row.kind === 1);
      assert.equal(escaped.id, "escaped-overflow");
      assert.equal(escaped.details_unavailable, 1);
      assert.equal(escaped.reason, null);
      assert.ok(escaped.metadata_weight > STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT + 1,
        "JSON-escaped size, not just raw length, governs admission");

      // The aggregate raw lower bound must reject even when every individual
      // column would fit. Neither field is admitted or quoted for sizing.
      add("raw-aggregate-overflow", "raw-aggregate-overflow", T0 + 22, {
        reason: "r".repeat(4300), context: "c".repeat(4300),
      });
      const rawAggregate = query.all("raw-aggregate-overflow", 10).find(row => row.kind === 1);
      assert.equal(rawAggregate.id, "raw-aggregate-overflow");
      assert.equal(rawAggregate.details_unavailable, 1);
      assert.equal(rawAggregate.metadata_weight, STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT + 1);
      assert.equal(rawAggregate.reason, null);
      assert.equal(rawAggregate.context, null);

      // Each row fits the per-row ceiling, but the cumulative metadata budget
      // admits only a newest-first prefix. The identity receipt remains for
      // every selected row, so the unavailable suffix is never a false empty.
      for (let i = 0; i < 6; i++) add("aggregate-" + i, "aggregate", T0 + 100 + i, {
        changed: JSON.stringify(["k".repeat(900)]),
        actor: JSON.stringify({ name: "a".repeat(900) }),
        reason: "r".repeat(900),
        context: "c".repeat(900),
      });
      const aggregateRows = query.all("aggregate", 10);
      const aggregateHeader = aggregateRows[0];
      const aggregate = aggregateRows.filter(row => row.kind === 1);
      assert.equal(aggregate.length, 6);
      assert.deepEqual(aggregate.map(row => row.id), [
        "aggregate-5", "aggregate-4", "aggregate-3",
        "aggregate-2", "aggregate-1", "aggregate-0",
      ]);
      const unavailableAt = aggregate.findIndex(row => row.details_unavailable === 1);
      assert.ok(unavailableAt > 0 && unavailableAt < aggregate.length);
      assert.ok(aggregate.slice(0, unavailableAt).every(row => row.details_unavailable === 0));
      assert.ok(aggregate.slice(unavailableAt).every(row => row.details_unavailable === 1));
      assert.ok(aggregateHeader.transfer_weight_total <= STAGED_AUDIT_METADATA_TOTAL_WEIGHT_LIMIT);
      assert.ok(aggregateHeader.metadata_weight_total <= STAGED_AUDIT_METADATA_TOTAL_WEIGHT_LIMIT);

      add("bad-metadata", "bad-metadata", T0 + 30, {
        changed: '["ok"]', actor: JSON.stringify({ name: "ok" }),
        reason: Buffer.from([0x80, 0x81]),
        context: "nul" + String.fromCharCode(0) + "tail",
      });
      const badRows = query.all("bad-metadata", 10);
      const bad = badRows.find(row => row.kind === 1);
      assert.ok(bad);
      assert.equal(bad.id, "bad-metadata");
      assert.equal(bad.details_unavailable, 1);
      assert.equal(bad.reason, null, "BLOB metadata is not transferred");
      assert.equal(bad.context, null, "NUL metadata is not transferred");

      add("bad-identity", "t".repeat(5000), T0 + 40, { reason: "small" });
      const badIdentity = query.all("t".repeat(5000), 10);
      assert.equal(badIdentity[0].selected_count, 1);
      assert.equal(badIdentity[0].first_identity_unavailable, 1);
      assert.equal(badIdentity[0].truncated, 1);
      assert.equal(badIdentity.filter(row => row.kind === 1).length, 0,
        "an unaddressable first identity is an explicit failure receipt, never an empty success");
      // The raw bytes of this identity fit 4 KiB, but control-character
      // escaping expands beyond it. It must use the same rejected-identity
      // sentinel as the original query, so the earlier normal row's
      // otherwise admissible metadata is not masked by the later cutoff.
      const prefixTarget = "prefix-escaped-identity";
      add("prefix-ordinary", prefixTarget, T0 + 51, { reason: "retain this metadata" });
      add(String.fromCharCode(1).repeat(2500), prefixTarget, T0 + 50, { reason: "later" });
      const prefixRows = query.all(prefixTarget, 10);
      const prefixHeader = prefixRows[0];
      assert.equal(prefixHeader.selected_count, 2);
      assert.equal(prefixHeader.identity_cutoff, 2);
      assert.equal(prefixHeader.first_identity_unavailable, 0);
      assert.equal(prefixHeader.truncated, 1);
      assert.deepEqual(prefixRows.filter(row => row.kind === 1).map(row => ({
        id: row.id, reason: row.reason, details_unavailable: row.details_unavailable,
      })), [{ id: "prefix-ordinary", reason: "retain this metadata", details_unavailable: 0 }]);
      // Several individually rejected identities after the cutoff must not
      // reserve bytes for rows that can never enter the returned prefix.
      const rejectedTailTarget = "prefix-rejected-tail";
      add("retained-prefix", rejectedTailTarget, T0 + 70, {
        actor: JSON.stringify({ name: "immutable actor" }), reason: "keep prefix",
      });
      for (let i = 0; i < 4; i++) {
        add(String.fromCharCode(1).repeat(2500) + i, rejectedTailTarget, T0 + 69 - i, {
          reason: "outside returned prefix",
        });
      }
      const rejectedTailRows = query.all(rejectedTailTarget, 10);
      const rejectedTailHeader = rejectedTailRows[0];
      const retained = rejectedTailRows.filter(row => row.kind === 1);
      assert.equal(rejectedTailHeader.selected_count, 5);
      assert.equal(rejectedTailHeader.identity_cutoff, 2);
      assert.equal(rejectedTailHeader.truncated, 1);
      assert.equal(rejectedTailHeader.first_identity_unavailable, 0);
      assert.deepEqual(retained.map(row => ({
        id: row.id, reason: row.reason, snapshot: decodeStagedAuditSnapshotReceipt(row),
        unavailable: row.details_unavailable,
      })), [{
        id: "retained-prefix", reason: "keep prefix",
        snapshot: {
          status: "deferred", storage: "text",
          byteLength: Buffer.byteLength(JSON.stringify({ name: "immutable actor" }), "utf8"),
        },
        unavailable: 0,
      }]);
      assert.equal(rejectedTailHeader.identity_weight_total, retained[0].identity_weight);
      assert.equal(rejectedTailHeader.transfer_weight_total,
        STAGED_AUDIT_METADATA_HEADER_WEIGHT + retained[0].identity_weight + retained[0].metadata_weight);
      assert.ok(rejectedTailHeader.transfer_weight_total <= STAGED_AUDIT_METADATA_TOTAL_WEIGHT_LIMIT);
      assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");

      // The receipt must cover the entire local JSON record array, including
      // repeated object keys, masked null fields, numeric scalars, and header.
      const serializedBytes = rows => new TextEncoder().encode(JSON.stringify(rows)).length;
      for (const count of [0, 1, 25, 50, 75, 100]) {
        for (const wide of [false, true]) {
          const target = "complete-envelope-" + count + "-" + wide;
          for (let i = 0; i < count; i++) add(target + "-" + i, target, T0 + 200 + i, {
            reason: wide ? "日".repeat(20000) : "short",
          });
          const rows = rawQuery.all(target, 100);
          const header = rows[0];
          const returned = rows.filter(row => row.kind === 1);
          assert.ok(returned.every(row => decodeStagedAuditMetadataIds(row) !== null));
          assert.equal(header.selected_count, count);
          assert.deepEqual(returned.map(row => row.seq), returned.map((_, i) => i + 1));
          assert.equal(header.truncated, Number(returned.length < count));
          assert.equal(header.transfer_weight_total, STAGED_AUDIT_METADATA_HEADER_WEIGHT +
            header.identity_weight_total + header.metadata_weight_total);
          assert.ok(serializedBytes(rows) <= header.transfer_weight_total);
          assert.ok(header.transfer_weight_total <= STAGED_AUDIT_METADATA_TOTAL_WEIGHT_LIMIT);
          if (count > 0) assert.ok(returned.length > 0);
          if (wide) assert.ok(returned.every(row => row.details_unavailable === 1 && row.reason === null));
        }
      }

      // Instrument the JSON construction boundary itself in this isolated
      // SQLite world. If a raw overflow reaches json_quote, fail the test.
      // Ordinary native JSON quoting and escaping were exercised above;
      // this spy only observes execution order for ASCII fixtures.
      const quotedInputs = [];
      db.function("json_quote", (value) => {
        assert.equal(typeof value, "string");
        assert.ok(value.length <= STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT,
          "oversized TEXT must never reach JSON construction");
        quotedInputs.push(value);
        return JSON.stringify(value);
      });
      const observedQuery = db.prepare(buildStagedAuditListMetadataSql(" WHERE target_id = ?"));
      const observedWide = observedQuery.all("wide", 10);
      const observedAggregate = observedQuery.all("raw-aggregate-overflow", 10);
      assert.equal(observedWide.find(row => row.kind === 1).metadata_weight,
        STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT + 1);
      assert.equal(observedAggregate.find(row => row.kind === 1).metadata_weight,
        STAGED_AUDIT_METADATA_ROW_WEIGHT_LIMIT + 1);
      assert.ok(quotedInputs.length > 0, "bounded identity sizing actually used the instrumented function");
      assert.ok(!quotedInputs.some(value => value.length >= 4300),
        "aggregate raw overflow skips every verbose metadata quote");
    } finally {
      db.close();
    }
  });

  test("MIG-0626 staged audit operator receipts bound alias fan-out and decode UTF-8 losslessly", async () => {
    const {
      STAGED_AUDIT_OPERATOR_SQL,
      decodeStagedAuditOperatorFields,
      decodeStagedAuditOperatorTextHex,
    } = await import("../src/routes/adminRead/audit.ts");
    const db = createSqlite();
    try {
      const addUser = (id, name, active = null) => insert(db, "user", {
        id, name, email: id + "@example.test", active_x_user_id: active,
        role: "user", created_at: T0,
      });
      const addX = (id, x_name) => insert(db, "x_users", { id, x_name });
      addX("unique-x", "resolved");
      addX("bad-x", "unused");
      db.exec("INSERT INTO x_users (id,x_name) VALUES ('invalid-x-name', CAST(X'80' AS TEXT))");
      for (let i = 0; i < 4096; i++) {
        const alias = Array.from({ length: 12 }, (_, b) => i & (1 << b) ? "A" : "a").join("");
        addX(alias, "alias-" + i);
      }
      addUser("op-good", "ordinary", "UNIQUE-X");
      addUser("op-null", null);
      addUser("op-no-x", "ordinary", "absent-x");
      addUser("op-amb", "ambiguous", "aaaaaaaaaaaa");
      addUser("op-wide", "x".repeat(60000));
      addUser("op-escape", String.fromCharCode(1).repeat(900));
      addUser("op-nul", "x" + String.fromCharCode(0) + "y");
      addUser("op-bad-active", "invalid", "a".repeat(60000));
      addUser("op-invalid-x", "ordinary", "invalid-x-name");
      addUser("op-unicode", "日本語😀", "UNIQUE-X");
      addUser("op-bom", String.fromCharCode(0xfeff) + "leading BOM", "UNIQUE-X");
      db.exec("INSERT INTO \"user\" (id,name,email,active_x_user_id,role,created_at) VALUES ('op-invalid-name',CAST(X'80' AS TEXT),'op-invalid-name@example.test',NULL,'user',1700000000)");
      db.exec("INSERT INTO \"user\" (id,name,email,active_x_user_id,role,created_at) VALUES ('op-invalid-active','ordinary','op-invalid-active@example.test',CAST(X'80' AS TEXT),'user',1700000000)");

      const query = db.prepare(STAGED_AUDIT_OPERATOR_SQL);
      const run = ids => {
        const rawRows = query.all(JSON.stringify(ids));
        const [header, ...rawDetails] = rawRows;
        assert.equal(header.kind, 0);
        assert.equal(header.selected_count, ids.length > 100 ? 0 : ids.length);
        assert.equal(header.returned_count, rawDetails.length);
        assert.equal(header.input_overflow, Number(ids.length > 100));
        assert.equal(header.truncated, Number(rawDetails.length < ids.length));
        assert.deepEqual(rawDetails.map(row => row.id), ids.slice(0, rawDetails.length));
        assert.ok(Buffer.byteLength(JSON.stringify(rawRows), "utf8") <= header.transfer_weight_total);
        assert.ok(header.transfer_weight_total <= 16384);
        const details = rawDetails.map(row => ({ ...row, ...decodeStagedAuditOperatorFields(row) }));
        for (const row of details) {
          assert.equal(row.kind, 1);
          if (row.state !== "known") {
            assert.deepEqual([row.name, row.active_x_user_id, row.x_name], [null, null, null]);
          }
        }
        return details;
      };
      const ordinary = run([
        "op-good", "op-null", "op-no-x", "op-amb", "op-missing",
        "op-wide", "op-escape", "op-nul", "op-bad-active",
        "op-invalid-name", "op-invalid-x", "op-invalid-active", "op-unicode", "op-bom",
      ]);
      assert.deepEqual(ordinary.map(row => row.state), [
        "known", "known", "known", "ambiguous", "missing_user",
        "unavailable", "unavailable", "unavailable", "unavailable",
        "unavailable", "unavailable", "unavailable", "known", "known",
      ]);
      assert.deepEqual([ordinary[0].name, ordinary[0].active_x_user_id, ordinary[0].x_name],
        ["ordinary", "UNIQUE-X", "resolved"]);
      assert.equal(ordinary[1].active_x_user_id, null);
      assert.equal(ordinary[2].active_x_user_id, "absent-x");
      assert.equal(ordinary[2].x_name, null);
      assert.equal(ordinary[12].name, "日本語😀");
      assert.equal(ordinary[13].name, String.fromCharCode(0xfeff) + "leading BOM");
      assert.deepEqual(run([]), []);
      assert.deepEqual(run(["op-good", "z".repeat(1000), "op-null"]).map(row => row.id), ["op-good"]);
      const ids = Array.from({ length: 100 }, (_, i) => "op-bulk-" + i);
      ids.forEach(id => addUser(id, "x".repeat(300)));
      const aggregate = run(ids);
      assert.ok(aggregate.length > 0 && aggregate.length < ids.length);
      const partial = run(ids.slice(0, 12));
      assert.ok(partial.some(row => row.state === "known"));
      assert.ok(partial.some(row => row.state === "unavailable"));
      assert.deepEqual(run([...ids, "op-extra"]), []);

      assert.equal(decodeStagedAuditOperatorTextHex(""), "");
      assert.equal(decodeStagedAuditOperatorTextHex("E697A5"), "日");
      assert.equal(decodeStagedAuditOperatorTextHex("F09F9880"), "😀");
      assert.equal(decodeStagedAuditOperatorTextHex("EFBBBF6E616D65"), String.fromCharCode(0xfeff) + "name");
      assert.equal(decodeStagedAuditOperatorTextHex(null), null);
      for (const invalid of ["80", "E3", "C0AF", "EDA080", "F4908080", "GG", "0", "AA".repeat(4097), 1, undefined]) {
        assert.equal(decodeStagedAuditOperatorTextHex(invalid), undefined, String(invalid).slice(0, 12));
      }
      assert.equal(decodeStagedAuditOperatorFields({
        state: "known", name_hex: "80", active_x_user_id_hex: null, x_name_hex: null,
      }).state, "unavailable");

      const plan = db.prepare("EXPLAIN QUERY PLAN " + STAGED_AUDIT_OPERATOR_SQL)
        .all(JSON.stringify(["op-good", "op-amb"]));
      assert.ok(plan.some(row => /SEARCH x USING (?:COVERING )?INDEX x_users_lower_id_idx/.test(row.detail)));
    } finally {
      db.close();
    }
  });




  test("MIG-0626 staged pinned snapshot adapter executes one D1 read and fails closed", async () => {
    const {
      STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES: size,
      STAGED_AUDIT_SNAPSHOT_CHUNK_SQL: query,
      readStagedAuditSnapshotChunk,
    } = await import("../src/routes/adminRead/audit.ts");
    const sqlite = createSqlite();
    try {
      sqlite.exec("CREATE TEMP TABLE audit_logs (id TEXT PRIMARY KEY, created_at INTEGER, actor_user_id TEXT, expires_at INTEGER, actor_snapshot_json)");
      const bytes = Buffer.concat([Buffer.alloc(size, 0x80), Buffer.from([0, 0xff, 0x41])]);
      sqlite.prepare("INSERT INTO audit_logs VALUES (?,?,?,?,?)").run("audit", T0, "actor", T0+1, bytes);
      const pin = { id:"audit", createdAt:T0, actorUserId:"actor", expiresAt:T0+1,
        storage:"blob", byteLength:bytes.length };
      const statement = sqlite.prepare(query);
      let prepares=0, binds=0, reads=0;
      let alterRow = row => row;
      let duringRead = () => {};
      const db = { prepare(sql) {
        prepares++;
        assert.equal(sql, query);
        return { bind(...args) {
          binds++;
          return { async first() {
            reads++;
            const row = statement.get(...args) ?? null;
            duringRead();
            return alterRow(row);
          } };
        } };
      } };
      const read = async (offset, suppliedPin = pin, now = T0) => {
        const before = [prepares, binds, reads];
        const result = await readStagedAuditSnapshotChunk(db, suppliedPin, offset, now);
        return { result, calls: [prepares-before[0], binds-before[1], reads-before[2]] };
      };
      const first = await read(0);
      assert.deepEqual(first.calls,[1,1,1]);
      assert.equal(first.result.status,"chunk");
      assert.equal(first.result.chunkHex,"80".repeat(size));
      assert.equal(first.result.nextOffset,size);
      const last = await read(size);
      assert.deepEqual(last.calls,[1,1,1]);
      assert.equal(last.result.status,"chunk");
      assert.equal(last.result.chunkHex,"00FF41");
      assert.equal(last.result.nextOffset,null);
      assert.deepEqual(Buffer.from(first.result.chunkHex+last.result.chunkHex,"hex"),bytes);
      for (const [offset, badPin, now] of [
        [-1,pin,T0], ["0",pin,T0], [bytes.length,pin,T0],
        [0,{...pin,id:""},T0], [0,{...pin,actorUserId:"a".repeat(512)},T0],
        [0,pin,T0+2], [0,pin,"now"],
      ]) {
        assert.deepEqual(await read(offset,badPin,now), {result:{status:"unavailable"},calls:[0,0,0]});
      }
      const mutable = {...pin};
      duringRead = () => { mutable.id="foreign"; mutable.byteLength=0; };
      assert.deepEqual(await read(0,mutable), first, "decode uses the same pin as the SQL bind");
      duringRead = () => {};
      const stale = statement.get(0,pin.id,pin.createdAt,pin.actorUserId,pin.expiresAt,T0,pin.storage,pin.byteLength);
      alterRow = () => stale;
      assert.deepEqual(await read(size),{result:{status:"unavailable"},calls:[1,1,1]});
      for (const transform of [
        () => null,
        () => { throw Error("PRIVATE_PROVIDER_SQL"); },
        row => new Proxy(row,{getOwnPropertyDescriptor(){throw Error("PRIVATE_ROW");}}),
      ]) {
        alterRow=transform;
        assert.deepEqual(await read(0),{result:{status:"unavailable"},calls:[1,1,1]});
      }
      alterRow = row => row;
      sqlite.exec("DELETE FROM audit_logs WHERE id='audit'");
      assert.deepEqual(await read(0),{result:{status:"unavailable"},calls:[1,1,1]});
      assert.deepEqual(await readStagedAuditSnapshotChunk({prepare(){throw Error("PRIVATE_PREPARE");}},pin,0,T0),{status:"unavailable"});
      assert.deepEqual(await readStagedAuditSnapshotChunk({prepare(){return {bind(){throw Error("PRIVATE_BIND");}};}},pin,0,T0),{status:"unavailable"});
    } finally { sqlite.close(); }
  });

  test("MIG-0626 staged actor snapshot byte chunks preserve raw bytes and enforce the immutable row fence", async () => {
    const {
      STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES,
      STAGED_AUDIT_SNAPSHOT_CHUNK_SQL,
      decodeStagedAuditSnapshotChunk,
      prepareStagedAuditSnapshotChunkBindings,
      parseStagedAuditSnapshotChunkOffset,
    } = await import("../src/routes/adminRead/audit.ts");
    const db = createSqlite();
    try {
      // A no-affinity snapshot column preserves TEXT/BLOB/INTEGER/REAL storage
      // classes. The remaining columns model the immutable audit-row fence.
      db.exec("CREATE TEMP TABLE audit_logs (id TEXT PRIMARY KEY, created_at INTEGER, actor_user_id TEXT, expires_at INTEGER, actor_snapshot_json)");
      const put = db.prepare(
        "INSERT INTO audit_logs (id,created_at,actor_user_id,expires_at,actor_snapshot_json) VALUES (?,?,?,?,?)",
      );
      const pins = new Map();
      const pinFor = id => pins.get(id);
      const capturePin = id => {
        const raw = db.prepare(
          "SELECT id,created_at,actor_user_id,expires_at," +
          "CASE WHEN actor_snapshot_json IS NULL THEN 'null' " +
          "WHEN typeof(actor_snapshot_json) IN ('text','blob') THEN typeof(actor_snapshot_json) " +
          "ELSE 'unsupported' END AS storage," +
          "CASE WHEN typeof(actor_snapshot_json) IN ('text','blob') " +
          "THEN length(CAST(actor_snapshot_json AS BLOB)) ELSE NULL END AS byte_length " +
          "FROM audit_logs WHERE id=?",
        ).get(id);
        pins.set(id, {
          id: raw.id, createdAt: raw.created_at, actorUserId: raw.actor_user_id,
          expiresAt: raw.expires_at, storage: raw.storage, byteLength: raw.byte_length,
        });
      };
      const add = (id, value, overrides = {}) => {
        const createdAt = Object.hasOwn(overrides, "createdAt") ? overrides.createdAt : T0;
        const actorUserId = Object.hasOwn(overrides, "actorUserId") ? overrides.actorUserId : "actor-" + id;
        const expiresAt = Object.hasOwn(overrides, "expiresAt") ? overrides.expiresAt : T0 + 3600;
        put.run(id, createdAt, actorUserId, expiresAt, value);
        capturePin(id);
      };
      const query = db.prepare(STAGED_AUDIT_SNAPSHOT_CHUNK_SQL);
      const read = (id, offset, now = T0, pin = pinFor(id)) => {
        if (!pin) return { status: "unavailable" };
        const bindings = prepareStagedAuditSnapshotChunkBindings(pin, offset, now);
        if (!bindings) return { status: "unavailable" };
        const row = query.get(...bindings);
        return decodeStagedAuditSnapshotChunk(row, offset, pin, now);
      };

      const textCases = [
        ["snapshot-empty-text", ""],
        ["snapshot-nul-text", "left\u0000right"],
        ["snapshot-unicode", '{"name":"日本語😀","bom":"\uFEFF","replacement":"\uFFFD"}'],
        ["snapshot-exact-chunk", "x".repeat(STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES)],
        ["snapshot-one-over", "y".repeat(STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES + 1)],
        ["snapshot-three-chunks", "z".repeat(STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES * 2 + 1)],
      ];
      for (const [id, value] of textCases) add(id, value);
      // Seed the storage class explicitly rather than relying on an empty
      // typed-array bind's native SQLite adapter representation.
      db.prepare("INSERT INTO audit_logs VALUES (?,?,?,?,X'')").run(
        "snapshot-empty-blob", T0, "actor-snapshot-empty-blob", T0 + 3600);
      capturePin("snapshot-empty-blob");
      add("snapshot-blob", Buffer.from([0x00, 0x80, 0xef, 0xbb, 0xbf, 0xff, 0x41]));
      db.exec(
        "INSERT INTO audit_logs (id,created_at,actor_user_id,expires_at,actor_snapshot_json) " +
        "VALUES ('snapshot-invalid-utf8',1700000000,'actor-snapshot-invalid-utf8',1700003600,CAST(X'80C0AFE381' AS TEXT))",
      );
      capturePin("snapshot-invalid-utf8");
      add("snapshot-sql-null", null);
      add("snapshot-integer", 42);
      add("snapshot-real", 1.5);

      const readAllHex = (id) => {
        let offset = 0;
        const chunks = [];
        for (let count = 0; count < 10_000; count += 1) {
          const receipt = read(id, offset);
          assert.equal(receipt.status, "chunk", id + " offset " + offset);
          chunks.push(receipt.chunkHex);
          if (receipt.nextOffset === null) return chunks.join("");
          assert.equal(receipt.nextOffset, offset + receipt.chunkHex.length / 2);
          offset = receipt.nextOffset;
        }
        assert.fail("chunk loop did not terminate");
      };

      for (const [id, value] of textCases) {
        assert.equal(readAllHex(id), Buffer.from(value, "utf8").toString("hex").toUpperCase(), id);
      }
      assert.equal(readAllHex("snapshot-empty-blob"), "");
      assert.equal(readAllHex("snapshot-blob"), "0080EFBBBFFF41");
      assert.equal(readAllHex("snapshot-invalid-utf8"), "80C0AFE381");

      const exact = read("snapshot-exact-chunk", 0);
      assert.equal(exact.chunkHex.length, STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES * 2);
      assert.equal(exact.nextOffset, null);
      const over = read("snapshot-one-over", 0);
      assert.equal(over.chunkHex.length, STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES * 2);
      assert.equal(over.nextOffset, STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES);
      const tail = read("snapshot-one-over", STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES);
      assert.equal(tail.chunkHex, "79");
      assert.equal(tail.nextOffset, null);
      assert.equal(read("snapshot-three-chunks", STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES * 2).chunkHex, "7A");

      // An equal-length receipt from another offset of the same immutable
      // row must not be spliced into a lossless reconstruction.
      const size = STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES;
      add("snapshot-distinct-chunks", "a".repeat(size) + "b".repeat(size) + "c");
      {
      const validPin = { id: "x", actorUserId: "y", createdAt: T0,
        expiresAt: T0 + 1, storage: "text", byteLength: 1 };
      assert.deepEqual(prepareStagedAuditSnapshotChunkBindings(validPin, 0, T0),
        [0, "x", T0, "y", T0 + 1, T0, "text", 1]);
      // Identity-only necessary bound: (4096 - 1024 - 4) / 6 = 511 bytes.
      for (const [id, actor] of [["a".repeat(510), "b"], ["雪".repeat(170), "b"], ["😀".repeat(127), "abc"]]) {
        assert.ok(prepareStagedAuditSnapshotChunkBindings({ ...validPin, id, actorUserId: actor }, 0, T0));
      }
      for (const bad of [
        { id: "a".repeat(511) }, { actorUserId: "雪".repeat(171) },
        { id: "😀".repeat(128) }, { id: "a\0b" }, { actorUserId: "x\0y" },
        { id: "\ud800" }, { actorUserId: "\udc00" }, { id: "" },
        { createdAt: "1700000000" }, { expiresAt: T0 - 1 },
        { byteLength: -1 }, { storage: "null" }, { storage: "unsupported" },
      ]) {
        const pin = { ...validPin, ...bad };
        assert.equal(prepareStagedAuditSnapshotChunkBindings(pin, 0, T0), null);
      }
      for (const offset of [1, -1, 0.1, "0", Number.MAX_SAFE_INTEGER]) {
        assert.equal(prepareStagedAuditSnapshotChunkBindings(validPin, offset, T0), null);
      }
      let getterCalls = 0;
      const accessor = { ...validPin };
      Object.defineProperty(accessor, "id", { get() { getterCalls++; return "x"; } });
      assert.equal(prepareStagedAuditSnapshotChunkBindings(accessor, 0, T0), null);
      assert.equal(getterCalls, 0);
      assert.equal(prepareStagedAuditSnapshotChunkBindings(new Proxy(validPin, {
        getOwnPropertyDescriptor() { throw new Error("synthetic"); },
      }), 0, T0), null);
      // Direct SQL bypass of the preparer must also reject oversized/NUL IDs.
      for (const [id, actor] of [["a".repeat(511), "b"], ["nul\0id", "b"], ["good", "actor\0id"]]) {
        put.run(id, T0, actor, T0 + 1, "x");
        assert.equal(query.get(0, id, T0, actor, T0 + 1, T0, "text", 1), undefined);
      }
      }
      const distinctPin = pinFor("snapshot-distinct-chunks");
      const fetchDistinct = offset => query.get(
        offset, distinctPin.id, distinctPin.createdAt, distinctPin.actorUserId,
        distinctPin.expiresAt, T0, distinctPin.storage, distinctPin.byteLength,
      );
      const firstChunk = fetchDistinct(0);
      const secondChunk = fetchDistinct(size);
      assert.equal(firstChunk.chunk_offset, 0);
      assert.equal(secondChunk.chunk_offset, size);
      assert.equal(firstChunk.chunk_hex, "61".repeat(size));
      assert.equal(secondChunk.chunk_hex, "62".repeat(size));
      assert.equal(decodeStagedAuditSnapshotChunk(firstChunk, 0, distinctPin, T0).status, "chunk");
      assert.equal(decodeStagedAuditSnapshotChunk(secondChunk, size, distinctPin, T0).status, "chunk");
      assert.deepEqual(decodeStagedAuditSnapshotChunk(firstChunk, size, distinctPin, T0), { status: "unavailable" });
      assert.deepEqual(decodeStagedAuditSnapshotChunk(secondChunk, 0, distinctPin, T0), { status: "unavailable" });
      for (const badOffset of [undefined, null, "0", -1, 0.5, NaN, Infinity, 1, size]) {
        assert.deepEqual(decodeStagedAuditSnapshotChunk(
          { ...firstChunk, chunk_offset: badOffset }, 0, distinctPin, T0,
        ), { status: "unavailable" });
      }
      let offsetGetterCalls = 0;
      const offsetAccessor = { ...firstChunk };
      Object.defineProperty(offsetAccessor, "chunk_offset", {
        get() { offsetGetterCalls += 1; return 0; },
      });
      assert.deepEqual(decodeStagedAuditSnapshotChunk(offsetAccessor, 0, distinctPin, T0), { status: "unavailable" });
      assert.equal(offsetGetterCalls, 0);
      assert.equal(readAllHex("snapshot-distinct-chunks"), Buffer.from("a".repeat(size) + "b".repeat(size) + "c").toString("hex").toUpperCase());

      assert.deepEqual(read("snapshot-sql-null", 0), { status: "null" });
      assert.deepEqual(read("snapshot-integer", 0), { status: "unsupported" });
      assert.deepEqual(read("snapshot-real", 0), { status: "unsupported" });
      assert.deepEqual(read("snapshot-missing", 0), { status: "unavailable" });
      assert.deepEqual(read("snapshot-one-over", 2049), { status: "unavailable" },
        "non-empty snapshot cannot start a chunk at EOF");
      assert.equal(read("snapshot-empty-text", 0).status, "chunk",
        "empty TEXT still has one explicit empty receipt at offset zero");
      assert.equal(parseStagedAuditSnapshotChunkOffset(0), 0);
      for (const invalid of [-1, 1.5, "0", Number.NaN, Number.POSITIVE_INFINITY, 9007199254740992]) {
        assert.equal(parseStagedAuditSnapshotChunkOffset(invalid), null);
      }

      const stablePin = pinFor("snapshot-one-over");
      assert.equal(read("snapshot-one-over", 0, T0, { ...stablePin, createdAt: stablePin.createdAt + 1 }).status,
        "unavailable", "created_at is part of the immutable row fence");
      assert.equal(read("snapshot-one-over", 0, T0, { ...stablePin, actorUserId: "other-actor" }).status,
        "unavailable", "actor_user_id is part of the immutable row fence");
      assert.equal(read("snapshot-one-over", 0, T0, { ...stablePin, expiresAt: stablePin.expiresAt + 1 }).status,
        "unavailable", "expires_at is part of the immutable row fence");
      assert.equal(read("snapshot-one-over", 0, T0, { ...stablePin, byteLength: stablePin.byteLength + 1 }).status,
        "unavailable", "raw byte length is pinned");
      assert.equal(read("snapshot-one-over", 0, T0, { ...stablePin, storage: "blob" }).status,
        "unavailable", "SQLite storage class is pinned");
      assert.equal(read("snapshot-one-over", 0, stablePin.expiresAt + 1, stablePin).status,
        "unavailable", "an expired row cannot continue a chunk sequence");

      add("snapshot-reinsert", "same");
      const oldReinsertPin = pinFor("snapshot-reinsert");
      db.prepare("DELETE FROM audit_logs WHERE id=?").run("snapshot-reinsert");
      add("snapshot-reinsert", "same", { createdAt: T0 + 1 });
      assert.equal(read("snapshot-reinsert", 0, T0, oldReinsertPin).status, "unavailable",
        "delete/reinsert under the same ID cannot splice a new row into a reconstruction");

      add("snapshot-mutate-storage", "abc");
      const storagePin = pinFor("snapshot-mutate-storage");
      db.prepare("UPDATE audit_logs SET actor_snapshot_json=CAST('abc' AS BLOB) WHERE id=?")
        .run("snapshot-mutate-storage");
      assert.equal(read("snapshot-mutate-storage", 0, T0, storagePin).status, "unavailable");
      add("snapshot-mutate-length", "abc");
      const lengthPin = pinFor("snapshot-mutate-length");
      db.prepare("UPDATE audit_logs SET actor_snapshot_json='abcd' WHERE id=?").run("snapshot-mutate-length");
      assert.equal(read("snapshot-mutate-length", 0, T0, lengthPin).status, "unavailable");
      add("snapshot-mutate-actor", "abc");
      const actorPin = pinFor("snapshot-mutate-actor");
      db.prepare("UPDATE audit_logs SET actor_user_id='other' WHERE id=?").run("snapshot-mutate-actor");
      assert.equal(read("snapshot-mutate-actor", 0, T0, actorPin).status, "unavailable");
      add("snapshot-mutate-expiry", "abc");
      const expiryPin = pinFor("snapshot-mutate-expiry");
      db.prepare("UPDATE audit_logs SET expires_at=expires_at+1 WHERE id=?").run("snapshot-mutate-expiry");
      assert.equal(read("snapshot-mutate-expiry", 0, T0, expiryPin).status, "unavailable");

      const validPin = pinFor("snapshot-empty-text");
      const idHex = value => Buffer.from(value, "utf8").toString("hex").toUpperCase();
      const validReceipt = {
        audit_id_hex: idHex(validPin.id), created_at: validPin.createdAt,
        actor_user_id_hex: idHex(validPin.actorUserId), expires_at: validPin.expiresAt,
        storage: validPin.storage, byte_length: validPin.byteLength, chunk_offset: 0, chunk_hex: "",
      };
      assert.equal(decodeStagedAuditSnapshotChunk({ ...validReceipt, chunk_hex: "41" }, 0, validPin, T0).status,
        "unavailable", "a receipt cannot claim more bytes than the pinned object");
      for (const key of ["audit_id_hex", "actor_user_id_hex"]) {
        for (const bad of [undefined, null, 123, "", "0", "GG", "80", "00",
          "EFBBBF00", "A".repeat(1024), idHex("different")]) {
          assert.deepEqual(decodeStagedAuditSnapshotChunk(
            { ...validReceipt, [key]: bad }, 0, validPin, T0), { status: "unavailable" });
        }
        let calls = 0;
        const accessor = { ...validReceipt };
        Object.defineProperty(accessor, key, { get() { calls++; return validReceipt[key]; } });
        assert.deepEqual(decodeStagedAuditSnapshotChunk(accessor, 0, validPin, T0),
          { status: "unavailable" });
        assert.equal(calls, 0);
      }
      // Leading BOM is a real character in the admitted identity, not whitespace.
      const identityCases = [
        ["\uFEFFaudit", "\uFEFFactor"],
        ["\uFEFF", "actor-bom-only"],
        ["audit-actor-bom", "\uFEFF"],
        ["audit-mid\uFEFF雪", "actor-mid\uFEFF😀"],
        ["\uFFFD", "\uFFFD"],
      ];
      for (const [id, actor] of identityCases) {
        const payload = "a".repeat(size - 1) + "雪" + "\u0000\uFEFF😀";
        add(id, payload, { actorUserId: actor });
        const pin = pinFor(id);
        const row = query.get(...prepareStagedAuditSnapshotChunkBindings(pin, 0, T0));
        assert.equal(row.audit_id_hex, idHex(id));
        assert.equal(row.actor_user_id_hex, idHex(actor));
        assert.equal(Object.hasOwn(row, "audit_id"), false);
        assert.equal(Object.hasOwn(row, "actor_user_id"), false);
        assert.equal(readAllHex(id), idHex(payload));
        assert.deepEqual(decodeStagedAuditSnapshotChunk(
          { ...row, audit_id_hex: idHex(id + "x") }, 0, pin, T0), { status: "unavailable" });
      }
      let getterCalls = 0;
      const accessorReceipt = { ...validReceipt };
      Object.defineProperty(accessorReceipt, "storage", {
        get() { getterCalls += 1; return "text"; },
      });
      assert.equal(decodeStagedAuditSnapshotChunk(accessorReceipt, 0, validPin, T0).status, "unavailable");
      assert.equal(getterCalls, 0, "receipt accessors are never invoked");
      // Direct decoder calls must fail closed, not just the async adapter.
      for (const key of Object.keys(validReceipt)) {
        const trapped = new Proxy(validReceipt, {
          getOwnPropertyDescriptor(target, property) {
            if (property === key) throw Error("PRIVATE_PROVIDER_RECEIPT");
            return Reflect.getOwnPropertyDescriptor(target, property);
          },
        });
        assert.deepEqual(decodeStagedAuditSnapshotChunk(trapped, 0, validPin, T0),
          { status: "unavailable" });
      }
      const revokedReceipt = Proxy.revocable(validReceipt, {});
      revokedReceipt.revoke();
      assert.deepEqual(decodeStagedAuditSnapshotChunk(revokedReceipt.proxy, 0, validPin, T0),
        { status: "unavailable" });
      assert.equal(decodeStagedAuditSnapshotChunk(validReceipt, 0, validPin, T0).status, "chunk");
      assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    } finally {
      db.close();
    }
  });



  test("MIG-0626 staged composed list adapter uses CURRENT filters and one bounded D1 read", async () => {
    const { readStagedAuditList, prepareAuditListFilter, buildStagedAuditListComposedSql,
      decodeStagedAuditComposedListReceipt, prepareStagedAuditSnapshotPinFromListRow,
      readStagedAuditSnapshotChunk } = await import("../src/routes/adminRead/audit.ts");
    const db = createSqlite();
    try {
      insert(db, "audit_logs", { id: "adapter-a", table_name: "videos", target_id: "target",
        operation: "UPDATE", actor_user_id: "actor", created_at: T0,
        before_json: '{"n":1}', after_json: '{"n":2}',
        actor_snapshot_json: '{"x_name":"before"}', expires_at: T0 + 10 });
      insert(db, "audit_logs", { id: "adapter-b", table_name: "videos", target_id: "target",
        operation: "DELETE", actor_user_id: "actor", created_at: T0+1 });
      insert(db, "audit_logs", { id: "adapter-c", table_name: "events", target_id: "target",
        operation: "CREATE", actor_user_id: "other", created_at: T0+2 });
      let prepares=0, binds=0, reads=0, transform = rows => rows, seen;
      let wrapResult = results => ({success: true, results});
      const d1 = { prepare(sql) {
        prepares++;
        return { bind(...params) {
          binds++;
          seen = {sql,params};
          return { async all() {
            reads++;
            return wrapResult(transform(db.prepare(sql).all(...params)));
          }, async first() {
            reads++;
            return db.prepare(sql).get(...params) ?? null;
          } };
        } };
      } };
      const query = text => {
        const sp = new URLSearchParams(text);
        return name => { const values=sp.getAll(name); return values.length===1?values[0]:undefined; };
      };
      for (const [input,where,params,limit] of [
        ["", "", [], 50],
        ["table=videos&operation=update&limit=1.9", " WHERE table_name = ? AND operation = ?", ["videos","UPDATE"], 1],
        ["actor=actor&actor=other&operator=actor&limit=2&limit=3", " WHERE actor_user_id = ?", ["actor"], 50],
        ["actor=&operator=actor&limit=0.1", "", [], 1],
        ["record=target&restore_status=bogus&since=2024-02-30&until=2023-11-15&limit=999", " WHERE target_id = ? AND created_at <= ?", ["target",1700060399],100],
        ["record=x%27%20OR%201%3D1%20--", " WHERE target_id = ?", ["x' OR 1=1 --"],50],
      ]) {
        const q=query(input);
        assert.deepEqual(prepareAuditListFilter(q),{where,params,limit});
        const before=[prepares,binds,reads];
        const out=await readStagedAuditList(d1,q);
        assert.deepEqual([prepares-before[0],binds-before[1],reads-before[2]],[1,1,1]);
        assert.deepEqual(seen,{sql:buildStagedAuditListComposedSql(where),params:[...params,limit]});
        assert.deepEqual(out,{limit,receipt:decodeStagedAuditComposedListReceipt(
          db.prepare(seen.sql).all(...seen.params))});
        assert.notEqual(out.receipt.status,"unavailable");
      }
      // Use the actual admitted list row rather than manufacturing a pin
      // separately. Preparing the pin performs no D1 I/O.
      const { receipt } = await readStagedAuditList(d1, query("table=videos"));
      const row = receipt.rows.find(r => r.id === "adapter-a");
      const nullRow = receipt.rows.find(r => r.id === "adapter-b");
      assert.ok(row);
      assert.ok(nullRow);
      const beforePin = [prepares, binds, reads];
      const pin = prepareStagedAuditSnapshotPinFromListRow(row, T0);
      assert.deepEqual(pin, {
        id: "adapter-a", createdAt: T0, actorUserId: "actor",
        expiresAt: T0 + 10, storage: "text",
        byteLength: Buffer.byteLength('{"x_name":"before"}'),
      });
      assert.deepEqual([prepares, binds, reads], beforePin);
      assert.equal(prepareStagedAuditSnapshotPinFromListRow(nullRow, T0), null);
      assert.equal(prepareStagedAuditSnapshotPinFromListRow(row, T0 + 11), null);
      assert.deepEqual(prepareStagedAuditSnapshotPinFromListRow(row, T0 + 10), pin);
      for (const invalid of [
        {...row, kind: 0}, {...row, id: "adapter-b"}, {...row, actor_user_id: "other"},
        {...row, id_hex: "FF"}, {...row, actor_user_id_hex: "00"},
        {...row, created_at: String(T0)}, {...row, expires_at: undefined},
        {...row, actor_snapshot_storage: "unsupported", actor_snapshot_byte_length: null},
        {...row, actor_snapshot_byte_length: -1},
        Object.create(row), new Proxy(row, {getOwnPropertyDescriptor(){throw Error("PRIVATE_PROXY");}}),
      ]) assert.equal(prepareStagedAuditSnapshotPinFromListRow(invalid, T0), null);
      let pinGetterCalls = 0;
      const getterRow = {...row};
      Object.defineProperty(getterRow, "id_hex", {get(){pinGetterCalls++; return row.id_hex;}});
      assert.equal(prepareStagedAuditSnapshotPinFromListRow(getterRow, T0), null);
      assert.equal(pinGetterCalls, 0);
      // The pin preparer accepts no identity pair above the standalone
      // 511-byte bound, even when the decoded fields agree with the raw hex.
      for (const [id, actor, accepted] of [
        ["a".repeat(510), "b", true],
        ["a".repeat(511), "b", false],
        ["a".repeat(507), "😀", true],
        ["a".repeat(508), "😀", false],
        ["a".repeat(508), "\uFEFF", true],
        ["a".repeat(509), "\uFEFF", false],
      ]) {
        const synthetic = {...row, id, actor_user_id: actor,
          id_hex: Buffer.from(id).toString("hex").toUpperCase(),
          actor_user_id_hex: Buffer.from(actor).toString("hex").toUpperCase()};
        const prepared = prepareStagedAuditSnapshotPinFromListRow(synthetic, T0);
        if (accepted) {
          assert.equal(prepared?.id, id);
          assert.equal(prepared?.actorUserId, actor);
        } else {
          assert.equal(prepared, null);
        }
      }
      assert.deepEqual([prepares, binds, reads], beforePin);
      assert.deepEqual(await readStagedAuditSnapshotChunk(d1, pin, 0, T0), {
        status: "chunk", storage: "text", byteLength: pin.byteLength, offset: 0,
        chunkHex: Buffer.from('{"x_name":"before"}').toString("hex").toUpperCase(), nextOffset: null,
      });
      assert.deepEqual([prepares, binds, reads], beforePin.map(n => n + 1));
      const unavailable={status:"unavailable",header:null,rows:[],operators:[]};
      for (const corrupt of [
        () => [],
        () => { throw Error("PRIVATE_PROVIDER_ERROR"); },
        rows => [{...rows[0],selected_count:101}, ...rows.slice(1)],
        () => db.prepare(buildStagedAuditListComposedSql("")).all(100),
        () => new Proxy([], {getOwnPropertyDescriptor(){throw Error("PRIVATE_PROXY");}}),
      ]) {
        transform=corrupt;
        const before=reads;
        assert.deepEqual(await readStagedAuditList(d1,query("limit=1")),{limit:1,receipt:unavailable});
        assert.equal(reads-before,1);
      }
      // A well-formed receipt from a different query is not evidence of
      // this request's filtered prefix. The provider is still called once.
      for (const [input, unrelatedWhere, unrelatedParams] of [
        ["table=videos", " WHERE table_name = ?", ["events"]],
        ["operation=update", " WHERE operation = ?", ["DELETE"]],
        ["actor=actor", " WHERE actor_user_id = ?", ["other"]],
        ["record=missing", " WHERE target_id = ?", ["target"]],
        ["restore_status=restored", "", []],
        ["since=2023-11-16", "", []],
        ["until=2023-11-13", "", []],
      ]) {
        transform=() => db.prepare(buildStagedAuditListComposedSql(unrelatedWhere)).all(...unrelatedParams,50);
        const before=[prepares,binds,reads];
        assert.deepEqual(await readStagedAuditList(d1,query(input)), {limit:50,receipt:unavailable},input);
        assert.deepEqual([prepares,binds,reads],before.map(value=>value+1));
      }
      // Preserve timestamp ties but reject a receipt whose row sequence
      // contradicts the selected newest-first order.
      transform=rows => rows.map(row => row.kind === 1 && row.seq === 1
        ? {...row,created_at:T0-1} : row);
      const beforeOrder=[prepares,binds,reads];
      assert.deepEqual(await readStagedAuditList(d1,query("table=videos")), {limit:50,receipt:unavailable});
      assert.deepEqual([prepares,binds,reads],beforeOrder.map(value=>value+1));
      transform=rows => rows.map(row => row.kind === 1 ? {...row,created_at:T0} : row);
      assert.notEqual((await readStagedAuditList(d1,query("table=videos"))).receipt.status,"unavailable");
      // A valid row array with a failed or malformed operation envelope
      // must not be accepted, retried, or exposed through the decoder.
      transform = rows => rows;
      let envelopeGetters = 0;
      for (const invalidEnvelope of [
        results => ({success: false, results}),
        results => ({results}),
        results => ({success: 1, results}),
        results => Object.create({success: true, results}),
        results => ({success: true, get results(){envelopeGetters++; return results;}}),
        results => ({get success(){envelopeGetters++; return true;}, results}),
        results => new Proxy({success: true, results}, {
          getOwnPropertyDescriptor(){throw Error("PRIVATE_ENVELOPE_PROXY");},
        }),
        () => null,
        results => Object.assign([], {success: true, results}),
      ]) {
        wrapResult = invalidEnvelope;
        const before = [prepares,binds,reads];
        assert.deepEqual(await readStagedAuditList(d1,query("limit=1")), {limit:1,receipt:unavailable});
        assert.deepEqual([prepares,binds,reads], before.map(value => value + 1));
      }
      assert.equal(envelopeGetters, 0);
      wrapResult = results => ({success: true, results});
      const before=[prepares,binds,reads];
      assert.deepEqual(await readStagedAuditList(d1,()=>{throw Error("PRIVATE_INPUT");}),
        {limit:50,receipt:unavailable});
      assert.deepEqual([prepares,binds,reads],before);
      assert.deepEqual(await readStagedAuditList({prepare(){throw Error("PRIVATE_PREPARE");}},query("limit=2")),
        {limit:2,receipt:unavailable});
      assert.deepEqual(await readStagedAuditList({prepare(){return {bind(){throw Error("PRIVATE_BIND");}};}},query("limit=2")),
        {limit:2,receipt:unavailable});
    } finally { db.close(); }
  });

  test("MIG-0626 staged composed audit list uses one statement and the combined 48 KiB budget", async () => {
    const {
      buildStagedAuditListComposedSql,
      decodeStagedAuditOperatorFields,
      decodeStagedAuditOperatorTextHex,
      summarizeStagedAuditListDiffHex,
      decodeStagedAuditSnapshotReceipt,
      decodeStagedAuditComposedListReceipt,
      prepareStagedAuditSnapshotPinFromListRow,
      STAGED_AUDIT_COMPOSED_LIST_TRANSFER_LIMIT,
    } = await import("../src/routes/adminRead/audit.ts");
    const db = createSqlite();
    try {
      insert(db, "x_users", { id: "compose-x", x_name: "resolved" });
      insert(db, "user", {
        id: "u_compose", name: "Composed Operator", email: "compose@example.test",
        active_x_user_id: "COMPOSE-X", role: "user", created_at: T0,
      });
      const add = (id, target, at, fields = {}) => insert(db, "audit_logs", {
        id, table_name: fields.tableName === undefined ? "videos" : fields.tableName,
        target_id: target, operation: "UPDATE",
        actor_user_id: fields.actorUserId === undefined ? "u_compose" : fields.actorUserId,
        created_at: T0 + at,
        before_json: fields.before === undefined ? null : fields.before,
        after_json: fields.after === undefined ? null : fields.after,
        changed_keys_json: fields.changed === undefined ? '["legacy-wrong"]' : fields.changed,
        actor_snapshot_json: fields.actor === undefined ? null : fields.actor,
        reason: fields.reason === undefined ? null : fields.reason,
        context: fields.context === undefined ? null : fields.context,
      });

      add("compose-known", "composed", 1, { before: '{"a":1}', after: '{"a":2}' });
      add("compose-empty", "composed", 2, {
        before: '{"a":1}', after: '{"a":1}', actor: "",
      });
      add("compose-unavailable", "composed", 3, {
        before: "x".repeat(3000), after: null, actor: Buffer.from([0x00, 0x80, 0xff]),
      });
      add("compose-wide-metadata", "composed", 4, {
        before: '{"a":1}', after: '{"a":2}', reason: "r".repeat(60_000),
        actor: '{"discord_name":"stored historical actor"}',
      });
      // This row has a valid TEXT actor ID but a BLOB table identity. It is
      // selected by target, then rejected from metadata identity admission;
      // its actor must not leak into the operator profile projection.
      add("compose-rejected-identity", "composed", 0, {
        tableName: Buffer.from([0x80]), actorUserId: "u_rejected",
        before: '{"a":1}', after: '{"a":2}',
      });

      const sql = buildStagedAuditListComposedSql(" WHERE target_id = ?");
      assert.equal((sql.match(/\?/g) ?? []).length, 2,
        "only the target filter and selected-row limit are bound; operator IDs are derived inside SQL");
      // The lazy fixed SQL template must never retain another request's
      // WHERE. Every combination preserves the exact unfiltered shape,
      // bind count, and the shared selected CTE's single request filter.
      const unfiltered = buildStagedAuditListComposedSql("");
      const filterAnchor = "  FROM audit_logs ORDER BY created_at DESC LIMIT ?";
      assert.equal(unfiltered.split(filterAnchor).length, 2);
      const filterIndex = unfiltered.indexOf(filterAnchor) + "  FROM audit_logs".length;
      const predicates = ["table_name = ?", "operation = ?", "actor_user_id = ?",
        "target_id = ?", "restore_status = ?", "created_at >= ?", "created_at <= ?"];
      for (let mask = 127; mask >= 0; mask--) {
        const parts = predicates.filter((_, index) => (mask & (1 << index)) !== 0);
        const where = parts.length ? " WHERE " + parts.join(" AND ") : "";
        const filtered = buildStagedAuditListComposedSql(where);
        assert.equal(filtered, unfiltered.slice(0, filterIndex) + where + unfiltered.slice(filterIndex));
        assert.equal((filtered.match(/\?/g) ?? []).length, parts.length + 1);
        assert.equal(buildStagedAuditListComposedSql(" WHERE target_id = ?"), sql);
      }
      assert.equal(buildStagedAuditListComposedSql(""), unfiltered);
      assert.equal((sql.match(/\bWITH\b/gi) ?? []).length, 1,
        "all staged projections are flattened into one top-level WITH clause");
      assert.match(sql, /SELECT hex\(CAST\(a\.id AS BLOB\)\) AS id_hex,/,
        "the composed diff CTE carries only its join identity and bounded hex pair");
      assert.doesNotMatch(sql, /actor_snapshot_json,\s*reason,\s*context|restore_unavailable_message,\s*payload_size_bytes/,
        "the diff intermediate must not materialize unrelated verbose audit columns");
      assert.match(sql, /diff_sized AS MATERIALIZED \([\s\S]*?FROM metadata_prefix s CROSS JOIN audit_logs a ON a\.rowid = s\.rid/,
        "composed diff sizing must not process identities outside the admitted prefix");
      assert.match(sql, /metadata_detail_sizing AS MATERIALIZED \([\s\S]*?FROM metadata_identity_prefix p CROSS JOIN audit_logs a ON a\.rowid = p\.rid/,
        "verbose metadata sizing must not process identities outside the admitted prefix");
      assert.match(sql, /metadata_detail_budget AS MATERIALIZED \([\s\S]*?FROM metadata_detail_sizing\s*\)/,
        "composed CTE renaming must keep the sizing reference nonrecursive");
      assert.doesNotMatch(sql, /\bmetadata_metadata_(?:sized|budgeted)\b/,
        "metadata CTE references must not be renamed twice");
      assert.match(sql, /operator_profiles AS MATERIALIZED/,
        "operator profiles use the shallow direct-prefix pipeline");
      assert.doesNotMatch(sql, /operator_json_input/,
        "the composed statement does not nest the standalone JSON operator pipeline");
      const query = db.prepare(sql);
      const rows = query.all("composed", 100);
      // Changes to a rejected identity's verbose metadata cannot affect
      // the selected count, admitted prefix, weights, or operator/diff receipts.
      db.prepare("UPDATE audit_logs SET reason=?, context=? WHERE id=?")
        .run("tail".repeat(2500), "oversized tail metadata", "compose-rejected-identity");
      assert.deepEqual(query.all("composed", 100), rows);
      const header = rows[0];
      assert.equal(header.kind, 0);
      assert.equal(header.selected_count, 5);
      assert.equal(header.metadata_truncated, 1);
      assert.equal(header.operator_source_count, 1);
      assert.equal(header.operator_selected_count, 1);
      assert.equal(header.operator_returned_count, 1);
      assert.equal(header.operator_input_overflow, 0);
      assert.equal(header.operator_truncated, 0);
      assert.ok(header.metadata_transfer_weight_total <= 16 * 1024);
      assert.ok(header.diff_weight_total <= 16 * 1024);
      assert.ok(header.operator_transfer_weight_total <= 16 * 1024);
      assert.ok(header.transfer_weight_total <= STAGED_AUDIT_COMPOSED_LIST_TRANSFER_LIMIT);
      assert.ok(Buffer.byteLength(JSON.stringify(rows), "utf8") <= header.transfer_weight_total,
        "the complete typed result set, including null receipt columns, fits the combined reservation");

      const auditRows = rows.filter(row => row.kind === 1);
      assert.equal(auditRows.length, 4);
      const returnedDiffWeight = auditRows.reduce((total, row) =>
        total + (row.diff_admitted === 1 ? 128 + 3 * (
          (row.diff_before_hex?.length ?? 0) + (row.diff_after_hex?.length ?? 0)
        ) : 0), 0);
      assert.equal(header.diff_weight_total, returnedDiffWeight,
        "a rejected identity's diff must not consume the returned prefix budget");
      assert.equal(returnedDiffWeight, 3 * (128 + 6 * 14));
      const byId = new Map(auditRows.map(row => [decodeStagedAuditOperatorTextHex(row.id_hex), row]));
      assert.deepEqual([...byId.keys()], [
        "compose-wide-metadata", "compose-unavailable", "compose-empty", "compose-known",
      ]);
      assert.deepEqual(summarizeStagedAuditListDiffHex(byId.get("compose-known")),
        { status: "known", count: 1, keys: ["a"] });
      assert.deepEqual(summarizeStagedAuditListDiffHex(byId.get("compose-empty")),
        { status: "known", count: 0, keys: [] });
      assert.deepEqual(summarizeStagedAuditListDiffHex(byId.get("compose-unavailable")),
        { status: "unavailable" });
      assert.deepEqual(summarizeStagedAuditListDiffHex(byId.get("compose-wide-metadata")),
        { status: "known", count: 1, keys: ["a"] });
      assert.equal(byId.get("compose-wide-metadata").details_unavailable, 1);
      assert.equal(byId.get("compose-wide-metadata").reason, null,
        "oversized metadata is masked before it crosses the adapter while identity remains addressable");
      assert.deepEqual(decodeStagedAuditSnapshotReceipt(byId.get("compose-known")), { status: "null" });
      assert.deepEqual(decodeStagedAuditSnapshotReceipt(byId.get("compose-empty")), {
        status: "deferred", storage: "text", byteLength: 0,
      });
      assert.deepEqual(decodeStagedAuditSnapshotReceipt(byId.get("compose-unavailable")), {
        status: "deferred", storage: "blob", byteLength: 3,
      });
      assert.deepEqual(decodeStagedAuditSnapshotReceipt(byId.get("compose-wide-metadata")), {
        status: "deferred", storage: "text",
        byteLength: Buffer.byteLength('{"discord_name":"stored historical actor"}', "utf8"),
      });

      const operatorRows = rows.filter(row => row.kind === 2);
      assert.equal(operatorRows.length, 1);
      assert.deepEqual(operatorRows.map(row => decodeStagedAuditOperatorTextHex(row.operator_id_hex)), ["u_compose"],
        "operator profiles must be limited to actor IDs on identity-admitted metadata rows");
      assert.deepEqual(decodeStagedAuditOperatorFields({
        state: operatorRows[0].operator_state,
        name_hex: operatorRows[0].operator_name_hex,
        active_x_user_id_hex: operatorRows[0].operator_active_x_user_id_hex,
        x_name_hex: operatorRows[0].operator_x_name_hex,
      }), {
        state: "known", name: "Composed Operator",
        active_x_user_id: "COMPOSE-X", x_name: "resolved",
      });

      const response = {
        limit: 100,
        truncated: Boolean(header.metadata_truncated),
        rows: auditRows.map(row => ({
          id: decodeStagedAuditOperatorTextHex(row.id_hex),
          table_name: row.table_name,
          target_id: row.target_id,
          operation: row.operation,
          changed_keys_json: row.changed_keys_json,
          actor_user_id: decodeStagedAuditOperatorTextHex(row.actor_user_id_hex),
          actor_x_user_id: row.actor_x_user_id,
          actorSnapshotReceipt: decodeStagedAuditSnapshotReceipt(row),
          reason: row.reason,
          context: row.context,
          retention_class: row.retention_class,
          restore_strategy: row.restore_strategy,
          restore_status: row.restore_status,
          restore_unavailable_reason_code: row.restore_unavailable_reason_code,
          restore_unavailable_message: row.restore_unavailable_message,
          payload_size_bytes: row.payload_size_bytes,
          expires_at: row.expires_at,
          created_at: row.created_at,
          payload: { before: row.before_len, after: row.after_len, inverse: row.inverse_len },
          diffSummary: summarizeStagedAuditListDiffHex(row),
        })),
        operators: operatorRows.map(row => {
          const decoded = decodeStagedAuditOperatorFields({
            state: row.operator_state,
            name_hex: row.operator_name_hex,
            active_x_user_id_hex: row.operator_active_x_user_id_hex,
            x_name_hex: row.operator_x_name_hex,
          });
          return {
            id: decodeStagedAuditOperatorTextHex(row.operator_id_hex),
            name: decoded.name,
            active_x_user_id: decoded.active_x_user_id,
            x_name: decoded.x_name,
          };
        }),
      };
      assert.ok(Buffer.byteLength(JSON.stringify(response), "utf8") < 64 * 1024,
        "the reconstructed list envelope stays below the 64 KiB HTTP ceiling");

      for (let i = 0; i < 100; i += 1) {
        add("compose-stress-" + i, "stress", 100 + i, {
          before: '{"v":0}', after: '{"v":1}', changed: '["v"]',
        });
      }
      const stressRows = query.all("stress", 100);
      const stressHeader = stressRows[0];
      assert.equal(stressHeader.kind, 0);
      assert.equal(stressHeader.selected_count, 100);
      assert.equal(stressHeader.metadata_truncated, 1);
      assert.ok(stressRows.some(row => row.kind === 1));
      assert.ok(stressRows.filter(row => row.kind === 1).length < 100);
      assert.ok(stressHeader.transfer_weight_total <= STAGED_AUDIT_COMPOSED_LIST_TRANSFER_LIMIT);
      assert.ok(Buffer.byteLength(JSON.stringify(stressRows), "utf8") <= stressHeader.transfer_weight_total);
      const stressAudit = stressRows.filter(row => row.kind === 1);
      assert.equal(stressHeader.diff_weight_total, stressAudit.length * (128 + 6 * 14));
      assert.ok(stressAudit.every(row => row.diff_admitted === 1));
      // A first-row identity cutoff must avoid diff sizing/materialization for
      // both the rejected row and its otherwise valid suffix.
      add("diff-cutoff-first", "diff-cutoff", 3998, {
        tableName: Buffer.from([0x80]), before: '{"a":0}', after: '{"a":1}',
      });
      add("diff-cutoff-tail", "diff-cutoff", 3997, {
        before: '{"a":2}', after: '{"a":3}',
      });
      const cutoffRows = query.all("diff-cutoff", 100);
      assert.equal(cutoffRows[0].selected_count, 2);
      assert.equal(cutoffRows[0].first_identity_unavailable, 1);
      assert.equal(cutoffRows[0].diff_weight_total, 0);
      assert.equal(cutoffRows.length, 1);

      // The wide UNION row carries many NULL columns even when no metadata
      // or diff bodies are admitted. Distinct missing actors also require
      // a full-width operator row; reserve for both kinds, not only text.
      for (let i = 0; i < 30; i += 1) {
        add("w" + i, "w", 3500 + i, {
          actorUserId: "z" + i, reason: "r".repeat(9000), before: "x".repeat(3000),
        });
      }
      const wideNullRows = query.all("w", 100);
      const wideNullHeader = wideNullRows[0];
      const wideNullAudit = wideNullRows.filter(row => row.kind === 1);
      const wideNullOperators = wideNullRows.filter(row => row.kind === 2);
      assert.equal(wideNullHeader.selected_count, 30);
      assert.ok(wideNullAudit.length > 0 && wideNullAudit.length < 30);
      assert.equal(wideNullOperators.length, wideNullAudit.length);
      assert.ok(wideNullAudit.every(row => row.details_unavailable === 1 && row.diff_admitted === 0));
      assert.equal(wideNullHeader.diff_weight_total, 0);
      assert.ok(Buffer.byteLength(JSON.stringify(wideNullRows), "utf8") <= wideNullHeader.transfer_weight_total,
        "fully shaped masked audit/operator rows fit their composed reservation");
      assert.ok(wideNullHeader.transfer_weight_total <= STAGED_AUDIT_COMPOSED_LIST_TRANSFER_LIMIT);
      assert.equal(decodeStagedAuditComposedListReceipt(wideNullRows).status, "truncated");

      // Verify the actual SQL's normal, empty and truncated raw receipts
      // before interpreting adversarial mutations of the same typed shape.
      const decodedExisting = decodeStagedAuditComposedListReceipt(rows);
      assert.equal(decodedExisting.status, "truncated");
      assert.deepEqual(decodedExisting.rows.map(row => row.id), [...byId.keys()]);
      assert.deepEqual(decodedExisting.operators.map(row => row.id), ["u_compose"]);
      const decodedStress = decodeStagedAuditComposedListReceipt(stressRows);
      assert.equal(decodedStress.status, "truncated");
      assert.equal(decodedStress.rows.length, stressRows.filter(row => row.kind === 1).length);
      const decodedEmpty = decodeStagedAuditComposedListReceipt(query.all("decoder-empty", 100));
      assert.equal(decodedEmpty.status, "available");
      assert.deepEqual(decodedEmpty.rows, []);
      assert.deepEqual(decodedEmpty.operators, []);

      // Exercise the SQL identity budget, not only synthetic decoder inputs.
      // The fixed reservation includes the exact raw hex identity allowance;
      // one additional byte must cut off the row before any deferred pin.
      for (const [index, actor] of ["b", "\u00e9", "\u65e5", "\ud83d\ude00", "\uFEFF", "\uFFFD"].entries()) {
        for (const overflow of [0, 1]) {
          const target = `decoder-id-boundary-${index}-${overflow}`;
          const fixed = 1536 + 4 + ["videos", target, "UPDATE", null,
            "normal", "none", "not_restorable"].reduce((sum, value) =>
              sum + Buffer.byteLength(JSON.stringify(value), "utf8"), 0);
          const combinedBytes = Math.floor((4096 - fixed) / 6) + overflow;
          const prefix = `boundary-${index}-${overflow}:`;
          const id = prefix + "a".repeat(combinedBytes - Buffer.byteLength(actor, "utf8") - prefix.length);
          add(id, target, 4100 + index * 2 + overflow, { actorUserId: actor, actor: "{}" });
          const raw = query.all(target, 1);
          const decoded = decodeStagedAuditComposedListReceipt(raw);
          assert.equal(raw[0].selected_count, 1);
          if (overflow === 0) {
            assert.equal(decoded.status, "available");
            assert.equal(decoded.rows.length, 1);
            assert.equal(decoded.rows[0].id, id);
            assert.equal(decoded.rows[0].actor_user_id, actor);
            assert.equal(decoded.rows[0].identity_weight, fixed + 6 * combinedBytes);
            assert.equal(prepareStagedAuditSnapshotPinFromListRow(decoded.rows[0], T0)?.id, id);
          } else {
            assert.equal(decoded.status, "truncated");
            assert.equal(decoded.header.identity_cutoff, 1);
            assert.equal(decoded.header.first_identity_unavailable, 1);
            assert.deepEqual(decoded.rows, []);
            assert.deepEqual(decoded.operators, []);
          }
        }
      }

      add("decoder-new", "decoder-clean", 4000);
      add("decoder-old", "decoder-clean", 3999, { actorUserId: "u_decoder_missing" });
      const cleanRows = query.all("decoder-clean", 100);
      const clean = decodeStagedAuditComposedListReceipt(cleanRows);
      assert.equal(clean.status, "available");
      assert.deepEqual(clean.rows.map(row => row.id), ["decoder-new", "decoder-old"]);
      assert.deepEqual(clean.operators.map(row => row.id), ["u_compose", "u_decoder_missing"]);
      // Re-adopt the hostile-adapter boundary after the fixed 50-column
      // receipt hardening. Use actual SQL receipts, not reduced fake headers.
      const snapshotFailure = { status: "unavailable", reason: "invalid_receipt" };
      const listFailure = { status: "unavailable", header: null, rows: [], operators: [] };
      const poison = "fixture-private-adapter-error";
      const trap = () => { throw new Error(poison); };
      const revoked = value => {
        const p = Proxy.revocable(value, {});
        p.revoke();
        return p.proxy;
      };
      let accessorCalls = 0;
      const withAccessor = (value, key) => Object.defineProperty({ ...value }, key, {
        enumerable: true, get() { accessorCalls++; return trap(); },
      });
      const metadata = { actor_snapshot_storage: "text", actor_snapshot_byte_length: 1 };
      const validMetadata = { status: "deferred", storage: "text", byteLength: 1 };
      for (const bad of [
        revoked(metadata), revoked([]),
        new Proxy(metadata, { getOwnPropertyDescriptor: trap }),
        new Proxy(metadata, { getOwnPropertyDescriptor(target, key) {
          if (key === "actor_snapshot_byte_length") return trap();
          return Reflect.getOwnPropertyDescriptor(target, key);
        } }),
        withAccessor(metadata, "actor_snapshot_storage"), Object.create(metadata),
      ]) assert.deepEqual(decodeStagedAuditSnapshotReceipt(bad), snapshotFailure);
      for (const bad of [
        revoked(cleanRows), new Proxy(cleanRows, { getOwnPropertyDescriptor: trap }),
        new Proxy(cleanRows, { getOwnPropertyDescriptor(target, key) {
          if (key === "1") return trap();
          return Reflect.getOwnPropertyDescriptor(target, key);
        } }),
        [revoked(cleanRows[0]), ...cleanRows.slice(1)],
        [new Proxy(cleanRows[0], { ownKeys: trap }), ...cleanRows.slice(1)],
        [new Proxy(cleanRows[0], { getOwnPropertyDescriptor: trap }), ...cleanRows.slice(1)],
        [withAccessor(cleanRows[0], "selected_count"), ...cleanRows.slice(1)],
        [cleanRows[0], revoked(cleanRows[1]), ...cleanRows.slice(2)],
        [cleanRows[0], new Proxy(cleanRows[1], { ownKeys: trap }), ...cleanRows.slice(2)],
        [...cleanRows.slice(0, -1), new Proxy(cleanRows.at(-1), { getOwnPropertyDescriptor: trap })],
      ]) assert.deepEqual(decodeStagedAuditComposedListReceipt(bad), listFailure);
      assert.equal(accessorCalls, 0, "untrusted getters must never run");
      assert.deepEqual(decodeStagedAuditSnapshotReceipt(metadata), validMetadata);
      assert.deepEqual(decodeStagedAuditComposedListReceipt(cleanRows), clean,
        "a failed receipt must not poison a later valid SQL receipt");

      const mutateReceipt = mutate => {
        const copied = cleanRows.map(row => ({ ...row }));
        mutate(copied);
        return decodeStagedAuditComposedListReceipt(copied);
      };
      const rejectedReceipts = [
        copied => Object.assign(copied[0], { identity_cutoff: 1, first_identity_unavailable: 1 }),
        copied => { copied.splice(1, 4); copied[0].identity_cutoff = 99;
          Object.assign(copied[0], { operator_source_count: 0, operator_selected_count: 0, operator_returned_count: 0 }); },
        copied => Object.assign(copied[0], { operator_source_count: 0, operator_selected_count: 0 }),
        copied => { copied.splice(3, 2);
          Object.assign(copied[0], { operator_source_count: 0, operator_selected_count: 0, operator_returned_count: 0 }); },
        copied => { copied[3].operator_id_hex = copied[4].operator_id_hex; },
        copied => { [copied[3].operator_id_hex, copied[4].operator_id_hex] =
          [copied[4].operator_id_hex, copied[3].operator_id_hex]; },
        copied => { copied[0].metadata_truncated = 1; },
        copied => { copied[0].selected_count = 101; },
        copied => { copied[0].transfer_weight_total = 0; },
        copied => { copied[0].transfer_weight_total -= 1; },
        copied => { copied[0].metadata_transfer_weight_total += 1; copied[0].transfer_weight_total += 1; },
        copied => { copied[0].identity_weight_total += 1; },
        copied => { copied[0].metadata_weight_total += 1; },
        copied => { delete copied[0].diff_weight_total; },
        copied => { copied[0].diff_weight_total = "0"; },
        copied => { copied[0].identity_weight_total = -1; },
        copied => { copied[0].metadata_weight_total = 0.5; },
        copied => {
          const h = copied[0];
          h.transfer_weight_total += 16 * 1024 + 1 - h.diff_weight_total;
          h.diff_weight_total = 16 * 1024 + 1;
        },
        copied => {
          const h = copied[0];
          h.transfer_weight_total += 16 * 1024 + 1 - h.operator_transfer_weight_total;
          h.operator_transfer_weight_total = 16 * 1024 + 1;
        },
        copied => {
          const h = copied[0];
          h.transfer_weight_total -= h.operator_transfer_weight_total;
          h.operator_transfer_weight_total = 0;
        },
        copied => {
          const h = copied[0];
          h.identity_weight_total += 16 * 1024 + 1 - h.metadata_transfer_weight_total;
          h.transfer_weight_total += 16 * 1024 + 1 - h.metadata_transfer_weight_total;
          h.metadata_transfer_weight_total = 16 * 1024 + 1;
        },
      ];
      // Metadata header sums must agree with the raw admitted rows.
      // Keep valid SQL truncation distinct from contradictory provider data.
      rejectedReceipts.push(
        copied => {
          copied[0].identity_weight_total++;
          copied[0].metadata_transfer_weight_total++;
          copied[0].transfer_weight_total++;
        },
        copied => {
          copied[0].metadata_weight_total++;
          copied[0].metadata_transfer_weight_total++;
          copied[0].transfer_weight_total++;
        },
        copied => { copied[1].identity_weight++; },
        copied => { copied[1].identity_weight = 4097; },
        copied => { copied[1].identity_weight = 1535; },
        // The overall envelope still fits but the reported identity weight
        // cannot account for the provider's raw ID bytes.
        copied => { copied[1].id_hex = "61".repeat(500); },
        copied => { copied[1].id_hex = "61".repeat(512); },
        copied => { delete copied[1].identity_weight; },
        copied => { copied[1].metadata_weight = "148"; },
        copied => { copied[1].metadata_weight = 63; },
        copied => { copied[1].metadata_weight = 8193; },
        copied => { copied[1].details_unavailable = 1; },
        copied => { copied[1].details_unavailable = 2; },
        copied => { delete copied[1].details_unavailable; },
        copied => { copied[1].reason = 42; },
        copied => { delete copied[1].context; },
        copied => {
          const h = copied[0], row = copied[1];
          h.metadata_weight_total -= row.metadata_weight;
          h.metadata_transfer_weight_total -= row.metadata_weight;
          h.transfer_weight_total -= row.metadata_weight;
          row.metadata_weight = 8193;
          row.details_unavailable = 1;
          // The metadata fields should have been masked by SQL.
          row.reason = "unexpected visible data";
        },
      );
      // Header arithmetic alone is not sufficient: the reported diff
      // component must equal the actual admitted raw ASCII-hex pairs.
      rejectedReceipts.push(
        copied => { copied[0].diff_weight_total++; copied[0].transfer_weight_total++; },
        copied => { copied[0].diff_weight_total--; copied[0].transfer_weight_total--; },
        copied => { copied[1].diff_admitted = 2; },
        copied => { copied[1].diff_admitted = "1"; },
        copied => { delete copied[1].diff_admitted; },
        copied => { copied[1].diff_admitted = 0; copied[1].diff_before_hex = "00"; },
        copied => { copied[1].diff_before_hex = "0"; },
        copied => { copied[1].diff_after_hex = "GG"; },
        copied => { delete copied[1].diff_before_hex; },
        copied => { copied[1].diff_after_hex = 123; },
        copied => { copied[1].diff_before_hex = "AA".repeat(2700); },
        copied => {
          copied[1].diff_before_hex = "AA".repeat(1400);
          copied[1].diff_after_hex = "BB".repeat(1400);
        },
      );
      // Operator reservation is derived from the returned ASCII-hex fields,
      // not just the claimed component total. All non-known states mask data.
      rejectedReceipts.push(
        copied => { copied[0].operator_transfer_weight_total++; copied[0].transfer_weight_total++; },
        copied => { copied[0].operator_transfer_weight_total--; copied[0].transfer_weight_total--; },
        copied => { copied[3].operator_state = "invalid"; },
        copied => { delete copied[3].operator_name_hex; },
        copied => { copied[3].operator_name_hex = "G0"; },
        copied => { copied[3].operator_name_hex = "A\n"; },
        copied => { copied[3].operator_active_x_user_id_hex = 42; },
        copied => { copied[3].operator_state = "missing_user"; copied[3].operator_name_hex = "AA"; },
        copied => { copied[3].operator_state = "known"; copied[3].operator_name_hex = "AA".repeat(700); },
      );
      // Reconcile raw known profiles with the same storage conditions as SQL,
      // even when a malformed provider adjusts the claimed weights correctly.
      const changeOperatorProfile = (copied, name, activeX, xName) => {
        const h = copied[0], row = copied[3];
        assert.equal(row.operator_state, "known");
        const fields = ["operator_name_hex", "operator_active_x_user_id_hex", "operator_x_name_hex"];
        const previous = fields.reduce((weight, key) => weight + 3 * (row[key]?.length ?? 0), 0);
        const next = 3 * ((name?.length ?? 0) + (activeX?.length ?? 0) + (xName?.length ?? 0));
        Object.assign(row, {operator_name_hex: name, operator_active_x_user_id_hex: activeX,
          operator_x_name_hex: xName});
        h.operator_transfer_weight_total += next - previous;
        h.transfer_weight_total += next - previous;
      };
      rejectedReceipts.push(
        copied => changeOperatorProfile(copied, "0041", "41", "42"),
        copied => changeOperatorProfile(copied, "4100", "41", "42"),
        copied => changeOperatorProfile(copied, "41", "410042", "42"),
        copied => changeOperatorProfile(copied, "41", "41", "0042"),
        copied => changeOperatorProfile(copied, "41", null, "42"),
        copied => changeOperatorProfile(copied, "41", null, ""),
      );
      for (const [name, activeX, xName] of [
        ["1001", "41", "42"], ["FF", "41", "FF"], ["EFBBBF", "", ""],
        [null, null, null], ["", "41", null],
      ]) {
        const valid = mutateReceipt(copied => changeOperatorProfile(copied, name, activeX, xName));
        assert.equal(valid.status, "available");
        assert.deepEqual([valid.operators[0].operator_name_hex,
          valid.operators[0].operator_active_x_user_id_hex, valid.operators[0].operator_x_name_hex],
          [name, activeX, xName]);
      }
      // All three SQL UNION arms have the same fixed scalar projection.
      // Unexpected fields and populated inactive columns are outside the
      // reported reservation, even if all component totals still agree.
      rejectedReceipts.push(
        copied => { copied[0].unexpected_payload = "x".repeat(65536); },
        copied => { copied[1].unexpected_payload = null; },
        copied => { copied[3].unexpected_payload = "x"; },
        copied => { copied[0].operator_name_hex = "41"; },
        copied => { copied[1].operator_state = "known"; },
        copied => { copied[1].selected_count = 2; },
        copied => { copied[3].id_hex = "41"; },
        copied => { copied[3].diff_admitted = 1; },
        copied => { delete copied[0].operator_id_hex; },
        copied => { delete copied[1].operator_state; copied[1].unexpected_payload = null; },
        copied => { delete copied[3].before_len; },
        copied => { copied[1].target_id = { toJSON() { throw Error("PRIVATE_VALUE"); } }; },
        copied => { copied[1].reason = []; },
        copied => { copied[3].operator_name_hex = true; },
        copied => { Object.defineProperty(copied[1], "operator_state", { enumerable: false }); },
      );
      // Even a fixed-shape scalar can exceed its claimed transfer reservation.
      // ASCII, multibyte, escaped controls and lone surrogate strings must
      // fail closed without carrying the oversized provider data forward.
      for (const oversized of ["x".repeat(49153), "漢".repeat(17000),
        "\u0000".repeat(9000), "\ud800".repeat(9000),
        "\udfff".repeat(9000), "😀".repeat(12500),
        "\u2028".repeat(17000), "\u0080".repeat(25000),
        '"'.repeat(25000), "\\".repeat(25000), "\n".repeat(25000)]) {
        const rejected = mutateReceipt(copied => { copied[1].target_id = oversized; });
        assert.deepEqual(rejected, {status: "unavailable", header: null, rows: [], operators: []});
      }
      const understated = mutateReceipt(copied => {
        // All column names, tags, masks and header component totals remain
        // unchanged; only the provider's admitted string expands.
        copied[1].target_id = "漢".repeat(Math.ceil(copied[0].transfer_weight_total / 3));
      });
      assert.deepEqual(understated, {status: "unavailable", header: null, rows: [], operators: []});
      // Valid fixed columns can still contradict the SQL storage contract.
      // Keep legacy string/enum contents and SQL NULL/unsupported snapshots
      // distinct; only impossible scalar types or snapshot pairs are rejected.
      rejectedReceipts.push(
        copied => { copied[1].table_name = 42; },
        copied => { copied[1].target_id = null; },
        copied => { copied[1].operation = "UPDATE\u0000"; },
        copied => { copied[1].retention_class = 1; },
        copied => { copied[1].restore_strategy = null; },
        copied => { copied[1].restore_status = 0; },
        copied => { copied[1].actor_x_user_id = 12; },
        copied => { copied[1].context = "\u0000"; },
        copied => { copied[1].before_len = -1; },
        copied => { copied[1].after_len = 0.5; },
        copied => { copied[1].inverse_len = "1"; },
        copied => { copied[1].actor_snapshot_storage = "integer"; },
        copied => { copied[1].actor_snapshot_storage = "null"; copied[1].actor_snapshot_byte_length = 0; },
        copied => { copied[1].actor_snapshot_storage = "unsupported"; copied[1].actor_snapshot_byte_length = 1; },
        copied => { copied[1].actor_snapshot_storage = "text"; copied[1].actor_snapshot_byte_length = null; },
        copied => { copied[1].actor_snapshot_storage = "blob"; copied[1].actor_snapshot_byte_length = -1; },
        copied => { copied[1].actor_snapshot_storage = "text"; copied[1].actor_snapshot_byte_length = "0"; },
      );
      for (const [storage, byteLength] of [
        ["null", null], ["unsupported", null], ["text", 0], ["blob", 0],
        ["text", 1000000], ["blob", 1000000],
      ]) {
        const validSnapshot = mutateReceipt(copied => {
          copied[1].actor_snapshot_storage = storage;
          copied[1].actor_snapshot_byte_length = byteLength;
          copied[1].operation = "legacy_operation";
          copied[1].actor_x_user_id = "";
          copied[1].before_len = 0;
          // Non-UPDATE rows retain their payload lengths but no diff pair.
          copied[1].diff_admitted = 0;
          copied[0].diff_weight_total -= 128;
          copied[0].transfer_weight_total -= 128;
        });
        assert.equal(validSnapshot.status, "available");
        assert.equal(validSnapshot.rows[0].actor_snapshot_storage, storage);
        assert.equal(validSnapshot.rows[0].actor_snapshot_byte_length, byteLength);
      }
      // The SQL admits only UPDATE rows with NULL or NUL-free TEXT.
      // Cross-byte 00 is not a NUL; preserve malformed UTF-8 as raw hex.
      const changeDiffPair = (copied, field, hex, length) => {
        const h = copied[0], row = copied[1];
        const oldWeight = 3 * (row[field]?.length ?? 0);
        row[field] = hex;
        row[field === "diff_before_hex" ? "before_len" : "after_len"] = length;
        const delta = 3 * (hex?.length ?? 0) - oldWeight;
        h.diff_weight_total += delta;
        h.transfer_weight_total += delta;
      };
      rejectedReceipts.push(
        copied => { copied[1].operation = "CREATE"; },
        copied => { copied[1].operation = "DELETE"; },
        copied => { copied[1].operation = "legacy_operation"; },
        copied => changeDiffPair(copied, "diff_before_hex", "41", null),
        copied => changeDiffPair(copied, "diff_after_hex", null, 1),
        copied => changeDiffPair(copied, "diff_before_hex", "", null),
        copied => changeDiffPair(copied, "diff_after_hex", "", 1),
        copied => changeDiffPair(copied, "diff_before_hex", "41", 0),
        copied => changeDiffPair(copied, "diff_before_hex", "0041", 1),
        copied => changeDiffPair(copied, "diff_after_hex", "4100", 1),
        copied => changeDiffPair(copied, "diff_before_hex", "410042", 1),
      );
      for (const [hex, length] of [["", 0], ["1001", 2], ["E697A5", 1], ["FF", 1], [null, null]]) {
        const validPair = mutateReceipt(copied => changeDiffPair(copied, "diff_before_hex", hex, length));
        assert.equal(validPair.status, "available");
        assert.equal(validPair.rows[0].diff_before_hex, hex);
      }
      // Rejected receipts must not forward a provider row as a header, or
      // expose arbitrary payload from malformed numeric header fields.
      rejectedReceipts.push(
        copied => { [copied[0], copied[1]] = [copied[1], copied[0]]; },
        copied => { [copied[0], copied[3]] = [copied[3], copied[0]]; },
        copied => { copied[0].selected_count = "PRIVATE_HEADER".repeat(5000); },
        copied => { copied[0].identity_cutoff = "PRIVATE_CUTOFF"; },
        copied => { copied[0].seq = 1; },
        copied => { copied.push({ ...copied[0] }); },
      );
      for (const mutate of rejectedReceipts) {
        const rejected = mutateReceipt(mutate);
        assert.deepEqual(rejected, {status: "unavailable", header: null, rows: [], operators: []});
      }

      // An individually oversized metadata row legitimately consumes no
      // metadata reservation; its identity and independent diff remain.
      const masked = mutateReceipt(copied => {
        const h = copied[0], row = copied[1];
        h.metadata_weight_total -= row.metadata_weight;
        h.metadata_transfer_weight_total -= row.metadata_weight;
        h.transfer_weight_total -= row.metadata_weight;
        row.metadata_weight = 8193;
        row.details_unavailable = 1;
        for (const field of ["changed_keys_json", "reason", "context",
          "restore_unavailable_reason_code", "restore_unavailable_message"]) row[field] = null;
      });
      assert.equal(masked.status, "available");
      assert.equal(masked.rows[0].details_unavailable, 1);
      assert.equal(masked.rows[0].changed_keys_json, null);
      assert.equal(masked.rows[1].details_unavailable, 0);

      // Even malformed UTF-8 is a well-formed raw hex receipt. Preserve its
      // bytes and leave the summary unavailable rather than changing list admission.
      const rawBadUtf8 = mutateReceipt(copied => {
        copied[1].diff_before_hex = "FF";
        copied[1].before_len = 1;
        copied[0].diff_weight_total += 6;
        copied[0].transfer_weight_total += 6;
      });
      assert.equal(rawBadUtf8.status, "available");
      assert.equal(rawBadUtf8.rows[0].diff_before_hex, "FF");
      assert.deepEqual(summarizeStagedAuditListDiffHex(rawBadUtf8.rows[0]), { status: "unavailable" });

      // This small identity prefix fits its reservation. Dropping the second
      // (missing-user) row is not a genuine SQL budget cutoff, even if the
      // provider adjusts both weights and its truncation flag consistently.
      const budgeted = mutateReceipt(copied => {
        const removed = copied.pop();
        assert.equal(removed.operator_state, "missing_user");
        const weight = 1536 + 3 * removed.operator_id_hex.length;
        copied[0].operator_transfer_weight_total -= weight;
        copied[0].transfer_weight_total -= weight;
        Object.assign(copied[0], { operator_returned_count: 1, operator_truncated: 1 });
      });
      assert.equal(budgeted.status, "unavailable");
      assert.deepEqual(budgeted.rows, []);
      assert.deepEqual(budgeted.operators, []);

      // D1 numeric receipts are part of the stable row pin. A provider value
      // outside the safe integer contract or a duplicate identity cuts the
      // addressable prefix, rather than advertising a recoverable wrong row.
      for (const [field, value] of [
        ["created_at", Number.MAX_SAFE_INTEGER + 1],
        ["expires_at", "1700000000"],
        ["payload_size_bytes", 1.5],
      ]) {
        for (const index of [1, 2]) {
          const invalid = mutateReceipt(copied => { copied[index][field] = value; });
          assert.equal(invalid.status, "truncated");
          assert.equal(invalid.header.identity_cutoff, index);
          assert.equal(invalid.header.first_identity_unavailable, Number(index === 1));
          assert.deepEqual(invalid.rows.map(row => row.id), index === 1 ? [] : ["decoder-new"]);
          assert.deepEqual(invalid.operators.map(row => row.id), index === 1 ? [] : ["u_compose"]);
        }
      }
      const duplicateIdentity = mutateReceipt(copied => { copied[2].id_hex = copied[1].id_hex; });
      assert.equal(duplicateIdentity.status, "truncated");
      assert.equal(duplicateIdentity.header.identity_cutoff, 2);
      assert.deepEqual(duplicateIdentity.rows.map(row => row.id), ["decoder-new"]);
      assert.deepEqual(duplicateIdentity.operators.map(row => row.id), ["u_compose"]);

      // A malformed identity is a prefix boundary, not a row that may be
      // silently dropped while the receipt still claims a complete result.
      // The operator projection is filtered to actors in the addressable prefix.
      insert(db, "user", {
        id: "u_other", name: "Other Operator", email: "other@example.test",
        role: "user", created_at: T0,
      });
      db.exec(
        "INSERT INTO \"user\" (id,name,email,role,created_at) VALUES " +
        "(CAST(X'82' AS TEXT),'Invalid UTF8 Operator','invalid-utf8@example.test','user'," + T0 + ")",
      );
      db.exec(
        "INSERT INTO audit_logs (id,table_name,target_id,operation,actor_user_id,created_at) VALUES " +
        "(CAST(X'80' AS TEXT),'videos','bad-first-id','UPDATE','u_other'," + (T0 + 5000) + ")," +
        "('bad-first-id-tail','videos','bad-first-id','UPDATE','u_compose'," + (T0 + 4999) + ")," +
        "('later-id-first','videos','bad-later-id','UPDATE','u_compose'," + (T0 + 5100) + ")," +
        "(CAST(X'81' AS TEXT),'videos','bad-later-id','UPDATE','u_other'," + (T0 + 5099) + ")," +
        "('later-id-tail','videos','bad-later-id','UPDATE','u_other'," + (T0 + 5098) + ")," +
        "('bad-first-actor-head','videos','bad-first-actor','UPDATE',CAST(X'82' AS TEXT)," + (T0 + 5200) + ")," +
        "('bad-first-actor-tail','videos','bad-first-actor','UPDATE','u_compose'," + (T0 + 5199) + ")," +
        "('later-actor-first','videos','bad-later-actor','UPDATE','u_compose'," + (T0 + 5300) + ")," +
        "('later-actor-invalid','videos','bad-later-actor','UPDATE',CAST(X'82' AS TEXT)," + (T0 + 5299) + ")," +
        "('later-actor-tail','videos','bad-later-actor','UPDATE','u_other'," + (T0 + 5298) + ")",
      );

      const firstBadId = decodeStagedAuditComposedListReceipt(query.all("bad-first-id", 100));
      assert.equal(firstBadId.status, "truncated");
      assert.equal(firstBadId.header?.first_identity_unavailable, 1);
      assert.equal(firstBadId.header?.identity_cutoff, 1);
      assert.equal(firstBadId.header?.metadata_truncated, 1);
      assert.deepEqual(firstBadId.rows, [], "an unaddressable first ID is never an empty success");
      assert.deepEqual(firstBadId.operators, [], "operators after an unaddressable first row are withheld");
      assert.equal(firstBadId.header?.operator_returned_count, 0);
      assert.equal(firstBadId.header?.operator_truncated, 1);

      const laterBadId = decodeStagedAuditComposedListReceipt(query.all("bad-later-id", 100));
      assert.equal(laterBadId.status, "truncated");
      assert.equal(laterBadId.header?.first_identity_unavailable, 0);
      assert.equal(laterBadId.header?.identity_cutoff, 2);
      assert.equal(laterBadId.header?.metadata_truncated, 1);
      assert.deepEqual(laterBadId.rows.map(row => row.id), ["later-id-first"],
        "later rows are cut off rather than leaving a gap in the list");
      assert.deepEqual(laterBadId.operators.map(row => row.id), ["u_compose"],
        "operator profiles are limited to the addressable audit prefix");
      assert.equal(laterBadId.header?.operator_returned_count, 1);
      assert.equal(laterBadId.header?.operator_truncated, 1);

      const firstBadActor = decodeStagedAuditComposedListReceipt(query.all("bad-first-actor", 100));
      assert.equal(firstBadActor.status, "truncated");
      assert.equal(firstBadActor.header?.first_identity_unavailable, 1);
      assert.equal(firstBadActor.header?.identity_cutoff, 1);
      assert.deepEqual(firstBadActor.rows, [], "a malformed first actor ID is not a valid row");
      assert.deepEqual(firstBadActor.operators, [], "a malformed first actor ID cannot produce an operator");

      const laterBadActor = decodeStagedAuditComposedListReceipt(query.all("bad-later-actor", 100));
      assert.equal(laterBadActor.status, "truncated");
      assert.equal(laterBadActor.header?.identity_cutoff, 2);
      assert.deepEqual(laterBadActor.rows.map(row => row.id), ["later-actor-first"]);
      assert.deepEqual(laterBadActor.operators.map(row => row.id), ["u_compose"]);
      assert.equal(laterBadActor.header?.operator_returned_count, 1);
      assert.equal(laterBadActor.header?.operator_truncated, 1);

      // Array slots and row fields must be own data properties; never invoke
      // a provider-supplied getter while interpreting a composed receipt.
      let receiptGetterCalls = 0;
      const accessorHeader = Object.defineProperty({}, "kind", {
        enumerable: true, get() { receiptGetterCalls += 1; return 0; },
      });
      assert.equal(decodeStagedAuditComposedListReceipt([accessorHeader]).status, "unavailable");
      const accessorSlotRows = [];
      Object.defineProperty(accessorSlotRows, "0", {
        configurable: true, enumerable: true,
        get() { receiptGetterCalls += 1; return accessorHeader; },
      });
      assert.equal(decodeStagedAuditComposedListReceipt(accessorSlotRows).status, "unavailable");
      assert.equal(receiptGetterCalls, 0);
      // Saturate all three independent reservations in the same receipt.
      // Eight different operators exercise the cumulative profile budget,
      // not just the one-operator stress fixture. Each overflow must mask
      // only its own component and leave the other two reservations intact.
      {
        const cap = 16 * 1024;
        const target = "compose-cap";
        const count = 8;
        const id = i => "cap-a" + i;
        const actor = i => "cap-u" + i;
        const bytes = text => Buffer.byteLength(text, "utf8");
        const fill = (size, token, quoted) => {
          const weight = quoted ? bytes(JSON.stringify(token)) - 2 : bytes(token);
          return token.repeat(Math.floor(size / weight)) + "x".repeat(size % weight);
        };
        const after = (size, token) => JSON.stringify({ x: fill(size - 8, token, true) });
        const setReason = db.prepare("UPDATE audit_logs SET reason=? WHERE id=?");
        const setName = db.prepare('UPDATE "user" SET name=? WHERE id=?');
        const setAfter = db.prepare("UPDATE audit_logs SET after_json=? WHERE id=?");
        for (let i = 0; i < count; i++) {
          insert(db, "user", { id: actor(i), name: "", email: actor(i) + "@example.test",
            role: "user", created_at: T0 });
          add(id(i), target, 6000 - i, { actorUserId: actor(i), before: "{}",
            after: after(318, "x"), reason: "", changed: null, actor: "{}" });
        }
        const read = () => {
          const raw = query.all(target, 100);
          const decoded = decodeStagedAuditComposedListReceipt(raw);
          const h = raw[0];
          assert.equal(decoded.status, "available");
          assert.equal(decoded.rows.length, count);
          assert.equal(decoded.operators.length, count);
          assert.equal(h.transfer_weight_total, h.metadata_transfer_weight_total +
            h.diff_weight_total + h.operator_transfer_weight_total);
          assert.ok(h.transfer_weight_total <= STAGED_AUDIT_COMPOSED_LIST_TRANSFER_LIMIT);
          assert.ok(bytes(JSON.stringify(raw)) <= h.transfer_weight_total);
          return { h, rows: raw.filter(row => row.kind === 1),
            operators: raw.filter(row => row.kind === 2) };
        };
        for (const token of ["\u96ea", "\u0001"]) {
          for (let i = 0; i < count; i++) {
            setReason.run("", id(i));
            setName.run("", actor(i));
            setAfter.run(after(318, token), id(i));
          }
          const baseline = read().h;
          const metadataSlack = cap - baseline.metadata_transfer_weight_total;
          const operatorSlack = Math.floor((cap - baseline.operator_transfer_weight_total) / 6);
          assert.ok(metadataSlack >= 0 && operatorSlack >= 0);
          for (let i = 0; i < count; i++) {
            setReason.run(fill(Math.floor(metadataSlack / count) + Number(i < metadataSlack % count), token, true), id(i));
            setName.run(fill(Math.floor(operatorSlack / count) + Number(i < operatorSlack % count), token, false), actor(i));
          }
          const full = read();
          assert.equal(full.h.metadata_transfer_weight_total, cap);
          assert.equal(full.h.diff_weight_total, cap);
          assert.equal(full.h.operator_transfer_weight_total, cap - 4);
          assert.equal(full.h.transfer_weight_total, 3 * cap - 4);
          assert.ok(full.rows.every(row => row.details_unavailable === 0 && row.diff_admitted === 1));
          assert.ok(full.operators.every(row => row.operator_state === "known"));
          const reason = full.rows[count - 1].reason;
          setReason.run(reason + "x", id(count - 1));
          const metadataOverflow = read();
          assert.equal(metadataOverflow.rows[count - 1].details_unavailable, 1);
          assert.equal(metadataOverflow.rows[count - 1].reason, null);
          assert.equal(metadataOverflow.h.diff_weight_total, cap);
          assert.equal(metadataOverflow.h.operator_transfer_weight_total, cap - 4);
          setReason.run(reason, id(count - 1));
          setAfter.run(after(319, token), id(count - 1));
          const diffOverflow = read();
          assert.equal(diffOverflow.rows[count - 1].diff_admitted, 0);
          assert.equal(diffOverflow.rows[count - 1].diff_after_hex, null);
          assert.equal(diffOverflow.h.metadata_transfer_weight_total, cap);
          assert.equal(diffOverflow.h.operator_transfer_weight_total, cap - 4);
          setAfter.run(after(318, token), id(count - 1));
          const name = db.prepare('SELECT name FROM "user" WHERE id=?').get(actor(count - 1)).name;
          setName.run(name + "x", actor(count - 1));
          const operatorOverflow = read();
          assert.equal(operatorOverflow.operators[count - 1].operator_state, "unavailable");
          assert.equal(operatorOverflow.operators[count - 1].operator_name_hex, null);
          assert.equal(operatorOverflow.h.metadata_transfer_weight_total, cap);
          assert.equal(operatorOverflow.h.diff_weight_total, cap);
          setName.run(name, actor(count - 1));
          assert.deepEqual(read(), full);
        }
      }
      assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    } finally {
      db.close();
    }
  });

  test("S2 budget: oversized payload rows return lengths only (no bodies) and stay under 64 KiB", async () => {
    const big = "あ".repeat(40_000);
    for (let i = 0; i < 100; i += 1) {
      ins("audit_logs", { id: `a-big${i}`, table_name: "big", target_id: "b1", operation: "UPDATE", actor_user_id: "u_carol", created_at: T0 + 2000 + i, before_json: big, after_json: big, inverse_patch_json: big });
    }
    const r = await get("/audit?table=big&limit=100");
    assert.equal(r.status, 200);
    assert.ok(new TextEncoder().encode(r.text).length < 64 * 1024, "response < 64 KiB bytes");
    assert.equal(r.body.rows[0].id, "a-big99", "newest first");
    assert.equal(r.body.rows[0].payload.before, 40_000);
    assert.doesNotMatch(r.text, /あ/, "no payload body in the list");
    assert.doesNotMatch(r.text, /before_json|after_json|inverse_patch_json/);
    assert.equal((await readPayload("a-big99", "before")).length, 40_000, "full payload via chunk endpoint");
  });

  test("S2 budget: byte bound is enforced (UTF-8) including the first row; truncated is reported", async () => {
    const wide = "あ".repeat(20_000); // 60,000 UTF-8 bytes in 20,000 UTF-16 units
    for (let i = 0; i < 3; i += 1) {
      ins("audit_logs", { id: `a-wide${i}`, table_name: "wide", target_id: "w1", operation: "UPDATE", actor_user_id: "u_carol", created_at: T0 + 3000 + i, reason: wide });
    }
    const first = await get("/audit?table=wide");
    assert.equal(first.body.truncated, true);
    assert.deepEqual(first.body.rows, [], "a first row over the byte budget is not returned either");
    assert.ok(new TextEncoder().encode(first.text).length < 64 * 1024);
    const mid = "あ".repeat(4_000); // 12,000 bytes per row
    for (let i = 0; i < 6; i += 1) {
      ins("audit_logs", { id: `a-mid${i}`, table_name: "mid", target_id: "m1", operation: "UPDATE", actor_user_id: "u_carol", created_at: T0 + 4000 + i, reason: mid });
    }
    const r = await get("/audit?table=mid");
    assert.equal(r.body.truncated, true);
    assert.equal(r.body.rows.length, 3);
    assert.equal(r.body.rows[0].id, "a-mid5");
    assert.ok(new TextEncoder().encode(r.text).length < 64 * 1024);
  });

  test("T02 audit detail equals CURRENT (prev/next on the same target); missing -> 404", async () => {
    for (const id of ["a1", "a2", "a5", "a3", "a7"]) {
      const r = (await get(`/audit/${id}`)).body;
      const ref = await refAuditDetail(id);
      const { before_json, after_json, inverse_patch_json, ...refRow } = ref.row;
      assert.deepEqual({ row: r.row, prev: r.prev, next: r.next }, { row: refRow, prev: ref.prev, next: ref.next }, id);
      // payloads come back through the chunk endpoint and reassemble to CURRENT's stored text
      for (const [field, expected] of [["before", before_json], ["after", after_json], ["inverse", inverse_patch_json]]) {
        assert.equal(r.payload[field], expected == null ? null : expected.length, `${id} ${field} length`);
        assert.equal(await readPayload(id, field), expected, `${id} ${field}`);
      }
    }
    const a2 = (await get("/audit/a2")).body;
    assert.equal(a2.prev.id, "a1");
    assert.equal(a2.next.id, "a5");
    assert.equal((await call("/api/admin-read/audit/nope", ADMIN)).status, 404);
  });

  test("T02 audit neighbors exclude another table reusing the same target_id", async () => {
    // The unrelated row is nearer to a2 than the actual videos/a5 neighbor.
    ins("audit_logs", { id: "a-cross-table", table_name: "announcements", target_id: "v1", operation: "UPDATE", actor_user_id: "u_carol", created_at: T0 + 25 });
    try {
      const r = (await get("/audit/a2")).body;
      assert.equal(r.prev.id, "a1");
      assert.equal(r.next.id, "a5");
      const ref = await refAuditDetail("a2");
      assert.deepEqual({ prev: r.prev, next: r.next }, { prev: ref.prev, next: ref.next });
      const unrelated = (await get("/audit/a-cross-table")).body;
      assert.equal(unrelated.prev, null);
      assert.equal(unrelated.next, null);
    } finally {
      sqlite.prepare("DELETE FROM audit_logs WHERE id = ?").run("a-cross-table");
    }
  });

  test("T02 audit neighbors are deterministic for same-second rows and remain table-scoped", async () => {
    // Audit timestamps are seconds: strict < / > alone skipped simultaneous writes.
    ins("audit_logs", { id: "a1z", table_name: "videos", target_id: "v1", operation: "UPDATE", actor_user_id: "u_carol", created_at: T0 + 20 });
    ins("audit_logs", { id: "a1y", table_name: "announcements", target_id: "v1", operation: "UPDATE", actor_user_id: "u_carol", created_at: T0 + 20 });
    try {
      for (const [id, prev, next] of [
        ["a1", null, "a1z"],
        ["a1z", "a1", "a2"],
        ["a2", "a1z", "a5"],
        ["a5", "a2", null],
      ]) {
        const result = (await get(`/audit/${id}`)).body;
        assert.equal(result.prev?.id ?? null, prev, `${id}: previous`);
        assert.equal(result.next?.id ?? null, next, `${id}: next`);
        const reference = await refAuditDetail(id);
        assert.deepEqual({ prev: result.prev, next: result.next }, { prev: reference.prev, next: reference.next });
      }
      const differentTable = (await get("/audit/a1y")).body;
      assert.equal(differentTable.prev, null);
      assert.equal(differentTable.next, null);
    } finally {
      sqlite.prepare("DELETE FROM audit_logs WHERE id IN (?, ?)").run("a1z", "a1y");
    }
  });

  test("S2 budget: a 120 KB / non-ASCII payload never 503s or exceeds 64 KiB; chunks reassemble exactly", async () => {
    const big = JSON.stringify({ text: "あ𠮷x".repeat(40_000) });
    ins("audit_logs", { id: "a-huge", table_name: "huge", target_id: "h1", operation: "UPDATE", actor_user_id: "u_carol", created_at: T0 + 9000, before_json: big, after_json: big + "z", inverse_patch_json: "{}" });
    const detail = await get("/audit/a-huge");
    assert.equal(detail.body.payload.before, [...big].length, "length() counts characters");
    assert.equal(await readPayload("a-huge", "before"), big);
    assert.equal(await readPayload("a-huge", "after"), big + "z");
    assert.equal(await readPayload("a-huge", "inverse"), "{}");
    const row = (await refAuditDetail("a-huge")).row;
    assert.equal(row.before_json, big);
    assert.equal((await call("/api/admin-read/audit/a-huge/payload/bogus", ADMIN)).status, 404);
    assert.equal((await call("/api/admin-read/audit/nope/payload/before", ADMIN)).status, 404);
    assert.equal((await call("/api/admin-read/audit/a-huge/payload/before", "tok-alice")).status, 403);
  });

  test("S2 budget: audit payload chunks include JSON escape bytes and recover legacy TEXT exactly", async () => {
    // Legacy stored TEXT need not be well-formed JSON. Do not parse, sanitize,
    // truncate, or advance the SQLite character offset past omitted content.
    const id = "a-escaped-chunk-budget";
    const values = {
      before: "\u0001".repeat(12_001),
      after: "\u001f".repeat(10_000) + "🚀".repeat(2_001),
      inverse: ('\u0002"\\あ🚀').repeat(3_000),
    };
    ins("audit_logs", {
      id, table_name: "huge", target_id: "escaped", operation: "UPDATE",
      actor_user_id: "u_carol", created_at: T0 + 9001,
      before_json: values.before, after_json: values.after, inverse_patch_json: values.inverse,
    });
    try {
      for (const [field, value] of Object.entries(values)) {
        const first = await call("/api/admin-read/audit/" + id + "/payload/" + field + "?offset=0", ADMIN);
        assert.equal(first.status, 200, field);
        assert.equal(first.headers.get("cache-control"), "private, no-store", field);
        assert.equal(first.stats.statements, 2, field);
        assert.equal(first.stats.writes, 0, field);
        assert.ok(Buffer.byteLength(first.text, "utf8") <= 64 * 1024, field);
        assert.equal(first.body.total, [...value].length, field);
        assert.equal(first.body.chunk, [...value].slice(0, 10_000).join(""), field);
        assert.equal(first.body.nextOffset, 10_000, field);
        assert.equal(await readPayload(id, field), value, field + " exact round trip");
      }
    } finally {
      sqlite.prepare("DELETE FROM audit_logs WHERE id = ?").run(id);
    }
  });

  test("S2 integrity: audit payload fails closed with 503 on non-TEXT or NUL-containing payload columns", async () => {
    const id = "a-payload-non-text-or-nul";
    ins("audit_logs", {
      id, table_name: "corrupt", target_id: "payload-guard", operation: "UPDATE",
      actor_user_id: "u_carol", created_at: T0 + 9001,
      before_json: Buffer.from("secret-blob"),
      after_json: "prefix\u0000suffix",
      inverse_patch_json: Buffer.from([0xff, 0xfe, 0x00]),
    });
    try {
      for (const field of ["before", "after", "inverse"]) {
        const res = await call("/api/admin-read/audit/" + id + "/payload/" + field + "?offset=0", ADMIN);
        assert.equal(res.status, 503, field);
        assert.deepEqual(res.body, { error: "unavailable" }, field);
        assert.equal(res.stats.statements, 2, field);
        assert.equal(res.stats.writes, 0, field);
      }
    } finally {
      sqlite.prepare("DELETE FROM audit_logs WHERE id = ?").run(id);
    }
  });

  test("S2 budget: audit payload out-of-range offsets cannot wrap the SQLite substr start", async () => {
    const id = "a-payload-offset-bound";
    const values = { before: "abcdef", after: "あ🚀z".repeat(4_001), inverse: "" };
    ins("audit_logs", {
      id, table_name: "huge", target_id: "offset-bound", operation: "UPDATE",
      actor_user_id: "u_carol", created_at: T0 + 9002,
      before_json: values.before, after_json: values.after, inverse_patch_json: values.inverse,
    });
    try {
      for (const [field, value] of Object.entries(values)) {
        const chars = [...value];
        for (const offset of new Set([0, 1, 9_999, 10_000, chars.length, chars.length + 1,
          2_147_483_646, 2_147_483_647, 2_147_483_648,
          4_294_967_293, 4_294_967_294, 4_294_967_295, 4_294_967_296, 4_294_967_297,
          8_589_934_591, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER])) {
          const d1 = createD1(sqlite);
          const prepare = d1.prepare;
          const starts = [];
          d1.prepare = sql => {
            const stmt = prepare(sql);
            if (sql.includes(" AS total, substr(")) {
              const bind = stmt.bind;
              stmt.bind = (...args) => { starts.push(args[0]); return bind(...args); };
            }
            return stmt;
          };
          const r = await call("/api/admin-read/audit/" + id + "/payload/" + field + "?offset=" + offset, ADMIN, { d1 });
          assert.equal(r.status, 200, field + ":" + offset);
          assert.equal(r.headers.get("cache-control"), "private, no-store");
          assert.equal(r.stats.statements, 2);
          assert.equal(r.stats.writes, 0);
          // Assert the bind independently of the local SQLite version: newer
          // engines can already return empty for a large start.
          assert.deepEqual(starts, [Math.min(offset, 2_147_483_646) + 1]);
          assert.deepEqual(r.body, {
            field, total: chars.length, offset,
            chunk: chars.slice(offset, offset + 10_000).join(""),
            nextOffset: chars.length - offset > 10_000 ? offset + 10_000 : null,
          });
          assert.ok(Buffer.byteLength(r.text, "utf8") <= 64 * 1024);
        }
      }
    } finally {
      sqlite.prepare("DELETE FROM audit_logs WHERE id = ?").run(id);
    }
  });

  test("T02 audit restore history equals CURRENT (newest first, join to audit target, missing log -> null)", async () => {
    const r = await get("/audit/restore");
    assert.deepEqual(r.body, await refAuditRestore());
    assert.deepEqual(r.body.runs.map((x) => x.id), ["rr2", "rr3", "rr1"]);
    assert.equal(r.body.runs[0].log, null);
  });

  test("MIG-0626 staged restore-history page admits a bounded contiguous prefix without losing ordinary rows", async () => {
    const { STAGED_AUDIT_RESTORE_PAGE_SQL, STAGED_RESTORE_PAGE_WEIGHT_LIMIT } =
      await import("../src/routes/adminRead/audit.ts");
    const db = createSqlite();
    try {
      insert(db, "audit_logs", {
        id: "linked", table_name: "videos", target_id: "v1", operation: "UPDATE",
        actor_user_id: "u_carol", created_at: T0,
      });
      const put = db.prepare(
        "INSERT INTO audit_restore_runs (id,audit_log_id,status,executed_at,executed_by_user_id,reason,error_message) VALUES (?,?,?,?,?,?,?)",
      );
      const query = db.prepare(STAGED_AUDIT_RESTORE_PAGE_SQL);
      // Keep the mounted CURRENT ordering expression and limit as the oracle.
      // Do not accidentally redefine which rows appear at a tied 50-row boundary.
      const current = db.prepare(`SELECT r.id AS id, r.audit_log_id AS audit_log_id, r.status AS status,
        r.executed_at AS executed_at, r.executed_by_user_id AS executed_by_user_id,
        r.reason AS reason, r.error_message AS error_message, a.table_name AS log_table_name,
        a.target_id AS log_target_id
        FROM (SELECT * FROM audit_restore_runs ORDER BY executed_at DESC LIMIT ?) r
        LEFT JOIN audit_logs a ON a.id = r.audit_log_id ORDER BY r.executed_at DESC`);
      const toDto = ({ log_table_name, log_target_id, ...run }) => ({
        ...run,
        log: log_table_name != null && log_target_id != null
          ? { table_name: log_table_name, target_id: log_target_id } : null,
      });
      const error = (message) => JSON.stringify({ code: "failure", message });
      const shapes = [
        ["a".repeat(500), null],
        ["日".repeat(500), null],
        ["😀".repeat(250), null],
        ["\u0001".repeat(500), null],
        ["a".repeat(500), error("x".repeat(1000))],
        ["日".repeat(500), error("界".repeat(1000))],
        ["\u0001".repeat(500), error("\u0002".repeat(1000))],
      ];
      for (const [reason, errorMessage] of shapes) {
        for (const count of [0, 1, 10, 20, 30, 40, 50, 60]) {
          for (const tied of [false, true, "all"]) {
            db.exec("DELETE FROM audit_restore_runs");
            const expected = [];
            const insertionOrder = Array.from({ length: count }, (_, i) => i);
            // IDs deliberately do not follow rowid order for tied timestamps.
            if (tied) insertionOrder.sort((a, b) => a * 17 % 61 - b * 17 % 61);
            for (const i of insertionOrder) {
              const id = "run-" + String(i).padStart(3, "0");
              const audit_log_id = i % 2 ? "gone" : "linked";
              const status = errorMessage === null ? "success" : "failed";
              const executed_at = T0 + (tied === "all" ? 0 : tied ? Math.floor(i / 3) : i);
              put.run(id, audit_log_id, status, executed_at, "u_carol", reason, errorMessage);
              expected.push({
                id, audit_log_id, status, executed_at, executed_by_user_id: "u_carol",
                reason, error_message: errorMessage,
                log: audit_log_id === "linked" ? { table_name: "videos", target_id: "v1" } : null,
              });
            }
            const byId = new Map(expected.map((row) => [row.id, row]));
            const reference = current.all(50).map(toDto);
            assert.equal(reference.length, Math.min(count, 50));
            for (const row of reference) assert.deepEqual(canon(row), byId.get(row.id));
            expected.splice(0, expected.length, ...reference);
            const received = [];
            let offset = 0;
            let pageCount = 0;
            do {
              const [header, ...rows] = query.all(offset, offset);
              assert.equal(header.kind, 0);
              assert.equal(header.rn, 0);
              assert.equal(header.total, expected.length);
              if (offset < expected.length) {
                assert.ok(header.first_weight <= STAGED_RESTORE_PAGE_WEIGHT_LIMIT);
                assert.ok(rows.length > 0);
              } else {
                assert.equal(header.first_weight, null);
                assert.equal(rows.length, 0);
              }
              assert.deepEqual(rows.map((row) => row.rn),
                Array.from({ length: rows.length }, (_, i) => offset + i + 1));
              const mapped = rows.map(({ kind, rn, total, first_weight, ...row }) => {
                assert.equal(kind, 1);
                return toDto(row);
              });
              const next = offset + mapped.length;
              assert.ok(Buffer.byteLength(JSON.stringify({
                offset, total: header.total, nextOffset: next < header.total ? next : null, runs: mapped,
              }), "utf8") <= 64 * 1024);
              received.push(...mapped);
              offset = next;
              assert.ok(++pageCount <= 51);
            } while (offset < expected.length);
            assert.deepEqual(canon(received), expected);
          }
        }
      }
      // Provisional transport must not silently skip a value it cannot admit.
      for (const reason of ["x".repeat(20_000), "a\u0000b", Buffer.from([1, 2, 3])]) {
        db.exec("DELETE FROM audit_restore_runs");
        put.run("new", "linked", "success", T0 + 2, "u_carol", reason, null);
        put.run("old", "linked", "success", T0 + 1, "u_carol", "ok", null);
        const first = query.all(0, 0);
        assert.equal(first.length, 1);
        assert.equal(first[0].total, 2);
        assert.ok(first[0].first_weight > STAGED_RESTORE_PAGE_WEIGHT_LIMIT);
        assert.equal(query.all(1, 1)[1].id, "old");
      }
      db.exec("DELETE FROM audit_restore_runs");
      put.run("new", "linked", "success", T0 + 3, "u_carol", "ok", null);
      put.run("huge", "linked", "success", T0 + 2, "u_carol", "x".repeat(20_000), null);
      put.run("old", "linked", "success", T0 + 1, "u_carol", "ok", null);
      assert.deepEqual(query.all(0, 0).map((row) => row.id), [null, "new"]);
      assert.equal(query.all(1, 1).length, 1);
      assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    } finally {
      db.close();
    }
  });

  // ---------------- ops ----------------
  test("T02 notifications equals CURRENT for every filter (rows, recipients, counts, unhealthy leases)", async () => {
    for (const sp of [
      {}, { status: "pending" }, { status: "processing" }, { status: "failed" }, { status: "sent" }, { status: "cancelled" }, { status: "bogus" },
      { type: "video_approved" }, { event: "ev1" }, { q: "findme" }, { cat: "video" }, { cat: "slot" }, { cat: "x_id" }, { cat: "system" },
      { cat: "unknown" }, { cat: "event" }, { cat: "chapter" }, { cat: "announcement" }, { cat: "moderation" }, { cat: "bogus" },
      { status: "failed", cat: "system", event: "ev1" },
    ]) {
      const query = new URLSearchParams(sp).toString();
      const r = await get(`/ops/notifications${query ? `?${query}` : ""}`);
      assert.deepEqual(r.body, await refNotifications(sp), JSON.stringify(sp));
    }
    const base = (await get("/ops/notifications")).body;
    assert.equal(base.rows.length, 100);
    assert.deepEqual(base.counts, { pending: 2, processing: 3, failed: 1, deadLetter: 1, unhealthyLease: 2 });

    // CURRENT recipient lookup filters Boolean IDs before querying users.
    // A legacy empty ID remains in the outbox DTO, but has no recipient lookup.
    sqlite.exec("SAVEPOINT notification_empty_recipient_parity");
    try {
      ins("user", { id: "", name: "empty-id name", discord_id: "empty-id-discord",
        is_notification_enabled: 0, created_at: T0 });
      const type = "video_empty_recipient_probe";
      notif("empty-recipient-probe", type, "sent", { at: T0+20003, event: "ev5", recipient: "" });
      notif("valid-recipient-probe", type, "sent", { at: T0+20002, event: "ev5", recipient: "u_alice" });
      notif("null-recipient-probe", type, "sent", { at: T0+20001, event: "ev5", recipient: null });
      const sp = { status: "sent", type, event: "ev5" };
      for (const name of ["empty-id name", "界".repeat(20_000)]) {
        sqlite.prepare('UPDATE "user" SET name=? WHERE id=?').run(name, "");
        const d1 = createD1(sqlite);
        const prepare = d1.prepare;
        const receipts = [];
        d1.prepare = (sql) => {
          const stmt = prepare(sql);
          const bind = stmt.bind;
          stmt.bind = (...args) => {
            const bound = bind(...args);
            const all = bound.all;
            bound.all = async () => {
              const result = await all();
              if (sql.includes("AS __payload_admitted")) receipts.push(result.results);
              return result;
            };
            return bound;
          };
          return stmt;
        };
        const r = await get("/ops/notifications?" + new URLSearchParams(sp), { d1 });
        assert.equal(r.status, 200);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(r.body, await refNotifications(sp));
        assert.equal(r.body.rows.length, 3);
        assert.equal(r.body.truncated, false);
        assert.equal(r.body.rows[0].recipient_user_id, "");
        assert.equal(r.body.rows[0].recipient, null);
        assert.equal(r.body.rows[1].recipient.userId, "u_alice");
        assert.equal(r.body.rows[2].recipient, null);
        assert.equal(receipts.length, 1);
        const empty = receipts[0].find(row => row.id === "empty-recipient-probe");
        assert.equal(empty.__payload_admitted, 1);
        for (const key of ["r_id", "r_discord_id", "r_name", "r_notifications_enabled"]) {
          assert.equal(empty[key], null, key);
        }
        assert.equal(r.stats.statements, 3);
        assert.equal(r.stats.writes, 0);
        assert.equal(r.stats.batches, 0);
      }
    } finally {
      sqlite.exec("ROLLBACK TO notification_empty_recipient_parity; RELEASE notification_empty_recipient_parity");
    }
  });

  test("MIG-0626 notification filters ignore repeated keys and preserve CURRENT UTF-16 search bounds", async () => {
    const cases = [
      "status=failed&status=pending", "status=failed&status=failed",
      "status=failed&%73tatus=pending", "status=%20failed%20",
      "type=video_approved&type=other", "type=video_approved&type=video_approved",
      "event=ev1&event=ev2", "event=ev1&%65vent=ev1",
      "q=findme&q=other", "q=findme&%71=findme", "q=&q=findme",
      "cat=video&cat=slot", "cat=video&%63at=video", "cat=%20video%20",
      "status=failed&status=pending&cat=system&event=ev1",
      "status=pending&type=video_approved&type=other&cat=video",
      "q=" + encodeURIComponent("a".repeat(99) + "😀"),
      "q=" + encodeURIComponent("a".repeat(98) + "😀"),
      "q=" + encodeURIComponent("あ".repeat(99) + "𠮷"),
      "q=" + encodeURIComponent("😀".repeat(51)),
      "q=" + encodeURIComponent("  " + "a".repeat(99) + "😀" + "  "),
      "q=" + encodeURIComponent("findme" + "あ".repeat(100)),
    ];
    const keys = ["status", "type", "event", "q", "cat"];
    for (const query of cases) {
      const params = new URLSearchParams(query);
      const sp = Object.fromEntries(keys.map(key => {
        const values = params.getAll(key);
        return [key, values.length === 0 ? undefined : values.length === 1 ? values[0] : values];
      }));
      const r = await get("/ops/notifications?" + query);
      assert.equal(r.status, 200, query);
      assert.equal(r.headers.get("cache-control"), "private, no-store", query);
      assert.deepEqual(r.body, await refNotifications(sp), query);
    }

    // An actual matching prefix distinguishes dropping the dangling high
    // surrogate from binding an unintended replacement character.
    const prefix = "z".repeat(99);
    sqlite.exec("SAVEPOINT notification_query_scalar_boundary");
    try {
      const base = sqlite.prepare("SELECT * FROM notification_outbox LIMIT 1").get();
      ins("notification_outbox", { ...base, id: "mig0626-scalar-query-boundary",
        dedupe_key: "mig0626-scalar-query-boundary", payload_json: JSON.stringify({ value: prefix + "tail" }),
        created_at: T0 + 10000 });
      const query = prefix + "😀";
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      const filters = [];
      d1.prepare = (sql) => {
        const stmt = prepare(sql);
        return { ...stmt, bind(...args) {
          if (sql.includes("FROM notification_outbox n")) filters.push(...args.filter(v => typeof v === "string" && v.includes(prefix)));
          return stmt.bind(...args);
        } };
      };
      const r = await call("/api/admin-read/ops/notifications?q=" + encodeURIComponent(query), ADMIN, { d1 });
      assert.equal(r.status, 200);
      assert.equal(r.stats.writes, 0);
      assert.equal(r.stats.batches, 0);
      assert.equal(r.stats.statements, 3);
      assert.deepEqual(filters, ["%" + prefix + "%"]);
      assert.deepEqual(r.body, await refNotifications({ q: query }));
      assert.ok(r.body.rows.some(row => row.id === "mig0626-scalar-query-boundary"));
    } finally {
      sqlite.exec("ROLLBACK TO notification_query_scalar_boundary; RELEASE notification_query_scalar_boundary");
    }
  });

  test("MIG-0626 U06: notification payload lower-bound prefix preserves displayed rows and counts", async () => {
    const cap = 48 * 1024;
    const fixtures = [
      ["empty", []],
      ["ordinary", ["{}", "日本語", "🙂"]],
      ["wide first", ["a".repeat(180_000), "{}"]],
      ["wide second", ["{}", "a".repeat(60_000), "{}"]],
      ["wide last_error", ["{}", { payloadText: "{}", errorText: "e".repeat(180_000) }, "{}"]],
      ["wide joined name", ["{}", { payloadText: "{}", recipientName: "n".repeat(180_000) }, "{}"]],
      ["combined text", [{ payloadText: "a".repeat(30_000), errorText: "e".repeat(30_000) }, "{}"]],
      ["wide escaped text", ["{}", { payloadText: "{}", errorText: "\u0001".repeat(12_000) }, "{}"]],
      ["cumulative", Array(20).fill("a".repeat(3000))],
      ["Japanese", Array(12).fill("界".repeat(1800))],
      ["emoji", Array(14).fill("🙂".repeat(1000))],
      ["escaped controls", Array(24).fill("\u0001".repeat(2000))],
      ["NUL prefix", ["{}\0" + "a".repeat(180_000), "{}"]],
      ["leading NUL", ["\0" + "a".repeat(180_000), "{}"]],
      ["BOM then NUL", ["\ufeff\0" + "a".repeat(180_000), "{}"]],
      ["wide before NUL", ["a".repeat(60_000) + "\0tail", "{}"]],
      ["wide multibyte before NUL", ["{}", "界".repeat(20_000) + "\0tail", "{}"]],
      ["BOM before wide NUL", ["\ufeff" + "a".repeat(60_000) + "\0tail", "{}"]],
      ["BOM boundary", ["\ufeff" + "a".repeat(cap), "{}"]],
      ["malformed UTF-8 TEXT", [{ rawText: Buffer.alloc(20_000, 0x80) }]],
      ["BLOB", [Buffer.alloc(20_000, 0x61)]],
      ["LIMIT", Array.from({length:110},(_,i)=>String(i))],
    ];
    const columns = ["id","type","status","payload_json","event_id","recipient_user_id","attempt_count","next_attempt_at","created_at","last_error","dedupe_key","r_id","r_discord_id","r_name","r_notifications_enabled"];
    for (const [label, values] of fixtures) {
      sqlite.exec("SAVEPOINT notification_payload_prefix");
      try {
        for (const [i, value] of values.entries()) {
          const id = "prefix-probe-" + i;
          notif(id,"video_bulk","sent",{at:T0+10000+values.length-i,event:"ev5",recipient:i%2?"u_alice":null});
          if (value && typeof value === "object" && value.rawText instanceof Buffer) {
            sqlite.prepare("UPDATE notification_outbox SET payload_json=CAST(? AS TEXT) WHERE id=?").run(value.rawText,id);
          } else if (value && typeof value === "object" && typeof value.payloadText === "string") {
            sqlite.prepare("UPDATE notification_outbox SET payload_json=?, last_error=? WHERE id=?")
              .run(value.payloadText,value.errorText ?? null,id);
            if (typeof value.recipientName === "string") {
              sqlite.prepare('UPDATE "user" SET name=? WHERE id=?').run(value.recipientName,"u_alice");
            }
          } else {
            sqlite.prepare("UPDATE notification_outbox SET payload_json=? WHERE id=?").run(value,id);
          }
        }
        const sp={status:"sent",type:"video_bulk",event:"ev5"};
        const reference=await refNotifications(sp);
        let used=0;
        const expected=[];
        for (const entry of reference.rows) {
          const bytes=Buffer.byteLength(JSON.stringify(entry),"utf8");
          if (used+bytes>cap) break;
          used+=bytes;
          expected.push(entry);
        }
        const truncated=expected.length<reference.rows.length;
        const d1=createD1(sqlite);
        const receipts=[];
        const prepare=d1.prepare;
        d1.prepare=(sql)=>{
          const stmt=prepare(sql);
          const bind=stmt.bind;
          stmt.bind=(...args)=>{
            const bound=bind(...args);
            const all=bound.all;
            bound.all=async()=>{
              const result=await all();
              if(sql.includes("AS __payload_admitted")) receipts.push(result.results);
              return result;
            };
            return bound;
          };
          return stmt;
        };
        const stringify = JSON.stringify;
        let oversizedWholeRows = 0;
        let res;
        JSON.stringify = function (value, ...args) {
          const wire = stringify(value, ...args);
          if (typeof value?.id === "string" && value.id.startsWith("prefix-probe-")
            && Object.hasOwn(value, "recipient") && typeof wire === "string"
            && Buffer.byteLength(wire,"utf8") > cap) oversizedWholeRows++;
          return wire;
        };
        try { res=await get("/ops/notifications?"+new URLSearchParams(sp),{d1}); }
        finally { JSON.stringify=stringify; }
        if (label !== "BLOB") assert.equal(oversizedWholeRows,0,label+": no oversized complete string row serialization");
        assert.deepEqual(res.body,{...reference,rows:expected,truncated},label);
        assert.equal(res.stats.statements,3,label);
        assert.equal(res.stats.writes,0,label);
        assert.equal(res.stats.batches,0,label);
        assert.equal(receipts.length,1,label);
        assert.ok(receipts[0].length<=100,label);
        const excluded=receipts[0].filter(row=>row.__payload_admitted===0);
        assert.ok(excluded.length<=1,label);
        if(excluded.length){
          assert.equal(receipts[0].at(-1).__payload_admitted,0,label);
          assert.ok(columns.every(key=>excluded[0][key]===null),label);
        }
        assert.ok(res.body.rows.every(row=>!Object.hasOwn(row,"__payload_admitted")),label);
        if(label==="wide first"){
          assert.equal(receipts[0].length,1,label);
          assert.equal(excluded.length,1,label);
        }
        if(label==="wide second"){
          assert.equal(receipts[0].length,2,label);
          assert.equal(excluded.length,1,label);
        }
        if(["wide last_error","wide joined name","combined text"].includes(label)){
          assert.equal(excluded.length,1,label+": aggregate forwarded-TEXT lower bound must mask the first excluded row");
          assert.equal(receipts[0].at(-1).__payload_admitted,0,label);
          assert.ok(columns.every(key=>excluded[0][key]===null),label);
          assert.equal(res.body.truncated,true,label);
          assert.equal(res.body.rows.length,label==="combined text"?0:1,label);
        }
        if(["wide before NUL","wide multibyte before NUL","BOM before wide NUL"].includes(label)){
          assert.equal(excluded.length,1,label+": count only the proven bytes before the first NUL");
          assert.equal(receipts[0].at(-1).__payload_admitted,0,label);
          assert.ok(columns.every(key=>excluded[0][key]===null),label);
          assert.equal(res.body.truncated,true,label);
          assert.equal(res.body.rows.length,label==="wide multibyte before NUL"?1:0,label);
        }
        if(["NUL prefix","leading NUL","BOM then NUL"].includes(label)){
          assert.equal(excluded.length,0,label+": bytes after NUL must not cause early exclusion");
        }
        if(label==="wide escaped text"){
          assert.equal(excluded.length,0,label+": raw-byte lower bound cannot see JSON escape expansion");
          assert.equal(res.body.truncated,true,label);
          assert.equal(res.body.rows.length,1,label);
        }
        if(label==="cumulative"){
          assert.equal(excluded.length,1,label);
          const admitted=receipts[0].filter(row=>row.__payload_admitted===1);
          const lowerBytes=admitted.reduce((sum,row)=>sum+columns.reduce((n,key)=>{
            const value=row[key];
            if(typeof value!=="string" || value.includes(String.fromCharCode(0))) return n;
            return n+Buffer.byteLength(value,"utf8")-(value.charCodeAt(0)===0xfeff?3:0);
          },0),0);
          assert.ok(admitted.length>0,label);
          assert.ok(lowerBytes<=cap,label);
        }
        // Lower-bound optimization is deliberately not a hard provider-wire cap:
        // malformed TEXT may expand on replacement decoding and BLOB is unbounded.
        // The exact JS DTO budget must still reject both without changing CURRENT output.
        if(label==="malformed UTF-8 TEXT" || label==="BLOB"){
          assert.equal(receipts[0].length,1,label);
          assert.equal(receipts[0][0].__payload_admitted,1,label);
          assert.ok(Buffer.byteLength(JSON.stringify(receipts[0][0].payload_json),"utf8")>cap,label);
          assert.deepEqual(res.body.rows,[],label);
          assert.equal(res.body.truncated,true,label);
        }
      } finally {
        sqlite.exec("ROLLBACK TO notification_payload_prefix; RELEASE notification_payload_prefix");
      }
    }
  });

  test("T05 notifications: a failing list/count query degrades like CURRENT (200, empty rows, fixed error code)", async () => {
    const d1 = createD1(sqlite);
    const prepare = d1.prepare;
    d1.prepare = (text) => {
      if (/FROM notification_outbox n/.test(text)) throw new Error("secret-internal");
      return prepare(text);
    };
    const r = await call("/api/admin-read/ops/notifications", ADMIN, { d1 });
    assert.equal(r.status, 200);
    assert.equal(r.body.error, "query_failed");
    assert.deepEqual(r.body.rows, []);
    assert.doesNotMatch(r.text, /secret-internal/);

    // The aggregate SELECT has one row even with no matching records.
    // An incomplete provider success must not masquerade as a healthy zero.
    const fixture = createSqlite();
    seed(fixture);
    let getterCalls = 0;
    try {
      fixture.exec("DELETE FROM notification_outbox");
      const request = async (mutate = row => row) => {
        const d1 = createD1(fixture);
        const prepare = d1.prepare;
        let captured, boundNow, calls = 0;
        d1.prepare = sql => {
          const stmt = prepare(sql);
          if (!sql.includes("AS unhealthy") || !sql.includes("WITH counts AS MATERIALIZED")) return stmt;
          const wrap = bound => ({
            ...bound,
            bind: (...args) => {
              assert.equal(args.length, 1);
              boundNow = args[0];
              return wrap(bound.bind(...args));
            },
            async first() {
              captured = await bound.first();
              calls++;
              return mutate(captured);
            },
          });
          return wrap(stmt);
        };
        const response = await get("/ops/notifications", { d1 });
        assert.equal(calls, 1);
        assert.equal(response.stats.statements, 3);
        assert.equal(response.stats.batches, 0);
        return { response, captured, boundNow };
      };
      const zeros = { pending: 0, processing: 0, failed: 0, deadLetter: 0, unhealthyLease: 0 };
      const empty = await request();
      assert.deepEqual(empty.captured, {
        pending: null, processing: null, failed: null, dead_letter: null, unhealthy: 0,
      });
      assert.equal(empty.response.body.error, null);
      assert.deepEqual(empty.response.body.counts, zeros);
      assert.deepEqual(empty.response.body.rows, []);
      // Historical sent/cancelled rows remain visible but do not contribute
      // to the operational aggregate. The WHERE-filtered set is still empty.
      for (const status of ["sent", "cancelled"]) insert(fixture, "notification_outbox", {
        id: "count-" + status, status, type: "video_bulk", payload_json: "{}", recipient_user_id: "u_alice",
        created_at: T0,
      });
      const historical = await request();
      assert.deepEqual(historical.captured, empty.captured);
      assert.equal(historical.response.body.error, null);
      assert.deepEqual(historical.response.body.counts, zeros);
      assert.equal(historical.response.body.rows.length, 2);

      // Verify the indexed per-status aggregates against the previous
      // CURRENT-compatible SUM/COUNT receipt, including the actual bound time.
      const priorAggregate = fixture.prepare(`SELECT
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) AS processing,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'dead_letter' THEN 1 ELSE 0 END) AS dead_letter,
        (SELECT COUNT(*) FROM notification_outbox WHERE status = 'processing'
          AND (lease_expires_at IS NULL OR lease_expires_at <= ?)) AS unhealthy
        FROM notification_outbox WHERE status IN ('pending', 'processing', 'failed', 'dead_letter')`);
      for (const count of [1, 600]) {
        fixture.exec("DELETE FROM notification_outbox");
        const statuses = ["pending", "processing", "failed", "dead_letter", "sent", "cancelled"];
        const leases = [null, 0, 4102444800];
        for (let i = 0; i < count; i++) insert(fixture, "notification_outbox", {
          id: "indexed-count-" + i, status: statuses[i % statuses.length],
          type: "video_bulk", payload_json: "{}", recipient_user_id: "u_alice",
          created_at: T0 + i, lease_expires_at: leases[Math.floor(i / statuses.length) % leases.length],
        });
        const indexed = await request();
        assert.equal(typeof indexed.boundNow, "number");
        assert.deepEqual(indexed.captured, { ...priorAggregate.get(indexed.boundNow) });
        assert.equal(indexed.response.body.error, null);
        assert.deepEqual(indexed.response.body.counts, {
          pending: indexed.captured.pending, processing: indexed.captured.processing,
          failed: indexed.captured.failed, deadLetter: indexed.captured.dead_letter,
          unhealthyLease: indexed.captured.unhealthy,
        });
        assert.equal(indexed.response.stats.writes, 0);
        assert.equal(indexed.response.body.rows.length, Math.min(count, 100));
        assert.equal(indexed.response.body.truncated, false);
      }
      fixture.exec("DELETE FROM notification_outbox");
      for (const [id, status, lease] of [
        ["count-pending", "pending", null],
        ["count-processing", "processing", null],
        ["count-failed", "failed", null],
        ["count-dead", "dead_letter", null],
      ]) insert(fixture, "notification_outbox", {
        id, status, type: "video_bulk", payload_json: "{}", recipient_user_id: "u_alice",
        created_at: T0, lease_expires_at: lease,
      });
      const baseline = await request();
      assert.equal(baseline.response.body.error, null);
      assert.deepEqual(baseline.response.body.counts, {
        pending: 1, processing: 1, failed: 1, deadLetter: 1, unhealthyLease: 1,
      });
      assert.equal(baseline.response.body.rows.length, 4);
      const fields = ["pending", "processing", "failed", "dead_letter", "unhealthy"];
      const bad = [
        () => null, () => ({}), () => [], row => Object.create(row),
        row => ({ ...row, unhealthy: row.processing + 1 }),
        row => ({ ...row, pending: null }),
        () => ({ pending: null, processing: null, failed: null, dead_letter: null, unhealthy: 1 }),
        () => ({ pending: 0, processing: 0, failed: 0, dead_letter: 0, unhealthy: 0 }),
        ...fields.map(key => row => { const copy = { ...row }; delete copy[key]; return copy; }),
        ...fields.map(key => row => Object.defineProperty({ ...row }, key, {
          get() { getterCalls++; return row[key]; },
        })),
        ...["0", true, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(value =>
          row => ({ ...row, pending: value })),
        row => ({ ...row, unhealthy: { valueOf() { getterCalls++; return 0; } } }),
        row => new Proxy(row, { getOwnPropertyDescriptor() { throw new Error("PRIVATE_COUNT_CANARY"); } }),
      ];
      for (const [index, mutate] of bad.entries()) {
        const { response } = await request(mutate);
        assert.equal(response.body.error, "query_failed", "fault " + index);
        assert.deepEqual(response.body.counts, zeros);
        assert.deepEqual(response.body.rows, []);
        assert.equal(response.body.truncated, false);
        assert.doesNotMatch(response.text, /PRIVATE_COUNT_CANARY/);
      }
      // List receipts are an explicit projection, not an arbitrary provider
      // object spread. Unknown properties must not reach the HTTP body.
      const requestList = async (mutate, decorateReceipt = receipt => receipt) => {
        const d1 = createD1(fixture);
        const prepare = d1.prepare;
        let calls = 0;
        d1.prepare = sql => {
          const stmt = prepare(sql);
          if (!sql.includes("AS __payload_admitted")) return stmt;
          const wrap = bound => ({
            ...bound,
            bind: (...args) => wrap(bound.bind(...args)),
            async all() {
              const receipt = await bound.all();
              calls++;
              return decorateReceipt({ ...receipt, results: mutate(receipt.results) });
            },
          });
          return wrap(stmt);
        };
        const response = await get("/ops/notifications", { d1 });
        assert.equal(calls, 1);
        assert.equal(response.stats.statements, 3);
        assert.equal(response.stats.writes, 0);
        assert.equal(response.stats.batches, 0);
        return response;
      };
      const projected = await requestList(rows => rows.map(row => Object.defineProperty({
        ...row, PRIVATE_LIST_CANARY: "PRIVATE_LIST_CANARY",
        toJSON() { getterCalls++; return { leak: "PRIVATE_LIST_CANARY" }; },
      }, "extra", { enumerable: true, get() { getterCalls++; throw new Error("PRIVATE_LIST_CANARY"); } })));
      assert.deepEqual(projected.body, baseline.response.body);
      assert.doesNotMatch(projected.text, /PRIVATE_LIST_CANARY/);
      const nullPrototype = await requestList(rows => rows.map(row => Object.assign(Object.create(null), row)));
      assert.deepEqual(nullPrototype.body, baseline.response.body);
      for (const mutate of [
        row => Object.create(row),
        row => { const copy = { ...row }; delete copy.payload_json; return copy; },
        row => Object.defineProperty({ ...row }, "payload_json", {
          enumerable: true, get() { getterCalls++; return "PRIVATE_LIST_CANARY"; },
        }),
        row => Object.defineProperty({ ...row }, "__payload_admitted", {
          get() { getterCalls++; return 1; },
        }),
        row => new Proxy(row, { getOwnPropertyDescriptor() { throw new Error("PRIVATE_LIST_CANARY"); } }),
        () => null, () => [],
      ]) {
        const refused = await requestList(rows => [rows[0], mutate(rows[1]), ...rows.slice(2)]);
        assert.equal(refused.body.error, "query_failed");
        assert.deepEqual(refused.body.rows, []);
        assert.deepEqual(refused.body.counts, baseline.response.body.counts);
        assert.equal(refused.body.truncated, false);
        assert.doesNotMatch(refused.text, /PRIVATE_LIST_CANARY/);
      }
      // The SQL result is a dense array (at most 100 rows) with at most
      // one final exclusion marker. A provider iterator or a missing slot
      // must not silently turn an unhealthy list into a healthy empty one.
      const iteratorIgnored = await requestList(rows => Object.defineProperty(rows.slice(), Symbol.iterator, {
        get() { getterCalls++; throw new Error("PRIVATE_LIST_CANARY"); },
      }));
      assert.deepEqual(iteratorIgnored.body, baseline.response.body);
      const finalMarker = await requestList(rows => [rows[0], { __payload_admitted: 0 }]);
      assert.deepEqual(finalMarker.body, {
        ...baseline.response.body, rows: baseline.response.body.rows.slice(0, 1), truncated: true,
      });
      const malformedLists = [
        () => ({}),
        () => ({ *[Symbol.iterator]() { getterCalls++; } }),
        rows => Array(101).fill(rows[0]),
        rows => { const copy = rows.slice(); delete copy[1]; return copy; },
        rows => {
          const copy = rows.slice();
          delete copy[1];
          Object.setPrototypeOf(copy, Object.assign(Object.create(Array.prototype), { 1: rows[1] }));
          return copy;
        },
        rows => Object.defineProperty(rows.slice(), "1", {
          get() { getterCalls++; return rows[1]; },
        }),
        rows => [rows[0], { __payload_admitted: 0 }, ...rows.slice(2)],
        () => [{ __payload_admitted: 0 }, { __payload_admitted: 0 }],
      ];
      const assertInvalidList = response => {
        assert.equal(response.status, 200);
        assert.equal(response.body.error, "query_failed");
        assert.deepEqual(response.body.rows, []);
        assert.deepEqual(response.body.counts, baseline.response.body.counts);
        assert.equal(response.body.truncated, false);
        assert.doesNotMatch(response.text, /PRIVATE_LIST_CANARY/);
      };
      for (const mutate of malformedLists) assertInvalidList(await requestList(mutate));
      assertInvalidList(await requestList(rows => rows, receipt => Object.defineProperty(receipt, "results", {
        get() { getterCalls++; return []; },
      })));
      // Diagnostic output is best effort: a broken sink must not turn the
      // established private query_failed response into a framework error.
      const originalError = console.error;
      const diagnostics = [];
      try {
        console.error = (...args) => {
          diagnostics.push(args);
          throw new Error("PRIVATE_DIAGNOSTIC_CANARY");
        };
        const invalid = await request(() => { throw new Error("PRIVATE_PROVIDER_CANARY"); });
        assert.equal(invalid.response.body.error, "query_failed");
        assert.deepEqual(invalid.response.body.counts, zeros);
        assert.deepEqual(invalid.response.body.rows, []);
        assert.equal(invalid.response.body.truncated, false);
        assert.doesNotMatch(invalid.response.text, /PRIVATE_(?:DIAGNOSTIC|PROVIDER)_CANARY/);
        const malformed = await request(() => ({}));
        assert.deepEqual(malformed.response.body, invalid.response.body);
        const valid = await request();
        assert.deepEqual(valid.response.body, baseline.response.body);
        assert.deepEqual(diagnostics, [
          ["[adminRead] notifications query failed"],
          ["[adminRead] notifications query failed"],
        ]);
      } finally {
        console.error = originalError;
      }
      assert.equal(getterCalls, 0);
      const healthy = await request(row => Object.assign(Object.create(null), row));
      assert.deepEqual(healthy.response.body, baseline.response.body);
    } finally {
      fixture.close();
    }
  });

  test("T02 admin top counts equal CURRENT fetchAdminTopSnapshot (one statement); failure -> empty counts (200)", async () => {
    ins("events", { id: "ev-open", title: "Open", visibility_status: "public", entry_start_time: nowS - 100, entry_end_time: nowS + 1000 });
    ins("events", { id: "ev-closed", title: "Closed", visibility_status: "public", entry_start_time: nowS - 100, entry_end_time: nowS - 10 });
    ins("slots", { id: "so1", event_id: "ev-open", status: "reserved", sort_order: 0 });
    ins("slots", { id: "so2", event_id: "ev-open", status: "reserved", sort_order: 1 });
    ins("slots", { id: "so3", event_id: "ev-closed", status: "reserved", sort_order: 0 });
    ins("video_moderation_cases", { id: "mc1", video_id: "va1", case_type: "void", status: "open", due_at: nowS - 5, created_at: T0 });
    ins("video_moderation_cases", { id: "mc2", video_id: "va2", case_type: "void", status: "open", due_at: nowS + 500, created_at: T0 });
    ins("video_moderation_cases", { id: "mc3", video_id: "va3", case_type: "void", status: "open", due_at: null, created_at: T0 });
    sqlite.exec("UPDATE notification_outbox SET processing_started_at = " + (nowS - 3600) + " WHERE id = 'n2'");
    sqlite.exec("DELETE FROM system_settings WHERE id = 'default'");
    ins("system_settings", { id: "default", operation_mode: "maintenance" });
    const r = await get("/ops/top");
    const ref = await fetchAdminTopSnapshot(refDb);
    assert.deepEqual(r.body, canon(ref));
    assert.equal(r.stats.statements, 2);
    assert.ok(r.body.counts.reservedOpenSlots === 2 && r.body.counts.moderationOpen === 3 && r.body.counts.moderationOverdue === 1);
    assert.ok(r.body.counts.notificationStuck >= 1 && r.body.counts.xLinkRequests >= 1);
    assert.equal(r.body.isMaintenance, 1);
    const d1 = createD1(sqlite);
    const prepare = d1.prepare;
    d1.prepare = (text) => {
      if (/pending_videos/.test(text)) throw new Error("secret-internal");
      return prepare(text);
    };
    const failed = await call("/api/admin-read/ops/top", ADMIN, { d1 });
    assert.equal(failed.status, 200);
    assert.equal(failed.body.counts.pendingVideos, 0);
    assert.equal(failed.body.mode, "normal");
    sqlite.exec("DELETE FROM system_settings WHERE id = 'default'");
    ins("system_settings", { id: "default" });
  });

  test("T02 api-endpoints equals CURRENT page queries (enabled events, public events, limit 100)", async () => {
    for (let i = 0; i < 3; i += 1) {
      ins("events", { id: `api-${i}`, title: `Api ${i}`, visibility_status: i === 2 ? "private" : "public", public_api_enabled: i === 0 ? 0 : 1, created_at: T0 + 7000 + i, updated_at: T0 + 8000 + i });
    }
    const enabledRows = await refDb
      .select({ id: S.events.id, event_id: S.events.id, public_api_enabled: S.events.public_api_enabled, updated_at: S.events.updated_at, created_at: S.events.created_at, event_title: S.events.title, event_visibility_status: S.events.visibility_status })
      .from(S.events).where(eq(S.events.public_api_enabled, 1)).orderBy(desc(S.events.updated_at), desc(S.events.created_at)).limit(100);
    const publicEvents = await refDb
      .select({ id: S.events.id, title: S.events.title, enabled: S.events.public_api_enabled })
      .from(S.events).where(eq(S.events.visibility_status, "public")).orderBy(desc(S.events.created_at)).limit(100);
    const r = await get("/api-endpoints");
    assert.deepEqual(r.body, canon({ rows: enabledRows, eventOptions: publicEvents }));
    assert.deepEqual(r.body.rows.map((x) => x.id), ["api-2", "api-1"]);
    assert.equal(r.stats.statements, 2, "session plus one tagged event read");
    assert.equal(r.stats.writes, 0);

    // Independently saturate both lists; overlapping public enabled rows
    // must appear once in each appropriate projection, not be deduplicated
    // across the lists. Preserve the CURRENT predicates and separate LIMITs.
    try {
      for (let i = 0; i < 240; i++) {
        ins("events", {
          id: "api-fused-" + i, title: "作品 " + i,
          visibility_status: i % 3 === 0 ? "private" : "public",
          public_api_enabled: i % 4 === 0 ? 0 : 1,
          created_at: T0 + 20000 + i, updated_at: T0 + 30000 + (239 - i),
        });
      }
      const expectedEnabled = await refDb
        .select({ id: S.events.id, event_id: S.events.id, public_api_enabled: S.events.public_api_enabled, updated_at: S.events.updated_at, created_at: S.events.created_at, event_title: S.events.title, event_visibility_status: S.events.visibility_status })
        .from(S.events).where(eq(S.events.public_api_enabled, 1)).orderBy(desc(S.events.updated_at), desc(S.events.created_at)).limit(100);
      const expectedOptions = await refDb
        .select({ id: S.events.id, title: S.events.title, enabled: S.events.public_api_enabled })
        .from(S.events).where(eq(S.events.visibility_status, "public")).orderBy(desc(S.events.created_at)).limit(100);
      const full = await get("/api-endpoints");
      assert.deepEqual(full.body, canon({ rows: expectedEnabled, eventOptions: expectedOptions }));
      assert.equal(full.body.rows.length, 100);
      assert.equal(full.body.eventOptions.length, 100);
      assert.ok(full.body.rows.some(row => row.event_visibility_status === "private"));
      assert.ok(full.body.eventOptions.some(row => row.enabled === 0));
      assert.equal(full.stats.statements, 2);
      assert.equal(full.stats.writes, 0);
    } finally {
      sqlite.exec("DELETE FROM events WHERE id LIKE 'api-fused-%'");
    }
  });


  test("MIG-0626 U06 staged API endpoint lists use lossless bounded BLOB receipts", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { STAGED_API_ENDPOINTS_BOUNDED_SQL, decodeApiEndpointsReceipt } = await import("../src/routes/adminRead/settings.ts");
    const fixture = new DatabaseSync(":memory:");
    try {
      fixture.exec("CREATE TABLE events(id TEXT PRIMARY KEY, title TEXT, public_api_enabled INTEGER, updated_at INTEGER, created_at INTEGER, visibility_status TEXT)");
      const insert = fixture.prepare("INSERT INTO events VALUES (?,?,?,?,?,?)");
      const query = fixture.prepare(STAGED_API_ENDPOINTS_BOUNDED_SQL);
      const before = fixture.prepare(`WITH enabled AS MATERIALIZED (
  SELECT id, public_api_enabled, updated_at, created_at, title, visibility_status
  FROM events WHERE public_api_enabled = 1
  ORDER BY updated_at DESC, created_at DESC LIMIT ?
), options AS MATERIALIZED (
  SELECT id, title, public_api_enabled, created_at FROM events
  WHERE visibility_status = 'public' ORDER BY created_at DESC LIMIT ?
)
SELECT -1 AS kind, NULL AS id, NULL AS title, NULL AS public_api_enabled,
  NULL AS updated_at, NULL AS created_at, NULL AS visibility_status,
  (SELECT count(*) FROM enabled) AS enabled_count, (SELECT count(*) FROM options) AS option_count
UNION ALL
SELECT 0 AS kind, id, title, public_api_enabled, updated_at, created_at, visibility_status, NULL, NULL FROM enabled
UNION ALL
SELECT 1 AS kind, id, title, public_api_enabled, NULL, created_at, NULL, NULL, NULL FROM options
ORDER BY kind, updated_at DESC, created_at DESC`);
      const bytes = value => Buffer.byteLength(JSON.stringify(value), "utf8");
      const dto = rows => ({
        rows: rows.filter(row => row.kind === 0).map(row => ({
          id: row.id, event_id: row.id, public_api_enabled: row.public_api_enabled,
          updated_at: row.updated_at, created_at: row.created_at, event_title: row.title,
          event_visibility_status: row.visibility_status,
        })),
        eventOptions: rows.filter(row => row.kind === 1).map(row => ({
          id: row.id, title: row.title, enabled: row.public_api_enabled,
        })),
      });
      const rawBytes = rows => rows.reduce((total, row) => total +
        ["id", "title", "visibility_status"].reduce((sum, key) =>
          sum + (row[key] === null ? 0 : Buffer.byteLength(row[key], "utf8")), 0), 0);
      const blobBytes = value => value === null ? 0 : value.byteLength;
      for (const [count, glyph, repeat, fits] of [
        [0,"",0,true], [2,"日",5,true], [240,"日",5,true],
        [240,"日",100,false], [240,"😀",100,false], [240,"\u0001",100,false],
        [2,"x",50000,false], [240,"\"",5,true], [240,"\\",5,true],
      ]) {
        fixture.exec("DELETE FROM events");
        for (let i = 0; i < count; i++) insert.run("api-" + String(i).padStart(3,"0"),
          glyph.repeat(repeat), i % 4 ? 1 : 0, 1700000000 + count - i,
          1700000000 + i, i % 3 ? "public" : "private");
        const expected = before.all(100,100);
        const raw = query.all(100,100);
        const decoded = decodeApiEndpointsReceipt(raw);
        if (fits) {
          assert.ok(decoded);
          assert.deepEqual(decoded, dto(expected));
          assert.equal(raw[0].total_raw_bytes, rawBytes(expected));
          assert.ok(bytes(expected) <= 48 * 1024);
          assert.ok(bytes(dto(expected)) <= 64 * 1024);
        } else {
          assert.ok(bytes(expected) > 48 * 1024 || bytes(dto(expected)) > 64 * 1024);
          assert.equal(raw.length, 1);
          assert.equal(raw[0].enabled_count, -1);
          assert.equal(raw[0].title, null);
          assert.equal(raw[0].total_raw_bytes, null);
          assert.equal(decoded, null);
        }
      }
      // Exercise the exact SQL reservations independently: one private enabled
      // event avoids the second list; the enabled DTO duplicates the ID.
      const selectedEstimate = selected => bytes(selected) + 1;
      const dtoEstimate = selected => bytes(dto(selected)) + 1;
      const single = (id, title) => {
        fixture.exec("DELETE FROM events");
        insert.run(id, title, 1, 1700000000, 1700000001, "private");
        return before.all(100, 100);
      };
      const base = single("i", "");
      const d1Base = selectedEstimate(base);
      const dtoBase = dtoEstimate(base);
      const assertBoundary = (expected, fits) => {
        const raw = query.all(100, 100);
        const decoded = decodeApiEndpointsReceipt(raw);
        if (fits) {
          assert.ok(decoded);
          assert.deepEqual(decoded, dto(expected));
          assert.equal(raw[0].total_raw_bytes, rawBytes(expected));
          assert.ok(bytes(expected) <= 48 * 1024);
          assert.ok(bytes(dto(expected)) <= 64 * 1024);
        } else {
          assert.equal(raw.length, 1);
          assert.equal(raw[0].kind, -1);
          assert.equal(raw[0].enabled_count, -1);
          assert.equal(raw[0].id, null);
          assert.equal(raw[0].total_raw_bytes, null);
          assert.equal(decoded, null);
        }
      };
      for (const delta of [-2, -1, 0, 1, 2]) {
        const target = 48 * 1024 + delta;
        const expected = single("i", "x".repeat(target - d1Base));
        assert.equal(selectedEstimate(expected), target);
        assert.ok(dtoEstimate(expected) < 64 * 1024);
        assertBoundary(expected, delta <= 0);
      }
      for (const delta of [-2, -1, 0, 1, 2]) {
        const target = 64 * 1024 + delta;
        const remaining = target - dtoBase;
        const expected = single("i" + "x".repeat(Math.floor(remaining / 2)), "x".repeat(remaining % 2));
        assert.equal(dtoEstimate(expected), target);
        assert.ok(selectedEstimate(expected) < 48 * 1024);
        assertBoundary(expected, delta <= 0);
      }
      for (const mutate of ["title = CAST(x'610062' AS TEXT)", "title = x'FF'", "created_at = 'bad'"]) {
        fixture.exec("DELETE FROM events");
        insert.run("id","title",1,1700000000,1700000001,"public");
        fixture.exec("UPDATE events SET " + mutate);
        const raw = query.all(100,100);
        assert.equal(raw.length, 1);
        assert.equal(raw[0].enabled_count, -1);
        assert.equal(raw[0].total_raw_bytes, null);
        assert.equal(decodeApiEndpointsReceipt(raw), null);
      }
      // The BLOB projection preserves malformed SQLite TEXT exactly; strict
      // UTF-8 decoding refuses it instead of accepting a provider replacement.
      for (const [column, hex] of [
        ["id", "80"], ["title", "C328"], ["visibility_status", "F09F"],
        ["id", "C0AF"], ["title", "EDA080"], ["visibility_status", "F4908080"],
      ]) {
        fixture.exec("DELETE FROM events");
        insert.run("api-utf8", "title", 1, 1700000000, 1700000001, "public");
        fixture.exec(`UPDATE events SET ${column}=CAST(X'${hex}' AS TEXT)`);
        const raw = query.all(100,100);
        const selected = raw.find(row => row.kind === 0);
        assert.ok(selected);
        assert.ok(selected[column] instanceof Uint8Array);
        assert.equal(Buffer.from(selected[column]).toString("hex").toUpperCase(), hex);
        const observedRawBytes = raw.filter(row => row.kind !== -1).reduce((sum, row) =>
          sum + blobBytes(row.id) + blobBytes(row.title) + blobBytes(row.visibility_status), 0);
        assert.equal(raw[0].total_raw_bytes, observedRawBytes);
        assert.equal(decodeApiEndpointsReceipt(raw), null);
        const withoutRawHeader = raw.map(({ total_raw_bytes: _raw, ...row }) => row);
        assert.equal(decodeApiEndpointsReceipt(withoutRawHeader), null);
        const replacementDecoded = raw.map(row => ({
          ...row,
          id: row.id === null ? null : new TextDecoder("utf-8").decode(row.id),
          title: row.title === null ? null : new TextDecoder("utf-8").decode(row.title),
          visibility_status: row.visibility_status === null ? null : new TextDecoder("utf-8").decode(row.visibility_status),
        }));
        assert.equal(decodeApiEndpointsReceipt(replacementDecoded), null);
      }
      // A genuine BOM, U+FFFD and astral character remain valid and lossless.
      fixture.exec("DELETE FROM events");
      insert.run("\uFEFFapi-😀", "\uFFFD title", 1, 1700000000, 1700000001, "public");
      const expectedUnicode = before.all(100,100);
      const rawUnicode = query.all(100,100);
      const decodedUnicode = decodeApiEndpointsReceipt(rawUnicode);
      assert.ok(decodedUnicode);
      assert.deepEqual(decodedUnicode, dto(expectedUnicode));
      assert.equal(decodedUnicode.rows[0].id, "\uFEFFapi-😀");
      assert.equal(decodedUnicode.rows[0].event_title, "\uFFFD title");
      const toArrayBuffer = value => value === null ? null :
        value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
      const arrayBufferReceipt = rawUnicode.map(row => ({
        ...row,
        id: toArrayBuffer(row.id),
        title: toArrayBuffer(row.title),
        visibility_status: toArrayBuffer(row.visibility_status),
      }));
      assert.deepEqual(decodeApiEndpointsReceipt(arrayBufferReceipt), decodedUnicode);
      // The staged receipt's declared raw-byte total must match across both
      // lists, regardless of the supported BLOB representation.
      for (const receipt of [rawUnicode, arrayBufferReceipt]) {
        const total = receipt[0].total_raw_bytes;
        for (const delta of [-1, 0, 1]) {
          const adjusted = receipt.map((row, index) =>
            index === 0 ? { ...row, total_raw_bytes: total + delta } : row);
          assert.deepEqual(decodeApiEndpointsReceipt(adjusted),
            delta === 0 ? decodedUnicode : null);
        }
      }
    } finally { fixture.close(); }
  });

  test("MIG-0626 U06: fused API endpoint lists reject incomplete receipts and preserve empty projections", async () => {
    const d1Request = async (mutate = rows => rows) => {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      let captured;
      d1.prepare = statement => {
        if (!statement.includes("WITH enabled AS MATERIALIZED")) return prepare(statement);
        const wrap = stmt => ({
          ...stmt,
          bind: (...args) => wrap(stmt.bind(...args)),
          async all() {
            const receipt = await stmt.all();
            captured = receipt.results;
            return { ...receipt, results: mutate(captured.map(row => ({ ...row }))) };
          },
        });
        return wrap(prepare(statement));
      };
      const response = await call("/api/admin-read/api-endpoints", ADMIN, { d1 });
      assert.equal(response.stats.statements, 2);
      assert.equal(response.stats.writes, 0);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      return { response, captured };
    };
    const baseline = await d1Request();
    assert.equal(baseline.response.status, 200);
    const head = baseline.captured[0];
    assert.equal(head.kind, -1);
    assert.equal(head.enabled_count, baseline.response.body.rows.length);
    assert.equal(head.option_count, baseline.response.body.eventOptions.length);
    assert.ok(head.enabled_count >= 2 && head.option_count >= 1);
    let getters = 0;
    for (const corrupt of [
      rows => [],
      rows => rows.slice(1),
      rows => rows.slice(0, -1),
      rows => [...rows, rows.at(-1)],
      rows => rows.map((row, i) => i === 0 ? { ...row, enabled_count: "2" } : row),
      rows => rows.map((row, i) => i === 0 ? { ...row, option_count: 101 } : row),
      rows => rows.map((row, i) => i === 1 ? { ...row, kind: 1 } : row),
      rows => rows.map((row, i) => i === 2 ? { ...row, id: rows[1].id } : row),
      rows => rows.map((row, i) => i === 1 ? { ...row, public_api_enabled: 0 } : row),
      rows => rows.map((row, i) => i === 1 ? { ...row, updated_at: null } : row),
      rows => rows.map((row, i) => i === 1 ? Object.create(row) : row),
      rows => rows.map((row, i) => i === 1 ? Object.defineProperty(row, "title", { get() { getters++; return "bad"; } }) : row),
      rows => { delete rows[1]; return rows; },
      ...[0, 1].flatMap(index => [
        rows => {
          const value = rows[index];
          Object.defineProperty(rows, String(index), { get() { getters++; return value; } });
          return rows;
        },
        rows => {
          const value = rows[index];
          delete rows[index];
          Object.setPrototypeOf(rows, Object.assign(Object.create(Array.prototype), { [index]: value }));
          return rows;
        },
      ]),
      rows => new Proxy(rows, { getOwnPropertyDescriptor() { throw new Error("private-receipt-trap"); } }),
    ]) {
      const { response } = await d1Request(corrupt);
      assert.equal(response.status, 503, response.text);
      assert.deepEqual(response.body, { error: "unavailable" });
    }
    assert.equal(getters, 0);
    const cleanDescriptorReceipt = await d1Request(rows => new Proxy(rows, {
      get() { getters++; throw new Error("private-receipt-get"); },
    }));
    assert.equal(cleanDescriptorReceipt.response.status, 200);
    assert.deepEqual(cleanDescriptorReceipt.response.body, baseline.response.body);
    assert.equal(getters, 0);
    // Explicit empty receipt is valid; a missing header is not. The
    // receipt override here tests the decoder, not an empty database.
    const empty = await d1Request(rows => [{ ...rows[0], enabled_count: 0, option_count: 0 }]);
    assert.equal(empty.response.status, 200);
    assert.deepEqual(empty.response.body, { rows: [], eventOptions: [] });
  });

  test("T02 youtube quota equals CURRENT page maths (env fallback, stored row, bad env, query failure)", async () => {
    const policy = await import("../../../src/lib/youtube/quotaPolicy.ts");
    const refQuota = async (raw) => {
      const now = Math.floor(Date.now() / 1000);
      const quotaDay = policy.youtubeQuotaDay(new Date(now * 1_000));
      const configuredFallback = policy.resolveYoutubeDailyQuotaUnits(raw);
      const budgetFallback = policy.youtubeDailyBudgetUnits(raw);
      const row = sqlite.prepare("SELECT used_units, limit_units, updated_at FROM external_api_quota_usage WHERE provider = ?1 AND quota_day = ?2 LIMIT 1").get(policy.YOUTUBE_PROVIDER_KEY, quotaDay) ?? null;
      const rowBudget = Number(row?.limit_units ?? 0);
      const budgetUnits = rowBudget > 0 ? rowBudget : budgetFallback;
      const configuredUnits = rowBudget > 0 ? Math.ceil((rowBudget * 100) / policy.YOUTUBE_TARGET_USAGE_PERCENT) : configuredFallback;
      const usedUnits = Math.max(0, Number(row?.used_units ?? 0));
      return canon({
        quotaDay, configuredUnits, budgetUnits, usedUnits, remainingUnits: Math.max(0, budgetUnits - usedUnits),
        usagePercent: budgetUnits > 0 ? Math.min(100, Math.round((usedUnits / budgetUnits) * 1_000) / 10) : 0,
        updatedAt: row?.updated_at ?? null, error: null,
      });
    };
    const fetchQuota = async (env) => {
      const r = await call("/api/admin-read/ops/youtube-quota", ADMIN, { env });
      assert.equal(r.status, 200);
      assert.equal(r.stats.statements, 2);
      return r.body;
    };
    for (const raw of [undefined, "20000", "50", "abc", "10000001", "20000oops", "20000.5", "2e4", "20000\n1", "00020000", "999999999999999999999999999999999"]) {
      assert.deepEqual(await fetchQuota({ YOUTUBE_DAILY_QUOTA_LIMIT: raw }), await refQuota(raw), String(raw));
    }
    // The admin read-only summary must not report an inflated budget for malformed settings.
    for (const raw of ["20000oops", "20000.5", "2e4"]) {
      const data = await fetchQuota({ YOUTUBE_DAILY_QUOTA_LIMIT: raw });
      assert.equal(data.configuredUnits, 10_000, raw);
      assert.equal(data.budgetUnits, 8_000, raw);
    }
    const day = policy.youtubeQuotaDay(new Date());
    ins("external_api_quota_usage", { provider: "youtube", quota_day: day, used_units: 1234, limit_units: 8000, updated_at: T0 });
    assert.deepEqual(await fetchQuota({ YOUTUBE_DAILY_QUOTA_LIMIT: "20000" }), await refQuota("20000"));
    assert.equal((await fetchQuota({})).usedUnits, 1234);
    const d1 = createD1(sqlite);
    const prepare = d1.prepare;
    d1.prepare = (text) => {
      if (/external_api_quota_usage/.test(text)) throw new Error("secret-internal");
      return prepare(text);
    };
    const failed = await call("/api/admin-read/ops/youtube-quota", ADMIN, { d1 });
    assert.equal(failed.status, 200);
    assert.equal(failed.body.error, "query_failed");
    assert.equal(failed.body.usedUnits, 0);
    assert.doesNotMatch(failed.text, /secret-internal/);
  });


  test("MIG-0626 youtube quota observes Pacific midnight and DST without mixing daily rows", async () => {
    // Explicit UTC instants, not the host machine's timezone or current date.
    const cases = [
      ["2024-02-29T07:59:59Z", "2024-02-28"],
      ["2024-02-29T08:00:00Z", "2024-02-29"],
      ["2024-03-10T07:59:59Z", "2024-03-09"],
      ["2024-03-10T08:00:00Z", "2024-03-10"],
      ["2024-03-10T09:59:59Z", "2024-03-10"],
      ["2024-03-10T10:00:00Z", "2024-03-10"],
      ["2024-03-11T06:59:59Z", "2024-03-10"],
      ["2024-03-11T07:00:00Z", "2024-03-11"],
      ["2024-11-03T06:59:59Z", "2024-11-02"],
      ["2024-11-03T07:00:00Z", "2024-11-03"],
      ["2024-11-03T08:59:59Z", "2024-11-03"],
      ["2024-11-03T09:00:00Z", "2024-11-03"],
      ["2024-11-04T07:59:59Z", "2024-11-03"],
      ["2024-11-04T08:00:00Z", "2024-11-04"],
      ["2025-01-01T07:59:59Z", "2024-12-31"],
      ["2025-01-01T08:00:00Z", "2025-01-01"],
    ];
    const days = [...new Set(cases.map(([, day]) => day))];
    const rows = days.map((quota_day, index) => ({
      provider: "youtube", quota_day, used_units: 123 + index * 101,
      limit_units: 8000 + index * 3, updated_at: T0 + index,
    }));
    const inserted = [];
    const realNow = Date.now;
    try {
      for (const row of rows) {
        ins("external_api_quota_usage", row);
        inserted.push(row.quota_day);
      }
      for (const [instant, day] of cases) {
        Date.now = () => Date.parse(instant);
        const row = rows.find(r => r.quota_day === day);
        const response = await get("/ops/youtube-quota", {
          env: { YOUTUBE_DAILY_QUOTA_LIMIT: "20000" },
        });
        assert.equal(response.stats.statements, 2, instant);
        assert.deepEqual(response.body, {
          quotaDay: day, configuredUnits: Math.ceil(row.limit_units * 100 / 80),
          budgetUnits: row.limit_units, usedUnits: row.used_units,
          remainingUnits: row.limit_units - row.used_units,
          usagePercent: Math.round(row.used_units / row.limit_units * 1000) / 10,
          updatedAt: row.updated_at, error: null,
        }, instant);
      }
      // Fixed day with no stored usage: numeric settings stay on the
      // CURRENT 100..10,000,000 range and floor the 80% budget.
      Date.now = () => Date.parse("2024-06-01T12:00:00Z");
      for (const [raw, configuredUnits, budgetUnits] of [
        ["99", 10000, 8000], ["100", 100, 80], ["101", 101, 80],
        ["102", 102, 81], ["10000000", 10000000, 8000000],
        ["10000001", 10000, 8000], ["0".repeat(29) + "101", 101, 80],
        ["0".repeat(30) + "101", 10000, 8000],
      ]) {
        const response = await get("/ops/youtube-quota", { env: { YOUTUBE_DAILY_QUOTA_LIMIT: raw } });
        assert.equal(response.stats.statements, 2, raw);
        assert.deepEqual(response.body, {
          quotaDay: "2024-06-01", configuredUnits, budgetUnits, usedUnits: 0,
          remainingUnits: budgetUnits, usagePercent: 0, updatedAt: null, error: null,
        }, raw);
      }
    } finally {
      Date.now = realNow;
      for (const day of inserted) sqlite.prepare(
        "DELETE FROM external_api_quota_usage WHERE provider = ? AND quota_day = ?",
      ).run("youtube", day);
    }
  });

  test("T02 youtube playlists equals CURRENT page (filters, order, per-event counts, derived health sort)", async () => {
    const { derivePlaylistSyncHealth } = await import("../../../src/lib/youtube/playlistSyncHealth.ts");
    const sync = (event, o) =>
      ins("event_youtube_playlist_sync", { event_id: event, playlist_id: `PL${event}`, enabled: o.enabled ?? 1, sync_mode: "append", sync_interval_minutes: o.interval ?? 1440, sync_status: o.status, next_sync_at: o.next === undefined ? nowS + 3600 : o.next, last_synced_at: o.synced === undefined ? nowS - 60 : o.synced, last_full_scan_at: o.scan === undefined ? nowS - 60 : o.scan, last_error: o.error ?? null });
    sync("ev1", { status: "synced" });
    sync("ev2", { status: "failed", error: "quota" });
    sync("ev3", { status: "deferred", next: nowS + 10 });
    sync("ev4", { status: "scanning", next: null });
    sync("ev5", { status: "idle", enabled: 0 });
    sync("api-0", { status: "synced", next: nowS - 9 * 3600 });
    sync("api-1", { status: "idle", synced: null });
    sync("api-2", { status: "weird" });
    for (const v of ["va2", "va3", "va4", "va5"]) sqlite.exec("INSERT OR IGNORE INTO video_events (video_id, event_id) VALUES ('" + v + "', 'ev1')");
    sqlite.exec("INSERT OR IGNORE INTO video_events (video_id, event_id) VALUES ('va6', 'ev3')");
    ins("event_youtube_playlist_items", { event_id: "ev1", playlist_item_id: "pi1", youtube_video_id: "ytva2", seen_at: T0 });
    ins("event_youtube_playlist_items", { event_id: "ev1", playlist_item_id: "pi2", youtube_video_id: "ytva3", seen_at: T0 });
    // Real YouTube playlists may repeat a video: the unique key is the
    // playlist item ID, not the YouTube video ID. Preserve CURRENT distinct
    // video counts without constructing the multiplied join relation.
    for (let i = 0; i < 64; i++) {
      ins("event_youtube_playlist_items", { event_id: "ev1",
        playlist_item_id: "mig0626-duplicate-" + i, youtube_video_id: "ytva2", seen_at: T0 });
    }
    // A matching YouTube ID in another event must not count for this one.
    ins("event_youtube_playlist_items", { event_id: "ev1",
      playlist_item_id: "mig0626-unrelated-event", youtube_video_id: "ytva6", seen_at: T0 });
    ins("event_youtube_playlist_items", { event_id: "ev3",
      playlist_item_id: "mig0626-unrelated-video", youtube_video_id: "ytva2", seen_at: T0 });
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM event_youtube_playlist_items WHERE event_id='ev1' AND youtube_video_id='ytva2'").get().n, 65);

    const { firstSearchParamValue } = await import("../../../src/lib/utils/next.ts");
    const refPlaylists = async (sp) => {
      const enabledFilter = firstSearchParamValue(sp.enabled);
      const statusFilter = firstSearchParamValue(sp.status);
      const conds = [];
      if (enabledFilter === "1" || enabledFilter === "0") conds.push(eq(S.eventYoutubePlaylistSync.enabled, Number(enabledFilter)));
      if (["disabled", "idle", "scanning", "synced", "deferred", "failed"].includes(statusFilter)) conds.push(eq(S.eventYoutubePlaylistSync.sync_status, statusFilter));
      const configResult = await refDb
        .select({ event_id: S.eventYoutubePlaylistSync.event_id, event_title: S.events.title, playlist_id: S.eventYoutubePlaylistSync.playlist_id, enabled: S.eventYoutubePlaylistSync.enabled, sync_mode: S.eventYoutubePlaylistSync.sync_mode, sync_interval_minutes: S.eventYoutubePlaylistSync.sync_interval_minutes, sync_status: S.eventYoutubePlaylistSync.sync_status, next_sync_at: S.eventYoutubePlaylistSync.next_sync_at, last_synced_at: S.eventYoutubePlaylistSync.last_synced_at, last_full_scan_at: S.eventYoutubePlaylistSync.last_full_scan_at, last_error: S.eventYoutubePlaylistSync.last_error })
        .from(S.eventYoutubePlaylistSync)
        .innerJoin(S.events, eq(S.events.id, S.eventYoutubePlaylistSync.event_id))
        .where(conds.length > 0 ? and(...conds) : undefined)
        .orderBy(desc(sql`CASE ${S.eventYoutubePlaylistSync.sync_status} WHEN 'failed' THEN 4 WHEN 'deferred' THEN 3 WHEN 'scanning' THEN 2 ELSE 1 END`), asc(S.eventYoutubePlaylistSync.next_sync_at), asc(S.events.title))
        .limit(101);
      const visible = configResult.slice(0, 100);
      const now = Math.floor(Date.now() / 1000);
      const agg = visible.length === 0 ? [] : await refDb
        .select({
          event_id: S.videoEvents.event_id,
          linked_count: sql`COUNT(DISTINCT CASE WHEN ${S.videos.id} IS NOT NULL AND ${S.videos.visibility_status} <> 'voided' THEN ${S.videos.id} END)`,
          eligible_count: sql`COUNT(DISTINCT CASE WHEN ${S.videos.visibility_status} = 'public' AND ${S.videos.youtube_video_id} IS NOT NULL AND ${S.videos.youtube_video_id} <> '' THEN ${S.videos.id} END)`,
          synced_count: sql`COUNT(DISTINCT CASE WHEN ${S.eventYoutubePlaylistItems.playlist_item_id} IS NOT NULL AND ${S.videos.visibility_status} = 'public' THEN ${S.videos.id} END)`,
        })
        .from(S.videoEvents)
        .leftJoin(S.videos, eq(S.videos.id, S.videoEvents.video_id))
        .leftJoin(S.eventYoutubePlaylistItems, and(eq(S.eventYoutubePlaylistItems.event_id, S.videoEvents.event_id), eq(S.eventYoutubePlaylistItems.youtube_video_id, S.videos.youtube_video_id)))
        .where(inArray(S.videoEvents.event_id, visible.map((r) => r.event_id)))
        .groupBy(S.videoEvents.event_id);
      const counts = new Map(agg.map((r) => [r.event_id, { linked_count: Number(r.linked_count ?? 0), eligible_count: Number(r.eligible_count ?? 0), synced_count: Number(r.synced_count ?? 0) }]));
      const rows = visible
        .map((row, originalIndex) => {
          const full = { ...row, ...(counts.get(row.event_id) ?? { linked_count: 0, eligible_count: 0, synced_count: 0 }) };
          return { row: full, originalIndex, health: derivePlaylistSyncHealth({ enabled: full.enabled, syncStatus: full.sync_status, nextSyncAt: full.next_sync_at, lastSyncedAt: full.last_synced_at, lastFullScanAt: full.last_full_scan_at, lastError: full.last_error, eligibleCount: full.eligible_count, syncedCount: full.synced_count, linkedCount: full.linked_count, now }) };
        })
        .sort((l, r) => l.health.priority - r.health.priority || l.originalIndex - r.originalIndex)
        .map(({ row, health }) => ({ ...row, health }));
      return canon({ filters: { enabled: enabledFilter, status: statusFilter }, hasMore: configResult.length > 100, rows });
    };
    for (const sp of [{}, { enabled: "1" }, { enabled: "0" }, { status: "failed" }, { status: "synced" }, { status: "bogus" }, { enabled: "1", status: "idle" }]) {
      const query = new URLSearchParams(sp).toString();
      const r = await get(`/ops/youtube-playlists${query ? `?${query}` : ""}`);
      assert.deepEqual(r.body, await refPlaylists(sp), JSON.stringify(sp));
      assert.equal(r.stats.statements, 2, "session plus one configured-prefix/count query");
    }

    // CURRENT uses firstSearchParamValue, not the scalar-only policy of
    // notifications/security. Repeated keys retain their first value.
    for (const [query, sp] of [
      ["enabled=1&enabled=0", { enabled: ["1", "0"] }],
      ["enabled=0&enabled=1", { enabled: ["0", "1"] }],
      ["enabled=&enabled=1", { enabled: ["", "1"] }],
      ["enabled=%201%20&%65nabled=0", { enabled: [" 1 ", "0"] }],
      ["status=failed&status=idle", { status: ["failed", "idle"] }],
      ["status=idle&status=failed", { status: ["idle", "failed"] }],
      ["status=&status=synced", { status: ["", "synced"] }],
      ["status=%20synced%20&%73tatus=failed", { status: [" synced ", "failed"] }],
      ["enabled=1&enabled=0&status=idle&status=failed",
        { enabled: ["1", "0"], status: ["idle", "failed"] }],
      ["enabled=1&enabled=1&status=failed&status=failed",
        { enabled: ["1", "1"], status: ["failed", "failed"] }],
      ["enabled=bogus&enabled=1&status=bogus&status=idle",
        { enabled: ["bogus", "1"], status: ["bogus", "idle"] }],
    ]) {
      const response = await call("/api/admin-read/ops/youtube-playlists?" + query, ADMIN);
      assert.equal(response.status, 200, query);
      assert.deepEqual(response.body, await refPlaylists(sp), query);
      assert.equal(response.stats.statements, 2, query);
      assert.equal(response.stats.writes, 0, query);
      assert.equal(response.headers.get("cache-control"), "private, no-store", query);
    }

    const base = (await get("/ops/youtube-playlists")).body;
    assert.equal(base.rows[0].health.level, "critical");
    assert.ok(base.rows.some((x) => x.health.reason === "overdue") && base.rows.some((x) => x.health.reason === "unknown_status"));
    const ev1 = base.rows.find((x) => x.event_id === "ev1");
    assert.deepEqual([ev1.linked_count, ev1.eligible_count, ev1.synced_count], [4, 4, 2]);
    // The canonical composite relation PK makes a duplicate edge impossible.
    // An orphan legacy edge (the fixture disables foreign keys), a pending
    // non-YouTube video and a public empty YouTube ID must retain CURRENT's
    // distinct linked/eligible/synced predicates after the EXISTS semijoin.
    sqlite.exec("SAVEPOINT mig0626_playlist_count_pk");
    try {
      const duplicate = sqlite.prepare("INSERT INTO video_events (video_id,event_id) VALUES (?,?)");
      assert.throws(() => duplicate.run("va2", "ev1"), /UNIQUE constraint failed/i);
      duplicate.run("vnoyt", "ev1");
      duplicate.run("vemptyyt", "ev1");
      duplicate.run("mig0626-missing-video", "ev1");
      sqlite.exec("UPDATE videos SET visibility_status = 'public' WHERE id = 'vemptyyt'");
      ins("event_youtube_playlist_items", { event_id: "ev1",
        playlist_item_id: "mig0626-empty-yt", youtube_video_id: "", seen_at: T0 });
      const result = await get("/ops/youtube-playlists");
      assert.deepEqual(result.body, await refPlaylists({}));
      assert.equal(result.stats.statements, 2);
      const row = result.body.rows.find(row => row.event_id === "ev1");
      assert.deepEqual([row.linked_count, row.eligible_count, row.synced_count], [6, 4, 3]);
    } finally {
      sqlite.exec("ROLLBACK TO mig0626_playlist_count_pk; RELEASE mig0626_playlist_count_pk");
    }

    // Mutate the backing DB after the data SELECT has returned. A second
    // aggregate query would observe the rival state; the fused statement
    // must preserve its original snapshot and leave later requests fresh.
    sqlite.exec("SAVEPOINT mig0626_playlist_snapshot");
    try {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      let injected = 0;
      d1.prepare = sql => {
        const prepared = prepare(sql);
        if (!sql.includes("admitted_ids AS MATERIALIZED")) return prepared;
        const bind = prepared.bind;
        prepared.bind = (...params) => {
          const bound = bind(...params);
          const all = bound.all;
          bound.all = async () => {
            const receipt = await all();
            injected++;
            sqlite.exec("DELETE FROM video_events WHERE event_id = 'ev1'");
            return receipt;
          };
          return bound;
        };
        return prepared;
      };
      const snapshot = await get("/ops/youtube-playlists", { d1 });
      const original = snapshot.body.rows.find(row => row.event_id === "ev1");
      assert.equal(injected, 1);
      assert.equal(snapshot.stats.statements, 2);
      assert.deepEqual([original.linked_count, original.eligible_count, original.synced_count], [4, 4, 2]);
      const next = (await get("/ops/youtube-playlists")).body.rows.find(row => row.event_id === "ev1");
      assert.deepEqual([next.linked_count, next.eligible_count, next.synced_count], [0, 0, 0]);
    } finally {
      sqlite.exec("ROLLBACK TO mig0626_playlist_snapshot; RELEASE mig0626_playlist_snapshot");
    }


    // local health copy == real module on a grid of inputs
    const { derivePlaylistSyncHealth: local } = await import("../src/routes/adminRead/playlistHealth.ts");
    const nows = 1_700_000_000;
    for (const enabled of [0, 1, true, false]) for (const syncStatus of [null, "", "idle", "synced", "failed", "deferred", "scanning", "x"]) for (const next of [null, nows - 8000, nows + 5]) for (const last of [null, nows]) for (const scan of [null, nows]) for (const error of [null, " ", "e"]) for (const [eligible, synced, linked] of [[1, 1, 1], [2, 1, 3], [3, 3, 2], [-1, 0, 0], [Number.NaN, 0, 0]]) {
      const input = { enabled, syncStatus, nextSyncAt: next, lastSyncedAt: last, lastFullScanAt: scan, lastError: error, eligibleCount: eligible, syncedCount: synced, linkedCount: linked, now: nows };
      assert.deepEqual(local(input), derivePlaylistSyncHealth(input));
    }
  });

  test("MIG-0626 S2 playlist diagnostics bound visible D1 text and the entire JSON envelope", async () => {
    const endpoint = "/api/admin-read/ops/youtube-playlists?status=failed";
    const limit = 64 * 1024;
    sqlite.exec("SAVEPOINT mig0626_playlist_envelope");
    try {
      const read = (options = {}) => call(endpoint, ADMIN, options);
      const update = sqlite.prepare("UPDATE event_youtube_playlist_sync SET last_error=? WHERE event_id='ev2'");
      update.run("");
      const baseline = await read();
      assert.equal(baseline.status, 200);
      assert.ok(baseline.body.rows.some(row => row.event_id === "ev2"));
      const remaining = limit - Buffer.byteLength(baseline.text, "utf8");
      assert.ok(remaining > 0);
      for (const [value, unit] of [["a", 1], ["あ", 3], ["😀", 4], ["\u0001", 6], ["\"", 2], ["\\", 2]]) {
        const text = value.repeat(Math.floor(remaining / unit)) + "a".repeat(remaining % unit);
        update.run(text);
        const exact = await read();
        assert.equal(exact.status, 200);
        assert.equal(exact.headers.get("cache-control"), "private, no-store");
        assert.equal(Buffer.byteLength(exact.text, "utf8"), limit);
        assert.equal(exact.body.rows.find(row => row.event_id === "ev2").last_error, text);
        assert.equal(exact.stats.statements, 2);
        assert.equal(exact.stats.writes, 0);
        assert.equal(exact.stats.batches, 0);
        update.run(text + "a");
        const over = await read();
        assert.equal(over.status, 503);
        assert.equal(over.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(over.body, { error: "unavailable" });
        assert.ok(over.stats.statements <= 3);
        assert.equal(over.stats.writes, 0);
      }
      const canary = "PRIVATE_PLAYLIST_OVERSIZE_0626";
      update.run(canary + "x".repeat(70_000));
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      let rawReceipt;
      d1.prepare = sql => {
        const prepared = prepare(sql);
        if (!sql.includes("AS __raw_text_overflow")) return prepared;
        const bind = prepared.bind;
        prepared.bind = (...params) => {
          const bound = bind(...params);
          const all = bound.all;
          bound.all = async () => {
            const result = await all();
            rawReceipt = result.results;
            return result;
          };
          return bound;
        };
        return prepared;
      };
      const refused = await read({ d1 });
      assert.equal(refused.status, 503);
      assert.deepEqual(refused.body, { error: "unavailable" });
      assert.equal(refused.stats.statements, 2, "one combined query even for a refused set");
      assert.equal(refused.stats.writes, 0);
      assert.equal(rawReceipt.length, 1, "overflow returns only the receipt header");
      assert.equal(rawReceipt[0].__raw_text_overflow, 1);
      assert.equal(rawReceipt[0].__ordinal, 0);
      assert.ok(Number.isSafeInteger(rawReceipt[0].__selected_count));
      assert.ok(Object.entries(rawReceipt[0]).every(([key, value]) =>
        ["__raw_text_overflow", "__ordinal", "__selected_count"].includes(key) || value === null));
      assert.doesNotMatch(JSON.stringify(rawReceipt), new RegExp(canary));
      assert.doesNotMatch(refused.text, new RegExp(canary));
      // Malformed storage must not cross the D1 projection, even when its
      // raw byte count fits. Keep the count header and existing refusal DTO.
      const expectStorageRejected = async () => {
        rawReceipt = undefined;
        d1.stats.statements = d1.stats.writes = d1.stats.batches = 0;
        const result = await read({ d1 });
        assert.equal(result.status, 503);
        assert.equal(result.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(result.body, { error: "unavailable" });
        assert.equal(result.stats.statements, 2);
        assert.equal(result.stats.writes, 0);
        assert.equal(result.stats.batches, 0);
        assert.equal(rawReceipt.length, 1, "invalid storage returns only the receipt header");
        assert.equal(rawReceipt[0].__raw_text_overflow, 1);
        assert.equal(rawReceipt[0].__ordinal, 0);
        assert.ok(Object.entries(rawReceipt[0]).every(([key, value]) =>
          ["__raw_text_overflow", "__ordinal", "__selected_count"].includes(key) || value === null));
        assert.doesNotMatch(JSON.stringify(rawReceipt), new RegExp(canary));
      };
      update.run(Buffer.from(canary, "utf8"));
      await expectStorageRejected();
      update.run("");
      const previousTimestamp = sqlite.prepare("SELECT last_synced_at FROM event_youtube_playlist_sync WHERE event_id='ev2'").get().last_synced_at;
      const updateTimestamp = sqlite.prepare("UPDATE event_youtube_playlist_sync SET last_synced_at=? WHERE event_id='ev2'");
      updateTimestamp.run(Buffer.from(canary, "utf8"));
      await expectStorageRejected();
      updateTimestamp.run(previousTimestamp);
      // Repeated scalar keys for these two CURRENT pages use the first
      // trimmed value, unlike announcements/rules/health.
      update.run("");
      const repeated = await call(endpoint + "&status=synced", ADMIN);
      assert.deepEqual(repeated.body, (await read()).body);
      const hugeFilter = await call("/api/admin-read/ops/youtube-playlists?status=" + "z".repeat(limit), ADMIN);
      assert.equal(hugeFilter.status, 503);
      assert.deepEqual(hugeFilter.body, { error: "unavailable" });
      assert.equal(hugeFilter.stats.statements, 1);
      // The 101st row only establishes hasMore and never contributes its
      // oversized last_error to the displayed prefix or D1 text transfer.
      sqlite.exec("DELETE FROM event_youtube_playlist_sync");
      for (let i = 0; i < 101; i++) {
        const id = "mig0626-playlist-cap-" + String(i).padStart(3, "0");
        ins("events", { id, title: id, start_time: T0, updated_at: T0 });
        ins("event_youtube_playlist_sync", {
          event_id: id, playlist_id: "PL" + i, enabled: 1, sync_mode: "append",
          sync_interval_minutes: 1440, sync_status: "failed", next_sync_at: T0 + i,
          last_synced_at: T0, last_full_scan_at: T0,
          last_error: i === 100 ? canary + "x".repeat(70_000) : null,
        });
      }
      rawReceipt = undefined;
      const prefix = await read({ d1: (() => {
        // Fresh counters while retaining the same receipt capture wrapper.
        d1.stats.statements = d1.stats.writes = d1.stats.batches = 0;
        return d1;
      })() });
      assert.equal(prefix.status, 200);
      assert.equal(prefix.body.rows.length, 100);
      assert.equal(prefix.body.hasMore, true);
      assert.equal(prefix.stats.statements, 2);
      assert.ok(prefix.body.rows.every(row => row.last_error === null));
      assert.ok(prefix.body.rows.every(row => row.linked_count === 0 &&
        row.eligible_count === 0 && row.synced_count === 0), "empty relations have zero counts");
      assert.equal(rawReceipt.length, 101);
      assert.equal(rawReceipt[0].__selected_count, 101);
      assert.equal(rawReceipt[0].__ordinal, 0);
      assert.equal(rawReceipt[0].__raw_text_overflow, 0);
      assert.ok(Object.entries(rawReceipt[0]).every(([key, value]) =>
        ["__raw_text_overflow", "__ordinal", "__selected_count"].includes(key) || value === null));
      assert.deepEqual(rawReceipt.slice(1).map(row => row.__ordinal), Array.from({length: 100}, (_, i) => i + 1));
      assert.doesNotMatch(JSON.stringify(rawReceipt), new RegExp(canary));
      assert.ok(Buffer.byteLength(prefix.text, "utf8") <= limit);
    } finally {
      sqlite.exec("ROLLBACK TO mig0626_playlist_envelope; RELEASE mig0626_playlist_envelope");
    }
  });

  test("MIG-0626 playlist receipts reject omitted and contradictory rows before formatting", async () => {
    const endpoint = "/api/admin-read/ops/youtube-playlists";
    let getterReads = 0;
    const faults = [
      rows => [],
      rows => rows.slice(1),
      rows => rows.slice(0, -1),
      rows => [rows[0], ...rows.slice(1).reverse()],
      rows => [{ ...rows[0], __selected_count: 0 }, ...rows.slice(1)],
      rows => [{ ...rows[0], event_title: "unexpected" }, ...rows.slice(1)],
      rows => [rows[0], { ...rows[1], __ordinal: 0 }, ...rows.slice(2)],
      rows => [rows[0], { ...rows[1], linked_count: -1 }, ...rows.slice(2)],
      rows => [rows[0], { ...rows[1], event_id: undefined }, ...rows.slice(2)],
      rows => [rows[0], rows[1], { ...rows[2], event_id: rows[1].event_id }, ...rows.slice(3)],
      // A D1 result array must contain explicit data slots, not synthesized
      // inherited rows or accessor values. Do not invoke provider getters.
      ...[0, 1].flatMap(index => [
        rows => {
          const copy = rows.slice();
          const value = copy[index];
          delete copy[index];
          const inherited = Object.create(Array.prototype);
          Object.defineProperty(inherited, String(index), { value });
          Object.setPrototypeOf(copy, inherited);
          return copy;
        },
        rows => {
          const copy = rows.slice();
          const value = copy[index];
          Object.defineProperty(copy, String(index), { configurable: true, get() {
            getterReads++;
            return value;
          } });
          return copy;
        },
      ]),
    ];
    const baseline = await call(endpoint, ADMIN);
    assert.equal(baseline.status, 200);
    assert.ok(baseline.body.rows.length >= 2);
    for (const fault of faults) {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      let injected = 0;
      d1.prepare = sql => {
        const prepared = prepare(sql);
        if (!sql.includes("AS __selected_count")) return prepared;
        const bind = prepared.bind;
        prepared.bind = (...params) => {
          const bound = bind(...params);
          const all = bound.all;
          bound.all = async () => {
            const receipt = await all();
            injected++;
            return { ...receipt, results: fault(receipt.results) };
          };
          return bound;
        };
        return prepared;
      };
      const response = await call(endpoint, ADMIN, { d1 });
      assert.equal(injected, 1);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(response.body, { error: "unavailable" });
      assert.equal(response.stats.statements, 2);
      assert.equal(response.stats.writes, 0);
      assert.equal(response.stats.batches, 0);
    }
    assert.equal(getterReads, 0, "receipt validation must not invoke array getters");

    sqlite.exec("SAVEPOINT mig0626_playlist_empty_receipt");
    try {
      sqlite.exec("DELETE FROM event_youtube_playlist_sync");
      const empty = await call(endpoint, ADMIN);
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.body.rows, []);
      assert.equal(empty.body.hasMore, false);
      assert.equal(empty.stats.statements, 2);
    } finally {
      sqlite.exec("ROLLBACK TO mig0626_playlist_empty_receipt; RELEASE mig0626_playlist_empty_receipt");
    }
  });

  test("T02 permission simulator equals CURRENT simulateEventPermissions (every preset, custom, alias, missing)", async () => {
    const { simulateEventPermissions } = await import("../../../src/lib/admin/permissionSimulator.ts");
    const presets = ["owner", "manager", "reviewer", "slot_manager", "content_editor", "xid_reviewer", "public_staff", "custom"];
    presets.forEach((preset, i) => {
      ins("event_staff", { id: `st-${preset}`, event_id: "ev1", x_user_id: `sx_${preset}`, display_name: `Staff ${preset}`, permission_preset: preset, custom_permission_keys_json: preset === "custom" ? JSON.stringify(["event.basic", "video.status", "xid.link_requests", 7, "bogus.key"]) : null, created_at: T0 + i, updated_at: T0 + i });
    });
    ins("event_staff", { id: "st-badjson", event_id: "ev1", x_user_id: "sx_badjson", display_name: "Bad", permission_preset: "custom", custom_permission_keys_json: "{not json", created_at: T0, updated_at: T0 });
    ins("event_staff", { id: "st-unknown", event_id: "ev1", x_user_id: "sx_unknown", display_name: "Unknown", permission_preset: "legacy_role", created_at: T0, updated_at: T0 });
    for (const [eventId, xUserId] of [
      ...presets.map((p) => ["ev1", `sx_${p}`]), ["ev1", "sx_badjson"], ["ev1", "sx_unknown"], ["ev1", "@sx_owner"], ["ev1", "  sx_manager  "],
      ["ev1", "nobody"], ["ev2", "sx_owner"], ["ev1", "@"], ["", "sx_owner"], ["ev1", ""],
    ]) {
      const query = new URLSearchParams({ event_id: eventId, x_user_id: xUserId }).toString();
      const r = await get(`/permissions/simulator?${query}`);
      const trimmedEvent = eventId.trim();
      const trimmedX = xUserId.trim();
      const expected = trimmedEvent && trimmedX ? canon(await simulateEventPermissions(refDb, { eventId: trimmedEvent, xUserId: trimmedX })) : null;
      assert.deepEqual(r.body, { eventId: trimmedEvent, xUserId: trimmedX, result: expected }, `${eventId}/${xUserId}`);
    }
    assert.equal((await get("/permissions/simulator?event_id=ev1&x_user_id=sx_owner")).body.result.found, true);
    assert.equal((await get("/permissions/simulator")).stats.statements, 1);
  });

  test("T02 security checks equal CURRENT runSecurityChecks (only with run=1; 7 queries -> 2 statements)", async () => {
    const { runSecurityChecks } = await import("../../../src/lib/admin/securityChecks.ts");
    ins("account", { userId: "u_alice", type: "oauth", provider: "twitter", providerAccountId: "p1", access_token: "super-secret-token-value" });
    ins("account", { userId: "u_bob", type: "oauth", provider: "twitter", providerAccountId: "p2" });
    ins("videos", { id: "v-ban", title: "B", submitted_by_user_id: "u_banned", creator_display_name: "n", creator_x_user_id: "dave_r", youtube_video_id: "ytban", visibility_status: "public", created_at: T0 });
    ins("videos", { id: "v-tos", title: "T", submitted_by_user_id: "u_carol", creator_display_name: "n", creator_x_user_id: "alice_x", youtube_video_id: "yttos", visibility_status: "public", created_at: T0 });
    ins("video_chapters", { id: "ch-ban", video_id: "v-ban", x_user_id: "banned_x", chapter_time: 1, chapter_label: "c", visibility: "public", created_at: T0, updated_at: T0 });
    ins("x_users", { id: "banned_x", x_name: "bx", approval_status: "approved" });
    ins("x_users", { id: "orphan_x", x_name: "ox", approval_status: "approved" });
    ins("x_user_account_links", { x_user_id: "banned_x", auth_user_id: "u_banned", created_at: T0 });

    const strip = (list) => list.map(({ note, ...r }) => ({ ...r, ...(note ? { note } : {}) }));
    const ref = canon(strip(await runSecurityChecks(refDb)));
    const r = await get("/ops/security?run=1");
    assert.deepEqual(r.body, { status: "all", ran: true, results: ref, error: null });
    assert.equal(r.stats.statements, 3, "session + 2 statements instead of 7 queries");
    assert.doesNotMatch(r.text, /super-secret-token-value/, "tokens are counted, never returned");
    assert.ok(ref.find((x) => x.id === "access_token_not_null").count === 1);
    assert.ok(ref.find((x) => x.id === "banned_user_chapters").count === 1);

    const idle = await get("/ops/security?status=warn");
    assert.deepEqual(idle.body, { status: "warn", ran: false, results: [], error: null });
    assert.equal(idle.stats.statements, 1, "no run -> no query");

    // Next receives repeated searchParams as arrays, not scalar opt-ins.
    for (const [query, expectedStatus, expectedRun] of [
      ["", "all", false],
      ["run=1&run=1", "all", false],
      ["run=1&run=0", "all", false],
      ["run=0&run=1", "all", false],
      ["run=1&run=", "all", false],
      ["run=&run=1", "all", false],
      ["run=1&%72un=1", "all", false],
      ["run=01", "all", false],
      ["run=true", "all", false],
      ["run=", "all", false],
      ["status=warn&status=warn", "all", false],
      ["status=warn&status=ok", "all", false],
      ["status=ok&status=warn&run=1", "all", true],
      ["status=info&run=1&run=0", "info", false],
      ["status=warn&run=1", "warn", true],
      ["status=info&run=1", "info", true],
      ["status=ok&run=1", "ok", true],
      ["status=bad&run=1", "all", true],
      ["status=&run=1", "all", true],
      ["run=%31&status=%77arn", "warn", true],
    ]) {
      const receipt = await call("/api/admin-read/ops/security" + (query ? "?" + query : ""), ADMIN);
      assert.equal(receipt.status, 200, query);
      assert.deepEqual(receipt.body, {
        status: expectedStatus,
        ran: expectedRun,
        results: expectedRun ? ref : [],
        error: null,
      }, query);
      assert.equal(receipt.headers.get("cache-control"), "private, no-store", query);
      assert.equal(receipt.stats.statements, expectedRun ? 3 : 1, query);
      assert.equal(receipt.stats.writes, 0, query);
      assert.doesNotMatch(receipt.text, /super-secret-token-value/, query);
    }

    // a failing group degrades to CURRENT's per-check failure result (warn, count 1) for its checks only
    const d1 = createD1(sqlite);
    const prepare = d1.prepare;
    d1.prepare = (text) => {
      if (/banned_user_videos/.test(text)) throw new Error("secret-internal");
      return prepare(text);
    };
    const failed = await call("/api/admin-read/ops/security?run=1", ADMIN, { d1 });
    assert.equal(failed.status, 200);
    const byId = Object.fromEntries(failed.body.results.map((x) => [x.id, x]));
    assert.equal(byId.banned_user_videos.status, "warn");
    assert.equal(byId.banned_user_videos.count, 1);
    assert.match(byId.banned_user_videos.note, /検査自体の実行に失敗/);
    assert.equal(byId.access_token_not_null.count, 1);
    assert.doesNotMatch(failed.text, /secret-internal/);

    // Missing groups are not proof of zero findings. Use actual SQLite
    // results and corrupt just one grouped response at the D1 boundary.
    const corruptions = [
      rows => [],
      rows => rows.filter(row => row.check_id !== "banned_user_videos"),
      rows => rows.filter(row => row.check_id !== "orphan_approved_xid"),
      rows => [...rows, { ...rows[0] }],
      rows => rows.map((row, i) => i === 0 ? { ...row, total_count: -1 } : row),
      rows => rows.map((row, i) => i === 0 ? { ...row, total_count: "1" } : row),
      rows => rows.map((row, i) => i === 0 ? { ...row, total_count: 100 } : row),
      rows => rows.map((row, i) => i === 0 ? { ...row, check_id: "foreign" } : row),
      rows => rows.map((row, i) => i === 0 ? { ...row, a: null, total_count: 1 } : row),
      rows => rows.map((row, i) => i === 0 ? Object.create(row) : row),
      rows => { const result = rows.slice(); delete result[0]; return result; },
      rows => rows.map((row, i) => i === 0 ? Object.defineProperty({ ...row }, "total_count", {
        get() { throw new Error("private receipt getter"); },
      }) : row),
    ];
    for (const corrupt of corruptions) {
      const faulty = createD1(sqlite);
      const prepareFaulty = faulty.prepare;
      faulty.prepare = (sql) => {
        const statement = prepareFaulty(sql);
        if (!sql.includes("'banned_user_videos'")) return statement;
        return {
          ...statement,
          async all() {
            const result = await statement.all();
            return { ...result, results: corrupt(result.results) };
          },
        };
      };
      const receipt = await call("/api/admin-read/ops/security?run=1", ADMIN, { d1: faulty });
      assert.equal(receipt.status, 200);
      assert.equal(receipt.headers.get("cache-control"), "private, no-store");
      assert.equal(receipt.stats.statements, 3);
      assert.equal(receipt.stats.writes, 0);
      const checks = Object.fromEntries(receipt.body.results.map(row => [row.id, row]));
      for (const id of ["banned_user_videos", "tos_not_accepted_user_videos", "banned_user_chapters", "orphan_approved_xid"]) {
        assert.equal(checks[id].status, "warn");
        assert.equal(checks[id].count, 1);
        assert.deepEqual(checks[id].samples, []);
        assert.match(checks[id].note, /検査自体の実行に失敗/);
      }
      for (const id of ["access_token_not_null", "rejected_xid_active", "unapproved_creator_videos"]) {
        assert.deepEqual(checks[id], ref.find(row => row.id === id));
      }
      assert.doesNotMatch(receipt.text, /private receipt getter|super-secret-token-value/);
    }
  });

  test("T02 workers monitoring equals CURRENT loadWorkerMonitoring (7 D1 statements -> 2, KV failures)", async () => {
    const { loadWorkerMonitoring } = await import("../../../src/lib/admin/workerMonitoring.ts");
    const lease = (job, o) => ins("worker_leases", { job_name: job, lease_token: o.token ?? "", lease_expires_at: o.expires ?? 0, last_started_at: o.started ?? null, last_succeeded_at: o.ok ?? null, last_failed_at: o.failed ?? null, last_error_code: o.code ?? null });
    lease("fast-jobs", { ok: nowS - 100, started: nowS - 110 });
    lease("content-jobs", { ok: nowS - 20000 });
    lease("sync-jobs", { ok: nowS - 8000, failed: nowS - 50, code: "quota" });
    lease("fast-jobs:slot-deadline-reminders", { token: "tok", expires: nowS + 600, started: nowS - 5 });
    ins("static_rebuild_queue", { id: "q1", target_type: "top", target_id: "global", status: "pending", created_at: nowS - 400 });
    ins("static_rebuild_queue", { id: "q2", target_type: "top", target_id: "x", status: "processing", lease_expires_at: nowS - 10, created_at: nowS - 300 });
    ins("static_rebuild_queue", { id: "q3", target_type: "top", target_id: "y", status: "dead_letter", created_at: nowS - 200 });
    ins("static_rebuild_queue", { id: "q4", target_type: "top", target_id: "z", status: "done", created_at: nowS - 200 });
    for (const [i, type] of ["top", "list_recent", "search_index"].entries()) {
      ins("static_artifacts", { id: `art${i}`, target_type: type, target_id: "global", object_key: `k${i}`, content_hash: "h", schema_version: 1, generated_at: T0 + i });
    }
    ins("static_artifacts", { id: "art-old", target_type: "top", target_id: "global", object_key: "k-old", content_hash: "h", schema_version: 1, generated_at: T0 - 5 });
    ins("static_artifacts", { id: "art-del", target_type: "events_index", target_id: "global", object_key: "k-del", content_hash: "h", schema_version: 1, generated_at: T0, deleted_at: T0 });
    sqlite.exec("UPDATE videos SET score_updated_at = " + nowS + " WHERE id IN ('va1','va2')");

    const kvStore = { "queue_wake:last_failure:notification_available": { at: nowS - 5, reason: "  queue down " }, "queue_wake:last_failure:youtube_sync_pending": { at: "bad", reason: "x" } };
    const fakeKv = { async get(key) { return kvStore[key] ?? null; } };
    const run = async (kv) => {
      const d1 = createD1(sqlite);
      const response = await app.request("/api/admin-read/ops/workers", { headers: cookie(ADMIN) }, { DB: d1, KV: kv });
      return { body: await response.json(), stats: d1.stats, status: response.status };
    };
    for (const kv of [fakeKv, undefined, { async get() { throw new Error("kv down"); } }]) {
      const r = await run(kv);
      assert.equal(r.status, 200);
      assert.equal(r.stats.statements, 3, "session + 2 statements");
      assert.equal(r.stats.writes, 0);
      assert.equal(r.body.error, null);
      const ref = await loadWorkerMonitoring(createD1(sqlite), { now: r.body.snapshot.generatedAt, kv });
      assert.deepEqual(r.body.snapshot, canon(ref));
    }
    const snap = (await run(fakeKv)).body.snapshot;
    assert.equal(snap.queueWakeFailures.notification_available.reason, "queue down");
    assert.equal(snap.queueWakeFailures.youtube_sync_pending, null);
    assert.equal(snap.overallLevel, "critical");
    assert.deepEqual(snap.artifacts.map((a) => a.targetType), ["list_recent", "search_index", "top"]);

    const d1 = createD1(sqlite);
    const prepare = d1.prepare;
    d1.prepare = (text) => {
      if (/FROM worker_leases/.test(text)) throw new Error("secret-internal");
      return prepare(text);
    };
    const failed = await call("/api/admin-read/ops/workers", ADMIN, { d1 });
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.body, { snapshot: null, error: "query_failed" });
    assert.doesNotMatch(failed.text, /secret-internal/);
  });

  test("T02 static builds equals CURRENT page loader (rows, counts, backfill summary, KV state, R2 head); diagnostics body reads are not made", async () => {
    const core = await import("../../../src/lib/staticRebuild/backfillStateCore.ts");
    const { getStaticRebuildPolicy } = await import("../../../src/lib/operationMode/policy.ts");
    const { like } = await import("drizzle-orm");
    const q = (id, status, o = {}) => ins("static_rebuild_queue", { id, target_type: o.type ?? "video", target_id: o.target ?? id, status, reason: o.reason ?? null, priority: o.priority ?? "normal", attempt_count: o.attempts ?? 0, created_at: T0, updated_at: o.at, error: o.error ?? null });
    q("sb1", "pending", { reason: "backfill_video_v2", at: T0 + 10 });
    q("sb2", "failed", { reason: "backfill_video_v2_x", at: T0 + 20, error: "e-video" });
    q("sb3", "dead_letter", { reason: "backfill_event_crew", at: T0 + 30, error: "e-crew" });
    q("sb4", "processing", { reason: "backfill_user_profile_1", at: T0 + 40 });
    q("sb5", "done", { reason: "manual", at: T0 + 50 });
    q("sb6", "failed", { reason: "backfill_unknown", at: T0 + 60, error: "ignored" });
    q("sb7", "pending", { at: T0 + 70 });
    for (let i = 0; i < 90; i += 1) q(`sbx${i}`, "done", { at: T0 + 100 + i, reason: "bulk" });
    sqlite.exec("UPDATE system_settings SET operation_mode = 'economy'");

    const stateJson = JSON.stringify({ schema_version: 1, updated_at: 5, runs: { video_v2: { cursor: "c1", phase: "items", status: "running", total: 9, scanned: 3, enqueued: 2, last_error: "bad", last_run_at: 7 } } });
    const kvFor = (value) => ({ async get(key) { assert.equal(key, core.STATIC_BACKFILL_KV_KEY); if (value instanceof Error) throw value; return value; } });
    const buckets = {
      mixed: { async head(key) { if (key === "videos/random-pool.v1.json") return { size: 1 }; if (key === "top/slot-stats.v1.json") throw new Error("r2 down"); return null; } },
    };

    const refPage = async (kvValue) => {
      const rows = await refDb.select().from(S.staticRebuildQueue).orderBy(desc(S.staticRebuildQueue.updated_at)).limit(80);
      const backfillCountRows = await refDb.select({ reason: S.staticRebuildQueue.reason, status: S.staticRebuildQueue.status, c: sql`COUNT(*)` }).from(S.staticRebuildQueue).where(like(S.staticRebuildQueue.reason, "backfill_%")).groupBy(S.staticRebuildQueue.reason, S.staticRebuildQueue.status);
      const backfillFailureRows = await refDb.select({ reason: S.staticRebuildQueue.reason, error: S.staticRebuildQueue.error }).from(S.staticRebuildQueue).where(and(like(S.staticRebuildQueue.reason, "backfill_%"), inArray(S.staticRebuildQueue.status, ["failed", "dead_letter"]))).orderBy(desc(S.staticRebuildQueue.updated_at)).limit(20);
      const countRows = await refDb.select({ status: S.staticRebuildQueue.status, c: sql`COUNT(*)` }).from(S.staticRebuildQueue).groupBy(S.staticRebuildQueue.status);
      const counts = { pending: 0, processing: 0, failed: 0, dead_letter: 0, done: 0 };
      for (const r of countRows) if (r.status in counts) counts[r.status] = Number(r.c ?? 0);
      const settings = (await refDb.select({ operation_mode: S.systemSettings.operation_mode }).from(S.systemSettings).limit(1))[0];
      const operationMode = resolveOperationMode(settings ?? null);
      const kindOf = (reason) => core.STATIC_BACKFILL_KINDS.find((kind) => reason === `backfill_${kind}` || reason.startsWith(`backfill_${kind}_`)) ?? null;
      const summary = Object.fromEntries(core.STATIC_BACKFILL_KINDS.map((kind) => [kind, { pending: 0, processing: 0, failed: 0, lastError: null }]));
      for (const row of backfillCountRows) {
        const kind = kindOf(String(row.reason ?? ""));
        if (!kind) continue;
        const count = Math.max(0, Number(row.c ?? 0));
        if (row.status === "pending") summary[kind].pending += count;
        if (row.status === "processing") summary[kind].processing += count;
        if (row.status === "failed" || row.status === "dead_letter") summary[kind].failed += count;
      }
      for (const row of backfillFailureRows) {
        const kind = kindOf(String(row.reason ?? ""));
        if (!kind || summary[kind].lastError || !row.error) continue;
        summary[kind].lastError = row.error;
      }
      let backfillState;
      try {
        backfillState = kvValue instanceof Error ? core.createEmptyStaticBackfillState() : kvValue ? core.parseStaticBackfillState(JSON.parse(kvValue)) : core.createEmptyStaticBackfillState();
      } catch {
        backfillState = core.createEmptyStaticBackfillState();
      }
      return canon({
        operationMode, maxItemsPerRun: getStaticRebuildPolicy(operationMode).maxItemsPerRun,
        counts, backfillState, backfillQueue: summary, truncated: false,
        rows: rows.map((r) => pick(r, ["id", "status", "target_type", "target_id", "reason", "priority", "attempt_count", "updated_at", "error"])),
      });
    };
    const fetchPage = async (kvValue, bucket) => {
      const r = await call("/api/admin-read/ops/static-builds", ADMIN, { env: { KV: kvFor(kvValue), BUCKET: bucket } });
      assert.equal(r.status, 200);
      assert.equal(r.stats.statements, 3, "session + 2 (CURRENT 5)");
      assert.equal(r.stats.writes, 0);
      assert.ok(Buffer.byteLength(r.text, "utf8") <= 64 * 1024);
      const { sharedInputs, ...rest } = r.body;
      return { rest, sharedInputs };
    };
    for (const kvValue of [stateJson, null, "{not json", new Error("kv down")]) {
      const { rest } = await fetchPage(kvValue, undefined);
      assert.deepEqual(rest, await refPage(kvValue), String(kvValue));
    }
    const { rest, sharedInputs } = await fetchPage(stateJson, buckets.mixed);
    assert.equal(rest.rows.length, 80);
    assert.equal(rest.backfillQueue.video_v2.pending, 1);
    assert.equal(rest.backfillQueue.video_v2.failed, 1);
    assert.equal(rest.backfillQueue.video_v2.lastError, "e-video");
    assert.equal(rest.backfillQueue.event_crew.lastError, "e-crew");
    assert.equal(rest.operationMode, "economy");
    assert.deepEqual(
      Object.fromEntries(sharedInputs.map((s) => [s.kind, s.objectState])),
      { youtube_related_blocklist: "missing", random_video_pool: "present", pickup_creators: "missing", top_slot_stats: "unavailable" },
    );
    assert.deepEqual((await fetchPage(stateJson, undefined)).sharedInputs.map((s) => s.objectState), ["unavailable", "unavailable", "unavailable", "unavailable"]);

    // A mode change must affect the displayed processing limit, not queue
    // contents, admission or the number of D1/KV/R2 operations.
    // Retain the economy fixture for the subsequent tests.
    try {
      for (const mode of ["normal", "economy", "read_only", "static_only", "maintenance", "legacy-unknown"]) {
        sqlite.prepare("UPDATE system_settings SET operation_mode = ?").run(mode);
        for (const kvValue of [stateJson, null, "{not json", new Error("kv down")]) {
          const calls = { get: 0, head: 0 };
          const r = await call("/api/admin-read/ops/static-builds", ADMIN, { env: {
            KV: { async get(key) { calls.get++; return kvFor(kvValue).get(key); } },
            BUCKET: { async head(key) { calls.head++; return buckets.mixed.head(key); } },
          } });
          assert.equal(r.status, 200, mode);
          assert.equal(r.headers.get("cache-control"), "private, no-store", mode);
          assert.equal(r.stats.statements, 3, mode);
          assert.equal(r.stats.writes, 0, mode);
          assert.deepEqual(calls, { get: 1, head: 4 }, mode);
          assert.ok(Buffer.byteLength(r.text, "utf8") <= 64 * 1024, mode);
          const { sharedInputs: objects, ...actual } = r.body;
          assert.deepEqual(actual, await refPage(kvValue), mode);
          assert.equal(actual.operationMode, mode === "legacy-unknown" ? "normal" : mode);
          assert.equal(actual.maxItemsPerRun, mode === "maintenance" ? 0 : 1);
          assert.equal(actual.rows.length, 80);
          assert.equal(actual.counts.pending, rest.counts.pending);
          assert.deepEqual(objects, sharedInputs, mode);
        }
      }
    } finally {
      sqlite.exec("UPDATE system_settings SET operation_mode = 'economy'");
    }
  });

  test("SEC-799: many backfill reasons aggregate to bounded kind/status counts", async () => {
    const env = { KV: { async get() { return null; } }, BUCKET: { async head() { return null; } } };
    const before = await call("/api/admin-read/ops/static-builds", ADMIN, { env });
    assert.equal(before.status, 200);
    // The previous GROUP BY reason,status returned 150+ distinct rows.
    for (let i = 0; i < 150; i += 1) {
      ins("static_rebuild_queue", {
        id: `sec799-group-${i}`, target_type: "video",
        target_id: `sec799-group-target-${i}`,
        status: i < 110 ? "pending" : "failed", priority: "normal",
        reason: `backfill_video_v2_${i}`, attempt_count: 1,
        created_at: T0 - 50, updated_at: T0 - 50,
      });
    }
    // LIKE '_' is a wildcard; this is *not* a JS-recognized prefix.
    ins("static_rebuild_queue", {
      id: "sec799-group-invalid", target_type: "video",
      target_id: "sec799-group-invalid-target", status: "pending",
      priority: "normal", reason: "backfillXvideo_v2_0",
      attempt_count: 1, created_at: T0 - 50, updated_at: T0 - 50,
    });
    try {
      const aggregateSql = [];
      const d1 = createD1(sqlite);
      const prepare = d1.prepare.bind(d1);
      d1.prepare = (sql) => {
        if (sql.includes("'bf_count' AS kind")) aggregateSql.push(sql);
        return prepare(sql);
      };
      const result = await call("/api/admin-read/ops/static-builds", ADMIN, { env, d1 });
      assert.equal(result.status, 200);
      assert.equal(result.body.backfillQueue.video_v2.pending, before.body.backfillQueue.video_v2.pending + 110);
      assert.equal(result.body.backfillQueue.video_v2.failed, before.body.backfillQueue.video_v2.failed + 40);
      assert.equal(result.body.backfillQueue.user_profile.pending, before.body.backfillQueue.user_profile.pending);
      assert.ok(aggregateSql.length === 1 && aggregateSql[0].includes("GROUP BY a, b") &&
        aggregateSql[0].includes("LIMIT ?"), "aggregate kind/status groups must have a fixed D1 row bound");
      assert.equal(result.stats.statements, 3, "session and two D1 reads");
      assert.equal(result.stats.writes, 0);
      assert.ok(new TextEncoder().encode(result.text).length <= 64 * 1024);
      assert.equal(result.headers.get("cache-control"), "private, no-store");
    } finally {
      sqlite.exec("DELETE FROM static_rebuild_queue WHERE id LIKE 'sec799-group-%'");
    }
  });

  test("SEC-799: invalid LIKE-only failure reasons cannot starve a real backfill error", async () => {
    const env = { KV: { async get() { return null; } }, BUCKET: { async head() { return null; } } };
    const validReason = "backfill_video_v2_sec799";
    const validError = "recognized-video-v2-failure";
    ins("static_rebuild_queue", {
      id: "sec799-shadow-valid", target_type: "video", target_id: "sec799-shadow-valid-target",
      status: "failed", priority: "normal", attempt_count: 1, reason: validReason,
      created_at: T0, updated_at: 4_000_000_000, error: validError,
    });
    // SQL LIKE 'backfill_%' treats '_' as any one character. The 25 newer
    // invalid failures previously occupied all 20 bounded summary rows,
    // so the valid failure above was never shown by the Ops dashboard.
    for (let i = 0; i < 25; i += 1) {
      ins("static_rebuild_queue", {
        id: `sec799-shadow-invalid-${i}`, target_type: "video",
        target_id: `sec799-shadow-invalid-target-${i}`,
        status: "failed", priority: "normal", attempt_count: 1,
        reason: `backfillXvideo_v2_${i}`,
        created_at: T0, updated_at: 4_100_000_000 + i, error: "not-a-backfill-failure",
      });
    }
    try {
      const prepared = [];
      const d1 = createD1(sqlite);
      const originalPrepare = d1.prepare.bind(d1);
      d1.prepare = (sql) => {
        if (sql.includes("'bf_fail' AS kind")) prepared.push(sql);
        return originalPrepare(sql);
      };
      const result = await call("/api/admin-read/ops/static-builds", ADMIN, { env, d1 });
      assert.equal(result.status, 200, result.text.slice(0, 200));
      assert.equal(result.body.backfillQueue.video_v2.lastError, validError);
      assert.ok(prepared.length === 1 && prepared[0].includes("reason GLOB 'backfill_video_v2_*'"),
        "the failure query must use the same exact reason contract as the bounded count query");
      assert.ok(!prepared[0].includes("reason LIKE 'backfill_%'"),
        "LIKE wildcards must not admit non-backfill reasons into the 20-row failure budget");
      assert.equal(result.stats.statements, 3, "session plus two D1 reads");
      assert.equal(result.stats.writes, 0);
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.ok(new TextEncoder().encode(result.text).length <= 64 * 1024);
    } finally {
      sqlite.exec("DELETE FROM static_rebuild_queue WHERE id LIKE 'sec799-shadow-%'");
    }
  });

  test("SEC-799: backfill failure summary and persisted cursor cannot bypass the 64 KiB response budget", async () => {
    const hugeError = "あ".repeat(24_000); // 72,000 UTF-8 bytes, regardless of row-list truncation
    // The D1 boundary itself must not transfer an unlimited diagnostic
    // before the later HTTP/JSON size check runs.
    const kv = (cursor) => ({
      async get() {
        return JSON.stringify({
          schema_version: 1,
          updated_at: 7,
          runs: { video_v2: { status: "running", phase: "items", cursor } },
        });
      },
    });
    const env = (cursor) => ({
      KV: kv(cursor),
      BUCKET: { async head() { return null; } },
    });
    const bodyBytes = (response) => new TextEncoder().encode(response.text).length;
    ins("static_rebuild_queue", {
      id: "sec799-backfill", target_type: "video", target_id: "sec799-target",
      status: "failed", priority: "normal", reason: "backfill_video_v2_799",
      attempt_count: 1, created_at: T0, updated_at: 4_100_000_000, error: hugeError,
    });
    try {
      const seenSql = [];
      const boundedDb = createD1(sqlite);
      const originalPrepare = boundedDb.prepare.bind(boundedDb);
      boundedDb.prepare = (sql) => {
        if (sql.includes("FROM static_rebuild_queue")) seenSql.push(sql);
        return originalPrepare(sql);
      };
      const failed = await call("/api/admin-read/ops/static-builds", ADMIN, {
        d1: boundedDb, env: env("cursor-ok"),
      });
      assert.ok(
        seenSql.some((sql) => sql.includes("CASE WHEN error_omitted THEN ? ELSE error END AS error") &&
          sql.includes("length(CAST(error AS BLOB))")),
        "queue rows must be truncated by the SQL reader before entering JS",
      );
      assert.ok(
        seenSql.some((sql) => sql.includes("'bf_fail' AS kind") && sql.includes("length(CAST(error AS BLOB))")),
        "backfill summary errors must be truncated by the SQL reader before entering JS",
      );
      assert.equal(failed.status, 200, failed.text.slice(0, 200));
      assert.ok(bodyBytes(failed) <= 64 * 1024, "the FULL DTO must fit S2, not only rows");
      assert.equal(failed.body.truncated, true, "diagnostic omission must be signalled");
      assert.equal(failed.body.backfillState.runs.video_v2.cursor, "cursor-ok");
      assert.match(failed.body.backfillQueue.video_v2.lastError, /省略/);
      assert.equal(failed.body.rows.find((row) => row.id === "sec799-backfill")?.error,
        failed.body.backfillQueue.video_v2.lastError);
      assert.doesNotMatch(failed.text, /あ{100}/, "raw oversized provider diagnostic must not leak");
      assert.equal(failed.stats.statements, 3, "session + 2 D1 reads");
      assert.equal(failed.stats.writes, 0);
      assert.equal(failed.headers.get("cache-control"), "private, no-store");
      const omitted = failed.body.backfillQueue.video_v2.lastError;
      const storedError = sqlite.prepare("UPDATE static_rebuild_queue SET error = CAST(? AS TEXT) WHERE id = ?");
      for (const [stored, expected, truncated] of [
        ["\0private-nul-tail", omitted, true],
        ["before\0private-nul-tail", omitted, true],
        ["あ".repeat(341) + "a", "あ".repeat(341) + "a", false],
      ]) {
        storedError.run(Buffer.from(stored), "sec799-backfill");
        const receipt = await call("/api/admin-read/ops/static-builds", ADMIN, { d1: boundedDb, env: env("cursor-ok") });
        assert.equal(receipt.status, 200);
        assert.equal(receipt.body.truncated, truncated);
        assert.equal(receipt.body.backfillQueue.video_v2.lastError, expected);
        assert.equal(receipt.body.rows.find((row) => row.id === "sec799-backfill")?.error, expected);
        assert.doesNotMatch(receipt.text, /private-nul-tail/);
      }
    } finally {
      sqlite.prepare("DELETE FROM static_rebuild_queue WHERE id = ?").run("sec799-backfill");
    }

    // The mutation endpoint only accepts 128 UTF-16 code units of cursor.
    const safeCursor = "あ".repeat(128);
    const normal = await call("/api/admin-read/ops/static-builds", ADMIN, { env: env(safeCursor) });
    assert.equal(normal.status, 200, "a 128-code-unit mutation-valid cursor must survive unchanged");
    assert.equal(normal.body.backfillState.runs.video_v2.cursor, safeCursor);
    assert.ok(bodyBytes(normal) <= 64 * 1024);
    assert.equal(normal.stats.statements, 3);
    assert.equal(normal.stats.writes, 0);

    // The canonical mutation reader allows up to 64 KiB of raw persisted KV
    // state. Three escaped error strings can exceed 4096 raw characters even
    // with short, valid cursors: do not reject those legitimate checkpoints.
    const escaped = '"'.repeat(1000);
    const validLargeState = JSON.stringify({
      schema_version: 1, updated_at: 7,
      runs: Object.fromEntries(["video_v2", "user_profile", "event_crew"].map(
        (kind) => [kind, { status: "running", phase: "items", cursor: "c-ok", last_error: escaped }],
      )),
    });
    assert.ok(validLargeState.length > 4096, "fixture must exceed the former arbitrary cap");
    assert.ok(new TextEncoder().encode(validLargeState).length <= 64 * 1024);
    const largeValid = await call("/api/admin-read/ops/static-builds", ADMIN, {
      env: { KV: { async get() { return validLargeState; } }, BUCKET: { async head() { return null; } } },
    });
    assert.equal(largeValid.status, 200, "valid KV under 64 KiB must not be lost");
    assert.equal(largeValid.body.backfillState.runs.video_v2.cursor, "c-ok");
    assert.equal(largeValid.body.backfillState.runs.user_profile.last_error, escaped);
    assert.ok(bodyBytes(largeValid) <= 64 * 1024);
    assert.equal(largeValid.stats.statements, 3);
    assert.equal(largeValid.stats.writes, 0);

    const rejected128 = await call("/api/admin-read/ops/static-builds", ADMIN, {
      env: env("あ".repeat(129)),
    });
    assert.equal(rejected128.status, 503, "a stored cursor rejected by POST must not be returned as resumable");
    assert.deepEqual(rejected128.body, { error: "unavailable" });
    assert.equal(rejected128.stats.statements, 3);
    assert.equal(rejected128.stats.writes, 0);

    const unsafeCursor = "あ".repeat(30_000);
    const rejected = await call("/api/admin-read/ops/static-builds", ADMIN, { env: env(unsafeCursor) });
    assert.equal(rejected.status, 503, "never shorten a resume cursor into a different actionable token");
    assert.deepEqual(rejected.body, { error: "unavailable" });
    assert.ok(bodyBytes(rejected) <= 64 * 1024);
    assert.equal(rejected.headers.get("cache-control"), "private, no-store");
    assert.equal(rejected.stats.statements, 3);
    assert.equal(rejected.stats.writes, 0);
    assert.doesNotMatch(rejected.text, /あ{100}/);
  });

  test("T02 health (operational view) equals CURRENT and deep diagnostics are allowlisted per check", async () => {
    const { runOperationalHealthChecks } = await import("../../../src/lib/admin/healthChecks.ts");
    ins("x_identity_requests", { id: "xs1", request_type: "merge", status: "pending", requested_by_auth_user_id: "u_alice", source_x_user_id: "alice_x", target_x_user_id: "alice_y", requested_at: nowS - 9 * 86400, updated_at: nowS });
    ins("x_identity_requests", { id: "xs2", request_type: "merge", status: "pending", requested_by_auth_user_id: "u_alice", source_x_user_id: "frank_x", target_x_user_id: "frank_y", requested_at: nowS - 8 * 86400, updated_at: nowS });
    ins("x_identity_requests", { id: "xs3", request_type: "merge", status: "pending", requested_by_auth_user_id: "u_alice", source_x_user_id: "a", target_x_user_id: "b", requested_at: nowS - 100, updated_at: nowS });
    ins("video_moderation_cases", { id: "mc-late", video_id: "va4", case_type: "void", status: "open", due_at: nowS - 50, created_at: T0 });
    for (let i = 0; i < 22; i += 1) notif(`nf${i}`, "video_bulk", "failed", { at: T0 + 500 + i });
    const strip = (list) => list.map(({ note, ...rest }) => ({ ...rest, ...(note ? { note } : {}) }));
    const r = await get("/ops/health");
    assert.deepEqual(r.body, { status: "all", results: canon(strip(await runOperationalHealthChecks(refDb))), error: null });
    assert.equal(r.stats.statements, 2, "session + 1 (CURRENT 9 queries)");
    const byId = Object.fromEntries(r.body.results.map((x) => [x.id, x]));
    assert.equal(byId.notification_failed_volume.status, "warn");
    assert.ok(byId.x_id_merge_pending_stale.count >= 2 && byId.open_moderation_cases_overdue.count >= 1);
    assert.equal((await get("/ops/health?status=info")).body.status, "info");

    const { HEALTH_CHECK_IDS, runHealthChecks } = await import("@flamenode/server-core/admin/healthChecks");
    const deep = await call("/api/admin-read/ops/health?deep=1", ADMIN);
    assert.equal(deep.status, 200);
    assert.deepEqual(deep.body, { status: "all", results: [], error: null, checkIds: [...HEALTH_CHECK_IDS] });
    assert.equal(deep.headers.get("cache-control"), "private, no-store");
    assert.equal(deep.stats.statements, 1, "catalog only performs the session lookup");
    assert.deepEqual((await call("/api/admin-read/ops/health?run=1", ADMIN)).body, deep.body);
    assert.equal(new Set(HEALTH_CHECK_IDS).size, 22);
    // Next treats repeated query keys as arrays; a repeated value is not a
    // scalar opt-in or filter. The other valid alias remains independent.
    for (const [query, expectedStatus, expectedDeep] of [
      ["deep=1&deep=1", "all", false],
      ["deep=1&deep=0", "all", false],
      ["deep=0&deep=1", "all", false],
      ["run=1&run=1", "all", false],
      ["run=1&run=0", "all", false],
      ["run=0&run=1", "all", false],
      ["deep=1&deep=1&run=1&run=1", "all", false],
      ["deep=1&deep=0&run=1", "all", true],
      ["run=1&run=0&deep=1", "all", true],
      ["deep=01&run=0", "all", false],
      ["status=warn&status=warn", "all", false],
      ["status=warn&status=ok", "all", false],
      ["status=ok&status=warn&deep=1", "all", true],
      ["status=info&deep=1&deep=0", "info", false],
      ["status=warn&run=1", "warn", true],
      ["status=ok&deep=1", "ok", true],
    ]) {
      const receipt = await call("/api/admin-read/ops/health?" + query, ADMIN);
      assert.equal(receipt.status, 200, query);
      assert.deepEqual(receipt.body, { ...(expectedDeep ? deep.body : r.body), status: expectedStatus }, query);
      assert.equal(receipt.headers.get("cache-control"), "private, no-store", query);
      assert.equal(receipt.stats.statements, expectedDeep ? 1 : 2, query);
      assert.equal(receipt.stats.writes, 0, query);
    }
    // More than the 10 returned samples: window COUNT must still reflect all
    // eligible rows, not just the LIMIT 10 subset or the 5 UI samples.
    for (let i = 0; i < 12; i++) {
      ins("audit_logs", {
        id: "retention-window-" + i, table_name: "retention_test",
        target_id: "test", operation: "UPDATE", actor_user_id: "u_carol",
        created_at: T0 - 10000 - i,
      });
    }
    const daysRow = sqlite.prepare("SELECT audit_normal_retention_days AS days FROM system_settings LIMIT 1").get();
    const retentionDays = Math.max(7, Number(daysRow?.days ?? 30) || 30);
    const retentionCutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400;
    const expectedRetention = sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE (retention_class IS NULL OR retention_class = 'normal') AND created_at < ?"
    ).get(retentionCutoff).n;
    assert.ok(expectedRetention >= 12, "fixture exercises COUNT beyond LIMIT 10");
    const fullResults = await runHealthChecks(refDb);
    for (const id of HEALTH_CHECK_IDS) {
      const result = await call("/api/admin-read/ops/health/checks/" + encodeURIComponent(id), ADMIN);
      if (id === "like_count_drift") {
        assert.equal(result.status, 503);
        assert.deepEqual(result.body, { error: "unavailable" });
        assert.equal(result.stats.statements, 1, "only the session query runs for the held check");
        assert.equal(result.stats.writes, 0);
        assert.equal(result.headers.get("cache-control"), "private, no-store");
        continue;
      }
      assert.equal(result.status, 200, id + " " + result.text.slice(0, 200));
      const expectedResults = fullResults.filter((row) => row.id === id);
      assert.deepEqual(canon(result.body), canon({ status: "all", results: expectedResults, error: null }), id);
      if (id === "audit_logs_retention_candidates") {
        assert.equal(result.body.results[0]?.count, expectedRetention,
          "COUNT(*) OVER () covers all eligible rows even with sample LIMIT 5");
        assert.equal(result.body.results[0]?.samples.length, 5,
          "the query must return exactly the five displayed retention samples");
      }
      assert.equal(result.headers.get("cache-control"), "private, no-store", id);
      assert.equal(result.stats.writes, 0, id);
      // Every check, including audit retention, has a session + at most 2 D1
      // reads. The retention count and sample share a window-count query.
      assert.ok(result.stats.statements <= 3,
        id + ": session + at most 2 per-check D1 reads (S2 maximum 3)");
      if (id === "audit_logs_retention_candidates") {
        assert.equal(result.stats.statements, 3,
          "retention: session + settings + combined count/sample");
      }
    }
    const unknown = await call("/api/admin-read/ops/health/checks/unknown_check", ADMIN);
    assert.equal(unknown.status, 404);
    assert.equal(unknown.stats.statements, 1);
    const denied = await call("/api/admin-read/ops/health/checks/like_count_drift", "tok-alice");
    assert.equal(denied.status, 403);
    assert.equal(denied.stats.statements, 1);

    // A per-check D1 failure is a fixed 503; never disclose SQL, credentials, or raw provider errors.
    const deepFailD1 = createD1(sqlite);
    const originalDeepPrepare = deepFailD1.prepare;
    deepFailD1.prepare = (statement) => {
      if (/video_events/.test(statement)) throw new Error("secret-d1-internal-not-for-client");
      return originalDeepPrepare(statement);
    };
    const deepFailure = await call("/api/admin-read/ops/health/checks/primary_event_sync", ADMIN, { d1: deepFailD1 });
    assert.equal(deepFailure.status, 503);
    assert.deepEqual(deepFailure.body, { error: "unavailable" });
    assert.equal(deepFailure.headers.get("cache-control"), "private, no-store");
    assert.equal(deepFailure.stats.writes, 0);
    assert.doesNotMatch(deepFailure.text, /secret-d1-internal-not-for-client|SELECT|video_events/);

    const d1 = createD1(sqlite);
    const prepare = d1.prepare;
    d1.prepare = (text) => {
      if (/notification_failed_volume/.test(text)) throw new Error("secret-internal");
      return prepare(text);
    };
    const failed = await call("/api/admin-read/ops/health", ADMIN, { d1 });
    assert.equal(failed.status, 200);
    assert.deepEqual(failed.body, { status: "all", results: [], error: "query_failed" });
    assert.doesNotMatch(failed.text, /secret-internal/);
  });

  test("MIG-0626 U06: per-check mixed reservation groups preserve the CURRENT runner", async () => {
    const { runHealthCheckById } = await import("@flamenode/server-core/admin/healthChecks");
    const prefix = "mig0626-mixed-group-";
    const endpoint = "/api/admin-read/ops/health/checks/reservation_group_user_mix";
    const xIds = sqlite.prepare("SELECT id FROM x_users ORDER BY id LIMIT 2").all().map(r => r.id);
    assert.equal(xIds.length, 2);
    const add = (key, suffix, owner, x, event) => ins("slots", {
      id: prefix + key + "-" + suffix, event_id: event, status: "reserved",
      reservation_group_id: prefix + key, reserved_by_user_id: owner, x_user_id: x,
      updated_at: T0,
    });
    const measure = async () => {
      const receipt = await call(endpoint, ADMIN, { d1: createD1(sqlite) });
      const current = await runHealthCheckById(refDb, "reservation_group_user_mix");
      assert.ok(current);
      assert.equal(receipt.status, 200, receipt.text.slice(0, 160));
      assert.deepEqual(receipt.body, canon({ status: "all", results: [current], error: null }));
      assert.equal(receipt.stats.statements, 2, "session plus CURRENT's single GROUP BY read");
      assert.equal(receipt.stats.writes, 0);
      assert.equal(receipt.headers.get("cache-control"), "private, no-store");
      assert.ok(Buffer.byteLength(receipt.text) <= 64 * 1024);
      return current.count;
    };
    try {
      const initial = await measure();
      // Same identity and cross-event membership retain CURRENT's exact semantics.
      add("same", "a", "u_alice", xIds[0], "ev1");
      add("same", "b", "u_alice", xIds[0], "ev2");
      add("null", "a", null, null, "ev1");
      add("null", "b", "u_alice", xIds[0], "ev2");
      assert.equal(await measure(), initial);
      for (let i = 0; i < 120; i++) {
        const key = String(i).padStart(3, "0");
        add(key, "a", "u_alice", xIds[0], "ev1");
        add(key, "b", i % 2 ? "u_alice" : "u_bob", i % 2 ? xIds[1] : xIds[0], "ev2");
        if ([0, 4, 5, 119].includes(i)) assert.equal(await measure(), initial + i + 1);
      }
    } finally {
      sqlite.prepare("DELETE FROM slots WHERE substr(id, 1, ?) = ?").run(prefix.length, prefix);
    }
  });

  test("MIG-0626 U06 staged slot-pair candidate preserves exact count and ordered samples", async () => {
    const { runBoundedSlotDuplicateStartTimeCandidate, runHealthCheckById } = await import("@flamenode/server-core/admin/healthChecks");
    const { drizzle: d1Drizzle } = await import("drizzle-orm/d1");
    const fixture = createSqlite();
    try {
      for (const id of ["pair-e1", "pair-e2"]) insert(fixture, "events", { id, title: id, updated_at: T0 });
      const add = (id, event_id, start_time, reservation_group_id) => insert(fixture, "slots", {
        id, event_id, start_time, reservation_group_id, status: "available", updated_at: T0,
      });
      const measure = async (expectedCount, oversized = false) => {
        const d1 = createD1(fixture);
        const db = d1Drizzle(d1);
        const before = d1.stats.statements;
        if (oversized) {
          await assert.rejects(() => runBoundedSlotDuplicateStartTimeCandidate(db), /slot-pair diagnostic/);
        } else {
          const result = await runBoundedSlotDuplicateStartTimeCandidate(db);
          assert.equal(result.count, expectedCount);
          assert.equal(result.samples.length, Math.min(expectedCount, 5));
          assert.equal(result.status, expectedCount === 0 ? "ok" : "warn");
          const expected = fixture.prepare(`
            SELECT s1.id AS a,s2.id AS b FROM slots s1 CROSS JOIN slots s2
            WHERE s1.start_time IS NOT NULL AND s2.start_time=s1.start_time
              AND s2.event_id=s1.event_id AND s1.id<s2.id
              AND (s1.reservation_group_id IS NULL OR s2.reservation_group_id IS NULL
                OR s1.reservation_group_id<>s2.reservation_group_id)
            ORDER BY s1.event_id,s1.start_time,s1.id,s2.id LIMIT 5
          `).all().map(row => row.a + " / " + row.b);
          assert.deepEqual(result.samples, expected);
          assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 64 * 1024);
          assert.deepEqual(result, await runHealthCheckById(db, "slot_duplicate_start_time"));
        }
        assert.equal(d1.stats.statements - before, oversized ? 1 : 2, "one candidate statement plus one legacy reference for positive controls");
        assert.equal(d1.stats.writes, 0);
      };
      await measure(0);
      add("a", "pair-e1", 10, "same");
      add("b", "pair-e1", 10, "same");
      add("c", "pair-e1", null, null);
      add("d", "pair-e2", 10, null);
      await measure(0);
      add("e", "pair-e1", 10, null);
      await measure(2);
      add("f", "pair-e1", 10, null);
      await measure(5);
      add("g", "pair-e1", 10, "different");
      await measure(9);
      fixture.exec("DELETE FROM slots");
      for (let i = 0; i < 1500; i++) add("s" + String(i).padStart(4, "0"), "pair-e1", 100, "g" + i);
      await measure(1500 * 1499 / 2);
      fixture.exec("DELETE FROM slots");
      for (let i = 0; i < 150; i++) add("s" + String(i).padStart(3, "0"), "pair-e1", Math.floor(i / 3), "g" + i);
      await measure(150);
      fixture.exec("DELETE FROM slots");
      add("あ".repeat(1666) + "a", "pair-e1", 100, null);
      add("あ".repeat(1666) + "b", "pair-e1", 100, null);
      await measure(1);
      add("!oversized" + "a".repeat(10000), "pair-e1", 100, null);
      await measure(3, true);
    } finally {
      fixture.close();
    }
  });

  test("MIG-0626 U06 staged slot-pair receipt rejects missing, inconsistent and oversized samples", async () => {
    const { runBoundedSlotDuplicateStartTimeCandidate } = await import("@flamenode/server-core/admin/healthChecks");
    const keys = ["left_id", "right_id", "total_count", "sample_ok"];
    const row = (left = "a", right = "b", count = 1, ok = 1) => [left, right, count, ok];
    const cases = [
      [[[null, null, 0, 1]], true],
      [[row()], true],
      [[row("a", "b", "2"), row("a", "c", "2")], true],
      // Shared endpoints, colliding display strings, and distinct Unicode
      // spellings are legitimate; only pair identity must be unique.
      [[row("a / b", "c", 2), row("a", "b / c", 2)], true],
      [[row("", "a", 2), row("", "b", 2)], true],
      [[row("\u00e9", "x", 2), row("e\u0301", "x", 2)], true],
      [[row("\ue000", "\u{10000}")], true],
      [[row("a", "a")], false],
      [[row("", "")], false],
      [[row("a", "b", 2), row("a", "b", 2)], false],
      [[row("a", "b", 2), row("b", "a", 2)], false],
      [[row("a", "b", 120), row("a", "c", 120), row("b", "c", 120),
        row("a", "d", 120), row("b", "a", 120)], false],
      [Array.from({ length: 5 }, (_, i) => row("a", "b" + i, Number.MAX_SAFE_INTEGER)), true],
      [[row("あ".repeat(1666) + "a", "あ".repeat(1666) + "b")], true],
      [[], false],
      [[row("a", "b", 2)], false],
      [[row("a", "b", 2), row("a", "c", 3)], false],
      [[row("a", "b", 0)], false],
      [[[null, null, 0, 0]], false],
      [[[null, null, 1, 1]], false],
      [[row("a", "b", "9007199254740992")], false],
      [[row("a", "b", "01")], false],
      [[row("a", "b", 1, 0)], false],
      [[row("a", "b", 1, 2)], false],
      [[row(7, "b")], false],
      [[row("a".repeat(5001), "b".repeat(5000))], false],
      [[row("あ".repeat(1667), "い".repeat(1667))], false],
      [[row("a", "b", 1), row("a", "c", 1)], false],
      [[[null, null, 0]], false],
    ];
    for (const [arrays, accepted] of cases) {
      for (const named of [false, true]) {
        const rows = named ? arrays.map(values => Object.fromEntries(values.map((v, i) => [keys[i], v]))) : arrays;
        let calls = 0;
        const db = { all: async () => { calls++; return rows; } };
        if (accepted) {
          const result = await runBoundedSlotDuplicateStartTimeCandidate(db);
          assert.equal(result.count, Number(arrays[0][2]));
          assert.equal(result.samples.length, Math.min(result.count, 5));
        } else {
          await assert.rejects(() => runBoundedSlotDuplicateStartTimeCandidate(db), /diagnostic/);
        }
        assert.equal(calls, 1);
      }
    }
  });


  test("MIG-0626 U06: operational health never transfers undisplayed sample rows", async () => {
    const fixture = createSqlite();
    seed(fixture);
    const endpoint = "/api/admin-read/ops/health";
    const ids = [
      "notification_processing_stuck", "notification_failed_volume",
      "open_moderation_cases_overdue", "x_id_merge_pending_stale",
    ];
    const now = Math.floor(Date.now() / 1000);
    try {
      fixture.exec("DELETE FROM notification_outbox; DELETE FROM video_moderation_cases; DELETE FROM x_identity_requests");
      // Keep all displayed identifiers short. Each remaining eligible row has
      // an oversized identifier, so a Worker-side slice alone cannot pass.
      for (let i = 0; i < 10; i++) {
        const suffix = i < 5 ? "" : "-discarded-" + "x".repeat(100_000);
        insert(fixture, "notification_outbox", {
          id: "failure-" + i + suffix, type: "video_bulk", status: "failed",
          recipient_user_id: "u_alice", payload_json: "{}", created_at: T0 + 10 - i,
        });
        insert(fixture, "notification_outbox", {
          id: "stuck-" + i + suffix, type: "video_bulk", status: "processing",
          recipient_user_id: "u_alice", payload_json: "{}", created_at: T0,
          processing_started_at: now - 3600 + i,
        });
        insert(fixture, "video_moderation_cases", {
          id: "overdue-" + i + suffix, video_id: "va4", case_type: "void",
          status: "open", due_at: now - 3600 + i, created_at: T0,
        });
        insert(fixture, "x_identity_requests", {
          id: "merge-" + i + suffix, request_type: "merge", status: "pending",
          requested_by_auth_user_id: "u_alice", source_x_user_id: "alice_x",
          target_x_user_id: "alice_y", requested_at: now - 9 * 86400 + i, updated_at: now,
        });
      }
      const d1 = createD1(fixture);
      const prepare = d1.prepare;
      const receipts = [];
      d1.prepare = statement => {
        if (!statement.includes("'system_settings_single_row' AS check_id")) return prepare(statement);
        const wrap = stmt => ({
          ...stmt,
          bind: (...args) => wrap(stmt.bind(...args)),
          async all() {
            const receipt = await stmt.all();
            receipts.push(receipt.results);
            return receipt;
          },
        });
        return wrap(prepare(statement));
      };
      const result = await call(endpoint, ADMIN, { d1 });
      assert.equal(result.status, 200, result.text);
      assert.equal(result.stats.statements, 2);
      assert.equal(result.stats.writes, 0);
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].length, 21);
      assert.ok(receipts[0].every(row => row.sample_admitted === 1));
      const prefixes = ["stuck-", "failure-", "overdue-", "merge-"];
      for (const [index, id] of ids.entries()) {
        const rows = receipts[0].filter(row => row.check_id === id);
        assert.equal(rows.length, 5, id);
        assert.deepEqual(rows.map(row => row.total_count), [10, 10, 10, 10, 10], id);
        assert.deepEqual(rows.map(row => row.a), Array.from({ length: 5 }, (_, i) => prefixes[index] + i), id);
        const displayed = result.body.results.find(row => row.id === id);
        assert.equal(displayed.count, 10, id);
        assert.equal(displayed.samples.length, 5, id);
        assert.ok(displayed.samples.every((sample, i) => sample.startsWith(prefixes[index] + i + " ")), id);
      }
      assert.ok(receipts[0].every(row => [row.a, row.b, row.c].every(value =>
        typeof value !== "string" || !value.includes("-discarded-"))));
      assert.ok(Buffer.byteLength(result.text) <= 64 * 1024);
    } finally {
      fixture.close();
    }
  });



  test("MIG-0626 U06 operational health requires complete explicit count/sample receipts", async () => {
    const fixture = createSqlite();
    seed(fixture);
    const endpoint = "/api/admin-read/ops/health";
    const ids = ["system_settings_single_row", "notification_processing_stuck", "notification_failed_volume",
      "open_moderation_cases_overdue", "x_id_merge_pending_stale"];
    let getterCalls = 0;
    try {
      fixture.exec("DELETE FROM notification_outbox; DELETE FROM video_moderation_cases; DELETE FROM x_identity_requests");
      const request = async (mutate = rows => rows) => {
        const d1 = createD1(fixture);
        const prepare = d1.prepare;
        let captured;
        d1.prepare = statement => {
          if (!statement.includes("'system_settings_single_row' AS check_id")) return prepare(statement);
          const wrap = stmt => ({
            ...stmt,
            bind: (...args) => wrap(stmt.bind(...args)),
            async all() {
              const receipt = await stmt.all();
              captured = receipt.results;
              return { ...receipt, results: mutate(captured.map(row => ({ ...row }))) };
            },
          });
          return wrap(prepare(statement));
        };
        const response = await call(endpoint, ADMIN, { d1 });
        assert.equal(response.stats.statements, 2);
        assert.equal(response.stats.writes, 0);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        return { response, captured };
      };
      const baseline = await request();
      assert.equal(baseline.response.status, 200);
      assert.deepEqual(baseline.captured.map(row => row.check_id), ids);
      for (const row of baseline.captured.slice(1)) {
        assert.equal(row.total_count, 0);
        assert.deepEqual([row.a, row.b, row.c], [null, null, null]);
        assert.equal(row.sample_admitted, 1);
      }
      assert.ok(baseline.response.body.results.slice(1).every(row => row.count === 0 && row.samples.length === 0));
      const bad = [
        ...ids.map(id => rows => rows.filter(row => row.check_id !== id)),
        rows => [...rows, { ...rows[0] }],
        rows => rows.map((row, i) => i === 1 ? { ...row, check_id: "unknown" } : row),
        rows => rows.map((row, i) => i === 1 ? { ...row, total_count: -1 } : row),
        rows => rows.map((row, i) => i === 1 ? { ...row, total_count: "0" } : row),
        rows => rows.map((row, i) => i === 1 ? { ...row, sample_admitted: "1" } : row),
        rows => rows.map((row, i) => i === 1 ? { ...row, a: "fake" } : row),
        rows => rows.map((row, i) => i === 1 ? Object.create(row) : row),
        rows => rows.map((row, i) => i === 1 ? Object.defineProperty(row, "total_count", { get() { getterCalls++; return 0; } }) : row),
        rows => { delete rows[1]; return rows; },
      ];
      for (const mutate of bad) {
        const { response } = await request(mutate);
        assert.equal(response.status, 503, response.text);
        assert.deepEqual(response.body, { error: "unavailable" });
      }
      assert.equal(getterCalls, 0);
      for (let i = 0; i < 6; i++) insert(fixture, "notification_outbox", {
        id: "receipt-failed-" + i, type: "video_bulk", status: "failed", recipient_user_id: "u_alice",
        payload_json: "{}", created_at: T0 + i,
      });
      const full = await request();
      assert.equal(full.response.status, 200, full.response.text);
      const failed = full.response.body.results.find(row => row.id === "notification_failed_volume");
      assert.equal(failed.count, 6);
      assert.equal(failed.samples.length, 5);
      const isFailed = row => row.check_id === "notification_failed_volume";
      for (const mutate of [
        rows => rows.filter(row => row.a !== "receipt-failed-5"),
        rows => rows.map(row => row.a === "receipt-failed-4" ? { ...row, a: "receipt-failed-5" } : row),
        rows => rows.map(row => row.a === "receipt-failed-4" ? { ...row, total_count: 7 } : row),
        rows => rows.map(row => isFailed(row) ? { ...row, b: { toString() { getterCalls++; return "bad"; } } } : row),
      ]) {
        const { response } = await request(mutate);
        assert.equal(response.status, 503, response.text);
        assert.deepEqual(response.body, { error: "unavailable" });
      }
      assert.equal(getterCalls, 0);
    } finally { fixture.close(); }
  });

  test("MIG-0626 U06: operational health admits exactly 10000 raw UTF-8 sample bytes and rejects overflow or invalid storage", async () => {
    const fixture = createSqlite();
    seed(fixture);
    const endpoint = "/api/admin-read/ops/health";
    const d1 = createD1(fixture);
    const prepare = d1.prepare;
    const receipts = [];
    d1.prepare = statement => {
      if (!statement.includes("'system_settings_single_row' AS check_id")) return prepare(statement);
      const wrap = stmt => ({
        ...stmt,
        bind: (...args) => wrap(stmt.bind(...args)),
        async all() {
          const receipt = await stmt.all();
          receipts.push(receipt.results);
          return receipt;
        },
      });
      return wrap(prepare(statement));
    };
    try {
      fixture.exec("DELETE FROM notification_outbox; DELETE FROM video_moderation_cases; DELETE FROM x_identity_requests");
      // 2,998 + 1,750 + 1,750 + 1,751 + 1,751 = exactly 10,000 UTF-8 bytes.
      const ids = [
        "あ".repeat(999),
        "b".repeat(1748) + "1",
        "b".repeat(1748) + "2",
        "c".repeat(1749) + "3",
        "c".repeat(1749) + "4",
      ];
      for (const [index, id] of ids.entries()) {
        insert(fixture, "notification_outbox", {
          id, type: "x", status: "failed", recipient_user_id: "u_alice",
          payload_json: "{}", created_at: T0 + 10 - index,
        });
      }

      const exact = await call(endpoint, ADMIN, { d1 });
      assert.equal(exact.status, 200, exact.text);
      assert.equal(exact.stats.statements, 2);
      assert.equal(exact.stats.writes, 0);
      assert.equal(exact.headers.get("cache-control"), "private, no-store");
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].length, 9, "one system row, five failed samples and three zero receipts");
      assert.ok(receipts[0].every(row => row.sample_admitted === 1));
      const exactRows = receipts[0].filter(row => row.check_id === "notification_failed_volume");
      assert.equal(exactRows.length, 5);
      assert.deepEqual(exactRows.map(row => row.a), ids);
      assert.ok(exactRows.every(row => row.b === "x" && row.total_count === 5));
      assert.equal(exact.body.results.find(row => row.id === "notification_failed_volume").samples.length, 5);
      assert.ok(Buffer.byteLength(exact.text) <= 64 * 1024);

      // One additional ASCII byte crosses the aggregate cap; all sample fields are suppressed in SQL.
      const expandedId = ids[4] + "z";
      fixture.prepare("UPDATE notification_outbox SET id = ? WHERE id = ?").run(expandedId, ids[4]);
      const over = await call(endpoint, ADMIN, { d1 });
      assert.equal(over.status, 503);
      assert.equal(over.body.error, "unavailable");
      assert.equal(over.stats.statements, 4);
      assert.equal(over.stats.writes, 0);
      assert.equal(over.headers.get("cache-control"), "private, no-store");
      assert.equal(receipts.length, 2);
      assert.ok(receipts[1].every(row => row.sample_admitted === 0));
      assert.ok(receipts[1].every(row => [row.a, row.b, row.c].every(value => value === null)));
      assert.equal(receipts[1].find(row => row.check_id === "notification_failed_volume").total_count, 5);

      // Invalid storage classes also fail closed without transferring the offending value.
      fixture.prepare("UPDATE notification_outbox SET id = ? WHERE id = ?").run(ids[4], expandedId);
      fixture.prepare("UPDATE notification_outbox SET type = ? WHERE id = ?").run(Buffer.from("x"), ids[0]);
      const malformed = await call(endpoint, ADMIN, { d1 });
      assert.equal(malformed.status, 503);
      assert.equal(malformed.body.error, "unavailable");
      assert.equal(malformed.stats.statements, 6);
      assert.equal(malformed.stats.writes, 0);
      assert.ok(receipts[2].every(row => row.sample_admitted === 0));
      assert.ok(receipts[2].every(row => [row.a, row.b, row.c].every(value => value === null)));

      // Two groups each fit under 10,000 bytes, but their combined transfer does not.
      fixture.exec("DELETE FROM notification_outbox; DELETE FROM video_moderation_cases");
      for (let i = 0; i < 5; i++) {
        insert(fixture, "notification_outbox", {
          id: "failed-" + "f".repeat(1092) + i, type: "x", status: "failed",
          recipient_user_id: "u_alice", payload_json: "{}", created_at: T0 + 10 - i,
        });
        insert(fixture, "video_moderation_cases", {
          id: "overdue-" + "o".repeat(1091) + i, video_id: "v", case_type: "void",
          status: "open", due_at: Math.floor(Date.now() / 1000) - 3600 + i, created_at: T0,
        });
      }
      const aggregate = await call(endpoint, ADMIN, { d1 });
      assert.equal(aggregate.status, 503);
      assert.equal(aggregate.body.error, "unavailable");
      assert.equal(aggregate.stats.statements, 8);
      assert.equal(aggregate.stats.writes, 0);
      assert.ok(receipts[3].every(row => row.sample_admitted === 0));
      assert.ok(receipts[3].every(row => [row.a, row.b, row.c].every(value => value === null)));
      assert.equal(receipts[3].filter(row => row.check_id === "notification_failed_volume").length, 5);
      assert.equal(receipts[3].filter(row => row.check_id === "open_moderation_cases_overdue").length, 5);
      assert.ok(receipts[3].filter(row => ["notification_failed_volume", "open_moderation_cases_overdue"].includes(row.check_id))
        .every(row => row.total_count === 5));
      assert.ok(receipts[3].filter(row => ["notification_processing_stuck", "x_id_merge_pending_stale"].includes(row.check_id))
        .every(row => row.total_count === 0));
    } finally {
      fixture.close();
    }
  });

  test("MIG-0626 U06: per-check failed notifications preserve CURRENT count and newest-first samples", async () => {
    const { runHealthCheckById } = await import("@flamenode/server-core/admin/healthChecks");
    const { drizzle: d1Drizzle } = await import("drizzle-orm/d1");
    const fixture = createSqlite();
    seed(fixture);
    const endpoint = "/api/admin-read/ops/health/checks/notification_failed_volume";
    const add = (id, type, status, at) => insert(fixture, "notification_outbox", {
      id, type, status, recipient_user_id: "u_alice", payload_json: "{}",
      attempt_count: 0, created_at: at,
    });
    try {
      fixture.exec("DELETE FROM notification_outbox");
      fixture.exec("CREATE INDEX IF NOT EXISTS mig0626_u06_failed_created_at_desc ON notification_outbox(status, created_at DESC)");
      add("excluded-sent", "video_bulk", "sent", T0 + 999);
      add("excluded-dead-letter", "video_bulk", "dead_letter", T0 + 999);
      const measure = async (expectedCount) => {
        // CURRENT orders by created_at DESC; tie order remains the underlying query's behavior.
        fixture.exec("PRAGMA reverse_unordered_selects = " + (expectedCount % 2 === 0 ? "OFF" : "ON"));
        const receipt = await call(endpoint, ADMIN, { d1: createD1(fixture) });
        const current = await runHealthCheckById(d1Drizzle(createD1(fixture)), "notification_failed_volume");
        assert.ok(current);
        assert.equal(current.count, expectedCount);
        assert.equal(receipt.status, 200, receipt.text.slice(0, 160));
        assert.deepEqual(receipt.body, canon({ status: "all", results: [current], error: null }));
        assert.equal(receipt.stats.statements, 3, "session plus CURRENT's count and ordered sample reads");
        assert.equal(receipt.stats.writes, 0);
        assert.equal(receipt.headers.get("cache-control"), "private, no-store");
        assert.ok(Buffer.byteLength(receipt.text) <= 64 * 1024);
      };
      await measure(0);
      for (let i = 0; i < 21; i++) {
        const createdAt = i < 5
          ? T0 + 100 + i
          : T0 + 10 + Math.floor((i - 5) / 2); // unique visible prefix, tied rows behind it
        add("failure-" + i, i % 2 ? "video_bulk" : "chapter_added", "failed", createdAt);
        if ([0, 3, 4, 5, 9, 18, 19, 20].includes(i)) await measure(i + 1);
      }

      // Preserve CURRENT's full query semantics but refuse an HTTP envelope
      // that cannot be represented below the fixed 64 KiB response ceiling.
      const oversizedId = "private-sample-" + "x".repeat(70_000);
      add(oversizedId, "video_bulk", "failed", T0 + 200);
      const oversized = await call(endpoint, ADMIN, { d1: createD1(fixture) });
      assert.equal(oversized.status, 503);
      assert.deepEqual(oversized.body, { error: "unavailable" });
      assert.equal(oversized.stats.statements, 3);
      assert.equal(oversized.stats.writes, 0);
      assert.equal(oversized.headers.get("cache-control"), "private, no-store");
      assert.doesNotMatch(oversized.text, /private-sample-/);
    } finally {
      fixture.close();
    }
  });

  test("MIG-0626 U06: per-check like-count is held without running the CURRENT X-keyed scan", async () => {
    const { runHealthCheckById } = await import("@flamenode/server-core/admin/healthChecks");
    const endpoint = "/api/admin-read/ops/health/checks/like_count_drift";
    const prefix = "mig0626-like-x-";
    const authIds = Array.from({ length: 120 }, (_, i) => prefix + "auth-" + i);
    const xId = (i) => prefix + "x-" + i;
    const video = (id, stored) => ins("videos", {
      id, title: id, creator_display_name: "fixture", submitted_by_user_id: "u_carol",
      visibility_status: "private", app_like_count: stored, created_at: T0,
    });
    const legacyInteraction = (id, i, type) => ins("video_interactions", {
      x_user_id: xId(i), video_id: id, interaction_type: type, created_at: T0,
    });
    const authInteraction = (id, i, type) => ins("video_interactions_auth", {
      auth_user_id: authIds[i], video_id: id, interaction_type: type, created_at: T0,
    });
    const measure = async (token = ADMIN) => call(endpoint, token, { d1: createD1(sqlite) });
    const assertHeld = async () => {
      const receipt = await measure();
      assert.equal(receipt.status, 503);
      assert.deepEqual(receipt.body, { error: "unavailable" });
      assert.equal(receipt.headers.get("cache-control"), "private, no-store");
      assert.equal(receipt.stats.statements, 1);
      assert.equal(receipt.stats.writes, 0);
      assert.ok(Buffer.byteLength(receipt.text) <= 64 * 1024);
      const current = await runHealthCheckById(refDb, "like_count_drift");
      assert.ok(current);
      return current;
    };

    sqlite.exec("SAVEPOINT mig0626_like_x_current");
    try {
      sqlite.exec("UPDATE videos SET app_like_count = 0; DELETE FROM video_interactions_auth; DELETE FROM video_interactions");
      for (let i = 0; i < 110; i++) {
        ins("x_users", { id: xId(i), x_name: xId(i), approval_status: "approved" });
      }
      for (let i = 0; i < authIds.length; i++) {
        ins("user", {
          id: authIds[i], name: authIds[i], email: authIds[i] + "@example.test",
          role: "user", created_at: T0,
        });
      }

      const emptyCurrent = await assertHeld();
      assert.equal(emptyCurrent.count, 0, "no eligible stored-like videos skips CURRENT's interaction read");

      const cases = [
        ["00-zero", 0, 5, 5, 0],
        ["abs-below", 4, 0, 0, 0],
        ["04-abs-equal", 5, 0, 0, 0],
        ["03-abs-above", 6, 0, 0, 0],
        ["ratio-below", 105, 110, 110, 0],
        ["ratio-equal", 104, 110, 110, 0],
        ["02-ratio-above", 103, 110, 110, 0],
        ["01-ratio-tie", 95, 100, 100, 0],
        ["auth-only-does-not-mask-x-drift", 6, 0, 6, 0],
        ["x-count-matches-auth-differs", 5, 5, 0, 0],
        ["bookmarks-not-likes", 5, 0, 0, 8],
      ];
      for (const [suffix, stored, legacyLikes, authLikes, authBookmarks] of cases) {
        const id = prefix + suffix;
        video(id, stored);
        for (let i = 0; i < legacyLikes; i++) legacyInteraction(id, i, "like");
        for (let i = 0; i < authLikes; i++) authInteraction(id, i, "like");
        for (let i = 0; i < authBookmarks; i++) {
          legacyInteraction(id, i, "bookmark");
          authInteraction(id, i, "bookmark");
        }
      }

      const firstCurrent = await assertHeld();
      assert.equal(firstCurrent.count, 7);
      assert.equal(firstCurrent.samples.length, 5);
      assert.match(firstCurrent.samples[0], /04-abs-equal/);
      assert.match(firstCurrent.samples[4], /01-ratio-tie/);

      // Independent fixture oracle for the legacy X-keyed population and thresholds.
      const legacyVideoRows = sqlite.prepare(
        "SELECT id, app_like_count AS stored FROM videos WHERE app_like_count >= 1",
      ).all();
      const legacyInteractionRows = sqlite.prepare(
        "SELECT video_id, COUNT(*) AS cnt FROM video_interactions WHERE interaction_type = 'like' GROUP BY video_id",
      ).all();
      const legacyMap = new Map(legacyInteractionRows.map((row) => [row.video_id, Number(row.cnt)]));
      const legacyDriftIds = new Set();
      for (const row of legacyVideoRows) {
        const actual = legacyMap.get(row.id) ?? 0;
        const threshold = Math.max(5, Math.ceil(actual / 20));
        if (Math.abs(Number(row.stored) - actual) >= threshold) legacyDriftIds.add(row.id);
      }
      assert.ok(!legacyVideoRows.some((row) => row.id === prefix + "00-zero"), "CURRENT excludes stored zero");
      assert.ok(legacyDriftIds.has(prefix + "auth-only-does-not-mask-x-drift"), "Auth-only rows do not hide X-keyed drift");
      assert.ok(!legacyDriftIds.has(prefix + "x-count-matches-auth-differs"), "matching X rows remain healthy even when Auth rows differ");
      assert.ok(legacyDriftIds.has(prefix + "bookmarks-not-likes"), "bookmarks do not count as likes");

      // More than 100 healthy rows plus seven drifts: CURRENT still counts all
      // eligible videos and returns only the first five in its table scan order.
      for (let i = 0; i < 120; i++) {
        const id = prefix + "zz-healthy-" + String(i).padStart(3, "0");
        video(id, 1);
        legacyInteraction(id, 0, "like");
        authInteraction(id, 0, "like");
      }
      for (let i = 0; i < 7; i++) video(prefix + "zz-aggregate-" + i, 6);
      const manyCurrent = await assertHeld();
      assert.equal(manyCurrent.count, 14);
      assert.deepEqual(manyCurrent.samples, firstCurrent.samples);

      // The held route must not read even when CURRENT contains an oversized sample.
      sqlite.exec("UPDATE videos SET app_like_count = 0; DELETE FROM video_interactions_auth; DELETE FROM video_interactions");
      const oversizedId = prefix + "oversized-" + "x".repeat(70_000);
      video(oversizedId, 6);
      const oversized = await measure();
      assert.equal(oversized.status, 503);
      assert.deepEqual(oversized.body, { error: "unavailable" });
      assert.equal(oversized.stats.statements, 1);
      assert.equal(oversized.stats.writes, 0);
      assert.equal(oversized.headers.get("cache-control"), "private, no-store");
      assert.doesNotMatch(oversized.text, /oversized-/);

      const denied = await measure("tok-alice");
      assert.equal(denied.status, 403);
      assert.equal(denied.stats.statements, 1);
      assert.equal(denied.stats.writes, 0);
    } finally {
      sqlite.exec("ROLLBACK TO mig0626_like_x_current; RELEASE mig0626_like_x_current");
    }
  });

  test("MIG-0626 U06: X like-count summary and sample receipt rejects incomplete or inconsistent provider rows", async () => {
    const { runBoundedLikeCountDriftCandidate } = await import("@flamenode/server-core/admin/healthChecks");
    const keys = ["invalid_count", "drift_count", "id", "id_bytes", "stored", "actual", "diff",
      "threshold", "ratio_threshold", "ratio_triggered"];
    const sample = (id = "v1", count = 1, actual = 0, stored = 6) => {
      const ratio = Math.floor(actual / 20) + (actual % 20 === 0 ? 0 : 1);
      return ["0", String(count), id, Buffer.byteLength(id), String(stored), String(actual),
        String(Math.abs(stored - actual)), String(Math.max(5, ratio)), String(ratio), ratio >= 5 ? 1 : 0];
    };
    const empty = ["0", "0", null, null, null, null, null, null, null, null];
    const set = (row, index, value) => row.map((item, i) => i === index ? value : item);
    const cases = [
      ["empty", [empty], true],
      ["single", [sample()], true],
      ["two", [sample("a", 2), sample("b", 2)], true],
      ["five of seven", Array.from({ length: 5 }, (_, i) => sample("v" + i, 7)), true],
      ["ratio 101", [sample("a", 1, 101, 1)], true],
      ["maximum safe actual", [sample("a", 1, Number.MAX_SAFE_INTEGER, 1)], true],
      ["stored zero outside selected population", [sample("a", 1, 101, 0)], false],
      ["UTF-8 identifier", [sample("\u901a\u77e5\u{1f600}")], true],
      ["exact 256 UTF-8 bytes", [sample("\u{1f600}".repeat(64))], true],
      ["inconsistent identifier length", [set(sample("a"), 3, 2)], false],
      ["inconsistent UTF-8 identifier length", [set(sample("\u901a\u77e5\u{1f600}"), 3, 3)], false],
      ["UTF-8 identifier exceeds byte cap", [sample("\u{1f600}".repeat(65))], false],
      ["missing rows", [sample("a", 2)], false],
      ["missing all samples", [["0", "1", ...empty.slice(2)]], false],
      ["inconsistent repeated count", [sample("a", 2), sample("b", 3)], false],
      ["later invalid summary", [sample("a", 2), set(sample("b", 2), 0, "1")], false],
      ["false empty with actual", [set(empty, 5, "1")], false],
      ["missing empty field", [empty.slice(0, 9)], false],
      ["extra empty rows", [empty, empty], false],
      ["extra sample", [sample(), sample("b")], false],
      ["wrong low ratio", [set(set(set(sample("a", 1, 101, 1), 7, "5"), 8, "0"), 9, 0)], false],
      ["wrong high ratio", [set(set(set(sample("a", 1, 101, 1), 7, "7"), 8, "7"), 9, 1)], false],
      ["oversized id", [sample("a".repeat(257))], false],
      ["wrong diff", [set(sample(), 6, "7")], false],
      ["unsafe count", [set(sample(), 1, "9007199254740992")], false],
      ["zero plus sample", [sample("a", 0)], false],
      ["maximum safe numeric actual", [sample("a", 1, Number.MAX_SAFE_INTEGER, 1).map((v, i) => i === 2 ? v : Number(v))], true],
      ["leading zero", [set(sample(), 4, "06")], false],
      ["noncanonical sign", [set(sample(), 4, "+6")], false],
      ["trailing newline", [set(sample(), 4, "6\n")], false],
      ...[0, 1, 3, 4, 5, 6, 7, 8, 9].flatMap(index => [
        ["17-digit diagnostic field " + index, [set(sample(), index, "1".repeat(17))], false],
        ["oversized diagnostic field " + index, [set(sample(), index, "9".repeat(65536))], false],
      ]),
    ];
    for (const [label, arrays, accepted] of cases) {
      for (const objectRows of [false, true]) {
        const rows = objectRows ? arrays.map(row => Object.fromEntries(row.map((value, i) => [keys[i], value]))) : arrays;
        let calls = 0;
        const db = { all: async () => { calls++; return rows; } };
        if (accepted) {
          const result = await runBoundedLikeCountDriftCandidate(db);
          assert.equal(result.count, Number(arrays[0][1]), label);
          assert.equal(result.samples.length, Math.min(result.count, 5), label);
          assert.equal(result.status, result.count === 0 ? "ok" : "warn", label);
        } else {
          await assert.rejects(() => runBoundedLikeCountDriftCandidate(db), /diagnostic/, label);
        }
        assert.equal(calls, 1, label);
      }
    }

    // A plain object is not a successful empty receipt, even when it carries
    // plausible row data. Fail closed after the one bounded provider read.
    let nonArrayReads = 0;
    const malformedDb = {
      all: async () => {
        nonArrayReads++;
        return { results: [sample()] };
      },
    };
    await assert.rejects(() => runBoundedLikeCountDriftCandidate(malformedDb), /diagnostic/);
    assert.equal(nonArrayReads, 1);
  });

  test("MIG-0626 U06: staged health receipts reject duplicate decoded identities", async () => {
    const {
      runBoundedReservationGroupUserMixCandidate,
      runBoundedLikeCountDriftCandidate,
      runBoundedNotificationFailedVolumeCandidate,
    } = await import("@flamenode/server-core/admin/healthChecks");
    const like = (id, count, stored = 6) => ["0", String(count), id,
      Buffer.byteLength(id, "utf8"), String(stored), "0", String(stored), "5", "0", 0];
    const group = (id, count) => [id, count, 1];
    const notification = (id, count, seq, type = "video_approved") => [id, type, count, 1, seq];
    const utf8 = "\u901a\u77e5\u{1f600}";
    const groups = [
      {
        runner: runBoundedReservationGroupUserMixCandidate,
        keys: ["reservation_group_id", "total_count", "sample_ok"],
        rows: [
          [[group(null, 0)], true],
          [[group("a", 2), group(utf8, 2)], true],
          [Array.from({ length: 5 }, (_, i) => group("g" + i, 7)), true],
          [[group("a", 2), group("a", 2)], false],
          [[group(utf8, 2), group(utf8, 2)], false],
        ],
        count: row => row[1],
      },
      {
        runner: runBoundedLikeCountDriftCandidate,
        keys: ["invalid_count", "drift_count", "id", "id_bytes", "stored", "actual", "diff",
          "threshold", "ratio_threshold", "ratio_triggered"],
        rows: [
          [[["0", "0", null, null, null, null, null, null, null, null]], true],
          [[like("a", 2), like(utf8, 2)], true],
          [Array.from({ length: 5 }, (_, i) => like("v" + i, 7)), true],
          [[like("a", 2), like("a", 2)], false],
          [[like(utf8, 2, 6), like(utf8, 2, 7)], false],
        ],
        count: row => Number(row[1]),
      },
      {
        runner: runBoundedNotificationFailedVolumeCandidate,
        keys: ["notification_id", "notification_type", "total_count", "sample_ok", "seq"],
        rows: [
          [[[null, null, 0, 1, null]], true],
          [[notification("a", 2, 1), notification(utf8, 2, 2)], true],
          [Array.from({ length: 5 }, (_, i) => notification("n" + i, 7, i + 1)), true],
          [[notification("a", 2, 1), notification("a", 2, 2)], false],
          [[notification(utf8, 2, 1), notification(utf8, 2, 2, "video_bulk")], false],
        ],
        count: row => row[2],
      },
    ];
    for (const { runner, keys, rows, count } of groups) {
      for (const [arrays, accepted] of rows) {
        for (const named of [false, true]) {
          const receipt = named ? arrays.map(values =>
            Object.fromEntries(values.map((value, i) => [keys[i], value]))) : arrays;
          let calls = 0;
          const db = { all: async () => { calls++; return receipt; } };
          if (accepted) {
            const result = await runner(db);
            assert.equal(result.count, count(arrays[0]));
            assert.equal(result.samples.length, Math.min(result.count, 5));
          } else {
            await assert.rejects(() => runner(db), /duplicate .*diagnostic identifier|duplicate .*diagnostic sample identifier/);
          }
          assert.equal(calls, 1);
        }
      }
    }
  });

  test("MIG-0626 U06: staged health receipt fields must be own data columns", async () => {
    const {
      runBoundedReservationGroupUserMixCandidate,
      runBoundedSlotDuplicateStartTimeCandidate,
      runBoundedLikeCountDriftCandidate,
      runBoundedNotificationFailedVolumeCandidate,
      runBoundedAuditRetentionCandidate,
    } = await import("@flamenode/server-core/admin/healthChecks");
    const cases = [
      [runBoundedReservationGroupUserMixCandidate,
        ["reservation_group_id", "total_count", "sample_ok"], ["g", 1, 1], [null, 0, 1], 1, ["g"], "warn"],
      [runBoundedSlotDuplicateStartTimeCandidate,
        ["left_id", "right_id", "total_count", "sample_ok"], ["a", "b", 1, 1], [null, null, 0, 1], 1, ["a / b"], "warn"],
      [runBoundedLikeCountDriftCandidate,
        ["invalid_count", "drift_count", "id", "id_bytes", "stored", "actual", "diff",
          "threshold", "ratio_threshold", "ratio_triggered"],
        ["0", "1", "v", 1, "6", "0", "6", "5", "0", 0],
        ["0", "0", null, null, null, null, null, null, null, null], 1,
        ["video:v stored:6 actual:0 diff:6 threshold:5 [abs(5)]"], "warn"],
      [runBoundedNotificationFailedVolumeCandidate,
        ["notification_id", "notification_type", "total_count", "sample_ok", "seq"],
        ["n", "video_bulk", 1, 1, 1], [null, null, 0, 1, null], 1, ["n (video_bulk)"], "info"],
      [runBoundedAuditRetentionCandidate,
        ["id", "table_name", "total_candidates", "sample_ok"], ["a", "seed", 1, 1], [null, null, 0, 1], 2, ["a seed"], "info"],
    ];
    let getterCalls = 0;
    for (const [runner, keys, full, empty, expectedReads, fullSamples, fullStatus] of cases) {
      const execute = async (receipt, accepted, count, expectedSamples, expectedStatus) => {
        let reads = 0;
        const db = {
          all: async () => { reads++; return receipt; },
          select: () => ({ from: () => ({ limit: async () => { reads++; return []; } }) }),
        };
        if (accepted) {
          const result = await runner(db);
          assert.equal(result.count, count);
          assert.deepEqual(result.samples, expectedSamples);
          assert.equal(result.status, expectedStatus);
        } else {
          await assert.rejects(() => runner(db), /diagnostic/);
        }
        assert.equal(reads, expectedReads);
      };
      for (const [values, count, expectedSamples, expectedStatus] of [
        [full, 1, fullSamples, fullStatus],
        [empty, 0, [], "ok"],
      ]) {
        const named = () => Object.fromEntries(keys.map((key, index) => [key, values[index]]));
        for (const row of [Object.freeze([...values]), Object.freeze(named()),
          Object.assign(Object.create(null), named())]) {
          await execute([row], true, count, expectedSamples, expectedStatus);
        }
        for (let index = 0; index < keys.length; index++) {
          for (const positional of [false, true]) {
            const field = positional ? String(index) : keys[index];
            const make = () => positional ? [...values] : named();
            const missing = make();
            delete missing[field];
            await execute([missing], false, count);
            const accessor = make();
            Object.defineProperty(accessor, field, { get() { getterCalls++; return values[index]; } });
            await execute([accessor], false, count);
            const inherited = make();
            delete inherited[field];
            const proto = Object.create(Object.getPrototypeOf(inherited));
            Object.defineProperty(proto, field, { value: values[index] });
            Object.setPrototypeOf(inherited, proto);
            await execute([inherited], false, count);
          }
        }
      }
    }
    assert.equal(getterCalls, 0);
  });

  test("MIG-0626 U06: staged health receipts snapshot own array slots before field admission", async () => {
    const {
      runBoundedReservationGroupUserMixCandidate,
      runBoundedSlotDuplicateStartTimeCandidate,
      runBoundedLikeCountDriftCandidate,
      runBoundedNotificationFailedVolumeCandidate,
      runBoundedAuditRetentionCandidate,
    } = await import("@flamenode/server-core/admin/healthChecks");
    const cases = [
      [runBoundedReservationGroupUserMixCandidate, ["g", 1, 1], [null, 0, 1], 1, "g"],
      [runBoundedSlotDuplicateStartTimeCandidate, ["a", "b", 1, 1], [null, null, 0, 1], 1, "a / b"],
      [runBoundedLikeCountDriftCandidate, ["0", "1", "v", 1, "6", "0", "6", "5", "0", 0],
        ["0", "0", null, null, null, null, null, null, null, null], 1, "video:v stored:6 actual:0 diff:6 threshold:5 [abs(5)]"],
      [runBoundedNotificationFailedVolumeCandidate, ["n", "video_bulk", 1, 1, 1],
        [null, null, 0, 1, null], 1, "n (video_bulk)"],
      [runBoundedAuditRetentionCandidate, ["a", "seed", 1, 1], [null, null, 0, 1], 2, "a seed"],
    ];
    for (const [runner, full, empty, expectedReads, sample] of cases) {
      let getterCalls = 0;
      let iteratorCalls = 0;
      let ordinaryReads = 0;
      async function execute(receipt, count, accepted = true) {
        let reads = 0;
        const db = {
          all: async () => { reads++; return receipt; },
          select: () => ({ from: () => ({ limit: async () => { reads++; return []; } }) }),
        };
        if (accepted) {
          const result = await runner(db);
          assert.equal(result.count, count);
          assert.deepEqual(result.samples, count ? [sample] : []);
        } else {
          await assert.rejects(() => runner(db), /diagnostic/);
        }
        assert.equal(reads, expectedReads);
      }
      for (const [values, count] of [[full, 1], [empty, 0]]) {
        const row = Object.freeze([...values]);
        await execute(Object.freeze([row]), count);
        const instrumented = new Proxy([row], {
          get(target, key, receiver) {
            // Promise resolution probes then before the diagnostic sees the receipt.
            if (key === "then") return Reflect.get(target, key, receiver);
            ordinaryReads++;
            throw new Error("ordinary array access");
          },
        });
        await execute(instrumented, count);
        const poisonedIterator = [row];
        Object.defineProperty(poisonedIterator, Symbol.iterator, {
          get() { iteratorCalls++; throw new Error("receipt iterator access"); },
        });
        Object.defineProperty(poisonedIterator, "entries", {
          get() { iteratorCalls++; throw new Error("receipt entries access"); },
        });
        await execute(poisonedIterator, count);
        const accessor = [];
        Object.defineProperty(accessor, "0", { get() { getterCalls++; return row; } });
        await execute(accessor, count, false);
        const inherited = Array(1);
        const proto = Object.create(Array.prototype);
        Object.defineProperty(proto, "0", { value: row });
        Object.setPrototypeOf(inherited, proto);
        await execute(inherited, count, false);
        await execute(Array(1), count, false);
        await execute([], count, false);
        await execute(Array(6).fill(row), count, false);
        const descriptorFailure = new Proxy([row], {
          getOwnPropertyDescriptor() { throw new Error("provider descriptor failure"); },
        });
        await execute(descriptorFailure, count, false);
      }
      assert.equal(getterCalls, 0);
      assert.equal(iteratorCalls, 0);
      assert.equal(ordinaryReads, 0);
    }
  });

  test("MIG-0626 U06: retention diagnosis bounds the entire UTF-8 JSON response without changing samples or count", async () => {
    const path = "/api/admin-read/ops/health/checks/audit_logs_retention_candidates";
    const prefix = "retention-byte-bound-";
    const ids = Array.from({ length: 5 }, (_, i) => prefix + i);
    const encoder = new TextEncoder();
    const size = (receipt) => encoder.encode(receipt.text).length;
    const limit = 64 * 1024;
    const update = sqlite.prepare("UPDATE audit_logs SET table_name = ? WHERE id = ?");
    try {
      for (let i = 0; i < ids.length; i++) {
        ins("audit_logs", {
          id: ids[i], table_name: "seed", target_id: "test", operation: "UPDATE",
          actor_user_id: "u_carol", created_at: i + 1, retention_class: "normal",
        });
      }
      const baseline = await call(path, ADMIN);
      assert.equal(baseline.status, 200);
      assert.deepEqual(baseline.body.results[0].samples, ids.map((id) => id + " seed"));
      const exact = "a".repeat(limit - size(baseline) + "seed".length);
      for (const [label, values, accepted] of [
        ["exact limit", [exact], true],
        ["one byte over", [exact + "a"], false],
        ["oversized input", ["private-sample-" + "a".repeat(70_000)], false],
        ["multibyte", ["private-sample-" + "あ".repeat(22_000)], false],
        ["escaped controls", ["private-sample-" + "\u0001".repeat(11_000)], false],
        ["aggregate five samples", ids.map(() => "private-sample-" + "あ".repeat(4_500)), false],
        ["valid multibyte", ["あ".repeat(10_000)], true],
      ]) {
        const names = ids.map((_, i) => values[i] ?? "seed");
        for (let i = 0; i < ids.length; i++) update.run(names[i], ids[i]);
        const receipt = await call(path, ADMIN);
        assert.equal(receipt.status, accepted ? 200 : 503, label);
        assert.ok(size(receipt) <= limit, label);
        assert.equal(receipt.headers.get("cache-control"), "private, no-store", label);
        assert.equal(receipt.stats.statements, 3, label + ": session + settings + count/sample");
        assert.equal(receipt.stats.writes, 0, label);
        if (accepted) {
          assert.equal(receipt.body.results[0].count, baseline.body.results[0].count, label);
          assert.deepEqual(receipt.body.results[0].samples, ids.map((id, i) => id + " " + names[i]), label);
          if (label === "exact limit") assert.equal(size(receipt), limit);
        } else {
          assert.deepEqual(receipt.body, { error: "unavailable" }, label);
          assert.doesNotMatch(receipt.text, /private-sample-|retention-byte-bound-/);
        }
      }
    } finally {
      for (const id of ids) sqlite.prepare("DELETE FROM audit_logs WHERE id = ?").run(id);
    }
  });

  test("MIG-0626 U06 staged retention candidate bounds JSON-encoded selected D1 fields without changing ordinary receipts", async () => {
    const { runBoundedAuditRetentionCandidate, runHealthCheckById } = await import("@flamenode/server-core/admin/healthChecks");
    const { drizzle: d1Drizzle } = await import("drizzle-orm/d1");
    const fixture = createSqlite();
    try {
      seed(fixture);
      fixture.exec("DELETE FROM audit_logs");
      const d1 = createD1(fixture);
      const db = d1Drizzle(d1);
      const measure = async (count) => {
        const before = d1.stats.statements;
        const result = await runBoundedAuditRetentionCandidate(db);
        assert.equal(d1.stats.statements - before, 2);
        assert.equal(result.count, count);
        assert.equal(result.samples.length, Math.min(count, 5));
        assert.equal(result.status, count === 0 ? "ok" : "info");
        assert.deepEqual(result, await runHealthCheckById(db, "audit_logs_retention_candidates"));
        assert.equal(d1.stats.writes, 0);
        return result;
      };
      await measure(0);
      const add = (id, table_name, created_at, retention_class) => insert(fixture, "audit_logs", {
        id, table_name, target_id: "test", operation: "UPDATE",
        actor_user_id: "u_carol", created_at, retention_class,
      });
      for (let i = 0; i < 7; i++) add("ret-" + i, i === 0 ? "あ" : "seed", i + 1, "normal");
      add("ret-restorable", "seed", 0, "restorable");
      add("ret-recent", "seed", Math.floor(Date.now() / 1000), "normal");
      const baseline = await measure(7);
      assert.deepEqual(baseline.samples, ["ret-0 あ", ...Array.from({ length: 4 }, (_, i) => "ret-" + (i + 1) + " seed")]);
      const update = fixture.prepare("UPDATE audit_logs SET table_name = ? WHERE id = ?");
      const encodedRestBytes = Buffer.byteLength(JSON.stringify("ret-0")) +
        Array.from({ length: 4 }, (_, i) =>
          Buffer.byteLength(JSON.stringify("ret-" + (i + 1))) + Buffer.byteLength(JSON.stringify("seed")),
        ).reduce((sum, bytes) => sum + bytes, 0);
      const encodedBudget = 48 * 1024;
      const exact = "a".repeat(encodedBudget - encodedRestBytes - 2);
      update.run(exact, "ret-0");
      await measure(7); // exact JSON-encoded field-byte boundary
      update.run(exact + "a", "ret-0");
      let before = d1.stats.statements;
      await assert.rejects(() => runBoundedAuditRetentionCandidate(db), /retention diagnostic/);
      assert.equal(d1.stats.statements - before, 2);
      assert.equal(d1.stats.writes, 0);

      // Raw control bytes are small, but their JSON representation expands to
      // six ASCII bytes per U+0001. The SQL admission must account for that.
      update.run("seed", "ret-0");
      const controlBudget = encodedBudget - encodedRestBytes - 2;
      const controlCount = Math.floor(controlBudget / 6);
      const controlRemainder = controlBudget - controlCount * 6;
      const exactControl = "\u0001".repeat(controlCount) + "a".repeat(controlRemainder);
      assert.equal(Buffer.byteLength(JSON.stringify(exactControl)), controlBudget + 2);
      assert.ok(Buffer.byteLength(exactControl) < controlBudget);
      update.run(exactControl, "ret-0");
      await measure(7);
      update.run(exactControl + "\u0001", "ret-0");
      before = d1.stats.statements;
      await assert.rejects(() => runBoundedAuditRetentionCandidate(db), /retention diagnostic/);
      assert.equal(d1.stats.statements - before, 2);
      assert.equal(d1.stats.writes, 0);

      update.run("seed", "ret-0");
      // The byte admission must inspect only the selected five, not all matches.
      update.run("a".repeat(70_000), "ret-6");
      assert.equal((await measure(7)).samples.length, 5);
      update.run("seed", "ret-6");
      // Keep CURRENT created_at-only order (including ties at the LIMIT edge);
      // no additional stable ordering key is introduced by the candidate.
      fixture.exec("UPDATE audit_logs SET created_at=5 WHERE id IN ('ret-4','ret-5','ret-6')");
      await measure(7);
      // A populated table with no eligible rows must still emit a zero receipt.
      fixture.exec("UPDATE audit_logs SET retention_class='restorable'");
      await measure(0);
    } finally {
      fixture.close();
    }
  });

  test("MIG-0626 U06 staged retention candidate rejects missing or contradictory decoded receipts", async () => {
    const { runBoundedAuditRetentionCandidate } = await import("@flamenode/server-core/admin/healthChecks");
    const keys = ["id", "table_name", "total_candidates", "sample_ok"];
    const cases = [
      [[[null, null, 0, 1]], true],
      [[["a", "seed", "1", 1]], true],
      [[["a", "b", 2, 1], ["c", "d", 2, 1]], true],
      // Distinct primary keys remain distinct even if rendered labels collide.
      [[["a b", "c", 2, 1], ["a", "b c", 2, 1]], true],
      [[["", "seed", 2, 1], ["a", "seed", 2, 1]], true],
      [[["\u00e9", "seed", 2, 1], ["e\u0301", "seed", 2, 1]], true],
      [[["a", "b", 2, 1], ["a", "b", 2, 1]], false],
      [[["a", "b", 2, 1], ["a", "different", 2, 1]], false],
      [[["", "b", 2, 1], ["", "c", 2, 1]], false],
      [[["a", "b", 120, 1], ["c", "b", 120, 1], ["d", "b", 120, 1],
        ["e", "b", 120, 1], ["a", "c", 120, 1]], false],
      [Array.from({ length: 5 }, (_, i) => ["a" + i, "b", 120, 1]), true],
      [[["a", "あ".repeat(16382) + "a", 1, 1]], true],
      [[["a", "あ".repeat(16382) + "aa", 1, 1]], false],
      [[], false],
      [[[null, null, 0, 0]], false],
      [[["a", "b", 0, 1]], false],
      [[[null, null, 1, 1]], false],
      [[["a", "b", 2, 1]], false],
      [[["a", "b", 2, 1], ["c", "d", 3, 1]], false],
      [[["a", "b", 1, 0]], false],
      [[["a", "b", "01", 1]], false],
      [[["a", "b", "9007199254740992", 1]], false],
      [[["a", 7, 1, 1]], false],
      [[["a", "a".repeat(65536), 1, 1]], false],
      [[["aa", "あ".repeat(21845), 1, 1]], false],
    ];
    for (const [arrays, accepted] of cases) {
      for (const named of [false, true]) {
        const rows = named ? arrays.map(values => Object.fromEntries(values.map((v, i) => [keys[i], v]))) : arrays;
        let calls = 0;
        const db = {
          select: () => ({ from: () => ({ limit: async () => { calls++; return []; } }) }),
          all: async () => { calls++; return rows; },
        };
        if (accepted) {
          const result = await runBoundedAuditRetentionCandidate(db);
          assert.equal(result.count, Number(arrays[0][2]));
          assert.equal(result.samples.length, Math.min(result.count, 5));
        } else {
          await assert.rejects(() => runBoundedAuditRetentionCandidate(db), /retention diagnostic|diagnostic integer/);
        }
        assert.equal(calls, 2);
      }
    }
  });

  test("T02 integrity: idle catalog and run=1 are read-only; per-check results match full CURRENT helper", async () => {
    const { runIntegrityChecks, INTEGRITY_CHECK_IDS } = await import(
      "@flamenode/server-core/admin/integrityChecks"
    );
    const idle = await get("/ops/integrity");
    assert.deepEqual(idle.body, { ran: false, results: [], checkIds: [...INTEGRITY_CHECK_IDS] });
    assert.equal(idle.stats.statements, 1, "catalog must only read the session");
    assert.equal(new Set(INTEGRITY_CHECK_IDS).size, INTEGRITY_CHECK_IDS.length, "unique allowlisted check IDs");
    const requested = await call("/api/admin-read/ops/integrity?run=1", ADMIN);
    assert.deepEqual(requested.body, idle.body);
    assert.equal(requested.headers.get("cache-control"), "private, no-store");
    assert.equal(requested.stats.statements, 1);
    assert.equal((await call("/api/admin-read/ops/integrity", "tok-alice")).status, 403);

    // The same read-only CURRENT business logic is still used by Next via its compatibility bridge.
    // Run it once as the reference and make every Hono per-ID request execute only its selected check.
    const expected = await runIntegrityChecks(refDb);
    for (const id of INTEGRITY_CHECK_IDS) {
      const result = await call("/api/admin-read/ops/integrity/" + encodeURIComponent(id), ADMIN);
      assert.equal(result.status, 200, id);
      assert.equal(result.headers.get("cache-control"), "private, no-store", id);
      const expectedResults = expected.filter((check) => check.id === id).map((check) => (
        id === "staff_manager_has_dangerous_permissions"
          ? { ...check, issues: [...check.issues].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) }
          : check
      ));
      assert.deepEqual(canon(result.body), canon({
        ran: true,
        results: expectedResults,
      }), id);
      assert.ok(result.stats.statements <= 2, id + ": session + at most one check query");
    }
    const missing = await call("/api/admin-read/ops/integrity/unknown_check", ADMIN);
    assert.equal(missing.status, 404);
    assert.equal(missing.stats.statements, 1, "unknown check must not query the DB");
    const denied = await call("/api/admin-read/ops/integrity/videos_primary_event_missing_event", "tok-alice");
    assert.equal(denied.status, 403);
    assert.equal(denied.stats.statements, 1, "denial occurs before the check");
  });

  test("MIG-0626 U05/U06: every allowlisted diagnostic rejects D1 failures and unauthorized callers without leaking details", async () => {
    const { HEALTH_CHECK_IDS } = await import("@flamenode/server-core/admin/healthChecks");
    const { INTEGRITY_CHECK_IDS } = await import("@flamenode/server-core/admin/integrityChecks");
    const secret = "synthetic-private-provider-error tok-carol";
    const catalogs = [
      ["/api/admin-read/ops/health/checks/", HEALTH_CHECK_IDS],
      ["/api/admin-read/ops/integrity/", INTEGRITY_CHECK_IDS],
    ];
    // Three CURRENT health checks are static receipts; they must never
    // attempt a diagnostic D1 read. Fourteen use Promise.all for count/sample,
    // so a failed first query does not cancel an already-started sibling.
    const staticHealth = new Set([
      "video_statistics_columns", "chapter_non_chapter_marker", "public_api_event_flag",
    ]);
    const staticIntegrity = new Set(["staff_owner_missing_permissions"]);
    const parallelHealth = new Set([
      "primary_event_sync", "orphan_event_ref", "orphan_video_ref",
      "available_slot_with_video", "submitted_slot_without_video",
      "public_video_without_youtube_id", "voided_video_visible",
      "missing_video_youtube_metadata", "videos_outro_comment_legacy",
      "orphan_video_member", "notification_processing_stuck",
      "notification_failed_volume",
      "open_moderation_cases_overdue",
      "x_id_merge_pending_stale",
    ]);
    // Count actual prepare attempts separately from successful harness reads.
    // The first prepared statement is the real session lookup. Fail the
    // requested diagnostic on execution (including Drizzle's raw() path).
    function faultAt(failAt, duringPrepare = false) {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      let attempts = 0;
      let failures = 0;
      d1.prepare = (sql) => {
        attempts++;
        if (attempts !== failAt) return prepare(sql);
        const fail = () => {
          failures++;
          throw new Error(secret + " " + sql);
        };
        if (duringPrepare) return fail();
        const wrap = (stmt) => ({
          ...stmt,
          bind: (...args) => wrap(stmt.bind(...args)),
          async raw() { return fail(); },
          async all() { return fail(); },
          async first() { return fail(); },
        });
        return wrap(prepare(sql));
      };
      return { d1, attempts: () => attempts, failures: () => failures };
    }
    const noStore = (receipt) => {
      assert.equal(receipt.headers.get("cache-control"), "private, no-store");
      assert.equal(receipt.stats.writes, 0);
      assert.doesNotMatch(receipt.text, /synthetic-private-provider-error|tok-carol|SELECT\b/);
    };
    const unavailable = (receipt, fault, expectedAttempts, context) => {
      assert.equal(receipt.status, 503, context);
      assert.deepEqual(receipt.body, { error: "unavailable" }, context);
      assert.equal(fault.attempts(), expectedAttempts, context);
      assert.equal(fault.failures(), 1, context);
      assert.equal(receipt.stats.statements, expectedAttempts - 1, context);
      noStore(receipt);
    };
    assert.equal(HEALTH_CHECK_IDS.length, 22);
    assert.equal(INTEGRITY_CHECK_IDS.length, 36);
    const deniedTokens = ["tok-alice", "tok-mod", "tok-banned", "tok-expired", "tok-nope", null];
    for (const [prefix, ids] of catalogs) {
      for (const [index, id] of ids.entries()) {
        const path = prefix + encodeURIComponent(id);
        const fault = faultAt(2, index % 2 === 0);
        const actual = await call(path, ADMIN, { d1: fault.d1 });
        const health = ids === HEALTH_CHECK_IDS;
        const staticNoRead = health ? staticHealth.has(id) : staticIntegrity.has(id);
        if (health && id === "like_count_drift") {
          assert.equal(actual.status, 503, id);
          assert.deepEqual(actual.body, { error: "unavailable" }, id);
          assert.equal(fault.attempts(), 1, id);
          assert.equal(fault.failures(), 0, id);
          assert.equal(actual.stats.statements, 1, id);
          noStore(actual);
        } else if (staticNoRead) {
          assert.equal(actual.status, 200, id);
          if (health) {
            assert.equal(actual.body.error, null, id);
            assert.equal(actual.body.results.length, 1, id);
            assert.deepEqual(
              { id: actual.body.results[0].id, status: actual.body.results[0].status,
                count: actual.body.results[0].count, samples: actual.body.results[0].samples },
              { id, status: "ok", count: 0, samples: [] }, id,
            );
          } else {
            assert.deepEqual(actual.body.results, [], id);
          }
          assert.equal(fault.attempts(), 1, id);
          assert.equal(fault.failures(), 0, id);
          assert.equal(actual.stats.statements, 1, id);
          noStore(actual);
        } else {
          unavailable(actual, fault, health && parallelHealth.has(id) ? 3 : 2, id);
          if (health && parallelHealth.has(id)) {
            // The other half may fail too: no successful partial diagnosis.
            const second = faultAt(3, index % 2 !== 0);
            unavailable(await call(path, ADMIN, { d1: second.d1 }), second, 3, id + ": sibling failure");
          }
        }
        const token = deniedTokens[index % deniedTokens.length];
        const deniedFault = faultAt(2);
        const denied = await call(path, token, { d1: deniedFault.d1 });
        assert.equal(denied.status, index % deniedTokens.length < 3 ? 403 : 401, id);
        assert.equal(deniedFault.failures(), 0, id);
        assert.equal(deniedFault.attempts(), token === null ? 0 : 1, id);
        assert.equal(denied.stats.statements, token === null ? 0 : 1, id);
        noStore(denied);
      }
      for (const id of ["constructor", "__proto__", "toString", "hasOwnProperty", "not_a_check", "like_count_drift/extra"]) {
        const fault = faultAt(2);
        const receipt = await call(prefix + encodeURIComponent(id), ADMIN, { d1: fault.d1 });
        assert.equal(receipt.status, 404, id);
        assert.deepEqual(receipt.body, { error: "not_found" }, id);
        assert.equal(fault.attempts(), 1, id);
        assert.equal(fault.failures(), 0, id);
        assert.equal(receipt.stats.statements, 1, id);
        noStore(receipt);
      }
    }
    // Retention performs a settings read before the combined count/sample
    // statement; the later failure must not return partial or healthy data.
    const retention = faultAt(3);
    unavailable(await call("/api/admin-read/ops/health/checks/audit_logs_retention_candidates", ADMIN, {
      d1: retention.d1,
    }), retention, 3, "retention second diagnostic read");
  });

  test("MIG-0626 U06: operational health and security bound the entire multi-check diagnostic response", async () => {
    // Execute the actual read statements and inject synthetic oversized values
    // at the D1 result boundary. No persistent fixture or SQL is changed.
    function withSamples(overrides) {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      d1.prepare = (sql) => {
        const selected = Object.entries(overrides).filter(([id]) => sql.includes("'" + id + "'"));
        const wrap = (statement) => {
          if (!selected.length) return statement;
          return {
            ...statement,
            bind: (...values) => wrap(statement.bind(...values)),
            async all() {
              const receipt = await statement.all();
              return {
                ...receipt,
                results: [
                  ...receipt.results.filter((row) => !selected.some(([id]) => id === row.check_id)),
                  ...selected.map(([id, value]) => ({
                    check_id: id, total_count: 1, a: value, b: "seed-ref", c: null, sample_admitted: 1,
                  })),
                ],
              };
            },
          };
        };
        return wrap(prepare(sql));
      };
      return d1;
    }
    const encoder = new TextEncoder();
    const limit = 64 * 1024;
    const size = (receipt) => encoder.encode(receipt.text).length;
    const configs = [
      {
        path: "/api/admin-read/ops/health", idle: "?deep=1", statements: 2,
        first: "notification_failed_volume", second: "open_moderation_cases_overdue",
        firstSample: (value) => value + " (seed-ref)",
        secondSample: (value) => value + " video:seed-ref",
      },
      {
        path: "/api/admin-read/ops/security", query: "?run=1", idle: "?run=1&run=1", statements: 3,
        first: "rejected_xid_active", second: "banned_user_videos",
        firstSample: (value) => "user:" + value + " x:seed-ref",
        secondSample: (value) => "video:" + value + " submitter:seed-ref",
      },
    ];
    for (const config of configs) {
      const request = (first, second) => call(config.path + (config.query ?? ""), ADMIN, {
        d1: withSamples({ [config.first]: first, [config.second]: second }),
      });
      const baseline = await request("seed", "seed");
      assert.equal(baseline.status, 200, config.path);
      assert.deepEqual(baseline.body.results.find((r) => r.id === config.first).samples, [config.firstSample("seed")]);
      assert.deepEqual(baseline.body.results.find((r) => r.id === config.second).samples, [config.secondSample("seed")]);
      const exact = "a".repeat(limit - size(baseline) + "seed".length);
      // Cover both sides of the printable-ASCII fast path, including a
      // surrogate pair at the chunk boundary and escaped ASCII characters.
      const plain = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32))
        .filter(ch => ch !== '"' && ch !== "\\").join("");
      const plainExact = plain.repeat(Math.floor(exact.length / plain.length))
        + plain.slice(0, exact.length % plain.length);
      const mixedPrefix = "a".repeat(4095) + "😀\"\\\u0001\u007f\u0080\u2028\uD800";
      const mixedExact = mixedPrefix + "a".repeat(exact.length - (Buffer.byteLength(JSON.stringify(mixedPrefix)) - 2));
      for (const [label, first, second, accepted] of [
        ["exact limit", exact, "seed", true],
        ["one byte over", exact + "a", "seed", false],
        ["all unescaped printable ASCII", plainExact, "seed", true],
        ["all unescaped printable ASCII one over", plainExact + "~", "seed", false],
        ["mixed ASCII and escaped Unicode exact", mixedExact, "seed", true],
        ["mixed ASCII and escaped Unicode one over", mixedExact + "a", "seed", false],
        ["oversized ASCII", "private-diagnostic-" + "a".repeat(70_000), "seed", false],
        ["multibyte", "private-diagnostic-" + "あ".repeat(22_000), "seed", false],
        ["escaped controls", "private-diagnostic-" + "\u0001".repeat(11_000), "seed", false],
        ["aggregate across checks", "private-diagnostic-" + "あ".repeat(11_000), "あ".repeat(11_000), false],
        ["valid multibyte", "あ".repeat(10_000), "seed", true],
        ["surrogate pair across chunk boundary", "a".repeat(4095 - (config.path.endsWith("/security") ? "user:".length : 0)) + "🚀" + "a".repeat(8192), "seed", true],
        ["lone surrogate escapes", "\uD800".repeat(5000) + "\uDC00", "seed", true],
        ["escaped exact byte boundary", "\u0001".repeat(Math.floor(exact.length / 6)) + "a".repeat(exact.length % 6), "seed", true],
        ["escaped one byte over", "\u0001".repeat(Math.floor(exact.length / 6)) + "a".repeat(exact.length % 6 + 1), "seed", false],
      ]) {
        const receipt = await request(first, second);
        const context = config.path + " " + label;
        assert.equal(receipt.status, accepted ? 200 : 503, context);
        assert.ok(size(receipt) <= limit, context);
        assert.equal(receipt.headers.get("cache-control"), "private, no-store", context);
        assert.equal(receipt.stats.statements, config.statements, context);
        assert.equal(receipt.stats.writes, 0, context);
        if (accepted) {
          const expected = {
            ...baseline.body,
            results: baseline.body.results.map((r) => r.id === config.first
              ? { ...r, samples: [config.firstSample(first)] }
              : r.id === config.second ? { ...r, samples: [config.secondSample(second)] } : r),
          };
          assert.deepEqual(receipt.body, expected, context);
          if (label === "exact limit" || label === "escaped exact byte boundary" || label === "all unescaped printable ASCII" || label === "mixed ASCII and escaped Unicode exact") assert.equal(size(receipt), limit, context);
        } else {
          assert.deepEqual(receipt.body, { error: "unavailable" }, context);
          assert.doesNotMatch(receipt.text, /private-diagnostic-|seed-ref/);
        }
      }
      const idle = await call(config.path + config.idle, ADMIN, {
        d1: withSamples({ [config.first]: "a".repeat(70_000) }),
      });
      assert.equal(idle.status, 200, config.path + " idle");
      assert.deepEqual(idle.body.results, []);
      assert.equal(idle.stats.statements, 1);
      assert.equal(idle.stats.writes, 0);
      assert.equal(idle.headers.get("cache-control"), "private, no-store");
    }
  });

  function customRowsWithHeader(rows, complete = 1, count = rows.length) {
    const fields = ["id_hex", "event_id_hex", "x_user_id_hex", "custom_permission_keys_json_hex"];
    const bytes = rows.reduce((total, row) => total +
      fields.reduce((sum, field) => sum + (row[field]?.length ?? 0) / 2, 0), 0);
    return [{
      kind: 0, seq: 0, total_count: count, total_raw_bytes: bytes, complete,
      id_hex: null, event_id_hex: null, x_user_id_hex: null, custom_permission_keys_json_hex: null,
    }, ...rows.map((row, i) => ({
      ...row, kind: 1, seq: i + 1, total_count: null, total_raw_bytes: null, complete: null,
    }))];
  }

  test("MIG-0626 U05: selected custom diagnostics use a complete <=100-row hex receipt", async () => {
    const { buildPermissionIntegrityChecks } = await import("@flamenode/server-core/admin/permissionIntegrityChecks");
    const hex = value => Buffer.from(value, "utf8").toString("hex").toUpperCase();
    let queries = 0, orderedQueries = 0;
    const customRows = customRowsWithHeader(Array.from({ length: 5 }, (_, i) => ({
      id_hex: hex("custom-" + i), event_id_hex: hex("ev1"), x_user_id_hex: hex("custom-x-" + i),
      custom_permission_keys_json_hex: hex("{not json"),
    })));
    const db = {
      async all() { queries++; return customRows; },
      select(columns) {
        queries++;
        assert.deepEqual(Object.keys(columns), ["id", "event_id", "x_user_id", "total_count"]);
        return { from: () => ({ where: () => ({
          orderBy: () => { orderedQueries++; return { limit: async limit => {
            assert.equal(limit, 50);
            return [{ id: "manager", event_id: "ev1", x_user_id: "manager-x", total_count: 1 }];
          } }; },
        }) }) };
      },
    };
    assert.deepEqual(await buildPermissionIntegrityChecks(db, "staff_owner_missing_permissions"), []);
    assert.equal(queries, 0);
    const manager = await buildPermissionIntegrityChecks(db, "staff_manager_has_dangerous_permissions");
    assert.equal(manager[0].count, 1);
    assert.deepEqual(manager[0].issues, [{
      id: "manager", title: "@manager-x", description: "危険権限: video.permissions", adminHref: "/manage/events/ev1/staff",
    }]);
    assert.equal(orderedQueries, 1);
    const custom = await buildPermissionIntegrityChecks(db, "staff_custom_json_invalid");
    assert.equal(custom[0].count, 5);
    assert.equal(custom[0].issues.length, 5);
    assert.equal(custom[0].moreCount, 0);
    assert.equal(queries, 2);
  });

  test("MIG-0626 U05: preset SQL counts all matches and formats only 50 ordered samples", async () => {
    const { buildPermissionIntegrityChecks, IntegrityCheckUnavailableError } = await import("@flamenode/server-core/admin/permissionIntegrityChecks");
    const hex = value => Buffer.from(value, "utf8").toString("hex").toUpperCase();
    for (const preset of ["custom", "manager"]) {
      for (const total of [0, 1, 49, 50, 51, 100, 101, 500]) {
        let displayReads = 0;
        const visible = Math.min(total, 50);
        const customRows = total > 100 ? customRowsWithHeader([], 0, 101) :
          customRowsWithHeader(Array.from({ length: total }, (_, i) => ({
            id_hex: hex("id-" + i),
            event_id_hex: hex("ev 1"),
            x_user_id_hex: hex("x-" + i),
            custom_permission_keys_json_hex: hex("{not json"),
          })));
        const managerRows = Array.from({ length: visible }, (_, i) => ({
          total_count: total,
          get id() { displayReads++; return "id-" + i; },
          get event_id() { displayReads++; return "ev 1"; },
          get x_user_id() { displayReads++; return "x-" + i; },
        }));
        const db = {
          async all() { return customRows; },
          select() {
            return { from: () => ({ where: () => ({
              orderBy: () => ({ limit: async limit => {
                assert.equal(limit, 50); return managerRows;
              } }),
            }) }) };
          },
        };
        const checkId = preset === "custom" ? "staff_custom_json_invalid" : "staff_manager_has_dangerous_permissions";
        if (preset === "custom" && total > 100) {
          await assert.rejects(() => buildPermissionIntegrityChecks(db, checkId), IntegrityCheckUnavailableError);
          assert.equal(displayReads, 0);
          continue;
        }
        const result = await buildPermissionIntegrityChecks(db, checkId);
        assert.equal(displayReads, preset === "custom" ? 0 : visible * 3);
        if (total === 0) { assert.deepEqual(result, []); continue; }
        assert.equal(result[0].count, total);
        assert.equal(result[0].moreCount, total - visible);
        assert.deepEqual(result[0].issues, Array.from({ length: visible }, (_, i) => ({
          id: "id-" + i, title: "@x-" + i,
          description: preset === "custom" ? "JSON 不正 event:ev 1" : "危険権限: video.permissions",
          adminHref: "/manage/events/ev%201/staff",
        })));
      }
    }
  });

  test("MIG-0626 U05: selected custom diagnostics fail closed above 100", async () => {
    const { buildPermissionIntegrityChecks, IntegrityCheckUnavailableError } = await import("@flamenode/server-core/admin/permissionIntegrityChecks");
    const hex = value => Buffer.from(value, "utf8").toString("hex").toUpperCase();
    for (const customCount of [0, 5, 100, 101]) {
      const rows = customCount > 100 ? customRowsWithHeader([], 0, 101) :
        customRowsWithHeader(Array.from({ length: customCount }, (_, i) => ({
          id_hex: hex("custom-" + i),
          event_id_hex: hex("ev1"),
          x_user_id_hex: hex("custom-x-" + i),
          custom_permission_keys_json_hex: hex("{not json"),
        })));
      let queries = 0;
      const db = { async all() { queries++; return rows; } };
      if (customCount > 100) {
        await assert.rejects(() => buildPermissionIntegrityChecks(db, "staff_custom_json_invalid"), IntegrityCheckUnavailableError);
      } else {
        const result = await buildPermissionIntegrityChecks(db, "staff_custom_json_invalid");
        assert.equal(result.length, customCount === 0 ? 0 : 1);
        if (customCount > 0) {
          assert.equal(result[0].count, customCount);
          assert.equal(result[0].issues.length, Math.min(customCount, 50));
          assert.equal(result[0].moreCount, Math.max(0, customCount - 50));
        }
      }
      assert.equal(queries, 1);
    }
  });

  test("MIG-0626 U05: custom hex receipts reject inconsistent counters, byte weights and identities", async () => {
    const { buildPermissionIntegrityChecks, IntegrityCheckUnavailableError } = await import("@flamenode/server-core/admin/permissionIntegrityChecks");
    const hex = value => Buffer.from(value, "utf8").toString("hex").toUpperCase();
    const fixture = () => customRowsWithHeader([
      { id_hex: hex("id-1"), event_id_hex: hex("ev"), x_user_id_hex: hex("x"), custom_permission_keys_json_hex: hex("{not json") },
      { id_hex: hex("id-2"), event_id_hex: hex("ev"), x_user_id_hex: hex("x"), custom_permission_keys_json_hex: null },
    ]);
    const execute = rows => buildPermissionIntegrityChecks({
      async all() { return rows; },
    }, "staff_custom_json_invalid");
    const valid = await execute(fixture());
    assert.equal(valid[0].count, 1);
    assert.equal(valid[0].issues[0].id, "id-1");
    assert.deepEqual(await execute(customRowsWithHeader([])), []);
    await assert.rejects(execute([]), IntegrityCheckUnavailableError, "missing empty header");
    for (const [label, mutate] of [
      ["string complete", rows => { rows[0].complete = "1"; }],
      ["boolean complete", rows => { rows[0].complete = true; }],
      ["string count", rows => { rows[0].total_count = "2"; }],
      ["missing byte count", rows => { delete rows[0].total_raw_bytes; }],
      ["NaN byte count", rows => { rows[0].total_raw_bytes = NaN; }],
      ["fractional byte count", rows => { rows[0].total_raw_bytes += 0.5; }],
      ["different byte counts", rows => { rows[1].total_raw_bytes++; }],
      ["underreported bytes", rows => { rows[0].total_raw_bytes--; }],
      ["overreported bytes", rows => { rows[0].total_raw_bytes++; }],
      ["duplicate identity", rows => { rows[2].id_hex = rows[1].id_hex; }],
      ["truncated result", rows => { rows.pop(); }],
      ["missing field", rows => { delete rows[1].custom_permission_keys_json_hex; }],
      ["odd hex", rows => { rows[1].id_hex = "1"; }],
      ["malformed UTF-8", rows => { rows[1].id_hex = "80" + rows[1].id_hex.slice(2); }],
      ["embedded NUL", rows => { rows[1].id_hex = "00" + rows[1].id_hex.slice(2); }],
      ["incomplete", rows => { rows[0].complete = 0; }],
    ]) {
      const rows = fixture();
      mutate(rows);
      await assert.rejects(execute(rows), IntegrityCheckUnavailableError, label);
    }
    // Both counter and payload must fit the exact SQL admission formula.
    const atLimit = customRowsWithHeader([{
      id_hex: hex("i"), event_id_hex: hex("e"), x_user_id_hex: hex("x"),
      custom_permission_keys_json_hex: hex(" ".repeat((48 * 1024 - 1024 - 256) / 2 - 3)),
    }]);
    assert.equal((await execute(atLimit))[0].count, 1);
    atLimit[1].custom_permission_keys_json_hex += "20";
    atLimit[0].total_raw_bytes++;
    await assert.rejects(execute(atLimit), IntegrityCheckUnavailableError, "one raw byte beyond the transfer cap");
  });

  test("MIG-0626 U05: manager preset SQL returns a complete count and only 50 stable samples", async () => {
    const prefix = "mig0626-manager-bounded-";
    const ids = Array.from({ length: 120 }, (_, i) => prefix + String(i).padStart(3, "0"));
    const endpoint = "/api/admin-read/ops/integrity/staff_manager_has_dangerous_permissions";
    try {
      for (const [i, id] of ids.entries()) {
        ins("event_staff", {
          id, event_id: "ev1", x_user_id: prefix + "x-" + i, display_name: "synthetic manager",
          permission_preset: "manager", custom_permission_keys_json: null, created_at: T0, updated_at: T0,
        });
      }
      const expectedCount = Number(sqlite.prepare(
        "SELECT COUNT(*) AS count FROM event_staff WHERE permission_preset = 'manager'",
      ).all()[0].count);
      const expectedRows = sqlite.prepare(
        "SELECT id, event_id, x_user_id FROM event_staff WHERE permission_preset = 'manager' ORDER BY id LIMIT 50",
      ).all();
      const receipt = await call(endpoint, ADMIN);
      assert.equal(receipt.status, 200);
      assert.equal(receipt.headers.get("cache-control"), "private, no-store");
      assert.equal(receipt.stats.statements, 2, "session + one bounded D1 query");
      assert.equal(receipt.stats.writes, 0);
      const result = receipt.body.results[0];
      assert.equal(result.count, expectedCount);
      assert.equal(result.issues.length, 50);
      assert.equal(result.moreCount, expectedCount - 50);
      assert.deepEqual(result.issues, expectedRows.map((row) => ({
        id: row.id,
        title: "@" + (row.x_user_id || "—"),
        description: "危険権限: video.permissions",
        adminHref: "/manage/events/" + encodeURIComponent(row.event_id) + "/staff",
      })));
    } finally {
      for (const id of ids) sqlite.prepare("DELETE FROM event_staff WHERE id = ?").run(id);
    }
  });

  test("MIG-0626 U05: staff custom diagnostics fail closed at the row and byte limits", async () => {
    // The selected custom check admits only a complete <=100-row receipt.
    const prefix = "mig0626-staff-characterization-";
    const endpoint = "/api/admin-read/ops/integrity/";
    const add = (suffix, json, preset = "custom") => ins("event_staff", {
      id: prefix + suffix, event_id: "ev1", x_user_id: prefix + "x-" + suffix,
      display_name: "synthetic staff", permission_preset: preset,
      custom_permission_keys_json: json, created_at: T0, updated_at: T0,
    });
    const measure = async (check, token = ADMIN, transformRows = (rows) => rows) => {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      const projections = [];
      d1.prepare = (sql) => {
        const wrap = (stmt) => {
          if (!/\bfrom\s+"?event_staff"?(?:\s|$)/i.test(sql)) return stmt;
          return {
            ...stmt,
            bind: (...args) => wrap(stmt.bind(...args)),
            async raw(options) {
              const rows = await stmt.raw(options);
              const data = options?.columnNames ? rows.slice(1) : rows;
              projections.push({ rows: data.length, bytes: Buffer.byteLength(JSON.stringify(data)) });
              return rows;
            },
            async all() {
              const result = await stmt.all();
              projections.push({ rows: result.results.length, bytes: Buffer.byteLength(JSON.stringify(result.results)) });
              return { ...result, results: transformRows(result.results) };
            },
          };
        };
        return wrap(prepare(sql));
      };
      return { ...(await call(endpoint + check, token, { d1 })), projections };
    };
    const readOnly = (receipt, status = 200, statements = 2) => {
      assert.equal(receipt.status, status);
      assert.equal(receipt.headers.get("cache-control"), "private, no-store");
      assert.equal(receipt.stats.statements, statements);
      assert.equal(receipt.stats.writes, 0);
      assert.ok(Buffer.byteLength(receipt.text) <= 64 * 1024);
    };
    const invalid = "staff_custom_json_invalid";
    const issue = (suffix) => ({
      id: prefix + suffix,
      title: "@" + prefix + "x-" + suffix,
      description: "JSON 不正 event:ev1",
      adminHref: "/manage/events/ev1/staff",
    });
    const result = (count, issues) => ({
      id: invalid, title: "custom JSON がパース不能", area: "event_staff",
      severity: "warning", description: "custom_permission_keys_json が壊れています。",
      count, issues, moreCount: count - issues.length,
      recommendation: "JSON を修正してください。",
    });
    const deepNestedNonString = "[".repeat(1000) + "0" + "]".repeat(1000);
    const cases = [
      ["null", null, false],
      ["empty", "", false],
      ["empty-array", "[]", false],
      ["trimmed-empty", "\u00a0[]\u00a0", false],
      ["bom-empty", "\uFEFF[]\uFEFF", false],
      ["deep-nested-only", deepNestedNonString, true],
      ["deep-nested-valid-alias", `["videos.title",${deepNestedNonString}]`, false],
      ["spaced-array", " [ ] ", true],
      ["whitespace-only", " \t\n ", true],
      ["malformed", "{not json", true],
      ["non-array", '{"key":"event.basic"}', true],
      ["non-strings", "[null,7,true,{}]", true],
      ["unknown-only", '["bogus.key"]', true],
      // SEC-930: both CURRENT and TARGET use the shared canonicalizer.
      // Inherited-only keys now resolve to no grants; mixed valid keys retain
      // the existing diagnostic behavior (at least one recognized key).
      ...Object.getOwnPropertyNames(Object.prototype).flatMap((name, i) => [
        ["inherited-only-" + i, JSON.stringify([name]), true],
        ["inherited-alias-" + i, JSON.stringify([name, "videos.title"]), false],
        ["inherited-admin-" + i, JSON.stringify([name, "xid.link_requests"]), false],
      ]),
      ["inherited-only-all", JSON.stringify(Object.getOwnPropertyNames(Object.prototype)), true],
      ["inherited-all-with-valid", JSON.stringify([...Object.getOwnPropertyNames(Object.prototype), "event.basic"]), false],
      ["known", '["event.basic"]', false],
      ["legacy-alias", '["videos.title"]', false],
      ["admin-only-key", '["xid.link_requests"]', false],
      ["mixed", '["bogus.key",7,"event.basic"]', false],
      ["duplicate", '["event.basic","event.basic"]', false],
      ["escaped-key", '["\\u0065vent.basic"]', false],
      ["wrong-case", '["EVENT.BASIC"]', true],
      ["trailing-space-key", '["event.basic "]', true],
      ["nul-key", '["event.basic\\u0000"]', true],
      ["json-trailing-comma", '["event.basic",]', true],
    ];
    // Do not disturb the shared seed for the other parity checks.
    sqlite.exec("SAVEPOINT mig0626_staff_characterization");
    try {
      sqlite.exec("UPDATE event_staff SET permission_preset = 'public_staff'");
      const empty = await measure(invalid);
      readOnly(empty);
      assert.deepEqual(empty.body, { ran: true, results: [] });
      assert.deepEqual(empty.projections.map((p) => p.rows), [1]);
      const missingEmptyHeader = await measure(invalid, ADMIN, () => []);
      readOnly(missingEmptyHeader, 503);
      assert.deepEqual(missingEmptyHeader.body, { error: "unavailable" });

      for (const [suffix, json] of cases) add(suffix, json);
      add("owner", "{not json", "owner");
      add("manager", "{not json", "manager");
      add("excluded", "{not json", "public_staff");
      const corpus = await measure(invalid);
      readOnly(corpus);
      const expectedIssues = cases.filter(([, , bad]) => bad).map(([suffix]) => issue(suffix));
      assert.deepEqual(corpus.projections.map((p) => p.rows), [cases.length + 1],
        "the header and only custom rows cross the SQL boundary");
      assert.equal(corpus.body.results.length, 1);
      const sortIssues = (items) => [...items].sort((a, b) => a.id.localeCompare(b.id));
      const received = corpus.body.results[0];
      assert.deepEqual({ ...received, issues: sortIssues(received.issues) },
        result(expectedIssues.length, sortIssues(expectedIssues)));
      assert.doesNotMatch(corpus.text, /bogus\.key|not json/);
      for (const transform of [(rows) => rows.slice(1), (rows) => rows.slice(0, -1)]) {
        const partial = await measure(invalid, ADMIN, transform);
        readOnly(partial, 503);
        assert.deepEqual(partial.body, { error: "unavailable" });
      }
      const owner = await measure("staff_owner_missing_permissions");
      // The canonical owner preset resolves all its own keys. The selected
      // check must not touch event_staff when there are no missing keys.
      readOnly(owner, 200, 1);
      assert.deepEqual(owner.projections, []);
      assert.deepEqual(owner.body, { ran: true, results: [] });
      const manager = await measure("staff_manager_has_dangerous_permissions");
      readOnly(manager);
      assert.deepEqual(manager.projections.map((p) => p.rows), [1]);
      assert.equal(manager.body.results[0].count, 1);
      assert.deepEqual(manager.body.results[0].issues, [{
        ...issue("manager"), description: "危険権限: video.permissions",
      }]);

      sqlite.exec("UPDATE event_staff SET permission_preset = 'public_staff'");
      // A small/empty HTTP receipt does not prove bounded D1 input or parse CPU.
      const huge = JSON.stringify(["event.basic", "z".repeat(70_000)]);
      add("large-valid", huge);
      const large = await measure(invalid);
      readOnly(large, 503);
      assert.deepEqual(large.body, { error: "unavailable" });
      assert.deepEqual(large.projections.map((p) => p.rows), [1]);
      assert.ok(large.projections[0].bytes < 48 * 1024,
        "oversized JSON is masked in SQL before D1 transfers the receipt");

      sqlite.exec("UPDATE event_staff SET permission_preset = 'public_staff'");
      sqlite.exec("INSERT INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,custom_permission_keys_json,created_at,updated_at) " +
        "VALUES ('" + prefix + "bad-utf8','ev1','bad-utf8-x','synthetic','custom',CAST(X'80' AS TEXT),1700000000,1700000000)");
      const malformed = await measure(invalid);
      readOnly(malformed, 503);
      assert.deepEqual(malformed.body, { error: "unavailable" });
      assert.deepEqual(malformed.projections.map((p) => p.rows), [2]);

      sqlite.exec("UPDATE event_staff SET permission_preset = 'public_staff'");
      sqlite.exec("INSERT INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,custom_permission_keys_json,created_at,updated_at) " +
        "VALUES ('" + prefix + "nul-json','ev1','nul-json-x','synthetic','custom',CAST(X'7B006E6F74206A736F6E' AS TEXT),1700000000,1700000000)");
      const nul = await measure(invalid);
      readOnly(nul, 503);
      assert.deepEqual(nul.body, { error: "unavailable" });
      assert.deepEqual(nul.projections.map((p) => p.rows), [1]);

      // Reset the preceding NUL fixture before testing the row limit alone.
      sqlite.exec("UPDATE event_staff SET permission_preset = 'public_staff'");
      // All 620 rows are invalid, so this demonstrates an incomplete count
      // independently of the existing SELECT's unspecified row order.
      const allIds = Array.from({ length: 620 }, (_, i) => "bulk-" + i);
      for (const suffix of allIds) add(suffix, "{not json");
      const fullInvalid = sqlite.prepare(
        "SELECT COUNT(*) AS n FROM event_staff WHERE permission_preset = 'custom'"
      ).get().n;
      assert.equal(fullInvalid, 620);
      const bulk = await measure(invalid);
      readOnly(bulk, 503);
      assert.deepEqual(bulk.body, { error: "unavailable" },
        "a 100-row prefix of 620 custom rows is never presented as a complete result");
      assert.deepEqual(bulk.projections.map((p) => p.rows), [1]);
      assert.ok(bulk.projections[0].bytes < 48 * 1024,
        "overflow receipt contains no custom JSON or identity payload");
      const denied = await measure(invalid, "tok-alice");
      readOnly(denied, 403, 1);
      assert.deepEqual(denied.projections, []);
    } finally {
      sqlite.exec("ROLLBACK TO mig0626_staff_characterization; RELEASE mig0626_staff_characterization");
    }
  });

  test("MIG-0626 U05: staged custom receipt has an explicit empty header and masks overflow", async () => {
    const { STAGED_CUSTOM_PERMISSION_RECEIPT_SQL, decodeStagedCustomPermissionReceipt, IntegrityCheckUnavailableError } =
      await import("@flamenode/server-core/admin/permissionIntegrityChecks");
    const prefix = "mig0626-staged-custom-";
    const query = sqlite.prepare(STAGED_CUSTOM_PERMISSION_RECEIPT_SQL);
    const add = (id, json, preset = "custom") => {
      const row = { id: prefix + id, event_id: "ev1", x_user_id: prefix + "x-" + id,
        permission_preset: preset, custom_permission_keys_json: json };
      ins("event_staff", { ...row, display_name: "synthetic", created_at: T0, updated_at: T0 });
      return row;
    };
    const reset = () => sqlite.prepare("DELETE FROM event_staff WHERE id LIKE ?").run(prefix + "%");
    const reject = rows => assert.throws(() => decodeStagedCustomPermissionReceipt(rows), IntegrityCheckUnavailableError);
    sqlite.exec("SAVEPOINT mig0626_staged_custom_receipt");
    try {
      sqlite.exec("UPDATE event_staff SET permission_preset = 'public_staff'");
      for (const count of [0, 1, 49, 50, 100, 101, 620]) {
        reset();
        for (let i = 0; i < 105; i++) add("owner-" + i, "x".repeat(600), "owner");
        const expected = Array.from({ length: count }, (_, i) => add(String(i), i % 2 ? null : "日本語😀"));
        const rows = query.all();
        const header = rows[0];
        assert.equal(header.kind, 0);
        assert.equal(header.total_count, Math.min(count, 101));
        if (count <= 100) {
          const rawBytes = expected.reduce((sum, row) => sum + [row.id, row.event_id, row.x_user_id, row.custom_permission_keys_json]
            .reduce((n, value) => n + Buffer.byteLength(value ?? ""), 0), 0);
          assert.equal(header.complete, 1);
          assert.equal(header.total_raw_bytes, rawBytes);
          assert.deepEqual(canon(decodeStagedCustomPermissionReceipt(rows)), expected);
          assert.deepEqual(canon(decodeStagedCustomPermissionReceipt(rows.map(row => Object.values(row)))), expected);
          assert.ok(Buffer.byteLength(JSON.stringify(rows)) <= 1024 + 256 * count + 2 * rawBytes);
          if (count === 100) {
            const d1Envelope = await createD1(sqlite).prepare(STAGED_CUSTOM_PERMISSION_RECEIPT_SQL).all();
            assert.ok(Buffer.byteLength(JSON.stringify(d1Envelope)) <=
              1024 + 256 * count + 2 * rawBytes,
              "D1-compatible test-adapter envelope fits the provisional 48 KiB allocation");
          }
        } else {
          assert.equal(header.complete, 0);
          assert.equal(rows.length, 1);
          assert.ok(Buffer.byteLength(JSON.stringify(rows)) < 1024);
          reject(rows);
        }
      }
      reset();
      const exactId = "exact";
      const rawIdentity = Buffer.byteLength(prefix + exactId + "ev1" + prefix + "x-" + exactId);
      const room = (48 * 1024 - 1024 - 256) / 2 - rawIdentity;
      add(exactId, " ".repeat(room));
      const exact = query.all();
      assert.equal(exact[0].complete, 1);
      assert.equal(decodeStagedCustomPermissionReceipt(exact).length, 1);
      sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json = custom_permission_keys_json || ' ' WHERE id = ?").run(prefix + exactId);
      const oversized = query.all();
      assert.equal(oversized[0].complete, 0);
      assert.equal(oversized.length, 1);
      reject(oversized);
      reset();
      add("mut-a", "{not json");
      add("mut-b", null);
      for (const mutate of [
        rows => rows.shift(), rows => rows.pop(), rows => { rows[0].complete = 0; },
        rows => { rows[0].total_count = "2"; }, rows => { rows[0].total_raw_bytes++; },
        rows => { rows[0].total_raw_bytes--; }, rows => { rows[0].id_hex = ""; },
        rows => { rows[1].seq = 2; }, rows => { rows[1].total_count = 2; },
        rows => { rows[1].id_hex = rows[2].id_hex; }, rows => { delete rows[1].custom_permission_keys_json_hex; },
        rows => { rows[1].id_hex = "80" + rows[1].id_hex.slice(2); },
        rows => { rows[1].id_hex = "00" + rows[1].id_hex.slice(2); },
      ]) {
        const rows = query.all();
        mutate(rows);
        reject(rows);
      }
      reject([]);
      reset();
      add("access-a", "{}", "custom");
      add("access-b", null, "custom");
      const accessorHeader = query.all();
      const originalHeader = accessorHeader[0];
      let accessorReads = 0;
      Object.defineProperty(accessorHeader, "0", { configurable: true, get() { accessorReads += 1; return originalHeader; } });
      reject(accessorHeader);
      assert.equal(accessorReads, 0, "header array accessor is not invoked");
      const accessorPayload = query.all();
      const originalPayload = accessorPayload[1];
      Object.defineProperty(accessorPayload, "1", { configurable: true, get() { accessorReads += 1; return originalPayload; } });
      reject(accessorPayload);
      assert.equal(accessorReads, 0, "payload array accessor is not invoked");
      // CURRENT selects a mixed owner/manager/custom prefix without ORDER BY.
      // In this SQLite adapter its table scan is rowid ordered; the staged
      // custom-only receipt must preserve that filtered subsequence and the
      // first 50 displayed issues, even when other presets are interleaved.
      reset();
      const insertedCustomIds = [];
      for (let i = 0; i < 60; i += 1) {
        const suffix = "order-custom-" + String(i).padStart(2, "0");
        insertedCustomIds.push(prefix + suffix);
        add(suffix, "{not json", "custom");
        if (i % 2 === 0) add("order-owner-" + String(i).padStart(2, "0"), "{not json", "owner");
        if (i % 3 === 0) add("order-manager-" + String(i).padStart(2, "0"), "{not json", "manager");
      }
      const currentMixedRows = sqlite.prepare(
        "SELECT id,event_id,x_user_id,permission_preset,custom_permission_keys_json " +
        "FROM event_staff WHERE permission_preset IN ('owner', 'manager', 'custom') LIMIT 500"
      ).all();
      const currentCustomIds = currentMixedRows
        .filter(row => row.permission_preset === "custom")
        .map(row => row.id);
      assert.deepEqual(currentCustomIds, insertedCustomIds,
        "the CURRENT mixed query exposes the interleaved custom rows in its SQLite scan order");
      const stagedOrderedRows = decodeStagedCustomPermissionReceipt(query.all());
      assert.deepEqual(stagedOrderedRows.map(row => row.id), currentCustomIds,
        "staged rowid order matches CURRENT's custom subsequence");
      assert.deepEqual(stagedOrderedRows.slice(0, 50).map(row => row.id), currentCustomIds.slice(0, 50),
        "the visible 50-issue sample keeps CURRENT order");
      reset();

      // A mixed 500-row CURRENT prefix can be exhausted by unrelated owner/manager rows.
      // The per-ID custom diagnostic intentionally scopes its complete-set receipt to
      // custom rows, so those unrelated presets do not consume its 100-row budget.
      reset();
      for (let i = 0; i < 500; i += 1) {
        add("mixed-prefix-" + String(i).padStart(3, "0"), "{not json", i % 2 ? "owner" : "manager");
      }
      add("custom-after-mixed-cap", "{not json", "custom");
      const legacyMixedPrefix = sqlite.prepare(
        "SELECT id,event_id,x_user_id,permission_preset,custom_permission_keys_json " +
        "FROM event_staff WHERE permission_preset IN ('owner', 'manager', 'custom') LIMIT 500"
      ).all();
      assert.equal(legacyMixedPrefix.length, 500);
      assert.equal(legacyMixedPrefix.filter(row => row.permission_preset === "custom").length, 0,
        "CURRENT's mixed prefix can omit a custom row after 500 unrelated preset rows");
      const customOnlyCompleteSet = decodeStagedCustomPermissionReceipt(query.all());
      assert.deepEqual(customOnlyCompleteSet.map(row => row.id), [prefix + "custom-after-mixed-cap"],
        "the selected custom diagnostic does not spend its completeness budget on owner/manager rows");
      reset();
      for (const [expression, complete] of [["CAST(X'80' AS TEXT)", 1], ["CAST(X'610062' AS TEXT)", 0], ["X'6162'", 0]]) {
        reset();
        add("bad", null);
        sqlite.exec("UPDATE event_staff SET custom_permission_keys_json = " + expression + " WHERE id = '" + prefix + "bad'");
        const rows = query.all();
        assert.equal(rows[0].complete, complete);
        reject(rows);
      }
    } finally {
      sqlite.exec("ROLLBACK TO mig0626_staged_custom_receipt; RELEASE mig0626_staged_custom_receipt");
    }
  });

  test("MIG-0626 U05: staged custom receipt snapshots array lengths and own row data", async () => {
    const { decodeStagedCustomPermissionReceipt, IntegrityCheckUnavailableError } =
      await import("@flamenode/server-core/admin/permissionIntegrityChecks");
    const fields = ["kind", "seq", "total_count", "total_raw_bytes", "complete",
      "id_hex", "event_id_hex", "x_user_id_hex", "custom_permission_keys_json_hex"];
    const hex = value => Buffer.from(value, "utf8").toString("hex");
    const fixture = (count, positional) => {
      const expected = Array.from({ length: count }, (_, i) => ({
        id: "staff-" + i, event_id: "ev-日本", x_user_id: "x-" + i,
        permission_preset: "custom", custom_permission_keys_json: i % 2 ? null : '["event.basic","😀"]',
      }));
      const total = expected.reduce((n, row) => n + Buffer.byteLength(row.id + row.event_id +
        row.x_user_id + (row.custom_permission_keys_json ?? "")), 0);
      const values = [[0, 0, count, total, 1, null, null, null, null],
        ...expected.map((row, i) => [1, i + 1, null, null, null,
          hex(row.id), hex(row.event_id), hex(row.x_user_id),
          row.custom_permission_keys_json === null ? null : hex(row.custom_permission_keys_json)])];
      return { expected, rows: values.map(value => positional ? value :
        Object.assign(Object.create(null), Object.fromEntries(fields.map((key, i) => [key, value[i]])))) };
    };
    for (const count of [0, 1, 2, 49, 50, 99, 100]) {
      for (const positional of [false, true]) {
        const { expected, rows } = fixture(count, positional);
        assert.deepEqual(decodeStagedCustomPermissionReceipt(rows), expected);
        let ordinaryLengthReads = 0, lengthReceipts = 0;
        const observed = arr => new Proxy(arr, {
          get(target, key, receiver) {
            if (key === "length") ordinaryLengthReads++;
            return Reflect.get(target, key, receiver);
          },
          getOwnPropertyDescriptor(target, key) {
            if (key === "length") lengthReceipts++;
            return Reflect.getOwnPropertyDescriptor(target, key);
          },
        });
        const receipt = observed(rows.map(row => positional ? observed(row) : row));
        assert.deepEqual(decodeStagedCustomPermissionReceipt(receipt), expected);
        assert.equal(ordinaryLengthReads, 0);
        assert.equal(lengthReceipts, 1 + (positional ? rows.length : 0));
        // Malformed positional envelopes cannot be interpreted as a complete receipt.
        if (positional) {
          for (const index of new Set([0, rows.length - 1])) {
            for (const delta of [-1, 1]) {
              const bad = rows.map(row => [...row]);
              bad[index].length += delta;
              assert.throws(() => decodeStagedCustomPermissionReceipt(bad), IntegrityCheckUnavailableError);
            }
          }
        }
      }
    }
  });

  test("MIG-0626 U05: staged custom receipt preserves hex case and strict UTF-8 byte boundaries", async () => {
    const { decodeStagedCustomPermissionReceipt, IntegrityCheckUnavailableError } =
      await import("@flamenode/server-core/admin/permissionIntegrityChecks");
    const fields = ["kind", "seq", "total_count", "total_raw_bytes", "complete",
      "id_hex", "event_id_hex", "x_user_id_hex", "custom_permission_keys_json_hex"];
    const hex = value => Buffer.from(value, "utf8").toString("hex");
    const make = (payload, named, casing) => {
      const cast = s => casing === "upper" ? s.toUpperCase() :
        casing === "mixed" ? s.replace(/[a-f]/g, (ch, i) => i % 2 ? ch.toUpperCase() : ch) : s;
      const id = cast(hex("staff")), event = cast(hex("event")), xid = cast(hex("x-id"));
      const total = (id.length + event.length + xid.length + (payload?.length ?? 0)) / 2;
      const rows = [[0, 0, 1, total, 1, null, null, null, null],
        [1, 1, null, null, null, id, event, xid, payload === null ? null : cast(payload)]];
      return named ? rows.map(row => Object.fromEntries(fields.map((key, i) => [key, row[i]]))) : rows;
    };
    const payloads = [null, "", "ASCII 0123456789abcdefABCDEF", "日本語😀", "\uFEFFbom",
      "\u007f\u0080\u07ff\u0800\ud7ff\ue000\uffff\u{10000}\u{10ffff}",
      ...Array.from({ length: 127 }, (_, i) => String.fromCharCode(i + 1))];
    // Exact raw-byte allowance: 48 KiB less fixed header, row and identity bytes.
    const room = (48 * 1024 - 1024 - 256) / 2 - Buffer.byteLength("staffeventx-id");
    payloads.push("a".repeat(room), "日".repeat(Math.floor(room / 3)) + "a".repeat(room % 3));
    for (const named of [false, true]) for (const casing of ["lower", "upper", "mixed"]) {
      for (const value of payloads) {
        const rows = make(value === null ? null : hex(value), named, casing);
        assert.deepEqual(decodeStagedCustomPermissionReceipt(rows), [{
          id: "staff", event_id: "event", x_user_id: "x-id", permission_preset: "custom",
          custom_permission_keys_json: value,
        }]);
      }
      for (const bad of ["00", "610062", "80", "c080", "eda080", "f4908080",
        "e381", "zz", "0g", hex("a".repeat(room + 1))]) {
        assert.throws(() => decodeStagedCustomPermissionReceipt(make(bad, named, casing)),
          IntegrityCheckUnavailableError);
      }
    }
  });

  test("MIG-0626 U05: integrity diagnosis bounds the full UTF-8 response and preserves in-budget issues", async () => {
    const { runIntegrityCheckById } = await import("@flamenode/server-core/admin/integrityChecks");
    const checkId = "audit_videos_orphan";
    const path = "/api/admin-read/ops/integrity/" + checkId;
    const ids = Array.from({ length: 5 }, (_, i) => "integrity-byte-bound-" + i);
    const seedTarget = "integrity-missing-target";
    const limit = 64 * 1024;
    const encoder = new TextEncoder();
    const size = (receipt) => encoder.encode(receipt.text).length;
    const update = sqlite.prepare("UPDATE audit_logs SET target_id = ? WHERE id = ?");
    try {
      for (const id of ids) {
        ins("audit_logs", {
          id, table_name: "videos", target_id: seedTarget,
          operation: "UPDATE", actor_user_id: "u_carol", created_at: T0,
        });
      }
      const baseline = await call(path, ADMIN);
      assert.equal(baseline.status, 200);
      assert.ok(ids.every((id) => baseline.body.results[0].issues.some((issue) => issue.id === id)),
        "all five fixture issues must be present before testing byte limits");
      const exact = "a".repeat(limit - size(baseline) + seedTarget.length);
      const exactWith = (unit) => {
        const bytes = Buffer.byteLength(JSON.stringify(unit)) - 2;
        return unit.repeat(Math.floor(exact.length / bytes)) + "a".repeat(exact.length % bytes);
      };
      const boundaries = ["é", "あ", "🚀", "\u0001", '"', "\\"].flatMap((unit, index) => {
        const value = exactWith(unit);
        return [
          ["exact escaped boundary " + index, [value], true],
          ["one byte over escaped boundary " + index, [value + "a"], false],
        ];
      });
      for (const [label, values, accepted] of [
        ["exact limit", [exact], true],
        ["one byte over", [exact + "a"], false],
        ...boundaries,
        ["oversized ASCII", ["private-integrity-" + "a".repeat(70_000)], false],
        ["multibyte", ["private-integrity-" + "あ".repeat(22_000)], false],
        ["escaped controls", ["private-integrity-" + "\u0001".repeat(11_000)], false],
        ["aggregate five issues", ids.map(() => "private-integrity-" + "あ".repeat(4_500)), false],
        ["valid multibyte", ["あ".repeat(10_000)], true],
      ]) {
        for (let i = 0; i < ids.length; i++) update.run(values[i] ?? seedTarget, ids[i]);
        // Test-only spy: detect the old preflight's oversized whole-body
        // serialization even when the eventual HTTP response was a small 503.
        const stringify = JSON.stringify;
        let oversizedWholeBodies = 0;
        let receipt;
        JSON.stringify = function (value, ...args) {
          const wire = stringify(value, ...args);
          if (value?.ran === true && Array.isArray(value.results) &&
              typeof wire === "string" && Buffer.byteLength(wire) > limit) oversizedWholeBodies++;
          return wire;
        };
        try {
          receipt = await call(path, ADMIN);
        } finally {
          JSON.stringify = stringify;
        }
        assert.equal(oversizedWholeBodies, 0, label + ": no oversized whole-DTO stringify");
        assert.equal(receipt.status, accepted ? 200 : 503, label);
        assert.ok(size(receipt) <= limit, label);
        assert.equal(receipt.headers.get("cache-control"), "private, no-store", label);
        assert.equal(receipt.stats.statements, 2, label + ": session + one selected check");
        assert.equal(receipt.stats.writes, 0, label);
        if (accepted) {
          const expected = await runIntegrityCheckById(refDb, checkId);
          assert.deepEqual(receipt.body, canon({ ran: true, results: [expected] }), label);
          assert.equal(receipt.body.results[0].count, baseline.body.results[0].count, label);
          assert.equal(receipt.body.results[0].moreCount, baseline.body.results[0].moreCount, label);
          if (label === "exact limit" || label.startsWith("exact escaped boundary")) {
            assert.equal(size(receipt), limit, label);
          }
        } else {
          assert.deepEqual(receipt.body, { error: "unavailable" }, label);
          assert.doesNotMatch(receipt.text, /private-integrity-|integrity-byte-bound-/);
        }
      }
    } finally {
      for (const id of ids) sqlite.prepare("DELETE FROM audit_logs WHERE id = ?").run(id);
    }
  });

  test("T02 cost guard equals CURRENT (mode resolution, exception window, last 20 system_settings updates); no row -> defaults", async () => {
    sqlite.exec("DELETE FROM system_settings WHERE id = 'default'");
    assert.deepEqual((await get("/ops/cost-guard")).body, await refCostGuard());
    assert.equal((await get("/ops/cost-guard")).body.mode, "normal");
    ins("system_settings", { id: "default", operation_mode: "maintenance", cost_guard_reason: "spike", cost_guard_updated_at: T0 + 5, cost_guard_exception_until: T0 + 900, cost_guard_exception_features_json: "[\"video_submit\"]", disabled_features_json: "[\"x\"]" });
    for (let i = 0; i < 25; i += 1) {
      ins("audit_logs", { id: `cg${i}`, table_name: "system_settings", target_id: "default", operation: "UPDATE", actor_user_id: "u_carol", created_at: T0 + 3000 + i, before_json: JSON.stringify({ operation_mode: "normal" }), after_json: JSON.stringify({ operation_mode: "maintenance" }) });
    }
    const r = await get("/ops/cost-guard");
    assert.deepEqual(r.body, await refCostGuard());
    assert.equal(r.body.mode, "maintenance");
    assert.equal(r.body.isMaintenance, true);
    assert.equal(r.body.history.length, 20);
    sqlite.exec("UPDATE system_settings SET operation_mode = 'not-a-mode' WHERE id = 'default'");
    assert.deepEqual((await get("/ops/cost-guard")).body, await refCostGuard(), "unknown mode falls back to normal");
  });

  test("MIG-0626: cost guard bounds settings and history together without false normal state", async () => {
    const endpoint = "/api/admin-read/ops/cost-guard";
    const limit = 64 * 1024;
    const size = (value) => Buffer.byteLength(JSON.stringify(value));
    const read = () => call(endpoint, ADMIN);
    const update = sqlite.prepare(
      "UPDATE system_settings SET cost_guard_reason = ?, cost_guard_exception_features_json = ?, disabled_features_json = ? WHERE id = 'default'"
    );
    const check = (receipt, status, statements) => {
      assert.equal(receipt.status, status);
      assert.equal(receipt.headers.get("cache-control"), "private, no-store");
      assert.equal(receipt.stats.statements, statements);
      assert.equal(receipt.stats.writes, 0);
      assert.ok(Buffer.byteLength(receipt.text) <= limit);
      if (status === 503) {
        assert.deepEqual(receipt.body, { error: "unavailable" });
        assert.doesNotMatch(receipt.text, /private-cost-guard/);
      }
    };
    sqlite.exec("SAVEPOINT mig0626_cost_guard_envelope");
    try {
      sqlite.exec("DELETE FROM audit_logs WHERE table_name = 'system_settings' AND operation = 'UPDATE'");
      sqlite.exec("UPDATE system_settings SET operation_mode = 'maintenance' WHERE id = 'default'");
      update.run("seed", "[]", "[]");
      const base = await read();
      check(base, 200, 3);
      assert.equal(base.body.mode, "maintenance");
      assert.equal(base.body.isMaintenance, true);
      assert.deepEqual(base.body.history, []);
      const exact = "a".repeat(limit - size(base.body) + "seed".length);
      for (const [reason, exception, disabled, accepted] of [
        [exact, "[]", "[]", true],
        [exact + "a", "[]", "[]", false],
        ["private-cost-guard-" + "a".repeat(70_000), "[]", "[]", false],
        ["private-cost-guard-" + "あ".repeat(22_000), "[]", "[]", false],
        ["private-cost-guard-" + "\u0001".repeat(11_000), "[]", "[]", false],
        ["seed", JSON.stringify(["あ".repeat(11_000)]), JSON.stringify(["あ".repeat(11_000)]), false],
        ["あ".repeat(10_000), "[]", "[]", true],
      ]) {
        update.run(reason, exception, disabled);
        const r = await read();
        check(r, accepted ? 200 : 503, accepted ? 3 : 2);
        if (accepted) {
          assert.deepEqual(r.body, { ...base.body, reason, exceptionFeaturesJson: exception, disabledFeaturesJson: disabled });
          if (reason === exact) assert.equal(Buffer.byteLength(r.text), limit);
        }
      }
      update.run("seed", "[]", "[]");
      for (let i = 0; i < 3; i++) {
        ins("audit_logs", {
          id: "mig0626-cost-envelope-" + i, table_name: "system_settings", target_id: "default",
          operation: "UPDATE", actor_user_id: "u_carol", created_at: 4_000_000_000 + i,
          before_json: JSON.stringify({ text: "あ".repeat(4000) }), after_json: "{}",
        });
      }
      const full = await read();
      check(full, 200, 3);
      assert.equal(full.body.history.length, 3);
      assert.equal(full.body.truncated, false);
      const two = { ...full.body, history: full.body.history.slice(0, 2) };
      const twoReason = "a".repeat(limit - size(two) + "seed".length);
      update.run(twoReason, "[]", "[]");
      const clipped = await read();
      check(clipped, 200, 3);
      assert.deepEqual(clipped.body, { ...two, reason: twoReason, truncated: true });
      assert.equal(Buffer.byteLength(clipped.text), limit - 1);
      update.run(twoReason + "a", "[]", "[]");
      const one = await read();
      check(one, 200, 3);
      assert.deepEqual(one.body, { ...two, reason: twoReason + "a", history: two.history.slice(0, 1), truncated: true });
      update.run("seed", "[]", "[]");
      ins("audit_logs", {
        id: "mig0626-cost-envelope-oversize", table_name: "system_settings", target_id: "default",
        operation: "UPDATE", actor_user_id: "u_carol", created_at: 4_000_000_010,
        before_json: "private-cost-guard-" + "z".repeat(70_000), after_json: "{}",
      });
      const oversizeRow = await read();
      check(oversizeRow, 200, 3);
      assert.deepEqual(oversizeRow.body, { ...base.body, truncated: true });
      assert.doesNotMatch(oversizeRow.text, /private-cost-guard/);
      check(await call(endpoint, "tok-alice"), 403, 1);
    } finally {
      sqlite.exec("ROLLBACK TO mig0626_cost_guard_envelope; RELEASE mig0626_cost_guard_envelope");
    }
  });

  test("T05 cost guard: a failing read renders CURRENT's defaults (200), without internals", async () => {
    const d1 = createD1(sqlite);
    const prepare = d1.prepare;
    d1.prepare = (text) => {
      if (/FROM system_settings/.test(text)) throw new Error("secret-internal");
      return prepare(text);
    };
    const r = await call("/api/admin-read/ops/cost-guard", ADMIN, { d1 });
    assert.equal(r.status, 200);
    assert.equal(r.body.mode, "normal");
    assert.deepEqual(r.body.history, []);
    assert.doesNotMatch(r.text, /secret-internal/);
  });

  test("MIG-0626 CostGuard: history-only failure retains CURRENT settings and never falsely reports normal", async () => {
    const endpoint = "/api/admin-read/ops/cost-guard";
    sqlite.exec("SAVEPOINT mig0626_cost_guard_history_failure");
    try {
      sqlite.exec("DELETE FROM audit_logs WHERE table_name='system_settings' AND operation='UPDATE'");
      ins("audit_logs", {
        id:"cg-history-fault",table_name:"system_settings",target_id:"default",
        operation:"UPDATE",actor_user_id:"u_carol",created_at:T0+9000,
        before_json:"{}",after_json:"{}",
      });
      const update = sqlite.prepare(
        "UPDATE system_settings SET operation_mode=?, cost_guard_reason=?, cost_guard_updated_at=?, " +
        "cost_guard_exception_until=?, cost_guard_exception_features_json=?, disabled_features_json=? WHERE id='default'"
      );
      for (const mode of ["normal","economy","read_only","static_only","maintenance","legacy-unknown"]) {
        update.run(mode,"保護モード",T0+5,T0+900,'["video_submit"]','["edit_video"]');
        const baseline = await refCostGuard();
        assert.equal(baseline.history.length,1);
        for (const stage of ["prepare","bind","all"]) {
          const d1 = createD1(sqlite);
          const prepare = d1.prepare;
          let attempts = 0;
          let settingsReads = 0;
          d1.prepare = (sql) => {
            if (/FROM system_settings/.test(sql)) settingsReads++;
            if (!/FROM audit_logs/.test(sql)) return prepare(sql);
            attempts++;
            if (stage === "prepare") throw Error("private-cost-guard-history");
            const stmt = prepare(sql);
            const bind = stmt.bind;
            stmt.bind = (...args) => {
              if (stage === "bind") throw Error("private-cost-guard-history");
              const bound = bind(...args);
              const all = bound.all;
              bound.all = async (...allArgs) => {
                await all(...allArgs);
                throw Error("private-cost-guard-history");
              };
              return bound;
            };
            return stmt;
          };
          const r = await call(endpoint,ADMIN,{d1});
          assert.equal(attempts,1,mode+" "+stage);
          assert.equal(settingsReads,1);
          assert.equal(r.status,200);
          assert.equal(r.headers.get("cache-control"),"private, no-store");
          assert.deepEqual(r.body,{...baseline,history:[]},mode+" "+stage);
          assert.doesNotMatch(r.text,/private-cost-guard-history/);
          assert.ok(r.stats.statements<=3);
          assert.equal(r.stats.writes,0);
          assert.ok(Buffer.byteLength(r.text)<=64*1024);
        }
        const healthy = await get("/ops/cost-guard");
        assert.deepEqual(healthy.body,baseline);
      }
    } finally {
      sqlite.exec("ROLLBACK TO mig0626_cost_guard_history_failure; RELEASE mig0626_cost_guard_history_failure");
    }
  });

  test("T02 youtube sync equals CURRENT for every filter (left join, stale/missing, visibility groups, hasMore)", async () => {
    for (const sp of [
      {}, { sync_status: "failed" }, { sync_status: "pending" }, { sync_status: "bogus" }, { privacy: "private" }, { availability: "unavailable" },
      { visibility: "review" }, { visibility: "public" }, { visibility: "closed" }, { visibility: "pending" }, { visibility: "bogus" }, { visibility: "all" },
      { failed: "1" }, { stale: "1" }, { missing: "1" }, { stale: "1", missing: "1", visibility: "private" },
    ]) {
      const query = new URLSearchParams(sp).toString();
      const r = await get(`/ops/youtube-sync${query ? `?${query}` : ""}`);
      assert.deepEqual(r.body, await refYoutubeSync(sp), JSON.stringify(sp));
    }
    assert.equal((await get("/ops/youtube-sync?missing=1")).body.rows.length, 2);
  });

  test("S2 youtube-sync counts echoed filters and array framing in the complete response", async () => {
    const id = "bb-youtube-envelope";
    const at = 4_000_000_000;
    sqlite.exec("SAVEPOINT youtube_sync_envelope");
    try {
      ins("videos", { id, title: id, submitted_by_user_id: "u_zed_user", creator_display_name: "n",
        youtube_video_id: "yt-" + id, visibility_status: "public", created_at: at });
      ytMeta(id, { status: "failed", error: "", synced: nowS, updated: at });
      const path = "/ops/youtube-sync";
      const initial = await get(path);
      const first = initial.body.rows[0];
      assert.equal(first.video_id, id);
      const remaining = 48 * 1024 - Buffer.byteLength(JSON.stringify(first), "utf8");
      assert.ok(remaining > 0);
      for (const [value, unitBytes] of [["a", 1], ["あ", 3], ["\u0001", 6], ["😀", 4]]) {
        const payload = value.repeat(Math.floor(remaining / unitBytes)) + "a".repeat(remaining % unitBytes);
        sqlite.prepare("UPDATE video_youtube_metadata SET sync_error=? WHERE video_id=?").run(payload, id);
        const shortStatus = "z".repeat(16000);
        const short = await get(path + "?sync_status=" + shortStatus);
        assert.equal(short.body.filters.sync_status, shortStatus);
        assert.equal(short.body.rows.length, 1);
        assert.equal(short.body.rows[0].sync_error, payload);
        assert.equal(Buffer.byteLength(JSON.stringify(short.body.rows[0]), "utf8"), 48 * 1024);
        assert.equal(short.body.truncated, true);
        // The exact-fit truncated receipt must retain its last fitting row.
        // A false-flag shell is one byte larger and would omit it needlessly.
        const shell = { ...short.body, filters: { ...short.body.filters, sync_status: "" }, rows: [] };
        const exactStatus = "z".repeat(64 * 1024 - 48 * 1024 - Buffer.byteLength(JSON.stringify(shell), "utf8"));
        const exact = await get(path + "?sync_status=" + exactStatus);
        assert.equal(Buffer.byteLength(exact.text, "utf8"), 64 * 1024);
        assert.equal(exact.body.filters.sync_status, exactStatus);
        assert.deepEqual(exact.body.rows, short.body.rows);
        assert.equal(exact.body.truncated, true);
        const over = await get(path + "?sync_status=" + exactStatus + "z");
        assert.equal(over.body.rows.length, 0);
        assert.equal(over.body.truncated, true);
        const longStatus = "z".repeat(16300);
        const long = await get(path + "?sync_status=" + longStatus);
        assert.equal(long.body.filters.sync_status, longStatus);
        assert.equal(long.body.hasMore, short.body.hasMore);
        assert.equal(long.body.truncated, true);
        assert.deepEqual(long.body.rows, []);
        assert.equal(short.stats.statements, 2);
        assert.equal(long.stats.statements, 2);
      }
      // The local mounted request port can exercise a shell larger than
      // the whole-body limit without relying on the production URL limit.
      const impossible = await call("/api/admin-read" + path + "?sync_status=" +
        encodeURIComponent("\u0001".repeat(11000)), ADMIN);
      assert.equal(impossible.status, 503);
      assert.equal(impossible.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(impossible.body, { error: "unavailable" });
      assert.equal(impossible.stats.writes, 0);
      assert.equal(impossible.stats.statements, 2);
    } finally {
      sqlite.exec("ROLLBACK TO youtube_sync_envelope; RELEASE youtube_sync_envelope");
    }
  });

  test("S2 youtube-sync bounds cumulative D1 text transfer before JS serialization", async () => {
    const wideId = "bb-youtube-preflight-wide", smallId = "bb-youtube-preflight-small";
    const at = 4_000_000_000;
    const path = "/ops/youtube-sync?sync_status=failed";
    sqlite.exec("SAVEPOINT youtube_sync_preflight");
    try {
      for (const id of [wideId, smallId]) {
        ins("videos", { id, title: id, submitted_by_user_id: "u_zed_user", creator_display_name: "n",
          youtube_video_id: "yt-" + id, visibility_status: "public", created_at: at });
        ytMeta(id, { status: "failed", error: "", synced: nowS, updated: at + (id === wideId ? 1 : 0) });
      }
      const baseline = await get(path);
      assert.equal(baseline.body.rows[0].video_id, wideId);
      assert.equal(baseline.body.rows[1].video_id, smallId);
      assert.ok(baseline.body.rows.length > 2, "older row exists after the candidate");
      const captureD1 = () => {
        const d1 = createD1(sqlite);
        const receipts = [];
        const prepare = d1.prepare;
        d1.prepare = (sql) => {
          const statement = prepare(sql);
          const bind = statement.bind;
          statement.bind = (...values) => {
            const bound = bind(...values);
            const all = bound.all;
            bound.all = async () => {
              const result = await all();
              if (sql.includes("__raw_text_overflow")) receipts.push(result.results);
              return result;
            };
            return bound;
          };
          return statement;
        };
        return { d1, receipts };
      };
      const textFields = [
        "video_id", "title", "creator_name", "youtube_video_id", "visibility_status",
        "youtube_privacy_status", "youtube_availability_status", "sync_status", "sync_error",
      ];
      for (const wideFirst of [true, false]) {
        sqlite.prepare("UPDATE video_youtube_metadata SET updated_at=? WHERE video_id=?").run(at + (wideFirst ? 1 : -1), wideId);
        for (const [label, payload] of [
          ["long ASCII", "a".repeat(200_000)],
          ["multibyte", "あ".repeat(24_000)],
          ["astral", "😀".repeat(13_000)],
          ["escaped control", "\u0001".repeat(12_000)],
          ["escaped quote", '"'.repeat(26_000)],
        ]) {
          sqlite.prepare("UPDATE video_youtube_metadata SET sync_error=? WHERE video_id=?").run(payload, wideId);
          const observed = captureD1();
          const stringify = JSON.stringify;
          let oversizedWholeRows = 0;
          let receipt;
          JSON.stringify = function (value, ...args) {
            const wire = stringify(value, ...args);
            if (value?.video_id === wideId && typeof wire === "string" &&
                Buffer.byteLength(wire, "utf8") > 48 * 1024) oversizedWholeRows++;
            return wire;
          };
          try { receipt = await get(path, { d1: observed.d1 }); }
          finally { JSON.stringify = stringify; }
          assert.equal(observed.receipts.length, 1, label + ": capture exactly one D1 list result");
          const rawRows = observed.receipts[0];
          const transferredTextBytes = rawRows.reduce((total, row) =>
            total + textFields.reduce((sum, key) => sum + Buffer.byteLength(row[key] ?? "", "utf8"), 0), 0);
          assert.ok(transferredTextBytes <= 48 * 1024,
            label + ": D1 result text is capped before it reaches the Worker");
          let overflowSeen = false;
          for (const row of rawRows) {
            if (row.__raw_text_overflow === 1) overflowSeen = true;
            else assert.equal(row.__raw_text_overflow, 0, label + ": overflow marker is a contiguous suffix");
            if (overflowSeen) assert.ok(textFields.every(key => row[key] === ""),
              label + ": overflow row and suffix must not transfer string values");
          }
          if (Buffer.byteLength(payload, "utf8") > 48 * 1024) {
            assert.ok(overflowSeen, label + ": raw text over the transfer budget is withheld in SQL");
          }
          assert.equal(oversizedWholeRows, 0, label + ": must not stringify oversized complete row");
          assert.equal(receipt.body.truncated, true, label);
          assert.equal(receipt.body.hasMore, baseline.body.hasMore, label);
          assert.deepEqual(receipt.body.filters, baseline.body.filters, label);
          assert.deepEqual(receipt.body.rows, wideFirst ? [] : [baseline.body.rows[1]], label);
          assert.ok(receipt.body.rows.every(row => !Object.hasOwn(row, "__raw_text_overflow")));
          assert.equal(receipt.stats.statements, 2, label);
          assert.equal(receipt.stats.writes, 0, label);
        }
      }
    } finally {
      sqlite.exec("ROLLBACK TO youtube_sync_preflight; RELEASE youtube_sync_preflight");
    }
  });


  test("S2 youtube-sync rejects non-scalar SQLite storage before D1 transfer", async () => {
    const wideId = "bb-youtube-storage-wide", smallId = "bb-youtube-storage-small";
    const at = 4_000_000_000;
    const path = "/ops/youtube-sync?sync_status=failed";
    const numeric = ["duration_seconds", "view_count", "synced_at", "updated_at"];
    const textFields = ["video_id", "title", "creator_name", "youtube_video_id",
      "visibility_status", "youtube_privacy_status", "youtube_availability_status",
      "sync_status", "sync_error"];
    sqlite.exec("SAVEPOINT youtube_sync_storage");
    try {
      for (const [id, offset] of [[wideId, 1], [smallId, 0]]) {
        ins("videos", { id, title: id, submitted_by_user_id: "u_zed_user", creator_display_name: "n",
          youtube_video_id: "yt-" + id, visibility_status: "public", created_at: at });
        ytMeta(id, { status: "failed", error: "", synced: nowS, updated: at + offset });
      }
      const baseline = await get(path);
      assert.equal(baseline.body.rows[0].video_id, wideId);
      assert.equal(baseline.body.rows[1].video_id, smallId);
      const original = sqlite.prepare("SELECT * FROM video_youtube_metadata WHERE video_id=?").get(wideId);
      const capture = async () => {
        const d1 = createD1(sqlite);
        const receipts = [];
        const prepare = d1.prepare;
        d1.prepare = sql => {
          const statement = prepare(sql), bind = statement.bind;
          statement.bind = (...values) => {
            const bound = bind(...values), all = bound.all;
            bound.all = async () => {
              const result = await all();
              if (sql.includes("__raw_text_overflow")) receipts.push(result.results);
              return result;
            };
            return bound;
          };
          return statement;
        };
        return { result: await get(path, { d1 }), receipts };
      };
      const assertSuffix = (observed, label, expectedPrefix) => {
        const {result, receipts} = observed;
        assert.equal(receipts.length, 1, label);
        const rows = receipts[0];
        let overflow = false;
        let transferred = 0;
        for (const row of rows) {
          if (row.__raw_text_overflow === 1) overflow = true;
          else assert.equal(row.__raw_text_overflow, 0, label);
          if (overflow) {
            assert.equal(row.__raw_text_overflow, 1, label);
            assert.ok(textFields.every(key => row[key] === ""), label);
            assert.ok(numeric.every(key => row[key] === null), label);
          }
          for (const key of textFields) {
            assert.ok(row[key] === null || typeof row[key] === "string", label);
            transferred += Buffer.byteLength(row[key] ?? "", "utf8");
          }
          for (const key of numeric) assert.ok(row[key] === null || typeof row[key] === "number", label);
        }
        assert.equal(overflow, true, label);
        assert.ok(transferred <= 48 * 1024, label);
        assert.equal(result.body.truncated, true, label);
        assert.equal(result.body.hasMore, baseline.body.hasMore, label);
        assert.deepEqual(result.body.filters, baseline.body.filters, label);
        assert.deepEqual(result.body.rows, expectedPrefix, label);
        assert.equal(result.stats.statements, 2, label);
        assert.equal(result.stats.writes, 0, label);
        assert.equal(result.stats.batches, 0, label);
      };
      for (const field of numeric) {
        for (const payload of ["bad", "x".repeat(200000), "あ".repeat(24000),
          Buffer.from([1]), Buffer.alloc(100000, 1)]) {
          sqlite.prepare("UPDATE video_youtube_metadata SET " + field + "=? WHERE video_id=?").run(payload,wideId);
          const storage = sqlite.prepare("SELECT typeof(" + field + ") AS kind FROM video_youtube_metadata WHERE video_id=?").get(wideId).kind;
          assert.ok(["text","blob"].includes(storage),field);
          assertSuffix(await capture(), field+"/"+storage+"/"+payload.length, []);
          sqlite.prepare("UPDATE video_youtube_metadata SET " + field + "=? WHERE video_id=?").run(original[field],wideId);
        }
      }
      for (const [table, key, field] of [["videos","id","title"],["videos","id","creator_display_name"],
        ["video_youtube_metadata","video_id","sync_error"],["video_youtube_metadata","video_id","youtube_privacy_status"]]) {
        const originalText = sqlite.prepare("SELECT " + field + " AS value FROM " + table + " WHERE " + key + "=?").get(wideId).value;
        for (const payload of [Buffer.from([1]),Buffer.alloc(100000,1)]) {
          sqlite.prepare("UPDATE " + table + " SET " + field + "=? WHERE " + key + "=?").run(payload,wideId);
          assertSuffix(await capture(), field+"/blob/"+payload.length, []);
          sqlite.prepare("UPDATE " + table + " SET " + field + "=? WHERE " + key + "=?").run(originalText,wideId);
        }
      }
      sqlite.prepare("UPDATE video_youtube_metadata SET duration_seconds=? WHERE video_id=?").run("late-corruption",smallId);
      assertSuffix(await capture(),"valid prefix",[baseline.body.rows[0]]);
      sqlite.prepare("UPDATE video_youtube_metadata SET duration_seconds=? WHERE video_id=?").run(baseline.body.rows[1].duration_seconds,smallId);
      const restored = await get(path);
      assert.deepEqual(restored.body,baseline.body,"valid storage remains exactly compatible");
    } finally {
      sqlite.exec("ROLLBACK TO youtube_sync_storage; RELEASE youtube_sync_storage");
    }
  });

  // ---------------- S2 byte budget for the ops lists (UTF-8 bytes, first row included) ----------------
  const OPS_BYTE_CASES = [
    {
      name: "notifications", path: "/ops/notifications", rowsKey: "rows",
      seed: (id, text, at) => notif(id, "video_bulk", "sent", { at, error: text }),
      clean: () => sqlite.exec("DELETE FROM notification_outbox WHERE id LIKE 'bb-%'"),
    },
    {
      name: "static-builds", path: "/ops/static-builds", rowsKey: "rows",
      env: { KV: { async get() { return null; } }, BUCKET: { async head() { return null; } } },
      seed: (id, text, at) => ins("static_rebuild_queue", { id, target_type: "video", target_id: text, status: "failed", priority: "normal", attempt_count: 1, created_at: at, updated_at: at, error: null }),
      clean: () => sqlite.exec("DELETE FROM static_rebuild_queue WHERE id LIKE 'bb-%'"),
    },
    {
      name: "cost-guard history", path: "/ops/cost-guard", rowsKey: "history",
      seed: (id, text, at) => ins("audit_logs", { id, table_name: "system_settings", target_id: "default", operation: "UPDATE", actor_user_id: "u_carol", created_at: at, before_json: text, after_json: "{}" }),
      clean: () => sqlite.exec("DELETE FROM audit_logs WHERE id LIKE 'bb-%'"),
    },
    {
      name: "youtube-sync", path: "/ops/youtube-sync", rowsKey: "rows",
      seed: (id, text, at) => {
        ins("videos", { id, title: id, submitted_by_user_id: "u_zed_user", creator_display_name: "n", youtube_video_id: "yt-" + id, visibility_status: "public", created_at: at });
        ytMeta(id, { status: "failed", error: text, synced: nowS, updated: at });
      },
      clean: () => { sqlite.exec("DELETE FROM video_youtube_metadata WHERE video_id LIKE 'bb-%'"); sqlite.exec("DELETE FROM videos WHERE id LIKE 'bb-%'"); },
    },
  ];
  for (const c of OPS_BYTE_CASES) {
    test(`S2 byte budget: ${c.name} counts UTF-8 bytes and bounds the first row too`, async () => {
      const fetchList = async () => {
        const r = await call(`/api/admin-read${c.path}`, ADMIN, c.env ? { env: c.env } : {});
        assert.equal(r.status, 200, r.text.slice(0, 200));
        assert.ok(new TextEncoder().encode(r.text).length < 64 * 1024, "response < 64 KiB bytes");
        return r.body;
      };
      const FAR = 4_000_000_000;
      // 20,000 chars = 60,000 UTF-8 bytes: an over-budget FIRST row is dropped, not returned.
      c.seed("bb-wide", "あ".repeat(20_000), FAR);
      const wide = await fetchList();
      assert.equal(wide.truncated, true);
      assert.deepEqual(wide[c.rowsKey].filter((r) => JSON.stringify(r).includes("bb-wide")), []);
      assert.equal(wide[c.rowsKey].length, 0, "newest row over the budget -> nothing kept");
      c.clean();
      // 4,200 chars = 12,600 bytes (4,200 UTF-16 units): only 3 fit in 48 KiB; UTF-16 counting would keep ~11.
      for (let i = 0; i < 6; i += 1) c.seed(`bb-mid${i}`, "あ".repeat(4_200), FAR + i);
      const mid = await fetchList();
      assert.equal(mid.truncated, true);
      assert.equal(mid[c.rowsKey].length, 3);
      c.clean();
    });
  }

  test("MIG-0626 U05: orphan audit links preserve TEXT IDs and fail closed for unsafe or non-TEXT IDs", async () => {
    const { runIntegrityCheckById } = await import("@flamenode/server-core/admin/integrityChecks");
    const fixtures = [
      { id: "plain-video", href: "/admin/audit/plain-video" },
      { id: "audit/link-日本", href: "/admin/audit/audit%2Flink-%E6%97%A5%E6%9C%AC" },
      { id: "a?b#c", href: "/admin/audit/a%3Fb%23c" },
      { id: "literal%2e", href: "/admin/audit/literal%252e" },
      { id: "space here", href: "/admin/audit/space%20here" },
      { id: "😀", href: "/admin/audit/%F0%9F%98%80" },
      { id: [97, 117, 100, 105, 116, 45, 98, 108, 111, 98], expectedId: "97,117,100,105,116,45,98,108,111,98", href: undefined },
      { id: 42, expectedId: "42", href: undefined },
      { id: "", href: undefined },
      { id: ".", href: undefined },
      { id: "..", href: undefined },
      { id: "restore", href: undefined },
      { id: "RESTORE", href: undefined },
      { id: "settings", href: undefined },
      { id: "Settings", href: undefined },
      { id: "legacy%2Fid", href: undefined },
      { id: "legacy%2fid", href: undefined },
      { id: "legacy%5Cid", href: undefined },
      { id: "legacy%5cid", href: undefined },
      { id: "legacy\\id", href: undefined },
      { id: "legacy\u0000id", href: undefined },
      { id: "\ud800", href: undefined },
    ];
    const checkByTable = {
      videos: "audit_videos_orphan",
      events: "audit_events_orphan",
      x_users: "audit_x_users_orphan",
    };
    const rows = fixtures.map((fixture, index) => ({
      id: fixture.id,
      target_id: "missing-target-" + index,
      total_count: fixtures.length,
    }));
    const fakeDb = {
      select() {
        const query = {
          from() { return query; },
          where() { return query; },
          limit() { return Promise.resolve(rows); },
        };
        return query;
      },
    };
    for (const table of ["videos", "events", "x_users"]) {
      const checkId = checkByTable[table];
      const result = await runIntegrityCheckById(fakeDb, checkId);
      assert.ok(result, checkId);
      assert.equal(result.count, fixtures.length, checkId);
      assert.deepEqual(result.issues.map((issue) => issue.id), fixtures.map((fixture) => fixture.expectedId ?? fixture.id), checkId);
      for (let index = 0; index < fixtures.length; index += 1) {
        assert.equal(result.issues[index].adminHref, fixtures[index].href,
          checkId + " " + JSON.stringify(fixtures[index].id));
      }
    }
  });


  test("MIG-0626 staged composed audit receipt round-trips through a local Workerd D1 binding", {
    timeout: 120_000,
  }, async () => {
    const { getPlatformProxy } = await import("wrangler");
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "flamenode-mig0626-workerd-d1-"));
    let platform;
    try {
      writeFileSync(join(root, "worker.mjs"),
        "export default { fetch() { return new Response('ok'); } };\n");
      writeFileSync(join(root, "wrangler.toml"), [
        'name = "flamenode-mig-0626-workerd-d1-test"',
        'main = "worker.mjs"',
        'compatibility_date = "2026-07-21"',
        'compatibility_flags = ["nodejs_compat"]',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "mig-0626-workerd-test"',
        'database_id = "00000000-0000-0000-0000-000000000000"',
        "",
      ].join("\n"));
      platform = await getPlatformProxy({
        configPath: join(root, "wrangler.toml"),
        persist: { path: join(root, "state") },
        remoteBindings: false,
        envFiles: [],
      });
      const db = platform.env.DB;
      assert.ok(db, "the isolated Workerd environment exposes its D1 binding");

      const ddl = [
        "CREATE TABLE audit_logs (" +
          "id TEXT PRIMARY KEY, table_name TEXT NOT NULL, target_id TEXT NOT NULL, " +
          "operation TEXT NOT NULL, actor_user_id TEXT NOT NULL, actor_x_user_id TEXT, " +
          "retention_class TEXT NOT NULL, restore_strategy TEXT NOT NULL, restore_status TEXT NOT NULL, " +
          "payload_size_bytes INTEGER NOT NULL, expires_at INTEGER, created_at INTEGER NOT NULL, " +
          "before_json TEXT, after_json TEXT, inverse_patch_json TEXT, changed_keys_json TEXT, " +
          "actor_snapshot_json TEXT, reason TEXT, context TEXT, " +
          "restore_unavailable_reason_code TEXT, restore_unavailable_message TEXT)",
        'CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT, active_x_user_id TEXT)',
        "CREATE TABLE x_users (id TEXT PRIMARY KEY, x_name TEXT)",
      ];
      for (const statement of ddl) await db.prepare(statement).run();

      const T0 = 1_700_000_000;
      const actorId = "actor-雪";
      const activeXId = "X-雪";
      const snapshot = "\uFEFF{\"discord_name\":\"履歴😀\"}";
      await db.prepare('INSERT INTO "user" (id,name,active_x_user_id) VALUES (?,?,?)')
        .bind(actorId, "運営者😀", activeXId).run();
      await db.prepare("INSERT INTO x_users (id,x_name) VALUES (?,?)")
        .bind("x-雪", "X表示😀").run();

      const insertAudit = db.prepare(
        "INSERT INTO audit_logs (" +
        "id,table_name,target_id,operation,actor_user_id,actor_x_user_id," +
        "retention_class,restore_strategy,restore_status,payload_size_bytes,expires_at,created_at," +
        "before_json,after_json,inverse_patch_json,changed_keys_json,actor_snapshot_json," +
        "reason,context,restore_unavailable_reason_code,restore_unavailable_message" +
        ") VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      );
      const addAudit = async (id, createdAt, before, after, actorSnapshot, reason) => {
        await insertAudit.bind(
          id, "videos", "target-雪", "UPDATE", actorId, null,
          "normal", "none", "not_restorable", 64, null, createdAt,
          before, after, null, '["legacy-wrong"]', actorSnapshot,
          reason, "背景😀", null, null,
        ).run();
      };
      await addAudit("audit-older-雪-😀", T0 + 1,
        '{"雪":"前"}', '{"雪":"後","emoji":"😀"}', snapshot, "理由😀");
      await addAudit("audit-newest", T0 + 2,
        '{"v":0}', '{"v":1}', null, "latest");

      const {
        buildStagedAuditListComposedSql,
        decodeStagedAuditOperatorTextHex,
        decodeStagedAuditOperatorFields,
        summarizeStagedAuditListDiffHex,
        decodeStagedAuditSnapshotReceipt,
        readStagedAuditList,
        prepareStagedAuditSnapshotPinFromListRow,
        readStagedAuditSnapshotChunk,
        STAGED_AUDIT_SNAPSHOT_CHUNK_SQL,
        decodeStagedAuditSnapshotChunk,
      } = await import("../src/routes/adminRead/audit.ts");

      const sql = buildStagedAuditListComposedSql(" WHERE target_id = ?");
      // Count actual Workerd D1 calls through the staged adapters. Keep the
      // raw provider result for the existing envelope/order assertions,
      // without issuing a second list or chunk query.
      let prepares = 0, binds = 0, reads = 0;
      let lastListResult, lastChunkRow;
      const trackedDb = {
        prepare(statement) {
          prepares++;
          const prepared = db.prepare(statement);
          return {
            bind(...args) {
              binds++;
              const bound = prepared.bind(...args);
              return {
                async all() {
                  reads++;
                  lastListResult = await bound.all();
                  return lastListResult;
                },
                async first() {
                  reads++;
                  lastChunkRow = await bound.first();
                  return lastChunkRow;
                },
              };
            },
          };
        },
      };
      const counters = () => [prepares, binds, reads];
      const oneRead = before => assert.deepEqual(counters(), before.map(value => value + 1));
      const readTarget = async target => {
        const before = counters();
        const result = await readStagedAuditList(trackedDb,
          name => name === "record" ? target : name === "limit" ? "100" : undefined);
        oneRead(before);
        assert.equal(result.limit, 100);
        assert.equal(result.receipt.status, "available");
        assert.equal(lastListResult.success, true);
        return result.receipt;
      };
      const preparePin = (row, now = T0) => {
        const before = counters();
        const pin = prepareStagedAuditSnapshotPinFromListRow(row, now);
        assert.deepEqual(counters(), before, "pin preparation never calls D1");
        return pin;
      };
      const readChunk = async (pin, offset) => {
        const before = counters();
        const result = await readStagedAuditSnapshotChunk(trackedDb, pin, offset, T0);
        oneRead(before);
        return result;
      };
      const decodedList = await readTarget("target-雪");
      const result = lastListResult;
      assert.equal(result.success, true);
      assert.ok(Array.isArray(result.results));
      const rows = result.results;
      assert.deepEqual(rows.map(row => row.kind), [0, 1, 1, 2],
        "Workerd D1 preserves header, newest-first audit, then operator row ordering");
      const header = rows[0];
      assert.equal(header.selected_count, 2);
      assert.equal(header.metadata_truncated, 0);
      assert.ok(header.transfer_weight_total <= 48 * 1024);
      assert.ok(header.metadata_transfer_weight_total <= 16 * 1024);
      assert.ok(header.diff_weight_total <= 16 * 1024);
      assert.ok(header.operator_transfer_weight_total <= 16 * 1024);
      assert.ok(Buffer.byteLength(JSON.stringify(rows), "utf8") <= header.transfer_weight_total,
        "the actual Workerd D1 result objects fit the combined conservative receipt reservation");

      const auditRows = rows.filter(row => row.kind === 1);
      const decodedIds = auditRows.map(row => decodeStagedAuditOperatorTextHex(row.id_hex));
      assert.deepEqual(decodedIds, ["audit-newest", "audit-older-雪-😀"]);
      assert.equal(decodeStagedAuditOperatorTextHex(auditRows[1].actor_user_id_hex), actorId,
        "ASCII-hex identity survives Workerd D1 and strict UTF-8 decoding");
      assert.deepEqual(summarizeStagedAuditListDiffHex(auditRows[0]),
        { status: "known", count: 1, keys: ["v"] });
      const unicodeSummary = summarizeStagedAuditListDiffHex(auditRows[1]);
      assert.equal(unicodeSummary.status, "known");
      assert.equal(unicodeSummary.count, 2);
      assert.ok(unicodeSummary.keys.includes("雪"));
      assert.ok(unicodeSummary.keys.includes("emoji"));

      const receipt = decodeStagedAuditSnapshotReceipt(auditRows[1]);
      assert.deepEqual(receipt, {
        status: "deferred",
        storage: "text",
        byteLength: Buffer.byteLength(snapshot, "utf8"),
      });
      const decodedRow = decodedList.rows.find(row => row.id === decodedIds[1]);
      assert.ok(decodedRow);
      const pin = preparePin(decodedRow);
      assert.deepEqual(pin, {
        id: decodedIds[1], createdAt: T0 + 1, actorUserId: actorId,
        expiresAt: null, storage: "text", byteLength: receipt.byteLength,
      });
      assert.equal(preparePin(decodedList.rows.find(row => row.id === "audit-newest")), null,
        "genuine SQL NULL needs no chunk pin");
      assert.equal(preparePin({ ...decodedRow, id: "audit-newest" }), null,
        "substituting the decoded ID cannot redirect a chunk read");
      const chunk = await readChunk(pin, 0);
      assert.ok(lastChunkRow, "the pinned historical snapshot is addressable through the Workerd D1 binding");
      assert.equal(chunk.status, "chunk");
      assert.equal(chunk.chunkHex.toUpperCase(), Buffer.from(snapshot, "utf8").toString("hex").toUpperCase());
      assert.equal(Buffer.from(chunk.chunkHex, "hex").toString("utf8"), snapshot,
        "the raw UTF-8 BOM and multibyte actor snapshot bytes round-trip without provider TEXT decoding");

      // Re-read through the same local Workerd D1 binding with storage classes
      // and byte patterns that a provider TEXT decoder must not normalize.
      const readPinnedSnapshotBytes = async (pin) => {
        const chunks = [];
        let offset = 0;
        let previousRow = null;
        while (true) {
          const decoded = await readChunk(pin, offset);
          const row = lastChunkRow;
          assert.ok(row, "each Workerd chunk reselects the pinned audit row");
          assert.equal(row.chunk_offset, offset);
          if (previousRow) {
            assert.deepEqual(decodeStagedAuditSnapshotChunk(previousRow, offset, pin, T0), { status: "unavailable" });
          }
          previousRow = row;
          assert.equal(decoded.status, "chunk");
          chunks.push(Buffer.from(decoded.chunkHex, "hex"));
          if (decoded.nextOffset === null) break;
          offset = decoded.nextOffset;
        }
        return { bytes: Buffer.concat(chunks), chunkCount: chunks.length };
      };

      // Exercise exact list-to-chunk identity recovery using the real local
      // Workerd D1 binding. BOM in payload alone does not cover identity BOM.
      for (const [id, actor, target] of [
        ["\uFEFFaudit-leading-bom", "\uFEFFactor-leading-bom", "target-id-bom"],
        ["\uFEFF", "actor-id-bom-only", "target-id-bom-only"],
        ["audit-actor-bom-only", "\uFEFF", "target-actor-bom-only"],
        ["audit-mid\uFEFF雪", "actor-mid\uFEFF😀", "target-id-mid-bom"],
      ]) {
        await db.prepare('INSERT INTO "user" (id,name,active_x_user_id) VALUES (?,?,?)')
          .bind(actor, "Historical identity control", null).run();
        const payload = "x".repeat(2047) + "雪" + "\u0000\uFEFF😀";
        await insertAudit.bind(
          id, "videos", target, "UPDATE", actor, null,
          "normal", "none", "not_restorable", Buffer.byteLength(payload, "utf8"), null, T0 + 3,
          null, null, null, null, payload, "identity reason", null, null, null,
        ).run();
        const list = await readTarget(target);
        const identityPin = preparePin(list.rows[0]);
        assert.deepEqual(identityPin, { id, createdAt: T0 + 3, actorUserId: actor,
          expiresAt: null, storage: "text", byteLength: Buffer.byteLength(payload, "utf8") });
        const recovered = await readPinnedSnapshotBytes(identityPin);
        assert.equal(recovered.chunkCount, 2);
        assert.deepEqual(recovered.bytes, Buffer.from(payload, "utf8"));
        assert.equal(lastChunkRow.audit_id_hex, Buffer.from(id, "utf8").toString("hex").toUpperCase());
        assert.equal(lastChunkRow.actor_user_id_hex, Buffer.from(actor, "utf8").toString("hex").toUpperCase());
        assert.equal(Object.hasOwn(lastChunkRow, "audit_id"), false);
        assert.equal(Object.hasOwn(lastChunkRow, "actor_user_id"), false);
      }

      const blobBytes = new Uint8Array(4098);
      blobBytes.set([0x00, 0xef, 0xbb, 0xbf, 0x80, 0xff, 0xef, 0xbf, 0xbd], 0);
      for (let i = 9; i < blobBytes.length; i += 1) {
        blobBytes[i] = (i * 73 + 19) & 0xff;
      }
      await insertAudit.bind(
        "audit-blob-snapshot", "videos", "target-blob", "UPDATE", actorId, null,
        "normal", "none", "not_restorable", blobBytes.byteLength, null, T0 + 3,
        null, null, null, null, blobBytes, "blob reason", "blob context", null, null,
      ).run();
      const blobDecodedList = await readTarget("target-blob");
      const blobList = lastListResult;
      const blobAuditRow = blobList.results.find(row => row.kind === 1);
      assert.ok(blobAuditRow, "the BLOB snapshot row remains addressable in the Workerd list");
      const blobReceipt = decodeStagedAuditSnapshotReceipt(blobAuditRow);
      assert.deepEqual(blobReceipt, {
        status: "deferred", storage: "blob", byteLength: blobBytes.byteLength,
      });
      const blobPin = preparePin(blobDecodedList.rows[0]);
      assert.deepEqual(blobPin, {
        id: "audit-blob-snapshot", createdAt: T0 + 3, actorUserId: actorId,
        expiresAt: null, storage: "blob", byteLength: blobReceipt.byteLength,
      });
      const blobRecovered = await readPinnedSnapshotBytes(blobPin);
      assert.equal(blobRecovered.chunkCount, 3,
        "a 4,098-byte BLOB exercises two full equal-length chunks and a tail");
      assert.deepEqual(blobRecovered.bytes, Buffer.from(blobBytes),
        "Workerd D1 preserves BLOB NUL, BOM, malformed UTF-8 and genuine U+FFFD bytes exactly");

      const nulTextSnapshot = "prefix" + String.fromCharCode(0) + "middle" + String.fromCharCode(0xfeff) + "suffix😀";
      assert.ok(nulTextSnapshot.includes(String.fromCharCode(0)), "the TEXT fixture contains an actual embedded NUL code point");
      assert.ok(nulTextSnapshot.includes(String.fromCharCode(0xfeff)), "the TEXT fixture contains an actual BOM code point");
      await insertAudit.bind(
        "audit-text-nul-snapshot", "videos", "target-text-nul", "UPDATE", actorId, null,
        "normal", "none", "not_restorable", Buffer.byteLength(nulTextSnapshot, "utf8"),
        null, T0 + 4, null, null, null, null, nulTextSnapshot, "text reason", "text context", null, null,
      ).run();
      const nulTextDecodedList = await readTarget("target-text-nul");
      const nulTextList = lastListResult;
      const nulTextAuditRow = nulTextList.results.find(row => row.kind === 1);
      assert.ok(nulTextAuditRow, "the embedded-NUL TEXT snapshot remains addressable");
      const nulTextReceipt = decodeStagedAuditSnapshotReceipt(nulTextAuditRow);
      assert.deepEqual(nulTextReceipt, {
        status: "deferred",
        storage: "text",
        byteLength: Buffer.byteLength(nulTextSnapshot, "utf8"),
      });
      const nulTextPin = preparePin(nulTextDecodedList.rows[0]);
      assert.deepEqual(nulTextPin, {
        id: "audit-text-nul-snapshot", createdAt: T0 + 4, actorUserId: actorId,
        expiresAt: null, storage: "text", byteLength: nulTextReceipt.byteLength,
      });
      const nulTextRecovered = await readPinnedSnapshotBytes(nulTextPin);
      assert.equal(nulTextRecovered.chunkCount, 1);
      assert.deepEqual(nulTextRecovered.bytes, Buffer.from(nulTextSnapshot, "utf8"),
        "Workerd D1 preserves embedded-NUL TEXT and its BOM as exact bytes");

      // A deleted/reinserted row with the same ID, actor, storage class and
      // byte length must not satisfy an older pin when created_at changes.
      const replacedSnapshot = "first";
      const replacedPin = {
        id: "audit-replaced-snapshot",
        createdAt: T0 + 5,
        actorUserId: actorId,
        expiresAt: null,
        storage: "text",
        byteLength: Buffer.byteLength(replacedSnapshot, "utf8"),
      };
      await insertAudit.bind(
        replacedPin.id, "videos", "target-replaced", "UPDATE", actorId, null,
        "normal", "none", "not_restorable", 64, null, replacedPin.createdAt,
        null, null, null, null, replacedSnapshot, "first reason", "first context", null, null,
      ).run();
      const firstPinnedRow = await db.prepare(STAGED_AUDIT_SNAPSHOT_CHUNK_SQL).bind(
        0, replacedPin.id, replacedPin.createdAt, replacedPin.actorUserId,
        replacedPin.expiresAt, T0, replacedPin.storage, replacedPin.byteLength,
      ).first();
      assert.ok(firstPinnedRow);
      assert.equal(decodeStagedAuditSnapshotChunk(firstPinnedRow, 0, replacedPin, T0).status, "chunk");

      await db.prepare("DELETE FROM audit_logs WHERE id = ?").bind(replacedPin.id).run();
      const replacementSnapshot = "other";
      assert.equal(Buffer.byteLength(replacementSnapshot, "utf8"), replacedPin.byteLength,
        "the replacement deliberately has the same raw byte length");
      await insertAudit.bind(
        replacedPin.id, "videos", "target-replaced", "UPDATE", actorId, null,
        "normal", "none", "not_restorable", 64, null, T0 + 6,
        null, null, null, null, replacementSnapshot, "replacement reason", "replacement context", null, null,
      ).run();
      const stalePinnedRow = await db.prepare(STAGED_AUDIT_SNAPSHOT_CHUNK_SQL).bind(
        0, replacedPin.id, replacedPin.createdAt, replacedPin.actorUserId,
        replacedPin.expiresAt, T0, replacedPin.storage, replacedPin.byteLength,
      ).first();
      assert.equal(stalePinnedRow, null,
        "the prior pin cannot read a same-ID/same-length replacement with a different created_at");
      assert.deepEqual(
        decodeStagedAuditSnapshotChunk(stalePinnedRow, 0, replacedPin, T0),
        { status: "unavailable" },
      );
      const replacementPin = { ...replacedPin, createdAt: T0 + 6 };
      const replacementRow = await db.prepare(STAGED_AUDIT_SNAPSHOT_CHUNK_SQL).bind(
        0, replacementPin.id, replacementPin.createdAt, replacementPin.actorUserId,
        replacementPin.expiresAt, T0, replacementPin.storage, replacementPin.byteLength,
      ).first();
      const replacementChunk = decodeStagedAuditSnapshotChunk(replacementRow, 0, replacementPin, T0);
      assert.equal(replacementChunk.status, "chunk");
      assert.deepEqual(Buffer.from(replacementChunk.chunkHex, "hex"), Buffer.from(replacementSnapshot, "utf8"));

      // Expiry is inclusive at expires_at and rejects the first later second.
      const expirySnapshot = "expiry";
      const expiresAt = T0 + 20;
      const expiryPin = {
        id: "audit-expiring-snapshot",
        createdAt: T0 + 19,
        actorUserId: actorId,
        expiresAt,
        storage: "text",
        byteLength: Buffer.byteLength(expirySnapshot, "utf8"),
      };
      await insertAudit.bind(
        expiryPin.id, "videos", "target-expiring", "UPDATE", actorId, null,
        "normal", "none", "not_restorable", 64, expiresAt, expiryPin.createdAt,
        null, null, null, null, expirySnapshot, "expiry reason", "expiry context", null, null,
      ).run();
      const expiryList = await readTarget("target-expiring");
      assert.deepEqual(preparePin(expiryList.rows[0], expiresAt), expiryPin);
      assert.equal(preparePin(expiryList.rows[0], expiresAt + 1), null);
      const beforeExpired = counters();
      assert.deepEqual(await readStagedAuditSnapshotChunk(trackedDb, expiryPin, 0, expiresAt + 1),
        { status: "unavailable" });
      assert.deepEqual(counters(), beforeExpired, "expired input is rejected before D1");
      const atExpiryRow = await db.prepare(STAGED_AUDIT_SNAPSHOT_CHUNK_SQL).bind(
        0, expiryPin.id, expiryPin.createdAt, expiryPin.actorUserId,
        expiryPin.expiresAt, expiresAt, expiryPin.storage, expiryPin.byteLength,
      ).first();
      assert.ok(atExpiryRow, "the pinned row remains readable at the inclusive expiry second");
      assert.equal(decodeStagedAuditSnapshotChunk(atExpiryRow, 0, expiryPin, expiresAt).status, "chunk");
      const afterExpiryRow = await db.prepare(STAGED_AUDIT_SNAPSHOT_CHUNK_SQL).bind(
        0, expiryPin.id, expiryPin.createdAt, expiryPin.actorUserId,
        expiryPin.expiresAt, expiresAt + 1, expiryPin.storage, expiryPin.byteLength,
      ).first();
      assert.equal(afterExpiryRow, null, "the next second after expiry is rejected by the D1 query");
      assert.deepEqual(
        decodeStagedAuditSnapshotChunk(afterExpiryRow, 0, expiryPin, expiresAt + 1),
        { status: "unavailable" },
      );

      const operatorRows = rows.filter(row => row.kind === 2);
      assert.equal(operatorRows.length, 1);
      assert.deepEqual(decodeStagedAuditOperatorFields({
        state: operatorRows[0].operator_state,
        name_hex: operatorRows[0].operator_name_hex,
        active_x_user_id_hex: operatorRows[0].operator_active_x_user_id_hex,
        x_name_hex: operatorRows[0].operator_x_name_hex,
      }), {
        state: "known",
        name: "運営者😀",
        active_x_user_id: activeXId,
        x_name: "X表示😀",
      });

      const response = {
        limit: 100,
        truncated: Boolean(header.metadata_truncated),
        rows: auditRows.map(row => ({
          id: decodeStagedAuditOperatorTextHex(row.id_hex),
          table_name: row.table_name,
          target_id: row.target_id,
          operation: row.operation,
          actor_user_id: decodeStagedAuditOperatorTextHex(row.actor_user_id_hex),
          actorSnapshotReceipt: decodeStagedAuditSnapshotReceipt(row),
          reason: row.reason,
          context: row.context,
          retention_class: row.retention_class,
          restore_strategy: row.restore_strategy,
          restore_status: row.restore_status,
          restore_unavailable_reason_code: row.restore_unavailable_reason_code,
          restore_unavailable_message: row.restore_unavailable_message,
          payload_size_bytes: row.payload_size_bytes,
          expires_at: row.expires_at,
          created_at: row.created_at,
          payload: { before: row.before_len, after: row.after_len, inverse: row.inverse_len },
          diffSummary: summarizeStagedAuditListDiffHex(row),
        })),
        operators: operatorRows.map(row => {
          const decoded = decodeStagedAuditOperatorFields({
            state: row.operator_state,
            name_hex: row.operator_name_hex,
            active_x_user_id_hex: row.operator_active_x_user_id_hex,
            x_name_hex: row.operator_x_name_hex,
          });
          return {
            id: decodeStagedAuditOperatorTextHex(row.operator_id_hex),
            name: decoded.name,
            active_x_user_id: decoded.active_x_user_id,
            x_name: decoded.x_name,
          };
        }),
      };
      assert.ok(Buffer.byteLength(JSON.stringify(response), "utf8") < 64 * 1024,
        "the reconstructed Workerd D1 list envelope stays below the 64 KiB HTTP ceiling");

      // Exercise the same combined 48 KiB admission under Workerd D1 with a
      // full 100-row selected prefix, not only the two-row happy-path fixture.
      for (let i = 0; i < 100; i += 1) {
        await addAudit(
          "audit-stress-" + String(i).padStart(3, "0"),
          T0 + 100 + i,
          '{"v":0}',
          '{"v":1}',
          null,
          "監査😀".repeat(60),
        );
      }
      const stress = await db.prepare(sql).bind("target-雪", 100).all();
      assert.equal(stress.success, true);
      const stressRows = stress.results;
      const stressHeader = stressRows[0];
      assert.equal(stressHeader.kind, 0);
      assert.equal(stressHeader.selected_count, 100);
      assert.equal(stressHeader.metadata_truncated, 1,
        "the full selected prefix is explicitly marked when metadata reaches its cumulative budget");
      assert.ok(stressHeader.metadata_transfer_weight_total <= 16 * 1024);
      assert.ok(stressHeader.diff_weight_total <= 16 * 1024);
      assert.ok(stressHeader.operator_transfer_weight_total <= 16 * 1024);
      assert.ok(stressHeader.transfer_weight_total <= 48 * 1024);
      assert.ok(Buffer.byteLength(JSON.stringify(stressRows), "utf8") <= stressHeader.transfer_weight_total,
        "the actual 100-row Workerd D1 result stays within the conservative combined reservation");
      const stressAuditRows = stressRows.filter(row => row.kind === 1);
      assert.ok(stressAuditRows.length > 0);
      assert.ok(stressAuditRows.length < 100,
        "metadata admission returns a bounded prefix rather than transferring all selected rows");
      assert.equal(
        decodeStagedAuditOperatorTextHex(stressAuditRows[0].id_hex),
        "audit-stress-099",
        "the bounded Workerd prefix remains newest-first",
      );
      const stressOperatorRows = stressRows.filter(row => row.kind === 2);
      assert.equal(stressOperatorRows.length, 1);
      const stressResponse = {
        limit: 100,
        truncated: Boolean(stressHeader.metadata_truncated),
        rows: stressAuditRows.map(row => ({
          id: decodeStagedAuditOperatorTextHex(row.id_hex),
          actor_user_id: decodeStagedAuditOperatorTextHex(row.actor_user_id_hex),
          actorSnapshotReceipt: decodeStagedAuditSnapshotReceipt(row),
          reason: row.reason,
          context: row.context,
          diffSummary: summarizeStagedAuditListDiffHex(row),
        })),
        operators: stressOperatorRows.map(row => {
          const decoded = decodeStagedAuditOperatorFields({
            state: row.operator_state,
            name_hex: row.operator_name_hex,
            active_x_user_id_hex: row.operator_active_x_user_id_hex,
            x_name_hex: row.operator_x_name_hex,
          });
          return {
            id: decodeStagedAuditOperatorTextHex(row.operator_id_hex),
            name: decoded.name,
            active_x_user_id: decoded.active_x_user_id,
            x_name: decoded.x_name,
          };
        }),
      };
      assert.ok(Buffer.byteLength(JSON.stringify(stressResponse), "utf8") < 64 * 1024,
        "the reconstructed 100-row Workerd D1 DTO envelope remains below 64 KiB");

      const oversizedId = "x".repeat(5000);
      await insertAudit.bind(
        oversizedId, "videos", "oversized-target", "UPDATE", actorId, null,
        "normal", "none", "not_restorable", 1, null, T0 + 3,
        null, null, null, null, null, null, null, null, null,
      ).run();
      const oversized = await db.prepare(sql).bind("oversized-target", 100).all();
      assert.equal(oversized.results[0].selected_count, 1);
      assert.equal(oversized.results[0].first_identity_unavailable, 1);
      assert.equal(oversized.results[0].metadata_truncated, 1);
      assert.equal(oversized.results.filter(row => row.kind === 1).length, 0,
        "an oversized first identity is reported by the explicit header, not an authoritative empty success");
      assert.ok(Buffer.byteLength(JSON.stringify(oversized.results), "utf8") <=
        oversized.results[0].transfer_weight_total);
    } finally {
      if (platform) await platform.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });


  test("MIG-0626 staged audit identities reject empty TEXT before deferred snapshot recovery", async () => {
    const {
      buildStagedAuditListComposedSql,
      decodeStagedAuditMetadataIds,
    } = await import("../src/routes/adminRead/audit.ts");
    const db = createSqlite();
    try {
      const add = (id, target, actor, createdAt) => insert(db, "audit_logs", {
        id,
        table_name: "videos",
        target_id: target,
        operation: "UPDATE",
        actor_user_id: actor,
        actor_x_user_id: null,
        actor_snapshot_json: "{}",
        changed_keys_json: null,
        reason: null,
        context: null,
        retention_class: "normal",
        restore_strategy: "none",
        restore_status: "not_restorable",
        restore_unavailable_reason_code: null,
        restore_unavailable_message: null,
        payload_size_bytes: 0,
        expires_at: null,
        created_at: createdAt,
      });
      add("", "empty-audit-id", "actor-valid", T0 + 1);
      add("audit-valid", "empty-actor-id", "", T0 + 2);

      const sql = buildStagedAuditListComposedSql(" WHERE target_id = ?");
      for (const target of ["empty-audit-id", "empty-actor-id"]) {
        const rows = db.prepare(sql).all(target, 100);
        assert.equal(rows[0].kind, 0, target);
        assert.equal(rows[0].selected_count, 1, target);
        assert.equal(rows[0].first_identity_unavailable, 1, target);
        assert.equal(rows[0].metadata_truncated, 1, target);
        assert.equal(rows.filter(row => row.kind === 1).length, 0,
          target + " must not advertise an unaddressable audit row");
        assert.equal(rows.filter(row => row.kind === 2).length, 0,
          target + " must not create an operator profile from an unaddressable identity");
      }

      const auditHex = Buffer.from("audit-valid").toString("hex");
      const actorHex = Buffer.from("actor-valid").toString("hex");
      assert.equal(decodeStagedAuditMetadataIds({
        kind: 1, id_hex: "", actor_user_id_hex: actorHex,
      }), null, "empty audit IDs are not valid recovery identities");
      assert.equal(decodeStagedAuditMetadataIds({
        kind: 1, id_hex: auditHex, actor_user_id_hex: "",
      }), null, "empty actor IDs are not valid recovery identities");
      assert.deepEqual(decodeStagedAuditMetadataIds({
        kind: 1, id_hex: auditHex, actor_user_id_hex: actorHex,
      }), { id: "audit-valid", actor_user_id: "actor-valid" });
      assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
    } finally {
      db.close();
    }
  });

}
