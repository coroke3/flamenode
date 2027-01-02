import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { dom, user } from "./helpers.mjs";
import { createVideoEditApi, validEditCustomAnswers, validEditStageAnswers, validEditPickerOptions, validJoinedEditOptions } from "../.test-dist/apps/app/src/api/videoEdit.js";
import { Edit, readEditSnapshot, buildEditFormInput } from "../.test-dist/apps/app/src/routes/dashboard/edit/Edit.js";

const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const READ_SCOPE = "a".repeat(64);
const OPTIONS_SNAPSHOT_AT = 1_700_000_000;
const OPTIONS_SCOPE = "c".repeat(64);
const NO_ATTACHMENTS = { eventIds: [], events: [] };
const { MemoryRouter } = await import("react-router-dom");

const access = (over = {}) => {
  const sections = {
    identity: true, basics: true, youtube: true, credits: true, descriptions: true, members: true,
    memberChapters: true, primaryEvent: true, visibility: true, permissions: true, ...over.sections,
  };
  const formKeys = ["identity", "basics", "youtube", "credits", "descriptions", "members", "memberChapters", "primaryEvent"];
  return {
    privilegeMode: "normal", ownership: { isCreatorOwner: true, isCollaboratorOwner: false, isOwner: true },
    canOfferAdminMode: false, canOfferEventMode: false, membershipHint: "none",
    sectionEventSources: null, eventId: null, eventTitleForMode: null,
    ...over, sections, canEditAnySection: over.canEditAnySection ?? formKeys.some(key => sections[key]),
  };
};
const enabledSections = (...keys) => Object.fromEntries(Object.keys(access().sections).map((key) => [key, keys.includes(key)]));
const header = (over = {}) => ({ id: "video-1", title: "既存作品", visibility_status: "private", youtube_video_id: "abcdefghijk", ...over });
// Default synthetic form controls follow the producer's resolved section
// flags. Explicit overrides below remain available for malformed receipts.
const formControls = (a, u) => {
  const s = a.sections;
  return {
    disabledSections: [!s.identity && "submitter", !s.basics && !s.youtube && !s.credits && "video",
      !s.descriptions && "descriptions", !s.members && !s.memberChapters && "members"].filter(Boolean),
    disabledFields: [
      ...(!s.identity ? ["submitter.display_name","submitter.icon_url","submitter.profile_text",
        "submitter.youtube_channel_url","submitter.other_social_links"] : []),
      ...(!s.basics ? ["video.title","video.part"] : []),
      !s.youtube && "video.youtube_url", !s.credits && "video.music", !s.credits && "video.credit",
      !s.memberChapters && "chapters", !s.members && "members",
    ].filter(Boolean),
    canEditEvents: s.primaryEvent,
    canChangeSubmitter: a.privilegeMode === "admin" && u.role === "admin",
  };
};
const editPage = (over = {}) => ({
  kind: "edit", user: user(), access: access(), readScope: READ_SCOPE,
  video: { ...header(), updated_at: 1, scheduling_type: null, collaboration_type: "solo", primary_event_id: null,
    part: null, creator_display_name: null, creator_x_user_id: null, creator_icon_url: null,
    creator_profile_text: null, creator_youtube_channel_url: null, creator_other_social_links: null, music: null,
    music_reference_url: null, credit: null, intro_comment: null, highlights: null, production_story: null,
    closing_comment: null },
  ...formControls(over.access ?? access(), over.user ?? user()), defaultProfile: null,
  softwareLabel: null, isCollab: false, eventIds: [], events: [], members: [], membersTruncated: false, xIdOptions: [],
  permissionSummary: null, collabTruncated: false, ...over,
});
const options = (over = {}) => ({
  kind: "ready", readScope: READ_SCOPE, optionsSnapshotAt: OPTIONS_SNAPSHOT_AT, optionsScope: OPTIONS_SCOPE, attachedOptionsTruncated: false, eventOptions: [], truncated: false, nextOffset: null, customAnswers: {},
  customAnswersTruncated: false, stagePermissionAnswers: null, softwareSuggestions: [], iconCandidates: [],
  channelCandidates: [], ...over,
});
const eventOption = (id) => ({
  id, title: `イベント ${id}`, parts_json: null, youtube_description_template: null,
  required_video_fields_json: null, custom_questions: [], video_form_settings_json: null,
});
const permissionSummary = (over = {}) => ({
  editorCount: 3, unlinkedEditorCount: 1, notifiableEditorCount: 2, displayNames: "参加者 A、参加者 B、参加者 C",
  warnings: [{ tone: "warning", title: "連携待ち", detail: "連携後に通知できます。" },
    { tone: "info", title: "通知設定を確認" }], ...over,
});

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8" },
});
const isOptions = (path) => path.split("?", 1)[0].endsWith("/form-options");
const offsetOf = (path) => Number(new URLSearchParams(path.split("?", 2)[1]).get("offset") ?? 0);
const href = (container, label) => [...container.querySelectorAll("a")]
  .find((a) => a.textContent.trim() === label)?.getAttribute("href");
const overview = (container) => container.querySelector(".vedit-overview-panel");
const adminMenu = (container) => container.querySelector('nav[aria-label="作品管理メニュー"]');
// The CURRENT-compatible AuthUnavailable view deliberately has a public error header.
// Assert the error heading separately and reject only the private edit shell/controls.
// Compare scalar values so a failing assertion does not inspect a React-owned DOM node.
function assertUnavailableEditShell(container) {
  assert.equal(container.querySelector("header .fn-eyebrow")?.textContent, "error");
  assert.equal(container.querySelector("h1")?.textContent, "画面の表示中に問題が発生しました");
  assert.equal(container.querySelector(".fn-page--video-edit, header .fn-page-meta, form, #video-collab-perms, .vedit-overview-panel") === null,
    true, "unavailable edit receipt must not render private editor content");
}

const editApi = (pageAccess, over = {}) => createVideoEditApi(async (path) =>
  json(isOptions(path) ? options() : editPage({ access: pageAccess, ...over })));

async function mountEdit(t, api, over = {}) {
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  t.after(() => act(async () => root.unmount()));
  function ObserveCommit({ props, onCommit }) {
    React.useLayoutEffect(() => onCommit(), [props, onCommit]);
    return React.createElement(MemoryRouter, null, React.createElement(Edit, props));
  }
  let props = { api, videoId: "video-1", search: "", identityKey: "session-1:x-1", ...over };
  const render = async (changes = {}, onCommit = () => {}) => {
    props = { ...props, ...changes };
    await act(async () => {
      flushSync(() => root.render(React.createElement(ObserveCommit, { props, onCommit })));
    });
  };
  await render();
  return { container, render };
}

