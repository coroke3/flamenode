import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@flamenode/db/schema";
import { loadPermissionMembersRead } from "../src/video/permissionMembersRead.ts";
import { loadPermissionGrantProfiles } from "../src/video/permissionProfiles.ts";

const columns = [
  "id", "video_id", "x_user_id", "name", "role", "comment",
  "order_index", "can_edit", "is_public_member",
  "edit_granted_by_auth_user_id", "edit_granted_at", "edit_updated_at",
];

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT);
    CREATE TABLE video_members (
    id TEXT PRIMARY KEY, video_id TEXT, x_user_id TEXT, name TEXT,
    role TEXT, comment TEXT, order_index INTEGER, can_edit INTEGER,
    is_public_member INTEGER, edit_granted_by_auth_user_id TEXT,
    edit_granted_at INTEGER, edit_updated_at INTEGER
  )`);
  const reads = [];
  const binding = {
    prepare(query) {
      reads.push(query);
      return {
        bind(...params) {
          return {
            async all() {
              return { results: sqlite.prepare(query).all(...params) };
            },
            async raw() {
              const statement = sqlite.prepare(query);
              statement.setReturnArrays(true);
              try {
                return statement.all(...params).map(row => [...row]);
              } finally {
                statement.setReturnArrays(false);
              }
            },
          };
        },
      };
    },
  };
  const add = sqlite.prepare(
    `INSERT INTO video_members (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
  );
  const insert = (id, videoId, xUserId, isPublic = 1, canEdit = 1) =>
    add.run(id, videoId, xUserId, id, null, null, 0, canEdit, isPublic, null, null, null);
  return { sqlite, reads, insert, db: drizzle(binding, { schema }) };
}

test("MIG-0650 shared member read casefolds, sorts public/editor before hidden, and isolates videos", async () => {
  const { sqlite, db, reads, insert } = fixture();
  try {
    insert("h2", "v1", "ALICE", 0, 0);
    insert("h1", "v1", "alice", 0, 1);
    insert("p", "v1", "Alice", 1, 0);
    insert("hiddenOther", "v1", "other", 0, 1);
    insert("foreign", "v2", "alice", 0, 1);
    const result = await loadPermissionMembersRead(db, "v1", ["@ALICE".replace("@", "")]);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.existingRows.length, 3);
    assert.deepEqual(result.rowsByXid.get("alice")?.map(row => row.id), ["p", "h1", "h2"]);
    assert.equal(result.currentHiddenEditorCount, 3, "hidden count covers all X identities on the selected video");
    assert.equal(reads.length, 1, "selected members and count share one snapshot");
    assert.match(reads[0], /json_each/i);
    assert.doesNotMatch(reads[0], /ALICE/);
  } finally { sqlite.close(); }
});

test("MIG-0650 shared member read treats hostile identifier as bound data", async () => {
  const { sqlite, db, reads, insert } = fixture();
  try {
    insert("p", "v1", "alice");
    const result = await loadPermissionMembersRead(db, "v1", ["alice') OR 1=1 --"]);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.existingRows.length, 0);
      assert.equal(result.currentHiddenEditorCount, 0);
    }
    assert.equal(reads.length, 1);
    assert.doesNotMatch(reads[0], /OR 1=1/);
  } finally { sqlite.close(); }
});

test("MIG-0650 shared member read rejects 201 selected rows before count query", async () => {
  const { sqlite, db, reads, insert } = fixture();
  try {
    for (let i = 0; i < 201; i++) insert(`member-${i}`, "v1", "alice");
    const result = await loadPermissionMembersRead(db, "v1", ["ALICE"]);
    assert.deepEqual(result, {
      ok: false,
      message: "同じ X ID の権限行が多すぎるため、安全に更新できません。重複データを整理してください。",
    });
    assert.equal(reads.length, 1, "overflow sentinel requires only one read");
  } finally { sqlite.close(); }
});

