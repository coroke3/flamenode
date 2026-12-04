import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { createSqlite, insert } from "../../../apps/api/test/support/personalHarness.mjs";
import * as schema from "@flamenode/db/schema";
import { buildFreeVideoSoftwareInsertPlan } from "../src/video/freeVideoSoftwareInsertPlan.ts";
import { buildFreeVideoSoftwareInsertPlan as exportedSoftwarePlan } from "@flamenode/server-core/video/unslottedEventPlans";
import { MAX_ATOMIC_VIDEO_SOFTWARES } from "@flamenode/domain/video/atomicLimits";
import { D1_MAX_BIND_PARAMETERS } from "../src/audit/mutateBudget.ts";

test("MIG-0651 software: public server-core entry preserves exact plan implementation", () => {
  assert.strictEqual(exportedSoftwarePlan, buildFreeVideoSoftwareInsertPlan);
});

const NOW = 1770000000;
function liveDb(sqlite, stats) {
  const db = drizzle(async (query, values, method) => {
    stats.reads += 1;
    stats.lastSql = query;
    stats.lastValues = values;
    const rows = sqlite.prepare(query).all(...values);
    return { rows: method === "all" || method === "values"
      ? rows.map((row) => Object.values(row)) : rows };
  }, { schema });
  // db.run(sql) is not an eager D1 read: the returned assertion is prepared
  // and must be executed by the future single audited batch.
  return {
    select: (...args) => db.select(...args),
    insert: (...args) => db.insert(...args),
    run(expr) { return { sqlExpr: expr }; },
  };
}
const dialect = new SQLiteSyncDialect();
function compiled(statement) {
  return "sqlExpr" in statement
    ? dialect.sqlToQuery(statement.sqlExpr) : statement.toSQL();
}
function executeGuard(sqlite, plan) {
  assert.equal(plan.expectedChanges[0], null, "first statement must be policy CAS");
  const q = compiled(plan.statements[0]);
  assert.ok(q.params.length <= D1_MAX_BIND_PARAMETERS);
  const result = sqlite.prepare(q.sql).get(...q.params);
  assert.equal(Object.values(result)[0], 1, "current software selection matches preflight");
}

test("MIG-0651 software: empty input has no read/write; >4 labels fail before D1", async () => {
  const noDb = {
    select() { throw Error("no D1 reads allowed"); },
    insert() { throw Error("no D1 inserts allowed"); },
  };
  const empty = await buildFreeVideoSoftwareInsertPlan(noDb, {
    videoId: "v", actorUserId: "u", raw: null, now: NOW,
  });
  assert.deepEqual(empty, { statements: [], expectedChanges: [], audits: [] });
  assert.equal(MAX_ATOMIC_VIDEO_SOFTWARES, 4);
  await assert.rejects(() => buildFreeVideoSoftwareInsertPlan(noDb, {
    videoId: "v", actorUserId: "u", raw: "a,b,c,d,e", now: NOW,
  }), /video_software_atomic_limit_exceeded/);
  await assert.rejects(() => buildFreeVideoSoftwareInsertPlan(noDb, {
    videoId: "", actorUserId: "u", raw: "a", now: NOW,
  }), /free_video_software_arguments_invalid/);
});

