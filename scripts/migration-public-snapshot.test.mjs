import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
 loadPublicBuildSnapshot, newSnapshotBuildMetrics, SnapshotBuildError, loadListingPayload, LIST_FIRST_PAGE_KEY
} from "../apps/site/src/lib/publicDataLoader.ts";

const key="snapshot/video/public_demo.json";
const generation="fixture-generation-01";
const data={kind:"video",id:"public_demo",title:"Synthetic public video",privateEmail:"never-export"};
const sha256=payload=>createHash("sha256").update(JSON.stringify(payload)).digest("hex");
const pack=(payload=data,overrides={})=>Buffer.from(JSON.stringify({
 schemaVersion:1,generation,key,visibility:"public",payload,sha256:sha256(payload),...overrides
}));
const manifest=(overrides={})=>({schemaVersion:1,generation,allowedKeys:[key],blockedKeys:[],...overrides});
const options=(m=manifest(),metrics=newSnapshotBuildMetrics())=>({generation,manifest:m,metrics});
const source=(bytes)=>({read:async()=>bytes});
async function rejects(bytes,code,opts=options()){
 await assert.rejects(()=>loadPublicBuildSnapshot(source(bytes),key,opts),
  e=>e instanceof SnapshotBuildError&&e.code===code,`expected ${code}`);
}
test("valid public projection accepts bounded DTO only and measures work",async()=>{
 const metrics=newSnapshotBuildMetrics(),snapshot=await loadPublicBuildSnapshot(source(pack()),key,options(manifest(),metrics));
 assert.deepEqual(snapshot,{kind:"video",id:"public_demo",title:"Synthetic public video"});
 assert.equal(metrics.reads,1);assert.equal(metrics.accepted,1);assert.equal(metrics.rejected,0);
 assert.ok(metrics.bytes>0);assert.ok(metrics.parseMs>=0);
 assert.doesNotMatch(JSON.stringify(snapshot),/never-export|privateEmail/);
});
test("manifest unavailable, blocked and missing allowlist fail before source read",async()=>{
 let reads=0;
 const s={read:async()=>{reads++;return pack();}};
 for(const m of [null,manifest({generation:"stale"}),manifest({blockedKeys:[key]}),manifest({allowedKeys:[]})]){
  await assert.rejects(()=>loadPublicBuildSnapshot(s,key,options(m)),SnapshotBuildError);
 }
 assert.equal(reads,0);
});
test("private envelope is rejected even if manifest is stale allow",async()=>rejects(pack(data,{visibility:"private"}),"NOT_PUBLIC"));
test("generation mismatch fails closed",async()=>rejects(pack(data,{generation:"old"}),"GENERATION_MISMATCH"));
test("missing and corrupt objects fail closed",async()=>{
 await rejects(null,"SNAPSHOT_MISSING");await rejects(Buffer.from("{"),"INVALID_JSON");
 await rejects(pack(data,{sha256:"a".repeat(64)}),"HASH_MISMATCH");
});
test("oversized fixture is rejected before JSON parse",async()=>{
 await rejects(pack(),"INVALID_SIZE",{...options(),maxBytes:3});
});
test("wrong key, entity identity and malformed data are rejected",async()=>{
 await rejects(pack(data,{key:"snapshot/video/other.json"}),"GENERATION_MISMATCH");
 await rejects(pack({...data,id:"private_other"}),"ENTITY_MISMATCH");
 await rejects(pack({...data,id:"../private"}),"INVALID_PAYLOAD");
});
test("source failures never allow implicit live D1 fallback",async()=>{
 await assert.rejects(()=>loadPublicBuildSnapshot({read:()=>Promise.reject(Error("R2 failed"))},key,options()),
  e=>e instanceof SnapshotBuildError&&e.code==="SOURCE_UNAVAILABLE");
});

