// MIG-0736 U01/U02a: Hono DTO boundary, diagnostic filters, explicit security and worker monitoring reads.
import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { MemoryRouter, matchRoutes, useNavigate } from "react-router-dom";
import { JSDOM } from "jsdom";
import { AdminIntegrityResponseSchema } from "@flamenode/contracts";
import { getAdminHealth, getAdminSecurity, getAdminWorkers, getAdminIntegrity, hasCompleteHealthResults, hasCompleteIntegrityResults } from "../.test-dist/apps/ops/src/api/adminDiagnostics.js";
import { AdminHealth, AdminHealthView } from "../.test-dist/apps/ops/src/routes/admin/AdminHealth.js";
import { AdminSecurity, AdminSecurityView } from "../.test-dist/apps/ops/src/routes/admin/AdminSecurity.js";
import { AdminWorkers, AdminWorkersView } from "../.test-dist/apps/ops/src/routes/admin/AdminWorkers.js";
import { AdminIntegrity, AdminIntegrityView, integrityAuditIssueHref, integrityDirectIssueHref, IntegrityResultsPreview, summarizeIntegrityResults } from "../.test-dist/apps/ops/src/routes/admin/AdminIntegrity.js";
import { DiagnosticStatusResults, normalizeDiagnosticFilter, isRetainedDiagnosticResult, isRefreshingDiagnosticResult, isDiagnosticRequestPending } from "../.test-dist/apps/ops/src/routes/admin/DiagnosticStatusResults.js";
import { OpsLink } from "../.test-dist/apps/ops/src/components/shared/OpsLink.js";
import { OpsRoutes } from "../.test-dist/apps/ops/src/routes/router.js";

test("MIG-0736 U02: pending generation is independent of the retained result status", () => {
  for(const status of ["loading","ok","unavailable","anonymous","forbidden","notFound","unsupported"]){
    for(const key of ["a","b"])for(const refreshKey of [0,1,2]){
      for(const attempt of [null,{key:"a",refreshKey:0},{key:"a",refreshKey:1},{key:"b",refreshKey:2}]){
        assert.equal(isDiagnosticRequestPending({status},attempt,key,refreshKey),
          status==="loading"||attempt?.key!==key||attempt?.refreshKey!==refreshKey);
      }
    }
  }
});

const h = (type, props, ...children) => React.createElement(type, props, ...children);
const render = (element, path = "/admin/health") =>
  renderToStaticMarkup(h(MemoryRouter, { initialEntries: [path] }, element));
const response = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("MIG-0736: the Ops router mounts all four diagnostics behind the admin gate", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  });
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const requests = [];
  t.mock.method(globalThis, "fetch", async (path) => {
    if (path.startsWith("/api/admin-read/ops/")) requests.push(path);
    return response(503, {});
  });

  const target = document.querySelector("#root");
  for (const [path, heading, endpoints] of [
    ["/admin/health", "DB ヘルスチェック", ["/api/admin-read/ops/health"]],
    ["/admin/health/integrity", "DB 整合性チェック", []],
    ["/admin/security", "セキュリティチェック", []],
    ["/admin/workers", "バックグラウンド処理監視", ["/api/admin-read/ops/workers"]],
  ]) {
    const root = createRoot(target);
    requests.length = 0;
    let allow;
    const summary = new Promise((resolve) => { allow = resolve; });
    const api = { getSummary: () => summary };
    try {
      await React.act(async () => root.render(h(MemoryRouter, { initialEntries: [path] }, h(OpsRoutes, { api }))));
      assert.equal(target.querySelector("[data-admin-shell]"), null, path);
      assert.deepEqual(requests, [], path);
      await React.act(async () => allow({
        status: "ok",
        summary: { loggedIn: true, role: "admin", canAccessAdmin: true, canAccessManage: true },
      }));
      assert.equal(target.querySelector("[data-admin-shell] main h1")?.textContent, heading, path);
      assert.deepEqual(requests, endpoints, path);
    } finally {
      await React.act(async () => root.unmount());
    }
  }
});

const results = [
  { id: "a", label: "安全", status: "ok", count: 0, samples: [] },
  { id: "b", label: "注意", status: "warn", count: 2, samples: ["id:a", "id:b"], note: "要確認" },
  { id: "c", label: "情報", status: "info", count: 1, samples: [], note: "メモ" },
];

// The operational endpoint is a fixed five-check set; generic rows are
// reserved for component-only tests.
const operationalIds = [
  "system_settings_single_row",
  "notification_processing_stuck",
  "notification_failed_volume",
  "open_moderation_cases_overdue",
  "x_id_merge_pending_stale",
];
const operationalResults = operationalIds.map((id, i) => ({
  ...(i < 3 ? results[i] : results[0]),
  id,
  ...(i === 0 ? { count: 1 } : {}),
  ...(i > 2 ? { label: "check " + id } : {}),
}));

// Full CURRENT runHealthChecks receipt (fixture only; per-ID orchestration waits for U03).
const deepIds = [
  "system_settings_single_row",
  "primary_event_sync",
  "orphan_event_ref",
  "orphan_video_ref",
  "available_slot_with_video",
  "submitted_slot_without_video",
  "reservation_group_user_mix",
  "public_video_without_youtube_id",
  "voided_video_visible",
  "slot_duplicate_start_time",
  "like_count_drift",
  "video_statistics_columns",
  "missing_video_youtube_metadata",
  "videos_outro_comment_legacy",
  "chapter_non_chapter_marker",
  "orphan_video_member",
  "notification_processing_stuck",
  "notification_failed_volume",
  "open_moderation_cases_overdue",
  "public_api_event_flag",
  "x_id_merge_pending_stale",
  "audit_logs_retention_candidates",
];
const deepResults = deepIds.map((id, i) => ({
  ...(i === 1 ? results[1] : i === 7 ? results[2] : results[0]),
  id,
  ...(i === 0 ? { count: 1 } : {}),
  ...(i > 2 ? { label: "check " + id } : {}),
}));

// Fixed CURRENT/Hono identities, not fabricated generic IDs for a complete security run.
const securityIds = [
  "access_token_not_null",
  "rejected_xid_active",
  "unapproved_creator_videos",
  "banned_user_videos",
  "tos_not_accepted_user_videos",
  "custom_page_dangerous_html",
  "banned_user_chapters",
  "orphan_approved_xid",
  "public_api_leak",
  "notification_table_mismatch",
];
const securityResults = securityIds.map((id, i) => ({
  ...(i < 2 ? results[i] : i >= 8 ? results[2] : results[0]),
  id,
  ...(i >= 8 ? { count: 0 } : {}),
  ...(i > 2 ? { label: "check " + id } : {}),
}));


test("MIG-0736 freshness identifies only retained receipts from the active read scope", () => {
  const current = { status: "ok", data: { results: [] } };
  const other = { status: "ok", data: { results: [] } };
  for (const state of [current, other, { status: "loading" }, { status: "forbidden" }, { status: "unavailable" }]) {
    for (const attempt of [null, { key: "other", receipt: current }, { key: "active", receipt: current },
      { key: "active", receipt: { status: "unavailable" } }, { key: "active", receipt: { status: "forbidden" } }]) {
      assert.equal(isRetainedDiagnosticResult(state, attempt, "active"),
        state.status === "ok" && attempt !== null && attempt.key === "active" && attempt.receipt.status === "unavailable");
    }
  }
});

test("MIG-0736 active same-key refresh explicitly labels previous diagnostic verdicts", () => {
  for (const status of ["loading", "ok", "anonymous", "forbidden", "notFound", "unavailable", "unsupported"]) {
    for (const key of ["active", "other"]) {
      for (const previousKey of ["active", "other"]) {
        for (const refreshKey of [0, 1, 2, 3]) {
          for (const completedKey of [0, 1, 2, 3]) {
            const data = { status };
            const attempt = { key: previousKey, refreshKey: completedKey, receipt: { status: "ok" } };
            assert.equal(isRefreshingDiagnosticResult(data, attempt, key, refreshKey),
              status === "ok" && key === previousKey && refreshKey !== completedKey);
            assert.equal(isRefreshingDiagnosticResult(data, null, key, refreshKey), false);
          }
        }
      }
    }
  }
});

test("U01 health checks no-store GET, default vs deep per-check URLs, and preserves abort signal", async () => {
  const calls = [];
  const fn = async (path, init) => {
    calls.push({ path, init });
    if (path === "/api/admin-read/ops/health?deep=1") {
      return response(200, { status: "all", results: [], error: null, checkIds: deepIds });
    }
    if (path.startsWith("/api/admin-read/ops/health/checks/")) {
      const id = path.slice("/api/admin-read/ops/health/checks/".length);
      const row = deepResults.find(item => item.id === id);
      return response(200, { status: "all", results: [row], error: null });
    }
    return response(200, { status: "all", results: operationalResults, error: null });
  };
  const controller = new AbortController();
  assert.equal((await getAdminHealth(fn, false, controller.signal)).status, "ok");
  assert.equal((await getAdminHealth(fn, true, controller.signal)).status, "ok");
  assert.deepEqual(calls.map(x => x.path), [
    "/api/admin-read/ops/health",
    "/api/admin-read/ops/health?deep=1",
    ...deepIds.map(id => "/api/admin-read/ops/health/checks/" + id),
  ]);
  for (const call of calls) {
    assert.equal(call.init.signal, controller.signal);
    assert.equal(call.init.credentials, "same-origin");
    assert.equal(call.init.cache, "no-store");
  }
});

test("U01 security is idle without a D1 request; explicit run fetches validated DTO", async () => {
  let requests = 0;
  const fn = async (path) => {
    requests++;
    assert.equal(path, "/api/admin-read/ops/security?run=1");
    return response(200, { status: "all", ran: true, results: securityResults, error: null });
  };
  const idle = await getAdminSecurity(fn, false);
  assert.deepEqual(idle, { status: "ok", data: { status: "all", ran: false, results: [], error: null } });
  assert.equal(requests, 0);
  const ran = await getAdminSecurity(fn, true);
  assert.equal(ran.status, "ok");
  assert.equal(requests, 1);
});

test("U01 malformed diagnostic DTO and unsupported deep reads fail closed", async () => {
  assert.deepEqual(await getAdminHealth(async () => response(200, { status: "all", results: [{ ...results[0], status: "secret" }], error: null }), false),
    { status: "ok", data: { diagnosticError: "invalid_receipt" } });
  assert.deepEqual(await getAdminSecurity(async () => response(200, { status: "all", ran: true, results: [], error: "unexpected" }), true),
    { status: "ok", data: { diagnosticError: "invalid_receipt" } });
  // These adapters never send a status filter: each valid server response
  // must echo "all". A mismatched mode must replace the prior diagnosis.
  for (const [read, endpoint, rows] of [
    [fn => getAdminHealth(fn, false), "/api/admin-read/ops/health", operationalResults],
    [fn => getAdminSecurity(fn, true), "/api/admin-read/ops/security?run=1", securityResults],
  ]) {
    for (const status of ["all", "warn", "info", "ok"]) {
      for (const error of [null, "query_failed"]) {
        let calls = 0;
        const dto = { status, ran: true, error, results: error ? [] : rows };
        const actual = await read(async (path, init) => {
          calls++;
          assert.equal(path, endpoint);
          assert.equal(init.cache, "no-store");
          return response(200, dto);
        });
        assert.equal(calls, 1);
        if (status === "all") {
          assert.equal(actual.status, "ok");
          assert.equal(actual.data.status, "all");
          assert.equal(actual.data.error, error);
        } else {
          assert.deepEqual(actual, { status: "ok", data: { diagnosticError: "invalid_receipt" } });
        }
      }
    }
  }
  for (const status of ["warn", "info", "ok"]) {
    let calls = 0;
    assert.deepEqual(await getAdminHealth(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin-read/ops/health?deep=1");
      assert.equal(init.cache, "no-store");
      return response(200, { status, results: [], error: null, checkIds: deepIds });
    }, true), { status: "ok", data: { diagnosticError: "invalid_receipt" } });
    assert.equal(calls, 1);
  }
  assert.deepEqual(await getAdminHealth(async () => response(501, { error: "deep_unsupported" }), true),
    { status: "unsupported" });
  assert.deepEqual(await getAdminSecurity(async () => response(403, { redirect: "/dashboard" }), true),
    { status: "forbidden", redirect: "/dashboard" });
});

test("MIG-0736 direct health read distinguishes a pure deep catalog from mixed receipts", async () => {
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  const catalogs = [deepIds, [...deepIds].reverse(), [], deepIds.slice(1),
    [...deepIds.slice(1), deepIds[1]], [...deepIds.slice(1), "foreign"], null, "invalid"];
  for (const deep of [false, true]) {
    const path = "/api/admin-read/ops/health" + (deep ? "?deep=1" : "");
    const rows = deep ? deepResults : operationalResults;
    for (const [index, checkIds] of catalogs.entries()) {
      for (const resultRows of [[], rows]) {
        for (const error of [null, "query_failed"]) {
          const calls = [];
          const data = await getAdminHealth(async (actual, init) => {
            calls.push(actual);
            assert.equal(init.cache, "no-store");
            if (actual.startsWith("/api/admin-read/ops/health/checks/")) {
              const id = actual.slice("/api/admin-read/ops/health/checks/".length);
              return response(200, { status: "all", results: [deepResults.find(row => row.id === id)], error: null });
            }
            return response(200, { status: "all", results: resultRows, error, checkIds });
          }, deep);
          if (deep && index < 2 && resultRows.length === 0 && error === null) {
            assert.deepEqual(calls, [path, ...deepIds.map(id => "/api/admin-read/ops/health/checks/" + id)]);
            assert.deepEqual(data, { status: "ok", data: { status: "all", results: deepResults, error: null } });
          } else {
            assert.deepEqual(calls, [path]);
            assert.deepEqual(data, invalid);
          }
        }
      }
    }
    for (const dto of [
      { status: "all", results: rows, error: null },
      { status: "all", results: [], error: null },
      { status: "all", results: [], error: "query_failed" },
    ]) {
      const calls = [];
      const data = await getAdminHealth(async (actual) => {
        calls.push(actual);
        return response(200, dto);
      }, deep);
      assert.deepEqual(calls, [path]);
      assert.deepEqual(data, deep ? invalid : { status: "ok", data: dto });
    }
  }
});

test("U01 CURRENT status filter stays on client; security warning and INFO count are preserved", () => {
  assert.equal(normalizeDiagnosticFilter("warn"), "warn");
  assert.equal(normalizeDiagnosticFilter("unsupported"), "all");
  const html = render(h(DiagnosticStatusResults, { kind: "health", results, initialFilter: "warn", onRefresh: () => {} }));
  const dom = new JSDOM(html).window.document;
  assert.equal(dom.querySelector('button[aria-pressed="true"]')?.textContent.trim(), "WARN (1)");
  assert.equal(dom.querySelectorAll("tbody tr").length, 1);
  assert.ok(dom.querySelector("tbody").textContent.includes("注意"));
  assert.ok(!dom.querySelector("tbody").textContent.includes("安全"));
  const security = render(h(DiagnosticStatusResults, { kind: "security", results, onRefresh: () => {} }));
  assert.match(security, /セキュリティ /);
  assert.match(security, /漏洩・権限矛盾の可能性/);
  assert.equal(new JSDOM(security).window.document.querySelectorAll("tbody tr")[2].children[2].textContent, "—");
});

test("MIG-0736 review fix: access_token_not_null suppresses misleading residual note on ok/0 while preserving warn notes", () => {
  const producerNote = "OAuth トークンが残存しています。DBに平文トークンが保存されていないか確認してください。";
  const failureNote = "検査自体の実行に失敗しました。DB接続、schema適用状況、サーバーログを確認してください。";
  const cleanHtml = render(h(DiagnosticStatusResults, {
    kind: "security",
    results: [{ id: "access_token_not_null", label: "OAuth トークン残存", status: "ok", count: 0, samples: [], note: producerNote }],
    onRefresh: () => {},
  }));
  assert.ok(!cleanHtml.includes("OAuth トークンが残存しています"), "ok/0 must not display residual-token warning");
  assert.equal(new JSDOM(cleanHtml).window.document.querySelectorAll("tbody tr")[0].children[3].textContent.trim(), "—");

  const detectedHtml = render(h(DiagnosticStatusResults, {
    kind: "security",
    results: [{ id: "access_token_not_null", label: "OAuth トークン残存", status: "warn", count: 2, samples: [], note: producerNote }],
    onRefresh: () => {},
  }));
  assert.ok(detectedHtml.includes("OAuth トークンが残存しています"), "warn/count>0 must display residual-token note");

  const failedHtml = render(h(DiagnosticStatusResults, {
    kind: "security",
    results: [{ id: "access_token_not_null", label: "OAuth トークン残存", status: "warn", count: 1, samples: [], note: failureNote }],
    onRefresh: () => {},
  }));
  assert.ok(failedHtml.includes("検査自体の実行に失敗しました"), "warn inspection-failure note must be preserved");
});

test("U01 health preserves deep and integrity navigation; errors never show diagnostics", () => {
  const base = { status: "ok", data: { status: "all", results: operationalResults, error: null } };
  const html = render(h(AdminHealthView, { data: base, fullRun: false, initialFilter: "all", onRefresh: () => {} }));
  assert.match(html, /全体診断を実行/);
  assert.match(html, /href="\/admin\/health\?deep=1"/);
  assert.match(html, /href="\/admin\/health\/integrity"/);
  assert.match(html, /DB ヘルスチェック/);
  const unsupported = render(h(AdminHealthView, { data: { status: "unsupported" }, fullRun: true, initialFilter: "all", onRefresh: () => {} }));
  assert.match(unsupported, /全体診断は現在利用できません/);
  assert.doesNotMatch(unsupported, /注意/);
});

test("MIG-0736 health and security errors retain CURRENT error panel without result data", () => {
  const cases = [
    [{ status: "unavailable" }, "診断結果を取得できませんでした。"],
    [{ status: "anonymous" }, "ログインが必要です。"],
    [{ status: "forbidden" }, "閲覧権限がありません。"],
    [{ status: "notFound" }, "閲覧権限がありません。"],
  ];
  for (const [View, path, mode, rows] of [
    [AdminHealthView, "/admin/health", { fullRun: false }, operationalResults],
    [AdminSecurityView, "/admin/security?run=1", { shouldRun: true }, securityResults],
  ]) {
    const failedReceipt = { status: "ok", data: {
      status: "all", ran: true, results: rows, error: "query_failed",
    } };
    const allCases = [...cases, [failedReceipt, "診断結果を取得できませんでした。"]];
    if (View === AdminHealthView) allCases.push(
      [{ status: "unsupported" }, "全体診断は現在利用できません。"]);
    for (const [data, message] of allCases) {
      const html = render(h(View, { data, ...mode, initialFilter: "all", onRefresh: () => {} }), path);
      const dom = new JSDOM(html);
      try {
        const doc = dom.window.document;
        const panels = doc.querySelectorAll('[role="alert"]');
        assert.equal(panels.length, 1, path);
        const panel = panels[0];
        assert.equal(panel.tagName, "DIV");
        assert.equal(panel.textContent.trim(), message);
        // Read SSR's serialized style: jsdom may not parse CSS custom-property values.
        const style = panel.getAttribute("style");
        for (const declaration of [
          "margin-top:20px", "padding:12px 16px", "background:var(--bg-surface)",
          "border:1px solid var(--color-danger, #e53e3e)",
          "border-radius:var(--radius-md)", "color:var(--color-danger, #e53e3e)", "font-size:13px",
        ]) assert.ok(style?.split(";").includes(declaration), path + ": " + declaration);
        assert.equal(doc.querySelectorAll("table").length, 0);
        assert.equal(doc.querySelectorAll('nav[aria-label="状態フィルタ"]').length, 0);
        assert.doesNotMatch(html, /query_failed/);
        const retry = [...doc.querySelectorAll("button")].find(b => b.textContent.trim() === "最新状態を再チェック");
        assert.equal(Boolean(retry), data.status === "unavailable" || data === failedReceipt, path);
      } finally {
        dom.window.close();
      }
    }
  }
});


test("MIG-0736 U01: producer failure envelopes can be explicitly retried without reusing a rejected diagnosis", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const key of keys) Object.defineProperty(globalThis,key,{configurable:true,value:
      key==="IS_REACT_ACT_ENVIRONMENT"?true:key==="ResizeObserver"?class { observe() {} disconnect() {} }:dom.window[key]});
    for (const [Component,path,endpoint,rows] of [
      [AdminHealth,"/admin/health","/api/admin-read/ops/health",operationalResults],
      [AdminSecurity,"/admin/security?run=1","/api/admin-read/ops/security?run=1",securityResults],
    ]) {
      const target=dom.window.document.createElement("div");
      dom.window.document.body.append(target);
      const root=createRoot(target);
      const pending=[];
      const fetchFn=(url,init)=>new Promise(resolve=>pending.push({url,init,resolve}));
      const healthy={status:"all",ran:true,error:null,results:rows};
      const failed={...healthy,results:[],error:"PRIVATE_PROVIDER_ERROR"};
      const settle=(index,status,value)=>React.act(async()=>pending[index].resolve(response(status,value)));
      const retryButton=()=>[...target.querySelectorAll("button")].find(b=>b.textContent.trim()==="最新状態を再チェック");
      const assertFailed=()=>{
        assert.match(target.textContent,/診断結果を取得できませんでした/);
        assert.doesNotMatch(target.textContent,/PRIVATE_PROVIDER_ERROR|WARN はありません|前回取得した結果/);
        assert.equal(target.querySelector("table"),null);
        assert.ok(retryButton());
      };
      const retry=async()=>{
        const button=retryButton(),count=pending.length;
        assert.ok(button);
        await React.act(async()=>button.click());
        assert.equal(pending.length,count+1,path);
        assert.match(target.textContent,/読み込み中/);
        assert.equal(target.querySelector('[role="alert"],table'),null);
        assert.equal(retryButton(),undefined);
        assert.equal(pending[count-1].init.signal.aborted,true);
      };
      try {
        await React.act(async()=>root.render(h(MemoryRouter,{initialEntries:[path]},h(Component,{fetchFn}))));
        assert.equal(pending.length,1);
        await settle(0,200,failed);
        assertFailed();
        await retry();
        await settle(1,503,{});
        assertFailed();
        await retry();
        await settle(2,200,healthy);
        assert.ok(target.querySelector("table"));
        assert.doesNotMatch(target.textContent,/PRIVATE_PROVIDER_ERROR|診断結果を取得できませんでした/);
        // Refreshing an admitted result retains its existing freshness policy.
        await React.act(async()=>retryButton().click());
        assert.equal(pending.length,4);
        assert.ok(target.querySelector("table"));
        await settle(3,200,{...failed,results:rows});
        assertFailed();
        await retry();
        await settle(4,403,{});
        assert.match(target.textContent,/閲覧権限がありません/);
        assert.equal(target.querySelector("table"),null);
        assert.equal(retryButton(),undefined);
        assert.equal(pending.length,5);
        for(const {url,init} of pending){
          assert.equal(url,endpoint);
          assert.equal(init.method,"GET");
          assert.equal(init.cache,"no-store");
          assert.equal(init.credentials,"same-origin");
          assert.equal(init.redirect,"manual");
        }
      }finally{
        await React.act(async()=>root.unmount());
        target.remove();
      }
    }
  }finally{
    for(const [key,descriptor] of previous){
      if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];
    }
    dom.window.close();
  }
});

test("MIG-0736 operational health requires all five distinct CURRENT check identities", async () => {
  const clean = operationalResults.map(result => result.status === "warn"
    ? { ...result, status: "ok", count: 0, samples: [] } : result);
  const invalid = [
    [], clean.slice(0, 4), [clean[0]],
    [...clean.slice(0, 4), clean[0]],
    [...clean.slice(0, 4), { ...clean[4], id: "unknown" }],
    [...clean, { ...clean[4], id: "extra" }],
  ];
  const view = async (rows, initialFilter = "all") => {
    const data = await getAdminHealth(async () => response(200, {
      status: "all", results: rows, error: null,
    }), false);
    assert.equal(data.status, "ok", "the DTO is shape-valid");
    return render(h(AdminHealthView, {
      data, fullRun: false, initialFilter, onRefresh: () => {},
    }));
  };
  for (const rows of invalid) {
    const html = await view(rows);
    assert.match(html, /診断結果を取得できませんでした/);
    assert.doesNotMatch(html, /WARN はありません|状態フィルタ/);
    assert.equal(new JSDOM(html).window.document.querySelector("table"), null);
  }
  for (const rows of [clean, [...clean].reverse()]) {
    const html = await view(rows);
    assert.match(html, /WARN はありません/);
    assert.equal(new JSDOM(html).window.document.querySelectorAll("tbody tr").length, 5);
  }
  const warned = await view(operationalResults, "warn");
  assert.match(warned, /WARN 1 件/);
  assert.equal(new JSDOM(warned).window.document.querySelectorAll("tbody tr").length, 1);
});

