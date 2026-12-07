// MIG-0724 U03b: actual URL param to authorized Hono GET, no unapproved mutation wiring.
import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { readFileSync } from "node:fs";
import { ManageVideosRoute, ManageVideoDetailRoute } from "../.test-dist/apps/ops/src/routes/manage/ManageVideosRoute.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test/" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
// jsdom does not supply ResizeObserver; TableScroll uses it only for visual affordances.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = ResizeObserverStub;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const response = (status, value) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" },
});

function listFixture() {
  return {
    isAdmin: false, event: { id: "event/1", title: "Event A", accent_color: null },
    pendingCount: 1, canApproveVideoStatus: true, statusFilter: "review",
    filterLabel: "審査待ち", isReviewFilter: true, offset: 0, pageSize: 100, listRevision: "rev-1",
    rows: [{ id: "vid/1", title: "READ_ONLY_VIDEO", source_type: "youtube",
      youtube_video_id: null, display_name: "投稿者", visibility_status: "pending",
      created_at: 1730000000, stage_permission_summary: "—", required_unanswered_count: 0 }],
  };
}
function detailFixture() {
  return {
    isAdmin: false, event: { id: "event/1", title: "Event A", accent_color: null },
    pendingCount: 1, canReview: true, truncated: false,
    video: {
      id: "vid/1", title: "PRIVATE_REVIEW_DETAIL", creator_name: "投稿者",
      creator_x_user_id: null, created_at: 1730000000, source_type: "youtube",
      youtube_video_id: null, music: null, credit: null, intro_comment: null,
      highlights: null, production_story: null, stagePermission: null,
      visibility_status: "pending", software_label: null, event_ids: ["event/1"],
      customAnswers: [], members: [],
    },
  };
}
async function renderRoute(path, element) {
  const target = document.createElement("div");
  document.body.append(target);
  const root = createRoot(target);
  await React.act(async () => root.render(React.createElement(MemoryRouter, { initialEntries: [path] },
    React.createElement(Routes, null,
      React.createElement(Route, { path: "/manage/events/:id/videos", element: element.list }),
      React.createElement(Route, { path: "/manage/events/:id/videos/:videoId", element: element.detail })))));
  return { target, cleanup: async () => React.act(async () => { root.unmount(); target.remove(); }) };
}

test("MIG-0724 U03b: mounted list honors encoded event ID and never exposes write actions", async () => {
  const calls = [];
  const fetchFn = async (path, init) => { calls.push({ path, init }); return response(200, listFixture()); };
  const ui = await renderRoute("/manage/events/event%2F1/videos",
    { list: React.createElement(ManageVideosRoute, { fetchFn }), detail: React.createElement(ManageVideoDetailRoute, { fetchFn }) });
  try {
    assert.deepEqual(calls.map(x => x.path), ["/api/manage/events/event%2F1/videos?status=review&offset=0"]);
    assert.match(ui.target.textContent, /READ_ONLY_VIDEO/);
    assert.equal(ui.target.querySelectorAll("form").length, 0);
    assert.ok(ui.target.querySelector('a[href="/manage/events/event%2F1/videos/vid%2F1"]'));
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].init.cache, "no-store");
  } finally { await ui.cleanup(); }
});

test("MIG-0724 U03b: mounted detail reads correct scope and leaves status edits disabled", async () => {
  const calls = [];
  const fetchFn = async (path, init) => { calls.push({ path, init }); return response(200, detailFixture()); };
  const ui = await renderRoute("/manage/events/event%2F1/videos/vid%2F1",
    { list: React.createElement(ManageVideosRoute, { fetchFn }), detail: React.createElement(ManageVideoDetailRoute, { fetchFn }) });
  try {
    assert.deepEqual(calls.map(x => x.path), ["/api/manage/events/event%2F1/videos/vid%2F1"]);
    assert.match(ui.target.textContent, /PRIVATE_REVIEW_DETAIL/);
    assert.equal([...ui.target.querySelectorAll(".video-review-actions a")]
      .find(a=>a.textContent.trim()==="公開ページ")?.getAttribute("href"),"/list");
    assert.match(ui.target.textContent, /API移行の検証完了後に有効/);
    assert.equal(ui.target.querySelectorAll("form").length, 0);
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].init.credentials, "same-origin");
  } finally { await ui.cleanup(); }
});

