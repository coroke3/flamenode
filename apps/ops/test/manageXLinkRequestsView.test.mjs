// MIG-0725 U03b/U03c: read-only production candidate; injected review UI tests, no live API.
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { JSDOM } from "jsdom";
import {
  ManageXLinkRequests, ManageXLinkRequestsBody, ManageXLinkRequestsView, xLinkRequestRedirect,
} from "../.test-dist/apps/ops/src/routes/manage/ManageXLinkRequests.js";

const h = (type, props, ...children) => React.createElement(type, props, ...children);
const render = (element) => renderToStaticMarkup(h(MemoryRouter, { initialEntries: ["/manage/x-link-requests"] }, element));
const row = {
  id: "req/1", requested_x_id: "alice", requested_by_auth_user_id: "account1",
  discord_name: "Discord Staff", discord_image: null, requested_at: 1_700_000_000,
  request_type: "new_link", target_x_user_id: null, requested_x_name: "Alice",
  requested_icon_url: "https://static.example/avatar.png", requested_approval_status: "pending",
  target_icon_url: null, target_approval_status: null,
};

test("U03b pending queue retains CURRENT fields and never shows unverified mutation buttons", () => {
  const html = render(h(ManageXLinkRequestsBody, { data: { rows: [row] } }));
  const doc = new JSDOM(html).window.document;
  assert.match(html, /X ID 申請/);
  assert.match(html, /1件/);
  assert.match(html, /Discord Staff/);
  assert.match(html, /account1/);
  assert.match(html, /req\/1/);
  assert.match(html, /X ID連携/);
  assert.ok(doc.querySelector('a[href="https://x.com/alice"]'));
  const profile = doc.querySelector('a[href="/user/alice"]');
  assert.ok(profile);
  assert.equal(profile.getAttribute("target"), "_blank");
  assert.ok(profile.relList.contains("noopener"));
  assert.ok(profile.relList.contains("noreferrer"));
  assert.ok(doc.querySelector('a[href="/manage"]'));
  assert.equal(doc.querySelectorAll("tbody tr").length, 1);
  assert.ok(doc.querySelector('img.x-link-request-avatar[src="https://static.example/avatar.png"]'));
  assert.ok(doc.querySelector(".x-link-request-avatar"));
  assert.equal(doc.querySelectorAll("button").length, 0);
  assert.doesNotMatch(html, /理由を添えて却下|処理しました/);
});

test("U03b empty, owner-denied and unavailable states do not leak private request rows", () => {
  const empty = render(h(ManageXLinkRequestsBody, { data: { rows: [] } }));
  assert.match(empty, /承認待ちの X ID 連携申請はありません/);
  for (const status of ["loading", "anonymous", "forbidden", "notFound", "unavailable", "unsupported"]) {
    const data = status === "forbidden" ? { status, reason: "manage_access_required" } : { status };
    const html = render(h(ManageXLinkRequestsView, { data }));
    assert.doesNotMatch(html, /account1|Discord Staff|req\/1/);
  }
  assert.match(render(h(ManageXLinkRequestsView, { data: { status: "notFound" } })), /ページが見つかりません/);
  assert.equal(xLinkRequestRedirect({ status: "anonymous" }), "/entry?next=%2Fmanage%2Fx-link-requests");
  assert.equal(xLinkRequestRedirect({ status: "forbidden", reason: "manage_access_required" }), "/dashboard");
  assert.equal(xLinkRequestRedirect({ status: "forbidden" }), "/entry?error=auth_temporarily_unavailable");
  assert.equal(xLinkRequestRedirect({ status: "notFound" }), null);
});

test("U03b unsafe icon URL, hostile text and invalid Unix range cannot inject HTML or crash", () => {
  const html = render(h(ManageXLinkRequestsBody, { data: { rows: [{
    ...row, id: "<script>alert(1)</script>", requested_x_id: "evil\" onerror=\"x",
    requested_x_name: "<img src=x onerror=alert(1)>", discord_name: "<script>bad()</script>",
    discord_image: "javascript:alert(1)", requested_icon_url: "data:image/svg+xml;base64,evil",
    target_x_user_id: "target", target_icon_url: "//evil.invalid/a",
    requested_at: Number.MAX_VALUE, request_type: "constructor",
  }] } }));
  const doc = new JSDOM(html).window.document;
  assert.equal(doc.querySelectorAll("script").length, 0);
  assert.equal(doc.querySelectorAll('img[src^="javascript:"]').length, 0);
  assert.equal(doc.querySelectorAll('img[src^="data:"]').length, 0);
  assert.equal(doc.querySelectorAll('img[src^="//"]').length, 0);
  assert.equal(doc.querySelectorAll("button").length, 0);
  assert.match(html, /&lt;script&gt;bad\(\)&lt;\/script&gt;/);
  assert.match(html, /constructor/);
  assert.ok(doc.querySelector("tbody")?.textContent.includes("—"));
  assert.ok(doc.querySelector('a[href^="https://x.com/"]'));
});

