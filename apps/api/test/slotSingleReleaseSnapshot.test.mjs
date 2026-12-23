// MIG-0656 U02c-5a: SA-060 offline SQLite snapshot parity (UNMOUNTED).
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  SLOT_SINGLE_RELEASE_SNAPSHOT_SQL,
  selectSingleReservedReleaseSnapshot,
} from "../src/routes/manage/slotSingleReleaseSnapshot.ts";

const columns = [
  "id", "event_id", "reserved_by_user_id", "x_user_id",
  "reserved_x_id_snapshot", "display_name", "slot_label", "start_time",
  "sort_order", "reservation_group_id", "video_id", "status",
  "updated_at", "version",
];
function slot(id, changes = {}) {
  return {
    id, event_id: "ev", reserved_by_user_id: "recipient",
    x_user_id: "x1", reserved_x_id_snapshot: "x1",
    display_name: "Reserved", slot_label: "Keep", start_time: null,
    sort_order: 0, reservation_group_id: "group",
    video_id: null, status: "reserved", updated_at: 100, version: 1,
    ...changes,
  };
}
function setup(rows) {
  const db = new DatabaseSync(":memory:");
  db.exec([
    "CREATE TABLE events (id TEXT PRIMARY KEY);",
    "CREATE TABLE event_staff (event_id TEXT,x_user_id TEXT,permission_preset TEXT,custom_permission_keys_json TEXT);",
    "CREATE TABLE x_user_account_links (auth_user_id TEXT,x_user_id TEXT);",
    "CREATE TABLE x_users (id TEXT,approval_status TEXT);",
    "CREATE TABLE system_settings (id TEXT PRIMARY KEY,operation_mode TEXT,disabled_features_json TEXT,",
    "cost_guard_exception_until INTEGER,cost_guard_exception_features_json TEXT);",
    "INSERT INTO system_settings (id,operation_mode) VALUES ('default','normal');",
    "CREATE TABLE slots (" + columns.map(name =>
      name + (name === "id" ? " TEXT PRIMARY KEY" :
        ["sort_order", "start_time", "updated_at", "version"].includes(name)
          ? " INTEGER" : " TEXT")).join(",") + ");",
    "INSERT INTO events VALUES ('ev');",
  ].join("\n"));
  const insert = db.prepare("INSERT INTO slots VALUES (" + columns.map(() => "?").join(",") + ")");
  for (const row of rows) insert.run(...columns.map(name => row[name]));
  const read = (slotId = "s0", eventId = "ev") =>
    db.prepare(SLOT_SINGLE_RELEASE_SNAPSHOT_SQL)
      .get(eventId, eventId, "user", eventId, slotId, eventId, eventId, slotId);
  return { db, read, close: () => db.close() };
}
function choose(db, slotId = "s0", eventId = "ev") {
  return selectSingleReservedReleaseSnapshot(eventId, slotId, db.read(slotId, eventId));
}
test("SA-060: one bound read permits complete 20-slot reservation groups", () => {
  const db = setup(Array.from({length: 20}, (_, i) => slot("s" + i)));
  try {
    const selection = choose(db);
    assert.equal(selection.ok, true);
    assert.equal(selection.rows.length, 20);
    assert.ok(selection.rows.some(row => row.id === "s19"));
    assert.equal(db.read().exists_id, "ev");
    assert.equal(JSON.parse(db.read().cost_guard_json).operation_mode, "normal");
  } finally { db.close(); }
});
test("SA-060: 21-member group is rejected rather than silently truncated", () => {
  const db = setup(Array.from({length: 21}, (_, i) => slot("s" + i)));
  try {
    const selection = choose(db);
    assert.deepEqual(selection, {
      ok: false, message: "一度に解放できる枠は 20 件までです。",
    });
  } finally { db.close(); }
});
test("SA-060: raw whitespace group keys stay separate; JS-blank groups are solo", () => {
  const db = setup([
    slot("s0", { reservation_group_id: "g  " }),
    slot("s1", { reservation_group_id: "g  " }),
    slot("other", { reservation_group_id: "g" }),
    slot("unicode", { reservation_group_id: "\u3000" }),
    slot("blank2", { reservation_group_id: "\u3000" }),
    slot("nullgroup", { reservation_group_id: null }),
  ]);
  try {
    const grouped = choose(db);
    assert.equal(grouped.ok, true);
    assert.deepEqual(grouped.rows.map(row => row.id).sort(), ["s0", "s1"]);
    const solo = choose(db, "unicode");
    assert.equal(solo.ok, true);
    assert.deepEqual(solo.rows.map(row => row.id), ["unicode"]);
    const nullGroup = choose(db, "nullgroup");
    assert.equal(nullGroup.ok, true);
    assert.deepEqual(nullGroup.rows.map(row => row.id), ["nullgroup"]);
  } finally { db.close(); }
});

