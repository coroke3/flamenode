import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { OpsRoutes } from "../.test-dist/apps/ops/src/routes/router.js";
import {
  moderationFilters, moderationReadPath, createAdminModerationApi,
} from "../.test-dist/apps/ops/src/api/adminModeration.js";
import { AdminModeration, AdminModerationContent, requestModerationFilterSubmit, onModerationReadCompleted, moderationGetSearchParams } from "../.test-dist/apps/ops/src/routes/admin/AdminModeration.js";
import { ModerationCaseStatusForm, parseModerationFormInput } from "../.test-dist/apps/ops/src/routes/admin/ModerationCaseStatusForm.js";
import { MODERATION_FLASH_KEY, parseModerationSaveNotice, storeModerationSaveNotice,
  consumeModerationSaveNotice, ModerationFlashNotice } from "../.test-dist/apps/ops/src/routes/admin/ModerationFlashNotice.js";

const resp = (status, payload) => new Response(JSON.stringify(payload), {
  status, headers: { "content-type": "application/json" },
});
const now = 1700000000;
const fixture = {
  type: "all", status: "open", overdue: true, now,
  cases: [{
    id: "case/1", video_id: "vid/1", case_type: "rights", status: "open",
    public_reason: "public", private_note: "<script>private</script>",
    due_at: now - 1, locked_until: null, attempt_count: 1,
    related_x_user_id: "x/1", created_by_user_id: null, resolved_by_user_id: null,
    created_at: now - 10, resolved_at: null, video_title: "video",
    video_status: "public", related_x_name: "creator",
  }],
};
test("MIG-0731 U03a: CURRENT filters and overdue=1 query semantics", () => {
  assert.deepEqual(moderationFilters(new URLSearchParams()), {
    type: "all", status: "open", overdue: false,
  });
  assert.deepEqual(moderationFilters(new URLSearchParams(
    "type=rights&status=resolved&overdue=1")), {
    type: "rights", status: "resolved", overdue: true,
  });
  assert.deepEqual(moderationFilters(new URLSearchParams(
    "type=unsupported&status=unknown&overdue=0")), {
    type: "all", status: "open", overdue: false,
  });
  assert.equal(moderationReadPath({ type: "rights", status: "open", overdue: true }),
    "/api/admin-read/moderation?type=rights&status=open&overdue=1");
});
test("MIG-0731 U03a-2: repeated search keys preserve CURRENT scalar fallback", () => {
  const cases = [
    ["type=rights&type=void", { type: "all", status: "open", overdue: false }],
    ["type=rights&type=rights", { type: "all", status: "open", overdue: false }],
    ["status=resolved&status=open", { type: "all", status: "open", overdue: false }],
    ["status=resolved&status=resolved", { type: "all", status: "open", overdue: false }],
    ["overdue=1&overdue=0", { type: "all", status: "open", overdue: false }],
    ["overdue=1&overdue=1", { type: "all", status: "open", overdue: false }],
    ["type=rights&status=resolved&overdue=1", { type: "rights", status: "resolved", overdue: true }],
  ];
  for (const [query, expected] of cases) {
    const filters = moderationFilters(new URLSearchParams(query));
    assert.deepEqual(filters, expected, query);
    if (query !== "type=rights&status=resolved&overdue=1") {
      assert.equal(moderationReadPath(filters), "/api/admin-read/moderation?type=all&status=open", query);
    }
  }
});
test("MIG-0731 U03a: protected GET/no-store, malformed and denied DTO fail closed", async () => {
  const calls = [];
  const api = createAdminModerationApi(async (path, init) => {
    calls.push({ path, init }); return resp(200, fixture);
  });
  const filters = moderationFilters(new URLSearchParams("overdue=1"));
  const ok = await api.list(filters);
  assert.equal(ok.status, "ok");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.method, "GET");
  const malformed = createAdminModerationApi(async () => resp(200, { ...fixture, cases: [{ id: "only" }] }));
  assert.deepEqual(await malformed.list(filters), { status: "unavailable" });
  const denied = createAdminModerationApi(async () => resp(403, { redirect: "https://evil.invalid" }));
  assert.deepEqual(await denied.list(filters), { status: "forbidden" });
  const unauthorized = createAdminModerationApi(async () => resp(401, {}));
  assert.deepEqual(await unauthorized.list(filters), { status: "anonymous" });
});
test("MIG-0731: moderation GET rejects redirected or opaque receipts and skips aborted transport", async () => {
  const filters = { type: "all", status: "open", overdue: true };
  for (const metadata of [
    ...[200, 401, 403, 404, 501].map(status => ({ status, redirected: true })),
    ...[301, 302, 303, 307, 308].map(status => ({ status, redirected: false })),
    { status: 0, type: "opaque" }, { status: 200, type: "opaque" },
    { status: 200, type: "opaqueredirect" },
    { status: 200, ok: true, type: "error" },
    { status: 200, ok: false, type: "basic" },
    { status: 200, ok: "true", type: "basic" },
    { status: 200, ok: true, headers: new Headers({ "Content-Range": "bytes 0-9/100" }) },
  ]) {
    let calls = 0, bodyReads = 0;
    const api = createAdminModerationApi(async (path, init) => {
      calls++;
      assert.equal(path, moderationReadPath(filters));
      assert.equal(init.redirect, "error");
      return { ...metadata, json: async () => { bodyReads++; return fixture; } };
    });
    assert.deepEqual(await api.list(filters), { status: "unavailable" });
    assert.equal(calls, 1);
    assert.equal(bodyReads, 0);
  }
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const api = createAdminModerationApi(async () => { calls++; return resp(200, fixture); });
  assert.deepEqual(await api.list(filters, controller.signal), { status: "unavailable" });
  assert.equal(calls, 0);
  assert.equal((await api.list(filters)).status, "ok");
  assert.equal(calls, 1);
});

