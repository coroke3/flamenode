// MIG-0656 U02c-5b: SA-060 single-release atomic plan SQL regressions.
// Offline node:sqlite only. The parent Hono route is intentionally UNMOUNTED.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { buildSlotSingleReleaseAtomicPlan } from "../src/routes/manage/slotSingleReleaseMutation.ts";

const dialect = new SQLiteSyncDialect();
const columns = [
  "id", "event_id", "status", "reserved_by_user_id", "x_user_id",
  "reserved_x_id_snapshot", "display_name", "slot_label", "start_time",
  "sort_order", "reservation_group_id", "video_id", "updated_at", "version",
];
const makeRow = (id, override = {}) => ({
  id, event_id: "ev", status: "reserved",
  reserved_by_user_id: "recipient", x_user_id: "x",
  reserved_x_id_snapshot: "x", display_name: "Name",
  slot_label: "Keep", start_time: 123, sort_order: 1,
  reservation_group_id: "group", video_id: null,
  updated_at: 100, version: 1, ...override,
});
const makeGroup = (n, override = {}) =>
  Array.from({ length: n }, (_, i) => makeRow("slot-" + i, override));
function setup(rows) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE slots (" +
    columns.map(key => key === "id" ? key + " TEXT PRIMARY KEY" :
      ["start_time","sort_order","updated_at","version"].includes(key)
        ? key + " INTEGER" : key + " TEXT").join(", ") + ")");
  const insert = db.prepare("INSERT INTO slots VALUES (" + columns.map(() => "?").join(",") + ")");
  for (const row of rows) insert.run(...columns.map(key => row[key]));
  return db;
}
const compile = value => dialect.sqlToQuery(value);
function assertValid(db, plan) {
  for (const statement of plan.preMutationAssertions) {
    const query = compile(statement);
    assert.equal(db.prepare(query.sql).get(...query.params)[Object.keys(
      db.prepare(query.sql).get(...query.params))[0]], 1);
  }
}
function runMutation(db, plan) {
  const query = compile(plan.mutationStatement);
  return db.prepare(query.sql).run(...query.params).changes;
}
const read = (db, id) => db.prepare("SELECT * FROM slots WHERE id=?").get(id);
function atomicTransaction(db, plan) {
  db.exec("BEGIN");
  try {
    assertValid(db, plan);
    const changes = runMutation(db, plan);
    if (changes !== plan.expectedMutationChanges) throw Error("changed_row_count_mismatch");
    db.exec("COMMIT");
    return changes;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

test("SA-060: exactly 20 group members release via one CAS DML", () => {
  const rows = makeGroup(20);
  const db = setup([...rows, makeRow("outside", { event_id: "other" })]);
  try {
    const plan = buildSlotSingleReleaseAtomicPlan({ eventId: "ev", rows, updatedAt: 200 });
    assert.equal(plan.expectedMutationChanges, 20);
    assert.equal(plan.preMutationAssertions.length, 1);
    assert.equal(atomicTransaction(db, plan), 20);
    for (const row of rows) {
      const actual = read(db, row.id);
      assert.equal(actual.status, "available");
      assert.equal(actual.version, 2);
      assert.equal(actual.updated_at, 200);
      assert.equal(actual.slot_label, "Keep");
      for (const key of ["reserved_by_user_id", "x_user_id",
        "reserved_x_id_snapshot", "display_name", "reservation_group_id", "video_id"]) {
        assert.equal(actual[key], null, row.id + ":" + key);
      }
    }
    assert.equal(read(db, "outside").status, "reserved");
  } finally { db.close(); }
});

test("SA-060: new 21st group member is caught INSIDE the same transaction", () => {
  const selected = makeGroup(20);
  const db = setup([...selected, makeRow("phantom")]);
  try {
    const plan = buildSlotSingleReleaseAtomicPlan({ eventId: "ev", rows: selected, updatedAt: 200 });
    assert.throws(() => atomicTransaction(db, plan), /malformed JSON/i);
    for (const row of selected) assert.equal(read(db, row.id).status, "reserved");
    assert.equal(read(db, "phantom").status, "reserved");
  } finally { db.close(); }
});

test("SA-060: stale version, updated_at, status, owner and raw group reject all writes", () => {
  for (const changes of [
    { version: 2 }, { updated_at: 101 }, { status: "submitted" },
    { reserved_by_user_id: "else" }, { x_user_id: "other" },
    { reserved_x_id_snapshot: "changed" }, { reservation_group_id: "different" },
  ]) {
    const rows = makeGroup(2);
    const db = setup(rows);
    try {
      db.prepare("UPDATE slots SET " + Object.keys(changes)[0] + "=? WHERE id='slot-1'")
        .run(Object.values(changes)[0]);
      const plan = buildSlotSingleReleaseAtomicPlan({ eventId: "ev", rows, updatedAt: 200 });
      assert.throws(() => atomicTransaction(db, plan), /malformed JSON/i, JSON.stringify(changes));
      assert.equal(read(db, "slot-0").status, "reserved");
    } finally { db.close(); }
  }
});

test("SA-060: same-revision drift of the remaining audit fields rejects the entire release", () => {
  const cases = [
    ["display_name", null, "Changed"],
    ["display_name", "氏名\u0000旧😀", "氏名\u0000新😀"],
    ["slot_label", "Keep", null],
    ["slot_label", "枠\u0000旧😀", "枠\u0000新😀"],
    ["start_time", null, 124],
    ["start_time", 123, null],
    ["sort_order", 1, 2],
    ["video_id", null, "video-2"],
    ["video_id", "video-1", null],
  ];
  for (const size of [1, 20]) {
    for (const [field, initial, changed] of cases) {
      const rows = makeGroup(size);
      const last = rows[rows.length - 1];
      last[field] = initial;
      const db = setup([...rows, makeRow("outside", { event_id: "other" })]);
      try {
        const plan = buildSlotSingleReleaseAtomicPlan({ eventId: "ev", rows, updatedAt: 200 });
        const pre = compile(plan.preMutationAssertions[0]);
        assert.ok(pre.params.length <= 6);
        assert.equal(plan.preMutationAssertions.length, 1);
        // Check the unchanged original image before simulating another writer.
        assertValid(db, plan);
        db.prepare("UPDATE slots SET " + field + "=? WHERE id=?").run(changed, last.id);
        const before = db.prepare("SELECT * FROM slots ORDER BY id").all();
        assert.throws(() => atomicTransaction(db, plan), /malformed JSON/i, field);
        assert.deepEqual(db.prepare("SELECT * FROM slots ORDER BY id").all(), before);
        // Restore the before-image; an identical full snapshot still commits.
        db.prepare("UPDATE slots SET " + field + "=? WHERE id=?").run(initial, last.id);
        assert.equal(atomicTransaction(db, plan), size);
        assert.equal(read(db, "outside").status, "reserved");
      } finally { db.close(); }
    }
  }
  for (const invalid of [
    { display_name: 0 }, { slot_label: undefined }, { video_id: false },
    { start_time: "123" }, { start_time: NaN }, { sort_order: 1.5 },
  ]) {
    assert.throws(() => buildSlotSingleReleaseAtomicPlan({
      eventId: "ev", rows: [makeRow("slot", invalid)], updatedAt: 200,
    }), /slot_single_release_invalid_snapshot/);
  }
});

test("SA-060: raw group ids differ; Unicode-blank IDs are solo", () => {
  const grouped = [makeRow("a", { reservation_group_id: "g  " }),
    makeRow("b", { reservation_group_id: "g  " })];
  const blank = makeRow("blank", { reservation_group_id: "\u3000" });
  const db = setup([...grouped, makeRow("other", { reservation_group_id: "g" }),
    blank, makeRow("blank2", { reservation_group_id: "\u3000" })]);
  try {
    assert.equal(atomicTransaction(db, buildSlotSingleReleaseAtomicPlan({
      eventId: "ev", rows: grouped, updatedAt: 200,
    })), 2);
    assert.equal(read(db, "other").status, "reserved");
    assert.equal(atomicTransaction(db, buildSlotSingleReleaseAtomicPlan({
      eventId: "ev", rows: [blank], updatedAt: 201,
    })), 1);
    assert.equal(read(db, "blank2").status, "reserved");
  } finally { db.close(); }
});

test("SA-060: mixed reservation inputs, duplicates and >20 snapshots fail before SQL", () => {
  const a = makeRow("a");
  for (const rows of [
    [], makeGroup(21), [a,a], [a,makeRow("b", { reserved_by_user_id: "other" })],
    [a,makeRow("b", { x_user_id: "other" })],
    [a,makeRow("b", { reservation_group_id: "another" })],
    [a,makeRow("b", { status: "submitted" })],
    [makeRow("a", { version: NaN })], [makeRow("a", { updated_at: 2.1 })],
    [makeRow("a", { event_id: "foreign" })],
    [makeRow("solo", { reservation_group_id: null }), makeRow("second", { reservation_group_id: null })],
  ]) assert.throws(() => buildSlotSingleReleaseAtomicPlan({
    eventId: "ev", rows, updatedAt: 200,
  }));
  assert.throws(() => buildSlotSingleReleaseAtomicPlan({
    eventId: "ev", rows: [a], updatedAt: NaN,
  }));
});

test("SA-060: no blind partial updates after CAS change even without group", () => {
  const rows = [makeRow("solo", { reservation_group_id: null })];
  const db = setup(rows);
  try {
    const plan = buildSlotSingleReleaseAtomicPlan({ eventId: "ev", rows, updatedAt: 200 });
    db.prepare("UPDATE slots SET version=version+1 WHERE id='solo'").run();
    assert.throws(() => atomicTransaction(db, plan), /malformed JSON/i);
    assert.equal(read(db, "solo").status, "reserved");
  } finally { db.close(); }
});

test("SA-060: query plans remain bounded and do not mount a write route", async () => {
  const plan = buildSlotSingleReleaseAtomicPlan({
    eventId: "ev", rows: makeGroup(20), updatedAt: 200,
  });
  const pre = compile(plan.preMutationAssertions[0]);
  const dml = compile(plan.mutationStatement);
  assert.ok(pre.params.length <= 6);
  assert.ok(dml.params.length <= 4);
  assert.match(pre.sql.trim(), /^WITH expected AS/);
  assert.match(dml.sql.trim(), /^UPDATE slots SET/);
  const { readFile } = await import("node:fs/promises");
  const index = await readFile(new URL("../src/routes/manage/index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(index, /slotSingleReleaseMutation/);
});

test("SA-060: reserved group release requires a safe successor on every row", () => {
  for (const size of [1, 20]) {
    for (const version of [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
      const rows = makeGroup(size);
      rows[rows.length - 1].version = version;
      const db = setup(rows);
      try {
        const before = db.prepare("SELECT * FROM slots ORDER BY id").all();
        const input = { eventId: "ev", rows, updatedAt: 200 };
        if (version === Number.MAX_SAFE_INTEGER) {
          assert.throws(() => buildSlotSingleReleaseAtomicPlan(input), /slot_single_release_invalid_snapshot/);
          assert.deepEqual(db.prepare("SELECT * FROM slots ORDER BY id").all(), before);
        } else {
          assert.equal(atomicTransaction(db, buildSlotSingleReleaseAtomicPlan(input)), size);
          for (const row of rows) assert.equal(read(db, row.id).version, row.version + 1);
        }
      } finally { db.close(); }
    }
  }
});

test("SA-060: nullable sort_order is retained and concurrent NULL-to-zero drift rolls back", () => {
  for (const size of [1,20]) {
    for (const drift of [false,true]) {
      const rows = makeGroup(size,{sort_order:null});
      const db = setup(rows);
      try {
        const plan = buildSlotSingleReleaseAtomicPlan({eventId:"ev",rows,updatedAt:200});
        if (drift) {
          db.prepare("UPDATE slots SET sort_order=0 WHERE id=?").run(rows.at(-1).id);
          assert.throws(() => atomicTransaction(db,plan),/malformed JSON/i);
          for (const row of rows) assert.equal(read(db,row.id).status,"reserved");
        } else {
          assert.equal(atomicTransaction(db,plan),size);
          for (const row of rows) {
            assert.equal(read(db,row.id).sort_order,null);
            assert.equal(read(db,row.id).status,"available");
          }
        }
      } finally {db.close();}
    }
  }
});

test("SA-060: selected PK seeks and exact raw-group phantom CAS with dense event rows", () => {
  const rows = makeGroup(20);
  const noise = Array.from({ length: 4096 }, (_, i) =>
    makeRow("noise-" + i, { reservation_group_id: "noise-" + i }));
  const foreign = Array.from({ length: 1024 }, (_, i) =>
    makeRow("foreign-" + i, { event_id: "other" }));
  const db = setup([...rows, ...noise, ...foreign]);
  try {
    db.exec(`
      CREATE INDEX slots_event_idx ON slots(event_id,start_time);
      CREATE INDEX slots_video_idx ON slots(video_id);
      CREATE INDEX slots_reservation_group_idx ON slots(reservation_group_id);
      CREATE INDEX slots_event_x_snapshot_active_group_idx
        ON slots(event_id,reserved_x_id_snapshot,status,reservation_group_id,id)
        WHERE reserved_x_id_snapshot IS NOT NULL AND status IN ('reserved','submitted');
      CREATE INDEX slots_reserved_unbound_by_owner_snapshot_idx
        ON slots(reserved_by_user_id,reserved_x_id_snapshot,event_id,start_time,sort_order,id)
        WHERE status='reserved' AND x_user_id IS NULL;
    `);
    const plan = buildSlotSingleReleaseAtomicPlan({ eventId: "ev", rows, updatedAt: 200 });
    const pre = compile(plan.preMutationAssertions[0]);
    const dml = compile(plan.mutationStatement);
    assert.equal(pre.params.length, 4);
    assert.equal(dml.params.length, 3);
    const explain = query => db.prepare("EXPLAIN QUERY PLAN " + query.sql)
      .all(...query.params).map(row => row.detail).join("\n");
    assert.match(explain(pre), /SEARCH s USING (?:COVERING )?INDEX sqlite_autoindex_slots_1 \(id=\?\)/);
    assert.match(explain(pre), /SEARCH s USING (?:COVERING )?INDEX slots_reservation_group_idx \(reservation_group_id=\?\)/);
    const writePlan = explain(dml);
    assert.match(writePlan, /SEARCH slots USING (?:COVERING )?INDEX sqlite_autoindex_slots_1 \(id=\?\)/);
    assert.match(writePlan, /SEARCH s USING (?:COVERING )?INDEX sqlite_autoindex_slots_1 \(id=\?\)/);
    assertValid(db, plan);
    const insert = db.prepare("INSERT INTO slots VALUES (" + columns.map(() => "?").join(",") + ")");
    for (const status of ["available", "reserved", "submitted"]) {
      for (const id of ["phantom", null]) {
        const row = makeRow(id, { status });
        insert.run(...columns.map(key => row[key]));
        assert.throws(() => atomicTransaction(db, plan), /malformed JSON/i);
        assert.equal(read(db, "slot-0").status, "reserved");
        db.prepare("DELETE FROM slots WHERE id IS ?").run(id);
      }
    }
    assert.equal(atomicTransaction(db, plan), 20);
    for (const row of rows) assert.equal(read(db, row.id).status, "available");
    assert.equal(read(db, "noise-0").status, "reserved");
    assert.equal(read(db, "foreign-0").status, "reserved");
  } finally { db.close(); }
});

test("MIG-0656 M1 (SA-060): REAL 1.0 and BLOB storage-class drift roll back the release CAS", () => {
  const createUntyped = (rows) => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE slots (" + columns.map(k => (k === "id" ? "id TEXT PRIMARY KEY" : k)).join(", ") + ")");
    const insert = db.prepare("INSERT INTO slots VALUES (" + columns.map(() => "?").join(",") + ")");
    for (const r of rows) insert.run(...columns.map(k => r[k]));
    return db;
  };
  const mutations = [
    ["version", 1.0, "real"],
    ["updated_at", 100.0, "real"],
    ["start_time", 123.0, "real"],
    ["sort_order", 1.0, "real"],
    ["version", Buffer.from("1"), "blob"],
    ["slot_label", Buffer.from("Keep"), "blob"],
    ["display_name", Buffer.from("Name"), "blob"],
  ];
  for (const [col, value, expectedType] of mutations) {
    const rows = makeGroup(2);
    const db = createUntyped(rows);
    try {
      const plan = buildSlotSingleReleaseAtomicPlan({ eventId: "ev", rows, updatedAt: 200 });
      db.prepare("UPDATE slots SET " + col + " = ? WHERE id = 'slot-1'").run(value);
      assert.equal(db.prepare("SELECT typeof(" + col + ") AS t FROM slots WHERE id = 'slot-1'").get().t, expectedType);
      assert.throws(() => atomicTransaction(db, plan), /malformed JSON/i, col + ":" + expectedType);
      assert.equal(read(db, "slot-0").status, "reserved");
      assert.equal(read(db, "slot-1").status, "reserved");
    } finally {
      db.close();
    }
  }
});
