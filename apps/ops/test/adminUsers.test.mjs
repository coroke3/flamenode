import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { MemoryRouter, Routes, Route, useLocation, useParams, matchRoutes, useNavigate } from "react-router-dom";
import {
  normalizeUsersTab, usersListPath, usersPageHref, createAdminUsersApi, usersQueryFromSearchParams, adminUserDetailRouteHref,
} from "../.test-dist/apps/ops/src/api/adminUsers.js";
import { AdminUserManagementTabs } from "../.test-dist/apps/ops/src/components/admin/AdminUserManagementTabs.js";
import { AdminUserTabs } from "../.test-dist/apps/ops/src/components/admin/AdminUserTabs.js";
import { AdminUserDetailContent, linkedXCountPresentation, formatAdminVideoDate } from "../.test-dist/apps/ops/src/routes/admin/AdminUserDetail.js";
import { AdminUsers, DiscordRows, XIdRows, UserListContent, formatAdminUserCreatedRelative } from "../.test-dist/apps/ops/src/routes/admin/AdminUsers.js";
import { AdminUserEdit, AdminUserEditContent, canConfirmUserBan, adminUserConfirmationState, acquireAdminUserWriteLock } from "../.test-dist/apps/ops/src/routes/admin/AdminUserEdit.js";
import { ConfirmDialog } from "../.test-dist/apps/ops/src/components/shared/ConfirmDialog.js";
import { createAdminUserEditMutations, encodeAdminWriteId, encodeAdminXIconId } from "../.test-dist/apps/ops/src/api/adminUserEdits.js";
import { GlobalEditableFieldsPanel, permissionsPayload, fieldsSetFromCsv, isValidPermissionSaveResponse, acquirePermissionSaveLock, createEditableFieldsMutations } from "../.test-dist/apps/ops/src/routes/admin/GlobalEditableFieldsPanel.js";

// TableScroll uses the browser ResizeObserver API. JSDOM does not provide it;
// keep the test-only observer inert while preserving the component's initial
// measurement and scroll-event behavior. Restore the original global after
// this file's tests so the shim cannot leak into another test environment.
const originalResizeObserver = globalThis.ResizeObserver;
if (typeof originalResizeObserver !== "function") {
  globalThis.ResizeObserver = class TestResizeObserver {
    constructor(callback) { this.callback = callback; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
test.after(() => {
  if (originalResizeObserver === undefined) delete globalThis.ResizeObserver;
  else globalThis.ResizeObserver = originalResizeObserver;
});


// Admin detail/edit now use shared SPA resource tabs, so render with a real router.
const adminPageElement = (Component, props) => React.createElement(MemoryRouter, {
  initialEntries: ["/admin/users/u1"],
}, React.createElement(Component, props));

const renderUserRows = element => renderToStaticMarkup(React.createElement(MemoryRouter, null, element));

const response = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});
const fixture = {
  view: "discord", q: "test", status: "", paging: { page: 1, pageSize: 50, total: 1 },
  users: [{ id: "u1", name: "Tester", image: null, role: "user", is_banned: 0,
    can_create_events: 1, active_x_user_id: null, active_x_name: null, linked_x_user_ids: [], created_at: 1700000000000 }],
  xUsers: [], permissionSettings: { default_editable_fields: null, upcoming_editable_fields: null },
  degraded: false,
};

test("MIG-0731 T01: view=links redirects before reading protected API", async () => {
  let calls = 0;
  const api = createAdminUsersApi(async () => { calls++; throw Error("must not fetch"); });
  assert.deepEqual(await api.getUsers({ view: "links" }),
    { status: "redirect", to: "/admin/x-link-requests" });
  assert.equal(calls, 0);
  assert.equal(normalizeUsersTab("unknown"), "discord");
  assert.equal(normalizeUsersTab("permissions"), "permissions");
});

test("MIG-0731 U01: q/status/view/page are encoded and pagination preserves CURRENT filters", () => {
  assert.equal(usersListPath({ view: "discord", q: "A&B", status: "banned", page: "2" }),
    "/api/admin-read/users?view=discord&q=A%26B&status=banned&page=2");
  assert.equal(usersListPath({ view: "permissions", q: "private", status: "admin", page: "2" }),
    "/api/admin-read/users?view=permissions");
  assert.equal(usersListPath({ view: "xid", q: "@x", status: "admin" }),
    "/api/admin-read/users?view=xid&q=%40x");
  assert.equal(usersPageHref({ view: "discord", q: "A&B", status: "banned" }, 3),
    "/admin/users?view=discord&q=A%26B&status=banned&page=3");
});

test("MIG-0731 U04: repeated users URL keys do not select a different privileged screen or widen a search", async () => {
  const parse = (query) => usersQueryFromSearchParams(new URLSearchParams(query));
  for (const query of ["view=links&view=links", "view=permissions&view=discord", "view=xid&view=xid"]) {
    assert.equal(parse(query).view, "discord");
    assert.equal(usersListPath(parse(query)), "/api/admin-read/users?view=discord");
  }
  assert.equal(parse("view=xid").view, "xid");
  assert.equal(parse("view=permissions").view, "permissions");
  assert.equal(parse("view=links").view, "links");
  assert.equal(usersListPath(parse("view=discord&q=A%26B&status=banned&page=2")),
    "/api/admin-read/users?view=discord&q=A%26B&status=banned&page=2");
  assert.equal(usersListPath(parse("view=discord&status=banned&status=active&page=2&page=3")),
    "/api/admin-read/users?view=discord");
  assert.equal(usersListPath(parse("status=banned&status=banned&page=2&page=2")),
    "/api/admin-read/users?view=discord");

  const calls = [];
  const api = createAdminUsersApi(async (url) => {
    calls.push(url);
    return response(200, { ...fixture, q: "" });
  });
  for (const query of ["q=a&q=b", "q=a&q=a", "view=permissions&q=&q="]) {
    assert.equal(parse(query).ambiguousSearch, true);
    assert.deepEqual(await api.getUsers(parse(query)), { status: "unavailable" });
  }
  assert.deepEqual(await api.getUsers(parse("view=links&q=a&q=b")),
    { status: "redirect", to: "/admin/x-link-requests" });
  assert.deepEqual(calls, [], "no protected GET on a repeated search or scalar legacy redirect");
  assert.equal((await api.getUsers(parse("view=permissions&view=discord"))).status, "ok");
  assert.deepEqual(calls, ["/api/admin-read/users?view=discord"]);
  const html = renderToStaticMarkup(React.createElement(MemoryRouter, {
    initialEntries: ["/admin/users?view=permissions&view=discord"],
  }, React.createElement(UserListContent, {
    data: { ...fixture, q: "" }, onSaved() {}, onAccessRevoked() {},
  })));
  assert.match(html, /ユーザー管理/);
  assert.doesNotMatch(html, /一般作品でユーザーに開放する編集項目を管理します/);
  assert.match(html, /Tester/);
});


test("MIG-0731 U06: native GET fallback preserves the selected users view", () => {
  for (const view of ["discord", "xid"]) {
    const html = renderToStaticMarkup(React.createElement(MemoryRouter, {
      initialEntries: ["/admin/users?view=" + view],
    }, React.createElement(UserListContent, {
      data: { ...fixture, q: "" }, onSaved() {}, onAccessRevoked() {},
    })));
    assert.ok(html.includes('<input type="hidden" name="view" value="' + view + '"'));
    assert.ok(html.includes('action="/admin/users"'));
    assert.equal(html.split('name="view"').length - 1, 1);
  }
});

test("MIG-0731 U06: rendered GET controls serialize to the selected view and first-page API query", () => {
  const terms = ["", "A&B + 日本語", "@x=#%?", "x y"];
  for (const view of ["discord", "xid"]) {
    const html = renderToStaticMarkup(React.createElement(MemoryRouter, {
      initialEntries: ["/admin/users?view=" + view + "&q=old&page=4"],
    }, React.createElement(UserListContent, {
      data: { ...fixture, view, q: "old", paging: { page: 4, pageSize: 50, total: 501 } },
      onSaved() {}, onAccessRevoked() {},
    })));
    const dom = new JSDOM(html, { url: "https://flamenode.test/admin/users" });
    try {
      const form = dom.window.document.querySelector('form[action="/admin/users"]');
      assert.ok(form);
      assert.equal(form.method, "get");
      const search = form.querySelector('input[name="q"]');
      assert.ok(search);
      const status = form.querySelector('select[name="status"]');
      assert.equal(Boolean(status), view === "discord");
      const choices = status ? Array.from(status.options, option => option.value) : [""];
      assert.ok(choices.length > (view === "discord" ? 1 : 0));
      for (const q of terms) {
        for (const choice of choices) {
          search.value = q;
          if (status) status.value = choice;
          const data = new dom.window.FormData(form);
          assert.deepEqual(data.getAll("view"), [view]);
          assert.deepEqual(data.getAll("q"), [q]);
          assert.deepEqual(data.getAll("status"), status ? [choice] : []);
          assert.equal(data.has("page"), false);
          const parsed = usersQueryFromSearchParams(new URLSearchParams(data));
          assert.equal(parsed.ambiguousSearch, false);
          assert.equal(parsed.page, null);
          const expected = new URLSearchParams({ view });
          if (q) expected.set("q", q);
          if (status && choice) expected.set("status", choice);
          assert.equal(usersListPath(parsed), "/api/admin-read/users?" + expected);
        }
      }
    } finally { dom.window.close(); }
  }
});


test("MIG-0731 U04: shared CURRENT pagination preserves filters and recovers out-of-range pages", () => {
  const render = (view, page, total, status = "banned") => {
    const q = "A&B";
    const params = new URLSearchParams({ view, q, status, page: String(page) });
    const data = { ...fixture, view, q, status: view === "discord" ? status : "",
      paging: { page, pageSize: 50, total }, users: [], xUsers: [] };
    return renderToStaticMarkup(React.createElement(MemoryRouter, {
      initialEntries: ["/admin/users?" + params],
    }, React.createElement(UserListContent, { data, onSaved() {}, onAccessRevoked() {} })));
  };
  const middle = render("discord", 5, 501);
  const nav = middle.split('<nav aria-label="ページ送り"')[1].split("</nav>")[0];
  assert.match(nav, /201〜250 \/ 全 501 件/);
  assert.match(nav, /5 \/ 11 ページ/);
  assert.match(nav, /aria-current="page"/);
  assert.match(nav, /aria-label="前のページ"/);
  assert.match(nav, /aria-label="次のページ"/);
  assert.match(nav, /…/);
  for (const page of [1, 3, 4, 5, 6, 7, 11]) {
    assert.ok(nav.includes('href="/admin/users?view=discord&amp;q=A%26B&amp;status=banned&amp;page=' + page + '"'));
  }
  const xid = render("xid", 1, 51).split('<nav aria-label="ページ送り"')[1].split("</nav>")[0];
  assert.match(xid, /aria-disabled="true"/);
  assert.ok(xid.includes('href="/admin/users?view=xid&amp;q=A%26B&amp;page=2"'));
  assert.doesNotMatch(xid, /status=/);
  for (const total of [0, 1, 50]) assert.doesNotMatch(render("discord", 1, total), /aria-label="ページ送り"/);
  const empty = render("discord", 99, 0);
  assert.match(empty, /指定のページには表示できるデータがありません/);
  assert.ok(empty.includes('href="/admin/users?view=discord&amp;q=A%26B&amp;status=banned&amp;page=1"'));
  assert.match(empty, /最初のページへ/);
  const pastEnd = render("discord", 9999999999, 101);
  // The selected user-management tab legitimately has aria-current="page".
  // Scope the no-numbered-page assertion to the recovery navigation only.
  assert.match(pastEnd, /aria-current="page"/);
  const recovery = pastEnd.split('<nav aria-label="ページ送り"')[1].split("</nav>")[0];
  assert.match(recovery, /最後のページへ/);
  assert.ok(recovery.includes('href="/admin/users?view=discord&amp;q=A%26B&amp;status=banned&amp;page=3"'));
  assert.equal((recovery.match(/href="/g) ?? []).length, 1);
  assert.doesNotMatch(recovery, /aria-current="page"|999999999[0-9]|aria-label="(?:前|次)のページ"/);
  assert.doesNotMatch(render("permissions", 1, 0), /aria-label="ページ送り"/);
});

test("MIG-0731 U01: GET validates untrusted response and rejects malformed/denied results", async () => {
  const seen = [];
  const api = createAdminUsersApi(async (url, init) => {
    seen.push({ url, init });
    return response(200, fixture);
  });
  const ok = await api.getUsers({ q: "test" });
  assert.equal(ok.status, "ok");
  assert.equal(ok.data.users[0].name, "Tester");
  assert.equal(seen[0].init.credentials, "same-origin");
  assert.equal(seen[0].init.cache, "no-store");
  assert.equal(seen[0].init.method, "GET");
  const invalid = createAdminUsersApi(async () => response(200, { users: [{ email: "private" }] }));
  assert.deepEqual(await invalid.getUsers({}), { status: "unavailable" });
  const forbidden = createAdminUsersApi(async () => response(403, { redirect: "https://evil.test" }));
  assert.deepEqual(await forbidden.getUsers({}), { status: "forbidden" });
  const denied = createAdminUsersApi(async () => response(401, {}));
  assert.deepEqual(await denied.getUsers({}), { status: "anonymous" });
});

test("MIG-0731 U01: list receipts match the exact Hono view, search and page capacity", async () => {
  const read = (body, query) => createAdminUsersApi(async () => response(200, body)).getUsers(query);
  const query = { q: "test", status: "admin", page: "3.8" };
  const base = { ...fixture, status: "admin", users: [{ ...fixture.users[0], role: "admin" }],
    paging: { page: 3, pageSize: 50, total: 101 } };
  const rows = n => Array.from({ length: n }, (_, i) => ({ ...base.users[0], id: "u-" + i }));
  assert.equal((await read(base, query)).status, "ok");
  for (const patch of [
    { view: "permissions" }, { q: "other" }, { status: "" },
    { paging: { ...base.paging, page: 2 } },
    { paging: { ...base.paging, pageSize: 100 } },
    { paging: { ...base.paging, total: 100 } },
    { paging: { ...base.paging, total: 101.5 } },
    { paging: { ...base.paging, total: Number.MAX_SAFE_INTEGER + 1 } },
    { users: rows(2) },
    { paging: { ...base.paging, total: 151 }, users: rows(51) },
    { paging: { ...base.paging, total: 150 }, users: [base.users[0], base.users[0]] },
    { users: [{ ...base.users[0], id: "" }] },
    { users: [{ ...base.users[0], linked_x_user_ids: undefined }] },
    { users: [{ ...base.users[0], linked_x_user_ids: ["x2", "x1"] }] },
    { users: [{ ...base.users[0], linked_x_user_ids: ["x1", "x1"] }] },
  ]) assert.deepEqual(await read({ ...base, ...patch }, query), { status: "unavailable" });
  assert.equal((await read({ ...base, users: [], paging: { ...base.paging, total: 99 } }, query)).status, "ok");
  assert.equal((await read(fixture, { q: "test", page: "9999999999999999999" })).status, "ok");
  const permissions = { ...fixture, view: "permissions", q: "", users: [], paging: { page: 1, pageSize: 50, total: 0 } };
  assert.equal((await read(permissions, { view: "permissions", q: "ignored", status: "ignored", page: "9" })).status, "ok");
  assert.deepEqual(await read({ ...permissions, users: fixture.users }, { view: "permissions" }), { status: "unavailable" });
  const x = { id: "x1", x_name: "X", icon_url: null, approval_status: "approved",
    primary_auth_user_id: "u1", primary_auth_user_name: null, linked_auth_user_count: 2, active_holder_count: 1 };
  const xid = { ...fixture, view: "xid", users: [], xUsers: [x] };
  assert.equal((await read(xid, { view: "xid", q: "test", status: "ignored" })).status, "ok");
  assert.deepEqual(await read({ ...xid, users: fixture.users }, { view: "xid", q: "test" }), { status: "unavailable" });
  for (const patch of [{ linked_auth_user_count: -1 }, { active_holder_count: 0.5 },
    { active_holder_count: 3 }, { linked_auth_user_count: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.deepEqual(await read({ ...xid, xUsers: [{ ...x, ...patch }] }, { view: "xid", q: "test" }),
      { status: "unavailable" });
  }
  assert.deepEqual(await read({ ...fixture, xUsers: [x] }, { q: "test" }), { status: "unavailable" });
});

test("MIG-0731 U01: Discord status receipts match projected Hono predicates", async () => {
  const filters = [
    ["active", { is_banned: 0 }, { is_banned: 1 }],
    ["banned", { is_banned: 1 }, { is_banned: 0 }],
    ["admin", { role: "admin" }, { role: "moderator" }],
    ["moderator", { role: "moderator" }, { role: "admin" }],
    ["can_create_events", { can_create_events: 1 }, { can_create_events: 0 }],
    ["no_active_x", { active_x_user_id: null }, { active_x_user_id: "" }],
    ["no_active_x", { active_x_user_id: null }, { active_x_user_id: "x1" }],
  ];
  const read = (status, users, total = users.length, page = 1, degraded = false) =>
    createAdminUsersApi(async () => response(200, {
      ...fixture, status, users, paging: { page, pageSize: 50, total }, degraded,
    })).getUsers({ q: "test", status, page: String(page) });
  for (const [status, good, bad] of filters) {
    const first = { ...fixture.users[0], ...good };
    const second = { ...fixture.users[0], ...bad, id: "u2" };
    assert.equal((await read(status, [first])).status, "ok");
    assert.deepEqual(await read(status, [second]), { status: "unavailable" });
    assert.deepEqual(await read(status, [first, second]), { status: "unavailable" });
    assert.equal((await read(status, [], 1, 2)).status, "ok");
    assert.equal((await read(status, [], 0, 1, true)).status, "ok");
  }
  // TOS is not projected; unknown status filters do not restrict Hono's query.
  for (const status of ["", "tos_not_accepted", "unknown", "constructor", "__proto__", "ADMIN"]) {
    assert.equal((await read(status, fixture.users)).status, "ok");
  }
});

test("MIG-0731 U01: X-ID primary identity and link counts agree without assuming orphan names", async () => {
  const row = { id: "x1", x_name: "X", icon_url: null, approval_status: "approved",
    primary_auth_user_id: null, primary_auth_user_name: null,
    linked_auth_user_count: 0, active_holder_count: 0 };
  const read = async (patch) => {
    let calls = 0;
    const api = createAdminUsersApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin-read/users?view=xid");
      assert.equal(init.cache, "no-store");
      return response(200, { ...fixture, view: "xid", q: "", users: [], xUsers: [{ ...row, ...patch }] });
    });
    const result = await api.getUsers({ view: "xid" });
    assert.equal(calls, 1);
    return result;
  };
  for (const good of [
    {},
    { linked_auth_user_count: 1, primary_auth_user_id: "orphan" },
    { linked_auth_user_count: 2, active_holder_count: 1, primary_auth_user_id: "orphan", primary_auth_user_name: "Another linked user" },
    { linked_auth_user_count: 1, primary_auth_user_id: "", primary_auth_user_name: "" },
    { linked_auth_user_count: 1, primary_auth_user_id: "u1", primary_auth_user_name: null },
    { linked_auth_user_count: Number.MAX_SAFE_INTEGER, active_holder_count: Number.MAX_SAFE_INTEGER, primary_auth_user_id: "u1" },
  ]) assert.equal((await read(good)).status, "ok");
  for (const bad of [
    { primary_auth_user_id: "u1" },
    { primary_auth_user_id: "" },
    { primary_auth_user_name: "" },
    { primary_auth_user_name: "Unlinked" },
    { linked_auth_user_count: 1 },
    { linked_auth_user_count: 2, active_holder_count: 1, primary_auth_user_name: "Name only" },
    { active_holder_count: 1 },
    { linked_auth_user_count: 1, active_holder_count: 2, primary_auth_user_id: "u1" },
  ]) assert.deepEqual(await read(bad), { status: "unavailable" });
});

test("MIG-0731 U01: list rejects incomplete pages and contradictory degraded receipts", async () => {
  const read = (body, query) => createAdminUsersApi(async () => response(200, body)).getUsers(query);
  const xRow = { id: "x", x_name: "X", icon_url: null, approval_status: "approved",
    primary_auth_user_id: "u1", primary_auth_user_name: null,
    linked_auth_user_count: 2, active_holder_count: 1 };
  for (const view of ["discord", "xid"]) {
    const payload = (page, total, count, degraded = false) => ({
      ...fixture, view, q: "", degraded, paging: { page, pageSize: 50, total },
      users: view === "discord" ? Array.from({ length: count }, (_, i) =>
        ({ ...fixture.users[0], id: "u-" + i })) : [],
      xUsers: view === "xid" ? Array.from({ length: count }, (_, i) =>
        ({ ...xRow, id: "x-" + String(i).padStart(3, "0") })) : [],
    });
    for (const [page, total, count] of [[1, 0, 0], [1, 1, 1], [1, 50, 50],
      [1, 51, 50], [2, 51, 1], [2, 50, 0], [100, 3, 0]]) {
      assert.equal((await read(payload(page, total, count), { view, page: String(page) })).status, "ok");
      if (count > 0) assert.deepEqual(await read(payload(page, total, count - 1),
        { view, page: String(page) }), { status: "unavailable" });
    }
    assert.equal((await read(payload(3, 0, 0, true), { view, page: "3" })).status, "ok");
    // Only the permissions view may contain policy values, even on a
    // healthy or out-of-range user-list receipt. Empty strings are non-null.
    for (const [page, total, count] of [[1, 1, 1], [2, 1, 0], [1, 0, 0]]) {
      for (const key of ["default_editable_fields", "upcoming_editable_fields"]) {
        for (const value of ["", "title", "[]"]) {
          const mixed = { ...payload(page, total, count), permissionSettings: {
            ...fixture.permissionSettings, [key]: value,
          } };
          assert.deepEqual(await read(mixed, { view, page: String(page) }), { status: "unavailable" });
        }
      }
    }
    for (const bad of [payload(1, 1, 1, true), payload(2, 1, 0, true),
      { ...payload(1, 0, 0, true), permissionSettings: {
        ...fixture.permissionSettings, default_editable_fields: "title",
      } }]) {
      assert.deepEqual(await read(bad, { view, page: String(bad.paging.page) }), { status: "unavailable" });
    }
  }
  const permissions = { ...fixture, view: "permissions", q: "", users: [],
    paging: { page: 1, pageSize: 50, total: 0 }, degraded: true };
  assert.equal((await read(permissions, { view: "permissions" })).status, "ok");
  for (const values of [
    { default_editable_fields: "", upcoming_editable_fields: null },
    { default_editable_fields: null, upcoming_editable_fields: "title" },
    { default_editable_fields: "title,members", upcoming_editable_fields: "[]" },
  ]) {
    const healthy = { ...permissions, degraded: false, permissionSettings: values };
    assert.deepEqual(await read(healthy, { view: "permissions" }), { status: "ok", data: healthy });
  }
  assert.deepEqual(await read({ ...permissions, permissionSettings: {
    ...permissions.permissionSettings, upcoming_editable_fields: "title",
  } }, { view: "permissions" }), { status: "unavailable" });
});

test("MIG-0731 U01: permissions preserve repeated checkbox keys as JSON arrays", () => {
  assert.deepEqual(permissionsPayload(new Set(["members", "title"]), new Set(["chapters"])), {
    default_editable_fields: ["title", "members"],
    upcoming_editable_fields: ["chapters"],
  });
});

test("MIG-0731 U01: admin tab navigation preserves q/status only where CURRENT does", () => {
  const html = renderToStaticMarkup(React.createElement(MemoryRouter, null,
    React.createElement(AdminUserManagementTabs, { view: "discord", q: "A&B", status: "banned" })));
  assert.match(html, /view=discord&amp;q=A%26B&amp;status=banned/);
  assert.match(html, /view=xid&amp;q=A%26B/);
  assert.match(html, /view=permissions/);
  assert.match(html, /\/admin\/x-link-requests/);
});

const detailFixture = {
  user: {
    id: "u1", name: "<script>alert(1)</script>", email: null, emailVerified: null,
    discord_id: "discord1", role: "user", can_create_events: 1,
    is_tos_accepted: 1, terms_reaccept_required: 0, is_banned: 0,
    is_notification_enabled: 1, active_x_user_id: "x1", created_at: 1700000000000,
  },
  xIds: [{ id: "x1", x_name: "creator", icon_url: null, approval_status: "approved" }],
  recentVideos: [{ id: "v1", title: "Video One", status: "public", created_at: 1700000000 }],
  recentByOperator: [], recentOnUser: [],
  likeCount: 2, bookmarkCount: 3, linkRequests: [],
};

test("MIG-0731 U02a: detail GET uses authorized no-store API and rejects malformed responses", async () => {
  const seen = [];
  const api = createAdminUsersApi(async (path, init) => {
    seen.push({ path, init });
    return response(200, { ...detailFixture, user: { ...detailFixture.user, id: "u/1" } });
  });
  const result = await api.getUserDetail("u/1");
  assert.equal(result.status, "ok");
  assert.equal(result.data.user.id, "u/1");
  assert.equal(seen[0].path, "/api/admin-read/users/u%2F1");
  assert.equal(seen[0].init.credentials, "same-origin");
  assert.equal(seen[0].init.cache, "no-store");
  assert.equal(seen[0].init.method, "GET");
  const malformed = createAdminUsersApi(async () => response(200, { user: { id: "u1" } }));
  assert.deepEqual(await malformed.getUserDetail("u1"), { status: "unavailable" });
  const forbidden = createAdminUsersApi(async () => response(403, { redirect: "https://evil.example" }));
  assert.deepEqual(await forbidden.getUserDetail("u1"), { status: "forbidden" });
  const anonymous = createAdminUsersApi(async () => response(401, {}));
  assert.deepEqual(await anonymous.getUserDetail("u1"), { status: "anonymous" });
  const notFound = createAdminUsersApi(async () => response(404, {}));
  assert.deepEqual(await notFound.getUserDetail("u1"), { status: "notFound" });
  assert.deepEqual(await api.getUserDetail(""), { status: "notFound" });
  assert.equal(seen.length, 1, "empty ID must not fetch");
});

test("MIG-0731 U02a: detail sections render private data only as React-escaped text", () => {
  const html = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, { data: detailFixture }));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  for (const label of ["IDの主体整理", "権限と状態", "連携 X ID", "投稿作品", "連携申請履歴",
    "このユーザーへの管理操作", "このユーザーが実行した管理操作"]) {
    assert.ok(html.includes(label), label);
  }
  assert.match(html, /Active X ライク: 2/);
  assert.match(html, /\/user\/x1/);
  assert.match(html, /\/admin\/users\/u1\/edit/);
});

test("MIG-0731: privileged user reads reject followed and opaque receipts before parsing", async () => {
  const edit = { user: { id: "u1", name: "Tester", role: "user", is_banned: 0,
    can_create_events: 1, is_notification_enabled: 1 }, xUserIds: ["x1"], truncated: false };
  const operations = [
    [api => api.getUsers({ view: "discord", q: "test" }), fixture],
    [api => api.getUserDetail("u1"), detailFixture],
    [api => api.getUserEdit("u1"), edit],
  ];
  for (const [invoke, payload] of operations) {
    for (const metadata of [
      ...[200, 401, 403, 404, 501].map(status => ({ status, ok: status >= 200 && status < 300, redirected: true })),
      ...[301, 302, 303, 307, 308].map(status => ({ status, ok: false, redirected: false })),
      { status: 0, ok: false, type: "opaque" }, { status: 200, ok: true, type: "opaque" },
      { status: 200, ok: true, type: "opaqueredirect" },
      { status: 200, ok: true, type: "error" },
      { status: 200, ok: false, type: "basic" },
      { status: 200, ok: "true", type: "basic" },
      { status: 200, ok: 1, type: "basic" },
      { status: 200, ok: true, type: "basic", headers: new Headers({ "Content-Range": "bytes 0-9/100", "Content-Type": "application/json" }) },
      { status: 200, ok: true, type: "basic", headers: new Headers({ "Content-Range": "", "Content-Type": "application/json" }) },
      { status: 200, ok: true, type: "basic", headers: new Headers({}) },
      ...["text/html", "text/plain", "application/jsonp", "application/problem+json"].map(mime =>
        ({ status: 200, ok: true, type: "basic", headers: new Headers({ "Content-Type": mime }) })),
    ]) {
      let calls = 0, bodyReads = 0;
      const api = createAdminUsersApi(async (_path, init) => {
        calls++;
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "error");
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.cache, "no-store");
        return { ...metadata, json: async () => { bodyReads++; return payload; } };
      });
      assert.deepEqual(await invoke(api), { status: "unavailable" });
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0);
    }
    const api = createAdminUsersApi(async (_path, init) => {
      assert.equal(init.redirect, "error");
      return response(200, payload);
    });
    assert.equal((await invoke(api)).status, "ok");
    for (const [status, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"], [501, "unsupported"]]) {
      const denied = createAdminUsersApi(async () => response(status, {}));
      assert.deepEqual(await invoke(denied), { status: expected });
    }
  }
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const aborted = createAdminUsersApi(async () => { calls++; return response(200, fixture); });
  for (const outcome of await Promise.all([
    aborted.getUsers({ view: "discord", q: "test" }, controller.signal),
    aborted.getUserDetail("u1", controller.signal), aborted.getUserEdit("u1", controller.signal),
  ])) assert.deepEqual(outcome, { status: "unavailable" });
  assert.equal(calls, 0);
});

