import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import { createManageVideosApi, normalizeVideoFilter, validManageVideosReceipt } from "../.test-dist/apps/ops/src/api/manageVideos.js";
import { EventVideosContent } from "../.test-dist/apps/ops/src/routes/manage/EventVideos.js";
const h = (type, props, ...children) => React.createElement(type, props, ...children);
const response = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const row = id => ({
  id, title: id, source_type: "youtube", youtube_video_id: null,
  display_name: "author", visibility_status: "pending", created_at: 1730000000,
  stage_permission_summary: "—", required_unanswered_count: 0,
});
// Positive pagination fixtures follow the actual SQL descending order.
const orderedRow = (i, id = `v${i}`) => ({ ...row(id), created_at: 1730000000 - i });
const filterLabels = {"":"すべて",review:"審査待ち",pending:"審査待ち",public:"公開",private:"非公開",closed:"無効",voided:"無効化"};
const page = (offset, rows, options = {}) => ({
  isAdmin: false, event: { id: "event/1", title: "イベント", accent_color: null },
  pendingCount: 150, canApproveVideoStatus: true, statusFilter: "review",
  filterLabel: filterLabels[options.statusFilter ?? "review"], isReviewFilter: true,
  offset, pageSize: 100, listRevision: "rev-1", rows, ...options,
});
const create = fn => createManageVideosApi(fn);
test("MIG-0724 U02 T01: 150 rows require exactly two sequential GETs and no more than 200", async () => {
  const requests = [];
  const api = create(async (path, init) => {
    requests.push({ path, init });
    return response(200, requests.length === 1
      ? page(0, Array.from({ length: 100 }, (_, i) => orderedRow(i)))
      : page(100, Array.from({ length: 50 }, (_, i) => orderedRow(i + 100))));
  });
  const result = await api.getList("event/1", "review");
  assert.equal(result.status, "ok");
  assert.equal(result.data.rows.length, 150);
  assert.deepEqual(requests.map(x => x.path), [
    "/api/manage/events/event%2F1/videos?status=review&offset=0",
    "/api/manage/events/event%2F1/videos?status=review&offset=100",
  ]);
  for (const req of requests) {
    assert.equal(req.init.method, "GET");
    assert.equal(req.init.credentials, "same-origin");
    assert.equal(req.init.cache, "no-store");
  }
});
test("MIG-0724 U02: 200 exactly stops after two, 0 needs one", async () => {
  let n = 0;
  const exact = await create(async () => response(200,
    page(n++ * 100, Array.from({ length: 100 }, (_, i) => orderedRow(n * 100 + i)), { pendingCount: 200 }))).getList("event/1", "review");
  assert.equal(n, 2);
  assert.equal(exact.status, "ok");
  assert.equal(exact.data.rows.length, 200);
  let emptyCalls = 0;
  const empty = await create(async () => { emptyCalls++; return response(200, page(0, [], { pendingCount: 0 })); }).getList("event/1", "review");
  assert.equal(emptyCalls, 1);
  assert.equal(empty.status, "ok");
});
test("MIG-0724 U02: fail-closed on page 2 unavailable, metadata drift, duplicate IDs, invalid row and wrong event", async () => {
  const first = page(0, Array.from({ length: 100 }, (_, i) => orderedRow(i)), { pendingCount: 101 });
  const secondPage = (offset, rows, overrides = {}) => page(offset, rows, { pendingCount: 101, ...overrides });
  for (const second of [
    { status: 503, data: { error: "Unavailable" } },
    { status: 200, data: secondPage(100, [orderedRow(100)], { pendingCount: 148 }) },
    { status: 200, data: secondPage(100, [orderedRow(99)]) },
    { status: 200, data: secondPage(100, [orderedRow(100)], { canApproveVideoStatus: "yes" }) },
    { status: 200, data: secondPage(100, [orderedRow(100)], { event: { id: "other", title: "secret", accent_color: null } }) },
    { status: 200, data: secondPage(0, [orderedRow(100)]) },
  ]) {
    let step = 0;
    const api = create(async () => step++ === 0 ? response(200, first) : response(second.status, second.data));
    const result = await api.getList("event/1", "review");
    assert.equal(result.status, "unavailable", JSON.stringify(second).slice(0, 120));
  }
});
test("MIG-0724 U02: 401/403/404 and aborted reads never render partial queue", async () => {
  for (const [status, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"], [501, "unsupported"]]) {
    const api = create(async () => response(status, status === 403 ? { redirect: "/dashboard" } : {}));
    assert.equal((await api.getList("event/1", "review")).status, expected);
  }
  const controller = new AbortController();
  let calls = 0;
  const api = create(async () => {
    calls++;
    controller.abort();
    return response(200, page(0, []));
  });
  assert.equal((await api.getList("event/1", "review", controller.signal)).status, "unavailable");
  assert.equal(calls, 1);
});
test("MIG-0724 U02: statuses preserve CURRENT default/invalid/all contract", () => {
  assert.equal(normalizeVideoFilter(null), "review");
  assert.equal(normalizeVideoFilter("unexpected"), "review");
  assert.equal(normalizeVideoFilter(""), "");
  assert.equal(normalizeVideoFilter("all"), "");
  assert.equal(normalizeVideoFilter("pending"), "pending");
  assert.equal(normalizeVideoFilter("closed"), "closed");
});
test("MIG-0724 U02 T05: deny approve UI when staff lacks video.status; no previous event/filter data", () => {
  const render = (result, statusFilter = "review", eventId = "event/1") =>
    new JSDOM(renderToStaticMarkup(h(MemoryRouter, null,
      h(EventVideosContent, { eventId, statusFilter, result, refresh() {} })))).window.document;
  const denied = render({ status: "ok", data: page(0, [row("v1")], { canApproveVideoStatus: false, pendingCount: 1 }) });
  assert.equal(denied.querySelectorAll('a[href*="/videos/v1"]').length, 0);
  assert.equal(denied.querySelectorAll("button").length, 0);
  assert.ok(denied.querySelector('a[href="/dashboard/edit/v1?privileged=event"]'), "non-Ops dashboard edit link must remain a document link");
  assert.match(denied.body.textContent, /作品・審査/);
  const staleEvent = render({ status: "ok", data: page(0, [row("secret")]) }, "review", "event/2");
  assert.doesNotMatch(staleEvent.body.textContent, /secret/);
  const staleFilter = render({ status: "ok", data: page(0, [row("secret")]) }, "");
  assert.doesNotMatch(staleFilter.body.textContent, /secret/);
  const empty = render({ status: "ok", data: page(0, [], { pendingCount: 0 }) });
  assert.match(empty.body.textContent, /審査待ちはありません/);
  assert.equal(empty.querySelector('nav[aria-label="公開状態フィルタ"] [aria-current="page"]')?.textContent, "審査待ち");
  const forbidden = render({ status: "forbidden" });
  assert.doesNotMatch(forbidden.body.textContent, /作品・審査/);
});

test("MIG-0724 U02: each selected status receipt and its review flag must match the requested filter", async () => {
  const statuses = ["pending", "public", "private", "voided", "legacy_unknown"];
  for (const [filter, expected] of [
    ["", ""], ["review", "pending"], ["pending", "pending"], ["public", "public"],
    ["private", "private"], ["closed", "voided"], ["voided", "voided"],
  ]) {
    const header = { statusFilter: filter, isReviewFilter: expected === "pending" };
    for (const status of statuses) {
      for (const offset of [0, 100]) {
        let calls = 0;
        const api = create(async () => {
          const currentOffset = calls++ * 100;
          return response(200, page(currentOffset,
            offset === 100 && currentOffset === 0
              ? Array.from({ length: 100 }, (_, i) => ({ ...orderedRow(i), visibility_status: expected || "public" }))
              : [{ ...orderedRow(200, "last"), visibility_status: status }],
            { ...header, pendingCount: filter === "" ? (status === "pending" ? 1 : 0) : offset === 100 ? 101 : 1 }));
        });
        const result = await api.getList("event/1", filter);
        const permitted = !expected || expected === status;
        assert.equal(result.status, permitted ? "ok" : "unavailable", filter + "/" + status + "/" + offset);
        assert.equal(calls, offset === 100 ? 2 : 1);
        if (permitted) assert.equal(result.data.rows.at(-1).visibility_status, status);
      }
    }
    for (const count of [0, 1, 100]) {
      let calls = 0;
      const api = create(async () => {
        calls++;
        return response(200, page(0, Array.from({ length: count }, (_, i) => ({
          ...orderedRow(i, "b" + i), visibility_status: expected || "public",
        })), { ...header, isReviewFilter: !header.isReviewFilter }));
      });
      assert.equal((await api.getList("event/1", filter)).status, "unavailable");
      assert.equal(calls, 1, "wrong review flag cannot trigger another page");
    }
  }
});

test("MIG-0724 U02: invalid event and video segments fail closed before requests or link rendering", async () => {
  const badIds = ["", ".", "..", "\uD800", "\uDC00", "a\uD800z", "\uDC00x"];
  const validIds = ["a/b", "a\\b", "%2e%2e", "a?b#c", " a ", "日本語", "😀", "a..b"];
  const requests = [];
  const api = create(async (path, init) => {
    requests.push({ path, init });
    return response(404, {});
  });
  const render = (eventId, result) => new JSDOM(renderToStaticMarkup(h(MemoryRouter, null,
    h(EventVideosContent, { eventId, statusFilter: "review", result, refresh() {} })))).window.document;
  for (const id of badIds) {
    assert.deepEqual(await api.getList(id, "review"), { status: "unavailable" });
    assert.equal(requests.length, 0);
    const invalidEvent = render(id, { status: "unavailable" });
    assert.ok(invalidEvent.querySelector('[role="alert"]'));
    assert.match(invalidEvent.body.textContent, /イベントIDが不正/);
    assert.equal(invalidEvent.querySelectorAll("a,button").length, 0);
    for (const offset of [0, 100]) {
      let n = 0;
      const first = page(0, Array.from({ length: 100 }, (_, i) => orderedRow(i)));
      const result = await create(async () => {
        const current = n++ * 100;
        return response(200, current === 0 && offset === 100
          ? { ...first, pendingCount: 101 } : page(current, [orderedRow(100, id)], { pendingCount: offset === 100 ? 101 : 1 }));
      }).getList("event/1", "review");
      assert.deepEqual(result, { status: "unavailable" });
      assert.equal(n, offset === 100 ? 2 : 1);
    }
    const malformedRow = render("event/1", { status: "ok", data: page(0, [row(id)], { pendingCount: 1 }) });
    assert.ok(malformedRow.querySelector('[role="alert"]'));
    assert.equal(malformedRow.querySelectorAll("a").length, 0);
    assert.equal(malformedRow.querySelectorAll("button").length, 1);
    assert.equal(malformedRow.querySelector("button").textContent, "再取得");
    assert.doesNotMatch(malformedRow.body.textContent, /作品・審査/);
  }
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await api.getList("event/1", "review", controller.signal), { status: "unavailable" });
  assert.equal(requests.length, 0);
  for (const id of validIds) {
    assert.deepEqual(await api.getList(id, "review"), { status: "notFound" });
    const { path, init } = requests.at(-1);
    const pathname = "/api/manage/events/" + encodeURIComponent(id) + "/videos";
    assert.equal(path, pathname + "?status=review&offset=0");
    assert.equal(new URL(path, "https://flamenode.test").pathname, pathname);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    const result = await create(async () => response(200, page(0, [row(id)], { pendingCount: 1 }))).getList("event/1", "review");
    assert.equal(result.status, "ok");
    assert.equal(result.data.rows[0].id, id);
    const valid = render("event/1", result);
    assert.ok(valid.querySelector('a[href="/dashboard/edit/' + encodeURIComponent(id) + '?privileged=event"]'));
  }
  assert.equal(requests.length, validIds.length);
});

