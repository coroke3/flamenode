import test from "node:test";
import assert from "node:assert/strict";
import { matchRoutes } from "react-router-dom";
import {
  parseAdminVideoFilters,
  buildAdminVideoHref,
  adminVideoFilterHref,
  adminVideoTotalPages,
  adminVideoListRecovery,
  adminVideoPageNumbers,
  adminVideoRelativeLabel,
  adminVideoRowLinks,
  loadAdminVideos,
} from "../.test-dist/apps/ops/src/api/adminVideos.js";

const fixture = {
  q: "作者",
  status: "review",
  event: "event-1",
  paging: { page: 3, pageSize: 50, total: 101 },
  videos: [{
    id: "video-1", title: "Example", source_type: "youtube",
    youtube_video_id: null, display_name: "creator", status: "pending",
    created_at: 1_700_000_000,
    review: { stage_permission_summary: "pending", required_unanswered_count: 2 },
  }],
  events: [{ id: "event-1", title: "Event" }],
  reviewSummaries: "included",
  degraded: false,
};
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});

test("MIG-0729 U01: row navigation preserves exact path IDs and audit query scope", () => {
  const routes = [{ path: "/admin/videos/:id" }, { path: "/admin/videos/:id/members" }, { path: "/dashboard/edit/:id" }];
  const origin = "https://flamenode.invalid";
  for (const id of ["video-1", "vid/1", "作品😀", "a%25b", "a?b#c", "a.b", "a".repeat(64), "a".repeat(65), "a".repeat(256), " video ", "a\\b"]) {
    for (const isReview of [false, true]) {
      const event = "event/1 + 日本語";
      const links = adminVideoRowLinks(id, event, isReview);
      const memberEligible = id.length <= 64 && id === id.trim() && !/[\/\\]/.test(id);
      assert.equal(!!links.members, memberEligible, id);
      assert.equal(!!links.content, isReview, id);
      if (isReview) {
        assert.equal(links.content, "/dashboard/edit/" + encodeURIComponent(id));
        const content = new URL(links.content, origin);
        assert.equal(content.search, "", "CURRENT content review is not privileged or event scoped");
        assert.equal(content.hash, "");
      }
      for (const href of [links.detail, ...(memberEligible ? [links.members] : []), ...(isReview ? [links.content] : [])]) {
        assert.ok(href, id);
        const url = new URL(href, origin);
        const match = matchRoutes(routes, url.pathname)?.at(-1);
        assert.equal(url.origin, origin);
        assert.equal(match?.params.id, id);
        assert.equal(url.searchParams.get("event"), isReview && href === links.detail ? event : null);
      }
      if (id === id.trim()) {
        const url = new URL(links.audit, origin);
        assert.equal(url.pathname, "/admin/audit");
        assert.equal(url.searchParams.get("table"), "videos");
        assert.equal(url.searchParams.get("record"), id);
      } else {
        assert.equal(links.audit, undefined, "audit server trims record filter");
      }
    }
  }
  for (const id of [".", "..", "a%2Fb", "%2f", "a".repeat(257)]) {
    for (const isReview of [false, true]) {
      const links = adminVideoRowLinks(id, "", isReview);
      assert.equal(links.detail, undefined);
      assert.equal(links.content, undefined);
      assert.equal(links.members, undefined);
      assert.equal(new URL(links.audit, origin).searchParams.get("record"), id);
    }
  }
  for (const id of ["", "\u0000", "x\u001fy", "x\u007fy", "\ud800", "a\udfff"]) {
    assert.deepEqual(adminVideoRowLinks(id, "", true), {});
  }
  const badContext = adminVideoRowLinks("video-1", "\ud800", true);
  assert.equal(badContext.detail, undefined);
  assert.equal(badContext.content, "/dashboard/edit/video-1", "content is independent of review-event context");
  assert.equal(badContext.members, "/admin/videos/video-1/members");
  assert.equal(badContext.audit, "/admin/audit?table=videos&record=video-1");
  assert.equal(adminVideoRowLinks("video-1", "\ud800", false).detail, "/admin/videos/video-1");
});

test("MIG-0729 U01: first query values, status normalization, overflow and page clamping", () => {
  assert.deepEqual(parseAdminVideoFilters("?q=a&q=b&status=review&event=e1&page=3"), {
    q: "a", status: "review", event: "e1", page: 3,
  });
  assert.equal(parseAdminVideoFilters("?status=constructor&page=999999999999999999").status, "");
  for (const page of ["", "0", "-1", "Infinity", "NaN", "999999999999999999"]) {
    assert.equal(parseAdminVideoFilters(`?page=${page}`).page, 1, page);
  }
  for (const [raw, expected] of [["0003", 3], ["3.8", 3], ["1e2", 100], [" 2 ", 2]]) {
    assert.equal(parseAdminVideoFilters(`?page=${encodeURIComponent(raw)}`).page, expected, raw);
  }
  // In the Hono read path a numeric page must also produce a safe SQLite OFFSET.
  const unsafeOffsetPage = String(Math.floor(Number.MAX_SAFE_INTEGER / 50) + 2);
  assert.equal(parseAdminVideoFilters(`?page=${unsafeOffsetPage}`).page, 1);
  assert.equal(parseAdminVideoFilters("?status=all").status, "");
  assert.equal(parseAdminVideoFilters("?status=pending").status, "pending");
});