test("MIG-0731: list receipt uses the sent query even if caller filters mutate during fetch", async () => {
  for (const [payload, expected] of [[fixture, "ok"], [{ ...fixture, q: "other" }, "unavailable"]]) {
    const query = { view: "discord", q: "test", page: "1" };
    let finish, calls = 0;
    const api = createAdminUsersApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin-read/users?view=discord&q=test&page=1");
      assert.equal(init.redirect, "error");
      return new Promise(resolve => { finish = resolve; });
    });
    const pending = api.getUsers(query);
    query.q = "other";
    finish(response(200, payload));
    const outcome = await pending;
    assert.equal(outcome.status, expected);
    assert.equal(calls, 1);
    if (expected === "ok") assert.equal(outcome.data.q, "test");
    else assert.equal("data" in outcome, false);
  }
});

test("MIG-0731 U02b: authorized edit DTO GET is fail-closed and no-store", async () => {
  const edit = {
    user: { id: "u1", name: "Tester", role: "user", is_banned: 0,
      can_create_events: 1, is_notification_enabled: 1 },
    xUserIds: ["x1"], truncated: false,
  };
  const calls = [];
  const api = createAdminUsersApi(async (path, init) => {
    calls.push({ path, init }); return response(200, { ...edit, user: { ...edit.user, id: "user/1" } });
  });
  const result = await api.getUserEdit("user/1");
  assert.equal(result.status, "ok");
  assert.equal(calls[0].path, "/api/admin-read/users/user%2F1/edit");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.credentials, "same-origin");
  const bad = createAdminUsersApi(async () => response(200, { ...edit, truncated: "no" }));
  assert.deepEqual(await bad.getUserEdit("u1"), { status: "unavailable" });
  const denied = createAdminUsersApi(async () => response(403, { redirect: "https://evil.example" }));
  assert.deepEqual(await denied.getUserEdit("u1"), { status: "forbidden" });
  const missing = createAdminUsersApi(async () => response(404, {}));
  assert.deepEqual(await missing.getUserEdit("u1"), { status: "notFound" });
  assert.deepEqual(await api.getUserEdit(""), { status: "notFound" });
  assert.equal(calls.length, 1);
  const markup = renderToStaticMarkup(adminPageElement(AdminUserEditContent,
    { data: edit, onSaved() {} }));
  for (const label of ["ロール", "BAN 状態", "開催権限", "通知", "アイコン再計算"]) {
    assert.ok(markup.includes(label), label);
  }
});
test("MIG-0731 U02: detail/edit receipts require exact ID and bounded unique linked X IDs", async () => {
  const read = (body) => createAdminUsersApi(async () => response(200, body));
  for (const id of ["other", "U1", "u1 "]) {
    assert.deepEqual(await read(detailFixture).getUserDetail(id), { status: "unavailable" });
  }
  assert.equal((await read(detailFixture).getUserDetail("u1")).status, "ok");
  const base = { user: { id: "u1", name: "Tester", role: "user", is_banned: 0,
    can_create_events: 1, is_notification_enabled: 1 }, xUserIds: ["x1"], truncated: false };
  for (const id of ["other", "U1", "u1 "]) {
    assert.deepEqual(await read(base).getUserEdit(id), { status: "unavailable" });
  }
  const ids = Array.from({ length: 100 }, (_, i) => "x-" + String(i).padStart(3, "0"));
  for (const patch of [{ xUserIds: [] }, { xUserIds: ids }, { xUserIds: ids, truncated: true }]) {
    assert.equal((await read({ ...base, ...patch }).getUserEdit("u1")).status, "ok");
  }
  for (const patch of [{ xUserIds: [...ids, "extra"] }, { xUserIds: ["x1", "x1"] },
    { xUserIds: [""] }, { truncated: true }, { xUserIds: [], truncated: true }]) {
    assert.deepEqual(await read({ ...base, ...patch }).getUserEdit("u1"), { status: "unavailable" });
  }
});

test("MIG-0731 U02: detail receipts match Hono list limits, audit identity and interaction counts", async () => {
  const user = detailFixture.user;
  const audit = { id: "a1", created_at: 1700000000, table_name: "users",
    operation: "UPDATE", actor_user_id: user.id, target_id: user.id };
  const req = { id: "r1", requested_x_id: "x1", link_type: "new",
    target_x_user_id: null, status: "pending", requested_at: 1700000000 };
  // SQLite BINARY orders linked X IDs by raw text, not numeric suffix.
  // Keep the positive boundary fixtures ordered even past 9 and 99.
  const rows = (seed, length) => Array.from({ length }, (_, i) => ({
    ...seed, id: seed.id + "-" + String(i).padStart(3, "0"),
  }));
  const limits = [
    ["xIds", detailFixture.xIds[0], 100],
    ["recentVideos", detailFixture.recentVideos[0], 20],
    ["linkRequests", req, 10],
    ["recentByOperator", audit, 15],
    ["recentOnUser", audit, 15],
  ];
  let calls = 0;
  const read = async (body, expected) => {
    const api = createAdminUsersApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin-read/users/u1");
      assert.equal(init.method, "GET");
      assert.equal(init.cache, "no-store");
      return response(200, body);
    });
    const before = calls;
    const result = await api.getUserDetail(user.id);
    assert.equal(result.status, expected);
    assert.equal(calls, before + 1);
  };
  for (const [key, seed, limit] of limits) {
    for (const n of [0, 1, limit - 1, limit, limit + 1]) {
      await read({ ...detailFixture, [key]: rows(seed, n) }, n <= limit ? "ok" : "unavailable");
    }
    // All five Hono lists use primary-key rows; reject ambiguous identities
    // instead of silently deduplicating a malformed privileged receipt.
    await read({ ...detailFixture, [key]: [{ ...seed, id: "" }] }, "unavailable");
    await read({ ...detailFixture, [key]: [seed, seed] }, "unavailable");
    await read({ ...detailFixture, [key]: [seed, { ...seed, id: seed.id + "/&" }] }, "ok");
    await read({ ...detailFixture, [key]: rows(seed, limit - 1).concat(rows(seed, 1)) }, "unavailable");
  }
  // An audit can occur on both sides; unrelated actor/target on the other
  // side is valid, and does not justify a cross-list deduplication.
  await read({ ...detailFixture, recentByOperator: [audit], recentOnUser: [audit] }, "ok");
  await read({ ...detailFixture,
    recentByOperator: [{ ...audit, target_id: null }],
    recentOnUser: [{ ...audit, actor_user_id: null }] }, "ok");
  for (const wrong of [null, "", "other", "U1", "u1 "]) {
    await read({ ...detailFixture, recentByOperator: [{ ...audit, actor_user_id: wrong }] }, "unavailable");
    await read({ ...detailFixture, recentOnUser: [{ ...audit, target_id: wrong }] }, "unavailable");
  }
  for (const key of ["likeCount", "bookmarkCount"]) {
    for (const n of [-1, 0, 1, 0.5, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
      await read({ ...detailFixture, [key]: n }, Number.isSafeInteger(n) && n >= 0 ? "ok" : "unavailable");
    }
  }
  for (const active of [null, "", "x1", "legacy X"]) {
    for (const [likeCount, bookmarkCount] of [[0,0], [1,0], [0,1], [2,3]]) {
      await read({ ...detailFixture, user: { ...user, active_x_user_id: active }, likeCount, bookmarkCount },
        active || (likeCount === 0 && bookmarkCount === 0) ? "ok" : "unavailable");
    }
  }
});

test("MIG-0731 U01/U02: chronological receipts preserve the producer's raw descending order", async () => {
  const audit = { id: "a", created_at: 0, table_name: "users",
    operation: "UPDATE", actor_user_id: "u1", target_id: "u1" };
  const request = { id: "r", requested_x_id: "x1", link_type: "new",
    target_x_user_id: null, status: "pending", requested_at: 0 };
  const read = async (body, kind, expected) => {
    let calls = 0;
    const api = createAdminUsersApi(async (path, init) => {
      calls++;
      assert.equal(path, kind === "list" ? "/api/admin-read/users?view=discord&q=test" : "/api/admin-read/users/u1");
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      return response(200, body);
    });
    const result = kind === "list" ? await api.getUsers({ q: "test" }) : await api.getUserDetail("u1");
    assert.equal(result.status, expected);
    assert.equal(calls, 1);
    if (expected === "ok") assert.deepEqual(result.data, body);
    else assert.deepEqual(result, { status: "unavailable" });
  };
  const histories = [
    ["recentVideos", detailFixture.recentVideos[0], "created_at", 20],
    ["linkRequests", request, "requested_at", 10],
    ["recentByOperator", audit, "created_at", 15],
    ["recentOnUser", audit, "created_at", 15],
  ];
  const makeRows = (seed, field, values) => values.map((value, i) => ({
    ...seed, id: seed.id + "-" + (values.length - i), [field]: value,
  }));
  for (const [field, seed, time, cap] of histories) {
    for (const values of [[], [0], [1700000000000, 1700000000, 0, -1],
      [50, 50, 0], Array.from({ length: cap }, (_, i) => cap - i)]) {
      await read({ ...detailFixture, [field]: makeRows(seed, time, values) }, "detail", "ok");
    }
    for (const values of [[1, 2], [50, 0, 1], [-2, -1], [0, 1700000000000]]) {
      await read({ ...detailFixture, [field]: makeRows(seed, time, values) }, "detail", "unavailable");
    }
  }
  // No secondary ordering is mandated for ties. The same audit can occur
  // in both independently ordered timelines.
  await read({ ...detailFixture,
    recentByOperator: makeRows(audit, "created_at", [20, 10]),
    recentOnUser: makeRows(audit, "created_at", [30, 20, 20]),
  }, "detail", "ok");
  for (const [values, expected] of [
    [[1700000000000, 1700000000, 0, -1], "ok"], [[50, 50], "ok"],
    [[1, 2], "unavailable"], [[50, 0, 1], "unavailable"],
    [Array.from({ length: 50 }, (_, i) => 50 - i), "ok"],
  ]) {
    await read({ ...fixture, paging: { ...fixture.paging, total: values.length },
      users: makeRows(fixture.users[0], "created_at", values) }, "list", expected);
  }
});

