// MIG-0656 U02c-6a: SA-059 bounded, unmounted deletion-read regression.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL,
  selectAvailableDeleteChunk,
  ALL_AVAILABLE_DELETE_MAX_ROWS,
} from "../src/routes/manage/slotAvailableDeleteChunkSnapshot.ts";
import { canUpdateEventLabels } from "../src/routes/manage/slotWriteScopedRead.ts";

const columns = [
  "id", "event_id", "reserved_by_user_id", "x_user_id",
  "reserved_x_id_snapshot", "display_name", "slot_label", "start_time",
  "sort_order", "reservation_group_id", "video_id", "status",
  "updated_at", "version",
];
const makeSlot = (id, update = {}) => ({
  id, event_id: "ev", reserved_by_user_id: null, x_user_id: null,
  reserved_x_id_snapshot: null, display_name: null, slot_label: "Keep",
  start_time: null, sort_order: 1, reservation_group_id: null,
  video_id: null, status: "available", updated_at: 100,
  version: 1, ...update,
});
function database(rows) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../../../migrations/0067_slot_chunk_receipts.sql", import.meta.url), "utf8"));
  db.exec([
    "CREATE TABLE events(id TEXT PRIMARY KEY);",
    "CREATE TABLE event_staff(event_id TEXT, x_user_id TEXT, permission_preset TEXT, custom_permission_keys_json TEXT);",
    "CREATE TABLE x_user_account_links(auth_user_id TEXT, x_user_id TEXT);",
    "CREATE TABLE x_users(id TEXT PRIMARY KEY, approval_status TEXT);",
    "CREATE TABLE system_settings (id TEXT PRIMARY KEY, operation_mode TEXT, disabled_features_json TEXT, cost_guard_exception_until INTEGER, cost_guard_exception_features_json TEXT);",
    "CREATE TABLE slots (" + columns.map(k => k === "id" ? "id TEXT PRIMARY KEY" :
      ["start_time","sort_order","updated_at","version"].includes(k)
        ? k + " INTEGER" : k + " TEXT").join(",") + ");",
    "INSERT INTO events VALUES('ev');",
    "INSERT INTO system_settings VALUES('default','normal',NULL,NULL,NULL);",
    "INSERT INTO x_users VALUES('x1','approved');",
    "INSERT INTO x_user_account_links VALUES('staff','x1');",
    "INSERT INTO event_staff VALUES('ev','x1','slot_manager',NULL);",
  ].join(" "));
  const insert = db.prepare("INSERT INTO slots VALUES (" + columns.map(() => "?").join(",") + ")");
  for (const row of rows) insert.run(...columns.map(k => row[k]));
  return db;
}
function snapshot(db, { eventId="ev", userId="staff" }={}) {
  return db.prepare(SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL)
    .get(eventId, eventId, userId, eventId, "hash", "operation", 0);
}
test("SA-059: one bound D1 query scans at most 4 available rows, emits 3 and hasMore", () => {
  const rows = Array.from({ length: 11 }, (_, i) => makeSlot("s" + String(i).padStart(2,"0")));
  const db = database([...rows, makeSlot("reserved", { status: "reserved" }),
    makeSlot("foreign", { event_id: "other" })]);
  try {
    const read = snapshot(db);
    assert.equal(read.exists_id, "ev");
    assert.equal(JSON.parse(read.cost_guard_json).operation_mode, "normal");
    assert.equal(canUpdateEventLabels("user", read.staff_json), true);
    const selection = selectAvailableDeleteChunk("ev", read);
    assert.equal(selection.ok, true);
    if (!selection.ok) throw Error("expected selected chunk");
    assert.equal(ALL_AVAILABLE_DELETE_MAX_ROWS, 3);
    assert.equal(selection.rows.length, 3);
    assert.deepEqual(selection.rows.map(x => x.id), ["s00", "s01", "s02"]);
    assert.equal(selection.hasMore, true);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM slots").get().n, 13,
      "read-only snapshot may not delete any slot");
  } finally { db.close(); }
});
test("SA-059: 0, 1 and 3 available rows have no extra snapshot row", () => {
  for (const n of [0,1,3]) {
    const db = database(Array.from({ length:n },(_,i)=>makeSlot("s"+i)));
    try {
      const parsed=selectAvailableDeleteChunk("ev", snapshot(db));
      assert.equal(parsed.ok,true);
      if (!parsed.ok) continue;
      assert.equal(parsed.rows.length,n);
      assert.equal(parsed.hasMore,false);
    } finally { db.close(); }
  }
});
test("SA-059: permission scope and foreign event are separate from snapshot selection", () => {
  const db=database([makeSlot("s0"),makeSlot("foreign",{event_id:"other"})]);
  try{
    const denied=snapshot(db,{userId:"unlinked"});
    assert.equal(canUpdateEventLabels("user",denied.staff_json),false);
    assert.equal(denied.exists_id,"ev");
    const allowed=snapshot(db);
    assert.equal(canUpdateEventLabels("user",allowed.staff_json),true);
    assert.equal(selectAvailableDeleteChunk("ev",allowed).ok,true);
    const missing=snapshot(db,{eventId:"missing"});
    assert.equal(missing.exists_id,null);
    assert.equal(canUpdateEventLabels("user",missing.staff_json),false);
  } finally {db.close();}
});
test("SA-059: malformed rows, duplicate identifiers and oversized JSON fail closed", () => {
  const a=makeSlot("a"),b=makeSlot("b");
  for(const input of [
    "not-json",JSON.stringify({rows:[a]}),
    JSON.stringify([a,a]),JSON.stringify([a, {...b,event_id:"other"}]),
    JSON.stringify([{...a,status:"reserved"}]),
    JSON.stringify([{...a,version:2.5}]),
    JSON.stringify([{...a,updated_at:null}]),
    JSON.stringify([{...a,slot_label:123}]),
    JSON.stringify([{...a,start_time:"oops"}]),
    JSON.stringify([a,b,makeSlot("c"),makeSlot("d"),makeSlot("e")]),
  ]) assert.deepEqual(selectAvailableDeleteChunk("ev",{rows_json:input}).ok,false);
  assert.equal(selectAvailableDeleteChunk(" ev ",{rows_json:"[]"}).ok,false);
});
test("SA-059: the snapshot helper is read-only and not directly mounted", async () => {
  const {readFile}=await import("node:fs/promises");
  const index=await readFile(new URL("../src/routes/manage/index.ts",import.meta.url),"utf8");
  assert.doesNotMatch(index,/slotAvailableDeleteChunkSnapshot/);
  assert.equal((SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL.match(/\?/g)||[]).length,7);
  assert.match(SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL,/ORDER BY s\.id ASC LIMIT 4/);
  assert.match(SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL,/AS cost_guard_json/);
  assert.doesNotMatch(SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL,/\bUPDATE\b|\bDELETE\b|\bINSERT\b/i);
});

