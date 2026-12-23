// MIG-0656 U02c-7a: SA-058 three-row generated INSERT candidate, OFFLINE ONLY.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { materializeGeneratedSlotRows } from "../src/routes/manage/slotWritePlanning.ts";
import { buildGeneratedSlotChunkAtomicPlan, MAX_GENERATE_SLOT_CHUNK_ROWS } from "../src/routes/manage/slotGeneratedChunkMutation.ts";

const dialect = new SQLiteSyncDialect();
const cols = [
  "id","event_id","reserved_by_user_id","x_user_id","reserved_x_id_snapshot",
  "display_name","slot_label","start_time","sort_order",
  "reservation_group_id","video_id","status","updated_at","version",
];
const candidates = (mode, count, offset = 0) =>
  Array.from({ length: count }, (_, i) => mode === "time"
    ? {start_time:1000+(i+offset)*300,sort_order:i+offset,slot_label:null}
    : {start_time:null,sort_order:i+offset+1,slot_label:"No."+(i+offset+1)});
const materialize = (mode, n, offset=0) => {
  let next=offset;
  return materializeGeneratedSlotRows("ev",candidates(mode,n,offset),300,()=>"slot-"+String(next++));
};
function setup(rows=[]) {
  const db=new DatabaseSync(":memory:");
  db.exec("CREATE TABLE slots (" + cols.map(c=>c==="id"?"id TEXT PRIMARY KEY":
    ["start_time","sort_order","updated_at","version"].includes(c)
      ?c+" INTEGER":c+" TEXT").join(",") + ");");
  const insert=db.prepare("INSERT INTO slots VALUES("+cols.map(()=>"?").join(",")+")");
  const add=row=>insert.run(...cols.map(k=>row[k]));
  for(const row of rows)add(row);
  return {db,add};
}
function execute(db,plan) {
  db.exec("BEGIN");
  try{
    for(const stmt of plan.preMutationAssertions){
      const q=dialect.sqlToQuery(stmt);
      const result=db.prepare(q.sql).get(...q.params);
      assert.equal(Object.values(result)[0],1);
    }
    const q=dialect.sqlToQuery(plan.mutationStatement);
    const changes=db.prepare(q.sql).run(...q.params).changes;
    if(changes!==plan.expectedMutationChanges)throw Error("exact_changes_mismatch");
    db.exec("COMMIT");
    return changes;
  }catch(e){db.exec("ROLLBACK");throw e;}
}
const read=(db,id)=>db.prepare("SELECT * FROM slots WHERE id=?").get(id);
const count=db=>db.prepare("SELECT COUNT(*) AS n FROM slots").get().n;

test("SA-058 count mode 3-row insert keeps CURRENT 14-field defaults",()=>{
  const {db}=setup();
  try{
    const rows=materialize("count",3);
    const p=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode:"count",rows});
    assert.equal(p.expectedMutationChanges,3);
    assert.equal(p.processedCount,3);
    assert.equal(p.preMutationAssertions.length,1);
    assert.equal(execute(db,p),3);
    for(const row of rows){
      const saved=read(db,row.id);
      for(const col of cols)assert.equal(saved[col],row[col],col+" "+row.id);
    }
    assert.equal(MAX_GENERATE_SLOT_CHUNK_ROWS,3);
  }finally{db.close();}
});

test("SA-058 time mode inserts only complete timestamp candidates, same event",()=>{
  const {db}=setup();
  try{
    const rows=materialize("time",2);
    assert.equal(execute(db,buildGeneratedSlotChunkAtomicPlan({
      mode:"time",eventId:"ev",rows,
    })),2);
    assert.equal(count(db),2);
    assert.equal(read(db,"slot-0").start_time,1000);
    assert.equal(read(db,"slot-1").start_time,1300);
    assert.equal(read(db,"slot-0").sort_order,0);
    assert.equal(read(db,"slot-1").sort_order,1);
  }finally{db.close();}
});

