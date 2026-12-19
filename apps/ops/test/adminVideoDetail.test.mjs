import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import {
  adminVideoDetailPath,
  adminVideoThumbnailHref,
  adminVideoVisibilityPresentation,
  adminVideoStatusOptionLabel,
  adminVideoVoidReasonLabel,
  adminVideoBackHref,
  formatAdminVideoUnix,
  selectOpenVoidCaseId,
  loadAdminVideoDetail,
} from "../.test-dist/apps/ops/src/api/adminVideoDetail.js";
import {
  createAdminVideoStatusActions,
  createModerationCaseAction,
  safeAdminNextHref,
} from "../.test-dist/apps/ops/src/api/adminVideoStatus.js";
import { CreateModerationCaseForm } from "../.test-dist/apps/ops/src/routes/admin/CreateModerationCaseForm.js";
import { StatusControls, AdminVideoTabs, AdminVideoDetail, adminVideoPublicHref, adminVideoManagementLinks, createAdminVideoMutationGate } from "../.test-dist/apps/ops/src/routes/admin/AdminVideoDetail.js";
import { AdminVideoManagementTabs, AdminVideos, adminVideoReviewPresentation } from "../.test-dist/apps/ops/src/routes/admin/AdminVideos.js";
import { SaveSuccessNotice } from "../.test-dist/apps/ops/src/components/shared/SaveSuccessNotice.js";

const detail = {
  video: {
    id: "video-1", title: "Test", creator_name: "Creator", creator_x_user_id: "x_creator",
    created_at: 1_700_000_000, source_type: "youtube", youtube_video_id: null,
    music: null, credit: null, intro_comment: null, highlights: null,
    production_story: null, stagePermission: null, visibility_status: "pending",
    software_label: null, event_ids: [], customAnswers: [], members: [],
  },
  moderationCases: [],
  openCaseCount: 0,
  openVoidCaseId: null,
  event: "event/1",
  truncated: false,
};
const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});

test("MIG-0729 U01/U02: CURRENT tab labels, icons, active state, filter and cross-SPA links", () => {
  const render = (element, at) => renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: [at] }, element),
  );
  const listHtml = render(React.createElement(AdminVideoManagementTabs, {
    q: "a & b", status: "pending", event: "event/1",
  }), "/admin/videos?status=pending");
  const listDoc = new JSDOM(listHtml).window.document;
  const nav = listDoc.querySelector('nav[aria-label="作品管理メニュー"]');
  assert.ok(nav?.classList.contains("fn-console-resource-tabs"));
  assert.equal(nav.querySelectorAll("a").length, 7);
  const review = [...nav.querySelectorAll("a")].find(a => a.textContent.includes("審査待ち"));
  assert.equal(review?.getAttribute("aria-current"), "page");
  assert.equal(review?.getAttribute("href"), "/admin/videos?q=a+%26+b&status=review&event=event%2F1");
  assert.equal(nav.querySelector('a[href="/admin/youtube-sync"]')?.textContent.trim(), "メタデータ同期");
  assert.equal(nav.querySelector('a[href="/admin/youtube-sync/playlists"]')?.textContent.trim(), "再生リスト同期");
  assert.equal(nav.querySelectorAll("svg").length, 7, "CURRENT resource tabs retain icons");
  const detailHtml = render(React.createElement(AdminVideoTabs, {
    videoId: "video-1", youtubeVideoId: "AbcD1234567", active: "detail",
  }), "/admin/videos/video-1");
  const detailNav = new JSDOM(detailHtml).window.document.querySelector('nav[aria-label="作品管理メニュー"]');
  assert.equal(detailNav.querySelectorAll("a").length, 6);
  assert.equal(detailNav.querySelector('a[aria-current="page"]')?.getAttribute("href"), "/admin/videos/video-1");
  assert.ok(detailNav.querySelector('a[href="/dashboard/edit/video-1?privileged=admin"]'));
  assert.ok(detailNav.querySelector('a[href="/dashboard/edit/video-1/permissions?privileged=admin"]'));
  assert.ok(detailNav.querySelector('a[href="/AbcD1234567"]'));
  assert.ok(detailNav.querySelector('a[href="/admin/audit?table=videos&record=video-1"]'));
});

test("MIG-0729 U02/U03: management tabs respect each destination's exact resource ID contract", () => {
  for (const [id, path, member, audit] of [
    ["video-1", true, true, true], ["日本語😀", true, true, true],
    ["a?#%", true, true, true], ["video/1", true, false, true],
    ["a\\b", true, false, true], ["x".repeat(64), true, true, true],
    ["x".repeat(65), true, false, true], ["x".repeat(256), true, false, true],
    ["x".repeat(257), false, false, true], [" a ", true, false, false],
    [".", false, false, true], ["..", false, false, true],
    ["video%2f1", false, false, true], ["video%2F1", false, false, true],
    ["", false, false, false], ["a\nb", false, false, false],
    ["a\u007fb", false, false, false], ["\uD800", false, false, false],
  ]) {
    const links = adminVideoManagementLinks(id);
    const encoded = path || audit ? encodeURIComponent(id) : "";
    const expected = {
      detail: path ? "/admin/videos/" + encoded : undefined,
      members: member ? "/admin/videos/" + encoded + "/members" : undefined,
      edit: path ? "/dashboard/edit/" + encoded + "?privileged=admin" : undefined,
      permissions: path ? "/dashboard/edit/" + encoded + "/permissions?privileged=admin" : undefined,
      audit: audit ? "/admin/audit?table=videos&record=" + encoded : undefined,
    };
    assert.deepEqual(links, expected);
    const html = renderToStaticMarkup(React.createElement(MemoryRouter, null,
      React.createElement(AdminVideoTabs, { videoId: id, youtubeVideoId: "AbcD1234567", active: "members" })));
    const nav = new JSDOM(html).window.document.querySelector('nav[aria-label="作品管理メニュー"]');
    assert.deepEqual([...nav.querySelectorAll("a")].map(a => a.getAttribute("href")),
      [expected.detail, expected.members, expected.edit, expected.permissions, "/AbcD1234567", expected.audit].filter(Boolean));
    assert.equal(nav.querySelectorAll('[aria-current="page"]').length, member ? 1 : 0);
    assert.equal(nav.querySelectorAll("svg").length, nav.querySelectorAll("a").length);
  }
});

test("MIG-0729 U03a: public tab follows CURRENT videoPageHref for YouTube URLs and safe fallback", () => {
  const youtube = "dQw4w9WgXcQ";
  const checks = [
    { id: "safe_slug", youtube_video_id: youtube, expected: "/" + youtube },
    { id: "safe_slug", youtube_video_id: "https://youtu.be/" + youtube + "?t=30", expected: "/" + youtube },
    { id: "safe_slug", youtube_video_id: "https://www.youtube.com/watch?v=" + youtube, expected: "/" + youtube },
    { id: "safe_slug", youtube_video_id: "https://youtube.com/shorts/" + youtube, expected: "/" + youtube },
    { id: "safe_slug", youtube_video_id: "https://youtube.com/embed/" + youtube, expected: "/" + youtube },
    { id: "safe_slug", youtube_video_id: "https://youtube.com/live/" + youtube, expected: "/" + youtube },
    { id: "safe_slug", youtube_video_id: "https://youtube.com/v/" + youtube, expected: "/" + youtube },
    { id: "safe_slug", youtube_video_id: "https://youtube.com.evil.test/watch?v=" + youtube, expected: "/safe_slug" },
    { id: "safe_slug", youtube_video_id: "javascript:alert(1)", expected: "/safe_slug" },
    { id: "safe_slug", youtube_video_id: "//untrusted.example/abc", expected: "/safe_slug" },
    { id: "safe_slug", youtube_video_id: null, expected: "/safe_slug" },
    { id: "id with space", youtube_video_id: "invalid-id", expected: "/list" },
    { id: "bad/path", youtube_video_id: null, expected: "/list" },
    { id: "bad/path", youtube_video_id: "https://youtu.be/" + youtube, expected: "/" + youtube },
    { id: "safe_slug", youtube_video_id: "https://youtu.be/" + youtube + ".evil", expected: "/safe_slug" },
  ];
  for (const { id, youtube_video_id, expected } of checks) {
    assert.equal(adminVideoPublicHref({ id, youtube_video_id }), expected);
    const html = renderToStaticMarkup(React.createElement(MemoryRouter, null,
      React.createElement(AdminVideoTabs, {
        videoId: id, youtubeVideoId: youtube_video_id, active: "detail",
      })));
    const nav = new JSDOM(html).window.document.querySelector('nav[aria-label="作品管理メニュー"]');
    const link = [...nav.querySelectorAll("a")].find(a => a.textContent.trim() === "公開ページ");
    assert.equal(link?.getAttribute("href"), expected,
      "public tab must use the CURRENT-normalized same-origin public path");
  }
});