test("MIG-0651 software: migrated SQLite resolves active alias before catalog name and audits only actual 3 links", async () => {
  const sqlite = createSqlite();
  try {
    insert(sqlite, "software_catalog", {
      id: "sw_blender", name: "Blender", normalized_name: "blender",
      is_active: 1, is_verified: 1, usage_count: 0, created_at: NOW, updated_at: NOW,
    });
    insert(sqlite, "software_catalog", {
      id: "sw_ae", name: "After Effects", normalized_name: "after effects",
      is_active: 1, is_verified: 0, usage_count: 0, created_at: NOW, updated_at: NOW,
    });
    insert(sqlite, "software_aliases", {
      software_id: "sw_blender", alias: "B3D", normalized_alias: "b3d",
    });
    // One submitted value matches both a direct name and a different alias.
    // CURRENT's alias-first rule must keep using sw_blender.
    insert(sqlite, "software_catalog", {
      id: "sw_b3d_shadow", name: "B3D", normalized_name: "b3d",
      is_active: 1, is_verified: 1, usage_count: 0, created_at: NOW, updated_at: NOW,
    });
    insert(sqlite, "videos", {
      id: "v-software", submitted_by_user_id: "u", creator_display_name: "Example",
      title: "Example", youtube_video_id: "dQw4w9WgXcQ", visibility_status: "public",
    });
    const stats = { reads: 0 };
    const db = liveDb(sqlite, stats);
    const plan = await buildFreeVideoSoftwareInsertPlan(db, {
      videoId: "v-software", actorUserId: "u",
      raw: "B3D, Blender, After Effects, New Tool", now: NOW,
    });
    assert.equal(stats.reads, 1, "alias and direct names resolve in one bounded JOIN read");
    const planner = sqlite.prepare("EXPLAIN QUERY PLAN " + stats.lastSql)
      .all(...stats.lastValues).map(row => row.detail);
    assert.ok(planner.some(detail => detail.includes("software_catalog_norm_uniq")),
      "name search must use the existing normalized catalog index");
    assert.ok(planner.some(detail => detail.includes("software_aliases_global_alias_uniq")),
      "alias search must use the existing normalized alias index");
    assert.ok(!planner.some(detail => detail.startsWith("SCAN software_catalog")),
      "the one-query optimization must NOT scan every catalog row");
    assert.deepEqual(plan.expectedChanges, [null, 1, 3], "CAS, one new catalog, three unique links");
    assert.deepEqual(plan.audits.map((a) => [a.table_name, a.operation, a.strict]), [
      ["software_catalog", "CREATE", true],
      ["video_softwares", "CREATE", true],
      ["video_softwares", "CREATE", true],
      ["video_softwares", "CREATE", true],
    ]);
    assert.equal(new Set(plan.audits.map((a) => a.target_id)).size, 4);
    assert.ok(plan.audits.every((a) => a.actor_user_id === "u"));
    sqlite.exec("BEGIN");
    try {
      for (const [i, stmt] of plan.statements.entries()) {
        const q = compiled(stmt);
        assert.ok(q.params.length <= D1_MAX_BIND_PARAMETERS);
        if (plan.expectedChanges[i] === null) {
          const result = sqlite.prepare(q.sql).get(...q.params);
          assert.equal(Object.values(result)[0], 1);
        } else {
          const result = sqlite.prepare(q.sql).run(...q.params);
          assert.equal(Number(result.changes), plan.expectedChanges[i]);
        }
      }
      sqlite.exec("COMMIT");
    } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
    const rows = sqlite.prepare(
      "SELECT c.normalized_name AS name, vs.raw_label AS raw, vs.software_id AS id " +
      "FROM video_softwares AS vs JOIN software_catalog AS c ON c.id=vs.software_id " +
      "WHERE vs.video_id=? ORDER BY vs.raw_label",
    ).all("v-software");
    assert.deepEqual(rows.map((r) => r.raw), ["After Effects", "B3D", "New Tool"]);
    assert.deepEqual(rows.map((r) => r.id), ["sw_ae", "sw_blender",
      plan.audits[0].target_id]);
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS count FROM software_catalog WHERE normalized_name='new tool'",
    ).get().count, 1);
  } finally { sqlite.close(); }
});