// MIG-0403 U01: the representative-page fields are projected by allow list per kind.
const loadAs=async(payload)=>{
 const k=`snapshot/${payload.kind}/${payload.id}.json`;
 const bytes=Buffer.from(JSON.stringify({schemaVersion:1,generation,key:k,visibility:"public",payload,sha256:sha256(payload)}));
 return loadPublicBuildSnapshot(source(bytes),k,options(manifest({allowedKeys:[k]})));
};
test("MIG-0403 U01: video DTO keeps only the public page fields",async()=>{
 const snapshot=await loadAs({
  kind:"video",id:"public_demo",title:"Video 1",youtubeVideoId:"abcDEF12345",creatorName:"Creator",creatorXUserId:"creator_x",
  creatorIconUrl:"https://example.com/icon.png",creatorHasPublicProfile:true,creatorYoutubeChannelUrl:"https://www.youtube.com/@c",
  scheduledTime:1792238400,music:"Song",credit:"Artist",introComment:"Intro",highlights:"High",
  visibility_status:"private",privateEmail:"secret@example.com",internalFlags:{adminOnly:true},
 });
 assert.deepEqual(snapshot,{
  kind:"video",id:"public_demo",title:"Video 1",youtubeVideoId:"abcDEF12345",creatorName:"Creator",creatorXUserId:"creator_x",
  creatorIconUrl:"https://example.com/icon.png",creatorHasPublicProfile:true,creatorYoutubeChannelUrl:"https://www.youtube.com/@c",
  scheduledTime:1792238400,music:"Song",credit:"Artist",introComment:"Intro",highlights:"High",
 });
});
test("MIG-0403 U01: user and event DTOs keep only the public page fields",async()=>{
 assert.deepEqual(await loadAs({kind:"user",id:"user_demo",title:"Alice",name:"Alice",iconUrl:"/i.png",profileText:"Bio",
  youtubeChannelUrl:"https://www.youtube.com/@a",secretToken:"xyz",approval_status:"approved"}),
  {kind:"user",id:"user_demo",title:"Alice",name:"Alice",iconUrl:"/i.png",profileText:"Bio",youtubeChannelUrl:"https://www.youtube.com/@a"});
 assert.deepEqual(await loadAs({kind:"event",id:"event_demo",title:"Ev",explanation:"Ex",imageUrl:"https://e.com/b.jpg",iconUrl:"/i.png",
  statusLabel:"開始前",periodLabel:"2026/11/01 〜 11/30",entryAction:"reserve",internalBudget:100000}),
  {kind:"event",id:"event_demo",title:"Ev",explanation:"Ex",imageUrl:"https://e.com/b.jpg",iconUrl:"/i.png",
   statusLabel:"開始前",periodLabel:"2026/11/01 〜 11/30",entryAction:"reserve"});
});
test("MIG-0403 U01: fields of another kind are not projected",async()=>{
 const snapshot=await loadAs({kind:"user",id:"user_demo",title:"Alice",youtubeVideoId:"abcDEF12345",explanation:"x",creatorName:"y"});
 assert.deepEqual(snapshot,{kind:"user",id:"user_demo",title:"Alice"});
});
test("MIG-0403 U01: unsafe URLs, malformed IDs and wrong types are dropped",async()=>{
 const snapshot=await loadAs({
  kind:"video",id:"bad_url_video",title:"Bad",creatorIconUrl:"javascript:alert(1)",creatorYoutubeChannelUrl:"//evil.example/x",
  youtubeVideoId:"malicious<script>",creatorXUserId:"../admin",creatorHasPublicProfile:"yes",scheduledTime:"1792238400",
  music:"",introComment:42,
 });
 assert.deepEqual(snapshot,{kind:"video",id:"bad_url_video",title:"Bad"});
 const user=await loadAs({kind:"user",id:"u",title:"U",iconUrl:"data:text/html,<script>alert(1)</script>",youtubeChannelUrl:"/\\evil.example"});
 assert.deepEqual(user,{kind:"user",id:"u",title:"U"});
 const event=await loadAs({kind:"event",id:"e",title:"E",imageUrl:"vbscript:x",entryAction:"delete"});
 assert.deepEqual(event,{kind:"event",id:"e",title:"E"});
});
test("MIG-0403 regression: URL-parser control characters cannot turn snapshot paths into offsite links",async()=>{
 const unsafe=[
  "/\t/evil.example/icon.png",
  "/\r/evil.example/icon.png",
  "/\n/evil.example/icon.png",
  "/\\evil.example/icon.png",
  "//evil.example/icon.png",
  "/safe/\t/evil.example/icon.png",
 ];
 for(const url of unsafe){
  const event=await loadAs({kind:"event",id:"event_url",title:"Event",iconUrl:url,imageUrl:url});
  assert.equal(event.iconUrl,undefined,JSON.stringify(url));
  assert.equal(event.imageUrl,undefined,JSON.stringify(url));
 }
});