test("MIG-0731: moderation receipt is pinned to sent filters despite caller mutation", async () => {
  const foreign = { ...fixture, type: "rights", status: "resolved", overdue: false,
    cases: [{ ...fixture.cases[0], status: "resolved" }] };
  for (const [payload, expected] of [[fixture, "ok"], [foreign, "unavailable"]]) {
    const filters = { type: "all", status: "open", overdue: true };
    let finish, calls = 0;
    const api = createAdminModerationApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin-read/moderation?type=all&status=open&overdue=1");
      assert.equal(init.redirect, "error");
      return new Promise(resolve => { finish = resolve; });
    });
    const pending = api.list(filters);
    Object.assign(filters, { type: "rights", status: "resolved", overdue: false });
    finish(resp(200, payload));
    const outcome = await pending;
    assert.equal(outcome.status, expected);
    assert.equal(calls, 1);
    if (expected === "ok") assert.equal(outcome.data.status, "open");
    else assert.equal("data" in outcome, false);
  }
});

test("MIG-0731 U03a: moderation receipt matches the exact Hono filters and 100-row cap", async () => {
  const row = fixture.cases[0];
  const filters = { type: "rights", status: "resolved", overdue: true };
  const matching = { ...fixture, type: "rights", status: "resolved",
    cases: [{ ...row, status: "resolved" }] };
  let calls = 0;
  const read = async (data, query, expected) => {
    const client = createAdminModerationApi(async (path, init) => {
      calls++;
      assert.equal(path, moderationReadPath(query));
      assert.equal(init.method, "GET");
      assert.equal(init.cache, "no-store");
      return resp(200, data);
    });
    const before = calls;
    assert.equal((await client.list(query)).status, expected);
    assert.equal(calls, before + 1);
  };
  const seed = matching.cases[0];
  for (const length of [0, 1, 99, 100, 101]) {
    await read({ ...matching, cases: Array.from({ length }, (_, i) => ({ ...seed, id: "case/" + i })) },
      filters, length <= 100 ? "ok" : "unavailable");
  }
  for (const patch of [{ type: "all" }, { status: "open" }, { overdue: false },
    { now: -1 }, { now: now + 0.5 }, { now: Number.MAX_SAFE_INTEGER + 1 }]) {
    await read({ ...matching, ...patch }, filters, "unavailable");
  }
  for (const patch of [{ id: "" }, { status: "open" }, { case_type: "void" },
    { due_at: null }, { due_at: now }, { due_at: now + 1 }]) {
    await read({ ...matching, cases: [{ ...seed, ...patch }] }, filters, "unavailable");
  }
  await read({ ...matching, cases: [seed, seed] }, filters, "unavailable");
  await read({ ...matching, cases: [seed, { ...seed, id: "case/a&b" }] }, filters, "ok");
  // No type predicate under all; status=all has the CURRENT open fallback.
  await read({ ...fixture, overdue: false, cases: [{ ...row, case_type: "legacy", due_at: null }] },
    { type: "all", status: "all", overdue: false }, "ok");
  await read({ ...fixture, overdue: false, cases: [] },
    { type: "unknown", status: "unknown", overdue: false }, "ok");
});

test("MIG-0731 U03a: moderation read preserves raw created_at descending order and ties", async () => {
  const filters = { type: "all", status: "open", overdue: true };
  const cases = [
    [[], "ok"], [[0], "ok"], [[-1], "ok"], [[now, now, 0, -1], "ok"],
    [[now * 1000, now, 0], "ok"], [[now, now * 1000], "unavailable"],
    [[0, 1], "unavailable"], [[now, now - 2, now - 1], "unavailable"],
    [[-2, -1], "unavailable"], [[now - 1, now - 1, now - 1], "ok"],
    [[NaN], "unavailable"], [[Infinity], "unavailable"],
    [[-Infinity], "unavailable"],
    [Array.from({ length: 100 }, (_, i) => now - i), "ok"],
    [Array.from({ length: 100 }, (_, i) => now - i + (i === 99 ? 2 : 0)), "unavailable"],
  ];
  for (const [timestamps, expected] of cases) {
    let calls = 0;
    const client = createAdminModerationApi(async (path, init) => {
      calls++;
      assert.equal(path, moderationReadPath(filters));
      assert.equal(init.method, "GET");
      assert.equal(init.cache, "no-store");
      return resp(200, { ...fixture, cases: timestamps.map((created_at, i) =>
        ({ ...fixture.cases[0], id: "case/" + i, created_at })) });
    });
    const result = await client.list(filters);
    assert.equal(result.status, expected, JSON.stringify(timestamps));
    if (result.status === "ok") assert.deepEqual(result.data.cases.map(row => row.created_at), timestamps);
    assert.equal(calls, 1);
  }
});

test("MIG-0731 U03a: unmounted display includes overdue + escaped private note, never write form", () => {
  const markup = renderToStaticMarkup(React.createElement(AdminModerationContent, {
    data: fixture, filters: { type: "all", status: "open", overdue: true },
  }));
  assert.match(markup, /期限切れのみ/);
  assert.match(markup, /fn-badge-danger/);
  assert.match(markup, /&lt;script&gt;private&lt;\/script&gt;/);
  assert.doesNotMatch(markup, /<script>/);
  assert.match(markup, /\/admin\/videos\/vid%2F1/);
  assert.match(markup, /\/user\/x%2F1/);
  assert.match(markup, /更新操作は未移植/);
  assert.doesNotMatch(markup, /\/api\/admin\/moderation/);
});


test("MIG-0731 U03a: shared CURRENT moderation table and empty state", () => {
  const filters = { type: "all", status: "open", overdue: false };
  const render = cases => renderToStaticMarkup(React.createElement(AdminModerationContent, {
    data: { ...fixture, overdue: false, cases }, filters,
  }));
  for (const html of [render(fixture.cases), render([])]) {
    assert.match(html, /class="fn-hscroll-surface"/);
    assert.match(html, /class="fn-table-scroll fn-scroll-affordance"/);
    assert.match(html, /横にスクロールして全体を表示できます/);
    assert.match(html, /<table class="fn-table"/);
    assert.match(html, /<th>理由\/メモ<\/th>/);
    assert.match(html, /closed case は必要時だけフィルタで開きます。/);
  }
  const full = render(fixture.cases);
  assert.match(full, /<div class="fn-muted" style="font-size:11px">attempt 1<\/div>/);
  assert.match(full, /max-width:320px/);
  assert.match(full, /white-space:pre-wrap;font-size:12px/);
  assert.match(full, /&lt;script&gt;private&lt;\/script&gt;/);
  const empty = render([]);
  assert.match(empty, /<td colSpan="7"/i);
  assert.match(empty, /<span class="fn-muted fn-text-sm">該当するケースはありません。<\/span>/);
  assert.doesNotMatch(empty, /更新操作は未移植|private&lt;/);
});

