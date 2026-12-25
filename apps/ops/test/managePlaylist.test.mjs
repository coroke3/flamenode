import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import {
  playlistEventOverviewPath, playlistPagePath, playlistResultHref, playlistSettingsBody, queueManagePlaylist, youtubePlaylistHref,
  readManagePlaylist, saveManagePlaylist,
} from "../.test-dist/apps/ops/src/api/managePlaylist.js";
import {
  EventYoutubePlaylist, EventYoutubePlaylistBody, formatPlaylistTime, playlistQueryFeedback,
} from "../.test-dist/apps/ops/src/routes/manage/EventYoutubePlaylist.js";

const fixture = {
  isAdmin: false,
  event: { id: "a/b", title: "テストイベント", accent_color: null },
  pendingCount: 1,
  canEdit: true,
  activeXUserId: null,
  manageStaffXUserIds: [],
  config: {
    playlist_id: "PL123", enabled: 1, sync_mode: "append_only",
    sync_interval_minutes: 720, sync_status: "synced",
    next_sync_at: 1780000000, last_synced_at: 1779990000,
    last_full_scan_at: 1779980000, last_error: null,
  },
  counts: { linked: 3, eligible: 2, synced: 2 },
  syncHealth: { level: "ok", reason: "healthy", priority: 4 },
};
const response = (status, data) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json" },
});
const render = (data = fixture, query = "") => renderToStaticMarkup(
  React.createElement(MemoryRouter, { initialEntries: [playlistPagePath(data.event.id) + (query ? "?" + query : "")] },
    React.createElement(EventYoutubePlaylistBody, {
      data, search: new URLSearchParams(query), busy: false, onSave: () => {}, onQueue: () => {},
    })),
);