test("MIG-0651 software: inactive alias target is ignored by one-query lookup", async () => {
  const sqlite = createSqlite();
  try {
    insert(sqlite, "software_catalog", {
      id: "sw_inactive", name: "Retired Studio", normalized_name: "retired studio",
      is_active: 0, usage_count: 0, created_at: NOW, updated_at: NOW,
    });
    insert(sqlite, "software_aliases", {
      software_id: "sw_inactive", alias: "Fresh Alias", normalized_alias: "freshalias",
    });
    const stats = { reads: 0 };
    const plan = await buildFreeVideoSoftwareInsertPlan(liveDb(sqlite, stats), {
      videoId: "v-new", actorUserId: "u", raw: "Fresh Alias", now: NOW,
    });
    assert.equal(stats.reads, 1, "inactive alias must not trigger a follow-up query");
    assert.deepEqual(plan.expectedChanges, [null, 1, 1],
      "unknown active software name creates its own catalog row");
    assert.equal(plan.audits[0].after.normalized_name, "fresh alias");
    assert.notEqual(plan.audits[1].after.software_id, "sw_inactive");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM video_softwares").get().n, 0,
      "pure builder must not write anything");
  } finally { sqlite.close(); }
});

test("MIG-0651 software: in-batch CAS prevents alias retarget after bounded pre-read", async () => {
  const sqlite = createSqlite();
  try {
    for (const id of ["original", "other"]) {
      insert(sqlite, "software_catalog", {
        id, name: id, normalized_name: id, is_active: 1, is_verified: 0,
        usage_count: 0, created_at: NOW, updated_at: NOW,
      });
    }
    insert(sqlite, "software_aliases", {
      software_id: "original", alias: "Best Editor", normalized_alias: "besteditor",
    });
    const stats = { reads: 0 };
    const plan = await buildFreeVideoSoftwareInsertPlan(liveDb(sqlite, stats), {
      videoId: "v", actorUserId: "u", raw: "Best Editor", now: NOW,
    });
    assert.equal(stats.reads, 1);
    assert.deepEqual(plan.expectedChanges, [null, 1]);
    assert.equal(plan.audits[0].after.software_id, "original");
    executeGuard(sqlite, plan);
    sqlite.prepare("UPDATE software_aliases SET software_id='other' WHERE normalized_alias='besteditor'").run();
    assert.throws(() => executeGuard(sqlite, plan), /malformed JSON/,
      "stale pre-read must not link to original after alias retarget");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM video_softwares").get().n, 0);
  } finally { sqlite.close(); }
});

test("MIG-0651 software: in-batch CAS rejects active catalog deactivation and fresh-name arrival", async () => {
  const sqlite = createSqlite();
  try {
    insert(sqlite, "software_catalog", {
      id: "old", name: "Old", normalized_name: "old", is_active: 1,
      usage_count: 0, created_at: NOW, updated_at: NOW,
    });
    const stats = { reads: 0 };
    const db = liveDb(sqlite, stats);
    const oldPlan = await buildFreeVideoSoftwareInsertPlan(db, {
      videoId: "v", actorUserId: "u", raw: "Old", now: NOW,
    });
    assert.deepEqual(oldPlan.expectedChanges, [null, 1]);
    executeGuard(sqlite, oldPlan);
    sqlite.prepare("UPDATE software_catalog SET is_active=0 WHERE id='old'").run();
    assert.throws(() => executeGuard(sqlite, oldPlan), /malformed JSON/,
      "deactivated catalog cannot be silently used from stale snapshot");

    const freshPlan = await buildFreeVideoSoftwareInsertPlan(db, {
      videoId: "v", actorUserId: "u", raw: "Fresh", now: NOW,
    });
    assert.deepEqual(freshPlan.expectedChanges, [null, 1, 1]);
    executeGuard(sqlite, freshPlan);
    insert(sqlite, "software_catalog", {
      id: "racer", name: "Fresh", normalized_name: "fresh", is_active: 1,
      usage_count: 0, created_at: NOW, updated_at: NOW,
    });
    assert.throws(() => executeGuard(sqlite, freshPlan), /malformed JSON/,
      "fresh direct catalog name must not invalidate a pending CREATE audit");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM video_softwares").get().n, 0);
  } finally { sqlite.close(); }
});

