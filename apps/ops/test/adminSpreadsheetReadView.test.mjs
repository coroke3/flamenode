import assert from "node:assert/strict";
import { test } from "node:test";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { AdminSpreadsheetReadView } from "../.test-dist/apps/ops/src/routes/admin/AdminSpreadsheetReadView.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://flamenode.test/admin/spreadsheet",
});
for (const key of ["window", "document", "navigator", "HTMLElement", "Node"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: dom.window[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const table = (name, mode = "editable") =>
  ({ table: name, label: name === "videos" ? "動画" : "イベント", group: "コンテンツ", mode });
const catalog = {
  tables: [table("videos"), table("events", "readonly")],
  groups: { "コンテンツ": [table("videos"), table("events", "readonly")] },
  // One-row pages make the limit+1 hasMore fixtures valid producer receipts.
  pageSize: 1,
  discoveredAt: "2026-10-30T00:00:00.000Z",
};
function page(name, current, hasMore = false) {
  return {
    def: table(name), columns: [{ name: "title", type: "TEXT", notNull: false, pk: 0, editable: true }],
    primaryKeys: ["id"], rows: [{ title: current === 1 ? "<unsafe>" : "page two" }],
    hasMore, page: current, limit: 1,
  };
}
const json = (status, data) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function exportResponse(format = "csv", body = "id,name\n1,private export") {
  return new Response(body, { headers: {
    "content-type": format === "tsv" ? "text/tab-separated-values" : "text/csv",
    "X-Spreadsheet-Truncated": "0",
  } });
}
function fetchWithExport(exportFn) {
  return async (path, init) => {
    if (path.includes("/tables")) return json(200, catalog);
    const params = new URL("https://flamenode.test" + path).searchParams;
    if (path.includes("/data")) {
      const currentPage = Number(params.get("page"));
      return json(200, page(params.get("table"), currentPage, currentPage === 1));
    }
    assert.match(path, /\/export\?/);
    return exportFn(path, init);
  };
}
function observeExports() {
  const oldCreate = URL.createObjectURL;
  const oldRevoke = URL.revokeObjectURL;
  const oldClick = dom.window.HTMLAnchorElement.prototype.click;
  const oldClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const oldExec = document.execCommand;
  const effects = { created: [], downloaded: [], revoked: [], copied: [], fallback: [] };
  const clipboard = { writeText: async (body) => { effects.copied.push(body); } };
  URL.createObjectURL = (blob) => {
    effects.created.push(blob);
    return `blob:https://flamenode.test/export-${effects.created.length}`;
  };
  URL.revokeObjectURL = (url) => effects.revoked.push(url);
  dom.window.HTMLAnchorElement.prototype.click = function () {
    effects.downloaded.push(this.download);
  };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
  document.execCommand = (command) => {
    effects.fallback.push({ command, body: document.querySelector("textarea")?.value });
    return true;
  };
  return {
    effects, clipboard,
    restore() {
      URL.createObjectURL = oldCreate;
      URL.revokeObjectURL = oldRevoke;
      dom.window.HTMLAnchorElement.prototype.click = oldClick;
      if (oldClipboard) Object.defineProperty(navigator, "clipboard", oldClipboard);
      else delete navigator.clipboard;
      document.execCommand = oldExec;
    },
  };
}
function exportButton(host, label = "CSV ダウンロード") {
  const button = [...host.querySelectorAll("button")].find(item => item.textContent === label);
  assert.ok(button, `missing export control: ${label}`);
  return button;
}
async function flush() {
  await React.act(async () => { await new Promise((resolve) => setImmediate(resolve)); });
}
async function mount(fetchFn, initialTable) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(AdminSpreadsheetReadView, { fetchFn, initialTable }));
  });
  await flush();
  await flush();
  return {
    host,
    rerender: async (newFetchFn, newInitialTable) => {
      await React.act(async () => {
        root.render(React.createElement(AdminSpreadsheetReadView, {
          fetchFn: newFetchFn, initialTable: newInitialTable,
        }));
      });
      await flush();
    },
    cleanup: async () => {
      await React.act(async () => root.unmount());
      host.remove();
    },
  };
}

test("MIG-0737 U01: initial SSR is inert and contains no user data", () => {
  const html = renderToStaticMarkup(React.createElement(AdminSpreadsheetReadView));
  assert.match(html, /テーブルを読み込み中/);
  assert.doesNotMatch(html, /<form|<input|<button/);
});

test("MIG-0737 U01: reads known table rows, escapes content, pages and switches tables", async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    if (url.includes("/tables")) return json(200, catalog);
    const params = new URL("https://flamenode.test" + url).searchParams;
    return json(200, page(params.get("table"), Number(params.get("page")), Number(params.get("page")) === 1));
  };
  const ui = await mount(fetchFn, "videos");
  try {
    assert.match(ui.host.textContent, /動画/);
    assert.match(ui.host.textContent, /<unsafe>/);
    assert.match(ui.host.innerHTML, /&lt;unsafe&gt;/);
    assert.doesNotMatch(ui.host.innerHTML, /<unsafe>/);
    assert.equal(ui.host.querySelectorAll("input,form,textarea,[contenteditable=true]").length, 0);
    const next = [...ui.host.querySelectorAll("button")].find((b) => b.textContent === "次へ");
    assert.equal(next.disabled, false);
    await React.act(async () => next.click());
    await flush();
    assert.match(ui.host.textContent, /page two/);
    const event = [...ui.host.querySelectorAll("nav button")].find((b) => b.textContent.includes("イベント"));
    await React.act(async () => event.click());
    await flush();
    assert.match(ui.host.textContent, /イベント/);
    assert.equal(event.getAttribute("aria-pressed"), "true");
    assert.ok(calls.some((x) => x.url === "/api/admin/spreadsheet/data?table=videos&page=2"));
    assert.ok(calls.some((x) => x.url === "/api/admin/spreadsheet/data?table=events&page=1"));
    for (const { init } of calls) {
      assert.equal(init.method, "GET");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
    }
  } finally { await ui.cleanup(); }
});

