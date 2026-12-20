import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runPageRenderRecoveryStage } from "./index.ts";
import { MAX_RECOVERY_DOORBELLS, recoverPendingPageRenders } from "../../apps/site/src/gateway/pageRenderRecovery.ts";

test("MIG-0411 T07: optional producer absent -> skipped without any D1 statement", async () => {
  const db = { prepare() { throw new Error("DB must not be queried without Queue binding"); } };
  assert.deepEqual(await runPageRenderRecoveryStage({ DB: db }), { skipped: 1 });
});

test("MIG-0411 T07: pending rows send doorbells in order with one bounded D1 SELECT", async () => {
  const sql = [];
  const queue = [];
  const rows = [
    { entity: "event", entity_id: "e1" },
    { entity: "video", entity_id: "v1" },
    { entity: "user", entity_id: "u1" },
  ];
  const db = {
    prepare(query) {
      sql.push(query);
      return {
        bind(limit) {
          assert.equal(limit, MAX_RECOVERY_DOORBELLS);
          return { all: async () => ({ results: rows }) };
        },
      };
    },
  };
  const result = await runPageRenderRecoveryStage({
    DB: db,
    PAGE_RENDER_QUEUE: { send: async (body) => { queue.push(body); } },
  });
  assert.deepEqual(result, { processed: 3, skipped: 0 });
  assert.equal(sql.length, 1);
  assert.match(sql[0], /request_version > rendered_version/);
  assert.match(sql[0], /ORDER BY requested_at ASC LIMIT \?/);
  assert.deepEqual(queue, [
    { type: "render-page", kind: "event", id: "e1" },
    { type: "render-page", kind: "video", id: "v1" },
    { type: "render-page", kind: "user", id: "u1" },
  ]);
});

test("MIG-0411 T07: send failure stays retryable (Cron reports failure on this invocation)", async () => {
  const db = { prepare() { return { bind() { return { all: async () => ({ results: [
    { entity: "video", entity_id: "v1" },
  ] }) }; } }; } };
  await assert.rejects(runPageRenderRecoveryStage({
    DB: db,
    PAGE_RENDER_QUEUE: { send: async () => { throw new Error("queue unavailable"); } },
  }), /queue unavailable/);
});


test("MIG-0411: invalid recovery limits never query or send", async () => {
  for (const limit of [NaN, Infinity, -Infinity, null, "5", {}]) {
    let queries = 0, sends = 0;
    const db = { prepare() { queries++; throw Error("unexpected query"); } };
    const queue = { async send() { sends++; } };
    await assert.rejects(recoverPendingPageRenders(db, queue, limit), /invalid limit/);
    assert.deepEqual([queries, sends], [0, 0]);
  }
});

test("MIG-0411: recovery rejects incomplete, failed and over-limit D1 receipts before sending", async () => {
  const row = id => ({ entity: "video", entity_id: id });
  const valid = [row("v1"), row("v2")];
  const faults = [null, undefined, {}, { results: null }, { results: {} }, { results: "rows" },
    { success: false, results: [] }, { success: false, results: valid },
    { success: "true", results: valid },
    { results: Array.from({length: 6}, (_, i) => row("v" + i)) },
    { results: [row("v1"), null] }, { results: [row("v1"), ,] },
    { results: [row("v1"), { entity: "group", entity_id: "g" }] },
    { results: [row("v1"), { entity: "user", entity_id: 42 }] },
    { results: [row("v1"), { entity: "event", entity_id: "" }] }];
  for (const result of faults) {
    let queries = 0, sends = 0;
    const db = { prepare(sql) {
      queries++;
      assert.match(sql, /request_version > rendered_version/);
      return { bind(limit) {
        assert.equal(limit, MAX_RECOVERY_DOORBELLS);
        return { all: async () => result };
      } };
    } };
    await assert.rejects(runPageRenderRecoveryStage({
      DB: db, PAGE_RENDER_QUEUE: { async send() { sends++; } },
    }), /invalid D1 result/);
    assert.deepEqual([queries, sends], [1, 0]);
  }
  // A receipt must respect the requested smaller bound, not merely the global 5.
  let sends = 0;
  const db = { prepare() { return { bind(limit) {
    assert.equal(limit, 1);
    return { all: async () => ({ results: valid }) };
  } }; } };
  await assert.rejects(recoverPendingPageRenders(db, { async send() { sends++; } }, 1),
    /invalid D1 result/);
  assert.equal(sends, 0);
});

