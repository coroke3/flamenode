// MIG-0656 U03c: SA-056/057 same-batch group/ref/video CAS offline SQLite.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { readFile } from "node:fs/promises";
import { selectSubmittedDangerSnapshot } from "../src/routes/manage/slotSubmittedDangerSelection.ts";
import { buildSubmittedDangerAtomicPlan } from "../src/routes/manage/slotSubmittedDangerMutation.ts";
import { SUBMITTED_VIDEO_AUDIT_COLUMNS } from "../src/routes/manage/slotSubmittedVideoAudit.ts";

const dialect = new SQLiteSyncDialect();
const fields = [
  "id","event_id","reserved_by_user_id","x_user_id","reserved_x_id_snapshot",
  "display_name","slot_label","start_time","sort_order","reservation_group_id",
  "video_id","status","updated_at","version",
];
const slot = (id, patch = {}) => ({
  id,event_id:"ev",reserved_by_user_id:"owner",x_user_id:"x",
  reserved_x_id_snapshot:"x",display_name:"Person",slot_label:"Keep",
  start_time:100,sort_order:0,reservation_group_id:" raw  ",video_id:"vid",
  status:"submitted",updated_at:100,version:1,...patch,
});
const video = (patch={}) => ({
  id:"vid",updated_at:400,scheduling_type:"slotted",...patch,
});
function fixture(rows, vid = video()) {
  const db = new DatabaseSync(":memory:");
  db.exec([
    "CREATE TABLE slots(" + fields.map(k => k==="id"?"id TEXT PRIMARY KEY":
      ["start_time","sort_order","updated_at","version"].includes(k)
        ?k+" INTEGER":k+" TEXT").join(",") + ");",
    "CREATE TABLE videos(id TEXT PRIMARY KEY, updated_at INTEGER, scheduling_type TEXT);",
  ].join(" "));
  const insert = db.prepare("INSERT INTO slots VALUES (" + fields.map(()=>"?").join(",") + ")");
  const add = row => insert.run(...fields.map(k => row[k]));
  for(const row of rows)add(row);
  if(vid)db.prepare("INSERT INTO videos VALUES (?,?,?)")
    .run(vid.id,vid.updated_at,vid.scheduling_type);
  return {db,add};
}
function selection(kind, rows, refs, vid = video()) {
  const parsed=selectSubmittedDangerSnapshot({
    kind,eventId:"ev",slotId:rows[0].id,anchor:rows[0],groupedRows:rows,
    videoBefore:vid,submittedVideoRefs:refs.map(id=>({id})),
  });
  assert.equal(parsed.ok,true,JSON.stringify(parsed));
  return parsed;
}
const q=statement=>dialect.sqlToQuery(statement);
function execute(db,plan,{failAudit=false}={}) {
  db.exec("BEGIN");
  try{
    for(const statement of plan.preMutationAssertions){
      const compiled=q(statement);
      const result=db.prepare(compiled.sql).get(...compiled.params);
      assert.equal(Object.values(result)[0],1,"atomic precondition");
    }
    const changes=[];
    for(let i=0;i<plan.mutationStatements.length;i++){
      const compiled=q(plan.mutationStatements[i]);
      const changed=db.prepare(compiled.sql).run(...compiled.params).changes;
      if(changed!==plan.expectedMutationChanges[i])throw Error("exact_changes_mismatch");
      changes.push(changed);
    }
    if(failAudit)throw Error("simulated_strict_audit_failure");
    db.exec("COMMIT");
    return changes;
  }catch(error){
    db.exec("ROLLBACK");
    throw error;
  }
}
const getSlot=(db,id)=>db.prepare("SELECT * FROM slots WHERE id=?").get(id);
const getVideo=db=>db.prepare("SELECT * FROM videos WHERE id='vid'").get();