test("MIG-0724 U03b: source router mounts both routes only inside existing Ops manage gate", () => {
  const source = readFileSync(new URL("../src/routes/router.tsx", import.meta.url), "utf8");
  assert.match(source, /<OpsGate surface="manage"/);
  assert.match(source, /path="events\/:id\/videos" element=\{<ManageVideosRoute \/>}/);
  assert.match(source, /path="events\/:id\/videos\/:videoId" element=\{<ManageVideoDetailRoute \/>}/);
});

test("MIG-0724 U03b: invalid review read receipts never display private rows or review forms", async () => {
  for (const [suffix, payload, forwarded] of [
    ["", listFixture(), true], ["/vid%2F1", detailFixture(), true],
    ["", { ...listFixture(), rows: [] }, false],
  ]) {
    let calls = 0;
    const fetchFn = async (_path, init) => {
      calls++;
      assert.equal(init.redirect, "error");
      const result = response(200, payload);
      if (forwarded) Object.defineProperty(result, "redirected", { value: true });
      return result;
    };
    const ui = await renderRoute("/manage/events/event%2F1/videos" + suffix,
      { list: React.createElement(ManageVideosRoute, { fetchFn }), detail: React.createElement(ManageVideoDetailRoute, { fetchFn }) });
    try {
      assert.ok(ui.target.querySelector('[role="alert"]'));
      assert.doesNotMatch(ui.target.textContent, /READ_ONLY_VIDEO|PRIVATE_REVIEW_DETAIL|審査待ちはありません/);
      assert.equal(ui.target.querySelectorAll("form").length, 0);
      assert.equal(ui.target.querySelector(".manage-event-page-shell"), null);
      assert.equal(calls, 1);
    } finally { await ui.cleanup(); }
  }
});