test("MIG-0731 U03a: CURRENT deadline JST and open/terminal badge parity", () => {
  const boundary = Date.UTC(2023, 11, 31, 15, 0, 0) / 1000;
  for (const status of ["open", "resolved", "rejected", "expired", "cancelled"]) {
    for (const due_at of [null, 0, boundary - 1, boundary, boundary + 1]) {
      const row = { ...fixture.cases[0], status, due_at, locked_until: boundary };
      const markup = renderToStaticMarkup(React.createElement(AdminModerationContent, {
        data: { ...fixture, now: boundary, cases: [row] },
        filters: { type: "all", status: "open", overdue: false },
      }));
      const overdue = status === "open" && due_at !== null && due_at < boundary;
      const badge = overdue ? "fn-badge-danger" : status === "open" ? "fn-badge-warning" : "fn-badge-soft";
      assert.ok(markup.includes('class="fn-badge ' + badge + '"'), status + "/" + due_at);
      assert.ok(markup.includes("lock: 2024/01/01 00:00"));
      const due = !due_at ? "-" : due_at < boundary ? "2023/12/31 23:59" : "2024/01/01 00:00";
      assert.ok(markup.includes("due: " + due), status + "/" + due_at);
    }
  }
});

test("MIG-0731 U03a: CURRENT filter auto-submits the exact GET form", () => {
  let submitted = 0;
  requestModerationFilterSubmit({ requestSubmit() { submitted++; } });
  requestModerationFilterSubmit(null);
  assert.equal(submitted, 1);
  const markup = renderToStaticMarkup(React.createElement(AdminModerationContent, {
    data: { ...fixture, cases: [] },
    filters: { type: "rights", status: "resolved", overdue: true },
  }));
  assert.ok(markup.includes('action="/admin/moderation"'));
  assert.match(markup, /name="type"/);
  assert.match(markup, /name="status"/);
  assert.match(markup, /name="overdue"/);
  assert.match(markup, /value="1"/);
});

test("MIG-0731 U03: moderation auto-submit fallback preserves validation and SPA/native GET", () => {
  for (const [noValidate, valid, cancelled, expected] of [
    [false, false, false, ["check", "report"]],
    [false, true, true, ["check", "dispatch"]],
    [false, true, false, ["check", "dispatch", "native"]],
    [true, false, true, ["dispatch"]],
    [true, false, false, ["dispatch", "native"]],
  ]) {
    const calls = [];
    const form = {
      noValidate, checkValidity() { calls.push("check"); return valid; },
      reportValidity() { calls.push("report"); },
      dispatchEvent(event) {
        calls.push("dispatch");
        assert.equal(event.type, "submit");
        assert.equal(event.bubbles, true);
        assert.equal(event.cancelable, true);
        if (cancelled) event.preventDefault();
        return !event.defaultPrevented;
      },
      submit() { calls.push("native"); },
    };
    requestModerationFilterSubmit(form);
    assert.deepEqual(calls, expected);
  }
  let calls = 0;
  const modern = { requestSubmit() { assert.equal(this, modern); calls++; },
    checkValidity() { throw Error("native requestSubmit owns validation"); } };
  requestModerationFilterSubmit(modern);
  assert.equal(calls, 1);
  // Actual DOM fallback event must use the form's realm, not Node's Event.
  const dom = new JSDOM('<form method="get"><select name="type"><option value="rights" selected>rights</option></select></form>');
  const form = dom.window.document.querySelector("form");
  Object.defineProperty(form, "requestSubmit", { value: undefined });
  let params;
  form.addEventListener("submit", event => {
    event.preventDefault();
    params = moderationGetSearchParams(new dom.window.FormData(form)).toString();
  });
  requestModerationFilterSubmit(form);
  assert.equal(params, "type=rights");
  dom.window.close();
});