test("MIG-0403 regression: network-path references never pass the synthetic base origin check",async()=>{
 const unsafe=[];
 for(const prefix of ["//","///","////","/////"]){
  for(const host of ["snapshot.invalid","SNAPSHOT.INVALID","snapshot.invalid:443","username@snapshot.invalid","snapshot.invalid:0443","%73napshot.invalid"]){
   for(const suffix of ["/img.png","?x=1","#frag",""])unsafe.push(prefix+host+suffix);
  }
 }
 for(const url of unsafe){
  for(const [kind,fields] of [
   ["video",["creatorIconUrl","creatorYoutubeChannelUrl"]],
   ["user",["iconUrl","youtubeChannelUrl"]],
   ["event",["iconUrl","imageUrl"]],
  ]){
   const base={kind,id:"public_demo",title:"Public"};
   const dto=await loadAs({...base,...Object.fromEntries(fields.map(field=>[field,url]))});
   assert.deepEqual(dto,base,JSON.stringify(url));
  }
 }
 for(const url of ["/","/brand/icon.png?size=128&theme=dark","/path//internal","/%2F%2Fsnapshot.invalid",
  "https://snapshot.invalid/icon.png","http://example.com/i.png"]){
  const dto=await loadAs({kind:"event",id:"public_demo",title:"Public",iconUrl:url,imageUrl:url});
  assert.equal(dto.iconUrl,url);
  assert.equal(dto.imageUrl,url);
 }
 const trimmed=await loadAs({kind:"user",id:"public_demo",title:"Public",
  iconUrl:"  //snapshot.invalid/a  ",youtubeChannelUrl:"  /brand/icon.png  "});
 assert.equal(trimmed.iconUrl,undefined);
 assert.equal(trimmed.youtubeChannelUrl,"/brand/icon.png");
});

test("MIG-0403 regression: ordinary site-relative paths and HTTPS sources retain their original values",async()=>{
 const user=await loadAs({
  kind:"user",id:"user_icon",title:"User",
  iconUrl:"/brand/icon.png?size=128&theme=dark",
  youtubeChannelUrl:"https://www.youtube.com/@creator",
 });
 assert.equal(user.iconUrl,"/brand/icon.png?size=128&theme=dark");
 assert.equal(user.youtubeChannelUrl,"https://www.youtube.com/@creator");
 const event=await loadAs({
  kind:"event",id:"event_icon",title:"Event",
  iconUrl:"/images/event-cover.png",
  imageUrl:"https://images.example.com/banner.jpg",
 });
 assert.equal(event.iconUrl,"/images/event-cover.png");
 assert.equal(event.imageUrl,"https://images.example.com/banner.jpg");
});