test("both canonical reads encode the video segment and use the same abortable private GET", async () => {
  const calls = [];
  const page = { kind: "no_access", message: "not_editable", public_id: "video-1" };
  const api = createVideoEditApi(async (path, init) => {
    calls.push([path, init]);
    return json(isOptions(path) ? options() : page);
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await api.getPage("id/?#%", "admin", signal), { status: "ok", data: page });
  assert.deepEqual(await api.getFormOptions("id/?#%", "event", READ_SCOPE, signal, NO_ATTACHMENTS), { status: "ok", data: options() });
  assert.deepEqual(calls.map(([path]) => path), [
    "/api/personal/edit/id%2F%3F%23%25?privileged=admin",
    "/api/personal/edit/id%2F%3F%23%25/form-options?privileged=event",
  ]);
  for (const [, init] of calls) {
    assert.deepEqual(init, { method: "GET", credentials: "same-origin", cache: "no-store",
      redirect: "error", headers: { accept: "application/json" }, signal });
  }
  for (const id of ["", ".", "..", "\ud800"]) {
    assert.equal((await api.getPage(id, "normal", signal)).status, "unavailable");
  }
  assert.equal(calls.length, 2);
});

test("canonical edit reads reject redirects before accepting another route's JSON", async () => {
  const seen = [];
  const api = createVideoEditApi(async (path, init) => {
    seen.push([path, init.redirect]);
    // A browser fetch configured with redirect:error rejects instead of following
    // a same-origin redirect to a response that could accidentally match this schema.
    if (init.redirect === "error") throw new TypeError("redirect mode error");
    return json(isOptions(path) ? options() : editPage());
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await api.getPage("video-1", "normal", signal), { status: "unavailable" });
  assert.deepEqual(await api.getFormOptions("video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS), { status: "unavailable" });
  assert.deepEqual(seen, [
    ["/api/personal/edit/video-1", "error"],
    ["/api/personal/edit/video-1/form-options", "error"],
  ]);
});

test("MIG-0717 U01b: returned redirected or unreadable receipts cannot yield edit data or auth decisions", async () => {
  const signal = new AbortController().signal;
  for (const [method, args, payload] of [
    ["getPage", ["video-1","normal",signal], editPage()],
    ["getFormOptions", ["video-1","normal",READ_SCOPE,signal,NO_ATTACHMENTS], options()],
  ]) {
    for(const status of [200,401,403,404,503]){
      for(const meta of [{redirected:true},{type:"opaque"},{type:"opaqueredirect"},{type:"error"}]){
        let calls=0,bodyReads=0;
        const api=createVideoEditApi(async(_path,init)=>{
          calls++;
          assert.equal(init.redirect,"error");
          return {status,ok:status>=200&&status<300,redirected:false,type:"basic",...meta,
            headers:new Headers({"content-type":"application/json"}),
            json:async()=>{bodyReads++;return status===404?{error:"not_found"}:payload;}};
        });
        assert.deepEqual(await api[method](...args),{status:"unavailable"});
        assert.equal(calls,1);assert.equal(bodyReads,0);
      }
    }
  }
});

test("MIG-0717 U01b: range-marked edit and options receipts fail closed before JSON", async () => {
  const signal = new AbortController().signal;
  for (const [method, args, payload] of [
    ["getPage", ["video-1", "normal", signal], editPage()],
    ["getFormOptions", ["video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS], options()],
  ]) {
    for (const [status, expected] of [[200, "unavailable"], [404, "unavailable"],
      [206, "unavailable"], [401, "anonymous"], [403, "banned"]]) {
      for (const range of ["", "bytes 0-20/100", "bytes */100"]) {
        let bodyReads = 0, calls = 0;
        const api = createVideoEditApi(async () => {
          calls++;
          return { status, ok: status >= 200 && status < 300, redirected: false, type: "basic",
            headers: new Headers({ "content-type": "application/json", "content-range": range }),
            json: async () => { bodyReads++; return status === 404 ? { error: "not_found" } : payload; } };
        });
        assert.deepEqual(await api[method](...args), { status: expected });
        assert.equal(calls, 1);
        assert.equal(bodyReads, 0);
      }
    }
  }
  const offsets = [];
  let lateBodyReads = 0;
  const api = createVideoEditApi(async path => {
    const offset = offsetOf(path);
    offsets.push(offset);
    if (offset === 0) return json(options({ truncated: true, nextOffset: 1 }));
    return { status: 200, ok: true, redirected: false, type: "basic",
      headers: new Headers({ "content-type": "application/json", "content-range": "bytes 0-20/100" }),
      json: async () => { lateBodyReads++; return options(); } };
  });
  assert.deepEqual(await api.getFormOptions("video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS), { status: "unavailable" });
  assert.deepEqual(offsets, [0, 1]);
  assert.equal(lateBodyReads, 0);
});

test("canonical edit statuses, MIME and schemas govern both read results", async () => {
  const signal = new AbortController().signal;
  for (const [reply, expected] of [
    [() => json(editPage(), 401), "anonymous"], [() => json(editPage(), 403), "banned"],
    [() => json({ error: "not_found" }, 404), "not_found"],
    [() => json({ error: "not_found", message: "proxy" }, 404), "unavailable"],
    [() => json({ error: "Not Found" }, 404), "unavailable"],
    [() => json({ error: "not_found" }), "unavailable"],
    [() => json(editPage(), 503), "unavailable"],
    [() => new Response('{"error":"not_found"}', { status: 404 }), "unavailable"],
    [() => new Response(JSON.stringify({ kind: "no_access", message: "not_editable", public_id: "v" })), "unavailable"],
    [() => new Response("{", { headers: { "content-type": "application/json" } }), "unavailable"],
    [() => json(editPage({ membersTruncated: undefined })), "unavailable"],
    [() => json(options({ customAnswers: { "e:q": false } })), "unavailable"],
    [() => { throw new Error("transport failure"); }, "unavailable"],
  ]) {
    const api = createVideoEditApi(async () => reply());
    assert.equal((await api.getPage("video-1", "normal", signal)).status, expected);
    assert.equal((await api.getFormOptions("video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS)).status, expected);
  }
});

test("options aggregate cursors 0, 1 and 101 in order, including an empty page and page-zero provenance", async () => {
  const pages = new Map([
    [0, options({
      eventOptions: [eventOption("z")], truncated: true, nextOffset: 1,
      customAnswers: { "z:text": "same", "z:choices": ["a", "b"], constructor: "first own answer" },
      iconCandidates: ["first icon"],
    })],
    [1, options({
      truncated: true, nextOffset: 101, customAnswers: { "z:text": "same", toString: ["own answer"] },
      stagePermissionAnswers: null, softwareSuggestions: ["later software"],
      iconCandidates: ["later icon"], channelCandidates: ["later channel"],
    })],
    [101, options({
      eventOptions: [eventOption("b"), eventOption("a")],
      customAnswers: { "b:answer": "new", "z:choices": ["a", "b"], constructor: "first own answer" },
    })],
  ]);
  const calls = [];
  const api = createVideoEditApi(async (path, init) => {
    calls.push([path, init.signal]);
    const page = pages.get(offsetOf(path));
    assert.ok(page);
    return json(page);
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await api.getFormOptions("video-1", "event", READ_SCOPE, signal, NO_ATTACHMENTS), {
    status: "ok",
    data: options({
      eventOptions: [eventOption("z"), eventOption("b"), eventOption("a")],
      customAnswers: {
        "z:text": "same", "z:choices": ["a", "b"], constructor: "first own answer",
        toString: ["own answer"], "b:answer": "new",
      },
      iconCandidates: ["first icon"],
    }),
  });
  assert.deepEqual(calls, [
    ["/api/personal/edit/video-1/form-options?privileged=event", signal],
    [`/api/personal/edit/video-1/form-options?privileged=event&offset=1&readScope=${READ_SCOPE}&optionsSnapshotAt=${OPTIONS_SNAPSHOT_AT}&optionsScope=${OPTIONS_SCOPE}`, signal],
    [`/api/personal/edit/video-1/form-options?privileged=event&offset=101&readScope=${READ_SCOPE}&optionsSnapshotAt=${OPTIONS_SNAPSHOT_AT}&optionsScope=${OPTIONS_SCOPE}`, signal],
  ]);
});

test("all 901 successive options offsets can be traversed and offset 900 still requires completion", async () => {
  const signal = new AbortController().signal;
  for (const [step, finalPage, expected] of [
    [1, options({ eventOptions: [eventOption("last")] }), "ok"],
    [100, options({ truncated: true }), "unavailable"],
    [100, options({ truncated: true, nextOffset: 901 }), "unavailable"],
  ]) {
    const offsets = [];
    const api = createVideoEditApi(async (path) => {
      const offset = offsetOf(path);
      offsets.push(offset);
      return json(offset === 900 ? finalPage : options({ truncated: true, nextOffset: offset + step }));
    });
    const result = await api.getFormOptions("video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS);
    assert.equal(result.status, expected);
    if (result.status === "ok") assert.deepEqual(result.data.eventOptions, [eventOption("last")]);
    assert.deepEqual(offsets, Array.from({ length: 900 / step + 1 }, (_, index) => index * step));
  }
});

test("invalid and non-forward options cursors fail without more requests", async () => {
  const cases = [
    [0, options({ truncated: true })], [0, options({ nextOffset: 1 })],
    ...[-1, 0, 0.5, "1", 101, Number.MAX_SAFE_INTEGER + 1].map((nextOffset) => [0, options({ truncated: true, nextOffset })]),
    [1, options({ truncated: true, nextOffset: 1 })], [1, options({ truncated: true, nextOffset: 0 })],
  ];
  for (const [offset, invalid] of cases) {
    const offsets = [];
    const api = createVideoEditApi(async (path) => {
      const readOffset = offsetOf(path);
      offsets.push(readOffset);
      return json(readOffset === offset ? invalid : options({ truncated: true, nextOffset: offset }));
    });
    assert.deepEqual(await api.getFormOptions("video-1", "normal", READ_SCOPE, new AbortController().signal, NO_ATTACHMENTS), { status: "unavailable" });
    assert.deepEqual(offsets, offset === 0 ? [0] : [0, offset]);
  }
});

test("duplicate event IDs and conflicting answer values fail closed on any page", async () => {
  const cases = [
    [options({ eventOptions: [eventOption("e"), eventOption("e")] })],
    [options({ eventOptions: [eventOption("e")] }), options({ eventOptions: [eventOption("e")] })],
    ...[["one", "two"], ["a", ["a"]], [["a", "b"], ["b", "a"]], [["a"], ["a", "b"]]]
      .map(([first, second]) => [options({ customAnswers: { "e:q": first } }), options({ customAnswers: { "e:q": second } })]),
  ];
  for (const [first, second] of cases) {
    const offsets = [];
    const api = createVideoEditApi(async (path) => {
      const offset = offsetOf(path);
      offsets.push(offset);
      return json(offset === 0 && second ? { ...first, truncated: true, nextOffset: 1 } : second ?? first);
    });
    assert.deepEqual(await api.getFormOptions("video-1", "normal", READ_SCOPE, new AbortController().signal, NO_ATTACHMENTS), { status: "unavailable" });
    assert.deepEqual(offsets, second ? [0, 1] : [0]);
  }
});

test("options reject observed stage-answer drift on any continuation before publishing", async () => {
  const stage = (value, label = "Stage") => JSON.stringify({ version: 1, answers: [{ id: "stage_permission", label, value }] });
  const values = [null, stage("yes"), stage("no"), stage("yes", "変更")];
  for (const first of values) {
    for (const middle of values) {
      for (const last of values) {
        const pages = [
          options({ eventOptions: [eventOption("first")], stagePermissionAnswers: first, truncated: true, nextOffset: 1 }),
          options({ stagePermissionAnswers: middle, truncated: true, nextOffset: 2, softwareSuggestions: ["later"] }),
          options({ eventOptions: [eventOption("last")], stagePermissionAnswers: last }),
        ];
        const offsets = [];
        const api = createVideoEditApi(async (path) => {
          const offset = offsetOf(path);
          offsets.push(offset);
          return json(pages[offset]);
        });
        const result = await api.getFormOptions("video-1", "normal", READ_SCOPE, new AbortController().signal, NO_ATTACHMENTS);
        if (first !== middle || first !== last) {
          assert.deepEqual(result, { status: "unavailable" });
          assert.deepEqual(offsets, first !== middle ? [0, 1] : [0, 1, 2]);
        } else {
          assert.equal(result.status, "ok");
          assert.equal(result.data.stagePermissionAnswers, first);
          assert.deepEqual(result.data.eventOptions.map(event => event.id), ["first", "last"]);
          assert.deepEqual(result.data.softwareSuggestions, []);
          assert.deepEqual(offsets, [0, 1, 2]);
        }
      }
    }
  }
});

test("form-options traversal binds every page to the edit-page scope and rejects attached overflow", async () => {
  const signal = new AbortController().signal;
  const mismatchedFirst = createVideoEditApi(async () => json(options({ readScope: "b".repeat(64) })));
  assert.deepEqual(await mismatchedFirst.getFormOptions("video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS), { status: "unavailable" });

  const attachedOverflow = createVideoEditApi(async () => json(options({ attachedOptionsTruncated: true, truncated: true, nextOffset: 1 })));
  assert.deepEqual(await attachedOverflow.getFormOptions("video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS), { status: "unavailable" });

  const overflowOffsets = [];
  const lateOverflow = createVideoEditApi(async (path) => {
    const offset = offsetOf(path);
    overflowOffsets.push(offset);
    return json(offset === 0
      ? options({ eventOptions: [eventOption("first")], truncated: true, nextOffset: 1 })
      : options({ attachedOptionsTruncated: true, eventOptions: [eventOption("second")], truncated: true, nextOffset: 2 }));
  });
  assert.deepEqual(await lateOverflow.getFormOptions("video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS), { status: "unavailable" });
  assert.deepEqual(overflowOffsets, [0, 1], "late attachment overflow must discard partial traversal and stop fetching");

  const paths = [];
  const changedContinuation = createVideoEditApi(async (path) => {
    paths.push(path);
    return json(offsetOf(path) === 0
      ? options({ truncated: true, nextOffset: 1 })
      : options({ readScope: "b".repeat(64) }));
  });
  assert.deepEqual(await changedContinuation.getFormOptions("video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS), { status: "unavailable" });
  assert.deepEqual(paths, [
    "/api/personal/edit/video-1/form-options",
    `/api/personal/edit/video-1/form-options?offset=1&readScope=${READ_SCOPE}&optionsSnapshotAt=${OPTIONS_SNAPSHOT_AT}&optionsScope=${OPTIONS_SCOPE}`,
  ]);
});

test("options continuation rejects a changed accepting-time anchor", async () => {
  const paths = [];
  const api = createVideoEditApi(async (path) => {
    paths.push(path);
    return json(offsetOf(path) === 0
      ? options({ truncated: true, nextOffset: 1 })
      : options({ optionsSnapshotAt: OPTIONS_SNAPSHOT_AT + 1 }));
  });
  assert.deepEqual(await api.getFormOptions("video-1", "normal", READ_SCOPE, new AbortController().signal, NO_ATTACHMENTS), { status: "unavailable" });
  assert.deepEqual(paths, [
    "/api/personal/edit/video-1/form-options",
    "/api/personal/edit/video-1/form-options?offset=1&readScope=" + READ_SCOPE + "&optionsSnapshotAt=" + OPTIONS_SNAPSHOT_AT + "&optionsScope=" + OPTIONS_SCOPE,
  ]);
});

test("options continuation rejects a changed optionsScope or 409 read_scope_changed and discards partial traversal", async () => {
  const changedPaths = [];
  const changedApi = createVideoEditApi(async (path) => {
    changedPaths.push(path);
    return json(offsetOf(path) === 0
      ? options({ eventOptions: [eventOption("first")], truncated: true, nextOffset: 1 })
      : options({ eventOptions: [eventOption("second")], optionsScope: "d".repeat(64) }));
  });
  assert.deepEqual(await changedApi.getFormOptions("video-1", "normal", READ_SCOPE, new AbortController().signal, NO_ATTACHMENTS), { status: "unavailable" });
  assert.deepEqual(changedPaths, [
    "/api/personal/edit/video-1/form-options",
    `/api/personal/edit/video-1/form-options?offset=1&readScope=${READ_SCOPE}&optionsSnapshotAt=${OPTIONS_SNAPSHOT_AT}&optionsScope=${OPTIONS_SCOPE}`,
  ]);

  const conflictPaths = [];
  const conflictApi = createVideoEditApi(async (path) => {
    conflictPaths.push(path);
    return offsetOf(path) === 0
      ? json(options({ eventOptions: [eventOption("first")], truncated: true, nextOffset: 1 }))
      : json({ error: "read_scope_changed" }, 409);
  });
  assert.deepEqual(await conflictApi.getFormOptions("video-1", "normal", READ_SCOPE, new AbortController().signal, NO_ATTACHMENTS), { status: "unavailable" });
  assert.deepEqual(conflictPaths, [
    "/api/personal/edit/video-1/form-options",
    `/api/personal/edit/video-1/form-options?offset=1&readScope=${READ_SCOPE}&optionsSnapshotAt=${OPTIONS_SNAPSHOT_AT}&optionsScope=${OPTIONS_SCOPE}`,
  ]);
});

test("repeat privilege queries fall back to normal and denied reads expose only the safe CURRENT links", async (t) => {
  const calls = [];
  const api = createVideoEditApi(async (path) => {
    calls.push(path);
    return json({ kind: "no_access", message: "event_staff_insufficient", public_id: "ytNONE" });
  });
  const { container } = await mountEdit(t, api, { search: "?privileged=admin&privileged=admin" });
  assert.deepEqual(calls, ["/api/personal/edit/video-1"]);
  assert.match(container.textContent, /編集権限がありませんこの作品に対する運営権限が不足しています。/);
  assert.equal(href(container, "ダッシュボードへ"), "/dashboard");
  assert.equal(href(container, "公開ページを見る"), "/video-1");
  assert.equal(container.querySelector("header, form"), null);
  assert.equal(overview(container), null);
  assert.equal(adminMenu(container), null);
});

test("switch-only uses the resolved privilege mode, CURRENT header links and notice without requesting options", async (t) => {
  const calls = [];
  const api = createVideoEditApi(async (path) => {
    calls.push(path);
    return json({ kind: "switch_only", user: user({ role: "admin" }), video: header({ id: "v/a?b" }),
      access: access({ sections: enabledSections(), canOfferAdminMode: true, canOfferEventMode: true, canEditAnySection: false }),
      message: "switch_admin", events: [] });
  });
  const { container } = await mountEdit(t, api, { videoId: "v/a?b", search: "" });
  assert.deepEqual(calls, ["/api/personal/edit/v%2Fa%3Fb"]);
  assert.equal(container.querySelector("h1").textContent, "既存作品");
  assert.match(container.textContent, /通常編集モードでは編集できる項目がありません。上部の「管理者権限で編集」から明示的に権限を切り替えてください。/);
  assert.equal(href(container, "管理者権限で編集"), "/dashboard/edit/v%2Fa%3Fb?privileged=admin");
  assert.equal(href(container, "イベント運営権限で編集"), "/dashboard/edit/v%2Fa%3Fb?privileged=event");
  assert.equal(href(container, "通常モードへ戻る"), undefined);
  assert.equal(href(container, "FlameNode で見る"), "/abcdefghijk");
  assert.equal(href(container, "YouTube で確認"), "https://www.youtube.com/watch?v=abcdefghijk");
  assert.equal(container.querySelector("form"), null);
  assert.equal(adminMenu(container), null);
  const panel = overview(container);
  assert.ok(panel.classList.contains("vedit-overview-normal"), "use the resolved normal mode");
  assert.equal(container.querySelector("header").nextElementSibling, panel);
  assert.match(panel.nextElementSibling.textContent, /明示的に権限を切り替えてください。/);
});

test("edit pages keep the same requested mode through options continuation before showing the read shell", async (t) => {
  const calls = [];
  const api = createVideoEditApi(async (path, { signal }) => {
    calls.push([path, signal]);
    if (!isOptions(path)) return json(editPage({ access: access({ privilegeMode: "event", canOfferEventMode: true }) }));
    return json(offsetOf(path) === 0 ? options({ truncated: true, nextOffset: 100 }) : options());
  });
  const { container, render } = await mountEdit(t, api, { search: "?privileged=event&ignored=1" });
  assert.deepEqual(calls.map(([path]) => path), [
    "/api/personal/edit/video-1?privileged=event", "/api/personal/edit/video-1/form-options?privileged=event",
    `/api/personal/edit/video-1/form-options?privileged=event&offset=100&readScope=${READ_SCOPE}&optionsSnapshotAt=${OPTIONS_SNAPSHOT_AT}&optionsScope=${OPTIONS_SCOPE}`,
  ]);
  assert.ok(calls.every(([, signal]) => signal === calls[0][1]));
  assert.equal(container.querySelector("h1").textContent, "既存作品");
  assert.equal(href(container, "通常モードへ戻る"), "/dashboard/edit/video-1");
  assert.equal(container.querySelector("[role=status], form"), null);
  await render({ search: "?privileged=event&ignored=2" });
  assert.equal(calls.length, 3);
});

test("permissions-only and incomplete snapshots cannot enable a form", async (t) => {
  const calls = [];
  const cases = [
    [editPage({ access: access({ sections: enabledSections("permissions"), canEditAnySection: false }) }), options(), /現在の権限では編集できる項目がありません。/],
    [editPage({ membersTruncated: true }), options()],
    [editPage({ collabTruncated: true, permissionSummary: permissionSummary() }), options()],
    [editPage(), options({ customAnswersTruncated: true })], [editPage(), options({ truncated: true })],
    [editPage(), options({ nextOffset: 100 })],
  ];
  const make = ([page, formOptions]) => createVideoEditApi(async (path) => {
    calls.push(path);
    return json(isOptions(path) ? formOptions : page);
  });
  const { render, container } = await mountEdit(t, make(cases[0]));
  for (const fixture of cases) {
    calls.length = 0;
    await render({ api: make(fixture) });
    assert.match(container.textContent, fixture[2] ?? /画面の表示中に問題が発生しました/);
    if (!fixture[2]) assert.doesNotMatch(container.textContent, /既存作品/);
    assert.equal(container.querySelector("form, #video-collab-perms"), null);
    if (!fixture[2]) assert.equal(overview(container), null);
    const [page] = fixture;
    assert.equal(calls.length, page.membersTruncated || page.collabTruncated ? 1 : 2);
  }
});

test("a failing options continuation suppresses private data and preserves distinct failure views", async (t) => {
  const cases = [
    [() => json({}, 401), /ログインが必要です/], [() => json({}, 403), /利用が停止されています/],
    [() => json({ error: "not_found" }, 404), /ページが見つかりません/],
    [() => json({}, 404), /画面の表示中に問題が発生しました/],
    [() => json({ kind: "no_access" }), /画面の表示中に問題が発生しました/],
    [() => json({ error: "read_scope_changed" }, 409), /画面の表示中に問題が発生しました/],
    [() => json({ error: "unavailable" }, 503), /画面の表示中に問題が発生しました/],
    [() => json(options({ customAnswersTruncated: true, truncated: true, nextOffset: 2 })), /画面の表示中に問題が発生しました/],
    [() => json(options({ stagePermissionAnswers: '{"version":1,"answers":[{"id":"stage_permission","label":"Stage","value":"yes"}]}', truncated: true, nextOffset: 2 })), /画面の表示中に問題が発生しました/],
  ];
  const calls = [];
  const make = (reply) => createVideoEditApi(async (path) => {
    calls.push(path);
    if (!isOptions(path)) return json(editPage({
      user: user({ role: "admin" }), access: access({ privilegeMode: "admin" }), permissionSummary: permissionSummary(),
    }));
    return offsetOf(path) === 0 ? json(options({ truncated: true, nextOffset: 1 })) : reply();
  });
  const { container, render } = await mountEdit(t, make(cases[0][0]), { search: "?privileged=admin" });
  assert.equal(href(container, "Discord でログイン"), "/entry?next=%2Fdashboard%2Fedit%2Fvideo-1");
  for (const [reply, notice] of cases) {
    calls.length = 0;
    await render({ api: make(reply) });
    assert.deepEqual(calls.filter(isOptions).map(offsetOf), [0, 1]);
    assert.match(container.textContent, notice);
    assert.doesNotMatch(container.textContent, /既存作品/);
    assert.equal(container.querySelector("form, #video-collab-perms"), null);
    assert.equal(overview(container), null);
    assert.equal(adminMenu(container), null);
  }
});

test("a page response for a different video never starts form options or exposes its header", async (t) => {
  const calls = [];
  const api = createVideoEditApi(async (path) => {
    calls.push(path);
    return json(editPage());
  });
  const { container } = await mountEdit(t, api, { videoId: "video-2" });
  assert.deepEqual(calls, ["/api/personal/edit/video-2"]);
  assert.match(container.textContent, /画面の表示中に問題が発生しました/);
  assert.doesNotMatch(container.textContent, /既存作品/);
  assert.equal(overview(container), null);
});

test("normal overview orders all ten permission labels, links headings and keeps both empty messages", async (t) => {
  const mixed = { ...access().sections, basics: false, credits: false, members: false, primaryEvent: false, permissions: false };
  const { container, render } = await mountEdit(t, editApi(access({ sections: mixed })));
  const panel = overview(container);
  const heading = panel.querySelector("h2.vedit-overview-heading");
  assert.equal(heading.textContent, "現在の編集権限");
  assert.equal(panel.getAttribute("aria-labelledby"), heading.id);
  assert.equal(heading.querySelector("svg").getAttribute("aria-hidden"), "true");
  assert.equal(heading.querySelector("svg").getAttribute("width"), "11");
  const blocks = [...panel.querySelectorAll(".vedit-overview-lists > section.vedit-overview-listBlock")];
  const titles = blocks.map((block) => block.querySelector("h3.vedit-overview-listTitle"));
  assert.deepEqual(titles.map((title) => title.textContent), ["編集可能", "編集不可"]);
  assert.deepEqual(blocks.map((block) => block.getAttribute("aria-labelledby")), titles.map((title) => title.id));
  assert.equal(new Set([heading.id, ...titles.map((title) => title.id)]).size, 3);
  assert.deepEqual(blocks.map((block) => [...block.querySelectorAll(".vedit-overview-list li")].map((li) => li.textContent)), [
    ["提出者情報", "YouTube URL", "紹介文・振り返り", "メンバーチャプター", "公開状態"],
    ["作品タイトル・基本情報", "楽曲・クレジット", "合作メンバー", "所属イベント", "共同編集権限"],
  ]);

  for (const [sections, title, empty] of [
    [enabledSections(), "編集可能", "現在、編集できる項目はありません。"],
    [access().sections, "編集不可", "すべての項目が編集可能です。"],
  ]) {
    await render({ api: editApi(access({ sections })) });
    const message = overview(container).querySelector(".vedit-overview-emptyList");
    assert.equal(message.previousElementSibling.textContent, title);
    assert.equal(message.textContent, empty);
  }
});

test("normal overview keeps the CURRENT owner, event, admin and generic lead precedence", async (t) => {
  const { container, render } = await mountEdit(t, editApi(access()));
  const outsider = { isCreatorOwner: false, isCollaboratorOwner: false, isOwner: false };
  for (const [over, lead] of [
    [{ canOfferEventMode: true, canOfferAdminMode: true }, "所有者向け一般作品権限が適用されています。編集できる項目とできない項目は以下のとおりです。"],
    [{ ownership: outsider, canOfferEventMode: true, canOfferAdminMode: true }, "通常モードでは編集できません。上部からイベント運営権限へ切り替えると、許可された項目を編集できます。"],
    [{ ownership: outsider, canOfferAdminMode: true }, "通常モードでは編集できません。上部から管理者権限へ明示的に切り替えてください。"],
    [{ ownership: outsider }, "現在の通常モードで編集できる項目とできない項目は以下のとおりです。"],
  ]) {
    await render({ api: editApi(access(over)) });
    assert.equal(overview(container).querySelector(".vedit-overview-lead").textContent, lead);
  }
});

test("event overview names distinct editable sources in section order and only falls back for missing titles", async (t) => {
  const eventAccess = access({
    privilegeMode: "event", canOfferEventMode: true,
    sections: { ...access().sections, primaryEvent: false, permissions: false },
    eventTitleForMode: "   共通イベント   ",
    sectionEventSources: {
      basics: { eventId: "second", eventTitle: "  同じ名前 " },
      identity: { eventId: "missing-title", eventTitle: null },
      descriptions: { eventId: "another-id", eventTitle: "同じ名前" },
      members: { eventId: "third", eventTitle: "別イベント" },
      permissions: { eventId: "locked", eventTitle: "ロック済み" },
      unknown: { eventId: "unknown", eventTitle: "不明" },
    },
  });
  const { container, render } = await mountEdit(t, editApi(eventAccess), { search: "?privileged=event" });
  const panel = overview(container);
  assert.ok(panel.classList.contains("vedit-overview-event"));
  assert.equal(panel.querySelector("h2").textContent, "イベント運営権限で編集中");
  assert.equal(panel.querySelector("h2 svg[aria-hidden=true]").getAttribute("width"), "12");
  assert.equal(panel.querySelector(".vedit-overview-eventName").textContent, "権限元イベント: 共通イベント / 同じ名前 / 別イベント");
  assert.equal(panel.querySelector(".vedit-overview-lead").textContent, "項目ごとに異なるイベントの運営権限が適用されています。");

  await render({ api: editApi({ ...eventAccess, sections: enabledSections("identity", "basics"), sectionEventSources: {
    identity: { eventId: "empty", eventTitle: "" }, basics: { eventId: "whitespace", eventTitle: "   " },
  } }) });
  assert.equal(overview(container).querySelector(".vedit-overview-eventName"), null);
  assert.equal(overview(container).querySelector(".vedit-overview-lead").textContent, "付与された運営権限の範囲内でのみ、作品情報を編集できます。");
});

test("admin overview appears between the page header and management card with the CURRENT audit note", async (t) => {
  const api = editApi(access({ privilegeMode: "admin" }), { user: user({ role: "admin" }), permissionSummary: permissionSummary() });
  const { container } = await mountEdit(t, api, { search: "?privileged=admin" });
  const panel = overview(container);
  const following = dom.window.Node.DOCUMENT_POSITION_FOLLOWING;
  assert.ok(panel.classList.contains("vedit-overview-admin"));
  assert.ok(container.querySelector("header").compareDocumentPosition(panel) & following);
  assert.ok(panel.compareDocumentPosition(container.querySelector("#video-collab-perms")) & following);
  assert.equal(panel.querySelector("h2").textContent, "管理者権限で編集中");
  assert.equal(panel.querySelector("h2 svg[aria-hidden=true]").getAttribute("width"), "12");
  assert.equal(panel.querySelector(".vedit-overview-lead").textContent, "提出主体や所属イベントなど、通常では変更できない項目も編集できます。");
  assert.equal(panel.querySelector(".vedit-overview-auditNote").textContent, "管理者権限での変更は監査ログに記録されます。必要な操作のみ行ってください。");
  assert.equal(panel.querySelector("ul, h3, .vedit-overview-eventName"), null);
});

test("admin edit renders the six CURRENT destinations as native links with one active tab", async (t) => {
  const videoId = "v/#?+%";
  const expectedId = "v%2F%23%3F%2B%25";
  const admin = user({ role: "admin" });
  const make = (id, youtubeId) => editApi(access({ privilegeMode: "admin" }), {
    user: admin, video: { ...editPage().video, id, youtube_video_id: youtubeId },
  });
  const { container, render } = await mountEdit(t, make(videoId, "abcdefghijk"), { videoId, search: "?privileged=admin" });
  const menu = adminMenu(container);
  assert.equal(menu.className, "fn-console-resource-tabs");
  assert.equal(container.querySelector("header").nextElementSibling, menu);
  assert.equal(menu.nextElementSibling, overview(container));
  const links = [...menu.querySelectorAll("a")];
  assert.deepEqual(links.map((link) => [link.textContent, link.getAttribute("href")]), [
    ["管理詳細", `/admin/videos/${expectedId}`], ["メンバー", `/admin/videos/${expectedId}/members`],
    ["内容編集", `/dashboard/edit/${expectedId}?privileged=admin`],
    ["編集権限", `/dashboard/edit/${expectedId}/permissions?privileged=admin`],
    ["公開ページ", "/abcdefghijk"], ["監査ログ", `/admin/audit?table=videos&record=${expectedId}`],
  ]);
  assert.deepEqual(links.filter((link) => link.hasAttribute("aria-current")), [links[2]]);
  assert.equal(links[2].getAttribute("aria-current"), "page");
  let intercepted;
  container.addEventListener("click", (event) => {
    intercepted = event.defaultPrevented;
    event.preventDefault(); // Let the test inspect the dispatch without navigating jsdom.
  });
  await act(async () => {
    for (const [index, link] of links.entries()) {
      assert.equal(link.className, `fn-btn fn-btn-sm ${index === 2 ? "fn-btn-primary" : "fn-btn-ghost"}`);
      assert.equal(link.querySelector("svg[aria-hidden=true]").getAttribute("width"), "11");
      intercepted = undefined;
      link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
      assert.equal(intercepted, false, link.getAttribute("href"));
    }
  });

  await render({ api: make(videoId, "//outside.test") });
  assert.equal(href(adminMenu(container), "公開ページ"), "/list");
  await render({ videoId: "video-1", api: make("video-1", "//outside.test") });
  assert.equal(href(adminMenu(container), "公開ページ"), "/video-1");
  await render({ api: createVideoEditApi(() => new Promise(() => {})) }, () => {
    assert.match(container.textContent, /読み込み中/);
    assert.equal(adminMenu(container), null);
  });
});

test("admin navigation requires edit kind and both resolved admin mode and server user role", async (t) => {
  const admin = user({ role: "admin" });
  const adminAccess = access({ privilegeMode: "admin" });
  const adminSwitchAccess = access({ privilegeMode: "admin", sections: enabledSections(), canEditAnySection: false });
  const { container, render } = await mountEdit(t, editApi(access(), { user: user({ role: "user" }) }), { search: "?privileged=admin" });
  assert.ok(overview(container));
  assert.equal(adminMenu(container), null, "requesting admin mode alone does not show the menu");
  for (const [api, search, valid] of [
    [editApi(access({ privilegeMode: "event", canOfferEventMode: true }), { user: admin }), "?privileged=event", true],
    [editApi(adminAccess, { user: user({ role: "user" }) }), "?privileged=admin", false],
    [createVideoEditApi(async () => json({
      kind: "switch_only", user: admin, video: header(), access: adminSwitchAccess, message: "switch_event", events: [],
    })), "?privileged=admin", true],
  ]) {
    await render({ api, search });
    if (valid) assert.ok(overview(container));
    else {
      assert.equal(overview(container), null);
      assert.match(container.textContent, /画面の表示中に問題が発生しました/);
      assert.doesNotMatch(container.textContent, /既存作品/);
    }
    assert.equal(adminMenu(container), null);
  }
});

test("the default edit client renders complete permission counts, names and warnings with a safe resolved-mode link", async (t) => {
  const id = "v/a?b";
  const page = editPage({ access: access({ privilegeMode: "event", canOfferEventMode: true }), permissionSummary: permissionSummary() });
  page.video.id = id;
  const fetch = t.mock.method(globalThis, "fetch", async (path) => json(isOptions(path) ? options() : page));
  const { container } = await mountEdit(t, undefined, { videoId: id, search: "?privileged=event" });
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [path] }) => path), [
    "/api/personal/edit/v%2Fa%3Fb?privileged=event", "/api/personal/edit/v%2Fa%3Fb/form-options?privileged=event",
  ]);
  const card = container.querySelector("#video-collab-perms");
  assert.equal(card.querySelector("h2").textContent, "参加者の編集権限");
  assert.match(card.textContent, /編集権限設定 3人 · X ID連携待ち 1人 · 通知可能 2人/);
  assert.match(card.textContent, /参加者 A、参加者 B、参加者 C/);
  assert.deepEqual([...card.querySelectorAll('[role="status"]')].map((notice) => notice.textContent),
    ["連携待ち連携後に通知できます。", "通知設定を確認"]);
  assert.equal(href(card, "編集できる人を管理"), "/dashboard/edit/v%2Fa%3Fb/permissions?privileged=event");
});

test("a permission-only page can show the empty summary, using the resolved normal mode", async (t) => {
  const page = editPage({
    access: access({ sections: enabledSections("permissions"), canEditAnySection: false }),
    permissionSummary: permissionSummary({ editorCount: 0, unlinkedEditorCount: 0, notifiableEditorCount: 0, displayNames: "", warnings: [] }),
  });
  const api = createVideoEditApi(async (path) => json(isOptions(path) ? options() : page));
  const { container } = await mountEdit(t, api, { search: "?privileged=admin" });
  const card = container.querySelector("#video-collab-perms");
  assert.match(card.textContent, /編集権限設定 0人まだ編集権限を付与された人はいません。/);
  assert.match(container.textContent, /現在の権限では編集できる項目がありません。/);
  assert.equal(overview(container).querySelector(".vedit-overview-list").textContent, "共同編集権限");
  assert.equal(href(card, "編集できる人を管理"), "/dashboard/edit/video-1/permissions");
  assert.equal(container.querySelector("form"), null);
});

test("identity, video, mode and client changes hide snapshots and stop stale reads and continuation", async (t) => {
  const calls = [];
  const fetch = (path, { signal }) => new Promise((resolve) => calls.push({ path, signal, resolve }));
  const api = createVideoEditApi(fetch);
  const { container, render } = await mountEdit(t, api);
  const resolve = (index, payload) => act(async () => calls[index].resolve(json(payload)));
  await resolve(0, editPage());
  await resolve(1, options());
  assert.match(container.textContent, /既存作品/);

  const loading = () => {
    assert.match(container.textContent, /読み込み中/);
    assert.doesNotMatch(container.textContent, /既存作品/);
    assert.equal(overview(container), null);
  };
  await render({ identityKey: "session-2:x-1" }, loading);
  assert.equal(calls[1].signal.aborted, true);
  await render({ videoId: "video-2" }, loading);
  assert.equal(calls[2].signal.aborted, true);
  await resolve(2, editPage());
  assert.equal(calls.length, 4, "a stale page cannot start an options request");

  const second = editPage();
  second.video.id = "video-2";
  await resolve(3, second);
  assert.equal(calls.length, 5, "the next options request waits for the first response");
  await resolve(4, options({ truncated: true, nextOffset: 1 }));
  loading();
  assert.equal(calls[5].path, `/api/personal/edit/video-2/form-options?offset=1&readScope=${READ_SCOPE}&optionsSnapshotAt=${OPTIONS_SNAPSHOT_AT}&optionsScope=${OPTIONS_SCOPE}`);
  await render({ search: "?privileged=event" }, () => {
    loading();
    assert.equal(calls[5].signal.aborted, true, "abort before the mode commit's passive effects");
  });
  await resolve(5, options({ truncated: true, nextOffset: 2 }));
  assert.equal(calls.length, 7, "a stale options response cannot start another request");
  loading();
  await resolve(6, second);
  await resolve(7, options());
  assert.match(container.textContent, /既存作品/);

  await render({ api: createVideoEditApi(fetch) }, loading);
  assert.equal(calls[7].signal.aborted, true);
  await resolve(8, second);
  await resolve(9, options({ truncated: true, nextOffset: 1 }));
  assert.equal(calls[10].path, `/api/personal/edit/video-2/form-options?privileged=event&offset=1&readScope=${READ_SCOPE}&optionsSnapshotAt=${OPTIONS_SNAPSHOT_AT}&optionsScope=${OPTIONS_SCOPE}`);
  await render({ api: createVideoEditApi(() => new Promise(() => {})) }, () => {
    loading();
    assert.equal(calls[10].signal.aborted, true, "abort before the client commit's passive effects");
  });
  await resolve(10, options({ truncated: true, nextOffset: 2 }));
  assert.equal(calls.length, 11, "replacing the client also stops pagination");
  loading();
});


test("MIG-0717 U01c: session A-B-A with both X IDs null rejects late private reads", async (t) => {
  const calls = [];
  const api = createVideoEditApi((path, { signal }) =>
    new Promise((resolve) => calls.push({ path, signal, resolve })));
  const { container, render } = await mountEdit(t, api, { identityKey: "discord-A:null-x" });
  const finish = (index, data) => act(async () => calls[index].resolve(json(data)));
  const privatePage = (owner, name) => editPage({
    video: { ...editPage().video, title: name },
    permissionSummary: permissionSummary({ displayNames: owner + " private collaborators" }),
  });
  const assertLoading = () => {
    assert.match(container.textContent, /読み込み中/);
    assert.equal(overview(container), null);
    assert.equal(adminMenu(container), null);
    assert.equal(container.querySelector("#video-collab-perms"), null);
    assert.doesNotMatch(container.textContent, /PRIVATE-A|PRIVATE-B|private collaborators/);
  };

  await finish(0, privatePage("A", "PRIVATE-A"));
  await finish(1, options());
  assert.match(container.textContent, /PRIVATE-A/);
  assert.match(container.textContent, /A private collaborators/);

  // A -> B: an unassigned X ID alone is not a sufficiently strong identity key.
  await render({ identityKey: "discord-B:null-x" }, assertLoading);
  assert.equal(calls[0].signal.aborted, true);
  await finish(2, privatePage("B", "PRIVATE-B"));
  assert.equal(calls.length, 4, "B options must not start before B page is accepted");

  // B -> A before B's options finish; stale B options cannot publish B's private UI.
  await render({ identityKey: "discord-A:null-x" }, assertLoading);
  assert.equal(calls[3].signal.aborted, true);
  await finish(3, options());
  assertLoading();
  assert.equal(calls.length, 5, "retired B options cannot continue pagination");
  await finish(4, privatePage("A", "PRIVATE-A"));
  await finish(5, options());
  assert.match(container.textContent, /PRIVATE-A/);
  assert.match(container.textContent, /A private collaborators/);
  assert.doesNotMatch(container.textContent, /PRIVATE-B|B private collaborators/);

  // Repeat A -> B -> A with B's page itself arriving after the return to A.
  await render({ identityKey: "discord-B:null-x" }, assertLoading);
  await render({ identityKey: "discord-A:null-x" }, assertLoading);
  assert.equal(calls[6].signal.aborted, true);
  await finish(6, privatePage("B", "PRIVATE-B"));
  assert.equal(calls.length, 8, "retired B page cannot start B options");
  assertLoading();
  await finish(7, privatePage("A", "PRIVATE-A"));
  await finish(8, options());
  assert.match(container.textContent, /PRIVATE-A/);
  assert.doesNotMatch(container.textContent, /PRIVATE-B|B private collaborators/);
  assert.equal(adminMenu(container), null);
  assert.equal(container.querySelector("form"), null);
});

test("MIG-0717 U01c: test-only trusted host versions null-X identity scopes across A-B-A", async (t) => {
  const calls = [];
  const api = createVideoEditApi((path, { signal }) =>
    new Promise((resolve) => calls.push({ path, signal, resolve })));
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  t.after(() => act(async () => root.unmount()));

  const identityKeys = [];
  let changeIdentity = () => {};
  function TestOnlyTrustedHost() {
    const [identity, setIdentity] = React.useState({ session: "discord-A", activeXId: null });
    const [generation, setGeneration] = React.useState(0);
    const identityKey = JSON.stringify([generation, identity.session, identity.activeXId]);
    identityKeys.push(identityKey);
    changeIdentity = (next) => {
      setIdentity(next);
      setGeneration((value) => value + 1);
    };
    return React.createElement(MemoryRouter, null, React.createElement(Edit, {
      api, videoId: "video-1", search: "?privileged=admin", identityKey,
    }));
  }

  await act(async () => {
    flushSync(() => root.render(React.createElement(TestOnlyTrustedHost)));
  });
  const transition = async (session) => act(async () =>
    changeIdentity({ session, activeXId: null }));
  const finish = async (index, payload) =>
    act(async () => calls[index].resolve(json(payload)));
  const privatePage = (owner, title) => editPage({
    user: user({ role: "admin" }),
    access: access({ privilegeMode: "admin" }),
    video: { ...editPage().video, title },
    permissionSummary: permissionSummary({ displayNames: owner + " private collaborators" }),
  });
  const assertLoading = () => {
    assert.match(container.textContent, /読み込み中/);
    assert.doesNotMatch(container.textContent, /PRIVATE-|private collaborators/);
    assert.equal(overview(container), null);
    assert.equal(adminMenu(container), null);
    assert.equal(container.querySelector("form, #video-collab-perms"), null);
  };

  const firstAKey = identityKeys.at(-1);
  await transition("discord-B");
  const bKey = identityKeys.at(-1);
  await transition("discord-A");
  const returnedAKey = identityKeys.at(-1);
  assert.notEqual(firstAKey, returnedAKey, "the host generation must distinguish A -> B -> A even with null X");
  assert.notEqual(bKey, returnedAKey);
  assert.equal(calls.length, 3, "each committed identity generation starts one page request");
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(calls[1].signal.aborted, true);
  assertLoading();

  await finish(0, privatePage("A stale", "PRIVATE-A-STALE"));
  await finish(1, privatePage("B stale", "PRIVATE-B-STALE"));
  assertLoading();
  assert.equal(calls.length, 3, "retired page receipts cannot start options requests");

  await finish(2, privatePage("A", "PRIVATE-A"));
  assert.equal(calls.length, 4, "current A page starts its options request");
  await transition("discord-B");
  assert.equal(calls[3].signal.aborted, true);
  assertLoading();
  await finish(4, privatePage("B", "PRIVATE-B"));
  assert.equal(calls.length, 6, "B page starts its options request");

  await transition("discord-A");
  assert.equal(calls[5].signal.aborted, true);
  assertLoading();
  await finish(3, options({ truncated: true, nextOffset: 1 }));
  await finish(5, options({ truncated: true, nextOffset: 1 }));
  assertLoading();
  assert.equal(calls.length, 7, "retired A/B options cannot continue pagination or publish private UI");

  await finish(6, privatePage("A current", "PRIVATE-A-CURRENT"));
  assert.equal(calls.length, 8, "the current A page alone starts the final options request");
  await finish(7, options());
  assert.match(container.textContent, /PRIVATE-A-CURRENT/);
  assert.match(container.textContent, /A current private collaborators/);
  assert.doesNotMatch(container.textContent, /PRIVATE-A-STALE|PRIVATE-B-STALE|PRIVATE-B|B private collaborators/);
  assert.ok(adminMenu(container), "the current complete admin page may publish its private menu");
  assert.equal(container.querySelector("form"), null, "this checkpoint still does not mount VideoForm");
});

test("MIG-0717 U02b2b preserves the CURRENT neutral EmptyState structure and spacing for not_found", async (t) => {
  const api = createVideoEditApi(async () => json({ error: "not_found" }, 404));
  const { container } = await mountEdit(t, api);
  const outer = container.querySelector(".fn-public-container.fn-page");
  assert.ok(outer);
  assert.equal(outer.style.paddingBlock, "48px 64px");
  const panel = outer.querySelector("section.fn-empty-state.empty-state-empty.empty-state-tone-neutral");
  assert.ok(panel);
  assert.equal(panel.querySelector("h2.empty-state-title")?.textContent, "ページが見つかりません");
  assert.ok(panel.querySelector(".empty-state-icon[aria-hidden]"));
  assert.equal(panel.querySelector(".empty-state-description")?.textContent,
    "URL を確認するか、トップページから再度お探しください。");
  const action = panel.querySelector(".empty-state-actions a");
  assert.ok(action);
  assert.equal(action.getAttribute("href"), "/");
  assert.equal(action.textContent.trim(), "トップへ戻る");
  assert.ok(action.classList.contains("fn-btn-primary"));
  assert.equal(panel.querySelector("h1"), null);
  assert.equal(container.querySelector(".fn-page--video-edit"), null);
});

test("MIG-0717 U01b: option traversal requires the complete existing attachment prefix from the edit page", async () => {
  const attached = { eventIds: ["z", "a", "legacy-missing"], events: [
    { id: "z", title: "primary first" }, { id: "a", title: "attached" },
  ] };
  const a = { ...eventOption("a"), title: "attached" }, z = { ...eventOption("z"), title: "primary first" }, other = eventOption("open");
  const full = options({ eventOptions: [a, z, other] });
  const cases = [
    [attached, [full], "ok", [0]],
    [attached, [options({ eventOptions: [z, a], truncated: true, nextOffset: 1 }),
      options({ eventOptions: [other] })], "ok", [0, 1]],
    [attached, [options({ eventOptions: [a, other] })], "unavailable", [0]],
    [attached, [options({ eventOptions: [a], truncated: true, nextOffset: 1 }),
      options({ eventOptions: [z] })], "unavailable", [0]],
    [attached, [options({ eventOptions: [other, a, z] })], "unavailable", [0]],
    [attached, [options({ eventOptions: [a, a, other] })], "unavailable", [0]],
    [attached, [options({ eventOptions: [a, z, eventOption("legacy-missing")] })], "unavailable", [0]],
    [attached, [options({ eventOptions: [a, z], truncated: true, nextOffset: 1 }),
      options({ eventOptions: [eventOption("legacy-missing")] })], "unavailable", [0, 1]],
    [attached, [options({ eventOptions: [a, z], truncated: true, nextOffset: 1 }),
      options({ eventOptions: [z] })], "unavailable", [0, 1]],
    [{ eventIds: ["legacy-missing"], events: [] }, [options()], "ok", [0]],
    [{ eventIds: ["a", "a"], events: [{ id: "a" }] }, [full], "unavailable", []],
    [{ eventIds: ["a"], events: [{ id: "a" }, { id: "a" }] }, [full], "unavailable", []],
    [{ eventIds: ["a"], events: [{ id: "z" }] }, [full], "unavailable", []],
  ];
  for (const [attachment, pages, expected, expectedOffsets] of cases) {
    const offsets = [];
    const api = createVideoEditApi(async (path) => {
      const offset = offsetOf(path);
      offsets.push(offset);
      return json(pages[offset]);
    });
    const result = await api.getFormOptions("video-1", "normal", READ_SCOPE, new AbortController().signal, attachment);
    assert.equal(result.status, expected);
    assert.deepEqual(offsets, expectedOffsets);
    if (result.status === "ok") assert.deepEqual(result.data.eventOptions,
      pages.flatMap((page) => page.eventOptions));
  }
});

test("MIG-0717 U01b: missing attached form options suppress the private edit shell and stop continuation", async (t) => {
  const calls = [];
  const page = editPage({ eventIds: ["a", "z", "legacy-missing"],
    events: [{ id: "z", title: "primary first" }, { id: "a", title: "attached" }],
    permissionSummary: permissionSummary() });
  const make = (complete) => createVideoEditApi(async (path) => {
    calls.push(path);
    if (!isOptions(path)) return json(page);
    return json(complete ? options({ eventOptions: [
      { ...eventOption("a"), title: "attached" }, { ...eventOption("z"), title: "primary first" }] })
      : options({ eventOptions: [eventOption("a")], truncated: true, nextOffset: 1 }));
  });
  const { container, render } = await mountEdit(t, make(false));
  assert.match(container.textContent, /画面の表示中に問題が発生しました/);
  assert.doesNotMatch(container.textContent, /既存作品/);
  assertUnavailableEditShell(container);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf), [0]);
  calls.length = 0;
  await render({ api: make(true) });
  assert.equal(container.querySelector("h1").textContent, "既存作品");
  assert.ok(container.querySelector("#video-collab-perms"));
  assert.deepEqual(calls.filter(isOptions).map(offsetOf), [0]);
});

test("MIG-0717 U01b: option count must fit the accepting-row cursor", async () => {
  const rows = (prefix, count) => Array.from({ length: count }, (_, i) => eventOption(prefix + i));
  const attachedRows = rows("attached-", 100);
  const attachment = {
    eventIds: attachedRows.map(row => row.id),
    events: attachedRows.map(({ id, title }) => ({ id, title })),
  };
  const cases = [
    [NO_ATTACHMENTS, [options({ eventOptions: rows("a-", 99) })], "ok", [0]],
    [NO_ATTACHMENTS, [options({ eventOptions: rows("a-", 100) })], "unavailable", [0]],
    [NO_ATTACHMENTS, [options({ eventOptions: rows("a-", 101) })], "unavailable", [0]],
    [NO_ATTACHMENTS, [options({ eventOptions: rows("a-", 2), truncated: true, nextOffset: 1 }),
      options()], "unavailable", [0]],
    [NO_ATTACHMENTS, [options({ eventOptions: rows("a-", 101), truncated: true, nextOffset: 100 }),
      options()], "unavailable", [0]],
    [NO_ATTACHMENTS, [options({ eventOptions: rows("a-", 100), truncated: true, nextOffset: 100 }),
      options({ eventOptions: rows("b-", 99) })], "ok", [0, 100]],
    [NO_ATTACHMENTS, [options({ truncated: true, nextOffset: 100 }),
      options({ eventOptions: rows("b-", 2), truncated: true, nextOffset: 101 }),
      options()], "unavailable", [0, 100]],
    [NO_ATTACHMENTS, [options({ truncated: true, nextOffset: 100 }),
      options({ eventOptions: rows("b-", 100) })], "unavailable", [0, 100]],
    [attachment, [options({ eventOptions: [...attachedRows, ...rows("a-", 100)],
      truncated: true, nextOffset: 100 }), options({ eventOptions: rows("b-", 99) })], "ok", [0, 100]],
    [attachment, [options({ eventOptions: [...attachedRows, ...rows("a-", 2)],
      truncated: true, nextOffset: 1 }), options()], "unavailable", [0]],
    [attachment, [options({ eventOptions: attachedRows, truncated: true, nextOffset: 100 }),
      options()], "ok", [0, 100]],
    [attachment, [options({ eventOptions: [...attachedRows, ...rows("a-", 99)] })], "ok", [0]],
  ];
  for (const [attached, pages, expected, expectedOffsets] of cases) {
    const offsets = [];
    const api = createVideoEditApi(async (path) => {
      offsets.push(offsetOf(path));
      return json(pages[offsets.length - 1]);
    });
    const result = await api.getFormOptions("video-1", "normal", READ_SCOPE,
      new AbortController().signal, attached);
    assert.equal(result.status, expected);
    assert.deepEqual(offsets, expectedOffsets);
    if (expected === "ok") assert.deepEqual(result.data.eventOptions,
      pages.flatMap(page => page.eventOptions));
  }
});

test("MIG-0717 U01b: impossible option count hides the private shell before further reads", async (t) => {
  const calls = [];
  const make = (valid) => createVideoEditApi(async (path) => {
    calls.push(path);
    if (!isOptions(path)) return json(editPage({ permissionSummary: permissionSummary() }));
    if (offsetOf(path) === 0) return json(options({
      eventOptions: [eventOption("a"), eventOption("b")],
      truncated: true, nextOffset: valid ? 2 : 1,
    }));
    return json(options());
  });
  const { container, render } = await mountEdit(t, make(false));
  assert.match(container.textContent, /画面の表示中に問題が発生しました/);
  assert.doesNotMatch(container.textContent, /既存作品/);
  assertUnavailableEditShell(container);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf), [0]);
  calls.length = 0;
  await render({ api: make(true) });
  assert.equal(container.querySelector("h1").textContent, "既存作品");
  assert.ok(container.querySelector("#video-collab-perms"));
  assert.deepEqual(calls.filter(isOptions).map(offsetOf), [0, 2]);
});

test("MIG-0717 U02c: join actual page/options reads and project all CURRENT form inputs without mounting", async () => {
  const video={...editPage().video,updated_at:42,scheduling_type:"slotted",primary_event_id:"e/1",
    collaboration_type:"collab",part:"部A",creator_display_name:"作者",creator_x_user_id:"creator",
    creator_icon_url:"/icon",creator_profile_text:"",creator_youtube_channel_url:"https://www.youtube.com/@creator",
    creator_other_social_links:"[]",music:"曲",music_reference_url:"https://example.invalid/music",credit:"credit",
    intro_comment:"紹介",highlights:"見所",production_story:"制作",closing_comment:"最後"};
  const sections=enabledSections("basics","descriptions","primaryEvent");
  const a=access({privilegeMode:"event",sections,ownership:{isOwner:false,isCreatorOwner:false,isCollaboratorOwner:false},
    membershipHint:"outsider",canOfferEventMode:true,eventId:"e/1",eventTitleForMode:"権限元",
    sectionEventSources:{basics:{eventId:"e/2",eventTitle:"別イベント"},descriptions:{eventId:"e/1",eventTitle:null}}});
  const page=editPage({video,access:a,user:user({active_x_user_id:"viewer"}),eventIds:["e/1","missing"],events:[{id:"e/1",title:"所属"}],
    members:[{name:"共同制作者",x_user_id:"member",role:"役割",comment:"コメント",can_edit:1,is_public_member:1}],
    isCollab:true,disabledSections:["submitter","members"],disabledFields:[
      "submitter.display_name","submitter.icon_url","submitter.profile_text","submitter.youtube_channel_url",
      "submitter.other_social_links","video.youtube_url","video.music","video.credit","chapters","members"],
    canEditEvents:true,canChangeSubmitter:false,softwareLabel:"Tool",defaultProfile:{display_name:"既定",icon_url:null,
      profile_text:null,youtube_channel_url:null,other_social_links:null},xIdOptions:[{id:"viewer",x_name:"Viewer"}]});
  const first=options({eventOptions:[{...eventOption("e/1"),title:"所属"},eventOption("e/2")],truncated:true,nextOffset:1,
    customAnswers:{"e/1:q":"one"},stagePermissionAnswers:'{"version":1,"answers":[{"id":"stage_permission","label":"権利確認","value":"yes"}]}',
    softwareSuggestions:["Tool"],iconCandidates:["/icon"],channelCandidates:["https://www.youtube.com/@creator"]});
  const last=options({eventOptions:[eventOption("e/3")],customAnswers:{"e/3:q":["two","three"]},
    stagePermissionAnswers:first.stagePermissionAnswers,softwareSuggestions:["ignored"]});
  const calls=[];
  const api=createVideoEditApi(async(path,init)=>{
    calls.push([path,init]);
    return json(!isOptions(path)?page:offsetOf(path)===0?first:last);
  });
  const result=await readEditSnapshot({api,videoId:video.id,mode:"event",signal:new AbortController().signal});
  assert.equal(result.status,"ok");
  assert.equal(result.data.kind,"editable");
  assert.equal(calls.length,3);
  assert.ok(calls.every(([,init])=>init.method==="GET"&&init.cache==="no-store"));
  const input=buildEditFormInput(result.data,"https://public.example.invalid");
  assert.ok(input);
  assert.equal(input.mode,"edit");assert.equal(input.videoId,video.id);
  assert.equal(input.draftAuthUserId,page.user.id);assert.equal(input.activeXId,"viewer");
  assert.equal(input.schedulingType,"slotted");assert.equal(input.editPrivilegeMode,"event");
  assert.deepEqual(input.disabledSections,page.disabledSections);assert.deepEqual(input.disabledFields,page.disabledFields);
  assert.equal(input.canEditEvents,true);assert.equal(input.canChangeSubmitter,false);
  assert.deepEqual(input.initial,{
    updated_at:42,display_name:"作者",creator_x_user_id:"creator",icon_url:"/icon",profile_text:"",
    youtube_channel_url:video.creator_youtube_channel_url,other_social_links:"[]",title:video.title,
    youtube_url:"https://www.youtube.com/watch?v=abcdefghijk",music:"曲",music_reference_url:video.music_reference_url,
    credit:"credit",intro_comment:"紹介",used_software:"Tool",custom_question_answers_json:first.stagePermissionAnswers,
    custom_answers:{"e/1:q":"one","e/3:q":["two","three"]},highlights:"見所",production_story:"制作",closing_comment:"最後",
    is_collab:true,members:page.members,event_ids:["e/1","missing"],part:"部A",
  });
  assert.deepEqual(input.eventOptions.map(e=>[e.id,e.youtube_description_event_url]),[
    ["e/1","https://public.example.invalid/event/e%2F1"],["e/2","https://public.example.invalid/event/e%2F2"],
    ["e/3","https://public.example.invalid/event/e%2F3"],
  ]);
  assert.deepEqual(input.softwareSuggestions,["Tool"]);assert.deepEqual(input.iconCandidates,first.iconCandidates);
  assert.deepEqual(input.channelCandidates,first.channelCandidates);assert.deepEqual(input.defaultProfile,page.defaultProfile);
  assert.equal(input.youtubeDescriptionEventId,"e/1");
  assert.equal(input.youtubeDescriptionContext.creator_x_id,"creator");
  assert.deepEqual(input.permissionView.basics,{editable:true,source:"event_staff",reason:"allowed",
    label:"作品タイトル・基本情報",eventId:"e/2",eventTitle:"別イベント"});
  assert.equal(input.permissionView.descriptions.eventTitle,"権限元");
  assert.equal(input.permissionView.youtube.reason,"event_permission_denied");
  assert.equal(input.submitBlockedReason,undefined);
  for(const origin of ["", "/relative", "javascript:bad", "https://user:pass@example.invalid","https://example.invalid/path","https://example.invalid/?q=1","https://example.invalid/#x"]){
    assert.equal(buildEditFormInput(result.data,origin),null);
  }
  for(const patch of [{readScope:"b".repeat(64)},{truncated:true},{nextOffset:1},{customAnswersTruncated:true},{attachedOptionsTruncated:true}]){
    assert.equal(buildEditFormInput({...result.data,options:{...result.data.options,...patch}},"https://public.example.invalid"),null);
  }
  assert.equal(buildEditFormInput({...result.data,page:{...page,video:{...video,scheduling_type:"unknown"}}},"https://public.example.invalid"),null);
  assert.equal(buildEditFormInput({kind:"read_only",page:{kind:"no_access",message:"not_editable",public_id:"video-1"}},"https://public.example.invalid"),null);
});
test("MIG-0717 U02c: incomplete or retired option receipts cannot become a joined edit snapshot", async () => {
  for(const patch of [{readScope:"b".repeat(64)},{truncated:true},{nextOffset:1},{customAnswersTruncated:true},{attachedOptionsTruncated:true}]){
    const api={getPage:async()=>({status:"ok",data:editPage()}),
      getFormOptions:async()=>({status:"ok",data:options(patch)})};
    assert.deepEqual(await readEditSnapshot({api,videoId:"video-1",mode:"normal",signal:new AbortController().signal}),{status:"unavailable"});
  }
  const controller=new AbortController();
  const api={getPage:async()=>({status:"ok",data:editPage()}),
    getFormOptions:async()=>{controller.abort();return {status:"ok",data:options()}}};
  assert.deepEqual(await readEditSnapshot({api,videoId:"video-1",mode:"normal",signal:controller.signal}),{status:"unavailable"});
  const denied={kind:"no_access",message:"not_editable",public_id:"video-1"};
  assert.deepEqual(await readEditSnapshot({api:{getPage:async()=>({status:"ok",data:denied}),
    getFormOptions:async()=>{throw Error("no options on denial")}},videoId:"video-1",mode:"normal",signal:new AbortController().signal}),
    {status:"ok",data:{kind:"read_only",page:denied}});
});
test("MIG-0717 U02c: complete joined reads remain a non-mounted shell until trusted host acceptance", async(t)=>{
  const api=createVideoEditApi(async(path)=>json(isOptions(path)?options({customAnswers:{"e:q":"PRIVATE_FORM_VALUE"}}):editPage()));
  const {container}=await mountEdit(t,api);
  assert.match(container.textContent,/既存作品/);
  assert.equal(container.querySelector("form"),null);
  assert.doesNotMatch(container.textContent,/PRIVATE_FORM_VALUE/);
});

test("MIG-0717 U01b: exact attached titles and valid option IDs are required on every receipt", async () => {
  const a={...eventOption("a"),title:"旧タイトル"},z={...eventOption("z"),title:""},
    open=eventOption("open"),later=eventOption("later");
  const attached={eventIds:["z","a","legacy"],events:[{id:z.id,title:z.title},{id:a.id,title:a.title}]};
  const rows=[a,z,open];
  const cases=[
    [attached,[options({eventOptions:rows})],true,[0]],
    [attached,[options({eventOptions:[z,a,open],truncated:true,nextOffset:1}),options({eventOptions:[later]})],true,[0,1]],
    [attached,[options({eventOptions:[{...a,title:"改名済み"},z,open],truncated:true,nextOffset:1}),options()],false,[0]],
    [attached,[options({eventOptions:[a,{...z,title:"空欄ではない"},open]})],false,[0]],
    [attached,[options({eventOptions:[a,z,eventOption("")]})],false,[0]],
    [attached,[options({eventOptions:rows,truncated:true,nextOffset:1}),options({eventOptions:[eventOption("")]})],false,[0,1]],
    [attached,[options({eventOptions:rows,truncated:true,nextOffset:1}),options({eventOptions:[a]})],false,[0,1]],
    [attached,[options({eventOptions:[z,z,open]})],false,[0]],
    [{eventIds:[""],events:[{id:"",title:""}]},[options({eventOptions:[eventOption("")]})],false,[]],
    [{eventIds:Array.from({length:102},(_,i)=>"linked-"+i),events:[]},[options()],false,[]],
    [{eventIds:Array.from({length:101},(_,i)=>"linked-"+i),events:[]},[options()],true,[0]],
    [{eventIds:Array.from({length:101},(_,i)=>"linked-"+i),
      events:Array.from({length:101},(_,i)=>({id:"linked-"+i,title:"title"}))},[options()],false,[]],
  ];
  for(const [attachment,pages,ok,offsets] of cases){
    const seen=[];
    const api=createVideoEditApi(async(path)=>{
      seen.push(offsetOf(path));
      return json(pages[seen.length-1]);
    });
    const result=await api.getFormOptions("video-1","normal",READ_SCOPE,new AbortController().signal,attachment);
    assert.equal(result.status,ok?"ok":"unavailable");
    assert.deepEqual(seen,offsets);
    assert.equal(validJoinedEditOptions(attachment,pages.flatMap(p=>p.eventOptions)),ok);
  }
});

test("MIG-0717 U02c: direct joined receipt and form projection cannot bypass attachment identity or title checks", async () => {
  const a=eventOption("a"),b=eventOption("b");
  const page=editPage({eventIds:["a","legacy"],events:[{id:a.id,title:a.title}]});
  for(const [eventOptions,ok] of [
    [[a,b],true],[[a],true],[[],false],[[b,a],false],[[{...a,title:"different"},b],false],
    [[a,a],false],[[a,eventOption("legacy")],false],[[a,eventOption("")],false],[[a,b,b],false],
  ]){
    const complete=options({eventOptions});
    const snapshot={kind:"editable",page,options:complete};
    const api={getPage:async()=>({status:"ok",data:page}),
      getFormOptions:async()=>({status:"ok",data:complete})};
    const read=await readEditSnapshot({api,videoId:"video-1",mode:"normal",signal:new AbortController().signal});
    assert.equal(read.status,ok?"ok":"unavailable");
    const input=buildEditFormInput(snapshot,"https://public.example.invalid");
    assert.equal(input!==null,ok);
    if(ok)assert.deepEqual(input.initial.event_ids,page.eventIds);
  }
});

test("MIG-0717 U01b: observed attached-title drift suppresses private shell and recovers on fresh complete reads", async(t)=>{
  const calls=[];
  const page=editPage({eventIds:["a"],events:[{id:"a",title:"前のタイトル"}],permissionSummary:permissionSummary()});
  const make=valid=>createVideoEditApi(async(path)=>{
    calls.push(path);
    if(!isOptions(path))return json(page);
    if(offsetOf(path)===0)return json(options({
      eventOptions:[{...eventOption("a"),title:valid?"前のタイトル":"FOREIGN_TITLE"}],
      truncated:true,nextOffset:1,
    }));
    return json(options());
  });
  const {container,render}=await mountEdit(t,make(false));
  assert.match(container.textContent,/画面の表示中に問題が発生しました/);
  assert.doesNotMatch(container.textContent,/既存作品|FOREIGN_TITLE|前のタイトル/);
  assertUnavailableEditShell(container);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf),[0]);
  calls.length=0;
  await render({api:make(true)});
  assert.equal(container.querySelector("h1").textContent,"既存作品");
  assert.ok(container.querySelector("#video-collab-perms"));
  assert.equal(container.querySelector("form"),null);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf),[0,1]);
});


test("MIG-0717 U01b: every option page contains only bounded active general questions of that event", async()=>{
  const question=(id="q",event_id="a",over={})=>({
    id,event_id,question_key:"answer",label:"質問",description:null,type:"select",required:true,
    options:["選択肢"],placeholder:null,max_length:null,sort_order:0,is_active:true,visibility:"private",...over,
  });
  const a=eventOption("a"), b=eventOption("b");
  const variants=[
    [[],true],
    [[question()],true],
    [[question("q","a",{options:[]})],true],
    [[question("q","a",{options:["a ","x".repeat(200)]})],true],
    [[question("q","a",{question_key:"stage_permissionX"})],true],
    [[question("q","a",{options:Array.from({length:50},(_,i)=>"choice"+i)})],true],
    [Array.from({length:18},(_,i)=>question("q"+i,"a",{question_key:"key"+i})),true],
    [[question("q","foreign")],false],
    [[question("q","a",{is_active:false})],false],
    [[question("q","a",{question_key:"stage_permission"})],false],
    [[question("q","a",{question_key:"stage_permission_legacy"})],false],
    [[question(),question("q","a",{question_key:"second"})],false],
    [[question(),question("second")],false],
    [Array.from({length:19},(_,i)=>question("q"+i,"a",{question_key:"key"+i})),false],
    [[question("q","a",{options:[""]})],false],
    [[question("q","a",{options:["duplicate","duplicate"]})],false],
    [[question("q","a",{options:["x".repeat(201)]})],false],
    [[question("q","a",{options:Array.from({length:51},(_,i)=>"choice"+i)})],false],
  ];
  for(const [custom_questions,accepted] of variants){
    const candidate={...a,custom_questions};
    const other={...b,custom_questions:[question("b-q","b")]};
    for(const placement of ["terminal","first","continuation"]){
      const attached=placement==="continuation"?NO_ATTACHMENTS:{eventIds:["a"],events:[{id:a.id,title:a.title}]};
      const pages=placement==="terminal"
        ? [options({eventOptions:[candidate,other]})]
        : placement==="first"
          ? [options({eventOptions:[candidate,other],truncated:true,nextOffset:1}),options()]
          : [options({eventOptions:[other],truncated:true,nextOffset:1}),options({eventOptions:[candidate]})];
      let calls=0;
      const api=createVideoEditApi(async(_path,init)=>{
        assert.equal(init.method,"GET");
        return json(pages[calls++]);
      });
      const result=await api.getFormOptions("video-1","normal",READ_SCOPE,new AbortController().signal,attached);
      assert.equal(calls,placement==="terminal"||(!accepted&&placement==="first")?1:2);
      if(!accepted) assert.deepEqual(result,{status:"unavailable"});
      else {
        assert.equal(result.status,"ok");
        assert.deepEqual(result.data.eventOptions,pages.flatMap(p=>p.eventOptions));
        assert.equal(result.data.truncated,false);
        assert.equal(result.data.nextOffset,null);
      }
    }
    // Complete injected options use the same predicate at the joined seam.
    assert.equal(validJoinedEditOptions({eventIds:["a"],events:[{id:a.id,title:a.title}]},[candidate,other]),accepted);
  }
});

test("MIG-0717 U02c: joined read and future VideoForm projection refuse invalid question inventories", async()=>{
  const a=eventOption("a"), page=editPage({eventIds:["a"],events:[{id:a.id,title:a.title}]});
  const q={id:"q",event_id:"a",question_key:"answer",label:"質問",description:null,type:"text",required:false,
    options:[],placeholder:null,max_length:null,sort_order:0,is_active:true,visibility:"private"};
  for(const [questions,ok] of [
    [[q],true],[[],true],[[{...q,event_id:"foreign"}],false],[[{...q,is_active:false}],false],
    [[{...q,question_key:"stage_permission_1"}],false],[[q,{...q,id:"q2"}],false],
    [[{...q,options:["","x"]}],false],[[{...q,options:["x","x"]}],false],
  ]){
    const complete=options({eventOptions:[{...a,custom_questions:questions}]});
    const api={getPage:async()=>({status:"ok",data:page}),getFormOptions:async()=>({status:"ok",data:complete})};
    const read=await readEditSnapshot({api,videoId:"video-1",mode:"normal",signal:new AbortController().signal});
    assert.equal(read.status,ok?"ok":"unavailable");
    const input=buildEditFormInput({kind:"editable",page,options:complete},"https://public.example.invalid");
    assert.equal(input!==null,ok);
    if(ok)assert.deepEqual(input.eventOptions[0].custom_questions,questions);
  }
});


test("MIG-0717 U02c: canEditAnySection must equal the eight CURRENT editable form sections", async () => {
  const keys = ["identity", "basics", "youtube", "credits", "descriptions", "members", "memberChapters", "primaryEvent"];
  for (let mask = 0; mask < (1 << keys.length); mask++) {
    const formFlags = Object.fromEntries(keys.map((key, index) => [key, Boolean(mask & (1 << index))]));
    const sections = { ...enabledSections(), visibility: true, permissions: true, ...formFlags };
    const expected = keys.some(key => sections[key]);
    for (const reported of [expected, !expected]) {
      const page = editPage({ access: access({ sections, canEditAnySection: reported }) });
      let optionsReads = 0;
      const api = {
        getPage: async () => ({ status: "ok", data: page }),
        getFormOptions: async () => { optionsReads++; return { status: "ok", data: options() }; },
      };
      const read = await readEditSnapshot({ api, videoId: "video-1", mode: "normal", signal: new AbortController().signal });
      assert.equal(read.status, reported === expected ? "ok" : "unavailable");
      assert.equal(optionsReads, reported === expected ? 1 : 0);
      const projected = buildEditFormInput({ kind: "editable", page, options: options() }, "https://public.example.invalid");
      assert.equal(projected !== null, reported === expected);
    }
  }
  const switchPage = reported => ({
    kind: "switch_only", user: user({ role: "admin" }), video: header(), events: [], message: "switch_admin",
    access: access({ canOfferAdminMode: true, sections: enabledSections(), canEditAnySection: reported }),
  });
  for (const [reported, expected] of [[false, true], [true, false]]) {
    const page = switchPage(reported);
    const result = await readEditSnapshot({
      api: { getPage: async () => ({ status: "ok", data: page }), getFormOptions: async () => assert.fail("switch-only never reads options") },
      videoId: "video-1", mode: "normal", signal: new AbortController().signal,
    });
    assert.equal(result.status === "ok", expected);
    if (expected) assert.equal(result.data.kind, "read_only");
  }
});

test("MIG-0717 U01b: requested privilege and returned role/offer resolve the same edit mode", async () => {
  const modes = ["normal", "admin", "event"];
  for (const requested of modes) for (const resolved of modes) {
    for (const role of ["admin", "user", "moderator"]) for (const offered of [false, true]) {
      const expected = requested === "admin" && role === "admin" ? "admin"
        : requested === "event" && offered ? "event" : "normal";
      const a = access({ privilegeMode: resolved, canOfferEventMode: offered,
        canOfferAdminMode: role === "admin" && resolved !== "admin" });
      for (const kind of ["edit", "switch_only"]) {
        const pageAccess = kind === "edit" ? a : access({ ...a, sections: enabledSections(), canEditAnySection: false });
        const page = kind === "edit" ? editPage({ user: user({ role }), access: pageAccess }) : {
          kind, user: user({ role }), access: pageAccess, video: header(), events: [], message: "switch_admin",
        };
        const calls = [];
        const api = {
          getPage: async (id, mode, signal) => { calls.push(["page", id, mode, signal]); return {status:"ok",data:page}; },
          getFormOptions: async (id, mode, scope, signal) => { calls.push(["options",id,mode,signal]); return {status:"ok",data:options()}; },
        };
        const signal = new AbortController().signal;
        const result = await readEditSnapshot({api,videoId:"video-1",mode:requested,signal});
        if (resolved !== expected) {
          assert.deepEqual(result,{status:"unavailable"});
          assert.equal(calls.length,1);
        } else {
          assert.equal(result.status,"ok");
          assert.equal(result.data.kind,kind === "edit" ? "editable" : "read_only");
          assert.equal(calls.length,kind === "edit" ? 2 : 1);
        }
        assert.ok(calls.every(call => call[1] === "video-1" && call[2] === requested && call[3] === signal));
      }
      // Direct projection lacks a request context; it can still refuse a
      // resolved admin/event mode unsupported by the returned role/offer.
      const projected = buildEditFormInput({kind:"editable",page:editPage({user:user({role}),access:a}),options:options()},"https://public.example.invalid");
      const canProject = resolved === "normal" || (resolved === "admin" && role === "admin") || (resolved === "event" && offered);
      assert.equal(projected !== null,canProject);
    }
  }
});

test("MIG-0717 U01b: a mismatched privileged receipt does not show the private shell or start options", async (t) => {
  const requests = [];
  const make = page => createVideoEditApi(async (path) => {
    requests.push(path);
    return json(isOptions(path) ? options() : page);
  });
  const adminPage = editPage({user:user({role:"admin"}),access:access({privilegeMode:"admin"}),
    video:{...editPage().video,title:"PRIVATE_ADMIN_MODE"}});
  const {container,render} = await mountEdit(t,make(adminPage),{search:""});
  for (const [search,page] of [
    ["",adminPage], ["?privileged=admin&privileged=admin",adminPage],
    ["?privileged=event",adminPage],
    ["?privileged=admin",{...adminPage,user:user({role:"user"})}],
    ["?privileged=event",{...adminPage,access:access({privilegeMode:"event",canOfferEventMode:false})}],
    ["?privileged=admin",{...adminPage,access:access()}],
  ]) {
    requests.length=0;
    await render({api:make(page),search});
    assert.equal(requests.length,1);
    assert.match(container.textContent,/画面の表示中に問題が発生しました/);
    assert.doesNotMatch(container.textContent,/PRIVATE_ADMIN_MODE/);
    assert.equal(overview(container),null);
    assert.equal(adminMenu(container),null);
    assert.equal(container.querySelector("form,#video-collab-perms"),null);
  }
  requests.length=0;
  await render({api:make(adminPage),search:"?privileged=admin"});
  assert.equal(requests.length,2);
  assert.match(container.textContent,/PRIVATE_ADMIN_MODE/);
  assert.ok(adminMenu(container));
  assert.equal(container.querySelector("form"),null);
});

test("MIG-0717 U01b: a foreign question suppresses the edit shell and a coherent fresh read recovers",async(t)=>{
  const a=eventOption("a"), page=editPage({eventIds:["a"],events:[{id:a.id,title:a.title}],permissionSummary:permissionSummary()});
  const q={id:"q",event_id:"a",question_key:"answer",label:"PRIVATE_QUESTION",description:null,type:"text",required:true,
    options:[],placeholder:null,max_length:null,sort_order:0,is_active:true,visibility:"private"};
  const calls=[];
  const make=valid=>createVideoEditApi(async(path)=>{
    calls.push(path);
    if(!isOptions(path))return json(page);
    if(offsetOf(path)===0)return json(options({
      eventOptions:[{...a,custom_questions:[{...q,event_id:valid?"a":"foreign"}]}],truncated:true,nextOffset:1,
    }));
    return json(options());
  });
  const {container,render}=await mountEdit(t,make(false));
  assert.match(container.textContent,/画面の表示中に問題が発生しました/);
  assert.doesNotMatch(container.textContent,/既存作品|PRIVATE_QUESTION/);
  assertUnavailableEditShell(container);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf),[0]);
  calls.length=0;
  await render({api:make(true)});
  assert.equal(container.querySelector("h1").textContent,"既存作品");
  assert.ok(container.querySelector("#video-collab-perms"));
  assert.equal(container.querySelector("form"),null);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf),[0,1]);
});

test("MIG-0717 U01b: edit picker bounds use the creator, not the active viewer", () => {
  const list = (count, prefix) => Array.from({ length: count }, (_, i) => prefix + i);
  for (const creator of [undefined, null, "", "creator", "legacy X"]) {
    for (const software of [[], list(80,"tool"), list(81,"tool"), ["", " raw ", "raw", "raw"]]) {
      for (const icons of [[], list(24,"icon"), list(25,"icon"), [""], ["dup","dup"], [" a ","a"]]) {
        for (const channels of [[], list(24,"channel"), list(25,"channel"), [""], ["dup","dup"]]) {
          const data = options({softwareSuggestions:software,iconCandidates:icons,channelCandidates:channels});
          const bounded = software.length<=80 && icons.length<=24 && channels.length<=24;
          const distinct = new Set(icons).size===icons.length && new Set(channels).size===channels.length;
          const nonempty = [...icons,...channels].every(v=>v!=="");
          const identity = creator===undefined || !!creator || icons.length+channels.length===0;
          assert.equal(validEditPickerOptions(data,creator),bounded&&distinct&&nonempty&&identity);
        }
      }
    }
  }
});

test("MIG-0717 U01b: first-page picker receipt fails before continuation and later repeats stay ignored", async () => {
  const list = (count,prefix) => Array.from({length:count},(_,i)=>prefix+i).reverse();
  const valid = {softwareSuggestions:list(80,"tool-"),iconCandidates:list(24,"icon-"),
    channelCandidates:list(24,"https://www.youtube.com/@creator")};
  const malformed = [
    {softwareSuggestions:list(81,"tool-")},{iconCandidates:list(25,"icon-")},{channelCandidates:list(25,"channel-")},
    {iconCandidates:[""]},{channelCandidates:[""]},{iconCandidates:["dup","dup"]},{channelCandidates:["dup","dup"]},
  ];
  for (const creator of [undefined,null,"","creator"]) {
    const context = creator===undefined ? NO_ATTACHMENTS : {...NO_ATTACHMENTS,video:{creator_x_user_id:creator}};
    const knownAbsent=creator===null||creator==="";
    const cases=[[{},true],[valid,!knownAbsent],
      [{softwareSuggestions:["", " raw ", "raw","raw"]},true],
      ...malformed.map(patch=>[patch,false])];
    for(const [patch,accepted] of cases) for(const paged of [false,true]){
      const first=options({...patch,eventOptions:[eventOption("first")],truncated:paged,nextOffset:paged?1:null});
      // These later fields are repeated, non-authoritative; do not let them
      // overwrite the first page or make a valid first receipt unavailable.
      const last=options({eventOptions:[eventOption("last")],softwareSuggestions:list(81,"later"),
        iconCandidates:["duplicate","duplicate"],channelCandidates:[""]});
      const calls=[];
      const api=createVideoEditApi(async(path,init)=>{
        calls.push(offsetOf(path));assert.equal(init.method,"GET");
        return json(calls.length===1?first:last);
      });
      const result=await api.getFormOptions("video-1","normal",READ_SCOPE,new AbortController().signal,context);
      assert.deepEqual(calls,accepted&&paged?[0,1]:[0]);
      assert.equal(result.status,accepted?"ok":"unavailable");
      if(accepted){
        for(const key of ["softwareSuggestions","iconCandidates","channelCandidates"])assert.deepEqual(result.data[key],first[key]);
        assert.deepEqual(result.data.eventOptions,paged?[...first.eventOptions,...last.eventOptions]:first.eventOptions);
      }
    }
  }
});

test("MIG-0717 U02c: injected options and form projection cannot bypass creator picker consistency", async () => {
  const list=(n,prefix)=>Array.from({length:n},(_,i)=>prefix+i);
  for(const creator of [null,"","creator"]) for(const viewer of [null,"different-viewer"]){
    const page=editPage({user:user({active_x_user_id:viewer}),
      video:{...editPage().video,creator_x_user_id:creator}});
    for(const [patch,ok] of [
      [{},true],[{softwareSuggestions:list(80,"tool")},true],[{softwareSuggestions:list(81,"tool")},false],
      [{iconCandidates:list(24,"icon"),channelCandidates:list(24,"channel")},!!creator],
      [{iconCandidates:[""]},false],[{channelCandidates:["same","same"]},false],
      [{iconCandidates:list(25,"icon")},false],[{channelCandidates:list(25,"channel")},false],
    ]){
      const complete=options(patch);
      let reads=0;
      const api={getPage:async()=>({status:"ok",data:page}),
        getFormOptions:async()=>{reads++;return {status:"ok",data:complete}}};
      const read=await readEditSnapshot({api,videoId:"video-1",mode:"normal",signal:new AbortController().signal});
      assert.equal(reads,1);
      assert.equal(read.status,ok?"ok":"unavailable");
      const input=buildEditFormInput({kind:"editable",page,options:complete},"https://public.example.invalid");
      assert.equal(input!==null,ok);
      if(ok){
        for(const key of ["softwareSuggestions","iconCandidates","channelCandidates"])assert.equal(input[key],complete[key]);
        assert.equal(input.activeXId,viewer??undefined);
        assert.equal(input.initial.creator_x_user_id,creator??undefined);
      }
    }
  }
});

test("MIG-0717 U01b: malformed creator pickers suppress private shell and fresh valid read recovers",async(t)=>{
  const requests=[];
  const make=(creator,patch)=>createVideoEditApi(async(path)=>{
    requests.push(path);
    if(!isOptions(path))return json(editPage({user:user({active_x_user_id:"viewer"}),
      video:{...editPage().video,creator_x_user_id:creator,title:"PRIVATE_EDIT_TITLE"}}));
    return json(offsetOf(path)===0?options({...patch,eventOptions:[eventOption("a")],truncated:true,nextOffset:1}):options());
  });
  const {container,render}=await mountEdit(t,make(null,{iconCandidates:["legacy-icon"]}));
  const unavailable=()=>{
    assert.match(container.textContent,/画面の表示中に問題が発生しました/);
    assert.doesNotMatch(container.textContent,/PRIVATE_EDIT_TITLE/);
    assertUnavailableEditShell(container);
    assert.deepEqual(requests.filter(isOptions).map(offsetOf),[0]);
  };
  unavailable();
  requests.length=0;
  await render({api:make("creator",{channelCandidates:["dup","dup"]})});
  unavailable();
  requests.length=0;
  await render({api:make("creator",{iconCandidates:["legacy-icon"],channelCandidates:["https://www.youtube.com/@creator"]})});
  assert.equal(container.querySelector("h1").textContent,"PRIVATE_EDIT_TITLE");
  assert.equal(container.querySelector("form"),null);
  assert.deepEqual(requests.filter(isOptions).map(offsetOf),[0,1]);
});

test("MIG-0717 U01b: custom answer receipts enforce per-page bounds and CURRENT normalization without repairing keys", async()=>{
  const keys=["e:q","constructor","toString","__proto__","e:legacy:key",""];
  const values=[["a",true],["日本語",true],["a b",true],["",false],[" ",false],[" a",false],["a\u3000",false],
    [[],true],[["a","a","b"],true],[["日本語","a b"],true],[["a",""],false],[[" a"],false],[["a","b "],false]];
  for(const key of keys)for(const [value,valid] of values){
    const data=Object.fromEntries([[key,value]]);
    assert.equal(validEditCustomAnswers(data,true),valid);
    assert.equal(validEditCustomAnswers(data),valid);
    // The Zod record merge may discard __proto__ before the traversal.
    // This is a raw-validator fixture, not a claim about schema retention.
    if(key==="__proto__")continue;
    for(const badPage of [0,1]){
      const calls=[];
      const first=options({truncated:true,nextOffset:1,eventOptions:[eventOption("first")]});
      const terminal=options({eventOptions:[eventOption("last")]});
      const api=createVideoEditApi(async(path)=>{
        const offset=offsetOf(path);calls.push(offset);
        return json({...offset===0?first:terminal,customAnswers:offset===badPage?data:{}});
      });
      const result=await api.getFormOptions("video-1","normal",READ_SCOPE,new AbortController().signal,NO_ATTACHMENTS);
      assert.equal(result.status,valid?"ok":"unavailable");
      assert.deepEqual(calls,valid||badPage===1?[0,1]:[0]);
      if(valid)assert.deepEqual(result.data.customAnswers,data);
    }
  }
  for(const count of [0,1,99,100,101]){
    for(const badPage of [0,1]){
      const answers=Object.fromEntries(Array.from({length:count},(_,i)=>["e:q"+i,"answer"]));
      const other=Object.fromEntries(Array.from({length:100},(_,i)=>["other:q"+i,"other"]));
      const calls=[];
      const api=createVideoEditApi(async(path)=>{
        const offset=offsetOf(path);calls.push(offset);
        return json(options({customAnswers:offset===badPage?answers:other,
          ...(offset===0?{truncated:true,nextOffset:1}:{} )}));
      });
      const r=await api.getFormOptions("video-1","normal",READ_SCOPE,new AbortController().signal,NO_ATTACHMENTS);
      assert.equal(r.status,count<=100?"ok":"unavailable");
      assert.deepEqual(calls,count<=100||badPage===1?[0,1]:[0]);
      if(count<=100){
        assert.equal(Object.keys(r.data.customAnswers).length,count+100);
        assert.equal(validEditCustomAnswers(r.data.customAnswers),true);
      }
    }
  }
});

test("MIG-0717 U02c: joined and projected edit receipts preserve normalized custom answers only",async()=>{
  for(const [data,valid] of [[{},true],[{"e:q":[]},true],[{"e:q":["a","a"]},true],
      [Object.fromEntries(Array.from({length:200},(_,i)=>["e:q"+i,"answer"])),true],
      [{"e:q":""},false],[{"e:q":[" a"]},false],[{"e:q":null},false],[{"e:q":false},false],
      [null,false],[[],false]]){
    const page=editPage(),opts=options({customAnswers:data});
    const api={getPage:async()=>({status:"ok",data:page}),getFormOptions:async()=>({status:"ok",data:opts})};
    const result=await readEditSnapshot({api,videoId:"video-1",mode:"normal",signal:new AbortController().signal});
    assert.equal(result.status,valid?"ok":"unavailable");
    const projected=buildEditFormInput({kind:"editable",page,options:opts},"https://public.example.invalid");
    if(valid)assert.deepEqual(projected.initial.custom_answers,data);
    else assert.equal(projected,null);
  }
});
test("MIG-0717 U01b: invalid answer page suppresses the private shell and fresh read recovers",async(t)=>{
  const calls=[];
  const make=valid=>createVideoEditApi(async(path)=>{
    calls.push(path);
    if(!isOptions(path))return json(editPage({video:{...editPage().video,title:"PRIVATE_EDIT_TITLE"}}));
    const offset=offsetOf(path);
    return json(offset===0?options({truncated:true,nextOffset:1,eventOptions:[eventOption("first")]}):
      options({customAnswers:{"legacy:key":valid?["a","a"]:[" a"]}}));
  });
  const {container,render}=await mountEdit(t,make(false));
  assert.match(container.textContent,/画面の表示中に問題が発生しました/);
  assert.doesNotMatch(container.textContent,/PRIVATE_EDIT_TITLE/);
  assert.equal(overview(container),null);
  assert.equal(container.querySelector("form"),null);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf),[0,1]);
  calls.length=0;
  await render({api:make(true)});
  assert.equal(container.querySelector("h1").textContent,"PRIVATE_EDIT_TITLE");
  assert.equal(container.querySelector("form"),null);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf),[0,1]);
});

test("MIG-0717 U01b/U02c: complete stage answer receipts survive traversal and form projection without repair", async () => {
  const row = { id: "stage_permission", label: "権利確認", value: "許可済み" };
  const pack = answers => JSON.stringify({ version: 1, answers });
  const variants = [
    [null, true], [pack([row]), true],
    [pack([row, { ...row, value: "別イベントの回答" }]), true],
    [pack(Array.from({ length: 4 }, (_, i) => ({ ...row, id: "stage_permission_" + i }))), true],
    [pack([{ ...row, id: "a".repeat(64), value: "内部 空白\n改行" }]), true],
    [JSON.stringify({ version: 1, answers: [row], extra: "future" }), true],
    ["", false], ["{", false], ["null", false], ["[]", false], ["{}", false],
    ['{"stage_permission":"yes"}', false],
    [JSON.stringify({ answers: [row] }), false],
    [JSON.stringify({ version: 2, answers: [row] }), false],
    [JSON.stringify({ version: "1", answers: [row] }), false],
    [pack(null), false], [pack([]), false], [pack([null]), false], [pack([[]]), false],
    [pack(Array.from({ length: 5 }, () => row)), false],
    ...["", " a", "a\n", "a/b", "日本語", "a".repeat(65)].map(id => [pack([{ ...row, id }]), false]),
    ...["label", "value"].flatMap(key => ["", " ", " x", "x\u3000", null, 1, []]
      .map(value => [pack([{ ...row, [key]: value }]), false])),
    ...Object.keys(row).map(key => { const missing = { ...row }; delete missing[key]; return [pack([missing]), false]; }),
  ];
  const page = editPage();
  const first = options({ eventOptions: [eventOption("first")], truncated: true, nextOffset: 1 });
  const terminal = options({ eventOptions: [eventOption("last")] });
  for (const [raw, accepted] of variants) {
    assert.equal(validEditStageAnswers(raw), accepted);
    for (const placement of ["single", "first", "later", "repeated"]) {
      const pages = placement === "single" ? [{ ...terminal, stagePermissionAnswers: raw }]
        : [{ ...first, stagePermissionAnswers: placement === "later" ? null : raw },
          { ...terminal, stagePermissionAnswers: placement === "first" ? null : raw }];
      const calls = [];
      const api = createVideoEditApi(async (path, init) => {
        calls.push(offsetOf(path));
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "error");
        return json(pages[calls.length - 1]);
      });
      const result = await api.getFormOptions("video-1", "normal", READ_SCOPE, new AbortController().signal, NO_ATTACHMENTS);
      const coherent = placement === "single" || placement === "repeated" || raw === null;
      assert.equal(result.status, accepted && coherent ? "ok" : "unavailable");
      assert.deepEqual(calls, placement === "single" || (!accepted && placement !== "later") ? [0] : [0, 1]);
      if (accepted && coherent) assert.equal(result.data.stagePermissionAnswers, raw);
    }
    const complete = options({ stagePermissionAnswers: raw });
    const api = { getPage: async () => ({ status: "ok", data: page }),
      getFormOptions: async () => ({ status: "ok", data: complete }) };
    const joined = await readEditSnapshot({ api, videoId: "video-1", mode: "normal", signal: new AbortController().signal });
    assert.equal(joined.status, accepted ? "ok" : "unavailable");
    const input = buildEditFormInput({ kind: "editable", page, options: complete }, "https://public.example.invalid");
    assert.equal(input !== null, accepted);
    if (accepted) assert.equal(input.initial.custom_question_answers_json, raw ?? undefined);
  }
});