test("SA-058 conflict with existing ANY status and same count sort_order fails closed",()=>{
  for(const status of ["available","reserved","submitted"]){
    const occupied=materialize("count",1)[0];
    const {db}=setup([{...occupied,id:"existing",status}]);
    try{
      const rows=materialize("count",3);
      const p=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode:"count",rows});
      assert.throws(()=>execute(db,p),/malformed JSON|invalid-generated-slot-collision/i);
      assert.equal(count(db),1);
      assert.equal(read(db,"existing").status,status);
      for(const row of rows)assert.equal(read(db,row.id),undefined);
    }finally{db.close();}
  }
});

test("SA-058 time collision rejects even if existing order differs",()=>{
  const other={...materialize("time",1)[0],id:"occupied",sort_order:999,status:"reserved"};
  const {db}=setup([other]);
  try{
    const rows=materialize("time",2);
    assert.throws(()=>execute(db,buildGeneratedSlotChunkAtomicPlan({
      eventId:"ev",mode:"time",rows,
    })),/malformed JSON|invalid-generated-slot-collision/i);
    assert.equal(count(db),1);
  }finally{db.close();}
});

test("SA-058 collision created AFTER candidate validation but BEFORE same-batch SQL aborts",()=>{
  const {db,add}=setup();
  try{
    const rows=materialize("count",3);
    const p=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode:"count",rows});
    add({...materialize("count",1)[0],id:"phantom",status:"submitted"});
    assert.throws(()=>execute(db,p),/malformed JSON|invalid-generated-slot-collision/i);
    assert.equal(count(db),1);
  }finally{db.close();}
});

test("SA-058 U03m: lost response replay cannot duplicate a committed chunk, even with fresh IDs",()=>{
  // Chunk-level fail-closed property ONLY: there is no approved resume token.
  for(const mode of ["count","time"]){
    const {db}=setup();
    try{
      const first=materialize(mode,3);
      const initial=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode,rows:first});
      assert.equal(execute(db,initial),3);
      assert.equal(count(db),3);
      // The client does not know the original HTTP 200 was committed.
      // Regenerating UUIDs must not bypass the persisted order/time collision.
      const retry=materialize(mode,3).map((row,i)=>({
        ...row,id:"new-retry-"+mode+"-"+i,updated_at:301,
      }));
      const repeated=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode,rows:retry});
      assert.throws(()=>execute(db,repeated),
        /malformed JSON|invalid-generated-slot-collision/i);
      assert.equal(count(db),3,mode+": replay must not insert any extra rows");
      for(const row of first){
        const saved=read(db,row.id);
        for(const col of cols)assert.equal(saved[col],row[col],
          mode+" "+row.id+" "+col);
      }
      for(const row of retry)assert.equal(read(db,row.id),undefined);
      // This is a new, NONOVERLAPPING chunk, not a retry or proof of
      // completion of the original potentially 100-row user request.
      const next=materialize(mode,2,3);
      assert.equal(execute(db,buildGeneratedSlotChunkAtomicPlan({
        eventId:"ev",mode,rows:next,
      })),2);
      assert.equal(count(db),5);
    }finally{db.close();}
  }
});

test("SA-058 previous successful chunks are separately committed, no all-100 claim",()=>{
  const {db}=setup();
  try {
    for(let offset=0;offset<7;offset+=3){
      const n=Math.min(3,7-offset);
      const rows=materialize("count",n,offset);
      assert.equal(execute(db,buildGeneratedSlotChunkAtomicPlan({
        eventId:"ev",mode:"count",rows,
      })),n);
      assert.equal(count(db),offset+n);
    }
    assert.equal(count(db),7);
    assert.equal(read(db,"slot-6").sort_order,7);
  }finally{db.close();}
});

