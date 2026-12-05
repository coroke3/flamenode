import test from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import { OpsRoutes } from "../.test-dist/apps/ops/src/routes/router.js";

const json = (status, data) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json" },
});
const linkRequests = {
  pending: [{
    id: "route-request", requested_x_id: "route_x", requested_by_auth_user_id: "auth-route",
    discord_name: "Route User", discord_image: null, requested_at: 1_700_000_000,
    request_type: "new_link", target_x_user_id: null, requested_x_name: null,
    requested_icon_url: null, requested_approval_status: null,
    target_icon_url: null, target_approval_status: null,
  }],
  recentRejected: [],
  recentAudit: [],
};
const mergeRequests = {
  view: "requests", selectedImpactId: "", requests: [], reverts: [], now: 1_700_000_000,
};

async function withDom(url, fn) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url });
  const keys = [
    "window", "document", "FormData", "Element", "HTMLElement",
    "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement",
    "Node", "Event", "MouseEvent", "navigator", "ResizeObserver",
    "requestAnimationFrame", "cancelAnimationFrame",
  ];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const wasAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
  for (const key of keys) {
    if (key in dom.window) Object.defineProperty(globalThis, key, {
      configurable: true, writable: true, value: dom.window[key],
    });
  }
  const raf = cb => setTimeout(cb, 0);
  const caf = id => clearTimeout(id);
  dom.window.requestAnimationFrame = raf;
  dom.window.cancelAnimationFrame = caf;
  globalThis.requestAnimationFrame = raf;
  globalThis.cancelAnimationFrame = caf;
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  dom.window.matchMedia = () => ({
    matches: false, media: "", onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    dispatchEvent() { return false; },
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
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

test("MIG-0732 U02a: read-only X ID screens are mounted under the admin gate", async () => {
  const adminApi = {
    getSummary: async () => ({
      status: "ok",
      summary: { loggedIn: true, role: "admin", canAccessAdmin: true, canAccessManage: true },
    }),
    checkManageNavigation: async () => "allow",
  };
  const previousFetch = globalThis.fetch;
  try {
    for (const [route, title, endpoint] of [
      ["/admin/x-link-requests", "X ID 申請", "/api/admin-read/x-link-requests"],
      ["/admin/x-id-merges", "X ID統合管理", "/api/admin-read/x-id-merges"],
    ]) {
      const calls = [];
      globalThis.fetch = async (path, init = {}) => {
        const url = String(path);
        calls.push({ url, method: init.method ?? "GET", cache: init.cache });
        if (url.includes("/api/admin-read/cost-guard-banner")) {
          return json(200, { mode: "normal", reason: null });
        }
        if (url.startsWith("/api/admin-read/x-link-requests")) return json(200, linkRequests);
        if (url.startsWith("/api/admin-read/x-id-merges")) return json(200, mergeRequests);
        return json(404, {});
      };
      await withDom("https://flamenode.test" + route, async ({ container, root }) => {
        await React.act(async () => root.render(
          React.createElement(MemoryRouter, { initialEntries: [route] },
            React.createElement(OpsRoutes, { api: adminApi })),
        ));
        await React.act(async () => new Promise(resolve => setTimeout(resolve, 25)));
        assert.equal([...container.querySelectorAll('section[aria-label="運営コンソール"]')].some(section => section.textContent?.trim() === "移行準備中"), false, route + " must not render UnmigratedView");
        assert.ok(container.textContent.includes(title), route + " must render the requested screen");
        assert.ok(container.textContent.includes("X ID連携申請"));
        assert.ok(container.textContent.includes("X ID統合申請"));
        assert.ok(calls.some(call => call.url.startsWith(endpoint)), route + " must fetch its real admin-read contract");
        assert.ok(calls.every(call => call.method === "GET"), "read-only screens must never issue writes");
        assert.equal(calls.some(call => call.method === "POST"), false);
        const forms = [...container.querySelectorAll("form")];
        if (route === "/admin/x-id-merges") {
          assert.equal(forms.length, 1, "CURRENT create affordance is visible but inactive");
          const [form] = forms;
          assert.deepEqual([...form.querySelectorAll("input")].map(input => input.name),
            ["from_x_user_id", "to_x_user_id"]);
          const buttons = [...form.querySelectorAll("button")];
          assert.equal(buttons.length, 1);
          assert.equal(buttons[0].textContent.trim(), "申請作成");
          assert.ok([...form.elements].every(control => control.disabled));
          await React.act(async () => {
            buttons[0].click();
            form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
          });
          assert.ok(calls.every(call => call.method === "GET"), "disabled controls and submit handler must not issue writes");
        } else {
          assert.equal(forms.length, 0, "link-review forms remain unavailable");
        }
      });
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("MIG-0732 U02a: non-admin users are denied before either X ID screen mounts", async () => {
  const nonAdminApi = {
    getSummary: async () => ({
      status: "ok",
      summary: { loggedIn: true, role: "moderator", canAccessAdmin: false, canAccessManage: true },
    }),
    checkManageNavigation: async () => "allow",
  };
  for (const route of ["/admin/x-link-requests", "/admin/x-id-merges"]) {
    await withDom("https://flamenode.test" + route, async ({ dom, container, root }) => {
      const assigned = [];
      const winProxy = new Proxy(dom.window, {
        get(target, prop) {
          if (prop === "location") return {
            assign: url => assigned.push(url),
            href: target.location.href,
            origin: target.location.origin,
          };
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      Object.defineProperty(globalThis, "window", {
        configurable: true, writable: true, value: winProxy,
      });
      await React.act(async () => root.render(
        React.createElement(MemoryRouter, { initialEntries: [route] },
          React.createElement(OpsRoutes, { api: nonAdminApi })),
      ));
      await React.act(async () => new Promise(resolve => setTimeout(resolve, 5)));
      assert.deepEqual(assigned, ["/dashboard"], route + " must redirect non-admin");
      assert.doesNotMatch(container.textContent, /X ID 申請|X ID統合管理/);
    });
  }
});
