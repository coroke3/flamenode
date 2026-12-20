import { slotBatchOperation } from "@flamenode/contracts";
import { canonicalSlotAuditSnapshotJson } from "./helpers/slotAuditSnapshot.mjs";
// MIG-0656 U03p: SA-058 one-chunk Hono + SQLite D1 parity, TEST-ONLY mounted.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@flamenode/db/schema";
import { slotGeneratedChunkRoutes } from "../src/routes/manage/slotGeneratedChunk.ts";
import { createAdminD1, seedBase, seedEvent } from "./helpers/sqliteD1.mjs";

const ORIGIN="https://app.flamenode.example";
const ADMIN={id:"admin-1",role:"admin",is_banned:0};
const VIEWER={id:"viewer",role:"user",is_banned:0};
const SESSION_TOKEN="aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const keys=["id","event_id","reserved_by_user_id","x_user_id","reserved_x_id_snapshot",
  "display_name","slot_label","start_time","sort_order","reservation_group_id","video_id",
  "status","updated_at","version"];
const countInput=(count=3,start=1)=>({mode:"count",count,start_index:start});
function setup({actor=ADMIN,staff=false,mode="normal",onFirst,
  parentSessionState,cookieToken=SESSION_TOKEN}={}){
  const {db,sqlite,stats}=createAdminD1({onFirst});
  seedBase(sqlite,{settings:mode});
  seedEvent(sqlite);
  sqlite.exec(readFileSync(new URL("../../../migrations/0067_slot_chunk_receipts.sql", import.meta.url), "utf8"));
  sqlite.exec([
    "CREATE TABLE event_staff(event_id TEXT,x_user_id TEXT,permission_preset TEXT,custom_permission_keys_json TEXT);",
    'CREATE TABLE "session" ("sessionToken" TEXT PRIMARY KEY,"userId" TEXT,"expires" INTEGER);',
    "CREATE TABLE slots("+keys.map(k=>k==="id"?"id TEXT PRIMARY KEY":
      ["start_time","sort_order","updated_at","version"].includes(k)?
      k+" INTEGER":k+" TEXT").join(",")+");",
  ].join(" "));
  if(actor&&actor.id!==ADMIN.id){
    sqlite.prepare('INSERT INTO "user"(id,name,role,is_banned,is_tos_accepted) VALUES (?,?,?,0,1)')
      .run(actor.id,"Viewer",actor.role);
  }
  if(actor) sqlite.prepare('INSERT INTO "session" ("sessionToken","userId","expires") VALUES (?,?,?)')
    .run(SESSION_TOKEN,actor.id,Date.now()+600_000);
  if(staff&&actor){
    sqlite.prepare("INSERT INTO x_users(id,approval_status) VALUES (?,?)").run("x1","approved");
    sqlite.prepare("INSERT INTO x_user_account_links VALUES (?,?)").run(actor.id,"x1");
    sqlite.prepare("INSERT INTO event_staff VALUES (?,?,?,?)")
      .run("ev-1","x1","slot_manager",null);
  }
  const app=new Hono();
  app.use("*",async(c,next)=>{
    c.set("user",actor);
    c.set("sessionState",parentSessionState ?? (actor?"user":"none"));
    c.set("db",drizzle(c.env.DB,{schema}));
    if(actor)c.set("actorSnapshotJsonById",{
      [actor.id]:canonicalSlotAuditSnapshotJson(sqlite, actor.id),
    });
    await next();
  });
  app.route("/api/manage/events/:id/slots",slotGeneratedChunkRoutes);
  const post=(body=countInput(),event="ev-1",query="?operationId=gen")=>app.request(
    ORIGIN+"/api/manage/events/"+event+"/slots/generate-chunk"+query,
    {method:"POST",headers:{Origin:ORIGIN,"Content-Type":"application/json",
      Cookie:cookieToken?"__Secure-authjs.session-token="+cookieToken:""},
      body:JSON.stringify(body)},
    {DB:db,NEXT_PUBLIC_SITE_URL:ORIGIN},
  );
  const slots=()=>sqlite.prepare("SELECT * FROM slots ORDER BY sort_order,id").all();
  const rowById=(id)=>sqlite.prepare("SELECT * FROM slots WHERE id=?").get(id);
  const n=(table)=>sqlite.prepare("SELECT COUNT(*) AS n FROM "+table).get().n;
  const add=(slot)=>sqlite.prepare("INSERT INTO slots VALUES ("+keys.map(()=>"?").join(",")+")")
    .run(...keys.map(k=>slot[k]));
  return {sqlite,stats,post,slots,rowById,n,add};
}
test("SA-058 U03p: bounded 3-slot count generation is audited and queued atomically",async()=>{
  const s=setup();
  try{
    const res=await s.post();
    assert.equal(res.status,200,await res.clone().text());
    assert.equal(res.headers.get("Cache-Control"),"private, no-store");
    assert.deepEqual(await res.json(),{
      ok:true,operationId:"gen",offset:0,total:3,createdThisChunk:3,completionVerified:true,pendingPublicReflection:true,
    });
    assert.equal(s.stats.batches,1);
    assert.ok(s.stats.reads<=2);
    assert.equal(s.n("slots"),3);
    assert.equal(s.n("audit_logs"),3);
    assert.equal(s.n("static_rebuild_queue"),3);
    assert.deepEqual(s.slots().map(r=>r.sort_order),[1,2,3]);
    assert.deepEqual(s.slots().map(r=>r.slot_label),["No.1","No.2","No.3"]);
    for(const slot of s.slots()){
      assert.equal(slot.status,"available");
      assert.equal(slot.version,1);
      assert.equal(slot.reserved_by_user_id,null);
      assert.equal(slot.reserved_x_id_snapshot,null);
      assert.ok(/^slot_/.test(slot.id));
    }
    for(const audit of s.sqlite.prepare("SELECT * FROM audit_logs").all()){
      assert.equal(audit.operation,"CREATE");
      assert.equal(audit.retention_class,"normal");
      assert.equal(JSON.parse(audit.after_json).id,audit.target_id);
    }
    assert.ok(s.sqlite.prepare("SELECT reason FROM static_rebuild_queue").all()
      .every(row=>row.reason==="slot_admin_generate"));
  }finally{s.sqlite.close();}
});
test("SA-058 U03u: CostGuard changes between chunks block the next generated write",async()=>{
  for(const block of [
    {column:"operation_mode",value:"read_only",reason:"maintenance_mode"},
    {column:"disabled_features_json",value:'["manage_slot_create"]',reason:"cost_guard_blocked"},
  ]){
    const s=setup();
    try{
      const first=await s.post(countInput(3,1));
      assert.equal(first.status,200,await first.clone().text());
      assert.equal(s.stats.batches,1);
      s.sqlite.prepare("UPDATE system_settings SET "+block.column+"=? WHERE id='default'").run(block.value);
      const denied=await s.post(countInput(3,4));
      assert.equal(denied.status,503,await denied.clone().text());
      assert.equal(denied.headers.get("Cache-Control"),"private, no-store");
      assert.equal((await denied.json()).reason,block.reason);
      assert.deepEqual(s.slots().map(r=>r.sort_order),[1,2,3]);
      assert.equal(s.n("audit_logs"),3);
      assert.equal(s.n("static_rebuild_queue"),3);
      assert.equal(s.stats.batches,1,"second request must not attempt D1 mutation");
    }finally{s.sqlite.close();}
  }
});

