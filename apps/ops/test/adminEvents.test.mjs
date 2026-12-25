import test from "node:test";
import assert from "node:assert/strict";
import { readManageEventEdit } from "../.test-dist/apps/ops/src/api/eventLifecycle.js";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes, useLocation, createMemoryRouter, RouterProvider } from "react-router-dom";
import { JSDOM } from "jsdom";
import { DeleteEventTemplateButton } from "../.test-dist/apps/ops/src/routes/admin/DeleteEventTemplateButton.js";
import {
  deleteAdminEventTemplate, eventDisplayState, eventIndexQuery, formatEventUnix,
  readAdminEvents, readAdminEventTemplates, readAdminEventNew,
} from "../.test-dist/apps/ops/src/api/adminEvents.js";
import {
  addEventsToGroup,
  createAdminEventGroupsApi,
  createEventGroup,
  deleteEventGroup,
  eventGroupPublicHref,
  eventGroupsQuery,
  readAdminEventGroupDetail,
  readAdminEventGroups,
  removeEventFromGroup,
  searchEventGroupEventOptions,
  updateEventGroup,
} from "../.test-dist/apps/ops/src/api/adminEventGroups.js";
import { AdminEvents } from "../.test-dist/apps/ops/src/routes/admin/AdminEvents.js";
import { EventTemplates } from "../.test-dist/apps/ops/src/routes/admin/EventTemplates.js";
import { EventNew } from "../.test-dist/apps/ops/src/routes/admin/EventNew.js";
import { EventEdit, createEventEditMutationGate } from "../.test-dist/apps/ops/src/routes/manage/EventEdit.js";
import { RenameEventIdForm } from "../.test-dist/apps/ops/src/routes/manage/RenameEventIdForm.js";
import { DeleteEventForm } from "../.test-dist/apps/ops/src/routes/manage/DeleteEventForm.js";
import { buildFormDraftStorageKey } from "../.test-dist/apps/ops/src/lib/useFormDraft.js";
import { EventGroupsPage } from "../.test-dist/apps/ops/src/routes/admin/EventGroups.js";
import {
  EventGroupCreatePage,
  EventGroupEditPage,
} from "../.test-dist/apps/ops/src/routes/admin/EventGroupEdit.js";
import { EventGroupForm } from "../.test-dist/apps/ops/src/routes/admin/EventGroupForm.js";
import { EventGroupMembersEditor } from "../.test-dist/apps/ops/src/routes/admin/EventGroupMembersEditor.js";
import { DeleteEventGroupForm } from "../.test-dist/apps/ops/src/routes/admin/DeleteEventGroupForm.js";
import { OpsRoutes } from "../.test-dist/apps/ops/src/routes/router.js";

const json = (status, data) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json" },
});
const event = {
  id: "foo", title: "Event", visibility_status: "public", start_time: null,
  end_time: null, entry_start_time: null, entry_end_time: null,
};
const events = { sort: "newest", filter: "all", q: "foo", now: 100,
  events: [event] };
const templates = {
  guardOk: true, templates: [{
    id: "t1", name: "Example", description: null, source_event_id: null,
    updated_at: 100,
  }],
};
const eventNew = {
  ...templates, userId: "admin-account", templateId: "t1", templateName: "Example",
  templateSettingsJson: JSON.stringify({
    event_type: "collabo", slot_type: "time", slot_visibility_mode: "anonymous",
    explanation: "Template information", youtube_description_template: "  First\r\nSecond  ",
    allow_user_video_edits: 1, user_video_edit_permission_keys_json: '["title"]',
    custom_question_definitions: [
      { question_key: "q_template", label: "Choice", type: "select", required: true,
        options_json: '[" A ","B","A"]', is_active: true, visibility: "review" },
      { question_key: "stage_permission_1", label: "Stage", type: "textarea", required: false,
        options_json: null, is_active: true, visibility: "private" },
    ],
  }),
  formInitial: "deferred",
};

async function withDom(url, fn) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url });
  const keys = [
    "window", "document", "sessionStorage", "FormData", "Element", "HTMLElement",
    "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement",
    "Node", "Event", "MouseEvent", "navigator", "ResizeObserver",
    "requestAnimationFrame", "cancelAnimationFrame",
  ];
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const wasAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  for (const key of keys) {
    if (key in dom.window) {
      Object.defineProperty(globalThis, key, {
        configurable: true, writable: true, value: dom.window[key],
      });
    }
  }
  const raf = (cb) => setTimeout(cb, 0);
  const caf = (id) => clearTimeout(id);
  dom.window.requestAnimationFrame = raf;
  dom.window.cancelAnimationFrame = caf;
  dom.window.scrollTo = () => {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  globalThis.requestAnimationFrame = raf;
  globalThis.cancelAnimationFrame = caf;
  // JSDOM has no ResizeObserver; TableScroll needs only observe/disconnect.
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  dom.window.matchMedia = () => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false; },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  try {
    return await fn({ dom, container, root });
  } finally {
    await React.act(async () => root.unmount());
    for (const [key, old] of previous) {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    }
    globalThis.IS_REACT_ACT_ENVIRONMENT = wasAct;
    dom.window.close();
  }
}

function LocationProbe() {
  const loc = useLocation();
  return React.createElement("output", { "data-testid": "loc" }, loc.pathname + loc.search);
}

// These test ports reject any unexpected mutation or navigation; the component
// itself has no fallback provider. Write behavior is supplied explicitly below.
const eventNewPorts = {
  createEvent: async () => assert.fail("unexpected createEvent"),
  updateEvent: async () => assert.fail("create page must never call updateEvent"),
  router: {
    push() { assert.fail("unexpected push"); },
    refresh() { assert.fail("unexpected refresh"); },
  },
};
const eventDraftKey = (userId, templateId = "t1") => buildFormDraftStorageKey({
  authUserId: userId, formId: "event-create-" + templateId, schemaVersion: "event-form-v3",
});