test("SA-056: force release whole 20-member group and detach last submitted video",()=>{
  const rows=Array.from({length:20},(_,i)=>slot("slot-"+i,{sort_order:i}));
  const {db}=fixture(rows);
  try{
    const p=buildSubmittedDangerAtomicPlan({
      kind:"force-release",eventId:"ev",
      selection:selection("force-release",rows,rows.map(x=>x.id)),
      updatedAt:200,
    });
    assert.equal(p.affectedSlotIds.length,20);
    assert.deepEqual(p.expectedMutationChanges,[20,1]);
    assert.equal(p.preMutationAssertions.length,2);
    assert.deepEqual(execute(db,p),[20,1]);
    for(const row of rows){
      const saved=getSlot(db,row.id);
      assert.equal(saved.status,"available");
      assert.equal(saved.reserved_by_user_id,null);
      assert.equal(saved.video_id,null);
      assert.equal(saved.reservation_group_id,null);
      assert.equal(saved.slot_label,"Keep");
      assert.equal(saved.version,2);
    }
    assert.equal(getVideo(db).scheduling_type,"manual");
    assert.equal(getVideo(db).updated_at,200);
  }finally{db.close();}
});

test("SA-057: keep reservation, clear video only, conditional manual schedule",()=>{
  const rows=[slot("a"),slot("b")];
  const {db}=fixture(rows);
  try{
    const p=buildSubmittedDangerAtomicPlan({
      kind:"keep-reservation",eventId:"ev",
      selection:selection("keep-reservation",rows,["a","b"]),
      updatedAt:250,
    });
    assert.deepEqual(execute(db,p),[2,1]);
    for(const row of rows){
      const actual=getSlot(db,row.id);
      assert.equal(actual.status,"reserved");
      assert.equal(actual.reserved_by_user_id,"owner");
      assert.equal(actual.x_user_id,"x");
      assert.equal(actual.reservation_group_id," raw  ");
      assert.equal(actual.video_id,null);
      assert.equal(actual.version,2);
    }
    assert.equal(getVideo(db).scheduling_type,"manual");
  }finally{db.close();}
});

test("SA-056/057: an unrelated submitted reference preserves scheduling and is not updated",()=>{
  const rows=[slot("a"),slot("b")];
  const extra=slot("outside",{reservation_group_id:"other"});
  for(const kind of ["force-release","keep-reservation"]){
    const {db}=fixture([...rows,extra]);
    try{
      const p=buildSubmittedDangerAtomicPlan({
        kind,eventId:"ev",
        selection:selection(kind,rows,["a","b","outside"]),
        updatedAt:250,
      });
      assert.deepEqual(p.expectedMutationChanges,[2]);
      assert.deepEqual(execute(db,p),[2]);
      assert.equal(getSlot(db,"outside").status,"submitted");
      assert.equal(getVideo(db).scheduling_type,"slotted");
    }finally{db.close();}
  }
});

test("SA-056/057: raw-group phantom after read aborts ALL mutations",()=>{
  const rows=[slot("a"),slot("b")];
  for(const kind of ["force-release","keep-reservation"]){
    const {db,add}=fixture(rows);
    try{
      const p=buildSubmittedDangerAtomicPlan({
        kind,eventId:"ev",selection:selection(kind,rows,["a","b"]),updatedAt:250,
      });
      add(slot("phantom",{status:"reserved"}));
      assert.throws(()=>execute(db,p),/malformed JSON/i);
      assert.equal(getSlot(db,"a").status,"submitted");
      assert.equal(getSlot(db,"b").status,"submitted");
      assert.equal(getVideo(db).scheduling_type,"slotted");
    }finally{db.close();}
  }
});