test("MIG-0724 U02: queue preserves SQL descending timestamps and binary ID ties across both pages", async () => {
  const invoke = async (first, second, expected, expectedCalls) => {
    let calls = 0;
    const api = create(async () => {
      const index = calls++;
      return response(200, page(index * 100, index === 0 ? first : second, {
        pendingCount: first.length + second.length,
      }));
    });
    const result = await api.getList("event/1", "review");
    assert.equal(result.status, expected);
    assert.equal(calls, expectedCalls);
    if (expected === "ok") assert.deepEqual(result.data.rows, [...first, ...second]);
    else assert.deepEqual(result, { status: "unavailable" });
  };
  // Include UTF-8 vs UTF-16 collation witnesses, prefix ties, and numeric-looking IDs.
  const ids = ["😀", "\uE000", "日本", "z", "v9", "v10", "aa", "a", "A", "0"];
  const tied = ids.map(row);
  await invoke(tied, [], "ok", 1);
  for (let i = 0; i < tied.length - 1; i++) {
    await invoke([tied[i + 1], tied[i]], [], "unavailable", 1);
  }
  // Timestamp order takes precedence over the ID order.
  await invoke([orderedRow(0, "a"), orderedRow(1, "z")], [], "ok", 1);
  await invoke([orderedRow(1, "z"), orderedRow(0, "a")], [], "unavailable", 1);
  const prefix = Array.from({ length: 99 }, (_, i) => orderedRow(i));
  const anchor = { ...row("\uE000"), created_at: 1729999900 };
  const first = [...prefix, anchor];
  await invoke(first, [{ ...row("z"), created_at: anchor.created_at }], "ok", 2);
  await invoke(first, [{ ...row("😀"), created_at: anchor.created_at }], "unavailable", 2);
  await invoke(first, [{ ...row("next"), created_at: anchor.created_at + 1 }], "unavailable", 2);
  await invoke(first, [{ ...row("😀"), created_at: anchor.created_at - 1 }], "ok", 2);
  await invoke(first, [{ ...anchor }], "unavailable", 2);
  const full = Array.from({ length: 200 }, (_, i) => orderedRow(i));
  await invoke(full.slice(0, 100), full.slice(100), "ok", 2);
});

