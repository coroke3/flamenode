import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import {
  notificationCenterPath, readManageNotifications,
} from "../.test-dist/apps/ops/src/api/manageNotifications.js";
import {
  ManageNotifications, ManageNotificationsBody, manageNotificationsRedirect, notificationTypePresentation, previewPayload,
} from "../.test-dist/apps/ops/src/routes/manage/ManageNotifications.js";
import { OpsRoutes } from "../.test-dist/apps/ops/src/routes/router.js";

const fixture = {
  isAdmin: false, activeXUserId: null, manageStaffXUserIds: [],
  eventFilter: "a/b", notifFilter: "all", statusFilter: "",
  managedEvents: [{ id: "a/b", title: "テストイベント" }],
  eventTitles: { "a/b": "テストイベント" },
  schemaMissing: false, failedCount: 0, notifications: [],
};
const response = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});
const render = (data) => renderToStaticMarkup(
  React.createElement(MemoryRouter, null,
    React.createElement(ManageNotificationsBody, {
      data, change: () => {},
    }),
  ),
);

test("MIG-0725 U02: preserve CURRENT GET filter names and encode special IDs", () => {
  assert.equal(
    notificationCenterPath(new URLSearchParams("event=a%2Fb&notif=x_id&status=failed&unused=ignored")),
    "/api/manage/notifications?event=a%2Fb&notif=x_id&status=failed",
  );
  assert.equal(notificationCenterPath(new URLSearchParams("notif=&status=")),
    "/api/manage/notifications?notif=&status=");
  assert.equal(notificationCenterPath(new URLSearchParams()), "/api/manage/notifications");
});

test("MIG-0725 U02: repeated keys are absent like CURRENT and filters reflect the validated receipt", async () => {
  const cases = [
    ["event=a%2Fb&event=other&notif=video&status=failed",
      "/api/manage/notifications?notif=video&status=failed",
      { eventFilter: "", notifFilter: "video", statusFilter: "failed" }],
    ["event=a%2Fb&notif=video&notif=video&status=sent",
      "/api/manage/notifications?event=a%2Fb&status=sent",
      { eventFilter: "a/b", notifFilter: "all", statusFilter: "sent" }],
    ["event=a%2Fb&notif=x_id&status=sent&status=failed",
      "/api/manage/notifications?event=a%2Fb&notif=x_id",
      { eventFilter: "a/b", notifFilter: "x_id", statusFilter: "" }],
    ["event=&event=a%2Fb&notif=&notif=video&status=&status=sent",
      "/api/manage/notifications",
      { eventFilter: "", notifFilter: "all", statusFilter: "" }],
    ["event=%20a%2Fb%20&notif=slot&status=%20failed%20",
      "/api/manage/notifications?event=+a%2Fb+&notif=slot&status=+failed+",
      { eventFilter: "a/b", notifFilter: "slot", statusFilter: "failed" }],
  ];
  for (const [query, path, normalized] of cases) {
    const search = new URLSearchParams(query);
    assert.equal(notificationCenterPath(search), path);
    const data = { ...fixture, ...normalized };
    let calls = 0;
    const result = await readManageNotifications(async (url, init) => {
      calls++;
      assert.equal(url, path);
      assert.equal(init.method, "GET");
      return response(200, data);
    }, search);
    assert.equal(result.status, "ok");
    assert.equal(calls, 1);
    for (const [name, field] of [["event", "eventFilter"], ["notif", "notifFilter"], ["status", "statusFilter"]]) {
      const wrong = await readManageNotifications(async () => response(200, {
        ...data, [field]: "foreign",
      }), search);
      assert.deepEqual(wrong, { status: "unavailable" }, name);
      const html = render(data);
      const select = html.match(new RegExp('<select[^>]*name="' + name + '"[^>]*>([\\s\\S]*?)</select>'))?.[1];
      assert.ok(select !== undefined, name);
      assert.ok(select.includes('value="' + normalized[field] + '" selected=""'), name + ": " + select);
    }
  }
});

test("MIG-0725 U02: GET is no-store/same-origin and validates entire contract", async () => {
  let request;
  const control = new AbortController();
  const result = await readManageNotifications(async (path, init) => {
    request = { path, init };
    return response(200, fixture);
  }, new URLSearchParams("event=a%2Fb"), control.signal);
  assert.equal(result.status, "ok");
  assert.equal(result.data.managedEvents[0].id, "a/b");
  assert.equal(request.path, "/api/manage/notifications?event=a%2Fb");
  assert.equal(request.init.method, "GET");
  assert.equal(request.init.redirect, "error");
  assert.equal(request.init.cache, "no-store");
  assert.equal(request.init.credentials, "same-origin");
  assert.equal(request.init.signal, control.signal);
});