test("SA-056/057: selected group CAS uses primary keys and refuses any-status and NULL-id phantoms",()=>{
  for(const kind of ["force-release","keep-reservation"]){
    const rows=Array.from({length:20},(_,i)=>slot("selected-"+i,{sort_order:i}));
    const {db,add}=fixture(rows);
    try{
      db.exec("CREATE INDEX slots_event_idx ON slots(event_id,start_time); CREATE INDEX slots_reservation_group_idx ON slots(reservation_group_id); CREATE INDEX slots_video_idx ON slots(video_id);");
      for(let i=0;i<4096;i++){
        add(slot("noise-"+i,{status:i%2===0?"available":"submitted",video_id:null,reservation_group_id:"other"}));
        add(slot("foreign-"+i,{event_id:"foreign",status:"available",video_id:null}));
      }
      const p=buildSubmittedDangerAtomicPlan({
        kind,eventId:"ev",selection:selection(kind,rows,rows.map(row=>row.id)),updatedAt:250,
      });
      const compiled=q(p.preMutationAssertions[0]);
      assert.equal(compiled.params.length,4);
      const plan=db.prepare("EXPLAIN QUERY PLAN "+compiled.sql).all(...compiled.params);
      assert.ok(plan.some(r=>/SEARCH s USING INDEX sqlite_autoindex_slots_1 \(id=\?\)/.test(r.detail)),JSON.stringify(plan));
      assert.equal(Object.values(db.prepare(compiled.sql).get(...compiled.params))[0],1);
      for(const phantom of [
        slot("phantom-a",{status:"available",video_id:null}),
        slot("phantom-r",{status:"reserved",video_id:null}),
        slot("phantom-s",{status:"submitted"}),
        slot(null,{status:"available",video_id:null}),
      ]){
        db.exec("SAVEPOINT phantom");
        try{
          add(phantom);
          // Execute the membership assertion alone: the separate video-ref
          // guard must not be responsible for the rejection.
          assert.throws(()=>db.prepare(compiled.sql).get(...compiled.params),/malformed JSON/i);
          assert.equal(getSlot(db,rows[0].id).status,"submitted");
        }finally{db.exec("ROLLBACK TO phantom; RELEASE phantom");}
      }
      // Test the actual DML independently of the earlier full-group CAS.
      const dml=q(p.mutationStatements[0]);
      assert.equal(dml.params.length,4);
      const dmlPlan=db.prepare("EXPLAIN QUERY PLAN "+dml.sql).all(...dml.params);
      assert.ok(dmlPlan.some(r=>/SEARCH slots USING (?:COVERING )?INDEX sqlite_autoindex_slots_1 \(id=\?\)/.test(r.detail)),JSON.stringify(dmlPlan));
      assert.ok(dmlPlan.some(r=>/SEARCH s USING (?:COVERING )?INDEX sqlite_autoindex_slots_1 \(id=\?\)/.test(r.detail)),JSON.stringify(dmlPlan));
      for(const [column,value] of [
        ["event_id","foreign"],["status","reserved"],["version",2],["updated_at",101],
        ["reservation_group_id",null],["reserved_by_user_id","other"],
        ["x_user_id",null],["reserved_x_id_snapshot","other"],["video_id","other"],
      ]){
        db.exec("SAVEPOINT stale_dml");
        try{
          const staleId=rows.at(-1).id;
          db.prepare("UPDATE slots SET "+column+"=? WHERE id=?").run(value,staleId);
          const before=getSlot(db,staleId);
          const unrelated=getSlot(db,"noise-1");
          assert.equal(db.prepare(dml.sql).run(...dml.params).changes,19,column);
          assert.deepEqual(getSlot(db,staleId),before,column);
          assert.deepEqual(getSlot(db,"noise-1"),unrelated,column);
          assert.equal(getVideo(db).scheduling_type,"slotted",column);
        }finally{db.exec("ROLLBACK TO stale_dml; RELEASE stale_dml");}
      }
      assert.deepEqual(execute(db,p),[20,1]);
      assert.equal(getSlot(db,"foreign-0").status,"available");
      assert.equal(getSlot(db,"noise-0").status,"available");
      assert.equal(getSlot(db,"noise-1").status,"submitted");
      assert.equal(getSlot(db,rows[0].id).status,kind==="force-release"?"available":"reserved");
      assert.equal(getVideo(db).scheduling_type,"manual");
    }finally{db.close();}
  }
});

