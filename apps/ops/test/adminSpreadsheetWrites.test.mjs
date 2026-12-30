import assert from "node:assert/strict";
import { test } from "node:test";
import {
  patchSpreadsheetCell,
  insertSpreadsheetRow,
  deleteSpreadsheetRow,
} from "../.test-dist/apps/ops/src/api/adminSpreadsheetWrites.js";

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const pk = { id: "1", workspace: "event/2026" };
const patch = { table: "videos", primaryKey: pk, column: "title", value: "New title" };
const insert = { table: "videos", row: { id: "2", title: "Second", description: null } };
const remove = { table: "videos", primaryKey: pk };

test("MIG-0737 RH-004/005/006 preserve CURRENT methods, URL and JSON payloads", async () => {
  const calls = [];
  const fetchFn = async (path, init) => {
    calls.push({ path, init });
    return json(200, { ok: true, pendingPublicReflection: true });
  };
  for (const [fn, payload] of [
    [patchSpreadsheetCell, patch],
    [insertSpreadsheetRow, insert],
    [deleteSpreadsheetRow, remove],
  ]) {
    const result = await fn(fetchFn, payload);
    assert.deepEqual(result, { status: "ok", data: { ok: true, pendingPublicReflection: true } });
  }
  assert.deepEqual(calls.map(x => x.path), Array(3).fill("/api/admin/spreadsheet/data"));
  assert.deepEqual(calls.map(x => x.init.method), ["PATCH", "POST", "DELETE"]);
  assert.deepEqual(calls.map(x => JSON.parse(x.init.body)), [patch, insert, remove]);
  for (const { init } of calls) {
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers["content-type"], "application/json");
    assert.equal(init.headers.accept, "application/json");
  }
});

test("MIG-0638 V1 sends captured expected value only for software catalog name edits", async () => {
  const calls = [];
  const fetchFn = async (_, init) => {
    calls.push(JSON.parse(init.body));
    return json(409, { error: "spreadsheet_edit_conflict" });
  };
  const v1 = {
    table: "software_catalog", primaryKey: { id: "record:雪" }, column: "name",
    expectedValue: "original 雪", value: "edited",
  };
  assert.deepEqual(await patchSpreadsheetCell(fetchFn, v1), { status: "conflict" });
  assert.deepEqual(await patchSpreadsheetCell(fetchFn, { ...patch, expectedValue: "do not send" }),
    { status: "unavailable" });
  assert.deepEqual(calls, [v1, patch]);
  assert.deepEqual(await patchSpreadsheetCell(async () => json(409, { error: "unrelated" }), v1),
    { status: "unavailable" });
});

test("MIG-0737 RH-004 null cell updates and empty string are distinct", async () => {
  const bodies = [];
  const fn = async (_, init) => {
    bodies.push(JSON.parse(init.body));
    return json(200, { ok: true });
  };
  assert.equal((await patchSpreadsheetCell(fn, { ...patch, value: null })).status, "ok");
  assert.equal((await patchSpreadsheetCell(fn, { ...patch, value: "" })).status, "ok");
  assert.deepEqual(bodies.map(x => x.value), [null, ""]);
});

test("MIG-0737 RH-004 refuses invalid PK, PK column mutation, missing table/column and wrong value without fetch", async () => {
  let calls = 0;
  const fn = async () => { calls++; return json(200, { ok: true }); };
  for (const bad of [
    { ...patch, table: " " },
    { ...patch, primaryKey: {} },
    { ...patch, primaryKey: { id: "" } },
    { ...patch, primaryKey: { id: 42 } },
    { ...patch, primaryKey: null },
    { ...patch, column: "" },
    { ...patch, column: "id" },
    { ...patch, value: 42 },
    { ...patch, value: undefined },
  ]) {
    assert.deepEqual(await patchSpreadsheetCell(fn, bad), { status: "unavailable" });
  }
  assert.equal(calls, 0);
});

test("MIG-0737 RH-005 refuses blank/nonrecord and wrong-typed insert rows without fetch", async () => {
  let calls = 0;
  const fn = async () => { calls++; return json(200, { ok: true }); };
  for (const bad of [
    { ...insert, table: "" },
    { ...insert, row: {} },
    { ...insert, row: null },
    { ...insert, row: [] },
    { ...insert, row: { title: 5 } },
    { ...insert, row: { "": "hello" } },
  ]) {
    assert.deepEqual(await insertSpreadsheetRow(fn, bad), { status: "unavailable" });
  }
  assert.equal(calls, 0);
});

