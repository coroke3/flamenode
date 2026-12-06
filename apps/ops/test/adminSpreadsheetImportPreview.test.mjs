import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
// React DOM must be initialized only after jsdom globals exist: input/change detection is captured at import time.
import { JSDOM } from "jsdom";
import { AdminSpreadsheetImportPreview } from "../.test-dist/apps/ops/src/routes/admin/AdminSpreadsheetImportPreview.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://flamenode.test/admin/spreadsheet",
});
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import("react-dom/client");
const { flushSync } = await import("react-dom");
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const preview = {
  ok: true, dryRun: true, rowCount: 1, mappedColumns: ["id", "title"], warnings: [],
  preview: [{ id: "1", title: "<PRIVATE>" }],
  previewToken: "SECRET_PREVIEW_TOKEN_12345", applyMaxRows: 7,
};
const result = { ok: true, inserted: 0, updated: 1, skipped: 0, errors: [], mappedColumns: ["id", "title"], warnings: [] };

async function flush() {
  await React.act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
}
async function mount(props) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await React.act(async () => root.render(React.createElement(AdminSpreadsheetImportPreview, props)));
  return {
    host,
    rerenderSync: (nextProps) => flushSync(() => root.render(React.createElement(AdminSpreadsheetImportPreview, nextProps))),
    rerender: async (nextProps) => {
      await React.act(async () => root.render(React.createElement(AdminSpreadsheetImportPreview, nextProps)));
      await flush();
    },
    cleanup: async () => { await React.act(async () => root.unmount()); host.remove(); },
  };
}
async function typeText(ui, value) {
  const textarea = ui.host.querySelector("textarea");
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set;
  await React.act(async () => {
    setter.call(textarea, value);
    textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}
async function click(ui, caption) {
  const b = [...ui.host.querySelectorAll("button")].find(x => x.textContent.trim() === caption);
  assert.ok(b, "button missing: " + caption);
  assert.equal(b.disabled, false, caption + " is disabled");
  await React.act(async () => b.click());
  await flush();
}

test("MIG-0737 U01: SSR has no token or write request, apply defaults disabled", () => {
  const html = renderToStaticMarkup(React.createElement(AdminSpreadsheetImportPreview, {
    table: "videos", tableLabel: "動画",
  }));
  assert.match(html, /サーバーで確認/);
  assert.match(html, /disabled/);
  assert.doesNotMatch(html, /SECRET_PREVIEW_TOKEN|previewToken/);
});

test("MIG-0737 T02: preview then cancellation never submits apply", async () => {
  const requests = [];
  const ui = await mount({
    table: "videos", tableLabel: "動画",
    confirmApply: () => false,
    fetchFn: async (path, init) => {
      requests.push(JSON.parse(init.body));
      return json(200, preview);
    },
  });
  try {
    await typeText(ui, "id,title\n1,alpha");
    await click(ui, "サーバーで確認");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].dryRun, true);
    assert.equal(requests[0].previewToken, undefined);
    assert.match(ui.host.textContent, /1 行/);
    assert.match(ui.host.innerHTML, /&lt;PRIVATE&gt;/);
    assert.doesNotMatch(ui.host.innerHTML, /SECRET_PREVIEW_TOKEN_12345/);
    await click(ui, "確認後に反映");
    assert.equal(requests.length, 1);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U01: preview input mutation invalidates apply, requires new preview", async () => {
  const sent = [];
  const ui = await mount({
    table: "videos", tableLabel: "動画",
    fetchFn: async (_, init) => {
      sent.push(JSON.parse(init.body));
      return json(200, preview);
    },
  });
  try {
    await typeText(ui, "id,title\n1,alpha");
    await click(ui, "サーバーで確認");
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, false);
    await typeText(ui, "id,title\n2,bravo");
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
    assert.equal(sent.length, 1);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U01: apply is single-use, sends preview token only after explicit confirmation", async () => {
  const requests = [];
  let confirmations = 0;
  let imported = 0;
  const ui = await mount({
    table: "videos", tableLabel: "動画",
    confirmApply: () => { confirmations++; return true; },
    onImported: () => { imported++; },
    fetchFn: async (_, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      return json(200, body.dryRun ? preview : result);
    },
  });
  try {
    await typeText(ui, "id,title\n1,alpha");
    await click(ui, "サーバーで確認");
    await click(ui, "確認後に反映");
    assert.equal(confirmations, 1);
    assert.equal(imported, 1);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].dryRun, true);
    assert.equal(requests[1].previewToken, preview.previewToken);
    assert.equal(requests[1].dryRun, undefined);
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
    assert.doesNotMatch(ui.host.innerHTML, /SECRET_PREVIEW_TOKEN_12345/);
    assert.match(ui.host.textContent, /反映完了/);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 RH-008: confirmation cannot spend a retired preview or reenter an apply", async () => {
  for (const scenario of ["table", "transport", "aba", "input", "reenter", "throw", "cancel", "truthy-string", "truthy-object", "normal"]) {
    const requests = [];
    let confirmations = 0, imported = 0;
    let ui;
    const fetchFn = async (_, init) => {
      const body = JSON.parse(init.body); requests.push(["original", body]);
      return json(200, body.dryRun ? preview : result);
    };
    const otherFetch = async (_, init) => {
      const body = JSON.parse(init.body); requests.push(["replacement", body]);
      return json(200, body.dryRun ? preview : result);
    };
    const props = { table: "videos", tableLabel: "動画", fetchFn,
      onImported: () => { imported++; },
      confirmApply: () => {
        confirmations++;
        if (confirmations > 1) return true;
        if (scenario === "table" || scenario === "aba") {
          ui.rerenderSync({ ...props, table: "events", tableLabel: "イベント" });
          if (scenario === "aba") ui.rerenderSync(props);
        } else if (scenario === "transport") {
          ui.rerenderSync({ ...props, fetchFn: otherFetch });
        } else if (scenario === "input") {
          const input = ui.host.querySelector("textarea");
          const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set;
          flushSync(() => {
            setter.call(input, "id,title\n2,changed");
            input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
          });
        } else if (scenario === "reenter") {
          const button = [...ui.host.querySelectorAll("button")].find(b => b.textContent.trim() === "確認後に反映");
          button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
        } else if (scenario === "throw") throw Error("PRIVATE_CONFIRM_FAILURE");
        if (scenario === "truthy-string") return "false";
        if (scenario === "truthy-object") return {};
        return scenario !== "cancel";
      } };
    ui = await mount(props);
    try {
      await typeText(ui, "id,title\n1,alpha");
      await click(ui, "サーバーで確認");
      await click(ui, "確認後に反映");
      const expected = scenario === "reenter" || scenario === "normal" ? 1 : 0;
      assert.equal(confirmations, 1, scenario);
      assert.equal(requests.filter(([,body]) => !body.dryRun).length, expected, scenario);
      assert.equal(imported, expected, scenario);
      assert.doesNotMatch(ui.host.innerHTML, /SECRET_PREVIEW_TOKEN|PRIVATE_CONFIRM_FAILURE/);
      if (["table", "transport", "aba", "input"].includes(scenario)) {
        assert.equal(ui.host.querySelector('[aria-label="サーバープレビュー"]'), null, scenario);
        assert.equal(ui.host.querySelectorAll("button")[1].disabled, true, scenario);
        // Fresh explicit preview in the new scope is permitted.
        await click(ui, "サーバーで確認");
        assert.equal(requests.length, 2);
        assert.equal(requests[1][0], scenario === "transport" ? "replacement" : "original");
        assert.equal(requests[1][1].table, scenario === "table" ? "events" : "videos");
        assert.equal(ui.host.querySelectorAll("button")[1].disabled, false);
      }
      if (scenario === "throw") {
        assert.match(ui.host.textContent, /確認操作を完了できませんでした/);
        assert.equal(ui.host.querySelectorAll("button")[1].disabled, false);
      }
      if (["cancel", "truthy-string", "truthy-object"].includes(scenario)) {
        assert.equal(ui.host.querySelectorAll("button")[1].disabled, false);
      }
      if (expected) {
        assert.match(ui.host.textContent, /反映完了/);
        assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
      }
    } finally { await ui.cleanup(); }
  }
});