test("SA-058 U03v: CostGuard exception expiry and malformed configuration block follow-up generated slot",async()=>{
  const scenarios=[{"initial":"read_only","column":"cost_guard_exception_until","reason":"maintenance_mode"},{"initial":"normal","column":"disabled_features_json","reason":"cost_guard_blocked"},{"initial":"normal","column":"cost_guard_exception_features_json","reason":"cost_guard_blocked"}];
  for(const scenario of scenarios){
    const s=setup({mode:scenario.initial});
    try{
      const now=Math.floor(Date.now()/1000);
      if(scenario.initial==="read_only"){
        s.sqlite.prepare("UPDATE system_settings SET cost_guard_exception_until=?, cost_guard_exception_features_json=? WHERE id='default'")
          .run(now+600,JSON.stringify(["manage_slot_create"]));
      }
      const first=await s.post(countInput(3,1));
      assert.equal(first.status,200,scenario.column+" first "+await first.clone().text());
      assert.deepEqual(s.slots().map(x=>x.sort_order),[1,2,3]);
      assert.equal(s.stats.batches,1);
      const invalidValue=scenario.column==="cost_guard_exception_until"?now-1:"{invalid-json";
      s.sqlite.prepare("UPDATE system_settings SET "+scenario.column+"=? WHERE id='default'").run(invalidValue);
      const denied=await s.post(countInput(3,4));
      assert.equal(denied.status,503,scenario.column+" "+await denied.clone().text());
      assert.equal(denied.headers.get("Cache-Control"),"private, no-store");
      assert.equal((await denied.json()).reason,scenario.reason);
      assert.deepEqual(s.slots().map(x=>x.sort_order),[1,2,3]);
      assert.equal(s.n("audit_logs"),3);
      assert.equal(s.n("static_rebuild_queue"),3);
      assert.equal(s.stats.batches,1,"denied next request must never mutate");
    }finally{s.sqlite.close();}
  }
});