test("MIG-0724 U02: complete review pages agree with the same-statement pending count", async () => {
  for (const filter of ["review", "pending"]) {
    for (const count of [0, 1, 99, 100, 101, 150, 199, 200, 201, 500]) {
      const offsets = [];
      const result = await create(async (path, init) => {
        const offset = offsets.length * 100;
        offsets.push(offset);
        assert.equal(path, "/api/manage/events/event%2F1/videos?status=" + filter + "&offset=" + offset);
        assert.equal(init.redirect, "error");
        return response(200, page(offset, Array.from({ length: Math.min(100, Math.max(0, count - offset)) },
          (_, i) => orderedRow(offset + i)), { statusFilter: filter, pendingCount: count }));
      }).getList("event/1", filter);
      assert.equal(result.status, "ok");
      assert.equal(result.data.rows.length, Math.min(count, 200));
      assert.deepEqual(offsets, count > 100 ? [0, 100] : [0]);
    }
    for (const [count, first, second, expectedCalls] of [
      [1, 0, 0, 1], [0, 1, 0, 1], [100, 99, 0, 1], [99, 100, 0, 1],
      [101, 100, 0, 2], [150, 100, 49, 2], [150, 100, 51, 2],
      [200, 100, 99, 2], [201, 100, 99, 2],
    ]) {
      let calls = 0;
      const result = await create(async () => {
        const offset = calls++ * 100;
        return response(200, page(offset, Array.from({ length: offset === 0 ? first : second },
          (_, i) => orderedRow(offset + i)), { statusFilter: filter, pendingCount: count }));
      }).getList("event/1", filter);
      assert.deepEqual(result, { status: "unavailable" });
      assert.equal(calls, expectedCalls);
    }
  }
  // Other status filters do not have a count for their selected subset.
  for (const [filter, status] of [["", "private"], ["public", "public"], ["private", "private"], ["closed", "voided"]]) {
    const result = await create(async () => response(200, page(0, [{ ...row("one"), visibility_status: status }],
      { statusFilter: filter, isReviewFilter: false, pendingCount: filter === "" ? 0 : 150 }))).getList("event/1", filter);
    assert.equal(result.status, "ok");
    assert.equal(result.data.rows.length, 1);
  }
});
test("MIG-0724 U02: direct receipt only for each queue page, stop without parsing or another GET", async () => {
  const receipts = [
    ...[300,301,302,303,304,307,308,399].map(status => ({ status })),
    { status: 0, type: "opaqueredirect" }, { status: 0, type: "opaque" }, { status: 0, type: "error" },
    { status: 200, type: "opaque" }, { status: 200, type: "opaqueredirect" },
    ...[200,401,403,404,501].map(status => ({ status, redirected: true })),
  ];
  for (const badPage of [0, 100]) for (const receipt of receipts) {
    let calls = 0, decoded = 0;
    const result = await create(async (path, init) => {
      const offset = calls++ * 100;
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "same-origin");
      const data = page(offset, Array.from({ length: offset === 0 ? 100 : 50 }, (_, i) => orderedRow(offset + i)));
      return offset === badPage ? { ...receipt, json: async () => { decoded++; return data; } } : response(200, data);
    }).getList("event/1", "review");
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal(decoded, 0);
    assert.equal(calls, badPage === 0 ? 1 : 2);
  }
});

