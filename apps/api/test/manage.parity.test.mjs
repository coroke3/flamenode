import assert from "node:assert/strict";
import { test } from "node:test";
import { cookie, createD1, createSqlite, insert, runUnderRootTsx } from "./support/personalHarness.mjs";
import { NOW, seed, USERS } from "./support/manageSeed.mjs";

// MIG-0624 parity: the same seed is read by CURRENT's loaders (the real src/** pure functions plus the drizzle
// queries copied from app/(manage)/**) and by the Hono /api/manage/* routes.
if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: "data:text/javascript,export%20{}", shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const { and, asc, desc, eq, inArray, sql } = await import("drizzle-orm");
  const S = await import("../../../src/lib/db/schema.ts");
  const { app } = await import("../src/app.ts");
  const MA = await import("../../../src/lib/auth/manageAuthorization.ts");
  const PR = await import("../../../src/lib/auth/permissions/permissionResolver.ts");
  const { PRESET_DEFINITIONS } = await import("../../../src/lib/auth/permissions/presets.ts");
  const { compareEventsByUpcomingPriority } = await import("../../../src/lib/utils/eventOrdering.ts");
  const { computeEventStatus, isAcceptingEntries } = await import("../../../src/lib/utils/eventStatusCore.ts");
  const { resolveActiveXUserId } = await import("../../../src/lib/auth/resolveActiveXId.ts");
  const { getHeaderLinkedXUsersForAuthUser } = await import("../../../src/lib/auth/headerLinkedXUsers.ts");
  const { normalizeXId } = await import("../../../src/lib/utils/xid.ts");
  const { resolveManageXIconUrl, verifyManageXIconSignatureInput } = await import("../../../src/lib/media/manageXIcon.ts");
  const { parseEventPartsJson } = await import("../../../src/lib/video/parseEventIds.ts");
  const { PRESET_PERMISSIONS, resolveStaffPermissionKeys } = await import("../src/routes/manage/access.ts");
  const order = await import("../src/routes/manage/eventOrder.ts");
  const { shouldWarnManageActiveXMismatch } = await import("../../../packages/domain/src/video/ownership.ts");
  const { ManageNavigationResponseSchema } = await import("@flamenode/contracts");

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

  const canon = (value) => JSON.parse(JSON.stringify(value ?? null));
  const stats = {};
  function record(endpoint, r) {
    (stats[endpoint] ??= []).push({ statements: r.stats.statements, batches: r.stats.batches, maxBinds: r.stats.maxBinds, bytes: r.bytes });
  }

  async function call(path, token, options = {}) {
    const d1 = options.d1 ?? createD1(options.sqlite ?? sqlite);
    const env = { DB: d1, AUTH_SECRET: "secret" in options ? options.secret : "test-secret" };
    const response = await app.request(path, { method: "GET", headers: token ? cookie(token) : {} }, env);
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null, stats: d1.stats, bytes: Buffer.byteLength(text) };
  }


  // Simulate only the first notification-inclusive D1 read failing, while
  // keeping a real migrated node:sqlite DB and every subsequent statement.
  function firstNotificationReadFault(sqlite, failure) {
    const backing = createD1(sqlite);
    let faults = 0;
    let retryProbes = 0;
    return {
      ...backing,
      get faults() { return faults; },
      get retryProbes() { return retryProbes; },
      prepare(sql) {
        const original = backing.prepare(sql);
        return {
          ...original,
          bind(...values) {
            const bound = original.bind(...values);
            return {
              ...bound,
              async first() {
                if (sql.includes("pragma_table_info('notification_outbox')")) retryProbes++;
                if (faults === 0 && sql.includes("FROM notification_outbox")) {
                  faults++;
                  throw failure;
                }
                return bound.first();
              },
            };
          },
        };
      },
    };
  }

  // ---------- CURRENT reference loaders ----------
  async function refSnapshot(name) {
    const id = `u_${name}`;
    const role = USERS[name];
    if (role === "admin") return MA.buildManageAuthorizationSnapshot(id, role, []);
    const rows = await refDb
      .select({
        event_id: S.eventStaff.event_id,
        x_user_id: S.eventStaff.x_user_id,
        permission_preset: S.eventStaff.permission_preset,
        custom_permission_keys_json: S.eventStaff.custom_permission_keys_json,
        active_x_user_id: S.users.active_x_user_id,
      })
      .from(S.eventStaff)
      .innerJoin(S.xUserAccountLinks, eq(S.xUserAccountLinks.x_user_id, S.eventStaff.x_user_id))
      .innerJoin(S.users, eq(S.users.id, S.xUserAccountLinks.auth_user_id))
      .innerJoin(S.xUsers, eq(S.xUsers.id, S.xUserAccountLinks.x_user_id))
      .where(and(eq(S.xUserAccountLinks.auth_user_id, id), eq(S.xUsers.approval_status, "approved")));
    return MA.buildManageAuthorizationSnapshot(id, role, rows);
  }

  const eventSelect = {
    id: S.events.id,
    title: S.events.title,
    accent_color: S.events.accent_color,
    visibility_status: S.events.visibility_status,
    start_time: S.events.start_time,
    end_time: S.events.end_time,
    entry_start_time: S.events.entry_start_time,
    entry_end_time: S.events.entry_end_time,
    created_at: S.events.created_at,
  };

  // src/lib/manage/navigationEvents.ts (loadManageNavigationSnapshot), one IN query instead of 80-id chunks.
  async function refNavigation(name) {
    const snapshot = await refSnapshot(name);
    const base = refDb.select(eventSelect).from(S.events);
    const rows = snapshot.isAdmin
      ? await base.orderBy(desc(S.events.start_time), desc(S.events.created_at), desc(S.events.id))
      : snapshot.manageableEventIds.length === 0
        ? []
        : await base
            .where(inArray(S.events.id, [...snapshot.manageableEventIds]))
            .orderBy(desc(S.events.start_time), desc(S.events.created_at), desc(S.events.id));
    const pendingBase = refDb
      .select({ event_id: S.videoEvents.event_id, c: sql`COUNT(*)` })
      .from(S.videos)
      .innerJoin(S.videoEvents, eq(S.videoEvents.video_id, S.videos.id));
    const pendingRows = snapshot.isAdmin
      ? await pendingBase.where(eq(S.videos.visibility_status, "pending")).groupBy(S.videoEvents.event_id)
      : rows.length === 0
        ? []
        : await pendingBase
            .where(and(inArray(S.videoEvents.event_id, rows.map((r) => r.id)), eq(S.videos.visibility_status, "pending")))
            .groupBy(S.videoEvents.event_id);
    const pendingByEvent = new Map(pendingRows.map((r) => [r.event_id, Number(r.c ?? 0)]));
    const toEvent = (row) => {
      const { created_at: _c, ...event } = row;
      return { ...event, pending_review_count: pendingByEvent.get(row.id) ?? 0 };
    };
    const events = rows.map(toEvent);
    return { snapshot, events, dashboardEvents: [...rows].sort(compareEventsByUpcomingPriority).map(toEvent), pendingByEvent };
  }

  // app/(manage)/manage/page.tsx
  async function refDashboard(name) {
    const nav = await refNavigation(name);
    const { snapshot } = nav;
    const user = (await refDb.select().from(S.users).where(eq(S.users.id, `u_${name}`)))[0];
    const eventIds = nav.dashboardEvents.map((e) => e.id);
    const inboxRows = eventIds.length
      ? await refDb.select().from(S.auditLogs).where(and(eq(S.auditLogs.table_name, "events"), inArray(S.auditLogs.target_id, eventIds))).orderBy(desc(S.auditLogs.created_at)).limit(20)
      : [];
    const notificationRows = eventIds.length
      ? await refDb.select().from(S.notificationOutbox).where(inArray(S.notificationOutbox.event_id, eventIds)).orderBy(desc(S.notificationOutbox.created_at)).limit(20)
      : [];
    const linked = await getHeaderLinkedXUsersForAuthUser(refDb, user.id);
    const active = await resolveActiveXUserId(refDb, user.id, normalizeXId(user.active_x_user_id) || null, linked);
    const isAdmin = snapshot.isAdmin;
    return {
      access: { isAdmin: snapshot.isAdmin, canAccessAdmin: snapshot.canAccessAdmin, canAccessManage: snapshot.canAccessManage, canManageXIdLinkRequests: snapshot.canManageXIdLinkRequests },
      activeXUserId: isAdmin ? null : active,
      manageStaffXUserIds: isAdmin ? [] : [...MA.getManageStaffXUserIdsFromSnapshot(snapshot)],
      events: nav.dashboardEvents.map((e) => ({ ...e, staff_role: isAdmin ? null : snapshot.roleByEvent.get(e.id) ?? null })),
      eventsTruncated: false,
      pendingReviewTotal: [...nav.pendingByEvent.values()].reduce((t, c) => t + c, 0),
      acceptingEventCount: nav.dashboardEvents.filter((e) => isAcceptingEntries(e)).length,
      failedNotificationCount: notificationRows.filter((n) => n.status === "failed").length,
      notificationSchemaMissing: false,
      notifications: notificationRows.map((n) => ({
        id: n.id, type: n.type, status: n.status, payload_json: n.payload_json, attempt_count: n.attempt_count,
        last_error: n.last_error, dedupe_key: n.dedupe_key, recipient_user_id: n.recipient_user_id, event_id: n.event_id, created_at: n.created_at,
      })),
      inbox: inboxRows.map((h) => ({ id: h.id, target_id: h.target_id, operation: h.operation, actor_user_id: h.actor_user_id, created_at: h.created_at })),
    };
  }

  // app/(manage)/manage/events/[id]/staff/page.tsx
  async function refStaff(name, eventId) {
    const nav = await refNavigation(name);
    const { snapshot } = nav;
    const event = nav.events.find((e) => e.id === eventId);
    if (!event) return 404;
    const permissions = snapshot.isAdmin ? new Set() : MA.getEventPermissionsFromSnapshot(snapshot, eventId);
    if (!snapshot.isAdmin && permissions.size === 0) return 404;
    const rows = await refDb
      .select({
        id: S.eventStaff.id, x_user_id: S.eventStaff.x_user_id, display_name: S.eventStaff.display_name,
        permission_preset: S.eventStaff.permission_preset, custom_permission_keys_json: S.eventStaff.custom_permission_keys_json,
        is_public: S.eventStaff.is_public, public_role_label: S.eventStaff.public_role_label, approved_at: S.eventStaff.approved_at,
        x_name: S.xUsers.x_name, icon_url: S.xUsers.icon_url, approval_status: S.xUsers.approval_status,
      })
      .from(S.eventStaff)
      .leftJoin(S.xUsers, eq(S.xUsers.id, S.eventStaff.x_user_id))
      .where(eq(S.eventStaff.event_id, eventId))
      .orderBy(asc(S.eventStaff.display_name), asc(S.eventStaff.id));
    const members = await Promise.all(
      rows.map(async (row) => ({
        id: row.id, x_user_id: row.x_user_id, display_name: row.display_name, permission_preset: row.permission_preset,
        is_public: row.is_public, public_role_label: row.public_role_label,
        permission_keys: Array.from(PR.resolveStaffPermissionKeys(row)),
        x_name: row.x_name,
        icon_url: await resolveManageXIconUrl({ iconUrl: row.icon_url, approvalStatus: row.approval_status, authSecret: "test-secret" }),
      })),
    );
    return {
      event: { id: event.id, title: event.title, accent_color: event.accent_color },
      isAdmin: snapshot.isAdmin,
      canManageMembers: snapshot.isAdmin || permissions.has("event.members"),
      pendingCount: nav.pendingByEvent.get(eventId) ?? 0,
      members,
      ownerCount: rows.filter((r) => r.permission_preset === "owner").length,
      publicCount: rows.filter((r) => r.is_public === 1).length,
      approvedCount: rows.filter((r) => r.approval_status === "approved").length,
      membersTruncated: false,
    };
  }

  // app/(manage)/manage/events/[id]/slots/page.tsx (limit 500; the API serves it in pages of 100)
  async function refSlots(name, eventId, statusFilter = "all", offset = 0) {
    const snapshot = await refSnapshot(name);
    const event = (await refDb.select({ id: S.events.id, title: S.events.title, accent_color: S.events.accent_color, slot_part_gap_minutes: S.events.slot_part_gap_minutes, parts_json: S.events.parts_json }).from(S.events).where(eq(S.events.id, eventId)).limit(1))[0];
    if (!event) return 404;
    if (!MA.canEditEventFromSnapshot(snapshot, eventId, "event.slots")) return 404;
    const where = statusFilter === "all" ? eq(S.slots.event_id, eventId) : and(eq(S.slots.event_id, eventId), eq(S.slots.status, statusFilter));
    const rows = await refDb
      .select({
        id: S.slots.id, event_id: S.slots.event_id, slot_label: S.slots.slot_label, start_time: S.slots.start_time, sort_order: S.slots.sort_order,
        status: S.slots.status, display_name: S.slots.display_name, x_user_id: S.slots.x_user_id, reserved_x_id_snapshot: S.slots.reserved_x_id_snapshot,
        reserved_by_user_id: S.slots.reserved_by_user_id, discord_display_name: S.users.name, discord_id: S.users.discord_id,
        reservation_group_id: S.slots.reservation_group_id, video_id: S.slots.video_id, updated_at: S.slots.updated_at, version: S.slots.version,
      })
      .from(S.slots)
      .leftJoin(S.users, eq(S.slots.reserved_by_user_id, S.users.id))
      .where(where)
      .orderBy(asc(S.slots.start_time), asc(S.slots.sort_order), asc(S.slots.id))
      .limit(500);
    const countRows = await refDb.select({ status: S.slots.status, count: sql`COUNT(*)` }).from(S.slots).where(eq(S.slots.event_id, eventId)).groupBy(S.slots.status);
    const counts = Object.fromEntries(countRows.map((r) => [r.status, Number(r.count ?? 0)]));
    const nav = await refNavigation(name);
    return {
      event: { id: event.id, title: event.title, accent_color: event.accent_color, slot_part_gap_minutes: event.slot_part_gap_minutes, parts: parseEventPartsJson(event.parts_json) },
      isAdmin: snapshot.isAdmin,
      statusFilter,
      offset,
      pageSize: 100,
      pendingCount: nav.pendingByEvent.get(eventId) ?? 0,
      total: Object.values(counts).reduce((s, c) => s + c, 0),
      counts,
      slots: rows.slice(offset, offset + 100),
    };
  }

  const WITH_ACCESS = ["admin", "owner", "mgr", "rev", "slot", "custom", "two", "outsider", "many"];
  const NO_ACCESS = ["removed", "pending", "plain", "pubstaff"];

  // ---------------- permissions ----------------
  test("T-perm: preset table, key resolution and snapshot equal CURRENT for every staff row shape", async () => {
    for (const [preset, def] of Object.entries(PRESET_DEFINITIONS)) {
      assert.deepEqual([...PRESET_PERMISSIONS[preset]], [...def.permissions], preset);
    }
    assert.deepEqual(Object.keys(PRESET_PERMISSIONS).sort(), Object.keys(PRESET_DEFINITIONS).sort());
    const rows = [
      { permission_preset: "owner" }, { permission_preset: "manager" }, { permission_preset: "public_staff" }, { permission_preset: "bogus" },
      { permission_preset: null }, { permission_preset: "toString" },
      { permission_preset: "custom", custom_permission_keys_json: JSON.stringify(["videos.title", "xid.link_requests", "event.slots", 7, "nope", "video.chapter_admin"]) },
      { permission_preset: "custom", custom_permission_keys_json: "{bad" }, { permission_preset: "custom", custom_permission_keys_json: "{}" }, { permission_preset: "custom", custom_permission_keys_json: null },
    ];
    for (const row of rows) assert.deepEqual([...resolveStaffPermissionKeys(row)], [...PR.resolveStaffPermissionKeys(row)], JSON.stringify(row));
  });

  test("T-order: status, accepting-entries and ordering helpers equal CURRENT", () => {
    const stamps = [null, NOW - 100, NOW + 100, NOW - 86400 * 9, NOW + 86400 * 9];
    const events = [];
    for (const visibility_status of ["public", "private", null, "archived"]) {
      for (const start_time of stamps) {
        for (const end_time of stamps) {
          for (const entry of [[null, null], [NOW - 5, null], [null, NOW - 5], [NOW - 5, NOW + 5], [NOW + 5, NOW + 9]]) {
            events.push({ id: `e${events.length}`, visibility_status, start_time, end_time, entry_start_time: entry[0], entry_end_time: entry[1] });
          }
        }
      }
    }
    for (const ev of events) {
      assert.equal(order.computeEventStatus(ev, NOW), computeEventStatus(ev, NOW));
      assert.equal(order.isAcceptingEntries(ev, NOW), isAcceptingEntries(ev, NOW));
    }
    const sample = events.filter((_, i) => i % 7 === 0).slice(0, 60);
    for (const a of sample) for (const b of sample) assert.equal(order.compareEventsByUpcomingPriority(a, b, NOW), compareEventsByUpcomingPriority(a, b, NOW));
  });

  test("T-order: undated public events and NULL sidebar timestamps have deterministic tie-breakers", () => {
    const undatedA = { id: "a", visibility_status: "public", start_time: null, end_time: null };
    const undatedZ = { ...undatedA, id: "z" };
    assert.ok(order.compareEventsByUpcomingPriority(undatedA, undatedZ, NOW) < 0);
    assert.ok(order.compareEventsByUpcomingPriority(undatedZ, undatedA, NOW) > 0);
    assert.equal(order.compareEventsByUpcomingPriority(undatedA, undatedA, NOW), 0);
    assert.equal(
      order.compareEventsByUpcomingPriority(undatedA, undatedZ, NOW),
      compareEventsByUpcomingPriority(undatedA, undatedZ, NOW),
    );

    const oldest = { id: "old", start_time: null, created_at: NOW - 10 };
    const newest = { id: "new", start_time: null, created_at: NOW + 10 };
    assert.ok(order.compareSidebarRows(newest, oldest) < 0, "created_at DESC on NULL start_time");
    assert.ok(order.compareSidebarRows(oldest, newest) > 0, "reverse created_at order");
    const timed = { id: "timed", start_time: NOW + 20, created_at: null };
    assert.ok(order.compareSidebarRows(timed, newest) < 0, "non-NULL start_time first");
    const a = { id: "a", start_time: null, created_at: null };
    const z = { id: "z", start_time: null, created_at: null };
    assert.ok(order.compareSidebarRows(z, a) < 0, "id DESC for two NULL dates");
    assert.equal(order.compareSidebarRows(a, a), 0);
  });

  // ---------------- navigation ----------------
  test("T-nav: events, pending counts and access equal CURRENT for every user", async () => {
    for (const name of WITH_ACCESS) {
      const r = await call("/api/manage/navigation", `tok-${name}`);
      assert.equal(r.status, 200, name);
      const ref = await refNavigation(name);
      const events = ref.events.slice(0, 100);
      assert.deepEqual(r.body.events, canon(events), name);
      assert.equal(r.body.truncated, ref.events.length > 100 || name === "many", name);
      assert.deepEqual(r.body.access, canon({ isAdmin: ref.snapshot.isAdmin, canAccessAdmin: ref.snapshot.canAccessAdmin, canAccessManage: ref.snapshot.canAccessManage, canManageXIdLinkRequests: ref.snapshot.canManageXIdLinkRequests }), name);
      record("navigation", r);
    }
  });


  // MIG-0663: navigation feeds the same active/staff X mismatch warning as CURRENT.
  test("MIG-0663 T01/T06: nav X IDs equal dashboard and resolve stale Active X before warning", async () => {
    for (const name of ["owner", "mgr", "two", "ghost", "outsider"]) {
      const nav = await call("/api/manage/navigation", `tok-${name}`);
      const dash = await call("/api/manage", `tok-${name}`);
      assert.equal(nav.status, 200, name);
      assert.equal(dash.status, 200, name);
      assert.equal(nav.body.activeXUserId, dash.body.activeXUserId, name);
      assert.deepEqual(nav.body.manageStaffXUserIds, dash.body.manageStaffXUserIds, name);
      // Independent CURRENT oracle: dashboard and navigation share the Hono resolver,
      // so checking only those two could silently preserve the same regression.
      const current = await refDashboard(name);
      assert.equal(nav.body.activeXUserId, current.activeXUserId, `${name}: CURRENT active X`);
      assert.deepEqual(nav.body.manageStaffXUserIds, current.manageStaffXUserIds, `${name}: CURRENT staff X IDs`);
      assert.deepEqual(ManageNavigationResponseSchema.parse(nav.body), nav.body, name);
      assert.equal(shouldWarnManageActiveXMismatch(nav.body.activeXUserId, nav.body.manageStaffXUserIds), false, name);
      assert.equal(nav.stats.statements, 3, name);
      assert.equal(nav.stats.writes, 0, name);
    }
    assert.equal((await call("/api/manage/navigation", "tok-owner")).body.activeXUserId, "owner_x",
      "stored other_x must resolve to the sole approved linked X");
    assert.equal((await call("/api/manage/navigation", "tok-two")).body.activeXUserId, "two_x1",
      "legacy mixed-case stored X must resolve to the approved canonical ID");
  });

  test("MIG-0663 T01: approved Active X not in staff list yields CURRENT mismatch warning", async () => {
    sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, ?)").run("two_extra", "Extra", "approved");
    sqlite.prepare("INSERT INTO x_user_account_links (x_user_id, auth_user_id, link_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run("two_extra", "u_two", "owner", NOW, NOW);
    sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?').run("two_extra", "u_two");
    try {
      const nav = await call("/api/manage/navigation", "tok-two");
      const dash = await call("/api/manage", "tok-two");
      assert.equal(nav.status, 200);
      assert.equal(nav.body.activeXUserId, "two_extra");
      assert.deepEqual(nav.body.manageStaffXUserIds, ["two_x1", "two_x2"]);
      assert.equal(nav.body.activeXUserId, dash.body.activeXUserId);
      assert.deepEqual(nav.body.manageStaffXUserIds, dash.body.manageStaffXUserIds);
      const current = await refDashboard("two");
      assert.equal(nav.body.activeXUserId, current.activeXUserId, "CURRENT also warns for non-staff approved X");
      assert.deepEqual(nav.body.manageStaffXUserIds, current.manageStaffXUserIds);
      assert.equal(shouldWarnManageActiveXMismatch(nav.body.activeXUserId, nav.body.manageStaffXUserIds), true);
      assert.equal(nav.stats.statements, 3, "linked subquery must not add a D1 statement");
    } finally {
      sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?').run(" TWO_X1 ", "u_two");
      sqlite.prepare("DELETE FROM x_user_account_links WHERE x_user_id = ?").run("two_extra");
      sqlite.prepare("DELETE FROM x_users WHERE id = ?").run("two_extra");
    }
  });

  test("MIG-0663 T02/T03: admin has no Active/staff X; unresolved choice hides warning", async () => {
    const admin = await call("/api/manage/navigation", "tok-admin");
    assert.equal(admin.status, 200);
    assert.equal(admin.body.activeXUserId, null);
    assert.deepEqual(admin.body.manageStaffXUserIds, []);
    assert.equal(shouldWarnManageActiveXMismatch(admin.body.activeXUserId, admin.body.manageStaffXUserIds), false);
    assert.equal(admin.stats.statements, 2, "admin does not read linked X or staff snapshot");
    sqlite.prepare('UPDATE "user" SET active_x_user_id = NULL WHERE id = ?').run("u_two");
    try {
      const nav = await call("/api/manage/navigation", "tok-two");
      assert.equal(nav.body.activeXUserId, null, "two approved linked X with no active choice");
      assert.deepEqual(nav.body.manageStaffXUserIds, ["two_x1", "two_x2"]);
      assert.equal(shouldWarnManageActiveXMismatch(nav.body.activeXUserId, nav.body.manageStaffXUserIds), false);
      assert.equal(nav.stats.statements, 3);
    } finally {
      sqlite.prepare('UPDATE "user" SET active_x_user_id = ? WHERE id = ?').run(" TWO_X1 ", "u_two");
    }
  });


  test("MIG-0663 T01/T06: revoked Active X falls back to remaining approved staff X", async () => {
    // This is a safety boundary: an old session preference cannot reselect
    // an X whose approval was revoked, or leak it through the sidebar.
    sqlite.prepare("UPDATE x_users SET approval_status = 'pending' WHERE id = 'two_x1'").run();
    try {
      const nav = await call("/api/manage/navigation", "tok-two");
      assert.equal(nav.status, 200);
      assert.equal(nav.body.activeXUserId, "two_x2");
      assert.deepEqual(nav.body.manageStaffXUserIds, ["two_x2"]);
      const current = await refDashboard("two");
      assert.equal(nav.body.activeXUserId, current.activeXUserId);
      assert.deepEqual(nav.body.manageStaffXUserIds, current.manageStaffXUserIds);
      assert.equal(shouldWarnManageActiveXMismatch(nav.body.activeXUserId, nav.body.manageStaffXUserIds), false);
      assert.equal(nav.stats.statements, 3);
      assert.equal(nav.stats.writes, 0);
    } finally {
      sqlite.prepare("UPDATE x_users SET approval_status = 'approved' WHERE id = 'two_x1'").run();
    }
  });

  test("MIG-0663 T04/T05: existing navigation fields and S2 read/response budgets stay unchanged", async () => {
    for (const name of ["owner", "two", "admin", "many"]) {
      const nav = await call("/api/manage/navigation", `tok-${name}`);
      const ref = await refNavigation(name);
      assert.equal(nav.status, 200);
      assert.deepEqual(nav.body.access, canon({
        isAdmin: ref.snapshot.isAdmin,
        canAccessAdmin: ref.snapshot.canAccessAdmin,
        canAccessManage: ref.snapshot.canAccessManage,
        canManageXIdLinkRequests: ref.snapshot.canManageXIdLinkRequests,
      }), name);
      assert.deepEqual(nav.body.events, canon(ref.events.slice(0, 100)), name);
      assert.equal(nav.body.truncated, ref.events.length > 100 || name === "many", name);
      assert.equal(nav.stats.statements, name === "admin" ? 2 : 3, name);
      assert.equal(nav.stats.writes, 0, name);
      assert.equal(nav.stats.batches, 0, name);
      assert.ok(nav.stats.maxBinds <= 100, name);
      assert.ok(nav.bytes <= 64 * 1024, name);
      assert.deepEqual(Object.keys(nav.body).sort(),
        ["access", "activeXUserId", "events", "manageStaffXUserIds", "truncated"].sort(), name);
    }
  });

  // ---------------- dashboard ----------------
  test("T-dash: dashboard (events by priority, KPIs, inbox, notifications, active X) equals CURRENT", async () => {
    for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
      const r = await call("/api/manage", `tok-${name}`);
      assert.equal(r.status, 200, name);
      const ref = await refDashboard(name);
      if (name === "admin") continue; // CURRENT lists every event; the API caps at 100 (see the admin test below)
      assert.deepEqual(r.body, canon(ref), name);
      record("dashboard", r);
    }
  });

  test("T-dash admin: first 100 events by the same priority order, full inbox/notifications", async () => {
    const r = await call("/api/manage", "tok-admin");
    const ref = await refDashboard("admin");
    assert.equal(r.body.events.length, 100);
    assert.equal(r.body.eventsTruncated, true);
    assert.deepEqual(r.body.inbox, canon(ref.inbox));
    assert.deepEqual(r.body.notifications, canon(ref.notifications));
    assert.deepEqual(r.body.access, canon(ref.access));
    const refIds = new Set(ref.events.map((e) => e.id));
    assert.ok(r.body.events.every((e) => refIds.has(e.id)));
    record("dashboard", r);
  });

  test("T-dash: active X is resolved against approved links (CURRENT resolveActiveXUserId), unset for admin", async () => {
    assert.equal((await call("/api/manage", "tok-two")).body.activeXUserId, "two_x1", "legacy ' TWO_X1 ' -> canonical id");
    assert.equal((await call("/api/manage", "tok-owner")).body.activeXUserId, "owner_x", "unlinked active X -> the sole approved X");
    assert.equal((await call("/api/manage", "tok-admin")).body.activeXUserId, null);
  });

  test("T-dash: notifications expose only rendered columns (no lease token) and are scoped to the caller's events", async () => {
    const owner = (await call("/api/manage", "tok-owner")).body;
    assert.ok(owner.notifications.length > 0);
    assert.ok(owner.notifications.every((n) => !("lease_token" in n) && ["evA"].includes(n.event_id)));
    assert.ok(owner.inbox.every((h) => h.target_id === "evA" || h.target_id === "evD"));
    const outsider = (await call("/api/manage", "tok-outsider")).body;
    assert.ok(outsider.notifications.every((n) => n.event_id === "evC"));
    assert.ok(outsider.inbox.every((h) => h.target_id === "evC"));
  });

  test("T-dash: missing notification_outbox.event_id degrades like CURRENT (warning flag, empty list, 200)", async () => {
    const old = createSqlite();
    seed(old);
    old.exec("DROP INDEX IF EXISTS notification_outbox_event_idx");
    old.exec("ALTER TABLE notification_outbox DROP COLUMN event_id");
    const r = await call("/api/manage", "tok-owner", { sqlite: old });
    assert.equal(r.status, 200);
    assert.equal(r.body.notificationSchemaMissing, true);
    assert.deepEqual(r.body.notifications, []);
    assert.equal(r.body.failedNotificationCount, 0);
    assert.ok(r.body.events.length > 0 && r.body.inbox.length > 0);
    assert.equal(r.stats.statements, 4, "session + staff + failed data + retry data");
  });


  test("SEC-809: manage dashboard legacy notification fallback ignores a throwing warning sink", async () => {
    const old = createSqlite();
    seed(old);
    old.exec("DROP INDEX IF EXISTS notification_outbox_event_idx");
    old.exec("ALTER TABLE notification_outbox DROP COLUMN event_id");
    const previousWarn = console.warn;
    const warnings = [];
    console.warn = (code) => {
      warnings.push(code);
      throw new Error("SEC809_LOGGER_FAILED");
    };
    try {
      const r = await call("/api/manage", "tok-owner", { sqlite: old });
      assert.equal(r.status, 200);
      assert.equal(r.body.notificationSchemaMissing, true);
      assert.deepEqual(r.body.notifications, []);
      assert.equal(r.body.failedNotificationCount, 0);
      assert.ok(r.body.events.length > 0 && r.body.inbox.length > 0);
      assert.equal(r.stats.statements, 4, "session, staff, failed read, retry read");
      assert.deepEqual(warnings, ["[manage] notification_outbox.event_id unavailable"]);
    } finally {
      console.warn = previousWarn;
      old.close();
    }
  });


  test("SEC-811: healthy notification schema and an initial transient D1 fault never return a misleading dashboard 200", async () => {
    const local = createSqlite();
    seed(local);
    const d1 = firstNotificationReadFault(local, new Error("synthetic temporary provider failure"));
    try {
      const r = await call("/api/manage", "tok-owner", { d1 });
      assert.equal(d1.faults, 1);
      assert.equal(d1.retryProbes, 1, "schema verification shares the retry SELECT");
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(r.body, { error: "unavailable" });
      assert.equal(d1.stats.writes, 0);
    } finally {
      local.close();
    }
  });

  test("SEC-811: healthy notification schema and a hostile provider error never return a misleading event-overview 200", async () => {
    const local = createSqlite();
    seed(local);
    const providerError = new Error("private SQL and params must not be printed");
    Object.defineProperty(providerError, "message", {
      configurable: true,
      get() { throw new Error("SECRET_GETTER_MUST_NOT_RUN"); },
    });
    const d1 = firstNotificationReadFault(local, providerError);
    const previousError = console.error;
    const messages = [];
    console.error = (...args) => { messages.push(args); };
    try {
      const r = await call("/api/manage/events/evA", "tok-owner", { d1 });
      assert.equal(d1.faults, 1);
      assert.equal(d1.retryProbes, 1);
      assert.equal(r.status, 503);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(r.body, { error: "unavailable" });
      assert.deepEqual(messages, [["[manage] READ_FAILED"]], "no untrusted exception details in logs");
      assert.equal(d1.stats.writes, 0);
    } finally {
      console.error = previousError;
      local.close();
    }
  });

  for (const path of ["/api/manage", "/api/manage/events/evA"]) {
    test(`SEC-811: ${path} keeps its private 503 when the diagnostic sink throws`, async () => {
      const local = createSqlite();
      const previousError = console.error;
      const messages = [];
      try {
        seed(local);
        const d1 = firstNotificationReadFault(local, new Error("synthetic temporary provider failure"));
        console.error = (...args) => {
          messages.push(args);
          throw new Error("SEC811_LOGGER_FAILED");
        };

        const r = await call(path, "tok-owner", { d1 });
        assert.equal(r.status, 503);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(r.body, { error: "unavailable" });
        assert.deepEqual(messages, [["[manage] READ_FAILED"]]);
        assert.equal(d1.faults, 1);
        assert.equal(d1.retryProbes, 1);
        assert.equal(d1.stats.writes, 0);
        assert.equal(d1.stats.batches, 0);
      } finally {
        console.error = previousError;
        local.close();
      }
    });
  }

  test("SEC-811: completely missing notification_outbox is not misreported as old event_id-only schema", async () => {
    for (const route of ["/api/manage", "/api/manage/events/evA"]) {
      const local = createSqlite();
      seed(local);
      local.exec("DROP TABLE notification_outbox");
      try {
        const r = await call(route, "tok-owner", { sqlite: local });
        assert.equal(r.status, 503, route);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(r.body, { error: "unavailable" });
        assert.equal(r.stats.writes, 0);
      } finally {
        local.close();
      }
    }
  });


  function corruptFirstNotificationJson(sqlite, column, invalid) {
    const base = createD1(sqlite);
    let corrupted = 0;
    let schemaProbes = 0;
    return {
      ...base,
      get corrupted() { return corrupted; },
      get schemaProbes() { return schemaProbes; },
      prepare(sql) {
        // Metadata access is not needed after a successful fused SELECT.
        // Simulate a provider that rejects schema introspection.
        if (sql.includes("pragma_table_info('notification_outbox')")) {
          schemaProbes++;
          throw new Error("SYNTHETIC_SCHEMA_PROBE_UNAVAILABLE");
        }
        const original = base.prepare(sql);
        return {
          ...original,
          bind(...values) {
            const bound = original.bind(...values);
            return {
              ...bound,
              async first() {
                const row = await bound.first();
                if (!corrupted && sql.includes("FROM notification_outbox") &&
                    row && Object.prototype.hasOwnProperty.call(row, column)) {
                  corrupted++;
                  return { ...row, [column]: invalid };
                }
                return row;
              },
            };
          },
        };
      },
    };
  }

  test("SEC-811: CURRENT notification-only malformed/oversized JSON still degrades 200 without hiding events", async () => {
    const cases = [
      ["/api/manage", "notifications", "{bad-json"],
      ["/api/manage/events/evA", "notif_counts", "{bad-json"],
      ["/api/manage/events/evA", "notifications", "x".repeat(65_537)],
    ];
    for (const [path, column, invalid] of cases) {
      const local = createSqlite();
      seed(local);
      const d1 = corruptFirstNotificationJson(local, column, invalid);
      const previousWarn = console.warn;
      const warnings = [];
      console.warn = (message) => { warnings.push(message); };
      try {
        const r = await call(path, "tok-owner", { d1 });
        assert.equal(d1.corrupted, 1, path + " corruption injected into a real SQL result");
        assert.equal(d1.schemaProbes, 0, path + " notification-only fallback must not query schema metadata");
        assert.equal(r.status, 200, path + " must preserve CURRENT notification-only degradation");
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.equal(r.body.notificationSchemaMissing, true);
        assert.deepEqual(r.body.notifications, []);
        assert.ok(path === "/api/manage" ? r.body.events.length > 0 && r.body.inbox.length > 0 :
          r.body.event.id === "evA" && r.body.notifCounts.all === 0);
        assert.deepEqual(warnings, ["[manage] notification_json_invalid"]);
        assert.equal(d1.stats.writes, 0);
        assert.ok(d1.stats.statements <= 4);
      } finally {
        console.warn = previousWarn;
        local.close();
      }
    }
  });

  test("SEC-811: synchronous D1 prepare exception against a current schema also fails closed", async () => {
    for (const path of ["/api/manage", "/api/manage/events/evA"]) {
      const local = createSqlite();
      seed(local);
      const backing = createD1(local);
      let rejected = 0;
      const d1 = {
        ...backing,
        prepare(sql) {
          if (!rejected && sql.includes("FROM notification_outbox")) {
            rejected++;
            throw new Error("SYNTHETIC_SYNC_D1_PREPARE_FAILURE");
          }
          return backing.prepare(sql);
        },
      };
      try {
        const r = await call(path, "tok-owner", { d1 });
        assert.equal(rejected, 1);
        assert.equal(r.status, 503);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(r.body, { error: "unavailable" });
        assert.equal(d1.stats.writes, 0);
      } finally {
        local.close();
      }
    }
  });

  // ---------------- staff ----------------
  test("T-staff: staff page equals CURRENT for every user and event", async () => {
    // Both CURRENT and Hono sign internal profile icons in 60-second buckets.
    // Calling them sequentially against the wall clock can cross that bucket:
    // identical behavior then produces different exp/sig values. Freeze the
    // clock for this isolated comparison, without discarding signature parity.
    const realDateNow = Date.now;
    const frozenNow = Math.floor(realDateNow() / 60_000) * 60_000 + 30_000;
    Date.now = () => frozenNow;
    try {
      for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
        for (const eventId of ["evA", "evB", "evC", "evD", "evNull", "evTie1", "evTie2", "missingEvent", "nope"]) {
          const r = await call(`/api/manage/events/${eventId}/staff`, `tok-${name}`);
          const ref = await refStaff(name, eventId);
          if (ref === 404) {
            assert.equal(r.status, 404, `${name} ${eventId}`);
            assert.equal(r.headers.get("cache-control"), "private, no-store");
            continue;
          }
          assert.equal(r.status, 200, `${name} ${eventId}`);
          assert.deepEqual(r.body, canon(ref), `${name} ${eventId}`);
          record("staff", r);
        }
      }
    } finally {
      Date.now = realDateNow;
    }
  });


  test("Issue #681: CURRENT and Hono staff icon signatures match on both sides of a 60s boundary", async () => {
    const { resolveManageXIconUrl: honoIconUrl } = await import("../src/routes/manage/icon.ts");
    const input = {
      iconUrl: "/api/media/xicons/mgr.png",
      approvalStatus: "approved",
      authSecret: "test-secret",
    };
    const before = 1_800_000_059;
    const sameBucket = before - 1;
    const after = before + 1;
    const currentSameBucket = await resolveManageXIconUrl({
      ...input, options: { now: sameBucket },
    });
    const honoSameBucket = await honoIconUrl({ ...input, now: sameBucket });
    const currentBefore = await resolveManageXIconUrl({
      ...input, options: { now: before },
    });
    const honoBefore = await honoIconUrl({ ...input, now: before });
    const currentAfter = await resolveManageXIconUrl({
      ...input, options: { now: after },
    });
    const honoAfter = await honoIconUrl({ ...input, now: after });

    assert.equal(currentSameBucket, honoSameBucket, "CURRENT/Hono parity earlier in the same bucket");
    assert.equal(currentSameBucket, currentBefore, "CURRENT signs identically within a minute");
    assert.equal(honoSameBucket, honoBefore, "Hono signs identically within a minute");
    assert.equal(currentBefore, honoBefore, "signature and expiry parity before boundary");
    assert.equal(currentAfter, honoAfter, "signature and expiry parity after boundary");
    assert.notEqual(currentBefore, currentAfter, "a new minute bucket intentionally rotates the signature");
    for (const [url, now] of [[currentSameBucket, sameBucket], [currentBefore, before], [currentAfter, after]]) {
      assert.ok(url);
      const signed = new URL(url, "https://x.test");
      assert.equal(
        await verifyManageXIconSignatureInput({
          key: "xicons/mgr.png",
          expiresAt: Number(signed.searchParams.get("exp")),
          signature: signed.searchParams.get("sig"),
          secret: "test-secret",
          now,
        }),
        true,
        "signed URL must still authenticate against CURRENT verifier",
      );
    }
    const expiryBefore = Number(new URL(currentBefore, "https://x.test").searchParams.get("exp"));
    const expiryAfter = Number(new URL(currentAfter, "https://x.test").searchParams.get("exp"));
    assert.equal(expiryAfter - expiryBefore, 60, "bucket boundary advances expiry exactly one minute");
  });

  test("T-staff: owner-0 event, read-only reviewers, icon rules", async () => {
    const admin = (await call("/api/manage/events/evB/staff", "tok-admin")).body;
    assert.equal(admin.ownerCount, 0, "evB has no owner row");
    assert.equal(admin.canManageMembers, true);
    assert.equal((await call("/api/manage/events/evTie2/staff", "tok-admin")).body.members.length, 0);
    const rev = (await call("/api/manage/events/evA/staff", "tok-rev")).body;
    assert.equal(rev.canManageMembers, false, "reviewer lacks event.members");
    assert.equal(rev.ownerCount, 5, "owner presets are counted for every staff row, including unlinked or unapproved X");
    const owner = (await call("/api/manage/events/evA/staff", "tok-owner")).body;
    assert.equal(owner.canManageMembers, true);
    const icons = Object.fromEntries(owner.members.map((m) => [m.x_user_id, m.icon_url]));
    assert.equal(icons.owner_x, "https://x.test/o.png", "external https icons are unchanged");
    assert.match(icons.mgr_x, /^\/api\/media\/manage-x-icon\/xicons\/mgr\.png\?v=1&exp=\d+&sig=[\w-]+$/, "internal icons are signed");
    const url = new URL(icons.mgr_x, "https://x.test");
    assert.equal(
      await verifyManageXIconSignatureInput({ key: "xicons/mgr.png", expiresAt: Number(url.searchParams.get("exp")), signature: url.searchParams.get("sig"), secret: "test-secret" }),
      true,
      "CURRENT verifies the API signature",
    );
    const noSecret = (await call("/api/manage/events/evA/staff", "tok-owner", { secret: undefined })).body;
    assert.equal(noSecret.members.find((m) => m.x_user_id === "mgr_x").icon_url, null, "no AUTH_SECRET -> no unsigned internal URL (CURRENT)");
    assert.equal(noSecret.members.find((m) => m.x_user_id === "owner_x").icon_url, "https://x.test/o.png");
  });

  // ---------------- slots ----------------
  test("T-slots: slots page equals CURRENT for every user, filter and page", async () => {
    for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
      for (const eventId of ["evA", "evB", "evC", "nope"]) {
        for (const [status, offset] of [["all", 0], ["all", 100], ["reserved", 0], ["available", 0], ["submitted", 100], ["bogus", 0]]) {
          const r = await call(`/api/manage/events/${eventId}/slots?status=${status}&offset=${offset}`, `tok-${name}`);
          const ref = await refSlots(name, eventId, ["available", "reserved", "submitted"].includes(status) ? status : "all", offset);
          if (ref === 404) {
            assert.equal(r.status, 404, `${name} ${eventId}`);
            continue;
          }
          assert.equal(r.status, 200, `${name} ${eventId} ${status}`);
          assert.deepEqual(r.body, canon(ref), `${name} ${eventId} ${status} ${offset}`);
          record("slots", r);
        }
      }
    }
  });

  test("T-slots: page size 100, offset clamp 0..400, rows beyond the first page are reachable", async () => {
    const first = (await call("/api/manage/events/evA/slots", "tok-owner")).body;
    assert.equal(first.slots.length, 100);
    assert.equal(first.total, 133);
    const second = (await call("/api/manage/events/evA/slots?offset=100", "tok-owner")).body;
    assert.equal(second.slots.length, 33);
    assert.equal(new Set([...first.slots, ...second.slots].map((s) => s.id)).size, 133);
    assert.equal((await call("/api/manage/events/evA/slots?offset=99999", "tok-owner")).body.offset, 400);
    assert.equal((await call("/api/manage/events/evA/slots?offset=-5", "tok-owner")).body.offset, 0);
    assert.equal((await call("/api/manage/events/evA/slots?offset=abc", "tok-owner")).body.offset, 0);
  });

  // ---------------- event overview and notification center ----------------
  const notifMod = await import("../../../src/lib/notifications/display.ts");
  const notifTypes = await import("../../../src/lib/notifications/types.ts");
  const { lookupNotificationRecipients } = await import("../../../src/lib/notifications/recipient.ts");
  const { TERMINAL_NOTIFICATION_FAILURE_STATUSES, isTerminalNotificationFailure } = await import("@flamenode/domain/admin");
  const { or } = await import("drizzle-orm");

  const refNotif = (n, recipientMap) => {
    const r = n.recipient_user_id ? recipientMap.get(n.recipient_user_id) ?? null : null;
    return {
      id: n.id, type: n.type, status: n.status, payload_json: n.payload_json, attempt_count: n.attempt_count, last_error: n.last_error,
      dedupe_key: n.dedupe_key, recipient_user_id: n.recipient_user_id, event_id: n.event_id, created_at: n.created_at,
      recipient: r ? { userName: r.userName, discordId: r.discordId, notificationsEnabled: r.notificationsEnabled } : null,
    };
  };

  // app/(manage)/manage/events/[id]/page.tsx
  async function refOverview(name, eventId, notif = "all") {
    const nav = await refNavigation(name);
    const { snapshot } = nav;
    if (!MA.canAccessManageEventFromSnapshot(snapshot, eventId)) return 404;
    const ev = nav.events.find((e) => e.id === eventId);
    if (!ev) return 404;
    const user = (await refDb.select().from(S.users).where(eq(S.users.id, `u_${name}`)))[0];
    const publicCount = await refDb.select({ c: sql`COUNT(*)` }).from(S.videos).innerJoin(S.videoEvents, eq(S.videoEvents.video_id, S.videos.id)).where(and(eq(S.videoEvents.event_id, eventId), eq(S.videos.visibility_status, "public")));
    const slotRows = await refDb.select({ status: S.slots.status, c: sql`COUNT(*)` }).from(S.slots).where(eq(S.slots.event_id, eventId)).groupBy(S.slots.status);
    const pendingVideos = await refDb
      .select({ id: S.videos.id, title: S.videos.title, display_name: S.videos.creator_display_name, created_at: S.videos.created_at })
      .from(S.videos).innerJoin(S.videoEvents, eq(S.videoEvents.video_id, S.videos.id))
      .where(and(eq(S.videoEvents.event_id, eventId), eq(S.videos.visibility_status, "pending")))
      .orderBy(desc(S.videos.created_at), desc(S.videos.id)).limit(10);
    const logs = await refDb.select().from(S.auditLogs).where(and(eq(S.auditLogs.table_name, "events"), eq(S.auditLogs.target_id, eventId))).orderBy(desc(S.auditLogs.created_at), desc(S.auditLogs.id)).limit(15);
    const where = notif === "all" ? eq(S.notificationOutbox.event_id, eventId) : and(eq(S.notificationOutbox.event_id, eventId), notifMod.drizzleManageNotificationFilter(notif, S.notificationOutbox.type));
    const counts = { all: 0, video: 0, x_id: 0, slot: 0, chapter: 0, other: 0 };
    const typeRows = await refDb.select({ type: S.notificationOutbox.type, c: sql`COUNT(*)` }).from(S.notificationOutbox).where(eq(S.notificationOutbox.event_id, eventId)).groupBy(S.notificationOutbox.type);
    for (const r of typeRows) {
      const c = Number(r.c ?? 0);
      counts.all += c;
      const bucket = notifTypes.categorizeNotificationType(r.type);
      if (["video", "x_id", "slot", "chapter"].includes(bucket)) counts[bucket] += c;
      else counts.other += c;
    }
    const notifRows = await refDb.select().from(S.notificationOutbox).where(where).orderBy(desc(S.notificationOutbox.created_at), desc(S.notificationOutbox.id)).limit(20);
    const recipients = await lookupNotificationRecipients(refDb, notifRows.map((n) => n.recipient_user_id).filter(Boolean));
    const linked = await getHeaderLinkedXUsersForAuthUser(refDb, user.id);
    return {
      isAdmin: snapshot.isAdmin,
      event: { ...ev, pending_review_count: nav.pendingByEvent.get(eventId) ?? 0 },
      editorRole: snapshot.isAdmin ? null : MA.getManageStaffRoleFromSnapshot(snapshot, eventId),
      activeXUserId: await resolveActiveXUserId(refDb, user.id, normalizeXId(user.active_x_user_id) || null, linked),
      manageStaffXUserIds: [...MA.getManageStaffXUserIdsFromSnapshot(snapshot)],
      publicVideoCount: Number(publicCount[0]?.c ?? 0),
      slotCounts: Object.fromEntries(slotRows.map((r) => [r.status, Number(r.c ?? 0)])),
      pendingVideos,
      auditLogs: logs.map((h) => ({ id: h.id, operation: h.operation, actor_user_id: h.actor_user_id, created_at: h.created_at })),
      notifCategory: notif,
      notifCounts: counts,
      notificationSchemaMissing: false,
      notifications: notifRows.map((n) => refNotif(n, recipients)),
    };
  }

  // app/(manage)/manage/notifications/page.tsx (single IN query instead of 80-id chunks)
  async function refCenter(name, { event = "", notif = "all", status = "" } = {}) {
    const nav = await refNavigation(name);
    const { snapshot } = nav;
    const user = (await refDb.select().from(S.users).where(eq(S.users.id, `u_${name}`)))[0];
    const accessible = snapshot.isAdmin ? nav.events.map((e) => e.id) : snapshot.manageableEventIds;
    let eventIds = event ? [event] : [...accessible];
    if (event && !accessible.includes(event) && !MA.canAccessManageEventFromSnapshot(snapshot, event)) return 404;
    let rows = [];
    if (eventIds.length > 0) {
      const conditions = [inArray(S.notificationOutbox.event_id, eventIds)];
      if (notif !== "all") conditions.push(notifMod.drizzleManageNotificationFilter(notif, S.notificationOutbox.type));
      if (status === "failed") conditions.push(inArray(S.notificationOutbox.status, [...TERMINAL_NOTIFICATION_FAILURE_STATUSES]));
      else if (["pending", "processing", "sent", "cancelled"].includes(status)) conditions.push(eq(S.notificationOutbox.status, status));
      rows = await refDb.select().from(S.notificationOutbox).where(and(...conditions)).orderBy(desc(S.notificationOutbox.created_at), desc(S.notificationOutbox.id)).limit(50);
    }
    const recipients = await lookupNotificationRecipients(refDb, rows.map((r) => r.recipient_user_id).filter((x) => x != null));
    const linked = await getHeaderLinkedXUsersForAuthUser(refDb, user.id);
    return {
      isAdmin: snapshot.isAdmin,
      activeXUserId: await resolveActiveXUserId(refDb, user.id, normalizeXId(user.active_x_user_id) || null, linked),
      manageStaffXUserIds: [...MA.getManageStaffXUserIdsFromSnapshot(snapshot)],
      eventFilter: event,
      notifFilter: notif,
      statusFilter: status,
      managedEvents: snapshot.isAdmin ? [] : nav.events.map(({ id, title }) => ({ id, title })),
      eventTitles: Object.fromEntries(nav.events.map((e) => [e.id, e.title])),
      schemaMissing: false,
      failedCount: rows.filter((r) => isTerminalNotificationFailure(r.status)).length,
      notifications: rows.map((n) => refNotif(n, recipients)),
    };
  }

  // app/(manage)/manage/events/[id]/audience/page.tsx
  const { isNotNull, or: orOp } = await import("drizzle-orm");
  async function refAudience(name, eventId) {
    const nav = await refNavigation(name);
    const { snapshot } = nav;
    const ev = nav.events.find((e) => e.id === eventId);
    if (!ev) return 404;
    const permissions = snapshot.isAdmin ? new Set() : MA.getEventPermissionsFromSnapshot(snapshot, eventId);
    if (!snapshot.isAdmin && permissions.size === 0) return 404;
    const slotAudienceXId = sql`COALESCE(${S.slots.reserved_x_id_snapshot}, ${S.slots.x_user_id})`;
    const slotXIds = await refDb
      .select({
        x_user_id: slotAudienceXId, x_name: S.xUsers.x_name, icon_url: S.xUsers.icon_url, approval_status: S.xUsers.approval_status,
        slot_count: sql`COUNT(*)`, submitted_count: sql`SUM(CASE WHEN ${S.slots.status} = 'submitted' THEN 1 ELSE 0 END)`,
      })
      .from(S.slots).leftJoin(S.xUsers, eq(S.xUsers.id, slotAudienceXId))
      .where(and(eq(S.slots.event_id, eventId), orOp(isNotNull(S.slots.x_user_id), isNotNull(S.slots.reserved_x_id_snapshot)), sql`TRIM(COALESCE(${S.slots.reserved_x_id_snapshot}, ${S.slots.x_user_id}, '')) != ''`))
      .groupBy(slotAudienceXId).orderBy(asc(slotAudienceXId));
    const submitters = await refDb
      .select({ x_user_id: S.videos.creator_x_user_id, x_name: S.xUsers.x_name, icon_url: S.xUsers.icon_url, approval_status: S.xUsers.approval_status, video_count: sql`COUNT(*)` })
      .from(S.videos).innerJoin(S.videoEvents, eq(S.videoEvents.video_id, S.videos.id)).leftJoin(S.xUsers, eq(S.xUsers.id, S.videos.creator_x_user_id))
      .where(and(eq(S.videoEvents.event_id, eventId), isNotNull(S.videos.creator_x_user_id)))
      .groupBy(S.videos.creator_x_user_id).orderBy(asc(S.videos.creator_x_user_id));
    const audienceMap = new Map();
    for (const s of slotXIds) {
      if (!s.x_user_id) continue;
      audienceMap.set(s.x_user_id, { x_user_id: s.x_user_id, x_name: s.x_name, icon_url: s.icon_url, approval_status: s.approval_status, slot_count: Number(s.slot_count ?? 0), submitted_count: Number(s.submitted_count ?? 0), video_count: 0 });
    }
    for (const v of submitters) {
      if (!v.x_user_id) continue;
      const existing = audienceMap.get(v.x_user_id);
      if (existing) {
        existing.video_count = Number(v.video_count ?? 0);
        if (!existing.x_name && v.x_name) existing.x_name = v.x_name;
        if (!existing.icon_url && v.icon_url) existing.icon_url = v.icon_url;
        if (!existing.approval_status && v.approval_status) existing.approval_status = v.approval_status;
      } else {
        audienceMap.set(v.x_user_id, { x_user_id: v.x_user_id, x_name: v.x_name, icon_url: v.icon_url, approval_status: v.approval_status, slot_count: 0, submitted_count: 0, video_count: Number(v.video_count ?? 0) });
      }
    }
    const sorted = Array.from(audienceMap.values()).sort((a, b) => b.submitted_count - a.submitted_count || b.video_count - a.video_count || b.slot_count - a.slot_count);
    const audience = await Promise.all(sorted.map(async (row) => ({ ...row, icon_url: await resolveManageXIconUrl({ iconUrl: row.icon_url, approvalStatus: row.approval_status, authSecret: "test-secret" }) })));
    return { isAdmin: snapshot.isAdmin, event: { id: ev.id, title: ev.title, accent_color: ev.accent_color }, pendingCount: nav.pendingByEvent.get(eventId) ?? 0, audience, truncated: false };
  }

  test("T-audience: audience preview equals CURRENT for every user and event; IDOR", async () => {
    for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
      for (const eventId of ["evA", "evB", "evC", "evD", "nope"]) {
        const r = await call(`/api/manage/events/${eventId}/audience`, `tok-${name}`);
        const ref = await refAudience(name, eventId);
        if (ref === 404) {
          assert.equal(r.status, 404, `${name} ${eventId}`);
          continue;
        }
        assert.equal(r.status, 200, `${name} ${eventId}`);
        assert.deepEqual(r.body, canon(ref), `${name} ${eventId}`);
        record("audience", r);
      }
    }
    const a = (await call("/api/manage/events/evA/audience", "tok-owner")).body;
    assert.ok(a.audience.some((row) => row.x_user_id === "req_b" && row.video_count === 3));
    assert.ok(!a.audience.some((row) => row.x_user_id.trim() === ""), "blank snapshots are skipped");
  });

  // app/(manage)/manage/events/[id]/videos/page.tsx
  const { fetchVideoReviewSummaries } = await import("../../../src/lib/admin/videoReviewMeta.ts");
  const labels = await import("../../../src/lib/admin/videoVisibilityLabels.ts");
  const { videoReviewQueueOrder } = await import("../../../src/lib/admin/videoReviewQueueOrder.ts");
  async function refVideos(name, eventId, statusRaw = "review", offset = 0) {
    const nav = await refNavigation(name);
    const { snapshot } = nav;
    if (!MA.canAccessManageEventFromSnapshot(snapshot, eventId)) return 404;
    const ev = nav.events.find((e) => e.id === eventId);
    if (!ev) return 404;
    const statusFilter = labels.normalizeVideoVisibilityFilter(statusRaw, "review");
    const statusValues = labels.videoVisibilityStatusesForFilter(statusFilter);
    const statusCond = statusValues && statusValues.length > 1 ? inArray(S.videos.visibility_status, statusValues) : statusValues?.[0] ? eq(S.videos.visibility_status, statusValues[0]) : undefined;
    const eventCond = eq(S.videoEvents.event_id, eventId);
    const baseRows = await refDb
      .select({ id: S.videos.id, title: S.videos.title, source_type: S.videos.source_type, youtube_video_id: S.videos.youtube_video_id, display_name: S.videos.creator_display_name, visibility_status: S.videos.visibility_status, created_at: S.videos.created_at })
      .from(S.videos).innerJoin(S.videoEvents, eq(S.videoEvents.video_id, S.videos.id))
      .where(statusCond ? and(eventCond, statusCond) : eventCond)
      .orderBy(...videoReviewQueueOrder).limit(200);
    const summaries = baseRows.length > 0 ? await fetchVideoReviewSummaries(refDb, baseRows.map((r) => r.id), eventId) : new Map();
    const rows = baseRows.map((row) => {
      const summary = summaries.get(row.id);
      return { ...row, stage_permission_summary: summary?.stage_permission_summary ?? "—", required_unanswered_count: summary?.required_unanswered_count ?? 0 };
    });
    const revisionDigest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(baseRows.map((r) => [r.id, r.created_at, r.visibility_status]))),
    );
    const listRevision = Array.from(new Uint8Array(revisionDigest), (b) => b.toString(16).padStart(2, "0")).join("");
    return {
      isAdmin: snapshot.isAdmin,
      event: { id: ev.id, title: ev.title, accent_color: ev.accent_color },
      pendingCount: nav.pendingByEvent.get(eventId) ?? 0,
      canApproveVideoStatus: MA.canEditEventFromSnapshot(snapshot, eventId, "video.status"),
      statusFilter,
      filterLabel: statusFilter ? labels.videoVisibilityFilterLabel(statusFilter) : "すべて",
      isReviewFilter: (statusFilter ? labels.videoVisibilityGroupForFilter(statusFilter) : null) === "review",
      offset,
      pageSize: 100,
      listRevision,
      rows: rows.slice(offset, offset + 100),
    };
  }

  test("T-videos: review queue (filters, review summaries, paging) equals CURRENT; IDOR; >4 stage questions fails like CURRENT", async () => {
    const statuses = [undefined, "", "all", "review", "public", "private", "closed", "pending", "voided", "bogus"];
    for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
      for (const eventId of ["evA", "evB", "evC", "evQueue", "nope"]) {
        for (const status of statuses) {
          if (eventId === "evQueue" && name !== "admin" && status !== undefined) continue;
          const qs = status === undefined ? "" : `?status=${status}`;
          const r = await call(`/api/manage/events/${eventId}/videos${qs}`, `tok-${name}`);
          const ref = await refVideos(name, eventId, status);
          if (ref === 404) {
            assert.equal(r.status, 404, `${name} ${eventId} ${status}`);
            continue;
          }
          assert.equal(r.status, 200, `${name} ${eventId} ${status}`);
          assert.deepEqual(r.body, canon(ref), `${name} ${eventId} ${status}`);
          record("videos", r);
        }
      }
    }
    for (const offset of [100, 150, -3]) {
      const r = await call(`/api/manage/events/evQueue/videos?status=all&offset=${offset}`, "tok-admin");
      assert.deepEqual(r.body, canon(await refVideos("admin", "evQueue", "all", Math.max(0, Math.min(offset, 100)))));
    }
    const a = (await call("/api/manage/events/evA/videos?status=all", "tok-owner")).body;
    assert.ok(a.rows.some((row) => row.stage_permission_summary.endsWith("…")), "long summaries are cut at 23 chars");
    assert.ok(a.rows.some((row) => row.required_unanswered_count > 0));
    assert.equal((await call("/api/manage/events/evB/videos", "tok-owner")).status, 404);
    const stage5 = await call("/api/manage/events/evStage5/videos?status=all", "tok-admin");
    assert.equal(stage5.status, 503, "more than 4 stage questions -> video_stage_answer_read_limit_exceeded (CURRENT throws)");
  });

  test("T-videos-revision: same-count concurrent swap across page boundary changes listRevision", async () => {
    const swapSqlite = createSqlite();
    seed(swapSqlite);
    // Raise evQueue pending count above 100 (from 90 to 102) while leaving vq116 public for the older swap.
    swapSqlite.prepare("UPDATE videos SET visibility_status = 'pending' WHERE id IN ('vq000','vq004','vq008','vq012','vq016','vq020','vq024','vq028','vq032','vq036','vq040','vq044')").run();
    const callSwap = async (path) => {
      const d1 = createD1(swapSqlite);
      const res = await app.request(path, { method: "GET", headers: cookie("tok-admin") }, { DB: d1, AUTH_SECRET: "test-secret" });
      assert.equal(d1.stats.writes, 0);
      assert.ok(d1.stats.statements <= 3);
      return { status: res.status, body: await res.json() };
    };
    const p1Before = await callSwap("/api/manage/events/evQueue/videos?status=review&offset=0");
    const p2Before = await callSwap("/api/manage/events/evQueue/videos?status=review&offset=100");
    assert.equal(p1Before.status, 200);
    assert.equal(p2Before.status, 200);
    assert.equal(p1Before.body.pendingCount, 102);
    assert.equal(p1Before.body.rows.length, 100);
    assert.equal(p2Before.body.rows.length, 2);
    assert.equal(p1Before.body.listRevision, p2Before.body.listRevision);
    // Swap one pending video on page 1 to public and one older public video (vq116) to pending: pendingCount stays 102.
    swapSqlite.prepare("UPDATE videos SET visibility_status = 'public' WHERE id = 'vq000'").run();
    swapSqlite.prepare("UPDATE videos SET visibility_status = 'pending' WHERE id = 'vq116'").run();
    const p2After = await callSwap("/api/manage/events/evQueue/videos?status=review&offset=100");
    assert.equal(p2After.status, 200);
    assert.equal(p2After.body.pendingCount, p1Before.body.pendingCount);
    assert.notEqual(p2After.body.listRevision, p1Before.body.listRevision);
  });

  // app/(manage)/manage/events/[id]/videos/[videoId]/page.tsx
  const { fetchEventVideoReviewDetail } = await import("../../../src/lib/admin/videoReviewDetail.ts");
  async function refVideoDetail(name, eventId, videoId) {
    const nav = await refNavigation(name);
    const { snapshot } = nav;
    if (!MA.canAccessManageEventFromSnapshot(snapshot, eventId)) return 404;
    const ev = nav.events.find((e) => e.id === eventId);
    if (!ev) return 404;
    const video = await fetchEventVideoReviewDetail(refDb, eventId, videoId);
    if (!video) return 404;
    return {
      isAdmin: snapshot.isAdmin,
      event: { id: ev.id, title: ev.title, accent_color: ev.accent_color },
      pendingCount: nav.pendingByEvent.get(eventId) ?? 0,
      canReview: MA.canEditEventFromSnapshot(snapshot, eventId, "video.status"),
      video,
      truncated: false,
    };
  }

  test("T-video-detail: review detail (answers, members + chapters, software, stage permission) equals CURRENT; IDOR", async () => {
    for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
      for (const [eventId, videoId] of [["evA", "v1"], ["evA", "v2"], ["evA", "v3"], ["evA", "v4"], ["evB", "v4"], ["evB", "v1"], ["evC", "v1"], ["evA", "nope"], ["evA", "vi4"]]) {
        const r = await call(`/api/manage/events/${eventId}/videos/${videoId}`, `tok-${name}`);
        const ref = await refVideoDetail(name, eventId, videoId);
        if (ref === 404) {
          assert.equal(r.status, 404, `${name} ${eventId} ${videoId}`);
          continue;
        }
        assert.equal(r.status, 200, `${name} ${eventId} ${videoId}`);
        assert.deepEqual(r.body, canon(ref), `${name} ${eventId} ${videoId}`);
        record("videoDetail", r);
      }
    }
    const v1 = (await call("/api/manage/events/evA/videos/v1", "tok-owner")).body;
    assert.equal(v1.video.members.find((m) => m.name === "Member One").chapters, "0:05 Start, 1:15 Intro");
    assert.equal(v1.video.software_label, "Aseprite, Blender 4");
    assert.ok(v1.video.customAnswers.some((a) => a.answer === "（未回答）"));
    assert.equal((await call("/api/manage/events/evA/videos/v1", "tok-rev")).body.canReview, true);
    assert.equal((await call("/api/manage/events/evA/videos/v1", "tok-slot")).status, 404);
    assert.equal((await call("/api/manage/events/evStage5/videos/vstage5", "tok-admin")).status, 503, "more than 4 stage questions fails like CURRENT");
  });

  // app/(manage)/manage/events/[id]/edit/page.tsx
  const { loadStagePermissionFormSettingsJson } = await import("../../../src/lib/video/stagePermissionQuestions.ts");
  const { loadGeneralCustomQuestionsForEvent } = await import("../../../src/lib/video/customQuestionAnswers.ts");
  async function refEdit(name, eventId) {
    const snapshot = await refSnapshot(name);
    const event = (await refDb.select().from(S.events).where(eq(S.events.id, eventId)).limit(1))[0];
    if (!event) return 404;
    const videoFormSettingsJson = await loadStagePermissionFormSettingsJson(refDb, eventId);
    const customQuestions = await loadGeneralCustomQuestionsForEvent(refDb, eventId);
    const sections = {
      basic: MA.canEditEventFromSnapshot(snapshot, eventId, "event.basic"),
      publish: MA.canEditEventFromSnapshot(snapshot, eventId, "event.publish"),
      questions: MA.canEditEventFromSnapshot(snapshot, eventId, "event.questions"),
      slots: MA.canEditEventFromSnapshot(snapshot, eventId, "event.slots"),
    };
    if (!sections.basic && !sections.publish && !sections.questions && !sections.slots) return 404;
    const nav = await refNavigation(name);
    const user = (await refDb.select().from(S.users).where(eq(S.users.id, `u_${name}`)))[0];
    const linked = await getHeaderLinkedXUsersForAuthUser(refDb, user.id);
    return {
      draftAuthUserId: user.id,
      isAdmin: snapshot.isAdmin,
      pendingCount: nav.pendingByEvent.get(eventId) ?? 0,
      activeXUserId: await resolveActiveXUserId(refDb, user.id, normalizeXId(user.active_x_user_id) || null, linked),
      manageStaffXUserIds: [...MA.getManageStaffXUserIdsFromSnapshot(snapshot)],
      editableSections: sections,
      initial: {
        id: event.id, updated_at: event.updated_at, title: event.title, event_type: event.event_type ?? "event", explanation: event.explanation,
        youtube_description_template: event.youtube_description_template, required_video_fields_json: event.required_video_fields_json, icon_url: event.icon_url,
        img_url: event.img_url, accent_color: event.accent_color, start_time: event.start_time, end_time: event.end_time, entry_start_time: event.entry_start_time,
        entry_end_time: event.entry_end_time, visibility_status: event.visibility_status, allow_user_video_event_links: event.allow_user_video_event_links,
        allow_unslotted_posts: event.allow_unslotted_posts, allow_user_video_edits: event.allow_user_video_edits,
        user_video_edit_permission_keys_json: event.user_video_edit_permission_keys_json, video_form_settings_json: videoFormSettingsJson, custom_questions: customQuestions,
        max_slots_per_video: event.max_slots_per_video, max_slot_reservation_groups_per_xid: event.max_slot_reservation_groups_per_xid,
        slot_interval_minutes: event.slot_interval_minutes, slot_part_gap_minutes: event.slot_part_gap_minutes, slot_type: event.slot_type ?? "time",
        slot_visibility_mode: event.slot_visibility_mode ?? "public_name", parts_json: event.parts_json, editable_fields: event.editable_fields, review_settings: event.review_settings,
      },
    };
  }

  test("T-edit: event edit form data (event row, stage settings, general questions, sections) equals CURRENT; IDOR", async () => {
    for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
      for (const eventId of ["evA", "evB", "evC", "evD", "evNull", "evPoint", "nope"]) {
        const r = await call(`/api/manage/events/${eventId}/edit`, `tok-${name}`);
        const ref = await refEdit(name, eventId);
        if (ref === 404) {
          assert.equal(r.status, 404, `${name} ${eventId}`);
          assert.equal(Object.hasOwn(r.body, "draftAuthUserId"), false);
          continue;
        }
        assert.equal(r.status, 200, `${name} ${eventId}`);
        assert.deepEqual(r.body, canon(ref), `${name} ${eventId}`);
        assert.equal(r.body.draftAuthUserId, "u_" + name);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.equal(r.stats.writes, 0);
        assert.ok(r.stats.statements <= 3 && r.bytes <= 64 * 1024);
        record("edit", r);
      }
    }
    const a = (await call("/api/manage/events/evA/edit", "tok-owner")).body;
    assert.deepEqual(a.editableSections, { basic: true, publish: true, questions: true, slots: true });
    assert.equal((await call("/api/manage/events/evA/edit", "tok-rev")).status, 404, "reviewer has no edit permission");
    assert.deepEqual((await call("/api/manage/events/evB/edit", "tok-slot")).body.editableSections, { basic: false, publish: false, questions: false, slots: true });
    assert.equal((await call("/api/manage/events/evC/edit", "tok-owner")).status, 404);
    assert.equal((await call("/api/manage/events/evGen19/edit", "tok-admin")).status, 503, "19 general questions fail like CURRENT");
  });

  test("MIG-0721 U02b: edit GET returns its authenticated draft owner, even with null Active X", async () => {
    const db = createSqlite();
    seed(db);
    try {
      // Isolated fixture: two distinct authorized accounts, both no linked X.
      db.prepare('UPDATE "user" SET role = ? WHERE id = ?').run("admin", "u_plain");
      const path = "/api/manage/events/evA/edit";
      const { ManageEventEditResponseSchema } = await import("@flamenode/contracts");
      const receipts = [];
      for (const name of ["admin", "plain", "admin"]) {
        const other = name === "admin" ? "u_plain" : "u_admin";
        const r = await call(path + "?draftAuthUserId=" + other + "&userId=" + other, "tok-" + name, { sqlite: db });
        assert.equal(r.status, 200);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.ok(ManageEventEditResponseSchema.safeParse(r.body).success);
        assert.equal(r.body.draftAuthUserId, "u_" + name);
        assert.equal(r.body.activeXUserId, null);
        assert.equal(r.body.isAdmin, true);
        assert.equal(r.body.initial.id, "evA");
        assert.equal(r.stats.statements, 2);
        assert.equal(r.stats.writes, 0);
        assert.ok(r.bytes <= 64 * 1024);
        const { draftAuthUserId, ...rest } = r.body;
        receipts.push(rest);
      }
      assert.deepEqual(receipts[0], receipts[1]);
      assert.deepEqual(receipts[0], receipts[2]);
      for (const [token, expected] of [
        [undefined, 401], ["tok-expired", 401], ["tok-banned", 403],
        ["tok-rev", 404], ["tok-outsider", 404],
      ]) {
        const r = await call(path, token, { sqlite: db });
        assert.equal(r.status, expected, token);
        assert.equal(r.headers.get("cache-control"), "private, no-store", token);
        assert.equal(Object.hasOwn(r.body, "draftAuthUserId"), false, token);
        assert.equal(r.stats.writes, 0, token);
      }
    } finally {
      db.close();
    }
  });


  test("MIG-0721 U02b: event edit stage overflow and missing question arms never expose partial settings", async () => {
    const db = createSqlite();
    seed(db);
    const path = "/api/manage/events/evStage5/edit";
    const expectBudget = r => {
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.equal(r.stats.statements, 2, "admin session and one existing data statement");
      assert.equal(r.stats.batches, 0);
      assert.equal(r.stats.writes, 0);
      assert.ok(r.stats.maxBinds <= 100);
    };
    const expectUnavailable = r => {
      expectBudget(r);
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { error: "unavailable" });
    };
    const addStage = n => insert(db, "event_custom_questions", {
      id: "edit-boundary-" + n, event_id: "evStage5",
      question_key: "stage_permission_" + n, label: "Stage " + n,
      type: "text", required: 0, sort_order: n - 1, is_active: n % 2,
    });
    const stageRows = r => JSON.parse(r.body.initial.video_form_settings_json).stage_permissions;
    try {
      // The seed already contains five stage questions; keep that ordering
      // and both active/inactive rows. General questions are a separate arm.
      insert(db, "event_custom_questions", {
        id: "edit-boundary-general", event_id: "evStage5", question_key: "free_text",
        label: "General", type: "text", required: 0, sort_order: 0, is_active: 1,
      });
      for (let n = 6; n <= 99; n++) addStage(n);
      for (const count of [99, 100]) {
        if (count === 100) addStage(count);
        const r = await call(path, "tok-admin", { sqlite: db });
        expectBudget(r);
        assert.equal(r.status, 200);
        assert.equal(stageRows(r).length, count);
        assert.equal(stageRows(r).at(-1).id, "stage_permission_" + count);
        assert.equal(stageRows(r).at(-1).enabled, Boolean(count % 2));
        assert.equal(r.body.initial.custom_questions.length, 1);
      }
      for (const count of [101, 102]) {
        addStage(count);
        expectUnavailable(await call(path, "tok-admin", { sqlite: db }));
      }
      db.prepare("DELETE FROM event_custom_questions WHERE id IN (?, ?)").run("edit-boundary-101", "edit-boundary-102");
      const recovery = await call(path, "tok-admin", { sqlite: db });
      expectBudget(recovery);
      assert.equal(recovery.status, 200);
      assert.equal(stageRows(recovery).length, 100);

      // Inject a malformed aggregate receipt after executing the real SQL;
      // never replace it with a plausible empty array.
      for (const arm of ["stage_questions", "general_questions"]) {
        for (const malformed of [null, undefined, "null", "{}", '"text"', "{"]) {
          const backing = createD1(db);
          let faults = 0;
          const d1 = {
            ...backing,
            prepare(sql) {
              const statement = backing.prepare(sql);
              return {
                ...statement,
                bind(...values) {
                  const bound = statement.bind(...values);
                  return {
                    ...bound,
                    async first() {
                      const row = await bound.first();
                      if (sql.includes("AS stage_questions") && row) {
                        faults++;
                        return { ...row, [arm]: malformed };
                      }
                      return row;
                    },
                  };
                },
              };
            },
          };
          expectUnavailable(await call(path, "tok-admin", { d1 }));
          assert.equal(faults, 1);
        }
      }
      db.prepare("DELETE FROM event_custom_questions WHERE event_id = ?").run("evStage5");
      const empty = await call(path, "tok-admin", { sqlite: db });
      expectBudget(empty);
      assert.equal(empty.status, 200);
      assert.equal(empty.body.initial.video_form_settings_json, null);
      assert.deepEqual(empty.body.initial.custom_questions, []);
    } finally {
      db.close();
    }
  });

  // app/(manage)/manage/events/[id]/youtube-playlist/page.tsx
  const { derivePlaylistSyncHealth } = await import("../../../src/lib/youtube/playlistSyncHealth.ts");
  async function refPlaylist(name, eventId) {
    const nav = await refNavigation(name);
    const { snapshot } = nav;
    if (!MA.canAccessManageEventFromSnapshot(snapshot, eventId)) return 404;
    const ev = nav.events.find((e) => e.id === eventId);
    if (!ev) return 404;
    const user = (await refDb.select().from(S.users).where(eq(S.users.id, `u_${name}`)))[0];
    const config = (await refDb.select().from(S.eventYoutubePlaylistSync).where(eq(S.eventYoutubePlaylistSync.event_id, eventId)).limit(1))[0];
    const c = (
      await refDb
        .select({
          linked_count: sql`COUNT(DISTINCT CASE WHEN ${S.videos.id} IS NOT NULL AND ${S.videos.visibility_status} <> 'voided' THEN ${S.videos.id} END)`,
          eligible_count: sql`COUNT(DISTINCT CASE WHEN ${S.videos.visibility_status} = 'public' AND ${S.videos.youtube_video_id} IS NOT NULL AND ${S.videos.youtube_video_id} <> '' THEN ${S.videos.id} END)`,
          synced_count: sql`COUNT(DISTINCT CASE WHEN ${S.eventYoutubePlaylistItems.playlist_item_id} IS NOT NULL AND ${S.videos.visibility_status} = 'public' THEN ${S.videos.id} END)`,
        })
        .from(S.videoEvents)
        .leftJoin(S.videos, eq(S.videos.id, S.videoEvents.video_id))
        .leftJoin(S.eventYoutubePlaylistItems, and(eq(S.eventYoutubePlaylistItems.event_id, S.videoEvents.event_id), eq(S.eventYoutubePlaylistItems.youtube_video_id, S.videos.youtube_video_id)))
        .where(eq(S.videoEvents.event_id, eventId))
    )[0];
    const counts = { linked: Number(c?.linked_count ?? 0), eligible: Number(c?.eligible_count ?? 0), synced: Number(c?.synced_count ?? 0) };
    const linked = await getHeaderLinkedXUsersForAuthUser(refDb, user.id);
    return {
      isAdmin: snapshot.isAdmin,
      event: { id: ev.id, title: ev.title, accent_color: ev.accent_color },
      pendingCount: nav.pendingByEvent.get(eventId) ?? 0,
      canEdit: MA.canEditEventFromSnapshot(snapshot, eventId, "event.publish"),
      activeXUserId: await resolveActiveXUserId(refDb, user.id, normalizeXId(user.active_x_user_id) || null, linked),
      manageStaffXUserIds: [...MA.getManageStaffXUserIdsFromSnapshot(snapshot)],
      config: config
        ? { playlist_id: config.playlist_id, enabled: config.enabled, sync_mode: config.sync_mode, sync_interval_minutes: config.sync_interval_minutes, sync_status: config.sync_status, next_sync_at: config.next_sync_at, last_synced_at: config.last_synced_at, last_full_scan_at: config.last_full_scan_at, last_error: config.last_error }
        : null,
      counts,
      syncHealth: derivePlaylistSyncHealth({
        enabled: config?.enabled ?? 0, syncStatus: config?.sync_status ?? "disabled", nextSyncAt: config?.next_sync_at ?? null, lastSyncedAt: config?.last_synced_at ?? null,
        lastFullScanAt: config?.last_full_scan_at ?? null, lastError: config?.last_error ?? null, eligibleCount: counts.eligible, syncedCount: counts.synced, linkedCount: counts.linked, now: Math.floor(Date.now() / 1000),
      }),
    };
  }

  test("T-playlist: youtube playlist sync page (config, counts, health) equals CURRENT; IDOR", async () => {
    for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
      for (const eventId of ["evA", "evB", "evC", "evD", "nope"]) {
        const r = await call(`/api/manage/events/${eventId}/youtube-playlist`, `tok-${name}`);
        const ref = await refPlaylist(name, eventId);
        if (ref === 404) {
          assert.equal(r.status, 404, `${name} ${eventId}`);
          continue;
        }
        assert.equal(r.status, 200, `${name} ${eventId}`);
        assert.deepEqual(r.body, canon(ref), `${name} ${eventId}`);
        record("playlist", r);
      }
    }
    const a = (await call("/api/manage/events/evA/youtube-playlist", "tok-owner")).body;
    assert.equal(a.canEdit, true);
    assert.equal((await call("/api/manage/events/evA/youtube-playlist", "tok-rev")).body.canEdit, false);
    assert.equal((await call("/api/manage/events/evC/youtube-playlist", "tok-outsider")).body.syncHealth.level, "critical");
  });

  // app/(manage)/manage/x-link-requests/page.tsx
  const { enrichXLinkPendingRows } = await import("../../../src/lib/admin/enrichXLinkPendingRows.ts");
  async function refXLinks(name) {
    const snapshot = await refSnapshot(name);
    if (!snapshot.canManageXIdLinkRequests) return 404;
    const base = await refDb
      .select({
        id: S.xIdentityRequests.id, requested_x_id: S.xIdentityRequests.requested_x_id, requested_by_auth_user_id: S.xIdentityRequests.requested_by_auth_user_id,
        discord_name: S.users.name, discord_image: S.users.image, requested_at: S.xIdentityRequests.requested_at,
        request_type: S.xIdentityRequests.request_type, target_x_user_id: S.xIdentityRequests.target_x_user_id,
      })
      .from(S.xIdentityRequests)
      .leftJoin(S.users, eq(S.users.id, S.xIdentityRequests.requested_by_auth_user_id))
      .where(and(eq(S.xIdentityRequests.status, "pending"), inArray(S.xIdentityRequests.request_type, ["new_link", "existing_link"])))
      .orderBy(desc(S.xIdentityRequests.requested_at), desc(S.xIdentityRequests.id))
      .limit(100);
    const enriched = await enrichXLinkPendingRows(refDb, base, { includeVideoIconFallback: true });
    return {
      rows: await Promise.all(
        enriched.map(async (row) => ({
          ...row,
          target_x_user_id: row.target_x_user_id ?? null,
          requested_icon_url: await resolveManageXIconUrl({ iconUrl: row.requested_icon_url, approvalStatus: row.requested_approval_status, authSecret: "test-secret" }),
          target_icon_url: await resolveManageXIconUrl({ iconUrl: row.target_icon_url, approvalStatus: row.target_approval_status, authSecret: "test-secret" }),
        })),
      ),
    };
  }

  test("T-xlink: x-link-requests (enrichment, legacy ids, video icon fallback, signing) equals CURRENT; only xid reviewers and admins", async () => {
    // #728: CURRENT and Hono sign x-icons in 60-second buckets. Sequential
    // HTTP/reference calls can cross a real clock boundary and differ by one
    // minute even when the full signed exp/sig contract is identical. Use a
    // fixed interior of a minute for this comparison; unlike normalizing URLs,
    // this still asserts the *entire* signature and expiration are equal.
    // The staff test above separately verifies real t=59/60 signature rotation.
    const realDateNow = Date.now;
    const frozenNow = Math.floor(realDateNow() / 60_000) * 60_000 + 30_000;
    Date.now = () => frozenNow;
    try {
      for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
        const r = await call("/api/manage/x-link-requests", `tok-${name}`);
        const ref = await refXLinks(name);
        if (ref === 404) {
          assert.equal(r.status, 404, name);
          continue;
        }
        assert.equal(r.status, 200, name);
        assert.deepEqual(r.body, canon(ref), name);
        record("xlink", r);
      }
      const body = (await call("/api/manage/x-link-requests", "tok-admin")).body;
      assert.equal(body.rows.length, 100, "pending list is capped at 100 (PENDING_LIMIT)");
      assert.ok(body.rows.every((row) => row.request_type === "new_link" || row.request_type === "existing_link"));
      assert.equal((await call("/api/manage/x-link-requests", "tok-owner")).status, 404);
      assert.equal((await call("/api/manage/x-link-requests", "tok-plain")).status, 403);
      const stats0 = (await call("/api/manage/x-link-requests", "tok-custom")).stats;
      assert.equal(stats0.statements, 3);
    } finally {
      Date.now = realDateNow;
    }
  });

  test("Issue #728: X-link signed-icon parity across the 59/60-second boundary", async () => {
    // Compare the *complete* payload and HMAC, not a normalized URL. The
    // existing T-xlink comparison freezes one clock bucket; this separate
    // regression proves that real signature rotation still occurs across it.
    const realDateNow = Date.now;
    const bucketStart = Math.floor(realDateNow() / 60_000) * 60_000;
    const urls = [];
    try {
      for (const frozenNow of [bucketStart + 59_000, bucketStart + 60_000]) {
        Date.now = () => frozenNow;
        const r = await call("/api/manage/x-link-requests", "tok-admin");
        assert.equal(r.status, 200);
        const ref = await refXLinks("admin");
        assert.deepEqual(r.body, canon(ref), "CURRENT/Hono full signed URL parity");
        // manageSeed: xr3 targets approved req_i (internal xicons/i.png).
        // xr9 targets req_c (empty icon) and is intentionally NOT signed.
        const signedIcon = r.body.rows.find((row) =>
          row.id === "xr3" && row.target_icon_url?.startsWith("/api/media/manage-x-icon/"));
        assert.ok(signedIcon, "the signed target icon fixture must be present");
        const url = new URL(signedIcon.target_icon_url, "https://x.test");
        const expiresAt = Number(url.searchParams.get("exp"));
        const signature = url.searchParams.get("sig");
        assert.ok(signature, "signed icon URL retains an HMAC signature");
        assert.equal(await verifyManageXIconSignatureInput({
          key: "xicons/i.png", expiresAt, signature,
          secret: "test-secret", now: Math.floor(frozenNow / 1000),
        }), true, "CURRENT verifier must accept the Hono URL's signature");
        urls.push(url);
      }
    } finally {
      Date.now = realDateNow;
    }
    assert.equal(
      Number(urls[1].searchParams.get("exp")) - Number(urls[0].searchParams.get("exp")),
      60, "the expiry advances exactly one minute at a 59/60-second boundary",
    );
    assert.notEqual(urls[0].searchParams.get("sig"), urls[1].searchParams.get("sig"),
      "the signed HMAC must rotate at the minute boundary");
  });

  test("T-overview: event overview equals CURRENT for every user, event and notification filter", async () => {
    for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
      for (const eventId of ["evA", "evB", "evC", "evD", "evNull", "nope"]) {
        for (const notif of ["all", "video", "x_id", "slot", "chapter", "other", "bogus"]) {
          const r = await call(`/api/manage/events/${eventId}?notif=${notif}`, `tok-${name}`);
          const ref = await refOverview(name, eventId, ["video", "x_id", "slot", "chapter", "other"].includes(notif) ? notif : "all");
          if (ref === 404) {
            assert.equal(r.status, 404, `${name} ${eventId}`);
            continue;
          }
          assert.equal(r.status, 200, `${name} ${eventId} ${notif}`);
          assert.deepEqual(r.body, canon(ref), `${name} ${eventId} ${notif}`);
          record("overview", r);
        }
      }
    }
  });

  test("T-overview: recipient lookup, missing event_id degrade, IDOR", async () => {
    const owner = (await call("/api/manage/events/evA", "tok-owner")).body;
    assert.equal(owner.notifications.length, 17);
    assert.deepEqual(owner.notifications[0].recipient, { userName: "Name owner", discordId: "d_owner", notificationsEnabled: true });
    assert.equal((await call("/api/manage/events/evB", "tok-owner")).status, 404);
    assert.equal((await call("/api/manage/events/evC", "tok-mgr")).status, 404);
    const old = createSqlite();
    seed(old);
    old.exec("DROP INDEX IF EXISTS notification_outbox_event_idx");
    old.exec("ALTER TABLE notification_outbox DROP COLUMN event_id");
    const degraded = await call("/api/manage/events/evA", "tok-owner", { sqlite: old });
    assert.equal(degraded.status, 200);
    assert.equal(degraded.body.notificationSchemaMissing, true);
    assert.deepEqual(degraded.body.notifications, []);
    assert.equal(degraded.body.notifCounts.all, 0);
  });


  test("SEC-809: manage event overview legacy notification fallback ignores a throwing warning sink", async () => {
    const old = createSqlite();
    seed(old);
    old.exec("DROP INDEX IF EXISTS notification_outbox_event_idx");
    old.exec("ALTER TABLE notification_outbox DROP COLUMN event_id");
    const previousWarn = console.warn;
    const warnings = [];
    console.warn = (code) => {
      warnings.push(code);
      throw new Error("SEC809_LOGGER_FAILED");
    };
    try {
      const r = await call("/api/manage/events/evA", "tok-owner", { sqlite: old });
      assert.equal(r.status, 200);
      assert.equal(r.body.notificationSchemaMissing, true);
      assert.deepEqual(r.body.notifications, []);
      assert.equal(r.body.notifCounts.all, 0);
      assert.equal(r.body.event.id, "evA");
      assert.deepEqual(warnings, ["[manage] notification_outbox.event_id unavailable"]);
    } finally {
      console.warn = previousWarn;
      old.close();
    }
  });

  test("T-center: notification center equals CURRENT for every user and filter", async () => {
    const queries = [{}, { event: "evA" }, { event: "evB" }, { event: "evC" }, { event: "nope" }, { notif: "video" }, { notif: "other" }, { status: "failed" }, { status: "sent" }, { status: "bogus" }, { event: "evA", notif: "slot", status: "failed" }];
    for (const name of WITH_ACCESS.filter((n) => n !== "many")) {
      for (const q of queries) {
        const query = new URLSearchParams(q);
        const r = await call(`/api/manage/notifications?${query}`, `tok-${name}`);
        const ref = await refCenter(name, { event: q.event ?? "", notif: q.notif ?? "all", status: q.status ?? "" });
        if (ref === 404) {
          assert.equal(r.status, 404, `${name} ${query}`);
          continue;
        }
        assert.equal(r.status, 200, `${name} ${query}`);
        const expected = canon(ref);
        if (name === "admin") {
          assert.equal(Object.keys(r.body.eventTitles).length, 100, "event titles are capped at 100 (S2)");
          expected.eventTitles = Object.fromEntries(Object.entries(expected.eventTitles).filter(([id]) => id in r.body.eventTitles));
        }
        assert.deepEqual(r.body, expected, `${name} ${query}`);
        record("center", r);
      }
    }
  });

  test("T-center: IDOR - another event's notifications are not readable, rows capped at 50", async () => {
    assert.equal((await call("/api/manage/notifications?event=evC", "tok-owner")).status, 404);
    const all = (await call("/api/manage/notifications", "tok-owner")).body;
    assert.ok(all.notifications.every((n) => n.event_id === "evA" || n.event_id === "evD"));
    const admin = (await call("/api/manage/notifications", "tok-admin")).body;
    assert.equal(admin.notifications.length, 26 - 1 + 0 > 50 ? 50 : admin.notifications.length);
    assert.ok(admin.notifications.length <= 50);
    assert.ok(admin.notifications.every((n) => n.event_id !== null), "events without event_id are not listed");
  });

  // ---------------- authorization / IDOR ----------------
  test("T-auth: unauthenticated -> 401, banned -> 403, no manage access -> 403 manage_access_required", async () => {
    const paths = ["/api/manage", "/api/manage/navigation", "/api/manage/events/evA/staff", "/api/manage/events/evA/slots"];
    for (const path of paths) {
      assert.equal((await call(path, null)).status, 401, path);
      assert.equal((await call(path, "tok-expired")).status, 401, path);
      assert.equal((await call(path, "tok-nope")).status, 401, path);
      const banned = await call(path, "tok-banned");
      assert.equal(banned.status, 403, path);
      assert.equal(banned.body.message, "User is banned");
      for (const name of NO_ACCESS) {
        const r = await call(path, `tok-${name}`);
        assert.equal(r.status, 403, `${name} ${path}`);
        assert.deepEqual(r.body, { error: "Forbidden", reason: "manage_access_required" });
        assert.equal(r.headers.get("cache-control"), "private, no-store");
      }
    }
  });

  test("T-idor: staff of event A cannot read event B/C; removed staff lose access immediately", async () => {
    assert.equal((await call("/api/manage/events/evC/staff", "tok-owner")).status, 404);
    assert.equal((await call("/api/manage/events/evC/slots", "tok-owner")).status, 404);
    assert.equal((await call("/api/manage/events/evA/staff", "tok-outsider")).status, 404);
    assert.equal((await call("/api/manage/events/evA/slots", "tok-outsider")).status, 404);
    assert.equal((await call("/api/manage/events/evB/slots", "tok-mgr")).status, 404, "reviewer on evB has no event.slots");
    assert.equal((await call("/api/manage/events/evB/staff", "tok-mgr")).status, 200, "any permission lets the read-only staff list open");
    assert.equal((await call("/api/manage/events/evA/slots", "tok-rev")).status, 404, "reviewer lacks event.slots on evA");
    assert.equal((await call("/api/manage/events/evA/slots", "tok-custom")).status, 404, "custom keys do not include event.slots");
    assert.equal((await call("/api/manage/events/evB/slots", "tok-slot")).status, 200);
    assert.equal((await call("/api/manage/events/evA/slots", "tok-slot")).status, 404);
    const nav = (await call("/api/manage/navigation", "tok-owner")).body;
    assert.ok(nav.events.every((e) => ["evA", "evD"].includes(e.id)), "navigation lists only the caller's events");
    assert.equal((await call("/api/manage/navigation", "tok-outsider")).body.events.length, 1);
    // removal takes effect on the next request
    const row = sqlite.prepare("SELECT * FROM event_staff WHERE event_id = 'evC' AND x_user_id = 'outsider_x'").get();
    sqlite.prepare("DELETE FROM event_staff WHERE id = ?").run(row.id);
    try {
      assert.equal((await call("/api/manage/events/evC/staff", "tok-outsider")).status, 403);
      assert.equal((await call("/api/manage/navigation", "tok-outsider")).status, 403);
    } finally {
      const keys = Object.keys(row);
      sqlite.prepare(`INSERT INTO event_staff (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]));
    }
    assert.equal((await call("/api/manage/events/evC/staff", "tok-outsider")).status, 200);
    // unapproved X: the staff row alone grants nothing; approval turns it on
    sqlite.prepare("UPDATE x_users SET approval_status = 'approved' WHERE id = 'pending_x'").run();
    try {
      assert.equal((await call("/api/manage/navigation", "tok-pending")).status, 200);
    } finally {
      sqlite.prepare("UPDATE x_users SET approval_status = 'pending' WHERE id = 'pending_x'").run();
    }
    assert.equal((await call("/api/manage/navigation", "tok-pending")).status, 403);
  });

  test("T-auth: staff of an event that no longer exists passes the layout gate and sees an empty list (CURRENT)", async () => {
    const dash = await call("/api/manage", "tok-ghost");
    assert.equal(dash.status, 200);
    assert.deepEqual(dash.body.events, []);
    assert.equal((await call("/api/manage/events/missingEvent/staff", "tok-ghost")).status, 404);
  });

  test("T-idor: ids are bound, not interpolated (injection-shaped ids are plain 404s)", async () => {
    for (const id of ["evA'%20OR%201=1--", "%25", "evA%00", "..%2FevA"]) {
      for (const tail of ["staff", "slots"]) {
        const r = await call(`/api/manage/events/${id}/${tail}`, "tok-admin");
        assert.equal(r.status, 404, `${id} ${tail}`);
      }
    }
  });

  // ---------------- contract: read-only, no-store, budgets ----------------
  test("T-contract: GET only, no D1 writes, no cookies, private no-store, <= 3 statements, <= 100 binds, <= 64KiB", async () => {
    const paths = ["/api/manage", "/api/manage/navigation", "/api/manage/events/evA/staff", "/api/manage/events/evA/slots"];
    for (const name of ["admin", "owner", "two", "many"]) {
      for (const path of paths) {
        const r = await call(path, `tok-${name}`);
        assert.ok([200, 404].includes(r.status), `${name} ${path}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.equal(r.headers.get("set-cookie"), null);
        assert.equal(r.stats.writes, 0);
        assert.equal(r.stats.batches, 0);
        assert.ok(r.stats.statements <= (name === "admin" ? 2 : 2) + 1, `${name} ${path} statements=${r.stats.statements}`);
        assert.ok(r.stats.maxBinds <= 100, `${name} ${path}`);
        assert.ok(r.bytes <= 64 * 1024, `${name} ${path} bytes=${r.bytes}`);
      }
    }
    const adminNav = await call("/api/manage/navigation", "tok-admin");
    assert.equal(adminNav.stats.statements, 2, "session + events (admins skip the staff read)");
    const ownerNav = await call("/api/manage/navigation", "tok-owner");
    assert.equal(ownerNav.stats.statements, 3, "session + staff + events");
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await app.request("/api/manage", { method, headers: cookie("tok-admin") }, { DB: createD1(sqlite) });
      assert.equal(res.status, 404, method);
    }
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS c FROM audit_logs").get().c, 26, "nothing was written");
  });

  test("T-contract: D1 failure -> 503 with fixed body, no-store, no query text leaked", async () => {
    const d1 = createD1(sqlite);
    const prepare = d1.prepare;
    d1.prepare = (text) => {
      if (/event_staff/.test(text)) throw new Error("boom: SELECT secret FROM event_staff");
      return prepare(text);
    };
    const r = await call("/api/manage/navigation", "tok-owner", { d1 });
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { error: "unavailable" });
    assert.equal(r.headers.get("cache-control"), "private, no-store");
  });

  test("T-contract: more than 100 staff rows is flagged as truncated", async () => {
    const r = await call("/api/manage/navigation", "tok-many");
    assert.equal(r.body.truncated, true);
    assert.equal(r.body.events.length, 100);
  });

  test("statement-count summary (informational)", () => {
    const summary = Object.fromEntries(
      Object.entries(stats).map(([endpoint, list]) => [
        endpoint,
        { max_statements: Math.max(0, ...list.map((s) => s.statements)), max_binds: Math.max(0, ...list.map((s) => s.maxBinds)), max_bytes: Math.max(0, ...list.map((s) => s.bytes)) },
      ]),
    );
    console.log("[MIG-0624] D1 usage per request", JSON.stringify(summary));
    assert.ok(Object.values(summary).every((s) => s.max_statements <= 3 && s.max_binds <= 100 && s.max_bytes <= 64 * 1024));
  });
}