test("SA-058 U03p: time mode 2-slot insert and repeated count chunk fail closed",async()=>{
  const s=setup();
  try{
    const time={mode:"time",start_at:"2026-11-08T09:00",end_at:"2026-11-08T09:10",interval_minutes:5};
    const done=await s.post(time);
    assert.equal(done.status,200,await done.clone().text());
    assert.deepEqual(await done.json(),{
      ok:true,operationId:"gen",offset:0,total:2,createdThisChunk:2,completionVerified:true,pendingPublicReflection:true,
    });
    assert.equal(s.n("slots"),2);
    assert.equal(s.slots()[1].start_time-s.slots()[0].start_time,300);
    assert.equal(s.slots()[0].slot_label,null);
    const again=await s.post(time,"ev-1","?operationId=new-time");
    assert.equal(again.status,409,await again.clone().text());
    assert.equal(s.n("slots"),2);
    assert.equal(s.n("audit_logs"),2);
    assert.equal(s.stats.batches,2,"retry can attempt a batch but cannot commit");
    // A separate non-overlapping chunk is allowed, not a resume-token claim.
    const count=await s.post(countInput(2,10),"ev-1","?operationId=new-count");
    assert.equal(count.status,200,await count.clone().text());
    assert.equal(s.n("slots"),4);
    assert.equal(s.n("audit_logs"),4);
  }finally{s.sqlite.close();}
});
test("SA-058 U03p: count replay with fresh IDs and pre-read concurrent collision",async()=>{
  let injected=false;
  const s=setup({onFirst:(sql,sqlite)=>{
    if(!injected && sql.includes("AS staff_json")){
      injected=true;
      sqlite.prepare("INSERT INTO slots VALUES ("+keys.map(()=>"?").join(",")+")")
        .run("external","ev-1",null,null,null,null,"other",null,1,null,null,"reserved",10,1);
    }
  }});
  try{
    const res=await s.post(countInput(3,1));
    assert.equal(injected,true);
    assert.equal(res.status,409,await res.clone().text());
    assert.equal(s.n("slots"),1);
    assert.equal(s.slots()[0].status,"reserved");
    assert.equal(s.n("audit_logs"),0);
    assert.equal(s.n("static_rebuild_queue"),0);
    assert.equal(s.stats.batches,1);
  }finally{s.sqlite.close();}
});
test("SA-058: invalid input, legacy calls without multi-chunk opt-in and missing events have no effects",async()=>{
  const s=setup();
  try{
    for(const [body,event,status] of [
      [{mode:"count",count:4},"ev-1",409],
      [{mode:"count",count:0},"ev-1",400],
      [{mode:"count",count:"3"},"ev-1",400],
      [countInput(3),"bad id",400],
      [countInput(3),"other",404],
    ]){
      const r=await s.post(body,event);
      assert.equal(r.status,status,await r.clone().text());
    }
    assert.equal(s.n("slots"),0);
    assert.equal(s.n("audit_logs"),0);
    assert.equal(s.n("static_rebuild_queue"),0);
    assert.equal(s.stats.batches,0);
  }finally{s.sqlite.close();}
});
test("SA-058 U03p: anonymous/unauthorized/maintenance actors cannot generate",async()=>{
  for(const opts of [
    {actor:null,want:401},{actor:VIEWER,want:404},
    {actor:ADMIN,mode:"maintenance",want:503},
  ]){
    const s=setup(opts);
    try{
      const r=await s.post();
      assert.equal(r.status,opts.want,await r.clone().text());
      assert.equal(s.n("slots"),0);
      assert.equal(s.n("audit_logs"),0);
      assert.equal(s.stats.batches,0);
    }finally{s.sqlite.close();}
  }
  const s=setup({actor:VIEWER,staff:true});
  try{
    assert.equal((await s.post()).status,200);
    assert.equal(s.n("slots"),3);
  }finally{s.sqlite.close();}
});
test("SA-058 U03q: staff privilege and approved-X revocation between chunks fails closed",async()=>{
  const s=setup({actor:VIEWER,staff:true});
  try{
    const first=await s.post(countInput(2,1));
    assert.equal(first.status,200,await first.clone().text());
    assert.equal(s.n("slots"),2);
    assert.equal(s.n("audit_logs"),2);
    assert.equal(s.stats.batches,1);
    // Staff preset can change independently of the active auth session.
    s.sqlite.prepare("UPDATE event_staff SET permission_preset='reviewer' WHERE event_id='ev-1'").run();
    const denied=await s.post(countInput(2,3),"ev-1","?operationId=next");
    assert.equal(denied.status,404,await denied.clone().text());
    assert.equal(denied.headers.get("Cache-Control"),"private, no-store");
    assert.equal(s.stats.batches,1);
    assert.equal(s.n("slots"),2);
    assert.equal(s.n("audit_logs"),2);
    // Reinstating the preset must not bypass approved X account linkage.
    s.sqlite.prepare("UPDATE event_staff SET permission_preset='slot_manager' WHERE event_id='ev-1'").run();
    s.sqlite.prepare("UPDATE x_users SET approval_status='pending' WHERE id='x1'").run();
    const unapproved=await s.post(countInput(2,3),"ev-1","?operationId=next");
    assert.equal(unapproved.status,404,await unapproved.clone().text());
    assert.equal(s.stats.batches,1);
    assert.equal(s.n("slots"),2);
    assert.equal(s.n("audit_logs"),2);
    // This is a fresh authorized request, NOT idempotent resume of the first.
    s.sqlite.prepare("UPDATE x_users SET approval_status='approved' WHERE id='x1'").run();
    const next=await s.post(countInput(2,3),"ev-1","?operationId=next");
    assert.equal(next.status,200,await next.clone().text());
    assert.equal(s.n("slots"),4);
    assert.equal(s.n("audit_logs"),4);
    assert.equal(s.stats.batches,2);
  }finally{s.sqlite.close();}
});