async function withEventNew(props, run, entry = "/admin/events/new?template=t1") {
  let router;
  try {
    return await withDom("https://flamenode.test" + entry, async (view) => {
      const { dom, container, root } = view;
      const assigned = [], commits = [];
      Object.defineProperty(globalThis, "window", { configurable: true, value: new Proxy(dom.window, {
        get(target, property) {
          if (property === "location") return {
            assign: href => assigned.push(href), href: target.location.href, origin: target.location.origin,
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) });
      let updateProps;
      function Host() {
        const [current, update] = React.useState({
          authority: { authUserId: "admin-account", generation: "g1" },
          ...props,
        });
        const location = useLocation();
        updateProps = update;
        return React.createElement(React.Profiler, { id: "event-new", onRender() {
          commits.push({ fetchFn: current.fetchFn, search: location.search,
            template: container.querySelector('[name="template_id"]')?.value ?? null,
            title: container.querySelector('[name="title"]')?.value ?? null,
            hasForm: Boolean(container.querySelector("form")) });
        } }, React.createElement(EventNew, current), React.createElement(LocationProbe));
      }
      router = createMemoryRouter([
        { path: "/admin/events/new", element: React.createElement(Host) },
        { path: "*", element: React.createElement("p", null, "Destination") },
      ], { initialEntries: [entry] });
      await React.act(async () => root.render(React.createElement(RouterProvider, { router })));
      const change = (name, value) => React.act(async () => {
        const input = container.querySelector('[name="' + name + '"]');
        assert.ok(input, name);
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      await run({ ...view, router, assigned, commits, change,
        update: next => React.act(async () => updateProps(previous => ({ ...previous, ...next }))) });
    });
  } finally {
    router?.dispose();
  }
}

test("MIG-0721 U03b: CURRENT template markup, query selection and form defaults use the real read boundary", async () => {
  const encodedId = "pick &/?#日";
  const cases = [
    { query: "?template=" + encodeURIComponent(" " + encodedId + " "), id: encodedId, name: "Chosen", settings: eventNew.templateSettingsJson },
    { query: "", id: "", name: null, settings: null },
    { query: "?template=%20%20", id: "", name: null, settings: null },
    { query: "?template=t1&template=t2", id: "", name: null, settings: null },
    { query: "?template=unknown", id: "unknown", name: null, settings: null },
    { query: "?template=invalid", id: "invalid", name: "Invalid settings", settings: "{" },
    { query: "?template=t1", id: "t1", name: "Selected without list", settings: eventNew.templateSettingsJson, guardOk: false },
  ];
  for (const item of cases) {
    const calls = [];
    const body = { ...eventNew, templateId: item.id, templateName: item.name,
      templateSettingsJson: item.settings, guardOk: item.guardOk ?? true,
      templates: item.guardOk === false ? [] : [{ ...templates.templates[0], id: item.id || "t1", name: "Choice" }] };
    await withEventNew({ ...eventNewPorts, fetchFn: async (url, init) => {
      calls.push({ url, init }); return json(200, body);
    } }, async ({ container }) => {
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/admin-read/events/new" + (item.id ? "?" + new URLSearchParams({ template: item.id }) : ""));
      assert.equal(calls[0].init.method, "GET");
      assert.equal(container.querySelector("h1").textContent, "新規イベント作成");
      assert.match(container.textContent, item.name ? new RegExp("テンプレート「" + item.name + "」") : /イベント本体を作成します/);
      const form = container.querySelector("form");
      assert.ok(form);
      assert.equal(form.querySelector('[name="template_id"]')?.value ?? null, item.id || null);
      assert.equal(form.querySelector('[name="visibility_status"]').value, "private");
      for (const name of ["start_time", "end_time", "entry_start_time", "entry_end_time"]) {
        assert.equal(form.querySelector('[name="' + name + '"]').value, "");
      }
      assert.equal(form.querySelector('[name="explanation"]').value, item.settings === eventNew.templateSettingsJson ? "Template information" : "");
      const choices = [...container.querySelectorAll('a[href^="/admin/events/new"]')]
        .filter(link => !link.closest("form"));
      if (item.guardOk === false) {
        assert.equal(choices.length, 0);
        assert.doesNotMatch(container.textContent, /テンプレートの利用権限/);
      } else {
        assert.equal(choices[0].getAttribute("href"), "/admin/events/new?template=" + encodeURIComponent(item.id || "t1"));
        assert.equal(choices[0].classList.contains("fn-btn-primary"), Boolean(item.id));
        assert.equal(choices.some(link => link.textContent.trim() === "テンプレートなし"), Boolean(item.id));
      }
      assert.ok(container.querySelector('a[href="/admin/events/templates"]'));
      assert.equal(container.querySelectorAll('a[href="/admin/events"]').length, 2);
    }, "/admin/events/new" + item.query);
  }
});

test("MIG-0721 U03b: query A-B-A, provider replacement and unmount retire reads without stale frames", async () => {
  const pending = [];
  const provider = name => (url, init) => new Promise(resolve => pending.push({ name, url, init, resolve }));
  const first = provider("first"), second = provider("second");
  let lastSignal, lastContainer;
  await withEventNew({ ...eventNewPorts, fetchFn: first }, async ({ container, router, update, commits }) => {
    assert.equal(pending.length, 1);
    await React.act(async () => router.navigate("/admin/events/new?template=b"));
    await React.act(async () => router.navigate("/admin/events/new?template=t1"));
    assert.equal(pending.length, 3);
    assert.ok(pending[0].init.signal.aborted && pending[1].init.signal.aborted);
    await React.act(async () => pending[1].resolve(json(200, { ...eventNew, templateId: "b" })));
    await React.act(async () => pending[0].resolve(json(200, eventNew)));
    assert.equal(container.querySelector("form"), null);
    assert.ok(commits.every(commit => !commit.hasForm));
    await React.act(async () => pending[2].resolve(json(200, eventNew)));
    assert.ok(container.querySelector("form"));
    await update({ refreshKey: 1 });
    const frameStart = commits.length;
    await update({ fetchFn: second, authority: { authUserId: "second-owner", generation: "g2" } });
    assert.ok(pending[3].init.signal.aborted);
    assert.equal(container.querySelector("form"), null);
    assert.ok(commits.slice(frameStart).every(commit => !commit.hasForm));
    await React.act(async () => pending[4].resolve(json(200, { ...eventNew, userId: "second-owner", templateName: "Second provider" })));
    await React.act(async () => pending[3].resolve(json(200, { ...eventNew, templateName: "Retired provider" })));
    assert.match(container.textContent, /Second provider/);
    assert.doesNotMatch(container.textContent, /Retired provider/);
    await update({ refreshKey: 2 });
    lastSignal = pending[5].init.signal;
    lastContainer = container;
  });
  assert.ok(lastSignal.aborted);
  assert.equal(lastContainer.querySelector("form"), null);
});

test("MIG-0721 U03b: same-owner refresh retains edits while server-user changes isolate and restore drafts", async () => {
  let body = eventNew, status = 200;
  const fetchFn = async () => json(status, body);
  await withEventNew({ ...eventNewPorts, fetchFn }, async ({ dom, container, change, update }) => {
    const original = container.querySelector("form");
    await change("title", "Owner A before debounce");
    body = { ...eventNew, templateSettingsJson: JSON.stringify({ explanation: "Refreshed settings" }) };
    await update({ refreshKey: 1 });
    assert.equal(container.querySelector("form"), original);
    assert.equal(container.querySelector('[name="title"]').value, "Owner A before debounce");
    status = 503;
    await update({ refreshKey: 2 });
    assert.equal(container.querySelector("form"), original);
    assert.equal(container.querySelector('[name="title"]').value, "Owner A before debounce");
    status = 200;
    body = { ...eventNew, userId: "other-account" };
    await update({ authority: { authUserId: "other-account", generation: "g2" }, refreshKey: 3 });
    assert.notEqual(container.querySelector("form"), original);
    assert.equal(container.querySelector('[name="title"]').value, "");
    assert.equal(JSON.parse(dom.window.localStorage.getItem(eventDraftKey("admin-account"))).value.title, "Owner A before debounce");
    await change("title", "Owner B before debounce");
    body = eventNew;
    await update({ authority: { authUserId: "admin-account", generation: "g3" }, refreshKey: 4 });
    assert.equal(container.querySelector('[name="title"]').value, "Owner A before debounce");
    assert.equal(JSON.parse(dom.window.localStorage.getItem(eventDraftKey("other-account"))).value.title, "Owner B before debounce");
  });
});

test("MIG-0721 U03b: initial failure has no form; explicit denial removes it and ignores retired success", async () => {
  for (const status of [401, 403]) {
    const pending = [];
    const fetchFn = (url, init) => new Promise(resolve => pending.push({ init, resolve }));
    await withEventNew({ ...eventNewPorts, fetchFn }, async ({ container, update, assigned }) => {
      await React.act(async () => pending[0].resolve(json(503, {})));
      assert.equal(container.querySelector("form"), null);
      assert.match(container.querySelector('[role="alert"]').textContent, /取得できません/);
      await update({ refreshKey: 1 });
      await React.act(async () => pending[1].resolve(json(200, eventNew)));
      assert.ok(container.querySelector("form"));
      await update({ refreshKey: 2 });
      await update({ refreshKey: 3 });
      await React.act(async () => pending[3].resolve(json(status, { redirect: "/dashboard" })));
      assert.equal(container.querySelector("form"), null);
      assert.deepEqual(assigned, [status === 401 ? "/entry" : "/dashboard"]);
      assert.ok(pending[2].init.signal.aborted);
      await React.act(async () => pending[2].resolve(json(200, eventNew)));
      assert.equal(container.querySelector("form"), null);
      assert.equal(assigned.length, 1);
    });
  }
});

test("MIG-0721 U03b: picker cancel, confirm, hash and history preserve the existing Data Router draft contract", async () => {
  const calls = [];
  const fetchFn = async url => {
    calls.push(url);
    const id = new URL(url, "https://flamenode.test").searchParams.get("template") ?? "";
    return json(200, { ...eventNew, templateId: id, templateName: id,
      templates: ["t1", "b"].map(id => ({ ...templates.templates[0], id, name: "Template " + id })) });
  };
  await withEventNew({ ...eventNewPorts, fetchFn }, async ({ dom, container, router, change }) => {
    const click = label => React.act(async () => {
      const node = [...container.querySelectorAll("a,button"), ...dom.window.document.querySelectorAll('[role="alertdialog"] button')]
        .find(node => node.textContent.trim() === label);
      assert.ok(node, label); node.click();
    });
    const original = container.querySelector("form");
    await change("title", "Template A edit");
    await click("Template b");
    assert.ok(dom.window.document.querySelector('[role="alertdialog"]'));
    assert.equal(router.state.location.search, "?template=t1");
    assert.equal(calls.length, 1);
    await click("編集を続ける");
    assert.equal(container.querySelector("form"), original);
    await React.act(async () => container.querySelector('form nav a[href$="#section-publish"]').click());
    assert.equal(router.state.location.hash, "#section-publish");
    assert.equal(dom.window.document.querySelector('[role="alertdialog"]'), null);
    assert.equal(container.querySelector("form"), original);
    assert.equal(calls.length, 1);
    await click("Template b");
    await click("このページを離れる");
    assert.equal(router.state.location.search, "?template=b");
    assert.equal(container.querySelector('[name="title"]').value, "");
    assert.equal(JSON.parse(dom.window.localStorage.getItem(eventDraftKey("admin-account"))).value.title, "Template A edit");
    await change("title", "Template B edit");
    await React.act(async () => router.navigate(-1));
    await click("このページを離れる");
    assert.equal(router.state.location.search, "?template=t1");
    assert.equal(container.querySelector('[name="title"]').value, "Template A edit");
    await React.act(async () => router.navigate(1));
    await click("このページを離れる");
    assert.equal(router.state.location.search, "?template=b");
    assert.equal(container.querySelector('[name="title"]').value, "Template B edit");
  });
});

test("MIG-0721 U03b: one injected create call retains a failed draft and blocks replay after an unverified success", async () => {
  const writes = [], destinations = [];
  let navigate;
  const ports = { ...eventNewPorts,
    createEvent: data => new Promise(resolve => writes.push({ data, resolve })),
    router: { push: href => { destinations.push(href); void navigate(href); }, refresh() { assert.fail("create with eventId must push"); } },
  };
  await withEventNew({ ...ports, fetchFn: async () => json(200, eventNew) }, async ({ dom, container, router, change }) => {
    navigate = href => router.navigate(href);
    await change("id", "new-event");
    await change("title", "New event title");
    await React.act(async () => dom.window.dispatchEvent(new dom.window.Event("pagehide")));
    const key = eventDraftKey("admin-account");
    assert.ok(dom.window.localStorage.getItem(key));
    const submit = () => container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await React.act(async () => { submit(); submit(); });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].data.get("template_id"), "t1");
    assert.equal(writes[0].data.get("title"), "New event title");
    await React.act(async () => writes[0].resolve({ ok: false, message: "CURRENT rejection" }));
    assert.match(container.textContent, /CURRENT rejection/);
    assert.equal(container.querySelector('[name="title"]').value, "New event title");
    assert.ok(dom.window.localStorage.getItem(key));
    await React.act(async () => submit());
    assert.equal(writes.length, 2);
    await React.act(async () => writes[1].resolve({ ok: true, eventId: "created /日本" }));
    assert.match(container.textContent, /保存結果を確認できません/);
    assert.equal(container.querySelector('[name="title"]').value, "New event title");
    assert.ok(dom.window.localStorage.getItem(key));
    assert.deepEqual(destinations, []);
    assert.equal(container.querySelector('button[type="submit"]')?.disabled, true,
      "a success-shaped receipt with a mismatched event ID requires readback before retry");
    await React.act(async () => submit());
    assert.equal(writes.length, 2, "unknown create outcome must not be replayed");
    assert.deepEqual(destinations, []);
  });
});


test("MIG-0721 U03b: confirmed create clears its draft before navigating to the event editor", async () => {
  const writes = [], destinations = [];
  let navigate;
  const ports = { ...eventNewPorts,
    createEvent: data => new Promise(resolve => writes.push({ data, resolve })),
    router: { push: href => { destinations.push(href); void navigate(href); }, refresh() { assert.fail("create with eventId must push"); } },
  };
  await withEventNew({ ...ports, fetchFn: async () => json(200, eventNew) }, async ({ dom, container, router, change }) => {
    navigate = href => router.navigate(href);
    await change("id", "new-event");
    await change("title", "New event title");
    await React.act(async () => dom.window.dispatchEvent(new dom.window.Event("pagehide")));
    const key = eventDraftKey("admin-account");
    assert.ok(dom.window.localStorage.getItem(key));
    await React.act(async () => {
      container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].data.get("title"), "New event title");
    await React.act(async () => writes[0].resolve({ ok: true, eventId: "new-event" }));
    assert.deepEqual(destinations, ["/manage/events/new-event/edit"]);
    assert.equal(container.querySelector("form"), null);
    assert.equal(dom.window.document.querySelector('[role="alertdialog"]'), null);
    assert.equal(dom.window.localStorage.getItem(key), null);
  });
});

test("MIG-0728 U02: event query normalizes CURRENT sort/filter and trims q", () => {
  assert.equal(eventIndexQuery(new URLSearchParams("sort=x&filter=y&q=%20foo%20")),
    "sort=newest&filter=all&q=foo");
  assert.equal(eventIndexQuery(new URLSearchParams("sort=upcoming&filter=accepting&q=a%26b")),
    "sort=upcoming&filter=accepting&q=a%26b");
});

test("MIG-0728 U02: event API read is same-origin, no-store, validated, abort-aware", async () => {
  const seen = [];
  const get = async (path, init) => {
    seen.push([path, init]);
    return json(200, events);
  };
  const controller = new AbortController();
  assert.deepEqual(await readAdminEvents(new URLSearchParams("q=%20foo%20"), get, controller.signal),
    { status: "ok", data: events });
  assert.equal(seen[0][0], "/api/admin-read/events?sort=newest&filter=all&q=foo");
  assert.equal(seen[0][1].method, "GET");
  assert.equal(seen[0][1].cache, "no-store");
  assert.equal(seen[0][1].credentials, "same-origin");
  assert.equal(seen[0][1].signal, controller.signal);
  controller.abort();
  assert.deepEqual(await readAdminEvents(new URLSearchParams(), get, controller.signal),
    { status: "unavailable" });
  assert.deepEqual(await readAdminEvents(new URLSearchParams(), async () => json(200, { events: [] })),
    { status: "unavailable" });
  assert.deepEqual(await readAdminEvents(new URLSearchParams(), async () => json(403, { redirect: "/dashboard" })),
    { status: "forbidden", redirect: "/dashboard" });
});

test("MIG-0728 U02: template read rejects malformed and guard-denied payloads are preserved", async () => {
  assert.deepEqual(await readAdminEventTemplates(async () => json(200, templates)),
    { status: "ok", data: templates });
  assert.deepEqual(await readAdminEventTemplates(async () => json(200, { guardOk: true, templates: [{ id: 1 }] })),
    { status: "unavailable" });
  assert.deepEqual(await readAdminEventTemplates(async () => json(200, { guardOk: false, templates: [] })),
    { status: "ok", data: { guardOk: false, templates: [] } });
  assert.deepEqual(await readAdminEventTemplates(async () => json(401, {})), { status: "anonymous" });
});

test("MIG-0721 U03c: streamed admin-read template DTOs remain readable by the Ops client", async () => {
  const largeTemplates = {
    guardOk: true,
    templates: Array.from({ length: 100 }, (_, index) => ({
      id: "stream-" + String(index + 1).padStart(3, "0"),
      name: "あ".repeat(120),
      description: "い".repeat(500),
      source_event_id: null,
      updated_at: 4102444800 - index,
    })),
  };
  const largeNew = {
    ...eventNew,
    templateName: "テンプレート🚀",
    templates: largeTemplates.templates,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(largeTemplates)) > 64 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(largeNew)) > 64 * 1024);

  const streamedResponse = value => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const needle = new TextEncoder().encode("あ");
    let split = -1;
    for (let index = 0; index <= bytes.length - needle.length; index += 1) {
      if (bytes[index] === needle[0] && bytes[index + 1] === needle[1] &&
          bytes[index + 2] === needle[2]) {
        split = index;
        break;
      }
    }
    assert.notEqual(split, -1, "fixture contains a three-byte UTF-8 character");
    // Force the decoder to receive the first Japanese character across three
    // separate chunks, then keep the rest of the large response streamed.
    const ends = [split + 1, split + 2];
    for (let offset = split + 3 + 8192; offset < bytes.length; offset += 8192) ends.push(offset);
    ends.push(bytes.length);
    let start = 0;
    const chunks = ends.map(end => {
      const chunk = bytes.slice(start, end);
      start = end;
      return chunk;
    });
    let next = 0;
    const response = new Response(new ReadableStream({
      pull(controller) {
        if (next >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(chunks[next++]);
      },
    }), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "cache-control": "private, no-store",
      },
    });
    assert.equal(response.headers.get("content-length"), null);
    return { response, chunkCount: chunks.length };
  };

  const listWire = streamedResponse(largeTemplates);
  const listResult = await readAdminEventTemplates(async (path, init) => {
    assert.equal(path, "/api/admin-read/events/templates");
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "same-origin");
    return listWire.response;
  });
  assert.ok(listWire.chunkCount > 1);
  assert.equal(listWire.response.bodyUsed, true);
  assert.deepEqual(listResult, { status: "ok", data: largeTemplates });

  const newWire = streamedResponse(largeNew);
  const newResult = await readAdminEventNew("t1", async (path, init) => {
    assert.equal(path, "/api/admin-read/events/new?template=t1");
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "same-origin");
    return newWire.response;
  });
  const expected = await readAdminEventNew("t1", async () => json(200, largeNew));
  assert.ok(newWire.chunkCount > 1);
  assert.equal(newWire.response.bodyUsed, true);
  assert.deepEqual(newResult, expected);
  assert.equal(newResult.status, "ok");
  assert.equal(newResult.data.templates.length, 100);
  assert.equal(newResult.data.formProps.draftAuthUserId, "admin-account");
  assert.equal(newResult.data.formProps.initial.explanation, "Template information");
});

test("MIG-0721 U03d: interrupted streamed admin reads never expose partial DTOs or forms", async () => {
  const interrupted = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"guardOk":true,"templates":[{"id":"partial-template"'));
      controller.error(new Error("synthetic response stream interruption"));
    },
  }), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": "private, no-store",
    },
  });

  const listResponse = interrupted();
  assert.deepEqual(await readAdminEventTemplates(async (path, init) => {
    assert.equal(path, "/api/admin-read/events/templates");
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "same-origin");
    return listResponse;
  }), { status: "unavailable" });
  assert.equal(listResponse.bodyUsed, true);

  const selectedResponse = interrupted();
  assert.deepEqual(await readAdminEventNew("t1", async (path, init) => {
    assert.equal(path, "/api/admin-read/events/new?template=t1");
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "same-origin");
    return selectedResponse;
  }), { status: "unavailable" });
  assert.equal(selectedResponse.bodyUsed, true);

  await withEventNew({ ...eventNewPorts, fetchFn: async () => interrupted() }, async ({ container }) => {
    assert.ok(container.querySelector('[role="alert"]'));
    assert.match(container.querySelector('[role="alert"]').textContent, /取得できません/);
    assert.equal(container.querySelector("form"), null);
    assert.equal(container.querySelector('[name="title"]'), null);
    assert.equal(container.textContent.includes("partial-template"), false);
  });
});

test("MIG-0721 U03a: new-event read encodes selection and preserves CURRENT template defaults and owner", async () => {
  const body = { ...eventNew, templateId: "pick &/?#日" };
  const controller = new AbortController();
  const seen = [];
  const result = await readAdminEventNew(" \tpick &/?#日\n", async (path, init) => {
    seen.push([path, init]);
    return json(200, body);
  }, controller.signal);
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], "/api/admin-read/events/new?template=pick+%26%2F%3F%23%E6%97%A5");
  assert.equal(seen[0][1].method, "GET");
  assert.equal(seen[0][1].credentials, "same-origin");
  assert.equal(seen[0][1].cache, "no-store");
  assert.equal(seen[0][1].headers.accept, "application/json");
  assert.equal(seen[0][1].signal, controller.signal);
  assert.equal(seen[0][1].redirect, "error");
  assert.equal(result.status, "ok");
  const { formProps, ...dto } = result.data;
  assert.deepEqual(dto, body, "retain the validated read DTO, including the deferred marker");
  assert.equal(formProps.templateId, body.templateId);
  assert.equal(formProps.draftAuthUserId, "admin-account");
  assert.equal(formProps.initial.event_type, "collabo");
  assert.equal(formProps.initial.explanation, "Template information");
  assert.equal(formProps.initial.youtube_description_template, "First\nSecond");
  assert.equal(formProps.initial.user_video_edit_permission_keys_json, '["title"]');
  assert.equal(formProps.initial.slot_visibility_mode, "anonymous");
  assert.equal(formProps.initial.visibility_status, "private");
  for (const key of ["start_time", "end_time", "entry_start_time", "entry_end_time"]) {
    assert.equal(formProps.initial[key], null);
  }
  assert.deepEqual(formProps.initial.custom_questions, [{
    clientId: "q_template", question_key: "q_template", label: "Choice", description: "",
    type: "select", required: true, options: ["A", "B"], placeholder: "", enabled: true,
  }], "the canonical helper filters stage-permission questions and normalizes choices");
});

test("MIG-0721 U03a: missing, unknown and invalid snapshots retain selection metadata without initial values", async () => {
  const cases = [
    [null, "", null, null],
    [" \t ", "", null, null],
    [" missing ", "missing", null, null],
    ["t1", "t1", "Unavailable settings", null],
    ["t1", "t1", "Malformed settings", "{"],
    ["t1", "t1", "Invalid snapshot", '{"event_type":"unknown","slot_type":"time"}'],
  ];
  for (const [selection, templateId, templateName, templateSettingsJson] of cases) {
    const body = { ...eventNew, templateId, templateName, templateSettingsJson };
    const result = await readAdminEventNew(selection, async (path) => {
      assert.equal(path, "/api/admin-read/events/new" + (templateId ? "?template=" + templateId : ""));
      return json(200, body);
    });
    assert.deepEqual(result, { status: "ok", data: {
      ...body, formProps: {
        initial: undefined, templateId: templateId || undefined, draftAuthUserId: "admin-account",
      },
    } });
  }
});

test("MIG-0721 U03a: selected template name/settings receipt matches the joined row and UTF-8 byte cap", async () => {
  const jsonWithBytes = (character, count, padding = "") =>
    JSON.stringify({ explanation: character.repeat(count) + padding });
  const prefixBytes = Buffer.byteLength(jsonWithBytes("x", 0));
  const limit = 64 * 1024;
  const ascii = jsonWithBytes("a", limit - prefixBytes);
  const japaneseCount = Math.floor((limit - prefixBytes) / 3);
  const japanese = jsonWithBytes("あ", japaneseCount, "a".repeat(limit - prefixBytes - 3 * japaneseCount));
  const emojiCount = Math.floor((limit - prefixBytes) / 4);
  const emoji = jsonWithBytes("😀", emojiCount, "a".repeat(limit - prefixBytes - 4 * emojiCount));
  for (const raw of [ascii, japanese, emoji]) assert.equal(Buffer.byteLength(raw), limit);
  const cases = [
    ["", null, null, true],
    ["", "orphan name", null, false],
    ["", null, "{}", false],
    ["", "orphan name", "{}", false],
    ["t1", null, null, true],
    ["t1", "", null, true],
    ["t1", "Selected", null, true],
    ["t1", null, "{}", false],
    ["t1", "", "{}", true],
    ["t1", "Selected", "{", true],
    ...[ascii, japanese, emoji].flatMap(raw => [
      ["t1", "Selected", raw, true],
      ["t1", "Selected", raw + " ", false],
    ]),
  ];
  for (const [templateId, templateName, templateSettingsJson, accepted] of cases) {
    for (const guardOk of [true, false]) {
      const body = { ...eventNew, templateId, templateName, templateSettingsJson,
        guardOk, templates: guardOk ? eventNew.templates : [] };
      let calls = 0;
      const result = await readAdminEventNew(templateId, async (path, init) => {
        calls++;
        assert.equal(path, "/api/admin-read/events/new" + (templateId ? "?template=" + templateId : ""));
        assert.equal(init.redirect, "error");
        return json(200, body);
      });
      assert.equal(calls, 1);
      assert.equal(result.status, accepted ? "ok" : "unavailable");
      if (accepted) {
        assert.equal(result.data.templateSettingsJson, templateSettingsJson);
        assert.equal(result.data.templateName, templateName);
        assert.equal(result.data.formProps.draftAuthUserId, body.userId);
      } else assert.equal("data" in result, false);
    }
  }
});