test("MIG-0725 U02: request scope is captured before transport and cannot drift with mutable filters", async () => {
  const first = { ...fixture, notifFilter: "video", statusFilter: "failed" };
  const foreign = { ...fixture, eventFilter: "other-event", notifFilter: "slot", statusFilter: "sent" };
  for (const [receipt, expected] of [[first, "ok"], [foreign, "unavailable"]]) {
    const search = new URLSearchParams("event=a%2Fb&notif=video&status=failed");
    let finish, calls = 0;
    const pending = readManageNotifications(async (path, init) => {
      calls++;
      assert.equal(path, "/api/manage/notifications?event=a%2Fb&notif=video&status=failed");
      assert.equal(init.method, "GET");
      return new Promise(resolve => { finish = resolve; });
    }, search);
    // A router or another caller may reuse and mutate the same URLSearchParams
    // while the private read is in flight; its actual URL is already fixed.
    search.set("event", "other-event");
    search.set("notif", "slot");
    search.set("status", "sent");
    finish(response(200, receipt));
    const result = await pending;
    assert.equal(result.status, expected);
    assert.equal(calls, 1);
    if (expected === "ok") assert.equal(result.data.eventFilter, "a/b");
    else assert.equal("data" in result, false);
  }
});

test("MIG-0725 U02: pre-aborted notification read makes no request", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const result = await readManageNotifications(async () => {
    calls++;
    return response(200, fixture);
  }, new URLSearchParams("event=a%2Fb"), controller.signal);
  assert.deepEqual(result, { status: "unavailable" });
  assert.equal(calls, 0);
});

test("MIG-0725 U02: private notification GET refuses redirects before status or body mapping", async () => {
  const search = new URLSearchParams("event=a%2Fb&notif=all&status=&unused=ignored");
  const signal = new AbortController().signal;
  for (const [status, redirected] of [
    [200, true], [401, true], [403, true], [404, true], [501, true],
    [301, false], [302, false], [303, false], [307, false], [308, false],
  ]) {
    let calls = 0, bodyReads = 0;
    const result = await readManageNotifications(async (path, init) => {
      calls++;
      assert.equal(path, "/api/manage/notifications?event=a%2Fb&notif=all&status=");
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      assert.equal(init.signal, signal);
      return { status, redirected, json: async () => { bodyReads++; return fixture; } };
    }, search, signal);
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal(calls, 1);
    assert.equal(bodyReads, 0);
  }
  assert.deepEqual(await readManageNotifications(async (_path, init) => {
    assert.equal(init.redirect, "error");
    throw new Error("redirect refused");
  }, search, signal), { status: "unavailable" });
  assert.equal((await readManageNotifications(async () => response(200, fixture), search, signal)).status, "ok");
  assert.deepEqual(await readManageNotifications(async () => response(200, {
    ...fixture, eventFilter: "other-event",
  }), search, signal), { status: "unavailable" });
  assert.deepEqual(await readManageNotifications(async () => response(403, {
    reason: "manage_access_required", redirect: "/dashboard",
  }), search, signal), { status: "forbidden", reason: "manage_access_required", redirect: "/dashboard" });
  for (const [status, expected] of [[401, "anonymous"], [404, "notFound"], [501, "unsupported"]]) {
    assert.deepEqual(await readManageNotifications(async () => response(status, {}), search, signal), { status: expected });
  }
});

test("MIG-0725 U02: private notification GET rejects Content-Range-marked HTTP 200 before parsing", async () => {
  const search = new URLSearchParams("event=a%2Fb&notif=all&status=");
  let bodyReads = 0;
  const partial = { status: 200, redirected: false,
    headers: new Headers({ "content-range": "bytes 0-10/100" }),
    json: async () => { bodyReads++; return fixture; } };
  assert.deepEqual(await readManageNotifications(async () => partial, search), { status: "unavailable" });
  assert.equal(bodyReads, 0);
  const denied = await readManageNotifications(async () => ({
    status: 403, redirected: false,
    headers: new Headers({ "content-range": "bytes 0-10/100" }),
    json: async () => ({ reason: "manage_access_required", redirect: "/dashboard" }),
  }), search);
  assert.deepEqual(denied, { status: "forbidden", reason: "manage_access_required", redirect: "/dashboard" });
});

test("MIG-0725 U02 T03: inaccessible event 404 remains 404 and no data leaks", async () => {
  for (const [http, expected] of [
    [401, "anonymous"], [403, "forbidden"], [404, "notFound"],
    [500, "unavailable"], [501, "unsupported"],
  ]) {
    const value = await readManageNotifications(async () => response(http, {}),
      new URLSearchParams("event=other-user-event"));
    assert.equal(value.status, expected);
    assert.equal("data" in value, false);
  }
  const invalid = await readManageNotifications(async () => response(200, {
    ...fixture, notifications: [{ id: "partial-protected-row" }],
  }), new URLSearchParams());
  assert.deepEqual(invalid, { status: "unavailable" });
});