test("MIG-0737 RH-006 rejects missing composite PK and never retries DELETE", async () => {
  let calls = 0;
  const fn = async () => { calls++; throw Error("connection dropped"); };
  assert.deepEqual(await deleteSpreadsheetRow(fn, { table: "videos", primaryKey: { id: "" } }),
    { status: "unavailable" });
  assert.equal(calls, 0);
  assert.deepEqual(await deleteSpreadsheetRow(fn, remove), { status: "unavailable" });
  assert.equal(calls, 1);
});

test("MIG-0737 RH-004/005/006 distinguish feature-disabled from unknown-table and auth failures", async () => {
  const cases = [
    [401, { error: "unauthorized" }, "anonymous"],
    [403, { error: "admin_required" }, "forbidden"],
    [404, { error: "spreadsheet_disabled" }, "disabled"],
    [404, { error: "spreadsheet_disabled", ok: true }, "notFound"],
    [404, { error: "spreadsheet_disabled", reason: "forbidden" }, "notFound"],
    [404, { error: "unknown_table" }, "notFound"],
    [404, "<html>404</html>", "notFound"],
    [409, { error: "optimistic_lock_failed" }, "unavailable"],
    [422, { error: "invalid_cell" }, "unavailable"],
    [501, { error: "not_implemented" }, "unsupported"],
    [503, { error: "db_unavailable" }, "unavailable"],
  ];
  for (const [status, body, expected] of cases) {
    const fn = async () => typeof body === "string" ? new Response(body, { status }) : json(status, body);
    for (const [method, payload] of [
      [patchSpreadsheetCell, patch],
      [insertSpreadsheetRow, insert],
      [deleteSpreadsheetRow, remove],
    ]) {
      const actual = await method(fn, payload);
      assert.equal(actual.status, expected, String(status));
    }
  }
});

test("MIG-0737 RH-004/005/006 fail closed on malformed success body and partial reflection type", async () => {
  for (const data of [
    {},
    { ok: "true" },
    { ok: false },
    { ok: true, pendingPublicReflection: "false" },
    { ok: true, pendingPublicReflection: 1 },
    { ok: true, error: "row_not_found" },
    { ok: true, error: "spreadsheet_disabled", pendingPublicReflection: true },
    { ok: true, reason: "forbidden" },
  ]) {
    for (const [method, payload] of [
      [patchSpreadsheetCell, patch],
      [insertSpreadsheetRow, insert],
      [deleteSpreadsheetRow, remove],
    ]) {
      assert.deepEqual(await method(async () => json(200, data), payload), { status: "unavailable" });
    }
  }
  assert.deepEqual(await patchSpreadsheetCell(async () => new Response("not json", { status: 200 }), patch),
    { status: "unavailable" });
});

test("MIG-0737 RH-004/005/006 abort before/during mutation returns unavailable and no retry", async () => {
  const ac = new AbortController();
  ac.abort();
  let called = 0;
  const fn = async () => { called++; return json(200, { ok: true }); };
  for (const [method, payload] of [
    [patchSpreadsheetCell, patch],
    [insertSpreadsheetRow, insert],
    [deleteSpreadsheetRow, remove],
  ]) {
    assert.deepEqual(await method(fn, payload, ac.signal), { status: "unavailable" });
  }
  assert.equal(called, 0);
  const after = new AbortController();
  const mutate = async (_, init) => {
    assert.equal(init.signal, after.signal);
    called++;
    after.abort();
    return json(200, { ok: true });
  };
  assert.deepEqual(await patchSpreadsheetCell(mutate, patch, after.signal), { status: "unavailable" });
  assert.equal(called, 1);
});

test("MIG-0737 RH-004/005/006 reject indirect receipts before decoding or auth/disabled mapping", async () => {
  const invalid = [
    ...[200,401,403,404,501,503].map(status => ({ status, redirected: true })),
    ...[300,301,302,303,304,307,308,399].map(status => ({ status })),
    { status: 0, type: "opaque" }, { status: 0, type: "opaqueredirect" }, { status: 0, type: "error" },
    ...["opaque","opaqueredirect","error"].flatMap(type => [200,403,404].map(status => ({ status, type }))),
    { status: 199 }, { status: 200.5 }, { status: "200" }, { status: 600 },
  ];
  for (const [fn, payload, method] of [
    [patchSpreadsheetCell, patch, "PATCH"], [insertSpreadsheetRow, insert, "POST"], [deleteSpreadsheetRow, remove, "DELETE"],
  ]) {
    for (const receipt of invalid) {
      let requests = 0, reads = 0;
      const result = await fn(async (path, init) => {
        requests++;
        assert.equal(path, "/api/admin/spreadsheet/data");
        assert.equal(init.method, method);
        assert.equal(init.redirect, "error");
        assert.equal(init.credentials, "same-origin");
        assert.deepEqual(JSON.parse(init.body), payload);
        return { ...receipt, json: async () => { reads++; return { ok: true, error: "spreadsheet_disabled" }; } };
      }, payload);
      assert.deepEqual(result, { status: "unavailable" });
      assert.equal(requests, 1);
      assert.equal(reads, 0);
    }
    let requests = 0;
    assert.deepEqual(await fn(async (_path, init) => {
      requests++;
      assert.equal(init.redirect, "error");
      throw Error("redirect refused");
    }, payload), { status: "unavailable" });
    assert.equal(requests, 1);
  }
});