test("MIG-0729 U01: CURRENT trims only the first q/status/event value before the Hono GET", async () => {
  const cases = [
    [" \u3000作者\u00a0", "\t review \n", "\u3000event-1 ", "作者", "review", "event-1"],
    ["  a + b & c  ", " pending ", " event/1 ", "a + b & c", "pending", "event/1"],
    [" \t\u3000", " \t\u3000", " \t\u3000", "", "", ""],
    ["  q  ", "  invalid  ", "  ev  ", "q", "", "ev"],
    ["a  b", " voided ", "e  f", "a  b", "voided", "e  f"],
  ];
  for (const [q,status,event,expectedQ,expectedStatus,expectedEvent] of cases) {
    const query = new URLSearchParams([
      ["q",q], ["q","ignored-query"], ["status",status], ["status","public"],
      ["event",event], ["event","ignored-event"], ["page","0003"], ["page","7"],
    ]);
    const expected = {q:expectedQ,status:expectedStatus,event:expectedEvent,page:3};
    assert.deepEqual(parseAdminVideoFilters("?"+query),expected);
    const form = new FormData();
    for (const [key,value] of query) form.append(key,value);
    assert.equal(adminVideoFilterHref(form),buildAdminVideoHref(expected),
      "filter submission uses CURRENT normalization and drops page");
    assert.deepEqual(parseAdminVideoFilters(adminVideoFilterHref(form).split("?")[1]??""),
      {...expected,page:1});
  }

  const search = "?"+new URLSearchParams([
    ["q"," \u3000作者\u00a0"], ["q","ignored-query"],
    ["status"," review "], ["status","public"],
    ["event"," event-1\u3000"], ["event","ignored-event"], ["page","3"],
  ]);
  const normalized = "/api/admin-read/videos?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
  let calls=0;
  const valid = await loadAdminVideos(async (path,init)=>{
    calls++;
    assert.equal(path,normalized);
    assert.equal(init.method,"GET");
    assert.equal(init.credentials,"same-origin");
    assert.equal(init.cache,"no-store");
    return json(fixture);
  },search);
  assert.deepEqual(valid,{status:"ok",data:fixture});
  assert.equal(calls,1);
  for(const invalid of [
    {...fixture,q:" \u3000作者\u00a0"},
    {...fixture,status:" review "},
    {...fixture,event:" event-1\u3000"},
  ]){
    let rejectedCalls=0;
    const result=await loadAdminVideos(async path=>{
      rejectedCalls++;
      assert.equal(path,normalized);
      return json(invalid);
    },search);
    assert.deepEqual(result,{status:"unavailable"});
    assert.equal(rejectedCalls,1);
  }
});

test("MIG-0729 T05: page 3 preserves CURRENT q/status/event query and link ordering", () => {
  const filters = { q: "a & b", status: "review", event: "event/1" };
  assert.equal(
    buildAdminVideoHref(filters, 3),
    "/admin/videos?q=a+%26+b&status=review&event=event%2F1&page=3",
  );
  assert.equal(buildAdminVideoHref({ q: "", status: "", event: "" }), "/admin/videos");
  assert.equal(buildAdminVideoHref({ ...filters, status: "public" }),
    "/admin/videos?q=a+%26+b&status=public&event=event%2F1");
  assert.equal(adminVideoTotalPages(fixture.paging), 3);
  assert.equal(adminVideoTotalPages({ page: 1, pageSize: 50, total: 0 }), 1);
  assert.deepEqual(adminVideoPageNumbers(3, 12), [1, 2, 3, 4, 5, "…", 12]);
  assert.deepEqual(adminVideoPageNumbers(8, 12), [1, "…", 6, 7, 8, 9, 10, "…", 12]);
  assert.deepEqual(adminVideoPageNumbers(12, 12), [1, "…", 10, 11, 12]);

});

test("MIG-0729 U01: Ops SPA GET form navigation updates q/event/status and drops old page", () => {
  const form = new FormData();
  form.set("q", "a & b");
  form.set("status", "review");
  form.set("event", "event/1");
  form.set("page", "9"); // stale page must not survive a new filter
  assert.equal(adminVideoFilterHref(form),
    "/admin/videos?q=a+%26+b&status=review&event=event%2F1");
  form.set("status", "invalid");
  assert.equal(adminVideoFilterHref(form),
    "/admin/videos?q=a+%26+b&event=event%2F1");
  form.set("q", "");
  form.set("event", "");
  assert.equal(adminVideoFilterHref(form), "/admin/videos");
});

test("MIG-0729 U01: CURRENT relative labels accept Unix epoch, future and interval boundaries", () => {
  assert.equal(adminVideoRelativeLabel(0, 120), "2分前");
  assert.equal(adminVideoRelativeLabel(40, 90), "今");
  assert.equal(adminVideoRelativeLabel(150, 90), "今");
  assert.equal(adminVideoRelativeLabel(0, 3600), "1時間前");
  assert.equal(adminVideoRelativeLabel(0, 86400), "1日前");
  assert.equal(adminVideoRelativeLabel(0, 2592000), "1か月前");
  assert.equal(adminVideoRelativeLabel(0, 31536000), "1年前");
  assert.equal(adminVideoRelativeLabel(Number.NaN, 100), "");
});