test("MIG-0403 U01: long text is clamped and an oversized title is rejected",async()=>{
 const snapshot=await loadAs({kind:"video",id:"v",title:"V",introComment:"a".repeat(6000),creatorName:"n".repeat(150)});
 assert.equal(snapshot.introComment.length,5000);assert.equal(snapshot.creatorName.length,100);
 await assert.rejects(()=>loadAs({kind:"user",id:"over_user",title:"A".repeat(301)}),e=>e instanceof SnapshotBuildError&&e.code==="INVALID_PAYLOAD");
});
test("F-06: CURRENT ids starting with `_` or `-` are accepted and creatorXUserId is kept",async()=>{
 assert.deepEqual(await loadAs({kind:"user",id:"_foo",title:"Foo"}),{kind:"user",id:"_foo",title:"Foo"});
 assert.deepEqual(await loadAs({kind:"user",id:"-foo",title:"Foo"}),{kind:"user",id:"-foo",title:"Foo"});
 assert.deepEqual(await loadAs({kind:"event",id:"-ev_01",title:"Ev"}),{kind:"event",id:"-ev_01",title:"Ev"});
 assert.deepEqual(await loadAs({kind:"video",id:"_v1",title:"V",creatorXUserId:"_foo",creatorHasPublicProfile:true}),
  {kind:"video",id:"_v1",title:"V",creatorXUserId:"_foo",creatorHasPublicProfile:true});
 assert.equal((await loadAs({kind:"video",id:"v1",title:"V",creatorXUserId:"Foo_Bar"})).creatorXUserId,"Foo_Bar");
});
test("F-06: unsafe or non-CURRENT ids are still rejected",async()=>{
 for(const id of ["","../private","a/b","a\\b","a.b",".","-".repeat(129),"a b"]){
  await assert.rejects(()=>loadPublicBuildSnapshot(source(pack({...data,id})),key,options()),
   e=>e instanceof SnapshotBuildError&&e.code==="INVALID_PAYLOAD",id);
 }
 for(const creatorXUserId of ["-foo","a".repeat(64)]){
  assert.equal((await loadAs({kind:"video",id:"v1",title:"V",creatorXUserId})).creatorXUserId,creatorXUserId,creatorXUserId);
 }
 for(const creatorXUserId of ["a".repeat(129),"../admin","a/b","a.b",""]){
  assert.equal((await loadAs({kind:"video",id:"v1",title:"V",creatorXUserId})).creatorXUserId,undefined,creatorXUserId);
 }
});

test("MIG-0627: snapshot digest rejects nonfinite JSON numbers and unhashable receipts", async()=>{
  const k=LIST_FIRST_PAGE_KEY;
  const wrap=(payloadText,hash=sha256(JSON.parse(payloadText)))=>Buffer.from(
    JSON.stringify({schemaVersion:1,generation,key:k,visibility:"public",sha256:hash}).slice(0,-1)+
    ',"payload":'+payloadText+'}');
  const check=async(bytes,code,expected)=>{
    const metrics=newSnapshotBuildMetrics();
    let reads=0;
    const read=()=>loadListingPayload({read:async(key)=>{
      reads++;assert.equal(key,k);return bytes;
    }},k,{generation,manifest:{schemaVersion:1,generation,allowedKeys:[k],blockedKeys:[]},metrics});
    if(code)await assert.rejects(read,e=>e instanceof SnapshotBuildError&&e.code===code);
    else assert.deepEqual(await read(),expected);
    assert.equal(reads,1);
    assert.equal(metrics.reads,1);
    assert.equal(metrics.bytes,bytes.byteLength);
    assert.equal(metrics.accepted,code?0:1);
    assert.equal(metrics.rejected,code?1:0);
  };
  for(const raw of ["1e309","-1e309","[1e309]",'{"items":[{"score":-1e309}]}',
    '{"nested":{"score":1e400}}']){
    // The hash was computed from the lossy reserialization. Old admission
    // accepts the overflowed value while the digest covers null instead.
    await check(wrap(raw),"INVALID_PAYLOAD");
  }
  for(const raw of ["null","0","-0","1e308","-1e308",'{"items":[{"score":1.25,"label":"日本語"}],"extra":null}']){
    await check(wrap(raw),null,JSON.parse(raw));
  }
  const validHash=sha256(null);
  for(const hash of [null,[],[validHash],{},validHash.toUpperCase(),"not-a-hash"]){
    await check(wrap("null",hash),"INVALID_HASH");
  }
  const missing=Buffer.from(JSON.stringify({schemaVersion:1,generation,key:k,visibility:"public",sha256:validHash}));
  await check(missing,"INVALID_ENVELOPE");
  // The receipt fits the byte budget, but cannot be safely serialized by
  // the JS engine. Preserve the typed fail-closed result and metrics.
  await check(wrap("[".repeat(20000)+"0"+"]".repeat(20000),validHash),"INVALID_PAYLOAD");
  await check(wrap("null","0".repeat(64)),"HASH_MISMATCH");
  await check(wrap('{"items":[]}',"0".repeat(64)),"HASH_MISMATCH");
});