test("MIG-0737 RH-004/005/006 never normalize grid table or column identifiers into a different target", async () => {
  let calls = 0;
  const bodies = [];
  const fetchFn = async (_path, init) => {
    calls++;
    bodies.push(JSON.parse(init.body));
    return json(200, { ok: true });
  };
  for (const [fn, payload] of [
    [patchSpreadsheetCell, patch], [insertSpreadsheetRow, insert], [deleteSpreadsheetRow, remove],
  ]) for (const table of [" videos", "videos ", "\tvideos", "videos\n", "\u00a0videos", "", " ", null, 42]) {
    assert.deepEqual(await fn(fetchFn, { ...payload, table }), { status: "unavailable" });
  }
  for (const column of [" title", "title ", "\ttitle", "title\n", "\u00a0title", " id", "id ", "", " ", null, 42]) {
    assert.deepEqual(await patchSpreadsheetCell(fetchFn, { ...patch, column }), { status: "unavailable" });
  }
  assert.equal(calls, 0);
  // PK components and cell text are data, not identifiers: preserve them exactly.
  const controls = [
    [patchSpreadsheetCell, { ...patch, primaryKey: { id: " 001 " }, value: " title " }],
    [insertSpreadsheetRow, { ...insert, row: { id: " 002 ", title: " title " } }],
    [deleteSpreadsheetRow, { ...remove, primaryKey: { id: " 001 " } }],
  ];
  for (const [fn, payload] of controls) assert.equal((await fn(fetchFn, payload)).status, "ok");
  assert.deepEqual(bodies, controls.map(([, payload]) => payload));
  assert.equal(calls, 3);
});