test("MIG-0729 U01: GET uses same-origin/no-store, exact page filters and abort signal", async () => {
  let request;
  const controller = new AbortController();
  const response = await loadAdminVideos(async (path, init) => {
    request = { path, init };
    return json(fixture);
  }, "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3", controller.signal);
  assert.deepEqual(response, { status: "ok", data: fixture });
  assert.equal(request.path, "/api/admin-read/videos?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3");
  assert.equal(request.init.method, "GET");
  assert.equal(request.init.credentials, "same-origin");
  assert.equal(request.init.cache, "no-store");
  assert.notEqual(request.init.signal, controller.signal);
  assert.equal(request.init.signal.aborted, false);
});

test("MIG-0729 U01: private list must match exact request scope and bounded paging", async () => {
  const search = "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
  const read = body => loadAdminVideos(async () => json(body), search);
  assert.deepEqual(await read(fixture), { status: "ok", data: fixture });
  for (const mismatch of [
    { q: "other" }, { status: "public" }, { event: "event-2" },
    { paging: { ...fixture.paging, page: 2 } },
    { paging: { ...fixture.paging, pageSize: 100 } },
    { paging: { ...fixture.paging, total: -1 } },
    { paging: { ...fixture.paging, total: 1.5 } },
    { paging: { ...fixture.paging, total: 0 } },
    { videos: [fixture.videos[0], fixture.videos[0]] },
    { videos: Array.from({ length: 51 }, (_, i) => ({
      ...fixture.videos[0], id: `video-${i}`,
    })) },
  ]) {
    const response = await read({ ...fixture, ...mismatch });
    assert.deepEqual(response, { status: "unavailable" },
      `unexpected scoped/bounded DTO: ${JSON.stringify(mismatch).slice(0, 140)}`);
  }
  // An actual backend read failure returns a same-key degraded empty list.
  const degraded = {
    ...fixture, paging: { page: 3, pageSize: 50, total: 0 },
    videos: [], events: [], degraded: true,
  };
  assert.deepEqual(await read(degraded), { status: "ok", data: degraded });
});

test("MIG-0729 U01: remaining-page bound and safe review counts apply to both event-option receipts", async () => {
  const search = "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
  const read = body => loadAdminVideos(async () => json(body), search);
  const rows = n => Array.from({ length: n }, (_, i) => ({
    ...fixture.videos[0], id: "video-" + i,
  }));
  for (const [total, count, expected] of [
    [99, 0, "ok"], [99, 1, "unavailable"],
    [100, 0, "ok"], [100, 1, "unavailable"],
    [101, 1, "ok"], [101, 2, "unavailable"],
    [121, 21, "ok"], [121, 22, "unavailable"],
    [150, 50, "ok"], [151, 50, "ok"],
    [Number.MAX_SAFE_INTEGER, 50, "ok"],
  ]) {
    const result = await read({ ...fixture, paging: { ...fixture.paging, total }, videos: rows(count) });
    assert.equal(result.status, expected, `total=${total}, count=${count}`);
  }
  for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const videos = [{ ...fixture.videos[0], review: {
      ...fixture.videos[0].review, required_unanswered_count: count,
    } }];
    assert.deepEqual(await read({ ...fixture, videos }), { status: "unavailable" });
  }
  for (const count of [0, Number.MAX_SAFE_INTEGER]) {
    const videos = [{ ...fixture.videos[0], review: {
      ...fixture.videos[0].review, required_unanswered_count: count,
    } }];
    assert.equal((await read({ ...fixture, videos })).status, "ok");
  }
  // Malformed first receipt must stop before the extra event-option GET.
  const first = {
    ...fixture, events: Array.from({ length: 100 }, (_, i) => ({ id: "e-" + i, title: "Event " + i })),
    eventOptionsPaging: { offset: 0, hasMore: true },
  };
  let calls = 0;
  assert.deepEqual(await loadAdminVideos(async () => {
    calls++;
    return json({ ...first, videos: rows(22) });
  }, search), { status: "unavailable" });
  assert.equal(calls, 1);
  calls = 0;
  const second = {
    ...fixture, events: [{ id: "e-100", title: "Event 100" }],
    eventOptionsPaging: { offset: 100, hasMore: false },
    videos: rows(22),
  };
  assert.deepEqual(await loadAdminVideos(async () => json(++calls === 1 ? first : second), search),
    { status: "unavailable" });
  assert.equal(calls, 2);
});