test("MIG-0721 U03a: guard-denied template lists keep selected settings and server draft ownership", async () => {
  const body = { ...eventNew, guardOk: false, templates: [], userId: "other-admin" };
  const result = await readAdminEventNew("t1", async () => json(200, body));
  assert.equal(result.status, "ok", "the list guard is not an HTTP authorization failure");
  const { formProps, ...dto } = result.data;
  assert.deepEqual(dto, body);
  assert.equal(formProps.templateId, "t1");
  assert.equal(formProps.draftAuthUserId, "other-admin");
  assert.equal(formProps.initial.event_type, "collabo");
  assert.equal(formProps.initial.visibility_status, "private");
});

test("MIG-0721 U03a: HTTP denial, malformed DTOs and aborted reads never yield form props", async () => {
  let unauthorizedBodyReads = 0;
  const unauthorized = json(401, eventNew);
  unauthorized.json = async () => { unauthorizedBodyReads += 1; return eventNew; };
  assert.deepEqual(await readAdminEventNew("t1", async () => unauthorized), { status: "anonymous" });
  assert.equal(unauthorizedBodyReads, 0);
  for (const [response, expected] of [
    [json(403, { ...eventNew, redirect: "/dashboard", reason: "admin_required" }),
      { status: "forbidden", redirect: "/dashboard", reason: "admin_required" }],
    [json(403, { ...eventNew, redirect: "https://example.test" }), { status: "forbidden" }],
    [new Response("{", { status: 403 }), { status: "forbidden" }],
    [json(404, eventNew), { status: "notFound" }],
    [json(501, eventNew), { status: "unsupported" }],
    [json(503, eventNew), { status: "unavailable" }],
    [new Response("{", { status: 200 }), { status: "unavailable" }],
    [json(200, { ...eventNew, userId: null }), { status: "unavailable" }],
    [json(200, { ...eventNew, formInitial: {} }), { status: "unavailable" }],
    [json(200, { ...eventNew, templateSettingsJson: {} }), { status: "unavailable" }],
  ]) {
    assert.deepEqual(await readAdminEventNew("t1", async () => response), expected);
  }
  assert.deepEqual(await readAdminEventNew("t1", async () => { throw new Error("offline"); }),
    { status: "unavailable" });
  const controller = new AbortController();
  const late = json(200, eventNew);
  late.json = async () => { controller.abort(); return eventNew; };
  assert.deepEqual(await readAdminEventNew("t1", async () => late, controller.signal),
    { status: "unavailable" }, "an abort during JSON decoding cannot expose a completed form model");
});

test("MIG-0721 U03a: new-event read binds the returned template ID to the actual wire selection", async () => {
  const cases = [
    ["t1", "other", false], ["t1", "", false], [null, "t1", false],
    [" \t ", "t1", false], [" t1 ", "t1", true], [null, "", true],
    ["missing", "missing", true], ["日😀/%?&", "日😀/%?&", true],
    ["a\uD800b", "a\uFFFDb", true], ["a\uD800b", "a\uD800b", false],
  ];
  for (const [requested, returned, accepted] of cases) {
    let calls = 0;
    const result = await readAdminEventNew(requested, async (path, init) => {
      calls++;
      const wire = new URL(path, "https://flamenode.test").searchParams.get("template") ?? "";
      const expected = new URLSearchParams({ template: (requested ?? "").trim() }).get("template");
      assert.equal(wire, expected);
      assert.equal(init.redirect, "error");
      return json(200, { ...eventNew, templateId: returned,
        templateName: returned ? "Selected" : null,
        templateSettingsJson: returned ? eventNew.templateSettingsJson : null });
    });
    assert.equal(calls, 1);
    assert.equal(result.status, accepted ? "ok" : "unavailable");
    if (accepted) assert.equal(result.data.formProps.templateId, returned || undefined);
    else assert.equal("data" in result, false, "never construct mismatched form props");
  }
});

test("MIG-0721 U03a: redirected or opaque new-event receipts never supply a form or redirect", async () => {
  const invalid = [
    ...[301,302,303,307,308].map(status => ({ status, type: "basic", redirected: false })),
    ...[200,401,403,404].map(status => ({ status, type: "basic", redirected: true })),
    { status: 200, type: "opaque", redirected: false },
    { status: 200, type: "opaqueredirect", redirected: false },
    { status: 200, type: "error", redirected: false },
    { status: 0, type: "basic", redirected: false },
  ];
  for (const receipt of invalid) {
    let calls = 0, reads = 0;
    const result = await readAdminEventNew("t1", async (_path, init) => {
      calls++;
      assert.equal(init.redirect, "error");
      return { ...receipt, json: async () => { reads++; return eventNew; } };
    });
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal(calls, 1);
    assert.equal(reads, 0);
  }
});

test("MIG-0721 U03b: wrong initial template receipt does not mount or seed a draft form", async () => {
  let calls = 0, writes = 0;
  const ports = { ...eventNewPorts,
    createEvent: async () => { writes++; throw new Error("unexpected write"); },
    updateEvent: async () => { writes++; throw new Error("unexpected write"); } };
  await withEventNew({ ...ports, fetchFn: async () => {
    calls++;
    return json(200, { ...eventNew, templateId: "different", templateName: "Wrong template" });
  } }, async ({ container, dom, commits }) => {
    assert.equal(calls, 1);
    assert.equal(container.querySelector("form"), null);
    assert.match(container.querySelector('[role="alert"]').textContent, /取得できません/);
    assert.doesNotMatch(container.textContent, /Wrong template|Template information/);
    assert.ok(commits.every(commit => !commit.hasForm));
    assert.equal(dom.window.localStorage.getItem(eventDraftKey("admin-account")), null);
    assert.equal(writes, 0);
  });
});

test("MIG-0728 U02: delete enforces HTTP authentication, encoded ID, and strict success", async () => {
  const calls = [];
  const fetchFn = async (path, init) => {
    calls.push([path, init]);
    return json(200, { ok: true, message: "deleted" });
  };
  assert.deepEqual(await deleteAdminEventTemplate("id/1", fetchFn), { status: "ok" });
  assert.equal(calls[0][0], "/api/admin/event-templates/id%2F1");
  assert.equal(calls[0][1].method, "DELETE");
  assert.equal(calls[0][1].credentials, "same-origin");
  assert.equal(calls[0][1].cache, "no-store");
  assert.equal(calls[0][1].body, undefined);
  assert.deepEqual(await deleteAdminEventTemplate(" ", fetchFn), { status: "unavailable" });
  assert.equal(calls.length, 1);
  for (const [status, body, expected] of [
    [401, { ok: true }, { status: "anonymous" }],
    [403, { ok: true }, { status: "forbidden" }],
    [409, { ok: false, message: "conflict" }, { status: "rejected", message: "conflict" }],
    [200, { ok: false, message: "no" }, { status: "rejected", message: "no" }],
    [500, { ok: true }, { status: "unavailable" }],
    [200, { surprise: true }, { status: "unavailable" }],
  ]) {
    assert.deepEqual(await deleteAdminEventTemplate("t", async () => json(status, body)), expected);
  }
});

test("MIG-0728 U02: dot-segment template IDs cannot escape the DELETE route", async () => {
  assert.equal(new URL("/api/admin/event-templates/..", "https://flamenode.test").pathname,
    "/api/admin/", "URL normalization would otherwise redirect the DELETE");
  assert.equal(new URL("/api/admin/event-templates/.", "https://flamenode.test").pathname,
    "/api/admin/event-templates/");
  let requests = 0;
  const fetchFn = async () => {
    requests++;
    return json(200, { ok: true });
  };
  for (const invalid of [".", "..", "", " ", " x", "x ", "\uD800", "\uDC00"]) {
    assert.deepEqual(await deleteAdminEventTemplate(invalid, fetchFn), { status: "unavailable" },
      "reject unsafe ID " + JSON.stringify(invalid));
  }
  assert.equal(requests, 0, "no unsafe ID must reach fetch");
  assert.deepEqual(await deleteAdminEventTemplate("tpl-1", fetchFn), { status: "ok" });
  assert.equal(requests, 1, "valid IDs still reach the template DELETE endpoint");
});

test("MIG-0728 U02: CURRENT event status parity includes point event and accepting fence", () => {
  assert.deepEqual(eventDisplayState(event, 100), { label: "公開", accepting: false });
  assert.deepEqual(eventDisplayState({ ...event, start_time: 200, entry_start_time: 50 }, 100),
    { label: "公開", accepting: true });
  assert.deepEqual(eventDisplayState({ ...event, start_time: 50, end_time: 99, entry_start_time: 10 }, 100),
    { label: "終了済", accepting: false });
  assert.deepEqual(eventDisplayState({ ...event, visibility_status: "archived", entry_start_time: 10 }, 100),
    { label: "非公開", accepting: false });
  assert.deepEqual(eventDisplayState({ ...event, start_time: 101, end_time: 120 }, 100),
    { label: "開始前", accepting: false });
  assert.equal(formatEventUnix(null), "-");
  assert.match(formatEventUnix(0), /1970/);
});

test("MIG-0728 U02: screens render CURRENT controls, safe links and no write before confirmation", () => {
  const markup = renderToStaticMarkup(React.createElement(MemoryRouter, {
    initialEntries: ["/admin/events?q=foo&filter=public&sort=oldest"],
  }, React.createElement(AdminEvents)));
  assert.match(markup, /全イベント管理/);
  assert.match(markup, /name="q"/);
  assert.match(markup, /name="sort"/);
  assert.match(markup, /新規イベント/);
  const list = renderToStaticMarkup(React.createElement(MemoryRouter, null,
    React.createElement(EventTemplates)));
  assert.match(list, /イベントテンプレート/);
  assert.match(list, /読み込み中/);
});