test("SA-058 U03t: new published major terms or revoked acceptance after pre-read blocks INSERT",async()=>{
  for(const mode of ["new-major","consent-revoked","accepted-mirror-cleared","new-major-supersedes"]){
    let changed=false;
    const s=setup({onFirst:(sql,sqlite)=>{
      if(changed||!sql.includes("AS staff_json"))return;
      changed=true;
      if(mode==="consent-revoked"){
        sqlite.prepare("DELETE FROM user_tos_consents WHERE user_id=?").run(ADMIN.id);
      }else if(mode==="accepted-mirror-cleared"){
        sqlite.prepare('UPDATE "user" SET accepted_terms_version_id=NULL WHERE id=?').run(ADMIN.id);
      }else if(mode==="new-major-supersedes"){
        sqlite.prepare("INSERT INTO terms_versions VALUES (?,?,?,?)").run("terms-v2","major",200,200);
      }else{
        sqlite.prepare("INSERT INTO terms_versions VALUES (?,?,?,?)").run("terms-v1","major",100,100);
      }
    }});
    try{
      if(mode!=="new-major"){
        s.sqlite.prepare("INSERT INTO terms_versions VALUES (?,?,?,?)").run("terms-v1","major",100,100);
      }
      if(mode==="consent-revoked"){
        s.sqlite.prepare("INSERT INTO user_tos_consents VALUES (?,?,?)")
          .run("consent-v1",ADMIN.id,"terms-v1");
      }else if(mode!=="new-major"){
        s.sqlite.prepare('UPDATE "user" SET accepted_terms_version_id=? WHERE id=?')
          .run("terms-v1",ADMIN.id);
      }
      const res=await s.post(countInput(3,1));
      assert.equal(changed,true,mode+" injection reached");
      assert.equal(res.status,409,mode+" "+await res.clone().text());
      assert.equal(res.headers.get("Cache-Control"),"private, no-store");
      assert.equal(s.n("slots"),0);
      assert.equal(s.n("audit_logs"),0);
      assert.equal(s.n("static_rebuild_queue"),0);
      assert.equal(s.stats.batches,1);
    }finally{s.sqlite.close();}
  }
  const valid=setup();
  try{
    valid.sqlite.prepare("INSERT INTO terms_versions VALUES (?,?,?,?)")
      .run("terms-v1","major",100,100);
    valid.sqlite.prepare("INSERT INTO user_tos_consents VALUES (?,?,?)")
      .run("consent-v1",ADMIN.id,"terms-v1");
    const ok=await valid.post(countInput(1,1));
    assert.equal(ok.status,200,await ok.clone().text());
    assert.equal(valid.n("slots"),1);
    assert.equal(valid.n("audit_logs"),1);
  }finally{valid.sqlite.close();}
});

test("SA-058 U03s: admin role downgrade, account ban or TOS reversal after scope read rejects INSERT",async()=>{
  for(const mode of ["admin-demoted","admin-banned","admin-tos-revoked","staff-banned"]){
    let changed=false;
    const isStaff=mode==="staff-banned";
    const actor=isStaff?VIEWER:ADMIN;
    const s=setup({actor,staff:isStaff,onFirst:(sql,sqlite)=>{
      if(changed||!sql.includes("AS staff_json"))return;
      changed=true;
      const id=actor.id;
      if(mode==="admin-demoted"){
        sqlite.prepare('UPDATE "user" SET role=? WHERE id=?').run("user",id);
      }else if(mode==="admin-tos-revoked"){
        sqlite.prepare('UPDATE "user" SET is_tos_accepted=0 WHERE id=?').run(id);
      }else{
        sqlite.prepare('UPDATE "user" SET is_banned=1 WHERE id=?').run(id);
      }
    }});
    try{
      const res=await s.post(countInput(3,1));
      assert.equal(changed,true,mode+" race not injected");
      assert.equal(res.status,409,mode+" "+await res.clone().text());
      assert.equal(res.headers.get("Cache-Control"),"private, no-store");
      assert.equal(s.n("slots"),0);
      assert.equal(s.n("audit_logs"),0);
      assert.equal(s.n("static_rebuild_queue"),0);
      assert.equal(s.stats.batches,1,"recheck fails inside same D1 batch");
    }finally{s.sqlite.close();}
  }
});

