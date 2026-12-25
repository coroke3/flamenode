import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { dom, flush, ok } from "./helpers.mjs";

const { getEditPermissions, encodeCollaboratorVideoId, validEditPermissionsReceipt } = await import("../.test-dist/apps/app/src/api/videoCollaborators.js");
const { Permissions, permissionsReadScopeKey, createPermissionDocumentRetirement, permissionDocumentRetirementFor, createPermissionWriteRegistry } = await import("../.test-dist/apps/app/src/routes/dashboard/edit/Permissions.js");
const { VideoCollabPermsManager } = await import("../.test-dist/apps/app/src/components/VideoCollabPermsManager.js");
const { ACTIVE_X_CHANGED_EVENT } = await import("../.test-dist/apps/app/src/lib/activeXSwitchEvents.js");
const { notificationUrlEnvFromBuild } = await import("../.test-dist/apps/app/src/lib/videoPermissionNotification.js");
const managerHostForTest = {
  authorityKey: "document-test-epoch-1",
  notificationUrlEnv: notificationUrlEnvFromBuild({ publicSiteUrl: "https://flamenode.test", runtimeMode: "test" }),
};

const res = (status, body = null) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});

async function mountPermissions(path, load, reload = () => {}, hostAdapterForTest, writeRegistryForTest = createPermissionWriteRegistry()) {
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  const retirementForTest = createPermissionDocumentRetirement();
  const retirementEventsForTest = new dom.window.EventTarget();
  await act(async () => {
    root.render(React.createElement(MemoryRouter, { initialEntries: [path] },
      React.createElement(Routes, null,
        React.createElement(Route, {
          path: "/dashboard/edit/:id/permissions",
          element: React.createElement(Permissions, {
            load, reload, hostAdapterForTest, retirementForTest, retirementEventsForTest, writeRegistryForTest,
          }),
        }))));
  });
  await flush();
  return { container, retirementEvents: retirementEventsForTest, writeRegistry: writeRegistryForTest, unmount: () => act(async () => root.unmount()) };
}

async function press(container, label) {
  const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent.includes(label));
  assert.ok(button, "expected button: " + label);
  await act(async () => { button.click(); });
  await flush();
}

test("GET preserves repeated, explicit and unknown privilege values for server-side authorization", async () => {
  const seen = [];
  const got = await getEditPermissions({
    videoId: "video A/1",
    privilegeModes: ["admin", "unknown", "admin"],
    fetchFn: async (url, init) => {
      seen.push({ url, init });
      return res(200, { kind: "no_access", privilegeMode: "normal" });
    },
  });
  assert.deepEqual(got, ok({ kind: "no_access", privilegeMode: "normal" }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "/api/personal/edit/video%20A%2F1/permissions?privileged=admin&privileged=unknown&privileged=admin");
  assert.equal(seen[0].init.method, "GET");
  assert.equal(seen[0].init.credentials, "same-origin");
  assert.equal(seen[0].init.cache, "no-store");
  assert.equal(seen[0].init.redirect, "manual");
  assert.deepEqual(seen[0].init.headers, { accept: "application/json" });
});

test("GET keeps auth/service/network failures distinct from invalid HTTP 200 receipts", async () => {
  for (const [http, expected] of [[401, "anonymous"], [403, "banned"], [404, "not_found"], [500, "unavailable"], [503, "unavailable"]]) {
    const got = await getEditPermissions({ videoId: "id", privilegeModes: [], fetchFn: async () => res(http) });
    assert.equal(got.status, expected);
  }
  const invalid = await getEditPermissions({
    videoId: "id", privilegeModes: [], fetchFn: async () => res(200, { kind: "ok", subjects: [] }),
  });
  assert.equal(invalid.status, "invalid");
  const malformed = await getEditPermissions({
    videoId: "id", privilegeModes: [], fetchFn: async () => new Response("{bad", { status: 200, headers: { "content-type": "application/json" } }),
  });
  assert.equal(malformed.status, "invalid");
  const offline = await getEditPermissions({
    videoId: "id", privilegeModes: [], fetchFn: async () => { throw Error("network"); },
  });
  assert.equal(offline.status, "unavailable");
});


test("MIG-0715 U01: private GET validates media type, redirect and resource before accepting receipts", async () => {
  const body = { kind: "no_access", privilegeMode: "normal" };
  const allowed = ["application/json", "Application/JSON; charset=utf-8", " application/json ; charset=UTF-8 "];
  for (const mime of [...allowed, "application/jsonp", "application/jsonx", "text/html", "text/plain", null]) {
    let bodyReads = 0;
    const result = await getEditPermissions({
      videoId: "A", privilegeModes: [],
      fetchFn: async (_url, init) => {
        assert.equal(init.redirect, "manual");
        const headers = new Headers();
        if (mime !== null) headers.set("content-type", mime);
        return { status: 200, ok: true, redirected: false, headers, json: async () => {
          bodyReads++;
          return body;
        } };
      },
    });
    const accepted = allowed.includes(mime);
    assert.deepEqual(result, accepted ? ok(body) : { status: "invalid" }, String(mime));
    assert.equal(bodyReads, accepted ? 1 : 0, String(mime));
  }
  for (const status of [200, 401, 403, 404, 503]) {
    const response = res(status, body);
    Object.defineProperty(response, "redirected", { value: true });
    assert.deepEqual(await getEditPermissions({
      videoId: "A", privilegeModes: [], fetchFn: async () => response,
    }), { status: "invalid" });
    assert.equal(response.bodyUsed, false);
  }
  for (const id of ["", ".", "..", "\ud800", "\udfff", "v\ud800x", "v\udfff"]) {
    let fetches = 0;
    assert.deepEqual(await getEditPermissions({
      videoId: id, privilegeModes: [], fetchFn: async () => { fetches++; return res(200, body); },
    }), { status: "invalid" });
    assert.equal(fetches, 0);
  }
});

test("MIG-0715 U01: a 200 Content-Range receipt is invalid before private JSON is consumed", async () => {
  const body = { kind: "no_access", privilegeMode: "normal" };
  for (const range of ["bytes 0-9/10", "bytes 0-9/100", "bytes */100", "", "unexpected"]) {
    let calls = 0, reads = 0;
    const got = await getEditPermissions({
      videoId: "A", privilegeModes: [], fetchFn: async (_url, init) => {
        calls++;
        assert.equal(init.redirect, "manual");
        return { status: 200, ok: true, redirected: false,
          headers: new Headers({ "content-type": "application/json", "Content-Range": range }),
          json: async () => { reads++; return body; } };
      },
    });
    assert.deepEqual(got, { status: "invalid" }, range);
    assert.equal(calls, 1);
    assert.equal(reads, 0);
  }
  assert.deepEqual(await getEditPermissions({
    videoId: "A", privilegeModes: [], fetchFn: async () => res(200, body),
  }), ok(body));
});

test("MIG-0715 U01: non-final, opaque and contradictory private GET receipts cannot preserve old authority", async () => {
  const body = { kind: "no_access", privilegeMode: "normal" };
  const invalid = [
    ...[0, 199, 201, 202, 204, 206, 299, 300, 302, 307, 308, 399, 600, NaN, 200.5, "200"].map(status => ({
      status, ok: typeof status === "number" && status >= 200 && status < 300,
    })),
    ...["opaque", "opaqueredirect", "error"].flatMap(type =>
      [200, 401, 403, 404, 503].map(status => ({ type, status, ok: status === 200 }))),
    { status: 200, ok: false }, { status: 200, ok: undefined },
    { status: 401, ok: true }, { status: 403, ok: true },
    { status: 404, ok: true }, { status: 503, ok: true },
  ];
  for (const meta of invalid) {
    let bodyReads = 0, calls = 0;
    const result = await getEditPermissions({
      videoId: "A", privilegeModes: [], fetchFn: async (_url, init) => {
        calls++;
        assert.equal(init.redirect, "manual");
        return { redirected: false, type: "basic", ...meta,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => { bodyReads++; return body; } };
      },
    });
    assert.deepEqual(result, { status: "invalid" }, JSON.stringify(meta));
    assert.equal(calls, 1);
    assert.equal(bodyReads, 0);
  }
  for (const [status, expected] of [[200, "ok"], [401, "anonymous"], [403, "banned"],
    [404, "not_found"], [409, "unavailable"], [429, "unavailable"], [500, "unavailable"], [503, "unavailable"]]) {
    const response = res(status, body);
    const result = await getEditPermissions({ videoId: "A", privilegeModes: [], fetchFn: async () => response });
    assert.equal(result.status, expected);
    assert.equal(response.bodyUsed, status === 200);
  }
  const aborted = new AbortController();
  const result = await getEditPermissions({
    videoId: "A", privilegeModes: [], signal: aborted.signal,
    fetchFn: async () => {
      aborted.abort();
      return { status: 206, ok: true, json: async () => { assert.fail("retired receipt read"); } };
    },
  });
  assert.deepEqual(result, { status: "unavailable" }, "cancellation retains precedence");
});

test("MIG-0715: a Fetch redirect is invalid private inventory, not a transient outage", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    for (const type of ["basic", "opaqueredirect"]) {
      let requests = 0, reads = 0;
      const result = await getEditPermissions({
        videoId: "A", privilegeModes: ["admin"],
        fetchFn: async (url, init) => {
          requests++;
          assert.equal(url, "/api/personal/edit/A/permissions?privileged=admin");
          assert.equal(init.method, "GET");
          assert.equal(init.cache, "no-store");
          assert.equal(init.credentials, "same-origin");
          // Match Fetch: "error" rejects; browsers can expose opaque
          // redirects in manual mode, while Node exposes the direct 3xx.
          if (init.redirect === "error") throw new TypeError("redirect");
          assert.equal(init.redirect, "manual");
          return { status: type === "basic" ? status : 0, type,
            ok: false, redirected: false, json: async () => { reads++; return {}; } };
        },
      });
      assert.deepEqual(result, { status: "invalid" });
      assert.equal(requests, 1);
      assert.equal(reads, 0);
    }
  }
  const unavailable = await getEditPermissions({
    videoId: "A", privilegeModes: [], fetchFn: async () => { throw new TypeError("offline"); },
  });
  assert.deepEqual(unavailable, { status: "unavailable" });
});

test("MIG-0715 U03b: actual private GET transport evicts old inventory after a non-final refresh", async () => {
  const priorFetch = globalThis.fetch;
  for (const invalid of [
    () => res(206, permissionReceipt("A", "partial")),
    () => new Response(JSON.stringify(permissionReceipt("A", "partial")), {
      status: 200, headers: { "content-type": "application/json", "Content-Range": "bytes 0-9/100" },
    }),
    () => res(302, null),
    () => ({ status: 0, ok: false, type: "opaqueredirect", redirected: false,
      json: async () => assert.fail("opaque redirect must not be read") }),
    () => ({ status: 200, ok: true, type: "opaque", redirected: false,
      json: async () => assert.fail("opaque receipt must not be read") }),
    () => ({ status: 200, ok: false, redirected: false,
      json: async () => assert.fail("contradictory receipt must not be read") }),
  ]) {
    let reads = 0, writes = 0;
    const load = args => getEditPermissions({ ...args, fetchFn: async (url, init) => {
      reads++;
      assert.equal(url, "/api/personal/edit/A/permissions");
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "manual");
      if (reads === 1) return res(200, permissionReceipt("A", "stale"));
      if (reads === 2) return invalid();
      return res(200, permissionReceipt("A", "fresh"));
    } });
    globalThis.fetch = async (url, init) => {
      writes++;
      assert.equal(url, "/api/videos/A/collaborators/batch");
      assert.equal(init.method, "POST");
      return res(200, { ok: true, videoId: "A", message: "解除しました。" });
    };
    let m;
    try {
      m = await mountPermissions("/dashboard/edit/A/permissions", load, undefined, managerHostForTest);
      assert.ok(m.container.querySelector("#video-collab-perms"));
      await press(m.container, "変更");
      await press(m.container, "解除する");
      assert.equal(reads, 2);
      assert.equal(writes, 1);
      assert.match(m.container.textContent, /編集権限情報を確認できません/);
      assert.doesNotMatch(m.container.textContent, /private-stale|private-partial/);
      assert.equal(m.container.querySelector("#video-collab-perms"), null);
      assert.deepEqual([...m.container.querySelectorAll("button")].map(b => b.textContent.trim()), ["再取得"]);
      await press(m.container, "再取得");
      assert.equal(reads, 3);
      assert.equal(writes, 1, "GET recovery cannot replay the earlier write");
      assert.match(m.container.textContent, /private-fresh/);
      assert.doesNotMatch(m.container.textContent, /private-stale/);
      assert.ok(m.container.querySelector("#video-collab-perms"));
    } finally {
      if (m) await m.unmount();
      globalThis.fetch = priorFetch;
    }
  }
});

test("MIG-0715 U01: aborted private reads never accept late success or authoritative denial", async () => {
  const body = { kind: "no_access", privilegeMode: "normal" };
  const pre = new AbortController();
  pre.abort();
  let fetches = 0;
  assert.deepEqual(await getEditPermissions({
    videoId: "A", privilegeModes: [], signal: pre.signal,
    fetchFn: async () => { fetches++; return res(200, body); },
  }), { status: "unavailable" });
  assert.equal(fetches, 0);
  for (const status of [200, 401, 403, 404, 503]) {
    const controller = new AbortController();
    const response = res(status, body);
    let resolveFetch;
    const pending = getEditPermissions({
      videoId: "A", privilegeModes: [], signal: controller.signal,
      fetchFn: (_url, init) => {
        assert.equal(init.signal, controller.signal);
        return new Promise(resolve => { resolveFetch = resolve; });
      },
    });
    controller.abort();
    resolveFetch(response);
    assert.deepEqual(await pending, { status: "unavailable" });
    assert.equal(response.bodyUsed, false);
  }
  for (const rejectBody of [false, true]) {
    const controller = new AbortController();
    let finishBody, markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    const pending = getEditPermissions({
      videoId: "A", privilegeModes: [], signal: controller.signal,
      fetchFn: async () => ({
        status: 200, ok: true, redirected: false, headers: new Headers({ "content-type": "application/json" }),
        json: () => new Promise((resolve, reject) => {
          finishBody = () => rejectBody ? reject(new Error("aborted stream")) : resolve(body);
          markStarted();
        }),
      }),
    });
    await started;
    controller.abort();
    finishBody();
    assert.deepEqual(await pending, { status: "unavailable" });
  }
});