test("MIG-0724 U02: canonical filter labels and complete all-filter count bind both pages", async () => {
  for (const [filter,label] of Object.entries(filterLabels)) {
    const status = filter === "review" || filter === "pending" ? "pending" : filter === "closed" ? "voided" : filter || "public";
    const review = status === "pending";
    const data = page(0, [{ ...row("video"), visibility_status: status }],
      { statusFilter:filter, filterLabel:label, isReviewFilter:review, pendingCount:review ? 1 : 0 });
    for (const badLabel of [label+" ", "", "FOREIGN_LABEL", ...Object.values(filterLabels).filter(x=>x!==label)]) {
      let calls=0;
      const api=create(async()=>{calls++;return response(200,{...data,filterLabel:badLabel});});
      assert.deepEqual(await api.getList("event/1",filter),{status:"unavailable"});
      assert.equal(calls,1);
    }
    assert.equal((await create(async()=>response(200,data)).getList("event/1",filter)).status,"ok");
  }
  const allRows=(offset,n,pending)=>Array.from({length:n},(_,i)=>({
    ...orderedRow(offset+i),visibility_status:i<pending?"pending":i%2?"public":"legacy_unknown",
  }));
  for (const [count,firstN,firstP,secondN,secondP,accepted,callsExpected] of [
    [0,0,0,0,0,true,1],[1,0,0,0,0,false,1],
    [1,2,1,0,0,true,1],[2,2,1,0,0,false,1],[0,2,1,0,0,false,1],
    [0,100,1,0,0,false,1],[1,100,1,0,0,true,2],
    [3,100,1,2,2,true,2],[4,100,1,2,2,false,2],
    [2,100,1,2,2,false,2],[0,100,0,100,0,true,2],
    [300,100,1,100,2,true,2],[2,100,1,100,2,false,2],
  ]) {
    let calls=0;
    const result=await create(async()=>{const i=calls++;
      return response(200,page(i*100,i?allRows(100,secondN,secondP):allRows(0,firstN,firstP),
        {statusFilter:"",isReviewFilter:false,pendingCount:count}));
    }).getList("event/1","all");
    assert.equal(result.status,accepted?"ok":"unavailable");
    assert.equal(calls,callsExpected);
    if(accepted)assert.equal(result.data.rows.length,firstN+(calls===2?secondN:0));
  }
  for(const filter of ["closed","voided"]){
    let calls=0;
    const result=await create(async()=>{const i=calls++;
      return response(200,page(i*100,Array.from({length:i?1:100},(_,j)=>({
        ...orderedRow(i*100+j),visibility_status:"voided",
      })),{statusFilter:filter,isReviewFilter:false,filterLabel:i?filterLabels[filter==="closed"?"voided":"closed"]:filterLabels[filter]}));
    }).getList("event/1",filter);
    assert.deepEqual(result,{status:"unavailable"});assert.equal(calls,2);
  }
});