test("MIG-0725 U01: unrepresentable event IDs never fetch or build a different event URL", async () => {
  const unavailable = { status: "unavailable" };
  for (const id of ["", ".", "..", "\ud800", "\udfff", "x\ud800", "\udfff\ud800"]) {
    let calls = 0;
    const fetchFn = async () => { calls++; throw new Error("unexpected request"); };
    assert.equal(playlistEventOverviewPath(id), null);
    assert.equal(playlistPagePath(id), "/manage");
    assert.equal(playlistResultHref(id, "saved", { status: "success" }), "/manage");
    assert.deepEqual(await readManagePlaylist(fetchFn, id), unavailable);
    assert.deepEqual(await saveManagePlaylist(fetchFn, id, new FormData()), unavailable);
    assert.deepEqual(await queueManagePlaylist(fetchFn, id), unavailable);
    assert.equal(calls, 0);
    const html = render({ ...fixture, event: { ...fixture.event, id, title: "UNREPRESENTABLE_EVENT" } });
    assert.match(html, /イベントを表示できません/);
    assert.doesNotMatch(html, /UNREPRESENTABLE_EVENT|<form|href="\/manage\/events\//);
  }
  for (const id of ["event-a", "a/b", "a%2Fb", "...", "%2e", "%2E%2E", "a?b#c", "\\", "日本語", "😀"]) {
    const encoded = encodeURIComponent(id);
    const overview = "/manage/events/" + encoded;
    const api = "/api" + overview + "/youtube-playlist";
    assert.equal(playlistEventOverviewPath(id), overview);
    assert.equal(playlistPagePath(id), overview + "/youtube-playlist");
    assert.equal(new URL(api, "https://flamenode.test").pathname, api);
    const calls = [];
    const data = { ...fixture, event: { ...fixture.event, id } };
    const fetchFn = async (path, init) => {
      calls.push([path, init.method]);
      return response(200, init.method === "GET" ? data : init.method === "PUT"
        ? { ok: true, saved: true } : { ok: true, queued: true });
    };
    assert.equal((await readManagePlaylist(fetchFn, id)).status, "ok");
    assert.equal((await saveManagePlaylist(fetchFn, id, new FormData())).status, "success");
    assert.equal((await queueManagePlaylist(fetchFn, id)).status, "success");
    assert.deepEqual(calls, [[api, "GET"], [api, "PUT"], [api + "/sync", "POST"]]);
    assert.ok(render(data).includes('href="' + overview + '"'));
  }
});

test("MIG-0725 U01: malformed provider IDs suppress only the external link, not the settings screen", () => {
  for (const id of ["\ud800", "\udfff", "PL\ud800", "\udfff\ud800"]) {
    assert.equal(youtubePlaylistHref(id), null);
    const html = render({ ...fixture, config: { ...fixture.config, playlist_id: id } });
    assert.match(html, /再生リストリンクを表示できません/);
    assert.match(html, /name="playlist_id"/);
    assert.doesNotMatch(html, /href="https:\/\/www\.youtube\.com\/playlist/);
  }
  for (const id of ["PL123", "PLa/b?c#d", "日本語", "😀"]) {
    const href = youtubePlaylistHref(id);
    const url = new URL(href);
    assert.equal(url.origin, "https://www.youtube.com");
    assert.equal(url.searchParams.get("list"), id);
    assert.ok(render({ ...fixture, config: { ...fixture.config, playlist_id: id } }).includes('href="' + href + '"'));
  }
  assert.equal(youtubePlaylistHref(""), null);
});

test("MIG-0725 U01: GET checks the complete existing Hono playlist contract", async () => {
  let request;
  const signal = new AbortController().signal;
  const ok = await readManagePlaylist(async (path, init) => {
    request = { path, init };
    return response(200, fixture);
  }, "a/b", signal);
  assert.equal(ok.status, "ok");
  assert.equal(ok.data.event.id, "a/b");
  assert.equal(request.path, "/api/manage/events/a%2Fb/youtube-playlist");
  assert.equal(request.init.method, "GET");
  assert.equal(request.init.redirect, "error");
  assert.equal(request.init.cache, "no-store");
  assert.equal(request.init.credentials, "same-origin");
  assert.equal(request.init.signal, signal);
  const malformed = await readManagePlaylist(async () => response(200, {
    ...fixture, config: { enabled: 1 },
  }), "a/b");
  assert.deepEqual(malformed, { status: "unavailable" });
  for (const [http, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"], [503, "unavailable"]]) {
    const denied = await readManagePlaylist(async () => response(http, {}), "a/b");
    assert.equal(denied.status, expected);
    assert.equal("data" in denied, false);
  }
});

test("MIG-0725 U01 T01: PUT JSON settings and CURRENT saved/error query mapping", async () => {
  const form = new FormData();
  form.set("event_id", "a/b");
  form.set("playlist_id", "https://www.youtube.com/playlist?list=PL123");
  form.set("sync_mode", "mirror");
  form.set("sync_interval_minutes", "180");
  assert.deepEqual(playlistSettingsBody(form), {
    playlist_id: "https://www.youtube.com/playlist?list=PL123",
    sync_mode: "mirror", sync_interval_minutes: "180",
  });
  let request;
  const saved = await saveManagePlaylist(async (path, init) => {
    request = { path, init };
    return response(200, { ok: true, saved: true });
  }, "a/b", form);
  assert.equal(saved.status, "success");
  assert.equal(request.path, "/api/manage/events/a%2Fb/youtube-playlist");
  assert.equal(request.init.method, "PUT");
  assert.equal(request.init.redirect, "error");
  assert.equal(request.init.credentials, "same-origin");
  assert.equal(request.init.cache, "no-store");
  assert.equal(request.init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(request.init.body), playlistSettingsBody(form));
  assert.equal(playlistResultHref("a/b", "saved", saved),
    "/manage/events/a%2Fb/youtube-playlist?saved=1");

  const rejected = await saveManagePlaylist(async () => response(200, {
    ok: false, message: "同期設定の変更は許可されていません。",
  }), "a/b", form);
  assert.equal(rejected.status, "error");
  assert.ok(playlistResultHref("a/b", "saved", rejected).includes("?error="));
  assert.doesNotMatch(playlistResultHref("a/b", "saved", rejected), /saved=1/);
  assert.equal((await saveManagePlaylist(async () => response(200, {ok:true}), "a/b", form)).status, "unavailable");
});

test("MIG-0725 U01: write failures fail closed, no arbitrary redirects accepted", async () => {
  const form = new FormData();
  for (const [http, expected] of [[401,"anonymous"],[403,"forbidden"],[404,"notFound"],[409,"unavailable"],[500,"unavailable"]]) {
    const result = await saveManagePlaylist(async () => response(http, {
      redirect: "https://evil.invalid/", ok: true, saved: true,
    }), "a/b", form);
    assert.equal(result.status, expected);
    const href = playlistResultHref("a/b", "saved", result);
    assert.ok(href.startsWith(playlistPagePath("a/b") + "?error="));
    assert.doesNotMatch(href, /evil\.invalid/);
  }
  const tooLong = await saveManagePlaylist(async () => response(200, {
    ok: false, message: "x".repeat(2500),
  }), "a/b", form);
  assert.equal(tooLong.status, "error");
  assert.equal(new URLSearchParams(playlistResultHref("a/b", "saved", tooLong).split("?")[1]).get("error").length, 500);
});

test("MIG-0725 U01: canonical 400/409/413 playlist denials retain CURRENT error query", async () => {
  const form = new FormData();
  for (const [action, invoke, success] of [
    ["saved", fetchFn => saveManagePlaylist(fetchFn, "event-a", form), { ok: true, saved: true }],
    ["queued", fetchFn => queueManagePlaylist(fetchFn, "event-a"), { ok: true, queued: true }],
  ]) {
    for (const [status, message] of [
      [400, "YouTube再生リストのURLまたはIDが正しくありません。"],
      [409, "再生リスト同期が実行中です。完了後にもう一度お試しください。"],
      [413, "入力が大きすぎます。"],
    ]) {
      const result = await invoke(async () => response(status, { ok: false, message }));
      assert.deepEqual(result, { status: "error", message });
      const query = new URLSearchParams(playlistResultHref("event-a", action, result).split("?")[1]);
      assert.equal(query.get("error"), message);
      assert.equal(query.has(action), false);
      assert.deepEqual(await invoke(async () => response(status, success)), { status: "unavailable" });
      assert.deepEqual(await invoke(async () => response(status, { ok: false })), { status: "unavailable" });
      assert.deepEqual(await invoke(async () => new Response("invalid json", { status })), { status: "unavailable" });
      assert.deepEqual(await invoke(async () => response(status, { ok: false, message: "x".repeat(600) })),
        { status: "error", message: "x".repeat(500) });
    }
    for (const status of [408, 429, 500, 503]) {
      let reads = 0;
      assert.deepEqual(await invoke(async () => ({
        status, redirected: false, json: async () => { reads++; return { ok: false, message: "unknown" }; },
      })), { status: "unavailable" });
      assert.equal(reads, 0);
    }
    assert.deepEqual(await invoke(async () => ({
      status: 409, redirected: true, json: async () => { throw new Error("must not read"); },
    })), { status: "unavailable" });
  }
});

test("MIG-0725 U01: POST sync only requires an event and returns queued=1", async () => {
  let request;
  const queued = await queueManagePlaylist(async (path, init) => {
    request = { path, init };
    return response(200, { ok: true, queued: true });
  }, "a/b");
  assert.equal(queued.status, "success");
  assert.equal(request.path, "/api/manage/events/a%2Fb/youtube-playlist/sync");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.redirect, "error");
  assert.deepEqual(JSON.parse(request.init.body), {});
  assert.equal(playlistResultHref("a/b", "queued", queued),
    "/manage/events/a%2Fb/youtube-playlist?queued=1");
  assert.equal((await queueManagePlaylist(async () => response(200, {ok: true, saved:true}), "a/b")).status, "unavailable");
});

test("MIG-0725 U01: playlist GET/PUT/POST refuse followed receipts before status or body mapping", async () => {
  const form = new FormData();
  form.set("playlist_id", "PL123");
  const signal = new AbortController().signal;
  for (const [method, suffix, invoke, payload] of [
    ["GET", "", fetchFn => readManagePlaylist(fetchFn, "a/b", signal), fixture],
    ["PUT", "", fetchFn => saveManagePlaylist(fetchFn, "a/b", form, signal), { ok: true, saved: true }],
    ["POST", "/sync", fetchFn => queueManagePlaylist(fetchFn, "a/b", signal), { ok: true, queued: true }],
  ]) {
    for (const [status, redirected] of [
      [200, true], [401, true], [403, true], [404, true], [501, true],
      [301, false], [302, false], [303, false], [307, false], [308, false],
    ]) {
      let calls = 0, bodyReads = 0;
      const got = await invoke(async (path, init) => {
        calls++;
        assert.equal(path, "/api/manage/events/a%2Fb/youtube-playlist" + suffix);
        assert.equal(init.method, method);
        assert.equal(init.redirect, "error");
        assert.equal(init.cache, "no-store");
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.signal, signal);
        return { status, redirected, json: async () => { bodyReads++; return payload; } };
      });
      assert.deepEqual(got, { status: "unavailable" });
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0);
    }
    assert.deepEqual(await invoke(async (_path, init) => {
      assert.equal(init.redirect, "error");
      throw new Error("redirect refused");
    }), { status: "unavailable" });
    assert.equal((await invoke(async () => response(200, payload))).status,
      method === "GET" ? "ok" : "success");
    for (const [status, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"]]) {
      assert.equal((await invoke(async () => response(status, {}))).status, expected);
    }
  }
  const matches = [];
  assert.deepEqual(await readManagePlaylist(async () => ({
    status: 200, redirected: true, json: async () => fixture,
  }), "a/b", signal, value => matches.push(value)), { status: "unavailable" });
  assert.deepEqual(matches, []);
});

test("MIG-0725 U01: private playlist GET rejects Content-Range-marked HTTP 200 before parsing", async () => {
  const signal = new AbortController().signal;
  let bodyReads = 0;
  const partial = { status: 200, redirected: false,
    headers: new Headers({ "content-range": "bytes 0-10/100", "content-type": "application/json" }),
    json: async () => { bodyReads++; return fixture; } };
  assert.deepEqual(await readManagePlaylist(async () => partial, "a/b", signal), { status: "unavailable" });
  assert.equal(bodyReads, 0);
  const denied = await readManagePlaylist(async () => ({
    status: 403, redirected: false,
    headers: new Headers({ "content-range": "bytes 0-10/100" }),
    json: async () => ({ reason: "manage_access_required" }),
  }), "a/b", signal);
  assert.deepEqual(denied, { status: "forbidden", reason: "manage_access_required" });
});

test("MIG-0725 U01 T01/T02: CURRENT banner, form disabled for read-only staff, sync gating", () => {
  const edit = render(fixture, "saved=1&queued=1&error=%3Cscript%3Ebad()%3C%2Fscript%3E");
  assert.match(edit, /設定を保存し、同期を予約しました/);
  assert.match(edit, /同期を予約しました/);
  assert.match(edit, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.doesNotMatch(edit, /<script>/);
  assert.match(edit, /name="playlist_id"/);
  assert.match(edit, /name="sync_mode"/);
  assert.match(edit, /name="sync_interval_minutes"/);
  assert.match(edit, /name="event_id" value="a\/b"/);
  assert.match(edit, /今すぐ同期を予約/);
  const readOnly = render({ ...fixture, canEdit: false });
  assert.match(readOnly, /閲覧のみです/);
  assert.doesNotMatch(readOnly, /保存して同期を予約<\/button>/);
  assert.doesNotMatch(readOnly, /今すぐ同期を予約/);
  const readOnlyDoc = new JSDOM(readOnly).window.document;
  assert.equal(readOnlyDoc.querySelector('input[name="playlist_id"]')?.disabled, true);
  assert.equal(readOnlyDoc.querySelector('select[name="sync_mode"]')?.disabled, true);
  assert.equal(readOnlyDoc.querySelector('select[name="sync_interval_minutes"]')?.disabled, true);
  const disabledSync = render({ ...fixture, config: { ...fixture.config, enabled: 0 } });
  assert.doesNotMatch(disabledSync, /今すぐ同期を予約/);
  assert.ok(edit.includes("https://www.youtube.com/playlist?list=PL123"));
});


test("MIG-0725 U01: playlist restores CURRENT event shell, accent, active settings tab and Active X notice", () => {
  for (const isAdmin of [false,true]) for (const canEdit of [false,true]) {
    for (const pendingCount of [0,5]) for (const accent_color of [null,"#AbC"," #123456 ","url(https://example.invalid)"]) {
      for (const [activeXUserId,manageStaffXUserIds,mismatch] of [
        [null,["staff"],false],["staff",["staff"],false],["other",[],false],["other",["staff"],true],
      ]) {
        const data={...fixture,isAdmin,canEdit,pendingCount,event:{...fixture.event,accent_color},activeXUserId,manageStaffXUserIds};
        const dom=new JSDOM(render(data));
        try {
          const doc=dom.window.document;
          const shell=doc.querySelector(".manage-event-page-shell");
          assert.ok(shell);
          assert.equal(shell.querySelector(".fn-console-title")?.textContent,data.event.title);
          assert.equal(shell.querySelector(".fn-console-lead")?.textContent,"イベントの公開作品を、指定したYouTube再生リストへ差分同期します。");
          const base="/manage/events/a%2Fb";
          assert.equal(shell.querySelector(".fn-console-back a")?.getAttribute("href"),base);
          assert.equal(shell.querySelector('.fn-console-event-tabs [aria-current="page"]')?.textContent,"設定");
          assert.equal(shell.querySelector('.fn-console-event-subtabs [aria-current="page"]')?.textContent,"YouTube再生リスト");
          assert.deepEqual([...shell.querySelectorAll('.fn-console-event-subtabs a')].map(a=>a.getAttribute("href")),
            [base+"/edit",base+"/youtube-playlist",base+"/staff"]);
          assert.equal(shell.querySelector(".fn-console-event-tab-count")?.textContent??null,pendingCount?String(pendingCount):null);
          assert.equal(shell.querySelectorAll(".fn-console-event-more").length,isAdmin?2:1);
          assert.equal(shell.style.getPropertyValue("--manage-event-accent"),
            accent_color==="#AbC"?"#AbC":accent_color===" #123456 "?"#123456":"");
          assert.equal(Boolean(shell.querySelector(".manage-active-x-notice")),mismatch);
          if(mismatch){
            assert.match(shell.querySelector(".manage-active-x-notice").textContent,/@other/);
            assert.equal(shell.querySelector(".manage-active-x-notice a")?.getAttribute("href"),"/dashboard/settings");
          }
          assert.equal(shell.querySelector('input[name="playlist_id"]').disabled,!canEdit);
          assert.equal(shell.querySelectorAll('button[type="submit"]').length,canEdit?2:0);
        } finally {dom.window.close();}
      }
    }
  }
});

test("MIG-0725 U01: unknown untrusted status keys are rendered as text not prototype members", () => {
  for (const value of ["constructor", "__proto__", "toString"]) {
    const html = render({
      ...fixture, config: { ...fixture.config, sync_status: value, last_error: value },
      syncHealth: { level: value, reason: value, priority: 3 },
    });
    assert.ok(html.includes(value));
    assert.doesNotMatch(html, /function Object/);
  }
});

test("MIG-0725 review P2: reject schema-valid foreign event including case/encoding variants", async () => {
  const checks = [];
  for (const id of ["other-event", "A/B", "a%2Fb"]) {
    const foreign = { ...fixture, event: { ...fixture.event, id, title: "FOREIGN_TITLE" }, canEdit: true };
    const result = await readManagePlaylist(async () => response(200, foreign), "a/b", undefined, match => checks.push(match));
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal("data" in result, false);
  }
  const result = await readManagePlaylist(async () => response(200, fixture), "a/b", undefined, match => checks.push(match));
  assert.equal(result.status, "ok");
  assert.equal(result.data.event.id, "a/b");
  assert.deepEqual(checks, [false, false, false, true]);
  const controller = new AbortController();
  const aborted = await readManagePlaylist(async () => {
    controller.abort();
    return response(200, fixture);
  }, "a/b", controller.signal, match => checks.push(match));
  assert.deepEqual(aborted, { status: "unavailable" });
  assert.deepEqual(checks, [false, false, false, true]);
});

const routeFixture = { ...fixture, event: { ...fixture.event, id: "event-a", title: "OWN_EVENT" } };
const foreignFixture = {
  ...fixture,
  event: { ...fixture.event, id: "event-b", title: "FOREIGN_TITLE" },
  config: { ...fixture.config, playlist_id: "FOREIGN_PLAYLIST" },
  canEdit: true,
};

async function withPlaylistRoute(fetchFn, run) {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://flamenode.test/manage/events/event-a/youtube-playlist", pretendToBeVisual: true });
  const keys = ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "Node", "Event", "FormData", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? dom.window : dom.window[key] });
  const node = dom.window.document.getElementById("root");
  const root = createRoot(node);
  let navigateTo;
  function RouteProbe() {
    navigateTo = useNavigate();
    const location = useLocation();
    return React.createElement("output", { id: "playlist-location" }, location.pathname + location.search);
  }
  const replaceProvider = (currentFetch) => root.render(
      React.createElement(MemoryRouter, { initialEntries: ["/manage/events/event-a/youtube-playlist"] },
        React.createElement(RouteProbe),
        React.createElement(Routes, null,
          React.createElement(Route, {
            path: "/manage/events/:id/youtube-playlist",
            element: React.createElement(EventYoutubePlaylist, { fetchFn: currentFetch }),
          }),
        ),
      ),
    );
  try {
    await React.act(async () => replaceProvider(fetchFn));
    await run({ node, dom, navigateTo: (path) => navigateTo(path), replaceProvider });
  } finally {
    try { await React.act(async () => root.unmount()); }
    finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
      dom.window.close();
    }
  }
}

