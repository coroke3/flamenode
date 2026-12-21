import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import { createXidLinkRequestsApi, linkRequestMutationSegment } from "../.test-dist/apps/ops/src/api/xidLinkRequests.js";
import { XLinkRequestTable, formatRequestTime, safeDiscordImageUrl, xIdProfileSegment } from "../.test-dist/apps/ops/src/components/xid/XLinkRequestTable.js";
import { AdminXLinkRequests } from "../.test-dist/apps/ops/src/routes/admin/AdminXLinkRequests.js";

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const pending = {
  id: "request-1", requested_x_id: "example", requested_by_auth_user_id: "auth-1", discord_name: "Example",
  discord_image: null, requested_at: 1_700_000_000, request_type: "new_link", target_x_user_id: null,
  requested_x_name: null, requested_icon_url: null, requested_approval_status: null,
  target_icon_url: null, target_approval_status: null,
};
const body = { pending: [pending], recentRejected: [], recentAudit: [] };

test("MIG-0732 U01: admin read uses the authorized GET with no-store and validates DTO", async () => {
  const seen = [];
  const api = createXidLinkRequestsApi(async (path, init) => {
    seen.push({ path, init });
    return json(200, body);
  });
  assert.deepEqual(await api.get(), { status: "ok", data: body });
  assert.equal(seen[0].path, "/api/admin-read/x-link-requests");
  assert.equal(seen[0].init.method, "GET");
  assert.equal(seen[0].init.redirect, "error");
  assert.equal(seen[0].init.credentials, "same-origin");
  assert.equal(seen[0].init.cache, "no-store");
});
test("MIG-0732 U01: private admin queue refuses redirects before mapping status or body", async () => {
  const signal = new AbortController().signal;
  for (const [status, redirected] of [
    [200, true], [401, true], [403, true], [404, true], [501, true],
    [301, false], [302, false], [303, false], [307, false], [308, false],
  ]) {
    let calls = 0, bodyReads = 0;
    const api = createXidLinkRequestsApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin-read/x-link-requests");
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.signal, signal);
      return { status, redirected, json: async () => { bodyReads++; return body; } };
    });
    assert.deepEqual(await api.get(signal), { status: "unavailable" });
    assert.equal(calls, 1);
    assert.equal(bodyReads, 0);
    assert.deepEqual(await api.approve("request-1"), { status: "unavailable" });
    assert.deepEqual(await api.reject("request-1", "reason"), { status: "unavailable" });
    assert.equal(calls, 1);
  }
  const denied = await createXidLinkRequestsApi(async () => json(403, {
    reason: "admin_access_required", redirect: "/dashboard",
  })).get(signal);
  assert.deepEqual(denied, { status: "forbidden", reason: "admin_access_required", redirect: "/dashboard" });
  assert.deepEqual(await createXidLinkRequestsApi(async () => json(200, body)).get(signal),
    { status: "ok", data: body });
  for (const [status, expected] of [[401, "anonymous"], [404, "notFound"], [501, "unsupported"]]) {
    assert.deepEqual(await createXidLinkRequestsApi(async () => json(status, {})).get(signal), { status: expected });
  }
  assert.deepEqual(await createXidLinkRequestsApi(async (_path, init) => {
    assert.equal(init.redirect, "error");
    throw new Error("redirect refused");
  }).get(signal), { status: "unavailable" });
});

test("MIG-0732 U01: read fails closed for malformed and unavailable response", async () => {
  assert.deepEqual(await createXidLinkRequestsApi(async () => json(200, { pending: "not-an-array" })).get(),
    { status: "unavailable" });
  assert.deepEqual(await createXidLinkRequestsApi(async () => json(403, { redirect: "/dashboard" })).get(),
    { status: "forbidden", redirect: "/dashboard" });
  assert.deepEqual(await createXidLinkRequestsApi(async () => json(503, {})).get(),
    { status: "unavailable" });
});
test("MIG-0732 U01: bounded read rejects ambiguous request and audit snapshots", async () => {
  const rejected = {
    id: "rejected-1", requested_x_id: null, requested_by_auth_user_id: "auth-1",
    request_type: "alias", requested_at: 1_700_000_000,
  };
  const audit = {
    id: pending.id, table_name: "x_identity_requests", operation: "UPDATE",
    target_id: pending.id, created_at: 1_700_000_000,
    changedKeys: ["", "a", "b", "c", "d", "e"],
  };
  const fixture = {
    pending: Array.from({ length: 100 }, (_, i) => ({ ...pending, id: "p-" + i })),
    recentRejected: Array.from({ length: 10 }, (_, i) => ({ ...rejected, id: "r-" + i })),
    recentAudit: Array.from({ length: 30 }, (_, i) => ({ ...audit, id: "a-" + i })),
  };
  const variants = [
    { ...fixture, pending: [...fixture.pending, pending] },
    { ...fixture, recentRejected: [...fixture.recentRejected, rejected] },
    { ...fixture, recentAudit: [...fixture.recentAudit, audit] },
    { ...body, pending: [pending, { ...pending }] },
    { ...body, recentRejected: [rejected, { ...rejected }] },
    { ...body, recentRejected: [{ ...rejected, id: pending.id }] },
    { ...body, pending: [{ ...pending, id: "" }] },
    { ...body, recentRejected: [{ ...rejected, id: "" }] },
    { ...body, recentAudit: [audit, { ...audit }] },
    { ...body, recentAudit: [{ ...audit, id: "" }] },
    { ...body, recentAudit: [{ ...audit, changedKeys: [...audit.changedKeys, "f"] }] },
    { ...body, recentAudit: [{ ...audit, changedKeys: ["a", "a"] }] },
  ];
  for (const value of variants) {
    assert.deepEqual(await createXidLinkRequestsApi(async () => json(200, value)).get(),
      { status: "unavailable" });
  }
  for (const value of [fixture, { pending: [], recentRejected: [], recentAudit: [] },
    { ...body, recentRejected: [rejected], recentAudit: [audit] }]) {
    assert.deepEqual(await createXidLinkRequestsApi(async () => json(200, value)).get(),
      { status: "ok", data: value });
  }
});