test("MIG-0724 U03b: same-scope provider rotation and explicit retry retire review receipts", async () => {
  for (const scenario of [
    { name:"list", suffix:"", component:ManageVideosRoute, fixture:listFixture,
      path:"/api/manage/events/event%2F1/videos?status=review&offset=0",
      body:(data,title)=>({...data,rows:[{...data.rows[0],title}]}) },
    { name:"detail", suffix:"/vid%2F1", component:ManageVideoDetailRoute, fixture:detailFixture,
      path:"/api/manage/events/event%2F1/videos/vid%2F1",
      body:(data,title)=>({...data,video:{...data.video,title}}) },
  ]) {
    const pending=[], frames=[];
    const provider = label => (path,init) => new Promise(resolve => pending.push({label,path,init,resolve}));
    const a=provider("A"), b=provider("B");
    const target=document.createElement("div");
    document.body.append(target);
    const root=createRoot(target);
    const path="/manage/events/event%2F1/videos"+scenario.suffix;
    const pattern="/manage/events/:id/videos"+(scenario.suffix?"/:videoId":"");
    const markers=["PRIVATE_REVIEW_OLD","PRIVATE_REVIEW_RETIRED","FRESH_REVIEW","AFTER_RETRY"];
    const show = fetchFn => React.act(async () => root.render(React.createElement(MemoryRouter,{initialEntries:[path]},
      React.createElement(React.Profiler,{id:scenario.name,onRender:()=>frames.push(target.textContent)},
        React.createElement(Routes,null,React.createElement(Route,{path:pattern,
          element:React.createElement(scenario.component,{fetchFn})}))))));
    const settle=(i,status,body)=>React.act(async()=>pending[i].resolve(response(status,body)));
    const body=i=>scenario.body(scenario.fixture(),markers[i]);
    const hidden=(start,...indices)=>{
      for(const frame of frames.slice(start)) for(const i of indices) assert.ok(!frame.includes(markers[i]),scenario.name+" retired frame "+i);
    };
    const clickRetry=()=>React.act(async()=>{
      const button=[...target.querySelectorAll("button")].find(b=>b.textContent==="再取得");
      assert.ok(button,scenario.name+" retry");
      button.dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true,button:0}));
    });
    try {
      await show(a);
      assert.equal(pending.length,1,scenario.name);
      await settle(0,200,body(0));
      assert.match(target.textContent,/PRIVATE_REVIEW_OLD/);
      await show(a);
      assert.equal(pending.length,1,"stable API and scope");
      let start=frames.length;
      await show(b);
      assert.equal(pending.length,2);
      assert.equal(pending[0].init.signal.aborted,true);
      hidden(start,0);
      assert.match(target.textContent,/読み込み中/);
      start=frames.length;
      await show(a);
      assert.equal(pending.length,3,"A-B-A must start a new read");
      assert.equal(pending[1].init.signal.aborted,true);
      await settle(1,200,body(1));
      hidden(start,0,1);
      assert.match(target.textContent,/読み込み中/);
      await settle(2,200,body(2));
      assert.match(target.textContent,/FRESH_REVIEW/);
      hidden(start,0,1);
      start=frames.length;
      await show(b);
      assert.equal(pending.length,4);
      await settle(3,503,{});
      hidden(start,0,1,2);
      assert.ok(target.querySelector('[role="alert"]'));
      await clickRetry();
      assert.equal(pending.length,5);
      assert.equal(pending[3].init.signal.aborted,true);
      assert.match(target.textContent,/読み込み中/);
      assert.equal(target.querySelectorAll("form").length,0);
      await settle(4,200,body(3));
      assert.match(target.textContent,/AFTER_RETRY/);
      hidden(start,0,1,2);
      assert.equal(target.querySelectorAll("form").length,0);
      await show(a);
      assert.equal(pending.length,6);
      await settle(5,404,{});
      assert.doesNotMatch(target.textContent,/PRIVATE_REVIEW_OLD|PRIVATE_REVIEW_RETIRED|FRESH_REVIEW|AFTER_RETRY/);
      assert.equal(target.querySelectorAll("form").length,0);
      assert.deepEqual(pending.map(c=>c.label),["A","B","A","B","B","A"]);
      assert.ok(pending.every(c=>c.path===scenario.path&&c.init.method==="GET"&&c.init.cache==="no-store"&&
        c.init.credentials==="same-origin"&&c.init.redirect==="error"));
    } finally { await React.act(async()=>root.unmount());target.remove(); }
  }
});