test("SA-058 U03z: expiring exception after middleware read denies before scoped write",async()=>{
  for(const mode of ["read_only","disabled_feature"]){
    let expired=false;
    const feature="manage_slot_create";
    const s=setup({mode:mode==="read_only"?"read_only":"normal",onFirst:(sql,sqlite)=>{
      // The initial middleware CostGuard already received its ALLOW row.
      // Expire the same exception BEFORE the event/staff/slots scope read.
      if(expired || !sql.includes('FROM system_settings s WHERE s."id" = ?'))return;
      expired=true;
      sqlite.prepare("UPDATE system_settings SET cost_guard_exception_until=? WHERE id='default'")
        .run(Math.floor(Date.now()/1000)-1);
    }});
    try{
      const now=Math.floor(Date.now()/1000);
      s.sqlite.prepare(
        "UPDATE system_settings SET cost_guard_exception_until=?,"+
        "cost_guard_exception_features_json=?,disabled_features_json=? WHERE id='default'"
      ).run(now+600,JSON.stringify([feature]),
        mode==="disabled_feature"?JSON.stringify([feature]):null);
      const denied=await s.post(countInput(3,1));
      assert.equal(expired,true,"the middleware->scope expiry hook must execute");
      assert.equal(denied.status,503,mode+" "+await denied.clone().text());
      assert.equal(denied.headers.get("Cache-Control"),"private, no-store");
      assert.equal((await denied.json()).reason,
        mode==="read_only"?"maintenance_mode":"cost_guard_blocked");
      assert.equal(s.n("slots"),0);
      assert.equal(s.n("audit_logs"),0);
      assert.equal(s.n("static_rebuild_queue"),0);
      assert.equal(s.stats.batches,0,"deny before any D1 mutation batch");
      assert.equal(s.stats.reads,2,"middleware CostGuard and scope SELECT only");
    }finally{s.sqlite.close();}
  }
});

test("SA-058 U03x: CostGuard revocation after middleware SELECT but before scoped SELECT denies without a D1 batch",async()=>{
  const scenarios=[
    {kind:"read-only",reason:"maintenance_mode"},
    {kind:"disabled",reason:"cost_guard_blocked"},
    {kind:"missing-settings",reason:"cost_guard_blocked"},
  ];
  for(const scenario of scenarios){
    let flipped=false;
    const s=setup({onFirst:(query,sqlite)=>{
      // The FIRST CostGuard SELECT returns the previously approved policy;
      // mutate immediately after that result, before the event/slot scope read.
      if(flipped || !query.includes('FROM system_settings s WHERE s."id" = ?')) return;
      flipped=true;
      if(scenario.kind==="read-only"){
        sqlite.prepare("UPDATE system_settings SET operation_mode='read_only' WHERE id='default'").run();
      }else if(scenario.kind==="disabled"){
        sqlite.prepare("UPDATE system_settings SET disabled_features_json=? WHERE id='default'")
          .run(JSON.stringify(["manage_slot_create"]));
      }else{
        sqlite.prepare("DELETE FROM system_settings WHERE id='default'").run();
      }
    }});
    try{
      const denied=await s.post(countInput(3,1));
      assert.equal(flipped,true,scenario.kind+" transition was injected");
      assert.equal(denied.status,503,scenario.kind+" "+await denied.clone().text());
      assert.equal(denied.headers.get("Cache-Control"),"private, no-store");
      assert.equal((await denied.json()).reason,scenario.reason);
      assert.equal(s.n("slots"),0);
      assert.equal(s.n("audit_logs"),0);
      assert.equal(s.n("static_rebuild_queue"),0);
      assert.equal(s.stats.batches,0,"scope gate must deny before constructing atomic D1 batch");
      assert.equal(s.stats.reads,2,"existing parent CostGuard + scoped read only");
    }finally{s.sqlite.close();}
  }
});