test("MIG-0729 U03a: detail footer and public tab share the CURRENT canonical URL", async () => {
  const saved = {
    window: globalThis.window, document: globalThis.document,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "https://flamenode.invalid/admin/videos/video-1",
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  let calls = 0;
  let payload = { ...detail, event: null, video: { ...detail.video,
    youtube_video_id: "https://youtu.be/dQw4w9WgXcQ?t=30" } };
  try {
    await React.act(async () => root.render(React.createElement(MemoryRouter, {
      initialEntries: ["/admin/videos/video-1"],
    }, React.createElement(Routes, null, React.createElement(Route, {
      path: "/admin/videos/:id",
      element: React.createElement(AdminVideoDetail, {
        fetchFn: async () => { calls++; return json(200, payload); },
      }),
    })))));
    assert.equal(calls, 1);
    const publicLinks = [...dom.window.document.querySelectorAll("a")]
      .filter(a => a.textContent.trim() === "公開ページ");
    assert.equal(publicLinks.length, 2, "both six-tab nav and detail footer link are visible");
    for (const link of publicLinks) {
      assert.equal(link.getAttribute("href"), "/dQw4w9WgXcQ");
    }
    const footerLink = dom.window.document.querySelector(
      'nav[aria-label="作品の関連画面"] a[href="/dQw4w9WgXcQ"]');
    assert.equal(footerLink?.getAttribute("target"), "_blank");
    assert.equal(footerLink?.getAttribute("rel"), "noopener noreferrer");
    assert.ok(dom.window.document.querySelector('nav[aria-label="作品の関連画面"] a[href="/admin/videos/video-1/members"]'));
    // A real slash-bearing detail ID is valid for the detail API but not for
    // the current participant endpoint. Neither navigation surface may offer it.
    payload = { ...payload, video: { ...payload.video, id: "video/1" } };
    await React.act(async () => root.render(React.createElement(MemoryRouter, {
      key: "slash", initialEntries: ["/admin/videos/video%2F1"],
    }, React.createElement(Routes, null, React.createElement(Route, {
      path: "/admin/videos/:id",
      element: React.createElement(AdminVideoDetail, {
        fetchFn: async () => { calls++; return json(200, payload); },
      }),
    })))));
    assert.equal(calls, 2);
    const navs = [...dom.window.document.querySelectorAll('nav[aria-label="作品の関連画面"], nav[aria-label="作品管理メニュー"]')];
    assert.equal(navs.length, 2);
    for (const nav of navs) {
      assert.equal(nav.querySelector('a[href$="/members"]'), null);
      assert.ok(nav.querySelector('a[href="/dashboard/edit/video%2F1?privileged=admin"]'));
    }
    assert.match(navs.find(nav => nav.getAttribute("aria-label") === "作品の関連画面").textContent, /参加者設定を開けません/);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    if (saved.window === undefined) delete globalThis.window;
    else globalThis.window = saved.window;
    if (saved.document === undefined) delete globalThis.document;
    else globalThis.document = saved.document;
    if (saved.act === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = saved.act;
  }
});

test("MIG-0729 U01/U02: internal list/detail/reset/pagination links remain in Ops SPA", async () => {
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  const oldActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  const rows = {
    q: "作者", status: "review", event: "event-1",
    paging: { page: 2, pageSize: 50, total: 101 },
    videos: [{ id: "video-1", title: "Test", source_type: "youtube",
      youtube_video_id: null, display_name: "Creator", status: "pending",
      created_at: 1_700_000_000,
      review: { stage_permission_summary: "pending", required_unanswered_count: 2 } }],
    events: [{ id: "event-1", title: "Event" }],
    reviewSummaries: "included", degraded: false,
  };
  const mutations = [];
  const fetchFn = async (path, init) => {
    if (init?.method === "POST") {
      mutations.push({ path, body: JSON.parse(init.body) });
      return json(200, { ok: true, nextHref: "/admin/videos/video-2?event=event-1" });
    }
    if (path.startsWith("/api/admin-read/videos/video-1")) {
      return json(200, { ...detail, event: "event-1" });
    }
    if (path.startsWith("/api/admin-read/videos/video-2")) {
      return json(200, { ...detail, event: "event-1", video: { ...detail.video, id: "video-2" } });
    }
    // The privileged list adapter rejects responses for another search key.
    // Model the server's echoed filters/page rather than reusing page-2 data
    // after back, next, previous and reset navigation.
    const params = new URL(path, "https://flamenode.invalid").searchParams;
    return json(200, {
      ...rows,
      q: params.get("q") ?? "",
      status: params.get("status") ?? "",
      event: params.get("event") ?? "",
      paging: { ...rows.paging, page: Number(params.get("page") ?? "1") },
    });
  };
  function LocationProbe() {
    const location = useLocation();
    return React.createElement("output", { id: "route-location" }, location.pathname + location.search);
  }
  const route = () => dom.window.document.getElementById("route-location").textContent;
  const click = async (label) => {
    const link = [...dom.window.document.querySelectorAll("a")]
      .find(node => node.textContent.trim() === label);
    assert.ok(link, `Expected internal link: ${label}`);
    await React.act(async () => {
      link.dispatchEvent(new dom.window.MouseEvent("click",
        { bubbles: true, cancelable: true, button: 0 }));
    });
  };
  try {
    await React.act(async () => {
      root.render(React.createElement(MemoryRouter, {
        initialEntries: ["/admin/videos?status=review&event=event-1&page=2"],
      },
        React.createElement(LocationProbe),
        React.createElement(Routes, null,
          React.createElement(Route, { path: "/admin/videos",
            element: React.createElement(AdminVideos, { fetchFn }) }),
          React.createElement(Route, { path: "/admin/videos/:id",
            element: React.createElement(AdminVideoDetail, { fetchFn }) }),
        ),
      ));
    });
    assert.equal(route(), "/admin/videos?status=review&event=event-1&page=2");
    await click("詳細");
    assert.equal(route(), "/admin/videos/video-1?event=event-1",
      "an Ops-internal detail link must not force a document reload");
    const next = [...dom.window.document.querySelectorAll("button")]
      .find(node => node.textContent.trim() === "承認して次へ");
    assert.ok(next, "CURRENT next-approval button must be present");
    await React.act(async () => {
      next.dispatchEvent(new dom.window.MouseEvent("click",
        { bubbles: true, cancelable: true, button: 0 }));
    });
    assert.equal(mutations.length, 1, "one approval request only");
    assert.equal(mutations[0].path, "/api/admin/videos/video-1/status");
    assert.equal(mutations[0].body.video_id, "video-1");
    assert.equal(mutations[0].body.and_next, "1");
    assert.equal(route(), "/admin/videos/video-2?event=event-1",
      "approved nextHref must navigate in Ops Router without document reload");
    await click("作品一覧へ");
    assert.equal(route(), "/admin/videos?status=review&event=event-1");
    await click("次へ");
    assert.equal(route(), "/admin/videos?status=review&event=event-1&page=2");
    await click("前へ");
    assert.equal(route(), "/admin/videos?status=review&event=event-1&page=1");
    await click("解除");
    assert.equal(route(), "/admin/videos");
  } finally {
    await React.act(async () => { root.unmount(); });
    dom.window.close();
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldActEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = oldActEnv;
  }
});

test("MIG-0729: Unix dates use explicit Asia/Tokyo time zone", () => {
  assert.match(formatAdminVideoUnix(0), /1970.*01.*01.*09:00/);
  assert.equal(formatAdminVideoUnix(null), "-");
  assert.equal(formatAdminVideoUnix(Number.NaN), "-");
});

test("MIG-0729 U02: admin read retains event context, no-store and exact video identity", async () => {
  let request;
  const ctrl = new AbortController();
  const out = await loadAdminVideoDetail(async (path, init) => {
    request = { path, init };
    return json(200, detail);
  }, "video-1", "event/1", ctrl.signal);
  assert.deepEqual(out, { status: "ok", data: detail });
  assert.equal(request.path, "/api/admin-read/videos/video-1?event=event%2F1");
  assert.equal(request.init.credentials, "same-origin");
  assert.equal(request.init.cache, "no-store");
  assert.notEqual(request.init.signal, ctrl.signal);
  assert.equal(request.init.signal.aborted, false);
  assert.equal(adminVideoDetailPath("video/1", "event/1"), "/admin/videos/video%2F1?event=event%2F1");
  assert.equal(adminVideoBackHref("event/1"), "/admin/videos?status=review&event=event%2F1");
  assert.equal(adminVideoBackHref(null), "/admin/videos");
});

test("MIG-0729 U02: 404, 403, invalid DTO and mismatched private detail are fail-closed", async () => {
  assert.deepEqual(await loadAdminVideoDetail(async () => json(404, {}), "video-1", null),
    { status: "notFound" });
  assert.deepEqual(await loadAdminVideoDetail(async () => json(403, { redirect: "/dashboard" }), "video-1", null),
    { status: "forbidden", redirect: "/dashboard" });
  assert.deepEqual(await loadAdminVideoDetail(async () => json(200, { ...detail, event: null, video: { ...detail.video, id: "other" } }), "video-1", null),
    { status: "invalid" });
  assert.deepEqual(await loadAdminVideoDetail(async () => json(200, { ...detail, event: null, moderationCases: "invalid" }), "video-1", null),
    { status: "invalid" });
  for (const fn of [
    async () => new Response("{", { status: 200, headers: { "Content-Type": "application/json" } }),
    async () => new Response(new ReadableStream({ start(controller) {
      controller.error(new Error("private-provider-detail"));
    } }), { status: 200, headers: { "Content-Type": "application/json" } }),
  ]) assert.deepEqual(await loadAdminVideoDetail(fn, "video-1", null), { status: "invalid" });
  assert.deepEqual(await loadAdminVideoDetail(async () => json(503, {}), "video-1", null),
    { status: "unavailable" });
  assert.deepEqual(await loadAdminVideoDetail(async () => { throw new Error("offline"); }, "video-1", null),
    { status: "unavailable" });
  assert.deepEqual(await loadAdminVideoDetail(async () => new Response("{", { status: 401 }), "video-1", null),
    { status: "anonymous" });
  assert.deepEqual(await loadAdminVideoDetail(async () => new Response("{", { status: 403 }), "video-1", null),
    { status: "forbidden" });
  const controller = new AbortController();
  assert.deepEqual(await loadAdminVideoDetail(async () => {
    controller.abort();
    return new Response("{", { status: 200 });
  }, "video-1", null, controller.signal), { status: "unavailable" });
  assert.deepEqual(await loadAdminVideoDetail(async () => json(200, detail), "", null),
    { status: "notFound" });
});

test("MIG-0729 T03: only same-video open void-transition case can unlock voided status", () => {
  const other = { id: "other", case_type: "operator", status: "open" };
  const voidCase = { id: "void", case_type: "void", status: "open" };
  const duplicateCase = { id: "dup", case_type: "duplicate", status: "open" };
  const rightsCase = { id: "rights", case_type: "rights", status: "open" };
  assert.equal(selectOpenVoidCaseId([other, voidCase]), "void");
  assert.equal(selectOpenVoidCaseId([other, duplicateCase]), "dup");
  assert.equal(selectOpenVoidCaseId([other, rightsCase]), "rights");
  assert.equal(selectOpenVoidCaseId([rightsCase, voidCase]), "void");
  assert.equal(selectOpenVoidCaseId([duplicateCase, voidCase]), "void");
  assert.equal(selectOpenVoidCaseId([other]), null,
    "an unrelated operator case cannot satisfy the server's void-case precondition");
  assert.equal(selectOpenVoidCaseId([{ ...voidCase, status: "closed" }]), null);
  assert.equal(selectOpenVoidCaseId([{ ...voidCase, status: "resolved" }, other]), null);
  assert.equal(selectOpenVoidCaseId([other, { ...voidCase, status: "open" }]), "void");
  assert.equal(selectOpenVoidCaseId([]), null);
});

test("MIG-0729 T03: unrelated case cannot unlock voided, an open void case can", async () => {
  // A server-side static render starts with status=voided. Exercise the actual
  // controlled select before asserting the conditional warning and disabled button.
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  let writes = 0;
  const actions = {
    approve: async () => ({ ok: true }),
    approveAndNext: async () => ({ ok: true }),
    setStatus: async () => { writes++; return { ok: true }; },
  };
  const base = {
    ...detail,
    video: { ...detail.video, visibility_status: "voided" },
    moderationCases: [{ id: "operator-1", case_type: "operator", status: "open" }],
    openVoidCaseId: "operator-1", // The read DTO's legacy fallback is untrusted.
  };
  try {
    await React.act(async () => {
      root.render(React.createElement(StatusControls, {
        data: base, eventId: null, onRefresh: () => {}, actions,
      }));
    });
    const select = dom.window.document.querySelector('select.fn-select');
    assert.ok(select);
    await React.act(async () => {
      select.value = "pending";
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    const apply = [...dom.window.document.querySelectorAll("button")]
      .find(button => button.textContent.trim() === "適用");
    assert.ok(apply);
    assert.equal(apply.disabled, true, "unrelated operator case must not authorize un-void");
    assert.match(dom.window.document.body.textContent,
      /voided解除には open な moderation case が必要/);
    assert.equal(writes, 0);
    await React.act(async () => {
      root.render(React.createElement(StatusControls, {
        data: {
          ...base,
          moderationCases: [
            { id: "operator-1", case_type: "operator", status: "open" },
            { id: "rights-1", case_type: "rights", status: "open" },
            { id: "void-1", case_type: "void", status: "open" },
          ],
          openVoidCaseId: "void-1",
        },
        eventId: null, onRefresh: () => {}, actions,
      }));
    });
    assert.equal(apply.disabled, false, "matching open void case enables un-void");
    assert.match(dom.window.document.body.textContent,
      /voided解除に case_id=void-1 を送信します/);
    await React.act(async () => {
      root.render(React.createElement(StatusControls, {
        data: {
          ...base,
          moderationCases: [
            { id: "operator-1", case_type: "operator", status: "open" },
            { id: "dup-1", case_type: "duplicate", status: "open" },
          ],
          openVoidCaseId: "dup-1",
        },
        eventId: null, onRefresh: () => {}, actions,
      }));
    });
    assert.equal(apply.disabled, false, "open duplicate void-transition case enables un-void");
    assert.match(dom.window.document.body.textContent,
      /voided解除に case_id=dup-1 を送信します/);
  } finally {
    await React.act(async () => { root.unmount(); });
    dom.window.close();
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalActEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = originalActEnv;
  }
});

test("MIG-0729 T01/T02: status action preserves event, approval and approved-next markers", async () => {
  const calls = [];
  const fetchFn = async (path, init) => {
    calls.push({ path, init, body: JSON.parse(init.body) });
    return json(200, { ok: true, nextHref: "/admin/videos/next-video?event=e1" });
  };
  const actions = createAdminVideoStatusActions(fetchFn);
  const fd = new FormData();
  fd.set("video_id", "video-1");
  fd.set("review_event_id", "e1");
  assert.deepEqual(await actions.approve(fd), { ok: true },
    "ordinary approval must not consume a next receipt");
  assert.equal(calls[0].path, "/api/admin/videos/video-1/status");
  assert.deepEqual(calls[0].body, { video_id: "video-1", status: "public", reason: "", review_event_id: "e1" });
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(calls[0].init.cache, "no-store");
  assert.deepEqual(await actions.approveAndNext(fd), {
    ok: true, nextHref: "/admin/videos/next-video?event=e1",
  });
  assert.deepEqual(calls[1].body, {
    video_id: "video-1", status: "public", reason: "", review_event_id: "e1", and_next: "1",
  });
});

test("MIG-0729 T03: void removal sends case_id, no client-side request on invalid target", async () => {
  const calls = [];
  const actions = createAdminVideoStatusActions(async (url, init) => {
    calls.push([url, JSON.parse(init.body)]);
    return json(200, { ok: true });
  });
  const fd = new FormData();
  fd.set("video_id", "v1");
  fd.set("status", "pending");
  fd.set("case_id", "case-1");
  assert.equal((await actions.setStatus(fd)).ok, true);
  assert.equal(calls[0][1].case_id, "case-1");
  fd.set("status", "admin");
  assert.equal((await actions.setStatus(fd)).ok, false);
  assert.equal(calls.length, 1);
});


test("MIG-0729 U02: all provisional mutation targets preserve exact video identity or make no request", async () => {
  const calls = [];
  const fetchFn = async (path, init) => {
    calls.push({ path, body: JSON.parse(init.body) });
    return json(200, { ok: true });
  };
  const actions = createAdminVideoStatusActions(fetchFn);
  const create = createModerationCaseAction(fetchFn);
  const modes = [
    [actions.approve, true], [actions.approveAndNext, true],
    [actions.setStatus, true], [create, false],
  ];
  const fd = (ids) => {
    const form = new FormData();
    for (const id of ids) form.append("video_id", id);
    form.set("status", "private");
    form.set("case_type", "void");
    return form;
  };
  const rejected = [
    [], [""], [" "], [" v1"], ["v1 "], ["\tv1"], ["v1\n"],
    ["v\u0000x"], ["v\u007fx"], ["."], [".."], ["v%2fx"], ["v%2Fx"],
    ["x".repeat(257)], ["v1", "v1"], ["v1", "v2"],
    [new Blob(["v1"], { type: "text/plain" })],
  ];
  for (const [action] of modes) {
    for (const ids of rejected) {
      const before = calls.length;
      const result = await action(fd(ids));
      assert.equal(result.ok, false, String(ids));
      assert.notEqual(result.retryable, true, "local rejection is not an uncertain write");
      assert.equal(calls.length, before, "invalid target must never fetch");
    }
  }
  // Preserve CURRENT's valid string normalization of other form fields.
  // Do not infer server support for every escaped provisional route ID.
  for (const id of ["v1", "v 1", "v/1", "動画😀", "v%20x", "x".repeat(256)]) {
    for (const [action, pathBased] of modes) {
      const before = calls.length;
      const result = await action(fd([id]));
      assert.equal(result.ok, true, id);
      assert.equal(calls.length, before + 1);
      const sent = calls.at(-1);
      assert.equal(sent.body.video_id, id);
      assert.equal(sent.path, pathBased
        ? "/api/admin/videos/" + encodeURIComponent(id) + "/status"
        : "/api/admin/moderation/cases");
      if (pathBased) {
        assert.equal(decodeURIComponent(sent.path.split("/")[4]), id);
      }
    }
  }
});

test("MIG-0729 T04: moderator case keys, HTTP denial, malformed and 500 success-shaped responses", async () => {
  const calls = [];
  const action = createModerationCaseAction(async (path, init) => {
    calls.push({ path, init, body: JSON.parse(init.body) });
    return json(200, { ok: true, message: "created", pendingPublicReflection: true });
  });
  const fd = new FormData();
  for (const [key, value] of Object.entries({
    video_id: "v1", case_type: "void", public_reason: "reason",
    private_note: "note", due_at: "", related_x_user_id: "x",
    video_status: "pending",
  })) fd.set(key, value);
  assert.deepEqual(await action(fd), { ok: true, message: "created", pendingPublicReflection: true });
  assert.equal(calls[0].path, "/api/admin/moderation/cases");
  assert.deepEqual(calls[0].body, {
    case_type: "void", public_reason: "reason", private_note: "note",
    due_at: "", related_x_user_id: "x", video_status: "pending", video_id: "v1",
  });
  const denied = createModerationCaseAction(async () => json(403, { ok: true }));
  assert.equal((await denied(fd)).ok, false, "403 cannot be promoted to success");
  const failed = createModerationCaseAction(async () => json(500, { ok: true }));
  assert.equal((await failed(fd)).ok, false, "500 cannot be promoted to success");
  const invalid = createModerationCaseAction(async () => json(200, { status: "ok" }));
  assert.equal((await invalid(fd)).ok, false, "malformed JSON cannot be promoted to success");
  const badFlag = createModerationCaseAction(async () => json(200, { ok: true, pendingPublicReflection: "true" }));
  assert.equal((await badFlag(fd)).ok, false, "malformed reflection flag must not be treated as success");
});

test("MIG-0729 U02: 400/422 validation must not refresh; 409/5xx conflicts do", async () => {
  const fd = new FormData();
  fd.set("video_id", "video-1");
  fd.set("status", "private");
  for (const [httpStatus, body, expectRetryable] of [
    [400, { ok: false, message: "invalid", retryable: false }, false],
    [422, { ok: false, message: "invalid" }, false],
    [409, { ok: false, message: "conflict", retryable: false }, true],
    [500, { ok: false, message: "unavailable" }, true],
    [400, { ok: false, message: "recheck", retryable: true }, true],
  ]) {
    const action = createAdminVideoStatusActions(async () => json(httpStatus, body)).setStatus;
    const result = await action(fd);
    assert.equal(result.ok, false, String(httpStatus));
    assert.equal(result.retryable === true, expectRetryable, String(httpStatus));
    assert.equal(result.message, body.message);
  }
  const spoofedSuccess = createAdminVideoStatusActions(async () => json(400, { ok: true, message: "invalid" }));
  assert.equal((await spoofedSuccess.setStatus(fd)).ok, false,
    "HTTP validation failure must never become success even if JSON says ok:true");
});

test("MIG-0729 U02: only HTTP 200 is a committed mutation receipt", async () => {
  const form = new FormData();
  form.set("video_id", "v1");
  form.set("status", "private");
  form.set("case_type", "void");
  const unknown = {
    ok: false,
    message: "通信状態を確認し、作品の現在の状態を再取得してください。",
    retryable: true, outcomeUnknown: true,
  };
  const statuses = [201, 202, 203, 204, 205, 206, 207, 208, 226];
  for (const kind of ["approve", "approveAndNext", "setStatus", "moderation"]) {
    for (const status of statuses) {
      let calls = 0;
      const response = status === 204 || status === 205
        ? new Response(null, { status })
        : json(status, { ok: true, message: "uncommitted acknowledgement" });
      const fetchFn = async (_path, init) => {
        calls++;
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "manual");
        return response;
      };
      const action = kind === "moderation" ? createModerationCaseAction(fetchFn)
        : createAdminVideoStatusActions(fetchFn)[kind];
      assert.deepEqual(await action(form), unknown, `HTTP ${status} is not a committed receipt`);
      assert.equal(calls, 1, "an uncertain status must never replay the mutation");
      assert.equal(response.bodyUsed, false, "unexpected 2xx body must not be accepted or consumed");
    }
  }
});

test("MIG-0729 U02: all provisional writes refuse redirect and opaque receipts without reading or replaying them", async () => {
  const form = new FormData();
  form.set("video_id", "v1");
  form.set("status", "private");
  form.set("case_type", "void");
  form.set("private_note", "PRIVATE_NOTE_CANARY");
  form.set("review_event_id", "e1");
  const invalid = {
    ok: false, message: "通信状態を確認し、作品の現在の状態を再取得してください。", retryable: true, outcomeUnknown: true,
  };
  const receipts = [
    ...[300, 301, 302, 303, 304, 305, 307, 308, 399].map(status => ({ status, type: "basic", redirected: false })),
    { status: 0, type: "opaqueredirect", redirected: false },
    { status: 0, type: "opaque", redirected: false },
    { status: 0, type: "error", redirected: false },
    ...[200, 401, 403, 404, 409, 500].map(status => ({ status, type: "basic", redirected: true })),
  ];
  for (const [index, kind] of ["approve", "approveAndNext", "setStatus", "moderation"].entries()) {
    for (const receipt of receipts) {
      let calls = 0, bodyReads = 0;
      const fetchFn = async (path, init) => {
        calls++;
        assert.equal(path, index === 3 ? "/api/admin/moderation/cases" : "/api/admin/videos/v1/status");
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "manual");
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.cache, "no-store");
        const body = JSON.parse(init.body);
        assert.equal(body.video_id, "v1");
        if (kind === "moderation") assert.equal(body.private_note, "PRIVATE_NOTE_CANARY");
        if (kind === "approveAndNext") assert.equal(body.and_next, "1");
        return {
          ...receipt,
          async json() {
            bodyReads++;
            return { ok: true, message: "PRIVATE_REDIRECT_CANARY", nextHref: "/admin/videos/other?event=e1" };
          },
        };
      };
      const action = kind === "moderation" ? createModerationCaseAction(fetchFn)
        : createAdminVideoStatusActions(fetchFn)[kind];
      assert.deepEqual(await action(form), invalid);
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0);
    }
  }
  let calls = 0;
  const success = createAdminVideoStatusActions(async (_path, init) => {
    calls++;
    assert.equal(init.redirect, "manual");
    return json(200, { ok: true, nextHref: "/admin/videos/next?event=e1" });
  });
  assert.deepEqual(await success.approveAndNext(form),
    { ok: true, nextHref: "/admin/videos/next?event=e1" });
  assert.equal(calls, 1);
  const failure = createModerationCaseAction(async (_path, init) => {
    calls++;
    assert.equal(init.redirect, "manual");
    throw Error("PRIVATE_NETWORK_CANARY");
  });
  assert.deepEqual(await failure(form), invalid);
  assert.equal(calls, 2);
});