test("MIG-0724 U02: direct combined receipt rejects wrong filter, incomplete count and duplicate rows", () => {
  const render=(data,filter)=>new JSDOM(renderToStaticMarkup(h(MemoryRouter,null,
    h(EventVideosContent,{eventId:"event/1",statusFilter:filter,result:{status:"ok",data},refresh(){}})))).window.document;
  const good=page(0,[row("one")],{pendingCount:1});
  const all=page(0,[row("one"),{...orderedRow(1),visibility_status:"legacy_unknown"}],
    {statusFilter:"",isReviewFilter:false,pendingCount:1});
  for(const [data,filter] of [
    [{...good,filterLabel:"FOREIGN_LABEL"},"review"],
    [{...good,pendingCount:2},"review"],
    [{...good,isReviewFilter:false},"review"],
    [{...good,rows:[{...row("one"),visibility_status:"public"}]},"review"],
    [{...good,rows:[row("one"),row("one")],pendingCount:2},"review"],
    [{...good,rows:[orderedRow(1,"PRIVATE_OLD"),orderedRow(0,"PRIVATE_NEW")],pendingCount:2},"review"],
    [{...good,rows:[row("\uE000"),row("😀")],pendingCount:2},"review"],
    [{...good,rows:[{...row("one"),required_unanswered_count:-1}]},"review"],
    [{...good,offset:100},"review"],
    [{...good,pageSize:200},"review"],
    [{...all,pendingCount:0},""],
    [{...all,pendingCount:2},""],
    [{...all,statusFilter:"review"},""],
    [page(0,Array.from({length:201},(_,i)=>orderedRow(i)),{pendingCount:201}),"review"],
  ]){
    const doc=render(data,filter);
    assert.ok(doc.querySelector('[role="alert"]'));
    assert.equal(doc.querySelector("button")?.textContent,"再取得");
    assert.equal(doc.querySelectorAll("a,form").length,0);
    assert.doesNotMatch(doc.body.textContent,/作品・審査|FOREIGN_LABEL|審査待ちはありません/);
    doc.defaultView.close();
  }
  for(const [data,filter] of [[good,"review"],[all,""],[page(0,Array.from({length:200},(_,i)=>({...orderedRow(i),visibility_status:"public"})),{statusFilter:"",isReviewFilter:false,pendingCount:300}),""]]){
    const doc=render(data,filter);
    assert.ok(doc.querySelector(".manage-event-page-shell"));
    assert.equal(doc.querySelector('[role="alert"]'),null);
    doc.defaultView.close();
  }
});