test("MIG-0717 U01b/U02c: complete stage question settings on attached, accepting and joined edit options", async () => {
  const row = { id: "stage_permission", enabled: true, required: true, label: "権利確認", description: "", placeholder: "" };
  const pack = rows => JSON.stringify({ stage_permissions: rows });
  const valid = [null, pack([row]), pack([{ ...row, id: "stage_permission_legacy/a", enabled: false, label: "" }]),
    pack(Array.from({ length: 100 }, (_, i) => ({ ...row, id: "stage_permission_" + i }))),
    JSON.stringify({ stage_permissions: [row], extra: "future" })];
  const invalid = ["", "{", "null", "[]", "{}", '{"stage_permission":{"enabled":true}}',
    pack(null), pack([]), pack([null]), pack([[]]), pack([row, row]),
    pack([{ ...row, id: "ordinary" }]), pack([{ ...row, enabled: "true" }]),
    pack([{ ...row, label: null }]),
    pack(Array.from({ length: 101 }, (_, i) => ({ ...row, id: "stage_permission_" + i }))),
    ...Object.keys(row).map(key => { const copy = { ...row }; delete copy[key]; return pack([copy]); })];
  const attached = { eventIds: ["attached"], events: [{ id: "attached", title: "イベント attached" }] };
  const withSettings = (id, raw) => ({ ...eventOption(id), video_form_settings_json: raw });
  const page = editPage(attached);
  for (const [raw, accepted] of [...valid.map(raw => [raw, true]), ...invalid.map(raw => [raw, false])]) {
    for (const placement of ["attached", "first", "later"]) {
      const first = options({ eventOptions: [
        withSettings("attached", placement === "attached" ? raw : pack([row])),
        withSettings("first", placement === "first" ? raw : pack([row])),
      ], truncated: true, nextOffset: 1 });
      const last = options({ eventOptions: [withSettings("last", placement === "later" ? raw : pack([row]))] });
      const calls = [];
      const api = createVideoEditApi(async (path, init) => {
        calls.push(offsetOf(path));
        assert.equal(init.method, "GET");
        return json(calls.length === 1 ? first : last);
      });
      const result = await api.getFormOptions("video-1", "normal", READ_SCOPE, new AbortController().signal, attached);
      assert.equal(result.status, accepted ? "ok" : "unavailable");
      assert.deepEqual(calls, accepted || placement === "later" ? [0, 1] : [0]);
      const joinedOptions = options({ eventOptions: [...first.eventOptions, ...last.eventOptions] });
      assert.equal(validJoinedEditOptions(attached, joinedOptions.eventOptions), accepted);
      assert.equal(buildEditFormInput({ kind: "editable", page, options: joinedOptions },
        "https://public.example.invalid") !== null, accepted);
      const joined = await readEditSnapshot({
        api: { getPage: async () => ({ status: "ok", data: page }),
          getFormOptions: async () => ({ status: "ok", data: joinedOptions }) },
        videoId: "video-1", mode: "normal", signal: new AbortController().signal,
      });
      assert.equal(joined.status, accepted ? "ok" : "unavailable");
      if (accepted) assert.deepEqual(result.data.eventOptions, joinedOptions.eventOptions);
    }
  }
});

