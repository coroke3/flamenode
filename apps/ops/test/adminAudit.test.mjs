import test from "node:test";
import { auditTargetLinks, AuditTargetLink } from "../.test-dist/apps/ops/src/routes/admin/AuditTargetLink.js";
import { parseAuditChanges, AuditDiffGrid } from "../.test-dist/apps/ops/src/routes/admin/AuditDiffGrid.js";
import { AuditDetail, AuditDetailContent, AuditDiffDetail, formatAuditJson } from "../.test-dist/apps/ops/src/routes/admin/AuditDetail.js";
import { AuditRestoreForm } from "../.test-dist/apps/ops/src/routes/admin/AuditRestoreForm.js";
import { AuditRestoreRuns, AuditRestoreRunsContent } from "../.test-dist/apps/ops/src/routes/admin/AuditRestoreRuns.js";
import { formatUnix } from "../.test-dist/apps/ops/src/routes/admin/adminFormat.js";
import { AuditSettings, AuditSettingsContent, AuditSettingsForm, retentionShortened, validAuditSettings } from "../.test-dist/apps/ops/src/routes/admin/AuditSettings.js";

import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { parseAuditListQuery, auditListApiPath, auditViewHref, auditFilterHref, auditFilterOptions, auditDetailHref, auditDetailSegment } from "../.test-dist/apps/ops/src/lib/auditListQuery.js";
import { createAdminAuditApi, readPinnedAuditPayload, readPinnedAuditPayloadGroup, validAuditListScope, decodeStagedAuditActorSnapshotChunk, auditRestoreNeedsReadback, validAuditMutationId } from "../.test-dist/apps/ops/src/api/adminAudit.js";
import { AuditList, AuditListContent, AuditDiff, parseChangedKeys, parseAuditActorSnapshot } from "../.test-dist/apps/ops/src/routes/admin/AuditList.js";
import { AdminAuditDetailRoute, OpsRoutes } from "../.test-dist/apps/ops/src/routes/router.js";
import { createOpsApi } from "../.test-dist/apps/ops/src/api/account.js";
import { MemoryRouter, Routes, Route, useNavigate, useLocation, matchRoutes } from "react-router-dom";

const row = (overrides={}) => ({
  id:"aud-1",table_name:"videos",target_id:"v1",operation:"UPDATE",
  changed_keys_json:'["title"]',actor_user_id:"op1",actor_x_user_id:null,actor_snapshot_json:null,
  reason:null,context:null,retention_class:"default",restore_strategy:"none",
  restore_status:"not_restorable",restore_unavailable_reason_code:null,
  restore_unavailable_message:null,payload_size_bytes:18,expires_at:null,created_at:1735689600,
  payload:{before:8,after:10,inverse:null},...overrides,
});
const sample = { limit:50,truncated:false,rows:[row()],
  operators:[{id:"op1",name:"運営者",active_x_user_id:null,x_name:null}] };

test("MIG-0733 T01/T02: operator alias, limit cap, GET filter and view links", () => {
  const q = parseAuditListQuery("?operator=%20u1%20&limit=500&view=timeline&operation=update&since=2026-10-01");
  assert.equal(q.actor,"u1");
  assert.equal(q.limit,100);
  assert.equal(q.operation,"UPDATE");
  assert.equal(q.view,"timeline");
  const path = new URL(auditListApiPath(q),"https://test.invalid");
  assert.equal(path.pathname,"/api/admin-read/audit");
  assert.equal(path.searchParams.get("actor"),"u1");
  assert.equal(path.searchParams.get("view"),null);
  assert.equal(path.searchParams.get("operator"),null);
  assert.equal(path.searchParams.get("limit"),"100");
  const href = new URL(auditViewHref(q,"cards"),"https://test.invalid");
  assert.equal(href.searchParams.get("view"),"cards");
  assert.equal(href.searchParams.get("actor"),"u1");
  assert.equal(href.searchParams.get("since"),"2026-10-01");
  assert.equal(parseAuditListQuery("?limit=0&view=unknown").limit,50);
  assert.equal(parseAuditListQuery("?actor=modern&operator=legacy").actor,"modern");
  assert.deepEqual(parseChangedKeys('["title",4,null,"description"]'),["title","description"]);
});

test("MIG-0733 U01: scalar query filters preserve CURRENT semantics through API and view links", () => {
  const defaults = {view:"table",table:"",operation:"",actor:"",record:"",
    restore_status:"",since:"",until:"",limit:50};
  const cases = [
    ["limit=0.1",{"limit":1}],
    ["limit=1e-2",{"limit":1}],
    ["limit=1.9",{"limit":1}],
    ["limit=100.1",{"limit":100}],
    ["limit=2&limit=3",{"limit":50}],
    ["limit=2&%6cimit=2",{"limit":50}],
    ["limit=Infinity",{"limit":50}],
    ["limit=-1",{"limit":50}],
    ["actor=modern&actor=other&operator=legacy",{"actor":"legacy"}],
    ["actor=modern&%61ctor=modern&operator=%20legacy%20",{"actor":"legacy"}],
    ["actor=modern&actor=other",{"actor":""}],
    ["actor=modern&actor=other&operator=legacy&operator=other",{"actor":""}],
    ["actor=&operator=legacy",{"actor":""}],
    ["actor=%20&operator=legacy",{"actor":""}],
    ["actor=modern&operator=legacy",{"actor":"modern"}],
    ["operator=legacy&operator=legacy",{"actor":""}],
    ["operator=%20legacy%20",{"actor":"legacy"}],
    ["table=videos&table=events",{"table":""}],
    ["table=videos&%74able=videos",{"table":""}],
    ["record=v1&record=v2",{"record":""}],
    ["operation=update&operation=delete",{"operation":""}],
    ["restore_status=restorable&restore_status=restored",{"restore_status":""}],
    ["since=2026-10-01&since=2026-10-02",{"since":""}],
    ["until=2026-10-01&%75ntil=2026-10-02",{"until":""}],
    ["view=cards&view=cards",{"view":"table"}],
    ["view=%20cards%20",{"view":"table"}],
    ["view=timeline",{"view":"timeline"}],
    ["view=cards",{"view":"cards"}],
    ["since=2024-02-30",{"since":"2024-02-30"}],
    ["table=%20videos%20&operation=update&actor=%20u1%20&limit=0.9&view=timeline",{"table":"videos","operation":"UPDATE","actor":"u1","limit":1,"view":"timeline"}],
    ["actor=%E3%81%82%F0%9F%98%80&record=a%2Bb&unknown=secret&token=canary",{"actor":"あ😀","record":"a+b"}],
  ];
  for (const [query, overrides] of cases) {
    const expected = {...defaults,...overrides};
    const parsed = parseAuditListQuery(query);
    assert.deepEqual(parsed,expected,query);
    assert.deepEqual(parseAuditListQuery(new URLSearchParams(query)),expected,query);
    const path = new URL(auditListApiPath(parsed),"https://test.invalid");
    assert.equal(path.pathname,"/api/admin-read/audit",query);
    assert.deepEqual(parseAuditListQuery(path.search),{...expected,view:"table"},query);
    for(const key of ["view","operator","unknown","token"])assert.equal(path.searchParams.has(key),false,query);
    assert.equal(path.searchParams.get("limit"),String(expected.limit),query);
    for(const view of ["table","timeline","cards"]){
      const href = new URL(auditViewHref(parsed,view),"https://test.invalid");
      assert.equal(href.pathname,"/admin/audit",query);
      assert.deepEqual(parseAuditListQuery(href.search),{...expected,view},query);
      for(const key of ["operator","unknown","token"])assert.equal(href.searchParams.has(key),false,query);
    }
  }
});

test("MIG-0733 U01: list uses same-origin, no-store and validates response (fail closed)", async () => {
  const requests=[];
  const api=createAdminAuditApi(async (url,init)=>{
    requests.push([url,init]);
    return new Response(JSON.stringify(sample),{status:200});
  });
  const result=await api.list(parseAuditListQuery("?actor=op1"));
  assert.equal(result.status,"ok");
  assert.equal(result.data.rows.length,1);
  assert.equal(requests[0][1].credentials,"same-origin");
  assert.equal(requests[0][1].cache,"no-store");
  assert.equal(requests[0][1].method,"GET");
  assert.equal((await createAdminAuditApi(async()=>new Response('{"secret":1}',{status:200}))
    .list(parseAuditListQuery(""))).status,"unavailable");
  assert.equal((await createAdminAuditApi(async()=>new Response(null,{status:401}))
    .list(parseAuditListQuery(""))).status,"anonymous");
});



test("MIG-0733 U01: list preserves and validates the optional diffSummary handoff", async () => {
  const known = { ...sample, rows: [row({
    changed_keys_json: '["legacy-wrong"]',
    diffSummary: { status: "known", count: 2, keys: ["alpha", "zeta"] },
  })] };
  const knownResult = await createAdminAuditApi(async () =>
    new Response(JSON.stringify(known), { status: 200 })).list(parseAuditListQuery(""));
  assert.equal(knownResult.status, "ok");
  if (knownResult.status === "ok") {
    assert.deepEqual(knownResult.data.rows[0].diffSummary,
      { status: "known", count: 2, keys: ["alpha", "zeta"] });
  }

  const unavailable = { ...sample, rows: [row({
    changed_keys_json: '["legacy-wrong"]',
    diffSummary: { status: "unavailable" },
  })] };
  const unavailableResult = await createAdminAuditApi(async () =>
    new Response(JSON.stringify(unavailable), { status: 200 })).list(parseAuditListQuery(""));
  assert.equal(unavailableResult.status, "ok");
  if (unavailableResult.status === "ok") {
    assert.deepEqual(unavailableResult.data.rows[0].diffSummary, { status: "unavailable" });
  }

  const legacy = await createAdminAuditApi(async () =>
    new Response(JSON.stringify(sample), { status: 200 })).list(parseAuditListQuery(""));
  assert.equal(legacy.status, "ok");
  if (legacy.status === "ok") assert.equal(Object.hasOwn(legacy.data.rows[0], "diffSummary"), false);

  for (const invalid of [
    { status: "known", count: 2, keys: ["zeta", "alpha"] },
    { status: "known", count: 2, keys: ["alpha"] },
    { status: "known", count: -1, keys: [] },
    { status: "unavailable", count: 0, keys: [] },
    { status: "known", count: 0, keys: [], extra: true },
    { status: "known", count: 2, keys: ["same", "same"] },
    { status: "known", count: 1, keys: [null] },
    { status: "unknown" },
    null,
  ]) {
    const invalidResult = await createAdminAuditApi(async () =>
      new Response(JSON.stringify({ ...sample, rows: [row({ diffSummary: invalid })] }), { status: 200 }))
      .list(parseAuditListQuery(""));
    assert.equal(invalidResult.status, "unavailable");
  }
});

test("MIG-0733 U01: list validates the optional actorSnapshotReceipt handoff", async () => {
  const valid = [
    { status: "null" },
    { status: "deferred", storage: "text", byteLength: 41 },
    { status: "deferred", storage: "blob", byteLength: 0 },
    { status: "unavailable", reason: "unsupported_storage" },
    { status: "unavailable", reason: "invalid_receipt" },
  ];
  for (const receipt of valid) {
    const payload = {
      ...sample,
      rows: [row({
        actor_snapshot_json: '{"discord_name":"LEGACY_NAME"}',
        actorSnapshotReceipt: receipt,
      })],
    };
    const result = await createAdminAuditApi(async () =>
      new Response(JSON.stringify(payload), { status: 200 })).list(parseAuditListQuery(""));
    assert.equal(result.status, "ok");
    if (result.status === "ok") {
      assert.deepEqual(result.data.rows[0].actorSnapshotReceipt, receipt);
    }
  }

  const receiptOnly = {
    ...sample,
    rows: [row({
      actorSnapshotReceipt: { status: "deferred", storage: "text", byteLength: 64 },
    })],
  };
  delete receiptOnly.rows[0].actor_snapshot_json;
  const receiptOnlyResult = await createAdminAuditApi(async () =>
    new Response(JSON.stringify(receiptOnly), { status: 200 })).list(parseAuditListQuery(""));
  assert.equal(receiptOnlyResult.status, "ok",
    "new receipt-bearing responses may omit the legacy raw snapshot field");
  if (receiptOnlyResult.status === "ok") {
    assert.equal(receiptOnlyResult.data.rows[0].actor_snapshot_json, null);
    assert.deepEqual(receiptOnlyResult.data.rows[0].actorSnapshotReceipt,
      { status: "deferred", storage: "text", byteLength: 64 });
  }

  const legacy = await createAdminAuditApi(async () =>
    new Response(JSON.stringify(sample), { status: 200 })).list(parseAuditListQuery(""));
  assert.equal(legacy.status, "ok");
  if (legacy.status === "ok") {
    assert.equal(Object.hasOwn(legacy.data.rows[0], "actorSnapshotReceipt"), false,
      "older API heads retain the legacy snapshot parser");
  }

  const invalid = [
    null,
    [],
    { status: "null", reason: "invalid_receipt" },
    { status: "deferred", storage: "other", byteLength: 1 },
    { status: "deferred", storage: "text", byteLength: -1 },
    { status: "deferred", storage: "text", byteLength: 1.5 },
    { status: "deferred", storage: "text", byteLength: Number.MAX_SAFE_INTEGER + 1 },
    { status: "deferred", storage: "text", byteLength: 1, inline: "{}" },
    { status: "unavailable" },
    { status: "unavailable", reason: "unknown" },
    { status: "inline", hex: "7b7d" },
  ];
  for (const receipt of invalid) {
    const result = await createAdminAuditApi(async () =>
      new Response(JSON.stringify({
        ...sample,
        rows: [row({ actorSnapshotReceipt: receipt })],
      }), { status: 200 })).list(parseAuditListQuery(""));
    assert.equal(result.status, "unavailable", JSON.stringify(receipt));
  }
});


test("MIG-0733 #954/#955 staged actor snapshot byte pages validate the exact #505 receipt without guessing text decoding", () => {
  const unavailable = { status: "unavailable" };
  const raw = "EFBBBF" + "00FF80E282ACF09F9880".repeat(412);
  for (const storage of ["text", "blob"]) {
    for (const byteLength of [0, 1, 2047, 2048, 2049, 4096, 4097, raw.length / 2]) {
      const bytes = raw.slice(0, byteLength * 2).padEnd(byteLength * 2, "A");
      const pin = { status: "deferred", storage, byteLength };
      const pages = [];
      for (let offset = 0; ; ) {
        const size = Math.min(2048, byteLength - offset);
        const end = offset + size;
        const receipt = { status: "chunk", storage, byteLength, offset,
          chunkHex: bytes.slice(offset * 2, end * 2), nextOffset: end < byteLength ? end : null };
        assert.deepEqual(decodeStagedAuditActorSnapshotChunk(receipt, pin, offset), receipt);
        for (const change of [
          {status: "null"}, {storage: storage === "text" ? "blob" : "text"},
          {byteLength: byteLength + 1}, {offset: offset + 1},
          {chunkHex: receipt.chunkHex + "00"}, {chunkHex: "G" + receipt.chunkHex.slice(1)},
          {nextOffset: receipt.nextOffset === null ? end : null}, {extra: true},
        ]) {
          assert.deepEqual(decodeStagedAuditActorSnapshotChunk({...receipt, ...change}, pin, offset), unavailable);
        }
        if (size) assert.deepEqual(decodeStagedAuditActorSnapshotChunk(
          {...receipt, chunkHex: receipt.chunkHex.slice(2)}, pin, offset), unavailable);
        for (const invalid of [null, [], {status:"null"}, {status:"unsupported"}, unavailable,
          Object.create(receipt), {...receipt, get chunkHex(){throw Error("PRIVATE");}}]) {
          assert.deepEqual(decodeStagedAuditActorSnapshotChunk(invalid, pin, offset), unavailable);
        }
        const revoked = Proxy.revocable(receipt, {}); revoked.revoke();
        assert.deepEqual(decodeStagedAuditActorSnapshotChunk(revoked.proxy, pin, offset), unavailable);
        assert.deepEqual(decodeStagedAuditActorSnapshotChunk(receipt, {status:"null"}, offset), unavailable);
        assert.deepEqual(decodeStagedAuditActorSnapshotChunk(receipt, pin, String(offset)), unavailable);
        if (offset > 0) assert.deepEqual(decodeStagedAuditActorSnapshotChunk(receipt, pin, 0), unavailable);
        pages.push(receipt.chunkHex);
        if (receipt.nextOffset === null) break;
        offset = receipt.nextOffset;
      }
      assert.equal(pages.join(""), bytes);
      if (byteLength > 0) assert.deepEqual(decodeStagedAuditActorSnapshotChunk(
        {status:"chunk", storage, byteLength, offset:byteLength, chunkHex:"", nextOffset:null}, pin, byteLength), unavailable);
    }
  }
  const hugePin = {status:"deferred", storage:"blob", byteLength:Number.MAX_SAFE_INTEGER};
  const offset = Number.MAX_SAFE_INTEGER - 1;
  const last = {status:"chunk", storage:"blob", byteLength:hugePin.byteLength,
    offset, chunkHex:"00", nextOffset:null};
  assert.deepEqual(decodeStagedAuditActorSnapshotChunk(last, hugePin, offset), last);
  assert.deepEqual(decodeStagedAuditActorSnapshotChunk(last, hugePin, Number.MAX_SAFE_INTEGER), unavailable);
});

test("MIG-0733 U04: every audit read rejects followed redirects before status/body mapping", async () => {
  const requests = [];
  const responses = [];
  const api = createAdminAuditApi(async (url, init) => {
    requests.push({url, init});
    const response = {
      status: 200, redirected: true, bodyUsed: false,
      async json() { this.bodyUsed = true; return sample; },
    };
    responses.push(response);
    return response;
  });
  const results = await Promise.all([
    api.list(parseAuditListQuery("")),
    api.detail("aud-1"),
    api.runs(),
    api.settings(),
    api.payload("aud-1", "before"),
  ]);
  assert.deepEqual(results, Array.from({length:5}, () => ({status:"unavailable"})));
  assert.equal(requests.length, 5);
  assert.ok(requests.every(({init}) => init.redirect === "error"));
  assert.ok(responses.every(response => response.bodyUsed === false),
    "followed redirect bodies are never consumed or published");
});

test("MIG-0733 U04: redirected first-page 404 is not SQL NULL; direct responses keep CURRENT mapping", async () => {
  for (const [status, body] of [
    [401, null], [403, {redirect:"/entry"}], [404, null], [501, null],
  ]) {
    const redirected = {
      status, redirected: true, bodyUsed: false,
      async json() { this.bodyUsed = true; return body; },
    };
    const rejected = await createAdminAuditApi(async (_url, init) => {
      assert.equal(init.redirect, "error");
      return redirected;
    }).payload("aud-1", "before");
    assert.deepEqual(rejected, {status:"unavailable"}, "redirected " + status);
    assert.equal(redirected.bodyUsed, false, "redirected " + status + " body is not read");
  }

  const direct404 = await createAdminAuditApi(async () =>
    new Response(null, {status:404})).payload("aud-1", "before");
  assert.deepEqual(direct404, {status:"ok",data:null});
  const direct403 = await createAdminAuditApi(async () =>
    new Response(JSON.stringify({redirect:"/entry"}), {
      status:403, headers:{"content-type":"application/json"},
    })).payload("aud-1", "before");
  assert.deepEqual(direct403, {status:"forbidden",redirect:"/entry"});
  const direct200 = await createAdminAuditApi(async () =>
    new Response(JSON.stringify({field:"before",total:2,offset:0,chunk:"{}",nextOffset:null}),
      {status:200,headers:{"content-type":"application/json"}})).payload("aud-1","before");
  assert.deepEqual(direct200, {status:"ok",data:"{}"});
});

test("MIG-0733 U04: five audit reads require a direct coherent complete HTTP receipt", async () => {
  const invoke = [
    api => api.list(parseAuditListQuery("")),
    api => api.detail("aud-1"),
    api => api.runs(),
    api => api.settings(),
    api => api.payload("aud-1", "before"),
  ];
  for (const read of invoke) {
    for (const meta of [
      {status:200,ok:true,type:"opaque"}, {status:404,ok:false,type:"opaqueredirect"},
      {status:401,ok:false,type:"error"}, {status:200,ok:false}, {status:404,ok:true},
      {status:401,ok:true}, {status:403,ok:true}, {status:206,ok:true},
      {status:302,ok:false}, {status:0,ok:false}, {status:401.5,ok:false},
      {status:600,ok:false}, {status:200,ok:true,range:""},
      {status:200,ok:true,range:"bytes 0-12/100"},
      {status:404,ok:false,range:"bytes */100"},
    ]) {
      let calls=0,reads=0;
      const api=createAdminAuditApi(async (_path,init)=>{
        calls++;assert.equal(init.method,"GET");assert.equal(init.redirect,"error");
        return {type:"basic",redirected:false,...meta,headers:{get:()=>meta.range??null},
          json:async()=>{reads++;return sample}};
      });
      assert.deepEqual(await read(api),{status:"unavailable"});
      assert.equal(calls,1);assert.equal(reads,0);
    }
    for(const status of [401,403,404,501]){
      let reads=0;
      const api=createAdminAuditApi(async()=>({
        status,ok:false,type:"basic",redirected:false,headers:{get:()=>null},
        json:async()=>{reads++;return {redirect:"/entry"}}
      }));
      const result=await read(api);
      // A genuine first-page payload 404 is the documented null sentinel.
      if(status===404 && read===invoke[4])assert.deepEqual(result,{status:"ok",data:null});
      else assert.equal(result.status,({401:"anonymous",403:"forbidden",404:"notFound",501:"unsupported"})[status]);
      assert.equal(reads,status===403?1:0);
    }
  }
  for(const status of [401,403]){
    const result=await createAdminAuditApi(async()=>({
      status,ok:false,type:"basic",redirected:false,headers:{get:()=>"bytes */100"},json:async()=>({})
    })).payload("aud-1","before");
    assert.equal(result.status,status===401?"anonymous":"forbidden");
  }
  const abort=new AbortController();abort.abort();
  const api=createAdminAuditApi(async()=>assert.fail("pre-aborted read must not fetch"));
  for(const result of await Promise.all([
    api.list(parseAuditListQuery(""),abort.signal),api.detail("aud-1",abort.signal),
    api.runs(abort.signal),api.settings(abort.signal),api.payload("aud-1","before",abort.signal)
  ]))assert.deepEqual(result,{status:"unavailable"});
});

test("MIG-0733 U04: an invalid second HTTP chunk retires the entire payload", async () => {
  for(const [status,range] of [[200,""],[200,"bytes 0-10/100"],[404,"bytes */100"],[206,null]]){
    const offsets=[];let reads=0;
    const api=createAdminAuditApi(async path=>{
      const offset=Number(new URL(path,"https://test.invalid").searchParams.get("offset"));
      offsets.push(offset);
      if(offset===0)return new Response(JSON.stringify({
        field:"before",offset:0,total:12001,chunk:"a".repeat(12000),nextOffset:12000
      }),{status:200});
      return {status,ok:status===200||status===206,type:"basic",redirected:false,
        headers:{get:()=>range},json:async()=>{reads++;return {
          field:"before",offset:12000,total:12001,chunk:"b",nextOffset:null
        }}};
    });
    assert.deepEqual(await api.payload("aud-1","before",undefined,12001),{status:"unavailable"});
    assert.deepEqual(offsets,[0,12000]);assert.equal(reads,0);
  }
});

test("MIG-0733 T03: 30,000 char payload is reconstructed using exactly three bounded GETs", async () => {
  const full="あ".repeat(30000);const urls=[];
  const api=createAdminAuditApi(async(url,init)=>{
    urls.push(url);assert.equal(init.method,"GET");
    const offset=Number(new URL(url,"https://test.invalid").searchParams.get("offset"));
    const chunk=full.slice(offset,offset+12000);
    return new Response(JSON.stringify({field:"before",total:full.length,offset,chunk,
      nextOffset:offset+chunk.length<full.length?offset+chunk.length:null}),{status:200});
  });
  const result=await api.payload("some/id","before");
  assert.equal(result.status,"ok");
  assert.equal(result.data,full);
  assert.equal(urls.length,3);
  assert.match(urls[0],/some%2Fid\/payload\/before/);
  assert.match(urls[2],/offset=24000/);
});

test("MIG-0733 U01: SQLite code-point offsets preserve emoji across chunks", async () => {
  const characters = Array.from("😀".repeat(12005) + "末尾");
  const offsets=[];
  const api=createAdminAuditApi(async url=>{
    const offset=Number(new URL(url,"https://test.invalid").searchParams.get("offset"));
    offsets.push(offset);
    const piece=characters.slice(offset,offset+12000).join("");
    const next=offset+Array.from(piece).length;
    return new Response(JSON.stringify({field:"after",offset,total:characters.length,chunk:piece,
      nextOffset:next<characters.length?next:null}),{status:200});
  });
  const value=await api.payload("a","after");
  assert.equal(value.status,"ok");
  assert.equal(value.data,characters.join(""));
  assert.deepEqual(offsets,[0,12000]);
});

test("MIG-0733 U01: null, repeated nextOffset and abort fail closed", async()=>{
  const noValue=await createAdminAuditApi(async()=>new Response(null,{status:404})).payload("a","after");
  assert.deepEqual(noValue,{status:"ok",data:null});
  let calls=0;
  const malformed=await createAdminAuditApi(async()=>{
    calls++;return new Response(JSON.stringify({field:"before",total:30000,
      offset:0,chunk:"a",nextOffset:0}),{status:200});
  }).payload("a","before");
  assert.equal(malformed.status,"unavailable");assert.equal(calls,1);
  const ac=new AbortController();ac.abort();
  assert.equal((await createAdminAuditApi(async()=>{throw Error("should not fetch");})
    .payload("a","before",ac.signal)).status,"unavailable");
});