test("permission denial preserves CURRENT copy and privilege-scoped return link", async () => {
  const calls = [];
  const m = await mountPermissions("/dashboard/edit/video-1/permissions?privileged=admin", async (options) => {
    calls.push(options);
    return ok({ kind: "no_access", privilegeMode: "admin" });
  });
  assert.deepEqual(calls.map((x) => [x.videoId, x.privilegeModes]), [["video-1", ["admin"]]]);
  assert.match(m.container.textContent, /編集権限がありません/);
  assert.match(m.container.textContent, /video.permissions を持つ運営・管理者のみ設定できます/);
  assert.equal(m.container.querySelector("a")?.getAttribute("href"), "/dashboard/edit/video-1?privileged=admin");
  await m.unmount();
});

test("individual post read-only state and HTTP guard states", async () => {
  const view = await mountPermissions("/dashboard/edit/id/permissions", async () => ok({
    kind: "ok", privilegeMode: "normal",
    video: { id: "id", title: "Video", youtube_video_id: null, collaboration_type: "solo" },
    showCollabSection: false, subjects: [], publicMembers: [], truncated: false,
  }));
  assert.match(view.container.textContent, /作品「Video」/);
  assert.match(view.container.textContent, /この作品は個人投稿のため/);
  assert.equal(view.container.querySelectorAll("button,form").length, 0);
  await view.unmount();

  for (const [status, expected] of [
    ["anonymous", /ログインが必要です/],
    ["banned", /利用が停止されています/],
    ["unavailable", /画面の表示中に問題が発生しました/],
    ["not_found", /ページが見つかりません/],
  ]) {
    const m = await mountPermissions("/dashboard/edit/id/permissions", async () => ({ status }));
    assert.match(m.container.textContent, expected);
    await m.unmount();
  }
});

test("truncated collaborator data shows a warning and never provides write controls", async () => {
  const m = await mountPermissions("/dashboard/edit/id/permissions", async () => ok({
    kind: "ok", privilegeMode: "normal",
    video: { id: "id", title: "Video", youtube_video_id: null, collaboration_type: "collab" },
    showCollabSection: true, subjects: [{
      x_user_id: "coauthor", user_id: null, display_name: "共同作者", can_edit: 1,
      is_public_member: 1, has_discord_link: false, can_notify: false,
    }], publicMembers: [], truncated: true,
  }), undefined, managerHostForTest);
  assert.match(m.container.textContent, /共同作者/);
  assert.match(m.container.textContent, /一部省略されています/);
  assert.equal(m.container.querySelector("#video-collab-perms"), null);
  assert.equal(m.container.querySelectorAll("button,form").length, 0);
  await m.unmount();
});


const {
  upsertVideoCollaborator,
  applyVideoCollaboratorPermissionsBatch,
} = await import("../.test-dist/apps/app/src/api/videoCollaborators.js");

const writeResponse = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

test("MIG-0715 U02 SA-082 grant sends the canonical X ID and CURRENT-equivalent PUT fields", async () => {
  const requests = [];
  const result = await upsertVideoCollaborator({
    videoId: "video A/1", xUserId: "@Mixed_Case", displayName: "共同作者",
    canEdit: true, notify: false, editPrivilegeMode: "admin",
  }, async (url, init) => {
    requests.push({ url, init });
    return writeResponse(200, { ok: true, videoId: "video A/1", message: "作品編集への参加を付与しました。" });
  });
  assert.deepEqual(result, { status: "ok", data: { ok: true, videoId: "video A/1", message: "作品編集への参加を付与しました。" } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/videos/video%20A%2F1/collaborators/mixed_case");
  assert.equal(requests[0].init.redirect, "error");
  assert.deepEqual({
    method: requests[0].init.method,
    credentials: requests[0].init.credentials,
    cache: requests[0].init.cache,
    headers: requests[0].init.headers,
  }, {
    method: "PUT", credentials: "same-origin", cache: "no-store",
    headers: { accept: "application/json", "content-type": "application/json" },
  });
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    display_name: "共同作者",
    can_edit: true,
    notify: false,
    edit_privilege_mode: "admin",
  });
});

test("MIG-0715 U02 SA-084 revoke sends one atomic intent and no implicit notification", async () => {
  const requests = [];
  const result = await applyVideoCollaboratorPermissionsBatch({
    videoId: "v-id",
    notify: false,
    editPrivilegeMode: "event",
    intents: [{ x_user_id: "Person", display_name: "共同作者", intent: "off" }],
  }, async (url, init) => {
    requests.push({ url, init });
    return writeResponse(200, { ok: true, videoId: "v-id", revoked: ["person"], unchanged: 0 });
  });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.data, { ok: true, videoId: "v-id", revoked: ["person"], unchanged: 0 });
  assert.equal(requests[0].url, "/api/videos/v-id/collaborators/batch");
  assert.equal(requests[0].init.method, "POST");
  assert.deepEqual(JSON.parse(requests[0].init.body), {
    edit_privilege_mode: "event",
    notify: false,
    intents: [{ x_user_id: "person", display_name: "共同作者", intent: "off" }],
  });
});

test("MIG-0715 U02 normal privilege is omitted; the server alone resolves fallback", async () => {
  const requests = [];
  await upsertVideoCollaborator({
    videoId: "v", xUserId: "someone", displayName: "A",
    canEdit: false, notify: true, editPrivilegeMode: "normal",
  }, async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return writeResponse(409, { ok: false, message: "変更できません。" });
  });
  assert.deepEqual(requests, [{ display_name: "A", can_edit: false, notify: true }]);
});

test("MIG-0715 U02 fail-closed invalid X IDs and empty batches never reach HTTP", async () => {
  let called = 0;
  const fetchFn = async () => { called++; throw Error("must not call"); };
  for (const xUserId of ["", "invalid/name", "a".repeat(21), "http://evil.example/u"]) {
    const result = await upsertVideoCollaborator({
      videoId: "v", xUserId, displayName: "A", canEdit: true, notify: false,
    }, fetchFn);
    assert.equal(result.status, "invalid", xUserId);
    assert.match(result.message, /X ID/);
  }
  const empty = await applyVideoCollaboratorPermissionsBatch({
    videoId: "v", notify: false, intents: [],
  }, fetchFn);
  assert.equal(empty.status, "invalid");
  const partialInvalid = await applyVideoCollaboratorPermissionsBatch({
    videoId: "v", notify: true,
    intents: [{ x_user_id: "valid", display_name: "A", intent: "on" }, { x_user_id: "invalid/", display_name: "B", intent: "off" }],
  }, fetchFn);
  assert.equal(partialInvalid.status, "invalid");
  assert.equal(called, 0);
});

test("MIG-0715 U02: enforce canonical permission write bounds and typed fields before network", async () => {
  const put={videoId:"v",xUserId:"@Person",displayName:"共同作者",canEdit:true,notify:false};
  const item={x_user_id:"@Person",display_name:"共同作者",intent:"on"};
  const post={videoId:"v",notify:false,intents:[item]};
  let calls=0;
  const fetchFn=async()=>{calls++;throw Error("invalid input must not dispatch")};
  for(const patch of [
    {videoId:" "},{videoId:"a".repeat(65)},{videoId:123},
    {displayName:" "},{displayName:"あ".repeat(81)},{displayName:"😀".repeat(41)},{displayName:null},
    {xUserId:123},{canEdit:"false"},{canEdit:undefined},{notify:1},{notify:undefined},
    {editPrivilegeMode:""},{editPrivilegeMode:"owner"},{editPrivilegeMode:null},
  ]) assert.equal((await upsertVideoCollaborator({...put,...patch},fetchFn)).status,"invalid");
  for(const patch of [
    {videoId:" "},{videoId:"a".repeat(65)},{videoId:123},
    {notify:undefined},{notify:"true"},{editPrivilegeMode:"owner"},{editPrivilegeMode:null},
    {intents:null},{intents:{}},{intents:[null]},
    {intents:[{...item,x_user_id:123}]},{intents:[{...item,display_name:" "}]},
    {intents:[{...item,display_name:"😀".repeat(41)}]},
    {intents:[{...item,intent:"maybe"}]},
    {intents:[item,{...item,x_user_id:"PERSON",intent:"off"}]},
    {intents:[item,{...item,x_user_id:"https://x.com/person"}]},
    {intents:Array.from({length:101},(_,i)=>({...item,x_user_id:"u"+i}))},
  ]) assert.equal((await applyVideoCollaboratorPermissionsBatch({...post,...patch},fetchFn)).status,"invalid");
  assert.equal(calls,0);

  for(const displayName of [" a ","あ".repeat(80),"😀".repeat(40)]){
    for(const mode of [undefined,"normal","admin","event"]){
      const fetchOk=async(path,init)=>{
        calls++;
        assert.equal(path,"/api/videos/%20a%20/collaborators/person");
        const body=JSON.parse(init.body);
        assert.equal(body.display_name,displayName,"preserve raw display label for server normalization");
        assert.equal(body.edit_privilege_mode,mode==="normal"?undefined:mode);
        assert.equal(body.can_edit,true);assert.equal(body.notify,false);
        return writeResponse(200,{ok:true,videoId:" a ",granted:[],revoked:[],unchanged:1});
      };
      assert.equal((await upsertVideoCollaborator({...put,videoId:" a ",displayName,editPrivilegeMode:mode},fetchOk)).status,"ok");
    }
  }
  const intents=Array.from({length:100},(_,i)=>({...item,x_user_id:"u"+i}));
  const success=await applyVideoCollaboratorPermissionsBatch({...post,intents},async(path,init)=>{
    calls++; assert.equal(path,"/api/videos/v/collaborators/batch");
    assert.equal(JSON.parse(init.body).intents.length,100);
    return writeResponse(200,{ok:true,videoId:"v",granted:[],revoked:[],unchanged:100});
  });
  assert.equal(success.status,"ok");
  assert.equal(calls,13);
});


test("MIG-0715 U02/U04: typed permission preflight and complete write acknowledgement compose", async () => {
  const single = { videoId: "v", xUserId: "@Person", displayName: "共同作者", canEdit: true, notify: false };
  const batch = { videoId: "v", notify: false,
    intents: [{ x_user_id: "@Person", display_name: "共同作者", intent: "off" }] };
  for (const [method, dispatch, input, invalid, summary] of [
    ["PUT", upsertVideoCollaborator, single, { ...single, notify: "false" },
      { granted: ["共同作者"], revoked: [], unchanged: 0 }],
    ["POST", applyVideoCollaboratorPermissionsBatch, batch,
      { ...batch, intents: [...batch.intents, { ...batch.intents[0], x_user_id: "https://x.com/person" }] },
      { granted: [], revoked: ["共同作者"], unchanged: 0 }],
  ]) {
    for (const range of [null, "", "bytes 0-9/100"]) {
      for (const [status, expected] of [[200, range === null ? "ok" : "unavailable"], [401, "anonymous"], [409, range === null ? "ok" : "unavailable"], [503, "unavailable"]]) {
        let calls = 0, reads = 0;
        const fetchFn = async (path, init) => {
          calls++;
          assert.equal(path, "/api/videos/v/collaborators/" + (method === "PUT" ? "person" : "batch"));
          assert.equal(init.method, method);
          assert.equal(init.redirect, "error");
          const headers = new Headers({ "content-type": "application/json" });
          if (range !== null) headers.set("Content-Range", range);
          return { status, ok: status === 200, redirected: false, type: "basic", headers,
            json: async () => { reads++; return status === 200
              ? { ok: true, videoId: "v", ...summary }
              : { ok: false, message: "conflict" }; } };
        };
        assert.equal((await dispatch(invalid, fetchFn)).status, "invalid");
        assert.equal(calls, 0);
        assert.equal((await dispatch(input, fetchFn)).status, expected);
        assert.equal(calls, 1);
        assert.equal(reads, (status === 409 || status === 200) && range === null ? 1 : 0);
      }
    }
  }
});

test("MIG-0715 U02 preserves explicit 409/403 denial and distinguishes network/auth/invalid JSON", async () => {
  const payload = {
    videoId: "v", xUserId: "valid", displayName: "A",
    canEdit: true, notify: false,
  };
  for (const [status, data, expected] of [
    [400, { ok: false, message: "入力不正です。" }, { status: "ok", data: { ok: false, message: "入力不正です。" } }],
    [409, { ok: false, message: "競合しています。" }, { status: "ok", data: { ok: false, message: "競合しています。" } }],
    [403, { ok: false, message: "権限がありません。" }, { status: "forbidden", message: "権限がありません。" }],
    [404, { ok: false, message: "作品が見つかりません。" }, { status: "not_found", message: "作品が見つかりません。" }],
  ]) {
    assert.deepEqual(await upsertVideoCollaborator(payload, async () => writeResponse(status, data)),
      expected, "valid API denials preserve distinct authz vs conflict/validation statuses");
  }
  assert.equal((await upsertVideoCollaborator(payload, async () => writeResponse(401, { ok: true }))).status, "anonymous");
  assert.equal((await upsertVideoCollaborator(payload, async () => writeResponse(500, { ok: true }))).status, "unavailable");
  assert.equal((await upsertVideoCollaborator(payload, async () => writeResponse(200, { ok: "true" }))).status, "unavailable");
  assert.equal((await upsertVideoCollaborator(payload, async () => writeResponse(200, { ok: true, granted: [1] }))).status, "unavailable");
  let count = 0;
  const disconnected = await upsertVideoCollaborator(payload, async () => { count++; throw Error("connection reset"); });
  assert.equal(disconnected.status, "unavailable", "unknown commit outcome is not success");
  assert.equal(count, 1, "do not retry a permission-changing POST/PUT implicitly");
});

const permissionReceipt = (id, title) => ({
  kind: "ok", privilegeMode: "normal",
  video: { id, title, youtube_video_id: null, collaboration_type: "collab" },
  showCollabSection: true, subjects: [{
    x_user_id: "coauthor", user_id: null, display_name: "private-" + title, can_edit: 1,
    is_public_member: 0, has_discord_link: false, can_notify: false,
  }], publicMembers: [], truncated: false,
});