test("MIG-0717 U01b: malformed stage answers suppress the edit shell before continuation; fresh read recovers", async t => {
  const calls = [];
  const stage = JSON.stringify({ version: 1, answers: [{ id: "stage_permission", label: "権利確認", value: "回答" }] });
  const make = valid => createVideoEditApi(async path => {
    calls.push(path);
    if (!isOptions(path)) return json(editPage({ video: { ...editPage().video, title: "PRIVATE_STAGE_EDIT" } }));
    const offset = offsetOf(path);
    return json(options({ stagePermissionAnswers: valid ? stage : '{"version":1,"answers":[{"id":"stage_permission"}]}',
      ...(offset === 0 ? { eventOptions: [eventOption("first")], truncated: true, nextOffset: 1 } : {}) }));
  });
  const { container, render } = await mountEdit(t, make(false));
  assertUnavailableEditShell(container);
  assert.doesNotMatch(container.textContent, /PRIVATE_STAGE_EDIT/);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf), [0]);
  calls.length = 0;
  await render({ api: make(true) });
  assert.equal(container.querySelector("h1")?.textContent, "PRIVATE_STAGE_EDIT");
  assert.equal(container.querySelector("form"), null);
  assert.deepEqual(calls.filter(isOptions).map(offsetOf), [0, 1]);
});