test("MIG-0731 U03 form: correct SA-044 path, body, no-store and safe failure handling", async () => {
  const calls = [];
  const client = createAdminModerationApi(async (path, init) => {
    calls.push({ path, init }); return resp(200, { ok: true, message: "saved", pendingPublicReflection: true });
  });
  const good = await client.resolveCase("case/a&b", {
    status: "resolved", video_status: "private", private_note: "reason",
  });
  assert.deepEqual(good, { status: "ok", data: {
    ok: true, message: "saved", pendingPublicReflection: true,
  } });
  assert.equal(calls[0].path, "/api/admin/moderation/cases/case%2Fa%26b/status");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(calls[0].init.cache, "no-store");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    status: "resolved", video_status: "private", private_note: "reason",
  });
  assert.deepEqual(await client.resolveCase("", {
    status: "resolved", video_status: "", private_note: "",
  }), { status: "unavailable" });
  assert.equal(calls.length, 1);
  const invalid = createAdminModerationApi(async () => resp(200, { ok: "yes" }));
  // A malformed write receipt may follow a committed mutation; it is unverified,
  // not a known no-commit application error. Read-side unavailable is unchanged.
  assert.deepEqual(await invalid.resolveCase("c1", {
    status: "resolved", video_status: "", private_note: "",
  }), { status: "unverified" });
  const schemaInvalidSuccess = createAdminModerationApi(async () =>
    resp(200, { ok: true, message: 123 }));
  assert.deepEqual(await schemaInvalidSuccess.resolveCase("c1", {
    status: "resolved", video_status: "", private_note: "",
  }), { status: "unverified" });
  const anonymous = createAdminModerationApi(async () => resp(401, { ok: false }));
  assert.deepEqual(await anonymous.resolveCase("c1", {
    status: "resolved", video_status: "", private_note: "",
  }), { status: "anonymous" });
  const proxyError = createAdminModerationApi(async () => resp(501, { ok: true }));
  assert.deepEqual(await proxyError.resolveCase("c1", {
    status: "resolved", video_status: "", private_note: "",
  }), { status: "unverified" });
});
test("MIG-0731 U03 form: mirrors CURRENT status/video/note controls but remains unmounted", () => {
  const html = renderToStaticMarkup(React.createElement(ModerationCaseStatusForm, {
    caseId: "c1", onSaved() {}, onAccessRevoked() {},
  }));
  for (const item of ["resolved", "rejected", "cancelled", "expired", "pending", "public", "private", "voided"]) {
    assert.match(html, new RegExp('value="' + item + '"'));
  }
  assert.match(html, /name="private_note"/);
  assert.match(html, /maxLength="2000"/i);
  const formData = new FormData();
  formData.set("status", "rejected");
  formData.set("video_status", "voided");
  formData.set("private_note", "reviewed");
  assert.deepEqual(parseModerationFormInput(formData), {
    ok: true, body: { status: "rejected", video_status: "voided", private_note: "reviewed" },
  });
  formData.set("status", "open");
  assert.deepEqual(parseModerationFormInput(formData), { ok: false });
  formData.set("status", "resolved");
  formData.set("private_note", "x".repeat(2001));
  assert.deepEqual(parseModerationFormInput(formData), { ok: false });
});
test("MIG-0731 U03 flash: exact session key, one-shot display, rejection of malicious persisted data", () => {
  assert.equal(MODERATION_FLASH_KEY, "flamenode:moderation-save-notice");
  const map = new Map();
  const storage = {
    setItem(k, v) { map.set(k, v); },
    getItem(k) { return map.get(k) ?? null; },
    removeItem(k) { map.delete(k); },
  };
  storeModerationSaveNotice({
    message: "saved", pendingPublicReflection: true,
  }, storage);
  assert.deepEqual(consumeModerationSaveNotice(storage), {
    message: "saved", pendingPublicReflection: true,
  });
  assert.equal(consumeModerationSaveNotice(storage), null, "consumed only once");
  assert.equal(parseModerationSaveNotice('{"message":"ok","style":{"color":"red"}}').message, "ok");
  for (const raw of ["", "{", "null", "[]", '{"message":""}',
    '{"message":{},"pendingPublicReflection":true}',
    '{"message":"good","pendingPublicReflection":"true"}', "x".repeat(4097)]) {
    assert.equal(parseModerationSaveNotice(raw), null);
  }
  const inaccessible = { setItem() { throw Error("blocked"); },
    getItem() { throw Error("blocked"); }, removeItem() { throw Error("blocked"); } };
  assert.doesNotThrow(() => storeModerationSaveNotice({ message: "ok" }, inaccessible));
  assert.equal(consumeModerationSaveNotice(inaccessible), null);
  assert.equal(renderToStaticMarkup(React.createElement(ModerationFlashNotice)), "");
});

test("MIG-0731 U03 T04: unmounted screen wires open-case form and one-shot refresh candidate", () => {
  const html = renderToStaticMarkup(React.createElement(AdminModerationContent, {
    data: fixture, filters: { type: "all", status: "open", overdue: false },
    onSaved() {}, onAccessRevoked() {},
  }));
  assert.match(html, /name="id" value="case\/1"/);
  assert.match(html, /name="status"/);
  assert.match(html, /name="video_status"/);
  assert.match(html, /name="private_note"/);
  assert.doesNotMatch(html, /更新操作は未移植/);
  const terminal = renderToStaticMarkup(React.createElement(AdminModerationContent, {
    data: { ...fixture, cases: [{ ...fixture.cases[0], status: "resolved" }] },
    filters: { type: "all", status: "resolved", overdue: false },
    onSaved() {}, onAccessRevoked() {},
  }));
  assert.match(terminal, /\/admin\/audit\?table=video_moderation_cases&amp;record=case%2F1/);
  assert.doesNotMatch(terminal, /name="private_note"/);
});

test("MIG-0731 U03 T04: success flash is gated by finished authorized GET, not refresh request", () => {
  let consumed = 0;
  const fire = () => { consumed++; };
  const valid = { status: "ok", data: fixture };
  onModerationReadCompleted({ aborted: false }, valid, fire);
  assert.equal(consumed, 1);
  onModerationReadCompleted({ aborted: true }, valid, fire);
  onModerationReadCompleted({ aborted: false }, { status: "anonymous" }, fire);
  onModerationReadCompleted({ aborted: false }, { status: "forbidden" }, fire);
  onModerationReadCompleted({ aborted: false }, { status: "unavailable" }, fire);
  onModerationReadCompleted({ aborted: false }, { status: "notFound" }, fire);
  assert.equal(consumed, 1, "no flash before success or after abort/denial/error");
});

test("MIG-0731 U03: SPA filter preserves GET semantics and strips unselected overdue", () => {
  const fd = new FormData();
  fd.set("type", "rights");
  fd.set("status", "rejected");
  fd.set("overdue", "1");
  assert.equal(moderationGetSearchParams(fd).toString(), "type=rights&status=rejected&overdue=1");
  fd.delete("overdue");
  assert.equal(moderationGetSearchParams(fd).toString(), "type=rights&status=rejected");
  fd.set("extraneous", "secret");
  assert.equal(moderationGetSearchParams(fd).has("extraneous"), false);
  const markup = renderToStaticMarkup(React.createElement(AdminModerationContent, {
    data: { ...fixture, cases: [] },
    filters: { type: "rights", status: "rejected", overdue: false },
    onFilterChange() {},
  }));
  assert.match(markup, /method="get"/);
  assert.ok(markup.includes('action="/admin/moderation"'));
  assert.match(markup, /name="type"/);
  assert.match(markup, /name="status"/);
});


