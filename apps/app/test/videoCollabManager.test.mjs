import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { dom, flush } from "./helpers.mjs";

const { VideoCollabPermsManager, createPermissionWriteFence } = await import("../.test-dist/apps/app/src/components/VideoCollabPermsManager.js");

const editor = (overrides = {}) => ({
  x_user_id: "already", user_id: null, display_name: "共同作者", can_edit: 1,
  is_public_member: 1, has_discord_link: false, ...overrides,
});

async function mount(overrides = {}) {
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  let refreshed = 0;
  let props = {
    videoId: "vid 1", videoTitle: "投稿@everyone",
    subjects: [editor()], publicMembers: [{
      x_user_id: "second", display_name: "公開メンバー", role: "制作",
      can_edit: 0,
    }],
    editPrivilegeMode: "event",
    authorityKey: "owner-A:1",
    notificationUrlEnv: { NEXT_PUBLIC_SITE_URL: "https://canonical.example", NODE_ENV: "production" },
    onRefresh: () => { refreshed++; },
    ...overrides,
  };
  const rerender = async (patch = {}) => {
    props = { ...props, ...patch };
    await act(async () => root.render(React.createElement(VideoCollabPermsManager, props)));
    await flush();
  };
  await rerender();
  return { container, rerender, get refreshed() { return refreshed; },
    unmount: async () => act(async () => root.unmount()) };
}
const button = (c, label) => {
  const found = [...c.querySelectorAll("button")].find(x => x.textContent.includes(label));
  assert.ok(found, "expected button: " + label);
  return found;
};
async function press(b) {
  await act(async () => { b.click(); });
  await flush();
}

test("MIG-0715 U03 isolated manager preserves public/hidden editor presentation and link warning", async () => {
  const m = await mount({ subjects: [
    editor({ has_discord_link: false }),
    editor({ x_user_id: "secret", display_name: "非公開作者",
      is_public_member: 0, has_discord_link: true }),
  ] });
  assert.match(m.container.textContent, /X ID連携待ちの編集者が 1 人います/);
  assert.match(m.container.textContent, /非公開編集者/);
  assert.match(m.container.textContent, /非公開作者/);
  assert.match(m.container.textContent, /公開メンバー/);
  assert.match(m.container.textContent, /video.permissions/);
  assert.equal(m.container.querySelectorAll(".vcollab-row").length, 2);
  assert.equal(m.refreshed, 0);
  await m.unmount();
});

