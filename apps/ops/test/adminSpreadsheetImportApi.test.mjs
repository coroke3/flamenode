import assert from "node:assert/strict";
import { test } from "node:test";
import { getEventListeners } from "node:events";
import {
  MAX_IMPORT_TEXT_CHARS,
  MAX_IMPORT_APPLY_ROWS,
  previewSpreadsheetImport,
  applySpreadsheetImport,
  spreadsheetImportFingerprint,
  validSpreadsheetImportSettlement,
} from "../.test-dist/apps/ops/src/api/adminSpreadsheetImport.js";

const draft = { table: "videos", text: "id,title\n1,alpha", hasHeader: true, delimiter: "csv", mode: "upsert" };
const preview = {
  ok: true, dryRun: true, rowCount: 1, mappedColumns: ["id", "title"], warnings: [], preview: [{ id: "1", title: "alpha" }],
  previewToken: "opaque-server-preview-token", applyMaxRows: 7,
};
const applied = { ok: true, inserted: 0, updated: 1, skipped: 0, errors: [], mappedColumns: ["id", "title"], warnings: [], pendingPublicReflection: true };
const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("MIG-0737 RH-008 dryRun true posts CURRENT JSON with no previewToken", async () => {
  const calls = [];
  const fn = async (path, init) => {
    calls.push([path, init]);
    return json(200, preview);
  };
  assert.deepEqual(await previewSpreadsheetImport(fn, draft), { status: "ok", data: preview });
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  assert.equal(url, "/api/admin/spreadsheet/import");
  assert.equal(init.method, "POST");
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), { ...draft, dryRun: true });
  assert.equal("previewToken" in JSON.parse(init.body), false);
});

test("MIG-0737 RH-008 apply requires identical snapshot plus preview token, never dryRun", async () => {
  let sent;
  const fn = async (path, init) => {
    sent = { path, init };
    return json(200, applied);
  };
  assert.deepEqual(await applySpreadsheetImport(fn, draft, preview, spreadsheetImportFingerprint(draft)), {
    status: "ok", data: applied,
  });
  assert.equal(sent.path, "/api/admin/spreadsheet/import");
  assert.equal(sent.init.method, "POST");
  const posted = JSON.parse(sent.init.body);
  assert.deepEqual(posted, { ...draft, previewToken: preview.previewToken });
  assert.equal("dryRun" in posted, false);
});

test("MIG-0737 RH-008 changes to text/mode/header/delimiter/table invalidate preview without POST", async () => {
  let calls = 0;
  const fn = async () => { calls++; return json(200, applied); };
  const fingerprint = spreadsheetImportFingerprint(draft);
  const modifications = [
    { ...draft, text: "id,title\n2,bravo" },
    { ...draft, mode: "insert" },
    { ...draft, hasHeader: false },
    { ...draft, delimiter: "tsv" },
    { ...draft, table: "events" },
  ];
  for (const changed of modifications) {
    assert.deepEqual(await applySpreadsheetImport(fn, changed, preview, fingerprint),
      { status: "unavailable" });
  }
  assert.equal(calls, 0);
});

test("MIG-0737 RH-008 missing preview token, too many rows and oversized text never apply", async () => {
  let calls = 0;
  const fn = async () => { calls++; return json(200, applied); };
  for (const invalidPreview of [
    { ...preview, previewToken: "" },
    { ...preview, rowCount: MAX_IMPORT_APPLY_ROWS + 1 },
    { ...preview, rowCount: 0 },
    { ...preview, rowCount: 3, applyMaxRows: 2 },
  ]) {
    assert.deepEqual(await applySpreadsheetImport(fn, draft, invalidPreview, spreadsheetImportFingerprint(draft)),
      { status: "unavailable" });
  }
  const oversized = { ...draft, text: "x".repeat(MAX_IMPORT_TEXT_CHARS + 1) };
  assert.deepEqual(await previewSpreadsheetImport(fn, oversized), { status: "unavailable" });
  assert.deepEqual(await applySpreadsheetImport(fn, oversized, preview, spreadsheetImportFingerprint(oversized)),
    { status: "unavailable" });
  assert.equal(calls, 0);
});

