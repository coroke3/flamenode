import { createServer } from "node:http";
import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { materializeD1CompatibleMigrations } from "./d1-migration-compat.mjs";
import {
  operationModeMirrorFixtureCases, buildOperationModeMirrorFixture, operationModeBannerReceiptMismatch, createOperationModeKvProbe, operationModeKvEvidenceMismatch, benchmarkControlProvenance, createBenchmarkRequestTracker, operationModeScannerBlobSha, assertOperationModeScannerSource, EXPECTED_OPERATION_MODE_SCANNER_BLOB_SHA, collectOperationModeKvSamples, operationModeKvBaseline, summarizeOperationModeKvDiagnostic, runOperationModeKvDiagnostic, readOperationModeKvCommit, operationModeKvReportProvenance, readBenchmarkSourceReceipt, readBenchmarkCheckout, benchmarkReportProvenance, finalizeBenchmarkCleanup, closeBenchmarkResources, prepareWranglerWorkspace, observeWorkerChild, appendWorkerLogTail,
  baselineFirstExecutionOrder, evaluateBaselinePreflight, createUnmeasuredScenarioResult, runWarmCampaign,
  requireBenchmarkInspectorUrl, readBenchmarkInspectorDiscovery, readBenchmarkInspectorDiscoveryDetail, attachBenchmarkInspector, requireBenchmarkInspectorIdentity,
  assertBenchmarkCampaignCapacity, assertBenchmarkReportCapacity, createBenchmarkJsonReport, verifyBenchmarkAcceptanceReport, verifyBenchmarkReportFiles, benchmarkScenarioHttpStatuses, assertNewBenchmarkReportPath, writeBenchmarkReportExclusive,
  buildBenchmarkCampaignScenarios, reconcileBenchmarkCampaignSelection, reconcileBenchmarkCampaignVerdicts,
  buildAuthJsSessionScenario, buildAuthJsSessionAccessScenario, dispatchAuthJsSession, authJsSessionResponseMismatch, authJsSessionTransportReceiptMismatch,
  BUDGETS_MS, KINDS, MIN_SAMPLES, QUIET_BASELINE_MAX_MS, ROUTE_INVENTORY, SEED, WARM_KINDS, aggregate, applyBudgetVerdicts, benchmarkRequestHeaders, benchmarkRequestEnv, enforceCpuMeasurementEnvironment, enforceCpuCampaignHostContract, buildPendingScenarios, buildScenarios, buildAdminLikeCountDriftScenario, LIKE_COUNT_DRIFT_SCENARIO_ID, likeCountDriftResponseMismatch, NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, buildAdminNotificationFailedVolumeScenario, notificationFailedVolumeResponseMismatch, RESERVATION_GROUP_USER_MIX_SCENARIO_ID, buildAdminReservationGroupUserMixScenario, reservationGroupUserMixResponseMismatch, healthDiagnosticBodyContractMismatch, createInprocTarget, openInprocBenchmarkTarget, recordColdRecorderResult, createReplayTarget, openReplayTarget, createReplayInputScope, runCold, runScenario, validateCpuProfilerCalibration, requireCalibrationCpuMs, requireInspectorResult, summarizeCpuProfile, summarizeMeasuredCpuProfile, createInspectorSession, waitForInspectorOpen, fetchWithDeadline, waitForChildExit, eventExportCacheRequestUrls, judge, parseArgs, selectBenchmarkScenarios, percentile, playlistResponseMismatch, templateResponseMismatch, noopResponseMismatch, sessionResponseMismatch, sessionTransportReceiptMismatch, renderMarkdown, returnedRows, replayIdentity, replayEvidenceMismatch, requireBenchmarkControl, requireBenchmarkOkReceipt, snapshotReplayResult, snapshotReplayScript, summarize, workerSource, wranglerProfilerSource, replayProfilerSource,
} from "./benchmark-api-cpu.mjs";

const nativeBenchmarkFetch = globalThis.fetch;

async function loadReplayWorker(generation, script, body) {
  const source = workerSource(generation, script).replace(/^import .*;$/gm, "");
  const stubs = `const app = { fetch: async (request, env) => {
    const pathname = new URL(request.url).pathname;
    ${body}
  } }; const sessionMiddleware = () => async () => {};`;
  return (await import("data:text/javascript," + encodeURIComponent(stubs + source))).default;
}

test("MIG-0639: generated D1 calibration and fixture controls reject failed or incomplete receipts", async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  try {
    const worker = await loadReplayWorker("d1-control-receipts", null, 'return new Response("app");');
    const call = (route, DB, list) => worker.fetch(
      new Request("http://bench.local" + route, list === undefined ? {} : {
        method: "POST", body: JSON.stringify({ list }),
      }), { DB }, {});
    for (const n of [1, 17]) {
      let reads = 0;
      const r = await call("/__bench/d1?n=" + n, { prepare(sql) {
        assert.equal(sql, "SELECT 1 AS x");
        return { first: async () => { reads++; return { x: 1 }; } };
      } });
      assert.equal(r.status, 200);
      assert.equal(await r.text(), "ok");
      assert.equal(reads, n);
    }
    for (const suffix of ["", "?n=", "?n=0", "?n=2", "?n=-1", "?n=017", "?n=17.5", "?n=NaN", "?n=1000000000"]) {
      let reads = 0;
      const r = await call("/__bench/d1" + suffix, { prepare() { reads++; throw Error("unexpected D1 read"); } });
      assert.equal(r.status, 400, suffix);
      assert.equal(reads, 0);
    }
    for (const bad of [null, undefined, {}, { x: "1" }, { x: 0 }, { x: 2 }, "throw"]) {
      let reads = 0;
      const r = await call("/__bench/d1?n=17", { prepare: () => ({ first: async () => {
        if (++reads !== 4) return { x: 1 };
        if (bad === "throw") throw Error("provider rejected");
        return bad;
      } }) });
      assert.equal(r.status, 500);
      assert.notEqual(await r.text(), "ok");
      assert.equal(reads, 4);
    }
    const list = [{ sql: "INSERT INTO t VALUES (?)", params: [1] }, { sql: "DELETE FROM t WHERE id=?", params: [2] }];
    for (const bad of [null, undefined, [], [{ success: true }], [{ success: true }, { success: true }, { success: true }],
      [{ success: false }, { success: true }], [{ success: true }, null], [{ success: "true" }, { success: true }],
      Array(2), "throw", [{ success: true }, { success: true }]]) {
      let batches = 0, prepared = 0;
      const r = await call("/__bench/exec", {
        prepare: sql => ({ bind: (...params) => { prepared++; return { sql, params }; } }),
        batch: async stmts => {
          batches++;
          assert.deepEqual(stmts, list);
          if (bad === "throw") throw Error("provider rejected");
          return bad;
        },
      }, list);
      const good = Array.isArray(bad) && bad.length === 2 && Array.from(bad).every(x => x?.success === true);
      assert.equal(r.status, good ? 200 : 500);
      assert.equal((await r.text()) === "ok", good);
      assert.equal(batches, 1);
      assert.equal(prepared, 2);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
  }
});

test("MIG-0639 / #918: lazy operation-mode KV workload catalog has exact UTF-8 sizes and strict banner receipts", () => {
  const ids = operationModeMirrorFixtureCases();
  assert.equal(ids.length, 85);
  assert.equal(new Set(ids).size, 85);
  for (const shape of ["dense-string-array", "mixed-string-array", "malformed-string-array"]) {
    assert.equal(ids.filter(id => id.startsWith(shape + ":")).length, 6, shape);
  }
  for (const id of ids) {
    const f = buildOperationModeMirrorFixture(id);
    let parsed;
    try { parsed = JSON.parse(f.raw); } catch { parsed = null; }
    assert.equal(parsed !== null && Number.isFinite(parsed.updated_at), f.valid, id);
    assert.equal(Buffer.byteLength(f.raw, "utf8"), f.bytes, id);
    if (id === "canonical") {
      assert.equal(f.bytes, 3062);
      assert.equal(parsed.reason.length, 500);
      assert.deepEqual(Object.keys(parsed), ["mode", "reason", "updated_at"]);
    } else {
      assert.equal(f.bytes, Number(id.split(":")[1]), id);
    }
    if (f.valid) {
      assert.equal(parsed.mode, f.expected.mode, id);
      assert.equal(parsed.updated_at, f.updatedAt, id);
      const reason = f.bytes <= 65536 && typeof parsed.reason === "string" && parsed.reason.length <= 2048 ? parsed.reason : null;
      assert.equal(reason, f.expected.reason, id);
    } else {
      assert.deepEqual(f.expected, { mode: "normal", reason: null }, id);
    }
    const body = JSON.stringify(f.expected);
    const receipt = { status: 200, d1: 0, kvGets: 1, kvPuts: 0, kvDeletes: 0,
      bytes: Buffer.byteLength(body), body, contentType: "application/json; charset=UTF-8", cacheControl: "no-store" };
    assert.equal(operationModeBannerReceiptMismatch(f, receipt, "miss"), false, id);
    assert.equal(operationModeBannerReceiptMismatch(f, receipt, "expiry"), false, id);
    assert.equal(operationModeBannerReceiptMismatch(f, { ...receipt, kvGets: 0 }, "hit"), false, id);
    const wrongBody = JSON.stringify({ ...f.expected, extra: true });
    for (const bad of [{ status: 503 }, { kvGets: 0 }, { d1: 1 }, { kvPuts: 1 }, { kvDeletes: 1 },
      { cacheControl: "public" }, { contentType: "text/plain" }, { bytes: receipt.bytes + 1 },
      { kvGets: undefined }, { d1: undefined }, { body: wrongBody, bytes: Buffer.byteLength(wrongBody) }]) {
      assert.equal(operationModeBannerReceiptMismatch(f, { ...receipt, ...bad }, "miss"), true, id);
    }
    assert.equal(operationModeBannerReceiptMismatch(f, receipt, "hit"), true, id);
    assert.equal(operationModeBannerReceiptMismatch(f, receipt, "unknown"), true, id);
  }
  assert.throws(() => buildOperationModeMirrorFixture("plain-reason:999999999"), /unknown/);
});

test("MIG-0639: benchmark control provenance requires canonical Worker build and request ordinal", () => {
  const good = new Response("ok", { headers: { "x-bench-build": "b7", "x-bench-request": "7" } });
  assert.deepEqual(benchmarkControlProvenance(good, "seed"), { workerBuild: "b7", requestOrdinal: 7 });
  assert.deepEqual(benchmarkControlProvenance(good, "seed", "b7"), { workerBuild: "b7", requestOrdinal: 7 });
  // Canonical but stale/future generations must not certify control or measured requests.
  for (const operation of ["control PUT /__bench/r2", "control POST /__bench/script", "measured benchmark request"]) {
    for (const expected of ["b6", "b8", "b0"]) {
      assert.throws(() => benchmarkControlProvenance(good, operation, expected), /unexpected worker generation/);
    }
  }
  // A canonical same-build receipt can still be from a reset or an extra request.
  assert.deepEqual(benchmarkControlProvenance(good, "measure", "b7", 7), { workerBuild: "b7", requestOrdinal: 7 });
  for (const operation of ["control POST /__bench/script", "measured benchmark request"]) {
    for (const expected of [1, 6, 8, 99, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => benchmarkControlProvenance(good, operation, "b7", expected), /discontinuous worker request ordinal/);
    }
  }
  const invalid = [
    { "x-bench-request": "1" },
    { "x-bench-build": "", "x-bench-request": "1" },
    { "x-bench-build": "b7", "x-bench-request": "0" },
    { "x-bench-build": "b7", "x-bench-request": "01" },
    { "x-bench-build": "b7", "x-bench-request": "1e2" },
    { "x-bench-build": "b7", "x-bench-request": "1.0" },
    { "x-bench-build": "b7", "x-bench-request": "9007199254740992" },
    { "x-bench-build": "b 7", "x-bench-request": "1" },
  ];
  for (const headers of invalid) {
    assert.throws(() => benchmarkControlProvenance(new Response("ok", { headers }), "seed"), /canonical worker provenance/);
  }
});

test("MIG-0639: worker request tracker requires a fresh anchor and retains it across invalid receipts", () => {
  const tracker = createBenchmarkRequestTracker();
  const response = (build, ordinal) => new Response("ok", {
    headers: { "x-bench-build": build, "x-bench-request": String(ordinal) },
  });
  const accept = (build, ordinal, expected = build) =>
    tracker.accept(response(build, ordinal), "measure", expected);
  const anchor = (build, ordinal, expected = build) =>
    tracker.anchor(response(build, ordinal), "readiness", expected);
  assert.throws(() => accept("b0", 1), /missing worker generation anchor/);
  assert.throws(() => anchor("b9", 7, "b0"), /unexpected worker generation/);
  assert.throws(() => anchor("b0", 0), /canonical worker provenance/);
  assert.throws(() => accept("b0", 1), /missing worker generation anchor/);
  assert.deepEqual(anchor("b0", 5), { workerBuild: "b0", requestOrdinal: 5 });
  for (const ordinal of [1, 4, 5, 7, 20]) {
    assert.throws(() => accept("b0", ordinal), /discontinuous worker request ordinal/);
  }
  assert.throws(() => accept("b1", 6, "b0"), /unexpected worker generation/);
  assert.throws(() => accept("b1", 6), /missing worker generation anchor/);
  assert.throws(() => anchor("b9", 2, "b1"), /unexpected worker generation/);
  assert.deepEqual(accept("b0", 6), { workerBuild: "b0", requestOrdinal: 6 });
  assert.throws(() => accept("b1", 7), /missing worker generation anchor/);
  assert.deepEqual(anchor("b1", 3), { workerBuild: "b1", requestOrdinal: 3 });
  assert.throws(() => accept("b0", 7), /missing worker generation anchor/);
  assert.deepEqual(accept("b1", 4), { workerBuild: "b1", requestOrdinal: 4 });
  // A cold receipt can be retained even with ordinal >1, so the separate
  // cold-acceptance gate can report the actual failed first-fetch evidence.
  assert.deepEqual(anchor("b2", 2), { workerBuild: "b2", requestOrdinal: 2 });
  assert.throws(() => accept("b2", 2), /discontinuous worker request ordinal/);
  assert.deepEqual(accept("b2", 3), { workerBuild: "b2", requestOrdinal: 3 });
  const separate = createBenchmarkRequestTracker();
  assert.throws(() => separate.accept(response("b2", 4), "measure", "b2"), /missing worker generation anchor/);
  assert.deepEqual(accept("b2", 4), { workerBuild: "b2", requestOrdinal: 4 });
  assert.deepEqual(anchor("b3", Number.MAX_SAFE_INTEGER), { workerBuild: "b3", requestOrdinal: Number.MAX_SAFE_INTEGER });
  assert.throws(() => accept("b3", Number.MAX_SAFE_INTEGER), /discontinuous worker request ordinal/);
});

test("MIG-0639: Worker stamps control responses with monotonically increasing provenance", async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  try {
    const worker = await loadReplayWorker("control-provenance", null, 'return new Response("unused");');
    const first = await worker.fetch(new Request("http://bench.local/__bench/ping"), {}, {});
    assert.deepEqual(benchmarkControlProvenance(first, "ping"), { workerBuild: "control-provenance", requestOrdinal: 1 });
    const second = await worker.fetch(new Request("http://bench.local/__bench/noop"), {}, {});
    assert.deepEqual(benchmarkControlProvenance(second, "noop"), { workerBuild: "control-provenance", requestOrdinal: 2 });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
  }
});
test("MIG-0639: generated Worker gaps cannot certify ordinary requests after overlapping or failed controls", async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  try {
    for (const overlaps of [1, 2, 4]) {
      const build = "ordinal-overlap-" + overlaps;
      const worker = await loadReplayWorker(build, null, 'return new Response("unused");');
      const tracker = createBenchmarkRequestTracker();
      const call = (route, init, env = {}) =>
        worker.fetch(new Request("http://bench.local" + route, init), env, {});
      const first = await call("/__bench/ping");
      assert.deepEqual(tracker.anchor(first, "readiness", build), { workerBuild: build, requestOrdinal: 1 });
      assert.deepEqual(tracker.accept(await call("/__bench/noop"), "measure", build), { workerBuild: build, requestOrdinal: 2 });
      let release, enter;
      const held = new Promise(resolve => { release = resolve; });
      const entered = new Promise(resolve => { enter = resolve; });
      const pending = call("/__bench/r2", { method: "PUT", body: "fixture" }, {
        BUCKET: { async put() { enter(); await held; } },
      });
      const rejected = assert.rejects(pending, /concurrent worker request/);
      try {
        await Promise.race([entered, rejected.then(() => { throw Error("control ended before entering barrier"); })]);
        for (let i = 0; i < overlaps; i++) {
          await assert.rejects(call("/__bench/noop"), /concurrent worker request/);
        }
      } finally {
        release();
        await rejected;
      }
      const gap = await call("/__bench/ping");
      assert.equal(gap.status, 200);
      assert.equal(gap.headers.get("x-bench-request"), String(4 + overlaps));
      assert.throws(() => tracker.accept(gap, "control", build), /discontinuous worker request ordinal/);
      const later = await call("/__bench/noop");
      assert.equal(later.headers.get("x-bench-request"), String(5 + overlaps));
      assert.throws(() => tracker.accept(later, "measure", build), /discontinuous worker request ordinal/);

      // Only an explicit new readiness anchor can certify the replacement.
      const nextBuild = build + "-replacement";
      const replacement = await loadReplayWorker(nextBuild, null, 'return new Response("unused");');
      const next = await replacement.fetch(new Request("http://bench.local/__bench/ping"), {}, {});
      assert.throws(() => tracker.accept(next, "measure", nextBuild), /missing worker generation anchor/);
      assert.deepEqual(tracker.anchor(next, "readiness", nextBuild), { workerBuild: nextBuild, requestOrdinal: 1 });
      const good = await replacement.fetch(new Request("http://bench.local/__bench/noop"), {}, {});
      assert.deepEqual(tracker.accept(good, "measure", nextBuild), { workerBuild: nextBuild, requestOrdinal: 2 });
      assert.throws(() => tracker.accept(gap, "measure", nextBuild), /unexpected worker generation/);
    }

    const build = "ordinal-failed-registration";
    const worker = await loadReplayWorker(build, null, 'return new Response("unused");');
    const tracker = createBenchmarkRequestTracker();
    const call = (route, init) => worker.fetch(new Request("http://bench.local" + route, init), {}, {});
    tracker.anchor(await call("/__bench/ping"), "readiness", build);
    const rejected = await call("/__bench/script", { method: "POST", body: "not JSON" });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.get("x-bench-request"), "2");
    // The host must not consume a failed control as an accepted measurement.
    const gap = await call("/__bench/noop");
    assert.equal(gap.headers.get("x-bench-request"), "3");
    assert.throws(() => tracker.accept(gap, "measure", build), /discontinuous worker request ordinal/);
    const later = await call("/__bench/noop");
    assert.equal(later.headers.get("x-bench-request"), "4");
    assert.throws(() => tracker.accept(later, "measure", build), /discontinuous worker request ordinal/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
  }
});

test("MIG-0639 / #918 native KV diagnostic transport: seed, exact read receipt, cache hit, failure and isolation", async () => {
  const sha256 = async raw => createHash("sha256").update(raw, "utf8").digest("hex");
  const fixture = buildOperationModeMirrorFixture("malformed-tail:65537");
  let stored = null, cached = false, actualGets = 0, actualPuts = 0, failGet = false;
  const probe = createOperationModeKvProbe(() => { cached = false; }, sha256);
  const native = {
    async put(key, raw) { assert.equal(key, "operation_mode:mirror"); actualPuts++; stored = raw; },
    async get(key, options) { assert.equal(this, native); assert.equal(key, "operation_mode:mirror"); assert.deepEqual(options, { cacheTtl: 30 }); actualGets++; if (failGet) throw Error("provider failure"); return stored; },
  };
  const env = { KV: native, DB: { prepare() { throw Error("must not reach native D1"); } } };
  const request = (pathname, method = "GET", body, headers) => new Request("http://bench.local" + pathname, { method, body, headers });
  const dispatch = async (_request, bindings) => {
    if (!cached) {
      try { await bindings.KV.get("operation_mode:mirror", { cacheTtl: 30 }); } catch {}
      cached = true;
    }
    return Response.json(fixture.expected, { headers: { "cache-control": "no-store" } });
  };
  assert.equal(await probe(request("/unrelated"), env, 1, dispatch), null);
  const seedResponse = await probe(request("/__bench/operation-mode-kv-seed?reset=1", "PUT", fixture.raw), env, 2, dispatch);
  const seed = { ...(await seedResponse.json()), workerBuild: "transport", requestOrdinal: 2 };
  assert.deepEqual(seed, { bytes: fixture.bytes, sha256: await sha256(fixture.raw), reset: true, workerBuild: "transport", requestOrdinal: 2 });
  assert.equal(actualPuts, 1);
  assert.equal(stored, fixture.raw);
  assert.equal(actualGets, 0);
  const banner = "/api/operation-mode/banner", receiptPath = "/__bench/operation-mode-kv-receipt?request=";
  const measure = async (ordinal, phase, handler = dispatch) => {
    const response = await probe(request(banner), env, ordinal, handler);
    const body = await response.text();
    const result = await probe(request(receiptPath + ordinal), env, ordinal + 1, dispatch);
    assert.equal(result.status, 200);
    const evidence = { ...(await result.json()), workerBuild: "transport", requestOrdinal: ordinal, receiptWorkerBuild: "transport", receiptRequestOrdinal: ordinal + 1 };
    const receipt = { ...evidence, status: response.status, body, bytes: Buffer.byteLength(body), cacheControl: response.headers.get("cache-control"), contentType: response.headers.get("content-type") };
    return { evidence, mismatch: operationModeBannerReceiptMismatch(fixture, receipt, phase) || operationModeKvEvidenceMismatch(fixture, seed, evidence, ordinal, phase) };
  };
  assert.equal((await measure(3, "miss")).mismatch, false);
  assert.equal(actualGets, 1);
  assert.equal((await measure(5, "hit")).mismatch, false);
  assert.equal(actualGets, 1);
  assert.equal((await probe(request(receiptPath + 3), env, 7, dispatch)).status, 409, "receipt is one-use");
  cached = false; failGet = true;
  const failed = await measure(8, "miss");
  assert.equal(failed.evidence.kvGetFailures, 1);
  assert.equal(failed.mismatch, true, "normal 200 from caught KV failure is not a passing malformed-input sample");
  failGet = false;
  cached = false;
  const wrong = await measure(10, "miss", async (req, bindings) => {
    try { await bindings.DB.prepare("SELECT 1"); } catch {}
    try { await bindings.KV.get("wrong", { cacheTtl: 30 }); } catch {}
    return Response.json(fixture.expected, { headers: { "cache-control": "no-store" } });
  });
  assert.equal(wrong.evidence.d1, 1);
  assert.equal(wrong.evidence.kvGetFailures, 1);
  assert.equal(wrong.mismatch, true);
  assert.equal((await probe(request(banner, "GET", undefined, { "x-bench-script": "cold" }), env, 12, dispatch)).status, 400);
  assert.equal((await probe(request(receiptPath + 12), env, 13, dispatch)).status, 409);
  assert.ok(!workerSource("default").includes("nativeKvProbe"), "default 163-scenario worker remains uninstrumented");
  const enabled = workerSource("kv", null, { operationModeKv: true });
  assert.match(enabled, /resetOperationModeCachesForTests/);
  assert.match(enabled, /nativeKvProbe\(request, env, ordinal,/);
});

test("MIG-0639 native KV diagnostic pins the separate #918 scanner source blob", () => {
  assert.equal(operationModeScannerBlobSha("hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
  assert.equal(EXPECTED_OPERATION_MODE_SCANNER_BLOB_SHA, "b5e4cc9bc8979f3ef429f7cb1f632e409b653faf");
  assert.throws(() => assertOperationModeScannerSource("hello\n"), /pinned #918 scanner source/);
});
test("MIG-0639 native KV CLI requires an explicit workload and native sim; default stays unchanged", () => {
  assert.equal(parseArgs([]).operationModeKv, false);
  const flags = ["--d1", "sim", "--operation-mode-kv", "plain-reason:65537"];
  const o = parseArgs(flags);
  assert.equal(o.operationModeKv, true);
  assert.equal(o.operationModeKvCase, "plain-reason:65537");
  for (const invalid of [["--operation-mode-kv", "canonical"], [...flags, "--only", "MIG-0661"],
    [...flags, "--mode", "inproc"], [...flags, "--include-pending"], [...flags, "--operation-mode-kv", "canonical"],
    [...flags, "--samples", "0"], [...flags, "--cold-samples", "0"],
    ["--d1", "sim", "--operation-mode-kv", "unknown"]]) {
    assert.throws(() => parseArgs(invalid), /KV diagnostic|operation-mode-kv/);
  }
});

test("MIG-0639 native KV runner separates reset miss, warm hit, elapsed expiry and true cold; fails closed", async () => {
  const fixture = buildOperationModeMirrorFixture("malformed-tail:65537");
  const body = JSON.stringify(fixture.expected), sha = "a".repeat(64);
  const opts = { samples: 2, warmup: 1, coldSamples: 2, skipCold: false };
  function fake({ early = false, bad = null, discontinuity = null, atRound = 2, fault = null, baselineAt = null, closeFail = false, badBaselineAt = null, badBaseline = null } = {}) {
    let t = 0, build = 0, ordinal = 0, phase = 0, seeds = 0, round = 0;
    let coldRound = -1, baselineRuns = 0, closes = 0;
    const fail = () => { throw new Error("synthetic private exception marker"); };
    const maybeFail = (stage, i) => { if (fault?.stage === stage && fault.round === i) fail(); };
    const make = kind => {
      ordinal += 1;
      const n = ordinal;
      const workerBuild = "b" + build;
      ordinal += 1; // receipt GET immediately follows the measured banner request
      t++;
      const gets = kind === "hit" ? 0 : 1;
      const nativeKv = { ordinal: n, workerBuild, requestOrdinal: n, receiptWorkerBuild: workerBuild, receiptRequestOrdinal: n + 1,
        d1: 0, kvGets: gets, kvPuts: 0, kvDeletes: 0, kvOther: 0, kvGetFailures: 0,
        readBytes: gets ? fixture.bytes : null, readSha256: gets ? sha : null, body,
        cacheControl: "no-store", contentType: "application/json" };
      if (bad === "large-body") nativeKv.body = "日".repeat(65536);
      if (bad === "receipt-build") nativeKv.receiptWorkerBuild = "other";
      if (bad === "receipt-ordinal") nativeKv.receiptRequestOrdinal = n + 2;
      if (bad === kind) nativeKv.readSha256 = "b".repeat(64);
      return { cpuMs: 1, status: 200, bytes: Buffer.byteLength(body), workerBuild, requestOrdinal: n, nativeKv };
    };
    const target = {
      seedOperationModeKv: async (_fixture, { reset }) => {
        if (reset) {
          phase = 0;
          if (++round === atRound) {
            if (discontinuity === "build") { build++; ordinal = 0; }
            if (discontinuity === "reset") ordinal = 0;
            if (discontinuity === "extra") ordinal++;
            if (discontinuity === "jump") ordinal += 9;
          }
        }
        if (!reset) coldRound++;
        maybeFail(reset ? "warm-seed" : "cold-seed", reset ? round - 1 : coldRound);
        ordinal++; seeds++;
        const seed = { bytes: fixture.bytes, sha256: sha, reset, workerBuild: "b" + build, requestOrdinal: ordinal };
        if (bad === "seed-build" || (!reset && bad === "cold-seed-build")) seed.workerBuild = "";
        if (bad === "seed-ordinal" || (!reset && bad === "cold-seed-ordinal")) seed.requestOrdinal = 0;
        return seed;
      },
      record: async () => null,
      close: async () => { closes++; if (closeFail) fail(); },
      run: async spec => {
        if (!spec.operationModeKv) {
          if (++baselineRuns === baselineAt) fail();
          ordinal++;
          return { status: 200, bytes: 2, cpuMs: 1, bodyHash: createHash("sha256").update("ok").digest("hex"),
            d1: 0, d1RowsReturned: null, d1PerQueryRows: [], ...(baselineRuns === badBaselineAt ? badBaseline : {}) };
        }
        const kind = ["miss", "hit", "expiry"][phase++];
        maybeFail("warm-" + kind, round - 1);
        return make(kind);
      },
      runFirstRequest: async () => {
        maybeFail("cold-request", coldRound);
        build++; ordinal = 0;
        const result = make("miss");
        return { ...result, coldGeneration: result.workerBuild, coldProcessId: build, isFirstIsolateRequest: bad !== "cold" };
      },
    };
    target.resolutionMs = .1;
    return { target, clock: () => t, pause: async ms => { maybeFail("warm-expiry-wait", round - 1); t += early ? 100 : ms; },
      seeds: () => seeds, baselineRuns: () => baselineRuns, closes: () => closes };
  }
  const m = fake();
  const out = await collectOperationModeKvSamples(m.target, fixture, opts, m);
  assert.equal(out.stopReason, null);
  assert.deepEqual(out.samples.map(r => r.kind), ["miss","hit","expiry","miss","hit","expiry","cold","cold"]);
  assert.ok(out.samples.every(r => !r.unexpected));
  assert.equal(m.seeds(), 5);
  // The persisted artifact must allow a reviewer to replay the predicates
  // and link warmups to measured rounds without trusting "unexpected:false".
  const saved = JSON.parse(JSON.stringify(out));
  assert.deepEqual(saved.warmupReceipts.map(r => r.kind), ["miss", "hit", "expiry"]);
  const all = [...saved.warmupReceipts, ...saved.samples];
  for (const row of all) {
    const evidence = { ...row, ...row.receipt };
    assert.equal(row.provenanceValid, true);
    assert.equal(row.receipt.bodyOmitted, false);
    assert.equal(row.receipt.body, body);
    assert.equal(operationModeBannerReceiptMismatch(fixture, evidence, row.kind === "cold" ? "miss" : row.kind), false);
    assert.equal(operationModeKvEvidenceMismatch(fixture, row.seed, evidence, row.requestOrdinal, row.kind), false);
    assert.equal(Object.hasOwn(row.seed, "raw"), false);
    if (row.kind === "cold") {
      assert.equal(row.coldGeneration, row.workerBuild);
      assert.equal(row.reportedFirstIsolateRequest, true);
    }
  }
  assert.equal(saved.warmupReceipts.at(-1).requestOrdinal + 2, saved.samples[0].seed.requestOrdinal);
  const tampered = { ...saved.samples[0], ...saved.samples[0].receipt, receiptRequestOrdinal: 99 };
  assert.equal(operationModeKvEvidenceMismatch(fixture, saved.samples[0].seed, tampered, saved.samples[0].requestOrdinal, "miss"), true);
  const oversized = fake({ bad: "large-body" });
  const rejected = await collectOperationModeKvSamples(oversized.target, fixture, opts, oversized);
  assert.equal(rejected.stopReason, "STOP_RECEIPT");
  assert.equal(rejected.warmupReceipts.length, 1);
  assert.equal(rejected.warmupReceipts[0].receipt.body, null);
  assert.equal(rejected.warmupReceipts[0].receipt.bodyOmitted, true);
  assert.deepEqual(rejected.warmupFailures, rejected.warmupReceipts);
  assert.ok(out.samples.filter(r => r.kind === "expiry").every(r => r.elapsedMs >= 30000));
  assert.ok(out.samples.filter(r => r.kind === "cold").every(r => r.isFirstIsolateRequest && r.requestOrdinal === 1));
  for (const input of [{ bad: "miss" }, { bad: "hit" }, { bad: "expiry" }, { bad: "seed-build" }, { bad: "seed-ordinal" }, { bad: "receipt-build" }, { bad: "receipt-ordinal" }, { early: true }]) {
    const f = fake(input), r = await collectOperationModeKvSamples(f.target, fixture, opts, f);
    assert.equal(r.stopReason, "STOP_RECEIPT");
    assert.equal(r.warmupFailures.length, 1);
    assert.equal(r.samples.length, 0);
  }
  const f = fake({ bad: "cold" });
  assert.equal((await collectOperationModeKvSamples(f.target, fixture, opts, f)).stopReason, "STOP_COLD");
  const coldSeed = fake({ bad: "cold-seed-build" });
  assert.equal((await collectOperationModeKvSamples(coldSeed.target, fixture, opts, coldSeed)).stopReason, "STOP_COLD");
  const coldSeedOrdinal = fake({ bad: "cold-seed-ordinal" });
  assert.equal((await collectOperationModeKvSamples(coldSeedOrdinal.target, fixture, opts, coldSeedOrdinal)).stopReason, "STOP_COLD");
  // A discontinuity between rounds is just as invalid as one inside a round.
  // Cover both warmup-to-warmup and warmup-to-measurement/measurement-to-measurement.
  for (const warmup of [1, 2]) {
    for (const atRound of [2, 3]) {
      for (const discontinuity of ["build", "reset", "extra", "jump"]) {
        const input = fake({ discontinuity, atRound });
        const r = await collectOperationModeKvSamples(input.target, fixture, { ...opts, warmup }, input);
        assert.equal(r.stopReason, "STOP_RECEIPT");
        assert.equal(r.warmupFailures.length, atRound <= warmup ? 1 : 0);
        const previousMeasured = Math.max(0, atRound - 1 - warmup);
        assert.equal(r.samples.length, 3 * previousMeasured + (atRound > warmup ? 1 : 0));
        const failure = atRound <= warmup ? r.warmupFailures[0] : r.samples.at(-1);
        assert.equal(failure.kind, "miss");
        assert.equal(failure.unexpected, true);
      }
    }
  }
  // Preserve real completed receipts, never a fake receipt for the failed call.
  const faults = [];
  for (let round = 0; round < 3; round++) {
    for (const [stage, completed] of [["warm-seed",0],["warm-miss",0],["warm-hit",1],["warm-expiry-wait",2],["warm-expiry",2]]) {
      faults.push({ stage, round, completed: 3 * round + completed });
    }
  }
  for (let round = 0; round < 2; round++) {
    for (const stage of ["cold-seed","cold-request"]) faults.push({ stage, round, completed: 9 + round });
  }
  const baseline = { kinds: Object.fromEntries(["normal","limit","invalid"].map(k => [k, () => ({ expect: [200] })])) };
  for (const { stage, round, completed } of faults) {
    const f = fake({ fault: { stage, round } });
    const result = await runOperationModeKvDiagnostic(f.target, baseline, fixture, opts, f);
    const r = result.collected;
    assert.equal(r.stopReason, "STOP_EXCEPTION");
    assert.deepEqual(r.failure, { stage, round });
    assert.equal(r.warmupReceipts.length, Math.min(3, completed));
    assert.equal(r.samples.length, Math.max(0, completed - 3));
    assert.equal(r.warmupFailures.length, 0);
    assert.equal(f.baselineRuns(), 9, "no post-baseline on broken collector");
    assert.equal(f.closes(), 1);
    assert.equal(result.baseline.preRows.length, 6);
    assert.equal(result.baseline.post, null);
    const saved = JSON.parse(JSON.stringify(result));
    assert.equal(JSON.stringify(saved).includes("synthetic private exception marker"), false);
    for (const row of [...saved.collected.warmupReceipts, ...saved.collected.samples]) {
      const e = { ...row, ...row.receipt };
      assert.equal(operationModeKvEvidenceMismatch(fixture, row.seed, e, row.requestOrdinal, row.kind), false);
      assert.equal(operationModeBannerReceiptMismatch(fixture, e, row.kind === "cold" ? "miss" : row.kind), false);
    }
    const summary = summarizeOperationModeKvDiagnostic(r, result.baseline.pre, result.baseline.post, opts, .1, "linux");
    assert.equal(summary.verdict, "STOP_EXCEPTION");
    assert.equal(summary.migrationAcceptance, false);
    assert.equal(summary.productionAcceptance, false);
  }
  const normal = fake(), normalReport = await runOperationModeKvDiagnostic(normal.target, baseline, fixture, opts, normal);
  assert.equal(normalReport.collected.stopReason, null);
  assert.equal(normalReport.baseline.pre.quiet, true);
  assert.equal(normalReport.baseline.post.quiet, true);
  assert.equal(normalReport.baseline.preRows.length, 6);
  assert.equal(normalReport.baseline.postRows.length, 6);
  assert.equal(normalReport.collected.samples.length, 8);
  assert.equal(normalReport.collected.warmupReceipts.length, 3);
  assert.equal(normal.closes(), 1);
  // A complete simulated campaign must pass through the actual collector and
  // summary, not just a fabricated array with the declared warmup count.
  const completeOpts = { samples: 50, warmup: 10, coldSamples: 50, skipCold: false };
  const complete = fake();
  const completeReport = await runOperationModeKvDiagnostic(complete.target, baseline, fixture, completeOpts, complete);
  const receipt = JSON.parse(JSON.stringify(completeReport));
  const summarizeReport = collected => summarizeOperationModeKvDiagnostic(collected, receipt.baseline.pre,
    receipt.baseline.post, completeOpts, .1, "linux");
  assert.equal(receipt.collected.stopReason, null);
  assert.equal(receipt.collected.warmupReceipts.length, 30);
  assert.equal(receipt.collected.samples.length, 200);
  assert.equal(receipt.baseline.preRows.length, 150);
  assert.equal(receipt.baseline.postRows.length, 150);
  assert.equal(receipt.baseline.preWarmups.length, 30);
  assert.equal(receipt.baseline.postWarmups.length, 30);
  assert.equal(receipt.baseline.pre.warmup.valid, true);
  assert.equal(receipt.baseline.post.warmup.valid, true);
  assert.equal(complete.closes(), 1);
  assert.equal(summarizeReport(receipt.collected).verdict, "LOCAL_DIAGNOSTIC_WITHIN_S2");
  assert.equal(summarizeReport({ ...receipt.collected, warmupReceipts: [] }).verdict, "STOP_RECEIPT");
  assert.equal(summarizeReport({ ...receipt.collected, warmupReceipts: receipt.collected.warmupReceipts.slice(1) }).verdict, "STOP_RECEIPT");
  // Baseline warmups are evidence, not measured noise. A returned fault
  // must not disappear merely because all subsequent measurements succeed.
  const perKind = completeOpts.warmup + completeOpts.samples;
  for (const stage of ["pre", "post"]) {
    for (let kind = 0; kind < 3; kind++) {
      const first = (stage === "post" ? 3 * perKind : 0) + kind * perKind + 1;
      for (const badBaseline of [{ status: 503 }, { replayStatusMismatch: true },
        { replayRowsMismatch: true }, { responseBodyMismatch: true }, { cpuMs: NaN }]) {
        const f = fake({ badBaselineAt: first, badBaseline });
        const report = await runOperationModeKvDiagnostic(f.target, baseline, fixture, completeOpts, f);
        const b = report.baseline[stage];
        const rows = report.baseline[stage === "pre" ? "preWarmups" : "postWarmups"];
        assert.equal(rows.length, 30);
        assert.equal(b.warmup.valid, false);
        assert.equal(b.quiet, false);
        assert.equal(b.max, 1);
        assert.equal(report.collected.samples.length, stage === "pre" ? 0 : 200);
        assert.equal(summarizeOperationModeKvDiagnostic(report.collected, report.baseline.pre,
          report.baseline.post, completeOpts, .1, "linux").verdict, "STOP_BASELINE");
        assert.equal(f.closes(), 1);
      }
      // A measured 503 still fails without falsely invalidating the warmups.
      const f = fake({ badBaselineAt: first + completeOpts.warmup, badBaseline: { status: 503 } });
      const report = await runOperationModeKvDiagnostic(f.target, baseline, fixture, completeOpts, f);
      assert.equal(report.baseline[stage].warmup.valid, true);
      assert.equal(report.baseline[stage].quiet, false);
      assert.equal(summarizeOperationModeKvDiagnostic(report.collected, report.baseline.pre,
        report.baseline.post, completeOpts, .1, "linux").verdict, "STOP_BASELINE");
    }
  }
  // A 200 from a different response is not a no-op CPU noise receipt.
  // Missing D1 metadata is not an observed zero statement count.
  const noopHash = createHash("sha256").update("ok").digest("hex");
  for (const key of ["preRows", "postRows", "preWarmups", "postWarmups"]) {
    assert.ok(receipt.baseline[key].every(row => row.bodyHash === noopHash && row.bytes === 2
      && row.d1 === 0 && row.d1RowsReturned === null && row.d1PerQueryRows.length === 0));
  }
  for (const stage of ["pre", "post"]) {
    for (let kind = 0; kind < 3; kind++) {
      const first = (stage === "post" ? 3 * perKind : 0) + kind * perKind + 1;
      for (const warmup of [true, false]) {
        for (const badBaseline of [{ bytes: 3 }, { bodyHash: "a".repeat(64) }, { bodyHash: undefined },
          { d1: 1 }, { d1: undefined }, { d1RowsReturned: 1 }, { d1RowsReturned: undefined },
          { d1PerQueryRows: [0] }, { d1PerQueryRows: undefined }]) {
          const f = fake({ badBaselineAt: first + (warmup ? 0 : completeOpts.warmup), badBaseline });
          const report = await runOperationModeKvDiagnostic(f.target, baseline, fixture, completeOpts, f);
          const b = report.baseline[stage];
          assert.equal(b.quiet, false);
          assert.equal(b.warmup.valid, !warmup);
          assert.equal(report.collected.samples.length, stage === "pre" ? 0 : 200);
          assert.equal(summarizeOperationModeKvDiagnostic(report.collected, report.baseline.pre,
            report.baseline.post, completeOpts, .1, "linux").verdict, "STOP_BASELINE");
          assert.equal(f.closes(), 1);
        }
      }
    }
  }
  const slowWarmup = fake({ badBaselineAt: 1, badBaseline: { cpuMs: 50 } });
  const slow = await runOperationModeKvDiagnostic(slowWarmup.target, baseline, fixture, completeOpts, slowWarmup);
  assert.equal(slow.baseline.pre.warmup.max, 50);
  assert.equal(slow.baseline.pre.warmup.valid, true);
  assert.equal(slow.baseline.pre.max, 1);
  assert.equal(slow.baseline.pre.quiet, true);
  assert.equal(summarizeOperationModeKvDiagnostic(slow.collected, slow.baseline.pre,
    slow.baseline.post, completeOpts, .1, "linux").verdict, "LOCAL_DIAGNOSTIC_WITHIN_S2");
  const generic = fake();
  const genericRows = await runScenario(generic.target, baseline, opts, { tagSeq: 0 });
  assert.equal(genericRows.length, 6);
  assert.ok(genericRows.every(row => !Object.hasOwn(row, "bodyHash")));
  assert.equal(generic.baselineRuns(), 9);
  for (const baselineAt of [1,2,3,4,9,10,11,12,13,18]) {
    const f = fake({ baselineAt, closeFail: true });
    const result = await runOperationModeKvDiagnostic(f.target, baseline, fixture, opts, f);
    const pre = baselineAt <= 9;
    const completed = (baselineAt - 1) % 9;
    const retained = Math.floor(completed / 3) * 2 + Math.max(0, completed % 3 - 1);
    assert.equal(result.collected.stopReason, "STOP_EXCEPTION");
    assert.deepEqual(result.collected.cliFailure, { stage: pre ? "pre-baseline" : "post-baseline" });
    assert.equal(result.collected.cleanupFailed, true);
    assert.equal(result.baseline.preRows.length, pre ? retained : 6);
    assert.equal(result.baseline.postRows.length, pre ? 0 : retained);
    const retainedWarmups = Math.floor(completed / 3) + (completed % 3 > 0 ? 1 : 0);
    assert.equal(result.baseline.preWarmups.length, pre ? retainedWarmups : 3);
    assert.equal(result.baseline.postWarmups.length, pre ? 0 : retainedWarmups);
    assert.equal(result.collected.samples.length, pre ? 0 : 8);
    assert.equal(f.closes(), 1);
  }
  for (const [input, stop] of [[{bad:"miss",closeFail:true},"STOP_RECEIPT"],[{bad:"cold",closeFail:true},"STOP_COLD"],[{closeFail:true},"STOP_EXCEPTION"]]) {
    const f = fake(input), result = await runOperationModeKvDiagnostic(f.target, baseline, fixture, opts, f);
    assert.equal(result.collected.stopReason, stop);
    assert.equal(result.collected.cleanupFailed, true);
    assert.equal(result.baseline.postRows.length, 6);
    assert.equal(f.closes(), 1);
  }

});

test("MIG-0639 native KV report provenance preserves completed receipts and fails closed", () => {
  const sha = "a".repeat(40), other = "b".repeat(40);
  const ok = stdout => () => ({ status: 0, signal: null, stdout });
  const good = ok(sha + "\n"), version = ok("4.0.0\n"), clean = ok("");
  const dirty = ok(" M private-path\n?? private-new-file\n");
  const failed = () => ({ status: 1, signal: null, stdout: sha });
  const timeout = () => ({ status: null, signal: "SIGKILL", stdout: sha });
  const throwing = () => { throw Error("private git error"); };
  const spawnError = () => ({ status: null, signal: null, stdout: null, error: Error("private spawn error") });
  const observe = (head = good, status = clean) => readBenchmarkSourceReceipt(head, status, ok(Buffer.from("H fixture\0")));
  const valid = observe();
  const samples = [{ kind: "miss", cpuMs: 1 }];
  for (const [start, end, readVersion, expected, prior] of [
    [valid, valid, version, [], null],
    [observe(ok("")), valid, version, ["git-start"], null],
    [valid, observe(ok(other)), version, ["git-head-changed"], null],
    [valid, observe(ok("")), version, ["git-end"], null],
    [valid, observe(ok("not-a-sha")), version, ["git-end"], null],
    [valid, observe(failed), version, ["git-end"], null],
    [valid, observe(timeout), version, ["git-end"], null],
    [valid, observe(throwing), version, ["git-end"], null],
    [valid, valid, spawnError, ["wrangler-version"], null],
    [valid, valid, ok(" "), ["wrangler-version"], null],
    [valid, valid, ok("x".repeat(65537)), ["wrangler-version"], null],
    [observe(ok("")), observe(ok("bad")), throwing, ["git-start", "git-end", "wrangler-version"], "STOP_RECEIPT"],
    [observe(good, dirty), valid, version, ["git-dirty-start"], null],
    [valid, observe(good, dirty), version, ["git-dirty-end"], null],
    [observe(good, dirty), observe(good, dirty), version, ["git-dirty-start", "git-dirty-end"], "STOP_COLD"],
    [observe(good, failed), observe(good, timeout), version, ["git-status-start", "git-status-end"], null],
    [observe(good, throwing), observe(good, spawnError), version, ["git-status-start", "git-status-end"], "STOP_BASELINE"],
    [observe(spawnError, dirty), observe(ok("bad"), timeout), spawnError,
      ["git-start", "git-end", "git-dirty-start", "git-status-end", "wrangler-version"], "STOP_EXCEPTION"],
  ]) {
    const warmupReceipts = [{ kind: "hit", cpuMs: 2 }];
    const collected = { samples, warmupReceipts, warmupFailures: [], stopReason: prior };
    const receipt = operationModeKvReportProvenance(collected, start, end, readVersion);
    assert.deepEqual(receipt.provenanceFailures, expected);
    assert.equal(receipt.reportProvenanceChecksPassed, expected.length === 0);
    assert.equal(collected.stopReason, prior ?? (expected.length ? "STOP_PROVENANCE" : null));
    assert.equal(collected.samples, samples);
    assert.equal(collected.warmupReceipts, warmupReceipts);
    assert.equal(JSON.stringify(receipt).includes("private"), false);
    assert.equal(receipt.commit, expected.some(x => x.startsWith("git-")) ? null : sha);
    assert.equal(receipt.commitAtStart, start.commit);
    assert.equal(receipt.commitAtEnd, end.commit);
    assert.equal(receipt.worktreeAtStart, start.worktree);
    assert.equal(receipt.worktreeAtEnd, end.worktree);
    assert.equal(receipt.wrangler, expected.includes("wrangler-version") ? null : "4.0.0");
  }
  // Real subprocess status, output and timeout, not just fabricated spawn receipts.
  const child = (code, timeout = 5000) => () => spawnSync(process.execPath, ["-e", code], { encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
  assert.equal(readOperationModeKvCommit(child(`console.log(${JSON.stringify(sha)})`)), sha);
  assert.equal(readOperationModeKvCommit(child(`console.log(${JSON.stringify(sha)}); process.exitCode=1`)), null);
  assert.equal(readOperationModeKvCommit(child(`console.log(${JSON.stringify(sha)}); setInterval(()=>{},1000)`, 500)), null);
  assert.equal(readOperationModeKvCommit(child(`process.stdout.write('x'.repeat(100000))`)), null);
});

test("MIG-0639 generic report provenance retains diagnostics and rejects invalid source receipts", () => {
  const sha = "a".repeat(40), other = "b".repeat(40);
  const ok = stdout => () => ({ status: 0, signal: null, stdout });
  const good = ok(sha + "\n"), clean = ok(""), version = ok("4.0.0\n");
  const dirty = ok(" M private-path\n"), invalid = ok("not-a-sha");
  const failed = () => ({ status: 1, signal: null, stdout: sha });
  const timeout = () => ({ status: null, signal: "SIGKILL", stdout: sha });
  const throwing = () => { throw Error("private subprocess detail"); };
  const spawnError = () => ({ status: null, signal: null, stdout: null, error: Error("private error") });
  const observe = (head, status = clean) => readBenchmarkSourceReceipt(head, status, ok(Buffer.from("H fixture\0")));
  const valid = observe(good);
  assert.deepEqual(valid, { commit: sha, worktree: "clean" });
  for (const bad of [invalid, ok(""), failed, timeout, throwing, spawnError]) {
    assert.equal(observe(bad).commit, null);
  }
  for (const bad of [failed, timeout, throwing, spawnError]) assert.equal(observe(good, bad).worktree, "unknown");
  assert.equal(observe(good, dirty).worktree, "dirty");
  for (const [start, end, readVersion, required, expected] of [
    [valid, valid, version, true, []],
    [valid, valid, throwing, false, []],
    [observe(failed), valid, version, true, ["git-start"]],
    [valid, observe(timeout), version, true, ["git-end"]],
    [valid, observe(ok(other)), version, true, ["git-head-changed"]],
    [observe(good, dirty), valid, version, true, ["git-dirty-start"]],
    [valid, observe(good, dirty), version, true, ["git-dirty-end"]],
    [observe(good, throwing), observe(good, spawnError), version, true, ["git-status-start", "git-status-end"]],
    [valid, valid, failed, true, ["wrangler-version"]],
    [valid, valid, timeout, true, ["wrangler-version"]],
    [valid, valid, throwing, true, ["wrangler-version"]],
    [valid, valid, ok(""), true, ["wrangler-version"]],
    [valid, valid, ok("x".repeat(65537)), true, ["wrangler-version"]],
    [observe(spawnError, dirty), observe(invalid, timeout), spawnError, true, ["git-start", "git-end", "git-dirty-start", "git-status-end", "wrangler-version"]],
  ]) {
    const samples = [{ kind: "normal", cpuMs: 1 }];
    const verdicts = ["NOISE_FLOOR", "PASS", "FAIL", "INCONCLUSIVE", "STOP_BASELINE", "STOP_SAMPLES", "STOP_COLD"];
    const results = verdicts.map((verdict, i) => ({ id: i === 0 ? "BASELINE" : "RH-" + i, samples, agg: { verdict, overallMax: 1 } }));
    const receipt = benchmarkReportProvenance(results, start, end, readVersion, required);
    assert.deepEqual(receipt.provenanceFailures, expected);
    assert.equal(receipt.reportProvenanceChecksPassed, expected.length === 0);
    assert.equal(receipt.commit, expected.some(x => x.startsWith("git-")) ? null : sha);
    assert.equal(receipt.commitAtStart, start.commit);
    assert.equal(receipt.commitAtEnd, end.commit);
    assert.equal(receipt.worktreeAtStart, start.worktree);
    assert.equal(receipt.worktreeAtEnd, end.worktree);
    assert.equal(receipt.wrangler, required && !expected.includes("wrangler-version") ? "4.0.0" : null);
    assert.equal(JSON.stringify(receipt).includes("private"), false);
    for (let i = 0; i < results.length; i++) {
      assert.equal(results[i].samples, samples);
      assert.equal(results[i].agg.overallMax, 1);
      assert.equal(results[i].agg.verdict, expected.length && verdicts[i] === "PASS" ? "STOP_PROVENANCE" : verdicts[i]);
    }
  }
});

test("MIG-0639 source receipt rejects hidden tracked changes and malformed index evidence", () => {
  const sha = "a".repeat(40);
  const ok = stdout => () => ({ status: 0, signal: null, stdout });
  const clean = ok(""), head = ok(sha), version = ok("4.0.0");
  const ordinary = ok(Buffer.from("H file with spaces\0H line\nbreak\0H trailing \0"));
  const good = readBenchmarkSourceReceipt(head, clean, ordinary);
  assert.deepEqual(good, { commit: sha, worktree: "clean" });
  // Filename bytes are opaque, including non-UTF-8 and line breaks.
  assert.deepEqual(readBenchmarkSourceReceipt(head, clean, ok(Buffer.from([72, 32, 255, 10, 0]))), good);
  const invalid = [undefined, () => { throw Error("private index error"); },
    () => ({ status: 1, signal: null, stdout: Buffer.from("H a\0") }),
    () => ({ status: null, signal: "SIGKILL", stdout: Buffer.from("H a\0") }),
    () => ({ status: 0, signal: null, error: Error("private error"), stdout: Buffer.from("H a\0") }),
    ok("H a\0"), ok(Buffer.alloc(0)), ok(Buffer.from("H a")), ok(Buffer.from("H \0")),
    ok(Buffer.from("Hxa\0")), ok(Buffer.from("H a\0\0")), ok(Buffer.from("h a\0")),
    ok(Buffer.from("S a\0")), ok(Buffer.from("s a\0")), ok(Buffer.from("M a\0")),
    ok(Buffer.from("H a\0s private-file\0")), ok(Buffer.alloc(4 * 1024 * 1024 + 1, 65))];
  for (const readIndex of invalid) {
    const bad = readBenchmarkSourceReceipt(head, clean, readIndex);
    assert.deepEqual(bad, { commit: sha, worktree: "unknown" });
    for (const [start, end, failure] of [[bad, good, "git-status-start"], [good, bad, "git-status-end"]]) {
      const results = [{ id: "RH", agg: { verdict: "PASS" } }, { id: "other", agg: { verdict: "FAIL" } }];
      const report = benchmarkReportProvenance(results, start, end, version, true);
      assert.deepEqual(report.provenanceFailures, [failure]);
      assert.equal(report.reportProvenanceChecksPassed, false);
      assert.equal(report.commit, null);
      assert.equal(results[0].agg.verdict, "STOP_PROVENANCE");
      assert.equal(results[1].agg.verdict, "FAIL");
      assert.equal(JSON.stringify(report).includes("private"), false);
      const collected = { samples: [{ cpuMs: 1 }], stopReason: null };
      operationModeKvReportProvenance(collected, start, end, version);
      assert.equal(collected.stopReason, "STOP_PROVENANCE");
      assert.deepEqual(collected.samples, [{ cpuMs: 1 }]);
    }
  }
  assert.equal(readBenchmarkSourceReceipt(head, ok(" M a\n"), () => assert.fail("dirty need not read index")).worktree, "dirty");
  assert.equal(readBenchmarkSourceReceipt(head, () => { throw Error("status"); }, ordinary).worktree, "unknown");
});

test("MIG-0639 source receipt checks actual Git index flags in a disposable checkout", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-index-receipt-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = os.devNull;
  const git = (args, encoding = "utf8") => spawnSync("git", args, { cwd: dir, env, encoding, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 });
  const must = args => { const r = git(args); assert.equal(r.status, 0, String(r.stderr)); };
  const file = "space and name.mjs";
  const original = "export const value = 1;\n";
  const modified = "export const value = 200;\n";
  const status = () => git(["status", "--porcelain=v1", "--untracked-files=normal"]);
  const observe = () => readBenchmarkCheckout(dir, env);
  try {
    must(["init", "-q", "--object-format=sha1"]);
    must(["config", "user.name", "Fixture"]);
    must(["config", "user.email", "fixture@example.invalid"]);
    must(["config", "commit.gpgsign", "false"]);
    must(["config", "core.autocrlf", "false"]);
    must(["config", "core.ignoreStat", "false"]);
    fs.writeFileSync(path.join(dir, file), original);
    // Windows disallows line breaks in filenames; raw framing is covered above.
    if (process.platform !== "win32") fs.writeFileSync(path.join(dir, "line\nbreak"), "x");
    must(["add", "--", "."]);
    must(["commit", "-qm", "fixture"]);
    const baseline = observe();
    assert.match(baseline.commit, /^[a-f0-9]{40}$/);
    assert.equal(baseline.worktree, "clean");
    for (const flags of [[], ["--assume-unchanged"], ["--skip-worktree"], ["--assume-unchanged", "--skip-worktree"]]) {
      for (const change of [false, true]) {
        must(["update-index", "--no-assume-unchanged", "--", file]);
        must(["update-index", "--no-skip-worktree", "--", file]);
        fs.writeFileSync(path.join(dir, file), original);
        must(["update-index", "--refresh"]);
        for (const flag of flags) must(["update-index", flag, "--", file]);
        if (change) fs.writeFileSync(path.join(dir, file), modified);
        const before = observe(), after = observe();
        assert.deepEqual(before, after);
        assert.equal(before.commit, baseline.commit);
        assert.equal(status().stdout === "", flags.length > 0 || !change);
        assert.equal(before.worktree, flags.length ? "unknown" : change ? "dirty" : "clean");
      }
    }
    must(["update-index", "--no-assume-unchanged", "--", file]);
    must(["update-index", "--no-skip-worktree", "--", file]);
    fs.writeFileSync(path.join(dir, file), original);
    must(["update-index", "--refresh"]);
    assert.deepEqual(observe(), baseline);
    fs.writeFileSync(path.join(dir, "untracked"), "x");
    assert.equal(observe().worktree, "dirty");
    fs.unlinkSync(path.join(dir, "untracked"));
    fs.writeFileSync(path.join(dir, file), modified);
    must(["add", "--", file]);
    assert.equal(observe().worktree, "dirty");
    // POSIX-only executable fixture hook. It deliberately lies about changed
    // paths. Keep both hook and marker inside .git, outside the worktree.
    if (process.platform !== "win32") {
      must(["reset", "--hard", "HEAD"]);
      const hook = path.join(dir, ".git", "fixture-monitor");
      const marker = path.join(dir, ".git", "monitor-called");
      const indexPath = path.join(dir, ".git", "index");
      fs.writeFileSync(hook, "#!/bin/sh\nprintf x >> .git/monitor-called\nprintf 'fixture-token\\0'\n", { mode: 0o755 });
      must(["config", "core.fsmonitor", hook]);
      must(["config", "core.fsmonitorHookVersion", "2"]);
      must(["config", "core.untrackedCache", "true"]);
      must(["status", "--porcelain=v1"]);
      assert.ok(fs.existsSync(marker));
      fs.unlinkSync(marker);
      const observed = expected => {
        const before = fs.readFileSync(indexPath);
        assert.deepEqual(observe(), { ...baseline, worktree: expected });
        assert.deepEqual(observe(), { ...baseline, worktree: expected });
        assert.deepEqual(fs.readFileSync(indexPath), before);
        assert.equal(fs.existsSync(marker), false);
      };
      observed("clean");
      fs.writeFileSync(path.join(dir, file), modified);
      // Prove the ordinary command really misses this change before checking
      // the production receipt function on the same checkout.
      assert.equal(status().stdout, "");
      assert.ok(fs.existsSync(marker));
      fs.unlinkSync(marker);
      observed("dirty");
      fs.writeFileSync(path.join(dir, file), original);
      observed("clean");
      fs.writeFileSync(path.join(dir, "untracked"), "x");
      observed("dirty");
      fs.unlinkSync(path.join(dir, "untracked"));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("MIG-0639 source receipt ignores relaxed Git stat settings", { skip: process.platform !== "linux" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-stat-receipt-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = os.devNull;
  const git = (args, extra = {}) => {
    const r = spawnSync("git", args, { cwd: dir, env: { ...env, ...extra }, encoding: "utf8", timeout: 10000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 });
    assert.equal(r.status, 0, String(r.stderr));
    return r.stdout;
  };
  const file = "measured.mjs", source = path.join(dir, file);
  const original = "export const value = 1;\n", changed = "export const value = 2;\n";
  const timestamp = new Date("2020-01-01T00:00:00Z");
  const configPath = path.join(dir, ".git", "config"), indexPath = path.join(dir, ".git", "index");
  const variants = [
    ["default", "true", "default", {}],
    ["local trustctime", "false", "default", {}],
    ["local checkStat", "true", "minimal", {}],
    ["local both", "false", "minimal", {}],
    ["environment both", "true", "default", { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.trustctime", GIT_CONFIG_VALUE_0: "false", GIT_CONFIG_KEY_1: "core.checkStat", GIT_CONFIG_VALUE_1: "minimal" }],
  ];
  const configure = (trust, stat) => {
    git(["config", "core.trustctime", trust]);
    git(["config", "core.checkStat", stat]);
  };
  try {
    git(["init", "-q", "--object-format=sha1"]);
    git(["config", "user.name", "Fixture"]);
    git(["config", "user.email", "fixture@example.invalid"]);
    git(["config", "commit.gpgsign", "false"]);
    git(["config", "core.autocrlf", "false"]);
    configure("true", "default");
    fs.writeFileSync(source, original);
    fs.utimesSync(source, timestamp, timestamp);
    git(["add", "--", file]);
    git(["commit", "-qm", "fixture"]);
    const commit = git(["rev-parse", "HEAD"]).trim();
    const blob = git(["rev-parse", `HEAD:${file}`]).trim();
    const before = fs.statSync(source);
    const observe = (extra, expected, label) => {
      const index = fs.readFileSync(indexPath), config = fs.readFileSync(configPath);
      const receipt = { commit, worktree: expected };
      assert.deepEqual(readBenchmarkCheckout(dir, { ...env, ...extra }), receipt, label);
      assert.deepEqual(readBenchmarkCheckout(dir, { ...env, ...extra }), receipt, label);
      assert.deepEqual(fs.readFileSync(indexPath), index, label);
      assert.deepEqual(fs.readFileSync(configPath), config, label);
    };
    for (const [label, trust, stat, extra] of variants) {
      configure(trust, stat);
      observe(extra, "clean", label);
    }
    // Old fixed mtime avoids Git's racy-clean special case. Wait for a
    // different whole-second ctime even on a coarse Linux filesystem.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    fs.writeFileSync(source, changed);
    fs.utimesSync(source, timestamp, timestamp);
    const after = fs.statSync(source);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.ok(Math.floor(after.ctimeMs / 1000) > Math.floor(before.ctimeMs / 1000));
    assert.notEqual(git(["hash-object", "--", file]).trim(), blob);
    for (const [label, trust, stat, extra] of variants) {
      configure(trust, stat);
      assert.equal(git(["ls-files", "-v", "--", file], extra), `H ${file}\n`, label);
      const status = git(["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "status", "--porcelain=v1", "--untracked-files=normal"], extra);
      // The combined local/env controls must actually reproduce the legacy
      // false-clean; otherwise this regression did not exercise the defect.
      if (label === "local both" || label === "environment both") assert.equal(status, "", label);
      if (label === "default") assert.notEqual(status, "", label);
      observe(extra, "dirty", label);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("MIG-0639 source receipt rejects redirected Git checkout context and replacement refs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-root-receipt-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = os.devNull;
  const primary = path.join(dir, process.platform === "win32" ? "measured checkout" : "measured checkout ");
  const linked = path.join(dir, "linked checkout");
  const other = path.join(dir, "other checkout");
  const git = (cwd, args, extra = {}) => spawnSync("git", args, {
    cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 10000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
  });
  const must = (cwd, args, extra = {}) => {
    const r = git(cwd, args, extra);
    assert.equal(r.status, 0, String(r.stderr));
    return r.stdout;
  };
  const file = "folder/measured.mjs";
  const init = (cwd, content) => {
    fs.mkdirSync(path.join(cwd, "folder"), { recursive: true });
    must(cwd, ["init", "-q", "--object-format=sha1"]);
    must(cwd, ["config", "user.name", "Fixture"]);
    must(cwd, ["config", "user.email", "fixture@example.invalid"]);
    must(cwd, ["config", "commit.gpgsign", "false"]);
    must(cwd, ["config", "core.autocrlf", "false"]);
    fs.writeFileSync(path.join(cwd, file), content);
    must(cwd, ["add", "--", "."]);
    must(cwd, ["commit", "-qm", "fixture"]);
  };
  const unknown = { commit: null, worktree: "unknown" };
  try {
    init(primary, "export const measured = 1;\n");
    init(other, "export const measured = 99;\n");
    const baseline = readBenchmarkCheckout(primary, env);
    assert.match(baseline.commit, /^[a-f0-9]{40}$/);
    assert.equal(baseline.worktree, "clean");
    must(primary, ["worktree", "add", "--detach", linked, "HEAD"]);
    assert.deepEqual(readBenchmarkCheckout(linked, env), baseline);
    assert.deepEqual(readBenchmarkCheckout(path.join(primary, "folder"), env), unknown);
    if (process.platform !== "win32") {
      const alias = path.join(dir, "root alias");
      fs.symlinkSync(primary, alias, "dir");
      assert.deepEqual(readBenchmarkCheckout(alias, env), baseline);
    }
    fs.writeFileSync(path.join(primary, file), "export const measured = 200;\n");
    assert.deepEqual(readBenchmarkCheckout(primary, env), { ...baseline, worktree: "dirty" });
    const alternateTree = { GIT_WORK_TREE: linked };
    const alternateRepo = { GIT_DIR: path.join(other, ".git"), GIT_WORK_TREE: other };
    const status = ["status", "--porcelain=v1", "--untracked-files=normal"];
    // These ordinary Git commands inspect the other trees, not measured bytes.
    assert.equal(must(primary, status, alternateTree), "");
    assert.equal(must(primary, ["rev-parse", "HEAD"], alternateTree).trim(), baseline.commit);
    assert.equal(must(primary, status, alternateRepo), "");
    assert.notEqual(must(primary, ["rev-parse", "HEAD"], alternateRepo).trim(), baseline.commit);
    const index = path.join(primary, ".git", "index");
    const observed = extra => {
      const before = fs.readFileSync(index);
      assert.deepEqual(readBenchmarkCheckout(primary, { ...env, ...extra }), unknown);
      assert.deepEqual(readBenchmarkCheckout(primary, { ...env, ...extra }), unknown);
      assert.deepEqual(fs.readFileSync(index), before);
    };
    observed(alternateTree);
    observed(alternateRepo);
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_REPLACE_REF_BASE",
      "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE", "GIT_IMPLICIT_WORK_TREE", "GIT_QUARANTINE_PATH", "git_work_tree"]) {
      observed({ [key]: "" });
    }
    must(primary, ["config", "--local", "core.worktree", linked]);
    try {
      assert.equal(must(primary, status), "");
      observed({});
    } finally { must(primary, ["config", "--local", "--unset", "core.worktree"]); }
    assert.deepEqual(readBenchmarkCheckout(primary, env), { ...baseline, worktree: "dirty" });
    fs.writeFileSync(path.join(primary, file), "export const measured = 1;\n");
    assert.deepEqual(readBenchmarkCheckout(primary, env), baseline);
    assert.deepEqual(readBenchmarkCheckout(linked, env), baseline);

    // Even ordinary index tags and a stable HEAD can describe a replacement
    // tree instead of the measured commit's original source bytes.
    const original = baseline.commit;
    const originalText = "export const measured = 1;\n";
    const replacementText = "export const measured = 99;\n";
    fs.writeFileSync(path.join(primary, file), replacementText);
    must(primary, ["add", "--", file]);
    must(primary, ["commit", "-qm", "replacement fixture"]);
    const replacement = must(primary, ["rev-parse", "HEAD"]).trim();
    must(primary, ["checkout", "--detach", original]);
    const originalTree = must(primary, ["rev-parse", original + "^{tree}"]).trim();
    const replacementTree = must(primary, ["rev-parse", replacement + "^{tree}"]).trim();
    const originalBlob = must(primary, ["rev-parse", original + ":" + file]).trim();
    const replacementBlob = must(primary, ["rev-parse", replacement + ":" + file]).trim();
    for (const [kind, from, to] of [
      ["commit", original, replacement], ["tree", originalTree, replacementTree],
      ["blob", originalBlob, replacementBlob], ["unused", replacement, original],
    ]) {
      must(primary, ["replace", from, to]);
      try {
        must(primary, ["reset", "--hard", original]);
        if (kind === "blob") {
          fs.unlinkSync(path.join(primary, file));
          must(primary, ["checkout-index", "--", file]);
        }
        assert.equal(must(primary, ["rev-parse", "HEAD"]).trim(), original, kind);
        assert.equal(must(primary, ["--no-replace-objects", "show", original + ":" + file]), originalText, kind);
        assert.equal(fs.readFileSync(path.join(primary, file), "utf8"), kind === "unused" ? originalText : replacementText, kind);
        if (kind === "commit" || kind === "tree") {
          assert.equal(must(primary, status), "", kind);
          assert.equal(must(primary, ["ls-files", "-v", "--", file]).trim(), "H " + file, kind);
        }
        observed({});
        observed({ GIT_NO_REPLACE_OBJECTS: "1" });
        assert.deepEqual(readBenchmarkCheckout(linked, env), unknown, kind);
        const results = [
          { id: "BASELINE", agg: { verdict: "PASS" } },
          { id: "X", agg: { verdict: "PASS" } },
          { id: "Y", agg: { verdict: "FAIL_CPU" } },
        ];
        const receipt = readBenchmarkCheckout(primary, env);
        const report = benchmarkReportProvenance(results, receipt, receipt, () => null, false);
        assert.equal(report.commit, null, kind);
        assert.equal(report.reportProvenanceChecksPassed, false, kind);
        assert.deepEqual(results.map(r => r.agg.verdict), ["PASS", "STOP_PROVENANCE", "FAIL_CPU"], kind);
      } finally {
        must(primary, ["replace", "-d", from]);
        must(primary, ["reset", "--hard", original]);
        fs.writeFileSync(path.join(primary, file), originalText);
      }
      assert.deepEqual(readBenchmarkCheckout(primary, env), baseline, kind);
      assert.deepEqual(readBenchmarkCheckout(linked, env), baseline, kind);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("MIG-0639 native KV diagnostic requires both quiet baselines, complete phases and cold provenance, never global acceptance", () => {
  const base = Array.from({ length: 150 }, (_, i) => ({ kind: ["normal","limit","invalid"][i % 3], cpuMs: 1, status: 200, unexpected: false,
    bytes: 2, bodyHash: createHash("sha256").update("ok").digest("hex"), d1: 0, d1RowsReturned: 0, d1PerQueryRows: [] }));
  const quiet = operationModeKvBaseline(base, 50, .1);
  assert.equal(quiet.quiet, true);
  assert.equal(operationModeKvBaseline(base, 50, 3).quiet, false);
  assert.equal(operationModeKvBaseline(base.slice(1), 50, .1).quiet, false);
  for (const extra of [{ ...base[0], kind: "unclassified" }, { ...base[0], kind: undefined }]) {
    assert.equal(operationModeKvBaseline([...base, extra], 50, .1).quiet, false);
  }
  const sparseBaseline = base.slice();
  sparseBaseline.length++;
  assert.equal(operationModeKvBaseline(sparseBaseline, 50, .1).quiet, false);
  const samples = Array.from({ length: 200 }, (_, i) => ({ kind: ["miss","hit","expiry","cold"][i % 4],
    cpuMs: 2, status: 200, provenanceValid: true, bytes: 31, kvGets: i % 4 === 1 ? 0 : 1,
    kvPuts: 0, kvDeletes: 0, kvOther: 0, kvGetFailures: 0, d1: 0,
    unexpected: false, isFirstIsolateRequest: i % 4 === 3 }));
  const warmupReceipts = Array.from({ length: 30 }, (_, i) => ({
    kind: ["miss", "hit", "expiry"][i % 3], cpuMs: 1, status: 200, bytes: 31,
    kvGets: i % 3 === 1 ? 0 : 1, kvPuts: 0, kvDeletes: 0, kvOther: 0, kvGetFailures: 0, d1: 0,
    unexpected: false, provenanceValid: true, isFirstIsolateRequest: false,
  }));
  const collected = { samples, warmupReceipts, warmupFailures: [], stopReason: null };
  const opts = { samples: 50, warmup: 10, coldSamples: 50, skipCold: false };
  const result = (c = collected, pre = quiet, post = quiet, o = opts, res = .1, platform = "linux") =>
    summarizeOperationModeKvDiagnostic(c, pre, post, o, res, platform);
  assert.equal(result().verdict, "LOCAL_DIAGNOSTIC_WITHIN_S2");
  assert.equal(result().migrationAcceptance, false);
  assert.equal(result().productionAcceptance, false);
  const incompleteProvenance = { ...collected };
  const receipt = operationModeKvReportProvenance(incompleteProvenance, { commit: null, worktree: "clean" },
    { commit: "a".repeat(40), worktree: "clean" }, () => ({ status: 0, signal: null, stdout: "4.0.0" }));
  assert.deepEqual(receipt.provenanceFailures, ["git-start"]);
  assert.equal(result(incompleteProvenance).verdict, "STOP_PROVENANCE");
  assert.equal(result(incompleteProvenance).kinds.miss.count, 50);
  assert.equal(result(collected, quiet, { quiet: false }).verdict, "STOP_BASELINE");
  assert.equal(result(collected, quiet, quiet, opts, 5).verdict, "LOCAL_DIAGNOSTIC_NOT_WITHIN_S2");
  assert.equal(result(collected, quiet, quiet, { ...opts, warmup: 9 }).verdict, "STOP_SAMPLES");
  assert.equal(result(collected, quiet, quiet, { ...opts, skipCold: true }).verdict, "STOP_COLD");
  assert.equal(result({ ...collected, samples: samples.slice(0, -1) }).verdict, "STOP_COLD");
  assert.equal(result({ ...collected, samples: samples.slice(1) }).verdict, "STOP_SAMPLES");
  for (const extra of [{ ...samples[0], kind: "unclassified" }, { ...samples[0], kind: undefined }]) {
    assert.equal(result({ ...collected, samples: [...samples, extra] }).verdict, "STOP_SAMPLES");
  }
  const sparseSamples = samples.slice();
  sparseSamples.length++;
  assert.equal(result({ ...collected, samples: sparseSamples }).verdict, "STOP_SAMPLES");
  assert.equal(result(collected, quiet, quiet, opts, .1, "win32").verdict, "STOP_PLATFORM");
  const changedWarmup = patch => warmupReceipts.map((row, i) => i === 0 ? { ...row, ...patch } : row);
  for (const receipts of [
    undefined, null, [], warmupReceipts.slice(1), [...warmupReceipts, warmupReceipts[0]],
    [warmupReceipts[1], warmupReceipts[0], ...warmupReceipts.slice(2)],
    Array(30), changedWarmup({ kind: "cold" }), changedWarmup({ unexpected: true }),
    changedWarmup({ unexpected: undefined }), changedWarmup({ provenanceValid: false }),
    changedWarmup({ status: 503 }), changedWarmup({ cpuMs: NaN }), changedWarmup({ cpuMs: -1 }),
    changedWarmup({ cpuMs: null }), changedWarmup({ cpuMs: "1" }),
  ]) {
    assert.equal(result({ ...collected, warmupReceipts: receipts }).verdict, "STOP_RECEIPT");
  }
  assert.equal(result({ ...collected, warmupFailures: undefined }).verdict, "STOP_RECEIPT");
  assert.equal(result({ ...collected, warmupFailures: [warmupReceipts[0]] }).verdict, "STOP_RECEIPT");
  assert.equal(result({ ...collected, warmupReceipts: [], stopReason: "STOP_EXCEPTION" }).verdict, "STOP_EXCEPTION");
  // The summary must independently reject contradictory scalar receipts,
  // even when a serialized unexpected flag still says false.
  for (const kind of ["miss", "hit", "expiry", "cold"]) {
    const i = samples.findIndex(row => row.kind === kind);
    for (const patch of [
      {status: 503}, {status: undefined}, {status: "200"},
      {provenanceValid: false}, {provenanceValid: undefined},
      {bytes: 0}, {bytes: -1}, {bytes: 65537}, {bytes: 1.5}, {bytes: "31"}, {bytes: undefined},
      {kvGets: kind === "hit" ? 1 : 0}, {kvGets: undefined}, {kvGets: "1"},
      {kvPuts: 1}, {kvDeletes: 1}, {kvOther: 1}, {kvGetFailures: 1}, {d1: 1},
      {kvPuts: undefined}, {kvDeletes: undefined}, {kvOther: undefined}, {kvGetFailures: undefined}, {d1: undefined},
      {isFirstIsolateRequest: kind !== "cold"}, {isFirstIsolateRequest: undefined},
    ]) {
      const mutated = samples.map((row, j) => i === j ? {...row, ...patch} : row);
      const damaged = {...collected, samples: mutated};
      const stop = kind === "cold" ? "STOP_COLD" : "STOP_SAMPLES";
      for (const input of [damaged, JSON.parse(JSON.stringify(damaged))]) {
        const summary = result(input);
        assert.equal(summary.verdict, stop);
        assert.equal(summary.kinds[kind].unexpected, 1);
        assert.equal(summary.migrationAcceptance, false);
        assert.equal(summary.productionAcceptance, false);
      }
      if (kind !== "cold") {
        const warm = warmupReceipts.map((row, j) => j === ["miss","hit","expiry"].indexOf(kind)
          ? {...row, ...patch} : row);
        // A first-request flag is always false for warmup rows too.
        assert.equal(result({...collected, warmupReceipts: warm}).verdict, "STOP_RECEIPT");
      }
    }
  }
  assert.equal(result({...collected, samples: [...samples, null]}).verdict, "STOP_SAMPLES");
  assert.equal(operationModeKvBaseline([...base, null], 50, .1).quiet, false);
  // A transport failure retains precedence, not a new apparent success.
  assert.equal(result({...collected, samples: [...samples, null], stopReason: "STOP_EXCEPTION"}).verdict, "STOP_EXCEPTION");
  assert.equal(result(JSON.parse(JSON.stringify(collected))).verdict, "LOCAL_DIAGNOSTIC_WITHIN_S2");
});

test("D1 returned-row proxy counts first/all/raw/batch and preserves per-query sample evidence", () => {
  assert.equal(returnedRows("first", null), 0);
  assert.equal(returnedRows("first", { id: "v" }), 1);
  assert.equal(returnedRows("all", { results: [{ id: 1 }, { id: 2 }] }), 2);
  assert.equal(returnedRows("raw", [[1], [2], [3]]), 3);
  assert.equal(returnedRows("run", { results: [] }), 0);
  assert.equal(returnedRows("batch", [{ results: [{ id: 1 }] }, { results: [] }, { results: [1, 2] }]), 3);
  const samples = [
    { kind: "normal", cpuMs: 1, d1: 1, d1RowsReturned: 4, d1PerQueryRows: [1, 3] },
    { kind: "normal", cpuMs: 2, d1: 1, d1RowsReturned: 1, d1PerQueryRows: [1] },
    { kind: "normal", cpuMs: 3, d1: 1, d1RowsReturned: 3, d1PerQueryRows: [2, 1] },
  ];
  const k = aggregate(samples, { runtimeClass: "S2", resolutionMs: 0.1 }).kinds.normal;
  assert.deepEqual(k.d1RowsReturned, { min: 1, median: 3, max: 4, total: 8 });
  assert.deepEqual(k.d1PerQueryRowsBySample, [[1, 3], [1], [2, 1]]);
  const absent = aggregate([{ kind: "normal", cpuMs: 1 }], {
    runtimeClass: "S2", resolutionMs: 0.1,
  }).kinds.normal;
  assert.equal(absent.d1RowsReturned, null, "unknown rows must not masquerade as 0");
  const md = renderMarkdown([{
    id: "RH-013", title: "fixture", runtimeClass: "S2",
    agg: aggregate(samples, { runtimeClass: "S2", resolutionMs: 0.1 }),
  }], { digits: 2, label: "test only" });
  assert.match(md, /D1 returned rows proxy \(min\/med\/max\/total\)/);
  assert.match(md, /D1 execution requests/);
  assert.match(md, /not completed physical DB operations or billed D1 usage/);
  assert.match(md, /\| 1\/3\/4\/8 \|/);
  const kinds = ["normal", "limit", "invalid", "cold", "scheduled-warm", "realtime-warm"];
  const max = Number.MAX_SAFE_INTEGER;
  const valid = { d1RowsReturned: 4, d1PerQueryRows: [1, 3] };
  const zero = { d1RowsReturned: 0, d1PerQueryRows: [] };
  const coverage = (samples, completeSamples, missingSamples, invalidSamples, totalOverflow = false) =>
    ({ samples, completeSamples, missingSamples, invalidSamples, totalOverflow });
  const cases = [
    { label: "all valid", values: [valid, zero], expected: { min: 0, median: 0, max: 4, total: 4 }, counts: coverage(2, 2, 0, 0) },
    { label: "zero is known", values: [zero, zero], expected: { min: 0, median: 0, max: 0, total: 0 }, counts: coverage(2, 2, 0, 0) },
    { label: "exact max", values: [{ d1RowsReturned: max, d1PerQueryRows: [max - 1, 1] }, zero],
      expected: { min: 0, median: 0, max, total: max }, counts: coverage(2, 2, 0, 0) },
    { label: "cross-sample overflow", values: [{ d1RowsReturned: max, d1PerQueryRows: [max] }, valid],
      expected: null, counts: coverage(2, 2, 0, 0, true) },
    ...[{}, { d1RowsReturned: null, d1PerQueryRows: [12] }, { d1RowsReturned: 4 },
      { d1RowsReturned: 4, d1PerQueryRows: null }].map(values => ({
        label: "missing", values: [valid, values], expected: null, counts: coverage(2, 1, 1, 0),
      })),
    ...[
      { d1RowsReturned: -1, d1PerQueryRows: [0] },
      { d1RowsReturned: NaN, d1PerQueryRows: [0] },
      { d1RowsReturned: Infinity, d1PerQueryRows: [0] },
      { d1RowsReturned: 1.5, d1PerQueryRows: [1, 0.5] },
      { d1RowsReturned: max + 1, d1PerQueryRows: [max, 1] },
      { d1RowsReturned: "4", d1PerQueryRows: [4] },
      { d1RowsReturned: 4, d1PerQueryRows: "4" },
      { d1RowsReturned: 4, d1PerQueryRows: [3] },
      { d1RowsReturned: 4, d1PerQueryRows: [4, -1] },
      { d1RowsReturned: 4, d1PerQueryRows: [4, NaN] },
      { d1RowsReturned: 4, d1PerQueryRows: [4, Infinity] },
      { d1RowsReturned: 4, d1PerQueryRows: [3.5, 0.5] },
      { d1RowsReturned: 4, d1PerQueryRows: [4, ,] },
      { d1RowsReturned: max, d1PerQueryRows: [max, 1] },
      { d1RowsReturned: 4, d1PerQueryRows: [4, null] },
      { d1RowsReturned: 4, d1PerQueryRows: { 0: 4, length: 1 } },
    ].map(values => ({
      label: "invalid", values: [valid, values], expected: null, counts: coverage(2, 1, 0, 1),
    })),
    { label: "mixed", values: [valid, {}, { d1RowsReturned: 1, d1PerQueryRows: [] }],
      expected: null, counts: coverage(3, 1, 1, 1) },
  ];
  for (const kind of kinds) {
    for (const c of cases) {
      const rows = c.values.map((v, i) => ({ kind, cpuMs: i + 1, d1: 1,
        unexpected: i === 1, ...v }));
      const agg = aggregate(rows, { runtimeClass: "S2", resolutionMs: 0.1 });
      const k = agg.kinds[kind];
      assert.deepEqual(k.d1RowsReturned, c.expected, kind + " " + c.label);
      assert.deepEqual(k.d1ReturnedRowsCoverage, c.counts, kind + " " + c.label);
      assert.equal(k.n, rows.length);
      assert.equal(k.max, rows.length);
      assert.equal(k.unexpectedStatus, 1);
      assert.equal(agg.overallMax, kind === "cold" ? null : rows.length);
      assert.equal(agg.coldMax, kind === "cold" ? rows.length : null);
      for (const [i, row] of rows.entries()) {
        const actual = k.d1PerQueryRowsBySample[i];
        const expected = row.d1PerQueryRows ?? null;
        assert.deepEqual(actual, expected);
        if (Array.isArray(expected)) assert.notEqual(actual, expected, "aggregate must detach the ordered row vector");
      }
      const rendered = renderMarkdown([{ id: "fixture", title: c.label, runtimeClass: "S2", agg }],
        { digits: 2, label: "test only" });
      const line = rendered.split("\n").find(s => s.includes(" | " + kind + " | "));
      assert.ok(line);
      const cells = line.split("|").map(s => s.trim());
      assert.equal(cells[10], c.expected ? [c.expected.min, c.expected.median,
        c.expected.max, c.expected.total].join("/") : "-");
      assert.match(rendered, /d1ReturnedRowsCoverage/);
    }
  }
  const empty = aggregate([], { runtimeClass: "S2", resolutionMs: 0.1 }).kinds.normal;
  assert.equal(empty.d1RowsReturned, null);
  assert.deepEqual(empty.d1ReturnedRowsCoverage, coverage(0, 0, 0, 0));

  // D1 execution attempts and response byte counts are independent receipts.
  const metricCoverage = (samples, completeSamples, missingSamples, invalidSamples) =>
    ({ samples, completeSamples, missingSamples, invalidSamples });
  const metricCases = [
    { values: [3, 0], expected: 3, counts: metricCoverage(2, 2, 0, 0) },
    { values: [0], expected: 0, counts: metricCoverage(1, 1, 0, 0) },
    { values: [max, 0], expected: max, counts: metricCoverage(2, 2, 0, 0) },
    { values: [], expected: null, counts: metricCoverage(0, 0, 0, 0) },
    ...[undefined, null].flatMap(value => [
      { values: [3, value], expected: null, counts: metricCoverage(2, 1, 1, 0) },
      { values: [value], expected: null, counts: metricCoverage(1, 0, 1, 0) },
    ]),
    ...[-1, 0.5, NaN, Infinity, -Infinity, max + 1, "2", true].flatMap(value => [
      { values: [3, value], expected: null, counts: metricCoverage(2, 1, 0, 1) },
      { values: [value], expected: null, counts: metricCoverage(1, 0, 0, 1) },
    ]),
    { values: [3, null, -1], expected: null, counts: metricCoverage(3, 1, 1, 1) },
  ];
  for (const kind of kinds) {
    for (const [field, resultKey, otherKey, cell] of [
      ["d1", "maxD1Statements", "maxBytes", 9],
      ["bytes", "maxBytes", "maxD1Statements", 11],
    ]) {
      for (const c of metricCases) {
        const rows = c.values.map((value, i) => ({ kind, cpuMs: i + 1, d1: 0, bytes: 0,
          unexpected: false, ...zero, [field]: value }));
        const agg = aggregate(rows, { runtimeClass: "S2", resolutionMs: 0.1 });
        const k = agg.kinds[kind] ?? aggregate([], { runtimeClass: "S2", resolutionMs: 0.1 }).kinds.normal;
        assert.equal(k[resultKey], c.expected);
        assert.deepEqual(k[resultKey + "Coverage"], c.counts);
        assert.equal(k[otherKey], rows.length ? 0 : null);
        assert.deepEqual(k[otherKey + "Coverage"], metricCoverage(rows.length, rows.length, 0, 0));
        assert.equal(k.n, rows.length);
        assert.equal(k.max, rows.length || null);
        assert.equal(k.unexpectedStatus, 0);
        assert.equal(k.d1RowsReturned?.total ?? null, rows.length ? 0 : null);
        assert.equal(agg.verdict, aggregate(rows.map(row => ({ ...row, [field]: 0 })),
          { runtimeClass: "S2", resolutionMs: 0.1 }).verdict);
        const roundTrip = JSON.parse(JSON.stringify(k));
        assert.equal(roundTrip[resultKey], c.expected);
        assert.deepEqual(roundTrip[resultKey + "Coverage"], c.counts);
        const rendered = renderMarkdown([{ id: "fixture", title: "metric", runtimeClass: "S2", agg }],
          { digits: 2, label: "test only" });
        const line = rendered.split("\n").find(s => s.includes(" | " + kind + " | "));
        if (rows.length || KINDS.includes(kind)) {
          assert.ok(line);
          assert.equal(line.split("|").map(s => s.trim())[cell], c.expected === null ? "-" : String(c.expected));
        } else assert.equal(line, undefined);
        assert.match(rendered, /maxD1StatementsCoverage/);
        assert.match(rendered, /maxBytesCoverage/);
      }
    }
  }
});

test("MIG-0639 SA-105: replay recording captures real multipart upload and R2 cleanup results", async () => {
  const plan = { adminToken: "t" };
  const scenario = buildScenarios(plan).find((candidate) => candidate.id === "SA-105");
  assert.ok(scenario, "X icon upload must be mounted and measured");
  const target = await createInprocTarget(plan);
  try {
    const spec = scenario.kinds.normal(0, "replay-icon");
    assert.ok(spec.body instanceof FormData, "upload requires a real multipart request");
    assert.equal(spec.headers["content-type"], undefined, "Request adds the multipart boundary");
    if (spec.setup) await target.exec(spec.setup);
    const recorded = await target.recordForReplay(spec);
    assert.equal(recorded.status, 200, "real Hono upload must commit before it can be replayed");
    assert.ok(recorded.script.length > 0, "workerd replay must capture all external results");
    const results = recorded.script.map((entry) => {
      assert.ok(entry && typeof entry.identity === "string", "every replay operation has a typed identity");
      assert.ok(Object.hasOwn(entry, "result"), "every replay operation stores its result separately");
      return entry.result;
    });
    const puts = results.filter((value) =>
      value && typeof value === "object" && value.etag === "bench-etag" && !Object.hasOwn(value, "text"));
    const deletes = results.filter((value) =>
      value && typeof value === "object" && value.deleted === true);
    assert.equal(puts.length, 2, "staging and final R2 puts must be in the recorded script");
    assert.ok(deletes.length >= 1, "post-commit staging cleanup must be replayable");
    assert.ok(recorded.d1 > 0, "real upload must execute D1 authorization and audit");
    assert.equal(recorded.d1PerQueryRows.reduce((sum, n) => sum + n, 0), recorded.d1RowsReturned);
  } finally {
    await target.close();
  }
});

test("local migrated D1 records per-query result rows and carries them into replay fixtures", async () => {
  const plan = { adminToken: "t" };
  const scenario = buildScenarios(plan).find((candidate) => candidate.id === "RH-020");
  assert.ok(scenario, "live event slot benchmark is mounted");
  const target = await createInprocTarget(plan);
  try {
    const spec = scenario.kinds.normal(1, "row-proxy");
    if (spec.setup) await target.exec(spec.setup);
    const result = await target.run(spec);
    assert.ok(spec.expect.includes(result.status), "the benchmark must exercise the real endpoint");
    assert.ok(result.d1RowsReturned > 0, "D1 must return visible event/slot rows");
    assert.equal(result.d1PerQueryRows.reduce((a, b) => a + b, 0), result.d1RowsReturned);
    // The CURRENT live endpoint can cache an identical request in-isolate.
    // Use a fresh seeded event ID so replay records actual D1 results rather
    // than an empty script from an unrelated cache HIT.
    const fresh = scenario.kinds.normal(2, "row-proxy-replay");
    if (fresh.setup) await target.exec(fresh.setup);
    const replay = await target.recordForReplay(fresh);
    assert.equal(replay.d1PerQueryRows.reduce((a, b) => a + b, 0), replay.d1RowsReturned);
    assert.ok(replay.script.length > 0, "replay preserves actual DB/R2 results");
  } finally {
    await target.close();
  }
});

test("MIG-0639: cold recorder closes exactly once and preserves the original failure", async () => {
  const plan = { adminToken: "synthetic" };
  const spec = { setup: ["warm setup"] };
  const fixture = { r2: "default", r2Objects: { extra: "object" }, coldSetup: ["cold setup"] };
  for (const stage of ["open", "default", "extra", "seed", "record", "ordinal", "success"]) {
    for (const closeFault of [false, true]) {
      const calls = [];
      const primary = Error("primary " + stage);
      const secondary = Error("close failure");
      const target = {
        requestOrdinal: stage === "ordinal" ? 2 : 1,
        setR2: async (body, key) => {
          calls.push(key === undefined ? "default" : "extra");
          assert.equal(body, key === undefined ? "default" : "object");
          if (stage === calls.at(-1)) throw primary;
        },
        exec: async setup => {
          calls.push("seed");
          assert.equal(setup, fixture.coldSetup);
          if (stage === "seed") throw primary;
        },
        recordForReplay: async request => {
          calls.push("record");
          assert.equal(request, spec);
          if (stage === "record") throw primary;
          return { rows: 7 };
        },
        close: async () => {
          calls.push("close");
          if (closeFault) throw secondary;
        },
      };
      const open = async input => {
        calls.push("open");
        assert.equal(input, plan);
        if (stage === "open") throw primary;
        return target;
      };
      const operation = recordColdRecorderResult(open, { plan, spec, fixture }, 17);
      if (stage === "success" && !closeFault) {
        assert.deepEqual(await operation, { rows: 7, coldRecorder: { threadId: 17, requestOrdinal: 1 } });
      } else {
        await assert.rejects(operation, error => stage === "ordinal" ? error.message === "bench cold recorder was already used" :
          error === (stage === "success" ? secondary : primary));
      }
      const prefix = ["open", "default", "extra", "seed", "record"];
      const stop = prefix.includes(stage) ? prefix.indexOf(stage) + 1 : prefix.length;
      assert.deepEqual(calls, [...prefix.slice(0, stop), ...(stage === "open" ? [] : ["close"])]);
    }
  }
  for (const fixture of [undefined, {}]) {
    let closed = 0;
    const target = {
      requestOrdinal: 1,
      exec: async setup => assert.equal(setup, spec.setup),
      recordForReplay: async () => ({ rows: 1 }),
      close: () => { closed++; },
    };
    assert.equal((await recordColdRecorderResult(() => target, { plan, spec, fixture }, 2)).rows, 1);
    assert.equal(closed, 1);
  }
  let caught = false;
  let closed = 0;
  try {
    await recordColdRecorderResult(() => ({
      recordForReplay() { throw null; },
      close() { closed++; throw Error("secondary"); },
    }), { plan, spec: {} }, 1);
  } catch (error) {
    caught = true;
    assert.equal(error, null);
  }
  assert.equal(caught, true);
  assert.equal(closed, 1);
});

test("MIG-0639: cold recorder has a fresh application module graph after parent warm requests", async () => {
  const plan = { adminToken: "cold-module-graph" };
  const scenario = buildScenarios(plan).find((candidate) => candidate.id === "RH-031");
  const target = await createInprocTarget(plan);
  const countClocks = (record) => record.script.filter((entry) => entry.identity.includes("input.Date.now")).length;
  try {
    const spec = scenario.kinds.normal(0, "cold-module-graph");
    const fixture = scenario.prepareKind.normal;
    for (const [key, body] of Object.entries(fixture.r2Objects)) await target.setR2(body, key);
    if (spec.setup) await target.exec(spec.setup);
    await target.recordForReplay(spec);
    const warm = await target.recordForReplay(spec);
    assert.equal(warm.status, 200);
    const first = await target.recordFirstRequest(spec, fixture);
    const second = await target.recordFirstRequest(spec, fixture);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(countClocks(warm), 3, "video-only parent uses the steady operation-mode cache");
    assert.equal(countClocks(first), 4, "fresh recorder retains every native first-request clock input");
    assert.equal(countClocks(second), 4, "creating a second recorder must not reuse the first module graph");
    assert.equal(first.coldRecorder.requestOrdinal, 1);
    assert.equal(second.coldRecorder.requestOrdinal, 1);
    assert.notEqual(first.coldRecorder.threadId, second.coldRecorder.threadId);
    assert.equal(target.requestOrdinal, 2, "cold recordings do not dispatch in the warmed parent");
    assert.deepEqual(first.d1PerQueryRows, second.d1PerQueryRows);
    assert.equal(first.d1, second.d1);
    await assert.rejects(target.recordFirstRequest({ ...spec, setup: [{ sql: "SELECT * FROM missing_fixture_table", params: [] }] }, fixture),
      /bench cold recorder failed:.*missing_fixture_table/);
    const recovered = await target.recordFirstRequest(spec, fixture);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.coldRecorder.requestOrdinal, 1, "failed setup terminates its context and releases the parent guard");
  } finally { await target.close(); }
});

test("MIG-0639: cold multipart recording preserves the exact wire headers/body used by workerd", async () => {
  const plan = { adminToken: "cold-multipart" };
  const scenario = buildScenarios(plan).find((candidate) => candidate.id === "SA-105");
  const target = await createInprocTarget(plan);
  try {
    const spec = scenario.kinds.normal(0, "cold-wire");
    const originalEntries = [...spec.body.entries()];
    const record = await target.recordFirstRequest(spec, scenario.prepareKind?.normal);
    assert.equal(record.status, 200, "the real cold Hono upload executes its authorization and writes");
    assert.equal(record.coldRecorder.requestOrdinal, 1);
    assert.ok(record.coldRequest.body instanceof Uint8Array);
    const headers = new Headers(record.coldRequest.headers);
    assert.match(headers.get("content-type"), /^multipart\/form-data; boundary=/);
    const wire = new Request("http://bench.local" + record.coldRequest.path, {
      method: record.coldRequest.method, headers, body: record.coldRequest.body,
    });
    const actualEntries = [...(await wire.formData()).entries()];
    assert.equal(actualEntries.length, originalEntries.length);
    for (let i = 0; i < originalEntries.length; i += 1) {
      const [name, original] = originalEntries[i];
      const [actualName, actual] = actualEntries[i];
      assert.equal(actualName, name);
      if (typeof original === "string") assert.equal(actual, original);
      else {
        assert.equal(actual.name, original.name);
        assert.equal(actual.type, original.type);
        assert.deepEqual(new Uint8Array(await actual.arrayBuffer()), new Uint8Array(await original.arrayBuffer()));
      }
    }
    assert.ok(record.script.some((entry) => entry.identity.includes("r2.put")));
    assert.ok(record.script.some((entry) => entry.identity.includes("input.randomUUID")));
  } finally { await target.close(); }
});

test("MIG-0639: cold worker retains module loaders but excludes parent eval/input-type flags", () => {
  const moduleUrl = new URL("./benchmark-api-cpu.mjs", import.meta.url).href;
  const preload = "data:text/javascript," + encodeURIComponent(`
    import { isMainThread, threadId } from "node:worker_threads";
    if (!isMainThread) console.log("BENCH_COLD_ARGV " + JSON.stringify({ threadId, args: process.execArgv }));
  `);
  const loaderArgs = ["--import", preload, "--conditions=flamenode-cold-regression", "--experimental-strip-types", "--enable-source-maps"];
  const program = `
    const { createInprocTarget } = await import(${JSON.stringify(moduleUrl)});
    const target = await createInprocTarget({ adminToken: "cold-cli-regression" });
    try {
      const result = await target.recordFirstRequest({ method: "GET", path: "/api/health", expect: [200] });
      console.log("BENCH_COLD_RESULT " + JSON.stringify({ status: result.status, recorder: result.coldRecorder }));
    } finally { await target.close(); }
  `;
  const child = spawnSync(process.execPath, [...loaderArgs, "--input-type=module", "--eval", program], {
    encoding: "utf8", timeout: 45_000,
  });
  assert.equal(child.error, undefined, child.error?.message);
  assert.equal(child.status, 0, child.stderr);
  const line = (prefix) => JSON.parse(child.stdout.split(/\r?\n/).find((value) => value.startsWith(prefix))?.slice(prefix.length) ?? "null");
  const result = line("BENCH_COLD_RESULT ");
  const worker = line("BENCH_COLD_ARGV ");
  assert.equal(result?.status, 200, "the real fresh recorder must run when its parent uses --input-type=module");
  assert.equal(result?.recorder.requestOrdinal, 1);
  assert.equal(worker?.threadId, result.recorder.threadId, "the retained preload executes inside the actual recorder");
  assert.deepEqual(worker?.args, loaderArgs, "loader/runtime flags survive, while parent-only eval and input-type flags do not");
});

test("MIG-0639: cold wire preserves URLSearchParams, Blob, File and offset byte bodies and rejects streams", async () => {
  const plan = { adminToken: "cold-wire-body-kinds" };
  const scenario = buildScenarios(plan).find((candidate) => candidate.id === "SA-004");
  const base = scenario.kinds.normal(0, "wire-body-kinds");
  const jsonBody = JSON.stringify({ ...JSON.parse(base.body), title: "cold-wire-body 日本語" });
  const bytes = new TextEncoder().encode(jsonBody);
  const backing = new Uint8Array(bytes.length + 4);
  backing.fill(255);
  backing.set(bytes, 2);
  const params = new URLSearchParams([["title", "日本語 + space"], ["title", "duplicate"], ["body", "a&b"]]);
  const cases = [
    { name: "string", body: jsonBody, expected: bytes, type: "text/plain;charset=UTF-8", status: 200 },
    { name: "Blob", body: new Blob([bytes], { type: "application/json" }), expected: bytes, type: "application/json", status: 200 },
    { name: "File", body: new File([bytes], "fixture.json", { type: "application/json" }), expected: bytes, type: "application/json", status: 200 },
    { name: "ArrayBuffer", body: bytes.buffer, expected: bytes, type: null, status: 200 },
    { name: "offset Uint8Array", body: backing.subarray(2, 2 + bytes.length), expected: bytes, type: null, status: 200 },
    { name: "offset DataView", body: new DataView(backing.buffer, 2, bytes.length), expected: bytes, type: null, status: 200 },
    { name: "URLSearchParams", body: params, expected: new TextEncoder().encode(params.toString()), type: "application/x-www-form-urlencoded;charset=UTF-8", status: 400 },
    { name: "undefined", body: undefined, expected: undefined, type: null, status: 400 },
    { name: "null", body: null, expected: undefined, type: null, status: 400 },
  ];
  const headers = { ...base.headers };
  delete headers["content-type"];
  const target = await createInprocTarget(plan);
  try {
    for (const item of cases) {
      const result = await target.recordFirstRequest({ ...base, headers, body: item.body });
      assert.equal(result.status, item.status, item.name + " reaches the real JSON handler without changing its body");
      assert.equal(result.coldRecorder.requestOrdinal, 1);
      assert.deepEqual(result.coldRequest.body, item.expected, item.name + " keeps exactly its standard Request bytes");
      assert.equal(new Headers(result.coldRequest.headers).get("content-type"), item.type, item.name + " preserves the inferred content type");
      if (item.status === 200) assert.ok(result.script.some((entry) => entry.identity.includes("cold-wire-body 日本語")), item.name + " reaches actual D1 binds");
    }
    await assert.rejects(target.recordFirstRequest({ ...base, body: new ReadableStream() }), /duplex option is required/);
    const recovered = await target.recordFirstRequest(base);
    assert.equal(recovered.status, 200, "unsupported stream rejection releases the parent request guard");
    assert.equal(recovered.coldRecorder.requestOrdinal, 1);
    assert.equal(target.requestOrdinal, 0, "all successful recordings stay out of the parent app graph");
  } finally { await target.close(); }
});

test("MIG-0639: RH-013 cold recording restores all 500-video/50000-member fixtures after warm seeding", async () => {
  const plan = { adminToken: "cold-rh013-complete-fixture" };
  const scenario = buildScenarios(plan).find((candidate) => candidate.id === "RH-013");
  const target = await createInprocTarget(plan);
  const expectedRows = [1, 500, 0, 50_000, 0, 0, 0, 0];
  try {
    const initial = scenario.kinds.normal(0, "warm-initial");
    assert.equal(initial.setup.length, 3, "normal generation supplies its one-time event/video/member seed");
    await target.exec(initial.setup);
    const warm = await target.recordForReplay(initial);
    assert.equal(warm.status, 200);
    assert.deepEqual(warm.d1PerQueryRows, expectedRows);
    const afterWarm = scenario.kinds.normal(1, "after-warm");
    assert.deepEqual(afterWarm.setup, [], "the warm generator retains its seed-once behavior");
    const first = await target.recordFirstRequest(afterWarm, scenario.prepareKind?.normal);
    const afterFirstCold = scenario.kinds.normal(2, "after-first-cold");
    assert.deepEqual(afterFirstCold.setup, []);
    const second = await target.recordFirstRequest(afterFirstCold, scenario.prepareKind?.normal);
    for (const cold of [first, second]) {
      assert.equal(cold.status, 200, "each fresh application/DB must receive the complete scenario fixture after the parent is seeded");
      assert.equal(cold.d1, 8);
      assert.deepEqual(cold.d1PerQueryRows, expectedRows, "each cold must exercise 500 videos and 50,000 members, not an empty 404 path");
      assert.equal(cold.coldRecorder.requestOrdinal, 1);
    }
    assert.notEqual(first.coldRecorder.threadId, second.coldRecorder.threadId);
    assert.deepEqual(scenario.prepareKind.normal.coldSetup, initial.setup, "same SQL and counts, without a smaller cold workload");
    assert.deepEqual(scenario.prepareKind.limit.coldSetup, initial.setup, "explicit first-limit diagnostics also retain the complete fixture");
    assert.equal(first.coldRequest.path, afterWarm.path);
    assert.equal(second.coldRequest.path, afterFirstCold.path);
    assert.deepEqual(scenario.kinds.normal(3, "still-warm").setup, [], "cold recording never resets the parent seed flag");
  } finally { await target.close(); }
});

test("percentile uses nearest rank on an ascending array", () => {
  const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(sorted, 50), 50);
  assert.equal(percentile(sorted, 95), 95);
  assert.equal(percentile(sorted, 99), 99);
  assert.equal(percentile(sorted, 100), 100);
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([7], 99), 7);
});

test("summarize sorts, drops non-finite values and reports max", () => {
  const s = summarize([5, 1, Number.NaN, 3, undefined, 100]);
  assert.deepEqual(s, { n: 4, p50: 3, p95: 100, p99: 100, max: 100 });
  assert.deepEqual(summarize([]), { n: 0, p50: null, p95: null, p99: null, max: null });
});

// Hypothetical receipts for gate unit tests, not native process/CPU evidence.
function hypotheticalColdSamples(count, firstIdentity, overrides = {}) {
  return Array.from({ length: count }, (_, i) => {
    const identity = firstIdentity + i;
    return {
      kind: "cold", cpuMs: 10, status: 200, unexpected: false, isFirstIsolateRequest: true,
      coldGeneration: `b${identity}`, coldProcessId: identity + 1000, requestOrdinal: 1,
      coldRecorder: { threadId: identity, requestOrdinal: 1 },
      ...overrides,
    };
  });
}

test("MIG-0639: malformed per-request CPU cannot be admitted with 50 valid rows", () => {
  const ok = WARM_KINDS.flatMap(kind =>
    Array.from({length:MIN_SAMPLES}, () => ({kind,cpuMs:1,status:200})));
  const baseline = {id:"BASELINE",runtimeClass:"S2",samples:ok};
  for (const bad of [-1,Number.NaN,Number.POSITIVE_INFINITY,undefined]) {
    const samples = [...ok,{kind:"normal",cpuMs:bad,status:200}];
    const rows = [{id:"RH-020",runtimeClass:"S2",samples},baseline];
    applyBudgetVerdicts(rows,{resolutionMs:0});
    assert.equal(rows[0].agg.kinds.normal.n,MIN_SAMPLES);
    assert.equal(rows[0].agg.kinds.normal.invalidCpuSamples,1);
    assert.equal(rows[0].agg.kinds.normal.meetsMinSamples,false);
    assert.equal(rows[0].agg.verdict,"STOP_SAMPLES");
  }
  assert.equal(judge(-1,7),"NOT_MEASURED");
  assert.equal(judge(Number.NaN,7),"NOT_MEASURED");
  assert.equal(judge(1,7,{resolutionMs:-0.1}),"NOT_MEASURED");
  assert.equal(judge(1,7,{noiseMs:Number.NaN}),"NOT_MEASURED");
  assert.deepEqual(summarize([-1,Number.NaN,2]),{n:1,p50:2,p95:2,p99:2,max:2});
  const cold = hypotheticalColdSamples(MIN_SAMPLES, 1, { cpuMs: 1 });
  const badCold = [...cold, ...hypotheticalColdSamples(1, 2 * MIN_SAMPLES + 1, { cpuMs: NaN })];
  const accepted = [
    {id:"RH-020",runtimeClass:"S2",samples:[...ok,...badCold]},
    {id:"BASELINE",runtimeClass:"S2",samples:[...ok,...hypotheticalColdSamples(MIN_SAMPLES, MIN_SAMPLES + 1, { cpuMs: 1 })]},
  ];
  applyBudgetVerdicts(accepted,{resolutionMs:0});
  const gate = enforceCpuMeasurementEnvironment(accepted,{
    mode:"wrangler",d1:"replay",platform:"linux",only:null,
    skipCold:false,coldSamples:MIN_SAMPLES,warmup:10,
  });
  assert.equal(gate.stopReason,"STOP_COLD",
    "even 50 certified cold observations cannot hide one malformed cold CPU row");
  assert.equal(accepted[0].agg.verdict,"STOP_COLD");
});

test("one heavy sample fails the budget even when p95 is far below it", () => {
  const samples = [
    ...Array.from({ length: 99 }, () => ({ kind: "normal", cpuMs: 1 })),
    { kind: "normal", cpuMs: 7.5 },
  ];
  const agg = aggregate(samples, { runtimeClass: "S2", resolutionMs: 0.1 });
  assert.equal(agg.kinds.normal.p95, 1);
  assert.equal(agg.kinds.normal.max, 7.5);
  assert.equal(agg.verdict, "FAIL");
});

test("judge: S2/S3 are strictly below the budget, S4 is at most", () => {
  assert.equal(judge(6.8, BUDGETS_MS.S2, { resolutionMs: 0.1 }), "PASS");
  assert.equal(judge(7, BUDGETS_MS.S2), "FAIL");
  assert.equal(judge(2, BUDGETS_MS.S4, { kind: "le" }), "PASS");
  assert.equal(judge(2.01, BUDGETS_MS.S4, { kind: "le" }), "FAIL");
  assert.equal(judge(null, BUDGETS_MS.S3), "NOT_MEASURED");
});

test("judge: clock resolution blocks a PASS that could really be over budget", () => {
  // integer-ms clock: a reported 6 may be 6.99, and 6 + 1 is not below 7
  assert.equal(judge(6, 7, { resolutionMs: 1 }), "INCONCLUSIVE");
  assert.equal(judge(5, 7, { resolutionMs: 1 }), "PASS");
});

test("MIG-0639: exact microsecond noise subtraction preserves strict and inclusive CPU boundaries", () => {
  for (const [budget, kind] of [[2, "le"], [4, "lt"], [7, "lt"], [8, "lt"]]) {
    const budgetUs = budget * 1000;
    for (let noiseUs = 0; noiseUs < 4000; noiseUs++) {
      for (const offset of [-1, 0, 1]) {
        const maxUs = budgetUs + noiseUs + offset;
        const expected = (kind === "le" ? maxUs <= budgetUs : maxUs < budgetUs)
          ? "PASS" : (kind === "le" ? offset > 0 : offset >= 0) ? "FAIL" : "INCONCLUSIVE";
        assert.equal(judge(maxUs / 1000, budget, { noiseMs: noiseUs / 1000, kind }),
          expected, JSON.stringify({ budgetUs, noiseUs, maxUs, kind }));
      }
    }
  }
  // Non-grid Node wall-time proxy values must not be silently rounded.
  assert.equal(judge(8.0001, 7, { noiseMs: 1.0002 }), "INCONCLUSIVE");
  assert.equal(judge(8.0002, 7, { noiseMs: 1.0001 }), "FAIL");
  assert.equal(judge(4.0001, 2, { noiseMs: 2.0001, kind: "le" }), "INCONCLUSIVE");
  assert.equal(judge(4.0002, 2, { noiseMs: 2.0001, kind: "le" }), "FAIL");
  // Resolution still gates PASS before noise compensation; invalid values fail closed.
  assert.equal(judge(6.9, 7, { resolutionMs: 0.1, noiseMs: 1 }), "INCONCLUSIVE");
  assert.equal(judge(8, 7, { noiseMs: NaN }), "NOT_MEASURED");
});

test("MIG-0639: strict and inclusive CPU limits reconcile exact upper and net boundaries with resolution", () => {
  const oracle = (max, budget, noise, resolution, kind) =>
    (kind === "le" ? max + resolution <= budget : max + resolution < budget)
      ? "PASS"
      : (kind === "le" ? max - noise > budget : max - noise >= budget)
        ? "FAIL" : "INCONCLUSIVE";
  for (const [budgetMs, kind] of [[2, "le"], [4, "lt"], [7, "lt"], [8, "lt"]]) {
    const budget = budgetMs * 1000;
    const check = (max, noise, resolution) => {
      assert.equal(judge(max / 1000, budgetMs, {
        noiseMs: noise / 1000, resolutionMs: resolution / 1000, kind,
      }), oracle(max, budget, noise, resolution, kind));
    };
    // Every possible integer-microsecond split of the upper boundary,
    // including adjacent values, and representative noise floors.
    for (let max = 0; max <= budget + 1; max++) {
      for (const offset of [-1, 0, 1]) {
        const resolution = budget - max + offset;
        if (resolution < 0) continue;
        for (const noise of [0, 1, 100, 3999, 4000, 8000]) check(max, noise, resolution);
      }
    }
    // Every microsecond baseline through 8 ms, including the range used
    // by the background benchmark, with nonzero measurement uncertainty.
    for (let noise = 0; noise <= 8000; noise++) {
      for (const offset of [-1, 0, 1]) {
        const max = budget + noise + offset;
        for (const resolution of [0, 1, 100, 101, 1000, 4000]) {
          check(max, noise, resolution);
        }
      }
    }
  }
});

test("judge: noise floor can excuse an over-budget reading but never a PASS", () => {
  assert.equal(judge(9, 7, { noiseMs: 5 }), "INCONCLUSIVE");
  assert.equal(judge(9, 7, { noiseMs: 1 }), "FAIL");
  assert.equal(judge(3, 7, { noiseMs: 5 }), "PASS");
});

test("MIG-0639: Node proxy, non-Linux, sim, partial and cold-skip never report formal CPU PASS", () => {
  const warm = WARM_KINDS.flatMap((kind) =>
    Array.from({length: MIN_SAMPLES}, () => ({kind, cpuMs: 0.5, status: 200})));
  // This fixture supplies hypothetical first-request evidence; it is not
  // evidence that an actual local or deployed measurement passed.
  const getResults = () => [
    {id:"RH-020", runtimeClass:"S2", samples:[...warm,...hypotheticalColdSamples(MIN_SAMPLES, 1)]},
    {id:"BASELINE", runtimeClass:"S2", samples:[...warm,...hypotheticalColdSamples(MIN_SAMPLES, MIN_SAMPLES + 1)]},
  ];
  const accepted = {mode:"wrangler", d1:"replay", platform:"linux", only:null,
    skipCold:false, coldSamples:MIN_SAMPLES, warmup:10};
  const matrix = [
    [{...accepted, mode:"inproc"}, "STOP_PROXY"],
    [{...accepted, platform:"win32"}, "STOP_PLATFORM"],
    [{...accepted, d1:"sim"}, "STOP_D1_SIM"],
    [{...accepted, only:["RH-020"]}, "STOP_PARTIAL"],
    [{...accepted, skipCold:true}, "STOP_COLD"],
    [{...accepted, coldSamples:49}, "STOP_COLD"],
    [{...accepted, warmup:0}, "STOP_WARMUP"],
  ];
  for (const [opts, reason] of matrix) {
    const rows = getResults();
    applyBudgetVerdicts(rows, {resolutionMs:0});
    assert.equal(rows[0].agg.verdict,"PASS","control samples pass warm math");
    const gate = enforceCpuMeasurementEnvironment(rows, opts);
    assert.deepEqual(gate,{eligible:false,stopReason:reason});
    assert.equal(rows[0].agg.verdict,reason);
    assert.equal(rows[1].agg.verdict,"NOISE_FLOOR");
  }
  const full = getResults();
  applyBudgetVerdicts(full, {resolutionMs:0});
  assert.deepEqual(enforceCpuMeasurementEnvironment(full,accepted),
    {eligible:true,stopReason:null});
  assert.equal(full[0].agg.verdict,"PASS");
  // A qualifying platform flag alone cannot hide missing or anomalous cold
  // samples. Remove a REAL cold observation and re-aggregate: mutating only
  // agg.kinds.cold.n would leave the new meetsMinSamples gate unchanged.
  const removedColdAt = full[0].samples.findIndex((sample) => sample.kind === "cold");
  assert.ok(removedColdAt >= 0);
  full[0].samples.splice(removedColdAt, 1);
  applyBudgetVerdicts(full, {resolutionMs:0});
  assert.equal(full[0].agg.kinds.cold.n,MIN_SAMPLES-1);
  assert.equal(full[0].agg.kinds.cold.meetsMinSamples,false);
  assert.equal(full[0].agg.kinds.cold.verifiedIsolateStarts,MIN_SAMPLES-1);
  assert.deepEqual(enforceCpuMeasurementEnvironment(full,accepted),
    {eligible:false,stopReason:"STOP_COLD"});
  assert.equal(full[0].agg.verdict,"STOP_COLD");
  const baselineFail=getResults();
  baselineFail[1].samples=WARM_KINDS.flatMap((kind) =>
    Array.from({length:MIN_SAMPLES},()=>({kind,cpuMs:4,status:200}))).concat(hypotheticalColdSamples(MIN_SAMPLES, MIN_SAMPLES + 1));
  applyBudgetVerdicts(baselineFail,{resolutionMs:0});
  enforceCpuMeasurementEnvironment(baselineFail,{...accepted,mode:"inproc"});
  assert.equal(baselineFail[0].agg.verdict,"STOP_BASELINE","preserve stricter baseline STOP");
});

test("MIG-0639: every requested cold observation must be present and verified", () => {
  const warm = WARM_KINDS.flatMap(kind =>
    Array.from({ length: MIN_SAMPLES }, () => ({ kind, cpuMs: 0.5, status: 200, unexpected: false })));
  const cold = (count, start, verified = true) => hypotheticalColdSamples(count, start, { isFirstIsolateRequest: verified });
  const options = { mode: "wrangler", d1: "replay", platform: "linux", only: null, skipCold: false, warmup: 10 };
  for (const requested of [MIN_SAMPLES, MIN_SAMPLES + 1, 2 * MIN_SAMPLES]) {
    for (const affectedId of ["RH-020", "BASELINE"]) {
      for (const shape of ["exact", "missing", "extra", "unverified", "extra-unverified", "invalid-cpu", "unexpected"]) {
        const results = ["RH-020", "BASELINE"].map((id, i) => ({ id, runtimeClass: "S2", samples: [...warm, ...cold(requested, i * requested + 1)] }));
        const affected = results.find(r => r.id === affectedId);
        if (shape === "missing") affected.samples.pop();
        if (shape === "extra") affected.samples.push(...cold(1, 2 * requested + 1));
        if (shape === "unverified") affected.samples.at(-1).isFirstIsolateRequest = false;
        if (shape === "extra-unverified") affected.samples.push(...cold(1, 2 * requested + 1, false));
        if (shape === "invalid-cpu") affected.samples.at(-1).cpuMs = NaN;
        if (shape === "unexpected") affected.samples.at(-1).unexpected = true;
        applyBudgetVerdicts(results, { resolutionMs: 0 });
        assert.equal(results[0].agg.verdict, "PASS", "warm arithmetic remains independent of cold");
        const rows = affected.samples.filter(row => row.kind === "cold");
        const gate = enforceCpuMeasurementEnvironment(results, { ...options, coldSamples: requested });
        const eligible = shape === "exact";
        assert.deepEqual(gate, { eligible, stopReason: eligible ? null : "STOP_COLD" });
        assert.equal(results[0].agg.verdict, eligible ? "PASS" : "STOP_COLD");
        assert.equal(results[1].agg.verdict, "NOISE_FLOOR");
        assert.equal(affected.agg.kinds.cold.n, rows.length - (shape === "invalid-cpu" ? 1 : 0));
        assert.equal(affected.agg.kinds.cold.verifiedIsolateStarts, rows.filter(row => row.isFirstIsolateRequest === true).length);
        assert.equal(affected.agg.kinds.cold.coldStarts.length, rows.length);
        assert.equal(affected.samples.filter(row => row.kind === "cold").length, rows.length);
        assert.equal(affected.agg.overallMax, 0.5);
      }
    }
  }
  for (const requested of [NaN, Infinity, MIN_SAMPLES + 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const results = ["RH-020", "BASELINE"].map((id, i) => ({ id, runtimeClass: "S2", samples: [...warm, ...cold(MIN_SAMPLES, i * MIN_SAMPLES + 1)] }));
    applyBudgetVerdicts(results, { resolutionMs: 0 });
    assert.deepEqual(enforceCpuMeasurementEnvironment(results, { ...options, coldSamples: requested }),
      { eligible: false, stopReason: "STOP_COLD" });
  }
});

test("MIG-0639: cold receipt identities must be consistent across all scenarios including BASELINE", () => {
  const warm = WARM_KINDS.flatMap(kind =>
    Array.from({ length: MIN_SAMPLES }, () => ({ kind, cpuMs: 0.5, status: 200, unexpected: false })));
  const options = { mode: "wrangler", d1: "replay", platform: "linux", only: null, skipCold: false, warmup: 10, coldSamples: MIN_SAMPLES };
  const makeResults = () => ["RH-020", "RH-021", "BASELINE"].map((id, i) => ({
    id, runtimeClass: "S2", samples: [...warm, ...hypotheticalColdSamples(MIN_SAMPLES, i * MIN_SAMPLES + 1)],
  }));
  const cases = [
    ["valid", () => {}, true],
    ["reused OS pid", (row, local, other) => { row.coldProcessId = other.coldProcessId; }, true],
    ["duplicate generation within scenario", (row, local) => { row.coldGeneration = local.coldGeneration; }],
    ["duplicate generation across scenarios", (row, local, other) => { row.coldGeneration = other.coldGeneration; }],
    ["missing generation", row => { delete row.coldGeneration; }],
    ["malformed generation", row => { row.coldGeneration = "b0"; }],
    ["non-string generation", row => { row.coldGeneration = 17; }],
    ["wrong request ordinal", row => { row.requestOrdinal = 2; }],
    ["string request ordinal", row => { row.requestOrdinal = "1"; }],
    ["missing request ordinal", row => { delete row.requestOrdinal; }],
    ["missing pid", row => { delete row.coldProcessId; }],
    ["zero pid", row => { row.coldProcessId = 0; }],
    ["fractional pid", row => { row.coldProcessId = 1.5; }],
    ["unsafe pid", row => { row.coldProcessId = Number.MAX_SAFE_INTEGER + 1; }],
    ["missing recorder", row => { delete row.coldRecorder; }],
    ["wrong recorder ordinal", row => { row.coldRecorder.requestOrdinal = 2; }],
    ["missing recorder ordinal", row => { delete row.coldRecorder.requestOrdinal; }],
    ["invalid recorder thread", row => { row.coldRecorder.threadId = 0; }],
    ["fractional recorder thread", row => { row.coldRecorder.threadId = 1.5; }],
    ["duplicate recorder within scenario", (row, local) => { row.coldRecorder.threadId = local.coldRecorder.threadId; }],
    ["duplicate recorder across scenarios", (row, local, other) => { row.coldRecorder.threadId = other.coldRecorder.threadId; }],
  ];
  for (const [label, mutate, eligible = false] of cases) {
    for (let affected = 0; affected < 3; affected++) {
      const results = makeResults();
      const cold = results[affected].samples.filter(row => row.kind === "cold");
      const other = results[(affected + 1) % results.length].samples.find(row => row.kind === "cold");
      mutate(cold.at(-1), cold[0], other);
      applyBudgetVerdicts(results, { resolutionMs: 0 });
      const receipts = results.map(r => r.agg.kinds.cold.coldStarts);
      for (const r of results) {
        assert.equal(r.agg.kinds.cold.n, MIN_SAMPLES, label);
        assert.equal(r.agg.kinds.cold.verifiedIsolateStarts, MIN_SAMPLES, label);
      }
      assert.deepEqual(enforceCpuMeasurementEnvironment(results, options),
        { eligible, stopReason: eligible ? null : "STOP_COLD" }, label);
      for (const [i, r] of results.entries()) {
        assert.equal(r.agg.verdict, r.id === "BASELINE" ? "NOISE_FLOOR" : eligible ? "PASS" : "STOP_COLD", label);
        assert.equal(r.agg.overallMax, 0.5, label);
        assert.equal(r.agg.kinds.cold.coldStarts, receipts[i], label);
        assert.equal(r.agg.kinds.cold.coldStarts.length, MIN_SAMPLES, label);
      }
    }
  }
  // A contradictory receipt must not override an earlier environment STOP
  // or stricter warm baseline/sample failure.
  const results = makeResults();
  delete results[0].samples.at(-1).coldRecorder;
  applyBudgetVerdicts(results, { resolutionMs: 0 });
  assert.equal(enforceCpuMeasurementEnvironment(results, { ...options, mode: "inproc" }).stopReason, "STOP_PROXY");
  for (const verdict of ["STOP_BASELINE", "STOP_SAMPLES"]) {
    results[0].agg.verdict = verdict;
    assert.equal(enforceCpuMeasurementEnvironment(results, options).stopReason, "STOP_COLD");
    assert.equal(results[0].agg.verdict, verdict);
  }
});

test("MIG-0639: declared measured warm counts must be complete for every required kind", () => {
  const namedKinds = ["scheduled-warm", "realtime-warm"];
  const required = [...WARM_KINDS, ...namedKinds];
  const makeResults = count => ["RH-013", "RH-020", "BASELINE"].map((id, i) => ({
    id, runtimeClass: "S2", expectedWarmKinds: id === "RH-013" ? namedKinds : [],
    samples: (id === "RH-013" ? required : WARM_KINDS).flatMap(kind =>
      Array.from({ length: count }, () => ({ kind, cpuMs: 0.5, status: 200, unexpected: false })))
      .concat(hypotheticalColdSamples(MIN_SAMPLES, i * MIN_SAMPLES + 1, { cpuMs: 100 })),
  }));
  const env = { mode: "wrangler", d1: "replay", platform: "linux", only: null, skipCold: false, coldSamples: MIN_SAMPLES, warmup: 10 };
  for (const requested of [MIN_SAMPLES, MIN_SAMPLES + 1, 2 * MIN_SAMPLES]) {
    for (const affectedId of ["RH-013", "RH-020", "BASELINE"]) {
      for (const kind of affectedId === "RH-013" ? required : WARM_KINDS) {
        for (const shape of ["exact", "missing", "extra", "absent", "invalid", "unexpected"]) {
          const results = makeResults(requested);
          const affected = results.find(r => r.id === affectedId);
          const index = affected.samples.findIndex(row => row.kind === kind);
          if (shape === "missing") affected.samples.splice(index, 1);
          if (shape === "extra") affected.samples.push({ ...affected.samples[index] });
          if (shape === "absent") affected.samples = affected.samples.filter(row => row.kind !== kind);
          if (shape === "invalid") affected.samples[index].cpuMs = NaN;
          if (shape === "unexpected") affected.samples[index].unexpected = true;
          const evidence = applyBudgetVerdicts(results, { resolutionMs: 0, measuredCount: requested });
          const valid = shape === "exact";
          assert.equal(evidence.quietBaseline, valid || affectedId !== "BASELINE", affectedId + "/" + kind + "/" + shape);
          for (const r of results) {
            const expected = r.id === "BASELINE" ? "NOISE_FLOOR" :
              !valid && affectedId === "BASELINE" ? "STOP_BASELINE" :
              !valid && r.id === affectedId ? "STOP_SAMPLES" : "PASS";
            assert.equal(r.agg.verdict, expected, affectedId + "/" + kind + "/" + shape);
            assert.equal(r.agg.overallMax, 0.5);
            assert.equal(r.agg.coldMax, 100);
            assert.equal(r.agg.kinds.cold.n, MIN_SAMPLES);
          }
          assert.equal(affected.agg.kinds[kind]?.n ?? 0,
            shape === "absent" ? 0 : requested + (shape === "extra" ? 1 : shape === "missing" || shape === "invalid" ? -1 : 0));
          assert.deepEqual(enforceCpuMeasurementEnvironment(results, env), { eligible: true, stopReason: null });
          assert.equal(results[0].agg.verdict, !valid && affectedId === "BASELINE" ? "STOP_BASELINE" :
            !valid && affectedId === "RH-013" ? "STOP_SAMPLES" : "PASS");
          assert.equal(results[1].agg.verdict, !valid && affectedId === "BASELINE" ? "STOP_BASELINE" :
            !valid && affectedId === "RH-020" ? "STOP_SAMPLES" : "PASS");
        }
      }
    }
  }
  for (const count of [0, MIN_SAMPLES - 1, NaN, Infinity, MIN_SAMPLES + 0.5, Number.MAX_SAFE_INTEGER + 1, "50"]) {
    const rows = makeResults(MIN_SAMPLES);
    assert.equal(applyBudgetVerdicts(rows, { resolutionMs: 0, measuredCount: count }).quietBaseline, false);
    assert.equal(rows[0].agg.verdict, "STOP_BASELINE");
    assert.equal(rows[1].agg.verdict, "STOP_BASELINE");
  }
  const legacy = makeResults(MIN_SAMPLES + 1);
  assert.equal(applyBudgetVerdicts(legacy, { resolutionMs: 0 }).quietBaseline, true);
  assert.equal(legacy[0].agg.verdict, "PASS", "minimum-only arithmetic caller retains its contract");
  assert.equal(legacy[1].agg.verdict, "PASS");
});

test("MIG-0639: generic standard warmup receipts gate measured budget without contributing CPU", async () => {
  const opts = { samples: MIN_SAMPLES, warmup: 10, coldSamples: MIN_SAMPLES };
  const env = { ...opts, mode: "wrangler", d1: "replay", platform: "linux" };
  const scenario = { kinds: Object.fromEntries(WARM_KINDS.map(kind => [kind, () => ({
    kind, expect: [kind === "invalid" ? 400 : 200], expectCache: "HIT", expectPlaylist: {},
  })])) };
  async function measure(id, faultAt = -1, fault = {}) {
    let calls = 0;
    const target = {
      record: async () => null,
      run: async spec => ({
        status: spec.expect[0], cpuMs: 1, bytes: 1, cacheState: "HIT", responseBodyMismatch: false, bodyHash: "a".repeat(64),
        ...(calls++ === faultAt ? fault : {}),
      }),
    };
    const standardWarmupReceipts = [];
    const samples = await runScenario(target, scenario, opts, { tagSeq: 0 }, [], standardWarmupReceipts);
    assert.equal(calls, 3 * (opts.warmup + opts.samples));
    assert.equal(samples.length, 3 * opts.samples);
    assert.equal(standardWarmupReceipts.length, 3 * opts.warmup);
    assert.ok([...samples, ...standardWarmupReceipts].every(row => !Object.hasOwn(row, "bodyHash")));
    samples.push(...hypotheticalColdSamples(opts.coldSamples, id === "BASELINE" ? 1 : opts.coldSamples + 1, { cpuMs: 100 }));
    return { id, runtimeClass: "S2", samples, standardWarmupReceipts };
  }
  const apply = (base, route) => {
    const rows = [base, route];
    const baseline = applyBudgetVerdicts(rows, { resolutionMs: .1, standardWarmupCount: opts.warmup });
    assert.equal(enforceCpuMeasurementEnvironment(rows, env).eligible, true);
    assert.equal(baseline.noiseFloorMs, 1);
    assert.equal(route.agg.overallMax, 1);
    return baseline;
  };
  for (const fault of [{ status: 503 }, { replayStatusMismatch: true },
    { replayRowsMismatch: true }, { bodyReuseMismatch: true }, { responseBodyMismatch: true },
    { responseBodyMismatch: undefined }, { cacheState: "MISS" }, { cpuMs: NaN },
    { cpuMs: -1 }, { cpuMs: Infinity }]) {
    for (let kind = 0; kind < 3; kind++) for (const id of ["BASELINE", "RH-020"]) {
      const at = kind * (opts.warmup + opts.samples);
      const base = await measure("BASELINE", id === "BASELINE" ? at : -1, fault);
      const route = await measure("RH-020", id === "RH-020" ? at : -1, fault);
      const baseline = apply(base, route);
      assert.equal(base.agg.standardWarmupEvidence.valid, id !== "BASELINE");
      assert.equal(route.agg.standardWarmupEvidence.valid, id !== "RH-020");
      assert.equal(baseline.quietBaseline, id !== "BASELINE");
      assert.equal(route.agg.verdict, id === "BASELINE" ? "STOP_BASELINE" : "STOP_SAMPLES");
    }
  }
  const base = await measure("BASELINE", 0, { cpuMs: 99 });
  const route = await measure("RH-020", 0, { cpuMs: 99 });
  assert.equal(apply(base, route).quietBaseline, true);
  assert.equal(route.agg.verdict, "PASS");
  assert.equal(base.agg.standardWarmupEvidence.receipts[0].cpuMs, 99);
  assert.equal(route.agg.standardWarmupEvidence.receipts[20].status, 400);
  const good = route.standardWarmupReceipts;
  for (const receipts of [undefined, [], good.slice(1), [...good, good[0]],
    Array(good.length), [good[10], ...good.slice(1)], [{ ...good[0], unexpected: undefined }, ...good.slice(1)]]) {
    route.standardWarmupReceipts = receipts;
    assert.equal(apply(base, route).quietBaseline, true);
    assert.equal(route.agg.standardWarmupEvidence.valid, false);
    assert.equal(route.agg.verdict, "STOP_SAMPLES");
  }
  // With no requested warmups an empty receipt is valid, but the existing
  // environment gate still refuses a formal run below ten warmups.
  base.standardWarmupReceipts = [];
  route.standardWarmupReceipts = [];
  applyBudgetVerdicts([base, route], { resolutionMs: .1, standardWarmupCount: 0 });
  assert.equal(base.agg.standardWarmupEvidence.valid, true);
  assert.equal(enforceCpuMeasurementEnvironment([base, route], { ...env, warmup: 0 }).stopReason, "STOP_WARMUP");
  assert.equal(route.agg.verdict, "STOP_WARMUP");
});

test("MIG-0639 RH-013: bad prime evidence stops both discarded and measured named warm paths", async () => {
  const digest = "a".repeat(64);
  const opts = { warmup: 1, samples: 1 };
  const run = async (kind, at = -1, fault = {}) => {
    const events = [], rows = [], warmups = [];
    let namedCalls = 0;
    const mode = { path: "/named", expectCache: kind === "scheduled-warm" ? "HIT" : "BYPASS", verifyBodyReuse: true };
    const sc = { kinds: Object.fromEntries(WARM_KINDS.map(k => [k, () => ({ path: "/standard", expect: [200] })])),
      warmModes: { [kind]: mode } };
    const target = {
      supportsCacheApi: true, exec: async () => {},
      clearCache: async () => { events.push("clear"); },
      reload: async () => { events.push("reload"); },
      record: async spec => { if (spec.path === "/named") events.push("record"); return { path: spec.path }; },
      run: async (spec, rec) => {
        assert.equal(rec.path, spec.path);
        if (spec.path === "/standard") return { status: 200, cpuMs: 1 };
        const index = namedCalls++;
        events.push("run");
        return { status: 200, cpuMs: index < 2 ? 99 : 1, replayStatusMismatch: false, replayRowsMismatch: false,
          cacheState: index % 2 === 0 && kind === "scheduled-warm" ? "MISS" : mode.expectCache, bodyHash: digest,
          ...(at === index ? fault : {}) };
      },
    };
    let error = null;
    try { await runScenario(target, sc, opts, { tagSeq: 0 }, rows, warmups); }
    catch (e) { error = e; }
    return { events, rows, warmups, namedCalls, error };
  };
  for (const kind of ["scheduled-warm", "realtime-warm"]) {
    const reset = kind === "scheduled-warm" ? "clear" : "reload";
    for (const at of [0, 2]) {
      for (const fault of [{ status: 503 }, { replayStatusMismatch: true }, { replayRowsMismatch: true },
        { replayStatusMismatch: undefined }, { replayRowsMismatch: undefined },
        { responseBodyMismatch: true }, { bodyReuseMismatch: true }, { cpuMs: NaN }, { cpuMs: -1 },
        { cpuMs: Infinity }, { bodyHash: undefined }, { bodyHash: "not-a-hash" }]) {
        const r = await run(kind, at, fault);
        assert.match(r.error?.message ?? "", /RH-013 .* (prime returned 503|invalid prime evidence)/);
        assert.equal(r.namedCalls, at + 1, "never issue another request after the bad prime");
        assert.equal(r.rows.length, 3, "only standard measured rows exist");
        assert.equal(r.warmups.length, at === 0 ? 3 : 4, "retain only completed warmup receipts");
        assert.deepEqual(r.events, at === 0 ? [reset, "record", "record", "run"] :
          [reset, "record", "record", "run", "run", reset, "record", "record", "run"]);
      }
    }
    const healthy = await run(kind);
    assert.equal(healthy.error, null);
    assert.equal(healthy.namedCalls, 4);
    assert.deepEqual(healthy.events, [reset, "record", "record", "run", "run", reset, "record", "record", "run", "run"]);
    assert.equal(healthy.rows.length, 4);
    assert.equal(healthy.rows[3].kind, kind);
    assert.equal(healthy.rows[3].cpuMs, 1, "discarded prime CPU never becomes measured CPU");
    assert.equal(healthy.rows[3].unexpected, false);
    assert.ok([...healthy.rows, ...healthy.warmups].every(row => !Object.hasOwn(row, "bodyHash")), "generic named path does not retain response digests");
    assert.equal(healthy.warmups.length, 4);
    assert.equal(healthy.warmups[3].kind, kind);
    assert.equal(healthy.warmups[3].cpuMs, 99, "discarded reuse path remains diagnostic only");
    assert.equal(healthy.warmups[3].unexpected, false);
    const complete = (kinds) => kinds.flatMap(k => Array.from({length: MIN_SAMPLES}, () =>
      ({kind:k, cpuMs:1, status:200, unexpected:false})));
    const verdict = (receipts) => {
      const baseline = {id:"BASELINE", runtimeClass:"S2", samples:complete(WARM_KINDS),
        standardWarmupReceipts:healthy.warmups.slice(0, 3)};
      const route = {id:"RH-013", runtimeClass:"S2", expectedWarmKinds:[kind],
        samples:complete([...WARM_KINDS, kind]), standardWarmupReceipts:receipts};
      applyBudgetVerdicts([baseline, route], {resolutionMs:.1, standardWarmupCount:1, measuredCount:MIN_SAMPLES});
      assert.equal(route.agg.overallMax, 1);
      return route.agg.verdict;
    };
    assert.equal(verdict(healthy.warmups), "PASS");
    for (const receipts of [healthy.warmups.slice(0,3), [...healthy.warmups, healthy.warmups[3]],
      [healthy.warmups[3], ...healthy.warmups.slice(0,3)], Array(4),
      [...healthy.warmups.slice(0,3), {...healthy.warmups[3], unexpected:undefined}]]) {
      assert.equal(verdict(receipts), "STOP_SAMPLES");
    }
    for (const fault of [{status:503}, {bodyHash:"b".repeat(64)}, {cpuMs:NaN}, {cacheState:"MISS"},
      {replayStatusMismatch:true}, {replayRowsMismatch:true}, {responseBodyMismatch:true},
      {bodyReuseMismatch:true}]) {
      const discarded = await run(kind, 1, fault);
      assert.equal(discarded.error, null);
      assert.equal(discarded.namedCalls, 4);
      assert.equal(discarded.rows[3].unexpected, false, "measured pair remains healthy");
      assert.equal(verdict(discarded.warmups), "STOP_SAMPLES", "bad discarded named receipt cannot certify the run");
    }
    const changedBody = await run(kind, 3, { bodyHash: "b".repeat(64) });
    assert.equal(changedBody.error, null);
    assert.equal(changedBody.rows[3].unexpected, true, "measured body reuse mismatch still rejected");
  }
});

test("MIG-0639 RH-013: scheduled/realtime warm maximum is budgeted and both modes are required", () => {
  const rows = (ms, kind) => Array.from({ length: MIN_SAMPLES },
    () => ({ kind, cpuMs: ms, status: 200 }));
  const baseline = WARM_KINDS.flatMap(kind => rows(1,kind)).concat(rows(300,"cold"));
  const standard = WARM_KINDS.flatMap(kind => rows(2,kind));
  const extra = [
    ...rows(12,"scheduled-warm"), ...rows(3,"realtime-warm"), ...rows(400,"cold"),
  ];
  const mk = (samples) => [
    {id:"RH-013",runtimeClass:"S2",expectedWarmKinds:["scheduled-warm","realtime-warm"],samples},
    {id:"BASELINE",runtimeClass:"S2",samples:baseline},
  ];
  const full = mk([...standard,...extra]);
  const gate = applyBudgetVerdicts(full,{resolutionMs:0});
  assert.equal(gate.noiseFloorMs,1,"cold 300ms cannot contaminate warm baseline");
  assert.equal(full[0].agg.overallMax,12,"scheduled-warm over budget must enter warm maximum");
  assert.equal(full[0].agg.coldMax,400,"cold remains separately diagnostic");
  assert.equal(full[0].agg.verdict,"FAIL","12ms-1ms warm noise exceeds S2 <7ms");
  assert.equal(full[0].agg.kinds["realtime-warm"].n,MIN_SAMPLES);
  assert.match(renderMarkdown(full,{digits:1,label:"RH-013 test"}),/\| RH-013.*\| 12\.0 \| 400\.0 \| FAIL \|/);
  const missing = mk([...standard,...rows(12,"scheduled-warm"),...rows(400,"cold")]);
  applyBudgetVerdicts(missing,{resolutionMs:0});
  assert.equal(missing[0].agg.verdict,"STOP_SAMPLES",
    "a missing named warm mode must not yield PASS/FAIL acceptance");
  const incomplete = mk([...standard,...rows(2,"scheduled-warm").slice(1),...rows(2,"realtime-warm")]);
  applyBudgetVerdicts(incomplete,{resolutionMs:0});
  assert.equal(incomplete[0].agg.verdict,"STOP_SAMPLES",
    "49 valid special-warm samples cannot qualify");
  const anomalous = mk([...standard,...rows(2,"scheduled-warm"),
    ...rows(2,"realtime-warm").map((sample,i) => ({...sample,unexpected:i===0}))]);
  applyBudgetVerdicts(anomalous,{resolutionMs:0});
  assert.equal(anomalous[0].agg.verdict,"STOP_SAMPLES",
    "unexpected cache/body-reuse semantics block acceptance");
});

test("MIG-0639: invalid V8 profiler calibration must never generate CPU PASS", () => {
  const fixture = (idle,light,heavy) => [
    {route:"burn",iters:0,profilerBusyMs:idle},
    {route:"burn",iters:2_000_000,profilerBusyMs:light},
    {route:"burn",iters:20_000_000,profilerBusyMs:heavy},
  ];
  assert.deepEqual(validateCpuProfilerCalibration(fixture(0.2,20,240)),
    {idleMs:0.2,lightMs:20,heavyMs:240});
  // Calibration admission must not depend on a display-rounded 0.01ms value.
  assert.deepEqual(validateCpuProfilerCalibration(fixture(0.001,1,10.002)),
    {idleMs:0.001,lightMs:1,heavyMs:10.002});
  assert.deepEqual(validateCpuProfilerCalibration(fixture(0,5,10.001)),
    {idleMs:0,lightMs:5,heavyMs:10.001});
  // Floating-point addition of integer microsecond deltas may be slightly
  // above or below an exact threshold; recover microsecond precision.
  assert.equal(requireCalibrationCpuMs({status:200,cpuMs:0.9999999999999999}),1);
  assert.equal(requireCalibrationCpuMs({status:200,cpuMs:0.999}),0.999);
  assert.equal(requireCalibrationCpuMs({status:200,cpuMs:0}),0);
  assert.equal(requireCalibrationCpuMs({status:200,cpuMs:10.002}),10.002);
  for (const receipt of [null,{}, {status:200}, {status:200,cpuMs:NaN},
    {status:200,cpuMs:Infinity}, {status:200,cpuMs:-1}, {status:200,cpuMs:"20"},
    {status:200,cpuMs:Number.MAX_SAFE_INTEGER}, ...[0,201,204,302,400,401,429,500,503,"200"].map(status=>({status,cpuMs:240}))]) {
    assert.throws(()=>requireCalibrationCpuMs(receipt), /CPU profiler calibration failed/);
  }
  for (const rows of [
    fixture(0,0,0), // an attached inspector returning no samples
    fixture(0,0,200), // a broken 2M sampling step
    fixture(0,9,9), // the 10x larger burn does not scale
    fixture(0,2,9), // profiler cannot reliably resolve even 10ms
    fixture(150,20,160), // heavy CPU indistinguishable from idle noise
    fixture(0,NaN,200),
    fixture(0,2,Infinity),
    fixture(0,2,-1),
    fixture(0,20,40), // strict 2× lower bound
    fixture(0,0.999,20), // 0.999 must not become 1.00
    fixture(0,1,10.000000000000002), // floating-point noise is not a positive margin
    fixture(0.001,1,10.001), // exact idle + 10ms is not sufficient
    fixture(0,5.001,10.002), // exact 2x at microsecond precision
    fixture(0,Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER),
    [],
  ]) {
    assert.throws(() => validateCpuProfilerCalibration(rows),
      /CPU profiler calibration failed/, "unreliable profiler must abort benchmark");
  }
});

test("MIG-0639: post-reload local probes cannot masquerade as isolate-first cold", async () => {
  const scenarios = [
    { id:"A", kinds: { normal: () => ({ method:"GET",path:"/a",expect:[200] }) } },
    { id:"B", kinds: { normal: () => ({ method:"GET",path:"/b",expect:[200] }) } },
  ];
  let reloads = 0, probes = 0;
  const target = {
    setR2: async () => {},
    exec: async () => {},
    record: async () => null,
    reload: async () => { reloads++; },
    run: async () => { probes++; return {status:200,cpuMs:1,d1:0,bytes:2}; },
  };
  const cold = await runCold(target,scenarios,{coldSamples:MIN_SAMPLES});
  assert.equal(reloads,2*MIN_SAMPLES,"each diagnostic request has its own reload");
  assert.equal(probes,2*MIN_SAMPLES);
  for (const route of scenarios) {
    const samples = cold.get(route.id);
    assert.equal(samples.length,MIN_SAMPLES);
    assert.ok(samples.every(r=>r.isFirstIsolateRequest===false),
      "ping/script warm-up and shared isolates prevent genuine first-call provenance");
  }
  const warm = WARM_KINDS.flatMap(kind => Array.from({length:MIN_SAMPLES},
    () => ({kind,cpuMs:1,status:200})));
  const rows = [
    {id:"A",runtimeClass:"S2",samples:[...warm,...cold.get("A")]},
    {id:"BASELINE",runtimeClass:"S2",samples:[
      ...warm,...cold.get("B")]},
  ];
  applyBudgetVerdicts(rows,{resolutionMs:0});
  assert.equal(rows[0].agg.kinds.cold.n,MIN_SAMPLES);
  assert.equal(rows[0].agg.kinds.cold.verifiedIsolateStarts,0);
  const opts={mode:"wrangler",d1:"replay",platform:"linux",coldSamples:MIN_SAMPLES,
    warmup:10,skipCold:false,only:null};
  const gate=enforceCpuMeasurementEnvironment(rows,opts);
  assert.deepEqual(gate,{eligible:false,stopReason:"STOP_COLD"});
  assert.equal(rows[0].agg.verdict,"STOP_COLD");
});

test("MIG-0639: generated cold worker seeds replay before its first fetch and counts harness requests", async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  const coldScript = [{
    identity: replayIdentity(["d1.first", "SELECT", [], []]),
    result: { id: "cold-result" },
  }];
  const make = (generation) => loadReplayWorker(generation, coldScript,
    'return Response.json(await env.DB.prepare("SELECT").first());');
  try {
    const fresh = await make("fresh-first");
    assert.deepEqual(globalThis.__flamenodeBenchIdentity, { build: "fresh-first", requests: 0 });
    const response = await fresh.fetch(new Request("http://bench.local/probe", {
      headers: { "x-bench-script": "cold" },
    }), {}, {});
    assert.deepEqual(await response.json(), { id: "cold-result" });
    assert.equal(response.headers.get("x-bench-build"), "fresh-first");
    assert.equal(response.headers.get("x-bench-request"), "1");
    assert.equal(response.headers.get("x-bench-replay-complete"), "1");
    assert.equal(response.headers.get("x-bench-d1"), "1");
    assert.equal(response.headers.get("x-bench-returned-rows"), "1");
    assert.equal(response.headers.get("x-bench-query-rows"), "1");
    const warmed = await make("warmed-by-ping");
    await warmed.fetch(new Request("http://bench.local/__bench/ping"), {}, {});
    const afterPing = await warmed.fetch(new Request("http://bench.local/probe", {
      headers: { "x-bench-script": "cold" },
    }), {}, {});
    assert.equal(afterPing.headers.get("x-bench-request"), "2", "a setup request invalidates cold provenance");
    assert.equal(afterPing.headers.get("x-bench-replay-complete"), "1");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
  }
});

test("MIG-0639: cold runner uses the isolated recorder fixture and identical serialized request", async () => {
  const fixture = { r2Objects: { "selected.json": "selected fixture" } };
  const spec = { method: "POST", path: "/cold", expect: [200], setup: [{ sql: "fixture SQL", params: [] }], body: "input", clearCache: true };
  const coldRequest = { ...spec, body: new Uint8Array([105, 110, 112, 117, 116]), headers: [["content-type", "text/plain;charset=UTF-8"]] };
  const record = { script: [], coldRequest, coldRecorder: { threadId: 123, requestOrdinal: 1 } };
  let cacheCleared = 0;
  const unexpected = async () => { throw new Error("warmed recorder/setup must not serve a cold replay"); };
  const inproc = { exec: unexpected, setR2: unexpected, recordForReplay: unexpected,
    recordFirstRequest: async (actualSpec, actualFixture) => {
      assert.equal(cacheCleared, 1, "persistent Cache API data is cleared through the previous worker before recording");
      assert.equal(actualSpec, spec);
      assert.equal(actualFixture, fixture);
      return record;
    }, close: async () => {},
  };
  const wr = { cpuSource: "local D1/R2 SIMULATOR CPU INCLUDED (--d1 sim)", close: async () => {}, clearCache: async () => { cacheCleared += 1; },
    runFirstRequest: async (actualSpec, actualRecord) => {
      assert.equal(actualSpec, coldRequest);
      assert.equal(actualRecord, record);
      return { status: 200, cpuMs: 1, bytes: 2, isFirstIsolateRequest: true, requestOrdinal: 1 };
    },
  };
  const samples = await runCold(createReplayTarget(inproc, wr), [{ id: "fixture", prepareKind: { normal: fixture }, kinds: { normal: () => spec } }], { coldSamples: 1 });
  const result = samples.get("fixture")[0];
  assert.equal(result.unexpected, false);
  assert.deepEqual(result.coldRecorder, record.coldRecorder);
  assert.deepEqual(aggregate([result], { runtimeClass: "S2", resolutionMs: 0.1 }).kinds.cold.coldStarts[0].recorder, record.coldRecorder);
});

test("MIG-0639: replay target preserves live workerd CPU profiler quantum", async () => {
  let quantumMs = 0.1;
  let closedWr = false;
  let closedInproc = false;
  const wr = {
    name: "wrangler",
    get resolutionMs() { return quantumMs; },
    cpuSource: "V8 profiler local D1/R2 SIMULATOR CPU INCLUDED (--d1 sim)",
    close: async () => { closedWr = true; },
    run: async () => ({ cpuMs: 6 }),
  };
  const inproc = {
    exec: async () => {},
    setR2: async () => {},
    recordForReplay: async () => ({ script: [] }),
    close: async () => { closedInproc = true; },
  };
  const replay = createReplayTarget(inproc, wr);
  assert.equal(replay.resolutionMs, 0.1, "startup resolution is the initial quantum");
  assert.match(replay.cpuSource, /--d1 replay/);
  quantumMs = 2.5; // Later requests reveal a coarse 2.5ms sampler tick.
  assert.equal(replay.resolutionMs, 2.5, "spread must not freeze the getter at 0.1ms");
  assert.equal(judge(6, 7, { resolutionMs: replay.resolutionMs }), "INCONCLUSIVE",
    "6ms with 2.5ms uncertainty cannot claim a strict <7ms S2 PASS");
  const warm = (ms) => WARM_KINDS.flatMap(kind =>
    Array.from({ length: MIN_SAMPLES }, () => ({ kind, cpuMs: ms, status: 200 })));
  const samples = [
    { id: "RH-020", runtimeClass: "S2", samples: warm(2) },
    { id: "BASELINE", runtimeClass: "S2", samples: warm(2) },
  ];
  const gate = applyBudgetVerdicts(samples, { resolutionMs: replay.resolutionMs });
  assert.equal(gate.baselineUpperBoundMs, 4.5);
  assert.equal(gate.quietBaseline, false, "baseline 2+2.5 cannot prove strict <4ms");
  assert.equal(samples[0].agg.verdict, "STOP_BASELINE");
  await replay.close();
  assert.equal(closedWr, true);
  assert.equal(closedInproc, true);
  // Teardown order and evidence must hold on both independent failure paths.
  for (const failWr of [false, true]) {
    for (const failSqlite of [false, true]) {
      const calls = [];
      const fail = failWr || failSqlite;
      const replayWithFault = createReplayTarget(
        { ...inproc, close: async () => { calls.push("sqlite"); if (failSqlite) throw Error("private SQLite error"); } },
        { ...wr, close: async () => { calls.push("workerd"); if (failWr) throw Error("private workerd error"); } },
      );
      const rows = [{ kind: "normal", cpuMs: 1 }];
      const verdicts = ["NOISE_FLOOR", "PASS", "FAIL", "INCONCLUSIVE", "STOP_BASELINE", "STOP_SAMPLES", "STOP_COLD"];
      const results = verdicts.map((verdict, i) => ({ id: i === 0 ? "BASELINE" : "RH-" + i, samples: rows, agg: { verdict, overallMax: 1 } }));
      results.push({ id: "partial", samples: rows });
      assert.equal(await finalizeBenchmarkCleanup(replayWithFault, results), fail);
      assert.deepEqual(calls, ["workerd", "sqlite"]);
      for (let i = 0; i < verdicts.length; i++) {
        assert.equal(results[i].samples, rows);
        assert.equal(results[i].agg.overallMax, 1);
        assert.equal(results[i].agg.verdict, fail && verdicts[i] === "PASS" ? "STOP_EXCEPTION" : verdicts[i]);
      }
      assert.equal(results[verdicts.length].agg, undefined);
      assert.equal(JSON.stringify(results).includes("private"), false);
    }
  }
  // A synchronous close failure must also reject an otherwise successful run.
  const direct = [{ id: "route", agg: { verdict: "PASS" } }];
  assert.equal(await finalizeBenchmarkCleanup({ close() { throw Error("private direct error"); } }, direct), true);
  assert.equal(direct[0].agg.verdict, "STOP_EXCEPTION");
  // The real Workerd cleanup uses this same two-resource primitive for
  // process exit followed by temporary-directory deletion.
  for (const firstFault of [null, Error("stop failed"), "non-Error stop failure"]) {
    for (const secondFault of [null, Error("remove failed"), "non-Error remove failure"]) {
      for (const asyncClose of [false, true]) {
        const calls = [];
        const make = (name, fault) => {
          const close = () => { calls.push(name); if (fault !== null) throw fault; };
          return asyncClose ? async () => close() : close;
        };
        const expected = firstFault ?? secondFault;
        let caught = false;
        try {
          await closeBenchmarkResources(make("stop", firstFault), make("remove", secondFault));
        } catch (error) {
          caught = true;
          assert.equal(error, expected);
        }
        assert.equal(caught, expected !== null);
        assert.deepEqual(calls, ["stop", "remove"]);
      }
    }
  }
  // A falsy thrown value is still a failure, and the second rejection must
  // not replace the original cause.
  let nullCaught = false;
  try {
    await closeBenchmarkResources(() => { throw null; }, () => { throw Error("secondary"); });
  } catch (error) {
    nullCaught = true;
    assert.equal(error, null);
  }
  assert.equal(nullCaught, true);
});

test("MIG-0639: worker diagnostic log tail stays bounded across output and restarts", async () => {
  let full = "", tail = "";
  let observations = 0;
  const append = chunk => {
    full += chunk;
    tail = appendWorkerLogTail(tail, chunk);
    assert.ok(tail.length <= 1500);
    assert.equal(tail, full.slice(-1500));
    assert.equal(tail.slice(-1000), full.slice(-1000));
    observations++;
  };
  for (const chunk of ["", "a".repeat(999), "b".repeat(501), "c", "d".repeat(1600),
    "\ud83d", "\ude00", Buffer.from([0xe3, 0x81]), Buffer.from([0x82]),
    Buffer.from("\u65e5\u672c\u8a9e"), "e".repeat(1499), "\ud83d\ude00"]) append(chunk);
  for (let i = 0; i < 128; i++) {
    append(Buffer.from(`build-${i}\n` + "o".repeat(4096)));
    append(Buffer.from(`stderr-${i}\n` + "e".repeat(3072)));
  }
  for (let i = 0; i < 2; i++) {
    const child = spawn(process.execPath, ["-e", `process.stdout.write('x'.repeat(262144)); process.stderr.write('y'.repeat(262144)); process.stdout.write('done-${i}\\n');`], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        try { assert.equal(code, 0); assert.equal(signal, null); resolve(); } catch (error) { reject(error); }
      });
    });
  }
  assert.ok(full.length > 1_000_000);
  assert.equal(tail.length, 1500);
  assert.ok(observations > 268);
  console.log(`observations=${observations} assertions=${observations * 3 + 7} total_units=${full.length} retained_units=${tail.length}`);
});

test("MIG-0639: native worker spawn receipt retains startup and later process errors", async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-bench-spawn-test-"));
  try {
    for (const [command, cwd] of [[process.execPath, path.join(workspace, "missing-cwd")],
      [path.join(workspace, "missing-executable"), workspace]]) {
      const child = spawn(command, ["-e", "process.exit(0)"], { cwd, stdio: "ignore" });
      const observed = observeWorkerChild(child);
      let failure;
      await assert.rejects(observed.started, error => {
        failure = error;
        return error.code === "ENOENT";
      });
      assert.equal(child.pid, undefined);
      assert.throws(() => observed.assertRunning(), error => error === failure);
      assert.throws(observed.assertNoError, error => error === failure);
    }
    for (const code of [0, 7]) {
      const child = spawn(process.execPath, ["-e", `process.exit(${code})`], { cwd: workspace, stdio: "ignore" });
      const observed = observeWorkerChild(child);
      try {
        await observed.started;
        assert.ok(child.pid > 0);
        await waitForChildExit(child);
        assert.equal(child.exitCode, code);
        assert.throws(() => observed.assertRunning(), /not running/);
        assert.throws(observed.assertNoError, /unexpected exit/);
        observed.beginStop();
        observed.beginStop();
        assert.throws(observed.assertNoError, /unexpected exit/);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await waitForChildExit(child);
        }
      }
    }
    for (const stage of ["healthy", "before-stop", "after-exit"]) {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: workspace, stdio: "ignore" });
      const observed = observeWorkerChild(child);
      const late = new Error("late process error");
      try {
        await observed.started;
        assert.doesNotThrow(() => observed.assertRunning());
        assert.doesNotThrow(observed.assertNoError);
        // Inject a late process event; actual acquisition/termination is native.
        if (stage === "before-stop") {
          child.emit("error", late);
          child.emit("error", new Error("secondary process error"));
          assert.throws(() => observed.assertRunning(), error => error === late);
        }
        const stop = async () => {
          observed.beginStop();
          child.kill("SIGKILL");
          await waitForChildExit(child);
          if (stage === "after-exit") child.emit("error", late);
        };
        const close = () => closeBenchmarkResources(stop, observed.assertNoError);
        if (stage === "healthy") await close();
        else await assert.rejects(close(), error => error === late);
        assert.ok(child.signalCode !== null || child.exitCode !== null);
        observed.beginStop(); // repeated cleanup must not poison a healthy stop
        if (stage === "healthy") assert.doesNotThrow(observed.assertNoError);
        else assert.throws(observed.assertNoError, error => error === late);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await waitForChildExit(child);
        }
      }
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
  assert.equal(fs.existsSync(workspace), false);
});

test("MIG-0639: unexpected worker exit cannot certify successful cleanup", async () => {
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const observed = observeWorkerChild(child);
    try {
      await observed.started;
      assert.doesNotThrow(() => observed.assertRunning());
      child.kill(signal); // not requested by benchmark teardown
      await waitForChildExit(child);
      assert.equal(child.signalCode, signal);
      let failure;
      assert.throws(observed.assertNoError, error => {
        failure = error;
        return error.message.includes("unexpected exit") && error.message.includes(signal);
      });
      observed.beginStop();
      observed.beginStop();
      let removed = false;
      await assert.rejects(closeBenchmarkResources(observed.assertNoError, () => { removed = true; }), error => error === failure);
      assert.equal(removed, true);
      assert.throws(() => observed.assertRunning(), error => error === failure);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await waitForChildExit(child);
      }
    }
  }
});

test("MIG-0639: Wrangler pre-spawn workspace rollback preserves the setup failure", async () => {
  for (const stage of ["create", "initialize", "remove", "success"]) {
    for (const failMigrationCleanup of [false, true]) {
      for (const failWorkerCleanup of [false, true]) {
        const calls = [];
        const present = new Set(["migrations"]);
        const failure = Error("primary setup failure");
        let migrationAttempts = 0;
        const result = { state: "state", toml: "config", workerPath: "worker" };
        const make = () => {
          calls.push("create");
          if (stage === "create") throw failure;
          present.add("work");
          return "work";
        };
        const initialize = async dir => {
          calls.push("initialize");
          assert.equal(dir, "work");
          if (stage === "initialize") throw failure;
          return result;
        };
        const remove = async dir => {
          calls.push("remove " + dir);
          if (dir === "migrations") {
            migrationAttempts++;
            if (stage === "remove" && migrationAttempts === 1) throw failure;
            if (failMigrationCleanup && (stage === "create" || stage === "initialize" || stage === "remove"))
              throw Error("secondary migration removal");
          }
          if (dir === "work" && failWorkerCleanup) throw Error("secondary worker removal");
          present.delete(dir);
        };
        if (stage === "success") {
          const opened = await prepareWranglerWorkspace({ workspace: "migrations" }, make, initialize, remove);
          assert.deepEqual(opened, { workDir: "work", prepared: result });
          assert.deepEqual(calls, ["create", "initialize", "remove migrations"]);
          assert.deepEqual([...present], ["work"]);
        } else {
          await assert.rejects(prepareWranglerWorkspace({ workspace: "migrations" }, make, initialize, remove),
            error => error === failure);
          assert.deepEqual(calls, stage === "create" ? ["create", "remove migrations"]
            : stage === "initialize" ? ["create", "initialize", "remove migrations", "remove work"]
            : ["create", "initialize", "remove migrations", "remove migrations", "remove work"]);
          assert.equal(present.has("migrations"), failMigrationCleanup);
          assert.equal(present.has("work"), stage !== "create" && failWorkerCleanup);
        }
      }
    }
  }
  let caught = false;
  const calls = [];
  try {
    await prepareWranglerWorkspace({ workspace: "migrations" }, () => "work", () => { throw null; },
      dir => { calls.push(dir); throw Error("secondary"); });
  } catch (error) {
    caught = true;
    assert.equal(error, null);
  }
  assert.equal(caught, true);
  assert.deepEqual(calls, ["migrations", "work"]);
});

test("MIG-0639: inproc initialization failure rolls back acquired database and migration workspace", async () => {
  for (const stage of ["open", "sql", "remove", "build", "success"]) {
    for (const closeFault of [false, true]) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "bench-inproc-rollback-"));
      let db;
      let buildCalls = 0;
      let closeCalls = 0;
      const initialError = Error("initial " + stage);
      const workspace = path.join(root, "migrations");
      try {
        fs.mkdirSync(workspace);
        fs.writeFileSync(path.join(workspace, "01.sql"), "CREATE TABLE t (id INTEGER PRIMARY KEY);");
        fs.writeFileSync(path.join(workspace, "02.sql"), stage === "sql" ? "INVALID SQL;" : "INSERT INTO t VALUES (7);");
        fs.writeFileSync(path.join(workspace, "ignore.txt"), "INVALID SQL;");
        const blocker = path.join(root, "blocker");
        fs.writeFileSync(blocker, "file");
        const mig = { workspace: stage === "remove" ? path.join(blocker, "child") : workspace, outputDir: workspace };
        const open = () => {
          if (stage === "open") throw initialError;
          db = new DatabaseSync(":memory:");
          const close = db.close.bind(db);
          db.close = () => { closeCalls++; close(); if (closeFault) throw Error("rollback close"); };
          return db;
        };
        const build = async sqlite => {
          buildCalls++;
          assert.equal(sqlite, db);
          assert.equal(sqlite.prepare("SELECT id FROM t").get().id, 7);
          assert.equal(fs.existsSync(workspace), false);
          if (stage === "build") throw initialError;
          return { close: () => sqlite.close() };
        };
        if (stage === "success") {
          const target = await openInprocBenchmarkTarget(mig, open, build);
          assert.equal(closeCalls, 0);
          if (closeFault) assert.throws(() => target.close(), /rollback close/);
          else target.close();
        } else {
          await assert.rejects(openInprocBenchmarkTarget(mig, open, build), error =>
            stage === "open" || stage === "build" ? error === initialError :
              stage === "sql" ? /syntax error/i.test(error.message) : error.code === "ENOTDIR");
        }
        assert.equal(buildCalls, stage === "build" || stage === "success" ? 1 : 0);
        assert.equal(closeCalls, stage === "open" ? 0 : 1);
        if (db) assert.throws(() => db.prepare("SELECT 1"), /database is not open/i);
        assert.equal(fs.existsSync(workspace), stage === "remove");
      } finally {
        try { db?.close(); } catch {}
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test("MIG-0639: replay acquisition failure releases already opened targets", async () => {
  // The in-process resource is a real SQLite handle, not just a close counter.
  for (const stage of ["recorder", "workerd", "assembly", "success"]) {
    for (const closeFails of [false, true]) {
      const calls = [];
      let db;
      const startupError = Error("startup " + stage);
      const openInproc = async () => {
        calls.push("open recorder");
        if (stage === "recorder") throw startupError;
        db = new DatabaseSync(":memory:");
        return {
          close() {
            calls.push("close recorder");
            db.close();
            if (closeFails) throw Error("recorder rollback");
          },
        };
      };
      const openWrangler = async () => {
        calls.push("open workerd");
        if (stage === "workerd") throw startupError;
        return {
          get cpuSource() {
            if (stage === "assembly") throw startupError;
            return "local D1/R2 SIMULATOR CPU INCLUDED (--d1 sim)";
          },
          close() {
            calls.push("close workerd");
            if (closeFails) throw Error("workerd rollback");
          },
        };
      };
      if (stage === "success") {
        const target = await openReplayTarget(openInproc, openWrangler);
        assert.deepEqual(calls, ["open recorder", "open workerd"]);
        assert.equal(db.prepare("SELECT 1 AS n").get().n, 1);
        if (closeFails) await assert.rejects(target.close(), /workerd rollback/);
        else await target.close();
      } else {
        await assert.rejects(openReplayTarget(openInproc, openWrangler), error => error === startupError);
      }
      assert.deepEqual(calls, stage === "recorder" ? ["open recorder"]
        : stage === "workerd" ? ["open recorder", "open workerd", "close recorder"]
        : ["open recorder", "open workerd", "close workerd", "close recorder"]);
      if (db) assert.throws(() => db.prepare("SELECT 1"), /database is not open/i);
    }
  }
  // A synchronous non-Error startup throw must retain its exact identity
  // when the acquired recorder's rollback throws too.
  let caught = false, rollbackCalls = 0;
  try {
    await openReplayTarget(() => ({ close() { rollbackCalls++; throw Error("rollback"); } }),
      () => { throw null; });
  } catch (error) {
    caught = true;
    assert.equal(error, null);
  }
  assert.equal(caught, true);
  assert.equal(rollbackCalls, 1);
});

test("MIG-0639: strict quiet BASELINE includes profiler sampling resolution", () => {
  const warm = (ms) => WARM_KINDS.flatMap(kind =>
    Array.from({length:MIN_SAMPLES}, () => ({kind,cpuMs:ms,status:200})));
  const run = (baselineMs) => [
    {id:"RH-020",runtimeClass:"S2",samples:warm(2)},
    {id:"BASELINE",runtimeClass:"S2",samples:warm(baselineMs)},
  ];
  const atBoundary = run(3.5);
  const gate = applyBudgetVerdicts(atBoundary,{resolutionMs:0.5});
  assert.equal(gate.noiseFloorMs,3.5);
  assert.equal(gate.baselineUpperBoundMs,4);
  assert.equal(gate.quietBaseline,false,"3.5+0.5 equals 4ms: cannot prove <4");
  assert.equal(atBoundary[0].agg.verdict,"STOP_BASELINE");
  const safe = run(3.4);
  const accepted = applyBudgetVerdicts(safe,{resolutionMs:0.5});
  assert.ok(Math.abs(accepted.baselineUpperBoundMs-3.9)<1e-9);
  assert.equal(accepted.quietBaseline,true);
  assert.equal(safe[0].agg.verdict,"PASS");
  const invalid = run(1);
  const rejected = applyBudgetVerdicts(invalid,{resolutionMs:Number.NaN});
  assert.equal(rejected.baselineUpperBoundMs,null);
  assert.equal(rejected.quietBaseline,false);
  assert.equal(invalid[0].agg.verdict,"STOP_BASELINE");
});

test("MIG-0639: BASELINE preflight stops remaining route work only when the host is not quiet", async () => {
  const scenario = id => ({
    id, title:id, runtimeClass:"S2",
    kinds:Object.fromEntries(WARM_KINDS.map(kind => [kind, () => ({
      method:"GET", path:"/"+id, headers:{}, expect:[200],
    })])),
  });
  const route = scenario("RH-020"), baseline = scenario("BASELINE");
  const scenarios = [route, baseline]; // Published inventory order remains unchanged.
  assert.deepEqual(baselineFirstExecutionOrder(scenarios).map(item => item.id), ["BASELINE","RH-020"]);
  assert.throws(() => baselineFirstExecutionOrder([route]), /exactly one BASELINE/);
  assert.throws(() => baselineFirstExecutionOrder([baseline, scenario("BASELINE")]), /exactly one BASELINE/);

  const opts = { warmup:10, samples:MIN_SAMPLES };
  const requests = [];
  const target = {
    resolutionMs:0.1, supportsCacheApi:false,
    record:async spec => spec,
    run:async spec => {
      requests.push(spec.path);
      return {status:200,cpuMs:spec.path==="/BASELINE"?4:1,bytes:1,d1:1,d1RowsReturned:1,d1PerQueryRows:[1]};
    },
  };
  const stopped = await runWarmCampaign(target,scenarios,opts,{tagSeq:0});
  assert.deepEqual(stopped.executionOrder,["BASELINE","RH-020"]);
  assert.equal(stopped.baselineGateStopReason,"BASELINE_UPPER_BOUND_NOT_BELOW_4MS");
  assert.equal(stopped.baselinePreflightResolutionMs,0.1);
  assert.equal(requests.filter(path=>path==="/BASELINE").length,(opts.warmup+opts.samples)*WARM_KINDS.length);
  assert.equal(requests.filter(path=>path==="/RH-020").length,0,"route samples are skipped after a failed baseline");
  assert.deepEqual(stopped.results.map(row=>row.id),["RH-020","BASELINE"],"report keeps inventory order");
  const notMeasured = stopped.results.find(row=>row.id==="RH-020");
  assert.equal(notMeasured.notMeasuredReason,stopped.baselineGateStopReason);
  assert.equal(notMeasured.samples.length,0,"never synthesize zero CPU samples");
  const stoppedGate = applyBudgetVerdicts(stopped.results,{resolutionMs:0.1,standardWarmupCount:opts.warmup,measuredCount:opts.samples});
  assert.equal(stoppedGate.quietBaseline,false);
  assert.equal(notMeasured.agg.verdict,"STOP_BASELINE");
  const stoppedEnvironment = enforceCpuMeasurementEnvironment(stopped.results,{
    mode:"wrangler",d1:"replay",platform:"linux",warmup:opts.warmup,coldSamples:MIN_SAMPLES,
    baselineGateStopReason:stopped.baselineGateStopReason,
  });
  assert.deepEqual(stoppedEnvironment,{eligible:false,stopReason:"STOP_BASELINE"});
  const proxyEnvironment = enforceCpuMeasurementEnvironment(stopped.results,{
    mode:"inproc",d1:"sim",platform:"win32",warmup:opts.warmup,coldSamples:MIN_SAMPLES,
    baselineGateStopReason:stopped.baselineGateStopReason,
  });
  assert.deepEqual(proxyEnvironment,{eligible:false,stopReason:"STOP_PROXY"},"environment restrictions retain precedence over baseline stop");
  const stoppedMarkdown = renderMarkdown(stopped.results,{digits:2,label:"test"});
  assert.match(stoppedMarkdown,/Campaign stopped after BASELINE preflight/);
  assert.match(stoppedMarkdown,/Not measured \(no route CPU verdict claimed\): RH-020/);

  const passingRequests = [];
  const quietTarget = {
    ...target,
    run:async spec => {
      passingRequests.push(spec.path);
      return {status:200,cpuMs:spec.path==="/BASELINE"?1:2,bytes:1,d1:1,d1RowsReturned:1,d1PerQueryRows:[1]};
    },
  };
  const continued = await runWarmCampaign(quietTarget,scenarios,opts,{tagSeq:0});
  assert.equal(continued.baselineGateStopReason,null);
  assert.equal(continued.baselinePreflightResolutionMs,0.1);
  assert.deepEqual(continued.executionOrder,["BASELINE","RH-020"]);
  assert.equal(passingRequests.length,2*(opts.warmup+opts.samples)*WARM_KINDS.length);
  assert.equal(continued.results.find(row=>row.id==="RH-020").samples.length,MIN_SAMPLES*WARM_KINDS.length);
  assert.equal(continued.results.find(row=>row.id==="RH-020").notMeasuredReason,undefined);
  const continuedGate = applyBudgetVerdicts(continued.results,{resolutionMs:0.1,standardWarmupCount:opts.warmup,measuredCount:opts.samples});
  assert.equal(continuedGate.quietBaseline,true);
  assert.equal(continued.results.find(row=>row.id==="RH-020").agg.verdict,"PASS");
  assert.doesNotMatch(renderMarkdown(continued.results,{digits:2,label:"test"}),/Not measured/);

  // A coarser interval observed after the preflight is not a preflight stop.
  // The final campaign still fails the quiet-host gate.
  let resolution = 0.1;
  const lateTarget = { ...quietTarget, get resolutionMs() { return resolution; },
    run: async spec => {
      if (spec.path === "/RH-020") resolution = 3;
      return {status:200,cpuMs:1,bytes:2,d1:0,d1RowsReturned:0,d1PerQueryRows:[]};
    } };
  const late = await runWarmCampaign(lateTarget,scenarios,opts,{tagSeq:0});
  assert.equal(late.baselinePreflightResolutionMs,0.1);
  assert.equal(late.baselineGateStopReason,null);
  assert.equal(lateTarget.resolutionMs,3);
  const finalGate = applyBudgetVerdicts(late.results,{resolutionMs:3,standardWarmupCount:10,measuredCount:MIN_SAMPLES});
  assert.equal(finalGate.quietBaseline,false);
  assert.equal(late.results.find(row=>row.id==="RH-020").agg.verdict,"STOP_BASELINE");
});

test("Issue #732: cold baseline never masks a warm over-budget failure", () => {
  const warm = (ms) => WARM_KINDS.flatMap((kind) =>
    Array.from({ length: MIN_SAMPLES }, () => ({ kind, cpuMs: ms, status: 200 })));
  const baseline = [...warm(1), ...Array.from({ length: MIN_SAMPLES }, () => ({
    kind: "cold", cpuMs: 80, status: 200,
  }))];
  const routeWarm = warm(12);
  const routeCold = [...routeWarm, ...Array.from({ length: MIN_SAMPLES }, () => ({
    kind: "cold", cpuMs: 2, status: 200,
  }))];
  const withCold = [
    { id: "S2-ROUTE", runtimeClass: "S2", samples: routeCold },
    { id: "BASELINE", runtimeClass: "S2", samples: baseline },
  ];
  const withoutCold = [
    { id: "S2-ROUTE", runtimeClass: "S2", samples: routeWarm },
    { id: "BASELINE", runtimeClass: "S2", samples: warm(1) },
  ];
  const a = applyBudgetVerdicts(withCold, { resolutionMs: 0 });
  const b = applyBudgetVerdicts(withoutCold, { resolutionMs: 0 });
  assert.equal(QUIET_BASELINE_MAX_MS, 4);
  assert.deepEqual([a.noiseFloorMs, a.baselineColdMaxMs, a.quietBaseline], [1, 80, true]);
  assert.deepEqual([b.noiseFloorMs, b.baselineColdMaxMs, b.quietBaseline], [1, null, true]);
  assert.equal(withCold[0].agg.overallMax, 12);
  assert.equal(withCold[0].agg.coldMax, 2);
  assert.equal(withCold[0].agg.noiseMs, 1);
  assert.equal(withCold[0].agg.verdict, "FAIL", "12 - warm noise 1 >= S2 budget 7");
  assert.equal(withoutCold[0].agg.verdict, "FAIL", "at fixed resolution, --skip-cold does not change warm CPU arithmetic");
  assert.equal(withCold[1].agg.verdict, "NOISE_FLOOR");
  assert.equal(judge(12, 7, { noiseMs: 80 }), "INCONCLUSIVE",
    "reproduce the former masked failure with cold-inclusive noise");
});

test("Issue #732: cold CPU has no role in warm pass or strict quiet-host STOP", () => {
  const warm = (ms) => WARM_KINDS.flatMap((kind) =>
    Array.from({ length: MIN_SAMPLES }, () => ({ kind, cpuMs: ms, status: 200 })));
  const ready = [
    { id: "S2-ROUTE", runtimeClass: "S2", samples: [...warm(2), { kind: "cold", cpuMs: 1000 }] },
    { id: "BASELINE", runtimeClass: "S2", samples: [...warm(1), { kind: "cold", cpuMs: 80 }] },
  ];
  applyBudgetVerdicts(ready, { resolutionMs: 0 });
  assert.equal(ready[0].agg.verdict, "PASS", "high cold CPU must not fail warm budget");
  assert.equal(ready[0].agg.overallMax, 2);
  assert.equal(ready[0].agg.coldMax, 1000);
  const badBaseline = [
    { id: "S2-ROUTE", runtimeClass: "S2", samples: warm(2) },
    { id: "BASELINE", runtimeClass: "S2", samples: warm(4) },
  ];
  const blocked = applyBudgetVerdicts(badBaseline, { resolutionMs: 0 });
  assert.equal(blocked.quietBaseline, false, "warm baseline must be strictly below 4ms");
  assert.equal(badBaseline[0].agg.verdict, "STOP_BASELINE");
  const insufficient = [
    { id: "S2-ROUTE", runtimeClass: "S2", samples: warm(2).slice(0, 2) },
    { id: "BASELINE", runtimeClass: "S2", samples: warm(1) },
  ];
  applyBudgetVerdicts(insufficient, { resolutionMs: 0 });
  assert.equal(insufficient[0].agg.verdict, "STOP_SAMPLES", "each warm kind requires 50 samples");
});

test("Issue #732: observed sampling uncertainty from every request phase retains the host gate", async () => {
  const nodes = [{ id: 1, callFrame: { functionName: "(idle)" } },
    { id: 2, callFrame: { functionName: "handler" } }];
  const profile = (samples, timeDeltas, tail = 0) => summarizeMeasuredCpuProfile({
    startTime: 0, endTime: timeDeltas.reduce((sum, us) => sum + us, tail),
    nodes, samples, timeDeltas,
  }, 100);
  const fine = ticks => profile(Array(ticks).fill(2), Array(ticks).fill(100));
  const coarse = { idle: profile([1], [5000]), busy: profile([2], [5000]),
    tail: profile([1], [100], 5000) };
  for (const [phase, shape] of [
    ["fine", null], ["warmup", "idle"], ["prime", "idle"], ["measured", "idle"],
    ["cold", "idle"], ["cold", "busy"], ["cold", "tail"],
  ]) {
    let quantum = 0.1, injected = 0, build = 0, thread = 0;
    const ordinals = new Map();
    const kinds = prefix => Object.fromEntries(WARM_KINDS.map(kind => [
      kind, () => ({ method: "GET", path: prefix + "/" + kind, expect: [200] }),
    ]));
    const scenarios = [
      { id: "BASELINE", runtimeClass: "S2", kinds: kinds("/baseline") },
      { id: "RH-013", runtimeClass: "S2", kinds: kinds("/route"),
        ...(phase === "prime" ? { warmModes: {
          "scheduled-warm": { path: "/prime", expectCache: "HIT", verifyBodyReuse: true },
        } } : {}) },
    ];
    const measured = (path, kind) => {
      const hit = shape !== null && phase === kind && injected === 0 &&
        (kind === "prime" ? path === "/prime" :
          kind === "warmup" ? path === "/baseline/normal" : path === "/route/normal");
      if (hit) injected++;
      const p = hit ? coarse[shape] : fine(kind === "cold" ? 1 : path.startsWith("/baseline/") ? 5 : 55);
      quantum = Math.max(quantum, p.resolutionMs);
      return { status: 200, cpuMs: p.busyMs, bytes: 2, d1: 0,
        d1RowsReturned: 0, d1PerQueryRows: [], cacheState: kind === "prime" ? "MISS" : "HIT",
        bodyHash: "a".repeat(64), replayStatusMismatch: false, replayRowsMismatch: false,
        responseBodyMismatch: false };
    };
    const wr = {
      supportsCacheApi: true, get resolutionMs() { return quantum; },
      cpuSource: "local D1/R2 SIMULATOR CPU INCLUDED (--d1 sim)",
      run: async spec => {
        const n = (ordinals.get(spec.path) ?? 0) + 1;
        ordinals.set(spec.path, n);
        return measured(spec.path, spec.path === "/prime" ?
          (n % 2 ? "prime" : "named") : n === 1 ? "warmup" : "measured");
      },
      runFirstRequest: async spec => ({
        ...measured(spec.path, "cold"), isFirstIsolateRequest: true,
        coldGeneration: "b" + (++build), coldProcessId: build, requestOrdinal: 1,
      }),
      clearCache: async () => {}, reload: async () => {}, close: async () => {},
    };
    const inproc = {
      exec: async () => {}, setR2: async () => {}, recordForReplay: async () => null,
      recordFirstRequest: async spec => ({
        script: [], coldRequest: spec, coldRecorder: { threadId: ++thread, requestOrdinal: 1 },
      }),
      close: async () => {},
    };
    const target = createReplayTarget(inproc, wr);
    try {
      const results = [];
      for (const sc of scenarios) {
        const warmups = [];
        const samples = await runScenario(target, sc,
          { warmup: 1, samples: MIN_SAMPLES }, { tagSeq: 0 }, [], warmups);
        results.push({ id: sc.id, runtimeClass: sc.runtimeClass, samples,
          standardWarmupReceipts: warmups, expectedWarmKinds: Object.keys(sc.warmModes ?? {}) });
      }
      const cold = await runCold(target, scenarios, { coldSamples: 1 });
      for (const r of results) r.samples.push(...cold.get(r.id));
      const gate = applyBudgetVerdicts(results, {
        resolutionMs: target.resolutionMs, standardWarmupCount: 1, measuredCount: MIN_SAMPLES,
      });
      const label = phase + "/" + shape;
      const expectedQuantum = shape === null ? 0.1 : coarse[shape].resolutionMs;
      assert.equal(injected, shape === null ? 0 : 1, label + " phase");
      assert.equal(target.resolutionMs, expectedQuantum, label + " quantum");
      assert.equal(gate.noiseFloorMs, 0.5, label + " warm noise");
      assert.equal(gate.baselineColdMaxMs, 0.1, label + " baseline cold CPU");
      assert.equal(gate.baselineUpperBoundMs, 0.5 + expectedQuantum, label + " upper bound");
      assert.equal(gate.quietBaseline, shape === null, label + " host gate");
      assert.equal(results[0].agg.overallMax, 0.5, label + " baseline warm max");
      assert.equal(results[1].agg.overallMax, 5.5, label + " route warm max");
      assert.equal(results[1].agg.coldMax, phase === "cold" ? coarse[shape].busyMs : 0.1,
        label + " route cold CPU");
      assert.equal(results[1].agg.kinds.cold.n, 1, label + " cold diagnostic count");
      assert.equal(results[1].agg.kinds.cold.verifiedIsolateStarts, 1, label + " cold identity");
      assert.equal(results[1].agg.verdict, shape === null ? "PASS" : "STOP_BASELINE", label);
      for (const r of results) {
        assert.equal(r.agg.standardWarmupEvidence.valid, true, label + " warmup evidence");
        for (const kind of [...WARM_KINDS, ...r.expectedWarmKinds]) {
          assert.equal(r.agg.kinds[kind].n, MIN_SAMPLES, label + " " + kind);
          assert.equal(r.agg.kinds[kind].unexpectedStatus, 0, label + " receipt");
        }
      }
    } finally { await target.close(); }
  }
});

test("aggregate reports per-kind stats, sample-count adequacy and unexpected statuses", () => {
  const samples = [];
  for (const kind of ["normal", "limit", "invalid"]) {
    for (let i = 0; i < MIN_SAMPLES; i += 1) samples.push({ kind, cpuMs: i / 10, status: 200, bytes: 10 + i, d1: 3 });
  }
  samples.push({ kind: "cold", cpuMs: 4, status: 500, bytes: 5, d1: 1, unexpected: true });
  const agg = aggregate(samples, { runtimeClass: "S3", resolutionMs: 0.1 });
  assert.deepEqual(Object.keys(agg.kinds), [...KINDS]);
  assert.equal(agg.kinds.normal.meetsMinSamples, true);
  assert.equal(agg.kinds.cold.meetsMinSamples, false);
  assert.equal(agg.kinds.cold.unexpectedStatus, 1);
  assert.equal(agg.kinds.normal.maxBytes, 10 + MIN_SAMPLES - 1);
  assert.equal(agg.overallMax, 4.9);
  assert.equal(agg.budgetMs, 8);
  assert.equal(agg.verdict, "PASS");
});

test("aggregation is deterministic: same samples, same bytes", () => {
  const samples = Array.from({ length: 60 }, (_, i) => ({ kind: "normal", cpuMs: (i * 37) % 11, status: 200, bytes: 1, d1: 1 }));
  const a = JSON.stringify(aggregate(samples, { runtimeClass: "S2", resolutionMs: 1 }));
  const b = JSON.stringify(aggregate([...samples].reverse(), { runtimeClass: "S2", resolutionMs: 1 }));
  assert.equal(a, b);
});

test("parseArgs defaults to wrangler/replay with >= 50 samples and rejects junk", () => {
  const o = parseArgs([]);
  assert.equal(o.mode, "wrangler");
  assert.equal(o.d1, "replay");
  assert.ok(o.samples >= MIN_SAMPLES && o.coldSamples >= MIN_SAMPLES);
  assert.equal(parseArgs(["--mode", "inproc", "--samples", "60"]).samples, 60);
  assert.throws(() => parseArgs(["--mode", "remote"]), /--mode/);
  assert.throws(() => parseArgs(["--remote"]), /Unsupported/);
  assert.throws(() => parseArgs(["--samples", "-1"]), /non-negative/);
  assert.throws(() => parseArgs(["--d1"]), /requires a value/);
});

test("MIG-0639: numeric CLI preflight rejects unsafe counts and invalid local endpoints", () => {
  const options = ["--samples", "--cold-samples", "--warmup", "--port", "--inspector-port", "--sampling-us"];
  for (const flag of options) for (const value of ["9007199254740992", "9007199254740993", "1e30", "-1", "1.5", "NaN", "Infinity"]) {
    assert.throws(() => parseArgs([flag, value]), /non-negative safe integer/, flag + "/" + value);
  }
  for (const flag of ["--port", "--inspector-port"]) for (const value of ["0", "65536", "1000000"]) {
    assert.throws(() => parseArgs([flag, value]), /distinct local ports/, flag + "/" + value);
  }
  assert.throws(() => parseArgs(["--port", "9239"]), /distinct local ports/);
  assert.throws(() => parseArgs(["--inspector-port", "8788"]), /distinct local ports/);
  assert.throws(() => parseArgs(["--port", "65535", "--inspector-port", "65535"]), /distinct local ports/);
  assert.throws(() => parseArgs(["--sampling-us", "0"]), /must be positive/);
  for (const [port, inspector] of [[1, 65535], [65535, 1], [8788, 9239]]) {
    const result = parseArgs(["--port", String(port), "--inspector-port", String(inspector), "--sampling-us", "1"]);
    assert.equal(result.port, port);
    assert.equal(result.inspectorPort, inspector);
    assert.equal(result.samplingUs, 1);
  }
  for (const value of [0, 1, 49, 50, 100, Number.MAX_SAFE_INTEGER]) {
    const args = ["--samples", String(value), "--cold-samples", String(value), "--warmup", String(value)];
    const result = parseArgs(args);
    assert.equal(result.samples, value);
    assert.equal(result.coldSamples, value);
    assert.equal(result.warmup, value);
  }
  const kv = ["--mode", "wrangler", "--d1", "sim", "--operation-mode-kv", "canonical"];
  assert.throws(() => parseArgs([...kv, "--port", "0"]), /distinct local ports/);
  assert.throws(() => parseArgs([...kv, "--sampling-us", "0"]), /must be positive/);
  assert.throws(() => parseArgs([...kv, "--samples", "0"]), /nonzero samples/);
  assert.equal(parseArgs([...kv, "--samples", "1", "--warmup", "0", "--skip-cold"]).warmup, 0);
  // Two baselines (six requests/round) plus three KV phases = nine.
  // 9 * (10,000 + 10) + 9,910 = exactly 100,000.
  for (const output of [[], ["--out", "report.json"]]) {
    const boundary = [...kv, ...output, "--samples", "10000", "--warmup", "10"];
    assert.doesNotThrow(() => parseArgs([...boundary, "--cold-samples", "9910"]));
    assert.throws(() => parseArgs([...boundary, "--cold-samples", "9911"]), /campaign invocation capacity exceeded/);
    for (const flag of ["--samples", "--warmup", "--cold-samples"]) {
      assert.throws(() => parseArgs([...kv, ...output, flag, String(Number.MAX_SAFE_INTEGER)]), /campaign invocation capacity exceeded/);
    }
    const skip = [...kv, ...output, "--skip-cold", "--cold-samples", String(Number.MAX_SAFE_INTEGER), "--warmup", "0"];
    assert.doesNotThrow(() => parseArgs([...skip, "--samples", "11111"]));
    assert.throws(() => parseArgs([...skip, "--samples", "11112"]), /campaign invocation capacity exceeded/);
    assert.doesNotThrow(() => parseArgs([...kv, ...output, "--dry-run", "--samples", String(Number.MAX_SAFE_INTEGER)]));
  }
});

test("MIG-0639: CPU and native KV reports never overwrite existing evidence", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-report-exclusive-"));
  const old = path.join(dir, "old.json");
  const next = path.join(dir, "next.json");
  const prior = '{"receipt":"original"}';
  const replacement = '{"receipt":"new"}';
  const assertOccupied = output => {
    assert.throws(() => assertNewBenchmarkReportPath(output), /output already exists/);
    assert.throws(() => writeBenchmarkReportExclusive(output, replacement), error => error.code === "EEXIST");
  };
  try {
    fs.writeFileSync(old, prior);
    assertOccupied(old);
    assert.equal(fs.readFileSync(old, "utf8"), prior);
    assert.throws(() => assertNewBenchmarkReportPath(""), /nonempty --out path/);
    assert.throws(() => assertNewBenchmarkReportPath("bad\0path"), /nonempty --out path/);
    assert.throws(() => assertNewBenchmarkReportPath(null), /nonempty --out path/);
    assert.throws(() => assertNewBenchmarkReportPath(path.join(dir, "missing", "r.json")), /parent must be an existing directory/);
    assert.throws(() => assertNewBenchmarkReportPath(dir), /output already exists/);
    // The raw CLI path is not normalized before acquisition. An absent
    // name with a terminal directory separator cannot be exclusively written.
    const absentOutput = path.join(dir, "unused.json");
    for (const separator of process.platform === "win32" ? ["/", "\\"] : ["/"]) {
      for (const suffix of [separator, separator.repeat(2)]) {
        assert.throws(() => assertNewBenchmarkReportPath(absentOutput + suffix), /must name a file/);
        assert.equal(fs.existsSync(absentOutput), false);
      }
    }
    if (process.platform !== "win32") {
      // A literal backslash is a legal filename on POSIX, not a separator.
      const literal = path.join(dir, "literal\\");
      assert.doesNotThrow(() => assertNewBenchmarkReportPath(literal));
      writeBenchmarkReportExclusive(literal, replacement);
      assert.equal(fs.readFileSync(literal, "utf8"), replacement);
    }

    const hard = path.join(dir, "hard.json");
    fs.linkSync(old, hard);
    assertOccupied(hard);
    assert.equal(fs.readFileSync(old, "utf8"), prior);
    if (process.platform !== "win32") {
      const link = path.join(dir, "link.json");
      const absent = path.join(dir, "absent.json");
      const dangling = path.join(dir, "dangling.json");
      fs.symlinkSync(old, link);
      fs.symlinkSync(absent, dangling);
      assertOccupied(link);
      assertOccupied(dangling);
      assert.equal(fs.readFileSync(old, "utf8"), prior);
      assert.equal(fs.existsSync(absent), false);
    }

    // A competing writer can occupy a path after the preflight.
    assert.doesNotThrow(() => assertNewBenchmarkReportPath(next));
    assert.equal(fs.existsSync(next), false);
    fs.writeFileSync(next, prior);
    assert.throws(() => writeBenchmarkReportExclusive(next, replacement), error => error.code === "EEXIST");
    assert.equal(fs.readFileSync(next, "utf8"), prior);
    const fresh = path.join(dir, "fresh.json");
    assert.doesNotThrow(() => assertNewBenchmarkReportPath(fresh));
    writeBenchmarkReportExclusive(fresh, replacement);
    assert.equal(fs.readFileSync(fresh, "utf8"), replacement);
    assertOccupied(fresh);
    assert.equal(fs.readFileSync(fresh, "utf8"), replacement);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MIG-0639: occupied output stops either CLI before acquisition; dry-run does not write", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-report-cli-"));
  const output = path.join(dir, "receipt.json");
  const prior = '{"receipt":"original"}';
  fs.writeFileSync(output, prior);
  const script = fileURLToPath(new URL("./benchmark-api-cpu.mjs", import.meta.url));
  try {
    for (const args of [
      ["--mode", "inproc", "--only", "BASELINE"],
      ["--mode", "wrangler", "--d1", "sim", "--operation-mode-kv", "canonical"],
    ]) {
      const common = [script, ...args, "--samples", "1", "--warmup", "0", "--skip-cold", "--out", output];
      const run = dry => spawnSync(process.execPath, [...common, ...(dry ? ["--dry-run"] : [])], {
        encoding: "utf8", timeout: 15000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
      });
      const rejected = run(false);
      assert.equal(rejected.error, undefined);
      assert.equal(rejected.status, 1);
      assert.equal(rejected.stdout, "");
      assert.match(rejected.stderr, /output already exists/);
      assert.equal(fs.readFileSync(output, "utf8"), prior);
      const unused = path.join(dir, "unused.json");
      const invalidPath = spawnSync(process.execPath, [...common.slice(0, -1), unused + path.sep], {
        encoding: "utf8", timeout: 15000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
      });
      assert.equal(invalidPath.error, undefined);
      assert.equal(invalidPath.status, 1);
      assert.equal(invalidPath.stdout, "");
      assert.match(invalidPath.stderr, /must name a file/);
      assert.equal(fs.existsSync(unused), false);
      const dry = run(true);
      assert.equal(dry.error, undefined);
      assert.equal(dry.status, 0, dry.stderr);
      assert.equal(fs.readFileSync(output, "utf8"), prior);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("MIG-0639: benchmark plan rejects unknown ids and invalid inventory before acquisition", () => {
  const rows = Object.freeze(["RH-013", "RH-020", "S4", "RH-031-PLAYLIST", "BASELINE"].map(id => Object.freeze({ id })));
  const ids = value => value.map(row => row.id);
  assert.equal(selectBenchmarkScenarios(rows), rows);
  assert.deepEqual(ids(selectBenchmarkScenarios(rows, null)), ids(rows));
  for (const [only, expected] of [
    [["RH-013"], ["RH-013", "BASELINE"]],
    [["RH-020", "RH-013"], ["RH-013", "RH-020", "BASELINE"]],
    [["RH-020", "RH-020"], ["RH-020", "BASELINE"]],
    [["BASELINE"], ["BASELINE"]],
    [["RH-031-PLAYLIST"], ["RH-031-PLAYLIST", "BASELINE"]],
    [["S4", "BASELINE"], ["S4", "BASELINE"]],
  ]) {
    const result = selectBenchmarkScenarios(rows, only);
    assert.deepEqual(ids(result), expected);
    for (const row of result) assert.equal(row, rows.find(original => original.id === row.id));
    assert.equal(new Set(ids(result)).size, result.length);
    assert.equal(result.at(-1).id, "BASELINE");
  }
  for (const value of ["RH-999", "RH-013,RH-999", "", "RH-013,", ",RH-013",
    "RH-013,,RH-020", "rh-013", "RH-013, RH-020", "BASELINE,unknown"]) {
    const parsed = parseArgs(["--dry-run", "--only", value]);
    assert.equal(parsed.dryRun, true);
    assert.throws(() => selectBenchmarkScenarios(rows, parsed.only), /unknown --only scenario id/);
  }
  for (const only of [[], "RH-013", false]) {
    assert.throws(() => selectBenchmarkScenarios(rows, only), /--only requires scenario ids/);
  }
  for (const invalid of [[...rows, rows[0]], [...rows, rows.at(-1)], [...rows, { id: "" }], [...rows, { id: 3 }], [...rows, null]]) {
    for (const only of [null, ["RH-013"]]) {
      assert.throws(() => selectBenchmarkScenarios(invalid, only), /invalid or duplicate benchmark scenario id/);
    }
  }
  for (const invalid of [[], rows.slice(0, -1)]) {
    for (const only of [null, ["RH-013"]]) {
      assert.throws(() => selectBenchmarkScenarios(invalid, only), /requires BASELINE/);
    }
  }
  assert.deepEqual(ids(rows), ["RH-013", "RH-020", "S4", "RH-031-PLAYLIST", "BASELINE"]);
});

test("MIG-0639: real inventory selection keeps diagnostic variant explicit", () => {
  const plan = { adminToken: "t" };
  const standard = buildScenarios(plan);
  assert.equal(selectBenchmarkScenarios(standard), standard);
  assert.equal(standard.length, 163);
  assert.throws(() => selectBenchmarkScenarios(standard, ["RH-031-PLAYLIST"]), /unknown --only scenario id/);
  const diagnostic = buildScenarios(plan, { includeEventPlaylist: true });
  assert.deepEqual(selectBenchmarkScenarios(diagnostic, ["RH-031-PLAYLIST"]).map(s => s.id),
    ["RH-031-PLAYLIST", "BASELINE"]);
  assert.deepEqual(selectBenchmarkScenarios(standard, ["RH-013", "S4"]).map(s => s.id),
    ["RH-013", "S4", "BASELINE"]);
  assert.throws(() => selectBenchmarkScenarios(standard, ["RH-013", "RH-999"]), /unknown --only scenario id/);
});

test("MIG-0639 / MIG-0626 U06: opt-in X-keyed per-check fixture and exact receipts", async () => {
  const plan = { adminToken: "mig0626-u06-fixture" };
  const standard = buildScenarios(plan);
  assert.equal(standard.length, 163, "the default inventory remains unchanged");
  assert.equal(standard.some((scenario) => scenario.id === LIKE_COUNT_DRIFT_SCENARIO_ID), false);
  assert.throws(() => selectBenchmarkScenarios(standard, [LIKE_COUNT_DRIFT_SCENARIO_ID]), /unknown --only scenario id/);

  const diagnostic = buildScenarios(plan, { includeAdminLikeCountDrift: true });
  assert.equal(diagnostic.length, 164);
  assert.deepEqual(selectBenchmarkScenarios(diagnostic, [LIKE_COUNT_DRIFT_SCENARIO_ID]).map((scenario) => scenario.id),
    [LIKE_COUNT_DRIFT_SCENARIO_ID, "BASELINE"]);
  const scenario = diagnostic.find((candidate) => candidate.id === LIKE_COUNT_DRIFT_SCENARIO_ID);
  assert.equal(scenario.runtimeClass, "S2");

  const normal = scenario.kinds.normal(0, "u06-normal");
  const limit = scenario.kinds.limit(0, "u06-limit");
  const invalid = scenario.kinds.invalid(0, "u06-invalid");
  assert.equal(normal.method, "GET");
  assert.equal(normal.path, "/api/admin-read/ops/health/checks/like_count_drift");
  assert.ok(normal.headers.cookie);
  assert.equal(normal.fixtureReceipt.fixtureId, "MIG-0626-U06-X-KEYED-V1");
  assert.equal(normal.fixtureReceipt.healthyVideos, 120);
  assert.equal(normal.fixtureReceipt.expectedDriftCount, 7);
  const expectedSamples = [
    "video:bench-mig0626-u06-04-abs-equal stored:5 actual:0 diff:5 threshold:5 [abs(5)]",
    "video:bench-mig0626-u06-03-abs-above stored:6 actual:0 diff:6 threshold:5 [abs(5)]",
    "video:bench-mig0626-u06-ratio-equal stored:104 actual:110 diff:6 threshold:6 [ratio(6)]",
    "video:bench-mig0626-u06-02-ratio-above stored:103 actual:110 diff:7 threshold:6 [ratio(6)]",
    "video:bench-mig0626-u06-01-ratio-tie stored:95 actual:100 diff:5 threshold:5 [ratio(5)]",
  ];
  assert.deepEqual(normal.expectLikeCountDrift.samples, expectedSamples, "pin CURRENT first-five scan order");
  assert.deepEqual(limit.expectLikeCountDrift.samples, expectedSamples);
  assert.deepEqual(normal.fixtureReceipt.expectedD1PerQueryRows, [1, 5]);
  assert.equal(limit.fixtureReceipt.healthyVideos, 500);
  assert.equal(limit.fixtureReceipt.extraDriftVideos, 7);
  assert.equal(limit.fixtureReceipt.expectedDriftCount, 14);
  assert.deepEqual(limit.fixtureReceipt.expectedD1PerQueryRows, [1, 5]);
  assert.equal(invalid.path, "/api/admin-read/ops/health/checks/unknown_bench_check");
  assert.equal(invalid.setup, undefined);
  assert.equal(invalid.fixtureReceipt.expectedStatus, 404);

  // Execute both fixture SQL batches against the repository's migrated local D1 adapter.
  // The endpoint itself is supplied by the separately reviewed #505 source and is not copied into #456.
  const target = await createInprocTarget(plan);
  try {
    await target.exec(normal.setup);
    await target.exec(limit.setup);
  } finally {
    await target.close();
  }

  const expectedBody = (spec) => ({
    status: "all",
    results: [{
      id: "like_count_drift",
      label: "like_count 実数差分 (閾値 max(±5, ±5%))",
      status: "warn",
      count: spec.expectLikeCountDrift.driftCount,
      samples: spec.expectLikeCountDrift.samples,
      note: "保存されているいいね数と video_interactions の実数が大きくズレている作品があります。",
    }],
    error: null,
  });
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-store",
  });
  assert.equal(likeCountDriftResponseMismatch(normal, Buffer.from(JSON.stringify(expectedBody(normal))), headers, 2, [1, 5]), false);
  assert.equal(likeCountDriftResponseMismatch(limit, Buffer.from(JSON.stringify(expectedBody(limit))), headers, 2, [1, 5]), false);
  assert.equal(likeCountDriftResponseMismatch(normal, Buffer.from(JSON.stringify(expectedBody(normal))), headers, 2, [1, 4]), true);
  assert.equal(likeCountDriftResponseMismatch(normal, Buffer.alloc(64 * 1024 + 1), headers, 2, [1, 5]), true);
  const invalidBody = Buffer.from("{\"error\":\"not_found\"}");
  const invalidHeaders = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-store",
  });
  assert.equal(likeCountDriftResponseMismatch(invalid, invalidBody, invalidHeaders, 1, [1]), false);
  for (const type of ["application/jsonp; charset=utf-8", "application/jsonx; charset=utf-8"]) {
    const wrongMediaType = new Headers({
      "content-type": type,
      "cache-control": "private, no-store",
    });
    assert.equal(likeCountDriftResponseMismatch(normal,
      Buffer.from(JSON.stringify(expectedBody(normal))), wrongMediaType, 2, [1, 5]), true, type);
    assert.equal(likeCountDriftResponseMismatch(invalid, invalidBody, wrongMediaType, 1, [1]), true, type);
  }

  assert.equal(likeCountDriftResponseMismatch(invalid, invalidBody,
    new Headers({ "content-type": "application/json; charset=utf-8" }), 1, [1]), true,
    "invalid 404 must reject a missing private/no-store header");
});

test("MIG-0639 / MIG-0626 U06: opt-in failed-notification fixture and exact receipts", async () => {
  const plan = { adminToken: "mig0626-notification-fixture" };
  const standard = buildScenarios(plan);
  assert.equal(standard.length, 163);
  assert.ok(!standard.some(s => s.id === NOTIFICATION_FAILED_VOLUME_SCENARIO_ID));
  const selected = buildScenarios(plan, { includeAdminLikeCountDrift: true, includeAdminNotificationFailedVolume: true });
  assert.equal(selected.length, 165);
  assert.deepEqual(selectBenchmarkScenarios(selected, [NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, LIKE_COUNT_DRIFT_SCENARIO_ID]).map(s => s.id),
    [LIKE_COUNT_DRIFT_SCENARIO_ID, NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, "BASELINE"]);
  const sc = buildAdminNotificationFailedVolumeScenario();
  assert.equal(sc.runtimeClass, "S2");
  const normal = sc.kinds.normal();
  const limit = sc.kinds.limit();
  const invalid = sc.kinds.invalid();
  assert.equal(normal.path, "/api/admin-read/ops/health/checks/notification_failed_volume");
  assert.equal(normal.fixtureReceipt.expectedFailedCount, 19);
  assert.equal(limit.fixtureReceipt.expectedFailedCount, 500);
  assert.equal(invalid.setup, undefined);
  const target = await createInprocTarget(plan);
  try {
    await target.exec(normal.setup);
    await target.exec(limit.setup);
    await target.exec(normal.setup);
  } finally { await target.close(); }
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" });
  const body = (count, status) => JSON.stringify({ status: "all", results: [{
    id: "notification_failed_volume", label: "notification_outbox failed 件数", status, count,
    samples: Array.from({ length: 5 }, (_, i) => "bench-u06-failed-volume-" + (count-i) + " (video_approved)"),
    note: "失敗通知は手動再送またはキャンセルし、古い failed は cleanup の TTL で削除します。",
  }], error: null });
  for (const [spec, count, status] of [[normal, 19, "info"], [limit, 500, "warn"]]) {
    assert.deepEqual(spec.fixtureReceipt.expectedD1PerQueryRows, [1, 5]);
    const ok = body(count, status);
    assert.equal(notificationFailedVolumeResponseMismatch(spec, ok, headers, 2, [1, 5]), false);
    assert.equal(notificationFailedVolumeResponseMismatch(spec, body(count+1, status), headers, 2, [1, 5]), true);
    assert.equal(notificationFailedVolumeResponseMismatch(spec, body(count, "ok"), headers, 2, [1, 5]), true);
    assert.equal(notificationFailedVolumeResponseMismatch(spec, ok, headers, 3, [1, 5, 1]), true);
    assert.equal(notificationFailedVolumeResponseMismatch(spec, ok, headers, 2, [1, 4]), true);
    assert.equal(notificationFailedVolumeResponseMismatch(spec, ok, new Headers({ "content-type": "application/jsonp", "cache-control": "private, no-store" }), 2, [1, 5]), true);
    assert.equal(notificationFailedVolumeResponseMismatch(spec, ok, new Headers({ "content-type": "application/json" }), 2, [1, 5]), true);
    assert.equal(notificationFailedVolumeResponseMismatch(spec, ok.replace("video_approved", "changed"), headers, 2, [1, 5]), true);
  }
  assert.equal(notificationFailedVolumeResponseMismatch(invalid, '{"error":"not_found"}', headers, 1, [1]), false);
  assert.equal(notificationFailedVolumeResponseMismatch(invalid, '{"error":"unavailable"}', headers, 1, [1]), true);
});

test("MIG-0639 / MIG-0626 U06: opt-in mixed-reservation-group fixture and exact receipts", async () => {
  const plan = { adminToken: "mig0626-reservation-group-fixture" };
  const standard = buildScenarios(plan);
  assert.equal(standard.length, 163);
  assert.ok(!standard.some(s => s.id === RESERVATION_GROUP_USER_MIX_SCENARIO_ID));
  const selected = buildScenarios(plan, {
    includeAdminLikeCountDrift: true,
    includeAdminNotificationFailedVolume: true,
    includeAdminReservationGroupUserMix: true,
  });
  assert.equal(selected.length, 166);
  assert.deepEqual(selectBenchmarkScenarios(selected, [
    RESERVATION_GROUP_USER_MIX_SCENARIO_ID,
    NOTIFICATION_FAILED_VOLUME_SCENARIO_ID,
    LIKE_COUNT_DRIFT_SCENARIO_ID,
  ]).map(s => s.id), [
    LIKE_COUNT_DRIFT_SCENARIO_ID,
    NOTIFICATION_FAILED_VOLUME_SCENARIO_ID,
    RESERVATION_GROUP_USER_MIX_SCENARIO_ID,
    "BASELINE",
  ]);
  const sc = buildAdminReservationGroupUserMixScenario();
  assert.equal(sc.runtimeClass, "S2");
  const normal = sc.kinds.normal();
  const limit = sc.kinds.limit();
  const invalid = sc.kinds.invalid();
  assert.equal(normal.path, "/api/admin-read/ops/health/checks/reservation_group_user_mix");
  assert.equal(normal.fixtureReceipt.expectedMixedGroupCount, 19);
  assert.equal(limit.fixtureReceipt.expectedMixedGroupCount, 500);
  assert.equal(invalid.setup, undefined);
  const target = await createInprocTarget(plan);
  try {
    await target.exec(normal.setup);
    await target.exec(limit.setup);
    await target.exec(normal.setup); // repeat setup clears only this scenario's prefix
  } finally { await target.close(); }
  const headers = new Headers({ "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" });
  const body = (count) => JSON.stringify({ status: "all", results: [{
    id: "reservation_group_user_mix", label: "reservation_group_id 内に別ユーザー混在",
    status: count === 0 ? "ok" : "warn", count,
    samples: Array.from({ length: Math.min(count, 5) }, (_, i) =>
      "bench-u06-mixed-group-" + String(i + 1).padStart(4, "0")),
  }], error: null });
  for (const [spec, count] of [[normal, 19], [limit, 500]]) {
    assert.deepEqual(spec.fixtureReceipt.expectedD1PerQueryRows, [1, 5]);
    const ok = body(count);
    assert.equal(reservationGroupUserMixResponseMismatch(spec, ok, headers, 2, [1, 5]), false);
    assert.equal(reservationGroupUserMixResponseMismatch(spec, body(count + 1), headers, 2, [1, 5]), true);
    assert.equal(reservationGroupUserMixResponseMismatch(spec, ok, headers, 3, [1, 5, 1]), true);
    assert.equal(reservationGroupUserMixResponseMismatch(spec, ok, headers, 2, [1, 4]), true);
    assert.equal(reservationGroupUserMixResponseMismatch(spec, ok,
      new Headers({ "content-type": "application/jsonp", "cache-control": "private, no-store" }), 2, [1, 5]), true);
    assert.equal(reservationGroupUserMixResponseMismatch(spec, ok,
      new Headers({ "content-type": "application/json" }), 2, [1, 5]), true);
    assert.equal(reservationGroupUserMixResponseMismatch(spec, ok.replace("0001", "9999"), headers, 2, [1, 5]), true);
    assert.equal(reservationGroupUserMixResponseMismatch(spec, "x".repeat(64 * 1024 + 1), headers, 2, [1, 5]), true);
  }
  const empty = {
    expectReservationGroupUserMix: {
      kind: "valid", count: 0, samples: [], expectedD1Statements: 2, expectedD1PerQueryRows: [1, 1],
    },
  };
  assert.equal(reservationGroupUserMixResponseMismatch(empty, body(0), headers, 2, [1, 1]), false);
  assert.equal(reservationGroupUserMixResponseMismatch(invalid, '{"error":"not_found"}', headers, 1, [1]), false);
  assert.equal(reservationGroupUserMixResponseMismatch(invalid, '{"error":"unavailable"}', headers, 1, [1]), true);
});

test("MIG-0639: CLI dry-run selects the exact real inventory and rejects invalid ids before output", () => {
  const script = fileURLToPath(new URL("./benchmark-api-cpu.mjs", import.meta.url));
  const run = (...args) => {
    const child = spawnSync(process.execPath, [script, "--dry-run", "--samples", "1", ...args], {
      encoding: "utf8", timeout: 15000, killSignal: "SIGKILL", maxBuffer: 256 * 1024,
    });
    assert.equal(child.error, undefined, "dry-run subprocess must finish");
    assert.equal(child.signal, null);
    return child;
  };
  const ids = text => text.split(/\r?\n/).filter(line => /^  \S/.test(line))
    .map(line => line.trim().split(/\s+/)[0]);
  const standard = buildScenarios({ adminToken: "t" }).map(s => s.id);
  for (const [args, expected] of [
    [[], standard],
    [["--include-pending"], standard],
    [["--only", "S4,RH-013,S4"], ["RH-013", "S4", "BASELINE"]],
    [["--only", "RH-031-PLAYLIST"], ["RH-031-PLAYLIST", "BASELINE"]],
    [["--only", LIKE_COUNT_DRIFT_SCENARIO_ID], [LIKE_COUNT_DRIFT_SCENARIO_ID, "BASELINE"]],
    [["--only", NOTIFICATION_FAILED_VOLUME_SCENARIO_ID], [NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, "BASELINE"]],
    [["--only", NOTIFICATION_FAILED_VOLUME_SCENARIO_ID + "," + LIKE_COUNT_DRIFT_SCENARIO_ID], [LIKE_COUNT_DRIFT_SCENARIO_ID, NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, "BASELINE"]],
    [["--only", RESERVATION_GROUP_USER_MIX_SCENARIO_ID], [RESERVATION_GROUP_USER_MIX_SCENARIO_ID, "BASELINE"]],
    [["--only", RESERVATION_GROUP_USER_MIX_SCENARIO_ID + "," + NOTIFICATION_FAILED_VOLUME_SCENARIO_ID + "," + LIKE_COUNT_DRIFT_SCENARIO_ID], [LIKE_COUNT_DRIFT_SCENARIO_ID, NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, RESERVATION_GROUP_USER_MIX_SCENARIO_ID, "BASELINE"]],
    [["--only", "BASELINE"], ["BASELINE"]],
  ]) {
    const child = run(...args);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stderr, "");
    assert.deepEqual(ids(child.stdout), expected);
    assert.match(child.stdout, /^dry-run: mode=wrangler samples=1 /);
    assert.match(child.stdout, /aggregation self-check \(synthetic, NOT a measurement\)/);
  }
  const large = run("--samples", String(Number.MAX_SAFE_INTEGER), "--only", "BASELINE");
  assert.equal(large.status, 0, large.stderr);
  assert.equal(large.stderr, "");
  assert.deepEqual(ids(large.stdout), ["BASELINE"]);
  assert.match(large.stdout, /aggregation self-check \(synthetic, NOT a measurement\): max=6.5 verdict=INCONCLUSIVE/);
  for (const [args, expected] of [
    [["--port", "0"], /distinct local ports/],
    [["--port", "9239"], /distinct local ports/],
    [["--sampling-us", "0"], /must be positive/],
    [["--samples", "9007199254740992"], /non-negative safe integer/],
  ]) {
    const child = run(...args);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, "");
    assert.match(child.stderr, expected);
  }
  for (const value of ["RH-999", "RH-013,RH-999", "RH-031-PLAYLIST,RH-999", "", "RH-013,", ",RH-013", "RH-013,,RH-020", "rh-013", "BASELINE,unknown"]) {
    const child = run("--only", value);
    assert.equal(child.status, 1, value);
    assert.equal(child.stdout, "", "no synthetic plan receipt for invalid selection");
    assert.match(child.stderr, /unknown --only scenario id/);
  }
});

test("scenarios cover the measurable endpoints, three request kinds each, with expected statuses", () => {
  const scenarios = buildScenarios({ adminToken: "t" });
  const ids = scenarios.filter((s) => !s.baseline).map((s) => s.id);
  assert.deepEqual(
    ids.slice(0, 14),
    ["RH-018", "RH-017", "RH-026", "RH-029", "SA-004", "SA-005", "SA-006", "SA-007", "SA-008", "RH-013", "RH-020", "RH-021", "RH-022", "S4"],
  );
  assert.equal(scenarios.at(-1).id, "BASELINE", "BASELINE stays last in inventory; the runner preflights it before measuring routes");
  assert.equal(new Set(ids).size, ids.length, "scenario ids are unique");
  for (const sc of scenarios) {
    assert.deepEqual(Object.keys(sc.kinds), ["normal", "limit", "invalid"], sc.id);
    for (const kind of Object.keys(sc.kinds)) {
      const spec = sc.kinds[kind](1, "tag");
      assert.ok(Array.isArray(spec.expect) && spec.expect.length > 0, `${sc.id}/${kind} has expected statuses`);
      assert.ok(spec.path.startsWith("/"), `${sc.id}/${kind} path`);
    }
    assert.ok(sc.runtimeClass in BUDGETS_MS);
  }
});

// The authoritative list of main Hono methods, generated from `app.routes` (OPTIONS included) when MIG-0639
// was built. A route added to apps/api/src/app.ts that is in neither this list nor a named scenario fails the
// live check below (it compares against app.routes), so a method cannot be silently left out of the CPU table.
const MAIN_HONO_METHODS = new Set([
  "GET /api/health", "GET /api/health/deep", "GET /api/operation-mode/banner", "GET /api/public/about-stats",
  "OPTIONS /api/public/events/:id/staff", "GET /api/public/events/:id/staff", "GET /api/software/suggestions",
  "POST /api/personal/terms/accept", "POST /api/personal/onboarding/terms", "POST /api/personal/onboarding/complete",
  "GET /api/personal/session", "GET /api/personal/dashboard", "GET /api/personal/library", "GET /api/personal/settings",
  "GET /api/personal/onboarding", "GET /api/personal/entry", "GET /api/personal/entry/slotted", "GET /api/personal/entry/unslotted",
  "GET /api/personal/edit/:id/permissions", "GET /api/personal/edit/:id/form-options", "GET /api/personal/edit/:id",
  "GET /api/admin-read/cost-guard-banner", "GET /api/admin-read/users/:id/edit", "GET /api/admin-read/users", "GET /api/admin-read/users/:id",
  "GET /api/admin-read/videos", "GET /api/admin-read/videos/:id/members", "GET /api/admin-read/videos/:id",
  "GET /api/admin-read/event-groups", "GET /api/admin-read/event-groups/:id", "GET /api/admin-read/events/templates",
  "GET /api/admin-read/events/new", "GET /api/admin-read/events", "GET /api/admin-read/moderation", "GET /api/admin-read/x-link-requests",
  "GET /api/admin-read/x-id-merges", "GET /api/admin-read/announcements", "GET /api/admin-read/announcements/:id",
  "GET /api/admin-read/rules", "GET /api/admin-read/rules/:id", "GET /api/admin-read/permissions/simulator", "GET /api/admin-read/api-endpoints",
  "GET /api/admin-read/audit-settings", "GET /api/admin-read/audit", "GET /api/admin-read/audit/restore", "GET /api/admin-read/audit/:id",
  "GET /api/admin-read/audit/:id/payload/:field", "GET /api/admin-read/ops/notifications", "GET /api/admin-read/ops/health",
  "GET /api/admin-read/ops/integrity", "GET /api/admin-read/ops/health/checks/:checkId", "GET /api/admin-read/ops/integrity/:checkId",
  "GET /api/admin-read/ops/static-builds", "GET /api/admin-read/ops/workers", "GET /api/admin-read/ops/security",
  "GET /api/admin-read/ops/youtube-playlists", "GET /api/admin-read/ops/youtube-quota", "GET /api/admin-read/ops/top",
  "GET /api/admin-read/ops/cost-guard", "GET /api/admin-read/ops/youtube-sync", "GET /api/manage/navigation",
  "POST /api/manage/events/:id/owner-transfer",
  "POST /api/manage/events/:id/staff/csv",
  "POST /api/manage/events/:id/staff",
  "PUT /api/manage/events/:id/staff/:staffId",
  "DELETE /api/manage/events/:id/staff/:staffId",
  "GET /api/manage/events/:id/staff", "GET /api/manage/events/:id/slots", "GET /api/manage/events/:id/edit",
  "GET /api/manage/events/:id/videos/:videoId", "GET /api/manage/events/:id/videos", "GET /api/manage/events/:id/youtube-playlist",
  "POST /api/manage/events/:id/youtube-playlist/sync", "PUT /api/manage/events/:id/youtube-playlist", "GET /api/manage/events/:id/audience",
  "GET /api/manage/events/:id", "GET /api/manage/notifications", "GET /api/manage/x-link-requests", "GET /api/manage",
  "GET /api/admin/event-groups/event-options", "POST /api/admin/event-groups",
  "PATCH /api/admin/event-groups/:id", "DELETE /api/admin/event-groups/:id",
  "DELETE /api/admin/event-groups/:id/events/:eventId", "POST /api/admin/event-groups/:id/events",
  "POST /api/xid/active", "PATCH /api/xid/:xUserId/profile", "DELETE /api/xid/:xUserId",
  "PUT /api/xid/:xUserId/icon", "POST /api/xid/:xUserId/icon/upload",
  "POST /api/xid/requests", "POST /api/xid/requests/:id/cancel", "POST /api/xid/merge-revert-requests",
  "POST /api/admin/x-id-merges", "POST /api/admin/x-id-merges/:id/approve", "POST /api/admin/x-id-merges/:id/reject",
  "POST /api/admin/x-id-merges/:id/execute", "POST /api/admin/x-id-merges/reverts/:id/approve", "POST /api/admin/x-id-merges/reverts/:id/reject",
  "PUT /api/admin/permissions/editable-fields", "POST /api/admin/terms",
  "PATCH /api/admin/terms/:id", "POST /api/admin/terms/:id/publish",
  "POST /api/admin/terms/:id/reaccept-broadcast", "POST /api/admin/terms/:id/archive",
  "POST /api/admin/notifications/retry-failed", "POST /api/admin/notifications/:id/retry",
  "POST /api/admin/notifications/:id/cancel", "POST /api/admin/notifications/:id/force-resend",
  "POST /api/admin/static-builds/backfill",
  "POST /api/admin/static-builds/queue/:queueId/retry",
  "POST /api/admin/static-builds/retry-failed",
  "POST /api/admin/static-builds/rebuild",
  "POST /api/admin/static-builds/shared-inputs/rebuild",
  "POST /api/admin/visibility-repair",
  "POST /api/admin/youtube-sync/videos/:videoId/resync",
  "GET /api/admin/spreadsheet/data", "GET /api/admin/spreadsheet/export", "GET /api/admin/spreadsheet/tables", "GET /api/admin/event-templates",
  "POST /api/admin/announcements", "PUT /api/admin/announcements/:id", "DELETE /api/admin/announcements/:id",
  "POST /api/admin/api-endpoints", "PATCH /api/admin/api-endpoints/:id", "POST /api/admin/audit/settings", "POST /api/admin/audit/dry-run",
  "POST /api/admin/cost-guard/mode", "POST /api/admin/cost-guard/maintenance", "POST /api/admin/cost-guard/override",
  "POST /api/admin/cost-guard/disabled-features", "POST /api/admin/cost-guard/override/clear",
  "POST /api/admin/users/:userId/role", "POST /api/admin/users/:userId/banned", "POST /api/admin/users/:userId/notifications",
  "POST /api/admin/users/:userId/can-create-events", "POST /api/admin/x-users/:xUserId/icon-refresh",
  "POST /api/admin/event-templates", "DELETE /api/admin/event-templates/:id",
  "GET /api/live/events/:id/slots", "GET /api/live/events/:id/submissions", "GET /api/live/events/:id/summary",
  "GET /api/events/:id/slots/viewer-overlay", "GET /api/events", "GET /api/event-endpoints/:id", "GET /api/event-endpoints/:id/release",
  "GET /api/videos", "GET /api/videos/:id/viewer-overlay", "GET /api/videos/:id",
  "POST /api/videos/:videoId/chapters", "POST /api/videos/:videoId/chapters/bulk", "PUT /api/videos/chapters/:chapterId",
  "DELETE /api/videos/chapters/:chapterId", "POST /api/videos/:videoId/interaction", "GET /api/account/summary",
  "GET /api/google-drive-image/:id", "GET /api/youtube-thumbnail/:id/:size", "GET /api/media/manage-x-icon/*",
  "GET /api/media/slot-submission-icon/:slotId", "GET /api/media/*", "GET /api/internal/x-users/search",
]);

test("RH-013 cache clear targets the exact server-core public event-export Cache API URLs", () => {
  const urls = eventExportCacheRequestUrls();
  assert.equal(urls.length, 8, "both formats × all four supported refresh intervals");
  assert.ok(urls.includes("https://flamenode.internal/public-json/public-event-export%3A9%3Abench-export-event%3Av5%3A15"));
  assert.ok(urls.includes("https://flamenode.internal/public-json/public-event-export%3A9%3Abench-export-event%3Alegacy%3A1440"));
  assert.equal(new Set(urls).size, 8);
  assert.ok(urls.every((url) => url.startsWith("https://flamenode.internal/public-json/")));
  assert.equal(eventExportCacheRequestUrls("event / 1").length, 8, "event IDs are encoded before cache-key encoding");
});

test("MIG-0639 SEC-575: RH-013 exposes distinct scheduled and realtime warm-cache scenarios", () => {
  const rh013 = buildScenarios({ adminToken: "t" }).find((scenario) => scenario.id === "RH-013");
  assert.ok(rh013);
  assert.deepEqual(Object.keys(rh013.warmModes), ["scheduled-warm", "realtime-warm"]);
  assert.match(rh013.warmModes["scheduled-warm"].path, /update=scheduled/);
  assert.match(rh013.warmModes["realtime-warm"].path, /update=realtime/);
  assert.equal(rh013.warmModes["scheduled-warm"].expectCache, "HIT");
  assert.equal(rh013.warmModes["realtime-warm"].expectCache, "BYPASS");
  assert.equal(rh013.warmModes["scheduled-warm"].verifyBodyReuse, true);
  assert.equal(rh013.warmModes["realtime-warm"].verifyBodyReuse, true);
  assert.ok(rh013.warmModes["scheduled-warm"].path.includes("refresh=15"));
});

test("MIG-0639 T01: every main Hono method has exactly one scenario (named or inventory)", () => {
  const scenarios = buildScenarios({ adminToken: "t" }).filter((s) => !s.baseline && s.id !== "S4");
  const titles = scenarios.map((s) => s.title.replace(/ \(.*\)$/, ""));
  assert.equal(new Set(titles).size, titles.length, "no method has two scenarios");
  assert.deepEqual([...MAIN_HONO_METHODS].filter((m) => !titles.includes(m)), [], "methods without a scenario");
  assert.deepEqual(titles.filter((t) => !MAIN_HONO_METHODS.has(t)), [], "scenarios for methods that are not mounted");
  assert.equal(MAIN_HONO_METHODS.size, 161);
});

test("MIG-0639 T01: the method list equals the routes mounted in apps/api/src/app.ts", async () => {
  const { app } = await import("../apps/api/src/app.ts");
  const mounted = new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`));
  assert.deepEqual([...MAIN_HONO_METHODS].filter((m) => !mounted.has(m)), [], "listed but no longer mounted");
  assert.deepEqual([...mounted].filter((m) => !MAIN_HONO_METHODS.has(m)), [], "mounted but not benchmarked (add a scenario)");
});

test("MIG-0639: 11 newly mounted SA-025..030/098/102..105 routes have genuine bounded fixtures", async () => {
  const scenarios = new Map(buildScenarios({ adminToken: "bench" }).map(s => [s.id, s]));
  const ids = ["SA-025","SA-026","SA-027","SA-028","SA-029","SA-030","SA-098","SA-102","SA-103","SA-104","SA-105"];
  for (const id of ids) {
    const s = scenarios.get(id);
    assert.ok(s, id + " missing");
    assert.deepEqual(Object.keys(s.kinds), ["normal","limit","invalid"], id);
    assert.equal(s.kinds.normal(0,"qa").expect[0], 200, id);
  }
  const created = scenarios.get("SA-026").kinds.normal(0,"qa");
  assert.equal(JSON.parse(created.body).visibility_status,"private");
  assert.equal(JSON.parse(scenarios.get("SA-026").kinds.limit(0,"qa").body).name.length,120);
  assert.equal(JSON.parse(scenarios.get("SA-029").kinds.limit(0,"qa").body).eventIds.length,80);
  assert.equal(scenarios.get("SA-030").kinds.normal(0,"qa").setup.length,2);
  assert.equal(scenarios.get("SA-025").kinds.normal(0,"qa").path.includes("groupId=bench-group"),true);
  assert.equal(JSON.parse(scenarios.get("SA-102").kinds.limit(0,"qa").body).profile_text.length,2000);
  for(const id of ["SA-102","SA-103","SA-104","SA-105"]) {
    const s=scenarios.get(id).kinds.normal(0,"qa");
    assert.match(s.path,/\/api\/xid\/bench_x/);
    assert.ok(s.setup.some(row=>row.sql.includes("x_user_account_links")),id+" must seed real linked X");
  }
  const upload=scenarios.get("SA-105").kinds.normal(0,"qa");
  assert.ok(upload.body instanceof FormData);
  assert.equal(upload.headers["content-type"],undefined);
  assert.equal(upload.body.get("x_user_id"),"bench_x");
  assert.ok(upload.body.get("icon_file") instanceof File);
  assert.ok(upload.body.get("icon_file").size >= 100, "valid 64x64 PNG fixture, not the 1x1 media stub");
  assert.equal(scenarios.get("SA-105").kinds.invalid(0,"qa").expect[0],400);
});

// Exercise the REAL mounted Hono handlers against migrated SQLite and an isolated
// per-route DB. A mere inventory declaration or known HTTP denial is NOT CPU evidence.
for (const id of ["SA-025","SA-026","SA-027","SA-028","SA-029","SA-030",
                  "SA-098","SA-102","SA-103","SA-104","SA-105"]) {
  test(`MIG-0639 ${id}: genuine handler normal/limit/invalid responses on local migrated D1`, async () => {
    const scenario = buildScenarios({adminToken:"benchmark"}).find(s => s.id === id);
    assert.ok(scenario);
    const target = await createInprocTarget({adminToken:"benchmark"});
    try {
      for (const kind of ["normal","limit","invalid"]) {
        const spec = scenario.kinds[kind](1, `smoke_${id}_${kind}`);
        if (spec.setup) await target.exec(spec.setup);
        const actual = await target.run(spec);
        assert.ok(spec.expect.includes(actual.status),
          `${id}/${kind}: real handler HTTP ${actual.status}, expected ${JSON.stringify(spec.expect)}`);
      }
    } finally {
      await target.close();
    }
  });
}

test("MIG-0639 SA-045..048, SA-049, SA-051..055, SA-099..101: all newly mounted write routes have seeded local probes", () => {
  const scenarios = new Map(buildScenarios({ adminToken: "t" }).map((s) => [s.id, s]));
  const ids = ["SA-045", "SA-046", "SA-047", "SA-048", "SA-049", "SA-051", "SA-052", "SA-053", "SA-054", "SA-055", "SA-099", "SA-100", "SA-101"];
  for (const id of ids) {
    const scenario = scenarios.get(id);
    assert.ok(scenario, id + " missing");
    assert.deepEqual(Object.keys(scenario.kinds), ["normal", "limit", "invalid"]);
    assert.ok(scenario.kinds.normal(1, "safe").path.startsWith("/api/"));
    assert.deepEqual(scenario.kinds.normal(1, "safe").expect, [200]);
  }
  for (const id of ["SA-045", "SA-046", "SA-047", "SA-048"]) {
    const normal = scenarios.get(id).kinds.normal(1, "safe");
    assert.equal(normal.setup.length, 1);
    assert.match(normal.setup[0].sql, /notification_outbox/);
  }
  assert.equal(JSON.parse(scenarios.get("SA-046").kinds.limit(1, "safe").body).reason.length, 500);
  const retryBulk = scenarios.get("SA-048").kinds.limit(1, "safe");
  assert.equal(retryBulk.setup.length, 10, "SA-048 limit must seed BULK_RETRY_MAX failures");
  assert.equal(new Set(retryBulk.setup.map((row) => row.params[0])).size, 10, "bulk retry rows must have unique IDs");

  for (const id of ["SA-052", "SA-053", "SA-054", "SA-055"]) {
    const normal = scenarios.get(id).kinds.normal(1, "safe");
    assert.ok(normal.setup.some((row) => /terms_versions/.test(row.sql)), id + " needs a terms fixture");
    if (id === "SA-054") assert.equal(normal.setup.length, 2, "published major version and actor acceptance");
  }
  assert.equal(JSON.parse(scenarios.get("SA-054").kinds.normal(1, "safe").body).confirm, "TERMS");
  const createTermsLimit = JSON.parse(scenarios.get("SA-051").kinds.limit(1, "safe").body);
  const updateTermsLimit = JSON.parse(scenarios.get("SA-052").kinds.limit(1, "safe").body);
  assert.equal(createTermsLimit.version_label.length, 80, "terms version max per draftSchema");
  assert.equal(createTermsLimit.body_markdown.length, 40000, "terms markdown max per draftSchema");
  assert.equal(updateTermsLimit.version_label.length, 80);
  assert.equal(updateTermsLimit.body_markdown.length, 40000);
  assert.equal(JSON.parse(scenarios.get("SA-054").kinds.limit(1, "safe").body).content.length, 1000, "reaccept broadcast content cap");
  const xRequestLimit = JSON.parse(scenarios.get("SA-099").kinds.limit(1, "safe").body).x_id;
  const xRequestNormal = JSON.parse(scenarios.get("SA-099").kinds.normal(1, "safe").body).x_id;
  assert.match(xRequestLimit, /^[a-z0-9_]{20}$/i, "SA-099 limit must reach the accepted 20-character X handle boundary");
  assert.ok(xRequestNormal.length < 20, "SA-099 normal case must be distinguishable from limit");
  assert.notEqual(xRequestLimit, JSON.parse(scenarios.get("SA-099").kinds.limit(2, "safe").body).x_id, "each sample must use its own handle");

  for (const id of ["SA-100", "SA-101"]) {
    assert.ok(scenarios.get(id).kinds.normal(1, "safe").setup.some((row) => /x_identity_requests/.test(row.sql)), id + " needs a request fixture");
  }
  assert.equal(JSON.parse(scenarios.get("SA-101").kinds.normal(1, "safe").body).parent_request_id, "bench-xreq-safe-1");
});


test("MIG-0639 mounted SA-031..034 and MIG-0643 writes have real bounded D1 probes", () => {
  const scenarios = new Map(buildScenarios({ adminToken:"t" }).map(s=>[s.id,s]));
  const ids = ["SA-034","SA-032","SA-031-CREATE","SA-031-UPDATE","SA-033","SA-069","SA-070","SA-073","SA-071","SA-072","SA-050","SA-106"];
  for (const id of ids) {
    const s=scenarios.get(id);
    assert.ok(s, id+" missing");
    assert.deepEqual(Object.keys(s.kinds),["normal","limit","invalid"]);
    assert.equal(s.kinds.normal(1,"qa").expect[0],200,id);
    assert.equal(s.kinds.limit(1,"qa").expect[0],200,id);
  }
  for(const id of ["SA-034","SA-032","SA-031-CREATE","SA-031-UPDATE","SA-033","SA-070","SA-073","SA-050"]) {
    assert.ok(scenarios.get(id).kinds.normal(1,"qa").setup?.length,id+" needs real D1 fixture");
  }
  const csvSeed=scenarios.get("SA-032").kinds.normal(1,"qa").setup;
  assert.ok(csvSeed.some(row=>/event_staff/.test(row.sql) && row.params.includes("owner")), "CSV must retain an operable event owner");
  assert.ok(csvSeed.some(row=>/x_user_account_links/.test(row.sql)), "CSV owner must have an approved owner link");
  assert.ok(csvSeed.some(row=>row.params.includes("bst_csv_owner")), "CSV owner must not reuse transfer scenario X subject");
  assert.ok(scenarios.get("SA-071").kinds.normal(1,"qa").setup.some(row=>/DELETE FROM static_rebuild_queue/.test(row.sql)), "rebuild samples must not become queue no-ops");
  assert.ok(scenarios.get("SA-072").kinds.normal(1,"qa").setup.some(row=>/DELETE FROM static_rebuild_queue/.test(row.sql)), "shared rebuild samples must not become queue no-ops");
  assert.ok(scenarios.get("SA-106").kinds.normal(1,"qa").setup.some(row=>/DELETE FROM video_youtube_metadata/.test(row.sql)), "resync samples must not degrade into already_pending");
  assert.equal(JSON.parse(scenarios.get("SA-071").kinds.limit(1,"qa").body).reason.length,500);
  assert.equal(JSON.parse(scenarios.get("SA-031-CREATE").kinds.limit(1,"qa").body).display_name.length,80);
  assert.equal(scenarios.get("SA-073").kinds.invalid(1,"qa").headers.origin,"https://evil.invalid");
  assert.equal(scenarios.get("SA-072").kinds.invalid(1,"qa").headers.origin,"https://evil.invalid");
});

test("MIG-0639: migrated SQLite accepts the new staff and failed-queue fixture rows", async () => {
  const db=await migratedDb();
  try {
    run(db,SEED("t"));
    const scenarios=new Map(buildScenarios({adminToken:"t"}).map(s=>[s.id,s]));
    for(const id of ["SA-034","SA-032","SA-031-CREATE","SA-031-UPDATE","SA-033","SA-070","SA-073"]) {
      assert.doesNotThrow(()=>run(db,scenarios.get(id).kinds.normal(2,"qa").setup),id);
    }
    assert.ok(count(db,"SELECT COUNT(*) AS n FROM event_staff WHERE event_id='bench-evt'")>=2);
    assert.ok(count(db,"SELECT COUNT(*) AS n FROM static_rebuild_queue WHERE status='failed'")>=1);
  } finally { db.close(); }
});

test("MIG-0639: inventory specs are well formed (session, origin, JSON body, fail-closed invalid kind)", () => {
  const byId = new Map(ROUTE_INVENTORY.map((r) => [r[0], r]));
  assert.equal(byId.size, ROUTE_INVENTORY.length, "inventory ids are unique");
  let checked = 0;
  for (const sc of buildScenarios({ adminToken: "t" })) {
    const row = byId.get(sc.id);
    if (!row) continue;
    checked += 1;
    const [, method, pattern, access] = row;
    for (const kind of ["normal", "limit", "invalid"]) {
      const spec = sc.kinds[kind](2, "tg");
      assert.equal(spec.method, method, `${sc.id}/${kind}`);
      assert.ok(!spec.path.includes(":") && !spec.path.includes("*"), `${sc.id}/${kind} path placeholders are filled: ${spec.path}`);
      assert.ok(spec.headers["cf-connecting-ip"], `${sc.id}/${kind} has a distinct client key (public rate limiters)`);
      if (access === "w") {
        assert.equal(spec.headers.origin, kind === "invalid" && row[4]?.invalidOrigin ? "https://evil.invalid" : "https://bench.flamenode.invalid", `${sc.id}/${kind} sends the configured origin`);
        assert.ok(spec.headers.cookie, `${sc.id}/${kind} carries a session`);
        if (spec.body instanceof FormData) {
          // The Request must supply a matching multipart boundary itself.
          assert.equal(spec.headers["content-type"], undefined, `${sc.id}/${kind}: never hardcode a multipart boundary`);
          assert.equal(spec.body.get("x_user_id"), "bench_x", `${sc.id}/${kind}: genuine linked-X upload`);
          assert.ok(spec.body.get("icon_file") instanceof File, `${sc.id}/${kind}: real file part`);
        } else {
          assert.equal(spec.headers["content-type"], "application/json");
          if (spec.body !== undefined) JSON.parse(spec.body);
        }
      }
      if (access === "s" || access === "a") {
        assert.equal(Boolean(spec.headers.cookie), kind !== "invalid", `${sc.id}/${kind} session only on normal/limit`);
      }
      if (access === "p") {
        const viewer = Boolean(row[4]?.session) && kind !== "invalid";
        assert.equal(Boolean(spec.headers.cookie), viewer, `${sc.id}/${kind} is anonymous unless it is a viewer-overlay with a session`);
      }
    }
    if (access === "p" && pattern.includes(":id")) {
      assert.equal(sc.kinds.invalid(0, "t").path.split("?")[0].split("/").some((seg) => seg.length === 129), true, `${sc.id} invalid uses a 129-char id`);
    }
  }
  assert.equal(checked, ROUTE_INVENTORY.length);
});

test("MIG-0639: upper-bound fixtures are really at the documented bounds", () => {
  const sc = Object.fromEntries(buildScenarios({ adminToken: "t" }).map((s) => [s.id, s]));
  // RH-012 (MIG-0631 T17): 500 videos x 100 members per EVENT_RELEASE_MAX_*.
  const normal = JSON.parse(sc["RH-012"].prepareKind.normal.r2Objects["events/bench-evt/release.v1.json"]);
  const limit = JSON.parse(sc["RH-012"].prepareKind.limit.r2Objects["events/bench-evt/release.v1.json"]);
  assert.equal(normal.videos.length, 1);
  assert.equal(limit.videos.length, 500);
  assert.ok(limit.videos.every((v) => v.members.length === 100));
  assert.equal(limit.total, 500);
  // public staff cap 100 (PUBLIC_EVENT_STAFF_MAX_ITEMS)
  assert.equal(JSON.parse(sc["RH-028"].prepareKind.limit.r2Objects["events/bench-evt/base.v1.json"]).public_staff.length, 100);
  // spreadsheet: more rows than the 50-row page / 99-row export caps
  assert.match(sc["RH-003"].kinds.limit(0, "t").setup[0].sql, /n < 60/);
  assert.match(sc["RH-007"].kinds.limit(0, "t").setup[0].sql, /n < 120/);
  assert.equal(sc["RH-003"].kinds.normal(0, "t").setup, undefined);
  // audit payload: a 24,000-char column read as the second 12,000-char chunk
  assert.match(sc["HONO-AR-26"].kinds.limit(0, "t").path, /\?offset=12000$/);
  // chapter bulk: MAX_CHAPTER_BULK_ROWS = 8 rows
  assert.equal(JSON.parse(sc["SA-015"].kinds.limit(0, "t").body).csv.split("\n").length, 8);
});

test("MIG-0639: template normal/limit fixtures and exact response checks survive warm resets and cold recording", async () => {
  const plan = { adminToken: "template-fixtures" };
  const scenarios = buildScenarios(plan).filter(sc => ["HONO-AR-10", "HONO-AR-11"].includes(sc.id));
  assert.equal(scenarios.length, 2);
  const target = await createInprocTarget(plan);
  const headers = new Headers({ "cache-control": "private, no-store", "content-type": "application/json; charset=UTF-8" });
  try {
    for (const sc of scenarios) {
      for (const kind of ["normal", "limit", "normal"]) {
        const spec = sc.kinds[kind](0, "template");
        assert.ok(spec.setup && spec.expectTemplates);
        // A prior benchmark write with a higher timestamp must not survive.
        await target.exec([{ sql: "INSERT OR REPLACE INTO event_templates (id,name,settings_json,created_by_user_id,created_at,updated_at) VALUES ('poison-template','poison','{}','bench-admin',10,9000000000)", params: [] }]);
        await target.exec(spec.setup);
        const expected = spec.expectTemplates;
        const count = kind === "limit" ? 100 : 1;
        assert.equal(expected.templates.length, count);
        assert.equal(spec.setup[1].params[0], kind === "limit" ? 101 : 1);
        assert.equal(expected.templates[0].id, "bench-ar-template-001");
        assert.equal(expected.templates.at(-1).id, kind === "limit" ? "bench-ar-template-100" : "bench-ar-template-001");
        if (kind === "limit") {
          assert.ok(expected.templates.every(row => row.name.length === 120 && row.description.length === 500));
        }
        if (sc.id === "HONO-AR-11") {
          assert.equal(new URL(spec.path, "http://bench.local").searchParams.get("template"), expected.templateId);
          assert.equal(Buffer.byteLength(expected.templateSettingsJson), kind === "limit" ? 65536 : 7);
        } else {
          assert.equal(spec.path, "/api/admin-read/events/templates");
          assert.equal(Object.hasOwn(expected, "templateSettingsJson"), false);
        }
        const rows = [1, 1, count];
        const result = await target.run(spec);
        assert.equal(result.status, 200);
        assert.equal(result.responseBodyMismatch, false, sc.id + "/" + kind);
        assert.equal(result.bytes, Buffer.byteLength(JSON.stringify(expected)));
        assert.equal(result.d1, 3);
        assert.deepEqual(result.d1PerQueryRows, rows);
        const rec = await target.recordForReplay(spec);
        assert.equal(rec.status, 200);
        assert.equal(rec.responseBodyMismatch, false);
        assert.deepEqual(rec.d1PerQueryRows, rows);
        const cold = await target.recordFirstRequest(spec, sc.prepareKind?.[kind]);
        assert.equal(cold.status, 200);
        assert.equal(cold.responseBodyMismatch, false);
        assert.deepEqual(cold.d1PerQueryRows, rows);
        assert.equal(cold.coldRecorder.requestOrdinal, 1);
        const body = JSON.stringify(expected);
        assert.equal(templateResponseMismatch(spec, body, headers, 3, rows), false);
        for (const wrong of [{ ...expected, guardOk: false }, { ...expected, templates: [] }, { ...expected, templates: [...expected.templates, expected.templates[0]] }]) {
          assert.equal(templateResponseMismatch(spec, JSON.stringify(wrong), headers, 3, rows), true);
        }
        assert.equal(templateResponseMismatch(spec, body, new Headers(), 3, rows), true);
        assert.equal(templateResponseMismatch(spec, body, headers, 2, rows), true);
        assert.equal(templateResponseMismatch(spec, body, headers, 3, [1, 1, 0]), true);
        if (sc.id === "HONO-AR-11") assert.equal(templateResponseMismatch(spec, JSON.stringify({ ...expected, templateSettingsJson: null }), headers, 3, rows), true);
      }
      const invalid = sc.kinds.invalid(0, "template");
      assert.equal(invalid.setup, undefined);
      assert.equal(invalid.expectTemplates, undefined);
      assert.equal(invalid.headers.cookie, undefined);
      assert.equal((await target.run(invalid)).status, 401);
    }
  } finally { await target.close(); }
});

test("MIG-0639: template body/row evidence is mandatory even for successful warm and cold HTTP responses", async () => {
  const sc = buildScenarios({ adminToken: "t" }).find(sc => sc.id === "HONO-AR-11");
  const result = { status: 200, cpuMs: 1, bytes: 2, d1: 3 };
  const target = { exec: async () => {}, record: async () => null, run: async spec => spec.expectTemplates ? result : { status: 401, cpuMs: 1, bytes: 2, d1: 0 }, reload: async () => {} };
  for (const check of [undefined, true, false]) {
    result.responseBodyMismatch = check;
    const warm = await runScenario(target, sc, { warmup: 0, samples: 1 }, { tagSeq: 0 });
    assert.deepEqual(warm.map(sample => sample.unexpected), [check !== false, check !== false, false]);
    const cold = await runCold(target, [sc], { coldSamples: 1 });
    assert.equal(cold.get(sc.id)[0].unexpected, check !== false);
  }
});

test("MIG-0639: exact no-op baseline bytes and zero D1 evidence are required for warmup, warm and cold", async () => {
  const sc = buildScenarios({ adminToken: "t" }).find(s => s.id === "BASELINE");
  for (const kind of ["normal", "limit", "invalid"]) assert.equal(sc.kinds[kind]().expectNoop, true);
  const bytes = value => new TextEncoder().encode(value).buffer;
  const fixtures = [
    ["ok", 0, [], false], ["NO", 0, [], true], ["ok\n", 0, [], true],
    ["", 0, [], true], ["ok", 1, [0], true], ["ok", null, [], true],
    ["ok", 0, undefined, true], ["ok", 0, [0], true], ["ok", "0", [], true],
  ];
  for (const [body, d1, rows, bad] of fixtures) {
    assert.equal(noopResponseMismatch(sc.kinds.normal(), bytes(body), d1, rows), bad);
    assert.equal(noopResponseMismatch({}, bytes(body), d1, rows), false);
    const target = {
      record: async () => null, reload: async () => {},
      run: async spec => ({ status: 200, cpuMs: 1, bytes: bytes(body).byteLength, d1,
        responseBodyMismatch: noopResponseMismatch(spec, bytes(body), d1, rows) }),
    };
    const warmups = [];
    const warm = await runScenario(target, sc, { warmup: 1, samples: 1 }, { tagSeq: 0 }, [], warmups);
    assert.deepEqual(warm.map(row => row.unexpected), [bad, bad, bad]);
    assert.deepEqual(warmups.map(row => row.unexpected), [bad, bad, bad]);
    assert.equal((await runCold(target, [sc], { coldSamples: 1 })).get(sc.id)[0].unexpected, bad);
    for (const missing of [undefined, null]) {
      const absent = { ...target, run: async () => ({ status: 200, cpuMs: 1, bytes: 2, d1: 0, responseBodyMismatch: missing }) };
      assert.equal((await runScenario(absent, sc, { warmup: 0, samples: 1 }, { tagSeq: 0 })).every(row => row.unexpected), true);
      assert.equal((await runCold(absent, [sc], { coldSamples: 1 })).get(sc.id)[0].unexpected, true);
    }
  }
});

test("MIG-0804: opt-in Auth.js fresh session diagnostic has strict receipts and isolated dispatch", async () => {
  const sc = buildAuthJsSessionScenario();
  assert.equal(sc.id, "AUTHJS-SESSION-FRESH");
  assert.equal(sc.runtimeClass, "S4");
  const fresh = sc.kinds.normal(0,"a"), long = sc.kinds.limit(0,"b"), missing = sc.kinds.invalid(0,"c");
  assert.equal(long.expectAuthJsSession.token.length,128);
  assert.equal(fresh.setup[0].params[0],fresh.expectAuthJsSession.token);
  assert.equal(missing.setup,undefined);
  assert.notEqual(fresh.expectAuthJsSession.token,missing.expectAuthJsSession.token);
  const base = { "cache-control": "private, no-cache, no-store", "content-type": "application/json" };
  const name = "__Secure-authjs.session-token";
  const claims = { user: { id:"bench-admin", role:"admin", is_banned:0, active_x_user_id:"bench-x" },
    expires:"2031-01-01T00:00:00.000Z" };
  for (const spec of [fresh,long,missing]) {
    const known = spec.expectAuthJsSession.state === "user", row = known ? 1 : 0;
    const value = known ? spec.expectAuthJsSession.token : "";
    const cookie = name+"="+value+"; "+(known ? "Expires=Wed, 01 Jan 2031 00:00:00 GMT" : "Max-Age=0")+"; Path=/; HttpOnly; Secure; SameSite=Lax";
    const bytes = Buffer.from(JSON.stringify(known ? claims : null));
    const headers = new Headers({...base, "x-bench-d1":"1", "x-bench-query-rows":String(row), "x-bench-returned-rows":String(row)});
    headers.append("set-cookie",cookie);
    assert.equal(authJsSessionResponseMismatch(spec,bytes,headers,1,[row]),false);
    assert.equal(authJsSessionTransportReceiptMismatch(spec,headers),false);
    for (const mediaType of [null,"","text/plain","text/html","application/jsonp","application/problem+json"]) {
      const wrong = new Headers(headers);
      if (mediaType === null) wrong.delete("content-type"); else wrong.set("content-type",mediaType);
      assert.equal(authJsSessionResponseMismatch(spec,bytes,wrong,1,[row]),true);
    }
    const jsonWithCharset = new Headers(headers);
    jsonWithCharset.set("content-type","Application/JSON; charset=utf-8");
    assert.equal(authJsSessionResponseMismatch(spec,bytes,jsonWithCharset,1,[row]),false);
    for (const bad of [null,0,2,"1"]) assert.equal(authJsSessionResponseMismatch(spec,bytes,headers,bad,[row]),true);
    for (const bad of [[],[1-row],[String(row)],[row,0]]) assert.equal(authJsSessionResponseMismatch(spec,bytes,headers,1,bad),true);
    const inheritedRows = Object.setPrototypeOf(Array(1), Object.assign(Object.create(Array.prototype), {0: row}));
    for (const bad of [Array(1), inheritedRows]) {
      assert.equal(authJsSessionResponseMismatch(spec,bytes,headers,1,bad),true, "D1 receipt requires an own row count");
    }
    for (const bad of ["{}", "[]", "false", "{", JSON.stringify(known ? {...claims,user:{...claims.user,id:"other"}} : claims)]) {
      assert.equal(authJsSessionResponseMismatch(spec,Buffer.from(bad),headers,1,[row]),true);
    }
    for (const bad of ["",cookie.replace("; Secure",""),cookie+"; Domain=example.test",
      cookie.replace(name+"="+value,name+"=other"),cookie.replace("SameSite=Lax","SameSite=None")]) {
      const h = new Headers(base); if (bad) h.append("set-cookie",bad);
      assert.equal(authJsSessionResponseMismatch(spec,bytes,h,1,[row]),true);
    }
    const duplicate = new Headers(headers); duplicate.append("set-cookie",cookie);
    assert.equal(authJsSessionResponseMismatch(spec,bytes,duplicate,1,[row]),true);
    const chunk = new Headers(headers); chunk.append("set-cookie",name+".0=x");
    assert.equal(authJsSessionResponseMismatch(spec,bytes,chunk,1,[row]),true);
    const cached = new Headers(headers); cached.set("cache-control","public, max-age=60");
    assert.equal(authJsSessionResponseMismatch(spec,bytes,cached,1,[row]),true);
    const wire = new Headers(headers); wire.set("x-bench-d1","01");
    assert.equal(authJsSessionTransportReceiptMismatch(spec,wire),true);
  }
  const db = {}, seen = [];
  const factory = input => { seen.push(input); return { fetch: async req => {
    seen.push(req); return new Response("ok");
  } }; };
  const input = new Request("http://localhost/__bench/authjs/session", { headers: { cookie:fresh.headers.cookie,
    host:"evil.invalid", authorization:"not-forwarded", "x-bench-script":"not-forwarded" } });
  assert.equal(await (await dispatchAuthJsSession(factory,input,{DB:db})).text(),"ok");
  assert.equal(seen[0].d1,db);
  assert.equal(seen[0].authOrigin,"https://bench.flamenode.invalid");
  assert.equal(seen[0].authOrigin,seen[0].siteOrigin);
  assert.equal(seen[1].url,"https://bench.flamenode.invalid/api/auth/session");
  assert.equal(seen[1].method,"GET");
  assert.deepEqual([...seen[1].headers],[["cookie",fresh.headers.cookie]]);
  for (const request of [new Request("http://localhost/__bench/authjs/csrf"), new Request(input.url,{method:"POST"})]) {
    await assert.rejects(()=>dispatchAuthJsSession(factory,request,{DB:db}),/invalid Auth.js benchmark route/);
  }
  assert.equal(seen.length,2);
});

test("MIG-0804: Auth.js diagnostic requires one complete JSON media type receipt", () => {
  const name = "__Secure-authjs.session-token";
  const valid = [
    "application/json", "Application/JSON; charset=utf-8",
    "application/json ; charset=UTF-8", 'application/json; charset="utf-8"',
    'application/json; note="one,two;three"; charset=utf-8',
    'application/json; note="escaped\\\"quote,comma"',
    'application/json; note=""', "application/json; x=token!#$%&'*+.^_`|~-",
  ];
  const invalid = [
    null, "", "text/plain", "application/jsonp", "application/problem+json",
    "application/json, application/json", "application/json; charset=utf-8, text/html",
    "application/json; charset=utf-8, application/json; charset=utf-8",
    'application/json; note="one,two", application/json',
    'application/json; note="one,two', 'application/json; note="a" trailing',
    "application/json; charset", "application/json; charset=", "application/json; =utf-8",
    "application/json; charset=utf 8", "application/json; charset=utf-8;",
  ];
  for (const state of ["user", "banned", "none", "anonymous"]) {
    const banned = state === "banned", user = state === "user" || banned;
    const anonymous = state === "anonymous", token = anonymous ? null : "fixture-token";
    const spec = { expectAuthJsSession: { state, token } };
    const body = Buffer.from(JSON.stringify(user ? {
      user: { id: banned ? "bench-authjs-banned" : "bench-admin", role: banned ? "user" : "admin",
        is_banned: banned ? 1 : 0, active_x_user_id: banned ? null : "bench-x" },
      expires: "2031-01-01T00:00:00.000Z",
    } : null));
    const base = new Headers({ "cache-control": "private, no-cache, no-store" });
    if (!anonymous) base.append("set-cookie", name + "=" + (user ? token : "") + "; " +
      (user ? "Expires=Wed, 01 Jan 2031 00:00:00 GMT" : "Max-Age=0") + "; Path=/; HttpOnly; Secure; SameSite=Lax");
    const rows = anonymous ? [] : [user ? 1 : 0];
    for (const [values, expected] of [[valid, false], [invalid, true]]) {
      for (const value of values) {
        const headers = new Headers(base);
        if (value !== null) headers.set("content-type", value);
        assert.equal(authJsSessionResponseMismatch(spec, body, headers, rows.length, rows), expected,
          state + ": " + value);
      }
    }
    for (const first of valid) {
      for (const second of ["application/json", "text/html", "text/plain; charset=utf-8", "application/problem+json"]) {
        const headers = new Headers(base);
        headers.append("content-type", first);
        headers.append("content-type", second);
        assert.equal(authJsSessionResponseMismatch(spec, body, headers, rows.length, rows), true,
          state + ": " + headers.get("content-type"));
      }
    }
  }
});

test("MIG-0804: opt-in Auth.js session records actual unmounted factory and fresh cold recorder", async () => {
  const plan = { adminToken:"authjs-benchmark", authJsSession:true };
  const defaults = buildScenarios({adminToken:"authjs-benchmark"});
  const selected = buildScenarios(plan);
  assert.equal(defaults.length,163);
  assert.equal(selected.length,165);
  const sc = selectBenchmarkScenarios(selected,["AUTHJS-SESSION-FRESH"]).find(s=>s.id==="AUTHJS-SESSION-FRESH");
  assert.ok(sc);
  assert.ok(!workerSource("default").includes("createUnmountedAuthRoutes"));
  const generated = workerSource("authjs",null,{authJsSession:true});
  assert.match(generated,/import \{ createUnmountedAuthRoutes \}/);
  assert.match(generated,/dispatchAuthJsSession\(createUnmountedAuthRoutes, request, benchEnv\)/);
  const target = await createInprocTarget(plan);
  try {
    for (const kind of WARM_KINDS) {
      const spec = sc.kinds[kind](0,kind);
      if (spec.setup) await target.exec(spec.setup);
      for (const receipt of [await target.run(spec),await target.recordForReplay(spec)]) {
        assert.equal(receipt.status,200,kind);
        assert.equal(receipt.responseBodyMismatch,false,kind);
        assert.equal(receipt.d1,1,kind);
        assert.deepEqual(receipt.d1PerQueryRows,[kind==="invalid"?0:1],kind);
      }
    }
    const cold = await target.recordFirstRequest(sc.kinds.normal(0,"fresh-cold"));
    assert.equal(cold.status,200);
    assert.equal(cold.responseBodyMismatch,false);
    assert.deepEqual(cold.d1PerQueryRows,[1]);
    assert.equal(cold.coldRecorder.requestOrdinal,1);
  } finally { await target.close(); }
});

test("MIG-0804: banned and anonymous Auth.js access diagnostic binds claims and zero-read evidence", () => {
  const sc = buildAuthJsSessionAccessScenario();
  assert.equal(sc.id,"AUTHJS-SESSION-ACCESS");
  assert.equal(sc.runtimeClass,"S4");
  const normal = sc.kinds.normal(0,"a"), limit = sc.kinds.limit(0,"b"), anon = sc.kinds.invalid(0,"c");
  assert.equal(normal.expectAuthJsSession.state,"banned");
  assert.equal(limit.expectAuthJsSession.token.length,128);
  assert.equal(normal.setup.length,2);
  assert.match(normal.setup[0].sql,/'bench-authjs-banned', 'Bench Banned', 'user', 1, 1/);
  assert.equal(normal.setup[1].params[0],normal.expectAuthJsSession.token);
  assert.equal(anon.expectAuthJsSession.token,null);
  assert.equal(anon.expectAuthJsSession.state,"anonymous");
  assert.deepEqual(anon.headers,{});
  assert.equal(anon.setup,undefined);
  const name = "__Secure-authjs.session-token";
  const claims = { user: { id:"bench-authjs-banned", role:"user", is_banned:1, active_x_user_id:null },
    expires:"2031-01-01T00:00:00.000Z" };
  const privacy = {"cache-control":"private, no-cache, no-store","content-type":"application/json; charset=utf-8"};
  for (const spec of [normal,limit,anon]) {
    const anonymous = spec === anon;
    const count = anonymous ? 0 : 1, rows = anonymous ? [] : [1];
    const body = Buffer.from(JSON.stringify(anonymous ? null : claims));
    const cookie = name+"="+spec.expectAuthJsSession.token+"; Expires=Wed, 01 Jan 2031 00:00:00 GMT; Path=/; HttpOnly; Secure; SameSite=Lax";
    const h = new Headers({...privacy,"x-bench-d1":String(count),"x-bench-query-rows":rows.join(","),"x-bench-returned-rows":String(count)});
    if (!anonymous) h.append("set-cookie",cookie);
    // An unrelated Auth.js CSRF cookie is not a session-family receipt.
    h.append("set-cookie","__Host-authjs.csrf-token=proof; Path=/; HttpOnly; Secure; SameSite=Lax");
    assert.equal(authJsSessionResponseMismatch(spec,body,h,count,rows),false);
    assert.equal(authJsSessionTransportReceiptMismatch(spec,h),false);
    for (const mediaType of [null,"","text/plain","text/html","application/jsonp","application/problem+json"]) {
      const wrong = new Headers(h);
      if (mediaType === null) wrong.delete("content-type"); else wrong.set("content-type",mediaType);
      assert.equal(authJsSessionResponseMismatch(spec,body,wrong,count,rows),true);
    }
    const jsonWithCharset = new Headers(h);
    jsonWithCharset.set("content-type","Application/JSON; charset=utf-8");
    assert.equal(authJsSessionResponseMismatch(spec,body,jsonWithCharset,count,rows),false);
    for (const bad of [null,undefined,-1,2,1-count,String(count)]) assert.equal(authJsSessionResponseMismatch(spec,body,h,bad,rows),true);
    for (const bad of [null,undefined,[0],[1,0],anonymous?[1]:[],[String(count)]]) assert.equal(authJsSessionResponseMismatch(spec,body,h,count,bad),true);
    for (const wrong of anonymous ? [claims,{},[],false] : [null,{}, {...claims,user:{...claims.user,is_banned:0}},
      {...claims,user:{...claims.user,role:"admin"}},{...claims,user:{...claims.user,id:"bench-admin"}},
      {...claims,user:{...claims.user,active_x_user_id:"bench-x"}}]) {
      assert.equal(authJsSessionResponseMismatch(spec,Buffer.from(JSON.stringify(wrong)),h,count,rows),true);
    }
    for (const value of [cookie,cookie.replace(name+"=",name+".0="),name+"=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax"]) {
      const wrong = new Headers(h); wrong.append("set-cookie",value);
      assert.equal(authJsSessionResponseMismatch(spec,body,wrong,count,rows),true);
    }
    for (const [key,value] of [["x-bench-d1",String(count)],["x-bench-query-rows",rows.join(",")],["x-bench-returned-rows",String(count)]]) {
      for (const bad of [null,"+"+value,"0"+value,value+",",value+"e0",value+".0"]) {
        const wrong = new Headers(h); if (bad === null) wrong.delete(key); else wrong.set(key,bad);
        assert.equal(authJsSessionTransportReceiptMismatch(spec,wrong),true,key+":"+bad);
      }
    }
    assert.equal(authJsSessionResponseMismatch({...spec,expectAuthJsSession:{...spec.expectAuthJsSession,token:anonymous?"unexpected":null}},body,h,count,rows),true);
  }
});

test("MIG-0804: banned and anonymous session diagnostics use actual factory, replay recorder and cold seed", async () => {
  const plan = {adminToken:"authjs-access",authJsSession:true};
  const sc = buildScenarios(plan).find(s=>s.id==="AUTHJS-SESSION-ACCESS");
  assert.ok(sc);
  const target = await createInprocTarget(plan);
  try {
    for (const kind of WARM_KINDS) {
      const spec = sc.kinds[kind](0,"access-"+kind);
      const count = kind==="invalid"?0:1;
      if (spec.setup) await target.exec(spec.setup);
      for (const result of [await target.run(spec),await target.recordForReplay(spec)]) {
        assert.equal(result.status,200,kind);
        assert.equal(result.responseBodyMismatch,false,kind);
        assert.equal(result.d1,count,kind);
        assert.deepEqual(result.d1PerQueryRows,count?[1]:[],kind);
      }
    }
    const cold = await target.recordFirstRequest(sc.kinds.normal(0,"access-cold"));
    assert.equal(cold.status,200);
    assert.equal(cold.responseBodyMismatch,false);
    assert.deepEqual(cold.d1PerQueryRows,[1]);
    assert.equal(cold.coldRecorder.requestOrdinal,1);
  } finally { await target.close(); }
});

test("MIG-0639: S4 measures the expected session state and exactly one D1 lookup", async () => {
  const plan = { adminToken: "session-fixtures" };
  const sc = buildScenarios(plan).find(s => s.id === "S4");
  const kinds = ["normal", "limit", "invalid"];
  // Pin the inclusive bounds and the missing-token shape independently of the
  // parser/response oracle. The measured fixtures below execute the actual
  // session middleware in the in-process target and recorder.
  const prefix = "authjs.session-token";
  const parts = kind => sc.kinds[kind](0, "session-bound").headers.cookie.split("; ").map(cookie => cookie.split("="));
  const limit = parts("limit");
  const limitNames = limit.filter(([name]) => name.startsWith(prefix));
  assert.equal(limit.length, 148);
  assert.equal(limitNames.length, 128);
  assert.equal(new Set(limitNames.map(([name]) => name)).size, 128);
  assert.equal(limitNames.filter(([, value]) => value === "").length, 127);
  assert.deepEqual(limitNames.at(-1), parts("normal")[0]);
  const invalid = parts("invalid");
  assert.equal(invalid.length, 128);
  assert.ok(invalid.every(([name]) => name.startsWith(prefix)));
  assert.equal(new Set(invalid.map(([name]) => name)).size, 128);
  const chunks = invalid.filter(([, value]) => value !== "");
  assert.equal(chunks.length, 64);
  assert.deepEqual(chunks.map(([name]) => name), Array.from({ length: 64 }, (_, n) => prefix + "." + (63 - n)));
  assert.ok(chunks.every(([, value]) => value.startsWith("%3") && decodeURIComponent(value).length === 64));
  const decoded = chunks.slice().reverse().map(([, value]) => decodeURIComponent(value)).join("");
  assert.equal(decoded.length, 4096);
  assert.equal(decoded, Array.from({ length: 64 }, (_, n) => String(n).padStart(2, "0") + "x".repeat(62)).join(""));
  const target = await createInprocTarget(plan);
  const bytes = state => Buffer.from(JSON.stringify({ state }));
  try {
    for (const kind of kinds) {
      const spec = sc.kinds[kind](0, "session");
      const expected = kind === "invalid" ? "none" : "user";
      const rows = [kind === "invalid" ? 0 : 1];
      assert.equal(spec.expectSessionState, expected);
      const measured = await target.run(spec);
      assert.equal(measured.bytes, bytes(expected).byteLength);
      for (const receipt of [measured, await target.recordForReplay(spec)]) {
        assert.equal(receipt.status, 200);
        assert.equal(receipt.responseBodyMismatch, false, kind);
        assert.equal(receipt.d1, 1);
        assert.deepEqual(receipt.d1PerQueryRows, rows);
      }
      assert.equal(sessionResponseMismatch(spec, bytes(expected), 1, rows), false);
      for (const state of ["user", "none", "unavailable"]) {
        assert.equal(sessionResponseMismatch(spec, bytes(state), 1, rows), state !== expected);
      }
      for (const d1 of [0, 2, null, "1", undefined]) {
        assert.equal(sessionResponseMismatch(spec, bytes(expected), d1, rows), true);
      }
      for (const wrongRows of [[], [1 - rows[0]], [rows[0], 0], null, undefined, [String(rows[0])]]) {
        assert.equal(sessionResponseMismatch(spec, bytes(expected), 1, wrongRows), true);
      }
      for (const body of ["", "{}", "not json", JSON.stringify({ state: expected, extra: true })]) {
        assert.equal(sessionResponseMismatch(spec, Buffer.from(body), 1, rows), true);
      }
    }
    const cold = await target.recordFirstRequest(sc.kinds.normal(0, "session-cold"));
    assert.equal(cold.status, 200);
    assert.equal(cold.responseBodyMismatch, false);
    assert.deepEqual(cold.d1PerQueryRows, [1]);
    assert.equal(cold.coldRecorder.requestOrdinal, 1);
  } finally { await target.close(); }
  assert.equal(sessionResponseMismatch({}, bytes("unavailable"), null, null), false);
  assert.equal(sessionResponseMismatch({ expectSessionState: "unavailable" }, bytes("unavailable"), 1, [0]), true);

  // Check exact wire values without relying on numeric conversions that
  // could hide missing aggregate counts or noncanonical simulator receipts.
  for (const [state, count] of [["user", "1"], ["none", "0"]]) {
    const spec = { expectSessionState: state };
    const valid = { "x-bench-d1": "1", "x-bench-query-rows": count, "x-bench-returned-rows": count };
    assert.equal(sessionTransportReceiptMismatch(spec, new Headers(valid)), false);
    for (const [name, value] of Object.entries(valid)) {
      for (const wrong of [null, "", " ", "+" + value, "0" + value, value + ".0",
        value + "e0", "0x" + value, value + ",", "," + value, value + "," + value,
        String(1 - Number(value)), "9007199254740993"]) {
        const headers = new Headers(valid);
        if (wrong === null) headers.delete(name); else headers.set(name, wrong);
        assert.equal(sessionTransportReceiptMismatch(spec, headers), true, name + ":" + wrong);
      }
      const duplicate = new Headers(valid);
      duplicate.append(name, value);
      assert.equal(sessionTransportReceiptMismatch(spec, duplicate), true);
    }
  }
  assert.equal(sessionTransportReceiptMismatch({}, new Headers()), false);
  assert.equal(sessionTransportReceiptMismatch({ expectSessionState: "unavailable" }, new Headers({
    "x-bench-d1": "1", "x-bench-query-rows": "0", "x-bench-returned-rows": "0"
  })), true);

  // A missing or wrong receipt must invalidate a nominal HTTP 200, in every
  // generic measurement phase, including discarded warmups and cold samples.
  for (const check of [undefined, null, true, false]) {
    const fake = { record: async () => null, reload: async () => {},
      run: async () => ({ status: 200, cpuMs: 0.1, bytes: 16, d1: 1, responseBodyMismatch: check }) };
    const warmups = [];
    const warm = await runScenario(fake, sc, { warmup: 1, samples: 1 }, { tagSeq: 0 }, [], warmups);
    assert.deepEqual(warm.map(row => row.unexpected), kinds.map(() => check !== false));
    assert.deepEqual(warmups.map(row => row.unexpected), kinds.map(() => check !== false));
    assert.equal((await runCold(fake, [sc], { coldSamples: 1 })).get(sc.id)[0].unexpected, check !== false);
  }
});

test("MIG-0639: per-sample fixtures never reuse an id (DELETE scenarios would turn into 404 otherwise)", () => {
  const sc = Object.fromEntries(buildScenarios({ adminToken: "t" }).map((s) => [s.id, s]));
  for (const id of ["SA-036", "SA-014"]) {
    const a = sc[id].kinds.normal(1, "k1");
    const b = sc[id].kinds.normal(2, "k1");
    const c = sc[id].kinds.normal(1, "k2");
    assert.notEqual(a.path, b.path);
    assert.notEqual(a.path, c.path);
    assert.equal(a.setup.length, 1);
    assert.equal(sc[id].kinds.invalid(1, "k1").setup, undefined, "invalid DELETE must not seed the row it deletes");
  }
});

test("exact-limit specs really sit on the validation limits (title 200, body 8000, event_id 128, 64KiB)", () => {
  const sc = Object.fromEntries(buildScenarios({ adminToken: "t" }).map((s) => [s.id, s]));
  const ann = JSON.parse(sc["SA-004"].kinds.limit(0, "t").body);
  assert.equal(ann.title.length, 200);
  assert.equal(ann.body.length, 8000);
  const ep = JSON.parse(sc["SA-007"].kinds.limit(3, "tag").body);
  assert.equal(ep.event_id.length, 128);
  const stats = sc["RH-026"].prepareKind.limit.r2;
  assert.equal(Buffer.byteLength(stats), 64 * 1024);
  assert.equal(JSON.parse(stats).schema_version, 1);
});

test("markdown rendering is stable and labels the verdict basis", () => {
  const samples = Array.from({ length: 50 }, () => ({ kind: "normal", cpuMs: 1, status: 200, bytes: 9, d1: 2 }));
  const results = [{ id: "X", title: "t", runtimeClass: "S2", agg: aggregate(samples, { runtimeClass: "S2", resolutionMs: 0.1 }) }];
  const a = renderMarkdown(results, { digits: 2, label: "unit test" });
  assert.equal(a, renderMarkdown(results, { digits: 2, label: "unit test" }));
  assert.match(a, /Warm-only budget verdict by max \(unit test\)/);
  assert.match(a, /\| scenario \| class \| budget \| warm max \(ms\) \| cold max \(ms\) \| verdict \|/);
  assert.match(a, /\| X t \| S2 \| normal \| 50 \|/);
});


test("MIG-0639: RH-020/022 seed 6000 slots and prevent cached-event reuse", () => {
  const byId = Object.fromEntries(buildScenarios({ adminToken: "t" }).map((s) => [s.id, s]));
  for (const [id, suffix] of [["RH-020", "slots"], ["RH-022", "summary"]]) {
    const scenario = byId[id];
    assert.equal(scenario.runtimeClass, "S2");
    const normal = scenario.kinds.normal(1, "k1");
    const limit = scenario.kinds.limit(1, "k1");
    assert.equal(limit.method, "GET");
    assert.equal(limit.path, "/api/live/events/live-" + suffix + "-k1-1/" + suffix);
    assert.notEqual(limit.path, scenario.kinds.limit(2, "k1").path);
    assert.notEqual(limit.path, scenario.kinds.limit(1, "k2").path);
    assert.ok(normal.setup[1].sql.includes("n < 1"), "normal fixture has one slot");
    assert.ok(limit.setup[1].sql.includes("n < 6000"), "limit fixture has exactly 6000 slots");
    assert.deepEqual(limit.setup[1].params, [limit.path.split("/")[4], limit.path.split("/")[4]]);
    assert.deepEqual(limit.expect, [200]);
    const invalid = scenario.kinds.invalid(0, "ki");
    assert.equal(invalid.method, "GET");
    assert.equal(invalid.expect[0], 400);
    assert.equal(invalid.path.split("/")[4].length, 129);
    assert.equal(invalid.setup, undefined, "invalid requests must not seed rows");
  }
});

test("MIG-0639: RH-021 limit seeds 50 public videos and 50 event memberships", () => {
  const s = buildScenarios({ adminToken: "t" }).find((x) => x.id === "RH-021");
  const limit = s.kinds.limit(3, "tag");
  assert.equal(limit.path, "/api/live/events/live-submissions-tag-3/submissions");
  assert.equal(limit.setup.length, 3);
  assert.match(limit.setup[1].sql, /n < 50/);
  assert.match(limit.setup[1].sql, /INSERT INTO videos/);
  assert.match(limit.setup[2].sql, /n < 50/);
  assert.match(limit.setup[2].sql, /INSERT INTO video_events/);
  assert.ok(limit.setup[1].sql.includes("'public'"), "fixture videos must be visible");
  assert.deepEqual(limit.expect, [200]);
  assert.equal(s.kinds.invalid(0, "t").expect[0], 400);
});


// Runs every fixture SQL against the REAL schema (the repo migrations, materialized exactly like the harness does),
// not hand-written tables, so a column/NOT NULL/CHECK drift in a migration fails here instead of at measurement time.
async function migratedDb() {
  const mig = await materializeD1CompatibleMigrations(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations"));
  const db = new DatabaseSync(":memory:");
  for (const f of fs.readdirSync(mig.outputDir).filter((n) => n.endsWith(".sql")).sort()) db.exec(fs.readFileSync(path.join(mig.outputDir, f), "utf8"));
  fs.rmSync(mig.workspace, { recursive: true, force: true });
  return db;
}
const run = (db, steps) => { for (const step of steps) db.prepare(step.sql).run(...step.params); };
const count = (db, sql, ...p) => db.prepare(sql).get(...p).n;

// Independent fixture-only read counts and first-five samples, deliberately not
// an HTTP/D1 receipt. Keep CURRENT scan order (do not add ORDER BY to hide drift).
function currentCombinedFixtureDiagnosticReceipt(db, scenarioId) {
  if (scenarioId === LIKE_COUNT_DRIFT_SCENARIO_ID) {
    const videos = db.prepare("SELECT id, app_like_count AS stored FROM videos WHERE app_like_count >= 1").all();
    const groups = db.prepare("SELECT video_id, COUNT(*) AS n FROM video_interactions WHERE interaction_type = 'like' GROUP BY video_id").all();
    const likes = new Map(groups.map(row => [row.video_id, row.n]));
    let count = 0;
    const samples = [];
    for (const { id, stored } of videos) {
      const actual = likes.get(id) ?? 0;
      const diff = Math.abs(stored - actual);
      const ratio = Math.ceil(actual * 0.05);
      const threshold = Math.max(5, ratio);
      if (diff < threshold) continue;
      count++;
      if (samples.length < 5) samples.push(`video:${id} stored:${stored} actual:${actual} diff:${diff} threshold:${threshold} [${ratio >= 5 ? `ratio(${ratio})` : "abs(5)"}]`);
    }
    return { rows: [videos.length, groups.length], count, samples };
  }
  if (scenarioId === NOTIFICATION_FAILED_VOLUME_SCENARIO_ID) {
    const counts = db.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'failed'").all();
    const rows = db.prepare("SELECT id, type FROM notification_outbox WHERE status = 'failed' ORDER BY created_at DESC LIMIT 10").all();
    return { rows: [counts.length, rows.length], count: counts[0].n,
      samples: rows.slice(0, 5).map(row => `${row.id} (${row.type})`) };
  }
  if (scenarioId === RESERVATION_GROUP_USER_MIX_SCENARIO_ID) {
    const rows = db.prepare(`SELECT reservation_group_id FROM slots
      WHERE reservation_group_id IS NOT NULL GROUP BY reservation_group_id
      HAVING COUNT(DISTINCT reserved_by_user_id) > 1 OR COUNT(DISTINCT x_user_id) > 1`).all();
    return { rows: [rows.length], count: rows.length,
      samples: rows.slice(0, 5).map(row => row.reservation_group_id) };
  }
  throw new Error("unknown combined health fixture");
}

test("MIG-0639: boundary fixture SQL executes on the migrated D1 schema and seeds exact row counts", async () => {
  const db = await migratedDb();
  try {
    run(db, SEED("t"));
    // Exercise combined preflight fixtures on the migrated shared seed before
    // other scenarios populate the tables. Independent SQLite row counts,
    // not execution of the unmounted #505 routes or CPU acceptance.
    const like = buildAdminLikeCountDriftScenario();
    const notification = buildAdminNotificationFailedVolumeScenario();
    const group = buildAdminReservationGroupUserMixScenario();
    const controls = [
      [like, "expectedDriftCount", [7, 14, 0, 7], (spec, expected) => {
        const rows = db.prepare(`SELECT v.app_like_count AS stored,
          (SELECT COUNT(*) FROM video_interactions i
            WHERE i.video_id = v.id AND i.interaction_type = 'like') AS actual
          FROM videos v WHERE v.id LIKE 'bench-mig0626-u06-%'`).all();
        const drift = rows.filter(({ stored, actual }) =>
          stored >= 1 && Math.abs(stored - actual) >= Math.max(5, Math.ceil(actual * 0.05)));
        assert.equal(rows.length, 11 + spec.fixtureReceipt.healthyVideos + spec.fixtureReceipt.extraDriftVideos);
        assert.equal(drift.length, expected);
        assert.equal(count(db, "SELECT COUNT(*) AS n FROM video_interactions_auth WHERE video_id LIKE 'bench-mig0626-u06-%' AND interaction_type = 'like'"), 6);
        if (expected === 0) {
          assert.ok(rows.every(({ stored, actual }) => stored === actual));
          assert.ok(rows.some(({ stored }) => stored > 0), "zero drift is not an empty video population");
        }
      }],
      [notification, "expectedFailedCount", [19, 500, 0, 19], (_spec, expected) => {
        assert.equal(count(db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE id LIKE 'bench-u06-failed-volume-%' AND status = 'failed'"), expected);
        assert.equal(count(db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE status = 'failed'"), expected,
          "a capped CURRENT sample vector alone cannot detect unrelated failed notifications");
        assert.equal(count(db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE id LIKE 'bench-u06-failed-volume-%' AND status = 'sent'"), 5);
      }],
      [group, "expectedMixedGroupCount", [19, 500, 0, 19], (_spec, expected) => {
        assert.equal(count(db, "SELECT COUNT(*) AS n FROM slots WHERE id LIKE 'bench-u06-mixed-group-%'"), expected * 2);
        assert.equal(count(db, `SELECT COUNT(*) AS n FROM (
          SELECT reservation_group_id FROM slots WHERE id LIKE 'bench-u06-mixed-group-%'
            AND reservation_group_id IS NOT NULL GROUP BY reservation_group_id
          HAVING COUNT(DISTINCT reserved_by_user_id) > 1 OR COUNT(DISTINCT x_user_id) > 1
        )`), expected);
      }],
    ];
    const unrelatedVideo = db.prepare("SELECT app_like_count FROM videos WHERE id = 'bench-vid'").get();
    assert.ok(unrelatedVideo, "unrelated video fixture exists before setup");
    for (const [scenario, field, counts, verify] of controls) {
      const specs = [scenario.kinds.normal(), scenario.kinds.limit(),
        scenario.diagnosticControls.zero(), scenario.kinds.normal()];
      for (const [i, spec] of specs.entries()) {
        run(db, spec.setup);
        assert.equal(spec.fixtureReceipt[field], counts[i]);
        verify(spec, counts[i]);
        const diagnostic = currentCombinedFixtureDiagnosticReceipt(db, scenario.id);
        const expected = spec.expectLikeCountDrift ?? spec.expectNotificationFailedVolume ?? spec.expectReservationGroupUserMix;
        const label = scenario.id + "/" + spec.fixtureReceipt.kind;
        assert.equal(diagnostic.count, counts[i], label + " fixture-only diagnostic count");
        assert.deepEqual(diagnostic.samples, expected.samples, label + " fixture-only CURRENT sample order/content");
        // The session prefix is the separately expected route count, not an
        // observed auth request. Only the diagnostic SELECTs above are native.
        const rows = [1, ...diagnostic.rows];
        assert.equal(currentCombinedHealthReceiptMismatch(scenario.id, spec.fixtureReceipt.kind, {
          d1: rows.length, d1PerQueryRows: rows, d1RowsReturned: rows.reduce((sum, n) => sum + n, 0),
        }), false, scenario.id + "/" + spec.fixtureReceipt.kind + " fixture-only diagnostic row counts");
        assert.deepEqual(db.prepare("SELECT app_like_count FROM videos WHERE id = 'bench-vid'").get(), unrelatedVideo);
        assert.equal(count(db, "SELECT COUNT(*) AS n FROM slots WHERE id = 'bench-slot'"), 1);
      }
    }
    assert.throws(() => currentCombinedFixtureDiagnosticReceipt(db, "unknown"), /unknown combined health fixture/);

    const scenarios = Object.fromEntries(buildScenarios({ adminToken: "t" }).map((x) => [x.id, x]));
    for (const id of ["RH-020", "RH-021", "RH-022"]) run(db, scenarios[id].kinds.limit(0, "sqlite").setup);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM slots WHERE event_id = ?", "live-slots-sqlite-0"), 6000);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM slots WHERE event_id = ?", "live-summary-sqlite-0"), 6000);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM videos WHERE id LIKE 'live-submissions-sqlite-0-v-%'"), 50);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM video_events WHERE event_id = ?", "live-submissions-sqlite-0"), 50);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM videos WHERE id LIKE 'live-submissions-sqlite-0-v-%' AND visibility_status = 'public'"), 50);
    // spreadsheet max page / export fixtures
    run(db, scenarios["RH-007"].kinds.limit(0, "x").setup);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM events WHERE id LIKE 'sp-%'"), 120);
    run(db, scenarios["RH-007"].kinds.limit(1, "y").setup);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM events WHERE id LIKE 'sp-%'"), 120, "spreadsheet rows are idempotent (no table growth per sample)");
  } finally {
    db.close();
  }
});

test("MIG-0639: shared fixtures and per-sample setup rows insert on the migrated schema", async () => {
  const db = await migratedDb();
  try {
    run(db, SEED("t"));
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM audit_logs WHERE id = 'bench-audit' AND length(before_json) > 24000"), 1, "audit payload is two chunks");
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM \"user\" WHERE id = 'bench-admin' AND active_x_user_id = 'bench-x'"), 1);
    const scenarios = Object.fromEntries(buildScenarios({ adminToken: "t" }).map((x) => [x.id, x]));
    for (const id of ["SA-036", "SA-014", "SA-019"]) run(db, scenarios[id].kinds.normal(3, "z").setup);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM event_templates WHERE id = 'tpl-z-3'"), 1);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM video_chapters WHERE id = 'ch-z-3'"), 1);
  } finally {
    db.close();
  }
});

test("MIG-0639 SA-045..055 and SA-100..101: each local write fixture executes on migrated D1 schema", async () => {
  const db = await migratedDb();
  try {
    run(db, SEED("t"));
    const scenarios = new Map(buildScenarios({ adminToken: "t" }).map((sc) => [sc.id, sc]));
    const fixtureIds = ["SA-045", "SA-046", "SA-047", "SA-048", "SA-052", "SA-053", "SA-054", "SA-055", "SA-100", "SA-101"];
    for (const id of fixtureIds) {
      const spec = scenarios.get(id).kinds.normal(2, "sqlite");
      assert.ok(spec.setup?.length, id + " must have a local seed");
      assert.doesNotThrow(() => run(db, spec.setup), id + " fixture must match migrated schema");
    }
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM notification_outbox WHERE id='bench-notif-sqlite-2'"), 1);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM terms_versions WHERE id='bench-terms-sqlite-2'"), 1);
    assert.equal(count(db, "SELECT COUNT(*) AS n FROM x_identity_requests WHERE id='bench-xreq-sqlite-2'"), 1);
  } finally {
    db.close();
  }
});

test("MIG-0639: new write scenarios return their declared normal status on local Hono + migrated D1", async () => {
  const scenarios = new Map(buildScenarios({ adminToken: "t" }).map((sc) => [sc.id, sc]));
  const ids = ["SA-045", "SA-046", "SA-047", "SA-048", "SA-049", "SA-051", "SA-052", "SA-053", "SA-054", "SA-055", "SA-099", "SA-100", "SA-101"];
  const failures = [];
  for (const id of ids) {
    const target = await createInprocTarget({ adminToken: "t" });
    try {
      const spec = scenarios.get(id).kinds.normal(7, "smoke" + id);
      if (spec.setup) await target.exec(spec.setup);
      const result = await target.run(spec);
      if (!spec.expect.includes(result.status)) failures.push(id + ": expected " + spec.expect.join("/") + " but got " + result.status);
    } catch (error) {
      failures.push(id + ": " + (error instanceof Error ? error.message : String(error)));
    } finally {
      await target.close();
    }
  }
  assert.deepEqual(failures, [], "all mounted write benchmarks must follow actual route behavior");
});

test("MIG-0639: all 13 new write routes reject invalid inputs with their declared local Hono statuses", async () => {
  const scenarios = new Map(buildScenarios({ adminToken: "t" }).map((sc) => [sc.id, sc]));
  const ids = ["SA-045", "SA-046", "SA-047", "SA-048", "SA-049", "SA-051", "SA-052", "SA-053", "SA-054", "SA-055", "SA-099", "SA-100", "SA-101"];
  const failures = [];
  for (const id of ids) {
    const target = await createInprocTarget({ adminToken: "t" });
    try {
      const spec = scenarios.get(id).kinds.invalid(8, "bad" + id);
      assert.equal(spec.setup, undefined, id + " invalid request must not seed a legitimate target");
      const result = await target.run(spec);
      if (!spec.expect.includes(result.status)) failures.push(id + ": expected " + spec.expect.join("/") + ", got " + result.status);
    } catch (error) {
      failures.push(id + ": " + (error instanceof Error ? error.message : String(error)));
    } finally {
      await target.close();
    }
  }
  assert.deepEqual(failures, [], "every invalid write scenario must exercise a real Hono rejection outcome");
});

test("MIG-0639: 13 newly mounted write routes respect declared limit-case responses", async () => {
  const scenarios = new Map(buildScenarios({ adminToken: "t" }).map((sc) => [sc.id, sc]));
  const ids = ["SA-045", "SA-046", "SA-047", "SA-048", "SA-049", "SA-051", "SA-052", "SA-053", "SA-054", "SA-055", "SA-099", "SA-100", "SA-101"];
  const failures = [];
  for (const id of ids) {
    const target = await createInprocTarget({ adminToken: "t" });
    try {
      const spec = scenarios.get(id).kinds.limit(9, "limit" + id);
      if (spec.setup) await target.exec(spec.setup);
      const result = await target.run(spec);
      if (!spec.expect.includes(result.status)) failures.push(id + ": expected " + spec.expect.join("/") + ", got " + result.status);
    } catch (error) {
      failures.push(id + ": " + (error instanceof Error ? error.message : String(error)));
    } finally {
      await target.close();
    }
  }
  assert.deepEqual(failures, [], "limit-case CPU probes must actually exercise accepted bounded inputs");
});


// These smoke tests exercise actual local Hono handlers on the migrated D1
// database, rather than treating 401/403 guard-only responses as CPU evidence.
test("MIG-0639: all 12 MIG-0654/MIG-0643 write routes execute normal and boundary probes", async () => {
  const scenarios=new Map(buildScenarios({adminToken:"t"}).map(s=>[s.id,s]));
  const ids=["SA-034","SA-032","SA-031-CREATE","SA-031-UPDATE","SA-033","SA-069","SA-070","SA-073","SA-071","SA-072","SA-050","SA-106"];
  const failures=[];
  for(const id of ids) for(const kind of ["normal","limit","invalid"]) {
    const target=await createInprocTarget({adminToken:"t"});
    try {
      const spec=scenarios.get(id).kinds[kind](7,"smoke"+id);
      if(spec.setup) await target.exec(spec.setup);
      const r=await target.run(spec);
      if(!spec.expect.includes(r.status)) failures.push(id+"/"+kind+": expected "+spec.expect.join("/")+" got "+r.status);
    } catch(e) { failures.push(id+"/"+kind+": "+String(e)); }
    finally { await target.close(); }
  }
  assert.deepEqual(failures,[]);
});

test("MIG-0639 / PR #457: mounted RH-013 has one bounded named scenario, never a duplicate pending entry", async () => {
  const scenarios = buildScenarios({ adminToken: "t" });
  const rh13 = scenarios.filter((x) => x.id === "RH-013");
  assert.equal(rh13.length, 1, "exactly one mounted RH-013 scenario");
  assert.equal(rh13[0].pending, undefined);
  assert.equal(scenarios.at(-1).id, "BASELINE");
  assert.match(rh13[0].kinds.limit(0, "test").path, /format=legacy&update=scheduled&refresh=1440/, "the mounted upper-bound probe is a scheduled legacy export");
  assert.match(rh13[0].kinds.normal(0, "test").path, /format=v5&update=scheduled&refresh=15/);
  // RH-013 intentionally seeds its 50,000 member rows once per process. Earlier tests
  // may consume that one-time setup; assert its source contract, not a stale setup array.
  const source = fs.readFileSync(fileURLToPath(new URL("./benchmark-api-cpu.mjs", import.meta.url)), "utf8");
  assert.match(source, /const RH013_VIDEOS = 500;/);
  assert.match(source, /const RH013_MEMBERS_PER_VIDEO = 100;/);
  assert.match(source, /params: \[RH013_VIDEOS - 1, RH013_EVENT_ID\]/);
  assert.match(source, /params: \[Math\.max\(RH013_VIDEOS, RH013_MEMBERS_PER_VIDEO\) - 1, RH013_VIDEOS, RH013_MEMBERS_PER_VIDEO\]/);
  assert.equal(buildPendingScenarios().length, 0);
  assert.equal(buildScenarios({ adminToken: "t" }, { includePending: true }).filter((x) => x.id === "RH-013").length, 1);
  assert.equal(parseArgs(["--include-pending"]).includePending, true);
  assert.equal(parseArgs([]).includePending, false);
  const { app } = await import("../apps/api/src/app.ts");
  assert.equal(app.routes.some((r) => r.method === "GET" && r.path === "/api/event-endpoints/:id"), true,
    "RH-013 must remain mounted before its CPU scenario is eligible");
});

test("MIG-0639: repeated X-ID and terms write scenarios stay isolated on one shared migrated DB", async () => {
  const scenarios = new Map(buildScenarios({ adminToken: "t" }).map((s) => [s.id, s]));
  const target = await createInprocTarget({ adminToken: "t" });
  const failures = [];
  try {
    // Run >5 samples per kind (past X_ID_PENDING_REQUEST_LIMIT=5) in one shared target
    // and ensure SA-053/SA-054 never poison subsequent writes with 403 tos_reaccept_required.
    for (const id of ["SA-099", "SA-100", "SA-101", "SA-052", "SA-053", "SA-054", "SA-055", "SA-048"]) {
      const sc = scenarios.get(id);
      for (const kind of ["normal", "limit", "invalid"]) {
        for (let i = 0; i < 6; i += 1) {
          const spec = sc.kinds[kind](i, `multi-${id}-${kind}`);
          if (spec.setup) await target.exec(spec.setup);
          const r = await target.run(spec);
          if (!spec.expect.includes(r.status)) {
            failures.push(`${id}/${kind}#${i}: expected ${spec.expect.join("/")} got ${r.status}`);
          }
        }
      }
    }
    // Re-running SA-053 after SA-054 simulates the rotated cold-round order.
    const coldTerms = scenarios.get("SA-053").kinds.normal(0, "cold-after-054");
    await target.exec(coldTerms.setup);
    const coldRes = await target.run(coldTerms);
    if (!coldTerms.expect.includes(coldRes.status)) {
      failures.push(`SA-053/cold-after-054: expected ${coldTerms.expect.join("/")} got ${coldRes.status}`);
    }
  } finally {
    await target.close();
  }
  assert.deepEqual(failures, []);
});


test("MIG-0639: typed replay identity distinguishes SQL, bind types, methods, batch order and R2 bytes/options", () => {
  const identity = replayIdentity;
  assert.equal(identity(["d1.first", "SELECT ?", [1], []]), identity(["d1.first", "SELECT ?", [1], []]));
  assert.notEqual(identity(["d1.first", "SELECT ?", [1], []]), identity(["d1.first", "SELECT ?", ["1"], []]));
  assert.notEqual(identity(["d1.first", "SELECT ?", [1], []]), identity(["d1.all", "SELECT ?", [1], []]));
  assert.notEqual(identity(["d1.first", "SELECT 1", [], []]), identity(["d1.first", "SELECT 2", [], []]));
  assert.notEqual(identity(["d1.batch", [["SELECT 1", [1]], ["SELECT 2", [2]]]]),
    identity(["d1.batch", [["SELECT 2", [2]], ["SELECT 1", [1]]]]));
  assert.notEqual(identity(["r2.get", "expected", [{ type: "json" }]]),
    identity(["r2.get", "actual", [{ type: "json" }]]));
  assert.notEqual(identity(["r2.get", "expected", [{ type: "json" }]]),
    identity(["r2.get", "expected", [{ type: "text" }]]));
  assert.notEqual(identity(["r2.put", "asset", new Uint8Array([1, 2]), []]),
    identity(["r2.put", "asset", new Uint8Array([1, 3]), []]));
  assert.notEqual(identity([null]), identity([undefined]));
  assert.notEqual(identity([-0]), identity([0]));
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => identity(cyclic), /cyclic/);
  const accessor = Object.defineProperty({}, "value", { enumerable: true, get() { throw new Error("must not execute"); } });
  assert.throws(() => identity(accessor), /accessor/);
  assert.throws(() => identity(Number.NaN), /unsupported/);
  assert.throws(() => identity("x".repeat(262145)), /too large/);
});

test("MIG-0639: replay input scope calls native RNG and clock and restores them after success and caught errors", async () => {
  const uuidDescriptor = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
  const nowDescriptor = Object.getOwnPropertyDescriptor(Date, "now");
  const nativeUUID = crypto.randomUUID, nativeNow = Date.now, nativeDate = Date, nativePerf = performance.now;
  let uuidCalls = 0, nowCalls = 0, throwUUID = false, failures = 0;
  const recorded = [], replayNative = [];
  const spyUUID = function (...args) {
    uuidCalls += 1;
    const value = Reflect.apply(nativeUUID, this, args);
    if (throwUUID) throw new Error("native RNG failure");
    return value;
  };
  const spyNow = function (...args) { nowCalls += 1; return Reflect.apply(nativeNow, this, args); };
  Object.defineProperty(crypto, "randomUUID", { configurable: true, writable: true, value: spyUUID });
  Object.defineProperty(Date, "now", { ...nowDescriptor, value: spyNow });
  try {
    const scope = createReplayInputScope();
    const capture = (kind, args, value) => { recorded.push({ kind, args, value }); return value; };
    const first = await scope.run(capture, () => { failures += 1; }, async () => [crypto.randomUUID(), Date.now(), crypto.randomUUID()]);
    let at = 0;
    const second = await scope.run((kind, args, value) => {
      replayNative.push(value);
      const entry = recorded[at++];
      assert.equal(kind, entry.kind);
      assert.deepEqual(args, entry.args);
      return entry.value;
    }, () => { failures += 1; }, async () => [crypto.randomUUID(), Date.now(), crypto.randomUUID()]);
    assert.deepEqual(second, first);
    assert.notEqual(replayNative[0], first[0], "replay still generated a fresh native UUID before returning the recorded input");
    assert.notEqual(replayNative[2], first[2]);
    assert.equal(uuidCalls, 4);
    assert.equal(nowCalls, 2);
    assert.equal(failures, 0);
    assert.equal(crypto.randomUUID, spyUUID);
    assert.equal(Date.now, spyNow);
    assert.equal(Date, nativeDate);
    assert.equal(performance.now, nativePerf);
    throwUUID = true;
    await scope.run(capture, () => { failures += 1; }, async () => {
      try { crypto.randomUUID(); } catch {}
    });
    assert.equal(failures, 1, "a native error caught by the app must invalidate its trace");
    assert.equal(uuidCalls, 5);
    assert.equal(crypto.randomUUID, spyUUID);
    assert.equal(Date.now, spyNow);
    await assert.rejects(scope.run(capture, () => { failures += 1; }, async () => {
      throw new Error("request failure");
    }), /request failure/);
    assert.equal(crypto.randomUUID, spyUUID);
    assert.equal(Date.now, spyNow);
    const defineProperty = Object.defineProperty;
    Object.defineProperty = function (object, key, descriptor) {
      if (object === Date && key === "now" && descriptor.value !== spyNow) throw new Error("clock hook installation failure");
      return defineProperty(object, key, descriptor);
    };
    try {
      await assert.rejects(scope.run(capture, () => { failures += 1; }, async () => {
        assert.fail("request must not run after partial installation");
      }), /clock hook installation failure/);
    } finally { Object.defineProperty = defineProperty; }
    assert.equal(crypto.randomUUID, spyUUID, "partial installation restores the already installed UUID method");
    assert.equal(Date.now, spyNow);
  } finally {
    if (uuidDescriptor) Object.defineProperty(crypto, "randomUUID", uuidDescriptor);
    else delete crypto.randomUUID;
    Object.defineProperty(Date, "now", nowDescriptor);
  }
});

test("MIG-0804: opt-in replay clock captures native Date construction and restores host on every exit", async () => {
  const native = globalThis.Date;
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Date");
  const now = native.now;
  const uuid = crypto.randomUUID;
  const scope = createReplayInputScope();
  const captured = [];
  let failures = 0;
  const fail = () => { failures++; };
  const capture = (kind, args, value) => {
    captured.push({kind,args,value});
    return value;
  };
  const action = async () => {
    const ctor = globalThis.Date;
    const a = new ctor();
    assert.ok(a instanceof native && a instanceof ctor);
    assert.equal(Object.getPrototypeOf(a),native.prototype);
    assert.equal(ctor.parse("2030-01-01"),native.parse("2030-01-01"));
    assert.equal(ctor.UTC(2030,0,1),native.UTC(2030,0,1));
    assert.equal(new ctor(123).getTime(),123);
    assert.equal(new ctor("2030-01-01T00:00:00Z").getTime(),native.parse("2030-01-01T00:00:00Z"));
    class Child extends ctor {}
    const child = new Child();
    assert.ok(child instanceof Child && child instanceof native);
    return [a.getTime(),child.getTime(),ctor("ignored"),ctor.now()];
  };
  const first = await scope.run(capture,fail,action,true);
  assert.deepEqual(captured.map(x=>x.kind),["input.Date.construct","input.Date.construct","input.Date.call","input.Date.now"]);
  assert.deepEqual(captured.map(x=>x.args),[[],[],["ignored"],[]]);
  assert.deepEqual(first,captured.map(x=>x.value));
  assert.equal(globalThis.Date,native);
  assert.equal(native.now,now);
  assert.equal(crypto.randomUUID,uuid);
  const fixed = [Date.UTC(2020,0,1),Date.UTC(2020,0,2),new native(Date.UTC(2020,0,3)).toString(),Date.UTC(2020,0,4)];
  let at = 0;
  const replayed = await scope.run((kind,args,actual)=>{
    const entry = captured[at];
    assert.equal(kind,entry.kind);
    assert.deepEqual(args,entry.args);
    assert.ok(kind==="input.Date.call"?typeof actual==="string":Number.isSafeInteger(actual));
    return fixed[at++];
  },fail,action,true);
  assert.equal(at,4);
  assert.deepEqual(replayed,fixed);
  assert.equal(globalThis.Date,native);
  assert.equal(native.now,now);
  assert.equal(crypto.randomUUID,uuid);
  assert.equal(failures,0);
  // Default scope and native-counting paths never install the Date proxy.
  let defaultCalls=0;
  await scope.run(()=>{defaultCalls++; return 123;},fail,async()=>{
    assert.equal(globalThis.Date,native);
    new globalThis.Date();
    globalThis.Date();
    assert.equal(globalThis.Date.now(),123);
  });
  assert.equal(defaultCalls,1);
  await scope.run(null,fail,async()=>{
    assert.equal(globalThis.Date,native);
    assert.equal(native.now,now);
  },true);
  // Invalid recorded dates, including one caught inside Auth.js, poison evidence.
  for (const value of [NaN,-1,8_640_000_000_000_001,"123"]) {
    const before=failures;
    await scope.run(()=>value,fail,async()=>{
      assert.throws(()=>new globalThis.Date(),/invalid replay input value/);
    },true);
    assert.equal(failures,before+1);
    assert.equal(globalThis.Date,native);
    assert.equal(native.now,now);
  }
  const before=failures;
  await scope.run(()=>"",fail,async()=>{
    assert.throws(()=>globalThis.Date(),/invalid replay input value/);
  },true);
  assert.equal(failures,before+1);
  await assert.rejects(()=>scope.run(capture,fail,async()=>{throw Error("clock dispatch failed");},true),/clock dispatch failed/);
  assert.equal(globalThis.Date,native);
  assert.equal(native.now,now);
  assert.equal(crypto.randomUUID,uuid);
  const defineProperty=Object.defineProperty;
  Object.defineProperty=function(object,key,descriptor){
    if(object===globalThis && key==="Date" && descriptor.value!==native) throw Error("Date proxy install failed");
    return defineProperty(object,key,descriptor);
  };
  try {
    await assert.rejects(()=>scope.run(capture,fail,async()=>assert.fail("dispatch after partial install"),true),/Date proxy install failed/);
  } finally { Object.defineProperty=defineProperty; }
  assert.equal(globalThis.Date,native);
  assert.equal(native.now,now);
  assert.equal(crypto.randomUUID,uuid);
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis,"Date"),originalDescriptor);
  scope.assertIdle();
});

test("MIG-0639: escaped UUID and Date.now hooks cannot consume a retired request trace", async () => {
  const nativeDate = globalThis.Date;
  const originalUUID = crypto.randomUUID;
  const originalNow = nativeDate.now;
  const uuidDescriptor = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
  const nowDescriptor = Object.getOwnPropertyDescriptor(nativeDate, "now");
  const dateDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Date");
  let nativeCalls = 0;
  const spyUUID = function (...args) {
    nativeCalls++;
    return Reflect.apply(originalUUID, this, args);
  };
  const spyNow = function (...args) {
    nativeCalls++;
    return Reflect.apply(originalNow, this, args);
  };
  try {
    Object.defineProperty(crypto, "randomUUID", { configurable: true, writable: true, value: spyUUID });
    Object.defineProperty(nativeDate, "now", { ...nowDescriptor, value: spyNow });
    for (const operation of ["uuid", "now"]) {
      for (const captureDate of [false, true]) {
        const scope = createReplayInputScope();
        const old = [], current = [];
        let retiredInvalid = false, currentInvalid = false, nativeInvalid = false, escaped;
        const hook = () => operation === "uuid" ? crypto.randomUUID : globalThis.Date.now;
        const invoke = fn => Reflect.apply(fn, operation === "uuid" ? crypto : globalThis.Date, []);
        const first = operation === "uuid" ? "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" : 111;
        const second = operation === "uuid" ? "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" : 222;
        const kindExpected = operation === "uuid" ? "input.randomUUID" : "input.Date.now";
        const startingCalls = nativeCalls;
        await scope.run((kind,args,actual) => { old.push({kind,args,actual}); return first; },
          () => { retiredInvalid = true; }, async () => {
            escaped = hook();
            assert.equal(invoke(escaped), first);
          }, captureDate);
        assert.equal(old.length, 1);
        assert.equal(old[0].kind, kindExpected);
        assert.equal(nativeCalls, startingCalls + 1, "valid hook still calls native");
        assert.throws(() => invoke(escaped), /expired replay input scope/);
        assert.equal(nativeCalls, startingCalls + 1);
        await scope.run((kind,args,actual) => { current.push({kind,args,actual}); return second; },
          () => { currentInvalid = true; }, async () => {
            assert.throws(() => invoke(escaped), /expired replay input scope/);
            assert.equal(nativeCalls, startingCalls + 1);
            assert.equal(invoke(hook()), second);
          }, captureDate);
        assert.equal(currentInvalid, true, "caught stale use invalidates current evidence");
        assert.equal(current.length, 1);
        assert.equal(current[0].kind, kindExpected);
        assert.equal(nativeCalls, startingCalls + 2);
        await assert.rejects(() => scope.run(null, () => { nativeInvalid = true; }, async () => {
          assert.throws(() => invoke(escaped), /expired replay input scope/);
        }), /concurrent replay input scope/);
        assert.equal(nativeInvalid, true);
        assert.equal(nativeCalls, startingCalls + 2, "expired hooks never call native");
        assert.equal(retiredInvalid, false, "retired receipt is not mutated");
        assert.equal(old.length, 1);
        assert.equal(globalThis.Date, nativeDate);
        assert.equal(nativeDate.now, spyNow);
        assert.equal(crypto.randomUUID, spyUUID);
        assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, "Date"), dateDescriptor);
        scope.assertIdle();
      }
    }
  } finally {
    Object.defineProperty(nativeDate, "now", nowDescriptor);
    if (uuidDescriptor) Object.defineProperty(crypto, "randomUUID", uuidDescriptor);
    else Reflect.deleteProperty(crypto, "randomUUID");
  }
  assert.equal(crypto.randomUUID, originalUUID);
  assert.equal(nativeDate.now, originalNow);
});

test("MIG-0804: escaped opt-in Date hooks cannot consume a retired request trace", async () => {
  const native=globalThis.Date, now=native.now, uuid=crypto.randomUUID;
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,"Date");
  for(const operation of ["construct","call"]){
    const scope=createReplayInputScope();
    const old=[],current=[];
    let retiredInvalid=0, currentInvalid=0, escaped;
    const invoke=ctor=>operation==="construct"?new ctor().getTime():ctor();
    const first=operation==="construct"?111:new native(111).toString();
    const second=operation==="construct"?222:new native(222).toString();
    await scope.run((kind,args,actual)=>{old.push({kind,args,actual});return first;},
      ()=>retiredInvalid++,async()=>{
        escaped=globalThis.Date;
        assert.equal(invoke(escaped),first);
      },true);
    assert.equal(old.length,1);
    assert.equal(globalThis.Date,native);
    await scope.run((kind,args,actual)=>{current.push({kind,args,actual});return second;},
      ()=>currentInvalid++,async()=>{
        assert.throws(()=>invoke(escaped),/expired Date replay input scope/);
        assert.equal(invoke(globalThis.Date),second);
      },true);
    assert.equal(old.length,1,"no previous trace visit");
    assert.equal(current.length,1,"only current Date is visited");
    assert.equal(currentInvalid,1,"caught stale use invalidates current evidence");
    assert.equal(retiredInvalid,0,"do not mutate a retired receipt");
    assert.throws(()=>invoke(escaped),/expired Date replay input scope/);
    assert.equal(old.length,1);
    assert.equal(retiredInvalid,0);
    assert.equal(new escaped(123).getTime(),123,"explicit deterministic constructor remains native");
    assert.equal(globalThis.Date,native);
    assert.equal(native.now,now);
    assert.equal(crypto.randomUUID,uuid);
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis,"Date"),descriptor);
    scope.assertIdle();
    let nativeInvalid=false;
    await assert.rejects(()=>scope.run(null,()=>{nativeInvalid=true;},async()=>{
      assert.throws(()=>invoke(escaped),/expired Date replay input scope/);
    }),/concurrent replay input scope/);
    assert.equal(nativeInvalid,true);
    assert.equal(old.length,1);
    scope.assertIdle();
  }
});

test("MIG-0804: generated Auth.js diagnostic worker replays Date-dependent SQL binds in warm and first-request paths", async () => {
  const nativeDate=globalThis.Date, nativeNow=nativeDate.now, nativeUUID=crypto.randomUUID;
  const originalFetch=globalThis.fetch;
  const originalIdentity=globalThis.__flamenodeBenchIdentity;
  const sql="UPDATE session SET expires = ? WHERE sessionToken = ?";
  const at=nativeDate.UTC(2030,0,1);
  const script=[
    {identity:replayIdentity(["input.Date.construct",[]]),result:at},
    {identity:replayIdentity(["input.Date.now",[]]),result:at+1},
    {identity:replayIdentity(["d1.run",sql,[at+1,"fixture"],[]]),result:{results:[]}},
  ];
  const probe=async(req,bindings)=>{
    const expiry=new globalThis.Date().getTime();
    const now=globalThis.Date.now();
    await bindings.DB.prepare("UPDATE session SET expires = ? WHERE sessionToken = ?").bind(now,"fixture").run();
    return Response.json({expiry,now});
  };
  try {
    for (const mode of ["warm","cold"]) {
      delete globalThis.__flamenodeBenchIdentity;
      const src=workerSource("auth-clock-"+mode,mode==="cold"?script:null,{authJsSession:true}).replace(/^import .*;$/gm,"");
      const stubs="const app={fetch:()=>{throw Error('unexpected app dispatch')}}; const sessionMiddleware=()=>async()=>{}; "+
        "const createUnmountedAuthRoutes=input=>({fetch:req=>("+probe.toString()+")(req,{DB:input.d1})});";
      const worker=(await import("data:text/javascript,"+encodeURIComponent(stubs+src))).default;
      if(mode==="warm"){
        const reg=await worker.fetch(new Request("http://bench.local/__bench/script",{method:"POST",body:JSON.stringify({id:mode,script})}),{},{});
        assert.equal(reg.status,200);
      }
      const res=await worker.fetch(new Request("http://bench.local/__bench/authjs/session",{headers:{"x-bench-script":mode}}),{},{});
      assert.equal(res.status,200);
      assert.deepEqual(await res.json(),{expiry:at,now:at+1});
      assert.equal(res.headers.get("x-bench-request"),mode==="cold"?"1":"2");
      assert.equal(res.headers.get("x-bench-replay-complete"),"1");
      assert.equal(replayEvidenceMismatch({d1:1,d1RowsReturned:0,d1PerQueryRows:[0]},res.headers),false);
      assert.equal(globalThis.Date,nativeDate);
      assert.equal(nativeDate.now,nativeNow);
      assert.equal(crypto.randomUUID,nativeUUID);
    }
  } finally {
    globalThis.fetch=originalFetch;
    if(originalIdentity===undefined)delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity=originalIdentity;
  }
});

test("MIG-0639: real recorded RNG and clock inputs preserve strict SQL order in warm and cold replay", async () => {
  const { app } = await import("../apps/api/src/app.ts");
  const originalAppFetch = app.fetch, originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  const nativeUUID = crypto.randomUUID, nativeNow = Date.now;
  const target = await createInprocTarget({ adminToken: "input-transcript" });
  const probe = async (request, env) => {
    const id = crypto.randomUUID(), now = Date.now();
    const first = await env.DB.prepare("SELECT ? AS id, ? AS now").bind(id, now).first();
    const later = Date.now(), other = crypto.randomUUID();
    const batch = await env.DB.batch([env.DB.prepare("SELECT ? AS other").bind(other), env.DB.prepare("SELECT ? AS later").bind(later)]);
    return Response.json({ first, batch });
  };
  let observed;
  app.fetch = async (...args) => {
    const response = await probe(...args);
    observed = await response.clone().json();
    return response;
  };
  try {
    const spec = { method: "GET", path: "/inputs" };
    const recorded = await target.recordForReplay(spec);
    const expected = observed;
    assert.equal(recorded.status, 200);
    assert.equal(recorded.d1, 3);
    assert.equal(recorded.script.length, 6, "four native inputs plus two D1 calls share one ordered transcript");
    assert.equal(recorded.script[0].identity, replayIdentity(["input.randomUUID", []]));
    assert.equal(recorded.script[1].identity, replayIdentity(["input.Date.now", []]));
    assert.equal(recorded.script[2].identity, replayIdentity(["d1.first", "SELECT ? AS id, ? AS now", [expected.first.id, expected.first.now], []]));
    for (const mode of ["warm", "cold"]) {
      const worker = await loadReplayWorker(`inputs-${mode}`, mode === "cold" ? recorded.script : null,
        `return (${probe.toString()})(request, env);`);
      if (mode === "warm") {
        const registration = await worker.fetch(new Request("http://bench.local/__bench/script", {
          method: "POST", body: JSON.stringify({ id: mode, script: recorded.script }),
        }), {}, {});
        assert.equal(registration.status, 200);
      }
      const response = await worker.fetch(new Request("http://bench.local/inputs", { headers: { "x-bench-script": mode } }), {}, {});
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), expected);
      assert.equal(replayEvidenceMismatch(recorded, response.headers), false);
      assert.equal(crypto.randomUUID, nativeUUID);
      assert.equal(Date.now, nativeNow);
    }
    const fresh = await target.recordForReplay(spec);
    assert.notEqual(fresh.script[0].result, recorded.script[0].result, "later recordings generate their own inputs, never a fixed UUID");
  } finally {
    app.fetch = originalAppFetch;
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
    await target.close();
  }
});

test("MIG-0639: result snapshots preserve D1 column order, BLOBs, data keys and full large fixtures", () => {
  const row = Object.create(null);
  row.z = 2;
  row.a = 1;
  row.blob = new Uint8Array([0, 1, 255]);
  row.__proto__ = { data: true };
  const shared = { value: 7 };
  const value = {
    row, left: shared, right: shared,
    slots: Array.from({ length: 6000 }, (_, i) => ({ id: i })),
    members: Array.from({ length: 500 }, (_, i) => Array.from({ length: 100 }, (_, j) => i * 100 + j)),
  };
  const snapshot = snapshotReplayResult(value);
  assert.deepEqual(Object.keys(snapshot.row), ["z", "a", "blob", "__proto__"]);
  assert.equal(Object.getPrototypeOf(snapshot.row), Object.prototype);
  assert.equal(Object.hasOwn(snapshot.row, "__proto__"), true);
  assert.deepEqual(snapshot.row.__proto__, { data: true });
  assert.deepEqual(snapshot.row.blob, [0, 1, 255]);
  assert.notEqual(snapshot.left, snapshot.right, "shared acyclic objects are copied as JSON data");
  assert.equal(snapshot.slots.length, 6000);
  assert.equal(snapshot.slots[5999].id, 5999);
  assert.equal(snapshot.members.length, 500);
  assert.equal(snapshot.members[499].length, 100);
  assert.equal(snapshot.members[499][99], 49999);
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  row.blob[0] = 9;
  shared.value = 8;
  assert.deepEqual(snapshot.row.blob, [0, 1, 255]);
  assert.equal(snapshot.left.value, 7);
});

test("MIG-0639: result snapshots reject lossy values without calling getters or toJSON", () => {
  let accessorCalls = 0;
  const accessor = Object.defineProperty({}, "value", { enumerable: true, get() { accessorCalls += 1; return 1; } });
  const arrayAccessor = Object.defineProperty([1], "0", { enumerable: true, get() { accessorCalls += 1; return 1; } });
  const toJSON = { toJSON() { accessorCalls += 1; return {}; } };
  const cyclic = {};
  cyclic.self = cyclic;
  const invalid = [
    NaN, Infinity, -Infinity, -0, undefined, 1n, Symbol("x"), () => {},
    new Date(0), new Map(), new ArrayBuffer(1), new Int16Array([1]),
    { value: undefined }, { value: -0 }, accessor, arrayAccessor, toJSON,
    Array(2), Object.assign([1], { extra: 2 }), cyclic,
    { [Symbol("key")]: 1 }, Object.defineProperty({}, "hidden", { value: 1 }),
  ];
  for (const value of invalid) assert.throws(() => snapshotReplayResult(value), /replay result/);
  assert.equal(accessorCalls, 0);
  for (const script of [null, {}, [{}], [{ identity: "x" }], [{ identity: 1, result: null }]]) {
    assert.throws(() => snapshotReplayScript(script), /invalid replay script/);
  }
});

test("MIG-0639: real SQLite recording and warm/cold replay agree on requests, rows and normalized results", async () => {
  const { app } = await import("../apps/api/src/app.ts");
  const originalAppFetch = app.fetch;
  const originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  const target = await createInprocTarget({ adminToken: "result-codec" });
  const probe = async (request, env) => {
    env.DB.prepare("SELECT ? AS unused").bind(41).bind(42);
    env.DB.prepare("SELECT 0 AS unused");
    if (new URL(request.url).pathname === "/unused") return Response.json({ unused: true });
    const originalStatement = env.DB.prepare('SELECT ? AS z, 1 AS a, X\'0001ff\' AS blob, 7 AS "__proto__"').bind(1);
    const statement = originalStatement.bind(2);
    const first = await statement.first();
    const keys = Object.keys(first);
    const plain = Object.getPrototypeOf(first) === Object.prototype;
    const ownProto = Object.hasOwn(first, "__proto__");
    first.blob[0] = 9;
    const second = await originalStatement.first();
    const all = await statement.all();
    const run = await statement.run();
    const raw = await statement.raw();
    const unbound = await env.DB.prepare("SELECT 9 AS n").first();
    const batch = await env.DB.batch([env.DB.prepare("SELECT 9 AS n"), env.DB.prepare("SELECT ? AS n").bind(10)]);
    const slots = await env.DB.prepare("WITH RECURSIVE slots(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM slots WHERE id < 6000) SELECT id FROM slots").all();
    return Response.json({ keys, plain, ownProto, first, second, all, run, raw, unbound, batch, slots });
  };
  let nodeResult;
  app.fetch = async (...args) => {
    const response = await probe(...args);
    nodeResult = await response.clone().json();
    return response;
  };
  try {
    const unused = await target.recordForReplay({ method: "GET", path: "/unused" });
    assert.deepEqual(unused, { script: [], status: 200, d1: 0, d1RowsReturned: 0, d1PerQueryRows: [] });
    const spec = { method: "GET", path: "/probe" };
    const recorded = await target.recordForReplay(spec);
    assert.equal(recorded.d1, 9, "each execution call counts once; two submitted batch entries count twice");
    assert.equal(recorded.d1RowsReturned, 6008);
    assert.deepEqual(recorded.d1PerQueryRows, [1, 1, 1, 1, 1, 1, 1, 1, 6000]);
    assert.deepEqual(nodeResult.keys, ["z", "a", "blob", "__proto__"]);
    assert.equal(nodeResult.plain, true);
    assert.equal(nodeResult.ownProto, true);
    assert.equal(nodeResult.first.z, 2, "rebind replaces parameters without executing or mutating the original statement");
    assert.equal(nodeResult.second.z, 1, "the earlier bound statement retains its own parameters");
    assert.deepEqual(nodeResult.first.blob, [9, 1, 255]);
    assert.deepEqual(recorded.script[0].result.blob, [0, 1, 255], "app mutations cannot rewrite recorded results");
    assert.deepEqual(nodeResult.raw, [[2, 1, [0, 1, 255], 7]]);
    assert.equal(nodeResult.slots.results.length, 6000);
    const expected = nodeResult;
    const direct = await target.run(spec);
    assert.equal(direct.d1, 9);
    assert.deepEqual(nodeResult, expected, "non-recording Node calls receive the same normalized results");
    for (const mode of ["warm", "cold"]) {
      const worker = await loadReplayWorker(`results-${mode}`, mode === "cold" ? recorded.script : null,
        `return (${probe.toString()})(request, env);`);
      if (mode === "warm") {
        const registration = await worker.fetch(new Request("http://bench.local/__bench/script", {
          method: "POST", body: JSON.stringify({ id: mode, script: recorded.script }),
        }), {}, {});
        assert.equal(registration.status, 200);
      }
      const response = await worker.fetch(new Request("http://bench.local/probe", {
        headers: { "x-bench-script": mode },
      }), {}, {});
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), expected, `${mode} replay preserves the complete Node-observed value`);
      assert.equal(replayEvidenceMismatch(recorded, response.headers), false);
      assert.equal(response.headers.get("x-bench-request"), mode === "cold" ? "1" : "2");
    }
  } finally {
    app.fetch = originalAppFetch;
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
    await target.close();
  }
});

test("MIG-0639: recording latches result errors caught by the app and counts failed execution requests", async () => {
  const { app } = await import("../apps/api/src/app.ts");
  const originalAppFetch = app.fetch;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const target = await createInprocTarget({ adminToken: "result-errors" });
  let injected, caught = 0;
  app.fetch = async (request, env) => {
    try {
      if (new URL(request.url).pathname === "/batch") {
        await env.DB.batch([env.DB.prepare("SELECT missing_column"), env.DB.prepare("SELECT 1")]);
      } else {
        await env.DB.prepare(new URL(request.url).pathname === "/nonfinite" ? "SELECT 1e999 AS value" : "SELECT injected_result").first();
      }
    } catch { caught += 1; }
    return new Response("caught errors remain an HTTP 200");
  };
  try {
    await assert.rejects(target.recordForReplay({ method: "GET", path: "/nonfinite" }), /recording invalid/);
    assert.equal(caught, 1, "actual SQLite Infinity is rejected before the app can observe a changed value");
    const batch = await target.run({ method: "GET", path: "/batch" });
    assert.equal(batch.status, 200);
    assert.equal(batch.d1, 2, "both submitted batch requests count even when the first one fails");
    await assert.rejects(target.recordForReplay({ method: "GET", path: "/batch" }), /recording invalid/);
    DatabaseSync.prototype.prepare = function (sql) {
      return sql === "SELECT injected_result" ? { get: () => injected } : originalPrepare.call(this, sql);
    };
    const cyclic = {};
    cyclic.self = cyclic;
    const accessor = Object.defineProperty({}, "value", { enumerable: true, get() { throw new Error("getter must not run"); } });
    for (injected of [{ value: undefined }, { value: 1n }, { value: -0 }, new Date(0), Array(2), cyclic, accessor]) {
      const before = caught;
      await assert.rejects(target.recordForReplay({ method: "GET", path: "/injected" }), /recording invalid/);
      assert.equal(caught, before + 1);
    }
    const failed = await target.run({ method: "GET", path: "/injected" });
    assert.equal(failed.d1, 1);
  } finally {
    app.fetch = originalAppFetch;
    DatabaseSync.prototype.prepare = originalPrepare;
    await target.close();
  }
});

test("MIG-0639: simulator counts execution attempts and submitted batch entries, never prepare/bind", async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  const native = new Set();
  const prepare = (sql) => {
    const result = (value) => { if (sql === "fail") throw new Error("simulated D1 failure"); return value; };
    const statement = {
      sql, bind: () => prepare(sql),
      first: async () => result({ id: 1 }), all: async () => result({ results: [{ id: 1 }] }),
      run: async () => result({ results: [] }), raw: async () => result([[1]]),
    };
    native.add(statement);
    return statement;
  };
  const env = { DB: { prepare, batch: async (list) => {
    assert.ok(list.every((statement) => native.has(statement)), "batch receives native prepared statements");
    if (list.some((statement) => statement.sql === "fail")) throw new Error("simulated batch failure");
    return list.map(() => ({ results: [{ id: 1 }] }));
  } } };
  try {
    const worker = await loadReplayWorker("sim-request-count", null, `
      env.DB.prepare("unused").bind(1).bind(2);
      if (pathname === "/unused") return new Response("unused");
      const bound = env.DB.prepare("query").bind(1).bind(2);
      await bound.first(); await bound.first(); await bound.all(); await bound.run(); await bound.raw();
      await env.DB.batch([env.DB.prepare("unbound"), bound]);
      try { await env.DB.prepare("fail").first(); } catch {}
      try { await env.DB.batch([env.DB.prepare("fail"), bound]); } catch {}
      return new Response("done");`);
    const unused = await worker.fetch(new Request("http://bench.local/unused"), env, {});
    assert.equal(unused.headers.get("x-bench-d1"), "0");
    const response = await worker.fetch(new Request("http://bench.local/probe"), env, {});
    assert.equal(response.headers.get("x-bench-d1"), "10");
    assert.equal(response.headers.get("x-bench-returned-rows"), "6");
    assert.equal(response.headers.get("x-bench-query-rows"), "1,1,1,0,1,1,1");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
  }
});

test("MIG-0639: registration rejects non-finite JSON results and malformed scripts before replay", async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  try {
    const worker = await loadReplayWorker("invalid-registration", null, 'return new Response("must not run");');
    for (const script of ['[{"identity":"x","result":1e999}]', '[{"identity":"x","result":-0}]', '[{"identity":"x"}]', 'null']) {
      const response = await worker.fetch(new Request("http://bench.local/__bench/script", {
        method: "POST", body: `{"id":"bad","script":${script}}`,
      }), {}, {});
      assert.equal(response.status, 400);
      const missing = await worker.fetch(new Request("http://bench.local/probe", {
        headers: { "x-bench-script": "bad" },
      }), {}, {});
      assert.equal(missing.status, 503);
      assert.equal(missing.headers.get("x-bench-replay-complete"), "0");
    }
    assert.throws(() => workerSource("invalid-cold", [{ identity: "x", result: Infinity }]), /replay result/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
  }
});

test("MIG-0639: generated workerd replay fails closed on wrong SQL, exhausted/trailing scripts, R2 key/bytes, batch order and missing scripts", async () => {
  const originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  const load = (generation, script, body) => loadReplayWorker(generation, script,
    `try { ${body} } catch { return new Response("caught"); }`);
  const invoke = (worker, pathname, scriptId = "cold") =>
    worker.fetch(new Request("http://bench.local" + pathname, { headers: { "x-bench-script": scriptId } }), {}, {});
  const sqlEntry = {
    identity: replayIdentity(["d1.first", "SELECT expected", [1], []]),
    result: { id: "expected" },
  };
  try {
    const wrongSqlWorker = await load("wrong-sql", [sqlEntry],
      'if (pathname === "/probe") { await env.DB.prepare("SELECT actual").bind(1).first(); return new Response("unexpected"); } return new Response("unused");');
    const wrongSql = await invoke(wrongSqlWorker, "/probe");
    assert.equal(wrongSql.status, 200);
    assert.equal(wrongSql.headers.get("x-bench-replay-complete"), "0");
    assert.equal(wrongSql.headers.get("x-bench-d1"), "1", "failed calls still count as execution requests");

    const exhaustedWorker = await load("exhausted", [],
      'if (pathname === "/probe") { await env.DB.prepare("SELECT expected").bind(1).first(); return new Response("unexpected"); } return new Response("unused");');
    const exhausted = await invoke(exhaustedWorker, "/probe");
    assert.equal(exhausted.headers.get("x-bench-replay-complete"), "0");

    const trailingWorker = await load("trailing", [sqlEntry, sqlEntry],
      'if (pathname === "/probe") { await env.DB.prepare("SELECT expected").bind(1).first(); return new Response("unexpected"); } return new Response("unused");');
    const trailing = await invoke(trailingWorker, "/probe");
    assert.equal(trailing.headers.get("x-bench-replay-complete"), "0");

    const batchEntry = {
      identity: replayIdentity(["d1.batch", [["SELECT two", [2]], ["SELECT one", [1]]]]),
      result: [{ results: [] }, { results: [] }],
    };
    const batchWorker = await load("batch-order", [batchEntry],
      'if (pathname === "/probe") { await env.DB.batch([env.DB.prepare("SELECT one").bind(1), env.DB.prepare("SELECT two").bind(2)]); return new Response("unexpected"); } return new Response("unused");');
    const batch = await invoke(batchWorker, "/probe");
    assert.equal(batch.headers.get("x-bench-replay-complete"), "0");
    assert.equal(batch.headers.get("x-bench-d1"), "2");

    const r2Entry = {
      identity: replayIdentity(["r2.get", "expected-key", [{ type: "json" }]]),
      result: { size: 2, text: "{}", etag: "bench" },
    };
    const r2Worker = await load("r2-key", [r2Entry],
      'if (pathname === "/probe") { await env.BUCKET.get("actual-key", { type: "json" }); return new Response("unexpected"); } return new Response("unused");');
    const r2 = await invoke(r2Worker, "/probe");
    assert.equal(r2.headers.get("x-bench-replay-complete"), "0");

    const putEntry = {
      identity: replayIdentity(["r2.put", "asset", new Uint8Array([1, 3]), [{ httpMetadata: { contentType: "image/png" } }]]),
      result: { etag: "bench" },
    };
    const putWorker = await load("r2-bytes", [putEntry],
      'if (pathname === "/probe") { await env.BUCKET.put("asset", new Uint8Array([1, 2]), { httpMetadata: { contentType: "image/png" } }); return new Response("unexpected"); } return new Response("unused");');
    const put = await invoke(putWorker, "/probe");
    assert.equal(put.headers.get("x-bench-replay-complete"), "0");

    const nativeUUID = crypto.randomUUID, nativeNow = Date.now;
    const uuidEntry = { identity: replayIdentity(["input.randomUUID", []]), result: crypto.randomUUID() };
    const timeEntry = { identity: replayIdentity(["input.Date.now", []]), result: Date.now() };
    const inputCases = [
      ["extra-input", [], 'crypto.randomUUID(); return new Response("caught input");'],
      ["missing-input", [uuidEntry], 'return new Response("unused input");'],
      ["input-order", [uuidEntry, timeEntry], 'Date.now(); crypto.randomUUID(); return new Response("wrong order");'],
      ["input-d1-order", [uuidEntry, sqlEntry], 'await env.DB.prepare("SELECT expected").bind(1).first(); crypto.randomUUID(); return new Response("wrong order");'],
      ["input-r2-order", [uuidEntry, r2Entry], 'await env.BUCKET.get("expected-key", {type:"json"}); crypto.randomUUID(); return new Response("wrong order");'],
      ["invalid-uuid", [{ ...uuidEntry, result: "not-a-uuid" }], 'crypto.randomUUID(); return new Response("bad UUID");'],
      ["invalid-time-type", [{ ...timeEntry, result: "123" }], 'Date.now(); return new Response("bad time");'],
      ["invalid-time-value", [{ ...timeEntry, result: -1 }], 'Date.now(); return new Response("bad time");'],
    ];
    for (const [name, script, body] of inputCases) {
      const worker = await load(name, script, body);
      const response = await invoke(worker, "/probe");
      assert.equal(response.headers.get("x-bench-replay-complete"), "0", name + " cannot pass even if the app catches the error");
      assert.equal(crypto.randomUUID, nativeUUID, name + " restores crypto");
      assert.equal(Date.now, nativeNow, name + " restores the clock");
    }

    const missingWorker = await load("missing", null, 'return new Response("unexpected");');
    const missing = await invoke(missingWorker, "/probe", "missing-id");
    assert.equal(missing.status, 503);
    assert.equal(missing.headers.get("x-bench-replay-complete"), "0");

    const noopWorker = await load("noop-replay", [], 'return new Response("unused");');
    const replayNoop = await invoke(noopWorker, "/__bench/noop");
    assert.equal(replayNoop.status, 200);
    assert.equal(replayNoop.headers.get("x-bench-replay-complete"), "1");
    assert.equal(replayNoop.headers.get("x-bench-d1"), "0");
    assert.equal(replayNoop.headers.get("x-bench-returned-rows"), "0");
    assert.equal(replayNoop.headers.get("x-bench-query-rows"), "");
    const simNoop = await noopWorker.fetch(new Request("http://bench.local/__bench/noop"), {}, {});
    assert.equal(simNoop.status, 200);
    assert.equal(simNoop.headers.get("x-bench-d1"), null, "non-replay noop remains outside counting wrapper");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
  }
});

test("MIG-0639: overlapping recorder, ordinary, simulator and control requests fail closed without leaking host hooks", async () => {
  const { app } = await import("../apps/api/src/app.ts");
  const originalAppFetch = app.fetch, originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  const nativeUUID = crypto.randomUUID, nativeNow = Date.now;
  const target = await createInprocTarget({ adminToken: "input-concurrency" });
  const other = await createInprocTarget({ adminToken: "other-input-concurrency" });
  let release, enter;
  try {
    for (const firstMode of ["record", "run"]) {
      const held = new Promise((resolve) => { release = resolve; });
      const entered = new Promise((resolve) => { enter = resolve; });
      app.fetch = async () => {
        crypto.randomUUID(); Date.now(); enter(); await held;
        return new Response("first request");
      };
      const first = firstMode === "record"
        ? target.recordForReplay({ method: "GET", path: "/first" })
        : target.run({ method: "GET", path: "/first" });
      const rejectedFirst = assert.rejects(first, /concurrent in-process request/);
      await entered;
      await assert.rejects(other.recordForReplay({ method: "GET", path: "/other" }), /concurrent in-process request/);
      await assert.rejects(target.run({ method: "GET", path: "/other" }), /concurrent in-process request/);
      await assert.rejects(other.exec([]), /concurrent in-process request/);
      release();
      await rejectedFirst;
      assert.equal(crypto.randomUUID, nativeUUID);
      assert.equal(Date.now, nativeNow);
    }
    // app.fetch has resolved and the native-method hooks are restored, but the
    // recorder's counters/script still belong to the response until it drains.
    let controller;
    const draining = new Promise((resolve) => { enter = resolve; });
    app.fetch = async () => new Response(new ReadableStream({
      start(value) { controller = value; },
      pull() { enter(); },
    }));
    const streamed = target.recordForReplay({ method: "GET", path: "/stream" });
    const rejectedStream = assert.rejects(streamed, /concurrent in-process request/);
    await draining;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(crypto.randomUUID, nativeUUID, "streaming does not extend native interception");
    assert.equal(Date.now, nativeNow);
    await assert.rejects(other.recordForReplay({ method: "GET", path: "/stream-overlap" }), /concurrent in-process request/);
    await assert.rejects(target.run({ method: "GET", path: "/stream-overlap" }), /concurrent in-process request/);
    await assert.rejects(other.setR2("fixture"), /concurrent in-process request/);
    controller.close();
    await rejectedStream;
    for (const firstMode of ["replay", "sim"]) {
      const script = [{ identity: replayIdentity(["input.randomUUID", []]), result: crypto.randomUUID() }];
      globalThis.__flamenodeReplayBarrier = new Promise((resolve) => { release = resolve; });
      const entered = new Promise((resolve) => { globalThis.__flamenodeReplayEntered = resolve; });
      const worker = await loadReplayWorker("concurrent-" + firstMode, firstMode === "replay" ? script : null,
        'crypto.randomUUID(); globalThis.__flamenodeReplayEntered(); await globalThis.__flamenodeReplayBarrier; return new Response("first");');
      const firstRequest = new Request("http://bench.local/probe", firstMode === "replay" ? { headers: { "x-bench-script": "cold" } } : {});
      const simRequest = new Request("http://bench.local/probe");
      const controlRequest = new Request("http://bench.local/__bench/script", { method: "POST", body: JSON.stringify({ id: "other", script: [] }) });
      const first = worker.fetch(firstRequest, {}, {});
      const rejectedFirst = assert.rejects(first, /concurrent worker request/);
      await entered;
      await assert.rejects(worker.fetch(simRequest, {}, {}), /concurrent worker request/);
      await assert.rejects(worker.fetch(controlRequest, {}, {}), /concurrent worker request/);
      release();
      await rejectedFirst;
      assert.equal(crypto.randomUUID, nativeUUID);
      assert.equal(Date.now, nativeNow);
      const recovered = await worker.fetch(new Request("http://bench.local/__bench/ping"), {}, {});
      assert.equal(recovered.status, 200);
      assert.equal(recovered.headers.get("x-bench-request"), "4", "every fetch counts, including rejected overlaps");
    }
  } finally {
    release?.();
    delete globalThis.__flamenodeReplayBarrier;
    delete globalThis.__flamenodeReplayEntered;
    app.fetch = originalAppFetch;
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
    await target.close();
    await other.close();
  }
});

test("MIG-0639: replay evidence compares actual statements, returned rows and ordered query vector", () => {
  const rec = { d1: 2, d1RowsReturned: 3, d1PerQueryRows: [1, 2] };
  const good = new Headers({
    "x-bench-replay-complete": "1",
    "x-bench-d1": "2",
    "x-bench-returned-rows": "3",
    "x-bench-query-rows": "1,2",
  });
  assert.equal(replayEvidenceMismatch(rec, good), false);
  const wrongOrder = new Headers({
    "x-bench-replay-complete": "1",
    "x-bench-d1": "2",
    "x-bench-returned-rows": "3",
    "x-bench-query-rows": "2,1",
  });
  assert.equal(replayEvidenceMismatch(rec, wrongOrder), true);
  assert.equal(replayEvidenceMismatch(rec, new Headers()), true);
  good.set("x-bench-replay-complete", "0");
  assert.equal(replayEvidenceMismatch(rec, good), true);
});

test("MIG-0639: exact plain-text control receipts gate fixture writes and replay registration", async () => {
  const operations = ["exec", "script upload", "r2", "cache-clear"];
  for (const operation of operations) {
    const good = new Response("ok", { status: 200 });
    await assert.doesNotReject(() => requireBenchmarkOkReceipt(good, operation));
    assert.equal(good.bodyUsed, true);
    for (const [status, body] of [[200, ""], [200, "OK"], [200, "ok\n"], [200, " ok"], [200, '{"ok":true}'],
      [200, "unavailable"], [201, "ok"], [202, "ok"], [204, null], [400, "ok"], [503, "ok"]]) {
      await assert.rejects(() => requireBenchmarkOkReceipt(new Response(body, { status }), operation),
        new RegExp("benchmark " + operation + " failed"));
    }
    const consumed = new Response("ok");
    await consumed.text();
    await assert.rejects(() => requireBenchmarkOkReceipt(consumed, operation));
  }
  const source = fs.readFileSync(fileURLToPath(new URL("./benchmark-api-cpu.mjs", import.meta.url)), "utf8");
  assert.match(source, /await requireBenchmarkOkReceipt\(res, "exec"\)/);
  assert.match(source, /await requireBenchmarkOkReceipt\(reg, "script upload"\);\s*headers\.set\("x-bench-script", id\);/);
  assert.match(source, /await requireBenchmarkOkReceipt\(response, "r2"\)/);
  assert.match(source, /await requireBenchmarkOkReceipt\(await post\("\/__bench\/cache-clear"\), "cache-clear"\)/);
  // KV diagnostic endpoints return structured JSON, not a plain-text acknowledgement.
  assert.match(source, /requireBenchmarkControl\(response, "operation-mode-kv-seed"\);/);
  assert.match(source, /requireBenchmarkControl\(response, "operation-mode-kv-receipt"\);/);
});

test("MIG-0639: readiness and native KV controls require complete HTTP 200 acknowledgements", async () => {
  const operations = ["readiness ping", "operation-mode-kv-seed", "operation-mode-kv-receipt", "exec", "script upload", "r2", "cache-clear"];
  for (const operation of operations) {
    const body = operation.startsWith("operation-mode-kv") ? '{"bytes":2}' : "ok";
    const valid = new Response(body, {status: 200});
    assert.doesNotThrow(() => requireBenchmarkControl(valid, operation));
    assert.equal(await valid.text(), body);
    for (const status of [201, 202, 203, 204, 205, 206, 226, 301, 400, 503]) {
      const response = new Response([204, 205].includes(status) ? null : body, {status});
      assert.throws(() => requireBenchmarkControl(response, operation),
        new RegExp("benchmark " + operation + " failed: HTTP " + status));
      assert.equal(response.bodyUsed, false);
    }
    const partial = new Response(body, {status: 200, headers: {"Content-Range": "bytes 0-1/3"}});
    assert.throws(() => requireBenchmarkControl(partial, operation), /incomplete control receipt/);
    assert.equal(partial.bodyUsed, false);
    for (const receipt of [
      {ok: true, status: 200, redirected: true, headers: {has: () => false}},
      {ok: true, status: 200, headers: {has: () => false}},
      {ok: true, status: 200, redirected: false},
      {ok: true, status: 200, redirected: false, headers: {has: () => null}},
    ]) {
      assert.throws(() => requireBenchmarkControl(receipt, operation), /incomplete control receipt/);
    }
  }
  for (const [status, body, headers] of [
    [200, "ok", {"Content-Range": "bytes 0-1/3"}], [206, "ok", {}], [200, "not ready", {}],
  ]) {
    await assert.rejects(() => requireBenchmarkOkReceipt(new Response(body, {status, headers}), "readiness ping"),
      /benchmark readiness ping failed/);
  }
  await assert.doesNotReject(() => requireBenchmarkOkReceipt(new Response("ok"), "readiness ping"));
  const source = fs.readFileSync(fileURLToPath(new URL("./benchmark-api-cpu.mjs", import.meta.url)), "utf8");
  assert.match(source, /await requireBenchmarkOkReceipt\(response, "readiness ping"\);\s*return requests\.anchor/);
  assert.match(source, /requireBenchmarkControl\(response, "control " \+ method \+ " " \+ p\);\s*requests\.accept/);
});

test("MIG-0639: failed R2/cache-clear control responses stop benchmark setup", () => {
  assert.doesNotThrow(() => requireBenchmarkControl(new Response("ok"), "r2"));
  assert.throws(
    () => requireBenchmarkControl(new Response("unavailable", { status: 503 }), "cache-clear"),
    /benchmark cache-clear failed: HTTP 503/,
  );
  const source = fs.readFileSync(fileURLToPath(new URL("./benchmark-api-cpu.mjs", import.meta.url)), "utf8");
  assert.match(source, /requireBenchmarkOkReceipt\(response, "r2"\)/);
  assert.match(source, /requireBenchmarkOkReceipt\(await post\("\/__bench\/cache-clear"\), "cache-clear"\)/);
});

test("MIG-0639: R2 HEAD records metadata/null without a GET and replays warm/cold with the same bytes", async () => {
  const { app } = await import("../apps/api/src/app.ts");
  const originalAppFetch = app.fetch, originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  const target = await createInprocTarget({ adminToken: "head-transcript" });
  const body = JSON.stringify({ message: "投影🙂" });
  const probe = async (request, env) => {
    const head = await env.BUCKET.head("head-fixture");
    const metadata = { ...head };
    head.size = -1; // App mutation must not rewrite the recorded result.
    const missing = await env.BUCKET.head("missing");
    const object = await env.BUCKET.get("head-fixture");
    return Response.json({ metadata, missing, headKeys: Object.keys(head), size: object.size, etag: object.etag, text: await object.text() });
  };
  let observed;
  app.fetch = async (...args) => {
    const response = await probe(...args);
    observed = await response.clone().json();
    return response;
  };
  try {
    await target.setR2(body, "head-fixture");
    const recorded = await target.recordForReplay({ method: "GET", path: "/head" });
    const expected = observed;
    assert.equal(recorded.d1, 0);
    assert.deepEqual(recorded.script.map((entry) => entry.identity), [
      replayIdentity(["r2.head", "head-fixture", []]), replayIdentity(["r2.head", "missing", []]), replayIdentity(["r2.get", "head-fixture", []]),
    ], "HEAD is one independent metadata operation, never an internal GET/body read");
    assert.deepEqual(recorded.script[0].result, { size: Buffer.byteLength(body), etag: expected.etag });
    assert.equal(recorded.script[1].result, null);
    assert.deepEqual([...expected.headKeys].sort(), ["etag", "size"]);
    assert.equal(expected.size, expected.metadata.size);
    assert.equal(expected.text, body);
    for (const mode of ["warm", "cold"]) {
      const worker = await loadReplayWorker(`head-${mode}`, mode === "cold" ? recorded.script : null, `return (${probe.toString()})(request, env);`);
      if (mode === "warm") {
        const registered = await worker.fetch(new Request("http://bench.local/__bench/script", {
          method: "POST", body: JSON.stringify({ id: mode, script: recorded.script }),
        }), {}, {});
        assert.equal(registered.status, 200);
      }
      const response = await worker.fetch(new Request("http://bench.local/head", { headers: { "x-bench-script": mode } }), {}, {});
      assert.deepEqual(await response.json(), expected);
      assert.equal(replayEvidenceMismatch(recorded, response.headers), false);
    }
    app.fetch = async (request, env) => {
      try { await env.BUCKET.head("head-fixture", { unsupported: () => {} }); } catch {}
      return new Response("caught");
    };
    await assert.rejects(target.recordForReplay({ method: "GET", path: "/head" }), /replay recording invalid/,
      "caught unsupported HEAD input invalidates the recorder too");
  } finally {
    app.fetch = originalAppFetch;
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
    await target.close();
  }
});

test("MIG-0639: recorded R2 PUT preserves JSON and binary bytes through GET/HEAD and strict replay", async () => {
  const { app } = await import("../apps/api/src/app.ts");
  const originalAppFetch = app.fetch, originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  const target = await createInprocTarget({ adminToken: "r2-byte-fidelity" });
  const probe = async (request, env) => {
    const json = JSON.stringify({ message: "日本語🙂" });
    await env.BUCKET.put("roundtrip.json", json);
    const object = await env.BUCKET.get("roundtrip.json");
    const jsonHead = await env.BUCKET.head("roundtrip.json");
    const input = new Uint8Array([9, 0, 255, 128, 65, 0, 9]);
    await env.BUCKET.put("binary", input.subarray(1, 6));
    input.fill(7); // The provider must retain the bytes as written.
    const binary = await env.BUCKET.get("binary");
    const binaryHead = await env.BUCKET.head("binary");
    await env.BUCKET.put("empty", "");
    const empty = await env.BUCKET.get("empty");
    return Response.json({
      json: await object.json(), text: await object.text(), size: object.size, headSize: jsonHead.size,
      jsonBytes: [...new Uint8Array(await object.arrayBuffer())],
      binary: [...new Uint8Array(await binary.arrayBuffer())], binaryText: await binary.text(),
      binarySize: binary.size, binaryHeadSize: binaryHead.size,
      empty: { size: empty.size, text: await empty.text(), bytes: (await empty.arrayBuffer()).byteLength },
    });
  };
  let observed;
  app.fetch = async (...args) => {
    const response = await probe(...args);
    observed = await response.clone().json();
    return response;
  };
  try {
    const recorded = await target.recordForReplay({ method: "GET", path: "/r2-roundtrip" });
    const expectedText = JSON.stringify({ message: "日本語🙂" });
    assert.deepEqual(observed.json, { message: "日本語🙂" });
    assert.equal(observed.text, expectedText);
    assert.equal(observed.size, Buffer.byteLength(expectedText));
    assert.equal(observed.headSize, observed.size);
    assert.deepEqual(observed.jsonBytes, [...Buffer.from(expectedText)]);
    assert.deepEqual(observed.binary, [0, 255, 128, 65, 0]);
    assert.equal(observed.binaryText, new TextDecoder().decode(new Uint8Array([0, 255, 128, 65, 0])));
    assert.equal(observed.binarySize, 5);
    assert.equal(observed.binaryHeadSize, 5);
    assert.deepEqual(observed.empty, { size: 0, text: "", bytes: 0 });
    assert.equal(recorded.d1, 0);
    assert.equal(recorded.script.find((entry) => entry.identity === replayIdentity(["r2.get", "roundtrip.json", []])).result.bodyBase64,
      undefined, "existing UTF-8 GET transcript representation is retained");
    for (const mode of ["warm", "cold"]) {
      const worker = await loadReplayWorker(`r2-bytes-${mode}`, mode === "cold" ? recorded.script : null,
        `return (${probe.toString()})(request, env);`);
      if (mode === "warm") {
        const registered = await worker.fetch(new Request("http://bench.local/__bench/script", {
          method: "POST", body: JSON.stringify({ id: mode, script: recorded.script }),
        }), {}, {});
        assert.equal(registered.status, 200);
      }
      const response = await worker.fetch(new Request("http://bench.local/r2-roundtrip", {
        headers: { "x-bench-script": mode },
      }), {}, {});
      assert.deepEqual(await response.json(), observed);
      assert.equal(replayEvidenceMismatch(recorded, response.headers), false);
    }
  } finally {
    app.fetch = originalAppFetch;
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
    await target.close();
  }
});

test("MIG-0639: HEAD replay retains strict key/options/method/order identity and sticky caught failures", async () => {
  const originalFetch = globalThis.fetch, originalIdentity = globalThis.__flamenodeBenchIdentity;
  const entry = { identity: replayIdentity(["r2.head", "manifest", [{ onlyIf: { etagMatches: "A" } }]]), result: { size: 12, etag: "A" } };
  const correct = 'await env.BUCKET.head("manifest", { onlyIf: { etagMatches: "A" } });';
  const cases = [
    ["head-key", [entry], 'await env.BUCKET.head("other", { onlyIf: { etagMatches: "A" } });'],
    ["head-options", [entry], 'await env.BUCKET.head("manifest", { onlyIf: { etagMatches: "B" } });'],
    ["head-options-type", [entry], 'await env.BUCKET.head("manifest", { onlyIf: { etagMatches: 1 } });'],
    ["head-method", [entry], 'await env.BUCKET.get("manifest", { onlyIf: { etagMatches: "A" } });'],
    ["head-order", [{ identity: replayIdentity(["r2.get", "playlist", []]), result: { size: 2, text: "{}", etag: "P" } }, entry], correct],
    ["head-exhausted", [], correct],
    ["head-trailing", [entry, entry], correct],
  ];
  try {
    for (const [name, script, operation] of cases) {
      const worker = await loadReplayWorker(name, script, `try { ${operation} } catch {} return new Response("caught");`);
      const response = await worker.fetch(new Request("http://bench.local/probe", { headers: { "x-bench-script": "cold" } }), {}, {});
      assert.equal(response.headers.get("x-bench-replay-complete"), "0", name);
      assert.equal(response.headers.get("x-bench-d1"), "0", "HEAD is not a D1 execution");
    }
    const worker = await loadReplayWorker("head-caught-then-consumed", [entry],
      `try { await env.BUCKET.head("wrong"); } catch {} ${correct} return new Response("caught then consumed");`);
    const response = await worker.fetch(new Request("http://bench.local/probe", { headers: { "x-bench-script": "cold" } }), {}, {});
    assert.equal(response.headers.get("x-bench-replay-complete"), "0", "consuming every entry after a caught mismatch cannot restore validity");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
  }
});

test("MIG-0639: benchmark guard selection accepts only explicit modes and preserves the shared env", () => {
  const env = Object.freeze({ PUBLIC_VISIBILITY_GUARD_MODE: "observe", DB: {} });
  const originalHeaders = { "x-existing": "kept" };
  assert.equal(benchmarkRequestEnv(env, benchmarkRequestHeaders({ headers: originalHeaders })), env);
  for (const mode of ["off", "observe", "enforce"]) {
    const headers = benchmarkRequestHeaders({ headers: originalHeaders, visibilityGuardMode: mode });
    const selected = benchmarkRequestEnv(env, headers);
    assert.notEqual(selected, env);
    assert.equal(selected.DB, env.DB);
    assert.equal(selected.PUBLIC_VISIBILITY_GUARD_MODE, mode);
    assert.equal(headers.get("x-existing"), "kept");
  }
  assert.deepEqual(originalHeaders, { "x-existing": "kept" });
  assert.equal(env.PUBLIC_VISIBILITY_GUARD_MODE, "observe");
  for (const invalid of [undefined, null, "", "ENFORCE", " enforce ", 0, {}, []]) {
    assert.throws(() => benchmarkRequestHeaders({ visibilityGuardMode: invalid }), /invalid visibility guard mode/);
  }
  assert.throws(() => benchmarkRequestHeaders({ headers: { "x-bench-visibility-guard-mode": "enforce" } }), /reserved/);
  assert.throws(() => benchmarkRequestEnv(env, new Headers({ "x-bench-visibility-guard-mode": "invalid" })), /invalid visibility guard mode/);
});

test("MIG-0639: guard mode is request-local in the real recorder and sim/replay dispatch after success or throw", async () => {
  const { app } = await import("../apps/api/src/app.ts");
  const originalAppFetch = app.fetch, originalFetch = globalThis.fetch;
  const originalIdentity = globalThis.__flamenodeBenchIdentity;
  const target = await createInprocTarget({ adminToken: "guard-mode" });
  const seen = [];
  app.fetch = async (request, env) => {
    seen.push(env);
    if (new URL(request.url).pathname === "/throw") throw new Error("guard probe failure");
    return Response.json({ mode: env.PUBLIC_VISIBILITY_GUARD_MODE ?? null });
  };
  try {
    await target.recordForReplay({ method: "GET", path: "/mode", visibilityGuardMode: "enforce" });
    await target.run({ method: "GET", path: "/mode" });
    await assert.rejects(target.recordForReplay({ method: "GET", path: "/throw", visibilityGuardMode: "off" }), /guard probe failure/);
    await target.recordForReplay({ method: "GET", path: "/mode" });
    assert.deepEqual(seen.map((env) => env.PUBLIC_VISIBILITY_GUARD_MODE), ["enforce", undefined, "off", undefined]);
    assert.equal(seen[1], seen[3], "the unspecified shared env is unchanged after success and throw");
    assert.notEqual(seen[0], seen[1]);
    assert.notEqual(seen[2], seen[1]);
    for (const mode of ["sim", "replay", "cold"]) {
      const worker = await loadReplayWorker(`guard-${mode}`, mode === "cold" ? [] : null,
        'if (pathname === "/throw") throw new Error("guard probe failure"); return Response.json({mode: env.PUBLIC_VISIBILITY_GUARD_MODE ?? null});');
      const env = Object.freeze({ PUBLIC_VISIBILITY_GUARD_MODE: "observe", DB: {} });
      let first = true;
      const invoke = async (pathname, selected) => {
        const spec = { ...(selected === undefined ? {} : { visibilityGuardMode: selected }) };
        const headers = benchmarkRequestHeaders(spec);
        if (mode === "cold" && first) headers.set("x-bench-script", "cold");
        else if (mode !== "sim") {
          const registration = await worker.fetch(new Request("http://bench.local/__bench/script", {
            method: "POST", body: JSON.stringify({ id: "next", script: [] }),
          }), env, {});
          assert.equal(registration.status, 200);
          headers.set("x-bench-script", "next");
        }
        first = false;
        return worker.fetch(new Request(`http://bench.local${pathname}`, { headers }), env, {});
      };
      const initial = await invoke("/mode", "enforce");
      assert.deepEqual(await initial.json(), { mode: "enforce" });
      if (mode === "cold") assert.equal(initial.headers.get("x-bench-request"), "1", "cold mode selection needs no setup fetch");
      assert.deepEqual(await (await invoke("/mode")).json(), { mode: "observe" });
      await assert.rejects(invoke("/throw", "off"), /guard probe failure/);
      assert.deepEqual(await (await invoke("/mode")).json(), { mode: "observe" });
      assert.equal(env.PUBLIC_VISIBILITY_GUARD_MODE, "observe");
      await assert.rejects(worker.fetch(new Request("http://bench.local/mode", {
        headers: { "x-bench-visibility-guard-mode": "invalid" },
      }), env, {}), /invalid visibility guard mode/);
      assert.deepEqual(await (await invoke("/mode")).json(), { mode: "observe" });
    }
  } finally {
    app.fetch = originalAppFetch;
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
    await target.close();
  }
});

test("MIG-0639: explicit playlist fixtures retain default 161/video-only input and exercise canonical raw 500/501 bounds", async () => {
  const { normalizeStaticEventPlaylist } = await import("../packages/server-core/src/publicData/eventPlaylistCore.ts");
  const { normalizePublicVisibilityBlockedEntitiesManifest } = await import("../packages/server-core/src/visibility/manifestCore.ts");
  const defaults = buildScenarios({ adminToken: "t" });
  const selected = buildScenarios({ adminToken: "t" }, { includeEventPlaylist: true });
  assert.equal(defaults.length, 163);
  assert.equal(selected.length, 164);
  assert.deepEqual(selected.filter((sc) => sc.id !== "RH-031-PLAYLIST").map((sc) => sc.id), defaults.map((sc) => sc.id));
  assert.equal(selected.at(-1).id, "BASELINE");
  const original = defaults.find((sc) => sc.id === "RH-031");
  assert.equal(original.kinds.normal(0, "fixture").path, "/api/videos/bench-vid/viewer-overlay");
  assert.deepEqual(Object.keys(original.prepareKind.normal.r2Objects), ["videos/bench-vid.json"]);
  assert.ok(defaults.every((sc) => Object.values(sc.kinds).every((make) => !Object.hasOwn(make(0, "fixture"), "visibilityGuardMode"))));
  const variant = selected.find((sc) => sc.id === "RH-031-PLAYLIST");
  for (const [kind, count] of Object.entries({ normal: 3, limit: 500, invalid: 501 })) {
    const spec = variant.kinds[kind](0, "fixture");
    assert.equal(spec.path, "/api/videos/bench-playlist-video/viewer-overlay?playlist=bench-playlist-event");
    assert.equal(spec.visibilityGuardMode, "enforce");
    const objects = variant.prepareKind[kind].r2Objects;
    const artifact = JSON.parse(objects["events/bench-playlist-event/playlist.v1.json"]);
    const manifest = normalizePublicVisibilityBlockedEntitiesManifest(JSON.parse(objects["visibility/blocked-entities.v1.json"]));
    assert.ok(manifest);
    assert.equal(manifest.entities[0].entity_id, "bp-v1");
    assert.equal(artifact.items.length, count);
    assert.equal(artifact.complete, true);
    const normalized = normalizeStaticEventPlaylist(artifact, "bench-playlist-event");
    if (kind === "invalid") assert.equal(normalized, null, "raw 501 rows stay invalid even though one would be fenced away");
    else assert.equal(normalized.items.length, count);
    assert.equal(spec.expectPlaylist.ids.length, kind === "invalid" ? 0 : count - 1);
    assert.ok(!spec.expectPlaylist.ids.includes("bp-v1"));
    const response = { loggedIn: true, authUnavailable: false, playlistLabel: spec.expectPlaylist.label,
      playlistItems: kind === "invalid" ? [] : artifact.items.filter((item) => item.id !== "bp-v1").map(({ scheduled_time, ...item }) => item) };
    assert.equal(playlistResponseMismatch(spec, JSON.stringify(response)), false, "valid 500-row fixture does not rely on optional 64 KiB suppression");
  }
});

test("MIG-0639: playlist body checks reject empty/leaked/reordered/degraded/oversized 200 responses after recording", async () => {
  const { app } = await import("../apps/api/src/app.ts");
  const originalAppFetch = app.fetch;
  const target = await createInprocTarget({ adminToken: "playlist-body" });
  const variant = buildScenarios({ adminToken: "t" }, { includeEventPlaylist: true }).find((sc) => sc.id === "RH-031-PLAYLIST");
  const spec = variant.kinds.normal(0, "body");
  const good = { loggedIn: true, authUnavailable: false, playlistLabel: spec.expectPlaylist.label,
    playlistItems: spec.expectPlaylist.ids.map((id) => ({ id })) };
  const failures = [
    { ...good, playlistItems: [] },
    { ...good, playlistItems: [...good.playlistItems, { id: "bp-v1" }] },
    { ...good, playlistItems: [...good.playlistItems].reverse() },
    { ...good, loggedIn: false }, { ...good, authUnavailable: true },
    { ...good, playlistLabel: "再生リスト" }, { ...good, padding: "x".repeat(64 * 1024) },
  ];
  try {
    await target.exec(spec.setup);
    let seed;
    app.fetch = async (request, env) => {
      seed = await env.DB.prepare("SELECT v.id AS video_id, e.id AS event_id FROM videos v INNER JOIN events e ON e.id = v.primary_event_id WHERE v.id = ?")
        .bind("bench-playlist-video").first();
      return Response.json(good);
    };
    assert.equal((await target.recordForReplay(spec)).responseBodyMismatch, false);
    assert.deepEqual(seed, { video_id: "bench-playlist-video", event_id: "bench-playlist-event" }, "the isolated fixture executes on the real migrated schema");
    assert.equal(playlistResponseMismatch(spec, "not json"), true);
    assert.equal(playlistResponseMismatch({}, "unchanged default response"), false);
    for (const response of [good, ...failures]) {
      app.fetch = async () => Response.json(response);
      const recorded = await target.recordForReplay(spec);
      assert.equal(recorded.status, 200);
      assert.equal(recorded.responseBodyMismatch, response !== good);
    }
  } finally {
    app.fetch = originalAppFetch;
    await target.close();
  }
});

test("MIG-0639: warm/cold samples reject body mismatches and cold requests reapply their own manifest", async () => {
  const variant = buildScenarios({ adminToken: "t" }, { includeEventPlaylist: true }).find((sc) => sc.id === "RH-031-PLAYLIST");
  const objects = new Map();
  const result = { status: 200, cpuMs: 1, bytes: 2, d1: 0, responseBodyMismatch: true };
  const target = { setR2: async (body, key) => objects.set(key, body), exec: async () => {}, record: async () => null,
    run: async () => result, reload: async () => {} };
  const warm = await runScenario(target, variant, { warmup: 0, samples: 1 }, { tagSeq: 0 });
  assert.ok(warm.every((sample) => sample.unexpected), "HTTP 200 cannot hide a failed playlist body contract");
  delete result.responseBodyMismatch;
  const unchecked = await runScenario(target, variant, { warmup: 0, samples: 1 }, { tagSeq: 0 });
  assert.ok(unchecked.every((sample) => sample.unexpected), "missing body verification cannot qualify the opt-in variant");
  result.responseBodyMismatch = true;
  const key = "visibility/blocked-entities.v1.json";
  const scenarios = ["A", "B"].map((id) => ({
    id, prepareKind: { normal: { r2Objects: { [key]: id } } },
    kinds: { normal: () => ({ method: "GET", path: `/${id}`, expect: [200], marker: id }) },
  }));
  const visited = [];
  target.record = async (spec) => {
    assert.equal(objects.get(key), spec.marker, "each cold transcript records its selected manifest, not the last scenario's fixture");
    visited.push(spec.marker);
    return null;
  };
  const cold = await runCold(target, scenarios, { coldSamples: 2 });
  assert.deepEqual(visited, ["A", "B", "A", "B"]);
  assert.ok([...cold.values()].flat().every((sample) => sample.unexpected));
});

test("MIG-0639: ordered GET/playlist/HEAD replay preserves changed or missing ETags for a fail-closed consumer", async () => {
  const originalFetch = globalThis.fetch, originalIdentity = globalThis.__flamenodeBenchIdentity;
  const manifest = "visibility/blocked-entities.v1.json", playlist = "events/bench-playlist-event/playlist.v1.json";
  const body = JSON.stringify({ items: [{ id: "visible-1" }, { id: "visible-2" }] });
  const before = { identity: replayIdentity(["r2.get", manifest, []]), result: { size: 2, text: "{}", etag: "A" } };
  const artifact = { identity: replayIdentity(["r2.get", playlist, []]), result: { size: Buffer.byteLength(body), text: body, etag: "P" } };
  // This is a harness consumer probe, not #723 integration evidence: main does
  // not contain that runtime change. Root separately diagnoses the attested
  // combined Hono candidate with these same distinguishable GET/HEAD inputs.
  const probe = `const before = await env.BUCKET.get(${JSON.stringify(manifest)});
    const artifact = await env.BUCKET.get(${JSON.stringify(playlist)});
    const after = await env.BUCKET.head(${JSON.stringify(manifest)});
    return Response.json({ items: before.etag === after?.etag ? (await artifact.json()).items : [] });`;
  try {
    for (const [name, metadata, count] of [["stable", { size: 2, etag: "A" }, 2], ["changed", { size: 2, etag: "B" }, 0], ["missing", null, 0]]) {
      const script = [before, artifact, { identity: replayIdentity(["r2.head", manifest, []]), result: metadata }];
      const worker = await loadReplayWorker(`head-race-${name}`, script, probe);
      const response = await worker.fetch(new Request("http://bench.local/probe", { headers: { "x-bench-script": "cold" } }), {}, {});
      assert.equal((await response.json()).items.length, count, name);
      assert.equal(response.headers.get("x-bench-replay-complete"), "1", "all three operations match even when the consumer denies the playlist");
      assert.equal(response.headers.get("x-bench-d1"), "0");
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalIdentity === undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity = originalIdentity;
  }
});

test("MIG-0639: CDP profiler commands and CPU profile receipts fail closed", () => {
  assert.deepEqual(requireInspectorResult({ id: 1, result: {} }, "Profiler.start"), {});
  assert.deepEqual(requireInspectorResult({ id: 1 }, "Profiler.enable", { allowEmptyResult: true }), {});
  for (const badVoid of [{ id: 1, error: { code: -32000 } }, { id: 1, method: "Profiler.enable" }, { id: 1, result: null }]) {
    assert.throws(() => requireInspectorResult(badVoid, "Profiler.enable", { allowEmptyResult: true }), /Profiler\.enable failed/);
  }
  const validProfile = {
    startTime: 100, endTime: 10_100,
    nodes: [
      { id: 1, callFrame: { functionName: "(idle)" } },
      { id: 2, callFrame: { functionName: "handler" } },
    ],
    samples: [1, 2, 2],
    timeDeltas: [5000, 2000, 3000],
  };
  const stopped = requireInspectorResult({ id: 2, result: { profile: validProfile } }, "Profiler.stop");
  assert.deepEqual(summarizeCpuProfile(stopped.profile), { busyMs: 5, maxDeltaMs: 5 });
  assert.deepEqual(summarizeCpuProfile({
    startTime: 0, endTime: 1100,
    nodes: [{ id: 1, callFrame: { functionName: "(idle)" } }],
    samples: [1],
    timeDeltas: [1000],
  }), { busyMs: 0, maxDeltaMs: 1 }, "a complete idle-only profile remains a valid zero-work receipt with a measured 1ms interval");
  assert.deepEqual(summarizeCpuProfile({
    startTime: 100, endTime: 100,
    nodes: [{ id: 1, callFrame: { functionName: "handler" } }],
    samples: [1],
    timeDeltas: [0],
  }), { busyMs: 0, maxDeltaMs: 0 }, "a finite zero delta is structurally valid");

  // Structurally valid receipts may still supply no actual sampled time.
  // A positive idle-only delta is evidence, and must not be rejected.
  assert.deepEqual(summarizeMeasuredCpuProfile(validProfile, 100),
    { busyMs: 5, maxDeltaMs: 5, unsampledTailMs: 0, resolutionMs: 5 });
  for (const interval of [0, 1, 1000, 1_000_000]) {
    for (const samples of [[1], [2], [1, 2, 1]]) {
      const zeroOnly = { ...validProfile, startTime: 0, endTime: interval,
        samples, timeDeltas: samples.map(() => 0) };
      assert.deepEqual(summarizeCpuProfile(zeroOnly), { busyMs: 0, maxDeltaMs: 0 });
      assert.throws(() => summarizeMeasuredCpuProfile(zeroOnly, 100), /no positive sampled time/);
    }
  }
  for (const interval of [1, 1000, 1_000_000]) {
    for (const [samples, timeDeltas] of [[[1], [1]], [[2], [1]], [[2, 1, 2], [0, 1, 0]]]) {
      const positive = { ...validProfile, startTime: 0, endTime: interval, samples, timeDeltas };
      const sampled = summarizeCpuProfile(positive);
      const unsampledTailMs = (interval - 1) / 1000;
      for (const samplingUs of [1, 100, 500, 1000, 2000]) {
        assert.deepEqual(summarizeMeasuredCpuProfile(positive, samplingUs), {
          ...sampled, unsampledTailMs,
          resolutionMs: (Math.max(samplingUs, 1) + interval - 1) / 1000,
        });
      }
    }
  }
  for (const samplingUs of [undefined, null, 0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "100"]) {
    assert.throws(() => summarizeMeasuredCpuProfile(validProfile, samplingUs), /invalid sampling interval/);
  }
  // A positive idle sample does not prove a long, uncovered tail was idle.
  // Even with zero busy CPU, all three budgets must account for that uncertainty.
  for (const [budgetMs, kind] of [[2, "le"], [7, "lt"], [8, "lt"]]) {
    const profile = { ...validProfile, startTime: 0, endTime: 1000 + budgetMs * 1000,
      samples: [1], timeDeltas: [1000] };
    const measured = summarizeMeasuredCpuProfile(profile, 100);
    assert.equal(measured.busyMs, 0);
    assert.equal(measured.unsampledTailMs, budgetMs);
    assert.equal(judge(measured.busyMs, budgetMs, { resolutionMs: 0.1, kind }), "PASS");
    assert.equal(judge(measured.busyMs, budgetMs, { resolutionMs: measured.resolutionMs, kind }), "INCONCLUSIVE");
  }
  // A long delta ending in idle is still uncertainty: work may have run between samples.
  const sparseIdleGap = {
    startTime: 0, endTime: 7101,
    nodes: [
      { id: 1, callFrame: { functionName: "(idle)" } },
      { id: 2, callFrame: { functionName: "handler" } },
    ],
    samples: [2, 1],
    timeDeltas: [100, 7001],
  };
  const sparseMeasured = summarizeMeasuredCpuProfile(sparseIdleGap, 100);
  assert.deepEqual(sparseMeasured,
    { busyMs: 0.1, maxDeltaMs: 7.001, unsampledTailMs: 0, resolutionMs: 7.001 });
  assert.equal(judge(sparseMeasured.busyMs, 7, { resolutionMs: 0.1 }), "PASS",
    "busy-only uncertainty would have admitted this S2 sample");
  assert.equal(judge(sparseMeasured.busyMs, 7, { resolutionMs: sparseMeasured.resolutionMs }), "INCONCLUSIVE",
    "the full idle-ending interval prevents a false CPU PASS");
  const idleOnlyGap = {
    startTime: 0, endTime: 7001,
    nodes: [{ id: 1, callFrame: { functionName: "(idle)" } }],
    samples: [1], timeDeltas: [7001],
  };
  const idleOnlyMeasured = summarizeMeasuredCpuProfile(idleOnlyGap, 100);
  assert.deepEqual(idleOnlyMeasured,
    { busyMs: 0, maxDeltaMs: 7.001, unsampledTailMs: 0, resolutionMs: 7.001 });
  assert.equal(judge(0, 7, { resolutionMs: idleOnlyMeasured.resolutionMs }), "INCONCLUSIVE");

  // The uncovered tail adds to, not substitutes for, the requested interval
  // and observed sample interval; retain exact arithmetic near safe bounds.
  assert.deepEqual(summarizeMeasuredCpuProfile({ ...validProfile,
    endTime: validProfile.endTime + 1000 }, 5000),
    { busyMs: 5, maxDeltaMs: 5, unsampledTailMs: 1, resolutionMs: 6 });
  assert.deepEqual(summarizeMeasuredCpuProfile({ ...validProfile,
    startTime: Number.MAX_SAFE_INTEGER - 10_001, endTime: Number.MAX_SAFE_INTEGER }, 100),
    { busyMs: 5, maxDeltaMs: 5, unsampledTailMs: 0.001, resolutionMs: 5.001 });
  assert.throws(() => summarizeMeasuredCpuProfile({ ...validProfile, timeDeltas: [0, -1, 0] }, 100),
    /malformed profile/, "structural validation runs before measurement eligibility");

  // Convert once after integer accumulation: repeated fractional-ms sums
  // otherwise under-read strict limits, or over-read an inclusive limit.
  for (const [budgetMs, quantumUs, kind] of [[2, 100, "le"], [4, 50, "lt"], [7, 100, "lt"], [8, 100, "lt"]]) {
    const count = budgetMs * 1000 / quantumUs - 1;
    for (const offset of [-1, 0, 1]) {
      const timeDeltas = [...Array(count - 1).fill(quantumUs), quantumUs + offset];
      const busyUs = count * quantumUs + offset;
      const maxDeltaUs = Math.max(quantumUs, quantumUs + offset);
      const profile = { ...validProfile, startTime: 0, endTime: busyUs,
        samples: timeDeltas.map(() => 2), timeDeltas };
      const measured = summarizeMeasuredCpuProfile(profile, quantumUs);
      assert.deepEqual(measured, { busyMs: busyUs / 1000, maxDeltaMs: maxDeltaUs / 1000,
        unsampledTailMs: 0, resolutionMs: maxDeltaUs / 1000 });
      const upperUs = busyUs + maxDeltaUs;
      assert.equal(judge(measured.busyMs, budgetMs, { resolutionMs: measured.resolutionMs, kind }),
        upperUs < budgetMs * 1000 || (kind === "le" && upperUs === budgetMs * 1000)
          ? "PASS" : "INCONCLUSIVE");
    }
  }
  // Tail and sampling interval must also be added before conversion to ms.
  for (const budgetMs of [4, 7, 8]) {
    const busyUs = 2;
    const samplingUs = 4;
    const tailUs = budgetMs * 1000 - busyUs - samplingUs;
    const measured = summarizeMeasuredCpuProfile({ ...validProfile,
      startTime: 0, endTime: busyUs + tailUs, samples: [2], timeDeltas: [busyUs] }, samplingUs);
    assert.equal(measured.resolutionMs, (samplingUs + tailUs) / 1000);
    assert.equal(judge(measured.busyMs, budgetMs, { resolutionMs: measured.resolutionMs }), "INCONCLUSIVE");
  }
  assert.throws(() => summarizeMeasuredCpuProfile({ ...validProfile,
    endTime: validProfile.endTime + 1 }, Number.MAX_SAFE_INTEGER), /invalid sampling uncertainty/);

  for (const reply of [
    null, [], {}, { id: 0, result: {} }, { id: 1, error: { code: -32000 } },
    { id: 1 }, { id: 1, result: null }, { id: 1, result: [] }, { id: 1, result: "ok" },
  ]) {
    assert.throws(() => requireInspectorResult(reply, "Profiler.start"), /Profiler.start failed/);
  }

  const node = { id: 1, callFrame: { functionName: "handler" } };
  const invalidProfiles = [
    null,
    {},
    { nodes: [], samples: [], timeDeltas: [] },
    { nodes: [], samples: [1], timeDeltas: [1000] },
    { nodes: [node], samples: [], timeDeltas: [] },
    { nodes: [node], samples: [1], timeDeltas: [] },
    { nodes: [node], samples: [1], timeDeltas: [null] },
    { nodes: [node], samples: [1], timeDeltas: ["1000"] },
    { nodes: [node], samples: [1], timeDeltas: [NaN] },
    { nodes: [node], samples: [1], timeDeltas: [Infinity] },
    { nodes: [node], samples: [1], timeDeltas: [-1] },
    { nodes: [node], samples: [2], timeDeltas: [1000] },
    { nodes: [{ id: 0, callFrame: { functionName: "handler" } }], samples: [0], timeDeltas: [1000] },
    { nodes: [{ id: Number.MAX_SAFE_INTEGER + 1, callFrame: { functionName: "handler" } }], samples: [1], timeDeltas: [1000] },
    { nodes: [node, { id: 1, callFrame: { functionName: "duplicate" } }], samples: [1], timeDeltas: [1000] },
    { nodes: [{ id: 1, callFrame: null }], samples: [1], timeDeltas: [1000] },
    { nodes: [{ id: 1, callFrame: {} }], samples: [1], timeDeltas: [1000] },
    { nodes: [{ id: 1, callFrame: { functionName: 7 } }], samples: [1], timeDeltas: [1000] },
    {
      nodes: [{ id: 1, callFrame: { functionName: "(idle)" } }],
      samples: [1],
      timeDeltas: [-1],
    },
  ];
  for (const profile of invalidProfiles) {
    const receipt = profile === null ? null : { startTime: 100, endTime: 10_100, ...profile };
    assert.throws(() => summarizeCpuProfile(receipt), /CPU profiler returned malformed profile/);
  }
  // CDP may stop between samples. Preserve busy-time math and the valid
  // trailing interval; do not accept an impossible total, even if idle.
  for (const gap of [0, 1, 1000, 100_000]) {
    assert.deepEqual(summarizeCpuProfile({ ...validProfile, endTime: validProfile.endTime + gap }),
      { busyMs: 5, maxDeltaMs: 5 });
  }
  assert.deepEqual(summarizeCpuProfile({ ...validProfile,
    startTime: Number.MAX_SAFE_INTEGER - 10_000, endTime: Number.MAX_SAFE_INTEGER,
  }), { busyMs: 5, maxDeltaMs: 5 });
  for (const fault of [
    { startTime: undefined }, { endTime: undefined }, { startTime: null }, { endTime: null },
    { startTime: "100" }, { endTime: "10100" }, { startTime: NaN }, { endTime: Infinity },
    { startTime: -1 }, { endTime: -1 }, { startTime: 100.5 }, { endTime: 10100.5 },
    { endTime: Number.MAX_SAFE_INTEGER + 1 }, { startTime: 10_101 },
    { endTime: 10_099 }, { endTime: 100 },
    { timeDeltas: [10_001, 0, 0] }, { timeDeltas: [5000, 2000.5, 2999] },
    { timeDeltas: [5000, 2000, Number.MAX_SAFE_INTEGER + 1] },
  ]) {
    assert.throws(() => summarizeCpuProfile({ ...validProfile, ...fault }), /CPU profiler returned malformed profile/);
  }
  const overflowProfile = {
    startTime: 0, endTime: Number.MAX_SAFE_INTEGER,
    nodes: [node],
    samples: Array(1100).fill(1),
    timeDeltas: Array(1100).fill(Number.MAX_VALUE),
  };
  assert.throws(() => summarizeCpuProfile(overflowProfile), /CPU profiler returned malformed profile/);

  const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "benchmark-api-cpu.mjs"), "utf8");
  const runStart = source.indexOf('const run = async (spec, rec = null, firstBuild = null) => {');
  const start = source.indexOf('requireInspectorResult(await call("Profiler.start"), "Profiler.start", { allowEmptyResult: true });', runStart);
  const request = source.indexOf('res = await fetchWithDeadline(base + spec.path, {', start);
  const body = source.indexOf('buf = await res.arrayBuffer();', request);
  const stop = source.indexOf('stopResult = requireInspectorResult(await call("Profiler.stop"), "Profiler.stop");', body);
  const identity = source.indexOf("await requireBenchmarkInspectorIdentity(call, requestProvenance);", stop);
  const sampled = source.indexOf("const profileSummary = summarizeMeasuredCpuProfile(stopResult.profile, SAMPLING_US);", identity);
  const quantum = source.indexOf("if (countQuantum && profileSummary.resolutionMs > quantumMs) quantumMs = profileSummary.resolutionMs;", sampled);
  const receipt = source.indexOf("cpuMs: profileSummary.busyMs", quantum);
  assert.ok(runStart >= 0 && start > runStart && request > start && body > request && stop > body,
    "the complete measured request body must be enclosed by validated Profiler start/stop");
  assert.ok(source.slice(body, stop).includes("} finally {"), "admitted start must attempt stop on request failure");
  assert.ok(!source.slice(runStart, stop).includes("requireBenchmarkInspectorIdentity("), "no pre-cold identity evaluation");
  assert.ok(identity > stop && sampled > identity && quantum > sampled && receipt > quantum,
    "positive sampled-time eligibility and uncovered-tail uncertainty precede resolution and measured CPU publication");
});

test("MIG-0639: inspector commands are connection-scoped and fail closed on transport faults", async () => {
  const fakeClock = () => {
    let sequence = 0;
    const timers = new Map();
    return {
      timers,
      setTimer(fn, ms) { const id = ++sequence; timers.set(id, { fn, ms }); return id; },
      clearTimer(id) { timers.delete(id); },
      runAll() { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); } },
    };
  };
  class FakeSocket extends EventEmitter {
    constructor() { super(); this.readyState = 1; this.sent = []; this.throwOnSend = false; this.callbackError = null; }
    send(raw, callback) {
      if (this.throwOnSend) throw new Error("synthetic send failure");
      this.sent.push(JSON.parse(raw));
      callback?.(this.callbackError);
    }
    reply(message) { this.emit("message", Buffer.from(JSON.stringify(message))); }
    terminate() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit("close", 1006, Buffer.alloc(0));
    }
  }
  const clock = fakeClock(), socket = new FakeSocket();
  const session = createInspectorSession(socket, { timeoutMs: 100, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const start = session.call("Profiler.start"), stop = session.call("Profiler.stop");
  assert.deepEqual(socket.sent.map((item) => item.id), [1, 2]);
  socket.reply({ method: "Debugger.paused", params: {} });
  // A message with both `method` and `id` (e.g. echoed command or server request) must not hijack pending `id: 1`.
  socket.reply({ id: 1, method: "Profiler.start", params: {} });
  // Wrangler InspectorProxyWorker internal replies (id > 100_000_000) must be ignored.
  socket.reply({ id: 100_000_001, result: {} });
  socket.reply({ id: 100_000_002, result: { id: "isolate-1" } });
  socket.reply({ id: 2, result: { profile: "second" } });
  assert.deepEqual(await stop, { id: 2, result: { profile: "second" } });
  socket.reply({ id: 1, result: { started: true } });
  assert.deepEqual(await start, { id: 1, result: { started: true } });
  assert.equal(session.pendingCount, 0);
  assert.equal(clock.timers.size, 0);
  session.close();

  const faults = [
    ["close", (s) => s.emit("close", 1006, Buffer.alloc(0))],
    ["error", (s) => s.emit("error", new Error("synthetic transport error"))],
    ["malformed JSON", (s) => s.emit("message", Buffer.from("{"))],
    ["invalid id", (s) => s.reply({ id: "1", result: {} })],
    ["unexpected id", (s) => s.reply({ id: 99, result: {} })],
    ["timeout", (_s, c) => c.runAll()],
  ];
  for (const [name, trigger] of faults) {
    const c = fakeClock(), s = new FakeSocket();
    const client = createInspectorSession(s, { timeoutMs: 10, setTimer: c.setTimer, clearTimer: c.clearTimer });
    const pending = client.call("Profiler.start");
    trigger(s, c);
    await assert.rejects(pending, /inspector/i, name);
    assert.equal(client.pendingCount, 0, name + " clears pending commands");
    assert.equal(c.timers.size, 0, name + " clears command deadlines");
    assert.equal(client.closed, true, name + " invalidates the session");
  }
  for (const mode of ["sync-send", "callback-send"]) {
    const c = fakeClock(), s = new FakeSocket();
    if (mode === "sync-send") s.throwOnSend = true;
    else s.callbackError = new Error("synthetic callback failure");
    const client = createInspectorSession(s, { timeoutMs: 10, setTimer: c.setTimer, clearTimer: c.clearTimer });
    await assert.rejects(client.call("Profiler.start"), /inspector/i, mode);
    assert.equal(client.pendingCount, 0, mode + " does not leak a waiter");
    assert.equal(c.timers.size, 0, mode + " does not leak a timer");
  }
  const unopened = new FakeSocket();
  unopened.readyState = 0;
  const unopenedClient = createInspectorSession(unopened);
  await assert.rejects(unopenedClient.call("Profiler.start"), /not open/);
  assert.equal(unopenedClient.pendingCount, 0);

  const oldSocket = new FakeSocket(), oldClock = fakeClock();
  const oldSession = createInspectorSession(oldSocket, { setTimer: oldClock.setTimer, clearTimer: oldClock.clearTimer });
  const oldPending = oldSession.call("Profiler.start");
  oldSession.close();
  await assert.rejects(oldPending, /inspector/);
  const newSocket = new FakeSocket(), newClock = fakeClock();
  const newSession = createInspectorSession(newSocket, { setTimer: newClock.setTimer, clearTimer: newClock.clearTimer });
  const newPending = newSession.call("Profiler.start");
  oldSocket.reply({ id: 1, result: { from: "old socket" } });
  assert.equal(newSession.pendingCount, 1, "stale socket cannot settle a new connection");
  newSocket.reply({ id: 1, result: { from: "new socket" } });
  assert.deepEqual(await newPending, { id: 1, result: { from: "new socket" } });
  newSession.close();
});

test("MIG-0639: inspector open, fetch/body and child-exit waits have finite deadlines", async () => {
  const fakeClock = () => {
    let sequence = 0;
    const timers = new Map();
    return {
      timers,
      setTimer(fn, ms) { const id = ++sequence; timers.set(id, { fn, ms }); return id; },
      clearTimer(id) { timers.delete(id); },
      runAll() { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); } },
    };
  };
  class FakeSocket extends EventEmitter { constructor() { super(); this.readyState = 0; } }
  const openClock = fakeClock(), socket = new FakeSocket();
  const opening = waitForInspectorOpen(socket, { timeoutMs: 10, setTimer: openClock.setTimer, clearTimer: openClock.clearTimer });
  socket.readyState = 1;
  socket.emit("open");
  await opening;
  assert.equal(openClock.timers.size, 0);

  const openTimeoutClock = fakeClock(), unopened = new FakeSocket();
  const openTimeout = waitForInspectorOpen(unopened, { timeoutMs: 10, setTimer: openTimeoutClock.setTimer, clearTimer: openTimeoutClock.clearTimer });
  openTimeoutClock.runAll();
  await assert.rejects(openTimeout, /open timed out/);
  assert.equal(unopened.listenerCount("open"), 0);
  assert.equal(unopened.listenerCount("error"), 0);
  assert.equal(unopened.listenerCount("close"), 0);

  const successClock = fakeClock();
  const success = await fetchWithDeadline("https://bench.invalid/success", {}, {
    timeoutMs: 10, label: "test fetch", fetchImpl: async () => new Response("body", { status: 200, headers: { "content-length": "4" } }),
    setTimer: successClock.setTimer, clearTimer: successClock.clearTimer,
  });
  assert.equal(await success.text(), "body");
  assert.equal(success.headers.get("content-length"), null);
  assert.equal(successClock.timers.size, 0);

  const fetchClock = fakeClock();
  let fetchSignal;
  const pendingFetch = fetchWithDeadline("https://bench.invalid/hang", {}, {
    timeoutMs: 10, label: "test fetch",
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      fetchSignal = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }),
    setTimer: fetchClock.setTimer, clearTimer: fetchClock.clearTimer,
  });
  fetchClock.runAll();
  assert.equal(fetchSignal.aborted, true);
  await assert.rejects(pendingFetch, /timed out/);
  assert.equal(fetchClock.timers.size, 0);

  const bodyClock = fakeClock();
  let bodySignal;
  let markBodyStarted;
  const bodyStarted = new Promise((resolve) => { markBodyStarted = resolve; });
  const pendingBody = fetchWithDeadline("https://bench.invalid/body", {}, {
    timeoutMs: 10, label: "test body",
    fetchImpl: async (_url, init) => ({
      status: 200, statusText: "OK", redirected: false, headers: new Headers(),
      body: { getReader: () => ({
        read: () => new Promise((_resolve, reject) => {
          bodySignal = init.signal;
          if (bodySignal.aborted) reject(bodySignal.reason);
          else bodySignal.addEventListener("abort", () => reject(bodySignal.reason), { once: true });
          markBodyStarted();
        }),
        cancel: async () => {}, releaseLock() {},
      }) },
    }),
    setTimer: bodyClock.setTimer, clearTimer: bodyClock.clearTimer,
  });
  await bodyStarted;
  assert.equal(bodySignal.aborted, false);
  bodyClock.runAll();
  await assert.rejects(pendingBody, /timed out/);
  assert.equal(bodyClock.timers.size, 0);

  // A transport/body implementation that ignores AbortSignal must still be
  // bounded by the helper's own deadline rather than hanging the benchmark.
  const uncooperativeFetchClock = fakeClock();
  let uncooperativeFetchSignal;
  const uncooperativeFetch = fetchWithDeadline("https://bench.invalid/uncooperative-fetch", {}, {
    timeoutMs: 10, label: "test uncooperative fetch",
    fetchImpl: (_url, init) => {
      uncooperativeFetchSignal = init.signal;
      return new Promise(() => {});
    },
    setTimer: uncooperativeFetchClock.setTimer, clearTimer: uncooperativeFetchClock.clearTimer,
  });
  uncooperativeFetchClock.runAll();
  await assert.rejects(uncooperativeFetch, /timed out/);
  assert.equal(uncooperativeFetchSignal.aborted, true);
  assert.equal(uncooperativeFetchClock.timers.size, 0);

  const uncooperativeBodyClock = fakeClock();
  let uncooperativeBodySignal;
  let markUncooperativeBodyStarted;
  const uncooperativeBodyStarted = new Promise(resolve => { markUncooperativeBodyStarted = resolve; });
  const uncooperativeBody = fetchWithDeadline("https://bench.invalid/uncooperative-body", {}, {
    timeoutMs: 10, label: "test uncooperative body",
    fetchImpl: async (_url, init) => ({
      status: 200, statusText: "OK", redirected: false, headers: new Headers(),
      body: { getReader: () => ({
        read: () => {
          uncooperativeBodySignal = init.signal;
          markUncooperativeBodyStarted();
          return new Promise(() => {});
        },
        cancel: async () => {}, releaseLock() {},
      }) },
    }),
    setTimer: uncooperativeBodyClock.setTimer, clearTimer: uncooperativeBodyClock.clearTimer,
  });
  await uncooperativeBodyStarted;
  uncooperativeBodyClock.runAll();
  await assert.rejects(uncooperativeBody, /timed out/);
  assert.equal(uncooperativeBodySignal.aborted, true);
  assert.equal(uncooperativeBodyClock.timers.size, 0);

  const earlyClock = fakeClock();
  let releaseFetch;
  let earlyBodyCalls = 0;
  const pendingEarly = fetchWithDeadline("https://bench.invalid/early", {}, {
    timeoutMs: 10, label: "test early expiry",
    fetchImpl: async () => new Promise((resolve) => { releaseFetch = resolve; }),
    setTimer: earlyClock.setTimer, clearTimer: earlyClock.clearTimer,
  });
  earlyClock.runAll();
  releaseFetch({
    status: 200, statusText: "OK", redirected: false, headers: new Headers(),
    body: {
      getReader() { earlyBodyCalls++; throw new Error("late body must not be read"); },
      cancel: async () => {},
    },
  });
  await assert.rejects(pendingEarly, /timed out/);
  assert.equal(earlyBodyCalls, 0);
  assert.equal(earlyClock.timers.size, 0);

  const childClock = fakeClock(), child = new EventEmitter();
  child.exitCode = null; child.signalCode = null;
  const exit = waitForChildExit(child, { timeoutMs: 10, setTimer: childClock.setTimer, clearTimer: childClock.clearTimer });
  child.emit("exit", 0, null);
  await exit;
  assert.equal(childClock.timers.size, 0);

  const stuckClock = fakeClock(), stuckChild = new EventEmitter();
  stuckChild.exitCode = null; stuckChild.signalCode = null;
  const stuck = waitForChildExit(stuckChild, { timeoutMs: 10, setTimer: stuckClock.setTimer, clearTimer: stuckClock.clearTimer });
  stuckClock.runAll();
  await assert.rejects(stuck, /child exit timed out/);
  assert.equal(stuckChild.listenerCount("exit"), 0);
  assert.equal(stuckChild.listenerCount("error"), 0);
});


test("MIG-0639: matching malformed replay receipts never certify D1 evidence", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const vectors = [[], [0], [1], [1, 2], [2, 1], [0, 0, 3], [max], [max - 1, 1],
    [max, 1], [-1], [1.5], [NaN], [Infinity], ["1"], [null], [undefined], [true],
    Array(1), [1, , 2], null, undefined, "1", { 0: 1, length: 1 }];
  const counts = [undefined, null, -1, 0, 1, 2, 3, 4, 1.5, NaN, Infinity, "1", true, max, max + 1];
  const validInteger = n => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const headersFor = rec => new Headers({
    "x-bench-replay-complete": "1",
    "x-bench-d1": String(rec?.d1),
    "x-bench-returned-rows": String(rec?.d1RowsReturned),
    "x-bench-query-rows": Array.isArray(rec?.d1PerQueryRows) ? rec.d1PerQueryRows.join(",") : "",
  });
  for (const vector of vectors) for (const d1 of counts) for (const d1RowsReturned of counts) {
    const rec = { d1, d1RowsReturned, d1PerQueryRows: vector };
    // Independent integer oracle: use exact BigInt arithmetic, not the helper's
    // overflow check or a rounded floating-point sum.
    const valid = validInteger(d1) && validInteger(d1RowsReturned) &&
      Array.isArray(vector) && vector.length === d1 &&
      Array.from({ length: vector.length }, (_, i) => Object.hasOwn(vector, i) &&
        validInteger(vector[i])).every(Boolean) &&
      vector.reduce((sum, n) => sum + BigInt(n), 0n) === BigInt(d1RowsReturned);
    assert.equal(replayEvidenceMismatch(rec, headersFor(rec)), !valid);
  }
  for (const vector of [[], [0], [1], [1, 2], [max - 1, 1]]) {
    const rec = { d1: vector.length, d1RowsReturned: vector.reduce((a, b) => a + b, 0), d1PerQueryRows: vector };
    const original = headersFor(rec);
    for (const name of ["x-bench-replay-complete", "x-bench-d1", "x-bench-returned-rows", "x-bench-query-rows"]) {
      for (const mode of ["missing", "changed"]) {
        const headers = new Headers(original);
        if (mode === "missing") headers.delete(name);
        else headers.set(name, "invalid");
        assert.equal(replayEvidenceMismatch(rec, headers), true, name + " " + mode);
      }
    }
  }
  assert.equal(replayEvidenceMismatch(null, headersFor(null)), true);
  assert.equal(replayEvidenceMismatch(undefined, headersFor(undefined)), true);
});


test("MIG-0639: JSON report preserves bounded raw observations and cold receipt order", () => {
  const samples = [
    { kind: "normal", cpuMs: 0, status: 200, unexpected: false, bytes: 10, d1: 1, body: "PRIVATE-MARKER" },
    { kind: "cold", cpuMs: 8.5, status: 200, unexpected: false, bytes: 10, d1: 1,
      coldGeneration: "b1", coldProcessId: 11, requestOrdinal: 1, isFirstIsolateRequest: true },
    { kind: "normal", cpuMs: 2.5, status: 200, unexpected: false, bytes: 20, d1: 2 },
    { kind: "normal", cpuMs: NaN, status: 503, unexpected: true, bytes: -1, d1: NaN },
    { kind: "normal", cpuMs: -1, status: 0, unexpected: true },
    { kind: "cold", cpuMs: 1.25, status: 200, unexpected: false, bytes: 10, d1: 1,
      coldGeneration: "b2", coldProcessId: 22, requestOrdinal: 1, isFirstIsolateRequest: true },
    { kind: "scheduled-warm", cpuMs: 4, status: 200, unexpected: false, bytes: 5, d1: 0 },
  ];
  const agg = aggregate(samples, { runtimeClass: "S2", resolutionMs: 0.1 });
  const unmeasured = { id: "SKIPPED", title: "unmeasured", runtimeClass: "S2", samples: [],
    agg: aggregate([], { runtimeClass: "S2", resolutionMs: 0.1 }), notMeasuredReason: "STOP_BASELINE" };
  const raw = JSON.stringify(createBenchmarkJsonReport({ quietBaseline: false },
    [{ id: "A", title: "route", runtimeClass: "S2", agg, samples }, unmeasured]));
  const { meta, results } = JSON.parse(raw);
  assert.equal(meta.sampleEvidenceVersion, 1);
  assert.deepEqual(meta.sampleEvidenceFields, ["cpuMs", "status", "unexpected", "bytes", "d1"]);
  assert.equal(meta.quietBaseline, false);
  assert.equal(raw.includes("PRIVATE-MARKER"), false);
  assert.deepEqual(results[0].samplesByKind.normal, [[0,200,false,10,1],[2.5,200,false,20,2],
    [null,503,true,null,null],[null,null,true,null,null]]);
  assert.deepEqual(results[0].samplesByKind.cold.map(row => row[0]), [8.5, 1.25]);
  assert.deepEqual(results[0].agg.kinds.cold.coldStarts.map(row => row.generation), ["b1", "b2"]);
  assert.deepEqual(results[0].samplesByKind["scheduled-warm"], [[4,200,false,5,0]]);
  for (const [kind, rows] of Object.entries(results[0].samplesByKind)) {
    const { n, p50, p95, p99, max, invalidCpuSamples, unexpectedStatus } = results[0].agg.kinds[kind];
    assert.deepEqual(summarize(rows.filter(row => row[0] !== null).map(row => row[0])), { n, p50, p95, p99, max });
    assert.equal(rows.filter(row => row[0] === null).length, invalidCpuSamples);
    assert.equal(rows.filter(row => row[2]).length, unexpectedStatus);
  }
  assert.equal(results[0].agg.overallMax, 4);
  assert.equal(results[0].agg.coldMax, 8.5);
  assert.equal(results[1].notMeasuredReason, "STOP_BASELINE");
  assert.ok(Object.values(results[1].samplesByKind).every(rows => rows.length === 0));
  assert.throws(() => createBenchmarkJsonReport({}, [{ id: "A", agg, samples: samples.slice(0, 1) }]), /receipt counts differ/);
  assert.throws(() => createBenchmarkJsonReport({}, [{ id: "A", agg, samples: [...samples, { kind: "unknown" }] }]), /kind missing/);
  // The original observation order is part of the first-request receipt.
  const makeCold = () => {
    const samples = [
      { kind: "cold", cpuMs: 8, status: 200, bytes: 10, d1: 1, isFirstIsolateRequest: true,
        coldGeneration: "b1", coldProcessId: 11, requestOrdinal: 1,
        coldRecorder: { threadId: 31, requestOrdinal: 1 } },
      { kind: "normal", cpuMs: 1, status: 200, bytes: 2, d1: 0 },
      { kind: "cold", cpuMs: 2, status: 200, bytes: 20, d1: 2, isFirstIsolateRequest: true,
        coldGeneration: "b2", coldProcessId: 12, requestOrdinal: 1,
        coldRecorder: { threadId: 32, requestOrdinal: 1 } },
      { kind: "cold", cpuMs: NaN, status: 503, unexpected: true },
    ];
    return { id: "COLD-PROVENANCE", samples,
      agg: aggregate(samples, { runtimeClass: "S2", resolutionMs: 0.1 }) };
  };
  const receipt = makeCold();
  assert.doesNotThrow(() => createBenchmarkJsonReport({}, [receipt]));
  assert.equal(receipt.agg.kinds.cold.verifiedIsolateStarts, 2);
  assert.equal(receipt.agg.kinds.cold.coldStarts[2].recorder, null);
  assert.deepEqual(receipt.agg.kinds.cold.coldStarts[0].recorder, { threadId: 31, requestOrdinal: 1 });
  for (const corrupt of [
    r => { [r.agg.kinds.cold.coldStarts[0], r.agg.kinds.cold.coldStarts[1]] =
      [r.agg.kinds.cold.coldStarts[1], r.agg.kinds.cold.coldStarts[0]]; },
    r => { r.agg.kinds.cold.verifiedIsolateStarts = 3; },
    r => { r.agg.kinds.normal.verifiedIsolateStarts = 1; },
    r => { r.agg.kinds.normal.coldStarts = []; },
    r => { r.agg.kinds.cold.coldStarts[0].generation = "b9"; },
    r => { r.agg.kinds.cold.coldStarts[0].processId = 99; },
    r => { r.agg.kinds.cold.coldStarts[0].requestOrdinal = 2; },
    r => { r.agg.kinds.cold.coldStarts[0].verified = false; },
    r => { r.agg.kinds.cold.coldStarts[0].recorder.threadId = 99; },
    r => { r.agg.kinds.cold.coldStarts[0].recorder.requestOrdinal = 2; },
    r => { r.samples[0].coldRecorder.threadId = 99; },
    r => { delete r.agg.kinds.cold.coldStarts[0].recorder; },
    r => { delete r.agg.kinds.cold.coldStarts[0]; },
    r => { r.agg.kinds.cold.coldStarts[2].verified = true; },
  ]) {
    const result = makeCold();
    corrupt(result);
    assert.throws(() => createBenchmarkJsonReport({}, [result]), /cold provenance differs/);
  }
  const missingCold = makeCold();
  missingCold.agg.kinds.cold.coldStarts = null;
  assert.throws(() => createBenchmarkJsonReport({}, [missingCold]), /receipt counts differ/);
  // Null tuples alone cannot distinguish an absent count from an invalid one.
  for (const kind of ["normal", "limit", "invalid", "cold", "scheduled-warm", "realtime-warm"]) {
    for (const [key, coverageKey] of [["bytes", "maxBytesCoverage"], ["d1", "maxD1StatementsCoverage"]]) {
      const make = values => {
        const samples = values.map(value => ({ kind, cpuMs: 1, status: 200,
          unexpected: false, bytes: 0, d1: 0, [key]: value }));
        return { id: "COUNT-COVERAGE", samples, agg: aggregate(samples,
          { runtimeClass: "S2", resolutionMs: 0.1 }) };
      };
      for (const values of [[undefined, undefined, -1, 0], [null, NaN, Infinity, 1],
        [undefined], [NaN], [0], []]) {
        const result = make(values);
        assert.doesNotThrow(() => createBenchmarkJsonReport({}, [result]), kind);
        const coverage = result.agg.kinds[kind]?.[coverageKey];
        if (coverage && coverage.missingSamples !== coverage.invalidSamples) {
          [coverage.missingSamples, coverage.invalidSamples] =
            [coverage.invalidSamples, coverage.missingSamples];
          assert.throws(() => createBenchmarkJsonReport({}, [result]),
            /aggregate receipt values differ/, kind);
        }
      }
      const result = make([undefined, -1, 0]);
      result.agg.kinds[kind][coverageKey].invalidSamples += 1;
      result.agg.kinds[kind][coverageKey].missingSamples -= 1;
      assert.throws(() => createBenchmarkJsonReport({}, [result]),
        /aggregate receipt values differ/, kind);
    }
  }
});

test("MIG-0639: JSON receipt capacity rejects oversized campaigns before acquiring a target", () => {
  const scenarios = Array.from({ length: 161 }, () => ({}));
  scenarios[0].warmModes = { "scheduled-warm": {}, "realtime-warm": {} };
  assert.doesNotThrow(() => assertBenchmarkReportCapacity(scenarios,
    { mode: "wrangler", samples: 50, coldSamples: 50, skipCold: false }));
  assert.throws(() => assertBenchmarkReportCapacity(scenarios,
    { mode: "wrangler", samples: Number.MAX_SAFE_INTEGER, coldSamples: 50, skipCold: false }), /capacity exceeded/);
  assert.doesNotThrow(() => assertBenchmarkReportCapacity([{}],
    { mode: "wrangler", samples: 25_000, coldSamples: 25_000, skipCold: false }));
  assert.throws(() => assertBenchmarkReportCapacity([{}],
    { mode: "wrangler", samples: 25_000, coldSamples: 25_001, skipCold: false }), /capacity exceeded/);
  // Normal 161-scenario plan stays eligible; named-mode priming is included.
  const standard = { mode: "wrangler", samples: 50, coldSamples: 50, warmup: 10, skipCold: false };
  for (const out of [null, "report.json"]) {
    assert.doesNotThrow(() => assertBenchmarkCampaignCapacity(scenarios, { ...standard, out }));
    assert.throws(() => assertBenchmarkCampaignCapacity(scenarios,
      { ...standard, out, warmup: 1_000_000 }), /campaign invocation capacity exceeded/);
    assert.throws(() => assertBenchmarkCampaignCapacity(scenarios,
      { ...standard, out, warmup: Number.MAX_SAFE_INTEGER }), /campaign invocation capacity exceeded/);
    assert.throws(() => assertBenchmarkCampaignCapacity(scenarios,
      { ...standard, out, samples: Number.MAX_SAFE_INTEGER }), /campaign invocation capacity exceeded/);
    assert.throws(() => assertBenchmarkCampaignCapacity(scenarios,
      { ...standard, out, coldSamples: Number.MAX_SAFE_INTEGER }), /campaign invocation capacity exceeded/);
  }
  // One standard scenario: 3 * (25,000 + 10) + 24,970 = 100,000.
  const boundary = { ...standard, samples: 25_000, coldSamples: 24_970 };
  assert.doesNotThrow(() => assertBenchmarkCampaignCapacity([{}], boundary));
  assert.throws(() => assertBenchmarkCampaignCapacity([{}],
    { ...boundary, coldSamples: 24_971 }), /campaign invocation capacity exceeded/);
  // One named mode contributes both its prime and measured invocation.
  const named = [{ warmModes: { "scheduled-warm": {} } }];
  const namedBoundary = { ...standard, samples: 19_990, coldSamples: 0 };
  assert.doesNotThrow(() => assertBenchmarkCampaignCapacity(named, namedBoundary));
  assert.throws(() => assertBenchmarkCampaignCapacity(named,
    { ...namedBoundary, warmup: 11 }), /campaign invocation capacity exceeded/);
  // Inproc does not execute named warm/cold paths; skip-cold ignores cold count.
  assert.doesNotThrow(() => assertBenchmarkCampaignCapacity(named,
    { ...boundary, mode: "inproc", coldSamples: Number.MAX_SAFE_INTEGER }));
  assert.doesNotThrow(() => assertBenchmarkCampaignCapacity([{}],
    { ...boundary, skipCold: true, coldSamples: Number.MAX_SAFE_INTEGER }));
  assert.throws(() => createBenchmarkJsonReport({}, [{ id: "A", agg: { kinds: {} }, samples: new Array(100_001) }]), /capacity exceeded/);
});

test("MIG-0639: capacity multipliers agree with executed warm and cold campaign loops", async () => {
  const make = () => ({ method: "GET", path: "/fixture", expect: [200] });
  const scenario = {
    id: "COUNT-FIXTURE",
    kinds: Object.fromEntries(WARM_KINDS.map(kind => [kind, make])),
    warmModes: { "scheduled-warm": { path: "/fixture-named", expectCache: "HIT" } },
  };
  for (const [mode, skipCold] of [["wrangler", false], ["wrangler", true], ["inproc", false]]) {
    const opts = { mode, skipCold, samples: 2, warmup: 1, coldSamples: 1 };
    const calls = { warm: 0, cold: 0 };
    const receipt = spec => ({
      status: 200, cpuMs: 1, bytes: 1, d1: 0, d1RowsReturned: 0, d1PerQueryRows: [],
      cacheState: spec.expectCache ?? null, replayStatusMismatch: false, replayRowsMismatch: false,
    });
    const target = {
      supportsCacheApi: mode === "wrangler",
      async exec() {}, async clearCache() {}, async record() { return {}; },
      async run(spec) { calls.warm++; return receipt(spec); },
      async runFirstRequest(spec) {
        calls.cold++;
        return { ...receipt(spec), isFirstIsolateRequest: true, requestOrdinal: 1 };
      },
    };
    const samples = [], warmups = [];
    await runScenario(target, scenario, opts, { tagSeq: 0 }, samples, warmups);
    const cold = mode === "wrangler" && !skipCold
      ? (await runCold(target, [scenario], opts)).get(scenario.id) : [];
    const warmMultiplier = calls.warm / (opts.samples + opts.warmup);
    const reportMultiplier = samples.length / opts.samples;
    assert.equal(warmMultiplier, mode === "wrangler" ? 5 : 3);
    assert.equal(reportMultiplier, mode === "wrangler" ? 4 : 3);
    assert.equal(warmups.length, reportMultiplier * opts.warmup);
    assert.equal(calls.cold, mode === "wrangler" && !skipCold ? 1 : 0);
    assert.equal(cold.length, calls.cold);
    assert.ok([...samples, ...warmups, ...cold].every(row => row.unexpected === false));
    // Derive the large-count boundary from actual executed loop counts,
    // without executing a large campaign or creating a Worker.
    const reportLimit = Math.floor(100_000 / reportMultiplier);
    const reportBoundary = { ...opts, samples: reportLimit, coldSamples: 0 };
    assert.doesNotThrow(() => assertBenchmarkReportCapacity([scenario], reportBoundary));
    assert.throws(() => assertBenchmarkReportCapacity([scenario],
      { ...reportBoundary, samples: reportLimit + 1 }), /capacity exceeded/);
    const campaignLimit = Math.floor(100_000 / warmMultiplier) - opts.warmup;
    const campaignBoundary = { ...opts, samples: campaignLimit, coldSamples: 0 };
    assert.doesNotThrow(() => assertBenchmarkCampaignCapacity([scenario], campaignBoundary));
    assert.throws(() => assertBenchmarkCampaignCapacity([scenario],
      { ...campaignBoundary, samples: campaignLimit + 1 }), /capacity exceeded/);
  }
});

test("MIG-0639 / MIG-0626 U06: zero-match controls retain explicit bounded D1 receipts", () => {
  const headers = new Headers({ "content-type": "application/json", "cache-control": "private, no-store" });
  const like = buildAdminLikeCountDriftScenario();
  assert.deepEqual(Object.keys(like.kinds), WARM_KINDS);
  const healthy = like.diagnosticControls.zero();
  const normal = like.kinds.normal();
  assert.equal(healthy.fixtureReceipt.kind, "zero");
  assert.equal(healthy.fixtureReceipt.healthyVideos, 120);
  assert.equal(healthy.fixtureReceipt.expectedDriftCount, 0);
  assert.equal(healthy.expectLikeCountDrift.driftCount, 0);
  assert.deepEqual(healthy.expectLikeCountDrift.samples, []);
  assert.equal(healthy.fixtureReceipt.expectedD1Statements, 2);
  assert.deepEqual(healthy.fixtureReceipt.expectedD1PerQueryRows, [1, 1]);
  assert.equal(healthy.fixtureReceipt.expectedD1RowsReturned, 2);
  assert.deepEqual(healthy.setup.slice(0, -1), normal.setup);
  assert.deepEqual(healthy.setup.at(-1), {
    sql: "UPDATE videos SET app_like_count = (SELECT COUNT(*) FROM video_interactions AS i WHERE i.video_id = videos.id AND i.interaction_type = 'like') WHERE id LIKE ?",
    params: ["bench-mig0626-u06-%"],
  });
  const healthyBody = JSON.stringify({ status: "all", results: [{
    id: "like_count_drift", label: "like_count 実数差分 (閾値 max(±5, ±5%))",
    status: "ok", count: 0, samples: [],
  }], error: null });
  assert.equal(likeCountDriftResponseMismatch(healthy, healthyBody, headers, 2, [1, 1]), false);
  for (const rows of [[1, 0], [1, 5], [1, 126, 126]]) {
    assert.equal(likeCountDriftResponseMismatch(healthy, healthyBody, headers, rows.length, rows), true);
  }
  assert.equal(likeCountDriftResponseMismatch(healthy, healthyBody.replace('"count":0', '"count":1'), headers, 2, [1, 1]), true);
  assert.equal(likeCountDriftResponseMismatch(healthy, healthyBody, new Headers({ "content-type": "application/json" }), 2, [1, 1]), true);
  assert.equal(like.kinds.normal().fixtureReceipt.expectedDriftCount, 7);
  assert.equal(like.kinds.limit().fixtureReceipt.expectedDriftCount, 14);
  for (const [scenario, field, mismatch, id, label, zeroSetupLength] of [
    [buildAdminNotificationFailedVolumeScenario(), "expectNotificationFailedVolume",
      notificationFailedVolumeResponseMismatch, "notification_failed_volume",
      "notification_outbox failed 件数", 2],
    [buildAdminReservationGroupUserMixScenario(), "expectReservationGroupUserMix",
      reservationGroupUserMixResponseMismatch, "reservation_group_user_mix",
      "reservation_group_id 内に別ユーザー混在", 1],
  ]) {
    assert.deepEqual(Object.keys(scenario.kinds), WARM_KINDS);
    const zero = scenario.diagnosticControls.zero();
    assert.equal(zero.fixtureReceipt.kind, "zero");
    assert.equal(zero[field].count, 0);
    assert.deepEqual(zero[field].samples, []);
    assert.equal(zero.fixtureReceipt.expectedD1Statements, 2);
    assert.deepEqual(zero.fixtureReceipt.expectedD1PerQueryRows, [1, 1]);
    assert.equal(zero.fixtureReceipt.expectedD1RowsReturned, 2);
    assert.equal(zero.setup.length, zeroSetupLength);
    assert.ok(zero.setup[0].sql.startsWith("DELETE FROM "));
    assert.ok(zero.setup.every(step => !step.sql.includes("n < 0")));
    assert.ok(zero.setup.every(step => !step.sql.includes("'failed', 5") && !step.sql.includes("INSERT INTO slots")));
    if (id === "notification_failed_volume") {
      assert.ok(zero.setup[1].sql.includes("'sent', 1"));
      assert.equal(zero.fixtureReceipt.nonfailedNotifications, 5);
    }
    const body = JSON.stringify({ status: "all", results: [{ id, label, status: "ok",
      count: 0, samples: [] }], error: null });
    assert.equal(mismatch(zero, body, headers, 2, [1, 1]), false);
    assert.equal(mismatch(zero, body, headers, 2, [1, 0]), true);
    assert.equal(mismatch(zero, body, headers, 3, [1, 1, 0]), true);
    assert.equal(mismatch(zero, body, headers, 2, [1, 2]), true);
    assert.equal(mismatch(zero, body.replace('"count":0', '"count":1'), headers, 2, [1, 1]), true);
    assert.equal(mismatch(zero, body, new Headers({ "content-type": "application/json" }), 2, [1, 1]), true);
    assert.equal(scenario.kinds.normal()[field].count, 19);
    assert.equal(scenario.kinds.limit()[field].count, 500);
  }
});

test("MIG-0639 / MIG-0626 U06: independent CURRENT health response contract receipt", () => {
  const headers = { get: name => ({ "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-store" })[name] ?? null };
  const fields = [
    ["expectLikeCountDrift", "like_count_drift", "like_count 実数差分 (閾値 max(±5, ±5%))", likeCountDriftResponseMismatch],
    ["expectNotificationFailedVolume", "notification_failed_volume", "notification_outbox failed 件数", notificationFailedVolumeResponseMismatch],
    ["expectReservationGroupUserMix", "reservation_group_user_mix", "reservation_group_id 内に別ユーザー混在", reservationGroupUserMixResponseMismatch],
  ];
  for (const [field, id, label, fullMismatch] of fields) {
    const expected = { kind: "valid", count: 0, driftCount: 0, samples: [],
      expectedD1Statements: 2, expectedD1PerQueryRows: [1, 1] };
    const spec = { [field]: expected };
    const body = JSON.stringify({ status: "all", results: [{ id, label, status: "ok", count: 0, samples: [] }], error: null });
    // CURRENT can have a different D1 receipt but must still have the same
    // private HTTP contract. The independent result cannot turn full mismatch into PASS.
    assert.equal(fullMismatch(spec, body, headers, 3, [1, 1, 0]), true);
    assert.equal(healthDiagnosticBodyContractMismatch(spec, body, headers), false);
    for (const badBody of [body.replace('"count":0', '"count":1'), '{"error":"query_failed"}', body + " ",
      body.replace('"status":"ok"', '"status":"warn"'), body.replace(id, "wrong-id")]) {
      assert.equal(healthDiagnosticBodyContractMismatch(spec, badBody, headers), true);
    }
    for (const badHeaders of [
      { get: name => name === "cache-control" ? "public" : headers.get(name) },
      { get: name => name === "content-type" ? "text/html" : headers.get(name) },
      { get: () => null },
    ]) assert.equal(healthDiagnosticBodyContractMismatch(spec, body, badHeaders), true);
    const invalid = { [field]: { kind: "invalid", expectedD1Statements: 1, expectedD1PerQueryRows: [1] } };
    assert.equal(healthDiagnosticBodyContractMismatch(invalid, '{"error":"not_found"}', headers), false);
    assert.equal(healthDiagnosticBodyContractMismatch(invalid, body, headers), true);
    assert.equal(healthDiagnosticBodyContractMismatch(spec, body, headers), false);
    assert.deepEqual(spec[field], expected);
  }
  assert.equal(healthDiagnosticBodyContractMismatch({}, "{}", headers), true);
  assert.equal(healthDiagnosticBodyContractMismatch({ expectLikeCountDrift: {}, expectReservationGroupUserMix: {} }, "{}", headers), true);
});

// Exact CURRENT-only D1 vectors for the isolated, deterministic fixture.
// The two like-count queries are sequential; notification reads use
// Promise.all and may appear in either order. This is diagnostic only.
function currentCombinedHealthReceiptMismatch(scenarioId, kind, receipt) {
  if (!["normal", "limit", "zero"].includes(kind)) return true;
  let expected;
  if (scenarioId === LIKE_COUNT_DRIFT_SCENARIO_ID) {
    // 11 boundary videos (10 positive stored), six X-like groups;
    // zero control updates stored counts to the X-like group counts.
    expected = kind === "normal" ? [1, 130, 126]
      : kind === "limit" ? [1, 517, 506] : [1, 126, 126];
  } else if (scenarioId === NOTIFICATION_FAILED_VOLUME_SCENARIO_ID) {
    expected = kind === "zero" ? [1, 0, 1] : [1, 1, 10];
  } else if (scenarioId === RESERVATION_GROUP_USER_MIX_SCENARIO_ID) {
    expected = [1, kind === "normal" ? 19 : kind === "limit" ? 500 : 0];
  } else return true;
  const rows = receipt?.d1PerQueryRows;
  if (!Array.isArray(rows) || receipt.d1 !== expected.length || rows.length !== expected.length
    || !expected.every((_, i) => Object.hasOwn(rows, i) && Number.isSafeInteger(rows[i]) && rows[i] >= 0)
    || rows[0] !== 1 || receipt.d1RowsReturned !== expected.reduce((sum, n) => sum + n, 0)) return true;
  const actual = scenarioId === NOTIFICATION_FAILED_VOLUME_SCENARIO_ID
    ? [rows[0], ...rows.slice(1).sort((a, b) => a - b)] : rows;
  return !expected.every((n, i) => actual[i] === n);
}

test("MIG-0639 / MIG-0626 U06: exact CURRENT D1 vectors distinguish all fixture phases", () => {
  const cases = [
    [LIKE_COUNT_DRIFT_SCENARIO_ID, "normal", [1, 130, 126]],
    [LIKE_COUNT_DRIFT_SCENARIO_ID, "limit", [1, 517, 506]],
    [LIKE_COUNT_DRIFT_SCENARIO_ID, "zero", [1, 126, 126]],
    [NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, "normal", [1, 1, 10]],
    [NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, "limit", [1, 1, 10]],
    [NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, "zero", [1, 0, 1]],
    [RESERVATION_GROUP_USER_MIX_SCENARIO_ID, "normal", [1, 19]],
    [RESERVATION_GROUP_USER_MIX_SCENARIO_ID, "limit", [1, 500]],
    [RESERVATION_GROUP_USER_MIX_SCENARIO_ID, "zero", [1, 0]],
  ];
  for (const [id, kind, vector] of cases) {
    const make = (rows = vector) => ({ d1: rows.length, d1PerQueryRows: [...rows],
      d1RowsReturned: rows.reduce((sum, n) => sum + n, 0) });
    const good = make();
    assert.equal(currentCombinedHealthReceiptMismatch(id, kind, good), false);
    assert.equal(currentCombinedHealthReceiptMismatch(id, "invalid", good), true);
    assert.equal(currentCombinedHealthReceiptMismatch("unknown", kind, good), true);
    const bounded = make([1, kind === "zero" ? 1 : 5]);
    assert.equal(currentCombinedHealthReceiptMismatch(id, kind, bounded), true);
    const corruptions = [
      r => { r.d1++; },
      r => { r.d1RowsReturned++; },
      r => { r.d1PerQueryRows[0] = 0; r.d1PerQueryRows[1]++; },
      r => { delete r.d1PerQueryRows[1]; },
      r => { r.d1PerQueryRows[1] = NaN; },
      r => { r.d1PerQueryRows[1] = Infinity; },
      r => { r.d1PerQueryRows[1] = String(r.d1PerQueryRows[1]); },
      r => { r.d1PerQueryRows[1]++; r.d1RowsReturned++; },
      r => { r.d1PerQueryRows.push(0); r.d1++; },
    ];
    for (const corrupt of corruptions) {
      const r = make();
      corrupt(r);
      assert.equal(currentCombinedHealthReceiptMismatch(id, kind, r), true);
    }
    if (vector.length === 3) {
      const swapped = make([vector[0], vector[2], vector[1]]);
      const before = [...swapped.d1PerQueryRows];
      assert.equal(currentCombinedHealthReceiptMismatch(id, kind, swapped),
        id !== NOTIFICATION_FAILED_VOLUME_SCENARIO_ID && vector[1] !== vector[2]);
      assert.deepEqual(swapped.d1PerQueryRows, before);
      if (id === LIKE_COUNT_DRIFT_SCENARIO_ID) {
        // A plausible larger total or the same total distributed across
        // different queries is not proof that CURRENT ran this fixture.
        const sameTotal = make([vector[0], vector[1] + 1, vector[2] - 1]);
        assert.equal(currentCombinedHealthReceiptMismatch(id, kind, sameTotal), true);
      }
    }
  }
});

// Reconcile the actual local recorder transcript with the independent D1
// receipt for the opt-in read-only diagnostic routes. Never log raw entries.
function combinedHealthReadTranscriptMismatch(receipt) {
  try {
    const script = receipt?.script, expected = receipt?.d1PerQueryRows;
    if (!Array.isArray(script) || !Array.isArray(expected) ||
        !Number.isSafeInteger(receipt.d1) || receipt.d1 < 0 ||
        expected.length !== receipt.d1) return true;
    const actual = [];
    for (let i = 0; i < script.length; i++) {
      if (!Object.hasOwn(script, i)) return true;
      const entry = script[i];
      const identity = JSON.parse(entry.identity);
      if (!Array.isArray(identity) || identity[0] !== "array" || !Array.isArray(identity[1])) return true;
      const parts = identity[1], tag = parts[0];
      if (!Array.isArray(tag) || tag.length !== 2 || tag[0] !== "string") return true;
      const kind = tag[1];
      // Captured host inputs are not D1 executions. Only the recorder's
      // known input kinds may appear between diagnostic reads.
      if (["input.Date.now", "input.randomUUID", "input.Date.construct", "input.Date.call"].includes(kind)) {
        if (parts.length !== 2 || parts[1]?.[0] !== "array") return true;
        continue;
      }
      if (!["d1.first", "d1.all", "d1.raw"].includes(kind) ||
          parts.length !== 4 || parts[1]?.[0] !== "string" ||
          parts[2]?.[0] !== "array" || parts[3]?.[0] !== "array" ||
          !Object.hasOwn(entry, "result")) return true;
      // Match recorded result shape independently of the recorder's
      // counters. This is an adapter receipt check, not a SQL write audit.
      const result = entry.result;
      if (kind === "d1.first") {
        if (result !== null && (!result || typeof result !== "object" || Array.isArray(result))) return true;
        actual.push(result === null ? 0 : 1);
      } else {
        const rows = kind === "d1.raw" ? result : result?.results;
        if (!Array.isArray(rows)) return true;
        for (let j = 0; j < rows.length; j++) {
          if (!Object.hasOwn(rows, j) || !rows[j] || typeof rows[j] !== "object" ||
              Array.isArray(rows[j]) !== (kind === "d1.raw")) return true;
        }
        actual.push(rows.length);
      }
    }
    return actual.length !== receipt.d1 ||
      actual.some((n, i) => !Object.hasOwn(expected, i) || n !== expected[i]) ||
      actual.reduce((sum, n) => sum + n, 0) !== receipt.d1RowsReturned;
  } catch {
    return true;
  }
}

test("MIG-0639 / MIG-0626 U06: diagnostic recorder read transcript matches the row receipt", () => {
  const entry = (kind, result) => ({
    identity: replayIdentity(kind.startsWith("input.") ? [kind, []] : [kind, "SELECT test", [], []]),
    result,
  });
  const make = (script, vector) => ({
    script, d1: vector.length, d1PerQueryRows: vector,
    d1RowsReturned: vector.reduce((sum, n) => sum + n, 0),
  });
  const session = entry("d1.first", { id: "synthetic" });
  const input = entry("input.Date.now", 100);
  const rows = entry("d1.raw", [[1], [2], [3], [4], [5]]);
  const summary = entry("d1.all", { results: [{ count: 0 }] });
  const empty = entry("d1.raw", []);
  for (const [script, vector] of [
    [[session, input, rows], [1, 5]],
    [[input, session, summary, empty], [1, 1, 0]],
    [[session, summary], [1, 1]],
    [[session], [1]],
    [[session, entry("d1.first", null)], [1, 0]],
  ]) {
    const receipt = make(script, vector);
    assert.equal(combinedHealthReadTranscriptMismatch(receipt), false);
    const corrupt = [
      { ...receipt, script: undefined },
      { ...receipt, script: [...script, entry("r2.get", null)] },
      { ...receipt, script: [...script, entry("d1.run", { results: [] })] },
      { ...receipt, script: [...script, entry("d1.batch", [])] },
      { ...receipt, script: [...script, { identity: "bad", result: null }] },
      { ...receipt, script: [...script, entry("input.unknown", 0)] },
      { ...receipt, script: script.slice(0, -1) },
      { ...receipt, d1: receipt.d1 + 1 },
      { ...receipt, d1RowsReturned: receipt.d1RowsReturned + 1 },
      { ...receipt, d1PerQueryRows: [...vector, 0] },
      { ...receipt, d1PerQueryRows: vector.map((n, i) => i === 0 ? String(n) : n) },
      { ...receipt, d1PerQueryRows: [ , ...vector.slice(1)] },
      { ...receipt, script: [ , ...script.slice(1)] },
    ];
    // An input-only final record need not change D1 accounting; all test
    // scripts above end with a D1 read.
    for (const bad of corrupt) assert.equal(combinedHealthReadTranscriptMismatch(bad), true);
  }
  const mismatch = [
    make([session, entry("d1.raw", [{ count: 5 }])], [1, 1]),
    make([session, entry("d1.raw", [, [1]])], [1, 2]),
    make([session, entry("d1.all", { results: [[5]] })], [1, 1]),
    make([session, entry("d1.all", { results: null })], [1, 0]),
    make([entry("d1.first", false)], [1]),
    make([{ identity: session.identity }], [1]),
    make([{ ...session, identity: replayIdentity(["d1.first", "SELECT test"]) }], [1]),
    make([session, rows, summary], [1, 1, 5]),
  ];
  for (const receipt of mismatch) assert.equal(combinedHealthReadTranscriptMismatch(receipt), true);
  assert.equal(combinedHealthReadTranscriptMismatch(null), true);
});

// Explicit combined-source diagnostic. #456 alone intentionally does not
// mount #505's bounded candidates; CURRENT must not pass bounded mode.
// Run only in a disposable combined checkout with the selected route mapping
// reviewed/approved separately. No Workerd, remote bindings or CPU verdict.
test("MIG-0639 / MIG-0626 U06: combined-checkout actual bounded route recorder preflight", { skip: process.env.FLAMENODE_BENCH_COMBINED_MIG0626 !== "1" }, async () => {
  const plan = { adminToken: "mig0626-combined-local-preflight" };
  const control = process.env.FLAMENODE_BENCH_COMBINED_MIG0626_EXPECT_CURRENT ?? "0";
  assert.ok(control === "0" || control === "1", "combined preflight mode must be 0 or 1");
  const expectCurrent = control === "1";
  const scenarios = [buildAdminLikeCountDriftScenario(),
    buildAdminNotificationFailedVolumeScenario(), buildAdminReservationGroupUserMixScenario()];
  // One fresh migrated in-memory target per check prevents the fixtures from
  // affecting another check. This gate runs before any native CPU campaign.
  for (const scenario of scenarios) {
    const target = await createInprocTarget(plan);
    try {
      const kinds = ["normal", "limit", ...(scenario.diagnosticControls?.zero ? ["zero"] : []),
        "normal", "invalid"];
      for (const [i, kind] of kinds.entries()) {
        const spec = kind === "zero" ? scenario.diagnosticControls.zero()
          : scenario.kinds[kind](i, "combined-preflight");
        const label = scenario.id + "/" + kind + "/" + i;
        if (spec.setup) await target.exec(spec.setup);
        const receipt = await target.recordForReplay(spec, { verifyHealthDiagnosticBody: true });
        const expected = spec.fixtureReceipt;
        // Check only fixed safe fields; never print the replay SQL/rows,
        // credentials or any response bodies on assertion failure.
        assert.equal(receipt.status, expected.expectedStatus, label + " HTTP status");
        assert.equal(receipt.healthDiagnosticBodyMismatch, false, label + " independent private HTTP contract");
        assert.equal(combinedHealthReadTranscriptMismatch(receipt), false, label + " recorded D1 read transcript");
        // Explicit CURRENT negative control must fail for the intended D1
        // receipt, not merely fail on startup/fixture/HTTP/import errors.
        // Exercise every route and repeat the normal seed after the limit.
        if (expectCurrent && kind !== "invalid") {
          assert.equal(currentCombinedHealthReceiptMismatch(scenario.id, kind, receipt), false,
            label + " exact CURRENT D1 execution vector and total");
          assert.equal(receipt.responseBodyMismatch, true, label + " bounded receipt rejects CURRENT");
          continue;
        }
        assert.equal(receipt.d1, expected.expectedD1Statements, label + " D1 executions");
        assert.deepEqual(receipt.d1PerQueryRows, expected.expectedD1PerQueryRows, label + " D1 returned rows");
        assert.equal(receipt.d1RowsReturned, expected.expectedD1RowsReturned, label + " D1 total rows");
        assert.equal(receipt.responseBodyMismatch, false, label + " exact private response");
      }
    } finally {
      await target.close();
    }
  }
});


test("MIG-0639: raw JSON receipts reject same-size contradictory aggregates", () => {
  const samples = [
    { kind: "normal", cpuMs: 1, status: 200, unexpected: false, bytes: 10, d1: 0 },
    { kind: "normal", cpuMs: 3, status: 200, unexpected: false, bytes: 20, d1: 2 },
    { kind: "normal", cpuMs: NaN, status: 503, unexpected: true, bytes: -1, d1: null },
    { kind: "limit", cpuMs: 2, status: 200, unexpected: false, bytes: 30, d1: 1 },
    { kind: "cold", cpuMs: 40, status: 200, unexpected: false, bytes: 0, d1: 0 },
  ];
  const make = () => ({ id: "A", runtimeClass: "S2",
    samples, agg: aggregate(samples, { runtimeClass: "S2", resolutionMs: 0.1 }) });
  assert.doesNotThrow(() => createBenchmarkJsonReport({}, [make()]));
  for (const mutate of [
    r => { r.agg.kinds.normal.p50 += 1; },
    r => { r.agg.kinds.normal.p95 += 1; },
    r => { r.agg.kinds.normal.p99 += 1; },
    r => { r.agg.kinds.normal.max += 1; },
    r => { r.agg.kinds.normal.n += 1; r.agg.kinds.normal.invalidCpuSamples -= 1; },
    r => { r.agg.kinds.normal.unexpectedStatus = 0; },
    r => { r.agg.kinds.normal.meetsMinSamples = true; },
    r => { r.agg.kinds.normal.maxBytes = 20; },
    r => { r.agg.kinds.normal.maxD1Statements = 2; },
    r => { r.agg.kinds.normal.maxBytesCoverage.completeSamples += 1; },
    r => { r.agg.kinds.normal.maxD1StatementsCoverage.missingSamples -= 1; },
    r => { r.agg.kinds.normal.maxBytesCoverage.invalidSamples = -1; },
    r => { r.agg.kinds.limit.maxBytes = 29; },
    r => { r.agg.kinds.cold.maxD1Statements = null; },
    r => { r.agg.overallMax = r.agg.coldMax; },
    r => { r.agg.coldMax = r.agg.overallMax; },
    r => { r.samples = samples.map((sample, i) => i === 0 ? { ...sample, cpuMs: 2 } : sample); },
    r => { r.samples = samples.map((sample, i) => i === 3 ? { ...sample, bytes: 31 } : sample); },
  ]) {
    const result = make();
    mutate(result);
    assert.throws(() => createBenchmarkJsonReport({}, [result]), /aggregate (receipt values|maxima) differ/);
  }
  // Missing empty standard kinds used to pass count/maxima checks.
  for (const runtimeClass of ["S2", "S3", "S4"]) {
    const stopped = () => ({ id: "STOPPED", runtimeClass, samples: [],
      agg: aggregate([], { runtimeClass, resolutionMs: 0.1 }), notMeasuredReason: "STOP_BASELINE" });
    const named = () => {
      const samples = [{ kind: "scheduled-warm", cpuMs: 1, status: 200, bytes: 0, d1: 0 }];
      return { id: "NAMED", runtimeClass, samples,
        agg: aggregate(samples, { runtimeClass, resolutionMs: 0.1 }) };
    };
    for (const factory of [stopped, named]) {
      assert.doesNotThrow(() => createBenchmarkJsonReport({}, [factory()]));
      for (const kind of KINDS) {
        const r = factory();
        delete r.agg.kinds[kind];
        assert.throws(() => createBenchmarkJsonReport({}, [r]), /kind missing from aggregate/);
      }
      const extra = factory();
      extra.agg.kinds["unexpected-warm"] = { ...extra.agg.kinds.limit };
      assert.throws(() => createBenchmarkJsonReport({}, [extra]), /unexpected aggregate kind/);
      for (const mutate of [
        r => { r.runtimeClass = runtimeClass === "S2" ? "S3" : "S2"; },
        r => { r.agg.budgetMs += 1; },
        r => { r.agg.runtimeClass = "unknown"; },
        r => { r.agg.runtimeClass = "toString"; },
      ]) {
        const r = factory();
        mutate(r);
        assert.throws(() => createBenchmarkJsonReport({}, [r]), /aggregate runtime budget differs/);
      }
      const absent = factory();
      absent.expectedWarmKinds = ["realtime-warm"];
      assert.doesNotThrow(() => createBenchmarkJsonReport({}, [absent]));
    }
  }
  // Not-measured is an explicit absence of observations, not a label that
  // can coexist with measured or warmup receipts or contradictory metadata.
  const makeStopped = () => ({ id: "STOPPED", runtimeClass: "S2", samples: [],
    agg: aggregate([], { runtimeClass: "S2", resolutionMs: 0.1 }), notMeasuredReason: "STOP_BASELINE" });
  const makeMeasured = () => ({ id: "MEASURED", runtimeClass: "S2", samples,
    agg: aggregate(samples, { runtimeClass: "S2", resolutionMs: 0.1 }) });
  const meta = { measuredScenarioCount: 1, selectedPlanComplete: false,
    notMeasuredScenarios: ["STOPPED"] };
  assert.doesNotThrow(() => createBenchmarkJsonReport(meta, [makeMeasured(), makeStopped()]));
  for (const mutate of [
    r => { r.notMeasuredReason = "STOP_BASELINE"; },
    r => { r.notMeasuredReason = ""; },
    r => { r.notMeasuredReason = null; },
    r => { r.notMeasuredReason = false; },
  ]) {
    const r = makeMeasured();
    mutate(r);
    assert.throws(() => createBenchmarkJsonReport({}, [r]), /contradictory unmeasured scenario/);
  }
  for (const mutate of [
    r => { r.id = "BASELINE"; },
    r => { r.standardWarmupReceipts = [{ kind: "normal", cpuMs: 1 }]; },
    r => { r.standardWarmupReceipts = null; },
  ]) {
    const r = makeStopped();
    mutate(r);
    assert.throws(() => createBenchmarkJsonReport({}, [r]), /contradictory unmeasured scenario/);
  }
  for (const patch of [
    { measuredScenarioCount: 2 }, { measuredScenarioCount: "1" },
    { selectedPlanComplete: true }, { selectedPlanComplete: 0 },
    { notMeasuredScenarios: [] }, { notMeasuredScenarios: ["MEASURED"] },
    { notMeasuredScenarios: new Array(1) }, { notMeasuredScenarios: null },
  ]) assert.throws(() => createBenchmarkJsonReport({ ...meta, ...patch },
    [makeMeasured(), makeStopped()]), /campaign completion receipts differ/);
  const secondStopped = { ...makeStopped(), id: "SECOND" };
  assert.doesNotThrow(() => createBenchmarkJsonReport({ measuredScenarioCount: 0,
    selectedPlanComplete: false, notMeasuredScenarios: ["STOPPED", "SECOND"] }, [makeStopped(), secondStopped]));
  assert.throws(() => createBenchmarkJsonReport({ notMeasuredScenarios: ["SECOND", "STOPPED"] },
    [makeStopped(), secondStopped]), /campaign completion receipts differ/);
  assert.doesNotThrow(() => createBenchmarkJsonReport({ measuredScenarioCount: 1,
    selectedPlanComplete: true, notMeasuredScenarios: [] }, [makeMeasured()]));
  // CLI metadata must agree with a freshly recomputed baseline preflight.
  // Inventory order differs from planned execution order, and a stopped
  // baseline-only campaign has no remaining unmeasured route.
  const makeCampaign = (cpu, { warmupInvalid = false, baselineOnly = false,
    preflightResolution = 0.1, finalResolution = preflightResolution } = {}) => {
    const measured = id => ({ id, runtimeClass: "S2",
      samples: WARM_KINDS.flatMap(kind => Array.from({ length: MIN_SAMPLES }, () =>
        ({ kind, cpuMs: cpu, status: 200, unexpected: false, bytes: 0, d1: 0 }))),
      standardWarmupReceipts: [] });
    const baseline = measured("BASELINE");
    if (warmupInvalid) baseline.standardWarmupReceipts.push({ kind: "normal", status: 200, cpuMs: 1, unexpected: false });
    const opts = { resolutionMs: preflightResolution, standardWarmupCount: 0, measuredCount: MIN_SAMPLES };
    const preflight = evaluateBaselinePreflight(baseline, opts);
    if (!preflight.stopReason) baseline.samples.push({ kind: "cold", cpuMs: 10, status: 200, bytes: 0, d1: 0 });
    const route = id => preflight.stopReason
      ? createUnmeasuredScenarioResult({ id, runtimeClass: "S2" }, preflight.stopReason)
      : measured(id);
    const results = baselineOnly ? [baseline] : [route("A"), baseline, route("B")];
    const evidence = applyBudgetVerdicts(results, { ...opts, resolutionMs: finalResolution });
    const meta = { scenarioExecutionOrder: baselineOnly ? ["BASELINE"] : ["BASELINE", "A", "B"],
      samplesPerKind: MIN_SAMPLES, warmupDiscarded: 0, resolutionMs: finalResolution,
      baselinePreflightResolutionMs: preflightResolution,
      baselineGateStopReason: preflight.stopReason, baselineGateStoppedEarly: preflight.stopReason !== null,
      ...evidence };
    return { meta, results };
  };
  for (const factory of [() => makeCampaign(1), () => makeCampaign(3.9),
    () => makeCampaign(1, { warmupInvalid: true }), () => makeCampaign(4, { baselineOnly: true })]) {
    const ok = factory();
    assert.doesNotThrow(() => createBenchmarkJsonReport(ok.meta, ok.results));
    for (const patch of [
      { baselineGateStopReason: "invented" }, { baselineGateStoppedEarly: !ok.meta.baselineGateStoppedEarly },
      { noiseFloorMs: 99 }, { baselineColdMaxMs: 99 }, { baselineUpperBoundMs: 99 },
      { quietBaseline: !ok.meta.quietBaseline },
    ]) assert.throws(() => createBenchmarkJsonReport({ ...ok.meta, ...patch }, ok.results),
      /baseline preflight receipts differ/);
    for (const patch of [
      { scenarioExecutionOrder: [] }, { scenarioExecutionOrder: new Array(ok.results.length) },
      { scenarioExecutionOrder: ["A", "BASELINE", "B"] }, { samplesPerKind: 0 },
      { samplesPerKind: "50" },
    ]) assert.throws(() => createBenchmarkJsonReport({ ...ok.meta, ...patch }, ok.results),
      /campaign execution order or counts differ/);
  }
  // A valid initial preflight followed by a coarser warm/cold sample must
  // export the diagnostic observations instead of falsely rewriting history.
  for (const finalResolution of [0.2, 2.999, 3, 5]) {
    const late = makeCampaign(1, { finalResolution });
    assert.equal(late.meta.baselineGateStoppedEarly, false);
    assert.equal(late.meta.baselineGateStopReason, null);
    assert.equal(late.meta.quietBaseline, finalResolution < 3);
    assert.equal(late.results[0].agg.verdict, finalResolution < 3 ? "PASS" : "STOP_BASELINE");
    const exported = createBenchmarkJsonReport(late.meta, late.results);
    assert.equal(exported.meta.baselinePreflightResolutionMs, 0.1);
    assert.equal(exported.meta.resolutionMs, finalResolution);
    assert.equal(exported.results[0].agg.verdict, late.results[0].agg.verdict);
    assert.equal(exported.results[0].samplesByKind.normal.length, MIN_SAMPLES);
    for (const bad of [null, "0.1", -1, NaN, Infinity, finalResolution + 1]) {
      assert.throws(() => createBenchmarkJsonReport({ ...late.meta,
        baselinePreflightResolutionMs: bad }, late.results), /baseline preflight resolution differs/);
    }
    if (finalResolution >= 3) {
      assert.throws(() => createBenchmarkJsonReport({ ...late.meta,
        baselinePreflightResolutionMs: finalResolution }, late.results), /baseline preflight receipts differ/);
      assert.throws(() => createBenchmarkJsonReport({ ...late.meta,
        quietBaseline: true }, late.results), /baseline preflight receipts differ/);
    }
  }
  // Historical v1 receipts without the new field still use the former
  // final-resolution-only reconciliation; they cannot claim an invented stop.
  const legacy = makeCampaign(1);
  delete legacy.meta.baselinePreflightResolutionMs;
  assert.doesNotThrow(() => createBenchmarkJsonReport(legacy.meta, legacy.results));
  const legacyLate = makeCampaign(1, { finalResolution: 3 });
  delete legacyLate.meta.baselinePreflightResolutionMs;
  assert.throws(() => createBenchmarkJsonReport(legacyLate.meta, legacyLate.results), /baseline preflight receipts differ/);

  const stopped = makeCampaign(4);
  stopped.results[0].notMeasuredReason = "wrong-stop-reason";
  assert.throws(() => createBenchmarkJsonReport(stopped.meta, stopped.results), /baseline preflight receipts differ/);
  const falseStop = makeCampaign(1);
  falseStop.results[0] = createUnmeasuredScenarioResult({ id: "A", runtimeClass: "S2" }, "STOP_BASELINE");
  applyBudgetVerdicts(falseStop.results, { resolutionMs: 0.1, standardWarmupCount: 0, measuredCount: MIN_SAMPLES });
  assert.throws(() => createBenchmarkJsonReport(falseStop.meta, falseStop.results), /baseline preflight receipts differ/);
  const duplicate = makeCampaign(1);
  duplicate.results[2].id = "A";
  duplicate.meta.scenarioExecutionOrder = ["BASELINE", "A", "A"];
  assert.throws(() => createBenchmarkJsonReport(duplicate.meta, duplicate.results), /campaign execution order or counts differ/);
  const empty = { id: "STOPPED", runtimeClass: "S2", samples: [],
    agg: aggregate([], { runtimeClass: "S2", resolutionMs: 0.1 }), notMeasuredReason: "STOP_BASELINE" };
  assert.doesNotThrow(() => createBenchmarkJsonReport({}, [empty]));
});

test("MIG-0639: JSON report reconciles declared warmup receipts and named modes", () => {
  const kinds = [...WARM_KINDS, "scheduled-warm", "realtime-warm"];
  const make = (count = 2, named = true, mutate = () => {}) => {
    const expectedWarmKinds = named ? kinds.slice(WARM_KINDS.length) : [];
    const standardWarmupReceipts = [...WARM_KINDS, ...expectedWarmKinds].flatMap((kind, i) =>
      Array.from({ length: count }, (_, j) => ({ kind, status: 200, cpuMs: i + j / 10,
        unexpected: false, privateValue: "DO-NOT-EXPORT" })));
    const result = { id: "BASELINE", runtimeClass: "S2", samples: [], expectedWarmKinds, standardWarmupReceipts };
    mutate(result);
    applyBudgetVerdicts([result], { resolutionMs: 0.1, standardWarmupCount: count });
    return result;
  };
  const meta = { warmupDiscarded: 2 };
  const healthy = make();
  const json = JSON.stringify(createBenchmarkJsonReport(meta, [healthy]));
  assert.equal(json.includes("DO-NOT-EXPORT"), false);
  assert.equal(healthy.agg.standardWarmupEvidence.valid, true);
  assert.equal(healthy.agg.standardWarmupEvidence.receipts.length, 10);
  assert.doesNotThrow(() => createBenchmarkJsonReport({}, [healthy]));
  for (const corrupt of [
    r => { r.agg.standardWarmupEvidence.valid = false; },
    r => { r.agg.standardWarmupEvidence.expectedPerKind = 3; },
    r => { delete r.agg.standardWarmupEvidence; },
    r => { delete r.agg.standardWarmupEvidence.receipts[0]; },
    r => { r.agg.standardWarmupEvidence.receipts.reverse(); },
    r => { r.agg.standardWarmupEvidence.receipts[0].cpuMs = 99; },
    r => { r.agg.standardWarmupEvidence.receipts[0].status = 201; },
    r => { r.agg.standardWarmupEvidence.receipts[0].unexpected = true; },
    r => { r.agg.standardWarmupEvidence.receipts[0].kind = "limit"; },
    r => { r.agg.standardWarmupEvidence.receipts[0].extra = 1; },
    r => { r.standardWarmupReceipts[0].cpuMs = 99; },
    r => { r.standardWarmupReceipts.reverse(); },
    r => { r.expectedWarmKinds.pop(); },
  ]) {
    const result = make();
    corrupt(result);
    assert.throws(() => createBenchmarkJsonReport(meta, [result]), /aggregate warmup receipts differ/);
  }
  for (const badCount of [null, undefined, -1, NaN, Infinity, 1.5, "2"]) {
    assert.throws(() => createBenchmarkJsonReport({ warmupDiscarded: badCount }, [make()]), /invalid declared warmup count/);
  }
  assert.throws(() => createBenchmarkJsonReport({ warmupDiscarded: 3 }, [make()]), /aggregate warmup receipts differ/);
  for (const mutate of [
    r => { r.standardWarmupReceipts.pop(); },
    r => { delete r.standardWarmupReceipts[0]; },
    r => { r.standardWarmupReceipts[0].cpuMs = NaN; },
    r => { r.standardWarmupReceipts[0].status = 0; },
    r => { r.standardWarmupReceipts[0].unexpected = "false"; },
    r => { r.standardWarmupReceipts.reverse(); },
    r => { r.standardWarmupReceipts = []; },
  ]) {
    const result = make(2, true, mutate);
    assert.equal(result.agg.standardWarmupEvidence.valid, false);
    assert.doesNotThrow(() => createBenchmarkJsonReport(meta, [result]));
    result.agg.standardWarmupEvidence.valid = true;
    assert.throws(() => createBenchmarkJsonReport(meta, [result]), /aggregate warmup receipts differ/);
  }
  const noWarmups = make(0, false);
  assert.equal(noWarmups.agg.standardWarmupEvidence.valid, true);
  assert.doesNotThrow(() => createBenchmarkJsonReport({ warmupDiscarded: 0 }, [noWarmups]));
  const skipped = createUnmeasuredScenarioResult({ id: "SKIPPED", runtimeClass: "S2",
    warmModes: { "scheduled-warm": {} } }, "STOP_BASELINE");
  applyBudgetVerdicts([skipped], { resolutionMs: 0.1, standardWarmupCount: 2 });
  assert.equal(skipped.agg.standardWarmupEvidence.valid, false);
  assert.doesNotThrow(() => createBenchmarkJsonReport(meta, [skipped]));
});

test("MIG-0639: JSON report checks original D1 row totals, coverage and ordered vectors", () => {
  const kinds = ["normal", "limit", "invalid", "cold", "scheduled-warm", "realtime-warm"];
  for (const kind of kinds) {
    const make = (samples) => ({
      id: "ROW-EVIDENCE", runtimeClass: "S2", samples,
      agg: aggregate(samples, { runtimeClass: "S2", resolutionMs: 0.1 }),
    });
    const sample = (values = {}) => ({ kind, cpuMs: 1, status: 200,
      unexpected: false, bytes: 10, d1: 2, ...values });
    const valid = () => make([
      sample({ d1RowsReturned: 4, d1PerQueryRows: [1, 3] }),
      sample({ d1RowsReturned: 2, d1PerQueryRows: [2, 0] }),
    ]);
    const good = valid();
    const reported = createBenchmarkJsonReport({}, [good]);
    assert.equal(reported.meta.sampleEvidenceVersion, 1);
    assert.deepEqual(reported.results[0].agg.kinds[kind].d1RowsReturned,
      { min: 2, median: 2, max: 4, total: 6 });
    for (const corrupt of [
      r => { r.agg.kinds[kind].d1RowsReturned.min = 1; },
      r => { r.agg.kinds[kind].d1RowsReturned.median = 3; },
      r => { r.agg.kinds[kind].d1RowsReturned.max = 5; },
      r => { r.agg.kinds[kind].d1RowsReturned.total = 7; },
      r => { r.agg.kinds[kind].d1RowsReturned = null; },
      r => { r.agg.kinds[kind].d1ReturnedRowsCoverage.completeSamples -= 1; },
      r => { r.agg.kinds[kind].d1ReturnedRowsCoverage.missingSamples += 1; },
      r => { r.agg.kinds[kind].d1ReturnedRowsCoverage.invalidSamples += 1; },
      r => { r.agg.kinds[kind].d1ReturnedRowsCoverage.totalOverflow = true; },
      r => { r.agg.kinds[kind].d1PerQueryRowsBySample[0] = [3, 1]; },
      r => { r.agg.kinds[kind].d1PerQueryRowsBySample[0] = [4]; },
      r => { delete r.agg.kinds[kind].d1PerQueryRowsBySample[0]; },
      r => { r.samples[0] = { ...r.samples[0], d1RowsReturned: 5 }; },
      r => { r.samples[0] = { ...r.samples[0], d1PerQueryRows: [3, 1] }; },
      r => { r.samples[0].d1PerQueryRows.reverse(); },
      r => { r.agg.kinds[kind].d1PerQueryRowsBySample[0].reverse(); },
      r => { r.samples[0].d1PerQueryRows.splice(0, 2, 2, 2); },
      r => { r.agg.kinds[kind].d1PerQueryRowsBySample[0].splice(0, 2, 0, 4); },
    ]) {
      const r = valid();
      corrupt(r);
      assert.throws(() => createBenchmarkJsonReport({}, [r]), /aggregate D1 row receipts differ/, kind);
    }
    // A report with invalid/missing raw receipts is legitimate diagnostic
    // evidence, as long as it does not invent complete coverage or row sums.
    for (const values of [
      {},
      { d1RowsReturned: null, d1PerQueryRows: [1] },
      { d1RowsReturned: 4, d1PerQueryRows: [3] },
      { d1RowsReturned: 4, d1PerQueryRows: [4, NaN] },
      { d1RowsReturned: 4, d1PerQueryRows: [4, ,] },
      { d1RowsReturned: 0, d1PerQueryRows: [] },
    ]) {
      const r = make([sample(values)]);
      assert.doesNotThrow(() => createBenchmarkJsonReport({}, [r]), kind);
    }
    // Missing and invalid vector entries retain their exact diagnostic
    // shape, while the aggregate and observation arrays are independent.
    for (const vector of [[1, 3], [4, NaN], [4, ,], [4, undefined], []]) {
      const detached = make([sample({ d1RowsReturned: 4, d1PerQueryRows: vector })]);
      const snapshot = detached.agg.kinds[kind].d1PerQueryRowsBySample[0];
      assert.equal(snapshot === vector, false, kind);
      assert.equal(snapshot.length, vector.length, kind);
      for (let i = 0; i < vector.length; i++) {
        assert.equal(Object.hasOwn(snapshot, i), Object.hasOwn(vector, i), kind);
        assert.equal(Object.is(snapshot[i], vector[i]), true, kind);
      }
      assert.doesNotThrow(() => createBenchmarkJsonReport({}, [detached]), kind);
    }
    for (const corrupt of [
      r => { r.samples[0].d1PerQueryRows.reverse(); },
      r => { r.agg.kinds[kind].d1PerQueryRowsBySample[0].reverse(); },
    ]) {
      for (const vector of [[4, NaN], [4, ,], [4, undefined]]) {
        const result = make([sample({ d1RowsReturned: 4, d1PerQueryRows: vector })]);
        corrupt(result);
        assert.throws(() => createBenchmarkJsonReport({}, [result]), /aggregate D1 row receipts differ/, kind);
      }
    }
    const invalid = make([sample({ d1RowsReturned: 4, d1PerQueryRows: [4, NaN] })]);
    invalid.agg.kinds[kind].d1PerQueryRowsBySample[0] = [4, null];
    assert.throws(() => createBenchmarkJsonReport({}, [invalid]), /aggregate D1 row receipts differ/, kind);
    const sparse = make([sample({ d1RowsReturned: 4, d1PerQueryRows: [4, ,] })]);
    sparse.agg.kinds[kind].d1PerQueryRowsBySample[0] = [4, undefined];
    assert.throws(() => createBenchmarkJsonReport({}, [sparse]), /aggregate D1 row receipts differ/, kind);
  }
  const empty = { id: "STOPPED", samples: [],
    agg: aggregate([], { runtimeClass: "S2", resolutionMs: 0.1 }), notMeasuredReason: "STOP_BASELINE" };
  assert.doesNotThrow(() => createBenchmarkJsonReport({}, [empty]));
});

test("MIG-0639: CLI JSON reconciles final route verdicts, noise and environment gates", () => {
  const make = ({ baselineCpu = 0.5, routeCpu = 1, mode = "wrangler", d1 = "replay",
    platform = "linux", partial = false, skipCold = false, requestedColdSamples = MIN_SAMPLES,
    warmup = 10, cleanupFailed = false, provenancePassed = true, badRouteWarmup = false,
    named = false, omitNamed = false, arch = "x64", node = "v22.23.5",
    wrangler = mode === "wrangler" ? "4.118.0" : null, samplingUs = 100 } = {}) => {
    const supportsCold = mode === "wrangler";
    let sequence = 0;
    const receipt = (kind, cpuMs) => ({ kind, cpuMs, status: 200, unexpected: false,
      bytes: 2, d1: 0, d1RowsReturned: 0, d1PerQueryRows: [] });
    const measured = (id, cpuMs, namedKinds = []) => ({ id, title: id, runtimeClass: "S2",
      expectedWarmKinds: namedKinds,
      standardWarmupReceipts: [...WARM_KINDS, ...namedKinds].flatMap(kind =>
        Array.from({ length: warmup }, () => receipt(kind, cpuMs))),
      samples: [...WARM_KINDS, ...namedKinds].flatMap(kind =>
        kind === "scheduled-warm" && omitNamed ? [] :
          Array.from({ length: MIN_SAMPLES }, () => receipt(kind, cpuMs))) });
    const baseline = measured("BASELINE", baselineCpu);
    const options = { resolutionMs: 0.1, standardWarmupCount: warmup, measuredCount: MIN_SAMPLES };
    const preflight = evaluateBaselinePreflight(baseline, options);
    const route = preflight.stopReason
      ? createUnmeasuredScenarioResult({ id: "A", runtimeClass: "S2" }, preflight.stopReason)
      : measured("A", routeCpu, named ? ["scheduled-warm"] : []);
    if (badRouteWarmup) route.standardWarmupReceipts[0].unexpected = true;
    const results = [route, baseline];
    const coldSamples = supportsCold && !skipCold && !preflight.stopReason ? requestedColdSamples : 0;
    for (const row of results) for (let i = 0; i < coldSamples; i++) {
      sequence++;
      row.samples.push({ ...receipt("cold", 2), coldGeneration: "b" + sequence,
        coldProcessId: 10, requestOrdinal: 1, isFirstIsolateRequest: true,
        coldRecorder: { threadId: sequence, requestOrdinal: 1 } });
    }
    const evidence = applyBudgetVerdicts(results, options);
    const environment = enforceCpuMeasurementEnvironment(results, { mode, d1, platform,
      only: partial ? ["A"] : null, skipCold, coldSamples: requestedColdSamples, warmup,
      baselineGateStopReason: preflight.stopReason });
    for (const row of results) if (row.id !== "BASELINE" && row.agg.verdict === "PASS") {
      if (cleanupFailed) row.agg.verdict = "STOP_EXCEPTION";
      else if (!provenancePassed) row.agg.verdict = "STOP_PROVENANCE";
    }
    const host = enforceCpuCampaignHostContract(results, environment, {
      arch, nodeVersion: node, wranglerVersion: wrangler, samplingUs });
    const cleanCommit = "a".repeat(40);
    const provenance = benchmarkReportProvenance([], { commit: cleanCommit, worktree: provenancePassed ? "clean" : "dirty" },
      { commit: cleanCommit, worktree: "clean" }, () => ({ status: 0, signal: null, stdout: wrangler }), mode === "wrangler");
    const meta = { scenarioExecutionOrder: ["BASELINE", "A"], samplesPerKind: MIN_SAMPLES,
      warmupDiscarded: warmup, resolutionMs: 0.1, ...evidence, ...provenance,
      baselineGateStopReason: preflight.stopReason, baselineGateStoppedEarly: preflight.stopReason !== null,
      mode: mode === "wrangler" ? `wrangler (--d1 ${d1})` : mode,
      platform: platform + "/" + arch, node, samplingUs,
      cleanupFailed,
      coldSamples, measurementGateInputs: { mode, d1, platform, arch, partial, skipCold, supportsCold,
        requestedColdSamples }, measurementEnvironmentEligible: host.eligible,
      measurementEnvironmentStopReason: host.stopReason,
      hostContractPassed: host.hostContractPassed, hostContractFailures: host.hostContractFailures,
      invalidStandardWarmupScenarios: results.filter(row => !row.notMeasuredReason
        && !row.agg.standardWarmupEvidence.valid).map(row => row.id) };
    return { meta, results };
  };
  const controls = [
    [{}, "PASS"], [{ routeCpu: 8 }, "FAIL"], [{ routeCpu: 6.95 }, "INCONCLUSIVE"],
    [{ baselineCpu: 4 }, "STOP_BASELINE"], [{ badRouteWarmup: true }, "STOP_SAMPLES"],
    [{ named: true }, "PASS"], [{ named: true, omitNamed: true }, "STOP_SAMPLES"],
    [{ mode: "inproc" }, "STOP_PROXY"], [{ d1: "sim" }, "STOP_D1_SIM"],
    [{ platform: "win32" }, "STOP_PLATFORM"], [{ partial: true }, "STOP_PARTIAL"],
    [{ warmup: 9 }, "STOP_WARMUP"], [{ skipCold: true }, "STOP_COLD"],
    [{ requestedColdSamples: 49 }, "STOP_COLD"], [{ cleanupFailed: true }, "STOP_EXCEPTION"],
    [{ provenancePassed: false }, "STOP_PROVENANCE"],
    [{ cleanupFailed: true, provenancePassed: false }, "STOP_EXCEPTION"],
    [{ routeCpu: 8, cleanupFailed: true, provenancePassed: false }, "FAIL"],
    [{ badRouteWarmup: true, partial: true, cleanupFailed: true }, "STOP_SAMPLES"],
    [{ arch: "arm64" }, "STOP_HOST_CONTRACT"],
    [{ node: "v24.0.0" }, "STOP_HOST_CONTRACT"],
    [{ wrangler: "4.118.1" }, "STOP_HOST_CONTRACT"],
    [{ samplingUs: 200 }, "STOP_HOST_CONTRACT"],
    [{ arch: "arm64", cleanupFailed: true }, "STOP_EXCEPTION"],
    [{ arch: "arm64", provenancePassed: false }, "STOP_PROVENANCE"],
    [{ arch: "arm64", routeCpu: 8 }, "FAIL"],
    [{ arch: "arm64", routeCpu: 6.95 }, "INCONCLUSIVE"],
    [{ arch: "arm64", partial: true }, "STOP_PARTIAL"],
  ];
  for (const [opts, verdict] of controls) {
    const { meta, results } = make(opts);
    assert.equal(results[0].agg.verdict, verdict);
    const before = JSON.stringify(results);
    assert.doesNotThrow(() => reconcileBenchmarkCampaignVerdicts(meta, results));
    assert.equal(JSON.stringify(results), before, "report must not mutate original observations");
    const stale = { ...results[0], agg: { ...results[0].agg, verdict: verdict === "PASS" ? "FAIL" : "PASS" } };
    assert.throws(() => reconcileBenchmarkCampaignVerdicts(meta, [stale, results[1]]), /route verdict or noise differs/);
    const wrongNoise = { ...results[0], agg: { ...results[0].agg, noiseMs: 999 } };
    assert.throws(() => reconcileBenchmarkCampaignVerdicts(meta, [wrongNoise, results[1]]), /route verdict or noise differs/);
    assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...meta,
      measurementEnvironmentEligible: !meta.measurementEnvironmentEligible }, results), /environment verdict differs/);
    assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...meta, measurementEnvironmentStopReason: "invented" },
      results), /environment verdict differs/);
    assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...meta, hostContractPassed: !meta.hostContractPassed },
      results), /host contract differs/);
    assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...meta, hostContractFailures: ["invented"] },
      results), /host contract differs/);
  }
  const { meta, results } = make();
  for (const patch of [
    { measurementGateInputs: undefined },
    { measurementGateInputs: { ...meta.measurementGateInputs, partial: "false" } },
    { measurementGateInputs: { ...meta.measurementGateInputs, requestedColdSamples: -1 } },
    { mode: "inproc" }, { platform: "win32/x64" }, { cleanupFailed: undefined },
    { measurementGateInputs: { ...meta.measurementGateInputs, supportsCold: false } },
    { measurementGateInputs: { ...meta.measurementGateInputs, arch: "arm64" } },
    { samplingUs: 0 }, { samplingUs: "100" },
    { reportProvenanceChecksPassed: undefined },
  ]) assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...meta, ...patch }, results), /invalid campaign gate inputs/);
  assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...meta, coldSamples: 49 }, results), /campaign cold count differs/);
  assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...meta, invalidStandardWarmupScenarios: ["A"] },
    results), /invalid warmup summary differs/);
  for (const patch of [
    { worktreeAtStart: "dirty" }, { worktreeAtEnd: "unknown" },
    { commitAtEnd: "b".repeat(40) }, { commit: null },
    { provenanceFailures: ["git-start"] }, { provenanceFailures: undefined },
    { sourceProvenanceScope: "immutable checkout proof" },
    { reportProvenanceChecksPassed: false },
  ]) assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...meta, ...patch }, results), /campaign source provenance differs/);
  for (const patch of [
    { commitAtStart: "invalid" }, { commitAtEnd: undefined },
    { worktreeAtEnd: "unknown-typo" }, { worktreeAtStart: undefined },
    { wrangler: " 4.118.0" }, { wrangler: "" }, { wrangler: "x".repeat(65537) },
  ]) assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...meta, ...patch }, results), /invalid source provenance receipt/);
  const dirty = make({ provenancePassed: false });
  assert.doesNotThrow(() => reconcileBenchmarkCampaignVerdicts(dirty.meta, dirty.results));
  // A stale clean boolean and a simultaneously upgraded PASS must not hide
  // the observed dirty worktree. Preserve diagnostic FAIL and other STOPs.
  const falsePass = { ...dirty.results[0], agg: { ...dirty.results[0].agg, verdict: "PASS" } };
  assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...dirty.meta, reportProvenanceChecksPassed: true },
    [falsePass, dirty.results[1]]), /campaign source provenance differs/);
  const failed = make({ provenancePassed: false, routeCpu: 8 });
  assert.doesNotThrow(() => reconcileBenchmarkCampaignVerdicts(failed.meta, failed.results));
  const proxy = make({ mode: "inproc" });
  assert.throws(() => reconcileBenchmarkCampaignVerdicts({ ...proxy.meta, wrangler: "4.118.0" }, proxy.results),
    /invalid source provenance receipt/);
  assert.throws(() => reconcileBenchmarkCampaignVerdicts(meta, [results[0],
    { ...results[1], agg: { ...results[1].agg, verdict: "PASS" } }]), /route verdict or noise differs/);
});

test("MIG-0639: approved full campaign requires exact MIG-0606 host/toolchain/sampling pins", () => {
  const host = { arch: "x64", nodeVersion: "v22.23.5", wranglerVersion: "4.118.0", samplingUs: 100 };
  const pass = { eligible: true, stopReason: null };
  const verdicts = ["NOISE_FLOOR", "PASS", "FAIL", "INCONCLUSIVE", "STOP_BASELINE",
    "STOP_SAMPLES", "STOP_COLD", "STOP_PROVENANCE", "STOP_EXCEPTION"];
  const rows = () => verdicts.map((verdict, i) => ({
    id: i === 0 ? "BASELINE" : "RH-" + i, samples: [{ cpuMs: 1 }], agg: { verdict },
  }));
  const changes = [
    [{}, []],
    [{arch: "arm64"}, ["host-architecture"]],
    [{arch: undefined}, ["host-architecture"]],
    [{nodeVersion: "v20.19.0"}, ["node-version"]],
    [{nodeVersion: "v24.13.0"}, ["node-version"]],
    [{nodeVersion: "v22.0.0-rc.1"}, ["node-version"]],
    [{nodeVersion: null}, ["node-version"]],
    [{wranglerVersion: "4.117.0"}, ["wrangler-version-pin"]],
    [{wranglerVersion: "4.118.1"}, ["wrangler-version-pin"]],
    [{wranglerVersion: "4.118.0\n4.117.0"}, ["wrangler-version-pin"]],
    [{wranglerVersion: null}, ["wrangler-version-pin"]],
    [{samplingUs: 1}, ["profiler-sampling-us"]],
    [{samplingUs: 200}, ["profiler-sampling-us"]],
    [{samplingUs: "100"}, ["profiler-sampling-us"]],
    [{arch: "arm64", nodeVersion: "v24.0.0", wranglerVersion: "private-marker", samplingUs: 10},
      ["host-architecture", "node-version", "wrangler-version-pin", "profiler-sampling-us"]],
  ];
  for (const [override, failures] of changes) {
    const results = rows();
    const sampleReferences = results.map(r => r.samples);
    const gate = enforceCpuCampaignHostContract(results, pass, {...host, ...override});
    const expected = failures.length ? "STOP_HOST_CONTRACT" : null;
    assert.deepEqual(gate, { eligible: !expected, stopReason: expected,
      hostContractPassed: !expected, hostContractFailures: failures });
    assert.deepEqual(results.map(r => r.agg.verdict),
      verdicts.map(v => v === "PASS" && expected ? expected : v));
    assert.ok(results.every((r,i) => r.samples === sampleReferences[i]));
    assert.equal(JSON.stringify(gate).includes("private-marker"), false);
  }
  for (const stopReason of ["STOP_PROXY", "STOP_PLATFORM", "STOP_D1_SIM", "STOP_PARTIAL", "STOP_WARMUP", "STOP_COLD", "STOP_BASELINE"]) {
    const results = rows();
    results[1].agg.verdict = stopReason;
    const gate = enforceCpuCampaignHostContract(results, {eligible:false, stopReason},
      {...host, arch:"arm64"});
    assert.equal(gate.eligible, false);
    assert.equal(gate.stopReason, stopReason);
    assert.equal(gate.hostContractPassed, false);
    assert.deepEqual(gate.hostContractFailures, ["host-architecture"]);
    assert.equal(results[1].agg.verdict, stopReason);
  }
});

test("MIG-0639: campaign report binds the exact source inventory and named warm modes", () => {
  const ctx = { adminToken: "plan-test" };
  const build = (only = null, includePending = false) => buildBenchmarkCampaignScenarios(ctx, { only, includePending });
  const rows = plan => plan.map(s => ({ id: s.id, title: s.title, runtimeClass: s.runtimeClass,
    expectedWarmKinds: Object.keys(s.warmModes ?? {}) }));
  const metaFor = (only = null, includePending = false) => ({ measurementGateInputs: { only, includePending, partial: only !== null } });
  const standard = rows(build());
  assert.equal(standard.length, 163);
  assert.deepEqual(standard, rows(buildScenarios(ctx)));
  assert.doesNotThrow(() => reconcileBenchmarkCampaignSelection(metaFor(), standard));
  const rh013 = standard.findIndex(s => s.id === "RH-013");
  assert.deepEqual(standard[rh013].expectedWarmKinds, ["scheduled-warm", "realtime-warm"]);
  for (const corrupt of [
    standard.slice(1), [...standard, standard[0]], [...standard].reverse(),
    standard.map((r,i) => i === rh013 ? { ...r, expectedWarmKinds: [] } : r),
    standard.map((r,i) => i === rh013 ? { ...r, expectedWarmKinds: ["realtime-warm", "scheduled-warm"] } : r),
    standard.map((r,i) => i === rh013 ? { ...r, expectedWarmKinds: [, "realtime-warm"] } : r),
    standard.map((r,i) => i === rh013 ? { ...r, runtimeClass: "S4" } : r),
    standard.map((r,i) => i === rh013 ? { ...r, title: "different fixture" } : r),
    standard.map((r,i) => i === rh013 ? { ...r, id: "RH-999" } : r),
    [, ...standard.slice(1)],
  ]) assert.throws(() => reconcileBenchmarkCampaignSelection(metaFor(), corrupt),
    /campaign inventory or named warm modes differ/);
  for (const only of [["RH-013"], ["S4"], ["BASELINE"], ["RH-031-PLAYLIST"],
    ["AUTHJS-SESSION-FRESH", "AUTHJS-SESSION-ACCESS"],
    [LIKE_COUNT_DRIFT_SCENARIO_ID, NOTIFICATION_FAILED_VOLUME_SCENARIO_ID, RESERVATION_GROUP_USER_MIX_SCENARIO_ID]]) {
    const selected = rows(build(only));
    assert.doesNotThrow(() => reconcileBenchmarkCampaignSelection(metaFor(only), selected));
    assert.throws(() => reconcileBenchmarkCampaignSelection(metaFor(), selected),
      /campaign inventory or named warm modes differ/);
  }
  assert.doesNotThrow(() => reconcileBenchmarkCampaignSelection(metaFor(null, true), rows(build(null, true))));
  assert.throws(() => reconcileBenchmarkCampaignSelection(metaFor(["RH-999"]), standard), /unknown --only scenario id/);
  for (const patch of [{ only: undefined }, { only: [] }, { only: [, "RH-013"] },
    { only: [1] }, { only: [""] }, { includePending: undefined }, { partial: true }]) {
    assert.throws(() => reconcileBenchmarkCampaignSelection({ measurementGateInputs: {
      ...metaFor().measurementGateInputs, ...patch } }, standard), /invalid campaign selection receipt/);
  }
  // Keep all planned scenarios even when the noisy baseline stops measurement.
  const plan = build(), baseline = plan.find(s => s.id === "BASELINE");
  const baselineResult = { ...rows([baseline])[0], standardWarmupReceipts: [],
    samples: WARM_KINDS.map(kind => ({ kind, cpuMs: 4, status: 200, unexpected: false,
      bytes: 0, d1: 0, d1RowsReturned: 0, d1PerQueryRows: [] })) };
  const opts = { resolutionMs: 0.1, standardWarmupCount: 0, measuredCount: 1 };
  const preflight = evaluateBaselinePreflight(baselineResult, opts);
  const results = plan.map(s => s.id === "BASELINE" ? baselineResult : createUnmeasuredScenarioResult(s, preflight.stopReason));
  const evidence = applyBudgetVerdicts(results, opts);
  const env = enforceCpuMeasurementEnvironment(results, { mode: "wrangler", d1: "replay", platform: "linux",
    coldSamples: MIN_SAMPLES, warmup: 0, baselineGateStopReason: preflight.stopReason });
  const sha = "a".repeat(40), clean = { commit: sha, worktree: "clean" };
  const provenance = benchmarkReportProvenance(results, clean, clean,
    () => ({ status: 0, signal: null, stdout: "4.118.0" }), true);
  const host = enforceCpuCampaignHostContract(results, env, { arch: "x64", nodeVersion: "v22.23.5",
    wranglerVersion: provenance.wrangler, samplingUs: 100 });
  const meta = { ...evidence, ...provenance, scenarioExecutionOrder: baselineFirstExecutionOrder(plan).map(s => s.id),
    samplesPerKind: 1, warmupDiscarded: 0, resolutionMs: 0.1, baselineGateStopReason: preflight.stopReason,
    baselineGateStoppedEarly: true, mode: "wrangler (--d1 replay)", node: "v22.23.5", platform: "linux/x64",
    samplingUs: 100, cleanupFailed: false, coldSamples: 0, invalidStandardWarmupScenarios: [],
    measurementGateInputs: { ...metaFor().measurementGateInputs, mode: "wrangler", d1: "replay", platform: "linux",
      arch: "x64", supportsCold: true, skipCold: false, requestedColdSamples: MIN_SAMPLES },
    measurementEnvironmentEligible: host.eligible, measurementEnvironmentStopReason: host.stopReason,
    hostContractPassed: host.hostContractPassed, hostContractFailures: host.hostContractFailures };
  const report = createBenchmarkJsonReport(meta, results);
  assert.equal(report.results.length, 163);
  assert.deepEqual(report.results[rh013].expectedWarmKinds, ["scheduled-warm", "realtime-warm"]);
  assert.equal(report.results[rh013].agg.verdict, "STOP_BASELINE");
  const subset = results.filter(r => r.id === "BASELINE" || r.id === "RH-013");
  assert.throws(() => createBenchmarkJsonReport({ ...meta, scenarioExecutionOrder: ["BASELINE", "RH-013"] }, subset),
    /campaign inventory or named warm modes differ/);
  assert.throws(() => createBenchmarkJsonReport({ ...meta, measurementGateInputs: {
    ...meta.measurementGateInputs, only: ["RH-013"], partial: false } }, results), /invalid campaign selection receipt/);
});

test("MIG-0639: declared measurements require actual HTTP status and explicit expectation receipts", () => {
  const options = { resolutionMs: 0.1, measuredCount: MIN_SAMPLES };
  const env = { mode: "wrangler", d1: "replay", platform: "linux", coldSamples: MIN_SAMPLES, warmup: 10 };
  const make = () => ["BASELINE", "RH-013", "RH-020"].map((id, i) => ({
    id, runtimeClass: "S2", expectedWarmKinds: id === "RH-013" ? ["scheduled-warm", "realtime-warm"] : [],
    samples: [...WARM_KINDS, ...(id === "RH-013" ? ["scheduled-warm", "realtime-warm"] : [])].flatMap(kind =>
      Array.from({ length: MIN_SAMPLES }, () => ({ kind, cpuMs: 0.5, status: kind === "invalid" ? 400 : 200, unexpected: false })))
      .concat(hypotheticalColdSamples(MIN_SAMPLES, i * MIN_SAMPLES + 1)),
  }));
  const good = make();
  assert.equal(applyBudgetVerdicts(good, options).quietBaseline, true);
  assert.equal(enforceCpuMeasurementEnvironment(good, env).eligible, true);
  assert.equal(good[1].agg.verdict, "PASS");
  assert.equal(good[2].agg.verdict, "PASS");
  const faults = [
    { status: undefined }, { status: null }, { status: 0 }, { status: 99 }, { status: 600 },
    { status: "200" }, { status: 200.5 }, { status: NaN }, { status: Infinity },
    { unexpected: undefined }, { unexpected: null }, { unexpected: 0 }, { unexpected: "" }, { unexpected: true },
  ];
  for (const affected of [0, 1, 2]) {
    for (const kind of [...WARM_KINDS, ...(affected === 1 ? ["scheduled-warm", "realtime-warm"] : []), "cold"]) {
      for (const fault of faults) {
        const rows = make();
        Object.assign(rows[affected].samples.find(s => s.kind === kind), fault);
        const evidence = applyBudgetVerdicts(rows, options);
        const baselineBad = affected === 0 && kind !== "cold";
        assert.equal(evidence.quietBaseline, !baselineBad);
        if (baselineBad) assert.equal(evaluateBaselinePreflight(rows[0], options).stopReason,
          "BASELINE_WARM_SAMPLE_EVIDENCE_INVALID");
        const gate = enforceCpuMeasurementEnvironment(rows, env);
        assert.equal(gate.eligible, kind !== "cold");
        if (kind === "cold") assert.equal(gate.stopReason, "STOP_COLD");
        for (const i of [1, 2]) {
          assert.equal(rows[i].agg.verdict, baselineBad ? "STOP_BASELINE" :
            kind === "cold" ? "STOP_COLD" : affected === i ? "STOP_SAMPLES" : "PASS");
        }
      }
    }
  }
  for (const affected of [0, 1, 2]) {
    const rows = make();
    rows[affected].samples.push(...Array.from({ length: MIN_SAMPLES }, () =>
      ({ kind: "invented-warm", cpuMs: 0.5, status: 200, unexpected: false })));
    assert.equal(applyBudgetVerdicts(rows, options).quietBaseline, affected !== 0);
    assert.equal(rows[1].agg.verdict, affected === 0 ? "STOP_BASELINE" : affected === 1 ? "STOP_SAMPLES" : "PASS");
    assert.equal(rows[2].agg.verdict, affected === 0 ? "STOP_BASELINE" : affected === 2 ? "STOP_SAMPLES" : "PASS");
  }
  // Older arithmetic-only call sites do not assert a declared measured count.
  const arithmetic = make();
  delete arithmetic[1].samples[0].unexpected;
  assert.equal(applyBudgetVerdicts(arithmetic, { resolutionMs: 0.1 }).quietBaseline, true);
  assert.equal(arithmetic[1].agg.verdict, "PASS");
});

test("MIG-0639: replay profiler source transformation fails closed on drift", () => {
  const source = wranglerProfilerSource(100);
  const replay = replayProfilerSource(source);
  assert.match(source, /--d1 sim/);
  assert.match(replay, /--d1 replay/);
  assert.doesNotMatch(replay, /--d1 sim/);
  assert.throws(() => replayProfilerSource("V8 sampling profiler; local D1/R2 simulator CPU included"),
    /cannot be transformed to replay receipt/);
  assert.throws(() => replayProfilerSource(source + " local D1/R2 SIMULATOR CPU INCLUDED (--d1 sim)"),
    /cannot be transformed to replay receipt/);
  assert.throws(() => replayProfilerSource(null), /must be a string/);
});

test("MIG-0639: offline acceptance checker reconstructs complete parsed v1 receipts", () => {
  // A wholly synthetic complete source plan. Never a measured CPU result.
  const plan = buildBenchmarkCampaignScenarios({ adminToken: "offline-fixture" });
  const sha = "a".repeat(40);
  const approved = { expectedCommit: sha, expectedScenarioIds: plan.map(s => s.id) };
  // Exactly one named warm mode reloads; the scheduled Cache API mode does not.
  assert.deepEqual(plan.flatMap(s => Object.keys(s.warmModes ?? {})),
    ["scheduled-warm", "realtime-warm"]);
  const firstColdGeneration = 1 + 10 + MIN_SAMPLES;
  const results = plan.map((s, scenarioIndex) => {
    const named = Object.keys(s.warmModes ?? {});
    const receipt = (kind, i = 0) => {
      const state = kind === "invalid" ? "none" : "user";
      const rows = s.id === "BASELINE" ? [] : s.id === "S4" ? [state === "user" ? 1 : 0] : [2];
      return { kind, cpuMs: 0.5,
        status: benchmarkScenarioHttpStatuses(s, kind, i, "fixture")[0], unexpected: false,
        bytes: s.id === "S4" ? Buffer.byteLength(JSON.stringify({ state }), "utf8") : 2,
        d1: rows.length, d1RowsReturned: rows.reduce((sum, n) => sum + n, 0), d1PerQueryRows: rows };
    };
    return { id: s.id, title: s.title, runtimeClass: s.runtimeClass, expectedWarmKinds: named,
      standardWarmupReceipts: [...WARM_KINDS, ...named].flatMap(kind => Array.from({ length: 10 }, (_, i) => receipt(kind, i))),
      samples: [...WARM_KINDS, ...named].flatMap(kind => Array.from({ length: MIN_SAMPLES }, (_, i) => receipt(kind, i)))
        .concat(Array.from({ length: MIN_SAMPLES }, (_, round) => {
          const i = firstColdGeneration + round * plan.length + scenarioIndex;
          return { ...receipt("cold", round), coldGeneration: "b" + i, coldProcessId: 10, requestOrdinal: 1,
            isFirstIsolateRequest: true, coldRecorder: { threadId: i, requestOrdinal: 1 } };
        })) };
  });
  const opts = { resolutionMs: 0.1, standardWarmupCount: 10, measuredCount: MIN_SAMPLES };
  const evidence = applyBudgetVerdicts(results, opts);
  const inputs = { mode: "wrangler", d1: "replay", platform: "linux", arch: "x64", only: null, partial: false,
    includePending: false, skipCold: false, supportsCold: true, requestedColdSamples: MIN_SAMPLES };
  const env = enforceCpuMeasurementEnvironment(results, { ...inputs, coldSamples: MIN_SAMPLES, warmup: 10 });
  const clean = { commit: sha, worktree: "clean" };
  const provenance = benchmarkReportProvenance(results, clean, clean,
    () => ({ status: 0, signal: null, stdout: "4.118.0" }), true);
  const host = enforceCpuCampaignHostContract(results, env, { arch: "x64", nodeVersion: "v22.23.5",
    wranglerVersion: provenance.wrangler, samplingUs: 100 });
  // Synthetic calibration only: mirrors the actual acquisition receipt schema.
  const clockCalibration = [
    { route: "burn", iters: 0, clientWallMs: 1, profilerBusyMs: 0.001 },
    { route: "burn", iters: 2_000_000, clientWallMs: 2, profilerBusyMs: 1 },
    { route: "burn", iters: 20_000_000, clientWallMs: 12, profilerBusyMs: 10.002 },
    { route: "cache-api-deletes", n: 1, profilerBusyMsMin: 0, profilerBusyMsMax: 0.01 },
    { route: "cache-api-deletes", n: 8, profilerBusyMsMin: 0.01, profilerBusyMsMax: 0.12 },
    { route: "d1-trivial-reads", n: 1, profilerBusyMsMin: 0.01, profilerBusyMsMax: 0.02 },
    { route: "d1-trivial-reads", n: 17, profilerBusyMsMin: 0.02, profilerBusyMsMax: 0.5 },
  ];
  const meta = { ...evidence, ...provenance, clockCalibration, label: "LOCAL MEASUREMENT - NOT A PRODUCTION VALUE",
    cpuSource: "V8 sampling profiler (100us interval, busy CPU from non-idle samples; uncertainty from all sample intervals) attached to wrangler dev --local (workerd) via inspector; D1/R2 stubbed with normalized results recorded from in-process node:sqlite (--d1 replay); request profiling includes app code, retained native UUID/Date.now calls, input-hook/transcript and replay identity/row/count bookkeeping; Node recording and warm registration excluded; cold JSON parsing/validation runs at module initialization and may precede profiling; local D1/R2 simulator and real D1 round-trip excluded; local, not production",
    scenarioExecutionOrder: baselineFirstExecutionOrder(plan).map(s => s.id),
    samplesPerKind: MIN_SAMPLES, warmupDiscarded: 10, resolutionMs: 0.1, baselineGateStopReason: null,
    baselineGateStoppedEarly: false, mode: "wrangler (--d1 replay)", node: "v22.23.5", platform: "linux/x64",
    samplingUs: 100, cleanupFailed: false, coldSamples: MIN_SAMPLES, invalidStandardWarmupScenarios: [],
    measuredScenarioCount: plan.length, selectedPlanComplete: true, notMeasuredScenarios: [],
    requiredWarmBaselineUnderMs: 4, measurementGateInputs: inputs,
    measurementEnvironmentEligible: host.eligible, measurementEnvironmentStopReason: host.stopReason,
    hostContractPassed: host.hostContractPassed, hostContractFailures: host.hostContractFailures };
  const report = JSON.parse(JSON.stringify(createBenchmarkJsonReport(meta, results)));
  assert.deepEqual(verifyBenchmarkAcceptanceReport(report, approved),
    { localBudgetConsistency: true, commit: sha, scenarioCount: 163 });

  // Exercise the actual file-based entry point with the full source-defined
  // synthetic campaign. A consistency result is explicitly not acceptance.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-verify-report-"));
  try {
    const reportPath = path.join(dir, "report.json");
    const approvedPath = path.join(dir, "approved.json");
    const reportJson = JSON.stringify(report);
    const approvedJson = JSON.stringify(approved);
    fs.writeFileSync(reportPath, reportJson);
    fs.writeFileSync(approvedPath, approvedJson);
    const args = ["--verify-report", reportPath, "--approved-plan", approvedPath];
    assert.deepEqual(verifyBenchmarkReportFiles(args), {
      localBudgetConsistency: true, commit: sha, scenarioCount: 163,
      measurementAttested: false, migrationAcceptance: false, productionAcceptance: false,
    });

    // Buffer.toString("utf8") silently repairs malformed bytes. An ignored
    // diagnostic extension must not let a malformed report become valid JSON.
    const metaMarker = '"meta":{';
    const metaOffset = reportJson.indexOf(metaMarker);
    assert.ok(metaOffset >= 0);
    const metaEnd = metaOffset + metaMarker.length;
    const malformedReport = Buffer.concat([
      Buffer.from(reportJson.slice(0, metaEnd) + '"opaqueDiagnostic":"', "utf8"),
      Buffer.from([0xc3, 0x28]),
      Buffer.from('",' + reportJson.slice(metaEnd), "utf8"),
    ]);
    const legacyDecodedReport = JSON.parse(malformedReport.toString("utf8"));
    assert.equal(legacyDecodedReport.meta.opaqueDiagnostic, "\ufffd(");
    assert.deepEqual(verifyBenchmarkAcceptanceReport(legacyDecodedReport, approved),
      { localBudgetConsistency: true, commit: sha, scenarioCount: 163 });
    fs.writeFileSync(reportPath, malformedReport);
    assert.throws(() => verifyBenchmarkReportFiles(args), /benchmark JSON must be valid UTF-8/);
    assert.deepEqual(fs.readFileSync(reportPath), malformedReport);
    fs.writeFileSync(reportPath, reportJson);

    // The independently supplied approval file uses the same strict decoder.
    const approvedMarker = '"expectedCommit":"';
    const approvedOffset = approvedJson.indexOf(approvedMarker);
    const approvedEnd = approvedOffset + approvedMarker.length;
    const malformedApproved = Buffer.concat([
      Buffer.from(approvedJson.slice(0, approvedEnd), "utf8"),
      Buffer.from([0xc3, 0x28]),
      Buffer.from(approvedJson.slice(approvedEnd), "utf8"),
    ]);
    fs.writeFileSync(approvedPath, malformedApproved);
    assert.throws(() => verifyBenchmarkReportFiles(args), /benchmark JSON must be valid UTF-8/);
    fs.writeFileSync(approvedPath, approvedJson);

    // Report evidence must also be unambiguous at every object depth, not
    // only after JSON.parse silently chooses the last member value.
    for (const ambiguous of [
      '{"meta":null,' + reportJson.slice(1),
      '{"m\\u0065ta":null,' + reportJson.slice(1),
      '{"results":[],' + reportJson.slice(1),
      reportJson.replace('"meta":{', '"meta":{"resolutionMs":999,'),
      reportJson.replace('"meta":{', '"meta":{"resolutionMs":0.1,'),
      reportJson.replace('"meta":{', '"meta":{"resolution\\u004ds":999,'),
      reportJson.replace('"results":[{', '"results":[{"id":"wrong",'),
    ]) {
      assert.notEqual(ambiguous, reportJson);
      fs.writeFileSync(reportPath, ambiguous);
      assert.throws(() => verifyBenchmarkReportFiles(args), /benchmark report JSON contains a duplicate object member/);
      assert.equal(fs.readFileSync(reportPath, "utf8"), ambiguous);
    }
    const equivalentReport = reportJson.replace('"meta":', '"m\\u0065ta":');
    assert.notEqual(equivalentReport, reportJson);
    fs.writeFileSync(reportPath, equivalentReport);
    assert.deepEqual(verifyBenchmarkReportFiles(args), {
      localBudgetConsistency: true, commit: sha, scenarioCount: 163,
      measurementAttested: false, migrationAcceptance: false, productionAcceptance: false,
    });
    assert.equal(fs.readFileSync(reportPath, "utf8"), equivalentReport);
    // A numerically different raw token must not be rounded into an accepted
    // sample count or profiler resolution by JSON.parse.
    for (const [field, ordinary, altered] of [
      ["samplesPerKind", String(MIN_SAMPLES), "50.000000000000001"],
      ["samplesPerKind", String(MIN_SAMPLES), "49.999999999999999"],
      ["resolutionMs", "0.1", "0.100000000000000001"],
      ["resolutionMs", "0.1", "0.099999999999999999"],
    ]) {
      const changed = reportJson.replace('"' + field + '":' + ordinary,
        '"' + field + '":' + altered);
      assert.notEqual(changed, reportJson);
      assert.deepEqual(JSON.parse(changed), report);
      fs.writeFileSync(reportPath, changed);
      assert.throws(() => verifyBenchmarkReportFiles(args), /benchmark JSON numeric receipt changes during decoding/);
      assert.equal(fs.readFileSync(reportPath, "utf8"), changed);
    }
    for (const raw of ["1e400", "1e-400", "9007199254740993"]) {
      const changed = '{"opaqueNumber":' + raw + ',' + reportJson.slice(1);
      fs.writeFileSync(reportPath, changed);
      assert.throws(() => verifyBenchmarkReportFiles(args), /benchmark JSON numeric receipt changes during decoding/);
      assert.equal(fs.readFileSync(reportPath, "utf8"), changed);
    }
    const equivalentNumbers = reportJson
      .replace('"samplesPerKind":' + MIN_SAMPLES, '"samplesPerKind":5e1')
      .replace('"resolutionMs":0.1', '"resolutionMs":0.1000');
    assert.notEqual(equivalentNumbers, reportJson);
    assert.deepEqual(JSON.parse(equivalentNumbers), report);
    fs.writeFileSync(reportPath, equivalentNumbers);
    assert.deepEqual(verifyBenchmarkReportFiles(args), {
      localBudgetConsistency: true, commit: sha, scenarioCount: 163,
      measurementAttested: false, migrationAcceptance: false, productionAcceptance: false,
    });
    assert.equal(fs.readFileSync(reportPath, "utf8"), equivalentNumbers);
    fs.writeFileSync(reportPath, reportJson);

    // The independent approval must fail before touching the report, even
    // when the report is absent. Keep the raw approval bytes for diagnosis.
    const missingReportPath = path.join(dir, "missing-report.json");
    const missingArgs = ["--verify-report", missingReportPath, "--approved-plan", approvedPath];
    const approvalNumberMarker = '"expectedScenarioIds":[';
    assert.ok(approvedJson.includes(approvalNumberMarker));
    const invalidApprovals = [
      ...["50.000000000000001", "49.999999999999999", "0.100000000000000001",
        "0.099999999999999999", "1e400", "1e-400", "9007199254740993", "-1e-400"]
        .map(raw => [approvedJson.replace(approvalNumberMarker, approvalNumberMarker + raw + ","),
          /benchmark JSON numeric receipt changes during decoding/]),
      ['{"expectedCommit":null,' + approvedJson.slice(1), /separate approved source\/plan JSON/],
      ['{}', /separate approved source\/plan JSON/],
      ...[
        { ...approved, expectedCommit: "" },
        { ...approved, expectedCommit: "A".repeat(40) },
        { ...approved, expectedCommit: null },
        { ...approved, expectedScenarioIds: [] },
        { ...approved, expectedScenarioIds: null },
        { ...approved, expectedScenarioIds: ["BASELINE", "BASELINE"] },
        { ...approved, expectedScenarioIds: [""] },
        { ...approved, expectedScenarioIds: [50] },
      ].map(plan => [JSON.stringify(plan), /external source\/plan approval required/]),
      ['{', SyntaxError],
      [Buffer.from([0xc3, 0x28]), /benchmark JSON must be valid UTF-8/],
    ];
    for (const [raw, expectedError] of invalidApprovals) {
      fs.writeFileSync(approvedPath, raw);
      for (const verifyArgs of [args, missingArgs]) {
        assert.throws(() => verifyBenchmarkReportFiles(verifyArgs), expectedError);
        assert.deepEqual(fs.readFileSync(approvedPath), Buffer.from(raw));
        assert.equal(fs.readFileSync(reportPath, "utf8"), reportJson);
        assert.equal(fs.existsSync(missingReportPath), false);
      }
    }
    fs.writeFileSync(approvedPath, approvedJson);
    assert.throws(() => verifyBenchmarkReportFiles(missingArgs), error => error.code === "ENOENT");
    assert.equal(fs.readFileSync(approvedPath, "utf8"), approvedJson);
    assert.equal(fs.existsSync(missingReportPath), false);

    // Read the original UTF-8 bytes without silently replacing malformed input.
    // A legitimately encoded U+FFFD is data, not a decoding error.
    const unicodeReport = '{"encodingDiagnostic":"日本😀�",' + reportJson.slice(1);
    fs.writeFileSync(reportPath, unicodeReport);
    assert.deepEqual(verifyBenchmarkReportFiles(args), {
      localBudgetConsistency: true, commit: sha, scenarioCount: 163,
      measurementAttested: false, migrationAcceptance: false, productionAcceptance: false,
    });
    assert.equal(fs.readFileSync(reportPath, "utf8"), unicodeReport);
    for (const raw of [[0x80], [0xe2, 0x82], [0xed, 0xa0, 0x80]]) {
      const badReport = Buffer.concat([Buffer.from('{"encodingDiagnostic":"'), Buffer.from(raw),
        Buffer.from('",'+reportJson.slice(1))]);
      fs.writeFileSync(reportPath, badReport);
      assert.throws(() => verifyBenchmarkReportFiles(args), /benchmark JSON must be valid UTF-8/);
      assert.deepEqual(fs.readFileSync(reportPath), badReport);
      fs.writeFileSync(reportPath, reportJson);
      const badPlan = Buffer.concat([Buffer.from('{"expectedCommit":"'), Buffer.from(raw),
        Buffer.from('","expectedScenarioIds":'+JSON.stringify(approved.expectedScenarioIds)+'}')]);
      fs.writeFileSync(approvedPath, badPlan);
      assert.throws(() => verifyBenchmarkReportFiles(args), /benchmark JSON must be valid UTF-8/);
      assert.deepEqual(fs.readFileSync(approvedPath), badPlan);
      fs.writeFileSync(approvedPath, approvedJson);
    }
    // Preserve the existing JSON.parse rejection of a leading BOM.
    for (const [file, original] of [[reportPath, reportJson], [approvedPath, approvedJson]]) {
      const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(original)]);
      fs.writeFileSync(file, bom);
      assert.throws(() => verifyBenchmarkReportFiles(args), SyntaxError);
      assert.deepEqual(fs.readFileSync(file), bom);
      fs.writeFileSync(file, original);
    }
    fs.writeFileSync(reportPath, reportJson);
    for (const invalid of [[], args.slice(0, 3), [...args, "--dry-run"],
      [...args, "--out", "unused.json"], ["--verify-report", "", "--approved-plan", approvedPath],
      ["--verify-report", reportPath, "--out", approvedPath],
      ["--verify-report", reportPath, "--approved-plan", "--mode"]]) {
      assert.throws(() => verifyBenchmarkReportFiles(invalid), /standalone read-only mode/);
    }
    assert.throws(() => verifyBenchmarkReportFiles(["--verify-report", reportPath,
      "--approved-plan", reportPath]), /separate approved source\/plan JSON/);
    for (const invalid of [null, [], {}, { expectedCommit: sha },
      { ...approved, extra: true }]) {
      fs.writeFileSync(approvedPath, JSON.stringify(invalid));
      assert.throws(() => verifyBenchmarkReportFiles(args), /separate approved source\/plan JSON/);
    }
    // JSON.parse accepts duplicate members, including escaped spellings
    // and identical values. The separately approved source/plan must be unambiguous.
    for (const ambiguous of [
      '{"expectedCommit":' + JSON.stringify("b".repeat(40)) + ',' + approvedJson.slice(1),
      '{"expectedCommit":' + JSON.stringify(sha) + ',' + approvedJson.slice(1),
      '{"expected\\u0053cenarioIds":[],' + approvedJson.slice(1),
      '{"expectedScenarioIds":' + JSON.stringify([{ nested: '}:["\\' }]) + ',' + approvedJson.slice(1),
    ]) {
      fs.writeFileSync(approvedPath, ambiguous);
      assert.throws(() => verifyBenchmarkReportFiles(args), /separate approved source\/plan JSON/);
    }
    const equivalentPlan = JSON.stringify({
      expectedScenarioIds: approved.expectedScenarioIds, expectedCommit: sha,
    }, null, 2).replace('"expectedCommit"', '"expected\\u0043ommit"');
    fs.writeFileSync(approvedPath, equivalentPlan);
    assert.deepEqual(verifyBenchmarkReportFiles(args), {
      localBudgetConsistency: true, commit: sha, scenarioCount: 163,
      measurementAttested: false, migrationAcceptance: false, productionAcceptance: false,
    });
    for (const invalid of [
      { ...approved, expectedCommit: "b".repeat(40) },
      { ...approved, expectedScenarioIds: approved.expectedScenarioIds.slice(1) },
      { ...approved, expectedScenarioIds: [...approved.expectedScenarioIds].reverse() },
    ]) {
      fs.writeFileSync(approvedPath, JSON.stringify(invalid));
      assert.throws(() => verifyBenchmarkReportFiles(args), /benchmark acceptance receipt/);
    }
    fs.writeFileSync(approvedPath, approvedJson);
    assert.equal(fs.readFileSync(reportPath, "utf8"), reportJson);
    assert.equal(fs.readFileSync(approvedPath, "utf8"), approvedJson);
    fs.writeFileSync(reportPath, "{");
    assert.throws(() => verifyBenchmarkReportFiles(args), SyntaxError);
    fs.unlinkSync(reportPath);
    assert.throws(() => verifyBenchmarkReportFiles(args), error => error.code === "ENOENT");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }


  // The new initial native uncertainty must obey the same acquisition
  // grid and lower bound as the final one. An old v1 report without this
  // optional field remains valid, as checked above.
  assert.deepEqual(verifyBenchmarkAcceptanceReport({
    ...report, meta: { ...report.meta, baselinePreflightResolutionMs: 0.1 },
  }, approved), { localBudgetConsistency: true, commit: sha, scenarioCount: 163 });
  for (const initial of [null, undefined, false, "0.1", -1, 0, 0.001, 0.099, 0.0995,
    0.1005, 0.101, NaN, Infinity, 1e100]) {
    assert.throws(() => verifyBenchmarkAcceptanceReport({
      ...report, meta: { ...report.meta, baselinePreflightResolutionMs: initial },
    }, approved), /baseline preflight resolution is not on the acquisition grid or outside the sampling bounds/);
  }

  // The actual acquisition-method description must agree with the replay
  // campaign. A self-consistent diagnostic receipt alone is not attestation.
  for (const cpuSource of [
    undefined, null, "", false, 100, {},
    "performance.now() WALL-TIME PROXY",
    meta.cpuSource.replace("--d1 replay", "--d1 sim"),
    meta.cpuSource.replace("100us", "200us"),
    meta.cpuSource + " (altered)",
  ]) {
    assert.throws(() => verifyBenchmarkAcceptanceReport({
      ...report, meta: { ...report.meta, cpuSource },
    }, approved), /acquisition method receipt differs/);
  }
  const withoutSource = { ...report, meta: { ...report.meta } };
  delete withoutSource.meta.cpuSource;
  assert.throws(() => verifyBenchmarkAcceptanceReport(withoutSource, approved),
    /acquisition method receipt differs/);

  // A matching tuple and aggregate still cannot exceed the live HTTP reader.
  // Recompute all aggregates before verification, including both named
  // RH-013 warm modes and the independently recorded cold observations.
  const cap = 16 * 1024 * 1024;
  for (const [id, kind] of [["RH-017", "normal"], ["RH-017", "limit"],
    ["RH-017", "invalid"], ["RH-017", "cold"],
    ["RH-013", "scheduled-warm"], ["RH-013", "realtime-warm"]]) {
    const row = results.find(r => r.id === id);
    const i = row.samples.findIndex(sample => sample.kind === kind);
    const original = row.samples[i];
    try {
      for (const bytes of [cap, cap + 1]) {
        row.samples[i] = { ...original, bytes };
        applyBudgetVerdicts(results, opts);
        const complete = JSON.parse(JSON.stringify(createBenchmarkJsonReport(meta, results)));
        assert.equal(complete.results.find(r => r.id === id).agg.kinds[kind].maxBytes, bytes);
        if (bytes === cap) {
          assert.deepEqual(verifyBenchmarkAcceptanceReport(complete, approved),
            { localBudgetConsistency: true, commit: sha, scenarioCount: plan.length });
        } else {
          assert.throws(() => verifyBenchmarkAcceptanceReport(complete, approved),
            /observation exceeds benchmark response byte limit/);
        }
      }
    } finally {
      row.samples[i] = original;
      applyBudgetVerdicts(results, opts);
    }
  }

  // Full Wrangler CPU receipts use integer microseconds. Rebuild consistent
  // aggregate evidence so this guard cannot pass merely on a stale summary.
  for (const [id, kind] of [["RH-017", "normal"], ["RH-017", "cold"],
    ["RH-013", "realtime-warm"]]) {
    const row = results.find(r => r.id === id);
    const i = row.samples.findIndex(sample => sample.kind === kind);
    const original = row.samples[i];
    try {
      for (const cpuMs of [0.501, 0.5005]) {
        row.samples[i] = { ...original, cpuMs };
        applyBudgetVerdicts(results, opts);
        const complete = JSON.parse(JSON.stringify(createBenchmarkJsonReport(meta, results)));
        assert.equal(complete.results.find(r => r.id === id).samplesByKind[kind][0][0], cpuMs);
        if (cpuMs === 0.501) assert.deepEqual(verifyBenchmarkAcceptanceReport(complete, approved),
          { localBudgetConsistency: true, commit: sha, scenarioCount: plan.length });
        else assert.throws(() => verifyBenchmarkAcceptanceReport(complete, approved),
          /observation CPU is not on the acquisition microsecond grid/);
      }
    } finally {
      row.samples[i] = original;
      applyBudgetVerdicts(results, opts);
    }
  }
  const warmRow = results.find(r => r.id === "RH-013");
  const warmIndex = warmRow.standardWarmupReceipts.findIndex(r => r.kind === "scheduled-warm");
  const originalWarmup = warmRow.standardWarmupReceipts[warmIndex];
  try {
    for (const cpuMs of [0.501, 0.5005]) {
      warmRow.standardWarmupReceipts[warmIndex] = { ...originalWarmup, cpuMs };
      applyBudgetVerdicts(results, opts);
      const complete = JSON.parse(JSON.stringify(createBenchmarkJsonReport(meta, results)));
      if (cpuMs === 0.501) assert.deepEqual(verifyBenchmarkAcceptanceReport(complete, approved),
        { localBudgetConsistency: true, commit: sha, scenarioCount: plan.length });
      else assert.throws(() => verifyBenchmarkAcceptanceReport(complete, approved),
        /warmup CPU is not on the acquisition microsecond grid/);
    }
  } finally {
    warmRow.standardWarmupReceipts[warmIndex] = originalWarmup;
    applyBudgetVerdicts(results, opts);
  }
  for (const resolutionMs of [0.101, 0.1005]) {
    try {
      const revisedEvidence = applyBudgetVerdicts(results, { ...opts, resolutionMs });
      const complete = JSON.parse(JSON.stringify(createBenchmarkJsonReport(
        { ...meta, ...revisedEvidence, resolutionMs }, results)));
      if (resolutionMs === 0.101) {
        for (const initial of [0.1, 0.101]) assert.deepEqual(verifyBenchmarkAcceptanceReport({
          ...complete, meta: { ...complete.meta, baselinePreflightResolutionMs: initial },
        }, approved), { localBudgetConsistency: true, commit: sha, scenarioCount: plan.length });
        // A fractional microsecond within the otherwise valid bounds is impossible.
        assert.throws(() => verifyBenchmarkAcceptanceReport({
          ...complete, meta: { ...complete.meta, baselinePreflightResolutionMs: 0.1005 },
        }, approved), /baseline preflight resolution is not on the acquisition grid or outside the sampling bounds/);
      } else assert.throws(() => verifyBenchmarkAcceptanceReport(complete, approved),
        /resolution is not on the acquisition microsecond grid/);
    } finally {
      applyBudgetVerdicts(results, opts);
    }
  }

  // Missing or malformed acquisition evidence must not be reconstructed
  // into acceptance just because the route observations still agree.
  const calibrationFaults = [
    undefined, null, [], {}, clockCalibration.slice(0, 3),
    [...clockCalibration, clockCalibration[0]],
    [clockCalibration[1], clockCalibration[0], ...clockCalibration.slice(2)],
    ...[
      [0, { iters: 1 }], [0, { clientWallMs: -1 }], [0, { clientWallMs: 0.5 }],
      [0, { profilerBusyMs: 0.0001 }], [1, { profilerBusyMs: 0.999 }],
      [1, { profilerBusyMs: 0.9999 }], [1, { profilerBusyMs: "1" }],
      [2, { profilerBusyMs: 10 }], [2, { profilerBusyMs: 0 }],
      [2, { profilerBusyMs: 10.001 }],
      [3, { route: "d1-trivial-reads" }], [4, { n: 1 }],
      [4, { profilerBusyMsMin: 0.13 }], [4, { profilerBusyMsMax: 0.121 }],
      [5, { profilerBusyMsMin: -1 }], [5, { profilerBusyMsMax: null }],
      [6, { n: 8 }], [6, { profilerBusyMsMax: 1e100 }],
    ].map(([index, patch]) => clockCalibration.map((row, i) => i === index ? { ...row, ...patch } : row)),
  ];
  for (const bad of calibrationFaults) {
    assert.throws(() => verifyBenchmarkAcceptanceReport({
      ...report, meta: { ...report.meta, clockCalibration: bad },
    }, approved), /benchmark acceptance receipt: invalid profiler calibration/);
  }
  // Rebuild the entire consistent report after changing a BASELINE observation:
  // these faults must fail the source contract, not just stale aggregate checks.
  const baseline = results.find(row => row.id === "BASELINE");
  for (const [kind, bytes, d1, rows] of [
    ["normal", 2, 1, [0]], ["limit", 3, 0, []],
    ["invalid", 0, 0, []], ["cold", 2, 2, [1, 1]],
  ]) {
    const i = baseline.samples.findIndex(sample => sample.kind === kind);
    const original = baseline.samples[i];
    baseline.samples[i] = { ...original, bytes, d1,
      d1RowsReturned: rows.reduce((sum, value) => sum + value, 0), d1PerQueryRows: rows };
    try {
      applyBudgetVerdicts(results, opts);
      const contradictory = JSON.parse(JSON.stringify(createBenchmarkJsonReport(meta, results)));
      assert.throws(() => verifyBenchmarkAcceptanceReport(contradictory, approved),
        /baseline response receipt differs from source expectation/);
    } finally {
      baseline.samples[i] = original;
      applyBudgetVerdicts(results, opts);
    }
  }
  // Recompute every aggregate after mutating S4 receipts. A missing session
  // still needs one lookup with zero rows; cold uses the normal user state.
  const session = results.find(row => row.id === "S4");
  for (const kind of [...WARM_KINDS, "cold"]) {
    const i = session.samples.findIndex(sample => sample.kind === kind);
    const original = session.samples[i];
    for (const [bytes, rows] of [
      [original.bytes - 1, original.d1PerQueryRows],
      [original.bytes + 1, original.d1PerQueryRows],
      [original.bytes, []],
      [original.bytes, [0, 1]],
      [original.bytes, [kind === "invalid" ? 1 : 0]],
    ]) {
      session.samples[i] = { ...original, bytes, d1: rows.length,
        d1RowsReturned: rows.reduce((sum, n) => sum + n, 0), d1PerQueryRows: rows };
      try {
        applyBudgetVerdicts(results, opts);
        const contradictory = JSON.parse(JSON.stringify(createBenchmarkJsonReport(meta, results)));
        assert.throws(() => verifyBenchmarkAcceptanceReport(contradictory, approved),
          /session response receipt differs from source expectation/);
      } finally {
        session.samples[i] = original;
        applyBudgetVerdicts(results, opts);
      }
    }
  }
  for (const approval of [undefined, { ...approved, expectedCommit: "b".repeat(40) },
    { ...approved, expectedScenarioIds: approved.expectedScenarioIds.slice(1) },
    { ...approved, expectedScenarioIds: [...approved.expectedScenarioIds].reverse() }]) {
    assert.throws(() => verifyBenchmarkAcceptanceReport(report, approval), /benchmark acceptance receipt/);
  }
  for (const patch of [{ sampleEvidenceVersion: 2 }, { selectedPlanComplete: undefined },
    { measuredScenarioCount: 0 }, { quietBaseline: false }, { cleanupFailed: true },
    { reportProvenanceChecksPassed: false }, { measurementEnvironmentEligible: false },
    { hostContractPassed: false }, { resolutionMs: 0 }, { samplesPerKind: 49 }, { warmupDiscarded: 9 },
    { measurementGateInputs: { ...inputs, partial: true, only: ["S4"] } }]) {
    assert.throws(() => verifyBenchmarkAcceptanceReport({ ...report, meta: { ...report.meta, ...patch } }, approved),
      /benchmark acceptance receipt/);
  }
  // Even a wholly self-consistent sequence of distinct generations must
  // match the actual acquisition origin and round-major traversal.
  const coldRows = results.flatMap(row => row.samples.filter(s => s.kind === "cold"));
  const originals = coldRows.map(s => s.coldGeneration);
  const generationFaults = [
    ...[-60, -1, 1, 156, 100000].map(offset => originals.map(id => "b" + (Number(id.slice(1)) + offset))),
    originals.map((id, index) => index === 0 ? originals[MIN_SAMPLES]
      : index === MIN_SAMPLES ? originals[0] : id),
    originals.map((id, index) => "b" + (firstColdGeneration + index)),
  ];
  for (const generations of generationFaults) {
    try {
      coldRows.forEach((sample, i) => { sample.coldGeneration = generations[i]; });
      applyBudgetVerdicts(results, opts);
      const inconsistent = JSON.parse(JSON.stringify(createBenchmarkJsonReport(meta, results)));
      assert.throws(() => verifyBenchmarkAcceptanceReport(inconsistent, approved),
        /cold generation order differs from acquisition/);
    } finally {
      coldRows.forEach((sample, i) => { sample.coldGeneration = originals[i]; });
      applyBudgetVerdicts(results, opts);
    }
  }
  assert.deepEqual(verifyBenchmarkAcceptanceReport(
    JSON.parse(JSON.stringify(createBenchmarkJsonReport(meta, results))), approved),
    { localBudgetConsistency: true, commit: sha, scenarioCount: 163 });
  const route = report.results[0];
  const changed = patch => ({ ...report, results: [{ ...route, ...patch }, ...report.results.slice(1)] });
  assert.throws(() => verifyBenchmarkAcceptanceReport(changed({ id: "invented" }), approved), /inventory or verdict differs/);
  assert.throws(() => verifyBenchmarkAcceptanceReport(changed({ agg: { ...route.agg, verdict: "FAIL" } }), approved),
    /inventory or verdict differs/);
  const tuple = route.samplesByKind.normal[0];
  for (const bad of [[null, ...tuple.slice(1)], [tuple[0], 0, ...tuple.slice(2)],
    [tuple[0], tuple[1], null, ...tuple.slice(3)], [tuple[0], tuple[1], false, null, tuple[4]]]) {
    assert.throws(() => verifyBenchmarkAcceptanceReport(changed({ samplesByKind: { ...route.samplesByKind,
      normal: [bad, ...route.samplesByKind.normal.slice(1)] } }), approved), /invalid observation receipt/);
  }
  // A syntactically valid but wrong status used to survive all aggregate
  // checks if the supplied expectation flag remained false.
  for (const [id, kind] of [["RH-017", "normal"], ["RH-017", "limit"], ["RH-017", "invalid"],
    ["RH-017", "cold"], ["RH-013", "scheduled-warm"], ["RH-013", "realtime-warm"], ["BASELINE", "invalid"],
    [plan.find(s => s.expectedHttpStatuses && s.expectedHttpStatuses.invalid[0] === 401).id, "invalid"]]) {
    const i = report.results.findIndex(r => r.id === id);
    const r = report.results[i], original = r.samplesByKind[kind][0];
    const replacement = original[1] === 418 ? 200 : 418;
    const corrupt = { ...r, samplesByKind: { ...r.samplesByKind, [kind]: [
      [original[0], replacement, ...original.slice(2)], ...r.samplesByKind[kind].slice(1)] } };
    const replaced = { ...report, results: report.results.map((row, j) => i === j ? corrupt : row) };
    assert.throws(() => verifyBenchmarkAcceptanceReport(replaced, approved), /HTTP status differs from source expectation/);
    if (kind !== "cold") {
      const warmup = r.agg.standardWarmupEvidence;
      const first = warmup.receipts.findIndex(receipt => receipt.kind === kind);
      const mutated = { ...r, agg: { ...r.agg, standardWarmupEvidence: { ...warmup,
        receipts: warmup.receipts.map((receipt, j) => j === first ? { ...receipt, status: replacement } : receipt) } } };
      assert.throws(() => verifyBenchmarkAcceptanceReport({ ...report, results: report.results.map((row, j) => i === j ? mutated : row) },
        approved), /HTTP status differs from source expectation/);
    }
  }
  const normal = route.agg.kinds.normal;
  assert.throws(() => verifyBenchmarkAcceptanceReport(changed({ agg: { ...route.agg, kinds: { ...route.agg.kinds,
    normal: { ...normal, d1PerQueryRowsBySample: [[-1], ...normal.d1PerQueryRowsBySample.slice(1)] } } } }), approved),
    /invalid D1 row vector/);
  assert.throws(() => verifyBenchmarkAcceptanceReport(changed({ samplesByKind: { ...route.samplesByKind,
    normal: [[0.6, ...tuple.slice(1)], ...route.samplesByKind.normal.slice(1)] } }), approved), /aggregates differ/);
  assert.throws(() => verifyBenchmarkAcceptanceReport(changed({ agg: { ...route.agg, kinds: { ...route.agg.kinds,
    normal: { ...normal, p95: 99 } } } }), approved), /aggregates differ/);
  const cold = route.agg.kinds.cold;
  assert.throws(() => verifyBenchmarkAcceptanceReport(changed({ agg: { ...route.agg, kinds: { ...route.agg.kinds,
    cold: { ...cold, coldStarts: [cold.coldStarts[1], ...cold.coldStarts.slice(1)] } } } }), approved),
    /recomputed campaign fails acceptance/);
});

test("MIG-0639: offline HTTP expectation derives from source request factories", () => {
  const plan = buildBenchmarkCampaignScenarios({ adminToken: "status-fixture" });
  assert.equal(plan.length, 163);
  const rh013 = plan.find(s => s.id === "RH-013");
  // Check the helper does not consume RH-013 fixture or IP state. The
  // global cursor may already be advanced by other tests.
  const before = rh013.kinds.invalid(0, "before").headers["cf-connecting-ip"];
  assert.deepEqual(benchmarkScenarioHttpStatuses(rh013, "normal", 0, "offline"), [200]);
  assert.deepEqual(benchmarkScenarioHttpStatuses(rh013, "invalid", 0, "offline"), [400]);
  const after = rh013.kinds.invalid(0, "after").headers["cf-connecting-ip"];
  const serial = ip => { const parts = ip.split(".").map(Number); return parts[2] * 256 + parts[3]; };
  assert.equal((serial(after) - serial(before) + 65536) % 65536, 1);
  for (const scenario of plan) for (const kind of WARM_KINDS) {
    for (const [index, runTag] of [[0, "k1w"], [49, "k2"], [99, "c99"]]) {
      assert.deepEqual(benchmarkScenarioHttpStatuses(scenario, kind, index, runTag),
        scenario.kinds[kind](index, runTag).expect, scenario.id + "/" + kind);
      if (kind === "normal") assert.deepEqual(benchmarkScenarioHttpStatuses(scenario, "cold", index, runTag),
        scenario.kinds.normal(index, runTag).expect);
    }
  }
  for (const kind of Object.keys(rh013.warmModes)) assert.deepEqual(benchmarkScenarioHttpStatuses(rh013, kind, 0, "named"), [200]);
});


test("MIG-0639: X ID merge fixtures isolate actions, samples and padded limit IDs", () => {
  const scenarios = new Map(buildScenarios({ adminToken: "bench" }).map(scenario => [scenario.id, scenario]));
  const seen = new Set();
  for (const id of ["SA-092", "SA-093", "SA-094", "SA-095", "SA-096", "SA-097"]) {
    for (const kind of ["normal", "limit"]) {
      for (const i of [0, 1, 28, 29, 35, 36, 49, 64, 65, 99, 100, 200, 999]) {
        for (const tag of ["cpu_merge_" + id + "_" + kind, "k1", "k1w", "k1a", "c99"]) {
          const spec = scenarios.get(id).kinds[kind](i, tag);
          const identities = spec.setup.filter(row => /INSERT(?: OR REPLACE)? INTO x_users\b/.test(row.sql));
          assert.equal(identities.length, 2, id + "/" + kind);
          for (const row of identities) {
            const identity = row.params[0];
            assert.match(identity, /^[a-z0-9_]{1,20}$/);
            if (kind === "limit") assert.equal(identity.length, 20);
            assert.ok(!seen.has(identity), "fixture ID reused: " + identity);
            seen.add(identity);
            // Never delete an existing identity with FK SET NULL via REPLACE.
            assert.match(row.sql, /ON CONFLICT\(id\) DO UPDATE SET/);
          }
        }
      }
    }
  }
  assert.equal(seen.size, 1560);
});

test("MIG-0639: SA-092..097 X ID merge lifecycle routes have genuine bounded fixtures", async () => {
  const scenarios = new Map(buildScenarios({ adminToken: "bench" }).map((scenario) => [scenario.id, scenario]));
  const cases = [
    ["SA-092", 200, 200, 400],
    ["SA-093", 200, 200, 404],
    ["SA-094", 200, 200, 404],
    ["SA-095", 200, 200, 404],
    ["SA-096", 200, 200, 400],
    ["SA-097", 200, 200, 400],
  ];
  const previousBenchDebug = process.env.BENCH_DEBUG;
  process.env.BENCH_DEBUG = "1";
  const target = await createInprocTarget({ adminToken: "bench" });
  try {
    for (const [id, normalStatus, limitStatus, invalidStatus] of cases) {
      const scenario = scenarios.get(id);
      assert.ok(scenario, id + " must be in the default inventory");
      assert.deepEqual(Object.keys(scenario.kinds), ["normal", "limit", "invalid"], id);
      for (const [kind, expected] of [
        ["normal", normalStatus],
        ["limit", limitStatus],
        ["invalid", invalidStatus],
      ]) {
        const spec = scenario.kinds[kind](0, "cpu_merge_" + id + "_" + kind);
        if (spec.setup) {
          await target.exec(spec.setup);
          // Same parent+child setup must be replay-safe with real SQLite FKs.
          // Do this outside the measured request, retaining the HTTP oracle.
          if (id === "SA-095" || id === "SA-097") await target.exec(spec.setup);
        }
        const actual = await target.run(spec);
        assert.equal(actual.status, expected, id + "/" + kind + " " + JSON.stringify(actual));
      }
    }
  } finally {
    await target.close();
    if (previousBenchDebug === undefined) delete process.env.BENCH_DEBUG;
    else process.env.BENCH_DEBUG = previousBenchDebug;
  }
});

test('MIG-0639: benchmark HTTP requests never follow redirects or admit followed receipts', async () => {
  assert.equal(globalThis.fetch, nativeBenchmarkFetch, 'generated Worker tests must restore native fetch');
  const requests = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url]);
    req.resume();
    const code = Number(req.url.slice(1));
    if ([301,302,303,307,308].includes(code)) {
      res.writeHead(code, { Location: '/destination', 'Content-Type': 'text/plain' });
      res.end('original redirect');
    } else {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('destination');
    }
  });
  try {
    await new Promise((resolve,reject) => {
      server.once('error',reject);
      server.listen(0,'127.0.0.1',resolve);
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const method of ['GET','POST']) {
      for (const status of [301,302,303,307,308]) {
        for (const redirect of [undefined,'follow','manual']) {
          const start = requests.length;
          const response = await fetchWithDeadline(base+'/'+status, {
            method, ...(method==='POST'?{body:'synthetic'}:{}), redirect,
          });
          assert.equal(response.status,status);
          assert.equal(response.headers.get('location'),'/destination');
          assert.equal(await response.text(),'original redirect');
          assert.deepEqual(requests.slice(start),[[method,'/'+status]]);
        }
      }
    }
    const start = requests.length;
    const normal = await fetchWithDeadline(base+'/normal');
    assert.equal(normal.status,200);
    assert.equal(await normal.text(),'destination');
    assert.deepEqual(requests.slice(start),[['GET','/normal']]);
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve=>server.close(resolve));
  }
  let drains=0,cancels=0;
  await assert.rejects(fetchWithDeadline('http://127.0.0.1:1/fixture',{}, {
    fetchImpl: async (_url,init)=>{
      assert.equal(init.redirect,'manual');
      return {redirected:true,body:{cancel(){cancels++;return new Promise(()=>{});}},
        arrayBuffer(){drains++;return Promise.resolve(new ArrayBuffer(0));}};
    },
  }),error=>error.cause?.message==='benchmark transport followed a redirect');
  assert.equal(drains,0);
  assert.equal(cancels,1);
});

test("MIG-0639: benchmark body admission is byte/chunk bounded and disposes late or rejected bodies", { timeout: 10000 }, async () => {
  const request = (body, init={}) => fetchWithDeadline("http://127.0.0.1:1/fixture", {}, {
    fetchImpl:async()=>new Response(body,{status:200,...init}),
  });
  const byteLimit=16*1024*1024, chunkLimit=65536;
  for(const extra of [0,1]) {
    let sent=0,cancels=0;
    const body=new ReadableStream({pull(c){
      if(sent===2+extra){c.close();return;}
      c.enqueue(new Uint8Array(sent++===2?1:byteLimit/2));
    },cancel(){cancels++;return new Promise(()=>{});}}, {highWaterMark:0});
    if(extra) {
      await assert.rejects(request(body),e=>e.cause?.message==="benchmark response exceeds byte limit");
      assert.equal(cancels,1);
    } else {
      assert.equal((await (await request(body)).arrayBuffer()).byteLength,byteLimit);
      assert.equal(cancels,0);
    }
    assert.equal(body.locked,false);
  }
  for(const extra of [0,1]) {
    let sent=0,cancels=0;
    const body=new ReadableStream({pull(c){
      if(sent===chunkLimit+extra){c.close();return;}
      sent++;c.enqueue(new Uint8Array(0));
    },cancel(){cancels++;throw new Error("cancel failed");}}, {highWaterMark:0});
    if(extra) {
      await assert.rejects(request(body),e=>e.cause?.message==="benchmark response exceeds chunk limit");
      assert.equal(cancels,1);
    } else {
      assert.equal((await (await request(body)).arrayBuffer()).byteLength,0);
      assert.equal(cancels,0);
    }
    assert.equal(body.locked,false);
  }
  for(const phase of ["request","body"])for(const rejectLate of [false,true]) {
    let expire,enter,resolveLate,rejectLatePromise,cancels=0,reads=0,releases=0,clears=0;
    const entered=new Promise(r=>{enter=r;});
    const late=new Promise((r,j)=>{resolveLate=r;rejectLatePromise=j;});
    const response={status:200,redirected:false,headers:new Headers(),body:{
      cancel(){cancels++;return new Promise(()=>{});},
      getReader(){return {read(){reads++;enter();return late;},
        cancel(){cancels++;return new Promise(()=>{});},releaseLock(){releases++;}};},
    }};
    const pending=fetchWithDeadline("http://127.0.0.1:1/fixture",{}, {
      fetchImpl:async()=>{if(phase==="request"){enter();return late;}return response;},
      setTimer(fn){expire=fn;return 1;},clearTimer(){clears++;},
    });
    await entered;expire();
    await assert.rejects(pending,/timed out/);
    if(rejectLate)rejectLatePromise(new Error("late rejection"));
    else resolveLate(phase==="request"?response:{done:false,value:new Uint8Array([1])});
    await new Promise(r=>setImmediate(r));
    assert.equal(reads,phase==="body"?1:0);
    assert.equal(releases,phase==="body"?1:0);
    assert.equal(cancels,phase==="body"||!rejectLate?1:0);
    assert.equal(clears,1);
  }
  // Do not let Response's WebIDL coercion supply an unobserved 200 or
  // erase missing redirect/headers evidence. Reject before reading bytes.
  for (const patch of [
    {status:undefined}, {status:"200"}, {status:200.9}, {status:65736},
    {status:null}, {status:NaN}, {status:Infinity}, {status:199}, {status:600},
    {redirected:undefined}, {redirected:null}, {redirected:0}, {redirected:"false"},
    {headers:undefined}, {headers:null}, {headers:{}},
  ]) {
    let reads=0,cancels=0;
    const response={status:200,redirected:false,headers:new Headers(),...patch,body:{
      getReader(){reads++;throw Error("invalid receipt must not read body");},
      cancel(){cancels++;return new Promise(()=>{});},
    }};
    await assert.rejects(fetchWithDeadline("http://127.0.0.1:1/fixture",{}, {fetchImpl:async()=>response}),
      error=>error.cause?.message==="benchmark response has incomplete HTTP receipt");
    assert.equal(reads,0);assert.equal(cancels,1);
  }
  // Snapshot the admitted HTTP metadata before the reader can mutate it.
  for (const status of [200,302,503]) {
    let reads=0,releases=0,cancels=0;
    const response={status,statusText:"original",redirected:false,headers:new Headers({"x-bench":"original"}),body:{getReader(){return {
      async read(){
        if(reads++===0){response.status=201;response.statusText="changed";response.redirected=true;response.headers.set("x-bench","changed");return {done:false,value:new Uint8Array([65])};}
        return {done:true,value:undefined};
      },cancel(){cancels++;},releaseLock(){releases++;},
    };}}};
    const result=await fetchWithDeadline("http://127.0.0.1:1/fixture",{}, {fetchImpl:async()=>response});
    assert.equal(result.status,status);assert.equal(result.statusText,"original");
    assert.equal(result.headers.get("x-bench"),"original");assert.equal(await result.text(),"A");
    assert.equal(reads,2);assert.equal(releases,1);assert.equal(cancels,0);
  }
  // Default readers must report an explicit boolean done and no value at EOF.
  // A prefix matching the expected response is not a complete byte receipt.
  for(const receipt of [null, [], {}, {done:1}, {done:"false"}, {done:true,value:new Uint8Array([3])}]) {
    let reads=0,cancels=0,releases=0;
    const response={status:200,redirected:false,headers:new Headers(),body:{getReader(){return {
      read:async()=>reads++===0?{done:false,value:new Uint8Array([1,2])}:receipt,
      cancel(){cancels++;return new Promise(()=>{});},releaseLock(){releases++;}
    };}}};
    await assert.rejects(fetchWithDeadline("http://127.0.0.1:1/fixture",{}, {fetchImpl:async()=>response}),
      error=>error.cause?.message==="benchmark response has invalid stream receipt");
    assert.equal(reads,2);assert.equal(cancels,1);assert.equal(releases,1);
  }
  // A streaming transport can reuse a backing array. Copy each received
  // view before the next read mutates it, and charge only its visible bytes.
  for (const limit of [5,6,7]) {
    const backing = new Uint8Array(8);
    let reads = 0, cancels = 0, releases = 0;
    const response = {status:200,redirected:false,headers:new Headers(),body:{getReader(){return {
      async read(){
        if (reads === 2) { backing.fill(255); reads++; return {done:true,value:undefined}; }
        backing.fill(99);
        const view = backing.subarray(2,5);
        view.set(reads++ === 0 ? [1,2,3] : [4,5,6]);
        return {done:false,value:view};
      },
      cancel(){cancels++;},releaseLock(){releases++;},
    };}}};
    const pending = fetchWithDeadline("http://127.0.0.1:1/fixture",{}, {
      maxResponseBytes:limit,fetchImpl:async()=>response,
    });
    if (limit < 6) {
      await assert.rejects(pending,e=>e.cause?.message==="benchmark response exceeds byte limit");
      assert.equal(reads,2);assert.equal(cancels,1);
    } else {
      assert.deepEqual([...new Uint8Array(await (await pending).arrayBuffer())],[1,2,3,4,5,6]);
      assert.equal(reads,3);assert.equal(cancels,0);
    }
    assert.equal(releases,1);
  }
  const normal=await request(new Uint8Array([0,255,1]),{headers:{"content-length":"3","content-encoding":"gzip","transfer-encoding":"chunked","x-bench":"receipt"}});
  assert.deepEqual([...new Uint8Array(await normal.arrayBuffer())],[0,255,1]);
  assert.equal(normal.headers.get("x-bench"),"receipt");
  for(const name of ["content-length","content-encoding","transfer-encoding"])assert.equal(normal.headers.get(name),null);
  for(const status of [204,304]){
    const response=await request(null,{status});
    assert.equal(response.status,status);assert.equal(response.body,null);
  }
});


test("MIG-0639: benchmark byte receipts use native view length and preserve exact visible bytes", async () => {
  for (const mode of ["plain", "buffer", "length", "byteLength", "accessor", "byteAccessor", "subclass"]) {
    for (const limit of [5, 6, 7]) {
      let reads = 0, cancels = 0, releases = 0;
      const response = {status: 200, redirected: false, headers: new Headers(), body: {getReader() { return {
        async read() {
          if (reads === 2) { reads++; return {done: true, value: undefined}; }
          const backing = Uint8Array.from([99, 1 + reads * 3, 2 + reads * 3, 3 + reads * 3, 99]);
          let value = backing.subarray(1, 4);
          if (mode === "buffer") value = Buffer.from(value);
          if (mode === "length" || mode === "byteLength") Object.defineProperty(value, mode, {value: 0});
          if (mode === "accessor" || mode === "byteAccessor") Object.defineProperty(value,
            mode === "accessor" ? "length" : "byteLength", {get() {throw Error("adapter metadata");}});
          if (mode === "subclass") { class Bytes extends Uint8Array {} value = new Bytes(value); }
          reads++;
          return {done: false, value};
        },
        cancel() {cancels++;},
        releaseLock() {releases++;},
      };}}};
      const pending = fetchWithDeadline("http://127.0.0.1:1/fixture", {}, {
        maxResponseBytes: limit, fetchImpl: async () => response,
      });
      if (limit < 6) {
        await assert.rejects(pending, error => error.cause?.message === "benchmark response exceeds byte limit");
        assert.equal(reads, 2);
        assert.equal(cancels, 1);
      } else {
        assert.deepEqual([...new Uint8Array(await (await pending).arrayBuffer())], [1,2,3,4,5,6]);
        assert.equal(reads, 3);
        assert.equal(cancels, 0);
      }
      assert.equal(releases, 1);
    }
  }
});

test("MIG-0639: inspector discovery admits one bounded local target without redirecting", async () => {
  const { once } = await import("node:events");
  const target = url => [{ webSocketDebuggerUrl: url }];
  for (const port of [1, 80, 1024, 9239, 65535]) {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      assert.equal(requireBenchmarkInspectorUrl(target("ws://" + host + ":" + port + "/devtools/worker?x=1"), port),
        "ws://127.0.0.1" + (port === 80 ? "" : ":" + port) + "/devtools/worker?x=1");
    }
    for (const host of ["127.0.0.2", "example.invalid", "0.0.0.0", "[::]"]) {
      assert.throws(() => requireBenchmarkInspectorUrl(target("ws://" + host + ":" + port + "/x"), port), /invalid local inspector target/);
    }
    for (const url of ["wss://localhost:" + port + "/x", "http://localhost:" + port + "/x",
      "ws://u:p@localhost:" + port + "/x", "ws://localhost:" + port + "/x#other",
      "ws://localhost:" + (port === 65535 ? 65534 : port + 1) + "/x", "garbage"]) {
      assert.throws(() => requireBenchmarkInspectorUrl(target(url), port), /invalid local inspector target/);
    }
  }
  const row = target("ws://localhost:9239/x")[0];
  for (const invalid of [[], [row, row], null, {}, [null], [{}], Array(1), [Object.create(row)]]) {
    assert.throws(() => requireBenchmarkInspectorUrl(invalid, 9239), /local inspector target/);
  }
  let getters = 0;
  const array = Array(1);
  Object.defineProperty(array, "0", { get() { getters++; return row; } });
  assert.throws(() => requireBenchmarkInspectorUrl(array, 9239), /invalid local inspector target/);
  assert.throws(() => requireBenchmarkInspectorUrl([Object.defineProperty({}, "webSocketDebuggerUrl", {
    get() { getters++; return row.webSocketDebuggerUrl; },
  })], 9239), /invalid local inspector target/);
  assert.equal(getters, 0);
  for (const port of [0, -1, 65536, NaN, "9239"]) {
    assert.throws(() => requireBenchmarkInspectorUrl([row], port), /ambiguous local inspector target/);
    await assert.rejects(() => readBenchmarkInspectorDiscovery(port, 3000), /invalid local inspector port/);
  }
  let mode = "good", requests = 0, landing = 0;
  const server = createServer((req, res) => {
    requests++;
    if (req.url === "/landing") { landing++; res.end("[]"); return; }
    const port = server.address().port;
    const json = JSON.stringify(target("ws://localhost:" + port + "/devtools/worker"));
    if (mode === "redirect") { res.writeHead(302, { Location: "/landing" }); res.end(); return; }
    if (mode === "partial") res.writeHead(206, { "Content-Range": "bytes 0-1/3" });
    if (mode === "range") res.setHeader("Content-Range", "");
    if (mode === "error") res.statusCode = 503;
    if (mode === "oversize") { res.end(json + " ".repeat(65537 - json.length)); return; }
    if (mode === "exact") { res.end(json + " ".repeat(65536 - json.length)); return; }
    if (mode === "foreign") { res.end(JSON.stringify(target("ws://example.invalid:" + port + "/x"))); return; }
    if (mode === "multi") { res.end(JSON.stringify([...JSON.parse(json), ...JSON.parse(json)])); return; }
    if (mode === "malformed") { res.end("{"); return; }
    res.end(json);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  try {
    for (mode of ["good", "exact"]) {
      assert.equal(await readBenchmarkInspectorDiscovery(port, 3000), "ws://127.0.0.1:" + port + "/devtools/worker");
    }
    for (mode of ["redirect", "partial", "range", "error", "oversize", "foreign", "multi", "malformed"]) {
      await assert.rejects(() => readBenchmarkInspectorDiscovery(port, 3000), /inspector discovery|local inspector target|JSON/);
    }
    assert.equal(landing, 0);
    assert.equal(requests, 10);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
  for (const maxResponseBytes of [0, -1, NaN, 1.5, 16777217, "64"]) {
    let calls = 0;
    await assert.rejects(() => fetchWithDeadline("http://invalid", {}, {
      maxResponseBytes, fetchImpl: () => { calls++; },
    }), /invalid response byte limit/);
    assert.equal(calls, 0);
  }
  for (const n of [1, 2, 65536, 65537]) {
    const bytes = new Uint8Array(n);
    const opts = { maxResponseBytes: 65536, fetchImpl: async () => new Response(bytes), timeoutMs: 3000 };
    if (n <= 65536) assert.equal((await (await fetchWithDeadline("http://stub", {}, opts)).arrayBuffer()).byteLength, n);
    else await assert.rejects(() => fetchWithDeadline("http://stub", {}, opts),
      error => error.cause?.message === "benchmark response exceeds byte limit");
  }
  assert.equal((await (await fetchWithDeadline("http://stub", {}, {
    fetchImpl: async () => new Response(new Uint8Array(65537)),
  })).arrayBuffer()).byteLength, 65537);
});


test("MIG-0639: profiler execution context matches completed HTTP build and ordinal", async () => {
  const receipt = { workerBuild: "b61", requestOrdinal: 1 };
  const result = value => ({ id: 1, result: { result: { type: "string", value } } });
  for (const invalid of [
    null, {}, {workerBuild:"b61",requestOrdinal:0}, {workerBuild:"b61",requestOrdinal:"1"},
    {workerBuild:"b61",requestOrdinal:1.5}, {workerBuild:"b61",requestOrdinal:9007199254740992},
    {workerBuild:"b:61",requestOrdinal:1},
  ]) {
    let calls=0;
    await assert.rejects(() => requireBenchmarkInspectorIdentity(async () => {calls++;}, invalid), /invalid HTTP receipt/);
    assert.equal(calls,0);
  }
  for (const reply of [
    null, {}, {id:1,error:{}}, {id:1,result:{}}, result("b60:1"), result("b61:2"),
    result("b61:01"), result("b61:1\\n"), {id:1,result:{result:{type:"number",value:"b61:1"}}},
    {id:1,result:{result:{type:"string",value:"b61:1"},exceptionDetails:{}}},
    {id:1,result:{result:{type:"object",subtype:"null",value:null}}},
  ]) {
    const calls=[];
    await assert.rejects(() => requireBenchmarkInspectorIdentity(async (method,params) => {
      calls.push([method,params]); return reply;
    }, receipt), /Runtime.evaluate failed|worker build or request ordinal mismatch/);
    assert.equal(calls.length,1);
    assert.equal(calls[0][0],"Runtime.evaluate");
    assert.equal(calls[0][1].returnByValue,true);
  }
  const calls=[];
  await requireBenchmarkInspectorIdentity(async (method,params) => {
    calls.push([method,params]);return result("b61:1");
  },receipt);
  assert.equal(calls.length,1);
  assert.equal(calls[0][1].silent,true);
  await assert.rejects(() => requireBenchmarkInspectorIdentity(async () => {throw Error("transport closed");},receipt), /transport closed/);
});

test("MIG-0639: native Inspector identity evaluation is outside CPU profile", async () => {
  const {Session} = await import("node:inspector/promises");
  const session=new Session(), previous=globalThis.__flamenodeBenchIdentity;
  const trace=[];
  session.connect();
  let id=0;
  const call=async (method,params={}) => {
    trace.push(method);
    return {id:++id,result:await session.post(method,params)};
  };
  try {
    await call("Profiler.enable");
    for (const [build,ordinal] of [["b0",40],["b61",1],["b62",1]]) {
      globalThis.__flamenodeBenchIdentity={build,requests:ordinal-1};
      await call("Profiler.start");
      // Simulate a request increment in this real Node execution context.
      globalThis.__flamenodeBenchIdentity.requests++;
      await call("Profiler.stop");
      await requireBenchmarkInspectorIdentity(call,{workerBuild:build,requestOrdinal:ordinal});
      assert.deepEqual(trace.slice(-3),["Profiler.start","Profiler.stop","Runtime.evaluate"]);
      await assert.rejects(() => requireBenchmarkInspectorIdentity(call,{workerBuild:build,requestOrdinal:ordinal+1}),/ordinal mismatch/);
      await assert.rejects(() => requireBenchmarkInspectorIdentity(call,{workerBuild:build+"stale",requestOrdinal:ordinal}),/ordinal mismatch/);
    }
    delete globalThis.__flamenodeBenchIdentity;
    await assert.rejects(() => requireBenchmarkInspectorIdentity(call,{workerBuild:"b62",requestOrdinal:1}),/ordinal mismatch/);
  } finally {
    session.disconnect();
    if(previous===undefined) delete globalThis.__flamenodeBenchIdentity;
    else globalThis.__flamenodeBenchIdentity=previous;
  }
});

test("MIG-0639: inspector attach separates discovery and handshake deadlines, runs warmup fetch, and records diagnostics", async () => {
  // 1) Discovery consuming almost all of its 5s budget must not starve handshake deadline.
  let clockMs = 1000;
  const order = [];
  const discoveryTimeouts = [];
  const handshakeTimeouts = [];
  const waitOpenTimeouts = [];
  const fakeSocket = { on() {}, terminate() {}, readyState: 1 };
  const fakeSession = { close() {}, call: async () => ({ result: {} }) };

  const attached = await attachBenchmarkInspector({
    inspectorPort: 9239,
    discoveryTimeoutMs: 5_000,
    discoveryDeadlineMs: 5_000,
    handshakeTimeoutMs: 10_000,
    handshakeDeadlineMs: 15_000,
    now: () => clockMs,
    sleepFn: async (ms) => { clockMs += ms; },
    warmupFetch: async () => {
      order.push("warmup");
      clockMs += 200;
    },
    discover: async (_port, timeoutMs) => {
      order.push("discover");
      discoveryTimeouts.push(timeoutMs);
      clockMs += 4_800; // Nearly exhausts 5s discovery deadline
      return {
        url: "ws://127.0.0.1:9239/devtools/worker",
        discoveryJson: '[{"webSocketDebuggerUrl":"ws://127.0.0.1:9239/devtools/worker"}]',
        status: 200,
      };
    },
    createSocket: (url, timeoutMs) => {
      order.push("socket:" + url);
      handshakeTimeouts.push(timeoutMs);
      return fakeSocket;
    },
    waitOpen: async (_sock, timeoutMs) => {
      order.push("open");
      waitOpenTimeouts.push(timeoutMs);
      clockMs += 300;
    },
    createSession: () => fakeSession,
    initSession: async () => { order.push("init"); },
  });

  assert.deepEqual(order, [
    "warmup",
    "discover",
    "socket:ws://127.0.0.1:9239/devtools/worker",
    "open",
    "init",
  ]);
  assert.deepEqual(discoveryTimeouts, [5_000]);
  // Handshake gets its full independent 10_000ms timeout despite 4_800ms discovery.
  assert.deepEqual(handshakeTimeouts, [10_000]);
  assert.deepEqual(waitOpenTimeouts, [10_000]);
  assert.equal(attached.diagnostics.warmup.status, "ok");
  assert.equal(attached.diagnostics.warmup.elapsedMs, 200);
  assert.equal(attached.diagnostics.discoveryElapsedMs, 4_800);
  assert.equal(attached.diagnostics.handshakeElapsedMs, 300);
  assert.equal(attached.diagnostics.totalElapsedMs, 5_300);
  assert.match(attached.diagnostics.discoveryJson, /devtools\/worker/);

  // 2) Cold attach omits warmupFetch and records warmup as skipped.
  let coldClock = 0;
  const coldAttached = await attachBenchmarkInspector({
    inspectorPort: 9239,
    warmupFetch: null,
    now: () => coldClock,
    sleepFn: async (ms) => { coldClock += ms; },
    discover: async () => ({ url: "ws://127.0.0.1:9239/devtools/cold", discoveryJson: "[]", status: 200 }),
    createSocket: () => fakeSocket,
    waitOpen: async () => {},
    createSession: () => fakeSession,
  });
  assert.equal(coldAttached.diagnostics.warmup.status, "skipped");

  // 3) Handshake failure includes elapsed times, /json payload, and wrangler stderr tail.
  let failClock = 0;
  await assert.rejects(
    () => attachBenchmarkInspector({
      inspectorPort: 9239,
      discoveryTimeoutMs: 5_000,
      discoveryDeadlineMs: 5_000,
      handshakeTimeoutMs: 400,
      handshakeDeadlineMs: 500,
      retryDelayMs: 100,
      now: () => failClock,
      sleepFn: async (ms) => { failClock += ms; },
      warmupFetch: async () => { failClock += 50; },
      discover: async () => {
        failClock += 100;
        return {
          url: "ws://127.0.0.1:9239/devtools/worker",
          discoveryJson: '[{"id":"w1","webSocketDebuggerUrl":"ws://127.0.0.1:9239/devtools/worker"}]',
          status: 200,
        };
      },
      createSocket: () => fakeSocket,
      waitOpen: async () => {
        failClock += 400;
        throw new Error("inspector WebSocket open timed out");
      },
      getStderrTail: () => "wrangler stderr: inspector proxy stalled",
      getLogTail: () => "wrangler stdout: ready on 8788",
    }),
    (err) => {
      assert.match(err.message, /could not attach to the workerd inspector \(handshake\): inspector WebSocket open timed out/);
      assert.match(err.message, /totalElapsedMs=\d+/);
      assert.match(err.message, /warmup=ok \(50ms\)/);
      assert.match(err.message, /discoveryElapsedMs=100/);
      assert.match(err.message, /handshakeElapsedMs=\d+/);
      assert.match(err.message, /\/json: \[\{"id":"w1"/);
      assert.match(err.message, /wrangler stderr tail:\nwrangler stderr: inspector proxy stalled/);
      return true;
    },
  );

  // 4) Discovery failure preserves last /json payload and stderr diagnostics.
  let discFailClock = 0;
  await assert.rejects(
    () => attachBenchmarkInspector({
      inspectorPort: 9239,
      discoveryTimeoutMs: 200,
      discoveryDeadlineMs: 250,
      retryDelayMs: 50,
      now: () => discFailClock,
      sleepFn: async (ms) => { discFailClock += ms; },
      discover: async () => {
        discFailClock += 200;
        const err = new Error("ambiguous local inspector target");
        err.discoveryJson = "[]";
        throw err;
      },
      createSocket: () => fakeSocket,
      getStderrTail: () => "wrangler stderr: no isolate yet",
    }),
    (err) => {
      assert.match(err.message, /could not attach to the workerd inspector \(discovery\): ambiguous local inspector target/);
      assert.match(err.message, /\/json: \[\]/);
      assert.match(err.message, /wrangler stderr tail:\nwrangler stderr: no isolate yet/);
      return true;
    },
  );
});

test("MIG-0639: /__bench/cache-delete and /__bench/r2 enforce bounded integer counts and explicit methods", async () => {
  const originalCaches = globalThis.caches;
  const deleted = [];
  const puts = [];
  const r2Deletes = [];
  globalThis.caches = {
    default: {
      async delete(req) {
        deleted.push(new URL(req.url).pathname);
        return true;
      },
    },
  };
  try {
    const worker = await loadReplayWorker("ctrl-guards", null, 'return new Response("app");');
    const BUCKET = {
      async put(key, body) { puts.push([key, body]); },
      async delete(key) { r2Deletes.push(key); },
    };
    for (const badN of ["-1", "1.5", "abc", "2d", "01", "1001", ""]) {
      const res = await worker.fetch(new Request(`http://bench.local/__bench/cache-delete?n=${encodeURIComponent(badN)}`), { BUCKET }, {});
      assert.equal(res.status, 400, `cache-delete bad n=${JSON.stringify(badN)}`);
    }
    const okDel = await worker.fetch(new Request("http://bench.local/__bench/cache-delete?n=2"), { BUCKET }, {});
    assert.equal(okDel.status, 200);
    const okDel10 = await worker.fetch(new Request("http://bench.local/__bench/cache-delete?n=10"), { BUCKET }, {});
    assert.equal(okDel10.status, 200);
    assert.equal(deleted.length, 12);
    assert.deepEqual(deleted.slice(0, 2), ["/__bench/k0", "/__bench/k1"]);

    const emptyKey = await worker.fetch(new Request("http://bench.local/__bench/r2?key=", { method: "PUT", body: "x" }), { BUCKET }, {});
    assert.equal(emptyKey.status, 400);
    for (const badMethod of ["GET", "POST", "PATCH"]) {
      const res = await worker.fetch(new Request("http://bench.local/__bench/r2?key=k1", { method: badMethod }), { BUCKET }, {});
      assert.equal(res.status, 405, badMethod);
      assert.equal(res.headers.get("allow"), "PUT, DELETE");
    }
    const okPut = await worker.fetch(new Request("http://bench.local/__bench/r2?key=k1", { method: "PUT", body: "v1" }), { BUCKET }, {});
    assert.equal(okPut.status, 200);
    const okR2Del = await worker.fetch(new Request("http://bench.local/__bench/r2?key=k1", { method: "DELETE" }), { BUCKET }, {});
    assert.equal(okR2Del.status, 200);
    assert.deepEqual(puts, [["k1", "v1"]]);
    assert.deepEqual(r2Deletes, ["k1"]);
  } finally {
    globalThis.caches = originalCaches;
  }
});

test("MIG-0639: attachBenchmarkInspector clamps retry discovery timeout to remaining handshake deadline", async () => {
  let clock = 0;
  const discoverTimeouts = [];
  await assert.rejects(
    () => attachBenchmarkInspector({
      inspectorPort: 9239,
      discoveryTimeoutMs: 5_000,
      discoveryDeadlineMs: 1_000,
      handshakeTimeoutMs: 1_000,
      handshakeDeadlineMs: 1_200,
      retryDelayMs: 50,
      now: () => clock,
      sleepFn: async (ms) => { clock += ms; },
      discover: async (_port, timeoutMs) => {
        discoverTimeouts.push(timeoutMs);
        return { url: "ws://127.0.0.1:9239/devtools/page/w1", discoveryJson: '[{"id":"w1"}]' };
      },
      createSocket: () => ({ readyState: 0, on() {}, terminate() {} }),
      waitOpen: async (_sock, timeoutMs) => {
        clock += timeoutMs;
        throw new Error("inspector WebSocket open timed out");
      },
    }),
    /could not attach to the workerd inspector \(handshake\)/,
  );
  assert.deepEqual(discoverTimeouts, [1_000, 150]);
});