test("MIG-0737 T01: only explicit disabled 404 shows CURRENT disabled copy", async () => {
  const ui = await mount(async () => json(404, { error: "spreadsheet_disabled" }));
  try {
    assert.match(ui.host.textContent, /ADMIN_SPREADSHEET_ENABLED=true/);
    assert.match(ui.host.textContent, /npm run dev/);
    assert.equal(ui.host.querySelectorAll("table,nav button").length, 0);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U01: generic 404 and anonymous are not treated as a disabled feature", async () => {
  for (const [status, body, expected] of [
    [404, { error: "unknown_table" }, "テーブルが見つかりません。"],
    [401, { error: "unauthorized" }, "ログインが必要です。"],
    [403, { reason: "admin_required" }, "管理者権限が必要です。"],
  ]) {
    const ui = await mount(async () => json(status, body));
    try {
      assert.match(ui.host.textContent, new RegExp(expected));
      assert.doesNotMatch(ui.host.textContent, /ADMIN_SPREADSHEET_ENABLED=true/);
    } finally { await ui.cleanup(); }
  }
});

test("MIG-0737 U01: failed catalog never renders spreadsheet data or writes", async () => {
  const ui = await mount(async () => { throw Error("offline"); });
  try {
    assert.match(ui.host.textContent, /データを取得できませんでした/);
    assert.equal(ui.host.querySelectorAll("table,nav button").length, 0);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U01: CSV and TSV download clicks are GET-only and revoke blob URLs", async () => {
  const calls = [];
  const downloads = [];
  const oldCreate = URL.createObjectURL;
  const oldRevoke = URL.revokeObjectURL;
  const oldClick = dom.window.HTMLAnchorElement.prototype.click;
  URL.createObjectURL = () => "blob:https://flamenode.test/export";
  URL.revokeObjectURL = (url) => downloads.push(["revoke", url]);
  dom.window.HTMLAnchorElement.prototype.click = function () {
    downloads.push(["click", this.download, this.href]);
  };
  const ui = await mount(async (path, init) => {
    calls.push({ path, init });
    if (path.includes("/tables")) return json(200, catalog);
    if (path.includes("/data")) return json(200, page("videos", 1));
    if (path.includes("/export")) {
      const tsv = path.includes("format=tsv");
      return new Response(tsv ? "id\tname" : "id,name", {
        status: 200,
        headers: {
          "content-type": tsv ? "text/tab-separated-values" : "text/csv",
          "X-Spreadsheet-Truncated": tsv ? "1" : "0",
        },
      });
    }
    throw Error("unexpected API path");
  }, "videos");
  try {
    const csv = [...ui.host.querySelectorAll("button")].find(b => b.textContent === "CSV ダウンロード");
    const tsv = [...ui.host.querySelectorAll("button")].find(b => b.textContent === "TSV ダウンロード");
    assert.ok(csv);
    assert.ok(tsv);
    await React.act(async () => csv.click());
    await flush();
    await React.act(async () => tsv.click());
    await flush();
    assert.ok(downloads.some(x => x[0] === "click" && x[1] === "videos.csv"));
    assert.ok(downloads.some(x => x[0] === "click" && x[1] === "videos-partial.tsv"));
    assert.equal(downloads.filter(x => x[0] === "revoke").length, 2);
    assert.match(ui.host.textContent, /一部のデータのみ保存しました/);
    assert.ok(calls.some(x => x.path.includes("/export?table=videos&format=csv&header=1")));
    assert.ok(calls.some(x => x.path.includes("/export?table=videos&format=tsv&header=1")));
    assert.ok(calls.every(x => x.init.method === "GET"));
  } finally {
    await ui.cleanup();
    URL.createObjectURL = oldCreate;
    URL.revokeObjectURL = oldRevoke;
    dom.window.HTMLAnchorElement.prototype.click = oldClick;
  }
});

test("MIG-0737 U01: followed page and export receipts never expose rows or a file", async () => {
  const observed = observeExports();
  let bodyReads = 0;
  const ui = await mount(async (path, init) => {
    assert.equal(init.redirect, "error");
    if (path.includes("/tables")) return json(200, catalog);
    if (path.includes("/export")) return {
      status: 200, redirected: true, headers: new Headers({ "content-type": "text/csv" }),
      blob: async () => { bodyReads++; return new Blob(["private-export"]); },
    };
    return { status: 200, redirected: true, json: async () => { bodyReads++; return page("videos", 1); } };
  }, "videos");
  try {
    assert.equal(ui.host.querySelectorAll("tbody tr").length, 0);
    assert.match(ui.host.textContent, /データを取得できませんでした/);
    await React.act(async () => exportButton(ui.host, "CSV ダウンロード").click());
    await flush();
    assert.equal(bodyReads, 0);
    assert.deepEqual(observed.effects, { created: [], downloaded: [], revoked: [], copied: [], fallback: [] });
    assert.doesNotMatch(ui.host.textContent, /private-export|ダウンロードしました/);
  } finally {
    await ui.cleanup();
    observed.restore();
  }
});

test("MIG-0737 U01: export JSON response is not downloaded", async () => {
  let downloaded = 0;
  const oldCreate = URL.createObjectURL;
  URL.createObjectURL = () => { downloaded++; return "blob:invalid"; };
  const ui = await mount(async (path) => {
    if (path.includes("/tables")) return json(200, catalog);
    if (path.includes("/data")) return json(200, page("videos", 1));
    return json(200, { error: "invalid_response" });
  });
  try {
    const csv = [...ui.host.querySelectorAll("button")].find(b => b.textContent === "CSV ダウンロード");
    await React.act(async () => csv.click());
    await flush();
    assert.equal(downloaded, 0);
    assert.match(ui.host.textContent, /データを取得できませんでした/);
  } finally {
    await ui.cleanup();
    URL.createObjectURL = oldCreate;
  }
});

test("MIG-0737 U01: CSV clipboard copy supports primary API and denied-grant fallback", async () => {
  const oldClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const oldExec = document.execCommand;
  const copied = [];
  let usedFallback = false;
  const fetchFn = async (path, init) => {
    assert.equal(init.method, "GET");
    if (path.includes("/tables")) return json(200, catalog);
    if (path.includes("/data")) return json(200, page("videos", 1));
    return new Response("id,name\n1,value", { status: 200, headers: {
      "content-type": "text/csv", "X-Spreadsheet-Truncated": "1",
    } });
  };
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async (body) => copied.push(body),
  } });
  const ui = await mount(fetchFn, "videos");
  try {
    const button = [...ui.host.querySelectorAll("button")].find(x => x.textContent === "コピー (CSV)");
    assert.ok(button);
    await React.act(async () => button.click());
    await flush();
    assert.deepEqual(copied, ["id,name\n1,value"]);
    assert.match(ui.host.textContent, /クリップボードにコピーしました（件数上限で一部のみ）/);

    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async () => { throw Error("permission denied"); },
    } });
    document.execCommand = (command) => {
      assert.equal(command, "copy");
      usedFallback = true;
      return true;
    };
    await React.act(async () => button.click());
    await flush();
    assert.equal(usedFallback, true);
    assert.equal(ui.host.querySelectorAll("textarea").length, 0);

    document.execCommand = () => false;
    await React.act(async () => button.click());
    await flush();
    assert.match(ui.host.textContent, /クリップボードへのコピーに失敗しました/);
  } finally {
    await ui.cleanup();
    if (oldClipboard) Object.defineProperty(navigator, "clipboard", oldClipboard);
    else delete navigator.clipboard;
    document.execCommand = oldExec;
  }
});

test("MIG-0737 U01: previous-page navigation hides stale rows until the new response", async () => {
  let blockPrevious = false;
  let resolvePrevious;
  const fetchFn = async (path) => {
    if (path.includes("/tables")) return json(200, catalog);
    if (!path.includes("/data")) throw Error("unexpected export request");
    const requestedPage = Number(new URL("https://flamenode.test" + path).searchParams.get("page"));
    if (blockPrevious && requestedPage === 1) {
      return new Promise((resolve) => { resolvePrevious = resolve; });
    }
    return json(200, page("videos", requestedPage, requestedPage === 1));
  };
  const ui = await mount(fetchFn, "videos");
  try {
    const next = [...ui.host.querySelectorAll("button")].find(b => b.textContent === "次へ");
    await React.act(async () => next.click());
    await flush();
    assert.match(ui.host.textContent, /page two/);
    blockPrevious = true;
    const prev = [...ui.host.querySelectorAll("button")].find(b => b.textContent === "前へ");
    await React.act(async () => prev.click());
    assert.ok(resolvePrevious, "new page was requested");
    assert.doesNotMatch(ui.host.textContent, /page two/);
    assert.match(ui.host.textContent, /読み込み中/);
    await React.act(async () => resolvePrevious(json(200, page("videos", 1, true))));
    await flush();
    assert.match(ui.host.textContent, /<unsafe>/);
    assert.doesNotMatch(ui.host.textContent, /page two/);
  } finally {
    await ui.cleanup();
  }
});

test("MIG-0737 U01: changing the API transport clears previous session rows immediately", async () => {
  let resolveCatalog;
  const firstFetch = async (path) => {
    if (path.includes("/tables")) return json(200, catalog);
    return json(200, { ...page("videos", 1), rows: [{ title: "SESSION_A_PRIVATE" }] });
  };
  const secondFetch = async (path) => {
    if (path.includes("/tables")) {
      return new Promise((resolve) => { resolveCatalog = resolve; });
    }
    return json(200, { ...page("videos", 1), rows: [{ title: "SESSION_B_PRIVATE" }] });
  };
  const ui = await mount(firstFetch, "videos");
  try {
    assert.match(ui.host.textContent, /SESSION_A_PRIVATE/);
    await ui.rerender(secondFetch, "videos");
    assert.ok(resolveCatalog, "new catalog request must run");
    assert.doesNotMatch(ui.host.textContent, /SESSION_A_PRIVATE/);
    assert.match(ui.host.textContent, /テーブルを読み込み中/);
    await React.act(async () => resolveCatalog(json(200, catalog)));
    await flush();
    assert.match(ui.host.textContent, /SESSION_B_PRIVATE/);
    assert.doesNotMatch(ui.host.textContent, /SESSION_A_PRIVATE/);
  } finally {
    await ui.cleanup();
  }
});

test("MIG-0737 U01: mismatched server page/table identities never render rows", async () => {
  for (const wrongPage of [page("events", 1), page("videos", 2)]) {
    const ui = await mount(async (path) =>
      path.includes("/tables") ? json(200, catalog) : json(200, wrongPage), "videos");
    try {
      assert.equal(ui.host.querySelectorAll("tbody tr").length, 0);
      assert.doesNotMatch(ui.host.textContent, /<unsafe>/);
      assert.match(ui.host.textContent, /データを取得できませんでした/);
    } finally {
      await ui.cleanup();
    }
  }
});