test("SA-056/057: stale status, full slot field, version and video snapshot fail closed",()=>{
  const rows=[slot("a"),slot("b")];
  for(const [column,value] of [
    ["status","reserved"],["slot_label","Changed"],["version",2],
    ["updated_at",201],["reserved_by_user_id","else"],
    ["reservation_group_id","else"],["video_id","other"],
  ]){
    const {db}=fixture(rows);
    try{
      const p=buildSubmittedDangerAtomicPlan({
        kind:"force-release",eventId:"ev",
        selection:selection("force-release",rows,["a","b"]),
        updatedAt:250,
      });
      db.prepare("UPDATE slots SET "+column+"=? WHERE id='b'").run(value);
      assert.throws(()=>execute(db,p),/malformed JSON/i,column);
      assert.equal(getSlot(db,"a").status,"submitted",column);
    }finally{db.close();}
  }
  const {db}=fixture(rows);
  try{
    const p=buildSubmittedDangerAtomicPlan({
      kind:"keep-reservation",eventId:"ev",
      selection:selection("keep-reservation",rows,["a","b"]),
      updatedAt:250,
    });
    db.prepare("UPDATE videos SET updated_at=updated_at+1 WHERE id='vid'").run();
    assert.throws(()=>execute(db,p),/malformed JSON/i);
    assert.equal(getSlot(db,"a").status,"submitted");
  }finally{db.close();}
});

test("SA-056/057: concurrent submitted video ref insertion or removal aborts",()=>{
  const rows=[slot("a"),slot("b")];
  for(const mode of ["insert","remove"]){
    const {db,add}=fixture(rows);
    try{
      const p=buildSubmittedDangerAtomicPlan({
        kind:"force-release",eventId:"ev",
        selection:selection("force-release",rows,["a","b"]),
        updatedAt:250,
      });
      if(mode==="insert")add(slot("ref",{reservation_group_id:"other"}));
      else db.prepare("UPDATE slots SET status='reserved' WHERE id='b'").run();
      assert.throws(()=>execute(db,p),/malformed JSON/i);
      assert.equal(getSlot(db,"a").status,"submitted");
      assert.equal(getVideo(db).scheduling_type,"slotted");
    }finally{db.close();}
  }
});

test("SA-056/057: Unicode blank solo and legacy nullable video scheduling",()=>{
  const solo=slot("solo",{reservation_group_id:"\u3000"});
  const sibling=slot("sibling",{reservation_group_id:"\u3000",status:"reserved"});
  const {db}=fixture([solo,sibling],video({scheduling_type:null}));
  try{
    const p=buildSubmittedDangerAtomicPlan({
      kind:"force-release",eventId:"ev",
      selection:selection("force-release",[solo],["solo"],video({scheduling_type:null})),
      updatedAt:250,
    });
    assert.deepEqual(p.expectedMutationChanges,[1]);
    assert.deepEqual(execute(db,p),[1]);
    assert.equal(getSlot(db,"solo").status,"available");
    assert.equal(getSlot(db,"sibling").status,"reserved");
    assert.equal(getVideo(db).scheduling_type,null);
  }finally{db.close();}
});

test("SA-056: owner-less solo without video leaves no video audit or mutation",()=>{
  const solo=slot("solo",{reservation_group_id:null,video_id:null,reserved_by_user_id:null});
  const {db}=fixture([solo],null);
  try{
    const p=buildSubmittedDangerAtomicPlan({
      kind:"force-release",eventId:"ev",
      selection:selection("force-release",[solo],[],null),
      updatedAt:250,
    });
    assert.equal(p.preMutationAssertions.length,1);
    assert.deepEqual(execute(db,p),[1]);
    assert.equal(getSlot(db,"solo").status,"available");
  }finally{db.close();}
});

test("SA-056/057: strict audit failure simulations roll back both slot and video DML",()=>{
  const rows=[slot("a"),slot("b")],{db}=fixture(rows);
  try{
    const p=buildSubmittedDangerAtomicPlan({
      kind:"force-release",eventId:"ev",
      selection:selection("force-release",rows,["a","b"]),
      updatedAt:250,
    });
    assert.throws(()=>execute(db,p,{failAudit:true}),/simulated_strict_audit_failure/);
    assert.equal(getSlot(db,"a").status,"submitted");
    assert.equal(getSlot(db,"b").status,"submitted");
    assert.equal(getVideo(db).scheduling_type,"slotted");
  }finally{db.close();}
});