test("MIG-0650 shared member read with empty target performs no membership match", async () => {
  const { sqlite, db, reads, insert } = fixture();
  try {
    insert("p", "v1", "alice");
    const result = await loadPermissionMembersRead(db, "v1", []);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.existingRows, []);
      assert.equal(result.rowsByXid.size, 0);
      assert.equal(result.currentHiddenEditorCount, 0);
    }
    assert.equal(reads.length, 1, "empty selection still returns the count receipt");
  } finally { sqlite.close(); }
});

test("MIG-0650 shared member read returns hidden count for empty selection and 200/201 boundaries", async () => {
  const { sqlite, db, reads, insert } = fixture();
  try {
    for (let i = 0; i < 200; i++) insert("member-" + i, "v1", "alice", i % 2);
    insert("outside", "v1", "unselected", 0);
    insert("foreign", "v2", "alice", 0);
    const empty = await loadPermissionMembersRead(db, "v1", []);
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.existingRows, []);
    assert.equal(empty.currentHiddenEditorCount, 101);
    const full = await loadPermissionMembersRead(db, "v1", ["ALICE"]);
    assert.equal(full.ok, true);
    assert.equal(full.existingRows.length, 200);
    assert.equal(full.currentHiddenEditorCount, 101);
    assert.deepEqual(Object.keys(full.existingRows[0]).sort(), [...columns].sort(),
      "transport sentinel fields must never enter member audit rows");
    insert("overflow", "v1", "alice", 0);
    const overflow = await loadPermissionMembersRead(db, "v1", ["alice"]);
    assert.equal(overflow.ok, false);
    assert.equal(reads.length, 3);
  } finally { sqlite.close(); }
});

test("MIG-0650 shared member read fails closed on absent or contradictory count receipts", async () => {
  for (const receipts of [[], [{row_kind:1,hidden_count:null}],
    [{row_kind:1,hidden_count:-1}], [{row_kind:1,hidden_count:1.5}],
    [{row_kind:1,hidden_count:"1"}], [{row_kind:1,hidden_count:undefined}],
    [{row_kind:1,hidden_count:0},{row_kind:1,hidden_count:0}],
    [{row_kind:2,hidden_count:0}], [null]]) {
    let reads = 0;
    const db = { async all() { reads++; return receipts; } };
    await assert.rejects(loadPermissionMembersRead(db, "v1", ["alice"]),
      /permission_members_read_invalid_receipt/);
    assert.equal(reads, 1);
  }
});

test("MIG-0650 fused member read rejects inconsistent selected snapshots before planning", async () => {
  const member = {
    row_kind: 0, hidden_count: null, id: "m1", video_id: "v1",
    x_user_id: "ALICE", name: "Alice", role: null, comment: null,
    order_index: 0, can_edit: 1, is_public_member: 0,
    edit_granted_by_auth_user_id: null, edit_granted_at: null, edit_updated_at: null,
  };
  const count = n => ({ row_kind: 1, hidden_count: n });
  for (const receipts of [
    [{ ...member, video_id: "v2" }, count(1)],
    [member, { ...member }, count(2)],
    [{ ...member, x_user_id: null }, count(1)],
    [{ ...member, id: undefined }, count(1)],
    [{ ...member, name: undefined }, count(1)],
    [{ ...member, role: false }, count(1)],
    [{ ...member, order_index: NaN }, count(1)],
    [{ ...member, can_edit: "1" }, count(1)],
    [{ ...member, is_public_member: undefined }, count(1)],
    [{ ...member, edit_granted_at: Infinity }, count(1)],
    [{ ...member, edit_updated_at: undefined }, count(1)],
    [{ ...member, edit_granted_by_auth_user_id: 1 }, count(1)],
    [member, count(0)],
  ]) {
    let reads = 0;
    const db = { async all() { reads++; return receipts; } };
    await assert.rejects(loadPermissionMembersRead(db, "v1", ["alice"]),
      /permission_members_read_invalid_receipt/);
    assert.equal(reads, 1);
  }
  const valid = { ...member, future_transport_field: "not a member column" };
  const result = await loadPermissionMembersRead({ async all() { return [count(2), valid]; } },
    "v1", ["alice"]);
  assert.equal(result.ok, true);
  assert.equal(result.currentHiddenEditorCount, 2);
  assert.deepEqual(Object.keys(result.existingRows[0]).sort(), [...columns].sort());
  assert.equal(result.rowsByXid.get("alice")[0].id, "m1");
});

