import assert from "node:assert/strict";
import test from "node:test";
import { createManageSlotListWriteApi, createManageSlotListActionPort } from "../.test-dist/apps/ops/src/api/manageSlotListWrites.js";

const root = "/api/manage/events/ev1/slots";
const fixtures = [
  [{kind:"delete",slotId:"slot1"},"DELETE","/slot1",undefined,1],
  [{kind:"release",slotId:"slot1"},"POST","/slot1/release",undefined,undefined],
  [{kind:"force-release-submitted",slotId:"slot1"},"POST","/slot1/force-release-submitted",undefined,undefined],
  [{kind:"release-submitted-video",slotId:"slot1"},"POST","/slot1/release-video-keep-reservation",undefined,undefined],
  [{kind:"batch-delete",slotIds:["a","b","c"]},"POST","/batch-delete",{slot_ids:["a","b","c"]},3],
  [{kind:"batch-release",slotIds:["a","b"]},"POST","/batch-release",{slot_ids:["a","b"]},undefined],
  [{kind:"batch-label",slotIds:["a","b"],label:"  第1部\ud800😀  "},"PATCH","/labels",{slot_ids:["a","b"],label:"第1部\ufffd😀"},undefined],
];
const response = (body,status=200) => new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json"}});
const success = count => ({ok:true,message:"処理しました。",...(count===undefined?{}:{created:count}),pendingPublicReflection:true});

test("MIG-0722 U03b: seven exact staged Hono methods, paths, body and terminal receipts",async()=>{
  for(const [op,method,suffix,body,count] of fixtures){
    let calls=0;
    const api=createManageSlotListWriteApi(async(path,init)=>{
      calls++;
      assert.equal(path,root+suffix);
      assert.equal(init.method,method);
      assert.equal(init.credentials,"same-origin");
      assert.equal(init.cache,"no-store");
      assert.equal(init.redirect,"error");
      assert.deepEqual(init.headers,body===undefined?{accept:"application/json"}:{accept:"application/json","content-type":"application/json"});
      assert.equal(Object.hasOwn(init,"body"),body!==undefined);
      assert.deepEqual(init.body===undefined?undefined:JSON.parse(init.body),body);
      return response(success(count));
    },"ev1",true);
    assert.deepEqual(await api.execute(op),{status:"ok",data:success(count)});
    assert.equal(calls,1);
  }
});

test("MIG-0722 U03b: no chunk masquerades as a whole operation; invalid exact targets never dispatch",async()=>{
  let calls=0;
  const fetchFn=async()=>{calls++;return response(success(1))};
  const api=createManageSlotListWriteApi(fetchFn,"ev1");
  for(const op of [
    {kind:"generateSlotsBatch",body:{mode:"count",count:1}},
    {kind:"deleteAvailableSlots"},{kind:"delete",slotId:"日本語"},
    {kind:"release",slotId:"a b"},{kind:"delete",slotId:"%2e"},
    {kind:"delete",slotId:"a".repeat(65)},{kind:"delete",slotId:"a\n"},
    {kind:"delete",slotId:" a "},{kind:"batch-delete",slotIds:[" a "]},
    {kind:"batch-release",slotIds:["a","a"]},{kind:"batch-label",slotIds:["a"],label:" "},
    {kind:"batch-delete",slotIds:["a","b","c","d"]},
    {kind:"force-release-submitted",slotId:"slot1"},
    {kind:"release-submitted-video",slotId:"slot1"},
  ]) assert.deepEqual(await api.execute(op),{status:"invalid"});
  for(const id of ["","日本語","a/b","a b","a\n","a".repeat(65),"%2e",".."]){
    assert.deepEqual(await createManageSlotListWriteApi(fetchFn,id,true).execute({kind:"delete",slotId:"slot1"}),{status:"invalid"});
  }
  assert.equal(calls,0);
  // Batch body IDs are exact persisted strings, not Hono path segments.
  const compatible=createManageSlotListWriteApi(async(path,init)=>{
    assert.equal(path,root+"/batch-delete");
    assert.deepEqual(JSON.parse(init.body),{slot_ids:["日本語","a b","literal%2F"]});
    return response(success(3));
  },"ev1");
  assert.equal((await compatible.execute({kind:"batch-delete",slotIds:["日本語","a b","literal%2F"]})).status,"ok");
});