test("MIG-0736 operational health rejects contradictory count/status even with all five IDs", async () => {
  const clean = operationalResults.map(result => result.status === "warn"
    ? { ...result, status: "ok", count: 0, samples: [] } : result);
  // The producer distinguishes the one-row invariant and the failed-volume
  // threshold (INFO at 1..19, WARN from 20) from the other count checks.
  const counts = [0, 1, 2, 19, 20, Number.MAX_SAFE_INTEGER];
  const expected = [
    ["warn", "ok", "warn", "warn", "warn", "warn"],
    ["ok", "warn", "warn", "warn", "warn", "warn"],
    ["ok", "info", "info", "info", "warn", "warn"],
    ["ok", "warn", "warn", "warn", "warn", "warn"],
    ["ok", "warn", "warn", "warn", "warn", "warn"],
  ];
  const renderReceipt = async rows => {
    const data = await getAdminHealth(async () => response(200, {
      status: "all", results: rows, error: null,
    }), false);
    return render(h(AdminHealthView, { data, fullRun: false, initialFilter: "all", onRefresh: () => {} }));
  };
  const withRow = (index, count, status) => clean.map((row, i) => i === index
    ? { ...row, count, status, samples: [] } : row);
  for (let i = 0; i < clean.length; i++) {
    for (let j = 0; j < counts.length; j++) {
      for (const status of ["ok", "warn", "info"]) {
        const html = await renderReceipt(withRow(i, counts[j], status));
        const context = clean[i].id + ":" + counts[j] + ":" + status;
        if (status === expected[i][j]) {
          assert.match(html, status === "warn" ? /WARN 1 件/ : /WARN はありません/, context);
          assert.match(html, /状態フィルタ/, context);
        } else {
          assert.match(html, /診断結果を取得できませんでした/, context);
          assert.doesNotMatch(html, /WARN はありません|状態フィルタ|<table/, context);
        }
      }
    }
    for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const html = await renderReceipt(withRow(i, count, "ok"));
      assert.match(html, /診断結果を取得できませんでした/, clean[i].id);
      assert.doesNotMatch(html, /WARN はありません|状態フィルタ|<table/, clean[i].id);
    }
  }
});

test("MIG-0736 deep diagnosis requires all CURRENT check identities and consistent results", async () => {
  const clean = deepResults.map(row => row.id === "primary_event_sync"
    ? { ...row, status: "ok", count: 0, samples: [] } : row);
  const change = (id, fields) => clean.map(row => row.id === id ? { ...row, ...fields } : row);
  const receipts = [
    { rows: [], message: /全体診断は現在利用できません/, checkIds: deepIds },
    { rows: [], message: /全体診断は現在利用できません/ },
    { rows: [results[0]], message: /診断結果を取得できませんでした/ },
    { rows: [clean[0]], message: /診断結果を取得できませんでした/ },
    { rows: operationalResults, message: /診断結果を取得できませんでした/ },
    { rows: clean.slice(0, -1), message: /診断結果を取得できませんでした/ },
    { rows: [...clean, clean[0]], message: /診断結果を取得できませんでした/ },
    { rows: [...clean.slice(0, -1), clean[0]], message: /診断結果を取得できませんでした/ },
    { rows: change("audit_logs_retention_candidates", { id: "unknown" }), message: /診断結果を取得できませんでした/ },
    { rows: change("primary_event_sync", { count: 1 }), message: /診断結果を取得できませんでした/ },
    { rows: change("system_settings_single_row", { count: 0 }), message: /診断結果を取得できませんでした/ },
    { rows: change("notification_failed_volume", { status: "info", count: 20 }), message: /診断結果を取得できませんでした/ },
    { rows: change("video_statistics_columns", { count: 1 }), message: /診断結果を取得できませんでした/ },
    { rows: change("public_video_without_youtube_id", { status: "warn" }), message: /診断結果を取得できませんでした/ },
    { rows: change("orphan_video_ref", { count: -1 }), message: /診断結果を取得できませんでした/ },
    { rows: change("orphan_video_ref", { count: 0.5 }), message: /診断結果を取得できませんでした/ },
    { rows: change("orphan_video_ref", { count: Number.MAX_SAFE_INTEGER + 1, status: "warn" }), message: /診断結果を取得できませんでした/ },
  ];
  for (const { rows, message, checkIds } of receipts) {
    const data = { status: "ok", data: { status: "all", results: rows, error: null, ...(checkIds ? { checkIds } : {}) } };
    const html = render(h(AdminHealthView, { data, fullRun: true, initialFilter: "all", onRefresh: () => {} }), "/admin/health?deep=1");
    assert.match(html, message);
    assert.doesNotMatch(html, /WARN はありません|状態フィルタ|<table/);
    if (rows.length === 0) {
      assert.doesNotMatch(html, /最新状態を再チェック/, "staged empty deep catalog is still unsupported");
    } else {
      assert.match(html, /最新状態を再チェック/, "rejected nonempty deep receipt can be retried manually");
    }
  }
  for (const { rows, warning } of [{ rows: clean, warning: false }, { rows: deepResults, warning: true }]) {
    const data = await getAdminHealth(async (path) => {
      if (path === "/api/admin-read/ops/health?deep=1") {
        return response(200, { status: "all", results: [], error: null, checkIds: deepIds });
      }
      const id = path.slice("/api/admin-read/ops/health/checks/".length);
      return response(200, { status: "all", results: [rows.find(row => row.id === id)], error: null });
    }, true);
    const html = render(h(AdminHealthView, { data, fullRun: true, initialFilter: "all", onRefresh: () => {} }), "/admin/health?deep=1");
    assert.match(html, warning ? /WARN 1 件/ : /WARN はありません/);
    assert.match(html, /安全/);
    assert.doesNotMatch(html, /全体診断は現在利用できません|診断結果を取得できませんでした/);
    const dom = new JSDOM(html);
    try {
      assert.equal(dom.window.document.querySelectorAll("tbody tr").length, 22);
    } finally {
      dom.window.close();
    }
  }
});

test("U01 security first view shows run prompt without result table", () => {
  const data = { status: "ok", data: { status: "all", ran: false, results: [], error: null } };
  const idle = render(h(AdminSecurityView, { data, shouldRun: false, initialFilter: "all", onRefresh: () => {} }), "/admin/security");
  assert.match(idle, /診断は未実行です/);
  assert.match(idle, /href="\/admin\/security\?run=1"/);
  assert.doesNotMatch(idle, /状態フィルタ/);
  const running = render(h(AdminSecurityView, { data: { status: "ok", data: { status: "all", ran: true, results: securityResults, error: null } }, shouldRun: true, initialFilter: "warn", onRefresh: () => {} }), "/admin/security?run=1");
  assert.match(running, /セキュリティ WARN 1 件/);
  assert.match(running, /注意/);
});


test("MIG-0736 security requires all ten distinct CURRENT check identities before a summary", async () => {
  const clean = securityResults.map(result => result.status === "warn"
    ? { ...result, status: "ok", count: 0, samples: [] } : result);
  const malformed = [
    [],
    clean.slice(0, 9),
    [clean[0]],
    [...clean.slice(0, 9), clean[0]],
    [...clean.slice(0, 9), { ...clean[9], id: "unregistered" }],
    [...clean, { ...clean[9], id: "extra" }],
  ];
  const view = async rows => {
    const data = await getAdminSecurity(async () => response(200, {
      status: "all", ran: true, results: rows, error: null,
    }), true);
    // These are shape-valid responses; the screen must reject incomplete
    // receipts rather than keeping an earlier successful summary.
    assert.equal(data.status, "ok");
    return render(h(AdminSecurityView, {
      data, shouldRun: true, initialFilter: "all", onRefresh: () => {},
    }), "/admin/security?run=1");
  };
  for (const rows of malformed) {
    const html = await view(rows);
    assert.match(html, /診断結果を取得できませんでした/);
    assert.doesNotMatch(html, /WARN はありません|状態フィルタ/);
    assert.equal(new JSDOM(html).window.document.querySelector("table"), null);
  }
  for (const rows of [clean, [...clean].reverse()]) {
    const html = await view(rows);
    assert.match(html, /セキュリティ WARN はありません/);
    assert.equal(new JSDOM(html).window.document.querySelectorAll("tbody tr").length, 10);
  }
  assert.match(await view(securityResults), /セキュリティ WARN 1 件/);
});


test("MIG-0736 security rejects contradictory count/status even with all ten IDs", async () => {
  const clean = securityResults.map(result => result.status === "warn"
    ? { ...result, status: "ok", count: 0, samples: [] } : result);
  const counts = [0, 1, 2, 20, Number.MAX_SAFE_INTEGER];
  const risk = [["ok"], ["warn"], ["warn"], ["warn"], ["warn"]];
  const staticOk = [["ok"], [], [], [], []];
  const staticInfo = [["info"], [], [], [], []];
  const orphan = [["ok"], ["info", "warn"], ["info"], ["info"], ["info"]];
  const expected = [risk, risk, risk, risk, risk, staticOk, risk, orphan, staticInfo, staticInfo];
  const view = async rows => {
    const data = await getAdminSecurity(async () => response(200, {
      status: "all", ran: true, results: rows, error: null,
    }), true);
    return render(h(AdminSecurityView, {
      data, shouldRun: true, initialFilter: "all", onRefresh: () => {},
    }), "/admin/security?run=1");
  };
  const withRow = (index, count, status) => clean.map((row, i) => i === index
    ? { ...row, count, status, samples: [] } : row);
  for (let i = 0; i < clean.length; i++) {
    for (let j = 0; j < counts.length; j++) {
      for (const status of ["ok", "warn", "info"]) {
        const html = await view(withRow(i, counts[j], status));
        const context = clean[i].id + ":" + counts[j] + ":" + status;
        if (expected[i][j].includes(status)) {
          assert.match(html, status === "warn" ? /セキュリティ WARN 1 件/ : /セキュリティ WARN はありません/, context);
          assert.match(html, /状態フィルタ/, context);
        } else {
          assert.match(html, /診断結果を取得できませんでした/, context);
          assert.doesNotMatch(html, /WARN はありません|状態フィルタ|<table/, context);
        }
      }
    }
    for (const count of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const html = await view(withRow(i, count, "ok"));
      assert.match(html, /診断結果を取得できませんでした/, clean[i].id);
      assert.doesNotMatch(html, /WARN はありません|状態フィルタ|<table/, clean[i].id);
    }
  }
  // Preserve the real producer's four-check group-failure receipt. In
  // particular, a failed orphan check is WARN/1, not INFO/1.
  const failedGroup = clean.map((row, i) => [3, 4, 6, 7].includes(i)
    ? { ...row, count: 1, status: "warn", samples: [],
      note: "検査自体の実行に失敗しました。DB接続、schema適用状況、サーバーログを確認してください。" }
    : row);
  assert.match(await view(failedGroup), /セキュリティ WARN 4 件/);
  assert.match(await view(withRow(7, 2, "info")), /セキュリティ WARN はありません/);
});

test("MIG-0736 security sample bounds preserve count-only and static checks", async () => {
  const fixedZero = new Set(["access_token_not_null", "custom_page_dangerous_html",
    "public_api_leak", "notification_table_mismatch"]);
  for (const [index, row] of securityResults.entries()) {
    for (const n of [0, 1, 5, 6]) {
      const rows = securityResults.map((item, i) => i === index
        ? { ...item, samples: Array.from({ length: n }, (_, k) => "sample-bound-canary:" + k) } : item);
      const data = await getAdminSecurity(async () => response(200, {
        status: "all", ran: true, results: rows, error: null,
      }), true);
      assert.equal(data.status, "ok");
      const html = render(h(AdminSecurityView, {
        data, shouldRun: true, initialFilter: "all", onRefresh: () => {},
      }), "/admin/security?run=1");
      const context = row.id + ":" + n;
      if (n <= 5 && (!fixedZero.has(row.id) || n === 0)) {
        assert.match(html, /セキュリティ WARN 1 件/, context);
        assert.match(html, /状態フィルタ/, context);
      } else {
        assert.match(html, /診断結果を取得できませんでした/, context);
        assert.doesNotMatch(html, /WARN はありません|状態フィルタ|<table|sample-bound-canary/, context);
        assert.match(html, /最新状態を再チェック/, context);
      }
    }
  }
});

test("U02a worker monitoring fetches one guarded no-store snapshot with cancellation signal", async () => {
  const calls = [];
  const controller = new AbortController();
  const fetchFn = async (path, init) => {
    calls.push({ path, init });
    return response(200, { snapshot: null, error: null });
  };
  assert.deepEqual(await getAdminWorkers(fetchFn, controller.signal), {
    status: "ok", data: { snapshot: null, error: null },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/api/admin-read/ops/workers");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.signal, controller.signal);
});

test("U02a workers rejects partial/error-leaking snapshots and keeps 401/403/404/501 fail-closed", async () => {
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  assert.deepEqual(await getAdminWorkers(async () => response(200, {
    snapshot: { operationMode: "normal" }, error: null,
  })), invalid);
  assert.deepEqual(await getAdminWorkers(async () => response(200, {
    snapshot: null, error: "database password: secret",
  })), invalid);
  assert.deepEqual(await getAdminWorkers(async () => new Response("{", {status: 200})), invalid);
  assert.deepEqual(await getAdminWorkers(async () => response(503, {})), { status: "unavailable" });
  assert.deepEqual(await getAdminWorkers(async () => { throw Error("offline"); }), { status: "unavailable" });
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await getAdminWorkers(async () => new Response("{", {status: 200}), aborted.signal),
    { status: "unavailable" });
  assert.deepEqual(await getAdminWorkers(async () => response(401, {})), { status: "anonymous" });
  assert.deepEqual(await getAdminWorkers(async () => response(403, { redirect: "/dashboard" })),
    { status: "forbidden", redirect: "/dashboard" });
  assert.deepEqual(await getAdminWorkers(async () => response(404, {})), { status: "notFound" });
  assert.deepEqual(await getAdminWorkers(async () => response(501, {})), { status: "unsupported" });
});


// Rebuild synthetic counters using the pinned producer's pipeline calculation.
// This keeps UI-only fixture variations independent of invalid receipt cases.
function withWorkerPipelines(snapshot) {
  const { notifications: n, staticRebuilds: s, youtube: y, scores: c } = snapshot;
  const estimate = (count, batch, cadence) => count <= 0 ? 0 : Math.ceil(count / batch) * cadence;
  const status = (count, minutes, warn, critical, failures = 0) =>
    failures > 0 || minutes > critical ? "critical" : count > 0 && minutes > warn ? "warn" : "ok";
  const metrics = {
    notifications: [n.pending, 8000, estimate(n.pending, 6, 1), status(n.pending, estimate(n.pending, 6, 1), 30, 120, n.failed+n.stuck+n.deadLetter)],
    static: [s.pending, 1500, estimate(s.pending, 1, 1), status(s.pending, estimate(s.pending, 1, 1), 360, 1440, s.failed+s.stuck+s.deadLetter)],
    youtube: [y.stale, 2400, estimate(y.stale, 50, 60), y.failed >= Math.max(10, Math.ceil(y.eligible*0.1)) ? "critical"
      : y.failed > 0 || y.pending > 0 || estimate(y.stale, 50, 60) > 720 ? "warn" : "ok"],
    scores: [c.stale, 3600, estimate(c.stale, 150, 60), status(c.stale, estimate(c.stale, 150, 60), 360, 1440)],
  };
  const pipelines = snapshot.pipelines.map(p => {
    const [backlog, capacityPerDay, estimatedDrainMinutes, level] = metrics[p.id];
    return { ...p, backlog, capacityPerDay, estimatedDrainMinutes, level };
  });
  const levels = [...snapshot.jobs, ...pipelines].map(row => row.level);
  const overallLevel = levels.includes("critical") ? "critical" :
    levels.includes("warn") || levels.includes("unknown") ? "warn" : "ok";
  const overallMessage = overallLevel === "critical" ? "停止・失敗・処理能力超過の可能性があります。該当項目を確認してください。" :
    overallLevel === "warn" ? "即時停止ではありませんが、遅延または未確認の項目があります。" :
    "内部記録上、バックグラウンド処理は想定範囲内です。";
  return { ...snapshot, pipelines, overallLevel, overallMessage };
}

// These fixtures model the exact producer-derived Cron fields. An active
// lease is represented by its expiry, not by exposing a private lease token.
function workerJobWithLevel(job, level, now = 1_700_000_000) {
  const warnAfter = job.jobName === "content-jobs:cleanup" ? 172800 :
    job.jobName === "fast-jobs:slot-deadline-reminders" ? 7200 : 7800;
  const success = level === "unknown" ? null : now - (level === "warn" ? warnAfter + 1 : 60);
  const failure = level === "critical" ? now - 1 : null;
  const message = {ok:"想定間隔内に成功しています。",running:"実行中です。",
    unknown:"成功履歴がありません。初回Cronまたはデプロイ状態を確認してください。",
    warn:"想定間隔を超えています。次回Cronを確認してください。",
    critical:"直近の実行が失敗しています。"}[level];
  return {...job, level, message, lastSucceededAt:success, lastFailedAt:failure,
    leaseExpiresAt:level==="running"?now+1:null,
    nextExpectedAt:success===null?null:success+job.cadenceSeconds,
    lastErrorCode:level==="critical"?"sync_failed":null};
}

function workerMonitoringFixture() {
  const emptyQueue = { pending: 1, processing: 0, failed: 2, deadLetter: 3, stuck: 0, oldestPendingAt: 1_700_000_000 };
  return withWorkerPipelines({
    generatedAt: 1_700_000_000,
    operationMode: "normal", overallLevel: "critical", overallMessage: "停止・失敗・処理能力超過の可能性があります。該当項目を確認してください。",
    jobs: [
      ["sync-jobs", "YouTube同期", "/admin/youtube-sync", 3600],
      ["fast-jobs", "通知", "/admin/notifications", 3600],
      ["content-jobs", "静的JSON", "/admin/static-builds", 3600],
      ["fast-jobs:slot-deadline-reminders", "締切", "/admin/notifications", 3600],
      ["content-jobs:cleanup", "整理", "/admin/static-builds", 86400],
    ].map(([jobName, label, detailHref, cadenceSeconds], i) =>
      workerJobWithLevel({jobName, label, detailHref, cadenceSeconds, lastStartedAt:null},
        i === 0 ? "critical" : "ok")),
    notifications: emptyQueue, staticRebuilds: { ...emptyQueue, pending: 0, failed: 0, deadLetter: 0 },
    youtube: { eligible: 1, pending: 2, stale: 0, failed: 4, oldestPendingAt: null },
    scores: { eligible: 1, stale: 0, oldestUpdatedAt: null },
    artifacts: [{ targetType: "top", generatedAt: null }],
    pipelines: [
      ["youtube", "YouTube", "/admin/youtube-sync", 2400],
      ["notifications", "通知", "/admin/notifications", 8000],
      ["static", "静的JSON", "/admin/static-builds", 1500],
      ["scores", "スコア", "/admin/static-builds", 3600],
    ].map(([id, label, detailHref, capacityPerDay], i) => ({
      id, label, detailHref, capacityPerDay, level: i === 0 ? "warn" : "ok",
      backlog: i === 0 ? 4 : 0, estimatedDrainMinutes: i === 0 ? 70 : 0, note: "stale",
    })),
    queueWakeFailures: {
      notification_available: { at: 1_700_000_000, reason: "wake_failed" },
      static_rebuild_available: null, youtube_sync_pending: null,
      youtube_playlist_sync: { at: 1_700_000_001, reason: "playlist_wake_failed" },
    },
  });
}

test("U02b Worker dashboard shows CURRENT cron, queue, pipelines, artifacts and wake failure details", () => {
  const snapshot = workerMonitoringFixture();
  const html = render(h(AdminWorkersView, {
    data: { status: "ok", data: { snapshot, error: null } }, onRefresh: () => {},
  }), "/admin/workers");
  const dom = new JSDOM(html).window.document;
  assert.match(html, /停止・失敗・処理能力超過の可能性があります。該当項目を確認してください。/);
  assert.match(html, /Queue wake 最終失敗/);
  assert.match(html, /wake_failed/);
  assert.match(html, /YouTube再生リスト同期/);
  assert.match(html, /playlist_wake_failed/);
  assert.match(html, /Cron実行状態/);
  assert.match(html, /キュー状態/);
  assert.match(html, /処理能力と滞留/);
  assert.match(html, /グローバル静的JSONの最終生成/);
  assert.match(html, /sync_failed/);
  assert.match(html, /operation_mode/);
  assert.match(html, /Cloudflare Dashboard/);
  // A finite but out-of-range Unix timestamp must never throw RangeError in SSR.
  const invalidDate = render(h(AdminWorkersView, {
    data: { status: "ok", data: { snapshot: { ...snapshot, generatedAt: Number.MAX_VALUE }, error: null } },
    onRefresh: () => {},
  }), "/admin/workers");
  // An impossible snapshot clock cannot certify the displayed job verdicts.
  assert.match(invalidDate, /監視情報の取得に失敗しました/);
  assert.doesNotMatch(invalidDate, /Cron実行状態/);
  assert.equal(dom.querySelectorAll("table").length, 3);
  assert.equal(dom.querySelectorAll('button[type="button"]').length, 1);
  assert.ok(dom.querySelector('a[href="/admin/health"]'));
  const dynamicSyncCount = [...snapshot.jobs, ...snapshot.pipelines]
    .filter(row => row.detailHref === "/admin/youtube-sync").length;
  const baselineSyncLinks = dom.querySelectorAll('a[href="/admin/youtube-sync"]').length;
  assert.equal(baselineSyncLinks, dynamicSyncCount + 1,
    "two dynamic action links plus the independent static YouTube queue link are retained");
  for (const unsafeHref of [
    "javascript:alert(1)", "https://attacker.invalid/steal",
    "//attacker.invalid/steal", "/admin/../manage",
    "/admin/youtube-sync?redirect=https://attacker.invalid",
  ]) {
    const poisoned = render(h(AdminWorkersView, {
      data: { status: "ok", data: {
        snapshot: {
          ...snapshot,
          jobs: snapshot.jobs.map((job) => ({ ...job, detailHref: unsafeHref })),
          pipelines: snapshot.pipelines.map((pipeline) => ({ ...pipeline, detailHref: unsafeHref })),
        },
        error: null,
      } },
      onRefresh: () => {},
    }), "/admin/workers");
    const links = [...new JSDOM(poisoned).window.document.querySelectorAll("a")];
    assert.equal(links.some((anchor) => anchor.getAttribute("href") === unsafeHref), false,
      "unsafe destination must not become a link: " + unsafeHref);
    assert.equal(
      links.filter((anchor) => anchor.getAttribute("href") === "/admin/youtube-sync").length,
      baselineSyncLinks - dynamicSyncCount,
      "invalid worker and pipeline links are removed but the trusted static queue link remains",
    );
  }
});

test("MIG-0736 Worker queue, pipeline and total counts preserve CURRENT numeric formatting", async () => {
  const baseline = workerMonitoringFixture();
  const formatCases = [
    [0, "0"],
    [999, "999"], [1000, "1.0k"], [1500, "1.5k"], [9999, "10.0k"],
    [10000, "10k"], [999999, "999k"], [1000000, "1.0M"],
    [1500000, "1.5M"], [10000000, "10M"], [15000000, "15M"],
  ];
  function snapshotWithCount(value) {
    return withWorkerPipelines({
      ...baseline,
      notifications: { ...baseline.notifications, pending: value, processing: value, failed: value, deadLetter: 0, stuck: value },
      staticRebuilds: { ...baseline.staticRebuilds, pending: value, failed: 0, deadLetter: 0 },
      youtube: { ...baseline.youtube, eligible: value, stale: value, failed: 0, pending: value },
      scores: { ...baseline.scores, eligible: value, stale: value },
    });
  }
  function assertRenderedCounts(data, expected) {
    const html = render(h(AdminWorkersView, { data, onRefresh: () => {} }), "/admin/workers");
    const dom = new JSDOM(html).window.document;
    const tables = dom.querySelectorAll("table");
    assert.equal(tables.length, 3);
    const queueRows = tables[1].querySelectorAll("tbody tr");
    for (const index of [1, 3, 5]) assert.equal(queueRows[0].children[index].textContent, expected);
    assert.equal(queueRows[2].children[1].textContent, expected);
    const pipelineRows = [...tables[2].querySelectorAll("tbody tr")];
    for (const row of pipelineRows) assert.equal(row.children[2].textContent, expected);
    assert.deepEqual(pipelineRows.map(row => row.children[3].textContent), ["2.4k", "8.0k", "1.5k", "3.6k"]);
    const totalLabel = [...dom.querySelectorAll("div")].find(node => node.textContent === "失敗データ");
    assert.equal(totalLabel?.nextElementSibling?.textContent, expected);
  }
  for (const [value, expected] of formatCases) {
    const snapshot = snapshotWithCount(value);
    const data = await getAdminWorkers(async () => response(200, { snapshot, error: null }));
    assert.equal(data.status, "ok");
    assertRenderedCounts(data, expected);
  }
  // Invalid SQL count receipts cannot be displayed as a reassuring zero.
  // Nonfinite values are direct-presenter tests, since JSON cannot carry them.
  for (const value of [-1, -0.1, 0.5, NaN, Infinity, -Infinity, Number.MAX_VALUE]) {
    const snapshot = { ...baseline, notifications: { ...baseline.notifications, pending: value } };
    const html = render(h(AdminWorkersView, { data: { status: "ok", data: { snapshot, error: null } },
      onRefresh: () => {} }), "/admin/workers");
    assert.match(html, /監視情報の取得に失敗しました/);
    assert.doesNotMatch(html, /Cron実行状態|処理能力と滞留/);
  }
});

test("MIG-0736 Worker monitoring requires complete identities and a consistent aggregate level", async () => {
  const baseline = workerMonitoringFixture();
  const clean = withWorkerPipelines({
    ...baseline,
    jobs: baseline.jobs.map(job => workerJobWithLevel(job, "ok", baseline.generatedAt)),
    notifications: { ...baseline.notifications, pending: 0, failed: 0, deadLetter: 0, stuck: 0 },
    youtube: { ...baseline.youtube, pending: 0, failed: 0, stale: 0 },
  });
  const show = async snapshot => {
    const data = await getAdminWorkers(async () => response(200, { snapshot, error: null }));
    return render(h(AdminWorkersView, { data, onRefresh: () => {} }), "/admin/workers");
  };
  const changeJob = (index, fields) => clean.jobs.map((row, i) => i === index ? { ...row, ...fields } : row);
  const jobLevel = (index, level) => clean.jobs.map((row,i) => i===index
    ? workerJobWithLevel(row,level,clean.generatedAt) : row);
  const changePipeline = (index, fields) => clean.pipelines.map((row, i) => i === index ? { ...row, ...fields } : row);
  // The producer emits only these grouped global target types; subsets
  // (including no history) are valid, but duplicate or foreign IDs are not.
  const artifactTypes = ["top", "list_recent", "list_popular", "events_index", "search_index"];
  const allArtifacts = artifactTypes.map((targetType, index) => ({
    targetType, generatedAt: index === 0 ? null : 1_700_000_000 + index,
  }));
  const invalid = [
    { ...clean, artifacts: [allArtifacts[0], { ...allArtifacts[0], generatedAt: 1_700_000_001 }] },
    { ...clean, artifacts: [{ targetType: "event_detail", generatedAt: null }] },
    { ...clean, artifacts: [{ targetType: "TOP", generatedAt: null }] },
    { ...clean, artifacts: [...allArtifacts, allArtifacts[0]] },
    { ...clean, queueWakeFailures: { notification_available: null, static_rebuild_available: null, youtube_sync_pending: null } },
    { ...clean, queueWakeFailures: { ...clean.queueWakeFailures, unexpected_wake_kind: null } },
    { ...clean, jobs: [] },
    { ...clean, pipelines: [] },
    ...clean.jobs.map((_, i) => ({ ...clean, jobs: clean.jobs.filter((_, j) => i !== j) })),
    ...clean.pipelines.map((_, i) => ({ ...clean, pipelines: clean.pipelines.filter((_, j) => i !== j) })),
    ...clean.jobs.map((row, i) => ({ ...clean, jobs: changeJob(i, { jobName: clean.jobs[(i + 1) % clean.jobs.length].jobName }) })),
    ...clean.pipelines.map((row, i) => ({ ...clean, pipelines: changePipeline(i, { id: clean.pipelines[(i + 1) % clean.pipelines.length].id }) })),
    { ...clean, jobs: [...clean.jobs, clean.jobs[0]] },
    { ...clean, pipelines: [...clean.pipelines, clean.pipelines[0]] },
    { ...clean, jobs: changeJob(0, { jobName: "unexpected-job" }) },
    { ...clean, pipelines: changePipeline(0, { id: "unexpected-pipeline" }) },
    { ...clean, overallLevel: "warn" },
    { ...clean, overallLevel: "critical" },
    { ...clean, overallLevel: "unknown" },
    ...["warn", "unknown", "critical"].map(level => ({ ...clean, jobs: changeJob(0, { level }) })),
    ...["warn", "critical", "running", "unknown"].map(level => ({ ...clean, pipelines: changePipeline(0, { level }) })),
    { ...baseline, overallLevel: "warn" },
    { ...clean, overallMessage: "停止・失敗・処理能力超過の可能性があります。該当項目を確認してください。" },
    { ...clean, overallMessage: "即時停止ではありませんが、遅延または未確認の項目があります。" },
    { ...baseline, overallMessage: "内部記録上、バックグラウンド処理は想定範囲内です。" },
    { ...clean, overallMessage: "" },
  ];
  for (const snapshot of invalid) {
    const html = await show(snapshot);
    assert.match(html, /監視情報の取得に失敗しました/);
    assert.doesNotMatch(html, /Cron実行状態|処理能力と滞留|内部記録上|グローバル静的JSONの最終生成/);
  }

  // Normal running Cron, optional artifact history and queue wake alert
  // are not reasons to reclassify the producer's overall level.
  for (const snapshot of [
    clean,
    { ...clean, jobs: [...clean.jobs].reverse(), pipelines: [...clean.pipelines].reverse(), artifacts: [] },
    { ...clean, artifacts: [...allArtifacts].reverse() },
    { ...clean, artifacts: [allArtifacts[1], allArtifacts[4]] },
    { ...clean, queueWakeFailures: null },
    { ...clean, queueWakeFailures: { notification_available: null, static_rebuild_available: null, youtube_sync_pending: null, youtube_playlist_sync: null } },
    { ...clean, jobs: jobLevel(0, "running") },
    { ...clean, jobs: jobLevel(0, "unknown"), overallLevel: "warn", overallMessage: "即時停止ではありませんが、遅延または未確認の項目があります。" },
    { ...clean, jobs: jobLevel(0, "warn"), overallLevel: "warn", overallMessage: "即時停止ではありませんが、遅延または未確認の項目があります。" },
    withWorkerPipelines({ ...clean, youtube: { ...clean.youtube, pending: 1 } }),
    withWorkerPipelines({ ...clean, jobs: jobLevel(0, "critical"), youtube: { ...clean.youtube, pending: 1 } }),
    baseline,
  ]) {
    const html = await show(snapshot);
    assert.match(html, /Cron実行状態/);
    assert.match(html, /処理能力と滞留/);
    // KV-unavailable (null) and an all-null four-key receipt are valid, but have no active wake failure to display.
    const hasWakeFailure = Object.values(snapshot.queueWakeFailures ?? {}).some(Boolean);
    if (hasWakeFailure) assert.match(html, /Queue wake 最終失敗/);
    else assert.doesNotMatch(html, /Queue wake 最終失敗/);
    assert.doesNotMatch(html, /監視情報の取得に失敗しました/);
  }
});

test("U02b Worker dashboard does not expose stale snapshot on denied, failed or empty read", () => {
  for (const data of [
    { status: "loading" }, { status: "anonymous" }, { status: "forbidden" },
    { status: "notFound" }, { status: "unavailable" }, { status: "unsupported" },
    { status: "ok", data: { snapshot: null, error: null } },
    { status: "ok", data: { snapshot: null, error: "query_failed" } },
  ]) {
    const html = render(h(AdminWorkersView, { data, onRefresh: () => {} }), "/admin/workers");
    assert.doesNotMatch(html, /Queue wake 最終失敗|Cron実行状態|グローバル静的JSONの最終生成/);
    assert.doesNotMatch(html, /query_failed/);
  }
  const denied = render(h(AdminWorkersView, { data: { status: "forbidden" }, onRefresh: () => {} }), "/admin/workers");
  assert.match(denied, /閲覧権限がありません/);
});


test("MIG-0736 Worker error panel preserves CURRENT presentation without stale snapshot data", () => {
  const snapshot = workerMonitoringFixture();
  const cases = [
    [{ status: "anonymous" }, "ログインが必要です。"],
    [{ status: "forbidden" }, "閲覧権限がありません。"],
    [{ status: "notFound" }, "閲覧権限がありません。"],
    [{ status: "unsupported" }, "監視機能は現在利用できません。"],
    [{ status: "unavailable" }, "監視情報の取得に失敗しました。"],
    [{ status: "ok", data: { snapshot, error: "query_failed" } }, "監視情報の取得に失敗しました。"],
    [{ status: "ok", data: { snapshot: { ...snapshot, jobs: [] }, error: null } }, "監視情報の取得に失敗しました。"],
  ];
  for (const [data, message] of cases) {
    const html = render(h(AdminWorkersView, { data, onRefresh: () => {} }), "/admin/workers");
    const dom = new JSDOM(html);
    try {
      const doc = dom.window.document;
      const panels = doc.querySelectorAll('[role="alert"]');
      assert.equal(panels.length, 1, data.status);
      const panel = panels[0];
      assert.equal(panel.tagName, "DIV");
      assert.equal(panel.textContent.trim(), message);
      const style = panel.getAttribute("style");
      for (const declaration of [
        "margin-top:18px", "padding:12px 16px",
        "border:1px solid var(--accent-danger, #dc2626)",
        "border-radius:var(--radius-md)", "color:var(--accent-danger, #991b1b)",
      ]) assert.ok(style?.split(";").includes(declaration), declaration);
      assert.equal(doc.querySelectorAll("table").length, 0);
      assert.doesNotMatch(html, /query_failed|sync_failed|wake_failed|通知が滞留しています/);
      assert.ok([...doc.querySelectorAll("button")].some(button => button.textContent.trim() === "最新状態へ更新"));
    } finally {
      dom.window.close();
    }
  }
  for (const [data, message] of [
    [{ status: "loading" }, "読み込み中…"],
    [{ status: "ok", data: { snapshot: null, error: null } }, "監視スナップショットがありません。"],
  ]) {
    const html = render(h(AdminWorkersView, { data, onRefresh: () => {} }), "/admin/workers");
    const dom = new JSDOM(html);
    try {
      assert.equal(dom.window.document.querySelectorAll('[role="alert"]').length, 0);
      assert.equal(dom.window.document.querySelector('[role="status"]')?.textContent.trim(), message);
    } finally {
      dom.window.close();
    }
  }
});


test("U02c integrity does not query D1 before explicit run; run=1 preserves unsupported status", async () => {
  let calls = 0;
  const fetchFn = async (path, init) => {
    calls++;
    assert.equal(path, "/api/admin-read/ops/integrity?run=1");
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "same-origin");
    return response(501, { error: "integrity_run_unsupported" });
  };
  assert.deepEqual(await getAdminIntegrity(fetchFn, false), { status: "ok", data: { ran: false, results: [] } });
  assert.equal(calls, 0);
  assert.deepEqual(await getAdminIntegrity(fetchFn, true), { status: "unsupported" });
  assert.equal(calls, 1);
  assert.deepEqual(await getAdminIntegrity(async () => response(200, {
    ran: true, results: [{ id: "unsafe", count: 10 }],
  }), true), { status: "ok", data: { diagnosticError: "invalid_receipt" } }); // Await the contract from MIG-0626; never infer parity.
  assert.deepEqual(await getAdminIntegrity(async () => new Response("{", { status: 200 }), true),
    { status: "ok", data: { diagnosticError: "invalid_receipt" } });
  assert.deepEqual(await getAdminIntegrity(async () => response(503, {}), true), { status: "unavailable" });
});

