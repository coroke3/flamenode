import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { AdminLegacyImportPreviewView, compatibleLegacyImportProgress, verifiedLegacySourceRows } from "../.test-dist/apps/ops/src/routes/admin/AdminLegacyImportPreviewView.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://flamenode.test/admin/import",
});
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const expires = () => Math.floor(Date.now() / 1000) + 3600;
const preview = () => ({
  ok: true, mode: "preview", preview_token: "private-token",
  plan_hash: "private-hash", expires_at: expires(), warnings: ["注意"],
});
const step = { ok: true, mode: "apply", continuation_required: true,
  plan_hash: "private-hash", expires_at: expires(), result: { complete: false },
  progress: { stage: "events", index: 1, completed: 1, total: 2 } };
const committedPending = {
  ok: false, committed: true, kind: "committed_progress_pending", retryable: true,
  requires_repreview: false, plan_hash: "private-hash", attempt: 1,
  progress: { stage: "videos", index: 1, completed: 6, total: 7 },
  result: { complete: false }, message: "private-provider-canary",
};
const reply = (status, data) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json" },
});
async function flush() {
  await React.act(async () => { await new Promise(resolve => setImmediate(resolve)); });
}
async function mount(props = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = async (next) => {
    await React.act(async () => root.render(React.createElement(AdminLegacyImportPreviewView, next)));
    await flush();
  };
  await render(props);
  const renderSync = (next) => flushSync(() => root.render(React.createElement(AdminLegacyImportPreviewView, next)));
  return { host, render, renderSync, cleanup: async () => {
    await React.act(async () => root.unmount());
    host.remove();
  }};
}
async function chooseFiles(ui, files) {
  const inp = ui.host.querySelector('input[type="file"]');
  Object.defineProperty(inp, "files", { configurable: true, value: files });
  await React.act(async () => inp.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
  await flush();
}
async function click(ui, label) {
  const button = [...ui.host.querySelectorAll("button")].find(el => el.textContent.trim() === label);
  assert.ok(button, "button missing: " + label);
  assert.equal(button.disabled, false, "button disabled: " + label);
  await React.act(async () => button.click());
  await flush();
}
const file = new File(["id,title\n1,Alpha"], "legacy.csv", { type: "text/csv" });

test("MIG-0737 U02: SSR and default UI cannot write or disclose credential", async () => {
  const html = renderToStaticMarkup(React.createElement(AdminLegacyImportPreviewView));
  assert.match(html, /書き込み操作は移行ゲート未完了/);
  assert.match(html, /disabled/);
  assert.doesNotMatch(html, /private-token|private-hash/);
  let calls = 0;
  const ui = await mount({ fetchFn: async () => { calls++; return reply(200, preview()); } });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    assert.equal(calls, 1);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
    assert.match(ui.host.textContent, /プレビュー済み/);
    assert.doesNotMatch(ui.host.innerHTML, /private-token|private-hash/);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: opt-in cannot apply without explicit confirmation", async () => {
  const calls = [];
  let confirms = 0;
  const fn = async (_, init) => {
    const mode = init.body.get("mode");
    calls.push(mode);
    return reply(200, mode === "preview" ? preview() : step);
  };
  const ui = await mount({
    fetchFn: fn, allowApply: true, confirmApply: () => { confirms++; return false; },
  });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    assert.equal(confirms, 1);
    assert.deepEqual(calls, ["preview"]);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, false);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: apply sends one step only; continuation requires another click", async () => {
  const requests = [];
  const fn = async (_, init) => {
    const form = init.body;
    requests.push([...form.entries()].map(([k, v]) => [k, typeof v === "string" ? v : v.name]));
    return reply(200, form.get("mode") === "preview" ? preview() : step);
  };
  const ui = await mount({
    fetchFn: fn, allowApply: true, confirmApply: () => true,
  });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], [
      ["mode", "apply"], ["preview_token", "private-token"], ["plan_hash", "private-hash"],
    ]);
    assert.match(ui.host.textContent, /反映進捗: 1\/2/);
    assert.match(ui.host.textContent, /続きの1ステップを承認して実行/);
    assert.equal(requests.length, 2);
    await click(ui, "続きの1ステップを承認して実行");
    assert.equal(requests.length, 3);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: network loss after apply never auto-retries", async () => {
  let calls = 0;
  const fn = async (_, init) => {
    calls++;
    if (init.body.get("mode") === "apply") throw new Error("lost response");
    return reply(200, preview());
  };
  const ui = await mount({ fetchFn: fn, allowApply: true, confirmApply: () => true });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    assert.equal(calls, 2);
    assert.match(ui.host.textContent, /自動再送は行いません/);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: untrusted preview or apply receipt cannot unlock continuation or claim saved progress", async () => {
  for (const stage of ["preview", "apply-success", "apply-recovery"]) {
    for (const [mime, range] of [["text/html", null], ["application/json", "bytes 0-9/10"]]) {
      const calls = [];
      let firstPreview = true;
      const ui = await mount({ allowApply: true, confirmApply: () => true,
        fetchFn: async (_url, init) => {
          const mode = init.body.get("mode");
          calls.push(mode);
          const invalidPreview = stage === "preview" && mode === "preview" && firstPreview;
          if (mode === "preview") firstPreview = false;
          if (mode === "preview" && !invalidPreview) return reply(200, preview());
          const payload = mode === "preview" ? preview() : stage === "apply-recovery" ? committedPending : step;
          return new Response(JSON.stringify(payload), {
            status: mode === "apply" && stage === "apply-recovery" ? 503 : 200,
            headers: { "content-type": mime, ...(range === null ? {} : { "content-range": range }) },
          });
        } });
      try {
        await chooseFiles(ui, [file]);
        await click(ui, "サーバーでプレビュー");
        if (stage === "preview") {
          assert.match(ui.host.textContent, /プレビューに失敗しました/);
          assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
          assert.deepEqual(calls, ["preview"]);
          await click(ui, "サーバーでプレビュー");
          assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, false);
          assert.deepEqual(calls, ["preview", "preview"]);
        } else {
          await click(ui, "確認して1ステップ反映");
          assert.match(ui.host.textContent, /反映結果を確認できません.*自動再送は行いません/);
          assert.doesNotMatch(ui.host.textContent, /ステップ保存済み|反映進捗:|続きの1ステップを承認して実行/);
          assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
          await React.act(async () => ui.host.querySelector("[data-legacy-apply]").click());
          await flush();
          assert.deepEqual(calls, ["preview", "apply"]);
        }
        assert.doesNotMatch(ui.host.innerHTML, /private-token|private-hash|private-provider-canary/);
      } finally { await ui.cleanup(); }
    }
  }
});

test("MIG-0737 U02: file change invalidates preview and disables apply", async () => {
  const fn = async () => reply(200, preview());
  const ui = await mount({ fetchFn: fn, allowApply: true });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, false);
    await chooseFiles(ui, [new File(["x"], "different.json")]);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
    assert.doesNotMatch(ui.host.textContent, /プレビュー済み/);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: committed 409/503 shows saved progress and locks ordinary apply without retry", async () => {
  for (const code of [409, 503]) {
    const requests = [];
    const fn = async (_, init) => {
      const mode = init.body.get("mode");
      requests.push(mode);
      return mode === "preview" ? reply(200, preview()) : reply(code, committedPending);
    };
    const ui = await mount({ fetchFn: fn, allowApply: true, confirmApply: () => true });
    try {
      await chooseFiles(ui, [file]);
      await click(ui, "サーバーでプレビュー");
      await click(ui, "確認して1ステップ反映");
      assert.match(ui.host.textContent, /ステップ保存済み（進捗復旧中）/);
      assert.match(ui.host.textContent, /反映進捗: 6\/7/);
      assert.match(ui.host.textContent, /進捗復旧を確認/);
      assert.doesNotMatch(ui.host.innerHTML, /private-provider-canary|private-token|private-hash/);
      assert.doesNotMatch(ui.host.textContent, /反映処理が終了|反映結果を確認できません/);
      // Even a synthetic change dispatched to a disabled file input cannot clear
      // the same-session committed-progress fence or restore a preview credential.
      assert.equal(ui.host.querySelector('input[type="file"]').disabled, true);
      assert.equal(ui.host.querySelector('input[aria-label="ファイルを追加"]').disabled, true);
      assert.equal(ui.host.querySelector("[data-legacy-remove-file]").disabled, true);
      await appendFiles(ui, [new File(["id"], "blocked-add.csv")]);
      await React.act(async () => ui.host.querySelector("[data-legacy-remove-file]").click());
      await flush();
      assert.doesNotMatch(ui.host.textContent, /blocked-add\.csv/);
      assert.equal(ui.host.querySelector('input[name="range_start_0"]').disabled, true);
      await chooseFiles(ui, [new File(["id,title\n2,Beta"], "other.csv")]);
      assert.match(ui.host.textContent, /ステップ保存済み（進捗復旧中）/);
      assert.match(ui.host.textContent, /反映進捗: 6\/7/);
      assert.match(ui.host.textContent, /legacy\.csv/);
      assert.doesNotMatch(ui.host.textContent, /other\.csv/);
      const previewButton = ui.host.querySelector("[data-legacy-preview]");
      assert.equal(previewButton.disabled, true);
      await React.act(async () => previewButton.click());
      await flush();
      const apply = ui.host.querySelector("[data-legacy-apply]");
      assert.equal(apply.disabled, true);
      await React.act(async () => apply.click());
      await flush();
      assert.deepEqual(requests, ["preview", "apply"]);
    } finally { await ui.cleanup(); }
  }
});