test("SA-060: SQL skips JS-trim-empty group receipts but preserves exact raw active keys", () => {
  const whitespace = [..."\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"];
  const keys = [null, "", ...whitespace, whitespace.join(""), " g ", "g",
    "\u0000", "\u3000\u0000\ufeff", "\u0000\u3000", "\u0085", "\u180e",
    "\u200b", "\u2000g\u3000", "\ud83d\ude80", "a\u0000b", "\ufeff\u0085\u3000"];
  for (const key of keys) {
    const db = setup([
      slot("s0", { reservation_group_id: key }),
      slot("s1", { reservation_group_id: key }),
      slot("foreign", { event_id: "other", reservation_group_id: key }),
      slot("raw-distinct", { reservation_group_id: key === "other" ? "different" : "other" }),
    ]);
    try {
      const read = db.read();
      const active = Boolean(key?.trim());
      assert.equal(JSON.parse(read.anchor_json).reservation_group_id, key);
      if (!active) {
        assert.equal(read.group_json, "[]", JSON.stringify(key));
      } else {
        const rows = JSON.parse(read.group_json);
        assert.deepEqual(rows.map(row => row.id).sort(), ["s0", "s1"], JSON.stringify(key));
        assert.ok(rows.every(row => row.reservation_group_id === key));
      }
      const selection = selectSingleReservedReleaseSnapshot("ev", "s0", read);
      assert.equal(selection.ok, true, JSON.stringify(key));
      assert.deepEqual(selection.rows.map(row => row.id).sort(), active ? ["s0", "s1"] : ["s0"]);
    } finally { db.close(); }
  }
  // A 20-row legacy blank group must not ship a large unused JSON receipt.
  const dense = setup(Array.from({ length: 20 }, (_, i) => slot("s" + i, {
    reservation_group_id: "\u3000", display_name: "x".repeat(4096),
  })));
  try {
    dense.db.exec("CREATE INDEX slot_group_probe ON slots(reservation_group_id)");
    const read = dense.read();
    assert.equal(read.group_json, "[]");
    const selection = selectSingleReservedReleaseSnapshot("ev", "s0", read);
    assert.equal(selection.ok, true);
    assert.deepEqual(selection.rows.map(row => row.id), ["s0"]);
    assert.equal(selection.rows[0].display_name.length, 4096);
  } finally { dense.close(); }
});

test("SA-060: mixed owners and statuses deny entire group", () => {
  for (const bad of [
    { reserved_by_user_id: "other" },
    { x_user_id: "different" },
    { status: "submitted" },
  ]) {
    const db = setup([slot("s0"), slot("s1", bad)]);
    try {
      assert.equal(choose(db).ok, false, JSON.stringify(bad));
    } finally { db.close(); }
  }
});
test("SA-060: missing anchor, other event and non-reserved anchor fail closed", () => {
  const db = setup([slot("s0", { status: "available" })]);
  try {
    assert.deepEqual(choose(db), {
      ok: false, message: "予約中の枠だけ解放できます。",
    });
    assert.deepEqual(choose(db, "missing"), {
      ok: false, message: "枠が見つかりません。",
    });
    assert.equal(choose(db, "s0", "foreign").ok, false);
  } finally { db.close(); }
});

test("SA-060: non-reserved anchors skip group receipt; reserved anchors retain mixed siblings", () => {
  for (const status of ["available", "submitted", "unknown", "RESERVED", null]) {
    const fixture = setup([
      slot("s0", { status, reservation_group_id: "g ", display_name: "anchor" }),
      ...Array.from({ length: 19 }, (_, i) => slot("s" + (i + 1), {
        reservation_group_id: "g ", display_name: "x".repeat(4096),
      })),
      slot("foreign", { event_id: "foreign", reservation_group_id: "g " }),
      slot("raw-distinct", { reservation_group_id: "g" }),
    ]);
    try {
      fixture.db.exec("CREATE INDEX slot_status_group_probe ON slots(reservation_group_id)");
      const read = fixture.read();
      assert.equal(JSON.parse(read.anchor_json).status, status);
      assert.equal(read.group_json, "[]");
      const denied = selectSingleReservedReleaseSnapshot("ev", "s0", read);
      assert.deepEqual(denied, { ok: false, message: status === null
        ? "指定した枠の状態が変わりました。再試行してください。"
        : "予約中の枠だけ解放できます。" });
      // The same group with a valid reserved anchor must still expose the
      // non-reserved sibling, and reject the whole group rather than release a subset.
      const siblingRead = fixture.read("s1");
      const rows = JSON.parse(siblingRead.group_json);
      assert.equal(rows.length, 20);
      assert.equal(rows.find(row => row.id === "s0").status, status);
      assert.ok(rows.every(row => row.event_id === "ev" && row.reservation_group_id === "g "));
      assert.equal(selectSingleReservedReleaseSnapshot("ev", "s1", siblingRead).ok, false);
    } finally { fixture.close(); }
  }
});

