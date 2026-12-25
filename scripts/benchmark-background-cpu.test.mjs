import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createStrictD1TraceReplay, createStrictD1TraceRecorder,
  createStrictJobInputRecorder, createStrictJobInputReplay,
  captureStrictScoreDiagnostic, replayStrictScoreDiagnostic, scoreDiagnosticJobSource,
  captureStrictPageRenderRecoveryDiagnostic, replayStrictPageRenderRecoveryDiagnostic,
  pageRenderDiagnosticWrapperSource, runPageRenderRecoveryDiagnosticPair, profilePageRenderReplay,
  auditCleanupDiagnosticJobSource, captureStrictAuditCleanupDiagnostic, replayStrictAuditCleanupDiagnostic,
  auditCleanupDiagnosticStateSql, assertAuditCleanupDiagnosticState, runAuditCleanupDiagnosticPair, auditCleanupDiagnosticWrapperSource,
  auditCleanupDiagnosticFingerprints,
  scoreDiagnosticExpectedState, runScoreDiagnosticPair, readScoreDiagnosticText,
  terminateScoreDiagnosticGroup, runScoreDiagnosticMigration,
  WORKERS, JOBS, BUDGET_MS, FIXED_TIME, plan, parseArgs, seedForKind, wrapperSource, backgroundCampaignReceipt,
  MAX_BACKGROUND_PHASE_SAMPLES, decodeBackgroundResponseBody, readBackgroundResponseBytes, validBackgroundReceipt, validBackgroundSeedResponse, waitForBackgroundBuild, readBackgroundBuildResponse, readBackgroundDiagnosticResponse,
  BACKGROUND_D1_COUNT_SEMANTICS, createBackgroundD1Counter,
  requireBackgroundInspectorBuild, requireBackgroundInspectorUrl, readBackgroundInspectorDiscovery,
  profileBackgroundSample,
  judgeBackground, limitRecommendation, cpuFromProfile, requireBackgroundInspectorResult, aggregateBackgroundSamples, validateSample, measureJobs, measureOkSamples, measureG18Golden, measureScheduledTriggers, emitBackgroundReport, renderMarkdown, emitBackgroundMarkdown, captureBackgroundCalibration, d1SimulatorCost, readBackgroundWranglerVersion,
} from "./benchmark-background-cpu.mjs";
import { judge, summarize, MIN_SAMPLES } from "./benchmark-api-cpu.mjs";
import { parseQueueConsumerBlocks } from "./free-tier-worker-configs.mjs";

test("T03: exactly three deployed Worker entries and their scheduled/queue plan", () => {
  assert.deepEqual(WORKERS.map(w=>w.id), ["content","fast","sync"]);
  assert.deepEqual(WORKERS.map(w=>w.queue), [
    "flamenode-static-rebuild-wake","flamenode-notification-wake","flamenode-youtube-sync-wake",
  ]);
  assert.equal(plan().length, 6);
  for (const w of WORKERS) {
    assert.equal(plan().filter(s=>s.worker===w.id).length, 2);
    assert.equal(plan().filter(s=>s.worker===w.id && s.kind==="scheduled").length, 1);
    assert.equal(plan().filter(s=>s.worker===w.id && s.kind==="queue").length, 1);
  }
});

test("T03 --dry-run prints plan and synthetic stats without starting local Wrangler", () => {
  const r=spawnSync(process.execPath,["scripts/benchmark-background-cpu.mjs","--dry-run"],
    {cwd:process.cwd(),encoding:"utf8",timeout:10_000});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no Worker\/D1\/R2\/inspector\/network started/);
  for (const s of plan()) assert.ok(r.stdout.includes(s.id), s.id);
  assert.match(r.stdout, /synthetic-only verdict=/);
});

test("dry-run and run are explicitly exclusive, remote is rejected, each kind has >=50 samples", () => {
  const dry=parseArgs(["--dry-run"]);
  assert.equal(dry.samples,MIN_SAMPLES);
  assert.equal(dry.coldSamples,MIN_SAMPLES);
  assert.throws(()=>parseArgs(["--remote"]),/Unsupported/);
  assert.throws(()=>parseArgs(["--run","--samples","49"]),/50\+/);
  assert.throws(()=>parseArgs(["--run","--cold-samples","0"]),/50\+/);
  assert.throws(()=>parseArgs(["--run","--port","80"]),/invalid local port/);
  assert.throws(()=>parseArgs(["--run","--port","8789","--inspector-port","8789"]),/invalid local port/);
  assert.throws(()=>parseArgs([]),/exactly one/);
  assert.throws(()=>parseArgs(["--run","--dry-run"]),/exactly one/);
  for (const mode of [["--dry-run"], ["--run"], ["--run", "--probe"]]) {
    for (const selection of [",", ",,", ",score-recalc", "score-recalc,", "score-recalc,,cache-cleanup",
      ",score-recalc,", "score-recalc,,score-recalc"]) {
      assert.throws(() => parseArgs([...mode, "--only", selection]), /--only requires nonempty measured job IDs/);
    }
    for (const selection of ["score-recalc,score-recalc", "cache-cleanup,score-recalc,cache-cleanup"]) {
      assert.throws(() => parseArgs([...mode, "--only", selection]), /--only requires unique measured job IDs/);
    }
    for (const selection of ["g18-golden", "score-recalc,g18-golden"]) {
      assert.throws(() => parseArgs([...mode, "--only", selection]), /--only requires measured job IDs, not golden-only/);
    }
  }
  assert.throws(() => parseArgs(["--run", "--probe"]), /--probe requires explicit --only/);
  assert.throws(() => parseArgs(["--run", "--only", "unknown-job"]), /unknown job/);
  assert.throws(() => parseArgs(["--run", "--only", "score-recalc,score-recalc"]), /unique measured job IDs/);
  assert.deepEqual(parseArgs(["--run", "--only", "score-recalc,cache-cleanup"]).only, ["score-recalc", "cache-cleanup"]);
  assert.deepEqual(parseArgs(["--run", "--probe", "--only", "score-recalc"]).only, ["score-recalc"]);
  assert.equal(parseArgs(["--run"]).only, null);
  assert.equal(parseArgs(["--score-diagnostic"]).scoreDiagnostic, true);
  const render = ["--render", "report.json"];
  assert.equal(parseArgs(render).render, "report.json");
  for (const ignored of [
    ["--run"], ["--dry-run"], ["--probe"], ["--only", "score-recalc"],
    ["--samples", "50"], ["--cold-samples", "50"], ["--warmup", "10"],
    ["--port", "8789"], ["--inspector-port", "9240"], ["--out", "other.json"],
    ["--render", "other.json"],
  ]) {
    for (const args of [[...render, ...ignored], [...ignored, ...render]]) {
      assert.throws(() => parseArgs(args), /--render accepts only a report filename/);
    }
  }
  // Empty selection previously exited 0 without opening a target or measuring a job.
  const empty = spawnSync(process.execPath, ["scripts/benchmark-background-cpu.mjs", "--run", "--only", ","],
    { cwd: process.cwd(), encoding: "utf8", timeout: 10_000 });
  assert.equal(empty.status, 1, empty.stderr);
  assert.match(empty.stderr, /--only requires nonempty measured job IDs/);
  assert.equal(empty.stdout, "");
});

test("MIG-0610: Wrangler version provenance is bounded and requires a successful clean receipt", () => {
  const bin = "/fixture/wrangler/bin/wrangler.js";
  let calls = 0;
  const version = readBackgroundWranglerVersion(bin, (command, args, options) => {
    calls++;
    assert.equal(command, process.execPath);
    assert.deepEqual(args, [bin, "--version"]);
    assert.equal(options.encoding, "utf8");
    assert.equal(options.timeout, 10_000);
    assert.equal(options.maxBuffer, 64 * 1024);
    assert.equal(options.killSignal, "SIGKILL");
    assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(options.env.WRANGLER_SEND_METRICS, "false");
    return {status: 0, signal: null, stdout: "4.118.0\n"};
  });
  assert.equal(calls, 1);
  assert.equal(version, "4.118.0");
  const ok = stdout => ({status: 0, signal: null, stdout});
  assert.equal(readBackgroundWranglerVersion(bin, () => ok(" 4.118.0-beta.1+build.2\r\n")), "4.118.0-beta.1+build.2");
  for (const result of [null, {}, {status: 1, stdout: "4.118.0"},
    {...ok("4.118.0"), signal: "SIGTERM"}, {...ok("4.118.0"), error: Error("private detail")},
    {status: null, stdout: "4.118.0"}, ok(null), ok(4), ok({}), ok(undefined)]) {
    assert.throws(() => readBackgroundWranglerVersion(bin, () => result),
      {message: "local Wrangler version probe failed"});
  }
  assert.throws(() => readBackgroundWranglerVersion(bin, () => {throw Error("private detail");}),
    {message: "local Wrangler version probe failed"});
  for (const stdout of ["", " ", "private detail", "4.118", "4.118.0\nunexpected",
    "4.118.0-beta!", "version: 4.118.0", "4.118.0\u0000"]) {
    assert.throws(() => readBackgroundWranglerVersion(bin, () => ok(stdout)),
      {message: "invalid local Wrangler version receipt"});
  }
});

test("T05 external fetch trap precedes importing the worker; unknown outbound requests fail-closed", () => {
  const content=wrapperSource(WORKERS[0].entry);
  assert.ok(content.indexOf("globalThis.fetch = async") < content.indexOf("await import("));
  assert.match(content,/external HTTP forbidden/);
  assert.match(content,/outbound > before/);
  assert.match(content,/external_blocked/);
  assert.match(content,/status:502/);
  assert.match(content,/status:500/);
  assert.ok(!content.includes("https://discord.com"));
  assert.ok(!content.includes("https://youtube.googleapis.com"));
});

test("Queue inputs are strictly bounded to ten and scheduled cron is encoded", () => {
  for(const sc of plan()) {
    const limit=seedForKind(sc,"limit");
    if(sc.kind==="queue") { assert.equal(JSON.parse(limit.body).count,10); assert.equal(JSON.parse(seedForKind(sc,"invalid").body).count,1); }
    else assert.ok(limit.path.includes("cron="+encodeURIComponent(sc.cron)));
    assert.ok(seedForKind(sc,"normal").path.startsWith("/__bench/"));
  }
  assert.equal(FIXED_TIME,1760000000000);
});

test("T04 budget compares max against 8ms with API judge's noise and resolution semantics", () => {
  assert.equal(BUDGET_MS,8);
  for (const [values,noise,resolution] of [
    [[0.1,4.2,7.8],0,0.1],
    [[0.1,4.2,8],0,0],
    [[0.1,4.2,9],4,0.1],
    [[0.1,4.2,9],0.2,0.1],
  ]) {
    const a=judgeBackground(values,noise,resolution);
    const b=judge(summarize(values).max,8,{kind:"lt",noiseMs:noise,resolutionMs:resolution});
    assert.equal(a.verdict,b);
  }
  assert.equal(judgeBackground([1,2,4],0,0.1).verdict,"PASS");
  assert.equal(judgeBackground([1,2,9],0,0.1).verdict,"FAIL");
  assert.equal(judgeBackground([1,2,9],5,0.1).verdict,"INCONCLUSIVE");
  // The D-14-1 noise guard applies to the exported/dry-run helper too,
  // even when the shared API judge would return PASS.
  for (const max of [4, 6, 7.8, 8, 12]) {
    const values = [1, 2, max];
    assert.equal(judgeBackground(values, 4, 0.1).verdict, "INCONCLUSIVE");
    const rows = values.map(cpuMs => ({ kind: "normal", cpuMs, resolutionMs: 0.1, status: 200, bytes: 2, d1: 0 }));
    assert.equal(aggregateBackgroundSamples(rows, 4, 0.1).verdict, "INCONCLUSIVE");
  }
  assert.equal(judgeBackground([1,2,3.999],4,0.1).verdict,"PASS");
  assert.equal(judgeBackground([1,2,6],3.999,0.1).verdict,"PASS");
  assert.equal(limitRecommendation(0.5),14);
  assert.equal(limitRecommendation(8),0);
  assert.equal(limitRecommendation(0),null);
});

test("workerd V8 sampling excludes idle CPU but includes all intervals and unsampled tail in resolution", () => {
  const {cpuMs,resolutionMs}=cpuFromProfile({
    nodes:[{id:1,callFrame:{functionName:"worker"}},{id:2,callFrame:{functionName:"(idle)"}}],
    startTime: 100, endTime: 1300, samples:[1,2,1],timeDeltas:[100,300,700],
  },0.1);
  assert.equal(cpuMs,0.8);
  assert.equal(resolutionMs,0.8);
  const valid = { nodes: [{ id: 1, callFrame: { functionName: "work" } },
    { id: 2, callFrame: { functionName: "(idle)" } }], startTime: 10, endTime: 510, samples: [1,2], timeDeltas: [100,300] };
  for (const invalid of [null, {}, {...valid,samples:[],timeDeltas:[]},
    {...valid,samples:[99,2]}, {...valid,samples:["1",2]},
    {...valid,timeDeltas:[100]}, {...valid,timeDeltas:[100,NaN]},
    {...valid,timeDeltas:[100,-1]}, {...valid,timeDeltas:["100",300]},
    {...valid,startTime:undefined}, {...valid,endTime:undefined},
    {...valid,startTime:-1}, {...valid,endTime:9}, {...valid,startTime:0.5},
    {...valid,endTime:Infinity}, {...valid,endTime:Number.MAX_SAFE_INTEGER+1},
    {...valid,timeDeltas:[100,401]}, {...valid,timeDeltas:[501,0]},
    {...valid,timeDeltas:[100,300.5]}, {...valid,timeDeltas:[100,Number.MAX_SAFE_INTEGER+1]},
    {...valid,nodes:[...valid.nodes,valid.nodes[0]]},
    {...valid,nodes:[{id:1,callFrame:{}},valid.nodes[1]]},
    {...valid,nodes:[{id:0,callFrame:{functionName:"work"}},valid.nodes[1]]},
  ]) assert.throws(() => cpuFromProfile(invalid), /malformed CPU profile/);
  for (const invalid of [-1,NaN,Infinity,"0.1"]) assert.throws(() => cpuFromProfile(valid, invalid), /malformed CPU profile/);
  assert.deepEqual(cpuFromProfile({...valid,endTime:100010,samples:[2],timeDeltas:[100000]}), {cpuMs:0,resolutionMs:100});
  assert.deepEqual(cpuFromProfile({...valid,startTime:Number.MAX_SAFE_INTEGER-500,endTime:Number.MAX_SAFE_INTEGER}), {cpuMs:0.1,resolutionMs:0.4});
  for (const duration of [0, 1, 1000, Number.MAX_SAFE_INTEGER]) {
    for (const samples of [[1], [2], [1,2,1]]) {
      assert.throws(() => cpuFromProfile({...valid,startTime:0,endTime:duration,samples,timeDeltas:samples.map(()=>0)}),
        /no positive sampled time/);
    }
  }
  for (const floor of [0,0.0001,0.0009,0.1,0.5,2]) {
    const floorUs = Math.ceil(floor * 1000);
    assert.deepEqual(cpuFromProfile({...valid,samples:[1,2,1],timeDeltas:[0,1,0]},floor), {cpuMs:0,resolutionMs:(Math.max(floorUs,1) + 499) / 1000});
    assert.deepEqual(cpuFromProfile({...valid,samples:[2,1,2],timeDeltas:[0,1,0]},floor), {cpuMs:0.001,resolutionMs:(Math.max(floorUs,1) + 499) / 1000});
  }
  for (const floor of [Number.MAX_VALUE,Number.MAX_SAFE_INTEGER / 1000]) {
    assert.throws(() => cpuFromProfile(valid,floor), /malformed CPU profile/);
  }
  for (const reply of [null,{}, {id:1,error:{},result:{}},{id:1,result:null},{id:1,result:[]},{id:"1",result:{}}])
    assert.throws(() => requireBackgroundInspectorResult(reply,"Profiler.start"), /invalid inspector receipt/);
  assert.deepEqual(requireBackgroundInspectorResult({id:1,result:{}},"Profiler.start"), {});
  const rows = Array.from({length:200}, (_,i) => ({kind:["normal","limit","invalid","cold"][i%4],
    cpuMs:6, resolutionMs:3, status:200, bytes:10, d1:0, unexpected:false}));
  const summary = aggregateBackgroundSamples(rows, 0.1, 0.1);
  assert.equal(summary.resolutionMs,3);
  assert.equal(summary.verdict,"INCONCLUSIVE");
  const fast = rows.map(r=>({...r,cpuMs:1,resolutionMs:0.1}));
  assert.equal(aggregateBackgroundSamples(fast,0.1,0.1).verdict,"PASS");
  assert.equal(aggregateBackgroundSamples(fast,0.1,7).verdict,"INCONCLUSIVE");
  const idleTail = cpuFromProfile({...valid,endTime:10010,samples:[2],timeDeltas:[100]});
  assert.deepEqual(idleTail, {cpuMs:0,resolutionMs:0.1 + 9.9});
  const tailRows = fast.map((r,i)=>i===0 ? {...r,...idleTail} : r);
  const tailSummary = aggregateBackgroundSamples(tailRows,0.1,0.1);
  assert.equal(tailSummary.resolutionMs,10);
  assert.equal(tailSummary.overallMax,1);
  assert.equal(tailSummary.verdict,"INCONCLUSIVE");
  assert.equal(aggregateBackgroundSamples(fast,0.1,idleTail.resolutionMs).verdict,"INCONCLUSIVE");
  const nearProfile = {...valid,endTime:8010,samples:Array(78).fill(1),timeDeltas:Array(78).fill(100)};
  const near = cpuFromProfile(nearProfile);
  const zeroTail = cpuFromProfile({...nearProfile,endTime:7810});
  assert.ok(Math.abs(near.cpuMs - 7.8) < 1e-9);
  assert.equal(near.cpuMs,zeroTail.cpuMs);
  assert.equal(near.resolutionMs,0.3);
  assert.equal(zeroTail.resolutionMs,0.1);
  for (const kind of ["normal","limit","invalid","cold"]) {
    const withReceipt = receipt => fast.map((r,i)=>i===fast.findIndex(row=>row.kind===kind) ? {...r,...receipt} : r);
    assert.equal(aggregateBackgroundSamples(withReceipt(zeroTail),0.1,0.1).verdict,"PASS");
    const summary = aggregateBackgroundSamples(withReceipt(near),0.1,0.1);
    assert.equal(summary.overallMax,near.cpuMs);
    assert.equal(summary.kinds[kind].max,near.cpuMs);
    assert.equal(summary.verdict,"INCONCLUSIVE");
  }
  // Integer microsecond receipts must not PASS at the strict 8ms boundary.
  const boundaries = [
    [79,100,0,0.1], [78,100,100,0.1], [1,2,7994,0.004],
    [1,2,7898,0.1], [1,2,7897,0.1], [1,2,7899,0.1],
  ];
  for (const [count,quantum,tail,floor] of boundaries) {
    const busyUs = count * quantum;
    const uncertaintyUs = Math.max(Math.ceil(floor * 1000),quantum) + tail;
    const profile = {...valid,startTime:0,endTime:busyUs+tail,
      samples:Array(count).fill(1),timeDeltas:Array(count).fill(quantum)};
    const receipt = cpuFromProfile(profile,floor);
    assert.deepEqual(receipt,{cpuMs:busyUs/1000,resolutionMs:uncertaintyUs/1000});
    const expected = busyUs + uncertaintyUs < 8000 ? "PASS" : "INCONCLUSIVE";
    assert.equal(judge(receipt.cpuMs,8,{resolutionMs:receipt.resolutionMs}),expected);
    for (const kind of ["normal","limit","invalid","cold"]) {
      const next = fast.map((r,i)=>i===fast.findIndex(row=>row.kind===kind)?{...r,...receipt}:{...r,cpuMs:0});
      assert.equal(aggregateBackgroundSamples(next,0.1,0.1).verdict,expected);
    }
  }
  // Even a fully idle-ending interval is a sampling uncertainty receipt.
  // Exercise strict budget boundaries without adding idle time to busy CPU.
  for (const [busyUs,idleUs,tailUs] of [
    [0,7999,0], [0,8000,0], [0,8001,0],
    [1000,6999,0], [1000,7000,0], [1000,7001,0],
    [1000,6000,999], [1000,6000,1000], [1000,6000,1001],
    [100,7900,0],
  ]) {
    const uncertaintyUs = Math.max(100,busyUs,idleUs) + tailUs;
    const receipt = cpuFromProfile({...valid,startTime:0,endTime:busyUs+idleUs+tailUs,
      samples:[1,2],timeDeltas:[busyUs,idleUs]});
    assert.deepEqual(receipt,{cpuMs:busyUs/1000,resolutionMs:uncertaintyUs/1000});
    const expected = busyUs + uncertaintyUs < 8000 ? "PASS" : "INCONCLUSIVE";
    assert.equal(judge(receipt.cpuMs,8,{resolutionMs:receipt.resolutionMs}),expected);
    for (const kind of ["normal","limit","invalid","cold"]) {
      const next = fast.map((r,i)=>i===fast.findIndex(row=>row.kind===kind)?{...r,...receipt}:{...r,cpuMs:0});
      const summary = aggregateBackgroundSamples(next,0.1,0.1);
      assert.equal(summary.overallMax,receipt.cpuMs);
      assert.equal(summary.kinds[kind].max,receipt.cpuMs);
      assert.equal(summary.resolutionMs,receipt.resolutionMs);
      assert.equal(summary.kinds[kind].n,50);
      assert.equal(summary.verdict,expected);
    }
  }
  // A coarse observed interval in the baseline must also constrain every job.
  for (const gapUs of [6999,7000,7001]) {
    const baseline = cpuFromProfile({...valid,startTime:0,endTime:gapUs,samples:[2],timeDeltas:[gapUs]});
    assert.equal(baseline.cpuMs,0);
    assert.equal(baseline.resolutionMs,gapUs/1000);
    const summary = aggregateBackgroundSamples(fast,0.1,baseline.resolutionMs);
    assert.equal(summary.overallMax,1);
    assert.equal(summary.resolutionMs,gapUs/1000);
    assert.equal(summary.verdict,gapUs<7000?"PASS":"INCONCLUSIVE");
  }
  for (const broken of [{cpuMs:NaN},{cpuMs:-1},{resolutionMs:NaN},{resolutionMs:0}])
    assert.throws(() => aggregateBackgroundSamples([...fast,{...fast[0],...broken}],0.1,0.1), /invalid background measurement receipt/);
  assert.throws(() => aggregateBackgroundSamples(fast,0.1,NaN), /invalid background measurement receipt/);
});

/** Loads the generated wrapper around a stub entry; counts calls reaching the REAL fetch. */
async function loadWrapper(entrySource, buildTag = "b0") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fn-bg-wrapper-test-"));
  fs.writeFileSync(path.join(dir, "entry.mjs"), entrySource);
  fs.writeFileSync(path.join(dir, "wrapper.mjs"), wrapperSource("entry.mjs", dir, [], buildTag));
  const original = globalThis.fetch;
  const realCalls = [];
  globalThis.fetch = async (...args) => { realCalls.push(args); throw Error("real fetch reached"); };
  try {
    const mod = await import(pathToFileURL(path.join(dir, "wrapper.mjs")).href + "?t=" + Math.random());
    const call = async (spec, env = { DB: { prepare: () => ({ first: async () => ({}) }) } }) => {
      const res = await mod.default.fetch(new Request("http://127.0.0.1" + spec.path,
        { method: "POST", body: spec.body }), env, {});
      return { status: res.status, buildTag: res.headers.get("X-FlameNode-Bench-Build"), text: await res.text() };
    };
    return { call, realCalls, restore: () => { globalThis.fetch = original; fs.rmSync(dir, { recursive: true, force: true }); } };
  } catch (e) { globalThis.fetch = original; throw e; }
}

test("T05: wrapper counts external fetches; zero reach the real host and a job hitting one is invalid", async () => {
  const w = await loadWrapper(`export default {
    async scheduled() { await fetch("https://discord.com/api/webhooks/x"); },
    async queue() { await fetch("https://youtube.googleapis.com/v3/videos"); },
  };`);
  try {
    for (const sc of plan()) {
      const spec = seedForKind(sc, "normal");
      const r = await w.call(spec);
      assert.ok([500, 502].includes(r.status), sc.id);
      assert.equal(validateSample(spec, r.status, r.text), false, sc.id);
      assert.equal(JSON.parse(r.text).outbound, 1);
    }
    assert.equal(w.realCalls.length, 0);
  } finally { w.restore(); }
});

test("Queue wake: canonical bodies are processed, malformed bodies are skipped, HTTP 200 alone is not valid", async () => {
  const w = await loadWrapper(`const KINDS = ["notification_available","static_rebuild_available","youtube_sync_pending","youtube_playlist_sync"];
    const ok = b => b && b.version === 1 && KINDS.includes(b.kind) && typeof b.source === "string"
      && Number.isFinite(b.requested_at) && typeof b.trace_id === "string" && b.trace_id.length > 0;
    export default {
      async scheduled(_c, env) { await env.DB.prepare("SELECT 1").first(); },
      async queue(batch, env) {
        const wake = batch.messages.find(m => ok(m.body));
        if (wake) await env.DB.prepare("SELECT 1").first();
        for (const m of batch.messages) m.ack();
      },
    };`);
  try {
    for (const sc of plan().filter(s => s.kind === "queue")) {
      for (const kind of ["normal", "limit", "cold"]) {
        const spec = seedForKind(sc, kind);
        const r = await w.call(spec);
        const body = JSON.parse(r.text);
        assert.equal(r.status, 200);
        assert.equal(body.acked, kind === "limit" ? 10 : 1, sc.id + kind);
        assert.ok(body.d1 > 0, "consumer touched D1: " + sc.id + kind);
        assert.equal(validateSample(spec, r.status, r.text), true);
      }
      const bad = seedForKind(sc, "invalid");
      const r = await w.call(bad);
      assert.equal(JSON.parse(r.text).d1, 0, "malformed wake must not process");
      assert.equal(validateSample(bad, r.status, r.text), true);
      // A consumer that silently skipped a canonical wake (HTTP 200, d1 = 0) is NOT a valid measurement.
      const good = seedForKind(sc, "normal");
      assert.equal(validateSample(good, 200, JSON.stringify({ ok: true, outbound: 0, acked: 1, retried: 0, d1: 0, d1CountSemantics: BACKGROUND_D1_COUNT_SEMANTICS })), false);
      assert.equal(validateSample(good, 200, JSON.stringify({ ok: true, outbound: 0, acked: 0, retried: 1, d1: 3, d1CountSemantics: BACKGROUND_D1_COUNT_SEMANTICS })), false);
    }
    const sched = await w.call(seedForKind(plan().find(s => s.kind === "scheduled"), "normal"));
    assert.equal(sched.status, 200);
  } finally { w.restore(); }
});

test("Queue plan uses the canonical wake kind per worker", () => {
  const kinds = Object.fromEntries(plan().filter(s => s.kind === "queue").map(s => [s.worker, s.wakeKind]));
  assert.deepEqual(kinds, { content: "static_rebuild_available", fast: "notification_available", sync: "youtube_sync_pending" });
  assert.match(seedForKind(plan().find(s => s.kind === "queue"), "normal").path, /wake=static_rebuild_available/);
});

// ---------------------------------------------------------------------------------------------
// U02 named per-job fixtures
// ---------------------------------------------------------------------------------------------
import {
  RESET_TABLES, SYNTHETIC_RESPONDER, backgroundVerdict, gen, jobById, validateJobSample,
} from "./benchmark-background-cpu.mjs";

const MEASURED = JOBS.filter(j => !j.golden);
function resolveRepoRoot(moduleUrl, pathApi = path, toFilePath = fileURLToPath) {
  return pathApi.resolve(pathApi.dirname(toFilePath(moduleUrl)), "..");
}
const REPO = resolveRepoRoot(import.meta.url);
test("U02 drift-guard resolves Windows file URLs before path operations", () => {
  const moduleUrl = "file:///C:/work/flamenode/scripts/benchmark-background-cpu.test.mjs";
  const actual = resolveRepoRoot(
    moduleUrl,
    path.win32,
    value => fileURLToPath(value, { windows: true }),
  );
  assert.equal(actual, "C:\\work\\flamenode");

  // The old URL.pathname + path.resolve sequence treated the leading /C: as
  // a path component under cwd, producing C:\\C:\\work\\flamenode.
  const legacy = path.win32.resolve(
    "C:\\work\\flamenode",
    path.win32.dirname(new URL(moduleUrl).pathname),
    "..",
  );
  assert.equal(legacy, "C:\\C:\\work\\flamenode");
  assert.notEqual(actual, legacy);
});

const read = rel => fs.readFileSync(path.join(REPO, rel), "utf8");

test("U02: every Work Order job has a named fixture on the Worker that deploys it", () => {
  const expected = {
    "cache-cleanup": "content", "audit-cleanup": "content", "x-slot-bind-recovery": "content",
    "daily-top-enqueue": "content", "static-rebuild-queue": "content",
    "slot-reminders": "fast", "page-render-recovery": "fast", "notification-dispatch": "fast",
    "youtube-sync": "sync", "youtube-blocked-recheck": "sync", "score-recalc": "sync",
    "playlist-sync": "sync", "ga4-ranking": "sync",
    "queue-consumer-content": "content", "queue-consumer-fast": "fast", "queue-consumer-sync": "sync",
  };
  assert.deepEqual(Object.fromEntries(MEASURED.map(j => [j.id, j.worker])), expected);
  assert.equal(new Set(JOBS.map(j => j.id)).size, JOBS.length, "ids are unique");
  for (const job of JOBS) {
    assert.ok(WORKERS.some(w => w.id === job.worker), job.id);
    assert.ok(job.modules.length > 0 && job.run.startsWith("async ("), job.id);
    assert.equal(typeof job.seed, "function");
    assert.equal(typeof job.check, "function");
  }
});

test("U02: fixture limits equal the CURRENT caps in the worker sources (drift guard)", () => {
  const num = (rel, name) => Number(new RegExp("(?:const|let) " + name + "\\s*=\\s*([0-9_]+)").exec(read(rel))?.[1]?.replaceAll("_", ""));
  assert.equal(num("workers/cleanup/incrementalCache.ts", "INCREMENTAL_CACHE_SCAN_LIMIT"), jobById("cache-cleanup").limit);
  assert.equal(num("workers/cleanup/retention.ts", "AUDIT_CLEANUP_BATCH_LIMIT"), jobById("audit-cleanup").limit);
  assert.equal(num("workers/content-jobs/xIdSlotBindRecovery.ts", "X_ID_SLOT_BIND_RECOVERY_REQUEST_LIMIT"), jobById("x-slot-bind-recovery").limit);
  assert.equal(num("workers/content-jobs/xIdSlotBindRecovery.ts", "X_ID_SLOT_BIND_RECOVERY_SLOT_LIMIT"), 30);
  assert.equal(num("workers/notification-dispatcher/reminders.ts", "REMINDER_LIMIT"), jobById("slot-reminders").limit);
  assert.equal(num("workers/notification-dispatcher/dispatch.ts", "MAX_NOTIFICATION_BATCH"), jobById("notification-dispatch").limit);
  assert.equal(num("apps/site/src/gateway/pageRenderRecovery.ts", "MAX_RECOVERY_DOORBELLS"), jobById("page-render-recovery").limit);
  assert.equal(num("workers/score-recalc/index.ts", "SCORE_RECALC_BATCH_SIZE"), jobById("score-recalc").limit);
  assert.equal(num("workers/youtube-sync/index.ts", "YOUTUBE_SYNC_BATCH_SIZE") * num("workers/youtube-sync/index.ts", "YOUTUBE_SYNC_MAX_API_CALLS_PER_RUN"), jobById("youtube-sync").limit);
  assert.equal(num("workers/youtube-sync/index.ts", "BLOCKED_RECHECK_MAX_VIDEOS_PER_RUN"), jobById("youtube-blocked-recheck").limit);
  assert.equal(num("workers/ga-analytics/ranking.ts", "TRENDING_MAX_ITEMS"), jobById("ga4-ranking").limit);
  assert.equal(num("workers/youtube-playlist-sync/index.ts", "MAX_SOURCE_VIDEOS"), jobById("playlist-sync").limit);
  assert.equal(num("workers/json-generator/queuePolicy.ts", "MAX_QUEUE_ITEMS_PER_RUN"), jobById("static-rebuild-queue").limit);
});