test("MIG-0737 U02: committed final step is recovery pending, not import completion", async () => {
  const fn = async (_, init) => init.body.get("mode") === "preview" ? reply(200, preview()) : reply(503, {
    ...committedPending, progress: { stage: "complete", index: 0, completed: 7, total: 7 },
    result: { complete: true },
  });
  const ui = await mount({ fetchFn: fn, allowApply: true, confirmApply: () => true });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    assert.match(ui.host.textContent, /ステップ保存済み（進捗復旧中）/);
    assert.match(ui.host.textContent, /反映進捗: 7\/7/);
    assert.doesNotMatch(ui.host.textContent, /反映処理が終了|インポート完了/);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: R2 progress failure preserves the latest committed step after a successful step", async () => {
  let applies = 0;
  const fn = async (_, init) => {
    if (init.body.get("mode") === "preview") return reply(200, preview());
    applies++;
    return applies === 1 ? reply(200, { ...step,
      progress: { stage: "videos", index: 0, completed: 5, total: 7 },
    }) : reply(409, committedPending);
  };
  const ui = await mount({ fetchFn: fn, allowApply: true, confirmApply: () => true });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    assert.match(ui.host.textContent, /反映進捗: 5\/7/);
    await click(ui, "続きの1ステップを承認して実行");
    assert.match(ui.host.textContent, /反映進捗: 6\/7/);
    assert.doesNotMatch(ui.host.textContent, /反映進捗: 5\/7|続きの1ステップを承認して実行/);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
    assert.equal(applies, 2);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: ordinary or invalid 409/503 never claims saved progress", async () => {
  for (const [status, payload] of [[409, { ok: false, retryable: true }],
    [503, { ...committedPending, plan_hash: "other-plan" }],
    [409, { ...committedPending, committed: "true" }]]) {
    let applies = 0;
    const fn = async (_, init) => {
      if (init.body.get("mode") === "preview") return reply(200, preview());
      applies++;
      return reply(status, payload);
    };
    const ui = await mount({ fetchFn: fn, allowApply: true, confirmApply: () => true });
    try {
      await chooseFiles(ui, [file]);
      await click(ui, "サーバーでプレビュー");
      await click(ui, "確認して1ステップ反映");
      assert.match(ui.host.textContent, /反映結果を確認できません/);
      assert.doesNotMatch(ui.host.textContent, /ステップ保存済み|反映進捗/);
      assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
      assert.equal(applies, 1);
    } finally { await ui.cleanup(); }
  }
});

test("MIG-0737 U02: late committed progress cannot return after transport/session replacement", async () => {
  let release;
  let signal;
  const previous = async (_, init) => {
    if (init.body.get("mode") === "preview") return reply(200, preview());
    signal = init.signal;
    return new Promise(resolve => { release = resolve; });
  };
  let nextRequests = 0;
  const next = async () => { nextRequests++; return reply(200, preview()); };
  const ui = await mount({ fetchFn: previous, allowApply: true, confirmApply: () => true });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    await ui.render({ fetchFn: next, allowApply: true });
    assert.equal(signal.aborted, true);
    await React.act(async () => release(reply(503, committedPending)));
    await flush();
    assert.doesNotMatch(ui.host.textContent, /ステップ保存済み|反映進捗|プレビュー済み/);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
    assert.equal(nextRequests, 0);
  } finally { await ui.cleanup(); }
});


async function changeRange(ui, name, value) {
  const input = ui.host.querySelector(`input[name="${name}"]`);
  assert.ok(input, "range input missing: " + name);
  assert.equal(input.disabled, false);
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
  await React.act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await flush();
}

test("MIG-0737 U02: manual inclusive ranges preserve RH-002 repeated-file order and blank endpoints", async () => {
  const requests = [];
  const second = new File(["id,title\\n2,Beta"], "second.csv", { type: "text/csv" });
  const ui = await mount({ fetchFn: async (_, init) => {
    requests.push(init.body);
    return reply(200, preview());
  }, allowApply: true });
  try {
    await chooseFiles(ui, [file, second]);
    await changeRange(ui, "range_start_0", "1");
    await changeRange(ui, "range_end_0", "2");
    await changeRange(ui, "range_end_1", "3");
    await click(ui, "サーバーでプレビュー");
    assert.equal(requests.length, 1);
    const form = requests[0];
    assert.deepEqual(form.getAll("files").map(f => f.name), ["legacy.csv", "second.csv"]);
    assert.deepEqual(["range_start_0", "range_end_0", "range_start_1", "range_end_1"].map(k => form.get(k)),
      ["1", "2", "", "3"]);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, false);
    await changeRange(ui, "range_end_0", "4");
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
    assert.match(ui.host.textContent, /入力が変更されたため、プレビューをやり直してください/);
    assert.doesNotMatch(ui.host.textContent, /プレビュー済み（期限/);
    await click(ui, "サーバーでプレビュー");
    assert.equal(requests.length, 2);
    assert.equal(requests[1].get("range_end_0"), "4");
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: invalid ranges cannot preview and new files reset old range indexes", async () => {
  let calls = 0;
  const ui = await mount({ fetchFn: async () => { calls++; return reply(200, preview()); }, allowApply: true });
  try {
    await chooseFiles(ui, [file]);
    await changeRange(ui, "range_start_0", "3");
    await changeRange(ui, "range_end_0", "2");
    assert.equal(ui.host.querySelector("[data-legacy-preview]").disabled, true);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
    assert.match(ui.host.textContent, /終了位置は開始位置以上/);
    assert.equal(calls, 0);
    await changeRange(ui, "range_end_0", "0");
    assert.equal(ui.host.querySelector("[data-legacy-preview]").disabled, true);
    await changeRange(ui, "range_end_0", "4");
    assert.equal(ui.host.querySelector("[data-legacy-preview]").disabled, false);
    await chooseFiles(ui, [new File(["id"], "other.csv")]);
    assert.equal(ui.host.querySelector('input[name="range_start_0"]').value, "");
    assert.equal(ui.host.querySelector('input[name="range_end_0"]').value, "");
    await click(ui, "サーバーでプレビュー");
    assert.equal(calls, 1);
  } finally { await ui.cleanup(); }
});


const candidateRows = [{ source_key: "質問候補", non_empty_rows: 2 }, { source_key: "__proto__", non_empty_rows: 1 }];
const buttonNamed = (ui, label) => [...ui.host.querySelectorAll("button")].find(el => el.textContent.trim() === label);
const fieldNamed = (ui, key) => [...ui.host.querySelectorAll("[data-legacy-field-mapping] fieldset")]
  .find(el => el.querySelector("legend").textContent === key);
async function chooseMapping(ui, key, action) {
  const radio = fieldNamed(ui, key).querySelector(`input[value="${action}"]`);
  await React.act(async () => radio.click());
  await flush();
}
async function questionLabel(ui, key, value) {
  const input = fieldNamed(ui, key).querySelector('input[type="text"]');
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set;
  await React.act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await flush();
}