test("MIG-0729 U02: nextHref must stay within admin review detail or CURRENT queue fallback", () => {
  for (const link of ["/admin/videos/next", "/admin/videos/next?event=e1",
    "/admin/videos?status=review", "/admin/videos?status=review&event=e1"]) {
    assert.equal(safeAdminNextHref(link), true, link);
  }
  for (const link of [
    "https://evil.example/", "//evil.example", "/admin", "/admin/videos",
    "/admin/videos/../audit", "/admin/videos/foo/members",
    "/admin/videos/next\\evil.example", "/admin/videos/next\n",
    "/admin/videos/next#fragment",
  ]) {
    assert.equal(safeAdminNextHref(link), false, link);
  }
});


test("MIG-0729 U02: status and case save notices retain CURRENT pending-public-reflection warning", () => {
  const pending = renderToStaticMarkup(React.createElement(SaveSuccessNotice, {
    message: "保存しました。",
    pendingPublicReflection: true,
  }));
  assert.match(pending, /保存しました。/);
  assert.match(pending, /公開ページへの反映は、静的データの再生成が完了するまで/);
  const settled = renderToStaticMarkup(React.createElement(SaveSuccessNotice, {
    message: "保存しました。",
    pendingPublicReflection: false,
  }));
  assert.doesNotMatch(settled, /静的データの再生成/);
});

test("MIG-0729 U02: pending public reflection remains visible after successful same-video refresh", async () => {
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  const oldActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const dom = new JSDOM("<!doctype html><div id=\"root\"></div>", { url: "https://flamenode.invalid" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  let refreshed = 0;
  const actions = {
    approve: async () => ({ ok: true, message: "承認しました。", pendingPublicReflection: true }),
    approveAndNext: async () => ({ ok: true }),
    setStatus: async () => ({ ok: true }),
  };
  const props = { data: detail, eventId: null, onRefresh: () => { refreshed++; }, actions };
  try {
    await React.act(async () => { root.render(React.createElement(StatusControls, props)); });
    const button = [...dom.window.document.querySelectorAll("button")].find(
      b => b.textContent.trim() === "承認",
    );
    assert.ok(button, "CURRENT approval button must exist");
    await React.act(async () => {
      button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(refreshed, 1);
    const notice = "公開ページへの反映は、静的データの再生成が完了するまで";
    assert.ok(dom.window.document.body.textContent.includes(notice));
    // Refresh changes the status, not the video identity: the success notice must persist.
    await React.act(async () => {
      root.render(React.createElement(StatusControls, {
        ...props, data: { ...detail, video: { ...detail.video, visibility_status: "public" } },
      }));
    });
    assert.ok(dom.window.document.body.textContent.includes(notice),
      "status sync must not clear a just-saved public reflection notice");
    // Navigation to another video must not retain the previous video's private result.
    await React.act(async () => {
      root.render(React.createElement(StatusControls, {
        ...props, data: { ...detail, video: { ...detail.video, id: "video-2", visibility_status: "pending" } },
      }));
    });
    assert.ok(!dom.window.document.body.textContent.includes(notice));
  } finally {
    await React.act(async () => { root.unmount(); });
    dom.window.close();
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldActEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = oldActEnv;
  }
});

test("MIG-0729 U02: moderation form matches CURRENT visible field names", () => {
  const markup = renderToStaticMarkup(React.createElement(CreateModerationCaseForm, {
    videoId: "v1", action: async () => ({ ok: true }), onRefresh: () => {},
  }));
  for (const key of ["video_id", "case_type", "public_reason", "private_note", "due_at", "related_x_user_id", "video_status"]) {
    assert.match(markup, new RegExp(`name="${key}"`));
  }
  assert.match(markup, /モデレーションケースを作成/);
});


// Deferred HTTP receipts reproduce navigation races without resubmitting or
// aborting a possibly committed mutation.
function deferredReceipt() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function withMutationDom(run) {
  const saved = Object.fromEntries(["window", "document", "FormData", "IS_REACT_ACT_ENVIRONMENT"]
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid" });
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, FormData: dom.window.FormData,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await run({ dom, root });
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

test("MIG-0729 U02: deferred approval receipts cannot navigate or refresh another video or a fresh A visit", async () => {
  for (const scenario of ["switch", "return", "reject", "event", "unmount"]) {
    await withMutationDom(async ({ dom, root }) => {
      const old = deferredReceipt();
      const calls = [], next = [], refreshes = [];
      const actions = {
        approve: async () => ({ ok: true }),
        approveAndNext: form => {
          calls.push([form.get("video_id"), form.get("review_event_id")]);
          return old.promise;
        },
        setStatus: async () => ({ ok: true }),
      };
      const render = async (id, eventId = "event-a") => React.act(async () => {
        root.render(id === null ? null : React.createElement(StatusControls, {
          data: { ...detail, video: { ...detail.video, id } },
          eventId, actions, onNext: href => next.push([id, href]),
          onRefresh: () => refreshes.push(id),
        }));
      });
      const clickNext = async () => React.act(async () => {
        const btn = [...dom.window.document.querySelectorAll("button")]
          .find(b => b.textContent.trim() === "承認して次へ");
        assert.ok(btn && !btn.disabled);
        btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
      });
      await render("video-a");
      await clickNext();
      assert.deepEqual(calls, [["video-a", "event-a"]]);
      if (scenario === "unmount") await render(null);
      else if (scenario === "event") await render("video-a", "event-b");
      else {
        await render("video-b");
        if (scenario === "return") await render("video-a");
      }
      await React.act(async () => {
        if (scenario === "reject") old.reject(new Error("OLD_FAILURE"));
        else old.resolve({ ok: true, message: "OLD_RECEIPT", nextHref: "/admin/videos/next-from-a" });
      });
      assert.deepEqual(next, [], scenario);
      assert.deepEqual(refreshes, [], scenario);
      assert.equal(calls.length, 1, "never automatically retry POST");
      assert.doesNotMatch(dom.window.document.body.textContent, /OLD_RECEIPT|通信状態を確認/);
      if (scenario !== "unmount") {
        const btn = [...dom.window.document.querySelectorAll("button")]
          .find(b => b.textContent.trim() === "承認して次へ");
        assert.ok(btn && !btn.disabled, "new view has its own write state");
      }
    });
  }
});

test("MIG-0729 U02: same-view deferred approval-and-next still uses the accepted nextHref once", async () => {
  await withMutationDom(async ({ dom, root }) => {
    const receipt = deferredReceipt();
    const next = [], refreshes = [], calls = [];
    const actions = {
      approve: async () => ({ ok: true }),
      approveAndNext: form => { calls.push(form.get("video_id")); return receipt.promise; },
      setStatus: async () => ({ ok: true }),
    };
    await React.act(async () => root.render(React.createElement(StatusControls, {
      data: detail, eventId: null, actions,
      onNext: href => next.push(href), onRefresh: () => refreshes.push(true),
    })));
    const btn = [...dom.window.document.querySelectorAll("button")]
      .find(b => b.textContent.trim() === "承認して次へ");
    await React.act(async () => btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })));
    await React.act(async () => receipt.resolve({ ok: true, nextHref: "/admin/videos/next" }));
    assert.deepEqual(calls, ["video-1"]);
    assert.deepEqual(next, ["/admin/videos/next"]);
    assert.deepEqual(refreshes, []);
  });
});

test("MIG-0729 U02: stale moderation case receipt cannot reset a different or returning video's form", async () => {
  for (const scenario of ["switch", "return", "reject", "retryable"]) {
    await withMutationDom(async ({ dom, root }) => {
      const old = deferredReceipt();
      const calls = [], refreshes = [];
      const action = fd => { calls.push([fd.get("video_id"), fd.get("private_note")]); return old.promise; };
      const render = id => React.act(async () => root.render(React.createElement(CreateModerationCaseForm, {
        videoId: id, action, onRefresh: () => refreshes.push(id),
      })));
      await render("video-a");
      dom.window.document.querySelector('[name="private_note"]').value = "original A";
      await React.act(async () => dom.window.document.querySelector("form")
        .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
      assert.deepEqual(calls, [["video-a", "original A"]]);
      await render("video-b");
      if (scenario === "return") await render("video-a");
      const note = dom.window.document.querySelector('[name="private_note"]');
      note.value = "new view unsaved note";
      await React.act(async () => {
        if (scenario === "reject") old.reject(new Error("OLD_FAILURE"));
        else if (scenario === "retryable") old.resolve({ ok: false, retryable: true, message: "OLD_FAILURE" });
        else old.resolve({ ok: true, message: "OLD_CASE_RECEIPT" });
      });
      assert.equal(note.value, "new view unsaved note");
      assert.deepEqual(refreshes, []);
      assert.equal(calls.length, 1);
      assert.doesNotMatch(dom.window.document.body.textContent, /OLD_CASE_RECEIPT|OLD_FAILURE|通信状態を確認/);
      assert.equal(dom.window.document.querySelector('button[type="submit"]').disabled, false);
    });
  }
});

test("MIG-0729 T04: current-view moderation success resets fields and refreshes exactly once", async () => {
  await withMutationDom(async ({ dom, root }) => {
    const receipt = deferredReceipt();
    const calls = [], refreshes = [];
    await React.act(async () => root.render(React.createElement(CreateModerationCaseForm, {
      videoId: "video-a",
      action: fd => { calls.push(fd.get("video_id")); return receipt.promise; },
      onRefresh: () => refreshes.push(true),
    })));
    const note = dom.window.document.querySelector('[name="private_note"]');
    note.value = "original";
    await React.act(async () => dom.window.document.querySelector("form")
      .dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    await React.act(async () => receipt.resolve({ ok: true, message: "CASE_OK" }));
    assert.deepEqual(calls, ["video-a"]);
    assert.deepEqual(refreshes, [true]);
    assert.equal(note.value, "");
    assert.match(dom.window.document.body.textContent, /CASE_OK/);
  });
});


test("MIG-0729 U02: detail response must echo the Hono-normalized event context", async () => {
  for (const event of ["event/1", " event/1 ", null, "", "   "]) {
    const expected = event?.trim() || null;
    const payload = { ...detail, event: expected };
    let path;
    const result = await loadAdminVideoDetail(async url => {
      path = url;
      return json(200, payload);
    }, "video-1", event);
    assert.deepEqual(result, { status: "ok", data: payload });
    assert.equal(path, "/api/admin-read/videos/video-1" +
      (event ? "?event=" + encodeURIComponent(event) : ""));
    for (const wrong of [null, "", "other-event", " event/1 "].filter(x => x !== expected)) {
      assert.deepEqual(await loadAdminVideoDetail(async () =>
        json(200, { ...payload, event: wrong }), "video-1", event),
      { status: "invalid" }, "reject event echo " + JSON.stringify([event, wrong]));
    }
  }
});

test("MIG-0729 U02: mounted detail rejects another event response before enabling writes", async () => {
  await withMutationDom(async ({ dom, root }) => {
    const gets = [], posts = [];
    const receipt = deferredReceipt();
    const fetchFn = async (path, init) => {
      if (init.method === "POST") {
        posts.push({ path, body: JSON.parse(init.body) });
        return receipt.promise;
      }
      gets.push(path);
      const event = new URL(path, "https://flamenode.invalid").searchParams.get("event");
      return json(200, {
        ...detail,
        // The same video ID is not sufficient to accept a stale event DTO.
        event: event === "event-b" ? "event-a" : event,
        video: { ...detail.video, title: event === "event-b" ? "WRONG_EVENT_DTO" : "SCOPED_" + event },
      });
    };
    let navigate;
    function Probe() {
      navigate = useNavigate();
      const location = useLocation();
      return React.createElement("output", { id: "route-location" }, location.pathname + location.search);
    }
    const go = path => React.act(async () => { navigate(path); });
    const findApprove = () => [...dom.window.document.querySelectorAll("button")]
      .find(b => b.textContent.trim() === "承認して次へ");
    await React.act(async () => root.render(React.createElement(MemoryRouter, {
      initialEntries: ["/admin/videos/video-1?event=event-a"],
    }, React.createElement(Probe), React.createElement(Routes, null,
      React.createElement(Route, { path: "/admin/videos/:id",
        element: React.createElement(AdminVideoDetail, { fetchFn }) }),
    ))));
    assert.match(dom.window.document.body.textContent, /SCOPED_event-a/);
    assert.ok(findApprove());
    await React.act(async () => findApprove().dispatchEvent(
      new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })));
    assert.deepEqual(posts, [{ path: "/api/admin/videos/video-1/status",
      body: { video_id: "video-1", status: "public", reason: "", review_event_id: "event-a", and_next: "1" } }]);
    await go("/admin/videos/video-1?event=event-b");
    assert.match(dom.window.document.body.textContent, /作品詳細を取得できませんでした/);
    assert.doesNotMatch(dom.window.document.body.textContent, /WRONG_EVENT_DTO|SCOPED_event-a/);
    assert.equal(findApprove(), undefined);
    assert.equal(dom.window.document.querySelector('[name="private_note"]'), null);
    const beforeReceipt = gets.length;
    await React.act(async () => receipt.resolve(json(200, {
      ok: true, message: "OLD_RECEIPT", nextHref: "/admin/videos/other?event=event-a",
    })));
    assert.equal(dom.window.document.getElementById("route-location").textContent,
      "/admin/videos/video-1?event=event-b");
    assert.equal(gets.length, beforeReceipt, "stale write may not refresh the new route");
    assert.equal(posts.length, 1, "never replay a possibly committed write");
    assert.doesNotMatch(dom.window.document.body.textContent, /OLD_RECEIPT/);
    await go("/admin/videos/video-1?event=event-c");
    assert.match(dom.window.document.body.textContent, /SCOPED_event-c/);
    assert.ok(findApprove(), "valid matching detail can still render write controls");
  });
});


test("MIG-0729 U01/U02: same-URL transport rotation retires old private list and detail, and explicit GET retries recover", async () => {
  for (const kind of ["list","detail"]) {
    await withMutationDom(async ({dom,root}) => {
      const doc=dom.window.document;
      const route=kind==="list"?"/admin/videos?status=review&event=event%2F1&page=1":
        "/admin/videos/video-1?event=event%2F1";
      const apiPath=kind==="list"?"/api/admin-read/videos?status=review&event=event%2F1&page=1":
        "/api/admin-read/videos/video-1?event=event%2F1";
      const Screen=kind==="list"?AdminVideos:AdminVideoDetail;
      const payload=title=>kind==="detail"?{...detail,video:{...detail.video,title}}:{
        q:"",status:"review",event:"event/1",paging:{page:1,pageSize:50,total:1},
        videos:[{id:"video-1",title,source_type:"youtube",youtube_video_id:null,display_name:"Creator",
          status:"pending",created_at:1700000000,review:{stage_permission_summary:"—",required_unanswered_count:0}}],
        events:[],eventOptionsPaging:{offset:0,hasMore:false},reviewSummaries:"included",degraded:false,
      };
      const calls=[],lateB=deferredReceipt(),freshA=deferredReceipt(),retryD=deferredReceipt();
      let aReads=0,dReads=0;
      const transport=(name,read)=>async(path,init)=>{
        calls.push({name,path,method:init.method,signal:init.signal});
        assert.equal(init.method,"GET","read generation must never dispatch writes");
        assert.equal(path,apiPath);
        assert.equal(init.cache,"no-store");
        return read();
      };
      const A=transport("A",()=>++aReads===1?json(200,payload("PRIVATE_A_FIRST")):freshA.promise);
      const B=transport("B",()=>lateB.promise);
      const C=transport("C",()=>json(403,{}));
      const D=transport("D",()=>++dReads===1?json(503,{}):retryD.promise);
      const render=fetchFn=>React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:[route]},
        React.createElement(Routes,null,React.createElement(Route,{path:kind==="list"?"/admin/videos":"/admin/videos/:id",
          element:React.createElement(Screen,{fetchFn})})))));
      const hidden=()=>{
        assert.doesNotMatch(doc.body.textContent,/PRIVATE_A_FIRST|PRIVATE_B_LATE|PRIVATE_A_FRESH|PRIVATE_D_FRESH/);
        assert.equal(doc.querySelectorAll("table,form,a,[name=private_note]").length,0);
      };
      await render(A);
      assert.match(doc.body.textContent,/PRIVATE_A_FIRST/);
      assert.equal(calls.length,1);
      await render(A);
      assert.equal(calls.length,1,"stable provider and URL must not issue another GET");
      await render(B);
      hidden();
      assert.ok(doc.querySelector('[aria-busy="true"]'));
      assert.equal(calls.length,2);
      await render(A);
      hidden();
      assert.ok(doc.querySelector('[aria-busy="true"]'));
      assert.equal(calls.length,3);
      assert.equal(calls[1].signal.aborted,true);
      await React.act(async()=>lateB.resolve(json(200,payload("PRIVATE_B_LATE"))));
      hidden();
      assert.ok(doc.querySelector('[aria-busy="true"]'));
      await React.act(async()=>freshA.resolve(json(200,payload("PRIVATE_A_FRESH"))));
      assert.match(doc.body.textContent,/PRIVATE_A_FRESH/);
      assert.doesNotMatch(doc.body.textContent,/PRIVATE_A_FIRST|PRIVATE_B_LATE/);
      await render(C);
      hidden();
      assert.match(doc.querySelector('[role="alert"]').textContent,/権限がありません/);
      assert.equal(doc.querySelector("button"),null);
      assert.equal(calls.length,4);
      await render(D);
      hidden();
      assert.match(doc.querySelector('[role="alert"]').textContent,/取得できませんでした/);
      const retry=doc.querySelector("button");
      assert.equal(retry?.textContent.trim(),kind==="list"?"作品一覧を再取得":"作品詳細を再取得");
      assert.equal(calls.length,5);
      await React.act(async()=>retry.click());
      hidden();
      assert.ok(doc.querySelector('[aria-busy="true"]'));
      assert.equal(doc.querySelector('[role="alert"]'),null);
      assert.equal(calls.length,6);
      await React.act(async()=>retryD.resolve(json(200,payload("PRIVATE_D_FRESH"))));
      assert.match(doc.body.textContent,/PRIVATE_D_FRESH/);
      assert.equal(doc.querySelector('[role="alert"]'),null);
      assert.deepEqual(calls.map(c=>c.name),["A","B","A","C","D","D"]);
      assert.equal(calls.length,6);
    });
  }
});

