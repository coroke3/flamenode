import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { groupDisplaySlots, partLabels } from "../.test-dist/apps/ops/src/routes/manage/slotParts.js";
import { SlotList, slotStatusLabel, slotTimeLabel, slotVideoHref, validateSlotListOperation } from "../.test-dist/apps/ops/src/routes/manage/SlotList.js";
import { EventSlots, EventSlotsView, bindSlotWriteIntents, selectSlotWriteActions, createCanonicalSlotRowPort } from "../.test-dist/apps/ops/src/routes/manage/EventSlots.js";

const slot = (id, opts = {}) => ({
  id, event_id: "ev id", slot_label: null, start_time: null, sort_order: 0,
  status: "available", display_name: null, x_user_id: null,
  reserved_x_id_snapshot: null, reserved_by_user_id: null,
  discord_display_name: null, discord_id: null,
  reservation_group_id: null, video_id: null, updated_at: 1700000000, version: 1,
  ...opts,
});
const data = (opts = {}) => ({
  event: { id: "ev id", title: "Example <Event>", accent_color: null,
    slot_part_gap_minutes: 15, parts: ["午前", "午後"] },
  isAdmin: false, statusFilter: "all", offset: 0, pageSize: 100,
  pendingCount: 4, total: 3,
  counts: { available: 1, reserved: 1, submitted: 1 },
  slots: [
    // Hono/SQLite order: untimed NULL first, then numeric start_time/sort_order.
    slot("s3", { status: "submitted", start_time: null, sort_order: 3,
      slot_label: "No.3", video_id: "vid/a?&" }),
    slot("s1", { status: "available", start_time: 1700000000, sort_order: 1 }),
    slot("s2", { status: "reserved", start_time: 1700000060, sort_order: 2,
      display_name: "User <name>", reserved_x_id_snapshot: "x_name",
      discord_display_name: "Discord Name", discord_id: "1234" }),
  ],
  atLimit: false, ...opts,
});
const render = node => renderToStaticMarkup(React.createElement(MemoryRouter, null, node));

test("MIG-0722 U02a: CURRENT JST part boundaries and gap grouping are preserved", () => {
  const d = seconds => Math.floor(new Date(seconds).getTime() / 1000);
  const dayOne = d("2026-10-30T14:59:00Z"); // 23:59 JST
  const nextDay = d("2026-10-30T15:00:00Z"); // 00:00 JST next day
  const rows = [
    slot("one", { start_time: dayOne, sort_order: 1 }),
    slot("two", { start_time: nextDay, sort_order: 2 }),
    slot("three", { start_time: nextDay + 300, sort_order: 3 }),
    slot("four", { start_time: null, sort_order: 5 }),
    slot("five", { start_time: null, sort_order: 6 }),
    slot("six", { start_time: null, sort_order: 8 }),
  ];
  const parts = groupDisplaySlots(rows, 15);
  assert.deepEqual(parts.map(p => p.rows.map(r => r.id)),
    [["one"], ["two", "three"], ["four", "five"], ["six"]]);
  assert.deepEqual([...partLabels(rows, 15, ["第1回", "第2回"]).entries()],
    [["one", "第1回"], ["two", "第2回"], ["three", "第2回"],
      ["four", "件数枠"], ["five", "件数枠"], ["six", "件数枠"]]);
  assert.deepEqual(groupDisplaySlots(rows, -1).map(p => p.rows.length),
    [1, 2, 2, 1], "invalid gap defaults to CURRENT 15min");

  const nonfiniteTimes = [
    slot("invalid-nan", { start_time: NaN, sort_order: 9 }),
    slot("finite-later", { start_time: 90, sort_order: 0 }),
    slot("invalid-infinity", { start_time: Infinity, sort_order: 3 }),
    slot("untimed", { start_time: null, sort_order: 2 }),
    slot("finite-epoch", { start_time: 0, sort_order: 7 }),
  ];
  const normalized = groupDisplaySlots(nonfiniteTimes, 15);
  assert.deepEqual(normalized.map(part => part.rows.map(row => row.id)), [
    ["finite-epoch", "finite-later"],
    ["untimed"],
    ["invalid-infinity"],
    ["invalid-nan"],
  ], "CURRENT sorts finite timestamps first and invalid values with untimed rows");
  assert.deepEqual([...partLabels(nonfiniteTimes, 15, ["午前", "午後"]).entries()], [
    ["finite-epoch", "午前"], ["finite-later", "午前"],
    ["untimed", "件数枠"], ["invalid-infinity", "件数枠"],
    ["invalid-nan", "件数枠"],
  ], "CURRENT marks non-finite timestamp parts as timeless without grouping them");

  // Configured names apply to timed parts; absent/blank names use the default.
  for (const configured of [[], [" "], ["  "]]) {
    assert.deepEqual([...partLabels(nonfiniteTimes, 15, configured).entries()], [
      ["finite-epoch", "第1部"], ["finite-later", "第1部"],
      ["untimed", "件数枠"], ["invalid-infinity", "件数枠"], ["invalid-nan", "件数枠"],
    ]);
  }
  assert.equal(partLabels(nonfiniteTimes, 15, [" 午前 "]).get("finite-epoch"), "午前");

  const invalidOrders = [
    slot("fractional-a", { start_time: null, sort_order: 1.5 }),
    slot("fractional-b", { start_time: null, sort_order: 2.5 }),
    slot("infinite-a", { start_time: null, sort_order: Infinity }),
    slot("infinite-b", { start_time: null, sort_order: Infinity }),
  ];
  assert.deepEqual(groupDisplaySlots(invalidOrders, 15)
    .map(part => part.rows.map(row => row.id)), [
      ["fractional-a"], ["fractional-b"],
      ["infinite-a"], ["infinite-b"],
    ], "CURRENT rejects unsafe/fractional sort_order adjacency and uses stable IDs");

  const overflowGap = [
    slot("gap-first", { start_time: 1000, sort_order: 1 }),
    slot("gap-second", { start_time: 2000, sort_order: 2 }),
  ];
  assert.deepEqual(groupDisplaySlots(overflowGap, Number.MAX_VALUE)
    .map(part => part.rows.length), [1, 1],
  "CURRENT falls back to 15 minutes when minutes-to-seconds overflows");

});

test("MIG-0722 U02a: safe read-only slot table renders CURRENT holder fields, status and video link", () => {
  const current = data();
  const html = render(React.createElement(SlotList, {
    eventId: "ev id", slots: current.slots,
    partGapMinutes: 15, parts: current.event.parts,
  }));
  assert.match(html, /User &lt;name&gt;/);
  assert.match(html, /X ID/);
  assert.match(html, /@x_name/);
  assert.match(html, /Discord Name/);
  assert.match(html, /1234/);
  assert.match(html, /空き/);
  assert.match(html, /確保済/);
  assert.match(html, /提出済/);
  assert.match(html, /件数枠/);
  assert.match(html, /\/manage\/events\/ev%20id\/videos\/vid%2Fa%3F%26/);
  assert.match(html, /横スクロール可能/);
  assert.doesNotMatch(html, /<button|<input|全削除する|強制解放する/);
  assert.match(html, /編集・削除機能は移行中/);

  // CURRENT does not open the holder grid for a Discord ID alone.
  // Keep that ID hidden unless one of the four existing display fields is truthy.
  for (const [fields, showHolder] of [
    [{}, false],
    [{ discord_id: "discord-only-12345" }, false],
    [{ display_name: "", reserved_x_id_snapshot: "", x_user_id: "",
       discord_display_name: "", discord_id: "discord-only-12345" }, false],
    [{ display_name: "holder", discord_id: "discord-only-12345" }, true],
    [{ reserved_x_id_snapshot: "saved", discord_id: "discord-only-12345" }, true],
    [{ x_user_id: "live", discord_id: "discord-only-12345" }, true],
    [{ discord_display_name: "discord user", discord_id: "discord-only-12345" }, true],
    [{ display_name: "holder" }, true],
  ]) {
    const markup = render(React.createElement(SlotList, {
      eventId: "ev id", slots: [slot("holder-case", fields)],
      partGapMinutes: 15, parts: [],
    }));
    const holder = JSDOM.fragment(markup).querySelector(".manage-slot-holder");
    assert.ok(holder);
    assert.equal(Boolean(holder.querySelector(".manage-slot-holder-grid")), showHolder);
    if (!showHolder) {
      assert.equal(holder.textContent, "—");
      assert.doesNotMatch(markup, /discord-only-12345|Discord ID:/);
    } else {
      assert.match(holder.textContent, /Discord ID:/);
      assert.ok(holder.textContent.includes(fields.discord_id ?? "記録なし"));
    }
  }
  const empty = render(React.createElement(SlotList, {
    eventId: "ev id", slots: [], partGapMinutes: null, parts: [],
  }));
  assert.match(empty, /枠はまだありません/);
  for (const status of ["constructor", "__proto__", "unknown"]) assert.equal(slotStatusLabel(status), "不明");
  assert.equal(slotStatusLabel("reserved"), "確保済");
  assert.equal(slotTimeLabel(slot("a", { slot_label: "No. 1" })), "No. 1");

  assert.equal(slotTimeLabel(slot("zero", {
    start_time: 0, slot_label: "No. zero",
  })), "No. zero", "CURRENT treats zero as an untimed slot and preserves its label");
  assert.notEqual(slotTimeLabel(slot("negative", {
    start_time: -1, slot_label: "legacy label",
  })), "legacy label", "nonzero negative timestamps remain formatted like CURRENT");
  const zeroTimeMarkup = render(React.createElement(SlotList, {
    eventId: "ev id",
    slots: [slot("zero", { start_time: 0, slot_label: "No. zero" })],
    partGapMinutes: 15, parts: [],
  }));
  assert.equal(JSDOM.fragment(zeroTimeMarkup)
    .querySelector(".manage-slot-datetime-main")?.textContent, "No. zero");

  for (const seconds of [1e20, -1e20, Infinity, -Infinity]) {
    // CURRENT formats a truthy but out-of-range timestamp twice; both calls
    // return "-", so preserve the exact "- -" cell rather than slot_label.
    assert.equal(slotTimeLabel(slot("bad", {
      start_time: seconds, slot_label: "不明な日時",
    })), "- -");
    const malformedMarkup = render(React.createElement(SlotList, {
      eventId: "ev id", slots: [slot("bad", {
        start_time: seconds, slot_label: "不明な日時",
      })],
      partGapMinutes: 15, parts: [],
    }));
    assert.equal(JSDOM.fragment(malformedMarkup)
      .querySelector(".manage-slot-datetime-main")?.textContent, "- -");
    assert.doesNotMatch(malformedMarkup, /Invalid time value/);
  }
  // NaN is falsy in CURRENT's row conditional and therefore keeps slot_label.
  assert.equal(slotTimeLabel(slot("nan", {
    start_time: NaN, slot_label: "不明な日時",
  })), "不明な日時");
});

test("MIG-0722 U02a: filter nav, counts, encoded URLs, CURRENT cap description and XSS-safe title", () => {
  const current = data({statusFilter:"reserved",slots:data().slots.filter(row=>row.status==="reserved")});
  const html = render(React.createElement(EventSlotsView, {
    eventId: "ev id", status: "reserved", data: current,
  }));
  assert.match(html, /Example &lt;Event&gt;/);
  assert.match(html, /全3件中、最大500件/);
  assert.doesNotMatch(html, /最大500件まで表示しています|条件を絞り込んでください/);
  assert.match(html, /\/manage\/events\/ev%20id\/slots\?status=reserved/);
  assert.match(html, /aria-current="page"/);
  assert.match(html, /空き/);
  assert.match(html, /確保済/);
  assert.match(html, /提出済/);
  assert.match(html, /枠一覧 \(1\)/);
  const filterCount = (html.match(/manage-slot-stat-value/g) ?? []).length;
  assert.equal(filterCount, 4);
  const noSlots = render(React.createElement(EventSlotsView, {
    eventId: "ev id", status: "bad", data: data({ total: 0, slots: [], atLimit: false,
      counts: {} }),
  }));
  assert.match(noSlots, /枠はまだありません/);
  assert.doesNotMatch(noSlots, /最大500件まで表示しています/);
});