test("MIG-0725 U02: reject wrong notification scope and inconsistent bounded receipts", async () => {
  const row = {
    id: "n1", type: "video_submitted", status: "dead_letter", payload_json: "{}",
    attempt_count: 2, last_error: null, dedupe_key: null, recipient_user_id: null,
    event_id: "a/b", created_at: 1700000000, recipient: null,
  };
  const base = { ...fixture, notifFilter: "video", statusFilter: "failed", failedCount: 1, notifications: [row] };
  const query = "event=%20a%2Fb%20&notif=video&status=%20failed%20";
  const read = (data, q = query) => readManageNotifications(async () => response(200, data), new URLSearchParams(q));
  const unavailable = { status: "unavailable" };
  const rows = n => Array.from({ length: n }, (_, i) => ({ ...row, id: "n-" + i }));
  assert.equal((await read(base)).status, "ok");
  assert.equal((await read({ ...base, notifications: rows(50), failedCount: 50 })).status, "ok");
  assert.equal((await read({ ...base, notifications: [], failedCount: 0, schemaMissing: true })).status, "ok");
  for (const patch of [
    { eventFilter: "other" }, { notifFilter: "all" }, { statusFilter: "sent" },
    { notifications: [{ ...row, event_id: "other" }] },
    { notifications: [{ ...row, event_id: "A/B" }] },
    { notifications: [{ ...row, event_id: null }] },
    { notifications: [{ ...row, id: "" }] },
    { notifications: [row, row], failedCount: 2 },
    { notifications: rows(51), failedCount: 51 },
    { schemaMissing: true }, { failedCount: 0 }, { failedCount: -1 }, { failedCount: 1.5 },
    { notifications: [{ ...row, status: "sent" }], failedCount: 0 },
  ]) assert.deepEqual(await read({ ...base, ...patch }), unavailable);
  for (const status of ["pending", "processing", "sent", "cancelled"]) {
    const data = { ...base, statusFilter: status, failedCount: 0, notifications: [{ ...row, status }] };
    const q = "event=a%2Fb&notif=video&status=" + status;
    assert.equal((await read(data, q)).status, "ok");
    assert.deepEqual(await read({ ...data, notifications: [row], failedCount: 1 }, q), unavailable);
  }
  // Hono preserves unknown trimmed status values, and defaults unknown notif
  // values to all. Do not narrow legacy statuses or infer scope from sidebar.
  const unfiltered = { ...base, eventFilter: "", notifFilter: "all", statusFilter: "legacy",
    notifications: [{ ...row, event_id: "outside-sidebar", status: null }], failedCount: 0 };
  assert.equal((await read(unfiltered, "notif=unknown&status=%20legacy%20")).status, "ok");
  assert.deepEqual(await read({ ...unfiltered, notifications: [{ ...row, event_id: null }], failedCount: 1 },
    "notif=unknown&status=legacy"), unavailable);
  assert.equal((await read({ ...base, notifications: [{ ...row, status: "failed" }] })).status, "ok");
});