for (const contextChange of ["transport", "initialTable"]) {
  for (const [label, format] of [
    ["CSV ダウンロード", "csv"], ["TSV ダウンロード", "tsv"], ["コピー (CSV)", "csv"],
  ]) {
    test(`MIG-0737 U01: ${contextChange} cancels pending ${label} even when the table stays videos`, async () => {
      const observed = observeExports();
      const pending = deferred();
      let signal;
      const firstFetch = fetchWithExport((_path, init) => {
        signal = init.signal;
        return pending.promise;
      });
      const secondFetch = fetchWithExport(() => exportResponse(format));
      const ui = await mount(firstFetch, "videos");
      try {
        await React.act(async () => exportButton(ui.host, label).click());
        assert.ok(signal);
        assert.equal(exportButton(ui.host, label).disabled, true);
        await ui.rerender(contextChange === "transport" ? secondFetch : firstFetch,
          contextChange === "transport" ? "videos" : "not-in-catalog");
        assert.equal(ui.host.querySelector('nav button[aria-pressed="true"]')?.textContent, "動画 (RW)");
        assert.equal(signal.aborted, true);
        assert.equal(exportButton(ui.host, label).disabled, false);
        // This transport deliberately ignores AbortSignal and still returns its old data.
        await React.act(async () => pending.resolve(exportResponse(format)));
        await flush();
        assert.deepEqual(observed.effects, { created: [], downloaded: [], revoked: [], copied: [], fallback: [] });
        assert.doesNotMatch(ui.host.textContent, /ダウンロードしました|コピーしました|エクスポートに失敗/);
      } finally {
        await ui.cleanup();
        observed.restore();
      }
    });
  }
}

test("MIG-0737 U01: a pending blob text read cannot copy after transport replacement", async () => {
  const observed = observeExports();
  const pendingText = deferred();
  let textStarted = false;
  const firstFetch = fetchWithExport(() => {
    const response = exportResponse();
    const blob = new Blob(["old private data"], { type: "text/csv" });
    blob.text = () => { textStarted = true; return pendingText.promise; };
    response.blob = async () => blob;
    return response;
  });
  const secondFetch = fetchWithExport(() => exportResponse());
  const ui = await mount(firstFetch, "videos");
  try {
    await React.act(async () => exportButton(ui.host, "コピー (CSV)").click());
    await flush();
    assert.equal(textStarted, true);
    await ui.rerender(secondFetch, "videos");
    await React.act(async () => pendingText.resolve("OLD_SESSION_PRIVATE"));
    await flush();
    assert.deepEqual(observed.effects.copied, []);
    assert.deepEqual(observed.effects.fallback, []);
    assert.doesNotMatch(ui.host.textContent, /コピーしました|コピーに失敗|OLD_SESSION_PRIVATE/);
    assert.equal(exportButton(ui.host, "コピー (CSV)").disabled, false);
  } finally {
    await ui.cleanup();
    observed.restore();
  }
});

for (const outcome of ["resolve", "reject"]) {
  test(`MIG-0737 U01: old clipboard ${outcome} cannot affect a newer export after a table change`, async () => {
    const observed = observeExports();
    const pendingClipboard = deferred();
    const pendingExport = deferred();
    let newSignal;
    observed.clipboard.writeText = (body) => {
      observed.effects.copied.push(body);
      return pendingClipboard.promise;
    };
    const fetchFn = fetchWithExport((path, init) => {
      if (path.includes("table=videos")) return exportResponse();
      newSignal = init.signal;
      return pendingExport.promise;
    });
    const ui = await mount(fetchFn, "videos");
    try {
      await React.act(async () => exportButton(ui.host, "コピー (CSV)").click());
      await flush();
      assert.equal(observed.effects.copied.length, 1);
      const events = [...ui.host.querySelectorAll("nav button")].find(button => button.textContent.includes("イベント"));
      await React.act(async () => events.click());
      await flush();
      await React.act(async () => exportButton(ui.host).click());
      assert.ok(newSignal);
      assert.equal(exportButton(ui.host).disabled, true);
      await React.act(async () => pendingClipboard[outcome](outcome === "reject" ? new Error("grant denied") : undefined));
      await flush();
      assert.deepEqual(observed.effects.fallback, []);
      assert.equal(document.querySelectorAll("textarea").length, 0);
      assert.doesNotMatch(ui.host.textContent, /コピーしました|コピーに失敗|エクスポートに失敗/);
      assert.equal(newSignal.aborted, false);
      assert.equal(exportButton(ui.host).disabled, true, "old finally must not release the new export");
      await React.act(async () => pendingExport.resolve(exportResponse()));
      await flush();
      assert.deepEqual(observed.effects.downloaded, ["events.csv"]);
      assert.equal(exportButton(ui.host).disabled, false);
    } finally {
      await ui.cleanup();
      observed.restore();
    }
  });
}

test("MIG-0737 U01: unmount prevents delayed clipboard rejection from using the fallback", async () => {
  const observed = observeExports();
  const pendingClipboard = deferred();
  observed.clipboard.writeText = (body) => {
    observed.effects.copied.push(body);
    return pendingClipboard.promise;
  };
  const ui = await mount(fetchWithExport(() => exportResponse()), "videos");
  let unmounted = false;
  try {
    await React.act(async () => exportButton(ui.host, "コピー (CSV)").click());
    await flush();
    assert.equal(observed.effects.copied.length, 1);
    await ui.cleanup();
    unmounted = true;
    await React.act(async () => pendingClipboard.reject(new Error("grant denied after unmount")));
    await flush();
    assert.deepEqual(observed.effects.fallback, []);
    assert.equal(document.querySelectorAll("textarea").length, 0);
  } finally {
    if (!unmounted) await ui.cleanup();
    observed.restore();
  }
});

test("MIG-0737 U01: the old response cannot finish or unlock a new transport export", async () => {
  const observed = observeExports();
  const oldResponse = deferred();
  const newResponse = deferred();
  let newSignal;
  const firstFetch = fetchWithExport(() => oldResponse.promise);
  const secondFetch = fetchWithExport((_path, init) => {
    newSignal = init.signal;
    return newResponse.promise;
  });
  const ui = await mount(firstFetch, "videos");
  try {
    await React.act(async () => exportButton(ui.host).click());
    await ui.rerender(secondFetch, "videos");
    assert.equal(exportButton(ui.host).disabled, false);
    await React.act(async () => exportButton(ui.host).click());
    assert.ok(newSignal);
    await React.act(async () => oldResponse.resolve(exportResponse("csv", "OLD_SESSION_PRIVATE")));
    await flush();
    assert.deepEqual(observed.effects.created, []);
    assert.equal(exportButton(ui.host).disabled, true);
    assert.equal(newSignal.aborted, false);
    await React.act(async () => newResponse.resolve(exportResponse("csv", "NEW_SESSION_PRIVATE")));
    await flush();
    assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
    assert.equal(await observed.effects.created[0].text(), "NEW_SESSION_PRIVATE");
    assert.equal(observed.effects.revoked.length, 1);
    assert.equal(exportButton(ui.host).disabled, false);
  } finally {
    await ui.cleanup();
    observed.restore();
  }
});

test("MIG-0737 U01: completed export notices are cleared when the transport changes", async () => {
  const observed = observeExports();
  const firstFetch = fetchWithExport(() => exportResponse());
  const secondFetch = fetchWithExport(() => exportResponse());
  const ui = await mount(firstFetch, "videos");
  try {
    await React.act(async () => exportButton(ui.host).click());
    await flush();
    assert.match(ui.host.textContent, /CSV をダウンロードしました/);
    await ui.rerender(secondFetch, "videos");
    assert.doesNotMatch(ui.host.textContent, /ダウンロードしました|エクスポートに失敗/);
    assert.equal(exportButton(ui.host).disabled, false);
  } finally {
    await ui.cleanup();
    observed.restore();
  }
});

test("MIG-0737 U01: page navigation keeps a table-wide export active", async () => {
  const observed = observeExports();
  const pending = deferred();
  let signal;
  const ui = await mount(fetchWithExport((_path, init) => {
    signal = init.signal;
    return pending.promise;
  }), "videos");
  try {
    await React.act(async () => exportButton(ui.host).click());
    const next = [...ui.host.querySelectorAll("button")].find(button => button.textContent === "次へ");
    await React.act(async () => next.click());
    await flush();
    assert.match(ui.host.textContent, /page two/);
    assert.equal(signal.aborted, false);
    assert.equal(exportButton(ui.host).disabled, true);
    await React.act(async () => pending.resolve(exportResponse()));
    await flush();
    assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
    assert.equal(observed.effects.revoked.length, 1);
    assert.equal(exportButton(ui.host).disabled, false);
  } finally {
    await ui.cleanup();
    observed.restore();
  }
});


