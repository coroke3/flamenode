import assert from "node:assert/strict";
import {test} from "node:test";
import {readFileSync,mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync} from "node:fs";
import {dirname,resolve} from "node:path";
import {tmpdir} from "node:os";
import {parseFileRows,collectFiles} from "./check-migration-file-progress.mjs";
import {fileURLToPath} from "node:url";
import {checkResidualInventory,extractConfigRows,readInventoryRows,findUntrackedWorkerConfigs,hasBlockingInventoryDrift} from "./check-residual-inventory.mjs";

const root=dirname(dirname(fileURLToPath(import.meta.url)));
const docs=readFileSync(resolve(root,"docs/migration/RESIDUAL_INVENTORY.md"),"utf8");
const fastPath="workers/fast-jobs/wrangler.toml";
const syncPath="workers/sync-jobs/wrangler.toml";
const contentPath="workers/content-jobs/wrangler.toml";
const sitePath="apps/site/wrangler.toml";
const apiPath="apps/api/wrangler.toml";
const appPath="apps/app/wrangler.toml";
const opsPath="apps/ops/wrangler.toml";
const fast=readFileSync(resolve(root,fastPath),"utf8");
const sync=readFileSync(resolve(root,syncPath),"utf8");
const content=readFileSync(resolve(root,contentPath),"utf8");
const site=readFileSync(resolve(root,sitePath),"utf8");
const api=readFileSync(resolve(root,apiPath),"utf8");
const app=readFileSync(resolve(root,appPath),"utf8");
const ops=readFileSync(resolve(root,opsPath),"utf8");
const web=readFileSync(resolve(root,"wrangler.toml"),"utf8");
const tick=String.fromCharCode(96);

test("T01: all eight deployment templates match the checked-in inventory",()=>{
  const r=checkResidualInventory();
  assert.deepEqual(r.missing,[]);
  assert.deepEqual(r.stale,[]);
  assert.equal(r.declaredCount,51);
  assert.equal(r.documentedCount,51);
});

test("T02: adding a second cron identifies the missing expression",()=>{
  const mutated=fast.replace('crons = ["0 * * * *"]','crons = ["0 * * * *", "30 * * * *"]');
  assert.notEqual(mutated,fast);
  const r=checkResidualInventory({sources:{[fastPath]:mutated}});
  assert.deepEqual(r.missing.filter(x=>x.kind==="cron").map(x=>x.value),["30 * * * *"]);
});

test("T03: unresolved planned owner is a warning",()=>{
  const changed=docs.replace(" | MIG-0904 (after gates + approval) |"," | 未定 |");
  assert.notEqual(changed,docs);
  const r=checkResidualInventory({markdown:changed});
  assert.equal(r.missing.length,0);
  assert.equal(r.stale.length,0);
  assert.ok(r.unknown.length>0);
});

test("T04: renamed Queue producer is detected",()=>{
  const mutated=content.replace('queue = "flamenode-static-rebuild-wake"','queue = "renamed-static-queue"');
  assert.notEqual(mutated,content);
  const r=checkResidualInventory({sources:{[contentPath]:mutated}});
  assert.ok(r.missing.some(x=>x.kind==="queue.producer"&&x.value==="renamed-static-queue"));
  assert.ok(r.stale.some(x=>x.kind==="queue.producer"));
});

test("T05: consumer retry delay is a checked contract",()=>{
  const mutated=sync.replace("retry_delay = 300","retry_delay = 5");
  assert.notEqual(mutated,sync);
  const r=checkResidualInventory({sources:{[syncPath]:mutated}});
  assert.ok(r.missing.some(x=>x.kind==="queue.consumer"&&x.value.includes("delay 5")));
  assert.ok(r.stale.some(x=>x.kind==="queue.consumer"&&x.value.includes("delay 300")));
});

test("T06: adding an unknown R2 binding is detected",()=>{
  const extra='\n[[r2_buckets]]\nbinding = "EXTRA_R2"\nbucket_name = "extra-bucket"\n';
  const r=checkResidualInventory({sources:{"wrangler.toml":web+extra}});
  assert.ok(r.missing.some(x=>x.kind==="r2.binding"&&x.setting==="EXTRA_R2"));
});

test("T07: duplicate and stale table rows fail",()=>{
  const rows=readInventoryRows(docs);
  assert.equal(rows.length,51);
  const entry='| '+tick+'wrangler.toml'+tick+' | worker.name | '+tick+'name'+tick+' | '+tick+'flamenode-web'+tick+' | CURRENT | 未定 |\n';
  assert.throws(()=>readInventoryRows(docs.replace("\n### U03", "\n"+entry+"### U03")),/duplicate inventory row/);
  const orig='| '+tick+'wrangler.toml'+tick+' | worker.name | '+tick+'name'+tick+' | '+tick+'flamenode-web'+tick+' |';
  const modified=docs.replace(orig,orig.replace("flamenode-web","RENAMED"));
  assert.notEqual(modified,docs);
  assert.ok(checkResidualInventory({markdown:modified}).missing.some(x=>x.kind==="worker.name"));
});

test("T08: malformed audited sections and missing consumer options throw",()=>{
  assert.throws(()=>extractConfigRows(fast.replace("max_concurrency = 1",""),fastPath),/missing consumer batch/);
  assert.throws(()=>extractConfigRows(fast.replace('crons = ["0 * * * *"]','crons = [\n"0 * * * *"\n]'),fastPath),/unsupported multiline/);
});

test("T09: changed Worker entrypoint is detected",()=>{
  const modified=web.replace('main = ".open-next/worker.js"','main = "new-entry.js"');
  assert.notEqual(modified,web);
  assert.ok(checkResidualInventory({sources:{"wrangler.toml":modified}}).missing.some(x=>x.kind==="worker.main"));
});

test("T10: tracked KV ID changes fail closed without exposing identifiers",()=>{
  const id="eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const changed=web.replace('\nid = "00000000000000000000000000000000"', '\nid = "'+id+'"');
  assert.notEqual(changed,web);
  assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":changed}}),
    error=>error.message.includes("non-placeholder KV")&&!error.message.includes(id));
});

test("T11: tracked D1 ID changes fail closed without exposing identifiers",()=>{
  const id="eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
  const changed=web.replace(
    'database_id = "00000000-0000-0000-0000-000000000000"',
    'database_id = "'+id+'"');
  assert.notEqual(changed,web);
  assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":changed}}),
    error=>error.message.includes("non-placeholder D1")&&!error.message.includes(id));
});

test("T12: KV preview ID changes are not ignored",()=>{
  const id="eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const changed=fast.replace(
    'preview_id = "00000000000000000000000000000000"',
    'preview_id = "'+id+'"');
  assert.notEqual(changed,fast);
  assert.throws(()=>checkResidualInventory({sources:{[fastPath]:changed}}),
    error=>error.message.includes("non-placeholder KV")&&!error.message.includes(id));
});

test("T13: unrecognized binding sections fail closed",()=>{
  const mutated=fast+'\n[[durable_objects.bindings]]\nname = "DO"\nclass_name = "NewDO"\n';
  assert.throws(()=>checkResidualInventory({sources:{[fastPath]:mutated}}),
    /unreviewed TOML section durable_objects.bindings/);
});

test("T14: unreviewed keys on a known Queue binding fail closed",()=>{
  const mutated=content.replace(
    'binding = "STATIC_REBUILD_WAKE_QUEUE"',
    'binding = "STATIC_REBUILD_WAKE_QUEUE"\ndelivery_delay = 30');
  assert.notEqual(mutated,content);
  assert.throws(()=>checkResidualInventory({sources:{[contentPath]:mutated}}),
    /unreviewed queues.producers key delivery_delay/);
});

test("T15: a missing D1 database identifier fails closed",()=>{
  const changed=web.replace(
    'database_id = "00000000-0000-0000-0000-000000000000"',
    '');
  assert.notEqual(changed,web);
  assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":changed}}),
    /missing database_id/);
});


test("T16: U03 proposal table is not mistaken for the audited configuration table",()=>{
  const rows=readInventoryRows(docs);
  assert.equal(rows.length,51);
  assert.ok(docs.includes("### U03 — DEV_ONLY"));
  const extended=docs.replace("\n## 2.", "\n| supplementary | proposal | not a config |\n## 2.");
  assert.equal(readInventoryRows(extended).length,51);
});

test("T17: changing asset routing to Worker-first requires explicit review",()=>{
  const changed=web.replace("run_worker_first = false","run_worker_first = true");
  assert.notEqual(changed,web);
  assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":changed}}),
    /unexpected assets\.run_worker_first/);
  assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":web.replace("run_worker_first = false","")}}),
    /unexpected assets\.run_worker_first/);
});

test("T18: malformed unquoted TOML IDs are never echoed in diagnostics",()=>{
  const marker="never-log-this-id-0987654321";
  const changed=fast.replace('id = "00000000000000000000000000000000"','id = '+marker);
  assert.notEqual(changed,fast);
  assert.throws(()=>checkResidualInventory({sources:{[fastPath]:changed}}),
    error=>/unsupported TOML value \(redacted\)/.test(error.message)&&!error.message.includes(marker));
});

test("T19: duplicate singleton sections fail before inventory comparison",()=>{
  const extra=fast+"\n[triggers]\ncrons = [\"30 * * * *\"]\n";
  assert.throws(()=>extractConfigRows(extra,fastPath),/duplicate TOML section triggers/);
});

test("T20: repeating queue producer array sections remains supported",()=>{
  const changed=fast+'\n[[queues.producers]]\nqueue = "new-wake"\nbinding = "NEW_WAKE"\n';
  const result=checkResidualInventory({sources:{[fastPath]:changed}});
  assert.ok(result.missing.some(r=>r.kind==="queue.producer"&&r.setting==="NEW_WAKE"));
});


test("T21: array-style assets section is rejected (Wrangler expects singleton)",()=>{
  const changed=web.replace("\n[assets]\n","\n[[assets]]\n");
  assert.notEqual(changed,web);
  assert.throws(()=>extractConfigRows(changed,"wrangler.toml"),
    /expected singleton section assets/);
});

test("T22: cron array section is rejected",()=>{
  const changed=fast.replace("\n[triggers]\n","\n[[triggers]]\n");
  assert.notEqual(changed,fast);
  assert.throws(()=>extractConfigRows(changed,fastPath),
    /expected singleton section triggers/);
});

test("T23: malformed assignment never prints a credential-like value",()=>{
  const marker="sensitive-example-ID-123456789";
  const changed=web.replace('id = "00000000000000000000000000000000"',
    "id = "+marker+" =");
  assert.notEqual(changed,web);
  assert.throws(()=>extractConfigRows(changed,"wrangler.toml"),
    error=>error.message.includes("unsupported TOML value (redacted)") &&
      !error.message.includes(marker));
  const empty=web.replace('id = "00000000000000000000000000000000"',
    'id = "00000000000000000000000000000000"\nsecret := '+marker);
  assert.notEqual(empty,web);
  assert.throws(()=>extractConfigRows(empty,"wrangler.toml"),
    error=>error.message.includes("unsupported syntax (value redacted)") &&
      !error.message.includes(marker));
});

test("T24: CRLF ledger keeps U03 proposal table outside audited inventory",()=>{
  const crlf=docs.replace(/\n/g,"\r\n");
  const parsed=readInventoryRows(crlf);
  assert.equal(parsed.length,51);
  assert.deepEqual(checkResidualInventory({markdown:crlf}).missing,[]);
  assert.deepEqual(checkResidualInventory({markdown:crlf}).stale,[]);
});


test("T25: a newly added Worker Wrangler TOML cannot bypass the tracked config list",()=>{
  const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-"));
  try {
    const newDir=resolve(temp,"workers","experimental");
    mkdirSync(newDir,{recursive:true});
    writeFileSync(resolve(newDir,"wrangler.toml"),'name = "experimental"\nmain = "index.ts"\n');
    assert.deepEqual(findUntrackedWorkerConfigs(temp),["workers/experimental/wrangler.toml"]);
    const sources={
      "wrangler.toml":web,
      [sitePath]:site,
      [apiPath]:api,
      [appPath]:app,
      [opsPath]:ops,
      [fastPath]:fast,
      [contentPath]:content,
      [syncPath]:sync
    };
    assert.throws(()=>checkResidualInventory({root:temp,markdown:docs,sources}),
      /unreviewed Worker Wrangler configs: workers\/experimental\/wrangler.toml/);
  } finally {
    rmSync(temp,{recursive:true,force:true});
  }
});

test("T26: nested Worker JSONC and JSON deployment configs also require inventory review",()=>{
  const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-"));
  try {
    const nested=resolve(temp,"workers","new-worker","deploy");
    mkdirSync(nested,{recursive:true});
    writeFileSync(resolve(nested,"wrangler.jsonc"),'{"name":"test"}');
    writeFileSync(resolve(nested,"wrangler.json"),'{"name":"test"}');
    assert.deepEqual(findUntrackedWorkerConfigs(temp),[
      "workers/new-worker/deploy/wrangler.json",
      "workers/new-worker/deploy/wrangler.jsonc"
    ]);
  } finally {
    rmSync(temp,{recursive:true,force:true});
  }
});

test("T27: all eight tracked deployment templates have no untracked configs",()=>{
  assert.deepEqual(findUntrackedWorkerConfigs(root),[]);
});

test("T28: embedded backtick in quoted Queue resource name cannot evade inventory drift",()=>{
  const modified=content.replace(
    'queue = "flamenode-static-rebuild-wake"',
    'queue = "flamenode-static-re`build-wake"');
  assert.notEqual(modified,content);
  const report=checkResidualInventory({sources:{[contentPath]:modified}});
  assert.ok(report.missing.some(r=>r.kind==="queue.producer"&&r.value.includes("re`build")));
  assert.ok(report.stale.some(r=>r.kind==="queue.producer"&&r.value==="flamenode-static-rebuild-wake"));
});

test("T29: whitespace within a quoted Worker entrypoint is not silently trimmed",()=>{
  const modified=web.replace(
    'main = ".open-next/worker.js"',
    'main = " .open-next/worker.js"');
  assert.notEqual(modified,web);
  const report=checkResidualInventory({sources:{"wrangler.toml":modified}});
  assert.ok(report.missing.some(r=>r.kind==="worker.main"&&r.value===" .open-next/worker.js"));
  assert.ok(report.stale.some(r=>r.kind==="worker.main"&&r.value===".open-next/worker.js"));
});

test("T30: Queue producer cannot reuse an existing D1 Env binding name",()=>{
  const modified=web.replace('binding = "NOTIFICATION_WAKE_QUEUE"','binding = "DB"');
  assert.notEqual(modified,web);
  assert.throws(()=>extractConfigRows(modified,"wrangler.toml"),
    /binding name collision DB \(queue\.producer and d1\.binding\)/);
});

test("T31: service binding cannot reuse the Static Assets Env binding name",()=>{
  const modified=web.replace('binding = "WORKER_SELF_REFERENCE"','binding = "ASSETS"');
  assert.notEqual(modified,web);
  assert.throws(()=>extractConfigRows(modified,"wrangler.toml"),
    /binding name collision ASSETS \(asset\.binding and service\.binding\)/);
});

test("T32: a Queue consumer name matching the producer queue does not cause an Env binding collision",()=>{
  // Consumer queue names are not Env binding names and may intentionally
  // match a producer queue. Check a real mixed producer/consumer Worker.
  const rows=extractConfigRows(fast,fastPath);
  assert.ok(rows.some(r=>r.kind==="queue.producer"));
  assert.ok(rows.some(r=>r.kind==="queue.consumer"));
});