test("MIG-0650 Hono fused read preserves member/count and bounded grant-profile results", async () => {
  const { sqlite, db, reads, insert } = fixture();
  try {
    sqlite.exec("INSERT INTO x_users VALUES ('alice','approved'), ('ALICE','rejected'), ('bob',NULL), ('other','pending')");
    insert("m1","v1","alice",1,0);
    insert("m2","v1","bob",0,1);
    insert("unselected","v1","other",0,1);
    const original = await loadPermissionMembersRead(db,"v1",["alice","bob"]);
    const fused = await loadPermissionMembersRead(db,"v1",["alice","bob"],["alice","bob"]);
    assert.equal(fused.ok,true);
    const { grantProfiles, ...members } = fused;
    assert.deepEqual(members,original);
    assert.deepEqual(grantProfiles.map(r => [r.id,r.approval_status]).sort(),
      [["ALICE","rejected"],["alice","approved"],["bob",null]]);
    assert.equal(reads.length,2);
    assert.match(reads[1],/FROM x_users/);
    assert.match(reads[1],/LIMIT CASE WHEN/);
    for (let i=0;i<200;i++) insert("extra-"+i,"v1","alice",1,0);
    const overflow = await loadPermissionMembersRead(db,"v1",["alice"],["alice"]);
    assert.deepEqual(overflow,{ok:false,message:"同じ X ID の権限行が多すぎるため、安全に更新できません。重複データを整理してください。"});
    sqlite.exec("DROP TABLE x_users");
    const revokeOnly = await loadPermissionMembersRead(db,"v1",["bob"],[]);
    assert.equal(revokeOnly.ok,true);
    assert.deepEqual(revokeOnly.grantProfiles,[]);
    assert.doesNotMatch(reads.at(-1),/FROM x_users/);
    assert.equal(reads.length,4);
  } finally { sqlite.close(); }
});

test("MIG-0650 Hono fused read refuses contradictory or malformed grant-profile receipts", async () => {
  const count = {row_kind:1,hidden_count:0};
  const valid = {row_kind:2,id:"alice",name:"approved",hidden_count:null};
  for (const receipts of [
    [count,{...valid,id:null}],
    [count,{...valid,name:undefined}],
    [count,{...valid,hidden_count:0}],
    [count,valid,{...valid}],
    [count,valid,{...valid,id:"ALICE"},{...valid,id:"Alice"}],
  ]) {
    await assert.rejects(loadPermissionMembersRead({async all(){return receipts;}},"v1",["alice"],["alice"]),
      /permission_members_read_invalid_receipt/);
  }
  await assert.rejects(loadPermissionMembersRead({async all(){return [count,valid];}},"v1",["alice"],[]),
    /permission_members_read_invalid_receipt/);
});