test("MIG-0724 U02/U03: CURRENT event shell uses admitted title, pending count, accent and role without another GET", async () => {
  for (const scenario of [
    {suffix:"?status=pending",filter:"pending",count:1,admin:false,accent:"#123456",active:"pending"},
    {suffix:"?status=pending",filter:"pending",count:0,admin:true,accent:null,active:"pending"},
    {suffix:"?status=all",filter:"",count:1,admin:true,accent:" #AbC ",active:"content"},
    {suffix:"/vid%2F1",count:0,admin:false,accent:"red; color: blue",active:"content"},
    {suffix:"/vid%2F1",count:12,admin:true,accent:"#12345678",active:"content"},
  ]) {
    const isDetail=scenario.filter===undefined;
    const data=isDetail?detailFixture():listFixture();
    data.event={...data.event,title:"実APIイベント",accent_color:scenario.accent};
    data.isAdmin=scenario.admin;
    data.pendingCount=scenario.count;
    if(isDetail){
      data.canReview=scenario.admin;
      if(!scenario.count)data.video={...data.video,visibility_status:"public"};
    } else {
      data.statusFilter=scenario.filter;
      data.isReviewFilter=scenario.filter==="pending";
      data.filterLabel=data.isReviewFilter?"審査待ち":"すべて";
      if(!scenario.count)data.rows=[];
      data.canApproveVideoStatus=scenario.admin;
    }
    const calls=[];
    const fetchFn=async(path,init)=>{calls.push({path,init});return response(200,data)};
    const ui=await renderRoute("/manage/events/event%2F1/videos"+scenario.suffix,{
      list:React.createElement(ManageVideosRoute,{fetchFn}),
      detail:React.createElement(ManageVideoDetailRoute,{fetchFn}),
    });
    try{
      const shell=ui.target.querySelector(".manage-event-page-shell");
      assert.ok(shell);
      assert.equal(shell.querySelector("h1").textContent,"実APIイベント");
      assert.equal(shell.querySelectorAll("h1").length,1);
      const nav=shell.querySelector('nav[aria-label="イベント運営メニュー"]');
      assert.ok(nav);
      assert.equal(nav.querySelectorAll("a").length,4);
      const pending=nav.querySelector('a[href="/manage/events/event%2F1/videos?status=pending"]');
      const content=nav.querySelector('a[href="/manage/events/event%2F1/videos?status=all"]');
      assert.ok(pending);
      assert.ok(content);
      assert.equal(pending.querySelector(".fn-console-event-tab-count")?.textContent,
        scenario.count?String(scenario.count):undefined);
      assert.equal(pending.getAttribute("aria-current"),scenario.active==="pending"?"page":null);
      assert.equal(content.getAttribute("aria-current"),scenario.active==="content"?"page":null);
      assert.equal(Boolean(shell.querySelector('nav[aria-label="参加者・作品"]')),scenario.active==="content");
      assert.equal(shell.style.getPropertyValue("--manage-event-accent"),
        scenario.accent?.trim().startsWith("#")?scenario.accent.trim():"");
      assert.ok(shell.querySelector('a[href="/event/event%2F1"]'));
      assert.equal(Boolean(shell.querySelector('a[href="/admin/audit?table=events&record=event%2F1"]')),scenario.admin);
      assert.equal(shell.querySelectorAll("form,button").length,0);
      assert.equal(calls.length,1,"shell must consume existing authorized receipt");
      assert.equal(calls[0].path,isDetail?"/api/manage/events/event%2F1/videos/vid%2F1":
        "/api/manage/events/event%2F1/videos?status="+scenario.filter+"&offset=0");
      assert.equal(calls[0].init.method,"GET");
      assert.equal(calls[0].init.cache,"no-store");
      assert.equal(calls[0].init.credentials,"same-origin");
      assert.equal(calls[0].init.redirect,"error");
    }finally{await ui.cleanup()}
  }
});

test("MIG-0724 U03b: mixed-event detail fails closed and recovers by one explicit GET", async () => {
  for (const eventIds of [["event/1","foreign"],["foreign","event/1"],["event/1","event/1"]]) {
    const calls=[];
    const fetchFn=async(path,init)=>{
      calls.push({path,init});
      const data=detailFixture();
      if(calls.length===1)data.video={...data.video,event_ids:eventIds,title:"FOREIGN_PRIVATE_RECEIPT"};
      else data.video={...data.video,title:"RECOVERED_REVIEW"};
      return response(200,data);
    };
    const ui=await renderRoute("/manage/events/event%2F1/videos/vid%2F1",{
      list:React.createElement(ManageVideosRoute,{fetchFn}),
      detail:React.createElement(ManageVideoDetailRoute,{fetchFn}),
    });
    try{
      assert.ok(ui.target.querySelector('[role="alert"]'));
      assert.doesNotMatch(ui.target.textContent,/FOREIGN_PRIVATE_RECEIPT|投稿者/);
      assert.equal(ui.target.querySelector(".manage-event-page-shell"),null);
      assert.equal(ui.target.querySelectorAll("form,a").length,0);
      const retry=ui.target.querySelector("button");
      assert.equal(retry?.textContent,"再取得");
      assert.equal(calls.length,1);
      await React.act(async()=>retry.click());
      assert.equal(calls.length,2);
      assert.match(ui.target.textContent,/RECOVERED_REVIEW/);
      assert.doesNotMatch(ui.target.textContent,/FOREIGN_PRIVATE_RECEIPT/);
      assert.ok(ui.target.querySelector(".manage-event-page-shell"));
      assert.equal(ui.target.querySelectorAll("form,button").length,0);
      assert.ok(calls.every(c=>c.path==="/api/manage/events/event%2F1/videos/vid%2F1"&&c.init.method==="GET"&&c.init.redirect==="error"));
    }finally{await ui.cleanup()}
  }
});