test("T33: all three existing MIG-0908 files are registered in the validated migration ledger",()=>{
  const matrix=readFileSync(resolve(root,"docs/migration/FILE_MIGRATION_MATRIX.md"),"utf8");
  const {rows,errors}=parseFileRows(matrix);
  assert.deepEqual(errors,[]);
  const registered=new Map([
    ["docs/migration/RESIDUAL_INVENTORY.md","CONFIG"],
    ["scripts/check-residual-inventory.mjs","HELPER"],
    ["scripts/check-residual-inventory.test.mjs","TEST"]
  ]);
  for(const [path,kind] of registered){
    const row=rows.get(path);
    assert.ok(row,`${path} must be in the Migration ledger, not the future-file list`);
    assert.equal(row.kind,kind);
    assert.equal(row.owner,"MIG-0908");
    assert.equal(row.state,"IN_PROGRESS");
    assert.match(row.evidence,/PR#416 SHA=[0-9a-f]{40}/);
  }
});

test("T34: migration progress scanner can verify existing migration docs and scripts",()=>{
  const existing=new Set(collectFiles(root));
  for(const file of [
    "docs/migration/RESIDUAL_INVENTORY.md",
    "scripts/check-residual-inventory.mjs",
    "scripts/check-residual-inventory.test.mjs",
    "scripts/check-migration-file-progress.mjs"
  ]) assert.ok(existing.has(file),`migration ledger source not discovered: ${file}`);
});

test("T35: Wrangler vars cannot shadow a D1 binding in the Worker Env namespace",()=>{
  const changed=web.replace('NEXT_PUBLIC_SITE_NAME = "FlameNode"','DB = "FlameNode"');
  assert.notEqual(changed,web);
  assert.throws(()=>extractConfigRows(changed,"wrangler.toml"),
    /binding name collision DB \(vars and d1\.binding\)/);
});

test("T36: repeated vars keys are rejected without looking at var values",()=>{
  const changed=web.replace('NEXT_PUBLIC_SITE_NAME = "FlameNode"',
    'NEXT_PUBLIC_SITE_NAME = "FlameNode"\nNEXT_PUBLIC_SITE_NAME = "shadow"');
  assert.notEqual(changed,web);
  assert.throws(()=>extractConfigRows(changed,"wrangler.toml"),
    /duplicate vars key NEXT_PUBLIC_SITE_NAME/);
});

test("T37: malformed vars assignment does not expose the value in diagnostics",()=>{
  const marker="private-diagnostic-marker-123456";
  const changed=web.replace('NEXT_PUBLIC_SITE_NAME = "FlameNode"',
    "NEXT_PUBLIC_SITE_NAME := "+marker);
  assert.notEqual(changed,web);
  assert.throws(()=>extractConfigRows(changed,"wrangler.toml"),
    error=>error.message.includes("unsupported syntax (value redacted)") &&
      !error.message.includes(marker));
});

test("T38: removing a background KV preview_id requires review",()=>{
  const changed=fast.replace('preview_id = "00000000000000000000000000000000"',"");
  assert.notEqual(changed,fast);
  assert.throws(()=>checkResidualInventory({sources:{[fastPath]:changed}}),
    /unexpected KV preview_id presence/);
});

test("T39: adding KV preview_id to the web Worker requires review",()=>{
  const changed=web.replace(
    'id = "00000000000000000000000000000000"',
    'id = "00000000000000000000000000000000"\npreview_id = "00000000000000000000000000000000"');
  assert.notEqual(changed,web);
  assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":changed}}),
    /unexpected KV preview_id presence/);
});

test("T40: removing the web D1 migration directory cannot evade inventory audit",()=>{
  const changed=web.replace('migrations_dir = "migrations"',"");
  assert.notEqual(changed,web);
  assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":changed}}),
    /unexpected D1 migrations_dir/);
});

test("T41: changing the web D1 migration directory cannot evade inventory audit",()=>{
  const changed=web.replace('migrations_dir = "migrations"',
    'migrations_dir = "other-migrations"');
  assert.notEqual(changed,web);
  assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":changed}}),
    /unexpected D1 migrations_dir/);
});

test("T42: adding a D1 migration directory on a background Worker requires review",()=>{
  const changed=fast.replace(
    'database_id = "00000000-0000-0000-0000-000000000000"',
    'database_id = "00000000-0000-0000-0000-000000000000"\nmigrations_dir = "migrations"');
  assert.notEqual(changed,fast);
  assert.throws(()=>checkResidualInventory({sources:{[fastPath]:changed}}),
    /unexpected D1 migrations_dir/);
});

test("T43: alternate root Wrangler JSON/JSONC configs cannot shadow the audited TOML",()=>{
  const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-root-"));
  try {
    mkdirSync(resolve(temp,"workers"));
    writeFileSync(resolve(temp,"wrangler.json"),'{"name":"alternate"}');
    writeFileSync(resolve(temp,"wrangler.jsonc"),'{"name":"alternate"}');
    assert.deepEqual(findUntrackedWorkerConfigs(temp),["wrangler.json","wrangler.jsonc"]);
    const sources={"wrangler.toml":web,[fastPath]:fast,[contentPath]:content,[syncPath]:sync};
    assert.throws(()=>checkResidualInventory({root:temp,markdown:docs,sources}),
      /unreviewed Worker Wrangler configs: wrangler.json, wrangler.jsonc/);
    // Alternate config names must be flagged even as directories; a
    // non-file tracked root TOML must be rejected before any content read.
    for(const name of ["wrangler.json","wrangler.jsonc"]) {
      rmSync(resolve(temp,name),{force:true});
      mkdirSync(resolve(temp,name));
    }
    mkdirSync(resolve(temp,"wrangler.toml"));
    assert.deepEqual(findUntrackedWorkerConfigs(temp),["wrangler.json","wrangler.jsonc","wrangler.toml"]);
    assert.throws(()=>checkResidualInventory({root:temp,markdown:docs,sources}),
      /unreviewed Worker Wrangler configs: wrangler.json, wrangler.jsonc, wrangler.toml/);
  } finally { rmSync(temp,{recursive:true,force:true}); }
});

test("T44: symlinked Worker Wrangler configurations cannot bypass discovery",
  {skip:process.platform==="win32"},()=>{
    const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-links-"));
    try {
      const worker=resolve(temp,"workers","fast-jobs");
      mkdirSync(worker,{recursive:true});
      const target=resolve(temp,"external.toml");
      writeFileSync(target,'name = "unexpected"\n');
      symlinkSync(target,resolve(worker,"wrangler.toml"));
      assert.deepEqual(findUntrackedWorkerConfigs(temp),["workers/fast-jobs/wrangler.toml"]);
    } finally { rmSync(temp,{recursive:true,force:true}); }
  });

test("T45: an unsafe TOML Queue integer cannot silently round into an audited value",()=>{
  const big="9007199254740993";
  const changed=fast.replace("max_concurrency = 1","max_concurrency = "+big);
  assert.notEqual(changed,fast);
  assert.throws(()=>checkResidualInventory({sources:{[fastPath]:changed}}),
    error=>/unsafe TOML integer \(value redacted\)/.test(error.message)&&
      !error.message.includes(big));
});

test("T46: zero Queue batch size is invalid even if documented",()=>{
  const changed=fast.replace("max_batch_size = 10","max_batch_size = 0");
  assert.notEqual(changed,fast);
  assert.throws(()=>extractConfigRows(changed,fastPath),/invalid consumer limit range/);
});

test("T47: negative Queue retry and delay settings are rejected",()=>{
  for(const [key,valid,bad] of [
    ["max_retries",3,-1],
    ["retry_delay",60,-60]
  ]){
    const changed=fast.replace(`${key} = ${valid}`,`${key} = ${bad}`);
    assert.notEqual(changed,fast);
    assert.throws(()=>extractConfigRows(changed,fastPath),/invalid consumer limit range/);
  }
});

test("T48: zero Queue concurrency is rejected while zero retries remain valid",()=>{
  const invalid=fast.replace("max_concurrency = 1","max_concurrency = 0");
  assert.notEqual(invalid,fast);
  assert.throws(()=>extractConfigRows(invalid,fastPath),/invalid consumer limit range/);
  const valid=fast.replace("max_retries = 3","max_retries = 0");
  assert.notEqual(valid,fast);
  const rows=extractConfigRows(valid,fastPath);
  assert.ok(rows.some(row=>row.kind==="queue.consumer" && row.value.includes("retry 0")));
});

test("T49: symlinked Worker directory cannot hide an additional Wrangler config",
  {skip:process.platform==="win32"},()=>{
    const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-dirlink-"));
    try {
      const external=resolve(temp,"external-worker");
      mkdirSync(external,{recursive:true});
      mkdirSync(resolve(temp,"workers"));
      writeFileSync(resolve(external,"wrangler.toml"),'name = "hidden"\n');
      symlinkSync(external,resolve(temp,"workers","linked-worker"),"dir");
      assert.deepEqual(findUntrackedWorkerConfigs(temp),["workers/linked-worker"]);
    } finally { rmSync(temp,{recursive:true,force:true}); }
  });

test("T50: symlinked root Wrangler TOML requires review even if its contents match",
  {skip:process.platform==="win32"},()=>{
    const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-rootlink-"));
    try {
      mkdirSync(resolve(temp,"workers"));
      const external=resolve(temp,"source.toml");
      writeFileSync(external,web);
      symlinkSync(external,resolve(temp,"wrangler.toml"),"file");
      assert.deepEqual(findUntrackedWorkerConfigs(temp),["wrangler.toml"]);
    } finally { rmSync(temp,{recursive:true,force:true}); }
  });

test("T51: commented-out Workers Builds guard is not treated as an active command",()=>{
  const guard='command = "node scripts/workers-ci-wrangler-guard.mjs"';
  const changed=web.replace(guard,"# "+guard);
  assert.notEqual(changed,web);
  assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":changed}}),
    /expected guarded build\.command/);
});

test("T52: altered or malformed build command fails closed without printing values",()=>{
  const guard='command = "node scripts/workers-ci-wrangler-guard.mjs"';
  const marker="do-not-leak-build-value-45678";
  const changed=web.replace(guard,'command = "'+marker+'"');
  assert.notEqual(changed,web);
  assert.throws(()=>extractConfigRows(changed,"wrangler.toml"),
    error=>error.message.includes("expected guarded build.command") &&
      !error.message.includes(marker));
  const malformed=web.replace(guard,"command = "+marker);
  assert.throws(()=>extractConfigRows(malformed,"wrangler.toml"),
    error=>error.message.includes("unsupported TOML value (redacted)") &&
      !error.message.includes(marker));
});

test("T53: removing the entire build block cannot disable the guard unnoticed",()=>{
  const block='[build]\ncommand = "node scripts/workers-ci-wrangler-guard.mjs"\n';
  const changed=web.replace(block,"");
  assert.notEqual(changed,web);
  assert.throws(()=>extractConfigRows(changed,"wrangler.toml"),
    /missing guarded \[build\] section/);
});

test("T54: unknown build keys and unexpected background builds require review",()=>{
  const changed=web.replace(
    'command = "node scripts/workers-ci-wrangler-guard.mjs"',
    'run = "node scripts/workers-ci-wrangler-guard.mjs"');
  assert.notEqual(changed,web);
  assert.throws(()=>extractConfigRows(changed,"wrangler.toml"),
    /unreviewed build key run/);
  const background=fast+'\n[build]\ncommand = "node scripts/workers-ci-wrangler-guard.mjs"\n';
  assert.throws(()=>extractConfigRows(background,fastPath),
    /unreviewed background Worker build section/);
});

test("T55: linked workers root is rejected without traversing an external directory",
  {skip:process.platform==="win32"},()=>{
    const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-rootworkers-"));
    try {
      const external=resolve(temp,"external-workers");
      mkdirSync(external,{recursive:true});
      writeFileSync(resolve(external,"wrangler.toml"),'name = "unexpected"\n');
      symlinkSync(external,resolve(temp,"workers"),"dir");
      assert.deepEqual(findUntrackedWorkerConfigs(temp),["workers"]);
    } finally { rmSync(temp,{recursive:true,force:true}); }
  });

test("T56: invalid Wrangler vars values fail closed without echoing their contents",()=>{
  const marker="never-log-malformed-value-823649";
  const changed=sync.replace('GA4_SYNC_ENABLED = "0"',"GA4_SYNC_ENABLED = "+marker);
  assert.notEqual(changed,sync);
  assert.throws(()=>checkResidualInventory({sources:{[syncPath]:changed}}),
    error=>/invalid vars TOML value \(redacted\)/.test(error.message) &&
      !error.message.includes(marker));
});

test("T57: valid vars values remain outside the resource inventory",()=>{
  const changed=web.replace('NEXT_PUBLIC_SITE_NAME = "FlameNode"',
    'NEXT_PUBLIC_SITE_NAME = "Renamed for test"');
  assert.notEqual(changed,web);
  const r=checkResidualInventory({sources:{"wrangler.toml":changed}});
  assert.deepEqual(r.missing,[]);
  assert.deepEqual(r.stale,[]);
  assert.equal(r.declaredCount,51);
});

test("T58: valid vars trailing comments and escaped TOML strings still parse",()=>{
  const changed=sync.replace('GA4_SYNC_ENABLED = "0"',
    'GA4_SYNC_ENABLED = "0" # local setting');
  assert.notEqual(changed,sync);
  const r=checkResidualInventory({sources:{[syncPath]:changed}});
  assert.deepEqual(r.missing,[]);
  assert.deepEqual(r.stale,[]);
});

test("T59: leading-zero TOML Queue integers never normalize to the audited value",()=>{
  for(const invalid of ["01","-01"]) {
    const changed=fast.replace("max_concurrency = 1","max_concurrency = "+invalid);
    assert.notEqual(changed,fast);
    assert.throws(()=>checkResidualInventory({sources:{[fastPath]:changed}}),
      error=>/unsupported TOML value \(redacted\)/.test(error.message));
  }
  const vars=sync.replace('GA4_SYNC_ENABLED = "0"',"GA4_SYNC_ENABLED = 01");
  assert.notEqual(vars,sync);
  assert.throws(()=>extractConfigRows(vars,syncPath),/invalid vars TOML value \(redacted\)/);
});

test("T60: JSON-only slash escapes are invalid in TOML values",()=>{
  const invalid='GA4_SYNC_ENABLED = "bad\\/escape"';
  const changed=sync.replace('GA4_SYNC_ENABLED = "0"',invalid);
  assert.notEqual(changed,sync);
  assert.throws(()=>checkResidualInventory({sources:{[syncPath]:changed}}),
    error=>/invalid vars TOML value \(redacted\)/.test(error.message) &&
      !error.message.includes("bad"));
  const queue=fast.match(/^queue = "[^"]+"$/m)?.[0];
  assert.ok(queue);
  const changedQueue=fast.replace(queue,'queue = "bad\\/escape"');
  assert.throws(()=>extractConfigRows(changedQueue,fastPath),/invalid TOML quoted string/);
});