test("MIG-0731 U01/U02: X-ID list, detail and edit receipts preserve SQLite BINARY ordering", async () => {
  const xRow = { id: "x", x_name: "X", icon_url: null, approval_status: "approved",
    primary_auth_user_id: "u1", primary_auth_user_name: null,
    linked_auth_user_count: 2, active_holder_count: 1 };
  const edit = { user: { id: "u1", name: null, role: "user", is_banned: 0,
    can_create_events: 1, is_notification_enabled: 1 }, truncated: false };
  // A binary UTF-8 oracle, not JS localeCompare or UTF-16 order.
  const ordered = ids => [...ids].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const seeds = ["0", "A", "Z", "_", "a", "a0", "a00", "aa", "z",
    "e\u0301", "\u00e9", "日本語", "\ue000", "\uffff", "\u{10000}", "\u{1f600}"];
  const unicode = ordered(seeds);
  assert.ok(unicode.indexOf("\ue000") < unicode.indexOf("\u{10000}"));
  const read = async (kind, ids, expected, truncated = false) => {
    const payload = kind === "list" ? { ...fixture, view: "xid", q: "", users: [],
      paging: { page: 1, pageSize: 50, total: ids.length },
      xUsers: ids.map(id => ({ ...xRow, id })) }
      : kind === "detail" ? { ...detailFixture, xIds: ids.map(id => ({ ...detailFixture.xIds[0], id })) }
      : { ...edit, xUserIds: ids, truncated };
    const path = kind === "list" ? "/api/admin-read/users?view=xid"
      : kind === "detail" ? "/api/admin-read/users/u1" : "/api/admin-read/users/u1/edit";
    let calls = 0;
    const api = createAdminUsersApi(async (url, init) => {
      calls++;
      assert.equal(url, path);
      assert.equal(init.method, "GET");
      assert.equal(init.cache, "no-store");
      return response(200, payload);
    });
    const result = kind === "list" ? await api.getUsers({ view: "xid" })
      : kind === "detail" ? await api.getUserDetail("u1") : await api.getUserEdit("u1");
    assert.equal(calls, 1);
    if (expected) assert.deepEqual(result, { status: "ok", data: payload });
    else assert.deepEqual(result, { status: "unavailable" });
  };
  for (const kind of ["list", "detail", "edit"]) {
    for (const ids of [[], ["x"], unicode, ["A", "a"], ["a", "a0"], ["\ue000", "\u{10000}"]]) {
      await read(kind, ids, true);
    }
    for (const ids of [["a", "A"], ["a0", "a"], ["\u{10000}", "\ue000"],
      [...unicode].reverse(), ["a", "a"]]) await read(kind, ids, false);
    const cap = kind === "list" ? 50 : 100;
    const full = Array.from({ length: cap }, (_, i) => "x-" + String(i).padStart(3, "0"));
    await read(kind, full, true, kind === "edit");
    const swapped = [...full];
    [swapped[cap - 2], swapped[cap - 1]] = [swapped[cap - 1], swapped[cap - 2]];
    await read(kind, swapped, false, kind === "edit");
  }
});

test("MIG-0731 U02b: writes preserve exact Hono routes, JSON keys and fail-closed errors", async () => {
  const calls = [];
  const actions = createAdminUserEditMutations(async (path, init) => {
    calls.push({ path, init }); return response(200, { ok: true });
  });
  await actions.setRole("u/1", "moderator");
  await actions.setBanned("u/1", 1, "reason");
  await actions.setBanned("u/1", 0);
  await actions.setNotifications("u/1", 0);
  await actions.setCanCreateEvents("u/1", 1);
  await actions.refreshXIcon("x/1");
  assert.deepEqual(calls.map(x => x.path), [
    "/api/admin/users/u%2F1/role", "/api/admin/users/u%2F1/banned",
    "/api/admin/users/u%2F1/banned", "/api/admin/users/u%2F1/notifications",
    "/api/admin/users/u%2F1/can-create-events", "/api/admin/x-users/x%2F1/icon-refresh",
  ]);
  assert.deepEqual(calls.map(x => JSON.parse(x.init.body)), [
    { role: "moderator" }, { is_banned: 1, reason: "reason" },
    { is_banned: 0 }, { is_notification_enabled: 0 }, { can_create_events: 1 }, {},
  ]);
  assert.ok(calls.every(x => x.init.method === "POST" && x.init.credentials === "same-origin" &&
    x.init.cache === "no-store" && x.init.headers["content-type"] === "application/json"));
  assert.deepEqual(await actions.setBanned("u1", 1, ""), { status: "unavailable" });
  assert.equal(calls.length, 6, "missing BAN reason must never write");
  const bad = createAdminUserEditMutations(async () => response(500, { ok: true }));
  assert.deepEqual(await bad.setRole("u1", "user"), { status: "unverified" });
  for (const [status, payload] of [
    [202, { ok: true }], [500, { ok: false, message: "server failed" }],
    [503, { ok: false, message: "preflight unavailable" }], [200, { ok: false, message: "unexpected" }],
  ]) {
    const uncertain = createAdminUserEditMutations(async () => response(status, payload));
    assert.deepEqual(await uncertain.setRole("u1", "user"), { status: "unverified" },
      "HTTP " + status + " must not be treated as a retryable application rejection");
  }
  const conflict = createAdminUserEditMutations(async () => response(409, { ok: false, message: "conflict" }));
  assert.deepEqual(await conflict.setRole("u1", "user"), {
    status: "conflict", message: "conflict",
  }, "known atomic conflict needs a fresh user snapshot, not an uncertain-write acknowledgement");
  const denial = createAdminUserEditMutations(async () => response(401, {}));
  assert.deepEqual(await denial.setRole("u1", "admin"), { status: "anonymous" });
  const malformed = createAdminUserEditMutations(async () => response(200, { ok: "yes" }));
  assert.deepEqual(await malformed.setRole("u1", "admin"), { status: "unverified" });
  const schemaInvalidSuccess = createAdminUserEditMutations(async () =>
    response(200, { ok: true, message: 123 }));
  assert.deepEqual(await schemaInvalidSuccess.setRole("u1", "admin"), { status: "unverified" });
});

test("MIG-0731 U04: CURRENT detail navigation preserves encoded video and audit record links", () => {
  const data = {
    ...detailFixture,
    recentVideos: [
      { id: "video/a&b", title: "My video", status: "public", created_at: 1700000000 },
      { id: "private-v", title: "<unsafe>", status: "private", created_at: 1700000000 },
    ],
    recentByOperator: [{
      id: "audit1", created_at: 1700000000, table_name: "videos",
      operation: "UPDATE", actor_user_id: "u1", target_id: "row/a&b",
    }],
  };
  const html = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, { data }));
  assert.match(html, /href="\/admin\/videos\/video%2Fa%26b"/);
  assert.match(html, /href="\/admin\/audit\?record=row%2Fa%26b"/);
  assert.match(html, /My video/);
  const videos = html.split("投稿作品 (2)")[1].split("X ID 連携申請履歴")[0];
  assert.match(videos, /<ul class="fn-console-list">/);
  assert.equal((videos.match(/class="fn-console-list-item"/g) ?? []).length, 2);
  assert.match(videos, /<span class="fn-badge fn-badge-soft">public<\/span><a class="fn-console-list-link" href="\/admin\/videos\/video%2Fa%26b">My video<\/a><span class="fn-td-muted">2023\/11\/15<\/span>/);
  assert.match(videos, /<span class="fn-badge fn-badge-soft">private<\/span><a class="fn-console-list-link" href="\/admin\/videos\/private-v">&lt;unsafe&gt;<\/a>/);
  assert.doesNotMatch(videos, /<unsafe>/);
  const empty = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, {
    data: { ...data, recentVideos: [] },
  })).split("投稿作品 (0)")[1].split("X ID 連携申請履歴")[0];
  assert.match(empty, /投稿はありません。/);
  assert.doesNotMatch(empty, /fn-console-list/);
  assert.doesNotMatch(html, /href="\/admin\/videos\/video\/a&amp;b"/);
});

test("MIG-0731 U02b BAN confirmation is bound to unchanged reason and current user state", () => {
  assert.equal(canConfirmUserBan("rule violation", "rule violation", false, false), true);
  assert.equal(canConfirmUserBan(" rule violation ", "rule violation", false, false), true);
  assert.equal(canConfirmUserBan("changed", "rule violation", false, false), false);
  assert.equal(canConfirmUserBan("", "", false, false), false);
  assert.equal(canConfirmUserBan("rule violation", null, false, false), false);
  assert.equal(canConfirmUserBan("rule violation", "rule violation", true, false), false);
  assert.equal(canConfirmUserBan("rule violation", "rule violation", false, true), false);
  const markup = renderToStaticMarkup(adminPageElement(AdminUserEditContent, {
    data: { user: { id: "u1", name: "Tester", role: "user", is_banned: 0,
      can_create_events: 0, is_notification_enabled: 1 }, xUserIds: [], truncated: false },
    onSaved() {},
  }));
  assert.match(markup, /BAN 理由/);
  assert.doesNotMatch(markup, /role="alertdialog"/);
});

test("MIG-0731 U02b: BAN confirmation locks editor controls without disabling cancel", () => {
  // Separate editor lock from the dialog's network-pending state for all inputs.
  const cases = [
    [false, false, false, false, false],
    [false, false, true,  false, true],
    [false, true,  false, true,  false],
    [false, true,  true,  true,  true],
    [true,  false, false, true,  false],
    [true,  false, true,  true,  true],
    [true,  true,  false, true,  false],
    [true,  true,  true,  true,  true],
  ];
  for (const [writeLocked, confirmationOpen, writePending, controlsLocked, dialogBusy] of cases) {
    assert.deepEqual(adminUserConfirmationState(writeLocked, confirmationOpen, writePending),
      { controlsLocked, dialogBusy });
  }
  for (const busy of [false, true]) {
    const markup = renderToStaticMarkup(React.createElement(ConfirmDialog, {
      open: true,
      title: "ユーザーを BAN",
      message: "このユーザーを BAN します。",
      confirmLabel: "BAN する",
      cancelLabel: "キャンセル",
      tone: "danger",
      busy: adminUserConfirmationState(busy, true, busy).dialogBusy,
      onConfirm() {},
      onCancel() {},
    }));
    const cancel = markup.match(/<button[^>]*>キャンセル<\/button>/)?.[0];
    const confirm = markup.match(/<button[^>]*>(?:BAN する|処理中…)<\/button>/)?.[0];
    assert.ok(cancel);
    assert.ok(confirm);
    assert.equal(/\sdisabled(?:=|[\s>])/.test(cancel), busy);
    assert.equal(/\sdisabled(?:=|[\s>])/.test(confirm), busy);
    assert.equal(confirm.includes("処理中…"), busy);
  }
});

test("MIG-0731 U04: CURRENT edit controls expose selected role and toggle state", () => {
  const roleNames = ["user", "moderator", "admin"];
  for (const role of roleNames) {
    for (const canCreate of [0, 1]) {
      for (const notifications of [0, 1]) {
        const html = renderToStaticMarkup(adminPageElement(AdminUserEditContent, {
          data: { user: { id: "u1", name: "Tester", role, is_banned: 0,
            can_create_events: canCreate, is_notification_enabled: notifications },
            xUserIds: [], truncated: false },
          onSaved() {}, onAccessRevoked() {},
        }));
        const buttons = [...html.matchAll(/<button\b([^>]*)>([^<]*)<\/button>/g)];
        const check = (label, selected) => {
          const matches = buttons.filter(([, , text]) => text === label);
          assert.equal(matches.length, 1, label);
          const attrs = matches[0][1];
          assert.ok(attrs.includes('aria-pressed="' + selected + '"'), label);
          assert.ok(attrs.includes('class="fn-btn fn-btn-sm fn-btn-' + (selected ? "primary" : "ghost") + '"'), label);
        };
        for (const r of roleNames) check(r, role === r);
        check("開催権限" + (canCreate ? "ON" : "OFF"), canCreate === 1);
        check("通知" + (notifications ? "ON" : "OFF"), notifications === 1);
        assert.match(html, /同 creator_x_user_id の最新作品の icon_url から/);
        assert.match(html, /x_users\.icon_url/);
        assert.match(html, /連携済 X ID がありません。/);
      }
    }
  }
});

test("MIG-0731 U02b: admin mutations use a synchronous single-flight guard", () => {
  const lock = { current: false };
  assert.equal(acquireAdminUserWriteLock(lock), true);
  assert.equal(lock.current, true);
  assert.equal(acquireAdminUserWriteLock(lock), false, "second synchronous action must not start");
  lock.current = false; // finally after request completion
  assert.equal(acquireAdminUserWriteLock(lock), true);
});

test("MIG-0731 U04: CURRENT legacy editable permission scope keys expand, never disappear", () => {
  const legacy = fieldsSetFromCsv("video.basics,video.members,video.member_chapters");
  assert.deepEqual([...legacy].sort(), ["title", "part", "is_collab", "members", "chapters"].sort());
  const json = fieldsSetFromCsv('["video.credits","title","invalid-key"]');
  assert.deepEqual([...json].sort(), ["music", "music_reference_url", "credit", "title"].sort());
  assert.deepEqual(permissionsPayload(legacy, new Set()).default_editable_fields,
    ["title", "part", "is_collab", "members", "chapters"]);
  assert.deepEqual([...fieldsSetFromCsv("unknown-key")], []);
});

test("MIG-0731 U04: permission save receipts require the complete success DTO", () => {
  const valid = {
    ok: true, message: "saved",
    settings: { default_editable_fields: "title", upcoming_editable_fields: null },
  };
  assert.equal(isValidPermissionSaveResponse(valid), true);
  assert.equal(isValidPermissionSaveResponse({ ...valid, message: { html: "<script>" } }), false);
  assert.equal(isValidPermissionSaveResponse({ ...valid,
    settings: { default_editable_fields: ["title"], upcoming_editable_fields: null } }), false);
  assert.equal(isValidPermissionSaveResponse({ ok: true, message: "saved" }), false,
    "a success receipt without settings is incomplete");
  assert.equal(isValidPermissionSaveResponse({ ok: true, settings: valid.settings }), false,
    "a success receipt without message is incomplete");
  assert.equal(isValidPermissionSaveResponse({ ok: true, settings: {} }), false);
  assert.equal(isValidPermissionSaveResponse({ ok: false, message: "conflict" }), true,
    "known application errors retain their message");
  assert.equal(isValidPermissionSaveResponse({ ok: false }), false);
  assert.equal(isValidPermissionSaveResponse({ ok: false, message: "conflict", settings: valid.settings }), false);
  assert.equal(isValidPermissionSaveResponse({ ok: "true" }), false);
  const lock = { current: false };
  assert.equal(acquirePermissionSaveLock(lock), true);
  assert.equal(acquirePermissionSaveLock(lock), false);
  lock.current = false;
  assert.equal(acquirePermissionSaveLock(lock), true);
});


test("MIG-0731 U04: CURRENT Discord and X-ID list avatar parity (icon, fallback, untrusted label)", () => {
  const discordWithImage = renderUserRows(React.createElement(DiscordRows, {
    rows: [{ ...fixture.users[0], image: "https://cdn.discordapp.com/avatars/u1/avatar.png" }],
  }));
  assert.match(discordWithImage, /<img[^>]*src="https:\/\/cdn\.discordapp\.com\/avatars\/u1\/avatar\.png"/);
  assert.match(discordWithImage, /Tester/);
  const discordFallback = renderUserRows(React.createElement(DiscordRows, {
    rows: [{ ...fixture.users[0], name: "<admin>", image: null }],
  }));
  assert.doesNotMatch(discordFallback, /<img/);
  assert.match(discordFallback, /&lt;admin&gt;/);
  assert.doesNotMatch(discordFallback, /<admin>/);

  const x = {
    id: "x-user/1", x_name: "X Persona", icon_url: "https://drive.google.com/file/d/abcDEF123/view",
    approval_status: "approved", primary_auth_user_id: null,
    primary_auth_user_name: null, linked_auth_user_count: 0, active_holder_count: 0,
  };
  const xImage = renderUserRows(React.createElement(XIdRows, { rows: [x] }));
  assert.match(xImage, /<img[^>]*src="\/api\/google-drive-image\/abcDEF123"/);
  assert.match(xImage, /X Persona/);
  const xFallback = renderUserRows(React.createElement(XIdRows, {
    rows: [{ ...x, icon_url: null, x_name: "<private>" }],
  }));
  assert.doesNotMatch(xFallback, /<img/);
  assert.match(xFallback, /&lt;private&gt;/);
  assert.doesNotMatch(xFallback, /<private>/);
});


test("MIG-0731 U05: Discord rows preserve every normalized distinct approved linked-X badge", () => {
  const html = renderUserRows(React.createElement(DiscordRows, {
    rows: [{ ...fixture.users[0], active_x_user_id: "ALICE_X", active_x_name: "Alice",
      linked_x_user_ids: ["ALICE_X", "alice_x", "beta"] }],
  }));
  assert.match(html, /<strong>Alice<\/strong>/);
  assert.match(html, /class="fn-badge fn-badge-soft"[^>]*>@alice_x<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-soft"[^>]*>@beta<\/span>/);
  assert.equal((html.match(/class="fn-badge fn-badge-soft"[^>]*>@/g) ?? []).length, 2,
    "normalized duplicate X IDs render only once");
});


test("MIG-0731 U04: both admin user tables preserve CURRENT keyboard-accessible horizontal scroll", () => {
  const discord = renderUserRows(React.createElement(DiscordRows, { rows: fixture.users }));
  const xId = renderUserRows(React.createElement(XIdRows, { rows: [] }));
  for (const html of [discord, xId]) {
    assert.match(html, /class="fn-hscroll-surface"/);
    assert.match(html, /class="fn-table-scroll fn-scroll-affordance"/);
    assert.match(html, /横にスクロールして全体を表示できます/);
    assert.match(html, /<table class="fn-table"/);
    assert.match(html, /<thead>/);
  }
  assert.match(discord, /Discord/);
  assert.match(xId, /Discord連携/);
});


test("MIG-0731 U04: CURRENT X-ID approval badge semantics survive Ops migration", () => {
  const base = {
    id: "x1", x_name: "Account", icon_url: null,
    primary_auth_user_id: null, primary_auth_user_name: null,
    linked_auth_user_count: 0, active_holder_count: 0,
  };
  for (const [status, tone, label] of [
    ["approved", "accent", "承認済み"],
    ["rejected", "danger", "却下"],
    ["pending", "warning", "承認待ち"],
    [null, "warning", "未設定"],
    ["imported", "warning", "未設定"],
  ]) {
    const html = renderUserRows(React.createElement(XIdRows, {
      rows: [{ ...base, approval_status: status }],
    }));
    assert.ok(html.includes('class="fn-badge fn-badge-' + tone + '">' + label + "</span>"),
      "incorrect approval status badge for " + String(status));
  }
  const active = renderUserRows(React.createElement(XIdRows, {
    rows: [{ ...base, approval_status: "approved", active_holder_count: 2 }],
  }));
  assert.match(active, /class="fn-badge fn-badge-soft"[^>]*>active<\/span>/);
});

test("MIG-0731 U04: CURRENT registration relative-time boundary parity (seconds and milliseconds)", () => {
  const now = 1800000000;
  const cases = [
    [0, "今"], [59, "今"], [60, "1分前"], [3599, "59分前"],
    [3600, "1時間前"], [86399, "23時間前"], [86400, "1日前"],
    [2591999, "29日前"], [2592000, "1か月前"],
    [31535999, "12か月前"], [31536000, "1年前"],
  ];
  for (const [age, expected] of cases) {
    assert.equal(formatAdminUserCreatedRelative(now - age, now), expected, "seconds: " + age);
    assert.equal(formatAdminUserCreatedRelative((now - age) * 1000, now), expected, "milliseconds: " + age);
  }
  assert.equal(formatAdminUserCreatedRelative(Number.NaN, now), "");
  assert.equal(formatAdminUserCreatedRelative(now + 10, now), "今");
});

test("MIG-0731 U04: CURRENT Discord role badges and audit link semantics", () => {
  const base = { ...fixture.users[0], can_create_events: 0 };
  const cases = [
    [{ role: "admin", is_banned: 0 }, "fn-badge-accent", "ADMIN"],
    [{ role: "moderator", is_banned: 0 }, "fn-badge-warning", "MOD"],
    [{ role: "user", is_banned: 0 }, "fn-badge-soft", "USER"],
    [{ role: null, is_banned: 0 }, "fn-badge-soft", "USER"],
    [{ role: "admin", is_banned: 1 }, "fn-badge-danger", "BAN"],
  ];
  for (const [fields, tone, label] of cases) {
    const html = renderUserRows(React.createElement(DiscordRows, {
      rows: [{ ...base, ...fields }],
    }));
    assert.ok(html.includes('class="fn-badge ' + tone + '">' + label + '</span>'),
      "incorrect role badge for " + JSON.stringify(fields));
    assert.match(html, /title="このユーザーが実行した管理操作の監査ログ"/);
    assert.match(html, /href="\/admin\/audit\?actor=u1"/);
  }
  const hosted = renderUserRows(React.createElement(DiscordRows, {
    rows: [{ ...base, can_create_events: 1 }],
  }));
  assert.match(hosted, /fn-badge fn-badge-accent" style="margin-left:4px">開催可/);
});

test("MIG-0731 U04: CURRENT detail privilege badges distinguish role, BAN, TOS, email, active X", () => {
  const render = (userChanges) => renderToStaticMarkup(adminPageElement(AdminUserDetailContent, {
    data: { ...detailFixture, user: { ...detailFixture.user, ...userChanges } },
  }));
  const admin = render({ role: "admin", is_banned: 1, is_tos_accepted: 0,
    can_create_events: 1, emailVerified: null, terms_reaccept_required: 1 });
  assert.match(admin, /class="fn-badge fn-badge-accent">role: admin/);
  assert.match(admin, /class="fn-badge fn-badge-danger">BAN: ON/);
  assert.match(admin, /class="fn-badge fn-badge-danger">TOS: 未同意/);
  assert.match(admin, /class="fn-badge fn-badge-warning">email 認証: 未/);
  assert.match(admin, /class="fn-badge fn-badge-warning">再同意要求中/);
  assert.match(admin, /class="fn-badge fn-badge-accent">開催権限: ON/);
  assert.match(admin, /Active X: @x1/);

  const moderator = render({ role: "moderator", is_banned: 0, is_tos_accepted: 1,
    can_create_events: 0, emailVerified: 1700000000, terms_reaccept_required: 0 });
  assert.match(moderator, /class="fn-badge fn-badge-warning">role: moderator/);
  assert.match(moderator, /class="fn-badge fn-badge-soft">BAN: OFF/);
  assert.match(moderator, /class="fn-badge fn-badge-accent">TOS: 同意済/);
  assert.match(moderator, /class="fn-badge fn-badge-accent">email 認証: 済/);
  assert.match(moderator, /class="fn-badge fn-badge-neutral">開催権限: OFF/);
  assert.doesNotMatch(moderator, /再同意要求中/);
});

test("MIG-0731 U04: CURRENT detail hides Active X library counts when there is no active identity", () => {
  const html = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, {
    data: { ...detailFixture, user: { ...detailFixture.user, active_x_user_id: null },
      likeCount: 0, bookmarkCount: 0 },
  }));
  assert.match(html, /Active X: -/);
  assert.doesNotMatch(html, /Active X ライク:/);
  assert.doesNotMatch(html, /Active X ブックマーク:/);
  assert.match(html, /連携 X ID/);
});