test("MIG-0733 U01: require exact bounded payload windows and continuation receipts", async () => {
  const read = async (receipts, expected, count) => {
    const offsets = [];
    const api = createAdminAuditApi(async url => {
      const offset = Number(new URL(url, "https://test.invalid").searchParams.get("offset"));
      offsets.push(offset);
      const receipt = receipts[offsets.length - 1];
      assert.ok(receipt, "unexpected extra GET");
      return new Response(JSON.stringify(receipt), { status: 200 });
    });
    assert.deepEqual(await api.payload("a", "before"), expected);
    assert.deepEqual(offsets, count === 1 ? [0] : [0, 12000]);
  };
  const receipt = (total, offset, chunk, nextOffset) => ({ field: "before", total, offset, chunk, nextOffset });
  const unavailable = { status: "unavailable" };
  const page = "😀".repeat(12000);
  const ok = data => ({ status: "ok", data });
  await read([receipt(0, 0, "", null)], ok(""), 1);
  await read([receipt(1, 0, "😀", null)], ok("😀"), 1);
  await read([receipt(12000, 0, page, null)], ok(page), 1);
  await read([receipt(12001, 0, page, 12000), receipt(12001, 12000, "尾", null)], ok(page + "尾"), 2);
  for (const invalid of [
    receipt(-1, 0, "", null),
    receipt(1.5, 0, "a", null),
    receipt(1000001, 0, page, 12000),
    receipt(12001, 0, "a", 1),
    receipt(12001, 0, page, null),
    receipt(12000, 0, page, 12000),
    receipt(1, 0, "ab", null),
    receipt(12001, 0, page + "x", 12001),
    { ...receipt(1, 0, "a", null), field: "after" },
    receipt(1, 1, "a", null),
  ]) await read([invalid], unavailable, 1);
  for (const invalid of [
    receipt(12002, 12000, "ab", null),
    receipt(12001, 12000, "", null),
    receipt(12001, 12000, "a", 12001),
    receipt(12001, 0, "a", null),
  ]) await read([receipt(12001, 0, page, 12000), invalid], unavailable, 2);
});

test("MIG-0733 U01: MIG-0626 10000-point windows and CURRENT 12000-point windows remain compatible", async () => {
  for (const width of [10000, 12000]) {
    for (const [field, total] of [["before", 10001], ["after", 12001], ["inverse", 24001], ["before", 1000000], ["after", 1000001]]) {
      const offsets = [];
      const api = createAdminAuditApi(async (url, init) => {
        const path = new URL(url, "https://test.invalid");
        assert.equal(path.pathname, "/api/admin-read/audit/a%2Fb/payload/" + field);
        assert.equal(init.method, "GET");
        assert.equal(init.cache, "no-store");
        assert.equal(init.credentials, "same-origin");
        const offset = Number(path.searchParams.get("offset"));
        offsets.push(offset);
        const size = Math.min(width, total - offset);
        return new Response(JSON.stringify({ field, total, offset, chunk: "😀".repeat(size),
          nextOffset: offset + size < total ? offset + size : null }), { status: 200 });
      });
      const result = await api.payload("a/b", field);
      if (total > 1000000) {
        assert.deepEqual(result, { status: "unavailable" });
        assert.deepEqual(offsets, [0]);
      } else {
        assert.deepEqual(result, { status: "ok", data: "😀".repeat(total) });
        assert.deepEqual(offsets, Array.from({ length: Math.ceil(total / width) }, (_, i) => i * width));
        assert.ok(offsets.length <= 100);
      }
    }
    for (const [secondSize, secondNext] of [[width === 10000 ? 12000 : 10000, "next"], [width - 1, "next"], [width + 1, "next"], [width, null], [width, "wrong"]]) {
      const offsets = [];
      const total = 36001;
      const api = createAdminAuditApi(async url => {
        const offset = Number(new URL(url, "https://test.invalid").searchParams.get("offset"));
        offsets.push(offset);
        assert.ok(offsets.length <= 2);
        const size = offset === 0 ? width : secondSize;
        const nextOffset = offset === 0 ? width : secondNext === "next" ? offset + size :
          secondNext === "wrong" ? offset + size + 1 : null;
        return new Response(JSON.stringify({ field: "before", total, offset, chunk: "a".repeat(size),
          nextOffset }), { status: 200 });
      });
      assert.deepEqual(await api.payload("a", "before"), { status: "unavailable" });
      assert.deepEqual(offsets, [0, width]);
    }
  }
});


test("MIG-0733 U02: pin detail payload code-point length before the first bounded GET", async () => {
  for (const width of [10000, 12000]) for (const field of ["before","after","inverse"]) {
    for (const expected of [0,1,9999,10000,12001,24001]) {
      for (const actual of new Set([Math.max(0, expected-1),expected,expected+1])) {
        const offsets = [];
        const api = createAdminAuditApi(async (url, init) => {
          const path = new URL(url, "https://test.invalid");
          assert.equal(path.pathname, "/api/admin-read/audit/a%2Fb/payload/" + field);
          assert.equal(init.method, "GET");
          assert.equal(init.cache, "no-store");
          const offset = Number(path.searchParams.get("offset"));
          offsets.push(offset);
          const size = Math.min(width, actual-offset);
          return new Response(JSON.stringify({field,total:actual,offset,chunk:"😀".repeat(size),
            nextOffset:offset+size<actual?offset+size:null}),{status:200});
        });
        const result = await api.payload("a/b",field,undefined,expected);
        assert.deepEqual(result,actual===expected?{status:"ok",data:"😀".repeat(actual)}:{status:"unavailable"});
        assert.deepEqual(offsets,actual===expected?Array.from({length:Math.max(1,Math.ceil(actual/width))},(_,i)=>i*width):[0]);
      }
    }
  }
  for (const invalid of [-1,0.5,NaN,Infinity,1000001,Number.MAX_SAFE_INTEGER]) {
    let calls=0;
    const api=createAdminAuditApi(async()=>{calls++;throw Error("unexpected GET");});
    assert.deepEqual(await api.payload("a","before",undefined,invalid),{status:"unavailable"});
    assert.equal(calls,0);
  }
  for(const [status,expected] of [[404,"unavailable"],[401,"anonymous"],[403,"forbidden"],[503,"unavailable"]]){
    let calls=0;
    const api=createAdminAuditApi(async()=>{calls++;return new Response(null,{status});});
    assert.deepEqual(await api.payload("a","before",undefined,0),{status:expected});
    assert.equal(calls,1);
  }
  const ac=new AbortController();ac.abort();
  assert.deepEqual(await createAdminAuditApi(async()=>{throw Error("unexpected GET");})
    .payload("a","before",ac.signal,1),{status:"unavailable"});
});

test("MIG-0733 U01: all three views retain count, identity and diff affordance; truncated warning",()=>{
  const api={list:async()=>({status:"unavailable"}),payload:async()=>({status:"ok",data:"{}"})};
  for(const view of ["table","timeline","cards"]){
    const html=renderToStaticMarkup(React.createElement(AuditListContent,{
      query:parseAuditListQuery("?view="+view+"&actor=u1"),
      state:{status:"ok",data:{...sample,truncated:true}},api,
    }));
    assert.match(html,/監査ログ/);
    assert.match(html,/運営者/);
    assert.match(html,/aud-1/);
    assert.match(html,/差分/);
    assert.match(html,/結果を省略しました/);
    assert.ok(html.includes(formatUnix(sample.rows[0].created_at)),view+" CURRENT minute-precision timestamp");
    assert.match(html,/aria-selected="true"/);
    assert.match(html,/name="actor"/);
    assert.match(html,/name="view"/);
    assert.match(html,/href="\/admin\/audit\/aud-1"/);
  }
  for(const view of ["table","timeline","cards"]){
    const query=parseAuditListQuery("?view="+view);
    const empty=renderToStaticMarkup(React.createElement(AuditListContent,{
      query,state:{status:"ok",data:{...sample,rows:[],truncated:false}},api,
    }));
    assert.match(empty,/該当する監査ログはありません/);
    assert.doesNotMatch(empty,/応答サイズの制限/);
    // The API can truncate even the very first matching row.
    const truncated=renderToStaticMarkup(React.createElement(AuditListContent,{
      query,state:{status:"ok",data:{...sample,rows:[],truncated:true}},api,
    }));
    assert.match(truncated,/0 件表示中/);
    assert.match(truncated,/応答サイズの制限により結果を表示できません/);
    assert.match(truncated,/検索条件を絞り込んでください/);
    assert.doesNotMatch(truncated,/該当する監査ログはありません/);
    assert.doesNotMatch(truncated,/href="\/admin\/audit\/aud-1"/);
  }
});

test("MIG-0733 U01: restore status badges preserve CURRENT row visibility in all list views",()=>{
  const cases=[
    ["restorable","復元可能","accent"],
    ["restored","復元済み","soft"],
    ["expired","期限切れ","warning"],
    ["blocked","競合","warning"],
    ["failed","失敗","danger"],
    ["not_restorable",null,null],
    ["unknown",null,null],
    ["RESTORABLE",null,null],
    ...Object.getOwnPropertyNames(Object.prototype).map(status=>[status,null,null]),
  ];
  const rows=cases.map(([restore_status],index)=>row({id:"restore-status-"+index,restore_status}));
  let calls=0;
  const api={list:async()=>{calls++;return {status:"unavailable"};},
    payload:async()=>{calls++;return {status:"unavailable"};}};
  for(const view of ["table","timeline","cards"]){
    const html=renderToStaticMarkup(React.createElement(AuditListContent,{
      query:parseAuditListQuery("?view="+view),
      state:{status:"ok",data:{...sample,rows}},api,
    }));
    const dom=new JSDOM(html);
    try{
      const document=dom.window.document;
      if(view==="table"){
        assert.ok([...document.querySelectorAll("thead th")].some(th=>th.textContent==="復元"));
      }
      assert.equal(document.querySelector('select[name="restore_status"]').options.length,7);
      cases.forEach(([,label,tone],index)=>{
        const link=document.querySelector('a[href="/admin/audit/restore-status-'+index+'"]');
        assert.ok(link,view+" detail link "+index);
        const item=link.closest(view==="table"?"tr":"li");
        assert.ok(item,view+" row "+index);
        const badges=view==="table"
          ? [...item.children[2].querySelectorAll(".fn-badge"),...item.children[4].querySelectorAll(".fn-badge")]
          : view==="timeline"
            ? [...(item.querySelector(".fn-audit-timeline-meta")?.querySelectorAll(".fn-badge")??[])]
            : [...(item.querySelector(".fn-audit-card-meta")?.querySelectorAll(".fn-badge")??[])];
        assert.deepEqual(badges.map(badge=>badge.textContent),label===null?["UPDATE"]:["UPDATE",label],view+" status "+cases[index][0]);
        if(tone!==null)assert.ok(badges[1].classList.contains("fn-badge-"+tone));
      });
    }finally{dom.window.close();}
  }
  assert.equal(calls,0,"rendering status must not fetch payloads or list data");
});

test("MIG-0733 U01: list diff summaries match CURRENT across table, timeline and cards",()=>{
  const rows=[
    row({id:"update-many",operation:"UPDATE",changed_keys_json:'["zeta","alpha","beta","gamma","delta","epsilon","theta"]',
      payload:{before:12,after:14,inverse:null}}),
    row({id:"update-empty",operation:"UPDATE",changed_keys_json:null,payload:{before:8,after:8,inverse:null}}),
    row({id:"update-null",operation:"UPDATE",changed_keys_json:'["title"]',payload:{before:null,after:null,inverse:null}}),
    row({id:"create-summary",operation:"CREATE",changed_keys_json:'["title"]',payload:{before:null,after:12,inverse:null}}),
    row({id:"delete-summary",operation:"DELETE",changed_keys_json:'["title"]',payload:{before:12,after:null,inverse:null}}),
    row({id:"restore-summary",operation:"RESTORE",context:"手動復元",changed_keys_json:'["title"]',
      payload:{before:12,after:12,inverse:null}}),
    row({id:"system-summary",operation:"SYSTEM",context:null,changed_keys_json:'["title"]',
      payload:{before:12,after:12,inverse:null}}),
  ];
  let payloadCalls=0;
  const api={list:async()=>({status:"unavailable"}),payload:async()=>{payloadCalls++;return {status:"unavailable"};}};
  for(const view of ["table","timeline","cards"]){
    const html=renderToStaticMarkup(React.createElement(AuditListContent,{
      query:parseAuditListQuery("?view="+view),
      state:{status:"ok",data:{...sample,rows}},api,
    }));
    const dom=new JSDOM(html);
    try{
      const document=dom.window.document;
      if(view==="table"){
        assert.deepEqual([...document.querySelectorAll("thead th")].map(th=>th.textContent),
          ["日時","テーブル","操作","対象 ID","復元","実行者","変更差分サマリ"]);
      }
      const itemFor=(id)=>{
        const link=document.querySelector('a[href="/admin/audit/'+id+'"]');
        assert.ok(link,view+" missing detail link "+id);
        const item=link.closest(view==="table"?"tr":"li");
        assert.ok(item,view+" missing row "+id);
        return item;
      };
      const changed=itemFor("update-many");
      assert.match(changed.textContent,/7 キー変更/);
      assert.match(changed.textContent,/alpha, beta, delta, epsilon, gamma, theta ほか 1 件/);
      assert.equal(changed.querySelectorAll("button").length,1,view+" changed UPDATE exposes one lazy diff");
      for(const id of ["update-empty","update-null"]){
        const item=itemFor(id);
        assert.match(item.textContent,/変更なし/,view+" "+id);
        assert.doesNotMatch(item.textContent,/0 キー変更/);
        assert.equal(item.querySelectorAll("button").length,0,view+" "+id+" has no diff button");
      }
      for(const [id,label] of [["create-summary","新規作成"],["delete-summary","削除"],
        ["restore-summary","手動復元"],["system-summary","SYSTEM"]]){
        const item=itemFor(id);
        assert.ok(item.textContent.includes(label),view+" "+id+" summary");
        assert.equal(item.querySelectorAll("button").length,0,view+" "+id+" has no diff button");
      }
    }finally{dom.window.close();}
  }
  assert.equal(payloadCalls,0,"rendering summaries never fetches payload bodies");
});


test("MIG-0733 U01: selected diffSummary is authoritative across table, timeline and cards", () => {
  const rows = [
    row({ id: "summary-known", changed_keys_json: '["legacy-wrong"]',
      diffSummary: { status: "known", count: 7, keys: ["alpha", "beta", "delta", "epsilon", "gamma", "theta"] },
      payload: { before: 12, after: 14, inverse: null } }),
    row({ id: "summary-empty", changed_keys_json: '["legacy-wrong"]',
      diffSummary: { status: "known", count: 0, keys: [] },
      payload: { before: 12, after: 14, inverse: null } }),
    row({ id: "summary-unavailable", changed_keys_json: '["legacy-wrong"]',
      diffSummary: { status: "unavailable" },
      payload: { before: 12, after: 14, inverse: null } }),
  ];
  const api = { list: async () => ({ status: "unavailable" }), payload: async () => ({ status: "unavailable" }) };
  for (const view of ["table", "timeline", "cards"]) {
    const html = renderToStaticMarkup(React.createElement(AuditListContent, {
      query: parseAuditListQuery("?view=" + view),
      state: { status: "ok", data: { ...sample, rows } },
      api,
    }));
    const dom = new JSDOM(html);
    try {
      const document = dom.window.document;
      const itemFor = id => {
        const link = document.querySelector('a[href="/admin/audit/' + id + '"]');
        assert.ok(link, view + " missing detail link " + id);
        return link.closest(view === "table" ? "tr" : "li");
      };
      const known = itemFor("summary-known");
      assert.match(known.textContent, /7 キー変更/);
      assert.match(known.textContent, /alpha, beta, delta, epsilon, gamma, theta ほか 1 件/);
      assert.doesNotMatch(known.textContent, /legacy-wrong/);
      assert.equal(known.querySelectorAll("button").length, 1);

      const empty = itemFor("summary-empty");
      assert.match(empty.textContent, /変更なし/);
      assert.doesNotMatch(empty.textContent, /legacy-wrong|0 キー変更/);
      assert.equal(empty.querySelectorAll("button").length, 0);

      const unavailable = itemFor("summary-unavailable");
      assert.match(unavailable.textContent, /差分サマリ利用不可/);
      assert.doesNotMatch(unavailable.textContent, /legacy-wrong|変更なし|1 キー変更/);
      assert.equal(unavailable.querySelectorAll("button").length, 1,
        "explicit unavailable summary may still offer the independent lazy payload detail");
    } finally {
      dom.window.close();
    }
  }
});

test("MIG-0733 U01: card view matches CURRENT list structure and metadata order",()=>{
  const rows=[row({id:"card-one",operation:"UPDATE",restore_status:"restorable",
    changed_keys_json:'["title"]',payload:{before:1,after:2,inverse:null}})];
  const operators=[{id:"op1",name:"CARD_ACTOR",active_x_user_id:"card-x",x_name:null}];
  const api={list:async()=>({status:"unavailable"}),payload:async()=>({status:"unavailable"})};
  const html=renderToStaticMarkup(React.createElement(AuditListContent,{
    query:parseAuditListQuery("?view=cards"),
    state:{status:"ok",data:{...sample,rows,operators}},api,
  }));
  const dom=new JSDOM(html);
  try{
    const card=dom.window.document.querySelector("ul > li");
    assert.ok(card);
    assert.equal(card.tagName,"LI");
    assert.equal(card.parentElement.tagName,"UL");
    assert.equal(card.querySelectorAll("article").length,0);
    const meta=card.querySelector(".fn-audit-card-meta");
    assert.ok(meta);
    assert.equal(meta.children[0].textContent,"UPDATE");
    assert.equal(meta.children[1].textContent,"復元可能");
    assert.equal(meta.children[2].getAttribute("href"),"/admin/audit/card-one");
    assert.ok(meta.children[3].textContent.length>0);
    assert.match(card.children[1].textContent,/videos/);
    assert.match(card.children[1].textContent,/v1/);
    assert.match(card.children[2].textContent,/実行者:/);
    assert.match(card.children[2].textContent,/CARD_ACTOR/);
    assert.match(card.children[3].textContent,/1 キー変更/);
  }finally{dom.window.close();}
});

test("MIG-0733 U01: timeline groups rows by CURRENT JST calendar day",()=>{
  const rows=[
    row({id:"jst-jan-02",created_at:Math.floor(Date.parse("2026-01-01T15:00:00Z")/1000)}),
    row({id:"jst-jan-01",created_at:Math.floor(Date.parse("2026-01-01T14:59:59Z")/1000)}),
  ];
  const api={list:async()=>({status:"unavailable"}),payload:async()=>({status:"unavailable"})};
  const html=renderToStaticMarkup(React.createElement(AuditListContent,{
    query:parseAuditListQuery("?view=timeline"),
    state:{status:"ok",data:{...sample,rows}},api,
  }));
  const dom=new JSDOM(html);
  try{
    const sections=[...dom.window.document.querySelectorAll(".fn-timeline > section")];
    assert.deepEqual(sections.map(section=>section.querySelector("h3")?.textContent),
      ["2026-01-02","2026-01-01"]);
    assert.deepEqual(sections.map(section=>section.querySelectorAll("li").length),[1,1]);
    assert.ok(sections[0].querySelector('a[href="/admin/audit/jst-jan-02"]'));
    assert.ok(sections[1].querySelector('a[href="/admin/audit/jst-jan-01"]'));
  }finally{dom.window.close();}
});

test("MIG-0733 U01: actor X ID fallback matches CURRENT snapshot then live join",()=>{
  const operators=[{id:"actor-1",name:"Live operator",active_x_user_id:"live-x-id",x_name:null}];
  const rows=[
    row({id:"actor-snapshot",actor_user_id:"actor-1",actor_x_user_id:"row-x-id",
      actor_snapshot_json:'{"x_user_id":"snapshot-x-id"}'}),
    row({id:"actor-live",actor_user_id:"actor-1",actor_x_user_id:"row-x-id",
      actor_snapshot_json:null}),
  ];
  const html=renderToStaticMarkup(React.createElement(AuditListContent,{
    query:parseAuditListQuery("?view=cards"),
    state:{status:"ok",data:{...sample,rows,operators}},
    api:{list:async()=>({status:"unavailable"}),payload:async()=>({status:"unavailable"})},
  }));
  assert.match(html,/@snapshot-x-id/);
  assert.match(html,/@live-x-id/);
  assert.doesNotMatch(html,/@row-x-id/);
});

test("MIG-0733 U01: no payload GET before clicking the diff; close aborts in-flight reads",async()=>{
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit"});
  const previous={};
  for(const k of ["window","document","navigator","HTMLElement","Node","MouseEvent"]){
    previous[k]=Object.getOwnPropertyDescriptor(globalThis,k);
    Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:dom.window[k]});
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  const target=document.createElement("div");document.body.append(target);
  const root=createRoot(target);const pending=[];
  const api={
    list:async()=>({status:"ok",data:sample}),
    payload:async(_id,field,signal)=>new Promise(resolve=>{pending.push({field,signal,resolve});}),
  };
  try{
    await React.act(async()=>root.render(React.createElement(AuditListContent,{
      query:parseAuditListQuery(""),state:{status:"ok",data:sample},api,
    })));
    assert.equal(pending.length,0,"rendering the list never loads full audit payload");
    const button=[...target.querySelectorAll("button")].find(x=>x.textContent==="差分");
    await React.act(async()=>button.click());
    assert.equal(pending.length,2);
    assert.ok(pending.every(x=>!x.signal.aborted));
    const close=[...target.querySelectorAll("button")].find(x=>x.textContent==="閉じる");
    await React.act(async()=>close.click());
    assert.ok(pending.every(x=>x.signal.aborted));
  }finally{
    await React.act(async()=>root.unmount());target.remove();
    for(const k of Object.keys(previous)){
      if(previous[k]===undefined)delete globalThis[k];else Object.defineProperty(globalThis,k,previous[k]);
    }
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    dom.window.close();
  }
});