test("MIG-0722 U02a: event shell restores CURRENT tabs, pending count, accent and admin navigation from the read receipt", () => {
  for (const isAdmin of [false,true]) for (const pendingCount of [0,4]) {
    for (const accent_color of [null,"#AbC"," #123456 ","url(https://example.invalid)"]) {
      for (const status of ["all","available","reserved","submitted"]) {
        const current = data({isAdmin,pendingCount,statusFilter:status,event:{...data().event,accent_color},
          slots:data().slots.filter(row=>status==="all"||row.status===status)});
        const base="/manage/events/ev%20id";
        const location=base+"/slots"+(status==="all"?"":"?status="+status);
        const html=renderToStaticMarkup(React.createElement(MemoryRouter,{initialEntries:[location]},
          React.createElement(EventSlotsView,{eventId:"ev id",status,data:current})));
        const dom=new JSDOM(html);
        try {
          const doc=dom.window.document;
          const shell=doc.querySelector(".manage-event-page-shell");
          assert.ok(shell);
          assert.equal(shell.querySelector(".fn-console-title")?.textContent,current.event.title);
          assert.equal(shell.querySelector(".fn-console-lead")?.textContent,"枠管理 — 全3件中、最大500件を表示");
          assert.equal(shell.querySelector(".fn-console-back a")?.getAttribute("href"),base);
          assert.equal(shell.querySelector(".fn-console-back a")?.textContent.trim(),"イベント概要へ");
          const primary=shell.querySelector('nav[aria-label="イベント運営メニュー"]');
          const sub=shell.querySelector('nav[aria-label="参加者・作品"]');
          assert.ok(primary&&sub);
          assert.equal(primary.querySelector('[aria-current="page"]')?.textContent,"参加者・作品");
          assert.equal(sub.querySelector('[aria-current="page"]')?.textContent,"枠管理");
          assert.equal(sub.querySelector('[aria-current="page"]')?.getAttribute("href"),base+"/slots");
          assert.deepEqual([...sub.querySelectorAll("a")].map(a=>a.getAttribute("href")),
            [base+"/videos?status=all",base+"/slots",base+"/audience"]);
          assert.equal(primary.querySelector(".fn-console-event-tab-count")?.textContent??null,
            pendingCount>0?String(pendingCount):null);
          assert.equal(shell.querySelectorAll(".fn-console-event-more").length,isAdmin?2:1);
          const hrefs=[...shell.querySelectorAll(".fn-console-event-more a")].map(a=>a.getAttribute("href"));
          assert.deepEqual(hrefs,[
            "/manage/notifications?event=ev%20id","/event/ev%20id",
            ...(isAdmin?["/admin/videos?event=ev%20id&status=pending","/admin/audit?table=events&record=ev%20id",
              "/admin/notifications?event=ev%20id","/admin/videos?event=ev%20id"]:[]),
          ]);
          assert.equal(shell.style.getPropertyValue("--manage-event-accent"),
            accent_color==="#AbC"?"#AbC":accent_color===" #123456 "?"#123456":"");
          assert.equal(shell.querySelector(".manage-active-x-notice"),null);
          assert.equal(shell.querySelector('.manage-slot-stat[aria-current="page"]')?.getAttribute("href"),location);
          assert.equal(shell.querySelectorAll(".manage-slot-stat-value").length,4);
          assert.equal(shell.querySelector('section[aria-label="枠を追加・一括編集"]'),null);
          assert.equal(shell.querySelector("table")!==null,true);
        } finally {dom.window.close();}
      }
    }
  }
});

test("MIG-0722 U02b-6: EventSlotsView composes injected forms and actions only with complete callbacks", () => {
  let invoked = 0;
  const writeActions = {
    onGenerate: async () => { invoked++; return { ok: true }; },
    onClearAvailable: async () => { invoked++; return { ok: true }; },
    onAction: async () => { invoked++; return { ok: true }; },
    canManageSubmittedSlots: true,
  };
  const current = data();
  const noWrites = render(React.createElement(EventSlotsView, {
    eventId: "ev id", status: "all", data: current,
  }));
  assert.doesNotMatch(noWrites, /一括生成|空き枠を全削除|すべて選択/);
  assert.match(noWrites, /編集・削除機能は移行中/);

  const partial = render(React.createElement(EventSlotsView, {
    eventId: "ev id", status: "all", data: current,
    writeActions: { onAction: writeActions.onAction },
  }));
  assert.doesNotMatch(partial, /一括生成|空き枠を全削除|すべて選択/);

  const injected = render(React.createElement(EventSlotsView, {
    eventId: "ev id", status: "all", data: current, writeActions,
  }));
  assert.match(injected, /枠を追加・一括編集/);
  const injectedDom = new JSDOM(injected);
  try {
    assert.ok(injectedDom.window.document.querySelector('.manage-section > section[aria-label="枠を追加・一括編集"]'));
  } finally { injectedDom.window.close(); }
  assert.match(injected, /一括生成/);
  assert.match(injected, /空き枠を全削除/);
  assert.match(injected, /すべて選択/);
  assert.match(injected, /削除/);
  assert.match(injected, /強制解放|作品のみ解放/,
    "CURRENT grants submitted-slot actions to authorized event.slots staff, not only admins");
  const noSubmittedPermission = render(React.createElement(EventSlotsView, {
    eventId: "ev id", status: "all", data: current,
    writeActions: { ...writeActions, canManageSubmittedSlots: false },
  }));
  assert.doesNotMatch(noSubmittedPermission, /強制解放|作品のみ解放/,
    "submitted actions require an explicit injected write capability");
  const admin = render(React.createElement(EventSlotsView, {
    eventId: "ev id", status: "all", data: data({ isAdmin: true }), writeActions,
  }));
  assert.match(admin, /強制解放/);
  assert.match(admin, /作品のみ解放/);
  const empty = render(React.createElement(EventSlotsView, {
    eventId: "ev id", status: "all", data: data({
      slots: [], total: 0, counts: { available: 0, reserved: 0, submitted: 0 },
    }), writeActions,
  }));
  assert.match(empty, /枠がまだないため、一括生成フォーム/);
  assert.doesNotMatch(empty, /枠の追加機能は移行中/);
  assert.equal(invoked, 0, "SSR is not permitted to invoke any injected write");
});

test("MIG-0722 U02a: mounted page starts with a loading guard and no cached private rows in SSR", () => {
  const html = render(React.createElement(EventSlots, { eventId: "ev id" }));
  assert.match(html, /枠を読み込み中/);
  assert.match(html, /aria-busy="true"/);
  assert.doesNotMatch(html, /Example|User|管理者/);
});

test("MIG-0722 U02a: malformed video ID cannot crash the slot list or hide other valid links", () => {
  const html = render(React.createElement(SlotList, {
    eventId: "ev id",
    slots: [
      slot("broken-high", { video_id: "\uD800" }),
      slot("broken-low", { video_id: "\uDC00" }),
      slot("good", { video_id: "video/a?&" }),
    ],
    partGapMinutes: 15,
    parts: [],
  }));
  assert.equal((html.match(/作品を見る/g) ?? []).length, 1);
  assert.match(html, /\/manage\/events\/ev%20id\/videos\/video%2Fa%3F%26/);
  assert.match(html, /枠の状態と取得者を表示しています/);
});

test("MIG-0722 U02a: video links preserve exact route identity and omit invalid or cross-event targets", () => {
  const valid = ["v", "video/a?&", "日本語😀", "%2e", "%2e%2e", "...", " v ", "a\\b", "a%2Fb"];
  const invalid = [null, "", ".", "..", "\uD800", "\uDC00", "a\uD800b"];
  for (const videoId of valid) {
    const row = slot("valid", { video_id: videoId });
    assert.equal(slotVideoHref("ev id", row),
      "/manage/events/ev%20id/videos/" + encodeURIComponent(videoId));
  }
  for (const videoId of invalid) {
    assert.equal(slotVideoHref("ev id", slot("invalid", { video_id: videoId })), null);
  }
  for (const eventId of ["", ".", "..", "\uD800", "\uDC00"]) {
    assert.equal(slotVideoHref(eventId, slot("invalid-event", { event_id: eventId, video_id: "v" })), null);
  }
  assert.equal(slotVideoHref("ev id", slot("wrong-event", { event_id: "another", video_id: "v" })), null);
  const rows = [
    ...invalid.map((video_id, i) => slot("invalid-" + i, { slot_label: "invalid-" + i, video_id })),
    slot("wrong-event", { event_id: "another", slot_label: "wrong-event", video_id: "v" }),
    ...valid.map((video_id, i) => slot("valid-" + i, { slot_label: "valid-" + i, video_id })),
  ];
  const html = render(React.createElement(SlotList, {
    eventId: "ev id", slots: rows, partGapMinutes: 15, parts: [],
  }));
  const fragment = JSDOM.fragment(html);
  const links = [...fragment.querySelectorAll("tbody a")];
  assert.deepEqual(links.map(link => link.getAttribute("href")),
    valid.map(id => "/manage/events/ev%20id/videos/" + encodeURIComponent(id)));
  assert.equal(fragment.querySelectorAll("tbody tr").length, rows.length, "invalid link must not hide rows");
  for (const link of links) {
    const path = new URL(link.getAttribute("href"), "https://flamenode.test").pathname;
    assert.equal(path.split("/").length, 6);
    assert.equal(decodeURIComponent(path.split("/")[3]), "ev id");
  }
});

test("MIG-0722 U02b-2: command planner validates event, visible slot status, permissions and atomic cap", () => {
  const rows = [
    slot("available", { event_id: "ev1", status: "available" }),
    slot("reserved", { event_id: "ev1", status: "reserved" }),
    slot("submitted", { event_id: "ev1", status: "submitted" }),
    slot("foreign", { event_id: "ev2", status: "available" }),
    slot("unknown", { event_id: "ev1", status: "unknown" }),
  ];
  const check = (operation, submitted = false) =>
    validateSlotListOperation(rows, "ev1", operation, submitted);
  assert.equal(check({ kind: "delete", slotId: "available" }), true);
  assert.equal(check({ kind: "release", slotId: "reserved" }), true);
  assert.equal(check({ kind: "release", slotId: "available" }), false);
  assert.equal(check({ kind: "delete", slotId: "reserved" }), false);
  assert.equal(check({ kind: "delete", slotId: "foreign" }), false);
  assert.equal(check({ kind: "delete", slotId: "not-found" }), false);
  assert.equal(check({ kind: "delete", slotId: "unknown" }), false);
  assert.equal(check({ kind: "unknown-action", slotId: "submitted" }, true), false);
  assert.equal(check({ kind: "unknown-action", slotIds: ["available"] }), false);
  for (const kind of ["force-release-submitted", "release-submitted-video"]) {
    assert.equal(check({ kind, slotId: "submitted" }), false);
    assert.equal(check({ kind, slotId: "submitted" }, true), true);
    assert.equal(check({ kind, slotId: "reserved" }, true), false);
  }
  assert.equal(check({ kind: "batch-delete", slotIds: ["available"] }), true);
  assert.equal(check({ kind: "batch-release", slotIds: ["reserved"] }), true);
  assert.equal(check({ kind: "batch-delete", slotIds: ["reserved"] }), false);
  assert.equal(check({ kind: "batch-release", slotIds: ["available"] }), false);
  assert.equal(check({ kind: "batch-delete", slotIds: [] }), false);
  assert.equal(check({ kind: "batch-delete", slotIds: ["available", "available"] }), false);
  assert.equal(check({ kind: "batch-delete", slotIds: ["available", "foreign"] }), false);
  assert.equal(check({ kind: "batch-label", slotIds: ["available", "reserved", "submitted"], label: "New" }), true);
  assert.equal(check({ kind: "batch-label", slotIds: ["available", "reserved", "submitted", "foreign"], label: "New" }), false);
  assert.equal(check({ kind: "batch-label", slotIds: ["available"], label: " " }), false);
  assert.equal(check({ kind: "batch-label", slotIds: ["available"], label: "x".repeat(200) }), true);
  assert.equal(check({ kind: "batch-label", slotIds: ["available"], label: "x".repeat(201) }), false);
});

test("MIG-0722 U02b-2: injected handler alone enables selection and confirmations; SSR makes no writes", () => {
  let writes = 0;
  const onAction = async () => { writes++; return { ok: true }; };
  const sample = data();
  const safe = render(React.createElement(SlotList, {
    eventId: "ev id", slots: sample.slots,
    partGapMinutes: 15, parts: sample.event.parts,
    onAction,
  }));
  assert.match(safe, /すべて選択/);
  assert.match(safe, /枠一覧（横スクロール可能）/);
  assert.match(safe, /操作/);
  assert.match(safe, /解放/);
  assert.match(safe, /削除/);
  assert.doesNotMatch(safe, /強制解放|作品のみ解放|alertdialog/);
  assert.equal(writes, 0);
  const admin = render(React.createElement(SlotList, {
    eventId: "ev id", slots: sample.slots,
    partGapMinutes: 15, parts: sample.event.parts,
    onAction, canManageSubmittedSlots: true,
  }));
  assert.match(admin, /強制解放/);
  assert.match(admin, /作品のみ解放/);
  assert.equal(writes, 0);
  const foreign = render(React.createElement(SlotList, {
    eventId: "ev id", slots: [
      slot("foreign", { event_id: "other", status: "available" }),
      slot("unknown", { status: "mystery" }),
    ],
    partGapMinutes: 15, parts: [], onAction,
  }));
  assert.doesNotMatch(foreign, /強制解放|作品のみ解放/);
  assert.equal(writes, 0);
});