test("MIG-0650 Hono fused read rejects rows outside the selected SQLite identity sets", async () => {
  const member = {
    row_kind: 0, hidden_count: null, id: "m1", video_id: "v1",
    x_user_id: "ALICE", name: "Alice", role: null, comment: null,
    order_index: 0, can_edit: 1, is_public_member: 1,
    edit_granted_by_auth_user_id: null, edit_granted_at: null, edit_updated_at: null,
  };
  const count = { row_kind: 1, hidden_count: 0 };
  const profile = { row_kind: 2, id: "ALIce", name: "approved", hidden_count: null };
  let reads = 0;
  const db = (receipts) => ({ async all() { reads++; return receipts; } });
  const cases = [
    [[member, count, profile], ["alice"], ["alice"], true],
    [[member, count, profile], ["ALICE", "bob"], ["Alice"], true],
    [[member, count], ["alice"], [], true],
    [[member, count], ["bob"], [], false],
    [[member, count], [], [], false],
    [[{ ...member, x_user_id: "@alice" }, count], ["alice"], [], false],
    [[{ ...member, x_user_id: " Alice " }, count], ["alice"], [], false],
    [[{ ...member, x_user_id: "BOB" }, count], ["alice", "bob"], [], true],
    [[member, count, { ...profile, id: "bob" }], ["alice", "bob"], ["alice"], false],
    [[member, count, { ...profile, id: "@alice" }], ["alice"], ["alice"], false],
    [[member, count, { ...profile, id: "alice " }], ["alice"], ["alice"], false],
    [[member, count, { ...profile, id: "other", name: "rejected" }], ["alice"], ["alice"], false],
    [[{ ...member, x_user_id: "K" }, count], ["k"], [], false],
    [[{ ...member, x_user_id: "K" }, count], ["K"], [], true],
    [[count, { ...profile, id: "K" }], ["k"], ["k"], false],
    [[count, { ...profile, id: "É" }], ["é"], ["é"], false],
    [[{ ...member, x_user_id: "A\u0000B" }, count], ["a\u0000b"], [], true],
    [[{ ...member, x_user_id: "A\u0000B" }, count], ["a"], [], false],
    [[count, { ...profile, id: "A\u0000B" }], ["a\u0000b"], ["a\u0000b"], true],
    [[count, { ...profile, id: "A\u0000B" }], ["a"], ["a"], false],
  ];
  for (const [receipts, xids, grants, ok] of cases) {
    const start = reads;
    const result = loadPermissionMembersRead(db(receipts), "v1", xids, grants);
    if (ok) assert.equal((await result).ok, true);
    else await assert.rejects(result, /permission_members_read_invalid_receipt/);
    assert.equal(reads - start, 1);
  }
  // Capture the selected IDs before the asynchronous provider returns.
  const xids = ["alice"], grants = ["alice"];
  let finish;
  const pending = loadPermissionMembersRead({ all() {
    reads++; return new Promise(resolve => { finish = resolve; });
  } }, "v1", xids, grants);
  xids[0] = "bob"; grants[0] = "bob";
  finish([member, count, profile]);
  const snapshot = await pending;
  assert.equal(snapshot.ok, true);
  assert.deepEqual(snapshot.grantProfiles, [{id: "ALIce", approval_status: "approved"}]);
  // The legacy non-fused caller retains its current response and read path.
  assert.equal((await loadPermissionMembersRead(db([member, count]), "v1", ["alice"])).ok, true);
});