test("MIG-0729 U02: pending moderation readback blocks both mutation surfaces until a fresh receipt", async () => {
  for (const result of [{ok:true,message:"CASE_SAVED"}, {ok:false,message:"CASE_UNKNOWN",retryable:true}]) {
    await withMutationDom(async ({dom,root}) => {
      const second=deferredReceipt(), gets=[],posts=[];
      const fetchFn=async(path,init)=>{
        if(init.method==="POST"){posts.push(path);return json(200,result);}
        gets.push(path);
        return gets.length===1?json(200,detail):second.promise;
      };
      await React.act(async()=>root.render(React.createElement(MemoryRouter,{
        initialEntries:["/admin/videos/video-1?event=event%2F1"],
      },React.createElement(Routes,null,React.createElement(Route,{
        path:"/admin/videos/:id",element:React.createElement(AdminVideoDetail,{fetchFn}),
      })))));
      const findApprove=()=>[...dom.window.document.querySelectorAll("button")].find(b=>b.textContent.trim()==="承認");
      const caseForm=dom.window.document.querySelector('[name="private_note"]').closest("form");
      await React.act(async()=>caseForm.dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true})));
      assert.deepEqual(posts,["/api/admin/moderation/cases"]);
      assert.equal(gets.length,2);
      assert.ok(findApprove()?.disabled);
      assert.equal(dom.window.document.querySelector('[name="private_note"]').disabled,true);
      assert.match(dom.window.document.body.textContent,/変更操作を停止しています/);
      await React.act(async()=>caseForm.dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true})));
      await React.act(async()=>findApprove().dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true})));
      assert.deepEqual(posts,["/api/admin/moderation/cases"]);
      await React.act(async()=>second.resolve(json(200,{...detail,video:{...detail.video,title:"FRESH_READBACK"}})));
      assert.match(dom.window.document.body.textContent,/FRESH_READBACK/);
      assert.doesNotMatch(dom.window.document.body.textContent,/変更操作を停止しています/);
      assert.equal(findApprove().disabled,false);
      assert.equal(dom.window.document.querySelector('[name="private_note"]').disabled,false);
      assert.equal(gets.length,2);
    });
  }
});

test("MIG-0729 U02: same-key invalid detail refresh evicts private content; 503 retains CURRENT snapshot read-only", async () => {
  for (const failure of ["event", "video", "schema", "json", "stream", "redirect", "opaque-redirect",
    "redirected-200", "opaque", "status-zero", "partial-206", "range-200", "mime-html", "mime-missing", "mime-combined", "empty-204",
    "ok-contradiction", "denial-contradiction", "503-contradiction", "503", "network", "403"]) {
    await withMutationDom(async ({ dom, root }) => {
      const gets = [], posts = [];
      const initial = {
        ...detail, event: "event-a",
        video: { ...detail.video, title: "PREVIOUS_PRIVATE_TITLE", intro_comment: "PREVIOUS_PRIVATE_CONTENT" },
      };
      const fetchFn = async (path, init) => {
        if (init.method === "POST") {
          posts.push(path);
          return json(200, { ok: true, message: "APPROVED_RECEIPT" });
        }
        gets.push(path);
        if (gets.length === 1) return json(200, initial);
        if (gets.length > 2) return json(200, {
          ...initial, video: { ...initial.video, title: "RECOVERED_CURRENT_TITLE", intro_comment: "RECOVERED_CURRENT_CONTENT" },
        });
        if (failure === "503") return json(503, {});
        if (failure === "network") throw new Error("offline");
        if (failure === "403") return new Response("{", { status: 403 });
        if (failure === "json") return new Response("{", { status: 200, headers: { "Content-Type": "application/json" } });
        if (failure === "redirect" || failure === "opaque-redirect" || failure === "redirected-200") {
          assert.equal(init.redirect, "manual");
          return {
            status: failure === "redirect" ? 307 : failure === "opaque-redirect" ? 0 : 200,
            ok: failure === "redirected-200",
            type: failure === "opaque-redirect" ? "opaqueredirect" : "basic",
            redirected: failure === "redirected-200",
            json: async () => { throw new Error("PRIVATE_PROVIDER_DETAIL"); },
          };
        }
        if (["opaque", "status-zero", "partial-206", "empty-204"].includes(failure)) {
          assert.equal(init.redirect, "manual");
          return {
            status: failure === "partial-206" ? 206 : failure === "empty-204" ? 204 : 0,
            ok: failure === "partial-206" || failure === "empty-204",
            type: failure === "opaque" ? "opaque" : "basic",
            redirected: false,
            json: async () => { throw new Error("PRIVATE_PROVIDER_DETAIL"); },
          };
        }
        if (["ok-contradiction", "denial-contradiction", "503-contradiction"].includes(failure)) {
          const status = failure === "ok-contradiction" ? 200 : failure === "denial-contradiction" ? 403 : 503;
          return { status, ok: status !== 200, type: "basic", redirected: false,
            headers: new Headers({ "Content-Type": "application/json" }),
            json: async () => { throw new Error("PRIVATE_PROVIDER_DETAIL"); } };
        }
        if (failure === "range-200") return new Response(JSON.stringify({
          ...initial, video: { ...initial.video, title: "INVALID_RECEIPT_TITLE" },
        }), { status: 200, headers: { "Content-Range": "bytes 0-99/200", "Content-Type": "application/json" } });
        if (["mime-html", "mime-missing", "mime-combined"].includes(failure)) {
          const headers = failure === "mime-missing" ? {} : {
            "Content-Type": failure === "mime-html" ? "text/html" : "application/json; charset=UTF-8, text/html",
          };
          // Use a byte body: a string body with no explicit type is automatically text/plain.
          return new Response(new TextEncoder().encode(JSON.stringify({
            ...initial, video: { ...initial.video, title: "INVALID_RECEIPT_TITLE" },
          })), { status: 200, headers });
        }
        if (failure === "stream") return new Response(new ReadableStream({ start(controller) {
          controller.error(new Error("PRIVATE_PROVIDER_DETAIL"));
        } }), { status: 200, headers: { "Content-Type": "application/json" } });
        return json(200, {
          ...initial,
          event: failure === "event" ? "other-event" : initial.event,
          video: { ...initial.video, title: "INVALID_RECEIPT_TITLE",
            id: failure === "video" ? "other-video" : initial.video.id },
          moderationCases: failure === "schema" ? "invalid" : initial.moderationCases,
        });
      };
      const findApprove = () => [...dom.window.document.querySelectorAll("button")]
        .find(b => b.textContent.trim() === "承認");
      await React.act(async () => root.render(React.createElement(MemoryRouter, {
        initialEntries: ["/admin/videos/video-1?event=event-a"],
      }, React.createElement(Routes, null,
        React.createElement(Route, { path: "/admin/videos/:id",
          element: React.createElement(AdminVideoDetail, { fetchFn }) }),
      ))));
      assert.match(dom.window.document.body.textContent, /PREVIOUS_PRIVATE_TITLE/);
      assert.match(dom.window.document.body.textContent, /PREVIOUS_PRIVATE_CONTENT/);
      assert.ok(findApprove());
      assert.ok(dom.window.document.querySelector('[name="private_note"]'));
      await React.act(async () => findApprove().dispatchEvent(
        new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })));
      assert.deepEqual(gets, Array(2).fill("/api/admin-read/videos/video-1?event=event-a"));
      assert.deepEqual(posts, ["/api/admin/videos/video-1/status"], "never replay POST");
      const content = dom.window.document.body.textContent;
      assert.doesNotMatch(content, /INVALID_RECEIPT_TITLE/);
      if (failure === "503" || failure === "network") {
        assert.match(content, /PREVIOUS_PRIVATE_TITLE/);
        assert.match(content, /PREVIOUS_PRIVATE_CONTENT/);
        assert.match(content, /APPROVED_RECEIPT/);
        assert.match(content, /変更操作を停止しています/);
        assert.ok(findApprove()?.disabled);
        assert.ok(dom.window.document.querySelector('[name="private_note"]')?.disabled);
        // Even synthetic submit dispatch must not bypass disabled form controls.
        for (const form of dom.window.document.querySelectorAll("form")) {
          await React.act(async () => form.dispatchEvent(
            new dom.window.Event("submit", { bubbles: true, cancelable: true })));
        }
        assert.deepEqual(posts, ["/api/admin/videos/video-1/status"]);
        const retry = [...dom.window.document.querySelectorAll("button")]
          .find(b => b.textContent.trim() === "最新の作品詳細を再取得");
        assert.ok(retry);
        await React.act(async () => retry.click());
        assert.deepEqual(gets, Array(3).fill("/api/admin-read/videos/video-1?event=event-a"));
        assert.deepEqual(posts, ["/api/admin/videos/video-1/status"]);
        assert.match(dom.window.document.body.textContent, /RECOVERED_CURRENT_TITLE/);
        assert.doesNotMatch(dom.window.document.body.textContent, /変更操作を停止しています/);
        assert.ok(findApprove() && !findApprove().disabled);
        assert.equal(dom.window.document.querySelector('[name="private_note"]').disabled, false);
      } else {
        assert.match(content, failure === "403" ? /管理者権限がありません/ : /作品詳細を取得できませんでした/);
        assert.doesNotMatch(content, /PREVIOUS_PRIVATE_TITLE|PREVIOUS_PRIVATE_CONTENT|APPROVED_RECEIPT|PRIVATE_PROVIDER_DETAIL/);
        assert.equal(findApprove(), undefined);
        assert.equal(dom.window.document.querySelector('[name="private_note"]'), null);
        const retry = [...dom.window.document.querySelectorAll("button")]
          .find(b => b.textContent.trim() === "作品詳細を再取得");
        if (failure === "403") {
          assert.equal(retry, undefined);
        } else {
          assert.ok(retry);
          await React.act(async () => retry.click());
          assert.deepEqual(gets, Array(3).fill("/api/admin-read/videos/video-1?event=event-a"));
          assert.deepEqual(posts, ["/api/admin/videos/video-1/status"], "retry reads only");
          const recovered = dom.window.document.body.textContent;
          assert.match(recovered, /RECOVERED_CURRENT_TITLE/);
          assert.match(recovered, /RECOVERED_CURRENT_CONTENT/);
          assert.doesNotMatch(recovered, /PREVIOUS_PRIVATE_TITLE|PREVIOUS_PRIVATE_CONTENT|APPROVED_RECEIPT|PRIVATE_PROVIDER_DETAIL/);
          assert.ok(findApprove());
        }
      }
    });
  }
});