test("SA-058 primary-key collision rolls back the whole later chunk without undoing prior commits",()=>{
  // The domain collision guard is event-scoped, but slots.id is global.
  // An INSERT failure must leave the previous chunk and unrelated row intact.
  for(const mode of ["count","time"]){
    for(const width of [1,2,3]){
      for(let collisionIndex=0;collisionIndex<width;collisionIndex++){
        for(const status of ["available","reserved","submitted"]){
          const {db,add}=setup();
          try{
            const first=materialize(mode,3);
            assert.equal(execute(db,buildGeneratedSlotChunkAtomicPlan({
              eventId:"ev",mode,rows:first,
            })),3);
            const rows=materialize(mode,width,3);
            add({...rows[collisionIndex],event_id:"foreign",status});
            const snapshot=()=>db.prepare("SELECT * FROM slots ORDER BY id").all()
              .map(row=>({...row}));
            const before=snapshot();
            assert.throws(()=>execute(db,buildGeneratedSlotChunkAtomicPlan({
              eventId:"ev",mode,rows,
            })),/UNIQUE constraint failed: slots.id/i);
            assert.deepEqual(snapshot(),before);
            // A corrected, distinct chunk can still commit. This fixture
            // does not establish a durable whole-operation retry protocol.
            const corrected=rows.map((row,i)=>({...row,id:"corrected-"+i}));
            assert.equal(execute(db,buildGeneratedSlotChunkAtomicPlan({
              eventId:"ev",mode,rows:corrected,
            })),width);
            const expected=[...before,...corrected].sort((a,b)=>
              a.id<b.id?-1:a.id>b.id?1:0);
            assert.deepEqual(snapshot(),expected);
          }finally{db.close();}
        }
      }
    }
  }
});

test("SA-058 invalid modes, row defaults, duplicates and >3 reject before SQL",()=>{
  const good=materialize("count",2),one=good[0];
  const invalid=[
    {eventId:"ev",mode:"count",rows:[]},
    {eventId:"ev",mode:"count",rows:materialize("count",4)},
    {eventId:"ev",mode:"count",rows:[one,one]},
    {eventId:"ev",mode:"count",rows:[one,{...good[1],sort_order:one.sort_order}]},
    {eventId:"ev",mode:"time",rows:good},
    {eventId:" ev ",mode:"count",rows:good},
    {eventId:"other",mode:"count",rows:good},
    {eventId:"ev",mode:"count",rows:[{...one,status:"reserved"}]},
    {eventId:"ev",mode:"count",rows:[{...one,version:2}]},
    {eventId:"ev",mode:"count",rows:[{...one,reserved_by_user_id:"u"}]},
    {eventId:"ev",mode:"count",rows:[{...one,updated_at:1.1}]},
    {eventId:"ev",mode:"count",rows:[{...one,sort_order:NaN}]},
    {eventId:"ev",mode:"count",rows:[{...one,slot_label:123}]},
    {eventId:"ev",mode:"count",rows:[{...one,slot_label:null}]},
    {eventId:"ev",mode:"count",rows:[{...one,slot_label:"\uD800"}]},
    {eventId:"ev",mode:"count",rows:[{...one,slot_label:"a\uDC00b"}]},
    {eventId:"ev",mode:"time",rows:[{...materialize("time",1)[0],slot_label:"incorrect"}]},
    {eventId:"ev",mode:"count",rows:[one,{...good[1],updated_at:301}]},
    {eventId:"ev",mode:"time",rows:[materialize("time",2)[0],{...materialize("time",2)[1],sort_order:0}]},
    {eventId:"ev",mode:"unknown",rows:good},
  ];
  for(const input of invalid)assert.throws(
    ()=>buildGeneratedSlotChunkAtomicPlan(input),undefined,JSON.stringify(input));
});