test("MIG-0732 U01: mutations fail closed by default; enabled client preserves request ID and trimmed reason", async () => {
  const calls = [];
  const mockFetch = async (path, init) => {
    calls.push({ path, init });
    return json(200, { ok: true, message: "処理しました。" });
  };
  const readOnly = createXidLinkRequestsApi(mockFetch);
  assert.deepEqual(await readOnly.approve("a/b"), { status: "unavailable" });
  assert.deepEqual(await readOnly.reject("a/b", "  理由  "), { status: "unavailable" });
  assert.deepEqual(calls, [], "inactive controls must never call an unmounted backend");
  // Explicit opt-in is tested only in this isolated client fixture; the Ops
  // production route keeps allowMutations=false until MIG-0605/0644 parity.
  const api = createXidLinkRequestsApi(mockFetch, true);
  assert.equal((await api.approve("a/b")).status, "ok");
  assert.equal((await api.reject("a/b", "  理由  ")).status, "ok");
  assert.equal(calls[0].path, "/api/xid/link-requests/a%2Fb/approve");
  assert.equal(calls[1].path, "/api/xid/link-requests/a%2Fb/reject");
  assert.equal(calls[0].init.body, "{}");
  assert.equal(calls[1].init.body, JSON.stringify({ reason: "理由" }));
  assert.equal((await api.reject("request-1", "  " + "a".repeat(510) + "  ")).status, "ok");
  assert.equal(calls[2].init.body, JSON.stringify({ reason: "a".repeat(500) }));
  assert.equal((await api.reject("request-1", "  ")).status, "ok");
  assert.equal(calls[3].init.body, JSON.stringify({ reason: "" }));
  for (const call of calls) {
    assert.equal(call.init.method, "POST");
    assert.equal(call.init.credentials, "same-origin");
    assert.equal(call.init.redirect, "error");
    assert.equal(call.init.cache, "no-store");
    assert.equal(call.init.headers["content-type"], "application/json");
  }
});
test("MIG-0732 U01: staged review transport requires closed final receipts and exact row addresses", async () => {
  for (const id of ["", " ", " request", "request ", ".", "..", "%2e", "a%2Fb", "a%5Cb", "a%5cb", "a\u0000b", "\ud800", "a".repeat(129)]) {
    let calls = 0;
    const api = createXidLinkRequestsApi(async () => { calls++; return json(200,{ok:true}); },true);
    assert.equal(linkRequestMutationSegment(id),null);
    assert.equal((await api.approve(id)).data.ok,false);
    assert.equal((await api.reject(id,"")).data.ok,false);
    assert.equal(calls,0);
  }
  for (const id of ["request-1","a/b","a\\b","日本語","x?y#z","100%","a.b","a".repeat(128)]) {
    assert.equal(linkRequestMutationSegment(id),encodeURIComponent(id));
  }
  {
    const paths = [];
    const api = createXidLinkRequestsApi(async (path, init) => {
      paths.push([path, init.method, init.body]);
      return json(200, { ok: true, message: "ok" });
    }, true);
    assert.equal((await api.approve("a\\b")).status, "ok");
    assert.equal((await api.reject("a\\b", "理由")).status, "ok");
    assert.deepEqual(paths, [
      ["/api/xid/link-requests/a%5Cb/approve", "POST", "{}"],
      ["/api/xid/link-requests/a%5Cb/reject", "POST", JSON.stringify({ reason: "理由" })],
    ]);
  }
  const success={ok:true,message:"承認しました。"},denied={ok:false,message:"競合"};
  const reflection={ok:false,message:"承認は完了しましたが、予約枠の反映は再試行待ちです。"};
  const unavailable={status:"unavailable"};
  for (const operation of ["approve","reject"]) {
    for (const [status,payload,expected] of [
      [200,success,{status:"ok",data:success}],
      [200,{ok:true},{status:"ok",data:{ok:true}}],
      [200,denied,unavailable],[202,success,unavailable],[201,success,unavailable],
      [400,denied,{status:"ok",data:denied}],[403,denied,{status:"forbidden"}],
      [404,denied,{status:"stale",message:denied.message}],[409,denied,{status:"stale",message:denied.message}],
      [404,{ok:false},{status:"stale",message:undefined}],[409,{ok:false},{status:"stale",message:undefined}],
      [403,success,{status:"forbidden"}],
      [413,denied,{status:"ok",data:denied}],
      [401,success,{status:"anonymous"}],[409,success,unavailable],
      [503,reflection,{status:"unverified",message:reflection.message}],
      [503,denied,{status:"unverified",message:denied.message}],
      [503,{ok:false},{status:"unverified",message:undefined}],
      [503,success,unavailable],[500,denied,unavailable],
      [200,{ok:true,message:123},unavailable],[200,{ok:true,requestId:"other"},unavailable],
      [409,{ok:false,extra:"foreign"},unavailable],[200,{ok:"true"},unavailable],
    ]) {
      let calls=0;
      const api=createXidLinkRequestsApi(async(path,init)=>{
        calls++; assert.equal(path,"/api/xid/link-requests/request-1/"+operation);
        assert.equal(init.redirect,"error");
        assert.equal(init.body,operation==="approve"?"{}":'{"reason":"reason"}');
        return json(status,payload);
      },true);
      assert.deepEqual(await api[operation]("request-1","  reason  "),expected);
      assert.equal(calls,1);
    }
    for (const meta of [{status:200,ok:true,redirected:true},{status:401,ok:false,redirected:true},
      {status:307,ok:false},{status:308,ok:false},{status:200,ok:true,type:"opaque"},
      {status:401,ok:false,type:"opaqueredirect"},{status:403,ok:false,type:"error"},
      {status:200,ok:false},{status:401,ok:true},{status:0,ok:false}]) {
      let calls=0,reads=0;
      const api=createXidLinkRequestsApi(async(_path,init)=>{
        calls++;assert.equal(init.redirect,"error");
        return {...meta,json:async()=>{reads++;return success;}};
      },true);
      assert.deepEqual(await api[operation]("request-1","reason"),unavailable);
      assert.equal(calls,1);assert.equal(reads,0);
    }
  }
});

test("MIG-0732 U01: direct review denial does not depend on a body", async () => {
  for(const operation of ["approve","reject"]) for(const status of [401,403]){
    let calls=0,reads=0;
    const api=createXidLinkRequestsApi(async(path,init)=>{
      calls++;assert.equal(init.redirect,"error");
      return {status,ok:false,type:"basic",redirected:false,json:async()=>{reads++;throw Error("DENIED_BODY")}};
    },true);
    assert.deepEqual(await api[operation]("request-1","reason"),{status:status===401?"anonymous":"forbidden"});
    assert.equal(calls,1);assert.equal(reads,0);
  }
});

test("MIG-0732 U01: read-only table hides destructive controls; opt-in preserves labels", () => {
  const api = createXidLinkRequestsApi(async () => json(200, { ok: true }));
  const readOnlyHtml = renderToStaticMarkup(React.createElement(XLinkRequestTable, {
    rows: [pending], api, onChanged: () => {},
  }));
  assert.ok(readOnlyHtml.includes("閲覧のみ可能です"), "production uses read-only state");
  assert.ok(!readOnlyHtml.includes(">承認</button>"));
  assert.ok(!readOnlyHtml.includes(">却下</button>"));
  const html = renderToStaticMarkup(React.createElement(XLinkRequestTable, {
    rows: [pending], api, onChanged: () => {}, allowMutations: true,
  }));
  for (const label of ["承認", "却下", "Xで確認", "FlameNode", "Discord", "example"]) {
    assert.ok(html.includes(label === "Discord" ? "Example" : label), label);
  }
  assert.ok(html.includes("https://x.com/example"));
  const empty = renderToStaticMarkup(React.createElement(XLinkRequestTable, {
    rows: [], api, onChanged: () => {},
  }));
  assert.ok(empty.includes("承認待ちの X ID 連携申請はありません"));
  assert.notEqual(formatRequestTime(1_700_000_000), "-");
});