test("SA-060: anchor group changes and a missing anchor in group are rejected", () => {
  const db = setup([slot("s0"), slot("s1")]);
  try {
    const read = db.read();
    const anchor = JSON.parse(read.anchor_json);
    assert.equal(selectSingleReservedReleaseSnapshot("ev", "s0", {
      ...read, anchor_json: JSON.stringify({ ...anchor, version: anchor.version + 1 }),
    }).ok, false);
    assert.equal(selectSingleReservedReleaseSnapshot("ev", "s0", {
      ...read, group_json: JSON.stringify([slot("s1")]),
    }).ok, false);
    assert.equal(selectSingleReservedReleaseSnapshot("ev", "s0", {
      ...read, group_json: JSON.stringify([slot("s0"), slot("s0")]),
    }).ok, false);
  } finally { db.close(); }
});
test("SA-060: SQL is read-only with eight bound inputs; no route activation", () => {
  assert.match(SLOT_SINGLE_RELEASE_SNAPSHOT_SQL, /^SELECT\b/);
  assert.equal((SLOT_SINGLE_RELEASE_SNAPSHOT_SQL.match(/\?/g) ?? []).length, 8);
  assert.doesNotMatch(SLOT_SINGLE_RELEASE_SNAPSHOT_SQL, /\b(INSERT|UPDATE|DELETE)\b/i);
  const index = new URL("../src/routes/manage/index.ts", import.meta.url);
  // The module is intentionally not imported into the live manage router.
  return import("node:fs/promises").then(({ readFile }) =>
    readFile(index, "utf8").then(source =>
      assert.doesNotMatch(source, /slotSingleReleaseSnapshot/)));
});

test("SA-060 U04: complete audit before-images and exact anchor/group agreement", () => {
  const anchor = slot("s0"), sibling = slot("s1");
  const choose = (a, rows) => selectSingleReservedReleaseSnapshot("ev", "s0", {
    anchor_json: JSON.stringify(a), group_json: JSON.stringify(rows),
  });
  const changed = { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  const legacy = { ...sibling, slot_label: " 日本語 ", display_name: " ", start_time: -1,
    sort_order: -3, reserved_x_id_snapshot: "", video_id: "" };
  assert.deepEqual(choose(anchor,[anchor,legacy]), {ok:true,rows:[anchor,legacy]});
  for (const field of columns) {
    const incomplete = {...sibling};
    delete incomplete[field];
    assert.deepEqual(choose(anchor,[anchor,incomplete]),changed,field);
    const missingAnchor = {...anchor};
    delete missingAnchor[field];
    assert.deepEqual(choose(missingAnchor,[anchor,sibling]),changed,field);
  }
  for (const changes of [
    { extra: "unprojected" }, { display_name: 42 }, { slot_label: [] },
    { reserved_x_id_snapshot: false }, { video_id: {} }, { start_time: 1.25 },
    { start_time: Number.MAX_SAFE_INTEGER + 1 }, { sort_order: 1.5 },
    { updated_at: Number.MAX_SAFE_INTEGER + 1 }, { version: -1 },
  ]) {
    assert.deepEqual(choose(anchor,[anchor,{...sibling,...changes}]),changed);
    assert.deepEqual(choose({...anchor,...changes},[anchor,sibling]),changed);
  }
  for (const changes of [
    { display_name: "Other" }, { slot_label: "Other" },
    { reserved_x_id_snapshot: "other" }, { video_id: "v1" },
    { start_time: 60 }, { sort_order: 1 },
  ]) assert.deepEqual(choose(anchor,[{...anchor,...changes},sibling]),changed);
  // Invalid receipt is rejected even if the bad row is the 21st sentinel.
  const over = Array.from({length:21},(_,i)=>slot("s"+i));
  assert.equal(choose(anchor,over).message,"一度に解放できる枠は 20 件までです。");
  over[20].start_time = 0.5;
  assert.deepEqual(choose(anchor,over),changed);
  const solo = slot("s0",{reservation_group_id:null,slot_label:"\u3000"});
  assert.deepEqual(choose(solo,[]),{ok:true,rows:[solo]});
  assert.deepEqual(choose({...solo,sort_order:0.5},[]),changed);
});

test("MIG-0656 L1: active grouped anchor with empty group_json returns state-changed retry message", () => {
  const anchor = slot("s0", { reservation_group_id: "group" });
  const result = selectSingleReservedReleaseSnapshot("ev", "s0", {
    anchor_json: JSON.stringify(anchor),
    group_json: "[]",
  });
  assert.deepEqual(result, {
    ok: false,
    message: "指定した枠の状態が変わりました。再試行してください。",
  });
});

test("MIG-0656: malformed or empty anchor_json / group_json fails closed without throwing", () => {
  const changed = { ok: false, message: "指定した枠の状態が変わりました。再試行してください。" };
  for (const bad of ["", "{", "not-json"]) {
    assert.deepEqual(
      selectSingleReservedReleaseSnapshot("ev", "s0", { anchor_json: bad, group_json: "[]" }),
      changed,
    );
  }
  const anchor = slot("s0", { reservation_group_id: "group" });
  for (const bad of ["", "[", "not-json"]) {
    assert.deepEqual(
      selectSingleReservedReleaseSnapshot("ev", "s0", { anchor_json: JSON.stringify(anchor), group_json: bad }),
      changed,
    );
  }
});