test("MIG-0729 U01: each video must belong to the echoed visibility filter", async () => {
  const statuses = ["pending", "public", "private", "voided", "legacy", "", "PUBLIC"];
  for (const [filter, expected] of [
    ["review", "pending"], ["pending", "pending"], ["public", "public"],
    ["private", "private"], ["closed", "voided"], ["voided", "voided"],
    ["", null], ["all", null], ["constructor", null],
  ]) {
    const search = "?status=" + encodeURIComponent(filter);
    for (const status of statuses) {
      let calls = 0;
      const body = { ...fixture, q: "", status: expected === null ? "" : filter, event: "",
        paging: { page: 1, pageSize: 50, total: 1 },
        videos: [{ ...fixture.videos[0], status, review: undefined }],
        reviewSummaries: "not_requested" };
      const result = await loadAdminVideos(async () => { calls++; return json(body); }, search);
      assert.equal(result.status, expected === null || status === expected ? "ok" : "unavailable",
        filter + ":" + status);
      assert.equal(calls, 1);
    }
  }
  // Reject the whole mixed list rather than dropping the row and leaving
  // misleading totals or enabling the extra event-options fetch.
  const search = "?status=review";
  const first = { ...fixture, q: "", event: "",
    paging: { page: 1, pageSize: 50, total: 2 },
    videos: [{ ...fixture.videos[0], id: "video-2" }, fixture.videos[0]],
    events: Array.from({ length: 100 }, (_, i) => ({ id: "event-" + i, title: "Event " + i })),
    eventOptionsPaging: { offset: 0, hasMore: true } };
  const mixed = [fixture.videos[0], { ...fixture.videos[0], id: "wrong", status: "private" }];
  let calls = 0;
  assert.deepEqual(await loadAdminVideos(async () => { calls++; return json({ ...first, videos: mixed }); }, search),
    { status: "unavailable" });
  assert.equal(calls, 1);
  calls = 0;
  const second = { ...first, events: [{ id: "event-100", title: "Event 100" }],
    eventOptionsPaging: { offset: 100, hasMore: false } };
  assert.deepEqual(await loadAdminVideos(async () => json(++calls === 1
    ? first : { ...second, videos: mixed }), search), { status: "unavailable" });
  assert.equal(calls, 2);
  calls = 0;
  const valid = await loadAdminVideos(async () => json(++calls === 1 ? first : second), search);
  assert.equal(valid.status, "ok");
  assert.equal(valid.data.events.length, 101);
  assert.equal(calls, 2);
});

test("MIG-0729 U01: current healthy page receipt must contain all requested rows", async () => {
  const search = "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
  const rows = n => Array.from({ length: n }, (_, i) => ({
    ...fixture.videos[0], id: "page-row-" + i, created_at: fixture.videos[0].created_at - i,
  }));
  for (const [total, length] of [[99,0], [100,0], [101,1], [121,21], [150,50], [151,50],
    [Number.MAX_SAFE_INTEGER,50]]) {
    for (const count of [...new Set([0, Math.max(0,length-1),length,length+1])]) {
      for (const modern of [false,true]) {
        for (const degraded of [false,true]) {
          let calls = 0;
          const body = { ...fixture, paging: { ...fixture.paging,total }, videos: rows(count), degraded,
            ...(modern ? { eventOptionsPaging: { offset: 0, hasMore: false } } : {}) };
          const result = await loadAdminVideos(async () => { calls++; return json(body); }, search);
          assert.equal(result.status,
            count <= length && (!modern || degraded || count === length) ? "ok" : "unavailable",
            JSON.stringify({total,length,count,modern,degraded}));
          assert.equal(calls,1);
        }
      }
    }
  }
  const first = { ...fixture, paging: { ...fixture.paging,total: 102 }, videos: rows(2),
    events: Array.from({length:100},(_,i)=>({id:"event-"+i,title:"Event "+i})),
    eventOptionsPaging: {offset:0,hasMore:true} };
  const second = { ...first, events:[{id:"event-100",title:"Event 100"}],
    eventOptionsPaging:{offset:100,hasMore:false} };
  let calls = 0;
  assert.deepEqual(await loadAdminVideos(async () => {
    calls++; return json({...first,videos:rows(1)});
  },search),{status:"unavailable"});
  assert.equal(calls,1,"no continuation after incomplete first receipt");
  calls = 0;
  assert.deepEqual(await loadAdminVideos(async () => json(++calls===1 ? first : {...second,videos:rows(1)}),search),
    {status:"unavailable"});
  assert.equal(calls,2);
  calls = 0;
  const complete = await loadAdminVideos(async () => json(++calls===1 ? first : second),search);
  assert.equal(complete.status,"ok");
  assert.equal(complete.data.events.length,101);
  assert.equal(calls,2);
});

test("MIG-0729 U01: invalid private response fails closed, including malformed paging", async () => {
  assert.deepEqual(await loadAdminVideos(async () => json({ ...fixture, videos: "not-an-array" }), ""),
    { status: "unavailable" });
  assert.deepEqual(await loadAdminVideos(async () => json({
    ...fixture, paging: { page: "3", pageSize: 50, total: 121 },
  }), ""), { status: "unavailable" });
  assert.deepEqual(await loadAdminVideos(async () => new Response("invalid", { status: 200 }), ""),
    { status: "unavailable" });
});

test("MIG-0729 U01: revocation/absence and offline never return old video data", async () => {
  assert.deepEqual(await loadAdminVideos(async () => json({ redirect: "/dashboard" }, 403), ""),
    { status: "forbidden", redirect: "/dashboard" });
  assert.deepEqual(await loadAdminVideos(async () => json({}, 401), ""), { status: "anonymous" });
  assert.deepEqual(await loadAdminVideos(async () => json({}, 404), ""), { status: "notFound" });
  assert.deepEqual(await loadAdminVideos(async () => { throw new Error("offline"); }, ""),
    { status: "unavailable" });
  const controller = new AbortController();
  assert.deepEqual(await loadAdminVideos(async () => {
    controller.abort();
    return json(fixture);
  }, "", controller.signal), { status: "unavailable" });
});