test("MIG-0737 U02: optional mapping uses CURRENT default ignore, edits retire preview, explicit choices require repreview", async () => {
  const requests = [];
  const ui = await mount({ allowApply: true, confirmApply: () => true, fetchFn: async (_, init) => {
    requests.push(init.body);
    if (init.body.get("mode") === "apply") return reply(200, { ok: true, continuation_required: false });
    const first = requests.length === 1;
    return reply(200, { ...preview(), preview_token: first ? "old-secret" : "new-secret",
      video_custom_field_candidates: first ? candidateRows : [] });
  } });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    assert.deepEqual(JSON.parse(requests[0].get("video_custom_field_decisions")), []);
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, false);
    assert.equal(ui.host.querySelectorAll("[data-legacy-field-mapping] fieldset").length, 2);
    assert.equal(fieldNamed(ui, "質問候補").querySelectorAll("input:checked").length, 0);
    const oldApply = buttonNamed(ui, "確認して1ステップ反映");
    await React.act(async () => {
      fieldNamed(ui, "質問候補").querySelector('input[value="custom_question"]').click();
      oldApply.click();
    });
    await flush();
    assert.equal(requests.length, 1, "retired preview cannot dispatch in same batch");
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, true);
    assert.equal(buttonNamed(ui, "サーバーでプレビュー").disabled, true);
    assert.match(ui.host.textContent, /入力が変更されたため/);
    await questionLabel(ui, "質問候補", "  質問😀  ");
    await chooseMapping(ui, "__proto__", "ignore");
    await click(ui, "サーバーでプレビュー");
    assert.deepEqual(JSON.parse(requests[1].get("video_custom_field_decisions")), [
      { source_key: "質問候補", action: "custom_question", question_label: "質問😀" },
      { source_key: "__proto__", action: "ignore" },
    ]);
    assert.equal(ui.host.querySelector("[data-legacy-field-mapping]"), null);
    await click(ui, "確認して1ステップ反映");
    assert.deepEqual([...requests[2].entries()], [["mode", "apply"], ["preview_token", "new-secret"], ["plan_hash", "private-hash"]]);
    assert.doesNotMatch(ui.host.innerHTML, /old-secret|new-secret|private-hash/);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: validation candidates allow explicit mapping but never grant apply; file/session replacement clears choices", async () => {
  const requests = [];
  const fetchFn = async (_, init) => {
    requests.push(init.body);
    return reply(422, { ok: false, mode: "preview", video_custom_field_candidates: candidateRows,
      preview_token: "forged-secret", plan_hash: "forged-hash", message: "private-provider-canary" });
  };
  const ui = await mount({ fetchFn, allowApply: true });
  try {
    await chooseFiles(ui, [file]);
    await click(ui, "サーバーでプレビュー");
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, true);
    assert.doesNotMatch(ui.host.innerHTML, /forged-secret|forged-hash|private-provider-canary/);
    await click(ui, "表示中の列をすべて無視として再プレビュー");
    await click(ui, "サーバーでプレビュー");
    assert.deepEqual(JSON.parse(requests[1].get("video_custom_field_decisions")), candidateRows.map(({ source_key }) => ({ source_key, action: "ignore" })));
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, true);
    assert.equal(fieldNamed(ui, "__proto__").querySelector('input[value="ignore"]').checked, true);
    await chooseFiles(ui, [new File(["id"], "other.csv")]);
    assert.equal(ui.host.querySelector("[data-legacy-field-mapping]"), null);
    await click(ui, "サーバーでプレビュー");
    assert.deepEqual(JSON.parse(requests[2].get("video_custom_field_decisions")), []);
    await ui.render({ fetchFn: async () => reply(200, preview()), allowApply: true });
    assert.equal(ui.host.querySelector("[data-legacy-field-mapping]"), null);
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, true);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: malformed candidate metadata denies preview and overflow never truncates optional mapping list", async () => {
  for (const candidates of [[{ source_key: "bad ", non_empty_rows: 1 }],
    [{ source_key: "x", non_empty_rows: 0 }], [candidateRows[0], candidateRows[0]]]) {
    const ui = await mount({ allowApply: true, fetchFn: async () => reply(200, { ...preview(), video_custom_field_candidates: candidates }) });
    try {
      await chooseFiles(ui, [file]);
      await click(ui, "サーバーでプレビュー");
      assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, true);
      assert.equal(ui.host.querySelector("[data-legacy-field-mapping]"), null);
      assert.match(ui.host.textContent, /追加列の情報を確認できません/);
    } finally { await ui.cleanup(); }
  }
  for (const required of [false, true]) {
    const candidates = Array.from({ length: 51 }, (_, i) => ({ source_key: "field_" + i, non_empty_rows: 1 }));
    const ui = await mount({ allowApply: true, fetchFn: async () => reply(200, { ...preview(), requires_field_mapping: required, video_custom_field_candidates: candidates }) });
    try {
      await chooseFiles(ui, [file]);
      await click(ui, "サーバーでプレビュー");
      assert.equal(ui.host.querySelector("[data-legacy-field-mapping]"), null);
      assert.match(ui.host.textContent, /追加列が50件を超えています/);
      assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, required);
    } finally { await ui.cleanup(); }
  }
});


test("MIG-0737 U02: estimated chunk options set inclusive ranges, retire credentials and never auto-submit", async () => {
  const file = new File(["id,title\n" + Array.from({ length: 251 }, (_, i) => i + ",row").join("\n")], "large.csv");
  const calls = [];
  const ui = await mount({ allowApply: true, confirmApply: () => true, fetchFn: async (_, init) => {
    calls.push(init.body);
    return reply(200, preview());
  } });
  const getRange = () => ["range_start_0", "range_end_0"].map(name => ui.host.querySelector('input[name="' + name + '"]').value);
  try {
    await chooseFiles(ui, [file]);
    await flush();
    assert.match(ui.host.textContent, /推定 251 行/);
    const size = ui.host.querySelector('select[aria-label="提案チャンクサイズ"]');
    assert.deepEqual([...size.options].map(o => o.value), ["50", "100", "150", "250"]);
    await click(ui, "サーバーでプレビュー");
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, false);
    await click(ui, "先頭250行を入力");
    assert.deepEqual(getRange(), ["1", "250"]);
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, true);
    assert.equal(calls.length, 1);
    await click(ui, "次のチャンクを入力");
    assert.deepEqual(getRange(), ["251", "251"]);
    assert.equal(buttonNamed(ui, "次のチャンクを入力").disabled, true);
    await React.act(async () => {
      size.value = "100";
      size.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    await flush();
    assert.deepEqual(getRange(), ["251", "251"], "size change preserves manual range");
    await click(ui, "先頭100行を入力");
    await click(ui, "次のチャンクを入力");
    assert.deepEqual(getRange(), ["101", "200"]);
    assert.equal(calls.length, 1);
    await click(ui, "サーバーでプレビュー");
    assert.deepEqual([calls[1].get("range_start_0"), calls[1].get("range_end_0")], ["101", "200"]);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: retiring file selection stops stale row estimates and later file reads; oversized files not decoded", async () => {
  let release, secondReads = 0, oversizedReads = 0, calls = 0;
  const slow = new File(["id"], "slow.csv");
  Object.defineProperty(slow, "text", { value: () => new Promise(resolve => { release = resolve; }) });
  const second = new File(["id"], "second.csv");
  Object.defineProperty(second, "text", { value: async () => { secondReads++; return "id\n1"; } });
  const oversized = new File([new Uint8Array(2 * 1024 * 1024 + 1)], "large.csv");
  Object.defineProperty(oversized, "text", { value: async () => { oversizedReads++; return "id\n1"; } });
  const ui = await mount({ fetchFn: async () => { calls++; return reply(200, preview()); } });
  try {
    await chooseFiles(ui, [slow, second]);
    await chooseFiles(ui, [new File(["id\n1"], "fresh.csv")]);
    await React.act(async () => release("id\n" + "1\n".repeat(500)));
    await flush();
    assert.equal(secondReads, 0);
    assert.match(ui.host.textContent, /推定 1 行/);
    assert.doesNotMatch(ui.host.textContent, /推定 500 行/);
    assert.equal(ui.host.querySelector("[data-legacy-chunk-suggestions]"), null);
    await chooseFiles(ui, [oversized]);
    assert.equal(oversizedReads, 0);
    assert.match(ui.host.textContent, /行数を推定できませんでした/);
    assert.equal(calls, 0);
  } finally { await ui.cleanup(); }
});


test("MIG-0737 U02: oversized multipart selection blocks preview until files are removed", async () => {
  const MiB=1024*1024;
  const files=[
    new File([new Uint8Array(2*MiB)],"first.csv"),
    new File([new Uint8Array(2*MiB)],"second.csv"),
    new File(["x"],"third.csv"),
  ];
  const over=new File([new Uint8Array(2*MiB+1)],"oversized.csv");
  let reads=0,calls=0;
  for(const item of [...files,over])Object.defineProperty(item,"text",{value:async()=>{reads++;return "id\n1"}});
  const ui=await mount({allowApply:true,fetchFn:async(path,init)=>{
    calls++;assert.equal(path,"/api/admin/import/legacy");
    assert.equal(init.body.get("mode"),"preview");
    assert.deepEqual(init.body.getAll("files").map(f=>f.name),["first.csv","second.csv"]);
    return reply(200,preview());
  }});
  const blocked=async(message)=>{
    assert.match(ui.host.querySelector('[role="alert"]').textContent,message);
    assert.equal(ui.host.querySelector("[data-legacy-preview]").disabled,true);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,true);
    await React.act(async()=>ui.host.querySelector("[data-legacy-preview]").click());
    assert.equal(calls,0);
  };
  try{
    await chooseFiles(ui,[over]);await blocked(/1ファイル2MB/);
    await chooseFiles(ui,Array.from({length:21},(_,i)=>new File(["x"],i+".csv")));
    await blocked(/最大20件/);
    await chooseFiles(ui,files);await blocked(/合計は4MB/);
    assert.equal(reads,0);
    await removeFile(ui,2);
    assert.equal(reads,2);
    assert.equal(ui.host.querySelector('[role="alert"]'),null);
    assert.equal(ui.host.querySelector("[data-legacy-preview]").disabled,false);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,true);
    await click(ui,"サーバーでプレビュー");
    assert.equal(calls,1);
    assert.match(ui.host.textContent,/プレビュー済み/);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,false);
  }finally{await ui.cleanup()}
});