test("MIG-0722 U03b: final HTTP dispositions and exact deletion counts",async()=>{
  for(const [op,,,,count] of fixtures){
    for(const status of [0,200,201,202,204,301,400,401,403,404,409,413,429,500,501,503,599,600]){
      for(const ok of [false,true]) for(const type of ["basic","opaque","opaqueredirect","error"]) for(const redirected of [false,true]){
        let calls=0,reads=0;
        const api=createManageSlotListWriteApi(async()=>{
          calls++;
          return {status,ok,type,redirected,headers:new Headers({"content-type":"application/json"}),
            json:async()=>{reads++;return success(count)}};
        },"ev1",true);
        const direct=!redirected&&type==="basic"&&(status===200||status>=400&&status<=599)&&ok===(status===200);
        const expected=direct?({200:"ok",400:"invalid",401:"anonymous",403:"forbidden",404:"notFound",409:"conflict",413:"invalid",501:"unsupported"}[status]??"unverified"):"unverified";
        assert.equal((await api.execute(op)).status,expected);
        assert.equal(calls,1);
        assert.equal(reads,direct&&(status===200||status===409)?1:0);
      }
    }
    for(const body of [
      null,[],{ok:false,message:"PRIVATE_PROVIDER"}, {ok:true}, {ok:true,message:" "},
      {...success(count),pendingPublicReflection:"yes"},
      {...success(count),created:count===undefined?1:count+1},
      ...(count===undefined?[]:[{ok:true,message:"confirmed"}, {...success(count),created:String(count)}]),
    ]){
      const api=createManageSlotListWriteApi(async()=>response(body),"ev1",true);
      assert.deepEqual(await api.execute(op),{status:"unverified"});
    }
  }
});

test("MIG-0722 U03c: only complete JSON can certify seven row writes or refine a conflict", async () => {
  const messages = [
    "対象に空き枠以外または存在しない枠があります。",
    "予約中の枠だけ解放できます。",
    "提出済みの枠だけ強制解放できます。",
    "提出済みの枠だけを操作できます。",
    "対象に空き枠以外または存在しない枠があります。",
    "対象に予約中以外または存在しない枠があります。",
    "存在しない枠が含まれています。",
  ];
  const metadata = [
    [{"content-type":"application/json"}, true],
    [{"content-type":"Application/JSON; charset=UTF-8"}, true],
    [{}, false],
    [{"content-type":"text/plain"}, false],
    [{"content-type":"application/jsonx"}, false],
    [{"content-type":"application/json","content-range":""}, false],
    [{"content-type":"application/json","content-range":"bytes 0-30/100"}, false],
    [{"content-type":"application/json","content-range":"bytes */100"}, false],
  ];
  for (const [index, [operation,,,,count]] of fixtures.entries()) {
    for (const [headers, complete] of metadata) {
      for (const status of [200,409,401,403,404,501,503,206]) {
        let calls = 0, reads = 0;
        const api = createManageSlotListWriteApi(async () => {
          calls++;
          return {status, ok:status>=200&&status<300, type:"basic", redirected:false,
            headers:new Headers(headers), json:async()=>{
              reads++;
              return status===409 ? {ok:false,message:messages[index]} : success(count);
            }};
        }, "ev1", true);
        const expected = status===200 ? (complete ? {status:"ok",data:success(count)} : {status:"unverified"})
          : status===409 ? {status:"conflict",...(complete?{message:messages[index]}:{})}
          : {status:({401:"anonymous",403:"forbidden",404:"notFound",501:"unsupported"}[status]??"unverified")};
        assert.deepEqual(await api.execute(operation),expected);
        assert.equal(calls,1);
        assert.equal(reads,complete&&(status===200||status===409)?1:0);
      }
    }
  }
});