test("MIG-0411: recovery captures the bounded doorbell batch before the first send", async () => {
  for (const [requested, expected] of [[-4, 1], [0, 1], [2.9, 2], [5, 5], [100, 5]]) {
    for (const mutation of ["none", "append", "replace", "clear"]) {
      const rows = Array.from({length: expected}, (_, i) => ({ entity: "video", entity_id: "v" + i }));
      const admitted = rows.map(row => ({type: "render-page", kind: row.entity, id: row.entity_id}));
      let queries = 0;
      const sent = [];
      const db = { prepare() { queries++; return { bind(limit) {
        assert.equal(limit, expected);
        return { all: async () => ({ success: true, results: rows }) };
      } }; } };
      const count = await recoverPendingPageRenders(db, { async send(message) {
        sent.push(message);
        if (sent.length !== 1) return;
        if (mutation === "append") rows.push(...Array.from({length: 10}, () => ({entity:"event",entity_id:"extra"})));
        if (mutation === "replace" && rows[1]) { rows[1].entity = "user"; rows[1].entity_id = "changed"; }
        if (mutation === "clear") rows.length = 0;
      } }, requested);
      assert.equal(queries, 1);
      assert.equal(count, expected);
      assert.deepEqual(sent, admitted);
    }
  }
  for (const success of [undefined, true]) {
    const db = { prepare() { return { bind() { return { all: async () => ({success,results:[]}) }; } }; } };
    assert.deepEqual(await runPageRenderRecoveryStage({
      DB: db, PAGE_RENDER_QUEUE: { async send() { throw Error("unexpected send"); } },
    }), {processed:0,skipped:1});
  }
});


test("MIG-0411: recovery refuses unroutable or noncanonical tracker identities and duplicate SELECT rows", async () => {
  const make = (entity,entity_id) => ({entity,entity_id});
  const good=[make("event","e1"),make("video","Shared"),make("user","shared"),make("video","x".repeat(128)),make("event","e1:2")];
  const invalid=["","x".repeat(129),"a/b","a\\b","a%20b","a..b",".."," ","a b","a\tb","a\nb","a\0b","a\u007fb",null,1,{}];
  const faults=[];
  for(const kind of ["event","video","user"]){
    for(const id of invalid)faults.push([good[0],make(kind,id)]);
  }
  for(const id of ["@","@@","@name","Mixed_Case","UPPER","İ"])faults.push([good[0],make("user",id)]);
  faults.push([good[0],{...good[0]}],[good[1],good[0],{...good[1]}],
    [good[0],Object.assign([],{entity:"event",entity_id:"array"})]);
  for(const rows of faults){
    let queries=0,sends=0;
    const db={prepare(){queries++;return {bind(limit){
      assert.equal(limit,5);
      return {all:async()=>({success:true,results:rows})};
    }}}};
    await assert.rejects(recoverPendingPageRenders(db,{async send(){sends++;}}),/invalid D1 result/);
    assert.deepEqual([queries,sends],[1,0]);
  }
  // A result array carrying a results property is not a valid D1 receipt.
  const malformed=Object.assign([],{success:true,results:good});
  let sends=0;
  await assert.rejects(recoverPendingPageRenders({prepare(){return{bind(){return{all:async()=>malformed}}}}},
    {async send(){sends++;}}),/invalid D1 result/);
  assert.equal(sends,0);
  // Equal IDs in different namespaces remain separate; preserve order,
  // case-sensitive event/video identities, and the inclusive length cap.
  const valid=[good,[make("video","Same"),make("video","same"),make("event","same"),make("user","same")]];
  for(const rows of valid){
    const sent=[];let queries=0;
    const count=await recoverPendingPageRenders({prepare(){queries++;return{bind(limit){
      assert.equal(limit,5);return{all:async()=>({results:rows})};
    }}}},{async send(m){sent.push(m);}});
    assert.equal(count,rows.length);
    assert.equal(queries,1);
    assert.deepEqual(sent,rows.map(row=>({type:"render-page",kind:row.entity,id:row.entity_id})));
  }
});