test("U02c integrity idle/unsupported/denied views show no fabricated check counts", () => {
  const idle = render(h(AdminIntegrityView, {
    data: { status: "ok", data: { ran: false, results: [] } }, shouldRun: false, onRefresh: () => {},
  }), "/admin/health/integrity");
  assert.match(idle, /DB整合性診断は未実行です/);
  assert.match(idle, /href="\/admin\/health\/integrity\?run=1"/);
  // T03: preserve CURRENT read-only warning and exact idle action; no result cards.
  const idleDom = new JSDOM(idle);
  try {
    const doc = idleDom.window.document;
    const card = [...doc.querySelectorAll("section.fn-card")].find(node =>
      node.querySelector("strong")?.textContent === "DB整合性診断は未実行です");
    assert.ok(card);
    const warning = card.querySelector("p.fn-muted");
    assert.equal(warning?.textContent.trim(),
      "全件走査を含む読み取り専用診断です。必要なときだけ実行してください。");
    assert.equal(warning.style.lineHeight, "1.6");
    assert.equal(warning.style.fontSize, "12px");
    assert.equal(card.querySelectorAll("a").length, 1);
    const action = card.querySelector("a");
    assert.equal(action?.getAttribute("href"), "/admin/health/integrity?run=1");
    assert.equal(action?.textContent.trim(), "DB整合性診断を実行");
    assert.equal(card.querySelectorAll("button, article").length, 0);
  } finally {
    idleDom.window.close();
  }
  assert.doesNotMatch(idle, /総検出件数|危険チェック/);
  const unavailable = render(h(AdminIntegrityView, {
    data: { status: "unsupported" }, shouldRun: true, onRefresh: () => {},
  }), "/admin/health/integrity?run=1");
  assert.match(unavailable, /DB整合性診断は現在利用できません/);
  assert.doesNotMatch(unavailable, /総検出件数|危険チェック/);
  const denied = render(h(AdminIntegrityView, {
    data: { status: "forbidden" }, shouldRun: true, onRefresh: () => {},
  }), "/admin/health/integrity?run=1");
  assert.match(denied, /閲覧権限がありません/);
});

test("MIG-0736 integrity preserves CURRENT read-only header and failure card without inventing results", () => {
  const description = "videos / video_events / video_members / slots / 派生行 / audit_logs の参照整合性を読み取り専用で確認します。初期表示では実行せず、必要なときだけ明示的に実行します。";
  const cases = [
    { shouldRun: false, data: { status: "ok", data: { ran: false, results: [] } }, message: "DB整合性診断は未実行です", role: null },
    { shouldRun: true, data: { status: "loading" }, message: "読み込み中…", role: "status" },
    { shouldRun: true, data: { status: "unavailable" }, message: "診断結果を取得できませんでした。", role: "alert" },
    { shouldRun: true, data: { status: "ok", data: { diagnosticError: "invalid_receipt" } }, message: "診断結果を取得できませんでした。", role: "alert" },
    { shouldRun: true, data: { status: "unsupported" }, message: "DB整合性診断は現在利用できません。", role: "alert" },
    { shouldRun: true, data: { status: "anonymous" }, message: "ログインが必要です。", role: "alert" },
    { shouldRun: true, data: { status: "forbidden" }, message: "閲覧権限がありません。", role: "alert" },
    { shouldRun: true, data: { status: "notFound" }, message: "閲覧権限がありません。", role: "alert" },
    { shouldRun: true, data: { status: "ok", data: { ran: false, results: [] } }, message: "診断結果を取得できませんでした。", role: "alert" },
  ];
  for (const { shouldRun, data, message, role } of cases) {
    const html = render(h(AdminIntegrityView, { data, shouldRun, onRefresh: () => {} }), "/admin/health/integrity");
    const dom = new JSDOM(html);
    try {
      const doc = dom.window.document;
      assert.equal(doc.querySelector(".fn-console-lead")?.textContent, description);
      assert.match(doc.querySelector(".fn-console-back")?.textContent ?? "", /ヘルスチェックへ/);
      assert.ok(doc.body.textContent.includes(message));
      if (role) {
        assert.ok([...doc.querySelectorAll(`[role="${role}"]`)].some(node => node.textContent.includes(message)), message);
      }
      const refresh = [...doc.querySelectorAll("button")].find(node => node.textContent.trim() === "最新状態で再チェック");
      if (shouldRun) {
        assert.ok(refresh);
        assert.equal(refresh.parentElement.style.marginTop, "16px");
        assert.equal(refresh.style.marginTop, "");
      } else {
        assert.equal(refresh, undefined);
      }
      const errorCard = doc.querySelector('.fn-card[role="alert"]');
      if (role === "alert") {
        assert.ok(errorCard);
        assert.equal(errorCard.style.marginTop, "18px");
        assert.match(errorCard.getAttribute("style") ?? "", /border-color:var\(--accent-danger\)/);
        assert.equal(errorCard.querySelector("strong")?.textContent, "エラー");
        assert.equal(errorCard.querySelector("p")?.textContent, message);
      } else {
        assert.equal(errorCard, null);
      }
      assert.doesNotMatch(doc.body.textContent, /総検出件数|危険チェック|警告チェック|確認チェック|問題なし/);
      assert.equal(doc.querySelectorAll("article, table, pre").length, 0);
    } finally {
      dom.window.close();
    }
  }
});

// T03: exercise actual mounted run/idle navigation and refresh cancellation.
// A transport ignoring AbortSignal must not resurrect a cancelled receipt.
test("MIG-0736 integrity explicit run and refresh discard obsolete receipts", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const key of keys) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
          : key === "ResizeObserver" ? class { observe() {} disconnect() {} }
          : dom.window[key],
      });
    }
    const target = dom.window.document.createElement("div");
    dom.window.document.body.append(target);
    const root = createRoot(target);
    let mounted = true;
    let navigate;
    const pending = [];
    const fetchFn = (url, init) => new Promise(resolve => pending.push({ url, init, resolve }));
    function Harness() {
      navigate = useNavigate();
      return h(AdminIntegrity, { fetchFn });
    }
    const path = "/admin/health/integrity";
    const go = async to => { await React.act(async () => { navigate(to); }); };
    const finish = async (request, status, body) => {
      await React.act(async () => { request.resolve(response(status, body)); });
    };
    const currentRequest = () => {
      const request = pending.at(-1);
      assert.ok(request);
      assert.equal(request.url, "/api/admin-read/ops/integrity?run=1");
      assert.equal(request.init.method, "GET");
      assert.equal(request.init.cache, "no-store");
      assert.equal(request.init.credentials, "same-origin");
      assert.equal(request.init.signal.aborted, false);
      return request;
    };
    const refreshButton = () => [...target.querySelectorAll("button")]
      .find(node => node.textContent.trim() === "最新状態で再チェック");
    const refresh = async () => {
      const button = refreshButton();
      assert.ok(button);
      const count = pending.length;
      await React.act(async () => { button.click(); });
      assert.equal(pending.length, count + 1);
      return currentRequest();
    };
    const assertNoResults = () => {
      assert.doesNotMatch(target.textContent, /総検出件数|危険チェック|警告チェック|確認チェック|問題なし|private-integrity-marker/);
      assert.equal(target.querySelectorAll("article, table, pre").length, 0);
    };
    const assertMessage = (role, message) => {
      assert.ok([...target.querySelectorAll(`[role="${role}"]`)]
        .some(node => node.textContent.includes(message)), message);
      assertNoResults();
    };
    const assertIdle = () => {
      assert.match(target.textContent, /DB整合性診断は未実行です/);
      assert.equal(refreshButton(), undefined);
      assert.equal(target.querySelector('[role="alert"]'), null);
      assert.doesNotMatch(target.textContent, /診断は実行されませんでした|現在利用できません|ログインが必要|閲覧権限がありません|診断結果を取得できませんでした/);
      assertNoResults();
    };
    try {
      await React.act(async () => {
        root.render(h(MemoryRouter, { initialEntries: [path] }, h(Harness)));
      });
      assert.equal(pending.length, 0);
      assertIdle();
      const action = [...target.querySelectorAll("a")]
        .find(node => node.textContent.trim() === "DB整合性診断を実行");
      assert.ok(action);
      assert.equal(action.getAttribute("href"), path + "?run=1");
      await React.act(async () => { action.click(); });
      assert.equal(pending.length, 1);
      const obsolete = currentRequest();
      assertMessage("status", "読み込み中…");

      // Browser Back and malformed duplicate run do not initiate any reads.
      await go(-1);
      assert.equal(obsolete.init.signal.aborted, true);
      assert.equal(pending.length, 1);
      assertIdle();
      await finish(obsolete, 401, {});
      assertIdle();
      await go(1);
      assert.equal(pending.length, 2);
      const duplicateObsolete = currentRequest();
      await go(path + "?run=1&run=1");
      assert.equal(duplicateObsolete.init.signal.aborted, true);
      assert.equal(pending.length, 2);
      assertIdle();
      await finish(duplicateObsolete, 501, {});
      assertIdle();
      await go(-1);
      assert.equal(pending.length, 3);
      await finish(currentRequest(), 501, {});
      assertMessage("alert", "DB整合性診断は現在利用できません。");

      // Newest explicit denial wins over older late responses, and each new
      // retry gets one cancellable GET. Never display a fabricated result.
      for (const [status, body, message] of [
        [401, {}, "ログインが必要です。"],
        [403, { redirect: "/dashboard" }, "閲覧権限がありません。"],
        [404, {}, "閲覧権限がありません。"],
        [501, {}, "DB整合性診断は現在利用できません。"],
      ]) {
        const stale = await refresh();
        assert.equal(refreshButton().disabled,true);
        const count=pending.length;
        await React.act(async()=>refreshButton().click());
        assert.equal(pending.length,count,"pending diagnostic cannot be restarted");
        await go(path);
        await go(path+"?run=1");
        const active=currentRequest();
        assert.equal(pending.length,count+1);
        assert.equal(stale.init.signal.aborted, true);
        await finish(active, status, body);
        assertMessage("alert", message);
        await finish(stale, 200, { ran: false, results: [] });
        assertMessage("alert", message);
        assert.doesNotMatch(target.textContent, /診断は実行されませんでした/);
      }
      // A fresh key rejects a shape-invalid or missing-catalog receipt with fixed error text.
      const count = pending.length;
      await go(path);
      assert.equal(pending.length, count);
      assertIdle();
      await go(path + "?run=1");
      assert.equal(pending.length, count + 1);
      await finish(currentRequest(), 200, { ran: true, results: [{ id: "private-integrity-marker" }] });
      assertMessage("alert", "診断結果を取得できませんでした。");
      await finish(await refresh(), 200, { ran: false, results: [] });
      assertMessage("alert", "診断結果を取得できませんでした。");
      const malformed = await refresh();
      await React.act(async () => { malformed.resolve(new Response("{", { status: 200 })); });
      assertMessage("alert", "診断結果を取得できませんでした。");
      await finish(await refresh(), 503, {});
      assertMessage("alert", "診断結果を取得できませんでした。");

      const departing = await refresh();
      await React.act(async () => root.unmount());
      mounted = false;
      assert.equal(departing.init.signal.aborted, true);
      await finish(departing, 501, {});
      assert.equal(target.textContent, "");
    } finally {
      if (mounted) await React.act(async () => root.unmount());
      target.remove();
    }
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});

// CURRENT Next page searchParams represents repeated query keys as arrays.
test("MIG-0736 diagnostic route query parity: duplicate keys never opt in or select a filter", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const key of keys) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        // jsdom has no layout observer; TableScroll needs only its lifecycle.
        value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
          : key === "ResizeObserver" ? class { observe() {} disconnect() {} }
          : dom.window[key],
      });
    }
    async function check(Component, path, expectedRequests, expectedText, filter) {
      const calls = [];
      const target = dom.window.document.createElement("div");
      dom.window.document.body.append(target);
      const root = createRoot(target);
      const fetchFn = async (url) => {
        calls.push(url);
        if (url.includes("/integrity")) return response(501, { error: "unsupported" });
        const security = url.includes("/security");
        if (url === "/api/admin-read/ops/health?deep=1") {
          return response(200, { status: "all", results: [], error: null, checkIds: deepIds });
        }
        if (url.startsWith("/api/admin-read/ops/health/checks/")) {
          const id = url.slice("/api/admin-read/ops/health/checks/".length);
          return response(200, { status: "all", results: [deepResults.find(row => row.id === id)], error: null });
        }
        return response(200, { status: "all", results: security ? securityResults : operationalResults, error: null, ...(security ? { ran: true } : {}) });
      };
      try {
        await React.act(async () => {
          root.render(h(MemoryRouter, { initialEntries: [path] }, h(Component, { fetchFn })));
        });
        assert.deepEqual(calls, expectedRequests, path);
        assert.match(target.textContent, expectedText, path);
        if (filter) assert.equal(target.querySelector('button[aria-pressed="true"]')?.textContent.trim(), filter, path);
      } finally {
        await React.act(async () => root.unmount());
        target.remove();
      }
    }
    const deepPaths = ["/api/admin-read/ops/health?deep=1", ...deepIds.map(id => "/api/admin-read/ops/health/checks/" + id)];
    await check(AdminHealth, "/admin/health?deep=1&deep=0&run=1&run=1&status=warn&status=ok",
      ["/api/admin-read/ops/health"], /運用チェック/, "すべて (5)");
    await check(AdminHealth, "/admin/health?deep=1&deep=1&run=1&status=warn",
      deepPaths, /全体診断/, "WARN (1)");
    await check(AdminHealth, "/admin/health?deep=1&run=1&run=0",
      deepPaths, /全体診断/);
    for (const duplicate of ["run=1&run=0", "run=1&run=1", "run=0&run=1"]) {
      await check(AdminSecurity, "/admin/security?" + duplicate, [], /セキュリティ診断は未実行です/);
      await check(AdminIntegrity, "/admin/health/integrity?" + duplicate, [], /DB整合性診断は未実行です/);
    }
    await check(AdminSecurity, "/admin/security?run=1&status=warn&status=ok",
      ["/api/admin-read/ops/security?run=1"], /セキュリティ WARN 1 件/, "すべて (10)");
    await check(AdminSecurity, "/admin/security?run=1&status=warn",
      ["/api/admin-read/ops/security?run=1"], /セキュリティ WARN 1 件/, "WARN (1)");
    await check(AdminIntegrity, "/admin/health/integrity?run=1",
      ["/api/admin-read/ops/integrity?run=1"], /DB整合性診断は現在利用できません/);
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});