test("MIG-0731 U04: every privileged user mutation invalidates access on 403 regardless of body", async () => {
  for (const body of [{ ok: false, message: "Not authorized" }, { ok: true }, { error: "no access" }]) {
    const calls = [];
    const writes = createAdminUserEditMutations(async (path, init) => {
      calls.push({ path, init });
      return response(403, body);
    });
    for (const action of [
      () => writes.setRole("u1", "moderator"),
      () => writes.setBanned("u1", 1, "reason"),
      () => writes.setNotifications("u1", 0),
      () => writes.setCanCreateEvents("u1", 1),
      () => writes.refreshXIcon("x1"),
    ]) {
      assert.deepEqual(await action(), { status: "forbidden" });
    }
    assert.equal(calls.length, 5);
    assert.ok(calls.every(({ init }) => init.credentials === "same-origin" &&
      init.cache === "no-store"));
  }
  const noJson = createAdminUserEditMutations(async () =>
    new Response("forbidden", { status: 403, headers: { "content-type": "text/plain" } }));
  assert.deepEqual(await noJson.setRole("u1", "user"), { status: "forbidden" });
  const validError = createAdminUserEditMutations(async () => response(400, {
    ok: false, message: "Invalid role",
  }));
  assert.deepEqual(await validError.setRole("u1", "user"),
    { status: "ok", data: { ok: false, message: "Invalid role" } });
});

test("MIG-0731 U04: admin write rejects redirected/opaque receipts before JSON or authority classification", async () => {
  const payload = permissionsPayload(new Set(["title"]), new Set());
  const receipts = [
    ...[300, 301, 302, 303, 304, 307, 308, 399].map(status => ({ status })),
    { status: 0, type: "opaqueredirect" },
    { status: 0, type: "opaque" },
    { status: 0, type: "error" },
    { status: 200, type: "error" },
    { status: 200, ok: false },
    { status: 200, ok: "true" },
    { status: 200, ok: 1 },
    ...[400, 404, 409, 413].map(status => ({ status, ok: true })),
    ...[200, 400, 404, 409, 413].flatMap(status => ["", "bytes 0-9/100"].map(range =>
      ({ status, headers: new Headers({ "Content-Range": range }) }))),
    ...[200, 400, 401, 403, 404, 409, 500].map(status => ({ status, redirected: true })),
  ];
  for (const receipt of receipts) {
    let calls = 0, bodyReads = 0;
    const fetchFn = async (path, init) => {
      calls++;
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      assert.equal(init.method, path === "/api/admin/permissions/editable-fields" ? "PUT" : "POST");
      return {
        ok: receipt.status === 200,
        ...receipt,
        async json() { bodyReads++; return { ok: true, message: "PRIVATE_REDIRECT_CANARY" }; },
      };
    };
    const writes = createAdminUserEditMutations(fetchFn);
    const actions = [
      () => writes.setRole("u1", "moderator"),
      () => writes.setBanned("u1", 1, "reason"),
      () => writes.setBanned("u1", 0),
      () => writes.setNotifications("u1", 0),
      () => writes.setCanCreateEvents("u1", 1),
      () => writes.refreshXIcon("x1"),
      () => createEditableFieldsMutations(fetchFn).save(payload),
    ];
    for (const action of actions) assert.deepEqual(await action(), { status: "unverified" });
    assert.equal(calls, actions.length);
    assert.equal(bodyReads, 0);
  }
  let calls = 0;
  const writes = createAdminUserEditMutations(async (_path, init) => {
    calls++;
    assert.equal(init.redirect, "error");
    throw Error("PRIVATE_NETWORK_CANARY");
  });
  assert.deepEqual(await writes.setRole("u1", "moderator"), { status: "unverified" });
  assert.equal(calls, 1);
});

test("MIG-0731 U04: malformed write target IDs settle without transport or retargeting", async () => {
  let calls = 0;
  const writes = createAdminUserEditMutations(async () => {
    calls++;
    return response(200, { ok: true });
  });
  for (const id of ["", ".", "..", " ", " u1", "u1 ", "\u3000u1", "u\u0000x", "u\nx", "u\u007fx", "\uD800", "\uDC00", null, undefined, 1]) {
    for (const action of [
      () => writes.setRole(id, "moderator"),
      () => writes.setBanned(id, 1, "reason"),
      () => writes.setBanned(id, 0),
      () => writes.setNotifications(id, 1),
      () => writes.setCanCreateEvents(id, 0),
      () => writes.refreshXIcon(id),
    ]) assert.deepEqual(await action(), { status: "unavailable" }, String(id));
  }
  assert.equal(calls, 0);
  assert.deepEqual(await writes.setRole("u/1", "moderator"), { status: "ok", data: { ok: true } });
  assert.equal(calls, 1);
});

test("MIG-0731 U04: permission policy writes fail closed on 403 without changing shared transport", async () => {
  const payload = permissionsPayload(new Set(["title"]), new Set());
  const calls = [];
  const denied = createEditableFieldsMutations(async (path, init) => {
    calls.push({ path, init });
    return response(403, { ok: false, message: "role revoked" });
  });
  assert.deepEqual(await denied.save(payload), { status: "forbidden" });
  assert.deepEqual(calls.map((c) => c.path), ["/api/admin/permissions/editable-fields"]);
  assert.equal(calls[0].init.method, "PUT");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(calls[0].init.cache, "no-store");
  assert.deepEqual(JSON.parse(calls[0].init.body), payload);

  const malformedDenied = createEditableFieldsMutations(async () =>
    new Response("no", { status: 403 }));
  assert.deepEqual(await malformedDenied.save(payload), { status: "forbidden" });

  const notLoggedIn = createEditableFieldsMutations(async () => response(401, {}));
  assert.deepEqual(await notLoggedIn.save(payload), { status: "anonymous" });
  const validationError = createEditableFieldsMutations(async () => response(400, {
    ok: false, message: "Invalid payload",
  }));
  assert.deepEqual(await validationError.save(payload), {
    status: "ok", data: { ok: false, message: "Invalid payload" },
  });
});


test("MIG-0731 U04: linked-X detail uses CURRENT cards, active marker, approval tones, escaped labels", () => {
  const data = { ...detailFixture,
    xIds: [
      { id: "x/active", x_name: "<unsafe>", icon_url: null, approval_status: "approved" },
      { id: "x-pending", x_name: "Pending", icon_url: null, approval_status: "pending" },
      { id: "x-rejected", x_name: "Rejected", icon_url: null, approval_status: "rejected" },
    ],
    user: { ...detailFixture.user, active_x_user_id: "x/active" },
  };
  const html = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, { data }));
  assert.match(html, /class="fn-console-xid-grid"/);
  assert.match(html, /class="fn-console-xid-card fn-console-xid-card--active"/);
  assert.match(html, /class="fn-badge fn-badge-soft">Active<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-accent">承認<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-warning">待ち<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-danger">却下<\/span>/);
  assert.match(html, /href="\/user\/x%2Factive"/);
  assert.match(html, /&lt;unsafe&gt;/);
  assert.doesNotMatch(html, /<unsafe>/);
  assert.equal((html.match(/class="fn-console-xid-card/g) ?? []).length, 3);
});

test("MIG-0731 U04: linked-X request table preserves CURRENT status badges, scrolling and escaping", () => {
  const data = { ...detailFixture, linkRequests: [
    { id: "r1", requested_x_id: "x&y", link_type: "merge", target_x_user_id: null, status: "rejected", requested_at: 1700000000 },
    { id: "r2", requested_x_id: "alias", link_type: "alias", target_x_user_id: "<x>", status: "approved", requested_at: 1700000000 },
    { id: "r3", requested_x_id: null, link_type: null, target_x_user_id: null, status: null, requested_at: 1700000000 },
  ] };
  const html = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, { data }));
  assert.match(html, /class="fn-hscroll-surface"/);
  assert.match(html, /class="fn-table-scroll fn-scroll-affordance"/);
  assert.match(html, /横にスクロールして全体を表示できます/);
  assert.match(html, /class="fn-badge fn-badge-danger">merge<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-warning">alias<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-soft">new<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-danger">rejected<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-accent">approved<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-warning">pending<\/span>/);
  assert.match(html, /&lt;x&gt;/);
  assert.doesNotMatch(html, /<x>/);
  assert.match(html, /@x&amp;y/);
});


test("MIG-0731 U04: two audit timelines use CURRENT-specific fourth column and action tones", () => {
  const data = { ...detailFixture,
    recentOnUser: [
      { id: "t1", created_at: 1700000000, table_name: "users",
        operation: "DELETE", actor_user_id: "admin<1>", target_id: "u1" },
      { id: "t2", created_at: 1700000001, table_name: "users",
        operation: "CREATE", actor_user_id: null, target_id: "u1" },
    ],
    recentByOperator: [
      { id: "o1", created_at: 1700000002, table_name: "videos",
        operation: "UPDATE", actor_user_id: "u1", target_id: "record/a&b" },
    ],
  };
  const html = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, { data }));
  const target = html.split("このユーザーへの管理操作 (target_id 一致)")[1]
    .split("このユーザーが実行した管理操作 (operator 一致)")[0];
  const operator = html.split("このユーザーが実行した管理操作 (operator 一致)")[1];
  assert.match(target, /<th>実行者<\/th>/);
  assert.doesNotMatch(target, /<th>レコード<\/th>/);
  assert.match(target, /class="fn-badge fn-badge-danger">DELETE<\/span>/);
  assert.match(target, /class="fn-badge fn-badge-accent">CREATE<\/span>/);
  assert.match(target, /admin&lt;1&gt;/);
  assert.doesNotMatch(target, /<admin/);
  assert.match(operator, /<th>レコード<\/th>/);
  assert.doesNotMatch(operator, /<th>実行者<\/th>/);
  assert.match(operator, /class="fn-badge fn-badge-soft">UPDATE<\/span>/);
  assert.match(operator, /href="\/admin\/audit\?record=record%2Fa%26b"/);
  for (const section of [target, operator]) {
    assert.match(section, /class="fn-hscroll-surface"/);
    assert.match(section, /横にスクロールして全体を表示できます/);
  }
});

test("MIG-0731 U04: empty audit timelines do not expose table headers or stale data", () => {
  const html = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, {
    data: { ...detailFixture, recentOnUser: [], recentByOperator: [] },
  }));
  const section = html.split("このユーザーへの管理操作 (target_id 一致)")[1];
  assert.equal((section.match(/該当する履歴はありません。/g) ?? []).length, 2);
  assert.doesNotMatch(section, /<th>実行者<\/th>/);
  assert.doesNotMatch(section, /<th>レコード<\/th>/);
});


test("MIG-0731 U04: CURRENT video date is formatted in explicit JST, not runner timezone", () => {
  assert.equal(formatAdminVideoDate(Date.UTC(2020, 0, 1, 0, 0) / 1000), "2020/01/01");
  assert.equal(formatAdminVideoDate(Date.UTC(2019, 11, 31, 16, 0) / 1000), "2020/01/01");
  assert.equal(formatAdminVideoDate(Date.UTC(2019, 11, 31, 14, 59) / 1000), "2019/12/31");
  assert.equal(formatAdminVideoDate(Number.NaN), "—");
  assert.equal(formatAdminVideoDate(Number.POSITIVE_INFINITY), "—");
});

test("MIG-0731 U04: CURRENT detail uses relative audit/registration/application times and verified-email note", () => {
  const now = Math.floor(Date.now() / 1000);
  const data = {
    ...detailFixture,
    user: { ...detailFixture.user, created_at: (now - 120) * 1000,
      emailVerified: (now - 3700) * 1000 },
    recentVideos: [{ id: "v1", title: "Video One", status: "public",
      created_at: Date.UTC(2019, 11, 31, 16, 0) / 1000 }],
    recentOnUser: [{ id: "a1", table_name: "users", operation: "CREATE",
      actor_user_id: "admin", target_id: "u1", created_at: now - 120 }],
    recentByOperator: [],
    linkRequests: [{ id: "r1", requested_x_id: "x1", link_type: "new",
      target_x_user_id: null, status: "pending", requested_at: now - 120 }],
  };
  const html = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, { data }));
  assert.match(html, /登録 2分前/);
  assert.match(html, /email認証 1時間前/);
  assert.match(html, /Video One/);
  assert.match(html, /2020\/01\/01/);
  const relativeCount = (html.match(/2分前/g) ?? []).length;
  assert.ok(relativeCount >= 3, "registration, application and audit should use relative timestamps");
  const unverified = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, {
    data: { ...data, user: { ...data.user, emailVerified: null } },
  }));
  assert.doesNotMatch(unverified, /class="fn-console-note">email認証/);
});


test("MIG-0731 U04: degraded admin-read never renders a policy write form or private list", () => {
  for (const view of ["permissions", "discord", "xid"]) {
    let saved = 0;
    const html = renderToStaticMarkup(React.createElement(MemoryRouter, {
      initialEntries: ["/admin/users?view=" + view],
    }, React.createElement(UserListContent, {
      data: { ...fixture, view, degraded: true,
        users: [{ ...fixture.users[0], name: "private-admin-name" }],
        permissionSettings: { default_editable_fields: "title", upcoming_editable_fields: "members" },
      },
      onSaved() { saved++; },
      onAccessRevoked() {},
    })));
    assert.match(html, /role="alert"/);
    assert.match(html, /読み取りに失敗したため/);
    assert.match(html, /再試行/);
    assert.doesNotMatch(html, /一般作品の編集権限/);
    assert.doesNotMatch(html, /<form\b/);
    assert.doesNotMatch(html, /<table\b/);
    assert.doesNotMatch(html, /private-admin-name/);
    assert.doesNotMatch(html, /name="default_editable_fields"/);
    assert.equal(saved, 0, "SSR must not trigger retry automatically");
  }
});

test("MIG-0731 U04: a healthy authorized permission read still renders the save form", () => {
  const html = renderToStaticMarkup(React.createElement(MemoryRouter, {
    initialEntries: ["/admin/users?view=permissions"],
  }, React.createElement(UserListContent, {
    data: { ...fixture, view: "permissions", degraded: false },
    onSaved() {},
    onAccessRevoked() {},
  })));
  assert.match(html, /一般作品の編集権限/);
  assert.match(html, /<form\b/);
  assert.match(html, /name="default_editable_fields"/);
  assert.doesNotMatch(html, /読み取りに失敗したため/);
  assert.ok(html.includes("作品所有者（作者・編集権限付き合作メンバー）"));
  assert.ok(html.includes("そのイベントの設定が優先されます"));
  assert.ok(html.includes("作品所有者ではない一般ユーザーへ編集権限が付与されることはありません"));
  assert.ok(html.includes("作品の creator_x_user_id に紐付くユーザー"));
  assert.ok(html.includes("明示的な権限モードで編集できます"));
  assert.ok(html.includes("公開済み作品のオーナーが通常モードで編集できる項目です"));
  assert.ok(html.includes("公開前・非公開作品のオーナーが通常モードで編集できる項目です"));
  assert.ok(html.includes("チェックを外した項目は、作品所有者の通常権限では編集できません"));
  assert.ok(html.includes("管理者または必要なイベント運営権限を持つメンバーのみ編集できます"));
  assert.match(html, /name="upcoming_editable_fields"/);
  assert.match(html, /aria-label="通常作品のオーナーが[^"]+を編集可"/);
  assert.match(html, /aria-label="公開前作品のオーナーが[^"]+を編集可"/);
});