test("MIG-0732 U01: legacy profile IDs retain rows without unsafe or unrepresentable links", () => {
  const allowed = ["example", "Name_42", "旧名", "x😀", "a b", "a?b#c", "100%", "a.b"];
  const denied = ["", ".", "..", " name", "name ", "a/b", "a\\b", "a\u0000b", "a\nb",
    "a\u007fb", "%2e", ".%2E", "a%2Fb", "a%5Cb", "\ud800", "\udfff", "a\ud800b"];
  for (const id of allowed) {
    const segment = xIdProfileSegment(id);
    assert.equal(segment, encodeURIComponent(id));
    assert.equal(decodeURIComponent(segment), id);
    assert.equal(new URL("https://x.com/" + segment).pathname, "/" + segment);
    assert.equal(new URL("/user/" + segment, "https://flamenode.test").pathname, "/user/" + segment);
  }
  for (const id of denied) assert.equal(xIdProfileSegment(id), undefined);
  const api = createXidLinkRequestsApi(async () => { throw new Error("read-only SSR must not fetch"); });
  const rows = [
    ...allowed.map((id, i) => ({ ...pending, id: "allowed-" + i, requested_x_id: id, target_x_user_id: id })),
    ...denied.map((id, i) => ({ ...pending, id: "denied-" + i, requested_x_id: id, target_x_user_id: id })),
  ];
  const dom = new JSDOM(renderToStaticMarkup(React.createElement(XLinkRequestTable, {
    rows, api, onChanged: () => {},
  })), { url: "https://flamenode.test/admin/x-link-requests" });
  try {
    const rendered = [...dom.window.document.querySelectorAll("tbody tr")];
    assert.equal(rendered.length, rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rendered[i];
      assert.equal(row.cells[0].textContent, rows[i].id);
      const links = [...row.querySelectorAll("a")].map(a => a.getAttribute("href"));
      if (i < allowed.length) {
        const segment = encodeURIComponent(rows[i].requested_x_id);
        assert.deepEqual(links, ["https://x.com/" + segment, "/user/" + segment,
          "https://x.com/" + segment, "/user/" + segment]);
      } else {
        assert.deepEqual(links, []);
        assert.match(row.cells[1].textContent, /プロフィールリンクを表示できません/);
        if (rows[i].target_x_user_id) assert.match(row.cells[2].textContent, /プロフィールリンクを表示できません/);
      }
      assert.equal(row.querySelectorAll("button").length, 0);
    }
  } finally { dom.window.close(); }
});

test("MIG-0732 U01: mounted read-only screen retains CURRENT history times and Discord fallback", async (t) => {
  const now = 1_700_000_600;
  t.mock.method(Date, "now", () => now * 1000);
  const fixture = {
    pending: [
      pending,
      { ...pending, id: "request-2", discord_name: "With image", discord_image: "https://cdn.example.test/avatar.png",
        requested_x_id: "long_" + "x".repeat(128), requested_x_name: "長い表示名".repeat(32),
        requested_by_auth_user_id: "auth-" + "z".repeat(128), target_x_user_id: "target_".repeat(20) },
      { ...pending, id: "request-legacy", requested_x_id: "a\ud800b", target_x_user_id: ".." },
    ],
    recentRejected: [{
      id: "rejected-1", requested_x_id: "rejected", requested_by_auth_user_id: "auth-2",
      request_type: "alias", requested_at: now - 300,
    }],
    recentAudit: [{
      id: "audit-1", table_name: "x_identity_requests", operation: "UPDATE",
      target_id: "request-1", created_at: now - 3600,
      changedKeys: ["decision_reason", "status"],
    }],
  };
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "https://flamenode.test/admin/x-link-requests",
  });
  // TableScroll uses the native browser ResizeObserver. JSDOM has no layout
  // engine, so provide the observer lifecycle without faking any layout result.
  const observedTables = new Set();
  class TestResizeObserver {
    elements = new Set();
    observe(element) { this.elements.add(element); observedTables.add(element); }
    unobserve(element) { this.elements.delete(element); observedTables.delete(element); }
    disconnect() { for (const element of this.elements) observedTables.delete(element); this.elements.clear(); }
  }
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    ResizeObserver: TestResizeObserver, IS_REACT_ACT_ENVIRONMENT: true,
  };
  const calls = [];
  globals.fetch = async (path, init) => {
    calls.push({ path, method: init.method, cache: init.cache });
    // First read has a merge request mixed into the link queue, second an
    // unrelated audit, third the canonical receipt. Never expose partial rows.
    if (calls.length === 1) return json(200, { ...fixture, pending: [
      ...fixture.pending, { ...pending, id: "PRIVATE_WRONG_KIND", request_type: "merge" },
    ] });
    if (calls.length === 2) return json(200, { ...fixture, recentAudit: [
      ...fixture.recentAudit, { ...fixture.recentAudit[0], id: "wrong-audit", table_name: "videos", target_id: "PRIVATE_WRONG_AUDIT" },
    ] });
    if (calls.length === 3) return json(200, { ...fixture, pending: [
      ...fixture.pending, { ...pending, id: "PRIVATE_WRONG_ORDER", requested_at: pending.requested_at + 1 },
    ] });
    if (calls.length === 4) return json(200, { ...fixture, recentAudit: [
      { ...fixture.recentAudit[0], changedKeys: ["z", "a"], target_id: "PRIVATE_WRONG_DIFF" },
    ] });
    return json(200, fixture);
  };
  const original = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  // React.act can report an AggregateError with an empty top-level message.
  // Keep underlying failures visible in Node's CI TAP output.
  async function actWithDiagnostics(callback) {
    try { await React.act(callback); }
    catch (error) {
      if (error instanceof AggregateError) {
        throw new Error(error.errors.map(item => item?.stack ?? String(item)).join("\n"), { cause: error });
      }
      throw error;
    }
  }
  let root;
  try {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    const target = document.getElementById("root");
    root = createRoot(target);
    await actWithDiagnostics(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ["/admin/x-link-requests"] },
        React.createElement(AdminXLinkRequests)));
    });
    for (let attempt = 1; attempt <= 4; attempt++) {
      assert.equal(calls.length, attempt);
      assert.match(target.querySelector('[role="alert"]').textContent, /データを取得できませんでした/);
      assert.doesNotMatch(target.textContent, /PRIVATE_WRONG_KIND|PRIVATE_WRONG_AUDIT|PRIVATE_WRONG_ORDER|PRIVATE_WRONG_DIFF|request-1|承認待ちの X ID 連携申請はありません/);
      assert.equal(target.querySelectorAll("table,form").length, 0);
      assert.equal(observedTables.size, 0);
      const buttons = [...target.querySelectorAll("button")];
      assert.deepEqual(buttons.map(button => button.textContent.trim()), ["再読み込み"]);
      await actWithDiagnostics(async () => { buttons[0].click(); });
    }
    assert.deepEqual(calls, Array(5).fill({ path: "/api/admin-read/x-link-requests", method: "GET", cache: "no-store" }));
    const tables = target.querySelectorAll("table");
    assert.equal(tables.length, 3);
    assert.equal(observedTables.size, 3, "all mounted tables register scroll observers");
    const applicants = tables[0].querySelectorAll("tbody tr");
    assert.equal(applicants[0].cells[3].querySelector("svg[aria-hidden='true']")?.getAttribute("width"), "14");
    assert.equal(applicants[1].cells[3].querySelector("img")?.getAttribute("src"), "https://cdn.example.test/avatar.png");
    assert.equal(applicants.length, 3);
    // The CURRENT flex layout must retain both profile links and keep the avatar
    // from shrinking. JSDOM checks the DOM/style contract, not browser geometry.
    for (const cell of [applicants[1].cells[1], applicants[1].cells[2]]) {
      const links = [...cell.querySelectorAll("a")];
      assert.equal(links.length, 2);
      const linkRow = links[0].parentElement;
      assert.equal(linkRow.style.flexWrap, "wrap");
      assert.equal(linkRow.style.marginTop, "3px");
      assert.match(linkRow.parentElement.style.minWidth, /^0(?:px)?$/);
      assert.equal(linkRow.parentElement.style.overflowWrap, "anywhere");
      assert.equal(linkRow.parentElement.querySelector("strong").style.display, "block");
      const preview = linkRow.parentElement.parentElement;
      assert.match(preview.style.minWidth, /^0(?:px)?$/);
      const avatar = preview.querySelector(".x-link-request-avatar, .x-link-request-avatar-fallback");
      assert.ok(avatar);
      assert.equal(avatar.style.flexShrink, "0");
    }
    const applicant = applicants[1].cells[3];
    assert.equal(applicant.querySelector("img").style.flexShrink, "0");
    assert.match(applicant.textContent, /auth-z+/);
    assert.equal(applicant.querySelector("strong").parentElement.style.overflowWrap, "anywhere");
    assert.equal(applicants[1].cells[4].style.fontSize, "12px");
    assert.equal(applicants[2].cells[0].textContent, "request-legacy");
    assert.equal(applicants[2].querySelectorAll("a").length, 0);
    assert.match(applicants[2].cells[1].textContent, /プロフィールリンクを表示できません/);
    assert.match(applicants[2].cells[2].textContent, /プロフィールリンクを表示できません/);
    const historyHeadings = [...target.querySelectorAll("h2")];
    const rejectedHeading = historyHeadings.find(h => h.textContent === "直近の却下申請");
    const auditHeading = historyHeadings.find(h => h.textContent === "直近の処理履歴");
    assert.equal(rejectedHeading.style.fontSize, "13px");
    assert.equal(rejectedHeading.style.marginBottom, "8px");
    assert.equal(auditHeading.style.fontSize, "14px");
    assert.equal(tables[2].style.marginTop, "8px");
    assert.equal(tables[1].querySelector("tbody tr").cells[2].style.fontFamily, "monospace");
    assert.equal(tables[1].querySelector("tbody tr").cells[3].textContent, "5分前");
    const auditTime = tables[2].querySelector("tbody tr").cells[0];
    assert.equal(auditTime.children[0].textContent, formatRequestTime(now - 3600));
    assert.equal(auditTime.children[1].textContent, "1時間前");
    assert.match(tables[2].textContent, /decision_reason, status/);
    assert.equal(tables[2].querySelector("tbody tr").cells[4].style.fontSize, "11px");
    assert.ok([...target.querySelectorAll("button")].every(button =>
      !["承認", "却下", "理由を添えて却下"].includes(button.textContent.trim())));
  } finally {
    try {
      if (root) await actWithDiagnostics(async () => { root.unmount(); });
      assert.equal(observedTables.size, 0, "unmount disconnects all table observers");
    } finally {
      dom.window.close();
      for (const [key, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    }
  }
});