test("MIG-0717 U02c: CURRENT public member inventory stays bounded and distinct from hidden editors", async () => {
  const publicMember = (over = {}) => ({name:"表示メンバー",x_user_id:"member",role:"制作",
    comment:"説明",can_edit:0,is_public_member:1,...over});
  const ordered = [publicMember({x_user_id:"",name:"",role:"",comment:""}),
    publicMember({can_edit:1}),publicMember({name:"同じX ID",can_edit:0})];
  for (const collaboration_type of ["solo","collab","legacy"]) {
    for (const [members,publicAndBounded] of [
      [[],true],[ordered,true],
      [Array.from({length:100},(_,i)=>publicMember({name:"Member "+i})),true],
      [Array.from({length:101},(_,i)=>publicMember({name:"Member "+i})),false],
      [[publicMember({is_public_member:0,can_edit:1,name:"PRIVATE_HIDDEN_EDITOR"})],false],
      [[publicMember({is_public_member:2})],false],
      [[publicMember({is_public_member:-1})],false],
      [[...ordered,publicMember({is_public_member:0})],false],
    ]) {
      for(const isCollab of [false,true]) {
        const page=editPage({video:{...editPage().video,collaboration_type},members,isCollab});
        const valid=publicAndBounded && isCollab===(collaboration_type==="collab" || members.length>0);
        for (const transport of ["http","injected"]) {
          const calls=[];
          const api=transport==="http"?createVideoEditApi(async path=>{
            calls.push(isOptions(path)?"options":"page");
            return json(isOptions(path)?options():page);
          }):{
            getPage:async()=>{calls.push("page");return {status:"ok",data:page}},
            getFormOptions:async()=>{calls.push("options");return {status:"ok",data:options()}},
          };
          const result=await readEditSnapshot({api,videoId:"video-1",mode:"normal",signal:new AbortController().signal});
          assert.equal(result.status,valid?"ok":"unavailable");
          assert.deepEqual(calls,valid?["page","options"]:["page"]);
          if(valid) assert.deepEqual(result.data.page.members,members);
        }
        const projected=buildEditFormInput({kind:"editable",page,options:options()},"https://public.example.invalid");
        if(valid){
          assert.ok(projected);
          assert.deepEqual(projected.initial.members,members);
          assert.equal(projected.initial.is_collab,isCollab);
        }else assert.equal(projected,null);
      }
    }
  }
  for(const patch of [{membersTruncated:true},{collabTruncated:true}]){
    const page=editPage(patch);
    let optionsReads=0;
    const api={getPage:async()=>({status:"ok",data:page}),
      getFormOptions:async()=>{optionsReads++;return {status:"ok",data:options()}}};
    assert.deepEqual(await readEditSnapshot({api,videoId:"video-1",mode:"normal",signal:new AbortController().signal}),
      {status:"unavailable"});
    assert.equal(optionsReads,0);
    assert.equal(buildEditFormInput({kind:"editable",page,options:options()},"https://public.example.invalid"),null);
  }
});