test("MIG-0715 U03b: retired effect scopes cannot dispatch deferred private reads", async () => {
  for (const retireBeforeDispatch of [false, true]) {
    const container = dom.window.document.createElement("div");
    const root = createRoot(container);
    const retirement = createPermissionDocumentRetirement();
    const events = new dom.window.EventTarget();
    const requests = [];
    const load = async options => {
      requests.push(options);
      return ok(permissionReceipt("A", "deferred-read"));
    };
    function RetireAfterMount() {
      React.useEffect(() => {
        if (retireBeforeDispatch) retirement.retire();
      }, []);
      return null;
    }
    try {
      await act(async () => {
        root.render(React.createElement(React.StrictMode, null,
          React.createElement(MemoryRouter, { initialEntries: ["/dashboard/edit/A/permissions"] },
            React.createElement(Routes, null, React.createElement(Route, {
              path: "/dashboard/edit/:id/permissions",
              element: React.createElement(Permissions, {
                load, reload: () => {}, retirementForTest: retirement, retirementEventsForTest: events,
              }),
            }))),
          React.createElement(RetireAfterMount)));
      });
      await flush();
      assert.equal(requests.length, retireBeforeDispatch ? 0 : 1);
      assert.ok(requests.every(request => !request.signal.aborted));
      if (retireBeforeDispatch) {
        assert.doesNotMatch(container.textContent, /private-deferred-read/);
        assert.match(container.textContent, /以前の情報と変更操作は非表示/);
      } else {
        assert.match(container.textContent, /private-deferred-read/);
      }
    } finally {
      await act(async () => root.unmount());
    }
  }
});

test("MIG-0715 U01: GET refuses a schema-valid receipt for a different video", async () => {
  for (const [returned, expected] of [["A", "ok"], ["B", "invalid"]]) {
    const result = await getEditPermissions({
      videoId: "A", privilegeModes: ["admin"],
      fetchFn: async () => res(200, permissionReceipt(returned, "private-title")),
    });
    assert.equal(result.status, expected);
    if (expected === "invalid") assert.deepEqual(result, { status: "invalid" });
  }
  // Server fallback and denial carry their original privilege mode.
  assert.deepEqual(await getEditPermissions({
    videoId: "A", privilegeModes: ["admin"],
    fetchFn: async () => res(200, { kind: "no_access", privilegeMode: "normal" }),
  }), ok({ kind: "no_access", privilegeMode: "normal" }));
});

test("MIG-0715 U01: injected wrong-video receipt evicts private data and permits explicit GET recovery", async () => {
  let loads = 0;
  const m = await mountPermissions("/dashboard/edit/A/permissions", async () => {
    loads += 1;
    return loads === 1 ? ok(permissionReceipt("B", "wrong-video")) : ok(permissionReceipt("A", "recovered"));
  });
  try {
    assert.equal(loads, 1);
    assert.match(m.container.textContent, /編集権限情報を確認できません/);
    assert.doesNotMatch(m.container.textContent, /wrong-video|private-recovered|共同編集者/);
    assert.equal(m.container.querySelector("#video-collab-perms"), null);
    assert.deepEqual([...m.container.querySelectorAll("button")].map(b => b.textContent.trim()), ["再取得"]);
    await press(m.container, "再取得");
    assert.equal(loads, 2);
    assert.match(m.container.textContent, /private-recovered/);
    assert.doesNotMatch(m.container.textContent, /wrong-video/);
    assert.equal(m.container.querySelectorAll("form").length, 0);
  } finally {
    await m.unmount();
  }
});

test("MIG-0715 U01: resource and exact privilege tuple own the committed read view", async () => {
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  const requests = [];
  const snapshots = [];
  let navigate;
  const load = options => new Promise(resolve => requests.push({ ...options, resolve }));
  function Probe() {
    navigate = useNavigate();
    const location = useLocation();
    // Observe committed DOM before passive effects can replace a stale view.
    React.useLayoutEffect(() => {
      snapshots.push({ path: location.pathname + location.search, text: container.textContent });
    }, [location.key]);
    return null;
  }
  const path = id => "/dashboard/edit/" + id + "/permissions";
  const go = async to => {
    await act(async () => { navigate(to); });
    await flush();
  };
  const complete = async (i, id, title) => {
    await act(async () => { requests[i].resolve(ok(permissionReceipt(id, title))); });
    await flush();
  };
  try {
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: [path("A")] },
        React.createElement(React.Fragment, null,
          React.createElement(Routes, null, React.createElement(Route, {
            path: "/dashboard/edit/:id/permissions",
            element: React.createElement(Permissions, { load }),
          })),
          React.createElement(Probe))));
    });
    await flush();
    assert.equal(requests.length, 1);
    await complete(0, "A", "old-A");
    assert.match(container.textContent, /private-old-A/);
    await go(path("B"));
    assert.equal(requests[0].signal.aborted, true);
    assert.doesNotMatch(snapshots.at(-1).text, /old-A/);
    assert.doesNotMatch(container.textContent, /old-A/);
    await go(path("A"));
    assert.equal(requests[1].signal.aborted, true);
    assert.equal(requests.length, 3);
    await complete(1, "B", "late-B");
    assert.doesNotMatch(container.textContent, /late-B|old-A/);
    await complete(2, "A", "new-A");
    assert.match(container.textContent, /private-new-A/);

    await go(path("A") + "?privileged=admin&privileged=event");
    assert.deepEqual(requests[3].privilegeModes, ["admin", "event"]);
    assert.doesNotMatch(snapshots.at(-1).text, /new-A/);
    await complete(3, "A", "duplicate-mode");
    assert.match(container.textContent, /private-duplicate-mode/);
    await go(path("A") + "?privileged=admin%00event");
    assert.equal(requests[3].signal.aborted, true);
    assert.deepEqual(requests[4].privilegeModes, ["admin\u0000event"]);
    assert.doesNotMatch(snapshots.at(-1).text, /duplicate-mode/);
    assert.doesNotMatch(container.textContent, /duplicate-mode/);
    await complete(4, "A", "server-fallback");
    assert.match(container.textContent, /private-server-fallback/);
    assert.equal(container.querySelectorAll("button,form").length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

test("MIG-0715 U03: authorized admin receipt renders CURRENT six management tabs with safe hrefs", async () => {
  const cases = [
    ["video-1", "https://youtu.be/abcdefghijk", "/abcdefghijk"],
    ["video-1", "//outside.example", "/video-1"],
    ["video A&1", null, "/list"],
  ];
  for (const [id, youtubeId, publicHref] of cases) {
    const encoded = encodeURIComponent(id);
    const receipt = permissionReceipt(id, "admin-video");
    receipt.privilegeMode = "admin";
    receipt.video.youtube_video_id = youtubeId;
    const calls = [];
    const m = await mountPermissions("/dashboard/edit/" + encoded + "/permissions", async options => {
      calls.push(options);
      return ok(receipt);
    });
    try {
      const nav = m.container.querySelector('nav[aria-label="作品管理メニュー"]');
      assert.ok(nav, "server-approved admin fallback also shows the menu");
      assert.ok(nav.classList.contains("fn-console-resource-tabs"));
      const links = [...nav.querySelectorAll("a")];
      assert.deepEqual(links.map(a => [a.textContent.trim(), a.getAttribute("href")]), [
        ["管理詳細", "/admin/videos/" + encoded],
        ["メンバー", "/admin/videos/" + encoded + "/members"],
        ["内容編集", "/dashboard/edit/" + encoded + "?privileged=admin"],
        ["編集権限", "/dashboard/edit/" + encoded + "/permissions?privileged=admin"],
        ["公開ページ", publicHref],
        ["監査ログ", "/admin/audit?table=videos&record=" + encoded],
      ]);
      assert.deepEqual(links.map(a => a.getAttribute("aria-current")), [null, null, null, "page", null, null]);
      assert.ok(links[3].classList.contains("fn-btn-primary"));
      assert.ok(links.filter((_, i) => i !== 3).every(a => a.classList.contains("fn-btn-ghost")));
      assert.ok(links.every(a => a.querySelector('svg[aria-hidden="true"]')));
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].privilegeModes, []);
      assert.equal(m.container.querySelectorAll("button,input,form").length, 0);
    } finally { await m.unmount(); }
  }
});

test("MIG-0715 U03: admin query does not grant menu access and denied receipts never show it", async () => {
  for (const data of [
    { ...permissionReceipt("video-1", "normal"), privilegeMode: "normal" },
    { kind: "no_access", privilegeMode: "admin" },
  ]) {
    const m = await mountPermissions("/dashboard/edit/video-1/permissions?privileged=admin", async () => ok(data));
    try {
      assert.equal(m.container.querySelector('nav[aria-label="作品管理メニュー"]'), null);
      assert.equal(m.container.querySelector('a[href^="/admin/"]'), null);
      assert.equal(m.container.querySelectorAll("button,input,form").length, 0);
    } finally { await m.unmount(); }
  }
});

test("MIG-0715 U03: admin menu retires before passive effects on resource and mode changes", async () => {
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  const requests = [];
  const commits = [];
  let navigate;
  const load = options => new Promise(resolve => requests.push({ ...options, resolve }));
  const menu = () => container.querySelector('nav[aria-label="作品管理メニュー"]');
  const path = (id, mode = "") => "/dashboard/edit/" + id + "/permissions" + mode;
  function Probe() {
    navigate = useNavigate();
    const location = useLocation();
    React.useLayoutEffect(() => {
      commits.push({ menu: Boolean(menu()), text: container.textContent });
    }, [location.key]);
    return null;
  }
  const go = async target => {
    await act(async () => { navigate(target); });
    await flush();
    assert.equal(commits.at(-1).menu, false, "no old admin menu in committed DOM");
    assert.doesNotMatch(commits.at(-1).text, /private-first-A|private-new-A/);
    assert.equal(menu(), null);
  };
  const admin = (id, title) => ({ ...permissionReceipt(id, title), privilegeMode: "admin" });
  const complete = async (i, data) => {
    await act(async () => { requests[i].resolve(ok(data)); });
    await flush();
  };
  try {
    await act(async () => root.render(React.createElement(MemoryRouter, { initialEntries: [path("A")] },
      React.createElement(React.Fragment, null,
        React.createElement(Routes, null, React.createElement(Route, {
          path: "/dashboard/edit/:id/permissions",
          element: React.createElement(Permissions, { load }),
        })),
        React.createElement(Probe)))));
    await flush();
    await complete(0, admin("A", "first-A"));
    assert.equal(menu()?.querySelector("a")?.getAttribute("href"), "/admin/videos/A");
    await go(path("B"));
    assert.equal(requests[0].signal.aborted, true);
    await go(path("A"));
    assert.equal(requests[1].signal.aborted, true);
    assert.equal(requests.length, 3);
    await complete(1, admin("B", "retired-B"));
    assert.equal(menu(), null, "obsolete successful admin receipt cannot restore menu");
    assert.doesNotMatch(container.textContent, /retired-B/);
    await complete(2, admin("A", "new-A"));
    assert.ok(menu());
    await go(path("A", "?privileged=event"));
    assert.equal(requests[2].signal.aborted, true);
    assert.deepEqual(requests[3].privilegeModes, ["event"]);
    await complete(3, { ...permissionReceipt("A", "event-A"), privilegeMode: "event" });
    assert.equal(menu(), null);
    assert.match(container.textContent, /private-event-A/);
    await go(path("A", "?privileged=admin"));
    await complete(4, { kind: "no_access", privilegeMode: "admin" });
    assert.equal(menu(), null);
    assert.match(container.textContent, /編集権限がありません/);
    assert.equal(container.querySelectorAll("button,input,form").length, 0);
  } finally { await act(async () => root.unmount()); }
});

test("MIG-0715 U03: CURRENT audit footnote retains decorative info icon on authorized views", async () => {
  for (const showCollabSection of [true, false]) {
    const receipt = { ...permissionReceipt("A", "video"), privilegeMode: "admin", showCollabSection };
    if (!showCollabSection) {
      receipt.subjects = [];
      receipt.video = { ...receipt.video, collaboration_type: "solo" };
    }
    const m = await mountPermissions("/dashboard/edit/A/permissions", async () => ok(receipt));
    try {
      const footnote = m.container.querySelector(".fn-page-footnote");
      assert.ok(footnote);
      assert.match(footnote.textContent, /監査ログは管理者向け画面で確認できます/);
      const icon = footnote.querySelector('svg[aria-hidden="true"]');
      assert.ok(icon);
      assert.equal(icon.getAttribute("width"), "12");
      assert.equal(icon.getAttribute("height"), "12");
      assert.equal(footnote.querySelector("a")?.getAttribute("href"), "/dashboard/edit/A?privileged=admin");
      assert.equal(m.container.querySelector('nav[aria-label="作品管理メニュー"]')?.querySelectorAll("a").length, 6);
      assert.equal(m.container.querySelectorAll("button,input,form").length, 0);
    } finally { await m.unmount(); }
  }
});