test("MIG-0732 U01: queue and audit scope match CURRENT and Hono SQL predicates", async () => {
  const rejected = {
    id: "rejected-1", requested_x_id: null, requested_by_auth_user_id: "auth-1",
    request_type: "alias", requested_at: pending.requested_at,
  };
  const audit = {
    id: pending.id, table_name: "x_identity_requests", operation: "UPDATE",
    target_id: null, created_at: pending.requested_at, changedKeys: [],
  };
  const types = ["new_link", "existing_link", "alias"];
  const tables = ["x_identity_requests", "x_user_account_links", "x_users"];
  const operations = ["UPDATE", "CREATE", "DELETE"];
  const fixture = { ...body, recentRejected: [rejected], recentAudit: [audit] };
  const check = async (data, expected) => {
    let calls = 0;
    const api = createXidLinkRequestsApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin-read/x-link-requests");
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      return json(200, data);
    });
    assert.deepEqual(await api.get(), expected === "ok" ? { status: "ok", data } : { status: "unavailable" });
    assert.deepEqual(await api.approve("request-1"), { status: "unavailable" });
    assert.deepEqual(await api.reject("request-1", "reason"), { status: "unavailable" });
    assert.equal(calls, 1, "no write or retry");
  };
  for (const request_type of types) {
    await check({ ...fixture, pending: [{ ...pending, request_type }] }, "ok");
    await check({ ...fixture, recentRejected: [{ ...rejected, request_type }] }, "ok");
  }
  for (const table_name of tables) for (const operation of operations) {
    await check({ ...fixture, recentAudit: [{ ...audit, table_name, operation }] }, "ok");
  }
  for (const request_type of ["merge", "revert_merge", "other", "", "ALIAS", " alias", "alias ", "constructor", "__proto__"]) {
    await check({ ...fixture, pending: [pending, { ...pending, id: "wrong-kind", request_type }] }, "unavailable");
    await check({ ...fixture, recentRejected: [rejected, { ...rejected, id: "wrong-kind", request_type }] }, "unavailable");
  }
  for (const table_name of ["videos", "user", "audit_logs", "", "X_USERS", "x_users ", "constructor", "__proto__"]) {
    await check({ ...fixture, recentAudit: [audit, { ...audit, id: "wrong-table", table_name }] }, "unavailable");
  }
  for (const operation of ["SELECT", "INSERT", "REPLACE", "update", "create", "DELETE ", "", "constructor", "__proto__"]) {
    await check({ ...fixture, recentAudit: [audit, { ...audit, id: "wrong-operation", operation }] }, "unavailable");
  }
  // A legacy missing X ID, an empty change summary, and an audit ID equal
  // to a request ID do not change the producer's category predicates.
  await check({ ...fixture, pending: [{ ...pending, requested_x_id: "" }] }, "ok");
  await check({ pending: [], recentRejected: [], recentAudit: [] }, "ok");
});

