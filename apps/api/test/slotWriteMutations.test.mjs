import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { buildSlotBatchCasMutation, buildSlotBatchAtomicPlan } from "../src/routes/manage/slotWriteMutations.ts";
import { buildSlotReservedReleasePrecondition } from "../src/routes/manage/slotWriteAssertions.ts";

const dialect = new SQLiteSyncDialect();
const makeRow = (id, props = {}) => ({
  id, event_id: "event_1", status: "available", slot_label: "old",
  reserved_by_user_id: null, x_user_id: null,
  reserved_x_id_snapshot: null, display_name: null,
  reservation_group_id: null, video_id: null, start_time: null, sort_order: 0,
  updated_at: 100, version: 2,
  ...props,
});
const columns = [
  "id","event_id","status","slot_label","reserved_by_user_id","x_user_id",
  "reserved_x_id_snapshot","display_name","reservation_group_id","video_id",
  "start_time","sort_order","updated_at","version",
];
function setup(rows) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE slots (id TEXT PRIMARY KEY, event_id TEXT, status TEXT, slot_label TEXT, reserved_by_user_id TEXT, x_user_id TEXT, reserved_x_id_snapshot TEXT, display_name TEXT, reservation_group_id TEXT, video_id TEXT, start_time INTEGER, sort_order INTEGER, updated_at INTEGER, version INTEGER)");
  const insert = db.prepare("INSERT INTO slots VALUES ("+columns.map(()=>"?").join(",")+")");
  for (const row of rows) insert.run(...columns.map(k => row[k]));
  return db;
}
function run(db,input) {
  const query = dialect.sqlToQuery(buildSlotBatchCasMutation(input));
  const fixedBinds = input.kind === "delete-available" ? 2
    : input.kind === "update-labels" ? 4 : 3;
  assert.equal(query.params.length, fixedBinds + input.rows.length,
    "one bound ID per validated row plus original scalar/JSON binds");
  assert.ok(query.params.length <= 7, "bounded binds for <=3 rows");
  return db.prepare(query.sql).run(...query.params).changes;
}
function read(db,id) { return db.prepare("SELECT * FROM slots WHERE id=?").get(id); }

test("MIG-0656 U02b-3: available-delete only deletes matching event, status and CAS", () => {
  const a=makeRow("a"), b=makeRow("b",{status:"reserved"}), c=makeRow("c",{event_id:"foreign"});
  const db=setup([a,b,c]);
  try {
    assert.equal(run(db,{kind:"delete-available",eventId:"event_1",rows:[a,b]}),1);
    assert.equal(read(db,"a"),undefined);
    assert.equal(read(db,"b").status,"reserved");
    assert.ok(read(db,"c"));
    assert.equal(run(db,{kind:"delete-available",eventId:"event_1",rows:[a]}),0);
  } finally { db.close(); }
});

test("MIG-0656 U02b-3: label edit preserves CURRENT any-status behavior, trim and CAS", () => {
  const rows=[makeRow("a"),makeRow("b",{status:"reserved"}),
    makeRow("c",{status:"submitted"})];
  const db=setup(rows);
  try {
    assert.equal(run(db,{kind:"update-labels",eventId:"event_1",rows,updatedAt:200,label:"  新しい名前  "}),3);
    for (const row of rows) {
      const actual=read(db,row.id);
      assert.equal(actual.slot_label,"新しい名前");
      assert.equal(actual.status,row.status);
      assert.equal(actual.version,3);
      assert.equal(actual.updated_at,200);
    }
    assert.equal(run(db,{kind:"update-labels",eventId:"event_1",rows,updatedAt:201,label:"stale"}),0);
  } finally { db.close(); }
});