test("MIG-0722 U03b: event-scoped single flight and no replay on ambiguous settlement",async()=>{
  let finish,calls=0;
  const pending=new Promise(resolve=>{finish=resolve});
  const a=createManageSlotListWriteApi(async()=>{calls++;return pending},"ev1",true);
  const b=createManageSlotListWriteApi(async()=>{calls++;return response(success(1))},"ev1",true);
  const other=createManageSlotListWriteApi(async()=>{calls++;return response(success(1))},"ev2",true);
  const first=a.execute({kind:"release",slotId:"slot1"});
  assert.deepEqual(await b.execute({kind:"delete",slotId:"slot2"}),{status:"busy"});
  assert.equal((await other.execute({kind:"delete",slotId:"slot2"})).status,"ok");
  assert.equal(calls,2);
  finish(response({ok:false,message:"PRIVATE_PROVIDER"},503));
  assert.deepEqual(await first,{status:"unverified"});
  assert.equal(calls,2);
  // Explicit later call models a fresh host readback, not implicit retry.
  assert.equal((await b.execute({kind:"delete",slotId:"slot2"})).status,"ok");
  assert.equal(calls,3);
  const thrown=createManageSlotListWriteApi(async()=>{calls++;throw Error("PRIVATE_PROVIDER")},"ev1");
  assert.deepEqual(await thrown.execute({kind:"delete",slotId:"slot1"}),{status:"unverified"});
  assert.equal(calls,4);
});

test("MIG-0722 U03c: row action port maps real transport outcomes without replay or fabricated success", async () => {
  for (const [operation,method,suffix,body,count] of fixtures) {
    for (const [status, expected] of [
      [200,null],[400,/入力/],[413,/入力/],[401,/ログイン/],[403,/権限/],
      [404,/見つかりません/],[409,/状態が変わりました/],[501,/利用できません/],
      [503,/結果を確認できませんでした/],[202,/結果を確認できませんでした/],
    ]) {
      let writes=0;
      const port=createManageSlotListActionPort(async(path,init)=>{
        writes++;
        assert.equal(path,root+suffix);
        assert.equal(init.method,method);
        assert.equal(init.redirect,"error");
        assert.deepEqual(init.body===undefined?undefined:JSON.parse(init.body),body);
        return response(status===200?success(count):{message:"PRIVATE_PROVIDER"},status);
      },"ev1",true);
      assert.equal(port.canManageSubmittedSlots,true);
      const result=await port.onAction(operation);
      if(expected===null) assert.deepEqual(result,success(count));
      else {
        assert.equal(result.ok,false);
        assert.match(result.message,expected);
        assert.doesNotMatch(result.message,/PRIVATE_PROVIDER/);
        assert.deepEqual(Object.keys(result).sort(),["message","ok"]);
      }
      assert.equal(writes,1);
    }
  }
  let writes=0;
  const operation={kind:"delete",slotId:"slot1"};
  const unknown=[
    async()=>{throw new Error("PRIVATE_PROVIDER")},
    async()=>response({ok:true,message:"WRONG_COUNT",created:2}),
    async()=>new Response("{",{status:200}),
    async()=>response({ok:true,message:"NO_COUNT"}),
  ];
  for(const respond of unknown){
    const port=createManageSlotListActionPort(async()=>{writes++;return respond()},"ev1");
    const result=await port.onAction(operation);
    assert.equal(result.ok,false);
    assert.match(result.message,/結果を確認できませんでした/);
    assert.doesNotMatch(result.message,/PRIVATE_PROVIDER|WRONG_COUNT|NO_COUNT/);
  }
  assert.equal(writes,unknown.length);
  for(const capability of [undefined,false,null,1,"true",true]){
    const before=writes;
    const port=createManageSlotListActionPort(async()=>{writes++;return response(success())},"ev1",capability);
    assert.equal(port.canManageSubmittedSlots,capability===true);
    const result=await port.onAction({kind:"force-release-submitted",slotId:"slot1"});
    assert.equal(result.ok,capability===true);
    assert.equal(writes,before+(capability===true?1:0));
  }
  let finish;
  const pending=new Promise(resolve=>{finish=resolve});
  const first=createManageSlotListActionPort(async()=>{writes++;return pending},"ev1");
  const second=createManageSlotListActionPort(async()=>{writes++;return response(success(1))},"ev1");
  const before=writes;
  const running=first.onAction(operation);
  const busy=await second.onAction(operation);
  assert.equal(busy.ok,false);
  assert.match(busy.message,/処理中/);
  assert.equal(writes,before+1);
  finish(response(success(1)));
  assert.deepEqual(await running,success(1));
  assert.equal(writes,before+1);
});