test("MIG-0737 U01: same active table on page one preserves rows and a pending export", async () => {
  const observed = observeExports();
  const pending = deferred();
  const requests = [];
  let exportSignal;
  const fn = async (path, init) => {
    requests.push({ path, method: init.method });
    if (path.includes("/tables")) return json(200, catalog);
    if (path.includes("/data")) return json(200, page("videos", 1, true));
    exportSignal = init.signal;
    return pending.promise;
  };
  const ui = await mount(fn, "videos");
  try {
    await React.act(async () => exportButton(ui.host).click());
    const active = ui.host.querySelector('nav button[aria-pressed="true"]');
    assert.ok(active);
    await React.act(async () => active.click());
    await flush();
    assert.match(ui.host.textContent, /<unsafe>/);
    assert.equal(requests.filter(x => x.path.includes("/data")).length, 1);
    assert.equal(exportSignal.aborted, false);
    assert.equal(exportButton(ui.host).disabled, true);
    await React.act(async () => pending.resolve(exportResponse()));
    await flush();
    assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
    assert.ok(requests.every(x => x.method === "GET"));
  } finally {
    await ui.cleanup();
    observed.restore();
  }
});

test("MIG-0737 U01: reselecting active table on page two resets to page one", async () => {
  const reads = [];
  const fn = async (path, init) => {
    assert.equal(init.method, "GET");
    if (path.includes("/tables")) return json(200, catalog);
    const params = new URL(path, "https://flamenode.test").searchParams;
    const n = Number(params.get("page"));
    reads.push(n);
    return json(200, page(params.get("table"), n, n === 1));
  };
  const ui = await mount(fn, "videos");
  try {
    await React.act(async () => exportButton(ui.host, "次へ").click());
    await flush();
    assert.match(ui.host.textContent, /page two/);
    await React.act(async () => ui.host.querySelector('nav button[aria-pressed="true"]').click());
    await flush();
    assert.match(ui.host.textContent, /<unsafe>/);
    assert.deepEqual(reads, [1, 2, 1]);
  } finally { await ui.cleanup(); }
});

test("MIG-0737 U01: explicit reload retries a failed page and refreshes read-only rows", async () => {
  for (const status of [403, 503]) {
    const reads = [];
    const fn = async (path, init) => {
      assert.equal(init.method, "GET");
      if (path.includes("/tables")) return json(200, catalog);
      reads.push(path);
      if (reads.length === 1) return json(status, { reason: "admin_required" });
      return json(200, { ...page("videos", 1), rows: [{ title: "reload " + reads.length }] });
    };
    const ui = await mount(fn, "videos");
    try {
      assert.equal(ui.host.querySelector("table"), null);
      await React.act(async () => ui.host.querySelector('nav button[aria-pressed="true"]').click());
      await flush();
      assert.equal(reads.length, 1, "same-page selection is inert even after failure");
      assert.equal(exportButton(ui.host, "再読込").disabled, false);
      await React.act(async () => exportButton(ui.host, "再読込").click());
      await flush();
      assert.match(ui.host.textContent, /reload 2/);
      await React.act(async () => exportButton(ui.host, "再読込").click());
      await flush();
      assert.match(ui.host.textContent, /reload 3/);
      assert.deepEqual(reads, Array(3).fill("/api/admin/spreadsheet/data?table=videos&page=1"));
    } finally { await ui.cleanup(); }
  }
});

test("MIG-0737 U01: stale explicit reload cannot overwrite newer table rows", async () => {
  for (const staleStatus of [200, 403]) {
    const pending = deferred();
    let oldSignal;
    let videoReads = 0;
    const fn = async (path, init) => {
      assert.equal(init.method, "GET");
      if (path.includes("/tables")) return json(200, catalog);
      const name = new URL(path, "https://flamenode.test").searchParams.get("table");
      if (name === "videos" && ++videoReads === 2) {
        oldSignal = init.signal;
        return pending.promise;
      }
      return json(200, { ...page(name, 1), rows: [{ title: name === "events" ? "current events" : "initial videos" }] });
    };
    const ui = await mount(fn, "videos");
    try {
      await React.act(async () => exportButton(ui.host, "再読込").click());
      await flush();
      assert.ok(oldSignal);
      assert.equal(exportButton(ui.host, "再読込").disabled, true);
      const events = [...ui.host.querySelectorAll("nav button")].find(b => b.textContent.includes("イベント"));
      await React.act(async () => events.click());
      await flush();
      assert.equal(oldSignal.aborted, true);
      assert.match(ui.host.textContent, /current events/);
      await React.act(async () => pending.resolve(staleStatus === 200
        ? json(200, { ...page("videos", 1), rows: [{ title: "stale videos" }] })
        : json(403, { reason: "admin_required" })));
      await flush();
      assert.match(ui.host.textContent, /current events/);
      assert.doesNotMatch(ui.host.textContent, /stale videos|管理者権限が必要/);
    } finally { await ui.cleanup(); }
  }
});

const pageDenials = [
  { name: "anonymous", status: 401, body: { error: "unauthenticated" } },
  { name: "forbidden", status: 403, body: { reason: "admin_required" } },
  { name: "raw-403-empty", status: 403, response: () => new Response(null, { status: 403 }) },
  { name: "raw-403-html", status: 403, response: () => new Response("<html>denied</html>", { status: 403 }) },
  { name: "raw-403-null", status: 403, body: null },
  { name: "raw-403-array", status: 403, body: [] },
  { name: "disabled", status: 404, body: { error: "spreadsheet_disabled" } },
];

for (const denial of pageDenials) {
  for (const [label, format] of [
    ["CSV ダウンロード", "csv"], ["TSV ダウンロード", "tsv"], ["コピー (CSV)", "csv"],
  ]) {
    test("MIG-0737 U01 export denial: current " + denial.name + " reload fences pending " + label, async () => {
      const observed = observeExports();
      const pending = deferred();
      let reads = 0;
      let signal;
      const fn = async (path, init) => {
        assert.equal(init.method, "GET");
        if (path.includes("/tables")) return json(200, catalog);
        if (path.includes("/data")) return ++reads === 1
          ? json(200, page("videos", 1)) : (denial.response?.() ?? json(denial.status, denial.body));
        signal = init.signal;
        return pending.promise;
      };
      const ui = await mount(fn, "videos");
      try {
        await React.act(async () => exportButton(ui.host, label).click());
        await React.act(async () => exportButton(ui.host, "再読込").click());
        await flush();
        assert.equal(ui.host.querySelector("table") === null, true);
        if (denial.status === 403) assert.match(ui.host.textContent, /管理者権限が必要です/);
        const abortedAtDenial = signal.aborted;
        await React.act(async () => pending.resolve(exportResponse(format)));
        await flush();
        assert.deepEqual(observed.effects, { created: [], downloaded: [], revoked: [], copied: [], fallback: [] });
        assert.equal(abortedAtDenial, true);
        assert.doesNotMatch(ui.host.textContent, /ダウンロードしました|コピーしました|エクスポートに失敗/);
        if (denial.name !== "disabled") assert.equal(exportButton(ui.host, label).disabled, false);
        assert.equal(reads, 2);
      } finally {
        await ui.cleanup();
        observed.restore();
      }
    });
  }
}

for (const phase of ["blob", "text"]) {
  test("MIG-0737 U01 export denial: pending " + phase + " conversion cannot deliver after a denial", async () => {
    const observed = observeExports();
    const pending = deferred();
    let reads = 0;
    let started = false;
    let signal;
    const fn = async (path, init) => {
      assert.equal(init.method, "GET");
      if (path.includes("/tables")) return json(200, catalog);
      if (path.includes("/data")) return ++reads === 1
        ? json(200, page("videos", 1)) : json(403, { reason: "admin_required" });
      signal = init.signal;
      const response = exportResponse();
      if (phase === "blob") {
        response.blob = () => { started = true; return pending.promise; };
      } else {
        const blob = new Blob(["private export"], { type: "text/csv" });
        blob.text = () => { started = true; return pending.promise; };
        response.blob = async () => blob;
      }
      return response;
    };
    const ui = await mount(fn, "videos");
    try {
      await React.act(async () => exportButton(ui.host, phase === "blob" ? "CSV ダウンロード" : "コピー (CSV)").click());
      await flush();
      assert.equal(started, true);
      await React.act(async () => exportButton(ui.host, "再読込").click());
      await flush();
      await React.act(async () => pending.resolve(phase === "blob"
        ? new Blob(["private export"], { type: "text/csv" }) : "private export"));
      await flush();
      assert.deepEqual(observed.effects, { created: [], downloaded: [], revoked: [], copied: [], fallback: [] });
      assert.equal(signal.aborted, true);
      assert.equal(exportButton(ui.host).disabled, false);
    } finally {
      await ui.cleanup();
      observed.restore();
    }
  });
}