test("SA-058 time collision checks use both canonical index keys without ANALYZE",()=>{
  const {db,add}=setup();
  try{
    db.exec("CREATE INDEX slots_event_idx ON slots(event_id,start_time)");
    // Populate both event scopes, including every occupied status. Do not
    // ANALYZE: the bounded request must not depend on planner statistics.
    db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<4096)
      INSERT INTO slots(id,event_id,start_time,sort_order,status)
      SELECT 'existing-'||n,'ev',n,n,CASE n%3 WHEN 0 THEN 'available' WHEN 1 THEN 'reserved' ELSE 'submitted' END FROM seq`);
    db.exec(`INSERT INTO slots(id,event_id,start_time,sort_order,status)
      VALUES ('foreign-time','foreign',9000,9000,'submitted')`);
    const rows=materialize("time",3).map((row,i)=>({...row,start_time:9000+i}));
    const plan=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode:"time",rows});
    const q=dialect.sqlToQuery(plan.preMutationAssertions[0]);
    assert.equal(q.params.length,3);
    const details=db.prepare("EXPLAIN QUERY PLAN "+q.sql).all(...q.params).map(row=>row.detail);
    assert.ok(details.some(detail=>/slots_event_idx \(event_id=\? AND start_time=\?\)/.test(detail)),details.join("\n"));
    assert.equal(execute(db,plan),3,"foreign-event collision must not block our insert");
    assert.equal(count(db),4100);
    // Recheck the original same-batch guard for each status at a late key.
    for(const [i,status] of ["available","reserved","submitted"].entries()){
      const candidate={...materialize("time",1)[0],id:"candidate-"+i,start_time:10000+i};
      add({...candidate,id:"phantom-"+i,status,sort_order:99999+i});
      const blocked=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode:"time",rows:[candidate]});
      assert.throws(()=>execute(db,blocked),/malformed JSON|invalid-generated-slot-collision/i);
      assert.equal(read(db,candidate.id),undefined);
      assert.equal(read(db,"phantom-"+i).status,status);
    }
  }finally{db.close();}
});

test("SA-058 count collision checks materialize the bounded candidate set once",()=>{
  const {db,add}=setup();
  try{
    db.exec("CREATE INDEX slots_event_idx ON slots(event_id,start_time)");
    db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<4096)
      INSERT INTO slots(id,event_id,start_time,sort_order,status)
      SELECT 'existing-'||n,'ev',n,n,CASE n%3 WHEN 0 THEN 'available' WHEN 1 THEN 'reserved' ELSE 'submitted' END FROM seq`);
    db.exec("INSERT INTO slots(id,event_id,sort_order,status) VALUES ('other','foreign',9000,'submitted'),('nullable','ev',NULL,'available'),('legacy','ev','unknown','reserved')");
    const rows=materialize("count",3).map((row,i)=>({...row,sort_order:9000+i,slot_label:"No."+(9000+i)}));
    const plan=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode:"count",rows});
    const q=dialect.sqlToQuery(plan.preMutationAssertions[0]);
    assert.equal(q.params.length,3);
    assert.deepEqual(q.params.slice(0,2),["ev","$.sort_order"]);
    assert.deepEqual(JSON.parse(q.params[2]),rows);
    assert.match(q.sql,/s\.sort_order IN \(SELECT json_extract/);
    const details=db.prepare("EXPLAIN QUERY PLAN "+q.sql).all(...q.params).map(row=>row.detail);
    assert.ok(details.some(detail=>/LIST SUBQUERY/i.test(detail)),details.join("\n"));
    const before=count(db);
    assert.equal(execute(db,plan),3,"foreign order and nullable legacy rows are not collisions");
    assert.equal(count(db),before+3);
    for(const [i,status] of ["available","reserved","submitted"].entries()){
      const candidate={...materialize("count",1)[0],id:"late-candidate-"+i,sort_order:10000+i};
      const blocked=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode:"count",rows:[candidate]});
      add({...candidate,id:"late-occupied-"+i,status});
      const beforeRetry=count(db);
      assert.throws(()=>execute(db,blocked),/malformed JSON|invalid-generated-slot-collision/i);
      assert.equal(count(db),beforeRetry);
      assert.equal(read(db,candidate.id),undefined);
      assert.equal(read(db,"late-occupied-"+i).status,status);
    }
  }finally{db.close();}
});