// U01: route reuse must not resurrect a response from an earlier explicit run.
test("MIG-0736 diagnostic history rejects obsolete run receipts and filter-only navigation does not fetch", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const key of keys) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
          : key === "ResizeObserver" ? class { observe() {} disconnect() {} }
          : dom.window[key],
      });
    }
    for (const scenario of [
      {
        Component: AdminHealth, path: "/admin/health", flag: "deep",
        runUrl: "/api/admin-read/ops/health?deep=1",
        idleUrl: "/api/admin-read/ops/health",
      },
      {
        Component: AdminSecurity, path: "/admin/security", flag: "run",
        runUrl: "/api/admin-read/ops/security?run=1",
        idleText: /セキュリティ診断は未実行です/,
      },
    ]) {
      const { Component, path, flag, runUrl, idleUrl, idleText } = scenario;
      const target = dom.window.document.createElement("div");
      dom.window.document.body.append(target);
      const root = createRoot(target);
      const pending = [];
      let deepRunRows = deepResults;
      const fetchFn = (url, init) => {
        if (url.startsWith("/api/admin-read/ops/health/checks/")) {
          const id = url.slice("/api/admin-read/ops/health/checks/".length);
          const row = deepRunRows.find(item => item.id === id);
          return Promise.resolve(response(200, { status: "all", error: null, results: [row] }));
        }
        return new Promise(resolve => {
          pending.push({ url, signal: init.signal, resolve });
        });
      };
      let navigate;
      function Harness() {
        navigate = useNavigate();
        return h(Component, { fetchFn });
      }
      const runPath = path + "?" + flag + "=1";
      const go = async to => {
        await React.act(async () => { navigate(to); });
      };
      const finish = async (request, label) => {
        const rows = (idleUrl ? request.url === idleUrl ? operationalResults : deepResults : securityResults).map((result, i) =>
          i === 0 ? { ...result, label: label + " OK" } : i === 1 ? { ...result, label } : result);
        if (request.url === "/api/admin-read/ops/health?deep=1") {
          deepRunRows = rows;
          await React.act(async () => {
            request.resolve(response(200, { status: "all", error: null, results: [], checkIds: deepIds }));
          });
          return;
        }
        await React.act(async () => {
          request.resolve(response(200, {
            status: "all",
            ran: true,
            error: null,
            results: rows,
          }));
        });
      };
      const activeFilter = () => target.querySelector('button[aria-pressed="true"]')?.textContent.trim();
      try {
        await React.act(async () => {
          root.render(h(MemoryRouter, { initialEntries: [runPath] }, h(Harness)));
        });
        assert.equal(pending.length, 1, path);
        const obsolete = pending[0];
        assert.equal(obsolete.url, runUrl, path);

        await go(runPath + "&" + flag + "=1");
        assert.equal(obsolete.signal.aborted, true, path);
        if (idleUrl) {
          assert.equal(pending.length, 2, path);
          assert.equal(pending[1].url, idleUrl, path);
          await finish(pending[1], "operational-current");
          assert.match(target.textContent, /operational-current/, path);
        } else {
          assert.equal(pending.length, 1, path);
          assert.match(target.textContent, idleText, path);
          assert.equal(target.querySelector("table"), null, path);
        }

        // Back returns to the same component instance, but starts a new run.
        await go(-1);
        assert.equal(pending.length, idleUrl ? 3 : 2, path);
        const current = pending.at(-1);
        assert.equal(current.url, runUrl, path);
        assert.doesNotMatch(target.textContent, /operational-current/, path);
        await finish(current, "new-run-WARN");
        assert.match(target.textContent, /new-run-WARN/, path);
        assert.equal(activeFilter(), idleUrl ? "すべて (22)" : "すべて (10)", path);

        // The transport deliberately ignores abort and resolves the first run late.
        await finish(obsolete, "obsolete-private-result");
        assert.doesNotMatch(target.textContent, /obsolete-private-result/, path);
        assert.match(target.textContent, /new-run-WARN/, path);

        const count = pending.length;
        await go(runPath + "&status=warn");
        assert.equal(activeFilter(), "WARN (1)", path);
        assert.equal(target.querySelectorAll("tbody tr").length, 1, path);
        assert.doesNotMatch(target.textContent, /new-run-WARN OK/, path);
        await go(-1);
        assert.equal(activeFilter(), idleUrl ? "すべて (22)" : "すべて (10)", path);
        assert.equal(target.querySelectorAll("tbody tr").length, idleUrl ? 22 : 10, path);
        await go(1);
        assert.equal(activeFilter(), "WARN (1)", path);
        assert.equal(pending.length, count, path);

        // T01/T04: click the actual filter controls, not just URL-derived state.
        // Filtering is local; the global summary/counts remain unchanged.
        const completeRows = idleUrl ? deepResults : securityResults;
        const filterCases = [
          ["all", "すべて"], ["warn", "WARN"], ["info", "INFO"], ["ok", "OK"],
        ];
        const chooseFilter = async (index, rows) => {
          const [status, label] = filterCases[index];
          const expected = status === "all" ? rows : rows.filter(row => row.status === status);
          const nav = target.querySelector('nav[aria-label="状態フィルタ"]');
          assert.ok(nav, path);
          const filterButtons = [...nav.querySelectorAll("button")];
          assert.equal(filterButtons.length, 4, path);
          const button = filterButtons[index];
          assert.equal(button.textContent.trim(), label + " (" + expected.length + ")", path);
          const before = pending.length;
          await React.act(async () => { button.click(); });
          assert.equal(pending.length, before, path);
          assert.equal(activeFilter(), label + " (" + expected.length + ")", path);
          assert.equal(nav.querySelectorAll('button[aria-pressed="true"]').length, 1, path);
          const shown = [...target.querySelectorAll("tbody tr")];
          assert.equal(shown.length, Math.max(expected.length, 1), path);
          if (expected.length === 0) {
            assert.equal(shown[0].cells.length, 1, path);
            assert.equal(shown[0].cells[0].colSpan, 4, path);
            assert.equal(shown[0].textContent.trim(), "フィルタ条件に該当する項目はありません。", path);
          } else {
            assert.deepEqual(shown.map(row => row.cells[1].textContent.trim()),
              expected.map(row => row.status.toUpperCase()), path);
          }
        };
        for (const index of [0, 2, 3, 1]) {
          await chooseFilter(index, completeRows);
          assert.match(target.querySelector('[role="status"]').textContent, /WARN 1 件/, path);
        }
        assert.equal(pending.length, count, path);

        // A fresh complete result can resolve the only warning while WARN is
        // selected. Preserve the selection, report zero rows honestly and
        // allow the user to inspect the remaining OK/INFO rows without refetch.
        const clickRefresh = async () => {
          const button = [...target.querySelectorAll("button")]
            .find(node => node.textContent.trim() === "最新状態を再チェック");
          assert.ok(button, path);
          const before = pending.length;
          await React.act(async () => { button.click(); });
          assert.equal(pending.length, before + 1, path);
          assert.equal(pending.at(-1).url, runUrl, path);
          return pending.at(-1);
        };
        const cleanRows = completeRows.map((row, i) => i === 1
          ? { ...row, status: "ok", count: 0, samples: [] }
          : i === 0 ? { ...row, label: "clean-private-marker" } : row);
        const clean = await clickRefresh();
        if (clean.url === "/api/admin-read/ops/health?deep=1") {
          deepRunRows = cleanRows;
          await React.act(async () => {
            clean.resolve(response(200, { status: "all", error: null, results: [], checkIds: deepIds }));
          });
        } else {
          await React.act(async () => {
            clean.resolve(response(200, { status: "all", ran: true, error: null, results: cleanRows }));
          });
        }
        assert.equal(activeFilter(), "WARN (0)", path);
        assert.match(target.querySelector('[role="status"]').textContent, /WARN はありません/, path);
        await chooseFilter(1, cleanRows);
        await chooseFilter(3, cleanRows);
        assert.match(target.querySelector("tbody").textContent, /clean-private-marker/, path);
        await chooseFilter(2, cleanRows);
        await chooseFilter(1, cleanRows);
        // Restore the warning on another genuine refresh; no filter reset.
        await finish(await clickRefresh(), "new-run-WARN");
        assert.equal(activeFilter(), "WARN (1)", path);
        assert.match(target.querySelector("tbody").textContent, /new-run-WARN/, path);
        assert.doesNotMatch(target.textContent, /clean-private-marker/, path);

        // Same-key refresh must not retain prior admin results after denial.
        const beforeDenial = pending.length;
        const refresh = [...target.querySelectorAll("button")]
          .find(button => button.textContent.trim() === "最新状態を再チェック");
        assert.ok(refresh, path);
        await React.act(async () => { refresh.click(); });
        assert.equal(pending.length, beforeDenial + 1, path);
        assert.equal(pending.at(-1).url, runUrl, path);
        await React.act(async () => {
          pending.at(-1).resolve(response(403, { redirect: "/dashboard" }));
        });
        assert.match(target.textContent, /閲覧権限がありません/, path);
        assert.doesNotMatch(target.textContent, /new-run-WARN|obsolete-private-result/, path);
        assert.equal(target.querySelector("table"), null, path);

        if (idleUrl) {
          // Return to the operational view after the deep-run denial. A
          // shape-valid partial operational refresh must clear the old table.
          await go(path);
          const fresh = pending.at(-1);
          assert.equal(fresh.url, idleUrl, path);
          assert.notEqual(fresh, current, path);
          await finish(fresh, "full-operational-before-partial");
          assert.match(target.textContent, /full-operational-before-partial/, path);
          const retry = [...target.querySelectorAll("button")]
            .find(button => button.textContent.trim() === "最新状態を再チェック");
          assert.ok(retry, path);
          await React.act(async () => { retry.click(); });
          assert.notEqual(pending.at(-1), fresh, path);
          assert.equal(pending.at(-1).url, idleUrl, path);
          await React.act(async () => {
            pending.at(-1).resolve(response(200, {
              status: "all", error: null, results: [operationalResults[0]],
            }));
          });
          assert.match(target.textContent, /診断結果を取得できませんでした/, path);
          assert.doesNotMatch(target.textContent, /WARN はありません|full-operational-before-partial/, path);
          assert.equal(target.querySelector("table"), null, path);

          // Recover on a fresh operational read, then reject a complete receipt
          // whose positive stuck count claims OK. Neither the old summary nor
          // the contradictory new receipt may survive a refresh.
          await go(runPath);
          await go(path);
          const freshComplete = pending.at(-1);
          assert.equal(freshComplete.url, idleUrl, path);
          await finish(freshComplete, "full-operational-before-contradiction");
          assert.match(target.textContent, /full-operational-before-contradiction/, path);
          const retryComplete = [...target.querySelectorAll("button")]
            .find(button => button.textContent.trim() === "最新状態を再チェック");
          assert.ok(retryComplete, path);
          await React.act(async () => { retryComplete.click(); });
          assert.notEqual(pending.at(-1), freshComplete, path);
          assert.equal(pending.at(-1).url, idleUrl, path);
          await React.act(async () => {
            pending.at(-1).resolve(response(200, {
              status: "all", error: null,
              results: operationalResults.map((row, i) => i === 1 ? { ...row, status: "ok" } : row),
            }));
          });
          assert.match(target.textContent, /診断結果を取得できませんでした/, path);
          assert.doesNotMatch(target.textContent, /WARN はありません|full-operational-before-contradiction/, path);
          assert.equal(target.querySelector("table"), null, path);
        } else {
          // Re-enter after the denial, then prove a shape-valid partial refresh
          // replaces (rather than retains) the previous full diagnostic.
          await go(runPath + "&run=1");
          assert.match(target.textContent, idleText, path);
          await go(-1);
          const fresh = pending.at(-1);
          assert.notEqual(fresh, current);
          await finish(fresh, "full-before-partial");
          assert.match(target.textContent, /full-before-partial/, path);
          const retry = [...target.querySelectorAll("button")]
            .find(button => button.textContent.trim() === "最新状態を再チェック");
          assert.ok(retry);
          await React.act(async () => { retry.click(); });
          assert.notEqual(pending.at(-1), fresh);
          await React.act(async () => {
            pending.at(-1).resolve(response(200, {
              status: "all", ran: true, error: null, results: [securityResults[0]],
            }));
          });
          assert.match(target.textContent, /診断結果を取得できませんでした/);
          assert.doesNotMatch(target.textContent, /WARN はありません|full-before-partial/);
          assert.equal(target.querySelector("table"), null);

          // Recover via explicit re-entry, then reject a full receipt with
          // a positive risk count mislabeled OK on a same-key refresh.
          await go(runPath + "&run=1");
          assert.match(target.textContent, idleText, path);
          await go(-1);
          const freshComplete = pending.at(-1);
          assert.notEqual(freshComplete, fresh);
          await finish(freshComplete, "full-security-before-contradiction");
          assert.match(target.textContent, /full-security-before-contradiction/, path);
          const retryComplete = [...target.querySelectorAll("button")]
            .find(button => button.textContent.trim() === "最新状態を再チェック");
          assert.ok(retryComplete, path);
          await React.act(async () => { retryComplete.click(); });
          assert.notEqual(pending.at(-1), freshComplete, path);
          assert.equal(pending.at(-1).url, runUrl, path);
          await React.act(async () => {
            pending.at(-1).resolve(response(200, {
              status: "all", ran: true, error: null,
              results: securityResults.map((row, i) => i === 1 ? { ...row, status: "ok" } : row),
            }));
          });
          assert.match(target.textContent, /診断結果を取得できませんでした/, path);
          assert.doesNotMatch(target.textContent, /WARN はありません|full-security-before-contradiction/, path);
          assert.equal(target.querySelector("table"), null, path);
        }
      } finally {
        await React.act(async () => root.unmount());
        target.remove();
      }
    }
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});


// Exercise the mounted refresh controller, rather than just handing a denial
// to AdminWorkersView. The transport deliberately ignores cancellation.
test("MIG-0736 Worker refresh rejects late receipts after authority loss", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const key of keys) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
          : key === "ResizeObserver" ? class { observe() {} disconnect() {} }
          : dom.window[key],
      });
    }
    const target = dom.window.document.createElement("div");
    dom.window.document.body.append(target);
    const root = createRoot(target);
    const pending = [];
    const fetchFn = (url, init) => new Promise(resolve => {
      pending.push({ url, init, resolve });
    });
    const refresh = async () => {
      const button = [...target.querySelectorAll("button")]
        .find(node => node.textContent.trim() === "最新状態へ更新");
      assert.ok(button, "refresh remains available");
      const count = pending.length;
      await React.act(async () => { button.click(); });
      assert.equal(pending.length, count + 1);
      const request = pending.at(-1);
      assert.equal(request.url, "/api/admin-read/ops/workers");
      assert.equal(request.init.method, "GET");
      assert.equal(request.init.cache, "no-store");
      assert.equal(request.init.credentials, "same-origin");
      assert.equal(request.init.signal.aborted, false);
      return request;
    };
    // Provider changes still cancel obsolete work; duplicate user refreshes do not.
    const rotate = async () => {
      const count=pending.length;
      const button=[...target.querySelectorAll("button")].find(node=>node.textContent.trim()==="最新状態へ更新");
      assert.ok(button?.disabled);
      await React.act(async()=>button.click());
      assert.equal(pending.length,count);
      await React.act(async()=>root.render(h(MemoryRouter,{initialEntries:["/admin/workers"]},
        h(AdminWorkers,{fetchFn:(url,init)=>fetchFn(url,init)}))));
      assert.equal(pending.length,count+1);
      return pending.at(-1);
    };
    const finish = async (request, status, body) => {
      await React.act(async () => { request.resolve(response(status, body)); });
    };
    const snapshot = label => ({ ...workerMonitoringFixture(), operationMode: label });
    const show = async (request, label) => {
      await finish(request, 200, { snapshot: snapshot(label), error: null });
      assert.ok(target.textContent.includes(label), label);
      assert.equal(target.querySelectorAll("table").length, 3);
    };
    const assertNoSnapshot = (message, prior, late) => {
      assert.ok([...target.querySelectorAll('[role="alert"]')]
        .some(node => node.textContent.trim() === message), message);
      assert.equal(target.querySelectorAll("table").length, 0);
      for (const marker of [prior, late, "Queue wake 最終失敗", "sync_failed", "wake_failed"]) {
        assert.equal(target.textContent.includes(marker), false, marker);
      }
    };
    try {
      await React.act(async () => {
        root.render(h(MemoryRouter, { initialEntries: ["/admin/workers"] }, h(AdminWorkers, { fetchFn })));
      });
      assert.equal(pending.length, 1);
      assert.match(target.textContent, /読み込み中/);
      assert.equal([...target.querySelectorAll("button")].find(b=>b.textContent.trim()==="最新状態へ更新").disabled,true);
      assert.equal(target.querySelectorAll("table").length, 0);
      await show(pending[0], "private-worker-0");
      const cases = [
        [401, {}, "ログインが必要です。"],
        [403, { redirect: "/dashboard" }, "閲覧権限がありません。"],
        [404, {}, "閲覧権限がありません。"],
        [501, {}, "監視機能は現在利用できません。"],
      ];
      for (const [i, [status, body, message]] of cases.entries()) {
        const prior = "private-worker-" + i;
        const late = "obsolete-worker-" + i;
        const obsolete = await refresh();
        const current = await rotate();
        assert.equal(obsolete.init.signal.aborted, true);
        await finish(current, status, body);
        assertNoSnapshot(message, prior, late);
        // Even a complete, well-formed older response must not restore tables.
        await finish(obsolete, 200, { snapshot: snapshot(late), error: null });
        assertNoSnapshot(message, prior, late);
        await show(await refresh(), "private-worker-" + (i + 1));
      }
      // A shape-valid but incomplete current snapshot must also clear old data.
      const obsolete = await refresh();
      const current = await rotate();
      assert.equal(obsolete.init.signal.aborted, true);
      await finish(current, 200, {
        snapshot: { ...snapshot("incomplete-worker"), jobs: [] }, error: null,
      });
      assertNoSnapshot("監視情報の取得に失敗しました。", "private-worker-4", "incomplete-worker");
      await finish(obsolete, 200, { snapshot: snapshot("obsolete-incomplete"), error: null });
      assertNoSnapshot("監視情報の取得に失敗しました。", "private-worker-4", "obsolete-incomplete");
      await show(await refresh(), "recovered-worker");
      // While the new GET is pending the retained snapshot is not a fresh verdict.
      const pendingRefresh = await refresh();
      assert.match(target.querySelector('[role="status"][aria-busy="true"]').textContent, /最新の判定ではありません/);
      assert.ok(target.textContent.includes("recovered-worker"));
      // A transient failure retains the last successful same-key snapshot.
      await finish(pendingRefresh, 503, {});
      assert.equal(target.querySelector('[role="status"][aria-busy="true"]'), null);
      assert.ok(target.textContent.includes("recovered-worker"));
      assert.match(target.textContent, /前回取得した結果を表示しています/);
      assert.equal(target.querySelectorAll("table").length, 3);
      // But a successful HTTP receipt whose DTO or JSON is invalid must clear
      // it. An older successful read cannot replace the rejected receipt.
      for (const [i, invalidResponse] of [
        response(200, { snapshot: { operationMode: "normal" }, error: null }),
        response(200, { snapshot: null, error: "database password: secret" }),
        new Response("{", { status: 200 }),
      ].entries()) {
        const prior = i === 0 ? "recovered-worker" : "valid-worker-" + (i - 1);
        const late = "invalid-late-worker-" + i;
        const older = await refresh();
        const latest = await rotate();
        assert.equal(older.init.signal.aborted, true);
        await React.act(async () => { latest.resolve(invalidResponse); });
        assertNoSnapshot("監視情報の取得に失敗しました。", prior, late);
        assert.doesNotMatch(target.textContent, /database password|secret/);
        await finish(older, 200, { snapshot: snapshot(late), error: null });
        assertNoSnapshot("監視情報の取得に失敗しました。", prior, late);
        await show(await refresh(), "valid-worker-" + i);
        assert.doesNotMatch(target.textContent, /前回取得した結果を表示しています/);
      }
      // An admitted empty snapshot is also retained and must be labeled.
      await finish(await refresh(), 200, { snapshot: null, error: null });
      assert.match(target.textContent, /監視スナップショットがありません/);
      const emptyRefresh = await refresh();
      assert.match(target.querySelector('[role="status"][aria-busy="true"]').textContent, /最新の判定ではありません/);
      await finish(emptyRefresh, 503, {});
      assert.match(target.textContent, /前回取得した結果を表示しています/);
      assert.equal(target.querySelector('[role="status"][aria-busy="true"]'), null);
      // Unmount aborts the outstanding request as well.
      const departing = await refresh();
      await React.act(async () => root.unmount());
      assert.equal(departing.init.signal.aborted, true);
      await finish(departing, 200, { snapshot: snapshot("after-unmount"), error: null });
      assert.equal(target.textContent, "");
    } finally {
      // unmount() is harmless after the successful explicit unmount above.
      await React.act(async () => root.unmount());
      target.remove();
    }
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});


test("MIG-0736 Worker detail links are bound to their CURRENT job and pipeline identity", async () => {
  const baseline = workerMonitoringFixture();
  const destinations = ["/admin/notifications", "/admin/static-builds", "/admin/youtube-sync"];
  const renderSnapshot = async snapshot => {
    const data = await getAdminWorkers(async () => response(200, { snapshot, error: null }));
    assert.equal(data.status, "ok");
    const html = render(h(AdminWorkersView, { data, onRefresh: () => {} }), "/admin/workers");
    return new JSDOM(html);
  };
  // Exercise every valid pair, every other allowlisted destination for that
  // identity, and malformed paths through the actual validated read + view.
  for (const [collection, tableIndex] of [["jobs", 0], ["pipelines", 2]]) {
    for (const [index, row] of baseline[collection].entries()) {
      for (const href of [...destinations, "", "/admin/health", "https://attacker.invalid/"]) {
        const snapshot = {
          ...baseline,
          [collection]: baseline[collection].map((item, i) => i === index ? { ...item, detailHref: href } : item),
        };
        const dom = await renderSnapshot(snapshot);
        try {
          const tables = dom.window.document.querySelectorAll("table");
          assert.equal(tables.length, 3, "a bad detail destination does not discard the valid monitor data");
          for (const [key, otherTable] of [["jobs", 0], ["pipelines", 2]]) {
            const rows = tables[otherTable].querySelectorAll("tbody tr");
            assert.equal(rows.length, baseline[key].length);
            for (const [i, expected] of baseline[key].entries()) {
              const changed = key === collection && i === index;
              const cell = rows[i].lastElementChild;
              const anchor = cell.querySelector("a");
              const context = [key, i, href].join(":");
              if (changed && href !== row.detailHref) {
                assert.equal(anchor === null, true, context);
                assert.equal(cell.textContent, "—", context);
              } else {
                assert.equal(anchor?.getAttribute("href"), expected.detailHref, context);
                assert.equal(anchor?.textContent, key === "jobs" ? "詳細" : "管理", context);
              }
            }
          }
          const queueLinks = [...tables[1].querySelectorAll("tbody tr td:last-child a")];
          assert.deepEqual(queueLinks.map(a => a.getAttribute("href")), destinations);
        } finally {
          dom.window.close();
        }
      }
    }
  }
});

// Map canonical multi-step per-check URLs to valid 200 DTOs for transport-level tests.
function validDiagnosticTransportDto(url, fallbackDto) {
  if (url === "/api/admin-read/ops/health?deep=1") {
    return { status: "all", results: [], error: null, checkIds: deepIds };
  }
  if (url.startsWith("/api/admin-read/ops/health/checks/")) {
    const id = url.slice("/api/admin-read/ops/health/checks/".length);
    return { status: "all", results: [deepResults.find(row => row.id === id)], error: null };
  }
  if (url === "/api/admin-read/ops/integrity?run=1") {
    return { ran: false, results: [], checkIds: integrityCandidateIds };
  }
  if (url.startsWith("/api/admin-read/ops/integrity/")) {
    const id = url.slice("/api/admin-read/ops/integrity/".length);
    return { ran: true, results: id.startsWith("staff_") ? [] : [integrityCandidateRow(id, 0)] };
  }
  return fallbackDto;
}

test("MIG-0736 diagnostic transport refuses unexpected 2xx, redirected and non-JSON receipts before reading their bodies", async () => {
  const cases = [
    [(fn, signal) => getAdminHealth(fn, false, signal), { status: "all", results, error: null }, 1],
    [(fn, signal) => getAdminHealth(fn, true, signal), { status: "all", results: [], error: null, checkIds: deepIds }, 1 + deepIds.length],
    [(fn, signal) => getAdminSecurity(fn, true, signal), { status: "all", ran: true, results: securityResults, error: null }, 1],
    [(fn, signal) => getAdminWorkers(fn, signal), { snapshot: workerMonitoringFixture(), error: null }, 1],
    [(fn, signal) => getAdminIntegrity(fn, true, signal), { ran: false, results: [], checkIds: integrityCandidateIds }, 1 + integrityCandidateIds.length],
  ];
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  for (const [read, dto, expectedValidCalls] of cases) {
    for (const mime of ["application/json", "Application/JSON; charset=utf-8", "application/json ; charset=UTF-8"]) {
      let calls = 0;
      const result = await read(async (url, init) => {
        calls++;
        assert.equal(init.redirect, "manual");
        assert.equal(init.method, "GET");
        assert.equal(init.cache, "no-store");
        assert.equal(init.credentials, "same-origin");
        return new Response(JSON.stringify(validDiagnosticTransportDto(url, dto)), { status: 200, headers: { "content-type": mime } });
      });
      assert.equal(result.status, "ok");
      assert.equal(result.data.diagnosticError, undefined, "valid JSON must not yield the local invalid marker");
      assert.equal(calls, expectedValidCalls);
    }
    const denied = [
      ...[undefined, "text/plain", "text/html", "application/problem+json", "application/jsonp", "application/json, text/html"].map(mime => ({
        status: 200, headers: new Headers(mime === undefined ? {} : { "content-type": mime }),
      })),
      ...[200, 401, 403, 404, 501, 503].map(status => ({ status, redirected: true, headers: new Headers({ "content-type": "application/json" }) })),
      // Only 200 is a complete receipt, including for otherwise valid JSON.
      // Exhaust the entire other-2xx range; even empty/partial success must
      // replace old diagnostics and must not attempt body parsing.
      ...Array.from({ length: 99 }, (_, i) => ({ status: 201 + i, headers: new Headers({ "content-type": "application/json" }) })),
      ...[301, 302, 303, 304, 307, 308].map(status => ({ status, headers: new Headers() })),
      { status: 0, type: "opaqueredirect", headers: new Headers() },
    ];
    for (const receipt of denied) {
      let calls = 0, bodyReads = 0;
      assert.deepEqual(await read(async (_, init) => {
        calls++;
        assert.equal(init.redirect, "manual");
        return { ...receipt, json: async () => { bodyReads++; return dto; } };
      }), invalid);
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0);
    }
    const before = new AbortController();
    before.abort();
    let called = 0;
    assert.deepEqual(await read(async () => { called++; return response(200, dto); }, before.signal), { status: "unavailable" });
    assert.equal(called, 0);
    for (const redirected of [true, false]) {
      const controller = new AbortController();
      assert.deepEqual(await read(async () => {
        controller.abort();
        return { status: 200, redirected, headers: new Headers({ "content-type": "text/html" }), json: async () => dto };
      }, controller.signal), { status: "unavailable" });
    }
    assert.deepEqual(await read(async () => response(503, {})), { status: "unavailable" });
    assert.deepEqual(await read(async () => response(401, {})), { status: "anonymous" });
    assert.deepEqual(await read(async () => response(403, { redirect: "/dashboard" })), { status: "forbidden", redirect: "/dashboard" });
    assert.deepEqual(await read(async () => response(501, {})), { status: "unsupported" });
  }
});