test("MIG-0737 RH-008: acknowledged write with failed refresh stays acknowledged and cannot be replayed", async () => {
  for (const asyncFailure of [false, true]) {
    const requests = [];
    let refreshes = 0;
    const ui = await mount({ table: "videos", tableLabel: "動画", confirmApply: () => true,
      fetchFn: async (_, init) => {
        const body = JSON.parse(init.body); requests.push(body);
        return json(200, body.dryRun ? preview : { ...result, pendingPublicReflection: true });
      },
      onImported: () => {
        refreshes++;
        if (asyncFailure) return Promise.reject(Error("PRIVATE_REFRESH_FAILURE"));
        throw Error("PRIVATE_REFRESH_FAILURE");
      } });
    try {
      await typeText(ui, "id,title\n1,alpha");
      await click(ui, "サーバーで確認");
      await click(ui, "確認後に反映");
      assert.equal(refreshes, 1);
      assert.equal(requests.length, 2);
      assert.match(ui.host.textContent, /反映完了.*公開ページへの反映/);
      assert.match(ui.host.querySelector('[role="alert"]').textContent, /反映は完了しましたが、一覧を再取得できませんでした/);
      assert.doesNotMatch(ui.host.innerHTML, /SECRET_PREVIEW_TOKEN|PRIVATE_REFRESH_FAILURE/);
      assert.equal(ui.host.querySelector("textarea").value, "");
      const apply = ui.host.querySelectorAll("button")[1];
      assert.equal(apply.disabled, true);
      await React.act(async () => apply.click());
      assert.equal(requests.length, 2);
    } finally { await ui.cleanup(); }
  }
});

