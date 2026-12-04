#!/usr/bin/env node
/**
 * MIG-0908: compare checked-in Wrangler declarations with the code-side
 * inventory. Strict for audited sections; never queries Cloudflare.
 */
import {readFileSync,readdirSync,statSync} from "node:fs";
import {resolve,dirname} from "node:path";
import {fileURLToPath} from "node:url";

export const CONFIGS = [
  "wrangler.toml",
  "apps/site/wrangler.toml",
  "apps/api/wrangler.toml",
  "apps/app/wrangler.toml",
  "apps/ops/wrangler.toml",
  "workers/fast-jobs/wrangler.toml",
  "workers/content-jobs/wrangler.toml",
  "workers/sync-jobs/wrangler.toml"
];
const APP_CONFIGS = new Set([
  "apps/site/wrangler.toml",
  "apps/api/wrangler.toml",
  "apps/app/wrangler.toml",
  "apps/ops/wrangler.toml"
]);
const STATIC_ONLY_CONFIGS = new Set([
  "apps/app/wrangler.toml",
  "apps/ops/wrangler.toml"
]);
const OBSERVABILITY_CONFIGS = new Set([
  "wrangler.toml",
  "workers/fast-jobs/wrangler.toml",
  "workers/content-jobs/wrangler.toml",
  "workers/sync-jobs/wrangler.toml"
]);
const KV_PREVIEW_CONFIGS = new Set([
  "workers/fast-jobs/wrangler.toml",
  "workers/content-jobs/wrangler.toml",
  "workers/sync-jobs/wrangler.toml"
]);
// Existing recovery/sync cadence is a runtime contract, not merely an
// inventory row. In particular sync dispatches playlist at UTC :52 and
// daily related reconciliation at UTC 03:07. Require a reviewed source
// contract change before dropping or replacing a retained schedule.
const REQUIRED_BACKGROUND_CRONS = new Map([
  ["workers/fast-jobs/wrangler.toml","0 * * * *"],
  ["workers/content-jobs/wrangler.toml","15 * * * *"],
  ["workers/sync-jobs/wrangler.toml","7,52 * * * *"]
]);
// Retained notification/YouTube dispatch and recovery use these exact
// Queue bindings and consumer targets. They are not part of the legacy
// static-rebuild retirement; a coordinated replacement requires review.
// The checked-in templates keep Queue dispatch opt-in. Production rollout
// uses the separately approved Runtime/Build Variables procedure, not an
// unreviewed change to the audited default. Do not retain arbitrary values.
const QUEUE_ROLLOUT_FLAGS = new Set([
  "QUEUE_DISPATCH_ENABLED",
  "QUEUE_CONTINUATION_ENABLED",
  "QUEUE_YOUTUBE_SYNC_ENABLED"
]);
const QUEUE_ROLLOUT_CONFIGS = new Set([
  "wrangler.toml",
  "workers/fast-jobs/wrangler.toml",
  "workers/content-jobs/wrangler.toml",
  "workers/sync-jobs/wrangler.toml"
]);
// The three existing doorbell consumers are deliberately serialized, with
// a one-second batch timeout (docs/operations/workers.md). Preserve the
// operational contract independently of the provider's broader limits.
const SERIAL_DOORBELL_QUEUES = new Set([
  "flamenode-notification-wake",
  "flamenode-static-rebuild-wake",
  "flamenode-youtube-sync-wake"
]);
const REQUIRED_RETAINED_QUEUES = new Map([
  ["workers/fast-jobs/wrangler.toml", [
    ["queue.producer","NOTIFICATION_WAKE_QUEUE","flamenode-notification-wake"],
    ["queue.consumer","flamenode-notification-wake",null]
  ]],
  ["workers/sync-jobs/wrangler.toml", [
    ["queue.producer","YOUTUBE_SYNC_WAKE_QUEUE","flamenode-youtube-sync-wake"],
    ["queue.producer","NOTIFICATION_WAKE_QUEUE","flamenode-notification-wake"],
    ["queue.consumer","flamenode-youtube-sync-wake",null]
  ]]
]);
// The retained DLQs are also pinned by docs/operations/workers.md. Keep
// their drift separate from topology diagnostics so a reviewer can still
// see all direct/indirect legacy dependencies before rejecting the change.
const REQUIRED_RETAINED_DLQS = new Map([
  ["flamenode-notification-wake","flamenode-notification-dlq"],
  ["flamenode-youtube-sync-wake","flamenode-youtube-sync-dlq"]
]);
// Preserve the data bindings of the retained application and background
// templates. They are still used by the gateway visibility fence, API,
// job dispatch and cleanup. A matching inventory edit is not a migration
// of the corresponding runtime port. KV IDs are placeholders, not identity
// evidence for the actual namespaces. Legacy root bindings are deliberately
// excluded: their coordinated retirement belongs to MIG-0904.
const REQUIRED_RETAINED_DATA_BINDINGS = new Map([
  ["apps/site/wrangler.toml", [
    ["d1.binding","DB","flamenode_db"],
    ["r2.binding","R2_STORAGE","flamenode-storage"],
    ["kv.binding","KV","checked-in placeholder ID"],
    ["kv.binding","VISIBILITY_KV","checked-in placeholder ID"]
  ]],
  ["apps/api/wrangler.toml", [
    ["d1.binding","DB","flamenode_db"],
    ["r2.binding","BUCKET","flamenode-storage"],
    ["kv.binding","KV","checked-in placeholder ID"]
  ]],
  ["workers/fast-jobs/wrangler.toml", [
    ["d1.binding","DB","flamenode_db"],
    ["kv.binding","KV","checked-in placeholder ID"]
  ]],
  ["workers/content-jobs/wrangler.toml", [
    ["d1.binding","DB","flamenode_db"],
    ["r2.binding","R2","flamenode-storage"],
    ["kv.binding","KV","checked-in placeholder ID"]
  ]],
  ["workers/sync-jobs/wrangler.toml", [
    ["d1.binding","DB","flamenode_db"],
    ["r2.binding","R2","flamenode-storage"],
    ["kv.binding","KV","checked-in placeholder ID"]
  ]]
]);
// Retained deployment identities are runtime contracts, not merely labels in
// the editable inventory. The legacy root is intentionally excluded so its
// separate MIG-0904 retirement can still be represented (not authorized).
const REQUIRED_RETAINED_WORKER_TARGETS = [
  ["apps/site/wrangler.toml","flamenode-public-gateway","./src/gateway/index.ts"],
  ["apps/api/wrangler.toml","flamenode-hono-api","./src/index.ts"],
  ["apps/app/wrangler.toml","flamenode-personal",null],
  ["apps/ops/wrangler.toml","flamenode-ops",null],
  ["workers/fast-jobs/wrangler.toml","flamenode-fast-jobs","index.ts"],
  ["workers/content-jobs/wrangler.toml","flamenode-content-jobs","index.ts"],
  ["workers/sync-jobs/wrangler.toml","flamenode-sync-jobs","index.ts"]
];
const EXPECTED_MIGRATIONS_DIR = {
  "wrangler.toml": "migrations",
  "apps/site/wrangler.toml": "../../migrations",
  "apps/api/wrangler.toml": "../../migrations"
};
const EXPECTED_ASSETS = {
  "wrangler.toml": {
    directory: ".open-next/assets", binding: "ASSETS",
    runWorkerFirst: false, notFoundHandling: null
  },
  "apps/site/wrangler.toml": {
    directory: "./dist", binding: "ASSETS",
    runWorkerFirst: true, notFoundHandling: "404-page"
  },
  "apps/app/wrangler.toml": {
    directory: "./dist", binding: null,
    runWorkerFirst: false, notFoundHandling: "single-page-application"
  },
  "apps/ops/wrangler.toml": {
    directory: "./dist", binding: null,
    runWorkerFirst: false, notFoundHandling: "single-page-application"
  }
};
const LOCAL_PROBE_CONFIGS = new Set([
  "apps/site/scripts/queue-cpu-probe/wrangler.jsonc"
]);
const IGNORED_SCAN_DIRS = new Set([
  "node_modules", ".git", ".wrangler", ".astro", ".next", ".open-next",
  "dist", "coverage"
]);
const KNOWN = new Set(["","build","observability","placement","triggers","assets","services","queues.producers",
  "queues.consumers","d1_databases","r2_buckets","kv_namespaces"]);