test("MIG-0736 diagnostic transport requires a complete singleton JSON media type", async () => {
  const cases = [
    [(fn) => getAdminHealth(fn, false), { status: "all", results: operationalResults, error: null }, 1],
    [(fn) => getAdminHealth(fn, true), { status: "all", results: [], error: null, checkIds: deepIds }, 1 + deepIds.length],
    [(fn) => getAdminSecurity(fn, true), { status: "all", ran: true, results: securityResults, error: null }, 1],
    [(fn) => getAdminWorkers(fn), { snapshot: workerMonitoringFixture(), error: null }, 1],
    [(fn) => getAdminIntegrity(fn, true), { ran: false, results: [], checkIds: integrityCandidateIds }, 1 + integrityCandidateIds.length],
  ];
  const validTypes = [
    "application/json", "Application/JSON; charset=UTF-8",
    "application/json ; charset=utf-8", 'application/json; note="a,b;c"',
    'application/json; charset="utf-8"; version=2',
  ];
  const invalidTypes = [
    "application/json;", "application/json; charset", "application/json; charset=",
    'application/json; note="unfinished', "application/json; charset=utf-8, text/html",
    "application/json; charset=utf-8, application/json",
  ];
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  for (const [read, dto, expectedValidCalls] of cases) {
    for (const mime of validTypes) {
      let calls = 0, decoded = 0;
      const receipt = await read(async (url) => {
        calls++;
        return { status: 200, ok: true, type: "basic", redirected: false,
          headers: new Headers({ "content-type": mime }),
          json: async () => { decoded++; return validDiagnosticTransportDto(url, dto); } };
      });
      assert.equal(receipt.status, "ok");
      assert.equal(receipt.data.diagnosticError, undefined);
      assert.equal(calls, expectedValidCalls);
      assert.equal(decoded, expectedValidCalls);
    }
    const malformed = invalidTypes.map(mime => new Headers({ "content-type": mime }));
    const combined = new Headers();
    combined.append("content-type", "application/json; charset=utf-8");
    combined.append("content-type", "application/json");
    malformed.push(combined);
    for (const headers of malformed) {
      let calls = 0, decoded = 0;
      assert.deepEqual(await read(async () => {
        calls++;
        return { status: 200, ok: true, type: "basic", redirected: false, headers,
          json: async () => { decoded++; return dto; } };
      }), invalid);
      assert.equal(calls, 1);
      assert.equal(decoded, 0);
    }
  }
});

test("MIG-0736 U01/U02: a ranged HTTP 200 invalidates rather than retains a previous diagnosis", async () => {
  const cases = [
    [(fn, signal) => getAdminHealth(fn, false, signal), { status: "all", results: operationalResults, error: null }],
    [(fn, signal) => getAdminHealth(fn, true, signal), { status: "all", results: [], error: null, checkIds: deepIds }],
    [(fn, signal) => getAdminSecurity(fn, true, signal), { status: "all", ran: true, results: securityResults, error: null }],
    [(fn, signal) => getAdminWorkers(fn, signal), { snapshot: workerMonitoringFixture(), error: null }],
    [(fn, signal) => getAdminIntegrity(fn, true, signal), { ran: false, results: [], checkIds: integrityCandidateIds }],
  ];
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  for (const [read, dto] of cases) {
    for (const range of ["", "bytes 0-9/100", "bytes 0-9/10", "items 0-4/5", "invalid"]) {
      let calls = 0, decoded = 0;
      assert.deepEqual(await read(async (_url, init) => {
        calls++;
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "manual");
        assert.equal(init.cache, "no-store");
        return { status: 200, ok: true, type: "basic", redirected: false,
          headers: new Headers({ "content-type": "application/json", "content-range": range }),
          json: async () => { decoded++; return dto; } };
      }), invalid);
      assert.equal(calls, 1);
      assert.equal(decoded, 0);
    }
    for (const mime of ["application/json", "Application/JSON; charset=UTF-8", "application/json ; charset=utf-8"]) {
      const result = await read(async (url) => new Response(JSON.stringify(validDiagnosticTransportDto(url, dto)), {
        status: 200, headers: { "content-type": mime },
      }));
      assert.equal(result.status, "ok");
      assert.equal(result.data.diagnosticError, undefined);
    }
    for (const [status, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"], [501, "unsupported"], [503, "unavailable"]]) {
      assert.deepEqual(await read(async () => new Response("{}", {
        status, headers: { "content-type": "application/json", "content-range": "invalid" },
      })), { status: expected });
    }
    const controller = new AbortController();
    let decoded = 0;
    assert.deepEqual(await read(async () => ({
      status: 200, ok: true, headers: { get(name) {
        if (name === "content-type") return "application/json";
        controller.abort(); return "bytes 0-9/10";
      } }, json: async () => { decoded++; return dto; }
    }), controller.signal), { status: "unavailable" });
    assert.equal(decoded, 0);
  }
});

test("MIG-0736 U01/U02a security and worker reads reject catalog fields before schema projection", async () => {
  const cases = [
    [(fn, signal) => getAdminSecurity(fn, true, signal), "/api/admin-read/ops/security?run=1",
      { status: "all", ran: true, results: securityResults, error: null }],
    [(fn, signal) => getAdminWorkers(fn, signal), "/api/admin-read/ops/workers",
      { snapshot: workerMonitoringFixture(), error: null }],
  ];
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  for (const [read, path, dto] of cases) {
    const controller = new AbortController();
    for (const checkIds of [null, false, "", 0, {}, [], deepIds, ["unknown"], [...deepIds, deepIds[0]]]) {
      let calls = 0;
      const result = await read(async (input, init) => {
        calls++;
        assert.equal(input, path);
        assert.equal(init.signal, controller.signal);
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "manual");
        assert.equal(init.cache, "no-store");
        return response(200, { ...dto, checkIds });
      }, controller.signal);
      assert.deepEqual(result, invalid);
      assert.equal(calls, 1);
    }
    const valid = await read(async () => response(200, dto));
    assert.equal(valid.status, "ok");
    assert.equal(valid.data.diagnosticError, undefined);
    assert.deepEqual(await read(async () => response(403, {})), { status: "forbidden" });
  }
});

test("MIG-0736 invalid successful diagnostic receipt is distinct from transient transport failure", async () => {
  for (const read of [
    (fn, signal) => getAdminHealth(fn, false, signal),
    (fn, signal) => getAdminHealth(fn, true, signal),
    (fn, signal) => getAdminSecurity(fn, true, signal),
  ]) {
    const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
    for (const fn of [
      async () => response(200, { status: "all", ran: true, error: null }),
      async () => response(200, { status: "all", ran: true, error: null,
        results: [{ ...results[0], count: "0" }] }),
      async () => response(200, { status: "all", ran: true, error: null,
        results: [{ ...results[0], status: "unexpected" }] }),
      async () => new Response("{", { status: 200 }),
      async () => new Response(new ReadableStream({ start(controller) {
        controller.error(new Error("incomplete receipt"));
      } }), { status: 200 }),
    ]) assert.deepEqual(await read(fn), invalid);
    assert.deepEqual(await read(async () => response(503, {})), { status: "unavailable" });
    assert.deepEqual(await read(async () => { throw new Error("offline"); }), { status: "unavailable" });
    assert.deepEqual(await read(async () => new Response("{", { status: 401 })), { status: "anonymous" });
    assert.deepEqual(await read(async () => new Response("{", { status: 403 })), { status: "forbidden" });
    assert.deepEqual(await read(async () => response(404, {})), { status: "notFound" });
    assert.deepEqual(await read(async () => response(501, {})), { status: "unsupported" });
    const controller = new AbortController();
    assert.deepEqual(await read(async () => {
      controller.abort();
      return new Response("{", { status: 200 });
    }, controller.signal), { status: "unavailable" });
  }
});

test("MIG-0736 invalid successful receipt replaces old diagnosis and explicit same-key retry recovers", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  try {
    for (const key of keys) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
          : key === "ResizeObserver" ? class { observe() {} disconnect() {} }
          : dom.window[key],
      });
    }
    for (const [Component, path, endpoint, rows] of [
      [AdminHealth, "/admin/health", "/api/admin-read/ops/health", operationalResults],
      [AdminSecurity, "/admin/security?run=1", "/api/admin-read/ops/security?run=1", securityResults],
    ]) {
      const target = dom.window.document.createElement("div");
      dom.window.document.body.append(target);
      const root = createRoot(target);
      const pending = [];
      const fetchFn = (url, init) => new Promise((resolve, reject) => {
        pending.push({ url, init, resolve, reject });
      });
      const healthy = label => ({
        status: "all", ran: true, error: null,
        results: rows.map((row, index) => ({
          ...row, ...(row.status === "warn" ? { status: "ok", count: 0, samples: [] } : {}),
          ...(index === 0 ? { label } : {}),
        })),
      });
      const finish = async (request, value) => {
        await React.act(async () => { request.resolve(value); });
      };
      const confirmHealthy = label => {
        assert.ok(target.textContent.includes(label), path);
        assert.match(target.textContent, /WARN はありません/, path);
        assert.ok(target.querySelector("table"), path);
      };
      const retry = async () => {
        const button = [...target.querySelectorAll("button")]
          .find(element => element.textContent.trim() === "最新状態を再チェック");
        assert.ok(button, path);
        const count = pending.length;
        await React.act(async () => button.click());
        assert.equal(pending.length, count + 1, path);
        const request = pending.at(-1);
        assert.equal(request.url, endpoint, path);
        assert.equal(request.init.method, "GET");
        assert.equal(request.init.credentials, "same-origin");
        assert.equal(request.init.cache, "no-store");
        assert.equal(request.init.redirect, "manual");
        return request;
      };
      try {
        await React.act(async () => root.render(h(MemoryRouter, { initialEntries: [path] }, h(Component, { fetchFn }))));
        assert.equal(pending.length, 1, path);
        assert.equal(pending[0].url, endpoint);
        await finish(pending[0], response(503, {}));
        assert.match(target.textContent, /診断結果を取得できませんでした/, path);
        assert.equal(target.querySelector("table"), null, path);
        assert.doesNotMatch(target.textContent, /前回取得した結果を表示しています/, path);
        await finish(await retry(), response(200, healthy("fresh-receipt-0")));
        confirmHealthy("fresh-receipt-0");
        const invalidReceipts = [
          () => response(200, { status: "all", ran: true, error: null }),
          () => new Response(null, { status: 204 }),
          () => response(201, healthy("invalid-private")),
          () => response(206, healthy("invalid-private")),
          ...["", "bytes 0-9/100", "bytes 0-9/10"].map(range =>
            () => new Response(JSON.stringify(healthy("invalid-private")), { status: 200,
              headers: { "content-type": "application/json", "content-range": range } })),
          () => new Response(JSON.stringify(healthy("invalid-private")), { status: 200, headers: { "content-type": "text/html" } }),
          () => ({ status: 0, type: "opaqueredirect", headers: new Headers(), json: async () => healthy("invalid-private") }),
          () => ({ status: 200, redirected: true, headers: new Headers({ "content-type": "application/json" }), json: async () => healthy("invalid-private") }),
          () => ({ status: 403, redirected: true, headers: new Headers(), json: async () => ({ redirect: "/dashboard" }) }),
          () => ({ status: 0, ok: false, type: "opaque", headers: new Headers(), json: async () => healthy("invalid-private") }),
          () => ({ status: 401, ok: false, type: "error", headers: new Headers(), json: async () => ({ redirect: "/dashboard" }) }),
          () => ({ status: 200, ok: false, type: "basic", headers: new Headers({"content-type":"application/json"}), json: async () => healthy("invalid-private") }),
          () => ({ status: 503, ok: true, type: "basic", headers: new Headers(), json: async () => healthy("invalid-private") }),
          () => new Response("{", { status: 200 }),
          () => new Response(new ReadableStream({ start(controller) {
            controller.error(new Error("provider-only-marker"));
          } }), { status: 200 }),
          () => response(200, { ...healthy("invalid-private"), results: [
            { ...rows[0], count: "0" }, ...rows.slice(1),
          ] }),
          // Correct row identities alone cannot establish a fresh receipt
          // for an API response that echoes a different request mode.
          ...["warn", "info", "ok"].map(status =>
            () => response(200, { ...healthy("invalid-private"), status })),
          ...(Component === AdminHealth ? [[], deepIds, ["foreign"], null].map(checkIds =>
            () => response(200, { ...healthy("invalid-private"), checkIds })) : []),
          // Schema-valid receipts which fail the existing completeness rules.
          () => { const dto = healthy("invalid-private"); return response(200, {
            ...dto, results: dto.results.slice(0, -1),
          }); },
          () => { const dto = healthy("invalid-private"); return response(200, {
            ...dto, results: [...dto.results.slice(0, -1), dto.results[0]],
          }); },
          () => { const dto = healthy("invalid-private"); return response(200, {
            ...dto, results: [{ ...dto.results[0], count: -1 }, ...dto.results.slice(1)],
          }); },
          () => { const dto = healthy("invalid-private"); return response(200, {
            ...dto, results: [{ ...dto.results[0], status: "warn" }, ...dto.results.slice(1)],
          }); },
          ...(Component === AdminSecurity ? [() => response(200, {
            ...healthy("invalid-private"), ran: false,
          })] : []),
        ];
        for (const [index, invalid] of invalidReceipts.entries()) {
          const request = await retry();
          const afterRequest = pending.length;
          await finish(request, invalid());
          assert.equal(pending.length, afterRequest, path + ": no automatic retry");
          assert.match(target.textContent, /診断結果を取得できませんでした/, path);
          assert.doesNotMatch(target.textContent, /WARN はありません|fresh-receipt-|provider-only-marker|invalid-private/, path);
          assert.equal(target.querySelector("table"), null, path);
          const next = "fresh-receipt-" + (index + 1);
          await finish(await retry(), response(200, healthy(next)));
          confirmHealthy(next);
        }
        // Real transient failures preserve the last successful same-key receipt.
        await finish(await retry(), response(503, {}));
        confirmHealthy("fresh-receipt-" + invalidReceipts.length);
        assert.match(target.textContent, /前回取得した結果を表示しています/, path);
        const offline = await retry();
        await React.act(async () => offline.reject(new Error("offline")));
        confirmHealthy("fresh-receipt-" + invalidReceipts.length);
        assert.match(target.textContent, /前回取得した結果を表示しています/, path);
        // Repeated manual refresh is blocked; a new provider still retires the old request.
        const obsolete = await retry();
        assert.match(target.querySelector('[role="status"][aria-busy="true"]').textContent, /最新の判定ではありません/);
        const count=pending.length;
        const pendingButton=[...target.querySelectorAll("button")].find(b=>b.textContent.trim()==="最新状態を再チェック");
        assert.ok(pendingButton?.disabled);
        await React.act(async()=>pendingButton.click());
        assert.equal(pending.length,count,path);
        await React.act(async()=>root.render(h(MemoryRouter,{initialEntries:[path]},
          h(Component,{fetchFn:(url,init)=>fetchFn(url,init)}))));
        assert.equal(pending.length,count+1,path);
        const current=pending.at(-1);
        assert.equal(obsolete.init.signal.aborted, true);
        await finish(current, response(200, healthy("fresh-after-race")));
        assert.equal(target.querySelector('[role="status"][aria-busy="true"]'), null);
        await finish(obsolete, response(503, {}));
        confirmHealthy("fresh-after-race");
        assert.doesNotMatch(target.textContent, /前回取得した結果を表示しています/, path);
        // Denial clears the prior receipt and never offers the invalid-receipt retry.
        await finish(await retry(), new Response("{", { status: 403 }));
        assert.match(target.textContent, /閲覧権限がありません/, path);
        assert.doesNotMatch(target.textContent, /fresh-after-race|WARN はありません|最新状態を再チェック|前回取得した結果を表示しています/, path);
        assert.equal(target.querySelector("table"), null, path);
      } finally {
        await React.act(async () => root.unmount());
        target.remove();
      }
    }
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});

test("U03a staged deep-health collector requires exact catalog and serial same-ID receipts", async () => {
  const catalog = { status: "all", error: null, results: [], checkIds: deepIds.slice().reverse() };
  const paths = ["/api/admin-read/ops/health?deep=1", ...deepIds.map(id => "/api/admin-read/ops/health/checks/" + id)];
  const valid = row => ({ status: "all", error: null, results: [row] });
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  const controller = new AbortController();
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const collect = await getAdminHealth(async (path, init) => {
    const index = calls.length;
    calls.push(path);
    assert.equal(init.signal, controller.signal);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    active++;
    maxActive = Math.max(maxActive, active);
    await Promise.resolve();
    active--;
    return response(200, index === 0 ? catalog : valid(deepResults[index - 1]));
  }, true, controller.signal);
  assert.deepEqual(calls, paths);
  assert.equal(maxActive, 1);
  assert.deepEqual(collect, { status: "ok", data: { status: "all", error: null, results: deepResults } });
  for (const bad of [
    { ...catalog, checkIds: undefined }, { ...catalog, checkIds: [] },
    { ...catalog, checkIds: deepIds.slice(1) },
    { ...catalog, checkIds: [...deepIds.slice(1), deepIds[1]] },
    { ...catalog, checkIds: [...deepIds.slice(1), "../security?run=1"] },
    { ...catalog, checkIds: [...deepIds, "unexpected"] },
    { ...catalog, results: [deepResults[0]] },
    { ...catalog, error: "query_failed" }, { ...catalog, status: "warn" },
  ]) {
    let count = 0;
    assert.deepEqual(await getAdminHealth(async path => {
      count++;
      assert.equal(path, paths[0]);
      return response(200, bad);
    }, true), invalid);
    assert.equal(count, 1, "no check may run from a rejected catalog");
  }
  for (const [status, expected] of [
    [401, { status: "anonymous" }], [403, { status: "forbidden" }],
    [404, { status: "notFound" }], [501, { status: "unsupported" }],
    [503, { status: "unavailable" }],
  ]) {
    for (const index of [0, 1, 12, 22]) {
      const called = [];
      const result = await getAdminHealth(async path => {
        const i = called.length;
        called.push(path);
        return i === index ? response(status, {}) : response(200, i === 0 ? catalog : valid(deepResults[i - 1]));
      }, true);
      assert.deepEqual(result, expected);
      assert.deepEqual(called, paths.slice(0, index + 1));
    }
  }
  for (const index of [1, 12, 22]) {
    const row = deepResults[index - 1];
    for (const makeBad of [
      () => response(200, valid({ ...row, id: "wrong" })),
      () => response(200, { ...valid(row), results: [] }),
      () => response(200, { ...valid(row), results: [row, row] }),
      () => response(200, valid({ ...row, count: -1 })),
      () => response(200, { ...valid(row), error: "query_failed" }),
      () => response(200, { ...valid(row), status: "warn" }),
      // A selected check must not masquerade as a catalog, even if the
      // current Zod schema would strip its unexpected checkIds property.
      ...[[], [row.id], deepIds, ["foreign"], null, "invalid"].map(checkIds =>
        () => response(200, { ...valid(row), checkIds })),
      () => new Response("{", { status: 200 }),
    ]) {
      const called = [];
      const result = await getAdminHealth(async path => {
        const i = called.length;
        called.push(path);
        return i === index ? makeBad() : response(200, i === 0 ? catalog : valid(deepResults[i - 1]));
      }, true);
      assert.deepEqual(result, invalid);
      assert.deepEqual(called, paths.slice(0, index + 1), "no later fetch after malformed receipt");
    }
  }
  for (const index of [0, 1, 12, 22]) {
    for (const bad of [{type:"opaque",status:200,ok:true},{type:"error",status:401,ok:false},
      {type:"basic",status:200,ok:false},{type:"basic",status:503,ok:true}]) {
      let reads=0;
      const called=[];
      const actual=await getAdminHealth(async path=>{
        const i=called.length;called.push(path);
        return i===index?{...bad,redirected:false,headers:new Headers({"content-type":"application/json"}),
          json:async()=>{reads++;return i===0?catalog:valid(deepResults[i-1])}}
          :response(200,i===0?catalog:valid(deepResults[i-1]));
      }, true);
      assert.deepEqual(actual,invalid);
      assert.deepEqual(called,paths.slice(0,index+1));
      assert.equal(reads,0);
    }
  }
  for (const index of [0, 1, 12, 22]) {
    for (const range of ["", "bytes 0-9/100", "bytes 0-9/10", "invalid"]) {
      let reads = 0;
      const called = [];
      const actual = await getAdminHealth(async path => {
        const i = called.length; called.push(path);
        const dto = i === 0 ? catalog : valid(deepResults[i - 1]);
        return i === index ? { status: 200, ok: true, headers: new Headers({
          "content-type": "application/json", "content-range": range,
        }), json: async () => { reads++; return dto; } } : response(200, dto);
      }, true);
      assert.deepEqual(actual, invalid);
      assert.deepEqual(called, paths.slice(0, index + 1));
      assert.equal(reads, 0);
    }
  }
  for (const stopAt of [-1, 0, 1, 12, 22]) {
    const aborted = new AbortController();
    const called = [];
    if (stopAt === -1) aborted.abort();
    const result = await getAdminHealth(async path => {
      const i = called.length;
      called.push(path);
      if (i === stopAt) aborted.abort();
      return response(200, i === 0 ? catalog : valid(deepResults[i - 1]));
    }, true, aborted.signal);
    assert.deepEqual(result, { status: "unavailable" });
    assert.deepEqual(called, paths.slice(0, stopAt + 1));
  }
});

// Independent fixture inventory transcribed from pinned #505 producers.
// The area groups and severity groups intentionally use a different layout
// from the adapter registry, so a mismatch is exercised on all 36 identities.
const integrityFixtureAreas = {
  "videos": [
    "videos_primary_event_missing_event",
    "videos_primary_event_not_in_video_events",
    "videos_creator_x_missing",
    "videos_invalid_visibility_status"
  ],
  "events": [
    "events_invalid_visibility_status",
    "events_public_api_non_public"
  ],
  "video_events": [
    "video_events_orphan_video",
    "video_events_orphan_event",
    "video_events_duplicate"
  ],
  "video_members": [
    "video_members_orphan_video",
    "video_members_x_user_missing",
    "video_members_invalid_edit_grant",
    "video_members_private_display_risk"
  ],
  "slots": [
    "slots_orphan_event",
    "slots_orphan_video",
    "slots_submitted_without_video",
    "slots_available_with_video",
    "slots_available_with_reservation_metadata",
    "slots_group_mixed_status",
    "slots_reserved_without_owner",
    "slots_group_mixed_owner",
    "slots_group_mixed_x_identity",
    "slots_submitted_group_mixed_video",
    "slots_duplicate_start_time"
  ],
  "derived rows": [
    "derived_missing_youtube_metadata",
    "derived_orphan_youtube_metadata"
  ],
  "audit_logs": [
    "audit_videos_orphan",
    "audit_events_orphan",
    "audit_x_users_orphan"
  ],
  "event_staff": [
    "staff_missing_subject_ids",
    "staff_custom_without_keys",
    "staff_non_custom_with_custom_json",
    "staff_owner_missing_permissions",
    "staff_manager_has_dangerous_permissions",
    "staff_custom_json_invalid",
    "staff_duplicate_x_per_event"
  ]
};
const integrityFixtureSeverities = {
  "danger": [
    "videos_primary_event_missing_event",
    "videos_creator_x_missing",
    "videos_invalid_visibility_status",
    "events_invalid_visibility_status",
    "events_public_api_non_public",
    "video_events_orphan_video",
    "video_events_orphan_event",
    "video_members_orphan_video",
    "video_members_invalid_edit_grant",
    "slots_orphan_event",
    "slots_orphan_video",
    "slots_submitted_without_video",
    "slots_available_with_reservation_metadata",
    "slots_group_mixed_status",
    "slots_reserved_without_owner",
    "slots_group_mixed_x_identity",
    "slots_submitted_group_mixed_video",
    "staff_missing_subject_ids",
    "staff_owner_missing_permissions",
    "staff_duplicate_x_per_event"
  ],
  "warning": [
    "videos_primary_event_not_in_video_events",
    "video_members_x_user_missing",
    "slots_available_with_video",
    "slots_group_mixed_owner",
    "slots_duplicate_start_time",
    "derived_missing_youtube_metadata",
    "derived_orphan_youtube_metadata",
    "staff_custom_without_keys",
    "staff_manager_has_dangerous_permissions",
    "staff_custom_json_invalid"
  ],
  "info": [
    "video_events_duplicate",
    "video_members_private_display_risk",
    "audit_videos_orphan",
    "audit_events_orphan",
    "audit_x_users_orphan",
    "staff_non_custom_with_custom_json"
  ]
};
const expectedIntegrityMetadata = id => ({
  area: Object.keys(integrityFixtureAreas).find(area => integrityFixtureAreas[area].includes(id)),
  severity: Object.keys(integrityFixtureSeverities).find(severity => integrityFixtureSeverities[severity].includes(id)),
});

