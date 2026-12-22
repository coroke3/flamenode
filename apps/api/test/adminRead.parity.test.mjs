import assert from "node:assert/strict";
import { test } from "node:test";
import { cookie, createD1, createSqlite, runUnderRootTsx } from "./support/personalHarness.mjs";
import { seed } from "./support/adminReadSeed.mjs";

// MIG-0625 parity: the same seed is read by CURRENT's admin loaders (the real src/** functions plus the drizzle
// queries copied verbatim from app/(admin)/admin/**/page.tsx, which are not importable) and by /api/admin-read/*.
if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: "data:text/javascript,export%20{}", shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const { and, desc, eq, inArray, isNotNull, isNull, like, or, sql, asc } = await import("drizzle-orm");
  const S = await import("../../../src/lib/db/schema.ts");
  const { app } = await import("../src/app.ts");
  const { clampPaging, escapeLike } = await import("../../../src/lib/utils/sql.ts");
  const { normalizeXId } = await import("../../../src/lib/utils/xid.ts");
  const { loadAdminXUserEnrichment } = await import("../../../src/lib/admin/adminXUserEnrichment.ts");
  const { getLatestPublishedMajorTerms, termsReacceptRequiredValue } = await import("../../../src/lib/terms/reaccept.ts");
  const { getLinkedXUsersForAuthUser } = await import("../../../src/lib/auth/xIdentity.ts");
  const { enrichXLinkPendingRows } = await import("../../../src/lib/admin/enrichXLinkPendingRows.ts");
  const { resolveManageXIconUrl } = await import("../../../src/lib/media/manageXIcon.ts");
  const { parseAuditDiff } = await import("../../../src/lib/audit/diff.ts");
  const { fetchVideoReviewSummaries } = await import("../../../src/lib/admin/videoReviewMeta.ts");
  const { acceptingEntriesWhere } = await import("../../../src/lib/utils/eventStatus.ts");
  const { videoReviewQueueOrder } = await import("../../../src/lib/admin/videoReviewQueueOrder.ts");
  const { normalizeVideoVisibilityFilter, videoVisibilityStatusesForFilter } = await import(
    "../../../src/lib/admin/videoVisibilityLabels.ts"
  );

  const sqlite = createSqlite();
  seed(sqlite);
  const refDb = drizzle(async (text, params, method) => {
    const statement = sqlite.prepare(text);
    if (method === "run") {
      statement.run(...params);
      return { rows: [] };
    }
    const rows = statement.all(...params).map((row) => Object.values(row));
    return { rows: method === "get" ? rows[0] : rows };
  });

  const SECRET = "test-secret-mig-0625";
  const canon = (value) => JSON.parse(JSON.stringify(value ?? null));

  const parseBody = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };

  async function call(path, token, options = {}) {
    const d1 = options.d1 ?? createD1(sqlite);
    const response = await app.request(path, { method: options.method ?? "GET", headers: token ? cookie(token) : {} }, { DB: d1, AUTH_SECRET: options.secret === undefined ? SECRET : options.secret });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? parseBody(text) : null, stats: d1.stats };
  }
  const get = async (path, token = "root", options = {}) => {
    const r = await call(path, `tok-${token}`, options);
    assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.body)}`);
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    assert.equal(r.stats.writes, 0, `${path}: GET must not write`);
    assert.ok(r.stats.maxBinds <= 100, `${path}: ${r.stats.maxBinds} binds`);
    assert.ok(r.stats.statements <= 3, `${path}: ${r.stats.statements} D1 statements (S2 allows 3 incl. session)`);
    assert.equal(r.stats.batches, 0);
    return r;
  };

  // ---------- CURRENT reference loaders (queries copied from the pages) ----------
  async function refModeration({ type, status, overdue }) {
    const CASE_TYPES = ["x_reapply", "void", "duplicate", "rights", "operator"];
    const CASE_STATUSES = ["open", "resolved", "rejected", "expired", "cancelled"];
    const typeFilter = CASE_TYPES.includes(type) ? type : "all";
    const statusFilter = CASE_STATUSES.includes(status) ? status : "open";
    const now = Math.floor(Date.now() / 1000);
    const conds = [];
    if (typeFilter !== "all") conds.push(eq(S.videoModerationCases.case_type, typeFilter));
    if (statusFilter !== "all") conds.push(eq(S.videoModerationCases.status, statusFilter));
    if (overdue === "1") conds.push(sql`${S.videoModerationCases.due_at} < ${now}`);
    const where = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : and(...conds);
    const query = refDb
      .select({
        id: S.videoModerationCases.id, video_id: S.videoModerationCases.video_id, case_type: S.videoModerationCases.case_type,
        status: S.videoModerationCases.status, public_reason: S.videoModerationCases.public_reason,
        private_note: S.videoModerationCases.private_note, due_at: S.videoModerationCases.due_at,
        locked_until: S.videoModerationCases.locked_until, attempt_count: S.videoModerationCases.attempt_count,
        related_x_user_id: S.videoModerationCases.related_x_user_id, created_by_user_id: S.videoModerationCases.created_by_user_id,
        resolved_by_user_id: S.videoModerationCases.resolved_by_user_id, created_at: S.videoModerationCases.created_at,
        resolved_at: S.videoModerationCases.resolved_at, video_title: S.videos.title, video_status: S.videos.visibility_status,
        related_x_name: S.xUsers.x_name,
      })
      .from(S.videoModerationCases)
      .leftJoin(S.videos, eq(S.videos.id, S.videoModerationCases.video_id))
      .leftJoin(S.xUsers, eq(S.xUsers.id, S.videoModerationCases.related_x_user_id));
    return (where ? query.where(where) : query).orderBy(desc(S.videoModerationCases.created_at)).limit(100);
  }

  async function refEvents({ sort: sortRaw, filter: filterRaw, q: qRaw }, now) {
    const sort = sortRaw === "oldest" || sortRaw === "upcoming" ? sortRaw : "newest";
    const filter = ["public", "private", "accepting"].includes(filterRaw) ? filterRaw : "all";
    const q = (qRaw ?? "").trim();
    const term = `%${q}%`;
    const conds = [
      filter === "public" || filter === "private" ? eq(S.events.visibility_status, filter) : undefined,
      q ? or(like(S.events.title, term), like(S.events.id, term)) : undefined,
      filter === "accepting" ? acceptingEntriesWhere(now) : undefined,
    ].filter((c) => c !== undefined);
    const where = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : and(...conds);
    const order = sort === "oldest" || sort === "upcoming" ? asc(S.events.start_time) : desc(S.events.start_time);
    const base = refDb.select().from(S.events);
    const rows = where ? await base.where(where).orderBy(order).limit(60) : await base.orderBy(order).limit(60);
    return rows.map((r) => ({
      id: r.id, title: r.title, visibility_status: r.visibility_status, start_time: r.start_time, end_time: r.end_time,
      entry_start_time: r.entry_start_time, entry_end_time: r.entry_end_time,
    }));
  }

  async function refVideos({ q: qRaw, status: statusRaw, event: eventRaw, page: pageRaw }) {
    const q = qRaw ?? "";
    const status = normalizeVideoVisibilityFilter(statusRaw);
    const event = eventRaw ?? "";
    const { pageSize, offset } = clampPaging({ page: pageRaw || "1", pageSize: 50, defaultPageSize: 50, maxPageSize: 50 });
    const term = `%${escapeLike(q)}%`;
    const queryFilter = q
      ? or(like(S.videos.title, term), like(S.videos.creator_display_name, term), like(S.videos.creator_x_user_id, term), like(S.xUsers.x_name, term), like(S.xUsers.id, term))
      : undefined;
    const statusValues = videoVisibilityStatusesForFilter(status);
    const statusFilter = statusValues && statusValues.length > 1 ? inArray(S.videos.visibility_status, statusValues) : statusValues?.[0] ? eq(S.videos.visibility_status, statusValues[0]) : undefined;
    const eventFilter = event ? eq(S.videoEvents.event_id, event) : undefined;
    const conds = [queryFilter, statusFilter, eventFilter].filter((c) => c !== undefined);
    const where = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : and(...conds);
    const base = refDb
      .select({ id: S.videos.id, title: S.videos.title, source_type: S.videos.source_type, youtube_video_id: S.videos.youtube_video_id, display_name: S.videos.creator_display_name, status: S.videos.visibility_status, created_at: S.videos.created_at })
      .from(S.videos);
    const withCreator = q ? base.leftJoin(S.xUsers, eq(S.xUsers.id, S.videos.creator_x_user_id)) : base;
    const withEvent = event ? withCreator.innerJoin(S.videoEvents, eq(S.videoEvents.video_id, S.videos.id)) : withCreator;
    const rows = await withEvent.where(where).orderBy(...videoReviewQueueOrder).limit(pageSize).offset(offset);
    const countBase = refDb.select({ c: sql`COUNT(*)` }).from(S.videos);
    const countCreator = q ? countBase.leftJoin(S.xUsers, eq(S.xUsers.id, S.videos.creator_x_user_id)) : countBase;
    const countEvent = event ? countCreator.innerJoin(S.videoEvents, eq(S.videoEvents.video_id, S.videos.id)) : countCreator;
    const total = Number((await countEvent.where(where).limit(1))[0]?.c ?? 0);
    const events = await refDb.select({ id: S.events.id, title: S.events.title }).from(S.events).where(eq(S.events.visibility_status, "public")).orderBy(desc(S.events.start_time)).limit(100);
    return { status, page: Math.floor(offset / pageSize) + 1, pageSize, total, rows, events };
  }

  async function refUsers({ q: qRaw, status: statusRaw, view: viewRaw, page: pageRaw }) {
    const q = qRaw ?? "";
    const status = statusRaw ?? "";
    const view = viewRaw ?? "discord";
    const activeView = view === "xid" || view === "permissions" ? view : "discord";
    const { pageSize, offset } = clampPaging({ page: pageRaw || "1", pageSize: 50, defaultPageSize: 50, maxPageSize: 50 });
    let userRows = [];
    let xRows = [];
    let totalUsers = 0;
    let totalXUsers = 0;
    let permissionSettings = { default_editable_fields: null, upcoming_editable_fields: null };
    const rawQuery = q.trim();
    const escapedRaw = escapeLike(rawQuery);
    const lowerTerm = `%${escapedRaw.toLowerCase()}%`;
    const normalizedXQuery = normalizeXId(rawQuery);
    const escapedX = escapeLike(normalizedXQuery || rawQuery);
    const xTerm = `%${escapedX.toLowerCase()}%`;
    if (activeView === "permissions") {
      const rows = await refDb.select({ default_editable_fields: S.systemSettings.default_editable_fields, upcoming_editable_fields: S.systemSettings.upcoming_editable_fields }).from(S.systemSettings).where(eq(S.systemSettings.id, "default")).limit(1);
      if (rows[0]) permissionSettings = rows[0];
    } else if (activeView === "xid") {
      const xFilter = q
        ? or(
            like(sql`lower(${S.xUsers.id})`, xTerm),
            like(sql`lower(${S.xUsers.x_name})`, lowerTerm),
            sql`EXISTS (
              SELECT 1 FROM ${S.xUserAccountLinks} link
              INNER JOIN ${S.users} auth_user ON auth_user.id = link.auth_user_id
              WHERE link.x_user_id = ${S.xUsers.id}
                AND (lower(COALESCE(auth_user.name, '')) LIKE ${lowerTerm} OR auth_user.id = ${rawQuery})
            )`,
          )
        : undefined;
      const baseRows = await refDb.select({ id: S.xUsers.id, x_name: S.xUsers.x_name, approval_status: S.xUsers.approval_status }).from(S.xUsers).where(xFilter).orderBy(S.xUsers.id).limit(pageSize).offset(offset);
      totalXUsers = Number((await refDb.select({ c: sql`COUNT(*)` }).from(S.xUsers).where(xFilter).limit(1))[0]?.c ?? 0);
      const enrichment = await loadAdminXUserEnrichment(refDb, baseRows.map((row) => row.id));
      xRows = baseRows.map((row) => ({
        ...row,
        icon_url: null,
        ...(enrichment.get(row.id) ?? { primary_auth_user_id: null, primary_auth_user_name: null, linked_auth_user_count: 0, active_holder_count: 0 }),
      }));
    } else {
      const statusFilter =
        status === "banned" ? eq(S.users.is_banned, 1)
        : status === "admin" ? eq(S.users.role, "admin")
        : status === "moderator" ? eq(S.users.role, "moderator")
        : status === "active" ? eq(S.users.is_banned, 0)
        : status === "can_create_events" ? eq(S.users.can_create_events, 1)
        : status === "tos_not_accepted" ? eq(S.users.is_tos_accepted, 0)
        : status === "no_active_x" ? isNull(S.users.active_x_user_id)
        : undefined;
      const queryFilter = q
        ? or(
            like(sql`lower(${S.users.name})`, lowerTerm),
            like(sql`lower(${S.users.email})`, lowerTerm),
            eq(S.users.id, q),
            sql`EXISTS (
              SELECT 1 FROM ${S.xUserAccountLinks} active_link
              INNER JOIN ${S.xUsers} active_x ON active_x.id = active_link.x_user_id
              WHERE active_link.auth_user_id = ${S.users.id}
                AND active_x.approval_status = 'approved'
                AND lower(active_x.id) = lower(${S.users.active_x_user_id})
                AND (lower(active_x.id) LIKE ${xTerm} OR lower(active_x.x_name) LIKE ${lowerTerm})
            )`,
          )
        : undefined;
      const where = and(isNotNull(S.users.discord_id), queryFilter, statusFilter);
      userRows = await refDb
        .select({ id: S.users.id, name: S.users.name, image: S.users.image, role: S.users.role, is_banned: S.users.is_banned, can_create_events: S.users.can_create_events, active_x_user_id: S.users.active_x_user_id, active_x_name: sql`NULL`, created_at: S.users.created_at })
        .from(S.users).where(where).orderBy(desc(S.users.created_at)).limit(pageSize).offset(offset);
      totalUsers = Number((await refDb.select({ c: sql`COUNT(*)` }).from(S.users).where(where).limit(1))[0]?.c ?? 0);
      const visibleUserIds = userRows.map((u) => u.id);
      const linkedXRows = visibleUserIds.length > 0
        ? await refDb
            .select({ user_id: S.xUserAccountLinks.auth_user_id, x_user_id: S.xUsers.id, x_name: S.xUsers.x_name, approval_status: S.xUsers.approval_status })
            .from(S.xUserAccountLinks)
            .innerJoin(S.xUsers, eq(S.xUsers.id, S.xUserAccountLinks.x_user_id))
            .where(and(inArray(S.xUserAccountLinks.auth_user_id, visibleUserIds), eq(S.xUsers.approval_status, "approved")))
            .orderBy(S.xUsers.id)
        : [];
      const byUser = new Map();
      for (const row of linkedXRows) byUser.set(row.user_id, [...(byUser.get(row.user_id) ?? []), row]);
      userRows = userRows.map((row) => {
        const activeId = normalizeXId(row.active_x_user_id);
        const active = activeId ? (byUser.get(row.id) ?? []).find((link) => normalizeXId(link.x_user_id) === activeId) : undefined;
        const allLinked = (byUser.get(row.id) ?? []).map((link) => link.x_user_id);
        return {
          ...row,
          active_x_name: active?.x_name ?? null,
          linked_x_user_ids: allLinked.slice(0, 10),
          linked_x_user_count: allLinked.length,
        };
      });
    }
    return { view: activeView, page: Math.floor(offset / pageSize) + 1, pageSize, total: activeView === "xid" ? totalXUsers : totalUsers, users: userRows, xUsers: xRows, permissionSettings };
  }

  async function refUserDetail(id) {
    const requiredMajor = await getLatestPublishedMajorTerms(refDb);
    const userResult = (await refDb.select({ row: S.users, reaccept_required: termsReacceptRequiredValue(requiredMajor) }).from(S.users).where(eq(S.users.id, id)).limit(1))[0];
    if (!userResult) return null;
    const user = { ...userResult.row, terms_reaccept_required: userResult.reaccept_required === 1 ? 1 : 0 };
    const xIds = (await getLinkedXUsersForAuthUser(refDb, user.id)).map((row) => ({ id: row.x_user_id, x_name: row.x_name, icon_url: row.icon_url, approval_status: row.approval_status }));
    const recentVideos = await refDb.select({ id: S.videos.id, title: S.videos.title, status: S.videos.visibility_status, created_at: S.videos.created_at }).from(S.videos).where(eq(S.videos.submitted_by_user_id, user.id)).orderBy(desc(S.videos.created_at)).limit(20);
    const audit = (cols) => cols.map((h) => ({ id: h.id, created_at: h.created_at, table_name: h.table_name, operation: h.operation, actor_user_id: h.actor_user_id, target_id: h.target_id }));
    const recentByOperator = audit(await refDb.select().from(S.auditLogs).where(eq(S.auditLogs.actor_user_id, user.id)).orderBy(desc(S.auditLogs.created_at)).limit(15));
    const recentOnUser = audit(await refDb.select().from(S.auditLogs).where(eq(S.auditLogs.target_id, user.id)).orderBy(desc(S.auditLogs.created_at)).limit(15));
    let likeCount = 0;
    let bookmarkCount = 0;
    if (user.active_x_user_id) {
      const rows = await refDb.select({ interaction_type: S.videoInteractions.interaction_type, c: sql`COUNT(*)` }).from(S.videoInteractions).where(eq(S.videoInteractions.x_user_id, user.active_x_user_id)).groupBy(S.videoInteractions.interaction_type);
      for (const r of rows) {
        if (r.interaction_type === "like") likeCount = Number(r.c ?? 0);
        if (r.interaction_type === "bookmark") bookmarkCount = Number(r.c ?? 0);
      }
    }
    const linkRequests = await refDb
      .select({ id: S.xIdentityRequests.id, requested_x_id: S.xIdentityRequests.requested_x_id, link_type: S.xIdentityRequests.request_type, target_x_user_id: S.xIdentityRequests.target_x_user_id, status: S.xIdentityRequests.status, requested_at: S.xIdentityRequests.requested_at })
      .from(S.xIdentityRequests).where(eq(S.xIdentityRequests.requested_by_auth_user_id, user.id)).orderBy(desc(S.xIdentityRequests.requested_at)).limit(10);
    return {
      user: {
        id: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified ? user.emailVerified.getTime() : null, discord_id: user.discord_id, role: user.role,
        can_create_events: user.can_create_events, is_tos_accepted: user.is_tos_accepted, terms_reaccept_required: user.terms_reaccept_required,
        is_banned: user.is_banned, is_notification_enabled: user.is_notification_enabled, active_x_user_id: user.active_x_user_id, created_at: user.created_at,
      },
      xIds,
      xIdsTotal: xIds.length,
      xIdsHasMore: false,
      recentVideos, recentByOperator, recentOnUser, likeCount, bookmarkCount, linkRequests,
    };
  }

  async function refXLink(secret) {
    const LINK_TYPES = ["new_link", "existing_link", "alias"];
    const pendingBase = await refDb
      .select({ id: S.xIdentityRequests.id, requested_x_id: S.xIdentityRequests.requested_x_id, requested_by_auth_user_id: S.xIdentityRequests.requested_by_auth_user_id, discord_name: S.users.name, discord_image: S.users.image, requested_at: S.xIdentityRequests.requested_at, request_type: S.xIdentityRequests.request_type, target_x_user_id: S.xIdentityRequests.target_x_user_id })
      .from(S.xIdentityRequests).leftJoin(S.users, eq(S.users.id, S.xIdentityRequests.requested_by_auth_user_id))
      .where(and(eq(S.xIdentityRequests.status, "pending"), inArray(S.xIdentityRequests.request_type, LINK_TYPES)))
      .orderBy(desc(S.xIdentityRequests.requested_at)).limit(100);
    const recentRejected = await refDb
      .select({ id: S.xIdentityRequests.id, requested_x_id: S.xIdentityRequests.requested_x_id, requested_by_auth_user_id: S.xIdentityRequests.requested_by_auth_user_id, request_type: S.xIdentityRequests.request_type, requested_at: S.xIdentityRequests.requested_at })
      .from(S.xIdentityRequests).where(and(eq(S.xIdentityRequests.status, "rejected"), inArray(S.xIdentityRequests.request_type, LINK_TYPES)))
      .orderBy(desc(S.xIdentityRequests.requested_at)).limit(10);
    const logs = await refDb
      .select({ id: S.auditLogs.id, table_name: S.auditLogs.table_name, operation: S.auditLogs.operation, target_id: S.auditLogs.target_id, before_json: S.auditLogs.before_json, after_json: S.auditLogs.after_json, created_at: S.auditLogs.created_at })
      .from(S.auditLogs).where(and(inArray(S.auditLogs.table_name, ["x_identity_requests", "x_user_account_links", "x_users"]), inArray(S.auditLogs.operation, ["UPDATE", "CREATE", "DELETE"])))
      .orderBy(desc(S.auditLogs.created_at)).limit(30);
    const enriched = await enrichXLinkPendingRows(refDb, pendingBase);
    const pending = await Promise.all(enriched.map(async (row) => ({
      ...row,
      requested_icon_url: await resolveManageXIconUrl({ iconUrl: row.requested_icon_url, approvalStatus: row.requested_approval_status, authSecret: secret }),
      target_icon_url: await resolveManageXIconUrl({ iconUrl: row.target_icon_url, approvalStatus: row.target_approval_status, authSecret: secret }),
    })));
    return {
      pending,
      recentRejected,
      recentAudit: logs.map((l) => ({ id: l.id, table_name: l.table_name, operation: l.operation, target_id: l.target_id, created_at: l.created_at, changedKeys: parseAuditDiff(l.before_json, l.after_json).changedKeys.slice(0, 6) })),
    };
  }

  const bySort = (rows, key) => [...rows].sort((a, b) => String(a[key]).localeCompare(String(b[key])));

  // ---------------- T02: authz ----------------
  const ENDPOINTS = ["/users", "/users/u_alice", "/videos", "/events", "/moderation", "/x-link-requests", "/x-id-merges", "/events/templates", "/events/new", "/event-groups"];

  test("T02 guest / expired / unknown token -> 401, no-store, one D1 statement at most", async () => {
    for (const path of ENDPOINTS) {
      for (const token of [null, "tok-expired", "tok-nope"]) {
        const r = await call(`/api/admin-read${path}`, token);
        assert.equal(r.status, 401, `${path} ${token}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(r.body, { error: "Unauthorized" });
      }
    }
  });

  test("T02 user / moderator roles -> 403 with /dashboard redirect hint; banned admin -> 403; only admin passes", async () => {
    for (const path of ENDPOINTS) {
      for (const token of ["tok-alice", "tok-bob"]) {
        const r = await call(`/api/admin-read${path}`, token);
        assert.equal(r.status, 403, `${path} ${token}`);
        assert.deepEqual(r.body, { error: "Forbidden", redirect: "/dashboard" });
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.equal(r.stats.statements, 1, "role is decided from the session lookup only");
      }
      const banned = await call(`/api/admin-read${path}`, "tok-badmin");
      assert.equal(banned.status, 403);
      assert.deepEqual(banned.body, { error: "Forbidden", message: "User is banned" });
      assert.equal(banned.stats.statements, 1);
      assert.equal((await call(`/api/admin-read${path}`, "tok-carol")).status, 200, "carol is an admin in the seed");
      assert.equal((await call(`/api/admin-read${path}`, "tok-root")).status, 200);
    }
  });

  test("T02 non-GET methods are not routed (no write surface)", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const r = await call("/api/admin-read/users", "tok-root", { method });
      assert.ok(r.status === 404 || r.status === 405, `${method} -> ${r.status}`);
      assert.equal(r.stats.writes, 0);
    }
  });

  test("T04 failure mode: D1 failure -> list pages degrade like CURRENT's try/catch (200 empty); the rest 503 {error:unavailable} without internals", async () => {
    const failing = (match) => {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      d1.prepare = (text) => {
        if (match.test(text)) throw new Error("secret-internal tok-root");
        return prepare(text);
      };
      return d1;
    };
    for (const path of ["/users?view=discord", "/users?view=xid", "/users?view=permissions", "/videos"]) {
      const r = await call(`/api/admin-read${path}`, "tok-root", { d1: failing(/FROM "user" u WHERE|FROM x_users x WHERE|system_settings|FROM videos/) });
      assert.equal(r.status, 200, path);
      assert.equal(r.body.degraded, true, path);
      assert.deepEqual(r.body.users ?? r.body.videos, [], path);
      assert.equal(r.body.paging.total, 0, path);
      assert.doesNotMatch(JSON.stringify(r.body), /secret-internal|tok-root/);
    }
    for (const [path, match] of [
      ["/events", /FROM events/],
      ["/moderation", /video_moderation_cases/],
      ["/users/u_alice", /required_major/],
    ]) {
      const r = await call(`/api/admin-read${path}`, "tok-root", { d1: failing(match) });
      assert.equal(r.status, 503, path);
      assert.deepEqual(r.body, { error: "unavailable" });
      assert.equal(r.headers.get("cache-control"), "private, no-store");
    }
  });

  // ---------------- moderation ----------------
  test("T01 moderation: equals CURRENT for every filter combination (type, status, overdue)", async () => {
    for (const query of ["", "?status=all", "?status=resolved", "?type=rights", "?type=duplicate&status=all", "?overdue=1", "?type=operator", "?status=bogus&type=bogus", "?status=rejected&overdue=1"]) {
      const params = Object.fromEntries(new URLSearchParams(query));
      const r = await get(`/api/admin-read/moderation${query}`);
      assert.deepEqual(r.body.cases, canon(await refModeration(params)), query);
      assert.ok(r.body.cases.length <= 100);
    }
    const defaults = (await get("/api/admin-read/moderation")).body;
    assert.equal(defaults.status, "open");
    assert.equal(defaults.type, "all");
    assert.equal(defaults.cases.length, 100, "limit 100 (105+ open operator cases seeded)");
    assert.ok((await get("/api/admin-read/moderation?type=x_reapply")).body.cases[0].video_title === null, "left join keeps cases whose video is missing");
  });

  // ---------------- events ----------------
  test("T01 events: equals CURRENT for filter x sort x q, limit 60, accepting uses the shared SQL", async () => {
    for (const query of ["", "?filter=public", "?filter=private", "?filter=accepting", "?sort=oldest", "?sort=upcoming&filter=accepting", "?q=Admin%20Event%20o", "?q=100%25", "?q=a-bulk1", "?filter=bogus&sort=bogus", "?filter=public&q=ended"]) {
      const params = Object.fromEntries(new URLSearchParams(query));
      const r = await get(`/api/admin-read/events${query}`);
      assert.deepEqual(r.body.events, canon(await refEvents(params, r.body.now)), query);
      assert.ok(r.body.events.length <= 60);
    }
    assert.equal((await get("/api/admin-read/events")).body.events.length, 60);
    const accepting = (await get("/api/admin-read/events?filter=accepting")).body.events.map((e) => e.id);
    assert.ok(accepting.includes("a-open") && accepting.includes("a-point"));
    assert.ok(!accepting.includes("a-closedentry") && !accepting.includes("a-priv") && !accepting.includes("a-ended"));
  });

  // ---------------- videos ----------------
  test("T01 videos: rows, total, paging and event options equal CURRENT (q, status/group, event, page)", async () => {
    for (const query of [
      "", "?status=review", "?status=pending", "?status=public", "?status=closed", "?status=voided", "?status=all", "?status=bogus",
      "?q=Admin", "?q=100%25", "?q=zed", "?q=ALICE_X", "?q=Creator%20av-bulk0", "?event=a-open", "?event=a-open&status=review", "?event=a-ended&q=ZED",
      "?page=2", "?page=3", "?page=0", "?page=abc", "?page=99",
    ]) {
      const params = Object.fromEntries(new URLSearchParams(query));
      const r = await get(`/api/admin-read/videos${query}`);
      const ref = await refVideos(params);
      let expectedRows = canon(ref.rows);
      if (ref.status === "review" || ref.status === "pending") {
        const summaries = await fetchVideoReviewSummaries(refDb, ref.rows.map((row) => row.id), params.event || undefined);
        expectedRows = expectedRows.map((row) => ({ ...row, review: canon(summaries.get(row.id)) }));
        assert.equal(r.body.reviewSummaries, "included");
      } else {
        assert.equal(r.body.reviewSummaries, "not_requested");
      }
      assert.deepEqual(r.body.videos, expectedRows, query);
      assert.deepEqual(r.body.paging, { page: ref.page, pageSize: 50, total: ref.total }, query);
      assert.equal(r.body.status, ref.status);
      assert.deepEqual(r.body.events, canon(ref.events), query);
      assert.equal(r.body.degraded, false);
    }
    assert.equal((await get("/api/admin-read/videos?status=review&event=a-open")).body.paging.total, 1);
    const first = (await get("/api/admin-read/videos?status=review")).body.videos.find((v) => v.id === "av-pending-1");
    assert.equal(first.review.stage_permission_summary.endsWith("…"), true, "long stage permission is truncated to 23 chars + ellipsis");
    assert.equal(first.review.required_unanswered_count, 1, "answer_json [] counts as unanswered");
    assert.equal((await get("/api/admin-read/videos?status=review")).stats.statements, 3, "summaries add no D1 statement");
    // > 4 stage questions on one video: CURRENT throws outside its try/catch -> error page (503)
    for (let i = 0; i < 5; i += 1) sqlite.prepare("INSERT INTO event_custom_questions (id, event_id, question_key, label, sort_order) VALUES (?, 'a-open', ?, 'x', ?)").run(`qx${i}`, `stage_permission_x${i}`, 10 + i);
    try {
      const over = await call("/api/admin-read/videos?status=review", "tok-root");
      assert.equal(over.status, 503);
      assert.deepEqual(over.body, { error: "unavailable" });
    } finally {
      sqlite.exec("DELETE FROM event_custom_questions WHERE id LIKE 'qx%'");
    }
  });

  // ---------------- FIX #507: two bounded event-option pages ----------------
  test("FIX-507: stable public event options 0/99/100/101/200/201, offset 0/100, and 3-D1 budget", async () => {
    // The real schema index (visibility_status, start_time DESC) already
    // orders ties by rowid. Keep the bounded API query on that index rather
    // than introducing a potentially large temporary B-tree for id DESC.
    const eventOptionsPlan = sqlite.prepare(`
      EXPLAIN QUERY PLAN SELECT id, title,
        CASE WHEN ? = 0 THEN EXISTS(
          SELECT 1 FROM events WHERE visibility_status = 'public'
          LIMIT 1 OFFSET ?
        ) ELSE 0 END AS has_more
      FROM events WHERE visibility_status = 'public'
      ORDER BY start_time DESC, rowid ASC LIMIT ? OFFSET ?
    `).all(0, 100, 100, 0).map(row => String(row.detail)).join("\n");
    assert.match(eventOptionsPlan, /events_visibility_start_idx/);
    assert.doesNotMatch(eventOptionsPlan, /USE TEMP B-TREE/, eventOptionsPlan);
    // Temporarily hide the normal fixture's public events (leave all their
    // FK relations untouched) to test exact boundary sizes, then restore.
    const previousPublic = sqlite.prepare(
      "SELECT id FROM events WHERE visibility_status = 'public'",
    ).all().map(row => row.id);
    sqlite.exec("UPDATE events SET visibility_status = 'private' WHERE visibility_status = 'public'");
    const insertEvent = sqlite.prepare(
      "INSERT INTO events (id, title, visibility_status, start_time) VALUES (?, ?, 'public', ?)",
    );
    try {
      for (const count of [0, 99, 100, 101, 200, 201]) {
        for (let i = 0; i < count; i += 1) {
          // Two events share each timestamp; the existing SQLite index provides
          // rowid ASC tie ordering, matching CURRENT without temporary sorting.
          insertEvent.run(`fix507-${String(i).padStart(3, "0")}`,
            `Boundary Event ${i}`, 1_700_000_000 + Math.floor(i / 2));
        }
        try {
          const first = await get("/api/admin-read/videos?offset=0");
          const second = await get("/api/admin-read/videos?offset=100");
          assert.equal(first.body.events.length, Math.min(count, 100));
          assert.equal(second.body.events.length, Math.max(0, Math.min(count - 100, 100)));
          assert.deepEqual(first.body.eventOptionsPaging,
            { offset: 0, hasMore: count > 100 });
          // The contract exposes at most 200 options across two pages;
          // hasMore means the *next accepted offset* exists, not that the
          // database contains further rows the API refuses to serve.
          assert.deepEqual(second.body.eventOptionsPaging,
            { offset: 100, hasMore: false });
          const expected = sqlite.prepare(
            "SELECT id FROM events WHERE visibility_status = 'public' ORDER BY start_time DESC, rowid ASC LIMIT 200",
          ).all().map(row => row.id);
          const ids = [...first.body.events, ...second.body.events].map(event => event.id);
          assert.deepEqual(ids, expected, `${count}: ordered two-page union`);
          assert.equal(new Set(ids).size, ids.length, "no duplicate event choices");
          assert.equal(first.body.events.every(event => !("total_available" in event)), true,
            "private pagination metadata cannot leak into event choices");
          assert.equal(second.body.events.every(event => !("total_available" in event)), true);
          assert.equal(first.stats.statements, 3, "session + page + bounded options");
          assert.equal(second.stats.statements, 3);
          assert.equal(first.stats.maxBinds <= 100 && second.stats.maxBinds <= 100, true);
          assert.equal(first.headers.get("cache-control"), "private, no-store");
          assert.equal(second.headers.get("cache-control"), "private, no-store");
        } finally {
          sqlite.exec("DELETE FROM events WHERE id LIKE 'fix507-%'");
        }
      }
    } finally {
      sqlite.exec("DELETE FROM events WHERE id LIKE 'fix507-%'");
      const restore = sqlite.prepare(
        "UPDATE events SET visibility_status = 'public' WHERE id = ?",
      );
      for (const id of previousPublic) restore.run(id);
    }
  });

  test("FIX-507: invalid and duplicate offsets reject before private D1 reads; video filters survive", async () => {
    for (const raw of ["", "-1", "1", "99", "101", "200", "00100", "1e2",
      "1.0", "NaN", "999999999999999999", "abc", "0&offset=100"]) {
      const path = `/api/admin-read/videos?offset=${raw}`;
      const response = await call(path, "tok-root");
      assert.equal(response.status, 400, path);
      assert.deepEqual(response.body, { error: "invalid_event_options_offset" });
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.stats.statements, 1, "only the session D1 read is allowed");
      assert.equal(response.stats.writes, 0);
    }
    const query = "?q=Admin&status=review&event=a-open&page=2";
    const first = await get(`/api/admin-read/videos${query}&offset=0`);
    const second = await get(`/api/admin-read/videos${query}&offset=100`);
    assert.deepEqual(first.body.videos, second.body.videos,
      "event-choice offset must not change video rows");
    assert.deepEqual(first.body.paging, second.body.paging,
      "event-choice offset must not change page/counters");
    for (const field of ["q", "status", "event", "reviewSummaries", "degraded"]) {
      assert.deepEqual(first.body[field], second.body[field], field);
    }
    assert.equal(first.body.eventOptionsPaging.offset, 0);
    assert.equal(second.body.eventOptionsPaging.offset, 100);
  });

  // ---------------- users ----------------
  test("T01 users: discord / xid / permissions views equal CURRENT (filters, q, paging)", async () => {
    const queries = [
      "", "?view=discord&status=banned", "?status=admin", "?status=moderator", "?status=active", "?status=can_create_events", "?status=tos_not_accepted",
      "?status=no_active_x", "?q=alice", "?q=ALICE_X", "?q=%40alice_x", "?q=u_alice", "?q=%20alice%20", "?q=100%25", "?q=Pager&page=2", "?page=2", "?page=3",
      "?q=orph", "?view=permissions", "?view=bogus",
      "?view=xid", "?view=xid&q=alice", "?view=xid&q=orph", "?view=xid&q=Name%20alice", "?view=xid&q=u_ivy", "?view=xid&q=bulk&page=2", "?view=xid&q=100%25", "?view=xid&page=2",
    ];
    for (const query of queries) {
      const params = Object.fromEntries(new URLSearchParams(query));
      const r = await get(`/api/admin-read/users${query}`);
      const ref = await refUsers(params);
      assert.equal(r.body.view, ref.view, query);
      assert.deepEqual(r.body.users, canon(ref.users), query);
      assert.deepEqual(r.body.xUsers, canon(ref.xUsers), query);
      assert.deepEqual(r.body.permissionSettings, ref.permissionSettings, query);
      assert.deepEqual(r.body.paging, { page: ref.page, pageSize: 50, total: ref.total }, query);
      assert.equal(r.body.degraded, false);
    }
    assert.deepEqual((await get("/api/admin-read/users?view=links")).body, { redirect: "/admin/x-link-requests" });
  });

  test("T01 users-budget: 50 Discord users x 100 approved 15-char X IDs stay under 64 KiB JSON cap without degrading", async () => {
    const bigSqlite = createSqlite();
    seed(bigSqlite);
    const insUser = bigSqlite.prepare(
      'INSERT INTO "user" (id, name, email, role, discord_id, created_at, is_tos_accepted) VALUES (?, ?, ?, ?, ?, ?, 1)',
    );
    const insX = bigSqlite.prepare(
      "INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, 'approved')",
    );
    const insLink = bigSqlite.prepare(
      "INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES (?, ?, 'owner', 1, 1)",
    );
    const xIds = Array.from({ length: 100 }, (_, j) => `xid_budget_${String(j).padStart(4, "0")}`);
    for (const xid of xIds) insX.run(xid, "X " + xid);
    for (let i = 0; i < 50; i += 1) {
      const uid = `u_heavy_${String(i).padStart(2, "0")}`;
      insUser.run(uid, `Heavy ${i}`, `heavy${i}@example.test`, "user", `d_heavy_${i}`, 2_000_000_000 + i);
      for (const xid of xIds) insLink.run(xid, uid);
    }
    const d1 = createD1(bigSqlite);
    const res = await app.request(
      "/api/admin-read/users?view=discord&page=1",
      { method: "GET", headers: cookie("tok-root") },
      { DB: d1, AUTH_SECRET: "test-secret" },
    );
    assert.equal(res.status, 200);
    assert.equal(d1.stats.writes, 0);
    assert.ok(d1.stats.statements <= 2);
    const body = await res.json();
    assert.equal(body.degraded, false);
    assert.equal(body.users.length, 50);
    assert.ok(body.paging.total >= 50);
    for (const u of body.users) {
      assert.equal(u.linked_x_user_ids.length, 10);
      assert.equal(u.linked_x_user_count, 100);
    }
  });

  test("T01 users: active X name via normalized IDs; orphan links and active holders in the xid enrichment", async () => {
    const discord = (await get("/api/admin-read/users?q=alice")).body.users.find((u) => u.id === "u_alice");
    assert.equal(discord.active_x_name, "X alice_x", "' ALICE_X ' resolves to the approved linked alice_x");
    const orphan = (await get("/api/admin-read/users?view=xid&q=orph")).body.xUsers.find((x) => x.id === "orph_x");
    assert.deepEqual(
      { id: orphan.primary_auth_user_id, name: orphan.primary_auth_user_name, linked: orphan.linked_auth_user_count, holders: orphan.active_holder_count },
      { id: "u_ghost", name: "Name ivy", linked: 2, holders: 1 },
      "primary id includes the orphan link, name skips it, active holder matches '@Orph_X ' after normalization",
    );
    assert.equal(orphan.icon_url, null);
  });

  test("T01 users-budget: 69,601-byte legacy Discord previews keep all 50 users and exact totals", async () => {
    const fixture = createSqlite();
    try {
      seed(fixture);
      const ids = Array.from({ length: 10 }, (_, i) => "legacy_" + "x".repeat(56) + i);
      const rows = Array.from({ length: 50 }, (_, i) => ({
        id: `u_legacy_${String(i).padStart(2, "0")}`,
        name: "旧".repeat(130),
        image: null,
        role: "user",
        is_banned: 0,
        can_create_events: 0,
        active_x_user_id: null,
        active_x_name: null,
        linked_x_user_ids: ids,
        linked_x_user_count: ids.length,
        created_at: 2_000_000_000 + i,
      }));
      const extraBytes = 69_601 - Buffer.byteLength(JSON.stringify(rows));
      assert.ok(extraBytes > 0);
      for (const [i, user] of rows.entries()) {
        user.name += "a".repeat(Math.floor(extraBytes / rows.length) + (i < extraBytes % rows.length ? 1 : 0));
      }
      const insertUser = fixture.prepare(
        'INSERT INTO "user" (id, name, email, role, discord_id, created_at, is_tos_accepted, can_create_events, is_banned) VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0)',
      );
      const insertX = fixture.prepare("INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, 'approved')");
      const insertLink = fixture.prepare(
        "INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES (?, ?, 'owner', 1, 1)",
      );
      for (const id of ids) {
        assert.equal(id.length, 64);
        insertX.run(id, "旧X");
      }
      for (const user of rows) {
        insertUser.run(user.id, user.name, user.id + "@example.test", user.role, user.id, user.created_at);
        for (const id of ids) insertLink.run(id, user.id);
      }
      const d1 = createD1(fixture);
      const res = await app.request("/api/admin-read/users?view=discord&q=旧", {
        headers: cookie("tok-root"),
      }, { DB: d1, AUTH_SECRET: "test-secret" });
      assert.equal(res.status, 200);
      assert.equal(d1.stats.statements, 2);
      assert.equal(d1.stats.writes, 0);
      const body = await res.json();
      assert.equal(body.degraded, false);
      assert.equal(body.paging.total, 50);
      assert.equal(body.users.length, 50);
      assert.ok(Buffer.byteLength(JSON.stringify(body.users)) <= 64 * 1024);
      assert.ok(body.users.every(user => user.linked_x_user_ids.length > 0));
      assert.ok(body.users.some(user => user.linked_x_user_ids.length < ids.length));
      for (const user of body.users) {
        assert.deepEqual(user.linked_x_user_ids, ids.slice(0, user.linked_x_user_ids.length));
      }
      const unbounded = body.users.map((user) => ({ ...user, linked_x_user_ids: ids }));
      assert.equal(Buffer.byteLength(JSON.stringify(unbounded)), 69_601);
      assert.deepEqual(unbounded, rows.reverse());
    } finally {
      fixture.close();
    }
  });

  test("T01 user detail: every section equals CURRENT for every seeded user; 404 for unknown", async () => {
    const ids = sqlite.prepare('SELECT id FROM "user" ORDER BY id').all().map((r) => r.id);
    for (const id of ids) {
      const r = await get(`/api/admin-read/users/${encodeURIComponent(id)}`);
      // CURRENT's linked-X select has no ORDER BY (undefined order); the API orders by x_users.id, so compare as a set.
      const expected = canon(await refUserDetail(id));
      const sortX = (body) => ({ ...body, xIds: bySort(body.xIds, "id") });
      assert.deepEqual(sortX(r.body), sortX(expected), id);
      const xIdList = r.body.xIds.map((x) => x.id);
      assert.deepEqual(xIdList, [...xIdList].sort(), "API order is x_users.id");
      assert.equal(r.stats.statements, 3, "session + detail + audit");
    }
    const alice = (await get("/api/admin-read/users/u_alice")).body;
    assert.equal(alice.recentOnUser.length, 15);
    assert.equal(alice.recentByOperator.length, 15);
    assert.equal(alice.recentVideos.length, 20);
    assert.equal(alice.likeCount, 3);
    assert.equal(alice.bookmarkCount, 1);
    assert.equal(alice.user.terms_reaccept_required, 0);
    assert.equal((await get("/api/admin-read/users/u_bob")).body.user.terms_reaccept_required, 1, "accepted an older major");
    const missing = await call("/api/admin-read/users/nope", "tok-root");
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get("cache-control"), "private, no-store");
  });

  test("Issue #958 user detail: exact joined xIdsTotal and xIdsHasMore at 0, 2, 100, and 105 without extra D1 statement", async () => {
    const fixture = createSqlite();
    try {
      seed(fixture);
      const insertUser = fixture.prepare(
        `INSERT INTO "user" (id, name, email, role, discord_id, created_at) VALUES (?, ?, ?, 'user', ?, ?)`,
      );
      const insertX = fixture.prepare(
        `INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, ?)`,
      );
      const insertLink = fixture.prepare(
        `INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      );

      const cases = [
        { id: "u_x0", count: 0, orphan: 0, hasMore: false },
        { id: "u_x2", count: 2, orphan: 1, hasMore: false },
        { id: "u_x100", count: 100, orphan: 0, hasMore: false },
        { id: "u_x105", count: 105, orphan: 1, hasMore: true },
      ];
      for (const { id, count, orphan } of cases) {
        insertUser.run(id, `Name ${id}`, `${id}@example.test`, `d_${id}`, 1_700_000_000);
        for (let i = 0; i < count; i += 1) {
          const xId = `${id}_x${String(i).padStart(3, "0")}`;
          const status = i % 3 === 0 ? "pending" : i % 3 === 1 ? "rejected" : "approved";
          insertX.run(xId, `X ${xId}`, status);
          insertLink.run(xId, id, i === 0 ? "owner" : "manager", 1_700_000_000 + i, 1_700_000_000 + i);
        }
        // Orphan links without a matching x_users row must NOT be counted (matches INNER JOIN in xIds).
        for (let o = 0; o < orphan; o += 1) {
          insertLink.run(`${id}_missing_${o}`, id, "manager", 1_700_001_000 + o, 1_700_001_000 + o);
        }
      }

      for (const { id, count, hasMore } of cases) {
        const d1 = createD1(fixture);
        const r = await call(`/api/admin-read/users/${encodeURIComponent(id)}`, "tok-root", { d1 });
        assert.equal(r.status, 200, `${id}: ${JSON.stringify(r.body)}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.equal(r.stats.statements, 3, `${id}: session + detail + audit (no extra statement)`);
        assert.equal(r.stats.writes, 0, `${id}: GET must not write`);
        assert.equal(r.body.xIdsTotal, count, `${id}: exact joined xIdsTotal`);
        assert.equal(r.body.xIds.length, Math.min(count, 100), `${id}: xIds capped at 100`);
        assert.equal(r.body.xIdsHasMore, hasMore, `${id}: xIdsHasMore`);
      }

      // Non-negative safe integer validation: malformed/corrupt x_ids_total fails closed to 503 before audit query.
      const invalidTotals = [-1, 1.5, "2", null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 1];
      for (const badTotal of invalidTotals) {
        const base = createD1(fixture);
        const d1 = {
          stats: base.stats,
          batch: base.batch.bind(base),
          prepare(sqlText) {
            const stmt = base.prepare(sqlText);
            if (!sqlText.includes("AS x_ids_total")) return stmt;
            return {
              bind(...params) {
                const bound = stmt.bind(...params);
                return {
                  ...bound,
                  async first() {
                    const row = await bound.first();
                    return row ? { ...row, x_ids_total: badTotal } : row;
                  },
                };
              },
            };
          },
        };
        const r = await call("/api/admin-read/users/u_x2", "tok-root", { d1 });
        assert.equal(r.status, 503, `badTotal=${String(badTotal)}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(r.body, { error: "unavailable" }, `badTotal=${String(badTotal)}`);
        assert.equal(r.stats.statements, 2, `badTotal=${String(badTotal)}: fail closed before audit query`);
      }
    } finally {
      fixture.close();
    }
  });

  test("T01 x-link-requests: pending (enriched, signed icons), rejected and audit equal CURRENT incl. legacy ids and bad namespaces", async () => {
    const realNow = Date.now;
    const fixedNow = Math.floor(realNow() / 60_000) * 60_000 + 1000;
    Date.now = () => fixedNow;
    try {
      const r = await get("/api/admin-read/x-link-requests");
      assert.deepEqual(r.body, canon(await refXLink(SECRET)));
      assert.equal(r.body.pending.length, 100);
      assert.equal(r.body.recentRejected.length, 10);
      assert.equal(r.body.recentAudit.length, 30);
      const byId = Object.fromEntries(r.body.pending.map((p) => [p.id, p]));
      assert.match(byId.xl1.requested_icon_url, /^\/api\/media\/manage-x-icon\/xicons\/ic_int\.png\?v=1&exp=\d+&sig=[A-Za-z0-9_-]+$/);
      assert.equal(byId.xl2.requested_icon_url, null, "pending X is not signed");
      assert.equal(byId.xl2.target_icon_url, "https://pbs.example.test/ic_ext.png");
      assert.equal(byId.xl3.target_icon_url, null, "video-icons namespace is not allowed");
      assert.equal(byId.xl3.requested_x_name, "Legacy cased", "legacy cased id resolved via lower(trim(id))");
      // absent secret: internal icons fail closed (null), never unsigned internal URLs
      const noSecret = await call("/api/admin-read/x-link-requests", "tok-root", { secret: "" });
      assert.equal(noSecret.status, 200);
      assert.deepEqual(noSecret.body, canon(await refXLink("")));
      assert.equal(noSecret.body.pending.find((p) => p.id === "xl1").requested_icon_url, null);
      assert.doesNotMatch(JSON.stringify(r.body), /test-secret-mig-0625|before_json|after_json/);
    } finally {
      Date.now = realNow;
    }
  });

  test("T01 x-id-merges: requests (50), reverts (100), impact + preview of the selected request equal CURRENT", async () => {
    const { fetchXIdMergeImpact, fetchXIdMergePreview } = await import("../../../src/lib/admin/xIdMergeImpact.ts");
    const { SQLiteSyncDialect } = await import("drizzle-orm/sqlite-core");
    const dialect = new SQLiteSyncDialect();
    const mergeBase = (r) => ({ id: r.id, request_type: r.request_type, status: r.status, source_x_user_id: r.source_x_user_id, target_x_user_id: r.target_x_user_id, parent_request_id: r.parent_request_id, revert_deadline_at: r.revert_deadline_at, updated_at: r.updated_at, source_name: r.source_name, has_restore_snapshot: Boolean(r.restore_snapshot_json) });
    for (const impact of ["", "mg1", "mg2", "mg3", "mg4", "nope", "mgb1", "  mg1  "]) {
      const query = impact ? `?impact=${encodeURIComponent(impact)}` : "";
      const r = await get(`/api/admin-read/x-id-merges${query}`);
      const rows = await refDb
        .select({ id: S.xIdentityRequests.id, request_type: S.xIdentityRequests.request_type, status: S.xIdentityRequests.status, source_x_user_id: S.xIdentityRequests.source_x_user_id, target_x_user_id: S.xIdentityRequests.target_x_user_id, parent_request_id: S.xIdentityRequests.parent_request_id, restore_snapshot_json: S.xIdentityRequests.restore_snapshot_json, revert_deadline_at: S.xIdentityRequests.revert_deadline_at, updated_at: S.xIdentityRequests.updated_at, source_name: S.xUsers.x_name })
        .from(S.xIdentityRequests).leftJoin(S.xUsers, eq(S.xUsers.id, S.xIdentityRequests.source_x_user_id))
        .where(eq(S.xIdentityRequests.request_type, "merge")).orderBy(desc(S.xIdentityRequests.updated_at)).limit(50);
      const targetIds = Array.from(new Set(rows.map((x) => x.target_x_user_id).filter(Boolean)));
      const targetNames = new Map((await refDb.select({ id: S.xUsers.id, name: S.xUsers.x_name }).from(S.xUsers).where(inArray(S.xUsers.id, targetIds))).map((x) => [x.id, x.name]));
      const selectedId = impact.trim().slice(0, 128);
      const selected = rows.find((x) => x.id === selectedId && Boolean(x.source_x_user_id) && (x.status === "pending" || x.status === "approved"));
      const selImpact = selected?.source_x_user_id ? await fetchXIdMergeImpact(refDb, selected.source_x_user_id) : [];
      const objectDb = { all: async (query) => { const built = dialect.sqlToQuery(query); return sqlite.prepare(built.sql).all(...built.params).map((row) => ({ ...row })); } };
      const selPreview = selected?.source_x_user_id ? await fetchXIdMergePreview(objectDb, selected.source_x_user_id) : [];
      const expected = rows.map((x) => ({ ...mergeBase(x), target_name: x.target_x_user_id ? targetNames.get(x.target_x_user_id) ?? null : null, impact: x.id === selectedId ? selImpact : [], preview: x.id === selectedId ? selPreview : [] }));
      assert.deepEqual(r.body.requests, canon(expected), query);
      assert.equal(r.body.requests.length, 50);
      if (impact === "mg1") assert.ok(r.body.requests.find((x) => x.id === "mg1").impact.some((i) => i.count > 0), "impact counts non-empty");
      if (impact === "mg1") assert.equal(r.stats.statements, 3);
      if (!impact) assert.equal(r.stats.statements, 2);
    }
    const rev = await get("/api/admin-read/x-id-merges?view=reverts");
    const refRevs = await refDb.select().from(S.xIdentityRequests).where(eq(S.xIdentityRequests.request_type, "revert_merge")).orderBy(desc(S.xIdentityRequests.updated_at)).limit(100);
    assert.deepEqual(rev.body.reverts, canon(refRevs.map((x) => ({ id: x.id, status: x.status, parent_request_id: x.parent_request_id, revert_deadline_at: x.revert_deadline_at, has_restore_snapshot: Boolean(x.restore_snapshot_json) }))));
    assert.equal(rev.body.reverts.length, 100);
    assert.doesNotMatch(JSON.stringify(rev.body) + JSON.stringify((await get("/api/admin-read/x-id-merges?impact=mg1")).body), /restore_snapshot_json|"a":1/);
  });

  test("T01 event templates / new event: guard (TOS, re-accept, CostGuard) decides an empty list exactly like requireAdminWrite", async () => {
    const { evaluateWriteIdentity } = await import("../../../src/lib/auth/writeGuardCore.ts");
    const { evaluateCostGuardCore } = await import("../../../src/lib/auth/writeGuardCore.ts");
    async function refGuardList(userId) {
      const requiredMajor = await getLatestPublishedMajorTerms(refDb);
      const u = (await refDb.select({ role: S.users.role, is_banned: S.users.is_banned, is_tos_accepted: S.users.is_tos_accepted, terms_reaccept_required: termsReacceptRequiredValue(requiredMajor) }).from(S.users).where(eq(S.users.id, userId)).limit(1))[0];
      const deny = evaluateWriteIdentity({ role: u.role, is_banned: u.is_banned ?? 0, is_tos_accepted: u.is_tos_accepted ?? 0, terms_reaccept_required: u.terms_reaccept_required === 1 ? 1 : 0 }, "admin");
      if (deny) return { guardOk: false, templates: [] };
      const row = (await refDb.select({ operation_mode: S.systemSettings.operation_mode, disabled_features_json: S.systemSettings.disabled_features_json, cost_guard_exception_until: S.systemSettings.cost_guard_exception_until, cost_guard_exception_features_json: S.systemSettings.cost_guard_exception_features_json }).from(S.systemSettings).where(eq(S.systemSettings.id, "default")).limit(1))[0];
      if (!row) return { guardOk: false, templates: [] };
      const cg = evaluateCostGuardCore({ feature: "admin_event_templates", operationMode: row.operation_mode, disabledFeaturesJson: row.disabled_features_json, exceptionUntil: row.cost_guard_exception_until, exceptionFeaturesJson: row.cost_guard_exception_features_json, now: Math.floor(Date.now() / 1000) });
      if (cg.blocked) return { guardOk: false, templates: [] };
      const templates = await refDb.select({ id: S.eventTemplates.id, name: S.eventTemplates.name, description: S.eventTemplates.description, source_event_id: S.eventTemplates.source_event_id, updated_at: S.eventTemplates.updated_at }).from(S.eventTemplates).orderBy(desc(S.eventTemplates.updated_at));
      return { guardOk: true, templates };
    }
    const run = async (token, userId) => {
      const t = await get("/api/admin-read/events/templates", token);
      assert.deepEqual(t.body, canon(await refGuardList(userId)), `${token} templates`);
      assert.ok(t.stats.statements <= 3);
      const n = await get("/api/admin-read/events/new?template=tpl2", token);
      const ref = await refGuardList(userId);
      assert.equal(n.body.guardOk, ref.guardOk);
      assert.deepEqual(n.body.templates, canon(ref.templates));
      assert.equal(n.body.userId, userId);
      assert.equal(n.body.templateName, "Template 2");
      assert.equal(n.body.templateSettingsJson, '{"event_type":"event","n":2}');
      return t.body;
    };
    assert.equal((await run("root", "u_root")).templates.length, 5);
    assert.equal((await run("carol", "u_carol")).guardOk, false, "admin without TOS acceptance -> empty list");
    const unknown = await get("/api/admin-read/events/new?template=nope", "root");
    assert.equal(unknown.body.templateName, null);
    assert.equal(unknown.body.templateSettingsJson, null);
    assert.equal((await get("/api/admin-read/events/new?template=tpl-big", "root")).body.templateSettingsJson, null, "> 64 KiB not returned");
    // #924: SQLite TEXT length counts codepoints and stops at raw NUL.
    // The stored-byte projection and decoded-wire guard are separate bounds.
    const limit = 64 * 1024;
    const originalSettings = sqlite.prepare("SELECT settings_json FROM event_templates WHERE id = ?").get("tpl2").settings_json;
    const setTemplateSettings = sqlite.prepare("UPDATE event_templates SET settings_json = CAST(? AS TEXT) WHERE id = ?");
    const setBlobSettings = sqlite.prepare("UPDATE event_templates SET settings_json = ? WHERE id = ?");
    const storageClass = sqlite.prepare("SELECT typeof(settings_json) AS storage FROM event_templates WHERE id = ?");
    const expectedList = canon((await refGuardList("u_root")).templates);
    try {
      const prefix = '{"v":"';
      const suffix = '"}';
      const overhead = Buffer.byteLength(prefix + suffix);
      const cases = [];
      for (const unit of ["x", "é", "あ", "🚀", "\\u0000", '\\"', "\\\\"]) {
        for (const size of [limit - 1, limit, limit + 1]) {
          const padding = size - overhead;
          const width = Buffer.byteLength(unit);
          const raw = prefix + unit.repeat(Math.floor(padding / width)) + "x".repeat(padding % width) + suffix;
          assert.equal(Buffer.byteLength(raw), size);
          const wire = size <= limit ? raw : null;
          cases.push({ raw, storedSize: size, wire, expected: wire });
        }
      }
      // node:sqlite decodes each invalid 0xff byte to U+FFFD. The stored
      // projection can therefore fit even when the returned string exceeds 64 KiB.
      for (const size of [limit - 1, limit, limit + 1, 90_008]) {
        const padding = size - overhead;
        const count = Math.floor(padding / 3);
        const tail = "x".repeat(padding % 3);
        const raw = Buffer.concat([Buffer.from(prefix), Buffer.alloc(count, 0xff), Buffer.from(tail + suffix)]);
        const wire = prefix + "\ufffd".repeat(count) + tail + suffix;
        assert.ok(raw.length <= limit);
        assert.equal(Buffer.byteLength(wire), size);
        cases.push({ raw, storedSize: raw.length, wire, expected: size <= limit ? wire : null });
      }
      // Raw settings are not parsed by this endpoint; preserve short legacy values.
      for (const raw of ["", "{bad-json", '{"v":"\\u0000"}']) {
        cases.push({ raw, storedSize: Buffer.byteLength(raw), wire: raw, expected: raw });
      }
      cases.push({ raw: "\u0000" + "x".repeat(limit), storedSize: limit + 1, wire: null, expected: null });
      // TEXT affinity does not convert a bound BLOB into TEXT. Do not transfer
      // binary values even when their stored byte size fits the raw-string DTO.
      for (const raw of [Buffer.from('{"v":1}'), Buffer.alloc(0), Buffer.alloc(limit, 120), Buffer.alloc(limit + 1, 120)]) {
        cases.push({ raw, storage: "blob", storedSize: raw.length, wire: null, expected: null });
      }
      for (const { raw, storage = "text", storedSize, wire, expected } of cases) {
        (storage === "blob" ? setBlobSettings : setTemplateSettings).run(raw, "tpl2");
        assert.equal(storageClass.get("tpl2").storage, storage);
        const backing = createD1(sqlite);
        const receipts = [];
        const d1 = {
          ...backing,
          prepare(sql) {
            const statement = backing.prepare(sql);
            if (!sql.includes("AS tpl_settings")) return statement;
            return {
              ...statement,
              bind(...values) {
                const bound = statement.bind(...values);
                return {
                  ...bound,
                  async first() {
                    const row = await bound.first();
                    receipts.push({ size: row?.tpl_size, settings: row?.tpl_settings });
                    return row;
                  },
                };
              },
            };
          },
        };
        const result = await get("/api/admin-read/events/new?template=tpl2", "root", { d1 });
        assert.deepEqual(receipts, [{ size: storedSize, settings: wire }]);
        assert.equal(result.body.guardOk, true);
        assert.deepEqual(result.body.templates, expectedList);
        assert.equal(result.body.templateName, "Template 2");
        assert.equal(result.body.templateSettingsJson, expected, "stored bytes=" + storedSize);
        assert.equal(Object.hasOwn(result.body, "tpl_size"), false);
        assert.equal(result.stats.statements, 3);
      }
    } finally {
      setTemplateSettings.run(originalSettings, "tpl2");
    }
    // CURRENT Next treats repeated searchParams.template as an array; Ops
    // EventNew uses getAll as well. Never apply an ambiguous template snapshot.
    for (const query of [
      "", "?template", "?template=", "?template=%20%09",
      "?template=tpl2&template=tpl1", "?template=tpl2&template=tpl2",
      "?template=&template=tpl2", "?template=tpl2&template=",
      "?template=tpl2&other=1&template=tpl1", "?template=tpl2&%74emplate=tpl1",
      "?template%5B%5D=tpl2",
    ]) {
      const result = await get("/api/admin-read/events/new" + query, "root");
      assert.equal(result.body.templateId, "", query);
      assert.equal(result.body.templateName, null, query);
      assert.equal(result.body.templateSettingsJson, null, query);
      assert.equal(result.body.guardOk, true, query);
      assert.deepEqual(result.body.templates, expectedList, query);
      assert.equal(result.stats.statements, 3, query);
    }
    for (const query of ["?template=%20tpl2%20", "?%74emplate=tpl2", "?template=tpl2&other=1"]) {
      const result = await get("/api/admin-read/events/new" + query, "root");
      assert.equal(result.body.templateId, "tpl2", query);
      assert.equal(result.body.templateName, "Template 2", query);
      assert.equal(result.body.templateSettingsJson, originalSettings, query);
      assert.equal(result.body.guardOk, true, query);
      assert.deepEqual(result.body.templates, expectedList, query);
      assert.equal(result.stats.statements, 3, query);
    }
    const ambiguousDenied = await get("/api/admin-read/events/new?template=tpl2&template=tpl1", "carol");
    assert.equal(ambiguousDenied.body.guardOk, false);
    assert.deepEqual(ambiguousDenied.body.templates, []);
    assert.equal(ambiguousDenied.body.templateId, "");
    assert.equal(ambiguousDenied.body.templateName, null);
    assert.equal(ambiguousDenied.body.templateSettingsJson, null);
    try {
      for (const [sets, expected] of [
        ["operation_mode = 'read_only'", false],
        ["operation_mode = 'economy'", true],
        ["disabled_features_json = '[\"admin_event_templates\"]'", false],
        ["disabled_features_json = 'garbage'", false],
        [`operation_mode = 'maintenance', cost_guard_exception_until = ${Math.floor(Date.now() / 1000) + 600}, cost_guard_exception_features_json = '["admin_event_templates"]'`, true],
      ]) {
        sqlite.exec(`UPDATE system_settings SET ${sets} WHERE id = 'default'`);
        const body = await run("root", "u_root");
        assert.equal(body.guardOk, expected, sets);
        sqlite.exec(`UPDATE system_settings SET operation_mode = 'normal', disabled_features_json = NULL, cost_guard_exception_until = NULL, cost_guard_exception_features_json = NULL WHERE id = 'default'`);
      }
    } finally {
      sqlite.exec(`UPDATE system_settings SET operation_mode = 'normal', disabled_features_json = NULL, cost_guard_exception_until = NULL, cost_guard_exception_features_json = NULL WHERE id = 'default'`);
    }
  });

  test("#924: template list and selected raw snapshot keep exact JSON bytes across bounded response chunks", async () => {
    const local = createSqlite();
    seed(local);
    const cap = 64 * 1024;
    const list = local.prepare("SELECT id, name, description, source_event_id, updated_at FROM event_templates ORDER BY updated_at DESC LIMIT 100");
    const insert = local.prepare("INSERT INTO event_templates (id, name, description, source_event_id, settings_json, created_by_user_id, updated_at) VALUES (?, ?, ?, NULL, ?, 'u_root', ?)");
    const set = local.prepare("UPDATE event_templates SET settings_json = ? WHERE id = ?");
    const selected = "stream-100";
    const prefix = '{"v":"', suffix = '"}';
    const escape = '\\' + '"';
    const raw = prefix + escape.repeat((cap - Buffer.byteLength(prefix + suffix)) / 2) + suffix;
    assert.equal(Buffer.byteLength(raw), cap);
    const dto = (templates, templateName, settings, guardOk = true) => ({
      guardOk, templates, userId: guardOk ? "u_root" : "u_carol", templateId: selected,
      templateName, templateSettingsJson: settings, formInitial: "deferred",
    });
    async function verify(path, token, expected, large) {
      const d1 = createD1(local);
      const res = await app.request(path, { headers: cookie("tok-" + token) }, { DB: d1, AUTH_SECRET: SECRET });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /^application\/json(?:;|$)/i);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(d1.stats.statements, token === "root" ? 3 : 2);
      const before = { ...d1.stats };
      assert.ok(res.body);
      const reader = res.body.getReader();
      const chunks = [];
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        assert.ok(next.value.byteLength > 0 && next.value.byteLength <= cap, "bounded response chunk");
        chunks.push(next.value);
      }
      const actual = Buffer.concat(chunks);
      const wire = JSON.stringify(expected);
      assert.equal(actual.toString("utf8"), wire, path + " exact JSON wire");
      assert.deepEqual(JSON.parse(actual.toString("utf8")), expected);
      assert.equal(actual.byteLength > cap, large);
      if (large) assert.ok(chunks.length > 1, "large response is actually streamed");
      assert.deepEqual(d1.stats, before, "no D1 work during stream consumption");
      assert.equal(d1.stats.writes, 0);
      assert.equal(d1.stats.batches, 0);
      assert.ok(d1.stats.maxBinds <= 100);
    }
    try {
      await verify("/api/admin-read/events/templates", "root", { guardOk: true, templates: canon(list.all()) }, false);
      for (const unit of ["a", "é", "あ", "🚀", "\u0001", '"\\']) {
        local.exec("DELETE FROM event_templates WHERE id GLOB 'stream-*'");
        const fill = (size) => unit.repeat(Math.floor(size / unit.length)) + "x".repeat(size % unit.length);
        const name = "N" + fill(118) + "N";
        const description = "D" + fill(498) + "D";
        assert.equal(name.length, 120);
        assert.equal(description.length, 500);
        for (let i = 0; i <= 100; i++) {
          const id = "stream-" + String(i).padStart(3, "0");
          insert.run(id, name, description, id === selected ? raw : '{"v":1}', 4_000_000_000 + i);
        }
        const templates = canon(list.all());
        assert.equal(templates.length, 100);
        assert.equal(templates[0].id, selected);
        assert.equal(templates.at(-1).id, "stream-001");
        const listBody = { guardOk: true, templates };
        assert.ok(Buffer.byteLength(JSON.stringify(listBody)) > cap);
        await verify("/api/admin-read/events/templates", "root", listBody, true);
        await verify("/api/admin-read/events/new?template=" + selected, "root", dto(templates, name, raw), true);
        // The list guard does not suppress the independently selected snapshot.
        await verify("/api/admin-read/events/new?template=" + selected, "carol", dto([], name, raw, false), true);
      }
      // Place an astral character across the 8192-unit serialization boundary.
      const head = prefix + "x".repeat(8191 - prefix.length) + "🚀";
      const split = head + "x".repeat(cap - Buffer.byteLength(head + suffix)) + suffix;
      assert.equal(Buffer.byteLength(split), cap);
      set.run(split, selected);
      const templates = canon(list.all());
      await verify("/api/admin-read/events/new?template=" + selected, "root", dto(templates, templates[0].name, split), true);
    } finally {
      local.close();
    }
  });

  // Feasibility probe only, not the existing HTTP contract or a release gate.
  // A new versioned producer/consumer requires stable collection revision,
  // agreed tie order, auth revalidation and a bounded client traversal.
  test("#924: proposed byte-budget template page and oversized-field receipts preserve stored bytes", () => {
    const local = createSqlite();
    seed(local);
    const cap = 64 * 1024, budget = 48 * 1024, fragment = 8192;
    const ordered = `WITH selected AS (
      SELECT id,name,description,source_event_id,updated_at FROM event_templates
      ORDER BY updated_at DESC,id ASC LIMIT 100
    ), numbered AS (
      SELECT *, row_number() OVER (ORDER BY updated_at DESC,id ASC)-1 AS row_index,
        count(*) OVER () AS row_count,
        256+2*(length(CAST(id AS BLOB))+length(CAST(name AS BLOB))+
          coalesce(length(CAST(description AS BLOB)),0)+coalesce(length(CAST(source_event_id AS BLOB)),0)) AS wire_upper,
        typeof(id)='text' AND typeof(name)='text' AND typeof(description) IN ('text','null')
          AND typeof(source_event_id) IN ('text','null') AND typeof(updated_at)='integer' AS valid_storage
      FROM selected
    )`;
    // Never return a large first row or skip it: emit only a small receipt.
    // HEX(BLOB) preserves NUL and UTF-8 bytes before the provider decodes TEXT.
    const page = local.prepare(ordered + `, remaining AS (
      SELECT *,sum(wire_upper) OVER (ORDER BY row_index ROWS UNBOUNDED PRECEDING) AS prefix_upper,
        min(valid_storage) OVER (ORDER BY row_index ROWS UNBOUNDED PRECEDING) AS prefix_valid
      FROM numbered WHERE row_index>=?
    ), receipt AS (
      SELECT *,prefix_upper<=? AND prefix_valid=1 AS admitted FROM remaining
    )
      SELECT row_index,row_count,wire_upper,admitted,valid_storage,
        CASE WHEN admitted THEN hex(CAST(id AS BLOB)) END AS id_hex,
        CASE WHEN admitted THEN hex(CAST(name AS BLOB)) END AS name_hex,
        CASE WHEN admitted AND description IS NOT NULL THEN hex(CAST(description AS BLOB)) END AS description_hex,
        CASE WHEN admitted AND source_event_id IS NOT NULL THEN hex(CAST(source_event_id AS BLOB)) END AS source_event_id_hex,
        CASE WHEN admitted THEN updated_at END AS updated_at
      FROM receipt WHERE admitted OR row_index=? ORDER BY row_index LIMIT 100`);
    const piece = local.prepare(ordered + `, chosen AS (
      SELECT CASE ? WHEN 'id' THEN id WHEN 'name' THEN name WHEN 'description' THEN description
        WHEN 'source_event_id' THEN source_event_id END AS value,updated_at
      FROM numbered WHERE row_index=? AND valid_storage=1 LIMIT 1
    )
      SELECT updated_at,typeof(value) AS storage,length(CAST(value AS BLOB)) AS total_bytes,
        CASE WHEN value IS NOT NULL THEN hex(substr(CAST(value AS BLOB),?,?)) END AS data_hex
      FROM chosen LIMIT 1`);
    const decode = (hex) => hex === null ? null : Buffer.from(hex, "hex").toString("utf8");
    try {
      const insert = local.prepare("INSERT INTO event_templates (id,name,description,source_event_id,settings_json,created_by_user_id,updated_at) VALUES (?,?,?,?,?,'u_root',?)");
      for (let i = 0; i < 101; i++) {
        insert.run("transport-" + String(i).padStart(3,"0"), "N" + "日🚀".repeat(20),
          "D" + '\\"' .concat("\u0001").repeat(140), i % 2 ? "source" : null, "{}", 4_000_000_000 + Math.floor(i/2));
      }
      // Legacy oversized metadata, a UTF-8 sequence spanning the byte boundary,
      // raw NUL, and the distinction between null and empty text.
      const long = "a".repeat(8191) + "🚀\u0000" + "日".repeat(40000);
      insert.run("transport-large", "Large", long, "", "{}", 5_000_000_000);
      const expected = local.prepare("SELECT id,name,description,source_event_id,updated_at FROM event_templates ORDER BY updated_at DESC,id ASC LIMIT 100").all();
      let pos = 0, pages = 0, fragments = 0;
      const out = [];
      while (pos < expected.length) {
        const rows = page.all(pos,budget,pos);
        assert.ok(rows.length > 0);
        assert.ok(Buffer.byteLength(JSON.stringify({ rows })) <= cap);
        assert.equal(rows[0].row_count, 100);
        pages++;
        if (!rows[0].admitted) {
          assert.equal(rows.length,1);
          assert.equal(rows[0].valid_storage,1);
          for (const key of ["id_hex","name_hex","description_hex","source_event_id_hex","updated_at"]) {
            assert.equal(rows[0][key],null, key + " not transferred before admission");
          }
          const item = {};
          for (const field of ["id","name","description","source_event_id"]) {
            let at = 0, hex = "", total;
            do {
              const f = piece.get(field,pos,at+1,fragment);
              assert.ok(f);
              assert.ok(Buffer.byteLength(JSON.stringify(f)) <= cap);
              if (item.updated_at === undefined) item.updated_at = f.updated_at;
              else assert.equal(item.updated_at,f.updated_at);
              fragments++;
              if (f.storage === "null") {
                assert.equal(f.data_hex,null);
                item[field] = null;
                break;
              }
              assert.equal(f.storage,"text");
              if (total !== undefined) assert.equal(f.total_bytes,total);
              total = f.total_bytes;
              assert.equal(f.data_hex.length,2*Math.min(fragment,total-at));
              hex += f.data_hex;
              at += f.data_hex.length/2;
              if (at === total) item[field] = decode(hex);
            } while (at < total);
          }
          out.push(item);
          pos++;
        } else {
          for (const row of rows) {
            assert.equal(row.admitted,1);
            assert.equal(row.row_index,pos++);
            assert.equal(row.row_count,100);
            assert.ok(Buffer.byteLength(JSON.stringify(row))+1 <= row.wire_upper);
            out.push({ id: decode(row.id_hex), name: decode(row.name_hex),
              description: decode(row.description_hex), source_event_id: decode(row.source_event_id_hex), updated_at: row.updated_at });
          }
        }
      }
      assert.ok(pages > 1 && fragments > 1);
      assert.equal(out.length,100);
      assert.equal(out[0].id,"transport-large");
      assert.equal(out[0].description,long);
      assert.equal(out[0].source_event_id,"");
      assert.equal(out[0].updated_at,5_000_000_000);
      const raw = local.prepare("SELECT hex(CAST(description AS BLOB)) AS h FROM event_templates WHERE id='transport-large'").get().h;
      assert.equal(Buffer.from(out[0].description).toString("hex").toUpperCase(),raw);
      assert.deepEqual(out.slice(1),canon(expected.slice(1)));
      // Same timestamp + same row count are not a snapshot/revision receipt.
      const before = page.all(1,budget,1);
      local.prepare("UPDATE event_templates SET name=? WHERE id=?").run("changed",out[1].id);
      const after = page.all(1,budget,1);
      assert.notDeepEqual(before,after);
      assert.equal(before[0].row_count,after[0].row_count);
      assert.equal(before[0].updated_at,after[0].updated_at);
      // SQLite permits legacy BLOB in a TEXT-affinity field. Do not return it as
      // an ordinary row or silently omit it from the continuation.
      local.prepare("UPDATE event_templates SET name=? WHERE id=?").run(Buffer.from([255,0]),out[1].id);
      const invalid = page.all(1,budget,1);
      assert.equal(invalid.length,1);
      assert.equal(invalid[0].valid_storage,0);
      assert.equal(invalid[0].admitted,0);
      assert.equal(invalid[0].name_hex,null);
      assert.equal(piece.get("name",1,1,fragment),undefined);
    } finally {
      local.close();
    }
  });

  test("T01 event groups: list filters/counts and edit detail (members, first option page) equal CURRENT", async () => {
    const { queryEventGroupEventOptions } = await import("../../../src/lib/admin/eventGroupEventOptions.ts");
    for (const query of ["", "?visibility=public", "?visibility=private", "?visibility=archived", "?type=series", "?type=other&visibility=archived", "?type=bogus", "?visibility=zzz"]) {
      const sp = Object.fromEntries(new URLSearchParams(query));
      const visibilityFilter = ["public", "private", "archived"].includes(sp.visibility) ? sp.visibility : "any";
      const typeFilter = sp.type && sp.type in { series: 1, genre: 1, related: 1, collection: 1, other: 1 } ? sp.type : "any";
      const conds = [visibilityFilter !== "any" ? eq(S.eventGroups.visibility_status, visibilityFilter) : undefined, typeFilter !== "any" ? eq(S.eventGroups.group_type, typeFilter) : undefined].filter((x) => x !== undefined);
      const where = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : and(...conds);
      const rows = await refDb
        .select({ id: S.eventGroups.id, name: S.eventGroups.name, slug: S.eventGroups.slug, group_type: S.eventGroups.group_type, visibility_status: S.eventGroups.visibility_status, sort_order: S.eventGroups.sort_order, event_count: sql`count(${S.eventGroupEvents.event_id})`.as("event_count") })
        .from(S.eventGroups).leftJoin(S.eventGroupEvents, eq(S.eventGroupEvents.event_group_id, S.eventGroups.id)).where(where).groupBy(S.eventGroups.id)
        .orderBy(asc(S.eventGroups.sort_order), asc(S.eventGroups.name)).limit(100);
      const r = await get(`/api/admin-read/event-groups${query}`);
      assert.deepEqual(r.body.groups, canon(rows.map((x) => ({ ...x, event_count: Number(x.event_count) }))), query);
    }
    for (const id of ["eg1", "eg2", "eg3", "eg-empty"]) {
      const g = (await refDb.select().from(S.eventGroups).where(eq(S.eventGroups.id, id)).limit(1))[0];
      const members = await refDb.select({ event_id: S.eventGroupEvents.event_id, title: S.events.title, start_time: S.events.start_time }).from(S.eventGroupEvents).innerJoin(S.events, eq(S.events.id, S.eventGroupEvents.event_id)).where(eq(S.eventGroupEvents.event_group_id, id)).orderBy(desc(S.events.start_time), asc(S.events.id));
      const options = await queryEventGroupEventOptions(refDb, { groupId: id, query: "", cursor: null });
      const r = await get(`/api/admin-read/event-groups/${id}`);
      assert.deepEqual(r.body.group, canon({ id: g.id, name: g.name, slug: g.slug, description: g.description, group_type: g.group_type, icon_url: g.icon_url, accent_color: g.accent_color, visibility_status: g.visibility_status, sort_order: g.sort_order, updated_at: g.updated_at }), id);
      assert.deepEqual(r.body.members, canon(members), id);
      assert.deepEqual(r.body.eventOptions, canon(options.options), id);
      assert.equal(r.body.nextCursor, options.nextCursor, id);
      assert.equal(r.stats.statements, 3);
    }
    assert.equal((await call("/api/admin-read/event-groups/nope", "tok-root")).status, 404);
  });

  // Deliberate exception to CURRENT parity: Object.prototype keys used to pass
  // CURRENT's `type in { ... }` check and cause an empty list. The target
  // route must ignore such unrecognized type values instead of filtering SQL.
  test("event group inherited-key type hardening is explicit and preserves ordinary visibility filters", async () => {
    const all = await get("/api/admin-read/event-groups");
    assert.equal(all.body.type, "any");
    const privateOnly = await get("/api/admin-read/event-groups?visibility=private");
    assert.equal(privateOnly.body.visibility, "private");
    for (const key of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
      const query = "?type=" + encodeURIComponent(key);
      const normalized = await get("/api/admin-read/event-groups" + query);
      assert.equal(normalized.body.type, "any", query);
      assert.deepEqual(normalized.body.groups, all.body.groups, query);
      assert.equal(normalized.stats.statements, all.stats.statements, query);
      const withVisibility = await get("/api/admin-read/event-groups?visibility=private&type=" + encodeURIComponent(key));
      assert.equal(withVisibility.body.type, "any", key);
      assert.equal(withVisibility.body.visibility, "private", key);
      assert.deepEqual(withVisibility.body.groups, privateOnly.body.groups, key);
    }
  });

  test("contracts: every endpoint response parses with its zod schema (and a malformed body does not)", async () => {
    const C = await import("@flamenode/contracts");
    const cases = [
      ["/users", C.AdminUsersResponseSchema],
      ["/users?view=xid", C.AdminUsersResponseSchema],
      ["/users?view=permissions", C.AdminUsersResponseSchema],
      ["/users?view=links", C.AdminUsersRedirectResponseSchema],
      ["/users/u_alice", C.AdminUserDetailResponseSchema],
      ["/videos", C.AdminVideosResponseSchema],
      ["/videos?status=review", C.AdminVideosResponseSchema],
      ["/events", C.AdminEventsResponseSchema],
      ["/moderation", C.AdminModerationResponseSchema],
      ["/x-link-requests", C.AdminXLinkRequestsResponseSchema],
      ["/x-id-merges", C.AdminXIdMergesResponseSchema],
      ["/x-id-merges?view=reverts", C.AdminXIdMergesResponseSchema],
      ["/x-id-merges?impact=mg1", C.AdminXIdMergesResponseSchema],
      ["/events/templates", C.AdminEventTemplatesResponseSchema],
      ["/events/new?template=tpl2", C.AdminEventNewResponseSchema],
      ["/event-groups", C.AdminEventGroupsResponseSchema],
      ["/event-groups/eg1", C.AdminEventGroupDetailResponseSchema],
    ];
    for (const [path, schema] of cases) {
      const r = await get(`/api/admin-read${path}`);
      const parsed = schema.safeParse(r.body);
      assert.ok(parsed.success, `${path}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues.slice(0, 3))}`);
    }
    assert.equal(C.AdminUsersResponseSchema.safeParse({ view: "discord" }).success, false);
    const denied = await call("/api/admin-read/users", "tok-alice");
    assert.ok(C.AdminReadErrorSchema.safeParse(denied.body).success);
  });

  test("guard parity with middleware/adminReadGuard.ts: same status for 503 / 401 / banned 403 / non-admin 403 / admin", async () => {
    // The inline guard (sessionMiddleware + requireAuth + role check) is kept on purpose: the SPA reads the
    // { error: "Forbidden", redirect: "/dashboard" } hint (CURRENT (admin)/layout.tsx redirect) and the capitalised
    // codes, which adminReadGuardMiddleware (lowercase codes, no redirect) does not produce. Statuses must match.
    const { Hono } = await import("hono");
    const { adminReadGuardMiddleware } = await import("../src/middleware/adminReadGuard.ts");
    const shared = new Hono();
    shared.use("*", async (c, next) => {
      const mode = c.req.header("x-mode");
      if (mode === "unavailable") c.set("sessionState", "unavailable");
      else if (mode) c.set("user", { id: "u", role: mode === "user" ? "user" : "admin", is_banned: mode === "banned" ? 1 : 0 });
      else c.set("user", null);
      await next();
    });
    shared.use("*", adminReadGuardMiddleware());
    shared.get("/", (c) => c.json({ ok: true }));
    const reference = async (mode) => (await shared.request("/", { headers: mode ? { "x-mode": mode } : {} })).status;
    const failSessionLookup = createD1(sqlite);
    const prepare = failSessionLookup.prepare;
    failSessionLookup.prepare = (text) => {
      if (/session/i.test(text)) throw new Error("db down");
      return prepare(text);
    };
    const actual = {
      unavailable: (await call("/api/admin-read/users", "tok-root", { d1: failSessionLookup })).status,
      anonymous: (await call("/api/admin-read/users", null)).status,
      banned: (await call("/api/admin-read/users", "tok-badmin")).status,
      user: (await call("/api/admin-read/users", "tok-alice")).status,
      moderator: (await call("/api/admin-read/users", "tok-bob")).status,
      admin: (await call("/api/admin-read/users", "tok-root")).status,
    };
    assert.deepEqual(actual, { unavailable: 503, anonymous: 401, banned: 403, user: 403, moderator: 403, admin: 200 });
    assert.equal(await reference("unavailable"), actual.unavailable);
    assert.equal(await reference(null), actual.anonymous);
    assert.equal(await reference("banned"), actual.banned);
    assert.equal(await reference("user"), actual.user);
    assert.equal(await reference("admin"), actual.admin);
  });

  test("T04 responses never carry secrets (tokens, audit before/after payloads, session data)", async () => {
    for (const path of ["/users/u_alice", "/users", "/videos", "/events", "/moderation", "/users?view=xid", "/x-link-requests"]) {
      const text = JSON.stringify((await get(`/api/admin-read${path}`)).body);
      assert.doesNotMatch(text, /sessionToken|tok-|"secret"|before_json|after_json|inverse_patch|actor_snapshot/, path);
    }
  });

  test("S2 budget summary (informational): max D1 statements and binds per endpoint", async () => {
    const summary = {};
    for (const path of ["/users", "/users?q=alice&status=active", "/users?view=xid&q=alice", "/users?view=permissions", "/users/u_alice", "/videos?q=a&event=a-open&status=review", "/events?filter=accepting&q=a", "/moderation?overdue=1"]) {
      const r = await get(`/api/admin-read${path}`);
      summary[path] = { statements: r.stats.statements, binds: r.stats.maxBinds };
    }
    console.log("[MIG-0625] D1 usage per request", JSON.stringify(summary));
    assert.ok(Object.values(summary).every((s) => s.statements <= 3 && s.binds <= 100));
  });
}