test("MIG-0650 Hono fused receipt scope follows real SQLite ASCII folding, not domain normalization", async () => {
  const { sqlite, db, reads, insert } = fixture();
  try {
    const values = ["ALICE", "alice", "Bob", "@alice", " alice", "alice ",
      "K", "K", "k", "É", "é", "İ", "i", "漢", "🙂", "A\u0000B", "a\u0000b", "a"];
    for (const [i, value] of values.entries()) {
      insert("m-" + i, "v1", value);
      sqlite.prepare("INSERT INTO x_users VALUES (?, 'approved')").run(value);
    }
    // Some node:sqlite versions convert TEXT with embedded NUL to a
    // shortened JS string even though SQL preserves the complete bytes.
    // Detect precisely that local adapter behavior; never relax the fused
    // decoder's scope check to make a lossy receipt pass.
    const nulProbe = "A\u0000B";
    const probe = sqlite.prepare(
      "SELECT CAST(? AS TEXT) AS value, hex(CAST(? AS TEXT)) AS bytes",
    ).get(nulProbe, nulProbe);
    assert.equal(probe.bytes, "410042");
    assert.ok(probe.value === nulProbe || probe.value === "A");
    const adapterTruncatesNul = probe.value === "A";
    for (const value of values) {
      const expectedMembers = sqlite.prepare("SELECT id FROM video_members WHERE lower(x_user_id)=lower(?)").all(value).map(r=>r.id).sort();
      const expectedProfiles = sqlite.prepare("SELECT id FROM x_users WHERE lower(id)=lower(?) LIMIT 2").all(value).map(r=>r.id).sort();
      if (value.includes("\u0000")) {
        // Byte-safe SQL evidence: both distinct case variants survive and
        // the plain prefix is not part of this selection.
        const memberBytes = sqlite.prepare("SELECT hex(x_user_id) AS bytes FROM video_members WHERE lower(x_user_id)=lower(?)").all(value).map(r=>r.bytes).sort();
        const profileBytes = sqlite.prepare("SELECT hex(id) AS bytes FROM x_users WHERE lower(id)=lower(?) LIMIT 2").all(value).map(r=>r.bytes).sort();
        assert.deepEqual(memberBytes, ["410042", "610062"]);
        assert.deepEqual(profileBytes, ["410042", "610062"]);
        if (adapterTruncatesNul) {
          await assert.rejects(
            loadPermissionMembersRead(db, "v1", [value], [value]),
            /permission_members_read_invalid_receipt/,
            "lossy native SQLite receipt must fail closed",
          );
          continue;
        }
      }
      const result = await loadPermissionMembersRead(db, "v1", [value], [value]);
      assert.equal(result.ok,true);
      assert.deepEqual(result.existingRows.map(row=>row.id).sort(),expectedMembers);
      assert.deepEqual(result.grantProfiles.map(row=>row.id).sort(),expectedProfiles);
    }
    assert.equal(reads.length,values.length);
  } finally { sqlite.close(); }
});

test("MIG-0650 Hono fused read preserves ordered grant-profile parity across SQLite scan plans", async () => {
  for (const indexed of [false, true]) {
    for (const reverse of [false, true]) {
      const { sqlite, db, reads, insert } = fixture();
      try {
        sqlite.exec("INSERT INTO x_users VALUES ('alice','approved'),('ALICE','pending'),('Alice',NULL),('aLiCe','rejected'),('bob','approved'),('BOB','pending'),('other','approved')");
        if (indexed) {
          sqlite.exec("CREATE INDEX fixture_profile_fold ON x_users(lower(id),approval_status); CREATE INDEX fixture_member_fold ON video_members(video_id,lower(x_user_id))");
        }
        sqlite.exec("PRAGMA reverse_unordered_selects=" + (reverse ? "ON" : "OFF"));
        const selected = ["alice", "bob", "missing"];
        for (const count of [0, 200, 201]) {
          sqlite.exec("DELETE FROM video_members");
          for (let i = 0; i < count; i++) insert("m-" + i, "v1", i % 2 ? "alice" : "ALICE", i % 2);
          insert("foreign", "v2", "alice", 0);
          for (const grants of [[], ["alice"], ["alice", "bob"], ["missing"]]) {
            const context = JSON.stringify({ indexed, reverse, count, grants });
            const before = reads.length;
            const legacyMembers = await loadPermissionMembersRead(db, "v1", selected);
            const legacyProfiles = legacyMembers.ok ? await loadPermissionGrantProfiles(db, grants) : [];
            assert.equal(reads.length - before, 1 + (legacyMembers.ok && grants.length ? 1 : 0), context);
            const beforeFused = reads.length;
            const fused = await loadPermissionMembersRead(db, "v1", selected, grants);
            assert.equal(reads.length - beforeFused, 1, context);
            if (!legacyMembers.ok) {
              assert.deepEqual(fused, legacyMembers, context);
              continue;
            }
            assert.equal(fused.ok, true, context);
            const { grantProfiles, ...members } = fused;
            // Do not sort: the legacy profile vector is consumed in order by preflight.
            assert.deepEqual(grantProfiles, legacyProfiles, context);
            assert.deepEqual(members, legacyMembers, context);
          }
        }
      } finally { sqlite.close(); }
    }
  }
});