test("T61: legitimate TOML basic escapes parse while invalid Unicode is rejected",()=>{
  const valid='GA4_SYNC_ENABLED = "tab\\t unicode\\u00e9 emoji\\U0001F600 backslash\\\\"';
  const changed=sync.replace('GA4_SYNC_ENABLED = "0"',valid);
  assert.notEqual(changed,sync);
  const result=checkResidualInventory({sources:{[syncPath]:changed}});
  assert.deepEqual(result.missing,[]);
  assert.deepEqual(result.stale,[]);
  assert.equal(result.declaredCount,51);
  for(const invalid of ["\\uD800","\\U00110000","\\x41"]) {
    const source=sync.replace('GA4_SYNC_ENABLED = "0"',
      'GA4_SYNC_ENABLED = "'+invalid+'"');
    assert.throws(()=>extractConfigRows(source,syncPath),
      /invalid vars TOML value \(redacted\)/);
  }
});

test("T62: changing or removing root workers_dev requires route-exposure review",()=>{
  const flag="workers_dev = true";
  assert.ok(web.includes(flag));
  for(const changed of [web.replace(flag,"workers_dev = false"),web.replace(flag,"")]){
    assert.notEqual(changed,web);
    assert.throws(()=>checkResidualInventory({sources:{"wrangler.toml":changed}}),
      /expected root workers_dev = true \(review required\)/);
  }
});

test("T63: adding workers_dev to a background Worker requires review",()=>{
  const changed=fast.replace("minify = true","minify = true\nworkers_dev = false");
  assert.notEqual(changed,fast);
  assert.throws(()=>checkResidualInventory({sources:{[fastPath]:changed}}),
    /unexpected background workers_dev \(review required\)/);
});

test("T64: invalid observability TOML is rejected and its contents redacted",()=>{
  const marker="never-show-observability-value-456";
  for(const [path,source] of [["wrangler.toml",web],[fastPath,fast],[contentPath,content],[syncPath,sync]]) {
    const changed=source.replace("[observability]\nenabled = true",
      "[observability]\nenabled = "+marker);
    assert.notEqual(changed,source);
    assert.throws(()=>extractConfigRows(changed,path),
      error=>/unsupported TOML value \(redacted\)/.test(error.message)&&
        !error.message.includes(marker));
  }
});

test("T65: invalid placement TOML is rejected, not silently ignored",()=>{
  const marker="unquoted-unreviewed-placement";
  const changed=web.replace('mode = "smart"',"mode = "+marker);
  assert.notEqual(changed,web);
  assert.throws(()=>extractConfigRows(changed,"wrangler.toml"),
    error=>/unsupported TOML value \(redacted\)/.test(error.message)&&
      !error.message.includes(marker));
});

test("T66: unreviewed observability/placement fields fail closed",()=>{
  const obs=web.replace("enabled = true","enabled = true\nlogs = true");
  const placement=web.replace('mode = "smart"','mode = "smart"\nregion = "EU"');
  assert.throws(()=>extractConfigRows(obs,"wrangler.toml"),
    /unreviewed observability key logs/);
  assert.throws(()=>extractConfigRows(placement,"wrangler.toml"),
    /unreviewed placement key region/);
});

test("T67: tracked observability and placement semantics cannot silently drift",()=>{
  const baseline=checkResidualInventory();
  assert.equal(baseline.declaredCount,51);
  assert.deepEqual(baseline.missing,[]);
  assert.deepEqual(baseline.stale,[]);
  const obsOff=web.replace("enabled = true","enabled = false");
  const placementChanged=web.replace('mode = "smart"','mode = "off"');
  const withoutObservability=fast.replace("[observability]\nenabled = true\n","");
  const withoutPlacement=web.replace('[placement]\nmode = "smart"\n',"");
  const background=fast.replace("[observability]\nenabled = true",
    '[observability]\nenabled = true\n[placement]\nmode = "smart"');
  assert.throws(()=>extractConfigRows(obsOff,"wrangler.toml"),
    /unexpected or disabled observability section/);
  assert.throws(()=>extractConfigRows(placementChanged,"wrangler.toml"),
    /unexpected placement.mode/);
  assert.throws(()=>extractConfigRows(withoutObservability,fastPath),
    /missing or unexpected \[observability\] section/);
  assert.throws(()=>extractConfigRows(withoutPlacement,"wrangler.toml"),
    /missing \[placement\] section/);
  assert.throws(()=>extractConfigRows(background,fastPath),
    /unexpected placement.mode/);
});

test("T68: damaged inventory rows cannot disappear when pipe delimiters are lost",()=>{
  const row=docs.split("\n").find(line=>line.includes("| worker.main |"));
  assert.ok(row?.startsWith("| ")&&row.endsWith(" |"));
  const mutations=[
    row.slice(2),        // missing initial pipe
    row.slice(0,-2),     // missing final pipe
    row.replaceAll("|",""), // a pipe-free record within the inventory table
  ];
  for(const [index,broken] of mutations.entries()) {
    assert.notEqual(broken,row);
    assert.throws(()=>readInventoryRows(docs.replace(row,broken)),
      /invalid inventory row .*missing table boundary/, "mutation "+index);
  }
});

test("T69: inventory table count marker is required to delimit audited rows",()=>{
  assert.equal(readInventoryRows(docs).length,51);
  assert.throws(()=>readInventoryRows(docs.replace(
    "**Counts (tracked source only):**","**Unverified counts:**")),
    /inventory table boundaries missing/);
  const first="## 1. Tracked code-side inventory";
  const second="## 2. Production traffic and usage observation — MIG-0901 only";
  for(const [name,changed] of [
    ["missing first",docs.replace(first,"## 1. Other section")],
    ["inline first",docs.replace(first,"See "+first)],
    ["suffixed first",docs.replace(first,first+" (draft)")],
    ["duplicate first",docs+"\n"+first+"\n"],
    ["indented duplicate first",docs+"\n  "+first+"\n"],
    ["missing second",docs.replace(second,"## Production observations")],
    ["duplicate second",docs+"\n"+second+"\n"],
    ["out of order",second+"\n"+docs.replace(second,"## Production observations")],
  ]) {
    assert.throws(()=>readInventoryRows(changed),
      /inventory sections 1 and 2 required exactly once in order/,name);
  }
  // CRLF and normal Markdown heading whitespace do not change the records.
  const padded=docs.replace(first,"  "+first+"  ").replace(second,second+"  ");
  assert.deepEqual(readInventoryRows(padded),readInventoryRows(docs));
  assert.deepEqual(readInventoryRows(padded.replaceAll("\n","\r\n")),readInventoryRows(docs));
});

test("T70: duplicate or early count markers cannot hide a damaged row",()=>{
  const marker="**Counts (tracked source only):**";
  const row=docs.split("\n").find(line=>line.includes("| worker.main |"));
  const broken=row.replaceAll("|","");
  // early marker: a second marker placed before the damaged row
  assert.throws(()=>readInventoryRows(docs.replace(row,marker+" early\n"+broken)),
    /count marker must be unique/);
  // duplicate marker directly after the real one
  assert.throws(()=>readInventoryRows(docs.replace(marker,marker+" x\n\n"+marker)),
    /count marker must be unique/);
  // broken row between an early marker and the real marker
  assert.throws(()=>readInventoryRows(docs.replace(row,row+"\n"+marker+" early\n"+broken)),
    /count marker must be unique/);
  const header=docs.split("\n").find(line=>line.startsWith("| Config | Kind |"));
  const countLine=docs.split("\n").find(line=>line.startsWith(marker));
  assert.ok(header&&countLine);
  // A marker before the header is not a second valid boundary.
  assert.throws(()=>readInventoryRows(docs.replace(header,marker+" early\n"+header)),
    /count marker must be unique/);
  assert.throws(()=>readInventoryRows(docs.replace(countLine,"").replace(header,countLine+"\n"+header)),
    /inventory table boundaries missing/);
  // The complete tracked section reserves the count marker, even after
  // headings. An unrelated subsection must not hide declaration-shaped rows.
  const proposal="### U03 — DEV_ONLY `/dev/ui-surfaces`: decision options, not a cutover";
  assert.ok(docs.includes(proposal));
  assert.throws(()=>readInventoryRows(docs.replace(countLine,
    countLine+"\n\n### Unreviewed subsection\n"+broken+"\n"+countLine)),
    /count marker must be unique/);
  assert.throws(()=>readInventoryRows(docs.replace(proposal,
    "### Unreviewed subsection\n"+row+"\n"+proposal)),
    /unexpected inventory subsection/);
  assert.throws(()=>readInventoryRows(docs.replace(proposal,proposal+"\n"+countLine)),
    /count marker must be unique/);
  // Moving a genuine row out of the table must not be accepted merely
  // because the source/ledger signatures still match.
  for(const tail of [row,row+" trailing non-table text"]) {
    const moved=docs.replace(row+"\n","").replace(countLine,countLine+"\n"+tail);
    assert.notEqual(moved,docs);
    assert.throws(()=>readInventoryRows(moved),/inventory row after count marker/);
  }
});


test("T71: prototype-named TOML vars are ordinary keys and duplicates fail closed",()=>{
  for(const [path,source] of [["wrangler.toml",web],[sitePath,site],[apiPath,api],[appPath,app],[opsPath,ops],[fastPath,fast],[contentPath,content],[syncPath,sync]]) {
    const addVars=(lines)=>source.includes("\n[vars]\n")
      ? source.replace("\n[vars]\n","\n[vars]\n"+lines+"\n")
      : source+"\n[vars]\n"+lines+"\n";
    for(const key of ["__proto__","constructor","toString","hasOwnProperty","__defineGetter__"]) {
      const single=addVars(key+' = "redacted-example-a"');
      assert.deepEqual(extractConfigRows(single,path),extractConfigRows(source,path));
      const duplicate=addVars(key+' = "redacted-example-a"\n'+key+' = "redacted-example-b"');
      assert.throws(()=>extractConfigRows(duplicate,path),
        error=>error.message.includes("duplicate vars key "+key)&&!error.message.includes("redacted-example"));
    }
  }
});

test("T72: prototype-named vars participate in Worker Env binding collision checks",()=>{
  for(const [path,source] of [["wrangler.toml",web],[sitePath,site],[apiPath,api],[fastPath,fast],[contentPath,content],[syncPath,sync]]) {
    for(const key of ["__proto__","constructor","toString","hasOwnProperty","__defineGetter__"]) {
      const extra='\n[[r2_buckets]]\nbinding = "'+key+'"\nbucket_name = "audit-test-bucket"\n';
      const bindingOnly=source+extra;
      assert.ok(extractConfigRows(bindingOnly,path).some(row=>row.kind==="r2.binding"&&row.setting===key));
      const collision=source.includes("\n[vars]\n")
        ? source.replace("\n[vars]\n","\n[vars]\n"+key+' = "redacted-example-secret"\n')+extra
        : source+"\n[vars]\n"+key+' = "redacted-example-secret"\n'+extra;
      assert.throws(()=>extractConfigRows(collision,path),
        error=>error.message.includes("binding name collision "+key+" (vars and r2.binding)")&&
          !error.message.includes("redacted-example"));
    }
  }
});


test("T73: tracked Cron design budget cannot be bypassed by matching ledger edits",()=>{
  const baseRows=readInventoryRows(docs);
  assert.equal(baseRows.filter(row=>row.kind==="cron").length,3);
  // 7,52 is one expression; equal expressions on different Workers count twice.
  const sourceByPath={[fastPath]:fast,[contentPath]:content,[syncPath]:sync};
  const append=(markdown,path,expression)=>markdown.replace("**Counts (tracked source only):**",
    "| "+path+" | cron | triggers.crons | "+expression+" | test owner | test retirement |\n\n**Counts (tracked source only):**");
  const withCron=(source,expression)=>source.replace(/(crons\s*=\s*\[[^\n]*)(\])/,(_,start,end)=>start+", "+JSON.stringify(expression)+end);
  let ledger=docs;
  for(const [path,expression] of [[fastPath,"7,52 * * * *"],[contentPath,"45 * * * *"]]) {
    const changed=withCron(sourceByPath[path],expression);
    assert.notEqual(changed,sourceByPath[path]);
    sourceByPath[path]=changed;
    ledger=append(ledger,path,expression);
  }
  const five=checkResidualInventory({sources:sourceByPath,markdown:ledger});
  assert.deepEqual(five.missing,[]);
  assert.deepEqual(five.stale,[]);
  assert.equal(five.declaredCount,53);
  assert.equal(readInventoryRows(ledger).filter(row=>row.kind==="cron").length,5);
  const six={...sourceByPath,[syncPath]:withCron(sync,"59 * * * *")};
  const ledgerSix=append(ledger,syncPath,"59 * * * *");
  assert.equal(readInventoryRows(ledgerSix).filter(row=>row.kind==="cron").length,6);
  assert.throws(()=>checkResidualInventory({sources:six,markdown:ledgerSix}),
    /tracked Cron expression budget exceeded: 6 > 5/);
  // An undocumented sixth expression cannot pass either.
  assert.throws(()=>checkResidualInventory({sources:six,markdown:ledger}),
    /tracked Cron expression budget exceeded: 6 > 5/);
});

test("T74: two tracked templates cannot deploy the same named Worker even with matching inventory",()=>{
  for(const [path,source,name] of [[fastPath,fast,"flamenode-fast-jobs"],
    [contentPath,content,"flamenode-content-jobs"],[syncPath,sync,"flamenode-sync-jobs"],
    [sitePath,site,"flamenode-public-gateway"],[apiPath,api,"flamenode-hono-api"],
    [appPath,app,"flamenode-personal"],[opsPath,ops,"flamenode-ops"]]) {
    const changed=source.replace('name = "'+name+'"','name = "flamenode-web"');
    assert.notEqual(changed,source);
    const row=docs.split("\n").find(line=>line.includes(path)&&line.includes("| worker.name |"));
    assert.ok(row);
    const ledger=docs.replace(row,row.replace(name,"flamenode-web"));
    assert.notEqual(ledger,docs);
    assert.throws(()=>checkResidualInventory({sources:{[path]:changed},markdown:ledger}),
      /duplicate Worker deployment name/);
  }
});


test("T75: apps configs are scanned, U07 probe is allowlisted, and dependency trees are skipped",()=>{
  const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-apps-"));
  try {
    const probe=resolve(temp,"apps/site/scripts/queue-cpu-probe");
    mkdirSync(probe,{recursive:true});
    writeFileSync(resolve(probe,"wrangler.jsonc"),'{"name":"local-u07-probe"}');
    if(process.platform!=="win32") {
      const nodeModules=resolve(temp,"apps/site/node_modules");
      const external=resolve(temp,"external-node-modules");
      mkdirSync(external,{recursive:true});
      writeFileSync(resolve(external,"wrangler.toml"),'name = "package-fixture"\n');
      symlinkSync(external,nodeModules,"dir");
    }
    assert.deepEqual(findUntrackedWorkerConfigs(temp),[]);
    const extra=resolve(temp,"apps/experimental");
    mkdirSync(extra,{recursive:true});
    writeFileSync(resolve(extra,"wrangler.toml"),'name = "experimental"\nmain = "index.ts"\n');
    assert.deepEqual(findUntrackedWorkerConfigs(temp),["apps/experimental/wrangler.toml"]);
    // A directory at any config-shaped path is invalid even if its path
    // is tracked or allowlisted. Do not recurse into that directory.
    const paths=["apps/experimental/wrangler.toml","apps/site/wrangler.toml",
      "apps/site/scripts/queue-cpu-probe/wrangler.jsonc","workers/extra/wrangler.json"];
    for(const name of paths) {
      rmSync(resolve(temp,name),{recursive:true,force:true});
      mkdirSync(resolve(temp,name),{recursive:true});
      writeFileSync(resolve(temp,name,"wrangler.toml"),'name = "nested"\n');
    }
    assert.deepEqual(findUntrackedWorkerConfigs(temp),[...paths].sort());
    rmSync(resolve(temp,"workers"),{recursive:true,force:true});
    writeFileSync(resolve(temp,"workers"),"not a config namespace");
    assert.deepEqual(findUntrackedWorkerConfigs(temp),[...paths.slice(0,3),"workers"].sort());
  } finally {
    rmSync(temp,{recursive:true,force:true});
  }
});