test("MIG-0731 U02: linked-X cap is a lower bound, never an exact total or a truncation claim", async () => {
  for (const count of [0, 1, 99, 100, 101, 500]) {
    const all = Array.from({length:count}, (_,i) => ({
      ...detailFixture.xIds[0], id:"x-"+String(i).padStart(4,"0"),
    }));
    // Exact producer SQL orders by linked X ID and returns LIMIT 100.
    const xIds = all.slice(0,100);
    const data = {...detailFixture,xIds};
    let requests=0;
    const api=createAdminUsersApi(async(path,init)=>{
      requests++;
      assert.equal(path,"/api/admin-read/users/u1");
      assert.equal(init.method,"GET");
      return response(200,data);
    });
    const result=await api.getUserDetail("u1");
    assert.equal(result.status,"ok");
    assert.equal(requests,1);
    const html=renderToStaticMarkup(adminPageElement(AdminUserDetailContent,{data:result.data}));
    const length=xIds.length;
    const atLimit=length===100;
    const label=linkedXCountPresentation(length);
    assert.deepEqual(label,{summary:length+" 件"+(atLimit?"以上":""),heading:length+(atLimit?"以上":""),atLimit});
    assert.equal((html.match(/<section class="fn-card fn-console-card">/g) ?? []).length, 7);
    assert.equal((html.match(/<h2 class="fn-console-card-title">/g) ?? []).length, 7);
    assert.match(html, /<dl class="fn-console-kv-grid"><div><dt class="fn-muted fn-text-xs fn-bold">Discord \/ Auth 主体<\/dt><dd class="fn-console-kv-value"><span class="fn-console-kv-value--mono">[^<]*<\/span><p class="fn-muted fn-text-sm fn-console-kv-value">ログイン、BAN、TOS、通知、管理権限の主体。<\/p><\/dd><\/div>/);
    assert.match(html, /<div><dt class="fn-muted fn-text-xs fn-bold">Active X ID<\/dt><dd class="fn-console-kv-value"><span class="fn-console-kv-value--mono">[^<]*<\/span><p class="fn-muted fn-text-sm fn-console-kv-value">作品一覧、いいね、セーブ、ライブラリの現在の操作主体。<\/p><\/dd><\/div>/);
    assert.ok(html.includes('<div><dt class="fn-muted fn-text-xs fn-bold">紐づく X ID</dt><dd class="fn-console-kv-value"><span class="fn-console-kv-value--bold">'+label.summary+'</span><p class="fn-muted fn-text-sm fn-console-kv-value">作者、プロフィール、アイコン、公開表示の主体。</p></dd></div></dl>'));
    assert.ok(html.includes('<h2 class="fn-console-card-title">連携 X ID ('+label.heading+')</h2>'));
    assert.equal(html.includes("正確な総件数は未取得です。"),atLimit);
    assert.equal((html.match(/class="fn-console-xid-card/g)??[]).length,length);
    assert.equal(html.includes("未連携です。"),length===0);
    if(atLimit){
      assert.doesNotMatch(html,/<span class="fn-console-kv-value--bold">100 件<\/span>|<h2 class="fn-console-card-title">連携 X ID \(100\)<\/h2>|残りの|100件を超えています/);
    }
    assert.doesNotMatch(html,/<form\b/);
  }
  const duplicate=Array.from({length:100},()=>detailFixture.xIds[0]);
  const api=createAdminUsersApi(async()=>response(200,{...detailFixture,xIds:duplicate}));
  assert.deepEqual(await api.getUserDetail("u1"),{status:"unavailable"});
});


test("MIG-0731 U02: unsafe user resource tabs cannot navigate to a different subject", () => {
  const navFrom = html => html.split('aria-label="ユーザー管理メニュー"')[1].split("</nav>")[0];
  function assertAuditOnly(html, id) {
    const nav = navFrom(html);
    const links = [...nav.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)];
    assert.equal(links.length, 1);
    assert.ok(links[0][1].includes('href="/admin/audit?actor=' + encodeURIComponent(id) + '"'));
    assert.ok(links[0][2].includes("操作履歴"));
    assert.doesNotMatch(nav, /href="\/admin\/users\//);
    assert.doesNotMatch(nav, /ユーザー詳細|設定編集|aria-current="page"/);
  }
  for (const id of ["u%2F1", "u%2f1", "%2F", ".", "..", "u\u0000x"]) {
    assertAuditOnly(renderToStaticMarkup(adminPageElement(AdminUserTabs, {
      userId: id, active: "detail",
    })), id);
  }
  for (const id of ["", "\ud800", "\udc00"]) {
    assert.equal(renderToStaticMarkup(adminPageElement(AdminUserTabs, {
      userId: id, active: "edit",
    })), "");
  }
  // The detail/edit components must use the guarded tabs, not rebuild paths.
  const id = "u%2F1";
  assertAuditOnly(renderToStaticMarkup(adminPageElement(AdminUserDetailContent, {
    data: { ...detailFixture, user: { ...detailFixture.user, id } },
  })), id);
  assertAuditOnly(renderToStaticMarkup(adminPageElement(AdminUserEditContent, {
    data: { user: { id, name: "Tester", role: "user", is_banned: 0,
      can_create_events: 0, is_notification_enabled: 1 }, xUserIds: [], truncated: false },
    onSaved() {}, onAccessRevoked() {},
  })), id);
});

test("MIG-0731 U02: both user pages retain all CURRENT resource tabs and encoded audit actor", () => {
  const id = "u/a&b?x#%";
  const encoded = encodeURIComponent(id);
  const detail = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, {
    data: { ...detailFixture, user: { ...detailFixture.user, id } },
  }));
  const edit = renderToStaticMarkup(adminPageElement(AdminUserEditContent, {
    data: { user: { id, name: "Tester", role: "user", is_banned: 0,
      can_create_events: 0, is_notification_enabled: 1 }, xUserIds: [], truncated: false },
    onSaved() {}, onAccessRevoked() {},
  }));
  const expected = [
    [`/admin/users/${encoded}`, "ユーザー詳細"],
    [`/admin/users/${encoded}/edit`, "設定編集"],
    [`/admin/audit?actor=${encoded}`, "操作履歴"],
  ];
  for (const [html, activeIndex] of [[detail, 0], [edit, 1]]) {
    const nav = html.split('aria-label="ユーザー管理メニュー"')[1].split("</nav>")[0];
    const links = [...nav.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)];
    assert.equal(links.length, 3);
    for (const [index, [href, label]] of expected.entries()) {
      const [, attrs, body] = links[index];
      assert.ok(attrs.includes('href="' + href + '"'), href);
      assert.ok(body.includes(label), label);
      assert.equal(attrs.includes('aria-current="page"'), index === activeIndex);
      assert.ok(attrs.includes(index === activeIndex ? "fn-btn-primary" : "fn-btn-ghost"));
    }
    assert.equal((nav.match(/aria-current="page"/g) ?? []).length, 1);
    assert.equal(new URL(expected[2][0], "https://example.test").searchParams.get("actor"), id);
  }
});

test("MIG-0731 U02: editor uses CURRENT save notice only for successful write receipts", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/users/u1/edit" });
  const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "IS_REACT_ACT_ENVIRONMENT", "fetch"];
  const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const replies = [
    { status: 200, body: { ok: true, pendingPublicReflection: true }, success: true, pending: true },
    { status: 200, body: { ok: true, pendingPublicReflection: false }, success: true, pending: false },
    { status: 200, body: { ok: true }, success: true, pending: false },
    { status: 409, body: { ok: false, message: "<img src=x onerror=alert(1)>" }, error: "<img src=x onerror=alert(1)>" },
    { status: 200, body: { ok: true, pendingPublicReflection: true }, success: true, pending: true },
    { status: 409, body: { ok: false, message: "競合しました" }, error: "競合しました" },
    { status: 200, body: { ok: true, pendingPublicReflection: true }, success: true, pending: true },
    { status: 401, body: { ok: true }, destination: "/entry" },
    { status: 200, body: { ok: true, pendingPublicReflection: true }, success: true, pending: true },
    { status: 403, body: { ok: false, message: "denied" }, destination: "/dashboard" },
  ];
  // Exercise each independent editor action through its real JSON adapter.
  const actions = [
    { label: "moderator", path: "/api/admin/users/u1/role", body: { role: "moderator" }, message: /moderator/ },
    { label: "通知ON", path: "/api/admin/users/u1/notifications", body: { is_notification_enabled: 0 }, message: /通知設定を更新/ },
    { label: "開催権限OFF", path: "/api/admin/users/u1/can-create-events", body: { can_create_events: 1 }, message: /開催権限を更新/ },
    { label: "@x/1", path: "/api/admin/x-users/x%2F1/icon-refresh", body: {}, message: /@x\/1/ },
    { label: "BAN を解除", path: "/api/admin/users/u1/banned", body: { is_banned: 0 }, message: /BAN を解除/ },
  ];
  const requests = [], revocations = [];
  let saved = 0, index = 0, settle;
  const fakeFetch = async (path, init) => {
    requests.push({ path, init });
    const reply = replies[index];
    return new Promise(resolve => { settle = () => resolve(response(reply.status, reply.body)); });
  };
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "fetch" ? fakeFetch : dom.window[name],
  });
  const target = dom.window.document.getElementById("root");
  const root = createRoot(target);
  const canonicalNotice = "公開ページへの反映は、静的データの再生成が完了するまでしばらく時間がかかることがあります。";
  try {
    let mount = 0;
    const mountEditor = async () => React.act(async () => root.render(adminPageElement(AdminUserEditContent, {
      key: ++mount,
      data: { user: { id: "u1", name: "Tester", role: "user", is_banned: 1,
        can_create_events: 0, is_notification_enabled: 1 }, xUserIds: ["x/1"], truncated: false },
      onSaved() { saved++; }, onAccessRevoked(destination) {
        revocations.push(destination);
        // Simulate the host unmount after the component emits its denial callback.
        root.render(React.createElement("p", null, destination));
      },
    })));
    await mountEditor();
    assert.equal(target.querySelector('.fn-success[role="status"]'), null);
    for (const [i, reply] of replies.entries()) {
      index = i;
      const before = saved;
      const beforeRevocations = revocations.length;
      const action = actions[i % actions.length];
      const button = [...target.querySelectorAll("button")].find(node => node.textContent === action.label);
      assert.ok(button);
      await React.act(async () => { button.click(); button.click(); });
      assert.equal(requests.length, i + 1, "same-tick duplicate click must not write");
      assert.equal(requests[i].path, action.path);
      assert.deepEqual(JSON.parse(requests[i].init.body), action.body);
      assert.equal(button.disabled, true, "pending write keeps controls disabled");
      assert.equal(target.querySelector('.fn-success[role="status"]'), null, "clear previous success before the new response");
      assert.equal(target.querySelector('[role="alert"]'), null, "clear previous error before the new response");
      assert.equal(saved, before, "never refresh before a successful response");
      assert.equal(revocations.length, beforeRevocations);
      await React.act(async () => settle());
      const notice = target.querySelector('.fn-success[role="status"]');
      assert.equal(Boolean(notice), Boolean(reply.success));
      if (notice) {
        assert.match(notice.textContent, action.message);
        assert.equal(notice.textContent.split(canonicalNotice).length - 1, reply.pending ? 1 : 0);
        assert.equal(notice.querySelectorAll("svg").length, 1);
      }
      assert.equal(saved - before, reply.success ? 1 : 0);
      const alert = target.querySelector('[role="alert"]');
      if (reply.error) {
        assert.equal(alert?.textContent.trim(), reply.error);
        assert.equal(alert.style.fontSize, "12px");
        assert.equal(alert.querySelectorAll("svg").length, 1);
        assert.equal(alert.querySelector("svg").getAttribute("aria-hidden"), "true");
        assert.equal(alert.querySelector("img,script"), null, "server error must render only as text");
      } else assert.equal(alert, null);
      assert.deepEqual(revocations.slice(beforeRevocations), reply.destination ? [reply.destination] : []);
      if (reply.destination) {
        assert.equal(target.querySelector("button"), null);
        assert.equal(target.textContent, reply.destination);
        if (i + 1 < replies.length) await mountEditor();
      } else if (reply.status === 409) {
        assert.equal(button.disabled, true);
        const retry = [...target.querySelectorAll("button")].find(node => node.textContent === "再取得");
        assert.ok(retry);
        assert.equal(saved, before, "no automatic readback after a known conflict");
        await React.act(async () => button.click());
        assert.equal(requests.length, i + 1);
        await React.act(async () => retry.click());
        assert.equal(saved, before + 1, "explicit recovery uses only the read callback");
        assert.equal(button.disabled, false);
        assert.equal(target.querySelector('[role="alert"]'), null);
      } else assert.equal(button.disabled, false);
    }
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  }
});


test("MIG-0731 U02: detail/edit reads reject unsafe exact path IDs before transport", async () => {
  const requests = [];
  const api = createAdminUsersApi(async (path, init) => {
    requests.push({ path, init });
    return response(404, {});
  });
  const unsafe = [".", "..", "\u0000", "u\n1", "\u007f", "\ud800", "\udc00", "u\ud800"];
  const safe = ["u1", "u/1", "u 1", "u\\1", "日本語😀", "%2e", "%2e%2e", "u?x#&", " u "];
  for (const [method, suffix] of [["getUserDetail", ""], ["getUserEdit", "/edit"]]) {
    const before = requests.length;
    assert.deepEqual(await api[method](""), { status: "notFound" });
    for (const id of unsafe) {
      assert.deepEqual(await api[method](id), { status: "unavailable" });
    }
    assert.equal(requests.length, before, "unsafe IDs must not reach fetch");
    for (const id of safe) {
      const signal = new AbortController().signal;
      const count = requests.length;
      assert.deepEqual(await api[method](id, signal), { status: "notFound" });
      assert.equal(requests.length, count + 1);
      const { path, init } = requests[count];
      assert.equal(path, "/api/admin-read/users/" + encodeURIComponent(id) + suffix);
      assert.equal(new URL(path, "https://flamenode.invalid").pathname, path);
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      assert.equal(init.signal, signal);
    }
  }
});


test("MIG-0731 U02/U04: unaddressable legacy IDs remain visible without unsafe navigation", () => {
  const safe = "u/a &?#😀";
  const invalid = "\ud800";
  const x = { id: "x1", x_name: "Legacy linked X", icon_url: null, approval_status: "approved",
    primary_auth_user_id: ".", primary_auth_user_name: "Legacy owner",
    linked_auth_user_count: 1, active_holder_count: 0 };
  const audit = { id: "a1", created_at: 1700000000, table_name: "users",
    operation: "UPDATE", actor_user_id: "u1", target_id: invalid };
  const list = renderUserRows(React.createElement(React.Fragment, null,
    React.createElement(DiscordRows, { rows: [
      { ...fixture.users[0], id: "..", name: "Legacy user", active_x_user_id: invalid },
      { ...fixture.users[0], id: safe, name: "Valid user", active_x_user_id: safe },
    ] }),
    React.createElement(XIdRows, { rows: [
      x, { ...x, id: "x2", primary_auth_user_id: null },
      { ...x, id: "x3", primary_auth_user_id: safe },
    ] })));
  const detail = renderToStaticMarkup(adminPageElement(AdminUserDetailContent, {
    data: { ...detailFixture,
      xIds: [{ ...detailFixture.xIds[0], id: "..", x_name: "Legacy profile" },
        { ...detailFixture.xIds[0], id: safe }],
      recentVideos: [{ ...detailFixture.recentVideos[0], id: invalid, title: "Legacy video" },
        { ...detailFixture.recentVideos[0], id: safe, title: "Valid video" }],
      recentByOperator: [audit, { ...audit, id: "a2", target_id: safe }],
    },
  }));
  const dom = new JSDOM(list + detail);
  try {
    const doc = dom.window.document;
    const links = [...doc.querySelectorAll("a")];
    const hrefs = links.map(a => a.getAttribute("href"));
    const encoded = encodeURIComponent(safe);
    for (const href of ["/admin/users/" + encoded, "/user/" + encoded,
      "/admin/videos/" + encoded, "/admin/audit?actor=" + encoded,
      "/admin/audit?record=" + encoded, "/admin/x-link-requests",
      "/admin/audit?actor=.."]) assert.ok(hrefs.includes(href), href);
    for (const href of ["/admin/users/..", "/admin/users/.", "/user/..", "/admin/videos/undefined",
      "/admin/audit?record=undefined"]) assert.ok(!hrefs.includes(href), href);
    for (const name of ["Legacy user", "Legacy linked X", "Legacy owner", "Legacy profile", "Legacy video"]) {
      assert.ok(doc.body.textContent.includes(name), name);
    }
    const legacyVideo = links.find(a => a.textContent === "Legacy video");
    assert.ok(legacyVideo);
    assert.equal(legacyVideo.hasAttribute("href"), false);
    assert.equal(links.filter(a => !a.hasAttribute("href")).length, 6);
  } finally {
    dom.window.close();
  }
});


test("MIG-0731 U04: CURRENT permission groups and scope summaries retain all canonical controls", () => {
  const defaultKeys = ["title", "part", "members"];
  const upcomingKeys = ["chapters", "event_ids"];
  const expectedGroups = [
    ["提出者情報", ["display_name", "icon_url", "profile_text", "youtube_channel_url", "other_social_links"]],
    ["作品情報", ["title", "youtube_url", "part"]],
    ["楽曲・クレジット", ["music", "music_reference_url", "credit"]],
    ["紹介・振り返り", ["intro_comment", "used_software", "highlights", "production_story", "closing_comment"]],
    ["イベント回答", ["custom_answers", "stage_permission", "event_ids"]],
    ["合作", ["members", "is_collab", "chapters"]],
  ];
  const render = (settings) => renderToStaticMarkup(React.createElement(MemoryRouter, {
    initialEntries: ["/admin/users?view=permissions"],
  }, React.createElement(UserListContent, {
    data: { ...fixture, view: "permissions", degraded: false, permissionSettings: settings },
    onSaved() { assert.fail("SSR must not save"); },
    onAccessRevoked() { assert.fail("SSR must not revoke"); },
  })));
  const dom = new JSDOM(render({
    default_editable_fields: "video.basics,members",
    upcoming_editable_fields: '["chapters","event_ids"]',
  }));
  try {
    const doc = dom.window.document;
    const fieldsets = [...doc.querySelectorAll("form fieldset")];
    assert.equal(fieldsets.length, expectedGroups.length);
    for (const [i, [label, keys]] of expectedGroups.entries()) {
      const group = fieldsets[i];
      assert.ok(group.querySelector("legend").textContent.includes(label));
      assert.ok(group.querySelector("legend").textContent.includes(keys.length + "項目"));
      assert.equal(group.disabled, false);
      for (const scope of ["default_editable_fields", "upcoming_editable_fields"]) {
        const inputs = [...group.querySelectorAll('input[name="' + scope + '"]')];
        assert.deepEqual(inputs.map(input => input.value), keys);
        assert.equal(inputs.length, keys.length);
        for (const input of inputs) {
          assert.equal(input.checked, (scope === "default_editable_fields" ? defaultKeys : upcomingKeys).includes(input.value));
          assert.ok(input.getAttribute("aria-label").startsWith(scope === "default_editable_fields" ? "通常作品" : "公開前作品"));
        }
      }
    }
    assert.equal(doc.querySelectorAll('form input[type="checkbox"]').length, 44);
    const normal = doc.querySelector('[aria-label="通常作品の選択状況"]');
    const upcoming = doc.querySelector('[aria-label="公開前作品の選択状況"]');
    assert.ok(normal.textContent.includes("3 / 22"));
    assert.ok(upcoming.textContent.includes("2 / 22"));
    assert.deepEqual([...normal.querySelectorAll(".fn-badge")].map(x => x.textContent), ["タイトル", "部", "メンバー"]);
    assert.deepEqual([...upcoming.querySelectorAll(".fn-badge")].map(x => x.textContent), ["所属イベント", "チャプター"]);
    assert.deepEqual(permissionsPayload(fieldsSetFromCsv("video.basics,members"), fieldsSetFromCsv('["chapters","event_ids"]')), {
      default_editable_fields: defaultKeys, upcoming_editable_fields: ["event_ids", "chapters"],
    });
  } finally { dom.window.close(); }
  const empty = render({ default_editable_fields: null, upcoming_editable_fields: "" });
  assert.equal((empty.match(/0 \/ 22/g) ?? []).length, 2);
  assert.equal((empty.match(/オーナーも通常モードでは編集不可/g) ?? []).length, 2);
});


