import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SLOT_BATCH_RELEASE_SNAPSHOT_SQL, selectBatchReservedReleaseSnapshot } from "../src/routes/manage/slotWriteGroupSnapshot.ts";
import { SLOT_BATCH_WRITE_SNAPSHOT_SQL, parseSlotRows } from "../src/routes/manage/slotWriteScopedRead.ts";

const cols=["id","event_id","reserved_by_user_id","x_user_id","reserved_x_id_snapshot",
  "display_name","slot_label","start_time","sort_order","reservation_group_id",
  "video_id","status","updated_at","version"];
function row(id,{group=null,owner="u1",event="e1",status="reserved"}={}) {
  return {id,event_id:event,reserved_by_user_id:owner,x_user_id:owner,
    reserved_x_id_snapshot:owner,display_name:"Name",slot_label:null,
    start_time:null,sort_order:0,reservation_group_id:group,video_id:null,
    status,updated_at:100,version:1};
}
function setup(rows) {
  const db=new DatabaseSync(":memory:");
  db.exec([
    "CREATE TABLE events(id TEXT PRIMARY KEY);",
    "CREATE TABLE event_staff(event_id TEXT,x_user_id TEXT,permission_preset TEXT,custom_permission_keys_json TEXT);",
    "CREATE TABLE x_user_account_links(auth_user_id TEXT,x_user_id TEXT);",
    "CREATE TABLE x_users(id TEXT,approval_status TEXT);",
    "CREATE TABLE system_settings (id TEXT PRIMARY KEY,operation_mode TEXT,disabled_features_json TEXT,",
    "cost_guard_exception_until INTEGER,cost_guard_exception_features_json TEXT);",
    "INSERT INTO system_settings (id,operation_mode) VALUES ('default','normal');",
    "CREATE TABLE slots(id TEXT PRIMARY KEY,event_id TEXT,reserved_by_user_id TEXT,x_user_id TEXT,",
    "reserved_x_id_snapshot TEXT,display_name TEXT,slot_label TEXT,start_time INTEGER,",
    "sort_order INTEGER,reservation_group_id TEXT,video_id TEXT,status TEXT,updated_at INTEGER,version INTEGER);",
    "INSERT INTO events(id) VALUES ('e1'),('e2');",
  ].join(" "));
  const insert=db.prepare("INSERT INTO slots VALUES ("+cols.map(()=>"?").join(",")+")");
  for(const item of rows) insert.run(...cols.map(k=>item[k]));
  return db;
}
const read=(db,ids,eventId="e1")=>db.prepare(SLOT_BATCH_RELEASE_SNAPSHOT_SQL).get(
  eventId,eventId,"staff",eventId,JSON.stringify(ids),
  eventId,eventId,JSON.stringify(ids));