test("MIG-0724 U02: wrong all-filter count or label hides queue until explicit fresh GET", async () => {
  for(const fault of ["count","label"]){
    const calls=[];
    const fetchFn=async(path,init)=>{
      calls.push({path,init});
      const data={...listFixture(),statusFilter:"",isReviewFilter:false,filterLabel:"すべて"};
      if(calls.length===1){
        data.rows=[{...data.rows[0],title:"INCOHERENT_PRIVATE_ROW"}];
        if(fault==="count")data.pendingCount=2;else data.filterLabel="無効化";
      }else data.rows=[{...data.rows[0],title:"RECOVERED_ALL_QUEUE"}];
      return response(200,data);
    };
    const ui=await renderRoute("/manage/events/event%2F1/videos?status=all",{
      list:React.createElement(ManageVideosRoute,{fetchFn}),detail:React.createElement(ManageVideoDetailRoute,{fetchFn}),
    });
    try{
      assert.ok(ui.target.querySelector('[role="alert"]'));
      assert.equal(ui.target.querySelector(".manage-event-page-shell"),null);
      assert.doesNotMatch(ui.target.textContent,/INCOHERENT_PRIVATE_ROW|審査待ちはありません/);
      assert.equal(ui.target.querySelectorAll("a,form").length,0);
      assert.equal(calls.length,1);
      const retry=ui.target.querySelector("button");
      assert.equal(retry.textContent,"再取得");
      await React.act(async()=>retry.click());
      assert.equal(calls.length,2);
      assert.match(ui.target.textContent,/RECOVERED_ALL_QUEUE/);
      assert.ok(ui.target.querySelector(".manage-event-page-shell"));
      assert.equal(ui.target.querySelectorAll("form,button").length,0);
      assert.ok(calls.every(c=>c.path==="/api/manage/events/event%2F1/videos?status=&offset=0"&&c.init.method==="GET"&&c.init.redirect==="error"));
    }finally{await ui.cleanup()}
  }
});

test("MIG-0724 U02: URL whitespace and first repeated status preserve CURRENT queue selection", async () => {
  for(const [suffix,filter,label,selected] of [
    ["","review","審査待ち","審査待ち"],
    ["?status=%20public%20","public","公開","公開"],
    ["?status=%E3%80%80voided%09","voided","無効化","無効"],
    ["?status=+%09+","", "すべて","すべて"],
    ["?status=%20all%20&status=pending","","すべて","すべて"],
    ["?status=%20private%20&status=public","private","非公開","非公開"],
    ["?status=&status=pending","","すべて","すべて"],
    ["?status=PUBLIC","review","審査待ち","審査待ち"],
  ]){
    const data={...listFixture(),statusFilter:filter,filterLabel:label,
      isReviewFilter:filter==="review"||filter==="pending",pendingCount:0,rows:[]};
    const calls=[];
    const fetchFn=async(path,init)=>{calls.push({path,init});return response(200,data)};
    const ui=await renderRoute("/manage/events/event%2F1/videos"+suffix,{
      list:React.createElement(ManageVideosRoute,{fetchFn}),detail:React.createElement(ManageVideoDetailRoute,{fetchFn}),
    });
    try{
      assert.equal(calls.length,1);
      assert.equal(calls[0].path,"/api/manage/events/event%2F1/videos?status="+filter+"&offset=0");
      assert.equal(calls[0].init.method,"GET");
      assert.ok(ui.target.querySelector(".manage-event-page-shell"));
      assert.equal(ui.target.querySelector('nav[aria-label="公開状態フィルタ"] [aria-current="page"]')?.textContent,selected);
      assert.ok(ui.target.textContent.includes("0 件（"+label+"）"));
      assert.equal(ui.target.querySelectorAll("form,button").length,0);
    }finally{await ui.cleanup()}
  }
});