test("MIG-0733 U01: open list diff pins row/API/opening and payload lengths before rendering",async()=>{
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","Node","MouseEvent"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root,target;
  try{
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    target=document.createElement("div");document.body.append(target);root=createRoot(target);
    const pending=[],frames=[];
    const makeApi=()=>({payload:async(id,field,signal,expected)=>new Promise(resolve=>pending.push({id,field,signal,expected,resolve}))});
    const firstApi=makeApi(),secondApi=makeApi();
    const first={...sample,rows:[row({target_id:"target-first",payload:{before:7,after:null,inverse:null}})]};
    const second={...sample,rows:[row({target_id:"target-second",payload:{before:7,after:0,inverse:null}})]};
    function Probe({data,api}){
      React.useLayoutEffect(()=>{frames.push(target.textContent);});
      return React.createElement(AuditListContent,{query:parseAuditListQuery(""),state:{status:"ok",data},api});
    }
    const render=async(data,api)=>React.act(async()=>root.render(React.createElement(Probe,{data,api})));
    const click=async(label)=>React.act(async()=>[...target.querySelectorAll("button")].find(x=>x.textContent===label).click());
    const finish=async(index,data)=>React.act(async()=>pending[index].resolve({status:"ok",data}));
    await render(first,firstApi);
    assert.equal(pending.length,0);
    await click("差分");
    assert.equal(pending.length,1,"SQL NULL is not fetched");
    assert.equal(pending[0].expected,7);
    await finish(0,'"first"');
    assert.match(target.textContent,/"first"/);
    const raw=target.querySelector('details');
    assert.ok(raw,"CURRENT exposes raw JSON through native disclosure");
    assert.equal(raw.open,false,"full JSON is collapsed initially");
    assert.equal(raw.querySelector('summary').textContent,"JSON全文を表示");
    const rawFields=[...raw.querySelectorAll('pre')];
    assert.deepEqual(rawFields.map(pre=>pre.textContent),['"first"','(null)']);
    for(const pre of rawFields){
      assert.equal(pre.style.maxHeight,"260px");
      assert.equal(pre.style.overflow,"auto");
      assert.equal(pre.style.whiteSpace,"pre-wrap");
      assert.equal(pre.style.wordBreak,"break-all");
    }
    raw.querySelector('summary').click();
    assert.equal(raw.open,true);
    assert.equal(pending.length,1,"raw disclosure does not fetch additional payload");
    frames.length=0;
    await render(second,firstApi);
    assert.equal(pending.length,3);
    assert.ok(pending[0].signal.aborted);
    assert.deepEqual(pending.slice(1,3).map(x=>[x.field,x.expected]),[["before",7],["after",0]]);
    assert.ok(frames.length>0);
    for(const frame of frames)assert.doesNotMatch(frame,/"first"/);
    assert.match(target.textContent,/差分を読み込み中/);
    await finish(1,'"other"');await finish(2,"");
    assert.match(target.textContent,/"other"/);
    const nextRaw=target.querySelector('details');
    assert.ok(nextRaw);
    assert.equal(nextRaw.open,false,"a new receipt resets raw disclosure");
    assert.deepEqual([...nextRaw.querySelectorAll('pre')].map(pre=>pre.textContent),['"other"',""]);
    frames.length=0;
    await render(second,secondApi);
    assert.equal(pending.length,5);
    assert.ok(pending[1].signal.aborted&&pending[2].signal.aborted);
    for(const frame of frames)assert.doesNotMatch(frame,/"other"/);
    await finish(3,null);await finish(4,"");
    assert.match(target.textContent,/差分の取得に失敗しました/);
    assert.doesNotMatch(target.textContent,/"other"/);
    assert.equal(target.querySelector('details'),null,"failed receipts never expose stale raw JSON");
    await click("閉じる");await click("差分");
    assert.equal(pending.length,7);
    assert.match(target.textContent,/差分を読み込み中/);
    await click("閉じる");await click("差分");
    assert.equal(pending.length,9);
    assert.ok(pending[5].signal.aborted&&pending[6].signal.aborted);
    await finish(5,'"stale"');await finish(6,"");
    assert.doesNotMatch(target.textContent,/"stale"/);
    assert.match(target.textContent,/差分を読み込み中/);
    await finish(7,'"fresh"');await finish(8,"");
    assert.match(target.textContent,/"fresh"/);
    assert.ok(pending.every(x=>x.id==="aud-1"));
  }finally{
    if(root)await React.act(async()=>root.unmount());
    target?.remove();
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

const settingsFixture={
  normal_retention_days:30,restorable_retention_days:90,long_audit_retention_days:365,
  max_payload_bytes:120000,compact_after_days:7,
};
const detailFixture=(()=>{
  const {payload,...base}=row({restore_status:"restorable"});
  return {row:base,payload,prev:{id:"aud-0",created_at:1735603200},
    next:{id:"aud-2",created_at:1735776000}};
})();
test("MIG-0733 U02/U03: detail, restore run and audit settings endpoints use validated read contracts",async()=>{
  const calls=[];
  const api=createAdminAuditApi(async (url,init)=>{
    calls.push({url,init});
    const body=url==="/api/admin-read/audit/aud-1"?detailFixture
      :url==="/api/admin-read/audit/restore"?{runs:[{id:"run1",audit_log_id:"aud-1",
        status:"success",executed_at:1735776000,executed_by_user_id:"admin",reason:"repair",
        error_message:null,log:{table_name:"videos",target_id:"v1"}}]}
      :url==="/api/admin-read/audit-settings"?{settings:settingsFixture}:null;
    return new Response(JSON.stringify(body),{status:200});
  });
  assert.equal((await api.detail("aud-1")).status,"ok");
  assert.equal((await api.runs()).status,"ok");
  assert.equal((await api.settings()).status,"ok");
  assert.deepEqual(calls.map(x=>x.url),[
    "/api/admin-read/audit/aud-1","/api/admin-read/audit/restore",
    "/api/admin-read/audit-settings"]);
  assert.ok(calls.every(x=>x.init.cache==="no-store"&&x.init.credentials==="same-origin"));
  const invalid=createAdminAuditApi(async()=>new Response(JSON.stringify({rows:[]}),{status:200}));
  assert.equal((await invalid.detail("a")).status,"unavailable");
  assert.equal((await invalid.settings()).status,"unavailable");

  // Restore history is a bounded SQL result, not an arbitrary client slice.
  const makeRun = (index, executed_at = 1735776000 - index) => ({
    id: "run-" + index, audit_log_id: "aud-1", status: "success",
    executed_at, executed_by_user_id: "admin", reason: "repair",
    error_message: null, log: index % 2 ? null : { table_name: "videos", target_id: "v1" },
  });
  const full = Array.from({ length: 50 }, (_, i) => makeRun(i));
  const readHistory = async (runs, expected) => {
    const signal = new AbortController().signal;
    let reads = 0;
    const api = createAdminAuditApi(async (url, init) => {
      reads += 1;
      assert.equal(url, "/api/admin-read/audit/restore");
      assert.equal(init.cache, "no-store");
      assert.equal(init.credentials, "same-origin");
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(init.signal.aborted, false);
      return new Response(JSON.stringify({ runs }), { status: 200 });
    });
    assert.deepEqual(await api.runs(signal),
      expected === "ok" ? { status: "ok", data: { runs } } : { status: "unavailable" });
    assert.equal(reads, 1);
  };
  await readHistory([], "ok");
  await readHistory(full, "ok");
  await readHistory([makeRun(9, 10), makeRun(1, 10), makeRun(5, 10)], "ok");
  await readHistory([makeRun(0, -1), makeRun(1, -2)], "ok");
  await readHistory([...full, makeRun(50)], "unavailable");
  await readHistory([makeRun(0), makeRun(0, 1735775999)], "unavailable");
  await readHistory([makeRun(1), makeRun(0)], "unavailable");
  await readHistory([...full.slice(0, 48), full[49], full[48]], "unavailable");
});

test("MIG-0733 U02: audit detail must match the exact requested ID before payload reads", async () => {
  const read = (id, body) => createAdminAuditApi(async url => {
    assert.equal(url, "/api/admin-read/audit/" + encodeURIComponent(id));
    return new Response(JSON.stringify(body), { status: 200 });
  }).detail(id);
  assert.deepEqual(await read("aud-1", detailFixture), { status: "ok", data: detailFixture });
  assert.deepEqual(await read("another", detailFixture), { status: "unavailable" });
  assert.deepEqual(await read("aud-1", { ...detailFixture, row: { ...detailFixture.row, id: "" } }),
    { status: "unavailable" });
  const encoded = { ...detailFixture, row: { ...detailFixture.row, id: "audit/日本語" } };
  assert.deepEqual(await read(encoded.row.id, encoded), { status: "ok", data: encoded });
});


test("MIG-0733 U02: detail rejects impossible neighbor identity or order before exposing metadata", async () => {
  const at = detailFixture.row.created_at;
  const neighbor = (id, created_at = at) => ({ id, created_at });
  const cases = [
    [detailFixture, true],
    [{ ...detailFixture, prev: null, next: null }, true],
    [{ ...detailFixture, prev: neighbor("aud-0"), next: neighbor("aud-2") }, true],
    [{ ...detailFixture, prev: neighbor("aud-1", at - 1) }, false],
    [{ ...detailFixture, next: neighbor("aud-1", at + 1) }, false],
    [{ ...detailFixture, prev: neighbor("duplicate", at - 1), next: neighbor("duplicate", at + 1) }, false],
    [{ ...detailFixture, prev: neighbor("aud-0", at + 1) }, false],
    [{ ...detailFixture, next: neighbor("aud-2", at - 1) }, false],
    [{ ...detailFixture, prev: neighbor("aud-2") }, false],
    [{ ...detailFixture, next: neighbor("aud-0") }, false],
    // Legacy unaddressable IDs retain the existing presentation fallback.
    [{ ...detailFixture, prev: neighbor("", at - 1), next: neighbor("restore", at + 1) }, true],
    // Do not infer a SQLite binary comparison from decoded Unicode strings.
    [{ ...detailFixture, row: { ...detailFixture.row, id: "😀" },
      prev: neighbor("\uE000"), next: neighbor("日本語") }, true],
    [{ ...detailFixture, prev: neighbor("日本語"), next: neighbor("aud-2") }, true],
  ];
  for (const [fixture, accepted] of cases) {
    const id = fixture.row.id;
    let reads = 0;
    const api = createAdminAuditApi(async (url, init) => {
      reads++;
      assert.equal(url, "/api/admin-read/audit/" + encodeURIComponent(id));
      assert.equal(init.method, "GET");
      assert.equal(init.cache, "no-store");
      return new Response(JSON.stringify(fixture), { status: 200 });
    });
    assert.deepEqual(await api.detail(id), accepted
      ? { status: "ok", data: fixture } : { status: "unavailable" });
    assert.equal(reads, 1);
  }
});

test("MIG-0733 U01/U02/U03: unaddressable legacy audit IDs never become detail links or requests", async () => {
  const base = "https://flamenode.test";
  const routes = [
    {path:"/admin/audit",id:"list"},
    {path:"/admin/audit/restore",id:"restore"},
    {path:"/admin/audit/settings",id:"settings"},
    {path:"/admin/audit/:id",id:"detail"},
  ];
  const invalid = ["",".","..","restore","RESTORE","settings","Settings","legacy%2Fid","legacy%2fid","a\u0000b","a\nb","a\u007fb","\ud800","\udc00"];
  const valid = ["aud-1","audit/日本語","a?b#c","literal%2e","space here","😀","restore-1","a.b"];
  for (const id of valid) {
    const segment = auditDetailSegment(id);
    assert.equal(segment,encodeURIComponent(id),id);
    const url = new URL(auditDetailHref(id),base);
    const match = matchRoutes(routes,url.pathname)?.at(-1);
    assert.equal(match?.route.id,"detail",id);
    assert.equal(match?.params.id,id,id);
    const fixture = {...detailFixture,row:{...detailFixture.row,id}};
    const api = createAdminAuditApi(async url => {
      assert.equal(url,"/api/admin-read/audit/"+segment);
      return new Response(JSON.stringify(fixture),{status:200});
    });
    assert.equal((await api.detail(id)).status,"ok",id);
  }
  // Characterize the existing browser/router aliases, rather than silently
  // rewriting any legacy ID to the route or param it happens to reach.
  assert.equal(new URL("/admin/audit/.",base).pathname,"/admin/audit/");
  assert.equal(new URL("/admin/audit/..",base).pathname,"/admin/");
  assert.equal(matchRoutes(routes,"/admin/audit/RESTORE")?.at(-1)?.route.id,"restore");
  assert.notEqual(matchRoutes(routes,"/admin/audit/legacy%252Fid")?.at(-1)?.params.id,"legacy%2Fid");
  let calls=0;
  const api=createAdminAuditApi(async()=>{calls++;throw Error("unexpected network request");});
  for (const id of invalid) {
    assert.equal(auditDetailHref(id),null,JSON.stringify(id));
    assert.deepEqual(await api.detail(id),{status:"unavailable"});
    for (const field of ["before","after","inverse"]) {
      assert.deepEqual(await api.payload(id,field,undefined,8),{status:"unavailable"});
    }
    for (const view of ["table","timeline","cards"]) {
      const html=renderToStaticMarkup(React.createElement(AuditListContent,{
        query:parseAuditListQuery("?view="+view),
        state:{status:"ok",data:{...sample,rows:[row({id})]}},api,
      }));
      assert.match(html,/詳細表示不可/);
      assert.doesNotMatch(html,/aria-expanded="false"[^>]*>差分/);
    }
    const detail={...detailFixture,prev:{...detailFixture.prev,id},next:{...detailFixture.next,id}};
    const detailHtml=renderToStaticMarkup(React.createElement(AuditDetailContent,{
      id:"aud-1",state:{status:"ok",data:detail},api,
    }));
    assert.equal((detailHtml.match(/詳細表示不可/g)??[]).length,2);
    const runHtml=renderToStaticMarkup(React.createElement(AuditRestoreRunsContent,{
      state:{status:"ok",data:{runs:[{id:"run",audit_log_id:id,status:"success",
        executed_at:1735689600,executed_by_user_id:"admin",reason:"repair",
        error_message:null,log:null}]}},
    }));
    assert.match(runHtml,/詳細表示不可/);
  }
  assert.equal(calls,0);
});

test("MIG-0733 U02: mismatched detail payload receipt keeps mounted restore and diff unavailable", async () => {
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit/aud-1"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","Node","MouseEvent"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root,target;
  try{
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    for(const scenario of [
      {expected:1,actual:1,status:200,ok:true,diff:true,calls:1},
      {expected:0,actual:0,status:200,ok:true,diff:false,calls:1},
      {expected:0,actual:0,status:200,ok:true,diff:false,calls:3,rawOnly:true},
      {expected:1,actual:12001,status:200,ok:false,diff:false,calls:1},
      {expected:12001,actual:1,status:200,ok:false,diff:false,calls:1},
      {expected:1,actual:1,status:403,ok:false,diff:false,calls:1},
      {expected:1,actual:1,status:404,ok:false,diff:false,calls:1},
      {expected:1000001,actual:1,status:200,ok:false,diff:false,calls:0},
      {expected:null,actual:0,status:200,ok:true,diff:false,calls:0},
    ]){
      const calls=[];
      const expectedPayload=scenario.rawOnly
        ? {before:0,after:0,inverse:2}
        : {before:scenario.expected,after:null,inverse:null};
      const actualPayload=scenario.rawOnly
        ? {before:0,after:0,inverse:2}
        : {before:scenario.actual};
      const api=createAdminAuditApi(async(url,init)=>{
        calls.push(url);
        const path=new URL(url,"https://flamenode.test");
        const field=path.pathname.split("/").at(-1);
        assert.ok(["before","after","inverse"].includes(field));
        assert.equal(path.pathname,"/api/admin-read/audit/aud-1/payload/"+field);
        assert.equal(path.searchParams.get("offset"),"0");
        assert.equal(init.method,"GET");
        if(scenario.status!==200)return new Response(null,{status:scenario.status});
        const actual=actualPayload[field];
        const size=Math.min(10000,actual);
        const chunk=scenario.rawOnly&&field==="inverse"?"{}":"😀".repeat(size);
        return new Response(JSON.stringify({field,total:actual,offset:0,
          chunk,nextOffset:size<actual?size:null}),{status:200});
      });
      const state={status:"ok",data:{...detailFixture,payload:expectedPayload}};
      target=document.createElement("div");document.body.append(target);root=createRoot(target);
      await React.act(async()=>root.render(React.createElement(AuditDetailContent,{id:"aud-1",state,api,allowRestore:true})));
      assert.equal(calls.length,scenario.calls);
      const diff=[...target.querySelectorAll("button")].find(x=>x.textContent==="差分");
      assert.equal(Boolean(diff),scenario.diff);
      assert.equal(target.textContent.includes("JSONの取得に失敗しました"),!scenario.ok);
      assert.equal(target.textContent.includes("確認テキスト:"),scenario.ok);
      if(scenario.rawOnly){
        for(const field of ["before","after","inverse_patch_json"]){
          const raw=target.querySelector('section[aria-label="'+field+'"] pre');
          assert.ok(raw,field+" raw JSON panel");
          assert.equal(raw.style.maxHeight,"480px");
          assert.equal(raw.style.overflow,"auto");
          assert.equal(raw.style.whiteSpace,"pre-wrap");
          assert.equal(raw.style.wordBreak,"break-all");
        }
        assert.equal(target.querySelector('section[aria-label="before"] pre')?.textContent,"(null)");
        assert.equal(target.querySelector('section[aria-label="after"] pre')?.textContent,"(null)");
        assert.equal(target.querySelector('section[aria-label="inverse_patch_json"] pre')?.textContent,"{}");
      }
      if(scenario.diff){
        await React.act(async()=>diff.click());
        const rawDiff=[...target.querySelectorAll("details pre")];
        assert.equal(rawDiff.length,2);
        assert.equal(rawDiff[0].textContent,"😀");
        assert.equal(rawDiff[1].textContent,"(null)");
        for(const raw of rawDiff){
          assert.equal(raw.style.maxHeight,"260px");
          assert.equal(raw.style.overflow,"auto");
          assert.equal(raw.style.whiteSpace,"pre-wrap");
          assert.equal(raw.style.wordBreak,"break-all");
        }
      }
      if(!scenario.ok)assert.doesNotMatch(target.textContent,/😀/);
      await React.act(async()=>root.unmount());root=undefined;target.remove();target=undefined;
    }
  }finally{
    if(root)await React.act(async()=>root.unmount());
    target?.remove();
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});


test("MIG-0733 U01/U02: pinned final payload admission preserves exact code points and raw legacy bytes", async () => {
  const variants = [
    [null, "must not be read", true, 0],
    [0, "", true, 1], [1, "😀", true, 1], [2, "e\u0301", true, 1],
    [3, "a😀b", true, 1], [3, "{x}", true, 1],
    [0, null, false, 1], [0, "x", false, 1], [1, "", false, 1],
    [1, "ab", false, 1], [2, "😀", false, 1], [2, "a", false, 1],
    [2, null, false, 1], [2, {}, false, 1], [2, 12, false, 1],
    [2, ["a","b"], false, 1], [1, undefined, false, 1],
    [-1, "", false, 0], [0.5, "", false, 0], [NaN, "", false, 0],
    [1000001, "x", false, 0], [undefined, "", false, 0],
    ["2", "ab", false, 0],
    [1000000, "😀".repeat(1000000), true, 1],
    [1000000, "x".repeat(1000001), false, 1],
  ];
  for (const field of ["before","after","inverse"]) {
    for (const [expected, raw, accepted, expectedCalls] of variants) {
      const controller = new AbortController();
      let calls=0;
      const result=await readPinnedAuditPayload({payload:async(id,gotField,signal,total)=>{
        calls++;
        assert.equal(id,"aud-1");assert.equal(gotField,field);
        assert.equal(signal,controller.signal);assert.equal(total,expected);
        return {status:"ok",data:raw};
      }},"aud-1",field,expected,controller.signal);
      assert.equal(calls,expectedCalls);
      assert.deepEqual(result,accepted?{status:"ok",data:expected===null?null:raw}:{status:"unavailable"});
    }
    for (const status of ["anonymous","forbidden","notFound","unsupported","unavailable"]) {
      const result=await readPinnedAuditPayload({payload:async()=>({status})},"aud-1",field,2,new AbortController().signal);
      assert.deepEqual(result,{status});
    }
    const controller=new AbortController();
    let calls=0;
    const api={payload:async()=>{calls++;controller.abort();return {status:"ok",data:"{}"};}};
    assert.deepEqual(await readPinnedAuditPayload(api,"aud-1",field,2,controller.signal),{status:"unavailable"});
    assert.deepEqual(await readPinnedAuditPayload(api,"aud-1",field,2,controller.signal),{status:"unavailable"});
    assert.equal(calls,1);
    assert.deepEqual(await readPinnedAuditPayload({payload:async()=>{throw Error("private");}},
      "aud-1",field,2,new AbortController().signal),{status:"unavailable"});
  }
});

test("MIG-0733 U01/U02: direct list diff and detail reject wrong final length without exposing stale payload or restore", async () => {
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit/aud-1"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","Node","MouseEvent"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root,target;
  try{
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    for(const surface of ["list","detail"]){
      for(const field of surface==="list"?["before","after"]:["before","after","inverse"]){
        for(const raw of ["😀","PRIVATE_PAYLOAD_TOO_LONG",null]){
          let calls=[];
          const bad={payload:async(id,f,signal,expected)=>{
            calls.push([id,f,expected]);
            return {status:"ok",data:raw};
          }};
          const good={payload:async(id,f,signal,expected)=>{
            calls.push([id,f,expected]);
            return {status:"ok",data:"{}"};
          }};
          const payload={before:null,after:null,inverse:null,[field]:2};
          const data={...detailFixture,payload};
          const listRow=row({payload});
          const render=api=>React.act(async()=>root.render(surface==="list"
            ?React.createElement(AuditDiff,{row:listRow,api})
            :React.createElement(AuditDetailContent,{id:"aud-1",state:{status:"ok",data},api,allowRestore:true})));
          target=document.createElement("div");document.body.append(target);root=createRoot(target);
          await render(bad);
          if(surface==="list")await React.act(async()=>target.querySelector("button").click());
          assert.deepEqual(calls,[["aud-1",field,2]]);
          assert.match(target.textContent,/差分の取得に失敗しました|JSONの取得に失敗しました/);
          assert.doesNotMatch(target.textContent,/PRIVATE_PAYLOAD_TOO_LONG|😀|確認テキスト:/);
          assert.equal(target.querySelector("pre"),null);
          await render(good);
          assert.deepEqual(calls,[["aud-1",field,2],["aud-1",field,2]]);
          assert.doesNotMatch(target.textContent,/取得に失敗しました|PRIVATE_PAYLOAD_TOO_LONG/);
          assert.ok([...target.querySelectorAll("pre")].some(pre=>pre.textContent==="{}"));
          if(surface==="detail")assert.match(target.textContent,/確認テキスト:/);
          await React.act(async()=>root.unmount());root=undefined;target.remove();target=undefined;
        }
      }
    }
  }finally{
    if(root)await React.act(async()=>root.unmount());
    target?.remove();
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 U02: committed detail frames never mix payload receipts across metadata or API changes", async () => {
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit/aud-1"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","Node","MouseEvent"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root,target;
  try{
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    target=document.createElement("div");document.body.append(target);root=createRoot(target);
    const pending=[],frames=[];
    const makeApi=()=>({payload:async(id,field,signal,expected)=>new Promise(resolve=>pending.push({id,field,signal,expected,resolve}))});
    const firstApi=makeApi(),secondApi=makeApi();
    const makeDetail=targetId=>({...detailFixture,row:{...detailFixture.row,target_id:targetId},payload:{before:7,after:null,inverse:null}});
    const first=makeDetail("target-first"),second=makeDetail("target-second");
    function Probe({detail,api}){
      React.useLayoutEffect(()=>{frames.push(target.textContent);});
      return React.createElement(AuditDetailContent,{id:detail.row.id,state:{status:"ok",data:detail},api,allowRestore:true});
    }
    const render=async(detail,api)=>React.act(async()=>root.render(React.createElement(Probe,{detail,api})));
    const finish=async(index,data)=>React.act(async()=>pending[index].resolve({status:"ok",data}));
    await render(first,firstApi);
    assert.equal(pending.length,1);
    await finish(0,'"first"');
    assert.match(target.textContent,/first/);
    assert.match(target.textContent,/確認テキスト:/);
    frames.length=0;
    await render(second,firstApi);
    assert.equal(pending.length,2);
    assert.ok(pending[0].signal.aborted);
    assert.ok(frames.length>0);
    for(const frame of frames){
      assert.match(frame,/target-second/);
      assert.doesNotMatch(frame,/"first"|確認テキスト:/);
    }
    assert.match(target.textContent,/変更履歴を読み込み中/);
    await finish(1,'"other"');
    assert.match(target.textContent,/"other"/);
    assert.match(target.textContent,/確認テキスト:/);
    frames.length=0;
    await render(second,secondApi);
    assert.equal(pending.length,3);
    assert.ok(pending[1].signal.aborted);
    for(const frame of frames){
      assert.doesNotMatch(frame,/"other"|確認テキスト:/);
    }
    assert.match(target.textContent,/変更履歴を読み込み中/);
    await finish(2,'"third"');
    assert.match(target.textContent,/"third"/);
    assert.match(target.textContent,/確認テキスト:/);
    assert.ok(pending.every(x=>x.id==="aud-1"&&x.field==="before"&&x.expected===7));
  }finally{
    if(root)await React.act(async()=>root.unmount());
    target?.remove();
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 T04: restore confirmation mismatch never sends a request; exact JSON key parity",async()=>{
  let count=0, last;
  const api=createAdminAuditApi(async(url,init)=>{
    count++;last={url,init};
    return new Response(JSON.stringify({ok:true,restore_run_id:"run1"}),{status:200,headers:{"content-type":"application/json"}});
  });
  for(const wrong of ["", "RESTORE other", "RESTORE aud-1 "]) {
    const result=await api.restore("aud-1","fix",wrong,false);
    assert.equal(result.status,"ok");assert.equal(result.data.ok,false);
  }
  assert.equal((await api.restore("aud-1"," ","RESTORE aud-1",false)).data.ok,false);
  assert.equal(count,0);
  const result=await api.restore("aud-1","fix","RESTORE aud-1",true);
  assert.equal(result.status,"ok");assert.equal(result.data.restore_run_id,"run1");
  assert.equal(count,1);assert.equal(last.url,"/api/admin/audit/restore");
  assert.deepEqual(JSON.parse(last.init.body),{
    audit_id:"aud-1",reason:"fix",confirm_text:"RESTORE aud-1",force_overwrite:"1",
  });
  assert.equal(last.init.credentials,"same-origin");
});

test("MIG-0733 U02: dry run body retains exact action field keys and rejects blank reason",async()=>{
  const requests=[];
  const api=createAdminAuditApi(async(url,init)=>{
    requests.push({url,body:JSON.parse(init.body)});
    return new Response(JSON.stringify({ok:true,diff:{current:null,target:null,conflicts:["title"]}}),{status:200,headers:{"content-type":"application/json"}});
  });
  assert.equal((await api.dryRun("a"," ")).data.ok,false);
  assert.equal(requests.length,0);
  const result=await api.dryRun("a","reason");
  assert.equal(result.status,"ok");assert.equal(result.data.diff.conflicts[0],"title");
  assert.deepEqual(requests,[{url:"/api/admin/audit/dry-run",body:{audit_id:"a",reason:"reason"}}]);
});

test("MIG-0733 U02: dry-run validates nested diff without changing valid error envelopes",async()=>{
  const diff={current:null,target:{title:"新"},conflicts:["title"]};
  const malformed=[null,[],"bad",false,1,{},
    {target:null,conflicts:[]},{current:null,conflicts:[]},{current:null,target:null},
    {...diff,current:[]},{...diff,current:1},{...diff,current:"bad"},{...diff,current:false},
    {...diff,target:[]},{...diff,target:1},{...diff,target:"bad"},{...diff,target:false},
    {...diff,conflicts:null},{...diff,conflicts:"title"},{...diff,conflicts:{}},
    {...diff,conflicts:false},{...diff,conflicts:["title",1]},{...diff,conflicts:[null]}];
  const read=(body,status=200)=>createAdminAuditApi(async()=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}}))
    .dryRun("aud-1","reason");
  for(const bad of malformed)for(const ok of [true,false]){
    assert.deepEqual(await read({ok,message:"result",diff:bad}),{status:"unavailable"});
  }
  assert.deepEqual(await read({ok:true}),{status:"unavailable"});
  for(const body of [{ok:false,message:"error"},{ok:true,diff},
    {ok:false,message:"conflict",diff},{ok:true,diff:{current:{nested:[1,null]},target:null,conflicts:[]}},
    {ok:true,diff:{current:JSON.parse('{"__proto__":1}'),target:{},conflicts:["", "constructor"]}}]){
    assert.deepEqual(await read(body),{status:"ok",data:body});
  }
  const conflict={ok:false,message:"conflict",diff};
  assert.deepEqual(await read(conflict,409),{status:"ok",data:conflict});
  assert.deepEqual(await read({ok:false,message:"denied"},403),{status:"ok",data:{ok:false,message:"denied"}});
  assert.deepEqual(await read({ok:false,diff:null},409),{status:"unavailable"});
  assert.deepEqual(await read({ok:true,diff},503),{status:"unavailable"});
  assert.deepEqual(await read({ok:true,diff:null},401),{status:"anonymous"});
  assert.deepEqual(await read({ok:false,message:42}),{status:"unavailable"});
});

test("MIG-0733 U04: restore validates final producer receipts and known domain outcomes",async()=>{
  const diff={current:null,target:{title:"new"},conflicts:["title"]};
  const invalidDiff=[null,[],"bad",false,1,{},
    {target:null,conflicts:[]},{current:null,conflicts:[]},{current:null,target:null},
    {...diff,current:[]},{...diff,current:1},{...diff,current:"bad"},{...diff,current:false},
    {...diff,target:[]},{...diff,target:1},{...diff,target:"bad"},{...diff,target:false},
    {...diff,conflicts:null},{...diff,conflicts:"title"},{...diff,conflicts:{}},
    {...diff,conflicts:false},{...diff,conflicts:["title",1]},{...diff,conflicts:[null]}];
  const read=(body,status=200)=>createAdminAuditApi(async()=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}}))
    .restore("aud-1","reason","RESTORE aud-1",false);
  for(const ok of [true,false]){
    for(const value of [null,0,true,[],{},"","  "]){
      assert.deepEqual(await read({ok,restore_run_id:value}),{status:"unavailable"});
    }
    for(const value of invalidDiff){
      assert.deepEqual(await read({ok,diff:value}),{status:"unavailable"});
    }
  }
  assert.deepEqual(await read({ok:true}),{status:"unavailable"});
  for(const body of [{ok:false,message:"error"},{ok:true,restore_run_id:"run-1"},
    {ok:false,restore_run_id:"failed-run",message:"conflict",diff},
    {ok:true,restore_run_id:"run-1",diff:{current:{nested:[1,null]},target:null,conflicts:[]}},
    {ok:true,restore_run_id:"run-1",diff:{current:JSON.parse('{"__proto__":1}'),target:{},conflicts:["", "constructor"]}}]){
    assert.deepEqual(await read(body),{status:"ok",data:body});
  }
  const conflict={ok:false,message:"conflict",restore_run_id:"failed-run",diff};
  assert.deepEqual(await read(conflict,409),{status:"ok",data:conflict});
  assert.deepEqual(await read({ok:false,message:"denied"},403),{status:"ok",data:{ok:false,message:"denied"}});
  assert.deepEqual(await read({ok:false,restore_run_id:0},409),{status:"unavailable"});
  assert.deepEqual(await read({ok:true,restore_run_id:"run-1"},503),{status:"unavailable"});
  assert.deepEqual(await read({ok:true,diff:null,restore_run_id:{}},401),{status:"anonymous"});
  assert.deepEqual(await read({ok:false,message:42}),{status:"unavailable"});
});