async function withSlotDom(callback) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "https://flamenode.test/manage/events/ev%20id/slots",
  });
  const keys = ["window", "document", "Element", "HTMLElement", "Node", "navigator"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const priorAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true, value: dom.window[key],
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.window.document.getElementById("root"));
  try { await callback(dom, root); }
  finally {
    await React.act(async () => root.unmount());
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    globalThis.IS_REACT_ACT_ENVIRONMENT = priorAct;
    dom.window.close();
  }
}


test("MIG-0722 U02a: scalar status query matches CURRENT and repeated keys select all", async () => {
  const labels = { all: "すべて", available: "空き", reserved: "確保済", submitted: "提出済" };
  for (const [query, expected] of [
    ["", "all"], ["?status=all", "all"], ["?status=unknown", "all"],
    ["?status=", "all"], ["?status=available", "available"],
    ["?status=reserved", "reserved"], ["?status=submitted", "submitted"],
    ["?status=available&status=reserved", "all"],
    ["?status=reserved&status=reserved", "all"],
    ["?status=unknown&status=submitted", "all"],
    ["?status=available&status=", "all"],
    ["?status=reserved&other=1", "reserved"],
  ]) {
    await withSlotDom(async (dom, root) => {
      const initial = data();
      const response = {
        ...initial, statusFilter: expected,
        slots: expected === "all" ? initial.slots :
          initial.slots.filter(row => row.status === expected),
      };
      const requests = [];
      const fetchFn = async path => {
        requests.push(path);
        return new Response(JSON.stringify(response), {
          status: 200, headers: { "content-type": "application/json" },
        });
      };
      const view = React.createElement(MemoryRouter, {
        initialEntries: ["/manage/events/ev%20id/slots" + query],
      }, React.createElement(EventSlots, { eventId: "ev id", fetchFn }));
      await React.act(async () => root.render(view));
      const selected = () => dom.window.document.querySelector('.manage-slot-stat[aria-current="page"]');
      for (let i = 0; i < 10 && !selected(); i++) {
        await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
      }
      assert.deepEqual(requests, [
        "/api/manage/events/ev%20id/slots?status=" + expected + "&offset=0",
      ], query);
      assert.equal(selected()?.querySelector(".manage-slot-stat-label")?.textContent,
        labels[expected], query);
    });
  }
});

test("MIG-0722 U02b-2: actual UI confirms before callback, cancels and blocks >3 selection", async () => {
  await withSlotDom(async (dom, root) => {
    const calls = [];
    const rows = [0, 1, 2, 3].map(index =>
      slot("a" + index, { status: "available", event_id: "ev id" }));
    const onAction = async operation => {
      calls.push(operation);
      return { ok: true, message: "変更完了" };
    };
    const view = React.createElement(MemoryRouter, null, React.createElement(SlotList, {
      eventId: "ev id", slots: rows, partGapMinutes: 15, parts: [], onAction,
    }));
    await React.act(async () => root.render(view));
    const findButton = text => [...dom.window.document.querySelectorAll("button")]
      .find(button => button.textContent.trim() === text);
    await React.act(async () => findButton("削除").click());
    assert.equal(calls.length, 0, "clicking a destructive row operation must only open confirmation");
    assert.ok(dom.window.document.querySelector('.manage-slot-list [role="alertdialog"]'));
    await React.act(async () => findButton("キャンセル").click());
    assert.equal(calls.length, 0);
    assert.equal(dom.window.document.querySelector('.manage-slot-list [role="alertdialog"]'), null);
    await React.act(async () => findButton("削除").click());
    await React.act(async () => findButton("実行する").click());
    assert.deepEqual(calls, [{ kind: "delete", slotId: "a0" }]);
    assert.match(dom.window.document.body.textContent, /変更完了/);

    const selectAll = dom.window.document.querySelector('input[aria-label="すべて選択"]');
    await React.act(async () => selectAll.click());
    assert.equal(selectAll.checked, true);
    assert.ok(findButton("空き枠を削除 (4)").disabled, "max-3 atomic boundary must disable bulk operation");
    assert.ok(findButton("ラベル変更").disabled);
    assert.equal(calls.length, 1, "disabled batch controls must not invoke writes");
  });
});

test("MIG-0722 U02b-2: filter and event changes discard stale selections and pending destructive actions", async () => {
  await withSlotDom(async (dom, root) => {
    let writes = 0;
    const onAction = async () => { writes++; return { ok: true }; };
    const a = slot("a", { event_id: "ev id", status: "available" });
    const b = slot("b", { event_id: "ev id", status: "reserved" });
    const renderList = (eventId, rows) => React.createElement(MemoryRouter, null,
      React.createElement(SlotList, {
        eventId, slots: rows, partGapMinutes: 15, parts: [], onAction,
      }));
    await React.act(async () => root.render(renderList("ev id", [a, b])));
    const checkbox = dom.window.document.querySelector('input[aria-label="枠 a を選択"]');
    assert.ok(checkbox);
    await React.act(async () => checkbox.click());
    assert.match(dom.window.document.body.textContent, /1件選択中/);
    const deleteButton = [...dom.window.document.querySelectorAll("button")]
      .find(button => button.textContent.trim() === "削除");
    await React.act(async () => deleteButton.click());
    assert.ok(dom.window.document.querySelector('.manage-slot-list [role="alertdialog"]'));

    // Simulate a status filter response reusing the same mounted component.
    await React.act(async () => root.render(renderList("ev id", [b])));
    assert.equal(dom.window.document.querySelector('.manage-slot-list [role="alertdialog"]'), null);
    assert.doesNotMatch(dom.window.document.body.textContent, /1件選択中/);
    await React.act(async () => root.render(renderList("ev id", [a, b])));
    const fresh = dom.window.document.querySelector('input[aria-label="枠 a を選択"]');
    assert.equal(fresh.checked, false, "previously selected row must stay unselected");

    await React.act(async () => fresh.click());
    assert.match(dom.window.document.body.textContent, /1件選択中/);
    await React.act(async () => root.render(renderList("another-event", [
      slot("a", { event_id: "another-event" }),
    ])));
    const other = dom.window.document.querySelector('input[aria-label="枠 a を選択"]');
    assert.equal(other.checked, false, "even matching row IDs do not carry selection across events");
    assert.equal(writes, 0);
  });
});

test("MIG-0722 U02b: old in-flight slot mutation must not display on a different event", async () => {
  for (const outcome of ["success", "reject"]) {
    await withSlotDom(async (dom, root) => {
      let settle;
      const calls = [];
      let changed = 0;
      const onAction = op => {
        calls.push(op);
        return new Promise((resolve, reject) => {
          settle = outcome === "success" ? resolve : reject;
        });
      };
      const view = (eventId, rows) => React.createElement(MemoryRouter, null,
        React.createElement(SlotList, {
          eventId, slots: rows, partGapMinutes: 15, parts: [], onAction,
          onChanged: () => { changed++; },
        }));
      const first = [slot("shared", { event_id: "old-event", status: "available" })];
      await React.act(async () => root.render(view("old-event", first)));
      const findButton = label => [...dom.window.document.querySelectorAll("button")]
        .find(button => button.textContent.trim() === label);
      await React.act(async () => findButton("削除").click());
      assert.ok(dom.window.document.querySelector('.manage-slot-list [role="alertdialog"]'));
      await React.act(async () => findButton("実行する").click());
      assert.deepEqual(calls, [{ kind: "delete", slotId: "shared" }]);
      assert.equal(changed, 0);
      const second = [slot("shared", { event_id: "new-event", status: "available" })];
      await React.act(async () => root.render(view("new-event", second)));
      assert.equal(dom.window.document.querySelector('.manage-slot-list [role="alertdialog"]'), null);
      await React.act(async () => {
        if (outcome === "success") settle({ ok: true, message: "OLD-SUCCESS" });
        else settle(new Error("OLD-ERROR"));
      });
      assert.doesNotMatch(dom.window.document.body.textContent, /OLD-SUCCESS|通信エラー/);
      assert.equal(changed, 0, "stale response cannot refresh another event");
      assert.ok(findButton("削除"), "new event controls remain available");
    });
  }
});

test("MIG-0722 U02b-5: A-B-A slot context generation rejects original mutation result", async () => {
  await withSlotDom(async (dom, root) => {
    const rowsA = [slot("shared", { event_id: "A", status: "available" })];
    const rowsB = [slot("shared", { event_id: "B", status: "available" })];
    let settle;
    let writes = 0, refreshes = 0;
    const onAction = () => {
      writes++;
      return new Promise(resolve => { settle = resolve; });
    };
    const onChanged = () => { refreshes++; };
    const renderList = (eventId, rows) => React.createElement(MemoryRouter, null,
      React.createElement(SlotList, {
        eventId, slots: rows, partGapMinutes: 15, parts: [], onAction, onChanged,
      }));
    const button = label => [...dom.window.document.querySelectorAll("button")]
      .find(el => el.textContent.trim() === label);
    await React.act(async () => root.render(renderList("A", rowsA)));
    await React.act(async () => button("削除").click());
    await React.act(async () => button("実行する").click());
    assert.equal(writes, 1);
    await React.act(async () => root.render(renderList("B", rowsB)));
    await React.act(async () => root.render(renderList("A", rowsA)));
    await React.act(async () => settle({ ok: true, message: "STALE-A" }));
    assert.equal(refreshes, 0);
    assert.doesNotMatch(dom.window.document.body.textContent, /STALE-A/);
    assert.equal(writes, 1);
  });
});

test("MIG-0722 U02b-7: unmount invalidates pending slot action response", async () => {
  await withSlotDom(async (dom, root) => {
    let settle;
    let refreshed = 0;
    const onAction = () => new Promise(resolve => { settle = resolve; });
    const rows = [slot("a", { event_id: "ev id", status: "available" })];
    await React.act(async () => root.render(React.createElement(MemoryRouter, null,
      React.createElement(SlotList, {
        eventId: "ev id", slots: rows, partGapMinutes: 15, parts: [], onAction,
        onChanged: () => { refreshed++; },
      }))));
    const click = label => [...dom.window.document.querySelectorAll("button")]
      .find(button => button.textContent.trim() === label).click();
    await React.act(async () => click("削除"));
    await React.act(async () => click("実行する"));
    assert.equal(typeof settle, "function", "write callback started");
    await React.act(async () => root.render(React.createElement("p", null, "離脱済み")));
    await React.act(async () => settle({ ok: true, message: "OLD-SUCCESS" }));
    assert.equal(refreshed, 0, "unmounted view must not refresh");
    assert.doesNotMatch(dom.window.document.body.textContent, /OLD-SUCCESS/);
  });
});