const sqlOf = spec => spec.sql.map(([q]) => q).join("\n");
test("U02: seeds are bounded, payload-free and clear every table they may touch", () => {
  for (const job of JOBS) for (const kind of ["normal", "limit", "invalid"]) {
    const spec = job.seed(kind);
    assert.deepEqual(spec.clearTables, [...RESET_TABLES], job.id + kind);
    assert.ok(Array.isArray(spec.sql) && spec.sql.every(s => Array.isArray(s) && typeof s[0] === "string"), job.id + kind);
    assert.ok(JSON.stringify(spec).length < 200_000, "rows come from recursive CTEs, not payloads: " + job.id + kind);
    for (const [q, ...binds] of spec.sql) {
      assert.equal((q.match(/\?/g) ?? []).length, binds.length, job.id + kind + ": placeholder/bind mismatch in " + q.slice(0, 80));
    }
  }
  // limit seeds hold MORE than the cap so the cap, not the input, ends the run
  assert.equal(jobById("audit-cleanup").seed("limit").sql.filter(s => /^WITH RECURSIVE/.test(s[0])).every(s => s[1] > 500), true);
  assert.equal(jobById("cache-cleanup").seed("limit").r2Count, 201);
  assert.equal(jobById("score-recalc").seed("limit").sql[1][1], 200);
  assert.equal(jobById("slot-reminders").seed("limit").sql.find(x => /INTO "user"/.test(x[0]) && x.length > 1)[1], 60);
  assert.equal(jobById("playlist-sync").seed("limit").sql.find(s => /INTO videos/.test(s[0]))[1], 5000);
  // string-concatenated ids must not depend on bound numbers (D1 binds JS numbers as REAL)
  for (const job of JOBS) assert.ok(!/\|\| \(\? \+/.test(sqlOf(job.seed("limit"))), job.id);
});

test("U02: gen() builds a payload-free recursive INSERT with n first, extra binds after", () => {
  const [q, ...binds] = gen(3, "t", ["a", "b"], ["'x' || i", "?"], 42);
  assert.match(q, /^WITH RECURSIVE n\(i\) AS .* INSERT INTO t \(a, b\) SELECT 'x' \|\| i, \? FROM n$/);
  assert.deepEqual(binds, [3, 42]);
});

test("U02: check() rejects empty, skipped and partial runs (an idle job is NOT a measurement)", () => {
  const cache = jobById("cache-cleanup");
  assert.equal(cache.check("limit", { scanned: 200, deleted: 200, hasMore: true, skipped: false }), true);
  assert.equal(cache.check("limit", { scanned: 0, deleted: 0, hasMore: false, skipped: true }), false);
  assert.equal(cache.check("limit", { scanned: 200, deleted: 100, hasMore: true, skipped: false }), false);
  const score = jobById("score-recalc");
  assert.equal(score.check("limit", { processed: 150, failed: 0, skipped: 0 }), true);
  assert.equal(score.check("limit", { processed: 0, failed: 0, skipped: 1 }), false);
  assert.equal(score.check("invalid", { processed: 0, failed: 0, skipped: 1 }), true);
  assert.equal(jobById("notification-dispatch").check("limit", { processed: 6, failed: 0, external_api_calls: 12 }), true);
  assert.equal(jobById("notification-dispatch").check("limit", { processed: 6, failed: 0, external_api_calls: 0 }), false);
  assert.equal(jobById("x-slot-bind-recovery").check("limit", { processed: 5, completed: 5, bound: 150, failed: 0 }), true);
  assert.equal(jobById("x-slot-bind-recovery").check("limit", { processed: 5, completed: 5, bound: 0, failed: 0 }), false);
  assert.equal(jobById("g18-golden").check("normal", { added: 1, ids: Array(20).fill("a"), hash: "0".repeat(64) }), true);
  assert.equal(jobById("g18-golden").check("normal", { added: 0, ids: [], hash: "" }), false);
  for (const job of MEASURED) assert.equal(job.check("normal", null), false, job.id);
  const ok = JSON.stringify({ ok: true, outbound: 0, d1: 3, d1CountSemantics: BACKGROUND_D1_COUNT_SEMANTICS, result: { processed: 150, failed: 0, skipped: 0 } });
  assert.equal(validateJobSample(score, "limit", 200, ok), true);
  assert.equal(validateJobSample(score, "limit", 500, ok), false);
  assert.equal(validateJobSample(score, "limit", 200, ok.replace('"outbound":0', '"outbound":1')), false);
  assert.equal(validateJobSample(score, "limit", 200, "not json"), false);
});

test("U02: synthetic responder answers only bounded fixed bodies for allow-listed hosts", async () => {
  const respond = (0, eval)("(" + SYNTHETIC_RESPONDER + ")");
  const body = async (url, init) => { const r = respond(new URL(url), init); return r && { status: r.status, json: await r.json() }; };
  assert.deepEqual((await body("https://discord.com/api/v10/users/@me/channels", { method: "POST" })).json, { id: "1000000000000000001" });
  assert.ok((await body("https://discord.com/api/v10/channels/123/messages", { method: "POST" })).json.id);
  const yt = await body("https://www.googleapis.com/youtube/v3/videos?id=a1,missing-b2,c3");
  assert.deepEqual(yt.json.items.map(i => i.id), ["a1", "c3"]);
  assert.equal((await body("https://oauth2.googleapis.com/token", { method: "POST" })).json.access_token, "bench-access-token");
  assert.equal((await body("https://www.googleapis.com/youtube/v3/playlistItems", { method: "POST" })).status, 200);
  // not allow-listed: webhooks, unknown hosts and unknown paths fail closed (null -> the wrapper throws)
  for (const url of ["https://discord.com/api/webhooks/1/abc", "https://example.com/", "https://www.googleapis.com/youtube/v3/channels",
    "https://api.github.com/x"]) assert.equal(respond(new URL(url), {}), null, url);
});

async function loadJobWrapper({ clearResult = () => ({ success: true }), batchResult = list => list.map(() => ({ success: true })) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fn-bg-jobs-test-"));
  fs.mkdirSync(path.join(dir, "workers", "stub"), { recursive: true });
  fs.writeFileSync(path.join(dir, "entry.mjs"), "export default { async scheduled() {}, async queue() {} };");
  fs.writeFileSync(path.join(dir, "workers", "stub", "mod.mjs"), `export async function go(env, mode) {
    const status = (await fetch("https://www.googleapis.com/youtube/v3/videos?id=a,b")).status;
    if (mode === "leak") await fetch("https://example.com/leak");
    await env.DB.prepare("SELECT 1").run();
    return { status };
  }`);
  const jobs = [{ id: "stub", modules: ["workers/stub/mod.mjs"],
    run: "async (env, ctx, kind, imp) => { const m = await imp('workers/stub/mod.mjs'); return await m.go(env, kind); }" }];
  fs.writeFileSync(path.join(dir, "wrapper.mjs"), wrapperSource("entry.mjs", dir, jobs, "tagX"));
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (...a) => { calls.push(a); throw Error("real fetch reached"); };
  const stmts = [], clears = [];
  const db = {
    prepare: q => ({ q, bind(...b) { return { q, b, run: async () => ({ success: true }) }; },
      run: async () => {
        if (!q.startsWith("DELETE FROM ")) return { success: true };
        clears.push(q);
        return clearResult(q);
      } }),
    batch: async list => { stmts.push(list.map(s => s.q)); return batchResult(list, stmts.length); },
  };
  const env = { DB: db, KV: { delete: async () => {}, put: async () => {} }, R2: {} };
  const mod = await import(pathToFileURL(path.join(dir, "wrapper.mjs")).href + "?t=" + Math.random());
  const call = async (p, init = {}) => {
    const res = await mod.default.fetch(new Request("http://127.0.0.1" + p, { method: "POST", ...init }), env, {});
    return { status: res.status, text: await res.text() };
  };
  return { call, calls, stmts, clears, restore: () => { globalThis.fetch = original; fs.rmSync(dir, { recursive: true, force: true }); } };
}

test("U02: named-job route lets only allow-listed synthetic hosts through, and only while a job runs", async () => {
  const w = await loadJobWrapper();
  try {
    const ok = await w.call("/__bench/job?job=stub&kind=normal");
    assert.equal(ok.status, 200);
    const okBody = JSON.parse(ok.text);
    assert.equal(okBody.synthetic, 1);
    assert.equal(okBody.outbound, 0);
    assert.equal(okBody.d1, 1);
    const leak = await w.call("/__bench/job?job=stub&kind=leak");
    assert.equal(leak.status, 500, "the fail-closed trap throws inside the job: never a 200");
    const leakBody = JSON.parse(leak.text);
    assert.equal(leakBody.reason, "job_failed");
    assert.equal(leakBody.outbound, 1);
    assert.equal(validateJobSample({ check: () => true }, "normal", leak.status, leak.text), false);
    assert.equal((await w.call("/__bench/job?job=nope")).status, 404);
    assert.equal((await w.call("/__bench/build")).text, "tagX");
    assert.equal(w.calls.length, 0, "no call ever reached the real fetch");
  } finally { w.restore(); }
});

test("U02: seed route clears tables one by one and seeds in bounded batches", async () => {
  const w = await loadJobWrapper();
  try {
    const sql = Array.from({ length: 45 }, (_, i) => ["INSERT INTO t VALUES (?)", i]);
    const r = await w.call("/__bench/seed", { body: JSON.stringify({ clearTables: ["a", "b"], sql }) });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(w.stmts.map(b => b.length), [40, 5], "at most 40 statements per D1 batch");
    assert.equal(w.stmts[0][0], "INSERT INTO t VALUES (?)");
  } finally { w.restore(); }
});

test("MIG-0610: normal seed rejects unsuccessful or incomplete D1 receipts before measurement", async () => {
  const good = list => list.map(() => ({ success: true }));
  const sql = Array.from({ length: 45 }, (_, i) => ["INSERT INTO t VALUES (?)", i]);
  const spec = { body: JSON.stringify({ clearTables: ["a", "b"], sql }) };
  const cases = [
    ["clear false", { clearResult: () => ({ success: false }) }, 1, 0],
    ["clear absent", { clearResult: () => undefined }, 1, 0],
    ["clear nonboolean", { clearResult: () => ({ success: "true" }) }, 1, 0],
    ["clear rejection", { clearResult: () => { throw Error("clear failure"); } }, 1, 0],
    ["batch absent", { batchResult: () => null }, 2, 1],
    ["batch empty", { batchResult: () => [] }, 2, 1],
    ["batch short", { batchResult: list => good(list).slice(1) }, 2, 1],
    ["batch long", { batchResult: list => [...good(list), { success: true }] }, 2, 1],
    ["batch failed", { batchResult: list => [{ success: false }, ...good(list).slice(1)] }, 2, 1],
    ["batch sparse", { batchResult: list => { const r = good(list); delete r[0]; return r; } }, 2, 1],
    ["batch nonboolean", { batchResult: list => [{ success: 1 }, ...good(list).slice(1)] }, 2, 1],
    ["batch rejection", { batchResult: () => { throw Error("batch failure"); } }, 2, 1],
    ["second batch failed", { batchResult: (list, n) => n === 2 ? [{ success: false }, ...good(list).slice(1)] : good(list) }, 2, 2],
  ];
  for (const [label, options, deletes, batches] of cases) {
    const w = await loadJobWrapper(options);
    try {
      const r = await w.call("/__bench/seed", spec);
      assert.equal(r.status, 500, label);
      assert.equal(JSON.parse(r.text).reason, "seed_failed", label);
      assert.equal(w.clears.length, deletes, label);
      assert.equal(w.stmts.length, batches, label);
    } finally { w.restore(); }
  }
  const w = await loadJobWrapper();
  try {
    const r = await w.call("/__bench/seed", spec);
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.text), { ok: true });
    assert.equal(w.clears.length, 2);
    assert.deepEqual(w.stmts.map(b => b.length), [40, 5]);
  } finally { w.restore(); }
});

test("MIG-0610: D1 calibration verifies every SELECT receipt and its exact request count", async () => {
  const w = await loadWrapper("export default { async scheduled() {}, async queue() {} };");
  try {
    for (const [suffix, expected] of [["", 1], ["?n=1", 1], ["?n=17", 17]]) {
      let reads = 0;
      const r = await w.call({ path: "/__bench/d1" + suffix, body: "{}" },
        { DB: { prepare(sql) {
          assert.equal(sql, "SELECT 1 AS x");
          return { first: async () => { reads++; return { x: 1 }; } };
        } } });
      assert.equal(r.status, 200);
      assert.equal(r.text, "ok");
      assert.equal(reads, expected);
    }
    for (const value of ["0", "2", "-1", "17.5", "017", "NaN", "1000000000", ""]) {
      let reads = 0;
      const r = await w.call({ path: "/__bench/d1?n=" + value, body: "{}" },
        { DB: { prepare() { reads++; throw Error("unexpected prepare"); } } });
      assert.equal(r.status, 400, value);
      assert.equal(reads, 0, value);
    }
    for (const failed of [null, undefined, {}, { x: "1" }, { x: 0 }, { x: 2 }, "throw"]) {
      let reads = 0;
      const r = await w.call({ path: "/__bench/d1?n=17", body: "{}" },
        { DB: { prepare() { return { first: async () => {
          reads++;
          if (reads === 4) {
            if (failed === "throw") throw Error("D1 failed");
            return failed;
          }
          return { x: 1 };
        } }; } } });
      assert.equal(r.status, 500);
      assert.notEqual(r.text, "ok");
      assert.equal(reads, 4);
    }
  } finally { w.restore(); }
});

test("MIG-0610: host accepts only an explicit successful fixture seed receipt", () => {
  assert.equal(validBackgroundSeedResponse(200, '{"ok":true}'), true);
  assert.equal(validBackgroundSeedResponse(200, ' { "ok" : true } '), true);
  for (const status of [201, 204, 400, 500])
    assert.equal(validBackgroundSeedResponse(status, '{"ok":true}'), false);
  for (const text of ["", "ok", "null", "[]", "true", "{}", '{"ok":false}', '{"ok":"true"}', '{"ok":true,"error":"partial"}', '{"other":true}', undefined])
    assert.equal(validBackgroundSeedResponse(200, text), false);
});

test("D-14-1 verdict: max is judged against 8 ms and a noisy baseline makes 4-12 ms INCONCLUSIVE", () => {
  assert.equal(backgroundVerdict(3, 0.5, 0.1), "PASS");
  assert.equal(backgroundVerdict(30, 0.5, 0.1), "FAIL");
  assert.equal(backgroundVerdict(null, 0, 0.1), "NOT_MEASURED");
  assert.equal(backgroundVerdict(5, 4, 0.1), "INCONCLUSIVE");
  assert.equal(backgroundVerdict(12, 4, 0.1), "INCONCLUSIVE");
  assert.equal(backgroundVerdict(2, 4, 0.1), "PASS");
  assert.equal(backgroundVerdict(40, 4, 0.1), "FAIL");
});

test("U03 renderMarkdown prints per-kind p50/p95/max and the cap only for jobs over budget", () => {
  const kind = max => ({ n: 50, p50: max / 2, p95: max * 0.9, max, unexpectedStatus: 0, maxD1Statements: 7 });
  const summary = (o, n, l, i, c, resolutionMs=0.1) => ({ overallMax: o, resolutionMs, kinds: { normal: kind(n), limit: kind(l), invalid: kind(i), cold: kind(c) } });
  const report = {
    kinds: ["normal", "limit", "invalid", "cold"],
    jobs: [
      { id: "slow", worker: "sync", limitItems: 100, noiseMs: 0.4, validMeasure: true, summary: summary(20, 2, 20, 1, 5) },
      { id: "fast", worker: "fast", limitItems: 6, noiseMs: 0.4, validMeasure: true, summary: summary(3, 1, 3, 1, 2) },
      { id: "bad", worker: "fast", limitItems: 6, noiseMs: 0.4, validMeasure: false, summary: summary(3, 1, 3, 1, 2) },
    ],
    triggers: [],
  };
  const md = renderMarkdown(report);
  assert.match(md, /\| `slow` \| limit \| 50 \| 10\.00 \| 18\.00 \| 20\.00 \| 0 \| 7 \|/);
  assert.match(md, /\| `slow` \| sync \| 100 \| 0\.40 \| 2\.00 \| 20\.00 \| \*\*FAIL\*\* \| 3 \|/);
  assert.match(md, /\| `fast` \| fast \| 6 \| 0\.40 \| 1\.00 \| 3\.00 \| \*\*PASS\*\* \| - \|/);
  assert.match(md, /\*\*INVALID\*\*/);
  const coarse = {...report.jobs[1], summary: summary(6,1,6,1,2,3)};
  assert.match(renderMarkdown({...report,jobs:[coarse]}), /\*\*INCONCLUSIVE\*\*/);
  // A noisy or borderline over-budget max is not a confirmed failure. Keep
  // the diagnostic row but do not recommend a cap from an inconclusive sample.
  for (const scoped of [false, true]) {
    for (const [noise, max, expected, cap] of [
      [4, 9, "INCONCLUSIVE", "-"], [4, 12, "INCONCLUSIVE", "-"],
      [0.5, 8.2, "INCONCLUSIVE", "-"], [0.4, 20, "FAIL", "3"],
    ]) {
      const sample = campaignFixture(["cache-cleanup"]);
      const row = sample.jobs[0];
      row.noiseMs = noise;
      row.summary.noiseMs = noise;
      row.summary.kinds.normal.max = 2;
      row.summary.kinds.limit.max = max;
      row.summary.overallMax = max;
      row.summary.verdict = expected;
      for (const entry of sample.baselineReceipts)
        for (const receipt of entry.samples) receipt.cpuMs = noise;
      if (!scoped) delete sample.campaign;
      assert.equal(backgroundCampaignReceipt(sample), scoped ? "PARTIAL" : "LEGACY");
      const rendered = renderMarkdown(sample).split("\n").find(line =>
        line.startsWith("| `cache-cleanup` | content |"));
      assert.ok(rendered?.includes("**" + expected + "**"), rendered);
      assert.ok(rendered.endsWith("| " + cap + " |"), rendered);
    }
  }
  // Idle Cron timings measure trigger overhead, not a one-item job cost.
  const idle = { id: "content.scheduled", worker: "content", noiseMs: 0.4,
    validMeasure: true, summary: summary(20, 2, 20, 1, 5) };
  for (const trigger of [idle, {...idle, id:"historical-trigger", limitItems:100}]) {
    const row = renderMarkdown({...report, jobs:[], triggers:[trigger]}).split("\n")
      .find(line => line.startsWith("| `" + trigger.id + "` | content |"));
    assert.ok(row?.includes("**FAIL**"), row);
    assert.ok(row.endsWith("| - |"), row);
  }
  for (const limitItems of [undefined, null, 0, -1, 1.5, "100"]) {
    const missingLimit = {...report.jobs[0], limitItems};
    const row = renderMarkdown({...report,jobs:[missingLimit]}).split("\n")
      .find(line => line.startsWith("| `slow` | sync |"));
    assert.ok(row?.includes("**FAIL**"), row);
    assert.ok(row.endsWith("| - |"), row);
  }
  const full = campaignFixture();
  const trigger = full.triggers[0];
  trigger.summary.kinds.limit.max = 20;
  trigger.summary.overallMax = 20;
  trigger.summary.verdict = "FAIL";
  assert.equal(backgroundCampaignReceipt(full), "FULL");
  const fullRow = renderMarkdown(full).split("\n")
    .find(line => line.startsWith("| `" + trigger.id + "` | " + trigger.worker + " |"));
  assert.ok(fullRow?.includes("**FAIL**"), fullRow);
  assert.ok(fullRow.endsWith("| - |"), fullRow);
  const legacy = {...report.jobs[1], summary:{...report.jobs[1].summary}};
  delete legacy.summary.resolutionMs;
  assert.match(renderMarkdown({...report,jobs:[legacy]}), /\*\*NOT_MEASURED\*\*/);
});

test("U02: the wrapper source embeds a literal import() per declared module so wrangler bundles it", () => {
  const jobs = JOBS.filter(j => j.worker === "content");
  const src = wrapperSource("workers/content-jobs/index.ts", REPO, jobs, "b0");
  for (const m of new Set(jobs.flatMap(j => j.modules))) {
    assert.ok(src.includes('import("' + path.join(REPO, m).replaceAll("\\", "/") + '")'), m);
  }
  assert.ok(src.indexOf("globalThis.fetch = async") < src.indexOf("await import("), "trap precedes entry import");
  assert.ok(!src.includes("https://discord.com") && !src.includes("https://youtube.googleapis.com"));
});

test("MIG-0610 T00a: strict D1 trace replay preserves SQL/binds, returns cloned rows and exhausts trace", async () => {
  const trace = [
    { settlement: "serial-v1", request: { op: "first", sql: "SELECT ? AS value", binds: [["str", "abc"]], args: [] },
      result: { value: "abc" } },
    { settlement: "serial-v1", request: { op: "batch", statements: [
      { sql: "UPDATE q SET n = ?", binds: [["num", 2]] },
      { sql: "INSERT INTO q (blob) VALUES (?)", binds: [["bytes", [0, 255]]] },
    ] }, result: [{ success: true, meta: { changes: 1 } }, { success: true, meta: { changes: 1 } }] },
    { settlement: "serial-v1", request: { op: "exec", sql: "PRAGMA foreign_keys=ON" }, result: { count: 0, duration: 0 } },
  ];
  const replay = createStrictD1TraceReplay(trace);
  const first = await replay.db.prepare("SELECT ? AS value").bind("abc").first();
  assert.deepEqual(first, { value: "abc" });
  first.value = "corrupted";
  assert.equal(trace[0].result.value, "abc");
  assert.deepEqual(await replay.db.batch([
    replay.db.prepare("UPDATE q SET n = ?").bind(2),
    replay.db.prepare("INSERT INTO q (blob) VALUES (?)").bind(new Uint8Array([0, 255])),
  ]), [{ success: true, meta: { changes: 1 } }, { success: true, meta: { changes: 1 } }]);
  assert.deepEqual(await replay.db.exec("PRAGMA foreign_keys=ON"), { count: 0, duration: 0 });
  assert.equal(replay.consumed(), 3);
  replay.assertExhausted();
});

test("MIG-0610 T00a: D1 replay rejects tampered SQL/binds/operation, missing batch and unused work", async () => {
  const entry = { settlement: "serial-v1", request: { op: "first", sql: "SELECT ?", binds: [["num", 1]], args: [] }, result: { x: 1 } };
  for (const invoke of [
    db => db.prepare("SELECT 2").bind(1).first(),
    db => db.prepare("SELECT ?").bind(2).first(),
    db => db.prepare("SELECT ?").bind(1).all(),
    db => db.batch([db.prepare("SELECT ?").bind(1)]),
  ]) {
    const replay = createStrictD1TraceReplay([entry]);
    await assert.rejects(async () => invoke(replay.db), /D1 replay trace mismatch/);
    assert.equal(replay.consumed(), 0);
    assert.throws(() => replay.assertExhausted(), /D1 replay invalidated/);
  }
  const replay = createStrictD1TraceReplay([entry]);
  assert.deepEqual(await replay.db.prepare("SELECT ?").bind(1).first(), { x: 1 });
  await assert.rejects(async () => replay.db.prepare("SELECT ?").bind(1).first(), /mismatch/);
  assert.throws(() => replay.assertExhausted(), /D1 replay invalidated/);
  const missingResult = createStrictD1TraceReplay([{ settlement: "serial-v1", request: entry.request }]);
  await assert.rejects(async () => missingResult.db.prepare("SELECT ?").bind(1).first(), /mismatch/);
});

test("MIG-0610 T00a: malformed and unsupported D1 replay operations are not silently approximated", async () => {
  assert.throws(() => createStrictD1TraceReplay(null), /invalid/);
  assert.throws(() => createStrictD1TraceReplay(Array(2001).fill({})), /invalid/);
  const replay = createStrictD1TraceReplay([]);
  assert.throws(() => replay.db.prepare("SELECT ?").bind({ secret: "not a D1 scalar" }), /unsupported/);
  assert.throws(() => replay.db.prepare("SELECT ?").bind(Number.NaN), /unsupported/);
  assert.throws(() => replay.db.batch([]), /invalid/);
  assert.throws(() => replay.db.batch([{}]), /invalid/);
  assert.equal(replay.db.withSession, undefined, "unsupported D1 APIs must not fall back to real DB");
  assert.throws(() => replay.assertExhausted(), /D1 replay invalidated/);
});


test("MIG-0610 T00b1: real DB recording round-trips a seeded multi-operation job into strict replay", async () => {
  const calls = [];
  const statement = (sql, args = []) => ({
    bind(...values) { return statement(sql, values); },
    async first() { calls.push(["first", sql, ...args]); return { item: "seeded", count: 2 }; },
    async all() { calls.push(["all", sql, ...args]); return { results: [{ id: 3 }], success: true }; },
    async run() { calls.push(["run", sql, ...args]); return { success: true, meta: { changes: 1 } }; },
    async raw() { calls.push(["raw", sql, ...args]); return [[3, "ok"]]; },
  });
  const realDb = {
    prepare: sql => statement(sql),
    async batch(stmts) {
      assert.equal(stmts.length, 2);
      const a = await stmts[0].run(), b = await stmts[1].run();
      return [a, b];
    },
    async exec(sql) { calls.push(["exec", sql]); return { count: 1, duration: 0.1 }; },
  };
  const recorder = createStrictD1TraceRecorder(realDb);
  const first = await recorder.db.prepare("SELECT * FROM foo WHERE id=?").bind(3).first();
  assert.deepEqual(first, { item: "seeded", count: 2 });
  const all = await recorder.db.prepare("SELECT id FROM foo").all();
  assert.deepEqual(all.results, [{ id: 3 }]);
  const changes = await recorder.db.batch([
    recorder.db.prepare("UPDATE foo SET id=?").bind(3),
    recorder.db.prepare("INSERT INTO foo(id) VALUES(?)").bind(4),
  ]);
  assert.equal(changes[0].meta.changes, 1);
  assert.deepEqual(await recorder.db.exec("SELECT 1"), { count: 1, duration: 0.1 });
  const trace = recorder.snapshot();
  assert.deepEqual(trace.map(x => x.request.op), ["first", "all", "batch", "exec"]);
  assert.deepEqual(calls.map(x => x[0]), ["first", "all", "run", "run", "exec"]);
  const replay = createStrictD1TraceReplay(trace);
  assert.deepEqual(await replay.db.prepare("SELECT * FROM foo WHERE id=?").bind(3).first(), first);
  assert.deepEqual(await replay.db.prepare("SELECT id FROM foo").all(), all);
  assert.deepEqual(await replay.db.batch([
    replay.db.prepare("UPDATE foo SET id=?").bind(3),
    replay.db.prepare("INSERT INTO foo(id) VALUES(?)").bind(4),
  ]), changes);
  assert.deepEqual(await replay.db.exec("SELECT 1"), { count: 1, duration: 0.1 });
  replay.assertExhausted();
  trace[0].result.count = 999;
  assert.equal(recorder.snapshot()[0].result.count, 2, "snapshots must not expose internal trace");
});

test("MIG-0610 T00b1: in-flight, rejected, unsupported, and tampered recordings fail closed", async () => {
  let release;
  const deferred = new Promise(resolve => { release = resolve; });
  const db = {
    prepare: sql => ({
      bind() { return this; },
      first() { return deferred; },
      all() { throw Error("simulated D1 failure"); },
      run() { return Promise.resolve({ success: true }); },
      raw() { return Promise.resolve([]); },
    }),
    batch: async () => [],
    exec: async () => ({ count: 1 }),
  };
  const recorder = createStrictD1TraceRecorder(db);
  const pending = recorder.db.prepare("SELECT 1").first();
  assert.throws(() => recorder.snapshot(), /incomplete/);
  release({ result: 1 });
  await pending;
  assert.deepEqual(recorder.snapshot()[0].result, { result: 1 });
  const trace = recorder.snapshot();
  const strict = createStrictD1TraceReplay(trace);
  await assert.rejects(async () => strict.db.prepare("SELECT 2").first(), /mismatch/);
  assert.throws(() => strict.assertExhausted(), /invalidated/);
  assert.equal(recorder.db.withSession, undefined);
  const badBind = createStrictD1TraceRecorder(db);
  assert.throws(() => badBind.db.prepare("SELECT 1").bind({ nonD1: 1 }), /unsupported/);
  assert.throws(() => badBind.snapshot(), /incomplete or failed/);
  const badBatch = createStrictD1TraceRecorder(db);
  assert.throws(() => badBatch.db.batch([{}]), /invalid/);
  assert.throws(() => badBatch.snapshot(), /incomplete or failed/);
  const failedOperation = createStrictD1TraceRecorder(db);
  await assert.rejects(async () => failedOperation.db.prepare("SELECT 2").all(), /simulated D1 failure/);
  assert.throws(() => failedOperation.snapshot(), /incomplete or failed/);
  assert.throws(() => createStrictD1TraceRecorder({}), /invalid/);
});

test("MIG-0610 T00b2: serial trace refuses overlapping record/replay dispatch and legacy traces", async () => {
  const entry = sql => ({ settlement: "serial-v1", request: { op: "all", sql, binds: [], args: [] },
    result: { success: true, results: [{ sql }] } });
  const first = entry("SELECT 1");
  const second = entry("SELECT 2");
  const { settlement: _mode, ...legacy } = first;
  assert.throws(() => createStrictD1TraceReplay([legacy]), /invalid D1 replay trace/);
  assert.throws(() => createStrictD1TraceReplay([{ ...first, settlement: "parallel-v1" }]), /invalid D1 replay trace/);
  const makeProvider = () => {
    const calls = [], resolves = [];
    const deferred = sql => {
      calls.push(sql);
      return new Promise(resolve => resolves.push(resolve));
    };
    const db = {
      prepare: sql => ({
        first: () => deferred(sql),
        all: () => deferred(sql),
        run: () => deferred(sql),
        raw: () => deferred(sql),
      }),
      batch: () => deferred("batch"),
      exec: sql => deferred(sql),
    };
    return { db, calls, resolves };
  };
  for (const op of ["first", "all", "run", "raw", "batch", "exec"]) {
    const invoke = db => op === "batch" ? db.batch([db.prepare("SELECT 2")])
      : op === "exec" ? db.exec("SELECT 2") : db.prepare("SELECT 2")[op]();
    const provider = makeProvider();
    const recorder = createStrictD1TraceRecorder(provider.db);
    const a = recorder.db.prepare("SELECT 1").all();
    assert.throws(() => recorder.snapshot(), /incomplete/);
    await assert.rejects(async () => invoke(recorder.db), /overlap/);
    assert.deepEqual(provider.calls, ["SELECT 1"], "second call is never sent to provider");
    provider.resolves[0](first.result);
    assert.deepEqual(await a, first.result);
    assert.throws(() => recorder.snapshot(), /incomplete or failed/);
    await assert.rejects(async () => recorder.db.prepare("SELECT 2").all(), /already invalid/);
    assert.deepEqual(provider.calls, ["SELECT 1"]);

    const replay = createStrictD1TraceReplay([first, second]);
    const b = replay.db.prepare("SELECT 1").all();
    assert.throws(() => replay.assertExhausted(), /incomplete/);
    // Invoke synchronously in the same turn before awaiting the rejection.
    await assert.rejects(async () => invoke(replay.db), /overlap/);
    assert.deepEqual(await b, first.result);
    assert.equal(replay.consumed(), 1, "overlap never consumes a second receipt");
    assert.throws(() => replay.assertExhausted(), /invalidated/);
    await assert.rejects(async () => replay.db.prepare("SELECT 2").all(), /invalidated/);
  }

  const provider = makeProvider();
  const recorder = createStrictD1TraceRecorder(provider.db);
  const a = recorder.db.prepare("SELECT 1").all();
  provider.resolves[0](first.result);
  assert.deepEqual(await a, first.result);
  const b = recorder.db.prepare("SELECT 2").all();
  provider.resolves[1](second.result);
  assert.deepEqual(await b, second.result);
  assert.deepEqual(recorder.snapshot(), [first, second]);
  const replay = createStrictD1TraceReplay(recorder.snapshot());
  assert.deepEqual(await replay.db.prepare("SELECT 1").all(), first.result);
  const last = replay.db.prepare("SELECT 2").all();
  assert.throws(() => replay.assertExhausted(), /incomplete/);
  assert.deepEqual(await last, second.result);
  replay.assertExhausted();
});

test("MIG-0610 T00: caught mismatch permanently invalidates replay and recorded trace", async () => {
  const trace = [{ settlement: "serial-v1", request: { op: "first", sql: "SELECT ?", binds: [["num", 1]], args: [] }, result: { x: 1 } }];
  const replay = createStrictD1TraceReplay(trace);
  await assert.rejects(async () => replay.db.prepare("SELECT ?").bind(2).first(), /mismatch/);
  await assert.rejects(async () => replay.db.prepare("SELECT ?").bind(1).first(), /previously invalidated/);
  assert.throws(() => replay.assertExhausted(), /invalidated/);
  const recorder = createStrictD1TraceRecorder({
    prepare: () => ({ bind() { return this; }, async first() { return { x: 1 }; } }),
    batch: async () => [], exec: async () => ({}),
  });
  await recorder.db.prepare("SELECT ?").first();
  assert.equal(recorder.snapshot().length, 1);
  try { recorder.db.batch([{}]); } catch { /* job may swallow the exception */ }
  assert.throws(() => recorder.snapshot(), /incomplete or failed/);

  // Catching an argument/signature exception must never leave a valid trace.
  const rawEntry = { settlement: "serial-v1", request: { op: "raw", sql: "SELECT 1", binds: [], args: [{ columnNames: true }] }, result: [["value"], [1]] };
  const cyclic = {}; cyclic.self = cyclic;
  let hookCalls = 0;
  const probes = [
    db => db.prepare("SELECT 1").raw(cyclic),
    db => db.prepare("SELECT 1").raw({ columnNames: 1n }),
    db => db.prepare("SELECT 1").raw({ get columnNames() { hookCalls++; throw Error("getter"); } }),
    db => db.prepare("SELECT 1").raw({ get columnNames() { hookCalls++; return true; } }),
    db => db.prepare("SELECT 1").raw({ columnNames: false, toJSON() { hookCalls++; return { columnNames: true }; } }),
    db => db.prepare("SELECT 1").raw({ columnNames: true, [Symbol("extra")]: true }),
    db => db.prepare("SELECT 1").raw(true),
    db => db.prepare("SELECT 1").raw({ columnNames: true }, {}),
    db => db.prepare("SELECT 1").first(null),
    db => db.prepare("SELECT 1").all(1),
    db => db.prepare("SELECT 1").run(1),
    db => { const b = new ArrayBuffer(1); structuredClone(b,{transfer:[b]}); return db.prepare("SELECT 1").bind(b).raw({columnNames:true}); },
    db => { const b = new ArrayBuffer(1), v = new Uint8Array(b); structuredClone(b,{transfer:[b]}); return db.prepare("SELECT 1").bind(v).raw({columnNames:true}); },
  ];
  let providerCalls = 0;
  const statement = {
    bind() { providerCalls++; return this; },
    first(column) { providerCalls++; return Promise.resolve(column ?? { value: 1 }); },
    all() { providerCalls++; return Promise.resolve({ success: true, results: [] }); },
    run() { providerCalls++; return Promise.resolve({ success: true }); },
    raw(options) { providerCalls++; return Promise.resolve(options?.columnNames ? [["value"],[1]] : [[1]]); },
  };
  const provider = { prepare: () => statement, batch: async () => [], exec: async () => ({}) };
  for (const probe of probes) {
    const r = createStrictD1TraceReplay([rawEntry]);
    await assert.rejects(async () => probe(r.db));
    assert.equal(r.consumed(), 0);
    await assert.rejects(async () => r.db.prepare("SELECT 1").raw({ columnNames: true }), /invalidated/);
    assert.throws(() => r.assertExhausted(), /invalidated/);
    const rec = createStrictD1TraceRecorder(provider);
    const before = providerCalls;
    await assert.rejects(async () => probe(rec.db));
    assert.equal(providerCalls, before, "invalid args must not reach provider");
    await assert.rejects(async () => rec.db.prepare("SELECT 1").raw({columnNames:true}), /already invalid/);
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
  }
  assert.equal(hookCalls, 0);
  const poison = { ...rawEntry, request: { ...rawEntry.request, args: [cyclic] } };
  assert.throws(() => createStrictD1TraceReplay([poison]), /invalid D1 replay trace/);
  for (const options of [undefined, {}, { columnNames: undefined }, {columnNames:false}, {columnNames:true}, Object.assign(Object.create(null),{columnNames:true})]) {
    const rec = createStrictD1TraceRecorder(provider);
    const actual = await rec.db.prepare("SELECT 1").raw(options);
    const roundTrip = createStrictD1TraceReplay(rec.snapshot());
    assert.deepEqual(await roundTrip.db.prepare("SELECT 1").raw(options), actual);
    roundTrip.assertExhausted();
  }
  for (const column of [undefined, "value", ""]) {
    const rec = createStrictD1TraceRecorder(provider);
    const actual = await rec.db.prepare("SELECT 1").first(column);
    const roundTrip = createStrictD1TraceReplay(rec.snapshot());
    assert.deepEqual(await roundTrip.db.prepare("SELECT 1").first(column), actual);
    roundTrip.assertExhausted();
  }
});

test("MIG-0610 T00 replay snapshots caller trace before any measured operations", async () => {
  const trace = [{ settlement: "serial-v1", request: { op: "first", sql: "SELECT ? AS n",
    binds: [["num", 2]], args: [] }, result: { n: 2 } }];
  const replay = createStrictD1TraceReplay(trace);
  trace[0].request.sql = "SELECT 99";
  trace[0].result.n = 99;
  trace.push({ settlement: "serial-v1", request: { op: "exec", sql: "DROP TABLE fixture" }, result: {} });
  assert.deepEqual(await replay.db.prepare("SELECT ? AS n").bind(2).first(), { n: 2 });
  replay.assertExhausted();
  const hostile = [{ settlement: "serial-v1", request: { op: "first", sql: "SELECT 1", binds: [], args: [] },
    result: { value: 1, nonCloneable() {} } }];
  assert.throws(() => createStrictD1TraceReplay(hostile), /invalid D1 replay trace/);
});


test("MIG-0610 T00: prepared statement identity is private and malformed batches poison both adapters", async () => {
  const providerCalls = [];
  const provider = {
    prepare: sql => ({
      async first() { providerCalls.push(sql); return { sql }; },
    }),
    async batch(stmts) {
      providerCalls.push("batch");
      return Promise.all(stmts.map(async s => ({ success: true, ...await s.first() })));
    },
    async exec() { return {}; },
  };
  const one = { sql: "SELECT 1", binds: [] };
  const two = { sql: "SELECT 2", binds: [] };
  const batchEntry = { settlement: "serial-v1", request: { op: "batch", statements: [one, two, one] },
    result: [{ success: true, sql: one.sql }, { success: true, sql: two.sql }, { success: true, sql: one.sql }] };
  const firstEntry = { settlement: "serial-v1", request: { op: "first", ...one, args: [] }, result: { sql: one.sql } };

  const replay = createStrictD1TraceReplay([firstEntry]);
  const wrong = replay.db.prepare(two.sql);
  assert.equal(Object.getOwnPropertySymbols(wrong).length, 0, "no exposed SQL descriptor");
  assert.equal(Object.isFrozen(wrong), true);
  await assert.rejects(async () => wrong.first(), /mismatch/);
  assert.throws(() => replay.assertExhausted(), /invalidated/);

  const recorder = createStrictD1TraceRecorder(provider);
  const stmt = recorder.db.prepare(two.sql);
  assert.equal(Object.getOwnPropertySymbols(stmt).length, 0, "no exposed provider statement");
  assert.equal(Object.isFrozen(stmt), true);
  assert.deepEqual(await stmt.first(), { sql: two.sql });
  assert.equal(recorder.snapshot()[0].request.sql, two.sql);

  let getterCalls = 0;
  const badBatches = [
    (db, foreign) => [foreign, db.prepare(two.sql), db.prepare(one.sql)],
    db => [Object.assign({}, db.prepare(one.sql)), db.prepare(two.sql), db.prepare(one.sql)],
    db => [db.prepare(one.sql), , db.prepare(one.sql)],
    db => {
      const a = [db.prepare(one.sql), db.prepare(two.sql), db.prepare(one.sql)];
      Object.defineProperty(a, "0", { get() { getterCalls++; throw Error("getter"); } });
      return a;
    },
    db => {
      const a = Proxy.revocable([db.prepare(one.sql)], {});
      a.revoke();
      return a.proxy;
    },
    db => {
      const a = [db.prepare(one.sql), db.prepare(two.sql), db.prepare(one.sql)];
      return new Proxy(a, { getOwnPropertyDescriptor() { throw Error("proxy"); } });
    },
  ];
  for (const bad of badBatches) {
    const r = createStrictD1TraceReplay([batchEntry]);
    const other = createStrictD1TraceReplay([batchEntry]);
    await assert.rejects(async () => r.db.batch(bad(r.db, other.db.prepare(one.sql))));
    assert.equal(r.consumed(), 0);
    await assert.rejects(async () => r.db.batch([r.db.prepare(one.sql), r.db.prepare(two.sql), r.db.prepare(one.sql)]), /invalidated/);
    assert.throws(() => r.assertExhausted(), /invalidated/);
    const rec = createStrictD1TraceRecorder(provider);
    const otherRec = createStrictD1TraceRecorder(provider);
    const before = providerCalls.length;
    await assert.rejects(async () => rec.db.batch(bad(rec.db, otherRec.db.prepare(one.sql))));
    assert.equal(providerCalls.length, before, "invalid batch never reaches provider");
    await assert.rejects(async () => rec.db.batch([rec.db.prepare(one.sql)]), /already invalid/);
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
  }
  assert.equal(getterCalls, 0, "do not invoke caller array accessors");

  // The actual own data indices, not a caller's .some/.map, define a batch.
  const ordered = db => {
    const first = db.prepare(one.sql);
    const a = [first, db.prepare(two.sql), first];
    a.some = a.map = () => { throw Error("caller array method"); };
    return a;
  };
  const good = createStrictD1TraceRecorder(provider);
  assert.deepEqual(await good.db.batch(ordered(good.db)), batchEntry.result);
  assert.deepEqual(good.snapshot(), [batchEntry]);
  const roundTrip = createStrictD1TraceReplay(good.snapshot());
  assert.deepEqual(await roundTrip.db.batch(ordered(roundTrip.db)), batchEntry.result);
  roundTrip.assertExhausted();
});