const ARRAY_SECTIONS = new Set(["services","queues.producers","queues.consumers",
  "d1_databases","r2_buckets","kv_namespaces"]);
// Fail closed on every tracked Wrangler section. Vars are validated and redacted.
const INERT_SECTIONS = new Set(["vars"]);
const ALLOWED_KEYS = {
  "": ["name","main","compatibility_date","compatibility_flags","workers_dev","minify"],
  build: ["command"],
  observability: ["enabled"],
  placement: ["mode"],
  triggers: ["crons"],
  assets: ["directory","binding","run_worker_first","not_found_handling"],
  services: ["binding","service"],
  "queues.producers": ["binding","queue"],
  "queues.consumers": ["queue","dead_letter_queue","max_batch_size",
    "max_batch_timeout","max_retries","retry_delay","max_concurrency"],
  d1_databases: ["binding","database_name","database_id","migrations_dir"],
  r2_buckets: ["binding","bucket_name"],
  kv_namespaces: ["binding","id","preview_id"]
};
const D1_PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const KV_PLACEHOLDER_ID = "00000000000000000000000000000000";
const clean = value => String(value).replaceAll(String.fromCharCode(96),"").trim();
// Markdown cells are normalized once when read. Never normalize the parsed
// Wrangler values: quoted whitespace/backticks are semantically significant,
// and stripping them can incorrectly mark drifted bindings as documented.
const signature = r => [r.config,r.kind,r.setting,r.value].join("|");
const record = (config,kind,setting,value) => ({config,kind,setting,value});

// Scope guard: application and background Workers can each add deployment
// configs independently. Scan both apps/** and workers/**; the one local U07
// probe is allowlisted by exact path and is never treated as a deployment.
export function findUntrackedWorkerConfigs(root) {
  const files=[];
  const scanRoots=["workers","apps"];
  const isWranglerConfigName=name=>/^wrangler\.(?:toml|json|jsonc)$/i.test(name);
  const rootEntries=readdirSync(root,{withFileTypes:true});
  const rootByName=new Map(rootEntries.map(item=>[item.name,item]));
  // Root JSON/JSONC can shadow the legacy TOML. Both apps/ and workers/ are
  // deployment-config namespaces, so neither root may be a symlink.
  for(const item of rootEntries) {
    const folded=item.name.toLowerCase();
    // Case aliases can resolve to the canonical path on case-insensitive
    // filesystems. Reject them everywhere instead of silently skipping a
    // deployment namespace or allowing an alternate config to shadow it.
    if(scanRoots.includes(folded)&&(item.name!==folded||!item.isDirectory())) files.push(item.name);
    // A tracked config must be a regular file. Reject special files (e.g.
    // FIFOs) before readFileSync can block, and flag any alternate root
    // config entry even when it is not a file.
    if(isWranglerConfigName(item.name)&&(item.name!=="wrangler.toml"||!item.isFile())) files.push(item.name);
  }
  function visit(dir,relative) {
    for(const item of readdirSync(dir,{withFileTypes:true})) {
      const local=relative+"/"+item.name;
      if(IGNORED_SCAN_DIRS.has(item.name)) continue;
      // Check configuration-shaped entries before recursing or following
      // any metadata: tracked and allowlisted paths must be regular files.
      if(isWranglerConfigName(item.name)) {
        if(!item.isFile()||(!CONFIGS.includes(local)&&!LOCAL_PROBE_CONFIGS.has(local)))
          files.push(local);
        continue;
      }
      if(item.isDirectory()) visit(resolve(dir,item.name),local);
      else if(item.isSymbolicLink()) {
        // Never traverse links: they can hide external configs or create cycles.
        try {
          if(statSync(resolve(dir,item.name)).isDirectory()) files.push(local);
        } catch {
          files.push(local);
        }
      }
    }
  }
  for(const top of scanRoots) {
    const entry=rootByName.get(top);
    if(entry?.isDirectory()) visit(resolve(root,top),top);
  }
  return [...new Set(files)].sort();
}