function assertIdentityRejected(node) {
  assert.match(node.querySelector('[role="alert"]')?.textContent ?? "", /同期設定を取得できませんでした/);
  assert.doesNotMatch(node.innerHTML, /FOREIGN_TITLE|FOREIGN_PLAYLIST|OWN_EVENT/);
  assert.equal(node.querySelector('form'), null);
  assert.equal(node.querySelector('input[name="playlist_id"]'), null);
  assert.equal(node.querySelector('button[type="submit"]'), null);
}

test("MIG-0725 review P2: route A with foreign B response displays no protected data or mutation form", async () => {
  const calls = [];
  await withPlaylistRoute(async (path, init) => {
    calls.push([path, init.method]);
    return response(200, foreignFixture);
  }, async ({ node }) => {
    assertIdentityRejected(node);
    assert.deepEqual(calls, [["/api/manage/events/event-a/youtube-playlist", "GET"]]);
  });
});

test("MIG-0725 review P2: foreign response on same-event refresh removes previously valid write controls", async () => {
  const calls = [];
  let gets = 0;
  await withPlaylistRoute(async (path, init) => {
    calls.push([path, init.method]);
    if (init.method === "GET") return response(200, ++gets === 1 ? routeFixture : foreignFixture);
    return response(200, { ok: true, saved: true });
  }, async ({ node, dom }) => {
    assert.match(node.textContent, /OWN_EVENT/);
    const field = node.querySelector('input[name="playlist_id"]');
    assert.ok(field && !field.disabled);
    const form = field.closest("form");
    await React.act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assertIdentityRejected(node);
    assert.deepEqual(calls.map(call => call[1]), ["GET", "PUT", "GET"]);
    // A detached old form must not trigger another write.
    await React.act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.equal(calls.filter(call => call[1] !== "GET").length, 1);
  });
});