test("MIG-0729 U01: CURRENT list status badges and review-only event detail navigation", async () => {
  const saved = { window: globalThis.window, document: globalThis.document,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "https://flamenode.invalid/admin/videos",
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  const cases = [
    ["", "pending", "event/1", "審査待ち", "warning", false],
    ["public", "public", "event/1", "公開", "accent", false],
    ["private", "private", "event/1", "非公開", "soft", false],
    ["closed", "voided", "event/1", "無効化", "danger", false],
    ["voided", "voided", "event/1", "無効化", "danger", false],
    ["review", "pending", "event/1", "審査待ち", "warning", true],
    ["pending", "pending", "event/1", "審査待ち", "warning", true],
    ["review", "pending", "", "審査待ち", "warning", true],
    ["review", "pending", "", "審査待ち", "warning", true, null, "  ", "youtube"],
    ["review", "pending", "", "審査待ち", "warning", true, { stage_permission_summary: "確認済み", required_unanswered_count: 0 }, null, "external"],
    ["review", "pending", "", "審査待ち", "warning", true, { stage_permission_summary: "確認済み", required_unanswered_count: 1 }, " dQw4w9WgXcQ ", "youtube"],
    ["", "constructor", "event/1", "constructor", "soft", false],
  ];
  function LocationProbe() {
    const location = useLocation();
    return React.createElement("output", { id: "current-path" }, location.pathname + location.search);
  }
  try {
    for (const [caseIndex, [filter, status, event, label, badge, review, receipt = { stage_permission_summary: "pending", required_unanswered_count: 2 }, youtubeId = null, sourceType = "youtube"]] of cases.entries()) {
      const query = new URLSearchParams();
      if (filter) query.set("status", filter);
      if (event) query.set("event", event);
      const search = query.toString();
      const listPath = "/admin/videos" + (search ? "?" + search : "");
      query.set("page", "1");
      const requests = [];
      const fetchFn = async (path, init) => {
        requests.push([path, init?.method]);
        return json(200, {
          q: "", status: filter, event, paging: { page: 1, pageSize: 50, total: 1 },
          videos: [{ id: "video-1", title: "Test", source_type: sourceType,
            youtube_video_id: youtubeId, display_name: "Creator", status,
            created_at: 1_700_000_000,
            ...(review && receipt ? { review: receipt } : {}) }],
          events: event ? [{ id: event, title: "Event" }] : [],
          reviewSummaries: review ? "included" : "not_requested", degraded: false,
        });
      };
      await React.act(async () => root.render(React.createElement(MemoryRouter, {
        key: caseIndex, initialEntries: [listPath],
      }, React.createElement(LocationProbe), React.createElement(Routes, null,
        React.createElement(Route, { path: "/admin/videos",
          element: React.createElement(AdminVideos, { fetchFn }) }),
        React.createElement(Route, { path: "/admin/videos/:id",
          element: React.createElement("p", null, "detail route") }),
      ))));
      const row = dom.window.document.querySelector("tbody tr");
      assert.ok(row, listPath);
      const chip = row.querySelector("td:nth-child(3) .fn-badge");
      assert.equal(chip?.textContent, label, listPath);
      assert.ok(chip.classList.contains("fn-badge-" + badge), listPath);
      if (review) {
        const present = !!youtubeId?.trim();
        assert.ok(row.textContent.includes("YouTube: " + (present ? "あり" : sourceType === "youtube" ? "URL未設定" : "なし")), listPath);
        assert.ok(row.textContent.includes("ステージ許可: " + (receipt?.stage_permission_summary ?? "—")), listPath);
        assert.ok(row.textContent.includes("必須未回答: " + (receipt?.required_unanswered_count ?? "不明")), listPath);
        assert.equal(!!row.querySelector('td:nth-child(2) [title="YouTube URL未設定でも動画情報は公開できます"]'), !present && sourceType === "youtube");
        assert.equal(!!row.querySelector("td:nth-child(2) .fn-badge-warning"), (receipt?.required_unanswered_count ?? 0) > 0);
      } else {
        assert.doesNotMatch(row.textContent, /必須未回答:|ステージ許可:|YouTube:/);
      }
      assert.equal(row.querySelector("form,button"), null, "read-only list never enables review mutation");
      const links = Object.fromEntries([...row.querySelectorAll("a")]
        .map(link => [link.textContent.trim(), link.getAttribute("href")]));
      const target = "/admin/videos/video-1" +
        (review && event ? "?event=" + encodeURIComponent(event) : "");
      assert.deepEqual(links, { "詳細": target,
        ...(review ? { "内容確認": "/dashboard/edit/video-1" } : {}),
        "参加者": "/admin/videos/video-1/members",
        "監査": "/admin/audit?table=videos&record=video-1" }, listPath);
      const contentLink = [...row.querySelectorAll("a")].find(link => link.textContent.trim() === "内容確認");
      if (review) {
        assert.ok(contentLink, "CURRENT review queue cross-SPA content link");
        assert.equal(contentLink.getAttribute("href"), "/dashboard/edit/video-1");
        assert.equal(contentLink.getAttribute("target"), null, "ordinary same-tab document navigation");
        assert.equal(contentLink.getAttribute("data-discover"), null, "not an Ops router link");
      } else assert.equal(contentLink, undefined);
      const detailLink = [...row.querySelectorAll("a")].find(link => link.textContent.trim() === "詳細");
      await React.act(async () => detailLink.dispatchEvent(new dom.window.MouseEvent("click", {
        bubbles: true, cancelable: true, button: 0,
      })));
      assert.equal(dom.window.document.getElementById("current-path").textContent, target, listPath);
      assert.deepEqual(requests, [["/api/admin-read/videos?" + query.toString(), "GET"]], listPath);
    }
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    if (saved.window === undefined) delete globalThis.window;
    else globalThis.window = saved.window;
    if (saved.document === undefined) delete globalThis.document;
    else globalThis.document = saved.document;
    if (saved.act === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = saved.act;
  }
});


test("MIG-0729 U01: malformed review content IDs do not create cross-SPA navigation", async () => {
  const saved = { window: globalThis.window, document: globalThis.document, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {url:"https://flamenode.invalid/admin/videos"});
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  const ids = ["video/1", "作品😀", "a%2Fb", ".", "..", "\ud800", "x\u0000y", "a".repeat(257)];
  let calls = 0;
  const fetchFn = async (path, init) => {
    calls++;
    assert.equal(path, "/api/admin-read/videos?status=review&page=1");
    assert.equal(init.method, "GET");
    return json(200, {q:"",status:"review",event:"",paging:{page:1,pageSize:50,total:ids.length},
      events:[],reviewSummaries:"included",degraded:false,
      videos:ids.map((id,i)=>({id,title:"Video "+i,source_type:"youtube",youtube_video_id:null,
        display_name:"Creator",status:"pending",created_at:1700000000,
        review:{stage_permission_summary:"pending",required_unanswered_count:0}}))});
  };
  try {
    await React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:["/admin/videos?status=review"]},
      React.createElement(AdminVideos,{fetchFn}))));
    const rows=[...dom.window.document.querySelectorAll("tbody tr")];
    assert.equal(rows.length,ids.length);
    for(const [i,row] of rows.entries()){
      const content=[...row.querySelectorAll("a")].find(a=>a.textContent.trim()==="内容確認");
      if(i<2)assert.equal(content?.getAttribute("href"),"/dashboard/edit/"+encodeURIComponent(ids[i]));
      else {
        assert.equal(content,undefined);
        assert.match(row.textContent,/内容確認リンクを表示できません/);
      }
      assert.equal(row.querySelector("form,button"),null);
    }
    assert.equal(calls,1,"no read or write caused by rendering content links");
  } finally {
    await React.act(async()=>root.unmount());
    dom.window.close();
    if(saved.window===undefined)delete globalThis.window;else globalThis.window=saved.window;
    if(saved.document===undefined)delete globalThis.document;else globalThis.document=saved.document;
    if(saved.act===undefined)delete globalThis.IS_REACT_ACT_ENVIRONMENT;else globalThis.IS_REACT_ACT_ENVIRONMENT=saved.act;
  }
});

test("MIG-0729 U01/U02: thumbnails use CURRENT same-origin proxy, normalized IDs and safe fallback", async () => {
  const id = "dQw4w9WgXcQ";
  const cases = [
    [id, id],
    ["  " + id + "  ", id],
    ["https://youtu.be/" + id + "?t=30", id],
    ["https://www.youtube.com/watch?v=" + id, id],
    ["https://m.youtube.com/watch?v=" + id, id],
    ["http://youtube.com/shorts/" + id, id],
    ["https://youtube.com/embed/" + id, id],
    ["https://youtube.com/live/" + id, id],
    ["https://youtube.com/v/" + id, id],
    ["https://youtube.com/shorts/" + id + "?v=invalid", id],
    ["https://youtube.com.evil.test/watch?v=" + id, null],
    ["https://youtube.com@evil.test/watch?v=" + id, null],
    ["//youtu.be/" + id, null],
    ["ftp://youtube.com/watch?v=" + id, null],
    ["javascript:alert(1)", null],
    ["https://youtu.be/" + id + ".evil", null],
    ["https://youtu.be/%2e%2e", null],
    ["short", null],
    ["", null],
    ["   ", null],
    [null, null],
  ];
  const saved = { window: globalThis.window, document: globalThis.document,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "https://flamenode.invalid/admin/videos",
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    for (const [index, [input, normalized]] of cases.entries()) {
      for (const [screen, path, size] of [
        [AdminVideos, "/admin/videos", "default"],
        [AdminVideoDetail, "/admin/videos/video-1", "maxresdefault"],
      ]) {
        const expected = normalized ? "/api/youtube-thumbnail/" + normalized + "/" + size : null;
        assert.equal(adminVideoThumbnailHref(input, size), expected);
        const requests = [];
        const fetchFn = async (requestPath, init) => {
          requests.push([requestPath, init?.method]);
          if (screen === AdminVideoDetail) {
            return json(200, { ...detail, event: null,
              video: { ...detail.video, youtube_video_id: input } });
          }
          return json(200, { q: "", status: "", event: "",
            paging: { page: 1, pageSize: 50, total: 1 },
            videos: [{ id: "video-1", title: "Test", source_type: "youtube",
              youtube_video_id: input, display_name: "Creator", status: "pending",
              created_at: 1_700_000_000 }],
            events: [], reviewSummaries: "not_requested", degraded: false });
        };
        await React.act(async () => root.render(React.createElement(MemoryRouter, {
          key: path + ":" + index, initialEntries: [path],
        }, React.createElement(Routes, null, React.createElement(Route, {
          path: screen === AdminVideoDetail ? "/admin/videos/:id" : "/admin/videos",
          element: React.createElement(screen, { fetchFn }),
        })))));
        const doc = dom.window.document;
        assert.match(doc.body.textContent, /Test/, path + " " + input);
        const images = [...doc.querySelectorAll("img")];
        assert.deepEqual(images.map(image => image.getAttribute("src")),
          expected ? [expected] : [], path + " " + input);
        assert.equal(doc.querySelector('img[src*="ytimg.com"]'), null);
        if (expected) {
          assert.equal(new URL(images[0].src).origin, dom.window.location.origin);
          assert.equal(images[0].getAttribute("alt"), "");
        } else if (screen === AdminVideoDetail) {
          assert.match(doc.body.textContent, /YouTube URL: 未設定/);
        } else {
          assert.equal(doc.querySelector("tbody tr td")?.textContent, "—");
        }
        assert.deepEqual(requests, [[screen === AdminVideoDetail
          ? "/api/admin-read/videos/video-1" : "/api/admin-read/videos?page=1", "GET"]]);
      }
    }
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    if (saved.window === undefined) delete globalThis.window;
    else globalThis.window = saved.window;
    if (saved.document === undefined) delete globalThis.document;
    else globalThis.document = saved.document;
    if (saved.act === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = saved.act;
  }
});


test("MIG-0729 U02: CURRENT watch link is safe for malformed legacy YouTube IDs", async () => {
  const cases = [
    ["dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["  dQw4w9WgXcQ  ", "dQw4w9WgXcQ"],
    [".", "_"], ["..", "_"],
    ["a&next=bad#fragment", "a%26next%3Dbad%23fragment"],
    ["https://youtu.be/dQw4w9WgXcQ?t=30", "https%3A%2F%2Fyoutu.be%2FdQw4w9WgXcQ%3Ft%3D30"],
    ["a\uD800b", "a%EF%BF%BDb"], ["a\uDFFFb", "a%EF%BF%BDb"],
    ["\uD83D\uDE00", "%EF%BF%BD%EF%BF%BD"],
    ["日本語", "%E6%97%A5%E6%9C%AC%E8%AA%9E"],
    ["", null], ["   ", null], [null, null],
  ];
  const saved = { window: globalThis.window, document: globalThis.document,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "https://flamenode.invalid/admin/videos/video-1",
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    for (const [index, [input, expected]] of cases.entries()) {
      const requests = [];
      const fetchFn = async (path, init) => {
        requests.push([path, init?.method]);
        return json(200, { ...detail, event: null,
          video: { ...detail.video, youtube_video_id: input } });
      };
      await React.act(async () => root.render(React.createElement(MemoryRouter, {
        key: String(index), initialEntries: ["/admin/videos/video-1"],
      }, React.createElement(Routes, null, React.createElement(Route, {
        path: "/admin/videos/:id", element: React.createElement(AdminVideoDetail, { fetchFn }),
      })))));
      const doc = dom.window.document;
      assert.match(doc.body.textContent, /Test/, String(index));
      const watch = [...doc.querySelectorAll("a")].filter(a =>
        a.getAttribute("href")?.startsWith("https://www.youtube.com/watch?v="));
      assert.equal(watch.length, expected === null ? 0 : 1, String(index));
      if (expected !== null) {
        assert.equal(watch[0].getAttribute("href"), "https://www.youtube.com/watch?v=" + expected);
        assert.equal(watch[0].getAttribute("target"), "_blank");
        assert.equal(watch[0].getAttribute("rel"), "noopener noreferrer");
        const url = new URL(watch[0].href);
        assert.equal(url.origin, "https://www.youtube.com");
        assert.equal(url.pathname, "/watch");
        assert.deepEqual([...url.searchParams.keys()], ["v"]);
        assert.equal(url.hash, "");
      }
      assert.deepEqual(requests, [["/api/admin-read/videos/video-1", "GET"]]);
    }
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    if (saved.window === undefined) delete globalThis.window;
    else globalThis.window = saved.window;
    if (saved.document === undefined) delete globalThis.document;
    else globalThis.document = saved.document;
    if (saved.act === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = saved.act;
  }
});


test("MIG-0729 U02: moderation case history matches CURRENT status badges, missing fields and layout", async () => {
  const cases = [
    { id: "open-1", case_type: "rights", status: "open", public_reason: "", private_note: null,
      due_at: null, related_x_user_id: "", created_at: 0, resolved_at: 0 },
    { id: "resolved-1", case_type: "void", status: "resolved", public_reason: "公開\n理由", private_note: "内部\nメモ",
      due_at: 1_700_000_000, related_x_user_id: "related", created_at: 1_700_000_000, resolved_at: 1_700_000_100 },
    { id: "closed-1", case_type: "other", status: "closed", public_reason: null, private_note: "",
      due_at: 0, related_x_user_id: null, created_at: -1, resolved_at: null },
    { id: "legacy-1", case_type: "unknown", status: "legacy", public_reason: "  ", private_note: " ",
      due_at: -1, related_x_user_id: "x", created_at: 1, resolved_at: -1 },
  ];
  const saved = { window: globalThis.window, document: globalThis.document,
    act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: "https://flamenode.invalid/admin/videos/video-1",
  });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(dom.window.document.getElementById("root"));
  const expectedFields = [
    ["—", "—", "—", "—", "—"],
    [formatAdminVideoUnix(1_700_000_000), "@related", "公開\n理由", "内部\nメモ", formatAdminVideoUnix(1_700_000_100)],
    ["—", "—", "—", "—", "—"],
    [formatAdminVideoUnix(-1), "@x", "  ", " ", formatAdminVideoUnix(-1)],
  ];
  try {
    for (const [index, records] of [cases, []].entries()) {
      const requests = [];
      const fetchFn = async (path, init) => {
        requests.push([path, init?.method]);
        return json(200, { ...detail, event: null, moderationCases: records,
          openCaseCount: records.filter(item => item.status === "open").length });
      };
      await React.act(async () => root.render(React.createElement(MemoryRouter, {
        key: String(index), initialEntries: ["/admin/videos/video-1"],
      }, React.createElement(Routes, null, React.createElement(Route, {
        path: "/admin/videos/:id", element: React.createElement(AdminVideoDetail, { fetchFn }),
      })))));
      const panel = dom.window.document.querySelector('section[aria-label="モデレーションケース"]');
      assert.ok(panel);
      assert.equal(panel.style.marginTop, "24px");
      assert.equal(panel.querySelector("h2").style.fontSize, "14px");
      assert.ok(panel.querySelector("p.fn-muted").textContent.includes(records.length
        ? "未解決 1 件 / 直近 4 件" : "未解決 0 件 / 直近 0 件"));
      const entries = [...panel.querySelectorAll("details")];
      assert.equal(entries.length, records.length);
      for (const [i, entry] of entries.entries()) {
        const item = records[i];
        const summary = entry.querySelector("summary");
        const badge = summary.querySelector(".fn-badge");
        assert.equal(badge.textContent.trim(), item.status);
        assert.ok(badge.classList.contains(item.status === "open" ? "fn-badge-warning" : "fn-badge-soft"));
        assert.equal(summary.querySelector("code").textContent, item.case_type);
        assert.equal(summary.querySelector(".fn-muted").textContent, formatAdminVideoUnix(item.created_at));
        assert.equal(entry.style.padding, "10px");
        assert.equal(entry.open, false);
        assert.deepEqual([...entry.querySelectorAll("dt")].map(node => node.textContent),
          ["期限", "関連X ID", "公開理由", "内部メモ", "解決日時"]);
        assert.deepEqual([...entry.querySelectorAll("dd")].map(node => node.textContent), expectedFields[i]);
        assert.equal(entry.querySelectorAll("dd")[2].style.whiteSpace, "pre-wrap");
        assert.equal(entry.querySelectorAll("dd")[3].style.whiteSpace, "pre-wrap");
      }
      if (!records.length) assert.match(panel.textContent, /この作品のケースはまだありません。/);
      assert.ok(panel.querySelector("form"), "existing case creation form retained");
      assert.deepEqual(requests, [["/api/admin-read/videos/video-1", "GET"]]);
    }
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    if (saved.window === undefined) delete globalThis.window;
    else globalThis.window = saved.window;
    if (saved.document === undefined) delete globalThis.document;
    else globalThis.document = saved.document;
    if (saved.act === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = saved.act;
  }
});


test("MIG-0729 U01: review presentation distinguishes missing summary from zero", () => {
  for (const source_type of ["youtube", "external", "legacy"]) {
    for (const youtube_video_id of [null, "", "  ", " dQw4w9WgXcQ ", "legacy nonempty"]) {
      const present = Boolean(youtube_video_id?.trim());
      for (const review of [undefined, { stage_permission_summary: "—", required_unanswered_count: 0 },
        { stage_permission_summary: "確認済み", required_unanswered_count: 3 }]) {
        assert.deepEqual(adminVideoReviewPresentation({ source_type, youtube_video_id, review }), {
          youtube: present ? "あり" : source_type === "youtube" ? "URL未設定" : "なし",
          youtubeMissing: !present && source_type === "youtube",
          stage: review?.stage_permission_summary ?? "—",
          unanswered: review?.required_unanswered_count ?? null,
        });
      }
    }
  }
});

test("MIG-0729 U02: incomplete or non-JSON successful detail receipts invalidate without reading or replay", async () => {
  const payload = { ...detail, event: null };
  const receipts = [
    ...[200, 401, 403, 404, 501, 503].map(status => ({
      status, ok: status !== 200, type: "basic", redirected: false,
      headers: new Headers({ "Content-Type": "application/json" }),
    })),
    ...[199, 200.5, 600, NaN].map(status => ({
      status, type: "basic", redirected: false,
      headers: new Headers({ "Content-Type": "application/json" }),
    })),
    { status: 200, type: "error", redirected: false,
      headers: new Headers({ "Content-Type": "application/json" }) },
    { status: 403, type: "error", redirected: false },
    { status: 0, type: "opaque" },
    { status: 0, type: "error" },
    { status: 200, type: "opaque" },
    { status: 403, type: "opaque" },
    ...Array.from({ length: 99 }, (_, i) => ({ status: i + 201, type: "basic" })),
    ...["bytes 0-99/200", "bytes 0-99/*", ""].map(range => ({
      status: 200, type: "basic", headers: new Headers({ "Content-Range": range, "Content-Type": "application/json" }),
    })),
    ...[null, "", "text/html", "text/plain", "application/problem+json",
      "application/jsonp", "application/json, text/html", "application/json; charset=iso-8859-1",
      "application/json; charset=utf-8, text/html", "application/json; charset=utf-8; charset=utf-8"].map(mime => ({
      status: 200, type: "basic", redirected: false,
      headers: new Headers(mime === null ? {} : { "Content-Type": mime }),
    })),
  ];
  for (const receipt of receipts) {
    for (const abort of [false, true]) {
      let calls = 0, bodyReads = 0;
      const controller = new AbortController();
      const result = await loadAdminVideoDetail(async (path, init) => {
        calls++;
        assert.equal(path, "/api/admin-read/videos/video-1");
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "manual");
        assert.equal(init.cache, "no-store");
        assert.equal(init.credentials, "same-origin");
        assert.notEqual(init.signal, controller.signal);
        assert.equal(init.signal.aborted, false);
        if (abort) controller.abort();
        return { ok: receipt.status >= 200 && receipt.status < 300, ...receipt, redirected: false,
          json: async () => { bodyReads++; return payload; } };
      }, "video-1", null, controller.signal);
      assert.deepEqual(result, { status: abort ? "unavailable" : "invalid" });
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0);
    }
  }
  for (const mime of ["application/json", "application/json; charset=UTF-8", 'Application/JSON ; Charset="utf-8"']) {
    assert.deepEqual(await loadAdminVideoDetail(async () => new Response(JSON.stringify(payload), {
      status: 200, headers: { "Content-Type": mime },
    }), "video-1", null), { status: "ok", data: payload });
  }
  for (const [status, expected] of [[401, "anonymous"], [403, "forbidden"],
    [404, "notFound"], [501, "unsupported"], [503, "unavailable"]]) {
    assert.deepEqual(await loadAdminVideoDetail(async () => json(status, {}), "video-1", null),
      { status: expected });
    assert.deepEqual(await loadAdminVideoDetail(async () => new Response("", { status, headers: { "Content-Type": "text/html" } }), "video-1", null), { status: expected });
  }
});

test("MIG-0729 U02: direct detail ID admission and non-following redirect receipts", async () => {
  const requests = [];
  const payload = { ...detail, event: null };
  const reader = async (path, init) => { requests.push([path, init]); return json(200, payload); };
  for (const id of ["", ".", "..", "a%2fb", "a%2Fb", "a\u0000b", "a\u001fb", "a\u007fb", "\uD800", "\uDC00", "x".repeat(257)]) {
    assert.deepEqual(await loadAdminVideoDetail(reader, id, null), { status: "notFound" });
    assert.equal(requests.length, 0);
  }
  assert.deepEqual(await loadAdminVideoDetail(reader, "video-1", "\uD800"), { status: "invalid" });
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await loadAdminVideoDetail(reader, "video-1", null, aborted.signal), { status: "unavailable" });
  assert.equal(requests.length, 0);
  for (const id of ["video/1", "a\\b", " 日本語 ", "a?b#c", "😀", "a%20b", "a..b"]) {
    const result = await loadAdminVideoDetail(async (path, init) => {
      requests.push([path, init]);
      return json(200, { ...payload, event: "event/1", video: { ...payload.video, id } });
    }, id, "event/1");
    assert.equal(result.status, "ok");
    const [path, init] = requests.at(-1);
    assert.equal(path, "/api/admin-read/videos/" + encodeURIComponent(id) + "?event=event%2F1");
    assert.equal(init.redirect, "manual");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
  }
  for (const response of [
    { status: 0, type: "opaqueredirect", redirected: false },
    { status: 200, type: "basic", redirected: true },
    { status: 403, type: "basic", redirected: true },
    ...[301,302,303,304,307,308].map(status => ({ status, type: "basic", redirected: false })),
  ]) {
    let reads = 0, calls = 0;
    const result = await loadAdminVideoDetail(async (path, init) => {
      calls++;
      assert.equal(init.redirect, "manual");
      return { ok: response.status >= 200 && response.status < 300, ...response,
        json: async () => { reads++; return payload; } };
    }, "video-1", null);
    assert.deepEqual(result, { status: "invalid" });
    assert.equal(reads, 0, "redirect body must not be read");
    assert.equal(calls, 1);
  }
});