test("MIG-0610 T00: unsuccessful or malformed D1 result receipts invalidate recording and replay", async () => {
  const one = { sql: "SELECT 1", binds: [] };
  const two = { sql: "SELECT 2", binds: [] };
  const requestFor = op => op === "batch"
    ? { op, statements: [one, two] }
    : { op, ...one, args: [] };
  const invoke = (db, op) => op === "batch"
    ? db.batch([db.prepare(one.sql), db.prepare(two.sql)])
    : db.prepare(one.sql)[op]();
  const ok = { success: true, results: [], meta: { changes: 0 } };
  const validFirst = { settlement: "serial-v1", request: { op: "first", ...one, args: [] }, result: { value: 1 } };
  let calls = 0;
  const makeProvider = result => ({
    prepare: () => ({
      async first() { calls++; return { value: 1 }; },
      async all() { calls++; return result; },
      async run() { calls++; return result; },
    }),
    async batch() { calls++; return result; },
    async exec() { return {}; },
  });
  const bad = [null, false, {}, [], { success: false, results: [] },
    { success: "true", results: [] }, { success: 1, results: [] },
    { success: true, results: [], error: "fixture failed" }, { success: true, results: null }];
  const cases = [
    ...["all", "run"].flatMap(op => bad.map(result => [op, result])),
    ["all", { success: true }],
    ...[null, [], [ok], [ok, ok, ok], [ok, ,], [ok, null], [ok, {}],
      [ok, { success: false }], [ok, { success: true, results: false }]].map(result => ["batch", result]),
  ];
  for (const [op, result] of cases) {
    const rec = createStrictD1TraceRecorder(makeProvider(result));
    const before = calls;
    await assert.rejects(async () => invoke(rec.db, op), /invalid or unsuccessful D1 trace result/);
    assert.equal(calls, before + 1, "provider did return the bad receipt");
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
    await assert.rejects(async () => rec.db.prepare(one.sql).first(), /already invalid/);
    assert.equal(calls, before + 1, "invalid recording must not dispatch again");

    const replay = createStrictD1TraceReplay([{ settlement: "serial-v1", request: requestFor(op), result }, validFirst]);
    await assert.rejects(async () => invoke(replay.db, op), /invalid or unsuccessful D1 trace result/);
    assert.equal(replay.consumed(), 0);
    await assert.rejects(async () => replay.db.prepare(one.sql).first(), /invalidated/);
    assert.throws(() => replay.assertExhausted(), /invalidated/);
  }
  let getterCalls = 0;
  const accessor = { results: [], get success() { getterCalls++; return true; } };
  const accessorBatch = [ok, ok];
  Object.defineProperty(accessorBatch, "1", { get() { getterCalls++; return ok; } });
  for (const [op, result] of [["all", accessor], ["batch", accessorBatch]]) {
    const rec = createStrictD1TraceRecorder(makeProvider(result));
    await assert.rejects(async () => invoke(rec.db, op), /invalid or unsuccessful D1 trace result/);
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
  }
  assert.equal(getterCalls, 0, "receipt validation does not invoke accessors");

  // Method-specific invalid envelopes, independent of the success flag.
  // A rejected receipt poisons either mode before it can be accepted as a
  // completed trace. A caught mismatch must not be mistaken for a valid job.
  const methodCases = [
    ["first", [], undefined], ["first", [], false], ["first", [], 7],
    ["first", [], []], ["first", ["v"], {}], ["first", ["v"], [256]],
    ["first", ["v"], [-1]], ["first", ["v"], [1.5]], ["first", ["v"], new Array(1)],
    ["raw", [], {}], ["raw", [], [1]], ["raw", [], [[1], [1, 2]]],
    ["raw", [], [[], ,]], ["raw", [], [[,]]], ["raw", [], [[undefined]]],
    ["raw", [{ columnNames: true }], [[1], [2]]],
    ["all", [], { success: true, results: [1] }],
    ["all", [], { success: true, results: [null] }],
    ["all", [], { success: true, results: new Array(1) }],
    ["run", [], { success: true, results: [[]] }],
    ["run", [], { success: true, meta: false }],
    ["run", [], { success: true, meta: { changes: -1 } }],
    ["run", [], { success: true, meta: { rows_read: "1" } }],
    ["run", [], { success: true, meta: { rows_written: 1.5 } }],
    ["run", [], { success: true, meta: { duration: -1 } }],
    ["batch", [], [ok, { success: true, results: [false] }]],
    ["exec", [], null], ["exec", [], {}], ["exec", [], { count: 1 }],
    ["exec", [], { count: -1, duration: 1 }],
    ["exec", [], { count: 1.5, duration: 1 }],
    ["exec", [], { count: 1, duration: "1" }],
    ["exec", [], { count: 1, duration: -1 }],
    ["exec", [], { count: 1, duration: 0, error: "failed" }],
  ];
  const methodRequest = (op, args) => op === "exec" ? { op, sql: one.sql }
    : op === "batch" ? requestFor(op) : { op, ...one, args };
  const methodInvoke = (db, op, args) => op === "exec" ? db.exec(one.sql)
    : op === "batch" ? invoke(db, op) : db.prepare(one.sql)[op](...args);
  const methodProvider = result => ({
    prepare: () => Object.fromEntries(["first", "raw", "all", "run"].map(op => [
      op, async () => { calls++; return result; },
    ])),
    batch: async () => { calls++; return result; },
    exec: async () => { calls++; return result; },
  });
  for (const settlementMode of ["serial-v1", "causal-v2"]) {
    const mode = { settlementMode };
    const entry = (op, args, result) => ({
      settlement: settlementMode, request: methodRequest(op, args), result,
      ...(settlementMode === "causal-v2" ? { dispatchOrder: 0, settlementOrder: 1 } : {}),
    });
    for (const [op, args, result] of methodCases) {
      const rec = createStrictD1TraceRecorder(methodProvider(result), mode);
      const before = calls;
      await assert.rejects(async () => methodInvoke(rec.db, op, args), /invalid or unsuccessful D1 trace result/);
      assert.equal(calls, before + 1);
      assert.throws(() => rec.snapshot(), /incomplete or failed/);
      // Constructor rejects unsupported graph data; ordinary malformed
      // envelopes are rejected by the matched operation, before consumption.
      const replay = createStrictD1TraceReplay([entry(op, args, result)], mode);
      await assert.rejects(async () => methodInvoke(replay.db, op, args), /invalid or unsuccessful D1 trace result/);
      assert.equal(replay.consumed(), 0);
      assert.throws(() => replay.assertExhausted(), /invalidated/);
    }
    for (const [op, args, result] of [
      ["first", [], null], ["first", [], { v: null, other: "value" }],
      ["first", ["v"], null], ["first", ["v"], 0], ["first", ["v"], ""],
      ["first", ["v"], [0, 255]], ["first", ["v"], new Uint8Array([0, 255])],
      ["first", ["v"], new ArrayBuffer(0)],
      ["raw", [], []], ["raw", [{ columnNames: true }], []],
      ["raw", [{ columnNames: true }], [["v"]]],
      ["raw", [{ columnNames: true }], [["v", "w"], [null, 0]]],
      ["raw", [], [[null, "x"], [1, "y"]]],
      ["exec", [], { count: 0, duration: 0 }],
      ["exec", [], { count: 2, duration: 0.125 }],
      ["run", [], { success: true, meta: { changes: 0, rows_read: 2, rows_written: 0, duration: 0.125 } }],
    ]) {
      const rec = createStrictD1TraceRecorder(methodProvider(result), mode);
      assert.deepEqual(await methodInvoke(rec.db, op, args), result);
      const replay = createStrictD1TraceReplay(rec.snapshot(), mode);
      assert.deepEqual(await methodInvoke(replay.db, op, args), result);
      replay.assertExhausted();
    }
  }
  for (const [op, result] of [["all", ok], ["run", ok], ["run", { success: true, meta: { changes: 1 } }],
    ["batch", [ok, { success: true, meta: { changes: 1 } }]]]) {
    const rec = createStrictD1TraceRecorder(makeProvider(result));
    assert.deepEqual(await invoke(rec.db, op), result);
    const replay = createStrictD1TraceReplay(rec.snapshot());
    assert.deepEqual(await invoke(replay.db, op), result);
    replay.assertExhausted();
  }
});


test("MIG-0610 T00: binary binds snapshot exact bytes and never forward caller-owned storage", async () => {
  const received = [];
  const bytes = value => Array.from(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
  const statement = (sql, values = []) => ({
    bind(...args) { received.push(args); return statement(sql, args); },
    async first() { return { bytes: bytes(values[0]) }; },
    async run() { return { success: true, results: [{ bytes: bytes(values[0]) }] }; },
  });
  const provider = { prepare: sql => statement(sql),
    async batch(stmts) { return Promise.all(stmts.map(s => s.run())); },
    async exec() { return {}; },
  };
  const sql = "SELECT ?";
  const make = [
    () => new Uint8Array([0, 255, 37]),
    () => new Uint8Array([91, 0, 255, 37, 92]).subarray(1, 4),
    () => new Uint8Array([0, 255, 37]).buffer,
  ];
  const want = [0, 255, 37];
  for (const makeValue of make) {
    for (const method of ["first", "batch"]) {
      const value = makeValue();
      const rec = createStrictD1TraceRecorder(provider);
      const s = rec.db.prepare(sql).bind(value);
      const forwarded = received.at(-1)[0];
      assert.equal(forwarded === value, false, "provider gets isolated storage");
      assert.equal(forwarded instanceof ArrayBuffer, value instanceof ArrayBuffer);
      assert.deepEqual(bytes(forwarded), want);
      (value instanceof ArrayBuffer ? new Uint8Array(value) : value).fill(99);
      const invoke = (db, stmt) => method === "first" ? stmt.first() : db.batch([stmt]);
      const expected = method === "first" ? { bytes: want } : [{ success: true, results: [{ bytes: want }] }];
      assert.deepEqual(await invoke(rec.db, s), expected);
      const trace = rec.snapshot();
      const signature = method === "first" ? trace[0].request.binds : trace[0].request.statements[0].binds;
      assert.deepEqual(signature, [["bytes", want]]);
      const replay = createStrictD1TraceReplay(trace);
      const input = makeValue();
      const prepared = replay.db.prepare(sql).bind(input);
      (input instanceof ArrayBuffer ? new Uint8Array(input) : input).fill(17);
      assert.deepEqual(await invoke(replay.db, prepared), expected);
      replay.assertExhausted();
    }
  }

  let iteratorCalls = 0;
  const forged = new Uint8Array(want);
  forged[Symbol.iterator] = function* () { iteratorCalls++; yield 9; };
  // A caller-defined iterator is not the bytes a D1 BLOB actually contains.
  const rec = createStrictD1TraceRecorder(provider);
  assert.deepEqual(await rec.db.prepare(sql).bind(forged).first(), { bytes: want });
  assert.deepEqual(rec.snapshot()[0].request.binds, [["bytes", want]]);
  const replay = createStrictD1TraceReplay(rec.snapshot());
  assert.deepEqual(await replay.db.prepare(sql).bind(forged).first(), { bytes: want });
  replay.assertExhausted();
  assert.equal(iteratorCalls, 0);

  for (const value of [new Uint8Array(0), new ArrayBuffer(0)]) {
    const rec = createStrictD1TraceRecorder(provider);
    assert.deepEqual(await rec.db.prepare(sql).bind(value).first(), { bytes: [] });
    const replay = createStrictD1TraceReplay(rec.snapshot());
    assert.deepEqual(await replay.db.prepare(sql).bind(value).first(), { bytes: [] });
    replay.assertExhausted();
  }

  const bad = [new Proxy(new Uint8Array([1]), {}), new Proxy(new ArrayBuffer(1), {}),
    Object.create(Uint8Array.prototype), Object.create(ArrayBuffer.prototype)];
  if (typeof SharedArrayBuffer === "function") {
    bad.push(new Uint8Array(new SharedArrayBuffer(1)));
  }
  for (const value of bad) {
    const before = received.length;
    const rec = createStrictD1TraceRecorder(provider);
    assert.throws(() => rec.db.prepare(sql).bind(value));
    assert.equal(received.length, before, "invalid binary must not reach provider bind");
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
    const r = createStrictD1TraceReplay([]);
    assert.throws(() => r.db.prepare(sql).bind(value));
    assert.throws(() => r.assertExhausted(), /invalidated/);
  }
});


test("MIG-0610 T00: trace admission bounds text, binary, request/result and cumulative size before copying", async () => {
  const sql = "SELECT ?";
  const request = { op: "first", sql, binds: [], args: [] };
  const tooLong = "a".repeat(256 * 1024 + 1);
  const exactUtf8 = "あ".repeat(87381) + "x"; // 262144 UTF-8 bytes
  const tooUtf8 = exactUtf8 + "x";
  const large = "x".repeat(240 * 1024);
  const oversized = Array(9).fill(large);
  let prepares = 0, binds = 0, calls = 0, getters = 0;
  const provider = result => ({
    prepare() {
      prepares++;
      return {
        bind() { binds++; return this; },
        async first() { calls++; return result; },
      };
    },
    async batch() { calls++; return []; },
    async exec() { calls++; return {}; },
  });
  for (const badSql of [tooLong, tooUtf8]) {
    const rec = createStrictD1TraceRecorder(provider(1));
    const before = prepares;
    assert.throws(() => rec.db.prepare(badSql), /byte budget/);
    assert.equal(prepares, before);
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
    const r = createStrictD1TraceReplay([]);
    assert.throws(() => r.db.prepare(badSql), /byte budget/);
    assert.throws(() => r.assertExhausted(), /invalidated/);
  }
  for (const values of [[tooLong], [tooUtf8], [new Uint8Array(65537)], [new ArrayBuffer(65537)], oversized]) {
    const rec = createStrictD1TraceRecorder(provider(1));
    const before = binds;
    assert.throws(() => rec.db.prepare(sql).bind(...values), /byte budget/);
    assert.equal(binds, before);
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
    const r = createStrictD1TraceReplay([]);
    assert.throws(() => r.db.prepare(sql).bind(...values), /byte budget/);
    assert.throws(() => r.assertExhausted(), /invalidated/);
  }
  const cycle = {}; cycle.self = cycle;
  const accessor = { get row() { getters++; return 1; } };
  const deep = Array.from({ length: 34 }).reduce(x => ({ child: x }), 1);
  const badResults = [{ value: tooLong }, { value: tooUtf8 }, { values: oversized },
    { value: new Uint8Array(new ArrayBuffer(256 * 1024 + 1), 0, 1) }, cycle, accessor, deep, { values: new Array(65537) }];
  for (const result of badResults) {
    const rec = createStrictD1TraceRecorder(provider(result));
    const before = calls;
    await assert.rejects(async () => rec.db.prepare(sql).first(), /byte budget|invalid D1 trace data/);
    assert.equal(calls, before + 1);
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
    await assert.rejects(async () => rec.db.prepare(sql).first(), /already invalid/);
    assert.equal(calls, before + 1);
    assert.throws(() => createStrictD1TraceReplay([{ settlement: "serial-v1", request, result }]), /invalid D1 replay trace/);
  }
  const inputAccessor = [{ settlement: "serial-v1", request, get result() { getters++; return 1; } }];
  assert.throws(() => createStrictD1TraceReplay(inputAccessor), /invalid D1 replay trace/);
  assert.equal(getters, 0);

  // Each part fits, but repeated entries exceed the shared session budget.
  const block = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["column" + i, large]));
  const rec = createStrictD1TraceRecorder(provider(block));
  for (let i = 0; i < 8; i++) await rec.db.prepare(sql).first();
  assert.equal(rec.snapshot().length, 8);
  await assert.rejects(async () => rec.db.prepare(sql).first(), /byte budget/);
  assert.throws(() => rec.snapshot(), /incomplete or failed/);
  assert.throws(() => createStrictD1TraceReplay(Array(9).fill({ settlement: "serial-v1", request, result: block })), /byte budget/);

  for (const value of [exactUtf8, "😀".repeat(65536), new Uint8Array(65536), new ArrayBuffer(65536)]) {
    const rec = createStrictD1TraceRecorder(provider({ ok: true }));
    assert.deepEqual(await rec.db.prepare(sql).bind(value).first(), { ok: true });
    const r = createStrictD1TraceReplay(rec.snapshot());
    assert.deepEqual(await r.db.prepare(sql).bind(value).first(), { ok: true });
    r.assertExhausted();
  }
  const zero = { value: new Uint8Array(0) };
  const good = createStrictD1TraceRecorder(provider(zero));
  assert.deepEqual(await good.db.prepare(sql).first(), zero);
  const replay = createStrictD1TraceReplay(good.snapshot());
  assert.deepEqual(await replay.db.prepare(sql).first(), zero);
  replay.assertExhausted();
});


test("MIG-0610 T00: reject non-enumerable trace fields that structuredClone would discard", async () => {
  const hidden = (object, key, value) => Object.defineProperty(object, key, {
    value, enumerable: false,
  });
  const sql = "SELECT label FROM fixture";
  const row = () => hidden({ id: "a" }, "label", "important");
  const cases = [
    ["first", () => row()],
    ["all", () => ({ success: true, results: [row()] })],
    ["run", () => ({ success: true, meta: hidden({ changes: 1 }, "detail", "important") })],
    ["raw", () => [hidden(["id"], "1", "important")]],
    ["batch", () => [{ success: true, results: [row()] }]],
    ["first", () => ({ nested: [Object.assign(Object.create(null), row()), row()] })],
  ];
  const requestFor = op => op === "batch"
    ? { op, statements: [{ sql, binds: [] }] }
    : { op, sql, binds: [], args: [] };
  const call = (db, op) => op === "batch"
    ? db.batch([db.prepare(sql)]) : db.prepare(sql)[op]();
  for (const settlementMode of ["serial-v1", "causal-v2"]) {
    const mode = { settlementMode };
    const entry = (request, result) => ({
      settlement: settlementMode, request, result,
      ...(settlementMode === "causal-v2" ? { dispatchOrder: 0, settlementOrder: 1 } : {}),
    });
    for (const [op, buildResult] of cases) {
      let calls = 0;
      const result = buildResult();
      const terminal = async () => { calls++; return result; };
      const provider = {
        prepare: () => ({ first: terminal, all: terminal, run: terminal, raw: terminal }),
        batch: terminal, exec: terminal,
      };
      const rec = createStrictD1TraceRecorder(provider, mode);
      await assert.rejects(async () => call(rec.db, op), /invalid D1 trace data/);
      assert.equal(calls, 1);
      assert.throws(() => rec.snapshot(), /incomplete or failed/);
      await assert.rejects(async () => call(rec.db, op), /already invalid/);
      assert.equal(calls, 1);
      assert.throws(() => createStrictD1TraceReplay([entry(requestFor(op), result)], mode),
        /invalid D1 replay trace/);
    }
    const good = { id: "a", label: "important", nested: [1, "日本語😀", null] };
    const req = requestFor("first");
    const valid = entry(req, good);
    for (const key of Object.keys(valid)) {
      const bad = { ...valid };
      Object.defineProperty(bad, key, { enumerable: false });
      assert.throws(() => createStrictD1TraceReplay([bad], mode), /invalid D1 replay trace/);
    }
    const badArray = hidden([], "0", valid);
    assert.throws(() => createStrictD1TraceReplay(badArray, mode), /invalid D1 replay trace/);
    const badRequest = { ...req };
    Object.defineProperty(badRequest, "sql", { enumerable: false });
    assert.throws(() => createStrictD1TraceReplay([entry(badRequest, good)], mode), /invalid D1 replay trace/);
    const replay = createStrictD1TraceReplay([valid], mode);
    assert.deepEqual(await replay.db.prepare(sql).first(), good);
    replay.seal();
    replay.assertSealed();
  }
});

test("MIG-0610 T00: reject binary result metadata that native structuredClone would discard", async () => {
  class CustomBytes extends Uint8Array {}
  class CustomBuffer extends ArrayBuffer {}
  let getterCalls = 0;
  const decorated = (value, target = value) => {
    Object.defineProperty(target, "extra", { value: "not-in-clone", enumerable: true });
    return value;
  };
  const accessor = new Uint8Array([1, 2, 3]);
  Object.defineProperty(accessor, "hidden", { get() { getterCalls++; return 1; } });
  const symbol = new ArrayBuffer(2);
  Object.defineProperty(symbol, Symbol("metadata"), { value: 7 });
  const backing = new Uint8Array(new ArrayBuffer(5), 1, 3);
  const bad = [
    decorated(new ArrayBuffer(1)), decorated(new Uint8Array([1])),
    decorated(backing, backing.buffer), accessor, symbol, new CustomBytes(2),
    new CustomBuffer(2), new Uint8Array(new CustomBuffer(3)), Buffer.alloc(2),
  ];
  if (Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")) {
    const growable = new ArrayBuffer(2, { maxByteLength: 4 });
    bad.push(growable, new Uint8Array(growable));
  }
  const provider = value => ({
    prepare() { return { async first() { return value; } }; },
    async batch() { throw Error("unexpected batch"); },
    async exec() { throw Error("unexpected exec"); },
  });
  const sql = "SELECT value";
  for (const settlementMode of ["serial-v1", "causal-v2"]) {
    const entry = (result, args) => ({
      settlement: settlementMode, request: { op: "first", sql, binds: [], args }, result,
      ...(settlementMode === "causal-v2" ? { dispatchOrder: 0, settlementOrder: 1 } : {}),
    });
    for (const value of bad) for (const args of [[], ["value"]]) {
      const result = args.length ? value : { value };
      const recorder = createStrictD1TraceRecorder(provider(result), { settlementMode });
      await assert.rejects(() => recorder.db.prepare(sql).first(...args), /unsupported binary metadata/);
      assert.throws(() => recorder.snapshot(), /incomplete or failed/);
      await assert.rejects(async () => recorder.db.prepare(sql).first(...args), /already invalid/);
      assert.throws(() => createStrictD1TraceReplay([entry(result, args)], { settlementMode }), /invalid D1 replay trace/);
    }
    for (const value of [
      new ArrayBuffer(0), new ArrayBuffer(8), new Uint8Array(0),
      new Uint8Array([1, 2, 3, 4]).subarray(1, 3),
      new Uint8Array(new ArrayBuffer(256 * 1024), 3, 1),
    ]) {
      for (const args of [[], ["value"]]) {
        const result = args.length ? value : { value };
        const recorder = createStrictD1TraceRecorder(provider(result), { settlementMode });
        assert.deepEqual(await recorder.db.prepare(sql).first(...args), result);
        const trace = recorder.seal();
        const replay = createStrictD1TraceReplay(trace, { settlementMode });
        const copied = await replay.db.prepare(sql).first(...args);
        assert.deepEqual(copied, result);
        const binary = args.length ? copied : copied.value;
        assert.equal(Object.getPrototypeOf(binary), Object.getPrototypeOf(value));
        if (value instanceof Uint8Array) {
          assert.equal(binary.byteOffset, value.byteOffset);
          assert.equal(binary.buffer.byteLength, value.buffer.byteLength);
        }
        replay.seal();
        recorder.assertSealed();
        replay.assertSealed();
      }
    }
  }
  assert.equal(getterCalls, 0);
});


test("MIG-0610 T00: refuse result prototypes and descriptor state lost by structuredClone", async () => {
  class CustomArray extends Array {}
  const field = (value, writable, configurable) => Object.defineProperty({}, "value", {
    value, enumerable: true, writable, configurable,
  });
  const lengthLocked = () => Object.defineProperty([1], "length", { writable: false });
  const cases = [
    ["first", () => Object.assign(Object.create(null), { value: 1 })],
    ["first", () => ({ value: new CustomArray(1, 2) })],
    ["first", () => ({ value: Object.setPrototypeOf([1], null) })],
    ["first", () => field(1, false, true)],
    ["first", () => field(1, true, false)],
    ["all", () => ({ success: true, results: [Object.seal({ value: 1 })] })],
    ["all", () => ({ success: true, results: new CustomArray({ value: 1 }) })],
    ["run", () => ({ success: true, meta: Object.freeze({ changes: 1 }) })],
    ["raw", () => [lengthLocked()]],
    ["raw", () => [Object.defineProperty([1], "0", { writable: false })]],
    ["batch", () => Object.preventExtensions([{ success: true, results: [] }])],
    ["exec", () => Object.preventExtensions({ count: 1, duration: 0 })],
    ["first", () => ({ value: Object.preventExtensions(new ArrayBuffer(2)) })],
    ["first", () => ({ value: Object.preventExtensions(new Uint8Array(2)) })],
    ["first", () => ({ value: new Uint8Array(Object.preventExtensions(new ArrayBuffer(4))) })],
  ];
  const sql = "SELECT value";
  const request = op => op === "batch" ? { op, statements: [{ sql, binds: [] }] }
    : op === "exec" ? { op, sql } : { op, sql, binds: [], args: [] };
  const call = (db, op) => op === "batch" ? db.batch([db.prepare(sql)])
    : op === "exec" ? db.exec(sql) : db.prepare(sql)[op]();
  for (const settlementMode of ["serial-v1", "causal-v2"]) {
    const mode = { settlementMode };
    const entry = (op, result) => ({
      settlement: settlementMode, request: request(op), result,
      ...(settlementMode === "causal-v2" ? { dispatchOrder: 0, settlementOrder: 1 } : {}),
    });
    const provider = result => {
      const terminal = async () => result;
      return { prepare: () => ({ first: terminal, all: terminal, run: terminal, raw: terminal }),
        batch: terminal, exec: terminal };
    };
    for (const [op, build] of cases) {
      const result = build();
      const recorder = createStrictD1TraceRecorder(provider(result), mode);
      await assert.rejects(async () => call(recorder.db, op), /invalid D1 trace data: unsupported result/);
      assert.throws(() => recorder.snapshot(), /incomplete or failed/);
      await assert.rejects(async () => call(recorder.db, op), /already invalid/);
      assert.throws(() => createStrictD1TraceReplay([entry(op, result)], mode), /invalid D1 replay trace/);
    }
    const shared = { label: "雪😀" };
    const good = { nested: [shared, shared, undefined, -0], sparse: Array(2),
      bytes: new Uint8Array(new ArrayBuffer(6), 1, 3) };
    const recorder = createStrictD1TraceRecorder(provider(good), mode);
    assert.equal(await recorder.db.prepare(sql).first(), good);
    const replay = createStrictD1TraceReplay(recorder.seal(), mode);
    const result = await replay.db.prepare(sql).first();
    assert.deepEqual(result, good);
    assert.notEqual(result, good);
    assert.equal(result.nested[0], result.nested[1], "alias identity within the same receipt survives clone");
    assert.equal(Object.is(result.nested[3], -0), true);
    assert.equal(Object.hasOwn(result.sparse, "0"), false);
    assert.equal(Object.isExtensible(result), true);
    assert.deepEqual(Object.getOwnPropertyDescriptor(result, "nested"),
      { value: result.nested, enumerable: true, writable: true, configurable: true });
    replay.seal();
    recorder.assertSealed();
    replay.assertSealed();
  }
});

test("MIG-0610 T00: invocation input tape preserves exact logical time, UUID and random order", async () => {
  const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  const times = [1760000000000, 1760000001001];
  let n = 0, u = 0, m = 0, calls = 0;
  const recorder = createStrictJobInputRecorder({
    now: () => { calls++; return times[n++]; },
    randomUUID: () => { calls++; return ids[u++]; },
    random: () => { calls++; return [0, 0.875][m++]; },
  });
  const request = "SELECT ?";
  const deferredProvider = {
    prepare: sql => ({
      bind(...values) { return { first: async () => ({ sql, values }) }; },
    }),
    batch: async () => [], exec: async () => ({}),
  };
  // Synthetic consumer uses the explicit ports rather than global clock patches.
  const run = async (db, inputs) => {
    const now = inputs.now();
    const uuid = inputs.randomUUID();
    const first = await db.prepare(request).bind(now, uuid, inputs.random()).first();
    const second = await db.prepare(request).bind(inputs.now(), inputs.randomUUID(), inputs.random()).first();
    return [first, second];
  };
  const d1 = createStrictD1TraceRecorder(deferredProvider);
  const result = await run(d1.db, recorder.inputs);
  assert.equal(calls, 6);
  const tape = recorder.snapshot();
  assert.deepEqual(tape.map(e => e.kind), ["now", "randomUUID", "random", "now", "randomUUID", "random"]);
  const copy = createStrictJobInputReplay(tape);
  tape[0].value = 0;
  tape.reverse();
  assert.equal(recorder.snapshot()[0].value, times[0]);
  const replayD1 = createStrictD1TraceReplay(d1.snapshot());
  assert.deepEqual(await run(replayD1.db, copy.inputs), result);
  copy.assertExhausted();
  replayD1.assertExhausted();
  assert.equal(calls, 6, "replay never calls live input ports");
  assert.equal(copy.consumed(), 6);
  const secondReplay = createStrictJobInputReplay(recorder.snapshot());
  const secondD1 = createStrictD1TraceReplay(d1.snapshot());
  assert.deepEqual(await run(secondD1.db, secondReplay.inputs), result);
  secondReplay.assertExhausted(); secondD1.assertExhausted();

  for (const act of [
    r => r.inputs.randomUUID(),
    r => { r.inputs.now(); r.inputs.random(); },
    r => r.assertExhausted(),
    r => { for (const e of recorder.snapshot()) r.inputs[e.kind](); r.inputs.now(); },
  ]) {
    const r = createStrictJobInputReplay(recorder.snapshot());
    assert.throws(() => act(r), /mismatch|unconsumed/);
    assert.throws(() => r.assertExhausted(), /invalidated/);
    assert.throws(() => r.inputs.now(), /invalidated/);
  }
});

test("MIG-0610 T00: malformed, duplicate, oversized and failed invocation input tapes fail closed", () => {
  const good = { kind: "randomUUID", value: "00000000-0000-4000-8000-000000000001" };
  const now = { kind: "now", value: 1760000000000 };
  let getters = 0;
  const accessor = { kind: "now", get value() { getters++; return 1; } };
  const index = [now]; Object.defineProperty(index, "0", { get() { getters++; return now; } });
  const extra = [now]; extra.extra = 1;
  const bad = [null, {}, [null], [now, ,], [good, good], [accessor], index, extra,
    [{ ...now, extra: 1 }], [{ kind: "unknown", value: 1 }], [{ kind: "now", value: -1 }],
    [{ kind: "now", value: NaN }], [{ kind: "now", value: 0.1 }],
    [{ kind: "now", value: 8640000000000001 }],
    [{ kind: "random", value: 1 }], [{ kind: "random", value: -0.1 }],
    [{ kind: "random", value: Infinity }], [{ kind: "random", value: "0.5" }],
    [{ kind: "randomUUID", value: "00000000-0000-1000-8000-000000000001" }],
    [{ kind: "randomUUID", value: "bad" }], Array(16385).fill(now)];
  for (const tape of bad) assert.throws(() => createStrictJobInputReplay(tape), /invalid job input tape/);
  assert.equal(getters, 0);
  const ports = { now: () => 1, randomUUID: () => good.value, random: () => 0.5 };
  assert.throws(() => createStrictJobInputRecorder({ now: () => 1 }), /invalid job input ports/);
  for (const [kind, fn] of [
    ["now", () => { throw Error("source failed"); }], ["now", () => -1],
    ["randomUUID", () => "not-uuid"], ["random", () => Promise.resolve(0.5)], ["random", () => 1],
  ]) {
    const rec = createStrictJobInputRecorder({ ...ports, [kind]: fn });
    assert.throws(() => rec.inputs[kind]());
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
    assert.throws(() => rec.inputs.now(), /invalidated/);
  }
  const dup = createStrictJobInputRecorder(ports);
  assert.equal(dup.inputs.randomUUID(), good.value);
  assert.throws(() => dup.inputs.randomUUID(), /invalid job input/);
  assert.throws(() => dup.snapshot(), /incomplete or failed/);
  const limit = createStrictJobInputRecorder(ports);
  for (let i = 0; i < 16384; i++) limit.inputs.now();
  assert.equal(limit.snapshot().length, 16384);
  const valid = createStrictJobInputReplay(limit.snapshot());
  for (let i = 0; i < 16384; i++) valid.inputs.now();
  valid.assertExhausted();
  assert.throws(() => limit.inputs.now(), /limit/);
  assert.throws(() => limit.snapshot(), /incomplete or failed/);
  let reentrant;
  reentrant = createStrictJobInputRecorder({ ...ports, now() {
    try { reentrant.inputs.random(); } catch { /* caller must not recover validity */ }
    return 1;
  } });
  assert.throws(() => reentrant.inputs.now(), /invalidated/);
  assert.throws(() => reentrant.snapshot(), /incomplete or failed/);
  const empty = createStrictJobInputReplay([]);
  empty.assertExhausted();
  assert.throws(() => empty.inputs.now(), /mismatch/);
});

test("MIG-0610 T00b2: opt-in causal D1 tape preserves reverse settlement and dependent dispatch", async () => {
  const options = { settlementMode: "causal-v2" };
  const calls = [], pending = new Map();
  let notifyThird;
  const thirdDispatched = new Promise(resolve => { notifyThird = resolve; });
  const provider = {
    prepare: sql => ({ all() {
      calls.push(sql);
      const result = new Promise((resolve, reject) => pending.set(sql, { resolve, reject }));
      if (sql === "C") notifyThird();
      return result;
    } }),
    batch: async () => [],
    exec: async () => ({ count: 1 }),
  };
  const receipt = sql => ({ success: true, results: [{ sql }] });
  async function workload(db) {
    const a = db.prepare("A").all();
    const b = db.prepare("B").all();
    const winner = await Promise.race([a, b]);
    const c = db.prepare("C").all();
    return { winner, all: await Promise.all([a, b, c]) };
  }
  const recorder = createStrictD1TraceRecorder(provider, options);
  const captured = workload(recorder.db);
  assert.deepEqual(calls, ["A", "B"]);
  assert.throws(() => recorder.snapshot(), /incomplete/);
  pending.get("B").resolve(receipt("B"));
  await thirdDispatched;
  assert.deepEqual(calls, ["A", "B", "C"]);
  pending.get("C").resolve(receipt("C"));
  pending.get("A").resolve(receipt("A"));
  const expected = await captured;
  assert.deepEqual(expected.winner, receipt("B"));
  const trace = recorder.snapshot();
  assert.deepEqual(trace.map(e => [e.dispatchOrder, e.settlementOrder]), [[0, 5], [1, 2], [3, 4]]);
  assert.throws(() => createStrictD1TraceReplay(trace), /unsupported settlement mode|invalid D1 replay trace/);
  const replay = createStrictD1TraceReplay(trace, options);
  trace[0].result.results[0].sql = "changed";
  assert.deepEqual(await workload(replay.db), expected);
  assert.equal(replay.consumed(), 3);
  replay.assertExhausted();

  const original = recorder.snapshot();
  const premature = createStrictD1TraceReplay(original, options);
  const a = premature.db.prepare("A").all();
  const b = premature.db.prepare("B").all();
  const failed = Promise.allSettled([a, b]);
  assert.throws(() => premature.db.prepare("C").all(), /dispatch out of order/);
  assert.deepEqual((await failed).map(x => x.status), ["rejected", "rejected"]);
  assert.equal(premature.consumed(), 2);
  assert.throws(() => premature.assertExhausted(), /invalidated/);

  const wrong = createStrictD1TraceReplay(original, options);
  const waiting = wrong.db.prepare("A").all();
  const rejected = assert.rejects(waiting, /mismatch/);
  assert.throws(() => wrong.db.prepare("not B").all(), /mismatch/);
  await rejected;
  assert.throws(() => wrong.assertExhausted(), /invalidated/);

  const incomplete = createStrictD1TraceReplay(original, options);
  const hung = incomplete.db.prepare("A").all();
  const aborted = assert.rejects(hung, /aborted/);
  assert.throws(() => incomplete.assertExhausted(), /incomplete/);
  incomplete.abort();
  await aborted;
  assert.throws(() => incomplete.assertExhausted(), /invalidated/);

  for (const corrupt of [
    x => { x[0].settlementOrder = x[1].settlementOrder; },
    x => { x[0].dispatchOrder = -1; },
    x => { x[1].settlementOrder = 6; },
    x => { x[1].settlementOrder = 0; },
    x => { x[2].dispatchOrder = 0; },
    x => { x[1].settlement = "serial-v1"; },
    x => { delete x[1].result; },
    x => { x[1].settlementOrder = 2.5; },
  ]) {
    const bad = recorder.snapshot();
    corrupt(bad);
    assert.throws(() => createStrictD1TraceReplay(bad, options), /invalid D1 replay trace/);
  }

  const failedRecorder = createStrictD1TraceRecorder(provider, options);
  const goodCall = failedRecorder.db.prepare("ok").all();
  const badCall = failedRecorder.db.prepare("bad").all();
  const failure = assert.rejects(badCall, /provider failed/);
  pending.get("bad").reject(Error("provider failed"));
  await failure;
  pending.get("ok").resolve(receipt("ok"));
  await goodCall;
  assert.throws(() => failedRecorder.snapshot(), /incomplete or failed/);
  assert.throws(() => failedRecorder.db.prepare("again"), /already invalid/);
  assert.throws(() => createStrictD1TraceRecorder(provider, { settlementMode: "unknown" }), /unsupported settlement mode/);
});