test("SA-058 U03w: CostGuard change after scope SELECT rolls back INSERT, audits and queue",async()=>{
  for(const kind of ["read-only","disabled-feature","deleted-settings","expired-exception"]){
    let changed=false;
    const s=setup({mode:kind==="expired-exception"?"read_only":"normal",onFirst:(query,sqlite)=>{
      if(changed||!query.includes("AS staff_json"))return;
      changed=true;
      if(kind==="read-only") sqlite.prepare("UPDATE system_settings SET operation_mode='read_only' WHERE id='default'").run();
      if(kind==="disabled-feature") sqlite.prepare("UPDATE system_settings SET disabled_features_json=? WHERE id='default'").run(JSON.stringify(["manage_slot_create"]));
      if(kind==="deleted-settings") sqlite.prepare("DELETE FROM system_settings WHERE id='default'").run();
      if(kind==="expired-exception") sqlite.prepare("UPDATE system_settings SET cost_guard_exception_until=? WHERE id='default'").run(Math.floor(Date.now()/1000)-1);
    }});
    try{
      if(kind==="expired-exception") s.sqlite.prepare("UPDATE system_settings SET cost_guard_exception_until=?,cost_guard_exception_features_json=? WHERE id='default'").run(Math.floor(Date.now()/1000)+600,JSON.stringify(["manage_slot_create"]));
      const res=await s.post(countInput(3,1));
      assert.equal(changed,true,kind);
      assert.equal(res.status,409,kind+" "+await res.clone().text());
      assert.equal(res.headers.get("Cache-Control"),"private, no-store");
      assert.equal(s.n("slots"),0);
      assert.equal(s.n("audit_logs"),0);
      assert.equal(s.n("static_rebuild_queue"),0);
      assert.equal(s.stats.batches,1);
      assert.ok(s.stats.reads<=2,"no additional preread");
    }finally{s.sqlite.close();}
  }
});

test("SA-058 U03r: staff approval or permission revoked AFTER pre-read aborts atomic INSERT",async()=>{
  for(const revoked of ["permission","x-approval","event-deleted"]){
    let injected=false;
    const s=setup({actor:VIEWER,staff:true,onFirst:(query,sqlite)=>{
      if(injected||!query.includes("AS staff_json"))return;
      injected=true;
      if(revoked==="permission"){
        sqlite.prepare("UPDATE event_staff SET permission_preset='reviewer' WHERE event_id='ev-1'").run();
      }else if(revoked==="x-approval"){
        sqlite.prepare("UPDATE x_users SET approval_status='pending' WHERE id='x1'").run();
      }else{
        sqlite.prepare("DELETE FROM events WHERE id='ev-1'").run();
      }
    }});
    try{
      const res=await s.post(countInput(3,1));
      assert.equal(injected,true,revoked+" read-time race injected");
      assert.equal(res.status,409,revoked+" "+await res.clone().text());
      assert.equal(res.headers.get("Cache-Control"),"private, no-store");
      assert.equal(s.n("slots"),0);
      assert.equal(s.n("audit_logs"),0);
      assert.equal(s.n("static_rebuild_queue"),0);
      assert.equal(s.stats.batches,1,"scope rejection occurs inside D1 batch");
    }finally{s.sqlite.close();}
  }
});

test("SA-058 U03p: strict audit and Queue failures each roll back all new rows",async()=>{
  for(const table of ["audit_logs","static_rebuild_queue"]){
    const s=setup();
    try{
      s.sqlite.exec("DROP TABLE "+table);
      const r=await s.post();
      assert.equal(r.status,503,await r.clone().text());
      assert.equal(s.n("slots"),0,table);
      assert.equal(s.n(table==="audit_logs"?"static_rebuild_queue":"audit_logs"),0);
      assert.equal(s.stats.batches,1);
    }finally{s.sqlite.close();}
  }
});
test("SA-058 U04c: session invalidation after scoped read rolls back one atomic chunk",async()=>{
  for(const invalidation of ["deleted","expired","reassigned"]){
    let injected=false;
    const s=setup({onFirst:(query,sqlite)=>{
      if(injected||!query.includes("AS staff_json"))return;
      injected=true;
      if(invalidation==="deleted") sqlite.prepare('DELETE FROM "session" WHERE "sessionToken"=?').run(SESSION_TOKEN);
      if(invalidation==="expired") sqlite.prepare('UPDATE "session" SET "expires"=? WHERE "sessionToken"=?')
        .run(Date.now()-60_000,SESSION_TOKEN);
      if(invalidation==="reassigned") sqlite.prepare('UPDATE "session" SET "userId"=? WHERE "sessionToken"=?')
        .run("other-user",SESSION_TOKEN);
    }});
    try{
      const response=await s.post(countInput(3,1));
      assert.equal(injected,true,invalidation+" post-scope read invalidation injected");
      assert.equal(response.status,409,invalidation+" "+await response.clone().text());
      assert.equal(response.headers.get("Cache-Control"),"private, no-store");
      assert.equal(s.n("slots"),0);
      assert.equal(s.n("audit_logs"),0);
      assert.equal(s.n("static_rebuild_queue"),0);
      assert.equal(s.stats.batches,1,"session assertion fails within existing single D1 batch");
      assert.ok(s.stats.reads<=2,"no extra D1 pre-read");
    }finally{s.sqlite.close();}
  }
});

test("SA-058 U03p: generated chunk route is mounted on the manage parent",()=>{
  const index=readFileSync(new URL("../src/routes/manage/index.ts",import.meta.url),"utf8");
  assert.match(index,/manageRoutes\.route\("\/events\/:id\/slots",\s*slotGeneratedChunkRoutes\)/);
});

