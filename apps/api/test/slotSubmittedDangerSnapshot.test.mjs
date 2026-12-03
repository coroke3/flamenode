// MIG-0656 U03b: SA-056/057 bounded D1 reader, post-authorization decoder.
// No Hono route, remote D1, audit or Queue side effects.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import {
  SLOT_SUBMITTED_DANGER_ANCHOR_SQL,
  SLOT_SUBMITTED_DANGER_RAW_GROUP_SQL,
  SLOT_SUBMITTED_DANGER_VIDEO_REFS_SQL,
  selectAuthorizedSubmittedDangerAnchor,
  needsSubmittedDangerGroupRead,
  submittedDangerVideoReadId,
  decodeSubmittedDangerReads,
} from "../src/routes/manage/slotSubmittedDangerSnapshot.ts";
import { SUBMITTED_VIDEO_AUDIT_COLUMNS, parseSubmittedVideoAuditBefore } from "../src/routes/manage/slotSubmittedVideoAudit.ts";
const cols=[
  "id","event_id","reserved_by_user_id","x_user_id",
  "reserved_x_id_snapshot","display_name","slot_label","start_time",
  "sort_order","reservation_group_id","video_id","status","updated_at","version",
];
const slot=(id,patch={})=>({
  id,event_id:"ev",reserved_by_user_id:"owner",x_user_id:"x1",
  reserved_x_id_snapshot:"x1",display_name:"Person",slot_label:"Keep",
  start_time:null,sort_order:0,reservation_group_id:"raw  ",
  video_id:"vid",status:"submitted",updated_at:100,version:3,...patch,
});
function setup(rows=[slot("s0"),slot("s1")], options={}){
  const db=new DatabaseSync(":memory:");
  db.exec([
    "CREATE TABLE events (id TEXT PRIMARY KEY);",
    "INSERT INTO events VALUES('ev');",
    "CREATE TABLE event_staff(event_id TEXT,x_user_id TEXT,permission_preset TEXT,custom_permission_keys_json TEXT);",
    "CREATE TABLE x_user_account_links(auth_user_id TEXT,x_user_id TEXT);",
    "CREATE TABLE x_users(id TEXT PRIMARY KEY,approval_status TEXT);",
    "CREATE TABLE system_settings (id TEXT PRIMARY KEY,operation_mode TEXT,disabled_features_json TEXT,",
    "cost_guard_exception_until INTEGER,cost_guard_exception_features_json TEXT);",
    "INSERT INTO system_settings (id,operation_mode) VALUES (\u0027default\u0027,\u0027normal\u0027);",
    "INSERT INTO x_users VALUES('x1','approved');",
    "INSERT INTO x_user_account_links VALUES('staff','x1');",
    "INSERT INTO event_staff VALUES('ev','x1','slot_manager',NULL);",
    "CREATE TABLE videos(" + SUBMITTED_VIDEO_AUDIT_COLUMNS.map(k =>
      k==="id" ? "id TEXT PRIMARY KEY" :
      ["created_at","updated_at","app_like_count","scheduled_time","score_updated_at"].includes(k)
        ? k+" INTEGER" : k==="score" ? "score REAL" : k+" TEXT"
    ).join(",") + ");",
    "CREATE TABLE slots(" + cols.map(k=>k==="id"?"id TEXT PRIMARY KEY":
      ["start_time","sort_order","updated_at","version"].includes(k)
        ?k+" INTEGER":k+" TEXT").join(",") + ");",
  ].join(" "));
  const video={
    id:"vid",primary_event_id:"ev",creator_x_user_id:"x1",
    submitted_by_user_id:"owner",collaboration_type:"individual",
    part:null,source_type:"manual",creator_display_name:"Creator",
    creator_display_name_yomi:null,creator_icon_url:null,
    creator_youtube_channel_url:null,creator_profile_text:"profile",
    creator_other_social_links:null,title:"Full video before-image",
    music:null,credit:null,music_reference_url:null,closing_comment:null,
    youtube_video_id:null,intro_comment:null,highlights:null,
    production_story:null,visibility_status:"pending",
    scheduling_type:options.schedulingType??"slotted",
    scheduled_time:null,app_like_count:2,score:1.5,
    score_updated_at:null,created_at:200,updated_at:400,
  };
  db.prepare("INSERT INTO videos VALUES (" +
    SUBMITTED_VIDEO_AUDIT_COLUMNS.map(()=>"?").join(",") + ")")
    .run(...SUBMITTED_VIDEO_AUDIT_COLUMNS.map(k=>video[k]));
  const insert=db.prepare("INSERT INTO slots VALUES("+cols.map(()=>"?").join(",")+")");
  for(const row of rows)insert.run(...cols.map(k=>row[k]));
  return db;
}
function read(db,{slotId="s0",eventId="ev",actorId="staff",role="user",kind="keep-reservation"}={}){
  const a=db.prepare(SLOT_SUBMITTED_DANGER_ANCHOR_SQL)
    .get(eventId,eventId,actorId,eventId,slotId);
  const authorized=selectAuthorizedSubmittedDangerAnchor({
    eventId,slotId,actorRole:role,read:a,
  });
  if(!authorized.ok)return {authorized,selection:null,reads:1};
  const anchor=authorized.anchor;
  const groupRead=needsSubmittedDangerGroupRead(anchor)
    ?db.prepare(SLOT_SUBMITTED_DANGER_RAW_GROUP_SQL)
      .get(eventId,anchor.reservation_group_id):null;
  const videoId=submittedDangerVideoReadId(anchor);
  const videoRead=videoId
    ?db.prepare(SLOT_SUBMITTED_DANGER_VIDEO_REFS_SQL).get(videoId,videoId):null;
  const selection=decodeSubmittedDangerReads({
    kind,eventId,slotId,authorized,groupRead,videoRead,
  });
  return {authorized,selection,reads:1+Number(groupRead!==null)+Number(videoRead!==null)};
}