test("MIG-0737 U01: failed or oversized preview never unlocks apply", async () => {
  for (const reply of [json(501, { error: "unsupported" }), json(200, { ...preview, rowCount: 8, preview: Array.from({length:8},(_,i)=>({id:String(i),title:"row"})) })]) {
    const ui = await mount({
      table: "videos", tableLabel: "動画", fetchFn: async () => reply.clone(),
    });
    try {
      await typeText(ui, "id,title\n1,alpha");
      await click(ui, "サーバーで確認");
      assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
    } finally { await ui.cleanup(); }
  }
});


test("MIG-0737 RH-008: missing examples cannot unlock apply; complete samples expose real confirmation bounds", async () => {
  const sent=[];
  let confirmations=0,imported=0;
  const full=(rowCount,applyMaxRows)=>({...preview,rowCount,applyMaxRows,
    preview:Array.from({length:Math.min(rowCount,20)},(_,i)=>({id:String(i),title:"ROW_"+i}))});
  const replies=[
    {...full(2,7),preview:[]},
    {...full(2,7),preview:[{id:"0",title:"PARTIAL_PRIVATE_ROW"}]},
    full(21,7),
    full(2,1),
    full(2,7),
    {...result,updated:2},
  ];
  const ui=await mount({table:"videos",tableLabel:"動画",confirmApply:()=>{confirmations++;return true;},
    onImported:()=>{imported++;},fetchFn:async(path,init)=>{
      assert.equal(path,"/api/admin/spreadsheet/import");
      sent.push(JSON.parse(init.body));
      return json(200,replies[sent.length-1]);
    }});
  const applyButton=()=>ui.host.querySelectorAll("button")[1];
  try {
    await typeText(ui,"id,title\n0,zero\n1,one");
    for(let i=0;i<2;i++){
      await click(ui,"サーバーで確認");
      assert.equal(sent.length,i+1);
      assert.ok(ui.host.querySelector('[role="alert"]'));
      assert.equal(ui.host.querySelector('[aria-label="サーバープレビュー"]'),null);
      assert.equal(applyButton().disabled,true);
      await React.act(async()=>applyButton().click());
      assert.equal(sent.length,i+1);
      assert.doesNotMatch(ui.host.innerHTML,/PARTIAL_PRIVATE_ROW|SECRET_PREVIEW_TOKEN/);
    }
    await click(ui,"サーバーで確認");
    assert.match(ui.host.textContent,/プレビュー表示: 20 \/ 21 行（最大20行）。一括反映: 7 行まで。/);
    assert.match(ui.host.textContent,/反映は7行以下に分割/);
    assert.equal(ui.host.querySelectorAll("tbody tr").length,20);
    assert.equal(applyButton().disabled,true);
    await click(ui,"サーバーで確認");
    assert.match(ui.host.textContent,/プレビュー表示: 2 \/ 2 行（最大20行）。一括反映: 1 行まで。/);
    assert.match(ui.host.textContent,/反映は1行以下に分割/);
    assert.equal(applyButton().disabled,true);
    await click(ui,"サーバーで確認");
    assert.match(ui.host.textContent,/プレビュー表示: 2 \/ 2 行（最大20行）。一括反映: 7 行まで。/);
    assert.equal(ui.host.querySelectorAll("tbody tr").length,2);
    assert.equal(applyButton().disabled,false);
    assert.doesNotMatch(ui.host.innerHTML,/SECRET_PREVIEW_TOKEN/);
    await click(ui,"確認後に反映");
    assert.equal(confirmations,1);
    assert.equal(imported,1);
    assert.equal(sent.length,6);
    assert.ok(sent.slice(0,5).every(body=>body.dryRun===true&&!("previewToken" in body)));
    assert.equal(sent[5].previewToken,preview.previewToken);
    assert.equal("dryRun" in sent[5],false);
    assert.match(ui.host.textContent,/反映完了/);
    assert.equal(applyButton().disabled,true);
  }finally{await ui.cleanup();}
});