const plan=(db,ids,eventId="e1")=>selectBatchReservedReleaseSnapshot(eventId,ids,read(db,ids,eventId));
test("SA-063 U02c-2a: snapshot SQL columns match SA-062/064 audited snapshot",()=>{
  const names=sql=>Array.from(sql.matchAll(/'([^']+)', s\."([^"]+)"/g),m=>m[1]+":"+m[2]).sort();
  const canonical=names(SLOT_BATCH_WRITE_SNAPSHOT_SQL);
  assert.equal(canonical.length,14);
  assert.deepEqual(names(SLOT_BATCH_RELEASE_SNAPSHOT_SQL),[...canonical,...canonical].sort());
});
test("MIG-0656: reject incomplete or malformed fourteen-column audit receipts before selection", () => {
  const anchor = row("a", { group: "g" });
  const sibling = row("b", { group: "g" });
  const nullable = ["reserved_by_user_id", "x_user_id", "reserved_x_id_snapshot",
    "display_name", "slot_label", "reservation_group_id", "video_id"];
  const malformed = [
    ...cols.map(key => { const value = { ...anchor }; delete value[key]; return value; }),
    ...nullable.flatMap(key => [0, true, [], {}].map(value => ({ ...anchor, [key]: value }))),
    ...["id", "event_id", "status", ...nullable].flatMap(key =>
      ["\ud800", "\udc00", "A\ud800B", "\ud83d\ude00\udc00"].map(value => ({ ...anchor, [key]: value }))),
    ...["start_time", "sort_order", "updated_at", "version"].flatMap(key =>
      ["1", 1.5, Number.MAX_SAFE_INTEGER + 1, true, []].map(value => ({ ...anchor, [key]: value }))),
    ...["updated_at", "version", "status", "id", "event_id"].map(key => ({ ...anchor, [key]: null })),
    { ...anchor, version: -1 }, { ...anchor, extra: "not in projection" },
    { ...anchor, id: "" }, { ...anchor, event_id: "" }, [], null,
  ];
  for (const value of malformed) {
    const raw = JSON.stringify([value]);
    assert.throws(() => parseSlotRows(raw), /slot_label_invalid_snapshot/);
    assert.throws(() => selectBatchReservedReleaseSnapshot("e1", ["a"], {
      slots_json: JSON.stringify([anchor]), grouped_slots_json: raw,
    }), /slot_release_invalid_group_snapshot/);
  }
  for (const raw of ["null", "{}", "not-json", JSON.stringify([anchor, anchor, anchor, anchor])]) {
    assert.throws(() => parseSlotRows(raw));
  }
  assert.deepEqual(parseSlotRows("[]"), []);
  assert.deepEqual(parseSlotRows(null), []);
  const legacy = { ...anchor, status: "legacy_status", sort_order: -2, start_time: -1,
    display_name: " 名前 ", reservation_group_id: " g\u3000", slot_label: "" };
  assert.deepEqual(parseSlotRows(JSON.stringify([legacy])), [legacy]);
  const nullableOrder = { ...legacy, sort_order: null };
  assert.deepEqual(parseSlotRows(JSON.stringify([nullableOrder])), [nullableOrder]);
  const lossless = { ...anchor, display_name: "名前😀\u0000\ufffd",
    slot_label: "e\u0301", reserved_x_id_snapshot: " \u3000" };
  assert.deepEqual(parseSlotRows(JSON.stringify([lossless])), [lossless]);
  const valid = selectBatchReservedReleaseSnapshot("e1", ["a"], {
    slots_json: JSON.stringify([anchor]), grouped_slots_json: JSON.stringify([anchor, sibling]),
  });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.rows, [anchor, sibling]);
});