test("T75b: case-aliased Wrangler config names and scan roots require review",()=>{
  const fixtures=[
    ["Wrangler.toml","Wrangler.toml"],
    ["WRANGLER.JSON","WRANGLER.JSON"],
    ["wrangler.JSONC","wrangler.JSONC"],
    ["Apps/site/wrangler.toml","Apps"],
    ["WORKERS/fast-jobs/wrangler.toml","WORKERS"],
    ["apps/site/WRANGLER.TOML","apps/site/WRANGLER.TOML"],
    ["apps/ops/Wrangler.Json","apps/ops/Wrangler.Json"],
    ["workers/fast-jobs/wrangler.JSONC","workers/fast-jobs/wrangler.JSONC"],
    ["apps/Site/wrangler.toml","apps/Site/wrangler.toml"],
    ["apps/site/scripts/queue-cpu-probe/WRANGLER.JSONC","apps/site/scripts/queue-cpu-probe/WRANGLER.JSONC"],
  ];
  // Use fresh directories per case: both spellings need not be able to
  // coexist on the host filesystem for a lookalike to require review.
  for(const [name,expected] of fixtures) {
    const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-casing-"));
    try {
      const file=resolve(temp,name);
      mkdirSync(dirname(file),{recursive:true});
      writeFileSync(file,'name = "synthetic"\n');
      assert.deepEqual(findUntrackedWorkerConfigs(temp),[expected],name);
    } finally {rmSync(temp,{recursive:true,force:true});}
  }
  const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-casing-controls-"));
  try {
    const names=["wrangler.toml","apps/site/wrangler.toml","workers/fast-jobs/wrangler.toml",
      "apps/site/scripts/queue-cpu-probe/wrangler.jsonc",
      "apps/site/node_modules/example/WRANGLER.JSON","workers/fast-jobs/dist/Wrangler.toml",
      "apps/site/wrangler.toml.example","workers/fast-jobs/not-wrangler.json"];
    for(const name of names) {
      const file=resolve(temp,name);
      mkdirSync(dirname(file),{recursive:true});
      writeFileSync(file,"fixture");
    }
    assert.deepEqual(findUntrackedWorkerConfigs(temp),[]);
    // Config-shaped directories are rejected even when an alias has
    // no regular file or contents to examine.
    const dir=resolve(temp,"apps/ops/WRANGLER.JSONC");
    mkdirSync(dir,{recursive:true});
    writeFileSync(resolve(dir,"wrangler.toml"),"fixture");
    assert.deepEqual(findUntrackedWorkerConfigs(temp),["apps/ops/WRANGLER.JSONC"]);
  } finally {rmSync(temp,{recursive:true,force:true});}
});

test("T76: a symlinked apps root is rejected without traversing an external directory",
  {skip:process.platform==="win32"},()=>{
    const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-apps-root-"));
    try {
      const external=resolve(temp,"external-apps");
      mkdirSync(external,{recursive:true});
      writeFileSync(resolve(external,"wrangler.toml"),'name = "unexpected"\n');
      symlinkSync(external,resolve(temp,"apps"),"dir");
      assert.deepEqual(findUntrackedWorkerConfigs(temp),["apps"]);
    } finally {
      rmSync(temp,{recursive:true,force:true});
    }
  });

test("T77: gateway Worker-first and static-only SPA fallback settings are pinned",()=>{
  const gatewayWorkerFirst=site.replace("run_worker_first = true","run_worker_first = false");
  assert.notEqual(gatewayWorkerFirst,site);
  assert.throws(()=>extractConfigRows(gatewayWorkerFirst,sitePath),
    /unexpected assets.run_worker_first/);
  const gatewayFallback=site.replace('not_found_handling = "404-page"',
    'not_found_handling = "single-page-application"');
  assert.throws(()=>extractConfigRows(gatewayFallback,sitePath),
    /unexpected assets.not_found_handling/);
  const personalWorkerFirst=app.replace("run_worker_first = false","run_worker_first = true");
  assert.throws(()=>extractConfigRows(personalWorkerFirst,appPath),
    /unexpected assets.run_worker_first/);
  const personalFallback=app.replace('not_found_handling = "single-page-application"',
    'not_found_handling = "404-page"');
  assert.throws(()=>extractConfigRows(personalFallback,appPath),
    /unexpected assets.not_found_handling/);

  // TOML permits only ASCII space and horizontal tab as grammar whitespace.
  for(const [path,source] of [[appPath,app],[opsPath,ops]]) {
    const baseline=extractConfigRows(source,path);
    for(const changed of [
      source.replace("workers_dev = false","workers_dev\u00a0=\u00a0false"),
      source.replace('", "global_fetch_strictly_public"','",\u00a0"global_fetch_strictly_public"'),
      source.replace("workers_dev = false","\u000bworkers_dev = false"),
      source.replace("[assets]","[assets]\u00a0")
    ]) {
      assert.notEqual(changed,source,path);
      assert.throws(()=>extractConfigRows(changed,path),/invalid TOML whitespace \(value redacted\)/,path);
    }
    for(const changed of [
      source.replace("workers_dev = false","workers_dev\t=\tfalse"),
      source.replace('", "global_fetch_strictly_public"','",\t"global_fetch_strictly_public"'),
      source.replaceAll("\n","\r\n"),
      source+'\n[vars]\nINERT_TEXT = "inside\u00a0string"\n',
      source+'\n# comment\u00a0text\n',
      source.replace("[assets]","[assets]\t# comment\u00a0text")
    ]) {
      assert.notEqual(changed,source,path);
      assert.deepEqual(extractConfigRows(changed,path),baseline,path);
    }
  }
});


test("T77b: invalid comment code units and malformed UTF-8 cannot pass the source inventory",()=>{
  const allSources={"wrangler.toml":web,[sitePath]:site,[apiPath]:api,[appPath]:app,[opsPath]:ops,
    [fastPath]:fast,[contentPath]:content,[syncPath]:sync};
  const secret="never-print-comment-fixture";
  for(const [path,source] of Object.entries(allSources)) {
    const baseline=extractConfigRows(source,path);
    for(const cp of [...Array.from({length:9},(_,i)=>i),
      ...Array.from({length:22},(_,i)=>i+10).filter(n=>n!==10),127]) {
      for(const changed of [
        source+"\n# "+secret+String.fromCharCode(cp)+"x\n",
        "# "+secret+String.fromCharCode(cp)+"x\n"+source
      ]) {
        assert.throws(()=>extractConfigRows(changed,path),
          error=>error.message.includes("invalid TOML comment character")&&!error.message.includes(secret));
      }
    }
    for(const surrogate of ["\ud800","\udfff"]) {
      for(const suffix of ["\n# "+surrogate+"\n","\n# x"+surrogate+"x\n"]) {
        assert.throws(()=>extractConfigRows(source+suffix,path),/invalid TOML Unicode source/);
      }
    }
    assert.deepEqual(extractConfigRows(source+"\n# valid\t日本語😀\ufffd\n",path),baseline);
    assert.deepEqual(extractConfigRows(source.replaceAll("\n","\r\n"),path),baseline);
  }
  const temp=mkdtempSync(resolve(tmpdir(),"flamenode-inventory-utf8-"));
  try {
    // Supply other sources unchanged; read just one actual file through
    // the production loader. No temporary config is a deployable Worker.
    for(const [file,source] of Object.entries(allSources)) {
      const target=resolve(temp,file);
      mkdirSync(dirname(target),{recursive:true});
      const remaining={...allSources};
      delete remaining[file];
      for(const tail of [
        [0x80],[0xc0,0xaf],[0xed,0xa0,0x80],[0xf4,0x90,0x80,0x80],[0xe3,0x81]
      ]) {
        writeFileSync(target,Buffer.concat([Buffer.from(source+"\n# "+secret),Buffer.from(tail)]));
        assert.throws(()=>checkResidualInventory({root:temp,markdown:docs,sources:remaining}),
          error=>error.message.includes(file+": invalid TOML UTF-8")&&!error.message.includes(secret));
      }
      writeFileSync(target,source+"\n# valid\t日本語😀\ufffd\n");
      const result=checkResidualInventory({root:temp,markdown:docs,sources:remaining});
      assert.deepEqual(result.missing,[]);
      assert.deepEqual(result.stale,[]);
      assert.equal(result.declaredCount,51);
    }
    // The Markdown owner/retirement cells carry unresolved disposition
    // markers; permissive UTF-8 decoding can lose one without row drift.
    const inventoryFile="docs/migration/RESIDUAL_INVENTORY.md";
    const inventoryTarget=resolve(temp,inventoryFile);
    mkdirSync(dirname(inventoryTarget),{recursive:true});
    const marker="future owner 未定";
    const markerIndex=docs.indexOf(marker);
    assert.ok(markerIndex>=0);
    assert.equal(docs.lastIndexOf(marker),markerIndex);
    const byteOffset=Buffer.byteLength(docs.slice(0,markerIndex)+"future owner ");
    const original=Buffer.from(docs);
    assert.equal(original.subarray(byteOffset,byteOffset+6).toString("utf8"),"未定");
    for(const offset of [1,4]) {
      const damaged=Buffer.from(original);
      damaged[byteOffset+offset]=0xff;
      writeFileSync(inventoryTarget,damaged);
      assert.throws(()=>checkResidualInventory({root:temp,sources:allSources}),
        error=>error.message===inventoryFile+": invalid Markdown UTF-8 (value redacted)");
    }
    // A literal, valid U+FFFD and supplementary Unicode are not malformed
    // UTF-8. Preserve the unresolved marker and allow valid document bytes.
    for(const valid of [docs,docs.replace(marker,"future owner 日本語😀\ufffd 未定")]) {
      writeFileSync(inventoryTarget,valid);
      const result=checkResidualInventory({root:temp,sources:allSources});
      assert.equal(result.declaredCount,51);
      assert.equal(result.documentedCount,51);
      assert.equal(result.unknown.length,31);
      assert.deepEqual(result.missing,[]);
      assert.deepEqual(result.stale,[]);
      assert.equal(hasBlockingInventoryDrift(result),false);
    }
  } finally {rmSync(temp,{recursive:true,force:true});}
});

test("T78: app template Worker exposure, migration paths and static-only shape fail closed",()=>{
  const exposed=site.replace("workers_dev = false","workers_dev = true");
  assert.throws(()=>extractConfigRows(exposed,sitePath),
    /expected app-template workers_dev = false/);
  const wrongMigrations=api.replace('migrations_dir = "../../migrations"',
    'migrations_dir = "migrations"');
  assert.throws(()=>extractConfigRows(wrongMigrations,apiPath),
    /unexpected D1 migrations_dir/);
  const personalMain=app.replace('name = "flamenode-personal"',
    'name = "flamenode-personal"\nmain = "./index.ts"');
  assert.throws(()=>extractConfigRows(personalMain,appPath),
    /expected one worker name and 0 main declarations/);
  const personalBinding=app.replace('directory = "./dist"',
    'directory = "./dist"\nbinding = "ASSETS"');
  assert.throws(()=>extractConfigRows(personalBinding,appPath),
    /static-only assets must not declare a binding/);
});

test("T79: the target gateway's CURRENT Auth.js service remains a retirement dependency",()=>{
  const result=checkResidualInventory();
  const dependencies=result.unknown.filter(row=>
    row.config===sitePath && row.kind==="service.binding" &&
    row.setting==="AUTH_ORIGIN" && row.value==="flamenode-web");
  assert.equal(dependencies.length,1);
  for(const gate of ["MIG-0805","MIG-0901","MIG-0904"])
    assert.ok(dependencies[0].retirement.includes(gate),gate);
});

test("T80: executable Worker minify settings cannot silently drift",()=>{
  const executable=[["wrangler.toml",web],[sitePath,site],[apiPath,api],
    [fastPath,fast],[contentPath,content],[syncPath,sync]];
  for(const [path,source] of executable) {
    const rows=extractConfigRows(source,path);
    for(const replacement of ["minify = false","", "# minify = true",'minify = "true"',"minify = 1"]) {
      const changed=source.replace("minify = true",replacement);
      assert.notEqual(changed,source,path);
      assert.throws(()=>extractConfigRows(changed,path),/expected minify = true/,path);
    }
    assert.deepEqual(extractConfigRows(source.replace("minify = true","minify = true # size guard"),path),rows);
  }
  for(const [path,source] of [[appPath,app],[opsPath,ops]]) {
    for(const setting of ["true","false",'"true"',"1"]) {
      const changed=source.replace("workers_dev = false","workers_dev = false\nminify = "+setting);
      assert.notEqual(changed,source,path);
      assert.throws(()=>extractConfigRows(changed,path),/unexpected static-only minify/,path);
    }
  }
});