test("MIG-0729 U01: degraded list hides partial rows, retries exact filters, and recovers a stale page without auto GET", async () => {
  const oldWindow = globalThis.window, oldDocument = globalThis.document, oldActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid" });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const target = dom.window.document.getElementById("root");
  const root = createRoot(target);
  const search = "?q=a+%26+b&status=review&event=event%2F1&page=3";
  const row = { id: "v1", title: "PRIVATE_PARTIAL_ROW", source_type: "youtube",
    youtube_video_id: null, display_name: "Creator", status: "pending", created_at: 1700000000,
    review: { stage_permission_summary: "pending", required_unanswered_count: 0 } };
  const calls = [];
  let mode = "degraded", settle;
  const fetchFn = async (path, init) => {
    calls.push({ path, init });
    const p = new URL(path, "https://flamenode.invalid").searchParams;
    const page = Number(p.get("page"));
    const base = { q: p.get("q") ?? "", status: p.get("status") ?? "", event: p.get("event") ?? "",
      paging: { page, pageSize: 50, total: 101 }, videos: [row],
      events: [{ id: "event/1", title: "Event" }],
      eventOptionsPaging: { offset: 0, hasMore: false }, reviewSummaries: p.get("status") === "review" ? "included" : "not_requested", degraded: false };
    if (mode === "degraded") return json(200, { ...base, degraded: true });
    if (mode === "missing-review") return json(200, { ...base,
      videos: [{ ...row, title: "PRIVATE_INCOMPLETE_REVIEW", review: undefined }] });
    if (mode === "offline") return json(503, {});
    if (mode === "delayed") return new Promise(resolve => { settle = () => resolve(json(200,
      { ...base, paging: { ...base.paging, total: 1 }, videos: [] })); });
    if (mode === "recovery") return json(200, { ...base, paging: { ...base.paging, total: 1 },
      videos: [{ ...row, title: "RECOVERED_VIDEO" }] });
    return json(200, { ...base, paging: { ...base.paging, total: 0 }, videos: [] });
  };
  const retry = async () => React.act(async () => target.querySelector("button").click());
  function Probe() {
    const location = useLocation();
    return React.createElement("output", { id: "location" }, location.pathname + location.search);
  }
  try {
    await React.act(async () => root.render(React.createElement(MemoryRouter,
      { initialEntries: ["/admin/videos" + search] },
      React.createElement(Probe), React.createElement(Routes, null,
        React.createElement(Route, { path: "/admin/videos", element: React.createElement(AdminVideos, { fetchFn }) })))));
    assert.match(target.querySelector('[role="alert"]').textContent, /検索結果を確定できません/);
    assert.doesNotMatch(target.textContent, /PRIVATE_PARTIAL_ROW|条件に合う作品がありません/);
    assert.equal(target.querySelectorAll("table,form,a").length, 0);
    assert.equal(calls.length, 1);
    mode = "missing-review";
    await retry();
    assert.match(target.querySelector('[role="alert"]').textContent, /取得できませんでした/);
    assert.doesNotMatch(target.textContent, /PRIVATE_INCOMPLETE_REVIEW|PRIVATE_PARTIAL_ROW/);
    assert.equal(target.querySelectorAll("table,form,a").length, 0);
    assert.equal(calls.length, 2);
    mode = "offline";
    await retry();
    assert.match(target.querySelector('[role="alert"]').textContent, /取得できませんでした/);
    assert.doesNotMatch(target.textContent, /PRIVATE_PARTIAL_ROW|条件に合う作品がありません/);
    assert.equal(calls.length, 3);
    mode = "delayed";
    await retry();
    assert.ok(target.querySelector('[aria-busy="true"]'));
    assert.equal(target.querySelector('[role="alert"]'), null);
    assert.equal(calls.length, 4);
    await React.act(async () => settle());
    assert.match(target.textContent, /範囲外/);
    assert.doesNotMatch(target.textContent, /PRIVATE_PARTIAL_ROW|条件に合う作品がありません|101〜1/);
    assert.equal(target.querySelector("table"), null);
    const last = target.querySelector("a");
    assert.equal(last.textContent, "最終ページへ");
    assert.equal(last.getAttribute("href"), "/admin/videos?q=a+%26+b&status=review&event=event%2F1&page=1");
    assert.equal(calls.length, 4, "never automatically move or fetch a different page");
    for (const call of calls) {
      assert.equal(call.path, "/api/admin-read/videos" + search);
      assert.equal(call.init.method, "GET");
      assert.equal(call.init.cache, "no-store");
    }
    mode = "recovery";
    await React.act(async () => last.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })));
    assert.equal(calls.length, 5);
    assert.equal(calls[4].path, "/api/admin-read/videos?q=a+%26+b&status=review&event=event%2F1&page=1");
    assert.match(target.textContent, /RECOVERED_VIDEO/);
    assert.equal(target.querySelector('[role="alert"]'), null);
    assert.ok(target.querySelector("table"));
    assert.equal(target.querySelector("#location").textContent, "/admin/videos?q=a+%26+b&status=review&event=event%2F1&page=1");
    mode = "empty";
    await React.act(async () => {
      // A distinct route key for a genuine empty healthy first page.
      const link = [...target.querySelectorAll("a")].find(a => a.textContent.trim() === "解除");
      assert.ok(link);
      link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    assert.equal(calls.length, 6);
    assert.match(target.textContent, /条件に合う作品がありません/);
    assert.doesNotMatch(target.textContent, /RECOVERED_VIDEO|検索結果を確定できません|範囲外/);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldActEnv === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT; else globalThis.IS_REACT_ACT_ENVIRONMENT = oldActEnv;
  }
});

test("MIG-0729 U02: CURRENT status badge and status/reason option presentation retain exact wire values", () => {
  const statuses = [
    ["pending", "審査待ち", "fn-badge-warning", "公開待ち", "提出済みで運営確認や公開処理を待っている状態です。"],
    ["public", "公開", "fn-badge-accent", "公開", "一覧やイベントページから閲覧できる通常公開です。YouTube限定公開の動画もこの状態で扱います。"],
    ["private", "非公開", "fn-badge-soft", "非公開", "投稿者本人と管理者だけが閲覧できる状態です。"],
    ["voided", "無効化", "fn-badge-danger", "無効化", "重複、権利確認、取り下げなどで無効化された状態です。"],
  ];
  for (const [value, label, badge, formLabel, description] of statuses) {
    assert.deepEqual(adminVideoVisibilityPresentation(value), { label, badge });
    assert.equal(adminVideoStatusOptionLabel(value), formLabel + " (" + value + ") — " + description);
  }
  const reasons = [
    ["x_id_invalid", "X ID 不正"], ["duplicate", "重複投稿"],
    ["withdrawn_by_creator", "投稿者による取り下げ"], ["operator_decision", "運営判断"],
    ["expired", "期限切れ"],
  ];
  for (const [value, label] of reasons) {
    assert.equal(adminVideoVoidReasonLabel(value), label + " (" + value + ")");
  }
  for (const value of ["legacy", "", "constructor", "__proto__", "toString", " public ", "PUBLIC"]) {
    assert.deepEqual(adminVideoVisibilityPresentation(value), { label: value, badge: "fn-badge-soft" });
    assert.equal(adminVideoStatusOptionLabel(value), value);
    assert.equal(adminVideoVoidReasonLabel(value), value);
  }
});