test("MIG-0724 U03b: trusted-host authority rotation retires same-provider review receipts", async () => {
  for (const scenario of [
    { name:"list", suffix:"", component:ManageVideosRoute, fixture:listFixture,
      path:"/api/manage/events/event%2F1/videos?status=review&offset=0",
      body:(data,title)=>({...data,rows:[{...data.rows[0],title}]}) },
    { name:"detail", suffix:"/vid%2F1", component:ManageVideoDetailRoute, fixture:detailFixture,
      path:"/api/manage/events/event%2F1/videos/vid%2F1",
      body:(data,title)=>({...data,video:{...data.video,title}}) },
  ]) {
    const pending=[],frames=[];
    const fetchFn=(path,init)=>new Promise(resolve=>pending.push({path,init,resolve}));
    const target=document.createElement("div");
    document.body.append(target);
    const root=createRoot(target);
    const path="/manage/events/event%2F1/videos"+scenario.suffix;
    const pattern="/manage/events/:id/videos"+(scenario.suffix?"/:videoId":"");
    const markers=["AUTH_A_PRIVATE","AUTH_B_LATE","AUTH_A_FRESH","AUTH_B_RECOVERED"];
    const show=authorizationEpoch=>React.act(async()=>root.render(
      React.createElement(MemoryRouter,{initialEntries:[path]},
        React.createElement(React.Profiler,{id:scenario.name,onRender:()=>frames.push(target.textContent)},
          React.createElement(Routes,null,React.createElement(Route,{path:pattern,
            element:React.createElement(scenario.component,{fetchFn,authorizationEpoch})}))))));
    const settle=(i,status,value)=>React.act(async()=>pending[i].resolve(response(status,value)));
    const body=i=>scenario.body(scenario.fixture(),markers[i]);
    const hidden=(start,...indices)=>{
      for(const frame of frames.slice(start))for(const i of indices)assert.ok(!frame.includes(markers[i]),scenario.name+" stale frame "+i);
    };
    try{
      await show("principal-a");
      assert.equal(pending.length,1);
      await settle(0,200,body(0));
      assert.match(target.textContent,/AUTH_A_PRIVATE/);
      await show("principal-a");
      assert.equal(pending.length,1,"unchanged authority and provider are stable");
      const start=frames.length;
      await show("principal-b");
      assert.equal(pending.length,2);
      assert.equal(pending[0].init.signal.aborted,true);
      assert.match(target.textContent,/読み込み中/);
      hidden(start,0);
      await show("principal-a");
      assert.equal(pending.length,3,"A-B-A is a fresh admission");
      assert.equal(pending[1].init.signal.aborted,true);
      await settle(1,200,body(1));
      hidden(start,0,1);
      assert.match(target.textContent,/読み込み中/);
      await settle(2,200,body(2));
      assert.match(target.textContent,/AUTH_A_FRESH/);
      hidden(start,0,1);
      const failureStart=frames.length;
      await show("principal-b");
      assert.equal(pending.length,4);
      await settle(3,503,{});
      hidden(failureStart,0,1,2);
      assert.ok(target.querySelector('[role="alert"]'));
      assert.equal(target.querySelector(".manage-event-page-shell"),null);
      const retry=[...target.querySelectorAll("button")].find(button=>button.textContent==="再取得");
      assert.ok(retry);
      await React.act(async()=>retry.click());
      assert.equal(pending.length,5);
      await settle(4,200,body(3));
      assert.match(target.textContent,/AUTH_B_RECOVERED/);
      hidden(failureStart,0,1,2);
      await show(undefined);
      assert.equal(pending.length,6,"removal of the optional epoch retires the receipt too");
      await settle(5,404,{});
      assert.doesNotMatch(target.textContent,/AUTH_A_PRIVATE|AUTH_B_LATE|AUTH_A_FRESH|AUTH_B_RECOVERED/);
      assert.equal(target.querySelectorAll("form").length,0);
      assert.ok(pending.every(c=>c.path===scenario.path&&c.init.method==="GET"&&
        c.init.cache==="no-store"&&c.init.credentials==="same-origin"&&c.init.redirect==="error"&&
        !JSON.stringify(c.init.headers).includes("principal-")));
    }finally{await React.act(async()=>root.unmount());target.remove();}
  }
});