test("MIG-0737 U02: confirmed complete chunk skips only recorded ranges, never sends next request", async () => {
  const large = new File(["id,title\n" + Array.from({ length: 501 }, (_, i) => i + ",row").join("\n")], "chunks.csv");
  const requests = [];
  let range, applyCount = 0, plan = 0;
  // CURRENT has six stages, each at least one step. Model a resumed
  // plan at its final video step, then a different fresh chunk plan.
  const lastVideoProgress = { stage: "videos", index: 0, completed: 5, total: 6 };
  const ui = await mount({ allowApply: true, confirmApply: () => true, fetchFn: async (_, init) => {
    requests.push(init.body);
    if (init.body.get("mode") === "preview") {
      const startRow = Number(init.body.get("range_start_0"));
      const endRow = Number(init.body.get("range_end_0"));
      range = { fileName: large.name, sourceRows: 501, startRow, endRow, selectedRows: endRow - startRow + 1 };
      plan++;
      return reply(200, { ...preview(), plan_hash: "private-hash-" + plan, file_ranges: [range] });
    }
    applyCount++;
    const planHash = "private-hash-" + plan;
    assert.equal(init.body.get("plan_hash"), planHash);
    const total = plan === 1 ? 6 : 7;
    return applyCount === 1 ? reply(200, {
      ...step, plan_hash: planHash, expires_at: expires(), progress: lastVideoProgress,
    }) : reply(200, {
      ok: true, mode: "apply", plan_hash: planHash, expires_at: expires(), continuation_required: false,
      result: { complete: true }, progress: { stage: "complete", index: 0, completed: total, total },
    });
  } });
  const completeCount = () => ui.host.querySelector("[data-legacy-completed-chunks]").textContent;
  const getRange = () => ["range_start_0", "range_end_0"].map(name => ui.host.querySelector('input[name="' + name + '"]').value);
  try {
    await chooseFiles(ui, [large]);
    await click(ui, "先頭250行を入力");
    await click(ui, "次のチャンクを入力");
    assert.deepEqual(getRange(), ["251", "500"]);
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    assert.match(completeCount(), /0\/3/);
    assert.match(ui.host.textContent, /反映進捗: 5\/6/);
    await click(ui, "続きの1ステップを承認して実行");
    assert.match(completeCount(), /1\/3/);
    assert.match(ui.host.textContent, /この範囲は反映完了済み/);
    assert.equal(requests.length, 3);
    await click(ui, "先頭250行を入力");
    await click(ui, "次のチャンクを入力");
    assert.deepEqual(getRange(), ["501", "501"]);
    assert.equal(requests.length, 3);
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, true);
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    assert.match(completeCount(), /2\/3/);
    assert.equal(requests.length, 5, "new plan gets one preview and one explicit apply, no replay");
    assert.doesNotMatch(ui.host.innerHTML, /private-token|private-hash/);
    const select = ui.host.querySelector('select[aria-label="提案チャンクサイズ"]');
    await React.act(async () => { select.value = "100"; select.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
    await flush();
    assert.match(completeCount(), /0\/6/);
    assert.deepEqual(getRange(), ["501", "501"]);
    await chooseFiles(ui, [new File([await large.text()], "chunks.csv")]);
    assert.match(completeCount(), /0\/6/);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: unbound, incomplete and ambiguous receipts cannot mark a chunk complete", async () => {
  const large = new File(["id\n" + "1\n".repeat(251)], "chunks.csv");
  const receipt = { fileName: large.name, sourceRows: 251, startRow: 1, endRow: 250, selectedRows: 250 };
  const done = { ok: true, mode: "apply", plan_hash: "private-hash", continuation_required: false,
    result: { complete: true }, progress: { stage: "complete", index: 0, completed: 2, total: 2 } };
  const variants = [
    { fileRanges: [receipt], response: { ...done, plan_hash: "other-hash" } },
    { fileRanges: [receipt], response: { ...done, plan_hash: undefined } },
    { fileRanges: [receipt], response: { ...done, mode: undefined } },
    { fileRanges: [receipt], response: { ...done, mode: "preview" } },
    { fileRanges: [receipt], response: { ...done, kind: "committed_progress_pending" } },
    { fileRanges: [receipt], response: { ...done, errors: ["private-error-canary"] } },
    { fileRanges: [receipt], response: { ...done, errors: [""] } },
    { fileRanges: [receipt], response: { ...done, result: { complete: false } } },
    { fileRanges: [receipt], response: { ...done, progress: { stage: "complete", index: 0, completed: 1, total: 2 } } },
    { fileRanges: [receipt], response: { ...done, continuation_required: true } },
    { fileRanges: undefined, response: done },
    // A first parser count may differ from the local estimate. Reject an
    // impossible range instead; the later verified-count conflict is covered below.
    { fileRanges: [{ ...receipt, sourceRows: 249 }], response: done, previewDenied: true },
    { fileRanges: [{ ...receipt, selectedRows: 249 }], response: done, previewDenied: true },
    { fileRanges: [{ ...receipt, startRow: 2, selectedRows: 249 }], response: done, previewDenied: true },
    { fileRanges: [{ ...receipt, fileName: "other.csv" }], response: done, previewDenied: true },
    { fileRanges: [receipt, receipt], response: done, files: [large, large], previewDenied: true },
    { fileRanges: [receipt], response: committedPending, status: 503 },
  ];
  for (const v of variants) {
    const ui = await mount({ allowApply: true, confirmApply: () => true, fetchFn: async (_, init) =>
      init.body.get("mode") === "preview"
        ? reply(200, { ...preview(), file_ranges: v.fileRanges })
        : reply(v.status ?? 200, v.response) });
    try {
      await chooseFiles(ui, v.files ?? [large]);
      if (v.files) {
        await changeRange(ui, "range_start_0", "1");
        await changeRange(ui, "range_end_0", "250");
      } else {
        await click(ui, "先頭250行を入力");
      }
      await click(ui, "サーバーでプレビュー");
      if (v.previewDenied) {
        assert.equal(buttonNamed(ui,"確認して1ステップ反映").disabled,true);
        assert.match(ui.host.textContent,/プレビューに失敗/);
      } else await click(ui, "確認して1ステップ反映");
      for (const el of ui.host.querySelectorAll("[data-legacy-completed-chunks]")) assert.match(el.textContent, /0\/2/);
      assert.doesNotMatch(ui.host.textContent, /この範囲は反映完了済み/);
      assert.doesNotMatch(ui.host.innerHTML, /other-hash|private-hash|private-token/);
    } finally { await ui.cleanup(); }
  }
});


test("MIG-0737 U02: chunk list pages are bounded and browsing preserves the current preview", async () => {
  const large = new File(["id\n" + "1\n".repeat(10001)], "paged.csv");
  const requests = [];
  const ui = await mount({ allowApply: true, confirmApply: () => true, fetchFn: async (_, init) => {
    requests.push(init.body);
    return reply(200, preview());
  } });
  const rows = () => [...ui.host.querySelectorAll("[data-legacy-chunk-row]")];
  const getRange = () => ["range_start_0", "range_end_0"].map(name => ui.host.querySelector('input[name="' + name + '"]').value);
  try {
    await chooseFiles(ui, [large]);
    assert.equal(rows().length, 20);
    assert.match(rows()[0].textContent, /1〜250行/);
    await click(ui, "先頭250行を入力");
    await click(ui, "サーバーでプレビュー");
    await click(ui, "次の一覧ページ");
    assert.equal(rows().length, 20);
    assert.equal(requests.length, 1);
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, false);
    assert.deepEqual(getRange(), ["1", "250"]);
    await click(ui, "次の一覧ページ");
    assert.equal(rows().length, 1);
    assert.equal(buttonNamed(ui, "次の一覧ページ").disabled, true);
    assert.equal(rows()[0].querySelector("button").getAttribute("aria-label"), "10001〜10001行を入力");
    await React.act(async () => rows()[0].querySelector("button").click());
    await flush();
    assert.deepEqual(getRange(), ["10001", "10001"]);
    assert.equal(rows()[0].getAttribute("aria-current"), "true");
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, true);
    assert.equal(requests.length, 1);
    await click(ui, "前の一覧ページ");
    assert.equal(rows().length, 20);
    await click(ui, "先頭250行を入力");
    assert.equal(rows()[0].getAttribute("aria-current"), "true");
    assert.equal(buttonNamed(ui, "前の一覧ページ").disabled, true);
    await chooseFiles(ui, [large]);
    assert.equal(buttonNamed(ui, "前の一覧ページ").disabled, true);
    assert.equal(requests.length, 1);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: confirmed completion notice selects next range only on explicit click", async () => {
  const large = new File(["id\n" + "1\n".repeat(251)], "notice.csv");
  const requests = [];
  const ui = await mount({ allowApply: true, confirmApply: () => true, fetchFn: async (_, init) => {
    requests.push(init.body);
    if (init.body.get("mode") === "preview") {
      const startRow = Number(init.body.get("range_start_0"));
      const endRow = Number(init.body.get("range_end_0"));
      return reply(200, { ...preview(), file_ranges: [{
        fileName: large.name, sourceRows: 251, startRow, endRow, selectedRows: endRow - startRow + 1,
      }] });
    }
    return reply(200, { ok: true, mode: "apply", plan_hash: "private-hash", expires_at: expires(), continuation_required: false,
      result: { complete: true }, progress: { stage: "complete", index: 0, completed: 1, total: 1 } });
  } });
  const notice = () => ui.host.querySelector("[data-legacy-chunk-completion-notice]");
  try {
    await chooseFiles(ui, [large]);
    await click(ui, "先頭250行を入力");
    await click(ui, "サーバーでプレビュー");
    assert.equal(notice(), null);
    await click(ui, "確認して1ステップ反映");
    assert.match(notice().textContent, /251〜251行/);
    assert.equal(ui.host.querySelectorAll("[data-legacy-chunk-done]").length, 1);
    assert.equal(requests.length, 2);
    await click(ui, "完了後の次の範囲を入力");
    assert.equal(notice(), null);
    assert.equal(ui.host.querySelector('input[name="range_start_0"]').value, "251");
    assert.equal(ui.host.querySelector('input[name="range_end_0"]').value, "251");
    assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, true);
    assert.equal(requests.length, 2);
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    assert.match(notice().textContent, /これより後ろに未完了の提案範囲はありません/);
    assert.equal(notice().querySelector("button"), null);
    assert.equal(ui.host.querySelectorAll("[data-legacy-chunk-done]").length, 2);
    assert.equal(requests.length, 4);
    assert.doesNotMatch(ui.host.innerHTML, /private-token|private-hash/);
  } finally { await ui.cleanup(); }
});