test("T81: the same Queue cannot have two tracked consumer Workers even with matching inventory",()=>{
  const existing=readInventoryRows(docs).filter(row=>row.kind==="queue.consumer");
  assert.equal(existing.length,3);
  assert.equal(new Set(existing.map(row=>row.setting)).size,3);
  const configs=[[fastPath,fast],[contentPath,content],[syncPath,sync]];
  const baseline=checkResidualInventory();
  assert.deepEqual(baseline.missing,[]);
  assert.deepEqual(baseline.stale,[]);
  // Multiple existing producers for one Queue are intentional.
  assert.equal(readInventoryRows(docs).filter(row=>row.kind==="queue.producer"&&
    row.value==="flamenode-static-rebuild-wake").length,3);
  for(const [ownerPath,ownerSource] of configs) {
    const row=existing.find(item=>item.config===ownerPath);
    assert.ok(row);
    const stanza=ownerSource.match(/\[\[queues\.consumers\]\][\s\S]*?(?=\n\[|$)/)?.[0];
    assert.ok(stanza);
    const documentedLine=docs.split("\n").find(line=>line.includes(ownerPath)&&
      line.includes("| queue.consumer |"));
    assert.ok(documentedLine);
    for(const [otherPath,otherSource] of configs) {
      if(otherPath===ownerPath) continue;
      const changed=otherSource+"\n"+stanza.trim()+"\n";
      const ledger=docs.replace("**Counts (tracked source only):**",
        documentedLine.replace(ownerPath,otherPath)+"\n\n**Counts (tracked source only):**");
      assert.equal(readInventoryRows(ledger).filter(item=>item.kind==="queue.consumer"&&
        item.setting===row.setting).length,2);
      assert.throws(()=>checkResidualInventory({sources:{[otherPath]:changed},markdown:ledger}),
        error=>error.message.includes("duplicate Queue consumer across tracked templates")&&
          error.message.includes(row.setting)&&error.message.includes(ownerPath)&&
          error.message.includes(otherPath));
    }
  }
});

test("T82: static-only SPA templates cannot acquire runtime resources by inventory edits",()=>{
  const declarations=[
    ["d1_databases",'[[d1_databases]]\nbinding = "AUDIT_TEST"\ndatabase_name = "audit-test"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\n'],
    ["r2_buckets",'[[r2_buckets]]\nbinding = "AUDIT_TEST"\nbucket_name = "audit-test"\n'],
    ["kv_namespaces",'[[kv_namespaces]]\nbinding = "AUDIT_TEST"\nid = "00000000000000000000000000000000"\n'],
    ["services",'[[services]]\nbinding = "AUDIT_TEST"\nservice = "audit-test"\n'],
    ["queues.producers",'[[queues.producers]]\nbinding = "AUDIT_TEST"\nqueue = "audit-test"\n'],
    ["queues.consumers",'[[queues.consumers]]\nqueue = "audit-test"\ndead_letter_queue = "audit-test-dlq"\nmax_batch_size = 1\nmax_batch_timeout = 1\nmax_retries = 1\nretry_delay = 1\nmax_concurrency = 1\n'],
    ["triggers",'[triggers]\ncrons = ["0 0 * * *"]\n'],
    ["triggers",'[triggers]\ncrons = []\n']
  ];
  for(const [path,source] of [[appPath,app],[opsPath,ops]]) {
    const baseline=extractConfigRows(source,path);
    assert.deepEqual(baseline.map(row=>row.kind),["worker.name"]);
    for(const [section,declaration] of declarations) {
      assert.throws(()=>extractConfigRows(source+"\n"+declaration,path),
        error=>error.message.includes("static-only template cannot declare runtime section "+section));
    }
    // Inert vars remain outside the inventory and retain existing validation.
    assert.deepEqual(extractConfigRows(source+'\n[vars]\nAUDIT_TEST = "fixture"\n',path),baseline);
  }
});


test("T83: source-derived legacy service dependencies cannot be resolved by ledger text alone",()=>{
  const baseline=checkResidualInventory();
  const rootName="flamenode-web";
  const match=row=>row.config===sitePath&&row.kind==="service.binding"&&row.setting==="AUTH_ORIGIN";
  const originalLine=docs.split("\n").find(line=>line.includes(sitePath)&&line.includes("| service.binding |")&&line.includes("AUTH_ORIGIN"));
  assert.ok(originalLine);
  assert.deepEqual(baseline.legacyServiceDependencies.map(r=>[r.config,r.setting,r.value]),[[sitePath,"AUTH_ORIGIN",rootName]]);
  assert.equal(baseline.unknown.filter(match).length,1);
  // The root self-reference is not a cross-Worker dependency; its own
  // retirement remains separately gated by MIG-0904.
  assert.ok(!baseline.legacyServiceDependencies.some(r=>r.config==="wrangler.toml"));
  const cells=originalLine.split("|");
  for(const retirement of ["対象外（TARGET template）","MIG-0904 DONE","retired","verified"]) {
    const modified=[...cells];
    modified[5]=" target owner ";
    modified[6]=" "+retirement+" ";
    const changed=docs.replace(originalLine,modified.join("|"));
    const result=checkResidualInventory({markdown:changed});
    assert.deepEqual(result.missing,[]);
    assert.deepEqual(result.stale,[]);
    assert.equal(result.unknown.filter(match).length,1,retirement);
    assert.deepEqual(result.legacyServiceDependencies,baseline.legacyServiceDependencies);
  }
  const undocumented=checkResidualInventory({markdown:docs.replace(originalLine,"")});
  assert.equal(undocumented.missing.filter(match).length,1);
  assert.deepEqual(undocumented.legacyServiceDependencies,baseline.legacyServiceDependencies);
  // The rule covers new direct references from any runtime-bearing target,
  // not just the current gateway's binding name.
  for(const [path,source] of [[apiPath,api],[fastPath,fast],[contentPath,content],[syncPath,sync]]) {
    const changed=source+'\n[[services]]\nbinding = "LEGACY_TEST"\nservice = "flamenode-web"\n';
    const line="| "+path+" | service.binding | LEGACY_TEST | flamenode-web | target | retired |";
    const ledger=docs.replace("**Counts (tracked source only):**",line+"\n\n**Counts (tracked source only):**");
    const result=checkResidualInventory({sources:{[path]:changed},markdown:ledger});
    assert.deepEqual(result.missing,[]);
    assert.deepEqual(result.stale,[]);
    assert.equal(result.legacyServiceDependencies.length,2);
    assert.equal(result.unknown.filter(r=>r.config===path&&r.setting==="LEGACY_TEST").length,1);
    const missing=checkResidualInventory({sources:{[path]:changed}});
    assert.equal(missing.missing.filter(r=>r.config===path&&r.setting==="LEGACY_TEST").length,1);
    assert.equal(missing.legacyServiceDependencies.length,2);
  }
  // A source rename alone must not erase the historical service dependency.
  const renamed=web.replace('name = "flamenode-web"','name = "legacy-renamed"');
  const currentRootLine=docs.split("\n").find(line=>line.includes("wrangler.toml")&&line.includes("| worker.name |")&&line.includes("flamenode-web"));
  const renamedLedger=docs.replace(currentRootLine,currentRootLine.replace(rootName,"legacy-renamed"));
  const historical=checkResidualInventory({sources:{"wrangler.toml":renamed},markdown:renamedLedger});
  assert.deepEqual(historical.missing,[]);
  assert.deepEqual(historical.stale,[]);
  assert.equal(historical.legacyServiceDependencies.length,1);
  const another=api+'\n[[services]]\nbinding = "RENAMED_LEGACY_TEST"\nservice = "legacy-renamed"\n';
  const both=checkResidualInventory({sources:{"wrangler.toml":renamed,[apiPath]:another},markdown:renamedLedger});
  assert.equal(both.legacyServiceDependencies.length,2);
  assert.ok(both.missing.some(r=>r.setting==="RENAMED_LEGACY_TEST"));
  // Retargeting a declaration to a nonlegacy service removes this specific
  // source finding, but says nothing about deployed traffic or approval.
  const retargeted=site.replace('service = "flamenode-web"','service = "flamenode-hono-api"');
  assert.notEqual(retargeted,site);
  const retargetedLine=[...cells];
  retargetedLine[4]=" flamenode-hono-api ";
  retargetedLine[5]=" target ";
  retargetedLine[6]=" target template ";
  const retargetedResult=checkResidualInventory({sources:{[sitePath]:retargeted},
    markdown:docs.replace(originalLine,retargetedLine.join("|"))});
  assert.deepEqual(retargetedResult.missing,[]);
  assert.deepEqual(retargetedResult.stale,[]);
  assert.deepEqual(retargetedResult.legacyServiceDependencies,[]);
  assert.equal(retargetedResult.unknown.filter(match).length,0);
});

test("T84: Worker runtime compatibility options cannot silently drift",()=>{
  const all=[["wrangler.toml",web],[sitePath,site],[apiPath,api],[appPath,app],
    [opsPath,ops],[fastPath,fast],[contentPath,content],[syncPath,sync]];
  const dateLine=/^compatibility_date\s*=.*$/m;
  const flagsLine=/^compatibility_flags\s*=.*$/m;
  for(const [path,source] of all) {
    const baseline=extractConfigRows(source,path);
    const expectedFlags=path.startsWith("workers/")
      ? ["nodejs_compat"] : ["nodejs_compat","global_fetch_strictly_public"];
    assert.ok(dateLine.test(source),path);
    assert.ok(flagsLine.test(source),path);
    for(const replacement of ["", "# compatibility_date removed",
      'compatibility_date = "2026-07-20"', 'compatibility_date = "2026-07-22"',
      'compatibility_date = "2026-99-99"', "compatibility_date = true"]) {
      const mutated=source.replace(dateLine,replacement);
      assert.notEqual(mutated,source,path);
      assert.throws(()=>extractConfigRows(mutated,path),/unexpected compatibility_date/,path);
    }
    const flagMutations=new Set(["", "# compatibility_flags removed",
      'compatibility_flags = "nodejs_compat"', "compatibility_flags = []",
      "compatibility_flags = "+JSON.stringify([...expectedFlags,"audit_unknown_flag"]),
      "compatibility_flags = "+JSON.stringify([...expectedFlags,expectedFlags[0]]),
      ...expectedFlags.map(flag=>"compatibility_flags = "+JSON.stringify(expectedFlags.filter(x=>x!==flag)))]);
    flagMutations.add(expectedFlags.length===2
      ? 'compatibility_flags = ["nodejs_compat","nodejs_compat"]'
      : 'compatibility_flags = ["audit_unknown_flag"]');
    for(const replacement of flagMutations) {
      const mutated=source.replace(flagsLine,replacement);
      assert.notEqual(mutated,source,path);
      assert.throws(()=>extractConfigRows(mutated,path),/unexpected compatibility_flags/,path);
    }
    const equivalent=source.replace(flagsLine,
      "compatibility_flags = "+JSON.stringify([...expectedFlags].reverse())+" # same flags")
      .replace(dateLine,'compatibility_date = "2026-07-21" # same date');
    assert.deepEqual(extractConfigRows(equivalent,path),baseline,path);
  }
});


test("T85: documented Queue consumer upper limits cannot be waived by matching inventory",()=>{
  const bounds=[
    ["max_batch_size","batch",100],
    ["max_batch_timeout","timeout",60],
    ["max_retries","retry",100],
    ["retry_delay","delay",86400],
    ["max_concurrency","concurrency",250]
  ];
  for(const [path,source] of [[fastPath,fast],[contentPath,content],[syncPath,sync]]) {
    const line=docs.split("\n").find(row=>row.includes(path)&&row.includes("| queue.consumer |"));
    assert.ok(line,path);
    for(const [field,label,max] of bounds) {
      const setting=new RegExp("^"+field+"\\s*=\\s*(\\d+)\\s*$","m");
      const original=setting.exec(source);
      assert.ok(original,field);
      const atMax=source.replace(setting,field+" = "+max);
      const above=source.replace(setting,field+" = "+(max+1));
      const receipt=new RegExp("\\b"+label+" "+original[1]+"(?=;| \\|)");
      assert.ok(receipt.test(line),field);
      const maxLedger=docs.replace(line,line.replace(receipt,label+" "+max));
      const rejectedLedger=docs.replace(line,line.replace(receipt,label+" "+(max+1)));
      if(field==="max_concurrency"||field==="max_batch_timeout") {
        // Existing consumers have a tighter operational contract. The
        // generic provider upper bound still admits a different resource.
        assert.throws(()=>checkResidualInventory({sources:{[path]:atMax},markdown:maxLedger}),
          /existing doorbell consumer requires concurrency 1 and timeout 1/);
        const generic=atMax.replace(/(\[\[queues\.consumers\]\]\r?\nqueue = )"[^"]+"/,
          '$1"audit-test-new-consumer"');
        // Use the content template, which does not pin the consumer name,
        // to exercise a distinct candidate queue at the provider maximum.
        if(path===contentPath) assert.ok(extractConfigRows(generic,path)
          .some(row=>row.kind==="queue.consumer"&&row.setting==="audit-test-new-consumer"&&
            row.value.includes(label+" "+max)));
      } else {
        const valid=checkResidualInventory({sources:{[path]:atMax},markdown:maxLedger});
        assert.deepEqual(valid.missing,[],path+" "+field+" inclusive maximum");
        assert.deepEqual(valid.stale,[],path+" "+field+" inclusive maximum");
      }
      assert.throws(()=>checkResidualInventory({sources:{[path]:above},markdown:rejectedLedger}),
        /consumer limit exceeds documented maximum/,path+" "+field+" above maximum");
    }
  }
});


test("T86: legacy static-rebuild Queue dependencies cannot be resolved by ledger text alone",()=>{
  const wake="flamenode-static-rebuild-wake",dlq="flamenode-static-rebuild-dlq";
  const baseline=checkResidualInventory();
  const key=r=>[r.config,r.kind,r.setting,r.value].join("|");
  const dependencies=baseline.legacyQueueDependencies;
  assert.equal(dependencies.length,4);
  assert.deepEqual(dependencies.map(r=>[r.config,r.kind,r.setting].join("|")).sort(),[
    ["wrangler.toml","queue.producer","STATIC_REBUILD_WAKE_QUEUE"],
    [contentPath,"queue.producer","STATIC_REBUILD_WAKE_QUEUE"],
    [contentPath,"queue.consumer",wake],
    [syncPath,"queue.producer","STATIC_REBUILD_WAKE_QUEUE"]
  ].map(row=>row.join("|")).sort());
  const keys=new Set(dependencies.map(key));
  const matches=r=>keys.has(key(r));
  assert.equal(baseline.unknown.filter(matches).length,4);
  assert.deepEqual(baseline.missing,[]);
  assert.deepEqual(baseline.stale,[]);
  const originalLines=docs.split("\n").filter(line=>line.includes("| queue.")&&line.includes(wake));
  assert.equal(originalLines.length,4);
  for(const disposition of ["MIG-0907 DONE","retired","verified","target-only"]) {
    const changed=docs.split("\n").map(line=>{
      if(!originalLines.includes(line))return line;
      const cells=line.split("|");
      cells[5]=" target owner ";
      cells[6]=" "+disposition+" ";
      return cells.join("|");
    }).join("\n");
    const result=checkResidualInventory({markdown:changed});
    assert.deepEqual(result.missing,[]);
    assert.deepEqual(result.stale,[]);
    assert.deepEqual(result.legacyQueueDependencies,dependencies);
    assert.equal(result.unknown.filter(matches).length,4);
  }
  for(const line of originalLines){
    const result=checkResidualInventory({markdown:docs.replace(line,"")});
    assert.equal(result.missing.filter(matches).length,1);
    assert.deepEqual(result.legacyQueueDependencies,dependencies);
  }
  // Include any executable target and distinguish exact resource names.
  for(const [path,source] of [[sitePath,site],[apiPath,api],[fastPath,fast],[contentPath,content],[syncPath,sync]]){
    for(const queue of [wake,dlq,wake+"-replacement",dlq+"-replacement"]){
      const extra='\n[[queues.producers]]\nbinding = "LEGACY_QUEUE_TEST"\nqueue = "'+queue+'"\n';
      const line="| "+path+" | queue.producer | LEGACY_QUEUE_TEST | "+queue+" | target | retired |";
      const ledger=docs.replace("**Counts (tracked source only):**",line+"\n\n**Counts (tracked source only):**");
      const expected=queue===wake||queue===dlq;
      const result=checkResidualInventory({sources:{[path]:source+extra},markdown:ledger});
      assert.deepEqual(result.missing,[]);
      assert.deepEqual(result.stale,[]);
      assert.equal(result.legacyQueueDependencies.length,expected?5:4);
      assert.equal(result.unknown.filter(r=>r.setting==="LEGACY_QUEUE_TEST").length,expected?1:0);
      const missing=checkResidualInventory({sources:{[path]:source+extra}});
      assert.equal(missing.missing.filter(r=>r.setting==="LEGACY_QUEUE_TEST").length,1);
      assert.equal(missing.legacyQueueDependencies.length,expected?5:4);
    }
  }
  // A nonlegacy wake queue can still point to the legacy resource as DLQ.
  for(const target of [wake,dlq,dlq+"-replacement"]){
    const queue="flamenode-notification-wake",oldDlq="flamenode-notification-dlq";
    const mutated=fast.replace('dead_letter_queue = "'+oldDlq+'"','dead_letter_queue = "'+target+'"');
    assert.notEqual(mutated,fast);
    const line=docs.split("\n").find(row=>row.includes(fastPath)&&row.includes("| queue.consumer |"));
    assert.ok(line);
    const cells=line.replace(oldDlq,target).split("|");
    cells[5]=" target ";cells[6]=" retired ";
    const result=checkResidualInventory({sources:{[fastPath]:mutated},markdown:docs.replace(line,cells.join("|"))});
    assert.deepEqual(result.missing,[]);
    assert.deepEqual(result.stale,[]);
    const expected=target===wake||target===dlq;
    assert.equal(result.legacyQueueDependencies.length,expected?5:4);
    assert.equal(result.unknown.filter(r=>r.kind==="queue.consumer"&&r.setting===queue).length,expected?1:0);
  }
});