test("U03b shared avatar uses Google Drive cache and a text fallback for invalid icons", () => {
  const valid = render(h(ManageXLinkRequestsBody, { data: { rows: [{
    ...row, requested_icon_url: "https://drive.google.com/file/d/abcDEF012/view",
  }] } }));
  const validDoc = new JSDOM(valid).window.document;
  assert.ok(validDoc.querySelector('img.x-link-request-avatar[src="/api/google-drive-image/abcDEF012"]'));

  const invalid = render(h(ManageXLinkRequestsBody, { data: { rows: [{
    ...row, requested_icon_url: "javascript:alert(1)", requested_x_name: null,
  }] } }));
  const invalidDoc = new JSDOM(invalid).window.document;
  assert.equal(invalidDoc.querySelectorAll("img.x-link-request-avatar").length, 0);
  assert.match(invalidDoc.querySelector(".x-link-request-avatar-fallback")?.textContent ?? "", /A/);
});


test("U03b rejects backslash network-path URLs and malformed HTTPS for both X and Discord images", () => {
  for (const dangerous of [
    "/\\evil.invalid/avatar.png",
    "/\\\\evil.invalid/avatar.png",
    "https:\\evil.invalid/avatar.png",
    "https://",
    "https://user:secret@evil.invalid/a",
    "/safe\\path",
    "https://example.com/a\\b",
    "\nhttps://example.com/a",
  ]) {
    const html = render(h(ManageXLinkRequestsBody, { data: { rows: [{
      ...row, requested_icon_url: dangerous, discord_image: dangerous,
    }] } }));
    const doc = new JSDOM(html).window.document;
    assert.equal(doc.querySelectorAll("img.x-link-request-avatar").length, 0, dangerous);
    assert.equal(doc.querySelectorAll("td:nth-child(4) img").length, 0, dangerous);
    assert.ok(doc.querySelector(".x-link-request-avatar-fallback"), dangerous);
  }
  const safe = render(h(ManageXLinkRequestsBody, { data: { rows: [{
    ...row, requested_icon_url: "/api/manage-x-icons/signed?a=1",
    discord_image: "https://cdn.example/avatar.webp",
  }] } }));
  const doc = new JSDOM(safe).window.document;
  assert.ok(doc.querySelector('img.x-link-request-avatar[src="/api/manage-x-icons/signed?a=1"]'));
  assert.ok(doc.querySelector('td:nth-child(4) img[src="https://cdn.example/avatar.webp"]'));
});


const success = { status: "ok", data: { ok: true } };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const reviewAdapter = (overrides = {}) => ({
  authorizationEpoch: "test-authority-1",
  approve: async () => success,
  reject: async () => success,
  onRefresh: () => {},
  onAnonymous: () => {},
  onForbidden: () => {},
  ...overrides,
});

const queueReceipt = (authorizationEpoch, rows) => ({
  authorizationEpoch, result: { status: "ok", data: { rows } },
});

async function withReviewBody(actions, run, rows = [row, { ...row, id: "req/2" }]) {
  const dom = new JSDOM('<div id="root"></div>', {
    url: "https://flamenode.test/manage/x-link-requests", pretendToBeVisual: true,
  });
  const keys = ["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "Node", "Event", "IS_REACT_ACT_ENVIRONMENT", "ResizeObserver"];
  // JSDOM has no ResizeObserver; TableScroll only observes/disconnects.
  // Restore the previous descriptor below; do not change production scrolling.
  class TestResizeObserver { observe() {} disconnect() {} }
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, writable: true,
    value: key === "ResizeObserver" ? TestResizeObserver
      : key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? dom.window : dom.window[key],
  });
  const node = dom.window.document.getElementById("root");
  let root;
  try {
    const { createRoot } = await import("react-dom/client");
    root = createRoot(node);
    const draw = (adapter, nextRows = rows, receipt = adapter
      ? queueReceipt(adapter.authorizationEpoch, nextRows) : null) => React.act(async () => root.render(
      h(MemoryRouter, { initialEntries: ["/manage/x-link-requests"] },
        h(ManageXLinkRequestsBody, {
          data: { rows: nextRows }, reviewActions: adapter, authorizedQueue: receipt ?? undefined,
        })),
    ));
    await draw(actions);
    await run({ node, dom, draw, unmount: async () => {
      if (root) { await React.act(async () => root.unmount()); root = undefined; }
    } });
  } finally {
    try { if (root) await React.act(async () => root.unmount()); }
    finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
      dom.window.close();
    }
  }
}
const button = (node, label, rowIndex = 0) => [...node.querySelectorAll("tbody tr")[rowIndex].querySelectorAll("button")]
  .find(item => item.textContent === label);