for (const phase of ["response", "clipboard"]) {
  for (const outcome of ["resolve", "reject"]) {
    test("MIG-0737 U01 export denial: old " + phase + " " + outcome + " preserves an authorized replacement export", async () => {
      const observed = observeExports();
      const oldOperation = deferred();
      const newExport = deferred();
      let reads = 0;
      let exports = 0;
      const signals = [];
      if (phase === "clipboard") {
        observed.clipboard.writeText = (body) => {
          observed.effects.copied.push(body);
          return oldOperation.promise;
        };
      }
      const fn = async (path, init) => {
        assert.equal(init.method, "GET");
        if (path.includes("/tables")) return json(200, catalog);
        if (path.includes("/data")) return ++reads === 2
          ? json(403, { reason: "admin_required" }) : json(200, page("videos", 1));
        signals.push(init.signal);
        return ++exports === 1
          ? phase === "response" ? oldOperation.promise : exportResponse()
          : newExport.promise;
      };
      const ui = await mount(fn, "videos");
      try {
        await React.act(async () => exportButton(ui.host, phase === "response" ? "CSV ダウンロード" : "コピー (CSV)").click());
        await flush();
        if (phase === "clipboard") assert.equal(observed.effects.copied.length, 1, "OS clipboard request is already dispatched");
        await React.act(async () => exportButton(ui.host, "再読込").click());
        await flush();
        assert.match(ui.host.textContent, /管理者権限が必要/);
        assert.equal(signals[0].aborted, true);
        await React.act(async () => exportButton(ui.host, "再読込").click());
        await flush();
        assert.equal(reads, 3);
        assert.match(ui.host.textContent, /<unsafe>/);
        assert.equal(exportButton(ui.host).disabled, false);
        await React.act(async () => exportButton(ui.host).click());
        assert.equal(exports, 2);
        await React.act(async () => oldOperation[outcome](outcome === "reject"
          ? new Error("old operation failed") : phase === "response" ? exportResponse() : undefined));
        await flush();
        assert.deepEqual(observed.effects.downloaded, []);
        assert.deepEqual(observed.effects.fallback, []);
        assert.equal(document.querySelectorAll("textarea").length, 0);
        assert.doesNotMatch(ui.host.textContent, /ダウンロードしました|コピーしました|コピーに失敗|エクスポートに失敗/);
        assert.equal(signals[1].aborted, false);
        assert.equal(exportButton(ui.host).disabled, true, "old finally cannot release the replacement");
        await React.act(async () => newExport.resolve(exportResponse("csv", "authorized recovery")));
        await flush();
        assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
        assert.equal(await observed.effects.created[0].text(), "authorized recovery");
        assert.equal(observed.effects.revoked.length, 1);
        assert.equal(observed.effects.copied.length, phase === "clipboard" ? 1 : 0);
        assert.equal(exportButton(ui.host).disabled, false);
      } finally {
        await ui.cleanup();
        observed.restore();
      }
    });
  }
}

for (const result of [
  { name: "successful reload", status: 200, body: page("videos", 1) },
  { name: "transient 503", status: 503, body: { error: "unavailable" } },
  { name: "unknown-table 404", status: 404, body: { error: "table_not_found" } },
  { name: "unsupported 501", status: 501, body: {} },
]) {
  test("MIG-0737 U01 export denial: " + result.name + " preserves a table-wide export", async () => {
    const observed = observeExports();
    const pending = deferred();
    let reads = 0;
    let signal;
    const fn = async (path, init) => {
      assert.equal(init.method, "GET");
      if (path.includes("/tables")) return json(200, catalog);
      if (path.includes("/data")) return ++reads === 1
        ? json(200, page("videos", 1)) : json(result.status, result.body);
      signal = init.signal;
      return pending.promise;
    };
    const ui = await mount(fn, "videos");
    try {
      await React.act(async () => exportButton(ui.host).click());
      await React.act(async () => exportButton(ui.host, "再読込").click());
      await flush();
      assert.equal(signal.aborted, false);
      assert.equal(exportButton(ui.host).disabled, true);
      await React.act(async () => pending.resolve(exportResponse()));
      await flush();
      assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
      assert.equal(observed.effects.revoked.length, 1);
      assert.equal(exportButton(ui.host).disabled, false);
      assert.equal(reads, 2);
    } finally {
      await ui.cleanup();
      observed.restore();
    }
  });
}

test("MIG-0737 U01 export denial: an obsolete reload denial cannot cancel a newer A-to-B-to-A export", async () => {
  const observed = observeExports();
  const oldRead = deferred();
  const currentExport = deferred();
  let videoReads = 0;
  let oldReadSignal;
  let exportSignal;
  const fn = async (path, init) => {
    assert.equal(init.method, "GET");
    if (path.includes("/tables")) return json(200, catalog);
    const name = new URL(path, "https://flamenode.test").searchParams.get("table");
    if (path.includes("/data")) {
      if (name === "videos" && ++videoReads === 2) {
        oldReadSignal = init.signal;
        return oldRead.promise;
      }
      return json(200, page(name, 1));
    }
    exportSignal = init.signal;
    return currentExport.promise;
  };
  const ui = await mount(fn, "videos");
  try {
    await React.act(async () => exportButton(ui.host, "再読込").click());
    await flush();
    const select = async (label) => {
      const button = [...ui.host.querySelectorAll("nav button")].find(b => b.textContent.includes(label));
      assert.ok(button);
      await React.act(async () => button.click());
      await flush();
    };
    await select("イベント");
    await select("動画");
    await React.act(async () => exportButton(ui.host).click());
    assert.equal(oldReadSignal.aborted, true);
    await React.act(async () => oldRead.resolve(json(403, { reason: "admin_required" })));
    await flush();
    assert.equal(exportSignal.aborted, false);
    assert.equal(exportButton(ui.host).disabled, true);
    assert.doesNotMatch(ui.host.textContent, /管理者権限が必要/);
    await React.act(async () => currentExport.resolve(exportResponse()));
    await flush();
    assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
  } finally {
    await ui.cleanup();
    observed.restore();
  }
});

test("MIG-0737 U01 export denial: a current denial clears an already completed export receipt", async () => {
  const observed = observeExports();
  let reads = 0;
  const fn = async (path, init) => {
    assert.equal(init.method, "GET");
    if (path.includes("/tables")) return json(200, catalog);
    if (path.includes("/data")) return ++reads === 1
      ? json(200, page("videos", 1)) : json(401, {});
    return exportResponse();
  };
  const ui = await mount(fn, "videos");
  try {
    await React.act(async () => exportButton(ui.host).click());
    await flush();
    assert.match(ui.host.textContent, /CSV をダウンロードしました/);
    await React.act(async () => exportButton(ui.host, "再読込").click());
    await flush();
    assert.match(ui.host.textContent, /ログインが必要/);
    assert.doesNotMatch(ui.host.textContent, /ダウンロードしました/);
    assert.deepEqual(observed.effects.downloaded, ["videos.csv"], "completed download cannot be recalled");
  } finally {
    await ui.cleanup();
    observed.restore();
  }
});


for (const [label, format] of [
  ["CSV ダウンロード", "csv"], ["TSV ダウンロード", "tsv"], ["コピー (CSV)", "csv"],
]) {
  test("MIG-0737 U01 export denial headers: current 403 fences " + label + " before optional metadata", async () => {
    const observed = observeExports();
    const pending = deferred();
    const metadata = deferred();
    let reads = 0;
    let exports = 0;
    let exportSignal;
    let abortedAtBodyStart;
    const fn = async (path, init) => {
      assert.equal(init.method, "GET");
      if (path.includes("/tables")) return json(200, catalog);
      if (path.includes("/data")) {
        if (++reads === 1) return json(200, page("videos", 1));
        const response = json(403, {});
        response.json = () => {
          abortedAtBodyStart = exportSignal.aborted;
          // The earlier export becomes deliverable while metadata is still pending.
          pending.resolve(exportResponse(format));
          return metadata.promise;
        };
        return response;
      }
      exports++;
      exportSignal = init.signal;
      return pending.promise;
    };
    const ui = await mount(fn, "videos");
    try {
      await React.act(async () => exportButton(ui.host, label).click());
      await React.act(async () => exportButton(ui.host, "再読込").click());
      await flush();
      assert.equal(abortedAtBodyStart, true, "403 must fence the export before response.json()");
      assert.equal(exportSignal.aborted, true);
      assert.equal(ui.host.querySelector("table"), null);
      assert.match(ui.host.textContent, /管理者権限が必要です/);
      assert.deepEqual(observed.effects, { created: [], downloaded: [], revoked: [], copied: [], fallback: [] });
      await React.act(async () => metadata.resolve({ reason: "admin_required" }));
      await flush();
      assert.deepEqual(observed.effects, { created: [], downloaded: [], revoked: [], copied: [], fallback: [] });
      assert.equal(reads, 2);
      assert.equal(exports, 1);
    } finally {
      metadata.resolve({});
      await ui.cleanup();
      observed.restore();
    }
  });
}

