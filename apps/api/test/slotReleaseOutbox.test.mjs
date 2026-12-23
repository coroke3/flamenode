// MIG-0656 U02c-2b: SA-063 outbox SQL has no external pre-read or wake.
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { buildSlotBatchAtomicPlan } from "../src/routes/manage/slotWriteMutations.ts";
import {
  buildSlotReleaseOutboxStatements, slotReleaseNotificationPayload,
} from "../src/routes/manage/slotReleaseOutbox.ts";

const dialect = new SQLiteSyncDialect();
const row=(id, group=null, owner="u1", props={})=>({
  id, event_id:"ev-1", reserved_by_user_id:owner, x_user_id:"x1",
  reserved_x_id_snapshot:"x1", status:"reserved", version:3, updated_at:100,
  reservation_group_id:group, ...props,
});
function setup(){
  const db=new DatabaseSync(":memory:");
  db.exec([
    'CREATE TABLE "user"(id TEXT PRIMARY KEY, is_notification_enabled INTEGER);',
    "INSERT INTO \"user\" VALUES ('u1',1),('u2',0);",
    "CREATE TABLE notification_outbox(",
    "id TEXT PRIMARY KEY,recipient_user_id TEXT,type TEXT,payload_json TEXT,",
    "delivery_route TEXT,correlation_id TEXT,status TEXT,attempt_count INTEGER,",
    "processing_started_at INTEGER,lease_token TEXT,lease_expires_at INTEGER,",
    "next_attempt_at INTEGER,last_error TEXT,processed_at INTEGER,event_id TEXT,",
    "dedupe_key TEXT,created_at INTEGER);",
    "CREATE UNIQUE INDEX active_dedupe ON notification_outbox(dedupe_key)",
    "WHERE dedupe_key IS NOT NULL AND status IN ('pending','processing','sent');",
    "CREATE TABLE slots(id TEXT PRIMARY KEY,event_id TEXT,status TEXT,version INTEGER,",
    "updated_at INTEGER,reserved_x_id_snapshot TEXT,reserved_by_user_id TEXT,",
    "x_user_id TEXT,reservation_group_id TEXT,display_name TEXT,video_id TEXT,",
    "slot_label TEXT,start_time INTEGER,sort_order INTEGER);",
  ].join(" "));
  return db;
}
const opts=(rows)=>({
  eventId:"ev-1",rows,siteOrigin:"https://flamenode.example",createdAt:123,
  makeId:(()=>{let n=0;return()=> "notif-"+(++n);})(),
});
function run(db,query){
  const compiled=dialect.sqlToQuery(query);
  assert.ok(compiled.params.length<=100,"D1 bind cap");
  return db.prepare(compiled.sql).run(...compiled.params).changes;
}
test("SA-063 U02c-2b: grouped slots create one DM with CURRENT dedupe and payload",()=>{
  const db=setup();
  try{
    const value=buildSlotReleaseOutboxStatements(opts([row("a","g  "),row("b","g  ")]));
    assert.equal(value.statements.length,1);
    assert.deepEqual(value.dedupeKeys,["slot_force_released:ev-1:a:g:3"]);
    assert.equal(run(db,value.statements[0]),1);
    const inserted=db.prepare("SELECT * FROM notification_outbox").get();
    assert.equal(inserted.recipient_user_id,"u1");
    assert.equal(inserted.type,"slot_force_released");
    assert.equal(inserted.delivery_route,"dm");
    const payload=JSON.parse(inserted.payload_json);
    assert.equal(payload.url,"https://flamenode.example/event/ev-1");
    assert.match(payload.content,/予約枠 2 件/);
    assert.match(payload.content,/予約グループ: g/);
  } finally {db.close();}
});
test("SA-063 U02c-2b: CURRENT groups raw IDs with identical trimmed keys into one notification",()=>{
  const db=setup();
  try{
    const value=buildSlotReleaseOutboxStatements(opts([
      row("a","g  "),row("b","g"),
    ]));
    assert.equal(value.statements.length,1);
    assert.deepEqual(value.dedupeKeys,["slot_force_released:ev-1:a:g:3"]);
    assert.equal(run(db,value.statements[0]),1);
    const payload=JSON.parse(db.prepare("SELECT payload_json FROM notification_outbox").get().payload_json);
    assert.match(payload.content,/対象枠数: 2/);
  }finally{db.close();}
});
test("SA-063 U02c-2b: two solo reservations create separate dedupe keys",()=>{
  const db=setup();
  try{
    const value=buildSlotReleaseOutboxStatements(opts([row("a"),row("b")]));
    assert.equal(value.statements.length,2);
    assert.equal(new Set(value.dedupeKeys).size,2);
    for(const sql of value.statements)assert.equal(run(db,sql),1);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_outbox").get().n,2);
  } finally{db.close();}
});
test("SA-063 U02c-2b: opted-out or absent recipient produces no outbox",()=>{
  const db=setup();
  try{
    for(const owner of ["u2","missing"]){
      const value=buildSlotReleaseOutboxStatements(opts([row("a",null,owner)]));
      assert.equal(value.statements.length,1);
      assert.equal(run(db,value.statements[0]),0);
    }
    assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_outbox").get().n,0);
  } finally {db.close();}
});
test("SA-063 U02c-2b: active dedupe refuses, failed status permits later event retry",()=>{
  const db=setup();
  try{
    const first=buildSlotReleaseOutboxStatements(opts([row("a")]));
    assert.equal(run(db,first.statements[0]),1);
    const second=buildSlotReleaseOutboxStatements({
      ...opts([row("a")]),makeId:()=>"second-id",
    });
    assert.equal(run(db,second.statements[0]),0);
    db.prepare("UPDATE notification_outbox SET status='failed'").run();
    assert.equal(run(db,second.statements[0]),1);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_outbox").get().n,2);
  }finally{db.close();}
});
test("SA-063 U02c-2b: invalid origin or mixed owners fails closed",()=>{
  for(const siteOrigin of ["javascript:alert(1)","https://flamenode.example/path"]){
    assert.throws(()=>buildSlotReleaseOutboxStatements({
      ...opts([row("a")]),siteOrigin,
    }),/slot_release_notification_origin_invalid/);
  }
  assert.throws(()=>buildSlotReleaseOutboxStatements(opts([
    row("a","g","u1"),row("b","g","u2"),
  ])),/slot_release_notification_mixed_owners/);
});
test("SA-063 U02c-2b: notification and CAS rollback if strict audit fails",()=>{
  const db=setup();
  try{
    db.prepare("INSERT INTO slots (id,event_id,status,version,updated_at,reserved_x_id_snapshot,reserved_by_user_id,x_user_id,reservation_group_id,display_name,video_id,slot_label,start_time,sort_order) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      "a","ev-1","reserved",3,100,"x1","u1","x1",null,"Alice",null,"Keep label",1234,0);
    // The strict audited CAS now requires all fourteen persisted fields,
    // including nullable values. Use the actual full row, not the outbox's
    // narrower notification-subject fixture.
    const original={...db.prepare("SELECT * FROM slots WHERE id='a'").get()};
    assert.equal(Object.keys(original).length,14);
    assert.throws(()=>buildSlotBatchAtomicPlan({
      kind:"release-reserved",eventId:"ev-1",rows:[row("a")],updatedAt:200,
    }),/slot_batch_mutation_invalid_snapshot/);
    assert.deepEqual({...db.prepare("SELECT * FROM slots WHERE id='a'").get()},original);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_outbox").get().n,0);
    const plan=buildSlotBatchAtomicPlan({
      kind:"release-reserved",eventId:"ev-1",rows:[original],updatedAt:200,
    });
    assert.equal(plan.expectedMutationChanges,1);
    const outbox=buildSlotReleaseOutboxStatements(opts([original]));
    let reachedAuditFailure=false;
    let observedError=null;
    db.exec("BEGIN");
    try{
      for(const assertion of plan.preMutationAssertions){
        const compiled=dialect.sqlToQuery(assertion);
        db.prepare(compiled.sql).get(...compiled.params);
      }
      assert.equal(run(db,plan.mutationStatement),plan.expectedMutationChanges);
      assert.equal(run(db,outbox.statements[0]),1);
      assert.deepEqual({...db.prepare("SELECT * FROM slots WHERE id='a'").get()},{
        ...original,status:"available",reserved_by_user_id:null,x_user_id:null,
        reserved_x_id_snapshot:null,display_name:null,reservation_group_id:null,
        video_id:null,updated_at:200,version:4,
      });
      assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_outbox").get().n,1);
      reachedAuditFailure=true;
      db.prepare("INSERT INTO audit_logs_missing VALUES (1)").run();
      db.exec("COMMIT");
    }catch(error){
      observedError=error;
      db.exec("ROLLBACK");
    }
    assert.equal(reachedAuditFailure,true,"precondition, CAS and outbox must succeed before audit fails");
    assert.match(String(observedError),/no such table: audit_logs_missing/);
    assert.deepEqual({...db.prepare("SELECT * FROM slots WHERE id='a'").get()},original,
      "strict audit failure must restore every persisted field");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM notification_outbox").get().n,0);
  }finally{db.close();}
});
test("SA-063 U02c-2b: payload uses only configured public origin",()=>{
  const payload=slotReleaseNotificationPayload("ev-1",["a","b"],null,"https://flamenode.example");
  assert.equal(payload.event_id,"ev-1");
  assert.equal(payload.url,"https://flamenode.example/event/ev-1");
  assert.match(payload.content,/対象枠数: 2/);
  assert.match(payload.content,/イベントページを開く\nhttps:\/\/flamenode.example\/event\/ev-1/);
});

test("MIG-0656 U04u: legacy group IDs are escaped in Discord display, but raw dedupe stays stable",()=>{
  const raw="legacy@everyone<@123456789>";
  const expected="legacy@\u200beveryone\\<@\u200b123456789\\>";
  const db=setup();
  try{
    const out=buildSlotReleaseOutboxStatements(opts([row("a",raw),row("b",raw)]));
    assert.deepEqual(out.dedupeKeys,["slot_force_released:ev-1:a:"+raw+":3"]);
    assert.equal(out.statements.length,1);
    assert.equal(run(db,out.statements[0]),1);
    const payload=JSON.parse(db.prepare("SELECT payload_json FROM notification_outbox").get().payload_json);
    assert.ok(payload.content.includes("予約グループ: "+expected));
    assert.equal(payload.content.includes(raw),false,"must not emit a mention-capable ID");
    assert.equal(payload.event_id,"ev-1");
    assert.equal(payload.url,"https://flamenode.example/event/ev-1");
  }finally{db.close();}
});

test("MIG-0656 target release DM mirrors CURRENT bounded, control-safe group display", () => {
  const raw="id\t@everyone\u202e" + "x".repeat(260) + "😀";
  const payload=slotReleaseNotificationPayload("ev-1",["a"],raw,"https://flamenode.example");
  assert.ok(payload.content.includes("予約グループ: id @\u200beveryone "), "control and Discord mention safe");
  assert.ok(!payload.content.includes("\u202e"), "no bidirectional spoofing markers");
  assert.ok(!payload.content.includes("\t"), "no embedded tab");
  assert.ok(!payload.content.includes(raw), "do not show raw malicious group ID");
  assert.ok(payload.content.includes("…"), "overlong display should be visibly truncated");
  assert.ok(payload.content.length<2000, "Discord content must remain bounded");
  const exact=slotReleaseNotificationPayload("ev-1",["a"],"x".repeat(254)+"😀","https://flamenode.example");
  assert.ok(exact.content.includes("x".repeat(254)+"😀"), "whole emoji at limit preserved");
  assert.ok(!exact.content.includes("x".repeat(254)+"😀…"), "exact length not truncated");
  const db=setup();
  try {
    const out=buildSlotReleaseOutboxStatements(opts([row("a",raw)]));
    assert.deepEqual(out.dedupeKeys,["slot_force_released:ev-1:a:"+raw.trim()+":3"],
      "raw legacy group ID must remain in dedupe identity");
  } finally { db.close(); }
});

test("MIG-0656: CURRENT #660 malformed legacy UTF-16 rendering parity (予約グループ)", () => {
  const cases = [
    ["x".repeat(255) + "\ud83d" + "tail", "x".repeat(255) + "…"],
    ["x".repeat(255) + "\ud83d", "x".repeat(255) + "…"],
    ["x".repeat(255) + "\ude00", "x".repeat(255) + "�"],
    ["x".repeat(255) + "\ude00" + "tail", "x".repeat(255) + "�…"],
    ["prefix\ud83dsuffix", "prefix�suffix"],
    ["prefix\ude00suffix", "prefix�suffix"],
    ["prefix😀suffix", "prefix😀suffix"],
    ["x".repeat(254) + "😀" + "tail", "x".repeat(254) + "😀…"],
  ];
  for (const [raw, expected] of cases) {
    const payload = slotReleaseNotificationPayload("ev-1", ["a"], raw, "https://flamenode.example");
    assert.ok(payload.content.includes("予約グループ: " + expected), "display-only normalization");
    assert.doesNotMatch(payload.content,
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    assert.equal(payload.event_id, "ev-1");
  }
});

test("MIG-0656: trimmed legacy notification groups reject mixed subjects in every order before planning SQL", () => {
  for (const [ownerA, ownerB, xA, xB] of [
    [null, "u1", "x1", "x1"], ["", "u1", "x1", "x1"],
    [null, null, "x1", "x2"], ["", "", "x1", null],
    [null, "", null, null], ["u1", "u2", "x1", "x1"],
    ["u1", "u1", "x1", "x2"],
  ]) {
    const a = row("a", "g ", ownerA, { x_user_id: xA });
    const b = row("b", "g", ownerB, { x_user_id: xB });
    for (const mixed of [[a,b], [b,a]]) {
      for (const rows of [mixed, [row("unrelated"), ...mixed]]) {
        let ids = 0;
        assert.throws(() => buildSlotReleaseOutboxStatements({
          ...opts(rows), makeId: () => "id-" + (++ids),
        }), /slot_release_notification_mixed_owners/);
        assert.equal(ids, 0, "validate all subjects before constructing notification plans");
      }
    }
  }
  for (const owner of [null, ""]) {
    for (const x of [null, "x1"]) {
      const rows = [row("a", "g ", owner, { x_user_id: x }),
        row("b", "g", owner, { x_user_id: x })];
      assert.deepEqual(buildSlotReleaseOutboxStatements(opts(rows)),
        { statements: [], dedupeKeys: [] });
    }
  }
  const db = setup();
  try {
    const valid = buildSlotReleaseOutboxStatements(opts([row("a", "g "), row("b", "g")]));
    assert.deepEqual(valid.dedupeKeys, ["slot_force_released:ev-1:a:g:3"]);
    assert.equal(run(db, valid.statements[0]), 1);
    const stored = db.prepare("SELECT recipient_user_id,payload_json FROM notification_outbox").get();
    assert.equal(stored.recipient_user_id, "u1");
    assert.match(JSON.parse(stored.payload_json).content, /対象枠数: 2/);
  } finally { db.close(); }
});

test("MIG-0656: DM payload matches CURRENT buildSlotForceReleasedNotification byte-for-byte", async () => {
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z]+$/i.test(specifier) &&
        context.parentURL?.includes("/src/lib/notifications/")
      ) {
        return nextResolve(`${specifier}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
  const prevOrigin = process.env.NEXT_PUBLIC_SITE_URL;
  process.env.NEXT_PUBLIC_SITE_URL = "https://flamenode.example";
  try {
    const { buildSlotForceReleasedNotification } = await import(
      "../../../src/lib/notifications/templates/slot.ts"
    );
    const invisible = [
      "\u00ad", "\u034f", "\u115f", "\u1160", "\u180e",
      "\u200b", "\u200c", "\u200d", "\u2060",
      "\u206a", "\u206b", "\u206c", "\u206d", "\u206e", "\u206f", "\ufeff",
    ];
    const groupCases = [
      null,
      "sgrp_safe-123",
      "group-👩‍💻-👨‍👩‍👧-❤️‍🔥-👩🏽‍💻-1",
      "group-✈️-1",
      "group\u200d@everyone",
      "legacy" + invisible.join("") + "@everyone",
      "legacy\n■ 偽の管理通知\r\n@everyone\u2028<@123>\u2029end",
      "x".repeat(255) + "\ud83d" + "tail",
      "x".repeat(255) + "\ude00",
      "x".repeat(254) + "😀" + "tail",
    ];
    for (const ids of [["a"], ["a", "b"]]) {
      for (const groupId of groupCases) {
        const target = slotReleaseNotificationPayload(
          "ev-1", ids, groupId, "https://flamenode.example",
        );
        const current = buildSlotForceReleasedNotification({
          eventId: "ev-1",
          slotIds: ids,
          reservationGroupId: groupId,
        });
        assert.deepEqual(target, current, `mismatch for ids=${ids.length} group=${JSON.stringify(groupId)}`);
      }
    }
    const zwj = slotReleaseNotificationPayload(
      "ev-1", ["a"], "group-👩‍💻-👨‍👩‍👧-❤️‍🔥-👩🏽‍💻-1", "https://flamenode.example",
    );
    assert.ok(zwj.content.includes("予約グループ: group-👩‍💻-👨‍👩‍👧-❤️‍🔥-👩🏽‍💻-1"));
    assert.ok(zwj.content.includes("【FlameNode】予約枠が解放されました\n\n運営操作により、イベント「イベント」の 予約枠 1 件"));
    assert.ok(zwj.content.includes("■ 状況\n\n対象枠数: 1"));
    assert.ok(zwj.content.includes("■ 次に行うこと\n\n再度参加する場合は"));
    const spoofed = slotReleaseNotificationPayload(
      "ev-1", ["a"], "group\u200d@everyone", "https://flamenode.example",
    );
    assert.ok(spoofed.content.includes("予約グループ: group @\u200beveryone"));
    assert.ok(!spoofed.content.includes("group\u200d"));
  } finally {
    if (prevOrigin === undefined) delete process.env.NEXT_PUBLIC_SITE_URL;
    else process.env.NEXT_PUBLIC_SITE_URL = prevOrigin;
    hook.deregister();
  }
});