test("MIG-0731 U04: permission editor preserves selected scope payload and CURRENT save feedback", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "https://flamenode.invalid/admin/users?view=permissions",
  });
  const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "IS_REACT_ACT_ENVIRONMENT", "fetch"];
  const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const settings = { default_editable_fields: "title", upcoming_editable_fields: "chapters" };
  const replies = [
    { status: 200, body: { ok: true, message: "保存しました", settings: {
      default_editable_fields: "title,members", upcoming_editable_fields: "title,chapters",
    } }, success: "保存しました" },
    { status: 400, body: { ok: false, message: "<img src=x onerror=alert(1)>" }, error: "<img src=x onerror=alert(1)>" },
    { status: 409, body: { ok: false, message: "競合しました" }, error: "競合しました 最新状態を確認するため、ページを再読み込みしてください。" },
    { status: 401, body: { ok: true }, redirect: "/entry" },
    { status: 403, body: { ok: true }, redirect: "/dashboard" },
  ];
  const requests = [], revocations = [];
  let saved = 0, index = 0, settle;
  const fakeFetch = async (path, init) => {
    requests.push({ path, init });
    const reply = replies[index];
    return new Promise(resolve => { settle = () => resolve(response(reply.status, reply.body)); });
  };
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "fetch" ? fakeFetch : dom.window[name],
  });
  const target = dom.window.document.getElementById("root");
  const root = createRoot(target);
  let mount = 0;
  const mountPanel = async () => React.act(async () => root.render(React.createElement(GlobalEditableFieldsPanel, {
    key: ++mount, settings,
    onSaved() { saved++; },
    onAccessRevoked(destination) {
      revocations.push(destination);
      root.render(React.createElement("p", null, destination));
    },
  })));
  const input = (scope, key) => target.querySelector('input[name="' + scope + '"][value="' + key + '"]');
  const normalSummary = () => target.querySelector('[aria-label="通常作品の選択状況"]');
  const upcomingSummary = () => target.querySelector('[aria-label="公開前作品の選択状況"]');
  try {
    await mountPanel();
    assert.ok(normalSummary().textContent.includes("1 / 22"));
    assert.ok(upcomingSummary().textContent.includes("1 / 22"));
    await React.act(async () => {
      input("default_editable_fields", "members").click();
      input("upcoming_editable_fields", "title").click();
    });
    assert.ok(normalSummary().textContent.includes("2 / 22"));
    assert.ok(upcomingSummary().textContent.includes("2 / 22"));
    for (const [i, reply] of replies.entries()) {
      index = i;
      const beforeSaved = saved, beforeRevoked = revocations.length;
      const form = target.querySelector("form");
      const payload = Object.fromEntries(["default_editable_fields", "upcoming_editable_fields"].map(scope => [
        scope, [...form.querySelectorAll('input[name="' + scope + '"]:checked')].map(node => node.value).sort(),
      ]));
      if (i === 0) assert.deepEqual(payload, {
        default_editable_fields: ["members", "title"],
        upcoming_editable_fields: ["chapters", "title"],
      });
      await React.act(async () => {
        form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
        form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      });
      assert.equal(requests.length, i + 1, "one request per submit despite same-tick duplicate");
      const { path, init } = requests[i];
      assert.equal(path, "/api/admin/permissions/editable-fields");
      assert.equal(init.method, "PUT");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.equal(init.credentials, "same-origin");
      const actual = JSON.parse(init.body);
      for (const scope of Object.keys(payload)) assert.deepEqual([...actual[scope]].sort(), payload[scope]);
      if (i === 0) assert.deepEqual(actual, {
        default_editable_fields: ["title", "members"],
        upcoming_editable_fields: ["title", "chapters"],
      });
      assert.equal(form.querySelector('button[type="submit"]').disabled, true);
      assert.equal(form.querySelectorAll("fieldset:disabled").length, 6);
      assert.equal(target.querySelector(".fn-success[role=status]"), null);
      assert.equal(target.querySelector("[role=alert]"), null);
      assert.equal(saved, beforeSaved);
      await React.act(async () => settle());
      const notice = target.querySelector(".fn-success[role=status]");
      const alert = target.querySelector("[role=alert]");
      assert.equal(Boolean(notice), Boolean(reply.success));
      if (reply.success) {
        assert.equal(notice.textContent.trim(), reply.success);
        assert.equal(notice.querySelector('svg').getAttribute("aria-hidden"), "true");
        assert.ok(normalSummary().textContent.includes("2 / 22"));
        assert.ok(upcomingSummary().textContent.includes("2 / 22"));
        assert.equal(input("default_editable_fields", "members").checked, true);
        assert.equal(input("upcoming_editable_fields", "title").checked, true);
      }
      assert.equal(Boolean(alert), Boolean(reply.error));
      if (reply.error) {
        assert.equal(alert.textContent.trim(), reply.error);
        assert.equal(alert.querySelector("img,script"), null);
        assert.equal(alert.querySelector("svg").getAttribute("aria-hidden"), "true");
      }
      assert.equal(saved - beforeSaved, reply.success ? 1 : 0);
      assert.deepEqual(revocations.slice(beforeRevoked), reply.redirect ? [reply.redirect] : []);
      if (reply.redirect) {
        assert.equal(target.querySelector("form"), null);
        assert.equal(target.textContent, reply.redirect);
        if (i + 1 < replies.length) await mountPanel();
      } else if (reply.status === 409) {
        assert.equal(form.querySelector('button[type="submit"]').disabled, true);
        assert.equal(form.querySelectorAll("fieldset:disabled").length, 6);
        const count = requests.length;
        const after = Object.fromEntries(Object.keys(payload).map(scope => [
          scope, [...form.querySelectorAll('input[name="' + scope + '"]:checked')].map(node => node.value).sort(),
        ]));
        assert.deepEqual(after, payload, "a stale conflict retains the draft");
        await React.act(async () => {
          form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
          form.querySelector('button[type="submit"]').click();
        });
        assert.equal(requests.length, count, "no PUT using the old settings after CAS conflict");
        if (i + 1 < replies.length) await mountPanel();
      } else {
        assert.equal(form.querySelector('button[type="submit"]').disabled, false);
        assert.equal(form.querySelectorAll("fieldset:disabled").length, 0);
      }
    }
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  }
});


test("MIG-0731 U02: invalid legacy linked IDs are visible but cannot request icon refresh", () => {
  const invalid = [".", "..", "\u0000", "x\n1", "\u007f", "\ud800", " x ", "x ", "X1", "@x1", "@@x1", "Ä"];
  const valid = ["x1", "x/1", "%2e", "日本語😀", "x y"];
  const html = renderToStaticMarkup(adminPageElement(AdminUserEditContent, {
    data: { user: { id: "u1", name: "Tester", role: "user", is_banned: 0,
      can_create_events: 1, is_notification_enabled: 1 },
      xUserIds: [...invalid, ...valid], truncated: false },
    onSaved() { assert.fail("SSR must not save"); },
    onAccessRevoked() { assert.fail("SSR must not revoke"); },
  }));
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    const icons = [...doc.querySelectorAll("button")].filter(button => button.textContent.startsWith("@"));
    assert.deepEqual(icons.map(button => button.textContent), valid.map(id => "@" + id));
    assert.ok(icons.every(button => !button.disabled));
    assert.equal((doc.body.textContent.match(/操作できないID/g) ?? []).length, invalid.length);
    assert.ok(doc.body.textContent.includes("@..（操作できないID）"));
  } finally { dom.window.close(); }
});


test("MIG-0731 U02b: uncertain user mutation receipt is sticky and cannot be resubmitted", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/users/u1/edit" });
  const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "IS_REACT_ACT_ENVIRONMENT", "fetch"];
  const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  let calls = 0, saved = 0;
  const fakeFetch = async () => { calls++; return response(200, { ok: true, message: 123 }); };
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "fetch" ? fakeFetch : dom.window[name],
  });
  const target = dom.window.document.getElementById("root");
  const root = createRoot(target);
  try {
    await React.act(async () => root.render(adminPageElement(AdminUserEditContent, {
      data: { user: { id: "u1", name: "Tester", role: "user", is_banned: 0,
        can_create_events: 0, is_notification_enabled: 1 }, xUserIds: ["x1"], truncated: false },
      onSaved() { saved++; }, onAccessRevoked() { assert.fail("503 is not an auth denial"); },
    })));
    const button = [...target.querySelectorAll("button")].find(node => node.textContent === "moderator");
    assert.ok(button);
    await React.act(async () => button.click());
    assert.equal(calls, 1);
    assert.equal(saved, 0);
    assert.match(target.querySelector('[role="alert"]').textContent, /結果を確認できません/);
    assert.match(target.querySelector('[role="alert"]').textContent, /再送信せず/);
    assert.ok([...target.querySelectorAll("button")].filter(node => node.textContent !== "ユーザー詳細へ").every(node => node.disabled));
    assert.equal(target.querySelector('input[aria-label="BAN 理由"]').disabled, true);
    await React.act(async () => button.click());
    assert.equal(calls, 1, "uncertain mutation is not automatically retried");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  }
});

test("MIG-0731 U02: real editor route locks until fresh GET, preserves confirmed success and retries only GET", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/users/u1/edit" });
  const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "IS_REACT_ACT_ENVIRONMENT", "fetch"];
  const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const requests = [];
  const data = (id, canCreate = 0) => ({ user: { id, name: id, role: "user", is_banned: 0,
    can_create_events: canCreate, is_notification_enabled: 1 }, xUserIds: ["x1"], truncated: false });
  const fakeFetch = (path, init) => new Promise(resolve => requests.push({ path, init, resolve }));
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "fetch" ? fakeFetch : dom.window[name],
  });
  const target = dom.window.document.getElementById("root"), root = createRoot(target);
  const button = label => [...target.querySelectorAll("button")].find(node => node.textContent === label);
  const settle = (index, status, body) => React.act(async () => requests[index].resolve(response(status, body)));
  const press = label => React.act(async () => { const node = button(label); assert.ok(node, label); node.click(); node.click(); });
  try {
    await React.act(async () => root.render(React.createElement(MemoryRouter, { initialEntries: ["/admin/users/u1/edit"] },
      React.createElement(Routes, null, React.createElement(Route, { path: "/admin/users/:id/edit", element: React.createElement(AdminUserEdit) })))));
    assert.equal(requests.length, 1);
    await settle(0, 200, data("u1"));
    await press("開催権限OFF");
    assert.equal(requests.length, 2);
    assert.deepEqual(JSON.parse(requests[1].init.body), { can_create_events: 1 });
    await settle(1, 200, { ok: true });
    assert.equal(requests.length, 3);
    assert.ok(button("開催権限OFF").disabled);
    assert.match(target.querySelector('.fn-success[role="status"]').textContent, /開催権限を更新/);
    await press("開催権限OFF");
    assert.equal(requests.length, 3);
    await settle(2, 503, {});
    assert.match(target.querySelector('[role="alert"]').textContent, /最新状態を取得できません/);
    assert.ok(button("開催権限OFF").disabled);
    assert.ok(button("moderator").disabled);
    assert.ok(target.querySelector('input[aria-label="BAN 理由"]').disabled);
    assert.ok(target.querySelector('.fn-success[role="status"]'));
    await press("再取得");
    assert.equal(requests.length, 4);
    assert.ok(button("再取得").disabled);
    await settle(3, 501, {});
    assert.match(target.querySelector('[role="alert"]').textContent, /最新状態を取得できません/);
    assert.ok(button("開催権限OFF").disabled);
    await press("再取得");
    assert.equal(requests.length, 5);
    await settle(4, 200, data("u1", 1));
    assert.equal(target.querySelector('[role="alert"]'), null);
    assert.ok(button("開催権限ON"));
    assert.equal(button("開催権限ON").disabled, false);
    await press("開催権限ON");
    assert.equal(requests.length, 6);
    assert.deepEqual(JSON.parse(requests[5].init.body), { can_create_events: 0 });
    await settle(5, 200, { ok: true });
    await settle(6, 404, {});
    assert.equal(target.querySelector("button"), null);
    assert.doesNotMatch(target.textContent, /開催権限|BAN 理由/);
    assert.deepEqual(requests.map(c => c.init.method), ["GET","POST","GET","GET","GET","POST","GET"]);
    assert.deepEqual(requests.map(c => c.path), [
      "/api/admin-read/users/u1/edit","/api/admin/users/u1/can-create-events",
      "/api/admin-read/users/u1/edit","/api/admin-read/users/u1/edit",
      "/api/admin-read/users/u1/edit","/api/admin/users/u1/can-create-events",
      "/api/admin-read/users/u1/edit"]);
  } finally {
    await React.act(async () => root.unmount()); dom.window.close();
    for (const name of names) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]); else delete globalThis[name];
    }
  }
});

test("MIG-0731 U02: known atomic conflict blocks stale toggles until explicit authorized GET", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/users/u1/edit" });
  const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "IS_REACT_ACT_ENVIRONMENT", "fetch"];
  const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const requests = [];
  const data = (canCreate = 0) => ({ user: { id:"u1", name:"Tester", role:"user", is_banned:0,
    can_create_events:canCreate, is_notification_enabled:1 }, xUserIds:["x1"], truncated:false });
  const fakeFetch = (path, init) => new Promise(resolve => requests.push({ path, init, resolve }));
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "fetch" ? fakeFetch : dom.window[name],
  });
  const target = dom.window.document.getElementById("root"), root = createRoot(target);
  const button = label => [...target.querySelectorAll("button")].find(node => node.textContent === label);
  const settle = (index,status,body) => React.act(async()=>requests[index].resolve(response(status,body)));
  const press = label => React.act(async()=>{const node=button(label);assert.ok(node,label);node.click();node.click();});
  try {
    await React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:["/admin/users/u1/edit"]},
      React.createElement(Routes,null,React.createElement(Route,{path:"/admin/users/:id/edit",element:React.createElement(AdminUserEdit)})))));
    await settle(0,200,data());
    await press("開催権限OFF");
    assert.deepEqual(JSON.parse(requests[1].init.body),{can_create_events:1});
    await settle(1,409,{ok:false,message:"更新が競合しました。"});
    assert.equal(requests.length,2);
    assert.equal(target.querySelector('.fn-success[role="status"]'),null);
    assert.match(target.textContent,/更新が競合しました/);
    assert.match(target.textContent,/最新状態を再取得するまで変更操作を停止/);
    assert.ok(button("開催権限OFF").disabled && button("moderator").disabled);
    await press("開催権限OFF");
    assert.equal(requests.length,2);
    await press("再取得");
    await settle(2,503,{});
    assert.ok(button("開催権限OFF").disabled);
    await press("再取得");
    await settle(3,200,data(1));
    assert.equal(target.querySelector('[role="alert"]'),null);
    assert.equal(button("開催権限ON").disabled,false);
    await press("開催権限ON");
    assert.deepEqual(JSON.parse(requests[4].init.body),{can_create_events:0},"toggle must use refreshed state");
    await settle(4,400,{ok:false,message:"入力エラー"});
    assert.equal(button("開催権限ON").disabled,false,"ordinary validation error is not a conflict");
    assert.deepEqual(requests.map(c=>c.init.method),["GET","POST","GET","GET","POST"]);
    assert.deepEqual(requests.map(c=>c.path),[
      "/api/admin-read/users/u1/edit","/api/admin/users/u1/can-create-events",
      "/api/admin-read/users/u1/edit","/api/admin-read/users/u1/edit","/api/admin/users/u1/can-create-events"]);
  }finally{
    await React.act(async()=>root.unmount());dom.window.close();
    for(const name of names){if(previous[name])Object.defineProperty(globalThis,name,previous[name]);else delete globalThis[name];}
  }
});

test("MIG-0731 U02: retired A-B-A editor never refreshes or redirects the successor", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/users/u1/edit" });
  const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "IS_REACT_ACT_ENVIRONMENT", "fetch"];
  const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const requests = [], effects = [];
  const fakeFetch = (path, init) => new Promise(resolve => requests.push({ path, init, resolve }));
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "fetch" ? fakeFetch : dom.window[name],
  });
  const target = dom.window.document.getElementById("root"), root = createRoot(target);
  const show = (id, generation) => React.act(async () => root.render(adminPageElement(AdminUserEditContent, {
    data: { user: { id, name: id, role: "user", is_banned: 0, can_create_events: 0, is_notification_enabled: 1 },
      xUserIds: [], truncated: false },
    onSaved() { effects.push([generation, "saved"]); },
    onAccessRevoked(dest) { effects.push([generation, dest]); },
  })));
  try {
    for (const [status, body] of [[200, {ok:true}], [401, {}], [403, {}], [503, {}], [409, {ok:false,message:"old"}]]) {
      await show("u1", "old");
      const count = requests.length;
      await React.act(async () => [...target.querySelectorAll("button")].find(b => b.textContent === "moderator").click());
      assert.equal(requests.length, count + 1);
      await show("u2", "other");
      await show("u1", "new");
      await React.act(async () => requests[count].resolve(response(status, body)));
      assert.deepEqual(effects, []);
      assert.equal(requests.length, count + 1);
      assert.equal(target.querySelector('.fn-success[role="status"]'), null);
      assert.equal(target.querySelector('[role="alert"]'), null);
      assert.equal([...target.querySelectorAll("button")].find(b => b.textContent === "moderator").disabled, false);
    }
  } finally {
    await React.act(async () => root.unmount()); dom.window.close();
    for (const name of names) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]); else delete globalThis[name];
    }
  }
});

test("MIG-0731 U02: actual route retires an outstanding post-write GET across A-B-A", async () => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/users/u1/edit" });
  const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "IS_REACT_ACT_ENVIRONMENT", "fetch"];
  const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const requests = [];
  const fakeFetch = (path, init) => new Promise(resolve => requests.push({ path, init, resolve }));
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "fetch" ? fakeFetch : dom.window[name],
  });
  const target = dom.window.document.getElementById("root"), root = createRoot(target);
  let navigate;
  function EditorRoute() {
    navigate = useNavigate();
    return React.createElement(AdminUserEdit);
  }
  const data = (id, name) => ({ user: { id, name, role: "user", is_banned: 0,
    can_create_events: 0, is_notification_enabled: 1 }, xUserIds: [], truncated: false });
  const settle = (index, status, body) => React.act(async () => requests[index].resolve(response(status, body)));
  try {
    await React.act(async () => root.render(React.createElement(MemoryRouter, { initialEntries: ["/admin/users/u1/edit"] },
      React.createElement(Routes, null, React.createElement(Route, { path: "/admin/users/:id/edit", element: React.createElement(EditorRoute) })))));
    await settle(0, 200, data("u1", "OLD_PRIVATE"));
    await React.act(async () => [...target.querySelectorAll("button")].find(b => b.textContent === "moderator").click());
    await settle(1, 200, { ok: true });
    assert.equal(requests.length, 3);
    assert.equal(requests[2].init.signal.aborted, false);
    await React.act(async () => navigate("/admin/users/u2/edit"));
    assert.equal(requests[2].init.signal.aborted, true);
    assert.doesNotMatch(target.textContent, /OLD_PRIVATE/);
    await settle(3, 200, data("u2", "OTHER_USER"));
    assert.match(target.textContent, /OTHER_USER/);
    await React.act(async () => navigate("/admin/users/u1/edit"));
    assert.doesNotMatch(target.textContent, /OLD_PRIVATE|OTHER_USER/);
    await settle(4, 200, data("u1", "FRESH_USER"));
    await settle(2, 200, data("u1", "RETIRED_PRIVATE"));
    assert.match(target.textContent, /FRESH_USER/);
    assert.doesNotMatch(target.textContent, /RETIRED_PRIVATE|OLD_PRIVATE|OTHER_USER/);
    assert.equal(target.querySelector('.fn-success[role="status"]'), null);
    assert.equal(target.querySelector('[role="alert"]'), null);
    assert.deepEqual(requests.map(c => c.init.method), ["GET","POST","GET","GET","GET"]);
    assert.deepEqual(requests.map(c => c.path), ["/api/admin-read/users/u1/edit",
      "/api/admin/users/u1/role","/api/admin-read/users/u1/edit",
      "/api/admin-read/users/u2/edit","/api/admin-read/users/u1/edit"]);
  } finally {
    await React.act(async () => root.unmount()); dom.window.close();
    for (const name of names) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]); else delete globalThis[name];
    }
  }
});