async function selectFile(ui, file) {
  const input = ui.host.querySelector('input[type="file"]');
  assert.ok(input, "file input must exist");
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  await React.act(async () => {
    input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await flush();
}

test("MIG-0737 U01: CSV/TSV file upload reads UTF-8 and switches separator without importing", async () => {
  const requests = [];
  const fetchFn = async (_, init) => { requests.push(JSON.parse(init.body)); return json(200, preview); };
  const ui = await mount({ table: "videos", tableLabel: "動画", fetchFn });
  try {
    await selectFile(ui, {
      name: "data.TSV", size: 32,
      text: async () => "id\ttitle\n1\tbravo",
    });
    assert.equal(ui.host.querySelector("textarea").value, "id\ttitle\n1\tbravo");
    assert.equal(ui.host.querySelectorAll("select")[0].value, "tsv");
    assert.equal(requests.length, 0, "reading a file must not call the server");
    await click(ui, "サーバーで確認");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].delimiter, "tsv");
    assert.equal(requests[0].dryRun, true);
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, false);

    await selectFile(ui, { name: "next.csv", size: 12, text: async () => "id,title\n2,charlie" });
    assert.equal(ui.host.querySelectorAll("select")[0].value, "csv");
    assert.equal(ui.host.querySelector("textarea").value, "id,title\n2,charlie");
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, true, "new file invalidates old preview");
  } finally { await ui.cleanup(); }
});