test("MIG-0717 U02c: contradictory public member receipt suppresses private shell before options", async(t)=>{
  const calls=[];
  const good=editPage({video:{...editPage().video,title:"PRIVATE_EDIT_TITLE"},isCollab:true,
    members:[{name:"PUBLIC_MEMBER",x_user_id:"",role:"",comment:"",can_edit:0,is_public_member:1}],
    permissionSummary:permissionSummary()});
  const hidden={...good.members[0],name:"PRIVATE_HIDDEN_EDITOR",can_edit:1,is_public_member:0};
  const bad={...good,members:[...good.members,hidden]};
  const make=page=>createVideoEditApi(async(path)=>{
    calls.push(isOptions(path)?"options":"page");
    return json(isOptions(path)?options():page);
  });
  const {container,render}=await mountEdit(t,make(bad));
  for(const page of [bad,{...good,isCollab:false},{...good,members:Array.from({length:101},()=>good.members[0])}]){
    calls.length=0;
    await render({api:make(page)});
    assert.deepEqual(calls,["page"]);
    assert.match(container.textContent,/画面の表示中に問題が発生しました/);
    assert.doesNotMatch(container.textContent,/PRIVATE_EDIT_TITLE|PRIVATE_HIDDEN_EDITOR|PUBLIC_MEMBER/);
    assert.equal(overview(container),null);
    assert.equal(container.querySelector("form,#video-collab-perms"),null);
  }
  calls.length=0;
  await render({api:make(good)});
  assert.deepEqual(calls,["page","options"]);
  assert.equal(container.querySelector("h1").textContent,"PRIVATE_EDIT_TITLE");
  assert.ok(container.querySelector("#video-collab-perms"));
  assert.equal(container.querySelector("form"),null,"real form mount remains gated by the trusted host");
});