test("MIG-0729 U02: mounted admin detail shows CURRENT status labels and submits unchanged void reason values", async () => {
  await withMutationDom(async ({ dom, root }) => {
    const document = dom.window.document;
    // ReactDOM is imported before this JSDOM document exists, so its legacy
    // input-change fallback expects IE-style attachEvent/propertychange.
    const elementPrototype = dom.window.HTMLElement.prototype;
    elementPrototype.attachEvent = function (eventName, listener) {
      this.addEventListener(eventName.replace(/^on/, ""), listener);
    };
    elementPrototype.detachEvent = function (eventName, listener) {
      this.removeEventListener(eventName.replace(/^on/, ""), listener);
    };
    const calls = [];
    const statusOptions = [
      ["pending", "公開待ち (pending) — 提出済みで運営確認や公開処理を待っている状態です。"],
      ["public", "公開 (public) — 一覧やイベントページから閲覧できる通常公開です。YouTube限定公開の動画もこの状態で扱います。"],
      ["private", "非公開 (private) — 投稿者本人と管理者だけが閲覧できる状態です。"],
      ["voided", "無効化 (voided) — 重複、権利確認、取り下げなどで無効化された状態です。"],
    ];
    const reasonOptions = [
      ["x_id_invalid", "X ID 不正 (x_id_invalid)"],
      ["duplicate", "重複投稿 (duplicate)"],
      ["withdrawn_by_creator", "投稿者による取り下げ (withdrawn_by_creator)"],
      ["operator_decision", "運営判断 (operator_decision)"],
      ["expired", "期限切れ (expired)"],
    ];
    const fetchFn = async (path, init) => {
      calls.push([path, init?.method]);
      if (init?.method === "POST") {
        calls.at(-1).push(JSON.parse(init.body));
        return json(200, { ok: true, message: "更新しました。" });
      }
      return json(200, { ...detail, event: "event/1", video: { ...detail.video, visibility_status: "pending" } });
    };
    await React.act(async () => root.render(React.createElement(MemoryRouter, {
      initialEntries: ["/admin/videos/video-1?event=event%2F1"],
    }, React.createElement(Routes, null, React.createElement(Route, {
      path: "/admin/videos/:id", element: React.createElement(AdminVideoDetail, { fetchFn }),
    })))));
    const statusField = [...document.querySelectorAll("dt")].find(dt => dt.textContent === "状態");
    const badge = statusField?.nextElementSibling?.querySelector(".fn-badge");
    assert.equal(badge?.textContent, "審査待ち");
    assert.ok(badge?.classList.contains("fn-badge-warning"));
    const controls = document.querySelector('section[aria-label="作品の状態変更"]');
    assert.ok(controls);
    const statusSelect = controls.querySelector("select");
    const options = select => [...select.options].map(o => [o.value, o.textContent]);
    assert.deepEqual(options(statusSelect), statusOptions);
    assert.equal(statusSelect.value, "pending");
    const apply = controls.querySelector('button[type="submit"]');
    assert.equal(apply.disabled, true);
    assert.deepEqual(calls, [["/api/admin-read/videos/video-1?event=event%2F1", "GET"]]);
    const setSelectValue = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set;
    await React.act(async () => {
      setSelectValue.call(statusSelect, "voided");
      statusSelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    const categorySelect = controls.querySelectorAll("select")[1];
    assert.deepEqual(options(categorySelect), reasonOptions);
    assert.equal(categorySelect.value, "operator_decision");
    const reason = controls.querySelector("textarea");
    assert.equal(reason.placeholder, "例: 重複投稿のため無効化 / X ID の本人確認が必要");
    assert.equal(reason.maxLength, 500);
    await React.act(async () => controls.querySelector("form").dispatchEvent(
      new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.match(controls.querySelector('[role="alert"]').textContent, /理由が必要/);
    assert.equal(calls.length, 1);
    await React.act(async () => {
      setSelectValue.call(categorySelect, "duplicate");
      categorySelect.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set;
      reason.focus();
      setValue.call(reason, "重複確認");
      const propertyChange = new dom.window.Event("propertychange", { bubbles: true });
      Object.defineProperty(propertyChange, "propertyName", { value: "value" });
      reason.dispatchEvent(propertyChange);
      reason.blur();
    });
    await React.act(async () => controls.querySelector("form").dispatchEvent(
      new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.deepEqual(calls.filter(call => call[1] === "POST"), [[
      "/api/admin/videos/video-1/status", "POST",
      { video_id: "video-1", status: "voided", reason: "重複確認", review_event_id: "event/1",
        void_reason_category: "duplicate" },
    ]]);
    assert.equal(calls.filter(call => call[1] === "GET").length, 2);
  });
});

test("MIG-0729 U02: approve-next receipts preserve CURRENT last-item fallback and submitted event scope", async () => {
  for(const eventId of ["","event/1","日本語 & space"]){
    const eventQuery=eventId?"&event="+encodeURIComponent(eventId):"";
    const nextDetail="/admin/videos/video-2"+(eventId?"?event="+encodeURIComponent(eventId):"");
    const fallback="/admin/videos?status=review"+eventQuery;
    const mismatched=eventId?"/admin/videos/video-2":"/admin/videos/video-2?event=other";
    const wrongFallback=eventId?"/admin/videos?status=review":"/admin/videos?status=review&event=other";
    const eventSuffix=eventId?"?event="+encodeURIComponent(eventId):"";
    const rejected=[mismatched,wrongFallback,"/admin/videos/video-1"+eventSuffix,
      "/admin/videos/video-2?event=other","/admin/videos?status=all"+eventQuery,
      "/admin/videos?status=review&status=review"+eventQuery,
      "/admin/videos/video-2?event=e&event=e","/admin/videos/video-2?status=review",
      "/admin/videos/a/../video-2"+eventSuffix,"/admin/videos/%2e%2e",
      "/admin/videos/video-2#fragment","/admin/videos/%ZZ",
      "/admin/videos/%252F","/admin/videos/%00","/admin/videos/video-2?event=%ZZ",
      "//example.com/admin/videos/video-2","/admin/videos/video-2?"];
    for(const nextHref of [nextDetail,fallback,...rejected]){
      for(const mode of ["approve","approveAndNext","setStatus","case"]){
        let requests=0;
        const fd=new FormData();
        fd.set("video_id","video-1");fd.set("review_event_id",eventId);
        fd.set("status","public");fd.set("case_type","void");
        const fetchFn=async(path,init)=>{
          requests++;
          const wire=JSON.parse(init.body);
          assert.equal(wire.video_id,"video-1");
          assert.equal(wire.and_next,mode==="approveAndNext"?"1":undefined);
          return json(200,{ok:true,message:"確認済み",pendingPublicReflection:true,nextHref});
        };
        const action=mode==="case"?createModerationCaseAction(fetchFn):createAdminVideoStatusActions(fetchFn)[mode];
        const admitted=mode==="approveAndNext"&&[nextDetail,fallback].includes(nextHref);
        assert.deepEqual(await action(fd),{ok:true,message:"確認済み",pendingPublicReflection:true,
          ...(admitted?{nextHref}:{})});
        assert.equal(requests,1);
      }
    }
  }
});

test("MIG-0729 U02: last pending video returns to the scoped review queue without document reload", async () => {
  for(const [search,eventId] of [
    ["",""],
    ["?event=event%2F1","event/1"],
    ["?event=%20event%2F1%20&event=other","event/1"],
    ["?event=%E3%80%80event%2F1%C2%A0&event=other","event/1"],
    ["?event=%20%20&event=other",""],
    ["?event=&event=other",""],
    ["?"+new URLSearchParams([["event"," 日本語 & space "],["event","other"]]),"日本語 & space"],
  ]){
    await withMutationDom(async({dom,root})=>{
      const requests=[];
      const eventQuery=eventId?"&event="+encodeURIComponent(eventId):"";
      const expected="/admin/videos?status=review"+eventQuery;
      const fetchFn=async(path,init)=>{
        requests.push([init.method,path]);
        if(init.method==="POST"){
          assert.deepEqual(JSON.parse(init.body),{video_id:"video-1",status:"public",reason:"",
            ...(eventId?{review_event_id:eventId}:{}),and_next:"1"});
          return json(200,{ok:true,nextHref:expected,pendingPublicReflection:true});
        }
        if(path.startsWith("/api/admin-read/videos/video-1")){
          return json(200,{...detail,event:eventId||null});
        }
        return json(200,{q:"",status:"review",event:eventId,paging:{page:1,pageSize:50,total:0},
          videos:[],events:[],eventOptionsPaging:{offset:0,hasMore:false},reviewSummaries:"included",degraded:false});
      };
      function Probe(){
        const location=useLocation();
        return React.createElement("output",{id:"queue-location"},location.pathname+location.search);
      }
      const route="/admin/videos/video-1"+search;
      await React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:[route]},
        React.createElement(Probe),React.createElement(Routes,null,
          React.createElement(Route,{path:"/admin/videos/:id",element:React.createElement(AdminVideoDetail,{fetchFn})}),
          React.createElement(Route,{path:"/admin/videos",element:React.createElement(AdminVideos,{fetchFn})})))));
      const back=[...dom.window.document.querySelectorAll("a")].find(a=>a.textContent.trim()==="作品一覧へ");
      assert.equal(back?.getAttribute("href"),eventId?expected:"/admin/videos");
      const next=[...dom.window.document.querySelectorAll("button")].find(b=>b.textContent.trim()==="承認して次へ");
      assert.ok(next);
      await React.act(async()=>next.click());
      assert.equal(dom.window.document.querySelector("#queue-location").textContent,expected);
      assert.equal(dom.window.document.querySelector('form [name="private_note"]'),null);
      assert.deepEqual(requests,[["GET","/api/admin-read/videos/video-1"+(eventId?"?event="+encodeURIComponent(eventId):"")],
        ["POST","/api/admin/videos/video-1/status"],
        ["GET","/api/admin-read/videos?"+new URLSearchParams({status:"review",...(eventId?{event:eventId}:{}),page:"1"}).toString()]]);
    });
  }
});

test("MIG-0729 U02: injected status controls only navigate for scoped approve-next", async()=>{
  for(const [label,href,shouldNavigate] of [
    ["承認","/admin/videos/next?event=e1",false],
    ["承認して次へ","/admin/videos?status=review&event=e1",true],
    ["承認して次へ","/admin/videos/next?event=other",false],
    ["承認して次へ","/admin/videos/video-1?event=e1",false],
  ]){
    await withMutationDom(async({dom,root})=>{
      const next=[],refresh=[],writes=[];
      const action=async fd=>{writes.push(fd.get("video_id"));return {ok:true,nextHref:href}};
      await React.act(async()=>root.render(React.createElement(StatusControls,{
        data:detail,eventId:"e1",actions:{approve:action,approveAndNext:action,setStatus:action},
        onRefresh:()=>refresh.push(true),onNext:url=>next.push(url),
      })));
      const btn=[...dom.window.document.querySelectorAll("button")].find(b=>b.textContent.trim()===label);
      assert.ok(btn);
      await React.act(async()=>btn.click());
      assert.deepEqual(writes,["video-1"]);
      assert.deepEqual(next,shouldNavigate?[href]:[]);
      assert.equal(refresh.length,shouldNavigate?0:1);
    });
  }
});

test("MIG-0729 U02: one admitted detail gate serializes all four mutation ports and demands post-settlement readback",async()=>{
  const modes=["approve","approveAndNext","setStatus","createCase"];
  for(const first of modes)for(const second of modes)for(const settlement of ["success","retryable","refusal","throw"]){
    const gate=createAdminVideoMutationGate();
    const observed=[];
    const unsubscribe=gate.subscribe(()=>observed.push(gate.getPhase()));
    const retire=gate.activate();
    gate.observeReadback(2,2);
    const deferred=deferredReceipt();
    const calls=[];
    const start=gate.run(()=>{calls.push(first);return deferred.promise;},{});
    // Synthetic events need not wait for the sibling disabled render.
    const blocked=await gate.run(async()=>{calls.push(second);return {ok:true};},{});
    assert.equal(blocked.ok,false);
    assert.deepEqual(calls,[first]);
    assert.equal(gate.getPhase(),"pending");
    gate.observeReadback(3,3); // read started before settlement cannot unlock
    assert.equal(gate.getPhase(),"pending");
    if(settlement==="throw"){
      deferred.reject(new Error("unknown"));
      await assert.rejects(start,/unknown/);
      gate.observeReadback(4,4);
      assert.equal(gate.getPhase(),"unconfirmed");
      assert.equal((await gate.run(async()=>{calls.push(second);return {ok:true};},{})).ok,false);
      assert.deepEqual(calls,[first]);
      retire();unsubscribe();
      continue;
    }else{
      const result=settlement==="success"?{ok:true}:settlement==="retryable"?{ok:false,retryable:true}:{ok:false,retryable:false};
      deferred.resolve(result);
      assert.deepEqual(await start,result);
    }
    if(settlement!=="refusal"){
      assert.equal(gate.getPhase(),"readback");
      for(const [requested,received] of [[3,3],[4,3],[4,null]]){
        gate.observeReadback(requested,received);
        assert.equal(gate.getPhase(),"readback");
        assert.equal((await gate.run(async()=>{calls.push(second);return {ok:true};},{})).ok,false);
      }
      assert.deepEqual(calls,[first]);
      gate.observeReadback(4,4);
    }
    assert.equal(gate.getPhase(),"idle");
    assert.equal((await gate.run(async()=>{calls.push(second);return {ok:false};},{})).ok,false);
    assert.deepEqual(calls,[first,second]);
    assert.equal(observed[0],"pending");
    retire();unsubscribe();
  }
  const gate=createAdminVideoMutationGate();
  const retired=gate.activate();
  const deferred=deferredReceipt();
  const running=gate.run(()=>deferred.promise,{});
  retired();
  let calls=0;
  assert.equal((await gate.run(async()=>{calls++;return {ok:true};},{})).ok,false);
  deferred.resolve({ok:false});
  await running;
  assert.equal(calls,0);
  assert.equal(gate.getPhase(),"readback");
});

test("MIG-0729 U02: mounted status and case controls serialize pending writes before readback", async()=>{
  for(const first of ["approve","case"])for(const outcome of ["success","transport-reject","status-unverified","contradictory-success"]){
    await withMutationDom(async({dom,root})=>{
      const mutation=deferredReceipt(), fresh=deferredReceipt(), posts=[],gets=[];
      const fetchFn=async(path,init)=>{
        if(init.method==="POST"){posts.push(path);return mutation.promise;}
        gets.push(path);
        return gets.length===1?json(200,detail):fresh.promise;
      };
      await React.act(async()=>root.render(React.createElement(MemoryRouter,{
        initialEntries:["/admin/videos/video-1?event=event%2F1"],
      },React.createElement(Routes,null,React.createElement(Route,{
        path:"/admin/videos/:id",element:React.createElement(AdminVideoDetail,{fetchFn}),
      })))));
      const approve=()=>[...dom.window.document.querySelectorAll("button")].find(b=>b.textContent.trim()==="承認");
      const caseForm=()=>dom.window.document.querySelector('[name="private_note"]').closest("form");
      const click=()=>approve().dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true}));
      const submit=()=>caseForm().dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
      // Both explicit events within one act, before depending on a rerender.
      await React.act(async()=>{if(first==="approve"){click();submit();}else{submit();click();}});
      assert.deepEqual(posts,[first==="approve"?"/api/admin/videos/video-1/status":"/api/admin/moderation/cases"]);
      assert.equal(gets.length,1);
      assert.equal(approve().disabled,true);
      assert.equal(dom.window.document.querySelector('[name="private_note"]').disabled,true);
      assert.match(dom.window.document.body.textContent,/作品操作を処理中/);
      await React.act(async()=>{
        if(outcome==="transport-reject")mutation.reject(new Error("lost receipt"));
        else if(outcome==="status-unverified")mutation.resolve(json(200,{
          ok:false,errorCode:"status_unverified",retryable:false,message:"READBACK_REQUIRED",
        }));
        else if(outcome==="contradictory-success")mutation.resolve(json(200,{
          ok:true,errorCode:"status_unverified",nextHref:"/admin/videos/other?event=event%2F1",
          pendingPublicReflection:true,message:"UNVERIFIED_SUCCESS",
        }));
        else mutation.resolve(json(200,{ok:true,message:"SAVED"}));
      });
      assert.equal(gets.length,2);
      assert.equal(approve().disabled,true);
      assert.equal(dom.window.document.querySelector('[name="private_note"]').disabled,true);
      await React.act(async()=>{click();submit();});
      assert.equal(posts.length,1);
      await React.act(async()=>fresh.resolve(json(200,{...detail,video:{...detail.video,title:"FRESH"}})));
      assert.match(dom.window.document.body.textContent,/FRESH/);
      const remainsBlocked=outcome!=="success";
      assert.equal(approve().disabled,remainsBlocked);
      assert.equal(dom.window.document.querySelector('[name="private_note"]').disabled,remainsBlocked);
      if(remainsBlocked) assert.match(dom.window.document.body.textContent,/作品詳細を再取得しても停止は解除されません/);
      assert.equal(posts.length,1);
      assert.equal(gets.length,2);
    });
  }
});

test("MIG-0729 U02b: stalled final mutation JSON bodies abort and require readback without replay", async () => {
  const form = new FormData();
  form.set("video_id", "video-1");
  form.set("status", "private");
  form.set("case_type", "void");
  const unknown = {
    ok: false,
    message: "通信状態を確認し、作品の現在の状態を再取得してください。",
    retryable: true, outcomeUnknown: true,
  };

  for (const kind of ["status", "moderation"]) {
    let calls = 0;
    let bodyReads = 0;
    let signal;
    const fetchFn = async (_path, init) => {
      calls++;
      signal = init.signal;
      return {
        status: 200,
        ok: true,
        redirected: false,
        type: "basic",
        headers: new Headers({ "content-type": "application/json" }),
        json() {
          bodyReads++;
          return new Promise(() => {});
        },
      };
    };
    const action = kind === "moderation"
      ? createModerationCaseAction(fetchFn, 5)
      : createAdminVideoStatusActions(fetchFn, 5).setStatus;

    assert.deepEqual(await action(form), unknown, kind);
    assert.equal(calls, 1, "an uncertain write is never replayed");
    assert.equal(bodyReads, 1, "the final response body is read once");
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, true, "the body deadline aborts the underlying fetch");
  }

  // Verify cleanup after the deadline, not just immediately after settlement:
  // a leaked timer would otherwise abort an already completed request later.
  const settledSignals = [];
  for (const kind of ["status", "moderation"]) {
    for (const outcome of ["success", "malformed"]) {
      let calls = 0;
      const fetchFn = async (_path, init) => {
        calls++;
        settledSignals.push(init.signal);
        return outcome === "success"
          ? json(200, { ok: true, message: "保存しました。" })
          : new Response('{"ok":', { status: 200, headers: { "content-type": "application/json" } });
      };
      const action = kind === "moderation"
        ? createModerationCaseAction(fetchFn, 50)
        : createAdminVideoStatusActions(fetchFn, 50).setStatus;
      assert.deepEqual(await action(form),
        outcome === "success" ? { ok: true, message: "保存しました。" } : unknown,
        kind + ":" + outcome);
      assert.equal(calls, 1, "a settled response is never replayed");
      assert.equal(settledSignals.at(-1).aborted, false, "settlement did not time out");
    }
  }
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(settledSignals.length, 4);
  for (const signal of settledSignals) {
    assert.equal(signal.aborted, false, "the deadline is cleared after JSON resolution or rejection");
  }
});

test("MIG-0729 U02b: stalled mutation headers settle all four ports as uncertain without replay", async () => {
  const form = new FormData();
  form.set("video_id", "video-1");
  form.set("status", "private");
  form.set("case_type", "void");
  const unknown = {
    ok: false,
    message: "通信状態を確認し、作品の現在の状態を再取得してください。",
    retryable: true, outcomeUnknown: true,
  };
  const make = (mode, fn, ms) => mode === "moderation"
    ? createModerationCaseAction(fn, ms)
    : createAdminVideoStatusActions(fn, ms)[mode];
  for (const mode of ["approve", "approveAndNext", "setStatus", "moderation"]) {
    const expectedPath = mode === "moderation"
      ? "/api/admin/moderation/cases" : "/api/admin/videos/video-1/status";
    for (const late of ["resolve", "reject", "cancel-reject", "cancel-pending", "cancel-throw", "never"]) {
      let calls = 0, bodyReads = 0, cancels = 0, signal, release, reject;
      const transport = (path, init) => {
        calls++;
        assert.equal(path, expectedPath);
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "manual");
        assert.equal(JSON.parse(init.body).video_id, "video-1");
        signal = init.signal;
        return new Promise((ok, fail) => { release = ok; reject = fail; });
      };
      let watchdog;
      try {
        const actual = await Promise.race([
          make(mode, transport, 5)(form),
          new Promise((_, fail) => { watchdog = setTimeout(() => fail(Error("header wait did not settle")), 1000); }),
        ]);
        assert.deepEqual(actual, unknown, mode + "/" + late);
        assert.equal(calls, 1);
        assert.equal(signal.aborted, true);
        if (late === "reject") reject(Error("late transport failure"));
        else if (late !== "never") release({
          status: 200, ok: true, redirected: false, type: "basic",
          json: async () => { bodyReads++; return { ok: true, nextHref: "/admin/videos?status=review" }; },
          body: { cancel() {
            cancels++;
            if (late === "cancel-reject") return Promise.reject(Error("cancel failed"));
            if (late === "cancel-pending") return new Promise(() => {});
            if (late === "cancel-throw") throw Error("cancel threw");
            return Promise.resolve();
          } },
        });
        await new Promise(ok => setTimeout(ok, 0));
        assert.equal(bodyReads, 0);
        assert.equal(cancels, late === "reject" || late === "never" ? 0 : 1);
        assert.equal(calls, 1);
      } finally { clearTimeout(watchdog); }
    }
  }
  // Immediate direct statuses and valid body receipts still settle normally;
  // neither the header nor the JSON timer may abort a settled request later.
  const settled = [];
  for (const mode of ["approve", "approveAndNext", "setStatus", "moderation"]) {
    for (const [code, payload, expected] of [
      [200, { ok: true }, { ok: true }],
      [400, { ok: false, message: "validation" }, { ok: false, message: "validation" }],
      [409, { ok: false, message: "conflict" }, { ok: false, message: "conflict", retryable: true }],
      [401, {}, { ok: false, message: "ログイン状態を再確認してください。", retryable: true }],
      [403, {}, { ok: false, message: "管理者権限がありません。", retryable: true }],
    ]) {
      let calls = 0;
      const result = await make(mode, async (_path, init) => {
        calls++;
        settled.push(init.signal);
        return json(code, payload);
      }, 100)(form);
      assert.deepEqual(result, expected);
      assert.equal(calls, 1);
      assert.equal(settled.at(-1).aborted, false);
    }
    let signal, calls = 0;
    const result = await make(mode, (_path, init) => {
      calls++; signal = init.signal; throw Error("sync transport");
    }, 100)(form);
    assert.deepEqual(result, unknown);
    assert.equal(calls, 1);
    settled.push(signal);
  }
  await new Promise(ok => setTimeout(ok, 120));
  assert.ok(settled.every(signal => !signal.aborted));
});