test("MIG-0656 U02b-3: reserved release clears reservations but retains slot labels", () => {
  const row=makeRow("a",{status:"reserved",slot_label:"ラベル",
    reserved_by_user_id:"user",x_user_id:"x",reserved_x_id_snapshot:"snap",
    display_name:"name",reservation_group_id:"g",video_id:"video"});
  const db=setup([row]);
  try {
    assert.equal(run(db,{kind:"release-reserved",eventId:"event_1",rows:[row],updatedAt:201}),1);
    const after=read(db,"a");
    for(const column of ["reserved_by_user_id","x_user_id","reserved_x_id_snapshot",
      "display_name","reservation_group_id","video_id"]) assert.equal(after[column],null,column);
    assert.equal(after.status,"available");
    assert.equal(after.slot_label,"ラベル");
    assert.equal(after.version,3);
    assert.equal(after.updated_at,201);
    assert.equal(run(db,{kind:"release-reserved",eventId:"event_1",rows:[row],updatedAt:202}),0);
  } finally { db.close(); }
});

test("MIG-0656: bounded slot DML seeks selected primary keys in dense events", () => {
  for (const kind of ["delete-available", "release-reserved", "update-labels"]) {
    const status = kind === "release-reserved" ? "reserved" : "available";
    const rows = Array.from({ length: 2000 }, (_, i) => makeRow("slot-" + i, {
      status, sort_order: i, start_time: 1000 + i,
    }));
    const unrelated = Array.from({ length: 100 }, (_, i) =>
      makeRow("foreign-" + i, { event_id: "foreign", status }));
    const db = setup([...rows, ...unrelated]);
    try {
      db.exec("CREATE INDEX slots_event_idx ON slots(event_id, start_time); ANALYZE;");
      for (const n of [1, 2, 3]) {
        const selected = [rows[0], rows[1000], rows[1999]].slice(0, n);
        const input = { kind, eventId: "event_1", rows: selected, updatedAt: 201, label: "new" };
        const q = dialect.sqlToQuery(buildSlotBatchCasMutation(input));
        const fixedBinds = kind === "delete-available" ? 2 : kind === "update-labels" ? 4 : 3;
        assert.equal(q.params.length, fixedBinds + n);
        assert.match(q.sql, /slots\.id IN \(/);
        assert.ok(selected.every(row => q.params.includes(row.id)));
        const details = db.prepare("EXPLAIN QUERY PLAN " + q.sql).all(...q.params)
          .map(row => row.detail);
        assert.ok(details.some(detail => /SEARCH slots .*\(id=\?\)/i.test(detail)),
          details.join("\n"));
        db.exec("BEGIN");
        assert.equal(db.prepare(q.sql).run(...q.params).changes, n);
        assert.equal(read(db, "foreign-0").event_id, "foreign");
        assert.equal(read(db, "slot-2").version, 2);
        assert.equal(read(db, "slot-2").slot_label, "old");
        db.exec("ROLLBACK");
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM slots").get().n, 2100);
        assert.equal(read(db, "slot-0").version, 2);
      }
    } finally { db.close(); }
  }
});

test("MIG-0656 U02b-3: SQL CAS detects changed snapshots and rejects out-of-event rows", () => {
  const a=makeRow("a",{reserved_x_id_snapshot:"original"}), other=makeRow("foreign",{event_id:"event_2"});
  const db=setup([a,other]);
  try {
    db.prepare("UPDATE slots SET reserved_x_id_snapshot='changed' WHERE id='a'").run();
    assert.equal(run(db,{kind:"update-labels",eventId:"event_1",rows:[a],updatedAt:111,label:"ok"}),0);
    assert.throws(() => run(db,{kind:"delete-available",eventId:"event_1",rows:[other]}),
      /slot_batch_mutation_invalid_snapshot/, "foreign event identity is rejected before SQL generation");
  } finally { db.close(); }
});

test("MIG-0656 U02b-3: same-transaction membership assertion prevents partial group release", () => {
  const a=makeRow("a",{status:"reserved",reservation_group_id:"g",reserved_by_user_id:"u"});
  const b=makeRow("b",{status:"reserved",reservation_group_id:"g",reserved_by_user_id:"u"});
  const c=makeRow("c",{status:"reserved",reservation_group_id:"g",reserved_by_user_id:"u"});
  const db=setup([a,b,c]);
  const selected=[a,b];
  try {
    const assertion=dialect.sqlToQuery(buildSlotReservedReleasePrecondition("event_1",selected));
    db.exec("BEGIN");
    assert.throws(()=>db.prepare(assertion.sql).get(...assertion.params),"phantom detected before mutation");
    db.exec("ROLLBACK");
    assert.equal(read(db,"a").status,"reserved");
    assert.equal(read(db,"b").status,"reserved");
    assert.equal(read(db,"c").status,"reserved");
  } finally { db.close(); }
});


test("MIG-0656 U02b-3a: atomic plan always attaches group check + exact affected-row count", () => {
  const a = makeRow("a", { status: "reserved", reservation_group_id: "g" });
  const b = makeRow("b", { status: "reserved", reservation_group_id: "g" });
  const release = buildSlotBatchAtomicPlan({
    kind: "release-reserved", eventId: "event_1", rows: [a, b], updatedAt: 200,
  });
  assert.equal(release.expectedMutationChanges, 2);
  assert.equal(release.preMutationAssertions.length, 1);
  assert.ok(dialect.sqlToQuery(release.preMutationAssertions[0]).sql.includes("json_each"));
  assert.ok(dialect.sqlToQuery(release.mutationStatement).sql.includes("status = 'reserved'"));

  for (const kind of ["delete-available", "update-labels"]) {
    const plan = buildSlotBatchAtomicPlan({
      kind, eventId: "event_1", rows: [a],
      updatedAt: 200, ...(kind === "update-labels" ? { label: "name" } : {}),
    });
    assert.equal(plan.preMutationAssertions.length, 0);
    assert.equal(plan.expectedMutationChanges, 1);
  }
});

test("MIG-0656 U02b-3a: SQLite manual transaction rolls back partial CAS changes", () => {
  const a = makeRow("a");
  const b = makeRow("b", { status: "reserved" });
  const db = setup([a, b]);
  try {
    const plan = buildSlotBatchAtomicPlan({
      kind: "delete-available", eventId: "event_1", rows: [a, b],
    });
    const compiled = dialect.sqlToQuery(plan.mutationStatement);
    db.exec("BEGIN");
    assert.equal(db.prepare(compiled.sql).run(...compiled.params).changes, 1);
    assert.throws(() => db.prepare(
      "SELECT CASE WHEN changes() = ? THEN 1 ELSE json_extract('not-valid-json', '$') END"
    ).get(plan.expectedMutationChanges), "simulated exact change-count assertion");
    db.exec("ROLLBACK");
    assert.equal(read(db, "a").status, "available", "partial delete is not committed");
    assert.equal(read(db, "b").status, "reserved");
  } finally { db.close(); }
});

test("MIG-0656 U02b-3a: same-transaction group check prevents any release on a new group member", () => {
  const a = makeRow("a", { status: "reserved", reservation_group_id: "g" });
  const b = makeRow("b", { status: "reserved", reservation_group_id: "g" });
  const c = makeRow("c", { status: "reserved", reservation_group_id: "g" });
  const db = setup([a, b, c]);
  try {
    const plan = buildSlotBatchAtomicPlan({
      kind: "release-reserved", eventId: "event_1", rows: [a, b], updatedAt: 200,
    });
    db.exec("BEGIN");
    assert.throws(() => {
      for (const assertion of plan.preMutationAssertions) {
        const compiled = dialect.sqlToQuery(assertion);
        db.prepare(compiled.sql).get(...compiled.params);
      }
      const compiled = dialect.sqlToQuery(plan.mutationStatement);
      db.prepare(compiled.sql).run(...compiled.params);
    }, "phantom stops mutation before any change");
    db.exec("ROLLBACK");
    for (const id of ["a", "b", "c"]) assert.equal(read(db, id).status, "reserved");
  } finally { db.close(); }
});

test("MIG-0656 U02b-3: invalid inputs are rejected before any SQL is built", () => {
  const a=makeRow("a");
  for(const input of [
    {kind:"delete-available",eventId:"event_1",rows:[]},
    {kind:"delete-available",eventId:"event_1",rows:[a,a]},
    {kind:"delete-available",eventId:"event_1",rows:[makeRow("wrong",{event_id:"foreign"})]},
    {kind:"delete-available",eventId:"event_1",rows:["a","b","c","d"].map(id=>makeRow(id))},
    {kind:"update-labels",eventId:"event_1",rows:[a],updatedAt:1,label:" "},
    {kind:"update-labels",eventId:"event_1",rows:[a],updatedAt:1,label:"x".repeat(201)},
    {kind:"update-labels",eventId:"event_1",rows:[a],updatedAt:1,label:"\uD800"},
    {kind:"update-labels",eventId:"event_1",rows:[a],updatedAt:1,label:"a\uDC00b"},
    {kind:"update-labels",eventId:"event_1",rows:[a],updatedAt:1.5,label:"ok"},
    {kind:"release-reserved",eventId:"event_1",rows:[makeRow("a",{version:NaN})],updatedAt:10},
    {kind:"release-reserved",eventId:"event_1",rows:[a]},
  ]) assert.throws(()=>buildSlotBatchCasMutation(input));
});

test("MIG-0656: batch updates preserve safe successor versions without restricting deletes", () => {
  for (const kind of ["update-labels", "release-reserved", "delete-available"]) {
    for (const size of [1, 3]) {
      for (const version of [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
        const rows = Array.from({ length: size }, (_, i) => makeRow("s" + i, {
          status: kind === "release-reserved" ? "reserved" : "available",
          version: i === size - 1 ? version : 1,
        }));
        const db = setup(rows);
        try {
          const before = db.prepare("SELECT * FROM slots ORDER BY id").all();
          const input = { kind, eventId: "event_1", rows, updatedAt: 200, label: "new" };
          if (kind !== "delete-available" && version === Number.MAX_SAFE_INTEGER) {
            assert.throws(() => buildSlotBatchAtomicPlan(input), /slot_batch_mutation_invalid_snapshot/);
            assert.deepEqual(db.prepare("SELECT * FROM slots ORDER BY id").all(), before);
          } else {
            assert.equal(run(db, input), size);
            if (kind === "delete-available") {
              assert.equal(db.prepare("SELECT COUNT(*) AS n FROM slots").get().n, 0);
            } else {
              for (const row of rows) assert.equal(read(db, row.id).version, row.version + 1);
            }
          }
        } finally { db.close(); }
      }
    }
  }
});



test("MIG-0656: batch DML fences all strict-audit fields before committing", () => {
  const changes = [
    ["reserved_by_user_id", "other-user"], ["x_user_id", "other-x"],
    ["reserved_x_id_snapshot", "other-snapshot"], ["display_name", "other-name"],
    ["slot_label", "other-label"], ["reservation_group_id", "other-group"],
    ["video_id", "other-video"], ["start_time", 300], ["sort_order", 8],
    ["updated_at", 101], ["version", 4], ["display_name", Buffer.from("name")],
    ["slot_label", "prefix\0different"], ["start_time", null], ["sort_order", 0.5],
  ];
  for (const kind of ["delete-available", "release-reserved", "update-labels"]) {
    const status = kind === "release-reserved" ? "reserved" : "available";
    for (const [column, value] of changes.concat(
      kind === "update-labels" ? [["status", "submitted"]] : [],
    )) {
      const rows = ["a", "b", "c"].map(id => makeRow(id, {
        status, reserved_by_user_id: "user", x_user_id: "x",
        reserved_x_id_snapshot: "snapshot", display_name: "name",
        slot_label: "prefix\0original", start_time: 200, sort_order: 1, video_id: "video",
      }));
      const db = setup(rows);
      try {
        db.prepare("UPDATE slots SET " + column + "=? WHERE id='c'").run(value);
        const before = db.prepare("SELECT *, hex(CAST(slot_label AS BLOB)) AS raw_label FROM slots ORDER BY id").all();
        const plan = buildSlotBatchAtomicPlan({ kind, eventId: "event_1", rows, updatedAt: 201, label: "new" });
        const compiled = dialect.sqlToQuery(plan.mutationStatement);
        assert.ok(compiled.params.length <= 7);
        db.exec("BEGIN");
        // The full DML predicate is independently necessary even when the
        // reserved-group precondition also catches some of these changes.
        assert.equal(db.prepare(compiled.sql).run(...compiled.params).changes, 2, kind + "/" + column);
        assert.throws(() => db.prepare(
          "SELECT CASE WHEN changes() = ? THEN 1 ELSE json_extract('not-valid-json', '$') END"
        ).get(plan.expectedMutationChanges));
        db.exec("ROLLBACK");
        assert.deepEqual(db.prepare("SELECT *, hex(CAST(slot_label AS BLOB)) AS raw_label FROM slots ORDER BY id").all(),
          before, kind + "/" + column);
      } finally { db.close(); }
    }
  }
});

test("MIG-0656: complete CAS keeps unchanged Unicode/NUL/NULL and any-status label edits", () => {
  for (const kind of ["delete-available", "release-reserved", "update-labels"]) {
    const rows = ["a", "b", "c"].map((id, i) => makeRow(id, {
      status: kind === "update-labels" ? ["available", "reserved", "submitted"][i]
        : kind === "release-reserved" ? "reserved" : "available",
      slot_label: ["日本語😀", "prefix\0suffix", null][i],
      display_name: ["\ufffd", "e\u0301", null][i],
      start_time: [100, null, 200][i], sort_order: i,
    }));
    const db = setup(rows);
    try {
      assert.equal(run(db, { kind, eventId: "event_1", rows, updatedAt: 300, label: "new" }), 3);
    } finally { db.close(); }
  }
  const row = makeRow("a");
  for (const field of columns) {
    const incomplete = { ...row };
    delete incomplete[field];
    assert.throws(() => buildSlotBatchCasMutation({
      kind: "delete-available", eventId: "event_1", rows: [incomplete],
    }), /slot_batch_mutation_invalid_snapshot/);
  }
});

test("MIG-0656: malformed UTF-16 audit images cannot authorize a JSON1 CAS", () => {
  const textColumns = ["id", "event_id", "status", "slot_label", "reserved_by_user_id", "x_user_id",
    "reserved_x_id_snapshot", "display_name", "reservation_group_id", "video_id"];
  for (const kind of ["delete-available", "release-reserved", "update-labels"]) {
    for (const key of textColumns) {
      for (const text of ["\ud800", "\udc00", "x\ud800y", "😀\udc00"]) {
        const row = makeRow("a", { [key]: text });
        assert.throws(() => buildSlotBatchCasMutation({
          kind, eventId: row.event_id, rows: [row], updatedAt: 101, label: "new",
        }), /slot_batch_mutation_invalid_snapshot/, kind + "/" + key);
      }
    }
  }
});

test("MIG-0656: nullable sort_order stays exact across bounded delete, release and label CAS", () => {
  for (const kind of ["delete-available","release-reserved","update-labels"]) {
    for (const drift of [false,true]) {
      const row = makeRow("a",{sort_order:null,
        status:kind==="release-reserved"?"reserved":"available"});
      const db = setup([row]);
      try {
        if (drift) db.prepare("UPDATE slots SET sort_order=0 WHERE id='a'").run();
        const changed = run(db,{kind,eventId:"event_1",rows:[row],updatedAt:201,label:"new"});
        assert.equal(changed,drift?0:1,kind);
        const saved = read(db,"a");
        if (drift) {
          assert.equal(saved.sort_order,0);
          assert.equal(saved.version,row.version);
          assert.equal(saved.status,row.status);
          assert.equal(saved.slot_label,row.slot_label);
        } else if (kind==="delete-available") assert.equal(saved,undefined);
        else {
          assert.equal(saved.sort_order,null);
          assert.equal(saved.version,row.version+1);
        }
      } finally {db.close();}
    }
  }
});

test("MIG-0656: three-row mixed-storage CAS drift at every position rolls back the complete transaction", () => {
  for (const kind of ["delete-available", "release-reserved", "update-labels"]) {
    const status = kind === "release-reserved" ? "reserved" : "available";
    const rows = ["a", "b", "c"].map(id => makeRow(id, {
      status, slot_label: "prefix\0original", reserved_by_user_id: "user",
      x_user_id: "x", reserved_x_id_snapshot: "snap", display_name: "é",
      reservation_group_id: "group", video_id: "video",
      start_time: 200, sort_order: null,
    }));
    const drifts = [
      ["id", null], ["event_id", Buffer.from("event_1")],
      ["status", Buffer.from(status)], ["slot_label", "prefix\0changed"],
      ["display_name", "e\u0301"], ["reserved_by_user_id", Buffer.from("user")],
      ["start_time", 200.5], ["sort_order", 0],
      ["version", Buffer.from("2")], ["reserved_x_id_snapshot", null],
    ];
    const schedules = rows.flatMap((row, index) => drifts.map(([column, value]) =>
      [index, column, column === "id" ? Buffer.from(row.id) : value, 2]));
    schedules.push([1, "start_time", "200", 3],
      [1, "slot_label", "prefix\0original", 3], [1, "display_name", "é", 3]);
    for (const [index, column, value, expected] of schedules) {
      const db = setup(rows);
      try {
        db.exec("CREATE TABLE marker (id TEXT)");
        db.prepare("UPDATE slots SET " + column + "=? WHERE id=?").run(value, rows[index].id);
        // Preserve the byte suffix after NUL and every SQLite storage class
        // independently of the driver's TEXT decoding.
        const projection = columns.flatMap(key =>
          ["typeof(" + key + ") AS " + key + "_type",
           "hex(CAST(" + key + " AS BLOB)) AS " + key + "_hex"]).join(", ");
        const snapshot = () => db.prepare("SELECT " + projection + " FROM slots ORDER BY hex(id)").all();
        const before = snapshot();
        const plan = buildSlotBatchAtomicPlan({
          kind, eventId: "event_1", rows, updatedAt: 201, label: "new",
        });
        const compiled = dialect.sqlToQuery(plan.mutationStatement);
        assert.equal(plan.expectedMutationChanges, 3);
        assert.ok(compiled.params.length <= 7);
        db.exec("BEGIN");
        // Synthetic marker stands for a preceding transaction member only;
        // this deliberately isolates DML CAS, not mutateWithAudit or group checks.
        db.exec("INSERT INTO marker VALUES ('synthetic')");
        assert.equal(db.prepare(compiled.sql).run(...compiled.params).changes,
          expected, kind + "/" + index + "/" + column);
        const check = () => db.prepare(
          "SELECT CASE WHEN changes() = ? THEN 1 ELSE json_extract('not-valid-json', '$') END"
        ).get(plan.expectedMutationChanges);
        if (expected !== 3) {
          assert.throws(check);
          db.exec("ROLLBACK");
          assert.deepEqual(snapshot(), before);
          assert.equal(db.prepare("SELECT count(*) AS n FROM marker").get().n, 0);
        } else {
          check();
          db.exec("COMMIT");
          assert.equal(db.prepare("SELECT count(*) AS n FROM marker").get().n, 1);
          if (kind === "delete-available") {
            assert.equal(db.prepare("SELECT count(*) AS n FROM slots").get().n, 0);
          } else {
            assert.equal(db.prepare("SELECT count(*) AS n FROM slots WHERE version=3 AND updated_at=201").get().n, 3);
          }
        }
        assert.equal(db.prepare("PRAGMA quick_check").get().quick_check, "ok");
      } finally { db.close(); }
    }
  }
});