test("MIG-0737 RH-004/005/006 require complete direct JSON mutation receipts and release unread bodies", async () => {
  for (const [fn, payload] of [[patchSpreadsheetCell,patch],[insertSpreadsheetRow,insert],[deleteSpreadsheetRow,remove]]) {
    for (const status of [200,401,403,404,409,501,503,206]) {
      for (const [mime, valid] of [
        ["application/json",true], ["Application/JSON; charset=UTF-8",true],
        ['application/json ; charset = "utf-8"',true],
        [null,false],["text/plain",false],["application/json, text/html",false],
        ["application/json; charset=iso-8859-1",false],
        ["application/json; charset=utf-8; charset=utf-8",false],
        ["application/json; charset=utf-8, text/html",false],
        ["application/json; profile=x",false],
      ]) for (const range of [null,"","bytes 0-9/10"]) {
        const complete=valid&&range===null;
        const decode=complete&&(status===200||status===404);
        const expected=status===200?(complete?"ok":"unavailable"):status===404?(complete?"disabled":"notFound"):
          ({401:"anonymous",403:"forbidden",501:"unsupported"}[status]??"unavailable");
        let calls=0,reads=0,cancels=0;
        const headers=new Headers();
        if(mime!==null)headers.set("content-type",mime);
        if(range!==null)headers.set("content-range",range);
        const receipt=new Response(new ReadableStream({cancel(){cancels++;}}),{status,headers});
        receipt.json=async()=>{reads++;return status===404?{error:"spreadsheet_disabled"}:{ok:true};};
        const result=await fn(async()=>{calls++;return receipt;},payload);
        assert.equal(result.status,expected);
        assert.equal(calls,1);
        assert.equal(reads,decode?1:0);
        assert.equal(cancels,decode?0:1);
        if(decode)await receipt.body.cancel();
      }
      // Injected inconsistent native HTTP metadata cannot grant success or
      // publish a denial. No decoding or waiting for cancellation.
      for(const retirement of ["resolve","reject","throw","pending"]){
        let calls=0,reads=0,cancels=0;
        const receipt={status,ok:!(status>=200&&status<300),type:"basic",
          headers:new Headers({"content-type":"application/json"}),
          json:async()=>{reads++;return {ok:true,error:"spreadsheet_disabled"};},
          body:{cancel(){cancels++;if(retirement==="throw")throw Error("cancel");
            if(retirement==="reject")return Promise.reject(Error("cancel"));
            if(retirement==="pending")return new Promise(()=>{});
            return Promise.resolve();}}};
        assert.deepEqual(await fn(async()=>{calls++;return receipt;},payload),{status:"unavailable"});
        assert.equal(calls,1);assert.equal(reads,0);assert.equal(cancels,1);
      }
    }
  }
});
test("MIG-0737 RH-004/005/006 retired mutation settles even with ignored abort at headers or JSON", async () => {
  for(const [fn,payload] of [[patchSpreadsheetCell,patch],[insertSpreadsheetRow,insert],[deleteSpreadsheetRow,remove]]) {
    for(const status of [200,401,403,404,501]){
      const ac=new AbortController();
      let release,calls=0,reads=0,cancels=0;
      const pending=fn((_path,init)=>{
        calls++;assert.equal(init.signal,ac.signal);return new Promise(r=>{release=r;});
      },payload,ac.signal);
      ac.abort();
      assert.deepEqual(await pending,{status:"unavailable"});
      const late=new Response(new ReadableStream({cancel(){cancels++;return new Promise(()=>{});}}),
        {status,headers:{"content-type":"application/json"}});
      late.json=async()=>{reads++;return {ok:true,error:"spreadsheet_disabled"};};
      release(late);
      for(let i=0;i<8;i++)await Promise.resolve();
      assert.equal(calls,1);assert.equal(reads,0);assert.equal(cancels,1);
    }
    for(const status of [200,404])for(const late of ["resolve","reject"]){
      const ac=new AbortController();
      let release,fail,entered,calls=0,reads=0,cancels=0;
      const reading=new Promise(r=>{entered=r;});
      const receipt=new Response(new ReadableStream({cancel(){cancels++;}}),
        {status,headers:{"content-type":"application/json"}});
      receipt.json=()=>{reads++;entered();return new Promise((r,j)=>{release=r;fail=j;});};
      const pending=fn(async()=>{calls++;return receipt;},payload,ac.signal);
      await reading;
      ac.abort();
      assert.deepEqual(await pending,{status:"unavailable"});
      if(late==="reject")fail(Error("late decode"));
      else release(status===200?{ok:true}:{error:"spreadsheet_disabled"});
      for(let i=0;i<8;i++)await Promise.resolve();
      assert.equal(calls,1);assert.equal(reads,1);assert.equal(cancels,0);
      await receipt.body.cancel();
    }
  }
});

test("MIG-0737 RH-004/005/006: optional 404 diagnostic is bounded and cannot settle twice", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const [fn, payload] of [[patchSpreadsheetCell,patch],[insertSpreadsheetRow,insert],[deleteSpreadsheetRow,remove]]) {
      for (const outcome of ["timely", "late", "abort", "reject"]) {
        const ac = new AbortController();
        let calls = 0, reads = 0, release, fail, entered;
        const reading = new Promise(resolve => { entered = resolve; });
        const receipt = json(404, { error: "spreadsheet_disabled" });
        receipt.json = () => {
          reads++; entered();
          return new Promise((resolve, reject) => { release = resolve; fail = reject; });
        };
        const pending = fn(async () => { calls++; return receipt; }, payload, ac.signal);
        await reading;
        if (outcome === "timely") release({ error: "spreadsheet_disabled" });
        else if (outcome === "abort") ac.abort();
        else if (outcome === "reject") fail(new Error("body failed"));
        else t.mock.timers.tick(250);
        const result = await pending;
        assert.deepEqual(result, { status: outcome === "timely" ? "disabled" :
          outcome === "abort" ? "unavailable" : "notFound" });
        if (outcome === "abort" || outcome === "late") release({ error: "spreadsheet_disabled" });
        await Promise.resolve();
        assert.equal(calls, 1);
        assert.equal(reads, 1);
        assert.equal(result.status, outcome === "timely" ? "disabled" :
          outcome === "abort" ? "unavailable" : "notFound");
        await receipt.body.cancel();
      }
    }
  } finally {
    t.mock.timers.reset();
  }
});

