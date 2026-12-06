import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import { createManageVideoDetailApi, validManageVideoDetailReceipt } from "../.test-dist/apps/ops/src/api/manageVideoDetail.js";
import { EventVideoDetailContent, safeReviewNextHref } from "../.test-dist/apps/ops/src/routes/manage/EventVideoDetail.js";
import { videoReviewPublicHref } from "../.test-dist/apps/ops/src/components/videoReview/shared.js";
const h = (type, props, ...children) => React.createElement(type, props, ...children);
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const video = (over = {}) => ({
  id: "vid/1", title: "作品", creator_name: "投稿者", creator_x_user_id: null,
  created_at: 1730000000, source_type: "youtube", youtube_video_id: "AbCdEfGhI12",
  music: null, credit: null, intro_comment: null, highlights: null,
  production_story: null, stagePermission: null, visibility_status: "pending",
  software_label: null, event_ids: ["event/1"],
  customAnswers: [{ label: "質問", answer: "答え", required: true }],
  members: [{ name: "参加者", role: "編集", x_user_id: null, is_public_member: false, chapters: null }],
  ...over,
});
const fixture = (over = {}) => ({
  isAdmin: false, event: { id: "event/1", title: "イベント", accent_color: null },
  pendingCount: 1, canReview: false, video: video(), truncated: false, ...over,
});
const render = (result, extra = {}) => new JSDOM(renderToStaticMarkup(h(MemoryRouter, null,
  h(EventVideoDetailContent, {
    eventId: "event/1", videoId: result.status === "ok" ? result.data.video.id : "vid/1", result, refresh() {}, navigate() {}, ...extra,
  })
))).window.document;

test("MIG-0724 U03: API GET preserves encoded event/video, cookie/no-store and validated contract", async () => {
  const requests = [];
  const api = createManageVideoDetailApi(async (path, init) => {
    requests.push([path, init]);
    return json(200, fixture());
  });
  const result = await api.getDetail("event/1", "vid/1");
  assert.equal(result.status, "ok");
  assert.equal(result.data.video.id, "vid/1");
  assert.equal(requests[0][0], "/api/manage/events/event%2F1/videos/vid%2F1");
  assert.equal(requests[0][1].credentials, "same-origin");
  assert.equal(requests[0][1].cache, "no-store");
  assert.equal(requests[0][1].method, "GET");
  assert.equal(requests.length, 1);
});