test("MIG-0651 software: unique catalog collision fails whole SQLite transaction", async () => {
  const sqlite = createSqlite();
  try {
    const stats = { reads: 0 };
    const db = liveDb(sqlite, stats);
    const plan = await buildFreeVideoSoftwareInsertPlan(db, {
      videoId: "v-new", actorUserId: "u", raw: "Collision Tool", now: NOW,
    });
    assert.deepEqual(plan.expectedChanges, [null, 1, 1]);
    insert(sqlite, "software_catalog", {
      id: "sw-racer", name: "Collision Tool", normalized_name: "collision tool",
      is_active: 1, is_verified: 0, usage_count: 0, created_at: NOW, updated_at: NOW,
    });
    sqlite.exec("BEGIN");
    insert(sqlite, "videos", {
      id: "v-new", submitted_by_user_id: "u", creator_display_name: "Example",
      title: "Example", youtube_video_id: "dQw4w9WgXcQ", visibility_status: "public",
    });
    assert.throws(() => {
      for (const stmt of plan.statements) {
        const q = compiled(stmt);
        if ("sqlExpr" in stmt) sqlite.prepare(q.sql).get(...q.params);
        else sqlite.prepare(q.sql).run(...q.params);
      }
    }, /malformed JSON|UNIQUE|constraint/i,
    "new catalog name collision must fail the entire write batch");
    sqlite.exec("ROLLBACK");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM videos").get().n, 0);
    assert.deepEqual(sqlite.prepare("SELECT id FROM software_catalog").all().map((r) => r.id),
      ["sw-racer"], "the pre-existing racing catalog remains but uncommitted rows disappear");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM video_softwares").get().n, 0);
  } finally { sqlite.close(); }
});

test("MIG-0651 software: bounded lookup receipt cannot silently replace alias or catalog identity", async () => {
  const row=(softwareId,normalizedName,normalizedAlias=null)=>({softwareId,normalizedName,normalizedAlias});
  const direct=[..."abcd"].map(name=>row("direct-"+name,name));
  const aliases=[..."abcd"].map(name=>row("alias-"+name,"other-"+name,name));
  const cases=[
    [[],true], [direct,true], [aliases,true], [[...direct,...aliases],true],
    [[row("one","legacy name","a"),row("one","legacy name","b")],true],
    [[row("one","","a")],true], // legacy alias target name need not be normalized anew
    [[row("one","b","a")],true],
    [[row("one","a"),row("two","b","a")],true],
    [[row("one","a","a"),row("one","a","b")],true],
    [null,false], [{length:0},false], ["",false], [new Set(),false],
    [[...direct,...aliases,row("extra","x","a")],false],
    [[row("one","other")],false], [[row("one","a","foreign")],false],
    [[row("one","a","")],false], [[row("one","a",1)],false],
    [[row("","a")],false], [[row(" ","a")],false], [[row(1,"a")],false],
    [[row("one",null,"a")],false], [[row("one",1,"a")],false],
    [[row("one","a"),row("one","a")],false],
    [[row("one","a","a"),row("one","a","a")],false],
    [[row("one","a","a"),row("two","b","a")],false],
    [[row("one","a","a"),row("one","b","b")],false],
    [[row("one","a","a"),row("two","a","b")],false],
    [[row("one","a"),row("one","a","a")],false],
    [[row("one","a","a"),row("one","a")],false],
    [[{softwareId:"one",normalizedName:"a"}],false],
    [[Object.create(row("one","a"))],false],
    [[null],false], [[["one","a",null]],false],
    [Array(1),false],
  ];
  let hooks=0;
  const getterRow={...row("one","a")};
  Object.defineProperty(getterRow,"softwareId",{get(){hooks++;return "one"}});
  cases.push([[getterRow],false]);
  const getterSlot=[];
  Object.defineProperty(getterSlot,"0",{get(){hooks++;return row("one","a")}});
  cases.push([getterSlot,false]);
  const customIterator=[row("one","a")];
  customIterator[Symbol.iterator]=()=>{hooks++;throw Error("iterator")};
  cases.push([customIterator,true]);
  const args={videoId:"v",actorUserId:"u",raw:"A,B,C,D",now:NOW};
  for(const [receipt,valid] of cases){
    const stats={reads:0,prepares:0};
    let selects=0;
    const db={
      select(){
        const outer=++selects===1;
        const q={from:()=>q,leftJoin:()=>q,where:()=>{
          if(!outer)return {subquery:true};
          stats.reads++;return receipt;
        }};
        return q;
      },
      run(expr){stats.prepares++;return {sqlExpr:expr}},
      insert(table){return {values:values=>{stats.prepares++;return {table,values}}}},
    };
    if(valid){
      const plan=await buildFreeVideoSoftwareInsertPlan(db,args);
      assert.equal(plan.expectedChanges[0],null);
      assert.equal(stats.prepares,plan.statements.length);
      assert.ok(plan.audits.every(a=>a.strict&&a.actor_user_id==="u"));
      if(receipt===cases[3][0]){
        assert.deepEqual(plan.audits.map(a=>a.after.software_id),["alias-a","alias-b","alias-c","alias-d"]);
        assert.deepEqual(plan.expectedChanges,[null,4]);
      }
      if(receipt===cases[4][0]){
        const links=plan.audits.filter(a=>a.table_name==="video_softwares");
        assert.equal(links[0].after.software_id,"one");
        assert.equal(links.filter(a=>a.after.software_id==="one").length,1);
      }
    }else{
      await assert.rejects(()=>buildFreeVideoSoftwareInsertPlan(db,args),/free_video_software_lookup_receipt_invalid/);
      assert.equal(stats.prepares,0,"invalid receipt must stop before any statement preparation");
    }
    assert.equal(stats.reads,1);
  }
  assert.equal(hooks,0);
});