test("MIG-0610 T00b2: terminal invocation seal blocks delayed D1 and logical input use", async () => {
  const sql = "UPDATE fixture SET touched=1";
  const receipt = { success: true, results: [], meta: { changes: 1 } };
  const makeProvider = () => {
    const calls = [];
    let resolve;
    const db = {
      prepare(query) {
        calls.push("prepare");
        return {
          bind() { calls.push("bind"); return this; },
          run() { calls.push("run"); return new Promise(r => { resolve = r; }); },
        };
      },
      async batch() { calls.push("batch"); return [receipt]; },
      async exec() { calls.push("exec"); return { count: 1, duration: 1 }; },
    };
    return { db, calls, finish: () => resolve(receipt) };
  };
  for (const settlementMode of ["serial-v1", "causal-v2"]) {
    const opts = { settlementMode };
    const p = makeProvider(), rec = createStrictD1TraceRecorder(p.db, opts);
    const stmt = rec.db.prepare(sql);
    const pending = stmt.run();
    assert.throws(() => rec.snapshot(), /incomplete/);
    p.finish();
    assert.deepEqual(await pending, receipt);
    const tape = rec.seal();
    rec.assertSealed();
    assert.deepEqual(rec.snapshot(), tape);
    assert.deepEqual(rec.seal(), tape);
    tape[0].result.meta.changes = 99;
    assert.equal(rec.snapshot()[0].result.meta.changes, 1);
    const replay = createStrictD1TraceReplay(rec.snapshot(), opts);
    const prepared = replay.db.prepare(sql);
    assert.deepEqual(await prepared.run(), receipt);
    replay.seal();
    replay.assertSealed();
    replay.seal();
    assert.equal(replay.consumed(), 1);
    // Reproduce a queued late operation without permitting any real dispatch.
    let release;
    const barrier = new Promise(r => { release = r; });
    const late = barrier.then(() => stmt.run());
    const refused = assert.rejects(late, /sealed or aborted/);
    release();
    await refused;
    assert.deepEqual(p.calls, ["prepare", "run"]);
    assert.throws(() => rec.assertSealed(), /incomplete or failed/);
    assert.throws(() => rec.snapshot(), /incomplete or failed/);
    assert.throws(() => prepared.run(), /sealed or aborted/);
    assert.equal(replay.consumed(), 1);
    assert.throws(() => replay.assertSealed(), /invalidated/);

    // Test each late API independently, including handles made before close.
    for (const invoke of [
      db => db.prepare(sql), (_db, st) => st.bind(1),
      (_db, st) => st.run(), (db, st) => db.batch([st]),
      db => db.exec(sql),
    ]) {
      const provider = makeProvider(), r = createStrictD1TraceRecorder(provider.db, opts);
      const st = r.db.prepare(sql);
      assert.deepEqual(r.seal(), []);
      r.assertSealed();
      const callsBefore = provider.calls.slice();
      await assert.rejects(async () => invoke(r.db, st), /sealed or aborted/);
      assert.deepEqual(provider.calls, callsBefore);
      assert.throws(() => r.assertSealed(), /incomplete or failed/);
      const rr = createStrictD1TraceReplay([], opts);
      const rst = rr.db.prepare(sql);
      rr.seal();
      await assert.rejects(async () => invoke(rr.db, rst), /sealed or aborted/);
      assert.equal(rr.consumed(), 0);
      assert.throws(() => rr.assertSealed(), /invalidated/);
    }

    // Sealing before settlement is terminal. Late completion is not evidence
    // of cancellation or rollback: the provider had already received a write.
    for (const operation of ["seal", "abort"]) {
      const provider = makeProvider(), r = createStrictD1TraceRecorder(provider.db, opts);
      const running = r.db.prepare(sql).run();
      const rejection = assert.rejects(running, /aborted before settlement/);
      if (operation === "seal") assert.throws(() => r.seal(), /incomplete/);
      else r.abort();
      provider.finish();
      await rejection;
      assert.deepEqual(provider.calls, ["prepare", "run"]);
      assert.throws(() => r.seal(), /incomplete or failed/);
      assert.throws(() => r.assertSealed(), /incomplete or failed/);
      const goodTape = recTrace(settlementMode);
      const rp = createStrictD1TraceReplay(goodTape, opts);
      const inFlight = rp.db.prepare(sql).run();
      const replayRejection = assert.rejects(inFlight, /incomplete|aborted/);
      if (operation === "seal") assert.throws(() => rp.seal(), /incomplete/);
      else rp.abort();
      await replayRejection;
      assert.throws(() => rp.assertSealed(), /invalidated/);
      assert.throws(() => rp.db.prepare(sql), /sealed or aborted/);
    }
    const unconsumed = createStrictD1TraceReplay(recTrace(settlementMode), opts);
    assert.throws(() => unconsumed.seal(), /unconsumed/);
    assert.throws(() => unconsumed.assertSealed(), /invalidated/);
    assert.throws(() => unconsumed.db.prepare(sql), /sealed or aborted/);
    const open = createStrictD1TraceRecorder(makeProvider().db, opts);
    assert.throws(() => open.assertSealed(), /not sealed/);
    assert.throws(() => open.seal(), /incomplete or failed/);
    const openReplay = createStrictD1TraceReplay([], opts);
    assert.throws(() => openReplay.assertSealed(), /not sealed/);
    assert.throws(() => openReplay.seal(), /invalidated/);
  }
  function recTrace(settlement) {
    return [{
      settlement, request: { op: "run", sql, binds: [], args: [] }, result: receipt,
      ...(settlement === "causal-v2" ? { dispatchOrder: 0, settlementOrder: 1 } : {}),
    }];
  }

  let clockCalls = 0;
  const ports = { now: () => { clockCalls++; return 1760000000000; },
    random: () => 0.5, randomUUID: () => "12345678-1234-4234-8234-123456789abc" };
  const inputs = createStrictJobInputRecorder(ports);
  assert.equal(inputs.inputs.now(), 1760000000000);
  const inputTape = inputs.seal();
  inputs.assertSealed();
  assert.deepEqual(inputs.seal(), inputTape);
  const logicalReplay = createStrictJobInputReplay(inputTape);
  assert.equal(logicalReplay.inputs.now(), 1760000000000);
  logicalReplay.seal();
  logicalReplay.assertSealed();
  assert.throws(() => inputs.inputs.now(), /sealed or aborted/);
  assert.equal(clockCalls, 1);
  assert.throws(() => inputs.assertSealed(), /incomplete or failed/);
  assert.throws(() => logicalReplay.inputs.now(), /sealed or aborted/);
  assert.equal(logicalReplay.consumed(), 1);
  assert.throws(() => logicalReplay.assertSealed(), /invalidated/);
  const remaining = createStrictJobInputReplay(inputTape);
  assert.throws(() => remaining.seal(), /unconsumed/);
  assert.throws(() => remaining.assertSealed(), /invalidated/);
  const aborted = createStrictJobInputRecorder(ports);
  aborted.abort();
  assert.throws(() => aborted.inputs.now(), /invalidated/);
  assert.throws(() => aborted.seal(), /incomplete or failed/);
  const abortedReplay = createStrictJobInputReplay(inputTape);
  abortedReplay.abort();
  assert.throws(() => abortedReplay.inputs.now(), /invalidated/);
  assert.throws(() => abortedReplay.assertSealed(), /invalidated/);
  const unsealed = createStrictJobInputRecorder(ports);
  assert.throws(() => unsealed.assertSealed(), /not sealed/);
  assert.throws(() => unsealed.seal(), /incomplete or failed/);
  const unsealedReplay = createStrictJobInputReplay([]);
  assert.throws(() => unsealedReplay.assertSealed(), /not sealed/);
  assert.throws(() => unsealedReplay.seal(), /invalidated/);

  // Closing from inside a logical provider callback must poison the outer call.
  let reentrant;
  reentrant = createStrictJobInputRecorder({ ...ports, now() {
    assert.throws(() => reentrant.seal(), /incomplete/);
    return 1760000000000;
  } });
  assert.throws(() => reentrant.inputs.now(), /invalidated/);
  assert.throws(() => reentrant.assertSealed(), /incomplete or failed/);
});

test("MIG-0610 T00b2: restricted score diagnostic captures and replays exact result and effects", async () => {
  const sql = "UPDATE videos SET score = 1 WHERE id IN (SELECT id FROM videos LIMIT ?3)";
  const nowMs = 1760000000123;
  const identity = kind => ({ kind, nowMs, expectedSql: sql });
  const makeDb = count => {
    const calls = [];
    const db = {
      prepare(query) { return { bind(...args) {
        return { async run() { calls.push([query, ...args]); return { success: true, results: [], meta: { changes: count } }; } };
      } }; },
      async batch() { throw Error("unexpected batch"); },
      async exec() { throw Error("unexpected exec"); },
    };
    return { db, calls };
  };
  const invoke = async (env, ctx, inputs) => {
    const changes = (await env.DB.prepare(sql).bind(Math.floor(inputs.now() / 1000), 259200, 150).run()).meta.changes;
    return { processed: changes, failed: 0, skipped: changes ? 0 : 1, external_api_calls: 0,
      d1_changes: changes, retry_count: 0, quota_stopped: false, quota_stop_reason: null };
  };
  for (const [kind, count] of [["normal", 1], ["limit", 150], ["invalid", 0]]) {
    const fixture = makeDb(count);
    const capture = await captureStrictScoreDiagnostic({ ...identity(kind), db: fixture.db, invoke });
    const args = { ...identity(kind), capture, invoke };
    assert.deepEqual(fixture.calls, [[sql, 1760000000, 259200, 150]]);
    assert.equal(capture.trace.length, 1);
    assert.deepEqual(capture.inputs, [{ kind: "now", value: nowMs }]);
    assert.deepEqual(await replayStrictScoreDiagnostic(args), capture.result);
    assert.equal(fixture.calls.length, 1);
    for (const key of Object.keys(capture.result)) {
      const malformed = structuredClone(capture);
      malformed.result[key] = "changed";
      await assert.rejects(replayStrictScoreDiagnostic({ ...args, capture: malformed }), /output mismatch/);
      await assert.rejects(replayStrictScoreDiagnostic({ ...args, invoke: async (...ports) => {
        const result = await invoke(...ports); result[key] = "changed"; return result;
      } }), /output mismatch/);
    }
    for (const [mutate, pattern] of [
      [r => { r.kind = "unknown"; }, /identity mismatch/],
      [r => { r.nowMs++; }, /identity mismatch/],
      [r => { r.trace = []; }, /requires one/],
      [r => { r.inputs = []; }, /requires one/],
      [r => { r.inputs[0].value++; }, /logical input mismatch/],
      [r => { r.trace[0].request.binds[0][1]++; }, /request mismatch/],
      [r => { r.trace[0].request.sql += " "; }, /request mismatch/],
      [r => { r.trace[0].request.extra = undefined; }, /request mismatch/],
      [r => { r.trace[0].result.meta.changes++; }, /change receipt mismatch/],
      [r => { delete r.trace[0].result.meta; }, /invalid D1 trace data|change receipt/],
    ]) {
      const malformed = structuredClone(capture);
      mutate(malformed);
      let invoked = false;
      await assert.rejects(replayStrictScoreDiagnostic({ ...args, capture: malformed, invoke: async () => {
        invoked = true; return capture.result;
      } }), pattern);
      assert.equal(invoked, false);
    }
    for (const effect of [
      (env, ctx) => env.KV, (env, ctx) => env.R2,
      (env, ctx) => ctx.waitUntil(Promise.resolve()), (env, ctx) => ctx.passThroughOnException(),
      (env, ctx, inputs) => inputs.random(),
      (env, ctx, inputs) => inputs.randomUUID(),
    ]) {
      const wrapped = async (...ports) => {
        const result = await invoke(...ports);
        try { effect(...ports); } catch {}
        return result;
      };
      await assert.rejects(captureStrictScoreDiagnostic({ ...identity(kind), db: makeDb(count).db, invoke: wrapped }),
        /effect invalidated|incomplete or failed/);
      await assert.rejects(replayStrictScoreDiagnostic({ ...args, invoke: wrapped }),
        /effect invalidated|invalidated/);
    }
    await assert.rejects(replayStrictScoreDiagnostic({ ...args, invoke: async () => capture.result }), /unconsumed/);
    await assert.rejects(captureStrictScoreDiagnostic({ ...identity(kind), db: makeDb(count).db,
      invoke: async () => capture.result }), /requires one/);
  }
  await assert.rejects(captureStrictScoreDiagnostic({ ...identity("other"), db: makeDb(1).db, invoke }), /unsupported score/);
  await assert.rejects(captureStrictScoreDiagnostic({ ...identity("normal"), expectedSql: "SELECT 1", db: makeDb(1).db, invoke }), /identity/);
  await assert.rejects(captureStrictScoreDiagnostic({ ...identity("normal"), db: makeDb(0).db, invoke }), /output mismatch/);
});

test("MIG-0610 T00b2: score diagnostic migration supervises a native Linux process group", { skip: process.platform !== "linux" }, async () => {
  await runScoreDiagnosticMigration(process.execPath, ["-e", "process.exit(0)"]);
  await assert.rejects(runScoreDiagnosticMigration(process.execPath, ["-e", "process.exit(9)"]), /migration failed/);
  await assert.rejects(runScoreDiagnosticMigration("/nonexistent/flamenode-score-test-executable", []), /spawn failed/);
  await assert.rejects(runScoreDiagnosticMigration(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {timeoutMs:250}), /timed out/);
  for (const timeoutMs of [0, -1, Infinity, 120001])
    await assert.rejects(runScoreDiagnosticMigration(process.execPath, ["-e", "process.exit(0)"], {timeoutMs}), /invalid.*deadline/);
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {detached:true,stdio:"ignore"});
  try {
    await new Promise((resolve,reject)=>{child.once("spawn",resolve);child.once("error",reject);});
    const exit = new Promise(resolve=>child.once("exit",(code,signal)=>resolve({code,signal})));
    await terminateScoreDiagnosticGroup(child);
    assert.deepEqual(await exit,{code:null,signal:"SIGKILL"});
    assert.throws(()=>process.kill(-child.pid,0),{code:"ESRCH"});
  } finally { await terminateScoreDiagnosticGroup(child); }
});

test("MIG-0610 T00b2: score diagnostic wire reads bound actual UTF-8 bytes and cancel overflow", async () => {
  const encode = s => new TextEncoder().encode(s);
  const multibyte = encode("a\u96ea\ud83d\ude00");
  const make = chunks => {
    let cancelled = 0, pulled = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (pulled < chunks.length) controller.enqueue(chunks[pulled++]);
        else controller.close();
      },
      cancel() { cancelled++; },
    }, { highWaterMark: 0 });
    return { body, cancelled: () => cancelled, pulled: () => pulled };
  };
  for (let split = 0; split <= multibyte.length; split++) {
    const source = make([multibyte.slice(0, split), multibyte.slice(split)]);
    assert.equal(await readScoreDiagnosticText(source, multibyte.length), "a\u96ea\ud83d\ude00");
    assert.equal(source.cancelled(), 0);
    assert.equal(source.body.locked, false);
  }
  const overflow = make([encode("a"), encode("\u96ea"), encode("\ud83d\ude00"), encode("never read")]);
  await assert.rejects(readScoreDiagnosticText(overflow, 7), /wire budget exceeded/);
  assert.equal(overflow.pulled(), 3);
  assert.equal(overflow.cancelled(), 1);
  assert.equal(overflow.body.locked, false);
  for (const chunks of [[Uint8Array.of(0xff)], [Uint8Array.of(0xe9, 0x9b)], [Uint8Array.of(0xc0, 0xaf)]]) {
    const invalid = make(chunks);
    await assert.rejects(readScoreDiagnosticText(invalid, 8));
    assert.equal(invalid.body.locked, false);
  }
  const exact = "x".repeat(2 * 1024 * 1024);
  assert.equal((await readScoreDiagnosticText(new Response(exact))).length, exact.length);
  await assert.rejects(readScoreDiagnosticText(new Response(exact + "x")), /wire budget exceeded/);
  assert.equal(await readScoreDiagnosticText(new Response(null), 0), "");
  assert.equal(await readScoreDiagnosticText(new Request("http://localhost/", { method: "POST", body: "normal" }), 7), "normal");
  for (const bad of [-1, 1.5, Infinity, 2 * 1024 * 1024 + 1]) await assert.rejects(readScoreDiagnosticText(new Response(""), bad), /invalid.*budget/);
  const broken = new ReadableStream({ pull(controller) { controller.error(Error("transport failure")); } });
  await assert.rejects(readScoreDiagnosticText({ body: broken }, 8), /transport failure/);
  assert.equal(broken.locked, false);

  // Nonterminal reads, including empty byte chunks, have their own bound.
  for (const count of [65_536, 65_537]) {
    let reads = 0, cancelled = 0;
    const body = new ReadableStream({
      pull(c) {
        if (reads === count) c.close();
        else { reads++; c.enqueue(new Uint8Array(0)); }
      },
      cancel() { cancelled++; return new Promise(() => {}); },
    }, { highWaterMark: 0 });
    if (count === 65_536) assert.equal(await readScoreDiagnosticText({ body }, 0), "");
    else await assert.rejects(readScoreDiagnosticText({ body }, 0), /wire chunk limit exceeded/);
    assert.equal(reads, count);
    assert.equal(cancelled, Number(count > 65_536));
    assert.equal(body.locked, false);
  }
  // A valid JSON prefix is not evidence of complete transport.
  for (const receipt of [null, [], {}, {done:1}, {done:"false"},
    {done:true,value:Uint8Array.of(1)}, {done:0,value:Uint8Array.of(1)}, {done:null}]) {
    for (const cleanup of ["pending", "throw", "reject", "release", "undefined"]) {
      let reads = 0, cancels = 0, releases = 0;
      const body = {getReader() { return {
        async read() { return ++reads === 1 ? {done:false,value:encode('{"ok":true}')} : receipt; },
        cancel() {
          cancels++;
          if (cleanup === "throw") throw Error("cancel failure");
          if (cleanup === "reject") return Promise.reject(Error("cancel failure"));
          if (cleanup === "pending") return new Promise(() => {});
        },
        releaseLock() { releases++; if (cleanup === "release") throw Error("release failure"); },
      }; }};
      await assert.rejects(readScoreDiagnosticText({body}), /invalid score diagnostic wire receipt/);
      assert.equal(reads, 2); assert.equal(cancels, 1); assert.equal(releases, 1);
    }
  }
  for (const body of [undefined, false, 0, "", {}, []]) {
    await assert.rejects(readScoreDiagnosticText({body}), /invalid score diagnostic wire body/);
  }
});

test("MIG-0610 T00b2: generated local score diagnostic route runs the pinned job body", async () => {
  const pinned = read("workers/score-recalc/index.ts");
  assert.throws(() => scoreDiagnosticJobSource(pinned + "\n", REPO), /source drift/);
  const job = scoreDiagnosticJobSource(pinned, REPO);
  assert.equal(job.source.includes("Math.floor(inputs.now() / 1000)"), true);
  assert.equal(job.source.includes("Date.now()"), false);
  assert.equal(wrapperSource("workers/sync-jobs/index.ts", REPO).includes("/__bench/score-diagnostic"), false);
  const generated = wrapperSource("workers/sync-jobs/index.ts", REPO, [], "b0", pinned);
  assert.equal(generated.includes("/__bench/score-diagnostic"), true);
  assert.equal(generated.includes("/__bench/score-seed"), true);
  assert.equal(generated.includes("/__bench/score-state"), true);
  assert.equal(generated.includes("/__bench/job"), false);
  assert.equal(generated.includes("/__bench/scheduled"), false);
  assert.equal(generated.includes("await readScoreDiagnosticText(req)"), true);
  assert.equal(generated.includes("await readScoreDiagnosticText(req,7)"), true);
  // Execute the generated Worker module with synthetic provider and explicit
  // substitutes for the two TS imports. Production dependencies are not
  // edited. Restore global fetch after the local wrapper test.
  const imports = generated.match(/^import .*;$/gm);
  assert.equal(imports.length, 2);
  const factory = new Function("safeErrorSummary", "abortGuard",
    generated.replace(/^import .*;$/gm, "").replace("export default {", "return {"));
  const originalFetch = globalThis.fetch, originalNow = Date.now;
  const worker = factory(() => "fixture error", () => signal => {
    if (signal?.aborted) throw Error("aborted");
  });
  try {
    const nowMs = 1760000000123;
    const send = async (input, env) => {
      const response = await worker.fetch(new Request("http://localhost/__bench/score-diagnostic",
        { method: "POST", body: JSON.stringify(input) }), env, {});
      assert.equal(response.headers.get("X-FlameNode-Bench-Build"), "b0");
      return response;
    };
    for (const [route, body, status] of [
      ["/__bench/build", "{}", 200], ["/__bench/score-seed", "invalid!", 422],
      ["/__bench/score-state", "{}", 422], ["/__bench/job", "{}", 404],
    ]) {
      const response = await worker.fetch(new Request("http://localhost"+route,{method:"POST",body}),{},{});
      assert.equal(response.status,status);
      assert.equal(response.headers.get("X-FlameNode-Bench-Build"),"b0");
    }
    for (const [kind, changes] of [["normal", 1], ["limit", 150], ["invalid", 0]]) {
      const calls = [];
      const provider = { prepare(sql) { return { bind(...args) { return { async run() {
        calls.push([sql, ...args]); return { success: true, results: [], meta: { changes } };
      } }; } }; }, batch: async () => [], exec: async () => ({ count: 0, duration: 0 }) };
      const cap = await send({mode:"capture",kind,nowMs},{DB:provider});
      assert.equal(cap.status, 200);
      const captured = await cap.json();
      assert.equal(captured.verdict, "NOT_MEASURED");
      assert.equal(captured.value.result.processed, changes);
      assert.deepEqual(calls, [[job.sql, 1760000000, 259200, 150]]);
      const replay = await send({mode:"replay",kind,nowMs,capture:captured.value},
        {get DB() { throw Error("replay must not access provider"); }});
      assert.equal(replay.status, 200);
      const body = await replay.json();
      assert.deepEqual(body.value, captured.value.result);
      assert.equal(body.verdict, "NOT_MEASURED");
      assert.equal(calls.length, 1);
      const bad = structuredClone(captured.value); bad.trace[0].request.sql += " ";
      for (const input of [
        {mode:"replay",kind,nowMs,capture:bad},
        {mode:"replay",kind,nowMs:nowMs+1,capture:captured.value},
        {mode:"capture",kind,nowMs,capture:captured.value},
        {mode:"unknown",kind,nowMs},
      ]) assert.equal((await send(input,{DB:provider})).status, 422);
      assert.equal(calls.length, 1);
      const binaryProvider = { ...provider, prepare() { return { bind() { return { async run() {
        return {success:true,results:[],meta:{changes,extra:new Uint8Array([1])}};
      } }; } }; } };
      assert.equal((await send({mode:"capture",kind,nowMs},{DB:binaryProvider})).status, 422);
    }
    // Oversized or malformed request bodies are rejected before provider access.
    let providerReads = 0;
    const noDb = { get DB() { providerReads++; throw Error("unexpected provider access"); } };
    for (const [route, body] of [
      ["/__bench/score-diagnostic", "x".repeat(2 * 1024 * 1024 + 1)],
      ["/__bench/score-diagnostic", Uint8Array.of(0xff)],
      ["/__bench/score-seed", "invalid!"],
    ]) {
      const rejected = await worker.fetch(new Request("http://localhost" + route, {method:"POST",body}), noDb, {});
      assert.equal(rejected.status, 422);
      assert.equal(providerReads, 0);
    }
    // Rejected provider/late request does not permanently hold the route lock.
    let release;
    const provider = { prepare() { return { bind() { return { run() { return new Promise(r => { release = r; }); } }; } }; },
      batch: async () => [], exec: async () => ({count:0,duration:0}) };
    const pending = send({mode:"capture",kind:"normal",nowMs},{DB:provider});
    while (!release) await Promise.resolve();
    assert.equal((await send({mode:"capture",kind:"normal",nowMs},{DB:provider})).status, 409);
    release({success:true,results:[],meta:{changes:1}});
    assert.equal((await pending).status, 200);
    assert.equal(Date.now, originalNow);
  } finally { globalThis.fetch = originalFetch; }
});

test("MIG-0610 T00b2: score host pair verifies independent persisted fixture state and cleanup", async () => {
  const expectedSql="UPDATE videos SET score=1";
  const makeTargets=(kind,corrupt=null)=>{
    const events=[];let next=0;
    const createTarget=async mode=>{
      const identity=++next;events.push("start:"+mode);
      let state,finished=false;
      return {
        async scoreSeed(k){assert.equal(k,kind);state=scoreDiagnosticExpectedState(k,"seed");events.push("seed:"+identity);if(corrupt==="seed")state[0].updated_at++;},
        async scoreState(){return structuredClone(state);},
        async scoreRequest(input){
          events.push("request:"+mode);assert.equal(input.mode,mode);assert.equal(input.nowMs,FIXED_TIME);
          if(corrupt==="request")throw Error("request timeout");
          const count=kind==="normal"?1:kind==="limit"?150:0;
          const result={processed:count,failed:0,skipped:count?0:1,external_api_calls:0,d1_changes:count,retry_count:0,quota_stopped:false,quota_stop_reason:null};
          if(mode==="capture"){
            state=scoreDiagnosticExpectedState(kind,"capture");
            if(corrupt==="capture")state[0].score+=1;
            if(corrupt==="identity")state[0].id="other";
            const value={kind,nowMs:FIXED_TIME,result,trace:[{settlement:"serial-v1",request:{op:"run",sql:expectedSql,binds:[["num",FIXED_TIME/1000],["num",259200],["num",150]],args:[]},result:{success:true,results:[],meta:{changes:count}}}],inputs:[{kind:"now",value:FIXED_TIME}]};
            return {ok:true,verdict:"NOT_MEASURED",mode,value};
          }
          assert.deepEqual(input.capture.result,result);
          if(corrupt==="replay")state[0].score_updated_at=FIXED_TIME/1000;
          if(corrupt==="result")result.d1_changes++;
          return {ok:true,verdict:"NOT_MEASURED",mode,value:result};
        },
        async cleanup(){assert.equal(finished,false);finished=true;events.push("stop:"+mode);if(corrupt==="cleanup")throw Error("cleanup failure");},
      };
    };
    return {createTarget,events};
  };
  const limit=scoreDiagnosticExpectedState("limit","capture");
  assert.equal(limit.length,200);assert.equal(limit.filter(r=>r.score_updated_at!==null).length,150);
  assert.equal(limit[0].id,"score-video-1");assert.equal(limit[1].id,"score-video-10");
  assert.equal(limit[0].score,16-(86400+3600)/86400*0.1);
  for(const [kind,count] of [["normal",1],["limit",150],["invalid",0]]){
    const target=makeTargets(kind);
    const report=await runScoreDiagnosticPair({kind,expectedSql,createTarget:target.createTarget});
    assert.equal(report.captureChanges,count);assert.equal(report.replayStateUnchanged,true);
    assert.equal(report.stateVerified,true);assert.equal(report.verdict,"NOT_MEASURED");
    assert.deepEqual(target.events,["start:capture","seed:1","request:capture","stop:capture","start:replay","seed:2","request:replay","stop:replay"]);
  }
  for(const [bad,pattern] of [["seed",/state mismatch/],["capture",/state mismatch/],["identity",/state mismatch/],["replay",/state mismatch/],["result",/output mismatch/],["request",/timeout/],["cleanup",/cleanup failure/]]){
    const target=makeTargets("normal",bad);
    await assert.rejects(runScoreDiagnosticPair({kind:"normal",expectedSql,createTarget:target.createTarget}),pattern);
    assert.equal(target.events.at(-1),["replay","result"].includes(bad)?"stop:replay":"stop:capture");
    assert.equal(target.events.includes("start:replay"),["replay","result"].includes(bad));
  }
  assert.equal(parseArgs(["--score-diagnostic"]).scoreDiagnostic,true);
  assert.equal(parseArgs(["--score-diagnostic","--port","8810","--out","report.json"]).port,8810);
  for(const args of [["--run"],["--dry-run"],["--probe"],["--only","score-recalc"],["--samples","50"],["--render","x"],["--remote"],["--port","80"]])
    assert.throws(()=>parseArgs(["--score-diagnostic",...args]),/score diagnostic|Unsupported|invalid local port/);
});


