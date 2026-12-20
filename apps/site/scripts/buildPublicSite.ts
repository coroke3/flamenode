/** MIG-0509: build-only public snapshot → Astro static assets pipeline.
 * Never deploys, writes D1/R2 or accesses production Cloudflare configuration.
 * Credentials are used only during snapshot generation and are removed from child process env.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {fileURLToPath, pathToFileURL} from "node:url";
import {main as produceMain, type SnapshotInventoryReport} from "./produceSnapshots.ts";
import type {D1ReadReceipt} from "./readPublicData.ts";
import {publishApiArtifacts, type ApiArtifactBucket, type ApiArtifactPublishReport} from "./publishApiArtifacts.ts";

const REPO=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"../../..");
const SNAPSHOT_DIR_PREFIX="flamenode-public-build-";
export const STATIC_ASSET_CAPACITY_TARGET_FILES = 16_000;
const USAGE="usage: buildPublicSite.ts (--sqlite FILE|--sql-dump FILE|--d1-api) [--trending-file FILE|--trending-r2] [--now SEC] [--generation ID] [--publish-api-artifacts (injected nonproduction R2 bucket required)]";
export interface BuildCommand {
  command:string; args:string[]; env:NodeJS.ProcessEnv;
}
export interface StaticAssetReport {
  totalFiles:number;
  largestAssetBytes:number;
  maxAssetBytes:number;
  maxAllowed:number;
  warnThreshold:number;
  margin:number;
  status:"OK"|"WARNING"|"EXCEEDED";
  breakdown:Record<string,number>;
}
export interface BuildReport {
  keys:number; bytes:number; d1Statements:number; d1ResponseBytes:number|null;
  /** Per-build D1 row counts from REST meta; null when any scoped metric is unavailable. */
  d1RowsRead:number|null; d1RowsWritten:number|null;
  d1ReadReceipts:D1ReadReceipt[];
  inventory:SnapshotInventoryReport;
  mirrorTables:Record<string,{statements:number;rows:number;pageRows:number[]}>;
  staticAssets:StaticAssetReport;
  /** Per-build 80% file-count target; not an account-wide Free Tier acceptance. */
  staticAssetCapacity80:{maxFiles:number;margin:number;status:"WITHIN_TARGET"|"OVER_TARGET"};
  elapsedMs:number;
  buildElapsedMs:number; generation:string; snapshotDir?:string;
  /** Present only for an explicitly requested, injected nonproduction R2 publication. */
  apiArtifactPublish?:ApiArtifactPublishReport;
}
export function buildPublicSiteArgs(argv:readonly string[], env:Record<string,string|undefined>=process.env):string[] {
  if(argv.includes("--out"))throw new Error("buildPublicSite manages its own temporary snapshot directory");
  const local=argv.includes("--sqlite")||argv.includes("--sql-dump");
  const generationIndex=argv.indexOf("--generation");
  const generation=generationIndex<0?(env.WORKERS_CI_COMMIT_SHA || (local?"local-fixture":undefined)):undefined;
  if(generationIndex<0&&!generation)throw new Error(USAGE);
  return generationIndex<0?[...argv,"--generation",generation!]:[...argv];
}
export function safeBuildEnv(original:NodeJS.ProcessEnv,snapshotDir:string,generation:string):NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv={...original};
  // Windows resolves environment names case-insensitively. Remove every
  // spelling of these managed keys before assigning a single canonical key.
  // In particular, a lower-case inherited rules path must not survive when
  // the current build has no rules artifact. Apply on every host so injected
  // env objects have the same deterministic contract as native process.env.
  const managedKeys = new Set([
    "FLAMENODE_SNAPSHOT_DIR", "FLAMENODE_SNAPSHOT_MANIFEST_FILE",
    "FLAMENODE_SNAPSHOT_GENERATION", "FLAMENODE_RULES_SNAPSHOT_FILE",
  ]);
  for (const key of Object.keys(env)) {
    if (managedKeys.has(key.toUpperCase())) delete env[key];
  }
  env.FLAMENODE_SNAPSHOT_DIR=snapshotDir;
  env.FLAMENODE_SNAPSHOT_MANIFEST_FILE=path.join(snapshotDir,"manifest.json");
  env.FLAMENODE_SNAPSHOT_GENERATION=generation;
  // An absent current rules artifact must use CURRENT's built-in terms.
  const rules=path.join(snapshotDir,"rules-current.json");
  if(fs.existsSync(rules))env.FLAMENODE_RULES_SNAPSHOT_FILE=rules;
  // The snapshot producer uses credentials, but the Astro build and its budget
  // check must not inherit unrelated CI/package-registry/cloud credentials.
  // Preserve ordinary build variables (PATH, CI, NODE_ENV, etc.).
  for (const key of Object.keys(env)) {
    if (
      /(?:^|[_:])(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY(?:_ID)?|CREDENTIALS?|AUTH)(?:$|[_:])/i.test(key) ||
      /(?:^|[_:])AUTH_?TOKEN(?:$|[_:])/i.test(key) ||
      // Discord/Slack webhook URLs are bearer credentials despite lacking TOKEN/SECRET in their names.
      /(?:^|[_:])WEBHOOK_URL(?:$|[_:])/i.test(key) ||
      /(?:^|[_:])_?AUTHTOKEN$/i.test(key) ||
      /^(?:DATABASE_URL|POSTGRES_URL|REDIS_URL)$/i.test(key)
    ) delete env[key];
  }
  return env;
}
export function astroBuildCommand(env:NodeJS.ProcessEnv,platform:NodeJS.Platform=process.platform):BuildCommand {
  // Windows cannot directly execute npm.cmd with spawn(..., {shell:false}).
  // Use an explicit cmd.exe for this fixed command only. /d disables AutoRun;
  // never interpolate snapshot paths, user arguments or environment values.
  if(platform==="win32")return {
    command:"cmd.exe",
    args:["/d","/s","/c","npm.cmd run build --workspace=@flamenode/site"],
    env,
  };
  return {command:"npm",args:["run","build","--workspace=@flamenode/site"],env};
}
export async function runBuildCommand({command,args,env}:BuildCommand):Promise<void> {
  await new Promise<void>((resolve,reject)=>{
    const child=spawn(command,args,{cwd:REPO,env,stdio:"inherit",shell:false});
    child.on("error",()=>reject(new Error("build command failed to launch")));
    child.on("close",code=>code===0?resolve():reject(new Error("build command failed with exit="+code)));
  });
}
// Capture the row evidence before any child command or optional publisher.
// Historical injected receipts without row metrics remain unknown.
export function captureD1RowReceipts(receipts: readonly D1ReadReceipt[] | undefined): D1ReadReceipt[] {
  if (receipts === undefined) return [];
  const invalid = () => new Error("public build aborted: invalid D1 row-count receipt");
  if (!Array.isArray(receipts)) throw invalid();
  const captured: D1ReadReceipt[] = [];
  for (const receipt of receipts) {
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) throw invalid();
    const {scope, statements, responseBytes, maxResponseBytes} = receipt;
    const rowsRead = receipt.rowsRead ?? null;
    const rowsWritten = receipt.rowsWritten ?? null;
    if ((rowsRead !== null && (typeof rowsRead !== "number" || !Number.isSafeInteger(rowsRead) || rowsRead < 0)) ||
        (rowsWritten !== null && rowsWritten !== 0)) throw invalid();
    captured.push({scope, statements, responseBytes, maxResponseBytes, rowsRead, rowsWritten});
  }
  return captured;
}