test("MIG-0733 U02: destructive restore receipts reject redirects and non-final status",async()=>{
  const body={ok:true,restore_run_id:"run-1"};
  const unknown={ok:false,message:"復元状態を確定できませんでした。監査ログを再取得してください。",restore_run_id:"failed-run"};
  for(const [meta,expected] of [
    [{status:200,ok:true},"ok"],[{status:200,ok:false},"unavailable"],
    [{status:202,ok:true},"unavailable"],[{status:204,ok:true},"unavailable"],
    [{status:307,ok:false},"unavailable"],[{status:308,ok:false},"unavailable"],
    [{status:200,ok:true,redirected:true},"unavailable"],
    [{status:200,ok:true,type:"opaque"},"unavailable"],
    [{status:401,ok:false,type:"opaqueredirect"},"unavailable"],
    [{status:403,ok:false,type:"error"},"unavailable"],
    [{status:401,ok:false},"anonymous"],[{status:401,ok:true},"unavailable"],
    [{status:500,ok:false},"unavailable"],[{status:0,ok:false},"unavailable"],
  ]){
    let calls=0,reads=0;
    const api=createAdminAuditApi(async(path,init)=>{
      calls++;assert.equal(path,"/api/admin/audit/restore");assert.equal(init.redirect,"error");
      return {...meta,headers:new Headers({"content-type":"application/json"}),json:async()=>{reads++;return body;}};
    });
    const actual=await api.restore("aud-1","reason","RESTORE aud-1",false);
    assert.equal(actual.status,expected);assert.equal(calls,1);assert.equal(reads,expected==="ok"?1:0);
    assert.equal(auditRestoreNeedsReadback(actual),expected!=="anonymous");
  }
  for(const [status,body,requires] of [
    [200,unknown,true],[200,{ok:true,restore_run_id:"run-1"},true],
    [200,{ok:false,message:"conflict",restore_run_id:"failed-run"},false],
    [409,{ok:false,message:"conflict"},false],[400,{ok:false,message:"invalid"},false],
    [403,{ok:false,message:"denied"},false],[413,{ok:false,message:"large"},false],
    [500,{ok:false,message:"failure"},true],[503,{ok:false,message:"failure"},true],
  ]){
    const actual=await createAdminAuditApi(async()=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}}))
      .restore("aud-1","reason","RESTORE aud-1",false);
    assert.equal(auditRestoreNeedsReadback(actual),requires);
    if(status===200)assert.deepEqual(actual,{status:"ok",data:body});
  }
});

test("MIG-0733 T05: non-restorable log never renders restore inputs or action",()=>{
  const api=createAdminAuditApi(async()=>{throw Error("unexpected fetch")});
  const base={auditId:"aud-1",api,unavailableMessage:null,reasonCode:null};
  const blocked=renderToStaticMarkup(React.createElement(AuditRestoreForm,{
    ...base,restoreStatus:"blocked",
  }));
  assert.match(blocked,/このログは復元できません/);
  assert.doesNotMatch(blocked,/確認テキスト:/);
  assert.doesNotMatch(blocked,/競合チェック実行/);
  const allowed=renderToStaticMarkup(React.createElement(AuditRestoreForm,{
    ...base,restoreStatus:"restorable",
  }));
  assert.match(allowed,/RESTORE aud-1/);
  assert.match(allowed,/disabled=""/);
  assert.match(allowed,/YouTube \/ Discord/);
});

test("MIG-0733 U02: detail page shows neighbor navigation, raw payload and gated restore state",()=>{
  const api=createAdminAuditApi(async()=>{throw Error("unexpected fetch")});
  const html=renderToStaticMarkup(React.createElement(AuditDetailContent,{
    id:"aud-1",api,state:{status:"ok",data:detailFixture},
  }));
  assert.match(html,/href="\/admin\/audit\/aud-0"/);
  assert.match(html,/href="\/admin\/audit\/aud-2"/);
  assert.match(html,/監査ログ aud-1/);
  const currentDate=formatUnix(detailFixture.row.created_at);
  assert.ok(html.includes(currentDate));
  assert.ok(!html.includes(currentDate+":00"),"detail timestamps use CURRENT minute precision");
  assert.match(html,/変更履歴を読み込み中/);
  assert.match(html,/復元操作は移行準備中/);
  assert.doesNotMatch(html,/確認テキスト:|リストア実行|競合チェック実行/);
  assert.doesNotMatch(html,/リストア実行/);
  assert.match(html,/同じ target_id を一覧表示/);
  for(const raw of ["{bad","null","false","0",'""']){
    const snapshotHtml=renderToStaticMarkup(React.createElement(AuditDetailContent,{
      id:"aud-1",api,state:{status:"ok",data:{...detailFixture,
        row:{...detailFixture.row,actor_snapshot_json:raw}}},
    }));
    assert.doesNotMatch(snapshotHtml,/実行者スナップショット \(当時\)/, "invalid/falsy CURRENT snapshot is omitted: "+raw);

  }
  const validSnapshot=renderToStaticMarkup(React.createElement(AuditDetailContent,{
    id:"aud-1",api,state:{status:"ok",data:{...detailFixture,
      row:{...detailFixture.row,actor_snapshot_json:JSON.stringify({discord_name:"captured-actor"})}}},
  }));
  assert.match(validSnapshot,/captured-actor/);
  const snapshotStyle=validSnapshot.match(/<pre style="([^"]*)"/)?.[1]??"";
  for(const rule of ["max-height:480px","overflow:auto","white-space:pre-wrap","word-break:break-all"]){
    assert.ok(snapshotStyle.split(";").includes(rule),"CURRENT actor snapshot raw JSON style: "+rule);
  }

  // The target history list must not mix same-ID audit entries from unrelated tables.
  assert.equal((html.match(/href="\/admin\/audit\?table=videos&amp;record=v1"/g)??[]).length,2);
  const bad=renderToStaticMarkup(React.createElement(AuditDetailContent,{
    id:"absent",api,state:{status:"notFound"},
  }));
  assert.match(bad,/監査ログが見つかりません/);
  const diff=renderToStaticMarkup(React.createElement(AuditDiffDetail,{
    before:'{"a":1}',after:'{"a":2}',
  }));
  assert.match(diff,/差分/);
  assert.doesNotMatch(diff,/inverse_patch_json/);
});

test("MIG-0733 U05: malformed changed-key snapshots render only string keys",()=>{
  const api=createAdminAuditApi(async()=>{throw Error("unexpected fetch");});
  const render=(changed_keys_json)=>renderToStaticMarkup(React.createElement(AuditDetailContent,{
    id:"aud-1",api,state:{status:"ok",data:{...detailFixture,
      row:{...detailFixture.row,changed_keys_json}}},
  }));
  const mixed=render(JSON.stringify(["title",42,null,{secret:"private"},"role"]));
  assert.ok(mixed.includes("変更されたキー (2)"));
  assert.ok(mixed.includes("<code>title</code>"));
  assert.ok(mixed.includes("<code>role</code>"));
  assert.ok(!mixed.includes("<code>42</code>"));
  assert.ok(!mixed.includes("private"));
  assert.ok(!mixed.includes("[object Object]"));
  for(const raw of ["{bad",JSON.stringify({key:"title"}),"null","false","0"]){
    assert.doesNotMatch(render(raw),/変更されたキー/,"non-array/malformed changed-key JSON is omitted");
  }
});

test("MIG-0733 U02: null and epoch-zero expiry omit metadata without a stray React zero",()=>{
  const api=createAdminAuditApi(async()=>{throw Error("unexpected fetch");});
  for(const expires_at of [null,0,-1,1,1735689600]){
    const html=renderToStaticMarkup(React.createElement(AuditDetailContent,{
      id:"aud-1",api,state:{status:"ok",data:{...detailFixture,
        row:{...detailFixture.row,expires_at}}},
    }));
    const window=new JSDOM(html).window;
    try{
      const info=window.document.querySelector('section[aria-label="基本情報"]');
      assert.ok(info);
      const labels=Array.from(info.querySelectorAll(".fn-text-muted-sm"));
      const expiry=labels.find(label=>label.textContent==="有効期限");
      assert.equal(Boolean(expiry),Boolean(expires_at),"CURRENT expiry presence: "+expires_at);
      if(expiry){
        assert.ok(expiry.parentElement.textContent.includes(formatUnix(expires_at)));
      }
      assert.ok(!Array.from(info.childNodes).some(node=>
        node.nodeType===3 && node.textContent.trim()==="0"),
        "zero must not be rendered as a bare metadata text node");
      assert.match(html,/復元操作は移行準備中/);
    }finally{window.close();}
  }
});

test("MIG-0733 U03: 50-run history shows status, audit target and error, empty state",()=>{
  const source={status:"ok",data:{runs:[{id:"r1",audit_log_id:"a1",status:"failed",
    executed_at:1735689600,executed_by_user_id:"u1",reason:"reason",error_message:"conflict",
    log:{table_name:"events",target_id:"e1"}}]}};
  const html=renderToStaticMarkup(React.createElement(AuditRestoreRunsContent,{state:source}));
  assert.match(html,/復元履歴/);assert.match(html,/href="\/admin\/audit\/a1"/);
  assert.match(html,/conflict/);assert.match(html,/events/);
  assert.ok(html.includes("white-space:nowrap"),"CURRENT keeps restore timestamps on one line");
  assert.ok(html.includes("font-family:monospace"),"CURRENT uses monospace for audit identifiers");
  assert.ok(html.includes("max-width:200px"),"CURRENT constrains the reason column");
  assert.ok(html.includes("word-break:break-word"),"CURRENT wraps long reasons");
  assert.ok(html.includes("color:var(--accent-danger)"),"CURRENT highlights restore errors");
  assert.ok(html.includes('href="/admin/audit">監査一覧'));
  assert.match(html, /<a(?=[^>]*href="\/admin\/audit\/restore")(?=[^>]*aria-current="page")[^>]*>復元履歴<\/a>/);
  assert.ok(html.includes('href="/admin/audit/settings">監査設定'));
  assert.ok(html.includes('<span class="fn-badge fn-badge-danger">failed</span>'));
  const boundaryRuns=Array.from({length:51},(_,i)=>({
    id:"r"+i,audit_log_id:"a"+i,status:i===0?"success":"failed",
    executed_at:1735689600+i,executed_by_user_id:"u"+i,reason:"reason-"+i,
    error_message:i===1?"err-1":null,
    log:i===0?null:{table_name:"events",target_id:"e"+i},
  }));
  const boundary=renderToStaticMarkup(React.createElement(AuditRestoreRunsContent,{
    state:{status:"ok",data:{runs:boundaryRuns}},
  }));
  assert.ok(boundary.includes('href="/admin/audit/a49"'),"50th restore run is visible");
  assert.ok(!boundary.includes('href="/admin/audit/a50"'),"51st restore run is excluded");
  assert.ok(boundary.includes('<span class="fn-badge fn-badge-accent">success</span>'));
  assert.ok(boundary.includes('<span class="fn-badge fn-badge-danger">failed</span>'));
  assert.match(boundary,/<td[^>]*>—<\/td>/,"missing audit-log relation uses CURRENT dash fallback");
  const empty=renderToStaticMarkup(React.createElement(AuditRestoreRunsContent,{
    state:{status:"ok",data:{runs:[]}},
  }));
  assert.match(empty,/復元履歴はまだありません/);
});

test("MIG-0733 U01/U02/U03: relative timestamps match CURRENT in list, detail and restore history",()=>{
  const originalNow=Date.now;
  const nowMs=Date.UTC(2026,10,30,12,0,0);
  Date.now=()=>nowMs;
  try{
    const at=Math.floor(nowMs/1000)-7200;
    const api=createAdminAuditApi(async()=>{throw Error("unexpected fetch");});
    for(const view of ["table","timeline","cards"]){
      const html=renderToStaticMarkup(React.createElement(AuditListContent,{
        query:parseAuditListQuery("?view="+view),
        state:{status:"ok",data:{...sample,rows:[row({created_at:at})]}},api,
      }));
      if(view==="timeline")assert.doesNotMatch(html,/2時間前/);
      else assert.match(html,/2時間前/);
    }
    const detail={...detailFixture,row:{...detailFixture.row,created_at:at,expires_at:at}};
    const detailHtml=renderToStaticMarkup(React.createElement(AuditDetailContent,{
      id:detail.row.id,state:{status:"ok",data:detail},api,
    }));
    assert.equal((detailHtml.match(/2時間前/g)??[]).length,2);
    const runHtml=renderToStaticMarkup(React.createElement(AuditRestoreRunsContent,{
      state:{status:"ok",data:{runs:[{id:"r-relative",audit_log_id:"aud-1",status:"success",
        executed_at:at,executed_by_user_id:"u1",reason:"reason",error_message:null,log:null}]}},
    }));
    assert.match(runHtml,/2時間前/);
  }finally{Date.now=originalNow;}
});

test("MIG-0733 U02/U03: out-of-range audit dates retain all read-only views and CURRENT fallback",async()=>{
  const outOfRange=[8640000000001,-8640000000001,Number.MAX_SAFE_INTEGER,-Number.MAX_SAFE_INTEGER];
  for(const at of outOfRange){
    const detail={...detailFixture,row:{...detailFixture.row,created_at:at,expires_at:at},
      prev:{...detailFixture.prev,created_at:at},next:{...detailFixture.next,created_at:at}};
    const list={...sample,rows:[row({created_at:at})]};
    const runs={runs:[{id:"r1",audit_log_id:"aud-1",status:"failed",
      executed_at:at,executed_by_user_id:"u1",reason:"date-boundary-control",error_message:null,log:null}]};
    const api=createAdminAuditApi(async(url)=>new Response(JSON.stringify(
      url==="/api/admin-read/audit/aud-1"?detail:url==="/api/admin-read/audit/restore"?runs:list
    ),{status:200}));
    for(const view of ["table","timeline","cards"]){
      const query=parseAuditListQuery("?view="+view);
      const state=await api.list(query);
      assert.equal(state.status,"ok");
      const html=renderToStaticMarkup(React.createElement(AuditListContent,{query,state,api}));
      assert.match(html,/aud-1/);
      assert.match(html,/href="\/admin\/audit\/aud-1"[^>]*>-<\/a>/,
        view+" invalid timestamp remains a linked CURRENT fallback");
      if(view==="timeline"){
        assert.doesNotMatch(html,/Invalid Date/);
        assert.match(html,/<h3[^>]*>-<\/h3>/);
      }
    }
    const detailState=await api.detail("aud-1");
    assert.equal(detailState.status,"ok");
    const detailHtml=renderToStaticMarkup(React.createElement(AuditDetailContent,{
      id:"aud-1",state:detailState,api,
    }));
    assert.match(detailHtml,/監査ログ aud-1/);
    const expectedRelative=at>Date.now()/1000?"今":`${Math.floor((Date.now()/1000-at)/31536000)}年前`;
    assert.ok(detailHtml.includes(`<p>- (${expectedRelative})</p>`));
    assert.match(detailHtml,/href="\/admin\/audit\/aud-0"/);
    assert.match(detailHtml,/href="\/admin\/audit\/aud-2"/);
    assert.equal((detailHtml.match(/\(-\)/g)??[]).length,2);
    assert.ok(detailHtml.includes(`<span>- (${expectedRelative})</span>`));
    assert.match(detailHtml,/復元操作は移行準備中/);
    const runState=await api.runs();
    assert.equal(runState.status,"ok");
    const runHtml=renderToStaticMarkup(React.createElement(AuditRestoreRunsContent,{state:runState}));
    assert.match(runHtml,/<time>-<\/time>/);
    assert.match(runHtml,/date-boundary-control/);
  }
});

test("MIG-0733 T06: shortening retention warns and saving requires five bounded integers",async()=>{
  const initial=settingsFixture;
  assert.equal(retentionShortened(initial,{...initial,normal_retention_days:7}),true);
  assert.equal(retentionShortened(initial,{...initial,max_payload_bytes:1000}),false);
  assert.equal(validAuditSettings(initial),true);
  assert.equal(validAuditSettings({...initial,max_payload_bytes:1}),false);
  assert.equal(validAuditSettings({...initial,normal_retention_days:0.5}),false);
  const api=createAdminAuditApi(async(url,init)=>{
    assert.equal(url,"/api/admin/audit/settings");
    assert.deepEqual(JSON.parse(init.body),initial);
    return new Response(JSON.stringify({ok:true}),{status:200,headers:{"content-type":"application/json"}});
  });
  assert.equal((await api.saveSettings(initial)).status,"ok");
  const html=renderToStaticMarkup(React.createElement(AuditSettingsContent,{
    state:{status:"ok",data:{settings:initial}},api,refresh:()=>{},
  }));
  assert.match(html,/通常ログ保持/);
  assert.ok(html.includes("<dt>コンパクト化</dt><dd>7 日後</dd>"),"compact-after read-only label and unit match CURRENT");
  assert.doesNotMatch(html,/normal_retention_days|restorable_retention_days|long_audit_retention_days|max_payload_bytes|compact_after_days/);
  const form=renderToStaticMarkup(React.createElement(AuditSettingsForm,{
    initial,api,onSaved:()=>{},
  }));
  assert.match(form,/設定を保存/);
  assert.doesNotMatch(form,/保持日数を短くすると/);
});

test("MIG-0733: diff displays field labels, added/removed/changed and malformed JSON",()=>{
  const compared=parseAuditChanges('{"title":"old","role":"admin","deleted":1}', '{"title":"new","role":"admin","created":2}');
  assert.equal(compared.valid,true);
  assert.deepEqual(compared.changes.map(x=>[x.key,x.kind]),[
    ["created","added"],["deleted","removed"],["title","changed"]]);
  assert.equal(compared.changes.at(-1).label,"作品タイトル");
  assert.equal(parseAuditChanges("{bad}","{}").valid,false);
  const html=renderToStaticMarkup(React.createElement(AuditDiffGrid,{
    before:'{"title":"old"}',after:'{"title":"new"}',
  }));
  assert.match(html,/作品タイトル/);assert.match(html,/変更/);
  assert.match(html,/old/);assert.match(html,/new/);
  assert.ok(html.includes('<code style="white-space:pre-wrap;word-break:break-all">old</code>'),"before diff values wrap like CURRENT");
  assert.ok(html.includes('<code style="white-space:pre-wrap;word-break:break-all">new</code>'),"after diff values wrap like CURRENT");
  const important=renderToStaticMarkup(React.createElement(AuditDiffGrid,{
    before:'{"visibility_status":"private"}',after:'{"visibility_status":"public"}',
  }));
  assert.match(important,/background:color-mix/,"important CURRENT keys retain their warning tint");
  assert.match(important,/<small style="[^"]*font-family:monospace[^"]*">visibility_status<\/small>/,
    "the canonical key is shown as a muted monospace secondary label");
});

test("MIG-0733 U02: detail JSON and diff affordances match CURRENT for empty and malformed payloads",()=>{
  assert.equal(formatAuditJson(null),"(null)");
  assert.equal(formatAuditJson(""),"(null)");
  assert.equal(formatAuditJson("{bad}"),"{bad}");
  const noChanges=renderToStaticMarkup(React.createElement(AuditDiffDetail,{
    before:"{}",after:"{}",inverse:null,changedKeys:[],
  }));
  assert.equal(noChanges,"","CURRENT hides the diff control when valid JSON has no changes");
  const bothNull=renderToStaticMarkup(React.createElement(AuditDiffDetail,{
    before:null,after:null,inverse:null,changedKeys:[],
  }));
  assert.equal(bothNull,"");
  const malformed=renderToStaticMarkup(React.createElement(AuditDiffDetail,{
    before:"{bad}",after:"{}",inverse:null,changedKeys:[],
  }));
  assert.match(malformed,/差分/,"malformed JSON retains the diagnostic affordance");
  const compactControl=renderToStaticMarkup(React.createElement(AuditDiffDetail,{
    before:'{"a":1}',after:'{"a":2}',
  }));
  assert.match(compactControl,/fn-btn fn-btn-ghost fn-btn-sm/,"diff control matches CURRENT compact button sizing");
  assert.match(compactControl,/height:22px/);
  const emptyInverse=renderToStaticMarkup(React.createElement(AuditDiffDetail,{
    before:'{"title":"old"}',after:'{"title":"new"}',inverse:"",changedKeys:["title"],
  }));
  assert.doesNotMatch(emptyInverse,/inverse_patch_json/,"CURRENT omits an empty inverse patch");
  const value="x".repeat(159)+"😀tail";
  const parsed=parseAuditChanges('{"title":""}',JSON.stringify({title:value}));
  assert.equal(parsed.valid,true);
  assert.equal(parsed.changes[0].after,"x".repeat(159)+"…",
    "truncation must not leave a dangling high surrogate");
});

test("MIG-0733 U02: restore status badge labels and classes match CURRENT",()=>{
  const api=createAdminAuditApi(async()=>{throw Error("unexpected fetch")});
  const cases=[
    ["restorable","復元可能","fn-badge fn-badge-accent"],
    ["restored","復元済み","fn-badge fn-badge-soft"],
    ["expired","期限切れ","fn-badge fn-badge-warning"],
    ["not_restorable","復元不可","fn-badge"],
    ["blocked","競合","fn-badge fn-badge-warning"],
    ["failed","失敗","fn-badge fn-badge-danger"],
    ["unknown","unknown","fn-badge fn-badge-soft"],
    ["constructor","constructor","fn-badge fn-badge-soft"],
    ["toString","toString","fn-badge fn-badge-soft"],
    ["__proto__","__proto__","fn-badge fn-badge-soft"],
  ];
  for(const [status,label,className] of cases){
    const data={...detailFixture,row:{...detailFixture.row,restore_status:status}};
    const html=renderToStaticMarkup(React.createElement(AuditDetailContent,{
      id:data.row.id,api,state:{status:"ok",data},
    }));
    assert.ok(html.includes('<span class="'+className+'">'+label+'</span>'),status);
  }
});

test("MIG-0733: legacy table/status and diff keys never resolve inherited object properties",()=>{
  const api=createAdminAuditApi(async()=>{throw Error("unexpected fetch")});
  const inherited=Object.getOwnPropertyNames(Object.prototype);
  for(const key of [...inherited,"unknown","toString ","__proto__ "]) {
    const data={...detailFixture,row:{...detailFixture.row,table_name:key,restore_status:key}};
    const html=renderToStaticMarkup(React.createElement(AuditDetailContent,{
      id:data.row.id,api,state:{status:"ok",data},
    }));
    assert.ok(html.includes(key),key);
    assert.doesNotMatch(html,/詳細ページ|>開く<|確認テキスト:|リストア実行/,key);
    const before=JSON.stringify({[key]:1}),after=JSON.stringify({[key]:2});
    for(const [b,a,kind] of [["{}",after,"added"],[before,"{}","removed"],[before,after,"changed"]]) {
      const diff=parseAuditChanges(b,a);
      assert.equal(diff.valid,true,key);
      assert.equal(diff.changes.length,1,key);
      assert.equal(diff.changes[0].key,key);
      assert.equal(diff.changes[0].label,key);
      assert.equal(diff.changes[0].kind,kind);
      const rendered=renderToStaticMarkup(React.createElement(AuditDiffGrid,{before:b,after:a}));
      assert.ok(rendered.includes(key),key);
    }
  }
});

test("MIG-0733: CURRENT target links preserve admin/public routes and unknown table fallback",()=>{
  assert.deepEqual(auditTargetLinks("events","a/b"),{
    adminHref:"/manage/events/a%2Fb/edit",publicHref:"/event/a%2Fb",
  });
  assert.deepEqual(auditTargetLinks("x_users","@x"),{
    adminHref:"/admin/users?view=xid&q=%40x",publicHref:"/user/%40x",
  });
  assert.deepEqual(auditTargetLinks("unknown","abc"),{});
  // table_name is database provenance: prototype-like unknown names must remain plain text.
  for(const tableName of ["__proto__","constructor","toString","valueOf","hasOwnProperty"]){
    assert.deepEqual(auditTargetLinks(tableName,"abc"),{},tableName);
    const unsafe=renderToStaticMarkup(React.createElement(AuditTargetLink,{tableName,recordId:"abc"}));
    assert.match(unsafe,/abc/,tableName);
    assert.doesNotMatch(unsafe,/href=/,tableName);
  }
  const unknown=renderToStaticMarkup(React.createElement(AuditTargetLink,{
    tableName:"unknown",recordId:"abc",
  }));
  assert.match(unknown,/abc/);
  assert.doesNotMatch(unknown,/href=/);
});