test("U03b staged integrity collector preserves zero-finding omission and exact selected receipts", async () => {
  const ids = [
    "videos_primary_event_missing_event",
    "videos_primary_event_not_in_video_events",
    "videos_creator_x_missing",
    "videos_invalid_visibility_status",
    "events_invalid_visibility_status",
    "events_public_api_non_public",
    "video_events_orphan_video",
    "video_events_orphan_event",
    "video_events_duplicate",
    "video_members_orphan_video",
    "video_members_x_user_missing",
    "video_members_invalid_edit_grant",
    "video_members_private_display_risk",
    "slots_orphan_event",
    "slots_orphan_video",
    "slots_submitted_without_video",
    "slots_available_with_video",
    "slots_available_with_reservation_metadata",
    "slots_group_mixed_status",
    "slots_reserved_without_owner",
    "slots_group_mixed_owner",
    "slots_group_mixed_x_identity",
    "slots_submitted_group_mixed_video",
    "slots_duplicate_start_time",
    "derived_missing_youtube_metadata",
    "derived_orphan_youtube_metadata",
    "audit_videos_orphan",
    "audit_events_orphan",
    "audit_x_users_orphan",
    "staff_missing_subject_ids",
    "staff_custom_without_keys",
    "staff_non_custom_with_custom_json",
    "staff_owner_missing_permissions",
    "staff_manager_has_dangerous_permissions",
    "staff_custom_json_invalid",
    "staff_duplicate_x_per_event"
  ];
  const optional = id => id.startsWith("staff_");
  const sampleLimit = id => id === "slots_duplicate_start_time" ? 5 : 50;
  const makeRow = (id, count) => ({
    id, title: "fixture", ...expectedIntegrityMetadata(id),
    description: "fixture", count, recommendation: "fixture",
    issues: Array.from({ length: Math.min(count, sampleLimit(id)) }, (_, i) => ({
      id: String(i), title: "sample", description: "fixture",
    })),
    moreCount: count - Math.min(count, sampleLimit(id)),
  });
  const catalog = { ran: false, results: [], checkIds: ids.slice().reverse() };
  const paths = ["/api/admin-read/ops/integrity?run=1", ...ids.map(id => "/api/admin-read/ops/integrity/" + id)];
  const receipt = rows => ({ ran: true, results: rows });
  const cleanRows = ids.map(id => optional(id) ? [] : [makeRow(id, 0)]);
  const dirtyRows = ids.map(id => [makeRow(id, sampleLimit(id) + 1)]);
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  const controller = new AbortController();
  for (const rowSets of [cleanRows, dirtyRows]) {
    const called = [];
    let active = 0, maxActive = 0;
    const actual = await getAdminIntegrity(async (path, init) => {
      const i = called.length;
      called.push(path);
      assert.equal(init.signal, controller.signal);
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      active++; maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active--;
      return response(200, i === 0 ? catalog : receipt(rowSets[i - 1]));
    }, true, controller.signal);
    assert.deepEqual(called, paths);
    assert.equal(maxActive, 1);
    assert.deepEqual(actual, { status: "ok", data: receipt(rowSets.flat()) });
  }
  // Mixed healthy/dirty staff results and nonzero base rows are never synthesized.
  const mixed = dirtyRows.map((rows, i) => i % 2 ? cleanRows[i] : rows);
  const run = async (override, signal, rows = dirtyRows) => {
    const called = [];
    const result = await getAdminIntegrity(async (path, init) => {
      const i = called.length;
      called.push(path);
      return override?.(i, init) ?? response(200, i === 0 ? catalog : receipt(rows[i - 1]));
    }, true, signal);
    return { called, result };
  };
  assert.deepEqual(await run(undefined, undefined, mixed), {
    called: paths, result: { status: "ok", data: receipt(mixed.flat()) },
  });
  for (const bad of [
    { ...catalog, checkIds: undefined }, { ...catalog, checkIds: [] },
    { ...catalog, checkIds: ids.slice(1) },
    { ...catalog, checkIds: [...ids.slice(1), ids[1]] },
    { ...catalog, checkIds: [...ids.slice(1), "../security?run=1"] },
    { ...catalog, checkIds: [...ids, "unknown"] },
    { ...catalog, results: [dirtyRows[0][0]] }, { ...catalog, ran: true },
  ]) {
    assert.deepEqual(await run(i => i === 0 ? response(200, bad) : undefined), {
      called: paths.slice(0, 1), result: invalid,
    });
  }
  for (const [index, id] of ids.entries()) {
    const step = index + 1;
    const row = dirtyRows[index][0];
    const missing = await run(i => i === step ? response(200, receipt([])) : undefined);
    assert.deepEqual(missing, optional(id) ? {
      called: paths, result: { status: "ok", data: receipt(dirtyRows.filter((_, i) => i !== index).flat()) },
    } : { called: paths.slice(0, step + 1), result: invalid });
    for (const bad of [
      { ran: false, results: [row] },
      receipt([{ ...row, id: "unexpected" }]), receipt([row, row]),
      ...["danger", "warning", "info"].filter(severity => severity !== row.severity).map(severity => receipt([{ ...row, severity }])),
      receipt([{ ...row, area: "unexpected" }]),
      receipt([{ ...row, count: -1 }]),
      receipt([{ ...row, count: Number.MAX_SAFE_INTEGER + 1 }]),
      receipt([{ ...row, moreCount: row.moreCount + 1 }]),
      receipt([{ ...row, moreCount: Number.MAX_SAFE_INTEGER + 1 }]),
      receipt([{ ...row, issues: row.issues.slice(1), moreCount: row.moreCount + 1 }]),
      receipt([{ ...row, issues: [...row.issues, row.issues[0]], moreCount: 0 }]),
      ...[[], [id], ids, ["foreign"], null, "invalid"].map(checkIds =>
        ({ ...receipt([row]), checkIds })),
      ...(optional(id) ? [
        receipt([makeRow(id, 0)]),
        // An empty staff result is a valid zero finding only as a selected
        // receipt, not when a catalog is embedded in the response.
        { ...receipt([]), checkIds: [] },
        { ...receipt([]), checkIds: ids },
      ] : []),
    ]) {
      assert.deepEqual(await run(i => i === step ? response(200, bad) : undefined), {
        called: paths.slice(0, step + 1), result: invalid,
      });
    }
  }
  for (const [status, expected] of [
    [401, { status: "anonymous" }], [403, { status: "forbidden" }],
    [404, { status: "notFound" }], [501, { status: "unsupported" }],
    [503, { status: "unavailable" }],
  ]) {
    for (const step of [0, 1, 19, 36]) {
      assert.deepEqual(await run(i => i === step ? response(status, {}) : undefined), {
        called: paths.slice(0, step + 1), result: expected,
      });
    }
  }
  for (const step of [0, 1, 19, 36]) {
    for (const bad of [{type:"opaque",status:200,ok:true},{type:"error",status:401,ok:false},
      {type:"basic",status:200,ok:false},{type:"basic",status:503,ok:true}]) {
      let reads=0;
      assert.deepEqual(await run(i=>i===step?{...bad,redirected:false,headers:new Headers({"content-type":"application/json"}),
        json:async()=>{reads++;return i===0?catalog:receipt(dirtyRows[i-1])}}:undefined),{
        called:paths.slice(0,step+1),result:invalid,
      });
      assert.equal(reads,0);
    }
    assert.deepEqual(await run(i => i === step ? new Response("{", { status: 200 }) : undefined), {
      called: paths.slice(0, step + 1), result: invalid,
    });
    const aborted = new AbortController();
    const actual = await run(i => { if (i === step) aborted.abort(); }, aborted.signal);
    assert.deepEqual(actual, { called: paths.slice(0, step + 1), result: { status: "unavailable" } });
  }
  for (const step of [0, 1, 19, 36]) {
    for (const range of ["", "bytes 0-9/100", "bytes 0-9/10", "invalid"]) {
      let reads = 0;
      assert.deepEqual(await run(i => i === step ? { status: 200, ok: true,
        headers: new Headers({ "content-type": "application/json", "content-range": range }),
        json: async () => { reads++; return i === 0 ? catalog : receipt(dirtyRows[i - 1]); }
      } : undefined), { called: paths.slice(0, step + 1), result: invalid });
      assert.equal(reads, 0);
    }
  }
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await run(undefined, aborted.signal), { called: [], result: { status: "unavailable" } });
});

test("MIG-0736 U03a: health sample bounds apply to complete receipts and serial collection", async () => {
  const fixedZero = new Set(["system_settings_single_row", "video_statistics_columns",
    "chapter_non_chapter_marker", "public_api_event_flag"]);
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  const catalog = { status: "all", error: null, results: [], checkIds: deepIds };
  const paths = ["/api/admin-read/ops/health?deep=1", ...deepIds.map(id => "/api/admin-read/ops/health/checks/" + id)];
  for (const [fullRun, rows] of [[false, operationalResults], [true, deepResults]]) {
    assert.equal(hasCompleteHealthResults(rows, fullRun), true);
    for (const [index, row] of rows.entries()) {
      for (const n of [0, 1, 5, 6]) {
        const changed = rows.map((item, i) => i === index
          ? { ...item, samples: Array.from({length: n}, (_, k) => "sample:" + k) } : item);
        const allowed = n <= 5 && (!fixedZero.has(row.id) || n === 0);
        assert.equal(hasCompleteHealthResults(changed, fullRun), allowed, row.id + ":" + n);
      }
    }
  }
  for (const [index, row] of deepResults.entries()) {
    for (const n of [0, 1, 5, 6]) {
      const changed = deepResults.map((item, i) => i === index
        ? { ...item, samples: Array.from({length: n}, (_, k) => "sample:" + k) } : item);
      const atomic = ["reservation_group_user_mix", "like_count_drift", "slot_duplicate_start_time",
        "audit_logs_retention_candidates"].includes(row.id);
      const allowed = n <= 5 && (!fixedZero.has(row.id) || n === 0) &&
        (!atomic || n === Math.min(row.count, 5));
      const called = [];
      const actual = await getAdminHealth(async path => {
        const i = called.length;
        called.push(path);
        return response(200, i === 0 ? catalog : { status: "all", error: null, results: [changed[i - 1]] });
      }, true);
      assert.deepEqual(actual, allowed
        ? { status: "ok", data: { status: "all", error: null, results: changed } }
        : invalid, row.id + ":" + n);
      assert.deepEqual(called, allowed ? paths : paths.slice(0, index + 2),
        "invalid sample receipt must stop immediately without partial results");
    }
  }

  // The four selected #505 producers return exactly min(count, 5) samples.
  // Complete legacy receipts retain independent count/sample semantics.
  for (const id of ["reservation_group_user_mix", "like_count_drift",
    "slot_duplicate_start_time", "audit_logs_retention_candidates"]) {
    const index = deepIds.indexOf(id);
    for (const count of [0, 1, 2, 5, 6, 50, Number.MAX_SAFE_INTEGER]) {
      for (let n = 0; n <= 6; n++) {
        const changed = deepResults.map((row, i) => i === index
          ? { ...row, count, status: count === 0 ? "ok" : id === "audit_logs_retention_candidates" ? "info" : "warn",
              samples: Array.from({length: n}, (_, k) => "sample:" + k) } : row);
        const allowed = n === Math.min(count, 5);
        assert.equal(hasCompleteHealthResults(changed, true), n <= 5,
          id + ": legacy aggregate parity");
        const called = [];
        const actual = await getAdminHealth(async path => {
          const i = called.length;
          called.push(path);
          return response(200, i === 0 ? catalog : {
            status: "all", error: null, results: [changed[i - 1]],
          });
        }, true);
        assert.deepEqual(actual, allowed
          ? { status: "ok", data: { status: "all", error: null, results: changed } }
          : invalid, id + ":" + count + ":" + n);
        assert.deepEqual(called, allowed ? paths : paths.slice(0, index + 2),
          "incoherent atomic receipt must stop before any later check");
      }
    }
  }
});

test("MIG-0736 U03b staged audit issue links bind the destination to the issue identity", () => {
  const checks = ["audit_videos_orphan", "audit_events_orphan", "audit_x_users_orphan"];
  const prefix = "/admin/audit/";
  const validIds = [
    "a", "0", "a-b_c.0", "f58eaa88-6bc5-4e41-8ba8-c9d78df29df7",
    "a?b", "a#b", "a/b", "a//b", "a\\b", "a%b", "a%3Fb", "%2e%2e",
    "a b", "日本語", "\u{1f600}", "e\u0301", "...", "../users", "//elsewhere.invalid",
  ];
  const noLinkIds = [
    "", ".", "..", "restore", "Restore", "settings", "SETTINGS",
    "a%2Fb", "a%2fb", "%2F", "a\u0000b", "a\nb", "a\tb", "a\u007fb", "\ud800", "\udfff",
  ];
  for (const check of checks) {
    for (const id of validIds) {
      const canonical = prefix + encodeURIComponent(id);
      for (const adminHref of [prefix + id, canonical]) {
        const issue = Object.freeze({ id, adminHref, title: "keep diagnostic", description: "read only" });
        const href = integrityAuditIssueHref(check, issue);
        assert.equal(href, canonical, check + ":" + id);
        const url = new URL(href, "https://example.invalid");
        assert.equal(url.origin, "https://example.invalid");
        assert.equal(url.search, "");
        assert.equal(url.hash, "");
        assert.equal(url.pathname.split("/").length, 4);
        assert.equal(decodeURIComponent(url.pathname.slice(prefix.length)), id);
        assert.equal(issue.adminHref, adminHref, "do not modify diagnostic evidence");
        assert.equal(issue.title, "keep diagnostic");
      }
      for (const adminHref of [undefined, "", "/admin/audit/unrelated", "/admin/audit/restore",
        "/manage/events/a", "//elsewhere.invalid/a", "https://elsewhere.invalid/a",
        "javascript:alert(1)", canonical + "?offset=1", canonical + "#fragment"]) {
        assert.equal(integrityAuditIssueHref(check, { id, adminHref }), undefined);
      }
    }
    for (const id of noLinkIds) {
      let canonical;
      try { canonical = prefix + encodeURIComponent(id); } catch { /* unrepresentable */ }
      for (const adminHref of [undefined, prefix + id, canonical]) {
        assert.equal(integrityAuditIssueHref(check, { id, adminHref }), undefined, JSON.stringify(id));
      }
    }
  }
  for (const check of ["videos_creator_x_missing", "staff_missing_subject_ids", "", "__proto__"]) {
    assert.equal(integrityAuditIssueHref(check, { id: "a", adminHref: prefix + "a" }), undefined);
  }
});

test("MIG-0736 U03b staged audit links resolve to the exact detail route parameter", () => {
  // Mirror #467's pinned route paths without importing another owner's router.
  // Real matchRoutes and OpsLink/MemoryRouter, not URL-only path splitting.
  const routes = [{ path: "/admin", children: [
    { path: "audit", id: "list" },
    { path: "audit/restore", id: "restore" },
    { path: "audit/settings", id: "settings" },
    { path: "audit/:id", id: "detail" },
  ] }];
  const checkIds = ["audit_videos_orphan", "audit_events_orphan", "audit_x_users_orphan"];
  const ids = [
    "normal", "0", "a-b_c.0", "f58eaa88-6bc5-4e41-8ba8-c9d78df29df7",
    "a?b", "a#b", "a/b", "a//b", "a\\b", "a%b", "a%3Fb", "%2e%2e",
    "a b", "日本語", "\u{1f600}", "e\u0301", "...", "../users", "//elsewhere.invalid",
  ];
  const prefix = "/admin/audit/";
  const accepted = checkIds.flatMap(checkId => ids.map(id => ({
    id, href: integrityAuditIssueHref(checkId, { id, adminHref: prefix + id }),
  })));
  const dom = new JSDOM(render(h(React.Fragment, null,
    ...accepted.map(({ href }, index) => {
      assert.equal(typeof href, "string");
      return h(OpsLink, { key: index, href }, "audit detail");
    }),
  )));
  try {
    const links = [...dom.window.document.querySelectorAll("a")];
    assert.equal(links.length, accepted.length);
    for (const [index, { id, href }] of accepted.entries()) {
      const renderedHref = links[index].getAttribute("href");
      assert.equal(renderedHref, href, "OpsLink must preserve the encoded path");
      const match = matchRoutes(routes, renderedHref)?.at(-1);
      assert.equal(match?.route.id, "detail", id);
      assert.equal(match?.params.id, id, "router parameter must equal the persisted ID");
      // Mirrors the existing audit client path; actual Hono decode is a separate gate.
      assert.equal("/api/admin-read/audit/" + encodeURIComponent(match.params.id),
        "/api/admin-read/audit/" + encodeURIComponent(id));
    }
  } finally {
    dom.window.close();
  }
  for (const [id, route] of [["restore", "restore"], ["RESTORE", "restore"], ["settings", "settings"], ["SETTINGS", "settings"]]) {
    assert.equal(matchRoutes(routes, prefix + id)?.at(-1)?.route.id, route);
    for (const checkId of checkIds) {
      assert.equal(integrityAuditIssueHref(checkId, { id, adminHref: prefix + id }), undefined);
    }
  }
});

test("MIG-0736 U03b staged integrity summary preserves exact aggregate counts and check severities", () => {
  const counts = [0, 1, 2, 5, 50, 51, 1000, Number.MAX_SAFE_INTEGER];
  for (const danger of counts) for (const warning of counts) for (const info of counts) {
    const rows = Object.freeze([
      Object.freeze({ severity: "danger", count: danger }),
      Object.freeze({ severity: "warning", count: warning }),
      Object.freeze({ severity: "info", count: info }),
    ]);
    assert.deepEqual(summarizeIntegrityResults(rows), {
      issueCount: (BigInt(danger) + BigInt(warning) + BigInt(info)).toString(),
      danger: danger > 0 ? 1 : 0, warning: warning > 0 ? 1 : 0, info: info > 0 ? 1 : 0,
    });
  }
  for (const count of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(summarizeIntegrityResults([{ severity: "danger", count }]), null);
  }
  assert.equal(summarizeIntegrityResults([]), null);
  const max = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(summarizeIntegrityResults(Array.from({ length: 36 }, () => ({ severity: "danger", count: max }))), {
    issueCount: (36n * BigInt(max)).toString(), danger: 36, warning: 0, info: 0,
  });
});

test("MIG-0736 U03b staged integrity cards retain read-only evidence and exact bounded sample counts", () => {
  const sample = (n) => Array.from({ length: n }, (_, i) => Object.freeze({
    id: "duplicate", title: i === 0 ? "" : "sample " + i,
    description: "<script>untrusted text</script>",
    adminHref: "javascript:alert(1)", publicHref: "https://example.invalid/",
  }));
  const common = { area: "slots", description: "description", recommendation: "recommendation" };
  const rows = [
    { ...common, id: "slots_duplicate_start_time", title: "pair", severity: "warning",
      count: 7, issues: sample(5), moreCount: 2, sqlPreview: "<script>SQL text only</script>" },
    { ...common, id: "audit_events_orphan", title: "audit", severity: "danger",
      count: 52, issues: sample(50), moreCount: 2 },
    { ...common, id: "zero", title: "clear", severity: "info", count: 0, issues: [], moreCount: 0 },
  ];
  const dom = new JSDOM(render(h(IntegrityResultsPreview, { results: rows })));
  try {
    const doc = dom.window.document;
    const metrics = [...doc.querySelectorAll('[aria-label="診断集計"] strong')].map(x => x.textContent);
    assert.deepEqual(metrics, ["59", "1", "1", "0"]);
    const cards = [...doc.querySelectorAll('[aria-label="診断詳細"] article')];
    assert.equal(cards.length, 3);
    assert.deepEqual(cards.map(x => x.querySelector("h2")?.textContent), ["pair", "audit", "clear"]);
    assert.equal(cards[0].querySelectorAll("span.fn-muted").length, 5);
    assert.equal(cards[1].querySelectorAll("span.fn-muted").length, 50);
    assert.ok(cards[0].textContent.includes("他 2 件あります。表示は最大5件です。"));
    assert.ok(cards[1].textContent.includes("他 2 件あります。表示は最大50件です。"));
    assert.ok(cards[0].textContent.includes("<script>untrusted text</script>"));
    assert.equal(cards[0].querySelector("pre")?.textContent, "<script>SQL text only</script>");
    assert.equal(cards[0].querySelector("details")?.hasAttribute("open"), false);
    assert.equal(cards[2].querySelector('[role="status"]')?.textContent, "問題なし");
    assert.equal(doc.querySelectorAll("a, button, script, form, iframe").length, 0);
    assert.equal(doc.querySelectorAll("pre").length, 1);
    assert.equal(doc.querySelectorAll('[role="status"]').length, 1);
  } finally { dom.window.close(); }
  const invalid = new JSDOM(render(h(IntegrityResultsPreview, { results: [] })));
  try {
    assert.equal(invalid.window.document.querySelector('[role="alert"]')?.textContent, "診断結果を取得できませんでした。");
    assert.equal(invalid.window.document.querySelectorAll("article, [role='status']").length, 0);
  } finally { invalid.window.close(); }
});

test("MIG-0736 U03b staged integrity cards link only the current protected event overview", () => {
  // Pinned main router: /manage -> events/:id -> ManageEventOverviewRoute.
  // All video/audit and related-row links remain deferred even if a producer
  // supplied a plausible URL. No actual Ops route is registered by this test.
  const routes = [{ path: "/manage", children: [
    { path: "events/:id", id: "overview" },
    { path: "events/:id/staff", id: "staff" },
  ] }];
  const prefix = "/manage/events/";
  const ids = ["event-1", "日本語", "a/b", "a?b", "a#b", "a%3Fb", "new", "templates"];
  const valid = ids.map(id => ({ id, adminHref: prefix + encodeURIComponent(id) }));
  const invalid = [
    { id: "wrong-event", adminHref: prefix + "other" },
    { id: "staff-target", adminHref: prefix + "staff-target/staff" },
    { id: "external", adminHref: "https://example.invalid/manage/events/external" },
    { id: "raw-slash/a", adminHref: prefix + "raw-slash/a" },
    { id: "literal%2F", adminHref: prefix + "literal%252F" },
    { id: "..", adminHref: prefix + ".." },
    { id: "query-target", adminHref: prefix + "query-target?run=1" },
    { id: "fragment-target", adminHref: prefix + "fragment-target#fragment" },
    { id: "script-target", adminHref: "javascript:alert(1)" },
    { id: "missing-target" },
  ];
  const issues = [...valid, ...invalid].map(issue => ({
    ...issue, title: "issue:" + issue.id, description: "read-only evidence",
  }));
  const eventChecks = ["events_invalid_visibility_status", "events_public_api_non_public"];
  const deferredChecks = ["videos_creator_x_missing", "audit_events_orphan", "slots_orphan_video",
    "staff_missing_subject_ids", "video_events_duplicate"];
  const rows = [...eventChecks, ...deferredChecks].map(id => ({
    id, title: id, area: "events", severity: "danger", description: "description",
    recommendation: "recommendation", count: issues.length, issues, moreCount: 0,
  }));
  const dom = new JSDOM(render(h(IntegrityResultsPreview, { results: rows }), "/admin/health/integrity?run=1"));
  try {
    const cards = [...dom.window.document.querySelectorAll('[aria-label="診断詳細"] article')];
    assert.equal(cards.length, rows.length);
    for (const [index, card] of cards.entries()) {
      assert.equal(card.querySelectorAll("span.fn-muted").length, issues.length);
      for (const issue of issues) assert.ok(card.textContent.includes("issue:" + issue.id));
      const links = [...card.querySelectorAll("a")];
      if (index >= eventChecks.length) {
        assert.equal(links.length, 0, rows[index].id);
        continue;
      }
      assert.deepEqual(links.map(link => link.getAttribute("href")), valid.map(issue => issue.adminHref));
      for (const [i, link] of links.entries()) {
        assert.equal(link.textContent, "管理画面");
        const match = matchRoutes(routes, link.getAttribute("href"))?.at(-1);
        assert.equal(match?.route.id, "overview");
        assert.equal(match?.params.id, valid[i].id);
      }
    }
    assert.equal(dom.window.document.querySelectorAll("button, form, script, iframe").length, 0);
  } finally { dom.window.close(); }
});