test("MIG-0729 U01: both private list receipts require direct complete Hono JSON before decoding", async () => {
  const search = "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
  const first = {
    ...fixture, events: Array.from({ length: 100 }, (_, i) => ({ id: "event-" + i, title: "Event " + i })),
    eventOptionsPaging: { offset: 0, hasMore: true },
  };
  const second = {
    ...fixture, events: [{ id: "event-100", title: "Event 100" }],
    eventOptionsPaging: { offset: 100, hasMore: false },
  };
  const invalidReceipts = [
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
    ...[300, 301, 302, 303, 304, 307, 308, 399].map(status => ({ status, type: "basic", redirected: false })),
    { status: 0, type: "opaqueredirect", redirected: false },
    { status: 0, type: "opaque", redirected: false },
    { status: 0, type: "error", redirected: false },
    ...[200, 401, 403, 404, 501].map(status => ({ status, type: "basic", redirected: true })),
    ...["bytes 0-99/200", "bytes 0-99/*", ""].map(range => ({
      status: 200, type: "basic", redirected: false,
      headers: new Headers({ "Content-Range": range, "Content-Type": "application/json" }),
    })),
    ...[null, "", "text/html", "text/plain", "application/problem+json",
      "application/jsonp", "application/json, text/html", "application/json; charset=iso-8859-1",
      "application/json; charset=utf-8, text/html", "application/json; charset=utf-8; charset=utf-8"].map(mime => ({
      status: 200, type: "basic", redirected: false,
      headers: new Headers(mime === null ? {} : { "Content-Type": mime }),
    })),
  ];
  for (const badPage of [1, 2]) {
    for (const receipt of invalidReceipts) {
      let calls = 0, decoded = 0;
      const signal = new AbortController().signal;
      const result = await loadAdminVideos(async (path, init) => {
        calls++;
        assert.equal(init.redirect, "manual");
        assert.equal(init.method, "GET");
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.cache, "no-store");
        assert.notEqual(init.signal, signal);
        assert.equal(init.signal.aborted, false);
        assert.equal(path, "/api/admin-read/videos" + search + (calls === 2 ? "&offset=100" : ""));
        if (calls !== badPage) return json(first);
        return { ok: receipt.status >= 200 && receipt.status < 300, ...receipt,
          json: async () => { decoded++; return calls === 1 ? first : second; } };
      }, search, signal);
      assert.deepEqual(result, { status: "unavailable" });
      assert.equal(calls, badPage);
      assert.equal(decoded, 0);
    }
  }
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  assert.deepEqual(await loadAdminVideos(async () => {
    calls++; return json(first);
  }, search, controller.signal), { status: "unavailable" });
  assert.equal(calls, 0);

  for (const mime of ["application/json", "application/json; charset=UTF-8", 'Application/JSON ; Charset="utf-8"']) {
    calls = 0;
    const valid = await loadAdminVideos(async (_path, init) => {
      assert.equal(init.redirect, "manual");
      return new Response(JSON.stringify(++calls === 1 ? first : second), {
        status: 200, headers: { "Content-Type": mime },
      });
    }, search);
    assert.equal(valid.status, "ok");
    assert.equal(valid.data.events.length, 101);
    assert.equal(calls, 2);
  }
  for (const [status, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"], [501, "unsupported"], [503, "unavailable"]]) {
    assert.deepEqual(await loadAdminVideos(async () => new Response("", { status, headers: { "Content-Type": "text/html" } }), search), { status: expected });
  }
});

test("FIX-507: 200 event options use at most two bounded requests (0/99/100/101/200/201)", async () => {
  for (const count of [0, 99, 100, 101, 200, 201]) {
    const events = Array.from({ length: count }, (_, i) => ({
      id: `event-${String(i).padStart(3, "0")}`, title: `Event ${i}`,
    }));
    const paths = [];
    const read = await loadAdminVideos(async (path) => {
      paths.push(path);
      const offset = new URL(path, "https://localhost").searchParams.get("offset");
      return json({ ...fixture, events: offset === "100" ? events.slice(100, 200) : events.slice(0, 100) });
    }, "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3");
    assert.equal(read.status, "ok", `count=${count}`);
    assert.deepEqual(read.data.events, events.slice(0, 200), `count=${count}`);
    assert.equal(paths.length, count >= 100 ? 2 : 1, `count=${count}`);
    assert.equal(paths[0], "/api/admin-read/videos?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3");
    if (paths.length === 2) assert.equal(paths[1], `${paths[0]}&offset=100`);
  }
});

test("FIX-507: default-filter URL uses ?offset=100, not an invalid appended &", async () => {
  const events = Array.from({ length: 100 }, (_, i) => ({ id: `e-${i}`, title: `Event ${i}` }));
  const base = { ...fixture, q: "", status: "", event: "",
    paging: { ...fixture.paging, page: 1 }, reviewSummaries: "not_requested" };
  const paths = [];
  const response = await loadAdminVideos(async (path) => {
    paths.push(path);
    return json({ ...base, events: path.includes("offset=100") ? [] : events });
  }, "");
  assert.equal(response.status, "ok");
  assert.equal(response.data.events.length, 100);
  assert.deepEqual(paths, ["/api/admin-read/videos?page=1", "/api/admin-read/videos?page=1&offset=100"]);
});