test("MIG-0722 U03c: only operation-specific CURRENT conflict messages survive direct 409", async () => {
  const messages=[
    "対象に空き枠以外または存在しない枠があります。",
    "予約中の枠だけ解放できます。",
    "提出済みの枠だけ強制解放できます。",
    "提出済みの枠だけを操作できます。",
    "対象に空き枠以外または存在しない枠があります。",
    "一括解放で reservation_group を含む処理対象は 3 件以内です。大きな連続枠は枠ごとの強制解放を使ってください。",
    "存在しない枠が含まれています。",
  ];
  const fallback="枠の状態が変わりました。再取得した枠を確認してください。";
  for(let i=0;i<fixtures.length;i++){
    const [operation]=fixtures[i], known=messages[i];
    for(const body of [{ok:false,message:known},{ok:true,message:known},{message:known},
      {ok:false,message:known+"PRIVATE_PROVIDER"},{ok:false,message:"PRIVATE_PROVIDER"},
      {ok:false,message:"Not Found"},{ok:false,message:messages[(i+1)%messages.length]},
      null,[],{ok:false,message:123}]){
      let calls=0;
      const port=createManageSlotListActionPort(async()=>{calls++;return response(body,409)},"ev1",true);
      const expected=body?.ok===false&&body.message===known?known:fallback;
      assert.deepEqual(await port.onAction(operation),{ok:false,message:expected});
      assert.equal(calls,1);
    }
  }
  for (const fetchFn of [
    async()=>new Response("{",{status:409}),
    async()=>({status:409,ok:false,type:"basic",redirected:false,headers:new Headers({"content-type":"application/json"}),json:async()=>{throw Error("PRIVATE_PROVIDER")}}),
  ]) {
    assert.deepEqual(await createManageSlotListActionPort(fetchFn,"ev1",true).onAction(fixtures[0][0]),
      {ok:false,message:fallback});
  }
});

test("MIG-0722 U03c: stalled optional conflict body settles without replay or retaining event lock", {timeout:5000}, async()=>{
  let calls=0,reads=0,rejectBody,signal;
  const pending=new Promise((_,reject)=>{rejectBody=reject});
  const first=createManageSlotListWriteApi(async(_path,init)=>{calls++;signal=init.signal;return {
    status:409,ok:false,type:"basic",redirected:false,headers:new Headers({"content-type":"application/json"}),json:()=>{reads++;return pending},
  }},"ev1",true);
  const other=createManageSlotListWriteApi(async()=>{calls++;return response(success(1))},"ev1",true);
  const running=first.execute(fixtures[0][0]);
  assert.deepEqual(await other.execute(fixtures[0][0]),{status:"busy"});
  assert.deepEqual(await running,{status:"conflict"});
  assert.equal(reads,1);
  assert.equal(signal.aborted,true,"bounded conflict-body timeout aborts the response stream");
  rejectBody(Error("late PRIVATE_PROVIDER"));
  assert.equal(calls,1);
  assert.equal((await other.execute(fixtures[0][0])).status,"ok");
  assert.equal(calls,2);
});

