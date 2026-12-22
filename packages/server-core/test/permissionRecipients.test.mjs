import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@flamenode/db/schema";
import { loadNotifiableRecipientLinks } from "../src/video/permissionRecipients.ts";

function makeDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE "user" (id TEXT PRIMARY KEY, is_notification_enabled INTEGER);
    CREATE TABLE x_users (id TEXT PRIMARY KEY, approval_status TEXT);
    CREATE TABLE x_user_account_links (x_user_id TEXT, auth_user_id TEXT);
  `);
  const reads = [];
  const binding = {
    prepare(query) {
      reads.push(query);
      return {
        bind(...params) {
          return {
            async all() {
              return { results: sqlite.prepare(query).all(...params).map(row => ({ ...row })) };
            },
            async raw() {
              // Drizzle D1's select .all() decodes rows through the raw
              // array interface, not only the D1 all() object interface.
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
  return { sqlite, reads, db: drizzle(binding, { schema }) };
}

test("SA-082..084 notification links: empty input causes no D1 read", async () => {
  const { sqlite, db, reads } = makeDb();
  try {
    assert.deepEqual(await loadNotifiableRecipientLinks(db, []), []);
    assert.equal(reads.length, 0);
  } finally {
    sqlite.close();
  }
});

test("SA-082..084 notification links: only approved X identities and opted-in users", async () => {
  const { sqlite, db, reads } = makeDb();
  try {
    const addUser = sqlite.prepare('INSERT INTO "user" (id, is_notification_enabled) VALUES (?, ?)');
    addUser.run("enabled", 1);
    addUser.run("disabled", 0);
    addUser.run("unset", null);
    const addX = sqlite.prepare("INSERT INTO x_users (id, approval_status) VALUES (?, ?)");
    addX.run("alice", "approved");
    addX.run("bob", "rejected");
    addX.run("carol", "pending");
    addX.run("dave", "approved");
    addX.run("eve", "approved");
    addX.run("frank", "approved");
    const addLink = sqlite.prepare("INSERT INTO x_user_account_links (x_user_id, auth_user_id) VALUES (?, ?)");
    addLink.run("alice", "enabled");
    addLink.run("bob", "enabled");
    addLink.run("carol", "enabled");
    addLink.run("dave", "disabled");
    addLink.run("eve", "unset");
    addLink.run("frank", "deleted-account");
    const actual = await loadNotifiableRecipientLinks(db, [
      "ALICE", "ALICE", "bob", "carol", "dave", "eve", "frank", "absent",
    ]);
    assert.deepEqual(actual, [{ x_user_id: "alice", auth_user_id: "enabled" }]);
    assert.equal(reads.length, 1, "one bounded recipient query for the batch");
    assert.match(reads[0], /json_each/i, "IDs are passed as a bound JSON array");
    assert.match(reads[0], /lower\(/i, "CURRENT case-insensitive selection retained");
  } finally {
    sqlite.close();
  }
});

test("SA-082..084 notification links: distinct approved auth links are not silently dropped", async () => {
  const { sqlite, db } = makeDb();
  try {
    sqlite.exec(`
      INSERT INTO "user" VALUES ('one', 1), ('two', 1);
      INSERT INTO x_users VALUES ('alice', 'approved');
      INSERT INTO x_user_account_links VALUES ('alice', 'one'), ('alice', 'two');
    `);
    const rows = await loadNotifiableRecipientLinks(db, ["alice", "alice"]);
    assert.deepEqual(rows.map(row => row.auth_user_id).sort(), ["one", "two"]);
  } finally {
    sqlite.close();
  }
});

test("SA-082..084 notification links: hostile X IDs are bound data and never widen recipients", async () => {
  const { sqlite, db, reads } = makeDb();
  try {
    sqlite.exec(`
      INSERT INTO "user" VALUES ('allowed', 1), ('private', 0);
      INSERT INTO x_users VALUES ('safe', 'approved'), ('hidden', 'approved');
      INSERT INTO x_user_account_links VALUES ('safe', 'allowed'), ('hidden', 'private');
    `);
    const hostile = "safe') OR 1=1 --";
    const rows = await loadNotifiableRecipientLinks(db, [
      hostile, "missing", "HIDDEN", "SAFE", "safe",
    ]);
    assert.deepEqual(rows, [{ x_user_id: "safe", auth_user_id: "allowed" }]);
    assert.equal(reads.length, 1, "a single parameterized D1 query must be used");
    assert.doesNotMatch(reads[0], /safe'\) OR 1=1/i, "hostile identifier must not enter SQL text");
  } finally {
    sqlite.close();
  }
});

test("SA-082..084 notification links: all invalid or disabled recipients return empty", async () => {
  const { sqlite, db, reads } = makeDb();
  try {
    sqlite.exec(`
      INSERT INTO "user" VALUES ('optout', 0), ('unknown', NULL);
      INSERT INTO x_users VALUES ('rejected', 'rejected'), ('optout', 'approved'),
        ('unknown', 'approved');
      INSERT INTO x_user_account_links VALUES ('rejected', 'optout'),
        ('optout', 'optout'), ('unknown', 'unknown');
    `);
    assert.deepEqual(
      await loadNotifiableRecipientLinks(db, ["rejected", "optout", "unknown", "unlinked"]),
      [],
    );
    assert.equal(reads.length, 1);
  } finally {
    sqlite.close();
  }
});


test("SA-082..084 notification links: rejects oversized xids before JSON and D1 reads", async () => {
  const { sqlite, db, reads } = makeDb();
  try {
    const excessive = Array.from({ length: 101 }, (_, i) => `recipient_${i}`);
    await assert.rejects(
      loadNotifiableRecipientLinks(db, excessive),
      /notification_recipient_batch_limit_exceeded/,
    );
    assert.equal(reads.length, 0);
    assert.deepEqual(await loadNotifiableRecipientLinks(db, excessive.slice(0, 100)), []);
    assert.equal(reads.length, 1, "100-item legal batch uses one bounded D1 query");
  } finally {
    sqlite.close();
  }
});

test("SA-082..084 notification links: scoped own-data receipts preserve recipient order and all legitimate links", async () => {
  const link=(x,auth)=>({x_user_id:x,auth_user_id:auth});
  const select=async(rows,ids=["ALICE","bob"])=>{
    let reads=0;
    const chain={from:()=>chain,innerJoin:()=>chain,where:async()=>{reads++;return rows;}};
    const db={select:()=>chain};
    try{return await loadNotifiableRecipientLinks(db,ids);}
    finally{assert.equal(reads,ids.length?1:0);}
  };
  const valid=[link("alice","one"),link("ALICE","two"),link("bob","one")];
  assert.deepEqual(await select(valid),valid);
  assert.deepEqual(await select([]),[]);
  assert.deepEqual(await select([link("É","one")],["É"]),[link("É","one")]);
  // Preserve the current downstream dedupe semantics instead of imposing a
  // new per-X fanout cap or deduplicating raw recipient identities here.
  assert.deepEqual(await select([valid[0],valid[0]]),[valid[0],valid[0]]);
  const many=Array.from({length:201},(_,i)=>link("alice","user_"+i));
  assert.deepEqual(await select(many),many);
  let touched=0;
  const getter={auth_user_id:"one",get x_user_id(){touched++;return "alice";}};
  const indexGetter=[];
  Object.defineProperty(indexGetter,"0",{get(){touched++;return valid[0];}});
  const inherited=new Array(1);
  Object.setPrototypeOf(inherited,Object.assign(Object.create(Array.prototype),{0:valid[0]}));
  const sparse=[valid[0],,valid[1]];
  for(const rows of [
    null,{},[null],[[]],[{}],[link("carol","three")],
    [link(" alice","one")],[link("@alice","one")],[link("é","one")],
    [link("alice",null)],[link("alice",42)],[{x_user_id:"alice"}],
    [Object.create(valid[0])],[getter],indexGetter,inherited,sparse,
    [new Proxy(valid[0],{getOwnPropertyDescriptor(){throw Error("PRIVATE_RECEIPT");}})],
  ]) {
    await assert.rejects(select(rows),{message:"notification_recipient_invalid_receipt"});
  }
  assert.equal(touched,0);
  const own=[{...valid[0],get unrelated(){touched++;throw Error("private");}}];
  own[Symbol.iterator]=function*(){touched++;yield link("foreign","private");};
  assert.deepEqual(await select(own),[valid[0]]);
  assert.equal(touched,0);
  const ids=["alice"];
  let resolve;
  const chain={from:()=>chain,innerJoin:()=>chain,where:()=>new Promise(r=>resolve=r)};
  const pending=loadNotifiableRecipientLinks({select:()=>chain},ids);
  ids[0]="foreign";
  resolve([link("foreign","private")]);
  await assert.rejects(pending,{message:"notification_recipient_invalid_receipt"});
});