test("FIX-507: repeated first page or mismatched second private page fails closed", async () => {
  const events = Array.from({ length: 100 }, (_, i) => ({ id: `e-${i}`, title: `Event ${i}` }));
  const first = { ...fixture, events };
  const repeat = async () => {
    let calls = 0;
    const outcome = await loadAdminVideos(async () => {
      calls += 1;
      return json(first); // pre-FIX API ignored offset=100
    }, "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3");
    assert.equal(calls, 2);
    assert.deepEqual(outcome, { status: "unavailable" });
  };
  await repeat();

  for (const mismatch of [
    { q: "other" }, { event: "other" }, { paging: { ...fixture.paging, total: 222 } },
    { videos: [] }, { degraded: true }, { events },
  ]) {
    let calls = 0;
    const response = await loadAdminVideos(async () => {
      calls += 1;
      return json(calls === 1 ? first : { ...fixture, events: [{ id: "new", title: "New" }], ...mismatch });
    }, "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3");
    assert.deepEqual(response, { status: "unavailable" });
    assert.equal(calls, 2);
  }

  let calls = 0;
  const revoked = await loadAdminVideos(async () => {
    calls += 1;
    return calls === 1 ? json(first) : json({ redirect: "/dashboard" }, 403);
  }, "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3");
  assert.deepEqual(revoked, { status: "forbidden", redirect: "/dashboard" });
});

test("FIX-507: oversized event DTO fails closed before a second call", async () => {
  const events = Array.from({ length: 101 }, (_, i) => ({ id: `event-${i}`, title: `Event ${i}` }));
  let calls = 0;
  const response = await loadAdminVideos(async () => {
    calls += 1;
    return json({ ...fixture, events });
  }, "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3");
  assert.deepEqual(response, { status: "unavailable" });
  assert.equal(calls, 1);
});


test("FIX-507: current event-option paging metadata avoids a redundant exact-100 GET", async () => {
  const search = "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
  for (const count of [0, 99, 100, 101, 200, 201]) {
    const events = Array.from({ length: count }, (_, i) => ({
      id: "event-" + i, title: "Event " + i,
    }));
    const requests = [];
    const controller = new AbortController();
    const result = await loadAdminVideos(async (path, init) => {
      requests.push(path);
      assert.notEqual(init.signal, controller.signal);
      assert.equal(init.signal.aborted, false);
      const second = new URL(path, "https://flamenode.invalid").searchParams.get("offset") === "100";
      return json({
        ...fixture,
        events: second ? events.slice(100, 200) : events.slice(0, 100),
        eventOptionsPaging: { offset: second ? 100 : 0, hasMore: !second && count > 100 },
      });
    }, search, controller.signal);
    assert.equal(result.status, "ok", "count=" + count);
    assert.deepEqual(result.data.events, events.slice(0, 200));
    assert.deepEqual(result.data.videos, fixture.videos);
    assert.deepEqual(result.data.paging, fixture.paging);
    assert.equal(requests.length, count > 100 ? 2 : 1, "count=" + count);
    assert.equal(requests[0], "/api/admin-read/videos" + search);
    if (count > 100) assert.equal(requests[1], requests[0] + "&offset=100");
  }
});

test("FIX-507: invalid first-page metadata or duplicate options fail closed without a second GET", async () => {
  const search = "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
  const full = Array.from({ length: 100 }, (_, i) => ({ id: "event-" + i, title: "Event " + i }));
  for (const patch of [
    { eventOptionsPaging: { offset: 100, hasMore: false } },
    { eventOptionsPaging: { offset: 0, hasMore: true } }, // fewer than 100 options
    { eventOptionsPaging: { offset: 0, hasMore: true }, events: full, degraded: true },
    { eventOptionsPaging: { offset: 0, hasMore: false }, events: [fixture.events[0], fixture.events[0]] },
    { events: [fixture.events[0], fixture.events[0]] }, // old receipt shape
  ]) {
    let calls = 0;
    const result = await loadAdminVideos(async () => {
      calls++;
      return json({ ...fixture, ...patch });
    }, search);
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal(calls, 1);
  }
});

test("FIX-507: reject a missing or wrong echoed second event-option page", async () => {
  const search = "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
  const first = {
    ...fixture,
    events: Array.from({ length: 100 }, (_, i) => ({ id: "e-" + i, title: "Event " + i })),
    eventOptionsPaging: { offset: 0, hasMore: true },
  };
  const second = { ...fixture, events: [{ id: "e-100", title: "Event 100" }] };
  for (const eventOptionsPaging of [
    undefined, { offset: 0, hasMore: false }, { offset: 100, hasMore: true },
  ]) {
    let calls = 0;
    const result = await loadAdminVideos(async () =>
      json(++calls === 1 ? first : { ...second, eventOptionsPaging }), search);
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal(calls, 2);
  }
  // The first receipt promised at least one more option: an empty second
  // receipt cannot establish the promised complete selector.
  let emptyCalls = 0;
  assert.deepEqual(await loadAdminVideos(async () => json(++emptyCalls === 1
    ? first
    : { ...second, events: [], eventOptionsPaging: { offset: 100, hasMore: false } }),
  search), { status: "unavailable" });
  assert.equal(emptyCalls, 2);
  // A legacy first-page receipt may still be followed by a valid offset echo.
  let calls = 0;
  const result = await loadAdminVideos(async () => json(++calls === 1
    ? { ...first, eventOptionsPaging: undefined }
    : { ...second, eventOptionsPaging: { offset: 100, hasMore: false } }), search);
  assert.equal(result.status, "ok");
  assert.equal(result.data.events.length, 101);
  assert.equal(calls, 2);
});