test("MIG-0736 U03b staged integrity destinations bind only direct producer identities", () => {
  const groups = {
    "/admin/videos/": ["videos_primary_event_missing_event", "videos_primary_event_not_in_video_events",
      "videos_creator_x_missing", "videos_invalid_visibility_status", "derived_missing_youtube_metadata"],
    "/manage/events/": ["events_invalid_visibility_status", "events_public_api_non_public"],
    "/admin/audit/": ["audit_videos_orphan", "audit_events_orphan", "audit_x_users_orphan"],
  };
  const deferred = ["video_events_orphan_video", "video_events_orphan_event", "video_events_duplicate",
    "video_members_orphan_video", "video_members_x_user_missing", "video_members_invalid_edit_grant",
    "video_members_private_display_risk", "slots_orphan_event", "slots_orphan_video",
    "slots_submitted_without_video", "slots_available_with_video", "slots_available_with_reservation_metadata",
    "slots_group_mixed_status", "slots_reserved_without_owner", "slots_group_mixed_owner",
    "slots_group_mixed_x_identity", "slots_submitted_group_mixed_video", "slots_duplicate_start_time",
    "derived_orphan_youtube_metadata", "staff_missing_subject_ids", "staff_custom_without_keys",
    "staff_non_custom_with_custom_json", "staff_owner_missing_permissions",
    "staff_manager_has_dangerous_permissions", "staff_custom_json_invalid", "staff_duplicate_x_per_event"];
  const valid = ["a", "0", "f58eaa88-6bc5-4e41-8ba8-c9d78df29df7", "a?b", "a#b", "a/b",
    "a//b", "a\\b", "a%b", "a%3Fb", "%2e%2e", "a b", "日本語", "\u{1f600}", "e\u0301",
    "...", "../users", "//elsewhere.invalid", "new", "templates"];
  const invalid = ["", ".", "..", "%2F", "a%2fb", "a\u0000b", "a\nb", "a\tb", "a\u007fb",
    "\ud800", "\udfff"];
  for (const [prefix, ids] of Object.entries(groups)) for (const checkId of ids) {
    for (const id of valid) {
      const expected = prefix + encodeURIComponent(id);
      for (const supplied of new Set([expected, prefix + id])) {
        const issue = Object.freeze({ id, adminHref: supplied });
        const actual = integrityDirectIssueHref(checkId, issue);
        assert.equal(actual, prefix === "/admin/audit/" || supplied === expected ? expected : undefined);
        if (actual) {
          const url = new URL(actual, "https://example.invalid");
          assert.equal(url.origin, "https://example.invalid");
          assert.equal(url.search, "");
          assert.equal(url.hash, "");
          assert.equal(url.pathname.split("/").length, 4);
          assert.equal(decodeURIComponent(url.pathname.slice(prefix.length)), id);
        }
        assert.equal(issue.adminHref, supplied);
      }
      for (const adminHref of [undefined, "", prefix + "wrong", expected + "?x=1", expected + "#x",
        "https://example.invalid" + expected, "//example.invalid" + expected,
        "/admin/audit/unrelated", "/manage/events/wrong/staff", "javascript:alert(1)"]) {
        assert.equal(integrityDirectIssueHref(checkId, { id, adminHref }), undefined);
      }
    }
    for (const id of invalid) {
      let canonical;
      try { canonical = prefix + encodeURIComponent(id); } catch { /* unrepresentable */ }
      for (const adminHref of [undefined, prefix + id, canonical]) {
        assert.equal(integrityDirectIssueHref(checkId, { id, adminHref }), undefined);
      }
    }
    if (prefix === "/admin/audit/") for (const id of ["restore", "RESTORE", "settings", "SETTINGS"]) {
      assert.equal(integrityDirectIssueHref(checkId, { id, adminHref: prefix + id }), undefined);
    }
  }
  for (const checkId of [...deferred, "unknown", "__proto__", "constructor"]) {
    for (const adminHref of [undefined, "/admin/videos/a", "/manage/events/a",
      "/manage/events/a/staff", "/admin/audit/a"]) {
      assert.equal(integrityDirectIssueHref(checkId, { id: "a", adminHref }), undefined);
    }
  }
  assert.equal(Object.values(groups).flat().length + deferred.length, 36);
  assert.equal(new Set([...Object.values(groups).flat(), ...deferred]).size, 36);
});

const integrityCandidateIds = ["videos_primary_event_missing_event","videos_primary_event_not_in_video_events","videos_creator_x_missing","videos_invalid_visibility_status","events_invalid_visibility_status","events_public_api_non_public","video_events_orphan_video","video_events_orphan_event","video_events_duplicate","video_members_orphan_video","video_members_x_user_missing","video_members_invalid_edit_grant","video_members_private_display_risk","slots_orphan_event","slots_orphan_video","slots_submitted_without_video","slots_available_with_video","slots_available_with_reservation_metadata","slots_group_mixed_status","slots_reserved_without_owner","slots_group_mixed_owner","slots_group_mixed_x_identity","slots_submitted_group_mixed_video","slots_duplicate_start_time","derived_missing_youtube_metadata","derived_orphan_youtube_metadata","audit_videos_orphan","audit_events_orphan","audit_x_users_orphan","staff_missing_subject_ids","staff_custom_without_keys","staff_non_custom_with_custom_json","staff_owner_missing_permissions","staff_manager_has_dangerous_permissions","staff_custom_json_invalid","staff_duplicate_x_per_event"];
const integrityCandidateRow = (id, count = 0, marker = "candidate-fixture") => {
  const samples = Math.min(count, id === "slots_duplicate_start_time" ? 5 : 50);
  return { id, count, moreCount: count - samples, title: marker, ...expectedIntegrityMetadata(id),
    description: "description", recommendation: "recommendation",
    issues: Array.from({ length: samples }, (_, i) => ({ id: String(i), title: "issue", description: marker })) };
};
const integrityCandidateBase = () => integrityCandidateIds.slice(0, 29).map(id => integrityCandidateRow(id));
// Detect the real shared contract, not a branch name or a locally copied schema.
// A partially updated schema must fail this test rather than silently skip.
function canonicalIntegrityContractReady() {
  const catalog = { ran: false, results: [], checkIds: integrityCandidateIds };
  const parsed = AdminIntegrityResponseSchema.safeParse(catalog);
  const catalogReady = parsed.success &&
    JSON.stringify(parsed.data.checkIds) === JSON.stringify(integrityCandidateIds);
  const selected = AdminIntegrityResponseSchema.safeParse({
    ran: true, results: [integrityCandidateRow(integrityCandidateIds[0])],
  });
  assert.equal(catalogReady, selected.success, "catalog and selected response must land together");
  return catalogReady;
}

test("MIG-0736 U03b canonical shared contract gate and serial adapter integration", async t => {
  const prefix = "/api/admin-read/ops/integrity";
  const catalog = { ran: false, results: [], checkIds: integrityCandidateIds };
  const firstPath = prefix + "?run=1";
  const invalid = { status: "ok", data: { diagnosticError: "invalid_receipt" } };
  assert.equal(canonicalIntegrityContractReady(), true, "MIG-0626 canonical AdminIntegrityResponseSchema must be installed");
  await t.test("actual canonical selected-check receipts", async () => {
    const eventId = "event:日本語/a?b";
    const eventHref = "/manage/events/" + encodeURIComponent(eventId);
    const rows = integrityCandidateIds.map((id, index) => {
      if (id === "events_invalid_visibility_status") {
        const row = integrityCandidateRow(id, 1);
        return [{ ...row, issues: [{ ...row.issues[0], id: eventId, adminHref: eventHref,
          publicHref: "/events/" + encodeURIComponent(eventId) }] }];
      }
      return id.startsWith("staff_") && index % 2 === 0 ? []
        : [integrityCandidateRow(id, id.startsWith("staff_") ? 1 : 0)];
    });
    const paths = [firstPath, ...integrityCandidateIds.map(id => prefix + "/" + encodeURIComponent(id))];
    const collect = async (mutate = (_i, dto) => dto) => {
      const calls = [];
      const result = await getAdminIntegrity(async (path, init) => {
        const index = calls.length;
        calls.push(path);
        assert.equal(path, paths[index]);
        assert.equal(init.method, "GET");
        assert.equal(init.cache, "no-store");
        const dto = index === 0 ? catalog : { ran: true, results: rows[index - 1] };
        return response(200, mutate(index, dto));
      }, true);
      return { calls, result };
    };
    const complete = await collect();
    assert.deepEqual(complete.calls, paths);
    assert.deepEqual(complete.result, { status: "ok", data: { ran: true, results: rows.flat() } });
    assert.equal(hasCompleteIntegrityResults(complete.result.data.results), true);
    const dom = new JSDOM(render(h(AdminIntegrityView, {
      data: complete.result, shouldRun: true, onRefresh() {},
    }), "/admin/health/integrity?run=1"));
    try {
      const link = [...dom.window.document.querySelectorAll("article a")];
      assert.equal(link.length, 1);
      assert.equal(link[0].getAttribute("href"), eventHref);
      assert.equal(link[0].textContent, "管理画面");
    } finally { dom.window.close(); }

    const eventStep = integrityCandidateIds.indexOf("events_invalid_visibility_status") + 1;
    for (const bad of [
      dto => ({ ...dto, checkIds: [] }),
      dto => ({ ...dto, results: [{ ...dto.results[0], count: -1 }] }),
      dto => ({ ...dto, results: [{ ...dto.results[0], issues: [{ ...dto.results[0].issues[0], adminHref: 123 }] }] }),
      dto => ({ ...dto, results: [{ ...dto.results[0], id: "wrong" }] }),
    ]) {
      const rejected = await collect((index, dto) => index === eventStep ? bad(dto) : dto);
      assert.deepEqual(rejected.result, invalid);
      assert.deepEqual(rejected.calls, paths.slice(0, eventStep + 1));
    }
  });
});

test("MIG-0736 U03b complete integrity presentation requires the ordered base catalog and consistent optional rows", () => {
  const base = integrityCandidateBase();
  const staff = integrityCandidateIds.slice(29).map(id => integrityCandidateRow(id, 1));
  for (let mask = 0; mask < 128; mask++) {
    const rows = [...base, ...staff.filter((_, i) => mask & (1 << i))];
    assert.equal(hasCompleteIntegrityResults(Object.freeze(rows)), true);
    for (let i = 0; i < base.length; i++) {
      assert.equal(hasCompleteIntegrityResults(rows.filter((_, j) => i !== j)), false);
    }
    assert.equal(hasCompleteIntegrityResults([...rows, rows[0]]), false);
    assert.equal(hasCompleteIntegrityResults([{ ...rows[0], id: "unknown" }, ...rows.slice(1)]), false);
    assert.equal(hasCompleteIntegrityResults([rows[1], rows[0], ...rows.slice(2)]), false);
    if (rows.length > 29) {
      assert.equal(hasCompleteIntegrityResults([...rows.slice(0, 29), integrityCandidateRow(rows[29].id), ...rows.slice(30)]), false);
    }
  }
  const full = [...base, ...staff];
  for (let i = 0; i < full.length; i++) {
    const row = full[i];
    for (const bad of [
      ...["danger", "warning", "info"].filter(severity => severity !== row.severity).map(severity => ({ ...row, severity })),
      { ...row, area: "unexpected" },
      { ...row, count: -1 }, { ...row, count: NaN }, { ...row, count: 0.5 },
      { ...row, count: Number.MAX_SAFE_INTEGER + 1 }, { ...row, moreCount: 1.5 },
      { ...row, moreCount: row.moreCount + 1 }, { ...row, issues: [...row.issues, {}] },
    ]) {
      assert.equal(hasCompleteIntegrityResults(full.map((x, j) => i === j ? bad : x)), false);
    }
    const count = Number.MAX_SAFE_INTEGER;
    const valid = integrityCandidateRow(row.id, count);
    assert.equal(hasCompleteIntegrityResults(full.map((x, j) => i === j ? valid : x)), true);
  }
  assert.equal(hasCompleteIntegrityResults([]), false);
  assert.equal(hasCompleteIntegrityResults([...base, staff[1], staff[0]]), false);
});

test("MIG-0736 U03b staged integrity run view never presents a partial or failed collection", () => {
  const base = integrityCandidateBase();
  const cases = [
    [{ status: "loading" }, "読み込み中…"],
    [{ status: "anonymous" }, "ログインが必要です。"],
    [{ status: "forbidden" }, "閲覧権限がありません。"],
    [{ status: "notFound" }, "閲覧権限がありません。"],
    [{ status: "unsupported" }, "DB整合性診断は現在利用できません。"],
    [{ status: "unavailable" }, "診断結果を取得できませんでした。"],
    [{ status: "ok", data: { diagnosticError: "invalid_receipt" } }, "診断結果を取得できませんでした。"],
    [{ status: "ok", data: { ran: false, results: [] } }, "診断結果を取得できませんでした。"],
    [{ status: "ok", data: { ran: true, results: base.slice(0, -1) } }, "診断結果を取得できませんでした。"],
    [{ status: "ok", data: { ran: true, results: [{ ...base[0], count: 1, issues: [{ id: "danger-id", title: "danger", description: "candidate-fixture" }], severity: "info" }, ...base.slice(1)] } }, "診断結果を取得できませんでした。"],
  ];
  for (const [data, message] of cases) {
    const dom = new JSDOM(render(h(AdminIntegrityView, { data, shouldRun: true, onRefresh() {} })));
    try {
      const doc = dom.window.document;
      assert.ok(doc.body.textContent.includes(message));
      assert.equal(doc.querySelectorAll('[aria-label="診断集計"], article, pre').length, 0);
      assert.doesNotMatch(doc.body.textContent, /candidate-fixture|問題なし/);
    } finally { dom.window.close(); }
  }
  const data = { status: "ok", data: { ran: true, results: base } };
  for (const shouldRun of [false, true]) {
    const dom = new JSDOM(render(h(AdminIntegrityView, { data, shouldRun, onRefresh() {} })));
    try {
      const doc = dom.window.document;
      assert.equal(doc.querySelectorAll('[aria-label="診断集計"] strong').length, shouldRun ? 4 : 0);
      assert.equal(doc.querySelectorAll("article").length, shouldRun ? 29 : 0);
      assert.equal(doc.querySelectorAll("button").length > 0, shouldRun);
      assert.equal(doc.body.textContent.includes("candidate-fixture"), shouldRun);
    } finally { dom.window.close(); }
  }
});

test("MIG-0736 U03b integrity controller runs serially only on explicit action and clears old results on rerun", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const path = "/admin/health/integrity";
  const prefix = "/api/admin-read/ops/integrity";
  const catalog = { ran: false, results: [], checkIds: integrityCandidateIds };
  try {
    for (const key of keys) Object.defineProperty(globalThis, key, {
      configurable: true,
      value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
        : key === "ResizeObserver" ? class { observe() {} disconnect() {} } : dom.window[key],
    });
    const target = dom.window.document.createElement("div");
    dom.window.document.body.append(target);
    const root = createRoot(target);
    let mounted = true;
    let navigate, held, mode = "success", active = 0, maxActive = 0;
    const calls = [];
    const fetchFn = async (url, init) => {
      calls.push({ url, init });
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      active++; maxActive = Math.max(maxActive, active);
      try {
        const id = url.slice(prefix.length + 1);
        if (mode === "holdLast" && id === integrityCandidateIds.at(-1)) {
          return await new Promise(resolve => { held = { resolve, signal: init.signal }; });
        }
        if (mode === "deny" && url === prefix + "?run=1") return response(403, {});
        if (url === prefix + "?run=1") return response(200, catalog);
        assert.ok(integrityCandidateIds.includes(id), url);
        return response(200, { ran: true, results: id.startsWith("staff_") ? [] : [integrityCandidateRow(id, 1)] });
      } finally { active--; }
    };
    function Harness() {
      navigate = useNavigate();
      return h(AdminIntegrity, { fetchFn });
    }
    const go = async to => { await React.act(async () => { navigate(to); }); };
    const refresh = async () => {
      const button = [...target.querySelectorAll("button")].find(x => x.textContent.trim() === "最新状態で再チェック");
      assert.ok(button);
      await React.act(async () => { button.click(); });
    };
    const noResults = () => {
      assert.equal(target.querySelectorAll('[aria-label="診断集計"], article, pre').length, 0);
      assert.doesNotMatch(target.textContent, /candidate-fixture|問題なし/);
    };
    try {
      await React.act(async () => { root.render(h(MemoryRouter, { initialEntries: [path] }, h(Harness))); });
      assert.equal(calls.length, 0);
      noResults();
      await go(path + "?run=1&run=1");
      assert.equal(calls.length, 0);
      noResults();
      await go(path + "?run=1");
      assert.equal(calls.length, 37);
      assert.deepEqual(calls.map(x => x.url), [prefix + "?run=1", ...integrityCandidateIds.map(id => prefix + "/" + id)]);
      assert.equal(maxActive, 1);
      assert.equal(target.querySelectorAll("article").length, 29);
      assert.match(target.textContent, /candidate-fixture/);
      mode = "holdLast";
      await refresh();
      assert.equal(calls.length, 74);
      assert.ok(held);
      noResults();
      assert.match(target.textContent, /読み込み中…/);
      await React.act(async () => { held.resolve(response(503, {})); });
      noResults();
      assert.match(target.textContent, /診断結果を取得できませんでした/);
      mode = "success";
      await refresh();
      assert.equal(calls.length, 111);
      assert.equal(target.querySelectorAll("article").length, 29);
      mode = "holdLast";
      await refresh();
      const obsolete = held;
      noResults();
      const pendingButton=[...target.querySelectorAll("button")].find(b=>b.textContent.trim()==="最新状態で再チェック");
      assert.ok(pendingButton?.disabled);
      const before=calls.length;
      await React.act(async()=>pendingButton.click());
      assert.equal(calls.length,before,"do not restart a 37-request integrity collection");
      mode = "deny";
      await go(path);
      await go(path+"?run=1");
      assert.equal(calls.length,before+1);
      assert.equal(obsolete.signal.aborted, true);
      noResults();
      assert.match(target.textContent, /閲覧権限がありません/);
      await React.act(async () => { obsolete.resolve(response(200, { ran: true, results: [] })); });
      noResults();
      assert.match(target.textContent, /閲覧権限がありません/);
      const total = calls.length;
      await go(path);
      assert.equal(calls.length, total);
      noResults();
      await React.act(async () => root.unmount());
      mounted = false;
    } finally {
      if (mounted) await React.act(async () => root.unmount());
      target.remove();
    }
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});

test("MIG-0736 U03a staged deep health controller collects complete receipts only on an explicit run", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const path = "/admin/health";
  const prefix = "/api/admin-read/ops/health";
  const deepPaths = [prefix + "?deep=1", ...deepIds.map(id => prefix + "/checks/" + id)];
  const calls = [];
  let navigate, held, mode = "success", active = 0, maxActive = 0, marker = "deep-first";
  const fetchFn = async (url, init) => {
    calls.push(url);
    assert.equal(init.method, "GET");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    active++; maxActive = Math.max(maxActive, active);
    try {
      if (url === prefix) return response(200, { status: "all", error: null, results: operationalResults });
      if (url === prefix + "?deep=1") return response(200, { status: "all", error: null, results: [], checkIds: deepIds });
      const i = deepPaths.indexOf(url) - 1;
      assert.ok(i >= 0, url);
      if (i === deepResults.length - 1) {
        if (mode === "holdLast") return await new Promise(resolve => { held = { resolve, signal: init.signal }; });
        if (mode === "denyLast") return response(403, {});
      }
      return response(200, { status: "all", error: null, results: [{ ...deepResults[i], label: marker + " " + deepResults[i].id }] });
    } finally { active--; }
  };
  try {
    for (const key of keys) Object.defineProperty(globalThis, key, {
      configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
        : key === "ResizeObserver" ? class { observe() {} disconnect() {} } : dom.window[key],
    });
    const target = dom.window.document.createElement("div");
    dom.window.document.body.append(target);
    const root = createRoot(target);
    function Harness() {
      navigate = useNavigate();
      return h(AdminHealth, { fetchFn });
    }
    const go = async to => { await React.act(async () => { navigate(to); }); };
    const refresh = async () => {
      const button = [...target.querySelectorAll("button")].find(x => x.textContent.trim() === "最新状態を再チェック");
      assert.ok(button);
      await React.act(async () => { button.click(); });
    };
    const noResults = () => {
      assert.equal(target.querySelector("table"), null);
      assert.doesNotMatch(target.textContent, /deep-first|deep-fresh|WARN はありません/);
    };
    try {
      await React.act(async () => { root.render(h(MemoryRouter, { initialEntries: [path] }, h(Harness))); });
      assert.deepEqual(calls, [prefix]);
      assert.equal(target.querySelectorAll("tbody tr").length, 5);
      await go(path + "?deep=1&deep=1&run=1&run=1");
      assert.deepEqual(calls, [prefix]);
      await go(path + "?deep=1&deep=1&run=1");
      assert.deepEqual(calls, [prefix, ...deepPaths]);
      assert.equal(maxActive, 1);
      assert.equal(target.querySelectorAll("tbody tr").length, 22);
      assert.match(target.textContent, /deep-first/);
      const afterFirst = calls.length;
      await go(path + "?run=1&status=warn");
      assert.equal(calls.length, afterFirst);
      assert.equal(target.querySelectorAll("tbody tr").length, 1);
      await go(path + "?deep=1&status=warn&status=warn");
      assert.equal(calls.length, afterFirst);
      assert.equal(target.querySelectorAll("tbody tr").length, 22);
      mode = "holdLast";
      await refresh();
      assert.deepEqual(calls.slice(afterFirst), deepPaths);
      assert.ok(held);
      noResults();
      assert.match(target.textContent, /読み込み中/);
      await React.act(async () => { held.resolve(response(503, {})); });
      noResults();
      assert.match(target.textContent, /診断結果を取得できませんでした/);
      mode = "success"; marker = "deep-fresh";
      await refresh();
      assert.deepEqual(calls.slice(afterFirst + deepPaths.length), deepPaths);
      assert.equal(target.querySelectorAll("tbody tr").length, 22);
      assert.match(target.textContent, /deep-fresh/);
      mode = "holdLast";
      await refresh();
      const obsolete = held;
      noResults();
      await go(path);
      assert.equal(obsolete.signal.aborted, true);
      assert.equal(calls.at(-1), prefix);
      assert.equal(target.querySelectorAll("tbody tr").length, 5);
      await React.act(async () => { obsolete.resolve(response(200, { status: "all", error: null, results: [deepResults.at(-1)] })); });
      assert.equal(target.querySelectorAll("tbody tr").length, 5);
      assert.doesNotMatch(target.textContent, /deep-first|deep-fresh/);
      mode = "denyLast";
      const beforeDeny = calls.length;
      await go(path + "?deep=1");
      assert.deepEqual(calls.slice(beforeDeny), deepPaths);
      noResults();
      assert.match(target.textContent, /閲覧権限がありません/);
      assert.doesNotMatch(target.textContent, /最新状態を再チェック/);
    } finally {
      await React.act(async () => root.unmount());
      target.remove();
    }
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});