test("MIG-0610 T00b2: named-job warmup receipt failures invalidate the report without changing measured maxima", async () => {
  const options = { only: ["score-recalc"], warmup: 2, samples: 2, coldSamples: 1 };
  const faultVariants = [
    r => ({ ...r, status: 503 }),
    r => ({ ...r, responseText: "{", bytes: 1 }),
    r => ({ ...r, responseText: JSON.stringify({ ok: true, outbound: 1 }), bytes: 24 }),
    r => ({ ...r, responseText: "{}", bytes: 2 }),
    r => { const body = JSON.parse(r.responseText); body.result.processed = 999;
      const responseText = JSON.stringify(body); return { ...r, responseText, bytes: Buffer.byteLength(responseText, "utf8") }; },
    r => ({ ...r, cpuMs: -1 }),
    r => ({ ...r, cpuMs: NaN }),
    r => ({ ...r, resolutionMs: 0 }),
    r => ({ ...r, resolutionMs: NaN }),
    r => ({ ...r, bytes: r.bytes + 1 }),
  ];
  const run = async (badIndex = -1, alter = r => r) => {
    let calls = 0, seeds = 0, reloads = 0;
    const target = {
      async seed() { seeds++; },
      async reload() { reloads++; },
      async run(spec) {
        const kind = /kind=([^&]+)/.exec(spec.path)[1];
        const responseText = JSON.stringify({ ok: true, outbound: 0, d1: 1, d1CountSemantics: BACKGROUND_D1_COUNT_SEMANTICS, result: {
          failed: 0, processed: kind === "limit" ? 150 : kind === "invalid" ? 0 : 1, skipped: kind === "invalid" ? 1 : 0,
        } });
        const index = calls++;
        const r = { status: 200, responseText, bytes: Buffer.byteLength(responseText, "utf8"), cpuMs: index < 12 && index % 4 < 2 ? 99 : 1, resolutionMs: 0.1 };
        return index === badIndex ? alter(r) : r;
      },
    };
    const results = [];
    await measureJobs(target, { id: "sync" }, options, 0, 0.1, results);
    assert.equal(calls, 13);
    assert.equal(seeds, 13);
    assert.equal(reloads, 1);
    assert.equal(results.length, 1);
    const result = results[0];
    assert.equal(result.summary.overallMax, 1);
    assert.equal(result.summary.kinds.normal.n, 2);
    assert.equal(result.summary.kinds.limit.n, 2);
    assert.equal(result.summary.kinds.invalid.n, 2);
    assert.equal(result.summary.kinds.cold.n, 1);
    return result;
  };
  const healthy = await run();
  assert.equal(healthy.validMeasure, true);
  assert.equal(healthy.firstInvalidSample, null);
  assert.equal(healthy.summary.verdict, "PASS");
  for (const [kind, offset] of [["normal", 0], ["limit", 4], ["invalid", 8]]) {
    for (const index of [offset, offset + 1]) for (const alter of faultVariants) {
      const result = await run(index, alter);
      assert.equal(result.validMeasure, false);
      assert.equal(result.summary.verdict, "INVALID");
      assert.equal(result.firstInvalidSample.stage, "warmup");
      assert.equal(result.firstInvalidSample.kind, kind);
    }
  }
  // A successful job result is not a valid sample without its D1 count.
  const d1Receipt = (r, value) => {
    const body = JSON.parse(r.responseText);
    body.d1 = value;
    const responseText = JSON.stringify(body);
    return { ...r, responseText, bytes: Buffer.byteLength(responseText, "utf8") };
  };
  for (const [kind, index, stage] of [
    ["normal", 1, "warmup"], ["limit", 5, "warmup"], ["invalid", 9, "warmup"],
    ["normal", 3, "measured"], ["limit", 7, "measured"], ["invalid", 11, "measured"],
    ["cold", 12, "cold"],
  ]) {
    for (const value of [undefined, null, false, true, "", "2", "oops", [], [2], {}, -1,
      0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const result = await run(index, r => d1Receipt(r, value));
      assert.equal(result.validMeasure, false);
      assert.equal(result.summary.verdict, "INVALID");
      assert.equal(result.firstInvalidSample.stage, stage);
      assert.equal(result.firstInvalidSample.kind, kind);
      assert.equal(result.summary.kinds[kind].unexpectedStatus, stage === "warmup" ? 0 : 1);
      const body = JSON.parse(result.firstInvalidSample.body);
      if (value === undefined) assert.equal(Object.hasOwn(body, "d1"), false);
      else assert.deepEqual(body.d1, value);
    }
    for (const value of [0, 3, Number.MAX_SAFE_INTEGER]) {
      const result = await run(index, r => d1Receipt(r, value));
      assert.equal(result.validMeasure, true);
      assert.equal(result.firstInvalidSample, null);
      assert.equal(result.summary.verdict, "PASS");
      assert.equal(result.summary.kinds[kind].unexpectedStatus, 0);
      assert.equal(result.summary.kinds[kind].maxD1Statements,
        stage === "warmup" ? 1 : kind === "cold" ? value : Math.max(1, value));
    }
  }
  const measured = await run(2, r => ({ ...r, status: 503 }));
  assert.equal(measured.validMeasure, false);
  assert.equal(measured.summary.verdict, "INVALID");
  assert.equal(measured.firstInvalidSample.stage, "measured");
  const cold = await run(12, r => ({ ...r, status: 503 }));
  assert.equal(cold.validMeasure, false);
  assert.equal(cold.summary.verdict, "INVALID");
  assert.equal(cold.firstInvalidSample.stage, "cold");
});

test("MIG-0610 T00b2: baseline and D1 calibration reject every invalid ok receipt before continuing", async () => {
  const good = { status: 200, responseText: "ok", bytes: 2, cpuMs: 1, resolutionMs: 0.1 };
  for (const [label, path] of [["baseline", "/__bench/noop"], ["D1 calibration", "/__bench/d1?n=17"]]) {
    const spec = { path, body: "{}" };
    const run = async (badIndex, alter) => {
      let calls = 0;
      const target = { async run(actual) { assert.equal(actual, spec); const i = calls++;
        const row = { ...good, cpuMs: i < 2 ? 99 : 1 };
        return i === badIndex ? alter(row) : row; } };
      if (badIndex >= 0) {
        await assert.rejects(measureOkSamples(target, spec, 2, 3, label),
          new RegExp("invalid " + label + " " + (badIndex < 2 ? "warmup" : "measured") + " receipt"));
        assert.equal(calls, badIndex + 1);
      } else {
        const rows = await measureOkSamples(target, spec, 2, 3, label);
        assert.deepEqual(rows.map(r => r.cpuMs), [1, 1, 1]);
        assert.equal(calls, 5);
      }
    };
    await run(-1, r => r);
    for (const i of [0, 1, 2, 4]) for (const delta of [
      { status: 503 }, { responseText: "no" }, { bytes: 3 }, { cpuMs: NaN }, { cpuMs: -1 },
      { resolutionMs: 0 }, { resolutionMs: NaN }, { responseText: null },
    ]) await run(i, r => ({ ...r, ...delta }));
  }
});

test("MIG-0610 T00b2: G18 golden distinguishes repeatability from baseline and validates both receipts", async () => {
  const expected = "6073f44d80fceb3e694ee68b1574b219cb07ec82942b0136ba8cbc7dc66fcc3d";
  const ids = [46, 59, 6, 49, 57, 29, 28, 42, 26, 48, 54, 11, 47, 52, 12, 38, 50, 9, 2, 8]
    .map(i => "g18-video-" + String(i).padStart(2, "0"));
  const enqueue = { target_type: "top_nostalgic", target_id: "global", reason: "nostalgic_daily_shuffle", priority: "normal" };
  const makeResult = (selected = ids) => {
    const payload = { seed: 609, now: 1760000000, selectionDay: "2025-10-09", isNew: true, ids: selected, enqueue };
    return { added: 1, hash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      selectionDay: payload.selectionDay, ids: selected, enqueue };
  };
  const good = makeResult();
  assert.equal(good.hash, expected);
  const changed = makeResult([...ids].reverse());
  assert.notEqual(changed.hash, expected);
  const receipt = result => {
    const responseText = JSON.stringify({ ok: true, outbound: 0, d1: 1, d1CountSemantics: BACKGROUND_D1_COUNT_SEMANTICS, result });
    return { status: 200, responseText, bytes: Buffer.byteLength(responseText, "utf8"), cpuMs: 1, resolutionMs: 0.1 };
  };
  const run = async (rows, deterministic, matchesBaseline) => {
    const calls = [];
    const actual = await measureG18Golden({
      async seed(spec) { assert.equal(spec.kv["static:top_nostalgic_shuffle_day"], null); calls.push("seed"); },
      async run(spec) {
        assert.deepEqual(spec, { path: "/__bench/job?job=g18-golden&kind=normal", body: "{}" });
        calls.push("run"); return rows[calls.length / 2 - 1];
      },
    });
    assert.deepEqual(calls, ["seed", "run", "seed", "run"]);
    assert.equal(actual.deterministic, deterministic);
    assert.equal(actual.matchesBaseline, matchesBaseline);
    assert.equal(actual.expectedHash, expected);
    // The actual golden receipt must drive the full-campaign report gate.
    for (const only of [null, ["daily-top-enqueue"]]) {
      const report = campaignFixture(only, only === null ? actual : null);
      const output = [];
      assert.equal(emitBackgroundReport(report, { only }, () => assert.fail("unexpected write"), json => output.push(json)),
        only || (deterministic && matchesBaseline) ? 0 : 2);
      assert.deepEqual(output, [JSON.stringify(report, null, 2)]);
    }
    return actual;
  };
  const baseline = await run([receipt(good), receipt(good)], true, true);
  assert.equal(baseline.hash, expected);
  assert.deepEqual(baseline.receipts, [good, good]);
  assert.equal((await run([receipt(changed), receipt(changed)], true, false)).hash, changed.hash);
  await run([receipt(good), receipt(changed)], false, false);
  const faults = [
    { ...receipt(good), status: 503 }, { ...receipt(good), bytes: 0 },
    { ...receipt(good), responseText: "{", bytes: 1 }, { ...receipt(good), cpuMs: NaN },
    { ...receipt(good), resolutionMs: 0 },
    receipt({ ...good, hash: "f".repeat(64) }), receipt({ ...changed, hash: expected }),
    receipt({ ...good, ids: "x".repeat(20) }), receipt({ ...good, ids: Array(20).fill(ids[0]) }),
    receipt({ ...good, ids: [...ids.slice(0, 19), "g18-video-99"] }),
    receipt({ ...good, selectionDay: "2025-10-10" }), receipt({ ...good, enqueue: null }),
    receipt({ ...good, enqueue: { ...enqueue, priority: "high" } }), receipt({ ...good, added: 0 }),
  ];
  for (const fault of faults) for (const rows of [[fault, receipt(good)], [receipt(good), fault], [fault, fault]])
    await run(rows, false, false);
});

test("MIG-0610 T00b2: scheduled trigger receipts gate warmup, measured and cold evidence", async () => {
  const opts = { warmup: 10, samples: 50, coldSamples: 50 };
  const make = () => {
    const responseText = JSON.stringify({ ok: true, outbound: 0, d1: 1, d1CountSemantics: BACKGROUND_D1_COUNT_SEMANTICS });
    return { status: 200, responseText, bytes: Buffer.byteLength(responseText, "utf8"), cpuMs: 1, resolutionMs: 0.1 };
  };
  const withBody = (r, delta) => {
    const responseText = JSON.stringify({ ...JSON.parse(r.responseText), ...delta });
    return { ...r, responseText, bytes: Buffer.byteLength(responseText, "utf8") };
  };
  const faults = [
    ["status", r => ({ ...r, status: 503 })],
    ["json", r => ({ ...r, responseText: "{", bytes: 1 })],
    ["outbound", r => withBody(r, { outbound: 1 })],
    ["missing d1", r => withBody(r, { d1: undefined })],
    ["negative d1", r => withBody(r, { d1: -1 })],
    ["fractional d1", r => withBody(r, { d1: 0.5 })],
    ["unsafe d1", r => withBody(r, { d1: Number.MAX_SAFE_INTEGER + 1 })],
    ["string d1", r => withBody(r, { d1: "1" })],
    ["length mismatch", r => ({ ...r, bytes: r.bytes + 1 })],
    ["missing length", r => ({ ...r, bytes: undefined })],
    ["negative cpu", r => ({ ...r, cpuMs: -1 }), true],
    ["nan cpu", r => ({ ...r, cpuMs: NaN }), true],
    ["zero resolution", r => ({ ...r, resolutionMs: 0 }), true],
    ["nan resolution", r => ({ ...r, resolutionMs: NaN }), true],
    ["null receipt", () => null, true],
  ];
  const run = async (w, indexes = [], alter = r => r, throws = false) => {
    let calls = 0, reloads = 0;
    const events = [], results = [];
    const target = {
      async run(spec) {
        const i = calls++;
        const kind = i < 180 ? ["normal", "limit", "invalid"][Math.floor(i / 60)] : "normal";
        assert.deepEqual(spec, seedForKind(plan().find(s => s.worker === w.id && s.kind === "scheduled"), kind));
        events.push("run");
        const r = make();
        if (i < 180 && i % 60 < 10) { r.cpuMs = 99; r.resolutionMs = 20; }
        return indexes.includes(i) ? alter(r) : r;
      },
      async reload() { reloads++; events.push("reload"); },
    };
    const execution = measureScheduledTriggers(target, w, plan(), opts, 0.2, 0.1, results);
    if (throws) {
      await assert.rejects(execution, /invalid background measurement receipt/);
      assert.equal(results.length, 0);
      return null;
    }
    await execution;
    assert.equal(calls, 230);
    assert.equal(reloads, 50);
    assert.deepEqual(events, [...Array(180).fill("run"), ...Array.from({ length: 50 }, () => ["reload", "run"]).flat()]);
    assert.equal(results.length, 1);
    const result = results[0];
    assert.equal(result.id, w.id + ".scheduled");
    assert.equal(result.summary.overallMax, 1);
    assert.equal(result.summary.resolutionMs, 0.1);
    for (const kind of ["normal", "limit", "invalid", "cold"]) assert.equal(result.summary.kinds[kind].n, 50);
    return result;
  };
  for (const w of WORKERS) {
    const result = await run(w);
    assert.equal(result.validMeasure, true);
    assert.equal(result.summary.verdict, "PASS");
    assert.equal(result.firstInvalidSample, null);
  }
  for (const [kind, stage, index] of [
    ["normal", "warmup", 9], ["limit", "warmup", 69], ["invalid", "warmup", 129],
    ["normal", "measured", 10], ["limit", "measured", 70], ["invalid", "measured", 130],
    ["cold", "cold", 180],
  ]) {
    for (const [label, alter, badMetrics] of faults) {
      const throws = stage !== "warmup" && !!badMetrics;
      const result = await run(WORKERS[0], [index], alter, throws);
      if (throws) continue;
      assert.equal(result.validMeasure, false, label);
      assert.equal(result.summary.verdict, "INVALID", label);
      assert.equal(result.firstInvalidSample.kind, kind, label);
      assert.equal(result.firstInvalidSample.stage, stage, label);
      assert.equal(result.summary.kinds[kind].unexpectedStatus, stage === "warmup" ? 0 : 1, label);
    }
  }
  const first = await run(WORKERS[0], [9, 70, 180], r => ({ ...r, status: 503 }));
  assert.equal(first.firstInvalidSample.kind, "normal");
  assert.equal(first.firstInvalidSample.stage, "warmup");
  assert.equal(first.firstInvalidSample.status, 503);
  assert.equal(first.summary.kinds.limit.unexpectedStatus, 1);
  assert.equal(first.summary.kinds.cold.unexpectedStatus, 1);
});

function campaignGoldenFixture() {
  const ids = [46, 59, 6, 49, 57, 29, 28, 42, 26, 48, 54, 11, 47, 52, 12, 38, 50, 9, 2, 8]
    .map(i => "g18-video-" + String(i).padStart(2, "0"));
  const enqueue = { target_type: "top_nostalgic", target_id: "global", reason: "nostalgic_daily_shuffle", priority: "normal" };
  const seed = 609, nowSec = 1760000000, selectionDay = "2025-10-09";
  const hash = createHash("sha256").update(JSON.stringify({ seed, now: nowSec, selectionDay, isNew: true, ids, enqueue })).digest("hex");
  assert.equal(hash, "6073f44d80fceb3e694ee68b1574b219cb07ec82942b0136ba8cbc7dc66fcc3d");
  const result = { added: 1, hash, selectionDay, ids, enqueue };
  return { ...result, deterministic: true, matchesBaseline: true, expectedHash: hash, runs: 2, seed, nowSec,
    receipts: [structuredClone(result), structuredClone(result)] };
}

function campaignFixture(only = null, g18 = only === null ? campaignGoldenFixture() : null) {
  const row = ({ id, worker, expectedD1, limit }) => ({ id, worker, ...(limit === undefined ? {} : { limitItems: limit }), noiseMs: 0.1, validMeasure: true, firstInvalidSample: null,
    warmupCounts: {normal:10,limit:10,invalid:10},
    summary: { overallMax: 1, resolutionMs: 0.1, verdict: "PASS",
      kinds: Object.fromEntries(["normal", "limit", "invalid", "cold"].map(kind => [kind,
        { n: 50, p50: 0.5, p95: 0.9, max: 1, unexpectedStatus: 0, maxD1Statements: expectedD1 ?? 1,
          ...(expectedD1 === undefined ? {} : { minD1Statements: expectedD1 }) }])) } });
  const workers = new Set(JOBS.filter(j => !j.golden && (only === null || only.includes(j.id))).map(j => j.worker));
  if (only === null) for (const item of plan().filter(s => s.kind === "scheduled")) workers.add(item.worker);
  const baselineReceipts = [...workers].map(worker => ({ worker, warmupDiscarded:10, samples: Array.from({ length: 50 }, () =>
    ({ status: 200, responseText: "ok", bytes: 2, cpuMs: 0.1, resolutionMs: 0.1 })) }));
  const captured = [...workers].flatMap(worker => [1,17].map(n =>
    captureBackgroundCalibration(worker,n,Array.from({length:30},(_,i)=>({
      status:200,responseText:"ok",bytes:2,cpuMs:n/100+i/1000,resolutionMs:0.1,
    })),10)));
  return { label: "LOCAL ONLY - NOT PRODUCTION", host: {node:"v22.16.0",os:"linux",arch:"x64",osRelease:"fixture-kernel",cpu:"fixture CPU",cpuCount:4,wrangler:"4.118.0"}, samples: 50, coldSamples: 50, warmupDiscarded:10,
    campaign: { only }, g18, baselineReceipts, calibration:captured.map(r=>r.summary),
    calibrationReceipts:captured.map(r=>r.receipt), d1CountSemantics: BACKGROUND_D1_COUNT_SEMANTICS,
    triggers: only === null ? plan().filter(s => s.kind === "scheduled").map(row) : [],
    jobs: JOBS.filter(j => !j.golden && (only === null || only.includes(j.id))).map(row) };
}

test("MIG-0610 T00b2: report receipt persists before exit and full G18 must match baseline", () => {
  const golden = campaignGoldenFixture();
  const g18Cases = [
    [golden, true],
    [{ deterministic: true, matchesBaseline: true }, false],
    [{ deterministic: true, matchesBaseline: false }, false],
    [{ deterministic: false, matchesBaseline: true }, false],
    [{ deterministic: true }, false],
    [{ deterministic: true, matchesBaseline: "true" }, false],
    [{ deterministic: 1, matchesBaseline: true }, false],
    [{ deterministic: true, matchesBaseline: null }, false],
    [{ matchesBaseline: true }, false],
    [null, false],
    [undefined, false],
  ];
  for (const [g18, eligible] of g18Cases) {
    for (const only of [null, ["score-recalc"]]) {
      for (const validTrigger of [true, false]) {
        for (const validJob of [true, false]) {
          for (const out of [undefined, "report.json"]) {
            const report = campaignFixture(only);
            // Assignment, rather than a default parameter, preserves the undefined case.
            report.g18 = only === null ? g18 : null;
            if (!validTrigger) {
              if (only === null) report.triggers[0].validMeasure = false;
              else report.triggers.push(campaignFixture().triggers[0]);
            }
            if (!validJob) report.jobs[0].validMeasure = false;
            const expected = validTrigger && validJob && (only || eligible) ? 0 : 2;
            const before = JSON.stringify(report);
            const events = [];
            const status = emitBackgroundReport(report, { only, out },
              (filename, json) => events.push(["write", filename, json]),
              json => events.push(["log", json]));
            const json = JSON.stringify(report, null, 2);
            assert.equal(status, expected);
            assert.deepEqual(events, out ? [["write", out, json], ["log", json]] : [["log", json]]);
            assert.deepEqual(JSON.parse(events.at(-1)[1]), JSON.parse(before));
            assert.equal(JSON.stringify(report), before);
          }
        }
      }
    }
  }
  const events = [];
  assert.throws(() => emitBackgroundReport(campaignFixture(),
    { only: null, out: "report.json" }, () => { throw Error("fixture output failure"); },
    json => events.push(json)), /fixture output failure/);
  assert.deepEqual(events, []);
});


test("MIG-0610: exit status and persisted campaign evidence agree for sparse and serialized receipts", () => {
  const emit = (report, only, out) => {
    const events = [];
    const code = emitBackgroundReport(report, { only, out },
      (name, json) => events.push(["write", name, json]),
      json => events.push(["log", json]));
    const json = events.at(-1)[1];
    assert.deepEqual(events, out ? [["write", out, json], ["log", json]] : [["log", json]]);
    return { code, receipt: backgroundCampaignReceipt(JSON.parse(json)) };
  };
  for (const out of [undefined, "report.json"]) {
    for (const missing of [0, 1, "both"]) {
      const report = campaignFixture();
      if (missing === "both") report.g18.receipts = new Array(2);
      else delete report.g18.receipts[missing];
      assert.equal(backgroundCampaignReceipt(report), "INVALID");
      assert.deepEqual(emit(report, null, out), { code: 2, receipt: "INVALID" });
    }
    for (const missing of [0, 1]) {
      const only = ["score-recalc", "cache-cleanup"];
      delete only[missing];
      const partial = campaignFixture(only.filter(Boolean));
      partial.campaign.only = only;
      assert.equal(backgroundCampaignReceipt(partial), "INVALID");
      assert.deepEqual(emit(partial, only, out), { code: 2, receipt: "INVALID" });
    }
    const full = campaignFixture();
    assert.deepEqual(emit(full, null, out), { code: 0, receipt: "FULL" });
    const partial = campaignFixture(["score-recalc", "cache-cleanup"]);
    assert.deepEqual(emit(partial, ["cache-cleanup", "score-recalc"], out),
      { code: 0, receipt: "PARTIAL" });
    const sparseRequested = ["score-recalc"];
    sparseRequested.length = 2;
    assert.deepEqual(emit(partial, sparseRequested, out), { code: 2, receipt: "PARTIAL" });
    // A serialization hook can invalidate otherwise complete source
    // evidence. The report exit status must follow the emitted bytes.
    for (const scope of [null, ["score-recalc"]]) {
      const report = campaignFixture(scope);
      const serialized = JSON.parse(JSON.stringify(report));
      serialized.jobs[0].summary.kinds.limit.unexpectedStatus = 1;
      report.toJSON = () => serialized;
      assert.equal(backgroundCampaignReceipt(report), scope === null ? "FULL" : "PARTIAL");
      assert.deepEqual(emit(report, scope, out), { code: 2, receipt: "INVALID" });
    }
  }
});

test("MIG-0610: campaign receipt requires exact scope, inventory and row evidence without conflating execution and CPU PASS", () => {
  const check = (report, expected, only = report.campaign?.only) => {
    assert.equal(backgroundCampaignReceipt(report), expected);
    const status = emitBackgroundReport(report, { only }, () => assert.fail("unexpected write"), () => {});
    assert.equal(status, expected === "FULL" || expected === "PARTIAL" ? 0 : 2);
    assert.ok(renderMarkdown(report).startsWith("Campaign receipt: " + expected + " "));
  };
  const full = campaignFixture();
  assert.equal(full.jobs.length, JOBS.filter(j => !j.golden).length);
  assert.equal(full.triggers.length, plan().filter(s => s.kind === "scheduled").length);
  check(full, "FULL");
  check(campaignFixture(["score-recalc", "cache-cleanup"]), "PARTIAL");
  const slow = campaignFixture(["score-recalc"]);
  slow.jobs[0].summary.kinds.limit.max = 20;
  slow.jobs[0].summary.overallMax = 20;
  slow.jobs[0].summary.verdict = "FAIL";
  check(slow, "PARTIAL");
  assert.ok(renderMarkdown(slow).includes("**FAIL**"));

  for (const change of [
    r => { r.jobs = []; },
    r => { r.jobs.pop(); },
    r => { r.triggers.pop(); },
    r => { r.jobs.push(r.jobs[0]); },
    r => { r.jobs[1] = r.jobs[0]; },
    r => { r.triggers[1] = r.triggers[0]; },
    r => { r.jobs[0].id = "unknown-job"; },
    r => { r.jobs[0].id = "g18-golden"; },
    r => { r.jobs[0].worker = "unknown-worker"; },
    r => { r.triggers[0].id = r.triggers[0].worker + ".queue"; },
    r => { delete r.jobs[0].summary.kinds.cold; },
    r => { r.jobs[0].summary.kinds.limit.n = 49; },
    r => { r.jobs[0].summary.kinds.invalid.unexpectedStatus = 1; },
    r => { delete r.samples; },
    r => { r.coldSamples = 49; },
    r => { r.campaign.only = []; },
    r => { r.campaign.only = ["score-recalc", "score-recalc"]; },
    r => { r.campaign.only = ["g18-golden"]; },
    r => { r.campaign.only = ["unknown-job"]; },
    r => { r.campaign = null; },
    r => { r.campaign = {}; },
  ]) {
    const r = campaignFixture(); change(r); check(r, "INVALID");
  }
  for (const change of [
    r => { r.jobs[0] = campaignFixture(["audit-cleanup"]).jobs[0]; },
    r => { r.jobs.push(campaignFixture(["audit-cleanup"]).jobs[0]); },
    r => { r.triggers.push(campaignFixture().triggers[0]); },
    r => { r.g18 = { deterministic: true, matchesBaseline: true }; },
  ]) {
    const r = campaignFixture(["score-recalc"]); change(r); check(r, "INVALID");
  }
  const legacy = campaignFixture(); delete legacy.campaign;
  check(legacy, "LEGACY", null);
  assert.equal(emitBackgroundReport(full, { only: ["score-recalc"] }, () => {}, () => {}), 2);
  const partial = campaignFixture(["score-recalc", "cache-cleanup"]);
  assert.equal(emitBackgroundReport(partial, { only: ["cache-cleanup", "score-recalc"] }, () => {}, () => {}), 0);
  assert.equal(emitBackgroundReport(partial, { only: ["score-recalc", "audit-cleanup"] }, () => {}, () => {}), 2);
  assert.equal(emitBackgroundReport(partial, { only: ["score-recalc", "score-recalc"] }, () => {}, () => {}), 2);
});


test("MIG-0610: persisted campaign binds each row to its measured worker baseline", () => {
  const check = (report, expected) => {
    const persisted = JSON.parse(JSON.stringify(report));
    assert.equal(backgroundCampaignReceipt(persisted), expected);
    assert.equal(emitBackgroundReport(persisted, { only: persisted.campaign.only }, () => {}, () => {}),
      ["FULL", "PARTIAL"].includes(expected) ? 0 : 2);
  };
  for (const only of [null, ["score-recalc"], ["score-recalc", "cache-cleanup"]]) {
    const valid = only === null ? "FULL" : "PARTIAL";
    check(campaignFixture(only), valid);
    const legacy = campaignFixture(only); delete legacy.baselineReceipts;
    check(legacy, "LEGACY");
    for (const mutate of [
      r => { r.baselineReceipts = null; },
      r => { r.baselineReceipts = []; },
      r => { r.baselineReceipts.pop(); },
      r => { r.baselineReceipts.push(r.baselineReceipts[0]); },
      r => { r.baselineReceipts[0].worker = "unknown"; },
      r => { r.baselineReceipts[0].samples.pop(); },
      r => { r.baselineReceipts[0].samples.push(r.baselineReceipts[0].samples[0]); },
      r => { r.baselineReceipts[0].samples[0] = null; },
      r => { r.baselineReceipts[0].samples[0].status = 503; },
      r => { r.baselineReceipts[0].samples[0].responseText = "no"; },
      r => { r.baselineReceipts[0].samples[0].bytes = 3; },
      r => { r.baselineReceipts[0].samples[0].cpuMs = -1; },
      r => { r.baselineReceipts[0].samples[0].cpuMs = null; },
      r => { r.baselineReceipts[0].samples[0].resolutionMs = 0.01; },
      r => { r.baselineReceipts[0].samples[0].cpuMs = 4; },
      r => { r.baselineReceipts[0].samples[0].resolutionMs = 0.5; },
      r => { r.jobs[0].noiseMs = 0.2; },
    ]) {
      const r = campaignFixture(only); mutate(r); check(r, "INVALID");
    }
    // A slow/noisy run is still complete evidence when the recorded
    // verdict is consistent; FULL/PARTIAL never means CPU acceptance.
    const noisy = campaignFixture(only);
    const worker = noisy.baselineReceipts[0].worker;
    Object.assign(noisy.baselineReceipts[0].samples[0], { cpuMs: 4, resolutionMs: 5 });
    for (const row of [...noisy.jobs, ...noisy.triggers].filter(row => row.worker === worker)) {
      row.noiseMs = 4;
      row.summary.resolutionMs = 5;
      row.summary.kinds.limit.max = 6;
      row.summary.overallMax = 6;
      row.summary.verdict = "INCONCLUSIVE";
    }
    check(noisy, valid);
    const coarser = campaignFixture(only);
    coarser.jobs[0].summary.resolutionMs = 0.5;
    check(coarser, valid);
  }
});

test("MIG-0610 T00b2: CLI render drains a backpressured stdout pipe before exit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-background-render-"));
  const kinds = ["normal", "limit", "invalid", "cold"];
  const sample = { n: 50, p50: 1, p95: 1, max: 1, unexpectedStatus: 0, maxD1Statements: 1 };
  const report = { kinds, triggers: [], jobs: Array.from({ length: 6000 }, (_, i) => ({
    id: "fixture-job-" + i, worker: "content", limitItems: 1, noiseMs: 0.1, validMeasure: false,
    summary: { kinds: Object.fromEntries(kinds.map(kind => [kind, sample])), overallMax: 1, resolutionMs: 0.1 },
  })) };
  const filename = path.join(dir, "report.json");
  let child, timer;
  try {
    fs.writeFileSync(filename, JSON.stringify(report));
    const expected = renderMarkdown(report) + "\n";
    assert.ok(Buffer.byteLength(expected) > 1024 * 1024);
    child = spawn(process.execPath, ["scripts/benchmark-background-cpu.mjs", "--render", filename],
      { stdio: ["ignore", "pipe", "pipe"] });
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    const errors = [];
    child.stderr.on("data", chunk => errors.push(chunk));
    // Wait until output starts, then deliberately leave the pipe backpressured.
    // The process must not exit before all pending output reaches the reader.
    await Promise.race([new Promise(resolve => child.stdout.once("readable", resolve)), closed]);
    await new Promise(resolve => setTimeout(resolve, 150));
    const chunks = [];
    for await (const chunk of child.stdout) chunks.push(chunk);
    assert.deepEqual(await closed, { code: 0, signal: null });
    assert.equal(Buffer.concat(errors).toString("utf8"), "");
    const actual = Buffer.concat(chunks).toString("utf8");
    assert.equal(actual.length, expected.length, "render output was truncated");
    assert.equal(createHash("sha256").update(actual).digest("hex"), createHash("sha256").update(expected).digest("hex"));
  } finally {
    clearTimeout(timer);
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MIG-0610: offline report cannot label incomplete or inconsistent CPU evidence PASS", () => {
  const kinds = ["normal", "limit", "invalid", "cold"];
  const row = () => ({ id: "receipt", worker: "sync", noiseMs: 0.1, validMeasure: true,
    summary: { overallMax: 1, resolutionMs: 0.1, verdict: "PASS", kinds: Object.fromEntries(kinds.map(k => [k,
      { n: 50, p50: 0.5, p95: 0.9, max: 1, unexpectedStatus: 0, maxD1Statements: 1 }])) } });
  const report = (r, extra = {}) => ({ samples: 50, coldSamples: 50, jobs: [r], triggers: [], ...extra });
  const verdict = (r, expected, extra) => {
    const md = renderMarkdown(report(r, extra));
    assert.ok(md.includes("**" + expected + "**"), md);
    if (expected !== "PASS") assert.ok(!md.includes("**PASS**"), md);
  };
  verdict(row(), "PASS");
  for (const extraKind of ["other", "", "scheduled-warm", "realtime-warm"]) {
    const r = row();
    r.summary.kinds[extraKind] = { ...r.summary.kinds.normal, max: 20 };
    verdict(r, "INVALID");
  }
  for (const kind of kinds) {
    for (const n of [0, 49, 51]) {
      const r = row(); r.summary.kinds[kind].n = n;
      verdict(r, n < 50 ? "NOT_MEASURED" : "INVALID");
    }
    const missing = row(); delete missing.summary.kinds[kind]; verdict(missing, "NOT_MEASURED");
    for (const fields of [{ unexpectedStatus: 1 }, { max: -1 }, { max: Infinity }, { p95: 2 },
      { p50: null }, { maxD1Statements: -1 }, { meetsMinSamples: false },
      { invalidCpuSamples: 1 }, { invalidCpuSamples: -1 }, { invalidCpuSamples: null },
      { invalidCpuSamples: "0" }]) {
      const r = row(); Object.assign(r.summary.kinds[kind], fields); verdict(r, "INVALID");
    }
  }
  for (const fields of [{ overallMax: 20 }, { overallMax: -1 }, { verdict: "INVALID" },
    { verdict: "FAIL" }, { resolutionMs: -1 }, { noiseMs: 9 }]) {
    const r = row(); Object.assign(r.summary, fields); verdict(r, "INVALID");
  }
  for (const fields of [{ validMeasure: false }, { validMeasure: "true" }, { noiseMs: -1 },
    { firstInvalidSample: { stage: "warmup" } }]) {
    const r = row(); Object.assign(r, fields); verdict(r, "INVALID");
  }
  const legacy = row(); delete legacy.summary.resolutionMs; verdict(legacy, "NOT_MEASURED");
  verdict(row(), "NOT_MEASURED", { samples: 51 });
  verdict(row(), "INVALID", { coldSamples: 49 });
  const slow = row(); slow.summary.kinds.limit.max = 20; slow.summary.overallMax = 20; slow.summary.verdict = "FAIL";
  verdict(slow, "FAIL");
  const coarse = row(); coarse.summary.resolutionMs = 7; coarse.summary.verdict = "INCONCLUSIVE";
  verdict(coarse, "INCONCLUSIVE");
  verdict(row(), "PASS", { kinds: ["normal"] }); // presentation metadata cannot hide required kinds
  assert.ok(renderMarkdown(report(row(), { kinds: ["normal"] })).includes("| cold |"));
});

test("MIG-0610: persisted optional aggregate fields cannot contradict measured evidence", () => {
  const cases = [
    ["p99", null], ["p99", -1], ["p99", 0.89], ["p99", 1.01], ["p99", "0.95"],
    ["maxBytes", null], ["maxBytes", -1], ["maxBytes", 1.5],
    ["maxBytes", "2"], ["maxBytes", Number.MAX_SAFE_INTEGER + 1],
    ["meetsMinSamples", false], ["meetsMinSamples", null],
    ["meetsMinSamples", "true"], ["meetsMinSamples", 1],
    ["minD1Statements", null], ["minD1Statements", -1], ["minD1Statements", 0.5],
    ["minD1Statements", "1"], ["minD1Statements", 2],
    ["minD1Statements", Number.MAX_SAFE_INTEGER + 1],
  ];
  for (const [only, id] of [
    [["cache-cleanup"], "cache-cleanup"], [["page-render-recovery"], "page-render-recovery"],
    [null, "cache-cleanup"], [null, "page-render-recovery"], [null, "fast.scheduled"],
  ]) {
    const find = report => [...report.jobs, ...report.triggers].find(row => row.id === id);
    const check = (report, expected, verdict) => {
      const persisted = JSON.parse(JSON.stringify(report));
      assert.equal(backgroundCampaignReceipt(persisted), expected);
      assert.equal(emitBackgroundReport(persisted, { only }, () => {}, () => {}),
        expected === "FULL" || expected === "PARTIAL" ? 0 : 2);
      const row = find(persisted);
      const line = renderMarkdown(persisted).split("\n").find(line =>
        line.startsWith("| " + "\x60" + id + "\x60 | " + row.worker + " |"));
      assert.ok(line?.includes("**" + verdict + "**"), line);
      if (verdict === "INVALID") assert.ok(line.endsWith(" | - |"), line);
    };
    const valid = only === null ? "FULL" : "PARTIAL";
    check(campaignFixture(only), valid, "PASS");
    for (const kind of ["normal", "limit", "invalid", "cold"]) {
      for (const p99 of [0.9, 0.95, 1]) {
        const report = campaignFixture(only);
        Object.assign(find(report).summary.kinds[kind], { p99, maxBytes: 2, meetsMinSamples: true, minD1Statements: 1 });
        check(report, valid, "PASS");
        if (id !== "page-render-recovery") {
          find(report).summary.kinds[kind].minD1Statements = 0;
          check(report, valid, "PASS");
        }
      }
      for (const [field, value] of cases) {
        const report = campaignFixture(only);
        Object.assign(find(report).summary.kinds[kind], { p99: 0.95, maxBytes: 2, meetsMinSamples: true });
        find(report).summary.kinds[kind][field] = value;
        check(report, "INVALID", "INVALID");
        // Old unscoped reports may omit these fields, but a present
        // contradiction must not produce a row PASS there either.
        delete report.campaign;
        check(report, "LEGACY", "INVALID");
      }
    }
  }
});

test("MIG-0610: background maximum retains all four kinds independently of the shared API aggregate", () => {
  const kinds = ["normal", "limit", "invalid", "cold"];
  for (const dominant of kinds) for (const peak of [1, 7.95, 8.1, 20]) {
    for (const noise of [0.1, 4.5]) for (const resolution of [0.1, 0.5]) {
      const rows = kinds.flatMap(kind => Array.from({length: 50}, (_, i) => ({
        kind, cpuMs: kind === dominant && i === 49 ? peak : 1,
        resolutionMs: resolution, status: 200, bytes: 10, d1: 0, unexpected: false,
      })));
      const summary = aggregateBackgroundSamples(rows, noise, resolution);
      assert.equal(summary.overallMax, peak);
      assert.equal(summary.kinds[dominant].max, peak);
      assert.equal(summary.verdict, backgroundVerdict(peak, noise, resolution));
      const report = { samples: 50, coldSamples: 50, triggers: [],
        jobs: [{ id: "fixture", worker: "sync", noiseMs: noise, validMeasure: true, summary }] };
      assert.ok(renderMarkdown(report).includes("**" + summary.verdict + "**"));
    }
  }
  const cold = [{kind: "cold", cpuMs: 20, resolutionMs: 0.1, status: 200, unexpected: false}];
  assert.equal(aggregateBackgroundSamples(cold, 0.1, 0.1).overallMax, 20);
  assert.equal(aggregateBackgroundSamples(cold, 0.1, 0.1).verdict, "FAIL");
  const normal = { ...cold[0], kind: "normal", cpuMs: 1 };
  for (const kind of ["other", undefined, null, "", "scheduled-warm", "realtime-warm"]) {
    for (const index of [0, 1]) {
      const rows = [normal];
      rows.splice(index, 0, { ...normal, kind, cpuMs: 20 });
      assert.throws(() => aggregateBackgroundSamples(rows, 0.1, 0.1), /invalid background measurement receipt/);
    }
  }
  const sparse = [normal];
  sparse.length++;
  assert.throws(() => aggregateBackgroundSamples(sparse, 0.1, 0.1), /invalid background measurement receipt/);
  assert.throws(() => aggregateBackgroundSamples([normal, null], 0.1, 0.1), /invalid background measurement receipt/);
  assert.throws(() => aggregateBackgroundSamples(null, 0.1, 0.1), /invalid background measurement receipt/);
});


test("MIG-0610: persisted FULL campaign validates both G18 payload receipts", () => {
  const valid = campaignFixture();
  assert.equal(backgroundCampaignReceipt(JSON.parse(JSON.stringify(valid))), "FULL");
  const faults = [
    g => delete g.receipts,
    g => g.receipts.pop(),
    g => g.receipts.push(g.receipts[0]),
    g => { g.receipts[1] = null; },
    g => { g.receipts[1].hash = "f".repeat(64); },
    g => { g.receipts[1].ids.reverse(); },
    g => { g.ids.reverse(); },
    g => { g.seed = 610; },
    g => { g.nowSec++; },
    g => { g.runs = 1; },
    g => { g.added = 0; },
    g => { g.receipts[1].added = 0; },
    g => { g.expectedHash = "f".repeat(64); },
    g => { g.receipts[0].enqueue.priority = "high"; },
  ];
  for (const fault of faults) {
    const report = campaignFixture();
    fault(report.g18);
    const persisted = JSON.parse(JSON.stringify(report));
    assert.equal(backgroundCampaignReceipt(persisted), "INVALID");
    assert.equal(emitBackgroundReport(persisted, { only: null }, () => assert.fail("unexpected write"), () => {}), 2);
    assert.ok(renderMarkdown(persisted).startsWith("Campaign receipt: INVALID "));
  }
  const legacy = campaignFixture(); delete legacy.campaign;
  assert.equal(backgroundCampaignReceipt(legacy), "LEGACY");
  assert.equal(backgroundCampaignReceipt(campaignFixture(["score-recalc"])), "PARTIAL");
});


test("MIG-0610: HTTP response receipts count actual UTF-8 bytes and reject malformed input", async () => {
  for (const [value, bytes] of [
    ["ok", 2], ["\u901a\u77e5", 6], ["\u901a\u77e5\u{1f600}", 10],
    ["e\u0301", 3], ["\ufeffok", 5], ["", 0],
  ]) {
    const body = await new Response(value).arrayBuffer();
    const result = decodeBackgroundResponseBody(body);
    assert.deepEqual(result, { bytes, responseText: value });
    const receipt = { ...result, cpuMs: 1, resolutionMs: 0.1 };
    assert.equal(validBackgroundReceipt(receipt), true);
    assert.equal(validBackgroundReceipt({ ...receipt, bytes: bytes + 1 }), false);
    if (value.length !== bytes) {
      assert.equal(validBackgroundReceipt({ ...receipt, bytes: value.length }), false);
    }
  }
  for (const raw of [[0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf0, 0x9f, 0x98]]) {
    assert.throws(() => decodeBackgroundResponseBody(Uint8Array.from(raw)), TypeError);
  }
});

test("MIG-0610: scoped campaign receipt cannot exceed its bounded HTTP reader", () => {
  const cap = 2 * 1024 * 1024;
  for (const glyph of ["x", "日", "😀", "\\", "\u0001"]) {
    const width = Buffer.byteLength(glyph);
    const prefix = glyph.repeat(Math.floor(cap / width));
    const exact = prefix + "x".repeat(cap - Buffer.byteLength(prefix));
    const base = { cpuMs: 1, resolutionMs: 0.1 };
    for (const [text, fits] of [[exact.slice(0,-1),true],[exact,true],[exact+"x",false]]) {
      assert.equal(validBackgroundReceipt({ ...base, responseText: text,
        bytes: Buffer.byteLength(text) }), fits);
    }
  }
  for (const [only,id] of [
    [["cache-cleanup"],"cache-cleanup"],
    [["page-render-recovery"],"page-render-recovery"],
    [null,"fast.scheduled"],
  ]) {
    for (const kind of ["normal","limit","invalid","cold"]) {
      for (const [bytes, expected] of [[cap-1,only===null?"FULL":"PARTIAL"],
        [cap,only===null?"FULL":"PARTIAL"],[cap+1,"INVALID"]]) {
        const report = campaignFixture(only);
        const row = [...report.jobs,...report.triggers].find(r=>r.id===id);
        row.summary.kinds[kind].maxBytes = bytes;
        const persisted = JSON.parse(JSON.stringify(report));
        assert.equal(backgroundCampaignReceipt(persisted),expected);
        assert.equal(emitBackgroundReport(persisted,{only},()=>{},()=>{}),
          expected==="INVALID"?2:0);
        const line = renderMarkdown(persisted).split("\n").find(line=>
          line.startsWith("| \x60"+id+"\x60 | "+row.worker+" |"));
        assert.ok(line?.includes(expected==="INVALID"?"**INVALID**":"**PASS**"),line);
        if(expected==="INVALID") assert.ok(line.endsWith(" | - |"),line);
      }
    }
  }
  const historical = campaignFixture(["cache-cleanup"]);
  historical.jobs[0].summary.kinds.normal.maxBytes = cap+1;
  delete historical.campaign;
  assert.equal(backgroundCampaignReceipt(historical),"LEGACY");
});

test("MIG-0610: unsafe and oversized phase counts fail before target acquisition", () => {
  const modes = [["--run"], ["--dry-run"], ["--run", "--probe", "--only", "score-recalc"]];
  for (const mode of modes) {
    for (const [flag, key] of [["--samples", "samples"], ["--cold-samples", "coldSamples"], ["--warmup", "warmup"]]) {
      for (const value of ["1e100", "9007199254740992", "Infinity", "NaN", "50.5", "-1"]) {
        assert.throws(() => parseArgs([...mode, flag, value]), /non-negative integer within the safe range/);
      }
      for (const value of [String(MAX_BACKGROUND_PHASE_SAMPLES + 1), "9007199254740991"]) {
        assert.throws(() => parseArgs([...mode, flag, value]), /exceeds phase sample cap/);
      }
      assert.equal(parseArgs([...mode, flag, String(MAX_BACKGROUND_PHASE_SAMPLES)])[key], MAX_BACKGROUND_PHASE_SAMPLES);
    }
  }
  assert.equal(parseArgs(["--run"]).samples, MIN_SAMPLES);
  assert.equal(parseArgs(["--run", "--probe", "--only", "score-recalc", "--samples", "1"]).samples, 1);
  assert.throws(() => parseArgs(["--run", "--samples", "49"]), /50\+/);
  assert.equal(parseArgs(["--score-diagnostic"]).scoreDiagnostic, true);
  assert.equal(parseArgs(["--render", "report.json"]).render, "report.json");
});


test("MIG-0610: standard campaigns reject insufficient warmup before target acquisition", () => {
  // Below ten, no ordinary full or scoped campaign can obtain a FULL/PARTIAL
  // receipt, regardless of measured CPU. Keep probe and dry-run diagnostics.
  for (const warmup of Array.from({ length: MAX_BACKGROUND_PHASE_SAMPLES + 1 }, (_, i) => i)) {
    const flag = ["--warmup", String(warmup)];
    for (const args of [["--run"], ["--run", "--only", "score-recalc"],
      ["--run", "--only", "score-recalc,cache-cleanup"]]) {
      if (warmup < 10) assert.throws(() => parseArgs([...args, ...flag]), /10\+ warmups per warm kind required/);
      else assert.equal(parseArgs([...args, ...flag]).warmup, warmup);
    }
    for (const args of [["--dry-run"], ["--run", "--probe", "--only", "score-recalc"]]) {
      assert.equal(parseArgs([...args, ...flag]).warmup, warmup);
    }
  }
  for (const mode of [["--run"], ["--run", "--only", "score-recalc"], ["--dry-run"],
    ["--run", "--probe", "--only", "score-recalc"]]) {
    assert.equal(parseArgs(mode).warmup, 10);
    for (const invalid of ["-1", "1.5", "NaN", "Infinity"]) {
      assert.throws(() => parseArgs([...mode, "--warmup", invalid]), /non-negative integer within the safe range/);
    }
    assert.throws(() => parseArgs([...mode, "--warmup", String(MAX_BACKGROUND_PHASE_SAMPLES + 1)]),
      /exceeds phase sample cap/);
  }
  assert.equal(parseArgs(["--run", "--probe", "--only", "score-recalc", "--samples", "1",
    "--cold-samples", "0", "--warmup", "0"]).samples, 1);
  assert.equal(parseArgs(["--score-diagnostic"]).scoreDiagnostic, true);
  assert.equal(parseArgs(["--audit-cleanup-diagnostic"]).auditCleanupDiagnostic, true);
  assert.equal(parseArgs(["--page-render-diagnostic"]).pageRenderDiagnostic, true);
  assert.equal(parseArgs(["--render", "report.json"]).render, "report.json");
});