test("MIG-0733: audit target and actor links preserve text without misleading path navigation", () => {
  const base="https://flamenode.test";
  const api={payload:async()=>({status:"unavailable"})};
  assert.equal(new URL("/admin/users/.",base).pathname,"/admin/users/");
  assert.equal(new URL("/manage/events/../edit",base).pathname,"/manage/edit");
  for(const id of ["",".","..","legacy%2Fid","\ud800","\udc00"]){
    for(const tableName of ["videos","events","users"]){
      assert.deepEqual(auditTargetLinks(tableName,id),{},JSON.stringify([tableName,id]));
      const html=renderToStaticMarkup(React.createElement(AuditTargetLink,{tableName,recordId:id}));
      assert.doesNotMatch(html,/href=/);
    }
    const detail={...detailFixture,row:{...detailFixture.row,table_name:"videos",target_id:id,actor_user_id:id}};
    const html=renderToStaticMarkup(React.createElement(AuditDetailContent,{
      id:detail.row.id,state:{status:"ok",data:detail},api,
    }));
    assert.doesNotMatch(html,/href="\/admin\/(?:users|videos)\//);
    assert.match(html,/監査ログ/);
  }
  for(const id of [".","..","legacy%2Fid"]){
    const links=auditTargetLinks("x_users",id);
    assert.equal(new URL(links.adminHref,base).searchParams.get("q"),id);
    assert.equal(links.publicHref,undefined);
    assert.equal(new URL(auditTargetLinks("slots",id).adminHref,base).searchParams.get("record"),id);
  }
  for(const id of ["\ud800","\udc00"]){
    for(const tableName of ["unknown","slots","x_identity_requests","x_users"]){
      assert.deepEqual(auditTargetLinks(tableName,id),{});
    }
    for(const view of ["table","timeline","cards"]){
      const html=renderToStaticMarkup(React.createElement(AuditListContent,{
        query:parseAuditListQuery("?view="+view),
        state:{status:"ok",data:{...sample,rows:[row({table_name:"videos",target_id:id})]}},api,
      }));
      assert.match(html,/監査ログ/);
      assert.doesNotMatch(html,/href="\/admin\/videos\//);
    }
  }
  for(const id of ["normal","a/b","日本語","restore","settings","a?b#c","literal%2e"]){
    const links=auditTargetLinks("events",id);
    assert.equal(links.adminHref,"/manage/events/"+encodeURIComponent(id)+"/edit");
    assert.equal(links.publicHref,"/event/"+encodeURIComponent(id));
  }
});

test("MIG-0733: exact audit history links never broaden or trim stored filters", () => {
  const base="https://flamenode.test";
  const api={payload:async()=>({status:"unavailable"})};
  const invalid=[""," "," x","x ","\t","\u00a0x","x\uFEFF","\ud800","\udc00"];
  const renderDetail=(table_name,target_id)=>renderToStaticMarkup(React.createElement(AuditDetailContent,{
    id:detailFixture.row.id,state:{status:"ok",data:{...detailFixture,row:{...detailFixture.row,table_name,target_id}}},api,
  }));
  for(const id of invalid){
    assert.deepEqual(auditTargetLinks("slots",id),{},JSON.stringify(id));
    const link=renderToStaticMarkup(React.createElement(AuditTargetLink,{tableName:"slots",recordId:id}));
    assert.doesNotMatch(link,/href=/);
    for(const [table,record] of [["slots",id],[id,"normal"]]){
      const html=renderDetail(table,record);
      assert.match(html,/同じ target_id を一覧表示できません/);
      assert.doesNotMatch(html,/href="\/admin\/audit\?table=/);
    }
  }
  for(const id of [".","..","legacy%2Fid","日本語","a/b","a?b#c","x y","😀"]){
    const href=auditTargetLinks("slots",id).adminHref;
    const query=parseAuditListQuery(new URL(href,base).search);
    assert.equal(query.table,"slots");
    assert.equal(query.record,id);
    assert.match(renderDetail("slots",id),/同じ target_id を一覧表示<\/a>/);
  }
});

test("MIG-0733: immutable audit-time identity across all three list views", () => {
  const api = {list:async()=>({status:"unavailable"}), payload:async()=>({status:"unavailable"})};
  const historic = {
    ...sample,
    rows: [row({
      actor_snapshot_json: JSON.stringify({
        discord_name:"PAST_DISCORD", x_name:"PAST_X_NAME", x_user_id:"PAST_X_ID",
      }),
      actor_x_user_id:"PAST_X_ID",
    })],
    operators:[{id:"op1",name:"LIVE_DISCORD",x_name:"LIVE_X_NAME",active_x_user_id:"LIVE_X_ID"}],
  };
  for (const view of ["table","timeline","cards"]) {
    const html = renderToStaticMarkup(React.createElement(AuditListContent, {
      query:parseAuditListQuery("?view="+view),
      state:{status:"ok",data:historic},api,
    }));
    assert.match(html,/PAST_X_NAME/);
    assert.match(html,/@PAST_X_ID/);
    assert.doesNotMatch(html,/LIVE_DISCORD|LIVE_X_NAME|LIVE_X_ID/);
  }
});

test("MIG-0733: only genuine SQL NULL permits live actor fallback", () => {
  assert.deepEqual(parseAuditActorSnapshot('{"discord_name":"Past","x_user_id":"x1","x_name":"X Past"}'), {
    status:"known",
    snapshot:{discord_name:"Past",x_user_id:"x1",x_name:"X Past"},
  });
  assert.deepEqual(parseAuditActorSnapshot(null), {status:"null"});
  for (const malformed of ["", "{invalid", "[]", "42", '{"x_name":{"bad":true}}']) {
    assert.deepEqual(parseAuditActorSnapshot(malformed), {status:"unavailable"}, malformed);
  }
  assert.deepEqual(parseAuditActorSnapshot('{"discord_name":null,"x_user_id":null,"x_name":null}'), {
    status:"known",
    snapshot:{discord_name:null,x_user_id:null,x_name:null},
  });

  const api = {list:async()=>({status:"unavailable"}),payload:async()=>({status:"unavailable"})};
  const liveOperators = [
    {id:"op1",name:"LIVE_NAME",x_name:"LIVE_X_NAME",active_x_user_id:"new"},
  ];
  const renderRow = (source,operators,view="table") => renderToStaticMarkup(React.createElement(AuditListContent, {
    query:parseAuditListQuery("?view="+view),
    state:{status:"ok",data:{...sample,rows:[row(source)],operators}},api,
  }));
  const deleted = renderRow({
    actor_snapshot_json:JSON.stringify({discord_name:"DELETED_DISCORD",x_name:null,x_user_id:"historical"}),
    actor_x_user_id:"historical",
  },[]);
  assert.match(deleted,/DELETED_DISCORD/);
  assert.match(deleted,/@historical/);

  for (const view of ["table","timeline","cards"]) {
    const unavailable = renderRow({actor_snapshot_json:"{bad",actor_x_user_id:"recorded"},liveOperators,view);
    assert.match(unavailable,/履歴スナップショット利用不可/,view);
    assert.doesNotMatch(unavailable,/LIVE_NAME|LIVE_X_NAME|@new|@recorded/,view);
  }
  const emptyPresent = renderRow({actor_snapshot_json:""},liveOperators);
  assert.match(emptyPresent,/履歴スナップショット利用不可/);
  assert.doesNotMatch(emptyPresent,/LIVE_NAME|LIVE_X_NAME|@new/);
  const malformedField = renderRow({
    actor_snapshot_json:'{"discord_name":{"bad":true}}',
  },liveOperators);
  assert.match(malformedField,/履歴スナップショット利用不可/);
  assert.doesNotMatch(malformedField,/LIVE_NAME|LIVE_X_NAME|@new/);

  const genuineNull = renderRow({actor_snapshot_json:null},liveOperators);
  assert.match(genuineNull,/LIVE_X_NAME/,"CURRENT prefers the active X display name when present");
  assert.match(genuineNull,/@new/);
  const noLiveXName = renderRow({actor_snapshot_json:null},[{...liveOperators[0],x_name:null}]);
  assert.match(noLiveXName,/LIVE_NAME/,"the live Discord name is used when the X display name is absent");

  const validNullFields = renderRow({
    actor_snapshot_json:'{"discord_name":null,"x_user_id":null,"x_name":null}',
  },liveOperators);
  assert.match(validNullFields,/op1/);
  assert.doesNotMatch(validNullFields,/LIVE_NAME|LIVE_X_NAME|@new/);
});

test("MIG-0733: actorSnapshotReceipt is authoritative across all three list views", () => {
  const api = {
    list: async () => ({ status: "unavailable" }),
    payload: async () => ({ status: "unavailable" }),
  };
  const operators = [
    { id: "op1", name: "LIVE_DISCORD", x_name: "LIVE_X_NAME", active_x_user_id: "LIVE_X_ID" },
  ];
  const legacySnapshot = JSON.stringify({
    discord_name: "LEGACY_DISCORD",
    x_name: "LEGACY_X_NAME",
    x_user_id: "LEGACY_X_ID",
  });
  const render = (view, receipt) => renderToStaticMarkup(React.createElement(AuditListContent, {
    query: parseAuditListQuery("?view=" + view),
    state: {
      status: "ok",
      data: {
        ...sample,
        rows: [row({ actor_snapshot_json: legacySnapshot, actorSnapshotReceipt: receipt })],
        operators,
      },
    },
    api,
  }));

  for (const view of ["table", "timeline", "cards"]) {
    const deferred = render(view, { status: "deferred", storage: "text", byteLength: 64 });
    assert.match(deferred, /履歴スナップショット読込待ち/, view);
    assert.doesNotMatch(deferred, /LEGACY_DISCORD|LEGACY_X_NAME|LEGACY_X_ID|LIVE_DISCORD|LIVE_X_NAME|LIVE_X_ID/, view);

    const unavailable = render(view, { status: "unavailable", reason: "invalid_receipt" });
    assert.match(unavailable, /履歴スナップショット利用不可/, view);
    assert.doesNotMatch(unavailable, /LEGACY_DISCORD|LEGACY_X_NAME|LEGACY_X_ID|LIVE_DISCORD|LIVE_X_NAME|LIVE_X_ID/, view);

    const genuineNull = render(view, { status: "null" });
    assert.match(genuineNull, /LIVE_X_NAME/, view);
    assert.match(genuineNull, /@LIVE_X_ID/, view);
    assert.doesNotMatch(genuineNull, /LEGACY_DISCORD|LEGACY_X_NAME|LEGACY_X_ID/, view);
  }
});

test("MIG-0733 U04: read-only audit detail never exposes restore action without explicit acceptance flag", () => {
  const api=createAdminAuditApi(async()=>{throw Error("SSR must not call mutation API")});
  const view=renderToStaticMarkup(React.createElement(AuditDetailContent,{
    id:"aud-1",state:{status:"ok",data:detailFixture},api,
  }));
  assert.match(view,/復元操作は移行準備中/);
  assert.doesNotMatch(view,/確認テキスト:|リストア実行|競合チェック実行/);
  const pending=renderToStaticMarkup(React.createElement(AuditDetailContent,{
    id:"aud-1",state:{status:"ok",data:detailFixture},api,allowRestore:true,
  }));
  assert.match(pending,/変更履歴の読込完了後にリストア操作が利用できます/);
});

test("MIG-0733 U04: audit settings route is read-only until mutation acceptance", () => {
  const api=createAdminAuditApi(async()=>{throw Error("SSR must not call mutation API")});
  const props={state:{status:"ok",data:{settings:settingsFixture}},api,refresh:()=>{}};
  const view=renderToStaticMarkup(React.createElement(AuditSettingsContent,props));
  assert.match(view,/設定変更は移行準備中/);
  assert.ok(view.includes('href="/admin/audit">監査一覧'));
  assert.ok(view.includes('href="/admin/audit/restore">復元履歴'));
  assert.match(view, /<a(?=[^>]*href="\/admin\/audit\/settings")(?=[^>]*aria-current="page")[^>]*>監査設定<\/a>/);
  for (const label of ["通常ログ保持","復元可能ログ保持","長期監査ログ保持","最大ペイロード","コンパクト化"]) {
    assert.ok(view.includes(label), "CURRENT read-only label: " + label);
  }
  assert.ok(view.includes("<dt>コンパクト化</dt><dd>7 日後</dd>"),"CURRENT compact-after value uses 日後");
  assert.doesNotMatch(view,/コンパクト化開始|normal_retention_days|restorable_retention_days|long_audit_retention_days|max_payload_bytes|compact_after_days/);
  assert.doesNotMatch(view,/設定を保存|type="number"|<form/);
  const enabled=renderToStaticMarkup(React.createElement(AuditSettingsContent,{...props,readOnly:false}));
  assert.match(enabled,/設定を保存/);
});

test("MIG-0733 U04: detail route extracts URL id and never enables restore in Ops router", () => {
  const screen=renderToStaticMarkup(React.createElement(MemoryRouter,{initialEntries:["/admin/audit/aud-1"]},
    React.createElement(Routes,null,
      React.createElement(Route,{path:"/admin/audit/:id",element:React.createElement(AdminAuditDetailRoute)}),
    ),
  ));
  assert.match(screen,/読み込み中/);
  assert.doesNotMatch(screen,/確認テキスト:|リストア実行|競合チェック実行/);
});

test("MIG-0733 U04: actual OpsRoutes gate all four audit views before fetching and keep admin reads GET-only", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {url:"https://flamenode.test/admin"});
  const assigned = [];
  const win = new Proxy(dom.window, {
    get(target, prop) {
      if (prop === "location") return {assign: url => assigned.push(url), href: target.location.href, origin: target.location.origin};
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const raf = cb => setTimeout(cb, 0);
  const caf = id => clearTimeout(id);
  dom.window.requestAnimationFrame = raf;
  dom.window.cancelAnimationFrame = caf;
  dom.window.matchMedia = () => ({matches:false,media:"",onchange:null,addEventListener(){},removeEventListener(){},
    addListener(){},removeListener(){},dispatchEvent(){return false;}});
  const globals = Object.fromEntries(["document","navigator","Element","HTMLElement","HTMLInputElement",
    "HTMLSelectElement","Node","FormData","Event","MouseEvent"].map(key=>[key,dom.window[key]]));
  Object.assign(globals,{window:win,requestAnimationFrame:raf,cancelAnimationFrame:caf,
    IS_REACT_ACT_ENVIRONMENT:true,fetch:globalThis.fetch});
  const original = new Map(Object.keys(globals).map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const json = (status,body)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
  const marker = "PRIVATE_AUDIT_CANARY";
  const runs = {runs:[{id:"run1",audit_log_id:"aud-1",status:"success",executed_at:1735776000,
    executed_by_user_id:"admin",reason:marker,error_message:null,log:{table_name:"videos",target_id:"v1"}}]};
  const detail = {...detailFixture,row:{...detailFixture.row,reason:marker,payload_size_bytes:0},
    payload:{before:null,after:null,inverse:null}};
  const list = {...sample,rows:[row({actor_snapshot_json:JSON.stringify({discord_name:marker,x_name:null,x_user_id:null})})]};
  const cases = [
    {path:"/admin/audit?operator=op1&view=table",api:"/api/admin-read/audit?actor=op1&limit=50",heading:"監査ログ",visible:marker,body:list},
    {path:"/admin/audit/aud-1",api:"/api/admin-read/audit/aud-1",heading:"監査ログ aud-1",visible:marker,body:detail},
    {path:"/admin/audit/restore",api:"/api/admin-read/audit/restore",heading:"復元履歴",visible:marker,body:runs},
    {path:"/admin/audit/settings",api:"/api/admin-read/audit-settings",heading:"監査ログ設定",visible:"通常ログ保持",body:{settings:settingsFixture}},
  ];
  const actors = [
    {name:"anonymous",summary:{loggedIn:false},redirect:"/entry"},
    {name:"non-admin",summary:{loggedIn:true,role:"moderator",canAccessAdmin:false,canAccessManage:true},redirect:"/dashboard"},
    {name:"admin",summary:{loggedIn:true,role:"admin",canAccessAdmin:true,canAccessManage:true},redirect:null},
  ];
  let root, navigate;
  function NavigationProbe() {
    const go=useNavigate();
    React.useEffect(()=>{navigate=go;},[go]);
    return null;
  }
  const nextListPath="/api/admin-read/audit?actor=op2&limit=25";
  const nextMarker="NEW_AUDIT_CANARY";
  const nextList={...list,limit:25,rows:[row({actor_user_id:"op2",actor_snapshot_json:JSON.stringify({discord_name:nextMarker,x_name:null,x_user_id:null})})],
    operators:[{id:"op2",name:"運営者2",active_x_user_id:null,x_name:null}]};
  try {
    for (const [key,value] of Object.entries(globals)) Object.defineProperty(globalThis,key,{configurable:true,writable:true,value});
    for (const scenario of cases) {
      for (const actor of actors) {
        assigned.length=0;
        const calls=[];
        let resolveSummary, resolveNextList;
        const summaryReceipt=new Promise(resolve=>{resolveSummary=resolve;});
        globalThis.fetch=(path,init)=>{
          calls.push({path:String(path),method:init?.method,cache:init?.cache,credentials:init?.credentials,signal:init?.signal});
          if(path==="/api/account/summary") return summaryReceipt;
          if(path==="/api/admin-read/cost-guard-banner") return Promise.resolve(json(200,{mode:"normal",reason:null}));
          if(path===scenario.api) return Promise.resolve(json(200,scenario.body));
          if(path===nextListPath) return new Promise(resolve=>{resolveNextList=resolve;});
          return Promise.resolve(json(500,{}));
        };
        const target=document.createElement("div");
        document.body.append(target);
        root=createRoot(target);
        const api=createOpsApi();
        await React.act(async()=>{
          root.render(React.createElement(MemoryRouter,{initialEntries:[scenario.path]},
            React.createElement(NavigationProbe),React.createElement(OpsRoutes,{api})));
        });
        assert.deepEqual(calls.map(c=>c.path),["/api/account/summary"],"pending gate must not fetch protected data");
        assert.equal(target.querySelector("[data-admin-shell]"),null);
        assert.doesNotMatch(target.textContent,/PRIVATE_AUDIT_CANARY/);
        await React.act(async()=>{resolveSummary(json(200,actor.summary));});
        if(actor.redirect) {
          assert.deepEqual(assigned,[actor.redirect],actor.name+" "+scenario.path);
          assert.deepEqual(calls.map(c=>c.path),["/api/account/summary"]);
          assert.equal(target.querySelector("[data-admin-shell]"),null);
          assert.doesNotMatch(target.textContent,/PRIVATE_AUDIT_CANARY/);
        } else {
          assert.deepEqual(assigned,[]);
          assert.ok(target.querySelector("[data-admin-shell]"));
          assert.equal(target.querySelector("main.admin-main h1")?.textContent,scenario.heading);
          assert.ok(target.querySelector("main.admin-main").textContent.includes(scenario.visible),scenario.path);
          assert.deepEqual(calls.map(c=>c.path).sort(),
            ["/api/account/summary","/api/admin-read/cost-guard-banner",scenario.api].sort());
          assert.doesNotMatch(target.querySelector("main.admin-main").textContent,/確認テキスト:|リストア実行(?!履歴)|競合チェック実行|設定を保存/);
          if(scenario.path==="/admin/audit/settings") {
            assert.equal(target.querySelector("main.admin-main input[type='number']"),null);
          }
          if(scenario.api.startsWith("/api/admin-read/audit?")) {
            assert.equal(target.querySelector("main.admin-main input[name='limit']")?.value,"50");
            assert.equal(target.querySelector("main.admin-main input[name='actor']")?.value,"op1");
            // The real browser location intentionally differs from MemoryRouter.
            assert.equal(dom.window.location.search,"");
            const oldRead=calls.find(c=>c.path===scenario.api);
            await React.act(async()=>{navigate("/admin/audit?actor=op2&limit=25&view=cards");});
            assert.equal(typeof resolveNextList,"function");
            assert.equal(oldRead.signal.aborted,true);
            assert.deepEqual(calls.map(c=>c.path).sort(),
              ["/api/account/summary","/api/admin-read/cost-guard-banner",scenario.api,nextListPath].sort());
            assert.doesNotMatch(target.textContent,/PRIVATE_AUDIT_CANARY/);
            assert.match(target.querySelector("main.admin-main").textContent,/読み込み中/);
            assert.equal(target.querySelector("main.admin-main input[name='actor']")?.value,"op2");
            assert.equal(target.querySelector("main.admin-main input[name='limit']")?.value,"25");
            await React.act(async()=>{resolveNextList(json(200,nextList));});
            assert.match(target.querySelector("main.admin-main").textContent,/NEW_AUDIT_CANARY/);
            assert.doesNotMatch(target.textContent,/PRIVATE_AUDIT_CANARY/);
            assert.equal(target.querySelector('[role="tab"][aria-selected="true"]')?.textContent,"カード");
            assert.equal(target.querySelector("main.admin-main table"),null);
          }
        }
        assert.ok(calls.every(c=>c.method==="GET"&&c.cache==="no-store"&&c.credentials==="same-origin"));
        await React.act(async()=>{root.unmount();});
        root=undefined;
        target.remove();
      }
    }
  } finally {
    try {if(root)await React.act(async()=>{root.unmount();});}
    finally {
      dom.window.close();
      for(const [key,descriptor] of original) {
        if(descriptor)Object.defineProperty(globalThis,key,descriptor);
        else delete globalThis[key];
      }
    }
  }
});


test("MIG-0733 U04: provider rotation retires all four protected audit reads before the new receipt", async () => {
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","Node","Event"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  const markers=["PRIVATE_OLD_AUDIT","PRIVATE_RETIRED_AUDIT","CURRENT_FRESH_AUDIT"];
  const days=[311,312,313];
  const scenarios=[
    {name:"list",Component:AuditList,props:{search:"?view=table"},path:"/api/admin-read/audit?limit=50",
      body:i=>({...sample,rows:[row({actor_snapshot_json:JSON.stringify({discord_name:markers[i],x_name:null,x_user_id:null})})]}),
      marker:i=>markers[i]},
    {name:"detail",Component:AuditDetail,props:{id:"aud-1"},path:"/api/admin-read/audit/aud-1",
      body:i=>({...detailFixture,row:{...detailFixture.row,reason:markers[i],payload_size_bytes:0},payload:{before:null,after:null,inverse:null}}),
      marker:i=>markers[i]},
    {name:"runs",Component:AuditRestoreRuns,props:{},path:"/api/admin-read/audit/restore",
      body:i=>({runs:[{id:"run1",audit_log_id:"aud-1",status:"success",executed_at:1735776000,executed_by_user_id:"admin",
        reason:markers[i],error_message:null,log:null}]}),marker:i=>markers[i]},
    {name:"settings",Component:AuditSettings,props:{readOnly:true},path:"/api/admin-read/audit-settings",
      body:i=>({settings:{...settingsFixture,normal_retention_days:days[i]}}),marker:i=>days[i]+" 日"},
  ];
  let root,target;
  try {
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    for(const scenario of scenarios){
      const {name,Component,props,path,body,marker}=scenario;
      const pending=[],frames=[];
      const provider=label=>(url,init)=>new Promise(resolve=>pending.push({label,url,init,resolve}));
      const a=provider("A"),b=provider("B");
      target=document.createElement("div");document.body.append(target);root=createRoot(target);
      const show=fetchFn=>React.act(async()=>root.render(React.createElement(MemoryRouter,null,
        React.createElement(React.Profiler,{id:name,onRender:()=>frames.push(target.textContent)},
          React.createElement(Component,{...props,fetchFn})))));
      const json=(status,value)=>new Response(JSON.stringify(value),{status});
      const hidden=(from,...indexes)=>{
        for(const frame of frames.slice(from))for(const i of indexes)assert.ok(!frame.includes(marker(i)),name+" retired commit "+i);
      };
      await show(a);
      assert.equal(pending.length,1,name);
      await React.act(async()=>pending[0].resolve(json(200,body(0))));
      assert.ok(target.textContent.includes(marker(0)),name+" admitted first read");
      let start=frames.length;
      await show(b);
      assert.equal(pending.length,2,name+" provider-only change starts GET");
      assert.equal(pending[0].init.signal.aborted,true);
      hidden(start,0);
      assert.match(target.textContent,/読み込み中/);
      start=frames.length;
      await show(a);
      assert.equal(pending.length,3,name+" A-B-A needs a fresh GET");
      assert.equal(pending[1].init.signal.aborted,true);
      await React.act(async()=>pending[1].resolve(json(200,body(1))));
      hidden(start,0,1);
      assert.match(target.textContent,/読み込み中/);
      await React.act(async()=>pending[2].resolve(json(200,body(2))));
      assert.ok(target.textContent.includes(marker(2)),name+" fresh receipt");
      hidden(start,0,1);
      start=frames.length;
      await show(b);
      assert.equal(pending.length,4);
      await React.act(async()=>pending[3].resolve(json(403,{})));
      hidden(start,0,1,2);
      assert.match(target.textContent,/権限/);
      assert.ok(pending.every(call=>call.url===path&&call.init.method==="GET"&&call.init.cache==="no-store"&&call.init.credentials==="same-origin"),name);
      assert.deepEqual(pending.map(call=>call.label),["A","B","A","B"],name);
      await React.act(async()=>root.unmount());root=undefined;target.remove();target=undefined;
    }
  }finally{
    if(root)await React.act(async()=>root.unmount());
    target?.remove();
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 U04: repeated restore form submits do not duplicate an in-flight request", async () => {
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit/aud-1"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","HTMLInputElement","HTMLTextAreaElement","Node","Event"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root;
  try {
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    const target=document.createElement("div");document.body.append(target);root=createRoot(target);
    const calls=[],pending=[];
    const request=(kind,args)=>{calls.push([kind,...args]);return new Promise((resolve,reject)=>pending.push({resolve,reject}));};
    const api={dryRun:(...args)=>request("dry",args),restore:(...args)=>request("restore",args)};
    await React.act(async()=>root.render(React.createElement(AuditRestoreForm,{auditId:"aud-1",restoreStatus:"restorable",api})));
    const setValue=(field,prototype,value)=>{
      assert.ok(field);
      // React DOM was imported before JSDOM globals in this file. Exercise
      // the legacy change-event fallback as well as the native input path.
      // IE event hooks are not implemented in JSDOM; the fallback also
      // observes value changes on keyup without these obsolete callbacks.
      field.attachEvent ??= ()=>{};
      field.detachEvent ??= ()=>{};
      field.focus();
      Object.getOwnPropertyDescriptor(prototype,"value").set.call(field,value);
      field.dispatchEvent(new dom.window.InputEvent("input",{bubbles:true,inputType:"insertText",data:value}));
      field.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
      field.dispatchEvent(new dom.window.KeyboardEvent("keyup",{bubbles:true,key:"a"}));
      field.blur();
    };
    await React.act(async()=>{
      setValue(target.querySelector("textarea"),dom.window.HTMLTextAreaElement.prototype,"reason");
      setValue(target.querySelector('input:not([type="checkbox"])'),dom.window.HTMLInputElement.prototype,"RESTORE aud-1");
    });
    const [dry,restore]=target.querySelectorAll("form");
    const submit=form=>form.dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
    assert.equal(dry.querySelector("button").disabled,false);
    assert.equal(restore.querySelector("button").disabled,false);
    await React.act(async()=>{submit(dry);submit(dry);submit(restore);});
    assert.deepEqual(calls,[["dry","aud-1","reason"]]);
    await React.act(async()=>{submit(dry);submit(restore);});
    assert.equal(calls.length,1);
    assert.ok(target.querySelector("textarea").disabled);
    assert.ok(target.querySelector('input:not([type="checkbox"])').disabled);
    assert.ok(target.querySelector('input[type="checkbox"]').disabled);
    await React.act(async()=>pending[0].resolve({status:"ok",data:{ok:true,diff:{current:{title:"OLD_PREVIEW"},target:null,conflicts:["title"]}}}));
    assert.match(target.textContent,/ドライラン成功/);
    assert.match(target.textContent,/OLD_PREVIEW/);
    // CURRENT keeps the warning visible even with snapshot details closed.
    const dryDetails=dry.querySelector("details");
    assert.equal(dryDetails.open,false);
    assert.equal(dryDetails.querySelector("summary").textContent,"差分詳細を表示");
    assert.equal(dry.querySelector("ul").textContent,"title");
    assert.equal(dryDetails.contains(dry.querySelector("ul")),false);
    assert.match(dry.textContent,/競合キー \(1\):/);
    assert.equal(dryDetails.querySelectorAll("pre")[1].textContent,"(null)");
    assert.equal(dryDetails.querySelectorAll("pre")[0].style.maxHeight,"220px");
    await React.act(async()=>setValue(target.querySelector("textarea"),dom.window.HTMLTextAreaElement.prototype,"changed reason"));
    assert.doesNotMatch(target.textContent,/OLD_PREVIEW|ドライラン成功/);
    await React.act(async()=>setValue(target.querySelector("textarea"),dom.window.HTMLTextAreaElement.prototype,"reason"));
    assert.doesNotMatch(target.textContent,/OLD_PREVIEW|ドライラン成功/,"A-B-A reason cannot revive preview");
    await React.act(async()=>{submit(restore);submit(restore);submit(dry);});
    assert.deepEqual(calls,[["dry","aud-1","reason"],["restore","aud-1","reason","RESTORE aud-1",false]]);
    assert.equal(dry.querySelector("button").disabled,true);
    assert.equal(restore.querySelector("button").disabled,true);
    assert.ok(target.querySelector("textarea").disabled);
    assert.ok(target.querySelector('input:not([type="checkbox"])').disabled);
    assert.ok(target.querySelector('input[type="checkbox"]').disabled);
    await React.act(async()=>{submit(restore);submit(dry);});
    assert.equal(calls.length,2,"restore excludes dry-run even for synthetic submits");
    await React.act(async()=>pending[1].resolve({status:"ok",data:{ok:false,message:"conflict"}}));
    assert.match(target.textContent,/conflict/);
    await React.act(async()=>submit(restore));
    assert.equal(calls.length,3);
    await React.act(async()=>pending[2].resolve({status:"ok",data:{ok:true,restore_run_id:"run1"}}));
    assert.match(target.textContent,/リストア完了/);
    assert.match(target.textContent,/run1/);
    assert.match(target.textContent,/復元後の状態確認が必要/);
    await React.act(async()=>{submit(dry);submit(restore);});
    assert.equal(calls.length,3,"confirmed restore cannot replay on old snapshot");
    assert.ok(target.querySelector("textarea").disabled);
    // A full owner remount models the documented reload boundary.
    await React.act(async()=>root.render(React.createElement(AuditRestoreForm,{key:"reloaded",auditId:"aud-1",restoreStatus:"restorable",api})));
    await React.act(async()=>setValue(target.querySelector("textarea"),dom.window.HTMLTextAreaElement.prototype,"reason"));

    // A pending completion must not populate a different API/row scope,
    // even when a previously used ID returns. Keep the shared operation lock
    // until the original request settles, and never replay it automatically.
    const api2={dryRun:(...args)=>request("new-dry",args),restore:(...args)=>request("new-restore",args)};
    await React.act(async()=>submit(target.querySelectorAll("form")[0]));
    assert.equal(calls.length,4);
    await React.act(async()=>root.render(React.createElement(AuditRestoreForm,{key:"reloaded",auditId:"aud-1",restoreStatus:"restorable",api:api2})));
    assert.equal(target.querySelector("textarea").value,"");
    assert.equal(target.querySelector('input:not([type="checkbox"])').value,"");
    assert.doesNotMatch(target.textContent,/run1|ドライラン成功|リストア完了/);
    assert.ok(target.querySelector("textarea").disabled);
    assert.equal(target.querySelectorAll("form")[1].querySelector("button").disabled,true);
    await React.act(async()=>{submit(target.querySelectorAll("form")[0]);submit(target.querySelectorAll("form")[1]);});
    assert.equal(calls.length,4,"pending old dry-run blocks both operations");
    await React.act(async()=>pending[3].resolve({status:"ok",data:{ok:true,message:"OLD_DRY_CANARY"}}));
    assert.doesNotMatch(target.textContent,/OLD_DRY_CANARY|ドライラン成功/);
    await React.act(async()=>{
      setValue(target.querySelector("textarea"),dom.window.HTMLTextAreaElement.prototype,"new reason");
      setValue(target.querySelector('input:not([type="checkbox"])'),dom.window.HTMLInputElement.prototype,"RESTORE aud-1");
    });
    await React.act(async()=>submit(target.querySelectorAll("form")[1]));
    assert.deepEqual(calls[4],["new-restore","aud-1","new reason","RESTORE aud-1",false]);
    await React.act(async()=>root.render(React.createElement(AuditRestoreForm,{key:"reloaded",auditId:"aud-2",restoreStatus:"restorable",api:api2})));
    await React.act(async()=>root.render(React.createElement(AuditRestoreForm,{key:"reloaded",auditId:"aud-1",restoreStatus:"restorable",api:api2})));
    assert.equal(target.querySelector("textarea").value,"");
    assert.equal(target.querySelector('input:not([type="checkbox"])').value,"");
    assert.ok(target.querySelector("textarea").disabled);
    assert.equal(target.querySelectorAll("form")[1].querySelector("button").disabled,true);
    await React.act(async()=>{submit(target.querySelectorAll("form")[0]);submit(target.querySelectorAll("form")[1]);});
    assert.equal(calls.length,5,"A -> B -> A does not release the pending restore lock");
    await React.act(async()=>pending[4].resolve({status:"ok",data:{ok:true,restore_run_id:"OLD_RESTORE_CANARY"}}));
    assert.doesNotMatch(target.textContent,/OLD_RESTORE_CANARY|リストア完了/);
    assert.match(target.textContent,/復元後の状態確認が必要/);
    await React.act(async()=>{submit(target.querySelectorAll("form")[0]);submit(target.querySelectorAll("form")[1]);});
    assert.equal(calls.length,5,"retired success retains readback fence");
    await React.act(async()=>root.render(React.createElement(AuditRestoreForm,{key:"reloaded-again",auditId:"aud-1",restoreStatus:"restorable",api:api2})));
    await React.act(async()=>{
      setValue(target.querySelector("textarea"),dom.window.HTMLTextAreaElement.prototype,"fresh reason");
      setValue(target.querySelector('input:not([type="checkbox"])'),dom.window.HTMLInputElement.prototype,"RESTORE aud-1");
    });
    await React.act(async()=>submit(target.querySelectorAll("form")[1]));
    assert.equal(calls.length,6);
    await React.act(async()=>pending[5].reject(new Error("unknown transport failure")));
    assert.match(target.textContent,/復元結果を確認できません/);
    assert.match(target.textContent,/復元後の状態確認が必要/);
    assert.equal(target.querySelector("textarea").value,"fresh reason");
    await React.act(async()=>{submit(target.querySelectorAll("form")[0]);submit(target.querySelectorAll("form")[1]);});
    assert.equal(calls.length,6,"no replay of unknown restore");
    await React.act(async()=>root.render(React.createElement(AuditRestoreForm,{key:"reloaded-again",auditId:"aud-1",restoreStatus:"blocked",api:api2})));
    await React.act(async()=>root.render(React.createElement(AuditRestoreForm,{key:"reloaded-again",auditId:"aud-1",restoreStatus:"restorable",api:api2})));
    assert.equal(target.querySelector("textarea").value,"");
    assert.match(target.textContent,/復元後の状態確認が必要/);
    assert.ok(target.querySelector("textarea").disabled);
  } finally {
    if(root)await React.act(async()=>root.unmount());
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});


test("MIG-0733 U04: detail loading and payload retirement preserve unresolved operation locks", async () => {
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit/aud-1"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","HTMLInputElement","HTMLTextAreaElement","Node","Event"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root,target;
  try {
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    const setValue=(field,prototype,value)=>{
      assert.ok(field);
      field.attachEvent ??= ()=>{};field.detachEvent ??= ()=>{};
      field.focus();
      Object.getOwnPropertyDescriptor(prototype,"value").set.call(field,value);
      field.dispatchEvent(new dom.window.InputEvent("input",{bubbles:true,inputType:"insertText",data:value}));
      field.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
      field.dispatchEvent(new dom.window.KeyboardEvent("keyup",{bubbles:true,key:"a"}));
      field.blur();
    };
    for(const transition of ["loading","forbidden","disabled","payload","payload-error"]) {
      for(const kind of ["dry","restore"]) {
        for(const settle of ["resolve","reject"]) {
          const label=transition+"/"+kind+"/"+settle;
          target=document.createElement("div");document.body.append(target);root=createRoot(target);
          const calls=[],pending=[],reads=[];
          let deferPayload=false;
          const request=(op,args)=>{calls.push([op,...args]);return new Promise((resolve,reject)=>pending.push({resolve,reject}));};
          const api={
            payload:async(id,field,signal,expected)=>{
              assert.equal(field,"before");assert.equal(expected,2);
              if(!deferPayload)return {status:"ok",data:"{}"};
              return new Promise(resolve=>reads.push({id,signal,resolve}));
            },
            dryRun:(...args)=>request("dry",args),restore:(...args)=>request("restore",args),
          };
          const first={...detailFixture,payload:{before:null,after:null,inverse:null}};
          const refreshed={...first,payload:{before:2,after:null,inverse:null}};
          const ok=data=>({status:"ok",data});
          const render=(id,state,allowRestore=true)=>React.act(async()=>root.render(
            React.createElement(AuditDetailContent,{id,state,api,allowRestore})));
          const forms=()=>target.querySelector('section[aria-label="リストア"]').querySelectorAll("form");
          const fill=async(reason)=>React.act(async()=>{
            setValue(target.querySelector("textarea"),dom.window.HTMLTextAreaElement.prototype,reason);
            setValue(target.querySelector('input:not([type="checkbox"])'),dom.window.HTMLInputElement.prototype,"RESTORE aud-1");
          });
          const submit=form=>form.dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
          await render("aud-1",ok(first));await fill("original");
          const active=forms()[kind==="dry"?0:1];assert.equal(active.querySelector("button").disabled,false,label);
          await React.act(async()=>submit(active));assert.equal(calls.length,1,label);
          if(transition==="loading" || transition==="forbidden"){
            await render("aud-2",{status:transition});
          }else if(transition==="disabled"){
            await render("aud-1",ok(first),false);
          }else{
            deferPayload=true;
            await render("aud-1",ok(refreshed));
            assert.equal(reads.length,1,label);
            if(transition==="payload-error")await React.act(async()=>reads[0].resolve({status:"unavailable"}));
          }
          assert.equal(target.querySelector('section[aria-label="リストア"]'),null,label);
          if(transition==="payload"){
            await React.act(async()=>reads[0].resolve({status:"ok",data:"{}"}));
          }else{
            deferPayload=false;
            await render("aud-1",ok(first));
          }
          assert.equal(target.querySelector("textarea").value,"",label);
          assert.equal(target.querySelector('input:not([type="checkbox"])').value,"",label);
          assert.ok(target.querySelector("textarea").disabled,label);
          assert.equal(forms()[0].querySelector("button").disabled,true,label);
          assert.equal(forms()[1].querySelector("button").disabled,true,label);
          await React.act(async()=>{submit(forms()[0]);submit(forms()[1]);submit(forms()[1]);});
          assert.equal(calls.length,1,label+" no dry-run or restore while original unresolved");
          await React.act(async()=>{
            if(settle==="reject")pending[0].reject(new Error("OLD_FAILURE_CANARY"));
            else pending[0].resolve({status:"ok",data:{ok:true,restore_run_id:"OLD_RESTORE_CANARY",message:"OLD_DRY_CANARY"}});
          });
          assert.doesNotMatch(target.textContent,/OLD_RESTORE_CANARY|OLD_DRY_CANARY|リストアに失敗しました|競合チェックに失敗しました|ドライラン成功|リストア完了/,label);
          assert.equal(calls.length,1,label+" no automatic replay");
          if(kind==="restore"){
            assert.match(target.textContent,/復元後の状態確認が必要/,label);
            assert.ok(target.querySelector("textarea").disabled,label);
            assert.equal(forms()[0].querySelector("button").disabled,true,label);
            assert.equal(forms()[1].querySelector("button").disabled,true,label);
            await React.act(async()=>{submit(forms()[0]);submit(forms()[1]);});
            assert.equal(calls.length,1,label+" readback fence survives retirement");
            await React.act(async()=>root.unmount());root=undefined;target.remove();target=undefined;
            continue;
          }
          await fill("fresh");
          assert.equal(forms()[1].querySelector("button").disabled,false,label);
          await React.act(async()=>{submit(forms()[1]);submit(forms()[1]);});
          assert.deepEqual(calls[1],["restore","aud-1","fresh","RESTORE aud-1",false],label);
          assert.equal(calls.length,2,label);
          await React.act(async()=>pending[1].resolve({status:"ok",data:{ok:true,restore_run_id:"NEW_RUN"}}));
          assert.match(target.textContent,/NEW_RUN/,label);
          await React.act(async()=>root.unmount());root=undefined;target.remove();target=undefined;
        }
      }
    }
  } finally {
    if(root)await React.act(async()=>root.unmount());
    target?.remove();
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 U03: repeated settings form submits do not duplicate an in-flight save", async () => {
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit/settings"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","HTMLInputElement","Node","Event"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root;
  try {
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    const target=document.createElement("div");document.body.append(target);root=createRoot(target);
    const calls=[],pending=[];let refreshed=0;
    const api={saveSettings:values=>{calls.push({...values});return new Promise((resolve,reject)=>pending.push({resolve,reject}));}};
    await React.act(async()=>root.render(React.createElement(AuditSettingsForm,{initial:settingsFixture,api,onSaved:()=>{refreshed++;}})));
    const form=target.querySelector("form");
    const button=form.querySelector("button");
    const submit=()=>form.dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
    assert.equal(button.disabled,false);
    for(const outcome of ["reject","anonymous","business","unavailable","success"]){
      const before=calls.length;
      await React.act(async()=>{submit();submit();});
      assert.equal(calls.length,before+1,outcome+" same-render duplicate");
      assert.deepEqual(calls.at(-1),settingsFixture);
      assert.equal(button.disabled,true);
      await React.act(async()=>submit());
      assert.equal(calls.length,before+1,outcome+" committed busy duplicate");
      await React.act(async()=>{
        if(outcome==="reject")pending.at(-1).reject(new Error("synthetic"));
        else if(outcome==="business")pending.at(-1).resolve({status:"ok",data:{ok:false,message:"business failure"}});
        else if(outcome==="success")pending.at(-1).resolve({status:"ok",data:{ok:true}});
        else pending.at(-1).resolve({status:outcome});
      });
      assert.equal(button.disabled,false);
      assert.equal(refreshed,outcome==="success"?1:0);
      if(outcome==="anonymous")assert.match(target.textContent,/セッションが期限切れ/);
      else if(outcome==="business")assert.match(target.textContent,/business failure/);
      else if(outcome==="success")assert.match(target.textContent,/保存しました/);
      else assert.match(target.textContent,/設定の更新に失敗しました/);
    }
    assert.equal(calls.length,5);
  } finally {
    if(root)await React.act(async()=>root.unmount());
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});



test("MIG-0733 U03: acknowledged settings save requires a fresh authorized GET, with explicit recovery but no replay", async () => {
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:"https://flamenode.test/admin/audit/settings"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","HTMLInputElement","Node","Event"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  const inputPrototype=dom.window.HTMLInputElement.prototype;
  const previousAttachEvent=inputPrototype.attachEvent;
  const previousDetachEvent=inputPrototype.detachEvent;
  let root;
  try {
    // ReactDOM was imported before this test's JSDOM globals, so its legacy
    // ChangeEventPlugin may use attachEvent/propertychange for text inputs.
    inputPrototype.attachEvent??=function(name,handler){this.addEventListener(name.replace(/^on/,""),handler);};
    inputPrototype.detachEvent??=function(name,handler){this.removeEventListener(name.replace(/^on/,""),handler);};
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    const target=document.getElementById("root");
    for(const [writeStatus,refreshStatus] of [
      [200,200],[200,503],[200,403],
      [500,200],[500,503],[500,403],[403,200],[401,403],
    ]){
      const calls=[],frames=[];
      const acknowledged=writeStatus===200;
      const fresh={...settingsFixture,normal_retention_days:311};
      const fetchFn=(url,init)=>new Promise(resolve=>calls.push({url,init,resolve}));
      const settle=(i,status,body)=>React.act(async()=>calls[i].resolve(new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}})));
      const submit=form=>form.dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
      root=createRoot(target);
      await React.act(async()=>root.render(React.createElement(MemoryRouter,null,
        React.createElement(React.Profiler,{id:"audit-settings",onRender:()=>frames.push({text:target.textContent,form:!!target.querySelector("form")})},
          React.createElement(AuditSettings,{fetchFn,readOnly:false})))));
      assert.equal(calls.length,1);
      await settle(0,200,{settings:settingsFixture});
      const old=target.querySelector("form");
      assert.ok(old);
      const field=old.querySelector('input[type="number"]');
      await React.act(async()=>{
        field.focus();
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),"value").set.call(field,"312");
        const propertyChange=new dom.window.Event("propertychange",{bubbles:true});
        Object.defineProperty(propertyChange,"propertyName",{value:"value"});
        field.dispatchEvent(propertyChange);
        field.dispatchEvent(new dom.window.Event("input",{bubbles:true}));
      });
      await React.act(async()=>{submit(old);submit(old);});
      assert.equal(calls.length,2);
      assert.equal(calls[1].url,"/api/admin/audit/settings");
      assert.equal(calls[1].init.method,"POST");
      assert.deepEqual(JSON.parse(calls[1].init.body),{...settingsFixture,normal_retention_days:312});
      const from=frames.length;
      await settle(1,writeStatus,acknowledged?{ok:true}:{ok:false,message:"PRIVATE_PROVIDER"});
      assert.equal(calls.length,3);
      assert.equal(calls[2].url,"/api/admin-read/audit-settings");
      assert.equal(calls[0].init.signal.aborted,true);
      assert.equal(target.querySelector("form"),null);
      assert.match(target.textContent,/読み込み中/);
      assert.match(target.textContent,acknowledged?/保存応答を受領/:/保存結果を確認できませんでした/);
      if(!acknowledged)assert.doesNotMatch(target.textContent,/保存応答を受領|保存しました|PRIVATE_PROVIDER/);
      await React.act(async()=>submit(old));
      assert.equal(calls.length,3);
      await settle(2,refreshStatus,refreshStatus===200?{settings:fresh}:{});
      if(refreshStatus!==200){
        assert.equal(target.querySelector("form"),null);
        assert.ok(frames.slice(from).every(frame=>!frame.form),"consumed receipt must not reappear in a committed frame");
        if(refreshStatus===403){
          assert.match(target.textContent,/権限がありません/);
          assert.doesNotMatch(target.textContent,/保存応答を受領|保存結果を確認できませんでした|保存結果は未確定|PRIVATE_PROVIDER/);
          assert.equal(target.querySelector("button"),null);
        }else{
          assert.match(target.textContent,/監査設定の取得に失敗/);
          const retry=target.querySelector("button");
          assert.equal(retry?.textContent.trim(),"監査設定を再取得");
          await React.act(async()=>retry.click());
          assert.equal(calls.length,4);
          assert.equal(calls[2].init.signal.aborted,true);
          assert.equal(target.querySelector("form"),null);
          assert.match(target.textContent,/読み込み中/);
          await settle(3,200,{settings:fresh});
        }
      }
      if(refreshStatus!==403){
        const form=target.querySelector("form");
        assert.ok(form&&form!==old);
        assert.equal(form.querySelector('input[type="number"]').value,"311","use actual readback, not the submitted value");
        assert.match(target.textContent,acknowledged?/現在の設定を再取得しました/:/保存結果は未確定.*再取得した現在の設定/);
        if(!acknowledged)assert.doesNotMatch(target.textContent,/保存応答を受領|保存しました|PRIVATE_PROVIDER/);
        assert.equal(form.querySelector('button[type="submit"]').disabled,false);
      }
      assert.equal(calls.filter(c=>c.init.method==="POST").length,1);
      assert.deepEqual(calls.map(c=>c.init.method),refreshStatus===503?["GET","POST","GET","GET"]:["GET","POST","GET"]);
      assert.ok(calls.every(c=>c.init.cache==="no-store"&&c.init.credentials==="same-origin"));
      await React.act(async()=>root.unmount());root=undefined;
    }
  }finally{
    if(root)await React.act(async()=>root.unmount());
    if(previousAttachEvent)inputPrototype.attachEvent=previousAttachEvent;else delete inputPrototype.attachEvent;
    if(previousDetachEvent)inputPrototype.detachEvent=previousDetachEvent;else delete inputPrototype.detachEvent;
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 U01: private list receipt stays inside exact query, limit and actor scope", async () => {
  const start = Date.parse("2026-12-02T00:00:00+09:00") / 1000;
  const end = start + 86399;
  const query = parseAuditListQuery("?table=videos&operation=update&actor=op1&record=v1&restore_status=not_restorable&since=2026-12-02&until=2026-12-02&limit=2");
  const valid = { ...sample, limit:2, rows:[row({created_at:end}),row({id:"aud-2",created_at:start})] };
  const variants = [
    [valid,true],
    [{...valid,truncated:true},false],
    [{...valid,rows:[...valid.rows].reverse()},false],
    // Same-second ties are not ordered by ID in CURRENT; allow both orders.
    [{...valid,rows:[row({id:"z",created_at:start}),row({id:"a",created_at:start})]},true],
    [{...valid,rows:[row({id:"a",created_at:start}),row({id:"z",created_at:start})]},true],
    [{...valid,rows:[valid.rows[0]],truncated:true},true],
    [{...valid,rows:[],operators:[],truncated:true},true],
    [{...valid,operators:[]},true],
    [{...valid,limit:50},false],
    [{...valid,rows:[...valid.rows,row({id:"aud-3",created_at:start})]},false],
    [{...valid,rows:[valid.rows[0],valid.rows[0]]},false],
    [{...valid,operators:[...valid.operators,{...valid.operators[0],id:"OTHER_PRIVATE_ACTOR"}]},false],
    [{...valid,rows:[],operators:valid.operators},false],
  ];
  for(const change of [
    {table_name:"events"},{operation:"DELETE"},{actor_user_id:"other"},
    {target_id:"different"},{restore_status:"expired"},
    {created_at:start-1},{created_at:end+1},
  ]) variants.push([{...valid,rows:[{...valid.rows[0],...change}],operators:[]},false]);
  for(const [data,accepted] of variants) {
    assert.equal(validAuditListScope(data,query),accepted);
    let reads=0;
    const result=await createAdminAuditApi(async(url,init)=>{
      reads++;
      assert.equal(url,auditListApiPath(query));
      assert.equal(init.method,"GET");
      return new Response(JSON.stringify(data),{status:200});
    }).list(query);
    assert.equal(result.status,accepted?"ok":"unavailable");
    assert.equal(reads,1);
    if(!accepted)assert.deepEqual(result,{status:"unavailable"});
  }
  // CURRENT and Hono ignore impossible dates instead of applying rollover.
  // An invalid bound does not disable a valid opposite bound.
  const leapDay = "2024-02-29";
  const lower = Date.parse(leapDay+"T00:00:00+09:00")/1000;
  const upper = Date.parse(leapDay+"T23:59:59+09:00")/1000;
  const receipt = created_at => ({...sample,rows:[row({created_at})]});
  for(const invalid of ["2026-02-30","2026-13-01","not-date","1900-02-29","2100-02-29","2000-02-30","2024-00-01","2024-04-31"]) {
    const since=parseAuditListQuery("?since="+invalid);
    const until=parseAuditListQuery("?until="+invalid);
    assert.equal(validAuditListScope(sample,since),true,invalid);
    assert.equal(validAuditListScope(sample,until),true,invalid);
    const upperOnly=parseAuditListQuery("?since="+invalid+"&until="+leapDay);
    const lowerOnly=parseAuditListQuery("?since="+leapDay+"&until="+invalid);
    assert.equal(validAuditListScope(receipt(upper),upperOnly),true,invalid);
    assert.equal(validAuditListScope(receipt(upper+1),upperOnly),false,invalid);
    assert.equal(validAuditListScope(receipt(lower),lowerOnly),true,invalid);
    assert.equal(validAuditListScope(receipt(lower-1),lowerOnly),false,invalid);
  }
  for(const day of ["0000-02-29","1900-02-28","2000-02-29","2024-02-29","2100-03-01","2400-02-29","2026-12-31","9999-12-31"]) {
    const bounds=parseAuditListQuery("?since="+day+"&until="+day);
    const first=Date.parse(day+"T00:00:00+09:00")/1000;
    const last=Date.parse(day+"T23:59:59+09:00")/1000;
    assert.equal(last-first,86399,day);
    for(const [at,accepted] of [[first-1,false],[first,true],[last,true],[last+1,false]]) {
      assert.equal(validAuditListScope(receipt(at),bounds),accepted,day);
    }
  }
});

test("MIG-0733 U03: settings parent retains pending save lock and retires old result across receipt/authority changes", async () => {
  const dom=new JSDOM("<!doctype html><html><body></body></html>",{url:"https://flamenode.test/admin/audit/settings"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","HTMLInputElement","Node","Event"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root,target;
  try {
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    const ok=settings=>({status:"ok",data:{settings}});
    const fresh={...settingsFixture,normal_retention_days:settingsFixture.normal_retention_days===365?364:365};
    for(const transition of ["loading","forbidden","readOnly","new-settings","provider","provider-ABA"]) {
      for(const settle of ["success","business","unavailable","reject"]) {
        const label=transition+"/"+settle;
        target=document.createElement("div");document.body.append(target);root=createRoot(target);
        const calls=[],pending=[],refreshes=[];
        const makeApi=name=>({saveSettings:values=>{
          calls.push({name,values:{...values}});
          return new Promise((resolve,reject)=>pending.push({resolve,reject}));
        }});
        const a=makeApi("A"),b=makeApi("B");
        const render=(state,api=a,readOnly=false,tag="current")=>React.act(async()=>root.render(
          React.createElement(AuditSettingsContent,{state,api,readOnly,refresh:()=>refreshes.push(tag)})));
        const form=()=>target.querySelector("form");
        const button=()=>form().querySelector("button");
        const submit=()=>form().dispatchEvent(new dom.window.Event("submit",{bubbles:true,cancelable:true}));
        await render(ok(settingsFixture),a,false,"retired");
        await React.act(async()=>{submit();submit();});
        assert.equal(calls.length,1,label);
        assert.equal(button().disabled,true,label);
        assert.deepEqual(calls[0],{name:"A",values:settingsFixture},label);
        let expectedApi=a,expectedName="A",expectedSettings=settingsFixture;
        if(transition==="loading"||transition==="forbidden"){
          await render({status:transition});
          assert.equal(form(),null,label);
          await render(ok(settingsFixture));
        }else if(transition==="readOnly"){
          await render(ok(settingsFixture),a,true);
          assert.equal(form(),null,label);
          await render(ok(settingsFixture));
        }else if(transition==="new-settings"){
          expectedSettings=fresh;
          await render(ok(fresh));
        }else{
          await render(ok(settingsFixture),b);
          if(transition==="provider-ABA")await render(ok(settingsFixture),a);
          else{expectedApi=b;expectedName="B";}
        }
        assert.equal(form().querySelector('input[type="number"]').value,String(expectedSettings.normal_retention_days),label);
        assert.equal(button().disabled,true,label);
        await React.act(async()=>{submit();submit();});
        assert.equal(calls.length,1,label+" pending request remains locked");
        await React.act(async()=>{
          if(settle==="reject")pending[0].reject(Error("OLD_ERROR"));
          else if(settle==="success")pending[0].resolve({status:"ok",data:{ok:true,message:"OLD_SUCCESS"}});
          else if(settle==="business")pending[0].resolve({status:"ok",data:{ok:false,message:"OLD_BUSINESS"}});
          else pending[0].resolve({status:"unavailable"});
        });
        assert.deepEqual(refreshes,[],label+" retired callback must not run");
        assert.doesNotMatch(target.textContent,/OLD_|保存しました|設定の更新に失敗しました/,label);
        assert.equal(calls.length,1,label+" no automatic replay");
        assert.equal(button().disabled,false,label);
        // A stable current render must not retire the fresh submission.
        await render(ok(expectedSettings),expectedApi);
        await React.act(async()=>{submit();submit();});
        assert.equal(calls.length,2,label);
        assert.deepEqual(calls[1],{name:expectedName,values:expectedSettings},label);
        await React.act(async()=>pending[1].resolve({status:"ok",data:{ok:true}}));
        assert.deepEqual(refreshes,["current"],label);
        assert.match(target.textContent,/保存しました/,label);
        await React.act(async()=>root.unmount());root=undefined;target.remove();target=undefined;
      }
    }
  } finally {
    if(root)await React.act(async()=>root.unmount());
    target?.remove();
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 U01: submitted audit filters preserve the canonical GET scope", () => {
  for (const view of ["table", "timeline", "cards", "unknown"]) {
    for (const limit of ["", "0", "25", "99.8", "500", "NaN"]) {
      const fields = new Map(Object.entries({
        view, limit, table: " videos ", operation: " update ", actor: " op/1 &?#日本語 ",
        record: " v+1 ", restore_status: "restorable", since: "2026-12-01", until: "2026-12-02",
        operator: "wrong", other: "ignored",
      }));
      const href = auditFilterHref(fields);
      const params = new URLSearchParams(href.split("?")[1]);
      assert.equal(href.split("?")[0], "/admin/audit");
      assert.equal(params.get("actor"), "op/1 &?#日本語");
      assert.equal(params.get("record"), "v+1");
      assert.equal(params.get("table"), "videos");
      assert.equal(params.get("operation"), "UPDATE");
      assert.equal(params.get("restore_status"), "restorable");
      assert.equal(params.get("since"), "2026-12-01");
      assert.equal(params.get("until"), "2026-12-02");
      assert.equal(params.get("operator"), null);
      assert.equal(params.get("other"), null);
      assert.equal(params.get("view"), view === "unknown" ? "table" : view);
      assert.equal(params.get("limit"), ({ "": "50", "0": "50", "25": "25", "99.8": "99", "500": "100", "NaN": "50" })[limit]);
      assert.equal(auditViewHref(parseAuditListQuery(params), parseAuditListQuery(params).view), href);
      assert.equal(auditListApiPath(parseAuditListQuery(params)).includes("view="), false);
    }
  }
  assert.equal(auditFilterHref(new Map([["actor", ""], ["operator", "wrong"], ["limit", "25"]])),
    "/admin/audit?limit=25&view=table");
  assert.equal(auditFilterHref(new Map([["actor", { name: "not-text" }], ["operation", "bogus"]])),
    "/admin/audit?limit=50&view=table");
});

test("MIG-0733 U01/U02: history filters retain uncommon exact table names in the GET form", () => {
  const options = [["videos","videos"],["events","events"]];
  assert.equal(auditFilterOptions("",options),options);
  assert.equal(auditFilterOptions("videos",options),options);
  for (const table of ["event_custom_questions","event_groups","video_custom_answers",
    "legacy_table","日本語/履歴","__proto__","a&b+#c","<img src=x onerror=alert(1)>"]) {
    const query=parseAuditListQuery(new URLSearchParams({table,record:"record/1",view:"cards",limit:"25"}));
    const html=renderToStaticMarkup(React.createElement(AuditListContent,{query,
      state:{status:"loading"},api:{}}));
    const dom=new JSDOM(html);
    try {
      const form=dom.window.document.querySelector("form");
      const select=form.elements.namedItem("table");
      assert.equal(select.value,table);
      assert.equal([...select.options].filter(option=>option.value===table).length,1);
      assert.equal(select.selectedOptions[0].textContent,table);
      assert.equal(form.querySelector("img"),null);
      const submitted=parseAuditListQuery(new URL(auditFilterHref(new dom.window.FormData(form)),
        "https://flamenode.test").search);
      assert.equal(submitted.table,table);
      assert.equal(submitted.record,"record/1");
      assert.equal(submitted.view,"cards");
      assert.equal(submitted.limit,25);
      select.value="";
      assert.equal(parseAuditListQuery(new URL(auditFilterHref(new dom.window.FormData(form)),
        "https://flamenode.test").search).table,"");
      select.value="videos";
      assert.equal(parseAuditListQuery(new URL(auditFilterHref(new dom.window.FormData(form)),
        "https://flamenode.test").search).table,"videos");
    } finally {dom.window.close();}
    assert.deepEqual(auditFilterOptions(table,options),[...options,[table,table]]);
    assert.deepEqual(options,[["videos","videos"],["events","events"]]);
  }
});

test("MIG-0733 U01/U02: mounted history scope survives submit, view switch, retry and explicit clearing", async () => {
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:"https://flamenode.test/admin/audit"});
  const keys=["window","document","navigator","HTMLElement","Node","Event","FormData","IS_REACT_ACT_ENVIRONMENT"];
  const previous=new Map(keys.map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
  const table="event_custom_questions",record="legacy/1";
  const href="/admin/audit?table="+table+"&record="+encodeURIComponent(record)+"&limit=25&view=table";
  const pending=[];
  const fetchFn=(url,init)=>new Promise(resolve=>pending.push({url,init,resolve}));
  let root;
  try {
    for(const key of keys)Object.defineProperty(globalThis,key,{configurable:true,writable:true,
      value:key==="window"?dom.window:key==="IS_REACT_ACT_ENVIRONMENT"?true:dom.window[key]});
    const target=document.getElementById("root");
    root=createRoot(target);
    const submit=()=>React.act(async()=>target.querySelector("form").dispatchEvent(
      new dom.window.Event("submit",{bubbles:true,cancelable:true})));
    const click=label=>React.act(async()=>{
      const link=[...target.querySelectorAll("a,button")].find(el=>el.textContent.trim()===label);
      assert.ok(link,label);
      link.dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true,button:0}));
    });
    const settle=(index,status,body)=>React.act(async()=>pending[index].resolve(new Response(JSON.stringify(body),
      {status,headers:{"content-type":"application/json"}})));
    const receipt={...sample,limit:25,rows:[row({table_name:table,target_id:record})]};
    await React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:[href]},
      React.createElement(AuditList,{fetchFn}))));
    const exact="/api/admin-read/audit?table="+table+"&record="+encodeURIComponent(record)+"&limit=25";
    assert.equal(pending[0].url,exact);
    await settle(0,200,receipt);
    assert.equal(target.querySelector('select[name="table"]').value,table);
    await submit();
    assert.equal(pending.length,2);
    assert.equal(pending[1].url,exact);
    assert.equal(pending[0].init.signal.aborted,true);
    await settle(1,200,receipt);
    await click("カード");
    assert.equal(pending[2].url,exact);
    assert.equal(target.querySelector('select[name="table"]').value,table);
    await settle(2,503,{});
    await click("再読み込み");
    assert.equal(pending[3].url,exact);
    await settle(3,200,receipt);
    target.querySelector('select[name="table"]').value="";
    await submit();
    assert.equal(pending[4].url,"/api/admin-read/audit?record="+encodeURIComponent(record)+"&limit=25");
    assert.equal(pending[3].init.signal.aborted,true);
    assert.equal(target.querySelector('select[name="table"]').value,"");
    assert.equal([...target.querySelector('select[name="table"]').options].some(o=>o.value===table),false);
    assert.ok(pending.every(call=>call.init.method==="GET"&&call.init.cache==="no-store"));
    assert.equal(pending.length,5);
  } finally {
    if(root)await React.act(async()=>root.unmount());
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 U01: mounted filter, view switch and retry stay inside the audit SPA", async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>',
    { url: "https://flamenode.test/admin/audit" });
  const globals = Object.fromEntries(["window","document","navigator","HTMLElement","Node","Event","FormData"].map(
    k => [k, k === "window" ? dom.window : dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const previous = new Map(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root;
  const pending = [];
  const fetchFn = (url,init) => new Promise(resolve => pending.push({url,init,resolve}));
  const json = (status,body) => new Response(JSON.stringify(body),{status});
  function Probe() {
    const location = useLocation();
    return React.createElement("output",{id:"route"},location.pathname+location.search);
  }
  try {
    for (const [k,v] of Object.entries(globals)) Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    const target = document.getElementById("root");
    root = createRoot(target);
    const settle = (index,status,body) => React.act(async () => pending[index].resolve(json(status,body)));
    const submit = () => React.act(async () => target.querySelector("form").dispatchEvent(
      new dom.window.Event("submit",{bubbles:true,cancelable:true})));
    const click = label => React.act(async () => {
      const link = [...target.querySelectorAll("a,button")].find(el => el.textContent.trim() === label);
      assert.ok(link,label);
      link.dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true,button:0}));
    });
    const marker = actor => ({...sample,limit:25,rows:[row({actor_user_id:actor,
      actor_snapshot_json:JSON.stringify({discord_name:actor,x_name:null,x_user_id:null})})],operators:[]});
    await React.act(async () => root.render(React.createElement(MemoryRouter,
      {initialEntries:["/admin/audit?operator=OLD_ACTOR&limit=25"]},
      React.createElement(Probe),React.createElement(Routes,null,
        React.createElement(Route,{path:"/admin/audit",element:React.createElement(AuditList,{fetchFn})}),
        React.createElement(Route,{path:"/admin/audit/restore",element:React.createElement("p",null,"RESTORE_ROUTE")})))));
    assert.equal(pending[0].url,"/api/admin-read/audit?actor=OLD_ACTOR&limit=25");
    await settle(0,200,marker("OLD_ACTOR"));
    assert.match(target.textContent,/OLD_ACTOR/);
    target.querySelector('input[name="actor"]').value = " NEW/ACTOR &?# ";
    await submit();
    const apiPath = "/api/admin-read/audit?actor=NEW%2FACTOR+%26%3F%23&limit=25";
    const href = "/admin/audit?actor=NEW%2FACTOR+%26%3F%23&limit=25&view=table";
    assert.equal(target.querySelector("#route").textContent,href);
    assert.equal(pending.length,2);
    assert.equal(pending[1].url,apiPath);
    assert.equal(pending[0].init.signal.aborted,true);
    assert.doesNotMatch(target.textContent,/OLD_ACTOR/);
    await settle(1,200,marker("NEW/ACTOR &?#"));
    assert.match(target.textContent,/NEW\/ACTOR &\?#/);
    await click("カード");
    assert.equal(target.querySelector("#route").textContent,href.replace("view=table","view=cards"));
    assert.equal(pending.length,3);
    assert.equal(pending[2].url,apiPath);
    assert.equal(pending[1].init.signal.aborted,true);
    await settle(2,503,{});
    assert.doesNotMatch(target.textContent,/NEW\/ACTOR &\?#/);
    assert.match(target.textContent,/監査ログの取得に失敗/);
    await click("再読み込み");
    assert.equal(pending.length,4);
    assert.equal(pending[3].url,apiPath);
    assert.equal(pending[2].init.signal.aborted,true);
    await settle(3,200,marker("NEW/ACTOR &?#"));
    assert.equal(target.querySelector('[role="tab"][aria-selected="true"]').textContent,"カード");
    await submit(); // Explicit submit of the same normalized query is a new read.
    assert.equal(pending.length,5);
    assert.equal(pending[4].url,apiPath);
    assert.equal(pending[3].init.signal.aborted,true);
    const slotRow=row({table_name:"slots",target_id:"slot/1 &?#",actor_user_id:"NEW/ACTOR &?#"});
    await settle(4,200,{...sample,limit:25,rows:[slotRow],operators:[]});
    await click("管理");
    assert.equal(target.querySelector("#route").textContent,"/admin/audit?table=slots&record=slot%2F1%20%26%3F%23");
    assert.equal(pending.length,6);
    assert.equal(pending[5].url,"/api/admin-read/audit?table=slots&record=slot%2F1+%26%3F%23&limit=50");
    assert.equal(pending[4].init.signal.aborted,true);
    assert.doesNotMatch(target.textContent,/NEW\/ACTOR/);
    await settle(5,200,{...sample,rows:[slotRow],operators:[]});
    await click("復元履歴");
    assert.match(target.textContent,/RESTORE_ROUTE/);
    assert.equal(target.querySelector("#route").textContent,"/admin/audit/restore");
    assert.equal(pending[5].init.signal.aborted,true);
    assert.equal(dom.window.location.href,"https://flamenode.test/admin/audit");
    assert.ok(pending.every(call=>call.init.method==="GET"&&call.init.cache==="no-store"&&call.init.credentials==="same-origin"));
  } finally {
    if(root)await React.act(async()=>root.unmount());
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 U02/U03: mounted audit navigation and explicit recovery use fresh GETs, not document reload", async () => {
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:"https://flamenode.test/admin/audit/restore"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","Node","Event"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  const pending=[],frames=[];
  const fetchFn=(url,init)=>new Promise(resolve=>pending.push({url,init,resolve}));
  const json=(status,body)=>new Response(JSON.stringify(body),{status});
  let root;
  try{
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    const target=document.getElementById("root");
    root=createRoot(target);
    function Probe(){const loc=useLocation();return React.createElement("output",{id:"route"},loc.pathname+loc.search);}
    const click=label=>React.act(async()=>{
      const el=[...target.querySelectorAll("a,button")].find(x=>typeof label==="string"?x.textContent.trim()===label:label.test(x.textContent.trim()));
      assert.ok(el,String(label));
      el.dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true,button:0}));
    });
    const settle=(i,status,body)=>React.act(async()=>pending[i].resolve(json(status,body)));
    const path=(i,expected)=>assert.equal(pending[i]?.url,expected);
    const runBody={runs:[{id:"run1",audit_log_id:"aud-1",status:"failed",executed_at:1735776000,
      executed_by_user_id:"admin",reason:"RUN_MARKER",error_message:"fixture error",log:null}]};
    const meta=(id,reason)=>({...detailFixture,row:{...detailFixture.row,id,reason},
      payload:{before:7,after:null,inverse:null},prev:id==="aud-1"?detailFixture.prev:null,next:id==="aud-1"?detailFixture.next:null});
    await React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:["/admin/audit/restore"]},
      React.createElement(Probe),
      React.createElement(React.Profiler,{id:"audit",onRender:()=>frames.push(target.textContent)},
        React.createElement(Routes,null,
          React.createElement(Route,{path:"/admin/audit",element:React.createElement(AuditList,{fetchFn})}),
          React.createElement(Route,{path:"/admin/audit/restore",element:React.createElement(AuditRestoreRuns,{fetchFn})}),
          React.createElement(Route,{path:"/admin/audit/settings",element:React.createElement(AuditSettings,{fetchFn})}),
          React.createElement(Route,{path:"/admin/audit/:id",element:React.createElement(AdminAuditDetailRoute,{fetchFn})}))))));
    path(0,"/api/admin-read/audit/restore");
    await settle(0,503,{});
    await click("復元履歴を再取得");
    path(1,"/api/admin-read/audit/restore");
    assert.equal(pending[0].init.signal.aborted,true);
    assert.match(target.textContent,/読み込み中/);
    await settle(1,200,runBody);
    assert.match(target.textContent,/RUN_MARKER/);
    await click("aud-1");
    assert.equal(target.querySelector("#route").textContent,"/admin/audit/aud-1");
    path(2,"/api/admin-read/audit/aud-1");
    assert.equal(pending[1].init.signal.aborted,true);
    await settle(2,200,meta("aud-1","OLD_META"));
    path(3,"/api/admin-read/audit/aud-1/payload/before?offset=0");
    await settle(3,503,{});
    assert.match(target.textContent,/OLD_META/);
    assert.match(target.textContent,/JSONの取得に失敗/);
    assert.equal(target.querySelector('section[aria-label="before"]'),null);
    const from=frames.length;
    await click("監査ログを再取得");
    path(4,"/api/admin-read/audit/aud-1");
    assert.equal(pending[2].init.signal.aborted,true);
    assert.equal(pending[3].init.signal.aborted,true);
    assert.ok(frames.slice(from).every(frame=>!frame.includes("OLD_META")));
    assert.equal(pending.length,5,"do not issue payload requests before reauthorization");
    await settle(4,200,meta("aud-1","FRESH_META"));
    path(5,"/api/admin-read/audit/aud-1/payload/before?offset=0");
    await settle(5,200,{field:"before",offset:0,total:7,chunk:'{"a":1}',nextOffset:null});
    assert.match(target.textContent,/FRESH_META/);
    assert.match(target.querySelector('section[aria-label="before"] pre').textContent,/"a": 1/);
    assert.equal(target.querySelector("form"),null,"restore remains disabled");
    await click(/^前 \(/);
    assert.equal(target.querySelector("#route").textContent,"/admin/audit/aud-0");
    path(6,"/api/admin-read/audit/aud-0");
    assert.equal(pending[5].init.signal.aborted,true);
    assert.doesNotMatch(target.textContent,/FRESH_META/);
    await settle(6,503,{});
    await click("監査ログを再取得");
    path(7,"/api/admin-read/audit/aud-0");
    await settle(7,403,{});
    assert.match(target.textContent,/閲覧権限/);
    assert.ok(![...target.querySelectorAll("button")].some(b=>b.textContent==="監査ログを再取得"));
    await click("監査ログ一覧へ");
    assert.equal(target.querySelector("#route").textContent,"/admin/audit");
    path(8,"/api/admin-read/audit?limit=50");
    await settle(8,200,sample);
    await click("監査設定");
    path(9,"/api/admin-read/audit-settings");
    assert.equal(target.querySelector("#route").textContent,"/admin/audit/settings");
    await settle(9,503,{});
    await click("監査設定を再取得");
    path(10,"/api/admin-read/audit-settings");
    assert.equal(pending[9].init.signal.aborted,true);
    await settle(10,200,{settings:settingsFixture});
    assert.match(target.textContent,/現在値のみ表示/);
    assert.equal(target.querySelector("form"),null);
    await click("復元履歴");
    path(11,"/api/admin-read/audit/restore");
    assert.equal(pending[10].init.signal.aborted,true);
    await settle(11,200,{runs:[]});
    assert.match(target.textContent,/復元履歴はまだありません/);
    assert.equal(pending.length,12);
    assert.equal(dom.window.location.href,"https://flamenode.test/admin/audit/restore");
    assert.ok(pending.every(({init})=>init.method==="GET"&&init.cache==="no-store"&&init.credentials==="same-origin"&&init.redirect==="error"));
  }finally{
    if(root)await React.act(async()=>root.unmount());
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});