test("MIG-0724 U02: CURRENT trims explicit status without changing omitted default", async () => {
  const spaces = ["", " ", "\t\n", "\u3000", "\u00a0", "\ufeff"];
  const choices = [["",""],["all",""],["review","review"],["pending","pending"],
    ["public","public"],["private","private"],["closed","closed"],["voided","voided"],
    ["PUBLIC","review"],["toString","review"],["public private","review"]];
  for (const raw of [null,undefined]) assert.equal(normalizeVideoFilter(raw),"review");
  for (const [raw,expected] of choices) for(const left of spaces) for(const right of spaces){
    const supplied=left+raw+right;
    assert.equal(normalizeVideoFilter(supplied),expected);
    const calls=[];
    const receipt=page(0,[],{statusFilter:expected,isReviewFilter:expected==="pending"||expected==="review",pendingCount:0});
    const result=await create(async(path,init)=>{
      calls.push(path);
      assert.equal(init.method,"GET");
      return response(200,receipt);
    }).getList("event/1",supplied);
    assert.deepEqual(calls,["/api/manage/events/event%2F1/videos?status="+expected+"&offset=0"]);
    assert.deepEqual(result,{status:"ok",data:receipt});
  }
});

test("MIG-0724 U02: injected combined queue and real traversal share descending SQLite order", async () => {
  const ids=["😀","\uE000","日本","z","v9","v10","aa","a","A","0"];
  for (const filter of ["review","pending","","public","private","closed","voided"]) {
    const status=filter==="review"||filter==="pending"||filter===""?"pending":filter==="closed"?"voided":filter;
    const make=(id,stamp)=>({...row(id),created_at:stamp,visibility_status:status});
    for(const [i,a] of ids.entries()) for(const [j,b] of ids.entries()) for(const delta of [-1,0,1]){
      const rows=[make(a,100),make(b,100+delta)];
      const accepted=a!==b&&(delta<0||(delta===0&&i<j));
      const receipt=page(0,rows,{statusFilter:filter,isReviewFilter:filter==="review"||filter==="pending",
        pendingCount:status==="pending"?2:0});
      assert.equal(validManageVideosReceipt(receipt,"event/1",filter),accepted);
      let calls=0;
      const result=await create(async()=>{calls++;return response(200,receipt)}).getList("event/1",filter);
      assert.equal(result.status,accepted?"ok":"unavailable");
      assert.equal(calls,1);
      if(accepted)assert.deepEqual(result.data.rows,rows);
    }
  }
  const first=Array.from({length:100},(_,i)=>orderedRow(i));
  const good=[...first,orderedRow(100)], bad=[...first,orderedRow(98,"late")];
  for(const [rows,accepted] of [[good,true],[bad,false]]){
    const receipt=page(0,rows,{pendingCount:101});
    assert.equal(validManageVideosReceipt(receipt,"event/1","review"),accepted);
    let calls=0;
    const result=await create(async()=>{
      const offset=calls++*100;
      return response(200,page(offset,rows.slice(offset,offset+100),{pendingCount:101}));
    }).getList("event/1","review");
    assert.equal(result.status,accepted?"ok":"unavailable");
    assert.equal(calls,2);
  }
});