test("MIG-0627: each snapshot read retains its admitted generation, policy and byte limit", async()=>{
  const k=LIST_FIRST_PAGE_KEY, payload={items:[]}, newGeneration="replacement-generation";
  const cases=[
    ["new generation",o=>{o.generation=newGeneration;},"MANIFEST_UNAVAILABLE",newGeneration],
    ["both generations",o=>{o.generation=o.manifest.generation=newGeneration;},"MANIFEST_UNAVAILABLE",newGeneration],
    ["manifest generation",o=>{o.manifest.generation=newGeneration;},"MANIFEST_UNAVAILABLE",generation],
    ["manifest schema",o=>{o.manifest.schemaVersion=2;},"MANIFEST_UNAVAILABLE",generation],
    ["manifest replaced",o=>{o.manifest={...o.manifest};},"MANIFEST_UNAVAILABLE",generation],
    ["allowed array replaced",o=>{o.manifest.allowedKeys=[k];},"MANIFEST_UNAVAILABLE",generation],
    ["blocked array replaced",o=>{o.manifest.blockedKeys=[];},"MANIFEST_UNAVAILABLE",generation],
    ["in-place revoke",o=>{o.manifest.blockedKeys.push(k);},"NOT_PUBLIC",generation],
    ["in-place remove",o=>{o.manifest.allowedKeys.splice(0,1);},"NOT_PUBLIC",generation],
    ["larger limit",o=>{o.maxBytes=4096;},"INVALID_LIMIT",generation],
    ["smaller limit",o=>{o.maxBytes=1;},"INVALID_LIMIT",generation],
    ["unchanged",()=>{},null,generation],
    ["unrelated key membership",o=>{o.manifest.allowedKeys.push("snapshot/list/other.json");o.manifest.blockedKeys.push("snapshot/list/unrelated.json");},null,generation],
    ["mismatched envelope only",()=>{},"GENERATION_MISMATCH",newGeneration],
  ];
  for(const [label,mutate,code,returnedGeneration] of cases){
    const metrics=newSnapshotBuildMetrics();
    const opts={generation,manifest:manifest({allowedKeys:[k]}),metrics,maxBytes:2048};
    const bytes=pack(payload,{key:k,generation:returnedGeneration});
    let reads=0, release;
    const pending=loadListingPayload({read(requested){
      reads++;assert.equal(requested,k);return new Promise(resolve=>{release=resolve;});
    }},k,opts);
    assert.equal(reads,1,label);
    mutate(opts);
    release(bytes);
    if(code)await assert.rejects(pending,e=>e instanceof SnapshotBuildError&&e.code===code,label);
    else assert.deepEqual(await pending,payload,label);
    assert.deepEqual([metrics.reads,metrics.accepted,metrics.rejected],[1,code?0:1,code?1:0],label);
    assert.equal(metrics.bytes,code&&code!=="GENERATION_MISMATCH"?0:bytes.byteLength,label);
  }
  // Policy changes must not turn a missing optional snapshot into an
  // ordinary omission receipt, and an unchanged explicit miss still works.
  for(const changed of [false,true]){
    const metrics=newSnapshotBuildMetrics();
    const opts={generation,manifest:manifest({allowedKeys:[k]}),metrics};
    let release;
    const pending=loadListingPayload({read:()=>new Promise(resolve=>{release=resolve;})},k,opts);
    if(changed)opts.generation=newGeneration;
    release(null);
    await assert.rejects(pending,e=>e instanceof SnapshotBuildError&&e.code===(changed?"MANIFEST_UNAVAILABLE":"SNAPSHOT_MISSING"));
    assert.deepEqual([metrics.reads,metrics.bytes,metrics.accepted,metrics.rejected],[1,0,0,1]);
  }
});