test("MIG-0737 U01 export denial headers: late metadata does not revoke a fresh explicit export request", async () => {
  const observed = observeExports();
  const oldExport = deferred();
  const replacement = deferred();
  const metadata = deferred();
  const signals = [];
  let reads = 0;
  let abortedAtBodyStart;
  const fn = async (path, init) => {
    assert.equal(init.method, "GET");
    if (path.includes("/tables")) return json(200, catalog);
    if (path.includes("/data")) {
      if (++reads === 1) return json(200, page("videos", 1));
      const response = json(403, {});
      response.json = () => { abortedAtBodyStart = signals[0].aborted; return metadata.promise; };
      return response;
    }
    signals.push(init.signal);
    return signals.length === 1 ? oldExport.promise : replacement.promise;
  };
  const ui = await mount(fn, "videos");
  try {
    await React.act(async () => exportButton(ui.host).click());
    await React.act(async () => exportButton(ui.host, "再読込").click());
    await flush();
    assert.equal(abortedAtBodyStart, true);
    assert.equal(exportButton(ui.host).disabled, false);
    // A fresh explicit attempt is still checked by the server; it is not the old export lease.
    await React.act(async () => exportButton(ui.host).click());
    assert.equal(signals.length, 2);
    await React.act(async () => metadata.resolve({ reason: "admin_required" }));
    await flush();
    assert.equal(signals[1].aborted, false, "late metadata must not commit the same denial twice");
    await React.act(async () => oldExport.resolve(exportResponse()));
    await flush();
    assert.deepEqual(observed.effects.downloaded, []);
    assert.equal(exportButton(ui.host).disabled, true);
    await React.act(async () => replacement.resolve(json(403, {})));
    await flush();
    assert.deepEqual(observed.effects.downloaded, []);
    assert.equal(exportButton(ui.host).disabled, false);
  } finally {
    metadata.resolve({});
    await ui.cleanup();
    observed.restore();
  }
});

test("MIG-0737 U01 export denial headers: obsolete raw 403 is not a current denial", async () => {
  const observed = observeExports();
  const oldRead = deferred();
  const pending = deferred();
  let videoReads = 0;
  let readSignal;
  let exportSignal;
  let bodyReads = 0;
  const fn = async (path, init) => {
    assert.equal(init.method, "GET");
    if (path.includes("/tables")) return json(200, catalog);
    if (path.includes("/data")) {
      const table = new URL(path, "https://flamenode.test").searchParams.get("table");
      if (table === "videos" && ++videoReads === 2) {
        readSignal = init.signal;
        return oldRead.promise;
      }
      return json(200, page(table, 1));
    }
    exportSignal = init.signal;
    return pending.promise;
  };
  const ui = await mount(fn, "videos");
  try {
    await React.act(async () => exportButton(ui.host, "再読込").click());
    const select = async (label) => {
      const button = [...ui.host.querySelectorAll("nav button")].find(b => b.textContent.includes(label));
      assert.ok(button);
      await React.act(async () => button.click());
      await flush();
    };
    await select("イベント");
    await select("動画");
    await React.act(async () => exportButton(ui.host).click());
    assert.equal(readSignal.aborted, true);
    const response = json(403, {});
    response.json = () => { bodyReads++; return new Promise(() => {}); };
    await React.act(async () => oldRead.resolve(response));
    await flush();
    assert.equal(bodyReads, 0);
    assert.equal(exportSignal.aborted, false);
    assert.doesNotMatch(ui.host.textContent, /管理者権限が必要/);
    await React.act(async () => pending.resolve(exportResponse()));
    await flush();
    assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
  } finally { await ui.cleanup(); observed.restore(); }
});

// Hold only the shared optional-403-body deadline; React and other UI timers keep their normal behavior.
function holdForbiddenBodyDeadline() {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const pending = new Map();
  const held = new Set();
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 250) return originalSet(callback, delay, ...args);
    const handle = {};
    held.add(handle);
    pending.set(handle, () => callback(...args));
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    if (held.has(handle)) pending.delete(handle);
    else originalClear(handle);
  };
  return {
    get pending() { return pending.size; },
    restore() {
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
      pending.clear();
      held.clear();
    },
  };
}

for (const prior of ["pending export", "no export", "completed receipt"]) {
  // Keep the full response/body/export ordering in one scenario: the same page read must revoke only once.
  test("MIG-0737 U01 raw403: pending metadata after " + prior + " cannot retire a replacement export or its receipt twice", async () => {
    const deadline = holdForbiddenBodyDeadline();
    const observed = observeExports();
    const metadata = deferred();
    const oldExport = deferred();
    const replacement = deferred();
    const signals = [];
    let reads = 0;
    let bodyStarted = false;
    const fn = async (path, init) => {
      assert.equal(init.method, "GET");
      if (path.includes("/tables")) return json(200, catalog);
      if (path.includes("/data")) {
        if (++reads === 1) return json(200, page("videos", 1));
        const response = json(403, { reason: "admin_required" });
        response.json = () => { bodyStarted = true; return metadata.promise; };
        return response;
      }
      signals.push(init.signal);
      if (signals.length === 1 && prior === "pending export") return oldExport.promise;
      if (signals.length === 1 && prior === "completed receipt") return exportResponse();
      return replacement.promise;
    };
    const ui = await mount(fn, "videos");
    try {
      if (prior !== "no export") {
        await React.act(async () => exportButton(ui.host).click());
        await flush();
      }
      if (prior === "completed receipt") assert.match(ui.host.textContent, /CSV をダウンロードしました/);
      await React.act(async () => exportButton(ui.host, "再読込").click());
      await flush();
      assert.equal(bodyStarted, true);
      assert.equal(deadline.pending, 1, "metadata and its deadline are both still pending");
      assert.match(ui.host.textContent, /管理者権限が必要/);
      assert.equal(ui.host.querySelector("table"), null, "the current header denial retires rows before metadata");
      assert.doesNotMatch(ui.host.textContent, /読み込み中|ダウンロードしました/);
      assert.equal(exportButton(ui.host).disabled, false, "raw status retires delivery before metadata settles");
      if (prior === "pending export") assert.equal(signals[0].aborted, true);
      await React.act(async () => exportButton(ui.host).click());
      const replacementSignal = signals.at(-1);
      assert.equal(signals.length, prior === "no export" ? 1 : 2);
      assert.equal(replacementSignal.aborted, false);
      assert.equal(exportButton(ui.host).disabled, true);
      if (prior === "pending export") {
        await React.act(async () => oldExport.resolve(exportResponse("csv", "old export")));
        await flush();
        assert.deepEqual(observed.effects.downloaded, []);
        assert.equal(exportButton(ui.host).disabled, true, "old export cleanup cannot unlock the replacement");
      }
      if (prior === "completed receipt") {
        await React.act(async () => replacement.resolve(exportResponse("csv", "replacement export")));
        await flush();
        assert.match(ui.host.textContent, /CSV をダウンロードしました/);
        assert.equal(observed.effects.downloaded.length, 2, "the completed old download cannot be recalled");
      }
      assert.equal(deadline.pending, 1, "replacement delivery is observed before the metadata deadline");
      await React.act(async () => metadata.resolve({ reason: "admin_required", redirect: "/dashboard" }));
      await flush();
      assert.equal(deadline.pending, 0);
      assert.match(ui.host.textContent, /管理者権限が必要/);
      assert.equal(replacementSignal.aborted, false, "parsed metadata must not revoke a later export");
      if (prior === "completed receipt") {
        assert.match(ui.host.textContent, /CSV をダウンロードしました/, "the later receipt belongs to the replacement");
        assert.equal(exportButton(ui.host).disabled, false);
      } else {
        assert.equal(exportButton(ui.host).disabled, true);
        assert.deepEqual(observed.effects.downloaded, []);
        await React.act(async () => replacement.resolve(exportResponse("csv", "replacement export")));
        await flush();
        assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
        assert.match(ui.host.textContent, /CSV をダウンロードしました/);
      }
      assert.equal(await observed.effects.created.at(-1).text(), "replacement export");
      assert.equal(reads, 2);
    } finally {
      await ui.cleanup();
      metadata.resolve({ reason: "admin_required" });
      oldExport.resolve(exportResponse());
      replacement.resolve(exportResponse());
      observed.restore();
      deadline.restore();
    }
  });
}