test("MIG-0731 U04: incomplete or invalid permission success receipts remain locked until page reload", async () => {
  const receipts = [
    { ok: true, message: "保存しました" },
    { ok: true, settings: { default_editable_fields: "title", upcoming_editable_fields: "chapters" } },
    { ok: true, message: "保存しました", settings: { default_editable_fields: 7, upcoming_editable_fields: "chapters" } },
    // Shape-valid receipts with the wrong policy must follow the same sticky
    // unknown-commit path, not replace the unsaved checkbox selections.
    { ok: true, message: "保存しました", settings: { default_editable_fields: "title,members", upcoming_editable_fields: "chapters" } },
    { ok: true, message: "保存しました", settings: { default_editable_fields: "title", upcoming_editable_fields: "" } },
    { ok: true, message: "保存しました", settings: { default_editable_fields: "chapters", upcoming_editable_fields: "title" } },
  ];
  for (const receiptBody of receipts) {
    const dom = new JSDOM('<!doctype html><div id="root"></div>', {
      url: "https://flamenode.invalid/admin/users?view=permissions",
    });
    const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "IS_REACT_ACT_ENVIRONMENT", "fetch"];
    const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    let calls = 0, saved = 0;
    const fakeFetch = async () => { calls++; return response(200, receiptBody); };
    for (const name of names) Object.defineProperty(globalThis, name, {
      configurable: true, writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "fetch" ? fakeFetch : dom.window[name],
    });
    const target = dom.window.document.getElementById("root");
    const root = createRoot(target);
    try {
      await React.act(async () => root.render(React.createElement(GlobalEditableFieldsPanel, {
        settings: { default_editable_fields: "title", upcoming_editable_fields: "chapters" },
        onSaved() { saved++; },
        onAccessRevoked() { assert.fail("a malformed success receipt is not an auth denial"); },
      })));
      const form = target.querySelector("form");
      const submit = () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await React.act(async () => submit());
      assert.equal(calls, 1);
      assert.equal(saved, 0);
      assert.doesNotMatch(target.textContent, /保存しました|saved/);
      assert.match(target.querySelector('[role="alert"]').textContent, /結果を確認できません/);
      assert.equal(form.querySelector('button[type="submit"]').disabled, true);
      assert.equal(form.querySelectorAll("fieldset:disabled").length, 6);
      assert.deepEqual([...form.querySelectorAll('input[name="default_editable_fields"]:checked')].map(node => node.value), ["title"]);
      assert.deepEqual([...form.querySelectorAll('input[name="upcoming_editable_fields"]:checked')].map(node => node.value), ["chapters"]);
      await React.act(async () => submit());
      assert.equal(calls, 1, "an incomplete or mismatched success receipt must not be retried");
    } finally {
      await React.act(async () => root.unmount());
      dom.window.close();
      for (const name of names) {
        if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
        else delete globalThis[name];
      }
    }
  }
});
test("MIG-0731 U04: incomplete permission success DTOs are unverified and cannot be retried", async () => {
  const malformed = [
    { name: "missing settings", body: { ok: true, message: "保存しました" } },
    { name: "missing message", body: { ok: true, settings: {
      default_editable_fields: "title", upcoming_editable_fields: "chapters",
    } } },
  ];
  for (const sample of malformed) {
    const dom = new JSDOM('<!doctype html><div id="root"></div>', {
      url: "https://flamenode.invalid/admin/users?view=permissions",
    });
    const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "IS_REACT_ACT_ENVIRONMENT", "fetch"];
    const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    let calls = 0, saved = 0;
    const fakeFetch = async () => {
      calls++;
      return response(200, sample.body);
    };
    for (const name of names) Object.defineProperty(globalThis, name, {
      configurable: true, writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "fetch" ? fakeFetch : dom.window[name],
    });
    const target = dom.window.document.getElementById("root");
    const root = createRoot(target);
    try {
      await React.act(async () => root.render(React.createElement(GlobalEditableFieldsPanel, {
        settings: { default_editable_fields: "title", upcoming_editable_fields: "chapters" },
        onSaved() { saved++; },
        onAccessRevoked() { assert.fail("malformed success is not an authorization denial"); },
      })));
      const form = target.querySelector("form");
      const submit = () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await React.act(async () => submit());
      assert.equal(calls, 1, sample.name + ": one request");
      assert.equal(saved, 0, sample.name + ": no success callback");
      assert.equal(target.querySelector(".fn-success[role=status]"), null, sample.name + ": no success notice");
      assert.match(target.querySelector('[role="alert"]').textContent, /結果を確認できません/, sample.name + ": explicit unverified message");
      assert.equal(form.querySelector('button[type="submit"]').disabled, true, sample.name + ": save disabled");
      assert.equal(form.querySelectorAll("fieldset:disabled").length, 6, sample.name + ": every permission group disabled");
      await React.act(async () => submit());
      assert.equal(calls, 1, sample.name + ": no retry after unknown commit");
    } finally {
      await React.act(async () => root.unmount());
      dom.window.close();
      for (const name of names) {
        if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
        else delete globalThis[name];
      }
    }
  }
});

test("MIG-0731 U04: SA-049 success receipt must equal both submitted canonical settings", async () => {
  const input = { default_editable_fields: ["title", "members"], upcoming_editable_fields: ["chapters"] };
  const expected = { default_editable_fields: "title,members", upcoming_editable_fields: "chapters" };
  const ok = (settings, message = "saved") => ({ ok: true, message, settings });
  const empty = { default_editable_fields: [], upcoming_editable_fields: [] };
  const cases = [
    [input, ok(expected), "ok"],
    [input, ok(expected, "unchanged"), "ok"],
    [{ default_editable_fields: ["members", "title", "members"], upcoming_editable_fields: ["chapters"] }, ok(expected), "ok"],
    [empty, ok({ default_editable_fields: "", upcoming_editable_fields: "" }), "ok"],
    [input, ok({ ...expected, default_editable_fields: "title" }), "unverified"],
    [input, ok({ ...expected, default_editable_fields: "title,members,credit" }), "unverified"],
    [input, ok({ ...expected, upcoming_editable_fields: "title,chapters" }), "unverified"],
    [input, ok({ default_editable_fields: "chapters", upcoming_editable_fields: "title,members" }), "unverified"],
    [input, ok({ ...expected, default_editable_fields: "members,title" }), "unverified"],
    [input, ok({ ...expected, default_editable_fields: "title,members,members" }), "unverified"],
    [input, ok({ ...expected, upcoming_editable_fields: '["chapters"]' }), "unverified"],
    [input, ok({ ...expected, upcoming_editable_fields: "chapters,unknown-key" }), "unverified"],
    [input, ok({ ...expected, default_editable_fields: null }), "unverified"],
    [empty, ok({ default_editable_fields: null, upcoming_editable_fields: "" }), "unverified"],
    [empty, ok({ default_editable_fields: "", upcoming_editable_fields: null }), "unverified"],
    [input, { ok: true, message: "saved" }, "unverified"],
    [input, { ok: true, settings: expected }, "unverified"],
  ];
  for (const [payload, receipt, wanted] of cases) {
    const calls = [];
    const result = await createEditableFieldsMutations(async (path, init) => {
      calls.push([path, init]);
      return response(200, receipt);
    }).save(payload);
    assert.equal(result.status, wanted);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "/api/admin/permissions/editable-fields");
    assert.equal(calls[0][1].method, "PUT");
    assert.deepEqual(JSON.parse(calls[0][1].body), payload);
    if (wanted === "ok") assert.deepEqual(result.data, receipt);
    else assert.deepEqual(result, { status: "unverified" });
  }
  // A later mutation of the caller's arrays cannot choose a different expected receipt.
  for (const [receipt, wanted] of [[ok(expected), "ok"], [ok({ ...expected, upcoming_editable_fields: "title" }), "unverified"]]) {
    const payload = { default_editable_fields: ["title", "members"], upcoming_editable_fields: ["chapters"] };
    let calls = 0;
    const result = await createEditableFieldsMutations(async (_path, init) => {
      calls++;
      assert.deepEqual(JSON.parse(init.body), input);
      payload.upcoming_editable_fields.splice(0, 1, "title");
      return response(200, receipt);
    }).save(payload);
    assert.equal(result.status, wanted);
    assert.equal(calls, 1);
  }
  for (const [http, receipt, wanted] of [
    [400, { ok: false, message: "invalid" }, "ok"],
    [400, { ok: false }, "unverified"],
    [400, { ok: false, message: "invalid", settings: expected }, "unverified"],
    [404, { ok: false, message: 1 }, "unverified"],
    [413, { ok: false, message: "invalid", settings: null }, "unverified"],
    [409, { ok: false, message: "conflict" }, "conflict"],
    [409, { ok: false, message: "" }, "conflict"],
    [409, { ok: false }, "unverified"],
    [409, { ok: false, message: 1 }, "unverified"],
    [409, { ok: false, message: "conflict", settings: expected }, "unverified"],
    [401, { ok: true }, "anonymous"],
    [403, { ok: true }, "forbidden"],
    [503, { ok: false, message: "unavailable" }, "unverified"],
  ]) {
    let calls = 0;
    const result = await createEditableFieldsMutations(async () => { calls++; return response(http, receipt); }).save(input);
    assert.equal(result.status, wanted);
    assert.equal(calls, 1);
    if (wanted === "ok") assert.deepEqual(result.data, receipt);
    if (wanted === "conflict") assert.deepEqual(result, { status:"conflict", message:receipt.message || "更新が競合しました。" });
  }
});

test("MIG-0731 U04: Ops user detail links preserve exact router identity", () => {
  const cases = [
    ["u1", true], ["u/a &?#😀", true], ["u 1", true], ["u\\1", true],
    ["日本語", true], ["%2e", true], ["%2e%2e", true],
    ["u%2F1", false], ["u%2f1", false], ["%2F", false],
    ["", false], [".", false], ["..", false], ["u\u0000", false],
    ["u\n1", false], ["\ud800", false],
  ];
  for (const [id, valid] of cases) {
    const href = adminUserDetailRouteHref(id);
    assert.equal(href, valid ? "/admin/users/" + encodeURIComponent(id) : undefined);
    if (valid) assert.equal(matchRoutes([{ path: "/admin/users/:id" }], href)?.[0].params.id, id);
  }
  const discord = renderUserRows(React.createElement(DiscordRows, { rows: [
    { ...fixture.users[0], id: "u%2F1", name: "Ambiguous route" },
    { ...fixture.users[0], id: "u/1", name: "Literal slash" },
  ] }));
  const xid = renderUserRows(React.createElement(XIdRows, { rows: [{
    id: "x1", x_name: "Linked user", icon_url: null, approval_status: "approved",
    primary_auth_user_id: "u%2F1", primary_auth_user_name: "Ambiguous route",
    linked_auth_user_count: 1, active_holder_count: 0,
  }] }));
  const dom = new JSDOM(discord + xid);
  try {
    const links = [...dom.window.document.querySelectorAll("a")].filter(a => a.textContent === "詳細");
    assert.equal(links.length, 3);
    assert.deepEqual(links.map(a => [a.getAttribute("href"), a.getAttribute("aria-disabled")]), [
      [null, "true"], ["/admin/users/u%2F1", null], [null, "true"],
    ]);
    assert.match(dom.window.document.body.textContent, /Ambiguous route/);
  } finally { dom.window.close(); }
});

test("MIG-0731 U04: registered list/detail navigation stays in the Ops router", async () => {
  const oldWindow = globalThis.window, oldDocument = globalThis.document, oldActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/users" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const target = dom.window.document.getElementById("root");
  const id = "u/a &?#😀";
  const path = "/admin/users/" + encodeURIComponent(id);
  function List() {
    const location = useLocation();
    const view = new URLSearchParams(location.search).get("view") === "xid" ? "xid" : "discord";
    const data = { ...fixture, view, q: new URLSearchParams(location.search).get("q") ?? "",
      users: view === "discord" ? [{ ...fixture.users[0], id }] : [],
      xUsers: view === "xid" ? [{ id: "x1", x_name: "Linked X", icon_url: null, approval_status: "approved",
        primary_auth_user_id: id, primary_auth_user_name: "Tester", linked_auth_user_count: 1, active_holder_count: 0 }] : [] };
    return React.createElement(UserListContent, { data, onSaved() {}, onAccessRevoked() {} });
  }
  function Detail() {
    const params = useParams();
    return React.createElement(React.Fragment, null,
      React.createElement("output", { id: "decoded-id" }, params.id),
      React.createElement(AdminUserDetailContent, { data: { ...detailFixture, user: { ...detailFixture.user, id } } }));
  }
  function Probe() {
    const location = useLocation();
    return React.createElement("output", { id: "route" }, location.pathname + location.search);
  }
  const click = async label => {
    const link = [...target.querySelectorAll("a")].find(a => a.textContent.trim() === label);
    assert.ok(link, label);
    await React.act(async () => {
      link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
  };
  try {
    for (const view of ["discord", "xid"]) {
      const root = createRoot(target);
      try {
        await React.act(async () => root.render(React.createElement(MemoryRouter,
          { initialEntries: ["/admin/users?view=" + view + "&q=A%26B"] },
          React.createElement(Probe),
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/admin/users", element: React.createElement(List) }),
            React.createElement(Route, { path: "/admin/users/:id", element: React.createElement(Detail) })))));
        await click("解除");
        assert.equal(target.querySelector("#route").textContent, "/admin/users?view=" + view);
        assert.equal(target.querySelector('input[name="q"]').value, "");
        await click("詳細");
        assert.equal(target.querySelector("#route").textContent, path);
        assert.equal(target.querySelector("#decoded-id").textContent, id);
        await click("ユーザー管理へ");
        assert.equal(target.querySelector("#route").textContent, "/admin/users");
        assert.equal(dom.window.location.href, "https://flamenode.invalid/admin/users");
      } finally { await React.act(async () => root.unmount()); }
    }
  } finally {
    dom.window.close();
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldActEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT; else globalThis.IS_REACT_ACT_ENVIRONMENT = oldActEnv;
  }
});

test("MIG-0731 U04: global permission write fence survives query-tab retirement and unknown receipts", async () => {
  const controls = [
    ["retired-success", true, () => response(200,{ok:true,message:"RETIRED_SUCCESS",settings:{default_editable_fields:"title",upcoming_editable_fields:"chapters"}})],
    ["retired-denial", true, () => response(409,{ok:false,message:"RETIRED_DENIAL"})],
    ["retired-anonymous", true, () => response(401,{})],
    ["retired-forbidden", true, () => response(403,{})],
    ["retired-unverified", true, () => response(200,{ok:true,message:"RETIRED_UNKNOWN"})],
    ["active-unverified", false, () => response(200,{ok:true,message:"ACTIVE_UNKNOWN"})],
    ["active-conflict", false, () => response(409,{ok:false,message:"設定が競合しました"})],
  ];
  for(const [label,retire,receipt] of controls){
    const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:"https://flamenode.invalid/admin/users?view=permissions"});
    const names=["window","document","navigator","HTMLElement","Node","FormData","IS_REACT_ACT_ENVIRONMENT","fetch"];
    const previous=Object.fromEntries(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
    const calls=[];let settle,navigate;
    const permissionData={...fixture,view:"permissions",q:"",status:"",users:[],paging:{page:1,pageSize:50,total:0},
      permissionSettings:{default_editable_fields:"title",upcoming_editable_fields:"chapters"}};
    const listData={...fixture,q:""};
    const fakeFetch=async(path,init)=>{
      calls.push({path,init});
      if(init.method==="PUT")return new Promise(resolve=>{settle=()=>resolve(receipt())});
      return response(200,path.includes("view=permissions")?permissionData:listData);
    };
    for(const name of names)Object.defineProperty(globalThis,name,{configurable:true,writable:true,
      value:name==="IS_REACT_ACT_ENVIRONMENT"?true:name==="fetch"?fakeFetch:dom.window[name]});
    const target=dom.window.document.getElementById("root"),root=createRoot(target);
    const Harness=()=>{navigate=useNavigate();return React.createElement(AdminUsers);};
    const form=()=>target.querySelector("form");
    const submit=()=>form().dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
    const go=async(view)=>React.act(async()=>navigate("/admin/users?view="+view));
    const locked=()=>{assert.ok(form(),label);assert.equal(form().querySelector('button[type="submit"]').disabled,true,label);
      assert.equal(form().querySelectorAll("fieldset:disabled").length,6,label);};
    try{
      await React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:["/admin/users?view=permissions"]},React.createElement(Harness))));
      assert.ok(form(),label);
      await React.act(async()=>{submit();submit()});locked();
      assert.deepEqual(calls.map(c=>c.init.method),["GET","PUT"],label);
      if(retire){
        await go("discord");assert.match(target.textContent,/Tester/);
        await go("permissions");locked();
        assert.match(target.textContent,/保存処理が完了するまで/,label);
        await React.act(async()=>submit());
        assert.deepEqual(calls.map(c=>c.init.method),["GET","PUT","GET","GET"],label);
      }
      await React.act(async()=>settle());
      if(!retire){
        locked();assert.match(target.textContent,label==="active-conflict"?/設定が競合しました/:/保存結果を確認できません/);
        const count=calls.length;
        await React.act(async()=>{submit();submit()});
        assert.equal(calls.length,count,label);
        await go("discord");await go("permissions");
      }
      locked();
      assert.match(target.textContent,/ページを再読み込み/,label);
      assert.doesNotMatch(target.textContent,/RETIRED_SUCCESS|RETIRED_DENIAL|管理画面へのアクセスが終了しました/,label);
      assert.equal(target.querySelector(".fn-success[role=status]"),null,label);
      const count=calls.length;
      await React.act(async()=>{submit();submit()});
      assert.equal(calls.length,count,label);
      assert.deepEqual(calls.map(c=>c.init.method),["GET","PUT","GET","GET"],label);
      assert.deepEqual(JSON.parse(calls[1].init.body),{default_editable_fields:["title"],upcoming_editable_fields:["chapters"]});
    }finally{
      await React.act(async()=>root.unmount());dom.window.close();
      for(const name of names){if(previous[name])Object.defineProperty(globalThis,name,previous[name]);else delete globalThis[name];}
    }
  }
});


test("MIG-0731 U02: user and X-icon writes preserve exact persisted IDs under producer normalization", async()=>{
  for(const id of ["u/1","u 1","UPPER","@legacy","日本語😀","%2F","a?b#c","Ä","u.1"]){
    const seen=[];
    const writes=createAdminUserEditMutations(async(path,init)=>{
      seen.push({path,init});return response(200,{ok:true});
    });
    assert.equal(encodeAdminWriteId(id),encodeURIComponent(id));
    for(const [action,suffix] of [
      [()=>writes.setRole(id,"moderator"),"role"],
      [()=>writes.setBanned(id,1,"reason"),"banned"],
      [()=>writes.setBanned(id,0),"banned"],
      [()=>writes.setNotifications(id,0),"notifications"],
      [()=>writes.setCanCreateEvents(id,1),"can-create-events"],
    ]){
      assert.deepEqual(await action(),{status:"ok",data:{ok:true}});
      assert.equal(seen.at(-1).path,"/api/admin/users/"+encodeURIComponent(id)+"/"+suffix);
    }
    assert.equal(seen.length,5);
  }
  for(const [id,allowed] of [
    ["x1",true],["x/1",true],["x y",true],["日本語😀",true],["%2e",true],["ä",true],
    ["X1",false],["@x1",false],["@@x1",false],["Ä",false],["%2E",false],["X/1",false],
    [" x1",false],["x1 ",false],["@",false],["",false],[".",false],["..",false],
    ["\ud800",false],["x\n1",false],["x\u0000",false],
  ]){
    let calls=0;
    const writes=createAdminUserEditMutations(async(path,init)=>{
      calls++;assert.equal(path,"/api/admin/x-users/"+encodeURIComponent(id)+"/icon-refresh");
      assert.deepEqual(JSON.parse(init.body),{});return response(200,{ok:true});
    });
    assert.equal(encodeAdminXIconId(id),allowed?encodeURIComponent(id):null);
    assert.deepEqual(await writes.refreshXIcon(id),allowed?{status:"ok",data:{ok:true}}:{status:"unavailable"});
    assert.equal(calls,allowed?1:0);
  }
});

test("MIG-0731 U02: a legacy user ID that trims to another row remains visible but no write control is enabled",()=>{
  for(const id of [" u1","u1 ","\u3000u1"]){
    const html=renderToStaticMarkup(adminPageElement(AdminUserEditContent,{
      data:{user:{id,name:"Legacy user",role:"user",is_banned:0,can_create_events:1,is_notification_enabled:1},
        xUserIds:["x1"],truncated:false},
      onSaved(){assert.fail("SSR must not save")},onAccessRevoked(){assert.fail("SSR must not revoke")},
    }));
    const dom=new JSDOM(html);
    try{
      const doc=dom.window.document;
      assert.match(doc.body.textContent,/Legacy user/);
      assert.match(doc.body.textContent,/操作できないユーザーID/);
      const controls=[...doc.querySelectorAll("button,input")];
      assert.ok(controls.length>=7);
      assert.ok(controls.every(control=>control.disabled));
      assert.ok([...doc.querySelectorAll("a")].some(a=>a.getAttribute("href")==="/admin/users/"+encodeURIComponent(id)));
    }finally{dom.window.close()}
  }
});