test("MIG-0725 U01: retired event save/sync receipts cannot navigate or refresh a new route instance", async () => {
  const eventB = { ...fixture, event: { ...fixture.event, id: "event-b", title: "EVENT_B" } };
  for (const method of ["PUT", "POST"]) {
    for (const status of [200, 409, 404]) {
      for (const returnToA of [false, true]) {
        let resolveWrite;
        const pendingWrite = new Promise(resolve => { resolveWrite = resolve; });
        const calls = [];
        await withPlaylistRoute(async (path, init) => {
          calls.push([init.method, path]);
          if (init.method !== "GET") return pendingWrite;
          return response(200, path.includes("/event-b/") ? eventB : routeFixture);
        }, async ({ node, dom, navigateTo }) => {
          assert.match(node.textContent, /OWN_EVENT/);
          const forms = node.querySelectorAll("form");
          assert.equal(forms.length, 2);
          const form = forms[method === "PUT" ? 0 : 1];
          await React.act(async () => {
            form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
          });
          assert.equal(calls.filter(([verb]) => verb !== "GET").length, 1);
          await React.act(async () => navigateTo("/manage/events/event-b/youtube-playlist"));
          assert.match(node.textContent, /EVENT_B/);
          if (returnToA) {
            await React.act(async () => navigateTo("/manage/events/event-a/youtube-playlist"));
            assert.match(node.textContent, /OWN_EVENT/);
          }
          const expectedPath = "/manage/events/" + (returnToA ? "event-a" : "event-b") + "/youtube-playlist";
          const before = calls.slice();
          const payload = status === 200
            ? (method === "PUT" ? { ok: true, saved: true } : { ok: true, queued: true })
            : { ok: false, message: "RETIRED_RECEIPT" };
          await React.act(async () => { resolveWrite(response(status, payload)); });
          assert.equal(node.querySelector("#playlist-location").textContent, expectedPath);
          assert.match(node.textContent, returnToA ? /OWN_EVENT/ : /EVENT_B/);
          assert.doesNotMatch(node.textContent, /RETIRED_RECEIPT|設定を保存し、同期を予約しました|^同期を予約しました。/);
          assert.deepEqual(calls, before);
          assert.ok(node.querySelector('button[type="submit"]:not([disabled])'));
        });
      }
    }
  }
});