test("MIG-0729 U01: degraded and out-of-range list receipts have distinct recovery from genuine empty results", () => {
  for (const total of [0, 1, 49, 50, 51, 100, 101, 200]) {
    const lastPage = Math.max(1, Math.ceil(total / 50));
    for (const page of [1, 2, 3, lastPage, lastPage + 1, Math.floor(Number.MAX_SAFE_INTEGER / 50) + 1]) {
      const paging = { total, page, pageSize: 50 };
      assert.deepEqual(adminVideoListRecovery({ degraded: true, paging }), { kind: "degraded" });
      assert.deepEqual(adminVideoListRecovery({ degraded: false, paging }),
        page > lastPage ? { kind: "outOfRange", lastPage } : null);
    }
    const recovery = adminVideoListRecovery({ degraded: false, paging: { total, page: lastPage + 1, pageSize: 50 } });
    assert.equal(buildAdminVideoHref({ q: "a & b", status: "review", event: "event/1" }, recovery.lastPage),
      "/admin/videos?q=a+%26+b&status=review&event=event%2F1&page=" + lastPage);
  }
});

test("MIG-0729 U01: healthy current list receipts require review metadata for their exact status scope", async () => {
  for (const filter of ["review", "pending", "public", "private", "closed", "voided", ""]) {
    const review = filter === "review" || filter === "pending";
    const status = review ? "pending" : filter === "closed" ? "voided" : filter || "legacy";
    const search = filter ? "?status=" + filter : "";
    for (const modern of [false, true]) {
      for (const degraded of [false, true]) {
        for (const summaries of ["included", "not_requested"]) {
          for (const rowHasSummary of [false, true]) {
            const body = { ...fixture, q: "", status: filter, event: "",
              paging: { page: 1, pageSize: 50, total: 1 },
              videos: [{ ...fixture.videos[0], status, review: rowHasSummary ? fixture.videos[0].review : undefined }],
              events: [], degraded, reviewSummaries: summaries,
              ...(modern ? { eventOptionsPaging: { offset: 0, hasMore: false } } : {}),
            };
            const expected = !modern || degraded ||
              (summaries === (review ? "included" : "not_requested") && rowHasSummary === review);
            let calls = 0;
            const result = await loadAdminVideos(async () => { calls++; return json(body); }, search);
            assert.equal(result.status, expected ? "ok" : "unavailable",
              JSON.stringify({ filter, modern, degraded, summaries, rowHasSummary }));
            assert.equal(calls, 1);
          }
        }
      }
    }
  }
  // Empty modern review lists still carry their status-scope summary flag.
  for (const status of ["review", "public"]) {
    const body = { ...fixture, q: "", status, event: "", videos: [],
      paging: { page: 1, pageSize: 50, total: 0 }, events: [],
      eventOptionsPaging: { offset: 0, hasMore: false } };
    for (const reviewSummaries of ["included", "not_requested"]) {
      let calls = 0;
      const result = await loadAdminVideos(async () => {
        calls++; return json({ ...body, reviewSummaries });
      }, "?status=" + status);
      assert.equal(result.status, reviewSummaries === (status === "review" ? "included" : "not_requested") ? "ok" : "unavailable");
      assert.equal(calls, 1);
    }
  }
  const search = "?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
  const first = { ...fixture, events: Array.from({ length: 100 }, (_, i) => ({ id: "e-" + i, title: "Event " + i })),
    eventOptionsPaging: { offset: 0, hasMore: true } };
  const second = { ...fixture, events: [{ id: "e-100", title: "Event 100" }],
    eventOptionsPaging: { offset: 100, hasMore: false } };
  const missing = { videos: [{ ...fixture.videos[0], review: undefined }] };
  for (const patch of [missing, { reviewSummaries: "not_requested" }]) {
    for (const invalidPage of [0, 1]) {
      let calls = 0;
      const result = await loadAdminVideos(async () => {
        const index = calls++;
        const body = index === 0 ? first : second;
        return json(index === invalidPage ? { ...body, ...patch } : body);
      }, search);
      assert.deepEqual(result, { status: "unavailable" });
      assert.equal(calls, invalidPage + 1, "never request another page after an incoherent receipt");
    }
  }
  let calls = 0;
  const complete = await loadAdminVideos(async () => json(++calls === 1 ? first : second), search);
  assert.equal(complete.status, "ok");
  assert.equal(complete.data.events.length, 101);
  assert.equal(calls, 2);
});