for (const phase of ["blob", "text"]) {
  test("MIG-0737 U01 raw403: header denial fences a pending " + (phase === "blob" ? "TSV blob" : "CSV text") + " conversion before metadata or its deadline", async () => {
    const deadline = holdForbiddenBodyDeadline();
    const observed = observeExports();
    const metadata = deferred();
    const pending = deferred();
    let reads = 0;
    let started = false;
    let metadataStarted = false;
    let signal;
    const fn = async (path, init) => {
      assert.equal(init.method, "GET");
      if (path.includes("/tables")) return json(200, catalog);
      if (path.includes("/data")) {
        if (++reads === 1) return json(200, page("videos", 1));
        const response = json(403, { reason: "admin_required" });
        response.json = () => { metadataStarted = true; return metadata.promise; };
        return response;
      }
      signal = init.signal;
      const response = exportResponse(phase === "blob" ? "tsv" : "csv");
      if (phase === "blob") response.blob = () => { started = true; return pending.promise; };
      else {
        const blob = new Blob(["old export"], { type: "text/csv" });
        blob.text = () => { started = true; return pending.promise; };
        response.blob = async () => blob;
      }
      return response;
    };
    const ui = await mount(fn, "videos");
    try {
      await React.act(async () => exportButton(ui.host, phase === "blob" ? "TSV ダウンロード" : "コピー (CSV)").click());
      await flush();
      assert.equal(started, true);
      await React.act(async () => exportButton(ui.host, "再読込").click());
      await flush();
      assert.equal(metadataStarted, true);
      assert.equal(deadline.pending, 1);
      assert.match(ui.host.textContent, /管理者権限が必要/);
      assert.equal(ui.host.querySelector("table"), null);
      assert.equal(signal.aborted, true);
      await React.act(async () => pending.resolve(phase === "blob"
        ? new Blob(["old export"], { type: "text/tab-separated-values" }) : "old export"));
      await flush();
      assert.deepEqual(observed.effects, { created: [], downloaded: [], revoked: [], copied: [], fallback: [] });
      assert.equal(exportButton(ui.host).disabled, false);
      assert.equal(deadline.pending, 1, "old conversion settles before the optional body or deadline");
      await React.act(async () => metadata.resolve({ reason: "admin_required" }));
      await flush();
      assert.match(ui.host.textContent, /管理者権限が必要/);
      assert.equal(deadline.pending, 0);
    } finally {
      await ui.cleanup();
      metadata.resolve({ reason: "admin_required" });
      pending.resolve(phase === "blob" ? new Blob(["old export"], { type: "text/tab-separated-values" }) : "old export");
      observed.restore();
      deadline.restore();
    }
  });
}

for (const outcome of ["resolve", "reject"]) {
  test("MIG-0737 U01 raw403: delayed Clipboard " + outcome + " cannot publish a receipt or fallback before metadata settles", async () => {
    const deadline = holdForbiddenBodyDeadline();
    const observed = observeExports();
    const metadata = deferred();
    const oldClipboard = deferred();
    const replacement = deferred();
    const signals = [];
    let reads = 0;
    observed.clipboard.writeText = (body) => {
      observed.effects.copied.push(body);
      return oldClipboard.promise;
    };
    const fn = async (path, init) => {
      assert.equal(init.method, "GET");
      if (path.includes("/tables")) return json(200, catalog);
      if (path.includes("/data")) {
        if (++reads === 1) return json(200, page("videos", 1));
        const response = json(403, { reason: "admin_required" });
        response.json = () => metadata.promise;
        return response;
      }
      signals.push(init.signal);
      return signals.length === 1 ? exportResponse("csv", "already dispatched") : replacement.promise;
    };
    const ui = await mount(fn, "videos");
    try {
      await React.act(async () => exportButton(ui.host, "コピー (CSV)").click());
      await flush();
      assert.deepEqual(observed.effects.copied, ["already dispatched"], "an OS request already issued cannot be recalled");
      await React.act(async () => exportButton(ui.host, "再読込").click());
      await flush();
      assert.equal(deadline.pending, 1);
      assert.match(ui.host.textContent, /管理者権限が必要/);
      assert.equal(ui.host.querySelector("table"), null);
      assert.equal(signals[0].aborted, true);
      await React.act(async () => exportButton(ui.host).click());
      assert.equal(signals.length, 2);
      await React.act(async () => oldClipboard[outcome](outcome === "reject" ? new Error("clipboard denied") : undefined));
      await flush();
      assert.deepEqual(observed.effects.fallback, []);
      assert.equal(document.querySelectorAll("textarea").length, 0);
      assert.doesNotMatch(ui.host.textContent, /コピーしました|コピーに失敗|エクスポートに失敗/);
      assert.equal(signals[1].aborted, false);
      assert.equal(exportButton(ui.host).disabled, true);
      assert.equal(deadline.pending, 1, "the old Clipboard completion is fenced before the metadata deadline");
      await React.act(async () => metadata.resolve({ reason: "admin_required" }));
      await flush();
      assert.match(ui.host.textContent, /管理者権限が必要/);
      assert.equal(signals[1].aborted, false);
      assert.equal(exportButton(ui.host).disabled, true);
      assert.equal(deadline.pending, 0);
      await React.act(async () => replacement.resolve(exportResponse("csv", "replacement export")));
      await flush();
      assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
      assert.equal(await observed.effects.created[0].text(), "replacement export");
      assert.deepEqual(observed.effects.copied, ["already dispatched"]);
    } finally {
      await ui.cleanup();
      metadata.resolve({ reason: "admin_required" });
      oldClipboard.resolve();
      replacement.resolve(exportResponse());
      observed.restore();
      deadline.restore();
    }
  });
}

for (const replacement of ["A-to-B-to-A", "transport", "page"]) {
  test("MIG-0737 U01 raw403: an aborted " + replacement + " read cannot retire the current export", async () => {
    const observed = observeExports();
    const oldRead = deferred();
    const currentExport = deferred();
    let videoReads = 0;
    let metadataReads = 0;
    let oldReadSignal;
    let exportSignal;
    const exportFn = (_path, init) => { exportSignal = init.signal; return currentExport.promise; };
    const fn = async (path, init) => {
      assert.equal(init.method, "GET");
      if (path.includes("/tables")) return json(200, catalog);
      if (path.includes("/export")) return exportFn(path, init);
      const params = new URL(path, "https://flamenode.test").searchParams;
      if (params.get("table") === "videos" && ++videoReads === 2) {
        oldReadSignal = init.signal;
        return oldRead.promise;
      }
      return json(200, page(params.get("table"), Number(params.get("page")), true));
    };
    const ui = await mount(fn, "videos");
    try {
      await React.act(async () => exportButton(ui.host, replacement === "page" ? "次へ" : "再読込").click());
      await flush();
      if (replacement === "transport") await ui.rerender(fetchWithExport(exportFn), "videos");
      else {
        for (const label of replacement === "page" ? ["動画"] : ["イベント", "動画"]) {
          const button = [...ui.host.querySelectorAll("nav button")].find(item => item.textContent.includes(label));
          assert.ok(button);
          await React.act(async () => button.click());
          await flush();
        }
      }
      assert.equal(oldReadSignal.aborted, true);
      assert.match(ui.host.textContent, /<unsafe>/);
      await React.act(async () => exportButton(ui.host).click());
      const response = new Response("<p>obsolete denial</p>", { status: 403 });
      response.json = async () => { metadataReads++; return { reason: "obsolete" }; };
      await React.act(async () => oldRead.resolve(response));
      await flush();
      assert.equal(metadataReads, 0, "aborted raw responses are discarded before metadata parsing");
      assert.equal(exportSignal.aborted, false);
      assert.equal(exportButton(ui.host).disabled, true);
      assert.match(ui.host.textContent, /<unsafe>/);
      assert.doesNotMatch(ui.host.textContent, /管理者権限が必要|データを取得できませんでした/);
      await React.act(async () => currentExport.resolve(exportResponse()));
      await flush();
      assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
    } finally {
      await ui.cleanup();
      oldRead.resolve(new Response("", { status: 403 }));
      currentExport.resolve(exportResponse());
      observed.restore();
    }
  });
}