test("MIG-0725 U01: same-event provider rotation retires read, form and pending write; explicit GET retry recovers", async () => {
  for (const method of ["PUT","POST"]) {
    const calls=[];
    let settleWrite,settleB,settleA,settleRetry;
    let aReads=0,cReads=0;
    const payload=(title,playlist_id,canEdit=true)=>({...routeFixture,canEdit,
      event:{...routeFixture.event,title},config:{...routeFixture.config,playlist_id}});
    const expected="/api/manage/events/event-a/youtube-playlist";
    const record=(name,path,init)=>{
      calls.push({name,path,method:init.method,signal:init.signal});
      assert.equal(path,expected+(init.method==="POST"?"/sync":""));
      assert.equal(init.cache,"no-store");
    };
    const A=async(path,init)=>{
      record("A",path,init);
      if(init.method!=="GET")return new Promise(resolve=>{settleWrite=resolve});
      if(++aReads===1)return response(200,payload("PRIVATE_A","A_PLAYLIST"));
      return new Promise(resolve=>{settleA=resolve});
    };
    const B=async(path,init)=>{record("B",path,init);assert.equal(init.method,"GET");
      return new Promise(resolve=>{settleB=resolve});};
    const C=async(path,init)=>{record("C",path,init);assert.equal(init.method,"GET");
      if(++cReads===1)return response(503,{});
      return new Promise(resolve=>{settleRetry=resolve});};
    await withPlaylistRoute(A,async({node,dom,replaceProvider})=>{
      const rotate=async provider=>React.act(async()=>replaceProvider(provider));
      const hidden=()=>{
        assert.doesNotMatch(node.innerHTML,/PRIVATE_A|PRIVATE_B|FRESH_A|RECOVERED_C|A_PLAYLIST|B_PLAYLIST/);
        assert.equal(node.querySelector(".manage-event-page-shell,form,input"),null);
      };
      assert.match(node.textContent,/PRIVATE_A/);
      await rotate(A);
      assert.equal(calls.length,1,"stable provider and URL do not re-fetch");
      const forms=node.querySelectorAll("form");
      await React.act(async()=>forms[method==="PUT"?0:1].dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true})));
      assert.equal(calls.length,2);
      await rotate(B);
      hidden();
      assert.ok(node.querySelector('[aria-busy="true"]'));
      await rotate(A);
      hidden();
      assert.equal(calls.length,4);
      assert.equal(calls[2].signal.aborted,true);
      await React.act(async()=>settleB(response(200,payload("PRIVATE_B","B_PLAYLIST"))));
      hidden();
      await React.act(async()=>settleWrite(response(200,method==="PUT"?{ok:true,saved:true}:{ok:true,queued:true})));
      hidden();
      assert.equal(calls.length,4,"retired write must not trigger navigation, banner or GET");
      assert.equal(node.querySelector("#playlist-location").textContent,"/manage/events/event-a/youtube-playlist");
      await React.act(async()=>settleA(response(200,payload("FRESH_A","FRESH_PLAYLIST"))));
      assert.match(node.textContent,/FRESH_A/);
      assert.equal(node.querySelector('input[name="playlist_id"]').value,"FRESH_PLAYLIST");
      await rotate(C);
      hidden();
      assert.match(node.querySelector('[role="alert"]').textContent,/同期設定を取得できませんでした/);
      const button=node.querySelector('button[type="button"]');
      assert.equal(button?.textContent.trim(),"同期設定を再取得");
      assert.equal(calls.length,5);
      await React.act(async()=>button.click());
      hidden();
      assert.ok(node.querySelector('[aria-busy="true"]'));
      assert.equal(calls.length,6);
      await React.act(async()=>settleRetry(response(200,payload("RECOVERED_C","C_PLAYLIST",false))));
      assert.match(node.textContent,/RECOVERED_C/);
      assert.equal(node.querySelector('input[name="playlist_id"]').value,"C_PLAYLIST");
      assert.equal(node.querySelector('input[name="playlist_id"]').disabled,true);
      assert.equal(node.querySelectorAll('button[type="submit"]').length,0);
      assert.deepEqual(calls.map(c=>[c.name,c.method]),[["A","GET"],["A",method],["B","GET"],["A","GET"],["C","GET"],["C","GET"]]);
    });
  }
});