test("MIG-0722 U02b-8: permission-loss refetch hides previous private slots and actions", async () => {
  await withSlotDom(async (dom, root) => {
    let requests = 0;
    let replyRevoked;
    const fetchFn = async () => {
      requests++;
      if (requests === 1) {
        return new Response(JSON.stringify(data()), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Promise(resolve => { replyRevoked = resolve; });
    };
    const operations = [];
    const writeActions = {
      onGenerate: async () => ({ ok: true }),
      onClearAvailable: async () => ({ ok: true }),
      onAction: async operation => {
        operations.push(operation);
        return { ok: true, message: "成功" };
      },
    };
    await React.act(async () => root.render(React.createElement(MemoryRouter, null,
      React.createElement(EventSlots, {
        eventId: "ev id", fetchFn, writeActions,
      }))));
    // Response.json() is async; advance the event loop until React has
    // committed the first authorized read.
    for (let attempt = 0; attempt < 6 &&
         !dom.window.document.body.textContent.includes("User <name>"); attempt++) {
      await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    }
    assert.match(dom.window.document.body.textContent, /User <name>/);
    assert.ok(dom.window.document.querySelector(".manage-event-page-shell"));
    const findButton = label => [...dom.window.document.querySelectorAll("button")]
      .find(button => button.textContent.trim() === label);
    await React.act(async () => findButton("削除").click());
    await React.act(async () => findButton("実行する").click());
    assert.equal(operations.length, 1);
    assert.equal(requests, 2, "a successful injected action must trigger one re-fetch");
    assert.equal(typeof replyRevoked, "function", "revoked request must be held in flight");
    assert.match(dom.window.document.body.textContent, /枠を読み込み中/);
    assert.doesNotMatch(dom.window.document.body.textContent, /User <name>|枠を追加・一括編集/);
    assert.equal(dom.window.document.querySelector(".manage-event-page-shell"),null);
    await React.act(async () => replyRevoked(new Response(null, { status: 403 })));
    assert.match(dom.window.document.body.textContent, /権限がありません/);
    assert.doesNotMatch(dom.window.document.body.textContent, /User <name>|すべて選択|一括生成/);
    assert.equal(dom.window.document.querySelector(".manage-event-page-shell"),null);
  });
});

test("MIG-0722 U01: incomplete post-write readback hides private rows and controls until explicit fresh GET", async () => {
  await withSlotDom(async (dom, root) => {
    let reads = 0, writes = 0;
    const fetchFn = async () => {
      reads++;
      const headers = reads === 2
        ? { "content-type": "application/json", "content-range": "bytes 0-9/100" }
        : { "content-type": "application/json" };
      return new Response(JSON.stringify(data()), { status: 200, headers });
    };
    const writeActions = {
      onGenerate: async () => ({ ok: true }),
      onClearAvailable: async () => ({ ok: true }),
      onAction: async () => { writes++; return { ok: true, message: "PRIVATE_WRITE_RECEIPT" }; },
    };
    await React.act(async () => root.render(React.createElement(MemoryRouter, null,
      React.createElement(EventSlots, { eventId: "ev id", fetchFn, writeActions }))));
    const body = () => dom.window.document.body.textContent;
    const button = label => [...dom.window.document.querySelectorAll("button")]
      .find(b => b.textContent.trim() === label);
    const waitFor = async predicate => {
      for (let i = 0; i < 10 && !predicate(); i++) {
        await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
      }
      assert.ok(predicate());
    };
    await waitFor(() => body().includes("User <name>"));
    await React.act(async () => button("削除").click());
    await React.act(async () => button("実行する").click());
    await waitFor(() => body().includes("枠一覧を取得できませんでした"));
    assert.equal(writes, 1);
    assert.equal(reads, 2);
    assert.doesNotMatch(body(), /User <name>|PRIVATE_WRITE_RECEIPT|一括生成/);
    assert.equal(dom.window.document.querySelector(".manage-event-page-shell"), null);
    await React.act(async () => button("再読み込み").click());
    await waitFor(() => body().includes("User <name>"));
    assert.equal(reads, 3);
    assert.equal(writes, 1);
    assert.doesNotMatch(body(), /PRIVATE_WRITE_RECEIPT/);
  });
});

test("MIG-0722 U02b-9: submitted-slot capability revocation invalidates pending and in-flight results", async () => {
  await withSlotDom(async (dom, root) => {
    const slots = [slot("submitted", { status: "submitted", event_id: "ev id" })];
    const calls = [];
    let settle, changed = 0;
    const onAction = op => {
      calls.push(op);
      return new Promise(resolve => { settle = resolve; });
    };
    const onChanged = () => { changed++; };
    const view = permitted => React.createElement(MemoryRouter, null,
      React.createElement(SlotList, {
        eventId: "ev id", slots, partGapMinutes: 15, parts: [], onAction, onChanged,
        canManageSubmittedSlots: permitted,
      }));
    const button = label => [...dom.window.document.querySelectorAll("button")]
      .find(element => element.textContent.trim() === label);

    await React.act(async () => root.render(view(true)));
    assert.ok(button("強制解放"), "authorized event.slots staff has submitted actions");
    await React.act(async () => button("強制解放").click());
    assert.ok(dom.window.document.querySelector('.manage-slot-list [role="alertdialog"]'));
    await React.act(async () => root.render(view(false)));
    assert.equal(dom.window.document.querySelector('.manage-slot-list [role="alertdialog"]'), null,
      "revoking permission invalidates an unconfirmed destructive action");
    assert.equal(button("強制解放"), undefined);
    assert.equal(calls.length, 0, "unconfirmed operation was never issued");

    await React.act(async () => root.render(view(true)));
    await React.act(async () => button("強制解放").click());
    await React.act(async () => button("強制解放する").click());
    assert.deepEqual(calls, [{ kind: "force-release-submitted", slotId: "submitted" }]);
    assert.equal(typeof settle, "function");
    await React.act(async () => root.render(view(false)));
    await React.act(async () => settle({ ok: true, message: "OLD-PERMISSION-SUCCESS" }));
    assert.equal(changed, 0, "stale callback must not refresh a revoked context");
    assert.doesNotMatch(dom.window.document.body.textContent, /OLD-PERMISSION-SUCCESS/);
    assert.equal(button("強制解放"), undefined);
  });
});

test("MIG-0722 U02b-10: new list operations own their lock after event or capability rotation", async () => {
  for (const scenario of ["event", "A-B-A", "adapter", "capability"]) {
    for (const rejectOld of [false, true]) {
      await withSlotDom(async (dom, root) => {
        const rowsA = [
          slot("available", { event_id: "A", status: "available" }),
          slot("submitted", { event_id: "A", status: "submitted" }),
        ];
        const rowsB = [slot("available", { event_id: "B", status: "available" })];
        const calls = [];
        const pending = [];
        let refreshes = 0;
        const port = name => operation => {
          calls.push({ name, operation });
          return new Promise((resolve, reject) => pending.push({ resolve, reject }));
        };
        const a = port("A");
        const b = port("B");
        const onChanged = () => { refreshes++; };
        const view = (eventId, slots, onAction, permitted) => React.createElement(MemoryRouter, null,
          React.createElement(SlotList, {
            eventId, slots, partGapMinutes: 15, parts: [], onAction, onChanged,
            canManageSubmittedSlots: permitted,
          }));
        const button = label => [...dom.window.document.querySelectorAll("button")]
          .find(el => el.textContent.trim() === label);
        await React.act(async () => root.render(view("A", rowsA, a, true)));
        await React.act(async () => button(scenario === "capability" ? "強制解放" : "削除").click());
        await React.act(async () => button(scenario === "capability" ? "強制解放する" : "実行する").click());
        assert.equal(calls.length, 1);
        assert.equal(button("削除").disabled, true);

        if (scenario === "A-B-A") {
          await React.act(async () => root.render(view("B", rowsB, b, true)));
          await React.act(async () => root.render(view("A", rowsA, a, true)));
        } else if (scenario === "capability") {
          await React.act(async () => root.render(view("A", rowsA, a, false)));
          assert.equal(button("強制解放"), undefined, "revoked submitted controls stay hidden");
        } else if (scenario === "adapter") {
          await React.act(async () => root.render(view("A", rowsA, b, true)));
        } else {
          await React.act(async () => root.render(view("B", rowsB, b, true)));
        }
        assert.equal(button("削除").disabled, false, scenario + " must not inherit the old lock");
        await React.act(async () => button("削除").click());
        await React.act(async () => {
          const confirm = button("実行する");
          confirm.click();
          confirm.click();
        });
        assert.equal(calls.length, 2);
        assert.deepEqual(calls[1].operation, { kind: "delete", slotId: "available" });
        assert.equal(button("削除").disabled, true);
        await React.act(async () => {
          if (rejectOld) pending[0].reject(new Error("OLD-ERROR"));
          else pending[0].resolve({ ok: true, message: "OLD-SUCCESS" });
        });
        assert.equal(refreshes, 0);
        assert.doesNotMatch(dom.window.document.body.textContent, /OLD-SUCCESS|通信エラー/);
        assert.equal(button("削除").disabled, true, "old finally cannot unlock the new request");
        await React.act(async () => button("削除").click());
        assert.equal(calls.length, 2, "no duplicate or automatic retry");
        await React.act(async () => pending[1].resolve({ ok: true, message: "NEW-SUCCESS" }));
        assert.equal(refreshes, 1);
        assert.equal(button("削除").disabled, false);
        assert.match(dom.window.document.body.textContent, /NEW-SUCCESS/);
      });
    }
  }
});


test("MIG-0722 T04: resolved batch failure re-reads once and shows its message only after authorized GET", async () => {
  for (const status of [200, 401, 403, 404, 503]) {
    await withSlotDom(async (dom, root) => {
      const initial = data();
      const updated = data({ slots: initial.slots.map(row =>
        row.id === "s2" ? { ...row, display_name: "Fresh authorized holder" } : row) });
      const json = value => new Response(JSON.stringify(value), {
        status: 200, headers: { "content-type": "application/json" },
      });
      let reads = 0;
      let finishRead;
      const fetchFn = async () => {
        reads++;
        if (reads === 1 || reads === 3) return json(initial);
        return new Promise(resolve => { finishRead = resolve; });
      };
      const operations = [];
      const writes = {
        onGenerate: async () => ({ ok: true }),
        onClearAvailable: async () => ({ ok: true }),
        onAction: async operation => {
          operations.push(operation);
          return { ok: false, message: "DOMAIN-FAILURE: 枠の状態が変わりました。" };
        },
      };
      const view = actions => React.createElement(MemoryRouter, null,
        React.createElement(EventSlots, { eventId: "ev id", fetchFn, writeActions: actions }));
      const body = () => dom.window.document.body.textContent;
      const flushUntil = async predicate => {
        for (let i = 0; i < 10 && !predicate(); i++) {
          await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
        }
        assert.ok(predicate(), body());
      };
      const button = label => [...dom.window.document.querySelectorAll("button")]
        .find(element => element.textContent.trim() === label);

      await React.act(async () => root.render(view(writes)));
      await flushUntil(() => body().includes("User <name>"));
      await React.act(async () => dom.window.document.querySelector('input[aria-label="枠 s1 を選択"]').click());
      await React.act(async () => button("空き枠を削除 (1)").click());
      assert.equal(operations.length, 0, "confirmation precedes mutation");
      await React.act(async () => button("実行する").click());
      assert.deepEqual(operations, [{ kind: "batch-delete", slotIds: ["s1"] }]);
      assert.equal(reads, 2, "resolved domain failure must re-read exactly once");
      assert.match(body(), /枠を読み込み中/);
      assert.doesNotMatch(body(), /User <name>|DOMAIN-FAILURE|一括生成/);

      await React.act(async () => finishRead(status === 200 ? json(updated) : new Response(null, { status })));
      await flushUntil(() => !body().includes("枠を読み込み中"));
      assert.equal(reads, 2);
      if (status === 200) {
        assert.match(body(), /Fresh authorized holder/);
        assert.doesNotMatch(body(), /User <name>/);
        assert.equal([...dom.window.document.querySelectorAll('[role="alert"]')]
          .filter(node => node.textContent.includes("DOMAIN-FAILURE")).length, 1);
        assert.equal(button("削除").disabled, false);
        // Rotating a write port on the same event invalidates old feedback.
        await React.act(async () => root.render(view({ ...writes, onAction: async () => ({ ok: true }) })));
        assert.doesNotMatch(body(), /DOMAIN-FAILURE/);
        await React.act(async () => root.render(view(writes)));
        assert.doesNotMatch(body(), /DOMAIN-FAILURE/, "A-B-A cannot revive old feedback");
      } else {
        assert.doesNotMatch(body(), /User <name>|Fresh authorized holder|DOMAIN-FAILURE|一括生成|すべて選択/);
        if (status === 503) {
          await React.act(async () => button("再読み込み").click());
          await flushUntil(() => body().includes("User <name>"));
          assert.equal(reads, 3);
          assert.doesNotMatch(body(), /DOMAIN-FAILURE/, "manual retry cannot replay an old receipt");
        }
      }
      assert.equal(operations.length, 1, "never retry a mutation automatically");
    });
  }
});

test("MIG-0722 T04: rejected or malformed receipt requires authorized readback before another write", async () => {
  for (const receipt of ["throw", null, {ok:"true"}, {ok:true,created:-1},
    {ok:true,pendingPublicReflection:"yes"}, {ok:false,created:1},
    {ok:false,pendingPublicReflection:true}]) {
  await withSlotDom(async (dom, root) => {
    let reads = 0;
    let writes = 0;
    const fetchFn = async () => {
      reads++;
      return new Response(JSON.stringify(data()), {
        status: 200, headers: { "content-type": "application/json" },
      });
    };
    const writeActions = {
      onGenerate: async () => ({ ok: true }),
      onClearAvailable: async () => ({ ok: true }),
      onAction: async () => {
        writes++;
        if (receipt === "throw") throw new Error("transport rejected");
        return receipt;
      },
    };
    await React.act(async () => root.render(React.createElement(MemoryRouter, null,
      React.createElement(EventSlots, { eventId: "ev id", fetchFn, writeActions }))));
    for (let i = 0; i < 10 && !dom.window.document.body.textContent.includes("User <name>"); i++) {
      await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    }
    const button = label => [...dom.window.document.querySelectorAll("button")]
      .find(element => element.textContent.trim() === label);
    await React.act(async () => button("削除").click());
    await React.act(async () => button("実行する").click());
    assert.equal(writes, 1);
    for (let i = 0; i < 10 && !button("削除"); i++) {
      await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
    }
    assert.equal(reads, 2, "unknown result retires the snapshot, unlike CURRENT catch");
    assert.match(dom.window.document.body.textContent, /結果を確認できないため、再取得した枠の状態を確認/);
    assert.doesNotMatch(dom.window.document.body.textContent, /枠を更新しました。/);
    assert.equal(button("削除").disabled, false);
    assert.equal(writes, 1, "never replay the unknown operation");
  });
  }
});


test("MIG-0722 U02b-12: stale same-event list/batch receipts invalidate only the current authorized view", async () => {
  for (const scenario of [
    { oldKind: "list", navigation: "rotate", order: "new-first" },
    { oldKind: "batch", navigation: "roundtrip", order: "new-first" },
    { oldKind: "list", navigation: "rotate", order: "old-first" },
    { oldKind: "batch", navigation: "rotate", order: "old-first-reject" },
    { oldKind: "list", navigation: "other", order: "old-first" },
    { oldKind: "batch", navigation: "rotate", order: "new-first", deny: true },
  ]) {
    await withSlotDom(async (dom, root) => {
      const initial = data();
      let oldCommitted = false;
      let newCommitted = false;
      let deny = false;
      const reads = [];
      const fetchFn = async path => {
        const eventId = decodeURIComponent(path.split("/")[4]);
        reads.push(eventId);
        if (deny && eventId === "ev id") return new Response(null, { status: 403 });
        const slots = initial.slots
          .filter(row => eventId !== "ev id" || !oldCommitted || row.id !== "s1")
          .map(row => ({ ...row, event_id: eventId,
            ...(eventId === "ev id" && newCommitted && row.id === "s2" ?
              { status: "available", display_name: null, reserved_x_id_snapshot: null,
                discord_display_name: null, discord_id: null } : {}) }));
        const counts = { available: 0, reserved: 0, submitted: 0 };
        for (const row of slots) counts[row.status]++;
        return new Response(JSON.stringify(data({
          event: { ...initial.event, id: eventId, title: eventId === "other" ? "Other event" : "Event A" },
          slots, counts, total: slots.length,
        })), { status: 200, headers: { "content-type": "application/json" } });
      };
      let oldResolve, newResolve, newReject;
      const calls = [];
      const oldPort = () => {
        calls.push("old");
        return new Promise(resolve => { oldResolve = resolve; });
      };
      const nextPort = () => {
        calls.push("new");
        return new Promise((resolve, reject) => { newResolve = resolve; newReject = reject; });
      };
      const oldWrites = {
        onGenerate: async () => ({ ok: true }),
        onClearAvailable: oldPort,
        onAction: oldPort,
      };
      const newWrites = { ...oldWrites, onAction: nextPort };
      const view = (eventId, writeActions) => React.createElement(MemoryRouter, null,
        React.createElement(EventSlots, { eventId, fetchFn, writeActions }));
      const body = () => dom.window.document.body.textContent;
      const button = label => [...dom.window.document.querySelectorAll("button")]
        .find(element => element.textContent.trim() === label);
      const row = id => dom.window.document.querySelector('input[aria-label="枠 ' + id + ' を選択"]');
      const waitFor = async predicate => {
        for (let i = 0; i < 10 && !predicate(); i++) {
          await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
        }
        assert.ok(predicate(), JSON.stringify(scenario) + " " + body());
      };
      await React.act(async () => root.render(view("ev id", oldWrites)));
      await waitFor(() => body().includes("Event A"));
      if (scenario.oldKind === "list") {
        await React.act(async () => button("削除").click());
        await React.act(async () => button("実行する").click());
      } else {
        await React.act(async () => button("空き枠を全削除").click());
        await React.act(async () => button("全削除する").click());
      }
      assert.deepEqual(calls, ["old"]);
      if (scenario.navigation !== "rotate") {
        await React.act(async () => root.render(view("other", newWrites)));
        await waitFor(() => body().includes("Other event"));
        if (scenario.navigation === "other") {
          const before = reads.length;
          oldCommitted = true;
          await React.act(async () => oldResolve({ ok: true, message: "OBSOLETE-RECEIPT" }));
          assert.equal(reads.length, before, "unrelated event must not refetch");
          assert.match(body(), /Other event/);
          assert.doesNotMatch(body(), /OBSOLETE-RECEIPT/);
          assert.deepEqual(calls, ["old"]);
          return;
        }
      }
      await React.act(async () => root.render(view("ev id", newWrites)));
      await waitFor(() => body().includes("Event A") && row("s1") !== null);
      const before = reads.length;
      await React.act(async () => button("解放").click());
      await React.act(async () => button("実行する").click());
      assert.deepEqual(calls, ["old", "new"]);
      assert.equal(button("解放").disabled, true);
      if (scenario.order === "new-first") {
        newCommitted = true;
        await React.act(async () => newResolve({ ok: true, message: "NEW-RECEIPT" }));
        await waitFor(() => reads.length === before + 1 && row("s1") !== null &&
          !body().includes("User <name>"));
        assert.match(body(), /NEW-RECEIPT/, "current receipt survives authorized refresh");
        deny = Boolean(scenario.deny);
        oldCommitted = true;
        await React.act(async () => oldResolve({ ok: true, message: "OBSOLETE-RECEIPT" }));
        await waitFor(() => reads.length === before + 2 && !body().includes("枠を読み込み中"));
        assert.equal(row("s1"), null);
        if (deny) {
          assert.match(body(), /権限がありません/);
          assert.doesNotMatch(body(), /Event A|すべて選択|一括生成|NEW-RECEIPT/);
        } else {
          assert.match(body(), /Event A/);
          assert.match(body(), /NEW-RECEIPT/, "stale invalidation does not replace current receipt");
          assert.doesNotMatch(body(), /User <name>/);
        }
      } else {
        oldCommitted = true;
        await React.act(async () => oldResolve({ ok: true, message: "OBSOLETE-RECEIPT" }));
        assert.equal(reads.length, before, "stale settlement must not unmount a pending new write");
        assert.equal(button("解放").disabled, true);
        await React.act(async () => button("解放").click());
        assert.deepEqual(calls, ["old", "new"]);
        if (scenario.order === "old-first-reject") {
          await React.act(async () => newReject(new Error("transport")));
        } else {
          newCommitted = true;
          await React.act(async () => newResolve({ ok: true }));
        }
        await waitFor(() => reads.length === before + 1 && row("s1") === null &&
          body().includes("Event A"));
        if (scenario.order === "old-first-reject") {
          assert.match(body(), /枠操作中に通信エラー/);
          assert.match(body(), /User <name>/);
        }
      }
      assert.doesNotMatch(body(), /OBSOLETE-RECEIPT/);
      assert.deepEqual(calls, ["old", "new"], "no automatic replay");
    });
  }
});


test("MIG-0722 U02b-12: authorized success receipts survive the refresh for all four UI action families", async () => {
  const cases = [
    ...["single", "batch", "generate", "clear"].flatMap(kind =>
      [false, true].map(pending => ({ kind, pending, status: 200 }))),
    { kind: "single", pending: true, status: 401 },
    { kind: "batch", pending: true, status: 403 },
    { kind: "generate", pending: true, status: 404 },
    { kind: "clear", pending: true, status: 503 },
  ];
  for (const { kind, pending, status } of cases) {
    await withSlotDom(async (dom, root) => {
      const previousFormData = Object.getOwnPropertyDescriptor(globalThis, "FormData");
      Object.defineProperty(globalThis, "FormData", {
        configurable: true, writable: true, value: dom.window.FormData,
      });
      try {
        const initial = data();
        const fresh = data({ slots: initial.slots.map(row =>
          row.id === "s2" ? { ...row, display_name: "Fresh holder" } : row) });
        const json = value => new Response(JSON.stringify(value), {
          status: 200, headers: { "content-type": "application/json" },
        });
        let reads = 0;
        let resolveRead;
        const fetchFn = async () => {
          reads++;
          if (reads === 1 || reads === 3) return json(initial);
          return new Promise(resolve => { resolveRead = resolve; });
        };
        const calls = [];
        const message = kind === "generate" ? "7 件の枠を生成しました。"
          : kind === "clear" ? "3 件の空き枠を削除しました。" : "SUCCESS-" + kind;
        const settle = (action, input) => {
          calls.push({ action, input });
          return Promise.resolve({ ok: true, pendingPublicReflection: pending,
            ...(kind === "generate" ? { created: 7 } :
              kind === "clear" ? { created: 3 } : { message }) });
        };
        const writes = {
          onGenerate: request => settle("generate", request),
          onClearAvailable: () => settle("clear"),
          onAction: operation => settle("list", operation),
        };
        const view = actions => React.createElement(MemoryRouter, null,
          React.createElement(EventSlots, { eventId: "ev id", fetchFn, writeActions: actions }));
        const body = () => dom.window.document.body.textContent;
        const button = label => [...dom.window.document.querySelectorAll("button")]
          .find(node => node.textContent.trim() === label);
        const waitFor = async predicate => {
          for (let i = 0; i < 10 && !predicate(); i++) {
            await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
          }
          assert.ok(predicate(), kind + " " + status + " " + body());
        };
        await React.act(async () => root.render(view(writes)));
        await waitFor(() => body().includes("User <name>"));
        if (kind === "generate") {
          await React.act(async () => button("時間なし").click());
          const form = dom.window.document.querySelector('form[aria-label="枠の一括生成"]');
          form.querySelector('[name="count"]').value = "7";
          await React.act(async () => form.dispatchEvent(new dom.window.Event("submit", {
            bubbles: true, cancelable: true,
          })));
          assert.deepEqual(calls, [{ action: "generate",
            input: { mode: "count", count: 7, label_prefix: "No.", start_index: 1 } }]);
        } else if (kind === "clear") {
          await React.act(async () => button("空き枠を全削除").click());
          assert.equal(calls.length, 0);
          await React.act(async () => button("全削除する").click());
          assert.deepEqual(calls, [{ action: "clear", input: undefined }]);
        } else {
          if (kind === "batch") {
            await React.act(async () => dom.window.document.querySelector('input[aria-label="枠 s1 を選択"]').click());
            await React.act(async () => button("空き枠を削除 (1)").click());
          } else {
            await React.act(async () => button("削除").click());
          }
          assert.equal(calls.length, 0);
          await React.act(async () => button("実行する").click());
          assert.deepEqual(calls, [{ action: "list", input: kind === "batch"
            ? { kind: "batch-delete", slotIds: ["s1"] } : { kind: "delete", slotId: "s1" } }]);
        }
        assert.equal(reads, 2);
        assert.match(body(), /枠を読み込み中/);
        assert.ok(!body().includes(message));
        assert.doesNotMatch(body(), /User <name>|公開画面への反映は処理中/);
        await React.act(async () => resolveRead(status === 200 ? json(fresh) : new Response(null, { status })));
        await waitFor(() => !body().includes("枠を読み込み中"));
        if (status === 200) {
          assert.match(body(), /Fresh holder/);
          const receipts = [...dom.window.document.querySelectorAll('[role="status"]')]
            .filter(node => node.textContent.includes(message));
          assert.equal(receipts.length, 1);
          assert.equal(receipts[0].textContent.trim(),
            message + (pending ? " 公開画面への反映は処理中です。" : ""));
          await React.act(async () => root.render(view({ ...writes, onAction: async () => ({ ok: true }) })));
          assert.ok(!body().includes(message), "port rotation drops old receipt");
          await React.act(async () => root.render(view(writes)));
          assert.ok(!body().includes(message), "A-B-A cannot revive old receipt");
        } else {
          assert.ok(!body().includes(message));
          assert.doesNotMatch(body(), /Fresh holder|User <name>|公開画面への反映は処理中|すべて選択/);
          if (status === 503) {
            await React.act(async () => button("再読み込み").click());
            await waitFor(() => body().includes("User <name>"));
            assert.equal(reads, 3);
            assert.ok(!body().includes(message));
          }
        }
        assert.equal(calls.length, 1, "never replay a mutation");
      } finally {
        if (previousFormData) Object.defineProperty(globalThis, "FormData", previousFormData);
        else delete globalThis.FormData;
      }
    });
  }
});


test("MIG-0722 U02b-12: shared snapshot dispatch gate serializes list and batch writes", async () => {
  for (const first of ["list", "batch"]) {
    for (const outcome of ["success", "failure", "rejection"]) {
      await withSlotDom(async (dom, root) => {
        let reads = 0;
        let finishRead;
        const json = () => new Response(JSON.stringify(data()), {
          status: 200, headers: { "content-type": "application/json" },
        });
        const fetchFn = async () => {
          reads++;
          if (reads === 1) return json();
          return new Promise(resolve => { finishRead = resolve; });
        };
        const calls = [];
        let settle, reject;
        const port = family => () => {
          calls.push(family);
          return new Promise((resolve, fail) => { settle = resolve; reject = fail; });
        };
        const writeActions = {
          onGenerate: port("generate"), onClearAvailable: port("batch"), onAction: port("list"),
        };
        const button = label => [...dom.window.document.querySelectorAll("button")]
          .find(node => node.textContent.trim() === label);
        const body = () => dom.window.document.body.textContent;
        const waitFor = async predicate => {
          for (let i = 0; i < 10 && !predicate(); i++) {
            await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
          }
          assert.ok(predicate(), first + " " + outcome + " " + body());
        };
        await React.act(async () => root.render(React.createElement(MemoryRouter, null,
          React.createElement(EventSlots, { eventId: "ev id", fetchFn, writeActions }))));
        await waitFor(() => body().includes("User <name>"));
        // Prepare both confirmations before any dispatch. The second click is
        // deliberately in the same React batch, before disabled props commit.
        await React.act(async () => button("削除").click());
        await React.act(async () => button("空き枠を全削除").click());
        const listConfirm = button("実行する");
        const batchConfirm = button("全削除する");
        assert.ok(listConfirm && batchConfirm);
        await React.act(async () => {
          (first === "list" ? listConfirm : batchConfirm).click();
          (first === "list" ? batchConfirm : listConfirm).click();
        });
        assert.deepEqual(calls, [first], "only the first same-turn operation may dispatch");
        assert.equal(reads, 1);
        assert.equal(button("削除").disabled, true);
        assert.equal(button("空き枠を全削除").disabled, true);
        assert.equal(button("解放").disabled, true);
        assert.equal((first === "list" ? batchConfirm : listConfirm).disabled, true);
        await React.act(async () => {
          button("削除").click();
          button("空き枠を全削除").click();
        });
        assert.deepEqual(calls, [first], "hanging first write fences all competing controls");

        const message = outcome === "rejection"
          ? "枠操作中に通信エラーが発生しました。結果を確認できないため、再取得した枠の状態を確認してください。"
          : "FIRST-" + first + "-" + outcome;
        if (outcome === "rejection") {
          await React.act(async () => reject(new Error("transport")));
        } else {
          await React.act(async () => settle({ ok: outcome === "success", message,
            pendingPublicReflection: outcome === "success" }));
        }
        const shouldRefresh = outcome !== "failure" || first === "list";
        if (shouldRefresh) {
          assert.equal(reads, 2);
          assert.match(body(), /枠を読み込み中/);
          assert.doesNotMatch(body(), /User <name>|FIRST-/);
          await React.act(async () => finishRead(json()));
          await waitFor(() => body().includes(message));
          const receipts = [...dom.window.document.querySelectorAll('[role="alert"], [role="status"]')]
            .filter(node => node.textContent.includes(message));
          assert.equal(receipts.length, 1);
          assert.equal(receipts[0].textContent.trim(), message +
            (outcome === "success" ? " 公開画面への反映は処理中です。" : ""));
        } else {
          assert.equal(reads, 1, "definite batch domain failure retains CURRENT no-refresh behavior");
          assert.match(body(), /FIRST-batch-failure/);
        }
        assert.equal(button("削除").disabled, false);
        assert.equal(button("空き枠を全削除").disabled, false);
        assert.deepEqual(calls, [first]);
        // The other family can start explicitly after the authorized refresh
        // (or a non-refresh failure); its receipt cannot be overwritten by
        // the first operation's already settled callback.
        const second = first === "list" ? "batch" : "list";
        if (second === "batch") {
          await React.act(async () => button("空き枠を全削除").click());
          await React.act(async () => button("全削除する").click());
        } else {
          await React.act(async () => button("削除").click());
          await React.act(async () => button("実行する").click());
        }
        assert.deepEqual(calls, [first, second]);
        await React.act(async () => reject(new Error("second transport")));
        assert.deepEqual(calls, [first, second], "no automatic replay");
        if (shouldRefresh) assert.ok(!body().includes(message), "new operation clears prior refreshed receipt");
      });
    }
  }
});


test("MIG-0722 U02b: submitted release confirmation preserves CURRENT group-impact warnings", async () => {
  const releaseText = "枠の確保状態は維持したまま、現在提出されている作品を枠から外します。利用者はこの枠へ別の作品を再度提出できます。";
  const groupText = "同じ提出グループの連続枠もまとめて未提出状態へ戻します。";
  const forceText = "作品は削除せず、提出済み枠との紐付けだけを解除して空き状態に戻します。連続枠の場合は同じ提出グループをまとめて解放します。";
  for (const kind of ["release-submitted-video", "force-release-submitted"]) {
    for (const grouped of [false, true]) {
      await withSlotDom(async (dom, root) => {
        const calls = [];
        const rows = [
          slot("other", { status: "submitted", reservation_group_id: "other-group" }),
          slot("target", { status: "submitted", reservation_group_id: grouped ? "target-group" : null }),
        ];
        const onAction = async operation => { calls.push(operation); return { ok: true }; };
        const view = React.createElement(MemoryRouter, null, React.createElement(SlotList, {
          eventId: "ev id", slots: rows, partGapMinutes: 15, parts: [],
          onAction, canManageSubmittedSlots: true,
        }));
        await React.act(async () => root.render(view));
        const doc = dom.window.document;
        const label = kind === "release-submitted-video" ? "作品のみ解放" : "強制解放";
        const row = [...doc.querySelectorAll("tbody tr")][1];
        const action = [...row.querySelectorAll("button")].find(button => button.textContent.trim() === label);
        const dialog = () => doc.querySelector('.manage-slot-list [role="alertdialog"]');
        const button = text => [...dialog().querySelectorAll("button")]
          .find(element => element.textContent.trim() === text);
        const expected = kind === "release-submitted-video"
          ? releaseText + (grouped ? groupText : "") : forceText;
        const expectedTitle = kind === "release-submitted-video"
          ? "作品の提出を解除しますか？" : "提出済み枠を強制解放しますか？";
        const confirmLabel = kind === "release-submitted-video" ? "作品のみ解放" : "強制解放する";
        const verifyDialog = () => {
          const modal = dialog();
          assert.ok(modal);
          assert.equal(modal.getAttribute("aria-modal"), "true");
          assert.equal(doc.getElementById(modal.getAttribute("aria-labelledby")).textContent, expectedTitle);
          assert.equal(doc.getElementById(modal.getAttribute("aria-describedby")).textContent, expected);
          assert.ok(button(confirmLabel).classList.contains("fn-btn-danger"));
        };

        await React.act(async () => action.click());
        verifyDialog();
        assert.deepEqual(calls, [], "opening a confirmation never dispatches");
        await React.act(async () => button("キャンセル").click());
        assert.equal(dialog(), null);
        assert.deepEqual(calls, [], "cancel never dispatches");

        await React.act(async () => action.click());
        verifyDialog();
        await React.act(async () => button(confirmLabel).click());
        assert.deepEqual(calls, [{ kind, slotId: "target" }]);
        assert.equal(dialog(), null);
      });
    }
  }
});


test("MIG-0722 U02b: shared slot confirmation uses CURRENT danger dialog and cancels on Escape or backdrop", async () => {
  await withSlotDom(async (dom, root) => {
    const calls = [];
    const rows = [slot("a")];
    const onAction = async operation => { calls.push(operation); return { ok: true }; };
    const view = writeBlocked => React.createElement(MemoryRouter, null,
      React.createElement(SlotList, { eventId: "ev id", slots: rows, partGapMinutes: 15,
        parts: [], onAction, writeBlocked }));
    const doc = dom.window.document;
    const modal = () => doc.querySelector('.manage-slot-list [role="alertdialog"]');
    const clickDelete = () => [...doc.querySelectorAll("button")]
      .find(element => element.textContent.trim() === "削除").click();
    const escape = () => doc.dispatchEvent(new dom.window.KeyboardEvent("keydown", {
      key: "Escape", bubbles: true,
    }));
    const backdrop = () => doc.querySelector(".manage-slot-list .confirm-backdrop");
    await React.act(async () => root.render(view(false)));

    for (const cancel of [escape, () => backdrop().click()]) {
      await React.act(async () => clickDelete());
      const dialog = modal();
      assert.ok(dialog);
      assert.equal(dialog.getAttribute("aria-modal"), "true");
      assert.equal(doc.getElementById(dialog.getAttribute("aria-labelledby")).textContent, "枠操作を実行しますか？");
      assert.equal(doc.getElementById(dialog.getAttribute("aria-describedby")).textContent, "選択した枠の状態を変更します。");
      const confirm = dialog.querySelector("button.fn-btn-danger");
      assert.ok(confirm);
      assert.equal(confirm.textContent, "実行する");
      assert.equal(doc.activeElement, confirm);
      await React.act(async () => dialog.click());
      assert.equal(modal(), dialog, "click inside does not dismiss");
      await React.act(async () => cancel());
      assert.equal(modal(), null);
      assert.deepEqual(calls, []);
    }

    await React.act(async () => clickDelete());
    await React.act(async () => root.render(view(true)));
    const blocked = modal();
    assert.ok(blocked);
    const buttons = [...blocked.querySelectorAll("button")];
    assert.equal(buttons.length, 2);
    assert.ok(buttons.every(button => button.disabled));
    await React.act(async () => { escape(); backdrop().click(); buttons.forEach(button => button.click()); });
    assert.equal(modal(), blocked, "busy confirmation cannot dismiss or dispatch");
    assert.deepEqual(calls, []);
    await React.act(async () => root.render(view(false)));
    await React.act(async () => escape());
    assert.equal(modal(), null);
    assert.deepEqual(calls, []);

    await React.act(async () => clickDelete());
    await React.act(async () => modal().querySelector("button.fn-btn-danger").click());
    assert.deepEqual(calls, [{ kind: "delete", slotId: "a" }]);
    assert.equal(modal(), null);
  });
});


test("MIG-0722 U02a D-17-7: 500-row cap retains CURRENT description without a new truncation notice", () => {
  for (const { total, shown, filter, counts } of [
    { total: 499, shown: 499, filter: "all", counts: { available: 499, reserved: 0, submitted: 0 } },
    { total: 500, shown: 500, filter: "all", counts: { available: 500, reserved: 0, submitted: 0 } },
    { total: 501, shown: 500, filter: "all", counts: { available: 501, reserved: 0, submitted: 0 } },
    { total: 700, shown: 500, filter: "reserved", counts: { available: 200, reserved: 500, submitted: 0 } },
  ]) {
    const slots = Array.from({ length: shown }, (_, i) => slot("cap-" + i, {
      status: filter === "reserved" ? "reserved" : "available",
      start_time: 1700000000 + i, sort_order: i,
    }));
    const html = render(React.createElement(EventSlotsView, {
      eventId: "ev id", status: filter, data: data({
        total, counts, slots, statusFilter: filter, atLimit: shown === 500,
      }),
    }));
    assert.ok(html.includes(`枠管理 — 全${total}件中、最大500件を表示`));
    assert.ok(html.includes(`枠一覧 (${shown})`));
    const tbody = html.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0];
    assert.ok(tbody, "slot table must render");
    assert.equal((tbody.match(/<tr(?:\s|>)/g) ?? []).length, shown);
    assert.equal((html.match(/manage-slot-stat-value/g) ?? []).length, 4);
    assert.doesNotMatch(html, /最大500件まで表示しています|条件を絞り込んでください/);
  }
});

test("MIG-0722 U02a: CURRENT zero-total empty state is distinct from an empty filter", () => {
  let invoked = 0;
  const call = async () => { invoked++; return { ok: true }; };
  const complete = { onGenerate: call, onClearAvailable: call, onAction: call };
  for (const status of ["all", "available", "reserved", "submitted"]) {
    for (const writeActions of [undefined, { onAction: call }, complete]) {
      const html = render(React.createElement(EventSlotsView, {
        eventId: "ev id", status, writeActions,
        data: data({ statusFilter: status, total: 0, slots: [],
          counts: { available: 0, reserved: 0, submitted: 0 } }),
      }));
      const dom = new JSDOM(html);
      try {
        const doc = dom.window.document;
        const section = doc.querySelector('section[aria-label="枠一覧"]');
        assert.ok(section);
        assert.match(section.textContent, /枠一覧 \(0\)/);
        const empty = section.querySelector(".fn-empty-state.empty-tone-warning");
        assert.ok(empty);
        assert.equal(empty.querySelector(".empty-title")?.textContent, "枠はまだありません");
        assert.equal(empty.querySelector(".empty-description")?.textContent,
          writeActions === complete ? "上のフォームから作成してください。" : "枠の追加機能は移行中です。");
        const back = empty.querySelector("a.fn-btn-ghost");
        assert.equal(back?.getAttribute("href"), "/manage/events/ev%20id");
        assert.equal(back?.textContent, "イベント概要へ");
        assert.equal(Boolean(doc.querySelector('section[aria-label="枠を追加・一括編集"]')),
          writeActions === complete);
        assert.equal(section.querySelector("table"), null);
        assert.equal(section.querySelector("button"), null);
      } finally {
        dom.window.close();
      }
    }
  }
  for (const writeActions of [undefined, complete]) {
    const html = render(React.createElement(EventSlotsView, {
      eventId: "ev id", status: "available", writeActions,
      data: data({ statusFilter: "available", total: 3, slots: [],
        counts: { available: 0, reserved: 2, submitted: 1 } }),
    }));
    const dom = new JSDOM(html);
    try {
      const section = dom.window.document.querySelector('section[aria-label="枠一覧"]');
      assert.ok(section);
      assert.match(section.textContent, /枠一覧 \(0\)/);
      assert.match(section.textContent, /枠はまだありません。/);
      assert.equal(section.querySelector(".fn-empty-state"), null);
      assert.doesNotMatch(section.textContent, /上のフォームから作成してください|枠の追加機能は移行中/);
    } finally {
      dom.window.close();
    }
  }
  assert.equal(invoked, 0, "render must not dispatch any write");
});

test("MIG-0722 U03a-4: form and list callbacks pass through one canonical intent snapshot", async () => {
  const calls = [];
  const actions = {
    onGenerate: async body => { calls.push({ kind: "generate", body }); return { ok: true, created: 3 }; },
    onClearAvailable: async () => { calls.push({ kind: "clear" }); return { ok: true }; },
    onAction: async operation => { calls.push({ kind: "list", operation }); return { ok: true }; },
    canManageSubmittedSlots: true,
  };
  const bound = bindSlotWriteIntents("ev1", actions);
  assert.equal(bound.canManageSubmittedSlots, true);

  assert.deepEqual(await bound.onGenerate({
    mode: "count", count: 3, start_index: 0, label_prefix: " No. ",
  }), { ok: true, created: 3 });
  assert.deepEqual(calls[0], {
    kind: "generate",
    body: { mode: "count", count: 3, start_index: 0, label_prefix: "No." },
  }, "generation callback receives the planner's single-read normalized body");

  assert.deepEqual(await bound.onClearAvailable(), { ok: true });
  assert.deepEqual(calls[1], { kind: "clear" });

  assert.deepEqual(await bound.onAction({
    kind: "batch-label", slotIds: ["slot-a", "slot-b"], label: "  Label  ",
  }), { ok: true });
  assert.deepEqual(calls[2], {
    kind: "list",
    operation: { kind: "batch-label", slotIds: ["slot-a", "slot-b"], label: "Label" },
  }, "list callback receives a fresh operation rebuilt from the validated intent");

  const invalid = bindSlotWriteIntents("ev/1", actions);
  for (const result of [
    await invalid.onGenerate({ mode: "count", count: 3, start_index: 1, label_prefix: "No." }),
    await invalid.onClearAvailable(),
    await invalid.onAction({ kind: "release", slotId: "slot-a" }),
  ]) {
    assert.deepEqual(result, { ok: false, message: "枠操作の入力を確認してください。" });
  }
  assert.deepEqual(await bound.onAction({ kind: "release", slotId: "slot/a" }),
    { ok: false, message: "枠操作の入力を確認してください。" });
  assert.equal(calls.length, 3, "invalid event/slot targets never reach any adapter");
});

test("MIG-0722 U02b: display-only legacy slot IDs cannot select or dispatch a different row", async () => {
  const bad = [" a ", "a ", " a", "", ".", "..", "a/b", "a\\b", "a\0b", "\ud800"];
  const cases = ["available", "reserved", "submitted"];
  const calls = [];
  const actions = { onGenerate: async () => ({ ok: true }), onClearAvailable: async () => ({ ok: true }),
    onAction: async operation => { calls.push(operation); return { ok: true }; }, canManageSubmittedSlots: true };
  const bound = bindSlotWriteIntents("ev1", actions);
  for (const status of cases) {
    const rows = [slot("a", { event_id: "ev1", status }), ...bad.map((id, i) =>
      slot(id, { event_id: "ev1", status, slot_label: "Legacy " + i }))];
    const singleKind = status === "available" ? "delete" : status === "reserved" ? "release" : "force-release-submitted";
    const batchKind = status === "available" ? "batch-delete" : status === "reserved" ? "batch-release" : "batch-label";
    const op = slotIds => ({ kind: batchKind, slotIds, ...(batchKind === "batch-label" ? { label: "Label" } : {}) });
    for (const id of bad) {
      assert.equal(validateSlotListOperation(rows, "ev1", { kind: singleKind, slotId: id }, true), false);
      assert.equal(validateSlotListOperation(rows, "ev1", op([id]), true), false);
      assert.equal(validateSlotListOperation(rows, "ev1", op(["a", id]), true), false);
      assert.equal((await bound.onAction(op([id]))).ok, false);
    }
    assert.equal(validateSlotListOperation(rows, "ev1", { kind: singleKind, slotId: "a" }, true), true);
    assert.equal(validateSlotListOperation(rows, "ev1", op(["a"]), true), true);
  }
  assert.equal(calls.length, 0);
  await withSlotDom(async (dom, root) => {
    const rows = [slot("a", { event_id: "ev1", slot_label: "Exact" }),
      slot(" a ", { event_id: "ev1", slot_label: "Legacy alias" }),
      slot("bad/id", { event_id: "ev1", slot_label: "Legacy slash" }),
      slot("other", { event_id: "ev2", slot_label: "Foreign" })];
    await React.act(async () => root.render(React.createElement(MemoryRouter, null,
      React.createElement(SlotList, { eventId: "ev1", slots: rows, partGapMinutes: 15,
        parts: [], onAction: bound.onAction }))));
    const doc = dom.window.document;
    const rendered = [...doc.querySelectorAll("tbody tr")];
    assert.equal(rendered.length, rows.length, "invalid targets remain readable");
    assert.match(rendered[1].textContent, /Legacy alias/);
    for (const tr of rendered.slice(1)) {
      assert.equal(tr.querySelector('input[type="checkbox"]').disabled, true);
      assert.equal(tr.querySelector("button").disabled, true);
    }
    const findButton = text => [...doc.querySelectorAll("button")].find(b => b.textContent.trim() === text);
    await React.act(async () => rendered[1].querySelector("button").click());
    assert.equal(doc.querySelector('[role="alertdialog"]'), null);
    await React.act(async () => doc.querySelector('input[aria-label="すべて選択"]').click());
    assert.equal(doc.querySelectorAll('tbody input:checked').length, 1);
    assert.match(doc.body.textContent, /1件選択中/);
    await React.act(async () => findButton("空き枠を削除 (1)").click());
    assert.equal(calls.length, 0);
    await React.act(async () => findButton("実行する").click());
    assert.deepEqual(calls, [{ kind: "batch-delete", slotIds: ["a"] }]);
  });
});

test("MIG-0722 U02: malformed combined receipt never renders private shell, rows or edit controls", () => {
  const original=data();
  const invalid=[
    {...original,event:{...original.event,id:"foreign"}},
    {...original,statusFilter:"reserved"},
    {...original,pendingCount:-1},
    {...original,total:4},
    {...original,slots:original.slots.slice(1)},
    {...original,slots:original.slots.slice().reverse()},
    {...original,slots:[original.slots[0],original.slots[1],original.slots[1]]},
    {...original,slots:original.slots.map((r,i)=>i===1?{...r,event_id:"foreign"}:r)},
    {...original,atLimit:true},
  ];
  let calls=0;const port=async()=>{calls++;return {ok:true}};
  for(const dto of invalid){
    const html=render(React.createElement(EventSlotsView,{eventId:"ev id",status:"all",data:dto,
      writeActions:{onAction:port,onGenerate:port,onClearAvailable:port,canManageSubmittedSlots:true}}));
    assert.match(html,/枠一覧を取得できませんでした/);
    assert.doesNotMatch(html,/Example|User|Discord Name|manage-event-page-shell|<table|<form|<nav|<button/);
  }
  assert.equal(calls,0);
});

test("MIG-0722 U03a: submitted row intent requires literal true at both view and callback boundaries", async () => {
  const rows=[slot("sub",{event_id:"ev1",status:"submitted"})];
  for(const capability of [undefined,null,false,0,1,"true","false",{},[],true]){
    const calls=[];
    const actions={onGenerate:async()=>({ok:true}),onClearAvailable:async()=>({ok:true}),
      onAction:async op=>{calls.push(op);return {ok:true}},canManageSubmittedSlots:capability};
    const bound=bindSlotWriteIntents("ev1",actions);
    assert.equal(bound.canManageSubmittedSlots,capability===undefined?undefined:capability===true);
    for(const kind of ["force-release-submitted","release-submitted-video"]){
      const operation={kind,slotId:"sub"};
      assert.equal(validateSlotListOperation(rows,"ev1",operation,capability),capability===true);
      const result=await bound.onAction(operation);
      assert.equal(result.ok,capability===true);
    }
    assert.equal(calls.length,capability===true?2:0);
    const ordinary=await bound.onAction({kind:"delete",slotId:"available"});
    assert.equal(ordinary.ok,true);
    const html=render(React.createElement(EventSlotsView,{eventId:"ev id",status:"all",data:data(),writeActions:actions}));
    assert.equal(/強制解放|作品のみ解放/.test(html),capability===true);
  }
});

test("MIG-0722 U03c row-only scope is explicit, exact and mutually exclusive with the full bundle", () => {
  let calls = 0;
  const fetchFn = async () => { calls++; throw Error("no request during admission"); };
  const other = async () => { calls++; throw Error("wrong provider"); };
  const full = { onGenerate: async () => ({ok:true}), onClearAvailable: async () => ({ok:true}),
    onAction: async () => ({ok:true}), canManageSubmittedSlots:true };
  for (const authority of [undefined, null, {}, {eventId:"ev2",fetchFn,canManageSubmittedSlots:true},
    {eventId:"ev1",fetchFn:other,canManageSubmittedSlots:true},
    {eventId:"ev1",fetchFn,canManageSubmittedSlots:"true"},
    {eventId:"ev1",fetchFn}]) {
    assert.equal(createCanonicalSlotRowPort("ev1",fetchFn,authority),undefined);
  }
  for (const eventId of [""," ev1","ev1 ",".","a/b","日本語","a".repeat(65)]) {
    assert.equal(createCanonicalSlotRowPort(eventId,fetchFn,{eventId,fetchFn,canManageSubmittedSlots:true}),undefined);
  }
  for (const capability of [false,true]) {
    const row=createCanonicalSlotRowPort("ev1",fetchFn,{eventId:"ev1",fetchFn,canManageSubmittedSlots:capability});
    assert.equal(row.canManageSubmittedSlots,capability);
    assert.equal(selectSlotWriteActions(full,row),null);
    assert.equal(selectSlotWriteActions({onAction:full.onAction},undefined),null);
    assert.equal(selectSlotWriteActions(undefined,row).batch,undefined);
    assert.equal(selectSlotWriteActions(full,undefined).batch,full);
    const html=render(React.createElement(EventSlotsView,{eventId:"ev id",status:"all",data:data(),rowWriteActions:row}));
    assert.match(html,/すべて選択/);
    assert.doesNotMatch(html,/一括生成|空き枠を全削除/);
    assert.equal(/作品のみ解放/.test(html),capability);
    const ambiguous=render(React.createElement(EventSlotsView,{eventId:"ev id",status:"all",data:data(),writeActions:full,rowWriteActions:row}));
    assert.doesNotMatch(ambiguous,/すべて選択|一括生成|空き枠を全削除/);
    const empty=render(React.createElement(EventSlotsView,{eventId:"ev id",status:"all",data:data({
      total:0,counts:{available:0,reserved:0,submitted:0},slots:[]}),rowWriteActions:row}));
    assert.match(empty,/枠の追加機能は移行中/);
    assert.doesNotMatch(empty,/上のフォームから作成/);
  }
  assert.equal(calls,0);
});

test("MIG-0722 U03c candidate authority rotation retires confirmations and rejects an old provider", async () => {
  await withSlotDom(async (dom,root)=>{
    const initial=data();
    const canonical={...initial,event:{...initial.event,id:"ev1"},slots:initial.slots.map(row=>({...row,event_id:"ev1"}))};
    const calls=[];
    const port=name=>async(path,init)=>{
      calls.push([name,init.method,path]);
      assert.equal(init.method,"GET","no write from stale confirmation");
      return new Response(JSON.stringify(canonical),{status:200,headers:{"content-type":"application/json"}});
    };
    const a=port("A"),b=port("B"),authority={eventId:"ev1",fetchFn:a,canManageSubmittedSlots:true};
    const button=text=>[...dom.window.document.querySelectorAll("button")].find(x=>x.textContent.trim()===text);
    const draw=(fetchFn,rowWriteAuthority)=>React.act(async()=>root.render(React.createElement(MemoryRouter,null,
      React.createElement(EventSlots,{eventId:"ev1",fetchFn,rowWriteAuthority}))));
    const wait=async predicate=>{
      for(let i=0;i<10&&!predicate();i++)await React.act(async()=>{await new Promise(r=>setImmediate(r))});
      assert.ok(predicate());
    };
    await draw(a,authority);
    await wait(()=>!!button("削除"));
    await React.act(async()=>button("削除").click());
    assert.ok(button("実行する"));
    await draw(b,authority);
    await wait(()=>dom.window.document.body.textContent.includes("User <name>"));
    assert.equal(button("削除"),undefined);
    assert.equal(button("実行する"),undefined);
    await draw(b,{eventId:"ev1",fetchFn:b,canManageSubmittedSlots:false});
    await wait(()=>!!button("削除"));
    assert.equal(button("作品のみ解放"),undefined);
    assert.equal(button("実行する"),undefined);
    assert.doesNotMatch(dom.window.document.body.textContent,/一括生成|空き枠を全削除/);
    assert.deepEqual(calls.map(x=>x.slice(0,2)),[["A","GET"],["B","GET"],["B","GET"]]);
  });
});

test("MIG-0722 U03c same-transport authority rotation requires fresh private rows before any operation", async () => {
  await withSlotDom(async (dom, root) => {
    const initial = data();
    const receipt = name => ({ ...initial, event: { ...initial.event, id: "ev1" },
      slots: initial.slots.map(row => ({ ...row, event_id: "ev1",
        ...(row.id === "s2" ? { display_name: name } : {}) })) });
    const json = name => Response.json(receipt(name));
    const reads = [];
    const fetchFn = (path, init) => {
      assert.equal(init.method, "GET", "retired confirmation must not dispatch a write");
      assert.equal(path, "/api/manage/events/ev1/slots?status=all&offset=0");
      return new Promise(resolve => reads.push({ resolve, signal: init.signal }));
    };
    const a = { eventId: "ev1", fetchFn, canManageSubmittedSlots: true };
    const b = { eventId: "ev1", fetchFn, canManageSubmittedSlots: false };
    const full = {
      onAction: async () => assert.fail("ambiguous authority must not write"),
      onGenerate: async () => assert.fail("ambiguous authority must not generate"),
      onClearAvailable: async () => assert.fail("ambiguous authority must not clear"),
    };
    const body = () => dom.window.document.body.textContent;
    const button = label => [...dom.window.document.querySelectorAll("button")]
      .find(el => el.textContent.trim() === label);
    const draw = (rowWriteAuthority, writeActions) => React.act(async () =>
      root.render(React.createElement(MemoryRouter, null,
        React.createElement(EventSlots, { eventId: "ev1", fetchFn, rowWriteAuthority, writeActions }))));
    const wait = async predicate => {
      for (let i = 0; i < 10 && !predicate(); i++) {
        await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
      }
      assert.ok(predicate(), body());
    };
    const pending = async count => {
      await wait(() => reads.length === count);
      assert.match(body(), /枠を読み込み中/);
      assert.doesNotMatch(body(), /PRIVATE-A|STALE-B|FRESH-A|READONLY|RESTORED/);
      assert.equal(dom.window.document.querySelector("table,form"), null);
      assert.equal(button("削除"), undefined);
      assert.equal(button("実行する"), undefined);
    };

    await draw(a);
    await pending(1);
    await React.act(async () => reads[0].resolve(json("PRIVATE-A")));
    await wait(() => body().includes("PRIVATE-A"));
    assert.ok(button("作品のみ解放"));
    await draw(a);
    assert.equal(reads.length, 1, "same grant and transport do not add a read");
    await React.act(async () => button("削除").click());
    assert.ok(button("実行する"));

    await draw(b);
    await pending(2);
    assert.equal(reads[0].signal.aborted, true);
    // Return to the very same original grant before B's GET settles.
    await draw(a);
    await pending(3);
    assert.equal(reads[1].signal.aborted, true);
    await React.act(async () => reads[1].resolve(json("STALE-B")));
    await pending(3);
    await React.act(async () => reads[2].resolve(json("FRESH-A")));
    await wait(() => body().includes("FRESH-A"));
    assert.ok(button("削除"));
    assert.ok(button("作品のみ解放"));
    assert.equal(button("実行する"), undefined);

    // Supplying both providers is ambiguous even when the grant and fetch
    // identities stay the same. Retire the read and show a fresh read-only view.
    await draw(a, full);
    await pending(4);
    await React.act(async () => reads[3].resolve(json("READONLY")));
    await wait(() => body().includes("READONLY"));
    assert.equal(button("削除"), undefined);
    assert.doesNotMatch(body(), /一括生成|空き枠を全削除/);

    await draw(a);
    await pending(5);
    await React.act(async () => reads[4].resolve(json("RESTORED")));
    await wait(() => body().includes("RESTORED"));
    assert.ok(button("削除"));

    // Removal is also a new read scope. A denied response must not leave
    // any of the old private table or confirmation accessible.
    await draw(undefined);
    await pending(6);
    await React.act(async () => reads[5].resolve(new Response(null, { status: 404 })));
    await wait(() => body().includes("権限がありません"));
    assert.doesNotMatch(body(), /PRIVATE-A|FRESH-A|RESTORED|READONLY|STALE-B/);
    assert.equal(dom.window.document.querySelector("table,form"), null);
    assert.equal(button("削除"), undefined);
    assert.equal(reads.length, 6);
  });
});

test("MIG-0722 U03c: real row transport settles through the authorized readback lifecycle", async () => {
  // Real row-only candidate: no fake generate/clear callbacks or route activation.
  const knownConflict="対象に空き枠以外または存在しない枠があります。";
  for(const [writeStatus,readStatus,conflictMessage,invalidHeaders] of [[200,200],[409,200],
    [409,200,knownConflict],[409,403,knownConflict],[503,200],[403,403],[503,503],
    [200,200,undefined,{"content-type":"application/json","content-range":"bytes 0-30/100"}],
    [200,200,undefined,{"content-type":"text/plain"}],
    [409,200,knownConflict,{"content-type":"application/json","content-range":""}]]){

    await withSlotDom(async(dom,root)=>{
      const initial=data();
      const canonical={...initial,event:{...initial.event,id:"ev1"},
        slots:initial.slots.map(row=>({...row,event_id:"ev1"}))};
      const fresh={...canonical,slots:canonical.slots.map(row=>row.id==="s2"?
        {...row,display_name:"Fresh holder"}:row)};
      const json=body=>new Response(JSON.stringify(body),{status:200,headers:{"content-type":"application/json"}});
      const requests=[];
      let finishRead;
      const fetchFn=async(path,init)=>{
        requests.push([init.method,path]);
        if(init.method==="GET"){
          if(requests.length===1) return json(canonical);
          return new Promise(resolve=>{finishRead=resolve});
        }
        assert.equal(init.method,"DELETE");
        assert.equal(path,"/api/manage/events/ev1/slots/s1");
        assert.equal(init.redirect,"error");
        return new Response(JSON.stringify(writeStatus===200?
          {ok:true,message:"CANONICAL_SUCCESS",created:1,pendingPublicReflection:true}:
          {ok:false,message:conflictMessage??"PRIVATE_PROVIDER"}),{status:writeStatus,headers:invalidHeaders??{"content-type":"application/json"}});
      };
      const rowWriteAuthority={eventId:"ev1",fetchFn,canManageSubmittedSlots:true};
      const body=()=>dom.window.document.body.textContent;
      const button=text=>[...dom.window.document.querySelectorAll("button")].find(b=>b.textContent.trim()===text);
      const waitFor=async predicate=>{
        for(let i=0;i<10&&!predicate();i++)await React.act(async()=>{await new Promise(resolve=>setImmediate(resolve))});
        assert.ok(predicate(),body());
      };
      await React.act(async()=>root.render(React.createElement(MemoryRouter,null,
        React.createElement(EventSlots,{eventId:"ev1",fetchFn,rowWriteAuthority}))));
      await waitFor(()=>body().includes("User <name>"));
      assert.doesNotMatch(body(), /一括生成|空き枠を全削除/);
      assert.ok(button("作品のみ解放"));
      await React.act(async()=>button("削除").click());
      assert.equal(requests.length,1);
      await React.act(async()=>button("実行する").click());
      await waitFor(()=>requests.length===3&&typeof finishRead==="function");
      assert.deepEqual(requests,[["GET","/api/manage/events/ev1/slots?status=all&offset=0"],
        ["DELETE","/api/manage/events/ev1/slots/s1"],
        ["GET","/api/manage/events/ev1/slots?status=all&offset=0"]]);
      assert.match(body(),/枠を読み込み中/);
      assert.doesNotMatch(body(),/User <name>|CANONICAL_SUCCESS|PRIVATE_PROVIDER|結果を確認できませんでした/);
      assert.equal(dom.window.document.querySelector("form,table"),null);
      assert.ok(!body().includes(knownConflict));
      await React.act(async()=>finishRead(readStatus===200?json(fresh):new Response(null,{status:readStatus})));
      await waitFor(()=>!body().includes("枠を読み込み中"));
      assert.doesNotMatch(body(),/User <name>|PRIVATE_PROVIDER/);
      if(readStatus===200){
        assert.match(body(),/Fresh holder/);
        if(writeStatus===200&&!invalidHeaders)assert.match(body(),/CANONICAL_SUCCESS.*公開画面への反映は処理中/);
        else{
          assert.doesNotMatch(body(),/CANONICAL_SUCCESS|公開画面への反映は処理中/);
          if(conflictMessage&&!invalidHeaders) assert.ok(body().includes(conflictMessage));
          else assert.match(body(),writeStatus===409?/状態が変わりました/:/結果を確認できませんでした/);
        }
      }else{
        assert.equal(dom.window.document.querySelector("form,table"),null);
        assert.doesNotMatch(body(),/CANONICAL_SUCCESS|Fresh holder|結果を確認できませんでした/);
        assert.ok(!body().includes(knownConflict));
      }
      assert.equal(requests.length,3,"no implicit write replay or extra GET");
    });
  }
});

test("MIG-0722 U03c: unknown old same-event outcome invalidates successor rows but not its receipt", async () => {
  for (const sameEvent of [true,false]) for (const oldReject of [true,false]) {
    await withSlotDom(async (dom,root)=>{
      const reads=[],writes=[];
      const fetchFn=async path=>{
        const eventId=decodeURIComponent(path.split("/")[4]);
        reads.push(eventId);
        const fixture=data();
        return new Response(JSON.stringify({...fixture,event:{...fixture.event,id:eventId},
          slots:fixture.slots.map(row=>({...row,event_id:eventId}))}),
          {status:200,headers:{"content-type":"application/json"}});
      };
      const port=()=>new Promise((resolve,reject)=>writes.push({resolve,reject}));
      const old={onGenerate:port,onClearAvailable:port,onAction:port};
      const newer={...old,onAction:async()=>({ok:true,message:"CURRENT-RECEIPT"})};
      const view=(eventId,writeActions)=>React.createElement(MemoryRouter,null,
        React.createElement(EventSlots,{eventId,fetchFn,writeActions}));
      const body=()=>dom.window.document.body.textContent;
      const button=label=>[...dom.window.document.querySelectorAll("button")].find(b=>b.textContent.trim()===label);
      const wait=async predicate=>{
        for(let i=0;i<10&&!predicate();i++)await React.act(async()=>{await new Promise(r=>setImmediate(r))});
        assert.ok(predicate(),body());
      };
      await React.act(async()=>root.render(view("ev id",old)));
      await wait(()=>button("削除"));
      await React.act(async()=>button("削除").click());
      await React.act(async()=>button("実行する").click());
      assert.equal(writes.length,1);
      await React.act(async()=>root.render(view(sameEvent?"ev id":"other",newer)));
      await wait(()=>button("削除")&&!button("削除").disabled);
      const before=reads.length;
      await React.act(async()=>{
        if(oldReject)writes[0].reject(Error("PRIVATE-OLD-ERROR"));
        else writes[0].resolve({ok:"true",message:"PRIVATE-OLD-ERROR"});
      });
      await wait(()=>button("削除")&&!button("削除").disabled);
      assert.equal(reads.length,before+(sameEvent?1:0));
      assert.doesNotMatch(body(),/PRIVATE-OLD-ERROR|枠操作中に通信エラー|枠を更新しました。/);
      assert.equal(writes.length,1);
    });
  }
});
