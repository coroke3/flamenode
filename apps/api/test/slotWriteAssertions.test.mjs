import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { buildSlotReservedReleasePrecondition } from "../src/routes/manage/slotWriteAssertions.ts";
import { buildSlotChunkSessionAssertion } from "../src/routes/manage/slotWriteScopedRead.ts";

const dialect = new SQLiteSyncDialect();
const row = (id, group = null, fields = {}) => ({
  id, event_id: "event_1", status: "reserved", reservation_group_id: group,
  reserved_by_user_id: "user_1", x_user_id: "x_1",
  reserved_x_id_snapshot: "snap", updated_at: 100, version: 2,
  ...fields,
});

function setup(rows) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE slots (id TEXT PRIMARY KEY, event_id TEXT, status TEXT, reservation_group_id TEXT, reserved_by_user_id TEXT, x_user_id TEXT, reserved_x_id_snapshot TEXT, updated_at INTEGER, version INTEGER)");
  const insert = db.prepare("INSERT INTO slots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const r of rows) insert.run(r.id, r.event_id, r.status, r.reservation_group_id,
    r.reserved_by_user_id, r.x_user_id, r.reserved_x_id_snapshot, r.updated_at, r.version);
  return db;
}

function check(db, expectedRows, eventId = "event_1") {
  const compiled = dialect.sqlToQuery(buildSlotReservedReleasePrecondition(eventId, expectedRows));
  assert.ok(compiled.params.length <= 5, "JSON snapshot, event ID, raw group IDs and counts");
  return Object.values(db.prepare(compiled.sql).get(...compiled.params))[0];
}

test("MIG-0656 U02b-2: full raw group and solo pass; foreign event and raw-spaced group are excluded", () => {
  const a = row("a", " grp "), b = row("b", " grp "), solo = row("solo");
  const db = setup([a,b,solo,row("foreign"," grp ",{event_id:"event_2"}),row("different","grp")]);
  try { assert.equal(check(db,[a,b,solo]),1); } finally { db.close(); }
});