test("MIG-0731 U03: SA-044 rejects unsafe target IDs and redirect/opaque receipts before decoding", async () => {
  const body = { status: "resolved", video_status: "", private_note: "PRIVATE_NOTE_CANARY" };
  let calls = 0;
  const invalid = createAdminModerationApi(async () => { calls++; return resp(200, { ok: true }); });
  for (const id of ["", " ", " case", "case ", "\u3000case", ".", "..", "c\u0000x", "c\nx", "c\u007fx", "\uD800", "\uDC00", null, undefined, 1]) {
    assert.deepEqual(await invalid.resolveCase(id, body), { status: "unavailable" }, String(id));
  }
  assert.equal(calls, 0);
  for (const receipt of [
    { status: 307 }, { status: 308 }, { status: 302 },
    { status: 0, type: "opaqueredirect" }, { status: 0, type: "opaque" },
    { status: 200, redirected: true }, { status: 401, redirected: true },
    { status: 403, redirected: true },
  ]) {
    let reads = 0;
    const before = calls;
    const api = createAdminModerationApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin/moderation/cases/case%2F1/status");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.deepEqual(JSON.parse(init.body), body);
      return {
        ok: receipt.status === 200,
        ...receipt,
        async json() { reads++; return { ok: true, message: "PRIVATE_REDIRECT_CANARY" }; },
      };
    });
    assert.deepEqual(await api.resolveCase("case/1", body), { status: "unverified" });
    assert.equal(calls, before + 1);
    assert.equal(reads, 0);
  }
  const before = calls;
  assert.deepEqual(await invalid.resolveCase("case/1", body), { status: "ok", data: { ok: true } });
  assert.equal(calls, before + 1);
});

test("MIG-0731 U03 SEC: SA-044 HTTP authorization denial precedes body parsing", async () => {
  const body = { status: "resolved", video_status: "", private_note: "" };
  const controls = [
    [resp(403, { ok: false, message: "denied", redirect: "https://evil.invalid" }), "forbidden"],
    [resp(403, { ok: true }), "forbidden"],
    [new Response("not json", { status: 403 }), "forbidden"],
    [new Response(null, { status: 403 }), "forbidden"],
    [resp(401, { ok: true }), "anonymous"],
  ];
  for (const [reply, status] of controls) {
    let reads = 0, posts = 0;
    reply.json = async () => { reads++; throw new Error("denial body must not be read"); };
    const client = createAdminModerationApi(async () => { posts++; return reply; });
    assert.deepEqual(await client.resolveCase("c1", body), { status });
    assert.equal(reads, 0);
    assert.equal(posts, 1);
  }
  const conflict = createAdminModerationApi(async () => resp(409, { ok: false, message: "conflict" }));
  assert.deepEqual(await conflict.resolveCase("c1", body), { status: "ok", data: { ok: false, message: "conflict" } });
  const malformed = createAdminModerationApi(async () => resp(200, { ok: "invalid" }));
  assert.deepEqual(await malformed.resolveCase("c1", body), { status: "unverified" });
});

test("MIG-0731 U03 SEC: mounted candidate hides all private cases before fixed denial navigation", async () => {
  for (const [reply, destination, unverified] of [
    [() => resp(403, { ok: false, message: "denied", redirect: "https://evil.invalid" }), "/dashboard", false],
    [() => resp(403, { ok: true }), "/dashboard", false],
    [() => new Response("invalid JSON", { status: 403 }), "/dashboard", false],
    [() => resp(401, { ok: true }), "/entry", false],
    [() => resp(409, { ok: false, message: "conflict" }), null, false],
    [() => resp(200, { ok: "invalid" }), null, true],
  ]) {
    const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/moderation" });
    const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "sessionStorage", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
    const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    for (const name of names) Object.defineProperty(globalThis, name, {
      configurable: true, writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "ResizeObserver"
        ? class { observe() {} disconnect() {} } : dom.window[name],
    });
    const target = dom.window.document.getElementById("root");
    const root = createRoot(target);
    let gets = 0, posts = 0;
    const navigations = [];
    const client = createAdminModerationApi(async (_path, init) => {
      if (init.method === "GET") {
        gets++;
        return resp(200, { ...fixture, overdue: false, cases: [...fixture.cases, { ...fixture.cases[0], id: "case/2", private_note: "SECOND_PRIVATE_NOTE" }] });
      }
      posts++;
      return reply();
    });
    function Screen() {
      const navigate = useNavigate();
      return React.createElement(AdminModeration, {
        client, navigateOnRevocation: (path) => {
          assert.equal(target.querySelector("table"), null);
          assert.doesNotMatch(target.textContent, /SECOND_PRIVATE_NOTE|<script>private<\/script>/);
          navigations.push(path);
          navigate(path, { replace: true });
        },
      });
    }
    try {
      await React.act(async () => root.render(React.createElement(MemoryRouter, {
        initialEntries: ["/admin/moderation"],
      }, React.createElement(Routes, null,
        React.createElement(Route, { path: "/admin/moderation", element: React.createElement(Screen) }),
        React.createElement(Route, { path: "/dashboard", element: React.createElement("p", null, "dashboard destination") }),
        React.createElement(Route, { path: "/entry", element: React.createElement("p", null, "entry destination") }),
      ))));
      assert.equal(gets, 1);
      assert.match(target.textContent, /SECOND_PRIVATE_NOTE/);
      const form = target.querySelector('input[name="id"]').form;
      const submit = () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await React.act(async () => { submit(); submit(); });
      assert.equal(posts, 1);
      assert.equal(gets, 1);
      assert.equal(dom.window.sessionStorage.getItem(MODERATION_FLASH_KEY), null);
      if (destination) {
        assert.deepEqual(navigations, [destination]);
        assert.equal(target.querySelector("table"), null);
        assert.match(target.textContent, new RegExp(destination.slice(1) + " destination"));
        await React.act(async () => { submit(); });
        assert.equal(posts, 1);
      } else {
        assert.deepEqual(navigations, []);
        assert.match(target.textContent, /SECOND_PRIVATE_NOTE/);
        assert.ok(target.querySelector('[role="alert"]'));
        assert.equal(form.querySelector('button[type="submit"]').disabled, unverified);
        if (unverified) {
          assert.match(target.querySelector('[role="alert"]').textContent, /再送信せず/);
          await React.act(async () => { submit(); });
          assert.equal(posts, 1, "unverified moderation write cannot be resubmitted");
        }
      }
    } finally {
      await React.act(async () => root.unmount());
      dom.window.close();
      for (const name of names) {
        if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
        else delete globalThis[name];
      }
    }
  }
});