test("MIG-0627: snapshot source distinguishes missing from invalid and measures intrinsic bytes", async()=>{
  const k=LIST_FIRST_PAGE_KEY,payload={items:[{label:"日本語😀"}]};
  const raw=pack(payload,{key:k});
  const run=async(bytes,cap,code,expectedBytes)=>{
    const metrics=newSnapshotBuildMetrics();
    let calls=0;
    const read=()=>loadListingPayload({read:async(requested)=>{
      calls++;assert.equal(requested,k);return bytes;
    }},k,{generation,manifest:manifest({allowedKeys:[k]}),maxBytes:cap,metrics});
    if(code)await assert.rejects(read,e=>e instanceof SnapshotBuildError&&e.code===code);
    else assert.deepEqual(await read(),payload);
    assert.equal(calls,1);
    assert.deepEqual([metrics.reads,metrics.bytes,metrics.accepted,metrics.rejected],
      [1,expectedBytes,code?0:1,code?1:0]);
    if(code==="INVALID_SIZE"||code==="SNAPSHOT_MISSING")assert.equal(metrics.parseMs,0);
  };
  await run(null,raw.length,"SNAPSHOT_MISSING",0);
  for(const invalid of [undefined,false,0,"",NaN,{},[],new Uint16Array(2),
    new DataView(new ArrayBuffer(2)),Object.create(Uint8Array.prototype),
    Object.assign(Object.create(null),{[Symbol.toStringTag]:"Uint8Array",byteLength:1}),
    new Uint8Array(0)]){
    await run(invalid,raw.length,"INVALID_SIZE",0);
  }
  const detached=new Uint8Array(raw);
  structuredClone(detached.buffer,{transfer:[detached.buffer]});
  await run(detached,raw.length,"INVALID_SIZE",0);
  for(const make of [
    ()=>new Uint8Array(raw),()=>Buffer.from(raw),
    ()=>new Uint8Array([0,...raw,0]).subarray(1,raw.length+1),
    ()=>new (class extends Uint8Array {})(raw),
  ]){
    for(const shadow of [0,1,raw.length-1,raw.length+1,NaN,-1,"1",Infinity]){
      const bytes=make();
      Object.defineProperty(bytes,"byteLength",{value:shadow});
      await run(bytes,raw.length-1,"INVALID_SIZE",0);
      await run(bytes,raw.length,null,raw.length);
    }
    const bytes=make();
    Object.defineProperty(bytes,"byteLength",{get(){throw Error("shadow size");}});
    await run(bytes,raw.length,null,raw.length);
    const bad=make();
    bad[0]=0xff;
    Object.defineProperty(bad,"byteLength",{value:1});
    await run(bad,raw.length,"INVALID_JSON",raw.length);
  }
});