test("MIG-0656 U04n: scoped anchor SELECT includes CostGuard policy without a fourth read",()=>{
  const db=setup();
  try{
    const original=db.prepare(SLOT_SUBMITTED_DANGER_ANCHOR_SQL)
      .get("ev","ev","staff","ev","s0");
    const policy=JSON.parse(original.cost_guard_json);
    assert.deepEqual(policy,{
      operation_mode:"normal",
      disabled_features_json:null,
      cost_guard_exception_until:null,
      cost_guard_exception_features_json:null,
    });
    assert.equal(original.exists_id,"ev");
    assert.equal(typeof original.staff_json,"string");
    assert.equal(typeof original.anchor_json,"string");
    db.prepare("UPDATE system_settings SET disabled_features_json=? WHERE id='default'")
      .run(JSON.stringify(["manage_slot_update"]));
    const disabled=db.prepare(SLOT_SUBMITTED_DANGER_ANCHOR_SQL)
      .get("ev","ev","staff","ev","s0");
    assert.deepEqual(JSON.parse(disabled.cost_guard_json).disabled_features_json,
      JSON.stringify(["manage_slot_update"]));
    db.prepare("DELETE FROM system_settings WHERE id='default'").run();
    const missing=db.prepare(SLOT_SUBMITTED_DANGER_ANCHOR_SQL)
      .get("ev","ev","staff","ev","s0");
    assert.equal(missing.cost_guard_json,null,
      "missing settings must not reuse earlier policy or fabricate allow");
  }finally{db.close();}
});