test("MIG-0729 U02: a post-timeout GET cannot admit a second write while the first submission is still running", async () => {
  const dom = new JSDOM();
  const form = new FormData();
  form.set("video_id", "video-1");
  form.set("case_type", "void");
  const finishFirst = deferredReceipt();
  let posts = 0;
  let commits = 0;
  const action = createModerationCaseAction(async () => {
    posts++;
    if (posts === 1) await finishFirst.promise;
    commits++;
    return json(200, { ok: true });
  }, 5);
  const options = { videoId: "video-1", leaseDocument: dom.window.document };
  const first = createAdminVideoMutationGate(options);
  const retireFirst = first.activate();
  try {
    assert.equal((await first.run(action, form)).outcomeUnknown, true);
    assert.equal(commits, 0, "the first write is still running after the client deadline");
    retireFirst();
    const returned = createAdminVideoMutationGate(options);
    const retireReturned = returned.activate();
    try {
      returned.observeReadback(1, 1); // The GET returned the unchanged pre-write snapshot.
      assert.equal(returned.getPhase(), "unconfirmed");
      assert.equal((await returned.run(action, form)).ok, false);
      assert.equal(posts, 1);
      finishFirst.resolve();
      await finishFirst.promise;
      assert.equal(commits, 1);
      returned.observeReadback(2, 2);
      assert.equal(returned.getPhase(), "unconfirmed", "an ordinary GET has no terminal operation receipt");
    } finally {
      retireReturned();
    }
  } finally {
    finishFirst.resolve();
    retireFirst();
    dom.window.close();
  }
});

test("MIG-0729 U02: status_unverified stays write-blocked after GET reconciliation", async () => {
  const form=new FormData();
  form.set("video_id","video-1");
  form.set("status","public");
  form.set("case_type","void");
  form.set("review_event_id","e1");
  const message="状態の確認に失敗しました。状態を再取得してから操作してください。";
  const nextHref="/admin/videos/next?event=e1";
  const fallback="状態を再取得してから操作してください。";
  const modes=["approve","approveAndNext","setStatus","moderation"];
  const make=(mode,fetchFn)=>mode==="moderation"?createModerationCaseAction(fetchFn):
    createAdminVideoStatusActions(fetchFn)[mode];
  for(const mode of modes){
    for(const status of [200,400,409,422,503])for(const retryable of [false,true,undefined])
      for(const text of [message,undefined])for(const success of [false,true]){
        let posts=0;
        const action=make(mode,async(path,init)=>{
          posts++;
          assert.equal(path,mode==="moderation"?"/api/admin/moderation/cases":"/api/admin/videos/video-1/status");
          assert.equal(init.method,"POST");
          assert.equal(init.redirect,"manual");
          assert.equal(JSON.parse(init.body).video_id,"video-1");
          return json(status,{ok:success,errorCode:"status_unverified",retryable,
            message:text,nextHref,pendingPublicReflection:true,traceId:"fixture"});
        });
        const gate=createAdminVideoMutationGate();
        const retire=gate.activate();
        try{
          gate.observeReadback(4,4);
          assert.deepEqual(await gate.run(action,form),{ok:false,
            message:success?"管理者APIの応答が不正です。":text??fallback,retryable:true,outcomeUnknown:true});
          assert.equal(gate.getPhase(),"unconfirmed");
          assert.equal(posts,1);
          for(const other of modes){
            assert.equal((await gate.run(make(other,async()=>{posts++;return json(200,{ok:true});}),form)).ok,false);
          }
          gate.observeReadback(4,4);
          gate.observeReadback(5,4);
          assert.equal(gate.getPhase(),"unconfirmed");
          assert.equal(posts,1);
          gate.observeReadback(5,5);
          assert.equal(gate.getPhase(),"unconfirmed");
          assert.equal(posts,1,"readback does not itself dispatch another mutation");
        }finally{retire();}
      }
    for(const [status,body,expected] of [
      [200,{ok:false,errorCode:"visibility_precommit_failed",message:"fence failed",retryable:false},{ok:false,message:"fence failed"}],
      [400,{ok:false,message:"validation"},{ok:false,message:"validation"}],
      [409,{ok:false,errorCode:"concurrent_update",message:"conflict",retryable:true},{ok:false,message:"conflict",retryable:true}],
      [200,{ok:true,message:"saved",pendingPublicReflection:true},{ok:true,message:"saved",pendingPublicReflection:true}],
      [401,{ok:false,errorCode:"status_unverified"},{ok:false,message:"ログイン状態を再確認してください。",retryable:true}],
      [403,{ok:false,errorCode:"status_unverified"},{ok:false,message:"管理者権限がありません。",retryable:true}],
      [404,{ok:false,errorCode:"status_unverified"},{ok:false,message:"管理者APIを利用できません。"}],
      [501,{ok:false,errorCode:"status_unverified"},{ok:false,message:"管理者APIを利用できません。"}],
    ]){
      let posts=0;
      assert.deepEqual(await make(mode,async()=>{posts++;return json(status,body);})(form),expected);
      assert.equal(posts,1);
    }
  }
});


test("MIG-0729 U02: stalled detail GET distinguishes missing headers, invalid 200, and direct denial",async t=>{
  const {getEventListeners}=await import("node:events");
  t.mock.timers.enable({apis:["setTimeout"]});
  try{
    for(const mode of ["headers","body","forbidden","timely","caller-abort"]){
      const caller=new AbortController();
      let calls=0,reads=0,cancels=0,requestSignal,releaseHeaders,releaseBody,enterBody;
      const headers=new Promise(r=>releaseHeaders=r),body=new Promise(r=>releaseBody=r),entered=new Promise(r=>enterBody=r);
      const code=mode==="forbidden"?403:200;
      const receipt={status:code,ok:code===200,type:"basic",headers:new Headers({"content-type":"application/json"}),
        json(){reads++;enterBody();return body},body:{cancel(){cancels++;return Promise.resolve()}}};
      const pending=loadAdminVideoDetail(async(_path,init)=>{calls++;requestSignal=init.signal;return headers},
        "video-1","event/1",caller.signal);
      assert.equal(calls,1);
      t.mock.timers.tick(mode==="forbidden"?4900:3000);
      if(mode!=="headers"){releaseHeaders(receipt);await entered;}
      if(mode==="timely"){
        t.mock.timers.tick(1999);releaseBody(detail);
        assert.deepEqual(await pending,{status:"ok",data:detail});
        t.mock.timers.tick(5000);assert.equal(requestSignal.aborted,false);
      }else{
        if(mode==="caller-abort")caller.abort();else t.mock.timers.tick(mode==="forbidden"?100:2000);
        const expected={status:mode==="body"?"invalid":mode==="forbidden"?"forbidden":"unavailable"};
        assert.deepEqual(await pending,expected);assert.equal(requestSignal.aborted,true);
        if(mode==="headers")releaseHeaders(receipt);else releaseBody(detail);
        await new Promise(r=>setImmediate(r));assert.deepEqual(await pending,expected);
      }
      assert.equal(caller.signal.aborted,mode==="caller-abort");
      assert.equal(getEventListeners(caller.signal,"abort").length,0);
      assert.equal(calls,1);assert.equal(reads,mode==="headers"?0:1);
      assert.equal(cancels,mode==="headers"?1:0);
    }
  }finally{t.mock.timers.reset();}
});

test("MIG-0729 U02: mutation adapters reject non-JSON or Content-Range 200 receipts before reading body", async () => {
  const form = new FormData();
  form.set("video_id", "video-1");
  form.set("status", "private");
  form.set("case_type", "void");
  form.set("review_event_id", "event/1");
  const unknown = {
    ok: false,
    message: "通信状態を確認し、作品の現在の状態を再取得してください。",
    retryable: true, outcomeUnknown: true,
  };
  const badResponses = [
    () => new Response(JSON.stringify({ ok: true, nextHref: "/admin/videos/next?event=event%2F1" }), {
      status: 200, headers: { "content-type": "text/plain" },
    }),
    () => new Response(JSON.stringify({ ok: true, nextHref: "/admin/videos/next?event=event%2F1" }), {
      status: 200, headers: { "content-type": "application/json", "content-range": "bytes 0-32/64" },
    }),
    () => new Response(JSON.stringify({ ok: true, nextHref: "/admin/videos/next?event=event%2F1" }), {
      status: 200, headers: { "content-type": "application/json; charset=iso-8859-1" },
    }),
    () => new Response(JSON.stringify({ ok: true, nextHref: "/admin/videos/next?event=event%2F1" }), {
      status: 200,
    }),
    () => new Response(JSON.stringify({ ok: false, message: "validation" }), {
      status: 400, headers: { "content-type": "text/html" },
    }),
  ];
  for (const kind of ["approve", "approveAndNext", "setStatus", "moderation"]) {
    for (const makeRes of badResponses) {
      let calls = 0;
      const res = makeRes();
      const fetchFn = async (_path, init) => {
        calls++;
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "manual");
        return res;
      };
      const action = kind === "moderation"
        ? createModerationCaseAction(fetchFn)
        : createAdminVideoStatusActions(fetchFn)[kind];
      const out = await action(form);
      assert.deepEqual(out, unknown, `${kind} must classify incoherent metadata as unverified`);
      assert.equal(out.nextHref, undefined, `${kind} must never navigate on incoherent metadata`);
      assert.equal(calls, 1, `${kind} must never replay POST`);
      assert.equal(res.bodyUsed, false, `${kind} must not read body on incoherent metadata`);
    }
  }
});

test("MIG-0729 U02: A -> B -> A remount shares document video lease and blocks concurrent POST until settlement + readback", async () => {
  await withMutationDom(async ({ dom, root }) => {
    const firstPost = deferredReceipt();
    const posts = [];
    const gets = [];
    const postSettlementGet = deferredReceipt();
    let settled = false;
    const fetchFn = async (path, init) => {
      if (init?.method === "POST") {
        posts.push({ path, body: JSON.parse(init.body) });
        return firstPost.promise;
      }
      gets.push(path);
      if (path.startsWith("/api/admin-read/videos/video-2")) {
        return json(200, { ...detail, event: null, video: { ...detail.video, id: "video-2", title: "VIDEO_B" } });
      }
      if (settled) {
        return postSettlementGet.promise;
      }
      return json(200, { ...detail, event: null, video: { ...detail.video, id: "video-1", title: "VIDEO_A" } });
    };
    const renderAt = (entry, key) => React.act(async () => {
      root.render(React.createElement(MemoryRouter, { key, initialEntries: [entry] },
        React.createElement(Routes, null,
          React.createElement(Route, {
            path: "/admin/videos/:id",
            element: React.createElement(AdminVideoDetail, { fetchFn }),
          }),
        )));
    });
    const approveBtn = () => [...dom.window.document.querySelectorAll("button")]
      .find(b => b.textContent.trim() === "承認");

    // 1. Mount A and start a pending approve POST.
    await renderAt("/admin/videos/video-1", "a1");
    assert.match(dom.window.document.body.textContent, /VIDEO_A/);
    assert.equal(approveBtn()?.disabled, false);
    await React.act(async () => {
      approveBtn().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    assert.equal(posts.length, 1);
    assert.equal(approveBtn()?.disabled, true);

    // 2. Navigate A -> B (video-2 is unaffected and interactive).
    await renderAt("/admin/videos/video-2", "b1");
    assert.match(dom.window.document.body.textContent, /VIDEO_B/);
    assert.equal(approveBtn()?.disabled, false);

    // 3. Return B -> A while first POST is still unresolved: controls must remain disabled and no second POST may start.
    await renderAt("/admin/videos/video-1", "a2");
    assert.match(dom.window.document.body.textContent, /VIDEO_A/);
    assert.match(dom.window.document.body.textContent, /作品操作を処理中/);
    assert.equal(approveBtn()?.disabled, true);
    assert.equal(dom.window.document.querySelector('[name="private_note"]').disabled, true);
    await React.act(async () => {
      approveBtn().dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    assert.equal(posts.length, 1, "returning to A while prior POST is unresolved must not start a second POST");

    // 4. Resolve first POST: A2 transitions to readback without implicit refresh; stays locked until explicit fresh GET completes.
    settled = true;
    const getsBeforeSettle = gets.length;
    await React.act(async () => {
      firstPost.resolve(json(200, { ok: true, message: "OLD_VIEW_SAVED" }));
    });
    assert.equal(gets.length, getsBeforeSettle, "stale settlement must not implicitly trigger a GET");
    assert.doesNotMatch(dom.window.document.body.textContent, /OLD_VIEW_SAVED/, "stale notice must not leak into returned view");
    assert.equal(approveBtn()?.disabled, true, "controls remain locked until post-settlement GET arrives");
    const refreshBtn = [...dom.window.document.querySelectorAll("button")]
      .find(b => b.textContent.trim() === "最新の作品詳細を再取得");
    assert.ok(refreshBtn, "readback banner must prompt explicit refresh");
    await React.act(async () => {
      refreshBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    assert.equal(gets.length, getsBeforeSettle + 1, "explicit readback click initiates fresh authoritative GET");

    // 5. Deliver fresh post-settlement GET: controls unlock cleanly with fresh state.
    await React.act(async () => {
      postSettlementGet.resolve(json(200, {
        ...detail, event: null, video: { ...detail.video, id: "video-1", title: "VIDEO_A_FRESH", visibility_status: "pending" },
      }));
    });
    assert.match(dom.window.document.body.textContent, /VIDEO_A_FRESH/);
    assert.equal(approveBtn()?.disabled, false);
    assert.equal(posts.length, 1);
  });

  // Also verify direct gate-level A -> B -> A lease sharing without React.
  const doc = new JSDOM("<!doctype html><html><body></body></html>").window.document;
  const gateA1 = createAdminVideoMutationGate({ videoId: "video-1", leaseDocument: doc });
  const gateA2 = createAdminVideoMutationGate({ videoId: "video-1", leaseDocument: doc });
  const gateB = createAdminVideoMutationGate({ videoId: "video-2", leaseDocument: doc });
  const retireA1 = gateA1.activate();
  const retireB = gateB.activate();
  const pendingA1 = deferredReceipt();
  let calls = 0;
  const form = new FormData();
  const run1 = gateA1.run(async () => { calls++; return pendingA1.promise; }, form);
  assert.equal(calls, 1);
  retireA1();
  const retireA2 = gateA2.activate();
  try {
    assert.equal(gateA2.getPhase(), "pending");
    assert.equal(gateB.getPhase(), "idle");
    const blocked = await gateA2.run(async () => { calls++; return { ok: true }; }, form);
    assert.equal(blocked.ok, false);
    assert.equal(calls, 1, "new gate for same video must not invoke transport while prior POST is pending");
    pendingA1.resolve({ ok: true });
    await run1;
    assert.equal(gateA2.getPhase(), "readback");
  } finally {
    retireA2();
    retireB();
  }
});