test("MIG-0731 U03 SEC: same-key GET authority loss fences concurrently pending case receipts", async (t) => {
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  const data = { ...fixture, cases: [
    ...fixture.cases,
    { ...fixture.cases[0], id: "case/2", private_note: "SECOND_PRIVATE_NOTE" },
    { ...fixture.cases[0], id: "case/3", private_note: "THIRD_PRIVATE_NOTE" },
  ] };
  const good = message => ({ status: "ok", data: { ok: true, message } });
  for (const [name, denial, order, destination] of [
    ["401 then late success in same turn", { status: "anonymous" }, "denial-first", "/entry"],
    ["403 then late success in same turn", { status: "forbidden" }, "denial-first", "/dashboard"],
    ["allowed 403 redirect and late success", { status: "forbidden", redirect: "/onboarding" }, "denial-first", "/onboarding"],
    ["success then 403 in same turn", { status: "forbidden" }, "success-first", "/dashboard"],
    ["403 commits before late success", { status: "forbidden" }, "separate", "/dashboard"],
    ["authorized GET and successful receipt", null, "authorized", null],
  ]) await t.test(name, async () => {
    const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "https://flamenode.invalid/admin/moderation" });
    const names = ["window", "document", "navigator", "HTMLElement", "Node", "FormData", "sessionStorage", "ResizeObserver", "IS_REACT_ACT_ENVIRONMENT"];
    const previous = Object.fromEntries(names.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    for (const key of names) Object.defineProperty(globalThis, key, {
      configurable: true, writable: true,
      value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "ResizeObserver"
        ? class { observe() {} disconnect() {} } : dom.window[key],
    });
    const target = dom.window.document.getElementById("root");
    const root = createRoot(target);
    const read = deferred(), second = deferred(), third = deferred();
    const posts = [], navigations = [];
    let gets = 0;
    const client = {
      async list(_filters, _signal) {
        gets++;
        if (gets === 2) return read.promise;
        return { status: "ok", data };
      },
      async resolveCase(id) {
        posts.push(id);
        if (id === "case/1") return good("SEED_SUCCESS");
        if (id === "case/2") return second.promise;
        return third.promise;
      },
    };
    // Deliberately keep the host's loader and navigation in the real React
    // lifecycle; inject only mapped API receipts to control settlement order.
    function Screen() {
      const navigate = useNavigate();
      return React.createElement(AdminModeration, {
        client, navigateOnRevocation: path => {
          assert.equal(target.querySelector("table") === null, true);
          assert.doesNotMatch(target.textContent, /SECOND_PRIVATE_NOTE|THIRD_PRIVATE_NOTE|LATE_SUCCESS/);
          navigations.push(path);
          navigate(path, { replace: true });
        },
      });
    }
    const submit = form => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    try {
      await React.act(async () => root.render(React.createElement(MemoryRouter, {
        initialEntries: ["/admin/moderation"],
      }, React.createElement(Routes, null,
        React.createElement(Route, { path: "/admin/moderation", element: React.createElement(Screen) }),
        ...["/entry", "/dashboard", "/onboarding"].map(path =>
          React.createElement(Route, { key: path, path, element: React.createElement("p", null, path + " destination") })),
      ))));
      assert.equal(gets, 1);
      const forms = [...target.querySelectorAll('input[name="id"]')].map(input => input.form);
      assert.equal(forms.length, 3);
      // Seed success starts a same-key refresh; the other two writes remain
      // independently pending while the authorized table is still mounted.
      await React.act(async () => { submit(forms[0]); });
      assert.equal(gets, 2);
      assert.match(target.textContent, /SECOND_PRIVATE_NOTE/);
      assert.doesNotMatch(target.textContent, /SEED_SUCCESS/);
      assert.match(dom.window.sessionStorage.getItem(MODERATION_FLASH_KEY) ?? "", /SEED_SUCCESS/);
      await React.act(async () => { submit(forms[1]); submit(forms[2]); submit(forms[1]); });
      assert.deepEqual(posts, ["case/1", "case/2", "case/3"]);
      if (order === "authorized") {
        await React.act(async () => { read.resolve({ status: "ok", data }); });
        assert.match(target.textContent, /SEED_SUCCESS/);
        assert.equal(dom.window.sessionStorage.getItem(MODERATION_FLASH_KEY), null);
        await React.act(async () => { second.resolve(good("CURRENT_SUCCESS")); });
        assert.equal(gets, 3);
        assert.match(target.textContent, /CURRENT_SUCCESS/);
        assert.equal(dom.window.sessionStorage.getItem(MODERATION_FLASH_KEY), null);
        await React.act(async () => { third.resolve({ status: "ok", data: { ok: false, message: "conflict" } }); });
        assert.deepEqual(navigations, []);
        assert.equal(gets, 3);
        assert.match(target.textContent, /conflict/);
      } else {
        // Resolve the promises without an intervening React commit in the
        // first two schedules. A separate schedule verifies unmount fencing.
        if (order === "separate") {
          await React.act(async () => { read.resolve(denial); });
          await React.act(async () => { second.resolve(good("LATE_SUCCESS")); third.resolve(good("LATE_SUCCESS_2")); });
        } else {
          await React.act(async () => {
            if (order === "success-first") second.resolve(good("LATE_SUCCESS"));
            read.resolve(denial);
            if (order === "denial-first") second.resolve(good("LATE_SUCCESS"));
            third.resolve(good("LATE_SUCCESS_2"));
          });
        }
        assert.deepEqual(navigations, [destination]);
        assert.equal(target.querySelector("table") === null, true);
        assert.match(target.textContent, new RegExp(destination + " destination"));
        assert.doesNotMatch(target.textContent, /SEED_SUCCESS|LATE_SUCCESS|SECOND_PRIVATE_NOTE|THIRD_PRIVATE_NOTE/);
        assert.equal(dom.window.sessionStorage.getItem(MODERATION_FLASH_KEY), null);
        assert.equal(gets, 2, "no additional GET once denial is mapped");
        await React.act(async () => { submit(forms[1]); submit(forms[2]); });
        assert.deepEqual(posts, ["case/1", "case/2", "case/3"]);
      }
    } finally {
      await React.act(async () => root.unmount());
      dom.window.close();
      for (const key of names) {
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key]);
        else delete globalThis[key];
      }
    }
  });
});