test("MIG-0737 RH-008 malformed preview/token and bad apply counters fail closed", async () => {
  for (const invalid of [
    { rowCount: 1, preview: [], mappedColumns: [], warnings: [] },
    { ...preview, previewToken: "" },
    { ...preview, rowCount: "one" },
    { ...preview, preview: [{ id: 5 }] },
    { ...preview, rowCount: 501 },
    { ...preview, rowCount: 1, preview: [{ id: "1" }, { id: "2" }] },
  ]) {
    assert.deepEqual(await previewSpreadsheetImport(async () => json(200, invalid), draft),
      { status: "unavailable" });
  }
  for (const invalid of [
    { inserted: -1, updated: 1, skipped: 0 },
    { inserted: "one", updated: 1, skipped: 0 },
    { inserted: 0, updated: 1 },
  ]) {
    assert.deepEqual(await applySpreadsheetImport(async () => json(200, invalid), draft, preview,
      spreadsheetImportFingerprint(draft)), { status: "unavailable" });
  }
});


test("MIG-0737 RH-008: complete bounded sample is required at preview admission and direct apply boundary", async () => {
  const fingerprint=spreadsheetImportFingerprint(draft);
  for (const count of [0,1,2,7,8,19,20,21,500,501]) {
    for (const length of [0,1,2,7,8,19,20,21]) {
      for (const cap of [1,7,8]) {
        const receipt={...preview,rowCount:count,applyMaxRows:cap,
          preview:Array.from({length},(_,i)=>({id:String(i),title:"fixture"}))};
        const admitted=count>=1&&count<=500&&length===Math.min(count,20);
        const applicable=admitted&&count<=Math.min(cap,MAX_IMPORT_APPLY_ROWS);
        let read=0,write=0;
        const got=await previewSpreadsheetImport(async(_,init)=>{
          read++;
          assert.equal(JSON.parse(init.body).dryRun,true);
          return json(200,receipt);
        },draft);
        assert.equal(got.status,admitted?"ok":"unavailable",JSON.stringify([count,length,cap]));
        assert.equal(read,1);
        const settlement=await applySpreadsheetImport(async(_,init)=>{
          write++;
          const body=JSON.parse(init.body);
          assert.equal(body.previewToken,preview.previewToken);
          assert.equal("dryRun" in body,false);
          return json(200,{...applied,updated:count});
        },draft,receipt,fingerprint);
        assert.equal(settlement.status,applicable?"ok":"unavailable");
        assert.equal(write,applicable?1:0);
      }
    }
  }
  let writes=0;
  for (const cap of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1,null,undefined]) {
    const invalid={...preview,applyMaxRows:cap};
    assert.equal((await previewSpreadsheetImport(async()=>json(200,invalid),draft)).status,"unavailable");
    assert.equal((await applySpreadsheetImport(async()=>{writes++;return json(200,applied);},draft,invalid,fingerprint)).status,"unavailable");
  }
  assert.equal(writes,0);
});

test("MIG-0737 RH-008 distinguish feature-disabled 404 from unknown-table, auth, unsupported, and 409", async () => {
  const cases = [
    [404, { error: "spreadsheet_disabled" }, "disabled"],
    [404, { error: "unknown_table" }, "notFound"],
    [401, { error: "unauthorized" }, "anonymous"],
    [403, { error: "admin_required" }, "forbidden"],
    [501, { error: "unsupported" }, "unsupported"],
    [409, { error: "preview_required" }, "previewRequired"],
    [409, { error: "other_conflict" }, "unavailable"],
    [423, { error: "cost_guard" }, "unavailable"],
    [500, { error: "internal_error" }, "unavailable"],
  ];
  for (const [status, body, expected] of cases) {
    const fn = async () => json(status, body);
    assert.equal((await previewSpreadsheetImport(fn, draft)).status, expected);
    assert.equal((await applySpreadsheetImport(fn, draft, preview,
      spreadsheetImportFingerprint(draft))).status, expected);
  }
});

test("MIG-0737 RH-008 does not infer feature-disabled from a non-JSON 404 body", async () => {
  const fingerprint = spreadsheetImportFingerprint(draft);
  for (const invoke of [
    fn => previewSpreadsheetImport(fn, draft),
    fn => applySpreadsheetImport(fn, draft, preview, fingerprint),
  ]) {
    let reads = 0, requests = 0;
    const result = await invoke(async () => {
      requests++;
      return {
        status: 404,
        headers: { get: name => name.toLowerCase() === "content-type" ? "text/plain; charset=utf-8" : null },
        json() { reads++; return Promise.resolve({ error: "spreadsheet_disabled" }); },
      };
    });
    assert.deepEqual(result, { status: "notFound" });
    assert.equal(requests, 1);
    assert.equal(reads, 0, "non-JSON error receipt is not parsed");
  }
});