test("MIG-0729 U01: current healthy video receipts preserve CURRENT descending queue order", async () => {
  const row = (id, created_at) => ({ ...fixture.videos[0], id, created_at });
  const search = "?status=review";
  const current = videos => ({
    ...fixture, q: "", event: "", paging: { page: 1, pageSize: 50, total: videos.length },
    videos, events: [], eventOptionsPaging: { offset: 0, hasMore: false },
  });
  const ordered = [row("a", 3), row("\u{10000}", 2), row("\uE000", 2),
    row("aa", 1), row("a-prefix", 1), row("a", 0)];
  // Unique IDs are a separate existing receipt invariant.
  ordered[0] = row("newest", 3);
  const valid = await loadAdminVideos(async () => json(current(ordered)), search);
  assert.equal(valid.status, "ok");
  assert.deepEqual(valid.data.videos.map(v => v.id), ordered.map(v => v.id));

  for (const rows of [
    [row("z", 1), row("a", 2)],
    [row("a", 1), row("aa", 1)],
    [row("\uE000", 2), row("\u{10000}", 2)],
    [row("a-prefix", 1), row("aa", 1)],
  ]) {
    let calls = 0;
    const first = { ...current(rows),
      events: Array.from({ length: 100 }, (_, i) => ({ id: "event-" + i, title: "Event " + i })),
      eventOptionsPaging: { offset: 0, hasMore: true } };
    assert.deepEqual(await loadAdminVideos(async () => { calls++; return json(first); }, search),
      { status: "unavailable" });
    assert.equal(calls, 1, "invalid ordering must not start the second options read");
    const second = { ...first, videos: [...rows].reverse() };
    const later = { ...first, events: [{ id: "event-100", title: "Event 100" }],
      eventOptionsPaging: { offset: 100, hasMore: false } };
    calls = 0;
    assert.deepEqual(await loadAdminVideos(async () => json(++calls === 1 ? second : later), search),
      { status: "unavailable" });
    assert.equal(calls, 2, "both option receipts must agree and preserve ordering");
    const legacy = { ...current(rows), eventOptionsPaging: undefined };
    assert.equal((await loadAdminVideos(async () => json(legacy), search)).status, "ok");
    assert.equal((await loadAdminVideos(async () => json({ ...current(rows), degraded: true }), search)).status, "ok");
  }
});


test("MIG-0729 U01: each list receipt has one deadline and never publishes a partial event inventory", async t => {
  const {getEventListeners}=await import("node:events");
  t.mock.timers.enable({apis:["setTimeout"]});
  try {
    const search="?q=%E4%BD%9C%E8%80%85&status=review&event=event-1&page=3";
    const first={...fixture,events:Array.from({length:100},(_,i)=>({id:"event-"+i,title:"Event "+i})),
      eventOptionsPaging:{offset:0,hasMore:true}};
    const second={...fixture,events:[{id:"event-100",title:"Event 100"}],eventOptionsPaging:{offset:100,hasMore:false}};
    for(const page of [1,2])for(const mode of ["headers","body","forbidden","timely","caller-abort"]){
      const caller=new AbortController();
      let calls=0,reads=0,cancels=0,requestSignal,releaseHeaders,releaseBody,enterFetch,enterBody;
      const blockedHeaders=new Promise(r=>releaseHeaders=r),blockedBody=new Promise(r=>releaseBody=r);
      const fetchEntered=new Promise(r=>enterFetch=r),bodyEntered=new Promise(r=>enterBody=r);
      const payload=page===1?fixture:second,code=mode==="forbidden"?403:200;
      const receipt={status:code,ok:code===200,type:"basic",
        headers:new Headers({"content-type":"application/json"}),
        json(){reads++;enterBody();return blockedBody},
        body:{cancel(){cancels++;return Promise.resolve()}}};
      const pending=loadAdminVideos(async(_path,init)=>{
        calls++;
        if(page===2&&calls===1)return json(first);
        requestSignal=init.signal;enterFetch();return blockedHeaders;
      },search,caller.signal);
      await fetchEntered;
      t.mock.timers.tick(mode==="forbidden"?4900:3000);
      if(mode!=="headers"){releaseHeaders(receipt);await bodyEntered;}
      if(mode==="timely"){
        t.mock.timers.tick(1999);releaseBody(payload);
        const got=await pending;assert.equal(got.status,"ok");
        assert.equal(got.data.events.length,page===1?1:101);
        t.mock.timers.tick(5000);assert.equal(requestSignal.aborted,false);
      }else{
        if(mode==="caller-abort")caller.abort();else t.mock.timers.tick(mode==="forbidden"?100:2000);
        const expected=mode==="forbidden"?{status:"forbidden"}:{status:"unavailable"};
        assert.deepEqual(await pending,expected);
        assert.equal(requestSignal.aborted,true);
        if(mode==="headers")releaseHeaders(receipt);else releaseBody(payload);
        await new Promise(r=>setImmediate(r));
        assert.deepEqual(await pending,expected);
      }
      assert.equal(caller.signal.aborted,mode==="caller-abort");
      assert.equal(getEventListeners(caller.signal,"abort").length,0);
      assert.equal(calls,page);assert.equal(reads,mode==="headers"?0:1);
      assert.equal(cancels,mode==="headers"?1:0);
    }
  }finally{t.mock.timers.reset();}
});