function aggregateD1ReceiptRows(
  receipts: readonly { rowsRead: number | null; rowsWritten: number | null }[],
  field: "rowsRead" | "rowsWritten",
): number | null {
  if (receipts.length === 0) return null;
  let total = 0;
  for (const receipt of receipts) {
    const value = receipt[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
    total += value;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

export async function buildPublicSite(
  argv:string[],
  options:{env?:NodeJS.ProcessEnv;fetchFn?:typeof fetch;run?:typeof runBuildCommand;
    keepSnapshotDir?:boolean; apiArtifactBucket?:ApiArtifactBucket; produce?:typeof produceMain;
    checkBudget?:(distDir:string)=>StaticAssetReport}={},
):Promise<BuildReport>{
  const started=performance.now();
  const env=options.env??process.env;
  // No CLI secret or live R2 client is provided. The explicit flag only
  // works with an injected, separately authorized nonproduction R2 bucket.
  const publishFlags=argv.filter(arg=>arg==="--publish-api-artifacts").length;
  if(publishFlags>1)throw new Error("duplicate --publish-api-artifacts flag");
  if(publishFlags===1&&!options.apiArtifactBucket)
    throw new Error("API artifact publishing requires an explicit injected R2 bucket (no production credentials)");
  const args=buildPublicSiteArgs(argv.filter(arg=>arg!=="--publish-api-artifacts"),env);
  const snapshotDir=fs.mkdtempSync(path.join(os.tmpdir(),SNAPSHOT_DIR_PREFIX));
  try{
    const produce=options.produce??produceMain;
    const result=await produce([...args,"--out",snapshotDir],{env,fetchFn:options.fetchFn,quiet:true});
    // The build environment reads the manifest generation while the final
    // report reads the producer report generation. They must be one receipt;
    // otherwise this build cannot be attributed to the bytes it actually used.
    if (!result || !result.manifest || typeof result.manifest.generation !== "string" ||
        result.manifest.generation.length === 0 || !result.report ||
        result.report.generation !== result.manifest.generation ||
        !Array.isArray(result.manifest.allowedKeys) ||
        !Array.isArray(result.snapshots) ||
        result.report.keys !== result.manifest.allowedKeys.length ||
        result.snapshots.length !== result.manifest.allowedKeys.length) {
      throw new Error("public build aborted: inconsistent snapshot generation receipt");
    }
    // Required content includes trending. Missing R2 object is not replaced with arbitrary fake data.
    if(result.report.trending==="missing")throw new Error("public build aborted: trending snapshot is unavailable");
    const d1ReadReceipts = captureD1RowReceipts(result.report.d1ReadReceipts);
    const d1RowsRead = aggregateD1ReceiptRows(d1ReadReceipts, "rowsRead");
    const d1RowsWritten = aggregateD1ReceiptRows(d1ReadReceipts, "rowsWritten");
    const childEnv=safeBuildEnv(env,snapshotDir,result.manifest.generation);
    const run=options.run??runBuildCommand;
    await run(astroBuildCommand(childEnv));
    const distDir=path.resolve(REPO,"apps/site/dist");
    let budget:StaticAssetReport;
    if(options.checkBudget){
      budget=options.checkBudget(distDir);
    } else {
      const checker=await import(pathToFileURL(path.resolve(REPO,"scripts/check-public-site-build-budget.mjs")).href) as {
        runPreflightCheck:(directory:string)=>StaticAssetReport;
      };
      budget=checker.runPreflightCheck(distDir);
    }
    const staticAssets:StaticAssetReport={
      totalFiles:budget.totalFiles,
      largestAssetBytes:budget.largestAssetBytes,
      maxAssetBytes:budget.maxAssetBytes,
      maxAllowed:budget.maxAllowed,
      warnThreshold:budget.warnThreshold,
      margin:budget.margin,
      status:budget.status,
      breakdown:budget.breakdown,
    };
    // Never write live artifacts before the local build and size checks pass.
    // No flag means zero R2 GETs/PUTs and preserves MIG-0509 dry-run behavior.
    const apiArtifactPublish=publishFlags===1
      ? await publishApiArtifacts(result,options.apiArtifactBucket!)
      : undefined;
    const staticAssetCapacity80={
      maxFiles:STATIC_ASSET_CAPACITY_TARGET_FILES,
      margin:STATIC_ASSET_CAPACITY_TARGET_FILES-budget.totalFiles,
      status:budget.totalFiles<=STATIC_ASSET_CAPACITY_TARGET_FILES?"WITHIN_TARGET":"OVER_TARGET",
    } as const;
    const report={keys:result.report.keys,bytes:result.report.bytes,d1Statements:result.report.d1Statements,
      d1ResponseBytes:result.report.d1ResponseBytes??null,
      d1RowsRead,
      d1RowsWritten,
      d1ReadReceipts,
      inventory:result.report.inventory,
      mirrorTables:result.report.mirrorTables??{},
      staticAssets,
      staticAssetCapacity80,
      elapsedMs:Math.round(performance.now()-started),
      buildElapsedMs:Math.round(performance.now()-started-result.report.elapsedMs),
      generation:result.report.generation,
      ...(apiArtifactPublish?{apiArtifactPublish}:{}),
      // Only reported when the caller keeps it; otherwise finally{} removes the directory.
      ...(options.keepSnapshotDir?{snapshotDir}:{})};
    console.log(JSON.stringify({buildPublicSite:report}));
    return report;
  }finally{
    // The snapshot directory is build scratch; remove it on success and failure unless the caller asks to keep it.
    if(!options.keepSnapshotDir)fs.rmSync(snapshotDir,{recursive:true,force:true});
  }
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1])){
  buildPublicSite(process.argv.slice(2)).catch(error=>{
    console.error(error instanceof Error?error.message:"public build failed");process.exitCode=1;
  });
}