test("MIG-0722 U03c: stalled success receipt becomes unverified and releases event lock without replay", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [operation,,,,count] of fixtures) {
    for (const settleLate of ["resolve", "reject"]) {
      let release, reject, enter, reads = 0, calls = 0;
      const entered = new Promise(resolve => { enter = resolve; });
      const body = new Promise((resolve, rejectBody) => { release = resolve; reject = rejectBody; });
      const port = createManageSlotListActionPort(async () => {
        calls++;
        return { status: 200, ok: true, type: "basic", redirected: false,
          headers: new Headers({ "content-type": "application/json" }),
          json: () => { reads++; enter(); return body; } };
      }, "ev1", true);
      const other = createManageSlotListWriteApi(async () => { calls++; return response(success(count)); }, "ev1", true);
      const running = port.onAction(operation);
      await entered;
      assert.deepEqual(await other.execute(operation), {status:"busy"});
      t.mock.timers.tick(5_000);
      const result = await running;
      assert.equal(result.ok, false);
      assert.match(result.message, /結果を確認できませんでした/);
      assert.equal(Object.hasOwn(result, "pendingPublicReflection"), false);
      assert.equal(calls, 1);
      assert.equal(reads, 1);
      if (settleLate === "resolve") release(success(count));
      else reject(Error("late PRIVATE_PROVIDER"));
      await Promise.resolve();
      // A later explicit operation models the host's fresh authorized readback.
      assert.equal((await other.execute(operation)).status, "ok");
      assert.equal(calls, 2);
    }
  }
});

test("MIG-0722 U03c: timely complete success bodies retain exact operation receipt and clear deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [operation,,,,count] of fixtures) {
    let release, enter, calls = 0;
    const entered = new Promise(resolve => { enter = resolve; });
    const body = new Promise(resolve => { release = resolve; });
    const api = createManageSlotListWriteApi(async () => {
      calls++;
      return {status:200, ok:true, type:"basic", redirected:false,
        headers:new Headers({"content-type":"application/json"}),
        json:()=>{enter(); return body;}};
    }, "ev1", true);
    const running = api.execute(operation);
    await entered;
    t.mock.timers.tick(4_999);
    release(success(count));
    assert.deepEqual(await running, {status:"ok",data:success(count)});
    t.mock.timers.tick(1);
    assert.equal(calls,1);
  }
});


test("MIG-0722 U03c: one deadline aborts stalled mutation headers without parsing a late receipt", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [operation,,,,count] of fixtures) {
    let releaseHeaders, enterHeaders, signal, calls=0, bodyReads=0;
    const entered = new Promise(resolve => { enterHeaders=resolve; });
    const headers = new Promise(resolve => { releaseHeaders=resolve; });
    const api = createManageSlotListWriteApi(async (_path, init) => {
      calls++;
      signal=init.signal;
      enterHeaders();
      return headers;
    }, "ev1", true);
    const pending = api.execute(operation);
    await entered;
    t.mock.timers.tick(5_000);
    assert.deepEqual(await pending,{status:"unverified"});
    assert.equal(signal.aborted,true,"header timeout aborts the outstanding POST");
    releaseHeaders({status:200,ok:true,type:"basic",redirected:false,
      headers:new Headers({"content-type":"application/json"}),
      json:()=>{bodyReads++;return Promise.resolve(success(count));}});
    await Promise.resolve();
    assert.equal(bodyReads,0,"late headers are not decoded");
    assert.equal(calls,1,"no POST replay");
  }
});