test("MIG-0737 U02: incoherent preview receipts cannot enable or restore apply", async () => {
  for (const patch of [
    { mode: undefined }, { mode: "apply" }, { continuation_required: true },
    { errors: ["private-error-canary"] }, { summary: { errors: 1 } },
    { expires_at: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    for (const withPrior of [false, true]) {
      const requests = [];
      let reject = !withPrior;
      let confirmations = 0;
      const ui = await mount({ allowApply: true, confirmApply: () => { confirmations++; return true; },
        fetchFn: async (_, init) => {
          requests.push(init.body.get("mode"));
          return reply(200, reject ? { ...preview(), ...patch,
            preview_token: "forged-token", plan_hash: "forged-hash" } : preview());
        } });
      try {
        await chooseFiles(ui, [file]);
        if (withPrior) {
          await click(ui, "サーバーでプレビュー");
          assert.equal(buttonNamed(ui, "確認して1ステップ反映").disabled, false);
          reject = true;
        }
        await click(ui, "サーバーでプレビュー");
        const apply = buttonNamed(ui, "確認して1ステップ反映");
        assert.equal(apply.disabled, true);
        await React.act(async () => apply.click());
        await flush();
        assert.equal(confirmations, 0);
        assert.deepEqual(requests, withPrior ? ["preview", "preview"] : ["preview"]);
        assert.match(ui.host.textContent, /プレビューに失敗しました/);
        assert.doesNotMatch(ui.host.innerHTML, /forged-token|forged-hash|private-token|private-hash|private-error-canary/);
      } finally { await ui.cleanup(); }
    }
  }
});

test("MIG-0737 U02: mismatched or incomplete 200 continuation cannot reissue apply control", async () => {
  for (const patch of [
    { plan_hash: "other-plan" }, { plan_hash: undefined }, { mode: "preview" },
    { errors: ["private-error-canary"] }, { errors: [""] },
    { result: { complete: true } }, { expires_at: undefined },
    { progress: { stage: "complete", index: 0, completed: 2, total: 2 } },
  ]) {
    const requests = [];
    const ui = await mount({ allowApply: true, confirmApply: () => true,
      fetchFn: async (_, init) => {
        requests.push(init.body.get("mode"));
        return reply(200, init.body.get("mode") === "preview" ? preview() : { ...step, ...patch });
      } });
    try {
      await chooseFiles(ui, [file]);
      await click(ui, "サーバーでプレビュー");
      await click(ui, "確認して1ステップ反映");
      assert.deepEqual(requests, ["preview", "apply"]);
      assert.match(ui.host.textContent, /自動再送は行いません/);
      assert.doesNotMatch(ui.host.textContent, /続きの1ステップを承認して実行/);
      assert.equal([...ui.host.querySelectorAll("button")].find(el =>
        el.textContent.trim() === "確認して1ステップ反映").disabled, true);
      assert.doesNotMatch(ui.host.innerHTML, /private-hash|other-plan|private-token|private-error-canary/);
    } finally { await ui.cleanup(); }
  }
});


test("MIG-0737 U02: revoked write opt-in during confirmation blocks initial and continuation POST", async () => {
  for (const continuation of [false, true]) {
    const requests = [];
    let revoke = false;
    let confirmations = 0;
    let ui;
    const fn = async (_, init) => {
      const mode = init.body.get("mode");
      requests.push(mode);
      return reply(200, mode === "preview" ? preview() : step);
    };
    const confirmApply = () => {
      confirmations++;
      if (revoke) ui.renderSync({ fetchFn: fn, allowApply: false, confirmApply });
      return true;
    };
    ui = await mount({ fetchFn: fn, allowApply: true, confirmApply });
    try {
      await chooseFiles(ui, [file]);
      await click(ui, "サーバーでプレビュー");
      if (continuation) await click(ui, "確認して1ステップ反映");
      revoke = true;
      const label = continuation ? "続きの1ステップを承認して実行" : "確認して1ステップ反映";
      await click(ui, label);
      assert.deepEqual(requests, continuation ? ["preview", "apply"] : ["preview"]);
      assert.equal(confirmations, continuation ? 2 : 1);
      assert.match(ui.host.textContent, /書き込み操作は移行ゲート未完了/);
      assert.equal([...ui.host.querySelectorAll("button")].find(el =>
        el.textContent.trim() === label).disabled, true);
      assert.doesNotMatch(ui.host.innerHTML, /private-token|private-hash/);
    } finally { await ui.cleanup(); }
  }
});

async function appendFiles(ui, files) {
  const input = ui.host.querySelector('input[aria-label="ファイルを追加"]');
  assert.ok(input);
  Object.defineProperty(input, "files", { configurable: true, value: files });
  await React.act(async () => input.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
  await flush();
}

async function removeFile(ui, index) {
  const button = ui.host.querySelectorAll("[data-legacy-remove-file]")[index];
  assert.ok(button);
  assert.equal(button.disabled, false);
  await React.act(async () => button.click());
  await flush();
}

test("MIG-0737 U02: append and remove files preserve retained ranges and retire apply authority", async () => {
  const first = new File(["id\n1"], "first.csv", { lastModified: 7 });
  const duplicate = new File(["id\n2"], "first.csv", { lastModified: 7 });
  const second = new File(["id\n2"], "second.csv", { lastModified: 8 });
  const third = new File(["id\n3"], "third.csv", { lastModified: 9 });
  const requests = [];
  const ui = await mount({ allowApply: true, fetchFn: async (_, init) => {
    requests.push(init.body); return reply(200, preview());
  } });
  try {
    await chooseFiles(ui, [first, second]);
    await changeRange(ui, "range_start_0", "1");
    await changeRange(ui, "range_end_1", "2");
    await click(ui, "サーバーでプレビュー");
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, false);
    await appendFiles(ui, [duplicate, third, third]);
    assert.equal(ui.host.querySelectorAll("[data-legacy-remove-file]").length, 3);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
    assert.doesNotMatch(ui.host.textContent, /プレビュー済み/);
    assert.equal(ui.host.querySelector('input[name="range_start_0"]').value, "1");
    assert.equal(ui.host.querySelector('input[name="range_end_1"]').value, "2");
    assert.equal(ui.host.querySelector('input[name="range_start_2"]').value, "");
    assert.equal(requests.length, 1);
    await removeFile(ui, 0);
    assert.equal(ui.host.querySelectorAll("[data-legacy-remove-file]").length, 2);
    assert.equal(ui.host.querySelector('input[name="range_end_0"]').value, "2");
    assert.equal(ui.host.querySelector('input[name="range_end_1"]').value, "");
    await click(ui, "サーバーでプレビュー");
    assert.deepEqual(requests[1].getAll("files").map(f => f.name), ["second.csv", "third.csv"]);
    assert.deepEqual(["range_start_0", "range_end_0", "range_start_1", "range_end_1"].map(k => requests[1].get(k)), ["", "2", "", ""]);
    await removeFile(ui, 0);
    await removeFile(ui, 0);
    assert.equal(ui.host.querySelector("[data-legacy-preview]").disabled, true);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled, true);
    assert.equal(requests.length, 2);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: append and remove remap only retained confirmed chunk records", async () => {
  const small = new File(["id\n1"], "small.csv");
  const large = new File(["id\n" + Array.from({ length: 501 }, (_, i) => i).join("\n")], "large.csv");
  const third = new File(["id\n1"], "third.csv");
  const requests = [];
  const ui = await mount({ allowApply: true, confirmApply: () => true, fetchFn: async (_, init) => {
    requests.push(init.body.get("mode"));
    if (init.body.get("mode") === "preview") return reply(200, { ...preview(), file_ranges: [
      { fileName: small.name, sourceRows: 1, startRow: 1, endRow: 1, selectedRows: 1 },
      { fileName: large.name, sourceRows: 501, startRow: 1, endRow: 100, selectedRows: 100 },
    ] });
    return reply(200, { ok: true, mode: "apply", plan_hash: "private-hash", expires_at: expires(), continuation_required: false,
      result: { complete: true }, progress: { stage: "complete", index: 0, completed: 2, total: 2 } });
  } });
  try {
    await chooseFiles(ui, [small, large]);
    const size=ui.host.querySelector('select[aria-label="提案チャンクサイズ"]');
    await React.act(async()=>{size.value="100";size.dispatchEvent(new dom.window.Event("change",{bubbles:true}));});
    await flush();
    await click(ui, "先頭100行を入力");
    await click(ui, "サーバーでプレビュー");
    await click(ui, "確認して1ステップ反映");
    assert.match(ui.host.querySelector("[data-legacy-completed-chunks]").textContent, /1\/6/);
    await appendFiles(ui, [third]);
    assert.match(ui.host.querySelector("[data-legacy-completed-chunks]").textContent, /1\/6/);
    await removeFile(ui, 0);
    assert.match(ui.host.querySelector("[data-legacy-completed-chunks]").textContent, /1\/6/);
    assert.equal(ui.host.querySelector('input[name="range_start_0"]').value, "1");
    assert.equal(ui.host.querySelector('input[name="range_end_0"]').value, "100");
    await removeFile(ui, 0);
    assert.equal(ui.host.querySelector("[data-legacy-completed-chunks]"), null);
    assert.deepEqual(requests, ["preview", "apply"]);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U02: incremental selection shares estimate cap and retires stale reads", async () => {
  let release, reads = 0, secondReads = 0, oversizedReads = 0;
  const slow = new File(["id"], "slow.csv");
  Object.defineProperty(slow, "text", { value: () => ++reads === 1
    ? new Promise(resolve => { release = resolve; }) : Promise.resolve("id\n1") });
  const second = new File(["id"], "second.csv");
  Object.defineProperty(second, "text", { value: async () => { secondReads++; return "id\n2"; } });
  const oversized = new File([new Uint8Array(2 * 1024 * 1024 + 1)], "oversized.csv");
  Object.defineProperty(oversized, "text", { value: async () => { oversizedReads++; return "id\n3"; } });
  const ui = await mount();
  try {
    await chooseFiles(ui, [slow, second]);
    await appendFiles(ui, [oversized]);
    await React.act(async () => release("id\n" + "1\n".repeat(500)));
    await flush();
    assert.deepEqual([reads, secondReads, oversizedReads], [1, 0, 0]);
    assert.doesNotMatch(ui.host.textContent, /推定 500 行/);
    await removeFile(ui, 2);
    assert.deepEqual([reads, secondReads, oversizedReads], [2, 1, 0]);
    assert.equal((ui.host.textContent.match(/推定 1 行/g) ?? []).length, 2);
  } finally { await ui.cleanup(); }
});


test("MIG-0737 U02: fixed-plan progress cannot regress or change its stage/index projection", () => {
  const previous = {stage:"events",index:1,completed:4,total:9};
  const cases = [
    [previous,true],
    [{...previous,index:2,completed:5},true],
    [{...previous,index:3,completed:6},true],
    [{...previous,index:0,completed:3},false],
    [{...previous,index:1,completed:5},false],
    [{...previous,index:2,completed:4},false],
    [{...previous,total:10},false],
    [{...previous,stage:"softwares",index:1,completed:5},false],
    [{...previous,stage:"custom_questions",index:0,completed:5},true],
    [{...previous,stage:"custom_questions",index:1,completed:5},false],
    [{...previous,stage:"videos",index:0,completed:5},false],
    [{...previous,stage:"videos",index:0,completed:6},true],
    [{...previous,stage:"complete",index:0,completed:9},true],
  ];
  for(const [next,accepted] of cases) assert.equal(compatibleLegacyImportProgress(previous,next),accepted,JSON.stringify(next));
});

test("MIG-0737 U02: contradictory continuation or recovery receipt cannot renew apply or replace last confirmed progress", async () => {
  const prior = {stage:"events",index:1,completed:4,total:9};
  const candidates = [
    [200,{...step,progress:{...prior,total:10}}],
    [200,{...step,progress:{...prior,index:0,completed:3}}],
    [200,{...step,progress:{...prior,index:2,completed:4}}],
    [200,{...step,progress:{...prior,stage:"videos",index:0,completed:5}}],
    [200,{...step,continuation_required:false,result:{complete:true},
      progress:{stage:"complete",index:0,completed:10,total:10}}],
    [409,{...committedPending,progress:{...prior,stage:"softwares",index:1,completed:5}}],
    [503,{...committedPending,progress:{...prior,stage:"custom_questions",index:1,completed:5}}],
  ];
  for(const [status,payload] of candidates){
    const requests=[];
    const fetchFn=async(_path,init)=>{
      requests.push(init.body.get("mode"));
      if(requests.length===1)return reply(200,preview());
      if(requests.length===2)return reply(200,{...step,progress:prior,expires_at:expires()});
      if(requests.length===3)return reply(status,payload);
      throw Error("unexpected repeat");
    };
    const ui=await mount({fetchFn,allowApply:true,confirmApply:()=>true});
    try{
      await chooseFiles(ui,[file]);
      await click(ui,"サーバーでプレビュー");
      await click(ui,"確認して1ステップ反映");
      assert.match(ui.host.textContent,/反映進捗: 4\/9/);
      await click(ui,"続きの1ステップを承認して実行");
      assert.match(ui.host.textContent,/前回確認済みの進捗と一致しません/);
      assert.match(ui.host.textContent,/反映進捗: 4\/9/);
      assert.doesNotMatch(ui.host.textContent,/ステップ保存済み（進捗復旧中）|反映処理が終了/);
      assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,true);
      await React.act(async()=>ui.host.querySelector("[data-legacy-apply]").click());
      await flush();
      assert.deepEqual(requests,["preview","apply","apply"]);
    }finally{await ui.cleanup();}
  }
});

test("MIG-0737 U02: coherent replay and forward multi-stage cursor keep the existing explicit continuation policy", async () => {
  const prior={stage:"events",index:1,completed:4,total:9};
  const next={stage:"videos",index:0,completed:6,total:9};
  const requests=[];
  const receipts=[prior,prior,next];
  const fetchFn=async(_path,init)=>{
    const mode=init.body.get("mode");
    requests.push(mode);
    return mode==="preview"?reply(200,preview()):reply(200,{...step,
      progress:receipts.shift(),expires_at:expires()});
  };
  const ui=await mount({fetchFn,allowApply:true,confirmApply:()=>true});
  try{
    await chooseFiles(ui,[file]);
    await click(ui,"サーバーでプレビュー");
    await click(ui,"確認して1ステップ反映");
    await click(ui,"続きの1ステップを承認して実行");
    assert.match(ui.host.textContent,/反映進捗: 4\/9/);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,false);
    await click(ui,"続きの1ステップを承認して実行");
    assert.match(ui.host.textContent,/反映進捗: 6\/9/);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,false);
    assert.deepEqual(requests,["preview","apply","apply","apply"]);
  }finally{await ui.cleanup();}
});