test("MIG-0411: Cron recovery stops dispatch at every cancellation boundary", async () => {
  const rows = Array.from({length:5},(_,i)=>({entity:"video",entity_id:"v"+i}));
  const expected = rows.map(row=>({type:"render-page",kind:row.entity,id:row.entity_id}));
  for (const point of ["none","before","query","empty-query","send-1","send-2","send-3","send-4","send-5"]) {
    for (const entry of ["stage","helper"]) {
      const controller = new AbortController();
      // A Cron lease may use a custom Error reason rather than AbortError.
      const cancellation = new Error("cron lease lost: recovery test");
      const sent = [];
      let queries = 0;
      if(point==="before")controller.abort(cancellation);
      const db={prepare(sql){
        queries++;
        assert.match(sql,/ORDER BY requested_at ASC LIMIT \?/);
        return {bind(limit){
          assert.equal(limit,5);
          return {async all(){
            if(point==="query"||point==="empty-query")controller.abort(cancellation);
            return {success:true,results:point==="empty-query"?[]:rows};
          }};
        }};
      }};
      const queue={async send(message){
        sent.push(message);
        if(point==="send-"+sent.length)controller.abort(cancellation);
      }};
      const pending=entry==="stage"
        ?runPageRenderRecoveryStage({DB:db,PAGE_RENDER_QUEUE:queue},controller.signal)
        :recoverPendingPageRenders(db,queue,5,controller.signal);
      if(point==="none"){
        assert.deepEqual(await pending,entry==="stage"?{processed:5,skipped:0}:5);
      }else{
        await assert.rejects(pending,error=>error===cancellation);
      }
      const count=point==="none"?5:point.startsWith("send-")?Number(point.slice(5)):0;
      assert.deepEqual(sent,expected.slice(0,count));
      assert.equal(queries,point==="before"?0:1);
      // D1 was read only. Previously accepted sends cannot be recalled.
      assert.equal(controller.signal.aborted,point!=="none");
    }
  }
  const controller=new AbortController();
  const reason=new Error("cron wall-clock deadline exceeded: recovery test");
  controller.abort(reason);
  await assert.rejects(runPageRenderRecoveryStage({
    DB:{prepare(){throw Error("unexpected D1 query");}},
  },controller.signal),error=>error===reason);
});

test("MIG-0411: Cron passes its lease signal into the page render recovery stage",()=>{
  const source=readFileSync(new URL("./index.ts",import.meta.url),"utf8");
  const start=source.indexOf('"page-render-recovery",');
  assert.ok(start>=0);
  const call=source.slice(start,start+500);
  assert.match(call,/signal\?\.throwIfAborted\(\)/);
  assert.match(call,/runPageRenderRecoveryStage\(budgetEnv, signal\)/);
});

test("MIG-0411: Cron refuses lossy UTF-16 identities before any Queue send", async () => {
  const bad = ["\uD800", "\uDFFF", "a\uD800b", "a\uDC00b", "\uD800\uD800",
    "\uDC00\uD800", "\uD83D\uDE00\uD800"];
  const good = {entity:"event",entity_id:"valid"};
  for (const entity of ["video","event","user"]) {
    for (const entity_id of bad) {
      let reads=0,sends=0;
      const db={prepare(){reads++;return{bind(limit){
        assert.equal(limit,5);
        return{all:async()=>({success:true,results:[good,{entity,entity_id}]})};
      }}}};
      await assert.rejects(recoverPendingPageRenders(db,{async send(){sends++;}}),/invalid D1 result/);
      assert.deepEqual([reads,sends],[1,0]);
    }
  }
  const rows=[{entity:"event",entity_id:"a\uD83D\uDE00b"},
    {entity:"video",entity_id:"\uD800\uDC00"},{entity:"user",entity_id:"\uDBFF\uDFFF"}];
  const sent=[];
  assert.equal(await recoverPendingPageRenders({prepare(){return{bind(){return{
    all:async()=>({success:true,results:rows})
  }}}}},{async send(m){sent.push(m);}}),rows.length);
  assert.deepEqual(sent,rows.map(({entity,entity_id})=>({type:"render-page",kind:entity,id:entity_id})));
});

test("MIG-0411: Cron rejects URL structural delimiters before the first recovered send", async () => {
  const good={entity:"video",entity_id:"valid"};
  const invalid=[".","a?b","a#b","?","#","?x=1","#fragment","name?","name#"];
  for(const kind of ["video","user","event"]){
    for(const id of invalid){
      let queries=0,sends=0;
      const db={prepare(){queries++;return {bind(limit){
        assert.equal(limit,MAX_RECOVERY_DOORBELLS);
        return {all:async()=>({success:true,results:[good,{entity:kind,entity_id:id}]})};
      }}}};
      await assert.rejects(recoverPendingPageRenders(db,{async send(){sends++;}}),/invalid D1 result/);
      assert.deepEqual([queries,sends],[1,0]);
    }
    const rows=["a.b","a:b","é","_a","-a"].map(entity_id=>({entity:kind,entity_id}));
    const sent=[];
    const count=await recoverPendingPageRenders({prepare(){return {bind(limit){
      assert.equal(limit,MAX_RECOVERY_DOORBELLS);
      return {all:async()=>({results:rows})};
    }}}},{async send(m){sent.push(m);}});
    assert.equal(count,5);
    assert.deepEqual(sent,rows.map(row=>({type:"render-page",kind,id:row.entity_id})));
  }
});