test("T87: retained recovery and sync Cron schedules cannot disappear through matching inventory edits",()=>{
  const rows=[
    [fastPath,fast,"0 * * * *","1 * * * *"],
    [contentPath,content,"15 * * * *","16 * * * *"],
    [syncPath,sync,"7,52 * * * *","7 * * * *"],
  ];
  const append=(markdown,path,expression)=>markdown.replace("**Counts (tracked source only):**",
    "| "+path+" | cron | triggers.crons | "+expression+" | test owner | test retirement |\n\n**Counts (tracked source only):**");
  for(const [path,source,required,replacement] of rows){
    const line=docs.split("\n").find(l=>l.includes(path)&&l.includes("| cron |"));
    assert.ok(line);
    const original='crons = ['+JSON.stringify(required)+']';
    assert.ok(source.includes(original));
    const missingLedger=docs.replace(line,"");
    const noSection=source.replace(/^\[triggers\]\r?\ncrons = \[[^\n]*\]\r?\n/m,"");
    assert.notEqual(noSection,source);
    const cases=[
      [noSection,missingLedger],
      [source.replace(original,"crons = []"),missingLedger],
      [source.replace(original,'# '+original+"\ncrons = []"),missingLedger],
      [source.replace(original,'crons = ['+JSON.stringify(replacement)+']'),docs.replace(line,line.replace(required,replacement))],
      [source.replace(original,'crons = ["45 * * * *", '+JSON.stringify(replacement)+']'),
        append(append(missingLedger,path,"45 * * * *"),path,replacement)],
    ];
    if(path===syncPath) {
      // Preserve both slots and their single reviewed expression. Splitting
      // or reordering it is a source contract change even if semantically
      // equivalent; review together with the dispatcher and quota budget.
      for(const altered of [["52 * * * *"],["52,7 * * * *"],["7 * * * *","52 * * * *"]]){
        cases.push([source.replace(original,"crons = "+JSON.stringify(altered)),
          altered.reduce((ledger,cron)=>append(ledger,path,cron),missingLedger)]);
      }
    }
    for(const [changed,ledger] of cases){
      assert.notEqual(changed,source);
      assert.throws(()=>extractConfigRows(changed,path),/missing retained background Cron schedule/);
      for(const markdown of [docs,ledger]){
        assert.throws(()=>checkResidualInventory({sources:{[path]:changed},markdown}),
          /missing retained background Cron schedule/);
      }
    }
    // Existing schedule may appear in either position; additional
    // declarations are still audited by matching rows and the five-Cron cap.
    for(const expressions of [[required,"45 * * * *"],["45 * * * *",required]]){
      const changed=source.replace(original,"crons = "+JSON.stringify(expressions));
      const missing=checkResidualInventory({sources:{[path]:changed}});
      assert.deepEqual(missing.missing.filter(r=>r.kind==="cron").map(r=>r.value),["45 * * * *"]);
      assert.deepEqual(missing.stale,[]);
      const matched=checkResidualInventory({sources:{[path]:changed},markdown:append(docs,path,"45 * * * *")});
      assert.deepEqual(matched.missing,[]);
      assert.deepEqual(matched.stale,[]);
      assert.equal(matched.declaredCount,52);
    }
    // TOML source quoting is not part of the actual Cron expression.
    const literal=source.replace(original,"crons = ['"+required+"']");
    const same=checkResidualInventory({sources:{[path]:literal}});
    assert.deepEqual(same.missing,[]);
    assert.deepEqual(same.stale,[]);
    assert.equal(same.declaredCount,51);
  }
});