test("MIG-0724 U03: different event/video, no link, invalid shapes or over-limit data fail closed", async () => {
  const variants = [
    fixture({ event: { id: "elsewhere", title: "secret", accent_color: null } }),
    fixture({ video: video({ id: "other" }) }),
    fixture({ video: video({ event_ids: ["elsewhere"] }) }),
    fixture({ canReview: "yes" }),
    fixture({ truncated: "no" }),
    fixture({ video: video({ customAnswers: Array.from({ length: 101 }, () => ({ label: "", answer: "", required: false })) }) }),
    fixture({ video: video({ members: Array.from({ length: 101 }, () => ({ name: "", role: null, x_user_id: null, is_public_member: true, chapters: null })) }) }),
    fixture({ video: video({ created_at: Number.NaN }) }),
    fixture({ pendingCount: -1 }),
  ];
  for (const payload of variants) {
    const result = await createManageVideoDetailApi(async () => json(200, payload)).getDetail("event/1", "vid/1");
    assert.equal(result.status, "unavailable");
  }
  assert.equal((await createManageVideoDetailApi(async () => json(200, fixture())).getDetail("", "vid/1")).status, "unavailable");
});
test("MIG-0724 U03: 401/403/404/501/503 + abort never show protected data", async () => {
  for (const [status, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"], [501, "unsupported"], [503, "unavailable"]]) {
    const result = await createManageVideoDetailApi(async () => json(status, {})).getDetail("event/1", "vid/1");
    assert.equal(result.status, expected);
  }
  const abort = new AbortController();
  const result = await createManageVideoDetailApi(async () => {
    abort.abort();
    return json(200, fixture());
  }).getDetail("event/1", "vid/1", abort.signal);
  assert.equal(result.status, "unavailable");
});
test("MIG-0724 U03 T05: staff without video.status sees details but no status buttons", () => {
  const document = render({ status: "ok", data: fixture() });
  assert.match(document.body.textContent, /作品審査 — 作品/);
  assert.match(document.body.textContent, /公開状態の変更権限がありません/);
  assert.match(document.body.textContent, /質問/);
  assert.match(document.body.textContent, /参加者/);
  assert.equal(document.querySelectorAll("button").length, 0);
  assert.ok(document.querySelector('a[href="/dashboard/edit/vid%2F1?privileged=event"]'));
  assert.ok(document.querySelector('a[href="/AbCdEfGhI12"]'));
  assert.equal(document.querySelectorAll('a[href^="/admin/videos/"]').length, 0);
});

test("MIG-0724 U03: public review link follows CURRENT normalized YouTube or safe internal ID", () => {
  const yt = "AbCdEfGhI12";
  const accepted = [yt," "+yt+" ","https://youtu.be/"+yt+"?t=3",
    "https://www.youtube.com/watch?v="+yt,"https://m.youtube.com/shorts/"+yt,
    "https://www.youtube.com/embed/"+yt,"https://youtube.com/live/"+yt,
    "http://youtube.com/v/"+yt,"https://youtube.com/watch?other=1&v="+yt];
  const rejected = [null,undefined,""," ","short","https://evil.test/watch?v="+yt,
    "ftp://youtube.com/watch?v="+yt,"//youtube.com/watch?v="+yt,
    "https://youtu.be/short","https://youtube.com/watch?v=short","/admin","https://youtube.com.evil.test/watch?v="+yt,
    "bad/id","https://youtube.com/watch?v="+yt+"x"];
  const ids = ["video-1","a_b-9","a".repeat(128),"a".repeat(129),"vid/1","a?b","a#b","日本語","%2F",".","..",""," a ","\\host"];
  for (const id of ids) {
    for (const youtube_video_id of accepted) {
      assert.equal(videoReviewPublicHref({id,youtube_video_id}),"/"+yt);
    }
    const fallback=/^[A-Za-z0-9_-]{1,128}$/.test(id)?"/"+id:"/list";
    for (const youtube_video_id of rejected) {
      assert.equal(videoReviewPublicHref({id,youtube_video_id}),fallback);
    }
  }
});

test("MIG-0724 U03: rendered public destination remains canonical without changing protected links", () => {
  const yt="AbCdEfGhI12";
  for (const isAdmin of [false,true]) for (const [id,youtube_video_id,expected] of [
    ["vid/1","https://youtu.be/"+yt+"?t=3","/"+yt],
    ["video-1","https://www.youtube.com/watch?v="+yt,"/"+yt],
    ["video-1","https://youtube.com/shorts/"+yt,"/"+yt],
    ["video-1",null,"/video-1"],
    ["vid/1",null,"/list"],
    ["日本語","https://evil.test/watch?v="+yt,"/list"],
    ["a".repeat(129),"short","/list"],
  ]) {
    const document=render({status:"ok",data:fixture({isAdmin,canReview:isAdmin,video:video({id,youtube_video_id})})},{videoId:id});
    try {
      const links=[...document.querySelectorAll(".video-review-actions a")];
      const publicLink=links.find(a=>a.textContent.trim()==="公開ページ");
      assert.equal(publicLink?.getAttribute("href"),expected);
      assert.equal(links.find(a=>a.textContent.trim()==="作品内容を確認")?.getAttribute("href"),
        "/dashboard/edit/"+encodeURIComponent(id)+"?privileged=event");
      assert.equal(links.find(a=>a.textContent.trim()==="管理者用詳細")?.getAttribute("href"),
        isAdmin?"/admin/videos/"+encodeURIComponent(id):undefined);
      assert.equal(document.querySelectorAll("form").length,0);
    } finally {document.defaultView.close();}
  }
});

test("MIG-0724 U03: admin and staff edit UI depends on audit-verified injected callbacks", () => {
  const data = fixture({ isAdmin: true, canReview: true });
  const readOnly = render({ status: "ok", data });
  assert.match(readOnly.body.textContent, /API移行の検証完了後/);
  assert.equal(readOnly.querySelectorAll("button").length, 0);
  assert.ok(readOnly.querySelector('a[href="/admin/videos/vid%2F1"]'));
  const action = async () => ({ ok: true });
  const live = render({ status: "ok", data }, { approveAction: action, approveAndNextAction: action, statusAction: action });
  assert.equal(live.querySelectorAll("button").length, 3);
  assert.ok(live.querySelector("select"));
  assert.doesNotMatch(live.body.textContent, /API移行の検証完了後/);
  const truncated = render({ status: "ok", data: fixture({ truncated: true }) });
  assert.match(truncated.querySelector('[role="alert"]')?.textContent ?? "", /使用ソフトの一部はAPIの上限/);
});
test("MIG-0724 U03: stale content or read error never leaks private video", () => {
  for (const bad of [
    [{ status: "ok", data: fixture() }, { eventId: "other" }],
    [{ status: "ok", data: fixture() }, { videoId: "other" }],
    [{ status: "ok", data: fixture({ video: video({ event_ids: ["other"] }) }) }, {}],
    [{ status: "unavailable" }, {}],
  ]) {
    const document = render(bad[0], bad[1]);
    assert.doesNotMatch(document.body.textContent, /投稿者|参加者|質問/);
  }
});
test("MIG-0724 U03: exact event-scoped detail receipt, count and answer/member consistency", async () => {
  const eventId = "event/1", videoId = "vid/1";
  const member = video().members[0];
  const answer = video().customAnswers[0];
  const cases = [
    [fixture(), true],
    [fixture({ truncated: true }), true],
    [fixture({ pendingCount: 0, video: video({ visibility_status: "public" }) }), true],
    [fixture({ video: video({ visibility_status: "legacy_unknown" }), pendingCount: 0 }), true],
    [fixture({ video: video({ customAnswers: [], members: [] }) }), true],
    [fixture({ video: video({ customAnswers: [{ ...answer, answer: "（未回答）" },
      { ...answer, answer: "first\nsecond" }] }) }), true],
    [fixture({ video: video({ members: [{ ...member, x_user_id: "member", chapters: "00:10 intro" }] }) }), true],
    [fixture({ video: video({ members: [{ ...member, x_user_id: "", chapters: null }] }) }), true],
    [fixture({ isAdmin: true, canReview: true }), true],
    [fixture({ isAdmin: true, canReview: false }), false],
    [fixture({ video: video({ members: [
      { ...member, x_user_id: "member", chapters: "00:10 intro" },
      { ...member, role: "撮影", x_user_id: "member", chapters: "00:10 intro" },
    ] }) }), true],
    [fixture({ video: video({ members: [
      { ...member, x_user_id: "member", chapters: null },
      { ...member, x_user_id: "member", chapters: null },
    ] }) }), true],
    [fixture({ video: video({ members: [
      { ...member, x_user_id: "Member", chapters: "00:10 intro" },
      { ...member, x_user_id: "member", chapters: "00:20 outro" },
      { ...member, x_user_id: " member ", chapters: null },
    ] }) }), true],
    [fixture({ video: video({ members: [
      { ...member, x_user_id: "member", chapters: "00:10 intro" },
      { ...member, x_user_id: "member", chapters: "00:20 outro" },
    ] }) }), false],
    [fixture({ truncated: true, video: video({ members: [
      { ...member, x_user_id: "member", chapters: null },
      { ...member, x_user_id: "member", chapters: "00:10 intro" },
    ] }) }), false],
    [fixture({ video: video({ members: [
      { ...member, x_user_id: "__proto__", chapters: null },
      { ...member, x_user_id: "__proto__", chapters: "00:10 intro" },
    ] }) }), false],
    [fixture({ video: video({ members: [
      { ...member, x_user_id: "constructor", chapters: "00:10 intro" },
      { ...member, x_user_id: "constructor", chapters: "00:10 intro" },
    ] }) }), true],
    [fixture({ video: video({ event_ids: [eventId, "other"] }) }), false],
    [fixture({ video: video({ event_ids: ["other", eventId] }) }), false],
    [fixture({ video: video({ event_ids: [eventId, eventId] }) }), false],
    [fixture({ video: video({ event_ids: [eventId, ""] }) }), false],
    [fixture({ video: video({ event_ids: [], title: "PRIVATE_INVALID_DETAIL" }) }), false],
    [fixture({ pendingCount: 0 }), false],
    [fixture({ video: video({ customAnswers: [{ ...answer, answer: "" }] }) }), false],
    [fixture({ video: video({ customAnswers: [{ ...answer, answer: "   " }] }) }), false],
    [fixture({ video: video({ customAnswers: [{ ...answer, answer: " trailing " }] }) }), false],
    [fixture({ video: video({ members: [{ ...member, chapters: "00:10 private" }] }) }), false],
    [fixture({ video: video({ members: [{ ...member, x_user_id: "", chapters: "" }] }) }), false],
  ];
  for (const [data, valid] of cases) {
    let calls = 0;
    const api = createManageVideoDetailApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/manage/events/event%2F1/videos/vid%2F1");
      assert.equal(init.method, "GET");
      return json(200, data);
    });
    assert.equal(validManageVideoDetailReceipt(data, eventId, videoId), valid);
    const result = await api.getDetail(eventId, videoId);
    assert.equal(result.status, valid ? "ok" : "unavailable");
    assert.equal(calls, 1);
    const action = async () => { assert.fail("render must not write"); };
    const document = render({ status: "ok", data }, { approveAction: action, approveAndNextAction: action, statusAction: action });
    if (valid) {
      assert.ok(document.querySelector(".manage-event-page-shell"));
      assert.match(document.body.textContent, /作品審査 — 作品/);
    } else {
      assert.equal(document.querySelector(".manage-event-page-shell"), null);
      assert.doesNotMatch(document.body.textContent, /作品審査 — 作品|投稿者|参加者|質問|PRIVATE_INVALID_DETAIL/);
      assert.deepEqual([...document.querySelectorAll("button")].map(b => b.textContent), ["再取得"]);
      assert.equal(document.querySelectorAll("form,a").length, 0);
    }
  }
});