test("MIG-0651 software: CAS rechecks even later aliases collapsed into the first link", async () => {
  const labels = ["One", "Two", "Three"];
  const permutations = labels.flatMap(first =>
    labels.filter(second => second !== first).map(second =>
      [first, second, labels.find(third => third !== first && third !== second)]));
  for (const ordered of permutations) {
    const sqlite = createSqlite();
    try {
      for (const [id, name, active] of [
        ["original", "studio", 1], ["other", "other", 1], ["inactive", "inactive", 0],
        ...labels.map(label => ["shadow-" + label, label.toLowerCase(), 1]),
      ]) {
        insert(sqlite, "software_catalog", {
          id, name, normalized_name: name, is_active: active,
          is_verified: 0, usage_count: 0, created_at: NOW, updated_at: NOW,
        });
      }
      for (const label of labels) {
        insert(sqlite, "software_aliases", {
          software_id: "original", alias: label, normalized_alias: label.toLowerCase(),
        });
      }
      const stats = { reads: 0 };
      const plan = await buildFreeVideoSoftwareInsertPlan(liveDb(sqlite, stats), {
        videoId: "v", actorUserId: "u", raw: ordered.join(","), now: NOW,
      });
      assert.equal(stats.reads, 1);
      assert.deepEqual(plan.expectedChanges, [null, 1]);
      assert.equal(plan.audits.length, 1);
      assert.equal(plan.audits[0].after.raw_label, ordered[0]);
      assert.equal(plan.audits[0].after.software_id, "original");
      executeGuard(sqlite, plan);
      for (const label of ordered.slice(1)) {
        for (const mode of ["retarget", "delete", "inactive"]) {
          sqlite.exec("SAVEPOINT alias_change");
          try {
            if (mode === "delete") {
              sqlite.prepare("DELETE FROM software_aliases WHERE normalized_alias=?")
                .run(label.toLowerCase());
            } else {
              sqlite.prepare("UPDATE software_aliases SET software_id=? WHERE normalized_alias=?")
                .run(mode === "retarget" ? "other" : "inactive", label.toLowerCase());
            }
            assert.equal(sqlite.prepare("SELECT software_id FROM software_aliases WHERE normalized_alias=?")
              .get(ordered[0].toLowerCase()).software_id, "original");
            assert.throws(() => executeGuard(sqlite, plan), /malformed JSON/);
            assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM video_softwares").get().n, 0);
          } finally {
            sqlite.exec("ROLLBACK TO alias_change");
            sqlite.exec("RELEASE alias_change");
          }
          executeGuard(sqlite, plan);
        }
      }
      assert.equal(stats.reads, 1, "CAS checks do not cause additional pre-reads");
    } finally { sqlite.close(); }
  }
});