test("MIG-0737 U02: preview shows producer counts, ranges and escaped examples before apply", async () => {
  const event={id:"event/<1>",title:"<script>EVENT</script>",visibility_status:"private"};
  const video={id:"video/1",title:"作品例タイトル",creator_display_name:"<img src=x onerror=1>",visibility_status:"public"};
  let calls=0;
  const ui=await mount({allowApply:true,confirmApply:()=>false,fetchFn:async()=>{
    calls++;
    return reply(200,{...preview(),
      summary:{inputFiles:1,sourceRows:1000,inputRows:1,events:1,videos:1,customQuestions:0,customAnswers:2,warnings:1,errors:0,
        PRIVATE_NUMERIC_METADATA:12345},
      file_ranges:[{fileName:"legacy.csv",sourceRows:1000,startRow:1,endRow:1,selectedRows:1}],
      preview:{events:[{...event,private:"PRIVATE_EVENT_EXTRA"}],videos:[{...video,private:"PRIVATE_VIDEO_EXTRA"}]},
    });
  }});
  try{
    await chooseFiles(ui,[file]);
    await changeRange(ui,"range_end_0","1");
    await click(ui,"サーバーでプレビュー");
    assert.equal(calls,1);
    const result=ui.host.querySelector('[aria-label="旧形式プレビュー結果"]');
    assert.ok(result);
    assert.equal(result.querySelector('[data-legacy-summary-key="sourceRows"] dd').textContent,"1,000");
    assert.equal(result.querySelector('[data-legacy-summary-key="customQuestions"] dd').textContent,"0");
    assert.equal(result.querySelector('[data-legacy-summary-key="customAnswers"] dd').textContent,"2");
    assert.match(result.textContent,/カスタム質問 0 件、\s*カスタム回答 2 件/);
    assert.match(result.textContent,/全1,000行中 1行/);
    assert.match(result.textContent,/イベント例 \(1件\)/);
    assert.match(result.textContent,/作品例 \(1件\)/);
    assert.ok(result.textContent.includes(event.title));
    assert.ok(result.textContent.includes(video.creator_display_name));
    assert.equal(result.querySelectorAll("script,img").length,0);
    assert.doesNotMatch(result.innerHTML,/private-token|private-hash|PRIVATE_NUMERIC_METADATA|PRIVATE_EVENT_EXTRA|PRIVATE_VIDEO_EXTRA/);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,false);
    await chooseFiles(ui,[new File(["id,title\n2,Beta"],"replacement.csv")]);
    assert.equal(ui.host.querySelector('[aria-label="旧形式プレビュー結果"]'),null);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,true);
    assert.equal(calls,1);
  }finally{await ui.cleanup()}
});
test("MIG-0737 U02: contradictory preview examples cannot enable apply", async () => {
  let calls=0;
  const ui=await mount({allowApply:true,confirmApply:()=>{throw Error("must not confirm")},fetchFn:async()=>{
    calls++;return reply(200,{...preview(),summary:{events:1,videos:0},preview:{events:[],videos:[]}});
  }});
  try{
    await chooseFiles(ui,[file]);
    await click(ui,"サーバーでプレビュー");
    assert.equal(calls,1);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,true);
    assert.equal(ui.host.querySelector('[aria-label="旧形式プレビュー結果"]'),null);
    assert.match(ui.host.textContent,/プレビューに失敗/);
  }finally{await ui.cleanup()}
});