test("U03c injected review controls allow only link requests; no default live write", () => {
  const data = { rows: [row, { ...row, id: "merge", request_type: "merge" },
    { ...row, id: "existing", request_type: "existing_link" }] };
  const adapter = reviewAdapter();
  const doc = new JSDOM(render(h(ManageXLinkRequestsBody, {
    data, reviewActions: adapter, authorizedQueue: queueReceipt(adapter.authorizationEpoch, data.rows),
  }))).window.document;
  assert.equal(doc.querySelectorAll("tbody tr")[0].querySelectorAll("button").length, 2);
  assert.equal(doc.querySelectorAll("tbody tr")[1].querySelectorAll("button").length, 0);
  assert.equal(doc.querySelectorAll("tbody tr")[2].querySelectorAll("button").length, 2);
  const defaultView = new JSDOM(render(h(ManageXLinkRequestsView, { data: { status: "ok", data } }))).window.document;
  assert.equal(defaultView.querySelectorAll("button").length, 0);
});

test("U03c T05: synchronous queue-wide single flight, one success refresh and no replay of acknowledged request", async () => {
  const receipt = deferred();
  const calls = [];
  let refreshes = 0;
  const actions = reviewAdapter({
    approve: (id) => { calls.push(["approve", id]); return receipt.promise; },
    reject: async (id, reason) => { calls.push(["reject", id, reason]); return success; },
    onRefresh: () => { refreshes++; },
  });
  await withReviewBody(actions, async ({ node }) => {
    await React.act(async () => {
      button(node, "承認").click();
      button(node, "承認").click();
      button(node, "承認", 1).click();
    });
    assert.deepEqual(calls, [["approve", "req/1"]]);
    assert.equal([...node.querySelectorAll("tbody button")].every(item => item.disabled), true);
    await React.act(async () => receipt.resolve(success));
    assert.equal(refreshes, 1);
    assert.match(node.querySelector('[role="status"]').textContent, /処理しました/);
    assert.equal(button(node, "承認").disabled, true);
    assert.equal(button(node, "却下").disabled, true);
    assert.equal(button(node, "承認", 1).disabled, false);
    await React.act(async () => button(node, "承認").click());
    assert.equal(calls.length, 1);
  });
});