test("MIG-0725 U01: unknown write outcome consumes the editable receipt without replay or GET", async () => {
  for (const method of ["PUT", "POST"]) {
    for (const kind of ["503", "throw", "malformed"]) {
      const calls = [];
      await withPlaylistRoute(async (_path, init) => {
        calls.push(init.method);
        if (init.method === "GET") return response(200, routeFixture);
        if (kind === "throw") throw new Error("private provider failure");
        if (kind === "malformed") return response(200, { ok: true });
        return response(503, { ok: false, message: "unconfirmed" });
      }, async ({ node, dom, navigateTo }) => {
        await React.act(async () => navigateTo("/manage/events/event-a/youtube-playlist?saved=1"));
        assert.match(node.textContent, /設定を保存し、同期を予約しました/);
        const forms = [...node.querySelectorAll("form")];
        const form = forms[method === "PUT" ? 0 : 1];
        await React.act(async () => {
          form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
          form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
        });
        assert.deepEqual(calls, ["GET", method]);
        assert.match(node.querySelector('[role="alert"]').textContent, /操作結果を確認できません/);
        assert.doesNotMatch(node.textContent, /設定を保存し、同期を予約しました|private provider failure/);
        assert.match(node.textContent, /OWN_EVENT/);
        assert.equal(node.querySelectorAll('button[type="submit"]').length, 0);
        assert.ok(node.querySelector('input[name="playlist_id"]').disabled);
        await React.act(async () => {
          for (const old of forms) old.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
          node.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
        });
        assert.deepEqual(calls, ["GET", method]);
      });
    }
  }
});

