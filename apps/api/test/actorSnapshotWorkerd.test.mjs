import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = address.port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function stopTree(child) {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => resolve();
    child.once("exit", done);
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolve();
    }, 2500);
  });
}

test("U04a-U04h: local workerd/D1 actor history, bounded reader, lease retention, measurements and backfill", { timeout: 120_000 }, async () => {
  const loggerSource = fs.readFileSync(path.join(REPO_ROOT, "packages/server-core/src/audit/logger.ts"), "utf8");
  assert.match(loggerSource, /discord_id: row\.discord_id \?\? null,[\s\S]*discord_name: row\.discord_name \?\? null,[\s\S]*x_user_id: row\.active_x_user_id \?\? null,[\s\S]*x_name: row\.x_name \?\? null,[\s\S]*icon_url: row\.x_icon_url \|\| row\.user_image \|\| null/);

  const wranglerBin = path.join(REPO_ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  assert.ok(fs.existsSync(wranglerBin), "wrangler CLI missing from root node_modules");
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-u04a-workerd-"));
  const stateDir = path.join(workDir, "state");
  const workerPath = path.join(workDir, "worker.mjs");
  const configPath = path.join(workDir, "wrangler.toml");
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;

  const workerSource = [
    "const actorSnapshotFromRow = row => ({",
    "  discord_id: row.discord_id ?? null,",
    "  discord_name: row.discord_name ?? null,",
    "  x_user_id: row.active_x_user_id ?? null,",
    "  x_name: row.x_name ?? null,",
    "  icon_url: row.x_icon_url || row.user_image || null,",
    "});",
    "const sourceSql = 'SELECT u.discord_id AS discord_id, u.name AS discord_name, u.active_x_user_id, u.image AS user_image, x.x_name, x.icon_url AS x_icon_url FROM u04a_user u LEFT JOIN u04a_x_users x ON x.id = u.active_x_user_id WHERE u.id = ?';",
    "const versionsSql = 'SELECT u.actor_snapshot_version AS user_version, COALESCE(x.actor_snapshot_version, -1) AS x_version FROM u04a_user u LEFT JOIN u04a_x_users x ON x.id = u.active_x_user_id WHERE u.id = ?';",
    "const historySql = 'SELECT u.discord_id AS discord_id, u.name AS discord_name, u.active_x_user_id, u.image AS user_image, x.x_name, x.icon_url AS x_icon_url FROM u04a_user_history u LEFT JOIN u04a_x_users_history x ON x.id = u.active_x_user_id AND x.version = ? WHERE u.id = ? AND u.version = ?';",
    "const historyByRefSql = 'SELECT u.discord_id AS discord_id, u.name AS discord_name, u.active_x_user_id, u.image AS user_image, x.x_name, x.icon_url AS x_icon_url FROM u04a_actor_history_refs r JOIN u04a_user_history u ON u.version = r.user_version LEFT JOIN u04a_x_users_history x ON x.version = r.x_version AND x.id = u.active_x_user_id WHERE r.id = ?';",
    "const historyListSql = 'SELECT r.id AS actor_ref_id, u.name AS discord_name, u.active_x_user_id AS x_user_id, x.x_name AS x_name FROM u04a_actor_history_refs r JOIN u04a_user_history u ON u.version = r.user_version LEFT JOIN u04a_x_users_history x ON x.version = r.x_version AND x.id = u.active_x_user_id WHERE r.id = ?';",
    "const leaseAcquireSql = 'INSERT INTO u04a_actor_history_leases (id, user_version, x_version, expires_at) SELECT ?, u.actor_snapshot_version, COALESCE(x.actor_snapshot_version, -1), NULL FROM u04a_user u LEFT JOIN u04a_x_users x ON x.id = u.active_x_user_id WHERE u.id = ?';",
    "const leaseAcquireExpiringSql = 'INSERT INTO u04a_actor_history_leases (id, user_version, x_version, expires_at) SELECT ?, u.actor_snapshot_version, COALESCE(x.actor_snapshot_version, -1), 100 FROM u04a_user u LEFT JOIN u04a_x_users x ON x.id = u.active_x_user_id WHERE u.id = ?';",
    "const cleanupUserHistorySql = 'DELETE FROM u04a_user_history WHERE version = ? AND NOT EXISTS (SELECT 1 FROM u04a_user u WHERE u.actor_snapshot_version = u04a_user_history.version) AND NOT EXISTS (SELECT 1 FROM u04a_actor_history_refs r WHERE r.user_version = u04a_user_history.version) AND NOT EXISTS (SELECT 1 FROM u04a_actor_history_leases l WHERE l.user_version = u04a_user_history.version AND (l.expires_at IS NULL OR l.expires_at > ?))';",
    "const cleanupXHistorySql = 'DELETE FROM u04a_x_users_history WHERE version = ? AND NOT EXISTS (SELECT 1 FROM u04a_x_users x WHERE x.actor_snapshot_version = u04a_x_users_history.version) AND NOT EXISTS (SELECT 1 FROM u04a_actor_history_refs r WHERE r.x_version = u04a_x_users_history.version) AND NOT EXISTS (SELECT 1 FROM u04a_actor_history_leases l WHERE l.x_version = u04a_x_users_history.version AND (l.expires_at IS NULL OR l.expires_at > ?))';",
    "const historyBytesSql = 'SELECT typeof(u.discord_id) AS discord_id_type, hex(CAST(u.discord_id AS BLOB)) AS discord_id_hex, typeof(u.name) AS discord_name_type, hex(CAST(u.name AS BLOB)) AS discord_name_hex, typeof(u.active_x_user_id) AS active_x_user_id_type, hex(CAST(u.active_x_user_id AS BLOB)) AS active_x_user_id_hex, typeof(u.image) AS user_image_type, hex(CAST(u.image AS BLOB)) AS user_image_hex, typeof(x.x_name) AS x_name_type, hex(CAST(x.x_name AS BLOB)) AS x_name_hex, typeof(x.icon_url) AS x_icon_url_type, hex(CAST(x.icon_url AS BLOB)) AS x_icon_url_hex FROM u04a_user_history u LEFT JOIN u04a_x_users_history x ON x.id = u.active_x_user_id AND x.version = ? WHERE u.id = ? AND u.version = ?';",
    "const captureSql = 'INSERT INTO audit_actor_snapshots_u04a (id, discord_id, discord_name, active_x_user_id, user_image, x_name, x_icon_url, user_version, x_version) SELECT ?, u.discord_id, u.name, u.active_x_user_id, u.image, x.x_name, x.icon_url, u.actor_snapshot_version, COALESCE(x.actor_snapshot_version, -1) FROM u04a_user u LEFT JOIN u04a_x_users x ON x.id = u.active_x_user_id WHERE u.id = ? AND u.actor_snapshot_version = ? AND COALESCE(x.actor_snapshot_version, -1) = ?';",
    "const sourceBytesSql = 'SELECT typeof(u.discord_id) AS discord_id_type, hex(CAST(u.discord_id AS BLOB)) AS discord_id_hex, typeof(u.name) AS discord_name_type, hex(CAST(u.name AS BLOB)) AS discord_name_hex, typeof(u.active_x_user_id) AS active_x_user_id_type, hex(CAST(u.active_x_user_id AS BLOB)) AS active_x_user_id_hex, typeof(u.image) AS user_image_type, hex(CAST(u.image AS BLOB)) AS user_image_hex, typeof(x.x_name) AS x_name_type, hex(CAST(x.x_name AS BLOB)) AS x_name_hex, typeof(x.icon_url) AS x_icon_url_type, hex(CAST(x.icon_url AS BLOB)) AS x_icon_url_hex FROM u04a_user u LEFT JOIN u04a_x_users x ON x.id = u.active_x_user_id WHERE u.id = ?';",
    "const snapshotBytesSql = 'SELECT typeof(discord_id) AS discord_id_type, hex(CAST(discord_id AS BLOB)) AS discord_id_hex, typeof(discord_name) AS discord_name_type, hex(CAST(discord_name AS BLOB)) AS discord_name_hex, typeof(active_x_user_id) AS active_x_user_id_type, hex(CAST(active_x_user_id AS BLOB)) AS active_x_user_id_hex, typeof(user_image) AS user_image_type, hex(CAST(user_image AS BLOB)) AS user_image_hex, typeof(x_name) AS x_name_type, hex(CAST(x_name AS BLOB)) AS x_name_hex, typeof(x_icon_url) AS x_icon_url_type, hex(CAST(x_icon_url AS BLOB)) AS x_icon_url_hex FROM audit_actor_snapshots_u04a WHERE id = ?';",
    "async function run(db, sql, params = []) { const statement = db.prepare(sql); const bound = params.length ? statement.bind(...params) : statement; const r = await bound.run(); if (r.success !== true) throw new Error('D1 run failed'); return Number(r.meta?.changes ?? 0); }",
    "async function runMeta(db, sql, params = []) { const statement = db.prepare(sql); const bound = params.length ? statement.bind(...params) : statement; const r = await bound.run(); if (r.success !== true) throw new Error('D1 metric run failed'); return r.meta ?? {}; }",
    "async function all(db, sql, params = []) { const statement = db.prepare(sql); const bound = params.length ? statement.bind(...params) : statement; const r = await bound.all(); if (r.success !== true || !Array.isArray(r.results)) throw new Error('D1 all failed'); return r.results; }",
    "async function probeBackfill(db) {",
    "  // Disposable tables only: seed legacy rows before installing history triggers.",
    "  await run(db, 'CREATE TABLE u04f_seq (id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL CHECK(typeof(n)=\\'integer\\' AND n BETWEEN 0 AND 9007199254740991))');",
    "  await run(db, 'INSERT INTO u04f_seq VALUES (1,0)');",
    "  const shapes = [",
    "    { table: 'u04f_user', fields: ['id','discord_id','name','active_x_user_id','image'], definition: 'id TEXT PRIMARY KEY, discord_id TEXT, name TEXT, active_x_user_id TEXT, image TEXT' },",
    "    { table: 'u04f_x', fields: ['id','x_name','icon_url'], definition: 'id TEXT PRIMARY KEY, x_name TEXT NOT NULL, icon_url TEXT' },",
    "  ];",
    "  for (const {table,fields,definition} of shapes) {",
    "    await run(db, 'CREATE TABLE '+table+' ('+definition+', actor_snapshot_version INTEGER NOT NULL DEFAULT 0)');",
    "    await run(db, 'CREATE TABLE '+table+'_history (version INTEGER PRIMARY KEY,'+fields.join(',')+')');",
    "  }",
    "  await run(db, \"INSERT INTO u04f_x (id,x_name,icon_url) VALUES ('legacy',CAST(X'FF8000C3' AS TEXT),X'FF8000C3'),('racing','before','icon'),('failed','retry','icon')\");",
    "  await run(db, \"INSERT INTO u04f_user (id,discord_id,name,active_x_user_id,image) VALUES ('legacy-user','d',CAST(X'EFBBBF610062' AS TEXT),'legacy',?),('deleted','old','old',NULL,NULL),('noop',NULL,'same',NULL,NULL)\", ['u'.repeat(100000)]);",
    "  for (const {table,fields} of shapes) {",
    "    const cols=fields.join(',');",
    "    const changed=fields.map(c=>'OLD.'+c+' IS NOT NEW.'+c).join(' OR ');",
    "    for (const [kind,event] of [['insert','INSERT'],['update','UPDATE OF '+cols]]) {",
    "      const when=kind==='update'?' WHEN '+changed:'';",
    "      await run(db, \"CREATE TRIGGER \"+table+\"_\"+kind+\" AFTER \"+event+\" ON \"+table+when+\" BEGIN SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM u04f_seq WHERE id=1 AND typeof(n)='integer' AND n>=0 AND n<9007199254740991) THEN RAISE(ABORT,'ACTOR_VERSION_UNAVAILABLE') END; UPDATE u04f_seq SET n=n+1 WHERE id=1; UPDATE \"+table+\" SET actor_snapshot_version=(SELECT n FROM u04f_seq WHERE id=1) WHERE id=NEW.id; INSERT INTO \"+table+\"_history (version,\"+cols+\") SELECT actor_snapshot_version,\"+cols+\" FROM \"+table+\" WHERE id=NEW.id; END\");",
    "    }",
    "  }",
    "  await run(db, 'CREATE TABLE u04f_failure (v INTEGER CHECK(v=1))');",
    "  const seq=async()=>Number((await all(db,'SELECT n FROM u04f_seq WHERE id=1'))[0].n);",
    "  const version=async(table,id)=>Number((await all(db,'SELECT actor_snapshot_version AS v FROM '+table+' WHERE id=?',[id]))[0].v);",
    "  const count=async(table)=>Number((await all(db,'SELECT COUNT(*) AS n FROM '+table+'_history'))[0].n);",
    "  const snapshot=async(table,id)=> {",
    "    const shape=shapes.find(x=>x.table===table);",
    "    const cols=shape.fields.join(',');",
    "    const raw=shape.fields.flatMap(c=>['typeof('+c+') AS '+c+'_type','hex(CAST('+c+' AS BLOB)) AS '+c+'_hex']).join(',');",
    "    const v=await version(table,id);",
    "    const live=(await all(db,'SELECT '+cols+','+raw+' FROM '+table+' WHERE id=?',[id]))[0];",
    "    const history=(await all(db,'SELECT '+cols+','+raw+' FROM '+table+'_history WHERE version=?',[v]))[0];",
    "    return {v,match:JSON.stringify(live)===JSON.stringify(history),history};",
    "  };",
    "  async function backfill(table,id,fail=false) {",
    "    const cols=shapes.find(x=>x.table===table).fields.join(',');",
    "    // One ID-bound batch; all three operations share the same pending-row predicate.",
    "    // A concurrent normal writer that already allocated a version makes this a no-op.",
    "    const pending='id=? AND actor_snapshot_version=0';",
    "    const statements=[",
    "      db.prepare('UPDATE u04f_seq SET n=n+1 WHERE id=1 AND EXISTS(SELECT 1 FROM '+table+' WHERE '+pending+')').bind(id),",
    "      db.prepare('INSERT INTO '+table+'_history (version,'+cols+') SELECT (SELECT n FROM u04f_seq WHERE id=1),'+cols+' FROM '+table+' WHERE '+pending).bind(id),",
    "      db.prepare('UPDATE '+table+' SET actor_snapshot_version=(SELECT n FROM u04f_seq WHERE id=1) WHERE '+pending).bind(id),",
    "    ];",
    "    if(fail)statements.push(db.prepare('INSERT INTO u04f_failure(v) VALUES (2)'));",
    "    try {",
    "      const results=await db.batch(statements);",
    "      return results.every(r=>r.success===true);",
    "    } catch { return false; }",
    "  }",
    "  const initialZero=(await seq())===0 && (await count('u04f_user'))===0 && (await count('u04f_x'))===0;",
    "  await run(db,\"UPDATE u04f_x SET x_name='changed' WHERE id='racing'\");",
    "  await run(db,\"UPDATE u04f_user SET name=name WHERE id='noop'\");",
    "  await run(db,\"DELETE FROM u04f_user WHERE id='deleted'\");",
    "  await run(db,\"INSERT INTO u04f_user (id,discord_id,name) VALUES ('deleted','new','new')\");",
    "  const writerVersions=[await version('u04f_x','racing'),await version('u04f_user','deleted')];",
    "  const prefilled=writerVersions.every(v=>v>0) && (await version('u04f_user','noop'))===0 && (await seq())===2;",
    "  const first=await backfill('u04f_x','legacy');",
    "  const old=await snapshot('u04f_x','legacy');",
    "  const beforeReplay=await seq();",
    "  const replay=(await backfill('u04f_x','legacy'))&&(await backfill('u04f_x','racing'))&&(await backfill('u04f_user','deleted'));",
    "  const replayStable=(await seq())===beforeReplay && (await version('u04f_x','racing'))===writerVersions[0] && (await version('u04f_user','deleted'))===writerVersions[1];",
    "  const beforeFailure={seq:await seq(),count:await count('u04f_x')};",
    "  const failed=!(await backfill('u04f_x','failed',true));",
    "  const rollback=failed && (await seq())===beforeFailure.seq && (await count('u04f_x'))===beforeFailure.count && (await version('u04f_x','failed'))===0;",
    "  const retry=await backfill('u04f_x','failed');",
    "  const user=await backfill('u04f_user','legacy-user');",
    "  const beforeConcurrent=await seq();",
    "  const concurrent=await Promise.all([backfill('u04f_user','noop'),backfill('u04f_user','noop')]);",
    "  const concurrentOnce=concurrent.every(Boolean) && (await seq())===beforeConcurrent+1;",
    "  const current=[];",
    "  for(const [table,ids] of [['u04f_user',['legacy-user','deleted','noop']],['u04f_x',['legacy','racing','failed']]]) {",
    "    for(const id of ids)current.push(await snapshot(table,id));",
    "  }",
    "  const versionsDistinct=current.every(x=>x.v>0) && new Set(current.map(x=>x.v)).size===6;",
    "  const rawAndDecoded=current.every(x=>x.match);",
    "  const rawLegacy=old.history.x_name_type==='text' && old.history.x_name_hex==='FF8000C3' && old.history.icon_url_type==='blob' && old.history.icon_url_hex==='FF8000C3';",
    "  const userLegacy=current[0].history.name_hex==='EFBBBF610062' && current[0].history.image_hex.length===200000;",
    "  await run(db,\"UPDATE u04f_x SET x_name='after-backfill', icon_url='new' WHERE id='legacy'\");",
    "  const oldRow=(await all(db,'SELECT typeof(x_name) AS name_type,hex(CAST(x_name AS BLOB)) AS name_hex,typeof(icon_url) AS icon_type,hex(CAST(icon_url AS BLOB)) AS icon_hex FROM u04f_x_history WHERE version=?',[old.v]))[0];",
    "  const retained=oldRow?.name_type==='text'&&oldRow?.name_hex==='FF8000C3'&&oldRow?.icon_type==='blob'&&oldRow?.icon_hex==='FF8000C3'&&(await version('u04f_x','legacy'))>old.v&&(await snapshot('u04f_x','legacy')).match;",
    "  return {initialZero,prefilled,first,replay,replayStable,rollback,retry,user,concurrentOnce,versionsDistinct,rawAndDecoded,rawLegacy,userLegacy,retained,sequence:await seq(),historyRows:(await count('u04f_user'))+(await count('u04f_x')),productionRowsScanned:0};",
    "}",
    "async function probePendingBackfill(db) {",
    "  // A separate disposable actor table with the baseline's ordinary rowid/TEXT PK shape.",
    "  // Keep the target identity entirely in SQL; never bind a decoded legacy ID or a JS Number rowid.",
    "  await run(db, 'CREATE TABLE u04g_actor (id TEXT PRIMARY KEY NOT NULL, label TEXT NOT NULL, image TEXT, actor_snapshot_version INTEGER NOT NULL DEFAULT 0)');",
    "  await run(db, 'CREATE TABLE u04g_history (version INTEGER PRIMARY KEY, id TEXT, label TEXT, image TEXT)');",
    "  await run(db, \"CREATE TABLE u04g_seq (id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL CHECK(typeof(n)='integer' AND n BETWEEN 0 AND 9007199254740991))\");",
    "  await run(db, 'INSERT INTO u04g_seq VALUES(1,0)');",
    "  await run(db, 'CREATE TABLE u04g_failure (v INTEGER CHECK(v=1))');",
    "  await run(db, 'CREATE INDEX u04g_pending_actor ON u04g_actor(actor_snapshot_version) WHERE actor_snapshot_version=0');",
    "  await run(db, \"INSERT INTO u04g_actor(rowid,id,label,image) VALUES(-9223372036854775808,'','empty',CAST(X'FF8000C3' AS TEXT)),(-3,'A','text-A',CAST(X'FF8000C3' AS TEXT)),(-1,X'41','blob-A',CAST(X'FF8000C3' AS TEXT)),(0,CAST(X'FF' AS TEXT),'malformed',CAST(X'FF8000C3' AS TEXT)),(1,CAST(X'EFBFBD' AS TEXT),'replacement',CAST(X'FF8000C3' AS TEXT)),(9007199254740993,CAST(X'610062' AS TEXT),'NUL',CAST(X'FF8000C3' AS TEXT)),(9223372036854775806,CAST(X'EFBBBF61' AS TEXT),'BOM',CAST(X'FF8000C3' AS TEXT)),(9223372036854775807,?,'large',CAST(X'FF8000C3' AS TEXT))\", ['L'.repeat(100000)]);",
    "  const pick='SELECT rowid FROM u04g_actor WHERE actor_snapshot_version=0 ORDER BY rowid LIMIT 1';",
    "  const pending='rowid=('+pick+') AND actor_snapshot_version=0';",
    "  const statements=[",
    "    'UPDATE u04g_seq SET n=n+1 WHERE id=1 AND EXISTS(SELECT 1 FROM u04g_actor WHERE actor_snapshot_version=0)',",
    "    'INSERT INTO u04g_history(version,id,label,image) SELECT (SELECT n FROM u04g_seq WHERE id=1),id,label,image FROM u04g_actor WHERE '+pending,",
    "    'UPDATE u04g_actor SET actor_snapshot_version=(SELECT n FROM u04g_seq WHERE id=1) WHERE '+pending,",
    "  ];",
    "  const plans=await Promise.all([pick,...statements].map(sql=>all(db,'EXPLAIN QUERY PLAN '+sql)));",
    "  const indexed=plans.every(plan=>plan.some(r=>String(r.detail).includes('u04g_pending_actor')) && !plan.some(r=>String(r.detail).includes('TEMP B-TREE')));",
    "  const locators=(await all(db,'SELECT CAST(rowid AS TEXT) AS locator FROM u04g_actor WHERE actor_snapshot_version=0 ORDER BY rowid LIMIT 8')).map(r=>r.locator);",
    "  const exactLocators=locators.join(',')==='-9223372036854775808,-3,-1,0,1,9007199254740993,9223372036854775806,9223372036854775807' && locators.every(v=>typeof v==='string'&&v.length<=20);",
    "  const count=async(table)=>Number((await all(db,'SELECT COUNT(*) AS n FROM '+table))[0].n);",
    "  const sequence=async()=>Number((await all(db,'SELECT n FROM u04g_seq WHERE id=1'))[0].n);",
    "  const pendingCount=async()=>Number((await all(db,'SELECT COUNT(*) AS n FROM u04g_actor WHERE actor_snapshot_version=0'))[0].n);",
    "  async function backfill(lateFailure=false) {",
    "    const batch=statements.map(sql=>db.prepare(sql));",
    "    if(lateFailure)batch.push(db.prepare('INSERT INTO u04g_failure VALUES(2)'));",
    "    const results=await db.batch(batch);",
    "    if(!results.every(r=>r.success===true))throw new Error('pending backfill failed');",
    "    return results.map(r=>({changes:Number(r.meta?.changes??-1),rowsRead:Number(r.meta?.rows_read??-1),rowsWritten:Number(r.meta?.rows_written??-1)}));",
    "  }",
    "  const rejects=async(lateFailure=false)=>{try{await backfill(lateFailure);return false;}catch{return true;}};",
    "  const lateRollback=await rejects(true) && (await sequence())===0 && (await count('u04g_history'))===0 && (await pendingCount())===8;",
    "  await run(db,'DELETE FROM u04g_seq');",
    "  const missingRollback=await rejects() && (await count('u04g_history'))===0 && (await pendingCount())===8;",
    "  await run(db,'INSERT INTO u04g_seq VALUES(1,9007199254740991)');",
    "  const exhaustedRollback=await rejects() && (await sequence())===9007199254740991 && (await count('u04g_history'))===0 && (await pendingCount())===8;",
    "  await run(db,'UPDATE u04g_seq SET n=0');",
    "  // Simulate locator movement before the next transaction. No externally selected cursor is retained.",
    "  await run(db,\"UPDATE u04g_actor SET rowid=-10 WHERE label='empty'\");",
    "  const results=await Promise.all(Array.from({length:8},()=>backfill()));",
    "  const oneEach=results.every(batch=>batch.length===3&&batch.every(r=>r.changes===1));",
    "  const receiptMetadata=results.every(batch=>batch.every(r=>Number.isFinite(r.rowsRead)&&r.rowsRead>=0&&Number.isFinite(r.rowsWritten)&&r.rowsWritten>=0));",
    "  const rawMatch=Number((await all(db,\"SELECT COUNT(*) AS n FROM u04g_actor a JOIN u04g_history h ON h.version=a.actor_snapshot_version WHERE a.label=h.label AND typeof(a.id)=typeof(h.id) AND hex(CAST(a.id AS BLOB))=hex(CAST(h.id AS BLOB)) AND typeof(a.image)=typeof(h.image) AND hex(CAST(a.image AS BLOB))=hex(CAST(h.image AS BLOB))\"))[0].n);",
    "  const distinct=Number((await all(db,'SELECT COUNT(DISTINCT actor_snapshot_version) AS n FROM u04g_actor WHERE actor_snapshot_version>0'))[0].n);",
    "  const replay=[await backfill(),await backfill()];",
    "  const replayNoop=replay.every(batch=>batch.length===3&&batch.every(r=>r.changes===0));",
    "  return {indexed,exactLocators,lateRollback,missingRollback,exhaustedRollback,oneEach,receiptMetadata,rawMatch,distinct,replayNoop,sequence:await sequence(),pending:await pendingCount(),historyRows:await count('u04g_history'),batchMetrics:results,productionRowsScanned:0};",
    "}",
    "async function probePendingBackfillScale(db) {",
    "  // Synthetic-only index construction and bounded resume; no production actor scan.",
    "  const metric = meta => ({ rowsRead: Number(meta?.rows_read ?? -1), rowsWritten: Number(meta?.rows_written ?? -1),",
    "    durationMs: Number(meta?.duration ?? -1), sizeAfter: Number(meta?.size_after ?? -1) });",
    "  const validMeta = m => Object.values(m).every(n => Number.isFinite(n) && n >= 0)",
    "    && Number.isSafeInteger(m.rowsRead) && Number.isSafeInteger(m.rowsWritten) && Number.isSafeInteger(m.sizeAfter);",
    "  const cases = [];",
    "  for (const [population, initialPending] of [[16,4],[256,4],[4096,4],[4096,4096]]) {",
    "    const suffix = population + '_' + initialPending;",
    "    const actor = 'u04h_actor_' + suffix, history = 'u04h_history_' + suffix, seq = 'u04h_seq_' + suffix, index = 'u04h_pending_' + suffix;",
    "    await run(db, 'CREATE TABLE ' + actor + ' (id TEXT PRIMARY KEY NOT NULL, label TEXT NOT NULL, image TEXT, actor_snapshot_version INTEGER NOT NULL DEFAULT 0)');",
    "    await run(db, 'CREATE TABLE ' + history + ' (version INTEGER PRIMARY KEY, id TEXT, label TEXT, image TEXT)');",
    "    await run(db, \"CREATE TABLE \" + seq + \" (id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL CHECK(typeof(n)='integer' AND n BETWEEN 0 AND 9007199254740991))\");",
    "    await run(db, 'INSERT INTO ' + seq + ' VALUES(1,?)', [population-initialPending]);",
    "    // Pending rows are deliberately last by rowid in the sparse cases.",
    "    await run(db, \"WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v+1 FROM n WHERE v<?) INSERT INTO \" + actor +",
    "      \" (rowid,id,label,image,actor_snapshot_version) SELECT v,'actor-'||v,'label-'||v,CAST(X'FF8000C3' AS TEXT),CASE WHEN v>? THEN 0 ELSE v END FROM n\", [population,population-initialPending]);",
    "    const pick = 'SELECT rowid FROM ' + actor + ' WHERE actor_snapshot_version=0 ORDER BY rowid LIMIT 1';",
    "    const pending = 'rowid=(' + pick + ') AND actor_snapshot_version=0';",
    "    const statements = [",
    "      'UPDATE ' + seq + ' SET n=n+1 WHERE id=1 AND EXISTS(SELECT 1 FROM ' + actor + ' WHERE actor_snapshot_version=0)',",
    "      'INSERT INTO ' + history + '(version,id,label,image) SELECT (SELECT n FROM ' + seq + ' WHERE id=1),id,label,image FROM ' + actor + ' WHERE ' + pending,",
    "      'UPDATE ' + actor + ' SET actor_snapshot_version=(SELECT n FROM ' + seq + ' WHERE id=1) WHERE ' + pending,",
    "    ];",
    "    const probePick = async () => {",
    "      const r = await db.prepare(pick).all();",
    "      if (!r.success || r.results.length !== 1 || r.results[0].rowid !== population-initialPending+1) throw Error('synthetic first pending locator mismatch');",
    "      return metric(r.meta);",
    "    };",
    "    const beforePlan = await all(db, 'EXPLAIN QUERY PLAN ' + pick);",
    "    const before = await probePick();",
    "    const indexBuild = metric(await runMeta(db, 'CREATE INDEX ' + index + ' ON ' + actor + '(actor_snapshot_version) WHERE actor_snapshot_version=0'));",
    "    const after = await probePick();",
    "    const plans = await Promise.all([pick,...statements].map(sql=>all(db,'EXPLAIN QUERY PLAN '+sql)));",
    "    const indexed = plans.every(plan=>plan.some(r=>String(r.detail).includes(index)) && !plan.some(r=>String(r.detail).includes('TEMP B-TREE')));",
    "    const noIndexScan = beforePlan.some(r=>String(r.detail).includes('SCAN '+actor));",
    "    async function bounded(limit) {",
    "      const batches = [];",
    "      for(let i=0;i<limit;i++){",
    "        const result = await db.batch(statements.map(sql=>db.prepare(sql)));",
    "        if(result.length!==3 || !result.every(r=>r.success===true))throw Error('partial backfill batch');",
    "        const receipts = result.map(r=>({changes:Number(r.meta?.changes??-1),...metric(r.meta)}));",
    "        if(!receipts.every(validMetaForBatch))throw Error('missing or invalid D1 backfill metadata');",
    "        const changes = receipts.map(r=>r.changes).join(',');",
    "        if(changes!=='0,0,0' && changes!=='1,1,1')throw Error('inconsistent backfill changes');",
    "        batches.push(receipts);",
    "        if(changes==='0,0,0')return {processed:i,attempted:i+1,stop:'EMPTY_OBSERVED',batches};",
    "      }",
    "      return {processed:limit,attempted:limit,stop:'BUDGET_STOP',batches};",
    "    }",
    "    function validMetaForBatch({changes,...meta}) { return Number.isSafeInteger(changes)&&changes>=0&&validMeta(meta); }",
    "    const first = await bounded(2), resumed = await bounded(3);",
    "    // Full counts are allowed only in these fixed, disposable fixtures, not in an operational runner.",
    "    const count = async sql => Number((await all(db,sql))[0].n);",
    "    const remaining = await count('SELECT COUNT(*) AS n FROM '+actor+' WHERE actor_snapshot_version=0');",
    "    const historyRows = await count('SELECT COUNT(*) AS n FROM '+history);",
    "    const rawMatches = await count('SELECT COUNT(*) AS n FROM '+history+' h JOIN '+actor+\" a ON a.actor_snapshot_version=h.version WHERE h.id=a.id AND h.label=a.label AND typeof(h.image)=typeof(a.image) AND hex(CAST(h.image AS BLOB))=hex(CAST(a.image AS BLOB))\");",
    "    const sequence = await count('SELECT n FROM '+seq+' WHERE id=1');",
    "    const allBatches = [...first.batches,...resumed.batches];",
    "    const maxRead = Math.max(...allBatches.map(batch=>batch.reduce((sum,r)=>sum+r.rowsRead,0)));",
    "    const maxWritten = Math.max(...allBatches.map(batch=>batch.reduce((sum,r)=>sum+r.rowsWritten,0)));",
    "    cases.push({population,initialPending,noIndexScan,indexed,metadataAvailable:[before,indexBuild,after].every(validMeta),",
    "      before,indexBuild,after,first,resumed,remaining,historyRows,rawMatches,sequence,maxRead,maxWritten});",
    "  }",
    "  return {cases,productionRowsScanned:0};",
    "}",
    "async function probeRevisionIntegrity(db) {",
    "  // Disposable fixture: intentionally allow direct pointer writes to characterize",
    "  // invalid references before any production schema or write policy is adopted.",
    "  await run(db, \"CREATE TABLE u04j_actor(id TEXT PRIMARY KEY NOT NULL, x_name TEXT, icon_url TEXT, actor_snapshot_version INTEGER NOT NULL)\");",
    "  await run(db, \"CREATE TABLE u04j_history(version INTEGER PRIMARY KEY, id, x_name, icon_url)\");",
    "  await run(db, \"INSERT INTO u04j_actor VALUES ('a','current',NULL,2)\");",
    "  await run(db, \"INSERT INTO u04j_history VALUES (0,'a','current',NULL),(1,'a','old',NULL),(2,'a','current',NULL),(3,'b','current',NULL),(4,'a',CAST('current' AS BLOB),NULL),(5,'a','current',''),(6,'a','current',NULL),(7,'a',CAST(X'FF8000C3' AS TEXT),NULL),(8,'a',CAST(X'EFBFBDEFBFBD00EFBFBD' AS TEXT),NULL),(9,'a',X'FF8000C3',NULL)\");",
    "  // Compare identity, storage class and exact raw bytes inside SQL, not provider-decoded strings.",
    "  const rawEquality = ['id','x_name','icon_url'].map(k => 'typeof(h.'+k+')=typeof(a.'+k+') AND CAST(h.'+k+' AS BLOB) IS CAST(a.'+k+' AS BLOB)').join(' AND ');",
    "  const receiptSql = \"SELECT CASE WHEN typeof(a.actor_snapshot_version)='integer' AND a.actor_snapshot_version BETWEEN 1 AND 9007199254740991 AND EXISTS(SELECT 1 FROM u04j_history h WHERE h.version=a.actor_snapshot_version AND \" + rawEquality + \") THEN 1 ELSE 0 END AS ok FROM u04j_actor a WHERE a.id=?\";",
    "  const checks = [];",
    "  const check = async (label, version) => {",
    "    await run(db, 'UPDATE u04j_actor SET actor_snapshot_version=? WHERE id=?', [version,'a']);",
    "    const rows = await all(db, receiptSql, ['a']);",
    "    if (rows.length !== 1 || ![0,1].includes(rows[0].ok)) throw new Error('invalid revision receipt');",
    "    checks.push([label, rows[0].ok]);",
    "  };",
    "  for (const [label, version] of [['current',2],['cross-actor',3],['stale-different',1],['missing',999],['zero',0],['fractional',2.5],['same-bytes-blob',4],['empty-v-null',5],['same-content-other-version',6]]) {",
    "    await check(label, version);",
    "  }",
    "  await run(db, \"UPDATE u04j_actor SET x_name=CAST(X'FF8000C3' AS TEXT) WHERE id='a'\");",
    "  for (const [label, version] of [['raw-malformed-exact',7],['replacement-different',8],['raw-blob-v-text',9]]) {",
    "    await check(label, version);",
    "  }",
    "  // A same-content different incarnation cannot be distinguished by this receipt alone.",
    "  // Generic write/restore paths must still prohibit external version assignment.",
    "  return {checks,missingActor:(await all(db, receiptSql, ['missing'])).length===0,productionRowsScanned:0};",
    "}",
    "async function probeBulkAllocator(db) {",
    "  const max = Number.MAX_SAFE_INTEGER;",
    "  const policies = ['', 'OR IGNORE', 'OR FAIL', 'OR ABORT', 'OR REPLACE', 'OR ROLLBACK'];",
    "  const tables = ['u04bulk_user', 'u04bulk_x'];",
    "  const seq = 'u04bulk_seq';",
    "  const resource = 'u04bulk_resource';",
    "  const execBatch = async statements => {",
    "    const results = await db.batch(statements.map(sql => db.prepare(sql)));",
    "    if (results.length !== statements.length || results.some(r => r.success !== true)) throw new Error('bulk fixture batch failed');",
    "    return results;",
    "  };",
    "  await execBatch([",
    "    `CREATE TABLE ${seq}(id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL CHECK(typeof(n)='integer' AND n BETWEEN 0 AND ${max}))`,",
    "    `INSERT INTO ${seq} VALUES(1,0)`,",
    "    `CREATE TABLE ${resource}(id INTEGER PRIMARY KEY, value TEXT NOT NULL)`,",
    "    `INSERT INTO ${resource} VALUES(1,'before')`,",
    "    ...tables.flatMap(t => [",
    "      `CREATE TABLE ${t}(id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0)`,",
    "      `CREATE TABLE ${t}_history(version INTEGER PRIMARY KEY, id TEXT NOT NULL, name TEXT NOT NULL)`,",
    "    ]),",
    "  ]);",
    "  for (const t of tables) {",
    "    for (const [kind,event] of [['insert','INSERT'],['update','UPDATE OF id,name']]) {",
    "      const when = kind === 'update' ? ' WHEN OLD.id IS NOT NEW.id OR OLD.name IS NOT NEW.name' : '';",
    "      // Proposed U04n retained-history check; not production schema or GC high-water protection.",
    "      await run(db, `CREATE TRIGGER ${t}_${kind} AFTER ${event} ON ${t}${when} BEGIN",
    "        SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM ${seq} WHERE id=1 AND typeof(n)='integer' AND n>=0 AND n<${max}) THEN RAISE(ABORT,'ACTOR_VERSION_UNAVAILABLE') END;",
    "        SELECT CASE WHEN (SELECT n FROM ${seq} WHERE id=1)<MAX(${tables.map(a => `COALESCE((SELECT MAX(version) FROM ${a}_history),0)`).join(',')}) THEN RAISE(ABORT,'VERSION_REGRESSION') END;",
    "        UPDATE ${seq} SET n=n+1 WHERE id=1;",
    "        UPDATE ${t} SET version=(SELECT n FROM ${seq} WHERE id=1) WHERE id=NEW.id;",
    "        INSERT INTO ${t}_history(version,id,name) SELECT version,id,name FROM ${t} WHERE id=NEW.id;",
    "        SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'VERSION_HISTORY_WRITE_FAILED') END;",
    "      END`);",
    "    }",
    "  }",
    "  const reset = boundary => execBatch([",
    "    ...tables.flatMap(t => [`DELETE FROM ${t}`, `DELETE FROM ${t}_history`]),",
    "    `UPDATE ${seq} SET n=0 WHERE id=1`,",
    "    `UPDATE ${resource} SET value='before' WHERE id=1`,",
    "    ...tables.map(t => `INSERT INTO ${t}(id,name) VALUES('a','old-a'),('b','old-b')`),",
    "    `UPDATE ${seq} SET n=${boundary} WHERE id=1`,",
    "  ]);",
    "  const snapshot = async () => {",
    "    const results = await execBatch([`SELECT n FROM ${seq} WHERE id=1`, `SELECT value FROM ${resource} WHERE id=1`,",
    "      ...tables.flatMap(t => [`SELECT id,name,version FROM ${t} ORDER BY id`, `SELECT version,id,name FROM ${t}_history ORDER BY version`])]);",
    "    return results.map(r => r.results);",
    "  };",
    "  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);",
    "  const check = (condition,label) => { if (!condition) throw new Error('bulk allocator: '+label); };",
    "  const cases = [];",
    "  const controls = [];",
    "  for (const [index,t] of tables.entries()) {",
    "    const i = 2 + 2*index;",
    "    for (const policy of policies) for (const kind of ['insert','update','upsert']) {",
    "      const sql = kind === 'insert' ? `INSERT ${policy} INTO ${t}(id,name) VALUES('c','new-c'),('d','new-d')`",
    "        : kind === 'update' ? `UPDATE ${policy} ${t} SET name='new-'||id WHERE id IN ('a','b')`",
    "        : `INSERT ${policy} INTO ${t}(id,name) VALUES('a','new-a'),('c','new-c') ON CONFLICT(id) DO UPDATE SET name=excluded.name`;",
    "      for (const count of [1,2]) {",
    "        const label = [t,policy,kind,count].join('/');",
    "        await reset(max-count);",
    "        const before = await snapshot();",
    "        let result, failure;",
    "        try { result = await execBatch([`UPDATE ${resource} SET value='prior' WHERE id=1`,sql]); }",
    "        catch (e) { failure = String(e?.message ?? e); }",
    "        const after = await snapshot();",
    "        if (count === 1) {",
    "          check(failure?.includes('ACTOR_VERSION_UNAVAILABLE') && same(before,after),label+' atomic rollback');",
    "          cases.push({table:t,policy,kind,count,rolledBack:true});",
    "        } else {",
    "          check(!failure && after[0][0].n===max && after[1][0].value==='prior',label+' commit');",
    "          const added = after[i+1].slice(-2);",
    "          const ids = kind === 'insert' ? ['c','d'] : kind === 'update' ? ['a','b'] : ['a','c'];",
    "          check(same(added.map(r=>r.version),[max-1,max]) && same(added.map(r=>r.id).sort(),ids),label+' distinct revisions');",
    "          check(same(before[i+1],after[i+1].slice(0,-2)) && same(before[4-i+2],after[4-i+2]) && same(before[4-i+3],after[4-i+3]),label+' prior history and other namespace');",
    "          const expected = before[i].filter(r=>!ids.includes(r.id)).concat(added.map(r=>({id:r.id,name:'new-'+r.id,version:r.version}))).sort((a,b)=>a.id.localeCompare(b.id));",
    "          check(same(after[i],expected) && added.every(r=>r.name==='new-'+r.id),label+' exact actor/history');",
    "          const meta = result[1].meta ?? {};",
    "          check(Number.isFinite(meta.rows_read) && Number.isFinite(meta.rows_written),label+' D1 metadata');",
    "          cases.push({table:t,policy,kind,count,rowsRead:meta.rows_read,rowsWritten:meta.rows_written});",
    "        }",
    "      }",
    "    }",
    "    await reset(max-1);",
    "    const before = await snapshot();",
    "    await execBatch([`INSERT OR IGNORE INTO ${t}(id,name) VALUES('a','ignored'),('c','new-c')`]);",
    "    const ignored = await snapshot();",
    "    check(ignored[0][0].n===max && same(ignored[i].slice(0,2),before[i]) && same(ignored[i+1].slice(0,-1),before[i+1]) && same(ignored[i].slice(-1),[{id:'c',name:'new-c',version:max}]) && same(ignored[i+1].slice(-1),[{version:max,id:'c',name:'new-c'}]),t+' ignore control');",
    "    await execBatch([`UPDATE ${t} SET name=name`, `INSERT INTO ${t}(id,name) VALUES('a','old-a'),('b','old-b') ON CONFLICT(id) DO UPDATE SET name=excluded.name`]);",
    "    check(same(ignored,await snapshot()),t+' no-op control');",
    "    controls.push({table:t,ignore:true,noop:true});",
    "  }",
    "  return {cases,controls,productionRowsScanned:0};",
    "}",
    "async function probeProtectedSequence(db) {",
    "  const run = async (sql) => { const r = await db.prepare(sql).run(); if (!r.success) throw Error('run failed'); return r.meta; };",
    "  const all = async (sql) => { const r = await db.prepare(sql).all(); if (!r.success) throw Error('read failed'); return r.results; };",
    "  await run(\"CREATE TABLE u04q_seq(id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL CHECK(typeof(n)='integer' AND n BETWEEN 0 AND 9007199254740991))\");",
    "  await run('INSERT INTO u04q_seq VALUES(1,0)');",
    "  await run(\"CREATE TRIGGER u04q_no_insert BEFORE INSERT ON u04q_seq BEGIN SELECT RAISE(ABORT,'SEQ_INSERT_FORBIDDEN'); END\");",
    "  await run(\"CREATE TRIGGER u04q_no_delete BEFORE DELETE ON u04q_seq BEGIN SELECT RAISE(ABORT,'SEQ_DELETE_FORBIDDEN'); END\");",
    "  await run(\"CREATE TRIGGER u04q_increment BEFORE UPDATE ON u04q_seq WHEN NEW.id IS NOT OLD.id OR typeof(NEW.n)<>'integer' OR OLD.n<0 OR OLD.n>=9007199254740991 OR NEW.n IS NOT OLD.n+1 BEGIN SELECT RAISE(ABORT,'SEQ_INCREMENT_REQUIRED'); END\");",
    "  for (const t of ['u04q_user','u04q_x']) {",
    "    await run('CREATE TABLE '+t+'(id TEXT PRIMARY KEY NOT NULL, secondary TEXT UNIQUE, payload TEXT)');",
    "    await run('CREATE TABLE '+t+'_history(version INTEGER PRIMARY KEY CHECK(version>0), id TEXT, payload TEXT)');",
    "    for (const [kind,event,when] of [['insert','INSERT',''],['update','UPDATE OF id,payload',' WHEN OLD.id IS NOT NEW.id OR OLD.payload IS NOT NEW.payload']]) {",
    "      await run('CREATE TRIGGER '+t+'_'+kind+' AFTER '+event+' ON '+t+when+\" BEGIN SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM u04q_seq WHERE id=1 AND n>=0 AND n<9007199254740991) THEN RAISE(ABORT,'SEQ_UNAVAILABLE') END; UPDATE u04q_seq SET n=n+1 WHERE id=1; SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'SEQ_WRITE_FAILED') END; INSERT INTO \"+t+\"_history SELECT n,NEW.id,NEW.payload FROM u04q_seq WHERE id=1; SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'HISTORY_WRITE_FAILED') END; END\");",
    "    }",
    "  }",
    "  const seq = async () => (await all('SELECT n FROM u04q_seq'))[0]?.n;",
    "  const snapshot = async () => JSON.stringify(await Promise.all(['u04q_seq','u04q_user','u04q_x','u04q_user_history','u04q_x_history'].map(t=>all('SELECT * FROM '+t+' ORDER BY 1'))));",
    "  await run(\"INSERT INTO u04q_user VALUES('a','s1','old')\");",
    "  await run(\"INSERT INTO u04q_x VALUES('x','s2','old')\");",
    "  const initial = await seq();",
    "  await db.batch(['DELETE FROM u04q_user','DELETE FROM u04q_x','DELETE FROM u04q_user_history','DELETE FROM u04q_x_history'].map(s=>db.prepare(s)));",
    "  const empty = (await all('SELECT (SELECT COUNT(*) FROM u04q_user_history)+(SELECT COUNT(*) FROM u04q_x_history) AS n'))[0].n===0;",
    "  const checks=[];",
    "  for (const policy of ['', 'OR IGNORE','OR REPLACE','OR ABORT','OR FAIL','OR ROLLBACK']) {",
    "    for (const [sql,expected] of [[`UPDATE ${policy} u04q_seq SET n=0`,'SEQ_INCREMENT_REQUIRED'],[`UPDATE ${policy} u04q_seq SET n=n+2`,'SEQ_INCREMENT_REQUIRED'],[`INSERT ${policy} INTO u04q_seq VALUES(1,0)`,'SEQ_INSERT_FORBIDDEN']]) {",
    "      const before=await snapshot(); let rejected=false;",
    "      try { await run(sql); } catch(e) { rejected=String(e?.message??e).includes(expected); }",
    "      checks.push([rejected,before===await snapshot()]);",
    "    }",
    "  }",
    "  for (const [sql,expected] of [['DELETE FROM u04q_seq','SEQ_DELETE_FORBIDDEN'],['INSERT INTO u04q_seq VALUES(1,0) ON CONFLICT(id) DO UPDATE SET n=excluded.n','SEQ_INSERT_FORBIDDEN']]) {",
    "    const before=await snapshot(); let rejected=false;",
    "    try { await run(sql); } catch(e) { rejected=String(e?.message??e).includes(expected); }",
    "    checks.push([rejected,before===await snapshot()]);",
    "  }",
    "  const firstMeta=await run(\"INSERT INTO u04q_user VALUES('a','s1','new'),('b','s2','newb')\");",
    "  const afterMulti=await seq();",
    "  await run(\"INSERT OR REPLACE INTO u04q_user VALUES('c','s2','replace')\");",
    "  await run(\"INSERT INTO u04q_x VALUES('x','s3','new')\");",
    "  await run(\"INSERT INTO u04q_x VALUES('x','s3','changed') ON CONFLICT(id) DO UPDATE SET payload=excluded.payload\");",
    "  const beforeNoop=await snapshot();",
    "  await run(\"UPDATE u04q_x SET payload=payload WHERE id='x'\");",
    "  const noop=beforeNoop===await snapshot();",
    "  await run('CREATE TABLE u04q_failure(n INTEGER CHECK(n=1))');",
    "  const beforeRollback=await snapshot(); let batchFailed=false;",
    "  try { await db.batch([db.prepare(\"UPDATE u04q_x SET payload='rollback' WHERE id='x'\"),db.prepare('INSERT INTO u04q_failure VALUES(0)')]); } catch { batchFailed=true; }",
    "  const rollback=batchFailed&&beforeRollback===await snapshot();",
    "  const versions=(await all('SELECT version FROM u04q_user_history UNION ALL SELECT version FROM u04q_x_history ORDER BY version')).map(r=>r.version);",
    "  return {initial,empty,checks,afterMulti,noop,rollback,versions,final:await seq(),metrics:{rowsRead:firstMeta.rows_read??null,rowsWritten:firstMeta.rows_written??null},productionRowsScanned:0};",
    "}",
    "async function probeAuthReturning(db) {",
    "  const batch = async statements => {",
    "    const results=await db.batch(statements.map(([sql,...params])=>params.length?db.prepare(sql).bind(...params):db.prepare(sql)));",
    "    if (results.length!==statements.length||results.some(r=>r.success!==true)) throw Error('auth returning fixture batch failed');",
    "    return results;",
    "  };",
    "  const query=async (sql,...params)=>(await batch([[sql,...params]]))[0].results;",
    "  const check=(condition,label)=>{if(!condition)throw Error('auth returning: '+label);};",
    "  const cases=[];",
    "  for(const historyFk of [false,true]) {",
    "    const p=historyFk?'u04ar_fk':'u04ar_keep';",
    "    const u=p+'_user',h=p+'_history',s=p+'_seq',a=p+'_account',ss=p+'_session',l=p+'_link',r=p+'_restrict',ref=p+'_ref';",
    "    const fields=['id','name','image','discord_id','active_x_user_id'];",
    "    const tables=[u,h,s,a,ss,l,r,ref];",
    "    const setup=[",
    "      ['CREATE TABLE '+u+'(id TEXT PRIMARY KEY,name TEXT,email TEXT,image TEXT,discord_id TEXT UNIQUE,active_x_user_id TEXT,version INTEGER NOT NULL DEFAULT 0)'],",
    "      ['CREATE TABLE '+h+'(version INTEGER PRIMARY KEY,id TEXT'+(historyFk?' REFERENCES '+u+'(id) ON DELETE CASCADE':'')+',name TEXT,image TEXT,discord_id TEXT,active_x_user_id TEXT)'],",
    "      ['CREATE TABLE '+s+'(id INTEGER PRIMARY KEY CHECK(id=1),n INTEGER NOT NULL)'],",
    "      ['INSERT INTO '+s+' VALUES(1,0)'],",
    "      ['CREATE TABLE '+a+'(id TEXT PRIMARY KEY,userId TEXT NOT NULL REFERENCES '+u+'(id) ON DELETE CASCADE)'],",
    "      ['CREATE TABLE '+ss+'(id TEXT PRIMARY KEY,userId TEXT NOT NULL REFERENCES '+u+'(id) ON DELETE CASCADE)'],",
    "      ['CREATE TABLE '+l+'(id TEXT PRIMARY KEY,auth_user_id TEXT NOT NULL REFERENCES '+u+'(id) ON DELETE CASCADE)'],",
    "      ['CREATE TABLE '+r+'(id TEXT PRIMARY KEY,submitted_by_user_id TEXT NOT NULL REFERENCES '+u+'(id) ON DELETE RESTRICT)'],",
    "      ['CREATE TABLE '+ref+'(id TEXT PRIMARY KEY,user_version INTEGER NOT NULL)'],",
    "    ];",
    "    for(const [kind,event] of [['insert','INSERT'],['update','UPDATE OF '+fields.join(',')]]) {",
    "      const when=kind==='insert'?'':' WHEN '+fields.map(c=>'OLD.'+c+' IS NOT NEW.'+c).join(' OR ');",
    "      setup.push(['CREATE TRIGGER '+u+'_'+kind+' AFTER '+event+' ON '+u+when+' BEGIN UPDATE '+s+' SET n=n+1 WHERE id=1; UPDATE '+u+' SET version=(SELECT n FROM '+s+' WHERE id=1) WHERE id=NEW.id; INSERT INTO '+h+' SELECT version,id,name,image,discord_id,active_x_user_id FROM '+u+' WHERE id=NEW.id; END']);",
    "    }",
    "    await batch(setup);",
    "    const snapshot=async()=>JSON.stringify((await batch(tables.map(t=>['SELECT * FROM '+t+' ORDER BY 1']))).map(x=>x.results));",
    "    const fresh=async()=>(await query('SELECT * FROM '+u+' WHERE id=?','u'))[0];",
    "    const revisions=async()=>(await query('SELECT version FROM '+h+' ORDER BY version')).map(x=>x.version);",
    "    const sequence=async()=>(await query('SELECT n FROM '+s+' WHERE id=1'))[0].n;",
    "    const oldRef=async()=>(await query('SELECT COUNT(*) AS n FROM '+ref+' r JOIN '+h+' h ON h.version=r.user_version'))[0].n;",
    "    const createSql='INSERT INTO '+u+'(id,name,email,image) VALUES(?,?,?,?) RETURNING *';",
    "    const updateSql='UPDATE '+u+' SET id=?,name=?,image=? WHERE id=? RETURNING *';",
    "    const created=(await query(createSql,'u','old','fixture@example.invalid','icon'))[0];",
    "    check(created.version===0&&(await fresh()).version===1&&await sequence()===1,'create RETURNING before trigger');",
    "    const updated=(await query(updateSql,'u','changed','new-icon','u'))[0];",
    "    check(updated.version===1&&(await fresh()).version===2&&updated.name===(await fresh()).name,'update RETURNING before trigger');",
    "    const noOp=(await query(updateSql,'u','changed','new-icon','u'))[0];",
    "    const email=(await query('UPDATE '+u+' SET id=?,email=? WHERE id=? RETURNING *','u','changed@example.invalid','u'))[0];",
    "    check(noOp.version===2&&email.version===2&&JSON.stringify(await revisions())==='[1,2]','unchanged/nonprojection update');",
    "    check((await query('SELECT id FROM '+u+' WHERE id=? AND version=?','u',updated.version)).length===0,'stale returning receipt rejected');",
    "    await batch([['INSERT INTO '+a+' VALUES(?,?)','account','u'],['INSERT INTO '+ss+' VALUES(?,?)','session','u'],['INSERT INTO '+l+' VALUES(?,?)','link','u'],['INSERT INTO '+r+' VALUES(?,?)','resource','u'],['INSERT INTO '+ref+' VALUES(?,?)','receipt',2]]);",
    "    const beforeDelete=await snapshot();let restricted=false;",
    "    try {await batch([['DELETE FROM '+u+' WHERE id=?','u']]);}catch(e){restricted=String(e?.message??e).includes('FOREIGN KEY');}",
    "    check(restricted&&beforeDelete===await snapshot(),'restrict rollback');",
    "    await batch([['DELETE FROM '+r+' WHERE id=?','resource'],['DELETE FROM '+u+' WHERE id=?','u']]);",
    "    check(!(await fresh())&&(await batch([a,ss,l].map(t=>['SELECT COUNT(*) AS n FROM '+t]))).every(x=>x.results[0].n===0)&&await sequence()===2,'delete cascade and high water');",
    "    check(JSON.stringify(await revisions())===(historyFk?'[]':'[1,2]')&&await oldRef()===(historyFk?0:1),'history retention negative FK control');",
    "    const recreated=(await query(createSql,'u','changed','changed@example.invalid','new-icon'))[0];",
    "    check(recreated.version===0&&(await fresh()).version===3&&await sequence()===3&&JSON.stringify(await revisions())===(historyFk?'[3]':'[1,2,3]'),'same id recreation');",
    "    check((await query('SELECT id FROM '+u+' WHERE id=? AND version=?','u',2)).length===0&&await oldRef()===(historyFk?0:1),'old receipt never identifies recreation');",
    "    const missingBefore=await snapshot();",
    "    check((await query(updateSql,'missing','changed','new-icon','missing')).length===0,'missing update has no RETURNING');",
    "    await batch([['DELETE FROM '+u+' WHERE id=?','missing']]);",
    "    check(missingBefore===await snapshot(),'missing delete no-op');",
    "    cases.push({historyFk,createReturned:created.version,createPersisted:1,updateReturned:updated.version,updatePersisted:2,afterRecreate:3,oldReceiptRetained:await oldRef()===1,restricted:true});",
    "  }",
    "  return {cases,productionRowsScanned:0};",
    "}",
    "async function probeLegacyActorImport(db, folded = false) {",
    "  const max = Number.MAX_SAFE_INTEGER;",
    "  const names = ['u04l_seq','u04l_user_history','u04l_x','u04l_x_history','u04l_queue','u04l_audit'];",
    "  const batch = async entries => {",
    "    const result = await db.batch(entries.map(([sql,...params]) => params.length ? db.prepare(sql).bind(...params) : db.prepare(sql)));",
    "    if (result.length !== entries.length || result.some(r=>r.success !== true)) throw Error('legacy fixture batch failed');",
    "    return result;",
    "  };",
    "  const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);",
    "  const check = (ok,label) => { if (!ok) throw Error('legacy actor import: '+label); };",
    "  const snapshot = async () => (await batch(names.map(t=>['SELECT * FROM '+t+' ORDER BY 1']))).map(r=>r.results);",
    "  const count = expected => ['SELECT CASE WHEN changes() = ? THEN 1 ELSE json_extract(\\'not-valid-json\\', \\'$\\') END',expected];",
    "  const cases = [];",
    "  const modes = folded ? ['protected','exhausted','wrong-actor-count','wrong-queue-count','late-audit','missing','regressed'] : ['baseline','protected','exhausted','wrong-actor-count','wrong-queue-count','late-audit'];",
    "  for (const size of [1,2,40]) for (const processing of [false,true]) for (const mode of modes) {",
    "    const protectedMode = mode !== 'baseline';",
    "    const start = mode === 'regressed' ? 0 : mode === 'exhausted' ? max-size+1 : max-size;",
    "    const label = [size,processing,mode].join('/');",
    "    const rows = Array.from({length:size},(_,i)=>({id:'x'+String(i).padStart(2,'0'),x_name:'name-'+i,icon_url:i%2?'https://fixture.invalid/'+i:null,youtube_channel_url:null,other_social_links:'[]'}));",
    "    const ids = rows.map(r=>r.id);",
    "    const setup = [...names.slice().reverse().map(t=>['DROP TABLE IF EXISTS '+t]),",
    "      ['CREATE TABLE u04l_seq(id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL CHECK(typeof(n)=\\'integer\\' AND n BETWEEN 0 AND '+max+'))'],",
    "      ...(mode === 'missing' ? [] : [['INSERT INTO u04l_seq VALUES(1,?)',start]]),",
    "      ['CREATE TABLE u04l_user_history(version INTEGER PRIMARY KEY,id TEXT,name TEXT)'],",
    "      [\"INSERT INTO u04l_user_history VALUES(1,'user','retained')\"],",
    "      ['CREATE TABLE u04l_x(id TEXT PRIMARY KEY NOT NULL,x_name TEXT NOT NULL,icon_url TEXT,profile_text TEXT,portfolio_contact TEXT,youtube_channel_url TEXT,other_social_links TEXT,creative_start_date TEXT,approval_status TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 0)'],",
    "      ['CREATE TABLE u04l_x_history(version INTEGER PRIMARY KEY,id TEXT,x_name TEXT,icon_url TEXT)'],",
    "      [\"INSERT INTO u04l_x(id,x_name,approval_status,version) VALUES('existing','retained','approved',2)\"],",
    "      [\"INSERT INTO u04l_x_history VALUES(2,'existing','retained',NULL)\"],",
    "      ['CREATE TABLE u04l_queue(id TEXT PRIMARY KEY,target_type TEXT,target_id TEXT,reason TEXT,priority TEXT,status TEXT,attempt_count INTEGER,requested_by_user_id TEXT,created_at INTEGER,updated_at INTEGER,lease TEXT)'],",
    "      [\"CREATE UNIQUE INDEX u04l_queue_active ON u04l_queue(target_type,target_id) WHERE status IN ('pending','processing')\"],",
    "      ['CREATE TABLE u04l_audit(id TEXT PRIMARY KEY,ids TEXT NOT NULL)'],",
    "    ];",
    "    if (processing) setup.push([\"INSERT INTO u04l_queue VALUES('original','users_index','global','video_visibility_update','high','processing',3,'prior',10,200,'lease-original')\"]);",
    "    if (mode === 'late-audit') setup.push([\"INSERT INTO u04l_audit VALUES('audit','[]')\"]);",
    "    // Compare a conditional allocator UPDATE, retaining the same failure classification.",
    "    const allocation = folded ? \"UPDATE u04l_seq SET n=n+1 WHERE id=1 AND typeof(n)='integer' AND n>=0 AND n<9007199254740991 AND n>=MAX(COALESCE((SELECT MAX(version) FROM u04l_user_history),0),COALESCE((SELECT MAX(version) FROM u04l_x_history),0)); SELECT CASE WHEN changes()<>1 THEN CASE WHEN NOT EXISTS(SELECT 1 FROM u04l_seq WHERE id=1 AND typeof(n)='integer' AND n>=0 AND n<9007199254740991) THEN RAISE(ABORT,'ACTOR_VERSION_UNAVAILABLE') WHEN (SELECT n FROM u04l_seq WHERE id=1)<MAX(COALESCE((SELECT MAX(version) FROM u04l_user_history),0),COALESCE((SELECT MAX(version) FROM u04l_x_history),0)) THEN RAISE(ABORT,'VERSION_REGRESSION') ELSE RAISE(ABORT,'SEQ_WRITE_FAILED') END END;\" : \"SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM u04l_seq WHERE id=1 AND n>=0 AND n<9007199254740991) THEN RAISE(ABORT,'ACTOR_VERSION_UNAVAILABLE') END; SELECT CASE WHEN (SELECT n FROM u04l_seq WHERE id=1)<MAX(COALESCE((SELECT MAX(version) FROM u04l_user_history),0),COALESCE((SELECT MAX(version) FROM u04l_x_history),0)) THEN RAISE(ABORT,'VERSION_REGRESSION') END; UPDATE u04l_seq SET n=n+1 WHERE id=1; SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'SEQ_WRITE_FAILED') END;\";",
    "    if (protectedMode) setup.push(",
    "      [\"CREATE TRIGGER u04l_seq_increment BEFORE UPDATE ON u04l_seq WHEN NEW.id IS NOT OLD.id OR typeof(NEW.n)<>'integer' OR OLD.n>=9007199254740991 OR NEW.n IS NOT OLD.n+1 BEGIN SELECT RAISE(ABORT,'SEQ_INCREMENT_REQUIRED'); END\"],",
    "      [\"CREATE TRIGGER u04l_seq_no_insert BEFORE INSERT ON u04l_seq BEGIN SELECT RAISE(ABORT,'SEQ_INSERT_FORBIDDEN'); END\"],",
    "      [\"CREATE TRIGGER u04l_seq_no_delete BEFORE DELETE ON u04l_seq BEGIN SELECT RAISE(ABORT,'SEQ_DELETE_FORBIDDEN'); END\"],",
    "      [\"CREATE TRIGGER u04l_x_insert AFTER INSERT ON u04l_x BEGIN \"+allocation+\" UPDATE u04l_x SET version=(SELECT n FROM u04l_seq WHERE id=1) WHERE id=NEW.id; SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'POINTER_WRITE_FAILED') END; INSERT INTO u04l_x_history SELECT version,id,x_name,icon_url FROM u04l_x WHERE id=NEW.id; SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'HISTORY_WRITE_FAILED') END; END\"]);",
    "    await batch(setup);",
    "    const before = await snapshot();",
    "    const insert = [\"INSERT INTO u04l_x(id,x_name,icon_url,profile_text,portfolio_contact,youtube_channel_url,other_social_links,creative_start_date,approval_status) SELECT json_extract(value,'$.id'),json_extract(value,'$.x_name'),json_extract(value,'$.icon_url'),NULL,NULL,json_extract(value,'$.youtube_channel_url'),json_extract(value,'$.other_social_links'),NULL,'imported' FROM json_each(?)\",JSON.stringify(rows)];",
    "    const queue = [\"INSERT INTO u04l_queue(id,target_type,target_id,reason,priority,status,attempt_count,requested_by_user_id,created_at,updated_at) SELECT json_extract(incoming.value,'$.id'),json_extract(incoming.value,'$.target_type'),json_extract(incoming.value,'$.target_id'),json_extract(incoming.value,'$.reason'),json_extract(incoming.value,'$.priority'),'pending',0,?,?,? FROM json_each(?) AS incoming WHERE 1=1 ON CONFLICT(target_type,target_id) WHERE status IN ('pending','processing') DO UPDATE SET reason=CASE WHEN u04l_queue.reason='video_visibility_update' AND excluded.reason<>'video_visibility_update' THEN u04l_queue.reason ELSE excluded.reason END,priority=CASE WHEN u04l_queue.priority='high' OR excluded.priority='high' THEN 'high' WHEN u04l_queue.priority='normal' OR excluded.priority='normal' THEN 'normal' ELSE 'low' END,requested_by_user_id=excluded.requested_by_user_id,updated_at=MAX(u04l_queue.updated_at+1,excluded.updated_at)\",'actor',100,100,JSON.stringify([{id:'new-queue',target_type:'users_index',target_id:'global',reason:'legacy_import_x_users',priority:'low'}])];",
    "    let result, failure;",
    "    try { result = await batch([insert,count(mode==='wrong-actor-count'?size+1:size),queue,count(mode==='wrong-queue-count'?2:1),['INSERT INTO u04l_audit VALUES(?,?)','audit',JSON.stringify(ids)],count(1)]); }",
    "    catch (e) { failure=String(e?.message??e); }",
    "    const after = await snapshot();",
    "    if (!['baseline','protected'].includes(mode)) {",
    "      const expectedError = ['exhausted','missing'].includes(mode)?'ACTOR_VERSION_UNAVAILABLE':mode==='regressed'?'VERSION_REGRESSION':['wrong-actor-count','wrong-queue-count'].includes(mode)?'malformed JSON':'UNIQUE constraint failed';",
    "      check(failure?.includes(expectedError),label+' expected failure');",
    "      check(same(before,after),label+' full rollback');",
    "      cases.push({size,processing,mode,rolledBack:true});",
    "      continue;",
    "    }",
    "    check(!failure,label+' successful batch');",
    "    check(after[0][0].n===(protectedMode?max:start) && same(after[1],before[1]),label+' allocator and user history');",
    "    check(same(after[2].filter(r=>r.id==='existing'),before[2]),label+' existing actor');",
    "    const added=after[2].filter(r=>r.id!=='existing');",
    "    check(added.length===size && added.every((r,i)=>r.id===rows[i].id&&r.x_name===rows[i].x_name&&r.icon_url===rows[i].icon_url&&r.approval_status==='imported'&&r.other_social_links==='[]'&&r.profile_text===null&&r.portfolio_contact===null&&r.youtube_channel_url===null&&r.creative_start_date===null&&r.version===(protectedMode?start+i+1:0)),label+' exact actor rows');",
    "    const expectedHistory=before[3].concat(protectedMode?added.map(r=>({version:r.version,id:r.id,x_name:r.x_name,icon_url:r.icon_url})):[]);",
    "    check(same(after[3],expectedHistory),label+' exact history');",
    "    check(after[4].length===1&&same(after[4][0],processing?{...before[4][0],requested_by_user_id:'actor',updated_at:201}:{id:'new-queue',target_type:'users_index',target_id:'global',reason:'legacy_import_x_users',priority:'low',status:'pending',attempt_count:0,requested_by_user_id:'actor',created_at:100,updated_at:100,lease:null}),label+' queue lease and priority');",
    "    check(same(after[5],[{id:'audit',ids:JSON.stringify(ids)}]),label+' audit ids');",
    "    const metrics=[0,2,4].map(i=>({rowsRead:result[i].meta?.rows_read,rowsWritten:result[i].meta?.rows_written}));",
    "    check(metrics.every(m=>Number.isSafeInteger(m.rowsRead)&&m.rowsRead>=0&&Number.isSafeInteger(m.rowsWritten)&&m.rowsWritten>0),label+' D1 metrics');",
    "    cases.push({size,processing,mode,metrics});",
    "  }",
    "  return {cases,productionRowsScanned:0};",
    "}",
    "async function probeRetentionFanout(db) {",
    "  const batch = async entries => {",
    "    const results = await db.batch(entries.map(([sql,...args]) => args.length ? db.prepare(sql).bind(...args) : db.prepare(sql)));",
    "    if (results.length!==entries.length || results.some(r=>r.success!==true)) throw Error('retention fixture batch failed');",
    "    return results;",
    "  };",
    "  const check=(ok,label)=>{if(!ok)throw Error('retention fanout: '+label);};",
    "  const cases=[],groups=[];",
    "  for(const population of [16,4096]) for(const skew of [false,true]) {",
    "    const p='u04gc_'+population+'_'+Number(skew), u=p+'_u',x=p+'_x',r=p+'_refs',l=p+'_leases',f=p+'_fail';",
    "    const seed='WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i+1<?) ';",
    "    const ns=[{h:u+'_history',a:u+'_live',col:'user_version',offset:0,idx:'u'}, {h:x+'_history',a:x+'_live',col:'x_version',offset:100000,idx:'x'}];",
    "    const schema=ns.flatMap(({h,a,idx,offset})=>[",
    "      ['CREATE TABLE '+h+'(version INTEGER PRIMARY KEY,payload TEXT NOT NULL)'],",
    "      ['CREATE TABLE '+a+'(id TEXT PRIMARY KEY,version INTEGER NOT NULL)'],",
    "      ['CREATE INDEX '+p+'_live_'+idx+' ON '+a+'(version)'],",
    "      ['INSERT INTO '+h+' VALUES(?,\\'free\\'),(?,\\'current\\'),(?,\\'durable\\'),(?,\\'leased\\')',offset+1,offset+2,offset+3,offset+4],",
    "      ['INSERT INTO '+a+' VALUES(\\'current\\',?)',offset+2],",
    "      [seed+'INSERT INTO '+h+' SELECT ?+i,\\'unrelated\\' FROM n',2*population,offset+100],",
    "    ]);",
    "    await batch([...schema,",
    "      ['CREATE TABLE '+r+'(id TEXT PRIMARY KEY,user_version INTEGER NOT NULL REFERENCES '+ns[0].h+'(version),x_version INTEGER NOT NULL REFERENCES '+ns[1].h+'(version))'],",
    "      ['CREATE TABLE '+l+'(id TEXT PRIMARY KEY,user_version INTEGER NOT NULL,x_version INTEGER NOT NULL,expires_at INTEGER)'],",
    "      ...ns.flatMap(({col,idx})=>[['CREATE INDEX '+p+'_ref_'+idx+' ON '+r+'('+col+')'],['CREATE INDEX '+p+'_lease_'+idx+' ON '+l+'('+col+',expires_at)']]),",
    "      [seed+'INSERT INTO '+r+' SELECT \\'other-\\'||i,100+'+(skew?'0':'i')+',100100+'+(skew?'0':'i')+' FROM n',population],",
    "      [seed+'INSERT INTO '+l+' SELECT \\'other-\\'||i,'+(100+population)+'+'+(skew?'0':'i')+','+(100100+population)+'+'+(skew?'0':'i')+',NULL FROM n',population],",
    "      ['CREATE TABLE '+f+'(n INTEGER CHECK(n=1))'],",
    "    ]);",
    "    const baseline=await batch([['SELECT COUNT(*) AS n FROM '+r],['SELECT COUNT(*) AS n FROM '+l],['PRAGMA foreign_keys']]);",
    "    check(baseline[0].results[0].n===population&&baseline[1].results[0].n===population,'seed counts');",
    "    check(baseline[2].results[0].foreign_keys===1,'foreign keys enabled');",
    "    let analyzed='not-attempted';",
    "    for(const phase of ['before','after']) {",
    "      if(phase==='after') {",
    "        try {await batch([r,l,...ns.map(a=>a.a)].map(t=>['ANALYZE '+t])); analyzed='supported';}",
    "        catch(e) {",
    "          if(!/not authorized|not supported|unsupported|prohibited|not allowed|authorization denied/i.test(String(e?.message??e)))throw e;",
    "          analyzed='unavailable'; break;",
    "        }",
    "      }",
    "      for(const {h,a,col,offset,idx} of ns) for(const [state,n,forced] of [['free',1,false],['free',1,true],['current',2,false],['durable',100,false],['leased',100+population,false]]) {",
    "        const version=offset+n, hint=k=>forced?' INDEXED BY '+p+'_'+k+'_'+idx:'';",
    "        const sql='DELETE FROM '+h+' WHERE version=? AND NOT EXISTS (SELECT 1 FROM '+a+' a'+hint('live')+' WHERE a.version='+h+'.version) AND NOT EXISTS (SELECT 1 FROM '+r+' r'+hint('ref')+' WHERE r.'+col+'='+h+'.version) AND NOT EXISTS (SELECT 1 FROM '+l+' l'+hint('lease')+' WHERE l.'+col+'='+h+'.version AND (l.expires_at IS NULL OR l.expires_at>?))';",
    "        const expected=state==='free'?1:0;",
    "        const result=await batch([['EXPLAIN QUERY PLAN '+sql,version,100],[sql,version,100],['SELECT COUNT(*) AS n FROM '+h+' WHERE version=?',version],...(expected?[['INSERT INTO '+h+' VALUES(?,\\'free\\')',version]]:[])]);",
    "        const meta=result[1].meta??{}, plan=result[0].results.map(row=>row.detail);",
    "        check(meta.changes===expected&&result[2].results[0].n===1-expected,'delete semantics '+state);",
    "        check(Number.isSafeInteger(meta.rows_read)&&meta.rows_read>=0&&Number.isSafeInteger(meta.rows_written)&&meta.rows_written>=0,'metadata');",
    "        check(plan.length>0&&plan.every(s=>typeof s==='string'&&s.length>0),'plan');",
    "        cases.push({population,skew,phase,namespace:idx,state,forced,changes:meta.changes,rowsRead:meta.rows_read,rowsWritten:meta.rows_written,scan:plan.filter(s=>/\\bSCAN\\b/.test(s)),plan});",
    "      }",
    "    }",
    "    for(const {h,offset} of ns) {",
    "      const v=offset+1; let rejected=false;",
    "      try {await batch([['DELETE FROM '+h+' WHERE version=?',v],['INSERT INTO '+f+' VALUES(0)']]);}",
    "      catch(e){rejected=/CHECK constraint failed/i.test(String(e?.message??e));}",
    "      const after=await batch([['SELECT payload FROM '+h+' WHERE version=?',v]]);",
    "      check(rejected&&after[0].results[0]?.payload==='free','late rollback');",
    "    }",
    "    const integrity=await batch([['PRAGMA foreign_key_check('+r+')'],['SELECT COUNT(*) AS n FROM '+r],['SELECT COUNT(*) AS n FROM '+l]]);",
    "    check(integrity[0].results.length===0&&integrity[1].results[0].n===population&&integrity[2].results[0].n===population,'retained refs and leases');",
    "    groups.push({population,skew,analyzed,rollback:true,integrity:true});",
    "  }",
    "  return {cases,groups,productionRowsScanned:0};",
    "}",
    "async function probeNullableHistoryRef(db) {",
    "  const p='u04nr_', u=p+'user', x=p+'x', uh=p+'user_history', xh=p+'x_history', l=p+'leases', r=p+'refs', legacy=p+'legacy_refs', resource=p+'resource', f=p+'fail';",
    "  const tables=[u,x,uh,xh,l,r,legacy,resource,f];",
    "  const batch=async entries=>{",
    "    const result=await db.batch(entries.map(([sql,...args])=>args.length?db.prepare(sql).bind(...args):db.prepare(sql)));",
    "    if(result.length!==entries.length||result.some(row=>row.success!==true))throw Error('nullable ref batch failed');",
    "    return result;",
    "  };",
    "  const query=async(sql,...args)=>(await batch([[sql,...args]]))[0].results;",
    "  const check=(ok,label)=>{if(!ok)throw Error('nullable history: '+label);};",
    "  const actor=row=>({discord_id:row.discord_id??null,discord_name:row.discord_name??null,x_user_id:row.active_x_user_id??null,x_name:row.x_name??null,icon_url:row.x_icon_url||row.user_image||null});",
    "  const strict=\"SELECT CASE WHEN changes()=1 THEN 1 ELSE json('!') END\";",
    "  const source='SELECT u.discord_id,u.name AS discord_name,u.active_x_user_id,u.image AS user_image,x.x_name,x.icon_url AS x_icon_url FROM '+u+' u LEFT JOIN '+x+' x ON x.id=u.active_x_user_id WHERE u.id=?';",
    "  const history='SELECT u.discord_id,u.name AS discord_name,u.active_x_user_id,u.image AS user_image,x.x_name,x.icon_url AS x_icon_url FROM '+r+' r JOIN '+uh+' u ON u.version=r.user_version LEFT JOIN '+xh+' x ON x.version=r.x_version AND x.id=u.active_x_user_id WHERE r.id=?';",
    "  const acquire='INSERT INTO '+l+' SELECT ?,u.version,x.version FROM '+u+' u JOIN '+uh+' h ON h.version=u.version AND h.id=u.id AND h.active_x_user_id IS u.active_x_user_id LEFT JOIN '+x+' x ON x.id=u.active_x_user_id LEFT JOIN '+xh+' k ON k.version=x.version AND k.id=x.id WHERE u.id=? AND (x.id IS NULL OR k.version IS NOT NULL)';",
    "  const finalize=(id)=>[['UPDATE '+resource+' SET value=? WHERE id=1','after'],['INSERT INTO '+r+' SELECT id,user_version,x_version FROM '+l+' WHERE id=?',id],[strict],['DELETE FROM '+l+' WHERE id=?',id],[strict]];",
    "  const snap=async()=>JSON.stringify((await batch(tables.map(t=>['SELECT * FROM '+t+' ORDER BY 1']))).map(v=>v.results));",
    "  const rejected=async(entries,reason)=>{const before=await snap();let error='';try{await batch(entries);}catch(e){error=String(e?.message??e);}check(reason.test(error)&&before===await snap(),'expected rejection '+reason);};",
    "  await batch([",
    "    ['CREATE TABLE '+u+'(id TEXT PRIMARY KEY,version INTEGER NOT NULL,discord_id TEXT,name TEXT,active_x_user_id TEXT,image TEXT)'],",
    "    ['CREATE TABLE '+x+'(id TEXT PRIMARY KEY,version INTEGER NOT NULL,x_name TEXT,icon_url TEXT)'],",
    "    ['CREATE TABLE '+uh+'(version INTEGER PRIMARY KEY CHECK(version>0),id TEXT NOT NULL,discord_id TEXT,name TEXT,active_x_user_id TEXT,image TEXT)'],",
    "    ['CREATE TABLE '+xh+'(version INTEGER PRIMARY KEY CHECK(version>0),id TEXT NOT NULL,x_name TEXT,icon_url TEXT)'],",
    "    ['CREATE TABLE '+l+'(id TEXT PRIMARY KEY,user_version INTEGER NOT NULL REFERENCES '+uh+'(version),x_version INTEGER REFERENCES '+xh+'(version))'],",
    "    ['CREATE TABLE '+r+'(id TEXT PRIMARY KEY,user_version INTEGER NOT NULL REFERENCES '+uh+'(version),x_version INTEGER REFERENCES '+xh+'(version))'],",
    "    ['CREATE TABLE '+legacy+'(id TEXT PRIMARY KEY,user_version INTEGER NOT NULL REFERENCES '+uh+'(version),x_version INTEGER NOT NULL REFERENCES '+xh+'(version))'],",
    "    ['CREATE TABLE '+resource+'(id INTEGER PRIMARY KEY,value TEXT)'],['CREATE TABLE '+f+'(n INTEGER CHECK(n=1))'],",
    "    ['INSERT INTO '+resource+' VALUES(1,\\'before\\')'],",
    "    ['INSERT INTO '+xh+' VALUES(11,\\'linked\\',\\'X linked\\',\\'x-icon\\'),(12,\\'\\',\\'X empty\\',\\'\\'),(13,\\'other\\',\\'X other\\',\\'other-icon\\')'],",
    "    ['INSERT INTO '+x+' SELECT id,version,x_name,icon_url FROM '+xh],",
    "    ['INSERT INTO '+uh+' VALUES(1,\\'no-x\\',\\'d1\\',\\'No X\\',NULL,\\'user-icon\\'),(2,\\'dangling\\',\\'d2\\',\\'Dangling\\',\\'missing\\',\\'user-icon\\'),(3,\\'linked\\',\\'d3\\',\\'Linked\\',\\'linked\\',\\'user-icon\\'),(4,\\'empty-id\\',\\'d4\\',\\'Empty ID\\',\\'\\',\\'user-icon\\')'],",
    "    ['INSERT INTO '+u+' SELECT id,version,discord_id,name,active_x_user_id,image FROM '+uh],",
    "  ]);",
    "  check((await query('PRAGMA foreign_keys'))[0].foreign_keys===1,'foreign keys enabled');",
    "  const cases=[];",
    "  for(const [id,userVersion,xVersion] of [['no-x',1,null],['dangling',2,null],['linked',3,11],['empty-id',4,12]]) {",
    "    const expected=JSON.stringify(actor((await query(source,id))[0]));",
    "    if(xVersion===null) await rejected([['UPDATE '+resource+' SET value=\\'bad\\' WHERE id=1'],['INSERT INTO '+legacy+' VALUES(?,?,?)',id,userVersion,-1]],/FOREIGN KEY/);",
    "    await batch([[acquire,id,id],[strict]]);",
    "    const held=(await query('SELECT user_version,x_version FROM '+l+' WHERE id=?',id))[0];",
    "    check(held.user_version===userVersion&&held.x_version===xVersion,'exact acquired reference '+id);",
    "    await rejected([...finalize(id),['INSERT INTO '+f+' VALUES(0)']],/CHECK constraint/);",
    "    await batch(finalize(id));",
    "    check((await query('SELECT COUNT(*) AS n FROM '+l+' WHERE id=?',id))[0].n===0,'lease consumed');",
    "    check(JSON.stringify(actor((await query(history,id))[0]))===expected,'exact decoded snapshot');",
    "    await rejected(finalize(id),/malformed JSON/);",
    "    await rejected([['DELETE FROM '+uh+' WHERE version=?',userVersion]],/FOREIGN KEY/);",
    "    if(xVersion!==null)await rejected([['DELETE FROM '+xh+' WHERE version=?',xVersion]],/FOREIGN KEY/);",
    "    cases.push({id,userVersion,xVersion,actorJson:expected});",
    "  }",
    "  await batch([['INSERT INTO '+xh+' VALUES(14,\\'missing\\',\\'Late X\\',\\'late-icon\\')'],['INSERT INTO '+x+' SELECT id,version,x_name,icon_url FROM '+xh+' WHERE version=14'],['UPDATE '+x+' SET version=13 WHERE id=\\'linked\\'']]);",
    "  check(JSON.stringify(actor((await query(history,'dangling'))[0]))===cases[1].actorJson,'later X creation must not alter history');",
    "  await rejected([[acquire,'wrong-x','linked'],[strict]],/malformed JSON/);",
    "  await batch([['UPDATE '+x+' SET version=99 WHERE id=\\'linked\\'']]);",
    "  await rejected([[acquire,'missing-history','linked'],[strict]],/malformed JSON/);",
    "  await rejected([[acquire,'missing-user','unknown'],[strict]],/malformed JSON/);",
    "  // FK validity alone cannot enforce the intended actor pair or the absence marker.",
    "  await batch([['INSERT INTO '+r+' VALUES(\\'wrong-pair\\',3,13)'],['INSERT INTO '+r+' VALUES(\\'false-absence\\',3,NULL)']]);",
    "  const wrong=JSON.stringify(actor((await query(history,'wrong-pair'))[0]));",
    "  const absent=JSON.stringify(actor((await query(history,'false-absence'))[0]));",
    "  check(wrong!==cases[2].actorJson&&absent!==cases[2].actorJson,'FK-only negative controls');",
    "  check((await query('PRAGMA foreign_key_check')).length===0,'integrity');",
    "  return {cases,wrongPairFkAccepted:true,falseAbsenceFkAccepted:true,guardedAcquisition:true,productionRowsScanned:0};",
    "}",
    "async function probeActorReadEnvelope(db) {",
    "  const u='u04re_user_history', x='u04re_x_history', r='u04re_refs';",
    "  const limit=48*1024, enc=new TextEncoder();",
    "  const bytes=v=>enc.encode(v).byteLength;",
    "  const batch=async entries=>{",
    "    const result=await db.batch(entries.map(([sql,...args])=>args.length?db.prepare(sql).bind(...args):db.prepare(sql)));",
    "    if(result.length!==entries.length||result.some(row=>row.success!==true))throw Error('actor reader envelope batch failed');",
    "    return result;",
    "  };",
    "  const query=async(sql,...args)=>(await batch([[sql,...args]]))[0].results;",
    "  const check=(ok,label)=>{if(!ok)throw Error('actor reader envelope: '+label);};",
    "  const actor=row=>({discord_id:row.discord_id??null,discord_name:row.discord_name??null,x_user_id:row.active_x_user_id??null,x_name:row.x_name??null,icon_url:row.x_icon_url||row.user_image||null});",
    "  const join=' FROM '+r+' r JOIN '+u+' u ON u.version=r.user_version LEFT JOIN '+x+' x ON x.version=r.x_version AND x.id=u.active_x_user_id';",
    "  const detailSql='SELECT u.discord_id,u.name AS discord_name,u.active_x_user_id,u.image AS user_image,x.x_name,x.icon_url AS x_icon_url,length(CAST(u.name AS BLOB)) AS stored_name_bytes'+join+' WHERE r.id=?';",
    "  const listSql='SELECT r.id AS actor_ref_id,u.name AS discord_name,u.active_x_user_id AS x_user_id,x.x_name AS x_name'+join;",
    "  await batch([",
    "    ['CREATE TABLE '+u+'(version INTEGER PRIMARY KEY,discord_id TEXT,name TEXT,active_x_user_id TEXT,image TEXT)'],",
    "    ['CREATE TABLE '+x+'(version INTEGER PRIMARY KEY,id TEXT,x_name TEXT,icon_url TEXT)'],",
    "    ['CREATE TABLE '+r+'(id TEXT PRIMARY KEY,user_version INTEGER NOT NULL REFERENCES '+u+'(version),x_version INTEGER REFERENCES '+x+'(version))'],",
    "  ]);",
    "  const cases=[];",
    "  const specs=[",
    "    ['ordinary','Name','x','X name','icon',false],",
    "    ['wide-user-name','n'.repeat(limit),'x','X name','icon',true],",
    "    ['wide-x-name','Name','x','x'.repeat(limit),'icon',true],",
    "    ['wide-dangling-id','Name','i'.repeat(limit),null,'icon',true],",
    "    ['wide-icon','Name','x','X name','\\u{1f642}'.repeat(20000),false],",
    "    ['escaped-unicode','\"\\\\\\n\\t\\u2028\\u{1f642}'.repeat(7000),'x','X name','icon',true],",
    "    ['nul-unicode','before\\u0000'+'\\u{1f642}'.repeat(20000),'x','X name','icon',null],",
    "    ...Array.from({length:4},(_,i)=>['page-'+i,'p'.repeat(14000),'x','X name','icon',false]),",
    "  ];",
    "  for(let i=0;i<specs.length;i++) {",
    "    const [id,name,active,xName,image,overflow]=specs[i],v=i+1,xv=xName===null?null:100+v;",
    "    await batch([['INSERT INTO '+u+' VALUES(?,?,?,?,?)',v,'d',name,active,image],...(xv===null?[]:[['INSERT INTO '+x+' VALUES(?,?,?,NULL)',xv,active,xName]]),['INSERT INTO '+r+' VALUES(?,?,?)',id,v,xv]]);",
    "    const row=(await query(detailSql,id))[0],canonical=JSON.stringify(actor(row));",
    "    const listRow=(await query(listSql+' WHERE r.id=?',id))[0];",
    "    check(typeof row.discord_name==='string'&&row.stored_name_bytes===bytes(name),'raw seed bytes '+id);",
    "    check(listRow.discord_name===row.discord_name&&listRow.x_user_id===row.active_x_user_id&&listRow.x_name===row.x_name,'decoder parity '+id);",
    "    const listBytes=bytes(JSON.stringify({rows:[listRow],operators:[]}));",
    "    if(overflow!==null)check((listBytes>limit)===overflow,'list overflow '+id);",
    "    const points=Array.from(canonical), chunks=[];",
    "    for(let offset=0;offset<points.length;offset+=12000){",
    "      const chunk=points.slice(offset,offset+12000).join('');",
    "      const item={offset,total:points.length,chunk,nextOffset:offset+12000<points.length?offset+12000:null};",
    "      const wire=JSON.stringify(item),decoded=JSON.parse(wire);",
    "      check(bytes(wire)<=limit&&decoded.chunk===chunk,'serialized detail bound '+id);",
    "      check(decoded.offset===offset&&decoded.total===points.length&&decoded.nextOffset===item.nextOffset,'offset '+id);",
    "      chunks.push({decoded,wireBytes:bytes(wire),payloadBytes:bytes(chunk)});",
    "    }",
    "    check(chunks.map(c=>c.decoded.chunk).join('')===canonical,'exact decoded JSON '+id);",
    "    cases.push({id,listBytes,overflow:listBytes>limit,storedNameBytes:row.stored_name_bytes,decodedNameBytes:bytes(row.discord_name),canonicalBytes:bytes(canonical),chunkCount:chunks.length,maxChunkBytes:Math.max(...chunks.map(c=>c.payloadBytes)),maxWireBytes:Math.max(...chunks.map(c=>c.wireBytes))});",
    "  }",
    "  const page=await query(listSql+\" WHERE r.id LIKE 'page-%' ORDER BY r.id\");",
    "  const pageBytes=bytes(JSON.stringify({rows:page,operators:[]}));",
    "  check(page.length===4&&pageBytes>limit&&cases.filter(c=>c.id.startsWith('page-')).every(c=>!c.overflow),'aggregate list overflow');",
    "  const full='a'.repeat(limit), wire=JSON.stringify({offset:0,total:limit,chunk:full,nextOffset:null});",
    "  check(bytes(full)===limit&&bytes(wire)>limit,'payload-only accounting negative control');",
    "  check((await query('PRAGMA foreign_key_check('+r+')')).length===0,'integrity');",
    "  return {cases,pageBytes,payloadOnlyBytes:bytes(full),payloadOnlyWireBytes:bytes(wire),productionRowsScanned:0};",
    "}",
    "async function probeBoundedActorList(db) {",
    "  const u='u04bp_u',x='u04bp_x',r='u04bp_r';",
    "  const limit=48*1024,pageSize=4,rawCap=1800,enc=new TextEncoder();",
    "  const bytes=v=>enc.encode(JSON.stringify(v)).byteLength;",
    "  const check=(ok,label)=>{if(!ok)throw Error('bounded actor list: '+label);};",
    "  const batch=async entries=>{",
    "    const result=await db.batch(entries.map(([sql,...args])=>args.length?db.prepare(sql).bind(...args):db.prepare(sql)));",
    "    check(result.length===entries.length&&result.every(v=>v.success===true),'batch');",
    "    return result;",
    "  };",
    "  const query=async(sql,...args)=>(await batch([[sql,...args]]))[0].results;",
    "  await batch([",
    "    ['CREATE TABLE '+u+'(version INTEGER PRIMARY KEY,name TEXT,active_x_user_id TEXT)'],",
    "    ['CREATE TABLE '+x+'(version INTEGER PRIMARY KEY,id TEXT,x_name TEXT)'],",
    "    ['CREATE TABLE '+r+'(id TEXT PRIMARY KEY,user_version INTEGER NOT NULL REFERENCES '+u+'(version),x_version INTEGER REFERENCES '+x+'(version))'],",
    "  ]);",
    "  const specs=[",
    "    ...Array.from({length:4},(_,i)=>['ctrl-'+i,'\\u0001'.repeat(rawCap-8),'x','X']),",
    "    ['small','Name','x','X'],['empty','','',''],['null',null,null,null],",
    "    ['edge','a'.repeat(rawCap-6),'x','X'],['over','a'.repeat(rawCap-5),'x','X'],",
    "    ['escaped','\\u0001'.repeat(rawCap-9),'x','X'],['unicode','\\u{1f642}'.repeat(400),'x','X'],",
    "    ['wide-user','n'.repeat(49152),'x','X'],['wide-x','Name','x','x'.repeat(49152)],",
    "    ['wide-id','Name','i'.repeat(49152),null],['wide-ref-'+('r'.repeat(10000)),'Name','x','X'],",
    "    ...Array.from({length:4},(_,i)=>['page-'+i,'p'.repeat(14000),'x','X']),",
    "    ['nul','before\\u0000after','x','X'],['malformed','placeholder','x','X'],['blob','placeholder','x','X'],",
    "  ];",
    "  for(let i=0;i<specs.length;i++){",
    "    const [id,name,active,xName]=specs[i],v=i+1,xv=xName===null?null:100+v;",
    "    await batch([['INSERT INTO '+u+' VALUES(?,?,?)',v,name,active],...(xv===null?[]:[['INSERT INTO '+x+' VALUES(?,?,?)',xv,active,xName]]),['INSERT INTO '+r+' VALUES(?,?,?)',id,v,xv]]);",
    "  }",
    "  await batch([[\"UPDATE \"+u+\" SET name=CAST(X'61F080808062' AS TEXT) WHERE version=(SELECT user_version FROM \"+r+\" WHERE id='malformed')\"],[\"UPDATE \"+u+\" SET name=X'610062' WHERE version=(SELECT user_version FROM \"+r+\" WHERE id='blob')\"]]);",
    "  const join=' FROM '+r+' r JOIN '+u+' u ON u.version=r.user_version LEFT JOIN '+x+' x ON x.version=r.x_version AND x.id=u.active_x_user_id';",
    "  const fields=['r.id','u.name','u.active_x_user_id','x.x_name'];",
    "  const valid=fields.map(f=>\"typeof(\"+f+\") IN ('text','null')\").join(' AND ');",
    "  const length=fields.map(f=>'COALESCE(length(CAST('+f+' AS BLOB)),0)').join('+');",
    "  const inline='('+valid+' AND ('+length+')<='+rawCap+')';",
    "  const names=['actor_ref_id','discord_name','x_user_id','x_name'];",
    "  const direct=fields.map((f,i)=>f+' AS '+names[i]).join(',');",
    "  const bounded=fields.map((f,i)=>'CASE WHEN '+inline+' THEN '+f+' ELSE NULL END AS '+names[i]).join(',');",
    "  const keys='r.rowid AS seq,r.user_version AS uv,r.x_version AS xv';",
    "  const sql='SELECT '+keys+',CASE WHEN '+inline+' THEN 1 ELSE 0 END AS inline,'+bounded+join+' WHERE r.rowid>? ORDER BY r.rowid LIMIT ?';",
    "  const oracle='SELECT '+keys+','+direct+join;",
    "  const all=await query(oracle+' ORDER BY r.rowid'); // Disposable oracle only.",
    "  const expectedInline=new Set(['small','empty','null','edge','escaped','unicode','nul','malformed',...Array.from({length:4},(_,i)=>'ctrl-'+i)]);",
    "  const legacyPageBytes=bytes({rows:all.filter(o=>o.actor_ref_id.startsWith('page-')),operators:[]});",
    "  check(legacyPageBytes>limit,'legacy aggregate overflow');",
    "  const pages=[],seen=[],recovered=[];let cursor=0,inlineCount=0,refCount=0,lookupCount=0;",
    "  while(true){",
    "    const rows=await query(sql,cursor,pageSize);",
    "    if(!rows.length)break;",
    "    check(rows.length<=pageSize&&bytes({results:rows})<=limit,'provider result envelope');",
    "    const out=[];",
    "    for(const row of rows){",
    "      check(Number.isSafeInteger(row.seq)&&row.seq>cursor&&Number.isSafeInteger(row.uv)&&(row.xv===null||Number.isSafeInteger(row.xv)),'bounded fixture reference');",
    "      check(!seen.includes(row.seq),'duplicate');seen.push(row.seq);",
    "      const identity={seq:row.seq,uv:row.uv,xv:row.xv};",
    "      const full=all.find(o=>o.seq===row.seq);check(!!full,'oracle row');",
    "      check((row.inline===1)===expectedInline.has(full.actor_ref_id),'inline/ref classification');",
    "      const pick=o=>Object.fromEntries(names.map(n=>[n,o[n]]));",
    "      if(row.inline===1){",
    "        check(JSON.stringify(pick(row))===JSON.stringify(pick(full)),'inline parity');",
    "        out.push({kind:'inline',...identity,row:pick(row)});recovered.push(pick(row));inlineCount++;",
    "      }else{",
    "        check(row.inline===0&&names.every(n=>row[n]===null),'no overflow raw transfer');",
    "        out.push({kind:'ref',...identity});refCount++;",
    "        // Full-value recovery is only an oracle; production needs the bounded raw-chunk path.",
    "        const read=await query(oracle+' WHERE r.rowid=? AND r.user_version=? AND r.x_version IS ?',row.seq,row.uv,row.xv);",
    "        lookupCount++;check(read.length===1&&JSON.stringify(pick(read[0]))===JSON.stringify(pick(full)),'versioned ref recovery');",
    "        recovered.push(pick(read[0]));",
    "      }",
    "      cursor=row.seq;",
    "    }",
    "    const page={rows:out,nextCursor:cursor,operators:[]};",
    "    check(bytes(page)<=limit,'complete list envelope');",
    "    pages.push({count:out.length,wireBytes:bytes(page),providerBytes:bytes({results:rows}),inline:out.filter(o=>o.kind==='inline').length});",
    "  }",
    "  check(seen.length===all.length&&seen.every((v,i)=>v===all[i].seq),'stable complete traversal');",
    "  check(recovered.length===all.length&&recovered.every((v,i)=>JSON.stringify(v)===JSON.stringify(Object.fromEntries(names.map(n=>[n,all[i][n]])))),'lossless fixture oracle');",
    "  check(inlineCount>0&&refCount>0&&lookupCount===refCount,'inline and reference controls');",
    "  const last=all.at(-1);",
    "  check((await query(oracle+' WHERE r.rowid=? AND r.user_version=? AND r.x_version IS ?',last.seq,last.uv+1,last.xv)).length===0,'wrong user version');",
    "  check((await query(oracle+' WHERE r.rowid=? AND r.user_version=? AND r.x_version IS ?',last.seq,last.uv,null)).length===0,'wrong X version');",
    "  check((await query('PRAGMA foreign_key_check('+r+')')).length===0,'integrity');",
    "  return {cases:all.length,pages,legacyPageBytes,inlineCount,refCount,lookupCount,rawCap,pageSize,productionRowsScanned:0};",
    "}",
    "async function probeLateSelfLinks(db) {",
    "  // SEC-933 cross-owner feasibility: same late read, no authorization or ID policy change.",
    "  // Use D1's own decoded rows as the oracle; never assume its malformed TEXT decoder.",
    "  const x='u04sl_x',l='u04sl_l';",
    "  let checks=0;",
    "  const check=(ok,label)=>{checks++;if(!ok)throw Error('late self links: '+label);};",
    "  const batch=async entries=>{",
    "    const result=await db.batch(entries.map(([sql,...args])=>args.length?db.prepare(sql).bind(...args):db.prepare(sql)));",
    "    check(result.length===entries.length&&result.every(r=>r.success===true),'batch');return result;",
    "  };",
    "  await batch([",
    "    ['CREATE TABLE '+x+'(id TEXT PRIMARY KEY,approval_status TEXT)'],",
    "    ['CREATE TABLE '+l+'(x_user_id TEXT NOT NULL REFERENCES '+x+'(id),auth_user_id TEXT NOT NULL,link_role TEXT NOT NULL,PRIMARY KEY(x_user_id,auth_user_id))'],",
    "    ['CREATE INDEX '+l+'_auth ON '+l+'(auth_user_id,link_role,x_user_id)'],",
    "    [\"WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<1499) INSERT INTO \"+x+\" SELECT printf('sec_%04d',i),'approved' FROM n\"],",
    "    [\"INSERT INTO \"+x+\" VALUES('sec_pending','pending'),('sec_rejected','rejected'),('sec_imported','imported'),('sec_other','approved')\"],",
    "  ]);",
    "  const specs=[], seeds=[];",
    "  const grouped=async entries=>{for(let i=0;i<entries.length;i+=12)await batch(entries.slice(i,i+12));};",
    "  for(const role of ['owner','manager']) {",
    "    for(const n of [0,1,100,101,1500]) {",
    "      const actor=role+'-'+n;",
    "      seeds.push(",
    "        [\"INSERT INTO \"+l+\" SELECT id,?,? FROM \"+x+\" WHERE id GLOB 'sec_[0-9][0-9][0-9][0-9]' ORDER BY id LIMIT ?\",actor,role,n],",
    "        [\"INSERT INTO \"+l+\" SELECT id,?,? FROM \"+x+\" WHERE approval_status<>'approved'\",actor,role],",
    "      );",
    "      specs.push({actor,target:'sec_0000',count:n,expected:n?1:0});",
    "      if(n===1500)specs.push({actor,target:'sec_1499',count:n,expected:1},{actor,target:'SEC_0000',count:n,expected:0},{actor,target:'sec_pending',count:n,expected:0},{actor,target:'sec_other',count:n,expected:0});",
    "    }",
    "  }",
    "  seeds.push([\"INSERT INTO \"+l+\" VALUES('sec_other','unrelated','owner')\"]);",
    "  const hexes=['4142004344','414200','410042','5F00','616200FF','80','FF','EFBBBF4142','4142FF','F09F9982','E697A5','EFBFBD','00'];",
    "  for(const hex of hexes)seeds.push([\"INSERT INTO \"+x+\" VALUES(CAST(X'\"+hex+\"' AS TEXT),'approved')\"]);",
    "  for(const role of ['owner','manager']) {",
    "    for(const hex of hexes){",
    "      const actor=role+'-legacy-'+hex;",
    "      seeds.push([\"INSERT INTO \"+l+\" VALUES(CAST(X'\"+hex+\"' AS TEXT),?,?)\",actor,role]);",
    "      specs.push({actor,hex,count:1});",
    "      // Force a separate canonical target even if the actual decoder yields a noncanonical ID.",
    "      const canonicalTargets={'4142004344':'AB','414200':'AB','410042':'A','5F00':'_','616200FF':'ab','EFBBBF4142':'AB','4142FF':'AB'};",
    "      specs.push({actor,hex,target:canonicalTargets[hex]??'A',caseId:'canonical-'+hex,count:1,expected:1});",
    "    }",
    "  }",
    "  for(const role of ['owner','manager']){",
    "    const actor=role+'-mixed';",
    "    seeds.push([\"INSERT INTO \"+l+\" SELECT id,?,? FROM \"+x+\" WHERE approval_status='approved' AND id<>'sec_other'\",actor,role]);",
    "    specs.push({actor,target:'sec_0000',count:1513,expected:14},{actor,target:'sec_absent',count:1513,expected:13});",
    "  }",
    "  // Seed after the original mixed actors: keep their previous 1513-row oracle unchanged.",
    "  seeds.push([\"WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<1499) INSERT INTO \"+x+\" SELECT printf('legacy-%04d',i),'approved' FROM n\"]);",
    "  for(const role of ['owner','manager']){",
    "    const actor=role+'-all-legacy',plus=actor+'-plus';",
    "    for(const who of [actor,plus])seeds.push([\"INSERT INTO \"+l+\" SELECT id,?,? FROM \"+x+\" WHERE id GLOB 'legacy-[0-9][0-9][0-9][0-9]'\",who,role]);",
    "    seeds.push([\"INSERT INTO \"+l+\" VALUES('sec_0000',?,?)\",plus,role]);",
    "    specs.push({actor,target:'sec_0000',count:1500,expected:1500},{actor:plus,target:'sec_0000',count:1501,expected:1501});",
    "  }",
    "  await grouped(seeds);",
    "  const base='SELECT a.x_user_id FROM '+l+' a INNER JOIN '+x+\" b ON b.id=a.x_user_id WHERE a.auth_user_id=? AND b.approval_status='approved'\";",
    "  const ordinary=\"(typeof(a.x_user_id)='text' AND length(CAST(a.x_user_id AS BLOB))=length(a.x_user_id) AND a.x_user_id NOT GLOB '*[^a-zA-Z0-9_]*')\";",
    "  const exact=base+' AND CAST(a.x_user_id AS BLOB)=CAST(? AS BLOB)';",
    "  const projection=base+' AND (CAST(a.x_user_id AS BLOB)=CAST(? AS BLOB) OR NOT '+ordinary+')';",
    "  const alternative=base+\" AND (a.x_user_id = ? COLLATE BINARY OR typeof(a.x_user_id)<>'text' OR a.x_user_id GLOB '*[^a-zA-Z0-9_]*' OR length(CAST(a.x_user_id AS BLOB))<>length(a.x_user_id))\";",
    "  const eligible=id=>typeof id==='string'&&id.length>=1&&id.length<=15&&!/[^a-zA-Z0-9_]/.test(id);",
    "  const ids=r=>r.results.map(row=>row.x_user_id);",
    "  const bytes=r=>new TextEncoder().encode(JSON.stringify({results:r.results})).byteLength;",
    "  const metric=r=>Number.isSafeInteger(r.meta?.rows_read)&&r.meta.rows_read>=0?r.meta.rows_read:null;",
    "  const receipts=[];",
    "  for(const spec of specs){",
    "    const [full]=await batch([[base,spec.actor]]);",
    "    const before=ids(full);",
    "    check(before.length===spec.count,spec.actor+' oracle count');",
    "    check(before.every(v=>typeof v==='string'),spec.actor+' TEXT result');",
    "    const target=spec.target??before[0];",
    "    const use=eligible(target);",
    "    const [filtered,raw,optimized]=use?await batch([[projection,spec.actor,target],[exact,spec.actor,target],[alternative,spec.actor,target]]):[full,null,full];",
    "    const after=ids(filtered), opt=ids(optimized);",
    "    check(JSON.stringify([...opt].sort())===JSON.stringify([...after].sort()),spec.actor+' reordered decoded multiset');",
    "    check(opt.includes(target)===before.includes(target),spec.actor+' reordered decoded membership');",
    "    check(bytes(optimized)===bytes(filtered),spec.actor+' reordered envelope bytes');",
    "    if(!use)check(optimized===full,spec.actor+' reordered full fallback');",
    "    check(after.includes(target)===before.includes(target),spec.actor+' decoded membership');",
    "    check(after.length<=before.length,spec.actor+' projection count');",
    "    if(spec.expected!==undefined)check(after.length===spec.expected,spec.actor+' ordinary result count');",
    "    if(spec.hex&&!spec.caseId)check(after.includes(target),spec.actor+' alias-only retained');",
    "    if(spec.caseId)check(use,spec.actor+' forced canonical comparison');",
    "    if(!use)check(filtered===full,spec.actor+' full fallback');",
    "    receipts.push({actor:spec.actor,caseId:spec.caseId??spec.hex??spec.target,hex:spec.hex??null,eligible:use,full:before.length,filtered:after.length,rawAlias:raw!==null&&before.includes(target)&&!ids(raw).includes(target),fullBytes:bytes(full),filteredBytes:bytes(filtered),fullRowsRead:metric(full),filteredRowsRead:metric(filtered),optimized:opt.length,optimizedBytes:bytes(optimized),optimizedRowsRead:metric(optimized)});",
    "  }",
    "  const [fk,quick]=await batch([['PRAGMA foreign_key_check('+l+')'],['PRAGMA quick_check']]);",
    "  check(fk.results.length===0,'foreign keys');",
    "  check(quick.results.length===1&&Object.values(quick.results[0])[0]==='ok','quick check');",
    "  check(receipts.length===78,'case count');",
    "  return {receipts,checks,aliases:receipts.filter(r=>r.rawAlias).length,productionRowsScanned:0};",
    "}",
    "async function probeOperatorEnvelope(db) {",
    "  // Disposable copy of the CURRENT operator join and row-only byte budget.",
    "  // Do not select an overflow policy or change the public response contract.",
    "  const u='u04op_u',x='u04op_x',rowLimit=48*1024,wireLimit=64*1024;",
    "  const bytes=v=>new TextEncoder().encode(JSON.stringify(v)).byteLength;",
    "  let checks=0;",
    "  const check=(ok,label)=>{checks++;if(!ok)throw Error('operator envelope: '+label);};",
    "  const batch=async entries=>{",
    "    const rs=await db.batch(entries.map(([sql,...args])=>args.length?db.prepare(sql).bind(...args):db.prepare(sql)));",
    "    check(rs.length===entries.length&&rs.every(r=>r.success===true),'batch');return rs;",
    "  };",
    "  const query=async(sql,...args)=>(await batch([[sql,...args]]))[0].results;",
    "  await batch([[`CREATE TABLE ${u}(id TEXT PRIMARY KEY,name TEXT,active_x_user_id TEXT)`],[`CREATE TABLE ${x}(id TEXT PRIMARY KEY,x_name TEXT NOT NULL)`],[`CREATE INDEX ${x}_lower_id ON ${x}(lower(id))`]]);",
    "  const variants=Array.from({length:16},(_,i)=>Array.from('abcd',(c,j)=>i&(1<<j)?c.toUpperCase():c).join(''));",
    "  const cases=[",
    "    {label:'ordinary',users:[['a','Name','a-x'],['b',null,'missing-x']],xs:[['a-x','X']],actors:['a','b'],operators:2,overflow:false},",
    "    {label:'deleted',users:[],xs:[],actors:['deleted'],operators:0,overflow:false},",
    "    {label:'duplicate-actor',users:[['a','Name',null]],xs:[],actors:['a','a','a'],operators:1,overflow:false},",
    "    {label:'wide-user',users:[['a','n'.repeat(70000),null]],xs:[],actors:['a'],operators:1,overflow:true},",
    "    {label:'escaped-x',users:[['a','Name','a-x']],xs:[['a-x','\\u0001'.repeat(12000)]],actors:['a'],operators:1,overflow:true},",
    "    {label:'case-fanout',users:[['a','Name','abcd']],xs:variants.map(id=>[id,'x'.repeat(4500)]),actors:['a'],operators:16,overflow:true},",
    "    {label:'aggregate',users:Array.from({length:4},(_,i)=>['a'+i,'n'.repeat(18000),null]),xs:[],actors:['a0','a1','a2','a3'],operators:4,overflow:true},",
    "    {label:'combined',users:[['a','n'.repeat(20000),null]],xs:[],actors:['a'],reason:'r'.repeat(46000),operators:1,overflow:true},",
    "    {label:'unicode-user',users:[['a','\\u{1f642}'.repeat(17000),null]],xs:[],actors:['a'],operators:1,overflow:true},",
    "  ];",
    "  const results=[];",
    "  for(const spec of cases){",
    "    await batch([[`DELETE FROM ${u}`],[`DELETE FROM ${x}`],...spec.users.map(row=>[`INSERT INTO ${u} VALUES(?,?,?)`,...row]),...spec.xs.map(row=>[`INSERT INTO ${x} VALUES(?,?)`,...row])]);",
    "    const candidates=spec.actors.map((id,i)=>({id:'audit-'+i,table_name:'events',target_id:'event',operation:'UPDATE',changed_keys_json:'[]',actor_user_id:id,actor_x_user_id:null,actor_snapshot_json:'{}',reason:spec.reason??null,context:null,retention_class:'normal',restore_strategy:'none',restore_status:'not_restorable',restore_unavailable_reason_code:null,restore_unavailable_message:null,payload_size_bytes:0,expires_at:null,created_at:1,payload:{before:null,after:null,inverse:null}}));",
    "    let used=0;const rows=[];",
    "    for(const row of candidates){const size=bytes(row);if(used+size>rowLimit)break;used+=size;rows.push(row);}",
    "    const actorIds=Array.from(new Set(rows.map(row=>row.actor_user_id).filter(Boolean)));",
    "    const operators=actorIds.length?await query(`SELECT u.id AS id,u.name AS name,u.active_x_user_id AS active_x_user_id,x.x_name AS x_name FROM ${u} u LEFT JOIN ${x} x ON lower(x.id)=lower(u.active_x_user_id) WHERE u.id IN (SELECT CAST(value AS TEXT) FROM json_each(?))`,JSON.stringify(actorIds)):[];",
    "    const expected=spec.users.filter(row=>actorIds.includes(row[0])).flatMap(([id,name,active])=>{",
    "      const matches=spec.xs.filter(([xid])=>active!==null&&xid.toLowerCase()===active.toLowerCase());",
    "      return (matches.length?matches:[[null,null]]).map(([,x_name])=>({id,name,active_x_user_id:active,x_name}));",
    "    });",
    "    const key=row=>JSON.stringify([row.id,row.name,row.active_x_user_id,row.x_name]);",
    "    check(JSON.stringify(operators.map(key).sort())===JSON.stringify(expected.map(key).sort()),spec.label+' exact operator multiset');",
    "    const body={limit:50,truncated:rows.length<candidates.length,rows,operators};",
    "    const wireBytes=bytes(body),rowOnlyBytes=bytes({...body,operators:[]}),operatorBytes=bytes(operators);",
    "    check(rows.length===candidates.length&&!body.truncated&&used<=rowLimit,spec.label+' row budget');",
    "    check(rowOnlyBytes<=wireLimit,spec.label+' empty-operator control');",
    "    check(operators.length===spec.operators,spec.label+' operator count');",
    "    check((wireBytes>wireLimit)===spec.overflow,spec.label+' full response classification');",
    "    if(spec.label==='combined')check(operatorBytes<wireLimit&&rowOnlyBytes<wireLimit&&wireBytes>wireLimit,'combined overflow');",
    "    results.push({label:spec.label,actors:actorIds.length,operators:operators.length,rowOnlyBytes,operatorBytes,wireBytes,overflow:wireBytes>wireLimit});",
    "  }",
    "  return {cases:results,overflows:results.filter(c=>c.overflow).length,checks,productionRowsScanned:0};",
    "}",
    "async function probeBoundedActorReference(db) {",
    "  // Isolated feasibility fixture only: production audit IDs, authorization,",
    "  // allocator/retention and cursor contracts remain separate decisions.",
    "  const legacy='u04br_legacy', stable='u04br_stable', grants='u04br_grants';",
    "  const enc=new TextEncoder(), limit=48*1024, chunkSize=4096;",
    "  let checks=0;",
    "  const check=(ok,label)=>{checks++;if(!ok)throw Error('bounded actor reference: '+label);};",
    "  const batch=async entries=>{",
    "    const rs=await db.batch(entries.map(([sql,...args])=>args.length?db.prepare(sql).bind(...args):db.prepare(sql)));",
    "    check(rs.length===entries.length&&rs.every(r=>r.success===true),'batch receipt');return rs;",
    "  };",
    "  const query=async(sql,...args)=>(await batch([[sql,...args]]))[0].results;",
    "  await batch([",
    "    ['CREATE TABLE '+legacy+'(id TEXT PRIMARY KEY,uv INTEGER NOT NULL,xv INTEGER)'],",
    "    ['CREATE TABLE '+stable+'(seq INTEGER PRIMARY KEY AUTOINCREMENT,scope TEXT NOT NULL,uv INTEGER NOT NULL,xv INTEGER,payload TEXT)'],",
    "    ['CREATE TABLE '+grants+'(principal TEXT NOT NULL,scope TEXT NOT NULL,PRIMARY KEY(principal,scope))'],",
    "    ['INSERT INTO '+legacy+' VALUES(?,?,?)','original',1,2],",
    "    ['INSERT INTO '+grants+' VALUES(?,?)','reader-a','scope-a'],",
    "    ['INSERT INTO '+grants+' VALUES(?,?)','reader-b','scope-b'],",
    "  ]);",
    "  const old=(await query('SELECT rowid AS seq,uv,xv FROM '+legacy))[0];",
    "  await batch([['DELETE FROM '+legacy],['INSERT INTO '+legacy+' VALUES(?,?,?)','replacement',1,2]]);",
    "  const reused=await query('SELECT id FROM '+legacy+' WHERE rowid=? AND uv=? AND xv IS ?',old.seq,old.uv,old.xv);",
    "  check(reused.length===1&&reused[0].id==='replacement','ordinary rowid reuse counterexample');",
    "  const payload='\\ufeffa\\u0000'+('\\u{1f642}\\u65e5').repeat(3000),raw=enc.encode(payload);",
    "  await batch([",
    "    ['INSERT INTO '+stable+'(scope,uv,xv,payload) VALUES(?,?,?,?)','scope-a',1,2,payload],",
    "    ['INSERT INTO '+stable+'(scope,uv,xv,payload) VALUES(?,?,?,?)','scope-b',1,2,'other scope'],",
    "    ['INSERT INTO '+stable+'(scope,uv,xv,payload) VALUES(?,?,?,?)','scope-a',3,null,'null version'],",
    "  ]);",
    "  const receipts=await query('SELECT seq,scope,uv,xv FROM '+stable+' ORDER BY seq');",
    "  check(receipts.length===3,'fixture receipt count');",
    "  const [a,b,n]=receipts;",
    "  const safeVersion=v=>Number.isSafeInteger(v)&&v>0;",
    "  const read=async(principal,ref,offset)=>{",
    "    if(!safeVersion(ref.seq)||!safeVersion(ref.uv)||(ref.xv!==null&&!safeVersion(ref.xv))||!Number.isSafeInteger(offset)||offset<0)return [];",
    "    return query('SELECT length(CAST(payload AS BLOB)) AS total,hex(substr(CAST(payload AS BLOB),?,?)) AS hex FROM '+stable+' s WHERE s.seq=? AND s.scope=? AND s.uv=? AND s.xv IS ? AND EXISTS(SELECT 1 FROM '+grants+' g WHERE g.principal=? AND g.scope=s.scope) AND ?<length(CAST(payload AS BLOB))',offset+1,chunkSize,ref.seq,ref.scope,ref.uv,ref.xv,principal,offset);",
    "  };",
    "  const cases=[];",
    "  for(const [label,principal,ref,offset,allowed] of [",
    "    ['exact','reader-a',a,0,true],['other-principal','reader-b',a,0,false],",
    "    ['unknown-principal','unknown',a,0,false],['other-scope-row','reader-a',b,0,false],",
    "    ['forged-scope','reader-b',{...a,scope:'scope-b'},0,false],",
    "    ['wrong-user-version','reader-a',{...a,uv:3},0,false],",
    "    ['wrong-x-version','reader-a',{...a,xv:4},0,false],",
    "    ['wrong-null-version','reader-a',{...a,xv:null},0,false],",
    "    ['exact-null','reader-a',n,0,true],['null-to-number','reader-a',{...n,xv:2},0,false],",
    "    ['at-end','reader-a',a,raw.length,false],['past-end','reader-a',a,raw.length+1,false],",
    "    ['negative-offset','reader-a',a,-1,false],['fractional-offset','reader-a',a,0.5,false],",
    "    ['unsafe-seq','reader-a',{...a,seq:Number.MAX_SAFE_INTEGER+1},0,false],",
    "  ]){",
    "    const rows=await read(principal,ref,offset);check(rows.length===(allowed?1:0),label);cases.push([label,rows.length]);",
    "  }",
    "  let offset=0,hex='',reads=0,maxWireBytes=0;",
    "  while(offset<raw.length){",
    "    const rows=await read('reader-a',a,offset);check(rows.length===1,'chunk receipt');",
    "    const row=rows[0],n=row.hex.length/2;",
    "    check(row.total===raw.length&&n===Math.min(chunkSize,raw.length-offset),'exact chunk size');",
    "    check(/^(?:[0-9A-F]{2})+$/.test(row.hex),'hex shape');",
    "    const next=offset+n,wireBytes=enc.encode(JSON.stringify({ref:a,offset,total:row.total,hex:row.hex,nextOffset:next<row.total?next:null})).byteLength;",
    "    check(wireBytes<=limit,'chunk envelope');hex+=row.hex;maxWireBytes=Math.max(maxWireBytes,wireBytes);reads++;offset=next;",
    "  }",
    "  check(hex===Array.from(raw,b=>b.toString(16).padStart(2,'0')).join('').toUpperCase(),'lossless raw recovery');",
    "  await batch([['DELETE FROM '+grants+' WHERE principal=? AND scope=?','reader-a','scope-a']]);",
    "  const revoked=await read('reader-a',a,chunkSize);check(revoked.length===0,'recheck grant each continuation');",
    "  await batch([['INSERT INTO '+grants+' VALUES(?,?)','reader-a','scope-a'],['DELETE FROM '+stable+' WHERE seq IN (?,?)',a.seq,n.seq],['INSERT INTO '+stable+'(scope,uv,xv,payload) VALUES(?,?,?,?)','scope-a',1,2,'replacement']]);",
    "  const replacement=(await query('SELECT seq,scope,uv,xv FROM '+stable+' WHERE scope=? AND uv=? AND xv IS ?','scope-a',1,2))[0];",
    "  check(replacement.seq>a.seq&&replacement.seq>n.seq,'trusted allocator does not reuse deleted sequence');",
    "  check((await read('reader-a',a,0)).length===0,'deleted stable receipt cannot retarget');",
    "  check((await read('reader-a',n,0)).length===0,'deleted maximum receipt stays unavailable');",
    "  check((await read('reader-a',replacement,0)).length===1,'new receipt works');",
    "  // D1 authorizes quick_check and foreign_key_check, not integrity_check.",
    "  // quick_check is a partial physical check; also compare exact logical state.",
    "  const [physical,fk,stableState,grantState]=await batch([",
    "    ['PRAGMA quick_check'],['PRAGMA foreign_key_check'],",
    "    ['SELECT seq,scope,uv,xv,payload FROM '+stable+' ORDER BY seq'],",
    "    ['SELECT principal,scope FROM '+grants+' ORDER BY principal,scope'],",
    "  ]);",
    "  check(physical.results.length===1&&Object.values(physical.results[0]).includes('ok'),'quick_check receipt');",
    "  check(fk.results.length===0,'foreign key check');",
    "  const same=(row,expected)=>Object.keys(row).length===Object.keys(expected).length&&Object.entries(expected).every(([key,value])=>Object.hasOwn(row,key)&&row[key]===value);",
    "  check(stableState.results.length===2&&same(stableState.results[0],{...b,payload:'other scope'})&&same(stableState.results[1],{...replacement,payload:'replacement'}),'exact remaining reference rows');",
    "  check(grantState.results.length===2&&same(grantState.results[0],{principal:'reader-a',scope:'scope-a'})&&same(grantState.results[1],{principal:'reader-b',scope:'scope-b'}),'exact remaining grant rows');",
    "  return {cases,legacyReused:true,revoked:true,staleRejected:true,quickCheck:true,foreignKeyCheck:true,exactFinalState:true,rawBytes:raw.length,reads,maxWireBytes,checks,productionRowsScanned:0};",
    "}",
    "async function setupImmutableActorReference(batch, prefix, initial) {",
    "  const seq=prefix+'_seq', ref=prefix+'_ref', audit=prefix+'_audit', marker=prefix+'_marker', max=9007199254740991;",
    "  await batch([",
    "    [`CREATE TABLE ${seq}(k INTEGER PRIMARY KEY CHECK(k=1),n INTEGER NOT NULL CHECK(typeof(n)='integer' AND n BETWEEN 0 AND ${max}))`],",
    "    [`INSERT INTO ${seq} VALUES(1,?)`,initial],",
    "    [`CREATE TABLE ${audit}(id TEXT PRIMARY KEY)`],",
    "    [`CREATE TABLE ${ref}(s INTEGER PRIMARY KEY AUTOINCREMENT CHECK(s BETWEEN 1 AND ${max}),audit_id TEXT NOT NULL UNIQUE REFERENCES ${audit}(id) ON DELETE CASCADE,scope TEXT NOT NULL,uv INTEGER NOT NULL,xv INTEGER,payload TEXT)`],",
    "    [`CREATE TABLE ${marker}(n INTEGER)`],[`INSERT INTO ${marker} VALUES(0)`],",
    "    [`INSERT INTO ${audit} VALUES('a'),('b'),('n'),('new'),('extra')`],",
    "    [`CREATE TRIGGER ${seq}_insert BEFORE INSERT ON ${seq} BEGIN SELECT RAISE(ABORT,'U04BI_SEQ_INSERT'); END`],",
    "    [`CREATE TRIGGER ${seq}_delete BEFORE DELETE ON ${seq} BEGIN SELECT RAISE(ABORT,'U04BI_SEQ_DELETE'); END`],",
    "    [`CREATE TRIGGER ${seq}_update BEFORE UPDATE ON ${seq} WHEN NEW.k IS NOT OLD.k OR typeof(NEW.n)!='integer' OR OLD.n>=${max} OR NEW.n IS NOT OLD.n+1 BEGIN SELECT RAISE(ABORT,'U04BI_SEQ_UPDATE'); END`],",
    "    [`CREATE TRIGGER ${ref}_insert BEFORE INSERT ON ${ref} BEGIN SELECT CASE WHEN typeof(NEW.s)!='integer' OR NEW.s<1 OR NEW.s>${max} OR NOT EXISTS(SELECT 1 FROM ${seq} WHERE k=1 AND n<${max} AND NEW.s=n+1) THEN RAISE(ABORT,'U04BI_REF_SEQUENCE') END; SELECT CASE WHEN EXISTS(SELECT 1 FROM ${ref} WHERE audit_id=NEW.audit_id) THEN RAISE(ABORT,'U04BI_REF_DUPLICATE') END; END`],",
    "    [`CREATE TRIGGER ${ref}_advance AFTER INSERT ON ${ref} BEGIN UPDATE ${seq} SET n=NEW.s WHERE k=1 AND n=NEW.s-1; SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'U04BI_REF_ADVANCE') END; END`],",
    "    [`CREATE TRIGGER ${ref}_immutable BEFORE UPDATE ON ${ref} BEGIN SELECT RAISE(ABORT,'U04BI_REF_IMMUTABLE'); END`],",
    "  ]);",
    "}",
    "async function probeImmutableActorReferenceExhaustion(db) {",
    "  const max=9007199254740991, policies=['','OR IGNORE','OR FAIL','OR ABORT','OR REPLACE','OR ROLLBACK'];",
    "  let checks=0,rollbacks=0,commits=0,retiredExhausted=0;",
    "  const check=(ok,label)=>{checks++;if(!ok)throw Error('immutable actor ref exhaustion: '+label);};",
    "  const batch=async entries=>{",
    "    const rs=await db.batch(entries.map(([sql,...args])=>args.length?db.prepare(sql).bind(...args):db.prepare(sql)));",
    "    check(rs.length===entries.length&&rs.every(r=>r.success===true),'batch receipt');return rs;",
    "  };",
    "  const cases=[];",
    "  for(const [suffix,slots,successPattern,runNegatives] of [['zero',0,null,true],['one',1,null,true],['two_multi',2,'multi',true],['two_bulk',2,'bulk',false]]) {",
    "    const prefix='u04bi_ex_'+suffix, start=max-slots, seq=prefix+'_seq', ref=prefix+'_ref', audit=prefix+'_audit', marker=prefix+'_marker';",
    "    await setupImmutableActorReference(batch,prefix,start);",
    "    await batch([[`CREATE TRIGGER ${marker}_late BEFORE UPDATE ON ${marker} WHEN NEW.n=2 BEGIN SELECT RAISE(ABORT,'U04BI_LATE'); END`]]);",
    "    const snapshot=async()=>JSON.stringify((await batch([[`SELECT * FROM ${seq}`],[`SELECT * FROM ${audit} ORDER BY id`],[`SELECT s,audit_id,scope,uv,xv,hex(CAST(payload AS BLOB)) AS raw FROM ${ref} ORDER BY s`],[`SELECT * FROM ${marker}`]])).map(r=>r.results));",
    "    const allocate=(policy,id)=>[`INSERT ${policy} INTO ${ref}(s,audit_id,scope,uv,xv,payload) SELECT n+1,?,'scope-a',1,2,? FROM ${seq} WHERE k=1`,id,id];",
    "    // Keep overflowing arithmetic inside SQLite, not an unsafe JS bind.",
    "    const pair=(policy,pattern,duplicate)=>pattern==='multi'?[allocate(policy,'a'),allocate(policy,duplicate?'a':'b')]:[[`INSERT ${policy} INTO ${ref} VALUES(?+1,'a','scope-a',1,2,'a'),(?+2,?,'scope-a',1,2,?)`,start,start,duplicate?'a':'b',duplicate?'a':'b']];",
    "    const expectRollback=async(label,statements,expected)=>{",
    "      const before=await snapshot();let error='';",
    "      try{await batch([[`UPDATE ${marker} SET n=1`],...statements]);}catch(e){error=String(e?.message??e);}",
    "      check(error.includes(expected),'expected failure '+label+': '+error);",
    "      check(await snapshot()===before,'full rollback '+label);rollbacks++;cases.push(label);",
    "    };",
    "    if(runNegatives)for(const policy of policies)for(const pattern of ['multi','bulk']){",
    "      const label=suffix+'/'+(policy||'default')+'/'+pattern;",
    "      if(slots<2)await expectRollback(label+'/exhausted',pair(policy,pattern,false),'U04BI_REF_SEQUENCE');",
    "      else {",
    "        await expectRollback(label+'/duplicate',pair(policy,pattern,true),'U04BI_REF_DUPLICATE');",
    "        await expectRollback(label+'/late',[...pair(policy,pattern,false),[`UPDATE ${marker} SET n=2`]],'U04BI_LATE');",
    "      }",
    "    }",
    "    if(successPattern){",
    "      await batch([[`UPDATE ${marker} SET n=1`],...pair('',successPattern,false)]);",
    "      const [sequence,refs,mark]=await batch([[`SELECT n FROM ${seq}`],[`SELECT s,audit_id,payload FROM ${ref} ORDER BY s`],[`SELECT n FROM ${marker}`]]);",
    "      check(sequence.results.length===1&&sequence.results[0].n===max,'exact maximum');",
    "      check(refs.results.length===2&&refs.results[0].s===max-1&&refs.results[0].audit_id==='a'&&refs.results[0].payload==='a'&&refs.results[1].s===max&&refs.results[1].audit_id==='b'&&refs.results[1].payload==='b','exact two rows');",
    "      check(mark.results.length===1&&mark.results[0].n===1,'marker committed');commits++;cases.push(suffix+'/commit');",
    "      await batch([[`DELETE FROM ${audit} WHERE id='b'`],[`UPDATE ${marker} SET n=0`]]);",
    "      const [afterSeq,afterRefs]=await batch([[`SELECT n FROM ${seq}`],[`SELECT s,audit_id FROM ${ref} ORDER BY s`]]);",
    "      check(afterSeq.results.length===1&&afterSeq.results[0].n===max,'retirement retains high water');",
    "      check(afterRefs.results.length===1&&afterRefs.results[0].s===max-1&&afterRefs.results[0].audit_id==='a','maximum retired by cascade');",
    "      await expectRollback(suffix+'/retired-exhausted',[allocate('','extra')],'U04BI_REF_SEQUENCE');retiredExhausted++;",
    "    }",
    "  }",
    "  const [fk,physical]=await batch([['PRAGMA foreign_key_check'],['PRAGMA quick_check']]);",
    "  check(fk.results.length===0,'foreign keys');",
    "  check(physical.results.length===1&&Object.values(physical.results[0]).includes('ok'),'quick check');",
    "  return {cases:cases.length,rollbacks,commits,retiredExhausted,checks,productionRowsScanned:0};",
    "}",
    "async function probeImmutableActorReference(db) {",
    "  // Disposable reference allocator only; no production writer/retention policy.",
    "  const seq='u04bi_seq', ref='u04bi_ref', audit='u04bi_audit', marker='u04bi_marker', max=9007199254740991;",
    "  let checks=0;",
    "  const check=(ok,label)=>{checks++;if(!ok)throw Error('immutable actor ref: '+label);};",
    "  const batch=async entries=>{",
    "    const rs=await db.batch(entries.map(([sql,...args])=>args.length?db.prepare(sql).bind(...args):db.prepare(sql)));",
    "    check(rs.length===entries.length&&rs.every(r=>r.success===true),'batch receipt');return rs;",
    "  };",
    "  const query=async(sql,...args)=>(await batch([[sql,...args]]))[0].results;",
    "  const snapshot=async()=>JSON.stringify((await batch([[`SELECT * FROM ${seq}`],[`SELECT * FROM ${audit} ORDER BY id`],[`SELECT s,audit_id,scope,uv,xv,hex(CAST(payload AS BLOB)) AS raw FROM ${ref} ORDER BY s`],[`SELECT * FROM ${marker}`]])).map(r=>r.results));",
    "  await setupImmutableActorReference(batch,'u04bi',0);",
    "  const allocate=(id,scope,uv,xv,payload)=>[`INSERT INTO ${ref}(s,audit_id,scope,uv,xv,payload) SELECT n+1,?,?,?,?,? FROM ${seq} WHERE k=1`,id,scope,uv,xv,payload];",
    "  const getSeq=async()=>{const rows=await query(`SELECT n FROM ${seq} WHERE k=1`);check(rows.length===1,'allocator singleton');return rows[0].n;};",
    "  await batch([allocate('a','scope-a',1,2,'first'),allocate('b','scope-b',1,2,'other'),allocate('n','scope-a',3,null,'nullable')]);",
    "  check(await getSeq()===3,'initial sequence');",
    "  await batch([[`DELETE FROM ${audit} WHERE id IN ('a','n')`],allocate('new','scope-a',1,2,'replacement')]);",
    "  check(await getSeq()===4,'retired maximum not reused');",
    "  const live=await query(`SELECT s,audit_id,scope,uv,xv,payload FROM ${ref} ORDER BY s`);",
    "  const same=(row,expected)=>row&&Object.keys(row).length===Object.keys(expected).length&&Object.entries(expected).every(([key,value])=>Object.hasOwn(row,key)&&row[key]===value);",
    "  check(live.length===2&&same(live[0],{s:2,audit_id:'b',scope:'scope-b',uv:1,xv:2,payload:'other'})&&same(live[1],{s:4,audit_id:'new',scope:'scope-a',uv:1,xv:2,payload:'replacement'}),'exact surviving rows');",
    "  const before=await snapshot();",
    "  const explicit=(policy,s,id)=>[`INSERT ${policy} INTO ${ref} VALUES(?,?,?,?,?,?)`,s,id,'scope-a',1,2,'substitute'];",
    "  const negatives=[",
    "    ['retired id',explicit('OR REPLACE',1,'extra'),'U04BI_REF_SEQUENCE'],",
    "    ['retired maximum',explicit('OR IGNORE',3,'extra'),'U04BI_REF_SEQUENCE'],",
    "    ['live id',explicit('OR REPLACE',2,'extra'),'U04BI_REF_SEQUENCE'],",
    "    ['new id duplicate audit',explicit('OR REPLACE',5,'b'),'U04BI_REF_DUPLICATE'],",
    "    ['implicit id',[`INSERT INTO ${ref}(audit_id,scope,uv,xv,payload) VALUES('extra','scope-a',1,2,'implicit')`],'U04BI_REF_SEQUENCE'],",
    "    ['future gap',explicit('OR FAIL',6,'extra'),'U04BI_REF_SEQUENCE'],",
    "    ['payload update',[`UPDATE OR REPLACE ${ref} SET payload='changed' WHERE s=2`],'U04BI_REF_IMMUTABLE'],",
    "    ['rekey',[`UPDATE OR IGNORE ${ref} SET s=1 WHERE s=2`],'U04BI_REF_IMMUTABLE'],",
    "    ['upsert audit',[`INSERT INTO ${ref} VALUES(5,'b','scope-b',1,2,'changed') ON CONFLICT(audit_id) DO UPDATE SET payload=excluded.payload`],'U04BI_REF_DUPLICATE'],",
    "    ['allocator replace',[`INSERT OR REPLACE INTO ${seq} VALUES(1,1)`],'U04BI_SEQ_INSERT'],",
    "    ['allocator delete',[`DELETE FROM ${seq}`],'U04BI_SEQ_DELETE'],",
    "    ['allocator rewind',[`UPDATE ${seq} SET n=1`],'U04BI_SEQ_UPDATE'],",
    "    ['allocator gap',[`UPDATE ${seq} SET n=6`],'U04BI_SEQ_UPDATE'],",
    "    ['late failure',allocate('extra','scope-a',1,2,'rollback'),'U04BI_LATE'],",
    "  ];",
    "  await batch([[`CREATE TRIGGER ${marker}_late BEFORE UPDATE ON ${marker} WHEN NEW.n=2 BEGIN SELECT RAISE(ABORT,'U04BI_LATE'); END`]]);",
    "  const cases=[];",
    "  for(const [label,statement,expected] of negatives){",
    "    let error='';try{await batch([[`UPDATE ${marker} SET n=1`],statement,...(label==='late failure'?[[`UPDATE ${marker} SET n=2`]]:[])]);}catch(e){error=String(e?.message??e);}",
    "    check(error.includes(expected),'expected failure '+label+': '+error);",
    "    check(await snapshot()===before,'full rollback '+label);cases.push(label);",
    "  }",
    "  await batch([allocate('extra','scope-a',1,2,'committed')]);",
    "  check(await getSeq()===5,'retry reuses only uncommitted sequence');",
    "  check((await query(`SELECT payload FROM ${ref} WHERE s=5 AND audit_id='extra'`))[0]?.payload==='committed','retry exact row');",
    "  check((await query(`SELECT s FROM ${ref} WHERE s IN (1,3)`)).length===0,'retired refs remain unavailable');",
    "  // Exact increment is still possible for a trusted direct writer: this is",
    "  // an explicit limitation, not authorization or restore/DDL isolation.",
    "  await batch([[`UPDATE ${seq} SET n=n+1 WHERE k=1`]]);",
    "  check(await getSeq()===6,'direct exact increment limitation');",
    "  check((await query('PRAGMA foreign_key_check')).length===0,'foreign keys');",
    "  const physical=await query('PRAGMA quick_check');",
    "  check(physical.length===1&&Object.values(physical[0]).includes('ok'),'quick check');",
    "  return {cases,retiredRejected:true,rollback:true,exactRetry:true,directIncrementLimitation:true,checks,productionRowsScanned:0,exhaustion:await probeImmutableActorReferenceExhaustion(db)};",
    "}",
    "async function probeRawActorChunks(db) {",
    "  const t='u04rc_history', encoder=new TextEncoder(), limit=48*1024;",
    "  const batch=async entries=>{",
    "    const rs=await db.batch(entries.map(([sql,...args])=>args.length?db.prepare(sql).bind(...args):db.prepare(sql)));",
    "    if(rs.length!==entries.length||rs.some(r=>r.success!==true))throw Error('raw chunk batch failed');",
    "    return rs;",
    "  };",
    "  const query=async(sql,...args)=>(await batch([[sql,...args]]))[0].results;",
    "  const check=(ok,label)=>{if(!ok)throw Error('raw actor chunk: '+label);};",
    "  const toHex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('').toUpperCase();",
    "  const fromHex=hex=>Uint8Array.from(hex.match(/../g)??[],v=>parseInt(v,16));",
    "  const specs=[",
    "    ['empty','text','',true],['ascii','text','alpha',true],['unicode','text','a\\u{1f642}\\u65e5e\\u0301',true],",
    "    ['bom','text','\\ufeffa',false],['nul','text','before\\u0000after',false],",
    "    ['malformed','text',null,false,'FF8000C3'],['invalid-utf8','text',null,false,'E2824180'],",
    "    ['large','text','a'+'\\u{1f642}\\u65e5\"\\\\\\n'.repeat(10000),true],",
    "    ['large-nul','text','before\\u0000'+'\\u{1f642}'.repeat(20000),false],",
    "    ['blob','blob',null,false,'FF8000C3'],['empty-blob','blob',null,false,''],['null','null',null,false],",
    "  ];",
    "  await batch([['CREATE TABLE '+t+'(version INTEGER PRIMARY KEY CHECK(version>0),value TEXT)']]);",
    "  for(let i=0;i<specs.length;i++) {",
    "    const [id,kind,value,,hex]=specs[i],v=i+1;",
    "    if(hex!==undefined) {",
    "      check(/^(?:[0-9A-F]{2})*$/.test(hex),'fixture hex');",
    "      await batch([['INSERT INTO '+t+' VALUES(?,'+(kind==='text'?\"CAST(X'\"+hex+\"' AS TEXT)\":\"X'\"+hex+\"'\")+')',v]]);",
    "    } else await batch([['INSERT INTO '+t+' VALUES(?,?)',v,value]]);",
    "  }",
    "  const cases=[];",
    "  for(let i=0;i<specs.length;i++) {",
    "    const [id,kind,value,canonical,seedHex]=specs[i],v=i+1;",
    "    const rawHex=kind==='null'?null:seedHex??toHex(encoder.encode(value));",
    "    // This direct full-value query is an isolated decoder oracle, never the bounded read path.",
    "    const direct=(await query('SELECT typeof(value) AS kind,length(CAST(value AS BLOB)) AS total,value AS decoded FROM '+t+' WHERE version=?',v))[0];",
    "    const total=rawHex===null?null:rawHex.length/2;",
    "    check(direct.kind===kind&&direct.total===total,'storage type/length '+id);",
    "    const sizes=total>1000?[8192,12000]:[3,8192];",
    "    for(const size of sizes) {",
    "      let offset=0, joined='', text='', maxWireBytes=0, reads=0;",
    "      const decoder=new TextDecoder('utf-8',{ignoreBOM:true});",
    "      while(offset<(total??0)) {",
    "        const row=(await query('SELECT hex(substr(CAST(value AS BLOB),?,?)) AS hex FROM '+t+' WHERE version=?',offset+1,size,v))[0];",
    "        check(typeof row.hex==='string'&&/^(?:[0-9A-F]{2})*$/.test(row.hex),'chunk encoding '+id);",
    "        const part=fromHex(row.hex), next=offset+part.length;",
    "        check(part.length===Math.min(size,total-offset),'chunk size '+id);",
    "        const envelope={version:v,kind,offset,total,hex:row.hex,nextOffset:next<total?next:null};",
    "        const wire=JSON.stringify(envelope), wireBytes=encoder.encode(wire).byteLength;",
    "        check(wireBytes<=limit&&JSON.parse(wire).hex===row.hex,'full envelope '+id);",
    "        joined+=row.hex;maxWireBytes=Math.max(maxWireBytes,wireBytes);reads++;",
    "        if(kind==='text')text+=decoder.decode(part,{stream:true});",
    "        offset=next;",
    "      }",
    "      check(kind==='null'?direct.decoded===null&&reads===0:joined===rawHex,'exact stored bytes '+id);",
    "      let decoderMatch=null,decodedBytes=null,blobKind=null;",
    "      if(kind==='text') {",
    "        text+=decoder.decode();",
    "        check(typeof direct.decoded==='string','direct TEXT decoder '+id);",
    "        decoderMatch=text===direct.decoded;decodedBytes=encoder.encode(direct.decoded).byteLength;",
    "        if(canonical)check(decoderMatch&&text===value,'canonical text parity '+id);",
    "      } else if(kind==='blob') {",
    "        const d=direct.decoded;",
    "        blobKind=Array.isArray(d)?'array':ArrayBuffer.isView(d)?'view':d instanceof ArrayBuffer?'arraybuffer':typeof d;",
    "        const bytes=Array.isArray(d)?d:ArrayBuffer.isView(d)?new Uint8Array(d.buffer,d.byteOffset,d.byteLength):d instanceof ArrayBuffer?new Uint8Array(d):null;",
    "        check(bytes!==null&&Array.from(bytes).every(b=>Number.isInteger(b)&&b>=0&&b<=255)&&toHex(bytes)===rawHex,'direct BLOB parity '+id);",
    "      }",
    "      cases.push({id,kind,size,total,reads,maxWireBytes,decoderMatch,decodedBytes,blobKind,rawMatch:true});",
    "    }",
    "  }",
    "  return {cases,productionRowsScanned:0};",
    "}",
    "async function probe(db) {",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04a_user (id TEXT PRIMARY KEY, discord_id TEXT, name TEXT, active_x_user_id TEXT, image TEXT, actor_snapshot_version INTEGER NOT NULL DEFAULT 0)');",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04a_x_users (id TEXT PRIMARY KEY, x_name TEXT NOT NULL, icon_url TEXT, approval_status TEXT NOT NULL DEFAULT \\'pending\\', actor_snapshot_version INTEGER NOT NULL DEFAULT 0)');",
    "  // Test-only monotonic allocation: row incarnation must survive DELETE/reinsert, REPLACE and PK changes.",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04a_actor_sequence (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL CHECK (typeof(n) = \\'integer\\' AND n BETWEEN 0 AND 9007199254740991))');",
    "  await run(db, 'INSERT OR IGNORE INTO u04a_actor_sequence VALUES (1, 0)');",
    "  for (const [table, fields] of [['u04a_user', 'id, discord_id, name, active_x_user_id, image'], ['u04a_x_users', 'id, x_name, icon_url']]) {",
    "    const isUser = table === 'u04a_user';",
    "    const historyTable = table + '_history';",
    "    const historyColumns = isUser ? 'version INTEGER PRIMARY KEY, id, discord_id, name, active_x_user_id, image' : 'version INTEGER PRIMARY KEY, id, x_name, icon_url';",
    "    const historyInsertColumns = isUser ? 'version, id, discord_id, name, active_x_user_id, image' : 'version, id, x_name, icon_url';",
    "    const historySelectColumns = isUser ? 'actor_snapshot_version, id, discord_id, name, active_x_user_id, image' : 'actor_snapshot_version, id, x_name, icon_url';",
    "    await run(db, 'CREATE TABLE IF NOT EXISTS ' + historyTable + ' (' + historyColumns + ')');",
    "    const changed = isUser ? 'OLD.id IS NOT NEW.id OR OLD.discord_id IS NOT NEW.discord_id OR OLD.name IS NOT NEW.name OR OLD.active_x_user_id IS NOT NEW.active_x_user_id OR OLD.image IS NOT NEW.image' : 'OLD.id IS NOT NEW.id OR OLD.x_name IS NOT NEW.x_name OR OLD.icon_url IS NOT NEW.icon_url';",
    "    for (const [kind, event] of [['insert', 'INSERT'], ['update', 'UPDATE OF ' + fields]]) {",
    "      const when = kind === 'update' ? ' WHEN ' + changed : '';",
    "      await run(db, 'CREATE TRIGGER IF NOT EXISTS ' + table + '_' + kind + ' AFTER ' + event + ' ON ' + table + when + ' BEGIN SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM u04a_actor_sequence WHERE id = 1 AND typeof(n) = \\'integer\\' AND n >= 0 AND n < 9007199254740991) THEN RAISE(ABORT, \\'ACTOR_VERSION_UNAVAILABLE\\') END; UPDATE u04a_actor_sequence SET n = n + 1 WHERE id = 1; UPDATE ' + table + ' SET actor_snapshot_version = (SELECT n FROM u04a_actor_sequence WHERE id = 1) WHERE id = NEW.id; INSERT INTO ' + historyTable + ' (' + historyInsertColumns + ') SELECT ' + historySelectColumns + ' FROM ' + table + ' WHERE id = NEW.id; END');",
    "    }",
    "  }",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04e_user_baseline (id TEXT PRIMARY KEY, discord_id TEXT, name TEXT, active_x_user_id TEXT, image TEXT, actor_snapshot_version INTEGER NOT NULL DEFAULT 0)');",
    "  await run(db, \"CREATE TABLE IF NOT EXISTS u04e_x_users_baseline (id TEXT PRIMARY KEY, x_name TEXT NOT NULL, icon_url TEXT, approval_status TEXT NOT NULL DEFAULT 'pending', actor_snapshot_version INTEGER NOT NULL DEFAULT 0)\");",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04a_resource (id TEXT PRIMARY KEY, value TEXT NOT NULL)');",
    "  await run(db, \"INSERT OR IGNORE INTO u04a_resource VALUES ('target', 'before')\");",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS audit_actor_snapshots_u04a (id TEXT PRIMARY KEY, discord_id, discord_name, active_x_user_id, user_image, x_name, x_icon_url, user_version INTEGER NOT NULL, x_version INTEGER NOT NULL)');",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS audit_actor_refs_u04a (audit_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES audit_actor_snapshots_u04a(id))');",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04a_audit_inline (id TEXT PRIMARY KEY, actor_snapshot_json TEXT NOT NULL)');",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04a_actor_history_refs (id TEXT PRIMARY KEY, user_version INTEGER NOT NULL, x_version INTEGER NOT NULL)');",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04a_actor_history_refs_fk (id TEXT PRIMARY KEY, user_version INTEGER NOT NULL REFERENCES u04a_user_history(version), x_version INTEGER NOT NULL REFERENCES u04a_x_users_history(version))');",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04a_actor_history_leases (id TEXT PRIMARY KEY, user_version INTEGER NOT NULL, x_version INTEGER NOT NULL, expires_at INTEGER)');",
    "  await run(db, 'CREATE TABLE IF NOT EXISTS u04a_forced_failure (value INTEGER NOT NULL CHECK (value = 1))');",
    "  await run(db, 'INSERT OR IGNORE INTO u04a_user (id, discord_id, name, active_x_user_id, image) VALUES (?, ?, ?, ?, ?)', ['admin-1', 'd', 'Name', 'u04a-x', 'image']);",
    "  await run(db, 'INSERT OR IGNORE INTO u04a_x_users (id, x_name, icon_url) VALUES (?, ?, ?)', ['u04a-x', 'X name', 'https://i/x.png']);",
    "  const updateUser = (values) => run(db, 'UPDATE u04a_user SET discord_id = ?, name = ?, active_x_user_id = ?, image = ? WHERE id = ?', [...values, 'admin-1']);",
    "  const updateX = (values) => run(db, 'UPDATE u04a_x_users SET x_name = ?, icon_url = ? WHERE id = ?', [...values, 'u04a-x']);",
    "  const getVersions = async () => (await all(db, versionsSql, ['admin-1']))[0];",
    "  const invalidUtf8 = new Uint8Array([255, 128, 0, 195]);",
    "  const nul = String.fromCharCode(0);",
    "  const cases = [",
    "    { label: 'null-no-active-x', user: [null, null, null, null], x: ['X name', null] },",
    "    { label: 'empty-shadowed-fallback', user: ['', '', 'u04a-x', 'user-image'], x: ['', ''] },",
    "    { label: 'unicode', user: ['雪🙂', '名前🙂', 'u04a-x', '画像'], x: ['X雪', 'https://i/雪.png'] },",
    "    { label: 'embedded-nul', user: ['d' + nul + 'id', 'n' + nul + 'ame', 'u04a-x', 'img' + nul + 'tail'], x: ['x' + nul + 'name', 'icon' + nul + 'tail'] },",
    "    { label: 'invalid-utf8-blob', user: [invalidUtf8, invalidUtf8, 'u04a-x', invalidUtf8], x: [invalidUtf8, invalidUtf8] },",
    "    { label: 'nontext-active-x', user: ['d', 'n', invalidUtf8, 'image'], x: ['X name', 'https://i/x.png'] },",
    "    { label: 'large-legacy-value', user: ['d', 'n', 'u04a-x', 'u'.repeat(100000)], x: ['x', null] },",
    "    { label: 'malformed-text', user: ['d', 'n', 'u04a-x', 'image'], x: ['x', 'icon'] },",
    "    { label: 'bom-and-multibyte', user: ['\\uFEFF雪', '🙂', 'u04a-x', '画像'], x: ['\\uFEFFX', ''] },",
    "  ];",
    "  const casesOut = [];",
    "  for (let i = 0; i < cases.length; i++) {",
    "    const item = cases[i];",
    "    await updateUser(item.user); await updateX(item.x);",
    "    if (item.label === 'malformed-text') {",
    "      await run(db, \"UPDATE u04a_user SET discord_id = CAST(X'FF8000C3' AS TEXT), name = CAST(X'EFBBBF61' AS TEXT) WHERE id = 'admin-1'\");",
    "      await run(db, \"UPDATE u04a_x_users SET x_name = CAST(X'FF8000C3' AS TEXT) WHERE id = 'u04a-x'\");",
    "    }",
    "    const source = (await all(db, sourceSql, ['admin-1']))[0];",
    "    const versions = await getVersions();",
    "    const id = 'case-' + i;",
    "    const inserted = await run(db, captureSql, [id, 'admin-1', versions.user_version, versions.x_version]);",
    "    if (inserted !== 1) throw new Error('snapshot capture failed: ' + item.label);",
    "    const snapshot = (await all(db, 'SELECT discord_id, discord_name, active_x_user_id, user_image, x_name, x_icon_url FROM audit_actor_snapshots_u04a WHERE id = ?', [id]))[0];",
    "    const sourceJson = JSON.stringify(actorSnapshotFromRow(source));",
    "    const snapshotJson = JSON.stringify(actorSnapshotFromRow(snapshot));",
    "    const sourceBytes = (await all(db, sourceBytesSql, ['admin-1']))[0];",
    "    const snapshotBytes = (await all(db, snapshotBytesSql, [id]))[0];",
    "    const history = (await all(db, historySql, [versions.x_version, 'admin-1', versions.user_version]))[0];",
    "    const historyJsonMatch = JSON.stringify(actorSnapshotFromRow(history)) === sourceJson;",
    "    const historyBytes = (await all(db, historyBytesSql, [versions.x_version, 'admin-1', versions.user_version]))[0];",
    "    const historyBytesMatch = JSON.stringify(historyBytes) === JSON.stringify(sourceBytes);",
    "    casesOut.push({ label: item.label, sourceJson, snapshotJson, sourceBytes, snapshotBytes, historyJsonMatch, historyBytesMatch, iconUrl: actorSnapshotFromRow(snapshot).icon_url });",
    "    await run(db, 'DELETE FROM audit_actor_snapshots_u04a WHERE id = ?', [id]);",
    "  }",
    "  const blobCase = casesOut.find(x => x.label === 'invalid-utf8-blob');",
    "  // Compare JSON1 with the SAME BLOB fixture, not the last item in the preceding loop.",
    "  const blobFixture = cases.find(x => x.label === 'invalid-utf8-blob');",
    "  await updateUser(blobFixture.user); await updateX(blobFixture.x);",
    "  const blobJson1FixtureMatches = JSON.stringify(actorSnapshotFromRow((await all(db, sourceSql, ['admin-1']))[0])) === blobCase.sourceJson;",
    "  let json1 = null, json1Error = null;",
    "  try {",
    "    const rows = await all(db, \"SELECT json_object('discord_id', u.discord_id, 'discord_name', u.name, 'x_user_id', u.active_x_user_id, 'x_name', x.x_name, 'icon_url', COALESCE(NULLIF(x.icon_url, ''), u.image)) AS json FROM u04a_user u LEFT JOIN u04a_x_users x ON x.id = u.active_x_user_id WHERE u.id = ?\", ['admin-1']);",
    "    json1 = rows[0]?.json ?? null;",
    "  } catch (error) { json1Error = String(error?.message ?? error); }",
    "  await updateUser(['before', 'Before', 'u04a-x', 'https://i/before.png']); await updateX(['X before', 'https://i/before.png']);",
    "  const stale = await getVersions();",
    "  await updateX(['X after', 'https://i/after.png']);",
    "  const staleChanges = await run(db, captureSql, ['stale', 'admin-1', stale.user_version, stale.x_version]);",
    "  const staleCount = Number((await all(db, \"SELECT COUNT(*) AS n FROM audit_actor_snapshots_u04a WHERE id = 'stale'\"))[0].n);",
    "  const current = await getVersions();",
    "  let rollbackFailed = false;",
    "  try {",
    "    const results = await db.batch([",
    "      db.prepare(captureSql).bind('rolled-back', 'admin-1', current.user_version, current.x_version),",
    "      db.prepare('INSERT INTO u04a_forced_failure(value) VALUES (?)').bind(2),",
    "    ]);",
    "    rollbackFailed = Array.isArray(results) && results.some(result => result.success !== true);",
    "  } catch { rollbackFailed = true; }",
    "  const rollbackCount = Number((await all(db, \"SELECT COUNT(*) AS n FROM audit_actor_snapshots_u04a WHERE id = 'rolled-back'\"))[0].n);",
    "  const abandonedCount = Number((await all(db, \"SELECT COUNT(*) AS n FROM audit_actor_snapshots_u04a WHERE id = 'abandoned'\"))[0].n);",
    "  const successVersions = await getVersions();",
    "  await db.batch([",
    "    db.prepare(captureSql).bind('kept', 'admin-1', successVersions.user_version, successVersions.x_version),",
    "    db.prepare('INSERT INTO audit_actor_refs_u04a (audit_id, snapshot_id) VALUES (?, ?)').bind('audit-u04a', 'kept'),",
    "  ]);",
    "  const successRef = (await all(db, \"SELECT snapshot_id FROM audit_actor_refs_u04a WHERE audit_id = 'audit-u04a'\"))[0]?.snapshot_id ?? null;",
    "  // Admission token is small; capture and assert its freshness before any resource/audit mutation.",
    "  async function resetActor() {",
    "    await run(db, \"INSERT OR REPLACE INTO u04a_user (id, discord_id, name, active_x_user_id, image) VALUES ('admin-1', 'd', 'Before', 'u04a-x', 'user-image')\");",
    "    await run(db, \"INSERT OR REPLACE INTO u04a_x_users (id, x_name, icon_url) VALUES ('u04a-x', 'X before', 'x-icon')\");",
    "    await run(db, \"UPDATE u04a_resource SET value = 'before' WHERE id = 'target'\");",
    "  }",
    "  const userInsert = \"INSERT INTO u04a_user (id, discord_id, name, active_x_user_id, image) VALUES ('admin-1','d','After','u04a-x','user-image')\";",
    "  const xInsert = \"INSERT INTO u04a_x_users (id, x_name, icon_url) VALUES ('u04a-x','X after','x-icon')\";",
    "  const casesFence = [",
    "    ['authjs-user-delete-reinsert', [\"DELETE FROM u04a_user WHERE id='admin-1'\", userInsert]],",
    "    ['xid-admin-delete-reinsert', [\"DELETE FROM u04a_x_users WHERE id='u04a-x'\", xInsert]],",
    "    ['authjs-user-replace', [userInsert.replace('INSERT INTO', 'INSERT OR REPLACE INTO')]],",
    "    ['xid-admin-replace', [xInsert.replace('INSERT INTO', 'INSERT OR REPLACE INTO')]],",
    "    ['user-pk-aba', [\"UPDATE u04a_user SET id='temp-user' WHERE id='admin-1'\", \"UPDATE u04a_user SET id='admin-1' WHERE id='temp-user'\"]],",
    "    ['x-pk-aba', [\"UPDATE u04a_x_users SET id='temp-x' WHERE id='u04a-x'\", \"UPDATE u04a_x_users SET id='u04a-x' WHERE id='temp-x'\"]],",
    "    ['authjs-user-name-update', [\"UPDATE u04a_user SET name='After' WHERE id='admin-1'\"]],",
    "    ['authjs-user-discord-id-update', [\"UPDATE u04a_user SET discord_id='d-after' WHERE id='admin-1'\"]],",
    "    ['authjs-user-image-update', [\"UPDATE u04a_user SET image='image-after' WHERE id='admin-1'\"]],",
    "    ['xid-profile-name-update', [\"UPDATE u04a_x_users SET x_name='X after' WHERE id='u04a-x'\"]],",
    "    ['xid-icon-update', [\"UPDATE u04a_x_users SET icon_url='https://i/xid-after.png' WHERE id='u04a-x'\"]],",
    "    ['spreadsheet-x-name-update', [\"UPDATE u04a_x_users SET x_name='X spreadsheet' WHERE id='u04a-x'\"]],",
    "    ['spreadsheet-x-icon-update', [\"UPDATE u04a_x_users SET icon_url='https://i/spreadsheet.png' WHERE id='u04a-x'\"]],",
    "    ['user-delete', [\"DELETE FROM u04a_user WHERE id='admin-1'\"]],",
    "    ['x-delete', [\"DELETE FROM u04a_x_users WHERE id='u04a-x'\"]],",
    "    ['active-x-clear', [\"UPDATE u04a_user SET active_x_user_id=NULL WHERE id='admin-1'\"]],",
    "    ['active-x-reassign', [\"UPDATE u04a_user SET active_x_user_id='u04a-x2' WHERE id='admin-1'\"], \"INSERT OR REPLACE INTO u04a_x_users (id, x_name, icon_url) VALUES ('u04a-x2', 'X two', 'https://i/x2.png')\"],",
    "    ['spreadsheet-x-insert', [xInsert], \"DELETE FROM u04a_x_users WHERE id='u04a-x'\"],",
    "    ['bulk-replace-video-members-noop', [\"INSERT INTO u04a_x_users (id, x_name, icon_url) VALUES ('u04a-x', 'X ignored', 'https://i/ignored.png') ON CONFLICT(id) DO UPDATE SET id=excluded.id\"], null, false],",
    "    ['bulk-video-collab-perms-noop', [\"INSERT INTO u04a_x_users (id, x_name, icon_url) VALUES ('u04a-x', 'X ignored', 'https://i/ignored.png') ON CONFLICT(id) DO UPDATE SET id=excluded.id\"], null, false],",
    "    ['approval-status-only', [\"UPDATE u04a_x_users SET approval_status='approved' WHERE id='u04a-x'\"], null, false],",
    "  ];",
    "  const fencedBatch = (id, versions, tail = []) => [",
    "    db.prepare(captureSql).bind(id, 'admin-1', versions.user_version, versions.x_version),",
    "    db.prepare('INSERT INTO u04a_forced_failure(value) SELECT changes()'),",
    "    db.prepare('DELETE FROM u04a_forced_failure'),",
    "    db.prepare(\"UPDATE u04a_resource SET value='after' WHERE id='target'\"),",
    "    ...tail,",
    "    db.prepare('INSERT INTO audit_actor_refs_u04a (audit_id, snapshot_id) VALUES (?, ?)').bind(id, id),",
    "  ];",
    "  async function batchFailed(statements) {",
    "    try { const results = await db.batch(statements); return Array.isArray(results) && results.some(result => result.success !== true); }",
    "    catch { return true; }",
    "  }",
    "  const getResource = async () => (await all(db, \"SELECT value FROM u04a_resource WHERE id='target'\"))[0].value;",
    "  const getSeq = async () => (await all(db, 'SELECT n FROM u04a_actor_sequence WHERE id=1'))[0].n;",
    "  const countSnapshot = async (id) => Number((await all(db, 'SELECT COUNT(*) AS n FROM audit_actor_snapshots_u04a WHERE id=?', [id]))[0].n);",
    "  const countRef = async (id) => Number((await all(db, 'SELECT COUNT(*) AS n FROM audit_actor_refs_u04a WHERE audit_id=?', [id]))[0].n);",
    "  const fenceOut = [];",
    "  for (const [label, changes, beforeAdmission, expectedVersionChange = true] of casesFence) {",
    "    await resetActor();",
    "    if (beforeAdmission) await run(db, beforeAdmission);",
    "    const admitted = await getVersions();",
    "    for (const sql of changes) await run(db, sql);",
    "    const after = await getVersions();",
    "    const versionChanged = !after || admitted.user_version !== after.user_version || admitted.x_version !== after.x_version;",
    "    const failed = await batchFailed(fencedBatch('fence-' + label, admitted));",
    "    const liveX = (await all(db, \"SELECT x_name, icon_url, approval_status FROM u04a_x_users WHERE id='u04a-x'\"))[0] ?? null;",
    "    fenceOut.push({ label, versionChanged, expectedVersionChange, failed, snapshotCount: await countSnapshot('fence-' + label), refCount: await countRef('fence-' + label), resource: await getResource(), liveX });",
    "  }",
    "  await resetActor();",
    "  const positiveVersions = await getVersions();",
    "  const positiveResults = await db.batch(fencedBatch('fence-success', positiveVersions, [db.prepare(\"UPDATE u04a_x_users SET x_name='X after' WHERE id='u04a-x'\")]));",
    "  const positive = { allSuccess: positiveResults.every(r => r.success === true), snapshotName: (await all(db, \"SELECT x_name FROM audit_actor_snapshots_u04a WHERE id='fence-success'\"))[0]?.x_name, liveName: (await all(db, sourceSql, ['admin-1']))[0]?.x_name, resource: await getResource(), refCount: await countRef('fence-success') };",
    "  // CURRENT keeps the admission-time actor JSON across a concurrent actor update before the final batch.",
    "  await resetActor();",
    "  const interleavingAdmissionRow = (await all(db, sourceSql, ['admin-1']))[0];",
    "  const interleavingAdmissionJson = JSON.stringify(actorSnapshotFromRow(interleavingAdmissionRow));",
    "  await updateX(['X concurrent', 'https://i/concurrent.png']);",
    "  const interleavingLiveJson = JSON.stringify(actorSnapshotFromRow((await all(db, sourceSql, ['admin-1']))[0]));",
    "  const interleavingResults = await db.batch([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('current-success', 'target'),",
    "    db.prepare('INSERT INTO u04a_audit_inline (id, actor_snapshot_json) VALUES (?, ?)').bind('current-success', interleavingAdmissionJson),",
    "  ]);",
    "  const interleavingStored = (await all(db, 'SELECT actor_snapshot_json FROM u04a_audit_inline WHERE id=?', ['current-success']))[0]?.actor_snapshot_json ?? null;",
    "  const interleaving = { allSuccess: interleavingResults.every(r => r.success === true), admissionJson: interleavingAdmissionJson, storedJson: interleavingStored, liveJson: interleavingLiveJson, resource: await getResource() };",
    "  await resetActor();",
    "  const interleavingFenceVersions = await getVersions();",
    "  await updateX(['X concurrent', 'https://i/concurrent.png']);",
    "  const interleavingFenceFailed = await batchFailed(fencedBatch('interleave-fenced', interleavingFenceVersions));",
    "  const interleavingFence = { failed: interleavingFenceFailed, snapshotCount: await countSnapshot('interleave-fenced'), refCount: await countRef('interleave-fenced'), resource: await getResource(), liveName: (await all(db, sourceSql, ['admin-1']))[0]?.x_name };",
    "  await resetActor();",
    "  const interleavingFailureRow = (await all(db, sourceSql, ['admin-1']))[0];",
    "  const interleavingFailureJson = JSON.stringify(actorSnapshotFromRow(interleavingFailureRow));",
    "  await updateX(['X concurrent', 'https://i/concurrent.png']);",
    "  const interleavingCurrentFailure = await batchFailed([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('current-failed', 'target'),",
    "    db.prepare('INSERT INTO u04a_audit_inline (id, actor_snapshot_json) VALUES (?, ?)').bind('current-failed', interleavingFailureJson),",
    "    db.prepare('INSERT INTO u04a_forced_failure(value) VALUES (?)').bind(2),",
    "  ]);",
    "  const interleavingFailure = { failed: interleavingCurrentFailure, auditCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_audit_inline WHERE id=?', ['current-failed']))[0].n), resource: await getResource(), liveName: (await all(db, sourceSql, ['admin-1']))[0]?.x_name };",
    "  await resetActor();",
    "  const interleavingFailureFenceVersions = await getVersions();",
    "  await updateX(['X concurrent', 'https://i/concurrent.png']);",
    "  const interleavingFailureFenceFailed = await batchFailed(fencedBatch('interleave-failed-fence', interleavingFailureFenceVersions));",
    "  const interleavingFailureFence = { failed: interleavingFailureFenceFailed, snapshotCount: await countSnapshot('interleave-failed-fence'), refCount: await countRef('interleave-failed-fence'), resource: await getResource(), liveName: (await all(db, sourceSql, ['admin-1']))[0]?.x_name };",
    "  await resetActor();",
    "  const immutableHistoryVersions = await getVersions();",
    "  const immutableHistoryAdmissionJson = JSON.stringify(actorSnapshotFromRow((await all(db, sourceSql, ['admin-1']))[0]));",
    "  await updateX(['X history concurrent', 'https://i/history-concurrent.png']);",
    "  const immutableHistoryLiveJson = JSON.stringify(actorSnapshotFromRow((await all(db, sourceSql, ['admin-1']))[0]));",
    "  const immutableHistoryResults = await db.batch([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('history-success', 'target'),",
    "    db.prepare('INSERT INTO u04a_actor_history_refs (id, user_version, x_version) VALUES (?, ?, ?)').bind('history-success', immutableHistoryVersions.user_version, immutableHistoryVersions.x_version),",
    "  ]);",
    "  const immutableHistoryRow = (await all(db, historySql, [immutableHistoryVersions.x_version, 'admin-1', immutableHistoryVersions.user_version]))[0];",
    "  const immutableHistoryJson = JSON.stringify(actorSnapshotFromRow(immutableHistoryRow));",
    "  const immutableHistory = { allSuccess: immutableHistoryResults.every(r => r.success === true), admissionJson: immutableHistoryAdmissionJson, historyJson: immutableHistoryJson, liveJson: immutableHistoryLiveJson, resource: await getResource(), refCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_refs WHERE id=?', ['history-success']))[0].n), userHistoryCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_user_history WHERE version=?', [immutableHistoryVersions.user_version]))[0].n), xHistoryCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_x_users_history WHERE version=?', [immutableHistoryVersions.x_version]))[0].n) };",
    "  await resetActor();",
    "  const immutableHistoryFailureVersions = await getVersions();",
    "  const immutableHistoryFailureAdmissionJson = JSON.stringify(actorSnapshotFromRow((await all(db, sourceSql, ['admin-1']))[0]));",
    "  await run(db, \"DELETE FROM u04a_x_users WHERE id='u04a-x'\");",
    "  await run(db, \"INSERT INTO u04a_x_users (id, x_name, icon_url) VALUES ('u04a-x', 'X history reinserted', 'https://i/reinserted.png')\");",
    "  const immutableHistoryFailureFailed = await batchFailed([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('history-failed', 'target'),",
    "    db.prepare('INSERT INTO u04a_actor_history_refs (id, user_version, x_version) VALUES (?, ?, ?)').bind('history-failed', immutableHistoryFailureVersions.user_version, immutableHistoryFailureVersions.x_version),",
    "    db.prepare('INSERT INTO u04a_forced_failure(value) VALUES (?)').bind(2),",
    "  ]);",
    "  const immutableHistoryFailureRow = (await all(db, historySql, [immutableHistoryFailureVersions.x_version, 'admin-1', immutableHistoryFailureVersions.user_version]))[0];",
    "  const immutableHistoryFailureOut = { failed: immutableHistoryFailureFailed, refCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_refs WHERE id=?', ['history-failed']))[0].n), resource: await getResource(), historyAvailable: !!immutableHistoryFailureRow, admissionJson: immutableHistoryFailureAdmissionJson, historyJson: JSON.stringify(actorSnapshotFromRow(immutableHistoryFailureRow)), liveName: (await all(db, sourceSql, ['admin-1']))[0]?.x_name };",
    "  await resetActor();",
    "  const immutableHistoryLifecycleVersions = await getVersions();",
    "  const immutableHistoryLifecycleSource = (await all(db, sourceSql, ['admin-1']))[0];",
    "  const immutableHistoryLifecycleAdmissionJson = JSON.stringify(actorSnapshotFromRow(immutableHistoryLifecycleSource));",
    "  const immutableHistoryLifecycleAdmissionBytes = (await all(db, sourceBytesSql, ['admin-1']))[0];",
    "  await run(db, \"DELETE FROM u04a_user WHERE id='admin-1'\");",
    "  await run(db, \"INSERT INTO u04a_user (id, discord_id, name, active_x_user_id, image) VALUES ('admin-1', 'd-after', 'User after lifecycle', 'u04a-x', 'image-after')\");",
    "  await run(db, \"DELETE FROM u04a_x_users WHERE id='u04a-x'\");",
    "  await run(db, \"INSERT INTO u04a_x_users (id, x_name, icon_url) VALUES ('u04a-x', 'X after lifecycle', 'https://i/after.png')\");",
    "  const immutableHistoryLifecycleLiveJson = JSON.stringify(actorSnapshotFromRow((await all(db, sourceSql, ['admin-1']))[0]));",
    "  const immutableHistoryLifecycleResults = await db.batch([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('history-lifecycle', 'target'),",
    "    db.prepare('INSERT INTO u04a_actor_history_refs (id, user_version, x_version) VALUES (?, ?, ?)').bind('history-lifecycle', immutableHistoryLifecycleVersions.user_version, immutableHistoryLifecycleVersions.x_version),",
    "  ]);",
    "  const immutableHistoryLifecycleRow = (await all(db, historySql, [immutableHistoryLifecycleVersions.x_version, 'admin-1', immutableHistoryLifecycleVersions.user_version]))[0];",
    "  const immutableHistoryLifecycleBytes = (await all(db, historyBytesSql, [immutableHistoryLifecycleVersions.x_version, 'admin-1', immutableHistoryLifecycleVersions.user_version]))[0];",
    "  const immutableHistoryLifecycle = { allSuccess: immutableHistoryLifecycleResults.every(r => r.success === true), admissionJson: immutableHistoryLifecycleAdmissionJson, historyJson: JSON.stringify(actorSnapshotFromRow(immutableHistoryLifecycleRow)), liveJson: immutableHistoryLifecycleLiveJson, historyBytesMatch: JSON.stringify(immutableHistoryLifecycleBytes) === JSON.stringify(immutableHistoryLifecycleAdmissionBytes), resource: await getResource(), refCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_refs WHERE id=?', ['history-lifecycle']))[0].n), userHistoryCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_user_history WHERE version=?', [immutableHistoryLifecycleVersions.user_version]))[0].n), xHistoryCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_x_users_history WHERE version=?', [immutableHistoryLifecycleVersions.x_version]))[0].n) };",
    "  await resetActor();",
    "  const cleanupNoFkVersions = await getVersions();",
    "  await run(db, 'DELETE FROM u04a_user_history WHERE version=?', [cleanupNoFkVersions.user_version]);",
    "  await run(db, 'DELETE FROM u04a_x_users_history WHERE version=?', [cleanupNoFkVersions.x_version]);",
    "  const cleanupNoFkResults = await db.batch([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('cleanup-no-fk', 'target'),",
    "    db.prepare('INSERT INTO u04a_actor_history_refs (id, user_version, x_version) VALUES (?, ?, ?)').bind('cleanup-no-fk', cleanupNoFkVersions.user_version, cleanupNoFkVersions.x_version),",
    "  ]);",
    "  const cleanupNoFkRow = (await all(db, historySql, [cleanupNoFkVersions.x_version, 'admin-1', cleanupNoFkVersions.user_version]))[0] ?? null;",
    "  const cleanupNoFk = { allSuccess: cleanupNoFkResults.every(r => r.success === true), refCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_refs WHERE id=?', ['cleanup-no-fk']))[0].n), historyAvailable: !!cleanupNoFkRow, resource: await getResource() };",
    "  await resetActor();",
    "  const cleanupFkVersions = await getVersions();",
    "  await run(db, 'DELETE FROM u04a_user_history WHERE version=?', [cleanupFkVersions.user_version]);",
    "  await run(db, 'DELETE FROM u04a_x_users_history WHERE version=?', [cleanupFkVersions.x_version]);",
    "  const cleanupFkFailed = await batchFailed([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('cleanup-fk', 'target'),",
    "    db.prepare('INSERT INTO u04a_actor_history_refs_fk (id, user_version, x_version) VALUES (?, ?, ?)').bind('cleanup-fk', cleanupFkVersions.user_version, cleanupFkVersions.x_version),",
    "  ]);",
    "  const cleanupFk = { failed: cleanupFkFailed, refCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_refs_fk WHERE id=?', ['cleanup-fk']))[0].n), resource: await getResource() };",
    "  await resetActor();",
    "  const readerImage = '🙂'.repeat(20000);",
    "  await run(db, 'UPDATE u04a_user SET image = ? WHERE id = ?', [readerImage, 'admin-1']);",
    "  await run(db, \"UPDATE u04a_x_users SET icon_url=NULL WHERE id='u04a-x'\");",
    "  const readerVersions = await getVersions();",
    "  const readerAdmissionJson = JSON.stringify(actorSnapshotFromRow((await all(db, sourceSql, ['admin-1']))[0]));",
    "  const readerBatch = await db.batch([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('reader-success', 'target'),",
    "    db.prepare('INSERT INTO u04a_actor_history_refs (id, user_version, x_version) VALUES (?, ?, ?)').bind('reader-1', readerVersions.user_version, readerVersions.x_version),",
    "  ]);",
    "  await updateUser(['d-live', 'Live name', 'u04a-x', 'live-image']);",
    "  await updateX(['X live', 'https://i/live.png']);",
    "  const readerHistoryRow = (await all(db, historyByRefSql, ['reader-1']))[0];",
    "  const readerHistoryJson = JSON.stringify(actorSnapshotFromRow(readerHistoryRow));",
    "  const readerListRow = (await all(db, historyListSql, ['reader-1']))[0];",
    "  const readerListResponseBytes = new TextEncoder().encode(JSON.stringify({ rows: [readerListRow], operators: [] })).byteLength;",
    "  const readerSnapshotBytes = new TextEncoder().encode(readerHistoryJson).byteLength;",
    "  const readerCodePoints = Array.from(readerHistoryJson);",
    "  const readerChunks = [];",
    "  for (let offset = 0; offset < readerCodePoints.length; offset += 12000) {",
    "    const chunk = readerCodePoints.slice(offset, offset + 12000).join('');",
    "    readerChunks.push({ offset, total: readerCodePoints.length, chunk, nextOffset: offset + 12000 < readerCodePoints.length ? offset + 12000 : null });",
    "  }",
    "  const readerChunkBytes = readerChunks.map(item => new TextEncoder().encode(item.chunk).byteLength);",
    "  const readerChunkOffsetsValid = readerChunks.every((item, i) => {",
    "    const expectedNextOffset = (i + 1) * 12000 < readerCodePoints.length ? (i + 1) * 12000 : null;",
    "    return item.offset === i * 12000 && item.total === readerCodePoints.length && item.nextOffset === expectedNextOffset;",
    "  });",
    "  const reader = { allSuccess: readerBatch.every(r => r.success === true), admissionJson: readerAdmissionJson, historyJson: readerHistoryJson, liveJson: JSON.stringify(actorSnapshotFromRow((await all(db, sourceSql, ['admin-1']))[0])), listRow: readerListRow, listResponseBytes: readerListResponseBytes, snapshotBytes: readerSnapshotBytes, chunkCount: readerChunks.length, maxChunkBytes: Math.max(...readerChunkBytes), chunkOffsetsValid: readerChunkOffsetsValid, reassembledJson: readerChunks.map(item => item.chunk).join('') };",
    "  await resetActor();",
    "  // Lease acquisition captures the current actor versions and persists their reservation in one INSERT ... SELECT statement.",
    "  await resetActor();",
    "  const leaseCurrentVersions = await getVersions();",
    "  const leaseCurrentCleanup = await db.batch([",
    "    db.prepare(cleanupUserHistorySql).bind(leaseCurrentVersions.user_version, 100),",
    "    db.prepare(cleanupXHistorySql).bind(leaseCurrentVersions.x_version, 100),",
    "  ]);",
    "  const leaseAcquireResults = await db.batch([db.prepare(leaseAcquireSql).bind('lease-success', 'admin-1')]);",
    "  const leaseRow = (await all(db, 'SELECT user_version, x_version, expires_at FROM u04a_actor_history_leases WHERE id=?', ['lease-success']))[0];",
    "  const leaseAdmissionRow = (await all(db, historySql, [leaseRow.x_version, 'admin-1', leaseRow.user_version]))[0];",
    "  const leaseAdmissionJson = JSON.stringify(actorSnapshotFromRow(leaseAdmissionRow));",
    "  await updateUser(['d-after-lease', 'User after lease', 'u04a-x', 'user-after-lease']);",
    "  await updateX(['X after lease', 'https://i/after-lease.png']);",
    "  const leaseCleanupWhileActive = await db.batch([",
    "    db.prepare(cleanupUserHistorySql).bind(leaseRow.user_version, 100),",
    "    db.prepare(cleanupXHistorySql).bind(leaseRow.x_version, 100),",
    "  ]);",
    "  const leaseHistoryWhileActive = (await all(db, historySql, [leaseRow.x_version, 'admin-1', leaseRow.user_version]))[0] ?? null;",
    "  const leaseFailedFinalize = await batchFailed([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('lease-failed', 'target'),",
    "    db.prepare('INSERT INTO u04a_actor_history_refs (id, user_version, x_version) SELECT ?, user_version, x_version FROM u04a_actor_history_leases WHERE id=?').bind('lease-success', 'lease-success'),",
    "    db.prepare('DELETE FROM u04a_actor_history_leases WHERE id=?').bind('lease-success'),",
    "    db.prepare('INSERT INTO u04a_forced_failure(value) VALUES (?)').bind(2),",
    "  ]);",
    "  const leaseAfterFailedFinalize = { leaseCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_leases WHERE id=?', ['lease-success']))[0].n), refCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_refs WHERE id=?', ['lease-success']))[0].n), resource: await getResource(), historyAvailable: !!(await all(db, historySql, [leaseRow.x_version, 'admin-1', leaseRow.user_version]))[0] };",
    "  const leaseFinalizeResults = await db.batch([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('lease-success', 'target'),",
    "    db.prepare('INSERT INTO u04a_actor_history_refs (id, user_version, x_version) SELECT ?, user_version, x_version FROM u04a_actor_history_leases WHERE id=?').bind('lease-success', 'lease-success'),",
    "    db.prepare('DELETE FROM u04a_actor_history_leases WHERE id=?').bind('lease-success'),",
    "  ]);",
    "  const leaseCleanupAfterFinalize = await db.batch([",
    "    db.prepare(cleanupUserHistorySql).bind(leaseRow.user_version, 100),",
    "    db.prepare(cleanupXHistorySql).bind(leaseRow.x_version, 100),",
    "  ]);",
    "  const leaseHistoryAfterFinalize = (await all(db, historySql, [leaseRow.x_version, 'admin-1', leaseRow.user_version]))[0] ?? null;",
    "  const leaseLifecycle = { currentCleanupChanges: leaseCurrentCleanup.map(r => Number(r.meta?.changes ?? 0)), acquireSuccess: leaseAcquireResults.every(r => r.success === true), acquiredVersionsMatch: Number(leaseRow.user_version) === Number(leaseCurrentVersions.user_version) && Number(leaseRow.x_version) === Number(leaseCurrentVersions.x_version), expiresAt: leaseRow.expires_at, admissionJson: leaseAdmissionJson, activeCleanupChanges: leaseCleanupWhileActive.map(r => Number(r.meta?.changes ?? 0)), historyWhileActive: !!leaseHistoryWhileActive, failedFinalize: leaseFailedFinalize, afterFailedFinalize: leaseAfterFailedFinalize, finalizeSuccess: leaseFinalizeResults.every(r => r.success === true), postFinalizeCleanupChanges: leaseCleanupAfterFinalize.map(r => Number(r.meta?.changes ?? 0)), historyAfterFinalizeJson: leaseHistoryAfterFinalize ? JSON.stringify(actorSnapshotFromRow(leaseHistoryAfterFinalize)) : null, leaseCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_leases WHERE id=?', ['lease-success']))[0].n), refCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_refs WHERE id=?', ['lease-success']))[0].n), resource: await getResource() };",
    "  await resetActor();",
    "  const orphanAcquire = await db.batch([db.prepare(leaseAcquireSql).bind('lease-orphan', 'admin-1')]);",
    "  const orphanLease = (await all(db, 'SELECT user_version, x_version, expires_at FROM u04a_actor_history_leases WHERE id=?', ['lease-orphan']))[0];",
    "  await updateUser(['d-orphan', 'User after orphan', 'u04a-x', 'user-orphan']);",
    "  await updateX(['X after orphan', 'https://i/orphan.png']);",
    "  const orphanCleanup = await db.batch([",
    "    db.prepare(cleanupUserHistorySql).bind(orphanLease.user_version, 100),",
    "    db.prepare(cleanupXHistorySql).bind(orphanLease.x_version, 100),",
    "  ]);",
    "  const leaseOrphan = { acquireSuccess: orphanAcquire.every(r => r.success === true), expiresAt: orphanLease.expires_at, cleanupChanges: orphanCleanup.map(r => Number(r.meta?.changes ?? 0)), leaseCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_leases WHERE id=?', ['lease-orphan']))[0].n), refCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_refs WHERE id=?', ['lease-orphan']))[0].n), historyAvailable: !!(await all(db, historySql, [orphanLease.x_version, 'admin-1', orphanLease.user_version]))[0] };",
    "  await resetActor();",
    "  const expiryAcquire = await db.batch([db.prepare(leaseAcquireExpiringSql).bind('lease-expired', 'admin-1')]);",
    "  const expiredLease = (await all(db, 'SELECT user_version, x_version, expires_at FROM u04a_actor_history_leases WHERE id=?', ['lease-expired']))[0];",
    "  await updateUser(['d-expired', 'User after expired lease', 'u04a-x', 'user-expired']);",
    "  await updateX(['X after expired lease', 'https://i/expired.png']);",
    "  const expiryCleanup = await db.batch([",
    "    db.prepare('DELETE FROM u04a_actor_history_leases WHERE expires_at IS NOT NULL AND expires_at <= ?').bind(100),",
    "    db.prepare(cleanupUserHistorySql).bind(expiredLease.user_version, 100),",
    "    db.prepare(cleanupXHistorySql).bind(expiredLease.x_version, 100),",
    "  ]);",
    "  const expiryFinalizeFailed = await batchFailed([",
    "    db.prepare('UPDATE u04a_resource SET value=? WHERE id=?').bind('expired-lease-finalize', 'target'),",
    "    db.prepare('INSERT INTO u04a_actor_history_refs (id, user_version, x_version) SELECT ?, user_version, x_version FROM u04a_actor_history_leases WHERE id=?').bind('lease-expired', 'lease-expired'),",
    "    db.prepare('INSERT INTO u04a_forced_failure(value) SELECT CASE WHEN changes() = 0 THEN 0 ELSE 1 END'),",
    "  ]);",
    "  const leaseExpiry = { acquireSuccess: expiryAcquire.every(r => r.success === true), expiresAt: expiredLease.expires_at, cleanupChanges: expiryCleanup.map(r => Number(r.meta?.changes ?? 0)), leaseCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_leases WHERE id=?', ['lease-expired']))[0].n), historyAvailable: !!(await all(db, historySql, [expiredLease.x_version, 'admin-1', expiredLease.user_version]))[0], finalizeFailed: expiryFinalizeFailed, refCount: Number((await all(db, 'SELECT COUNT(*) AS n FROM u04a_actor_history_refs WHERE id=?', ['lease-expired']))[0].n), resource: await getResource() };",
    "  await resetActor();",
    "  await resetActor();",
    "  await resetActor();",
    "  const beforeRollback = await getVersions();",
    "  const seqBefore = await getSeq();",
    "  const rollbackStatements = fencedBatch('fence-rollback', beforeRollback, [db.prepare(\"UPDATE u04a_x_users SET x_name='X after' WHERE id='u04a-x'\")]);",
    "  rollbackStatements.push(db.prepare('INSERT INTO u04a_forced_failure(value) VALUES (2)'));",
    "  const lateFailed = await batchFailed(rollbackStatements);",
    "  const lateRollback = { failed: lateFailed, snapshotCount: await countSnapshot('fence-rollback'), refCount: await countRef('fence-rollback'), resource: await getResource(), beforeVersions: beforeRollback, afterVersions: await getVersions(), seqBefore, seqAfter: await getSeq(), liveName: (await all(db, sourceSql, ['admin-1']))[0]?.x_name };",
    "  // U04e: compare local D1 metadata with and without the test-only history triggers.",
    "  const metricMeta = meta => ({ rowsWritten: Number(meta?.rows_written ?? -1), rowsRead: Number(meta?.rows_read ?? -1), durationMs: Number(meta?.duration ?? -1), sizeAfter: Number(meta?.size_after ?? -1) });",
    "  const largeImage = 'u'.repeat(100000);",
    "  const largeIcon = '🙂'.repeat(10000);",
    "  const baselineUserMeta = await runMeta(db, 'INSERT INTO u04e_user_baseline (id, discord_id, name, active_x_user_id, image) VALUES (?, ?, ?, ?, ?)', ['u04e-single-user', 'd', 'Baseline', null, largeImage]);",
    "  const triggeredUserMeta = await runMeta(db, 'INSERT INTO u04a_user (id, discord_id, name, active_x_user_id, image) VALUES (?, ?, ?, ?, ?)', ['u04e-single-user', 'd', 'Baseline', null, largeImage]);",
    "  const baselineXMeta = await runMeta(db, 'INSERT INTO u04e_x_users_baseline (id, x_name, icon_url) VALUES (?, ?, ?)', ['u04e-single-x', 'Baseline X', largeIcon]);",
    "  const triggeredXMeta = await runMeta(db, 'INSERT INTO u04a_x_users (id, x_name, icon_url) VALUES (?, ?, ?)', ['u04e-single-x', 'Baseline X', largeIcon]);",
    "  const bulkRows = Array.from({ length: 8 }, (_, i) => ['u04e-bulk-' + i, 'X ' + i, 'icon-' + i]);",
    "  const bulkValues = bulkRows.map(() => '(?, ?, ?)').join(',');",
    "  const bulkParams = bulkRows.flat();",
    "  const baselineBulkMeta = await runMeta(db, 'INSERT INTO u04e_x_users_baseline (id, x_name, icon_url) VALUES ' + bulkValues, bulkParams);",
    "  const triggeredBulkMeta = await runMeta(db, 'INSERT INTO u04a_x_users (id, x_name, icon_url) VALUES ' + bulkValues, bulkParams);",
    "  const sequenceBeforeConcurrent = await getSeq();",
    "  const concurrentIds = Array.from({ length: 4 }, (_, i) => 'u04e-concurrent-' + i);",
    "  const concurrentMeta = await Promise.all(concurrentIds.map((id, i) => runMeta(db, 'INSERT INTO u04a_user (id, discord_id, name, active_x_user_id, image) VALUES (?, ?, ?, ?, ?)', [id, 'd-' + i, 'Concurrent ' + i, null, 'image-' + i])));",
    "  const sequenceAfterConcurrent = await getSeq();",
    "  const userPayloadBytes = Number((await all(db, 'SELECT COALESCE(SUM(COALESCE(length(CAST(id AS BLOB)),0) + COALESCE(length(CAST(discord_id AS BLOB)),0) + COALESCE(length(CAST(name AS BLOB)),0) + COALESCE(length(CAST(active_x_user_id AS BLOB)),0) + COALESCE(length(CAST(image AS BLOB)),0)),0) AS bytes FROM u04a_user_history WHERE id LIKE ?', ['u04e-%']))[0].bytes);",
    "  const xPayloadBytes = Number((await all(db, 'SELECT COALESCE(SUM(COALESCE(length(CAST(id AS BLOB)),0) + COALESCE(length(CAST(x_name AS BLOB)),0) + COALESCE(length(CAST(icon_url AS BLOB)),0)),0) AS bytes FROM u04a_x_users_history WHERE id LIKE ?', ['u04e-%']))[0].bytes);",
    "  const metricMetas = [baselineUserMeta, triggeredUserMeta, baselineXMeta, triggeredXMeta, baselineBulkMeta, triggeredBulkMeta, ...concurrentMeta];",
    "  const metrics = { metadataAvailable: metricMetas.every(meta => Number.isFinite(Number(meta?.rows_written)) && Number.isFinite(Number(meta?.duration))), single: { user: { baseline: metricMeta(baselineUserMeta), triggered: metricMeta(triggeredUserMeta) }, x: { baseline: metricMeta(baselineXMeta), triggered: metricMeta(triggeredXMeta) } }, bulkX: { count: bulkRows.length, baseline: metricMeta(baselineBulkMeta), triggered: metricMeta(triggeredBulkMeta) }, concurrent: { count: concurrentMeta.length, sequenceDelta: Number(sequenceAfterConcurrent) - Number(sequenceBeforeConcurrent), rowsWritten: concurrentMeta.reduce((sum, meta) => sum + Number(meta?.rows_written ?? 0), 0), maxDurationMs: Math.max(...concurrentMeta.map(meta => Number(meta?.duration ?? 0))) }, historyPayloadBytes: userPayloadBytes + xPayloadBytes, syntheticBackfill: { source: 'synthetic-fixture-only', productionRowsScanned: 0, largeImageBytes: new TextEncoder().encode(largeImage).length, largeIconBytes: new TextEncoder().encode(largeIcon).length, userPayloadBytes, xPayloadBytes } };",
    "  const backfill = await probeBackfill(db);",
    "  const pendingBackfill = await probePendingBackfill(db);",
    "  const pendingScale = await probePendingBackfillScale(db);",
    "  const revisionIntegrity = await probeRevisionIntegrity(db);",
    "  const bulkAllocator = await probeBulkAllocator(db);",
    "  const protectedSequence = await probeProtectedSequence(db);",
    "  const legacyActorImport = await probeLegacyActorImport(db);",
    "  const foldedAllocator = await probeLegacyActorImport(db, true);",
    "  const authReturning = await probeAuthReturning(db);",
    "  const retentionFanout = await probeRetentionFanout(db);",
    "  const nullableHistoryRef = await probeNullableHistoryRef(db);",
    "  const actorReadEnvelope = await probeActorReadEnvelope(db);",
    "  const rawActorChunks = await probeRawActorChunks(db);",
    "  const boundedActorList = await probeBoundedActorList(db);",
    "  const boundedActorReference = await probeBoundedActorReference(db);",
    "  const immutableActorReference = await probeImmutableActorReference(db);",
    "  const operatorEnvelope = await probeOperatorEnvelope(db);",
    "  const lateSelfLinks = await probeLateSelfLinks(db);",
    "  // Exhaustion is terminal for this disposable fixture. Explicit RAISE(ABORT)",
    "  // must not be weakened by an outer OR IGNORE or OR FAIL statement.",
    "  const allocatorOut = [];",
    "  const oldSequence = await getSeq();",
    "  const oldVersions = await getVersions();",
    "  await run(db, 'UPDATE u04a_actor_sequence SET n = 2.5 WHERE id=1').then(() => { throw new Error('fractional sequence accepted'); }, () => {});",
    "  const fractionalRejected = (await getSeq()) === oldSequence;",
    "  await run(db, \"UPDATE u04a_actor_sequence SET n = 9007199254740990 WHERE id=1\");",
    "  await run(db, \"UPDATE u04a_x_users SET x_name='at-max' WHERE id='u04a-x'\");",
    "  const maxToken = await getVersions();",
    "  const atMaxSeq = await getSeq();",
    "  for (const policy of ['', 'OR IGNORE', 'OR FAIL', 'OR ABORT', 'OR REPLACE', 'OR ROLLBACK']) {",
    "    const failed = await batchFailed([db.prepare('UPDATE ' + policy + \" u04a_x_users SET x_name='after-overflow' WHERE id='u04a-x'\")]);",
    "    allocatorOut.push({ policy, failed, versions: await getVersions(), seq: await getSeq(), name: (await all(db, sourceSql, ['admin-1']))[0]?.x_name });",
    "  }",
    "  const overflowBatchFailed = await batchFailed(fencedBatch('overflow-batch', maxToken, [db.prepare(\"UPDATE OR IGNORE u04a_x_users SET x_name='after-overflow' WHERE id='u04a-x'\")]));",
    "  const overflowBatch = { failed: overflowBatchFailed, snapshotCount: await countSnapshot('overflow-batch'), refCount: await countRef('overflow-batch'), resource: await getResource(), versions: await getVersions(), seq: await getSeq(), name: (await all(db, sourceSql, ['admin-1']))[0]?.x_name };",
    "  await run(db, 'DELETE FROM u04a_actor_sequence WHERE id=1');",
    "  const missingFailed = await batchFailed([db.prepare(\"UPDATE OR IGNORE u04a_x_users SET x_name='after-missing' WHERE id='u04a-x'\")]);",
    "  const missing = { failed: missingFailed, versions: await getVersions(), name: (await all(db, sourceSql, ['admin-1']))[0]?.x_name, rows: (await all(db, 'SELECT n FROM u04a_actor_sequence')).length };",
    "  const allocator = { fractionalRejected, oldVersions, atMaxSeq, maxToken, allocatorOut, overflowBatch, missing };",
    "return { cases: casesOut, blobCanonicalJson: blobCase?.sourceJson ?? null, blobJson1FixtureMatches, json1, json1Error, staleChanges, staleCount, rollbackFailed, rollbackCount, abandonedCount, successRef, fenceOut, positive, interleaving, interleavingFence, interleavingFailure, interleavingFailureFence, immutableHistory, immutableHistoryFailureOut, immutableHistoryLifecycle, cleanupRace: { noFk: cleanupNoFk, fk: cleanupFk }, reader, leaseLifecycle, leaseOrphan, leaseExpiry, lateRollback, allocator, metrics, backfill, pendingBackfill, pendingScale, revisionIntegrity, bulkAllocator, protectedSequence, legacyActorImport, foldedAllocator, authReturning, retentionFanout, nullableHistoryRef, actorReadEnvelope, rawActorChunks, boundedActorList, boundedActorReference, immutableActorReference, operatorEnvelope, lateSelfLinks };",
    "}",
    "export default {",
    "  async fetch(request, env) {",
    "    const path = new URL(request.url).pathname;",
    "    if (path === '/health') return new Response('ok');",
    "    if (path === '/probe') {",
    "      try { return Response.json(await probe(env.DB)); }",
    "      catch (error) { return Response.json({ error: String(error?.stack ?? error?.message ?? error) }, { status: 500 }); }",
    "    }",
    "    return new Response('not found', { status: 404 });",
    "  },",
    "};",
  ].join("\n");

  fs.writeFileSync(workerPath, workerSource);
  fs.writeFileSync(configPath, [
    'name = "flamenode-u04a-actor-probe"',
    'main = "worker.mjs"',
    // Match the pinned API Wrangler template; do not use the calendar date of the test run.
    'compatibility_date = "2026-07-21"',
    'compatibility_flags = ["nodejs_compat"]',
    'workers_dev = false',
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    'database_name = "u04a-actor-probe"',
    'database_id = "00000000-0000-0000-0000-000000000000"',
    "",
  ].join("\n"));

  let log = "";
  const child = spawn(process.execPath, [
    wranglerBin, "dev", "--local", "--config", configPath,
    "--persist-to", stateDir, "--port", String(port), "--ip", "127.0.0.1",
  ], {
    cwd: workDir,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  child.stdout.on("data", chunk => { log += chunk.toString(); });
  child.stderr.on("data", chunk => { log += chunk.toString(); });

  try {
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(base + "/health");
        if (response.ok) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(ready, "wrangler dev did not start: " + log.slice(-2500));

    const response = await fetch(base + "/probe");
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.cases.length, 9);
    for (const item of body.cases) {
      assert.equal(item.sourceJson, item.snapshotJson, item.label + " workerd canonical JSON bytes");
      assert.deepEqual(item.sourceBytes, item.snapshotBytes, item.label + " workerd raw DB bytes/storage classes");
    assert.equal(item.historyJsonMatch, true, item.label);
    assert.equal(item.historyBytesMatch, true, item.label);
    }
    assert.equal(body.cases.find(x => x.label === "empty-shadowed-fallback").iconUrl, "user-image");
    assert.equal(body.blobJson1FixtureMatches, true);
    assert.ok(body.json1Error || body.json1 !== body.blobCanonicalJson, "SQL JSON1 unexpectedly matched invalid-UTF8/BLOB legacy JSON");
    const malformed = body.cases.find(x => x.label === "malformed-text");
    assert.equal(malformed.sourceBytes.discord_id_type, "text");
    assert.equal(malformed.sourceBytes.discord_id_hex, "FF8000C3");
    assert.equal(malformed.sourceBytes.x_name_type, "text");
    assert.equal(malformed.sourceBytes.x_name_hex, "FF8000C3");
    assert.equal(body.staleChanges, 0);
    assert.equal(body.staleCount, 0);
    assert.equal(body.rollbackFailed, true);
    assert.equal(body.rollbackCount, 0);
    assert.equal(body.abandonedCount, 0);
    assert.equal(body.successRef, "kept");
    assert.equal(body.fenceOut.length, 21);
    for (const item of body.fenceOut) {
      assert.equal(item.versionChanged, item.expectedVersionChange, item.label);
      assert.equal(item.failed, item.expectedVersionChange, item.label);
      assert.equal(item.snapshotCount, item.expectedVersionChange ? 0 : 1, item.label);
      assert.equal(item.refCount, item.expectedVersionChange ? 0 : 1, item.label);
      assert.equal(item.resource, item.expectedVersionChange ? "before" : "after", item.label);
    }
    assert.deepEqual(body.fenceOut.filter(item => !item.expectedVersionChange).map(item => item.label).sort(), ["approval-status-only", "bulk-replace-video-members-noop", "bulk-video-collab-perms-noop"].sort());
    for (const item of body.fenceOut.filter(item => !item.expectedVersionChange)) {
      assert.equal(item.liveX.x_name, "X before", item.label);
      assert.equal(item.liveX.icon_url, "x-icon", item.label);
    }
    assert.equal(body.fenceOut.find(item => item.label === "approval-status-only").liveX.approval_status, "approved");
    assert.deepEqual(body.positive, { allSuccess: true, snapshotName: "X before", liveName: "X after", resource: "after", refCount: 1 });
    assert.equal(body.interleaving.allSuccess, true);
    assert.equal(body.interleaving.storedJson, body.interleaving.admissionJson);
    assert.notEqual(body.interleaving.liveJson, body.interleaving.admissionJson);
    assert.equal(body.interleaving.resource, "current-success");
    assert.deepEqual(body.interleavingFence, {
      failed: true, snapshotCount: 0, refCount: 0, resource: "before", liveName: "X concurrent",
    });
    assert.deepEqual(body.interleavingFailure, {
      failed: true, auditCount: 0, resource: "before", liveName: "X concurrent",
    });
    assert.deepEqual(body.interleavingFailureFence, {
      failed: true, snapshotCount: 0, refCount: 0, resource: "before", liveName: "X concurrent",
    });
    assert.equal(body.immutableHistory.allSuccess, true);
    assert.equal(body.immutableHistory.historyJson, body.immutableHistory.admissionJson);
    assert.notEqual(body.immutableHistory.liveJson, body.immutableHistory.admissionJson);
    assert.equal(body.immutableHistory.resource, "history-success");
    assert.deepEqual({
      refCount: body.immutableHistory.refCount,
      userHistoryCount: body.immutableHistory.userHistoryCount,
      xHistoryCount: body.immutableHistory.xHistoryCount,
    }, { refCount: 1, userHistoryCount: 1, xHistoryCount: 1 });
    assert.deepEqual(body.immutableHistoryFailureOut, {
      failed: true,
      refCount: 0,
      resource: "before",
      historyAvailable: true,
      admissionJson: body.immutableHistoryFailureOut.admissionJson,
      historyJson: body.immutableHistoryFailureOut.admissionJson,
      liveName: "X history reinserted",
    });
    assert.equal(body.immutableHistoryLifecycle.allSuccess, true);
    assert.equal(body.immutableHistoryLifecycle.historyJson, body.immutableHistoryLifecycle.admissionJson);
    assert.notEqual(body.immutableHistoryLifecycle.liveJson, body.immutableHistoryLifecycle.admissionJson);
    assert.equal(body.immutableHistoryLifecycle.historyBytesMatch, true);
    assert.equal(body.immutableHistoryLifecycle.resource, "history-lifecycle");
    assert.deepEqual({ refCount: body.immutableHistoryLifecycle.refCount, userHistoryCount: body.immutableHistoryLifecycle.userHistoryCount, xHistoryCount: body.immutableHistoryLifecycle.xHistoryCount }, { refCount: 1, userHistoryCount: 1, xHistoryCount: 1 });
    assert.deepEqual(body.cleanupRace.noFk, { allSuccess: true, refCount: 1, historyAvailable: false, resource: "cleanup-no-fk" });
    assert.deepEqual(body.cleanupRace.fk, { failed: true, refCount: 0, resource: "before" });
    assert.equal(body.reader.allSuccess, true);
    assert.equal(body.reader.historyJson, body.reader.admissionJson);
    assert.notEqual(body.reader.liveJson, body.reader.admissionJson);
    assert.deepEqual(body.reader.listRow, { actor_ref_id: "reader-1", discord_name: "Before", x_user_id: "u04a-x", x_name: "X before" });
    assert.ok(body.reader.listResponseBytes <= 48 * 1024, "reference-only list projection must remain under the current 48 KiB list budget");
    assert.ok(body.reader.snapshotBytes > 48 * 1024, "full historical actor JSON fixture must exceed the list budget");
    assert.ok(body.reader.chunkCount > 1);
    assert.ok(body.reader.maxChunkBytes <= 48 * 1024, "each 12,000-code-point detail chunk must fit the 48 KiB payload budget");
    assert.equal(body.reader.chunkOffsetsValid, true);
    assert.equal(body.reader.reassembledJson, body.reader.admissionJson, "chunked detail must reassemble exact decoder-produced JSON without truncation");
    assert.deepEqual(body.leaseLifecycle.currentCleanupChanges, [0, 0], "cleanup must retain each currently active actor version");
    assert.equal(body.leaseLifecycle.acquireSuccess, true);
    assert.equal(body.leaseLifecycle.acquiredVersionsMatch, true, "lease INSERT ... SELECT must atomically capture the current version pair");
    assert.equal(body.leaseLifecycle.expiresAt, null, "no-expiry reservation is the only no-new-denial lease in this fixture");
    assert.deepEqual(body.leaseLifecycle.activeCleanupChanges, [0, 0], "active reservation must protect both historical rows");
    assert.equal(body.leaseLifecycle.historyWhileActive, true);
    assert.equal(body.leaseLifecycle.failedFinalize, true);
    assert.deepEqual(body.leaseLifecycle.afterFailedFinalize, { leaseCount: 1, refCount: 0, resource: "before", historyAvailable: true }, "failed final batch must roll back resource, ref and lease deletion together");
    assert.equal(body.leaseLifecycle.finalizeSuccess, true);
    assert.deepEqual(body.leaseLifecycle.postFinalizeCleanupChanges, [0, 0], "durable audit ref must protect history after the lease is consumed");
    assert.equal(body.leaseLifecycle.historyAfterFinalizeJson, body.leaseLifecycle.admissionJson);
    assert.deepEqual({ leaseCount: body.leaseLifecycle.leaseCount, refCount: body.leaseLifecycle.refCount, resource: body.leaseLifecycle.resource }, { leaseCount: 0, refCount: 1, resource: "lease-success" });
    assert.deepEqual(body.leaseOrphan, { acquireSuccess: true, expiresAt: null, cleanupChanges: [0, 0], leaseCount: 1, refCount: 0, historyAvailable: true }, "a crashed request without an enforced expiry safely retains history but leaves an orphan lease");
    assert.equal(body.leaseExpiry.acquireSuccess, true);
    assert.equal(body.leaseExpiry.expiresAt, 100);
    assert.deepEqual(body.leaseExpiry.cleanupChanges, [1, 1, 1], "expiry cleanup deletes the expired lease and unreferenced old versions");
    assert.equal(body.leaseExpiry.leaseCount, 0);
    assert.equal(body.leaseExpiry.historyAvailable, false);
    assert.equal(body.leaseExpiry.finalizeFailed, true, "an expired in-flight request is denied after cleanup unless the host enforces a hard lifetime bound");
    assert.equal(body.leaseExpiry.refCount, 0);
    assert.equal(body.leaseExpiry.resource, "before", "expired lease finalization must roll back the resource mutation");
    const late = body.lateRollback;
    assert.equal(late.failed, true);
    assert.equal(late.snapshotCount, 0);
    assert.equal(late.refCount, 0);
    assert.equal(late.resource, "before");
    assert.deepEqual(late.afterVersions, late.beforeVersions);
    assert.equal(late.seqAfter, late.seqBefore);
    assert.equal(late.liveName, "X before");
    const metrics = body.metrics;
    console.log('U04E_D1_METRICS ' + JSON.stringify(metrics));
    assert.equal(metrics.metadataAvailable, true, "Workerd D1 metadata must expose rows_written and duration");
    assert.ok(metrics.single.user.triggered.rowsWritten > metrics.single.user.baseline.rowsWritten, "user history trigger must add D1 row writes");
    assert.ok(metrics.single.x.triggered.rowsWritten > metrics.single.x.baseline.rowsWritten, "X history trigger must add D1 row writes");
    assert.ok(metrics.bulkX.triggered.rowsWritten > metrics.bulkX.baseline.rowsWritten, "bulk X history trigger must add D1 row writes");
    assert.equal(metrics.bulkX.count, 8);
    assert.equal(metrics.concurrent.count, 4);
    assert.equal(metrics.concurrent.sequenceDelta, 4, "concurrent actor inserts must serialize unique sequence allocations");
    assert.ok(metrics.concurrent.rowsWritten > 0);
    assert.ok(metrics.historyPayloadBytes >= metrics.syntheticBackfill.largeImageBytes + metrics.syntheticBackfill.largeIconBytes, "history payload byte estimate must include synthetic large legacy fields");
    assert.equal(metrics.syntheticBackfill.productionRowsScanned, 0);
    assert.equal(metrics.syntheticBackfill.source, "synthetic-fixture-only");
    const backfill = body.backfill;
    console.log('U04F_BACKFILL ' + JSON.stringify(backfill));
    assert.deepEqual(backfill, {
      initialZero: true, prefilled: true, first: true, replay: true, replayStable: true,
      rollback: true, retry: true, user: true, concurrentOnce: true, versionsDistinct: true,
      rawAndDecoded: true, rawLegacy: true, userLegacy: true, retained: true,
      sequence: 7, historyRows: 7, productionRowsScanned: 0,
    });
    const pendingBackfill = body.pendingBackfill;
    console.log('U04G_PENDING_BACKFILL ' + JSON.stringify(pendingBackfill));
    const { batchMetrics, ...pendingReceipt } = pendingBackfill;
    assert.deepEqual(pendingReceipt, {
      indexed: true, exactLocators: true, lateRollback: true, missingRollback: true,
      exhaustedRollback: true, oneEach: true, receiptMetadata: true, rawMatch: 8,
      distinct: 8, replayNoop: true, sequence: 8, pending: 0, historyRows: 8,
      productionRowsScanned: 0,
    });
    assert.equal(batchMetrics.length, 8);
    const pendingScale = body.pendingScale;
    console.log('U04H_PENDING_SCALE ' + JSON.stringify(pendingScale));
    assert.equal(pendingScale.productionRowsScanned, 0);
    assert.deepEqual(pendingScale.cases.map(c => [c.population,c.initialPending]), [[16,4],[256,4],[4096,4],[4096,4096]]);
    for (const c of pendingScale.cases) {
      assert.equal(c.noIndexScan, true);
      assert.equal(c.indexed, true);
      assert.equal(c.metadataAvailable, true);
      assert.equal(c.first.processed, 2);
      assert.equal(c.first.attempted, 2);
      assert.equal(c.first.stop, "BUDGET_STOP");
      const dense = c.initialPending === c.population;
      assert.equal(c.resumed.processed, dense ? 3 : 2);
      assert.equal(c.resumed.attempted, 3);
      assert.equal(c.resumed.stop, dense ? "BUDGET_STOP" : "EMPTY_OBSERVED");
      assert.equal(c.remaining, dense ? 4091 : 0);
      assert.equal(c.historyRows, dense ? 5 : 4);
      assert.equal(c.rawMatches, c.historyRows);
      assert.equal(c.sequence, c.population-c.initialPending+c.historyRows);
      assert.ok(c.after.rowsRead <= 2, "indexed single-row discovery must remain bounded");
      assert.ok(c.maxRead <= 16, "each atomic backfill transaction has a bounded local D1 rows_read envelope");
      assert.ok(c.maxWritten <= 3, "each atomic transaction has at most three logical D1 row writes");
    }
    const revisionIntegrity = body.revisionIntegrity;
    console.log('U04J_REVISION_INTEGRITY ' + JSON.stringify(revisionIntegrity));
    assert.deepEqual(revisionIntegrity, {
      checks: [
        ["current",1], ["cross-actor",0], ["stale-different",0],
        ["missing",0], ["zero",0], ["fractional",0], ["same-bytes-blob",0],
        ["empty-v-null",0], ["same-content-other-version",1],
        ["raw-malformed-exact",1], ["replacement-different",0], ["raw-blob-v-text",0],
      ],
      missingActor: true, productionRowsScanned: 0,
    });
    const bulkAllocator = body.bulkAllocator;
    console.log('U04_BULK_ALLOCATOR ' + JSON.stringify(bulkAllocator));
    assert.equal(bulkAllocator.productionRowsScanned, 0);
    assert.equal(bulkAllocator.cases.length, 72);
    assert.equal(new Set(bulkAllocator.cases.map(c => [c.table,c.policy,c.kind,c.count].join('/'))).size, 72);
    assert.equal(bulkAllocator.cases.filter(c => c.count === 1 && c.rolledBack === true).length, 36);
    assert.equal(bulkAllocator.cases.filter(c => c.count === 2 && Number.isFinite(c.rowsRead) && Number.isFinite(c.rowsWritten)).length, 36);
    assert.deepEqual(bulkAllocator.controls, [
      {table:'u04bulk_user',ignore:true,noop:true},
      {table:'u04bulk_x',ignore:true,noop:true},
    ]);
    const protectedSequence = body.protectedSequence;
    console.log('U04Q_PROTECTED_SEQUENCE ' + JSON.stringify(protectedSequence));
    assert.equal(protectedSequence.checks.length, 20);
    for (const [rejected, unchanged] of protectedSequence.checks) {
      assert.equal(rejected, true);
      assert.equal(unchanged, true);
    }
    assert.equal(protectedSequence.initial, 2);
    assert.equal(protectedSequence.empty, true);
    assert.equal(protectedSequence.afterMulti, 4);
    assert.equal(protectedSequence.noop, true);
    assert.equal(protectedSequence.rollback, true);
    assert.deepEqual(protectedSequence.versions, [3,4,5,6,7]);
    assert.equal(protectedSequence.final, 7);
    assert.equal(protectedSequence.productionRowsScanned, 0);
    assert.ok(Number.isSafeInteger(protectedSequence.metrics.rowsRead) && protectedSequence.metrics.rowsRead >= 0);
    assert.ok(Number.isSafeInteger(protectedSequence.metrics.rowsWritten) && protectedSequence.metrics.rowsWritten > 0);
    const legacyActorImport = body.legacyActorImport;
    console.log('U04L_LEGACY_ACTOR_IMPORT ' + JSON.stringify(legacyActorImport));
    assert.equal(legacyActorImport.productionRowsScanned, 0);
    assert.equal(legacyActorImport.cases.length, 36);
    assert.equal(new Set(legacyActorImport.cases.map(c=>[c.size,c.processing,c.mode].join('/'))).size, 36);
    assert.equal(legacyActorImport.cases.filter(c=>c.rolledBack === true).length, 24);
    assert.equal(legacyActorImport.cases.filter(c=>c.mode === 'wrong-actor-count' && c.rolledBack === true).length, 6);
    assert.equal(legacyActorImport.cases.filter(c=>c.metrics?.length === 3).length, 12);
    for (const c of legacyActorImport.cases.filter(c=>c.metrics)) {
      for (const m of c.metrics) {
        assert.ok(Number.isSafeInteger(m.rowsRead) && m.rowsRead >= 0);
        assert.ok(Number.isSafeInteger(m.rowsWritten) && m.rowsWritten > 0);
      }
    }
    const foldedAllocator = body.foldedAllocator;
    console.log('U04FG_FOLDED_ALLOCATOR ' + JSON.stringify(foldedAllocator));
    assert.equal(foldedAllocator.productionRowsScanned, 0);
    assert.equal(foldedAllocator.cases.length, 42);
    assert.equal(new Set(foldedAllocator.cases.map(c=>[c.size,c.processing,c.mode].join('/'))).size, 42);
    assert.equal(foldedAllocator.cases.filter(c=>c.rolledBack === true).length, 36);
    assert.equal(foldedAllocator.cases.filter(c=>c.metrics?.length === 3).length, 6);
    for (const mode of ['exhausted','missing','regressed','wrong-actor-count','wrong-queue-count','late-audit']) {
      assert.equal(foldedAllocator.cases.filter(c=>c.mode===mode && c.rolledBack===true).length, 6);
    }
    for (const c of foldedAllocator.cases.filter(c=>c.metrics)) {
      const original = legacyActorImport.cases.find(o=>o.mode==='protected' && o.size===c.size && o.processing===c.processing);
      assert.ok(original);
      for (const m of c.metrics) {
        assert.ok(Number.isSafeInteger(m.rowsRead) && m.rowsRead>=0);
        assert.ok(Number.isSafeInteger(m.rowsWritten) && m.rowsWritten>0);
      }
    }
    const authReturning = body.authReturning;
    console.log('U04AR_AUTH_RETURNING ' + JSON.stringify(authReturning));
    assert.equal(authReturning.productionRowsScanned, 0);
    assert.deepEqual(authReturning.cases, [false,true].map(historyFk=>({
      historyFk,createReturned:0,createPersisted:1,updateReturned:1,updatePersisted:2,
      afterRecreate:3,oldReceiptRetained:!historyFk,restricted:true,
    })));
    const retentionFanout = body.retentionFanout;
    console.log('U04GC_RETENTION_FANOUT ' + JSON.stringify(retentionFanout));
    assert.equal(retentionFanout.productionRowsScanned, 0);
    assert.deepEqual(retentionFanout.groups.map(g=>[g.population,g.skew]), [[16,false],[16,true],[4096,false],[4096,true]]);
    for (const g of retentionFanout.groups) {
      assert.ok(['supported','unavailable'].includes(g.analyzed));
      assert.equal(g.rollback,true);
      assert.equal(g.integrity,true);
      const cases=retentionFanout.cases.filter(c=>c.population===g.population&&c.skew===g.skew);
      assert.equal(cases.length,g.analyzed==='supported'?20:10);
      for(const phase of g.analyzed==='supported'?['before','after']:['before']) {
        for(const namespace of ['u','x']) {
          const rows=cases.filter(c=>c.phase===phase&&c.namespace===namespace);
          assert.deepEqual(rows.map(c=>[c.state,c.forced,c.changes]), [['free',false,1],['free',true,1],['current',false,0],['durable',false,0],['leased',false,0]]);
        }
      }
      assert.ok(cases.every(c=>Number.isSafeInteger(c.rowsRead)&&c.rowsRead>=0&&Number.isSafeInteger(c.rowsWritten)&&c.rowsWritten>=0&&Array.isArray(c.scan)&&c.plan.length>0));
    }
    const nullableHistoryRef = body.nullableHistoryRef;
    console.log('U04NR_NULLABLE_HISTORY_REF ' + JSON.stringify(nullableHistoryRef));
    assert.equal(nullableHistoryRef.productionRowsScanned,0);
    assert.deepEqual(nullableHistoryRef.cases.map(c=>[c.id,c.userVersion,c.xVersion]),[['no-x',1,null],['dangling',2,null],['linked',3,11],['empty-id',4,12]]);
    assert.deepEqual(nullableHistoryRef.cases.map(c=>JSON.parse(c.actorJson)),[
      {discord_id:'d1',discord_name:'No X',x_user_id:null,x_name:null,icon_url:'user-icon'},
      {discord_id:'d2',discord_name:'Dangling',x_user_id:'missing',x_name:null,icon_url:'user-icon'},
      {discord_id:'d3',discord_name:'Linked',x_user_id:'linked',x_name:'X linked',icon_url:'x-icon'},
      {discord_id:'d4',discord_name:'Empty ID',x_user_id:'',x_name:'X empty',icon_url:'user-icon'},
    ]);
    assert.equal(nullableHistoryRef.wrongPairFkAccepted,true);
    assert.equal(nullableHistoryRef.falseAbsenceFkAccepted,true);
    assert.equal(nullableHistoryRef.guardedAcquisition,true);
    const actorReadEnvelope = body.actorReadEnvelope;
    console.log('U04RE_ACTOR_READ_ENVELOPE ' + JSON.stringify(actorReadEnvelope));
    assert.equal(actorReadEnvelope.productionRowsScanned,0);
    assert.deepEqual(actorReadEnvelope.cases.map(c=>c.id), ['ordinary','wide-user-name','wide-x-name','wide-dangling-id','wide-icon','escaped-unicode','nul-unicode','page-0','page-1','page-2','page-3']);
    assert.deepEqual(actorReadEnvelope.cases.filter(c=>c.overflow&&c.id!=='nul-unicode').map(c=>c.id), ['wide-user-name','wide-x-name','wide-dangling-id','escaped-unicode']);
    assert.ok(actorReadEnvelope.cases.every(c=>c.maxWireBytes<=48*1024&&c.maxWireBytes>=c.maxChunkBytes&&c.chunkCount>0));
    assert.equal(actorReadEnvelope.cases.find(c=>c.id==='nul-unicode').storedNameBytes,80007);
    assert.ok(actorReadEnvelope.pageBytes>48*1024);
    assert.equal(actorReadEnvelope.payloadOnlyBytes,48*1024);
    assert.ok(actorReadEnvelope.payloadOnlyWireBytes>48*1024);
    const rawActorChunks = body.rawActorChunks;
    console.log('U04RC_RAW_ACTOR_CHUNKS ' + JSON.stringify(rawActorChunks));
    assert.equal(rawActorChunks.productionRowsScanned,0);
    const boundedActorList = body.boundedActorList;
    console.log('U04BP_BOUNDED_ACTOR_LIST ' + JSON.stringify(boundedActorList));
    assert.equal(boundedActorList.productionRowsScanned,0);
    assert.equal(boundedActorList.cases,22);
    assert.equal(boundedActorList.inlineCount,12);
    assert.equal(boundedActorList.refCount,10);
    assert.equal(boundedActorList.lookupCount,10);
    assert.equal(boundedActorList.pageSize,4);
    assert.equal(boundedActorList.rawCap,1800);
    assert.equal(boundedActorList.pages.length,6);
    assert.equal(boundedActorList.pages.reduce((n,p)=>n+p.count,0),22);
    assert.ok(boundedActorList.legacyPageBytes>48*1024);
    assert.ok(boundedActorList.pages.every(p=>p.count>0&&p.count<=4&&Number.isSafeInteger(p.wireBytes)&&p.wireBytes<=48*1024&&Number.isSafeInteger(p.providerBytes)&&p.providerBytes<=48*1024));

    const boundedActorReference = body.boundedActorReference;
    console.log('U04BR_SCOPED_ACTOR_REFERENCE ' + JSON.stringify(boundedActorReference));
    assert.equal(boundedActorReference.productionRowsScanned,0);
    assert.equal(boundedActorReference.legacyReused,true);
    assert.equal(boundedActorReference.revoked,true);
    assert.equal(boundedActorReference.staleRejected,true);
    assert.equal(boundedActorReference.cases.length,15);
    assert.deepEqual(boundedActorReference.cases.filter(c=>c[1]===1).map(c=>c[0]),['exact','exact-null']);
    assert.ok(boundedActorReference.cases.every(c=>c[1]===0||c[1]===1));
    assert.equal(boundedActorReference.rawBytes,21005);
    assert.equal(boundedActorReference.reads,6);
    assert.ok(boundedActorReference.maxWireBytes<=48*1024);
    assert.equal(boundedActorReference.quickCheck,true);
    assert.equal(boundedActorReference.foreignKeyCheck,true);
    assert.equal(boundedActorReference.exactFinalState,true);
    assert.equal(boundedActorReference.checks,83);
    const lateSelfLinks = body.lateSelfLinks;
    console.log('U04SL_LATE_SELF_LINKS ' + JSON.stringify(lateSelfLinks));
    assert.equal(lateSelfLinks.productionRowsScanned,0);
    assert.equal(lateSelfLinks.receipts.length,78);
    assert.equal(new Set(lateSelfLinks.receipts.map(r=>r.actor+'/'+r.caseId)).size,78);
    assert.ok(lateSelfLinks.receipts.every(r=>r.filtered<=r.full&&r.filteredBytes<=r.fullBytes));
    assert.equal(lateSelfLinks.receipts.filter(r=>r.full===1500&&r.filtered===1).length,4);
    assert.deepEqual(lateSelfLinks.receipts.filter(r=>r.actor.endsWith('-mixed')).map(r=>r.filtered),[14,13,14,13]);
    assert.equal(lateSelfLinks.receipts.filter(r=>r.hex!==null).length,52);
    assert.ok(lateSelfLinks.receipts.filter(r=>r.hex!==null).every(r=>r.full===1&&r.filtered===1));
    const canonicalCases=lateSelfLinks.receipts.filter(r=>r.caseId.startsWith('canonical-'));
    assert.equal(canonicalCases.length,26);
    assert.ok(canonicalCases.every(r=>r.eligible));
    const allLegacy=lateSelfLinks.receipts.filter(r=>r.actor.includes('-all-legacy'));
    assert.deepEqual(allLegacy.map(r=>r.full),[1500,1501,1500,1501]);
    assert.ok(allLegacy.every(r=>r.eligible&&r.full===r.filtered&&r.fullBytes===r.filteredBytes));
    console.log('U04SL_PROJECTION_SUMMARY ' + JSON.stringify({cases:lateSelfLinks.receipts.length,checks:lateSelfLinks.checks,aliases:lateSelfLinks.aliases,forcedCanonical:canonicalCases.length,forcedAliases:canonicalCases.filter(r=>r.rawAlias).length,allLegacy,productionRowsScanned:lateSelfLinks.productionRowsScanned}));
    assert.equal(lateSelfLinks.aliases,lateSelfLinks.receipts.filter(r=>r.rawAlias).length);
    assert.ok(lateSelfLinks.receipts.every(r=>r.optimized===r.filtered&&r.optimizedBytes===r.filteredBytes));
    assert.ok(lateSelfLinks.receipts.every(r=>[r.fullRowsRead,r.filteredRowsRead,r.optimizedRowsRead].every(n=>n===null||(Number.isSafeInteger(n)&&n>=0))));
    const comparison=lateSelfLinks.receipts.filter(r=>r.eligible);
    const measured=comparison.filter(r=>r.filteredRowsRead!==null&&r.optimizedRowsRead!==null);
    console.log('U04SL_REORDERED_PROJECTION ' + JSON.stringify({cases:lateSelfLinks.receipts.length,eligible:comparison.length,checks:lateSelfLinks.checks,comparedRowsRead:measured.length,lower:measured.filter(r=>r.optimizedRowsRead<r.filteredRowsRead).length,equal:measured.filter(r=>r.optimizedRowsRead===r.filteredRowsRead).length,higher:measured.filter(r=>r.optimizedRowsRead>r.filteredRowsRead).length,scale:comparison.filter(r=>r.full>=1500).map(r=>({actor:r.actor,caseId:r.caseId,full:r.full,filtered:r.filtered,optimized:r.optimized,fullRowsRead:r.fullRowsRead,filteredRowsRead:r.filteredRowsRead,optimizedRowsRead:r.optimizedRowsRead,filteredBytes:r.filteredBytes,optimizedBytes:r.optimizedBytes})),productionRowsScanned:lateSelfLinks.productionRowsScanned}));
    const operatorEnvelope = body.operatorEnvelope;
    console.log('U04OP_OPERATOR_ENVELOPE ' + JSON.stringify(operatorEnvelope));
    assert.equal(operatorEnvelope.productionRowsScanned,0);
    assert.equal(operatorEnvelope.checks,65);
    assert.equal(operatorEnvelope.overflows,6);
    assert.deepEqual(operatorEnvelope.cases.map(c=>c.label),['ordinary','deleted','duplicate-actor','wide-user','escaped-x','case-fanout','aggregate','combined','unicode-user']);
    assert.deepEqual(operatorEnvelope.cases.map(c=>c.operators),[2,0,1,1,1,16,4,1,1]);
    assert.deepEqual(operatorEnvelope.cases.map(c=>c.overflow),[false,false,false,true,true,true,true,true,true]);
    assert.ok(operatorEnvelope.cases.every(c=>c.rowOnlyBytes<=64*1024&&c.overflow===(c.wireBytes>64*1024)));
    assert.equal(operatorEnvelope.cases.find(c=>c.label==='case-fanout').actors,1);
    assert.ok(operatorEnvelope.cases.find(c=>c.label==='combined').operatorBytes<64*1024);
    const immutableActorReference = body.immutableActorReference;
    console.log('U04BI_IMMUTABLE_ACTOR_REFERENCE ' + JSON.stringify(immutableActorReference));
    assert.deepEqual(immutableActorReference.cases,['retired id','retired maximum','live id','new id duplicate audit','implicit id','future gap','payload update','rekey','upsert audit','allocator replace','allocator delete','allocator rewind','allocator gap','late failure']);
    assert.equal(immutableActorReference.retiredRejected,true);
    assert.equal(immutableActorReference.rollback,true);
    assert.equal(immutableActorReference.exactRetry,true);
    assert.equal(immutableActorReference.directIncrementLimitation,true);
    assert.equal(immutableActorReference.checks,71);
    assert.equal(immutableActorReference.productionRowsScanned,0);
    console.log('U04BI_EXHAUSTION ' + JSON.stringify(immutableActorReference.exhaustion));
    assert.deepEqual(immutableActorReference.exhaustion,{cases:52,rollbacks:50,commits:2,retiredExhausted:2,checks:229,productionRowsScanned:0});

    assert.equal(rawActorChunks.cases.length,24);
    assert.equal(new Set(rawActorChunks.cases.map(c=>c.id+'/'+c.size)).size,24);
    assert.deepEqual([...new Set(rawActorChunks.cases.map(c=>c.id))],['empty','ascii','unicode','bom','nul','malformed','invalid-utf8','large','large-nul','blob','empty-blob','null']);
    assert.ok(rawActorChunks.cases.every(c=>c.rawMatch===true&&Number.isSafeInteger(c.maxWireBytes)&&c.maxWireBytes>=0&&c.maxWireBytes<=48*1024));
    assert.ok(rawActorChunks.cases.filter(c=>['empty','ascii','unicode','large'].includes(c.id)).every(c=>c.decoderMatch===true));
    assert.ok(rawActorChunks.cases.filter(c=>c.kind==='text').every(c=>typeof c.decoderMatch==='boolean'&&Number.isSafeInteger(c.decodedBytes)&&c.decodedBytes>=0));
    assert.ok(rawActorChunks.cases.filter(c=>c.kind==='blob').every(c=>['array','view','arraybuffer'].includes(c.blobKind)));
    const allocator = body.allocator;
    assert.equal(allocator.fractionalRejected, true);
    assert.equal(allocator.atMaxSeq, Number.MAX_SAFE_INTEGER);
    assert.equal(allocator.maxToken.x_version, Number.MAX_SAFE_INTEGER);
    assert.equal(allocator.maxToken.user_version, allocator.oldVersions.user_version);
    assert.equal(allocator.allocatorOut.length, 6);
    for (const item of allocator.allocatorOut) {
      assert.equal(item.failed, true, item.policy);
      assert.deepEqual(item.versions, allocator.maxToken, item.policy);
      assert.equal(item.seq, Number.MAX_SAFE_INTEGER, item.policy);
      assert.equal(item.name, "at-max", item.policy);
    }
    assert.deepEqual(allocator.overflowBatch, {
      failed: true, snapshotCount: 0, refCount: 0, resource: "before",
      versions: allocator.maxToken, seq: Number.MAX_SAFE_INTEGER, name: "at-max",
    });
    assert.deepEqual(allocator.missing, {
      failed: true, versions: allocator.maxToken, name: "at-max", rows: 0,
    });
  } finally {
    await stopTree(child);
    try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }); } catch {}
  }
});