test("SA-058: CURRENT conditional INSERT and chunk assertion agree on mixed legacy collision receipts",()=>{
  // Reduced SQLite CURRENT oracle: reproduce the legacy per-row
  // INSERT ... SELECT ... WHERE NOT EXISTS arms, including its omitted
  // reserved_x_id_snapshot column and exact changed-row rollback.
  const currentCols=cols.filter(key=>key!=="reserved_x_id_snapshot");
  const currentInsert=(db,mode,rows)=>{
    const key=mode==="time"?"start_time":"sort_order";
    const arm="SELECT "+currentCols.map(()=>"?").join(",")+
      " WHERE NOT EXISTS (SELECT 1 FROM slots WHERE event_id = ? AND "+key+" = ?)";
    const statement="INSERT INTO slots ("+currentCols.join(",")+") "+
      rows.map(()=>arm).join(" UNION ALL ");
    const params=rows.flatMap(row=>[...currentCols.map(col=>row[col]),row.event_id,row[key]]);
    db.exec("BEGIN");
    try{
      const changes=db.prepare(statement).run(...params).changes;
      if(changes!==rows.length)throw Error("exact_changes_mismatch");
      db.exec("COMMIT");
      return changes;
    }catch(error){db.exec("ROLLBACK");throw error;}
  };
  const snapshot=db=>db.prepare("SELECT * FROM slots ORDER BY id").all();
  let schedules=0;
  for(const mode of ["time","count"])for(const n of [1,2,3]){
    const key=mode==="time"?"start_time":"sort_order";
    const other=mode==="time"?"sort_order":"start_time";
    const rows=materialize(mode,n).map((row,i)=>({
      ...row,id:"candidate-"+i,
      start_time:mode==="time"?-300+i*300:null,
      sort_order:mode==="time"?i:9999+i,
      slot_label:mode==="time"?null:"No."+(9999+i),
    }));
    for(let pos=0;pos<n;pos++)for(const status of ["available","reserved","submitted","legacy"]){
      for(const scenario of ["same-key","foreign-key","same-pk","foreign-pk",
        "other-dimension","null-key","numeric-text","fraction","legacy-text","negative-control"]){
        const occupied={...rows[pos],id:"existing",status,updated_at:200,version:2};
        switch(scenario){
          case "foreign-key":occupied.event_id="foreign";break;
          case "same-pk":case "foreign-pk":
            occupied.id=rows[pos].id;occupied[key]=987654321;
            if(scenario==="foreign-pk")occupied.event_id="foreign";
            break;
          case "other-dimension":occupied[key]=987654321;occupied[other]=rows[pos][other];break;
          case "null-key":occupied[key]=null;break;
          case "numeric-text":occupied[key]="  "+rows[pos][key]+"  ";break;
          case "fraction":occupied[key]=rows[pos][key]+0.5;break;
          case "legacy-text":occupied[key]="legacy";break;
          case "negative-control":occupied[key]=987654321;break;
        }
        const blocked=["same-key","same-pk","foreign-pk","numeric-text"].includes(scenario);
        const reference=setup([occupied]).db;
        const target=setup([occupied]).db;
        try{
          for(const db of [reference,target])db.exec("CREATE INDEX slots_event_idx ON slots(event_id,start_time)");
          const before=snapshot(reference);
          assert.deepEqual(snapshot(target),before);
          const plan=buildGeneratedSlotChunkAtomicPlan({eventId:"ev",mode,rows});
          const info=JSON.stringify({mode,n,pos,status,scenario});
          if(blocked){
            assert.throws(()=>currentInsert(reference,mode,rows),undefined,info);
            assert.throws(()=>execute(target,plan),undefined,info);
            assert.deepEqual(snapshot(reference),before,info);
            assert.deepEqual(snapshot(target),before,info);
          }else{
            assert.equal(currentInsert(reference,mode,rows),n,info);
            assert.equal(execute(target,plan),n,info);
            for(const row of rows)for(const col of cols){
              assert.equal(read(reference,row.id)[col],row[col],info);
              assert.equal(read(target,row.id)[col],row[col],info);
            }
          }
          assert.deepEqual(snapshot(target),snapshot(reference),info);
          schedules++;
        }finally{reference.close();target.close();}
      }
    }
  }
  assert.equal(schedules,480);
});


test("SA-058 D1 SQL remains bounded, prepared and helper is not imported directly in index",async()=>{
  const p=buildGeneratedSlotChunkAtomicPlan({
    eventId:"ev",mode:"count",rows:materialize("count",3),
  });
  const queries=[...p.preMutationAssertions,p.mutationStatement].map(q=>dialect.sqlToQuery(q));
  assert.ok(queries.every(q=>q.params.length<=4));
  assert.match(queries[0].sql,/json_each\(\?\)/);
  assert.match(queries[1].sql,/INSERT INTO slots/i);
  assert.match(queries[1].sql,/json_each\(\?\)/);
  const {readFile}=await import("node:fs/promises");
  const index=await readFile(new URL("../src/routes/manage/index.ts",import.meta.url),"utf8");
  assert.doesNotMatch(index,/slotGeneratedChunkMutation/);
});