test("MIG-0725 U01: confirmed receipt requires a fresh GET before any new write", async () => {
  for (const method of ["PUT", "POST"]) {
    for (const status of [200, 409]) {
      for (const freshStatus of [200, 503]) {
        let resolveRead;
        const pendingRead = new Promise(resolve => { resolveRead = resolve; });
        let reads = 0;
        const calls = [];
        const fresh = { ...routeFixture, config: { ...routeFixture.config, playlist_id: "FRESH_PLAYLIST" } };
        await withPlaylistRoute(async (_path, init) => {
          calls.push(init.method);
          if (init.method === "GET") return ++reads === 1 ? response(200, routeFixture) : pendingRead;
          return response(status, status === 200
            ? (method === "PUT" ? { ok: true, saved: true } : { ok: true, queued: true })
            : { ok: false, message: "EXPLICIT_DENIAL" });
        }, async ({ node, dom }) => {
          const oldForms = [...node.querySelectorAll("form")];
          const oldInput = node.querySelector('input[name="playlist_id"]');
          oldInput.value = "STALE_EDIT";
          await React.act(async () => {
            oldForms[method === "PUT" ? 0 : 1].dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
          });
          assert.deepEqual(calls, ["GET", method, "GET"]);
          assert.equal(node.querySelector("form"), null);
          await React.act(async () => {
            for (const form of oldForms) form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
          });
          assert.deepEqual(calls, ["GET", method, "GET"]);
          await React.act(async () => resolveRead(response(freshStatus, freshStatus === 200 ? fresh : {})));
          if (freshStatus !== 200) {
            assertIdentityRejected(node);
          } else {
            const input = node.querySelector('input[name="playlist_id"]');
            assert.ok(input && !input.disabled && input !== oldInput);
            assert.equal(input.value, "FRESH_PLAYLIST");
            assert.match(node.textContent, status === 409 ? /EXPLICIT_DENIAL/ : /同期を予約しました/);
            if (status === 200) {
              const expectedParam = method === "PUT" ? "?saved=1" : "?queued=1";
              assert.equal(node.querySelector("#playlist-location").textContent,
                "/manage/events/event-a/youtube-playlist" + expectedParam);
            }
          }
          assert.deepEqual(calls, ["GET", method, "GET"]);
        });
      }
    }
  }
});


test("MIG-0725 U01: JSON media is required for playlist DTO receipts; auth statuses remain authoritative", async () => {
  const form = new FormData();
  const invalidMedia = [null, "", "text/plain", "text/html", "application/jsonp", "application/problem+json", "application/json, text/html"];
  const validMedia = ["application/json", "Application/JSON; charset=UTF-8", "application/json ; charset=utf-8"];
  for (const [method, invoke, payload] of [
    ["GET", fetchFn => readManagePlaylist(fetchFn, "a/b"), fixture],
    ["PUT", fetchFn => saveManagePlaylist(fetchFn, "a/b", form), { ok: true, saved: true }],
    ["POST", fetchFn => queueManagePlaylist(fetchFn, "a/b"), { ok: true, queued: true }],
  ]) {
    for (const media of invalidMedia) {
      let reads = 0;
      const result = await invoke(async () => ({
        status: 200, redirected: false, headers: new Headers(media === null ? {} : { "content-type": media }),
        json: async () => { reads++; return payload; },
      }));
      assert.deepEqual(result, { status: "unavailable" }, String(media));
      assert.equal(reads, 0);
    }
    for (const media of validMedia) {
      const result = await invoke(async () => new Response(JSON.stringify(payload), {
        status: 200, headers: { "content-type": media },
      }));
      assert.equal(result.status, method === "GET" ? "ok" : "success");
    }
    for (const [status, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"]]) {
      const result = await invoke(async () => new Response("not json", { status, headers: { "content-type": "text/html" } }));
      assert.equal(result.status, expected);
    }
    if (method !== "GET") {
      for (const status of [400, 409, 413]) {
        for (const media of invalidMedia) {
          let reads = 0;
          assert.deepEqual(await invoke(async () => ({
            status, redirected: false, headers: new Headers(media === null ? {} : { "content-type": media }),
            json: async () => { reads++; return { ok: false, message: "untrusted" }; },
          })), { status: "unavailable" });
          assert.equal(reads, 0);
        }
        assert.deepEqual(await invoke(async () => response(status, { ok: false, message: "denied" })), { status: "error", message: "denied" });
      }
    }
  }
});

test("MIG-0725 U01: already-aborted playlist operations never invoke transport", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const fetchFn = async () => { calls++; return response(200, fixture); };
  const checks = [];
  assert.deepEqual(await readManagePlaylist(fetchFn, "a/b", controller.signal, value => checks.push(value)), { status: "unavailable" });
  assert.deepEqual(await saveManagePlaylist(fetchFn, "a/b", new FormData(), controller.signal), { status: "unavailable" });
  assert.deepEqual(await queueManagePlaylist(fetchFn, "a/b", controller.signal), { status: "unavailable" });
  assert.equal(calls, 0);
  assert.deepEqual(checks, []);
});