test("SA-059: selection and atomic CAS share the exact canonical audit row contract", () => {
  const bad = { ok: false, message: "空き枠の読み取り結果が不正です。" };
  const base = Array.from({ length: 4 }, (_, i) => makeSlot("s" + i));
  const keys = Object.keys(base[0]);
  assert.equal(keys.length, 14);
  // Even the fourth sentinel must be a valid receipt, not just the three
  // rows selected for deletion. Do not retain unknown audit columns.
  for (let position = 0; position < base.length; position++) {
    for (const key of keys) {
      const missing = { ...base[position] };
      delete missing[key];
      for (const row of [missing, { ...base[position], [key]: {} },
        { ...base[position], unexpected: "not an audit column" }]) {
        const rows = base.slice();
        rows[position] = row;
        assert.deepEqual(selectAvailableDeleteChunk("ev", { rows_json: JSON.stringify(rows) }), bad);
      }
    }
    for (const key of ["id", "reserved_by_user_id", "x_user_id",
      "reserved_x_id_snapshot", "display_name", "slot_label", "reservation_group_id", "video_id"]) {
      for (const value of ["\uD800", "a\uDC00b", "\uD800\uD800\uDC00"]) {
        const rows = base.slice();
        rows[position] = { ...base[position], [key]: value };
        assert.deepEqual(selectAvailableDeleteChunk("ev", { rows_json: JSON.stringify(rows) }), bad);
      }
    }
  }
  let coerced = 0;
  for (const raw of [undefined, 0, false, [], {}, { toString() { coerced++; return "[]"; } }]) {
    assert.deepEqual(selectAvailableDeleteChunk("ev", { rows_json: raw }), bad);
  }
  assert.equal(coerced, 0);
  assert.deepEqual(selectAvailableDeleteChunk("ev", { rows_json: null }),
    { ok: true, rows: [], hasMore: false });
  // Preserve valid legacy values exactly, including supplementary characters,
  // nullable sort order, replacement characters, NUL and whitespace.
  const valid = makeSlot("legacy", { slot_label: " \u0000日本😀\uFFFD ",
    sort_order: null, start_time: 0, updated_at: -1, version: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(selectAvailableDeleteChunk("ev", { rows_json: JSON.stringify([valid]) }),
    { ok: true, rows: [valid], hasMore: false });
});

test("SA-059 staged ordered snapshot across successive fixture chunks preserves exact before-images", () => {
  // This is a snapshot-only characterization, not an all-event deletion
  // or resume-token contract. CURRENT does not specify a row order.
  const names = ["A", "a", "ä", "日", "\uE000", "\u{10000}", "😀", "z", "0", "_", "é", "e\u0301"];
  const binary = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  for (const indexed of [false, true]) {
    for (const count of [0, 1, 2, 3, 4, 5, 6, 7, 11, 20, 21, 99, 100]) {
      const available = Array.from({ length: count }, (_, i) =>
        makeSlot("s-" + names[i % names.length] + "-" + String(i).padStart(3, "0"), {
          slot_label: " \u0000日本😀\uFFFD ", sort_order: null, start_time: 0, updated_at: -1,
        }));
      const keep = [
        makeSlot("keep-foreign", { event_id: "other" }),
        makeSlot("keep-reserved", { status: "reserved" }),
        makeSlot("keep-submitted", { status: "submitted" }),
      ];
      const db = database([...available].reverse().concat(keep));
      try {
        if (indexed) db.exec("CREATE INDEX by_event_status_id ON slots(event_id,status,id)");
        const expected = [...available].sort((a, b) => binary(a.id, b.id));
        const observed = [];
        for (let offset = 0; offset <= count; offset += ALL_AVAILABLE_DELETE_MAX_ROWS) {
          const read = snapshot(db);
          assert.equal(read.exists_id, "ev");
          assert.equal(canUpdateEventLabels("user", read.staff_json), true);
          assert.deepEqual(JSON.parse(read.rows_json), expected.slice(offset, offset + 4));
          const selection = selectAvailableDeleteChunk("ev", read);
          assert.deepEqual(selection, {
            ok: true, rows: expected.slice(offset, offset + 3), hasMore: count - offset > 3,
          });
          assert.equal(db.prepare("SELECT COUNT(*) AS n FROM slots").get().n, count - offset + keep.length);
          if (!selection.rows.length) break;
          observed.push(...selection.rows);
          // Advance only this disposable fixture. Production CAS, audit and
          // Queue behavior belong to the separate mounted parity suite.
          for (const row of selection.rows) {
            assert.equal(db.prepare("DELETE FROM slots WHERE id=?").run(row.id).changes, 1);
          }
          if (offset + 3 > count) break;
        }
        assert.deepEqual(observed, expected);
        // Even if a previous snapshot had hasMore=false, query again rather
        // than treating the snapshot sentinel as an operation receipt.
        assert.deepEqual(selectAvailableDeleteChunk("ev", snapshot(db)), {
          ok: true, rows: [], hasMore: false,
        });
        assert.deepEqual(db.prepare("SELECT id FROM slots ORDER BY id").all().map(row => row.id),
          keep.map(row => row.id));
      } finally { db.close(); }
    }
  }
});