test("MIG-0656 U04s: SA-058 refuses absent parent Auth.js, missing cookie and forged token",async()=>{
  for(const mode of ["parent-absent","cookie-absent","cookie-forged"]){
    const s=setup({
      parentSessionState:mode==="parent-absent"?"none":"user",
      cookieToken:mode==="cookie-absent"?null:
        mode==="cookie-forged"?"ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee":SESSION_TOKEN,
    });
    try{
      const res=await s.post(countInput(3,1));
      assert.equal(res.status,mode==="cookie-forged"?409:503,
        mode+" "+await res.clone().text());
      assert.equal(res.headers.get("Cache-Control"),"private, no-store");
      assert.equal(s.n("slots"),0,"no generated rows");
      assert.equal(s.n("audit_logs"),0,"strict audit remains absent");
      assert.equal(s.n("static_rebuild_queue"),0,"no projection intents");
      assert.equal(s.stats.batches,mode==="cookie-forged"?1:0,
        "forged token must be rejected inside one D1 batch");
      assert.ok(s.stats.reads<=2,"no extra D1 preread");
    }finally{s.sqlite.close();}
  }
});

test("SA-058: escaped JSON surrogate labels preserve CURRENT bytes and strict audit", async () => {
  for (const prefix of ["\uD800", "\uDC00", "日本語😀", "a\u0000b", " \uD800\uD800\uDC00 "]) {
    const s=setup();
    try {
      const form=new FormData();
      form.set("label_prefix",prefix);
      const expected=form.get("label_prefix").trim()+"1";
      const result=await s.post({...countInput(1,1),label_prefix:prefix});
      assert.equal(result.status,200,await result.clone().text());
      const row=s.sqlite.prepare("SELECT id,hex(CAST(slot_label AS BLOB)) AS label_hex FROM slots").get();
      assert.equal(row.label_hex,Buffer.from(expected,"utf8").toString("hex").toUpperCase());
      const audit=s.sqlite.prepare("SELECT after_json FROM audit_logs WHERE target_id=?").get(row.id);
      assert.equal(JSON.parse(audit.after_json).slot_label,expected);
      assert.equal(s.stats.batches,1);
      assert.ok(s.stats.reads<=2);
      assert.equal(s.n("slots"),1);
      assert.equal(s.n("audit_logs"),1);
      assert.equal(s.n("static_rebuild_queue"),3);
    } finally {s.sqlite.close();}
  }
});

async function generate(s, body, afterCommit) {
  const operation = slotBatchOperation({ operationId: "gen", action: "generateSlotsBatch", eventId: "ev-1", body });
  let step = operation.next();
  while (!step.done) {
    const { path, body: request } = step.value;
    assert.match(path, /^\/api\/manage\/events\/ev-1\/slots\/generate-chunk\?operationId=gen&offset=\d+$/);
    const response = await s.post(request, "ev-1", new URL(path, ORIGIN).search);
    const receipt = await response.json();
    if (response.ok) afterCommit?.(receipt);
    step = operation.next(response.ok ? receipt : null);
  }
  return step.value;
}

test("SA-058: one count plan through 100 and time across chunks preserve order and confirmed totals", async () => {
  const time = {mode:"time",start_at:"1970-01-01T09:00",end_at:"1970-01-01T09:22",interval_minutes:5};
  for (const [body, total] of [[countInput(4),4],[{...countInput(100,9999),label_prefix:"枠"},100],[time,4]]) {
    const s = setup();
    try {
      const result = await generate(s, body);
      assert.deepEqual(result, {ok:true,created:total,completionVerified:true,pendingPublicReflection:true});
      assert.equal(s.stats.batches, Math.ceil(total/3));
      assert.equal(s.n("audit_logs"), total);
      assert.equal(s.n("static_rebuild_queue"), 3);
      assert.equal(s.n("slots"), total);
      for (const [index, slot] of s.slots().entries()) {
        const order = body.mode === "time" ? index : body.start_index + index;
        assert.equal(slot.sort_order, order);
        assert.equal(slot.start_time, body.mode === "time" ? index*300 : null);
        assert.equal(slot.slot_label, body.mode === "time" ? null : (body.label_prefix ?? "No.")+order);
      }
    } finally { s.sqlite.close(); }
  }
});

test("SA-058: a conflict in the last chunk prevents even the first audit, slot and queue commit", async () => {
  for (const body of [countInput(4),{mode:"time",start_at:"1970-01-01T09:00",end_at:"1970-01-01T09:20"}]) {
    const s = setup();
    try {
      s.sqlite.exec("INSERT INTO slots(id,event_id,sort_order,start_time,status) VALUES ('old','ev-1',4,900,'reserved')");
      const result = await generate(s, body);
      assert.equal(result.ok, false);
      assert.equal(result.confirmed, 0);
      assert.equal(s.n("slots"), 1);
      assert.equal(s.n("audit_logs"), 0);
      assert.equal(s.n("static_rebuild_queue"), 0);
    } finally { s.sqlite.close(); }
  }
});