test("MIG-0737 RH-008: file selection locks synchronous preview reentry and permits the same file again", async () => {
  const requests = [];
  let reads = 0;
  const ui = await mount({ table: "videos", tableLabel: "動画",
    fetchFn: async (_, init) => {
      requests.push(JSON.parse(init.body));
      return json(200, preview);
    },
  });
  try {
    await typeText(ui, "id,title\n1,old");
    await click(ui, "サーバーで確認");
    const input = ui.host.querySelector('input[type="file"]');
    let pickerValue = "";
    let resets = 0;
    // JSDOM cannot open the native file picker. Model its nonempty value
    // and observe the actual onChange handler clearing it.
    Object.defineProperty(input, "value", {
      configurable: true,
      get: () => pickerValue,
      set: value => { assert.equal(value, ""); pickerValue = value; resets++; },
    });
    const file = {
      name: "same.csv", size: 32,
      text: async () => {
        reads++;
        const button = [...ui.host.querySelectorAll("button")].find(b => b.textContent.trim() === "サーバーで確認");
        button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
        return "id,title\n2,new";
      },
    };
    for (let i = 0; i < 2; i++) {
      if (i === 1) await typeText(ui, "id,title\n3,edited");
      pickerValue = "same.csv";
      await selectFile(ui, file);
      assert.equal(pickerValue, "");
      assert.equal(resets, i + 1);
      assert.equal(reads, i + 1);
      assert.equal(requests.length, 1, "no preview while file input is being acquired");
      assert.equal(ui.host.querySelector("textarea").value, "id,title\n2,new");
      assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
    }
    await click(ui, "サーバーで確認");
    assert.equal(requests.length, 2);
    assert.equal(requests[1].text, "id,title\n2,new");
    assert.equal(requests[1].dryRun, true);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U01: files above 2 MB and unreadable files fail closed without changing text", async () => {
  const ui = await mount({ table: "videos", tableLabel: "動画" });
  try {
    let reads = 0;
    await selectFile(ui, {
      name: "too-big.csv", size: 2_000_001,
      text: async () => { reads++; return "must not be read"; },
    });
    assert.equal(reads, 0);
    assert.match(ui.host.textContent, /上限 2MB/);
    assert.equal(ui.host.querySelector("textarea").value, "");
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);

    await selectFile(ui, {
      name: "bad.csv", size: 20,
      text: async () => { throw Error("disk failed"); },
    });
    assert.match(ui.host.textContent, /ファイルの読み込みに失敗/);
    assert.equal(ui.host.querySelector("textarea").value, "");
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U01: table or API transport switch clears preview immediately and aborts in-flight dry run", async () => {
  const fetchFn = async () => json(200, preview);
  const ui = await mount({ table: "videos", tableLabel: "動画", fetchFn });
  try {
    await typeText(ui, "id,title\n1,alpha");
    await click(ui, "サーバーで確認");
    assert.match(ui.host.textContent, /&lt;PRIVATE&gt;|<PRIVATE>/);
    await ui.rerender({ table: "events", tableLabel: "イベント", fetchFn });
    assert.doesNotMatch(ui.host.textContent, /<PRIVATE>/);
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
    const otherFetch = async () => json(200, preview);
    await ui.rerender({ table: "events", tableLabel: "イベント", fetchFn: otherFetch });
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
  } finally { await ui.cleanup(); }

  let settle, signal;
  const pendingFetch = async (_, init) => {
    signal = init.signal;
    return await new Promise(resolve => { settle = resolve; });
  };
  const pendingUi = await mount({ table: "videos", tableLabel: "動画", fetchFn: pendingFetch });
  try {
    await typeText(pendingUi, "id,title\n1,alpha");
    const button = [...pendingUi.host.querySelectorAll("button")].find(b => b.textContent.trim() === "サーバーで確認");
    await React.act(async () => { button.click(); });
    assert.ok(signal);
    assert.equal(signal.aborted, false);
    await pendingUi.rerender({ table: "events", tableLabel: "イベント", fetchFn: pendingFetch });
    assert.equal(signal.aborted, true);
    assert.equal(pendingUi.host.querySelectorAll("button")[1].disabled, true);
    await React.act(async () => settle(json(200, preview)));
    await flush();
    assert.doesNotMatch(pendingUi.host.innerHTML, /SECRET_PREVIEW_TOKEN|&lt;PRIVATE&gt;/);
  } finally { await pendingUi.cleanup(); }
});

test("MIG-0737 RH-008: validation denial retains input and consumes local preview without claiming a write", async () => {
  const requests = [];
  let imported = 0;
  const text = "id,title\n1,alpha";
  const ui = await mount({table:"videos",tableLabel:"動画",confirmApply:()=>true,onImported:()=>{imported++;},
    fetchFn:async(_,init)=>{
      const body=JSON.parse(init.body);requests.push(body);
      return json(200,body.dryRun?preview:{...result,updated:0,errors:[{index:0,message:"private-provider-error"}]});
    }});
  try {
    await typeText(ui,text);
    await click(ui,"サーバーで確認");
    await click(ui,"確認後に反映");
    assert.equal(requests.length,2);
    assert.equal(imported,0);
    assert.equal(ui.host.querySelector("textarea").value,text);
    assert.match(ui.host.querySelector('[role="alert"]').textContent,/反映されませんでした.*検証エラー 1 件.*対象行: 1/);
    assert.doesNotMatch(ui.host.textContent,/反映完了|private-provider-error|サーバーで確認しました/);
    assert.equal(ui.host.querySelectorAll("button")[1].disabled,true);
    assert.doesNotMatch(ui.host.innerHTML,/SECRET_PREVIEW_TOKEN/);
    await click(ui,"サーバーで確認");
    assert.equal(requests.length,3);
    assert.equal(requests[2].dryRun,true);
  } finally {await ui.cleanup();}
});

test("MIG-0737 RH-008: validated apply exposes CURRENT public-reflection delay; contradictory receipt does not clear text", async () => {
  for(const [receipt,accepted] of [[{...result,pendingPublicReflection:true},true],[{...result,updated:2},false]]){
    let imported=0,calls=0;
    const text="id,title\n1,alpha";
    const ui=await mount({table:"videos",tableLabel:"動画",confirmApply:()=>true,onImported:()=>{imported++;},
      fetchFn:async(_,init)=>{calls++;return json(200,JSON.parse(init.body).dryRun?preview:receipt);}});
    try{
      await typeText(ui,text);
      await click(ui,"サーバーで確認");
      await click(ui,"確認後に反映");
      assert.equal(calls,2);
      assert.equal(imported,accepted?1:0);
      assert.equal(ui.host.querySelector("textarea").value,accepted?"":text);
      assert.equal(ui.host.querySelectorAll("button")[1].disabled,true);
      if(accepted)assert.match(ui.host.textContent,/反映完了.*公開ページへの反映は、静的データの再生成/);
      else{
        assert.match(ui.host.querySelector('[role="alert"]').textContent,/反映結果を確認できませんでした/);
        assert.doesNotMatch(ui.host.textContent,/反映完了|公開ページへの反映は/);
      }
    }finally{await ui.cleanup();}
  }
});


test("MIG-0737 RH-008 mapped column order is visible, missing cells cannot unlock apply, mismatched settlement retains input", async () => {
  const text = "title,id,title\nfirst,1,last";
  const good = { ...preview, mappedColumns: ["title", "id", "title"], preview: [{ id: "1", title: "last" }] };
  const requests = [];
  let imported = 0;
  let receipt = { ...good, preview: [{ id: "1" }] };
  const ui = await mount({ table: "videos", tableLabel: "動画", confirmApply: () => true,
    onImported: () => { imported++; }, fetchFn: async (_, init) => {
      const body = JSON.parse(init.body); requests.push(body);
      return json(200, body.dryRun ? receipt : { ...result, mappedColumns: ["id", "title"] });
    } });
  try {
    await typeText(ui, text);
    await click(ui, "サーバーで確認");
    assert.equal(ui.host.querySelector('[aria-label="サーバープレビュー"]'), null);
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
    receipt = good;
    await click(ui, "サーバーで確認");
    assert.deepEqual([...ui.host.querySelectorAll("th")].map(th => th.textContent), ["title", "id"]);
    assert.deepEqual([...ui.host.querySelectorAll("td")].map(td => td.textContent), ["last", "1"]);
    await click(ui, "確認後に反映");
    assert.equal(imported, 0);
    assert.equal(requests.length, 3);
    assert.equal(ui.host.querySelector("textarea").value, text);
    assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
    assert.match(ui.host.textContent, /反映結果を確認できませんでした/);
    assert.doesNotMatch(ui.host.textContent, /反映完了|SECRET_PREVIEW_TOKEN/);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 RH-008 known denial and expired preview are actionable without exposing provider data or replay", async () => {
  for (const [status, body, message] of [
    [401, { error: "PRIVATE_LOGIN_DETAIL" }, /ログインが必要/],
    [403, { error: "PRIVATE_PERMISSION_DETAIL" }, /管理者権限が必要/],
    [404, { error: "spreadsheet_disabled" }, /スプレッドシート機能が無効/],
    [404, { error: "PRIVATE_TABLE_DETAIL" }, /インポート先またはAPIが見つかりません/],
    [501, { error: "PRIVATE_UNSUPPORTED_DETAIL" }, /まだ利用できません/],
    [409, { error: "preview_required" }, /再度サーバーで確認/],
    [409, { error: "PRIVATE_CONFLICT_DETAIL" }, /反映結果を確認できませんでした/],
  ]) {
    const requests = [];
    let imported = 0;
    const text = "id,title\n1,alpha";
    const ui = await mount({ table: "videos", tableLabel: "動画", confirmApply: () => true,
      onImported: () => { imported++; }, fetchFn: async (_, init) => {
        const request = JSON.parse(init.body); requests.push(request);
        return request.dryRun ? json(200, preview) : json(status, body);
      } });
    try {
      await typeText(ui, text);
      await click(ui, "サーバーで確認");
      await click(ui, "確認後に反映");
      const alert = ui.host.querySelector('[role="alert"]');
      assert.match(alert.textContent, message);
      assert.match(alert.textContent, /現在のデータを確認してから再操作/);
      assert.equal(requests.length, 2);
      assert.equal(imported, 0);
      assert.equal(ui.host.querySelector("textarea").value, text);
      assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
      assert.doesNotMatch(ui.host.textContent, /PRIVATE_.*DETAIL|反映完了/);
      assert.doesNotMatch(ui.host.innerHTML, /SECRET_PREVIEW_TOKEN/);
      await React.act(async () => ui.host.querySelectorAll("button")[1].click());
      assert.equal(requests.length, 2);
      await click(ui, "サーバーで確認");
      assert.equal(requests.length, 3);
      assert.equal(requests[2].dryRun, true);
    } finally { await ui.cleanup(); }
  }
  for (const [status, body, message] of [
    [401, {}, /ログインが必要/], [403, {}, /管理者権限が必要/],
    [404, { error: "spreadsheet_disabled" }, /機能が無効/],
    [501, {}, /まだ利用できません/], [409, { error: "preview_required" }, /再度サーバーで確認/],
  ]) {
    let calls = 0;
    const ui = await mount({ table: "videos", tableLabel: "動画",
      fetchFn: async () => { calls++; return json(status, body); } });
    try {
      await typeText(ui, "id,title\n1,alpha");
      await click(ui, "サーバーで確認");
      assert.match(ui.host.querySelector('[role="alert"]').textContent, message);
      assert.equal(ui.host.querySelectorAll("button")[1].disabled, true);
      assert.equal(calls, 1);
    } finally { await ui.cleanup(); }
  }
});