test("MIG-0715 U03 grant confirmation preserves notification choice and exact server body", async () => {
  const priorFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ ok: true, videoId: "vid 1", message: "作品編集への参加を付与しました。" }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  try {
    const m = await mount();
    await press(button(m.container, "公開メンバー @second"));
    assert.match(m.container.textContent, /作品編集に参加させますか/);
    assert.match(m.container.textContent, /作品の編集権限が付与されました/);
    // A mention is neutralized in the CURRENT Discord notification preview.
    assert.ok(m.container.textContent.includes("投稿@\u200beveryone"));
    assert.match(m.container.querySelector(".vcollab-previewBox").textContent, /https:\/\/canonical\.example\/dashboard\/edit\/vid%201$/);
    assert.doesNotMatch(m.container.querySelector(".vcollab-previewBox").textContent, /flamenode\.test/);
    assert.equal(sent.length, 0, "opening the confirmation never writes");
    await press(button(m.container, "付与のみ"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "/api/videos/vid%201/collaborators/second");
    assert.equal(sent[0].init.method, "PUT");
    assert.deepEqual(JSON.parse(sent[0].init.body), {
      display_name: "公開メンバー", can_edit: true, notify: false,
      edit_privilege_mode: "event",
    });
    assert.equal(m.refreshed, 1);
    assert.match(m.container.textContent, /作品編集への参加を付与しました/);
    await m.unmount();
  } finally { globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03 revoke preserves public membership and passes no notification", async () => {
  const priorFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ ok: true, videoId: "vid 1", message: "反映しました。" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const m = await mount();
    await press(button(m.container, "変更"));
    assert.match(m.container.textContent, /公開メンバーとしての表示・役割・コメントは残ります/);
    assert.equal(sent.length, 0);
    await press(button(m.container, "解除する"));
    assert.equal(m.refreshed, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "/api/videos/vid%201/collaborators/batch");
    assert.equal(sent[0].init.method, "POST");
    assert.deepEqual(JSON.parse(sent[0].init.body), {
      edit_privilege_mode: "event", notify: false,
      intents: [{ x_user_id: "already", display_name: "共同作者", intent: "off" }],
    });
    await m.unmount();
  } finally { globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03 validation and conflict denials show Hono message, keep controls enabled, and never refresh", async () => {
  const priorFetch = globalThis.fetch;
  try {
    for (const [status, message] of [
      [400, "入力内容を確認してください。"],
      [409, "他の変更と競合しました。"],
    ]) {
      globalThis.fetch = async () => new Response(JSON.stringify({
        ok: false, message,
      }), { status, headers: { "content-type": "application/json" } });
      const m = await mount();
      try {
        await press(button(m.container, "変更"));
        await press(button(m.container, "解除する"));
        assert.ok(m.container.textContent.includes(message));
        assert.equal(m.refreshed, 0);
        assert.equal(button(m.container, "変更").disabled, false, "typed validation/conflict denial keeps controls enabled");
      } finally { await m.unmount(); }
    }
  } finally { globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03: write-side 403 and 404 immediately retire standalone private inventory and controls", async () => {
  const priorFetch = globalThis.fetch;
  try {
    for (const [status, reason, message] of [
      [403, "forbidden", "権限がありません。"],
      [404, "not_found", "対象の作品が見つかりません。"],
    ]) {
      for (const host of ["absent", "normal", "throws"]) {
        let writes = 0, sessionLost = 0;
        const deniedCalls = [];
        globalThis.fetch = async () => {
          writes++;
          return new Response(JSON.stringify({ ok: false, message }), {
            status, headers: { "content-type": "application/json" },
          });
        };
        const m = await mount({
          onSessionLost: () => { sessionLost++; },
          onAccessDenied: host === "absent" ? undefined : (r, msg) => {
            deniedCalls.push({ reason: r, message: msg });
            if (host === "throws") throw Error("host");
          },
        });
        try {
          await press(button(m.container, "変更"));
          await press(button(m.container, "解除する"));
          assert.equal(writes, 1);
          assert.equal(m.refreshed, 0);
          assert.equal(sessionLost, 0, "403/404 must not trigger onSessionLost");
          assert.deepEqual(deniedCalls, host === "absent" ? [] : [{ reason, message }]);
          assert.equal(m.container.querySelector("button,input,form,#video-collab-perms"), null);
          assert.ok(m.container.textContent.includes(message));
          assert.doesNotMatch(m.container.textContent, /共同作者|公開メンバー/);
          await m.rerender({ videoTitle: "same-owner-refresh", subjects: [editor({ display_name: "replacement" })] });
          assert.equal(m.container.querySelector("button,input,#video-collab-perms"), null);
          assert.equal(writes, 1);
        } finally { await m.unmount(); }
      }
    }
  } finally { globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03 uncertain network result is not retried or reported as a successful grant", async () => {
  const priorFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests++; throw Error("connection reset"); };
  try {
    const m = await mount();
    await press(button(m.container, "公開メンバー @second"));
    await press(button(m.container, "付与のみ"));
    assert.equal(requests, 1, "permission mutations must never be retried automatically");
    assert.equal(m.refreshed, 0);
    assert.match(m.container.textContent, /処理結果を確認できませんでした/);
    await m.unmount();
  } finally { globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03: write fence is sticky after an uncertain receipt", () => {
  const fence = createPermissionWriteFence();
  assert.equal(fence.begin(), true);
  assert.equal(fence.begin(), false);
  fence.finish();
  assert.equal(fence.begin(), true, "known outcome permits another operation");
  fence.requireReload();
  fence.finish();
  assert.equal(fence.needsReload(), true);
  for (let i = 0; i < 3; i++) {
    assert.equal(fence.begin(), false);
    fence.finish();
  }
  assert.equal(createPermissionWriteFence().begin(), true, "fresh lifecycle");
});

test("MIG-0715 U03: unknown grant/revoke stops all further writes in the mounted manager", async () => {
  const priorFetch = globalThis.fetch;
  const receipts = [
    ["network", () => { throw Error("connection reset"); }],
    ["unavailable", () => new Response("unavailable", { status: 503 })],
    ["malformed", () => new Response(JSON.stringify({ ok: "true" }), { status: 200, headers: { "content-type": "application/json" } })],
    ["false-success", () => new Response(JSON.stringify({ ok: true, videoId: "vid 1" }), { status: 503 })],
    ["missing-resource", () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })],
    ["wrong-resource", () => new Response(JSON.stringify({ ok: true, videoId: "other" }), { status: 200, headers: { "content-type": "application/json" } })],
    ["wrong-media-type", () => new Response(JSON.stringify({ ok: true, videoId: "vid 1" }), { status: 200, headers: { "content-type": "text/plain" } })],
    ["partial-200-receipt", () => new Response(JSON.stringify({ ok: true, videoId: "vid 1" }), { status: 200, headers: { "content-type": "application/json", "Content-Range": "bytes 0-9/100" } })],
    ["nonfinal-success", () => new Response(JSON.stringify({ ok: true, videoId: "vid 1" }), { status: 202 })],
    ["contradictory-200-denial", () => new Response(JSON.stringify({ ok: false, message: "not confirmed" }), {
      status: 200, headers: { "content-type": "application/json" },
    })],
    ["contradictory-200-denial-with-resource", () => new Response(JSON.stringify({ ok: false, videoId: "vid 1" }), {
      status: 200, headers: { "content-type": "application/json" },
    })],
    ["wrong-direction-summary", () => new Response(JSON.stringify({
      ok: true, videoId: "vid 1", granted: ["One @a"], revoked: ["Two @b"], unchanged: 0,
    }), { status: 200, headers: { "content-type": "application/json" } })],
    ["incomplete-full-summary", () => new Response(JSON.stringify({
      ok: true, videoId: "vid 1", granted: [], revoked: [], unchanged: 0,
    }), { status: 200, headers: { "content-type": "application/json" } })],
    ["oversized-summary", () => new Response(JSON.stringify({
      ok: true, videoId: "vid 1", unchanged: 2,
    }), { status: 200, headers: { "content-type": "application/json" } })],
    ["ambiguous-denial", () => new Response(JSON.stringify({ ok: false, message: "not confirmed" }), {
      status: 503, headers: { "content-type": "application/json" },
    })],
  ];
  try {
    for (const operation of ["grant", "revoke"]) {
      for (const [label, receipt] of receipts) {
        let requests = 0;
        globalThis.fetch = async () => { requests++; return receipt(); };
        const m = await mount();
        try {
          await press(button(m.container, operation === "grant" ? "公開メンバー @second" : "変更"));
          await press(button(m.container, operation === "grant" ? "付与のみ" : "解除する"));
          assert.equal(requests, 1, label);
          assert.equal(m.refreshed, 0, label + ": unknown is not a successful save");
          assert.match(m.container.textContent, /処理結果を確認できませんでした/);
          assert.match(m.container.textContent, /再読み込みまでは変更操作を停止/);
          assert.equal(m.container.querySelector("[role='alertdialog']"), null);
          for (const name of ["公開メンバー @second", "変更", "非公開編集者を追加"]) {
            assert.equal(button(m.container, name).disabled, true, name);
            await press(button(m.container, name));
          }
          await m.rerender({ videoTitle: "same-owner ordinary rerender" });
          assert.equal(button(m.container, "変更").disabled, true);
          assert.equal(button(m.container, "公開メンバー @second").disabled, true);
          assert.equal(requests, 1, label + ": no additional mutation");
          assert.equal(m.refreshed, 0);
        } finally { await m.unmount(); }
      }
    }
  } finally { globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03: confirmed save with failed refresh stops further writes without denying success", async () => {
  const priorFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(JSON.stringify({ ok: true, videoId: "vid 1", message: "反映しました。" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const m = await mount({ onRefresh: () => { throw Error("refresh failed"); } });
  try {
    await press(button(m.container, "変更"));
    await press(button(m.container, "解除する"));
    assert.match(m.container.textContent, /反映しました。/);
    assert.match(m.container.textContent, /一覧を更新できなかったため/);
    assert.equal(button(m.container, "変更").disabled, true);
    assert.equal(button(m.container, "公開メンバー @second").disabled, true);
    await press(button(m.container, "変更"));
    assert.equal(requests, 1);
  } finally { await m.unmount(); globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03: video, privilege and host authority changes retire grant/revoke dialogs before any write", async () => {
  const priorFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ ok: true, videoId: "vid 1" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    for (const patch of [
      { videoId: "vid 2", videoTitle: "別作品" },
      { editPrivilegeMode: "admin" },
      { authorityKey: "owner-B:2" },
    ]) {
      const m = await mount();
      try {
        await press(button(m.container, "公開メンバー @second"));
        const retiredGrant = button(m.container, "付与のみ");
        await m.rerender(patch);
        assert.equal(m.container.querySelector('[role="alertdialog"]'), null);
        await press(retiredGrant);
        assert.equal(sent.length, 0, "retired grant cannot issue HTTP");
        await press(button(m.container, "変更"));
        const retiredRevoke = button(m.container, "解除する");
        await m.rerender({ authorityKey: "owner-C:3" });
        assert.equal(m.container.querySelector('[role="alertdialog"]'), null);
        await press(retiredRevoke);
        assert.equal(sent.length, 0, "retired revoke cannot issue HTTP");
        await press(button(m.container, "非公開編集者を追加"));
        assert.ok(m.container.querySelector('input[placeholder="表示名"]'));
        await m.rerender({ authorityKey: "owner-D:4" });
        assert.equal(m.container.querySelector('input[placeholder="表示名"]'), null);
        assert.equal(m.refreshed, 0);
      } finally { await m.unmount(); }
    }
  } finally { globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03: same owner rerender preserves dialog; current grant uses latest committed refresh", async () => {
  const priorFetch = globalThis.fetch;
  const sent = [];
  let resolve;
  let currentRefreshes = 0;
  globalThis.fetch = (url, init) => {
    sent.push({ url, init });
    return new Promise(r => { resolve = r; });
  };
  const m = await mount();
  try {
    await press(button(m.container, "公開メンバー @second"));
    await m.rerender({ videoTitle: "更新後の題名" });
    assert.ok(m.container.querySelector('[role="alertdialog"]'));
    await press(button(m.container, "付与のみ"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "/api/videos/vid%201/collaborators/second");
    assert.equal(JSON.parse(sent[0].init.body).edit_privilege_mode, "event");
    await m.rerender({ onRefresh: () => { currentRefreshes++; } });
    await act(async () => { resolve(new Response(JSON.stringify({ ok: true, videoId: "vid 1", message: "現在の成功" }), { status: 200, headers: { "content-type": "application/json" } })); });
    await flush();
    assert.equal(m.refreshed, 0);
    assert.equal(currentRefreshes, 1);
    assert.match(m.container.textContent, /現在の成功/);
  } finally { await m.unmount(); globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03: A-to-B-to-A retired mutation outcomes never refresh or display on the returning owner", async () => {
  const priorFetch = globalThis.fetch;
  for (const outcome of ["success", "denial", "unknown"]) {
    const requests = [];
    globalThis.fetch = (url, init) => new Promise((resolve, reject) => requests.push({ url, init, resolve, reject }));
    const m = await mount();
    try {
      await press(button(m.container, "公開メンバー @second"));
      await press(button(m.container, "付与のみ"));
      assert.equal(requests.length, 1);
      await m.rerender({ authorityKey: "owner-B:2" });
      await m.rerender({ authorityKey: "owner-A:1" });
      await act(async () => {
        if (outcome === "unknown") requests[0].reject(Error("connection reset"));
        else requests[0].resolve(new Response(JSON.stringify({
          ok: outcome === "success", ...(outcome === "success" ? { videoId: "vid 1" } : {}), message: "retired-result",
        }), { status: outcome === "success" ? 200 : 403, headers: { "content-type": "application/json" } }));
      });
      await flush();
      assert.equal(m.refreshed, 0);
      assert.doesNotMatch(m.container.textContent, /retired-result|処理結果を確認できませんでした/);
      assert.equal(requests.length, 1, "never retry a retired mutation");
      await press(button(m.container, "変更"));
      await press(button(m.container, "解除する"));
      assert.equal(requests.length, 2);
      assert.equal(requests[1].url, "/api/videos/vid%201/collaborators/batch");
      await act(async () => { requests[1].resolve(new Response(JSON.stringify({ ok: true, videoId: "vid 1", message: "current-result" }), { status: 200, headers: { "content-type": "application/json" } })); });
      await flush();
      assert.equal(m.refreshed, 1);
      assert.match(m.container.textContent, /current-result/);
    } finally { await m.unmount(); globalThis.fetch = priorFetch; }
  }
});

test("MIG-0715 U03: missing or blank host authority key cannot expose mutation controls", async () => {
  for (const authorityKey of [undefined, "", "  "]) {
    const m = await mount({ authorityKey });
    try {
      assert.equal(m.container.querySelectorAll("button,input").length, 0);
      assert.match(m.container.textContent, /権限情報を確認できません/);
      assert.equal(m.refreshed, 0);
    } finally { await m.unmount(); }
  }
});

test("MIG-0715 U03 preview uses normalized configured origin and preserves notify choice", async () => {
  const priorFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ ok: true, videoId: "vid 1" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const m = await mount();
  try {
    await press(button(m.container, "公開メンバー @second"));
    const preview = () => m.container.querySelector(".vcollab-previewBox")?.textContent;
    assert.ok(preview()?.endsWith("https://canonical.example/dashboard/edit/vid%201"));
    await m.rerender({ notificationUrlEnv: { NEXT_PUBLIC_SITE_URL: " https://CANONICAL.example:443/ ", NODE_ENV: "production" }, videoTitle: "新しい題名" });
    assert.ok(m.container.querySelector('[role="alertdialog"]'));
    assert.ok(preview()?.includes("作品「新しい題名」"));
    assert.ok(preview()?.endsWith("https://canonical.example/dashboard/edit/vid%201"));
    assert.equal(sent.length, 0);
    await press(button(m.container, "付与して通知する"));
    assert.equal(sent.length, 1);
    assert.deepEqual(JSON.parse(sent[0].init.body), {
      display_name: "公開メンバー", can_edit: true, notify: true,
      edit_privilege_mode: "event",
    });
    assert.equal(m.refreshed, 1);
  } finally { await m.unmount(); globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03 absent or invalid preview configuration blocks grant but not revoke", async () => {
  const priorFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ ok: true, videoId: "vid 1" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    for (const notificationUrlEnv of [
      undefined,
      { NEXT_PUBLIC_SITE_URL: "https://canonical.example" },
      { NEXT_PUBLIC_SITE_URL: "https://canonical.example", NODE_ENV: "unknown" },
      { NODE_ENV: "production" },
      { NEXT_PUBLIC_SITE_URL: "https://canonical.example/path", NODE_ENV: "production" },
      { NEXT_PUBLIC_SITE_URL: "https://user:pass@canonical.example", NODE_ENV: "production" },
      { NEXT_PUBLIC_SITE_URL: "http://localhost:3000", NODE_ENV: "production" },
      { NEXT_PUBLIC_SITE_URL: "http://canonical.example", NODE_ENV: "production" },
    ]) {
      const before = sent.length;
      const m = await mount({ notificationUrlEnv });
      try {
        await press(button(m.container, "公開メンバー @second"));
        assert.equal(m.container.querySelector('[role="alertdialog"]'), null);
        assert.equal(m.container.querySelector(".vcollab-previewBox"), null);
        assert.match(m.container.textContent, /通知内容を確認できません/);
        assert.doesNotMatch(m.container.textContent, /user:pass|flamenode\.test|localhost:3000/);
        assert.equal(sent.length, before);
        await press(button(m.container, "変更"));
        await press(button(m.container, "解除する"));
        assert.equal(sent.length, before + 1);
        assert.equal(sent.at(-1).url, "/api/videos/vid%201/collaborators/batch");
        assert.equal(JSON.parse(sent.at(-1).init.body).notify, false);
        assert.equal(m.refreshed, 1);
      } finally { await m.unmount(); }
    }
  } finally { globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03 preview authority rotation retires stale grant confirmation", async () => {
  const priorFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ ok: true, videoId: "vid 1" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const m = await mount();
  try {
    await press(button(m.container, "公開メンバー @second"));
    const retired = button(m.container, "付与して通知する");
    await m.rerender({ notificationUrlEnv: { NEXT_PUBLIC_SITE_URL: "https://other.example", NODE_ENV: "production" } });
    assert.equal(m.container.querySelector('[role="alertdialog"]'), null);
    await press(retired);
    assert.equal(sent.length, 0);
    await press(button(m.container, "公開メンバー @second"));
    assert.ok(m.container.querySelector(".vcollab-previewBox").textContent.endsWith("https://other.example/dashboard/edit/vid%201"));
    const retiredAgain = button(m.container, "付与のみ");
    await m.rerender({ notificationUrlEnv: undefined });
    assert.equal(m.container.querySelector('[role="alertdialog"]'), null);
    await m.rerender({ notificationUrlEnv: { NEXT_PUBLIC_SITE_URL: "https://canonical.example", NODE_ENV: "production" } });
    await press(retiredAgain);
    assert.equal(sent.length, 0);
    await press(button(m.container, "公開メンバー @second"));
    await press(button(m.container, "付与のみ"));
    assert.equal(sent.length, 1);
    assert.equal(JSON.parse(sent[0].init.body).notify, false);
    assert.equal(m.refreshed, 1);
  } finally { await m.unmount(); globalThis.fetch = priorFetch; }
});


test("MIG-0715 U03 grant preview and write address share the exact encoded video resource", async () => {
  const priorFetch = globalThis.fetch;
  const videoId = "a/b?c#d%2F";
  const encoded = encodeURIComponent(videoId);
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ ok: true, videoId }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const m = await mount({ videoId });
  try {
    await press(button(m.container, "公開メンバー @second"));
    const preview = m.container.querySelector(".vcollab-previewBox");
    assert.ok(preview.textContent.endsWith("https://canonical.example/dashboard/edit/" + encoded));
    assert.equal(sent.length, 0);
    await press(button(m.container, "付与して通知する"));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "/api/videos/" + encoded + "/collaborators/second");
    assert.equal(JSON.parse(sent[0].init.body).notify, true);
    assert.equal(m.refreshed, 1);

    for (const invalid of ["", ".", "..", "\ud800"]) {
      await m.rerender({ videoId: invalid });
      await press(button(m.container, "公開メンバー @second"));
      assert.equal(m.container.querySelector('[role="alertdialog"]'), null);
      assert.equal(m.container.querySelector(".vcollab-previewBox"), null);
      assert.match(m.container.textContent, /通知内容を確認できません/);
      assert.equal(sent.length, 1, "invalid edit ID must not open a grant confirmation or write");
    }
  } finally { await m.unmount(); globalThis.fetch = priorFetch; }
});

test("MIG-0715 U03: direct write 401 retires standalone manager even if host is absent or throws",async()=>{
  const prior=globalThis.fetch;
  for(const host of ["absent","normal","throws"]){
    let writes=0,reads=0,lost=0;
    globalThis.fetch=async()=>{writes++;return {status:401,ok:false,type:"basic",redirected:false,json:async()=>{reads++;return {ok:true,videoId:"vid 1",message:"PRIVATE_CANARY"}}}};
    const m=await mount({onSessionLost:host==="absent"?undefined:()=>{lost++;if(host==="throws")throw Error("host")}});
    try{
      await press(button(m.container,"変更"));await press(button(m.container,"解除する"));
      assert.equal(writes,1);assert.equal(reads,0);assert.equal(m.refreshed,0);
      assert.equal(lost,host==="absent"?0:1);
      assert.equal(m.container.querySelector("button,input,form,#video-collab-perms"),null);
      assert.match(m.container.textContent,/ログインが必要です/);
      assert.doesNotMatch(m.container.textContent,/PRIVATE_CANARY|共同作者|公開メンバー/);
      await m.rerender({videoTitle:"same-owner-refresh",subjects:[editor({display_name:"replacement"})]});
      assert.equal(m.container.querySelector("button,input,#video-collab-perms"),null);
      assert.equal(writes,1);
    }finally{await m.unmount();globalThis.fetch=prior}
  }
});

test("MIG-0715 U03: non-401 JSON cannot forge session loss and a retired 401 cannot affect new authority",async()=>{
  const prior=globalThis.fetch;
  let lost=0,writes=0,resolveOld;
  globalThis.fetch=async()=>{writes++;return new Response(JSON.stringify({ok:false,message:"known denial",sessionLost:true}),{status:409,headers:{"content-type":"application/json"}})};
  const m=await mount({onSessionLost:()=>{lost++}});
  try{
    await press(button(m.container,"変更"));await press(button(m.container,"解除する"));
    assert.equal(lost,0);assert.equal(m.refreshed,0);assert.match(m.container.textContent,/known denial/);
    assert.equal(button(m.container,"変更").disabled,false);
    globalThis.fetch=()=>{writes++;return new Promise(resolve=>{resolveOld=resolve})};
    await press(button(m.container,"変更"));await press(button(m.container,"解除する"));
    await m.rerender({authorityKey:"owner-B:2",subjects:[editor({display_name:"new owner"})]});
    await act(async()=>resolveOld(new Response(null,{status:401})));await flush();
    assert.equal(lost,0);assert.equal(writes,2);assert.equal(m.refreshed,0);
    assert.match(m.container.textContent,/new owner/);
    assert.doesNotMatch(m.container.textContent,/ログインが必要です/);
    assert.equal(button(m.container,"変更").disabled,false);
  }finally{if(resolveOld)resolveOld(new Response(null,{status:401}));await m.unmount();globalThis.fetch=prior}
});

test("MIG-0715 U03: preview changes preserve pending and retired write lifecycles for the same authority", async () => {
  const priorFetch = globalThis.fetch;
  const otherPreview = { NEXT_PUBLIC_SITE_URL: "https://other.example", NODE_ENV: "production" };
  const originalPreview = { NEXT_PUBLIC_SITE_URL: "https://canonical.example", NODE_ENV: "production" };
  try {
    for (const operation of ["grant", "revoke"]) {
      for (const outcome of ["unknown", "success", "session-lost", "refresh-failed"]) {
        const requests = [];
        let refreshes = 0;
        let sessionLost = 0;
        globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
          requests.push({ url, init, resolve, reject });
        });
        const m = await mount({
          onRefresh: () => {
            refreshes++;
            if (outcome === "refresh-failed") throw Error("refresh failed");
          },
          onSessionLost: () => { sessionLost++; },
        });
        try {
          await press(button(m.container, operation === "grant" ? "公開メンバー @second" : "変更"));
          await press(button(m.container, operation === "grant" ? "付与のみ" : "解除する"));
          assert.equal(requests.length, 1);
          for (const config of [otherPreview, undefined, originalPreview]) {
            await m.rerender({ notificationUrlEnv: config });
            assert.equal(m.container.querySelector('[role="alertdialog"]'), null);
            assert.equal(button(m.container, "変更").disabled, true, "in-flight write survives preview rotation");
            assert.equal(button(m.container, "公開メンバー @second").disabled, true);
            await press(button(m.container, "変更"));
            assert.equal(requests.length, 1);
          }
          await act(async () => {
            if (outcome === "unknown") requests[0].reject(Error("connection reset"));
            else if (outcome === "session-lost") requests[0].resolve(new Response(null, { status: 401 }));
            else requests[0].resolve(new Response(JSON.stringify({ ok: true, videoId: "vid 1", message: "saved" }), { status: 200, headers: { "content-type": "application/json" } }));
          });
          await flush();
          assert.equal(refreshes, outcome === "success" || outcome === "refresh-failed" ? 1 : 0);
          assert.equal(sessionLost, outcome === "session-lost" ? 1 : 0);
          for (const config of [otherPreview, undefined, originalPreview]) {
            await m.rerender({ notificationUrlEnv: config });
            if (outcome === "session-lost") {
              assert.match(m.container.textContent, /ログインが必要です/);
              assert.equal(m.container.querySelector("button,input,#video-collab-perms"), null);
            } else {
              const blocked = outcome !== "success";
              assert.equal(button(m.container, "変更").disabled, blocked);
              assert.equal(button(m.container, "公開メンバー @second").disabled, blocked);
              if (outcome === "unknown") assert.match(m.container.textContent, /処理結果を確認できませんでした/);
              if (outcome === "refresh-failed") assert.match(m.container.textContent, /一覧を更新できなかったため/);
              if (blocked) await press(button(m.container, "変更"));
            }
            assert.equal(requests.length, 1, "preview change must never replay a mutation");
          }
        } finally {
          if (requests.length) requests[0].resolve(new Response(null, { status: 401 }));
          await m.unmount();
        }
      }
    }
  } finally { globalThis.fetch = priorFetch; }
});

async function setInput(input, value) {
  const propsKey = Object.keys(input).find((k) => k.startsWith("__reactProps$"));
  assert.ok(propsKey, "expected React props on controlled input");
  await act(async () => {
    input[propsKey].onChange({ target: { value } });
  });
  await flush();
}

test("MIG-0715 U03: AddHiddenEditorForm validates X ID, normalizes @/case, submits PUT, and resets on cancel", async () => {
  const priorFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ ok: true, videoId: "vid 1", message: "saved" }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  const m = await mount();
  dom.window.document.body.append(m.container);
  try {
    await press(button(m.container, "非公開編集者を追加"));
    const nameInput = m.container.querySelector('input[placeholder="表示名"]');
    const xInput = m.container.querySelector('input[placeholder="X ID (@ なし・必須)"]');
    assert.ok(nameInput && xInput);

    // Invalid X ID shows alert and keeps submit disabled.
    await setInput(nameInput, "  非公開名  ");
    await setInput(xInput, "bad!id");
    assert.equal(xInput.getAttribute("aria-invalid"), "true");
    assert.match(m.container.textContent, /X ID は英数字とアンダースコア20文字以内/);
    assert.equal(button(m.container, "確認へ進む").disabled, true);

    // Cancel clears inputs and collapses the form.
    await press(button(m.container, "キャンセル"));
    assert.equal(m.container.querySelector('input[placeholder="表示名"]'), null);

    // Reopen, enter @-prefixed mixed-case X ID and padded name, confirm grant.
    await press(button(m.container, "非公開編集者を追加"));
    await setInput(m.container.querySelector('input[placeholder="表示名"]'), "  非公開名  ");
    await setInput(m.container.querySelector('input[placeholder="X ID (@ なし・必須)"]'), "@Hidden_User");
    assert.equal(button(m.container, "確認へ進む").disabled, false);
    await press(button(m.container, "確認へ進む"));
    await press(button(m.container, "付与のみ"));

    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "/api/videos/vid%201/collaborators/hidden_user");
    assert.equal(sent[0].init.method, "PUT");
    assert.deepEqual(JSON.parse(sent[0].init.body), {
      display_name: "非公開名", can_edit: true, notify: false, edit_privilege_mode: "event",
    });
    assert.equal(m.refreshed, 1);
  } finally {
    await m.unmount();
    m.container.remove();
    globalThis.fetch = priorFetch;
  }
});

test("MIG-0715 U03: PermissionDialog dismisses on Escape, backdrop click, and cancel while keeping inner clicks open", async () => {
  const priorFetch = globalThis.fetch;
  let writes = 0;
  globalThis.fetch = async () => { writes++; return new Response(null, { status: 200 }); };
  const m = await mount();
  try {
    // Inner dialog click keeps dialog open; backdrop click closes it.
    await press(button(m.container, "変更"));
    assert.ok(m.container.querySelector('[role="alertdialog"]'));
    await act(async () => { m.container.querySelector(".vcollab-dialog").click(); });
    await flush();
    assert.ok(m.container.querySelector('[role="alertdialog"]'), "inner dialog click must not close");
    await act(async () => { m.container.querySelector(".vcollab-dialogBackdrop").click(); });
    await flush();
    assert.equal(m.container.querySelector('[role="alertdialog"]'), null, "backdrop click closes dialog");

    // Escape key closes dialog.
    await press(button(m.container, "変更"));
    assert.ok(m.container.querySelector('[role="alertdialog"]'));
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
    assert.equal(m.container.querySelector('[role="alertdialog"]'), null, "Escape closes dialog");

    // Cancel button closes dialog.
    await press(button(m.container, "変更"));
    assert.ok(m.container.querySelector('[role="alertdialog"]'));
    await press(button(m.container, "キャンセル"));
    assert.equal(m.container.querySelector('[role="alertdialog"]'), null, "cancel button closes dialog");
    assert.equal(writes, 0);
  } finally {
    await m.unmount();
    globalThis.fetch = priorFetch;
  }
});

test("MIG-0715 U03: grantCandidates filters duplicates/unusable members and hidden-editor revoke shows removal copy and badges", async () => {
  const m = await mount({
    subjects: [
      editor({ x_user_id: "hidden_only", display_name: "非公開担当", is_public_member: 0, has_discord_link: true }),
    ],
    publicMembers: [
      { x_user_id: "@HIDDEN_ONLY", display_name: "重複候補", role: null, can_edit: 0 },
      { x_user_id: null, display_name: "X未設定", role: null, can_edit: 0 },
      { x_user_id: "already_on", display_name: "既存権限あり", role: null, can_edit: 1 },
      { x_user_id: "valid_next", display_name: "有効候補", role: "撮影", can_edit: 0 },
    ],
  });
  try {
    assert.match(m.container.textContent, /非公開編集者/);
    assert.match(m.container.textContent, /編集可能/);
    assert.ok(button(m.container, "有効候補 @valid_next"));
    assert.doesNotMatch(m.container.textContent, /重複候補|X未設定|既存権限あり/);

    await press(button(m.container, "変更"));
    assert.match(m.container.textContent, /非公開編集者のため、権限解除後にこの一覧から削除されます。/);
  } finally {
    await m.unmount();
  }
});

test("MIG-0715 U03: AddHiddenEditorForm does not truncate @-prefixed 20-char or overlong X IDs", async () => {
  const m = await mount();
  dom.window.document.body.append(m.container);
  try {
    await press(button(m.container, "非公開編集者を追加"));
    const xInput = m.container.querySelector('input[placeholder="X ID (@ なし・必須)"]');
    assert.ok(xInput);
    assert.equal(xInput.hasAttribute("maxlength"), false, "X ID input must not silently truncate pasted handles");
    assert.equal(xInput.getAttribute("pattern"), "@?[A-Za-z0-9_]{1,20}");

    await setInput(m.container.querySelector('input[placeholder="表示名"]'), "長名ユーザー");
    await setInput(xInput, "@ABCDEFGHIJ0123456789");
    assert.equal(xInput.value, "@ABCDEFGHIJ0123456789");
    assert.equal(button(m.container, "確認へ進む").disabled, false);

    await setInput(xInput, "abcdefghij0123456789x");
    assert.equal(xInput.getAttribute("aria-invalid"), "true");
    assert.equal(button(m.container, "確認へ進む").disabled, true);
  } finally {
    await m.unmount();
    m.container.remove();
  }
});