test("MIG-0722 U03c: the same five-second deadline spans headers and success body", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [operation,,,,count] of fixtures) {
    let releaseHeaders, releaseBody, enterHeaders, enterBody, signal, calls=0, bodyReads=0;
    const headersEntered = new Promise(resolve => { enterHeaders=resolve; });
    const bodyEntered = new Promise(resolve => { enterBody=resolve; });
    const headers = new Promise(resolve => { releaseHeaders=resolve; });
    const body = new Promise(resolve => { releaseBody=resolve; });
    const api = createManageSlotListWriteApi(async (_path, init) => {
      calls++;
      signal=init.signal;
      enterHeaders();
      return headers;
    }, "ev1", true);
    const pending = api.execute(operation);
    await headersEntered;
    t.mock.timers.tick(3_000);
    releaseHeaders({status:200,ok:true,type:"basic",redirected:false,
      headers:new Headers({"content-type":"application/json"}),
      json:()=>{bodyReads++;enterBody();return body;}});
    await bodyEntered;
    assert.equal(signal.aborted,false,"headers alone do not restart or expire the deadline");
    t.mock.timers.tick(2_000);
    assert.deepEqual(await pending,{status:"unverified"});
    assert.equal(signal.aborted,true,"the original dispatch deadline aborts the body stream");
    releaseBody(success(count));
    await Promise.resolve();
    assert.equal(bodyReads,1);
    assert.equal(calls,1,"no POST replay");
  }
});


test("MIG-0722 U03c: direct 409 before the total deadline remains conflict when optional guidance stalls", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const messages = [
    "対象に空き枠以外または存在しない枠があります。",
    "予約中の枠だけ解放できます。",
    "提出済みの枠だけ強制解放できます。",
    "提出済みの枠だけを操作できます。",
    "対象に空き枠以外または存在しない枠があります。",
    "対象に予約中以外または存在しない枠があります。",
    "存在しない枠が含まれています。",
  ];
  for (const [index, [operation,,,,count]] of fixtures.entries()) {
    for (const mode of ["stalled", "timely", "late-headers"]) {
      let releaseHeaders, releaseBody, enterBody, signal, calls = 0, bodyReads = 0;
      const bodyEntered = new Promise(resolve => { enterBody = resolve; });
      const headers = new Promise(resolve => { releaseHeaders = resolve; });
      const body = new Promise(resolve => { releaseBody = resolve; });
      const api = createManageSlotListWriteApi(async (_path, init) => {
        calls++;
        signal = init.signal;
        return headers;
      }, "ev1", true);
      const other = createManageSlotListWriteApi(async () => {
        calls++;
        return response(success(count));
      }, "ev1", true);
      const running = api.execute(operation);
      const receipt = {status:409, ok:false, type:"basic", redirected:false,
        headers:new Headers({"content-type":"application/json"}),
        json:()=>{bodyReads++; enterBody(); return body;}};
      t.mock.timers.tick(mode === "timely" ? 4_900 : 4_999);
      if (mode === "late-headers") {
        t.mock.timers.tick(1);
        assert.deepEqual(await running,{status:"unverified"});
        releaseHeaders(receipt);
        await Promise.resolve();
        assert.equal(bodyReads,0);
        assert.equal(signal.aborted,true);
      } else {
        releaseHeaders(receipt);
        await bodyEntered;
        assert.deepEqual(await other.execute(operation),{status:"busy"});
        if (mode === "timely") {
          releaseBody({ok:false,message:messages[index]});
          assert.deepEqual(await running,{status:"conflict",message:messages[index]});
          assert.equal(signal.aborted,false);
        } else {
          t.mock.timers.tick(1);
          assert.deepEqual(await running,{status:"conflict"});
          assert.equal(signal.aborted,true);
          releaseBody({ok:false,message:messages[index]});
        }
        assert.equal(bodyReads,1);
      }
      assert.equal(calls,1,"no automatic write replay");
      // Explicit later operation represents an authorized host readback.
      assert.deepEqual(await other.execute(operation),{status:"ok",data:success(count)});
      assert.equal(calls,2);
      t.mock.timers.tick(250);
    }
  }
});