test("MIG-0731 U04: confirmed policy save needs a fresh healthy read before another PUT", async () => {
  for(const mode of ["success","503","degraded","wrong-scope","retire"]){
    const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:"https://flamenode.invalid/admin/users?view=permissions"});
    const names=["window","document","navigator","HTMLElement","Node","FormData","IS_REACT_ACT_ENVIRONMENT","fetch"];
    const previous=Object.fromEntries(names.map(name=>[name,Object.getOwnPropertyDescriptor(globalThis,name)]));
    const calls=[];let navigate;
    const data={...fixture,view:"permissions",q:"",status:"",users:[],paging:{page:1,pageSize:50,total:0},
      permissionSettings:{default_editable_fields:"title",upcoming_editable_fields:"chapters"}};
    const fresh={...data,permissionSettings:{default_editable_fields:"members",upcoming_editable_fields:"title"}};
    const list={...fixture,q:""};
    const fakeFetch=(path,init)=>new Promise(resolve=>calls.push({path,init,resolve}));
    for(const name of names)Object.defineProperty(globalThis,name,{configurable:true,writable:true,
      value:name==="IS_REACT_ACT_ENVIRONMENT"?true:name==="fetch"?fakeFetch:dom.window[name]});
    const target=dom.window.document.getElementById("root"),root=createRoot(target);
    const Harness=()=>{navigate=useNavigate();return React.createElement(AdminUsers);};
    const form=()=>target.querySelector("form");
    const submit=()=>form().dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
    const settle=(i,status,body)=>React.act(async()=>calls[i].resolve(response(status,body)));
    const go=view=>React.act(async()=>navigate("/admin/users?view="+view));
    const healthy=()=>{
      assert.ok(form());
      assert.equal(form().querySelector('button[type="submit"]').disabled,false);
      assert.equal(form().querySelectorAll("fieldset:disabled").length,0);
      assert.equal(form().querySelector('input[name="default_editable_fields"][value="members"]').checked,true);
      assert.equal(form().querySelector('input[name="default_editable_fields"][value="title"]').checked,false);
      assert.equal(form().querySelector('input[name="upcoming_editable_fields"][value="title"]').checked,true);
    };
    try{
      await React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:["/admin/users?view=permissions"]},React.createElement(Harness))));
      await settle(0,200,data);
      assert.ok(form());
      await React.act(async()=>{submit();submit()});
      assert.deepEqual(calls.map(c=>c.init.method),["GET","PUT"]);
      await settle(1,200,{ok:true,message:"CONFIRMED_POLICY_SAVE",settings:data.permissionSettings});
      assert.equal(form(),null,"no old form during readback");
      assert.equal(calls.length,3);
      assert.ok(target.querySelector('[aria-busy="true"]'));
      if(mode==="retire"){
        await go("discord");
        assert.equal(calls[2].init.signal.aborted,true);
        await settle(3,200,list);
        await go("permissions");
        assert.equal(form(),null);
        await settle(2,200,data); // retired readback is not the new receipt
        assert.equal(form(),null);
        await settle(4,200,fresh);
        healthy();
        assert.doesNotMatch(target.textContent,/CONFIRMED_POLICY_SAVE/);
        assert.deepEqual(calls.map(c=>c.init.method),["GET","PUT","GET","GET","GET"]);
      }else{
        if(mode==="503")await settle(2,503,{});
        else if(mode==="degraded")await settle(2,200,{...data,degraded:true,permissionSettings:{default_editable_fields:null,upcoming_editable_fields:null}});
        else if(mode==="wrong-scope")await settle(2,200,list);
        else await settle(2,200,fresh);
        if(mode!=="success"){
          assert.equal(form(),null);
          assert.match(target.textContent,/保存は確認済み/);
          assert.doesNotMatch(target.textContent,/一般作品の編集権限/);
          const retry=[...target.querySelectorAll("button")].find(b=>b.textContent==="再試行");
          assert.ok(retry);
          await React.act(async()=>retry.click());
          assert.equal(form(),null);
          assert.ok(target.querySelector('[aria-busy="true"]'));
          await settle(3,200,fresh);
        }
        healthy();
        assert.match(target.querySelector(".fn-success[role=status]").textContent,/CONFIRMED_POLICY_SAVE/);
        assert.deepEqual(calls.map(c=>c.init.method),mode==="success"?["GET","PUT","GET"]:["GET","PUT","GET","GET"]);
      }
      await React.act(async()=>{submit();submit()});
      assert.equal(calls.filter(c=>c.init.method==="PUT").length,2);
      assert.deepEqual(JSON.parse(calls.at(-1).init.body),{default_editable_fields:["members"],upcoming_editable_fields:["title"]});
      assert.ok(calls.filter(c=>c.init.method==="GET").every(c=>c.init.cache==="no-store"&&c.init.redirect==="error"));
      await settle(calls.length-1,409,{ok:false,message:"conflict"});
    }finally{
      await React.act(async()=>root.unmount());dom.window.close();
      for(const name of names){if(previous[name])Object.defineProperty(globalThis,name,previous[name]);else delete globalThis[name];}
    }
  }
});

test("MIG-0731 U04: user and policy writes require coherent complete HTTP receipts", async () => {
  const canonical={ok:true,message:"CONFIRMED",settings:{default_editable_fields:"title",upcoming_editable_fields:"chapters"}};
  const payload=permissionsPayload(new Set(["title"]),new Set(["chapters"]));
  for(const status of [200,400,404,409,413]){
    for(const ok of [true,false,"true",1,undefined]){
      for(const range of [null,"","bytes 0-9/100"]){
        let calls=0,reads=0;
        const fetchFn=async(path,init)=>{
          calls++;
          assert.equal(init.redirect,"error");
          return {status,ok,type:"basic",redirected:false,headers:{get:name=>name==="content-type"?"application/json":range},
            json:async()=>{reads++;return status===200?canonical:{ok:false,message:"VALIDATION"}}};
        };
        const user=createAdminUserEditMutations(fetchFn);
        const policy=createEditableFieldsMutations(fetchFn);
        const coherent=ok===(status===200)&&range===null;
        for(const [kind,invoke] of [["user",()=>user.setRole("u1","moderator")],["policy",()=>policy.save(payload)]]){
          const result=await invoke();
          const conflict=coherent&&status===409;
          assert.equal(result.status,coherent?(conflict?"conflict":"ok"):"unverified");
          if(conflict)assert.deepEqual(result,{status:"conflict",message:"VALIDATION"});
          else if(coherent)assert.equal(result.data.ok,status===200);
          else assert.deepEqual(result,{status:"unverified"});
        }
        assert.equal(calls,2);
        assert.equal(reads,coherent?2:0);
      }
    }
  }
  for(const status of [401,403]){
    const calls=[];
    const user=createAdminUserEditMutations(async(path,init)=>{
      calls.push([path,init.method]);
      return {status,ok:true,type:"basic",headers:new Headers({"Content-Range":"bytes 0-9/100"}),
        json:async()=>assert.fail("direct authorization denial must not await a body")};
    });
    assert.deepEqual(await user.setRole("u1","moderator"),{status:status===401?"anonymous":"forbidden"});
    assert.deepEqual(calls,[["/api/admin/users/u1/role","POST"]]);
  }
});

test("MIG-0731: complete JSON media type is required before privileged read or write receipt admission", async () => {
  const edit = { user: { id: "u1", name: "Tester", role: "user", is_banned: 0,
    can_create_events: 1, is_notification_enabled: 1 }, xUserIds: ["x1"], truncated: false };
  for (const [invoke, payload] of [
    [api => api.getUsers({ view: "discord", q: "test" }), fixture],
    [api => api.getUserDetail("u1"), detailFixture],
    [api => api.getUserEdit("u1"), edit],
  ]) {
    for (const mime of [null, "", "text/plain", "text/html", "application/jsonp", "application/problem+json",
      "application/json", "Application/JSON; charset=UTF-8", "application/json ; charset=utf-8"]) {
      const valid = mime !== null && mime.split(";")[0].trim().toLowerCase() === "application/json";
      let reads = 0, calls = 0;
      const api = createAdminUsersApi(async (_path, init) => {
        calls++;
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "error");
        const headers = new Headers();
        if (mime !== null) headers.set("content-type", mime);
        return { status: 200, ok: true, type: "basic", headers,
          json: async () => { reads++; return payload; } };
      });
      assert.equal((await invoke(api)).status, valid ? "ok" : "unavailable");
      assert.equal(reads, valid ? 1 : 0);
      assert.equal(calls, 1);
    }
  }
  const canonical = { ok: true, message: "CONFIRMED", settings: {
    default_editable_fields: "title", upcoming_editable_fields: "chapters" } };
  const payload = permissionsPayload(new Set(["title"]), new Set(["chapters"]));
  for (const status of [200,400,401,403,404,409,413,503]) {
    for (const mime of [null, "", "text/plain", "text/html", "application/jsonp", "application/problem+json",
      "application/json", "Application/JSON; charset=UTF-8", "application/json ; charset=utf-8"]) {
      const valid = mime !== null && mime.split(";")[0].trim().toLowerCase() === "application/json";
      let reads = 0, calls = 0;
      const fetchFn = async (_path, init) => {
        calls++;
        assert.equal(init.redirect, "error");
        const headers = new Headers();
        if (mime !== null) headers.set("content-type", mime);
        return { status, ok: status === 200, type: "basic", headers,
          json: async () => { reads++; return status === 200 ? canonical : { ok: false, message: "VALIDATION" }; } };
      };
      const user = createAdminUserEditMutations(fetchFn);
      const policy = createEditableFieldsMutations(fetchFn);
      const admitted = valid && [200,400,404,409,413].includes(status);
      for (const [kind, invoke] of [["user", () => user.setRole("u1", "moderator")],
        ["policy", () => policy.save(payload)]]) {
        const got = await invoke();
        assert.equal(got.status, status === 401 ? "anonymous" : status === 403 ? "forbidden" :
          admitted ? status === 409 ? "conflict" : "ok" : "unverified");
        if (got.status === "conflict") assert.equal(got.message, "VALIDATION");
        if (got.status === "ok") assert.equal(got.data.ok, status === 200);
      }
      assert.equal(calls, 2);
      assert.equal(reads, admitted ? 2 : 0);
    }
  }
});

test("MIG-0731 U02/U04: a stalled final JSON receipt is unverified across user and policy operations, never replayed", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const policyPayload = permissionsPayload(new Set(["title"]), new Set(["chapters"]));
  const actions = [
    ["role", f => createAdminUserEditMutations(f).setRole("u1", "moderator"), "POST"],
    ["ban", f => createAdminUserEditMutations(f).setBanned("u1", 1, "reason"), "POST"],
    ["notification", f => createAdminUserEditMutations(f).setNotifications("u1", 0), "POST"],
    ["event", f => createAdminUserEditMutations(f).setCanCreateEvents("u1", 1), "POST"],
    ["icon", f => createAdminUserEditMutations(f).refreshXIcon("abc"), "POST"],
    ["policy", f => createEditableFieldsMutations(f).save(policyPayload), "PUT"],
  ];
  for (const [name, invoke, method] of actions) for (const status of [200,400,404,409,413])
    for (const late of ["resolve","reject"]) {
      let enter, release, fail, calls=0, reads=0, receiptSignal;
      const entered = new Promise(resolve => { enter=resolve; });
      const body = new Promise((resolve,reject) => { release=resolve; fail=reject; });
      const pending=invoke(async(_path,init)=>{
        calls++;
        assert.equal(init.method,method);
        assert.equal(init.redirect,"error");
        receiptSignal=init.signal;
        assert.ok(receiptSignal instanceof AbortSignal);
        receiptSignal.addEventListener("abort",()=>fail(new Error("receipt body aborted")),{once:true});
        return {status,ok:status===200,type:"basic",redirected:false,
          headers:new Headers({"content-type":"application/json"}),json:()=>{reads++;enter();return body;}};
      });
      await entered;
      t.mock.timers.tick(5_000);
      assert.equal(receiptSignal.aborted,true,"deadline cancels only the unread final response body");
      assert.deepEqual(await pending,{status:"unverified"},name+" "+status+" "+late);
      if(late==="resolve")release(status===200?{ok:true,message:"saved",settings:{
        default_editable_fields:"title",upcoming_editable_fields:"chapters"}}:{ok:false,message:"rejected"});
      else fail(new Error("late PRIVATE_PROVIDER"));
      await Promise.resolve();
      assert.deepEqual(await pending,{status:"unverified"});
      assert.equal(calls,1);
      assert.equal(reads,1);
    }
});

test("MIG-0731 U02/U04: timely final receipt retains success, CAS conflict and authoritative denial", async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  for(const status of [200,400,404,409,413,401,403,503]){
    let release,enter,calls=0,reads=0,receiptSignal;
    const entered=new Promise(resolve=>{enter=resolve;});
    const body=new Promise(resolve=>{release=resolve;});
    const pending=createAdminUserEditMutations(async(_path,init)=>{
      calls++;
      receiptSignal=init.signal;
      assert.ok(receiptSignal instanceof AbortSignal);
      return {status,ok:status===200,type:"basic",redirected:false,headers:new Headers({"content-type":"application/json"}),
        json:()=>{reads++;enter();return body;}};
    }).setRole("u1","moderator");
    if([401,403,503].includes(status)){
      assert.equal((await pending).status,status===401?"anonymous":status===403?"forbidden":"unverified");
      assert.equal(reads,0);
      assert.equal(receiptSignal.aborted,false);
    }else{
      await entered;
      t.mock.timers.tick(4_999);
      release(status===200?{ok:true}:{ok:false,message:"rejected"});
      const expected=status===409?{status:"conflict",message:"rejected"}:
        {status:"ok",data:status===200?{ok:true}:{ok:false,message:"rejected"}};
      assert.deepEqual(await pending,expected);
      t.mock.timers.tick(1);
      assert.equal(reads,1);
      assert.equal(receiptSignal.aborted,false,"timely receipt must not abort the response");
    }
    assert.equal(calls,1);
  }
});


test("MIG-0731 U02: every privileged read status must agree with the native HTTP ok flag", async () => {
  const operations = [
    api => api.getUsers({ view: "discord", q: "test" }),
    api => api.getUserDetail("u1"),
    api => api.getUserEdit("u1"),
  ];
  const invalid = [
    { status: 200, ok: false },
    { status: 401, ok: true },
    { status: 403, ok: true },
    { status: 404, ok: true },
    { status: 501, ok: true },
    { status: 503, ok: true },
    { status: 0, ok: false },
    { status: 600, ok: false },
    { status: 200.5, ok: false },
  ];
  for (const invoke of operations) {
    for (const scenario of invalid) {
      let calls = 0, bodyReads = 0;
      const api = createAdminUsersApi(async () => {
        calls++;
        return {
          ...scenario, redirected: false, type: "basic",
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => { bodyReads++; return fixture; },
        };
      });
      assert.deepEqual(await invoke(api), { status: "unavailable" }, JSON.stringify(scenario));
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0, "contradictory status metadata is rejected before body parsing");
    }
  }
});


test("MIG-0731 U02/U04: unread denied and invalid admin-write response bodies are cancelled", async () => {
  const cases = [
    { status: 401, headers: { "content-type": "application/json" }, expected: "anonymous" },
    { status: 403, headers: { "content-type": "application/json" }, expected: "forbidden" },
    { status: 202, headers: { "content-type": "application/json" }, expected: "unverified" },
    { status: 302, headers: { "content-type": "application/json", location: "/other" }, expected: "unverified" },
    { status: 503, headers: { "content-type": "application/json" }, expected: "unverified" },
    { status: 200, headers: { "content-type": "application/json", "content-range": "bytes 0-9/10" }, expected: "unverified" },
    { status: 200, headers: { "content-type": "text/plain" }, expected: "unverified" },
    { status: 200, headers: {}, expected: "unverified" },
    { status: 200, ok: false, headers: { "content-type": "application/json" }, expected: "unverified" },
    { status: 400, headers: { "content-type": "application/json", "content-range": "" }, expected: "unverified" },
    { status: 409, headers: { "content-type": "text/plain" }, expected: "unverified" },
    { status: 413, ok: true, headers: { "content-type": "application/json" }, expected: "unverified" },
  ];
  for (const scenario of cases) {
    let cancelCalls = 0;
    let cancelledResolve;
    const cancelled = new Promise(resolve => { cancelledResolve = resolve; });
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify({ ok: false, message: "denied" })));
      },
      cancel() {
        cancelCalls++;
        cancelledResolve();
      },
    });
    const response = new Response(body, { status: scenario.status, headers: scenario.headers });
    if (scenario.ok !== undefined) Object.defineProperty(response, "ok", { value: scenario.ok });
    let requests = 0, bodyReads = 0;
    const originalJson = response.json.bind(response);
    response.json = () => { bodyReads++; return originalJson(); };
    const result = await createAdminUserEditMutations(async () => { requests++; return response; })
      .setRole("u1", "moderator");
    assert.deepEqual(result, { status: scenario.expected }, "status=" + scenario.status);
    assert.equal(requests, 1, "never replay the write");
    assert.equal(bodyReads, 0, "rejected receipt must not decode the original body");
    await Promise.race([cancelled, new Promise(resolve => setTimeout(resolve, 25))]);
    assert.equal(cancelCalls, 1, "unread body must be cancelled exactly once; status=" + scenario.status);
  }
});

test("MIG-0731 U02/U04: stalled or late response headers expire to unverified without replay or body read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const policyPayload = { default_editable_fields: "title", upcoming_editable_fields: "chapters" };
  const actions = [
    ["role", f => createAdminUserEditMutations(f).setRole("u1", "moderator")],
    ["policy", f => createEditableFieldsMutations(f).save(policyPayload)],
  ];
  for (const [name, invoke] of actions) {
    // Case 1: headers never arrive -> deadline aborts and classifies as unverified without replay.
    let calls = 0, signal;
    const pendingNever = invoke(async (_path, init) => {
      calls++;
      signal = init.signal;
      return new Promise(() => {});
    });
    t.mock.timers.tick(5_000);
    assert.equal(signal.aborted, true, name + " header deadline must abort fetch");
    assert.deepEqual(await pendingNever, { status: "unverified" }, name + " stalled headers -> unverified");
    assert.equal(calls, 1, name + " must never replay POST/PUT");

    // Case 2: headers resolve AFTER deadline expires -> body is cancelled/unread, result stays unverified.
    let lateCalls = 0, lateReads = 0, lateCancels = 0, releaseHeaders, lateSignal;
    const headerPromise = new Promise(resolve => { releaseHeaders = resolve; });
    const pendingLate = invoke(async (_path, init) => {
      lateCalls++;
      lateSignal = init.signal;
      return headerPromise;
    });
    t.mock.timers.tick(5_000);
    assert.equal(lateSignal.aborted, true);
    assert.deepEqual(await pendingLate, { status: "unverified" }, name + " expired before late headers");
    releaseHeaders({
      status: 200, ok: true, type: "basic", redirected: false,
      headers: new Headers({ "content-type": "application/json" }),
      body: { cancel() { lateCancels++; return Promise.resolve(); } },
      json() { lateReads++; return Promise.resolve({ ok: true }); },
    });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(lateCalls, 1);
    assert.equal(lateReads, 0, name + " late response body must never be read");
    assert.equal(lateCancels, 1, name + " late response body must be cancelled");
  }
});

test("MIG-0731 U01/U02: unregistered admin tabs use document navigation instead of Ops UnmigratedView", async () => {
  const saved = {
    window: globalThis.window, document: globalThis.document, act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/users" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  let spaIntercepted = null;
  const onClick = (event) => {
    spaIntercepted = event.defaultPrevented;
    event.preventDefault();
  };
  dom.window.addEventListener("click", onClick);
  try {
    await React.act(async () => root.render(
      React.createElement(MemoryRouter, { initialEntries: ["/admin/users"] },
        React.createElement(Routes, null,
          React.createElement(Route, {
            path: "/admin/users",
            element: React.createElement("div", null,
              React.createElement(AdminUserManagementTabs, { view: "discord" }),
              React.createElement(AdminUserTabs, { userId: "u_alice", active: "detail" }),
            ),
          }),
          React.createElement(Route, {
            path: "/admin/*",
            element: React.createElement("section", { "aria-label": "運営コンソール" }, "移行準備中"),
          }),
        )),
    ));
    for (const [label, expectedHref] of [
      ["X ID連携申請", "/admin/x-link-requests"],
      ["X ID統合申請", "/admin/x-id-merges"],
      ["操作履歴", "/admin/audit?actor=u_alice"],
    ]) {
      const link = [...dom.window.document.querySelectorAll("a")]
        .find(a => a.textContent.trim() === label);
      assert.ok(link, "tab link must exist: " + label);
      assert.equal(link.getAttribute("href"), expectedHref);
      spaIntercepted = null;
      await React.act(async () => {
        link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
      });
      assert.equal(spaIntercepted, false, label + " must perform document navigation to CURRENT");
      assert.doesNotMatch(dom.window.document.body.textContent, /移行準備中/, label + " must not land on UnmigratedView");
    }
  } finally {
    dom.window.removeEventListener("click", onClick);
    await React.act(async () => root.unmount());
    dom.window.close();
    if (saved.window === undefined) delete globalThis.window; else globalThis.window = saved.window;
    if (saved.document === undefined) delete globalThis.document; else globalThis.document = saved.document;
    if (saved.act === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT; else globalThis.IS_REACT_ACT_ENVIRONMENT = saved.act;
  }
});