test("SA-058: later audit failure stops at confirmed progress without replaying any chunk", async () => {
  const s = setup();
  try {
    const result = await generate(s, countInput(8), () => {
      s.sqlite.exec("CREATE TRIGGER fail BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
    });
    assert.deepEqual(result, {ok:false,confirmed:3,completionVerified:false,pendingPublicReflection:true});
    assert.equal(s.stats.batches, 2);
    assert.equal(s.n("slots"), 3);
    assert.equal(s.n("audit_logs"), 3);
  } finally { s.sqlite.close(); }
});

test("SA-058: invalid offsets and unconfirmed prefixes cannot skip to a later chunk", async () => {
  const s = setup();
  try {
    for (const offset of ["", "-1", "1", "3.0", "6", "0&offset=3"]) {
      assert.equal((await s.post(countInput(4),"ev-1","?operationId=gen&offset="+offset)).status, 400);
    }
    assert.equal((await s.post(countInput(4),"ev-1","?operationId=gen&offset=3")).status, 409);
    assert.equal(s.n("slots"), 0);
    assert.equal(s.n("audit_logs"), 0);
    assert.equal(s.n("static_rebuild_queue"), 0);
  } finally { s.sqlite.close(); }
});

test("SA-058: a lost receipt stops the operation without retry or inferred success", async () => {
  const s = setup();
  try {
    const operation = slotBatchOperation({operationId:"gen",action:"generateSlotsBatch",eventId:"ev-1",body:countInput(6)});
    const first = operation.next();
    const response = await s.post(first.value.body,"ev-1",new URL(first.value.path,ORIGIN).search);
    const next = operation.next(await response.json());
    const last = await s.post(next.value.body,"ev-1",new URL(next.value.path,ORIGIN).search);
    assert.equal(last.status,200);
    // The second batch committed, but the caller did not receive its body.
    assert.deepEqual(operation.next(null),{done:true,value:{
      ok:false,confirmed:3,completionVerified:false,pendingPublicReflection:true,
    }});
    assert.equal(operation.next(await last.json()).done,true);
    assert.equal(s.stats.batches,2);
    assert.equal(s.n("slots"),6);
    assert.equal(s.n("audit_logs"),6);
  } finally { s.sqlite.close(); }
});

test("SA-058: resume after losing a committed response and replay the completed operation without writes", async () => {
  const s = setup();
  try {
    const body = countInput(7);
    const operation = slotBatchOperation({action:"generateSlotsBatch", eventId:"ev-1", operationId:"gen", body});
    const {path} = operation.next().value;
    const first = await s.post(body, "ev-1", new URL(path, ORIGIN).search);
    assert.equal(first.status, 200);
    assert.equal(operation.next(null).value.confirmed, 0);
    const initial = s.slots();
    assert.equal(initial.length, 3);

    const expected = {ok:true,created:7,completionVerified:true,pendingPublicReflection:true};
    assert.deepEqual(await generate(s, body), expected);
    assert.deepEqual(s.slots().slice(0, 3), initial);
    assert.equal(s.n("slots"), 7);
    assert.equal(s.n("audit_logs"), 7);
    assert.equal(s.n("slot_chunk_receipts"), 3);

    const changes = () => s.sqlite.prepare("SELECT total_changes() AS n").get().n;
    const before = changes();
    assert.deepEqual(await generate(s, body), expected);
    assert.equal(changes(), before, "no slot, receipt, audit or queue writes during replay");
  } finally { s.sqlite.close(); }
});

test("SA-058: matching values from another operation cannot prove a prefix or authorize a changed plan", async () => {
  const s = setup();
  try {
    assert.equal((await s.post(countInput(3))).status, 200);
    for (const query of ["?operationId=other&offset=3", "?operationId=gen&offset=3", "?operationId=gen&offset=0"]) {
      assert.equal((await s.post(countInput(6), "ev-1", query)).status, 409);
    }
    assert.equal(s.n("slots"), 3);
    assert.equal(s.n("audit_logs"), 3);
    assert.equal(s.n("slot_chunk_receipts"), 1);
  } finally { s.sqlite.close(); }
});

test("SA-058: a failed audit rolls back the receipt and the same operation can resume", async () => {
  const s = setup();
  try {
    const body = countInput(5);
    assert.equal((await s.post(body, "ev-1", "?operationId=gen&offset=0")).status, 200);
    s.sqlite.exec("CREATE TRIGGER fail BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
    assert.equal((await generate(s, body)).confirmed, 3);
    assert.equal(s.n("slot_chunk_receipts"), 1);
    s.sqlite.exec("DROP TRIGGER fail");
    assert.equal((await generate(s, body)).created, 5);
    assert.equal(s.n("audit_logs"), 5);
    assert.equal(s.n("slot_chunk_receipts"), 2);
  } finally { s.sqlite.close(); }
});