test("MIG-0724 U03: approve-next href remains limited to the same event queue", () => {
  assert.equal(safeReviewNextHref("event/1", "/manage/events/event%2F1/videos/next?status=pending"), "/manage/events/event%2F1/videos/next?status=pending");
  // When the last pending video is approved, CURRENT navigates back to the queue.
  assert.equal(
    safeReviewNextHref("event/1", "/manage/events/event%2F1/videos?status=review"),
    "/manage/events/event%2F1/videos?status=review",
  );
  for (const unsafeQueue of [
    "/manage/events/event%2F1/videos?status=public",
    "/manage/events/event%2F1/videos?status=review&redirect=https://attacker.test",
    "/manage/events/other/videos?status=review",
  ]) assert.equal(safeReviewNextHref("event/1", unsafeQueue), null, unsafeQueue);
  for (const unsafe of [
    "https://attacker.test", "//attacker.test", "/admin/videos/2", "/manage/events/other/videos/next",
    "/manage/events/event%2F1/videos/", "/manage/events/event%2F1/videos//escape",
    "/manage/events/event%2F1/videos/%ZZ",
    "/manage/events/event%2F1/videos/../dashboard/edit/some-long-escaped-id",
    "/manage/events/event%2F1/videos/%2e%2e/dashboard/edit/some-long-escaped-id",
  ]) assert.equal(safeReviewNextHref("event/1", unsafe), null, unsafe);
});