test("U03c T06: capped reason, failure retains edit, cancel resets and success refreshes", async () => {
  const calls = [];
  let refreshes = 0;
  const actions = reviewAdapter({
    reject: async (id, reason) => {
      calls.push([id, reason]);
      return calls.length === 1 ? { status: "ok", data: { ok: false, message: "再確認してください。" } } : success;
    },
    onRefresh: () => { refreshes++; },
  });
  await withReviewBody(actions, async ({ node, dom }) => {
    await React.act(async () => button(node, "却下").click());
    const input = node.querySelector("textarea");
    assert.equal(input.maxLength, 500);
    await React.act(async () => {
      const set = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set;
      set.call(input, "あ".repeat(501));
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(input.value, "あ".repeat(500));
    await React.act(async () => button(node, "理由を添えて却下").click());
    assert.deepEqual(calls, [["req/1", "あ".repeat(500)]]);
    assert.equal(refreshes, 0);
    assert.equal(node.querySelector("textarea").value, "あ".repeat(500));
    assert.match(node.querySelector('[role="status"]').textContent, /再確認してください/);
    await React.act(async () => button(node, "キャンセル").click());
    assert.equal(node.querySelector("textarea"), null);
    await React.act(async () => button(node, "却下").click());
    assert.equal(node.querySelector("textarea").value, "");
    await React.act(async () => button(node, "理由を添えて却下").click());
    assert.deepEqual(calls, [["req/1", "あ".repeat(500)], ["req/1", ""]]);
    assert.equal(refreshes, 1);
    assert.equal(node.querySelector("textarea"), null);
  });
});

test("U03c 401 receipt hides private queue; unmounted receipt cannot refresh or navigate", async () => {
  let anonymous = 0;
  let refreshes = 0;
  const denied = reviewAdapter({
    approve: async () => ({ status: "anonymous" }),
    onAnonymous: () => { anonymous++; },
    onRefresh: () => { refreshes++; },
  });
  await withReviewBody(denied, async ({ node }) => {
    await React.act(async () => button(node, "承認").click());
    assert.equal(anonymous, 1);
    assert.equal(refreshes, 0);
    assert.doesNotMatch(node.textContent, /account1|Discord Staff|req\/1/);
    assert.equal(node.querySelectorAll("button").length, 0);
  });
  const receipt = deferred();
  const detached = reviewAdapter({
    approve: () => receipt.promise,
    onAnonymous: () => { anonymous++; },
    onRefresh: () => { refreshes++; },
  });
  await withReviewBody(detached, async ({ node, unmount }) => {
    await React.act(async () => button(node, "承認").click());
    await unmount();
    await React.act(async () => receipt.resolve(success));
    assert.equal(refreshes, 0);
    assert.equal(anonymous, 1);
  });
});

test("U03c unknown result fences only its request; acknowledged success survives refresh failure", async () => {
  for (const action of ["approve", "reject"]) {
    for (const failure of ["throw", "unavailable"]) {
      const calls = [];
      let refreshes = 0;
      const mutate = async id => {
        calls.push(id);
        if (id === "req/1") {
          if (failure === "throw") throw new Error("private provider detail");
          return { status: "unavailable" };
        }
        return success;
      };
      const actions = reviewAdapter({
        approve: mutate, reject: mutate,
        onRefresh: () => { refreshes++; throw new Error("private refresh detail"); },
      });
      await withReviewBody(actions, async ({ node, draw }) => {
        if (action === "reject") await React.act(async () => button(node, "却下").click());
        await React.act(async () => button(node, action === "approve" ? "承認" : "理由を添えて却下").click());
        assert.deepEqual(calls, ["req/1"]);
        assert.equal(refreshes, 0);
        assert.match(node.querySelector('[role="status"]').textContent, /処理結果を確認できません/);
        assert.doesNotMatch(node.textContent, /private provider detail/);
        assert.equal(node.querySelector("textarea"), null);
        const fenced = () => {
          assert.equal(button(node, "承認").disabled, true);
          assert.equal(button(node, "却下").disabled, true);
          assert.match(node.querySelector("tbody tr").textContent, /再操作停止中/);
          assert.equal(button(node, "承認", 1).disabled, false);
        };
        fenced();
        await React.act(async () => { button(node, "承認").click(); button(node, "却下").click(); });
        assert.deepEqual(calls, ["req/1"]);
        await draw(actions);
        fenced();
        const other = { ...actions, authorizationEpoch: "test-authority-next" };
        await draw(other);
        fenced();
        await draw(other, [{ ...row, id: "req/2" }]);
        await draw(other);
        fenced();
        await React.act(async () => button(node, "承認", 1).click());
        assert.deepEqual(calls, ["req/1", "req/2"]);
        assert.equal(refreshes, 1);
        assert.match(node.querySelector('[role="status"]').textContent, /処理しました.*一覧の再取得に失敗/);
        assert.doesNotMatch(node.textContent, /private refresh detail/);
        assert.equal(button(node, "承認").disabled, true);
        assert.equal(button(node, "承認", 1).disabled, true);
      });
    }
  }
});

test("U03c missing or invalid authority/queue receipt hides private rows and mutation controls", () => {
  for (const authorizationEpoch of ["", " ", undefined]) {
    const doc = new JSDOM(render(h(ManageXLinkRequestsBody, {
      data: { rows: [row] }, reviewActions: reviewAdapter({ authorizationEpoch }),
    }))).window.document;
    assert.equal(doc.querySelectorAll("button").length, 0);
    assert.doesNotMatch(doc.body.textContent, /Discord Staff|account1/);
  }
  const adapter = reviewAdapter();
  for (const authorizedQueue of [undefined, queueReceipt("other", [row]), {
    authorizationEpoch: adapter.authorizationEpoch, result: { status: "loading" },
  }]) {
    const doc = new JSDOM(render(h(ManageXLinkRequestsBody, {
      data: { rows: [row] }, reviewActions: adapter, authorizedQueue,
    }))).window.document;
    assert.equal(doc.querySelectorAll("button").length, 0);
    assert.doesNotMatch(doc.body.textContent, /Discord Staff|account1/);
  }
});

test("U03c committed A-B-A and A-absent-A discard old success, 401 and domain failure", async () => {
  for (const oldResult of [
    success, { status: "anonymous" }, { status: "ok", data: { ok: false, message: "obsolete receipt" } },
  ]) {
    for (const intermediate of [reviewAdapter({ authorizationEpoch: "test-authority-2" }), undefined]) {
      const first = deferred();
      const second = deferred();
      const calls = [];
      let refreshes = 0;
      let anonymous = 0;
      const adapter = reviewAdapter({
        approve: (id) => { calls.push(id); return id === "req/1" ? first.promise : second.promise; },
        onRefresh: () => { refreshes++; },
        onAnonymous: () => { anonymous++; },
      });
      await withReviewBody(adapter, async ({ node, draw }) => {
        await React.act(async () => button(node, "却下").click());
        assert.ok(node.querySelector("textarea"));
        await React.act(async () => button(node, "承認").click());
        assert.deepEqual(calls, ["req/1"]);
        await draw(intermediate);
        assert.equal(node.querySelector("textarea"), null);
        await draw(adapter);
        // The old epoch and even a tagged old snapshot cannot be reused.
        assert.doesNotMatch(node.textContent, /Discord Staff|account1/);
        assert.equal(node.querySelectorAll("button").length, 0);
        adapter.authorizationEpoch = "test-authority-returned";
        await draw(adapter);
        assert.equal(node.querySelector("textarea"), null);
        // Same global queue: do not assume another actor has a disjoint write scope.
        assert.equal(button(node, "承認", 1).disabled, true);
        await React.act(async () => button(node, "承認", 1).click());
        assert.deepEqual(calls, ["req/1"]);
        await React.act(async () => first.resolve(oldResult));
        assert.equal(refreshes, 0);
        assert.equal(anonymous, 0);
        assert.doesNotMatch(node.textContent, /obsolete receipt|処理しました/);
        assert.equal(button(node, "承認").disabled, true);
        assert.equal(button(node, "却下").disabled, true);
        assert.equal(button(node, "承認", 1).disabled, false);
        await React.act(async () => button(node, "承認", 1).click());
        assert.deepEqual(calls, ["req/1", "req/2"]);
        assert.equal(button(node, "承認", 1).disabled, true);
        await React.act(async () => second.resolve(success));
        assert.equal(refreshes, 1);
        assert.equal(anonymous, 0);
        assert.equal(button(node, "承認", 1).disabled, true);
      });
    }
  }
});

test("U03c a stable adapter with changed epoch invalidates receipt; ordinary queue refresh does not", async () => {
  const receipt = deferred();
  let refreshes = 0;
  const adapter = reviewAdapter({
    approve: () => receipt.promise, onRefresh: () => { refreshes++; },
  });
  await withReviewBody(adapter, async ({ node, draw }) => {
    await React.act(async () => button(node, "却下").click());
    await draw(adapter, [{ ...row }, { ...row, id: "req/2" }]);
    assert.ok(node.querySelector("textarea"));
    await draw(adapter, [{ ...row, id: "req/2" }]);
    assert.equal(node.querySelector("textarea"), null);
    await draw(adapter);
    assert.equal(node.querySelector("textarea"), null);
    await React.act(async () => button(node, "承認").click());
    adapter.authorizationEpoch = "test-authority-3";
    await draw(adapter, undefined, queueReceipt("test-authority-1", [row]));
    assert.doesNotMatch(node.textContent, /Discord Staff|account1/);
    assert.equal(node.querySelectorAll("button").length, 0);
    await draw(adapter);
    await React.act(async () => receipt.resolve(success));
    assert.equal(refreshes, 0);
    assert.equal(button(node, "承認").disabled, true);
    assert.equal(button(node, "承認", 1).disabled, false);
  });
});

test("U03c a committed 401 stays hidden until a new authority and its successful GET", async () => {
  let anonymous = 0;
  const adapter = reviewAdapter({
    approve: async () => ({ status: "anonymous" }), onAnonymous: () => { anonymous++; },
  });
  await withReviewBody(adapter, async ({ node, draw }) => {
    await React.act(async () => button(node, "承認").click());
    assert.equal(anonymous, 1);
    await draw(undefined);
    await draw(reviewAdapter());
    assert.doesNotMatch(node.textContent, /Discord Staff|account1/);
    const next = reviewAdapter({ authorizationEpoch: "test-authority-4" });
    const assertHidden = () => {
      assert.doesNotMatch(node.textContent, /Discord Staff|account1|req\/1/);
      assert.equal(node.querySelectorAll("button").length, 0);
    };
    await draw(next, undefined, null);
    assertHidden();
    await draw(next, undefined, queueReceipt("test-authority-1", [row]));
    assertHidden();
    for (const status of ["loading", "anonymous", "forbidden", "notFound", "unavailable", "unsupported"]) {
      await draw(next, undefined, { authorizationEpoch: next.authorizationEpoch, result: { status } });
      assertHidden();
    }
    const fresh = { ...row, id: "fresh/4", discord_name: "New authorized row", requested_by_auth_user_id: "account4" };
    await draw(next, undefined, queueReceipt(next.authorizationEpoch, [fresh]));
    assert.match(node.textContent, /New authorized row|account4/);
    assert.doesNotMatch(node.textContent, /Discord Staff|account1|req\/1/);
    assert.equal(button(node, "承認").disabled, false);
  });
});

test("U03c a delayed refresh lease cannot publish into a replacement authority", async () => {
  const refresh = deferred();
  const started = [];
  const accepted = [];
  const adapter = reviewAdapter({
    onRefresh: async (epoch, isCurrent) => {
      started.push(epoch);
      await refresh.promise;
      if (isCurrent()) accepted.push(epoch);
    },
  });
  await withReviewBody(adapter, async ({ node, draw }) => {
    await React.act(async () => button(node, "承認").click());
    assert.deepEqual(started, ["test-authority-1"]);
    assert.deepEqual(accepted, []);
    adapter.authorizationEpoch = "test-authority-2";
    await draw(adapter, undefined, queueReceipt("test-authority-1", [row]));
    assert.doesNotMatch(node.textContent, /Discord Staff|account1/);
    const fresh = { ...row, id: "fresh/2", discord_name: "Fresh queue" };
    await draw(adapter, undefined, queueReceipt(adapter.authorizationEpoch, [fresh]));
    assert.match(node.textContent, /Fresh queue/);
    assert.equal(button(node, "承認").disabled, true);
    await React.act(async () => refresh.resolve());
    assert.deepEqual(accepted, []);
    assert.doesNotMatch(node.textContent, /処理しました|Discord Staff/);
    assert.equal(button(node, "承認").disabled, false);
    await React.act(async () => button(node, "承認").click());
    assert.deepEqual(started, ["test-authority-1", "test-authority-2"]);
    assert.deepEqual(accepted, ["test-authority-2"]);
  });
});

test("U03c write 403 hides private queue until a fresh authority GET, not ordinary refresh", async () => {
  for (const action of ["approve", "reject"]) {
    const receipt = deferred();
    const calls = [];
    let forbidden = 0;
    let anonymous = 0;
    let refreshes = 0;
    const adapter = reviewAdapter({
      [action]: (id) => { calls.push(id); return receipt.promise; },
      onForbidden: () => { forbidden++; },
      onAnonymous: () => { anonymous++; },
      onRefresh: () => { refreshes++; },
    });
    await withReviewBody(adapter, async ({ node, draw }) => {
      if (action === "reject") await React.act(async () => button(node, "却下").click());
      await React.act(async () => {
        button(node, action === "approve" ? "承認" : "理由を添えて却下").click();
        button(node, "承認", 1).click();
      });
      assert.deepEqual(calls, ["req/1"]);
      await React.act(async () => receipt.resolve({ status: "forbidden" }));
      const hidden = () => {
        assert.doesNotMatch(node.textContent, /Discord Staff|account1|req\/1/);
        assert.equal(node.querySelectorAll("button").length, 0);
        assert.equal(node.querySelector("textarea"), null);
      };
      hidden();
      assert.match(node.querySelector('[role="alert"]').textContent, /権限を再確認/);
      assert.equal(forbidden, 1);
      assert.equal(anonymous, 0);
      assert.equal(refreshes, 0);
      await draw(adapter);
      hidden();
      adapter.authorizationEpoch = "test-authority-2";
      await draw(adapter, undefined, queueReceipt("test-authority-1", [row]));
      hidden();
      const fresh = { ...row, id: "fresh/2", discord_name: "New authorized row", requested_by_auth_user_id: "account2" };
      await draw(adapter, undefined, queueReceipt(adapter.authorizationEpoch, [fresh]));
      assert.match(node.textContent, /New authorized row/);
      assert.doesNotMatch(node.textContent, /Discord Staff|account1|req\/1/);
      assert.equal(button(node, "承認").disabled, false);
      assert.deepEqual(calls, ["req/1"]);
    });
  }
});

test("U03b CURRENT profile and X preview links preserve the queue in a new tab", () => {
  const preview = { ...row, requested_x_id: "alice", target_x_user_id: "target/user", target_icon_url: null };
  const doc = new JSDOM(render(h(ManageXLinkRequestsBody, { data: { rows: [preview] } }))).window.document;
  for (const href of ["/user/alice", "/user/target%2Fuser", "https://x.com/alice", "https://x.com/target%2Fuser"]) {
    const link = doc.querySelector(`a[href="${href}"]`);
    assert.ok(link, href);
    assert.equal(link.getAttribute("target"), "_blank", href);
    assert.ok(link.relList.contains("noopener"), href);
    assert.ok(link.relList.contains("noreferrer"), href);
  }
  assert.equal(doc.querySelectorAll("tbody button").length, 0);
});


test("U03b malformed requested or target X IDs suppress only their preview links", () => {
  const invalid = ["", "@", ".", "..", "@.", "@..", "\ud800", "\udfff", "x\ud800", "@\udfff", "\udfff\ud800"];
  for (const id of invalid) {
    for (const field of ["requested_x_id", "target_x_user_id"]) {
      // Empty target IDs intentionally have no preview at all in CURRENT.
      if (field === "target_x_user_id" && id === "") continue;
      const data = { rows: [{ ...row, requested_x_id: "alice", target_x_user_id: "target", [field]: id }] };
      const doc = new JSDOM(render(h(ManageXLinkRequestsBody, { data }))).window.document;
      const cells = doc.querySelectorAll("tbody td");
      const invalidCell = cells[field === "requested_x_id" ? 1 : 2];
      const validCell = cells[field === "requested_x_id" ? 2 : 1];
      assert.match(invalidCell.textContent, /プロフィールリンクを表示できません/);
      assert.equal(invalidCell.querySelectorAll("a").length, 0);
      assert.equal(validCell.querySelectorAll('a[target="_blank"]').length, 2);
      assert.match(doc.querySelector("tbody").textContent, /Discord Staff/);
      assert.equal(doc.querySelectorAll("tbody tr").length, 1);
      assert.equal(doc.querySelectorAll("tbody button").length, 0);
    }
  }
  for (const id of ["@alice", "target/user", "a%2Fb", "%2e", "%2E%2E", "...", "a?b#c", "日本語", "😀"]) {
    const data = { rows: [{ ...row, requested_x_id: id, target_x_user_id: id }] };
    const doc = new JSDOM(render(h(ManageXLinkRequestsBody, { data }))).window.document;
    const encoded = encodeURIComponent(id.replace(/^@/, ""));
    const cells = doc.querySelectorAll("tbody td");
    for (const cell of [cells[1], cells[2]]) {
      const links = [...cell.querySelectorAll("a")];
      assert.deepEqual(links.map(link => link.getAttribute("href")), ["https://x.com/" + encoded, "/user/" + encoded]);
      for (const link of links) {
        assert.equal(link.target, "_blank");
        assert.ok(link.relList.contains("noopener"));
        assert.ok(link.relList.contains("noreferrer"));
      }
      assert.doesNotMatch(cell.textContent, /プロフィールリンクを表示できません/);
    }
  }
});


test("U03c only exact transport-identical request IDs can show review controls", async () => {
  const invalid = ["", " ", " req/1", "req/1 ", "\treq/1", "req/1\u3000", ".", "..", "\ud800", "req\udfff"];
  const valid = ["req/1", "req%2F1", "REQ/1", "...", "%2e", "日本語", "😀", "constructor", "__proto__"];
  const rows = [...invalid, ...valid].map((id) => ({ ...row, id }));
  const calls = [];
  const adapter = reviewAdapter({
    approve: async id => { calls.push(["approve", id]); return success; },
    reject: async (id, reason) => { calls.push(["reject", id, reason]); return success; },
  });
  // Injected host fixture deliberately includes impossible/ambiguous identities:
  // the ordinary GET reader rejects empty/duplicate IDs independently.
  await withReviewBody(adapter, async ({ node, dom }) => {
    const rendered = [...node.querySelectorAll("tbody tr")];
    assert.equal(rendered.length, rows.length);
    for (let i = 0; i < invalid.length; i++) {
      assert.equal(rendered[i].querySelectorAll("button").length, 0);
      assert.match(rendered[i].textContent, /申請IDを確認できないため操作できません/);
      assert.match(rendered[i].textContent, /Discord Staff/);
    }
    assert.deepEqual(calls, []);
    for (let i = 0; i < valid.length; i++) {
      const index = invalid.length + i;
      assert.equal(rendered[index].querySelectorAll("button").length, 2);
      await React.act(async () => button(node, "承認", index).click());
    }
    assert.deepEqual(calls, valid.map(id => ["approve", id]));
  }, rows);
});

test("U04 ManageXLinkRequests wires canonical SA-090/091 approve/reject, double-click guard, 500-char cap, 403 latch and 401 redirect", async () => {
  const jsonRes = (status, body) => new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
  const second = { ...row, id: "req/2", requested_x_id: "bob", requested_x_name: "Bob" };
  const dom = new JSDOM('<div id="root"></div>', {
    url: "https://flamenode.test/manage/x-link-requests", pretendToBeVisual: true,
  });
  const assigned = [];
  const winProxy = new Proxy(dom.window, {
    get(target, prop) {
      if (prop === "location") {
        return { assign: (url) => assigned.push(url), href: target.location.href, origin: target.location.origin };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  class TestResizeObserver { observe() {} disconnect() {} }
  const keys = ["window", "document", "navigator", "HTMLElement", "HTMLTextAreaElement", "Node", "Event", "IS_REACT_ACT_ENVIRONMENT", "ResizeObserver"];
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true, writable: true,
      value: key === "ResizeObserver" ? TestResizeObserver
        : key === "IS_REACT_ACT_ENVIRONMENT" ? true
        : key === "window" ? winProxy : dom.window[key],
    });
  }
  const node = dom.window.document.getElementById("root");
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(node);
  let mode = "normal";
  let pendingApprove;
  let rowsState = [row, second];
  const calls = [];
  const fetchFn = async (path, init) => {
    calls.push({ path, method: init?.method, body: init?.body });
    if (path === "/api/manage/x-link-requests" && init?.method === "GET") {
      return jsonRes(200, { rows: rowsState });
    }
    if (path === "/api/xid/link-requests/req%2F1/approve" && init?.method === "POST") {
      if (mode === "forbidden") return jsonRes(403, { ok: false, message: "denied" });
      if (mode === "anonymous") return jsonRes(401, { ok: false, message: "auth" });
      return pendingApprove.promise;
    }
    if (path === "/api/xid/link-requests/req%2F2/reject" && init?.method === "POST") {
      rowsState = [];
      return jsonRes(200, { ok: true, message: "却下しました。" });
    }
    return jsonRes(404, {});
  };
  const renderMounted = () => React.act(async () => root.render(
    h(MemoryRouter, { initialEntries: ["/manage/x-link-requests"] },
      h(ManageXLinkRequests, { fetchFn })),
  ));
  const rowBtn = (label, rowIndex = 0) => [...node.querySelectorAll("tbody tr")[rowIndex].querySelectorAll("button")]
    .find(item => item.textContent === label);
  try {
    pendingApprove = deferred();
    await renderMounted();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, "/api/manage/x-link-requests");
    assert.match(node.textContent, /X ID連携申請を承認・却下します/);

    // T05: rapid double-click fires only 1 approve POST
    await React.act(async () => {
      rowBtn("承認", 0).click();
      rowBtn("承認", 0).click();
    });
    const approves = calls.filter(c => c.path === "/api/xid/link-requests/req%2F1/approve");
    assert.equal(approves.length, 1);
    assert.deepEqual(JSON.parse(approves[0].body), {});
    rowsState = [second];
    await React.act(async () => pendingApprove.resolve(jsonRes(200, { ok: true, message: "連携を承認しました。" })));
    assert.match(node.querySelector('[role="status"]').textContent, /連携を承認しました/);
    assert.equal(node.querySelectorAll("tbody tr").length, 1);

    // T06: reject reason capped at 500 chars + cancel resets + submit sends trimmed 500-char body
    await React.act(async () => rowBtn("却下", 0).click());
    const setVal = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set;
    const area1 = node.querySelector("textarea");
    await React.act(async () => {
      setVal.call(area1, "あ".repeat(501));
      area1.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(area1.value, "あ".repeat(500));
    await React.act(async () => rowBtn("キャンセル", 0).click());
    assert.equal(node.querySelector("textarea"), null);

    await React.act(async () => rowBtn("却下", 0).click());
    const area2 = node.querySelector("textarea");
    assert.equal(area2.value, "");
    await React.act(async () => {
      setVal.call(area2, "a".repeat(499) + "😀");
      area2.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    assert.equal(area2.value, "a".repeat(499));
    await React.act(async () => rowBtn("理由を添えて却下", 0).click());
    const rejects = calls.filter(c => c.path === "/api/xid/link-requests/req%2F2/reject");
    assert.equal(rejects.length, 1);
    assert.deepEqual(JSON.parse(rejects[0].body), { reason: "a".repeat(499) });
    assert.match(node.textContent, /却下しました/);
    assert.match(node.textContent, /承認待ちの X ID 連携申請はありません/);

    // 403 on approve hides queue and shows forbidden alert without redirect
    await React.act(async () => root.unmount());
    rowsState = [row];
    mode = "forbidden";
    const freshRoot1 = createRoot(node);
    await React.act(async () => freshRoot1.render(
      h(MemoryRouter, { initialEntries: ["/manage/x-link-requests"] },
        h(ManageXLinkRequests, { fetchFn })),
    ));
    await React.act(async () => rowBtn("承認", 0).click());
    assert.match(node.querySelector('[role="alert"]').textContent, /権限を再確認/);
    assert.doesNotMatch(node.textContent, /Discord Staff|account1/);
    assert.deepEqual(assigned, []);
    await React.act(async () => freshRoot1.unmount());

    // 401 on approve redirects to /entry?next=%2Fmanage%2Fx-link-requests
    mode = "anonymous";
    const freshRoot2 = createRoot(node);
    await React.act(async () => freshRoot2.render(
      h(MemoryRouter, { initialEntries: ["/manage/x-link-requests"] },
        h(ManageXLinkRequests, { fetchFn })),
    ));
    await React.act(async () => rowBtn("承認", 0).click());
    assert.deepEqual(assigned, ["/entry?next=%2Fmanage%2Fx-link-requests"]);
    await React.act(async () => freshRoot2.unmount());
  } finally {
    try { await React.act(async () => root.unmount()); } catch { /* already unmounted */ }
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
    dom.window.close();
  }
});