test("MIG-0737 U02: mismatched file ranges cannot grant apply; explicit preview recovers",async()=>{
  let calls=0;
  const ui=await mount({allowApply:true,confirmApply:()=>{throw Error("must not apply")},fetchFn:async(_,init)=>{
    calls++;
    assert.equal(init.body.get("mode"),"preview");
    assert.equal(init.body.get("range_end_0"),"1");
    const range={fileName:file.name,sourceRows:3,startRow:1,endRow:1,selectedRows:1};
    return reply(200,{...preview(),file_ranges:[calls===1?{...range,endRow:2,selectedRows:2}:range],
      summary:{inputFiles:1,sourceRows:3,inputRows:1}});
  }});
  try{
    await chooseFiles(ui,[file]);await changeRange(ui,"range_end_0","1");
    await click(ui,"サーバーでプレビュー");
    assert.equal(calls,1);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,true);
    assert.equal(ui.host.querySelector('[aria-label="旧形式プレビュー結果"]'),null);
    assert.match(ui.host.textContent,/プレビューに失敗/);
    await click(ui,"サーバーでプレビュー");
    assert.equal(calls,2);
    assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,false);
    assert.match(ui.host.textContent,/全3行中 1行/);
    assert.doesNotMatch(ui.host.innerHTML,/private-token|private-hash/);
  }finally{await ui.cleanup()}
});