test("SA-056/057: malformed selection rejects before SQL and mutation helper is not imported directly",async()=>{
  const rows=[slot("a"),slot("b")];
  const good=selection("force-release",rows,["a","b"]);
  for(const input of [
    {kind:"force-release",eventId:"ev",selection:{ok:false,message:"denied"},updatedAt:250},
    {kind:"force-release",eventId:" ev ",selection:good,updatedAt:250},
    {kind:"force-release",eventId:"ev",selection:good,updatedAt:NaN},
    {kind:"force-release",eventId:"ev",selection:{...good,submittedVideoRefIds:["a"]},updatedAt:250},
    {kind:"force-release",eventId:"ev",selection:{...good,submittedVideoRefIds:["a","a"]},updatedAt:250},
    {kind:"force-release",eventId:"ev",selection:{...good,rows:[rows[0],rows[0]]},updatedAt:250},
    {kind:"force-release",eventId:"ev",selection:{...good,rows:[{...rows[0],status:"available"},rows[1]]},updatedAt:250},
    {kind:"force-release",eventId:"ev",selection:{...good,shouldDetachVideoSchedulingAtRead:false},updatedAt:250},
    {kind:"force-release",eventId:"ev",selection:{...good,groupId:"other"},updatedAt:250},
  ]) assert.throws(()=>buildSubmittedDangerAtomicPlan(input));
  const p=buildSubmittedDangerAtomicPlan({
    kind:"force-release",eventId:"ev",selection:good,updatedAt:250,
  });
  assert.deepEqual(p.preMutationAssertions.map(x=>q(x).params.length),[4,9]);
  assert.ok(p.mutationStatements.every(x=>q(x).params.length<=5));
  const index=await readFile(new URL("../src/routes/manage/index.ts",import.meta.url),"utf8");
  assert.doesNotMatch(index,/slotSubmittedDangerMutation/);
});