test("MIG-0610: background D1 execution requests preserve native receiver and batch identity", async () => {
  const events = [], natives = new WeakSet();
  const provider = {
    prepare(sql) {
      assert.equal(this, provider);
      const make = binds => {
        const native = Object.freeze({
          bind(...args) { assert.equal(this, native); return make(args); },
          first(...args) { assert.equal(this, native); events.push(["first", sql, binds, args]); return Promise.resolve({ value: 1 }); },
          all() { assert.equal(this, native); events.push(["all"]); return Promise.resolve({ results: [] }); },
          raw() { assert.equal(this, native); events.push(["raw"]); return Promise.resolve([]); },
          run() { assert.equal(this, native); events.push(["run"]); return Promise.reject(Error("native failure")); },
        });
        natives.add(native); return native;
      };
      return make([]);
    },
    batch(stmts) {
      assert.equal(this, provider);
      assert.ok(stmts.every(s => natives.has(s)));
      events.push(["batch", stmts.length]);
      return Promise.resolve(stmts.map(() => ({ success: true })));
    },
    exec() { throw Error("must not reach ambiguous native exec"); },
  };
  const env = { DB: provider, KV: {} };
  const counter = createBackgroundD1Counter(env);
  assert.equal(counter.env.KV, env.KV);
  const db = counter.env.DB, s = db.prepare("SELECT ?"), bound = s.bind("x");
  assert.equal(counter.receipt(), 0);
  await bound.first("value"); await bound.first("value"); await s.all(); await s.raw();
  assert.equal(counter.receipt(), 4);
  await assert.rejects(() => bound.run(), /native failure/);
  assert.equal(counter.receipt(), 5);
  assert.deepEqual(await db.batch([s, bound, bound]), [{ success: true }, { success: true }, { success: true }]);
  assert.equal(counter.receipt(), 8);
  assert.deepEqual(events, [["first", "SELECT ?", ["x"], ["value"]], ["first", "SELECT ?", ["x"], ["value"]], ["all"], ["raw"], ["run"], ["batch", 3]]);
  for (const op of [
    d => d.exec("SELECT 1; SELECT 2"), d => d.withSession(), d => d.dump(),
    d => d.batch([provider.prepare("SELECT 1")]),
    d => d.batch([db.prepare("SELECT 1")]), d => d.batch(new Array(1)),
  ]) {
    const next = createBackgroundD1Counter(env);
    assert.equal(next.receipt(), 0);
    assert.throws(() => op(next.env.DB), /unsupported background D1 counter/);
    assert.equal(next.receipt(), null);
    await next.env.DB.prepare("SELECT 1").first();
    assert.equal(next.receipt(), null);
  }
  assert.equal(counter.receipt(), 8);
  assert.equal(createBackgroundD1Counter({}).receipt(), 0);
});

test("MIG-0610: execution-count evidence rejects legacy and invalid sample counters", () => {
  const job = { check: () => true };
  const scheduled = { path: "/__bench/scheduled" };
  const queue = { path: "/__bench/queue?kind=normal", count: 1 };
  const body = { ok: true, outbound: 0, d1: 1, acked: 1, retried: 0 };
  for (const semantics of [undefined, null, "prepare-count-v0", BACKGROUND_D1_COUNT_SEMANTICS]) {
    for (const d1 of [0, 1, 1.5, "1", null, -1, Number.MAX_SAFE_INTEGER + 1]) {
      const json = JSON.stringify({ ...body, d1, d1CountSemantics: semantics });
      const valid = semantics === BACKGROUND_D1_COUNT_SEMANTICS && (d1 === 0 || d1 === 1);
      assert.equal(validateJobSample(job, "normal", 200, json), valid);
      assert.equal(validateSample(scheduled, 200, json), valid);
      assert.equal(validateSample(queue, 200, json), valid && d1 === 1);
    }
  }
});

test("MIG-0610: legacy reports cannot be relabeled as complete execution evidence", () => {
  for (const only of [null, ["score-recalc"]]) {
    const report = campaignFixture(only);
    assert.equal(backgroundCampaignReceipt(report), only ? "PARTIAL" : "FULL");
    assert.match(renderMarkdown(report), /max D1 execution requests/);
    delete report.d1CountSemantics;
    assert.equal(backgroundCampaignReceipt(report), "LEGACY");
    assert.match(renderMarkdown(report), /max D1 legacy\/unknown counter/);
    assert.equal(emitBackgroundReport(report, { only }, () => {}, () => {}), 2);
    report.d1CountSemantics = "unknown";
    assert.equal(backgroundCampaignReceipt(report), "INVALID");
    delete report.d1CountSemantics;
    if (only === null) {
      report.g18 = { deterministic: true, matchesBaseline: true };
      assert.equal(backgroundCampaignReceipt(report), "INVALID");
    }
  }
});


test("MIG-0610 T00b2: audit cleanup pinned source admits exact nine-operation capture/replay", {skip:process.platform!=="linux"}, async () => {
  const original = read("workers/cleanup/index.ts");
  const job = auditCleanupDiagnosticJobSource(original,REPO);
  assert.equal(job.sql.length,9);
  assert.throws(()=>auditCleanupDiagnosticJobSource(original+"\n",REPO),/source drift/);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"fn-bg-cleanup-diagnostic-"));
  try {
    const filename=path.join(dir,"cleanup.ts");
    fs.writeFileSync(filename,job.source);
    const {auditCleanupDiagnosticJob:invoke}=await import(pathToFileURL(filename).href);
    for(const kind of ["normal","limit","invalid"]) {
      const changes=kind==="normal"?[1,1,1,1,2,1,2,1]:Array(8).fill(kind==="limit"?500:0);
      let calls=0;
      const provider={
        prepare(sql) {
          return {
            first:async()=>{assert.equal(sql,job.sql[calls++]);return {audit_compact_after_days:kind==="invalid"?-5:30};},
            bind(...binds){return {run:async()=>{assert.equal(sql,job.sql[calls]);assert.ok(binds.length>=2);return {success:true,meta:{changes:changes[calls++-1]}};}};},
          };
        },
        batch(){throw Error("unexpected batch");},exec(){throw Error("unexpected exec");},
      };
      const spec={kind,nowMs:FIXED_TIME,sql:job.sql,invoke};
      const capture=await captureStrictAuditCleanupDiagnostic({...spec,db:provider});
      assert.equal(calls,9);
      assert.equal(capture.result.d1_changes,kind==="normal"?10:kind==="limit"?4000:0);
      assert.deepEqual(await replayStrictAuditCleanupDiagnostic({...spec,capture}),capture.result);
      assert.equal(calls,9,"replay cannot touch provider");
      for(const mutate of [
        x=>{x.trace.pop();},x=>{x.trace[0].result.audit_compact_after_days=15;},
        x=>{x.trace[1].request.sql+=" ";},x=>{x.trace[1].request.binds[0][1]++;},
        x=>{x.trace[0].request.extra=undefined;},x=>{x.trace[1].request.extra=undefined;},
        x=>{x.trace[1].result.meta.changes++;},x=>{[x.inputs[0],x.inputs[1]]=[x.inputs[1],x.inputs[0]];},
        x=>{x.inputs[2].value++;},x=>{x.result.retry_count=1;},
      ]) {
        const bad=structuredClone(capture);mutate(bad);
        await assert.rejects(()=>replayStrictAuditCleanupDiagnostic({...spec,capture:bad}));
      }
      assert.equal(calls,9);
      await assert.rejects(()=>replayStrictAuditCleanupDiagnostic({...spec,capture,invoke:async(env,ctx,inputs)=>{
        try{ctx.waitUntil(Promise.resolve());}catch{}
        return invoke(env,ctx,inputs);
      }}),/effect invalidated/);
    }
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});


test("MIG-0610 T00b2: audit cleanup diagnostic is explicit and separate from CPU campaigns",()=>{
  assert.equal(parseArgs(["--audit-cleanup-diagnostic","--port","8791"]).auditCleanupDiagnostic,true);
  for(const arg of ["--run","--dry-run","--probe","--score-diagnostic","--samples","--render"]){
    const args=["--audit-cleanup-diagnostic",arg];
    if(arg==="--samples")args.push("50");if(arg==="--render")args.push("old.json");
    assert.throws(()=>parseArgs(args),/diagnostic/);
  }
  for(const port of ["0","9240","65536","1.5"])
    assert.throws(()=>parseArgs(["--audit-cleanup-diagnostic","--port",port]),/invalid local port/);
  const source=read("workers/cleanup/index.ts");
  const generated=auditCleanupDiagnosticWrapperSource(source,REPO,"audit-build");
  assert.match(generated,/LOCAL AUDIT CLEANUP DIAGNOSTIC ONLY/);
  assert.match(generated,/\/__bench\/audit-diagnostic/);
  assert.doesNotMatch(generated,/Profiler\.start|Date\.now\(\)|crypto\.randomUUID\(\)/);
  const fixed=Math.floor(FIXED_TIME/1000);
  const fixture=JOBS.find(j=>j.id==="audit-cleanup").seed("normal",fixed);
  assert.ok(fixture.sql.some(row=>row.includes(fixed-400*86400)));
});

function auditProjectionFixture(kind,phase){
  const n=kind==="limit"?600:1,bad=kind==="invalid",after=phase==="capture"&&!bad;
  const remain=after?Math.max(0,n-500):n;
  return [{settingsTotal:1,settingsMatch:1,eventsTotal:1,eventsMatch:1,
    outboxTotal:remain*2,sent:remain,failed:remain,importsTotal:remain,importsMatch:remain,
    playlistTotal:after?(n===600?700:0):2*n,staleRunning:bad?0:remain,
    staleSkipped:after&&n===600?500:0,staleInvalid:bad?n:0,done:after?(n===600?100:0):n,
    auditTotal:after?(n===600?1300:1):3*n,restorablePending:bad?0:remain,
    restorableExpired:after&&n===600?500:0,restorableInvalid:bad?n:0,
    expiredRows:after?(n===600?100:0):n,compactBefore:bad?0:remain,
    compactAfter:after?Math.min(n,500):0,compactInvalid:bad?n:0}];
}
test("MIG-0610 T00b2: audit cleanup persisted projection rejects incorrect effects without assuming LIMIT order",()=>{
  for(const kind of ["normal","limit","invalid"])for(const phase of ["seed","capture"]){
    const rows=auditProjectionFixture(kind,phase);
    assert.deepEqual(assertAuditCleanupDiagnosticState(rows,kind,phase),rows[0]);
    const other=structuredClone(rows);other[0].sent++;
    assert.throws(()=>assertAuditCleanupDiagnosticState(other,kind,phase),/state/);
    for(const key of ["settingsMatch","eventsMatch","importsMatch","playlistTotal","auditTotal","compactBefore","compactAfter"]){
      const bad=structuredClone(rows);bad[0][key]++;
      assert.throws(()=>assertAuditCleanupDiagnosticState(bad,kind,phase),/state/);
    }
    assert.throws(()=>assertAuditCleanupDiagnosticState([],kind,phase),/state/);
    assert.throws(()=>assertAuditCleanupDiagnosticState([{...rows[0],extra:0}],kind,phase),/state/);
    assert.match(auditCleanupDiagnosticStateSql(kind),/^SELECT /);
  }
  const alternative=auditProjectionFixture("limit","capture");
  Object.assign(alternative[0],{staleSkipped:0,done:600,restorablePending:0,restorableExpired:100,expiredRows:600});
  assert.deepEqual(assertAuditCleanupDiagnosticState(alternative,"limit","capture"),alternative[0]);
  for(const patch of [{done:601},{staleSkipped:501},{expiredRows:99},{restorablePending:101},{restorableExpired:501},{expiredRows:599}]){
    const bad=structuredClone(alternative);Object.assign(bad[0],patch);
    assert.throws(()=>assertAuditCleanupDiagnosticState(bad,"limit","capture"),/distribution/);
  }
});


test("MIG-0610: audit fixture fingerprints detect same-count mutations and reject malformed rows", async()=>{
  let eventRows=[{id:"bench-event",title:"Bench event"}],outboxRows=[];
  const db={prepare(sql){return{all:async()=>({success:true,results:sql.includes('FROM "events"')?eventRows:sql.includes('FROM "notification_outbox"')?outboxRows:[]})}}};
  const first=await auditCleanupDiagnosticFingerprints(db);
  assert.equal(Object.keys(first).length,7);
  assert.equal(first.events.count,1);
  assert.match(first.events.sha256,/^[a-f0-9]{64}$/);
  eventRows=[{title:"Bench event",id:"bench-event"}];
  assert.deepEqual(await auditCleanupDiagnosticFingerprints(db),first);
  for(const rows of [[{id:"different",title:"Bench event"}],[{id:"bench-event",title:"changed"}]]){
    eventRows=rows;
    const changed=await auditCleanupDiagnosticFingerprints(db);
    assert.equal(changed.events.count,first.events.count);
    assert.notEqual(changed.events.sha256,first.events.sha256);
  }
  for(const rows of [
    [{id:"x",title:"a"},{id:"x",title:"a"}], [{id:"x",title:"a",extra:1}], [{id:"x",title:undefined}],
    [{id:"x",title:1.5}],[{id:"\u3042",title:"a"}],[{id:"",title:"a"}],new Array(1),
  ]){
    eventRows=rows;
    await assert.rejects(()=>auditCleanupDiagnosticFingerprints(db),/fingerprint/);
  }
  eventRows=[{id:"bench-event",title:"Bench event"}];
  const row=id=>({id,recipient_user_id:"u",type:"dm",payload_json:"{}",status:"sent",created_at:1});
  for(const ids of [["a","a"],["b","a"]]){
    outboxRows=ids.map(row);
    await assert.rejects(()=>auditCleanupDiagnosticFingerprints(db),/identity\/order/);
  }
  outboxRows=Array.from({length:40},(_,i)=>({...row("n"+String(i).padStart(2,"0")),payload_json:"x".repeat(70000)}));
  await assert.rejects(()=>auditCleanupDiagnosticFingerprints(db),/byte budget/);
  await assert.rejects(()=>auditCleanupDiagnosticFingerprints({prepare(){return{all:async()=>({success:false,results:[]})}}}),/fingerprint query/);
});

test("MIG-0610: audit cleanup pair requires matching seed and replay fingerprints, closes failed targets",async()=>{
  const kind="normal",sql=Array.from({length:9},(_,i)=>"query "+i),now=FIXED_TIME;
  const changes=[1,1,1,1,2,1,2,1],sec=Math.floor(now/1000),cap=500;
  const params=[[],[sec-14*86400,cap],[sec-30*86400,cap],[sec,cap],
    [sec,sec-15*60,cap],[sec-30*86400,cap],[sec,cap],[sec,cap],[sec-30*86400,cap]];
  const result={processed:1,failed:0,d1_changes:10,retry_count:0,external_api_calls:0,quota_stopped:false};
  const capture={kind,nowMs:now,result,trace:sql.map((query,i)=>({settlement:"serial-v1",
    request:{op:i?"run":"first",sql:query,binds:params[i].map(v=>["num",v]),args:[]},
    result:i?{success:true,meta:{changes:changes[i-1]}}:{audit_compact_after_days:30}})),
    inputs:[{kind:"now",value:now},{kind:"randomUUID",value:"00000000-0000-4000-8000-000000000609"},{kind:"now",value:now}]};
  const tables={user:null,system_settings:"settingsTotal",events:"eventsTotal",notification_outbox:"outboxTotal",
    spreadsheet_import_runs:"importsTotal",event_youtube_playlist_sync_runs:"playlistTotal",audit_logs:"auditTotal"};
  const snapshot=phase=>{
    const rows=auditProjectionFixture(kind,phase),fingerprints={};
    for(const [table,key] of Object.entries(tables)){
      const count=key===null?1:rows[0][key];
      fingerprints[table]={count,sha256:(phase==="capture"&&key!==null&&count!==auditProjectionFixture(kind,"seed")[0][key]?"b":"a").repeat(64)};
    }
    return {ok:true,rows,fingerprints};
  };
  for(const fault of [null,"seed","replay","immutable","count","missing","invalidHash","cleanup"]){
    const closed=[],opened=[];
    const createTarget=async mode=>{
      opened.push(mode);let invoked=false;
      return {auditSeed:async()=>{},auditState:async()=>{
        const state=snapshot(mode==="capture"&&invoked?"capture":"seed");
        if(fault==="seed"&&mode==="replay"&&!invoked)state.fingerprints.events.sha256="c".repeat(64);
        if(fault==="replay"&&mode==="replay"&&invoked)state.fingerprints.audit_logs.sha256="c".repeat(64);
        if(fault==="immutable"&&mode==="capture"&&invoked)state.fingerprints.events.sha256="c".repeat(64);
        if(fault==="count")state.fingerprints.events.count++;
        if(fault==="missing")delete state.fingerprints.events;
        if(fault==="invalidHash")state.fingerprints.events.sha256="x";
        return state;
      },auditRequest:async()=>{invoked=true;return {ok:true,mode,verdict:"NOT_MEASURED",value:mode==="capture"?capture:result};},
      cleanup:async()=>{closed.push(mode);if(fault==="cleanup")throw Error("cleanup failed");}};
    };
    if(fault===null){
      const receipt=await runAuditCleanupDiagnosticPair({kind,sql,createTarget});
      assert.equal(receipt.verdict,"NOT_MEASURED");assert.equal(receipt.seedFingerprintsMatch,true);
      assert.equal(receipt.replayFixtureFingerprintsUnchanged,true);
    }else await assert.rejects(()=>runAuditCleanupDiagnosticPair({kind,sql,createTarget}),/fingerprint|cleanup failed/);
    assert.deepEqual(closed,opened);
  }
});


test("MIG-0610 T00b2: generated audit cleanup HTTP routes run pinned job and fail closed", {skip:process.platform!=="linux"}, async()=>{
  const pinned=read("workers/cleanup/index.ts");
  const generated=auditCleanupDiagnosticWrapperSource(pinned,REPO,"audit-build");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"fn-bg-audit-route-"));
  const originalFetch=globalThis.fetch,originalNow=Date.now;
  try{
    const filename=path.join(dir,"worker.ts");
    fs.writeFileSync(filename,generated);
    const {default:worker}=await import(pathToFileURL(filename).href);
    const job=auditCleanupDiagnosticJobSource(pinned,REPO);
    const send=async(route,body,env={},method="POST")=>{
      const response=await worker.fetch(new Request("http://localhost"+route,
        {method,...(method==="POST"?{body}: {})}),env);
      assert.equal(response.headers.get("X-FlameNode-Bench-Build"),"audit-build");
      return response;
    };
    const diagnostic=(input,env)=>send("/__bench/audit-diagnostic",JSON.stringify(input),env);
    assert.equal(await (await send("/__bench/build",null,{},"GET")).text(),"audit-build");
    for(const route of ["/__bench/job","/__bench/scheduled","/__bench/score-diagnostic"])
      assert.equal((await send(route,"{}")).status,404);
    for(const kind of ["normal","limit","invalid"]){
      const nowMs=FIXED_TIME,changes=kind==="normal"?[1,1,1,1,2,1,2,1]:Array(8).fill(kind==="limit"?500:0);
      let calls=0;
      const provider={prepare(sql){return{
        first:async()=>{assert.equal(sql,job.sql[calls++]);return {audit_compact_after_days:kind==="invalid"?-5:30};},
        bind(...binds){return {run:async()=>{
          assert.equal(sql,job.sql[calls]);assert.ok(binds.length>=2);
          return {success:true,results:[],meta:{changes:changes[calls++-1]}};
        }};},
      };},batch(){throw Error("unexpected batch");},exec(){throw Error("unexpected exec");}};
      const cap=await diagnostic({mode:"capture",kind,nowMs},{DB:provider});
      assert.equal(cap.status,200);
      const captured=await cap.json();
      assert.equal(captured.verdict,"NOT_MEASURED");assert.equal(captured.mode,"capture");
      assert.equal(captured.value.trace.length,9);assert.equal(calls,9);
      const replayEnv={get DB(){throw Error("replay must not access native DB");}};
      const replay=await diagnostic({mode:"replay",kind,nowMs,capture:captured.value},replayEnv);
      assert.equal(replay.status,200);
      const body=await replay.json();
      assert.equal(body.verdict,"NOT_MEASURED");assert.equal(body.mode,"replay");
      assert.deepEqual(body.value,captured.value.result);
      const bad=structuredClone(captured.value);bad.trace[1].request.sql+=" ";
      for(const input of [
        {mode:"replay",kind,nowMs,capture:bad},
        {mode:"replay",kind,nowMs:nowMs+1,capture:captured.value},
        {mode:"capture",kind,nowMs,capture:captured.value},
        {mode:"unknown",kind,nowMs},
      ]) assert.equal((await diagnostic(input,replayEnv)).status,422);
      assert.equal(calls,9);
    }
    let reads=0;
    const noDb={get DB(){reads++;throw Error("unexpected provider access");}};
    for(const [route,body] of [
      ["/__bench/audit-diagnostic","x".repeat(2*1024*1024+1)],
      ["/__bench/audit-diagnostic",Uint8Array.of(0xff)],
      ["/__bench/audit-seed","invalid!"],["/__bench/audit-state","invalid!"],
    ]) {
      assert.equal((await send(route,body,noDb)).status,422);
      assert.equal(reads,0);
    }
    const sqlCalls=[];
    const seedDb={prepare(sql){return{run:async()=>({success:true}),bind(...args){return [sql,...args]}};},
      async batch(rows){sqlCalls.push(...rows);return rows.map(()=>({success:true}));}};
    assert.equal((await send("/__bench/audit-seed","normal",{DB:seedDb})).status,200);
    assert.ok(sqlCalls.some(row=>row.includes(FIXED_TIME/1000-400*86400)));
    assert.equal((await send("/__bench/audit-seed","normal",{DB:{...seedDb,batch:async()=>[]}})).status,422);
    const stateQueries=[];
    const stateDb={prepare(sql){stateQueries.push(sql);return{all:async()=>({success:true,results:
      sql.startsWith("SELECT (SELECT COUNT(*)")?auditProjectionFixture("normal","seed"):
      sql.includes('FROM "events"')?[{id:"bench-event",title:"Bench event"}]:[]})}}};
    const stateResponse=await send("/__bench/audit-state","normal",{DB:stateDb});
    assert.equal(stateResponse.status,200);
    const state=await stateResponse.json();
    assert.deepEqual(state.rows,auditProjectionFixture("normal","seed"));
    assert.equal(Object.keys(state.fingerprints).length,7);
    assert.equal(stateQueries.length,8);
    assert.equal(state.fingerprints.events.count,1);
    assert.equal(state.fingerprints.events.sha256,createHash("sha256")
      .update(JSON.stringify(["events",["id","title"],[["bench-event","Bench event"]]])).digest("hex"));
    assert.equal(Date.now,originalNow);
  }finally{globalThis.fetch=originalFetch;fs.rmSync(dir,{recursive:true,force:true});}
});

test("MIG-0610: startup and cold reload require the exact live invocation build", async () => {
  const tag = "e7bc0451-12f7-4eb8-9c23-26261f7f93d4-1";
  const foreign = "a7bc0451-12f7-4eb8-9c23-26261f7f93d4-1";
  const base = "http://127.0.0.1:8789";
  for (const [label, receipts, expected, expectedCalls] of [
    ["exact", [{ body: tag }], true, 1],
    ["stale then exact", [{ body: foreign }, { body: tag }], true, 2],
    ["old fixed build", [{ body: "b0" }, { body: "b1" }], false, 2],
    ["ping", [{ body: "ready" }, { body: "ready" }], false, 2],
    ["wrong status", [{ body: tag, status: 201 }, { body: tag, status: 503 }], false, 2],
    ["oversized", [{ body: tag + "x" }, { body: "\ufeff" + tag }], false, 2],
    ["invalid UTF8", [{ body: Uint8Array.of(0xff) }, { body: tag }], true, 2],
    ["transport then exact", [{ fail: true }, { body: tag }], true, 2],
    ["exited before receipt", [{ body: tag, exit: true }], false, 1],
    ["late exact receipt", [{ body: tag, elapsed: 100 }], false, 1],
    ["already exited", [], false, 0],
    ["deadline during retry", [{ body: "ready", elapsed: 99 }], false, 1],
  ]) {
    let calls = 0, time = 0, live = label !== "already exited", pauses = 0;
    const ok = await waitForBackgroundBuild({ base, tag, isAlive: () => live,
      timeoutMs: 100, attempts: 2, intervalMs: 10, clock: () => time,
      pause: async ms => { pauses++; time += ms; },
      fetchImpl: async (url, options) => {
        assert.equal(url, base + "/__bench/build");
        assert.equal(options.redirect, "error");
        assert.ok(options.signal instanceof AbortSignal);
        const item = receipts[calls++];
        assert.ok(item, label + " unexpected retry");
        time += item.elapsed ?? 0;
        if (item.exit) live = false;
        if (item.fail) throw Error("transport");
        return new Response(item.body, { status: item.status ?? 200 });
      },
    });
    assert.equal(ok, expected, label);
    assert.equal(calls, expectedCalls, label);
    assert.ok(pauses <= 1, label);
  }
  // A real fragmented response is admitted only when its exact bytes match.
  for (const suffix of ["", "x"]) {
    const bytes = new TextEncoder().encode(tag + suffix);
    let index = 0;
    const body = new ReadableStream({ pull(controller) {
      if (index === bytes.length) controller.close();
      else controller.enqueue(bytes.subarray(index, ++index));
    } });
    assert.equal(await waitForBackgroundBuild({ base, tag, isAlive: () => true,
      attempts: 1, fetchImpl: async () => new Response(body),
    }), suffix === "");
    assert.equal(body.locked, false);
  }
});


test("MIG-0610: ordinary HTTP receipt collection bounds actual bytes before allocation", async () => {
  const encode = value => new TextEncoder().encode(value);
  for (const value of ["", "ok", "\ufeffok", "\u901a\u77e5\u{1f600}", "e\u0301", "x".repeat(8193)]) {
    const raw = encode(value);
    for (const width of [1, 3, 8192]) {
      let offset = 0;
      const body = new ReadableStream({pull(controller) {
        if (offset === raw.length) { controller.close(); return; }
        const chunk = raw.subarray(offset, offset + width);
        offset += chunk.length;
        controller.enqueue(chunk);
        controller.enqueue(new Uint8Array(0));
      }});
      const bytes = await readBackgroundResponseBytes({body}, raw.length);
      assert.deepEqual(bytes, raw);
      assert.deepEqual(decodeBackgroundResponseBody(bytes), {bytes:raw.length,responseText:value});
      assert.equal(body.locked,false);
    }
  }
  const cap = 2 * 1024 * 1024;
  const exact = new Uint8Array(cap).fill(97);
  assert.deepEqual(await readBackgroundResponseBytes(new Response(exact)),exact);
  await assert.rejects(readBackgroundResponseBytes(new Response(new Uint8Array(cap+1))), /background response budget exceeded/);
  for (const cleanup of ["reject","stall"]) {
    for (const invalid of [new Uint8Array(5), "nonbyte"]) {
      let cancelled = 0, timer;
      const body = new ReadableStream({
        start(controller) { controller.enqueue(invalid); },
        cancel() {
          cancelled++;
          if (cleanup === "reject") return Promise.reject(Error("cleanup failed"));
          return new Promise(()=>{});
        },
      });
      try {
        await assert.rejects(Promise.race([
          readBackgroundResponseBytes({body},4),
          new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("cleanup stalled")),1000);}),
        ]), /background response budget exceeded or non-byte chunk/);
      } finally { clearTimeout(timer); }
      assert.equal(cancelled,1);
      assert.equal(body.locked,false);
    }
  }
  const invalidUtf8 = new Response(Uint8Array.of(0xf0,0x9f,0x98));
  const bytes = await readBackgroundResponseBytes(invalidUtf8,3);
  assert.throws(()=>decodeBackgroundResponseBody(bytes),TypeError);
  assert.equal(invalidUtf8.body.locked,false);
  for (const bad of [-1,Infinity,1.5,cap+1,"1"])
    await assert.rejects(readBackgroundResponseBytes(new Response(""),bad), /invalid background response budget/);
  assert.deepEqual(await readBackgroundResponseBytes(new Response(null),0),new Uint8Array(0));
});

test("MIG-0610: ordinary byte stream requires explicit EOF and bounded fragment count", async () => {
  const exercise = (next, cleanup = {}) => {
    const stats = { reads: 0, cancels: 0, releases: 0 };
    const body = { getReader() { return {
      async read() { stats.reads++; return next(stats.reads); },
      cancel() { stats.cancels++; if (cleanup.cancel) throw Error("cancel failure"); return new Promise(() => {}); },
      releaseLock() { stats.releases++; if (cleanup.release) throw Error("release failure"); },
    }; } };
    return { body, stats };
  };
  for (const count of [65_536, 65_537]) {
    const { body, stats } = exercise(n => n <= count
      ? { done: false, value: new Uint8Array(0) } : { done: true });
    if (count === 65_536) assert.deepEqual(await readBackgroundResponseBytes({ body }, 0), new Uint8Array(0));
    else await assert.rejects(readBackgroundResponseBytes({ body }, 0), /chunk limit exceeded/);
    assert.equal(stats.reads, 65_537);
    assert.equal(stats.cancels, count === 65_536 ? 0 : 1);
    assert.equal(stats.releases, 1);
  }
  for (const invalid of [null, [], {}, { done: 1 }, { done: "true" }, { done: true, value: new Uint8Array(0) }, { done: false }]) {
    for (const cleanup of [{}, { cancel: true, release: true }]) {
      const { body, stats } = exercise(() => invalid, cleanup);
      await assert.rejects(readBackgroundResponseBytes({ body }), /invalid background response stream receipt|non-byte chunk/);
      assert.deepEqual(stats, { reads: 1, cancels: 1, releases: 1 });
    }
  }
  for (const body of [undefined, {}, false]) {
    await assert.rejects(readBackgroundResponseBytes({ body }), /invalid background response body/);
  }
  const failed = exercise(() => { throw Error("original transport failure"); }, { cancel: true, release: true });
  await assert.rejects(readBackgroundResponseBytes({ body: failed.body }), /original transport failure/);
  assert.deepEqual(failed.stats, { reads: 1, cancels: 1, releases: 1 });
  const completed = exercise(() => ({ done: true }), { release: true });
  await assert.rejects(readBackgroundResponseBytes({ body: completed.body }), /release failure/);
  assert.deepEqual(completed.stats, { reads: 1, cancels: 0, releases: 1 });
});

test("MIG-0610: ordinary background seed and measured responses require the live build tag", async () => {
  const tag = "invocation-1", base = "http://127.0.0.1:8789";
  for (const route of ["/__bench/noop", "/__bench/seed", "/__bench/scheduled?cron=15%20*%20*%20*%20*", "/__bench/job?job=score-recalc"]) {
    for (const mode of ["exact", "exact-error", "missing", "foreign", "old", "combined",
      "redirected", "redirect-error", "exited-before", "exited-headers", "exited-body", "body-error"]) {
      let calls = 0, drains = 0, cancels = 0, readerCancels = 0, releases = 0, live = mode !== "exited-before";
      const fetchImpl = async (url, options) => {
        calls++;
        assert.equal(url, base + route);
        assert.equal(options.redirect, "error");
        assert.equal(options.method, "POST");
        assert.equal(options.body, "{}");
        assert.ok(options.signal instanceof AbortSignal);
        if (mode === "redirect-error") throw new Error("redirect blocked");
        if (mode === "exited-headers") live = false;
        const value = mode === "missing" ? null : mode === "foreign" ? "foreign-1" :
          mode === "old" ? "invocation-0" : mode === "combined" ? tag + ", " + tag : tag;
        return {
          status: mode === "exact-error" ? 503 : 200,
          redirected: mode === "redirected",
          headers: { has(name) { assert.equal(name, "content-range"); return false; },
            get(name) { assert.equal(name, "X-FlameNode-Bench-Build"); return value; } },
          body: {
            cancel() { cancels++; return new Promise(() => {}); },
            getReader() {
              drains++;
              let first = true;
              return {
                async read() {
                  if (mode === "body-error") throw new Error("body failure");
                  if (!first) return { done: true };
                  first = false;
                  if (mode === "exited-body") live = false;
                  return { done: false, value: new Uint8Array([111, 107]) };
                },
                cancel() { readerCancels++; return new Promise(() => {}); },
                releaseLock() { releases++; },
              };
            },
          },
        };
      };
      const read = readBackgroundBuildResponse({url: base + route, tag, isAlive: () => live, body: "{}", fetchImpl});
      if (mode === "exact" || mode === "exact-error") {
        const result = await read;
        assert.equal(result.status, mode === "exact-error" ? 503 : 200);
        assert.deepEqual([...new Uint8Array(result.body)], [111, 107]);
      } else await assert.rejects(read, /target exited|build mismatch|redirect blocked|body failure/);
      assert.equal(calls, mode === "exited-before" ? 0 : 1);
      assert.equal(drains, ["exact", "exact-error", "exited-body", "body-error"].includes(mode) ? 1 : 0);
      assert.equal(cancels, ["missing", "foreign", "old", "combined", "redirected", "exited-headers"].includes(mode) ? 1 : 0);
      assert.equal(readerCancels, mode === "body-error" ? 1 : 0);
      assert.equal(releases, drains);
    }
  }
});

test("MIG-0610: readiness, ordinary and diagnostic receipts reject partial or ambiguous HTTP metadata", async () => {
  const tag = "invocation-1", base = "http://127.0.0.1:8789";
  const validHeaders = {has(name) {assert.equal(name,"content-range");return false;},
    get(name) {assert.equal(name,"X-FlameNode-Bench-Build");return tag;}};
  for (const mode of ["readiness","ordinary","diagnostic"]) {
    for (const [patch, valid] of [
      [{},true],
      [{status:503,ok:false},mode==="ordinary"],
      [{status:206},false],
      [{redirected:true},false],
      [{redirected:undefined},false],
      [{headers:undefined},false],
      [{headers:{...validHeaders,has:undefined}},false],
      [{headers:{...validHeaders,has:()=>true}},false],
      [{headers:{...validHeaders,has:()=>null}},false],
      [{headers:{...validHeaders,has(){throw Error("private header detail");}}},false],
    ]) {
      for (const cleanup of ["resolve","reject","throw","pending"]) {
        let calls=0,drains=0,reads=0,cancels=0,releases=0;
        const value = mode==="readiness" ? tag : mode==="ordinary" ? "ok" : '{"ok":true}';
        const fetchImpl=async()=>{
          calls++;
          return {status:200,ok:true,redirected:false,headers:validHeaders,
            body:{
              cancel(){
                cancels++;
                if(cleanup==="throw")throw Error("private cleanup detail");
                if(cleanup==="reject")return Promise.reject(Error("private cleanup detail"));
                if(cleanup==="pending")return new Promise(()=>{});
                return Promise.resolve();
              },
              getReader(){
                drains++;
                return {async read(){
                  if(++reads===1)return {done:false,value:Uint8Array.from(value,c=>c.charCodeAt(0))};
                  return {done:true};
                },releaseLock(){releases++;}};
              },
            },...patch};
        };
        if(mode==="readiness"){
          assert.equal(await waitForBackgroundBuild({base,tag,isAlive:()=>true,attempts:1,fetchImpl}),valid);
        }else{
          const read=(mode==="ordinary"?readBackgroundBuildResponse:readBackgroundDiagnosticResponse)({
            url:base+"/__bench/job",tag,isAlive:()=>true,body:"{}",fetchImpl});
          if(valid){
            const result=await read;
            if(mode==="ordinary"){
              assert.equal(result.status,patch.status??200);
              assert.deepEqual([...result.body],[111,107]);
            }else assert.deepEqual(result,{ok:true});
          }else await assert.rejects(read,/local (benchmark|diagnostic) response build/);
        }
        assert.equal(calls,1);
        assert.equal(drains,valid?1:0);
        assert.equal(reads,valid?2:0);
        assert.equal(releases,valid?1:0);
        assert.equal(cancels,valid?0:1);
      }
    }
  }
});

test("MIG-0610: generated ordinary wrapper stamps both success and error receipts", async () => {
  for (const tag of ["invocation-0", "invocation-1"]) {
    const w = await loadWrapper("export default { async scheduled() {}, async queue() {} };", tag);
    try {
      for (const [path, body, status] of [
        ["/__bench/build", "{}", 200], ["/__bench/noop", "{}", 200],
        ["/__bench/seed", "{}", 200], ["/__bench/seed", "{", 500],
        ["/__bench/d1?n=99", "{}", 400], ["/__bench/job?job=missing", "{}", 404],
        ["/__bench/scheduled", "{}", 200], ["/__bench/queue", '{"count":11}', 400],
      ]) {
        const r = await w.call({path, body});
        assert.equal(r.status, status, path);
        assert.equal(r.buildTag, tag, path);
        if (path === "/__bench/build") assert.equal(r.text, tag);
      }
    } finally { w.restore(); }
  }
});