test("MIG-0715 U03b: authority events retire private controls before hard reload, even if navigation fails", async () => {
  const previousFetch = globalThis.fetch;
  let writes = 0;
  globalThis.fetch = async () => {
    writes++;
    return res(200, { ok: true, videoId: "A", message: "解除しました。" });
  };
  const show = persisted => {
    const event = new dom.window.Event("pageshow");
    Object.defineProperty(event, "persisted", { value: persisted });
    return event;
  };
  const activeX = () => new dom.window.Event(ACTIVE_X_CHANGED_EVENT);
  try {
    for (const event of [activeX, () => show(true)]) for (const throws of [false, true]) {
      const reloads = [], requests = [], atReload = [];
      let m;
      const load = options => new Promise(resolve => requests.push({ ...options, resolve }));
      const reload = () => {
        reloads.push("reload");
        atReload.push({
          manager: Boolean(m.container.querySelector("#video-collab-perms")),
          menu: Boolean(m.container.querySelector('nav[aria-label="作品管理メニュー"]')),
          private: /private-before|private-late/.test(m.container.textContent),
          aborted: requests.at(-1).signal.aborted,
        });
        if (throws) throw new Error("navigation denied");
      };
      m = await mountPermissions("/dashboard/edit/A/permissions?privileged=admin", load, reload, managerHostForTest);
      const complete = async (i, title) => {
        await act(async () => requests[i].resolve(ok({
          ...permissionReceipt("A", title), privilegeMode: "admin",
        })));
        await flush();
      };
      try {
        assert.equal(requests.length, 1);
        await complete(0, "before");
        assert.ok(m.container.querySelector("#video-collab-perms"));
        assert.ok(m.container.querySelector('nav[aria-label="作品管理メニュー"]'));
        assert.match(m.container.textContent, /private-before/);
        await act(async () => m.retirementEvents.dispatchEvent(show(false)));
        assert.equal(reloads.length, 0, "ordinary pageshow does not retire authority");
        assert.match(m.container.textContent, /private-before/);
        // A committed write starts a refresh; its late successful receipt
        // must not resurrect private data if hard navigation fails.
        const writesBefore = writes;
        await press(m.container, "変更");
        await press(m.container, "解除する");
        assert.equal(writes, writesBefore + 1);
        assert.equal(requests.length, 2);
        await act(async () => m.retirementEvents.dispatchEvent(event()));
        assert.deepEqual(reloads, ["reload"]);
        assert.deepEqual(atReload, [{ manager: false, menu: false, private: false, aborted: true }]);
        assert.equal(requests[1].signal.aborted, true);
        assert.match(m.container.textContent, /以前の情報と変更操作は非表示/);
        assert.doesNotMatch(m.container.textContent, /private-before/);
        assert.equal(m.container.querySelectorAll("button").length, 1);
        await complete(1, "late");
        assert.doesNotMatch(m.container.textContent, /private-late/);
        assert.equal(m.container.querySelector("#video-collab-perms"), null);
        await act(async () => {
          m.retirementEvents.dispatchEvent(activeX());
          m.retirementEvents.dispatchEvent(show(true));
        });
        assert.equal(reloads.length, 1, "one automatic reload per retired document");
        await press(m.container, "ページを再読み込み");
        assert.equal(reloads.length, 2);
        assert.deepEqual(atReload[1], atReload[0]);
        assert.equal(requests.length, 2, "no replacement read in retired scope");
        assert.equal(writes, writesBefore + 1, "no replay");
      } finally { await m.unmount(); }
      await act(async () => m.retirementEvents.dispatchEvent(activeX()));
      assert.equal(reloads.length, 2, "unmounted route cannot trigger reload");
    }
    const pending = [];
    let attempts = 0;
    const m = await mountPermissions("/dashboard/edit/A/permissions",
      options => new Promise(resolve => pending.push({ ...options, resolve })),
      () => { attempts++; throw new Error("blocked"); }, managerHostForTest);
    try {
      assert.equal(pending.length, 1);
      await act(async () => m.retirementEvents.dispatchEvent(activeX()));
      assert.equal(attempts, 1);
      assert.equal(pending[0].signal.aborted, true);
      await act(async () => pending[0].resolve(ok(permissionReceipt("A", "late-initial"))));
      await flush();
      assert.doesNotMatch(m.container.textContent, /private-late-initial/);
      assert.equal(m.container.querySelector("#video-collab-perms"), null);
      assert.equal(pending.length, 1);
    } finally { await m.unmount(); }
  } finally { globalThis.fetch = previousFetch; }
});

test("MIG-0715 U03b: document observer is idempotent and does not retain a route callback", () => {
  for (const trigger of [ACTIVE_X_CHANGED_EVENT, "pageshow"]) {
    const retirement = createPermissionDocumentRetirement();
    const events = new dom.window.EventTarget();
    let registrations = 0, notifications = 0;
    const add = events.addEventListener.bind(events);
    events.addEventListener = (...args) => { registrations++; return add(...args); };
    const unsubscribe = retirement.subscribe(() => { notifications++; });
    retirement.observe(events);
    retirement.observe(events);
    assert.equal(registrations, 2);
    const ordinary = new dom.window.Event("pageshow");
    Object.defineProperty(ordinary, "persisted", { value: false });
    events.dispatchEvent(ordinary);
    assert.equal(retirement.isRetired(), false);
    assert.equal(notifications, 0);
    unsubscribe();
    const changed = new dom.window.Event(trigger);
    if (trigger === "pageshow") Object.defineProperty(changed, "persisted", { value: true });
    events.dispatchEvent(changed);
    assert.equal(retirement.isRetired(), true);
    assert.equal(notifications, 0, "unsubscribed component is not called");
    assert.equal(retirement.claimAutomaticReload(), true);
    assert.equal(retirement.claimAutomaticReload(), false);
    retirement.observe(events);
    assert.equal(registrations, 2);
  }
});

test("MIG-0715 U03b: retirement belongs to a document, not a mounted permission route", async () => {
  const documentA = dom.window.document.implementation.createHTMLDocument("A");
  const documentB = dom.window.document.implementation.createHTMLDocument("B");
  const retirement = permissionDocumentRetirementFor(documentA);
  const fresh = permissionDocumentRetirementFor(documentB);
  const eventsA = new dom.window.EventTarget();
  const eventsB = new dom.window.EventTarget();
  assert.equal(permissionDocumentRetirementFor(documentA), retirement);
  assert.notEqual(fresh, retirement);
  assert.equal(retirement.claimAutomaticReload(), false);
  assert.equal(fresh.isRetired(), false);
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  let navigate;
  let reloads = 0;
  const requests = [];
  const load = async options => {
    requests.push(options);
    return ok({ ...permissionReceipt(options.videoId, "before-" + options.videoId), privilegeMode: "admin" });
  };
  const reload = () => { reloads++; throw new Error("blocked"); };
  function Probe() { navigate = useNavigate(); return null; }
  function App({ store, events }) {
    return React.createElement(MemoryRouter, { initialEntries: ["/dashboard/edit/A/permissions?privileged=admin"] },
      React.createElement(React.Fragment, null,
        React.createElement(Routes, null,
          React.createElement(Route, {
            path: "/dashboard/edit/:id/permissions",
            element: React.createElement(Permissions, {
              load, reload, hostAdapterForTest: managerHostForTest, retirementForTest: store,
              retirementEventsForTest: events,
            }),
          }),
          React.createElement(Route, { path: "/outside", element: React.createElement("p", null, "outside") })),
        React.createElement(Probe)));
  }
  const go = async path => { await act(async () => navigate(path)); await flush(); };
  try {
    await act(async () => root.render(React.createElement(App, { store: retirement, events: eventsA })));
    await flush();
    assert.equal(requests.length, 1);
    assert.match(container.textContent, /private-before-A/);
    assert.ok(container.querySelector("#video-collab-perms"));
    await act(async () => eventsA.dispatchEvent(new dom.window.Event(ACTIVE_X_CHANGED_EVENT)));
    await flush();
    assert.equal(reloads, 1);
    assert.equal(retirement.isRetired(), true);
    assert.equal(requests[0].signal.aborted, true);
    await go("/outside");
    assert.equal(container.textContent, "outside");
    await go("/dashboard/edit/B/permissions");
    assert.match(container.textContent, /以前の情報と変更操作は非表示/);
    assert.equal(container.querySelector("#video-collab-perms"), null);
    assert.equal(container.querySelector('nav[aria-label="作品管理メニュー"]'), null);
    assert.equal(requests.length, 1, "route remount must not issue another private GET");
    assert.equal(reloads, 1, "route remount must not retry automatically");
    await go("/dashboard/edit/A/permissions?privileged=admin");
    assert.doesNotMatch(container.textContent, /private-before/);
    await press(container, "ページを再読み込み");
    assert.equal(reloads, 2);
    assert.equal(requests.length, 1);
    assert.equal(fresh.isRetired(), false, "a different document has an independent lifetime");
    await act(async () => root.render(React.createElement(App, { key: "new-document", store: fresh, events: eventsB })));
    await flush();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].videoId, "A");
    assert.match(container.textContent, /private-before-A/);
    assert.ok(container.querySelector("#video-collab-perms"));
    assert.equal(reloads, 2);
    // No permission route is mounted during the authority transition.
    await go("/outside");
    const ordinary = new dom.window.Event("pageshow");
    Object.defineProperty(ordinary, "persisted", { value: false });
    await act(async () => eventsB.dispatchEvent(ordinary));
    assert.equal(fresh.isRetired(), false);
    const restored = new dom.window.Event("pageshow");
    Object.defineProperty(restored, "persisted", { value: true });
    await act(async () => eventsB.dispatchEvent(restored));
    assert.equal(fresh.isRetired(), true);
    assert.equal(container.textContent, "outside");
    assert.equal(reloads, 2, "document observer must not navigate an unrelated route");
    await go("/dashboard/edit/B/permissions?privileged=admin");
    assert.equal(requests.length, 2, "no private GET after an off-route authority event");
    assert.equal(reloads, 3, "first revisit performs the one automatic reload");
    assert.equal(container.querySelector("#video-collab-perms"), null);
    assert.equal(container.querySelector('nav[aria-label="作品管理メニュー"]'), null);
    assert.doesNotMatch(container.textContent, /private-before/);
  } finally { await act(async () => root.unmount()); }
});

test("MIG-0715 U03b manager remains unmounted without an explicit host adapter", async () => {
  const m = await mountPermissions(
    "/dashboard/edit/A/permissions",
    async () => ok(permissionReceipt("A", "no-host")),
  );
  try {
    assert.equal(m.container.querySelector("#video-collab-perms"), null);
    assert.equal(m.container.querySelectorAll("button,input,form").length, 0);
  } finally {
    await m.unmount();
  }
});

test("MIG-0715 U03b host mounts the manager only for a complete authorized receipt", async () => {
  const m = await mountPermissions(
    "/dashboard/edit/A/permissions",
    async () => ok(permissionReceipt("A", "host")),
    undefined,
    managerHostForTest,
  );
  try {
    assert.ok(m.container.querySelector("#video-collab-perms"));
    assert.ok([...m.container.querySelectorAll("button")].some((button) => button.textContent.includes("変更")));
  } finally {
    await m.unmount();
  }
});

test("MIG-0715 U03b post-write refresh keeps the read view visible without LOADING", async () => {
  const previousFetch = globalThis.fetch;
  let loads = 0;
  let resolveRefresh;
  const after = permissionReceipt("A", "after");
  // Hono omits a revoked hidden editor from the subject projection.
  after.subjects = after.subjects.filter(subject => subject.is_public_member === 1)
    .map(subject => ({ ...subject, can_edit: 0 }));
  const load = async () => {
    loads += 1;
    if (loads === 1) return ok(permissionReceipt("A", "before"));
    return new Promise((resolve) => { resolveRefresh = resolve; });
  };
  globalThis.fetch = async () => new Response(JSON.stringify({
    ok: true,
    videoId: "A",
    message: "解除しました。",
  }), { status: 200, headers: { "content-type": "application/json" } });
  const m = await mountPermissions("/dashboard/edit/A/permissions", load, undefined, managerHostForTest);
  try {
    assert.ok(m.container.querySelector("#video-collab-perms"));
    await press(m.container, "変更");
    await press(m.container, "解除する");
    assert.equal(loads, 2);
    assert.equal(m.container.querySelector("#video-collab-perms"), null);
    assert.match(m.container.textContent, /最新の一覧を確認しています/);
    assert.doesNotMatch(m.container.textContent, /読み込み中/);
    assert.equal(m.container.querySelectorAll("button,input,form").length, 0);

    await act(async () => { resolveRefresh(ok(after)); });
    await flush();
    assert.ok(m.container.querySelector("#video-collab-perms"));
    assert.match(m.container.textContent, /まだ作品編集に参加できる人はいません/);
    assert.equal([...m.container.querySelectorAll("button")].some((button) => button.textContent.includes("変更")), false);
  } finally {
    await m.unmount();
    globalThis.fetch = previousFetch;
  }
});