test("MIG-0737 RH-008 aborted and offline requests return unavailable", async () => {
  let calls = 0;
  const ac = new AbortController();
  ac.abort();
  const fn = async () => { calls++; return json(200, preview); };
  assert.deepEqual(await previewSpreadsheetImport(fn, draft, ac.signal), { status: "unavailable" });
  assert.deepEqual(await applySpreadsheetImport(fn, draft, preview, spreadsheetImportFingerprint(draft),
    ac.signal), { status: "unavailable" });
  assert.equal(calls, 0);
  assert.deepEqual(await previewSpreadsheetImport(async () => { throw Error("offline"); }, draft),
    { status: "unavailable" });
  assert.deepEqual(await applySpreadsheetImport(async () => { throw Error("offline"); }, draft,
    preview, spreadsheetImportFingerprint(draft)), { status: "unavailable" });
});

test("MIG-0737 RH-008 direct receipt and stage are required before issuing a preview or settling apply", async () => {
  const fingerprint = spreadsheetImportFingerprint(draft);
  for (const [phase, invoke, valid] of [
    ["preview", fn => previewSpreadsheetImport(fn, draft), preview],
    ["apply", fn => applySpreadsheetImport(fn, draft, preview, fingerprint), applied],
  ]) {
    for (const metadata of [
      {status:200,redirected:true}, {status:401,redirected:true}, {status:404,redirected:true},
      {status:200,type:"opaque"}, {status:200,type:"opaqueredirect"}, {status:200,type:"error"},
      {status:0,type:"basic"}, {status:302,type:"basic"}, {status:307,type:"basic"},
    ]) {
      let calls = 0, reads = 0;
      assert.deepEqual(await invoke(async (_,init) => {
        calls++;
        assert.equal(init.redirect,"error");
        return {...metadata,json:async()=>{reads++;return valid;}};
      }), {status:"unavailable"}, phase);
      assert.equal(calls,1);
      assert.equal(reads,0,"untrusted metadata must not be parsed");
    }
    for (const invalid of [
      {...valid,ok:false}, {...valid,ok:undefined},
      {...valid,dryRun:phase==="preview"?false:true},
      ...(phase==="preview"?[{...valid,dryRun:undefined}]:[{...valid,dryRun:false}]),
    ]) {
      assert.deepEqual(await invoke(async()=>json(200,invalid)), {status:"unavailable"});
    }
  }
});

test("MIG-0737 RH-008 apply receipt accounts for the exact submitted preview or an atomic validation denial", async () => {
  const fingerprint = spreadsheetImportFingerprint(draft);
  const rejected = {...applied,inserted:0,updated:0,skipped:0,errors:[{index:0,message:"invalid_row"}],pendingPublicReflection:undefined};
  const cases = [
    [applied,true], [{...applied,updated:0,skipped:1},true], [rejected,true],
    [{...applied,updated:0},false], [{...applied,updated:2},false],
    [{...applied,errors:undefined},false],
    [{...rejected,updated:1},false], [{...rejected,pendingPublicReflection:true},false],
    [{...rejected,errors:[{index:1,message:"invalid_row"}]},false],
    [{...rejected,errors:[...rejected.errors,...rejected.errors]},false],
  ];
  for (const [receipt,accepted] of cases) {
    let calls = 0;
    const result = await applySpreadsheetImport(async()=>{calls++;return json(200,receipt);},draft,preview,fingerprint);
    assert.equal(calls,1);
    assert.equal(result.status,accepted?"ok":"unavailable");
  }
  const insertion = {...draft,mode:"insert"};
  assert.equal((await applySpreadsheetImport(async()=>json(200,applied),insertion,preview,spreadsheetImportFingerprint(insertion))).status,"unavailable");
  assert.equal((await applySpreadsheetImport(async()=>json(200,{...applied,inserted:1,updated:0}),insertion,preview,spreadsheetImportFingerprint(insertion))).status,"ok");
});