test("MIG-0731 U03: unaddressable case IDs never expose a mutation form", () => {
  const invalid = ["", ".", "..", " \t ", "  ", "\u0000", "c\n1", "\u007f", "\ud800", " 日本語😀 ", "c1 ", " c1"];
  const valid = ["c1", "case/1", "%2e", "日本語😀", "case 1"];
  const client = { resolveCase() { assert.fail("SSR must not call client"); } };
  const render = caseId => renderToStaticMarkup(React.createElement(ModerationCaseStatusForm, {
    caseId, client, onSaved() { assert.fail("SSR must not save"); },
    onAccessRevoked() { assert.fail("SSR must not revoke"); },
  }));
  for (const id of invalid) {
    const html = render(id);
    assert.match(html, /操作できないケースIDです/);
    assert.doesNotMatch(html, /<form\b|<button\b|<select\b/);
  }
  for (const id of valid) {
    const html = render(id);
    assert.match(html, /<form\b/);
    assert.match(html, /name="video_status"/);
    assert.doesNotMatch(html, /操作できないケースIDです/);
  }
});


test("MIG-0731 U03: moderation preserves legacy case rows without malformed or normalized navigation", () => {
  const row = fixture.cases[0];
  const safe = "a/b &?#+😀";
  const cases = [
    { ...row, id: "safe/" + safe, video_id: safe, related_x_user_id: safe, video_title: "Safe video", status: "resolved" },
    { ...row, id: "..", video_id: "..", related_x_user_id: ".", video_title: "Legacy dot video", status: "resolved" },
    { ...row, id: "legacy\ud800", video_id: "\ud800", related_x_user_id: "x\n1", video_title: "Legacy malformed video", status: "resolved" },
    { ...row, id: "missing", video_id: "", related_x_user_id: null, video_title: "Missing video ID", status: "resolved" },
  ];
  const html = renderToStaticMarkup(React.createElement(AdminModerationContent, {
    data: { ...fixture, status: "resolved", cases },
    filters: { type: "all", status: "resolved", overdue: true },
  }));
  const dom = new JSDOM(html);
  try {
    const rows = [...dom.window.document.querySelectorAll("tbody tr")];
    assert.equal(rows.length, cases.length);
    const hrefs = row => [...row.querySelectorAll("a")].map(a => a.getAttribute("href"));
    assert.deepEqual(hrefs(rows[0]), [
      "/admin/videos/" + encodeURIComponent(safe),
      "/user/" + encodeURIComponent(safe),
      "/admin/audit?table=video_moderation_cases&record=" + encodeURIComponent("safe/" + safe),
    ]);
    assert.deepEqual(hrefs(rows[1]), [null, null, "/admin/audit?table=video_moderation_cases&record=.."]);
    assert.deepEqual(hrefs(rows[2]), [null, null, null]);
    assert.deepEqual(hrefs(rows[3]), [null, "/admin/audit?table=video_moderation_cases&record=missing"]);
    for (const [i, item] of cases.entries()) assert.ok(rows[i].textContent.includes(item.video_title));
    assert.equal(dom.window.document.querySelectorAll('form input[name="id"]').length, 0);
  } finally { dom.window.close(); }
});


test("MIG-0731 U03a: OpsRoutes mounts the protected moderation GET screen without exposing SA-044 writes", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "https://flamenode.invalid/admin/moderation",
  });
  const names = [
    "window", "document", "navigator", "Element", "HTMLElement",
    "HTMLInputElement", "HTMLSelectElement", "Node", "FormData", "Event",
    "MouseEvent", "sessionStorage", "IS_REACT_ACT_ENVIRONMENT", "fetch",
    "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame",
  ];
  const previous = Object.fromEntries(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const raf = (callback) => setTimeout(callback, 0);
  const caf = (id) => clearTimeout(id);
  dom.window.requestAnimationFrame = raf;
  dom.window.cancelAnimationFrame = caf;
  dom.window.matchMedia = () => ({
    matches: false, media: "", onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent() { return false; },
  });
  const requests = [];
  let moderationReads = 0;
  let settleRetry;
  const fetchFn = async (path, init = {}) => {
    requests.push({ path: String(path), init });
    if (String(path).startsWith("/api/admin-read/moderation?")) {
      moderationReads++;
      if (moderationReads === 1) return resp(503, {});
      if (moderationReads === 2) return resp(200, { ...fixture, type: "void" });
      if (moderationReads === 3) return new Promise(resolve => {
        settleRetry = () => resolve(resp(200, { ...fixture, type: "rights" }));
      });
      return resp(200, { ...fixture, type: "rights" });
    }
    if (String(path).startsWith("/api/admin-read/cost-guard-banner")) {
      return resp(200, { mode: "normal", reason: null });
    }
    return resp(404, {});
  };
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true, writable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true
      : name === "fetch" ? fetchFn
      : name === "ResizeObserver" ? class { observe() {} unobserve() {} disconnect() {} }
      : name === "requestAnimationFrame" ? raf
      : name === "cancelAnimationFrame" ? caf
      : dom.window[name],
  });
  const target = dom.window.document.getElementById("root");
  const root = createRoot(target);
  const adminApi = {
    getSummary: async () => ({
      status: "ok",
      summary: { loggedIn: true, role: "admin", canAccessAdmin: true, canAccessManage: true },
    }),
    checkManageNavigation: async () => "allow",
  };
  try {
    await React.act(async () => root.render(React.createElement(MemoryRouter, {
      initialEntries: ["/admin/moderation?type=rights&status=open&overdue=1"],
    }, React.createElement(OpsRoutes, { api: adminApi }))));
    await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    const error = () => [...target.querySelectorAll('[role="alert"]')]
      .find(node => node.textContent.includes("モデレーション情報を取得できませんでした"));
    const retry = async () => {
      const button = error()?.querySelector("button");
      assert.ok(button, "recoverable GET failure must provide retry");
      assert.equal(button.textContent.trim(), "再試行");
      await React.act(async () => button.click());
    };
    const noPrivateRows = () => {
      assert.doesNotMatch(target.textContent, /<script>private<\/script>|更新操作は未移植/);
      assert.equal(target.querySelector('form[action="/admin/moderation"]'), null);
      assert.equal(target.querySelector('[name="private_note"]'), null);
      assert.equal(target.querySelector('input[name="id"]'), null);
    };
    assert.ok(error());
    noPrivateRows();
    assert.equal(moderationReads, 1);
    await retry(); // structurally valid, wrong filter receipt must fail closed
    assert.ok(error());
    noPrivateRows();
    assert.equal(moderationReads, 2);
    await retry(); // delayed authoritative read replaces failure with loading
    assert.equal(error(), undefined);
    noPrivateRows();
    assert.ok(target.querySelector('[role="status"][aria-busy="true"]'));
    assert.equal(moderationReads, 3);
    assert.equal(typeof settleRetry, "function");
    await React.act(async () => settleRetry());
    assert.equal(error(), undefined);
    assert.match(target.textContent, /モデレーション/);
    assert.match(target.textContent, /更新操作は未移植/);
    assert.match(target.textContent, /<script>private<\/script>/);
    assert.equal(target.querySelector('select[name="type"]').value, "rights");
    assert.equal(target.querySelector('select[name="status"]').value, "open");
    assert.equal(target.querySelector('input[name="overdue"]').checked, true);
    assert.doesNotMatch(target.textContent, /移行準備中/);
    assert.equal(target.querySelector('form[method="get"]')?.getAttribute("action"), "/admin/moderation");
    assert.equal(target.querySelector('input[name="id"]'), null);
    assert.equal(target.querySelector('[name="private_note"]'), null);
    const reads = requests.filter(item => item.path.startsWith("/api/admin-read/moderation?"));
    assert.equal(reads.length, 3, "one initial GET and one per explicit retry");
    for (const read of reads) {
      assert.equal(read.path, "/api/admin-read/moderation?type=rights&status=open&overdue=1");
      assert.equal(read.init.method, "GET");
      assert.equal(read.init.credentials, "same-origin");
      assert.equal(read.init.cache, "no-store");
      assert.equal(read.init.redirect, "error");
    }
    assert.equal(requests.some(item => item.init.method === "POST"), false,
      "the read-only route must not emit the unimplemented SA-044 mutation");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
    for (const name of names) {
      if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
      else delete globalThis[name];
    }
  }
});