test("MIG-0627: duplicate JSON members cannot disguise snapshot visibility or payload", async () => {
  const canonical = pack().toString("utf8");
  const cases = [
    canonical.replace('"visibility":"public"', '"visibility":"private","visibility":"public"'),
    canonical.replace('"visibility":"public"', '"visibility":"private","visib\\u0069lity":"public"'),
    canonical.replace('"generation":', '"generation":"stale","generation":'),
    canonical.replace('"key":', '"key":"snapshot/video/other.json","key":'),
    canonical.replace('"schemaVersion":1', '"schemaVersion":2,"schemaVersion":1'),
    canonical.replace('"sha256":', '"sha256":"invalid","sha256":'),
    canonical.replace('"payload":', '"payload":null,"payload":'),
    canonical.replace('"title":', '"title":"DO-NOT-LOG","title":'),
    canonical.replace('"title":', '"t\\u0069tle":"old","title":'),
    canonical.replace('"title":', '"title":"Synthetic public video","title":'),
  ];
  for (const raw of cases) {
    assert.notEqual(raw, canonical);
    assert.deepEqual(JSON.parse(raw), JSON.parse(canonical));
    const metrics = newSnapshotBuildMetrics();
    let reads = 0;
    await assert.rejects(() => loadPublicBuildSnapshot({
      read: async () => { reads++; return Buffer.from(raw); },
    }, key, options(manifest(), metrics)), error =>
      error instanceof SnapshotBuildError && error.code === "INVALID_JSON" &&
      !error.message.includes("DO-NOT-LOG"));
    assert.deepEqual([reads, metrics.reads, metrics.bytes, metrics.accepted, metrics.rejected],
      [1, 1, Buffer.byteLength(raw), 0, 1]);
  }
  const k = LIST_FIRST_PAGE_KEY;
  const wrap = raw => Buffer.from(JSON.stringify({
    schemaVersion: 1, generation, key: k, visibility: "public", sha256: sha256(JSON.parse(raw)),
  }).slice(0, -1) + ',"payload":' + raw + '}');
  for (const raw of [
    '{"items":[{"id":"old","id":"new"}]}',
    '{"nested":{"\\u0061":1,"a":2}}',
    '{"nested":{"\\uD83D\\uDE00":1,"😀":2}}',
    '{"nested":{"__proto__":1,"__proto__":2}}',
    '{"nested":{"a\\"b":1,"a\\u0022b":2}}',
    '{"nested":{"":1,"":2}}',
    '['.repeat(20000) + '{"x":1,"x":2}' + ']'.repeat(20000),
  ]) {
    // The deeply nested case cannot be reserialized by the native engine.
    // Use an arbitrary well-formed hash: duplicate rejection precedes hashing.
    const bytes = raw.startsWith("[[[")
      ? Buffer.from(JSON.stringify({ schemaVersion: 1, generation, key: k, visibility: "public", sha256: "a".repeat(64) }).slice(0, -1) + ',"payload":' + raw + '}')
      : wrap(raw);
    const metrics = newSnapshotBuildMetrics();
    await assert.rejects(() => loadListingPayload(source(bytes), k, options(manifest({allowedKeys:[k]}), metrics)),
      error => error instanceof SnapshotBuildError && error.code === "INVALID_JSON");
    assert.deepEqual([metrics.reads, metrics.bytes, metrics.accepted, metrics.rejected],
      [1, bytes.byteLength, 0, 1]);
  }
  for (const raw of [
    ' {"items":[{"id":"a"},{"id":"b"}],"label":"{\\"a\\":1,\\"a\\":2}"} ',
    '{"x":1,"nested":{"x":2},"other":[{"x":3},{"x":4}]}',
    '{"\\u0061":1,"b":2,"a\\\\":3,"a\\"":4,"__proto__":5}',
    '{"a":1,"A":2,"é":3,"e\\u0301":4,"😀":5}',
    '["{","}",":","\\\\","\\u0022",null,1]',
  ]) {
    const bytes = wrap(raw);
    const metrics = newSnapshotBuildMetrics();
    assert.deepEqual(await loadListingPayload(source(bytes), k, options(manifest({allowedKeys:[k]}), metrics)), JSON.parse(raw));
    assert.deepEqual([metrics.reads, metrics.bytes, metrics.accepted, metrics.rejected],
      [1, bytes.byteLength, 1, 0]);
  }
});