test("MIG-0737 RH-008 rejects noncanonical table selections and malformed draft strings before any POST", async () => {
  let calls = 0;
  const fn = async () => { calls++; return json(200, preview); };
  const invalidDrafts = [
    ...[" videos", "videos ", "\tvideos", "videos\n", "videos\u00a0", "\ufeffvideos", "", " ", null, undefined, 1, {}, []].map(table => ({ ...draft, table })),
    ...[null, undefined, 1, {}, [], "", " \t"].map(text => ({ ...draft, text })),
  ];
  for (const invalid of invalidDrafts) {
    assert.deepEqual(await previewSpreadsheetImport(fn, invalid), { status: "unavailable" });
    assert.deepEqual(await applySpreadsheetImport(fn, invalid, preview, spreadsheetImportFingerprint(invalid)), { status: "unavailable" });
  }
  assert.equal(calls, 0);
  for (const table of ["videos", "events", "動画"]) {
    const valid = { ...draft, table, text: "  id,title\n1,alpha  " };
    let sent = [];
    const transport = async (_, init) => {
      const body = JSON.parse(init.body);
      sent.push(body);
      return json(200, body.dryRun ? preview : applied);
    };
    assert.equal((await previewSpreadsheetImport(transport, valid)).status, "ok");
    assert.equal((await applySpreadsheetImport(transport, valid, preview, spreadsheetImportFingerprint(valid))).status, "ok");
    assert.deepEqual(sent.map(body => body.table), [table, table]);
    assert.deepEqual(sent.map(body => body.text), [valid.text, valid.text]);
  }
});

test("MIG-0737 RH-008: feature-disabled 404 body read settles on abort for preview and apply", async () => {
  const fingerprint = spreadsheetImportFingerprint(draft);
  for (const [label, invoke] of [
    ["preview", (fn, signal) => previewSpreadsheetImport(fn, draft, signal)],
    ["apply", (fn, signal) => applySpreadsheetImport(fn, draft, preview, fingerprint, signal)],
  ]) {
    const controller = new AbortController();
    let reads = 0, requests = 0, release;
    const body = new Promise(resolve => { release = resolve; });
    const pending = invoke(async (path, init) => {
      requests++;
      assert.equal(path, "/api/admin/spreadsheet/import", label);
      assert.equal(init.method, "POST", label);
      assert.equal(init.signal, controller.signal, label);
      return { status: 404, headers: { get: name => name.toLowerCase() === "content-type" ? "application/json; charset=utf-8" : null }, json() { reads++; return body; } };
    }, controller.signal);
    await Promise.resolve();
    assert.equal(reads, 1, label);
    controller.abort();
    assert.deepEqual(await pending, { status: "unavailable" }, label);
    assert.equal(requests, 1, label);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0, label);
    release({ error: "spreadsheet_disabled" });
    await Promise.resolve();
  }
});

test("MIG-0737 RH-008 exact mapped sample keys and ordered apply mapping", async () => {
  const fingerprint = spreadsheetImportFingerprint(draft);
  const receipts = [
    { ...preview, rowCount: 2, preview: [{ id: "1", title: "a" }, { id: "2" }] },
    { ...preview, preview: [{ id: "1", title: "a", hidden: "not mapped" }] },
    { ...preview, mappedColumns: ["id"], preview: [{ id: "1", title: "a" }] },
    { ...preview, mappedColumns: ["id", "title", "description"] },
    { ...preview, mappedColumns: ["id", ""], preview: [{ id: "1", "": "a" }] },
  ];
  let calls = 0;
  for (const invalid of receipts) {
    assert.equal((await previewSpreadsheetImport(async () => json(200, invalid), draft)).status, "unavailable");
    assert.equal((await applySpreadsheetImport(async () => {
      calls++; return json(200, applied);
    }, draft, invalid, fingerprint)).status, "unavailable");
  }
  assert.equal(calls, 0);
  // The parser preserves duplicates/order and null cells. Do not reject a
  // legitimate all-blank mapping receipt; row validation remains server-owned.
  for (const [mappedColumns, row] of [
    [["title", "id"], { id: "1", title: null }],
    [["id", "title", "ID".toLowerCase()], { id: "1", title: "a" }],
    [[], {}],
  ]) {
    const receipt = { ...preview, mappedColumns, preview: [row] };
    assert.deepEqual(await previewSpreadsheetImport(async () => json(200, receipt), draft), { status: "ok", data: receipt });
    for (const outcome of [
      { ...applied, mappedColumns },
      { ...applied, updated: 0, errors: [{ index: 0, message: "invalid_row" }], pendingPublicReflection: false, mappedColumns },
    ]) {
      assert.deepEqual(await applySpreadsheetImport(async () => json(200, outcome), draft, receipt, fingerprint),
        { status: "ok", data: outcome });
      assert.equal((await applySpreadsheetImport(async () => json(200, {
        ...outcome, mappedColumns: [...mappedColumns, "other"],
      }), draft, receipt, fingerprint)).status, "unavailable");
    }
  }
  for (const mappedColumns of [["title", "id"], ["id"], ["id", "title", "title"], ["id", "other"], []]) {
    assert.equal((await applySpreadsheetImport(async () => json(200, { ...applied, mappedColumns }), draft, preview, fingerprint)).status, "unavailable");
  }
});