test("MIG-0733 U02: target-ID history link navigates through the mounted Ops router", async () => {
  const dom=new JSDOM('<!doctype html><div id="root"></div>',{url:"https://flamenode.test/admin/audit/aud-1"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","Node","Event"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  const pending=[];
  const fetchFn=(url,init)=>new Promise(resolve=>pending.push({url,init,resolve}));
  let root;
  try{
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    const target=document.getElementById("root");
    root=createRoot(target);
    function Probe(){const loc=useLocation();return React.createElement("output",{id:"route"},loc.pathname+loc.search);}
    await React.act(async()=>root.render(React.createElement(MemoryRouter,{initialEntries:["/admin/audit/aud-1"]},
      React.createElement(Probe),React.createElement(Routes,null,
        React.createElement(Route,{path:"/admin/audit",element:React.createElement(AuditList,{fetchFn})}),
        React.createElement(Route,{path:"/admin/audit/:id",element:React.createElement(AdminAuditDetailRoute,{fetchFn})})))));
    assert.equal(pending[0].url,"/api/admin-read/audit/aud-1");
    const targetId="v/1 &?#";
    const detail={...detailFixture,row:{...detailFixture.row,target_id:targetId,reason:"DETAIL_MARKER",payload_size_bytes:0},
      payload:{before:null,after:null,inverse:null},prev:null,next:null};
    await React.act(async()=>pending[0].resolve(new Response(JSON.stringify(detail),{status:200})));
    assert.match(target.textContent,/DETAIL_MARKER/);
    const link=[...target.querySelectorAll('section[aria-label="基本情報"] a')].find(a=>a.textContent===targetId);
    assert.ok(link);
    const href="/admin/audit?table="+encodeURIComponent(detail.row.table_name)+"&record="+encodeURIComponent(targetId);
    assert.equal(link.getAttribute("href"),href);
    await React.act(async()=>link.dispatchEvent(new dom.window.MouseEvent("click",{bubbles:true,cancelable:true,button:0})));
    assert.equal(target.querySelector("#route").textContent,href);
    assert.equal(pending.length,2);
    const expected=new URLSearchParams({table:detail.row.table_name,record:targetId,limit:"50"});
    assert.equal(pending[1].url,"/api/admin-read/audit?"+expected.toString());
    assert.equal(pending[0].init.signal.aborted,true);
    assert.doesNotMatch(target.textContent,/DETAIL_MARKER/);
    await React.act(async()=>pending[1].resolve(new Response(JSON.stringify({...sample,rows:[],operators:[]}),{status:200})));
    assert.match(target.textContent,/該当する監査ログはありません/);
    assert.equal(target.querySelector('input[name="record"]').value,targetId);
    assert.equal(dom.window.location.href,"https://flamenode.test/admin/audit/aud-1");
    assert.ok(pending.every(({init})=>init.method==="GET"&&init.cache==="no-store"&&init.credentials==="same-origin"));
  }finally{
    if(root)await React.act(async()=>root.unmount());
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 U02: audit dry run and restore cannot normalize to another stored audit ID",async()=>{
  const invalid=[""," "," aud-1","aud-1 ","\u00a0aud-1","aud-1\ufeff","\u3000aud-1","\ud800","a\udc00","a\ud800b",null,undefined,1];
  const exact=["aud-1","a/b","a b","日本語😀","literal%2F","a?b#c",".","..","UPPER","a\uFFFD","a@b"];
  let calls=0;
  const api=createAdminAuditApi(async(path,init)=>{
    calls++;
    const body=JSON.parse(init.body);
    assert.ok(exact.includes(body.audit_id));
    assert.equal(init.method,"POST");
    if(path==="/api/admin/audit/dry-run"){
      assert.deepEqual(body,{audit_id:body.audit_id,reason:"reason"});
      return new Response(JSON.stringify({ok:true,diff:{current:null,target:{id:"fixture"},conflicts:[]}}),{status:200,headers:{"content-type":"application/json"}});
    }
    assert.equal(path,"/api/admin/audit/restore");
    assert.equal(init.redirect,"error");
    assert.deepEqual(body,{audit_id:body.audit_id,reason:"reason",confirm_text:"RESTORE "+body.audit_id,force_overwrite:"0"});
    return new Response(JSON.stringify({ok:true,restore_run_id:"run-1"}),{status:200,headers:{"content-type":"application/json"}});
  });
  for(const id of invalid){
    assert.equal(validAuditMutationId(id),false);
    for(const result of [await api.dryRun(id,"reason"),await api.restore(id,"reason","RESTORE "+id,false)]){
      assert.deepEqual(result,{status:"ok",data:{ok:false,message:"操作できない監査ログIDです。"}});
    }
  }
  assert.equal(calls,0);
  for(const id of exact){
    assert.equal(validAuditMutationId(id),true);
    assert.equal((await api.dryRun(id," reason ")).data.ok,true);
    assert.equal((await api.restore(id,"reason","RESTORE "+id,false)).data.ok,true);
  }
  assert.equal(calls,exact.length*2);
  for(const force of ["0","1",0,1,null,undefined,{},[]]){
    const result=await api.restore("aud-1","reason","RESTORE aud-1",force);
    assert.equal(result.status,"ok");
    assert.equal(result.data.ok,false);
  }
  assert.equal(calls,exact.length*2,"truthy values are not explicit force confirmation");
  for(const reason of [null,undefined,1]){
    assert.equal((await api.restore("aud-1",reason,"RESTORE aud-1",false)).data.ok,false);
  }
  assert.equal(calls,exact.length*2);
});

test("MIG-0733 U02: unaddressable audit IDs retain read-only form notice without dry run or restore",()=>{
  const api={dryRun(){assert.fail("SSR must not call dry run")},restore(){assert.fail("SSR must not restore")}};
  for(const auditId of [""," "," aud-1","aud-1 ","\u00a0aud-1","aud-1\ufeff","\ud800","a\udc00"]){
    const html=renderToStaticMarkup(React.createElement(AuditRestoreForm,{auditId,restoreStatus:"restorable",api}));
    assert.match(html,/操作できない監査ログIDです/);
    assert.doesNotMatch(html,/<form\b|<textarea\b|<input\b|競合チェック実行|リストア実行/);
  }
  for(const auditId of ["aud-1","a b","日本語😀","a/b","literal%2F"]){
    const html=renderToStaticMarkup(React.createElement(AuditRestoreForm,{auditId,restoreStatus:"restorable",api}));
    assert.match(html,/<form\b/);
    assert.match(html,/競合チェック実行/);
  }
});

test("MIG-0733 U02: direct detail presenter rejects foreign metadata before starting payload or restore",async()=>{
  const dom=new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>",{url:"https://flamenode.test/admin/audit/aud-1"});
  const globals=Object.fromEntries(["window","document","navigator","HTMLElement","Node","Event"].map(k=>[k,k==="window"?dom.window:dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT=true;
  const previous=new Map(Object.keys(globals).map(k=>[k,Object.getOwnPropertyDescriptor(globalThis,k)]));
  let root;
  try{
    for(const [k,v] of Object.entries(globals))Object.defineProperty(globalThis,k,{configurable:true,writable:true,value:v});
    const target=document.getElementById("root");
    root=createRoot(target);
    let reads=0,retries=0;
    const api={payload:async()=>{reads++;return {status:"ok",data:"{}"}},dryRun(){assert.fail("unexpected dry run")},restore(){assert.fail("unexpected restore")}};
    const base={...detailFixture,payload:{before:2,after:null,inverse:null}};
    const render=(id,data)=>React.act(async()=>root.render(React.createElement(AuditDetailContent,{id,state:{status:"ok",data},api,allowRestore:true,onRetry:()=>retries++})));
    await render("aud-1",{...base,row:{...base.row,id:"FOREIGN_AUDIT",reason:"FOREIGN_REASON"}});
    assert.match(target.textContent,/監査ログの詳細を取得できません/);
    assert.doesNotMatch(target.textContent,/FOREIGN_AUDIT|FOREIGN_REASON|リストア実行/);
    assert.equal(reads,0);assert.equal(target.querySelector("form"),null);
    await React.act(async()=>target.querySelector("button").click());
    assert.equal(retries,1);
    await render("aud-1",base);
    assert.equal(reads,1);assert.match(target.textContent,/監査ログ aud-1/);
    assert.equal(target.querySelectorAll('section[aria-label="リストア"] form').length,2);
    await render(" aud-1",{...base,row:{...base.row,id:" aud-1"}});
    assert.equal(reads,2);
    assert.match(target.textContent,/操作できない監査ログIDです/);
    assert.equal(target.querySelector("form"),null);
    await render("aud-1",{...base,row:{...base.row,id:"FOREIGN_AUDIT"}});
    assert.equal(reads,2);assert.doesNotMatch(target.textContent,/FOREIGN_AUDIT|操作できない監査ログID/);
  }finally{
    if(root)await React.act(async()=>root.unmount());
    for(const [k,v] of previous){if(v)Object.defineProperty(globalThis,k,v);else delete globalThis[k];}
    dom.window.close();
  }
});

test("MIG-0733 U02: dry-run requires a direct final receipt and a complete success diff",async()=>{
  const diff={current:{title:"current"},target:{title:"old"},conflicts:["title"]};
  const payloads=[
    {ok:true,diff},{ok:true},{ok:true,diff:null},{ok:false,message:"domain failure"},
    {ok:false,message:"conflict",diff},{ok:false,diff:{current:null,target:null,conflicts:[1]}},
  ];
  for(const type of ["basic","cors","default","opaque","opaqueredirect","error"]){
    for(const status of [0,200,201,204,299,300,302,399,400,401,403,404,409,413,429,500,503,599,600,401.5]){
      for(const redirected of [false,true])for(const ok of [false,true])for(const payload of payloads){
        let calls=0,reads=0;
        const api=createAdminAuditApi(async(path,init)=>{
          calls++;
          assert.equal(path,"/api/admin/audit/dry-run");
          assert.equal(init.method,"POST");
          assert.equal(init.redirect,"error");
          assert.equal(init.cache,"no-store");
          assert.equal(init.credentials,"same-origin");
          assert.deepEqual(JSON.parse(init.body),{audit_id:"aud-1",reason:"reason"});
          return {type,status,redirected,ok,headers:new Headers({"content-type":"application/json"}),json:async()=>{reads++;return payload}};
        });
        const direct=!redirected&&!["opaque","opaqueredirect","error"].includes(type)&&Number.isInteger(status)&&
          (status===200||(status>=400&&status<=599))&&ok===(status===200);
        const valid=payload===payloads[0]||payload===payloads[3]||payload===payloads[4];
        const expected=!direct?{status:"unavailable"}:status===401?{status:"anonymous"}:
          valid&&(!payload.ok||status===200)?{status:"ok",data:payload}:{status:"unavailable"};
        assert.deepEqual(await api.dryRun("aud-1"," reason "),expected);
        assert.equal(calls,1);
        assert.equal(reads,direct&&status!==401?1:0);
      }
    }
  }
});

test("MIG-0733 U03: SA-009 direct final receipt must prove success or preflight rejection", async()=>{
  for(const status of [0,200,202,206,301,400,401,403,409,413,429,500,503]){
    for(const ok of [true,false,"true",undefined]){
      for(const type of ["basic","opaque","error"]){
        for(const redirected of [false,true]){
          for(const range of [null,"","bytes 0-1/2"]){
            for(const bodyOk of [true,false]){
              let calls=0,reads=0;
              const adapter=createAdminAuditApi(async(path,init)=>{
                calls++;
                assert.equal(path,"/api/admin/audit/settings");
                assert.equal(init.method,"POST");
                assert.equal(init.redirect,"error");
                assert.equal(init.credentials,"same-origin");
                assert.equal(init.cache,"no-store");
                assert.deepEqual(JSON.parse(init.body),settingsFixture);
                return {status,ok,type,redirected,headers:{get:(name)=>name.toLowerCase()==="content-type"?"application/json":range},
                  json:async()=>{reads++;return {ok:bodyOk,message:"fixture"}}};
              });
              const direct=!redirected&&type==="basic"&&[200,400,401,413].includes(status)&&
                ok===(status===200)&&(status===401||range===null);
              const expected=!direct?"unavailable":status===401?"anonymous":
                bodyOk===(status===200)?"ok":"unavailable";
              const result=await adapter.saveSettings(settingsFixture);
              assert.equal(result.status,expected);
              assert.equal(calls,1);
              assert.equal(reads,direct&&status!==401?1:0);
              if(expected==="ok")assert.equal(result.data.ok,bodyOk);
            }
          }
        }
      }
    }
  }
});

test("MIG-0733 U02/U03: range-marked audit POSTs cannot certify preview, restore or settings results", async () => {
  const diff = { current: { title: "current" }, target: { title: "old" }, conflicts: ["title"] };
  const unknown = { ok: false, message: "復元状態を確定できませんでした。監査ログを再取得してください。", restore_run_id: "run-unknown" };
  const operations = [
    { path: "dry-run", invoke: api => api.dryRun("aud-1", "reason"), success: { ok: true, diff },
      admitted: [200,400,403,409,413,500,503] },
    { path: "restore", invoke: api => api.restore("aud-1", "reason", "RESTORE aud-1", false),
      success: { ok: true, restore_run_id: "run-1", diff }, admitted: [200,400,403,409,413] },
    { path: "settings", invoke: api => api.saveSettings(settingsFixture),
      success: { ok: true }, admitted: [200,400,413] },
  ];
  for (const operation of operations) {
    for (const status of [200,400,401,403,409,413,500,503]) {
      for (const range of [null, "", "bytes 0-9/100", "bytes */100"]) {
        for (const domainOk of [true, false]) {
          const body = domainOk ? operation.success : { ok: false, message: "rejected" };
          let calls = 0, reads = 0;
          const api = createAdminAuditApi(async (path, init) => {
            calls++;
            assert.equal(path, "/api/admin/audit/" + operation.path);
            assert.equal(init.method, "POST");
            assert.equal(init.redirect, "error");
            assert.equal(init.cache, "no-store");
            assert.equal(init.credentials, "same-origin");
            const headers = new Headers({ "content-type": "application/json" });
            if (range !== null) headers.set("content-range", range);
            return { status, ok: status === 200, redirected: false, type: "basic", headers,
              json: async () => { reads++; return body; } };
          });
          const inspect = range === null && operation.admitted.includes(status);
          const accepted = inspect && (operation.path === "settings" ? domainOk === (status === 200) :
            !domainOk || status === 200);
          const expected = status === 401 ? { status: "anonymous" } :
            accepted ? { status: "ok", data: body } : { status: "unavailable" };
          const actual = await operation.invoke(api);
          assert.deepEqual(actual, expected);
          assert.equal(calls, 1);
          assert.equal(reads, inspect ? 1 : 0);
          if (operation.path === "restore") {
            assert.equal(auditRestoreNeedsReadback(actual),
              actual.status === "unavailable" || actual.status === "ok" && domainOk);
          }
        }
      }
    }
  }
  for (const range of [null, ""]) {
    const actual = await createAdminAuditApi(async () => ({
      status: 200, ok: true, type: "basic",
      headers: new Headers(range === null ? { "content-type": "application/json" } : { "content-type": "application/json", "Content-Range": range }),
      json: async () => unknown,
    })).restore("aud-1", "reason", "RESTORE aud-1", false);
    assert.deepEqual(actual, range === null ? { status: "ok", data: unknown } : { status: "unavailable" });
    assert.equal(auditRestoreNeedsReadback(actual), true);
  }
});

test("MIG-0733 U01: the admitted list scope is fixed at dispatch even if the caller mutates its query",async()=>{
  const date=1735689600;
  const defaults=parseAuditListQuery("?limit=50");
  const cases=[
    ["table","videos","events",{table_name:"events"}],
    ["operation","UPDATE","DELETE",{operation:"DELETE"}],
    ["actor","op1","op2",{actor_user_id:"op2"}],
    ["record","v1","v2",{target_id:"v2"}],
    ["restore_status","not_restorable","expired",{restore_status:"expired"}],
    ["since","2025-01-01","2024-01-01",{created_at:date-86400}],
    ["until","2025-01-01","2026-01-01",{created_at:date+86400}],
    ["limit",50,1,{}],
  ];
  for(const [key,initial,replacement,foreign] of cases)for(const useForeign of [false,true]){
    const query={...defaults,[key]:initial};
    const path=auditListApiPath(query);
    const payload=useForeign?{...sample,limit:key==="limit"?replacement:50,
      rows:[row(foreign)],operators:[]}:sample;
    let calls=0;
    const result=await createAdminAuditApi(async(url,init)=>{
      calls++;
      assert.equal(url,path);
      assert.equal(init.method,"GET");
      query[key]=replacement;
      return new Response(JSON.stringify(payload),{status:200,headers:{"content-type":"application/json"}});
    }).list(query);
    assert.equal(result.status,useForeign?"unavailable":"ok",key);
    assert.equal(calls,1);
    if(useForeign)assert.deepEqual(result,{status:"unavailable"});
    else assert.equal(result.data.rows[0].id,"aud-1");
  }
});

test("MIG-0733 U01/U02/U03: all five audit GET consumers retire a cancelled decoded receipt",async()=>{
  const reads=[
    ["list",a=>a.list(parseAuditListQuery("?limit=50"),controller.signal),sample,"/api/admin-read/audit?limit=50"],
    ["detail",a=>a.detail("aud-1",controller.signal),detailFixture,"/api/admin-read/audit/aud-1"],
    ["runs",a=>a.runs(controller.signal),{runs:[]},"/api/admin-read/audit/restore"],
    ["settings",a=>a.settings(controller.signal),{settings:settingsFixture},"/api/admin-read/audit-settings"],
    ["payload",a=>a.payload("aud-1","before",controller.signal,1),{field:"before",offset:0,total:1,chunk:"x",nextOffset:null},"/api/admin-read/audit/aud-1/payload/before?offset=0"],
  ];
  let controller;
  for(const [name,invoke,payload,path] of reads)for(const delay of [0,2,3]){
    // Two queued microtasks retire the shared mapper result; the third
    // exercises detail/history's additional validated mapper boundary.
    // Three is after the final admission for one-await consumers.
    if(delay===3&&name!=="detail"&&name!=="runs")continue;
    controller=new AbortController();
    let calls=0,bodyReads=0;
    const api=createAdminAuditApi(async(url,init)=>{
      calls++;
      assert.equal(url,path);
      assert.ok(init.signal instanceof AbortSignal);assert.equal(init.signal.aborted,controller.signal.aborted);
      return {status:200,ok:true,type:"basic",redirected:false,
        headers:new Headers({"content-type":"application/json"}),json:()=>{
          bodyReads++;
          if(delay===2)void Promise.resolve().then(()=>Promise.resolve().then(()=>controller.abort()));
          if(delay===3)void Promise.resolve().then(()=>Promise.resolve().then(()=>Promise.resolve().then(()=>controller.abort())));
          return Promise.resolve(payload);
        }};
    });
    const result=await invoke(api);
    assert.equal(result.status,delay?"unavailable":"ok",name+" "+delay);
    assert.equal(calls,1);assert.equal(bodyReads,1);
  }
});

test("MIG-0733 U02: cancelling an unpinned SQL-NULL receipt or a nonfinal payload never admits data or dispatches another page",async()=>{
  for(const status of [200,404])for(const cancel of [false,true]){
    const controller=new AbortController();
    let calls=0;
    const chunk="x".repeat(12000);
    const result=await createAdminAuditApi(async(path,init)=>{
      calls++;
      assert.ok(init.signal instanceof AbortSignal);assert.equal(init.signal.aborted,controller.signal.aborted);
      if(status===404){
        if(cancel)void Promise.resolve().then(()=>Promise.resolve().then(()=>Promise.resolve().then(()=>controller.abort())));
        return {status:404,ok:false,type:"basic",redirected:false,headers:new Headers(),json:()=>{throw Error("no body")}};
      }
      if(calls===1)return {status:200,ok:true,type:"basic",redirected:false,headers:new Headers(),
        json:()=>{
          if(cancel)void Promise.resolve().then(()=>Promise.resolve().then(()=>controller.abort()));
          return Promise.resolve({field:"before",offset:0,total:12001,chunk,nextOffset:12000});
        }};
      assert.match(path,/offset=12000$/);
      return new Response(JSON.stringify({field:"before",offset:12000,total:12001,chunk:"y",nextOffset:null}),{status:200});
    }).payload("aud-1","before",controller.signal);
    assert.deepEqual(result,cancel?{status:"unavailable"}:{status:"ok",data:status===404?null:chunk+"y"});
    assert.equal(calls,cancel||status===404?1:2);
  }
});

test("MIG-0733 U03b: dry-run, restore and settings retire stalled final JSON bodies", async () => {
  const patch = {
    normal_retention_days: 30,
    restorable_retention_days: 90,
    long_audit_retention_days: 365,
    max_payload_bytes: 100000,
    compact_after_days: 30,
  };
  const cases = [
    ["dry-run", api => api.dryRun("aud-1", "operator reason")],
    ["restore", api => api.restore("aud-1", "operator reason", "RESTORE aud-1", false)],
    ["settings", api => api.saveSettings(patch)],
  ];
  for (const [name, invoke] of cases) {
    let calls = 0;
    let bodyReads = 0;
    let signal;
    const api = createAdminAuditApi(async (_path, init) => {
      calls++;
      assert.equal(init.method, "POST", name);
      assert.equal(init.redirect, "error", name);
      signal = init.signal;
      return {
        status: 200,
        ok: true,
        type: "basic",
        redirected: false,
        headers: { get: (h) => h.toLowerCase() === "content-type" ? "application/json" : null },
        json() {
          bodyReads++;
          return new Promise(() => {});
        },
      };
    }, 5);
    const result = await invoke(api);
    assert.deepEqual(result, {status:"unavailable"}, name);
    assert.equal(calls, 1, name + " must not replay a write");
    assert.equal(bodyReads, 1, name + " reads the final body once");
    assert.ok(signal instanceof AbortSignal, name);
    assert.equal(signal.aborted, true, name + " aborts the stalled body");
    if (name === "restore") assert.equal(auditRestoreNeedsReadback(result), true);
  }

  let fastSignal;
  const fast = createAdminAuditApi(async (_path, init) => {
    fastSignal = init.signal;
    return new Response(JSON.stringify({ok:true}), {status:200,headers:{"content-type":"application/json"}});
  }, 50);
  assert.deepEqual(await fast.saveSettings(patch), {status:"ok",data:{ok:true}});
  assert.equal(fastSignal.aborted, false, "a timely receipt clears the deadline");
});


test("MIG-0733 P2-1: payload enforces closed-set field validation and O(1) bounded width without Array.from", async () => {
  let calls = 0;
  const api = createAdminAuditApi(async () => {
    calls++;
    return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers: { "content-type": "application/json" } });
  });
  for (const invalidField of ["", "BEFORE", "unknown", "before/../after", "__proto__", "constructor", null, undefined, 123]) {
    assert.deepEqual(await api.payload("aud-1", invalidField), { status: "unavailable" });
    assert.deepEqual(await readPinnedAuditPayload(api, "aud-1", invalidField, null, new AbortController().signal), { status: "unavailable" });
    assert.deepEqual(await readPinnedAuditPayload(api, "aud-1", invalidField, 1, new AbortController().signal), { status: "unavailable" });
  }
  assert.equal(calls, 0, "invalid runtime fields must not dispatch any GET");

  // Verify zero Array.from calls during payload chunk width validation (including oversized malformed chunks)
  const originalArrayFrom = Array.from;
  let arrayFromCalls = 0;
  Array.from = (...args) => {
    arrayFromCalls++;
    return originalArrayFrom(...args);
  };
  try {
    const oversizedApi = createAdminAuditApi(async () =>
      new Response(JSON.stringify({
        field: "before",
        offset: 0,
        total: 1,
        chunk: "x".repeat(200_000),
        nextOffset: null,
      }), { status: 200, headers: { "content-type": "application/json" } }));
    assert.deepEqual(await oversizedApi.payload("aud-1", "before"), { status: "unavailable" });

    // Valid 10,000-code-point MIG-0626 window with supplementary emoji
    const page1 = "😀".repeat(10_000);
    const page2 = "ok";
    const pagedApi = createAdminAuditApi(async url => {
      const offset = Number(new URL(url, "https://flamenode.test").searchParams.get("offset"));
      if (offset === 0) {
        return new Response(JSON.stringify({
          field: "after", offset: 0, total: 10_002, chunk: page1, nextOffset: 10_000,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        field: "after", offset: 10_000, total: 10_002, chunk: page2, nextOffset: null,
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    assert.deepEqual(await pagedApi.payload("aud-1", "after", undefined, 10_002), { status: "ok", data: page1 + page2 });
    assert.equal(arrayFromCalls, 0, "payload width validation must not materialize Array.from");
  } finally {
    Array.from = originalArrayFrom;
  }
});

test("MIG-0733 P2-2: dryRun, restore and saveSettings require JSON Content-Type before parsing", async () => {
  const diff = { current: { title: "a" }, target: { title: "b" }, conflicts: ["title"] };
  const ops = [
    { name: "dryRun", invoke: api => api.dryRun("aud-1", "reason"), okBody: { ok: true, diff } },
    { name: "restore", invoke: api => api.restore("aud-1", "reason", "RESTORE aud-1", false), okBody: { ok: true, restore_run_id: "run-1", diff } },
    { name: "saveSettings", invoke: api => api.saveSettings(settingsFixture), okBody: { ok: true } },
  ];
  const badTypes = [null, "", "text/html", "text/plain; charset=utf-8", "application/problem+json", "application/json; charset=iso-8859-1"];
  const goodTypes = ["application/json", "application/json; charset=utf-8", 'application/json; charset="UTF-8"', " APPLICATION/JSON ; CHARSET=utf-8 "];

  for (const op of ops) {
    for (const mime of badTypes) {
      let jsonReads = 0;
      const api = createAdminAuditApi(async () => ({
        status: 200, ok: true, type: "basic", redirected: false,
        headers: { get: (h) => h.toLowerCase() === "content-type" ? mime : null },
        json: async () => { jsonReads++; return op.okBody; },
      }));
      const result = await op.invoke(api);
      assert.deepEqual(result, { status: "unavailable" }, `${op.name} rejects ${String(mime)}`);
      assert.equal(jsonReads, 0, `${op.name} must not parse body for ${String(mime)}`);
      if (op.name === "restore") assert.equal(auditRestoreNeedsReadback(result), true);
    }
    for (const mime of goodTypes) {
      const api = createAdminAuditApi(async () =>
        new Response(JSON.stringify(op.okBody), { status: 200, headers: { "content-type": mime } }));
      const result = await op.invoke(api);
      assert.deepEqual(result, { status: "ok", data: op.okBody }, `${op.name} accepts ${mime}`);
    }
    // Direct 401 without JSON Content-Type remains anonymous without reading body
    let reads401 = 0;
    const unauthApi = createAdminAuditApi(async () => ({
      status: 401, ok: false, type: "basic", redirected: false,
      headers: { get: (h) => h.toLowerCase() === "content-type" ? "text/html" : null },
      json: async () => { reads401++; return { ok: false }; },
    }));
    assert.deepEqual(await op.invoke(unauthApi), { status: "anonymous" }, `${op.name} 401 remains anonymous`);
    assert.equal(reads401, 0);
  }
});

test("MIG-0733 P2-3: readFetch bounds header and body wait across all 5 audit GET paths and preserves caller abort", async () => {
  const paths = [
    ["list", (api, signal) => api.list(parseAuditListQuery(""), signal)],
    ["detail", (api, signal) => api.detail("aud-1", signal)],
    ["runs", (api, signal) => api.runs(signal)],
    ["settings", (api, signal) => api.settings(signal)],
    ["payload", (api, signal) => api.payload("aud-1", "before", signal)],
  ];
  for (const [name, invoke] of paths) {
    // 1) Stalled headers
    let headerCalls = 0;
    let headerSignal;
    const stalledHeaderApi = createAdminAuditApi(async (_url, init) => {
      headerCalls++;
      headerSignal = init.signal;
      return new Promise(() => {});
    }, 50, 10);
    assert.deepEqual(await invoke(stalledHeaderApi), { status: "unavailable" }, `${name} header timeout`);
    assert.equal(headerCalls, 1);
    assert.ok(headerSignal instanceof AbortSignal && headerSignal.aborted, `${name} header timeout aborts signal`);

    // 2) Stalled 200 body
    let bodySignal;
    const stalledBodyApi = createAdminAuditApi(async (_url, init) => {
      bodySignal = init.signal;
      return {
        status: 200, ok: true, type: "basic", redirected: false,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => new Promise(() => {}),
      };
    }, 50, 10);
    assert.deepEqual(await invoke(stalledBodyApi), { status: "unavailable" }, `${name} body timeout`);
    assert.ok(bodySignal instanceof AbortSignal && bodySignal.aborted, `${name} body timeout aborts signal`);

    // 3) Caller abort propagates immediately
    const caller = new AbortController();
    let callerLinkedSignal;
    const callerAbortApi = createAdminAuditApi(async (_url, init) => {
      callerLinkedSignal = init.signal;
      queueMicrotask(() => caller.abort());
      return new Promise(() => {});
    }, 50, 5_000);
    assert.deepEqual(await invoke(callerAbortApi, caller.signal), { status: "unavailable" }, `${name} caller abort`);
    assert.ok(callerLinkedSignal instanceof AbortSignal && callerLinkedSignal.aborted, `${name} caller abort propagates`);
  }
});

test("MIG-0733 P2-4: readPinnedAuditPayloadGroup, AuditDetail and AuditList abort sibling fetches immediately on field failure", async () => {
  // Unit test: sibling aborts immediately when another field fails, even if sibling ignores signal
  const pendingUnit = [];
  const unitApi = {
    payload: async (_id, field, signal) => new Promise(resolve => {
      pendingUnit.push({ field, signal, resolve });
      if (field === "before") queueMicrotask(() => resolve({ status: "unavailable" }));
    }),
  };
  const outer = new AbortController();
  const groupResult = await readPinnedAuditPayloadGroup(unitApi, "aud-1", [
    { field: "before", expectedTotal: 5 },
    { field: "after", expectedTotal: 5 },
    { field: "inverse", expectedTotal: 5 },
  ], outer.signal);
  assert.deepEqual(groupResult, { status: "unavailable" });
  assert.equal(outer.signal.aborted, false, "field failure must not abort caller controller");
  assert.equal(pendingUnit.length, 3);
  assert.ok(pendingUnit.every(item => item.signal.aborted), "all sibling signals must abort immediately on failure");

  // Mounted component test for both AuditDetailContent and AuditDiff (AuditList)
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://flamenode.test/admin/audit/aud-1" });
  const globals = Object.fromEntries(["window", "document", "navigator", "HTMLElement", "Node", "MouseEvent"].map(k => [k, k === "window" ? dom.window : dom.window[k]]));
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  const previous = new Map(Object.keys(globals).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  let root, target;
  try {
    for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
    target = document.createElement("div");
    document.body.append(target);
    root = createRoot(target);

    // 1) AuditDetailContent: inverse fails -> before and after immediately abort and error renders
    const detailPending = [];
    const detailApi = {
      payload: async (_id, field, signal) => new Promise(resolve => {
        detailPending.push({ field, signal, resolve });
      }),
    };
    const detailFixture = {
      row: row({ payload: { before: 4, after: 4, inverse: 4 } }),
      payload: { before: 4, after: 4, inverse: 4 },
      prev: null,
      next: null,
    };
    await React.act(async () => root.render(React.createElement(MemoryRouter, { initialEntries: ["/admin/audit/aud-1"] },
      React.createElement(AuditDetailContent, { id: "aud-1", state: { status: "ok", data: detailFixture }, api: detailApi, allowRestore: false }))));
    assert.equal(detailPending.length, 3);
    assert.ok(detailPending.every(x => !x.signal.aborted));
    await React.act(async () => {
      detailPending.find(x => x.field === "inverse").resolve({ status: "forbidden" });
    });
    assert.ok(detailPending.every(x => x.signal.aborted), "AuditDetail must abort sibling before/after when inverse fails");
    assert.match(target.textContent, /JSONの取得に失敗しました/);

    // 2) AuditDiff (AuditList): before fails -> after immediately aborts and error renders
    const listPending = [];
    const listApi = {
      payload: async (_id, field, signal) => new Promise(resolve => {
        listPending.push({ field, signal, resolve });
      }),
    };
    await React.act(async () => root.render(React.createElement(AuditDiff, {
      row: row({ payload: { before: 4, after: 4, inverse: null } }),
      api: listApi,
    })));
    const openBtn = target.querySelector("button");
    await React.act(async () => openBtn.click());
    assert.equal(listPending.length, 2);
    assert.ok(listPending.every(x => !x.signal.aborted));
    await React.act(async () => {
      listPending.find(x => x.field === "before").resolve({ status: "unavailable" });
    });
    assert.ok(listPending.every(x => x.signal.aborted), "AuditList AuditDiff must abort sibling after when before fails");
    assert.match(target.textContent, /差分の取得に失敗しました/);
  } finally {
    if (root) await React.act(async () => root.unmount());
    if (target) target.remove();
    for (const [k, d] of previous.entries()) {
      if (d === undefined) delete globalThis[k];
      else Object.defineProperty(globalThis, k, d);
    }
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    dom.window.close();
  }
});

test("MIG-0733 U03b: dry-run, restore and settings abort stalled header waits", async () => {
  const patch = {
    normal_retention_days: 30,
    restorable_retention_days: 90,
    long_audit_retention_days: 365,
    max_payload_bytes: 100000,
    compact_after_days: 30,
  };
  const cases = [
    ["dry-run", api => api.dryRun("aud-1", "operator reason")],
    ["restore", api => api.restore("aud-1", "operator reason", "RESTORE aud-1", false)],
    ["settings", api => api.saveSettings(patch)],
  ];
  for (const [name, invoke] of cases) {
    let calls = 0;
    let aborted = false;
    const api = createAdminAuditApi((_path, init) => {
      calls++;
      assert.equal(init.method, "POST", name);
      assert.equal(init.redirect, "error", name);
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      });
    }, 20);
    const result = await invoke(api);
    assert.deepEqual(result, { status: "unavailable" }, name);
    assert.equal(calls, 1, name);
    assert.equal(aborted, true, name);
  }
});