test("MIG-0724 U02: admin and approval capability must agree in every page and combined receipt", async () => {
  const eventId="event/1";
  for (const isAdmin of [true,false]) for (const canApproveVideoStatus of [true,false]) {
    const options={isAdmin,canApproveVideoStatus,pendingCount:1};
    const data=page(0,[orderedRow(0)],options);
    const valid=!isAdmin||canApproveVideoStatus;
    let calls=0;
    const result=await create(async()=>{calls++;return response(200,data)}).getList(eventId,"review");
    assert.equal(result.status,valid?"ok":"unavailable");
    assert.equal(validManageVideosReceipt(data,eventId,"review"),valid);
    assert.equal(calls,1);
    const markup=renderToStaticMarkup(h(MemoryRouter,null,h(EventVideosContent,{
      eventId,statusFilter:"review",result:{status:"ok",data},refresh(){},
      quickApproveAction:async()=>assert.fail("render must not write"),
    })));
    const document=new JSDOM(markup).window.document;
    assert.equal(Boolean(document.querySelector(".manage-event-page-shell")),valid);
    if(!valid){
      assert.equal(document.querySelector("table,form,a"),null);
      assert.deepEqual([...document.querySelectorAll("button")].map(b=>b.textContent),["再取得"]);
    }
  }
  for(const invalidPage of [0,100]){
    const first=page(0,Array.from({length:100},(_,i)=>orderedRow(i)),{
      pendingCount:101,isAdmin:true,canApproveVideoStatus:invalidPage!==0,
    });
    const second=page(100,[orderedRow(100)],{
      pendingCount:101,isAdmin:true,canApproveVideoStatus:invalidPage!==100,
    });
    let calls=0;
    const result=await create(async()=>response(200,calls++===0?first:second)).getList(eventId,"review");
    assert.deepEqual(result,{status:"unavailable"});
    assert.equal(calls,invalidPage===0?1:2);
  }
});

test("MIG-0724 U02: same-count concurrent swap across page boundary fails closed on listRevision mismatch", async () => {
  const first = page(0, Array.from({ length: 100 }, (_, i) => orderedRow(i)), {
    pendingCount: 101,
    listRevision: "rev-before",
  });
  // While page 2 is fetched, v0 becomes public and older v101 becomes pending:
  // pendingCount stays 101, v100 shifts to index 99 (skipped), and page 2 returns [v101] in valid descending order.
  const second = page(100, [orderedRow(101)], {
    pendingCount: 101,
    listRevision: "rev-after",
  });
  let calls = 0;
  const result = await create(async () => response(200, calls++ === 0 ? first : second)).getList("event/1", "review");
  assert.deepEqual(result, { status: "unavailable" });
  assert.equal(calls, 2);

  // Empty listRevision must also fail closed at both client and direct presenter seam.
  const emptyRev = page(0, [orderedRow(0)], { pendingCount: 1, listRevision: "" });
  assert.equal(validManageVideosReceipt(emptyRev, "event/1", "review"), false);
  assert.deepEqual(await create(async () => response(200, emptyRev)).getList("event/1", "review"), { status: "unavailable" });
});