test("MIG-0732 U01: opt-in queue preserves partial approval feedback and stops uncertain replay", async()=>{
  const dom=new JSDOM("<!doctype html><div id='root'></div>",{url:"https://flamenode.test/admin/x-link-requests"});
  const keys=["window","document","navigator","HTMLElement","Node","IS_REACT_ACT_ENVIRONMENT","ResizeObserver"];
  const previous=Object.fromEntries(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  class ResizeObserver { observe(){} unobserve(){} disconnect(){} }
  let root;
  try{
    for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,
      value:k==="ResizeObserver"?ResizeObserver:k==="IS_REACT_ACT_ENVIRONMENT"?true:k==="window"?dom.window:dom.window[k]});
    const target=document.getElementById("root");root=createRoot(target);
    const calls=[];let changed=0,settle;
    const api=createXidLinkRequestsApi(async(path,init)=>{
      calls.push([path,init]);return new Promise(resolve=>{settle=resolve;});
    },true);
    const rows=[pending,{...pending,id:"request-2"},{...pending,id:".."}];
    const render=(active=true,visible=rows)=>React.act(async()=>root.render(React.createElement(XLinkRequestTable,
      {rows:visible,api,onChanged:()=>{changed++},allowMutations:active})));
    const approve=()=>[...target.querySelectorAll("button")].filter(b=>b.textContent==="承認");
    await render();assert.equal(approve().length,3);assert.equal(approve()[2].disabled,true);
    await React.act(async()=>{approve()[0].click();approve()[0].click();approve()[1].click();});
    assert.equal(calls.length,1);
    await React.act(async()=>settle(json(200,{ok:true,message:"承認しました。"})));
    assert.equal(changed,1);assert.equal(approve()[0].disabled,true);assert.equal(approve()[1].disabled,false);
    await React.act(async()=>{approve()[0].click();approve()[1].click();});
    assert.equal(calls.length,2);
    await React.act(async()=>settle(json(503,{ok:false,message:"承認は完了しましたが、予約枠の反映は再試行待ちです。"})));
    assert.equal(changed,1);
    assert.match(target.textContent,/予約枠の反映は再試行待ち/);
    assert.match(target.textContent,/再送信せず/);
    assert.ok(approve().every(b=>b.disabled));
    await React.act(async()=>approve()[1].click());assert.equal(calls.length,2);
    await render(false);assert.equal(approve().length,0);
    await render(true,[]);assert.match(target.textContent,/再送信せず/);
    await render();assert.ok(approve().every(b=>b.disabled));
    assert.equal(calls.length,2);
    assert.ok(calls.every(([,init])=>init.method==="POST"&&init.body==="{}"&&init.redirect==="error"));
  }finally{
    if(root)await React.act(async()=>root.unmount());dom.window.close();
    for(const k of keys){if(previous[k])Object.defineProperty(globalThis,k,previous[k]);else delete globalThis[k];}
  }
});

test("MIG-0732 U01: pending queue retires denial or blocks stale decisions until reloaded", async()=>{
  const dom=new JSDOM("<!doctype html><div id='root'></div>",{url:"https://flamenode.test/admin/x-link-requests"});
  const keys=["window","document","navigator","HTMLElement","Node","IS_REACT_ACT_ENVIRONMENT","ResizeObserver"];
  const previous=Object.fromEntries(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  class ResizeObserver { observe(){} unobserve(){} disconnect(){} }
  let root;
  try{
    for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,
      value:k==="ResizeObserver"?ResizeObserver:k==="IS_REACT_ACT_ENVIRONMENT"?true:k==="window"?dom.window:dom.window[k]});
    const target=document.getElementById("root");root=createRoot(target);
    const rows=[{...pending,discord_name:"PRIVATE_PENDING_APPLICANT"},{...pending,id:"request-2"}];
    for(const status of [403,404,409,400]) for(const operation of ["approve","reject"]){
      const calls=[];let changed=0,bodyReads=0;
      const api=createXidLinkRequestsApi(async(path,init)=>{
        calls.push([path,init]);
        return {status,ok:false,type:"basic",redirected:false,headers:new Headers({"content-type":"application/json"}),json:async()=>{
          bodyReads++;return {ok:false,message:"DECISION_REJECTED"};
        }};
      },true);
      const render=(active=true)=>React.act(async()=>root.render(React.createElement(XLinkRequestTable,
        {key:status+operation,rows,api,onChanged:()=>{changed++},allowMutations:active})));
      const buttons=label=>[...target.querySelectorAll("button")].filter(b=>b.textContent===label);
      await render();
      assert.match(target.textContent,/PRIVATE_PENDING_APPLICANT/);
      if(operation==="reject")await React.act(async()=>buttons("却下")[0].click());
      const btn=buttons(operation==="approve"?"承認":"理由を添えて却下")[0];
      assert.ok(btn);
      await React.act(async()=>btn.click());
      assert.equal(calls.length,1);assert.equal(changed,0);
      assert.equal(calls[0][0],"/api/xid/link-requests/request-1/"+operation);
      assert.equal(calls[0][1].method,"POST");
      assert.equal(bodyReads,status===403?0:1);
      if(status===403){
        assert.doesNotMatch(target.textContent,/PRIVATE_PENDING_APPLICANT|DECISION_REJECTED/);
        assert.match(target.textContent,/権限を確認できません/);
        assert.equal(target.querySelector("table"),null);
        assert.equal(target.querySelector("button"),null);
        await render(false);await render(true);
        assert.equal(target.querySelector("table"),null);
      }else if(status===404||status===409){
        assert.match(target.textContent,/DECISION_REJECTED/);
        assert.match(target.textContent,/再送信せず/);
        assert.equal(target.querySelector("textarea"),null);
        assert.ok(buttons("承認").every(b=>b.disabled));
        assert.ok(buttons("却下").every(b=>b.disabled));
        await React.act(async()=>buttons("承認")[1].click());
        await render(false);await render(true);
        assert.ok(buttons("承認").every(b=>b.disabled));
      }else {
        assert.match(target.textContent,/DECISION_REJECTED/);
        assert.doesNotMatch(target.textContent,/再送信せず/);
        assert.ok(buttons("承認").every(b=>!b.disabled));
      }
      assert.equal(calls.length,1,"denial/stale receipt must not dispatch or replay");
    }
  }finally{
    if(root)await React.act(async()=>root.unmount());dom.window.close();
    for(const k of keys){if(previous[k])Object.defineProperty(globalThis,k,previous[k]);else delete globalThis[k];}
  }
});