test("MIG-0656 U02b-2: phantom group member, deletion and version race abort SQL", () => {
  const a=row("a","g"), b=row("b","g"), c=row("c","g");
  const db=setup([a,b]);
  try {
    assert.equal(check(db,[a,b]),1);
    db.prepare("INSERT INTO slots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      c.id,c.event_id,c.status,c.reservation_group_id,c.reserved_by_user_id,c.x_user_id,c.reserved_x_id_snapshot,c.updated_at,c.version);
    assert.throws(() => check(db,[a,b]),"newly inserted member must fail");
    db.prepare("DELETE FROM slots WHERE id='c'").run();
    db.prepare("UPDATE slots SET version=version+1 WHERE id='b'").run();
    assert.throws(() => check(db,[a,b]),"version changed");
    db.prepare("UPDATE slots SET version=version-1 WHERE id='b'").run();
    db.prepare("DELETE FROM slots WHERE id='b'").run();
    assert.throws(() => check(db,[a,b]),"missing member");
  } finally { db.close(); }
});

test("MIG-0656 U02b-2: owner, X id, snapshot, timestamp, status, group moves abort SQL", () => {
  const a=row("a","g"),b=row("b","g");
  for (const [column,value] of [
    ["reserved_by_user_id","other"],["x_user_id","other"],["reserved_x_id_snapshot","other"],
    ["updated_at",101],["status","submitted"],["reservation_group_id","new_g"],
  ]) {
    const db=setup([a,b]);
    try {
      db.prepare("UPDATE slots SET "+column+"=? WHERE id='b'").run(value);
      assert.throws(() => check(db,[a,b]),column);
    } finally { db.close(); }
  }
});

test("MIG-0656 U02b-2: unsafe snapshots are rejected before a D1 batch", () => {
  const a=row("a","g");
  for (const rows of [
    [],[a,a],[a,row("b","g",{reserved_by_user_id:"other"})],
    [row("x",null,{status:"submitted"})],[row("x",null,{version:NaN})],
    [row("x",null,{updated_at:1.5})],[row("x",null,{event_id:"foreign"})],
    ["a","b","c","d"].map(id=>row(id)),
  ]) assert.throws(()=>buildSlotReservedReleasePrecondition("event_1",rows));
  assert.throws(()=>buildSlotReservedReleasePrecondition(" ",[a]));
});
test("MIG-0656 U02b-2a: Unicode whitespace-only group IDs retain CURRENT solo semantics", () => {
  for (const blank of ["\u3000", "\u00a0", "\t", " \t "]) {
    const a = row("a", blank), b = row("b", blank);
    const db = setup([a,b]);
    try {
      assert.equal(check(db,[a]),1, "JS trim treats group as solo: "+JSON.stringify(blank));
      assert.equal(check(db,[b]),1);
    } finally { db.close(); }
  }
});

test("MIG-0656: chunk session assertion uses exact millisecond expiry", () => {
  const compiled = dialect.sqlToQuery(buildSlotChunkSessionAssertion("user_1", "token_1"));
  assert.equal(compiled.params.length, 2, "no extra bind or D1 statement");
  assert.equal((compiled.sql.match(/'now'/g) ?? []).length, 2,
    "both time components use the same statement-local SQLite clock");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE session(sessionToken TEXT PRIMARY KEY, userId TEXT, expires INTEGER);" +
      "INSERT INTO session VALUES('token_1','user_1',0);" +
      "CREATE TABLE test_clock(value TEXT); INSERT INTO test_clock VALUES('');");
    // Only substitute SQLite's clock with an explicitly pinned test timestamp.
    // Every other token, parameter and assertion is actual SQL
    // compiled from the production helper. No timing-sensitive wall-clock wait.
    const assertion = db.prepare(compiled.sql.replaceAll("'now'", "(SELECT value FROM test_clock)"));
    const setClock = db.prepare("UPDATE test_clock SET value=?");
    const setExpiry = db.prepare("UPDATE session SET expires=?");
    const check = () => Object.values(assertion.get(...compiled.params))[0];
    for (const instant of [
      "1969-12-31T23:59:59.000Z", "1970-01-01T00:00:00.000Z",
      "2000-02-29T23:59:59.000Z", "2026-12-02T09:00:00.000Z",
      "2038-01-19T03:14:07.000Z",
    ]) {
      const base = Date.parse(instant);
      for (let i = 0; i < 1000; i++) {
        const now = base + i;
        setClock.run(new Date(now).toISOString());
        setExpiry.run(now - 1);
        assert.throws(check, /malformed JSON/i);
        setExpiry.run(now);
        assert.throws(check, /malformed JSON/i);
        setExpiry.run(now + 1);
        assert.equal(check(), 1);
      }
    }
    const now = Date.parse("2026-12-02T09:00:00.000Z");
    setClock.run(new Date(now).toISOString());
    // INTEGER affinity stores exact decimal integer text as INTEGER.
    setExpiry.run(String(now + 1));
    assert.equal(check(), 1);
    // Values that retain another storage type, or are unsafe JS integers,
    // cannot extend the session past the admitted expiry.
    for (const invalid of [now + 0.5, "future", Buffer.from(String(now + 1)), 9007199254740992n]) {
      setExpiry.run(invalid);
      assert.throws(check, /malformed JSON/i);
    }
    setExpiry.run(now + 1);
    db.exec("UPDATE session SET userId='other'");
    assert.throws(check, /malformed JSON/i);
    db.exec("DELETE FROM session");
    assert.throws(check, /malformed JSON/i);
  } finally { db.close(); }
});

test("MIG-0656 U02b-2: bounded selected-key/group checks reject even nonreserved and NULL-id phantoms", () => {
  const a = row("a", " g "), b = row("b", " g "), solo = row("solo", "\u3000");
  const noise = Array.from({ length: 2000 }, (_, i) => row("noise" + i, "noise-" + i));
  const db = setup([a, b, solo, ...noise, row("foreign", " g ", { event_id: "event_2" }),
    row("different", "g"), row("blank-peer", "\u3000")]);
  try {
    db.exec("ALTER TABLE slots ADD COLUMN start_time INTEGER; " +
      "CREATE INDEX slots_event_idx ON slots(event_id, start_time); " +
      "CREATE INDEX slots_reservation_group_idx ON slots(reservation_group_id)");
    const selected = [a, b, solo];
    assert.equal(check(db, selected), 1);
    assert.equal(check(db, [solo]), 1, "Unicode blank group remains solo");
    // Every raw-group member counts, regardless of current status.
    db.exec("UPDATE slots SET reservation_group_id=' g ', status='available' WHERE id='noise1999'");
    assert.throws(() => check(db, selected), /malformed JSON/i);
    db.exec("UPDATE slots SET reservation_group_id='noise-1999' WHERE id='noise1999'");
    assert.equal(check(db, selected), 1);
    // SQLite's reduced TEXT PRIMARY KEY fixture permits NULL. Do not use
    // NOT IN on the actual member ID, which would miss such a phantom.
    db.exec("INSERT INTO slots(id,event_id,status,reservation_group_id) VALUES(NULL,'event_1','reserved',' g ')");
    assert.throws(() => check(db, selected), /malformed JSON/i);
    db.exec("DELETE FROM slots WHERE id IS NULL");
    assert.equal(check(db, selected), 1);
    db.exec("UPDATE slots SET reserved_x_id_snapshot='changed' WHERE id='b'");
    assert.throws(() => check(db, selected), /malformed JSON/i);
  } finally { db.close(); }
});