test("SA-056/057: unsafe successor rejects the complete group and video detach plan", () => {
  for (const kind of ["force-release", "keep-reservation"]) {
    for (const size of [1, 20]) {
      for (const version of [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
        const rows = Array.from({ length: size }, (_, i) => slot("s" + i, {
          sort_order: i, version: i === size - 1 ? version : 1,
        }));
        const { db } = fixture(rows);
        try {
          const before = db.prepare("SELECT * FROM slots ORDER BY id").all();
          const videoBefore = getVideo(db);
          const input = { kind, eventId: "ev", updatedAt: 250,
            selection: selection(kind, rows, rows.map(row => row.id)) };
          if (version === Number.MAX_SAFE_INTEGER) {
            assert.throws(() => buildSubmittedDangerAtomicPlan(input), /slot_submitted_danger_invalid_row/);
            assert.deepEqual(db.prepare("SELECT * FROM slots ORDER BY id").all(), before);
            assert.deepEqual(getVideo(db), videoBefore);
          } else {
            assert.deepEqual(execute(db, buildSubmittedDangerAtomicPlan(input)), [size, 1]);
            for (const row of rows) assert.equal(getSlot(db, row.id).version, row.version + 1);
            assert.equal(getVideo(db).scheduling_type, "manual");
          }
        } finally { db.close(); }
      }
    }
  }
});

test("SA-056/057: complete video CAS binds one JSON receipt and fences all thirty fields", () => {
  const integerColumns = new Set(["scheduled_time", "app_like_count", "score_updated_at", "created_at", "updated_at"]);
  const fullVideo = {
    ...Object.fromEntries(SUBMITTED_VIDEO_AUDIT_COLUMNS.map(name => [name, null])),
    ...video(), primary_event_id: "ev", submitted_by_user_id: "owner",
    collaboration_type: "individual", source_type: "youtube", creator_display_name: "雪😀",
    title: "Title", intro_comment: "prefix\0suffix", production_story: "雪".repeat(4000),
    visibility_status: "public", app_like_count: 0, score: 2.5, created_at: 10,
  };
  const summary = video();
  for (const kind of ["force-release", "keep-reservation"]) {
    for (const drift of [null, "late-ref", "audit-failure", ...SUBMITTED_VIDEO_AUDIT_COLUMNS]) {
      const rows = Array.from({ length: 20 }, (_, i) => slot("s" + i, { sort_order: i }));
      const { db, add } = fixture(rows, summary);
      try {
        // Extend the existing reduced SQLite fixture to the canonical audit
        // projection. The normal mounted suite already uses all 30 columns.
        for (const name of SUBMITTED_VIDEO_AUDIT_COLUMNS) {
          if (Object.hasOwn(summary, name)) continue;
          const type = integerColumns.has(name) ? "INTEGER" : name === "score" ? "REAL" : "TEXT";
          db.exec('ALTER TABLE videos ADD COLUMN "' + name + '" ' + type);
          db.prepare('UPDATE videos SET "' + name + '" = ?').run(fullVideo[name]);
        }
        const plan = buildSubmittedDangerAtomicPlan({
          kind, eventId: "ev", updatedAt: 450,
          selection: { ...selection(kind, rows, rows.map(row => row.id), summary),
            videoAuditBefore: fullVideo },
        });
        const receipt = JSON.stringify(fullVideo);
        const compiled = q(plan.preMutationAssertions[1]);
        assert.equal(compiled.params.length, 11, "one complete receipt plus bounded reference sentinel/summary");
        assert.equal(compiled.params.filter(value => value === receipt).length, 1);
        assert.equal(plan.preMutationAssertions.length, 2);
        assert.deepEqual(plan.expectedMutationChanges, [20, 1]);
        assert.ok(plan.mutationStatements.every(statement => q(statement).params.length <= 5));
        if (drift === "late-ref") {
          add(slot("late", { reservation_group_id: "other" }));
        } else if (drift !== null && drift !== "audit-failure") {
          const old = fullVideo[drift];
          const value = integerColumns.has(drift) || drift === "score"
            ? (old === null ? 1 : old + 1)
            : (old === null ? "changed" : old + "!");
          db.prepare('UPDATE videos SET "' + drift + '" = ?').run(value);
        }
        const snapshot = () => [
          db.prepare("SELECT * FROM slots ORDER BY id").all(),
          db.prepare("SELECT *, hex(CAST(intro_comment AS BLOB)) AS comment_hex FROM videos").all(),
        ];
        const before = snapshot();
        if (drift === null) {
          assert.deepEqual(execute(db, plan), [20, 1]);
          assert.equal(getVideo(db).scheduling_type, "manual");
          assert.ok(db.prepare("SELECT status FROM slots").all()
            .every(row => row.status === (kind === "force-release" ? "available" : "reserved")));
        } else {
          assert.throws(() => execute(db, plan, { failAudit: drift === "audit-failure" }),
            drift === "audit-failure" ? /simulated_strict_audit_failure/ : /malformed JSON/i, String(drift));
          assert.deepEqual(snapshot(), before, String(drift));
        }
      } finally { db.close(); }
    }
  }
});

test("SA-056/057: nullable sort_order preserves submitted-group compatibility and CAS", () => {
  for (const kind of ["force-release","keep-reservation"]) {
    for (const drift of [false,true]) {
      const rows=[slot("a",{sort_order:null}),slot("b",{sort_order:1})];
      const {db}=fixture(rows);
      try {
        const p=buildSubmittedDangerAtomicPlan({
          kind,eventId:"ev",selection:selection(kind,rows,["a","b"]),updatedAt:250,
        });
        if (drift) {
          db.prepare("UPDATE slots SET sort_order=0 WHERE id='a'").run();
          assert.throws(()=>execute(db,p),/malformed JSON/i);
          assert.equal(getSlot(db,"a").status,"submitted");
          assert.equal(getSlot(db,"b").status,"submitted");
          assert.equal(getVideo(db).scheduling_type,"slotted");
        } else {
          assert.deepEqual(execute(db,p),[2,1]);
          assert.equal(getSlot(db,"a").sort_order,null);
          assert.equal(getSlot(db,"b").sort_order,1);
          assert.equal(getSlot(db,"a").status,kind==="force-release"?"available":"reserved");
          assert.equal(getVideo(db).scheduling_type,"manual");
        }
      } finally {db.close();}
    }
  }
});

test("SA-056/057: bounded reference CAS seeks expected IDs and denies foreign-event or NULL-ID overflow", () => {
  for (const kind of ["force-release", "keep-reservation"]) {
    for (const n of [1, 2, 20]) {
      const selected = [slot("selected")];
      const external = Array.from({length:n-1}, (_,i) => slot("other-"+i,{
        event_id:"foreign",reservation_group_id:"other-group"
      }));
      const rows = [...selected,...external];
      const {db,add} = fixture(rows);
      try {
        db.exec("CREATE INDEX slots_video_idx ON slots(video_id); CREATE INDEX slots_reservation_group_idx ON slots(reservation_group_id)");
        const p=buildSubmittedDangerAtomicPlan({
          kind,eventId:"ev",selection:selection(kind,selected,rows.map(r=>r.id)),updatedAt:250
        });
        const refGuard=q(p.preMutationAssertions[1]);
        assert.equal(refGuard.params.length,9);
        assert.match(refGuard.sql,/LIMIT\s+\?/i);
        assert.ok(refGuard.params.includes(n+1),"one surplus reference disproves exact cardinality");
        const eqp=db.prepare("EXPLAIN QUERY PLAN "+refGuard.sql).all(...refGuard.params).map(r=>r.detail).join("\n");
        assert.match(eqp,/SEARCH s USING (?:COVERING )?INDEX sqlite_autoindex_slots_1 \(id=\?\)/);
        const check=()=>Object.values(db.prepare(refGuard.sql).get(...refGuard.params))[0];
        assert.equal(check(),1);
        // Same video but non-submitted rows are not references.
        add(slot("reserved-noise",{event_id:"foreign",status:"reserved"}));
        add(slot("foreign-video",{event_id:"foreign",video_id:"other-video"}));
        assert.equal(check(),1);
        for(const phantom of [slot("extra",{event_id:"foreign"}),slot(null,{event_id:"foreign"})]){
          add(phantom);
          try {
            const before=db.prepare("SELECT * FROM slots ORDER BY id").all();
            assert.throws(check,/malformed JSON/i);
            assert.throws(()=>execute(db,p),/malformed JSON/i);
            assert.deepEqual(db.prepare("SELECT * FROM slots ORDER BY id").all(),before);
          } finally {db.prepare("DELETE FROM slots WHERE id IS ?").run(phantom.id);}
        }
        // A disappeared reference outside the selected group must still
        // fail even when the total count is preserved by a replacement.
        if(external.length){
          db.exec("SAVEPOINT replaced");
          try {
            db.prepare("DELETE FROM slots WHERE id=?").run(external.at(-1).id);
            add(slot("replacement",{event_id:"foreign",reservation_group_id:"other"}));
            assert.throws(check,/malformed JSON/i);
          } finally {db.exec("ROLLBACK TO replaced; RELEASE replaced");}
        }
        db.exec("SAVEPOINT dense");
        try {
          for(let i=0;i<4096;i++)add(slot("late-"+i,{event_id:"foreign",reservation_group_id:"else"}));
          assert.throws(check,/malformed JSON/i);
        } finally {db.exec("ROLLBACK TO dense; RELEASE dense");}
        assert.equal(check(),1);
        assert.deepEqual(execute(db,p),n===1?[1,1]:[1]);
        assert.equal(getSlot(db,"selected").status,kind==="force-release"?"available":"reserved");
        assert.equal(getVideo(db).scheduling_type,n===1?"manual":"slotted");
      } finally {db.close();}
    }
  }
});