test("MIG-0610: local page-render recovery executes version-pending SELECT and exact bounded doorbells", async () => {
  const job = jobById("page-render-recovery");
  // Import the real stage; do not replace the worker's recovery function
  // with a synthetic success result. No real Queue binding is supplied.
  const worker = await import("../workers/fast-jobs/index.ts");
  const execute = new Function("return (" + job.run + ")")();
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec('CREATE TABLE "user" (id TEXT PRIMARY KEY, name TEXT, discord_id TEXT, is_notification_enabled INTEGER)');
    sqlite.exec(read("migrations/0066_public_page_renders.sql"));
    let reads = 0;
    const DB = { prepare(query) {
      assert.match(query, /request_version > rendered_version/i);
      assert.match(query, /ORDER BY requested_at ASC LIMIT \?/i);
      return { bind(...args) {
        assert.deepEqual(args, [5]);
        return { async all() { reads++; return { results: sqlite.prepare(query).all(...args) }; } };
      }};
    }};
    const seed = kind => {
      const spec = job.seed(kind);
      assert.ok(spec.clearTables.includes("public_page_renders"));
      sqlite.exec('DELETE FROM public_page_renders; DELETE FROM "user"');
      for (const [query,...args] of spec.sql) sqlite.prepare(query).run(...args);
    };
    for (const [kind,count] of [["invalid",0],["normal",1],["limit",5]]) {
      seed(kind);
      const before = sqlite.prepare("SELECT * FROM public_page_renders ORDER BY requested_at").all();
      reads = 0;
      const result = await execute({ DB }, {}, kind, async rel => {
        assert.equal(rel, "workers/fast-jobs/index.ts");
        return worker;
      });
      assert.equal(reads,1);
      assert.equal(result.processed,count);
      assert.equal(job.check(kind,result),true);
      assert.deepEqual(sqlite.prepare("SELECT * FROM public_page_renders ORDER BY requested_at").all(),before);
      const strictDb={
        prepare(query){return {bind(...args){return {async all(){
          reads++;
          // node:sqlite returns null-prototype rows; the D1 adapter contract is ordinary records.
          const rows = sqlite.prepare(query).all(...args);
          return {success:true,results:rows.map(row => ({...row})),meta:{changes:0}};
        }}}}},
        batch(){throw Error("unexpected recovery batch");},exec(){throw Error("unexpected recovery exec");},
      };
      reads=0;
      const capture=await captureStrictPageRenderRecoveryDiagnostic({db:strictDb,kind,invoke:worker.runPageRenderRecoveryStage});
      assert.equal(capture.verdict,"NOT_MEASURED");
      assert.equal(reads,1);
      assert.deepEqual(sqlite.prepare("SELECT * FROM public_page_renders ORDER BY requested_at").all(),before);
      const replay=await replayStrictPageRenderRecoveryDiagnostic({capture,kind,invoke:worker.runPageRenderRecoveryStage});
      assert.equal(replay.verdict,"NOT_MEASURED");
      assert.equal(reads,1);
      assert.deepEqual(replay.doorbells,result.doorbells);
      assert.deepEqual(sqlite.prepare("SELECT * FROM public_page_renders ORDER BY requested_at").all(),before);
      const response = d1 => JSON.stringify({ok:true,outbound:0,d1,d1CountSemantics:BACKGROUND_D1_COUNT_SEMANTICS,result});
      assert.equal(validateJobSample(job,kind,200,response(1)),true);
      for (const bad of [0,2,null,"1"]) assert.equal(validateJobSample(job,kind,200,response(bad)),false);
      assert.equal(job.check(kind,{...result,doorbells:[...result.doorbells,{type:"render-page",kind:"video",id:"pr-complete"}]}),false);
      if (count) {
        assert.equal(job.check(kind,{...result,doorbells:result.doorbells.slice(1)}),false);
        assert.equal(job.check(kind,{...result,doorbells:result.doorbells.map((v,i)=>i===0?{...v,id:"wrong"}:v)}),false);
      }
    }
    // Exactly five pending rows exercises the cap boundary independently of
    // the six-row overflow fixture used for the measured limit case.
    sqlite.exec("DELETE FROM public_page_renders WHERE entity_id='pr-bench-6'");
    reads=0;
    assert.equal(job.check("limit",await execute({ DB },{}, "limit", async()=>worker)),true);
    assert.equal(reads,1);
    reads=0;
    assert.deepEqual(await worker.runPageRenderRecoveryStage({DB}),{skipped:1});
    assert.equal(reads,0);
  } finally {sqlite.close();}
});

test("MIG-0610: persisted optional D1 minima and sample flags cannot contradict measured receipts", () => {
  const kinds = ["normal", "limit", "invalid", "cold"];
  const check = (report, expected) => {
    const persisted = JSON.parse(JSON.stringify(report));
    assert.equal(backgroundCampaignReceipt(persisted), expected);
    assert.equal(emitBackgroundReport(persisted, { only: persisted.campaign.only }, () => {}, () => {}),
      expected === "PARTIAL" ? 0 : 2);
    const md = renderMarkdown(persisted);
    assert.ok(md.includes("**" + (expected === "PARTIAL" ? "PASS" : "INVALID") + "**"));
    if (expected === "INVALID") assert.ok(!md.includes("**PASS**"));
  };
  for (const id of ["score-recalc", "page-render-recovery"]) {
    for (const kind of kinds) {
      const make = fields => {
        const report = campaignFixture([id]);
        Object.assign(report.jobs[0].summary.kinds[kind], fields);
        return report;
      };
      // A legacy omitted flag remains compatible; an explicit flag must be
      // the boolean true because this receipt already claims enough samples.
      for (const meetsMinSamples of [null, 0, 1, "true", "false", [], {}, false]) {
        check(make({ meetsMinSamples }), "INVALID");
      }
      check(make({ meetsMinSamples: true }), "PARTIAL");
      check(make({ meetsMinSamples: undefined }), "PARTIAL");
      // Non-exact jobs may omit the minimum, but if they supply it the
      // count must be a nonnegative integer no larger than the maximum.
      for (const minD1Statements of [null, -1, 0.5, "1", 2, Number.MAX_SAFE_INTEGER + 1]) {
        check(make({ minD1Statements }), "INVALID");
      }
      check(make({ minD1Statements: 1 }), "PARTIAL");
      if (id === "score-recalc") {
        check(make({ minD1Statements: 0 }), "PARTIAL");
        check(make({ minD1Statements: undefined }), "PARTIAL");
      } else {
        check(make({ minD1Statements: 0 }), "INVALID");
      }
    }
  }
});

test("MIG-0610: persisted exact D1-count jobs require matching minima and maxima in every kind", async () => {
  const id = "page-render-recovery", only = [id];
  const kinds = ["normal", "limit", "invalid", "cold"];
  const check = (report, expected, rowVerdict) => {
    const persisted = JSON.parse(JSON.stringify(report));
    assert.equal(backgroundCampaignReceipt(persisted), expected);
    assert.equal(emitBackgroundReport(persisted, { only: persisted.campaign.only }, () => {}, () => {}),
      expected === "FULL" || expected === "PARTIAL" ? 0 : 2);
    const line = renderMarkdown(persisted).split("\n").find(line =>
      line.startsWith("| `" + id + "` | fast |"));
    assert.ok(line?.includes("**" + rowVerdict + "**"), line);
  };
  for (const scope of [only, null]) {
    check(campaignFixture(scope), scope ? "PARTIAL" : "FULL", "PASS");
    for (const kind of kinds) {
      for (const [field, value] of [
        ["maxD1Statements", 0], ["maxD1Statements", 2],
        ["minD1Statements", 0], ["minD1Statements", 2],
        ["minD1Statements", null], ["minD1Statements", "1"],
        ["minD1Statements", -1], ["minD1Statements", 1.5],
      ]) {
        const report = campaignFixture(scope);
        report.jobs.find(row => row.id === id).summary.kinds[kind][field] = value;
        check(report, "INVALID", "INVALID");
      }
      const historical = campaignFixture(scope);
      delete historical.jobs.find(row => row.id === id).summary.kinds[kind].minD1Statements;
      check(historical, "INVALID", "NOT_MEASURED");
    }
  }

  const options = { only, warmup: 10, samples: 50, coldSamples: 50 };
  const run = async (faultKind = null, value = 1, stage = "measured") => {
    let calls = 0, reloads = 0, seeds = 0;
    const results = [];
    await measureJobs({
      async seed() { seeds++; },
      async reload() { reloads++; },
      async run(spec) {
        const input = /kind=([^&]+)/.exec(spec.path)[1];
        const kind = calls >= 180 ? "cold" : input;
        const inKind = kind === "cold" ? calls - 180 : calls % 60;
        calls++;
        const n = input === "invalid" ? 0 : input === "limit" ? 5 : 1;
        const d1 = kind === faultKind && inKind === (stage === "warmup" || kind === "cold" ? 0 : options.warmup)
          ? value : 1;
        const result = { processed: n, skipped: n === 0 ? 1 : 0,
          doorbells: Array.from({ length: n }, (_, i) => ({
            type: "render-page", kind: ["video", "user", "event"][i % 3], id: "pr-bench-" + (i + 1),
          })) };
        const responseText = JSON.stringify({ ok: true, outbound: 0, d1, d1CountSemantics: BACKGROUND_D1_COUNT_SEMANTICS, result });
        return { status: 200, responseText, bytes: Buffer.byteLength(responseText, "utf8"), cpuMs: 1, resolutionMs: 0.1 };
      },
    }, { id: "fast" }, options, 0.1, 0.1, results);
    assert.deepEqual([calls, seeds, reloads, results.length], [230, 230, 50, 1]);
    const report = campaignFixture(only);
    report.jobs = results;
    return report;
  };
  check(await run(), "PARTIAL", "PASS");
  for (const kind of kinds) {
    for (const value of [0, 2, null, "1"]) {
      const report = await run(kind, value);
      const row = report.jobs[0], receipt = row.summary.kinds[kind];
      assert.equal(row.validMeasure, false);
      assert.equal(receipt.minD1Statements, value === 0 ? 0 : value === 2 ? 1 : null);
      assert.equal(receipt.maxD1Statements, value === 2 ? 2 : 1);
      assert.equal(receipt.unexpectedStatus, 1);
      check(report, "INVALID", "INVALID");
    }
  }
  const warmup = await run("normal", 0, "warmup");
  assert.equal(warmup.jobs[0].summary.kinds.normal.minD1Statements, 1);
  assert.equal(warmup.jobs[0].firstInvalidSample.stage, "warmup");
  check(warmup, "INVALID", "INVALID");
});


test("MIG-0610: named-job campaign receipts require the exact fixture input cap", () => {
  const check = (report, id, campaign, verdict) => {
    const persisted = JSON.parse(JSON.stringify(report));
    assert.equal(backgroundCampaignReceipt(persisted), campaign);
    assert.equal(emitBackgroundReport(persisted, { only: persisted.campaign.only }, () => {}, () => {}),
      campaign === "FULL" || campaign === "PARTIAL" ? 0 : 2);
    const line = renderMarkdown(persisted).split("\n").find(line =>
      line.startsWith("| `" + id + "` | " + persisted.jobs.find(row => row.id === id).worker + " |"));
    assert.ok(line?.includes("**" + verdict + "**"), line);
    if (verdict !== "PASS") assert.ok(line.endsWith(" | - |"), "unverified cap recommendation");
  };
  for (const job of JOBS.filter(j => !j.golden)) {
    const only = [job.id];
    check(campaignFixture(only), job.id, "PARTIAL", "PASS");
    for (const value of [0, job.limit + 1, String(job.limit), null, -1, 1.5]) {
      const report = campaignFixture(only);
      report.jobs[0].limitItems = value;
      check(report, job.id, "INVALID", "INVALID");
    }
    const missing = campaignFixture(only);
    delete missing.jobs[0].limitItems;
    check(missing, job.id, "INVALID", "NOT_MEASURED");
  }
});

test("MIG-0610: idle scheduled trigger receipts cannot claim a named-job input cap", () => {
  const report = campaignFixture();
  assert.equal(backgroundCampaignReceipt(report), "FULL");
  const trigger = report.triggers[0];
  trigger.limitItems = 100;
  assert.equal(backgroundCampaignReceipt(report), "INVALID");
  assert.equal(emitBackgroundReport(report, { only: null }, () => {}, () => {}), 2);
  const line = renderMarkdown(report).split("\n").find(line =>
    line.startsWith("| `" + trigger.id + "` | " + trigger.worker + " |"));
  assert.ok(line?.includes("**INVALID**"), line);
});


test("MIG-0610: persisted campaign requires completed standard warmup receipts for every worker and kind", () => {
  for (const only of JOBS.filter(j => !j.golden).map(j => [j.id])) {
    const check = (report, expected, rowVerdict) => {
      const persisted = JSON.parse(JSON.stringify(report));
      assert.equal(backgroundCampaignReceipt(persisted), expected);
      assert.equal(emitBackgroundReport(persisted, {only}, () => {}, () => {}),
        expected === "PARTIAL" ? 0 : 2);
      if (rowVerdict) {
        const line = renderMarkdown(persisted).split("\n").find(line => line.startsWith("| " + "\x60" + only[0] + "\x60 | " + report.jobs[0].worker + " |"));
        assert.ok(line?.includes("**"+rowVerdict+"**"), line);
        if (rowVerdict !== "PASS") assert.ok(line.endsWith(" | - |"), line);
      }
    };
    check(campaignFixture(only),"PARTIAL","PASS");
    const legacy = campaignFixture(only); delete legacy.warmupDiscarded;
    delete legacy.jobs[0].warmupCounts; delete legacy.baselineReceipts[0].warmupDiscarded;
    check(legacy,"LEGACY","NOT_MEASURED");
    for (const n of [0,1,9,501,10.5,"10",null]) {
      const report = campaignFixture(only);
      report.warmupDiscarded = n; report.baselineReceipts[0].warmupDiscarded = n;
      report.jobs[0].warmupCounts = {normal:n,limit:n,invalid:n};
      check(report,"INVALID","INVALID");
    }
    for (const counts of [null,[],{}, {normal:10,limit:10}, {normal:9,limit:10,invalid:10},
      {normal:10,limit:11,invalid:10},{normal:10,limit:10,invalid:"10"},
      {normal:10,limit:10,invalid:10,cold:10}]) {
      const report=campaignFixture(only); report.jobs[0].warmupCounts=counts;
      check(report,"INVALID","INVALID");
    }
    const missing=campaignFixture(only);delete missing.jobs[0].warmupCounts;
    check(missing,"INVALID","NOT_MEASURED");
    for (const n of [undefined,0,9,11,"10",null]) {
      const report=campaignFixture(only); report.baselineReceipts[0].warmupDiscarded=n;
      check(report,"INVALID");
    }
    for (const n of [11,500]) {
      const report=campaignFixture(only);report.warmupDiscarded=n;
      report.baselineReceipts[0].warmupDiscarded=n;
      report.jobs[0].warmupCounts={normal:n,limit:n,invalid:n};
      for(const row of report.calibrationReceipts) row.warmupDiscarded=n;
      check(report,"PARTIAL","PASS");
    }
  }
});

test("MIG-0610: idle scheduled rows also retain actual validated warmups", async () => {
  const opts = {warmup:10,samples:50,coldSamples:50};
  for(const bad of [null,0,60,120]){
    const rows=[];let calls=0,reloads=0;
    const worker=WORKERS[0];
    const target={async reload(){reloads++;},async run(){
      const ok=calls++!==bad;
      const responseText=JSON.stringify({ok,outbound:0,d1:1,d1CountSemantics:BACKGROUND_D1_COUNT_SEMANTICS});
      return {status:200,responseText,bytes:Buffer.byteLength(responseText,"utf8"),cpuMs:1,resolutionMs:0.1};
    }};
    await measureScheduledTriggers(target,worker,plan(),opts,0.1,0.1,rows);
    assert.deepEqual([calls,reloads,rows.length],[230,50,1]);
    const expected={normal:10,limit:10,invalid:10};
    if(bad!==null)expected[["normal","limit","invalid"][bad/60]]=9;
    assert.deepEqual(rows[0].warmupCounts,expected);
    assert.equal(rows[0].validMeasure,bad===null);
    const report=campaignFixture();
    report.triggers=report.triggers.map(row=>row.worker===worker.id?rows[0]:row);
    assert.equal(backgroundCampaignReceipt(report),bad===null?"FULL":"INVALID");
  }
});


test("MIG-0610: persisted D1 calibration must reconcile every worker and both measured workloads", () => {
  const check=(r,expected)=>{
    const persisted=JSON.parse(JSON.stringify(r));
    assert.equal(backgroundCampaignReceipt(persisted),expected);
    assert.equal(emitBackgroundReport(persisted,{only:persisted.campaign.only},()=>{},()=>{}),
      ["FULL","PARTIAL"].includes(expected)?0:2);
    const md=renderMarkdown(persisted);
    assert.equal(md.includes("Local D1 simulator calibration:"),["FULL","PARTIAL"].includes(expected));
    assert.equal(md.includes("**PASS**"),["FULL","PARTIAL"].includes(expected));
  };
  for(const scope of [null,["score-recalc"],["cache-cleanup"],["score-recalc","cache-cleanup"]]){
    const valid=scope===null?"FULL":"PARTIAL";
    check(campaignFixture(scope),valid);
    const legacy=campaignFixture(scope);delete legacy.calibrationReceipts;
    check(legacy,"LEGACY");
    const faults=[
      r=>r.calibrationReceipts=null,r=>r.calibrationReceipts={},r=>r.calibrationReceipts=[],
      r=>r.calibrationReceipts.pop(),r=>r.calibrationReceipts.push(r.calibrationReceipts[0]),
      r=>r.calibrationReceipts[1]=r.calibrationReceipts[0],
      r=>r.calibrationReceipts[0].worker="unknown",r=>r.calibrationReceipts[0].n=2,
      r=>r.calibrationReceipts[0].n="1",r=>r.calibrationReceipts[0].route="other",
      r=>r.calibrationReceipts[0].warmupDiscarded=9,r=>delete r.calibrationReceipts[0].warmupDiscarded,
      r=>r.calibrationReceipts[0].samples=null,r=>r.calibrationReceipts[0].samples.pop(),
      r=>r.calibrationReceipts[0].samples.push(r.calibrationReceipts[0].samples[0]),
      r=>delete r.calibrationReceipts[0].samples[0],
      r=>r.calibrationReceipts[0].samples[0]=null,
      r=>r.calibrationReceipts[0].samples[0].status=503,
      r=>r.calibrationReceipts[0].samples[0].responseText="no",
      r=>r.calibrationReceipts[0].samples[0].bytes=3,
      r=>r.calibrationReceipts[0].samples[0].cpuMs=-1,
      r=>r.calibrationReceipts[0].samples[0].resolutionMs=0.01,
      r=>r.calibrationReceipts[0].samples[0].cpuMs=99,
      r=>delete r.calibration,r=>r.calibration=null,r=>r.calibration.pop(),
      r=>r.calibration[1]=r.calibration[0],r=>r.calibration[0].worker="unknown",
      r=>r.calibration[0].n=2,r=>r.calibration[0].route="other",
      r=>r.calibration[0].p50=0,r=>r.calibration[0].max=0,
    ];
    for(const mutate of faults){const r=campaignFixture(scope);mutate(r);check(r,"INVALID");}
    const reordered=campaignFixture(scope);reordered.calibration.reverse();reordered.calibrationReceipts.reverse();
    check(reordered,valid);
  }
  const samples=Array.from({length:30},(_,i)=>({status:200,responseText:"ok",bytes:2,
    cpuMs:i/1000,resolutionMs:0.1,privateField:"not exported"}));
  const captured=captureBackgroundCalibration("sync",1,samples,10);
  assert.deepEqual(captured.summary,{worker:"sync",route:"d1-trivial-reads",n:1,p50:0.014,max:0.029});
  samples[0].cpuMs=999;samples[29].status=503;
  assert.equal(captured.receipt.samples[0].cpuMs,0);
  assert.equal(captured.receipt.samples[29].status,200);
  assert.equal(Object.hasOwn(captured.receipt.samples[0],"privateField"),false);
});


test("MIG-0610: offline rendering cannot promote an ineligible scoped campaign or recommend its cap", () => {
  const verify = (report, expected, eligible) => {
    const persisted = JSON.parse(JSON.stringify(report));
    const logs = [];
    const before = JSON.stringify(persisted);
    assert.equal(backgroundCampaignReceipt(persisted), expected);
    assert.equal(emitBackgroundMarkdown(persisted, value => logs.push(value)), eligible ? 0 : 2);
    assert.equal(logs.length, 1);
    assert.equal(logs[0], renderMarkdown(persisted));
    assert.equal(JSON.stringify(persisted), before);
    assert.ok(logs[0].startsWith("Campaign receipt: " + expected + " "));
    if (!eligible) {
      assert.ok(!logs[0].includes("**PASS**"));
      assert.ok(!logs[0].includes("Local D1 simulator calibration:"));
    }
    return logs[0];
  };
  for (const scope of [null, ["score-recalc"], ["score-recalc", "cache-cleanup"]]) {
    const complete = scope === null ? "FULL" : "PARTIAL";
    assert.ok(verify(campaignFixture(scope), complete, true).includes("**PASS**"));
    for (const [mutate, expected] of [
      [r => { delete r.baselineReceipts; }, "LEGACY"],
      [r => { delete r.d1CountSemantics; }, "LEGACY"],
      [r => { delete r.warmupDiscarded; }, "LEGACY"],
      [r => { delete r.calibrationReceipts; }, "LEGACY"],
      [r => { r.baselineReceipts[0].samples[0].cpuMs = 5; }, "INVALID"],
      [r => { r.baselineReceipts[0].samples[0].resolutionMs = 1; }, "INVALID"],
      [r => { r.baselineReceipts[0].warmupDiscarded = 9; }, "INVALID"],
      [r => { r.jobs[0].worker = "foreign"; }, "INVALID"],
      [r => { r.jobs.push(r.jobs[0]); }, "INVALID"],
      [r => { r.campaign.only = ["unknown"]; }, "INVALID"],
      [r => { r.g18 = {deterministic:true,matchesBaseline:true}; }, "INVALID"],
      [r => { r.jobs = "not an array"; }, "INVALID"],
      [r => { r.jobs[0] = null; }, "INVALID"],
    ]) {
      const report = campaignFixture(scope);
      mutate(report);
      verify(report, expected, false);
    }
    // Preserve an adverse diagnostic but never recommend changing a
    // production job's cap from a campaign lacking same-run evidence.
    const slow = campaignFixture(scope);
    const row = slow.jobs[0];
    row.summary.kinds.limit.max = 20;
    row.summary.overallMax = 20;
    row.summary.verdict = "FAIL";
    const prefix = "| `" + row.id + "` | " + row.worker + " |";
    assert.ok(verify(slow, complete, true).split("\n").find(l => l.startsWith(prefix)).endsWith(" | 7 |"));
    delete slow.baselineReceipts;
    const line = verify(slow, "LEGACY", false).split("\n").find(l => l.startsWith(prefix));
    assert.ok(line.includes("**FAIL**"));
    assert.ok(line.endsWith(" | - |"));
  }
  for (const invalid of [null, [], 7, "report"]) verify(invalid, "INVALID", false);
  const historical = campaignFixture(["score-recalc"]);
  delete historical.campaign;
  const logs = [];
  assert.equal(emitBackgroundMarkdown(historical, value => logs.push(value)), 0);
  assert.ok(logs[0].startsWith("Campaign receipt: LEGACY "));
  assert.ok(logs[0].includes("diagnostic, not acceptance"));
});


test("MIG-0610 T00b2: restricted replay diagnostic responses require the live invocation tag before bounded decode", async () => {
  const tag="diagnostic-1",base="http://127.0.0.1:8789";
  for(const route of ["/__bench/score-seed","/__bench/score-state","/__bench/score-diagnostic",
    "/__bench/audit-seed","/__bench/audit-state","/__bench/audit-diagnostic"]){
    for(const mode of ["exact","foreign","missing","combined","redirected","redirect-error",
      "accepted-201","partial-206","error-422","ok-false","exited-before","exited-headers",
      "exited-body","invalid-json","invalid-value","body-error","oversize"]){
      let live=mode!=="exited-before",calls=0,reads=0,cancels=0,releases=0;
      const fetchImpl=async(url,options)=>{
        calls++;
        assert.equal(url,base+route);
        assert.equal(options.method,"POST");
        assert.equal(options.redirect,"error");
        assert.equal(options.body,"{}");
        assert.equal(options.headers["content-type"],"application/json");
        assert.ok(options.signal instanceof AbortSignal);
        if(mode==="redirect-error")throw Error("redirect blocked");
        if(mode==="exited-headers")live=false;
        const status=mode==="accepted-201"?201:mode==="partial-206"?206:mode==="error-422"?422:200;
        const build=mode==="foreign"?"diagnostic-0":mode==="missing"?null:mode==="combined"?tag+", "+tag:tag;
        const value=mode==="invalid-json"?"{":mode==="invalid-value"?'{"ok":false}':'{"ok":true,"value":17}';
        return {status,ok:status<300&&mode!=="ok-false",redirected:mode==="redirected",
          headers:{has(name){assert.equal(name,"content-range");return false;},
            get(name){assert.equal(name,"X-FlameNode-Bench-Build");return build;}},
          body:{
            cancel(){cancels++;return new Promise(()=>{});},
            getReader(){
              return {
                async read(){
                  if(mode==="body-error")throw Error("body failure");
                  if(mode==="exited-body")live=false;
                  reads++;
                  if(reads>1)return {done:true};
                  return {done:false,value:mode==="oversize"?new Uint8Array(2*1024*1024+1):
                    Uint8Array.from(value,c=>c.charCodeAt(0))};
                },
                cancel(){cancels++;return Promise.resolve();},
                releaseLock(){releases++;},
              };
            },
          },
        };
      };
      const pending=readBackgroundDiagnosticResponse({url:base+route,tag,isAlive:()=>live,body:"{}",fetchImpl});
      const readable=["exact","exited-body","invalid-json","invalid-value","body-error","oversize"].includes(mode);
      if(mode==="exact")assert.deepEqual(await pending,{ok:true,value:17});
      else await assert.rejects(pending,/target exited|build\/status mismatch|redirect blocked|body failure|wire budget exceeded|JSON|response failed|Unexpected|Expected property/);
      assert.equal(calls,mode==="exited-before"?0:1,mode);
      assert.equal(reads,readable&&mode!=="body-error"?(mode==="oversize"?1:2):0,mode);
      assert.equal(releases,readable?1:0,mode);
      assert.equal(cancels,["foreign","missing","combined","redirected","accepted-201","partial-206",
        "error-422","ok-false","exited-headers","body-error","oversize"].includes(mode)?1:0,mode);
    }
  }
});


test("MIG-0610 T00b2: D1 request replay rejects JSON-equivalent but structurally different receipts", async () => {
  const sql="SELECT ?",write="UPDATE q SET n = ?",exec="PRAGMA foreign_keys=ON";
  const cases=[
    {request:{op:"first",sql,binds:[["num",0]],args:[]},result:{x:1},
      invoke:db=>db.prepare(sql).bind(0).first(),
      mutations:[r=>{r.extra=undefined;},r=>{r.binds[0][1]=-0;},r=>{r.toJSON=undefined;}]},
    {request:{op:"first",sql,binds:[["num",-0]],args:[]},result:{x:1},
      invoke:db=>db.prepare(sql).bind(-0).first(),mutations:[r=>{r.binds[0][1]=0;}]},
    {request:{op:"raw",sql,binds:[],args:[{}]},result:[[1]],
      invoke:db=>db.prepare(sql).raw({}),mutations:[r=>{r.args[0].columnNames=undefined;},r=>{r.args[0].extra=undefined;}]},
    {request:{op:"batch",statements:[{sql:write,binds:[["num",0]]},{sql:write,binds:[["bytes",[0,255]]]}]},
      result:[{success:true},{success:true}],
      invoke:db=>db.batch([db.prepare(write).bind(0),db.prepare(write).bind(new Uint8Array([0,255]))]),
      mutations:[r=>{r.statements[0].extra=undefined;},r=>{r.statements[0].binds[0][1]=-0;},
        r=>{r.statements[1].binds[0][1][0]=-0;}]},
    {request:{op:"exec",sql:exec},result:{count:0,duration:0},invoke:db=>db.exec(exec),
      mutations:[r=>{r.extra=undefined;}]},
  ];
  for(const settlementMode of ["serial-v1","causal-v2"]) for(const item of cases){
    const entry={settlement:settlementMode,request:item.request,result:item.result,
      ...(settlementMode==="causal-v2"?{dispatchOrder:0,settlementOrder:1}:{})};
    const good=createStrictD1TraceReplay([entry],{settlementMode});
    assert.deepEqual(await item.invoke(good.db),item.result);
    good.seal();good.assertSealed();assert.equal(good.consumed(),1);
    for(const mutate of item.mutations){
      const bad=structuredClone(entry);mutate(bad.request);
      assert.equal(JSON.stringify(bad.request),JSON.stringify(entry.request),"reproduce former equality");
      const replay=createStrictD1TraceReplay([bad],{settlementMode});
      await assert.rejects(async()=>item.invoke(replay.db),/D1 replay trace mismatch/);
      assert.equal(replay.consumed(),0);
      await assert.rejects(async()=>item.invoke(replay.db),/invalidated/);
      assert.throws(()=>replay.seal(),/invalidated/);
      assert.throws(()=>replay.assertSealed(),/invalidated/);
    }
  }
});


test("MIG-0610 T00b2: exact D1 and local doorbell capture/replay for page-render recovery", async () => {
  const {runPageRenderRecoveryStage:invoke}=await import("../workers/fast-jobs/index.ts");
  const sql="SELECT entity, entity_id FROM public_page_renders WHERE request_version > rendered_version ORDER BY requested_at ASC LIMIT ?";
  const kinds=[["normal",1],["limit",5],["invalid",0]];
  for(const [kind,n] of kinds){
    const rows=Array.from({length:n},(_,i)=>({entity:["video","user","event"][i%3],entity_id:"pr-bench-"+(i+1)}));
    let calls=0;
    const db={prepare(query){assert.equal(query,sql);return {bind(...args){assert.deepEqual(args,[5]);return {async all(){
      calls++;return {success:true,results:structuredClone(rows),meta:{changes:0}};
    }}}}},batch(){throw Error("unexpected batch");},exec(){throw Error("unexpected exec");}};
    const capture=await captureStrictPageRenderRecoveryDiagnostic({db,kind,invoke});
    assert.equal(capture.verdict,"NOT_MEASURED");
    assert.equal(capture.trace.length,1);
    assert.deepEqual(capture.trace[0].request,{op:"all",sql,binds:[["num",5]],args:[]});
    assert.deepEqual(capture.trace[0].result.results,rows);
    assert.deepEqual(capture.result,{processed:n,skipped:n===0?1:0});
    assert.deepEqual(capture.doorbells,rows.map(r=>({type:"render-page",kind:r.entity,id:r.entity_id})));
    const replay=await replayStrictPageRenderRecoveryDiagnostic({capture,kind,invoke});
    assert.deepEqual(replay,{verdict:"NOT_MEASURED",result:capture.result,doorbells:capture.doorbells});
    assert.equal(calls,1);
    const faults=[
      c=>{c.verdict="PASS";},c=>{c.kind="foreign";},c=>{c.trace[0].request.sql+=" ";},
      c=>{c.trace[0].request.binds[0][1]=6;},c=>{c.trace[0].request.extra=undefined;},
      c=>{c.trace.push(c.trace[0]);},c=>{c.trace[0].result.success=false;},
      c=>{c.trace[0].result.results.push({entity:"video",entity_id:"pr-complete"});},
      c=>{c.result.processed++;},c=>{c.doorbells.push({type:"render-page",kind:"video",id:"pr-complete"});},
    ];
    if(n)faults.push(c=>{c.trace[0].result.results[0].entity_id="wrong";},
      c=>{c.doorbells[0].id="wrong";},c=>{c.doorbells[0].extra=undefined;},
      c=>{c.trace[0].result.results[0].extra=undefined;});
    if(n>1)faults.push(c=>{c.trace[0].result.results.reverse();},c=>{c.doorbells.reverse();});
    for(const fault of faults){
      const bad=structuredClone(capture);fault(bad);
      let invocations=0;
      await assert.rejects(replayStrictPageRenderRecoveryDiagnostic({capture:bad,kind,invoke:async env=>{
        invocations++;return invoke(env);
      }}),/page render diagnostic|invalid or unsuccessful D1 trace result/);
      assert.equal(invocations,0);
    }
    const badJobs=[
      async env=>{try{await env.PAGE_RENDER_QUEUE.send({type:"render-page",kind:"video",id:"pr-bench-1"});}catch{}return invoke(env);},
      async env=>{try{env.DB.prepare("SELECT 1");}catch{}return invoke(env);},
      async env=>{try{void env.R2;}catch{}return invoke(env);},
      async env=>{const result=await invoke(env);try{await env.PAGE_RENDER_QUEUE.send({type:"render-page",kind:"video",id:"extra"});}catch{}return result;},
      async env=>{const result=await invoke(env);return {...result,extra:true};},
      async()=>({processed:n,skipped:n===0?1:0}),
    ];
    for(const bad of badJobs)await assert.rejects(
      replayStrictPageRenderRecoveryDiagnostic({capture,kind,invoke:bad}),/page render diagnostic/);
    assert.equal(calls,1,"replay and rejected receipts must not use the capture database");
  }
});


test("MIG-0610 T00b2: page-render diagnostic CLI is exclusive and local only",()=>{
  const flag="--page-render-diagnostic";
  assert.equal(parseArgs([flag]).pageRenderDiagnostic,true);
  assert.equal(parseArgs([flag,"--port","8811","--out","page-render.json"]).port,8811);
  for(const args of [["--score-diagnostic"],["--audit-cleanup-diagnostic"],["--run"],["--dry-run"],
    ["--probe"],["--render","other.json"],["--only","page-render-recovery"],["--samples","50"],
    ["--inspector-port","9241"],["--remote"],["--port","9240"],["--port","65536"],["--port","2.5"]])
    assert.throws(()=>parseArgs([flag,...args]),/diagnostic|Unsupported|invalid local port/);
});

test("MIG-0610 T00b2: generated page-render route and isolated pair verify tracker state",async()=>{
  const {runPageRenderRecoveryStage:invoke}=await import("../workers/fast-jobs/index.ts");
  const generated=pageRenderDiagnosticWrapperSource("/repo","page-build");
  assert.equal(generated.includes("/__bench/job"),false);
  assert.equal(generated.includes("/__bench/scheduled"),false);
  assert.equal(generated.includes("await import("),true);
  // Substitute only the module loader; execute the actual stage and route.
  const moduleLine='await import("/repo/workers/fast-jobs/index.ts")';
  assert.equal(generated.split(moduleLine).length,2);
  const factory=new Function("stageImpl","globalThis",generated.replace(moduleLine,"({runPageRenderRecoveryStage:stageImpl})")
    .replace("export default {","return {"));
  const columns=["entity","entity_id","requested_at","rendered_at","request_version","rendered_version"];
  const counts=[],closed=[];
  let generation=0;
  const createTarget=async(mode)=>{
    const targetId=++generation,rows=[];
    let reads=0,queries=0,inserts=0;
    const DB={prepare(sql){
      const state=sql.startsWith("SELECT entity, entity_id, requested_at");
      const pending=sql.startsWith("SELECT entity, entity_id FROM");
      if(!state&&!pending&&!sql.startsWith("INSERT INTO public_page_renders"))throw Error("unexpected SQL");
      return {async all(){
        if(!state)throw Error("unbound SELECT");
        reads++;return {success:true,results:structuredClone(rows)};
      },bind(...values){
        return {values,async all(){
          if(!pending||values.length!==1||values[0]!==5)throw Error("unexpected D1 call");
          queries++;return {success:true,results:rows.filter(r=>r.request_version>r.rendered_version)
            .slice(0,5).map(r=>({entity:r.entity,entity_id:r.entity_id})),meta:{changes:0}};
        }};
      }};
    },async batch(stmts){inserts+=stmts.length;for(const stmt of stmts)rows.push(Object.fromEntries(columns.map((c,i)=>[c,stmt.values[i]])));
      return stmts.map(()=>({success:true}));},exec(){throw Error("unexpected exec");}};
    const worker=factory(invoke,{});
    const send=async(route,body,env={DB},method="POST")=>{
      const response=await worker.fetch(new Request("http://localhost"+route,{method,...(method==="POST"?{body}:{})}),env);
      assert.equal(response.headers.get("X-FlameNode-Bench-Build"),"page-build");
      return response;
    };
    const request=async(route,body,env)=>{
      const response=await send(route,body,env);
      assert.equal(response.status,200);
      return response.json();
    };
    assert.equal((await send("/__bench/job","{}")).status,404);
    assert.equal((await send("/__bench/page-render-state","normal")).status,422);
    assert.equal((await send("/__bench/page-render-diagnostic",'{"mode":"capture","kind":"normal"}')).status,422);
    return {
      pageRenderSeed:async kind=>{
        await request("/__bench/page-render-seed",kind);
        assert.equal((await send("/__bench/page-render-seed",kind)).status,422);
      },
      pageRenderState:async kind=>(await request("/__bench/page-render-state",kind)).rows,
      pageRenderRequest:async input=>{
        assert.equal((await send("/__bench/page-render-diagnostic",JSON.stringify({...input,extra:1}))).status,422);
        const reply=await request("/__bench/page-render-diagnostic",JSON.stringify(input),
          mode==="replay"?{get DB(){throw Error("replay must not access D1");}}:{DB});
        assert.equal((await send("/__bench/page-render-diagnostic",JSON.stringify(input))).status,422);
        return reply;
      },
      cleanup:async()=>{closed.push(targetId);counts.push({mode,reads,queries,inserts});},
    };
  };
  for(const [kind,n,seeded] of [["normal",1,2],["limit",5,7],["invalid",0,1]]){
    const result=await runPageRenderRecoveryDiagnosticPair({kind,createTarget});
    assert.equal(result.verdict,"NOT_MEASURED");
    assert.equal(result.stateVerified,true);
    assert.equal(result.captureStateUnchanged,true);
    assert.equal(result.replayStateUnchanged,true);
    assert.equal(result.capture.result.processed,n);
    assert.deepEqual(result.replay.doorbells,result.capture.doorbells);
    assert.deepEqual(counts.slice(-2),[
      {mode:"capture",reads:3,queries:1,inserts:seeded},{mode:"replay",reads:3,queries:0,inserts:seeded}]);
  }
  assert.deepEqual(closed,[1,2,3,4,5,6]);
  let cleaned=0;
  const good=await createTarget("capture");
  let observations=0;
  await assert.rejects(runPageRenderRecoveryDiagnosticPair({kind:"normal",createTarget:async()=>({
    ...good,pageRenderState:async kind=>{const rows=await good.pageRenderState(kind);if(++observations===2)rows[0].request_version++;return rows;},
    cleanup:async()=>{cleaned++;await good.cleanup();},
  })}),/state row mismatch/);
  assert.equal(cleaned,1);
});