test("MIG-0651 software: alias collapse keeps first raw label, complete selection guard and ordered CREATE audits", async () => {
  const videoId = "video:投稿";
  const actorUserId = "actor-1";
  const inputs = [
    { label: "Studio Alpha", key: "studioalpha", name: "studio alpha", id: "catalog:α" },
    { label: "A-1", key: "a-1", name: "a-1", id: "catalog:α" },
    { label: "A-2", key: "a-2", name: "a-2", id: "catalog:α" },
    { label: "Café", key: "café", name: "café", id: "catalog:β" },
  ];
  const receipt = [
    { softwareId: "catalog:α", normalizedName: "studio alpha", normalizedAlias: "a-1" },
    { softwareId: "catalog:α", normalizedName: "studio alpha", normalizedAlias: "a-2" },
    { softwareId: "shadow", normalizedName: "a-1", normalizedAlias: null },
    { softwareId: "catalog:β", normalizedName: "café", normalizedAlias: null },
  ].map(Object.freeze);
  function permutations(rows) {
    if (!rows.length) return [[]];
    return rows.flatMap((row, i) =>
      permutations(rows.filter((_, j) => i !== j)).map(rest => [row, ...rest]));
  }
  for (const ordered of permutations(inputs)) {
    const expectedLinks = [];
    for (const input of ordered) {
      if (!expectedLinks.some(row => row.software_id === input.id)) {
        expectedLinks.push({ video_id: videoId, software_id: input.id, raw_label: input.label });
      }
    }
    const expectedGuard = ordered.map(({ key, name, id }) => ({ aliasKey: key, name, targetId: id }));
    for (const returned of [receipt, [...receipt].reverse(), [...receipt.slice(1), receipt[0]]]) {
      const stats = { reads: 0, selects: 0, prepared: [] };
      const db = {
        select() {
          const outer = ++stats.selects === 1;
          const q = { from: () => q, leftJoin: () => q, where: () => {
            if (!outer) return { subquery: true };
            stats.reads++;
            return Object.freeze([...returned]);
          } };
          return q;
        },
        run(sqlExpr) { const stmt = { sqlExpr }; stats.prepared.push(stmt); return stmt; },
        insert(table) { return { values(values) {
          const stmt = { table, values }; stats.prepared.push(stmt); return stmt;
        } }; },
      };
      const plan = await buildFreeVideoSoftwareInsertPlan(db, {
        videoId, actorUserId, raw: ordered.map(row => row.label).join(","), now: NOW,
      });
      assert.equal(stats.reads, 1);
      assert.deepEqual(plan.expectedChanges, [null, 2]);
      assert.deepEqual(plan.statements, stats.prepared);
      assert.equal(stats.prepared.length, 2);
      assert.equal(stats.prepared[1].table, schema.videoSoftwares);
      assert.deepEqual(stats.prepared[1].values, expectedLinks);
      const guard = compiled(plan.statements[0]);
      assert.equal(guard.params.length, 1);
      assert.deepEqual(JSON.parse(guard.params[0]), expectedGuard,
        "every distinct submitted key participates in transaction-time validation, including collapsed links");
      assert.deepEqual(plan.audits, expectedLinks.map(row => ({
        table_name: "video_softwares",
        target_id: [row.video_id, row.software_id].map(encodeURIComponent).join(":"),
        operation: "CREATE", before: null, after: { ...row }, actor_user_id: actorUserId,
        context: "video-save:software", retention_class: "normal", strict: true,
      })));
    }
  }
});