test("MIG-0717 U02c: form restrictions agree with the resolved edit permissions before options or projection", async () => {
  for (const mode of ["normal","event","admin"]) {
    for (const keys of [[],["identity"],["basics","youtube"],["credits","descriptions","members"],
      ["memberChapters","primaryEvent"],Object.keys(access().sections)]) {
      const a = access({ privilegeMode: mode, sections: enabledSections(...keys),
        canOfferEventMode: mode === "event" });
      const u = user({ role: mode === "admin" ? "admin" : "user" });
      const page = editPage({access:a,user:u});
      // A general-owner policy may add conservative restrictions, including
      // a duplicate mandatory field. Preserve exact input rather than infer policy.
      if (mode === "normal") page.disabledFields.push("descriptions.custom_answers",
        "video.music","video.music");
      const patches = [
        [{},true],
        ...page.disabledSections.map(section => [{disabledSections:page.disabledSections.filter(v=>v!==section)},false]),
        [{disabledSections:[...page.disabledSections,"unexpected"]},false],
        ...formControls(a,u).disabledFields.map(field =>
          [{disabledFields:page.disabledFields.filter(v=>v!==field)},false]),
        [{canEditEvents:!page.canEditEvents},false],
        [{canChangeSubmitter:!page.canChangeSubmitter},false],
      ];
      for (const [patch,accepted] of patches) {
        const data = {...page,...patch};
        let calls = 0;
        const api = {getPage:async()=>({status:"ok",data}),
          getFormOptions:async()=>{calls++;return {status:"ok",data:options()}}};
        const result=await readEditSnapshot({api,videoId:"video-1",mode,signal:new AbortController().signal});
        assert.equal(result.status,accepted?"ok":"unavailable");
        assert.equal(calls,accepted?1:0);
        const projected=buildEditFormInput({kind:"editable",page:data,options:options()},"https://public.example.invalid");
        assert.equal(projected!==null,accepted);
        if(accepted){
          assert.deepEqual(projected.disabledSections,data.disabledSections);
          assert.deepEqual(projected.disabledFields,data.disabledFields);
          assert.equal(projected.canEditEvents,data.canEditEvents);
          assert.equal(projected.canChangeSubmitter,data.canChangeSubmitter);
        }
      }
    }
  }
});