test("SA-056/057: three bound SELECTs give complete raw 20-member group and video references",()=>{
  const db=setup(Array.from({length:20},(_,i)=>slot("s"+i)));
  try{
    for(const kind of ["force-release","keep-reservation"]){
      const result=read(db,{kind});
      assert.equal(result.authorized.ok,true);
      assert.equal(result.reads,3);
      assert.equal(result.selection.ok,true,JSON.stringify(result.selection));
      assert.equal(result.selection.rows.length,20);
      assert.equal(result.selection.groupId,"raw");
      assert.equal(result.selection.videoId,"vid");
      assert.equal(Object.keys(result.selection.videoAuditBefore).length,30);
      assert.equal(result.selection.videoAuditBefore.title,"Full video before-image");
      assert.equal(result.selection.videoAuditBefore.creator_profile_text,"profile");
      assert.equal(result.selection.videoAuditBefore.score,1.5);
      assert.equal(result.selection.videoAuditBefore.updated_at,400);
      assert.equal(result.selection.shouldDetachVideoSchedulingAtRead,true);
    }
  }finally{db.close();}
});
test("SA-056/057: the 30-column video audit rejects unpaired UTF-16 in every text field",()=>{
  const db=setup();
  try{
    const projection=SUBMITTED_VIDEO_AUDIT_COLUMNS.map(name=>'"'+name+'"').join(",");
    const row=db.prepare("SELECT "+projection+" FROM videos WHERE id = ?").get("vid");
    assert.ok(parseSubmittedVideoAuditBefore(row));
    const numeric=new Set(["scheduled_time","app_like_count","score","score_updated_at","created_at","updated_at"]);
    const textColumns=SUBMITTED_VIDEO_AUDIT_COLUMNS.filter(name=>!numeric.has(name));
    assert.equal(textColumns.length,24);
    for(const name of textColumns){
      assert.equal(parseSubmittedVideoAuditBefore({...row,[name]:"\uD800"}),null,
        name+" must reject an unpaired high surrogate");
      assert.equal(parseSubmittedVideoAuditBefore({...row,[name]:"\uDC00"}),null,
        name+" must reject an unpaired low surrogate");
    }
    for(const valid of [
      {...row,title:"title\u0000with NUL"},
      {...row,music:"valid \uFFFD replacement character"},
      {...row,creator_display_name:"valid \uD83D\uDE00 surrogate pair"},
      {...row,creator_profile_text:null},
    ]) assert.ok(parseSubmittedVideoAuditBefore(valid));
    assert.equal(parseSubmittedVideoAuditBefore({...row,title:null}),null);
  }finally{db.close();}
});