test("MIG-0725 U02 T04: filter select and event deep link are rendered safely", () => {
  const html = render({
    ...fixture, notifFilter: "video", statusFilter: "failed", notifications: [{
      id: "n1", type: "video_submitted", status: "dead_letter",
      payload_json: JSON.stringify({ content: "<script>bad()</script>\nnext" }),
      attempt_count: 2, last_error: "timeout", dedupe_key: null,
      recipient_user_id: "user1", event_id: "a/b", created_at: 1700000000,
      recipient: { userName: "投稿者", discordId: "123", notificationsEnabled: true },
    }], failedCount: 1,
  });
  assert.match(html, /name="event"[^>]*>/);
  assert.match(html, /name="notif"[^>]*>/);
  assert.match(html, /name="status"[^>]*>/);
  assert.match(html, /最終失敗 1 件/);
  assert.match(html, /href="\/manage\/events\/a%2Fb"/);
  assert.match(html, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test("MIG-0725 U02: notification event links preserve representable IDs and retain rows for invalid segments", () => {
  const row = {
    id: "notification-link", type: "video_submitted", status: "sent",
    payload_json: "{}", attempt_count: 0, last_error: null, dedupe_key: null,
    recipient_user_id: null, event_id: "a/b", created_at: 1700000000, recipient: null,
  };
  const withId = (id) => render({
    ...fixture, notifications: [{ ...row, event_id: id }],
    eventTitles: Object.fromEntries([[id, "対象イベント"]]),
  });
  for (const id of ["a/b", "日本語", "a?b#c", "...", "%2e", "😀"]) {
    const html = withId(id);
    assert.ok(html.includes('href="/manage/events/' + encodeURIComponent(id) + '"'), id);
    assert.match(html, /対象イベント/);
    assert.doesNotMatch(html, /イベントリンクを表示できません/);
  }
  for (const id of [".", "..", "\ud800", "\udfff", "x\ud800", "x\udfff"]) {
    const html = withId(id);
    assert.doesNotMatch(html, /href="\/manage\/events\//);
    assert.match(html, /対象イベント/);
    assert.match(html, /イベントリンクを表示できません/);
    assert.match(html, /作品を受け付けました/);
  }
  for (const id of ["", null]) {
    const html = withId(id);
    assert.doesNotMatch(html, /href="\/manage\/events\//);
    assert.doesNotMatch(html, /イベントリンクを表示できません/);
    assert.match(html, /作品を受け付けました/);
  }
});

test("MIG-0725 U02: admin event selector hidden, 50-row empty state and schema warning", () => {
  const html = render({
    ...fixture, isAdmin: true, managedEvents: [], schemaMissing: true,
  });
  assert.doesNotMatch(html, /name="event"/);
  assert.match(html, /notification_outbox/);
  assert.match(html, /通知はありません/);
  assert.match(html, /href="\/manage"/);
});

test("MIG-0725 U02: CURRENT absolute/relative date parity and malformed timestamp fail-safe", () => {
  const row = {
    id: "dt-1", type: "video_submitted", status: "sent",
    payload_json: "{}", attempt_count: 0, last_error: null, dedupe_key: null,
    recipient_user_id: null, event_id: "a/b", created_at: Math.floor(Date.now() / 1000) - 125,
    recipient: null,
  };
  const good = render({ ...fixture, notifications: [row] });
  assert.match(good, /dateTime="[^"]+"/);
  assert.match(good, /2分前/);
  assert.match(good, /manage-notification-date-cell/);
  // z.number() accepts an integer outside JS Date's valid range; no RangeError.
  const invalid = render({ ...fixture, notifications: [{ ...row, created_at: Number.MAX_SAFE_INTEGER }] });
  assert.match(invalid, /manage-notification-date-cell/);
  assert.doesNotMatch(invalid, /dateTime=/);
  assert.match(invalid, /—/);
});


test("MIG-0725 U02: inherited Object.prototype keys cannot crash notification or event titles", () => {
  for (const inherited of ["constructor", "__proto__", "toString", "valueOf"]) {
    const row = {
      id: "n-inherited", type: inherited, status: inherited,
      payload_json: "{}", attempt_count: 0, last_error: null, dedupe_key: null,
      recipient_user_id: null, event_id: inherited, created_at: 1700000000,
      recipient: null,
    };
    const html = render({ ...fixture, notifications: [row], eventTitles: {} });
    assert.match(html, /fn-badge/, inherited);
    assert.ok(html.includes(inherited), "raw unknown status/type must be readable: " + inherited);
    assert.ok(html.includes('/manage/events/' + encodeURIComponent(inherited)), inherited);
    assert.ok(html.includes(inherited.slice(0, 8) + "…"), "unknown event has short fallback");
  }
  const own = render({ ...fixture, notifications: [{
    id: "n-owned", type: "video_submitted", status: "sent",
    payload_json: "{}", attempt_count: 0, last_error: null, dedupe_key: null,
    recipient_user_id: null, event_id: "constructor", created_at: 1700000000,
    recipient: null,
  }], eventTitles: { constructor: "実際のイベント名" } });
  assert.match(own, /実際のイベント名/, "explicit own event titles remain usable");
  assert.match(own, /送信済み/, "ordinary status label remains intact");
});


test("MIG-0725 U02: CURRENT category, severity and delivery badges remain distinct", () => {
  const makeRow = (type, status = "sent") => ({
    id: type, type, status, payload_json: "{}", attempt_count: 0,
    last_error: null, dedupe_key: null, recipient_user_id: null,
    event_id: null, created_at: 1700000000, recipient: null,
  });
  for (const [type, category, badge] of [
    ["video_voided", "作品", "fn-badge-danger"],
    ["moderation_created", "モデレーション", "fn-badge-warning"],
    ["ops_youtube_playlist_sync_failed", "システム", "fn-badge-danger"],
    ["announcement_broadcast", "お知らせ", "fn-badge-soft"],
    ["slot_deadline_reminder", "枠", "fn-badge-warning"],
    ["event_updated", "イベント", "fn-badge-soft"],
  ]) {
    const html = render({ ...fixture, notifications: [makeRow(type)] });
    assert.ok(html.includes(category), "category: " + type);
    assert.ok(html.includes(badge), "severity: " + type);
  }
  assert.match(render({ ...fixture, notifications: [makeRow("video_approved")] }), /fn-badge-accent/, "sent status");
  assert.match(render({ ...fixture, notifications: [makeRow("video_approved", "processing")] }), /fn-badge-warning/, "processing status");
});

test("MIG-0725 U02: CURRENT trims notification display type but not severity and preserves payload first line", () => {
  for (const [type, category, label, badge] of [
    ["video_voided", "作品", "作品について確認があります", "fn-badge-danger"],
    [" video_voided ", "作品", "作品について確認があります", "fn-badge-soft"],
    ["\t slot_deadline_reminder\n", "枠", "投稿締切が近づいています", "fn-badge-soft"],
    ["　welcome_account　", "システム", "アカウント作成のお知らせ", "fn-badge-soft"],
    ["event_updated", "イベント", "event updated", "fn-badge-soft"],
    [" constructor ", "その他", "constructor", "fn-badge-soft"],
    [" __proto__ ", "その他", "  proto  ", "fn-badge-soft"],
    ["  ", "その他", "", "fn-badge-soft"],
  ]) {
    assert.deepEqual(notificationTypePresentation(type), { category, label, badge });
  }
  for (const [content, expected] of [
    ["  first  \n  second  ", "first  "],
    [" \n\tfirst\r\nsecond ", "first\r"],
    ["a".repeat(80) + " \nsecond", "a".repeat(80) + "…"],
    ["日本語\n続き", "日本語"],
    ["—", null], ["　—　", null], ["—\nsecond", "—"], [" \n\t ", null],
    ["😀".repeat(41), "😀".repeat(40) + "…"],
  ]) assert.equal(previewPayload(JSON.stringify({ content })), expected);
  for (const invalid of ["", "{", "null", "[]", "true", "{}", '{"content":1}']) {
    assert.equal(previewPayload(invalid), null);
  }
  const row = {
    id: "parity", type: " video_voided ", status: "sent",
    payload_json: JSON.stringify({ content: "  <b>通知</b>  \nsecond" }),
    attempt_count: 0, last_error: null, dedupe_key: null, recipient_user_id: "user1",
    event_id: "a/b", created_at: 1700000000,
    recipient: { userName: "投稿者", discordId: "123", notificationsEnabled: false },
  };
  const html = render({ ...fixture, notifications: [row] });
  assert.match(html, /fn-badge-soft">作品<\/span>/);
  assert.match(html, /作品について確認があります/);
  assert.match(html, /discord_id: 123/);
  assert.match(html, /通知OFF/);
  assert.ok(html.includes("&lt;b&gt;通知&lt;/b&gt;  "), "shared summary renders the escaped first line and preserves trailing spaces");
  assert.doesNotMatch(html, /<b>通知<\/b>|second/);
  const empty = render({ ...fixture, notifications: [{ ...row, payload_json: '{"content":"—"}' }] });
  assert.doesNotMatch(empty, /notification-payload-preview/);
});

test("MIG-0725 U02: CURRENT notification failure guidance and translated error parity", () => {
  const row = (status, last_error, type = "video_submitted") => ({
    id: status, type, status, payload_json: "{}",
    attempt_count: 3, last_error, dedupe_key: null,
    recipient_user_id: null, event_id: null, created_at: 1700000000, recipient: null,
  });
  for (const [status, lastError, summary] of [
    ["dead_letter", "discord_recipient_missing", "有効なDiscord宛先を解決できませんでした。"],
    ["failed", "forum_webhook_unconfigured:account", "Forum 配信用 Discord Webhook URL が未設定です。"],
    ["processing", null, "送信処理中です。配送リースは5分で失効します。"],
    ["cancelled", "notification disabled", "宛先の通知設定がOFFになったため、配送前に停止しました。"],
  ]) {
    const html = render({ ...fixture, notifications: [row(status, lastError)] });
    assert.ok(html.includes(summary), status + " guidance matches CURRENT");
    assert.match(html, /<ul[^>]*>/, "shared summary exposes actionable guidance for " + status);
    assert.match(html, /<li>/, "actionable next steps present for " + status);
  }
  const missing = render({ ...fixture, notifications: [row("dead_letter", "discord_recipient_missing")] });
  assert.match(missing, /宛先ユーザーの Discord ID が未連携のため、DM を配送できません。/);
  const forum = render({ ...fixture, notifications: [row("failed", "forum_webhook_unconfigured:account")] });
  assert.match(forum, /DISCORD_WEBHOOK_URL_FORUM_ACCOUNT/);
  const pending = render({ ...fixture, notifications: [row("pending", null)] });
  assert.doesNotMatch(pending, /<ul[^>]*>/, "CURRENT does not show pending guidance in summary");
  const sent = render({ ...fixture, notifications: [row("sent", null)] });
  assert.doesNotMatch(sent, /<ul[^>]*>/, "successful delivery has no failure guidance");
});


test("MIG-0725 U02: CURRENT Active X mismatch notice is warning-only and never gates content", () => {
  const data = { ...fixture, activeXUserId: "not-staff", manageStaffXUserIds: ["staff-x"] };
  const notice = render(data);
  assert.match(notice, /Active X ID と運営権限の X ID が一致していません/);
  assert.match(notice, /現在の Active X: @not-staff/);
  assert.match(notice, /href="\/dashboard\/settings"/);
  assert.match(notice, /通知センター/, "a mismatch must not block access to notification content");

  for (const [activeXUserId, staff] of [
    ["staff-x", ["staff-x"]],
    [null, ["staff-x"]],
    ["  ", ["staff-x"]],
    ["not-staff", []],
  ]) {
    const html = render({ ...fixture, activeXUserId, manageStaffXUserIds: staff });
    assert.doesNotMatch(html, /manage-active-x-notice/, "CURRENT displays no notice in this case");
    assert.match(html, /通知センター/, "no authorization decision depends on Active X");
  }
  const trimmed = render({ ...fixture, activeXUserId: " staff-x ", manageStaffXUserIds: ["staff-x"] });
  assert.doesNotMatch(trimmed, /manage-active-x-notice/, "CURRENT trims Active X before comparison");
  const escaped = render({ ...fixture, activeXUserId: '<img src=x onerror=alert(1)>', manageStaffXUserIds: ["staff-x"] });
  assert.doesNotMatch(escaped, /<img/, "untrusted X ID must render as escaped text");
  assert.match(escaped, /&lt;img/);
});


test("MIG-0725 U02: distinguish explicit access revocation from unknown 403 and preserve login next", () => {
  assert.equal(manageNotificationsRedirect("anonymous"), "/entry?next=%2Fmanage%2Fnotifications");
  assert.equal(manageNotificationsRedirect("forbidden", "manage_access_required"), "/dashboard");
  for (const reason of [undefined, "session_invalid", "auth_temporarily_unavailable", "terms_reaccept_required", "constructor"]) {
    assert.equal(manageNotificationsRedirect("forbidden", reason),
      "/entry?error=auth_temporarily_unavailable", "ambiguous forbidden reason fails closed: " + reason);
  }
  for (const status of ["ok", "loading", "notFound", "unavailable", "unsupported"]) {
    assert.equal(manageNotificationsRedirect(status), null, status + " does not force an incorrect permission redirect");
  }
});

test("MIG-0725 U03: notification center consumes the shared summary safely", () => {
  const row = {
    id: "shared-summary", type: "video_voided", status: "dead_letter",
    payload_json: JSON.stringify({ content: "<b>共有表示</b>\nsecond line" }),
    attempt_count: 3, last_error: "discord_recipient_missing",
    dedupe_key: "private-dedupe-secret", recipient_user_id: "user-1",
    event_id: "a/b", created_at: 1700000000,
    recipient: { userName: "投稿者", discordId: "123", notificationsEnabled: false },
  };
  const html = render({ ...fixture, failedCount: 1, notifications: [row] });
  assert.match(html, /作品について確認があります/);
  assert.match(html, /最終失敗/);
  assert.match(html, /宛先: 投稿者 \(123\)/);
  assert.match(html, /discord_id: 123/);
  assert.match(html, /通知OFF/);
  assert.ok(html.includes("&lt;b&gt;共有表示&lt;/b&gt;"), "shared summary renders an escaped first-line preview");
  assert.match(html, /&lt;b&gt;共有表示&lt;\/b&gt;/);
  assert.match(html, /宛先ユーザーの Discord ID が未連携/);
  assert.doesNotMatch(html, /second line|private-dedupe-secret/);

  const inherited = {
    ...row, id: "inherited", type: "constructor", status: "__proto__",
    payload_json: "{}", last_error: null, recipient: null, recipient_user_id: null,
  };
  const inheritedHtml = render({ ...fixture, notifications: [inherited] });
  assert.match(inheritedHtml, /constructor/);
  assert.match(inheritedHtml, /__proto__/);
  assert.match(inheritedHtml, /その他/);
});

test("MIG-0725 U02: selected event outside the bounded navigation projection stays selected", () => {
  const full = Array.from({ length: 100 }, (_, i) => ({ id: "event-" + i, title: "Event " + i }));
  for (const managedEvents of [[], full]) {
    for (const id of ["outside/日本語 & %", "constructor", "__proto__", '<img src=x onerror="bad()">']) {
      for (const ownTitle of [false, true]) {
        const title = '<script>Title & name</script>';
        const eventTitles = ownTitle ? Object.fromEntries([[id, title]]) : {};
        const dom = new JSDOM(render({ ...fixture, eventFilter: id, managedEvents, eventTitles }));
        try {
          const doc = dom.window.document;
          const select = doc.querySelector('select[name="event"]');
          assert.equal(select.value, id);
          assert.equal(select.options.length, managedEvents.length + 2);
          assert.equal(select.selectedOptions.length, 1);
          assert.equal(select.selectedOptions[0].textContent.trim(), (ownTitle ? title : id) + "（候補一覧外）");
          assert.equal(select.options[0].selected, false);
          assert.equal(doc.querySelectorAll("script,img").length, 0);
        } finally { dom.window.close(); }
      }
    }
  }
  for (const [eventFilter, isAdmin] of [["", false], ["event-0", false], ["outside", true]]) {
    const dom = new JSDOM(render({ ...fixture, eventFilter, isAdmin, managedEvents: isAdmin ? [] : full }));
    try {
      const select = dom.window.document.querySelector('select[name="event"]');
      if (isAdmin) assert.equal(select, null);
      else {
        assert.equal(select.value, eventFilter);
        assert.equal(select.options.length, 101);
        assert.doesNotMatch(select.textContent, /候補一覧外/);
      }
    } finally { dom.window.close(); }
  }
});

test("MIG-0725 U02: capped selector preserves exact event across filter changes and back navigation", async () => {
  const oldWindow = globalThis.window, oldDocument = globalThis.document, oldAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const target = dom.window.document.getElementById("root");
  const root = createRoot(target);
  const outside = "outside/日本語 & %";
  const managedEvents = Array.from({ length: 100 }, (_, i) => ({ id: "event-" + i, title: "Event " + i }));
  const eventTitles = Object.fromEntries(managedEvents.map(item => [item.id, item.title]));
  const query = (event, notif) => new URLSearchParams({ event, notif, status: "failed" }).toString();
  const calls = [];
  const fetchFn = async (path, init) => {
    calls.push(path);
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    const params = new URL(path, "https://flamenode.invalid").searchParams;
    return response(200, {
      ...fixture, managedEvents, eventTitles, eventFilter: params.get("event") ?? "",
      notifFilter: params.get("notif") ?? "all", statusFilter: params.get("status") ?? "",
    });
  };
  function Back() {
    const navigate = useNavigate();
    return React.createElement("button", { onClick: () => navigate(-1) }, "Back");
  }
  const select = name => target.querySelector('select[name="' + name + '"]');
  const change = async (name, value) => React.act(async () => {
    const field = select(name);
    field.value = value;
    field.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  const back = async () => React.act(async () => target.querySelector("button").click());
  const assertScope = (event, notif, count) => {
    assert.equal(select("event").value, event);
    assert.equal(select("notif").value, notif);
    assert.equal(select("status").value, "failed");
    assert.equal(select("event").options.length, event === outside ? 102 : 101);
    assert.equal(calls.length, count, "only the explicit navigation fetches");
    assert.equal(calls.at(-1), "/api/manage/notifications?" + query(event, notif));
  };
  try {
    await React.act(async () => root.render(React.createElement(MemoryRouter, {
      initialEntries: ["/manage/notifications?" + query(outside, "video")],
    }, React.createElement(Back), React.createElement(ManageNotifications, { fetchFn }))));
    assertScope(outside, "video", 1);
    await change("notif", "slot");
    assertScope(outside, "slot", 2);
    await change("event", "event-0");
    assertScope("event-0", "slot", 3);
    await change("event", "");
    assertScope("", "slot", 4);
    await back();
    assertScope("event-0", "slot", 5);
    await back();
    assertScope(outside, "slot", 6);
    assert.match(select("event").selectedOptions[0].textContent, /候補一覧外/);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldAct === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT; else globalThis.IS_REACT_ACT_ENVIRONMENT = oldAct;
  }
});

test("MIG-0725 U02: non-direct notification receipts never map to private data or a denial redirect", async () => {
  for (const status of [200,401,403,404,501,503]) {
    for (const type of ["opaque","opaqueredirect"]) {
      const receipt=response(status,fixture);
      Object.defineProperty(receipt,"type",{value:type});
      let calls=0;
      const result=await readManageNotifications(async(path,init)=>{
        calls++;
        assert.equal(path,"/api/manage/notifications?event=a%2Fb");
        assert.equal(init.redirect,"error");
        return receipt;
      },new URLSearchParams("event=a%2Fb"));
      assert.deepEqual(result,{status:"unavailable"});
      assert.equal(receipt.bodyUsed,false);
      assert.equal(calls,1);
    }
  }
});

test("MIG-0725 U02: provider rotation and explicit retry retire private notification receipts", async () => {
  const oldWindow=globalThis.window,oldDocument=globalThis.document,oldAct=globalThis.IS_REACT_ACT_ENVIRONMENT;
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:"https://flamenode.invalid"});
  globalThis.window=dom.window;
  globalThis.document=dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  const target=dom.window.document.getElementById("root"),root=createRoot(target);
  const calls=[],frames=[];
  const provider=name=>(path,init)=>new Promise(resolve=>calls.push({name,path,init,resolve}));
  const a=provider("A"),b=provider("B");
  const entry="/manage/notifications?event=a%2Fb";
  const body=title=>({...fixture,managedEvents:[{id:"a/b",title}],eventTitles:{"a/b":title}});
  const show=fetchFn=>React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:[entry]},
    React.createElement(React.Profiler,{id:"notifications",onRender:()=>frames.push(target.textContent)},
      React.createElement(ManageNotifications,{fetchFn})))));
  const settle=(i,status,data)=>React.act(async()=>calls[i].resolve(response(status,data)));
  const hidden=(start,...markers)=>{for(const frame of frames.slice(start))for(const marker of markers)assert.ok(!frame.includes(marker),marker+" in retired commit")};
  try {
    await show(a);
    assert.equal(calls.length,1);
    await settle(0,200,body("PRIVATE_OLD"));
    assert.match(target.textContent,/PRIVATE_OLD/);
    await show(a);
    assert.equal(calls.length,1,"stable provider does not refetch");
    let start=frames.length;
    await show(b);
    assert.equal(calls.length,2);
    assert.equal(calls[0].init.signal.aborted,true);
    hidden(start,"PRIVATE_OLD");
    assert.match(target.textContent,/読み込み中/);
    await show(a);
    assert.equal(calls.length,3);
    assert.equal(calls[1].init.signal.aborted,true);
    await settle(1,200,body("PRIVATE_RETIRED"));
    hidden(start,"PRIVATE_OLD","PRIVATE_RETIRED");
    assert.match(target.textContent,/読み込み中/);
    await settle(2,200,body("FRESH_RECEIPT"));
    assert.match(target.textContent,/FRESH_RECEIPT/);
    hidden(start,"PRIVATE_OLD","PRIVATE_RETIRED");
    start=frames.length;
    await show(b);
    assert.equal(calls.length,4);
    await settle(3,503,{});
    assert.ok(target.querySelector('[role="alert"]'));
    hidden(start,"PRIVATE_OLD","PRIVATE_RETIRED","FRESH_RECEIPT");
    assert.equal(target.querySelector("form"),null);
    const retry=[...target.querySelectorAll("button")].find(el=>el.textContent.trim()==="通知を再取得");
    assert.ok(retry);
    await React.act(async()=>retry.click());
    assert.equal(calls.length,5);
    assert.equal(calls[3].init.signal.aborted,true);
    assert.match(target.textContent,/読み込み中/);
    assert.equal(target.querySelector("form"),null);
    await settle(4,200,body("AFTER_RETRY"));
    assert.match(target.textContent,/AFTER_RETRY/);
    hidden(start,"PRIVATE_OLD","PRIVATE_RETIRED","FRESH_RECEIPT");
    await show(a);
    assert.equal(calls.length,6);
    await settle(5,404,{});
    assert.doesNotMatch(target.textContent,/PRIVATE_OLD|PRIVATE_RETIRED|FRESH_RECEIPT|AFTER_RETRY/);
    assert.equal(target.querySelector("form"),null);
    assert.deepEqual(calls.map(call=>call.name),["A","B","A","B","B","A"]);
    assert.ok(calls.every(call=>call.path==="/api/manage/notifications?event=a%2Fb"&&
      call.init.method==="GET"&&call.init.cache==="no-store"&&call.init.credentials==="same-origin"&&call.init.redirect==="error"));
    assert.equal(dom.window.location.href,"https://flamenode.invalid/");
  } finally {
    await React.act(async()=>root.unmount());
    dom.window.close();
    if(oldWindow===undefined)delete globalThis.window;else globalThis.window=oldWindow;
    if(oldDocument===undefined)delete globalThis.document;else globalThis.document=oldDocument;
    if(oldAct===undefined)delete globalThis.IS_REACT_ACT_ENVIRONMENT;else globalThis.IS_REACT_ACT_ENVIRONMENT=oldAct;
  }
});

test("MIG-0725 U04: OpsRoutes mounts playlist, notifications and x-link-requests behind OpsGate", async () => {
  const routes = [
    ["/manage/events/ev1/youtube-playlist", /同期設定/],
    ["/manage/notifications", /通知センター/],
    ["/manage/x-link-requests", /X ID連携申請を承認・却下します/],
  ];
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "https://flamenode.test/manage", pretendToBeVisual: true,
  });
  const assigned = [];
  const winProxy = new Proxy(dom.window, {
    get(target, prop) {
      if (prop === "location") {
        return { assign: (url) => assigned.push(url), href: target.location.href, origin: target.location.origin };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  class TestResizeObserver { observe() {} disconnect() {} }
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "Event", "IS_REACT_ACT_ENVIRONMENT", "ResizeObserver", "matchMedia"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const matchMedia = () => ({
    matches: false, media: "", onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
  });
  dom.window.matchMedia = matchMedia;
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true, writable: true,
      value: key === "ResizeObserver" ? TestResizeObserver
        : key === "IS_REACT_ACT_ENVIRONMENT" ? true
        : key === "matchMedia" ? matchMedia
        : key === "window" ? winProxy : dom.window[key],
    });
  }
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/api/manage/navigation")) {
      return response(200, {
        access: {
          isAdmin: false,
          canAccessAdmin: false,
          canAccessManage: true,
          canManageXIdLinkRequests: true,
        },
        activeXUserId: null, manageStaffXUserIds: [],
        events: [{
          id: "ev1", title: "テストイベント", accent_color: null,
          visibility_status: "public", start_time: null, end_time: null,
          entry_start_time: null, entry_end_time: null, pending_review_count: 0,
        }],
        truncated: false,
      });
    }
    if (url.includes("/api/admin-read/cost-guard-banner") || url.includes("/api/cost-guard")) {
      return response(200, { mode: "normal", reason: null });
    }
    if (url === "/api/manage/events/ev1/youtube-playlist") {
      return response(200, {
        isAdmin: false, event: { id: "ev1", title: "テストイベント", accent_color: null },
        pendingCount: 0, canEdit: true, activeXUserId: null, manageStaffXUserIds: [],
        config: {
          playlist_id: "PL123", enabled: 1, sync_mode: "append_only",
          sync_interval_minutes: 720, sync_status: "synced",
          next_sync_at: 1780000000, last_synced_at: 1779990000,
          last_full_scan_at: 1779980000, last_error: null,
        },
        counts: { linked: 1, eligible: 1, synced: 1 },
        syncHealth: { level: "ok", reason: "healthy", priority: 4 },
      });
    }
    if (url.startsWith("/api/manage/notifications")) {
      return response(200, { ...fixture, eventFilter: "", managedEvents: [{ id: "ev1", title: "テストイベント" }], eventTitles: { ev1: "テストイベント" } });
    }
    if (url === "/api/manage/x-link-requests") {
      return response(200, {
        rows: [{
          id: "req/1", requested_x_id: "alice", requested_by_auth_user_id: "account1",
          discord_name: "Staff", discord_image: null, requested_at: 1700000000,
          request_type: "new_link", target_x_user_id: null, requested_x_name: "Alice",
          requested_icon_url: null, requested_approval_status: "pending",
          target_icon_url: null, target_approval_status: null,
        }],
      });
    }
    return response(404, {});
  };
  const nonManageApi = {
    getSummary: async () => ({ status: "ok", summary: { loggedIn: true, role: "member", canAccessAdmin: false, canAccessManage: false } }),
    checkManageNavigation: async () => "deny",
  };
  const manageApi = {
    getSummary: async () => ({ status: "ok", summary: { loggedIn: true, role: "moderator", canAccessAdmin: false, canAccessManage: true } }),
    checkManageNavigation: async () => "allow",
  };
  const target = dom.window.document.getElementById("root");
  try {
    // Blocked when OpsGate denies manage surface
    for (const [path] of routes) {
      assigned.length = 0;
      const root = createRoot(target);
      try {
        await React.act(async () => root.render(
          React.createElement(MemoryRouter, { initialEntries: [path] },
            React.createElement(OpsRoutes, { api: nonManageApi })),
        ));
        assert.deepEqual(assigned, ["/dashboard"], path + " must redirect non-manage user");
        assert.doesNotMatch(target.textContent, /同期設定|通知センター|Discord Staff|account1/);
      } finally {
        await React.act(async () => root.unmount());
      }
    }
    // Allowed when OpsGate allows manage surface
    for (const [path, pattern] of routes) {
      const root = createRoot(target);
      try {
        await React.act(async () => root.render(
          React.createElement(MemoryRouter, { initialEntries: [path] },
            React.createElement(OpsRoutes, { api: manageApi })),
        ));
        await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
        assert.doesNotMatch(target.textContent, /移行準備中/, path + " must not hit UnmigratedView");
        assert.match(target.textContent, pattern, path + " must render mounted screen");
        if (path === "/manage/x-link-requests") {
          const labels = [...target.querySelectorAll("tbody button")].map(b => b.textContent);
          assert.deepEqual(labels, ["承認", "却下"]);
        }
      } finally {
        await React.act(async () => root.unmount());
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});