test("MIG-0715 U03b failed post-write refresh keeps only a read-only stale inventory", async () => {
  const previousFetch = globalThis.fetch;
  let loads = 0, writes = 0, resolveRetry;
  const requests = [];
  const load = async ({videoId, privilegeModes, signal}) => {
    requests.push({videoId,privilegeModes,signal});
    loads += 1;
    if (loads === 1) return ok(permissionReceipt("A", "stale"));
    if (loads <= 3) return { status: "unavailable" };
    return new Promise(resolve => { resolveRetry = resolve; });
  };
  globalThis.fetch = async () => {
    writes++;
    return new Response(JSON.stringify({ ok: true, videoId: "A", message: "解除しました。" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const m = await mountPermissions("/dashboard/edit/A/permissions", load, undefined, managerHostForTest);
  try {
    assert.ok(m.container.querySelector("#video-collab-perms"));
    await press(m.container, "変更");
    await press(m.container, "解除する");
    assert.equal(loads, 2);
    assert.equal(m.container.querySelector("#video-collab-perms"), null);
    assert.match(m.container.textContent, /最新の編集権限を取得できませんでした/);
    assert.match(m.container.textContent, /private-stale/);
    assert.doesNotMatch(m.container.textContent, /読み込み中/);
    const onlyRetry = () => {
      assert.deepEqual([...m.container.querySelectorAll("button")].map(b => b.textContent.trim()), ["再取得"]);
      assert.equal(m.container.querySelectorAll("input,form").length, 0);
      assert.equal(m.container.querySelector("#video-collab-perms"), null);
    };
    onlyRetry();
    await press(m.container, "再取得");
    assert.equal(loads, 3);
    assert.equal(writes, 1);
    assert.match(m.container.textContent, /private-stale/);
    onlyRetry();
    await press(m.container, "再取得");
    assert.equal(loads, 4);
    assert.equal(writes, 1);
    assert.match(m.container.textContent, /最新の一覧を確認しています/);
    assert.equal(m.container.querySelectorAll("button,input,form").length, 0);
    assert.equal(m.container.querySelector("#video-collab-perms"), null);
    await act(async () => resolveRetry(ok(permissionReceipt("A", "fresh"))));
    await flush();
    assert.match(m.container.textContent, /private-fresh/);
    assert.doesNotMatch(m.container.textContent, /private-stale/);
    assert.ok(m.container.querySelector("#video-collab-perms"));
    assert.equal(loads, 4);
    assert.equal(writes, 1);
    assert.deepEqual(requests.map(({videoId,privilegeModes})=>[videoId,privilegeModes]),Array(4).fill(["A",[]]));
  } finally {
    await m.unmount();
    globalThis.fetch = previousFetch;
  }
});


test("MIG-0715 U03b invalid post-write receipt evicts stale private data and retries only GET", async () => {
  const previousFetch = globalThis.fetch;
  let loads = 0;
  let writes = 0;
  const load = async () => {
    loads += 1;
    if (loads === 1) return ok(permissionReceipt("A", "stale"));
    if (loads === 2) return { status: "invalid" };
    return ok(permissionReceipt("A", "fresh"));
  };
  globalThis.fetch = async () => {
    writes += 1;
    return new Response(JSON.stringify({ ok: true, videoId: "A", message: "解除しました。" }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const m = await mountPermissions("/dashboard/edit/A/permissions", load, undefined, managerHostForTest);
  try {
    assert.ok(m.container.querySelector("#video-collab-perms"));
    await press(m.container, "変更");
    await press(m.container, "解除する");
    assert.equal(loads, 2);
    assert.equal(writes, 1);
    assert.match(m.container.textContent, /編集権限情報を確認できません/);
    assert.doesNotMatch(m.container.textContent, /private-stale/);
    assert.equal(m.container.querySelector("#video-collab-perms"), null);
    assert.deepEqual([...m.container.querySelectorAll("button")].map(b => b.textContent.trim()), ["再取得"]);
    await press(m.container, "再取得");
    assert.equal(loads, 3);
    assert.equal(writes, 1, "recovery must never replay the previous mutation");
    assert.match(m.container.textContent, /private-fresh/);
    assert.doesNotMatch(m.container.textContent, /private-stale/);
    assert.ok(m.container.querySelector("#video-collab-perms"));
  } finally {
    await m.unmount();
    globalThis.fetch = previousFetch;
  }
});


test("MIG-0715: exact video resource boundary applies to GET, provisional PUT and batch POST", async () => {
  const denied = { kind: "no_access", privilegeMode: "normal" };
  for (const videoId of ["", ".", "..", "\ud800", "\udfff", "a\ud800b", "\udc00a"]) {
    let fetches = 0;
    const fetchFn = async () => { fetches++; throw Error("unexpected request"); };
    assert.equal(encodeCollaboratorVideoId(videoId), null);
    assert.deepEqual(await getEditPermissions({ videoId, privilegeModes: [], fetchFn }), { status: "invalid" });
    const put = await upsertVideoCollaborator({
      videoId, xUserId: "valid", displayName: "A", canEdit: true, notify: false,
    }, fetchFn);
    const post = await applyVideoCollaboratorPermissionsBatch({
      videoId, notify: false, intents: [{ x_user_id: "valid", display_name: "A", intent: "on" }],
    }, fetchFn);
    for (const result of [put, post]) {
      assert.equal(result.status, "invalid");
      assert.match(result.message, /変更を送信していません/);
    }
    assert.equal(fetches, 0);
  }
  for (const videoId of ["v", "video A/1", "日本語😀", "a?b#c", "a%2Fb", "%2e", "...", " a ", "a\\b"]) {
    const encoded = encodeURIComponent(videoId);
    assert.equal(encodeCollaboratorVideoId(videoId), encoded);
    assert.equal(decodeURIComponent(encoded), videoId);
    const reads = [];
    assert.deepEqual(await getEditPermissions({
      videoId, privilegeModes: ["event", "admin"],
      fetchFn: async (url, init) => { reads.push([url, init.redirect]); return res(200, denied); },
    }), ok(denied));
    assert.deepEqual(reads, [["/api/personal/edit/" + encoded + "/permissions?privileged=event&privileged=admin", "manual"]]);
    const writes = [];
    const fetchFn = async (url, init) => {
      writes.push([url, init.method, init.redirect, JSON.parse(init.body)]);
      return writeResponse(200, { ok: true, videoId });
    };
    assert.equal((await upsertVideoCollaborator({
      videoId, xUserId: "@Valid", displayName: "A", canEdit: true, notify: false,
    }, fetchFn)).status, "ok");
    assert.equal((await applyVideoCollaboratorPermissionsBatch({
      videoId, notify: false, intents: [{ x_user_id: "@Valid", display_name: "A", intent: "off" }],
    }, fetchFn)).status, "ok");
    assert.deepEqual(writes, [
      ["/api/videos/" + encoded + "/collaborators/valid", "PUT", "error", { display_name: "A", can_edit: true, notify: false }],
      ["/api/videos/" + encoded + "/collaborators/batch", "POST", "error", { notify: false, intents: [{ x_user_id: "valid", display_name: "A", intent: "off" }] }],
    ]);
    for (const [path] of writes) {
      assert.equal(new URL(path, "https://flamenode.invalid").pathname, path);
    }
  }
});

test("MIG-0715: a redirect or followed redirect cannot acknowledge a collaborator write", async () => {
  for (const call of [
    fetchFn => upsertVideoCollaborator({ videoId: "v", xUserId: "valid", displayName: "A", canEdit: true, notify: false }, fetchFn),
    fetchFn => applyVideoCollaboratorPermissionsBatch({ videoId: "v", notify: false, intents: [{ x_user_id: "valid", display_name: "A", intent: "on" }] }, fetchFn),
  ]) {
    for (const [status, redirected] of [[200, true], [401, true], [302, false], [307, false], [308, false]]) {
      let requests = 0, bodyReads = 0;
      const result = await call(async (_url, init) => {
        requests++;
        assert.equal(init.redirect, "error");
        return { status, redirected, ok: status === 200,
          json: async () => { bodyReads++; return { ok: true }; } };
      });
      assert.deepEqual(result, { status: "unavailable" });
      assert.equal(requests, 1);
      assert.equal(bodyReads, 0);
    }
    let requests = 0;
    assert.deepEqual(await call(async (_url, init) => {
      requests++;
      assert.equal(init.redirect, "error");
      throw Error("redirect refused");
    }), { status: "unavailable" });
    assert.equal(requests, 1);
    assert.deepEqual(await call(async (_url, init) => {
      assert.equal(init.redirect, "error");
      return writeResponse(403, { ok: false, message: "denied" });
    }), { status: "forbidden", message: "denied" });
    assert.deepEqual(await call(async () => writeResponse(401, { ok: false })), { status: "anonymous" });
  }
});


test("MIG-0715: 5xx collaborator receipts are unknown even with a denial envelope", async () => {
  for (const call of [
    fetchFn => upsertVideoCollaborator({ videoId: "v", xUserId: "valid", displayName: "A", canEdit: true, notify: false }, fetchFn),
    fetchFn => applyVideoCollaboratorPermissionsBatch({ videoId: "v", notify: false, intents: [{ x_user_id: "valid", display_name: "A", intent: "off" }] }, fetchFn),
  ]) {
    for (const status of [500, 502, 503, 504, 599]) {
      for (const envelope of [{ ok: false, message: "not confirmed" }, { ok: true }]) {
        let requests = 0, bodyReads = 0;
        const result = await call(async (_url, init) => {
          requests++;
          assert.equal(init.redirect, "error");
          return { status, redirected: false, ok: false,
            json: async () => { bodyReads++; return envelope; } };
        });
        assert.deepEqual(result, { status: "unavailable" });
        assert.equal(requests, 1);
        assert.equal(bodyReads, 0, "5xx cannot acknowledge a write");
      }
    }
    for (const status of [400, 403, 404, 409, 422]) {
      const denial = { ok: false, message: "explicit denial" };
      const expected = status === 403
        ? { status: "forbidden", message: denial.message }
        : status === 404
          ? { status: "not_found", message: denial.message }
          : { status: "ok", data: denial };
      assert.deepEqual(await call(async () => writeResponse(status, denial)), expected);
    }
    assert.deepEqual(await call(async () => writeResponse(401, { ok: false })), { status: "anonymous" });
    assert.deepEqual(await call(async () => writeResponse(200, { ok: true, videoId: "v" })), { status: "ok", data: { ok: true, videoId: "v" } });
  }
});

test("MIG-0715 U04 candidate: only exact-resource final collaborator acknowledgements can settle success", async () => {
  for (const call of [
    fetchFn => upsertVideoCollaborator({ videoId: "v", xUserId: "valid", displayName: "A", canEdit: true, notify: false }, fetchFn),
    fetchFn => applyVideoCollaboratorPermissionsBatch({ videoId: "v", notify: false, intents: [{ x_user_id: "valid", display_name: "A", intent: "off" }] }, fetchFn),
  ]) {
    for (const videoId of [undefined, null, 1, "", "other", " v", "v "]) {
      assert.deepEqual(await call(async () => writeResponse(200, { ok: true, videoId })), { status: "unavailable" });
    }
    for (const meta of [
      ...Array.from({ length: 99 }, (_, i) => ({ status: 201 + i, ok: true })),
      { status: 0, ok: false }, { status: 199, ok: false },
      { status: 200.5, ok: true }, { status: "200", ok: true },
      { status: 600, ok: false }, { status: 200, ok: false },
      { status: 403, ok: true }, { status: 200, ok: true, type: "opaque" },
      { status: 200, ok: true, type: "opaqueredirect" },
      { status: 200, ok: true, type: "error" },
    ]) {
      for (const ok of [true, false]) {
        let requests = 0, reads = 0;
        assert.deepEqual(await call(async (_url, init) => {
          requests++;
          assert.equal(init.redirect, "error");
          return { ...meta, json: async () => { reads++; return { ok, videoId: "v" }; } };
        }), { status: "unavailable" });
        assert.equal(requests, 1);
        assert.equal(reads, 0);
      }
    }
    for (const body of [
      { ok: false }, { ok: false, message: "not confirmed" },
      { ok: false, videoId: "v", message: "not confirmed" },
    ]) {
      let requests = 0, reads = 0;
      assert.deepEqual(await call(async (_url, init) => {
        requests++;
        assert.equal(init.redirect, "error");
        return { status: 200, ok: true, redirected: false,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => { reads++; return body; } };
      }), { status: "unavailable" });
      assert.equal(requests, 1);
      assert.equal(reads, 1, "parse the contradictory receipt once");
    }
    // Even complete-looking JSON with Content-Range cannot acknowledge a write.
    for (const range of ["bytes 0-9/10", "bytes 0-9/100", "bytes */100", "", "unexpected"]) {
      for (const ok of [true, false]) {
        let requests = 0, reads = 0;
        assert.deepEqual(await call(async (_url, init) => {
          requests++;
          assert.equal(init.redirect, "error");
          return { status: 200, ok: true, redirected: false,
            headers: new Headers({ "content-type": "application/json", "Content-Range": range }),
            json: async () => { reads++; return { ok, videoId: "v" }; } };
        }), { status: "unavailable" });
        assert.equal(requests, 1);
        assert.equal(reads, 0);
      }
    }
    // Restore the earlier reviewed MIME check without changing 4xx/401 mapping.
    for (const mime of [null, "text/plain", "text/html", "application/jsonp", "application/problem+json"]) {
      let requests = 0, reads = 0;
      assert.deepEqual(await call(async (_url, init) => {
        requests++;
        assert.equal(init.redirect, "error");
        return { status: 200, ok: true, redirected: false,
          headers: { get: name => name === "content-type" ? mime : null },
          json: async () => { reads++; return { ok: true, videoId: "v" }; } };
      }), { status: "unavailable" });
      assert.equal(requests, 1);
      assert.equal(reads, 0);
    }
    for (const mime of ["application/json", "Application/JSON; charset=utf-8", "application/json ; charset=utf-8"]) {
      const body = { ok: true, videoId: "v", unchanged: 1 };
      let reads = 0;
      assert.deepEqual(await call(async () => ({
        status: 200, ok: true, redirected: false, headers: { get: name => name === "content-type" ? mime : null },
        json: async () => { reads++; return body; },
      })), { status: "ok", data: body });
      assert.equal(reads, 1);
    }
    const success = { ok: true, videoId: "v", unchanged: 1 };
    assert.deepEqual(await call(async () => writeResponse(200, success)), { status: "ok", data: success });
    assert.deepEqual(await call(async () => writeResponse(403, { ok: false, message: "denied" })),
      { status: "forbidden", message: "denied" });
  }
});

test("MIG-0715 U02: success summary must account for only the submitted grant/revoke intents", async () => {
  const a = { x_user_id: "alias_a", display_name: "A", intent: "on" };
  const b = { x_user_id: "alias_b", display_name: "B", intent: "off" };
  const v = { ok: true, videoId: "v" };
  const label = "Different name @canonical_a", offLabel = "B @canonical_b";
  const scenarios = [
    [true, fetchFn => upsertVideoCollaborator({videoId:"v",xUserId:"alias_a",displayName:"A",canEdit:true,notify:false},fetchFn),
      [{granted:[label],revoked:[],unchanged:0}, {granted:[],revoked:[],unchanged:1}, {granted:[label]}, {}, {unchanged:1}],
      [{revoked:[offLabel]}, {granted:[label,label]}, {unchanged:2}, {granted:[],revoked:[],unchanged:0},
       {granted:[label],unchanged:1}, {granted:[label],revoked:[offLabel],unchanged:0}]],
    [false, fetchFn => upsertVideoCollaborator({videoId:"v",xUserId:"alias_b",displayName:"B",canEdit:false,notify:false},fetchFn),
      [{granted:[],revoked:[offLabel],unchanged:0},{granted:[],revoked:[],unchanged:1},{revoked:[offLabel]},{}],
      [{granted:[label]}, {revoked:[offLabel,offLabel]}, {unchanged:2}, {granted:[],revoked:[],unchanged:0},
       {revoked:[offLabel],unchanged:1}]],
    ["batch", fetchFn => applyVideoCollaboratorPermissionsBatch({videoId:"v",notify:false,intents:[a,b]},fetchFn),
      [{granted:[label],revoked:[offLabel],unchanged:0},{granted:[],revoked:[],unchanged:2},
       {granted:[label],revoked:[],unchanged:1},{revoked:[offLabel],unchanged:1},{}],
      [{granted:[label,label]}, {revoked:[offLabel,offLabel]}, {unchanged:3},
       {granted:[label],revoked:[],unchanged:0},{granted:[label],revoked:[offLabel],unchanged:1},
       {granted:[label],unchanged:2}]],
  ];
  for(const [kind,call,valid,invalid] of scenarios) {
    for(const [cases,accepted] of [[valid,true],[invalid,false]]) {
      for(const summary of cases) {
        let requests=0;
        const body={...v,...summary};
        const actual=await call(async(_url,init)=>{
          requests++; assert.equal(init.redirect,"error");
          return writeResponse(200,body);
        });
        assert.deepEqual(actual,accepted?{status:"ok",data:body}:{status:"unavailable"},String(kind));
        assert.equal(requests,1);
      }
    }
    const denied={ok:false,message:"explicit denial"};
    assert.deepEqual(await call(async()=>writeResponse(409,denied)),{status:"ok",data:denied});
  }
  // A server-resolved alias is not a reason to reject a genuine label.
  // The response budget must remain tied to the already serialized batch.
  const input={videoId:"v",notify:false,intents:[{...a},{...b}]};
  const actual=await applyVideoCollaboratorPermissionsBatch(input,async(_url,init)=>{
    assert.deepEqual(JSON.parse(init.body).intents,[a,b]);
    input.intents[0].intent="off";input.intents.push({...b});
    return writeResponse(200,{...v,granted:[label],revoked:[offLabel],unchanged:0});
  });
  assert.equal(actual.status,"ok");
  for(const size of [99,100]){
    const intents=Array.from({length:size},(_,i)=>({x_user_id:"person"+i,display_name:"P",intent:i%2?"on":"off"}));
    const result=await applyVideoCollaboratorPermissionsBatch({videoId:"v",notify:false,intents},
      async()=>writeResponse(200,{...v,granted:[],revoked:[],unchanged:size}));
    assert.equal(result.status,"ok");
  }
});

test("MIG-0715: the read scope key preserves the exact ordered query and opaque authority", () => {
  const scopes = [
    ["A", [], undefined], ["A", [], ""], ["A", [], "epoch"],
    ["A", [], "epoch\u0000"], ["A", ["admin", "event"], "epoch"],
    ["A", ["event", "admin"], "epoch"], ["A", ["admin\u0000event"], "epoch"],
    ["A", ["admin", "admin"], "epoch"], ["A", ["admin"], "epoch"],
    ["B", [], "epoch"], ["A", [], " epoch "], ["A", [], "😀"],
  ];
  const keys = scopes.map(args => permissionsReadScopeKey(...args));
  assert.equal(new Set(keys).size, scopes.length);
  assert.equal(permissionsReadScopeKey("A", ["admin"], "epoch"),
    permissionsReadScopeKey("A", ["admin"], "epoch"));
});

test("MIG-0715: an authority generation change retires private receipts before passive effects", async () => {
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  const requests = [], commits = [];
  let writes = 0;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    writes++;
    return res(200, { ok: true, videoId: "A", message: "解除しました。" });
  };
  const load = options => new Promise(resolve => requests.push({ ...options, resolve }));
  const host = authorityKey => ({ ...managerHostForTest, authorityKey });
  const admin = title => ({ ...permissionReceipt("A", title), privilegeMode: "admin" });
  const menu = () => container.querySelector('nav[aria-label="作品管理メニュー"]');
  const manager = () => container.querySelector("#video-collab-perms");
  const reload = () => {};
  function Probe({ epoch }) {
    React.useLayoutEffect(() => {
      commits.push({ epoch, text: container.textContent, menu: Boolean(menu()), manager: Boolean(manager()) });
    }, [epoch]);
    return null;
  }
  const render = async adapter => {
    await act(async () => {
      root.render(React.createElement(MemoryRouter, { initialEntries: ["/dashboard/edit/A/permissions?privileged=admin"] },
        React.createElement(React.Fragment, null,
          React.createElement(Routes, null, React.createElement(Route, {
            path: "/dashboard/edit/:id/permissions",
            element: React.createElement(Permissions, { load, reload, hostAdapterForTest: adapter }),
          })),
          React.createElement(Probe, { epoch: adapter?.authorityKey }))));
    });
    await flush();
  };
  const complete = async (i, data) => {
    await act(async () => { requests[i].resolve(data); });
    await flush();
  };
  const retired = pattern => {
    assert.equal(commits.at(-1).menu, false, "no old admin tab in the authority-change commit");
    assert.equal(commits.at(-1).manager, false, "no old write controls in the authority-change commit");
    assert.doesNotMatch(commits.at(-1).text, pattern);
    assert.doesNotMatch(container.textContent, pattern);
    assert.equal(manager(), null);
  };
  try {
    await render(host("epoch-A"));
    assert.equal(requests.length, 1);
    await complete(0, ok(admin("old-A")));
    assert.ok(manager());
    assert.ok(menu());
    assert.match(container.textContent, /private-old-A/);
    // Object identity is not the authority generation.
    await render(host("epoch-A"));
    assert.equal(requests.length, 1);
    assert.match(container.textContent, /private-old-A/);
    // Start an ordinary post-write GET that deliberately ignores AbortSignal.
    await press(container, "変更");
    await press(container, "解除する");
    assert.equal(writes, 1);
    assert.equal(requests.length, 2);
    assert.match(container.textContent, /private-old-A/);
    assert.equal(manager(), null);
    await render(host("epoch-B"));
    assert.equal(requests.length, 3);
    assert.equal(requests[1].signal.aborted, true);
    retired(/private-old-A/);
    await complete(1, ok(admin("late-A-refresh")));
    assert.doesNotMatch(container.textContent, /private-late-A-refresh/);
    // A -> B -> A must not resurrect the first A read or B's late response.
    await render(host("epoch-A"));
    assert.equal(requests.length, 4);
    assert.equal(requests[2].signal.aborted, true);
    retired(/private-old-A|private-late-A-refresh/);
    await complete(2, ok(admin("late-B")));
    assert.doesNotMatch(container.textContent, /private-late-B/);
    await complete(3, ok(admin("fresh-A")));
    assert.ok(manager());
    assert.ok(menu());
    assert.match(container.textContent, /private-fresh-A/);
    // Removal of the host also retires the read. A failed GET cannot keep
    // the old snapshot read-only because the authority has changed.
    await render(undefined);
    assert.equal(requests.length, 5);
    retired(/private-fresh-A/);
    await complete(4, { status: "unavailable" });
    assert.doesNotMatch(container.textContent, /private-fresh-A/);
    assert.equal(manager(), null);
    await render(host("epoch-C"));
    assert.equal(requests.length, 6);
    await complete(5, ok({ kind: "no_access", privilegeMode: "normal" }));
    assert.match(container.textContent, /編集権限がありません/);
    assert.equal(menu(), null);
    assert.equal(manager(), null);
    for (const request of requests) {
      assert.equal(request.videoId, "A");
      assert.deepEqual(request.privilegeModes, ["admin"]);
      assert.equal(Object.hasOwn(request, "authorityKey"), false);
    }
    assert.equal(writes, 1, "authority refresh never replays a mutation");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
  }
});

test("MIG-0715 U01: GET enforces producer list bounds and subject identity invariants", async () => {
  const base = permissionReceipt("A", "bounded");
  const subject = base.subjects[0];
  const member = { x_user_id: "coauthor", display_name: "Public", role: null, can_edit: 0 };
  const many = n => Array.from({ length: n }, (_, i) => ({ ...subject, x_user_id: "x" + i }));
  const solo = { ...base, video: { ...base.video, collaboration_type: "solo" } };
  const personal = { ...solo, showCollabSection: false, subjects: [], publicMembers: [], truncated: false };
  const valid = [
    base, personal, { kind: "no_access", privilegeMode: "event" },
    { ...base, subjects: [], publicMembers: [] },
    { ...base, subjects: many(100), publicMembers: Array(100).fill(member) },
    { ...base, subjects: many(100), publicMembers: Array(100).fill(member), truncated: true },
    { ...base, publicMembers: [member, member, { ...member, x_user_id: null }, { ...member, can_edit: 7 }] },
    { ...base, subjects: [{ ...subject, x_user_id: "legacy/handle" }, { ...subject, x_user_id: " foo" }] },
    { ...base, subjects: [{ ...subject, x_user_id: " @foo", has_discord_link: true, can_notify: true }] },
    { ...base, subjects: [{ ...subject, has_discord_link: true, can_notify: false }] },
    { ...base, subjects: [{ ...subject, can_edit: 0, is_public_member: 1 }] },
    solo, { ...solo, subjects: [], truncated: true },
  ];
  const invalid = [
    { ...base, subjects: many(101) }, { ...base, subjects: many(101), truncated: true },
    { ...base, publicMembers: Array(101).fill(member) }, { ...base, publicMembers: Array(101).fill(member), truncated: true },
    { ...base, subjects: [subject, subject] },
    { ...base, subjects: [subject, { ...subject, display_name: "other", can_edit: 0, is_public_member: 1 }] },
    { ...base, subjects: [{ ...subject, x_user_id: "" }] },
    { ...base, subjects: [{ ...subject, x_user_id: "CoAuthor" }] },
    { ...base, subjects: [subject, { ...subject, x_user_id: "@coauthor" }] },
    { ...base, subjects: [{ ...subject, x_user_id: "coauthor " }] },
    { ...base, subjects: [{ ...subject, x_user_id: " " }] },
    { ...base, subjects: [{ ...subject, can_notify: true, has_discord_link: false }] },
    { ...base, subjects: [{ ...subject, user_id: "unexpected-auth-user" }] },
    { ...base, subjects: [{ ...subject, can_edit: 2 }] },
    { ...base, subjects: [{ ...subject, can_edit: -1 }] },
    { ...base, subjects: [{ ...subject, is_public_member: 2 }] },
    { ...base, subjects: [{ ...subject, can_edit: 0, is_public_member: 0 }] },
    { ...personal, subjects: [subject] },
    { ...personal, publicMembers: [member] },
    { ...personal, truncated: true },
    { ...base, showCollabSection: false, subjects: [] },
    { ...solo, subjects: [], truncated: false },
    { ...base, video: { ...base.video, id: "B" } },
  ];
  for (const [cases, expected] of [[valid, "ok"], [invalid, "invalid"]]) {
    for (const data of cases) {
      let calls = 0;
      const result = await getEditPermissions({
        videoId: "A", privilegeModes: [],
        fetchFn: async (path, init) => {
          calls++;
          assert.equal(path, "/api/personal/edit/A/permissions");
          assert.equal(init.redirect, "manual");
          return res(200, data);
        },
      });
      assert.equal(result.status, expected);
      assert.equal(calls, 1);
      if (expected === "ok") assert.deepEqual(result.data, data);
      else assert.deepEqual(result, { status: "invalid" });
    }
  }
});


test("MIG-0715 U01: subject projection preserves legacy producer values without accepting impossible receipts", () => {
  const base = permissionReceipt("A", "projection");
  const subject = base.subjects[0];
  const values = [
    ["coauthor",true],["x_1",true],["legacy/handle",true],["日本語",true],
    [" foo",true],[" @foo",true],["a b",true],["é",true],["a\u0000b",true],
    ["",false],[" ",false],["COAUTHOR",false],["@coauthor",false],["@@coauthor",false],
    ["coauthor ",false],[" coauthor\t",false],["É",false],["A b",false],
  ];
  for (const [x_user_id,valid] of values) for (const has_discord_link of [false,true]) {
    for (const can_notify of [false,true]) for (const user_id of [null,"unexpected-auth-user"]) {
      for (const truncated of [false,true]) {
        const data={...base,truncated,subjects:[{...subject,x_user_id,has_discord_link,can_notify,user_id}]};
        const expected=valid && user_id===null && (!can_notify||has_discord_link);
        assert.equal(validEditPermissionsReceipt(data,"A",[]),expected);
        assert.equal(data.subjects[0].x_user_id,x_user_id);
      }
    }
  }
});

test("MIG-0715 U03b: contradictory list refresh evicts old permission data and recovers only by GET", async () => {
  const previousFetch = globalThis.fetch;
  let loads = 0, writes = 0;
  const before = permissionReceipt("A", "old");
  const fresh = permissionReceipt("A", "recovered");
  const row = before.subjects[0];
  const broken = [
    { ...before, subjects: [row, row] },
    { ...before, publicMembers: Array.from({ length: 101 }, (_, i) => ({
      x_user_id: "member" + i, display_name: "Member", role: null, can_edit: 0,
    })) },
    { ...before, showCollabSection: false },
    { ...before, subjects: [row, { ...row, x_user_id: "COAUTHOR" }] },
    { ...before, subjects: [{ ...row, can_notify: true, has_discord_link: false }] },
  ];
  const load = async () => {
    loads++;
    return ok(loads === 1 ? before : loads <= broken.length + 1 ? broken[loads - 2] : fresh);
  };
  globalThis.fetch = async () => {
    writes++;
    return res(200, { ok: true, videoId: "A", message: "解除しました。" });
  };
  const m = await mountPermissions("/dashboard/edit/A/permissions", load, undefined, managerHostForTest);
  try {
    assert.ok(m.container.querySelector("#video-collab-perms"));
    await press(m.container, "変更");
    await press(m.container, "解除する");
    for (let i = 0; i < broken.length; i++) {
      assert.equal(loads, i + 2);
      assert.equal(writes, 1);
      assert.match(m.container.textContent, /編集権限情報を確認できません/);
      assert.doesNotMatch(m.container.textContent, /private-old|private-recovered/);
      assert.equal(m.container.querySelector("#video-collab-perms"), null);
      assert.deepEqual([...m.container.querySelectorAll("button")].map(b => b.textContent.trim()), ["再取得"]);
      await press(m.container, "再取得");
    }
    assert.equal(loads, broken.length + 2);
    assert.equal(writes, 1);
    assert.match(m.container.textContent, /private-recovered/);
    assert.ok(m.container.querySelector("#video-collab-perms"));
  } finally {
    await m.unmount();
    globalThis.fetch = previousFetch;
  }
});

test("MIG-0715 U01: private permission receipts cannot switch an explicit privilege mode", async () => {
  for (const [modes, allowed] of [
    [[], ["normal", "admin", "event"]],
    [[""], ["normal", "admin", "event"]],
    [["  "], ["normal", "admin", "event"]],
    [["admin", "event"], ["normal", "admin", "event"]],
    [["admin", "admin"], ["normal", "admin", "event"]],
    [["admin"], ["normal", "admin"]],
    [["  admin  "], ["normal", "admin"]],
    [["event"], ["normal", "event"]],
    [["\tevent\n"], ["normal", "event"]],
    [["normal"], ["normal"]],
    [["unknown"], ["normal"]],
    [["ADMIN"], ["normal"]],
    [["admin\u0000event"], ["normal"]],
  ]) {
    for (const privilegeMode of ["normal", "admin", "event"]) {
      for (const kind of ["ok", "no_access"]) {
        const data = kind === "ok" ? { ...permissionReceipt("A", "mode"), privilegeMode }
          : { kind, privilegeMode };
        let calls = 0;
        const result = await getEditPermissions({
          videoId: "A", privilegeModes: modes,
          fetchFn: async (path, init) => {
            calls++;
            assert.equal(init.redirect, "manual");
            return res(200, data);
          },
        });
        assert.equal(calls, 1);
        assert.deepEqual(result, allowed.includes(privilegeMode) ? ok(data) : { status: "invalid" });
      }
    }
  }
});

test("MIG-0715 U01: permission response validation uses the exact privilege tuple dispatched before awaiting", async () => {
  const cases = [
    { requested: ["admin"], mutated: ["event"], response: "event", expected: "invalid" },
    { requested: ["event"], mutated: ["admin"], response: "admin", expected: "invalid" },
    { requested: ["admin", "event"], mutated: ["admin"], response: "event", expected: "ok" },
    { requested: ["admin", "admin"], mutated: ["event"], response: "event", expected: "ok" },
  ];
  for (const scenario of cases) {
    const modes = [...scenario.requested];
    const body = { ...permissionReceipt("A", "bound-mode"), privilegeMode: scenario.response };
    let calls = 0;
    const result = await getEditPermissions({
      videoId: "A",
      privilegeModes: modes,
      fetchFn: async (path, init) => {
        calls++;
        const expectedQuery = scenario.requested.map(mode => "privileged=" + encodeURIComponent(mode)).join("&");
        assert.equal(path, "/api/personal/edit/A/permissions" + (expectedQuery ? "?" + expectedQuery : ""));
        assert.equal(init.redirect, "manual");
        modes.splice(0, modes.length, ...scenario.mutated);
        return res(200, body);
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(result, scenario.expected === "ok" ? ok(body) : { status: "invalid" });
  }
});

test("MIG-0715 U03b: wrong explicit mode on refresh retires private inventory and write controls", async () => {
  const previousFetch = globalThis.fetch;
  let loads = 0, writes = 0;
  const before = { ...permissionReceipt("A", "old-admin"), privilegeMode: "admin" };
  const wrong = { ...permissionReceipt("A", "wrong-event"), privilegeMode: "event" };
  const fresh = { ...permissionReceipt("A", "fresh-admin"), privilegeMode: "admin" };
  globalThis.fetch = async () => {
    writes++;
    return res(200, { ok: true, videoId: "A", message: "解除しました。" });
  };
  const m = await mountPermissions("/dashboard/edit/A/permissions?privileged=admin", async () => {
    loads++;
    return ok(loads === 1 ? before : loads === 2 ? wrong : fresh);
  }, undefined, managerHostForTest);
  try {
    assert.ok(m.container.querySelector("#video-collab-perms"));
    await press(m.container, "変更");
    await press(m.container, "解除する");
    assert.equal(writes, 1);
    assert.equal(loads, 2);
    assert.match(m.container.textContent, /編集権限情報を確認できません/);
    assert.doesNotMatch(m.container.textContent, /private-old-admin|private-wrong-event/);
    assert.equal(m.container.querySelector("#video-collab-perms"), null);
    assert.equal(m.container.querySelector('nav[aria-label="作品管理メニュー"]'), null);
    await press(m.container, "再取得");
    assert.equal(loads, 3);
    assert.equal(writes, 1);
    assert.match(m.container.textContent, /private-fresh-admin/);
    assert.ok(m.container.querySelector("#video-collab-perms"));
  } finally {
    await m.unmount();
    globalThis.fetch = previousFetch;
  }
});

test("MIG-0715 SA-082/084: only complete JSON 4xx receipts establish a definite denial", async () => {
  for (const call of [
    fn => upsertVideoCollaborator({videoId:"v",xUserId:"valid",displayName:"A",canEdit:true,notify:false},fn),
    fn => applyVideoCollaboratorPermissionsBatch({videoId:"v",notify:false,intents:[{x_user_id:"valid",display_name:"A",intent:"off"}]},fn),
  ]) {
    for (const status of [400,403,404,409,422,429]) {
      for (const [mime, range, valid] of [
        ["application/json",null,true],
        ["Application/JSON; charset=utf-8",null,true],
        [null,null,false],
        ["text/html",null,false],
        ["text/plain",null,false],
        ["application/problem+json",null,false],
        ["application/json","",false],
        ["application/json","bytes 0-9/10",false],
        ["application/json","bytes */100",false],
      ]) {
        let requests=0,reads=0;
        const denial={ok:false,message:"explicit denial"};
        const result=await call(async(_path,init)=>{
          requests++;
          assert.equal(init.redirect,"error");
          const headers=new Headers();
          if(mime!==null)headers.set("content-type",mime);
          if(range!==null)headers.set("content-range",range);
          return {status,ok:false,redirected:false,type:"basic",headers,
            json:async()=>{reads++;return denial}};
        });
        const expected=!valid?{status:"unavailable"}:status===403?{status:"forbidden",message:denial.message}:status===404?{status:"not_found",message:denial.message}:{status:"ok",data:denial};
        assert.deepEqual(result,expected);
        assert.equal(requests,1);
        assert.equal(reads,valid?1:0,"invalid denial must not consume a body or allow resubmission");
      }
    }
    let reads=0;
    assert.deepEqual(await call(async()=>({status:401,ok:false,redirected:false,type:"basic",
      headers:new Headers({"content-type":"text/html","content-range":"bytes */100"}),
      json:async()=>{reads++;throw Error("do not read a 401 body")}})),{status:"anonymous"});
    assert.equal(reads,0);
  }
});

test("MIG-0715 SA-082/084: final JSON body timeout is unknown and settled bodies clear the timer", async () => {
  for (const call of [
    (fn, ms) => upsertVideoCollaborator({videoId:"v",xUserId:"valid",displayName:"A",canEdit:true,notify:false},fn,ms),
    (fn, ms) => applyVideoCollaboratorPermissionsBatch({videoId:"v",notify:false,intents:[{x_user_id:"valid",display_name:"A",intent:"off"}]},fn,ms),
  ]) {
    for (const status of [200,403,409]) {
      let requests=0,reads=0,signal;
      const result=await call(async(_path,init)=>{
        requests++;signal=init.signal;
        return {status,ok:status===200,redirected:false,type:"basic",
          headers:new Headers({"content-type":"application/json"}),
          json:()=>{reads++;return new Promise(()=>{});}};
      },5);
      assert.deepEqual(result,{status:"unavailable"});
      assert.equal(requests,1,"a stalled write is not replayed");
      assert.equal(reads,1);
      assert.ok(signal instanceof AbortSignal);
      assert.equal(signal.aborted,true);
    }
    const settledSignals=[];
    for (const [status,body,expected] of [
      [200,{ok:true,videoId:"v"},{status:"ok",data:{ok:true,videoId:"v"}}],
      [409,{ok:false,message:"denied"},{status:"ok",data:{ok:false,message:"denied"}}],
      [200,undefined,{status:"unavailable"}],
      [401,undefined,{status:"anonymous"}],
    ]) {
      let requests=0,reads=0;
      const result=await call(async(_path,init)=>{
        requests++;settledSignals.push(init.signal);
        return {status,ok:status===200,redirected:false,type:"basic",
          headers:new Headers({"content-type":"application/json"}),
          json:async()=>{reads++;if(body===undefined)throw Error("bad JSON");return body;}};
      },50);
      assert.deepEqual(result,expected);
      assert.equal(requests,1);
      assert.equal(reads,status===401?0:1);
      assert.equal(settledSignals.at(-1).aborted,false);
    }
    await new Promise(resolve=>setTimeout(resolve,60));
    for (const signal of settledSignals) assert.equal(signal.aborted,false,"settled or header-only response must not abort later");
  }
});

test("MIG-0715 SA-082/084: only a direct 401 retires the session without reading its body", async () => {
  for(const call of [
    fn=>upsertVideoCollaborator({videoId:"v",xUserId:"valid",displayName:"A",canEdit:true,notify:false},fn),
    fn=>applyVideoCollaboratorPermissionsBatch({videoId:"v",notify:false,intents:[{x_user_id:"valid",display_name:"A",intent:"off"}]},fn),
  ]){
    for(const type of [undefined,"basic","cors","default","opaque","opaqueredirect","error"]){
      for(const redirected of [false,true])for(const ok of [false,true]){
        for(const status of [0,200,302,400,401,403,409,500,401.5]){
          let requests=0,reads=0;
          const direct=!redirected&&!["opaque","opaqueredirect","error"].includes(type)&&Number.isInteger(status)&&
            (status===200||(status>=400&&status<500))&&ok===(status===200);
          const payload=status===200?{ok:true,videoId:"v"}:{ok:false,message:"PRIVATE_CANARY",sessionLost:true};
          const result=await call(async(_path,init)=>{
            requests++;assert.equal(init.redirect,"error");
            return {type,redirected,ok,status,headers:new Headers({"content-type":"application/json"}),json:async()=>{reads++;return payload}};
          });
          const expected=!direct?{status:"unavailable"}:status===401?{status:"anonymous"}:status===403?{status:"forbidden",message:payload.message}:{status:"ok",data:payload};
          assert.deepEqual(result,expected);
          assert.equal(requests,1);
          assert.equal(reads,direct&&status!==401?1:0);
        }
      }
    }
  }
});

test("MIG-0715 U03b: direct write 401 evicts the whole permission receipt without a refresh", async () => {
  for(const operation of ["grant","revoke"]){
    const previousFetch=globalThis.fetch;
    let writes=0,loads=0,reads=0;
    const data=permissionReceipt("A","retired-secret");
    data.publicMembers=[{x_user_id:"second",display_name:"公開メンバー",role:null,can_edit:0}];
    const load=async()=>{loads++;return ok(data)};
    globalThis.fetch=async(_path,init)=>{
      writes++;assert.equal(init.method,operation==="grant"?"PUT":"POST");
      return {status:401,ok:false,redirected:false,type:"basic",json:async()=>{reads++;throw Error("PRIVATE_CANARY")}};
    };
    const m=await mountPermissions("/dashboard/edit/A/permissions?privileged=admin",load,undefined,managerHostForTest);
    try{
      assert.ok(m.container.querySelector("#video-collab-perms"));
      await press(m.container,operation==="grant"?"公開メンバー @second":"変更");
      await press(m.container,operation==="grant"?"付与のみ":"解除する");
      assert.equal(writes,1);assert.equal(loads,1);assert.equal(reads,0);
      assert.match(m.container.textContent,/ログインが必要です/);
      assert.doesNotMatch(m.container.textContent,/retired-secret|PRIVATE_CANARY|共同編集者|編集できる人を管理/);
      assert.equal(m.container.querySelector("#video-collab-perms,button,input,form,nav"),null);
      const link=m.container.querySelector("a");
      assert.ok(link);
      const next=new URL(link.href,"https://flamenode.test").searchParams.get("next");
      assert.equal(next,"/dashboard/edit/A/permissions");
    }finally{await m.unmount();globalThis.fetch=previousFetch}
  }
});


test("MIG-0715 U03b: write-side 403/404 immediately retires parent private inventory and re-enables only after fresh GET", async () => {
  for (const [httpStatus, message, expectedHeading] of [
    [403, "編集権限がありません。", /編集権限がありません/],
    [404, "対象の作品が見つかりません。", /ページが見つかりません/],
  ]) {
    for (const operation of ["grant", "revoke"]) {
      const previousFetch = globalThis.fetch;
      let writes = 0, loads = 0;
      const firstReceipt = permissionReceipt("A", "revoked-secret");
      firstReceipt.privilegeMode = "admin";
      firstReceipt.publicMembers = [{ x_user_id: "second", display_name: "公開メンバー", role: null, can_edit: 0 }];
      const freshReceipt = permissionReceipt("A", "reauthorized-fresh");
      freshReceipt.privilegeMode = "admin";
      freshReceipt.publicMembers = [{ x_user_id: "second", display_name: "公開メンバー", role: null, can_edit: 0 }];
      const load = async () => {
        loads++;
        if (loads === 1) return ok(firstReceipt);
        if (loads === 2) return ok({ kind: "no_access", privilegeMode: "normal" });
        return ok(freshReceipt);
      };
      globalThis.fetch = async (_path, init) => {
        writes++;
        assert.equal(init.method, operation === "grant" ? "PUT" : "POST");
        return res(httpStatus, { ok: false, message });
      };
      const m = await mountPermissions("/dashboard/edit/A/permissions?privileged=admin", load, undefined, managerHostForTest);
      try {
        assert.ok(m.container.querySelector("#video-collab-perms"));
        assert.ok(m.container.querySelector("nav[aria-label='作品管理メニュー']"));
        await press(m.container, operation === "grant" ? "公開メンバー @second" : "変更");
        await press(m.container, operation === "grant" ? "付与のみ" : "解除する");
        assert.equal(writes, 1);
        assert.equal(loads, 1, "403/404 must retire immediately without auto-refreshing");
        assert.match(m.container.textContent, expectedHeading);
        assert.ok(m.container.textContent.includes(message));
        assert.doesNotMatch(m.container.textContent, /revoked-secret|共同編集者|編集できる人を管理/);
        assert.equal(m.container.querySelector("#video-collab-perms,nav"), null);
        assert.deepEqual([...m.container.querySelectorAll("button")].map((b) => b.textContent.trim()), ["再取得"]);
        // Fresh GET returning no_access keeps controls retired.
        await press(m.container, "再取得");
        assert.equal(loads, 2);
        assert.equal(writes, 1);
        assert.match(m.container.textContent, /編集権限がありません/);
        assert.equal(m.container.querySelector("#video-collab-perms,nav"), null);
      } finally {
        await m.unmount();
        globalThis.fetch = previousFetch;
      }

      // Fresh authorized GET after 403/404 reopens controls with fresh data.
      let loads2 = 0, writes2 = 0;
      const load2 = async () => {
        loads2++;
        return ok(loads2 === 1 ? firstReceipt : freshReceipt);
      };
      globalThis.fetch = async () => {
        writes2++;
        return res(httpStatus, { ok: false, message });
      };
      const m2 = await mountPermissions("/dashboard/edit/A/permissions?privileged=admin", load2, undefined, managerHostForTest);
      try {
        await press(m2.container, operation === "grant" ? "公開メンバー @second" : "変更");
        await press(m2.container, operation === "grant" ? "付与のみ" : "解除する");
        assert.equal(m2.container.querySelector("#video-collab-perms"), null);
        await press(m2.container, "再取得");
        assert.equal(loads2, 2);
        assert.equal(writes2, 1);
        assert.ok(m2.container.querySelector("#video-collab-perms"));
        assert.match(m2.container.textContent, /reauthorized-fresh/);
        assert.doesNotMatch(m2.container.textContent, /revoked-secret/);
        assert.equal([...m2.container.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled, false);
      } finally {
        await m2.unmount();
        globalThis.fetch = previousFetch;
      }
    }
  }
});

test("MIG-0715 U03b: pending write stays fenced across privilege-mode and route remounts until settlement and subsequent authorized read", async () => {
  const previousFetch = globalThis.fetch;
  const writeRegistry = createPermissionWriteRegistry();
  const retirementForTest = createPermissionDocumentRetirement();
  const retirementEventsForTest = new dom.window.EventTarget();
  let loads = 0;
  let writes = 0;
  let resolveWrite;
  const load = async ({ videoId, privilegeModes }) => {
    loads++;
    const receipt = permissionReceipt(videoId, `load-${loads}`);
    receipt.privilegeMode = privilegeModes[0] === "admin" ? "admin" : privilegeModes[0] === "event" ? "event" : "normal";
    receipt.publicMembers = [{ x_user_id: "second", display_name: "公開メンバー", role: null, can_edit: 0 }];
    return ok(receipt);
  };
  globalThis.fetch = () => {
    writes++;
    return new Promise((resolve) => { resolveWrite = resolve; });
  };
  let navigateTo;
  function NavProbe() {
    navigateTo = useNavigate();
    return null;
  }
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        React.createElement(MemoryRouter, { initialEntries: ["/dashboard/edit/A/permissions?privileged=admin"] },
          React.createElement(NavProbe),
          React.createElement(Routes, null,
            React.createElement(Route, { path: "/dashboard", element: React.createElement("div", null, "dashboard-home") }),
            React.createElement(Route, {
              path: "/dashboard/edit/:id/permissions",
              element: React.createElement(Permissions, {
                load,
                hostAdapterForTest: managerHostForTest,
                retirementForTest,
                retirementEventsForTest,
                writeRegistryForTest: writeRegistry,
              }),
            }))),
      );
    });
    await flush();
    assert.equal(loads, 1);
    assert.ok(container.querySelector("#video-collab-perms"));

    // Start first write and hold its response pending.
    await press(container, "変更");
    await press(container, "解除する");
    assert.equal(writes, 1);
    assert.equal(typeof resolveWrite, "function");

    // 1) Remount via privilege query change while first write is still pending.
    await act(async () => { navigateTo("/dashboard/edit/A/permissions?privileged=event"); });
    await flush();
    assert.equal(loads, 2, "fresh GET completed before original mutation settled");
    assert.ok(container.querySelector("#video-collab-perms"));
    const changeBtnAfterQuery = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("変更"));
    const grantBtnAfterQuery = [...container.querySelectorAll("button")].find((b) => b.textContent.includes("公開メンバー @second"));
    assert.equal(changeBtnAfterQuery.disabled, true, "second write must stay blocked while first is pending across query remount");
    assert.equal(grantBtnAfterQuery.disabled, true);
    assert.match(container.textContent, /前の編集権限の変更が処理中です/);
    await press(container, "変更");
    assert.equal(writes, 1, "must not dispatch a second write during pending remount");

    // 2) Navigate away and back while first write is STILL pending.
    await act(async () => { navigateTo("/dashboard"); });
    await flush();
    assert.match(container.textContent, /dashboard-home/);
    await act(async () => { navigateTo("/dashboard/edit/A/permissions?privileged=admin"); });
    await flush();
    assert.equal(loads, 3);
    assert.equal([...container.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled, true);
    await press(container, "変更");
    assert.equal(writes, 1, "must not dispatch a second write after route away-and-back remount");

    // 3) Settle first write with 200 ok; writes must STILL stay blocked until a subsequent authorized read completes.
    await act(async () => {
      resolveWrite(res(200, { ok: true, videoId: "A", message: "解除しました。" }));
    });
    await flush();
    assert.equal(
      [...container.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled,
      true,
      "GET completed before settlement cannot reopen writes",
    );
    assert.match(container.textContent, /前の編集権限の変更が完了しました/);
    await press(container, "変更");
    assert.equal(writes, 1);

    // 4) Perform a subsequent authorized read started AFTER settlement -> reopens writes.
    await press(container, "最新の一覧を再取得");
    assert.equal(loads, 4);
    assert.equal(writes, 1);
    assert.equal(
      [...container.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled,
      false,
      "subsequent post-settlement authorized read reopens writes",
    );
  } finally {
    if (resolveWrite) resolveWrite(res(200, { ok: true, videoId: "A" }));
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
  }
});

test("MIG-0715 U03b: unknown outcome stays fenced across same-authority remounts and fresh GETs without blocking other videos or authorities", async () => {
  const previousFetch = globalThis.fetch;
  const writeRegistry = createPermissionWriteRegistry();
  const retirementForTest = createPermissionDocumentRetirement();
  const retirementEventsForTest = new dom.window.EventTarget();
  let loads = 0;
  let writes = 0;
  let rejectWrite;
  const load = async ({ videoId }) => {
    loads++;
    const receipt = permissionReceipt(videoId, `u-${loads}`);
    receipt.publicMembers = [{ x_user_id: "second", display_name: "公開メンバー", role: null, can_edit: 0 }];
    return ok(receipt);
  };
  globalThis.fetch = () => {
    writes++;
    return new Promise((_resolve, reject) => { rejectWrite = reject; });
  };
  let navigateTo;
  function NavProbe() {
    navigateTo = useNavigate();
    return null;
  }
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  let adapter = managerHostForTest;
  const renderTree = () => React.createElement(MemoryRouter, { initialEntries: ["/dashboard/edit/A/permissions?privileged=admin"] },
    React.createElement(NavProbe),
    React.createElement(Routes, null,
      React.createElement(Route, {
        path: "/dashboard/edit/:id/permissions",
        element: React.createElement(Permissions, {
          load,
          hostAdapterForTest: adapter,
          retirementForTest,
          retirementEventsForTest,
          writeRegistryForTest: writeRegistry,
        }),
      })));
  try {
    await act(async () => { root.render(renderTree()); });
    await flush();
    await press(container, "変更");
    await press(container, "解除する");
    assert.equal(writes, 1);

    // Remount to another privilege mode while pending, then fail with unknown network error.
    await act(async () => { navigateTo("/dashboard/edit/A/permissions?privileged=event"); });
    await flush();
    await act(async () => { rejectWrite(Error("connection reset")); });
    await flush();
    assert.match(container.textContent, /処理結果を確認できませんでした/);
    assert.equal([...container.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled, true);

    // Remount back to admin (fresh GET): unknown outcome must STAY fenced.
    await act(async () => { navigateTo("/dashboard/edit/A/permissions?privileged=admin"); });
    await flush();
    assert.match(container.textContent, /処理結果を確認できませんでした/);
    assert.equal([...container.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled, true);
    await press(container, "変更");
    assert.equal(writes, 1, "unknown outcome must remain fenced across remounts and fresh GETs");

    // Different video under same authority is NOT blocked.
    await act(async () => { navigateTo("/dashboard/edit/B/permissions"); });
    await flush();
    assert.equal([...container.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled, false);

    // Same video under a rotated authority is NOT blocked.
    adapter = { ...managerHostForTest, authorityKey: "owner-B:2" };
    await act(async () => { root.render(renderTree()); });
    await act(async () => { navigateTo("/dashboard/edit/A/permissions?privileged=admin"); });
    await flush();
    assert.doesNotMatch(container.textContent, /処理結果を確認できませんでした/);
    assert.equal([...container.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled, false);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
  }
});

test("MIG-0715 U03b: writeRegistry post-unmount settlement enforces 401, 403/404 (incl. omitted message), and 409 needs_read", async () => {
  for (const scenario of [
    { name: "401", status: 401, body: null },
    { name: "403-no-msg", status: 403, body: { ok: false } },
    { name: "404-msg", status: 404, body: { ok: false, message: "対象の作品が見つかりません。" } },
    { name: "409-needs-read", status: 409, body: { ok: false, message: "他の変更と競合しました。" } },
  ]) {
    const previousFetch = globalThis.fetch;
    const writeRegistry = createPermissionWriteRegistry();
    const retirementForTest = createPermissionDocumentRetirement();
    const retirementEventsForTest = new dom.window.EventTarget();
    let loads = 0;
    let resolveWrite;
    let holdSecondLoad = scenario.name === "409-needs-read";
    let resolveSecondLoad;
    const load = async ({ videoId }) => {
      loads++;
      const receipt = permissionReceipt(videoId, `u-${loads}`);
      receipt.privilegeMode = "admin";
      receipt.publicMembers = [{ x_user_id: "second", display_name: "公開メンバー", role: null, can_edit: 0 }];
      if (loads === 2 && holdSecondLoad) {
        return new Promise((resolve) => { resolveSecondLoad = () => resolve(ok(receipt)); });
      }
      return ok(receipt);
    };
    globalThis.fetch = () => new Promise((resolve) => { resolveWrite = resolve; });
    const container = dom.window.document.createElement("div");
    const root = createRoot(container);
    const renderAt = (path) => React.createElement(MemoryRouter, { initialEntries: [path] },
      React.createElement(Routes, null,
        React.createElement(Route, {
          path: "/dashboard/edit/:id/permissions",
          element: React.createElement(Permissions, {
            load,
            hostAdapterForTest: managerHostForTest,
            retirementForTest,
            retirementEventsForTest,
            writeRegistryForTest: writeRegistry,
          }),
        })));
    try {
      await act(async () => { root.render(renderAt("/dashboard/edit/A/permissions?privileged=admin")); });
      await flush();
      await press(container, "変更");
      await press(container, "解除する");

      // Unmount while the write is still in flight.
      await act(async () => { root.unmount(); });
      const container2 = dom.window.document.createElement("div");
      const root2 = createRoot(container2);
      try {
        if (scenario.name === "403-no-msg" || scenario.name === "404-msg") {
          // Remount on the same (authorityKey, videoId) while the write is still pending (pre-settlement read),
          // then settle with 403/404: the stale read must immediately retire into the access_denied card.
          await act(async () => { root2.render(renderAt("/dashboard/edit/A/permissions?privileged=admin")); });
          await flush();
          await act(async () => { resolveWrite(res(scenario.status, scenario.body)); });
          await flush();
          const st = writeRegistry.getState(managerHostForTest.authorityKey, "A");
          assert.equal(st.status, "access_denied");
          assert.equal(st.reason, scenario.status === 403 ? "forbidden" : "not_found");
          assert.equal(container2.querySelector("#video-collab-perms"), null);
          if (scenario.name === "403-no-msg") {
            assert.match(container2.textContent, /編集権限がありません/);
            assert.match(container2.textContent, /編集権限の更新が拒否されました/);
          } else {
            assert.match(container2.textContent, /ページが見つかりません/);
            assert.match(container2.textContent, /対象の作品が見つかりません。/);
          }
        } else {
          await act(async () => {
            if (scenario.status === 401) resolveWrite(new Response(null, { status: 401 }));
            else resolveWrite(res(scenario.status, scenario.body));
          });
          await flush();
          await act(async () => { root2.render(renderAt("/dashboard/edit/A/permissions?privileged=admin")); });
          await flush();
          if (scenario.name === "401") {
            const link = container2.querySelector("a");
            assert.ok(link, "401 post-unmount settlement must render LoginRequired");
            assert.equal(new URL(link.href, "https://flamenode.test").searchParams.get("next"), "/dashboard/edit/A/permissions");
          } else {
            // 409 settled while unmounted -> needs_read until post-settlement GET resolves.
            assert.equal(writeRegistry.getState(managerHostForTest.authorityKey, "A").status, "needs_read");
            await act(async () => { resolveSecondLoad(); });
            await flush();
            assert.equal(writeRegistry.getState(managerHostForTest.authorityKey, "A").status, "idle");
            assert.equal([...container2.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled, false);
          }
        }
      } finally {
        await act(async () => root2.unmount());
      }
    } finally {
      globalThis.fetch = previousFetch;
    }
  }
});

test("MIG-0715 U03b: VideoCollabPermsManager settles writeRegistry to unknown and locks controls when mounted onRefresh throws", async () => {
  const previousFetch = globalThis.fetch;
  const writeRegistry = createPermissionWriteRegistry();
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return res(200, { ok: true, videoId: "A", message: "反映しました。" });
  };
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(VideoCollabPermsManager, {
        videoId: "A",
        videoTitle: "作品A",
        subjects: [{ x_user_id: "collab", user_id: null, display_name: "共同作者", can_edit: 1, is_public_member: 1, has_discord_link: false }],
        publicMembers: [],
        editPrivilegeMode: "admin",
        authorityKey: managerHostForTest.authorityKey,
        notificationUrlEnv: managerHostForTest.notificationUrlEnv,
        writeRegistry,
        onRefresh: () => { throw new Error("refresh failed"); },
      }));
    });
    await flush();
    await press(container, "変更");
    await press(container, "解除する");
    assert.equal(requests, 1);
    assert.equal(writeRegistry.getState(managerHostForTest.authorityKey, "A").status, "unknown");
    assert.match(container.textContent, /反映しました。/);
    assert.match(container.textContent, /一覧を更新できなかったため/);
    assert.equal([...container.querySelectorAll("button")].find((b) => b.textContent.includes("変更")).disabled, true);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = previousFetch;
  }
});