test("MIG-0737 RH-008 only complete JSON 200 receipts grant or settle preview", async () => {
  const fingerprint = spreadsheetImportFingerprint(draft);
  for (const [invoke, body] of [
    [fn => previewSpreadsheetImport(fn, draft), preview],
    [fn => applySpreadsheetImport(fn, draft, preview, fingerprint), applied],
  ]) {
    for (const ok of [true, false]) for (const range of [null, "", "bytes 0-9/100"]) {
      for (const mime of [null, "", "text/plain", "application/jsonp", "application/json", "Application/JSON; charset=UTF-8"]) {
        let calls = 0, reads = 0;
        const headers = new Headers();
        if (range !== null) headers.set("Content-Range", range);
        if (mime !== null) headers.set("Content-Type", mime);
        const admitted = ok && range === null && mime !== null &&
          mime.split(";")[0].trim().toLowerCase() === "application/json";
        const got = await invoke(async (_, init) => {
          calls++;
          assert.equal(init.redirect, "error");
          return { status: 200, ok, type: "basic", headers,
            json: async () => { reads++; return body; } };
        });
        assert.deepEqual(got, admitted ? { status: "ok", data: body } : { status: "unavailable" });
        assert.equal(calls, 1);
        assert.equal(reads, admitted ? 1 : 0);
      }
    }
  }
});

test("MIG-0737 RH-008 conflict receipt is exact, bounded and never authorizes an apply", async () => {
  for (const invoke of [
    (fn, signal) => previewSpreadsheetImport(fn, draft, signal),
    (fn, signal) => applySpreadsheetImport(fn, draft, preview, spreadsheetImportFingerprint(draft), signal),
  ]) {
    for (const [metadata, expected] of [
      [{}, "previewRequired"],
      [{ redirected: true }, "unavailable"],
      [{ type: "opaque" }, "unavailable"],
      [{ ok: true }, "unavailable"],
      [{ mime: "text/plain" }, "unavailable"],
      [{ mime: null }, "unavailable"],
      [{ range: "" }, "unavailable"],
      [{ range: "bytes 0-1/2" }, "unavailable"],
      [{ body: { error: "preview_required", ok: true } }, "unavailable"],
      [{ body: { error: "other_conflict" } }, "unavailable"],
      [{ body: ["preview_required"] }, "unavailable"],
      [{ body: null }, "unavailable"],
      [{ broken: true }, "unavailable"],
    ]) {
      let calls = 0, reads = 0;
      const got = await invoke(async () => {
        calls++;
        return {
          status: 409, ok: false, ...metadata,
          headers: { get: name => name === "content-type"
            ? ("mime" in metadata ? metadata.mime : "application/json; charset=utf-8")
            : name === "content-range" ? metadata.range ?? null : null },
          json: async () => {
            reads++;
            if (metadata.broken) throw Error("private");
            return "body" in metadata ? metadata.body : { error: "preview_required" };
          },
        };
      });
      assert.deepEqual(got, { status: expected });
      assert.equal(calls, 1);
      if (metadata.redirected || metadata.type || metadata.ok || "mime" in metadata || "range" in metadata) {
        assert.equal(reads, 0);
      }
    }
    const controller = new AbortController();
    let started;
    const began = new Promise(resolve => { started = resolve; });
    const pending = invoke(async () => ({
      status: 409, ok: false,
      headers: { get: name => name === "content-type" ? "application/json" : null },
      json: () => { started(); return new Promise(() => {}); },
    }), controller.signal);
    await began;
    controller.abort();
    assert.deepEqual(await pending, { status: "unavailable" });
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.deepEqual(await invoke(async () => ({
      status: 409, ok: false,
      headers: { get: name => name === "content-type" ? "application/json" : null },
      json: () => new Promise(() => {}),
    })), { status: "unavailable" });
  }
});