test("MIG-0736 U02/U03: diagnostic provider rotation clears old receipts and cancels obsolete collections", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let root, target;
  const makeResults = (rows, label) => ({ status: "all", ran: true, error: null,
    results: rows.map((row, index) => ({ ...row, ...(index === 0 ? { label } : {}) })) });
  try {
    for (const key of keys) Object.defineProperty(globalThis, key, {
      configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
        : key === "ResizeObserver" ? class { observe() {} disconnect() {} } : dom.window[key],
    });
    const cases = [
      [AdminHealth, "/admin/health", "/api/admin-read/ops/health", label => makeResults(operationalResults, label)],
      [AdminSecurity, "/admin/security?run=1", "/api/admin-read/ops/security?run=1", label => makeResults(securityResults, label)],
      [AdminWorkers, "/admin/workers", "/api/admin-read/ops/workers",
        label => ({ snapshot: { ...workerMonitoringFixture(), operationMode: label }, error: null })],
    ];
    for (const [Component, path, endpoint, body] of cases) {
      target = document.createElement("div"); document.body.append(target); root = createRoot(target);
      const requests = [];
      const make = provider => (url, init) => new Promise(resolve => requests.push({ provider, url, init, resolve }));
      const a = make("A"), b = make("B"), c = make("C");
      const show = fetchFn => React.act(async () => root.render(h(MemoryRouter, { initialEntries: [path] }, h(Component, { fetchFn }))));
      const settle = (request, status, value) => React.act(async () => request.resolve(response(status, value)));
      const checkRequest = (count, provider) => {
        assert.equal(requests.length, count, path);
        const request = requests.at(-1);
        assert.equal(request.provider, provider, path);
        assert.equal(request.url, endpoint, path);
        assert.equal(request.init.method, "GET", path);
        assert.equal(request.init.cache, "no-store", path);
        assert.equal(request.init.credentials, "same-origin", path);
        assert.equal(request.init.signal.aborted, false, path);
        return request;
      };
      await show(a);
      const first = checkRequest(1, "A");
      await settle(first, 200, body("PRIVATE_OLD_A"));
      assert.ok(target.textContent.includes("PRIVATE_OLD_A"), path);
      await show(a);
      assert.equal(requests.length, 1, path + " stable provider");
      await show(b);
      const middle = checkRequest(2, "B");
      assert.equal(first.init.signal.aborted, true, path);
      assert.doesNotMatch(target.textContent, /PRIVATE_OLD_A|前回取得した結果を表示しています/, path);
      assert.match(target.textContent, /読み込み中/, path);
      await show(a);
      const last = checkRequest(3, "A");
      assert.equal(middle.init.signal.aborted, true, path);
      await settle(middle, 200, body("PRIVATE_LATE_B"));
      assert.doesNotMatch(target.textContent, /PRIVATE_OLD_A|PRIVATE_LATE_B/, path);
      await settle(last, 403, {});
      assert.match(target.textContent, /閲覧権限がありません/, path);
      assert.equal(target.querySelector("table"), null, path);
      await show(c);
      await settle(checkRequest(4, "C"), 200, body("FRESH_C"));
      assert.ok(target.textContent.includes("FRESH_C"), path);
      assert.doesNotMatch(target.textContent, /PRIVATE_OLD_A|PRIVATE_LATE_B|前回取得した結果を表示しています/, path);
      await React.act(async () => root.unmount()); root = undefined; target.remove(); target = undefined;
    }
    // Mounted serial catalog collectors: a rotated provider must not continue
    // the old catalog into selected-check reads.
    for (const [Component, path, endpoint, catalog] of [
      [AdminHealth, "/admin/health?deep=1", "/api/admin-read/ops/health?deep=1",
        { status: "all", error: null, results: [], checkIds: deepIds }],
      [AdminIntegrity, "/admin/health/integrity?run=1", "/api/admin-read/ops/integrity?run=1",
        { ran: false, results: [], checkIds: integrityCandidateIds }],
    ]) {
      target = document.createElement("div"); document.body.append(target); root = createRoot(target);
      const requests = [];
      const make = provider => (url, init) => new Promise(resolve => requests.push({ provider, url, init, resolve }));
      const a = make("A"), b = make("B");
      const show = fetchFn => React.act(async () => root.render(h(MemoryRouter, { initialEntries: [path] },
        h(Component, { fetchFn }))));
      await show(a); assert.equal(requests.length, 1, path);
      await show(b); assert.equal(requests.length, 2, path);
      await show(a); assert.equal(requests.length, 3, path);
      const count = requests.length;
      for (const old of requests.slice(0, -1)) {
        assert.equal(old.init.signal.aborted, true, path);
        assert.equal(old.url, endpoint, path);
        await React.act(async () => old.resolve(response(200, catalog)));
        assert.equal(requests.length, count, path + " no selected check on retired transport");
      }
      assert.equal(requests.at(-1).url, endpoint, path);
      await React.act(async () => requests.at(-1).resolve(response(403, {})));
      assert.match(target.textContent, /閲覧権限がありません/, path);
      assert.equal(requests.length, count, path);
      assert.equal(target.querySelector("table,article,[aria-label='診断集計']"), null, path);
      await React.act(async () => root.unmount()); root = undefined; target.remove(); target = undefined;
    }
    for (const [Component, path] of [[AdminSecurity, "/admin/security"], [AdminIntegrity, "/admin/health/integrity"]]) {
      target = document.createElement("div"); document.body.append(target); root = createRoot(target);
      let reads = 0;
      const a = async () => { reads++; return response(403, {}); }, b = async () => { reads++; return response(403, {}); };
      for (const fetchFn of [a, b, a]) await React.act(async () => root.render(
        h(MemoryRouter, { initialEntries: [path] }, h(Component, { fetchFn }))));
      assert.equal(reads, 0, path + " idle rotation must not opt in");
      await React.act(async () => root.unmount()); root = undefined; target.remove(); target = undefined;
    }
  } finally {
    if (root) await React.act(async () => root.unmount());
    target?.remove();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});

test("MIG-0736 U01/U02: direct diagnostic receipt classification precedes body and auth mapping", async () => {
  const invalid={status:"ok",data:{diagnosticError:"invalid_receipt"}};
  const cases=[
    [(fn)=>getAdminHealth(fn,false),"/api/admin-read/ops/health",{status:"all",results:operationalResults,error:null},1],
    [(fn)=>getAdminHealth(fn,true),"/api/admin-read/ops/health?deep=1",{status:"all",results:[],error:null,checkIds:deepIds},1+deepIds.length],
    [(fn)=>getAdminSecurity(fn,true),"/api/admin-read/ops/security?run=1",{status:"all",ran:true,results:securityResults,error:null},1],
    [(fn)=>getAdminWorkers(fn),"/api/admin-read/ops/workers",{snapshot:workerMonitoringFixture(),error:null},1],
    [(fn)=>getAdminIntegrity(fn,true),"/api/admin-read/ops/integrity?run=1",{ran:false,results:[],checkIds:integrityCandidateIds},1+integrityCandidateIds.length],
  ];
  for(const [invoke,path,dto,validCalls] of cases){
    for(const type of ["basic","cors","default","opaque","opaqueredirect","error"]){
      for(const status of [0,200,201,204,299,300,302,399,400,401,403,404,409,500,501,503,599,600,401.5]){
        for(const redirected of [false,true])for(const ok of [false,true]){
          let calls=0,bodyReads=0;
          const headerReads=[];
          const direct=!redirected&&!["opaque","opaqueredirect","error"].includes(type)&&Number.isInteger(status)&&
            (status===200||(status>=400&&status<=599))&&ok===(status===200);
          const actual=await invoke(async(url,init)=>{
            calls++;
            if(calls===1)assert.equal(url,path);
            assert.equal(init.method,"GET");
            assert.equal(init.redirect,"manual");
            assert.equal(init.cache,"no-store");
            assert.equal(init.credentials,"same-origin");
            return {status,type,redirected,ok,headers:{get(name){if(calls===1)headerReads.push(name);return name==="content-type"?"application/json":null}},
              json:async()=>{bodyReads++;return status===403?{redirect:"/dashboard"}:validDiagnosticTransportDto(url,dto)}};
          });
          if(!direct)assert.deepEqual(actual,invalid);
          else if(status===200){
            assert.equal(actual.status,"ok");
            assert.equal(actual.data.diagnosticError,undefined);
          }else assert.deepEqual(actual,status===401?{status:"anonymous"}:status===403?{status:"forbidden",redirect:"/dashboard"}:
            status===404?{status:"notFound"}:status===501?{status:"unsupported"}:{status:"unavailable"});
          assert.equal(calls,direct&&status===200?validCalls:1);
          assert.equal(bodyReads,direct&&status===200?validCalls:direct&&status===403?1:0);
          assert.deepEqual(headerReads,direct&&status===200?["content-type","content-range"]:[]);
        }
      }
    }
  }
});

test("MIG-0736 U02b worker pipeline classification agrees with producer counters and capacity", async () => {
  const baseline = workerMonitoringFixture();
  const show = async snapshot => {
    const data = await getAdminWorkers(async () => response(200, { snapshot, error: null }));
    return render(h(AdminWorkersView, { data, onRefresh: () => {} }), "/admin/workers");
  };
  // Include both exact warning/critical thresholds and their next batch.
  const cases = [
    ...[0,180,181,720,721].map(pending => ({ notifications: { ...baseline.notifications, pending, failed: 0, deadLetter: 0, stuck: 0 } })),
    ...[0,360,361,1440,1441].map(pending => ({ staticRebuilds: { ...baseline.staticRebuilds, pending, failed: 0, deadLetter: 0, stuck: 0 } })),
    ...[0,600,601,1200].map(stale => ({ youtube: { ...baseline.youtube, stale, pending: 0, failed: 0 } })),
    ...[0,9,10,19,20].map(failed => ({ youtube: { ...baseline.youtube, eligible: 200, failed, pending: 0 } })),
    ...[0,900,901,3600,3601].map(stale => ({ scores: { ...baseline.scores, eligible: 4000, stale } })),
  ];
  for (const patch of cases) {
    const snapshot = withWorkerPipelines({ ...baseline, ...patch });
    assert.match(await show(snapshot), /処理能力と滞留/);
    for (const [i,pipeline] of snapshot.pipelines.entries()) {
      const opposite = pipeline.level === "ok" ? "critical" : "ok";
      for (const mutation of [{ backlog: pipeline.backlog + 1 },
        { capacityPerDay: pipeline.capacityPerDay + 1 },
        { estimatedDrainMinutes: pipeline.estimatedDrainMinutes + 1 }, { level: opposite }]) {
        const corrupt = { ...snapshot, pipelines: snapshot.pipelines.map((p,j) => i===j ? {...p,...mutation} : p) };
        // Keep aggregate fields coherent with the corrupted levels. It must
        // still fail because the individual row contradicts the counters.
        const levels = [...corrupt.jobs,...corrupt.pipelines].map(row=>row.level);
        corrupt.overallLevel = levels.includes("critical") ? "critical" : levels.includes("warn")||levels.includes("unknown") ? "warn" : "ok";
        corrupt.overallMessage = corrupt.overallLevel==="critical" ? "停止・失敗・処理能力超過の可能性があります。該当項目を確認してください。" :
          corrupt.overallLevel==="warn" ? "即時停止ではありませんが、遅延または未確認の項目があります。" : "内部記録上、バックグラウンド処理は想定範囲内です。";
        const html = await show(corrupt);
        assert.match(html, /監視情報の取得に失敗しました/);
        assert.doesNotMatch(html, /処理能力と滞留|Cron実行状態/);
      }
    }
  }
});

test("MIG-0736 U02b: Cron receipt verdict, interval and next estimate agree with producer timing", async()=>{
  const baseline=workerMonitoringFixture();
  const show=async (index,job)=>{
    const snapshot=withWorkerPipelines({...baseline,jobs:baseline.jobs.map((row,i)=>i===index?job:row)});
    const data=await getAdminWorkers(async()=>response(200,{snapshot,error:null}));
    return render(h(AdminWorkersView,{data,onRefresh:()=>{}}),"/admin/workers");
  };
  const now=baseline.generatedAt;
  for(const [index,job] of baseline.jobs.entries()){
    const warn=job.jobName==="content-jobs:cleanup"?172800:job.jobName==="fast-jobs:slot-deadline-reminders"?7200:7800;
    const critical=job.jobName==="content-jobs:cleanup"?259200:job.jobName==="fast-jobs:slot-deadline-reminders"?10800:14400;
    const valid=["ok","unknown","critical","warn","running"].map(level=>workerJobWithLevel(job,level,now));
    for(const age of [0,warn,warn+1,critical,critical+1]){
      const level=age>critical?"critical":age>warn?"warn":"ok";
      valid.push({...workerJobWithLevel(job,level,now),lastSucceededAt:now-age,
        lastFailedAt:now-age, nextExpectedAt:now-age+job.cadenceSeconds,
        message:age>critical?"想定間隔を大きく超えて成功していません。":
          age>warn?"想定間隔を超えています。次回Cronを確認してください。":"想定間隔内に成功しています。"});
    }
    // A future lease expiry alone does not prove a lease token exists.
    valid.push({...workerJobWithLevel(job,"ok",now),leaseExpiresAt:now+100});
    for(const receipt of valid){
      assert.match(await show(index,receipt),/Cron実行状態/);
      for(const patch of [
        {cadenceSeconds:receipt.cadenceSeconds+1},
        {nextExpectedAt:receipt.nextExpectedAt===null?0:receipt.nextExpectedAt+1},
        {message:"正常と誤認させるメッセージ"},
        {level:receipt.level==="ok"?"critical":"ok"},
        ...(receipt.level==="running"?[{leaseExpiresAt:null},{leaseExpiresAt:now}]:[]),
      ]){
        const html=await show(index,{...receipt,...patch});
        assert.match(html,/監視情報の取得に失敗しました/);
        assert.doesNotMatch(html,/Cron実行状態|処理能力と滞留/);
      }
    }
  }
});

test("MIG-0736 U01/U02: retired diagnostic reads release unread receipts without changing denial or failure semantics",async()=>{
  const {getEventListeners}=await import("node:events");
  const cases=[
    [(fn,s)=>getAdminHealth(fn,false,s),{status:"all",results:operationalResults,error:null},1],
    [(fn,s)=>getAdminHealth(fn,true,s),{status:"all",results:[],error:null,checkIds:deepIds},1+deepIds.length],
    [(fn,s)=>getAdminSecurity(fn,true,s),{status:"all",ran:true,results:securityResults,error:null},1],
    [(fn,s)=>getAdminWorkers(fn,s),{snapshot:workerMonitoringFixture(),error:null},1],
    [(fn,s)=>getAdminIntegrity(fn,true,s),{ran:false,results:[],checkIds:integrityCandidateIds},1+integrityCandidateIds.length],
  ];
  const within=async task=>{
    let timer;
    try{return await Promise.race([task,new Promise((_,fail)=>{
      timer=setTimeout(()=>fail(Error("retired diagnostic still pending")),1000);
    })]);}finally{clearTimeout(timer);}
  };
  for(const [read,dto,validCalls] of cases)for(const mode of ["resolve","reject","throw","pending"]){
    const body=inc=>({cancel(){inc();if(mode==="reject")return Promise.reject(Error("cancel"));
      if(mode==="throw")throw Error("cancel");if(mode==="pending")return new Promise(()=>{});
      return Promise.resolve();}});
    for(const [status,mime,range,expected] of [[200,"application/json",null,"ok"],
      [200,"text/html",null,"invalid"],[200,"application/json","","invalid"],[206,"application/json",null,"invalid"],
      [401,null,null,"anonymous"],[403,null,null,"forbidden"],[404,null,null,"notFound"],
      [501,null,null,"unsupported"],[503,null,null,"unavailable"]]){
      let reads=0,cancels=0,calls=0;
      const controller=new AbortController();
      const result=await within(read(async(url,init)=>{
        calls++;assert.equal(init.signal,controller.signal);assert.equal(init.redirect,"manual");
        return {status,ok:status>=200&&status<300,type:"basic",
          headers:{get:n=>n==="content-type"?mime:n==="content-range"?range:null},
          json:async()=>{reads++;return status===403?{redirect:"/dashboard"}:validDiagnosticTransportDto(url,dto);},body:body(()=>cancels++)};
      },controller.signal));
      if(expected==="invalid")assert.deepEqual(result,{status:"ok",data:{diagnosticError:"invalid_receipt"}});
      else {assert.equal(result.status,expected);if(expected==="ok")assert.equal(result.data.diagnosticError,undefined);
        if(expected==="forbidden")assert.equal(result.redirect,"/dashboard");}
      const decoded=expected==="ok"||expected==="forbidden";
      const expectedCalls=expected==="ok"?validCalls:1;
      assert.equal(reads,expected==="ok"?validCalls:decoded?1:0);assert.equal(cancels,decoded?0:1);assert.equal(calls,expectedCalls);
      assert.equal(getEventListeners(controller.signal,"abort").length,0);
    }
    for(const phase of ["headers","body200","body403"])for(const timing of ["late","resolved-before-abort"]){
      const controller=new AbortController();let calls=0,reads=0,cancels=0,release,enter;
      const blocked=new Promise(ok=>release=ok),started=new Promise(ok=>enter=ok);
      const status=phase==="body403"?403:200;
      const receipt={status,ok:status===200,type:"basic",headers:new Headers({"content-type":"application/json"}),
        json(){reads++;enter();return phase==="headers"?Promise.resolve(dto):blocked;},body:body(()=>cancels++)};
      const task=read((_url,init)=>{
        calls++;assert.equal(init.signal,controller.signal);
        if(phase==="headers"){enter();return blocked;}return Promise.resolve(receipt);
      },controller.signal);
      try{
        await within(started);
        if(timing==="resolved-before-abort")release(phase==="headers"?receipt:dto);
        controller.abort();
        assert.deepEqual(await within(task),{status:"unavailable"});
        if(timing==="late")release(phase==="headers"?receipt:dto);
        await new Promise(ok=>setImmediate(ok));
        assert.equal(calls,1);assert.equal(reads,phase==="headers"?0:1);
        assert.equal(cancels,phase==="headers"?1:0);
        assert.equal(getEventListeners(controller.signal,"abort").length,0);
      }finally{controller.abort();release(phase==="headers"?receipt:dto);}
    }
  }
});
test("MIG-0736 U03: aborted serial diagnostics discard partial results and never start another selected check",async()=>{
  const {getEventListeners}=await import("node:events");
  const ids=Object.values(integrityFixtureAreas).flat();
  const cases=[
    {read:(fn,s)=>getAdminHealth(fn,true,s),count:deepIds.length,
      payload:(path,i)=>i===0?{status:"all",error:null,results:[],checkIds:deepIds}:
        {status:"all",error:null,results:[deepResults.find(row=>row.id===path.split("/").at(-1))]}},
    {read:(fn,s)=>getAdminIntegrity(fn,true,s),count:ids.length,
      payload:(path,i)=>{const id=path.split("/").at(-1);return i===0?{ran:false,results:[],checkIds:ids}:
        {ran:true,results:id.startsWith("staff_")?[]:[integrityCandidateRow(id,0)]};}},
  ];
  const within=async task=>{let timer;try{return await Promise.race([task,new Promise((_,fail)=>{
    timer=setTimeout(()=>fail(Error("serial retirement pending")),1000);
  })]);}finally{clearTimeout(timer);}};
  for(const {read,count,payload} of cases)for(const stall of [0,1,Math.floor(count/2),count])
    for(const phase of ["headers","body"])for(const late of ["success","reject","never"]){
      const controller=new AbortController();const called=[];
      let release,fail,enter,reads=0,cancels=0;
      const blocked=new Promise((ok,reject)=>{release=ok;fail=reject;});
      const started=new Promise(ok=>enter=ok);let receipt,dto;
      const pending=read(async(path,init)=>{
        const index=called.length;called.push(path);assert.equal(init.signal,controller.signal);
        const data=payload(path,index);
        if(index!==stall)return response(200,data);
        dto=data;
        receipt={status:200,ok:true,type:"basic",headers:new Headers({"content-type":"application/json"}),
          json(){reads++;if(phase==="body"){enter();return blocked;}return Promise.resolve(data);},
          body:{cancel(){cancels++;return new Promise(()=>{});}}};
        if(phase==="headers"){enter();return blocked;}return receipt;
      },controller.signal);
      try{
        await within(started);controller.abort();
        assert.deepEqual(await within(pending),{status:"unavailable"});
        if(late==="success")release(phase==="headers"?receipt:dto);
        if(late==="reject")fail(Error("late transport"));
        await new Promise(ok=>setImmediate(ok));
        assert.equal(called.length,stall+1);assert.equal(reads,phase==="body"?1:0);
        assert.equal(cancels,phase==="headers"&&late==="success"?1:0);
        assert.equal(getEventListeners(controller.signal,"abort").length,0);
      }finally{controller.abort();}
    }
});

test("MIG-0736 U03: like_count_drift 503 hold and custom integrity 100-row/48KiB 503 fail closed without partial results", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test" });
  const keys = ["window", "document", "navigator", "HTMLElement", "Node", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const cleanDeep = deepResults.map(row => row.status === "warn" ? { ...row, status: "ok", count: 0, samples: [] } : row);
  const likeIndex = deepIds.indexOf("like_count_drift");
  const customIndex = integrityCandidateIds.indexOf("staff_custom_json_invalid");
  assert.equal(likeIndex, 10);
  assert.equal(customIndex, 34);

  // Adapter-level: like_count_drift 503 stops immediately at check #11.
  const healthCalls = [];
  const healthFetch = async (url) => {
    healthCalls.push(url);
    if (url === "/api/admin-read/ops/health?deep=1") {
      return response(200, { status: "all", results: [], error: null, checkIds: deepIds });
    }
    const id = url.slice("/api/admin-read/ops/health/checks/".length);
    if (id === "like_count_drift") return response(503, { error: "unavailable" });
    return response(200, { status: "all", results: [cleanDeep.find(r => r.id === id)], error: null });
  };
  assert.deepEqual(await getAdminHealth(healthFetch, true), { status: "unavailable" });
  assert.deepEqual(healthCalls, [
    "/api/admin-read/ops/health?deep=1",
    ...deepIds.slice(0, likeIndex + 1).map(id => "/api/admin-read/ops/health/checks/" + id),
  ]);

  // Adapter-level: staff_custom_json_invalid 503 stops immediately at check #35.
  const integrityCalls = [];
  const integrityFetch = async (url) => {
    integrityCalls.push(url);
    if (url === "/api/admin-read/ops/integrity?run=1") {
      return response(200, { ran: false, results: [], checkIds: integrityCandidateIds });
    }
    const id = url.slice("/api/admin-read/ops/integrity/".length);
    if (id === "staff_custom_json_invalid") return response(503, { error: "unavailable" });
    return response(200, { ran: true, results: id.startsWith("staff_") ? [] : [integrityCandidateRow(id, 0)] });
  };
  assert.deepEqual(await getAdminIntegrity(integrityFetch, true), { status: "unavailable" });
  assert.deepEqual(integrityCalls, [
    "/api/admin-read/ops/integrity?run=1",
    ...integrityCandidateIds.slice(0, customIndex + 1).map(id => "/api/admin-read/ops/integrity/" + id),
  ]);

  // Mounted SPA screens: neither partial deep health nor partial integrity renders as clean.
  try {
    for (const key of keys) Object.defineProperty(globalThis, key, {
      configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
        : key === "ResizeObserver" ? class { observe() {} disconnect() {} } : dom.window[key],
    });
    const healthTarget = dom.window.document.createElement("div");
    dom.window.document.body.append(healthTarget);
    const healthRoot = createRoot(healthTarget);
    try {
      healthCalls.length = 0;
      await React.act(async () => {
        healthRoot.render(h(MemoryRouter, { initialEntries: ["/admin/health?deep=1"] }, h(AdminHealth, { fetchFn: healthFetch })));
      });
      assert.equal(healthCalls.length, likeIndex + 2);
      assert.equal(healthCalls.at(-1), "/api/admin-read/ops/health/checks/like_count_drift");
      assert.match(healthTarget.textContent, /診断結果を取得できませんでした/);
      assert.doesNotMatch(healthTarget.textContent, /WARN はありません|状態フィルタ/);
      assert.equal(healthTarget.querySelector("table"), null);
      const retry = [...healthTarget.querySelectorAll("button")].find(b => b.textContent.trim() === "最新状態を再チェック");
      assert.ok(retry, "manual retry remains available after like_count_drift 503 hold");
    } finally {
      await React.act(async () => healthRoot.unmount());
      healthTarget.remove();
    }

    const integrityTarget = dom.window.document.createElement("div");
    dom.window.document.body.append(integrityTarget);
    const integrityRoot = createRoot(integrityTarget);
    try {
      integrityCalls.length = 0;
      await React.act(async () => {
        integrityRoot.render(h(MemoryRouter, { initialEntries: ["/admin/health/integrity?run=1"] }, h(AdminIntegrity, { fetchFn: integrityFetch })));
      });
      assert.equal(integrityCalls.length, customIndex + 2);
      assert.equal(integrityCalls.at(-1), "/api/admin-read/ops/integrity/staff_custom_json_invalid");
      assert.match(integrityTarget.textContent, /診断結果を取得できませんでした/);
      assert.doesNotMatch(integrityTarget.textContent, /総検出件数|危険チェック|問題なし|candidate-fixture/);
      assert.equal(integrityTarget.querySelectorAll('[aria-label="診断集計"], article, pre').length, 0);
      assert.ok(integrityTarget.querySelector('.fn-card[role="alert"]'));
    } finally {
      await React.act(async () => integrityRoot.unmount());
      integrityTarget.remove();
    }
  } finally {
    for (const key of keys) {
      const descriptor = previous.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});


test("MIG-0736 U02: orphan_approved_xid rejects contradictory WARN/1 receipts with non-empty samples fail-closed", async () => {
  const mkRows = (override) => securityResults.map((item) =>
    item.id === "orphan_approved_xid" ? { ...item, ...override } : { ...item, count: 0, status: item.id === "public_api_leak" || item.id === "notification_table_mismatch" ? "info" : "ok", samples: [] }
  );

  // Contradictory WARN/1 with non-empty samples must fail closed
  const badData = await getAdminSecurity(async () => response(200, {
    status: "all", ran: true, results: mkRows({ status: "warn", count: 1, samples: ["x:bad-canary"] }), error: null,
  }), true);
  assert.equal(badData.status, "ok");
  const badHtml = render(h(AdminSecurityView, {
    data: badData, shouldRun: true, initialFilter: "all", onRefresh: () => {},
  }), "/admin/security?run=1");
  assert.match(badHtml, /診断結果を取得できませんでした/);
  assert.doesNotMatch(badHtml, /WARN はありません|状態フィルタ|<table|bad-canary/);

  // Legitimate failed-check WARN/1 with empty samples is accepted
  const failData = await getAdminSecurity(async () => response(200, {
    status: "all", ran: true, results: mkRows({ status: "warn", count: 1, samples: [] }), error: null,
  }), true);
  assert.equal(failData.status, "ok");
  const failHtml = render(h(AdminSecurityView, {
    data: failData, shouldRun: true, initialFilter: "all", onRefresh: () => {},
  }), "/admin/security?run=1");
  assert.match(failHtml, /セキュリティ WARN 1 件/);

  // Legitimate INFO/1 with sample is accepted
  const infoData = await getAdminSecurity(async () => response(200, {
    status: "all", ran: true, results: mkRows({ status: "info", count: 1, samples: ["x:ok-orphan"] }), error: null,
  }), true);
  assert.equal(infoData.status, "ok");
  const infoHtml = render(h(AdminSecurityView, {
    data: infoData, shouldRun: true, initialFilter: "all", onRefresh: () => {},
  }), "/admin/security?run=1");
  assert.match(infoHtml, /セキュリティ WARN はありません/);
  assert.match(infoHtml, /x:ok-orphan/);
});