test("MIG-0732 U01: queue receipt rotation retires reject drafts and late decisions without replay", async()=>{
  const dom=new JSDOM("<!doctype html><div id='root'></div>",{url:"https://flamenode.test/admin/x-link-requests"});
  const keys=["window","document","navigator","HTMLElement","Node","IS_REACT_ACT_ENVIRONMENT","ResizeObserver"];
  const previous=Object.fromEntries(keys.map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  class ResizeObserver { observe(){} unobserve(){} disconnect(){} }
  let root;
  try{
    for(const k of keys)Object.defineProperty(globalThis,k,{configurable:true,writable:true,
      value:k==="ResizeObserver"?ResizeObserver:k==="IS_REACT_ACT_ENVIRONMENT"?true:k==="window"?dom.window:dom.window[k]});
    const target=document.getElementById("root");root=createRoot(target);
    const first=[{...pending,discord_name:"FIRST_APPLICANT"}];
    const second=[{...pending,discord_name:"SECOND_APPLICANT"}];
    const button=label=>[...target.querySelectorAll("button")].find(b=>b.textContent===label);
    for(const rotation of ["rows","api","capability","aba"]){
      const calls=[];let changed=0;
      const api=createXidLinkRequestsApi(async(path,init)=>{calls.push([path,init]);return json(400,{ok:false});},true);
      const secondApi=createXidLinkRequestsApi(async(path,init)=>{calls.push([path,init]);return json(400,{ok:false});},true);
      const render=(rows=first,client=api,allowMutations=true)=>React.act(async()=>root.render(React.createElement(XLinkRequestTable,
        {key:"draft-"+rotation,rows,api:client,allowMutations,onChanged:()=>{changed++;}})));
      await render();
      await React.act(async()=>button("却下").click());
      assert.ok(target.querySelector("textarea"));
      if(rotation==="rows"||rotation==="aba")await render(second);
      if(rotation==="api")await render(first,secondApi);
      if(rotation==="capability")await render(first,api,false);
      assert.equal(target.querySelector("textarea"),null);
      assert.equal(button("理由を添えて却下"),undefined);
      if(rotation==="aba"||rotation==="capability")await render();
      assert.equal(target.querySelector("textarea"),null);
      assert.equal(calls.length,0);
      await React.act(async()=>button("却下").click());
      assert.equal(target.querySelector("textarea").value,"");
      await React.act(async()=>button("理由を添えて却下").click());
      assert.equal(calls.length,1);assert.equal(changed,0);
      assert.deepEqual(JSON.parse(calls[0][1].body),{reason:""});
    }
    for(const [status,payload,locked] of [
      [200,{ok:true,message:"OLD_DECISION"},true],
      [400,{ok:false,message:"OLD_DECISION"},false],
      [403,{ok:false,message:"OLD_DECISION"},true],
      [404,{ok:false,message:"OLD_DECISION"},true],
      [409,{ok:false,message:"OLD_DECISION"},true],
      [503,{ok:false,message:"OLD_DECISION"},true],
    ])for(const rotation of ["rows","aba"]){
      let settle,changed=0,calls=0;
      const api=createXidLinkRequestsApi(async()=>{calls++;return new Promise(resolve=>{settle=resolve;});},true);
      const render=rows=>React.act(async()=>root.render(React.createElement(XLinkRequestTable,
        {key:"late-"+status+rotation,rows,api,allowMutations:true,onChanged:()=>{changed++;}})));
      await render(first);
      await React.act(async()=>button("却下").click());
      await React.act(async()=>button("理由を添えて却下").click());
      assert.equal(calls,1);
      await render(second);
      assert.equal(target.querySelector("textarea"),null);
      if(rotation==="aba")await render(first);
      await React.act(async()=>settle(json(status,payload)));
      assert.match(target.textContent,rotation==="aba"?/FIRST_APPLICANT/:/SECOND_APPLICANT/);
      assert.doesNotMatch(target.textContent,/OLD_DECISION|権限を確認できません/);
      assert.equal(changed,0);
      assert.equal(button("承認").disabled,locked);
      assert.equal(button("却下").disabled,locked);
      assert.equal(calls,1);
    }
  }finally{
    if(root)await React.act(async()=>root.unmount());dom.window.close();
    for(const k of keys){if(previous[k])Object.defineProperty(globalThis,k,previous[k]);else delete globalThis[k];}
  }
});

test("MIG-0732 U01: each link queue and audit summary preserve the producer order", async () => {
  const rejected={id:"rejected-1",requested_x_id:null,requested_by_auth_user_id:"auth-1",request_type:"alias",requested_at:0};
  const audit={id:"audit-1",table_name:"x_users",operation:"UPDATE",target_id:null,created_at:0,changedKeys:[]};
  const values=[-1,0,0.5,1,1700000000,Number.MAX_SAFE_INTEGER];
  const fixtures=[["pending",pending,"requested_at"],["recentRejected",rejected,"requested_at"],["recentAudit",audit,"created_at"]];
  for(const [key,row,stamp] of fixtures)for(const a of values)for(const b of values)for(const c of values){
    const data={...body,[key]:[a,b,c].map((v,i)=>({...row,id:key+"-"+i,[stamp]:v}))};
    const result=await createXidLinkRequestsApi(async()=>json(200,data)).get();
    const expected=a>=b&&b>=c;
    assert.deepEqual(result,expected?{status:"ok",data}:{status:"unavailable"});
  }
  // Distinct keys, including empty, prototype-like and Unicode keys, are
  // legal when in the same UTF-16 order as auditChangedKeys().sort().
  const keys=["","A","a","constructor","\uE000","😀","__proto__","toString","é","日本"];
  for(const a of keys)for(const b of keys)for(const c of keys){
    const changedKeys=[a,b,c];
    const data={...body,recentAudit:[{...audit,changedKeys}]};
    const expected=a<b&&b<c;
    assert.deepEqual(await createXidLinkRequestsApi(async()=>json(200,data)).get(),
      expected?{status:"ok",data}:{status:"unavailable"});
  }
  for(const changedKeys of [[],[""],["__proto__"],keys.slice(0,6).sort()]){
    const data={...body,recentAudit:[{...audit,changedKeys}]};
    assert.deepEqual(await createXidLinkRequestsApi(async()=>json(200,data)).get(),{status:"ok",data});
  }
});

test("MIG-0732 U01: final direct read receipt precedes body and auth mapping", async () => {
  const statuses=[0,200,201,204,299,300,302,399,400,401,403,404,409,500,501,503,599,600,401.5];
  for(const type of ["basic","cors","default","opaque","opaqueredirect","error"]){
    for(const status of statuses)for(const redirected of [false,true])for(const ok of [false,true]){
      let calls=0,reads=0;
      const api=createXidLinkRequestsApi(async(path,init)=>{
        calls++;
        assert.equal(path,"/api/admin-read/x-link-requests");
        assert.equal(init.method,"GET");
        assert.equal(init.redirect,"error");
        assert.equal(init.cache,"no-store");
        assert.equal(init.credentials,"same-origin");
        return {type,status,redirected,ok,headers:new Headers({"content-type":"application/json"}),json:async()=>{reads++;return status===403?{}:body}};
      });
      const direct=!redirected&&!["opaque","opaqueredirect","error"].includes(type)&&Number.isInteger(status)&&
        (status===200||(status>=400&&status<=599))&&ok===(status===200);
      const expected=!direct?"unavailable":status===200?"ok":status===401?"anonymous":
        status===403?"forbidden":status===404?"notFound":status===501?"unsupported":"unavailable";
      assert.deepEqual(await api.get(),expected==="ok"?{status:"ok",data:body}:{status:expected});
      assert.equal(calls,1);
      assert.equal(reads,direct&&(status===200||status===403)?1:0);
      assert.deepEqual(await api.approve("request-1"),{status:"unavailable"});
      assert.deepEqual(await api.reject("request-1","reason"),{status:"unavailable"});
      assert.equal(calls,1);
    }
  }
  const controller=new AbortController();controller.abort();
  let calls=0;
  const api=createXidLinkRequestsApi(async()=>{calls++;return json(200,body)});
  assert.deepEqual(await api.get(controller.signal),{status:"unavailable"});
  assert.equal(calls,0);
});

test("MIG-0732 U01: link queue accepts only complete JSON receipts and retires post-decode cancellation",async()=>{
  for(const [headers,complete] of [
    [{"content-type":"application/json"},true],
    [{"content-type":"Application/JSON; charset=UTF-8"},true],
    [{},false],[{"content-type":"text/plain"},false],
    [{"content-type":"application/jsonx"},false],
    [{"content-type":"application/json","content-range":""},false],
    [{"content-type":"application/json","content-range":"bytes 0-99/100"},false],
    [{"content-type":"application/json","content-range":"bytes */100"},false],
  ]){
    let calls=0,reads=0;
    const api=createXidLinkRequestsApi(async(path,init)=>{
      calls++;
      assert.equal(path,"/api/admin-read/x-link-requests");
      assert.equal(init.redirect,"error");
      return {status:200,ok:true,type:"basic",redirected:false,headers:new Headers(headers),
        json:async()=>{reads++;return body;}};
    });
    assert.deepEqual(await api.get(),complete?{status:"ok",data:body}:{status:"unavailable"});
    assert.equal(calls,1);assert.equal(reads,complete?1:0);
    assert.deepEqual(await api.approve("request-1"),{status:"unavailable"});
    assert.equal(calls,1);
  }
  for(const cancel of [false,true]){
    const controller=new AbortController();
    let calls=0,reads=0;
    const api=createXidLinkRequestsApi(async(_path,init)=>{
      calls++;
      assert.equal(init.signal,controller.signal);
      return {status:200,ok:true,type:"basic",redirected:false,
        headers:new Headers({"content-type":"application/json"}),json:()=>{
          reads++;
          if(cancel)void Promise.resolve().then(()=>Promise.resolve().then(()=>controller.abort()));
          return Promise.resolve(body);
        }};
    });
    assert.deepEqual(await api.get(controller.signal),cancel?{status:"unavailable"}:{status:"ok",data:body});
    assert.equal(calls,1);assert.equal(reads,1);assert.equal(controller.signal.aborted,cancel);
  }
});

test("MIG-0732 U01: incomplete staged decision receipts cannot certify success or a known rejection",async()=>{
  for(const operation of ["approve","reject"])for(const status of [200,400,401,403,404,409,413,503]){
    for(const [headers,complete] of [
    [{"content-type":"application/json"},true],
    [{"content-type":"Application/JSON; charset=UTF-8"},true],
    [{},false],[{"content-type":"text/plain"},false],
    [{"content-type":"application/jsonx"},false],
    [{"content-type":"application/json","content-range":""},false],
    [{"content-type":"application/json","content-range":"bytes 0-99/100"},false],
    [{"content-type":"application/json","content-range":"bytes */100"},false],
  ]){
      let calls=0,reads=0;
      const payload={ok:status===200,message:"decision"};
      const api=createXidLinkRequestsApi(async(path,init)=>{
        calls++;
        assert.equal(path,"/api/xid/link-requests/request-1/"+operation);
        assert.equal(init.method,"POST");
        assert.equal(init.redirect,"error");
        assert.equal(init.body,operation==="approve"?"{}":'{"reason":"reason"}');
        return {status,ok:status===200,type:"basic",redirected:false,
          headers:new Headers(headers),json:async()=>{reads++;return payload;}};
      },true);
      const expected=status===401?{status:"anonymous"}:status===403?{status:"forbidden"}:
        !complete?{status:"unavailable"}:status===404||status===409?{status:"stale",message:"decision"}:
        status===503?{status:"unverified",message:"decision"}:{status:"ok",data:payload};
      assert.deepEqual(await api[operation]("request-1","reason"),expected);
      assert.equal(calls,1);
      assert.equal(reads,complete&&status!==401&&status!==403?1:0);
    }
  }
});

test("MIG-0732 U01: get and reviewLinkRequest cancel unread body on denials/invalid receipts and reject malformed content-type", async () => {
  const cancelModes = [
    ["resolve", () => Promise.resolve()],
    ["sync-throw", () => { throw new Error("cancel sync error"); }],
    ["reject", () => Promise.reject(new Error("cancel async error"))],
    ["never-settle", () => new Promise(() => {})],
  ];
  const invalidMimeHeaders = [
    {},
    { "content-type": "" },
    { "content-type": "text/plain" },
    { "content-type": "application/jsonx" },
    { "content-type": "application/json;" },
    { "content-type": "application/json; " },
    { "content-type": "application/json; charset=latin1" },
    { "content-type": "application/json; charset=utf-16" },
    { "content-type": "application/json; charset=utf-8; charset=utf-16" },
    { "content-type": "application/json; charset=utf-8; charset=utf-8" },
    { "content-type": "application/json; foo=bar" },
    { "content-type": "application/json; charset=utf-8; boundary=x" },
    { "content-type": 'application/json; charset="utf-8' },
    { "content-type": "application/json, text/plain" },
    { "content-type": "application/json", "content-range": "bytes 0-9/10" },
  ];
  const invalidReceipts = [
    { status: 200, ok: true, redirected: true, type: "basic", headers: { "content-type": "application/json" } },
    { status: 200, ok: true, redirected: false, type: "opaque", headers: { "content-type": "application/json" } },
    { status: 200, ok: true, redirected: false, type: "opaqueredirect", headers: { "content-type": "application/json" } },
    { status: 200, ok: true, redirected: false, type: "error", headers: { "content-type": "application/json" } },
    { status: 200, ok: false, redirected: false, type: "basic", headers: { "content-type": "application/json" } },
    { status: 201, ok: false, redirected: false, type: "basic", headers: { "content-type": "application/json" } },
    ...invalidMimeHeaders.map(headers => ({ status: 200, ok: true, redirected: false, type: "basic", headers })),
  ];
  const validMimeTypes = [
    "application/json",
    "Application/JSON; charset=UTF-8",
    "application/json;charset=utf-8",
    'application/json; charset="utf-8"',
    " application/json ; charset=UTF-8 ",
  ];

  // 1. reviewLinkRequest (approve / reject): 401/403 denials cancel unread body once without reading JSON or blocking.
  for (const operation of ["approve", "reject"]) {
    for (const status of [401, 403]) {
      for (const [modeName, cancelImpl] of cancelModes) {
        let attempts = 0, reads = 0, cancels = 0, boundThis = false;
        const streamBody = {
          cancel() {
            cancels++;
            boundThis = this === streamBody;
            return cancelImpl();
          },
        };
        const api = createXidLinkRequestsApi(async () => {
          attempts++;
          return {
            status, ok: false, redirected: false, type: "basic",
            headers: new Headers({ "content-type": "text/html" }),
            body: streamBody,
            json() { reads++; throw new Error("denial body must not be read"); },
          };
        }, true);
        assert.deepEqual(
          await api[operation]("request-1", "reason"),
          { status: status === 401 ? "anonymous" : "forbidden" },
          `${operation} ${status} ${modeName}`,
        );
        assert.equal(attempts, 1);
        assert.equal(reads, 0);
        assert.equal(cancels, 1);
        assert.equal(boundThis, true);
      }
    }

    // 2. reviewLinkRequest: invalid receipts and malformed/conflicting MIME parameters fail closed and cancel unread body.
    for (const [idx, receipt] of invalidReceipts.entries()) {
      const [modeName, cancelImpl] = cancelModes[idx % cancelModes.length];
      let attempts = 0, reads = 0, cancels = 0;
      const streamBody = { cancel() { cancels++; return cancelImpl(); } };
      const api = createXidLinkRequestsApi(async () => {
        attempts++;
        return {
          status: receipt.status, ok: receipt.ok, redirected: receipt.redirected, type: receipt.type,
          headers: new Headers(receipt.headers),
          body: streamBody,
          json() { reads++; return Promise.resolve({ ok: true, message: "ok" }); },
        };
      }, true);
      assert.deepEqual(await api[operation]("request-1", "reason"), { status: "unavailable" },
        `${operation} invalid#${idx} ${modeName}`);
      assert.equal(attempts, 1);
      assert.equal(reads, 0);
      assert.equal(cancels, 1);
    }

    // 3. reviewLinkRequest: valid MIME controls succeed without cancelling body.
    for (const contentType of validMimeTypes) {
      let reads = 0, cancels = 0;
      const api = createXidLinkRequestsApi(async () => ({
        status: 200, ok: true, redirected: false, type: "basic",
        headers: new Headers({ "content-type": contentType }),
        body: { cancel() { cancels++; return Promise.resolve(); } },
        json: async () => { reads++; return { ok: true, message: "ok" }; },
      }), true);
      assert.deepEqual(await api[operation]("request-1", "reason"), { status: "ok", data: { ok: true, message: "ok" } });
      assert.equal(reads, 1);
      assert.equal(cancels, 0);
    }
  }

  // 4. get(): 401/404/501/503 unread denials and invalid receipts cancel unread body once without reading JSON.
  for (const [status, expectedStatus] of [[401, "anonymous"], [404, "notFound"], [501, "unsupported"], [503, "unavailable"]]) {
    for (const [modeName, cancelImpl] of cancelModes) {
      let attempts = 0, reads = 0, cancels = 0, boundThis = false;
      const streamBody = {
        cancel() {
          cancels++;
          boundThis = this === streamBody;
          return cancelImpl();
        },
      };
      const api = createXidLinkRequestsApi(async () => {
        attempts++;
        return {
          status, ok: false, redirected: false, type: "basic",
          headers: new Headers({ "content-type": "text/html" }),
          body: streamBody,
          json() { reads++; throw new Error("unread status body must not be read"); },
        };
      });
      assert.deepEqual(await api.get(), { status: expectedStatus }, `get ${status} ${modeName}`);
      assert.equal(attempts, 1);
      assert.equal(reads, 0);
      assert.equal(cancels, 1);
      assert.equal(boundThis, true);
    }
  }

  for (const [idx, receipt] of invalidReceipts.entries()) {
    const [modeName, cancelImpl] = cancelModes[idx % cancelModes.length];
    let attempts = 0, reads = 0, cancels = 0;
    const streamBody = { cancel() { cancels++; return cancelImpl(); } };
    const api = createXidLinkRequestsApi(async () => {
      attempts++;
      return {
        status: receipt.status, ok: receipt.ok, redirected: receipt.redirected, type: receipt.type,
        headers: new Headers(receipt.headers),
        body: streamBody,
        json() { reads++; return Promise.resolve(body); },
      };
    });
    assert.deepEqual(await api.get(), { status: "unavailable" }, `get invalid#${idx} ${modeName}`);
    assert.equal(attempts, 1);
    assert.equal(reads, 0);
    assert.equal(cancels, 1);
  }

  for (const contentType of validMimeTypes) {
    let reads = 0, cancels = 0;
    const api = createXidLinkRequestsApi(async () => ({
      status: 200, ok: true, redirected: false, type: "basic",
      headers: new Headers({ "content-type": contentType }),
      body: { cancel() { cancels++; return Promise.resolve(); } },
      json: async () => { reads++; return body; },
    }));
    assert.deepEqual(await api.get(), { status: "ok", data: body });
    assert.equal(reads, 1);
    assert.equal(cancels, 0);
  }
});

test("MIG-0732 U01: XLinkRequestTable encodes literal backslash row IDs and disables pre-encoded %5Cb IDs end-to-end", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "https://flamenode.test/admin/x-link-requests" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "IS_REACT_ACT_ENVIRONMENT", "ResizeObserver"];
  const previous = Object.fromEntries(keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  class ResizeObserver { observe() {} unobserve() {} disconnect() {} }
  let root;
  try {
    for (const k of keys) {
      Object.defineProperty(globalThis, k, {
        configurable: true, writable: true,
        value: k === "ResizeObserver" ? ResizeObserver : k === "IS_REACT_ACT_ENVIRONMENT" ? true : k === "window" ? dom.window : dom.window[k],
      });
    }
    const target = document.getElementById("root");
    root = createRoot(target);
    const calls = [];
    const api = createXidLinkRequestsApi(async (path, init) => {
      calls.push([path, init.method, init.body]);
      return json(200, { ok: true, message: "承認しました。" });
    }, true);
    const rows = [
      { ...pending, id: "a\\b" },
      { ...pending, id: "a%5Cb" },
    ];
    await React.act(async () => {
      root.render(React.createElement(XLinkRequestTable, { rows, api, onChanged: () => {}, allowMutations: true }));
    });
    const approveButtons = [...target.querySelectorAll("button")].filter(b => b.textContent === "承認");
    assert.equal(approveButtons.length, 2);
    assert.equal(approveButtons[0].disabled, false);
    assert.equal(approveButtons[1].disabled, true);
    await React.act(async () => { approveButtons[1].click(); });
    assert.equal(calls.length, 0);
    await React.act(async () => { approveButtons[0].click(); });
    assert.deepEqual(calls, [["/api/xid/link-requests/a%5Cb/approve", "POST", "{}"]]);
  } finally {
    if (root) await React.act(async () => root.unmount());
    dom.window.close();
    for (const k of keys) {
      if (previous[k]) Object.defineProperty(globalThis, k, previous[k]);
      else delete globalThis[k];
    }
  }
});

test("MIG-0732 U01: safeDiscordImageUrl allows only valid https URLs", () => {
  assert.equal(safeDiscordImageUrl(null), undefined);
  assert.equal(safeDiscordImageUrl("http://cdn.example.test/avatar.png"), undefined);
  assert.equal(safeDiscordImageUrl("javascript:alert(1)"), undefined);
  assert.equal(safeDiscordImageUrl("data:image/svg+xml,<svg/>"), undefined);
  assert.equal(safeDiscordImageUrl("not a url"), undefined);
  assert.equal(
    safeDiscordImageUrl("https://cdn.example.test/avatar.png"),
    "https://cdn.example.test/avatar.png",
  );
});