test("MIG-0724 U03: malformed route IDs fail closed before fetch and ordinary encoded IDs retain their exact path", async () => {
  const requests = [];
  const api = createManageVideoDetailApi(async (path, init) => {
    requests.push([path, init]);
    return json(404, {});
  });
  for (const bad of ["", ".", "..", "\uD800", "\uDC00", "a\uD800z", "\uDC00x"]) {
    for (const [eventId, videoId] of [[bad, "vid/1"], ["event/1", bad]]) {
      assert.deepEqual(await api.getDetail(eventId, videoId), { status: "unavailable" });
      assert.equal(requests.length, 0, "invalid path must never reach fetch");
    }
  }
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await api.getDetail("event/1", "vid/1", aborted.signal), { status: "unavailable" });
  assert.equal(requests.length, 0);
  for (const id of ["a/b", "a\\b", "%2e%2e", "a?b#c", " a ", "日本語", "😀", "a..b"]) {
    const result = await api.getDetail(id, id);
    assert.deepEqual(result, { status: "notFound" });
    const [path, init] = requests.at(-1);
    const expected = "/api/manage/events/" + encodeURIComponent(id) + "/videos/" + encodeURIComponent(id);
    assert.equal(path, expected);
    assert.equal(new URL(path, "https://flamenode.test").pathname, expected);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
  }
  assert.equal(requests.length, 8);
});

test("MIG-0724 U03: detail refuses redirected/opaque receipts before decoding protected data", async () => {
  const receipts = [
    ...[300,301,302,303,304,307,308,399].map(status => ({ status })),
    { status: 0, type: "opaqueredirect" }, { status: 0, type: "opaque" }, { status: 0, type: "error" },
    { status: 200, type: "opaque" }, { status: 200, type: "opaqueredirect" },
    ...[200,401,403,404,501].map(status => ({ status, redirected: true })),
  ];
  for (const receipt of receipts) {
    let calls = 0, decoded = 0;
    const result = await createManageVideoDetailApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/manage/events/event%2F1/videos/vid%2F1");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "same-origin");
      return { ...receipt, json: async () => { decoded++; return fixture(); } };
    }).getDetail("event/1", "vid/1");
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal(decoded, 0);
    assert.equal(calls, 1);
  }
  const denied = await createManageVideoDetailApi(async (_path, init) => {
    assert.equal(init.redirect, "error");
    return json(403, { redirect: "/dashboard" });
  }).getDetail("event/1", "vid/1");
  assert.deepEqual(denied, { status: "forbidden", redirect: "/dashboard" });
});