test("T88: retained notification and YouTube Queue declarations cannot disappear through matching inventory edits",()=>{
  const expected=[
    [fastPath,fast,"queue.producer","NOTIFICATION_WAKE_QUEUE","flamenode-notification-wake"],
    [fastPath,fast,"queue.consumer","flamenode-notification-wake","flamenode-notification-wake"],
    [syncPath,sync,"queue.producer","YOUTUBE_SYNC_WAKE_QUEUE","flamenode-youtube-sync-wake"],
    [syncPath,sync,"queue.producer","NOTIFICATION_WAKE_QUEUE","flamenode-notification-wake"],
    [syncPath,sync,"queue.consumer","flamenode-youtube-sync-wake","flamenode-youtube-sync-wake"],
  ];
  for(const [path,source,kind,setting,queue] of expected){
    const line=docs.split("\n").find(l=>l.includes(path)&&l.includes("| "+kind+" |")&&l.includes("| "+tick+setting+tick+" |"));
    assert.ok(line,path+" "+setting);
    const section=kind==="queue.producer"?"producers":"consumers";
    const stanzas=[...source.matchAll(/\[\[queues\.(producers|consumers)\]\][\s\S]*?(?=\n\[|$)/g)];
    const block=stanzas.find(m=>m[1]===section&&m[0].includes('queue = "'+queue+'"')&&
      (kind!=="queue.producer"||m[0].includes('binding = "'+setting+'"')))?.[0];
    assert.ok(block,path+" "+setting);
    const changedQueue=queue+"-replacement";
    const changedBlock=block.replace('queue = "'+queue+'"','queue = "'+changedQueue+'"');
    const cells=line.split("|");
    cells[kind==="queue.producer"?4:3]=" "+tick+changedQueue+tick+" ";
    const cases=[
      [source.replace(block,""),docs.replace(line,"")],
      [source.replace(block,changedBlock),docs.replace(line,cells.join("|"))],
    ];
    if(kind==="queue.producer"){
      const renamed=setting+"_REPLACEMENT";
      const bindingCells=line.split("|");
      bindingCells[3]=" "+tick+renamed+tick+" ";
      cases.push([source.replace(block,block.replace('binding = "'+setting+'"','binding = "'+renamed+'"')),
        docs.replace(line,bindingCells.join("|"))]);
    }
    for(const [changed,ledger] of cases){
      assert.notEqual(changed,source);
      assert.notEqual(ledger,docs);
      assert.throws(()=>extractConfigRows(changed,path),/missing retained background Queue contract/);
      for(const markdown of [docs,ledger])assert.throws(()=>checkResidualInventory({sources:{[path]:changed},markdown}),
        /missing retained background Queue contract/);
    }
    const literal=source.replace(block,block.replace('queue = "'+queue+'"',"queue = '"+queue+"'"));
    const r=checkResidualInventory({sources:{[path]:literal}});
    assert.deepEqual(r.missing,[]);
    assert.deepEqual(r.stale,[]);
    assert.equal(r.declaredCount,51);
  }
  // Retained DLQ identities come from docs/operations/workers.md, not
  // mutable inventory cells. Preserve graph reports, but reject their drift
  // at the same blocking gate the CLI uses.
  const baseline=checkResidualInventory();
  assert.deepEqual(baseline.retainedQueueDlqDrifts,[]);
  assert.equal(hasBlockingInventoryDrift(baseline),false);
  for(const [path,source,queue,dlq] of [
    [fastPath,fast,"flamenode-notification-wake","flamenode-notification-dlq"],
    [syncPath,sync,"flamenode-youtube-sync-wake","flamenode-youtube-sync-dlq"]
  ]){
    const line=docs.split("\n").find(l=>l.includes(path)&&l.includes("| queue.consumer |")&&l.includes(queue));
    assert.ok(line);
    const literal=source.replace('dead_letter_queue = "'+dlq+'"',"dead_letter_queue = '"+dlq+"'");
    assert.notEqual(literal,source);
    const valid=checkResidualInventory({sources:{[path]:literal}});
    assert.deepEqual(valid.retainedQueueDlqDrifts,[]);
    assert.equal(hasBlockingInventoryDrift(valid),false);
    for(const target of [dlq+"-replacement","external-terminal"]){
      const changed=source.replace('dead_letter_queue = "'+dlq+'"','dead_letter_queue = "'+target+'"');
      assert.notEqual(changed,source);
      const expected=[{config:path,queue,expected:dlq,actual:target}];
      const unmatched=checkResidualInventory({sources:{[path]:changed}});
      assert.deepEqual(unmatched.retainedQueueDlqDrifts,expected);
      assert.equal(hasBlockingInventoryDrift(unmatched),true);
      const matched=checkResidualInventory({sources:{[path]:changed},markdown:docs.replace(line,line.replace(dlq,target))});
      assert.deepEqual(matched.missing,[]);
      assert.deepEqual(matched.stale,[]);
      assert.deepEqual(matched.retainedQueueDlqDrifts,expected);
      assert.equal(hasBlockingInventoryDrift(matched),true);
    }
  }
  // The legacy content Queue is not made mandatory by this guard; its
  // retirement needs MIG-0907 review but removing source rows must remain
  // representable by the structural checker.
  const block=content.match(/\[\[queues\.consumers\]\][\s\S]*?(?=\n\[|$)/)?.[0];
  const line=docs.split("\n").find(l=>l.includes(contentPath)&&l.includes("| queue.consumer |"));
  assert.ok(block&&line);
  const removed=checkResidualInventory({sources:{[contentPath]:content.replace(block,"")},markdown:docs.replace(line,"")});
  assert.deepEqual(removed.missing,[]);
  assert.deepEqual(removed.stale,[]);
  assert.equal(removed.declaredCount,50);
  assert.equal(removed.legacyQueueDependencies.length,3);
});


test("T89: retained D1 R2 and KV data ports require review independently of matching ledger edits",()=>{
  const expected=[
    [sitePath,site,"d1.binding","DB","flamenode_db"],
    [sitePath,site,"r2.binding","R2_STORAGE","flamenode-storage"],
    [sitePath,site,"kv.binding","KV","checked-in placeholder ID"],
    [sitePath,site,"kv.binding","VISIBILITY_KV","checked-in placeholder ID"],
    [apiPath,api,"d1.binding","DB","flamenode_db"],
    [apiPath,api,"r2.binding","BUCKET","flamenode-storage"],
    [apiPath,api,"kv.binding","KV","checked-in placeholder ID"],
    [fastPath,fast,"d1.binding","DB","flamenode_db"],
    [fastPath,fast,"kv.binding","KV","checked-in placeholder ID"],
    [contentPath,content,"d1.binding","DB","flamenode_db"],
    [contentPath,content,"r2.binding","R2","flamenode-storage"],
    [contentPath,content,"kv.binding","KV","checked-in placeholder ID"],
    [syncPath,sync,"d1.binding","DB","flamenode_db"],
    [syncPath,sync,"r2.binding","R2","flamenode-storage"],
    [syncPath,sync,"kv.binding","KV","checked-in placeholder ID"],
  ];
  const sections={"d1.binding":"d1_databases","r2.binding":"r2_buckets","kv.binding":"kv_namespaces"};
  for(const [path,source,kind,setting,value] of expected){
    const line=docs.split("\n").find(l=>l.includes(path)&&l.includes("| "+kind+" |")&&l.includes("| "+tick+setting+tick+" |"));
    assert.ok(line,path+" "+setting);
    const block=[...source.matchAll(/\[\[(d1_databases|r2_buckets|kv_namespaces)\]\][\s\S]*?(?=\n\[|$)/g)]
      .find(m=>m[1]===sections[kind]&&m[0].includes('binding = "'+setting+'"'))?.[0];
    assert.ok(block,path+" "+setting);
    const renamed=setting+"_REPLACEMENT";
    const renamedCells=line.split("|");
    renamedCells[3]=" "+tick+renamed+tick+" ";
    const cases=[
      [source.replace(block,""),docs.replace(line,"")],
      [source.replace(block,block.replace('binding = "'+setting+'"','binding = "'+renamed+'"')),
        docs.replace(line,renamedCells.join("|"))],
    ];
    if(kind!=="kv.binding"){
      const targetKey=kind==="d1.binding"?"database_name":"bucket_name";
      const retargeted=value+"-replacement";
      const targetCells=line.split("|");targetCells[4]=" "+tick+retargeted+tick+" ";
      cases.push([source.replace(block,block.replace(targetKey+' = "'+value+'"',targetKey+' = "'+retargeted+'"')),
        docs.replace(line,targetCells.join("|"))]);
    }
    for(const [changed,ledger] of cases){
      assert.notEqual(changed,source);
      assert.notEqual(ledger,docs);
      assert.throws(()=>extractConfigRows(changed,path),/missing retained data binding contract/);
      for(const markdown of [docs,ledger]){
        assert.throws(()=>checkResidualInventory({sources:{[path]:changed},markdown}),/missing retained data binding contract/);
      }
    }
    // Quoting is syntax, not resource identity.
    const literal=source.replace(block,block.replace('binding = "'+setting+'"',"binding = '"+setting+"'"));
    const same=checkResidualInventory({sources:{[path]:literal}});
    assert.deepEqual(same.missing,[]);
    assert.deepEqual(same.stale,[]);
    assert.equal(same.declaredCount,51);
  }
  // The root's legacy data ports are explicitly outside this retained guard.
  // Their removal can be represented by the checker, not authorized by it.
  const rootPath="wrangler.toml";
  for(const [kind,setting] of [["d1.binding","DB"],["r2.binding","BUCKET"],
    ["r2.binding","NEXT_INC_CACHE_R2_BUCKET"],["kv.binding","KV"]]){
    const line=docs.split("\n").find(l=>l.includes("| "+tick+rootPath+tick+" |")&&l.includes("| "+kind+" |")&&l.includes("| "+tick+setting+tick+" |"));
    const block=[...web.matchAll(/\[\[(d1_databases|r2_buckets|kv_namespaces)\]\][\s\S]*?(?=\n\[|$)/g)]
      .find(m=>m[1]===sections[kind]&&m[0].includes('binding = "'+setting+'"'))?.[0];
    assert.ok(block&&line,setting);
    const removed=checkResidualInventory({sources:{[rootPath]:web.replace(block,"")},markdown:docs.replace(line,"")});
    assert.deepEqual(removed.missing,[]);
    assert.deepEqual(removed.stale,[]);
    assert.equal(removed.declaredCount,50);
  }
});

test("T90: retained Worker deployment names and entrypoints cannot drift with matching ledger edits",()=>{
  const targets=[
    [sitePath,site,"flamenode-public-gateway","./src/gateway/index.ts"],
    [apiPath,api,"flamenode-hono-api","./src/index.ts"],
    [appPath,app,"flamenode-personal",null],
    [opsPath,ops,"flamenode-ops",null],
    [fastPath,fast,"flamenode-fast-jobs","index.ts"],
    [contentPath,content,"flamenode-content-jobs","index.ts"],
    [syncPath,sync,"flamenode-sync-jobs","index.ts"],
  ];
  for(const [path,source,name,main] of targets){
    for(const [kind,key,value,error] of [
      ["worker.name","name",name,/unexpected retained Worker deployment name/],
      ...(main===null?[]:[["worker.main","main",main,/unexpected retained Worker entrypoint/]])
    ]){
      const original=key+' = "'+value+'"';
      const replacement=key==="name"?value+"-replacement":"./replacement-entry.ts";
      const changed=source.replace(original,key+' = "'+replacement+'"');
      const line=docs.split("\n").find(l=>l.includes("| "+tick+path+tick+" |")&&l.includes("| "+kind+" |"));
      assert.ok(line,path+" "+kind);
      const cells=line.split("|");cells[4]=" "+tick+replacement+tick+" ";
      const ledger=docs.replace(line,cells.join("|"));
      assert.notEqual(changed,source);
      assert.notEqual(ledger,docs);
      for(const markdown of [docs,ledger]){
        assert.throws(()=>checkResidualInventory({sources:{[path]:changed},markdown}),error);
      }
      const literal=source.replace(original,key+" = '"+value+"'");
      assert.notEqual(literal,source);
      const same=checkResidualInventory({sources:{[path]:literal}});
      assert.deepEqual(same.missing,[]);
      assert.deepEqual(same.stale,[]);
      assert.equal(same.declaredCount,51);
    }
  }
  // The original root identity is still structurally representable, not
  // approved for removal or replacement by this checker.
  const root="wrangler.toml";
  const line=docs.split("\n").find(l=>l.includes("| "+tick+root+tick+" |")&&l.includes("| worker.main |"));
  assert.ok(line);
  const cells=line.split("|");cells[4]=" "+tick+"./legacy-replacement.js"+tick+" ";
  const changed=web.replace('main = ".open-next/worker.js"','main = "./legacy-replacement.js"');
  assert.notEqual(changed,web);
  const report=checkResidualInventory({sources:{[root]:changed},markdown:docs.replace(line,cells.join("|"))});
  assert.deepEqual(report.missing,[]);
  assert.deepEqual(report.stale,[]);
  assert.equal(report.declaredCount,51);
});

test("T91: matching inventory edits cannot hide a cyclic Queue dead-letter topology",()=>{
  const configs=[
    [fastPath,fast,"flamenode-notification-wake","flamenode-notification-dlq"],
    [contentPath,content,"flamenode-static-rebuild-wake","flamenode-static-rebuild-dlq"],
    [syncPath,sync,"flamenode-youtube-sync-wake","flamenode-youtube-sync-dlq"]
  ];
  function change(edges){
    const sources={};
    let markdown=docs;
    for(const [from,to] of edges){
      const [path,source,queue,dlq]=configs[from];
      const destination=typeof to==="number"?configs[to][2]:to;
      const changed=source.replace('dead_letter_queue = "'+dlq+'"','dead_letter_queue = "'+destination+'"');
      const line=docs.split("\n").find(l=>l.includes(path)&&l.includes("| queue.consumer |")&&l.includes(queue));
      assert.ok(line,path);
      assert.notEqual(changed,source);
      sources[path]=changed;
      markdown=markdown.replace(line,line.replace(dlq,destination));
    }
    return {sources,markdown};
  }
  // Three self-loops, all three two-node cycles and both directed
  // three-node cycles. Matching ledger rows must not waive topology.
  for(const edges of [
    [[0,0]],[[1,1]],[[2,2]],
    [[0,1],[1,0]],[[0,2],[2,0]],[[1,2],[2,1]],
    [[0,1],[1,2],[2,0]],[[0,2],[2,1],[1,0]]
  ]){
    const {sources,markdown}=change(edges);
    for(const ledger of [docs,markdown]){
      assert.throws(()=>checkResidualInventory({sources,markdown:ledger}),/cyclic Queue dead-letter topology/);
    }
  }
  // Single hop, longer acyclic path, shared terminal and untracked
  // destination remain structurally representable, not provider approval.
  for(const edges of [
    [[0,1]],[[0,1],[1,2]],[[0,"reviewed-terminal"],[1,"reviewed-terminal"]],
    [[2,"flamenode-static-rebuild-dlq-replacement"]]
  ]){
    const {sources,markdown}=change(edges);
    const report=checkResidualInventory({sources,markdown});
    assert.deepEqual(report.missing,[]);
    assert.deepEqual(report.stale,[]);
    assert.equal(report.declaredCount,51);
    assert.equal(report.documentedCount,51);
    assert.ok(report.retainedQueueDlqDrifts.length>0);
    assert.equal(hasBlockingInventoryDrift(report),true);
  }
  const chain=checkResidualInventory(change([[0,1],[1,2]]));
  assert.ok(chain.legacyQueueDependencies.some(r=>r.kind==="queue.consumer"&&r.setting===configs[0][2]));
  const distinct=checkResidualInventory(change([[0,"flamenode-static-rebuild-dlq-replacement"]]));
  assert.equal(distinct.legacyQueueDependencies.some(r=>r.kind==="queue.consumer"&&r.setting===configs[0][2]),false);
  const baseline=checkResidualInventory();
  assert.deepEqual(baseline.missing,[]);
  assert.deepEqual(baseline.stale,[]);
  assert.equal(baseline.declaredCount,51);
  assert.equal(baseline.legacyQueueDependencies.length,4);
});

test("T92: indirect DLQ paths keep upstream producers and consumers unresolved before legacy retirement",()=>{
  const wake="flamenode-static-rebuild-wake",dlq="flamenode-static-rebuild-dlq";
  const notification="flamenode-notification-wake",youtube="flamenode-youtube-sync-wake";
  const configs=[
    [fastPath,fast,notification,"flamenode-notification-dlq"],
    [syncPath,sync,youtube,"flamenode-youtube-sync-dlq"]
  ];
  const rowKey=r=>[r.config,r.kind,r.setting].join("|");
  const keys=rows=>rows.map(rowKey).sort();
  const expectedDirect=keys(checkResidualInventory().legacyQueueDependencies);
  const notificationProducers=["wrangler.toml",fastPath,syncPath].map(p=>
    [p,"queue.producer","NOTIFICATION_WAKE_QUEUE"].join("|"));
  const youtubeProducers=["wrangler.toml",syncPath].map(p=>
    [p,"queue.producer","YOUTUBE_SYNC_WAKE_QUEUE"].join("|"));
  const fastConsumer=[fastPath,"queue.consumer",notification].join("|");
  const syncConsumer=[syncPath,"queue.consumer",youtube].join("|");
  const scenarios=[
    [wake,notification,[fastConsumer],[...notificationProducers,...youtubeProducers,syncConsumer]],
    [dlq,notification,[fastConsumer],[...notificationProducers,...youtubeProducers,syncConsumer]],
    [wake,"external-terminal",[fastConsumer],notificationProducers],
    ["external-terminal",wake,[syncConsumer],youtubeProducers],
    [wake,dlq,[fastConsumer,syncConsumer],[...notificationProducers,...youtubeProducers]],
    [wake+"-replacement",notification,[],[]],
    ["external-terminal",notification,[],[]],
  ];
  for(const [fastTarget,syncTarget,direct,indirect] of scenarios){
    let markdown=docs;
    const sources={};
    for(const [[config,source,queue,oldDlq],destination] of configs.map((c,i)=>[c,[fastTarget,syncTarget][i]])){
      sources[config]=source.replace('dead_letter_queue = "'+oldDlq+'"','dead_letter_queue = "'+destination+'"');
      assert.notEqual(sources[config],source);
      const line=docs.split("\n").find(l=>l.includes(config)&&l.includes("| queue.consumer |")&&l.includes(queue));
      assert.ok(line);
      markdown=markdown.replace(line,line.replace(oldDlq,destination));
    }
    // Even explicitly resolved prose cannot waive a source dependency.
    markdown=markdown.split("\n").map(l=>{
      if(!l.includes("| queue."))return l;
      const cells=l.split("|");cells[5]=" target ";cells[6]=" retired ";return cells.join("|");
    }).join("\n");
    const report=checkResidualInventory({sources,markdown});
    assert.deepEqual(report.missing,[]);
    assert.deepEqual(report.stale,[]);
    assert.deepEqual(keys(report.legacyQueueDependencies),[...expectedDirect,...direct].sort());
    assert.deepEqual(keys(report.indirectLegacyQueueDependencies),[...indirect].sort());
    const queueUnknown=report.unknown.filter(r=>r.kind.startsWith("queue."));
    assert.deepEqual(keys(queueUnknown),[...expectedDirect,...direct,...indirect].sort());
    assert.equal(report.declaredCount,51);
    assert.equal(report.documentedCount,51);
    assert.equal(report.retainedQueueDlqDrifts.length,2);
    assert.equal(hasBlockingInventoryDrift(report),true);
    // An undocumented upstream reference still belongs to the source report.
    if(indirect.length){
      const omitted=markdown.split("\n").find(l=>l.startsWith("|")&&
        indirect.includes(l.split("|").slice(1,4).map(v=>v.replaceAll(tick,"").trim()).join("|")));
      assert.ok(omitted);
      const missing=checkResidualInventory({sources,markdown:markdown.replace(omitted,"")});
      assert.equal(missing.missing.length,1);
      assert.deepEqual(keys(missing.indirectLegacyQueueDependencies),[...indirect].sort());
    }
  }
  const baseline=checkResidualInventory();
  assert.deepEqual(baseline.indirectLegacyQueueDependencies,[]);
  assert.equal(baseline.legacyQueueDependencies.length,4);
  assert.equal(baseline.unknown.length,31);
});

test("T93: indirect tracked Service Binding paths retain legacy retirement dependencies",()=>{
  const rootName="flamenode-web",gatewayName="flamenode-public-gateway";
  const apiName="flamenode-hono-api",fastName="flamenode-fast-jobs";
  const syncName="flamenode-sync-jobs",contentName="flamenode-content-jobs";
  const sourcesByPath={[sitePath]:site,[apiPath]:api,[fastPath]:fast,
    [contentPath]:content,[syncPath]:sync};
  const key=r=>[r.config,r.setting,r.value].join("|");
  const keys=rows=>rows.map(key).sort();
  const baseline=checkResidualInventory();
  const baselineDirect=keys(baseline.legacyServiceDependencies);
  assert.equal(baselineDirect.length,1);
  assert.deepEqual(baseline.indirectLegacyServiceDependencies,[]);
  const scenarios=[
    [[[apiPath,"TO_GATEWAY",gatewayName]],[],[0]],
    [[[apiPath,"TO_GATEWAY",gatewayName],[fastPath,"TO_API",apiName],
      [syncPath,"TO_FAST",fastName],[contentPath,"TO_EXTERNAL","external-service"]],[],[0,1,2]],
    [[[apiPath,"TO_FAST",fastName],[fastPath,"TO_API",apiName]],[],[]],
    [[[apiPath,"TO_FAST",fastName],[fastPath,"TO_API",apiName],
      [fastPath,"TO_GATEWAY",gatewayName],[syncPath,"TO_FAST",fastName]],[],[0,1,2,3]],
    [[[apiPath,"TO_ROOT",rootName],[fastPath,"TO_API",apiName],
      [contentPath,"TO_EXTERNAL",rootName+"-replacement"]],[0],[1]],
    [[[apiPath,"TO_GATEWAY",gatewayName],[apiPath,"TO_EXTERNAL","external-service"],
      [syncPath,"TO_API",apiName],[contentPath,"TO_SYNC",syncName]],[],[0,2,3]],
    [[[contentPath,"TO_CONTENT",contentName],[contentPath,"TO_GATEWAY",gatewayName]],[],[0,1]]
  ];
  for(const [edges,direct,indirect] of scenarios) {
    const sources={},rows=[];
    for(const [path,binding,target] of edges) {
      sources[path]=(sources[path]??sourcesByPath[path])+
        '\n[[services]]\nbinding = "'+binding+'"\nservice = "'+target+'"\n';
      rows.push("| "+path+" | service.binding | "+binding+" | "+target+" | target | retired |");
    }
    // Even a matching inventory explicitly claiming retirement cannot
    // waive a direct or transitive source dependency.
    const marker="**Counts (tracked source only):**";
    const markdown=docs.replace(marker,rows.join("\n")+"\n\n"+marker);
    const result=checkResidualInventory({sources,markdown});
    const edgeKey=i=>edges[i].join("|");
    assert.deepEqual(result.missing,[]);
    assert.deepEqual(result.stale,[]);
    assert.deepEqual(keys(result.legacyServiceDependencies),
      [...baselineDirect,...direct.map(edgeKey)].sort());
    assert.deepEqual(keys(result.indirectLegacyServiceDependencies),indirect.map(edgeKey).sort());
    const newUnknown=result.unknown.filter(r=>r.kind==="service.binding"&&
      edges.some(e=>e.join("|")===key(r)));
    assert.deepEqual(keys(newUnknown),[...direct,...indirect].map(edgeKey).sort());
    assert.equal(result.declaredCount,51+edges.length);
    assert.equal(result.documentedCount,51+edges.length);
    if(indirect.length) {
      const omitted=checkResidualInventory({sources,markdown:markdown.replace(rows[indirect[0]],"")});
      assert.equal(omitted.missing.length,1);
      assert.deepEqual(keys(omitted.indirectLegacyServiceDependencies),indirect.map(edgeKey).sort());
    }
  }
  // Historical root identity remains a dependency after a source rename,
  // as does the renamed root identity through a different retained Worker.
  const renamed=web.replace('name = "flamenode-web"','name = "legacy-renamed"');
  const modifiedApi=api+'\n[[services]]\nbinding = "TO_RENAMED"\nservice = "legacy-renamed"\n';
  const modifiedFast=fast+'\n[[services]]\nbinding = "TO_API"\nservice = "'+apiName+'"\n';
  const historical=checkResidualInventory({sources:{"wrangler.toml":renamed,
    [apiPath]:modifiedApi,[fastPath]:modifiedFast}});
  assert.deepEqual(keys(historical.legacyServiceDependencies),
    [...baselineDirect,[apiPath,"TO_RENAMED","legacy-renamed"].join("|")].sort());
  assert.deepEqual(keys(historical.indirectLegacyServiceDependencies),
    [[fastPath,"TO_API",apiName].join("|")]);
  assert.ok(historical.missing.some(r=>r.config===fastPath&&r.setting==="TO_API"));
  assert.equal(baseline.unknown.length,31);
});


test("T94: Queue rollout flags cannot silently enable dispatch or move to another template",()=>{
  const flags=["QUEUE_DISPATCH_ENABLED","QUEUE_CONTINUATION_ENABLED","QUEUE_YOUTUBE_SYNC_ENABLED"];
  const guarded=[["wrangler.toml",web],[fastPath,fast],[contentPath,content],[syncPath,sync]];
  const unguarded=[[sitePath,site],[apiPath,api],[appPath,app],[opsPath,ops]];
  const secret="never-print-rollout-test-value";
  for(const [path,source] of guarded) {
    const baseline=extractConfigRows(source,path);
    for(const flag of flags) {
      const assignment=flag+' = "0"';
      assert.ok(source.includes(assignment),path+" "+flag);
      for(const value of ['"1"','"true"','"false"','" 0 "','""',"0","false","true",'["0"]','"'+secret+'"']) {
        const mutated=source.replace(assignment,flag+" = "+value);
        assert.throws(()=>checkResidualInventory({sources:{[path]:mutated}}),
          error=>error.message.includes("unexpected Queue rollout flag "+flag)&&
            error.message.includes("value redacted")&&!error.message.includes(secret),path+" "+flag);
      }
      for(const replacement of ["","# "+assignment]) {
        const mutated=source.replace(assignment,replacement);
        assert.throws(()=>checkResidualInventory({sources:{[path]:mutated}}),
          new RegExp("missing Queue rollout flag "+flag),path+" "+flag);
      }
      for(const value of ["'0'",'"\\u0030"','"0" # same decoded default']) {
        const equivalent=source.replace(assignment,flag+" = "+value);
        assert.deepEqual(extractConfigRows(equivalent,path),baseline,path+" "+flag);
      }
    }
  }
  for(const [path,source] of unguarded) {
    const baseline=extractConfigRows(source,path);
    for(const flag of flags)for(const value of ['"0"','"1"','"'+secret+'"']){
      const assignment=flag+" = "+value;
      const mutated=source.includes("\n[vars]\n")
        ? source.replace("\n[vars]\n","\n[vars]\n"+assignment+"\n")
        : source+"\n[vars]\n"+assignment+"\n";
      assert.throws(()=>checkResidualInventory({sources:{[path]:mutated}}),
        error=>error.message.includes("unexpected Queue rollout flag "+flag)&&!error.message.includes(secret),path+" "+flag);
    }
    assert.deepEqual(extractConfigRows(source,path),baseline);
  }
  const r=checkResidualInventory();
  assert.deepEqual(r.missing,[]);
  assert.deepEqual(r.stale,[]);
  assert.equal(r.declaredCount,51);
  assert.equal(r.documentedCount,51);
  assert.equal(r.unknown.length,31);
  assert.equal(r.legacyQueueDependencies.length,4);
  assert.equal(r.indirectLegacyQueueDependencies.length,0);
  assert.equal(r.legacyServiceDependencies.length,1);
  assert.equal(r.indirectLegacyServiceDependencies.length,0);
});

test("T95: existing doorbell concurrency and batch timeout require an operational review independently of matching inventory",()=>{
  for(const [path,source,name] of [[fastPath,fast,"flamenode-notification-wake"],
    [contentPath,content,"flamenode-static-rebuild-wake"],
    [syncPath,sync,"flamenode-youtube-sync-wake"]]) {
    const baseline=extractConfigRows(source,path);
    const row=docs.split("\n").find(line=>line.includes(path)&&line.includes("| queue.consumer |"));
    assert.ok(row&&row.includes(name));
    for(const [key,label,values] of [
      ["max_concurrency","concurrency",[2,10,250]],
      ["max_batch_timeout","timeout",[0,2,60]]
    ]) {
      for(const value of values) {
        const changed=source.replace(key+" = 1",key+" = "+value);
        const ledger=docs.replace(row,row.replace(new RegExp("\\b"+label+" 1(?=;| \\|)"),label+" "+value));
        assert.notEqual(changed,source);
        assert.notEqual(ledger,docs);
        assert.throws(()=>extractConfigRows(changed,path),
          /existing doorbell consumer requires concurrency 1 and timeout 1/);
        for(const markdown of [docs,ledger]) assert.throws(
          ()=>checkResidualInventory({sources:{[path]:changed},markdown}),
          /existing doorbell consumer requires concurrency 1 and timeout 1/);
      }
      const unchanged=source.replace(key+" = 1",key+" = 1 # equivalent setting");
      assert.deepEqual(extractConfigRows(unchanged,path),baseline);
    }
    // Preserve other audited delivery fields, e.g. a separately documented
    // retry policy change, rather than silently freezing every option.
    const other=source.replace("max_retries = 3","max_retries = 2");
    const ledger=docs.replace(row,row.replace("retry 3;","retry 2;"));
    const matched=checkResidualInventory({sources:{[path]:other},markdown:ledger});
    assert.deepEqual(matched.missing,[]);
    assert.deepEqual(matched.stale,[]);
  }
  // Source-only analysis of a legacy consumer removal remains representable.
  const block=content.match(/\[\[queues\.consumers\]\][\s\S]*?(?=\n\[|$)/)?.[0];
  const line=docs.split("\n").find(l=>l.includes(contentPath)&&l.includes("| queue.consumer |"));
  assert.ok(block&&line);
  const removed=checkResidualInventory({sources:{[contentPath]:content.replace(block,"")},markdown:docs.replace(line,"")});
  assert.deepEqual(removed.missing,[]);
  assert.deepEqual(removed.stale,[]);
  assert.equal(removed.legacyQueueDependencies.length,3);
  const r=checkResidualInventory();
  assert.deepEqual(r.missing,[]);
  assert.deepEqual(r.stale,[]);
  assert.equal(r.declaredCount,51);
  assert.equal(r.unknown.length,31);
});

test("T96: supported single-line TOML strings and arrays admit tabs and trailing commas without hiding drift",()=>{
  const allSources={"wrangler.toml":web,[sitePath]:site,[apiPath]:api,[appPath]:app,[opsPath]:ops,
    [fastPath]:fast,[contentPath]:content,[syncPath]:sync};
  const secret="never-print-array-fixture";
  const withVar=(source,value)=>{
    const assignment="INVENTORY_TEST_VALUE = "+value+"\n";
    return source.includes("\n[vars]\n")
      ? source.replace("\n[vars]\n","\n[vars]\n"+assignment)
      : source+"\n[vars]\n"+assignment;
  };
  for(const [path,source] of Object.entries(allSources)) {
    const baseline=extractConfigRows(source,path);
    const baselineReport=checkResidualInventory({sources:allSources});
    for(const value of [
      '"left\tright"', "'left\tright'", '"left\\tright"',
      '["left\tright",\t\'right\tleft\', ]', '["comma, inside",]',
      '["# inside", "space inside",\t]', '[]', '["", \'\',]',
      '["backslash\\\\", "escaped \\" quote",]'
    ]) {
      const changed=withVar(source,value);
      assert.notEqual(changed,source,path);
      assert.deepEqual(extractConfigRows(changed,path),baseline,path);
      assert.deepEqual(checkResidualInventory({sources:{...allSources,[path]:changed}}),
        baselineReport,path);
    }
    const flags=/^compatibility_flags = \[([^\r\n]*)\]$/m;
    assert.ok(flags.test(source),path);
    const trailing=source.replace(flags,"compatibility_flags = [$1,\t]");
    assert.notEqual(trailing,source,path);
    assert.deepEqual(extractConfigRows(trailing,path),baseline,path);
    assert.deepEqual(checkResidualInventory({sources:{...allSources,[path]:trailing}}),baselineReport);
    if(/^crons = \[/m.test(source)) {
      const cron=source.replace(/^crons = \[([^\r\n]*)\]$/m,"crons = [$1, ]");
      assert.notEqual(cron,source);
      assert.deepEqual(extractConfigRows(cron,path),baseline,path);
      assert.deepEqual(checkResidualInventory({sources:{...allSources,[path]:cron}}),baselineReport);
    }
    for(const value of [
      '[,"'+secret+'"]','["'+secret+'",,]','["'+secret+'" "other"]',
      '["'+secret+'",0]','["'+secret+'",false]','[,]',
      '["'+secret+'",] extra','["'+secret+'", "bad\\x09",]',
      '["'+secret+'", "unclosed]', '[["'+secret+'"]]'
    ]) {
      assert.throws(()=>extractConfigRows(withVar(source,value),path),
        error=>!error.message.includes(secret),path);
    }
    for(const cp of [...Array.from({length:9},(_,i)=>i),
      ...Array.from({length:22},(_,i)=>i+10),127]) {
      // CR/LF are line syntax, not permitted literal single-line content.
      for(const quote of ['"',"'"]) {
        const value=quote+secret+String.fromCharCode(cp)+"x"+quote;
        assert.throws(()=>extractConfigRows(withVar(source,value),path),
          error=>!error.message.includes(secret),path+" control "+cp);
      }
    }
    // Allow the tab as string content, not as a change to a pinned flag.
    if(source.includes('QUEUE_DISPATCH_ENABLED = "0"')) {
      for(const value of ['"0\t"',"'0\t'"]) {
        const changed=source.replace('QUEUE_DISPATCH_ENABLED = "0"',
          "QUEUE_DISPATCH_ENABLED = "+value);
        assert.throws(()=>extractConfigRows(changed,path),
          /unexpected Queue rollout flag QUEUE_DISPATCH_ENABLED/);
      }
    }
  }
  const r=checkResidualInventory({sources:allSources});
  assert.equal(r.declaredCount,51);
  assert.equal(r.documentedCount,51);
  assert.equal(r.unknown.length,31);
  assert.equal(r.legacyServiceDependencies.length,1);
  assert.equal(r.legacyQueueDependencies.length,4);
  assert.equal(hasBlockingInventoryDrift(r),false);
});


test("T97: signed decimal syntax preserves audited Queue bounds and retirement inventory",()=>{
  const allSources={"wrangler.toml":web,[sitePath]:site,[apiPath]:api,[appPath]:app,[opsPath]:ops,
    [fastPath]:fast,[contentPath]:content,[syncPath]:sync};
  const baseline=checkResidualInventory({sources:allSources});
  assert.equal(baseline.declaredCount,51);
  assert.equal(baseline.documentedCount,51);
  assert.equal(baseline.unknown.length,31);
  assert.equal(baseline.legacyServiceDependencies.length,1);
  assert.equal(baseline.legacyQueueDependencies.length,4);
  assert.equal(hasBlockingInventoryDrift(baseline),false);
  const fields=["max_batch_size","max_batch_timeout","max_retries","retry_delay","max_concurrency"];
  for(const path of [fastPath,contentPath,syncPath]){
    const source=allSources[path],rows=extractConfigRows(source,path);
    let signed=source;
    for(const field of fields){
      const line=new RegExp("^"+field+" = ([0-9]+)$","m");
      const value=line.exec(source)?.[1];
      assert.ok(value,path+" "+field);
      const changed=source.replace(line,field+" = +"+value);
      assert.notEqual(changed,source);
      assert.deepEqual(extractConfigRows(changed,path),rows);
      assert.deepEqual(checkResidualInventory({sources:{...allSources,[path]:changed}}),baseline);
      signed=signed.replace(line,field+" = +"+value);
      for(const bad of ["+"+("0"+value),"0"+value,"-0"+value,"+ 1","++1","+-1","+1.0","+1e0","+"]){
        const invalid=source.replace(line,field+" = "+bad);
        assert.notEqual(invalid,source);
        assert.throws(()=>extractConfigRows(invalid,path),/unsupported TOML value/);
      }
      for(const bad of ["+9007199254740992","-9007199254740992"]){
        assert.throws(()=>extractConfigRows(source.replace(line,field+" = "+bad),path),/unsafe TOML integer/);
      }
      assert.throws(()=>extractConfigRows(source.replace(line,field+" = -1"),path),/invalid consumer limit range/);
      const above={max_batch_size:101,max_batch_timeout:61,max_retries:101,retry_delay:86401,max_concurrency:251}[field];
      assert.throws(()=>extractConfigRows(source.replace(line,field+" = +"+above),path),/consumer limit exceeds documented maximum/);
    }
    assert.deepEqual(extractConfigRows(signed,path),rows);
    assert.deepEqual(checkResidualInventory({sources:{...allSources,[path]:signed}}),baseline);
    for(const field of ["max_concurrency","max_batch_size"]){
      const line=new RegExp("^"+field+" = [0-9]+$","m");
      assert.throws(()=>extractConfigRows(source.replace(line,field+" = +0"),path),/invalid consumer limit range/);
    }
    for(const field of ["max_concurrency","max_batch_timeout"]){
      const line=new RegExp("^"+field+" = [0-9]+$","m");
      assert.throws(()=>extractConfigRows(source.replace(line,field+" = +2"),path),/existing doorbell consumer requires concurrency 1 and timeout 1/);
    }
    for(const field of ["max_retries","retry_delay"]){
      const line=new RegExp("^"+field+" = [0-9]+$","m");
      const zero=source.replace(line,field+" = 0");
      assert.deepEqual(extractConfigRows(source.replace(line,field+" = +0"),path),extractConfigRows(zero,path));
      assert.deepEqual(extractConfigRows(source.replace(line,field+" = -0"),path),extractConfigRows(zero,path));
    }
  }
  for(const [path,source] of Object.entries(allSources)){
    const withVar=value=>source.includes("\n[vars]\n")
      ? source.replace("\n[vars]\n","\n[vars]\nINVENTORY_TEST_SIGN = "+value+"\n")
      : source+"\n[vars]\nINVENTORY_TEST_SIGN = "+value+"\n";
    for(const value of ["+0","-0","+42","-42","+9007199254740991"]){
      const changed=withVar(value);
      assert.deepEqual(extractConfigRows(changed,path),extractConfigRows(source,path));
      assert.deepEqual(checkResidualInventory({sources:{...allSources,[path]:changed}}),baseline);
    }
    for(const value of ["+01","-01","+9007199254740992","+-1","+ 1"]){
      assert.throws(()=>extractConfigRows(withVar(value),path),error=>/invalid vars TOML value \(redacted\)/.test(error.message)&&!error.message.includes(value));
    }
  }
});

test("T98: horizontal table-header whitespace preserves the tracked inventory and section guards",()=>{
  const allSources={"wrangler.toml":web,[sitePath]:site,[apiPath]:api,[appPath]:app,[opsPath]:ops,
    [fastPath]:fast,[contentPath]:content,[syncPath]:sync};
  const baseline=checkResidualInventory({sources:allSources});
  const headers=/^(\[\[?)([\w.-]+)(\]\]?)([ \t]*(?:#.*)?)$/gm;
  const formats=[
    (open,key,close)=>open+" "+key+" "+close,
    (open,key,close)=>open+"\t"+key+"\t"+close,
    (open,key,close)=>open+" "+key.replaceAll("."," \t. \t")+" "+close,
  ];
  let count=0;
  for(const [path,source] of Object.entries(allSources)){
    const rows=extractConfigRows(source,path);
    const matches=[...source.matchAll(headers)];
    assert.ok(matches.length>0,path);
    count+=matches.length;
    for(const match of matches){
      for(const format of formats){
        const changed=source.slice(0,match.index)+format(match[1],match[2],match[3])+match[4]+source.slice(match.index+match[0].length);
        assert.notEqual(changed,source,path);
        assert.deepEqual(extractConfigRows(changed,path),rows,path);
        assert.deepEqual(checkResidualInventory({sources:{...allSources,[path]:changed}}),baseline,path);
      }
    }
    const combined=source.replace(headers,(_,open,key,close,comment)=>formats[2](open,key,close)+comment);
    assert.deepEqual(extractConfigRows(combined,path),rows,path);
    assert.deepEqual(checkResidualInventory({sources:{...allSources,[path]:combined}}),baseline,path);
  }
  assert.ok(count>=8);
  const source=allSources[fastPath];
  for(const malformed of ["[ [vars] ]","[[vars] ]","[vars]]","[[ queues..consumers ]]","[[ queues . . consumers ]]"]){
    assert.throws(()=>extractConfigRows(source+"\n"+malformed+"\n",fastPath),/invalid section/);
  }
  assert.throws(()=>extractConfigRows(source+"\n[ \tvars \t]\n",fastPath),/duplicate TOML section vars/);
  assert.throws(()=>extractConfigRows(source+"\n[ queues . consumers ]\n",fastPath),/expected array section queues\.consumers/);
  assert.throws(()=>extractConfigRows(source+"\n[[ \tvars ]]\n",fastPath),/expected singleton section vars/);
  assert.throws(()=>extractConfigRows(source+"\n[[ queues . unknown ]]\n",fastPath),/unreviewed TOML section queues\.unknown/);
  assert.throws(()=>extractConfigRows(app+"\n[[ queues . consumers ]]\n",appPath),/static-only template cannot declare runtime section/);
  const changed=source.replace(/^(\[\[queues\.consumers\]\])$/m,"[[ queues . consumers ]]").replace(/^max_concurrency = 1$/m,"max_concurrency = 2");
  assert.notEqual(changed,source);
  assert.throws(()=>extractConfigRows(changed,fastPath),/existing doorbell consumer requires concurrency 1 and timeout 1/);
});