test("MIG-0724 U02: cross-page same-count swap revision mismatch prompts explicit retry and recovers", async () => {
  const mkRow = (i) => ({
    id: "vid-" + i, title: "VIDEO_" + i, source_type: "youtube", youtube_video_id: null,
    display_name: "投稿者", visibility_status: "pending", created_at: 1730000000 - i,
    stage_permission_summary: "—", required_unanswered_count: 0,
  });
  let attempt = 0;
  const calls = [];
  const fetchFn = async (path, init) => {
    calls.push({ path, init });
    const isSecondPage = path.includes("offset=100");
    if (attempt === 0) {
      if (!isSecondPage) {
        return response(200, {
          ...listFixture(), pendingCount: 101, offset: 0, listRevision: "rev-before",
          rows: Array.from({ length: 100 }, (_, i) => mkRow(i)),
        });
      }
      attempt = 1;
      return response(200, {
        ...listFixture(), pendingCount: 101, offset: 100, listRevision: "rev-after",
        rows: [mkRow(101)],
      });
    }
    return response(200, {
      ...listFixture(), pendingCount: 101, offset: isSecondPage ? 100 : 0, listRevision: "rev-after",
      rows: isSecondPage ? [mkRow(101)] : Array.from({ length: 100 }, (_, i) => mkRow(i + 1)),
    });
  };
  const ui = await renderRoute("/manage/events/event%2F1/videos", {
    list: React.createElement(ManageVideosRoute, { fetchFn }),
    detail: React.createElement(ManageVideoDetailRoute, { fetchFn }),
  });
  try {
    assert.equal(calls.length, 2);
    assert.ok(ui.target.querySelector('[role="alert"]'));
    assert.equal(ui.target.querySelector(".manage-event-page-shell"), null);
    assert.doesNotMatch(ui.target.textContent, /VIDEO_0|VIDEO_101/);
    const retry = ui.target.querySelector("button");
    assert.equal(retry?.textContent, "再取得");
    await React.act(async () => retry.click());
    assert.equal(calls.length, 4);
    assert.ok(ui.target.querySelector(".manage-event-page-shell"));
    assert.match(ui.target.textContent, /101 件（審査待ち）/);
    assert.match(ui.target.textContent, /VIDEO_101/);
  } finally {
    await ui.cleanup();
  }
});

test("MIG-0724 U03: admin detail link uses document navigation to CURRENT instead of Ops UnmigratedView", async () => {
  const fetchFn = async () => response(200, { ...detailFixture(), isAdmin: true, canReview: true });
  const target = document.createElement("div");
  document.body.append(target);
  const root = createRoot(target);
  let spaIntercepted = null;
  const onWindowClick = (event) => {
    spaIntercepted = event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener("click", onWindowClick);
  try {
    await React.act(async () => root.render(
      React.createElement(MemoryRouter, { initialEntries: ["/manage/events/event%2F1/videos/vid%2F1"] },
        React.createElement(Routes, null,
          React.createElement(Route, { path: "/manage/events/:id/videos/:videoId", element: React.createElement(ManageVideoDetailRoute, { fetchFn }) }),
          React.createElement(Route, { path: "/admin/*", element: React.createElement("section", { "aria-label": "運営コンソール" }, "移行準備中") }),
        )),
    ));
    const adminLink = [...target.querySelectorAll(".video-review-actions a")]
      .find((a) => a.textContent.trim() === "管理者用詳細");
    assert.ok(adminLink, "admin detail link should be rendered for admin");
    assert.equal(adminLink.getAttribute("href"), "/admin/videos/vid%2F1");
    await React.act(async () => {
      adminLink.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    assert.equal(spaIntercepted, false, "must perform document navigation to CURRENT rather than SPA Link interception");
    assert.doesNotMatch(target.textContent, /移行準備中/);
    assert.match(target.textContent, /PRIVATE_REVIEW_DETAIL/);
  } finally {
    window.removeEventListener("click", onWindowClick);
    await React.act(async () => root.unmount());
    target.remove();
  }
});