test("MIG-0717 U02c: contradictory editor controls hide the private shell and recover only on a complete read", async (t) => {
  const a=access({sections:enabledSections("basics","permissions")});
  const good=editPage({access:a,video:{...editPage().video,title:"PRIVATE_CONTROL_FIXTURE"}});
  let requests=[];
  const make=page=>createVideoEditApi(async path=>{
    requests.push(path);return json(isOptions(path)?options():page);
  });
  const {container,render}=await mountEdit(t,make({...good,canEditEvents:true}));
  assertUnavailableEditShell(container);
  assert.equal(requests.length,1);
  for(const patch of [
    {disabledSections:good.disabledSections.filter(v=>v!=="submitter")},
    {disabledFields:good.disabledFields.filter(v=>v!=="video.youtube_url")},
    {canChangeSubmitter:true},
  ]){
    requests=[];await render({api:make({...good,...patch})});
    assertUnavailableEditShell(container);
    assert.equal(requests.length,1);
    assert.doesNotMatch(container.textContent,/PRIVATE_CONTROL_FIXTURE/);
  }
  requests=[];await render({api:make(good)});
  assert.equal(requests.length,2);
  assert.equal(container.querySelector("h1").textContent,"PRIVATE_CONTROL_FIXTURE");
});

test("MIG-0717 U02c: private editor receipts require a non-banned session and authorized collaborator summary", async () => {
  for (const mode of ["normal", "event", "admin"]) {
    for (const permissions of [false, true]) {
      const a = access({ privilegeMode: mode, canOfferEventMode: mode === "event",
        sections: { permissions } });
      const role = mode === "admin" ? "admin" : "user";
      for (const is_banned of [0, 1, -1, 2, 0.5]) {
        for (const summary of [null, permissionSummary()]) {
          const page = editPage({ access: a, user: user({ role, is_banned }), permissionSummary: summary });
          const allowed = is_banned === 0 && (permissions || summary === null);
          let calls = 0;
          const api = createVideoEditApi(async path => {
            calls++;
            return json(isOptions(path) ? options() : page);
          });
          const result = await readEditSnapshot({ api, videoId: "video-1", mode, signal: new AbortController().signal });
          assert.equal(result.status, allowed ? "ok" : "unavailable");
          assert.equal(calls, allowed ? 2 : 1, "invalid receipt must not read options");
          const projected = buildEditFormInput({ kind: "editable", page, options: options() }, "https://public.example.invalid");
          assert.equal(projected !== null, allowed, "data-only seam uses the same gate");
        }
      }
    }
    for (const is_banned of [0, 1, -1, 2, 0.5]) {
      const page = { kind: "switch_only", user: user({ role: mode === "admin" ? "admin" : "user", is_banned }),
        access: access({ privilegeMode: mode, canOfferEventMode: mode === "event",
          sections: enabledSections(), canEditAnySection: false }),
        video: header(), message: "switch_event", events: [] };
      let calls = 0;
      const api = createVideoEditApi(async () => { calls++; return json(page); });
      const result = await readEditSnapshot({ api, videoId: "video-1", mode, signal: new AbortController().signal });
      assert.equal(result.status, is_banned === 0 ? "ok" : "unavailable");
      assert.equal(calls, 1);
    }
  }
});

test("MIG-0717 U02c: denied summary and banned private receipts never render the edit shell", async (t) => {
  const a = access({ sections: { permissions: false } });
  const good = editPage({ access: a, video: { ...editPage().video, title: "PRIVATE_EDIT_RECEIPT" } });
  const invalid = { ...good, permissionSummary: permissionSummary({ displayNames: "PRIVATE_COLLAB_RECEIPT" }) };
  let requests = [];
  const make = page => createVideoEditApi(async path => {
    requests.push(path); return json(isOptions(path) ? options() : page);
  });
  const { container, render } = await mountEdit(t, make(invalid));
  assertUnavailableEditShell(container);
  assert.doesNotMatch(container.textContent, /PRIVATE_(EDIT|COLLAB)_RECEIPT/);
  assert.equal(requests.length, 1);
  requests = [];
  await render({ api: make({ ...good, user: { ...good.user, is_banned: 1 } }) });
  assertUnavailableEditShell(container);
  assert.doesNotMatch(container.textContent, /PRIVATE_EDIT_RECEIPT/);
  assert.equal(requests.length, 1);
  requests = [];
  await render({ api: make(good) });
  assert.equal(container.querySelector("h1").textContent, "PRIVATE_EDIT_RECEIPT");
  assert.equal(container.querySelector("#video-collab-perms"), null);
  assert.equal(requests.length, 2);
  // A real 403 retains the established banned-state behavior, distinct from
  // a contradictory successful response.
  const denied = await readEditSnapshot({ api: createVideoEditApi(async () => json({ error: "Forbidden" }, 403)),
    videoId: "video-1", mode: "normal", signal: new AbortController().signal });
  assert.equal(denied.status, "banned");
});


test("MIG-0717 U01b: contradictory HTTP status and ok receipts cannot authorize, deny or publish edit data", async () => {
  const signal = new AbortController().signal;
  const invalid = [
    { status: 200, ok: false },
    { status: 401, ok: true },
    { status: 403, ok: true },
    { status: 404, ok: true },
    { status: 503, ok: true },
    { status: 0, ok: false },
    { status: 600, ok: false },
    { status: 200.5, ok: false },
  ];
  for (const [method, args, payload] of [
    ["getPage", ["video-1", "normal", signal], editPage()],
    ["getFormOptions", ["video-1", "normal", READ_SCOPE, signal, NO_ATTACHMENTS], options()],
  ]) {
    for (const scenario of invalid) {
      let calls = 0, bodyReads = 0;
      const api = createVideoEditApi(async () => {
        calls++;
        return {
          status: scenario.status,
          ok: scenario.ok,
          redirected: false,
          type: "basic",
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => { bodyReads++; return scenario.status === 404 ? { error: "not_found" } : payload; },
        };
      });
      assert.deepEqual(await api[method](...args), { status: "unavailable" }, JSON.stringify(scenario));
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0, "contradictory HTTP metadata is rejected before reading private JSON");
    }
  }
});