test("SA-063: overlapping projections of one SELECT must agree on every audit field", () => {
  const anchor = { ...row("a", { group: "g\u3000" }), sort_order: null,
    display_name: "旧\u0000😀", slot_label: "", start_time: -1 };
  const sibling = row("b", { group: "g\u3000" });
  const conflict = { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  const select = (selected, grouped) => selectBatchReservedReleaseSnapshot("e1", ["a"], {
    slots_json: JSON.stringify([selected]), grouped_slots_json: JSON.stringify(grouped),
  });
  // Property order is not part of the row's identity.
  const reordered = Object.fromEntries(Object.entries(anchor).reverse());
  assert.deepEqual(select(anchor, [sibling, reordered]), { ok: true, rows: [reordered, sibling] });
  for (const [key, value] of [
    ["reserved_x_id_snapshot", null], ["display_name", "旧\u0000X"],
    ["slot_label", null], ["start_time", null], ["sort_order", 0],
    ["video_id", "different-video"], ["updated_at", 101],
  ]) {
    const altered = { ...anchor, [key]: value };
    assert.deepEqual(select(anchor, [altered, sibling]), conflict, key);
    assert.deepEqual(select(altered, [anchor, sibling]), conflict, key + " reverse");
  }
  // Even a conflicting copy that the raw-group filter would drop is not
  // a valid receipt from the same SELECT.
  assert.deepEqual(select(anchor, [anchor, sibling, { ...anchor, reservation_group_id: "other" }]), conflict);
  const solo = { ...anchor, reservation_group_id: "\u3000" };
  assert.deepEqual(select(solo, []), { ok: true, rows: [solo] });
  assert.deepEqual(select(solo, [{ ...solo, reservation_group_id: "other" }]), conflict);
  // Preserve the existing group-size/eligibility error precedence.
  const over = [anchor, sibling, row("c", { group: "g\u3000" }), row("d", { group: "g\u3000" })];
  assert.match(select(anchor, over).message, /3 件以内/);
});

test("SA-063 U02c-2a: one read expands raw whitespace-preserved group",()=>{
  const db=setup([row("a",{group:"g  "}),row("b",{group:"g  "}),row("solo")]);
  try{
    const r=read(db,["a"]);
    assert.equal(r.exists_id,"e1");
    assert.equal(JSON.parse(r.cost_guard_json).operation_mode,"normal");
    assert.equal(JSON.parse(r.slots_json).length,1);
    assert.equal(JSON.parse(r.grouped_slots_json).length,2);
    const v=selectBatchReservedReleaseSnapshot("e1",["a"],r);
    assert.equal(v.ok,true);
    if(v.ok)assert.deepEqual(v.rows.map(x=>x.id).sort(),["a","b"]);
  }finally{db.close();}
});
test("SA-063 U02c-2a: >3-member group is rejected by four-row sentinel",()=>{
  const db=setup(["a","b","c","d","e"].map(id=>row(id,{group:"g"})));
  try{
    const r=read(db,["a"]);
    assert.equal(JSON.parse(r.grouped_slots_json).length,4);
    assert.equal(selectBatchReservedReleaseSnapshot("e1",["a"],r).ok,false);
  }finally{db.close();}
});
test("SA-063 U02c-2a: JS whitespace-only groups cannot displace real group at LIMIT 4",()=>{
  // SQLite's default trim() misses Unicode whitespace that JS trim() removes.
  // These are solo reservation IDs under CURRENT, and do not count as group members.
  for(const blank of ["   ","\u00a0\u2003","\u2028\u3000","\ufeff","\t\n\r"]){
    const db=setup([
      row("solo",{group:blank}),
      ...["blank1","blank2","blank3","blank4","blank5"].map(id=>row(id,{group:blank})),
      row("group1",{group:"real"}),
      row("group2",{group:"real"}),
    ]);
    try{
      const r=read(db,["solo","group1"]);
      // A bounded four-row query must not be saturated by blank solo siblings.
      assert.deepEqual(JSON.parse(r.grouped_slots_json).map(x=>x.id).sort(),
        ["group1","group2"],JSON.stringify(blank));
      const selection=selectBatchReservedReleaseSnapshot("e1",["solo","group1"],r);
      assert.equal(selection.ok,true,JSON.stringify(blank));
      if(selection.ok)assert.deepEqual(selection.rows.map(x=>x.id).sort(),
        ["group1","group2","solo"],JSON.stringify(blank));
    }finally{db.close();}
  }
});
test("SA-063: SQL blank-key exclusion matches every BMP ECMAScript String.trim whitespace",()=>{
  const blanks=[];
  for(let cp=0;cp<=0xffff;cp++){
    const ch=String.fromCharCode(cp);
    if(ch.trim()==="")blanks.push(ch);
  }
  assert.equal(blanks.length,25,"JavaScript trim whitespace baseline changed; review SQL code-point set");
  for(const blank of blanks){
    const db=setup([
      row("solo",{group:blank}),
      ...["b1","b2","b3","b4","b5"].map(id=>row(id,{group:blank})),
      row("group1",{group:"live\u3000"}),
      row("group2",{group:"live\u3000"}),
    ]);
    try{
      const r=read(db,["solo","group1"]);
      assert.deepEqual(JSON.parse(r.grouped_slots_json).map(x=>x.id).sort(),
        ["group1","group2"],"unexpected group query member for U+"+blank.codePointAt(0).toString(16));
      const selected=selectBatchReservedReleaseSnapshot("e1",["solo","group1"],r);
      assert.equal(selected.ok,true,"U+"+blank.codePointAt(0).toString(16));
      if(selected.ok)assert.deepEqual(selected.rows.map(x=>x.id).sort(),
        ["group1","group2","solo"]);
    }finally{db.close();}
  }
});
test("SA-063: non-trimmable Unicode controls remain raw group identities",()=>{
  // These are not JavaScript trim whitespace. Treating them as solo would
  // silently drop another member of a real reservation group.
  for(const raw of ["\u0085","\u180e","\u200b"]){
    assert.notEqual(raw.trim(),"");
    const db=setup([row("a",{group:raw}),row("b",{group:raw})]);
    try{
      const result=plan(db,["a"]);
      assert.equal(result.ok,true,"U+"+raw.codePointAt(0).toString(16));
      if(result.ok)assert.deepEqual(result.rows.map(x=>x.id).sort(),["a","b"]);
    }finally{db.close();}
  }
});
test("SA-063 U02c-2a: mixed owners or nonreserved group member rejected",()=>{
  for(const b of [row("b",{group:"g",owner:"u2"}),row("b",{group:"g",status:"submitted"})]){
    const db=setup([row("a",{group:"g"}),b]);
    try{assert.equal(plan(db,["a"]).ok,false);}finally{db.close();}
  }
});
test("SA-063 U02c-2a: Unicode whitespace-only group is solo",()=>{
  const db=setup([row("a",{group:"\u2003"}),row("b",{group:"\u2003"})]);
  try{
    const p=plan(db,["a"]);
    assert.equal(p.ok,true);
    if(p.ok)assert.deepEqual(p.rows.map(x=>x.id),["a"]);
  }finally{db.close();}
});
test("SA-063 U02c-2a: cross-event group member excluded",()=>{
  const db=setup([row("a",{group:"g"}),row("b",{group:"g",event:"e2"})]);
  try{
    const r=read(db,["a"]);
    assert.equal(JSON.parse(r.grouped_slots_json).length,1);
    const p=selectBatchReservedReleaseSnapshot("e1",["a"],r);
    assert.equal(p.ok,true);
    if(p.ok)assert.deepEqual(p.rows.map(x=>x.id),["a"]);
    assert.equal(plan(db,["b"]).ok,false);
  }finally{db.close();}
});
test("SA-063 U02c-2a: missing/nonreserved selections refuse release",()=>{
  const db=setup([row("a"),row("b",{status:"available"})]);
  try{
    for(const ids of [["missing"],["a","missing"],["b"]])
      assert.equal(plan(db,ids).ok,false);
    assert.equal(plan(db,["a"]).ok,true);
  }finally{db.close();}
});

test("SA-063: dense indexed event uses primary-key lookup for DISTINCT group anchors", () => {
  const a = row("anchor-a", { group: " raw " });
  const b = row("anchor-b", { group: " raw " });
  const c = row("anchor-c", { group: "other" });
  const blank = row("solo", { group: "\u3000" });
  const noise = Array.from({ length: 2000 }, (_, i) => row("noise-" + i, { group: "noise-" + i }));
  const foreign = Array.from({ length: 2000 }, (_, i) =>
    row("foreign-" + i, { group: " raw ", event: "e2" }));
  const db = setup([a, b, c, blank, ...noise, ...foreign,
    row("different-raw", { group: "raw" }), row("blank-peer", { group: "\u3000" })]);
  try {
    db.exec("CREATE INDEX slots_event_idx ON slots(event_id, start_time); " +
      "CREATE INDEX slots_reservation_group_idx ON slots(reservation_group_id)");
    const ids = ["anchor-b", "anchor-a"];
    const args = ["e1", "e1", "staff", "e1", JSON.stringify(ids), "e1", "e1", JSON.stringify(ids)];
    const details = db.prepare("EXPLAIN QUERY PLAN " + SLOT_BATCH_RELEASE_SNAPSHOT_SQL)
      .all(...args).map(r => r.detail);
    assert.ok(details.some(detail => /SEARCH picked USING (?:COVERING )?INDEX .*\(id=\?\)/.test(detail)),
      details.join("\n"));
    // Two selected anchors of the same raw key must not duplicate the group.
    const selected = read(db, ids);
    assert.deepEqual(JSON.parse(selected.slots_json).sort((x,y) => x.id.localeCompare(y.id)), [a,b]);
    assert.deepEqual(JSON.parse(selected.grouped_slots_json).sort((x,y) => x.id.localeCompare(y.id)), [a,b]);
    const multi = plan(db, ["anchor-b", "anchor-c"]);
    assert.equal(multi.ok, true);
    assert.deepEqual(multi.rows.map(r => r.id).sort(), [a.id,b.id,c.id]);
    const solo = plan(db, ["solo", "anchor-a"]);
    assert.equal(solo.ok, true);
    assert.deepEqual(solo.rows.map(r => r.id).sort(), [a.id,b.id,blank.id]);
    assert.equal(plan(db, ["anchor-a", "foreign-0"]).ok, false);
    assert.equal(plan(db, ["anchor-a", "missing"]).ok, false);
    db.exec("UPDATE slots SET reservation_group_id=' raw ', status='available' WHERE id='noise-0'");
    assert.equal(plan(db, ["anchor-a"]).ok, false, "nonreserved sibling must reject");
    db.exec("UPDATE slots SET reservation_group_id=' raw ' WHERE id='noise-1'");
    assert.equal(JSON.parse(read(db, ["anchor-a"]).grouped_slots_json).length, 4);
    assert.match(plan(db, ["anchor-a"]).message, /3 件以内/);
  } finally { db.close(); }
});