test("MIG-0737 U02: legacy confirmation is non-reentrant; cancellation or throw preserves the reviewed preview", async()=>{
  for(const continuation of [false,true])for(const outcome of ["cancel","throw","approve"]){
    let ui, confirmations=0, scenario=false;
    const requests=[];
    const fn=async(_,init)=>{
      const mode=init.body.get("mode");
      requests.push(mode);
      return reply(200,mode==="preview"?preview():step);
    };
    const confirmApply=()=>{
      confirmations++;
      if(!scenario)return true;
      if(confirmations===(continuation?2:1)){
        // dispatchEvent bypasses HTMLButtonElement.click's own recursion guard.
        ui.host.querySelector("[data-legacy-apply]").dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true}));
        const previewButton=[...ui.host.querySelectorAll("button")].find(b=>b.textContent.trim()==="サーバーでプレビュー");
        previewButton.dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true}));
        if(outcome==="throw")throw Error("PRIVATE_CONFIRM_ERROR");
        return outcome==="approve";
      }
      return true; // nested affirmative must not override outer cancellation
    };
    ui=await mount({fetchFn:fn,allowApply:true,confirmApply});
    try{
      await chooseFiles(ui,[file]);
      await click(ui,"サーバーでプレビュー");
      if(continuation)await click(ui,"確認して1ステップ反映");
      const before=[...requests];
      scenario=true;
      await click(ui,continuation?"続きの1ステップを承認して実行":"確認して1ステップ反映");
      assert.equal(confirmations,continuation?2:1);
      assert.deepEqual(requests,outcome==="approve"?[...before,"apply"]:before);
      assert.doesNotMatch(ui.host.innerHTML,/PRIVATE_CONFIRM_ERROR|private-token|private-hash/);
      if(outcome==="throw")assert.match(ui.host.textContent,/確認操作を完了できませんでした/);
      if(outcome!=="approve"){
        assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,false);
        scenario=false;
        await click(ui,continuation?"続きの1ステップを承認して実行":"確認して1ステップ反映");
        assert.deepEqual(requests,[...before,"apply"]);
      }
    }finally{await ui.cleanup();}
  }
});

test("MIG-0737 U02: synchronous opt-in or transport A-B-A retires the confirmation, even when final props match",async()=>{
  for(const continuation of [false,true])for(const change of ["opt-in","transport"]){
    let ui,rotate=false,confirmations=0;
    const requests=[];
    const fn=async(_,init)=>{const mode=init.body.get("mode");requests.push(mode);return reply(200,mode==="preview"?preview():step);};
    const alternate=async()=>{throw Error("retired provider must not receive request");};
    const confirmApply=()=>{
      confirmations++;
      if(rotate){
        ui.renderSync({fetchFn:change==="transport"?alternate:fn,allowApply:change!=="opt-in",confirmApply});
        ui.renderSync({fetchFn:fn,allowApply:true,confirmApply});
      }
      return true;
    };
    ui=await mount({fetchFn:fn,allowApply:true,confirmApply});
    try{
      await chooseFiles(ui,[file]);
      await click(ui,"サーバーでプレビュー");
      if(continuation)await click(ui,"確認して1ステップ反映");
      const before=[...requests];
      rotate=true;
      await click(ui,continuation?"続きの1ステップを承認して実行":"確認して1ステップ反映");
      assert.deepEqual(requests,before);
      assert.equal(confirmations,continuation?2:1);
      assert.doesNotMatch(ui.host.innerHTML,/private-token|private-hash/);
      rotate=false;
      if(change==="transport"){
        assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,true);
        await chooseFiles(ui,[file]);await click(ui,"サーバーでプレビュー");
        await click(ui,"確認して1ステップ反映");
        assert.deepEqual(requests,[...before,"preview","apply"]);
      }else{
        await click(ui,continuation?"続きの1ステップを承認して実行":"確認して1ステップ反映");
        assert.deepEqual(requests,[...before,"apply"]);
      }
    }finally{await ui.cleanup();}
  }
});

test("MIG-0737 U02: parser-confirmed counts are immutable for a retained selection", () => {
  const receipt = counts => counts.map(sourceRows => ({sourceRows}));
  const before = new Map([[0,251],[2,502]]);
  assert.deepEqual(verifiedLegacySourceRows(before,undefined),before);
  assert.deepEqual(verifiedLegacySourceRows(before,receipt([251,1,502])),new Map([[0,251],[1,1],[2,502]]));
  assert.equal(verifiedLegacySourceRows(before,receipt([252,1,502])),null);
  assert.equal(verifiedLegacySourceRows(before,receipt([251,1,501])),null);
  assert.deepEqual(before,new Map([[0,251],[2,502]]));
});


test("MIG-0737 U02: parsed CSV counts replace estimates for chunk selection, completion and retained files", async () => {
  for(const delayed of [false,true]){
    // CURRENT/staged parser: 251 logical rows, 502 nonempty physical lines
    // after header. File.text() is only a UI estimate, not parse authority.
    const csv="id,title\n"+Array.from({length:251},(_,i)=>i+',"line\nline"').join("\n");
    const multiline=new File([csv],"multiline.csv");
    let release,reads=0,conflict=false;
    Object.defineProperty(multiline,"text",{value:()=>{reads++;return delayed&&reads===1?
      new Promise(resolve=>{release=resolve;}):Promise.resolve(csv);}});
    const requests=[];
    const ui=await mount({allowApply:true,confirmApply:()=>true,fetchFn:async(_,init)=>{
      const body=init.body;requests.push(body.get("mode"));
      if(body.get("mode")==="preview"){
        const startRow=Number(body.get("range_start_0")),endRow=Number(body.get("range_end_0"));
        return reply(200,{...preview(),file_ranges:[{fileName:multiline.name,
          sourceRows:conflict?252:251,startRow,endRow,selectedRows:endRow-startRow+1}]});
      }
      return reply(200,{ok:true,mode:"apply",plan_hash:"private-hash",expires_at:expires(),continuation_required:false,
        result:{complete:true},progress:{stage:"complete",index:0,completed:6,total:6}});
    }});
    const getRange=()=>["range_start_0","range_end_0"].map(name=>ui.host.querySelector('input[name="'+name+'"]').value);
    const count=()=>ui.host.querySelector("[data-legacy-completed-chunks]").textContent;
    try{
      await chooseFiles(ui,[multiline]);
      if(delayed){
        assert.match(ui.host.textContent,/行数を推定中/);
        await changeRange(ui,"range_start_0","1");await changeRange(ui,"range_end_0","250");
      }else{
        assert.match(ui.host.textContent,/推定 502 行/);
        await click(ui,"先頭250行を入力");
      }
      await click(ui,"サーバーでプレビュー");
      assert.match(ui.host.textContent,/解析済み 251 行/);assert.match(count(),/0\/2/);
      if(delayed){await React.act(async()=>release(csv));await flush();}
      assert.doesNotMatch(ui.host.textContent,/推定 502 行/);
      await click(ui,"確認して1ステップ反映");
      assert.match(count(),/1\/2/);
      await click(ui,"完了後の次の範囲を入力");
      assert.deepEqual(getRange(),["251","251"]);assert.deepEqual(requests,["preview","apply"]);
      assert.match(ui.host.textContent,/解析済み 251 行/);
      conflict=true;
      await click(ui,"サーバーでプレビュー");
      assert.match(ui.host.textContent,/ファイルを選択し直してください/);
      assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,true);assert.match(count(),/1\/2/);
      conflict=false;
      await click(ui,"サーバーでプレビュー");
      assert.equal(ui.host.querySelector("[data-legacy-apply]").disabled,false);
      await appendFiles(ui,[new File(["id\n1"],"small.csv")]);
      assert.match(ui.host.textContent,/解析済み 251 行/);assert.equal(reads,1);
      await removeFile(ui,1);
      assert.match(count(),/1\/2/);assert.equal(reads,1);
      await chooseFiles(ui,[multiline]);
      assert.match(ui.host.textContent,/推定 502 行/);assert.match(count(),/0\/3/);
      assert.deepEqual(requests,["preview","apply","preview","preview"]);
      assert.doesNotMatch(ui.host.innerHTML,/private-hash|private-token/);
    }finally{await ui.cleanup();}
  }
});