test("MIG-0737 U01 raw403: obsolete metadata completion cannot reset a newer read's one-denial fence", async () => {
  const deadline = holdForbiddenBodyDeadline();
  const observed = observeExports();
  const oldMetadata = deferred();
  const currentMetadata = deferred();
  const oldExport = deferred();
  const replacement = deferred();
  const signals = [];
  let videoReads = 0;
  let metadataReads = 0;
  const fn = async (path, init) => {
    assert.equal(init.method, "GET");
    if (path.includes("/tables")) return json(200, catalog);
    if (path.includes("/export")) {
      signals.push(init.signal);
      return signals.length === 1 ? oldExport.promise : replacement.promise;
    }
    const name = new URL(path, "https://flamenode.test").searchParams.get("table");
    if (name === "videos" && [2, 4].includes(++videoReads)) {
      const pending = videoReads === 2 ? oldMetadata : currentMetadata;
      const response = json(403, { reason: "admin_required" });
      response.json = () => { metadataReads++; return pending.promise; };
      return response;
    }
    return json(200, page(name, 1));
  };
  const ui = await mount(fn, "videos");
  try {
    await React.act(async () => exportButton(ui.host, "再読込").click());
    await flush();
    assert.equal(metadataReads, 1);
    assert.equal(deadline.pending, 1);
    for (const label of ["イベント", "動画"]) {
      const button = [...ui.host.querySelectorAll("nav button")].find(item => item.textContent.includes(label));
      assert.ok(button);
      await React.act(async () => button.click());
      await flush();
    }
    await React.act(async () => exportButton(ui.host).click());
    await React.act(async () => exportButton(ui.host, "再読込").click());
    await flush();
    assert.equal(metadataReads, 2);
    assert.equal(deadline.pending, 1, "the obsolete read's abort cleared only its own deadline");
    assert.equal(signals[0].aborted, true);
    await React.act(async () => oldMetadata.resolve({ reason: "obsolete" }));
    await flush();
    assert.equal(deadline.pending, 1);
    assert.match(ui.host.textContent, /管理者権限が必要/);
    assert.equal(ui.host.querySelector("table"), null);
    assert.doesNotMatch(ui.host.textContent, /読み込み中/);
    await React.act(async () => exportButton(ui.host).click());
    assert.equal(signals.length, 2);
    await React.act(async () => currentMetadata.resolve({ reason: "current" }));
    await flush();
    assert.equal(deadline.pending, 0);
    assert.match(ui.host.textContent, /管理者権限が必要/);
    assert.equal(signals[1].aborted, false);
    assert.equal(exportButton(ui.host).disabled, true);
    await React.act(async () => oldExport.resolve(exportResponse("csv", "obsolete export")));
    await flush();
    assert.equal(exportButton(ui.host).disabled, true);
    assert.deepEqual(observed.effects.downloaded, []);
    await React.act(async () => replacement.resolve(exportResponse("csv", "current export")));
    await flush();
    assert.deepEqual(observed.effects.downloaded, ["videos.csv"]);
    assert.equal(await observed.effects.created[0].text(), "current export");
  } finally {
    await ui.cleanup();
    oldMetadata.resolve({});
    currentMetadata.resolve({});
    oldExport.resolve(exportResponse());
    replacement.resolve(exportResponse());
    observed.restore();
    deadline.restore();
  }
});


test("MIG-0737 RH-003: byte-truncated empty page is not an empty table; next page is explicitly a different window",async()=>{
  const calls=[];
  const fetchFn=async(path,init)=>{
    calls.push({path,method:init.method});
    if(path.includes("/tables"))return json(200,catalog);
    const current=Number(new URL("https://flamenode.test"+path).searchParams.get("page"));
    return json(200,current===1?{...page("videos",1,true),rows:[],truncated:true}:
      current===2?page("videos",2,true):{...page("videos",3),rows:[]});
  };
  const ui=await mount(fetchFn,"videos");
  try{
    assert.match(ui.host.textContent,/表示上限により、このページの行を表示できません/);
    assert.match(ui.host.textContent,/次のページに進んでも、このページで省略された行は取得できません/);
    assert.doesNotMatch(ui.host.textContent,/データがありません/);
    assert.equal(ui.host.querySelectorAll("tbody tr").length,0);
    const next=()=>exportButton(ui.host,"次へ");
    assert.equal(next().disabled,false);
    await React.act(async()=>next().click());await flush();
    assert.match(ui.host.textContent,/page two/);
    assert.doesNotMatch(ui.host.textContent,/表示上限|データがありません/);
    await React.act(async()=>next().click());await flush();
    assert.match(ui.host.textContent,/データがありません/);
    assert.doesNotMatch(ui.host.textContent,/表示上限/);
    assert.equal(next().disabled,true);
    assert.deepEqual(calls,[
      {path:"/api/admin/spreadsheet/tables",method:"GET"},
      ...[1,2,3].map(page=>({path:"/api/admin/spreadsheet/data?table=videos&page="+page,method:"GET"})),
    ]);
  }finally{await ui.cleanup()}
});

test("MIG-0737 RH-003: contradictory byte window cannot show grid until explicit read retry",async()=>{
  const calls=[];
  let reads=0;
  const ui=await mount(async(path,init)=>{
    calls.push({path,method:init.method});
    if(path.includes("/tables"))return json(200,catalog);
    reads++;
    return json(200,reads===1?{...page("videos",1,false),rows:[],truncated:true}:page("videos",1,false));
  },"videos");
  try{
    assert.match(ui.host.textContent,/データを取得できませんでした/);
    assert.equal(ui.host.querySelector("table"),null);
    assert.doesNotMatch(ui.host.textContent,/データがありません/);
    assert.equal(reads,1);
    await React.act(async()=>exportButton(ui.host,"再読込").click());await flush();
    assert.match(ui.host.textContent,/<unsafe>/);
    assert.equal(reads,2);
    assert.ok(calls.every(call=>call.method==="GET"));
  }finally{await ui.cleanup()}
});


test("MIG-0737 U01 RH-007: incomplete export receipts cannot download or copy and explicit retry recovers", async () => {
  for (const [label,format] of [["CSV ダウンロード","csv"],["TSV ダウンロード","tsv"],["コピー (CSV)","csv"]]) {
    const observed=observeExports();
    let exports=0,reads=0;
    const mime=format==="tsv"?"text/tab-separated-values":"text/csv";
    const ui=await mount(fetchWithExport(()=>{
      exports++;
      const headers=new Headers({"content-type":mime});
      if(exports===2)headers.set("x-spreadsheet-truncated","0, 1");
      if(exports===3){headers.set("x-spreadsheet-truncated","0");headers.set("content-range","bytes 0-9/100");}
      if(exports===4){headers.set("x-spreadsheet-truncated","0");headers.set("content-type",mime+"; charset=iso-8859-1");}
      if(exports===5)headers.set("x-spreadsheet-truncated","1");
      const response=new Response("id\nPRIVATE_EXPORT",{status:200,headers});
      const read=response.blob.bind(response);
      response.blob=()=>{reads++;return read();};
      return response;
    }),"videos");
    try {
      for(let i=0;i<4;i++){
        await React.act(async()=>exportButton(ui.host,label).click());await flush();
        assert.deepEqual(observed.effects,{created:[],downloaded:[],revoked:[],copied:[],fallback:[]});
        assert.equal(reads,0);
        assert.match(ui.host.textContent,/データを取得できませんでした/);
        assert.equal(exportButton(ui.host,label).disabled,false);
      }
      await React.act(async()=>exportButton(ui.host,label).click());await flush();
      assert.equal(exports,5);assert.equal(reads,1);
      if(label==="コピー (CSV)"){
        assert.deepEqual(observed.effects.copied,["id\nPRIVATE_EXPORT"]);
        assert.match(ui.host.textContent,/一部のみ/);
      } else {
        assert.deepEqual(observed.effects.downloaded,["videos-partial."+format]);
        assert.equal(observed.effects.revoked.length,1);
        assert.match(ui.host.textContent,/一部のデータのみ保存しました/);
      }
    } finally { await ui.cleanup(); observed.restore(); }
  }
});