test("MIG-0638 V1: 409 conflict requires exact single-key JSON, complete headers, and V1 column match", async () => {
  const nonV1Col = { table: "software_catalog", primaryKey: { id: "sw-1" }, column: "normalized_name", value: "next", expectedValue: "old" };
  let sentBody = null;
  const nonV1Res = await patchSpreadsheetCell(async (_path, init) => {
    sentBody = JSON.parse(init.body);
    return json(409, { error: "spreadsheet_edit_conflict" });
  }, nonV1Col);
  assert.equal(Object.hasOwn(sentBody, "expectedValue"), false);
  assert.deepEqual(nonV1Res, { status: "unavailable" });

  const undefExpected = { table: "software_catalog", primaryKey: { id: "sw-1" }, column: "name", value: "next", expectedValue: undefined };
  const undefRes = await patchSpreadsheetCell(async (_path, init) => {
    sentBody = JSON.parse(init.body);
    return json(409, { error: "spreadsheet_edit_conflict" });
  }, undefExpected);
  assert.equal(Object.hasOwn(sentBody, "expectedValue"), false);
  assert.deepEqual(undefRes, { status: "unavailable" });

  const v1 = { table: "software_catalog", primaryKey: { id: "sw-1" }, column: "name", value: "next", expectedValue: "old" };
  for (const badBody of [{ error: "spreadsheet_edit_conflict", extra: 1 }, null, []]) {
    const res = await patchSpreadsheetCell(async () => json(409, badBody), v1);
    assert.deepEqual(res, { status: "unavailable" });
  }
  for (const headers of [
    { "content-type": "text/plain" },
    { "content-type": "application/json", "content-range": "bytes 0-9/10" },
  ]) {
    let reads = 0;
    let cancels = 0;
    const response = {
      ok: false,
      status: 409,
      headers: new Headers(headers),
      json: async () => { reads += 1; return { error: "spreadsheet_edit_conflict" }; },
      body: { cancel: async () => { cancels += 1; } },
    };
    const res = await patchSpreadsheetCell(async () => response, v1);
    assert.deepEqual(res, { status: "unavailable" });
    assert.equal(reads, 0);
    assert.equal(cancels, 1);
  }
});

test("MIG-0638 V1: 409 conflict diagnostic is bounded and cannot settle twice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const v1 = { table: "software_catalog", primaryKey: { id: "sw-1" }, column: "name", value: "next", expectedValue: "old" };
    for (const outcome of ["timely", "late", "abort", "reject"]) {
      const ac = new AbortController();
      let calls = 0, reads = 0, release, fail, entered;
      const reading = new Promise(resolve => { entered = resolve; });
      const receipt = json(409, { error: "spreadsheet_edit_conflict" });
      receipt.json = () => {
        reads++; entered();
        return new Promise((resolve, reject) => { release = resolve; fail = reject; });
      };
      const pending = patchSpreadsheetCell(async () => { calls++; return receipt; }, v1, ac.signal);
      await reading;
      if (outcome === "timely") release({ error: "spreadsheet_edit_conflict" });
      else if (outcome === "abort") ac.abort();
      else if (outcome === "reject") fail(new Error("body failed"));
      else t.mock.timers.tick(250);
      const result = await pending;
      assert.deepEqual(result, { status: outcome === "timely" ? "conflict" : "unavailable" });
      if (outcome === "abort" || outcome === "late") release({ error: "spreadsheet_edit_conflict" });
      await Promise.resolve();
      assert.equal(calls, 1);
      assert.equal(reads, 1);
      await receipt.body.cancel();
    }
  } finally {
    t.mock.timers.reset();
  }
});


test("MIG-0737 U02: 428 spreadsheet_edit_precondition_required requires exact single-key JSON and bounded read", async () => {
  const patchInput = {
    table: "software_catalog",
    primaryKey: { id: "sw-1" },
    column: "name",
    value: "New Name",
    expectedValue: "Old Name",
  };
  const ok428 = await patchSpreadsheetCell(async () => new Response(
    JSON.stringify({ error: "spreadsheet_edit_precondition_required" }),
    { status: 428, headers: { "content-type": "application/json; charset=utf-8" } },
  ), patchInput);
  assert.deepEqual(ok428, { status: "preconditionRequired" });

  // Extra keys, wrong error code, content-range, or non-JSON must fail closed to unavailable
  for (const res of [
    new Response(JSON.stringify({ error: "spreadsheet_edit_precondition_required", extra: 1 }), { status: 428, headers: { "content-type": "application/json" } }),
    new Response(JSON.stringify({ error: "other" }), { status: 428, headers: { "content-type": "application/json" } }),
    new Response(JSON.stringify({ error: "spreadsheet_edit_precondition_required" }), { status: 428, headers: { "content-type": "application/json", "content-range": "bytes 0-1/2" } }),
    new Response("spreadsheet_edit_precondition_required", { status: 428, headers: { "content-type": "text/plain" } }),
  ]) {
    assert.deepEqual(await patchSpreadsheetCell(async () => res, patchInput), { status: "unavailable" });
  }
});