test("MIG-0725 U01: direct playlist receipt fence precedes every GET/PUT/POST status and body", async () => {
  for (const [method,suffix,invoke,payload] of [
    ["GET","",f=>readManagePlaylist(f,"a/b"),fixture],
    ["PUT","",f=>saveManagePlaylist(f,"a/b",new FormData()),{ok:true,saved:true}],
    ["POST","/sync",f=>queueManagePlaylist(f,"a/b"),{ok:true,queued:true}],
  ]) {
    for(const type of ["basic","cors","default","opaque","opaqueredirect","error"]) {
      for(const status of [0,200,201,204,299,300,302,399,400,401,403,404,409,413,429,500,501,503,599,600,401.5]) {
        for(const redirected of [false,true]){
          let calls=0,reads=0;
          const direct=!redirected&&!["opaque","opaqueredirect","error"].includes(type)&&Number.isInteger(status)&&status>=200&&status<=599&&!(status>=300&&status<400);
          const denial=[400,409,413].includes(status);
          const result=await invoke(async(path,init)=>{
            calls++;
            assert.equal(path,"/api/manage/events/a%2Fb/youtube-playlist"+suffix);
            assert.equal(init.method,method);
            assert.equal(init.redirect,"error");
            assert.equal(init.cache,"no-store");
            return {type,status,redirected,headers:new Headers({"content-type":"application/json"}),
              json:async()=>{reads++;return denial?{ok:false,message:"denied"}:status===403?{}:payload}};
          });
          const expected=!direct?"unavailable":status===200?(method==="GET"?"ok":"success"):
            status===401?"anonymous":status===403?"forbidden":status===404?"notFound":
            method==="GET"&&status===501?"unsupported":method!=="GET"&&denial?"error":"unavailable";
          assert.equal(result.status,expected);
          assert.equal(calls,1);
          assert.equal(reads,direct&&(status===200||(method==="GET"&&status===403)||(method!=="GET"&&denial))?1:0);
        }
      }
    }
  }
});

test("MIG-0725 U01: CURRENT query notice scalar/array behavior and JST date formatting", () => {
  const sequences=[[],[""],["1"],["0"],[" 1 "],["1","0"],["0","1"],["1","1"],["",""],["<tag>","&"]];
  for(const saved of sequences)for(const queued of sequences)for(const errors of sequences){
    const params=new URLSearchParams();
    saved.forEach(v=>params.append("saved",v));queued.forEach(v=>params.append("queued",v));errors.forEach(v=>params.append("error",v));
    assert.deepEqual(playlistQueryFeedback(params),{
      saved:saved.length===1&&saved[0]==="1",queued:queued.length===1&&queued[0]==="1",
      error:errors.length>1?errors.join(""):errors[0]||null,
    });
  }
  const reference=new Intl.DateTimeFormat("ja-JP",{timeZone:"Asia/Tokyo",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
  for(const unix of [0,-1,1,1700000000,1779990000,1780000000,-2208988800,8640000000000,-8640000000000,1700000000.5]){
    assert.equal(formatPlaylistTime(unix),reference.format(new Date(unix*1000)));
  }
  for(const unix of [undefined,null])assert.equal(formatPlaylistTime(unix),"未実行");
  for(const unix of [NaN,Infinity,-Infinity,8640000000001,-8640000000001])assert.equal(formatPlaylistTime(unix),"-");
});

test("MIG-0725 U01: synchronization diagnostics and notices retain CURRENT display without false repeated success", () => {
  const config={...fixture.config,last_synced_at:0,last_full_scan_at:8640000000001,next_sync_at:null,
    last_error:"playlist_order_fallback_manual_sort_required"};
  for(const [query,saved,queued,error] of [
    ["saved=1&queued=1&error=%3Ctag%3E",true,true,"<tag>"],
    ["saved=1&saved=0&queued=1&queued=1&error=",false,false,null],
    ["saved=0&saved=1&queued=0&queued=1&error=a&error=b",false,false,"ab"],
    ["saved=1&queued=0",true,false,null],["error=&error=",false,false,""],
  ]){
    const dom=new JSDOM(render({...fixture,config},query));
    try{
      const doc=dom.window.document;
      const banners=[...doc.querySelectorAll(".fn-alert-success")].map(e=>e.textContent);
      assert.equal(banners.some(t=>t.startsWith("設定を保存し")),saved);
      assert.equal(banners.some(t=>t.startsWith("同期を予約")),queued);
      assert.equal(doc.querySelector(".fn-alert-danger")?.textContent??null,error);
      assert.equal(doc.querySelector("tag"),null);
      const cells=[...doc.querySelectorAll(".manage-youtube-status-grid dd")];
      assert.equal(cells[1].textContent,formatPlaylistTime(0));
      assert.equal(cells[2].textContent,"-");
      assert.equal(cells[3].textContent,"なし");
      assert.equal(cells[4].title,config.last_error);
      assert.match(cells[4].textContent,/投稿枠位置への挿入・既存順序補正ができませんでした/);
      assert.match(doc.querySelector(".manage-playlist-info-copy").textContent,/公開予定時刻・作成日時順/);
      assert.match(doc.querySelector(".manage-playlist-info-copy").textContent,/連続枠は先頭の投稿枠/);
      assert.match(doc.querySelector(".manage-playlist-guardrails").textContent,/クライアントID・シークレット・更新トークン/);
      assert.ok(doc.querySelector(".manage-playlist-intro"));
    }finally{dom.window.close()}
  }
});