function removeComment(line) {
  let quote = "", escape = false;
  for(let i=0;i<line.length;i++) {
    const c = line[i];
    if(escape) {escape=false;continue;}
    if(quote==='"' && c==="\\") {escape=true;continue;}
    if(quote) {if(c===quote) quote="";continue;}
    if(/\s/u.test(c) && c!==" " && c!=="\t") throw Error("invalid TOML whitespace (value redacted)");
    if(c==='"'||c==="'") quote=c;
    else if(c==="#") {
      // Comments are ignored semantically, but still belong to TOML syntax.
      // A malformed comment must not make an invalid file inventory-clean.
      if(/[\u0000-\u0008\u000a-\u001f\u007f]/.test(line.slice(i+1)))
        throw Error("invalid TOML comment character (value redacted)");
      return line.slice(0,i).trim();
    }
  }
  if(quote) throw Error("unclosed TOML string");
  return line.trim();
}
// Decode TOML 1.0 single-line basic strings, not JSON strings: JSON permits
// \/" escapes that Wrangler rejects. Keep diagnostics redacted for [vars].
function basicString(value) {
  const raw=value.slice(1,-1), escapes={
    '"':'"', '\\':'\\', b:'\b', t:'\t', n:'\n', f:'\f', r:'\r'
  };
  let out="";
  for(let i=0;i<raw.length;i++) {
    const ch=raw[i];
    // TOML 1.0 permits a literal horizontal tab in a single-line string.
    if(ch==='"' || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(ch))
      throw Error("invalid TOML quoted string");
    if(ch!=="\\") {out+=ch;continue;}
    const esc=raw[++i];
    if(Object.hasOwn(escapes,esc)) {out+=escapes[esc];continue;}
    if(esc==="u" || esc==="U") {
      const width=esc==="u"?4:8, digits=raw.slice(i+1,i+1+width);
      if(digits.length!==width || !/^[0-9a-fA-F]+$/.test(digits))
        throw Error("invalid TOML quoted string");
      const cp=Number.parseInt(digits,16);
      if(cp>0x10ffff || (cp>=0xd800 && cp<=0xdfff))
        throw Error("invalid TOML quoted string");
      out+=String.fromCodePoint(cp);
      i+=width;
      continue;
    }
    throw Error("invalid TOML quoted string");
  }
  return out;
}
function scalar(value) {
  if(value.startsWith('"') && value.endsWith('"')) return basicString(value);
  if(value.startsWith("'") && value.endsWith("'")) {
    const inner=value.slice(1,-1);
    if(/['\u0000-\u0008\u000a-\u001f\u007f]/.test(inner)) throw Error("invalid TOML literal string");
    return inner;
  }
  // TOML decimal integers allow either sign but no leading zeros (01 / +01 / -01).
  if(/^[+-]?(?:0|[1-9]\d*)$/.test(value)) {
    // TOML supports 64-bit integers, but JavaScript Number rounds values
    // above MAX_SAFE_INTEGER. Never silently treat distinct Queue limits
    // as the same documented value after a lossy conversion.
    const number=Number(value);
    if(!Number.isSafeInteger(number))
      throw Error("unsafe TOML integer (value redacted)");
    return number;
  }
  if(value==="true"||value==="false") return value==="true";
  throw Error("unsupported TOML value (redacted)");
}
function decode(value) {
  if(!value.startsWith("[")) return scalar(value);
  if(!value.endsWith("]")) throw Error("unsupported multiline TOML array");
  const inner=value.slice(1,-1).trim();
  if(!inner) return [];
  // Only single-line arrays of strings are supported. Walk delimiters
  // explicitly instead of comparing whitespace-stripped token strings.
  // TOML allows one trailing comma after the final element, not holes.
  const token=/"(?:[^"\\]|\\.)*"|'[^']*'/y;
  const values=[];
  let offset=0;
  const skipSpace=()=>{
    while(inner[offset]===" "||inner[offset]==="\t") offset++;
  };
  while(offset<inner.length) {
    token.lastIndex=offset;
    const match=token.exec(inner);
    if(!match) throw Error("unsupported TOML array");
    values.push(scalar(match[0]));
    offset=token.lastIndex;
    skipSpace();
    if(offset===inner.length) return values;
    if(inner[offset++]!==",") throw Error("unsupported TOML array");
    skipSpace();
  }
  return values;
}
function required(fields,key,where) {
  if(typeof fields[key]!=="string" || !fields[key]) throw Error(where+": missing "+key);
  return fields[key];
}
export function extractConfigRows(source,config) {
  if(!CONFIGS.includes(config)) throw Error("unsupported config: "+config);
  // Injected sources must satisfy the same Unicode scalar boundary as
  // files decoded from strict UTF-8. Valid supplementary characters remain.
  if(typeof source!=="string" || /[\uD800-\uDFFF]/u.test(source))
    throw Error(config+": invalid TOML Unicode source (value redacted)");
  // TOML bare keys may equal Object.prototype names. Store fields in
  // dictionaries without inherited setters so duplicate and Env collision
  // checks also see __proto__ as an ordinary own property.
  const blocks=[{section:"",fields:Object.create(null),line:1}];
  const singletonSections=new Set();
  source.split(/\r?\n/).forEach((raw,index)=>{
    let line;
    try {line=removeComment(raw);} catch(e){throw Error(config+":"+(index+1)+": "+e.message);}
    if(!line) return;
    if(line.startsWith("[")) {
      const m=/^(\[\[?)[ \t]*([\w-]+(?:[ \t]*\.[ \t]*[\w-]+)*)[ \t]*(\]\]?)$/.exec(line);
      if(!m || (m[1].length!==m[3].length)) throw Error(config+":"+(index+1)+": invalid section");
      // TOML allows horizontal whitespace around bare table-key segments.
      // Canonicalize before the existing section shape and duplicate checks.
      const section=m[2].replace(/[ \t]/g,"");
      // Unknown binding families must report "unreviewed", even when
      // declared as [[arrays]]; allow known sections only in their own shape.
      if(!KNOWN.has(section) && !INERT_SECTIONS.has(section))
        throw Error(config+":"+(index+1)+": unreviewed TOML section "+section);
      if(ARRAY_SECTIONS.has(section) && m[1]!=="[[")
        throw Error(config+":"+(index+1)+": expected array section "+section);
      if(!ARRAY_SECTIONS.has(section) && m[1]!=="[")
        throw Error(config+":"+(index+1)+": expected singleton section "+section);
      // Static-only SPA templates have no runtime Worker to own these resources.
      // Updating the inventory alongside the config must not waive that boundary.
      if(STATIC_ONLY_CONFIGS.has(config) && (ARRAY_SECTIONS.has(section) || section==="triggers"))
        throw Error(config+":"+(index+1)+": static-only template cannot declare runtime section "+section+" (review required)");
      if(m[1]==="[") {
        if(singletonSections.has(section))
          throw Error(config+":"+(index+1)+": duplicate TOML section "+section);
        singletonSections.add(section);
      }
      blocks.push({section:section,fields:Object.create(null),line:index+1});
      return;
    }
    const block=blocks.at(-1), m=/^([A-Za-z_][\w-]*)\s*=\s*(.+)$/.exec(line);
    if(!m) {
      if(KNOWN.has(block.section) || block.section==="vars")
        throw Error(config+":"+(index+1)+": unsupported syntax (value redacted)");
      return;
    }
    if(KNOWN.has(block.section)) {
      if(!ALLOWED_KEYS[block.section]?.includes(m[1]))
        throw Error(config+":"+(index+1)+": unreviewed "+block.section+" key "+m[1]);
      if(Object.hasOwn(block.fields,m[1])) throw Error(config+":"+(index+1)+": duplicate "+m[1]);
      try {block.fields[m[1]]=decode(m[2].trim());}
      catch(e){throw Error(config+":"+(index+1)+": "+e.message);}
    } else if(block.section==="vars") {
      // Wrangler vars and bindings share the Worker Env namespace.
      // Values are not part of the resource inventory, but malformed TOML
      // must never pass this CI gate. Validate without storing or echoing it.
      if(Object.hasOwn(block.fields,m[1]))
        throw Error(config+":"+(index+1)+": duplicate vars key "+m[1]);
      let value;
      try {value=decode(m[2].trim());}
      catch {throw Error(config+":"+(index+1)+": invalid vars TOML value (redacted)");}
      if(QUEUE_ROLLOUT_FLAGS.has(m[1]) &&
          (!QUEUE_ROLLOUT_CONFIGS.has(config)||value!=="0"))
        throw Error(config+":"+(index+1)+": unexpected Queue rollout flag "+m[1]+" (value redacted; review required)");
      block.fields[m[1]]=true;
    }
  });
  const rows=[];
  blocks.forEach(({section,fields:d,line})=>{
    const where=config+":"+line+" ["+section+"]";
    const req=k=>required(d,k,where);
    const add=(kind,key,value)=>rows.push(record(config,kind,key,value));
    if(section==="") {
      // Runtime compatibility options are not resource rows. A matching
      // inventory must not waive a runtime upgrade or silently remove Node
      // compatibility / public-fetch restrictions.
      const expectedFlags=APP_CONFIGS.has(config)||config==="wrangler.toml"
        ? ["nodejs_compat","global_fetch_strictly_public"] : ["nodejs_compat"];
      if(d.compatibility_date!=="2026-07-21")
        throw Error(where+": unexpected compatibility_date (review required)");
      if(!Array.isArray(d.compatibility_flags)||
          d.compatibility_flags.length!==expectedFlags.length||
          !expectedFlags.every(flag=>d.compatibility_flags.includes(flag)))
        throw Error(where+": unexpected compatibility_flags (review required)");
      // `workers_dev` controls Worker preview-host exposure. Even though it
      // is not one of the 51 inventory records, silently changing its presence
      // or value during migration must require explicit route review.
      if(config==="wrangler.toml") {
        if(d.workers_dev!==true)
          throw Error(where+": expected root workers_dev = true (review required)");
      } else if(APP_CONFIGS.has(config)) {
        if(d.workers_dev!==false)
          throw Error(where+": expected app-template workers_dev = false (review required)");
      } else if(Object.hasOwn(d,"workers_dev")) {
        throw Error(where+": unexpected background workers_dev (review required)");
      }
      // Script-bearing templates must preserve the tracked size-reduction
      // setting. A matching binding ledger is not a script-upload size check.
      if(STATIC_ONLY_CONFIGS.has(config)) {
        if(Object.hasOwn(d,"minify"))
          throw Error(where+": unexpected static-only minify (review required)");
      } else if(d.minify!==true) {
        throw Error(where+": expected minify = true (review required)");
      }
      if("name" in d) add("worker.name","name",req("name"));
      if("main" in d) add("worker.main","main",req("main"));
    } else if(section==="build") {
      // A commented-out or replaced Workers Builds guard must not pass the
      // inventory CI just because the rest of the bindings still match.
      if(config!=="wrangler.toml")
        throw Error(where+": unreviewed background Worker build section");
      if(d.command!=="node scripts/workers-ci-wrangler-guard.mjs")
        throw Error(where+": expected guarded build.command (review required)");
    } else if(section==="observability") {
      // Source-side observability should not be disabled or made syntactically
      // invalid without a dedicated Worker operations review.
      if(!OBSERVABILITY_CONFIGS.has(config)||d.enabled!==true)
        throw Error(where+": unexpected or disabled observability section (review required)");
    } else if(section==="placement") {
      // Only the existing web template has Smart Placement. Adding or changing
      // background placement requires a separate CPU/latency review.
      if(config!=="wrangler.toml" || d.mode!=="smart")
        throw Error(where+": unexpected placement.mode (review required)");
    } else if(section==="triggers") {
      if(!Array.isArray(d.crons)) throw Error(where+": missing crons array");
      d.crons.forEach(v=>{
        if(typeof v!=="string"||!v) throw Error(where+": invalid cron");
        add("cron","triggers.crons",v);
      });
    } else if(section==="assets") {
      const expected=EXPECTED_ASSETS[config];
      if(!expected) throw Error(where+": unexpected assets section (review required)");
      if(d.directory!==expected.directory)
        throw Error(where+": unexpected assets.directory (review required)");
      if(d.run_worker_first!==expected.runWorkerFirst)
        throw Error(where+": unexpected assets.run_worker_first (review required)");
      if(expected.notFoundHandling===null) {
        if(Object.hasOwn(d,"not_found_handling"))
          throw Error(where+": unexpected assets.not_found_handling (review required)");
      } else if(d.not_found_handling!==expected.notFoundHandling) {
        throw Error(where+": unexpected assets.not_found_handling (review required)");
      }
      if(expected.binding!==null) {
        if(req("binding")!==expected.binding)
          throw Error(where+": unexpected assets.binding (review required)");
        add("asset.binding",req("binding"),req("directory"));
      } else if(Object.hasOwn(d,"binding")) {
        throw Error(where+": static-only assets must not declare a binding (review required)");
      }
    }
    else if(section==="services") add("service.binding",req("binding"),req("service"));
    else if(section==="queues.producers") add("queue.producer",req("binding"),req("queue"));
    else if(section==="queues.consumers") {
      const name=req("queue"), dlq=req("dead_letter_queue");
      const keys=["max_batch_size","max_batch_timeout","max_retries","retry_delay","max_concurrency"];
      if(!keys.every(k=>Number.isSafeInteger(d[k])))
        throw Error(where+": missing consumer batch/timeout/retry/delay/concurrency");
      // Invalid zero/negative delivery limits are not valid operational
      // settings and must not become an "approved" inventory baseline.
      if(d.max_batch_size<1||d.max_batch_timeout<0||d.max_retries<0||
          d.retry_delay<0||d.max_concurrency<1)
        throw Error(where+": invalid consumer limit range (review required)");
      // Documented Workers Free/Paid Queue limits (source-only; not account
      // quota evidence): https://developers.cloudflare.com/queues/platform/limits/
      if(d.max_batch_size>100||d.max_batch_timeout>60||d.max_retries>100||
          d.retry_delay>86400||d.max_concurrency>250)
        throw Error(where+": consumer limit exceeds documented maximum (review required)");
      if(SERIAL_DOORBELL_QUEUES.has(name) &&
          (d.max_concurrency!==1||d.max_batch_timeout!==1))
        throw Error(where+": existing doorbell consumer requires concurrency 1 and timeout 1 (review required)");
      add("queue.consumer",name,"DLQ "+dlq+"; batch "+d.max_batch_size+"; timeout "+d.max_batch_timeout+
        "; retry "+d.max_retries+"; delay "+d.retry_delay+"; concurrency "+d.max_concurrency);
    } else if(section==="d1_databases") {
      // Tracked templates must not embed a real D1 database identifier.
      // Production uses separately generated config, never printed here.
      if(req("database_id")!==D1_PLACEHOLDER_ID)
        throw Error(where+": non-placeholder D1 identifier in tracked config (redacted)");
      const expectedMigrationsDir=Object.hasOwn(EXPECTED_MIGRATIONS_DIR,config)
        ? EXPECTED_MIGRATIONS_DIR[config] : null;
      if(expectedMigrationsDir===null
          ? Object.hasOwn(d,"migrations_dir")
          : d.migrations_dir!==expectedMigrationsDir)
        throw Error(where+": unexpected D1 migrations_dir (review required)");
      add("d1.binding",req("binding"),req("database_name"));
    }
    else if(section==="r2_buckets") add("r2.binding",req("binding"),req("bucket_name"));
    else if(section==="kv_namespaces") {
      if(req("id")!==KV_PLACEHOLDER_ID ||
          ("preview_id" in d && d.preview_id!==KV_PLACEHOLDER_ID))
        throw Error(where+": non-placeholder KV identifier in tracked config (redacted)");
      // Only the three background Worker templates explicitly declare a
      // placeholder preview_id. Legacy web and app templates omit it.
      if(Object.hasOwn(d,"preview_id")!==KV_PREVIEW_CONFIGS.has(config))
        throw Error(where+": unexpected KV preview_id presence (review required)");
      add("kv.binding",req("binding"),"checked-in placeholder ID");
    }
  });
  const seen=new Set();
  const bindingKinds=new Set(["asset.binding","service.binding","queue.producer",
    "d1.binding","r2.binding","kv.binding"]);
  const bindingNames=new Map();
  for(const {section,fields} of blocks) {
    if(section!=="vars") continue;
    for(const name of Object.keys(fields)) {
      if(bindingNames.has(name))
        throw Error(config+": duplicate vars key "+name);
      bindingNames.set(name,"vars");
    }
  }
  rows.forEach(r=>{
    const key=[r.config,r.kind,r.setting,r.kind==="cron"?r.value:""].join("|");
    if(seen.has(key)) throw Error("duplicate declaration: "+key);
    seen.add(key);
    // A Worker Env key must belong to exactly one binding, regardless of
    // whether the duplicate belongs to a different binding family. Queue
    // consumers only declare queue names, not Env keys.
    if(bindingKinds.has(r.kind)) {
      const previous=bindingNames.get(r.setting);
      if(previous)
        throw Error(config+": binding name collision "+r.setting+
          " ("+previous+" and "+r.kind+")");
      bindingNames.set(r.setting,r.kind);
    }
  });
  if(QUEUE_ROLLOUT_CONFIGS.has(config)) {
    const vars=blocks.find(x=>x.section==="vars")?.fields;
    for(const flag of QUEUE_ROLLOUT_FLAGS) {
      if(!vars||!Object.hasOwn(vars,flag))
        throw Error(config+": missing Queue rollout flag "+flag+" (review required)");
    }
  }
  if(config==="wrangler.toml" && !blocks.some(x=>x.section==="build"))
    throw Error(config+": missing guarded [build] section");
  const hasObservability=blocks.some(x=>x.section==="observability");
  if(hasObservability!==OBSERVABILITY_CONFIGS.has(config))
    throw Error(config+": missing or unexpected [observability] section (review required)");
  const hasAssets=blocks.some(x=>x.section==="assets");
  if(hasAssets!==Object.hasOwn(EXPECTED_ASSETS,config))
    throw Error(config+": missing or unexpected [assets] section (review required)");
  if(config==="wrangler.toml" && !blocks.some(x=>x.section==="placement"))
    throw Error(config+": missing [placement] section (review required)");
  const requiredCron=REQUIRED_BACKGROUND_CRONS.get(config);
  if(requiredCron!==undefined &&
     !rows.some(r=>r.kind==="cron"&&r.value===requiredCron))
    throw Error(config+": missing retained background Cron schedule (review required)");
  for(const [kind,setting,value] of REQUIRED_RETAINED_QUEUES.get(config)??[]) {
    if(!rows.some(r=>r.kind===kind&&r.setting===setting&&(value===null||r.value===value)))
      throw Error(config+": missing retained background Queue contract "+kind+" "+setting+" (review required)");
  }
  for(const [kind,setting,value] of REQUIRED_RETAINED_DATA_BINDINGS.get(config)??[]) {
    if(!rows.some(r=>r.kind===kind&&r.setting===setting&&r.value===value))
      throw Error(config+": missing retained data binding contract "+kind+" "+setting+" (review required)");
  }
  const expectedMainCount=STATIC_ONLY_CONFIGS.has(config)?0:1;
  if(rows.filter(x=>x.kind==="worker.name").length!==1||
     rows.filter(x=>x.kind==="worker.main").length!==expectedMainCount)
    throw Error(config+": expected one worker name and "+expectedMainCount+" main declarations");
  return rows;
}
export function readInventoryRows(markdown) {
  // Read only the first inventory table. Later subsection tables are
  // explanatory decision proposals, not Wrangler declaration records.
  const normalized=markdown.replace(/\r\n/g,"\n");
  const sectionOne=[...normalized.matchAll(/^ {0,3}## 1\. Tracked code-side inventory[ \t]*$/gm)];
  const sectionTwo=[...normalized.matchAll(/^ {0,3}## 2\. Production traffic and usage observation — MIG-0901 only[ \t]*$/gm)];
  // Only one ordered pair of canonical headings can delimit the ledger.
  // An inline mention, duplicate section or missing production section
  // must not silently narrow the set of audited rows.
  if(sectionOne.length!==1 || sectionTwo.length!==1 ||
      sectionOne[0].index>=sectionTwo[0].index)
    throw Error("inventory sections 1 and 2 required exactly once in order");
  const sectionBody=normalized.slice(sectionOne[0].index+sectionOne[0][0].length,sectionTwo[0].index);
  // A second count marker must not be hidden by an intervening Markdown heading.
  const markers=sectionBody.split("\n").filter(line=>
    line.trim().startsWith("**Counts (tracked source only):**"));
  if(markers.length>1) throw Error("inventory table count marker must be unique");
  // Only the explicitly documented U03 proposal may end the audited section.
  // An arbitrary new heading cannot hide damaged declaration rows.
  const firstSubheading=/^ {0,3}#{2,6}[ \t]+.*$/m.exec(sectionBody);
  if(firstSubheading && firstSubheading[0].trim()!=="### U03 — DEV_ONLY `/dev/ui-surfaces`: decision options, not a cutover")
    throw Error("unexpected inventory subsection before U03 proposal (review required)");
  const body=firstSubheading?sectionBody.slice(0,firstSubheading.index):sectionBody;
  if(!body) throw Error("inventory sections 1 and 2 required");
  // All nonblank lines between the table header and the audited count marker
  // belong to the table. Filtering only pipe-prefixed lines silently discards
  // a damaged ledger record when its leading pipe was accidentally removed.
  const sourceLines=body.split("\n");
  const headerIndex=sourceLines.findIndex(line=>line.trim().startsWith("| Config | Kind |"));
  // The count marker is the only table terminator and must be unique. Taking
  // the first of several would let an early or duplicated marker hide a
  // pipe-less damaged row between it and the real terminator (fail-open).
  const countIndexes=sourceLines.flatMap((line,index)=>
    line.trim().startsWith("**Counts (tracked source only):**")?[index]:[]);
  if(countIndexes.length>1) throw Error("inventory table count marker must be unique");
  const countIndex=countIndexes.length?countIndexes[0]:-1;
  if(headerIndex<0 || countIndex<=headerIndex) throw Error("inventory table boundaries missing");
  const tableLines=sourceLines.slice(headerIndex,countIndex).filter(line=>line.trim());
  for(const [index,line] of tableLines.entries()) {
    const cellLine=line.trim();
    if(!cellLine.startsWith("|") || !cellLine.endsWith("|"))
      throw Error("invalid inventory row "+Math.max(1,index-1)+": missing table boundary");
  }
  // Preserve the existing audit of stray/duplicate pipe rows later in the
  // same section (before the next heading), including rows after the count
  // paragraph. Only the pre-count region is required to be all table rows.
  const lines=sourceLines.filter(line=>line.trim().startsWith("|"));
  const head=lines[0]?.split("|").slice(1,-1).map(clean).join("|");
  if(head!=="Config|Kind|Setting / binding|Value / resource|移行後の担当（Worker / MIG）|退役 MIG")
    throw Error("inventory table header mismatch");
  if(!/^\|(?:\s*:?-{3,}:?\s*\|){6}\s*$/.test(lines[1]??"")) throw Error("bad table separator");
  const seen=new Set();
  const rows=lines.slice(2).map((line,i)=>{
    const cols=line.split("|").slice(1,-1).map(clean);
    if(cols.length!==6||cols.some(v=>!v)) throw Error("invalid inventory row "+(i+1));
    if(!CONFIGS.includes(cols[0])) throw Error("untracked inventory config: "+cols[0]);
    const r={...record(cols[0],cols[1],cols[2],cols[3]),owner:cols[4],retirement:cols[5]};
    const key=[r.config,r.kind,r.setting,r.kind==="cron"?r.value:""].join("|");
    if(seen.has(key)) throw Error("duplicate inventory row: "+key);
    seen.add(key);
    return r;
  });
  // Keep the duplicate-row diagnostic above, but never accept a moved
  // declaration as a table row after the count marker has ended the table.
  if(sourceLines.slice(countIndex+1).some(line=>line.trim().startsWith("|")))
    throw Error("inventory row after count marker");
  return rows;
}
function readStrictUtf8Source(base,file,kind) {
  const bytes=readFileSync(resolve(base,file));
  // Buffer's utf8 decoding silently replaces malformed bytes. In a
  // comment or an inert var this could leave every inventory row intact.
  // Preserve BOM handling for the existing TOML grammar checks.
  try {return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);}
  catch {throw Error(file+": invalid "+kind+" UTF-8 (value redacted)");}
}
export function checkResidualInventory({root,markdown,sources}={}) {
  const base=resolve(root??dirname(dirname(fileURLToPath(import.meta.url))));
  const untracked=findUntrackedWorkerConfigs(base);
  if(untracked.length) throw Error("unreviewed Worker Wrangler configs: "+untracked.join(", "));
  // Lossy decoding can erase an unresolved disposition marker without
  // changing any declaration signature. Validate the ledger bytes too.
  const docs=readInventoryRows(markdown??readStrictUtf8Source(base,"docs/migration/RESIDUAL_INVENTORY.md","Markdown"));
  const code=CONFIGS.flatMap(file=>extractConfigRows(sources?.[file]??readStrictUtf8Source(base,file,"TOML"),file));
  // MIG-0908 / PHASE_8_9_SPEC: enforce the project's Free Tier
  // design ceiling even when a changed inventory matches the source.
  // Count expressions, not firings or distinct expression strings:
  // two Workers with the same schedule consume two declarations.
  // This is a lower bound for account usage, never a provider quota pass.
  const cronCount=code.filter(r=>r.kind==="cron").length;
  const maxTrackedCronExpressions=5;
  if(cronCount>maxTrackedCronExpressions)
    throw Error("tracked Cron expression budget exceeded: "+cronCount+" > "+maxTrackedCronExpressions+" (MIG-0908; review required)");
  // Two templates deploying the same named Worker are not independent
  // retirement targets, even if both names are documented in the ledger.
  const workerNames=new Set();
  for(const row of code) {
    if(row.kind!=="worker.name") continue;
    if(workerNames.has(row.value)) throw Error("duplicate Worker deployment name (MIG-0908; review required)");
    workerNames.add(row.value);
  }
  // Keep the duplicate-name diagnostic above: duplicates are invalid even
  // before the retained deployment identity contract is considered.
  for(const [config,name,main] of REQUIRED_RETAINED_WORKER_TARGETS) {
    if(!code.some(r=>r.config===config&&r.kind==="worker.name"&&r.value===name))
      throw Error(config+": unexpected retained Worker deployment name (review required)");
    if(main!==null&&!code.some(r=>r.config===config&&r.kind==="worker.main"&&r.value===main))
      throw Error(config+": unexpected retained Worker entrypoint (review required)");
  }
  // A Queue can have only one attached consumer Worker at a time. Multiple
  // producers remain valid. A staged handoff requires separate review.
  const consumerOwners=new Map();
  const deadLetterDestinations=new Map();
  for(const row of code) {
    if(row.kind!=="queue.consumer") continue;
    const previous=consumerOwners.get(row.setting);
    if(previous)
      throw Error("duplicate Queue consumer across tracked templates (MIG-0908; review required): "+row.setting+
        " ("+previous+" and "+row.config+")");
    consumerOwners.set(row.setting,row.config);
    // extractConfigRows emits this exact suffix from bounded integers.
    // Anchor the suffix instead of matching a prefix of a resource name.
    const receipt=/^DLQ ([\s\S]+); batch \d+; timeout \d+; retry \d+; delay \d+; concurrency \d+$/.exec(row.value);
    if(!receipt) throw Error("invalid Queue dead-letter receipt (MIG-0908)");
    deadLetterDestinations.set(row.setting,receipt[1]);
  }
  // A dead-letter destination is allowed to be another tracked Queue only
  // when the resulting source graph is acyclic. A self-loop or cycle can
  // return failed doorbells to the same delivery path during a handoff.
  // Ledger edits do not change this topology. Unknown external targets
  // terminate the source-only walk; account topology still needs evidence.
  const checkedQueues=new Set();
  for(const start of deadLetterDestinations.keys()) {
    const visiting=new Set();
    let current=start;
    while(deadLetterDestinations.has(current)&&!checkedQueues.has(current)) {
      if(visiting.has(current))
        throw Error("cyclic Queue dead-letter topology (MIG-0908; review required)");
      visiting.add(current);
      current=deadLetterDestinations.get(current);
    }
    for(const name of visiting) checkedQueues.add(name);
  }
  const retainedQueueDlqDrifts=[];
  for(const [queue,expected] of REQUIRED_RETAINED_DLQS) {
    const actual=deadLetterDestinations.get(queue);
    if(actual!==expected) retainedQueueDlqDrifts.push({config:consumerOwners.get(queue),queue,expected,actual});
  }
  const documentation=new Set(docs.map(signature)), declaration=new Set(code.map(signature));
  // A target template is not necessarily independent of CURRENT. Derive
  // direct dependencies from source, not from free-form retirement cells.
  // Keep the historical name too: renaming the root source is not evidence
  // that a previously deployed flamenode-web service has been retired.
  const legacyNames=new Set(["flamenode-web",
    code.find(r=>r.config==="wrangler.toml"&&r.kind==="worker.name").value]);
  const nonRootServices=code.filter(r=>r.config!=="wrangler.toml"&&
    r.kind==="service.binding");
  const legacyServiceDependencies=nonRootServices.filter(r=>legacyNames.has(r.value));
  // A binding to another retained Worker can still require CURRENT through
  // that Worker's own service bindings. Traverse the reverse source graph
  // from the historical/current root identities. Visited Worker names make
  // cycles terminate, without treating an unrelated cycle as a dependency.
  const workerNameByConfig=new Map(code.filter(r=>r.kind==="worker.name")
    .map(r=>[r.config,r.value]));
  const serviceCallersByTarget=new Map();
  for(const row of nonRootServices) {
    if(!serviceCallersByTarget.has(row.value)) serviceCallersByTarget.set(row.value,[]);
    serviceCallersByTarget.get(row.value).push(workerNameByConfig.get(row.config));
  }
  const reachesLegacyService=new Set(legacyNames);
  const pendingServices=[...legacyNames];
  for(let i=0;i<pendingServices.length;i++) {
    for(const caller of serviceCallersByTarget.get(pendingServices[i])??[]) {
      if(reachesLegacyService.has(caller)) continue;
      reachesLegacyService.add(caller);
      pendingServices.push(caller);
    }
  }
  const indirectLegacyServiceDependencies=nonRootServices.filter(r=>
    !legacyNames.has(r.value)&&reachesLegacyService.has(r.value));
  // The legacy static rebuild pair must remain a retirement dependency
  // even if a ledger cell says retired or DONE. Inspect all tracked producers
  // and consumers, including a consumer whose DLQ is the historical resource.
  // Use the exact parsed dead-letter resource rather than a name prefix.
  const legacyQueueNames=new Set(["flamenode-static-rebuild-wake","flamenode-static-rebuild-dlq"]);
  const legacyQueueDependencies=code.filter(r=>
    (r.kind==="queue.producer" && legacyQueueNames.has(r.value)) ||
    (r.kind==="queue.consumer" && (legacyQueueNames.has(r.setting) ||
      legacyQueueNames.has(deadLetterDestinations.get(r.setting)))));
  // A retained producer/consumer may still depend on a retiring Queue
  // through one or more tracked dead-letter hops. Walk the reverse graph
  // from both legacy names; each tracked edge is visited at most once.
  // Preserve the existing direct-dependency report as a separate field.
  const upstreamByDestination=new Map();
  for(const [queue,destination] of deadLetterDestinations) {
    if(!upstreamByDestination.has(destination)) upstreamByDestination.set(destination,[]);
    upstreamByDestination.get(destination).push(queue);
  }
  const reachesLegacy=new Set(legacyQueueNames);
  const pending=[...legacyQueueNames];
  for(let i=0;i<pending.length;i++) {
    for(const upstream of upstreamByDestination.get(pending[i])??[]) {
      if(reachesLegacy.has(upstream)) continue;
      reachesLegacy.add(upstream);
      pending.push(upstream);
    }
  }
  const directQueueSignatures=new Set(legacyQueueDependencies.map(signature));
  const indirectLegacyQueueDependencies=code.filter(r=>
    !directQueueSignatures.has(signature(r)) &&
    ((r.kind==="queue.producer" && reachesLegacy.has(r.value)) ||
      (r.kind==="queue.consumer" && reachesLegacy.has(r.setting))));
  const legacyDependencySignatures=new Set([
    ...legacyServiceDependencies,...indirectLegacyServiceDependencies,
    ...legacyQueueDependencies,...indirectLegacyQueueDependencies
  ].map(signature));
  return {
    missing:code.filter(r=>!documentation.has(signature(r))),
    stale:docs.filter(r=>!declaration.has(signature(r))),
    unknown:docs.filter(r=>r.owner.includes("未定")||r.retirement.includes("未定")||
      legacyDependencySignatures.has(signature(r))),
    legacyServiceDependencies,
    indirectLegacyServiceDependencies,
    legacyQueueDependencies,
    indirectLegacyQueueDependencies,
    retainedQueueDlqDrifts,
    declaredCount:code.length,documentedCount:docs.length
  };
}
export function hasBlockingInventoryDrift(report) {
  return report.missing.length>0||report.stale.length>0||report.retainedQueueDlqDrifts.length>0;
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const r=checkResidualInventory();
    r.missing.forEach(x=>console.error("MISSING: "+signature(x)));
    r.stale.forEach(x=>console.error("STALE: "+signature(x)));
    if(r.unknown.length) console.warn("WARN: "+r.unknown.length+" unresolved entries (MIG-0901)");
    if(r.legacyServiceDependencies.length)
      console.warn("WARN: "+r.legacyServiceDependencies.length+
        " direct service references to legacy web Worker (source only; MIG-0901 retirement NOT_VERIFIED)");
    if(r.indirectLegacyServiceDependencies.length)
      console.warn("WARN: "+r.indirectLegacyServiceDependencies.length+
        " indirect service references to legacy web Worker (source only; MIG-0901 retirement NOT_VERIFIED)");
    if(r.legacyQueueDependencies.length)
      console.warn("WARN: "+r.legacyQueueDependencies.length+
        " direct legacy static-rebuild Queue references (source only; MIG-0907 retirement NOT_VERIFIED)");
    if(r.indirectLegacyQueueDependencies.length)
      console.warn("WARN: "+r.indirectLegacyQueueDependencies.length+
        " indirect legacy static-rebuild Queue references via tracked DLQ edges (source only; MIG-0907 retirement NOT_VERIFIED)");
    for(const drift of r.retainedQueueDlqDrifts)
      console.error("FAIL: retained Queue DLQ contract "+drift.config+" "+drift.queue+" (expected "+drift.expected+"; review required)");
    if(hasBlockingInventoryDrift(r)) process.exitCode=1;
    else console.log("PASS: "+r.declaredCount+" tracked config records");
  } catch(e){console.error("FAIL residual inventory: "+e.message);process.exitCode=1;}
}