test("MIG-0610 T00b2: opt-in page-render replay profiling cannot join standard campaigns",()=>{
  const flag="--page-render-diagnostic",profile="--profile-replay";
  const opts=parseArgs([flag,profile,"--port","8811","--inspector-port","9241","--out","replay.json"]);
  assert.equal(opts.profileReplay,true);assert.equal(opts.port,8811);assert.equal(opts.inspectorPort,9241);
  for(const args of [[],["--run"],["--dry-run"],["--score-diagnostic"],["--audit-cleanup-diagnostic"],["--render","a.json"]])
    assert.throws(()=>parseArgs([...args,profile]),/requires --page-render-diagnostic/);
  for(const args of [["--run"],["--remote"],["--samples","50"],["--inspector-port","8789"],
    ["--inspector-port","0"],["--inspector-port","65536"],["--inspector-port","9241.5"]])
    assert.throws(()=>parseArgs([flag,profile,...args]),/diagnostic|Unsupported|invalid local port/);
  assert.throws(()=>parseArgs([flag,"--inspector-port","9241"]),/diagnostic/);
});

test("MIG-0610 T00b2: local replay profiler closes on failure and retains raw receipt only",async()=>{
  const input={mode:"replay",kind:"normal"};
  const profile={startTime:0,endTime:300,nodes:[
    {id:1,callFrame:{functionName:"work"}},{id:2,callFrame:{functionName:"(idle)"}}],
    samples:[1,2],timeDeltas:[100,100]};
  const reply={ok:true,mode:"replay",verdict:"NOT_MEASURED",value:{}};
  for(const fault of ["none","capture","dead-before","start-error","dead-after-start","request-error",
    "wrong-reply","stop-error","bad-profile","dead-after-stop"]){
    let live=fault!=="dead-before";const log=[];
    const pending=profilePageRenderReplay({
      input:fault==="capture"?{mode:"capture"}:input,isAlive:()=>live,
      call:async method=>{
        log.push(method);
        if(method==="Profiler.start"){
          if(fault==="dead-after-start")live=false;
          return fault==="start-error"?{id:1,error:{message:"error"}}:{id:1,result:{}};
        }
        if(fault==="dead-after-stop")live=false;
        return fault==="stop-error"?{id:2,error:{message:"error"}}:
          {id:2,result:{profile:fault==="bad-profile"?{...profile,samples:[]}:profile}};
      },
      request:async value=>{
        log.push("request");assert.equal(value,input);
        if(fault==="request-error")throw Error("request failed");
        return fault==="wrong-reply"?{...reply,verdict:"PASS"}:reply;
      },
    });
    if(fault==="none"){
      const result=await pending;
      assert.equal(result.reply,reply);assert.equal(result.profile,profile);
      assert.deepEqual(cpuFromProfile(result.profile),{cpuMs:0.1,resolutionMs:0.2});
    }else await assert.rejects(pending,/requires replay|target exited|invalid inspector receipt|request failed|response mismatch|malformed CPU profile/);
    const expected=["capture","dead-before"].includes(fault)?[]:fault==="start-error"?["Profiler.start"]:
      fault==="dead-after-start"?["Profiler.start","Profiler.stop"]:["Profiler.start","request","Profiler.stop"];
    assert.deepEqual(log,expected,fault);
  }
});

test("MIG-0610 T00b2: profiled pair isolates replay from seed capture and state checks",async()=>{
  const state=[{entity:"video",entity_id:"pr-complete",requested_at:0,rendered_at:-1,request_version:2,rendered_version:2}];
  const capture={kind:"invalid",verdict:"NOT_MEASURED",result:{processed:0,skipped:1},doorbells:[],
    trace:[{settlement:"serial-v1",request:{op:"all",sql:"SELECT entity, entity_id FROM public_page_renders WHERE request_version > rendered_version ORDER BY requested_at ASC LIMIT ?",binds:[["num",5]],args:[]},result:{success:true,results:[]}}]};
  const replay={verdict:"NOT_MEASURED",result:{processed:0,skipped:1},doorbells:[]};
  const profile={startTime:0,endTime:300,nodes:[{id:1,callFrame:{functionName:"replay"}}],samples:[1],timeDeltas:[100]};
  for(const fault of ["none","missing-profile","bad-profile","bad-reply","changed-state"]){
    const events=[];
    const createTarget=async mode=>{
      events.push(mode+":open");let states=0;
      return {
        pageRenderSeed:async kind=>{assert.equal(kind,"invalid");events.push(mode+":seed");},
        pageRenderState:async()=>{events.push(mode+":state");states++;const rows=structuredClone(state);
          if(fault==="changed-state"&&mode==="replay"&&states===2)rows[0].requested_at++;
          return rows;},
        pageRenderRequest:async input=>{events.push(mode+":request");assert.deepEqual(input,{mode:"capture",kind:"invalid"});
          return {ok:true,verdict:"NOT_MEASURED",mode,value:capture};},
        pageRenderProfile:async input=>{events.push(mode+":profile");assert.deepEqual(input,{mode:"replay",kind:"invalid",capture});
          return {reply:{ok:true,mode,verdict:"NOT_MEASURED",value:fault==="bad-reply"?{...replay,result:{processed:1,skipped:0}}:replay},
            profile:fault==="missing-profile"?undefined:fault==="bad-profile"?{}:profile,cpuMs:0};},
        cleanup:async()=>events.push(mode+":close"),
      };
    };
    const pending=runPageRenderRecoveryDiagnosticPair({kind:"invalid",createTarget,profileReplay:true});
    if(fault==="none"){
      const result=await pending;
      assert.equal(result.verdict,"NOT_MEASURED");
      assert.deepEqual(result.measurement,{scope:"LOCAL_CDP_COLD_REPLAY_HTTP",samples:1,baseline:"NOT_MEASURED",
        inspectorAssociation:"NOT_VERIFIED",cpuMs:0.1,resolutionMs:0.3,profile});
      assert.deepEqual(result.capture,capture);assert.deepEqual(result.replay,replay);
      assert.equal(result.stateVerified,true);
    }else await assert.rejects(pending,/malformed CPU profile|result mismatch|state row mismatch/);
    assert.deepEqual(events,["capture:open","capture:seed","capture:state","capture:request","capture:state","capture:close",
      "replay:open","replay:seed","replay:state","replay:profile",
      ...(["none","changed-state"].includes(fault)?["replay:state"]:[]),"replay:close"]);
  }
});

test("MIG-0610: D1 calibration requires coherent complete paired observations", () => {
  const pair = (worker, one = 2, many = 18) => [
    {worker, route: "d1-trivial-reads", n: 1, p50: one, max: one + 1},
    {worker, route: "d1-trivial-reads", n: 17, p50: many, max: many + 1},
  ];
  const a = pair("content"), b = pair("fast", 4, 36);
  const expected = {perStatementMs: 1.5, requestOverheadMs: 1.5};
  assert.deepEqual(d1SimulatorCost([...a, ...b]), expected);
  assert.deepEqual(d1SimulatorCost([...b, ...a].reverse()), expected);
  assert.deepEqual(d1SimulatorCost(a), {perStatementMs: 1, requestOverheadMs: 1});
  assert.deepEqual(d1SimulatorCost(pair("sync", 0, 0)), {perStatementMs: 0, requestOverheadMs: 0});
  assert.deepEqual(d1SimulatorCost(pair("sync", 2, 34)), {perStatementMs: 2, requestOverheadMs: 0});
  const workers = new Set(["content", "fast"]);
  assert.deepEqual(d1SimulatorCost([...a, ...b], workers), expected);
  assert.equal(d1SimulatorCost(a, workers), null);
  assert.equal(d1SimulatorCost([...a, ...b, ...pair("sync")], workers), null);
  for (const invalid of [
    undefined, null, {}, "bad", [], [null], [a[0]], [...a, a[0]], [...a, ...b, b[1]],
    [...a, b[0]], [...a, ...pair("unknown")], [...a, ...pair("fast", 2, 1)],
    [...a, ...pair("fast", 1, 18)],
    ...["p50", "max"].flatMap(field => [undefined, null, "2", -1, Infinity, NaN].map(value =>
      [...a, {...b[0], [field]: value}, b[1]])),
    [...a, {...b[0], max: 1}, b[1]],
    [...a, {...b[0], route: "other"}, b[1]],
    [...a, {...b[0], n: 2}, b[1]],
    [...a, {...b[0], n: "1"}, b[1]],
    [...a, {...b[0], worker: ""}, b[1]],
  ]) {
    assert.equal(d1SimulatorCost(invalid), null);
  }
});

test("MIG-0610: reconciled calibration fit preserves scoped campaign eligibility", () => {
  const report = campaignFixture(["score-recalc", "cache-cleanup"]);
  assert.equal(backgroundCampaignReceipt(report), "PARTIAL");
  const md = renderMarkdown(report);
  assert.match(md, /Local D1 simulator calibration:/);
  assert.match(md, /not a CPU acceptance result or a value to subtract/);
  const missing = structuredClone(report);
  missing.calibration.pop();
  assert.equal(backgroundCampaignReceipt(missing), "INVALID");
  assert.match(renderMarkdown(missing), /Local D1 simulator fit: NOT_VERIFIED/);
  assert.doesNotMatch(renderMarkdown(missing), /\*\*PASS\*\*|ms CPU per trivial/);
  const noisy = structuredClone(report);
  const index = noisy.calibrationReceipts.findIndex(r => r.n === 17);
  const entry = noisy.calibrationReceipts[index];
  const captured = captureBackgroundCalibration(entry.worker,17,
    entry.samples.map(sample => ({...sample, cpuMs: 0})),10);
  noisy.calibrationReceipts[index] = captured.receipt;
  const summaryIndex = noisy.calibration.findIndex(r => r.worker === entry.worker && r.n === 17);
  noisy.calibration[summaryIndex] = captured.summary;
  assert.equal(backgroundCampaignReceipt(noisy), "PARTIAL", "coherent measurements can have a nonphysical fit");
  assert.match(renderMarkdown(noisy), /Local D1 simulator fit: NOT_VERIFIED/);
  assert.doesNotMatch(renderMarkdown(noisy), /ms CPU per trivial/);
  assert.match(renderMarkdown(noisy), /\*\*PASS\*\*/, "fit is diagnostic, not the scoped campaign gate");
  const historical = structuredClone(report);
  delete historical.campaign;
  historical.calibration.push(historical.calibration[0]);
  assert.equal(backgroundCampaignReceipt(historical), "LEGACY");
  assert.match(renderMarkdown(historical), /Local D1 simulator fit: NOT_VERIFIED/);
  assert.doesNotMatch(renderMarkdown(historical), /ms CPU per trivial/);
});

test("MIG-0610: consolidated renderer separates reconciled calibration from physical fit and contradicted baseline", () => {
  const ids=["score-recalc","cache-cleanup"];
  const rowLine=(r,id)=>renderMarkdown(r).split("\n").find(line=>line.startsWith("| `"+id+"` | "+r.jobs.find(x=>x.id===id).worker+" |"));
  const scope=new Set(campaignFixture(ids).jobs.map(r=>r.worker));
  const pair=(worker,one,many)=>[{worker,route:"d1-trivial-reads",n:1,p50:one,max:one},
    {worker,route:"d1-trivial-reads",n:17,p50:many,max:many}];
  const valid=[...scope].flatMap(w=>pair(w,2,18));
  assert.deepEqual(d1SimulatorCost(valid,scope),{perStatementMs:1,requestOverheadMs:1});
  assert.equal(d1SimulatorCost(valid.slice(0,2),scope),null);
  assert.equal(d1SimulatorCost([...valid,valid[0]]),null);
  assert.equal(d1SimulatorCost([...valid,...pair("fast",2,18)],scope),null);
  for(const field of ["p50","max","n","route","worker"])for(const value of [null,undefined,-1,"bad",Infinity]){
    assert.equal(d1SimulatorCost([{...valid[0],[field]:value},...valid.slice(1)]),null);
  }
  for(const [one,many] of [[2,1],[1,18],[0,0],[2,34],[2,18]]){
    const report=campaignFixture(ids);
    const worker=report.jobs[0].worker;
    for(const [n,cpu] of [[1,one],[17,many]]){
      const captured=captureBackgroundCalibration(worker,n,Array.from({length:30},()=>({
        status:200,responseText:"ok",bytes:2,cpuMs:cpu,resolutionMs:0.1
      })),10);
      report.calibration=report.calibration.map(r=>r.worker===worker&&r.n===n?captured.summary:r);
      report.calibrationReceipts=report.calibrationReceipts.map(r=>r.worker===worker&&r.n===n?captured.receipt:r);
    }
    const physical=one<=many&&(many-one)/16<=one;
    // Raw observations may reconcile even when a physical fit is impossible.
    // Do not change CPU receipt completeness or subtract calibration.
    assert.equal(backgroundCampaignReceipt(report),"PARTIAL");
    assert.equal(emitBackgroundMarkdown(report,()=>{}),0);
    assert.equal(renderMarkdown(report).includes("ms CPU per trivial"),physical);
    assert.equal(renderMarkdown(report).includes("Local D1 simulator fit: NOT_VERIFIED"),!physical);
    assert.ok(rowLine(report,ids[0]).includes("**PASS**"));
    assert.equal(renderMarkdown(report).includes("not a CPU acceptance result or a value to subtract"),physical);
  }
  for(const [field,value] of [["cpuMs",0.2],["resolutionMs",1]]){
    const report=campaignFixture(ids);
    const row=report.jobs[0];
    report.baselineReceipts.find(b=>b.worker===row.worker).samples[0][field]=value;
    assert.equal(backgroundCampaignReceipt(report),"INVALID");
    assert.equal(emitBackgroundMarkdown(report,()=>{}),2);
    assert.ok(rowLine(report,row.id).includes("**INVALID**"));
    assert.ok(rowLine(report,report.jobs[1].id).includes("**NOT_MEASURED**"));
    assert.ok(!renderMarkdown(report).includes("ms CPU per trivial"));
    assert.ok(rowLine(report,row.id).endsWith("| - |"));
  }
  const historical=campaignFixture(ids);
  delete historical.campaign;
  historical.calibration=valid;
  assert.equal(emitBackgroundMarkdown(historical,()=>{}),0);
  assert.match(renderMarkdown(historical),/not a CPU acceptance result or a value to subtract/);
  historical.calibration=[...valid,valid[0]];
  assert.match(renderMarkdown(historical),/Local D1 simulator fit: NOT_VERIFIED/);
  const invalid=campaignFixture(ids);delete invalid.calibrationReceipts;
  assert.equal(backgroundCampaignReceipt(invalid),"LEGACY");
  assert.equal(emitBackgroundMarkdown(invalid,()=>{}),2);
  assert.ok(!renderMarkdown(invalid).includes("**PASS**"));
});

test("MIG-0610: historical reports with present contradictory baseline cannot show a passing verdict or cap", () => {
  const ids = ["score-recalc","cache-cleanup"];
  for (const field of ["cpuMs","resolutionMs"]) {
    for (const slow of [false,true]) {
      const report = campaignFixture(ids);
      delete report.campaign;
      const row = report.jobs[0];
      if (slow) {
        row.summary.kinds.limit.max = 20;
        row.summary.overallMax = 20;
        row.summary.verdict = "FAIL";
      }
      const rowLine = () => renderMarkdown(report).split("\n").find(line =>
        line.startsWith("| `"+row.id+"` | "+row.worker+" |"));
      assert.ok(rowLine().includes(slow ? "**FAIL**" : "**PASS**"));
      report.baselineReceipts.find(b => b.worker === row.worker).samples[0][field] =
        field === "cpuMs" ? 0.2 : 1;
      assert.equal(backgroundCampaignReceipt(report), "LEGACY");
      assert.ok(rowLine().includes("**INVALID**"));
      assert.ok(rowLine().endsWith("| - |"));
      assert.equal(emitBackgroundMarkdown(report,()=>{}),0);
    }
  }
});


test("MIG-0610: persisted scoped CPU campaigns require explicit local host and version provenance", () => {
  const check = (report, expected) => {
    const persisted = JSON.parse(JSON.stringify(report));
    assert.equal(backgroundCampaignReceipt(persisted), expected);
    assert.equal(emitBackgroundReport(persisted, {only:persisted.campaign.only}, () => {}, () => {}),
      ["FULL","PARTIAL"].includes(expected) ? 0 : 2);
    assert.equal(emitBackgroundMarkdown(persisted, () => {}), ["FULL","PARTIAL"].includes(expected) ? 0 : 2);
    const md = renderMarkdown(persisted);
    assert.ok(md.startsWith("Campaign receipt: " + expected + " "));
    if (["FULL","PARTIAL"].includes(expected)) {
      assert.match(md, /quiet-host eligibility is not attested/);
      assert.match(md, /\*\*PASS\*\*/);
    } else {
      assert.match(md, /Host: NOT_VERIFIED/);
      assert.doesNotMatch(md, /\*\*PASS\*\*/);
    }
  };
  for (const only of [null, ["score-recalc"], ["score-recalc","cache-cleanup"]]) {
    const expected = only === null ? "FULL" : "PARTIAL";
    check(campaignFixture(only), expected);
    const legacy = campaignFixture(only); delete legacy.host; check(legacy, "LEGACY");
    for (const host of [null, [], {}, "linux", 0]) {
      const report = campaignFixture(only); report.host = host; check(report, "INVALID");
    }
    for (const field of ["node","os","arch","osRelease","cpu","cpuCount","wrangler"]) {
      const missing = campaignFixture(only); delete missing.host[field]; check(missing, "INVALID");
      for (const value of [null, "", " ", [], {}, false, -1]) {
        const report = campaignFixture(only); report.host[field] = value; check(report, "INVALID");
      }
    }
    for (const [field,value] of [
      ["node","22.16.0"], ["node","v22"], ["node","v22.16.0\n"],
      ["wrangler","v4.118.0"], ["wrangler","4.118"], ["wrangler","4.118.0\n"],
      ["cpu","unknown"], ["cpu","CPU\nforged"], ["cpu"," fixture CPU"],
      ["osRelease","foo\u0000bar"], ["cpuCount",0], ["cpuCount",1.5],
      ["cpuCount","4"], ["cpuCount",Number.MAX_SAFE_INTEGER+1],
    ]) {
      const report = campaignFixture(only); report.host[field] = value; check(report, "INVALID");
    }
    const diagnostic = campaignFixture(only);
    Object.assign(diagnostic.host,{os:"win32",arch:"arm64",node:"v22.16.0-rc.1",wrangler:"4.118.0+local"});
    check(diagnostic, expected); // descriptive receipt, not a quiet Linux eligibility assertion
  }
  const historical = campaignFixture(); delete historical.campaign; delete historical.host;
  assert.equal(backgroundCampaignReceipt(historical), "LEGACY");
  assert.equal(emitBackgroundMarkdown(historical, () => {}), 0);
});


test("MIG-0610: standard campaign captures and validates its host before Worker acquisition", () => {
  const source = fs.readFileSync(new URL("./benchmark-background-cpu.mjs", import.meta.url), "utf8");
  const main = source.slice(source.indexOf("export async function main(args)"));
  const capture = main.indexOf("const cpus = opts.probe ? [] : os.cpus()");
  const validate = main.indexOf("!opts.probe && !validBackgroundHostReceipt(host)");
  const acquire = main.indexOf("await localTarget(w, opts)");
  const report = main.indexOf('const report = { label: "LOCAL ONLY - NOT PRODUCTION", host,');
  assert.ok(capture >= 0 && capture < validate && validate < acquire && acquire < report);
  assert.equal((main.match(/os\.cpus\(\)/g) ?? []).length, 1);
  assert.ok(main.indexOf("if (opts.dryRun)") < capture);
  assert.ok(main.indexOf("if (opts.probe) return;") < report);
});

test("MIG-0610: inspector discovery is bounded and stays on the intended local port", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  let fault = "ok", landing = 0, requests = 0;
  const server = createServer((req, res) => {
    requests++;
    if (req.url === "/landing") { landing++; res.end("[]"); return; }
    const port = server.address().port;
    const row = { webSocketDebuggerUrl: "ws://localhost:" + port + "/devtools/worker" };
    if (fault === "redirect") { res.writeHead(302, { Location: "/landing" }); res.end(); return; }
    if (fault === "partial") res.writeHead(206, { "Content-Range": "bytes 0-10/20" });
    if (fault === "range") res.setHeader("Content-Range", "");
    if (fault === "status") res.statusCode = 503;
    if (fault === "big") { res.end(" ".repeat(65537)); return; }
    if (fault === "malformed") { res.end("{"); return; }
    if (fault === "multiple") { res.end(JSON.stringify([row, row])); return; }
    if (fault === "foreign") row.webSocketDebuggerUrl = "ws://example.invalid:" + port + "/x";
    if (fault === "otherPort") row.webSocketDebuggerUrl = "ws://localhost:" + (port === 65535 ? port - 1 : port + 1) + "/x";
    res.end(JSON.stringify([row]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  try {
    assert.equal(await readBackgroundInspectorDiscovery({ inspectorPort: port }), "ws://127.0.0.1:" + port + "/devtools/worker");
    for (fault of ["redirect", "partial", "range", "status", "big", "malformed", "multiple", "foreign", "otherPort"])
      await assert.rejects(() => readBackgroundInspectorDiscovery({ inspectorPort: port }));
    assert.equal(landing, 0);
    assert.equal(requests, 10);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
  const local = "http://127.0.0.1:9240/json";
  for (const fault of ["redirected", "wrong", "empty", "range", "not-ok"]) {
    let cancelled = 0;
    const response = new Response(new ReadableStream({ cancel() { cancelled++; return new Promise(() => {}); } }));
    Object.defineProperty(response, "url", { value: fault === "wrong" ? local + "/other" : fault === "empty" ? "" : local });
    Object.defineProperty(response, "redirected", { value: fault === "redirected" });
    if (fault === "range") response.headers.set("content-range", "");
    if (fault === "not-ok") Object.defineProperty(response, "ok", { value: false });
    await assert.rejects(() => readBackgroundInspectorDiscovery({ inspectorPort: 9240, fetchImpl: async (url, opts) => {
      assert.equal(url, local);
      assert.equal(opts.redirect, "error");
      assert.ok(opts.signal instanceof AbortSignal);
      return response;
    } }), /invalid local inspector discovery receipt/);
    assert.equal(cancelled, 1);
  }
  for (const port of [0, 1023, 65536, NaN, "9240"]) {
    let calls = 0;
    await assert.rejects(() => readBackgroundInspectorDiscovery({ inspectorPort: port, fetchImpl: async () => { calls++; } }), /invalid local inspector port/);
    assert.equal(calls, 0);
  }
  for (const host of ["127.0.0.1", "localhost", "[::1]"])
    assert.equal(requireBackgroundInspectorUrl([{ webSocketDebuggerUrl: "ws://" + host + ":9240/devtools/x?y=1" }], 9240), "ws://127.0.0.1:9240/devtools/x?y=1");
  for (const url of ["ws://example.invalid:9240/", "ws://127.0.0.2:9240/", "ws://127.0.0.1:9241/", "wss://127.0.0.1:9240/", "http://127.0.0.1:9240/", "ws://user:pass@127.0.0.1:9240/", "ws://127.0.0.1:9240/#fragment", "bad"])
    assert.throws(() => requireBackgroundInspectorUrl([{ webSocketDebuggerUrl: url }], 9240), /invalid local inspector target/);
  const row = { webSocketDebuggerUrl: "ws://127.0.0.1:9240/" };
  for (const rows of [[], [row, row], {}, null, new Array(1), [{}], [null]])
    assert.throws(() => requireBackgroundInspectorUrl(rows, 9240), /local inspector target/);
  let getterCalls = 0;
  const malformed = new Array(1);
  Object.defineProperty(malformed, "0", { get() { getterCalls++; return row; } });
  assert.throws(() => requireBackgroundInspectorUrl(malformed, 9240), /invalid local inspector target/);
  assert.throws(() => requireBackgroundInspectorUrl([Object.defineProperty({}, "webSocketDebuggerUrl", { get() { getterCalls++; return row.webSocketDebuggerUrl; } })], 9240), /invalid local inspector target/);
  assert.equal(getterCalls, 0);
});

test("MIG-0610: ordinary profiler build identity is checked outside the sample window", async () => {
  const tag = "build-current-1";
  const valid = { id: 1, result: { result: { type: "string", value: tag } } };
  for (const [reply, accept] of [
    [valid, true],
    [{ id: 1, result: { result: { type: "string", value: tag + "-stale" } } }, false],
    [{ id: 1, result: { result: { type: "undefined" } } }, false],
    [{ id: 1, result: { result: { type: "object", value: tag } } }, false],
    [{ id: 1, result: { ...valid.result, exceptionDetails: {} } }, false],
    [{ id: 1, error: { message: "transport" } }, false],
    [{ id: 1, result: {} }, false], [null, false],
  ]) {
    let calls = 0;
    const promise = requireBackgroundInspectorBuild(async (method, params, timeout) => {
      calls++;
      assert.equal(method, "Runtime.evaluate");
      assert.deepEqual(params, { expression: "globalThis.__flamenodeBackgroundBuildTag", returnByValue: true, silent: true });
      assert.equal(timeout, 8000);
      return reply;
    }, tag);
    if (accept) await promise;
    else await assert.rejects(promise, /inspector/);
    assert.equal(calls, 1);
  }
  assert.ok(wrapperSource("entry.mjs", "/tmp", [], tag).includes("Object.defineProperty(globalThis, '__flamenodeBackgroundBuildTag', { value: " + JSON.stringify(tag)));
  const source = fs.readFileSync(new URL("./benchmark-background-cpu.mjs", import.meta.url), "utf8");
  const section = source.slice(source.indexOf("const connect = async (tag)"), source.indexOf("return {run,reload,seed,cleanup"));
  assert.ok(section.indexOf("if (!diagnostic) await requireBackgroundInspectorBuild(call, tag)") < section.indexOf('call("Profiler.enable"'));
  assert.ok(section.includes("await connect(buildTag)"));
  assert.ok(section.includes("await connect(tag)"));
  assert.ok(section.includes("await readBackgroundInspectorDiscovery({ inspectorPort: opts.inspectorPort })"));
  const run = section.slice(section.indexOf("const run=async(spec)"), section.indexOf("const reload=async"));
  assert.ok(run.includes("profileBackgroundSample({"));
  assert.ok(run.includes("tag:expectedTag,call,isAlive"));
  assert.ok(run.includes("request:()=>readBackgroundBuildResponse({"));
  const profile = source.slice(source.indexOf("export async function profileBackgroundSample("), source.indexOf("async function localTarget("));
  const checks = [...profile.matchAll(/await requireBackgroundInspectorBuild\(call, tag\)/g)].map(m => m.index);
  assert.equal(checks.length, 2);
  assert.ok(checks[0] < profile.indexOf('call("Profiler.start"'));
  assert.ok(checks[1] > profile.indexOf('call("Profiler.stop"'));
});


test("MIG-0610: ordinary profiler stops after admitted start even on failed HTTP receipt", async () => {
  const tag = "test-build";
  const profile = { startTime: 0, endTime: 300, nodes: [
    { id: 1, callFrame: { functionName: "job" } },
    { id: 2, callFrame: { functionName: "(idle)" } },
  ], samples: [1,2], timeDeltas: [100,100] };
  const full = ["Runtime.evaluate", "Profiler.start", "request", "Profiler.stop", "Runtime.evaluate"];
  const cases = [
    ["success", full, null],
    ["dead-before", [], /target exited/],
    ["stale-before", full.slice(0,1), /build mismatch/],
    ["start-error", full.slice(0,2), /invalid inspector receipt/],
    ["start-reject", full.slice(0,2), /start failed/],
    ["request-reject", full.slice(0,4), /request failed/],
    ["request-throw", full.slice(0,4), /request failed/],
    ["stop-error", full.slice(0,4), /invalid inspector receipt/],
    ["stop-reject", full.slice(0,4), /stop failed/],
    ["stale-after", full, /build mismatch/],
    ["dead-after", full, /target exited/],
    ["invalid-profile", full, /malformed CPU profile/],
    ["invalid-utf8", full, /encoded data|UTF-8/i],
  ];
  for (const [fault, expected, rejection] of cases) {
    const calls = [];
    let evals = 0, alive = fault !== "dead-before";
    const call = async method => {
      calls.push(method);
      if (method === "Runtime.evaluate") {
        evals++;
        return {id:calls.length,result:{result:{type:"string",value:
          fault === (evals === 1 ? "stale-before" : "stale-after") ? "stale" : tag}}};
      }
      if (fault === (method === "Profiler.start" ? "start-error" : "stop-error")) {
        return {id:calls.length,error:{message:"error"}};
      }
      if (fault === (method === "Profiler.start" ? "start-reject" : "stop-reject")) {
        throw Error(method === "Profiler.start" ? "start failed" : "stop failed");
      }
      return {id:calls.length,result:method === "Profiler.stop" ?
        {profile:fault === "invalid-profile" ? {} : profile} : {}};
    };
    const request = () => {
      calls.push("request");
      if (fault === "request-throw") throw Error("request failed");
      if (fault === "request-reject") return Promise.reject(Error("request failed"));
      if (fault === "dead-after") alive = false;
      return Promise.resolve({status:200,body:new Uint8Array(fault === "invalid-utf8" ? [255] : [111,107])});
    };
    const run = profileBackgroundSample({tag,call,request,isAlive:()=>alive});
    if (rejection) await assert.rejects(run,rejection,fault);
    else assert.deepEqual(await run,{status:200,bytes:2,responseText:"ok",cpuMs:0.1,resolutionMs:0.2});
    assert.deepEqual(calls,expected,fault);
    assert.equal(calls.filter(x=>x==="Profiler.stop").length,expected.includes("Profiler.stop")?1:0,fault);
  }
});

test("MIG-0610: ordinary Linux acquisition uses bounded migration and group cleanup", () => {
  const source = fs.readFileSync(new URL("./benchmark-background-cpu.mjs", import.meta.url), "utf8");
  const local = source.slice(source.indexOf("async function localTarget("), source.indexOf("export function validateJobSample("));
  assert.ok(local.indexOf("let mig = null;") >= 0);
  const cleanup = local.slice(local.indexOf("const cleanup ="),local.indexOf("  try {\n    mig ="));
  assert.ok(cleanup.includes('if(process.platform==="linux") await terminateScoreDiagnosticGroup(child)'));
  assert.ok(cleanup.includes("fs.rmSync(workDir"));
  assert.ok(local.indexOf("  try {\n    mig = await materializeD1CompatibleMigrations") > local.indexOf("const cleanup ="));
  assert.ok(local.includes('if (process.platform === "linux") {\n      await runScoreDiagnosticMigration(process.execPath, migrationArgs, {cwd:workDir});'));
  assert.ok(local.includes('killSignal:"SIGKILL", maxBuffer:1024*1024'));
  assert.ok(local.includes('if (apply.error || apply.signal || apply.status !== 0)'));
  assert.ok(local.includes("return {run,reload,seed,cleanup};"));
  assert.ok(!local.includes('"--version"'));
  assert.ok(local.includes("await cleanup();\n    throw error;"));
  assert.ok(local.includes("if (mig) fs.rmSync(mig.workspace"));
});

test("MIG-0610: exact microsecond verdict preserves strict upper and noise-subtracted budget boundaries", () => {
  const fromUs = (max, noise, resolution) =>
    backgroundVerdict(max / 1000, noise / 1000, resolution / 1000);
  const oracle = (max, noise, resolution) =>
    noise >= 4000 && max >= 4000 && max <= 12000 ? "INCONCLUSIVE" :
      max + resolution < 8000 ? "PASS" :
        max - noise >= 8000 ? "FAIL" : "INCONCLUSIVE";
  // All integer microsecond pairs immediately below, at, and above the
  // strict upper boundary, including the observed resolution floor.
  for (let max = 0; max <= 7901; max++) {
    for (const delta of [-1, 0, 1]) {
      const resolution = 8000 - max + delta;
      if (resolution < 100) continue;
      assert.equal(fromUs(max, 0, resolution), oracle(max, 0, resolution));
    }
  }
  // Every baseline from 0 to 8 ms at the exact net-failure boundary;
  // preserve the D-14-1 noise guard's inclusive 4..12 ms window.
  for (let noise = 0; noise <= 8000; noise++) {
    for (const delta of [-1, 0, 1]) {
      const max = 8000 + noise + delta;
      for (const resolution of [100, 101, 1000, 4000]) {
        assert.equal(fromUs(max, noise, resolution), oracle(max, noise, resolution));
      }
    }
  }
  // Non-microsecond historical diagnostics retain the original judge.
  for (const [max, noise, resolution] of [
    [7.8999, 0.1, 0.1], [8.0004, 0.0004, 0.1],
    [7.8, 0.1, 0.20001], [12.0001, 4, 0.1],
    [null, 0, 0.1],
  ]) {
    assert.equal(backgroundVerdict(max, noise, resolution),
      judge(max, BUDGET_MS, { kind: "lt", noiseMs: noise, resolutionMs: resolution }));
  }
  assert.equal(fromUs(8001, 1, 100), "FAIL");
  assert.equal(fromUs(12000, 4000, 100), "INCONCLUSIVE");
  assert.equal(fromUs(12001, 4001, 100), "FAIL");
});

test("MIG-0610: sampled profile receipts preserve the exact background verdict boundary", () => {
  for (const busyUs of [0, 1, 7898, 7899, 7900, 7901, 7999, 8000, 8001, 11999, 12000, 12001]) {
    for (const quantum of [100, 101, 250, 999]) {
      for (const tail of [0, 1, 17]) {
        const samples = [2], timeDeltas = [quantum];
        let remaining = busyUs;
        while (remaining > 0) {
          const next = Math.min(quantum, remaining);
          samples.push(1); timeDeltas.push(next); remaining -= next;
        }
        const profile = {
          startTime: 1000, endTime: 1000 + busyUs + quantum + tail,
          nodes: [{ id: 1, callFrame: { functionName: "job" } },
            { id: 2, callFrame: { functionName: "(idle)" } }],
          samples, timeDeltas,
        };
        const receipt = cpuFromProfile(profile);
        const resolutionUs = quantum + tail;
        assert.deepEqual(receipt, { cpuMs: busyUs / 1000, resolutionMs: resolutionUs / 1000 });
        for (const noiseUs of [0, 1, 3999, 4000, 4001]) {
          const expected = noiseUs >= 4000 && busyUs >= 4000 && busyUs <= 12000 ? "INCONCLUSIVE" :
            busyUs + resolutionUs < 8000 ? "PASS" : busyUs - noiseUs >= 8000 ? "FAIL" : "INCONCLUSIVE";
          assert.equal(backgroundVerdict(receipt.cpuMs, noiseUs / 1000, receipt.resolutionMs), expected);
        }
      }
    }
  }
});

test("MIG-0610 U02/T05: background Queue consumers cap max_batch_size <= 2 and stay <= 50% free-tier ops/day", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const expectedConsumers = [
    ["workers/content-jobs/wrangler.toml", "flamenode-static-rebuild-wake"],
    ["workers/fast-jobs/wrangler.toml", "flamenode-notification-wake"],
    ["workers/sync-jobs/wrangler.toml", "flamenode-youtube-sync-wake"],
  ];

  const readConsumerInt = (block, key) => {
    const matches = block.split("\n").filter((line) => new RegExp(`^${key}\\s*=`).test(line));
    assert.equal(matches.length, 1, `expected exactly one ${key} in consumer block`);
    const raw = matches[0].slice(matches[0].indexOf("=") + 1).trim();
    assert.match(raw, /^(?:0|[1-9]\d*)$/, `${key} must be a non-negative integer`);
    return Number(raw);
  };

  for (const [relativePath, expectedQueue] of expectedConsumers) {
    const text = fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
    const blocks = parseQueueConsumerBlocks(text);
    assert.equal(blocks.length, 1, `${relativePath}: expected exactly 1 [[queues.consumers]] block`);
    const [block] = blocks;
    assert.match(block, new RegExp(`^queue\\s*=\\s*"${expectedQueue}"\\s*$`, "m"));
    const batchSize = readConsumerInt(block, "max_batch_size");
    assert.ok(
      Number.isSafeInteger(batchSize) && batchSize >= 1 && batchSize <= 2,
      `${relativePath}: max_batch_size (${batchSize}) must stay within [1, 2] to prevent 1102 batch bursts`,
    );
    assert.equal(readConsumerInt(block, "max_batch_timeout"), 1, `${relativePath}: max_batch_timeout must remain 1`);
    assert.equal(readConsumerInt(block, "max_concurrency"), 1, `${relativePath}: max_concurrency must remain 1`);
  }

  // T05: Cloudflare Queues free tier is 10,000 ops/day; 50% cap = 5,000 ops/day.
  const FREE_TIER_OPS_PER_DAY = 10_000;
  const OPS_PER_MESSAGE = 3; // send + receive + ack
  const OPS_PER_RETRY = 2; // receive + ack
  const peakNormalMessages = 1_500; // cron fan-out (<=264) + web/admin/sync + continuations
  const peakRetryMessages = 150; // 10% retry buffer (1 retry each)
  const dlqSpikeBufferOps = 200;
  const totalEstimatedPeakOps =
    peakNormalMessages * OPS_PER_MESSAGE +
    peakRetryMessages * OPS_PER_RETRY +
    dlqSpikeBufferOps;
  assert.ok(
    totalEstimatedPeakOps <= FREE_TIER_OPS_PER_DAY * 0.5,
    `T05 peak ops estimate (${totalEstimatedPeakOps}) must stay <= 50% of ${FREE_TIER_OPS_PER_DAY}`,
  );
});