test("MIG-0731 U03: staged moderation mutation rejects incomplete or contradictory receipts", async () => {
  const command={status:"resolved",video_status:"",private_note:"private fixture"};
  for(const status of [200,400,404,409,413]){
    for(const metadata of [{ok:status===200,type:"basic",range:null},
      {ok:status!==200,type:"basic",range:null},{ok:status===200,type:"error",range:null},
      {ok:status===200,type:"basic",range:""},{ok:status===200,type:"basic",range:"bytes 0-9/100"}]){
      let calls=0,reads=0;
      const api=createAdminModerationApi(async(path,init)=>{
        calls++;
        assert.equal(path,"/api/admin/moderation/cases/case%2F1/status");
        assert.equal(init.method,"POST");assert.equal(init.redirect,"error");
        assert.deepEqual(JSON.parse(init.body),command);
        return {status,ok:metadata.ok,type:metadata.type,headers:{get:name=>name==="content-type"?"application/json":metadata.range},
          json:async()=>{reads++;return status===200?{ok:true}:{ok:false,message:"VALIDATION"}}};
      });
      const coherent=metadata.ok===(status===200)&&metadata.type==="basic"&&metadata.range===null;
      const result=await api.resolveCase("case/1",command);
      assert.equal(result.status,coherent?"ok":"unverified");
      if(coherent)assert.equal(result.data.ok,status===200);
      else assert.deepEqual(result,{status:"unverified"});
      assert.equal(calls,1);assert.equal(reads,coherent?1:0);
    }
  }
});

test("MIG-0731 U03: staged moderation never accepts a non-JSON write receipt", async () => {
  const command = { status: "resolved", video_status: "", private_note: "private fixture" };
  for (const status of [200,400,401,403,409,503]) {
    for (const mime of [null,"text/html","application/jsonp","application/json","Application/JSON; charset=UTF-8"]) {
      let calls=0, reads=0;
      const api=createAdminModerationApi(async (path,init)=>{
        calls++;
        assert.equal(path,"/api/admin/moderation/cases/case%2F1/status");
        assert.equal(init.redirect,"error");
        const headers=new Headers();
        if(mime!==null)headers.set("content-type",mime);
        return {status,ok:status===200,type:"basic",headers,
          json:async()=>{reads++;return status===200?{ok:true}:{ok:false,message:"VALIDATION"}}};
      });
      const admitted=[200,400,409].includes(status)&&mime!==null&&mime.toLowerCase().startsWith("application/json")&&mime!=="application/jsonp";
      const got=await api.resolveCase("case/1",command);
      assert.equal(got.status,status===401?"anonymous":status===403?"forbidden":admitted?"ok":"unverified");
      assert.equal(calls,1);assert.equal(reads,admitted?1:0);
    }
  }
});

test("MIG-0731 U03: stalled final SA-044 JSON receipt is unverified without replay",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  for(const status of [200,400,404,409,413])for(const late of ["resolve","reject"]){
    let enter,release,fail,calls=0,reads=0;
    const entered=new Promise(resolve=>{enter=resolve;});
    const body=new Promise((resolve,reject)=>{release=resolve;fail=reject;});
    const api=createAdminModerationApi(async(path,init)=>{
      calls++;
      assert.equal(path,"/api/admin/moderation/cases/case%2F1/status");
      assert.equal(init.method,"POST");
      return {status,ok:status===200,type:"basic",redirected:false,
        headers:new Headers({"content-type":"application/json"}),json:()=>{reads++;enter();return body;}};
    });
    const pending=api.resolveCase("case/1",{status:"resolved",video_status:"",private_note:"note"});
    await entered;
    t.mock.timers.tick(5_000);
    assert.deepEqual(await pending,{status:"unverified"});
    if(late==="resolve")release({ok:status===200,message:"late"});
    else fail(new Error("late PRIVATE_PROVIDER"));
    await Promise.resolve();
    assert.deepEqual(await pending,{status:"unverified"});
    assert.equal(calls,1);assert.equal(reads,1);
  }
});