test("MIG-0728 U02: IME composition blocks automatic and manual event searches until commit tick ends", async () => {
  await withDom("https://flamenode.test/admin/events", async ({ dom, root }) => {
    const paths = [];
    const fetchFn = async (path) => {
      paths.push(path);
      const q = new URL(path, "https://flamenode.test").searchParams.get("q") ?? "";
      return json(200, { ...events, q });
    };
    await React.act(async () => root.render(React.createElement(MemoryRouter, {
      initialEntries: ["/admin/events?q=initial"],
    }, React.createElement(AdminEvents, { fetchFn }))));
    assert.equal(paths.length, 1);
    const form = dom.window.document.querySelector('form[role="search"]');
    const input = form.querySelector('input[name="q"]');
    const filter = form.querySelector('select[name="filter"]');
    const nativeInputSet = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
    const nativeSelectSet = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, "value").set;
    await React.act(async () => {
      nativeInputSet.call(input, "変換途中");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      input.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { bubbles: true }));
    });
    assert.equal(form.hasAttribute("data-fn-ime-composing"), true);
    await React.act(async () => {
      nativeSelectSet.call(filter, "public");
      filter.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.equal(paths.length, 1, "select auto-submit and form submit must not navigate during IME conversion");
    await React.act(async () => {
      input.dispatchEvent(new dom.window.CompositionEvent("compositionend", { bubbles: true }));
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.equal(paths.length, 1, "the IME commit event tick must not trigger search");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(form.hasAttribute("data-fn-ime-composing"), false);
    await React.act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.equal(paths.length, 2, "search works after composition has ended");
    assert.equal(new URL(paths[1], "https://flamenode.test").searchParams.get("q"), "変換途中");
  });
});

test("MIG-0728 T04: ConfirmDialog cancel never calls DELETE; confirm calls once and refreshes", async () => {
  await withDom("https://example.com/admin/events/templates", async ({ dom, container, root }) => {
    let calls = 0;
    let refreshed = 0;
    const fetchFn = async () => {
      calls++;
      return json(200, { ok: true });
    };
    const click = async (label) => {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
      assert.ok(button, label + " button must exist");
      await React.act(async () => { button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
    };
    await React.act(async () => root.render(React.createElement(DeleteEventTemplateButton, {
      id: "tpl", name: "Demo", onDeleted: () => { refreshed++; }, fetchFn,
    })));
    await click("削除");
    const dialog = container.querySelector('[role="alertdialog"]');
    assert.ok(dialog, "ConfirmDialog alertdialog must open");
    assert.match(dialog.textContent, /イベントテンプレートを削除/);
    await click("キャンセル");
    assert.equal(calls, 0);
    assert.equal(container.querySelector('[role="alertdialog"]'), null);
    await click("削除");
    await click("削除する");
    assert.equal(calls, 1);
    assert.equal(refreshed, 1);
  });
});

test("MIG-0728 T05: AdminEvents search q updates URL query and re-fetches", async () => {
  await withDom("https://flamenode.test/admin/events", async ({ dom, container, root }) => {
    const calls = [];
    const fetchFn = async (path) => {
      calls.push(path);
      return json(200, { ...events, q: "winter" });
    };
    await React.act(async () => root.render(
      React.createElement(MemoryRouter, { initialEntries: ["/admin/events"] },
        React.createElement(Routes, null,
          React.createElement(Route, {
            path: "/admin/events",
            element: React.createElement(React.Fragment, null,
              React.createElement(LocationProbe),
              React.createElement(AdminEvents, { fetchFn })),
          }))),
    ));
    assert.equal(calls[0], "/api/admin-read/events?sort=newest&filter=all&q=");
    const input = container.querySelector('input[name="q"]');
    const nativeInputSet = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
    await React.act(async () => {
      nativeInputSet.call(input, "  winter  ");
      container.querySelector('form[role="search"]').dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    assert.equal(container.querySelector('[data-testid="loc"]').textContent,
      "/admin/events?sort=newest&filter=all&q=winter");
    assert.equal(calls[1], "/api/admin-read/events?sort=newest&filter=all&q=winter");
  });
});

test("MIG-0728 U01/U03: event-group API adapters enforce contracts, path safety and SA-025..030", async () => {
  assert.equal(eventGroupsQuery(new URLSearchParams("visibility=bogus&type=constructor")),
    "visibility=any&type=any");
  assert.equal(eventGroupsQuery(new URLSearchParams("visibility=public&type=series")),
    "visibility=public&type=series");
  assert.equal(eventGroupPublicHref("winter-2026"), "/event#event-group-winter-2026");

  const calls = [];
  const sampleGroup = {
    id: "grp_1", name: "冬フェス", slug: "winter-2026", description: null,
    group_type: "series", icon_url: null, accent_color: "#ff5500",
    visibility_status: "public", sort_order: 1, updated_at: 1700000000,
  };
  const fetchFn = async (path, init) => {
    calls.push([path, init]);
    if (path.startsWith("/api/admin-read/event-groups?")) {
      return json(200, { visibility: "any", type: "any", groups: [{ ...sampleGroup, event_count: 2 }] });
    }
    if (path === "/api/admin-read/event-groups/grp_1") {
      return json(200, { group: sampleGroup, members: [], eventOptions: [], nextCursor: null });
    }
    if (path.startsWith("/api/admin/event-groups/event-options")) {
      return json(200, { ok: true, options: [{ id: "ev1", title: "EV1", start_time: null }], nextCursor: "c1" });
    }
    if (path === "/api/admin/event-groups" && init?.method === "POST") {
      return json(200, { ok: true, id: "grp_new", pendingPublicReflection: true });
    }
    if (path === "/api/admin/event-groups/grp_1" && init?.method === "PATCH") {
      return json(409, { ok: false, message: "他の操作で更新されています。" });
    }
    if (path === "/api/admin/event-groups/grp_1" && init?.method === "DELETE") {
      return json(200, { ok: true });
    }
    if (path === "/api/admin/event-groups/grp_1/events" && init?.method === "POST") {
      return json(200, { ok: true, id: "grp_1", added: 2 });
    }
    if (path === "/api/admin/event-groups/grp_1/events/ev%2F1" && init?.method === "DELETE") {
      return json(200, { ok: true, id: "grp_1" });
    }
    return json(500, {});
  };

  // Path traversal and invalid IDs rejected before network
  assert.deepEqual(await readAdminEventGroupDetail("..", fetchFn), { status: "notFound" });
  assert.deepEqual(await readAdminEventGroupDetail(".", fetchFn), { status: "notFound" });
  assert.deepEqual(await updateEventGroup("..", { name: "A", slug: "a" }, fetchFn), { ok: false, message: "ID が必要です。" });
  assert.deepEqual(await deleteEventGroup(".", fetchFn), { ok: false, message: "ID が必要です。" });
  assert.deepEqual(await removeEventFromGroup({ groupId: "grp_1", eventId: ".." }, fetchFn),
    { ok: false, message: "グループとイベントを指定してください。" });
  // Client-side contract check rejects invalid slug before network
  assert.equal((await createEventGroup({ name: "A", slug: "INVALID SLUG" }, fetchFn)).ok, false);
  // Client-side >80 IDs rejected before network
  const eightyOne = Array.from({ length: 81 }, (_, i) => `ev_${i}`);
  assert.equal((await addEventsToGroup({ groupId: "grp_1", eventIds: eightyOne }, fetchFn)).ok, false);
  assert.equal(calls.length, 0, "all preflight rejections must make 0 network requests");

  // Mismatched group.id on detail read fails closed
  assert.deepEqual(await readAdminEventGroupDetail("other_id", async () =>
    json(200, { group: sampleGroup, members: [], eventOptions: [], nextCursor: null })),
  { status: "unavailable" });

  // Valid operations hit real SA-025..030 and admin-read endpoints
  assert.equal((await readAdminEventGroups(new URLSearchParams(), fetchFn)).status, "ok");
  assert.equal((await readAdminEventGroupDetail("grp_1", fetchFn)).status, "ok");
  assert.deepEqual(await searchEventGroupEventOptions({ groupId: "grp_1", query: "EV", cursor: null }, fetchFn),
    { ok: true, options: [{ id: "ev1", title: "EV1", start_time: null }], nextCursor: "c1" });
  assert.deepEqual(await createEventGroup({
    name: "冬フェス", slug: "winter-2026", group_type: "series", visibility_status: "public", sort_order: "1",
  }, fetchFn), { ok: true, id: "grp_new", pendingPublicReflection: true });
  assert.deepEqual(await updateEventGroup("grp_1", {
    base_updated_at: "1700000000", name: "冬フェス", slug: "winter-2026",
  }, fetchFn), { ok: false, message: "他の操作で更新されています。" });
  assert.deepEqual(await deleteEventGroup("grp_1", fetchFn), { ok: true });
  assert.deepEqual(await addEventsToGroup({ groupId: "grp_1", eventIds: [" ev1 ", "ev1", "ev2"] }, fetchFn),
    { ok: true, id: "grp_1", added: 2 });
  assert.equal(JSON.parse(calls.at(-1)[1].body).eventIds.length, 2, "duplicate eventIds trimmed and deduped");
  assert.deepEqual(await removeEventFromGroup({ groupId: "grp_1", eventId: "ev/1" }, fetchFn),
    { ok: true, id: "grp_1" });
});

test("MIG-0728 T01 & T02: member search discards stale response and pagination deduplicates options", async () => {
  await withDom("https://flamenode.test/admin/event-groups/grp_1/edit", async ({ dom, container, root }) => {
    const resolvers = [];
    const seenRequests = [];
    const api = createAdminEventGroupsApi(async (path) => {
      seenRequests.push(path);
      return new Promise((resolve) => resolvers.push({ path, resolve }));
    });

    await React.act(async () => root.render(React.createElement(MemoryRouter, null,
      React.createElement(EventGroupMembersEditor, {
        groupId: "grp_1",
        members: [],
        eventOptions: [{ id: "ev0", title: "Initial Event", start_time: null }],
        initialEventOptionsCursor: "cur_0",
        api,
      }))));

    const input = container.querySelector('input[type="search"]');
    const form = input.closest("form");
    const nativeInputSet = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;

    // T01: fire search "first" then rapidly "second"; resolve "second" first, then "first" late
    await React.act(async () => {
      nativeInputSet.call(input, "first");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await React.act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await React.act(async () => {
      nativeInputSet.call(input, "second");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await React.act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });

    assert.equal(resolvers.length, 2);
    // Resolve 2nd request first
    await React.act(async () => {
      resolvers[1].resolve(json(200, {
        ok: true,
        options: [{ id: "ev_new", title: "Second Result", start_time: null }],
        nextCursor: "cur_second",
      }));
    });
    assert.match(container.textContent, /Second Result/);

    // Now resolve stale 1st request late — MUST be discarded
    await React.act(async () => {
      resolvers[0].resolve(json(200, {
        ok: true,
        options: [{ id: "ev_stale", title: "Stale Result", start_time: null }],
        nextCursor: null,
      }));
    });
    assert.match(container.textContent, /Second Result/);
    assert.doesNotMatch(container.textContent, /Stale Result/, "stale search response must be discarded");

    // T02: modify search text without submitting, then click "さらに読み込む" -> uses loadedQuery ("second"), dedups ev_new
    await React.act(async () => {
      nativeInputSet.call(input, "unsent-edit");
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const loadMoreBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "さらに読み込む");
    assert.ok(loadMoreBtn);
    await React.act(async () => {
      loadMoreBtn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    assert.equal(resolvers.length, 3);
    assert.match(resolvers[2].path, /q=second/, "pagination must reuse loadedQueryRef");
    await React.act(async () => {
      resolvers[2].resolve(json(200, {
        ok: true,
        options: [
          { id: "ev_new", title: "Second Result", start_time: null },
          { id: "ev_page2", title: "Page Two Result", start_time: null },
        ],
        nextCursor: null,
      }));
    });
    const checkboxes = container.querySelectorAll('input[type="checkbox"]');
    assert.equal(checkboxes.length, 2, "duplicate ev_new must appear only once");
    assert.match(container.textContent, /Page Two Result/);
  });
});

test("MIG-0728 T03 & U01: EventGroupCreatePage navigates to edit on create and blocks double-submit", async () => {
  await withDom("https://flamenode.test/admin/event-groups/new", async ({ dom, container, root }) => {
    let resolvePost;
    let postCount = 0;
    const fetchFn = async (path, init) => {
      if (path === "/api/admin/event-groups" && init?.method === "POST") {
        postCount++;
        return new Promise((resolve) => { resolvePost = resolve; });
      }
      return json(404, {});
    };

    await React.act(async () => root.render(
      React.createElement(MemoryRouter, { initialEntries: ["/admin/event-groups/new"] },
        React.createElement(Routes, null,
          React.createElement(Route, {
            path: "/admin/event-groups/new",
            element: React.createElement(EventGroupCreatePage, { fetchFn }),
          }),
          React.createElement(Route, {
            path: "/admin/event-groups/:id/edit",
            element: React.createElement(LocationProbe),
          }))),
    ));

    const nameInput = container.querySelector('input[name="name"]');
    const slugInput = container.querySelector('input[name="slug"]');
    const nativeInputSet = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
    nativeInputSet.call(nameInput, "テストグループ");
    nativeInputSet.call(slugInput, "test-group");
    const form = container.querySelector("form");

    // Trigger submit twice synchronously before promise settles (single-flight lock)
    await React.act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.equal(postCount, 1, "busyRef must block duplicate create submits");

    await React.act(async () => {
      resolvePost(json(200, { ok: true, id: "grp_42", pendingPublicReflection: false }));
    });
    assert.equal(container.querySelector('[data-testid="loc"]').textContent, "/admin/event-groups/grp_42/edit");
  });
});

test("MIG-0728 U01: DeleteEventGroupForm requires confirmation, removes on confirm, and shows D-17-5 notice", async () => {
  await withDom("https://flamenode.test/admin/event-groups/grp_1/edit", async ({ dom, container, root }) => {
    let deleteCount = 0;
    const fetchFn = async (path, init) => {
      if (path === "/api/admin/event-groups/grp_1" && init?.method === "DELETE") {
        deleteCount++;
        return json(200, { ok: true });
      }
      if (path.startsWith("/api/admin-read/event-groups?")) {
        return json(200, { visibility: "any", type: "any", groups: [] });
      }
      return json(404, {});
    };
    const api = createAdminEventGroupsApi(fetchFn);
    const click = async (label) => {
      const btn = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
      assert.ok(btn, label + " button must exist");
      await React.act(async () => { btn.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
    };
    let deletedNav = false;
    await React.act(async () => root.render(React.createElement(MemoryRouter, null,
      React.createElement(DeleteEventGroupForm, {
        id: "grp_1", name: "テスト", api, onDeleted: () => { deletedNav = true; },
      }))));

    await click("グループを削除");
    assert.ok(container.querySelector('[role="alertdialog"]'));
    await click("キャンセル");
    assert.equal(deleteCount, 0);
    await click("グループを削除");
    await click("削除する");
    assert.equal(deleteCount, 1);
    assert.equal(deletedNav, true);
  });
});

test("MIG-0728 D-17-2 & D-17-5: 404 renders NotFoundView, 401/403 redirect, and ?notice=/?error= render", async () => {
  await withDom("https://flamenode.test/admin/event-groups/missing/edit", async ({ dom, container, root }) => {
    await React.act(async () => root.render(
      React.createElement(MemoryRouter, { initialEntries: ["/admin/event-groups/missing/edit"] },
        React.createElement(Routes, null,
          React.createElement(Route, {
            path: "/admin/event-groups/:id/edit",
            element: React.createElement(EventGroupEditPage, { fetchFn: async () => json(404, {}) }),
          }))),
    ));
    assert.match(container.textContent, /ページが見つかりません/);
  });

  await withDom("https://flamenode.test/admin/event-groups?notice=%E4%BF%9D%E5%AD%98%E3%81%97%E3%81%BE%E3%81%97%E3%81%9F&error=%E8%AD%A6%E5%91%8A", async ({ container, root }) => {
    await React.act(async () => root.render(
      React.createElement(MemoryRouter, {
        initialEntries: ["/admin/event-groups?notice=%E4%BF%9D%E5%AD%98%E3%81%97%E3%81%BE%E3%81%97%E3%81%9F&error=%E8%AD%A6%E5%91%8A"],
      }, React.createElement(EventGroupsPage, {
        fetchFn: async () => json(200, { visibility: "any", type: "any", groups: [] }),
      })),
    ));
    assert.match(container.querySelector('[role="status"]').textContent, /保存しました/);
    assert.match(container.querySelector('[role="alert"]').textContent, /警告/);
  });

  await withDom("https://flamenode.test/admin/event-groups", async ({ dom, root }) => {
    const assigned = [];
    const winProxy = new Proxy(dom.window, {
      get(target, prop) {
        if (prop === "location") {
          return { assign: (url) => assigned.push(url), href: target.location.href, origin: target.location.origin };
        }
        const val = Reflect.get(target, prop);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    Object.defineProperty(globalThis, "window", { configurable: true, value: winProxy });
    await React.act(async () => root.render(
      React.createElement(MemoryRouter, { initialEntries: ["/admin/event-groups"] },
        React.createElement(EventGroupsPage, {
          fetchFn: async () => json(401, {}),
        })),
    ));
    assert.deepEqual(assigned, ["/entry"]);
  });
});

test("MIG-0728 U03: OpsRoutes mounts all 5 routes behind OpsGate and blocks non-admin", async () => {
  const paths = [
    ["/admin/event-groups", /イベントグループ管理/],
    ["/admin/event-groups/new", /新規イベントグループ/],
    ["/admin/event-groups/grp_1/edit", /イベントグループを取得できませんでした|読み込み中|冬フェス を編集/],
    ["/admin/events", /全イベント管理/],
    ["/admin/events/templates", /イベントテンプレート/],
  ];

  // 1. Non-admin redirects to /dashboard and renders nothing protected
  const nonAdminApi = {
    getSummary: async () => ({
      status: "ok",
      summary: { loggedIn: true, role: "moderator", canAccessAdmin: false, canAccessManage: true },
    }),
    checkManageNavigation: async () => "allow",
  };
  for (const [route] of paths) {
    await withDom("https://flamenode.test" + route, async ({ dom, container, root }) => {
      const assigned = [];
      const winProxy = new Proxy(dom.window, {
        get(target, prop) {
          if (prop === "location") {
            return { assign: (url) => assigned.push(url), href: target.location.href, origin: target.location.origin };
          }
          const val = Reflect.get(target, prop);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
      Object.defineProperty(globalThis, "window", { configurable: true, value: winProxy });
      await React.act(async () => root.render(
        React.createElement(MemoryRouter, { initialEntries: [route] },
          React.createElement(OpsRoutes, { api: nonAdminApi })),
      ));
      assert.deepEqual(assigned, ["/dashboard"], `${route} must redirect non-admin`);
      assert.doesNotMatch(container.textContent, /イベントグループ管理|新規イベントグループ|全イベント管理|イベントテンプレート/);
    });
  }

  // 2. Admin gate allows all 5 routes without hitting UnmigratedView
  const adminApi = {
    getSummary: async () => ({
      status: "ok",
      summary: { loggedIn: true, role: "admin", canAccessAdmin: true, canAccessManage: true },
    }),
    checkManageNavigation: async () => "allow",
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes("/api/admin-read/cost-guard-banner")) return json(200, { mode: "normal", reason: null });
    if (s.startsWith("/api/admin-read/event-groups?")) return json(200, { visibility: "any", type: "any", groups: [] });
    if (s === "/api/admin-read/event-groups/grp_1") {
      return json(200, {
        group: {
          id: "grp_1", name: "冬フェス", slug: "winter-2026", description: null,
          group_type: "series", icon_url: null, accent_color: null,
          visibility_status: "public", sort_order: 0, updated_at: 1700000000,
        },
        members: [],
        eventOptions: [],
        nextCursor: null,
      });
    }
    if (s.startsWith("/api/admin-read/events?")) return json(200, events);
    if (s === "/api/admin-read/events/templates") return json(200, templates);
    return json(500, {});
  };
  try {
    for (const [route, pattern] of paths) {
      await withDom("https://flamenode.test" + route, async ({ container, root }) => {
        await React.act(async () => root.render(
          React.createElement(MemoryRouter, { initialEntries: [route] },
            React.createElement(OpsRoutes, { api: adminApi })),
        ));
        await React.act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
        });
        assert.doesNotMatch(container.textContent, /移行準備中/, `${route} must not hit UnmigratedView`);
        assert.match(container.textContent, pattern, `${route} must render MIG-0728 screen`);
      });
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});


// MIG-0721 U02a/U02b: preserve the response-bound authenticated draft owner.
// Read boundary only; no mounted form or inference from Active X.
const editFixture = (id = "event-1") => ({
  draftAuthUserId: "auth-a",
  isAdmin: false, pendingCount: 0, activeXUserId: null,
  manageStaffXUserIds: ["staff-x"],
  editableSections: { basic: true, publish: false, questions: true, slots: false },
  initial: {
    id, updated_at: 0, title: "Editable event", event_type: "event",
    explanation: null, youtube_description_template: "",
    required_video_fields_json: null, icon_url: null, img_url: null, accent_color: null,
    start_time: 0, end_time: null, entry_start_time: null, entry_end_time: 0,
    visibility_status: "private", allow_user_video_event_links: 0,
    allow_unslotted_posts: null, allow_user_video_edits: 1,
    user_video_edit_permission_keys_json: '["title"]',
    video_form_settings_json: '{"stage_permissions":[{"id":"stage_permission_1","enabled":true,"required":false,"label":"Stage","description":"","placeholder":""}]}',
    custom_questions: [{
      clientId: "q-1", question_key: "q_select", label: "Choice", description: "",
      type: "select", required: false, options: ["A", "B"], placeholder: "", enabled: true,
    }],
    max_slots_per_video: 0, max_slot_reservation_groups_per_xid: null,
    slot_interval_minutes: 15, slot_part_gap_minutes: 0, slot_type: "time",
    slot_visibility_mode: "anonymous", parts_json: null, editable_fields: null,
    review_settings: null,
  },
});

test("MIG-0721 U02a: edit GET preserves the canonical DTO and opaque requested event ID", async () => {
  for (const id of ["event-1", " space /?#% 日 ", "%2e%2e"]) {
    const dto = editFixture(id);
    if (id !== "event-1") {
      dto.activeXUserId = "active-x";
      dto.pendingCount = 4;
      dto.isAdmin = true;
      dto.editableSections = { basic: true, publish: true, questions: true, slots: true };
      dto.manageStaffXUserIds = [];
    }
    const calls = [];
    const signal = new AbortController().signal;
    const result = await readManageEventEdit(id, async (path, init) => {
      calls.push({ path, init });
      return json(200, dto);
    }, signal);
    assert.deepEqual(result, { status: "ok", data: dto });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/api/manage/events/" + encodeURIComponent(id) + "/edit");
    assert.equal(new URL(calls[0].path, "https://example.test").pathname, calls[0].path);
    assert.deepEqual(calls[0].init, {
      method: "GET", credentials: "same-origin", cache: "no-store",
      headers: { accept: "application/json" }, signal, redirect: "error",
    });
    assert.equal(result.data.draftAuthUserId, dto.draftAuthUserId);
    assert.equal(Object.hasOwn(result.data, "userId"), false);
  }
});

test("MIG-0721 U02a: malformed IDs and dot segments never initiate a GET", async () => {
  let requests = 0;
  const unexpected = async () => { requests++; throw new Error("unexpected fetch"); };
  for (const id of ["", ".", "..", "a\0b", "\ud800", "\udc00"]) {
    assert.deepEqual(await readManageEventEdit(id, unexpected), { status: "unavailable" });
  }
  assert.equal(requests, 0);
});

test("MIG-0721 U02a: wrong event, invalid schema, JSON and HTTP status fail safely", async () => {
  const valid = editFixture();
  for (const invalid of [
    editFixture("another-event"), null, [],
    { ...valid, editableSections: { ...valid.editableSections, basic: "true" } },
    { ...valid, initial: { ...valid.initial, updated_at: null } },
    { ...valid, initial: { ...valid.initial, custom_questions: [{ ...valid.initial.custom_questions[0], type: "unknown" }] } },
  ]) {
    assert.deepEqual(await readManageEventEdit("event-1", async () => json(200, invalid)),
      { status: "unavailable" });
  }
  for (const [status, expected] of [
    [401, "anonymous"], [403, "forbidden"], [404, "notFound"],
    [501, "unsupported"], [503, "unavailable"],
  ]) {
    assert.deepEqual(await readManageEventEdit("event-1", async () => json(status, valid)),
      { status: expected });
    assert.deepEqual(await readManageEventEdit("event-1", async () => new Response("{", { status })),
      { status: expected });
  }
  assert.deepEqual(await readManageEventEdit("event-1", async () => json(403, {
    redirect: "/entry", reason: "terms_required",
  })), { status: "forbidden", redirect: "/entry", reason: "terms_required" });
  assert.deepEqual(await readManageEventEdit("event-1", async () => json(403, {
    redirect: "https://other.example/private",
  })), { status: "forbidden" });
  assert.deepEqual(await readManageEventEdit("event-1", async () => new Response("{", { status: 200 })),
    { status: "unavailable" });
  assert.deepEqual(await readManageEventEdit("event-1", async () => { throw new Error("network"); }),
    { status: "unavailable" });
});

test("MIG-0721 U02a: Fetch redirects are rejected before an edit DTO can be consumed", async () => {
  const valid = editFixture();
  const redirectStatuses = [301, 302, 303, 307, 308];

  for (const status of redirectStatuses) {
    let calls = 0;
    const followed = json(200, valid);
    Object.defineProperty(followed, "redirected", { value: true });
    const result = await readManageEventEdit("event-1", async (path, init) => {
      calls++;
      assert.equal(path, "/api/manage/events/event-1/edit");
      assert.equal(init.redirect, "error");
      return followed;
    });
    assert.deepEqual(result, { status: "unavailable" }, "followed redirect must fail closed");
    assert.equal(followed.bodyUsed, false, "redirected body must not be parsed");
    assert.equal(calls, 1);

    let blockedCalls = 0;
    const blocked = await readManageEventEdit("event-1", async (_path, init) => {
      blockedCalls++;
      assert.equal(init.redirect, "error");
      // Native Fetch rejects a redirect in redirect:error mode instead of
      // returning a Response; model that transport boundary for each 3xx code.
      throw new TypeError("redirect blocked by Fetch");
    });
    assert.deepEqual(blocked, { status: "unavailable" });
    assert.equal(blockedCalls, 1);
  }
});

test("MIG-0721 U02a: abort retires a delayed successful edit response", async () => {
  const controller = new AbortController();
  let resolveResponse;
  let observedSignal;
  const pending = readManageEventEdit("event-1", (_path, init) => {
    observedSignal = init.signal;
    return new Promise(resolve => { resolveResponse = resolve; });
  }, controller.signal);
  assert.equal(observedSignal, controller.signal);
  controller.abort();
  resolveResponse(json(200, editFixture()));
  assert.deepEqual(await pending, { status: "unavailable" });
});


test("MIG-0721 U02b: edit read validates opaque draft owner and never substitutes Active X", async () => {
  const dto = editFixture();
  const { draftAuthUserId: _owner, ...missingOwner } = dto;
  for (const invalid of [
    missingOwner, { ...dto, draftAuthUserId: "" }, { ...dto, draftAuthUserId: null },
    { ...dto, draftAuthUserId: 123 }, { ...missingOwner, userId: "auth-a", activeXUserId: "auth-a" },
  ]) {
    assert.deepEqual(await readManageEventEdit("event-1", async () => json(200, invalid)),
      { status: "unavailable" });
  }
  for (const owner of ["auth-a", "auth-b", "auth-a", "opaque/日本語"]) {
    const expected = { ...dto, draftAuthUserId: owner };
    assert.equal(expected.activeXUserId, null);
    const r = await readManageEventEdit("event-1", async () => json(200, expected));
    assert.deepEqual(r, { status: "ok", data: expected });
  }
});

// U02c uses injected verified-host grants. This is a mounted JSDOM consumer,
// not evidence that the actual protected host observes account transitions.
const editAuthority = (authUserId, generation) => ({ authUserId, generation });
const editDraftKey = authUserId => buildFormDraftStorageKey({
  authUserId, formId: "event-edit-event-1", schemaVersion: "event-form-v3",
});
const editReadFixture = (owner, title, editableSections = editFixture().editableSections) => ({
  ...editFixture(), draftAuthUserId: owner, editableSections,
  initial: { ...editFixture().initial, title },
});

async function withEventEdit(props, run) {
  let router;
  try {
    return await withDom("https://flamenode.test/manage/events/event-1/edit", async view => {
      const { dom, container, root } = view;
      let updateProps;
      const commits = [];
      function Host() {
        const [current, update] = React.useState(props);
        updateProps = update;
        return React.createElement(React.Profiler, { id: "event-edit", onRender() {
          commits.push({ generation: current.authority?.generation ?? null,
            title: container.querySelector('[name="title"]')?.value ?? null,
            hasForm: Boolean(container.querySelector("form")) });
        } }, React.createElement(EventEdit, current));
      }
      router = createMemoryRouter([
        { path: "/manage/events/:id/edit", element: React.createElement(Host) },
      ], { initialEntries: ["/manage/events/event-1/edit"] });
      await React.act(async () => root.render(React.createElement(RouterProvider, { router })));
      const change = (name, value) => React.act(async () => {
        const input = container.querySelector('[name="' + name + '"]');
        assert.ok(input, name);
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      await run({ ...view, router, commits, change,
        update: next => React.act(async () => updateProps(previous => ({ ...previous, ...next }))) });
    });
  } finally {
    router?.dispose();
  }
}

test("MIG-0721 U02c: committed null-X A-B-A retires old reads and submit receipts; isolates and restores only the current draft", async () => {
  const pending = [], writes = [], navigation = [];
  const fetchFn = (path, init) => new Promise(resolve => pending.push({ path, init, resolve }));
  const ports = { createEvent: async () => assert.fail("edit must not create"),
    updateEvent: data => new Promise(resolve => writes.push({ data, resolve })),
    router: { push: href => navigation.push(href), refresh: () => navigation.push("refresh") } };
  await withEventEdit({ ...ports, fetchFn, authority: null }, async ({ dom, container, commits, change, update }) => {
    const title = () => container.querySelector('[name="title"]')?.value ?? null;
    const finish = (index, body) => React.act(async () => pending[index].resolve(json(200, body)));
    assert.equal(pending.length, 0);
    await update({ authority: editAuthority("auth-a", "a1") });
    assert.equal(pending.length, 1);
    assert.equal(title(), null);
    await finish(0, editReadFixture("auth-a", "Server A"));
    assert.equal(title(), "Server A");
    assert.equal(container.querySelector('[name="revision"]').value, "0");
    assert.ok(container.querySelector('a[href="/manage/events/event-1/slots"]'));
    assert.equal(container.querySelector('[name="title"]').readOnly, false);
    await update({ authority: editAuthority("auth-a", "a1") });
    assert.equal(pending.length, 1, "same verified generation is not a new read");
    await change("title", "Private A draft");
    await React.act(async () => dom.window.dispatchEvent(new dom.window.Event("pagehide")));
    assert.equal(JSON.parse(dom.window.localStorage.getItem(editDraftKey("auth-a"))).value.title, "Private A draft");
    const submit = () => container.querySelector("form").dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    await React.act(async () => { submit(); submit(); });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].data.get("revision"), "0");

    const switchFrame = commits.length;
    await update({ authority: editAuthority("auth-b", "b1") });
    assert.equal(pending.length, 2);
    assert.equal(title(), null);
    assert.ok(commits.slice(switchFrame).every(frame => !frame.hasForm));
    // A response for the wrong Auth user may not select or restore that draft.
    await finish(1, editReadFixture("auth-a", "Mismatched old A"));
    assert.equal(title(), null);
    assert.doesNotMatch(container.textContent, /Mismatched old A|Private A draft/);
    const retry = [...container.querySelectorAll("button")].find(b => b.textContent.trim() === "イベント設定を再取得");
    assert.ok(retry);
    await React.act(async () => retry.click());
    assert.equal(pending.length, 3);
    await finish(2, editReadFixture("auth-b", "Server B"));
    assert.equal(title(), "Server B");
    await change("title", "Private B draft");
    await React.act(async () => dom.window.dispatchEvent(new dom.window.Event("pagehide")));
    assert.equal(JSON.parse(dom.window.localStorage.getItem(editDraftKey("auth-b"))).value.title, "Private B draft");
    await update({ refreshKey: 1 });
    assert.equal(title(), null);
    assert.equal(pending.length, 4);
    await update({ authority: editAuthority("auth-a", "a2") });
    assert.equal(pending.length, 5);
    assert.ok(pending[3].init.signal.aborted);
    await finish(3, editReadFixture("auth-b", "Retired B"));
    assert.equal(title(), null);
    await finish(4, editReadFixture("auth-a", "Fresh server A"));
    assert.equal(title(), "Private A draft");
    await React.act(async () => writes[0].resolve({ ok: true, eventId: "event-1", pendingPublicReflection: true }));
    assert.deepEqual(navigation, [], "retired write receipt cannot refresh the current visit");
    assert.equal(title(), "Private A draft");
    assert.ok(dom.window.localStorage.getItem(editDraftKey("auth-a")));
    assert.doesNotMatch(container.textContent, /Retired B|Private B draft|保存しました/);
    assert.ok(pending.every(p => p.path === "/api/manage/events/event-1/edit" &&
      p.init.method === "GET" && p.init.cache === "no-store"));
    await update({ authority: null });
    assert.equal(title(), null);
    assert.equal(pending.length, 5);
  });
});

test("MIG-0721 U02c: current grant requires fresh valid owner/resource/section receipt; slot-only permission and denial controls", async () => {
  const pending = [];
  const fetchFn = (path, init) => new Promise(resolve => pending.push({ path, init, resolve }));
  const onlySlots = { basic: false, publish: false, questions: false, slots: true };
  const valid = editReadFixture("auth-a", "Only slots", onlySlots);
  await withEventEdit({ ...eventNewPorts, authority: editAuthority("auth-a", "g1"), fetchFn },
    async ({ container, commits, update }) => {
      const form = () => container.querySelector("form");
      const resolve = response => React.act(async () => pending.at(-1).resolve(response));
      await resolve(json(200, valid));
      assert.ok(form());
      assert.equal(form().querySelector('[name="title"]').readOnly, true);
      assert.equal(form().querySelector("#section-slots [role=status]"), null);
      for (const section of ["basic", "publish", "questions"]) {
        assert.match(form().querySelector("#section-" + section).textContent, /変更権限がありません/);
      }
      let revision = 0;
      for (const response of [
        json(401, {}), json(403, { redirect: "/dashboard" }), json(404, {}),
        json(503, {}), new Response("{", { status: 200 }),
        json(200, { ...valid, draftAuthUserId: "auth-b" }),
        json(200, { ...valid, initial: { ...valid.initial, id: "other" } }),
        json(200, { ...valid, initial: { ...valid.initial, video_form_settings_json: "{" } }),
        json(200, { ...valid, initial: { ...valid.initial, custom_questions: [
          ...valid.initial.custom_questions, ...valid.initial.custom_questions,
        ] } }),
        ...[[""], ["duplicate","duplicate"], ["x".repeat(201)], Array.from({length:51},(_,i)=>"choice-"+i), ["\uD83D"]].map(options =>
          json(200, { ...valid, initial: { ...valid.initial, custom_questions: [
            { ...valid.initial.custom_questions[0], options },
          ] } })),
        json(200, { ...valid, editableSections: { ...onlySlots, slots: false } }),
      ]) {
        const start = commits.length;
        await update({ refreshKey: ++revision });
        assert.equal(form(), null, "explicit refresh removes prior private controls");
        assert.ok(commits.slice(start).every(frame => !frame.hasForm));
        await resolve(response);
        assert.equal(form(), null);
        assert.doesNotMatch(container.textContent, /Only slots/);
        await update({ refreshKey: ++revision });
        await resolve(json(200, valid));
        assert.ok(form());
      }
      const count = pending.length;
      await update({ authority: editAuthority(" auth-a ", "g2") });
      assert.equal(form(), null, "must not trim an opaque authenticated owner into another draft bucket");
      assert.equal(pending.length, count);
    });
});


test("MIG-0721 U02d: rename form preserves CURRENT confirmation, FormData, error and replace/refresh", async () => {
  let nextResult = { ok: false, message: "rename rejected", pendingPublicReflection: false };
  const submitted = [];
  const replacements = [];
  const refreshes = [];
  await withDom("https://flamenode.test/manage/events/event-1/edit", async ({ dom, container, root }) => {
    let generation = 0;
    const mount = () => React.act(async () => root.render(React.createElement(RenameEventIdForm, {
      key: ++generation, eventId: "event-1",
      renameEvent: async formData => { submitted.push(formData); return nextResult; },
      onReplace: href => replacements.push(href),
      onRefresh: () => refreshes.push("refresh"),
    })));
    await mount();
    const setValue = (input, value) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };
    let form = container.querySelector("form");
    let newId = container.querySelector("#admin-new-event-id");
    let confirm = container.querySelector("#admin-event-id-confirm");
    let button = form.querySelector('button[type="submit"]');
    assert.ok(form && newId && confirm && button);
    assert.equal(button.disabled, true);
    await React.act(async () => {
      setValue(newId, "new-event");
      setValue(confirm, "event-2");
    });
    assert.equal(button.disabled, true, "confirmation must exactly match the old ID");
    await React.act(async () => setValue(confirm, "event-1"));
    assert.equal(button.disabled, false);
    await React.act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    assert.equal(submitted.length, 1);
    assert.deepEqual([...submitted[0].entries()], [
      ["old_event_id", "event-1"], ["new_event_id", "new-event"], ["confirm", "event-1"],
    ]);
    assert.match(container.querySelector('[role="alert"]').textContent, /rename rejected/);
    assert.equal(button.disabled, false, "definite denial retains explicit retry");
    assert.deepEqual(replacements, []);
    // SA-021 returns the exact submitted new ID, not a different valid ID
    // or an arbitrary encoded path. Malformed success means unknown outcome.
    for (const receipt of [
      null, [], {}, { ok: "true", eventId: "new-event" },
      { ok: true }, { ok: true, eventId: "renamed/id" },
      { ok: true, eventId: "event-1" }, { ok: true, eventId: "other-event" },
      { ok: true, eventId: "new-event", pendingPublicReflection: "true" },
      { ok: false, message: {} },
      { ok: false, eventId: "new-event" }, { ok: false, eventId: "event-1" },
      { ok: false, eventId: "" }, { ok: false, eventId: null },
      { ok: false, pendingPublicReflection: true },
      { ok: false, eventId: "new-event", pendingPublicReflection: true },
    ]) {
      await mount();
      form = container.querySelector("form");
      newId = container.querySelector("#admin-new-event-id");
      confirm = container.querySelector("#admin-event-id-confirm");
      button = form.querySelector('button[type="submit"]');
      await React.act(async () => { setValue(newId, "new-event"); setValue(confirm, "event-1"); });
      nextResult = receipt;
      const before = submitted.length;
      await React.act(async () => {
        form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      assert.match(container.querySelector('[role="alert"]').textContent, /処理結果を確認できませんでした/);
      assert.deepEqual(replacements, []);
      assert.deepEqual(refreshes, []);
      assert.equal(submitted.length, before + 1, "no automatic replay");
      assert.equal(newId.value, "new-event");
      assert.equal(confirm.value, "event-1");
      assert.equal(button.disabled, true);
      await React.act(async () => {
        form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
        form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      });
      assert.equal(submitted.length, before + 1, "unknown receipt fences even direct submit");
    }
    await mount();
    form = container.querySelector("form");
    newId = container.querySelector("#admin-new-event-id");
    confirm = container.querySelector("#admin-event-id-confirm");
    button = form.querySelector('button[type="submit"]');
    await React.act(async () => { setValue(newId, "new-event"); setValue(confirm, "event-1"); });
    nextResult = { ok: true, eventId: "new-event", pendingPublicReflection: true };
    const before = submitted.length;
    await React.act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    assert.deepEqual(replacements, ["/manage/events/new-event/edit"]);
    assert.deepEqual(refreshes, ["refresh"]);
    assert.equal(submitted.length, before + 1);
    assert.equal(button.disabled, true, "confirmed write cannot be repeated before navigation/readback");
    await React.act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.equal(submitted.length, before + 1);
  });
});

test("MIG-0721 U02d: delete form rejects a nonmatching confirmation and navigates only after success", async () => {
  let nextResult = { ok: false, message: "delete rejected", pendingPublicReflection: false };
  const submitted = [];
  const navigations = [];
  await withDom("https://flamenode.test/manage/events/event-1/edit", async ({ dom, container, root }) => {
    let generation = 0;
    const mount = () => React.act(async () => root.render(React.createElement(DeleteEventForm, {
      key: ++generation, eventId: "event-1",
      redirectHref: "/manage",
      deleteEvent: async formData => { submitted.push(formData); return nextResult; },
      onNavigate: href => navigations.push(href),
    })));
    await mount();
    const setValue = (input, value) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };
    let form = container.querySelector("form");
    let input = form.querySelector("input");
    let button = form.querySelector('button[type="submit"]');
    assert.ok(form && input && button);
    assert.equal(button.disabled, true);
    await React.act(async () => setValue(input, "event-2"));
    assert.equal(button.disabled, true);
    await React.act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    assert.equal(submitted.length, 0, "a programmatic submit must still fail closed");
    assert.match(container.querySelector('[role="alert"]').textContent, /完全一致/);
    await React.act(async () => setValue(input, "event-1"));
    assert.equal(button.disabled, false);
    await React.act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    assert.equal(submitted.length, 1);
    assert.deepEqual([...submitted[0].entries()], [
      ["event_id", "event-1"], ["confirm", "event-1"],
    ]);
    assert.match(container.querySelector('[role="alert"]').textContent, /delete rejected/);
    assert.equal(button.disabled, false, "definite denial retains explicit retry");
    assert.deepEqual(navigations, []);
    for (const receipt of [
      null, [], {}, { ok: 1 }, { ok: "false" },
      { ok: true, eventId: "another-event" }, { ok: true, eventId: null },
      { ok: true, pendingPublicReflection: 1 }, { ok: false, message: {} },
      { ok: false, eventId: "event-1" }, { ok: false, eventId: "other-event" },
      { ok: false, eventId: "" }, { ok: false, eventId: null },
      { ok: false, pendingPublicReflection: true },
      { ok: false, eventId: "event-1", pendingPublicReflection: true },
    ]) {
      await mount();
      form = container.querySelector("form");
      input = form.querySelector("input");
      button = form.querySelector('button[type="submit"]');
      await React.act(async () => setValue(input, "event-1"));
      nextResult = receipt;
      const before = submitted.length;
      await React.act(async () => {
        form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      assert.match(container.querySelector('[role="alert"]').textContent, /処理結果を確認できませんでした/);
      assert.deepEqual(navigations, []);
      assert.equal(submitted.length, before + 1, "no automatic replay");
      assert.equal(input.value, "event-1");
      assert.equal(button.disabled, true);
      await React.act(async () => {
        form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
        form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      });
      assert.equal(submitted.length, before + 1, "unknown receipt fences even direct submit");
    }
    await mount();
    form = container.querySelector("form");
    input = form.querySelector("input");
    button = form.querySelector('button[type="submit"]');
    await React.act(async () => setValue(input, "event-1"));
    nextResult = { ok: true };
    const before = submitted.length;
    await React.act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    assert.deepEqual(navigations, ["/manage"]);
    assert.equal(submitted.length, before + 1);
    assert.equal(button.disabled, true, "confirmed write cannot be repeated before navigation/readback");
    await React.act(async () => form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.equal(submitted.length, before + 1);
  });
});

test("MIG-0721 U02d: danger forms reject invalid and duplicate submits, and retire delayed receipts across A-B-A", async () => {
  for (const scenario of [
    { component: RenameEventIdForm, port: "renameEvent", success: { ok: true, eventId: "new-event" },
      expected: ["replace:/manage/events/new-event/edit", "refresh"] },
    { component: DeleteEventForm, port: "deleteEvent", success: { ok: true },
      expected: ["navigate:/manage"] },
  ]) {
    await withDom("https://flamenode.test/manage/events/event-1/edit", async ({ dom, container, root }) => {
      const requests = [];
      const effects = [];
      let navigationFails = false;
      const navigate = effect => {
        effects.push(effect);
        if (navigationFails) throw new Error("navigation unavailable");
      };
      const write = formData => new Promise((resolve, reject) => requests.push({ formData, resolve, reject }));
      const mount = key => React.act(async () => root.render(React.createElement(React.StrictMode, null,
        React.createElement(scenario.component, {
          key, eventId: "event-1", redirectHref: "/manage",
          [scenario.port]: write,
          onReplace: href => navigate("replace:" + href),
          onRefresh: () => navigate("refresh"),
          onNavigate: href => navigate("navigate:" + href),
        }))));
      const setValue = (input, value) => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      };
      const fill = (confirmation, nextId = "new-event") => React.act(async () => {
        if (scenario.port === "renameEvent") {
          setValue(container.querySelector('[name="new_event_id"]'), nextId);
          setValue(container.querySelector('[name="confirm"]'), confirmation);
        } else {
          setValue(container.querySelector('form input[type="text"]'), confirmation);
        }
      });
      const submit = (count = 1) => React.act(async () => {
        const form = container.querySelector("form");
        for (let i = 0; i < count; i++) {
          form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
        }
      });
      const alert = () => container.querySelector('[role="alert"]');
      await mount("A");
      await fill("wrong");
      await submit();
      assert.equal(requests.length, 0, scenario.port + ": programmatic confirmation bypass");
      assert.match(alert().textContent, /完全一致/);
      if (scenario.port === "renameEvent") {
        for (const invalid of ["event-1", ".", "bad/id", " new-event ", "x".repeat(65), "日本語"]) {
          await fill("event-1", invalid);
          assert.equal(container.querySelector('button[type="submit"]').disabled, true, invalid);
          await submit();
          assert.equal(requests.length, 0, invalid);
          assert.match(alert().textContent, /有効なイベントID/);
        }
      }
      await fill("event-1");
      assert.equal(container.querySelector('button[type="submit"]').disabled, false);
      if (scenario.port === "renameEvent") {
        const input = container.querySelector('[name="new_event_id"]');
        const pattern = new RegExp("^(?:" + input.pattern + ")$", "v");
        assert.ok(pattern.test("new-event_1"));
        assert.equal(pattern.test("bad/id"), false);
      }
      await submit(2);
      assert.equal(requests.length, 1, "single-flight before React commits pending state");
      assert.equal(container.querySelector('button[type="submit"]').disabled, true);
      await mount("B");
      await fill("event-1");
      await submit();
      assert.equal(requests.length, 2);
      await mount("A");
      await fill("event-1");
      await submit();
      assert.equal(requests.length, 3, "fresh A lifetime is not the previous A");
      await React.act(async () => requests[0].resolve(scenario.success));
      await React.act(async () => requests[1].reject(new Error("retired transport")));
      assert.deepEqual(effects, [], "retired success/rejection cannot navigate or refresh");
      assert.equal(alert(), null);
      assert.equal(container.querySelector('button[type="submit"]').disabled, true);
      await React.act(async () => requests[2].reject(new Error("current transport")));
      assert.match(alert().textContent, /処理結果を確認できませんでした/);
      assert.deepEqual(effects, []);
      assert.equal(requests.length, 3, "never automatically retry an unknown write outcome");
      await submit(2);
      assert.equal(requests.length, 3, "unknown outcome cannot be retried in the same form");
      assert.equal(container.querySelector('button[type="submit"]').disabled, true);

      // A newly admitted read lifetime may submit; confirmed success with
      // failed navigation stays locked and is not reported as unknown.
      await mount("fresh-read");
      await fill("event-1");
      navigationFails = true;
      await submit();
      assert.equal(requests.length, 4);
      await React.act(async () => requests[3].resolve(scenario.success));
      assert.deepEqual(effects, scenario.expected.slice(0, 1));
      assert.match(alert().textContent, /処理は完了しましたが、画面を更新できませんでした/);
      assert.equal(container.querySelector('button[type="submit"]').disabled, true);
      await submit(2);
      assert.equal(requests.length, 4);
      effects.length = 0;
      navigationFails = false;
      await mount("another-fresh-read");
      await fill("event-1");
      await submit();
      assert.equal(requests.length, 5);
      await React.act(async () => requests[4].resolve(scenario.success));
      assert.deepEqual(effects, scenario.expected);
      assert.equal(alert(), null);
      assert.equal(container.querySelector('button[type="submit"]').disabled, true);
      await submit(2);
      assert.equal(requests.length, 5);
    });
  }
});

test("MIG-0721 U02d: EventEdit exposes danger forms only for admin with both explicit mutation ports", async () => {
  async function mount({ isAdmin, withPorts }) {
    const pending = [];
    const fetchFn = (path, init) => new Promise(resolve => pending.push({ path, init, resolve }));
    await withEventEdit({
      ...eventNewPorts,
      authority: editAuthority("auth-a", "u02d"),
      fetchFn,
      ...(withPorts ? {
        renameEvent: async () => ({ ok: false }),
        deleteEvent: async () => ({ ok: false }),
      } : {}),
    }, async ({ container }) => {
      assert.equal(pending.length, 1);
      await React.act(async () => pending[0].resolve(json(200, {
        ...editReadFixture("auth-a", "Admin event"),
        isAdmin,
        ...(isAdmin ? { editableSections: { basic: true, publish: true, questions: true, slots: true },
          manageStaffXUserIds: [] } : {}),
      })));
      const danger = container.querySelector(".fn-console-panel--danger");
      if (isAdmin && withPorts) {
        assert.ok(danger);
        assert.ok(container.querySelector('input[name="new_event_id"]'));
        assert.match(danger.textContent, /イベントを非公開にする/);
      } else {
        assert.equal(danger, null, "never render inert or non-admin danger controls");
      }
    });
  }
  await mount({ isAdmin: true, withPorts: false });
  await mount({ isAdmin: false, withPorts: true });
  await mount({ isAdmin: true, withPorts: true });
});


test("MIG-0721 U02e: EventEdit uses CURRENT ManageEventPageShell identity, navigation, pending and accent props", async () => {
  const current = {
    ...editReadFixture("auth-a", "Shell parity event"),
    pendingCount: 4,
    activeXUserId: "active-x",
    manageStaffXUserIds: ["staff-x"],
    initial: { ...editReadFixture("auth-a", "Shell parity event").initial, accent_color: "#1a2b3c" },
  };
  await withEventEdit({
    ...eventNewPorts,
    authority: editAuthority("auth-a", "u02e"),
    fetchFn: async () => json(200, current),
  }, async ({ container }) => {
    const shell = container.querySelector(".manage-event-page-shell");
    assert.ok(shell, "the existing shared ManageEventPageShell must wrap EventEdit");
    assert.equal(shell.style.getPropertyValue("--manage-event-accent"), "#1a2b3c");
    assert.equal(shell.querySelector("h1")?.textContent, "Shell parity event");
    const back = [...shell.querySelectorAll("a")].find(a => a.textContent.includes("イベント概要へ"));
    assert.equal(back?.getAttribute("href"), "/manage/events/event-1");
    const activeTab = shell.querySelector('.fn-console-event-tabs a[aria-current="page"]');
    assert.match(activeTab?.textContent ?? "", /設定/);
    assert.equal(shell.querySelector(".fn-console-event-tab-count")?.textContent, "4");
    const notice = shell.querySelector(".manage-active-x-notice");
    assert.ok(notice, "non-admin Active X mismatch remains a notice");
    assert.match(notice.textContent, /@active-x/);
    const slots = shell.querySelector('.manage-slot-quicklink a[href="/manage/events/event-1/slots"]');
    assert.match(slots?.textContent ?? "", /枠設定を開く/);
  });

  await withEventEdit({
    ...eventNewPorts,
    authority: editAuthority("auth-a", "u02e-admin"),
    fetchFn: async () => json(200, { ...current, isAdmin: true,
      editableSections: { basic: true, publish: true, questions: true, slots: true }, manageStaffXUserIds: [] }),
  }, async ({ container }) => {
    assert.ok(container.querySelector(".manage-event-page-shell"));
    assert.equal(container.querySelector(".manage-active-x-notice"), null,
      "CURRENT hides the Active X mismatch notice for admins");
  });
});

test("MIG-0721 U02b: editable question snapshot must match Hono partitions and bounds", async () => {
  const dto = editFixture();
  const stage = JSON.parse(dto.initial.video_form_settings_json).stage_permissions[0];
  const general = dto.initial.custom_questions[0];
  const stages = n => Array.from({length:n},(_,i)=>({...stage,id:"stage_permission_"+i}));
  const generals = n => Array.from({length:n},(_,i)=>({...general,clientId:"q"+i,question_key:"general_"+i}));
  const settings = rows => JSON.stringify({stage_permissions:rows});
  const cases = [
    [{video_form_settings_json:null,custom_questions:[]},true],
    [{video_form_settings_json:settings([]),custom_questions:[]},true],
    [{video_form_settings_json:settings(stages(100)),custom_questions:generals(18)},true],
    [{video_form_settings_json:settings([{...stage,id:"stage_permission",enabled:false,label:"",description:"",placeholder:""}])},true],
    [{video_form_settings_json:settings([{...stage,id:"stage_permission_legacy / 日本語"}])},true],
    // Preserve a single legacy identity, but never admit two rows that
    // CURRENT would normalize to the same persisted question key.
    [{video_form_settings_json:settings([{...stage,id:"stage_permission_a/b"},{...stage,id:"stage_permission_a_b"}])},false],
    [{video_form_settings_json:settings([{...stage,id:"stage_permission_"+"a".repeat(50)+"x"},{...stage,id:"stage_permission_"+"a".repeat(50)+"y"}])},false],
    [{custom_questions:[{...general,question_key:"  "}]},false],
    [{custom_questions:[{...general,question_key:" stage_permission "}]},false],
    [{custom_questions:[{...general,question_key:"stage_permission/legacy"}]},false],
    [{custom_questions:[{...general,question_key:"general/legacy"}]},true],
    [{custom_questions:[{...general,question_key:"general/legacy"},{...general,clientId:"other",question_key:"general_legacy"}]},false],
    [{custom_questions:[{...general,question_key:"general_a"},{...general,clientId:"other",question_key:" general_a "}]},false],
    [{custom_questions:[{...general,question_key:"q".repeat(64)+"a"},{...general,clientId:"other",question_key:"q".repeat(64)+"b"}]},false],
    [{video_form_settings_json:settings(stages(101))},false],
    [{custom_questions:generals(19)},false],
    [{video_form_settings_json:""},false],
    [{video_form_settings_json:"{"},false],
    [{video_form_settings_json:"null"},false],
    [{video_form_settings_json:"[]"},false],
    [{video_form_settings_json:"{}"},false],
    [{video_form_settings_json:'{"stage_permissions":null}'},false],
    [{video_form_settings_json:'{"stage_permissions":{}}'},false],
    ...[null,[],{},1,{...stage,id:7},{...stage,id:"general_q"},
      {...stage,enabled:1},{...stage,required:"false"},{...stage,label:null},
      {...stage,description:undefined},{...stage,placeholder:0}].map(row=>[
        {video_form_settings_json:settings([row])},false
    ]),
    [{video_form_settings_json:settings([stage,{...stage,label:"Duplicate"}])},false],
    [{custom_questions:[general,{...general,clientId:"other"}]},false],
    [{custom_questions:[general,{...general,question_key:"other"}]},false],
    [{custom_questions:[{...general,question_key:"stage_permission"}]},false],
    [{custom_questions:[{...general,question_key:"stage_permission_2"}]},false],
    [{custom_questions:[{...general,question_key:"stage_permissionX"}]},true],
  ];
  for (const [patch, accepted] of cases) {
    let calls=0;
    const body={...dto,initial:{...dto.initial,...patch}};
    const result=await readManageEventEdit("event-1",async(path,init)=>{
      calls++;
      assert.equal(path,"/api/manage/events/event-1/edit");
      assert.equal(init.redirect,"error");
      return json(200,body);
    });
    assert.equal(calls,1);
    assert.deepEqual(result,accepted?{status:"ok",data:body}:{status:"unavailable"});
  }
});


test("MIG-0721 U02b: editable question choices preserve actual CURRENT/Hono normalization and bounds", async () => {
  const dto = editFixture(), question = dto.initial.custom_questions[0];
  const cases = [
    [[], true], [["A", "B"], true], [["A", "a"], true],
    [Array.from({length:50},(_,i)=>"choice-"+i),true],
    [["x".repeat(200)],true], [["😀".repeat(100)],true],
    [["x".repeat(199)+" "],true], [["x".repeat(198)+"😀"],true],
    [[""],false], [["A","A"],false],
    [Array.from({length:51},(_,i)=>"choice-"+i),false],
    [["x".repeat(201)],false], [["😀".repeat(101)],false],
    [["x".repeat(199)+"\uD83D"],false], [["\uD83D"],false],
  ];
  for (const type of ["text","textarea","select","radio","checkbox"]) {
    for (const enabled of [true,false]) {
      for (const [choices, accepted] of cases) {
        // Text questions and disabled questions are still stored and
        // returned by this edit endpoint; do not apply posting rules here.
        const body={...dto,initial:{...dto.initial,custom_questions:[{...question,type,enabled,options:choices}]}};
        let calls=0;
        const result=await readManageEventEdit("event-1",async(path,init)=>{
          calls++;
          assert.equal(path,"/api/manage/events/event-1/edit");
          assert.equal(init.redirect,"error");
          return json(200,body);
        });
        assert.equal(calls,1);
        assert.deepEqual(result,accepted?{status:"ok",data:body}:{status:"unavailable"});
      }
    }
  }
});

test("MIG-0721 U02a: non-direct edit receipts cannot supply a DTO or denial", async () => {
  for (const status of [200,401,403,404,501]) {
    for (const type of ["opaque","opaqueredirect"]) {
      const receipt=json(status,editFixture());
      Object.defineProperty(receipt,"type",{value:type});
      let calls=0;
      const result=await readManageEventEdit("event-1",async(_path,init)=>{
        calls++;
        assert.equal(init.redirect,"error");
        return receipt;
      });
      assert.deepEqual(result,{status:"unavailable"});
      assert.equal(receipt.bodyUsed,false);
      assert.equal(calls,1);
    }
  }
  const controller=new AbortController();
  controller.abort();
  let calls=0;
  const aborted=await readManageEventEdit("event-1",async()=>{
    calls++;
    return json(200,editFixture());
  },controller.signal);
  assert.deepEqual(aborted,{status:"unavailable"});
  assert.equal(calls,0);
});

test("MIG-0721 U03b: new-event initial failure retries the same template without reloading", async () => {
  const pending=[];
  const fetchFn=(url,init)=>new Promise(resolve=>pending.push({url,init,resolve}));
  await withEventNew({...eventNewPorts,fetchFn},async({dom,container,router,commits})=>{
    assert.equal(pending.length,1);
    await React.act(async()=>pending[0].resolve(json(503,{})));
    assert.equal(container.querySelector("form"),null);
    const retry=[...container.querySelectorAll("button")].find(button=>button.textContent==="イベント作成情報を再取得");
    assert.ok(retry);
    const start=commits.length;
    await React.act(async()=>retry.dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true})));
    assert.equal(pending.length,2);
    assert.equal(pending[0].init.signal.aborted,true);
    assert.equal(pending[1].url,pending[0].url);
    assert.match(container.textContent,/読み込み中/);
    assert.equal(container.querySelector("form"),null);
    assert.ok(commits.slice(start).every(frame=>!frame.hasForm));
    await React.act(async()=>pending[1].resolve(json(200,eventNew)));
    assert.ok(container.querySelector("form"));
    assert.equal(router.state.location.pathname,"/admin/events/new");
    assert.equal(router.state.location.search,"?template=t1");
    assert.ok(pending.every(call=>call.init.method==="GET"&&call.init.cache==="no-store"));
  });
});

test("MIG-0721 U02a: edit receipt revision, pending count and admin grant match CURRENT write contract", async () => {
  const keys = ["basic", "publish", "questions", "slots"];
  const revisions = [0, -1, 1700000000, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1.5, -0.5, Number.MAX_SAFE_INTEGER+1, Number.MIN_SAFE_INTEGER-1];
  const counts = [0, 1, 200, Number.MAX_SAFE_INTEGER, -1, 0.5, Number.MAX_SAFE_INTEGER+1];
  for(const isAdmin of [false,true]) for(let mask=0;mask<16;mask++) {
    // A staff member with no editable section is handled by EventEdit's
    // existing NotFoundView; an admin never has a partial grant.
    const editableSections=Object.fromEntries(keys.map((key,i)=>[key,Boolean(mask&(1<<i))]));
    for(const revision of revisions) for(const pendingCount of counts){
      const base=editFixture();
      const body={...base,isAdmin,pendingCount,editableSections,
        manageStaffXUserIds:isAdmin?[]:base.manageStaffXUserIds,
        initial:{...base.initial,updated_at:revision}};
      const accepted=Number.isSafeInteger(revision)&&Number.isSafeInteger(pendingCount)&&pendingCount>=0&&(!isAdmin||mask===15);
      const calls=[];
      const result=await readManageEventEdit("event-1",async(path,init)=>{
        calls.push(path);
        assert.equal(init.method,"GET");
        assert.equal(init.redirect,"error");
        return json(200,body);
      });
      assert.deepEqual(calls,["/api/manage/events/event-1/edit"]);
      assert.deepEqual(result,accepted?{status:"ok",data:body}:{status:"unavailable"});
    }
  }
});

test("MIG-0721 U02c: impossible revision/count/admin receipts retire form and recover by explicit read", async () => {
  const base=editReadFixture("auth-a","VALID_EDIT");
  const all={basic:true,publish:true,questions:true,slots:true};
  const bad=[
    {...base,initial:{...base.initial,updated_at:1.5}},
    {...base,initial:{...base.initial,updated_at:Number.MAX_SAFE_INTEGER+1}},
    {...base,pendingCount:-1},{...base,pendingCount:0.5},{...base,pendingCount:Number.MAX_SAFE_INTEGER+1},
    {...base,isAdmin:true,manageStaffXUserIds:[],editableSections:{...all,slots:false}},
    {...base,initial:{...base.initial,custom_questions:[
      {...base.initial.custom_questions[0],question_key:"question/alias"},
      {...base.initial.custom_questions[0],clientId:"other",question_key:"question_alias"},
    ]}},
    {...base,initial:{...base.initial,video_form_settings_json:JSON.stringify({stage_permissions:[
      {id:"stage_permission_a/b",enabled:true,required:false,label:"First",description:"",placeholder:""},
      {id:"stage_permission_a_b",enabled:true,required:false,label:"Second",description:"",placeholder:""},
    ]})}},
  ];
  for(const receipt of bad){
    const calls=[],writes=[];
    const fetchFn=async(path,init)=>{
      calls.push({path,init});
      const data=calls.length===1?{...receipt,initial:{...receipt.initial,title:"INVALID_PRIVATE_EDIT"}}:base;
      return json(200,data);
    };
    await withEventEdit({...eventNewPorts,authority:editAuthority("auth-a","receipt-fence"),fetchFn,
      updateEvent:async fd=>{writes.push(fd);return {ok:false}},
      renameEvent:async fd=>{writes.push(fd);return {ok:false}},
      deleteEvent:async fd=>{writes.push(fd);return {ok:false}},
    },async({container})=>{
      assert.equal(container.querySelector("form,.manage-event-page-shell,.fn-console-panel--danger"),null);
      assert.doesNotMatch(container.textContent,/INVALID_PRIVATE_EDIT/);
      assert.equal(calls.length,1);
      const retry=container.querySelector("button");
      assert.equal(retry?.textContent,"イベント設定を再取得");
      await React.act(async()=>retry.click());
      assert.equal(calls.length,2);
      assert.ok(container.querySelector("form"));
      assert.equal(container.querySelector('[name="revision"]')?.value,"0");
      assert.equal(container.querySelector('[name="title"]')?.value,"VALID_EDIT");
      assert.ok(calls.every(x=>x.path==="/api/manage/events/event-1/edit"&&x.init.method==="GET"&&x.init.redirect==="error"));
      assert.deepEqual(writes,[]);
    });
  }
});

test("MIG-0721 U03a: new-event owner and template picker receipt match the actual producer", async () => {
  const template = id => ({...templates.templates[0],id});
  const owners=["admin-account","opaque/日本語","a b",""," "," admin-account","admin-account\n","\u00a0admin-account"];
  const validOwner=owner=>owner.length>0&&owner.trim()===owner;
  for(const userId of owners) for(const guardOk of [true,false]) {
    for(const [rows,addressable] of [
      [[],true],[[template("t1")],true],
      [Array.from({length:100},(_,i)=>template("t"+i)),true],
      [Array.from({length:101},(_,i)=>template("t"+i)),false],
      [[template("t1"),template("t1")],false],
      [[template(""),template("t1")],false],
      [[template(" t1"),template("t1")],false],
      [[template("t1 "),template("t1")],false],
      [[template("\uD800")],false],
      [[template("日本語/ ?#%"),template("."),template(".."),template("T1"),template("t1")],true],
    ]) {
      let calls=0;
      const receipt={...eventNew,userId,guardOk,templates:rows};
      const result=await readAdminEventNew("t1",async(path,init)=>{
        calls++;
        assert.equal(path,"/api/admin-read/events/new?template=t1");
        assert.equal(init.method,"GET");
        assert.equal(init.redirect,"error");
        return json(200,receipt);
      });
      const expected=validOwner(userId)&&addressable&&(guardOk||rows.length===0);
      assert.equal(result.status,expected?"ok":"unavailable");
      assert.equal(calls,1);
      if(expected){
        assert.equal(result.data.formProps.draftAuthUserId,userId);
        assert.deepEqual(result.data.templates,rows);
        assert.equal(result.data.formProps.initial.explanation,"Template information");
      } else assert.equal("data" in result,false);
    }
  }
});

test("MIG-0721 U03b: invalid new-event owner or picker never mounts an initial draft and fresh read recovers", async () => {
  const template=id=>({...templates.templates[0],id});
  for(const patch of [
    {userId:""},{userId:" admin-account "},
    {templateName:null},
    {templateSettingsJson: JSON.stringify({explanation:"あ".repeat(22000)})},
    {guardOk:false,templates:[template("t1")]},
    {templates:[template("t1"),template("t1")]},
    {templates:[template("\uD800")]},
    {templates:Array.from({length:101},(_,i)=>template("t"+i))},
  ]){
    const calls=[],writes=[];
    const fetchFn=async(path,init)=>{
      calls.push({path,init});
      return json(200,calls.length===1?{...eventNew,templateName:"INVALID_NEW_EVENT",...patch}:eventNew);
    };
    await withEventNew({...eventNewPorts,fetchFn,
      createEvent:async fd=>{writes.push(fd);return {ok:false}},
      updateEvent:async fd=>{writes.push(fd);return {ok:false}},
    },async({container,dom,commits,assigned})=>{
      assert.equal(container.querySelector("form"),null);
      assert.doesNotMatch(container.textContent,/INVALID_NEW_EVENT/);
      assert.ok(commits.every(frame=>!frame.hasForm));
      assert.equal(dom.window.localStorage.getItem(eventDraftKey("admin-account")),null);
      assert.equal(calls.length,1);
      const retry=Array.from(container.querySelectorAll("button")).find(button=>button.textContent==="イベント作成情報を再取得");
      assert.ok(retry);
      await React.act(async()=>retry.click());
      assert.equal(calls.length,2);
      assert.ok(container.querySelector("form"));
      assert.equal(container.querySelector('[name="explanation"]').value,"Template information");
      assert.ok(calls.every(call=>call.path==="/api/admin-read/events/new?template=t1"&&call.init.method==="GET"&&call.init.redirect==="error"));
      assert.deepEqual(writes,[]);
      assert.deepEqual(assigned,[]);
    });
  }
});

test("MIG-0721 U02d: one edit snapshot serializes all three mutation families", async () => {
  for (const first of ["update","rename","archive"]) for (const second of ["update","rename","archive"]) {
    for (const receipt of [{ok:false},{ok:false,pendingPublicReflection:false},{ok:true,eventId:"event-1"},
      {ok:true,eventId:"new-event"},{ok:true},{ok:false,pendingPublicReflection:true},
      {ok:false,eventId:7},{ok:false,eventId:"event-1"},{ok:false,eventId:""},{ok:false,message:{}},{ok:"false"},null,[],"throw"]) for(const rotate of [false,true]){
      const phases=[],calls=[],data={};
      const gate=createEventEditMutationGate(p=>phases.push(p));
      const dispatch=family=>gate.run(async form=>{calls.push([family,form]);return {ok:false}},data);
      assert.equal((await dispatch(first)).ok,false);
      assert.equal(calls.length,0);
      let stop=gate.activate();
      let resolve,reject;
      const pending=gate.run(form=>{calls.push([first,form]);return new Promise((r,j)=>{resolve=r;reject=j})},data);
      assert.equal(phases.at(-1),"pending");
      assert.equal((await dispatch(second)).ok,false);
      assert.equal(calls.length,1);
      if(rotate){stop();assert.equal((await dispatch(second)).ok,false);stop=gate.activate();}
      if(receipt==="throw"){reject(Error("offline"));await assert.rejects(pending,/offline/)}
      else{resolve(receipt);assert.equal(await pending,receipt)}
      const retryable=!rotate && receipt?.ok===false &&
        receipt.eventId===undefined && receipt.message===undefined && receipt.pendingPublicReflection!==true;
      assert.equal(phases.at(-1),retryable?"idle":"readback");
      assert.equal((await dispatch(second)).ok,false);
      assert.equal(calls.length,retryable?2:1);
      assert.ok(calls.every(([,form])=>form===data));
      stop();const before=calls.length,notifications=phases.length;
      assert.equal((await dispatch(first)).ok,false);assert.equal(calls.length,before);
      assert.equal(phases.length,notifications);
    }
  }
});

test("MIG-0721 U02d: sibling event forms stay blocked until shared readback", async () => {
  const reads=[],writes=[];
  const write=family=>data=>new Promise((resolve,reject)=>writes.push({family,data,resolve,reject}));
  const current={...editReadFixture("auth-a","Event revision"),isAdmin:true,
    editableSections:{basic:true,publish:true,questions:true,slots:true},manageStaffXUserIds:[]};
  await withEventEdit({...eventNewPorts,updateEvent:write("update"),renameEvent:write("rename"),deleteEvent:write("archive"),
    authority:editAuthority("auth-a","shared-gate"),fetchFn:(_,init)=>new Promise(resolve=>reads.push({init,resolve}))},
    async({dom,container,change})=>{
      const finish=()=>React.act(async()=>reads.at(-1).resolve(json(200,current)));
      const form=family=>family==="update"?container.querySelector("form"):
        family==="rename"?container.querySelector('input[name="new_event_id"]').closest("form"):
        container.querySelector('input[placeholder="event-1"]').closest("form");
      const submit=family=>form(family).dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
      const buttons=()=>["update","rename","archive"].map(f=>form(f).querySelector('button[type="submit"]'));
      const prepare=async()=>{
        await change("new_event_id","new-event");await change("confirm","event-1");
        await React.act(async()=>{
          const input=container.querySelector('input[placeholder="event-1"]');
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input),"value").set.call(input,"event-1");
          input.dispatchEvent(new dom.window.Event("input",{bubbles:true}));
        });
        assert.ok(buttons().every(b=>!b.disabled));
      };
      await finish();await prepare();
      await React.act(async()=>{submit("update");submit("rename");submit("archive")});
      assert.deepEqual(writes.map(w=>w.family),["update"]);
      assert.ok(buttons().every(b=>b.disabled));
      await React.act(async()=>writes[0].resolve({ok:false,message:"definite refusal"}));
      assert.ok(buttons().every(b=>!b.disabled));
      await React.act(async()=>{submit("rename");submit("archive");submit("update")});
      assert.deepEqual(writes.map(w=>w.family),["update","rename"]);
      await React.act(async()=>writes[1].reject(Error("unknown outcome")));
      assert.ok(buttons().every(b=>b.disabled));
      assert.equal(container.querySelector('input[name="new_event_id"]').value,"new-event");
      await React.act(async()=>{submit("archive");submit("update");submit("rename")});
      assert.equal(writes.length,2);assert.equal(reads.length,1);
      const retry=[...container.querySelectorAll("button")].find(b=>b.textContent==="イベント設定を再取得");
      assert.ok(retry);await React.act(async()=>retry.click());
      assert.equal(reads.length,2);assert.equal(container.querySelector("form"),null);
      await finish();await prepare();
      await React.act(async()=>submit("archive"));
      assert.deepEqual(writes.map(w=>w.family),["update","rename","archive"]);
      await React.act(async()=>writes[2].resolve({ok:false}));
      assert.ok(buttons().every(b=>!b.disabled));
    });
});

test("MIG-0721 U02d: gate synchronously notifies sibling controls and ignores retired settlements", async () => {
  const gate=createEventEditMutationGate();
  const observed=[];
  const unsubscribe=gate.subscribe(()=>observed.push(gate.getPhase()));
  let deactivate=gate.activate();
  let finish;
  const pending=gate.run(()=>new Promise(resolve=>{finish=resolve}),{});
  assert.equal(gate.getPhase(),"pending");
  assert.deepEqual(observed,["idle","pending"]);
  let calls=0;
  assert.equal((await gate.run(async()=>{calls++;return {ok:false}},{})).ok,false);
  assert.equal(calls,0);
  deactivate();finish({ok:false});await pending;
  assert.deepEqual(observed,["idle","pending"],"no retired publication");
  deactivate=gate.activate();
  assert.deepEqual(observed,["idle","pending","readback"]);
  assert.equal(gate.getPhase(),"readback");
  unsubscribe();deactivate();
  gate.activate()();
  assert.equal(observed.length,3);
});

test("MIG-0721: only complete direct JSON GET receipts seed edit and creation forms", async () => {
  for (const [read, body] of [
    [(fetch, signal) => readManageEventEdit("event-1", fetch, signal), editFixture()],
    [(fetch, signal) => readAdminEventNew("t1", fetch, signal), eventNew],
  ]) {
    const metadata = [
      [{"content-type":"application/json"}, true],
      [{"content-type":"Application/JSON; charset=UTF-8"}, true],
      [{}, false],
      [{"content-type":"text/plain"}, false],
      [{"content-type":"application/jsonx"}, false],
      [{"content-type":"application/json","content-range":""}, false],
      [{"content-type":"application/json","content-range":"bytes 0-999/1000"}, false],
      [{"content-type":"application/json","content-range":"bytes */1000"}, false],
    ];
    for (const [headers, complete] of metadata) for (const ok of [true,false]) {
      for (const type of ["basic","error"]) {
        let calls=0, reads=0;
        const result=await read(async (_path,init)=>{
          calls++;
          assert.equal(init.method,"GET");
          assert.equal(init.redirect,"error");
          return {status:200,ok,type,redirected:false,headers:new Headers(headers),
            json:async()=>{reads++;return body;}};
        });
        const admitted=complete&&ok&&type==="basic";
        assert.equal(result.status,admitted?"ok":"unavailable");
        assert.equal(calls,1);
        assert.equal(reads,admitted?1:0);
      }
    }
    for (const [status,expected] of [[401,"anonymous"],[403,"forbidden"],[404,"notFound"],[501,"unsupported"],[503,"unavailable"]]) {
      let calls=0;
      const result=await read(async()=>{
        calls++;return new Response("{",{status,headers:{"content-type":"text/plain"}});
      });
      assert.equal(result.status,expected,"denial remains authoritative without usable JSON");
      assert.equal(calls,1);
    }
    const controller=new AbortController();
    controller.abort();
    let calls=0;
    assert.deepEqual(await read(async()=>{calls++;return json(200,body);},controller.signal),{status:"unavailable"});
    assert.equal(calls,0);
  }
});

test("MIG-0721: cancellation after shared GET decoding still retires both event form receipts", async () => {
  for (const [read,body] of [
    [(fetch,signal)=>readManageEventEdit("event-1",fetch,signal),editFixture()],
    [(fetch,signal)=>readAdminEventNew("t1",fetch,signal),eventNew],
  ]) {
    for (const cancel of [false,true]) {
      const controller=new AbortController();
      let calls=0,reads=0;
      const result=await read(async(_path,init)=>{
        calls++;
        assert.equal(init.signal,controller.signal);
        return {status:200,ok:true,type:"basic",redirected:false,
          headers:new Headers({"content-type":"application/json"}),json:()=>{
            reads++;
            // The first microtask queues cancellation behind getJson's
            // post-body check, but before its awaiting adapter consumes it.
            if(cancel) void Promise.resolve().then(()=>Promise.resolve().then(()=>controller.abort()));
            return Promise.resolve(body);
          }};
      },controller.signal);
      assert.equal(result.status,cancel?"unavailable":"ok");
      assert.equal(calls,1);
      assert.equal(reads,1);
      assert.equal(controller.signal.aborted,cancel);
    }
  }
});


test("MIG-0721 U02/U03: edit and creation GETs require coherent HTTP status/ok metadata before status mapping", async () => {
  const invalid = [
    { status: 200, ok: false },
    { status: 401, ok: true },
    { status: 403, ok: true },
    { status: 404, ok: true },
    { status: 501, ok: true },
    { status: 503, ok: true },
    { status: 0, ok: false },
    { status: 600, ok: false },
    { status: 200.5, ok: false },
    { status: 206, ok: false },
  ];
  for (const [read, body] of [
    [(fetch, signal) => readManageEventEdit("event-1", fetch, signal), editFixture()],
    [(fetch, signal) => readAdminEventNew("t1", fetch, signal), eventNew],
  ]) {
    for (const scenario of invalid) {
      let calls = 0, bodyReads = 0;
      const result = await read(async (_path, init) => {
        calls++;
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "error");
        return {
          ...scenario, redirected: false, type: "basic",
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => { bodyReads++; return body; },
        };
      });
      assert.deepEqual(result, { status: "unavailable" }, JSON.stringify(scenario));
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0, "incoherent status metadata must be rejected before JSON parsing");
    }
    for (const [status, ok, expected] of [
      [200, true, "ok"], [401, false, "anonymous"], [403, false, "forbidden"],
      [404, false, "notFound"], [501, false, "unsupported"], [503, false, "unavailable"],
    ]) {
      let calls = 0, bodyReads = 0;
      const result = await read(async (_path, init) => {
        calls++;
        assert.equal(init.redirect, "error");
        return {
          status, ok, redirected: false, type: "basic",
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => { bodyReads++; return status === 200 ? body : {}; },
        };
      });
      assert.equal(result.status, expected, "coherent direct status " + status);
      assert.equal(calls, 1);
      assert.equal(bodyReads, status === 200 || status === 403 ? 1 : 0);
    }
  }
});

test("MIG-0721 U02/U03: retired form reads settle before noncooperative fetch or JSON completes", async () => {
  const { getEventListeners } = await import("node:events");
  function within(pending) {
    let timer;
    return Promise.race([pending, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("retired event form did not settle")), 1000);
    })]).finally(() => clearTimeout(timer));
  }
  for (const [read, body, expectedPath] of [
    [(fetch, signal) => readManageEventEdit("event-1", fetch, signal), editFixture(), "/api/manage/events/event-1/edit"],
    [(fetch, signal) => readAdminEventNew("t1", fetch, signal), eventNew, "/api/admin-read/events/new?template=t1"],
  ]) {
    for (const stage of ["fetch", "json200", "json403"]) for (const late of ["success", "reject"]) {
      const controller = new AbortController();
      let entered, resolveLate, rejectLate, calls = 0, reads = 0;
      const started = new Promise(resolve => { entered = resolve; });
      const blocked = new Promise((resolve, reject) => { resolveLate = resolve; rejectLate = reject; });
      const pending = read(async (path, init) => {
        calls++;
        assert.equal(path, expectedPath);
        assert.equal(init.signal, controller.signal);
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "error");
        assert.equal(init.cache, "no-store");
        if (stage === "fetch") { entered(); return blocked; }
        const res = json(stage === "json403" ? 403 : 200, {});
        res.json = () => { reads++; entered(); return blocked; };
        return res;
      }, controller.signal);
      try {
        await within(started);
        controller.abort();
        assert.deepEqual(await within(pending), { status: "unavailable" });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(getEventListeners(controller.signal, "abort").length, 0);
        assert.equal(calls, 1);
        if (late === "reject") rejectLate(Error("late retired form read"));
        else if (stage === "fetch") {
          const res = json(200, body);
          res.json = async () => { reads++; return body; };
          resolveLate(res);
        } else resolveLate(stage === "json403" ? { redirect: "/dashboard" } : body);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(reads, stage === "fetch" ? 0 : 1);
        assert.equal(calls, 1);
        const fresh = new AbortController();
        assert.equal((await within(read(async () => json(200, body), fresh.signal))).status, "ok");
        assert.equal(getEventListeners(fresh.signal, "abort").length, 0);
      } finally {
        controller.abort();
        resolveLate(null);
      }
    }
  }
});

test("MIG-0721 U03b: authority rotation, removal and mismatched GET owner clear stale EventNew form state", async () => {
  for (const invalid of [
    null,
    { authUserId: "", generation: "g1" },
    { authUserId: " admin-account ", generation: "g1" },
    { authUserId: "admin-account", generation: "" },
    { authUserId: 123, generation: "g1" },
    { authUserId: "admin-account", generation: 1 },
  ]) {
    let calls = 0;
    await withEventNew({ ...eventNewPorts, authority: invalid, fetchFn: async () => { calls++; return json(200, eventNew); } },
      async ({ container }) => {
        assert.equal(calls, 0);
        assert.equal(container.querySelector("form"), null);
        assert.ok(container.querySelector('[role="status"]'));
      });
  }

  const pending = [];
  const fetchFn = (url, init) => new Promise(resolve => pending.push({ url, init, resolve }));
  await withEventNew({
    ...eventNewPorts,
    authority: { authUserId: "admin-account", generation: "g1" },
    fetchFn,
  }, async ({ dom, container, change, update, commits }) => {
    assert.equal(pending.length, 1);
    await React.act(async () => pending[0].resolve(json(200, eventNew)));
    assert.ok(container.querySelector("form"));
    await change("title", "Owner A secret draft");

    // Rotating authority behind the SAME fetchFn must immediately clear the stale form
    // and never preserve Owner A's form if the follow-up GET fails (503).
    const frameStart = commits.length;
    await update({ authority: { authUserId: "other-account", generation: "g2" } });
    assert.equal(container.querySelector("form"), null);
    assert.ok(commits.slice(frameStart).every(commit => !commit.hasForm));
    assert.equal(JSON.parse(dom.window.localStorage.getItem(eventDraftKey("admin-account"))).value.title, "Owner A secret draft");
    assert.equal(pending.length, 2);
    await React.act(async () => pending[1].resolve(json(503, {})));
    assert.equal(container.querySelector("form"), null);
    assert.match(container.querySelector('[role="alert"]').textContent, /取得できません/);

    // Same-owner generation change + mismatched GET userId must fail closed without mounting form.
    await update({ authority: { authUserId: "admin-account", generation: "g3" } });
    assert.equal(pending.length, 3);
    await React.act(async () => pending[2].resolve(json(200, { ...eventNew, userId: "other-account" })));
    assert.equal(container.querySelector("form"), null);
    assert.match(container.querySelector('[role="alert"]').textContent, /取得できません/);

    // Explicit retry with matching owner mounts cleanly, and authority removal clears it immediately.
    await React.act(async () => container.querySelector('[role="alert"] button').click());
    assert.equal(pending.length, 4);
    await React.act(async () => pending[3].resolve(json(200, eventNew)));
    assert.ok(container.querySelector("form"));
    assert.equal(container.querySelector('[name="title"]').value, "Owner A secret draft");

    await update({ authority: null });
    assert.equal(container.querySelector("form"), null);
    assert.ok(container.querySelector('[role="status"]'));
  });
});