test("SA-056/057: a 21st raw group member prevents partial 20-member release",()=>{
  const db=setup(Array.from({length:21},(_,i)=>slot("s"+i)));
  try{
    assert.equal(read(db).selection.ok,false);
    assert.equal(read(db,{kind:"force-release"}).selection.ok,false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM slots").get().n,21);
  }finally{db.close();}
});
test("SA-056/057: 21st submitted video reference prevents inaccurate detach decision",()=>{
  const db=setup([
    slot("s0"),slot("s1"),
    ...Array.from({length:19},(_,i)=>slot("other-"+i,{
      reservation_group_id:"other",
    })),
  ]);
  try{
    assert.equal(read(db).selection.ok,false);
    assert.equal(read(db,{kind:"force-release"}).selection.ok,false);
  }finally{db.close();}
});
test("SA-056/057: authorize before existence; denied staff cannot inspect missing or existing slot",()=>{
  const db=setup();
  try{
    for(const eventId of ["ev","missing"]){
      const result=read(db,{eventId,actorId:"unlinked",role:"user"});
      assert.deepEqual(result.authorized,{ok:false,message:"Not Found"});
      assert.equal(result.selection,null);
      assert.equal(result.reads,1);
    }
    const allowed=read(db,{role:"admin",actorId:"unlinked"});
    assert.equal(allowed.selection.ok,true);
    const bad=db.prepare(SLOT_SUBMITTED_DANGER_ANCHOR_SQL)
      .get("ev","ev","unlinked","ev","s0");
    assert.deepEqual(selectAuthorizedSubmittedDangerAnchor({
      eventId:"ev",slotId:"s0",actorRole:"user",
      read:{...bad,anchor_json:"{broken JSON"},
    }),{ok:false,message:"Not Found"});
  }finally{db.close();}
});
test("SA-056/057: raw group whitespace and Unicode-JS-blank remain isolated",()=>{
  const db=setup([
    slot("s0",{reservation_group_id:"g  "}),
    slot("s1",{reservation_group_id:"g  "}),
    slot("other",{reservation_group_id:"g"}),
    slot("solo",{reservation_group_id:"\u3000",video_id:null}),
    slot("same-raw-blank",{reservation_group_id:"\u3000",video_id:null}),
  ]);
  try{
    const selected=read(db);
    assert.equal(selected.selection.ok,true,JSON.stringify(selected.selection));
    assert.deepEqual(selected.selection.rows.map(row=>row.id).sort(),["s0","s1"]);
    const solo=read(db,{slotId:"solo",kind:"force-release"});
    assert.equal(solo.selection.ok,true,JSON.stringify(solo.selection));
    assert.equal(solo.selection.rows.length,1);
    assert.equal(solo.reads,1);
    const forbiddenKeep=read(db,{slotId:"solo",kind:"keep-reservation"});
    assert.equal(forbiddenKeep.selection.ok,false);
    assert.equal(forbiddenKeep.reads,1);
  }finally{db.close();}
});
test("SA-056/057: video other submitted refs preserve scheduling while keeping read count bound",()=>{
  const db=setup([slot("s0"),slot("s1"),slot("unrelated",{reservation_group_id:"other"})]);
  try{
    const output=read(db);
    assert.equal(output.selection.ok,true);
    assert.equal(output.selection.shouldDetachVideoSchedulingAtRead,false);
    assert.equal(output.reads,3);
  }finally{db.close();}
});
test("SA-056/057: malformed JSON, missing video and stale group references fail closed",()=>{
  const db=setup();
  try{
    const a=db.prepare(SLOT_SUBMITTED_DANGER_ANCHOR_SQL)
      .get("ev","ev","staff","ev","s0");
    const authorized=selectAuthorizedSubmittedDangerAnchor({
      eventId:"ev",slotId:"s0",actorRole:"user",read:a,
    });
    assert.equal(authorized.ok,true);
    const group=db.prepare(SLOT_SUBMITTED_DANGER_RAW_GROUP_SQL).get("ev","raw  ");
    const video=db.prepare(SLOT_SUBMITTED_DANGER_VIDEO_REFS_SQL).get("vid","vid");
    for(const mutation of [
      {groupRead:{group_json:"broken"},videoRead:video},
      {groupRead:{group_json:JSON.stringify([slot("other")])},videoRead:video},
      {groupRead:group,videoRead:{video_json:"{invalid",refs_json:video.refs_json}},
      {groupRead:group,videoRead:{video_json:video.video_json,refs_json:"bad"}},
      {groupRead:group,videoRead:{video_json:video.video_json,refs_json:JSON.stringify([{id:"s0"}])}},
      {groupRead:group,videoRead:{video_json:null,refs_json:video.refs_json}},
      {groupRead:group,videoRead:{video_json:JSON.stringify({
        ...JSON.parse(video.video_json),music:99,
      }),refs_json:video.refs_json}},
      {groupRead:group,videoRead:{video_json:JSON.stringify(
        Object.fromEntries(Object.entries(JSON.parse(video.video_json))
          .filter(([name])=>name!=="title")),
      ),refs_json:video.refs_json}},
    ]){
      const selection=decodeSubmittedDangerReads({
        kind:"keep-reservation",eventId:"ev",slotId:"s0",
        authorized,...mutation,
      });
      assert.equal(selection.ok,false,JSON.stringify(mutation).slice(0,100));
    }
    assert.equal(submittedDangerVideoReadId({
      ...authorized.anchor,video_id:"\u3000",
    }),null);
    assert.equal(submittedDangerVideoReadId({
      ...authorized.anchor,video_id:" vid ",
    }),"vid");
  }finally{db.close();}
});
test("SA-056/057: nullable video scheduling_type retains CURRENT no-detach semantics",()=>{
  const db=setup();
  try{
    db.prepare("UPDATE videos SET scheduling_type = NULL WHERE id = ?").run("vid");
    for(const kind of ["force-release","keep-reservation"]){
      const selected=read(db,{kind});
      assert.equal(selected.selection.ok,true,JSON.stringify(selected.selection));
      assert.equal(selected.selection.videoBefore.scheduling_type,null);
      assert.equal(selected.selection.shouldDetachVideoSchedulingAtRead,false);
      assert.equal(selected.reads,3);
    }
  }finally{db.close();}
});

test("SA-056/057: only three read-only bounded SQL statements and never mounted",async()=>{
  const clauses=[
    [SLOT_SUBMITTED_DANGER_ANCHOR_SQL,5],
    [SLOT_SUBMITTED_DANGER_RAW_GROUP_SQL,2],
    [SLOT_SUBMITTED_DANGER_VIDEO_REFS_SQL,2],
  ];
  for(const [sql,binds] of clauses){
    assert.match(sql,/^SELECT\b/);
    assert.equal((sql.match(/\?/g)||[]).length,binds);
    assert.doesNotMatch(sql,/\b(UPDATE|DELETE|INSERT)\b/i);
  }
  assert.match(SLOT_SUBMITTED_DANGER_RAW_GROUP_SQL,/LIMIT 21/);
  assert.match(SLOT_SUBMITTED_DANGER_VIDEO_REFS_SQL,/LIMIT 21/);
  const index=await readFile(new URL("../src/routes/manage/index.ts",import.meta.url),"utf8");
  assert.doesNotMatch(index,/slotSubmittedDangerSnapshot/);
});

test("SA-056/057: scoped SQL decoder preserves nullable sort_order in the complete group",()=>{
  const db=setup([slot("s0",{sort_order:null}),slot("s1",{sort_order:1})]);
  try {
    for (const kind of ["force-release","keep-reservation"]) {
      const result=read(db,{kind});
      assert.equal(result.authorized.ok,true);
      assert.equal(result.authorized.anchor.sort_order,null);
      assert.equal(result.selection.ok,true);
      assert.equal(result.selection.rows.find(row=>row.id==="s0").sort_order,null);
      assert.equal(result.selection.rows.find(row=>row.id==="s1").sort_order,1);
      assert.equal(result.reads,3);
    }
  } finally {db.close();}
});

test("SA-056/057: real sequential SELECTs reject same-revision anchor changes and invalid audit projections",()=>{
  for(const kind of ["force-release","keep-reservation"]){
    const db=setup();
    try{
      const a=db.prepare(SLOT_SUBMITTED_DANGER_ANCHOR_SQL).get("ev","ev","staff","ev","s0");
      const authorize=read=>selectAuthorizedSubmittedDangerAnchor({eventId:"ev",slotId:"s0",actorRole:"user",read});
      const authorized=authorize(a);
      assert.equal(authorized.ok,true);
      const videoRead=db.prepare(SLOT_SUBMITTED_DANGER_VIDEO_REFS_SQL).get("vid","vid");
      const group=()=>db.prepare(SLOT_SUBMITTED_DANGER_RAW_GROUP_SQL).get("ev","raw  ");
      const decode=groupRead=>decodeSubmittedDangerReads({kind,eventId:"ev",slotId:"s0",authorized,groupRead,videoRead});
      const baseline=group();
      assert.equal(decode(baseline).ok,true);
      for(const [column,changed,previous] of [["slot_label","Changed","Keep"],["start_time",123,null],["sort_order",null,0]]){
        db.prepare("UPDATE slots SET "+column+"=? WHERE id='s0'").run(changed);
        const current=db.prepare("SELECT version,updated_at FROM slots WHERE id='s0'").get();
        assert.equal(current.version,authorized.anchor.version);
        assert.equal(current.updated_at,authorized.anchor.updated_at);
        assert.equal(decode(group()).ok,false,kind+" "+column);
        db.prepare("UPDATE slots SET "+column+"=? WHERE id='s0'").run(previous);
        assert.equal(decode(group()).ok,true);
      }
      for(const patch of [{extra:1},{slot_label:"\ud800"},{display_name:"\udc00"}]){
        const anchor={...JSON.parse(a.anchor_json),...patch};
        assert.equal(authorize({...a,anchor_json:JSON.stringify(anchor)}).ok,false);
        const rows=JSON.parse(baseline.group_json);
        Object.assign(rows.find(row=>row.id==="s1"),patch);
        assert.equal(decode({group_json:JSON.stringify(rows)}).ok,false);
      }
      const denied=selectAuthorizedSubmittedDangerAnchor({eventId:"ev",slotId:"s0",actorRole:"user",
        read:{...a,staff_json:"[]",anchor_json:"{invalid"}});
      assert.deepEqual(denied,{ok:false,message:"Not Found"});
      assert.equal(decode(group()).ok,true,"intact receipt remains eligible");
    }finally{db.close();}
  }
});
