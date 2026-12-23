#!/usr/bin/env node
/**
 * MIG-0606 U01: LOCAL-ONLY CPU benchmark harness for the Hono API (apps/api).
 *
 * Never deploys, never uses --remote, never calls a Cloudflare account API.
 * Every number it prints is a LOCAL measurement, not a production value.
 *
 *   --mode wrangler (default)  `wrangler dev --local` (workerd, local D1 built from
 *                              repo migrations, local R2). CPU = calibrated V8
 *                              sampling profiler; the largest observed sampling
 *                              quantum bounds resolution. Not platform cpuTime.
 *   --mode inproc              Hono app in this Node process, D1 emulated by
 *                              node:sqlite on the same migrations. Time = performance.now()
 *                              wall delta around app.fetch (microsecond resolution). A PROXY:
 *                              Node/V8 wall time (includes GC/scheduler noise), no workerd, D1
 *                              I/O not included. process.cpuUsage() was rejected: on Windows it
 *                              ticks in ~15.6ms steps. No cold kind (needs a fresh isolate).
 *   --dry-run                  print the plan and a self-check of the aggregation; run nothing.
 *
 * Judged by MAX against ZERO_1102.md section 3 (S2 < 7ms, S3 < 8ms, S4 <= 2ms).
 * p50/p95/p99 are recorded but never decide pass/fail.
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TextDecoder } from "node:util";
import { isMainThread, parentPort, threadId, Worker, workerData } from "node:worker_threads";

// ---------------------------------------------------------------- pure logic

// MIG-0639 / #918 fixture descriptors: generated lazily outside any request timer.
// This catalog alone does not register a scenario or establish CPU acceptance.
export function operationModeMirrorFixtureCases() {
  const sizes = [65535, 65536, 65537, 256 * 1024, 1024 * 1024, 4 * 1024 * 1024];
  const shapes = ["plain-reason", "multibyte", "escaped-reason", "deep-array", "deep-object", "dense-array", "dense-string-array", "mixed-string-array", "malformed-string-array", "dense-object", "long-integer", "long-exponent", "duplicate-mode", "malformed-tail"];
  return ["canonical", ...sizes.flatMap(size => shapes.map(shape => `${shape}:${size}`))];
}

export function buildOperationModeMirrorFixture(id) {
  if (!operationModeMirrorFixtureCases().includes(id)) throw new Error("unknown operation-mode mirror fixture");
  const fixedReason = "bounded note";
  const mode = "maintenance";
  const canonicalReason = "\u0001".repeat(500);
  if (id === "canonical") {
    // A safe synthetic Unix-seconds timestamp, not a claim about all possible writer timestamps.
    const raw = JSON.stringify({ mode: "static_only", reason: canonicalReason, updated_at: 99999999999999 });
    return { id, raw, bytes: Buffer.byteLength(raw, "utf8"), expected: { mode: "static_only", reason: canonicalReason }, valid: true, updatedAt: 99999999999999 };
  }
  const [shape, sizeText] = id.split(":");
  const size = Number(sizeText);
  // All generated tokens other than the explicit multibyte fill are ASCII.
  const prefix = '{"mode":"maintenance","updated_at":1,"reason":"bounded note","extra":';
  const reasonPrefix = '{"mode":"maintenance","updated_at":1,"reason":"';
  const rootNumber = '{"mode":"maintenance","reason":"bounded note","updated_at":';
  const fit = (start, unit, end, pad = " ") => {
    const remaining = size - Buffer.byteLength(start + end, "utf8");
    if (remaining < 0) throw new Error("fixture size too small");
    const n = Buffer.byteLength(unit, "utf8");
    return start + unit.repeat(Math.floor(remaining / n)) + pad.repeat(remaining % n) + end;
  };
  const nested = (open, close, maxDepth) => {
    const remaining = size - prefix.length - 2; // scalar 0 and final root brace
    const depth = Math.min(maxDepth, Math.floor(remaining / (open.length + close.length)));
    const core = open.repeat(depth) + "0" + close.repeat(depth);
    return prefix + core + " ".repeat(size - prefix.length - core.length - 1) + "}";
  };
  let raw, valid = true, expectedMode = mode, expectedReason = size <= 65536 ? fixedReason : null, updatedAt = 1;
  switch (shape) {
    case "plain-reason":
      raw = fit(reasonPrefix, "x", '"}', "x"); expectedReason = null; break;
    case "multibyte":
      raw = fit(prefix + '"', "日", '"}', "x"); break;
    case "escaped-reason":
      raw = fit(reasonPrefix, "\\u0001", '"}', "x"); expectedReason = null; break;
    case "deep-array":
      raw = nested("[", "]", 65536); break;
    case "deep-object":
      raw = nested('{"x":', "}", 32768); break;
    case "dense-array":
      raw = fit(prefix + "[", "0,", "0]}"); break;
    case "dense-string-array":
      raw = fit(prefix + "[0,", '"","日","🚀","a,b","{}[]",', "0]}"); break;
    case "mixed-string-array":
      raw = fit(prefix + "[0,", '"short","' + "x".repeat(32) + '","' + "y".repeat(33) + '","\\u0061",{},[1,2],', "0]}"); break;
    case "malformed-string-array":
      raw = fit(prefix + "[0,", '"","日","🚀","a,b","{}[]",', '"\\x"]}'); valid = false; expectedMode = "normal"; expectedReason = null; updatedAt = null; break;
    case "dense-object":
      raw = fit(prefix + "{", '"x":0,', '"z":0}}'); break;
    case "long-integer":
      raw = fit(rootNumber, "9", "}", "9"); valid = false; expectedMode = "normal"; expectedReason = null; updatedAt = null; break;
    case "long-exponent":
      raw = fit(rootNumber + "1e-", "9", "}", "9"); updatedAt = 0; break;
    case "duplicate-mode":
      raw = fit('{"mode":"normal","updated_at":1,"reason":"bounded note","extra":"', "x", '","mode":"maintenance"}', "x"); break;
    case "malformed-tail":
      raw = fit(prefix + '"', "x", '","tail":[1,]}', "x"); valid = false; expectedMode = "normal"; expectedReason = null; updatedAt = null; break;
    default: throw new Error("unreachable fixture shape");
  }
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes !== size) throw new Error("operation-mode mirror fixture byte mismatch");
  return { id, raw, bytes, expected: { mode: expectedMode, reason: expectedReason }, valid, updatedAt };
}

export function operationModeBannerReceiptMismatch(fixture, receipt, phase) {
  if (phase !== "miss" && phase !== "hit" && phase !== "expiry") return true;
  const expectedReads = phase === "hit" ? 0 : 1;
  if (receipt?.status !== 200 || receipt.d1 !== 0 || receipt.kvGets !== expectedReads
    || receipt.kvPuts !== 0 || receipt.kvDeletes !== 0
    || receipt.cacheControl !== "no-store"
    || typeof receipt.contentType !== "string" || !/^application\/json(?:\s*;|$)/i.test(receipt.contentType)
    || typeof receipt.body !== "string" || !Number.isSafeInteger(receipt.bytes)
    || receipt.bytes !== Buffer.byteLength(receipt.body, "utf8") || receipt.bytes > 64 * 1024) return true;
  try {
    const parsed = JSON.parse(receipt.body);
    return parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
      || Object.keys(parsed).length !== 2 || parsed.mode !== fixture.expected.mode
      || parsed.reason !== fixture.expected.reason;
  } catch { return true; }
}

export function createOperationModeKvProbe(resetCaches, digestText) {
  const key = "operation_mode:mirror";
  let receipt = null;
  return async function probe(request, env, ordinal, dispatch) {
    const url = new URL(request.url);
    if (url.pathname === "/__bench/operation-mode-kv-seed") {
      receipt = null;
      const reset = url.searchParams.get("reset");
      if (request.method !== "PUT" || !["0", "1"].includes(reset)) return new Response("bad seed request", { status: 400 });
      if (!env.KV) throw new Error("bench missing local KV binding");
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length < 1 || bytes.length > 4 * 1024 * 1024) return new Response("bad seed size", { status: 400 });
      const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      await env.KV.put(key, raw);
      if (reset === "1") resetCaches();
      return Response.json({ bytes: bytes.length, sha256: await digestText(raw), reset: reset === "1" });
    }
    if (url.pathname === "/__bench/operation-mode-kv-receipt") {
      if (request.method !== "GET" || receipt === null || url.searchParams.get("request") !== String(receipt.ordinal)) {
        return new Response("missing or stale KV receipt", { status: 409 });
      }
      const { raw, ...evidence } = receipt;
      receipt = null;
      return Response.json({ ...evidence, readBytes: raw === null ? null : new TextEncoder().encode(raw).length,
        readSha256: raw === null ? null : await digestText(raw) });
    }
    if (url.pathname !== "/api/operation-mode/banner") return null;
    receipt = null;
    if (request.method !== "GET" || request.headers.has("x-bench-script")) return new Response("native KV diagnostic only", { status: 400 });
    if (!env.KV) throw new Error("bench missing local KV binding");
    const evidence = { ordinal, kvGets: 0, kvPuts: 0, kvDeletes: 0, kvOther: 0, kvGetFailures: 0, d1: 0, raw: null };
    const reject = (field) => (..._args) => { evidence[field] += 1; throw new Error("unexpected operation in KV diagnostic: " + field); };
    const native = env.KV;
    const kv = {
      get: async (...args) => {
        evidence.kvGets += 1;
        try {
          if (args.length !== 2 || args[0] !== key || args[1]?.cacheTtl !== 30 || Object.keys(args[1]).length !== 1) {
            throw new Error("unexpected operation-mode KV key/options");
          }
          const raw = await native.get(...args);
          if (typeof raw !== "string") throw new Error("missing or non-text KV fixture");
          evidence.raw = evidence.kvGets === 1 ? raw : null;
          return raw;
        } catch (error) {
          evidence.kvGetFailures += 1;
          evidence.raw = null;
          throw error;
        }
      },
      put: reject("kvPuts"), delete: reject("kvDeletes"),
      list: reject("kvOther"), getWithMetadata: reject("kvOther"),
    };
    const db = { prepare: reject("d1"), batch: reject("d1"), exec: reject("d1"), dump: reject("d1"), withSession: reject("d1") };
    const response = await dispatch(request, { ...env, KV: kv, DB: db });
    receipt = evidence;
    return response;
  };
}

export function operationModeScannerBlobSha(content) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  return createHash("sha1").update(Buffer.from("blob " + bytes.length + "\0", "ascii")).update(bytes).digest("hex");
}

export const EXPECTED_OPERATION_MODE_SCANNER_BLOB_SHA = "b5e4cc9bc8979f3ef429f7cb1f632e409b653faf";

export function assertOperationModeScannerSource(content, expectedSha = EXPECTED_OPERATION_MODE_SCANNER_BLOB_SHA) {
  const actualSha = operationModeScannerBlobSha(content);
  if (actualSha !== expectedSha) {
    throw new Error("operation-mode KV diagnostic requires the pinned #918 scanner source; expected " + expectedSha + ", got " + actualSha);
  }
  return actualSha;
}


export function benchmarkControlProvenance(response, operation, expectedBuild = null, expectedOrdinal = null) {
  const headers = response?.headers;
  const workerBuild = headers?.get?.("x-bench-build");
  const ordinalText = headers?.get?.("x-bench-request");
  if (typeof workerBuild !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(workerBuild)
    || typeof ordinalText !== "string" || !/^[1-9][0-9]*$/.test(ordinalText)) {
    throw new Error("benchmark " + operation + " missing canonical worker provenance");
  }
  const requestOrdinal = Number(ordinalText);
  if (!Number.isSafeInteger(requestOrdinal) || requestOrdinal < 1 || String(requestOrdinal) !== ordinalText) {
    throw new Error("benchmark " + operation + " missing canonical worker provenance");
  }
  if (expectedBuild !== null && workerBuild !== expectedBuild) {
    throw new Error("benchmark " + operation + " unexpected worker generation");
  }
  if (expectedOrdinal !== null && requestOrdinal !== expectedOrdinal) {
    throw new Error("benchmark " + operation + " discontinuous worker request ordinal");
  }
  return { workerBuild, requestOrdinal };
}
/** A local serial transport must establish a fresh readiness/cold anchor
 * before certifying ordinary requests. Invalid receipts never advance it. */
export function createBenchmarkRequestTracker() {
  let lastBuild = null;
  let lastOrdinal = 0;
  const record = (response, operation, expectedBuild, reanchor) => {
    if (!reanchor && lastBuild !== expectedBuild) {
      throw new Error("benchmark " + operation + " missing worker generation anchor");
    }
    const receipt = benchmarkControlProvenance(response, operation, expectedBuild,
      reanchor ? null : lastOrdinal + 1);
    lastBuild = receipt.workerBuild;
    lastOrdinal = receipt.requestOrdinal;
    return receipt;
  };
  return {
    anchor: (response, operation, expectedBuild) => record(response, operation, expectedBuild, true),
    accept: (response, operation, expectedBuild) => record(response, operation, expectedBuild, false),
  };
}

export function operationModeKvEvidenceMismatch(fixture, seed, evidence, ordinal, phase) {
  if (!["miss", "hit", "expiry", "cold"].includes(phase)) return true;
  const gets = phase === "hit" ? 0 : 1;
  const seedReset = phase !== "cold";
  const seedOffset = phase === "miss" ? 1 : phase === "hit" ? 3 : phase === "expiry" ? 5 : null;
  const validBuild = value => typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);
  const validOrdinal = value => Number.isSafeInteger(value) && value >= 1;
  const seedProvenanceInvalid = !validBuild(seed?.workerBuild) || !validOrdinal(seed?.requestOrdinal)
    || seed.reset !== seedReset;
  const requestProvenanceInvalid = !validBuild(evidence?.workerBuild) || !validOrdinal(evidence?.requestOrdinal)
    || !validBuild(evidence?.receiptWorkerBuild) || !validOrdinal(evidence?.receiptRequestOrdinal)
    || evidence.workerBuild !== evidence.receiptWorkerBuild
    || evidence.requestOrdinal !== ordinal || evidence.receiptRequestOrdinal !== ordinal + 1;
  const seedContinuityInvalid = phase === "cold"
    ? seed?.workerBuild === evidence?.workerBuild || ordinal !== 1 || evidence?.receiptRequestOrdinal !== 2
    : seed?.workerBuild !== evidence?.workerBuild || ordinal !== seed?.requestOrdinal + seedOffset;
  return seed?.bytes !== fixture.bytes || typeof seed?.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(seed.sha256)
    || !Number.isSafeInteger(ordinal) || ordinal < 1 || evidence?.ordinal !== ordinal
    || seedProvenanceInvalid || requestProvenanceInvalid || seedContinuityInvalid
    || evidence.kvGets !== gets || evidence.kvPuts !== 0 || evidence.kvDeletes !== 0 || evidence.kvOther !== 0
    || evidence.kvGetFailures !== 0 || evidence.d1 !== 0
    || evidence.readBytes !== (gets ? fixture.bytes : null)
    || evidence.readSha256 !== (gets ? seed.sha256 : null);
}

export const BUDGETS_MS = Object.freeze({ S2: 7, S3: 8, S4: 2 });
export const WARM_KINDS = Object.freeze(["normal", "limit", "invalid"]);
export const KINDS = Object.freeze([...WARM_KINDS, "cold"]);
export const QUIET_BASELINE_MAX_MS = 4;
export const MIN_SAMPLES = 50;

/** Nearest-rank percentile over an ascending-sorted array. */
export function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function summarize(values) {
  // CPU durations cannot be negative. Invalid readings are tracked by
  // aggregate() and must never be silently accepted as enough samples.
  const sorted = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return { n: 0, p50: null, p95: null, p99: null, max: null };
  return {
    n: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1],
  };
}

/**
 * Budget verdict from the MAX only (p50/p95/p99 never decide).
 *  - resolutionMs: clock/sampler granularity; the measured max may under-read by this much.
 *  - noiseMs: the WARM-only max of BASELINE in the same run. Cold startup CPU is excluded. Noise only
 *    INFLATES a reading, so it can excuse an over-budget reading but never a passing one.
 *  - PASS         max + resolution is below the budget.
 *  - FAIL         even after subtracting the noise floor, max is at/over the budget.
 *  - INCONCLUSIVE otherwise (over budget but within noise, or too close to the budget for the clock).
 * kind "lt" = strictly below (S2/S3), "le" = at most (S4).
 */
export function judge(maxMs, budgetMs, { resolutionMs = 0, noiseMs = 0, kind = "lt" } = {}) {
  // A malformed CPU measurement, clock, or baseline must never be a PASS.
  if (![maxMs, budgetMs, resolutionMs, noiseMs].every((n) =>
    Number.isFinite(n) && n >= 0)) return "NOT_MEASURED";
  const upper = maxMs + resolutionMs;
  if (kind === "le" ? upper <= budgetMs : upper < budgetMs) return "PASS";
  // Workerd CDP durations originate as integer microseconds. Subtract in
  // that unit when the three values round-trip exactly: binary floating-point
  // milliseconds can move a net result across a strict/inclusive boundary.
  // Leave genuinely fractional-microsecond proxy values on their original path.
  const exactUs = (ms) => {
    const us = Math.round(ms * 1000);
    return Number.isSafeInteger(us) && us / 1000 === ms ? us : null;
  };
  const [maxUs, noiseUs, budgetUs] = [maxMs, noiseMs, budgetMs].map(exactUs);
  const integral = maxUs !== null && noiseUs !== null && budgetUs !== null;
  const net = integral ? maxUs - noiseUs : maxMs - noiseMs;
  const boundary = integral ? budgetUs : budgetMs;
  if (kind === "le" ? net > boundary : net >= boundary) return "FAIL";
  return "INCONCLUSIVE";
}

/**
 * Calibration is a precondition for reporting CPU statistics, not evidence of
 * meeting a route budget. A 10× synchronous burn must produce a measurable,
 * strongly increasing profile. If samples are missing or the profiler is
 * disconnected, do not let a synthetic 0ms measurement become PASS.
 */
// CDP sample deltas are integer microseconds; recover that precision from
// accumulated millisecond values without rounding to the display's 0.01ms.
function calibrationMicroseconds(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  const us = Math.round(value * 1000);
  return Number.isSafeInteger(us) ? us : null;
}

export function requireCalibrationCpuMs(receipt) {
  const us = calibrationMicroseconds(receipt?.cpuMs);
  if (receipt?.status !== 200 || us === null) {
    throw new Error("CPU profiler calibration failed: invalid calibration request receipt");
  }
  return us / 1000;
}

export function validateCpuProfilerCalibration(rows) {
  const burn = (iters) => rows.find((r) => r.route === "burn" && r.iters === iters)?.profilerBusyMs;
  const idle = burn(0);
  const light = burn(2_000_000);
  const heavy = burn(20_000_000);
  const [idleUs, lightUs, heavyUs] = [idle, light, heavy].map(calibrationMicroseconds);
  if ([idleUs, lightUs, heavyUs].some((v) => v === null)
    || lightUs < 1000 || heavyUs < 10000 || heavyUs <= lightUs * 2 || heavyUs <= idleUs + 10000) {
    throw new Error("CPU profiler calibration failed: synchronous 2M/20M burn was not consistently measurable; route CPU evidence is invalid");
  }
  return { idleMs: idleUs / 1000, lightMs: lightUs / 1000, heavyMs: heavyUs / 1000 };
}

/**
 * Require a successful Chrome DevTools Protocol response envelope. A command
 * that returns an error or omits its result cannot be used as CPU evidence.
 */
export function requireInspectorResult(reply, method, options = {}) {
  if (!reply || typeof reply !== "object" || Array.isArray(reply)
    || !Number.isSafeInteger(reply.id) || reply.id < 1
    || reply.method !== undefined) {
    throw new Error(`${method} failed: malformed inspector response`);
  }
  if (reply.error !== undefined) throw new Error(`${method} failed: inspector error`);
  if (options.allowEmptyResult === true && reply.result === undefined) {
    return {};
  }
  if (!reply.result || typeof reply.result !== "object" || Array.isArray(reply.result)) {
    throw new Error(`${method} failed: missing inspector result (keys=${Object.keys(reply).join(",")})`);
  }
  return reply.result;
}

// Correlate the stopped profiler's execution context with the HTTP receipt.
// Evaluate only AFTER the measured request and Profiler.stop, including cold
// acquisition. Do not initialize an isolate with a pre-request evaluation.
export async function requireBenchmarkInspectorIdentity(call, receipt) {
  const { workerBuild, requestOrdinal } = receipt ?? {};
  if (typeof workerBuild !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(workerBuild)
    || !Number.isSafeInteger(requestOrdinal) || requestOrdinal < 1) {
    throw new Error("benchmark inspector identity: invalid HTTP receipt");
  }
  const evaluation = requireInspectorResult(await call("Runtime.evaluate", {
    expression: '(() => { const v = globalThis.__flamenodeBenchIdentity; return v && typeof v.build === "string" && Number.isSafeInteger(v.requests) ? v.build + ":" + v.requests : null; })()',
    returnByValue: true,
    silent: true,
  }), "Runtime.evaluate");
  const remote = evaluation.result;
  if (Object.hasOwn(evaluation, "exceptionDetails") || remote?.type !== "string"
    || remote.value !== workerBuild + ":" + requestOrdinal) {
    throw new Error("benchmark inspector identity: worker build or request ordinal mismatch");
  }
}

/**
 * Convert one complete V8 CPUProfile into busy milliseconds and the largest
 * observed sample interval. Busy CPU uses non-idle samples only, but uncertainty
 * includes every interval because an idle-ending interval can contain work
 * between samples. Validate every node/sample/delta before returning; measured
 * eligibility separately requires positive observed sampled time.
 */
function decodeCpuProfileUs(profile) {
  const invalid = () => { throw new Error("CPU profiler returned malformed profile"); };
  if (!profile || typeof profile !== "object" || Array.isArray(profile)
    || !Number.isSafeInteger(profile.startTime) || profile.startTime < 0
    || !Number.isSafeInteger(profile.endTime) || profile.endTime < profile.startTime
    || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)
    || !Array.isArray(profile.timeDeltas) || profile.samples.length === 0
    || profile.samples.length !== profile.timeDeltas.length) invalid();

  const functionById = new Map();
  for (const node of profile.nodes) {
    if (!node || typeof node !== "object" || Array.isArray(node)
      || !Number.isSafeInteger(node.id) || node.id < 1 || functionById.has(node.id)
      || !node.callFrame || typeof node.callFrame !== "object" || Array.isArray(node.callFrame)
      || typeof node.callFrame.functionName !== "string") invalid();
    functionById.set(node.id, node.callFrame.functionName);
  }

  let busyUs = 0;
  let maxDeltaUs = 0;
  // CDP timestamps/deltas are integer microseconds. Keep accumulation exact. A trailing unsampled interval is
  // allowed, but the received deltas must never exceed the profile lifetime.
  let remainingUs = profile.endTime - profile.startTime;
  for (let i = 0; i < profile.samples.length; i += 1) {
    const sampleId = profile.samples[i];
    const deltaUs = profile.timeDeltas[i];
    if (!Number.isSafeInteger(sampleId) || sampleId < 1 || !functionById.has(sampleId)
      || !Number.isSafeInteger(deltaUs) || deltaUs < 0 || deltaUs > remainingUs) invalid();
    remainingUs -= deltaUs;
    // The validated duration bounds the integer sum to a safe integer.
    // The stack is observed only at sample time: an interval ending in idle may
    // still contain work before that sample. Count every delta as uncertainty,
    // but only non-idle samples as observed busy CPU.
    if (deltaUs > maxDeltaUs) maxDeltaUs = deltaUs;
    if (functionById.get(sampleId) !== "(idle)") busyUs += deltaUs;
  }
  return { busyUs, maxDeltaUs, unsampledTailUs: remainingUs,
    sampledUs: profile.endTime - profile.startTime - remainingUs };
}

export function summarizeCpuProfile(profile) {
  const { busyUs, maxDeltaUs } = decodeCpuProfileUs(profile);
  return { busyMs: busyUs / 1000, maxDeltaMs: maxDeltaUs / 1000 };
}

/** Measurement eligibility, separate from structural profile decoding. */
export function summarizeMeasuredCpuProfile(profile, samplingUs) {
  const { busyUs, maxDeltaUs, unsampledTailUs, sampledUs } = decodeCpuProfileUs(profile);
  if (!Number.isSafeInteger(samplingUs) || samplingUs < 1) {
    throw new Error("CPU profiler returned invalid sampling interval");
  }
  if (sampledUs === 0) throw new Error("CPU profiler returned no positive sampled time");
  // Stopping between samples leaves an explicit unsampled tail. It is not
  // known busy time, but neither can we certify it as idle. Add its full
  // duration in integer microseconds before converting each result to ms.
  const resolutionUs = Math.max(samplingUs, maxDeltaUs) + unsampledTailUs;
  if (!Number.isSafeInteger(resolutionUs)) {
    throw new Error("CPU profiler returned invalid sampling uncertainty");
  }
  return { busyMs: busyUs / 1000, maxDeltaMs: maxDeltaUs / 1000,
    unsampledTailMs: unsampledTailUs / 1000, resolutionMs: resolutionUs / 1000 };
}

/** Number of rows delivered to application code; NOT Cloudflare D1 billed rows_read. */
export function returnedRows(mode, value) {
  if (mode === "first") return value == null ? 0 : 1;
  if (mode === "raw") return Array.isArray(value) ? value.length : 0;
  if (mode === "batch") return Array.isArray(value)
    ? value.reduce((sum, result) => sum + (Array.isArray(result?.results) ? result.results.length : 0), 0)
    : 0;
  return Array.isArray(value?.results) ? value.results.length : 0;
}

// Only summarize a complete, internally consistent population. Counts are
// application-visible result rows, not physical or billed D1 reads.
function returnedRowEvidence(rows) {
  const coverage = { samples: rows.length, completeSamples: 0, missingSamples: 0,
    invalidSamples: 0, totalOverflow: false };
  const counts = [];
  let total = 0;
  const validCount = value => Number.isSafeInteger(value) && value >= 0;
  for (const row of rows) {
    const count = row.d1RowsReturned, vector = row.d1PerQueryRows;
    if (count == null || vector == null) {
      coverage.missingSamples += 1;
      continue;
    }
    let valid = validCount(count) && Array.isArray(vector);
    let sum = 0;
    if (valid) for (let i = 0; i < vector.length; i++) {
      if (!Object.hasOwn(vector, i) || !validCount(vector[i]) ||
          vector[i] > Number.MAX_SAFE_INTEGER - sum) {
        valid = false;
        break;
      }
      sum += vector[i];
    }
    if (!valid || sum !== count) {
      coverage.invalidSamples += 1;
      continue;
    }
    coverage.completeSamples += 1;
    counts.push(count);
    if (count > Number.MAX_SAFE_INTEGER - total) coverage.totalOverflow = true;
    else if (!coverage.totalOverflow) total += count;
  }
  const complete = counts.length > 0 && counts.length === rows.length && !coverage.totalOverflow;
  if (complete) counts.sort((a, b) => a - b);
  return {
    d1RowsReturned: complete ? { min: counts[0], median: percentile(counts, 50),
      max: counts[counts.length - 1], total } : null,
    d1ReturnedRowsCoverage: coverage,
  };
}

// A maximum is evidence for the whole observed population, not a known subset.
// Null is unknown; zero is a real, valid observed count.
function maximumCountEvidence(rows, key) {
  const coverage = { samples: rows.length, completeSamples: 0, missingSamples: 0, invalidSamples: 0 };
  let max = 0;
  for (const row of rows) {
    const count = row[key];
    if (count == null) coverage.missingSamples += 1;
    else if (!Number.isSafeInteger(count) || count < 0) coverage.invalidSamples += 1;
    else {
      coverage.completeSamples += 1;
      max = Math.max(max, count);
    }
  }
  return { max: rows.length > 0 && coverage.completeSamples === rows.length ? max : null, coverage };
}

// Preserve the recorder's scalar receipt separately from the raw sample.
// The recorder emits {threadId, requestOrdinal}; diagnostic missing values
// remain null and do not acquire first-request provenance here.
function coldStartReceipt(sample) {
  const recorder = sample.coldRecorder ?? null;
  return {
    generation: sample.coldGeneration ?? null, processId: sample.coldProcessId ?? null,
    requestOrdinal: sample.requestOrdinal ?? null, verified: sample.isFirstIsolateRequest === true,
    recorder: recorder && typeof recorder === "object" && !Array.isArray(recorder)
      ? { ...recorder } : recorder,
  };
}

/** Group raw samples {kind, cpuMs, status, bytes, d1, d1RowsReturned, d1PerQueryRows} into per-kind summaries. */
export function aggregate(samples, { runtimeClass, resolutionMs, noiseMs = 0 }) {
  const budget = BUDGETS_MS[runtimeClass];
  const budgetKind = runtimeClass === "S4" ? "le" : "lt";
  const kinds = {};
  for (const kind of [...new Set([...KINDS, ...samples.map((s) => s.kind)])]) {
    const rows = samples.filter((s) => s.kind === kind);
    const cpu = summarize(rows.map((r) => r.cpuMs));
    // 50 good samples + 1 NaN/negative sample is NOT 50 trustworthy
    // observations. Preserve all invalid readings in a reviewable count.
    const invalidCpuSamples = rows.filter((r) =>
      !Number.isFinite(r.cpuMs) || r.cpuMs < 0).length;
    const bytes = maximumCountEvidence(rows, "bytes");
    const statements = maximumCountEvidence(rows, "d1");
    kinds[kind] = {
      ...cpu,
      invalidCpuSamples,
      meetsMinSamples: cpu.n >= MIN_SAMPLES && invalidCpuSamples === 0,
      unexpectedStatus: rows.filter((r) => r.unexpected).length,
      // Cold isolate first-request provenance is NOT inferred from a post-reload
      // label. Only independently verified first-isolate requests qualify.
      verifiedIsolateStarts: kind === "cold"
        ? rows.filter((r) => r.isFirstIsolateRequest === true).length : 0,
      coldStarts: kind === "cold" ? rows.map(coldStartReceipt) : undefined,
      maxBytes: bytes.max,
      maxBytesCoverage: bytes.coverage,
      maxD1Statements: statements.max,
      maxD1StatementsCoverage: statements.coverage,
      ...returnedRowEvidence(rows),
      // Detach ordered scalar counts from the raw observations. Otherwise a
      // same-total in-place edit would change both sides of the export check.
      // slice preserves sparse diagnostic vectors (unlike spread).
      d1PerQueryRowsBySample: rows.map((r) => Array.isArray(r.d1PerQueryRows)
        ? r.d1PerQueryRows.slice() : r.d1PerQueryRows ?? null),
    };
  }
  // ZERO_1102 §3 judges every warm request path, including RH-013's named
  // scheduled-warm/realtime-warm modes. Only cold isolate starts are diagnostic.
  const warmMaxima = Object.entries(kinds)
    .filter(([kind]) => kind !== "cold")
    .map(([, row]) => row.max)
    .filter((max) => max != null);
  const overallMax = warmMaxima.length ? Math.max(...warmMaxima) : null;
  const coldMax = kinds.cold.max;
  return {
    runtimeClass,
    budgetMs: budget,
    kinds,
    overallMax, // Warm-only maximum; used for the S2/S3/S4 budget verdict.
    coldMax,    // Separately reported, never used as warm noise or budget max.
    noiseMs,
    verdict: judge(overallMax, budget, { resolutionMs, noiseMs, kind: budgetKind }),
  };
}

// Bound the additional versioned JSON evidence, not the diagnostic dry-run.
const MAX_BENCHMARK_REPORT_SAMPLES = 100_000;

export function assertBenchmarkReportCapacity(scenarios, opts) {
  const warmKinds = scenarios.reduce((n, s) => n + WARM_KINDS.length
    + (opts.mode === "wrangler" ? Object.keys(s.warmModes ?? {}).length : 0), 0);
  const cold = opts.mode === "wrangler" && !opts.skipCold
    ? BigInt(opts.coldSamples) * BigInt(scenarios.length) : 0n;
  const total = BigInt(opts.samples) * BigInt(warmKinds) + cold;
  if (total > BigInt(MAX_BENCHMARK_REPORT_SAMPLES)) {
    throw new Error("benchmark JSON sample receipt capacity exceeded; no measurement started");
  }
}

// Bound standard campaign work before acquiring a target, even without --out.
// Count warmups, measured warm observations, named-mode prime requests, and
// cold observations. These are logical benchmark invocations, not a bound on
// transport/control calls, fixture bytes, or elapsed time.
const MAX_BENCHMARK_CAMPAIGN_INVOCATIONS = 100_000;

export function assertBenchmarkCampaignCapacity(scenarios, opts) {
  const wrangler = opts.mode === "wrangler";
  const standardKinds = BigInt(scenarios.length) * BigInt(WARM_KINDS.length);
  const namedKinds = wrangler
    ? scenarios.reduce((n, s) => n + BigInt(Object.keys(s.warmModes ?? {}).length), 0n) : 0n;
  const warmIterations = BigInt(opts.samples) + BigInt(opts.warmup);
  // Each named-mode iteration executes a prime and then a measured request.
  const warm = warmIterations * (standardKinds + 2n * namedKinds);
  const cold = wrangler && !opts.skipCold
    ? BigInt(opts.coldSamples) * BigInt(scenarios.length) : 0n;
  if (warm + cold > BigInt(MAX_BENCHMARK_CAMPAIGN_INVOCATIONS)) {
    throw new Error("benchmark campaign invocation capacity exceeded; no measurement started");
  }
}

// Within each kind, tuple position i corresponds to the original observation
// order and, for cold, to agg.kinds.cold.coldStarts[i]. Null CPU is invalid,
// never a measured zero. Existing aggregates remain unchanged.
// Validate the D1 row evidence against the original receipts, not merely the
// serialized CPU/status/bytes/statement tuples. Keep the v1 tuple schema.
// Do not normalize NaN, NULL, or sparse malformed vectors into one value.
function matchesReturnedRowScalarRecord(actual, expected) {
  if (Object.is(actual, expected)) return true;
  return actual !== null && expected !== null
    && typeof actual === "object" && typeof expected === "object"
    && !Array.isArray(actual) && !Array.isArray(expected)
    && Object.keys(actual).length === Object.keys(expected).length
    && Object.entries(expected).every(([key, value]) =>
      Object.hasOwn(actual, key) && Object.is(actual[key], value));
}

function matchesReturnedRowVector(actual, expected) {
  if (Object.is(actual, expected)) return true;
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (Object.hasOwn(actual, i) !== Object.hasOwn(expected, i)
      || !Object.is(actual[i], expected[i])) return false;
  }
  return true;
}

function matchesColdStartReceipt(actual, expected) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)
    || !Object.hasOwn(actual, "recorder")) return false;
  const { recorder: actualRecorder, ...actualIdentity } = actual;
  const { recorder: expectedRecorder, ...expectedIdentity } = expected;
  return matchesReturnedRowScalarRecord(actualIdentity, expectedIdentity)
    && matchesReturnedRowScalarRecord(actualRecorder, expectedRecorder);
}

// Warmup CPU is discarded from budget math, not from the acceptance evidence.
// The exported validity flag and normalized receipt order must agree with the
// original campaign, including named warm modes and explicitly unmeasured rows.
function matchesStandardWarmupEvidence(actual, expected) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)
    || !Object.hasOwn(actual, "receipts")) return false;
  const { receipts: actualRows, ...actualSummary } = actual;
  const { receipts: expectedRows, ...expectedSummary } = expected;
  return matchesReturnedRowScalarRecord(actualSummary, expectedSummary)
    && Array.isArray(actualRows) && actualRows.length === expectedRows.length
    && expectedRows.every((row, i) => Object.hasOwn(actualRows, i)
      && matchesReturnedRowScalarRecord(actualRows[i], row));
}

// Only a full CLI-shaped report can assert environment eligibility. Keep the
// structured inputs (including requested rather than completed cold count) so
// the serializer can replay the same gates without parsing display labels.
export function reconcileBenchmarkCampaignVerdicts(meta, results) {
  const inputs = meta.measurementGateInputs;
  if (!Object.hasOwn(meta, "scenarioExecutionOrder")
    || !inputs || typeof inputs !== "object" || Array.isArray(inputs)
    || !["wrangler", "inproc"].includes(inputs.mode)
    || !["replay", "sim"].includes(inputs.d1)
    || typeof inputs.platform !== "string" || !inputs.platform
    || typeof inputs.arch !== "string" || !inputs.arch
    || typeof inputs.partial !== "boolean" || typeof inputs.skipCold !== "boolean"
    || inputs.supportsCold !== (inputs.mode === "wrangler")
    || typeof meta.node !== "string" || !meta.node
    || (meta.wrangler !== null && typeof meta.wrangler !== "string")
    || !Number.isSafeInteger(meta.samplingUs) || meta.samplingUs < 1
    || !Number.isSafeInteger(inputs.requestedColdSamples) || inputs.requestedColdSamples < 0
    || typeof meta.cleanupFailed !== "boolean" || typeof meta.reportProvenanceChecksPassed !== "boolean"
    || meta.platform !== inputs.platform + "/" + inputs.arch
    || meta.mode !== (inputs.mode === "wrangler" ? `wrangler (--d1 ${inputs.d1})` : inputs.mode)) {
    throw new Error("benchmark JSON invalid campaign gate inputs");
  }
  const expectedCold = inputs.supportsCold && !inputs.skipCold && !meta.baselineGateStoppedEarly
    ? inputs.requestedColdSamples : 0;
  if (meta.coldSamples !== expectedCold) {
    throw new Error("benchmark JSON campaign cold count differs");
  }
  // Recompute from raw observations on separate result objects: never mutate
  // the published aggregates or repeat a measurement/target operation.
  const expected = results.map(row => ({ ...row }));
  applyBudgetVerdicts(expected, { resolutionMs: meta.resolutionMs,
    standardWarmupCount: meta.warmupDiscarded, measuredCount: meta.samplesPerKind });
  const environment = enforceCpuMeasurementEnvironment(expected, {
    mode: inputs.mode, d1: inputs.d1, platform: inputs.platform,
    only: inputs.partial ? [] : null, skipCold: inputs.skipCold,
    coldSamples: inputs.requestedColdSamples, warmup: meta.warmupDiscarded,
    baselineGateStopReason: meta.baselineGateStopReason,
  });
  reconcileBenchmarkProvenance(meta, inputs.mode === "wrangler");
  // Apply the same PASS-only downgrades before evaluating the pinned host.
  // This preserves prior STOPs, CPU FAIL/INCONCLUSIVE, and cleanup precedence.
  for (const row of expected) {
    if (row.id !== "BASELINE" && row.agg.verdict === "PASS") {
      if (meta.cleanupFailed) row.agg.verdict = "STOP_EXCEPTION";
      else if (!meta.reportProvenanceChecksPassed) row.agg.verdict = "STOP_PROVENANCE";
    }
  }
  const host = enforceCpuCampaignHostContract(expected, environment, {
    arch: inputs.arch, nodeVersion: meta.node, wranglerVersion: meta.wrangler,
    samplingUs: meta.samplingUs,
  });
  if (meta.measurementEnvironmentEligible !== host.eligible
    || meta.measurementEnvironmentStopReason !== host.stopReason) {
    throw new Error("benchmark JSON campaign environment verdict differs");
  }
  if (meta.hostContractPassed !== host.hostContractPassed
    || !Array.isArray(meta.hostContractFailures)
    || meta.hostContractFailures.length !== host.hostContractFailures.length
    || !host.hostContractFailures.every((reason, i) => Object.hasOwn(meta.hostContractFailures, i)
      && meta.hostContractFailures[i] === reason)) {
    throw new Error("benchmark JSON campaign host contract differs");
  }
  const invalidWarmups = expected.filter(row => !row.notMeasuredReason
    && !row.agg.standardWarmupEvidence.valid).map(row => row.id);
  if (!Array.isArray(meta.invalidStandardWarmupScenarios)
    || meta.invalidStandardWarmupScenarios.length !== invalidWarmups.length
    || !invalidWarmups.every((id, i) => Object.hasOwn(meta.invalidStandardWarmupScenarios, i)
      && meta.invalidStandardWarmupScenarios[i] === id)) {
    throw new Error("benchmark JSON campaign invalid warmup summary differs");
  }
  for (const [i, row] of expected.entries()) {
    if (!Object.is(results[i].agg.noiseMs, row.agg.noiseMs)
      || results[i].agg.verdict !== row.agg.verdict) {
      throw new Error("benchmark JSON campaign route verdict or noise differs");
    }
  }
}

export function createBenchmarkJsonReport(meta, results) {
  const declaredWarmupCount = Object.hasOwn(meta, "warmupDiscarded")
    ? meta.warmupDiscarded : null;
  if (Object.hasOwn(meta, "warmupDiscarded")
    && (!Number.isSafeInteger(declaredWarmupCount) || declaredWarmupCount < 0)) {
    throw new Error("benchmark JSON invalid declared warmup count");
  }
  let count = 0;
  const countValue = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const reportResults = results.map(({ id, title, runtimeClass, agg, samples, notMeasuredReason,
    standardWarmupReceipts, expectedWarmKinds }) => {
    count += samples.length;
    if (count > MAX_BENCHMARK_REPORT_SAMPLES) {
      throw new Error("benchmark JSON sample receipt capacity exceeded; no report written");
    }
    if (notMeasuredReason !== undefined && (typeof notMeasuredReason !== "string"
      || notMeasuredReason.length === 0 || id === "BASELINE" || samples.length !== 0
      || (standardWarmupReceipts !== undefined && (!Array.isArray(standardWarmupReceipts)
        || standardWarmupReceipts.length !== 0)))) {
      throw new Error("benchmark JSON contradictory unmeasured scenario receipt");
    }
    if (declaredWarmupCount !== null || agg.standardWarmupEvidence !== undefined) {
      const expectedCount = declaredWarmupCount ?? agg.standardWarmupEvidence?.expectedPerKind;
      if (!Number.isSafeInteger(expectedCount) || expectedCount < 0
        || !matchesStandardWarmupEvidence(agg.standardWarmupEvidence,
          standardWarmupEvidence(standardWarmupReceipts, expectedCount,
            [...new Set([...WARM_KINDS, ...(expectedWarmKinds ?? [])])]))) {
        throw new Error("benchmark JSON sample and aggregate warmup receipts differ");
      }
    }
    // Retain every standard kind even when it was not measured. Named
    // kinds exist only when there are corresponding observations.
    if (!Object.hasOwn(BUDGETS_MS, agg.runtimeClass)
      || (runtimeClass !== undefined && runtimeClass !== agg.runtimeClass)
      || !Object.is(agg.budgetMs, BUDGETS_MS[agg.runtimeClass])) {
      throw new Error("benchmark JSON aggregate runtime budget differs");
    }
    const byKind = new Map(Object.keys(agg.kinds).map(kind => [kind, []]));
    if (!KINDS.every(kind => byKind.has(kind))) {
      throw new Error("benchmark JSON sample kind missing from aggregate");
    }
    for (const sample of samples) {
      const rows = byKind.get(sample.kind);
      if (!rows) throw new Error("benchmark JSON sample kind missing from aggregate");
      // Do not copy whole sample objects: fixture data or request credentials
      // must not become part of the new evidence schema.
      rows.push([
        Number.isFinite(sample.cpuMs) && sample.cpuMs >= 0 ? sample.cpuMs : null,
        Number.isSafeInteger(sample.status) && sample.status >= 100 && sample.status <= 599 ? sample.status : null,
        Boolean(sample.unexpected), countValue(sample.bytes), countValue(sample.d1),
      ]);
    }
    for (const [kind, rows] of byKind) {
      if (!KINDS.includes(kind) && rows.length === 0) {
        throw new Error("benchmark JSON unexpected aggregate kind");
      }
      const summary = agg.kinds[kind];
      if (rows.length !== summary.n + summary.invalidCpuSamples
        || (kind === "cold" && (!Array.isArray(summary.coldStarts)
          || rows.length !== summary.coldStarts.length))) {
        throw new Error("benchmark JSON sample and aggregate receipt counts differ");
      }
      // Recompute independently from the serialized tuple representation.
      // Count agreement alone cannot prove the CPU distribution or maxima.
      // A stale or contradictory row total/vector must not become a
      // trusted report just because the CPU tuples still agree. Malformed or
      // missing receipts remain reportable with their original coverage.
      const originals = samples.filter(sample => sample.kind === kind);
      const verifiedStarts = kind === "cold"
        ? originals.filter(sample => sample.isFirstIsolateRequest === true).length : 0;
      if (summary.verifiedIsolateStarts !== verifiedStarts
        || (kind === "cold"
          ? !originals.every((sample, i) => Object.hasOwn(summary.coldStarts, i)
            && matchesColdStartReceipt(summary.coldStarts[i], coldStartReceipt(sample)))
          : summary.coldStarts !== undefined)) {
        throw new Error("benchmark JSON sample and aggregate cold provenance differs");
      }
      const rowEvidence = returnedRowEvidence(originals);
      const vectors = summary.d1PerQueryRowsBySample;
      if (!matchesReturnedRowScalarRecord(summary.d1RowsReturned, rowEvidence.d1RowsReturned)
        || !matchesReturnedRowScalarRecord(summary.d1ReturnedRowsCoverage, rowEvidence.d1ReturnedRowsCoverage)
        || !Array.isArray(vectors) || vectors.length !== originals.length
        || !originals.every((sample, i) => Object.hasOwn(vectors, i)
          && matchesReturnedRowVector(vectors[i], sample.d1PerQueryRows ?? null))) {
        throw new Error("benchmark JSON sample and aggregate D1 row receipts differ");
      }
      const stats = summarize(rows.map(row => row[0]));
      const validCountMax = index => rows.length > 0 && rows.every(row => row[index] !== null)
        ? rows.reduce((max, row) => Math.max(max, row[index]), 0) : null;
      // The serialized tuples collapse missing and invalid counts to null.
      // Recompute coverage from the originals so swapped classifications
      // cannot pass simply because their combined count is unchanged.
      const matchesCountCoverage = (key, coverage) =>
        matchesReturnedRowScalarRecord(coverage, maximumCountEvidence(originals, key).coverage);
      if (Object.keys(stats).some(key => !Object.is(stats[key], summary[key]))
        || summary.invalidCpuSamples !== rows.filter(row => row[0] === null).length
        || summary.unexpectedStatus !== rows.filter(row => row[2]).length
        || summary.meetsMinSamples !== (stats.n >= MIN_SAMPLES && summary.invalidCpuSamples === 0)
        || !Object.is(summary.maxBytes, validCountMax(3))
        || !Object.is(summary.maxD1Statements, validCountMax(4))
        || !matchesCountCoverage("bytes", summary.maxBytesCoverage)
        || !matchesCountCoverage("d1", summary.maxD1StatementsCoverage)) {
        throw new Error("benchmark JSON sample and aggregate receipt values differ");
      }
    }
    const warmMaxima = [...byKind.keys()].filter(kind => kind !== "cold")
      .map(kind => agg.kinds[kind].max).filter(max => max != null);
    if (!Object.is(agg.overallMax, warmMaxima.length ? Math.max(...warmMaxima) : null)
      || !Object.is(agg.coldMax, agg.kinds.cold.max)) {
      throw new Error("benchmark JSON sample and aggregate maxima differ");
    }
    return { id, title, runtimeClass, agg, samplesByKind: Object.fromEntries(byKind),
      ...(Array.isArray(expectedWarmKinds) ? { expectedWarmKinds: [...expectedWarmKinds] } : {}),
      ...(notMeasuredReason ? { notMeasuredReason } : {}) };
  });
  // Reconcile optional campaign metadata with the same exported rows. A
  // stopped campaign remains diagnostic, never a complete selected plan.
  const notMeasured = reportResults.filter(row => row.notMeasuredReason !== undefined).map(row => row.id);
  if ((Object.hasOwn(meta, "measuredScenarioCount")
      && meta.measuredScenarioCount !== reportResults.length - notMeasured.length)
    || (Object.hasOwn(meta, "selectedPlanComplete")
      && meta.selectedPlanComplete !== (notMeasured.length === 0))
    || (Object.hasOwn(meta, "notMeasuredScenarios")
      && (!Array.isArray(meta.notMeasuredScenarios) || meta.notMeasuredScenarios.length !== notMeasured.length
        || !notMeasured.every((id, i) => Object.hasOwn(meta.notMeasuredScenarios, i)
          && meta.notMeasuredScenarios[i] === id)))) {
    throw new Error("benchmark JSON campaign completion receipts differ");
  }
  // CLI exports include the planned baseline-first order (even if preflight
  // stops before the remaining routes). Recompute that decision from the
  // actual baseline observations; do not let contradictory metadata certify
  // a stopped or noisy campaign. Minimal arithmetic reports omit this field.
  if (Object.hasOwn(meta, "scenarioExecutionOrder")) {
    const planned = baselineFirstExecutionOrder(results);
    const order = meta.scenarioExecutionOrder;
    const ids = planned.map(row => row.id);
    if (ids.some(id => typeof id !== "string" || !id)
      || new Set(ids).size !== ids.length
      || !Array.isArray(order) || order.length !== ids.length
      || !ids.every((id, i) => Object.hasOwn(order, i) && order[i] === id)
      || !Number.isSafeInteger(meta.samplesPerKind) || meta.samplesPerKind < 1
      || declaredWarmupCount === null) {
      throw new Error("benchmark JSON campaign execution order or counts differ");
    }
    // The live profiler's maximum uncertainty can increase after the
    // initial BASELINE preflight (including during cold measurements).
    // Preserve the decision actually made then, and separately require the
    // final, larger uncertainty for the reported quiet-host/budget verdicts.
    // Older v1 receipts without the additional field retain their old check.
    const hasPreflightResolution = Object.hasOwn(meta, "baselinePreflightResolutionMs");
    const preflightResolutionMs = hasPreflightResolution
      ? meta.baselinePreflightResolutionMs : meta.resolutionMs;
    if (hasPreflightResolution && (!Number.isFinite(preflightResolutionMs)
      || preflightResolutionMs < 0 || !Number.isFinite(meta.resolutionMs)
      || preflightResolutionMs > meta.resolutionMs)) {
      throw new Error("benchmark JSON baseline preflight resolution differs");
    }
    const options = { standardWarmupCount: declaredWarmupCount, measuredCount: meta.samplesPerKind };
    const preflight = evaluateBaselinePreflight({ ...planned[0] }, {
      ...options, resolutionMs: preflightResolutionMs,
    });
    const finalBaseline = Object.is(preflightResolutionMs, meta.resolutionMs) ? preflight
      : evaluateBaselinePreflight({ ...planned[0] }, { ...options, resolutionMs: meta.resolutionMs });
    if (meta.baselineGateStopReason !== preflight.stopReason
      || meta.baselineGateStoppedEarly !== (preflight.stopReason !== null)
      || !Object.is(meta.noiseFloorMs, finalBaseline.noiseFloorMs)
      || !Object.is(meta.baselineColdMaxMs, finalBaseline.baselineColdMaxMs)
      || !Object.is(meta.baselineUpperBoundMs, finalBaseline.baselineUpperBoundMs)
      || meta.quietBaseline !== finalBaseline.quietBaseline
      || planned.slice(1).some(row => preflight.stopReason === null
        ? row.notMeasuredReason !== undefined : row.notMeasuredReason !== preflight.stopReason)) {
      throw new Error("benchmark JSON baseline preflight receipts differ");
    }
  }
  if (Object.hasOwn(meta, "measurementGateInputs")
    || Object.hasOwn(meta, "measurementEnvironmentEligible")
    || Object.hasOwn(meta, "measurementEnvironmentStopReason")) {
    reconcileBenchmarkCampaignSelection(meta, results);
    reconcileBenchmarkCampaignVerdicts(meta, results);
  }
  return {
    meta: { ...meta, sampleEvidenceVersion: 1,
      sampleEvidenceFields: ["cpuMs", "status", "unexpected", "bytes", "d1"] },
    results: reportResults,
  };
}

// The generic factory uses the same ROUTE_EXPECT entry for its requests.
// Core factories may construct per-request specs; inspect only the expectation,
// with RH-013's in-process fixture/IP cursor restored even if a factory throws.
// Never dispatch the generated request or execute its setup.
export function benchmarkScenarioHttpStatuses(scenario, kind, index, runTag) {
  if (Object.hasOwn(scenario.warmModes ?? {}, kind)) return [200];
  const sourceKind = kind === "cold" ? "normal" : kind;
  if (Object.hasOwn(scenario.expectedHttpStatuses ?? {}, sourceKind)) {
    return scenario.expectedHttpStatuses[sourceKind];
  }
  const seeded = rh013Seeded, ipSeq = rh013IpSeq;
  try {
    return scenario.kinds[sourceKind](index, runTag).expect;
  } finally {
    rh013Seeded = seeded;
    rh013IpSeq = ipSeq;
  }
}

// A full offline receipt must retain the same calibration that guarded
// target acquisition. These observations do not attest that a Worker ran.
function verifyBenchmarkCalibrationReceipt(rows) {
  const invalid = () => { throw new Error("benchmark acceptance receipt: invalid profiler calibration"); };
  if (!Array.isArray(rows) || rows.length !== 7) invalid();
  const burnIters = [0, 2_000_000, 20_000_000];
  for (let i = 0; i < burnIters.length; i++) {
    const row = rows[i];
    if (row?.route !== "burn" || row.iters !== burnIters[i]
      || !Number.isSafeInteger(row.clientWallMs) || row.clientWallMs < 0
      || calibrationMicroseconds(row.profilerBusyMs) === null
      || calibrationMicroseconds(row.profilerBusyMs) / 1000 !== row.profilerBusyMs) invalid();
  }
  const diagnostics = [["cache-api-deletes", 1], ["cache-api-deletes", 8],
    ["d1-trivial-reads", 1], ["d1-trivial-reads", 17]];
  for (let i = 0; i < diagnostics.length; i++) {
    const row = rows[i + burnIters.length];
    const [route, n] = diagnostics[i];
    if (row?.route !== route || row.n !== n
      || ![row.profilerBusyMsMin, row.profilerBusyMsMax].every(ms =>
        calibrationMicroseconds(ms) !== null && Number(ms.toFixed(2)) === ms)
      || row.profilerBusyMsMin > row.profilerBusyMsMax) invalid();
  }
  try { validateCpuProfilerCalibration(rows); } catch { invalid(); }
}

// Share the actual named-warm reload decision with the offline verifier.
function namedWarmReloadsWorker(kind) {
  return kind !== "scheduled-warm";
}

// Full replay acquisition starts at b0. Each named warm reload and each
// cold request increments the measured Worker generation once. The cold
// loop is round-major in source inventory order. This is consistency,
// not proof that a Worker or profiler actually ran.
function verifyColdCampaignGenerationOrder(exported, coldSamples, plan, samples, warmup) {
  const reloadModes = plan.reduce((total, scenario) =>
    total + Object.keys(scenario.warmModes ?? {}).filter(namedWarmReloadsWorker).length, 0);
  let previous = reloadModes * (samples + warmup);
  if (!Number.isSafeInteger(previous) || previous < 0) {
    throw new Error("benchmark acceptance receipt: cold generation origin differs from acquisition");
  }
  for (let round = 0; round < coldSamples; round++) {
    for (const row of exported) {
      const generation = row.agg.kinds.cold.coldStarts[round]?.generation;
      const current = typeof generation === "string" && /^b[1-9]\d*$/.test(generation)
        ? Number(generation.slice(1)) : NaN;
      if (!Number.isSafeInteger(current) || current <= 0 ||
        generation !== "b" + current || current !== previous + 1) {
        throw new Error("benchmark acceptance receipt: cold generation order differs from acquisition");
      }
      previous = current;
    }
  }
}

export function wranglerProfilerSource(samplingUs) {
  return `V8 sampling profiler (${samplingUs}us interval, busy CPU from non-idle samples; uncertainty from all sample intervals) attached to wrangler dev --local (workerd) via inspector; local D1/R2 SIMULATOR CPU INCLUDED (--d1 sim); local, not production`;
}

export function replayProfilerSource(source) {
  if (typeof source !== "string") {
    throw new TypeError("benchmark profiler source must be a string");
  }
  const marker = "local D1/R2 SIMULATOR CPU INCLUDED (--d1 sim)";
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0 || markerIndex !== source.lastIndexOf(marker)) {
    throw new Error("benchmark profiler source cannot be transformed to replay receipt");
  }
  return source.replace(marker, "D1/R2 stubbed with normalized results recorded from in-process node:sqlite (--d1 replay); request profiling includes app code, retained native UUID/Date.now calls, input-hook/transcript and replay identity/row/count bookkeeping; Node recording and warm registration excluded; cold JSON parsing/validation runs at module initialization and may precede profiling; local D1/R2 simulator and real D1 round-trip excluded");
}

function requireBenchmarkApproval(expectedCommit, expectedScenarioIds) {
  if (typeof expectedCommit !== "string" || !/^[a-f0-9]{40}$/.test(expectedCommit)
    || !Array.isArray(expectedScenarioIds) || !expectedScenarioIds.length
    || Array.from(expectedScenarioIds).some(id => typeof id !== "string" || !id)
    || new Set(expectedScenarioIds).size !== expectedScenarioIds.length) {
    throw new Error("benchmark acceptance receipt: external source/plan approval required");
  }
}

/**
 * Offline consistency checker for an externally approved full default campaign.
 * It accepts parsed v1 JSON, not live sample objects. This is NOT attestation:
 * a fabricated but self-consistent receipt cannot establish a real measurement.
 * The caller must separately establish exact-source/fixture equivalence,
 * authorization, dependency/timing disposition and any provider evidence.
 */
export function verifyBenchmarkAcceptanceReport(report, { expectedCommit, expectedScenarioIds } = {}) {
  const fail = reason => { throw new Error("benchmark acceptance receipt: " + reason); };
  const { meta, results: exported } = report ?? {};
  const inputs = meta?.measurementGateInputs;
  const empty = value => Array.isArray(value) && value.length === 0;
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const same = (a, b) => {
    // Compare JSON values, not object insertion order.
    if (Object.is(a, b)) return true;
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object"
      || Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length
      && Array.from(b).every((value, i) => Object.hasOwn(a, i) && same(a[i], value));
    const keys = Object.keys(b);
    return Object.keys(a).length === keys.length
      && keys.every(key => Object.hasOwn(a, key) && same(a[key], b[key]));
  };
  requireBenchmarkApproval(expectedCommit, expectedScenarioIds);
  if (!meta || !Array.isArray(exported) || meta.sampleEvidenceVersion !== 1
    || !same(meta.sampleEvidenceFields, ["cpuMs", "status", "unexpected", "bytes", "d1"])
    || meta.commit !== expectedCommit || meta.commitAtStart !== expectedCommit || meta.commitAtEnd !== expectedCommit
    || meta.label !== "LOCAL MEASUREMENT - NOT A PRODUCTION VALUE"
    || inputs?.mode !== "wrangler" || inputs.d1 !== "replay" || inputs.only !== null
    || inputs.partial !== false || inputs.includePending !== false || inputs.skipCold !== false
    || meta.quietBaseline !== true || meta.baselineGateStoppedEarly !== false || meta.baselineGateStopReason !== null
    || meta.measurementEnvironmentEligible !== true || meta.measurementEnvironmentStopReason !== null
    || meta.hostContractPassed !== true || !empty(meta.hostContractFailures)
    || meta.reportProvenanceChecksPassed !== true || !empty(meta.provenanceFailures) || meta.cleanupFailed !== false
    || meta.selectedPlanComplete !== true || meta.measuredScenarioCount !== exported.length
    || !empty(meta.notMeasuredScenarios) || !empty(meta.invalidStandardWarmupScenarios)
    || meta.requiredWarmBaselineUnderMs !== QUIET_BASELINE_MAX_MS
    || !count(meta.samplesPerKind) || meta.samplesPerKind < MIN_SAMPLES
    || !count(meta.warmupDiscarded) || meta.warmupDiscarded < 10
    || !count(meta.coldSamples) || meta.coldSamples < MIN_SAMPLES
    || !Number.isFinite(meta.resolutionMs) || meta.resolutionMs < meta.samplingUs / 1000) {
    fail("missing or ineligible full-campaign metadata");
  }
  // The acquisition label is an internal consistency receipt, not attestation.
  // Derive it from the same formatter used by the local replay target.
  if (meta.cpuSource !== replayProfilerSource(wranglerProfilerSource(meta.samplingUs))) {
    fail("acquisition method receipt differs");
  }
  // Full Wrangler reports originate from integer-microsecond CDP receipts.
  // Keep the generic/proxy judge unchanged; reject impossible acquisition values only here.
  const onAcquisitionGrid = value => {
    const us = calibrationMicroseconds(value);
    return us !== null && us / 1000 === value;
  };
  if (!onAcquisitionGrid(meta.resolutionMs)) fail("resolution is not on the acquisition microsecond grid");
  // The initial native sampling uncertainty is also an observed integer
  // microsecond bound. It cannot be finer than the requested sampling
  // interval or greater than the accumulated final uncertainty. Historical
  // v1 receipts without this additional field retain their prior checks.
  if (Object.hasOwn(meta, "baselinePreflightResolutionMs")) {
    const initial = meta.baselinePreflightResolutionMs;
    if (!onAcquisitionGrid(initial) || initial < meta.samplingUs / 1000 || initial > meta.resolutionMs) {
      fail("baseline preflight resolution is not on the acquisition grid or outside the sampling bounds");
    }
  }
  verifyBenchmarkCalibrationReceipt(meta.clockCalibration);
  const plan = buildBenchmarkCampaignScenarios({ adminToken: "report-verification-only" }, inputs);
  if (!same(expectedScenarioIds, plan.map(row => row.id))
    || exported.length !== plan.length) fail("external approved plan differs from source inventory");
  assertBenchmarkCampaignCapacity(plan, { mode: inputs.mode, samples: meta.samplesPerKind,
    warmup: meta.warmupDiscarded, coldSamples: meta.coldSamples, skipCold: false });
  assertBenchmarkReportCapacity(plan, { mode: inputs.mode, samples: meta.samplesPerKind,
    coldSamples: meta.coldSamples, skipCold: false });
  // Match the exact baseline-first warm tag sequence and cold round tags
  // used by runScenario/runCold. Generic status tables avoid regenerating
  // large multipart/limit fixtures for every offline observation.
  const warmOffsets = new Map(baselineFirstExecutionOrder(plan).map((scenario, i) =>
    [scenario.id, i * WARM_KINDS.length]));
  const checkStatus = (scenario, kind, index, status, warmup = false) => {
    const runTag = kind === "cold"
      ? tag("c" + scenario.id.replace(/[^A-Za-z0-9]/g, ""), index)
      : tag("k", warmOffsets.get(scenario.id) + WARM_KINDS.indexOf(kind) + 1) + (warmup ? "w" : "");
    const expected = benchmarkScenarioHttpStatuses(scenario, kind, index, runTag);
    if (!Array.isArray(expected) || !expected.length
      || !Array.from(expected).every(value => Number.isSafeInteger(value) && value >= 100 && value <= 599)
      || !expected.includes(status)) fail("HTTP status differs from source expectation");
  };
  const reconstructed = plan.map((scenario, index) => {
    const row = exported[index];
    const named = Object.keys(scenario.warmModes ?? {});
    const kinds = [...WARM_KINDS, ...named, "cold"];
    if (!row || row.id !== scenario.id || row.title !== scenario.title
      || row.runtimeClass !== scenario.runtimeClass || !same(row.expectedWarmKinds, named)
      || Object.hasOwn(row, "notMeasuredReason")
      || !row.agg || !row.agg.kinds || !row.samplesByKind
      || !same(Object.keys(row.samplesByKind).sort(), [...kinds].sort())
      || !same(Object.keys(row.agg.kinds).sort(), [...kinds].sort())
      || row.agg.verdict !== (row.id === "BASELINE" ? "NOISE_FLOOR" : "PASS")) fail("scenario inventory or verdict differs");
    const samples = [];
    for (const kind of kinds) {
      const tuples = row.samplesByKind[kind];
      const summary = row.agg.kinds[kind];
      const n = kind === "cold" ? meta.coldSamples : meta.samplesPerKind;
      if (!Array.isArray(tuples) || tuples.length !== n
        || !Array.isArray(summary?.d1PerQueryRowsBySample) || summary.d1PerQueryRowsBySample.length !== n
        || (kind === "cold" && (!Array.isArray(summary.coldStarts) || summary.coldStarts.length !== n))) fail("sample receipt counts differ");
      for (let i = 0; i < n; i++) {
        const tuple = tuples[i], vector = summary.d1PerQueryRowsBySample[i];
        if (!Array.isArray(tuple) || tuple.length !== 5 || !Number.isFinite(tuple[0]) || tuple[0] < 0
          || !Number.isSafeInteger(tuple[1]) || tuple[1] < 100 || tuple[1] > 599 || tuple[2] !== false
          || !count(tuple[3]) || !count(tuple[4]) || !Array.isArray(vector) || vector.length !== tuple[4]) fail("invalid observation receipt");
        // The full campaign only accepts the bounded Wrangler HTTP reader.
        // Even a self-consistent report cannot contain an observation that
        // the acquisition path would have rejected before returning bytes.
        if (tuple[3] > MAX_BENCHMARK_RESPONSE_BYTES) fail("observation exceeds benchmark response byte limit");
        if (!onAcquisitionGrid(tuple[0])) fail("observation CPU is not on the acquisition microsecond grid");
        checkStatus(scenario, kind, i, tuple[1]);
        if (scenario.id === "BASELINE" && (tuple[3] !== 2 || tuple[4] !== 0 || vector.length !== 0)) fail("baseline response receipt differs from source expectation");
        // S4's live checker requires an exact session state body and one
        // lookup, even when the session is missing. The v1 report retains
        // byte length and per-query rows, not the body; verify those facts
        // from the same source scenario, never infer body authenticity.
        if (scenario.id === "S4") {
          const state = scenario.kinds[kind === "cold" ? "normal" : kind]().expectSessionState;
          const expectedRows = state === "user" ? 1 : state === "none" ? 0 : null;
          if (expectedRows === null || tuple[3] !== Buffer.byteLength(JSON.stringify({ state }), "utf8")
            || tuple[4] !== 1 || vector[0] !== expectedRows) fail("session response receipt differs from source expectation");
        }
        let total = 0;
        for (const value of vector) {
          if (!count(value) || value > Number.MAX_SAFE_INTEGER - total) fail("invalid D1 row vector");
          total += value;
        }
        const sample = { kind, cpuMs: tuple[0], status: tuple[1], unexpected: tuple[2],
          bytes: tuple[3], d1: tuple[4], d1RowsReturned: total, d1PerQueryRows: vector };
        if (kind === "cold") {
          const receipt = summary.coldStarts[i];
          if (!receipt || receipt.verified !== true) fail("invalid cold receipt");
          Object.assign(sample, { coldGeneration: receipt.generation, coldProcessId: receipt.processId,
            requestOrdinal: receipt.requestOrdinal, isFirstIsolateRequest: receipt.verified,
            coldRecorder: receipt.recorder });
        }
        samples.push(sample);
      }
    }
    const warmup = row.agg.standardWarmupEvidence;
    if (!warmup || !Array.isArray(warmup.receipts)
      || warmup.receipts.length !== meta.warmupDiscarded * (WARM_KINDS.length + named.length)) fail("invalid warmup receipt count");
    const warmKinds = [...WARM_KINDS, ...named];
    for (let i = 0; i < warmup.receipts.length; i++) {
      const receipt = warmup.receipts[i];
      const kind = warmKinds[Math.floor(i / meta.warmupDiscarded)];
      if (receipt?.kind !== kind || !validMeasuredHttpReceipt(receipt)) fail("invalid warmup observation receipt");
      if (!onAcquisitionGrid(receipt.cpuMs)) fail("warmup CPU is not on the acquisition microsecond grid");
      checkStatus(scenario, kind, i % meta.warmupDiscarded, receipt.status, true);
    }
    return { id: scenario.id, title: scenario.title, runtimeClass: scenario.runtimeClass,
      expectedWarmKinds: named, samples, standardWarmupReceipts: warmup.receipts };
  });
  const options = { resolutionMs: meta.resolutionMs, standardWarmupCount: meta.warmupDiscarded,
    measuredCount: meta.samplesPerKind };
  applyBudgetVerdicts(reconstructed, options);
  const environment = enforceCpuMeasurementEnvironment(reconstructed, { ...inputs, only: inputs.only,
    coldSamples: inputs.requestedColdSamples, warmup: meta.warmupDiscarded, baselineGateStopReason: null });
  const host = enforceCpuCampaignHostContract(reconstructed, environment, { arch: inputs.arch, nodeVersion: meta.node,
    wranglerVersion: meta.wrangler, samplingUs: meta.samplingUs });
  if (!host.eligible || reconstructed.some(row => row.agg.verdict !== (row.id === "BASELINE" ? "NOISE_FLOOR" : "PASS"))) {
    fail("recomputed campaign fails acceptance");
  }
  verifyColdCampaignGenerationOrder(exported, meta.coldSamples, plan, meta.samplesPerKind, meta.warmupDiscarded);
  // Re-run the writer's metadata and receipt consistency checks on the
  // reconstructed observations, then compare all published aggregate fields
  // against the recomputed JSON form (including distributions and row counts).
  const recomputed = JSON.parse(JSON.stringify(createBenchmarkJsonReport(meta, reconstructed)));
  if (!same(recomputed.results, exported)) fail("recomputed observations or aggregates differ");
  return { localBudgetConsistency: true, commit: expectedCommit, scenarioCount: plan.length };
}

/**
 * Apply the run-level acceptance gate after all samples are collected.
 * A quiet BASELINE is mandatory: warm max < 4ms, with >= 50 valid samples in
 * each warm kind. Cold startup never changes the warm noise or budget verdict.
 * This is local evidence only, not Cloudflare production CPU accounting.
 */
// Discard warmup CPU from budget math, not from response/evidence validation.
function standardWarmupEvidence(receipts, expected, requiredKinds = WARM_KINDS) {
  const input = Array.isArray(receipts) ? Array.from(receipts) : [];
  const rows = input.map(row => ({
    kind: requiredKinds.includes(row?.kind) ? row.kind : null,
    status: Number.isInteger(row?.status) && row.status >= 100 && row.status <= 599 ? row.status : null,
    cpuMs: Number.isFinite(row?.cpuMs) && row.cpuMs >= 0 ? row.cpuMs : null,
    unexpected: typeof row?.unexpected === "boolean" ? row.unexpected : null,
  }));
  const valid = Number.isSafeInteger(expected) && expected >= 0
    && Array.isArray(receipts) && rows.length === expected * requiredKinds.length
    && rows.every((row, i) => row.kind === requiredKinds[Math.floor(i / expected)]
      && row.status !== null && row.cpuMs !== null && row.unexpected === false);
  return { expectedPerKind: expected, valid, receipts: rows };
}

// A CLI campaign declares its measured count per kind. A qualifying subset
// (or an accidental extra sample) must not certify that complete campaign.
// Pure arithmetic callers without a requested count retain the minimum gate.
function completeWarmKind(row, measuredCount) {
  return row?.meetsMinSamples === true && row.unexpectedStatus === 0
    && (measuredCount === null || (Number.isSafeInteger(measuredCount)
      && measuredCount >= MIN_SAMPLES && row.n === measuredCount));
}

// A measured receipt needs an actual HTTP status and an explicit successful
// expectation check. Missing/falsy flags are not evidence of success.
function validMeasuredHttpReceipt(sample) {
  return Number.isSafeInteger(sample?.status) && sample.status >= 100 && sample.status <= 599
    && sample.unexpected === false;
}

// A declared CLI campaign has an exact warm-kind inventory. The older
// minimum-only arithmetic helpers intentionally retain their loose contract.
function completeDeclaredWarmHttpEvidence(row, measuredCount) {
  if (measuredCount === null) return true;
  if (!row || !Array.isArray(row.samples)) return false;
  const required = new Set([...WARM_KINDS, ...(row.expectedWarmKinds ?? [])]);
  return Array.from(row.samples).every(sample => sample?.kind === "cold"
    || (required.has(sample?.kind) && validMeasuredHttpReceipt(sample)));
}

export function applyBudgetVerdicts(results, { resolutionMs, standardWarmupCount = null, measuredCount = null }) {
  const baseline = results.find((r) => r.id === "BASELINE");
  const baseAgg = baseline ? aggregate(baseline.samples, { runtimeClass: "S2", resolutionMs }) : null;
  const noiseFloorMs = baseAgg?.overallMax ?? null;
  const baselineColdMaxMs = baseAgg?.coldMax ?? null;
  // A V8 sampling profiler may under-read by one clock quantum. A warm
  // BASELINE of 3.5ms with a 0.5ms quantum does NOT prove strict <4ms.
  const baselineUpperBoundMs = noiseFloorMs !== null
    && Number.isFinite(resolutionMs) && resolutionMs >= 0
    ? noiseFloorMs + resolutionMs : null;
  const warmupEvidence = new Map(standardWarmupCount === null ? [] : results.map(r =>
    [r, standardWarmupEvidence(r.standardWarmupReceipts, standardWarmupCount,
      [...new Set([...WARM_KINDS, ...(r.expectedWarmKinds ?? [])])])]));
  const quietBaseline = baselineUpperBoundMs !== null
    && (standardWarmupCount === null || warmupEvidence.get(baseline)?.valid === true)
    && baselineUpperBoundMs < QUIET_BASELINE_MAX_MS
    && completeDeclaredWarmHttpEvidence(baseline, measuredCount)
    && WARM_KINDS.every((kind) => completeWarmKind(baseAgg.kinds[kind], measuredCount));

  for (const r of results) {
    r.agg = aggregate(r.samples, {
      runtimeClass: r.runtimeClass, resolutionMs, noiseMs: noiseFloorMs ?? 0,
    });
    if (standardWarmupCount !== null) r.agg.standardWarmupEvidence = warmupEvidence.get(r);
    if (r.id === "BASELINE") {
      r.agg.verdict = "NOISE_FLOOR";
    } else if (!quietBaseline) {
      r.agg.verdict = "STOP_BASELINE";
    } else if (!completeDeclaredWarmHttpEvidence(r, measuredCount)
      || (standardWarmupCount !== null && !warmupEvidence.get(r)?.valid) || ![...new Set([
      ...WARM_KINDS, ...(r.expectedWarmKinds ?? []),
      ...Object.keys(r.agg.kinds).filter((kind) => kind !== "cold"),
    ])].every((kind) => completeWarmKind(r.agg.kinds[kind], measuredCount))) {
      // Missing/unhealthy RH-013 special warm mode must NEVER become a PASS.
      r.agg.verdict = "STOP_SAMPLES";
    }
  }
  return { noiseFloorMs, baselineColdMaxMs, baselineUpperBoundMs, quietBaseline };
}

/** Preserve the public inventory order while measuring BASELINE first. */
export function baselineFirstExecutionOrder(scenarios) {
  if (!Array.isArray(scenarios)) throw new Error("benchmark scenarios must be an array");
  const baselineIndexes = scenarios.map((scenario, index) => scenario?.id === "BASELINE" ? index : -1)
    .filter(index => index >= 0);
  if (baselineIndexes.length !== 1) throw new Error("benchmark plan requires exactly one BASELINE");
  const baselineIndex = baselineIndexes[0];
  return [scenarios[baselineIndex], ...scenarios.filter((_, index) => index !== baselineIndex)];
}

/** Evaluate the exact run-level quiet-host gate before spending time on routes/cold starts. */
export function evaluateBaselinePreflight(baselineResult, options) {
  if (baselineResult?.id !== "BASELINE") throw new Error("baseline preflight requires BASELINE result");
  const evidence = applyBudgetVerdicts([baselineResult], options);
  if (evidence.quietBaseline) return { ...evidence, stopReason: null };
  const measuredCount = options.measuredCount ?? null;
  const completeWarm = completeDeclaredWarmHttpEvidence(baselineResult, measuredCount)
    && WARM_KINDS.every(kind => completeWarmKind(baselineResult.agg?.kinds?.[kind], measuredCount));
  const standardWarmupCount = options.standardWarmupCount ?? null;
  let stopReason;
  if (!completeWarm) stopReason = "BASELINE_WARM_SAMPLE_EVIDENCE_INVALID";
  else if (standardWarmupCount !== null && baselineResult.agg?.standardWarmupEvidence?.valid !== true) {
    stopReason = "BASELINE_STANDARD_WARMUP_INVALID";
  } else if (evidence.baselineUpperBoundMs === null) stopReason = "BASELINE_UPPER_BOUND_UNAVAILABLE";
  else if (evidence.baselineUpperBoundMs >= QUIET_BASELINE_MAX_MS) {
    stopReason = "BASELINE_UPPER_BOUND_NOT_BELOW_4MS";
  } else stopReason = "BASELINE_NOT_QUIET";
  return { ...evidence, stopReason };
}

/** A skipped route is explicit evidence, never a synthetic zero-CPU sample. */
export function createUnmeasuredScenarioResult(scenario, reason) {
  if (!scenario || typeof scenario.id !== "string" || scenario.id === "BASELINE") {
    throw new Error("invalid unmeasured benchmark scenario");
  }
  if (typeof reason !== "string" || reason.length === 0) throw new Error("unmeasured scenario requires a reason");
  return {
    id: scenario.id, title: scenario.title, runtimeClass: scenario.runtimeClass,
    samples: [], standardWarmupReceipts: [],
    expectedWarmKinds: Object.keys(scenario.warmModes ?? {}),
    notMeasuredReason: reason,
  };
}

// Check every recorded first request, including BASELINE, against run-wide identities.
// The native replay target creates monotonically named builds and a fresh Node
// recorder thread in the same parent process. OS PIDs can legitimately be reused.
function hasCompleteColdEvidence(results, requested) {
  const generations = new Set();
  const recorderThreads = new Set();
  for (const result of results) {
    const cold = result.agg?.kinds?.cold;
    const raw = Array.isArray(result.samples) ? result.samples.filter(sample => sample?.kind === "cold") : [];
    if (raw.length !== requested || !raw.every(validMeasuredHttpReceipt)) return false;
    if (cold?.meetsMinSamples !== true || cold.n !== requested
      || cold.verifiedIsolateStarts !== requested || cold.unexpectedStatus !== 0
      || !Array.isArray(cold.coldStarts) || cold.coldStarts.length !== requested) return false;
    for (const start of cold.coldStarts) {
      const recorder = start?.recorder;
      if (start?.verified !== true
        || typeof start.generation !== "string" || !/^b[1-9]\d*$/.test(start.generation)
        || generations.has(start.generation) || start.requestOrdinal !== 1
        || !Number.isSafeInteger(start.processId) || start.processId <= 0
        || !Number.isSafeInteger(recorder?.threadId) || recorder.threadId <= 0
        || recorder.requestOrdinal !== 1 || recorderThreads.has(recorder.threadId)) return false;
      generations.add(start.generation);
      recorderThreads.add(recorder.threadId);
    }
  }
  return true;
}

/**
 * Prevent a valid proxy/partial run from being misreported as API CPU acceptance.
 * Linux workerd with local D1/R2 replay and complete cold coverage is necessary
 * for MIG-0639 U02; it is never a substitute for actual production telemetry.
 * This is intentionally separate from pure judge()/aggregate() unit math.
 */
export function enforceCpuMeasurementEnvironment(results, {
  mode, d1, platform, only = null, skipCold = false, coldSamples = 0, warmup = 0,
  baselineGateStopReason = null,
}) {
  let stopReason = null;
  if (mode !== "wrangler") stopReason = "STOP_PROXY";
  else if (platform !== "linux") stopReason = "STOP_PLATFORM";
  else if (d1 !== "replay") stopReason = "STOP_D1_SIM";
  else if (only != null) stopReason = "STOP_PARTIAL";
  else if (warmup < 10) stopReason = "STOP_WARMUP";
  else if (baselineGateStopReason) stopReason = "STOP_BASELINE";
  // Every requested cold observation must be present and independently
  // verified. A qualifying subset must not hide missing or unverified rows.
  else if (skipCold || !Number.isSafeInteger(coldSamples) || coldSamples < MIN_SAMPLES
    || !hasCompleteColdEvidence(results, coldSamples)) {
    stopReason = "STOP_COLD";
  }
  if (stopReason) {
    for (const r of results) {
      if (r.id === "BASELINE") continue;
      // Keep the more specific baseline/sample STOP, never convert a STOP to PASS.
      if (r.agg.verdict !== "STOP_BASELINE" && r.agg.verdict !== "STOP_SAMPLES") {
        r.agg.verdict = stopReason;
      }
    }
  }
  return { eligible: stopReason === null, stopReason };
}

/**
 * The approved MIG-0606 standard campaign pins host/toolchain/sampling
 * independently of the generic mode/cold and checkout-provenance gates.
 * Preserve measurements and stronger negative verdicts for diagnostic runs;
 * a nonempty version string alone is not the required Wrangler version.
 * The reported versions are observations, not a cryptographic tool attestation.
 */
export function enforceCpuCampaignHostContract(results, environment, {
  arch, nodeVersion, wranglerVersion, samplingUs,
}) {
  const failures = [];
  if (arch !== "x64") failures.push("host-architecture");
  if (typeof nodeVersion !== "string" || !/^v22\.\d+\.\d+$/.test(nodeVersion)) {
    failures.push("node-version");
  }
  if (wranglerVersion !== "4.118.0") failures.push("wrangler-version-pin");
  if (samplingUs !== 100) failures.push("profiler-sampling-us");
  const hostContractPassed = failures.length === 0;
  // The original environmental STOP takes precedence. Do not overwrite
  // source/cleanup/sample STOPs or CPU FAIL/INCONCLUSIVE with another reason.
  if (!hostContractPassed && environment.eligible) {
    for (const r of results) {
      if (r.id !== "BASELINE" && r.agg.verdict === "PASS") {
        r.agg.verdict = "STOP_HOST_CONTRACT";
      }
    }
  }
  return {
    eligible: environment.eligible && hostContractPassed,
    stopReason: environment.stopReason ?? (hostContractPassed ? null : "STOP_HOST_CONTRACT"),
    hostContractPassed,
    hostContractFailures: failures,
  };
}

export function parseArgs(argv) {
  const out = {
    mode: "wrangler", samples: MIN_SAMPLES, coldSamples: MIN_SAMPLES, warmup: 10,
    port: 8788, inspectorPort: 9239, d1: "replay", samplingUs: 100, only: null, out: null, dryRun: false, skipCold: false, includePending: false, operationModeKvCase: null, operationModeKv: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} requires a value`);
      i += 1;
      return v;
    };
    if (a === "--mode") out.mode = next();
    else if (a === "--samples") out.samples = Number(next());
    else if (a === "--cold-samples") out.coldSamples = Number(next());
    else if (a === "--warmup") out.warmup = Number(next());
    else if (a === "--port") out.port = Number(next());
    else if (a === "--d1") out.d1 = next();
    else if (a === "--sampling-us") out.samplingUs = Number(next());
    else if (a === "--inspector-port") out.inspectorPort = Number(next());
    else if (a === "--only") out.only = next().split(",");
    else if (a === "--out") out.out = next();
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--skip-cold") out.skipCold = true;
    else if (a === "--include-pending") out.includePending = true;
    else if (a === "--operation-mode-kv") {
      if (out.operationModeKv) throw new Error("--operation-mode-kv requires exactly one workload per invocation");
      out.operationModeKvCase = next();
      out.operationModeKv = true;
    }
    else throw new Error(`Unsupported argument: ${a}`);
  }
  if (!["replay", "sim"].includes(out.d1)) throw new Error("--d1 must be replay|sim");
  if (!["wrangler", "inproc"].includes(out.mode)) throw new Error(`--mode must be wrangler|inproc`);
  for (const k of ["samples", "coldSamples", "warmup", "port", "inspectorPort", "samplingUs"]) {
    if (!Number.isSafeInteger(out[k]) || out[k] < 0) throw new Error(`--${k} must be a non-negative safe integer`);
  }
  if (out.port < 1 || out.port > 65535 || out.inspectorPort < 1 || out.inspectorPort > 65535
    || out.port === out.inspectorPort) {
    throw new Error("--port and --inspector-port must be distinct local ports in 1..65535");
  }
  if (out.samplingUs < 1) throw new Error("--sampling-us must be positive");
  if (out.operationModeKv) {
    if (!operationModeMirrorFixtureCases().includes(out.operationModeKvCase)) throw new Error("unknown --operation-mode-kv workload");
    if (out.mode !== "wrangler" || out.d1 !== "sim" || out.only !== null || out.includePending) {
      throw new Error("--operation-mode-kv requires --mode wrangler --d1 sim and cannot combine with --only or --include-pending");
    }
    if (out.samples < 1 || (!out.skipCold && out.coldSamples < 1)) throw new Error("KV diagnostic requires nonzero samples");
    // Two three-kind baselines and the three KV warm phases retain one
    // observation per logical request, including discarded warmup receipts.
    // Cold has one observation per requested start. Control/seed calls are
    // not observations. Dry-run allocates no campaign-sized receipt arrays.
    if (!out.dryRun) {
      const warm = BigInt(out.samples) + BigInt(out.warmup);
      const cold = out.skipCold ? 0n : BigInt(out.coldSamples);
      if (9n * warm + cold > BigInt(MAX_BENCHMARK_CAMPAIGN_INVOCATIONS)) {
        throw new Error("KV diagnostic campaign invocation capacity exceeded; no measurement started");
      }
    }
  }
  return out;
}

export function formatMs(v, digits) {
  return v == null ? "-" : v.toFixed(digits);
}

export function renderMarkdown(results, { digits, label }) {
  const lines = [
    `| scenario | class | kind | n | p50 | p95 | p99 | max (ms) | D1 execution requests | D1 returned rows proxy (min/med/max/total) | bytes | unexpected status |`,
    `| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`,
  ];
  const notMeasured = results.filter(result => typeof result.notMeasuredReason === "string");
  if (notMeasured.length) {
    const reasons = [...new Set(notMeasured.map(result => result.notMeasuredReason))];
    lines.push(`Campaign stopped after BASELINE preflight (${reasons.join(", ")}).`);
    lines.push(`Not measured (no route CPU verdict claimed): ${notMeasured.map(result => result.id).join(", ")}.`, "");
  }
  for (const r of results) {
    for (const kind of Object.keys(r.agg.kinds)) {
      const k = r.agg.kinds[kind];
      lines.push(
        `| ${r.id} ${r.title} | ${r.runtimeClass} | ${kind} | ${k.n} | ${formatMs(k.p50, digits)} | ${formatMs(k.p95, digits)} | ${formatMs(k.p99, digits)} | ${formatMs(k.max, digits)} | ${k.maxD1Statements ?? "-"} | ${k.d1RowsReturned ? [k.d1RowsReturned.min, k.d1RowsReturned.median, k.d1RowsReturned.max, k.d1RowsReturned.total].join("/") : "-"} | ${k.maxBytes ?? "-"} | ${k.unexpectedStatus} |`,
      );
    }
  }
  lines.push("", "D1 execution requests (JSON maxD1Statements): prepare/bind/rebind count 0; each first/all/run/raw attempt counts 1; batch counts submitted entries, including failed batches. These are not completed physical DB operations or billed D1 usage. Returned rows are an application-visible proxy, not D1 rows_read. A dash means no complete valid population for that metric (returned-row totals must also be safely summable); see JSON maxD1StatementsCoverage, d1ReturnedRowsCoverage and maxBytesCoverage for sample counts.", "");
  lines.push("Cold provenance: fresh local processes attest their generation and first request ordinal; inspect JSON agg.kinds.cold.coldStarts and verifiedIsolateStarts. Unverified post-reload targets remain diagnostics. LOCAL evidence does not replace separately authorized nonproduction Worker/tail cpuTime under ZERO_1102 §5.", "");
  lines.push(`Warm-only budget verdict by max (${label}); cold shown separately (never judged):`, "");
  lines.push(`| scenario | class | budget | warm max (ms) | cold max (ms) | verdict |`, `| --- | --- | --- | ---: | ---: | --- |`);
  for (const r of results) {
    const op = r.runtimeClass === "S4" ? "<=" : "<";
    lines.push(`| ${r.id} ${r.title} | ${r.runtimeClass} | ${op} ${r.agg.budgetMs}ms | ${formatMs(r.agg.overallMax, digits)} | ${formatMs(r.agg.coldMax, digits)} | ${r.agg.verdict} |`);
  }
  return lines.join("\n");
}

// ----------------------------------------------------------------- scenarios
// Every scenario builds a request spec per sample. `setup` (optional) seeds
// rows through the target's exec() before the request. Specs carry the status
// codes a healthy run must return; anything else is counted as "unexpected"
// so a broken seed can never produce silently meaningless CPU numbers.
const SITE_URL = "https://bench.flamenode.invalid";
const SESSION_TOKEN = "bench-admin-session-token";
const ADMIN_COOKIE = `authjs.session-token=${SESSION_TOKEN}`;

// Keep the ordinary token and unrelated-cookie stress in S4 limit, but also
// reach the inclusive prefix-name bound (one real cookie plus 127 empty names).
function s4LimitCookie() {
  const empty = Array.from({ length: 127 }, (_, n) => `authjs.session-token.empty.${n}=`);
  const unrelated = Array.from({ length: 20 }, (_, n) => `c${n}=${"v".repeat(150)}`);
  return [...unrelated, ...empty, ADMIN_COOKIE].join("; ");
}

// A non-existent token at all three inclusive parser bounds: 128 names,
// 64 nonempty chunks, 4096 decoded UTF-16 units. Reverse chunk order and
// percent-encode one digit per chunk. No synthetic authenticated row is seeded.
function s4MissingCookie() {
  const chunks = Array.from({ length: 64 }, (_, n) => {
    const chunk = String(n).padStart(2, "0") + "x".repeat(62);
    return `authjs.session-token.${n}=%3${chunk[0]}${chunk.slice(1)}`;
  }).reverse();
  const empty = Array.from({ length: 64 }, (_, n) => `authjs.session-token.empty.${n}=`);
  return [...chunks, ...empty].join("; ");
}
const STATS_KEY = "top/sections/stats.v1.json";
const BENCH_ETAG = "bench-etag";
// Bench-only upstream image stub: media proxy scenarios must never reach the network.
const BENCH_PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
// SA-105 validates both dimensions >=64px: the generic 1x1 media stub is deliberately NOT a valid icon.
const BENCH_ICON_PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAUUlEQVR42u3PMQ0AMAgAMJhv5OAFWVPBQdI6aFZPXPbiOAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYF9H5y5AmrFkgYHAAAAAElFTkSuQmCC"), (c) => c.charCodeAt(0));
const benchFetchStub = async () => new Response(BENCH_PNG, { headers: { "content-type": "image/png" } });
const MAX_STATS_BYTES = 64 * 1024;

function adminHeaders() {
  return { cookie: ADMIN_COOKIE, origin: SITE_URL, "content-type": "application/json" };
}
const json = (v) => JSON.stringify(v);
const annBody = (extra = {}) => ({ title: "Bench", body: "Bench body", severity: "info", target_audience: "all", is_published: 1, ...extra });

const RH013_EVENT_ID = "bench-export-event";
const RH013_VIDEOS = 500;
/** Exact Cache API URLs used by server-core publicJsonCacheUrl(eventExportPayloadCacheKey(...)). */
export function eventExportCacheRequestUrls(eventId = RH013_EVENT_ID) {
  return ["v5", "legacy"].flatMap((format) => [15, 60, 360, 1440].map((refresh) => {
    const key = ["public-event-export", 9, encodeURIComponent(eventId), format, refresh].join(":");
    return `https://flamenode.internal/public-json/${encodeURIComponent(key)}`;
  }));
}
const RH013_MEMBERS_PER_VIDEO = 100;
let rh013Seeded = false;
let rh013IpSeq = 0;
const rh013Ip = () => { rh013IpSeq += 1; return { "cf-connecting-ip": `10.13.${(rh013IpSeq >> 8) & 255}.${rh013IpSeq & 255}` }; };
/** Seed once per process: returns [] after the first call (the event persists in the target DB). */
function rh013Seed() {
  if (rh013Seeded) return [];
  rh013Seeded = true;
  return rh013Fixture();
}

/** Complete fixture for a new database, independent of the parent seed flag. */
function rh013Fixture() {
  return [
    { sql: `INSERT OR REPLACE INTO events (id, title, event_type, visibility_status, start_time, end_time, created_at, updated_at, max_slots_per_video, public_api_enabled) VALUES (?, 'bench export event', 'event', 'public', 1000, 2000, 10, 20, 1, 1)`, params: [RH013_EVENT_ID] },
    {
      sql: `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT OR REPLACE INTO videos (id, title, submitted_by_user_id, creator_display_name, primary_event_id, visibility_status, scheduled_time) SELECT 'bench-export-v' || i, 'bench export video ' || i, 'bench-admin', 'creator', ?, 'public', 1500 + i FROM n`,
      params: [RH013_VIDEOS - 1, RH013_EVENT_ID],
    },
    {
      sql: `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT OR REPLACE INTO video_members (id, video_id, x_user_id, name, role, order_index, is_public_member) SELECT 'bench-export-m' || v.i || '-' || m.i, 'bench-export-v' || v.i, NULL, 'member ' || m.i, 'editor', m.i, 1 FROM (SELECT i FROM n WHERE i < ?) v CROSS JOIN (SELECT i FROM n WHERE i < ?) m`,
      params: [Math.max(RH013_VIDEOS, RH013_MEMBERS_PER_VIDEO) - 1, RH013_VIDEOS, RH013_MEMBERS_PER_VIDEO],
    },
  ];
}

// MIG-0804 U01b: opt-in diagnostic, not full Auth.js acceptance.
// The 128-byte token is a synthetic stress fixture, NOT an Auth.js input cap.
export function buildAuthJsSessionScenario() {
  const make = (kind, i, tag) => {
    const stem = "bench-authjs-" + tag + "-" + i;
    const token = kind === "limit" ? stem.padEnd(128, "x") : stem;
    const known = kind !== "invalid";
    return {
      method: "GET", path: "/__bench/authjs/session",
      headers: { cookie: "__Secure-authjs.session-token=" + token },
      expect: [200], expectAuthJsSession: { token, state: known ? "user" : "none" },
      ...(known ? { setup: [{ sql: "INSERT OR REPLACE INTO \"session\" (\"sessionToken\", \"userId\", \"expires\") VALUES (?, 'bench-admin', ?)",
        params: [token, Date.now() + 29.9 * 86_400_000] }] } : {}),
    };
  };
  return { id: "AUTHJS-SESSION-FRESH", title: "Auth.js GET /session (synthetic fresh/long/missing; diagnostic only)",
    runtimeClass: "S4", kinds: Object.fromEntries(WARM_KINDS.map(kind => [kind, (i, tag) => make(kind, i, tag)])) };
}

// MIG-0804 U01b: CURRENT returns a banned user's session claims; this is
// not permission to enter an authenticated application route. Anonymous
// requests carry no session cookie and must not invoke D1.
export function buildAuthJsSessionAccessScenario() {
  const make = (kind, i, tag) => {
    const anonymous = kind === "invalid";
    const stem = "bench-authjs-banned-" + tag + "-" + i;
    const token = anonymous ? null : kind === "limit" ? stem.padEnd(128, "x") : stem;
    return {
      method: "GET", path: "/__bench/authjs/session",
      headers: anonymous ? {} : { cookie: "__Secure-authjs.session-token=" + token },
      expect: [200], expectAuthJsSession: { token, state: anonymous ? "anonymous" : "banned" },
      ...(anonymous ? {} : { setup: [
        { sql: "INSERT OR IGNORE INTO \"user\" (id, name, role, is_banned, is_tos_accepted) VALUES ('bench-authjs-banned', 'Bench Banned', 'user', 1, 1)", params: [] },
        { sql: "INSERT OR REPLACE INTO \"session\" (\"sessionToken\", \"userId\", \"expires\") VALUES (?, 'bench-authjs-banned', ?)",
          params: [token, Date.now() + 29.9 * 86_400_000] },
      ] }),
    };
  };
  return { id: "AUTHJS-SESSION-ACCESS", title: "Auth.js GET /session (banned/long/anonymous; diagnostic only)",
    runtimeClass: "S4", kinds: Object.fromEntries(WARM_KINDS.map(kind => [kind, (i, tag) => make(kind, i, tag)])) };
}

// Both local targets use this closed dispatch. Only the synthetic Cookie
// reaches the configured HTTPS origin, never Host or harness control headers.
export async function dispatchAuthJsSession(factory, request, bindings) {
  const url = new URL(request.url);
  if (url.pathname !== "/__bench/authjs/session" || request.method !== "GET") {
    throw new Error("invalid Auth.js benchmark route");
  }
  const origin = "https://bench.flamenode.invalid";
  const headers = new Headers();
  const cookie = request.headers.get("cookie");
  if (cookie !== null) headers.set("cookie", cookie);
  const router = factory({ d1: bindings.DB, authOrigin: origin, siteOrigin: origin,
    authSecret: "synthetic-benchmark-auth-secret", discordClientId: "synthetic-bench-id",
    discordClientSecret: "synthetic-bench-secret" });
  return router.fetch(new Request(origin + "/api/auth/session", { headers }));
}

export function buildScenarios(ctx, { includePending = false, includeEventPlaylist = false, includeAdminLikeCountDrift = false, includeAdminNotificationFailedVolume = false, includeAdminReservationGroupUserMix = false } = {}) {
  const stats = (padBytes) => {
    const base = { schema_version: 1, generated_at: 1_700_000_000, stats: { public_videos: 3000, creators: 800, public_events: 20 } };
    if (padBytes <= 0) return json(base);
    const probe = json({ ...base, pad: "" });
    return json({ ...base, pad: "x".repeat(Math.max(0, padBytes - probe.length)) });
  };
  const annRow = (id, updatedAt) => ({
    sql: `INSERT INTO announcements (id, title, body, severity, is_published, target_audience, created_by_user_id, created_at, updated_at) VALUES (?, 'seed', 'seed', 'info', 1, 'all', 'bench-admin', ?, ?)`,
    params: [id, updatedAt, updatedAt],
  });
  const eventRow = (id) => ({
    sql: `INSERT INTO events (id, title, event_type, visibility_status, start_time, end_time, created_at, updated_at, public_api_enabled) VALUES (?, 'bench event', 'event', 'public', 1000, 2000, 10, 20, 0)`,
    params: [id],
  });
  // MIG-0639: seed bounded collections in one recursive SQL statement per table.
  // Unique per-sample IDs prevent 15s isolate response caching from hiding the scan cost.
  const liveEventId = (endpoint, i, tag) => `live-${endpoint}-${tag}-${i}`;
  const liveSlotRows = (id, count) => numberedRows(
    count,
    "INSERT INTO slots (id, event_id, start_time, status) SELECT ? || '-slot-' || n, ?, n, 'available' FROM seq",
    [id, id],
  );
  const liveVideoRows = (id, count) => [
    numberedRows(count, "INSERT INTO videos (id, submitted_by_user_id, creator_display_name, title, visibility_status, updated_at) SELECT ? || '-v-' || n, 'bench-admin', 'Bench', 'Bench', 'public', 1000 + n FROM seq", [id]),
    numberedRows(count, "INSERT INTO video_events (video_id, event_id) SELECT ? || '-v-' || n, ? FROM seq", [id, id]),
  ];
  const liveSpec = (endpoint, count, i, tag) => {
    const id = liveEventId(endpoint, i, tag);
    const rows = endpoint === "submissions" ? liveVideoRows(id, count) : [liveSlotRows(id, count)];
    return { method: "GET", path: `/api/live/events/${id}/${endpoint}`, setup: [eventRow(id), ...rows], expect: [200] };
  };
  const invalidLive = (endpoint) => ({
    method: "GET", path: `/api/live/events/${"e".repeat(129)}/${endpoint}`, expect: [400],
  });
  const LONG_TITLE = "T".repeat(200);
  const LONG_BODY = "B".repeat(8000);
  const LONG_EVENT_ID = "e".repeat(128);

  const core = [
    {
      id: "RH-018", title: "GET /api/health", runtimeClass: "S2",
      kinds: {
        normal: () => ({ method: "GET", path: "/api/health", expect: [200] }),
        limit: () => ({ method: "GET", path: `/api/health?x=${"a".repeat(2000)}`, expect: [200] }),
        invalid: () => ({ method: "POST", path: "/api/health", expect: [404] }),
      },
    },
    {
      id: "RH-017", title: "GET /api/health/deep", runtimeClass: "S2",
      kinds: {
        normal: () => ({ method: "GET", path: "/api/health/deep", headers: { authorization: `Bearer ${ctx.adminToken}` }, expect: [503] }),
        limit: () => ({ method: "GET", path: "/api/health/deep", headers: { authorization: `Bearer ${"t".repeat(4096)}` }, expect: [401] }),
        invalid: () => ({ method: "GET", path: "/api/health/deep", expect: [401] }),
      },
    },
    {
      id: "RH-026", title: "GET /api/public/about-stats", runtimeClass: "S2",
      // R2 object is replaced per kind by prepareKind; 64KiB is the route's byte cap.
      prepareKind: { normal: { r2: stats(0) }, limit: { r2: stats(MAX_STATS_BYTES) }, invalid: { r2: null } },
      kinds: {
        normal: () => ({ method: "GET", path: "/api/public/about-stats", clearCache: true, expect: [200] }),
        limit: () => ({ method: "GET", path: "/api/public/about-stats", clearCache: true, expect: [200] }),
        invalid: () => ({ method: "GET", path: "/api/public/about-stats", clearCache: true, expect: [503] }),
      },
    },
    {
      id: "RH-029", title: "GET /api/software/suggestions", runtimeClass: "S2",
      kinds: {
        normal: (i) => ({ method: "GET", path: "/api/software/suggestions?limit=20", headers: { "cf-connecting-ip": `10.0.${(i >> 8) & 255}.${i & 255}` }, expect: [200] }),
        limit: (i) => ({ method: "GET", path: "/api/software/suggestions?limit=50&q=aaaa", headers: { "cf-connecting-ip": `10.1.${(i >> 8) & 255}.${i & 255}` }, expect: [200] }),
        invalid: (i) => ({ method: "GET", path: "/api/software/suggestions?limit=-5&q=%00%00", headers: { "cf-connecting-ip": `10.2.${(i >> 8) & 255}.${i & 255}` }, expect: [200] }),
      },
    },
    {
      id: "SA-004", title: "POST /api/admin/announcements", runtimeClass: "S3",
      kinds: {
        normal: () => ({ method: "POST", path: "/api/admin/announcements", headers: adminHeaders(), body: json(annBody()), expect: [200] }),
        limit: () => ({ method: "POST", path: "/api/admin/announcements", headers: adminHeaders(), body: json(annBody({ title: LONG_TITLE, body: LONG_BODY })), expect: [200] }),
        invalid: () => ({ method: "POST", path: "/api/admin/announcements", headers: adminHeaders(), body: json(annBody({ title: "" })), expect: [400] }),
      },
    },
    {
      id: "SA-005", title: "PUT /api/admin/announcements/:id", runtimeClass: "S3",
      kinds: {
        normal: (i, tag) => ({ setup: [annRow(`ann-${tag}-${i}`, 100)], method: "PUT", path: `/api/admin/announcements/ann-${tag}-${i}`, headers: adminHeaders(), body: json(annBody({ base_updated_at: 100 })), expect: [200] }),
        limit: (i, tag) => ({ setup: [annRow(`ann-${tag}-${i}`, 100)], method: "PUT", path: `/api/admin/announcements/ann-${tag}-${i}`, headers: adminHeaders(), body: json(annBody({ base_updated_at: 100, title: LONG_TITLE, body: LONG_BODY })), expect: [200] }),
        invalid: (i, tag) => ({ setup: [annRow(`ann-${tag}-${i}`, 100)], method: "PUT", path: `/api/admin/announcements/ann-${tag}-${i}`, headers: adminHeaders(), body: json(annBody({ base_updated_at: 99 })), expect: [409] }),
      },
    },
    {
      id: "SA-006", title: "DELETE /api/admin/announcements/:id", runtimeClass: "S3",
      kinds: {
        normal: (i, tag) => ({ setup: [annRow(`ann-${tag}-${i}`, 100)], method: "DELETE", path: `/api/admin/announcements/ann-${tag}-${i}`, headers: adminHeaders(), expect: [200] }),
        limit: (i, tag) => ({ setup: [annRow(`ann-${tag}-${i}`, 100)], method: "DELETE", path: `/api/admin/announcements/ann-${tag}-${i}`, headers: adminHeaders(), expect: [200] }),
        invalid: (i, tag) => ({ method: "DELETE", path: `/api/admin/announcements/missing-${tag}-${i}`, headers: adminHeaders(), expect: [404] }),
      },
    },
    {
      id: "SA-007", title: "POST /api/admin/api-endpoints", runtimeClass: "S3",
      kinds: {
        normal: (i, tag) => ({ setup: [eventRow(`ev-${tag}-${i}`)], method: "POST", path: "/api/admin/api-endpoints", headers: adminHeaders(), body: json({ event_id: `ev-${tag}-${i}` }), expect: [200] }),
        limit: (i, tag) => {
          const id = `${LONG_EVENT_ID.slice(0, 128 - `${tag}-${i}`.length - 1)}-${tag}-${i}`;
          return { setup: [eventRow(id)], method: "POST", path: "/api/admin/api-endpoints", headers: adminHeaders(), body: json({ event_id: id }), expect: [200] };
        },
        invalid: () => ({ method: "POST", path: "/api/admin/api-endpoints", headers: adminHeaders(), body: json({ event_id: "" }), expect: [400] }),
      },
    },
    {
      id: "SA-008", title: "PATCH /api/admin/api-endpoints/:id", runtimeClass: "S3",
      kinds: {
        normal: (i, tag) => ({ setup: [eventRow(`ev-${tag}-${i}`)], method: "PATCH", path: `/api/admin/api-endpoints/ev-${tag}-${i}`, headers: adminHeaders(), body: json({ public_api_enabled: "1" }), expect: [200] }),
        limit: (i, tag) => {
          const id = `${LONG_EVENT_ID.slice(0, 128 - `${tag}-${i}`.length - 1)}-${tag}-${i}`;
          return { setup: [eventRow(id)], method: "PATCH", path: `/api/admin/api-endpoints/${id}`, headers: adminHeaders(), body: json({ public_api_enabled: "1" }), expect: [200] };
        },
        invalid: (i, tag) => ({ method: "PATCH", path: `/api/admin/api-endpoints/missing-${tag}-${i}`, headers: adminHeaders(), body: json({ public_api_enabled: "1" }), expect: [404] }),
      },
    },
    {
      // MIG-0632 U04. Upper bound: event 1 x 500 public videos x 100 public members each.
      // scheduled + clearCache => the payload Cache API entry never hits, so every sample
      // runs the full D1 gate + snapshot + payload build path (the realtime isolate micro
      // cache would otherwise turn warm samples into cheap hits). Seeding is idempotent and
      // done once per target through a single recursive-CTE statement per table.
      id: "RH-013", title: "GET /api/event-endpoints/:id (500 videos x 100 members)", runtimeClass: "S2",
      // Warm requests reuse their database and the seed-once generator below.
      // Each cold recorder has a fresh DB and needs all three unchanged seeds.
      prepareKind: {
        normal: { coldSetup: rh013Fixture() },
        limit: { coldSetup: rh013Fixture() },
      },
      // Warm-path measurements are separate from the scheduled full-rebuild control.
      warmModes: {
        "scheduled-warm": { path: `/api/event-endpoints/${RH013_EVENT_ID}?format=v5&update=scheduled&refresh=15`, expectCache: "HIT", verifyBodyReuse: true },
        "realtime-warm": { path: `/api/event-endpoints/${RH013_EVENT_ID}?format=v5&update=realtime`, expectCache: "BYPASS", verifyBodyReuse: true },
      },
      kinds: {
        // distinct client IP per request: the route has a 60/min per-IP isolate rate guard
        normal: () => ({ setup: rh013Seed(), method: "GET", path: `/api/event-endpoints/${RH013_EVENT_ID}?format=v5&update=scheduled&refresh=15`, headers: rh013Ip(), clearCache: true, expect: [200] }),
        limit: () => ({ setup: rh013Seed(), method: "GET", path: `/api/event-endpoints/${RH013_EVENT_ID}?format=legacy&update=scheduled&refresh=1440`, headers: rh013Ip(), clearCache: true, expect: [200] }),
        invalid: () => ({ method: "GET", path: `/api/event-endpoints/${RH013_EVENT_ID}?format=xxx`, headers: rh013Ip(), expect: [400] }),
      },
    },
    {
      id: "RH-020", title: "GET /api/live/events/:id/slots (6000-slot D-12 cap)", runtimeClass: "S2",
      kinds: {
        normal: (i, tag) => liveSpec("slots", 1, i, tag),
        limit: (i, tag) => liveSpec("slots", 6000, i, tag),
        invalid: () => invalidLive("slots"),
      },
    },
    {
      id: "RH-021", title: "GET /api/live/events/:id/submissions (50 public videos)", runtimeClass: "S2",
      kinds: {
        normal: (i, tag) => liveSpec("submissions", 1, i, tag),
        limit: (i, tag) => liveSpec("submissions", 50, i, tag),
        invalid: () => invalidLive("submissions"),
      },
    },
    {
      id: "RH-022", title: "GET /api/live/events/:id/summary (6000-slot counts)", runtimeClass: "S2",
      kinds: {
        normal: (i, tag) => liveSpec("summary", 1, i, tag),
        limit: (i, tag) => liveSpec("summary", 6000, i, tag),
        invalid: () => invalidLive("summary"),
      },
    },
    {
      id: "S4", title: "session resolution (cookie -> session -> user, 1 D1 read)", runtimeClass: "S4",
      kinds: {
        normal: () => ({ method: "GET", path: "/__bench/session", headers: { cookie: ADMIN_COOKIE }, expect: [200], expectSessionState: "user" }),
        limit: () => ({ method: "GET", path: "/__bench/session", headers: { cookie: s4LimitCookie() }, expect: [200], expectSessionState: "user" }),
        invalid: () => ({ method: "GET", path: "/__bench/session", headers: { cookie: s4MissingCookie() }, expect: [200], expectSessionState: "none" }),
      },
    },
    {
      id: "BASELINE", title: "no-op worker route (harness/runtime floor, not a budget item)", runtimeClass: "S2",
      baseline: true,
      kinds: {
        normal: () => ({ method: "GET", path: "/__bench/noop", expect: [200], expectNoop: true }),
        limit: () => ({ method: "GET", path: "/__bench/noop", expect: [200], expectNoop: true }),
        invalid: () => ({ method: "GET", path: "/__bench/noop", expect: [200], expectNoop: true }),
      },
    },
  ];
  // MIG-0639: every other main Hono method (inventory below), then BASELINE last (noise floor of the same run).
  const baseline = core.pop();
  return [...core, ...buildRouteScenarios(), ...(includePending ? buildPendingScenarios() : []),
    ...(includeEventPlaylist ? [buildEventPlaylistScenario()] : []),
    ...(includeAdminLikeCountDrift ? [buildAdminLikeCountDriftScenario()] : []),
    ...(includeAdminNotificationFailedVolume ? [buildAdminNotificationFailedVolumeScenario()] : []),
    ...(includeAdminReservationGroupUserMix ? [buildAdminReservationGroupUserMixScenario()] : []),
    ...(ctx.authJsSession === true ? [buildAuthJsSessionScenario(), buildAuthJsSessionAccessScenario()] : []), baseline];
}

// ------------------------------------------------ MIG-0639 route inventory
// One entry per remaining main Hono method (taken from `app.routes`; RH-017/018/020..022/026/029 and
// SA-004..008 have their own scenarios above). Access classes:
//   p = public (anonymous), s = signed-in reader, a = admin reader, w = admin write (origin + JSON body).
// Kinds for this generic inventory (fixture = the shared minimal rows in SEED):
//   normal  valid request on the shared fixture, with a session when the route needs one
//   limit   same request with every bounded input at its cap (limit/page/q, long reasons, long csv)
//   invalid public: 129-char id or garbage query. session reads: no session. writes: session + empty body.
// Data-depth upper bounds (6000 slots, 50 videos, 500 videos x 100 members, spreadsheet page) have their own
// named scenarios; this table does NOT claim data-depth coverage for the other methods.
const numberedRows = (limit, sql, params) => ({
  sql: `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${limit}) ${sql}`,
  params,
});
export const LIKE_COUNT_DRIFT_SCENARIO_ID = "MIG-0626-U06-LIKE-COUNT-DRIFT";
const LIKE_COUNT_DRIFT_FIXTURE_ID = "MIG-0626-U06-X-KEYED-V1";
const LIKE_COUNT_DRIFT_ROUTE = "/api/admin-read/ops/health/checks/like_count_drift";
const LIKE_COUNT_DRIFT_PREFIX = "bench-mig0626-u06";
const LIKE_COUNT_DRIFT_X_PREFIX = "bench-mig0626-x-";
const LIKE_COUNT_DRIFT_LABEL = "like_count 実数差分 (閾値 max(±5, ±5%))";
const LIKE_COUNT_DRIFT_NOTE = "保存されているいいね数と video_interactions の実数が大きくズレている作品があります。";

const likeCountDriftSamples = (prefix) => [
  "video:" + prefix + "-04-abs-equal stored:5 actual:0 diff:5 threshold:5 [abs(5)]",
  "video:" + prefix + "-03-abs-above stored:6 actual:0 diff:6 threshold:5 [abs(5)]",
  "video:" + prefix + "-ratio-equal stored:104 actual:110 diff:6 threshold:6 [ratio(6)]",
  "video:" + prefix + "-02-ratio-above stored:103 actual:110 diff:7 threshold:6 [ratio(6)]",
  "video:" + prefix + "-01-ratio-tie stored:95 actual:100 diff:5 threshold:5 [ratio(5)]",
];

function likeCountDriftSetup(healthyVideos, includeExtraDrifts) {
  const prefix = LIKE_COUNT_DRIFT_PREFIX;
  const baseVideos = {
    sql: "WITH base(ord, suffix, stored) AS (VALUES " +
      "(1, '00-zero', 0), (2, 'abs-below', 4), (3, '04-abs-equal', 5), " +
      "(4, '03-abs-above', 6), (5, 'ratio-below', 105), (6, 'ratio-equal', 104), " +
      "(7, '02-ratio-above', 103), (8, '01-ratio-tie', 95), " +
      "(9, 'auth-only-does-not-mask-x-drift', 6), " +
      "(10, 'x-count-matches-auth-differs', 5), (11, 'bookmarks-not-likes', 5)) " +
      "INSERT OR REPLACE INTO videos (id, submitted_by_user_id, creator_display_name, title, visibility_status, app_like_count, created_at, updated_at) " +
      "SELECT ? || '-' || suffix, 'bench-admin', 'Bench', suffix, 'private', stored, 10, 10 FROM base ORDER BY ord",
    params: [prefix],
  };
  return [
    { sql: "DELETE FROM video_interactions WHERE video_id LIKE ?", params: [prefix + "-%"] },
    { sql: "DELETE FROM video_interactions_auth WHERE video_id LIKE ?", params: [prefix + "-%"] },
    { sql: "DELETE FROM videos WHERE id LIKE ?", params: [prefix + "-%"] },
    { sql: "DELETE FROM x_users WHERE id LIKE ?", params: [LIKE_COUNT_DRIFT_X_PREFIX + "%"] },
    numberedRows(110,
      "INSERT OR REPLACE INTO x_users (id, x_name, approval_status) " +
      "SELECT 'bench-mig0626-x-' || n, 'Bench X ' || n, 'approved' FROM seq", []),
    numberedRows(120,
      "INSERT OR IGNORE INTO [user] (id, name, email, role, is_banned, is_tos_accepted, created_at) " +
      "SELECT 'bench-mig0626-auth-' || n, 'Bench Auth ' || n, " +
      "'bench-mig0626-auth-' || n || '@example.test', 'user', 0, 1, 10 FROM seq", []),
    baseVideos,
    numberedRows(healthyVideos,
      "INSERT OR REPLACE INTO videos (id, submitted_by_user_id, creator_display_name, title, visibility_status, app_like_count, created_at, updated_at) " +
      "SELECT ? || '-healthy-' || n, 'bench-admin', 'Bench', 'Healthy', 'private', 1, 10, 10 FROM seq",
      [prefix]),
    ...(includeExtraDrifts ? [numberedRows(7,
      "INSERT OR REPLACE INTO videos (id, submitted_by_user_id, creator_display_name, title, visibility_status, app_like_count, created_at, updated_at) " +
      "SELECT ? || '-aggregate-' || n, 'bench-admin', 'Bench', 'Aggregate', 'private', 6, 10, 10 FROM seq",
      [prefix])] : []),
    numberedRows(110,
      ", cases(suffix, like_count) AS (VALUES " +
      "('00-zero', 5), ('ratio-below', 110), ('ratio-equal', 110), " +
      "('02-ratio-above', 110), ('01-ratio-tie', 100), ('x-count-matches-auth-differs', 5)) " +
      "INSERT OR REPLACE INTO video_interactions (x_user_id, video_id, interaction_type, created_at) " +
      "SELECT 'bench-mig0626-x-' || seq.n, ? || '-' || cases.suffix, 'like', 10 " +
      "FROM cases JOIN seq ON seq.n <= cases.like_count",
      [prefix]),
    numberedRows(healthyVideos,
      "INSERT OR REPLACE INTO video_interactions (x_user_id, video_id, interaction_type, created_at) " +
      "SELECT 'bench-x', ? || '-healthy-' || n, 'like', 10 FROM seq",
      [prefix]),
    numberedRows(8,
      "INSERT OR REPLACE INTO video_interactions (x_user_id, video_id, interaction_type, created_at) " +
      "SELECT 'bench-mig0626-x-' || n, ? || '-bookmarks-not-likes', 'bookmark', 10 FROM seq",
      [prefix]),
    numberedRows(6,
      "INSERT OR REPLACE INTO video_interactions_auth (auth_user_id, video_id, interaction_type, created_at) " +
      "SELECT 'bench-mig0626-auth-' || n, ? || '-auth-only-does-not-mask-x-drift', 'like', 10 FROM seq",
      [prefix]),
    numberedRows(8,
      "INSERT OR REPLACE INTO video_interactions_auth (auth_user_id, video_id, interaction_type, created_at) " +
      "SELECT 'bench-mig0626-auth-' || n, ? || '-bookmarks-not-likes', 'bookmark', 10 FROM seq",
      [prefix]),
  ];
}

export function buildAdminLikeCountDriftScenario() {
  const makeValid = (healthyVideos, includeExtraDrifts, driftCount, kind) => ({
    method: "GET",
    path: LIKE_COUNT_DRIFT_ROUTE,
    headers: { cookie: ADMIN_COOKIE },
    setup: likeCountDriftSetup(healthyVideos, includeExtraDrifts),
    expect: [200],
    expectLikeCountDrift: {
      kind: "valid",
      driftCount,
      samples: likeCountDriftSamples(LIKE_COUNT_DRIFT_PREFIX),
      expectedD1Statements: 2,
      expectedD1PerQueryRows: [1, 5],
    },
    fixtureReceipt: {
      fixtureId: LIKE_COUNT_DRIFT_FIXTURE_ID,
      route: LIKE_COUNT_DRIFT_ROUTE,
      kind,
      healthyVideos,
      boundaryVideos: 11,
      extraDriftVideos: includeExtraDrifts ? 7 : 0,
      expectedStatus: 200,
      expectedDriftCount: driftCount,
      expectedD1Statements: 2,
      expectedD1PerQueryRows: [1, 5],
      expectedD1RowsReturned: 6,
    },
  });
  const invalidPath = "/api/admin-read/ops/health/checks/unknown_bench_check";
  return {
    id: LIKE_COUNT_DRIFT_SCENARIO_ID,
    title: "GET " + LIKE_COUNT_DRIFT_ROUTE + " (X-keyed 120/500 healthy-video fixtures)",
    runtimeClass: "S2",
    // Keep nonzero eligible X-keyed rows while removing drift. The bounded
    // summary-only receipt must differ from CURRENT's full two-read vector.
    // This control is local to the opt-in combined recorder preflight.
    diagnosticControls: {
      zero: () => {
        const spec = makeValid(120, false, 7, "zero");
        return {
          ...spec,
          setup: [...spec.setup, {
            sql: "UPDATE videos SET app_like_count = (SELECT COUNT(*) FROM video_interactions AS i WHERE i.video_id = videos.id AND i.interaction_type = 'like') WHERE id LIKE ?",
            params: [LIKE_COUNT_DRIFT_PREFIX + "-%"],
          }],
          expectLikeCountDrift: {
            ...spec.expectLikeCountDrift, driftCount: 0, samples: [], expectedD1PerQueryRows: [1, 1],
          },
          fixtureReceipt: {
            ...spec.fixtureReceipt, expectedDriftCount: 0,
            expectedD1PerQueryRows: [1, 1], expectedD1RowsReturned: 2,
          },
        };
      },
    },
    kinds: {
      normal: () => makeValid(120, false, 7, "normal"),
      limit: () => makeValid(500, true, 14, "limit"),
      invalid: () => ({
        method: "GET",
        path: invalidPath,
        headers: { cookie: ADMIN_COOKIE },
        expect: [404],
        expectLikeCountDrift: {
          kind: "invalid",
          expectedD1Statements: 1,
          expectedD1PerQueryRows: [1],
        },
        fixtureReceipt: {
          fixtureId: LIKE_COUNT_DRIFT_FIXTURE_ID,
          route: invalidPath,
          kind: "invalid",
          healthyVideos: 0,
          boundaryVideos: 0,
          extraDriftVideos: 0,
          expectedStatus: 404,
          expectedD1Statements: 1,
          expectedD1PerQueryRows: [1],
          expectedD1RowsReturned: 1,
        },
      }),
    },
  };
}

export const NOTIFICATION_FAILED_VOLUME_SCENARIO_ID = "MIG-0626-U06-NOTIFICATION-FAILED-VOLUME";
const NOTIFICATION_FAILED_VOLUME_FIXTURE_ID = "MIG-0626-U06-FAILED-NOTIFICATION-V1";
const NOTIFICATION_FAILED_VOLUME_ROUTE = "/api/admin-read/ops/health/checks/notification_failed_volume";
const NOTIFICATION_FAILED_VOLUME_PREFIX = "bench-u06-failed-volume-";
const NOTIFICATION_FAILED_VOLUME_NOTE = "失敗通知は手動再送またはキャンセルし、古い failed は cleanup の TTL で削除します。";

export function buildAdminNotificationFailedVolumeScenario() {
  const makeValid = (count, kind) => {
    const prefix = NOTIFICATION_FAILED_VOLUME_PREFIX;
    const samples = Array.from({ length: Math.min(count, 5) }, (_, i) =>
      prefix + (count - i) + " (video_approved)");
    const expectedD1PerQueryRows = [1, Math.max(1, Math.min(count, 5))];
    return {
      method: "GET", path: NOTIFICATION_FAILED_VOLUME_ROUTE,
      headers: { cookie: ADMIN_COOKIE },
      // Bench-local fixture only; never remove another scenario's rows.
      // An unrelated failed row invalidates the exact count receipt.
      setup: [
        { sql: "DELETE FROM notification_outbox WHERE id LIKE ?", params: [prefix + "%"] },
        // numberedRows seeds at one; never call it for a zero-match control.
        ...(count > 0 ? [numberedRows(count, "INSERT INTO notification_outbox (id,recipient_user_id,type,payload_json,delivery_route,status,attempt_count,created_at) " +
          "SELECT ? || n, 'bench-admin', 'video_approved', '{}', 'dm', 'failed', 5, 1000 + n FROM seq", [prefix])] : []),
        numberedRows(5, "INSERT INTO notification_outbox (id,recipient_user_id,type,payload_json,delivery_route,status,attempt_count,created_at) " +
          "SELECT ? || 'sent-' || n, 'bench-admin', 'video_approved', '{}', 'dm', 'sent', 1, 10000 + n FROM seq", [prefix]),
      ],
      expect: [200],
      expectNotificationFailedVolume: { kind: "valid", count, samples, expectedD1Statements: 2, expectedD1PerQueryRows },
      fixtureReceipt: {
        fixtureId: NOTIFICATION_FAILED_VOLUME_FIXTURE_ID, route: NOTIFICATION_FAILED_VOLUME_ROUTE, kind,
        failedNotifications: count, nonfailedNotifications: 5, expectedStatus: 200, expectedFailedCount: count,
        expectedD1Statements: 2, expectedD1PerQueryRows, expectedD1RowsReturned: 1 + expectedD1PerQueryRows[1],
      },
    };
  };
  const invalidPath = "/api/admin-read/ops/health/checks/unknown_bench_check";
  return {
    id: NOTIFICATION_FAILED_VOLUME_SCENARIO_ID,
    title: "GET " + NOTIFICATION_FAILED_VOLUME_ROUTE + " (19/500 failed notifications)",
    runtimeClass: "S2",
    // Combined recorder preflight only; not a measured kind or inventory entry.
    diagnosticControls: { zero: () => makeValid(0, "zero") },
    kinds: {
      normal: () => makeValid(19, "normal"),
      limit: () => makeValid(500, "limit"),
      invalid: () => ({
        method: "GET", path: invalidPath, headers: { cookie: ADMIN_COOKIE }, expect: [404],
        expectNotificationFailedVolume: { kind: "invalid", expectedD1Statements: 1, expectedD1PerQueryRows: [1] },
        fixtureReceipt: {
          fixtureId: NOTIFICATION_FAILED_VOLUME_FIXTURE_ID, route: invalidPath, kind: "invalid",
          failedNotifications: 0, nonfailedNotifications: 0, expectedStatus: 404,
          expectedD1Statements: 1, expectedD1PerQueryRows: [1], expectedD1RowsReturned: 1,
        },
      }),
    },
  };
}

export const RESERVATION_GROUP_USER_MIX_SCENARIO_ID = "MIG-0626-U06-RESERVATION-GROUP-USER-MIX";
const RESERVATION_GROUP_USER_MIX_FIXTURE_ID = "MIG-0626-U06-MIXED-RESERVATION-GROUPS-V1";
const RESERVATION_GROUP_USER_MIX_ROUTE = "/api/admin-read/ops/health/checks/reservation_group_user_mix";
const RESERVATION_GROUP_USER_MIX_PREFIX = "bench-u06-mixed-group-";

export function buildAdminReservationGroupUserMixScenario() {
  const makeValid = (count, kind) => {
    const prefix = RESERVATION_GROUP_USER_MIX_PREFIX;
    const samples = Array.from({ length: Math.min(count, 5) }, (_, i) =>
      prefix + String(i + 1).padStart(4, "0"));
    const expectedD1PerQueryRows = [1, Math.max(1, Math.min(count, 5))];
    return {
      method: "GET", path: RESERVATION_GROUP_USER_MIX_ROUTE,
      headers: { cookie: ADMIN_COOKIE },
      // Only replace this scenario's deterministic rows. Both owner IDs and
      // the event/X references are part of the shared benchmark seed.
      setup: [
        { sql: "DELETE FROM slots WHERE id LIKE ?", params: [prefix + "%"] },
        ...(count > 0 ? [numberedRows(count,
          "INSERT INTO slots (id,event_id,status,reservation_group_id,reserved_by_user_id,x_user_id,updated_at) " +
          "SELECT ? || printf('%04d', n) || '-a', 'bench-evt', 'reserved', ? || printf('%04d', n), 'bench-admin', 'bench-x', 1000 + n FROM seq " +
          "UNION ALL " +
          "SELECT ? || printf('%04d', n) || '-b', 'bench-evt', 'reserved', ? || printf('%04d', n), 'bench-target', 'bench-x', 1000 + n FROM seq",
          [prefix, prefix, prefix, prefix])] : []),
      ],
      expect: [200],
      expectReservationGroupUserMix: {
        kind: "valid", count, samples, expectedD1Statements: 2, expectedD1PerQueryRows,
      },
      fixtureReceipt: {
        fixtureId: RESERVATION_GROUP_USER_MIX_FIXTURE_ID, route: RESERVATION_GROUP_USER_MIX_ROUTE, kind,
        mixedGroups: count, slotsPerGroup: 2, expectedStatus: 200, expectedMixedGroupCount: count,
        expectedD1Statements: 2, expectedD1PerQueryRows,
        expectedD1RowsReturned: 1 + expectedD1PerQueryRows[1],
      },
    };
  };
  const invalidPath = "/api/admin-read/ops/health/checks/unknown_bench_check";
  return {
    id: RESERVATION_GROUP_USER_MIX_SCENARIO_ID,
    title: "GET " + RESERVATION_GROUP_USER_MIX_ROUTE + " (19/500 mixed reservation groups)",
    runtimeClass: "S2",
    // Combined recorder preflight only; not a measured kind or inventory entry.
    diagnosticControls: { zero: () => makeValid(0, "zero") },
    kinds: {
      normal: () => makeValid(19, "normal"),
      limit: () => makeValid(500, "limit"),
      invalid: () => ({
        method: "GET", path: invalidPath, headers: { cookie: ADMIN_COOKIE }, expect: [404],
        expectReservationGroupUserMix: {
          kind: "invalid", expectedD1Statements: 1, expectedD1PerQueryRows: [1],
        },
        fixtureReceipt: {
          fixtureId: RESERVATION_GROUP_USER_MIX_FIXTURE_ID, route: invalidPath, kind: "invalid",
          mixedGroups: 0, slotsPerGroup: 0, expectedStatus: 404,
          expectedD1Statements: 1, expectedD1PerQueryRows: [1], expectedD1RowsReturned: 1,
        },
      }),
    },
  };
}

const BENCH_IP = (kind, i) => `${{ normal: "10.20", limit: "10.21", invalid: "10.22" }[kind]}.${(i >> 8) & 255}.${i & 255}`;
const BIG_Q = `?limit=100&page=1000&q=${"a".repeat(100)}`;

const RELEASE_KEY = "events/bench-evt/release.v1.json";
const releaseArtifact = (videos, members) => json({
  schema_version: 1, generated_at: 1_700_000_000,
  event: { id: "bench-evt", title: "bench event", visibility_status: "public" },
  videos: Array.from({ length: videos }, (_, v) => ({
    id: `rv-${v}`, title: `Video ${v}`, youtube_video_id: `yt${v}`, visibility_status: "public", collaboration_type: "individual",
    creator_display_name: "Bench", scheduled_time: 1_700_000_000 + v,
    members: Array.from({ length: members }, (_, m) => ({ name: `Member ${m}`, x_user_id: `mx${m}`, role: "edit", comment: "c", order_index: m })),
  })),
  total: videos,
});
const MANIFEST_KEY = "visibility/blocked-entities.v1.json";
const emptyManifest = json({ schema_version: 1, revision: 1, generated_at: 1_700_000_000, entities: [] });
const staffArtifact = (n) => json({
  generated_at: 1_700_000_000,
  event: { id: "bench-evt", title: "bench event", visibility_status: "public" },
  public_staff: Array.from({ length: n }, (_, k) => ({ display_name: `Staff ${k}`, public_role_label: "staff", x_user_id: `Staff_${k}`, x_name: `Staff ${k}`, icon_url: "/icon.jpg", has_public_profile: true, permission_preset: "owner" })),
});
const recentArtifact = (n) => json({
  generated_at: 1_700_000_000, total: n,
  items: Array.from({ length: n }, (_, k) => ({ id: `rv${k}`, title: `Video ${k}`, youtube_video_id: `yt${k}`, display_name: "Bench", icon_url: "https://img.invalid/1.png", scheduled_time: 1_700_000_000 + k, status: "public" })),
});
const videoOverlayArtifact = json({
  version: 1, generated_at: 1000,
  video: { id: "bench-vid", title: "Bench video", visibility_status: "public", scheduled_time: 2000, primary_event_id: "bench-evt" },
  public_events: [], public_chapters: [],
});
const prep = (normal, limit, invalid = normal) => ({ normal: { r2Objects: normal }, limit: { r2Objects: limit }, invalid: { r2Objects: invalid } });

// Explicit diagnostic variant, not another mounted method or part of the default
// 163-scenario inventory. Positive fence/race behavior requires the attested
// #719/#723 runtime candidate; this harness branch does not supply those fixes.
function buildEventPlaylistScenario() {
  const videoId = "bench-playlist-video", eventId = "bench-playlist-event";
  const blockedId = "bp-v1";
  const detail = json({
    version: 1, generated_at: 1000,
    video: { id: videoId, title: "Bench playlist video", visibility_status: "public", scheduled_time: 2000, primary_event_id: eventId },
    public_events: [{ id: eventId, title: "Bench playlist", visibility_status: "public" }],
    public_chapters: [],
  });
  const manifest = json({ schema_version: 1, revision: 1, generated_at: 1_700_000_000,
    entities: [{ entity_type: "video", entity_id: blockedId, fence_token: "bench-playlist-fence", blocked_at: 1_700_000_000 }],
  });
  const items = (count) => Array.from({ length: count }, (_, i) => ({
    id: i === 0 ? videoId : `bp-v${i}`, title: "V", display_name: "B", youtube_video_id: `yt${i}`, scheduled_time: null,
  }));
  const counts = { normal: 3, limit: 500, invalid: 501 };
  const prepareKind = {}, kinds = {};
  for (const [kind, count] of Object.entries(counts)) {
    const rows = items(count);
    prepareKind[kind] = { r2Objects: {
      [MANIFEST_KEY]: manifest,
      [`videos/${videoId}.json`]: detail,
      [`events/${eventId}/playlist.v1.json`]: json({
        schema_version: 1, generated_at: 1_700_000_000, event_id: eventId, complete: true, items: rows,
      }),
    } };
    kinds[kind] = (i) => ({
      method: "GET", path: `/api/videos/${videoId}/viewer-overlay?playlist=${eventId}`,
      headers: { "cf-connecting-ip": BENCH_IP(kind, i), cookie: ADMIN_COOKIE },
      visibilityGuardMode: "enforce", expect: [200],
      expectPlaylist: {
        label: kind === "invalid" ? "再生リスト" : "Bench playlist 上映順",
        ids: kind === "invalid" ? [] : rows.filter((row) => row.id !== blockedId).map((row) => row.id),
      },
      setup: [
        { sql: "INSERT OR REPLACE INTO events (id, title, event_type, visibility_status, start_time, end_time, created_at, updated_at, public_api_enabled) VALUES (?, 'Bench playlist', 'event', 'public', 1000, 2000, 10, 20, 0)", params: [eventId] },
        { sql: "INSERT OR REPLACE INTO videos (id, submitted_by_user_id, creator_display_name, title, visibility_status, updated_at, primary_event_id) VALUES (?, 'bench-admin', 'B', 'V', 'public', 1000, ?)", params: [videoId, eventId] },
      ],
    });
  }
  return { id: "RH-031-PLAYLIST", title: "GET video viewer-overlay with enforced event playlist (opt-in candidate diagnostic)", runtimeClass: "S2", prepareKind, kinds };
}

/** Bench-only transport; an explicit mode is never installed in shared env. */
export function benchmarkRequestHeaders(spec) {
  const headers = new Headers(spec.headers ?? {});
  if (headers.has("x-bench-visibility-guard-mode")) throw new Error("bench visibility guard header is reserved; use visibilityGuardMode");
  if (Object.hasOwn(spec, "visibilityGuardMode")) {
    if (!["off", "observe", "enforce"].includes(spec.visibilityGuardMode)) throw new Error("bench invalid visibility guard mode");
    headers.set("x-bench-visibility-guard-mode", spec.visibilityGuardMode);
  }
  return headers;
}

export function benchmarkRequestEnv(env, headers) {
  const mode = headers.get("x-bench-visibility-guard-mode");
  if (mode === null) return env;
  if (!["off", "observe", "enforce"].includes(mode)) throw new Error("bench invalid visibility guard mode");
  return { ...env, PUBLIC_VISIBILITY_GUARD_MODE: mode };
}

/** Host-side assertion after timing/profiling stops; no response bytes enter a transcript. */
export function playlistResponseMismatch(spec, body) {
  if (spec.expectPlaylist == null) return false;
  const bytes = Buffer.from(body);
  if (bytes.byteLength > 64 * 1024) return true;
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    const expected = spec.expectPlaylist;
    return value.loggedIn !== true || value.authUnavailable !== false
      || value.playlistLabel !== expected.label || !Array.isArray(value.playlistItems)
      || value.playlistItems.length !== expected.ids.length
      || value.playlistItems.some((item, i) => item?.id !== expected.ids[i]);
  } catch { return true; }
}

// Local-only fixture. Reset the template table on every authenticated sample;
// otherwise a prior SA-035 write or earlier limit sample can pollute normal.
// No fixture generation or validation is included in the workerd profile.
const BENCH_TEMPLATE_ID = "bench-ar-template-001";
function benchTemplateFixture(kind, selected) {
  const limit = kind === "limit";
  const count = limit ? 100 : 1;
  const name = limit ? "\u3042".repeat(120) : "Bench template";
  const description = limit ? "\u3042".repeat(500) : "Short description";
  const prefix = '{"v":"', suffix = '"}';
  const raw = limit ? prefix + ('\\' + '"').repeat((65536 - Buffer.byteLength(prefix + suffix)) / 2) + suffix : '{"v":1}';
  const templates = Array.from({ length: count }, (_, i) => ({
    id: "bench-ar-template-" + String(i + 1).padStart(3, "0"),
    name, description, source_event_id: "bench-evt", updated_at: 4102444800 - i - 1,
  }));
  const expected = { guardOk: true, templates, ...(selected ? {
    userId: "bench-admin", templateId: BENCH_TEMPLATE_ID, templateName: name,
    templateSettingsJson: raw, formInitial: "deferred",
  } : {}) };
  return { expected, setup: [
    { sql: "DELETE FROM event_templates", params: [] },
    { sql: "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < ?)\n" +
      "INSERT INTO event_templates (id,name,description,source_event_id,settings_json,created_by_user_id,created_at,updated_at)\n" +
      "SELECT printf('bench-ar-template-%03d',n), ?, ?, 'bench-evt', CASE WHEN n=1 THEN ? ELSE '{\"v\":1}' END,\n" +
      "'bench-admin',1700000000,4102444800-n FROM seq", params: [limit ? count + 1 : count, name, description, raw] },
  ] };
}

/** Host-side check of exact DTO wire bytes and actual read evidence, not an
 * exception to the S2 total-byte budget. A real maximal valid result can
 * exceed 64KiB; never turn a truncated or denied list into a CPU PASS. */
export function templateResponseMismatch(spec, body, headers, d1, rows) {
  const expected = spec.expectTemplates;
  if (expected == null) return false;
  if (headers.get("cache-control") !== "private, no-store" || !/^application\/json(?:;|$)/i.test(headers.get("content-type") ?? "") ||
      d1 !== 3 || rows?.length !== 3 || rows[0] !== 1 || rows[1] !== 1 || rows[2] !== expected.templates.length) return true;
  return !Buffer.from(body).equals(Buffer.from(JSON.stringify(expected)));
}

// The quiet baseline must exercise the actual no-op route, not merely
// return HTTP 200. Check its exact bytes and absence of D1 execution.
export function noopResponseMismatch(spec, body, d1, rows) {
  if (spec.expectNoop !== true) return false;
  const bytes = new Uint8Array(body);
  return bytes.length !== 2 || bytes[0] !== 111 || bytes[1] !== 107 ||
    d1 !== 0 || !Array.isArray(rows) || rows.length !== 0;
}
// S4's harness endpoint always returns HTTP 200, including unavailable and
// anonymous sessions. Validate the actual state and one D1 lookup after timing.
export function sessionResponseMismatch(spec, body, d1, rows) {
  const expected = spec.expectSessionState;
  if (expected == null) return false;
  const count = expected === "user" ? 1 : expected === "none" ? 0 : null;
  return count === null || d1 !== 1 || !Array.isArray(rows) || rows.length !== 1 || rows[0] !== count
    || !Buffer.from(body).equals(Buffer.from(JSON.stringify({ state: expected })));
}
// Workerd's HTTP evidence is a separate wire receipt. Number() and the
// generic vector parser accept alternate encodings; S4 needs the exact
// counting-wrapper values, including its aggregate returned-row header.
export function sessionTransportReceiptMismatch(spec, headers) {
  const expected = spec.expectSessionState;
  if (expected == null) return false;
  const count = expected === "user" ? "1" : expected === "none" ? "0" : null;
  return count === null || headers.get("x-bench-d1") !== "1"
    || headers.get("x-bench-query-rows") !== count
    || headers.get("x-bench-returned-rows") !== count;
}
// Host-side after profiling; a nominal 200 is not identity/cookie evidence.
export function authJsSessionResponseMismatch(spec, body, headers, d1, rows) {
  const expected = spec.expectAuthJsSession;
  if (expected == null) return false;
  try {
    const banned = expected.state === "banned";
    const user = expected.state === "user" || banned;
    const anonymous = expected.state === "anonymous";
    if (!user && !anonymous && expected.state !== "none") return true;
    if (anonymous ? expected.token !== null : typeof expected.token !== "string" || !expected.token) return true;
    const expectedRows = anonymous ? [] : [user ? 1 : 0];
    if (d1 !== expectedRows.length || !Array.isArray(rows) ||
        rows.length !== expectedRows.length || !expectedRows.every((value, i) =>
          Object.hasOwn(rows, i) && rows[i] === value)) return true;
    // Content-Type is a singleton receipt. Validate the whole field, not
    // just the prefix before a parameter (Headers joins repeated fields).
    // A quoted parameter may contain commas or semicolons legitimately.
    const contentType = headers.get("content-type") ?? "";
    const jsonMediaType = /^[ \t]*application\/json(?:[ \t]*;[ \t]*[!#$%&'*+.^_`|~0-9a-z-]+[ \t]*=[ \t]*(?:[!#$%&'*+.^_`|~0-9a-z-]+|"(?:[\t\x20-\x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"))*[ \t]*$/i;
    if (!jsonMediaType.test(contentType)) return true;
    const parsed = JSON.parse(Buffer.from(body).toString("utf8"));
    if (user) {
      if (parsed?.user?.id !== (banned ? "bench-authjs-banned" : "bench-admin") ||
          parsed.user.role !== (banned ? "user" : "admin") ||
          parsed.user.is_banned !== (banned ? 1 : 0) ||
          parsed.user.active_x_user_id !== (banned ? null : "bench-x") ||
          typeof parsed.expires !== "string" || !Number.isFinite(Date.parse(parsed.expires))) return true;
    } else if (parsed !== null) return true;
    const cache = headers.get("cache-control") ?? "";
    if (!/(?:^|,)\s*private\s*(?:,|$)/i.test(cache) || !/(?:^|,)\s*no-store\s*(?:,|$)/i.test(cache)) return true;
    const name = "__Secure-authjs.session-token";
    const family = headers.getSetCookie().filter(line => line.split(";", 1)[0].split("=", 1)[0].trim().startsWith(name));
    if (anonymous) return family.length !== 0;
    if (family.length !== 1) return true;
    const [pair, ...parts] = family[0].split(";").map(part => part.trim());
    if (pair !== name + "=" + (user ? expected.token : "")) return true;
    const attrs = new Map();
    for (const part of parts) {
      const [key, ...values] = part.split("=");
      const lower = key.toLowerCase();
      if (attrs.has(lower)) return true;
      attrs.set(lower, values.length ? values.join("=") : true);
    }
    if (attrs.size !== 5 || attrs.get("path") !== "/" || attrs.get("httponly") !== true ||
        attrs.get("secure") !== true || String(attrs.get("samesite")).toLowerCase() !== "lax") return true;
    return user ? !(typeof attrs.get("expires") === "string" && Number.isFinite(Date.parse(attrs.get("expires"))))
      : attrs.get("max-age") !== "0";
  } catch { return true; }
}
export function authJsSessionTransportReceiptMismatch(spec, headers) {
  if (spec.expectAuthJsSession == null) return false;
  const state = spec.expectAuthJsSession.state;
  if (state === "anonymous") return headers.get("x-bench-d1") !== "0" ||
    headers.get("x-bench-query-rows") !== "" || headers.get("x-bench-returned-rows") !== "0";
  return sessionTransportReceiptMismatch({ expectSessionState: state === "banned" ? "user" : state }, headers);
}
export function likeCountDriftResponseMismatch(spec, body, headers, d1, rows) {
  const expected = spec.expectLikeCountDrift;
  if (expected == null) return false;
  try {
    const bytes = Buffer.from(body);
    const mediaType = (headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    if (bytes.byteLength > 64 * 1024 ||
        d1 !== expected.expectedD1Statements ||
        !Array.isArray(rows) ||
        JSON.stringify(rows) !== JSON.stringify(expected.expectedD1PerQueryRows) ||
        mediaType !== "application/json") return true;
    if (headers.get("cache-control") !== "private, no-store") return true;
    if (expected.kind === "invalid") {
      return !bytes.equals(Buffer.from("{\"error\":\"not_found\"}"));
    }
    if (expected.kind !== "valid" || !Number.isSafeInteger(expected.driftCount) ||
        !Array.isArray(expected.samples) || expected.samples.length !== Math.min(expected.driftCount, 5)) return true;
    const result = {
      id: "like_count_drift",
      label: LIKE_COUNT_DRIFT_LABEL,
      status: expected.driftCount === 0 ? "ok" : "warn",
      count: expected.driftCount,
      samples: expected.samples,
    };
    if (expected.driftCount > 0) result.note = LIKE_COUNT_DRIFT_NOTE;
    const expectedBody = { status: "all", results: [result], error: null };
    return !bytes.equals(Buffer.from(JSON.stringify(expectedBody)));
  } catch {
    return true;
  }
}

export function notificationFailedVolumeResponseMismatch(spec, body, headers, d1, rows) {
  const expected = spec.expectNotificationFailedVolume;
  if (expected == null) return false;
  try {
    const bytes = Buffer.from(body);
    const mediaType = (headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    if (bytes.byteLength > 64 * 1024 || d1 !== expected.expectedD1Statements ||
        !Array.isArray(rows) || JSON.stringify(rows) !== JSON.stringify(expected.expectedD1PerQueryRows) ||
        mediaType !== "application/json" || headers.get("cache-control") !== "private, no-store") return true;
    if (expected.kind === "invalid") return !bytes.equals(Buffer.from('{"error":"not_found"}'));
    if (expected.kind !== "valid" || !Number.isSafeInteger(expected.count) || expected.count < 0 ||
        !Array.isArray(expected.samples) || expected.samples.length !== Math.min(expected.count, 5)) return true;
    const result = {
      id: "notification_failed_volume",
      label: "notification_outbox failed 件数",
      status: expected.count >= 20 ? "warn" : expected.count > 0 ? "info" : "ok",
      count: expected.count,
      samples: expected.samples,
    };
    if (expected.count > 0) result.note = NOTIFICATION_FAILED_VOLUME_NOTE;
    return !bytes.equals(Buffer.from(JSON.stringify({ status: "all", results: [result], error: null })));
  } catch { return true; }
}

export function reservationGroupUserMixResponseMismatch(spec, body, headers, d1, rows) {
  const expected = spec.expectReservationGroupUserMix;
  if (expected == null) return false;
  try {
    const bytes = Buffer.from(body);
    const mediaType = (headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    if (bytes.byteLength > 64 * 1024 || d1 !== expected.expectedD1Statements ||
        !Array.isArray(rows) || JSON.stringify(rows) !== JSON.stringify(expected.expectedD1PerQueryRows) ||
        mediaType !== "application/json" || headers.get("cache-control") !== "private, no-store") return true;
    if (expected.kind === "invalid") return !bytes.equals(Buffer.from('{"error":"not_found"}'));
    if (expected.kind !== "valid" || !Number.isSafeInteger(expected.count) || expected.count < 0 ||
        !Array.isArray(expected.samples) || expected.samples.length !== Math.min(expected.count, 5)) return true;
    const result = {
      id: "reservation_group_user_mix",
      label: "reservation_group_id 内に別ユーザー混在",
      status: expected.count === 0 ? "ok" : "warn",
      count: expected.count,
      samples: expected.samples,
    };
    return !bytes.equals(Buffer.from(JSON.stringify({ status: "all", results: [result], error: null })));
  } catch { return true; }
}

// Combined-source recorder diagnostic only. Compare the HTTP contract
// independently of the D1 shape, which intentionally differs on CURRENT.
// Never substitute this result for the full response/receipt mismatch in
// measured or replayed requests.
export function healthDiagnosticBodyContractMismatch(spec, body, headers) {
  const candidates = [
    [spec.expectLikeCountDrift, likeCountDriftResponseMismatch],
    [spec.expectNotificationFailedVolume, notificationFailedVolumeResponseMismatch],
    [spec.expectReservationGroupUserMix, reservationGroupUserMixResponseMismatch],
  ].filter(([expected]) => expected != null);
  if (candidates.length !== 1) return true;
  const [expected, mismatch] = candidates[0];
  return mismatch(spec, body, headers, expected.expectedD1Statements, expected.expectedD1PerQueryRows);
}

function hasResponseExpectation(spec) {
  return spec.expectNoop === true || spec.expectPlaylist != null || spec.expectTemplates != null || spec.expectSessionState != null || spec.expectAuthJsSession != null || spec.expectLikeCountDrift != null || spec.expectNotificationFailedVolume != null || spec.expectReservationGroupUserMix != null;
}
function benchmarkResponseMismatch(spec, body, headers, d1, rows) {
  return noopResponseMismatch(spec, body, d1, rows) || playlistResponseMismatch(spec, body) || templateResponseMismatch(spec, body, headers, d1, rows) || sessionResponseMismatch(spec, body, d1, rows) || authJsSessionResponseMismatch(spec, body, headers, d1, rows) || likeCountDriftResponseMismatch(spec, body, headers, d1, rows) || notificationFailedVolumeResponseMismatch(spec, body, headers, d1, rows) || reservationGroupUserMixResponseMismatch(spec, body, headers, d1, rows);
}

const tplRow = (id) => ({ sql: `INSERT INTO event_templates (id, name, settings_json, created_by_user_id, created_at, updated_at) VALUES (?, 'bench tpl', '{}', 'bench-admin', 10, 10)`, params: [id] });
const chapterRow = (id) => ({ sql: `INSERT INTO video_chapters (id, video_id, chapter_time, chapter_label, visibility, created_at, updated_at) VALUES (?, 'bench-vid', 7, 'bench', 'public', 10, 10)`, params: [id] });

// MIG-0639 / SA-045..048: deterministic local-only notification rows.
// Each request gets its own outbox ID so retry/cancel/force writes cannot consume a later sample.
const benchNotificationId = (i, tag) => `bench-notif-${tag}-${i}`;
const notificationRow = (id, status = "failed") => ({
  sql: "INSERT OR REPLACE INTO notification_outbox (id,recipient_user_id,type,payload_json,delivery_route,status,attempt_count,created_at) VALUES (?, 'bench-admin', 'video_approved', '{\"content\":\"bench\"}', 'dm', ?, 5, 100)",
  params: [id, status],
});
const notificationParams = (kind, i, tag) => ({ id: benchNotificationId(i, tag) });
const notificationSetup = (status) => (kind, i, tag) => [notificationRow(benchNotificationId(i, tag), status)];

// MIG-0639 / SA-049,051..055: local drafts/published terms, isolated across samples.
let termsPublishSeq = 900;
const benchTermsId = (i, tag) => `bench-terms-${tag}-${i}`;
const termsParams = (kind, i, tag) => ({ id: benchTermsId(i, tag) });
const termsRow = (id, status, severity = "major") => ({
  sql: "INSERT OR REPLACE INTO terms_versions (id,version_label,body_markdown,status,severity,published_at,created_by_user_id,created_at,updated_at) VALUES (?, 'bench-v1', 'bench body', ?, ?, ?, 'bench-admin', 100, 100)",
  params: [id, status, severity, status === "published" ? ++termsPublishSeq : null],
});
const termsSetup = (status, severity = "major", { keepSinglePublished = false } = {}) => (kind, i, tag) => [
  ...(keepSinglePublished ? [{
    sql: "UPDATE terms_versions SET status = 'archived' WHERE id LIKE 'bench-terms-%' AND status = 'published' AND id != COALESCE((SELECT id FROM terms_versions WHERE id LIKE 'bench-terms-%' AND status = 'published' ORDER BY published_at DESC, rowid DESC LIMIT 1), '')",
    params: [],
  }] : []),
  termsRow(benchTermsId(i, tag), status, severity),
  ...(status === "published" ? [{ sql: `UPDATE "user" SET accepted_terms_version_id = ? WHERE id = 'bench-admin'`, params: [benchTermsId(i, tag)] }] : []),
];

// MIG-0639 / SA-099..100: owned X-ID request rows on local D1 only.
const benchXRequestId = (i, tag) => `bench-xreq-${tag}-${i}`;
const clearPendingXRequests = {
  sql: "DELETE FROM x_identity_requests WHERE requested_by_auth_user_id = 'bench-admin' AND status = 'pending'",
  params: [],
};
const xMergeParentRow = (i, tag) => [
  clearPendingXRequests,
  { sql: "INSERT OR IGNORE INTO x_users (id,x_name,approval_status) VALUES ('bench-x-source','Bench Source','approved')", params: [] },
  {
  sql: "INSERT OR REPLACE INTO x_identity_requests (id,request_type,requested_by_auth_user_id,requested_x_id,source_x_user_id,target_x_user_id,restore_snapshot_json,revert_deadline_at,status,requested_at,updated_at) VALUES (?, 'merge', 'bench-admin', NULL, 'bench-x-source', 'bench-x', '{\"v\":1}', 4102444800, 'done', 50, 60)",
  params: [benchXRequestId(i, tag)],
  },
];
const xRequestRow = (i, tag) => ({
  sql: "INSERT OR REPLACE INTO x_identity_requests (id, request_type, requested_by_auth_user_id, requested_x_id, status, requested_at, updated_at) VALUES (?, 'new_link', 'bench-admin', ?, 'pending', 10, 10)",
  params: [benchXRequestId(i, tag), `bench-new-${tag}-${i}`],
});


// MIG-0639 SA-092..097: bounded real-handler X ID merge lifecycle fixtures.
// IDs are isolated per scenario/sample; limit IDs exercise the 20-character X-ID edge.
// Distinguish approve/reject from their revert counterparts, even when
// different scenario tags have the same sanitized six-character suffix.
// A terminal separator also prevents limit-ID padding from swallowing a
// base36 sample digit equal to the source/target padding character.
const BENCH_X_MERGE_ACTION_CODES = {
  create: "cr", approve: "ap", reject: "re", "reject-revert": "rr",
  execute: "ex", "approve-revert": "ar",
};
const benchXMergeSuffix = (kind, i, tag, action) => {
  const operation = action.replace(/-parent$/, "");
  if (!Object.hasOwn(BENCH_X_MERGE_ACTION_CODES, operation)) {
    throw new Error("unknown benchmark X merge operation");
  }
  return `${kind === "limit" ? "l" : "n"}${BENCH_X_MERGE_ACTION_CODES[operation]}${String(tag).replace(/[^a-z0-9]/gi, "").toLowerCase().slice(-6)}_${Number(i).toString(36)}_`;
};
const benchXMergeIdentityIds = (kind, i, tag, action) => {
  const suffix = benchXMergeSuffix(kind, i, tag, action);
  const make = (prefix) => {
    const raw = prefix + suffix;
    if (raw.length > 20) throw new Error("benchmark X merge identity exceeds 20 characters");
    return kind === "limit" ? raw.padEnd(20, prefix) : raw;
  };
  return { source: make("s"), target: make("t") };
};
const benchXMergeRequestId = (kind, i, tag, action) =>
  `bxm-${action}-${benchXMergeSuffix(kind, i, tag, action)}`;
const benchXMergeRevertId = (kind, i, tag, action) =>
  `bxr-${action}-${benchXMergeSuffix(kind, i, tag, action)}`;
const benchXMergeIdentityRows = (source, target, sourceStatus = "approved") => [
  {
    sql: "INSERT INTO x_users (id,x_name,approval_status) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET x_name=excluded.x_name,approval_status=excluded.approval_status",
    params: [source, "Benchmark " + source, sourceStatus],
  },
  {
    sql: "INSERT INTO x_users (id,x_name,approval_status) VALUES (?, ?, 'approved') ON CONFLICT(id) DO UPDATE SET x_name=excluded.x_name,approval_status=excluded.approval_status",
    params: [target, "Benchmark " + target],
  },
];
const benchXMergeRequestRow = (id, requestType, source, target, {
  status = "pending", parentId = null, snapshot = null, deadline = null, updatedAt = 60,
} = {}) => ({
  // Re-preparing the same revert fixture must not delete its parent row:
  // ON DELETE SET NULL would violate the child's required parent shape.
  // Reset the omitted decision/bind fields to their INSERT defaults, too.
  sql: `INSERT INTO x_identity_requests (id,request_type,requested_by_auth_user_id,requested_x_id,source_x_user_id,target_x_user_id,parent_request_id,restore_snapshot_json,revert_deadline_at,status,requested_at,updated_at) VALUES (?,?,'bench-admin',NULL,?,?,?,?,?,?,50,?)
    ON CONFLICT(id) DO UPDATE SET
      request_type=excluded.request_type,
      requested_by_auth_user_id=excluded.requested_by_auth_user_id,
      requested_x_id=excluded.requested_x_id,
      source_x_user_id=excluded.source_x_user_id,
      target_x_user_id=excluded.target_x_user_id,
      parent_request_id=excluded.parent_request_id,
      restore_snapshot_json=excluded.restore_snapshot_json,
      revert_deadline_at=excluded.revert_deadline_at,
      status=excluded.status,
      requested_at=excluded.requested_at,
      updated_at=excluded.updated_at,
      decision_reason=excluded.decision_reason,
      decided_by_auth_user_id=excluded.decided_by_auth_user_id,
      decided_at=excluded.decided_at,
      slot_bind_status=excluded.slot_bind_status,
      slot_bind_attempt_count=excluded.slot_bind_attempt_count,
      slot_bind_updated_at=excluded.slot_bind_updated_at`,
  params: [id, requestType, source, target, parentId, snapshot, deadline, status, updatedAt],
});
const benchXMergeSnapshot = (source, target) => JSON.stringify({
  version: 2,
  source_x_user_id: source,
  target_x_user_id: target,
  captured_at: 50,
  source_x_user: { id: source, approval_status: "approved" },
  target_x_user: { id: target, approval_status: "approved" },
  active_users: [],
  account_links: [],
  videos: [],
  video_chapters: [],
  video_event_links: [],
  video_members: [],
  slots: [],
  slot_reservation_groups: [],
  video_moderation_cases: [],
  video_interactions: [],
  event_staff: [],
  aliases: [],
});
const benchXMergeCreateSetup = (kind, i, tag) => {
  const ids = benchXMergeIdentityIds(kind, i, tag, "create");
  return [
    ...benchXMergeIdentityRows(ids.source, ids.target),
    {
      sql: "INSERT OR REPLACE INTO x_user_account_links (x_user_id, auth_user_id, link_role) VALUES (?, ?, 'owner')",
      params: [ids.source, "bench-admin"],
    },
    {
      sql: 'UPDATE "user" SET active_x_user_id = ? WHERE id = ?',
      params: [`@${ids.source}`, "bench-admin"],
    },
  ];
};
const benchXMergeSetup = (action, status) => (kind, i, tag) => {
  const ids = benchXMergeIdentityIds(kind, i, tag, action);
  return [
    ...benchXMergeIdentityRows(ids.source, ids.target),
    benchXMergeRequestRow(
      benchXMergeRequestId(kind, i, tag, action),
      "merge",
      ids.source,
      ids.target,
      { status },
    ),
  ];
};
const benchXMergeParams = (action) => (kind, i, tag) => ({
  id: benchXMergeRequestId(kind, i, tag, action),
});
const benchXMergeRevertSetup = (action) => (kind, i, tag) => {
  const ids = benchXMergeIdentityIds(kind, i, tag, action);
  const parentId = benchXMergeRequestId(kind, i, tag, action + "-parent");
  const childId = benchXMergeRevertId(kind, i, tag, action);
  return [
    ...benchXMergeIdentityRows(ids.source, ids.target, "rejected"),
    { sql: "INSERT OR REPLACE INTO x_user_aliases (x_user_id,alias_x_id) VALUES (?,?)", params: [ids.target, ids.source] },
    benchXMergeRequestRow(parentId, "merge", ids.source, ids.target, {
      status: "done",
      snapshot: benchXMergeSnapshot(ids.source, ids.target),
      deadline: 4102444800,
      updatedAt: 60,
    }),
    benchXMergeRequestRow(childId, "revert_merge", null, null, {
      status: "pending",
      parentId,
      deadline: 4102444800,
      updatedAt: 60,
    }),
  ];
};
const benchXMergeRevertParams = (action) => (kind, i, tag) => ({
  id: benchXMergeRevertId(kind, i, tag, action),
});


/** MIG-0639: live MIG-0654 staff and MIG-0643 operational write fixtures.
 * Reset the affected local rows for every repetition so 50+ samples exercise
 * the same mutation rather than drifting into a duplicate/no-op case.
 */
const benchStaff = (id, x, preset = "public_staff") => ({
  sql: "INSERT OR REPLACE INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,is_public,created_at,updated_at) VALUES (?,'bench-evt',?,'Benchmark staff',?,0,100,100)",
  params: [id,x,preset],
});
const benchStaffX = (id) => ({
  sql: "INSERT OR IGNORE INTO x_users (id,x_name,approval_status) VALUES (?, 'Benchmark staff', 'approved')",
  params: [id],
});
const benchStaffSetup = (kind, i, tag, action) => {
  const x = "bst_" + action;
  const staffId = "bench-" + action;
  return [
    benchStaffX(x),
    // The canonical bulk mutation invariant requires at least one operable owner.
    // Seed a distinct, approved and linked owner; the CSV subject is NOT the actor.
    ...(action === "csv" ? [
      benchStaffX("bst_csv_owner"),
      { sql:"INSERT OR IGNORE INTO x_user_account_links (x_user_id,auth_user_id,link_role) VALUES ('bst_csv_owner','bench-admin','owner')",params:[] },
      benchStaff("bench-csv-owner","bst_csv_owner","owner"),
    ] : []),
    ...(action === "create" || action === "csv" ? [{
      sql: "DELETE FROM event_staff WHERE event_id = 'bench-evt' AND x_user_id = ?", params:[x],
    }] : [benchStaff(staffId,x)]),
  ];
};
const benchTransferSetup = () => [
  benchStaffX("bench_from"),
  benchStaffX("bench_to"),
  { sql:"INSERT OR IGNORE INTO x_user_account_links (x_user_id,auth_user_id,link_role) VALUES ('bench_to','bench-admin','owner')",params:[] },
  { sql:"INSERT OR IGNORE INTO x_user_account_links (x_user_id,auth_user_id,link_role) VALUES ('bench_from','bench-admin','owner')",params:[] },
  benchStaff("bench-from","bench_from","owner"),
  benchStaff("bench-to-staff","bench_to","manager"),
];
const benchQueueId = (i, tag) => "bench-q-" + tag + "-" + i;
const benchFailedQueue = (i, tag) => ({
  sql: "INSERT OR REPLACE INTO static_rebuild_queue (id,target_type,target_id,reason,priority,status,attempt_count,created_at,updated_at) VALUES (?,'event',?,'bench retry','low','failed',1,100,100)",
  params:[benchQueueId(i,tag),"evt-" + tag + "-" + i],
});
const benchQueueSetup = (kind,i,tag) => [benchFailedQueue(i,tag)];
const benchVisibilitySetup = (kind,i,tag) => [{
  sql:"INSERT OR REPLACE INTO public_visibility_fences (entity_type,entity_id,fence_token,state,updated_at) VALUES ('event','bench-evt',?,'blocked',100)",
  params:["bench-fence-" + tag + "-" + i],
}];
const benchYoutubeId = (kind,i,tag) => kind === "limit" ? "v".repeat(128) : "bench-vid";
const benchYoutubeSetup = (kind,i,tag) => [
  ...(kind === "limit" ? [{
    sql:"INSERT OR REPLACE INTO videos (id,submitted_by_user_id,creator_display_name,title,visibility_status,updated_at) VALUES (?,'bench-admin','Bench','Benchmark','public',1000)",
    params:[benchYoutubeId(kind,i,tag)],
  }] : []),
  { sql:"DELETE FROM video_youtube_metadata WHERE video_id = ?",params:[benchYoutubeId(kind,i,tag)] },
];


/** MIG-0639: independent, real-handler input fixtures for SA-025..030 and SA-098/102..105.
 * A private event group avoids unrelated public R2 fencing during the write CPU
 * measurement; its membership is rebuilt before each sample. No live data.
 */
const BENCH_X_CANON = "bench_x";
const groupIdFor = (tag, i) => "g-" + String(tag).toLowerCase().replace(/[^a-z0-9]/g, "").slice(-32) + "-" + i;
const groupReset = () => [
  { sql: "INSERT OR REPLACE INTO event_groups (id,name,slug,group_type,visibility_status,sort_order,created_at,updated_at) VALUES ('bench-group','Bench group','bench-group','series','private',0,10,20)", params: [] },
];
const groupMemberReset = () => [
  ...groupReset(),
  { sql: "INSERT OR REPLACE INTO event_group_events (event_group_id,event_id,relation_type,created_at,updated_at) VALUES ('bench-group','bench-evt','member',10,20)", params: [] },
];
const groupLimitEvents = () => numberedRows(80,
  "INSERT OR REPLACE INTO events (id,title,event_type,visibility_status,start_time,end_time,created_at,updated_at,public_api_enabled) SELECT 'bevg-' || n,'Limit event ' || n,'event','public',1000,2000,10,20,0 FROM seq", []);
const groupAddSetup = (kind) => [...groupReset(), ...(kind === "limit" ? [groupLimitEvents()] : [])];
const xidCanonicalReset = () => [
  { sql: "INSERT OR IGNORE INTO x_users (id,x_name,approval_status,icon_url) VALUES ('bench_x','Benchmark X','approved','/api/media/xicons/bench_x/old.png')", params: [] },
  { sql: "INSERT OR IGNORE INTO x_user_account_links (x_user_id,auth_user_id,link_role) VALUES ('bench_x','bench-admin','owner')", params: [] },
];
const xidActiveReset = () => [...xidCanonicalReset(),
  { sql: "UPDATE \"user\" SET active_x_user_id='bench-x' WHERE id='bench-admin'", params: [] },
];
const xidIconReset = () => [...xidCanonicalReset(),
  { sql: "UPDATE x_users SET icon_url='/api/media/xicons/bench_x/old.png' WHERE id='bench_x'", params: [] },
  { sql: "UPDATE videos SET creator_x_user_id='bench_x', creator_icon_url='/api/media/xicons/bench_x/new.png', created_at=1000, visibility_status='public' WHERE id='bench-vid'", params: [] },
];

export const ROUTE_INVENTORY = [
  // [id, method, path, access, options]
  ["MIG-0661", "GET", "/api/operation-mode/banner", "p"],
  ["RH-027", "OPTIONS", "/api/public/events/:id/staff", "p", { headers: (k) => ({ origin: k === "invalid" ? "https://evil.invalid" : "https://pvsf.jp", "access-control-request-method": "GET" }) }],
  ["RH-028", "GET", "/api/public/events/:id/staff", "p", { prepare: prep({ [MANIFEST_KEY]: emptyManifest, "events/bench-evt/base.v1.json": staffArtifact(1) }, { [MANIFEST_KEY]: emptyManifest, "events/bench-evt/base.v1.json": staffArtifact(100) }) }],
  ["HONO-PERS-01", "POST", "/api/personal/terms/accept", "w"],
  ["HONO-PERS-02", "POST", "/api/personal/onboarding/terms", "w"],
  ["HONO-PERS-03", "POST", "/api/personal/onboarding/complete", "w"],
  ["HONO-PERS-04", "GET", "/api/personal/session", "s"],
  ["HONO-PERS-05", "GET", "/api/personal/dashboard", "s"],
  ["HONO-PERS-06", "GET", "/api/personal/library", "s"],
  ["HONO-PERS-07", "GET", "/api/personal/settings", "s"],
  ["HONO-PERS-08", "GET", "/api/personal/onboarding", "s"],
  ["HONO-PERS-09", "GET", "/api/personal/entry", "s"],
  ["HONO-PERS-10", "GET", "/api/personal/entry/slotted", "s"],
  ["HONO-PERS-11", "GET", "/api/personal/entry/unslotted", "s"],
  ["HONO-PERS-12", "GET", "/api/personal/edit/:id/permissions", "s"],
  ["HONO-PERS-13", "GET", "/api/personal/edit/:id/form-options", "s"],
  ["HONO-PERS-14", "GET", "/api/personal/edit/:id", "s"],
  ["HONO-AR-01", "GET", "/api/admin-read/cost-guard-banner", "a"],
  ["HONO-AR-02", "GET", "/api/admin-read/users/:id/edit", "a"],
  ["HONO-AR-03", "GET", "/api/admin-read/users", "a"],
  ["HONO-AR-04", "GET", "/api/admin-read/users/:id", "a"],
  ["HONO-AR-05", "GET", "/api/admin-read/videos", "a"],
  ["HONO-AR-06", "GET", "/api/admin-read/videos/:id/members", "a"],
  ["HONO-AR-07", "GET", "/api/admin-read/videos/:id", "a"],
  ["HONO-AR-08", "GET", "/api/admin-read/event-groups", "a"],
  ["HONO-AR-09", "GET", "/api/admin-read/event-groups/:id", "a"],
  ["HONO-AR-10", "GET", "/api/admin-read/events/templates", "a", { lq: "", templateRead: "list" }],
  ["HONO-AR-11", "GET", "/api/admin-read/events/new", "a", { nq: "?template=" + BENCH_TEMPLATE_ID, templateRead: "new" }],
  ["HONO-AR-12", "GET", "/api/admin-read/events", "a"],
  ["HONO-AR-13", "GET", "/api/admin-read/moderation", "a"],
  ["HONO-AR-14", "GET", "/api/admin-read/x-link-requests", "a"],
  ["HONO-AR-15", "GET", "/api/admin-read/x-id-merges", "a"],
  ["HONO-AR-16", "GET", "/api/admin-read/announcements", "a"],
  ["HONO-AR-17", "GET", "/api/admin-read/announcements/:id", "a"],
  ["HONO-AR-18", "GET", "/api/admin-read/rules", "a"],
  ["HONO-AR-19", "GET", "/api/admin-read/rules/:id", "a"],
  ["HONO-AR-20", "GET", "/api/admin-read/permissions/simulator", "a"],
  ["HONO-AR-21", "GET", "/api/admin-read/api-endpoints", "a"],
  ["HONO-AR-22", "GET", "/api/admin-read/audit-settings", "a"],
  ["HONO-AR-23", "GET", "/api/admin-read/audit", "a"],
  ["HONO-AR-24", "GET", "/api/admin-read/audit/restore", "a"],
  ["HONO-AR-25", "GET", "/api/admin-read/audit/:id", "a"],
  ["HONO-AR-26", "GET", "/api/admin-read/audit/:id/payload/:field", "a", { nq: "", lq: "?offset=12000" }],
  ["HONO-AR-27", "GET", "/api/admin-read/ops/notifications", "a"],
  ["HONO-AR-28", "GET", "/api/admin-read/ops/health", "a"],
  ["HONO-AR-29", "GET", "/api/admin-read/ops/integrity", "a"],
  ["HONO-AR-30", "GET", "/api/admin-read/ops/static-builds", "a"],
  ["HONO-AR-31", "GET", "/api/admin-read/ops/workers", "a"],
  ["HONO-AR-32", "GET", "/api/admin-read/ops/security", "a"],
  ["HONO-AR-33", "GET", "/api/admin-read/ops/youtube-playlists", "a"],
  ["HONO-AR-34", "GET", "/api/admin-read/ops/youtube-quota", "a"],
  ["HONO-AR-35", "GET", "/api/admin-read/ops/top", "a"],
  ["HONO-AR-36", "GET", "/api/admin-read/ops/cost-guard", "a"],
  ["HONO-AR-37", "GET", "/api/admin-read/ops/youtube-sync", "a"],
  ["HONO-AR-38", "GET", "/api/admin-read/ops/health/checks/:checkId", "a", { params: (k) => ({ checkId: k === "invalid" ? "unknown_bench_check" : "system_settings_single_row" }) }],
  ["HONO-AR-39", "GET", "/api/admin-read/ops/integrity/:checkId", "a", { params: (k) => ({ checkId: k === "invalid" ? "unknown_bench_check" : "videos_primary_event_missing_event" }) }],
  ["HONO-MG-01", "GET", "/api/manage/navigation", "s"],
  // SA-031..034: real staff create/update/delete, CSV, and owner transfer.
  ["SA-034", "POST", "/api/manage/events/:id/owner-transfer", "w", { setup: benchTransferSetup }],
  ["SA-032", "POST", "/api/manage/events/:id/staff/csv", "w", { setup: (k,i,t) => benchStaffSetup(k,i,t,"csv") }],
  ["SA-031-CREATE", "POST", "/api/manage/events/:id/staff", "w", { setup: (k,i,t) => benchStaffSetup(k,i,t,"create") }],
  ["SA-031-UPDATE", "PUT", "/api/manage/events/:id/staff/:staffId", "w", { params: () => ({staffId:"bench-update"}), setup: (k,i,t) => benchStaffSetup(k,i,t,"update") }],
  ["SA-033", "DELETE", "/api/manage/events/:id/staff/:staffId", "w", { params: () => ({staffId:"bench-delete"}), setup: (k,i,t) => benchStaffSetup(k,i,t,"delete") }],
  ["HONO-MG-02", "GET", "/api/manage/events/:id/staff", "s"],
  ["HONO-MG-03", "GET", "/api/manage/events/:id/slots", "s"],
  ["HONO-MG-04", "GET", "/api/manage/events/:id/edit", "s"],
  ["HONO-MG-05", "GET", "/api/manage/events/:id/videos/:videoId", "s"],
  ["HONO-MG-06", "GET", "/api/manage/events/:id/videos", "s"],
  ["HONO-MG-07", "GET", "/api/manage/events/:id/youtube-playlist", "s"],
  ["SA-038", "PUT", "/api/manage/events/:id/youtube-playlist", "w"],
  ["SA-039", "POST", "/api/manage/events/:id/youtube-playlist/sync", "w"],
  ["HONO-MG-08", "GET", "/api/manage/events/:id/audience", "s"],
  ["HONO-MG-09", "GET", "/api/manage/events/:id", "s"],
  ["HONO-MG-10", "GET", "/api/manage/notifications", "s"],
  ["HONO-MG-11", "GET", "/api/manage/x-link-requests", "s"],
  ["HONO-MG-12", "GET", "/api/manage", "s"],
  ["RH-003", "GET", "/api/admin/spreadsheet/data", "a", { nq: "?table=events&page=1&limit=50", setup: (k) => (k === "limit" ? [spreadsheetRows(60)] : undefined) }],
  ["RH-007", "GET", "/api/admin/spreadsheet/export", "a", { nq: "?table=events&format=csv", setup: (k) => (k === "limit" ? [spreadsheetRows(120)] : undefined) }],
  ["RH-009", "GET", "/api/admin/spreadsheet/tables", "a"],
  // SA-045..048: verified handler contracts from apps/api/src/routes/admin/notifications.ts
  // SA-049 / SA-051..055: exact handler names and contracts per MIG-0642 parity suite
  ["SA-099", "POST", "/api/xid/requests", "w", { setup: () => [clearPendingXRequests] }],
  ["SA-100", "POST", "/api/xid/requests/:id/cancel", "w", { params: (kind, i, tag) => ({ id: benchXRequestId(i, tag) }), setup: (kind, i, tag) => [clearPendingXRequests, xRequestRow(i, tag)] }],
  ["SA-101", "POST", "/api/xid/merge-revert-requests", "w", { setup: (kind, i, tag) => xMergeParentRow(i, tag) }],
  // SA-092..097: all mounted X ID merge lifecycle methods use local D1/R2 fixtures.
  ["SA-092", "POST", "/api/admin/x-id-merges", "w", { setup: benchXMergeCreateSetup }],
  ["SA-093", "POST", "/api/admin/x-id-merges/:id/approve", "w", { params: benchXMergeParams("approve"), setup: benchXMergeSetup("approve", "pending") }],
  ["SA-094", "POST", "/api/admin/x-id-merges/:id/reject", "w", { params: benchXMergeParams("reject"), setup: benchXMergeSetup("reject", "pending") }],
  ["SA-095", "POST", "/api/admin/x-id-merges/reverts/:id/reject", "w", { params: benchXMergeRevertParams("reject-revert"), setup: benchXMergeRevertSetup("reject-revert") }],
  ["SA-096", "POST", "/api/admin/x-id-merges/:id/execute", "w", { params: benchXMergeParams("execute"), setup: benchXMergeSetup("execute", "approved") }],
  ["SA-097", "POST", "/api/admin/x-id-merges/reverts/:id/approve", "w", { params: benchXMergeRevertParams("approve-revert"), setup: benchXMergeRevertSetup("approve-revert") }],
  ["SA-049", "PUT", "/api/admin/permissions/editable-fields", "w"],
  ["SA-051", "POST", "/api/admin/terms", "w"],
  ["SA-052", "PATCH", "/api/admin/terms/:id", "w", { params: termsParams, setup: termsSetup("draft") }],
  ["SA-053", "POST", "/api/admin/terms/:id/publish", "w", { params: termsParams, setup: termsSetup("draft", "minor", { keepSinglePublished: true }) }],
  ["SA-054", "POST", "/api/admin/terms/:id/reaccept-broadcast", "w", { params: termsParams, setup: termsSetup("published") }],
  ["SA-055", "POST", "/api/admin/terms/:id/archive", "w", { params: termsParams, setup: termsSetup("draft") }],
  ["SA-048", "POST", "/api/admin/notifications/retry-failed", "w", { setup: (kind, i, tag) => kind === "limit"
    ? Array.from({ length: 10 }, (_, n) => notificationRow(`${benchNotificationId(i, tag)}-${n}`, "failed"))
    : notificationSetup("failed")(kind, i, tag) }],
  ["SA-045", "POST", "/api/admin/notifications/:id/retry", "w", { params: notificationParams, setup: notificationSetup("failed") }],
  ["SA-046", "POST", "/api/admin/notifications/:id/cancel", "w", { params: notificationParams, setup: notificationSetup("pending") }],
  ["SA-047", "POST", "/api/admin/notifications/:id/force-resend", "w", { params: notificationParams, setup: notificationSetup("sent") }],
  // MIG-0643: five static-build operations, visibility repair, YouTube resync.
  ["SA-069", "POST", "/api/admin/static-builds/backfill", "w"],
  ["SA-070", "POST", "/api/admin/static-builds/queue/:queueId/retry", "w", { params:(k,i,t) => ({queueId:k === "invalid" ? "x".repeat(129) : benchQueueId(i,t)}),setup:benchQueueSetup }],
  ["SA-073", "POST", "/api/admin/static-builds/retry-failed", "w", { setup:benchQueueSetup, invalidOrigin:true }],
  ["SA-071", "POST", "/api/admin/static-builds/rebuild", "w", { setup: () => [{ sql:"DELETE FROM static_rebuild_queue WHERE target_type = 'event' AND target_id = 'bench-evt'",params:[] }] }],
  ["SA-072", "POST", "/api/admin/static-builds/shared-inputs/rebuild", "w", { invalidOrigin:true, setup:() => [{ sql:"DELETE FROM static_rebuild_queue WHERE target_type IN ('youtube_related_blocklist','random_video_pool') AND target_id = 'global'",params:[] }] }],
  ["SA-050", "POST", "/api/admin/visibility-repair", "w", { setup:benchVisibilitySetup }],
  ["SA-106", "POST", "/api/admin/youtube-sync/videos/:videoId/resync", "w", { params:(k,i,t) => ({videoId:k === "invalid" ? "x".repeat(129) : benchYoutubeId(k,i,t)}),setup:benchYoutubeSetup }],
  ["HONO-ADM-01", "GET", "/api/admin/event-templates", "a"],
  ["SA-009", "POST", "/api/admin/audit/settings", "w"],
  ["SA-010", "POST", "/api/admin/audit/dry-run", "w"],
  ["SA-016", "POST", "/api/admin/cost-guard/mode", "w"],
  ["SA-017", "POST", "/api/admin/cost-guard/maintenance", "w"],
  ["SA-018", "POST", "/api/admin/cost-guard/override", "w"],
  ["SA-019", "POST", "/api/admin/cost-guard/disabled-features", "w", { setup: () => [{ sql: `UPDATE system_settings SET disabled_features_json = NULL WHERE id = 'default'`, params: [] }] }],
  ["SA-020", "POST", "/api/admin/cost-guard/override/clear", "w"],
  ["HONO-ADM-02", "POST", "/api/admin/users/:userId/role", "w"],
  ["HONO-ADM-03", "POST", "/api/admin/users/:userId/banned", "w"],
  ["HONO-ADM-04", "POST", "/api/admin/users/:userId/notifications", "w"],
  ["HONO-ADM-05", "POST", "/api/admin/users/:userId/can-create-events", "w"],
  ["HONO-ADM-06", "POST", "/api/admin/x-users/:xUserId/icon-refresh", "w"],
  ["HONO-ADM-07", "POST", "/api/admin/event-templates", "w"],
  ["SA-036", "DELETE", "/api/admin/event-templates/:id", "w", { params: (k, i, tag) => ({ id: `tpl-${tag}-${i}` }), setup: (k, i, tag) => [tplRow(`tpl-${tag}-${i}`)] }],
  // RH-014 limit = D-12: the signed-in viewer owns exactly MAX_VIEWER_SLOTS (100) slots (fails closed above that or above 64 KiB).
  ["RH-014", "GET", "/api/events/:id/slots/viewer-overlay", "p", { session: true, params: (k) => (k === "limit" ? { id: "bench-evt-own" } : {}), setup: (k) => (k === "limit" ? [ownEventRow(), ownSlotRows(100)] : undefined) }],
  // RH-015 limit = MIG-0631 T17: a full page of 60 public events with a 2,000-char explanation each.
  ["RH-015", "GET", "/api/events", "p", { lq: "?page=1&limit=60", setup: (k) => (k === "limit" ? [publicEventRows(60)] : undefined) }],
  // RH-012 limit = MIG-0631 T17: 500 videos x 100 members in the event_release artifact (EVENT_RELEASE_MAX_*).
  ["RH-012", "GET", "/api/event-endpoints/:id/release", "p", { prepare: prep({ [RELEASE_KEY]: releaseArtifact(1, 1) }, { [RELEASE_KEY]: releaseArtifact(500, 100) }) }],
  ["RH-032", "GET", "/api/videos", "p", { lq: "?limit=48&page=1&sort=recent", prepare: prep({ "list/recent.json": recentArtifact(5) }, { "list/recent.json": recentArtifact(200) }) }],
  ["RH-031", "GET", "/api/videos/:id/viewer-overlay", "p", { session: true, prepare: prep({ "videos/bench-vid.json": videoOverlayArtifact }, { "videos/bench-vid.json": videoOverlayArtifact }) }],
  ["RH-030", "GET", "/api/videos/:id", "p"],
  ["SA-012", "POST", "/api/videos/:videoId/chapters", "w"],
  ["SA-015", "POST", "/api/videos/:videoId/chapters/bulk", "w"],
  ["SA-013", "PUT", "/api/videos/chapters/:chapterId", "w"],
  ["SA-014", "DELETE", "/api/videos/chapters/:chapterId", "w", { params: (k, i, tag) => ({ chapterId: `ch-${tag}-${i}` }), setup: (k, i, tag) => [chapterRow(`ch-${tag}-${i}`)] }],
  ["SA-087", "POST", "/api/videos/:videoId/interaction", "w"],
  ["RH-001", "GET", "/api/account/summary", "s"],
  ["RH-016", "GET", "/api/google-drive-image/:id", "p"],
  ["RH-033", "GET", "/api/youtube-thumbnail/:id/:size", "p"],
  ["RH-024", "GET", "/api/media/manage-x-icon/*", "p"],
  ["RH-025", "GET", "/api/media/slot-submission-icon/:slotId", "p"],
  ["RH-023", "GET", "/api/media/*", "p"],
  ["RH-019", "GET", "/api/internal/x-users/search", "s"],

  // MIG-0653 SA-025..030: actual bounded candidate read and audited private-group mutations.
  ["SA-025", "GET", "/api/admin/event-groups/event-options", "a", {
    nq:"?groupId=bench-group", lq:"?groupId=bench-group&q=" + "x".repeat(64),
    setup:(kind) => kind === "limit" ? [groupLimitEvents()] : [],
  }],
  ["SA-026", "POST", "/api/admin/event-groups", "w"],
  ["SA-027", "PATCH", "/api/admin/event-groups/:id", "w", {setup:groupReset}],
  ["SA-028", "DELETE", "/api/admin/event-groups/:id", "w", {
    setup:groupReset, params:(kind) => kind === "invalid" ? {id:"e".repeat(129)} : {},
  }],
  ["SA-030", "DELETE", "/api/admin/event-groups/:id/events/:eventId", "w", {
    setup:groupMemberReset, params:(kind) => ({eventId:"bench-evt",...(kind === "invalid" ? {id:"e".repeat(129)} : {})}),
  }],
  ["SA-029", "POST", "/api/admin/event-groups/:id/events", "w", {setup:groupAddSetup}],
  // MIG-0636 SA-098/102..105: canonical linked X handles, genuine audited write paths.
  ["SA-098", "POST", "/api/xid/active", "w", {setup:xidActiveReset}],
  ["SA-102", "PATCH", "/api/xid/:xUserId/profile", "w", {
    params:()=>({xUserId:BENCH_X_CANON}), setup:xidCanonicalReset,
    // Empty JSON is an allowed no-op profile patch; reject invalid Origin instead.
    invalidOrigin:true,
  }],
  ["SA-103", "DELETE", "/api/xid/:xUserId", "w", {
    params:()=>({xUserId:BENCH_X_CANON}), setup:xidActiveReset,
  }],
  ["SA-104", "PUT", "/api/xid/:xUserId/icon", "w", {
    params:()=>({xUserId:BENCH_X_CANON}), setup:xidIconReset,
  }],
  ["SA-105", "POST", "/api/xid/:xUserId/icon/upload", "w", {
    params:()=>({xUserId:BENCH_X_CANON}), setup:xidCanonicalReset, multipartIcon:true,
  }],
];

function routeParam(pattern, name) {
  if (name === "videoId") return "bench-vid";
  if (name === "userId") return "bench-target";
  if (name === "xUserId") return "bench-x";
  if (name === "slotId") return "bench-slot";
  if (name === "chapterId") return "bench-chapter";
  if (name === "field") return "before";
  if (name === "size") return "hqdefault";
  if (/\/google-drive-image\/:id/.test(pattern)) return "bench-drive-id-123456";
  if (/\/youtube-thumbnail\/:id/.test(pattern)) return "dQw4w9WgXcQ";
  if (/\/(events|event-endpoints)\/:id/.test(pattern)) return "bench-evt";
  if (/\/(videos|personal\/edit)\/:id/.test(pattern)) return "bench-vid";
  if (/\/users\/:id/.test(pattern)) return "bench-target";
  if (/\/announcements\/:id/.test(pattern)) return "bench-ann";
  if (/\/rules\/:id/.test(pattern)) return "bench-terms";
  if (/\/audit\/:id/.test(pattern)) return "bench-audit";
  if (/event-groups\/:id/.test(pattern)) return "bench-group";
  return "bench-missing";
}

const fillRoute = (pattern, longId, dyn = {}) => pattern
  .replace(/:([A-Za-z]+)/g, (_, name) => dyn[name] ?? (longId && name === "id" ? "e".repeat(129) : routeParam(pattern, name)))
  .replace("*", pattern.includes("manage-x-icon") ? "bench/icon.png" : "public/bench.png");

// Spreadsheet max page (MIG-0605 F-7): enough `events` rows that the page (50) / export (99) caps are what bound the work.
const spreadsheetRows = (count) => numberedRows(count, "INSERT OR REPLACE INTO events (id, title, event_type, visibility_status, start_time, end_time, created_at, updated_at, public_api_enabled) SELECT 'sp-' || n, 'spreadsheet row ' || n, 'event', 'public', n, n + 1, 1, 1, 0 FROM seq", []);
const ownEventRow = () => ({
  sql: `INSERT OR REPLACE INTO events (id, title, event_type, visibility_status, start_time, end_time, created_at, updated_at, public_api_enabled) VALUES ('bench-evt-own', 'own slots event', 'event', 'public', 1000, 2000, 10, 20, 0)`,
  params: [],
});
const ownSlotRows = (count) => numberedRows(
  count,
  "INSERT OR REPLACE INTO slots (id, event_id, start_time, status, reserved_by_user_id, display_name, reserved_x_id_snapshot) SELECT 'own-' || n, 'bench-evt-own', n, 'reserved', 'bench-admin', ?, 'bench-x' FROM seq",
  ["N".repeat(200)],
);
const publicEventRows = (count) => numberedRows(
  count,
  "INSERT OR REPLACE INTO events (id, title, event_type, visibility_status, start_time, end_time, created_at, updated_at, public_api_enabled, explanation) SELECT 'pub15-' || n, 'public event ' || n, 'event', 'public', 2000000000 + n, 2000000100 + n, 1, 1, 0, ? FROM seq",
  ["E".repeat(2000)],
);
const REASON = (k) => (k === "limit" ? "r".repeat(500) : "bench");
/** Request bodies for the write inventory. `limit` fills the bounded text fields to their caps. */
const WRITE_BODIES = {

  "POST /api/admin/event-groups": (k,i,tag) => ({
    id:groupIdFor(tag,i), name:k === "limit" ? "N".repeat(120) : "Benchmark group",
    slug:groupIdFor(tag,i), description:k === "limit" ? "d".repeat(2000) : "Benchmark",
    group_type:"series", visibility_status:"private", sort_order:k === "limit" ? 9999 : 0,
  }),
  "PATCH /api/admin/event-groups/:id": (k,i,tag) => ({
    id:"bench-group", base_updated_at:20, name:k === "limit" ? "N".repeat(120) : "Bench updated " + tag + i,
    slug:"bench-group", description:k === "limit" ? "d".repeat(2000) : "updated",
    group_type:"series", visibility_status:"private", sort_order:k === "limit" ? 9999 : 0,
  }),
  "POST /api/admin/event-groups/:id/events": (kind) => ({
    eventIds:kind === "limit" ? Array.from({length:80},(_,i)=>"bevg-"+(i+1)) : ["bench-evt"],
  }),
  "POST /api/xid/active": () => ({x_user_id:BENCH_X_CANON}),
  "PATCH /api/xid/:xUserId/profile": (k,i,tag) => ({
    x_user_id:BENCH_X_CANON, x_name:k === "limit" ? "N".repeat(80) : "Updated " + tag + i,
    profile_text:k === "limit" ? "p".repeat(2000) : "Benchmark profile",
    portfolio_contact:"benchmark@example.com", youtube_channel_url:"https://example.com/",
    other_social_links:"[]",
  }),
  "DELETE /api/xid/:xUserId": () => ({x_user_id:BENCH_X_CANON,confirm:"DELETE " + BENCH_X_CANON}),
  "PUT /api/xid/:xUserId/icon": () => ({x_user_id:BENCH_X_CANON,icon_url:"/api/media/xicons/bench_x/new.png"}),
  "POST /api/manage/events/:id/owner-transfer": () => ({
    from_staff_id:"bench-from",to_staff_id:"bench-to-staff",reason:"benchmark transfer",
    confirm_text:"TRANSFER bench-evt",self_confirm_text:"SELF CHANGE bench-evt",
  }),
  "POST /api/manage/events/:id/staff/csv": (k) => ({reason:"benchmark csv",rows:[{
    lineNumber:1,display_name:k === "limit" ? "S".repeat(80) : "Staff",
    x_user_id:"bst_csv",permission_preset:"public_staff",permission_keys:[],
    is_public_staff:"1",public_role_label:"",
  }]}),
  "POST /api/manage/events/:id/staff": (k) => ({
    display_name:k === "limit" ? "S".repeat(80) : "Staff",
    x_user_id:"bst_create",permission_preset:"public_staff",is_public:1,reason:"benchmark create",
  }),
  "PUT /api/manage/events/:id/staff/:staffId": (k) => ({
    staff_id:"bench-update",display_name:k === "limit" ? "S".repeat(80) : "Staff",
    x_user_id:"bst_update",permission_preset:"public_staff",is_public:1,reason:"benchmark update",
  }),
  "DELETE /api/manage/events/:id/staff/:staffId": () => ({reason:"benchmark delete"}),
  "POST /api/admin/static-builds/backfill": () => ({kind:"event_crew",mode:"restart",cursor:""}),
  "POST /api/admin/static-builds/queue/:queueId/retry": () => undefined,
  "POST /api/admin/static-builds/retry-failed": () => undefined,
  "POST /api/admin/static-builds/rebuild": (k) => ({
    target_type:"event",target_id:"bench-evt",reason:k === "limit" ? "r".repeat(500) : "benchmark rebuild",
  }),
  "POST /api/admin/static-builds/shared-inputs/rebuild": () => undefined,
  "POST /api/admin/visibility-repair": (k,i,t) => ({
    entity_type:"event",entity_id:"bench-evt",fence_token:"bench-fence-" + t + "-" + i,
  }),
  "POST /api/admin/youtube-sync/videos/:videoId/resync": () => undefined,
  "POST /api/xid/requests": (kind, i, tag) => {
    const unique = `bn${String(tag).replace(/[^a-z0-9]/gi, "").slice(-6)}${i.toString(36)}`;
    return { x_id: kind === "limit" ? unique.padEnd(20, "x").slice(0, 20) : unique, request_type: "link" };
  },
  "POST /api/xid/requests/:id/cancel": () => undefined,
  "POST /api/xid/merge-revert-requests": (kind, i, tag) => ({ parent_request_id: benchXRequestId(i, tag) }),
  "POST /api/admin/x-id-merges": (kind, i, tag) => {
    const ids = benchXMergeIdentityIds(kind, i, tag, "create");
    return { from_x_user_id: ids.source, to_x_user_id: ids.target };
  },
  "POST /api/admin/x-id-merges/:id/execute": () => ({ confirm: "MERGE" }),
  "POST /api/admin/x-id-merges/reverts/:id/approve": () => ({ confirm: "REVERT" }),
  "PUT /api/admin/permissions/editable-fields": (kind) => ({ default_editable_fields: kind === "limit" ? ["title", "description"] : [], upcoming_editable_fields: kind === "limit" ? ["title"] : [] }),
  "POST /api/admin/terms": (kind, i, tag) => ({ id: benchTermsId(i, tag), version_label: kind === "limit" ? "v".repeat(80) : "benchmark-v1", body_markdown: kind === "limit" ? "x".repeat(40000) : "benchmark body", severity: "major" }),
  "PATCH /api/admin/terms/:id": (kind) => ({ version_label: kind === "limit" ? "v".repeat(80) : "benchmark-v2", body_markdown: kind === "limit" ? "x".repeat(40000) : "updated benchmark body", severity: "major" }),
  "POST /api/admin/terms/:id/publish": () => ({}),
  "POST /api/admin/terms/:id/reaccept-broadcast": (kind) => ({ confirm: "TERMS", content: kind === "limit" ? "n".repeat(1000) : "benchmark" }),
  "POST /api/admin/terms/:id/archive": () => ({}),

  "POST /api/admin/notifications/retry-failed": () => ({}),
  "POST /api/admin/notifications/:id/retry": () => ({}),
  "POST /api/admin/notifications/:id/cancel": (kind) => ({ reason: kind === "limit" ? "r".repeat(500) : "bench" }),
  "POST /api/admin/notifications/:id/force-resend": () => ({}),
  "POST /api/personal/terms/accept": () => ({}),
  "POST /api/personal/onboarding/terms": () => ({}),
  "POST /api/personal/onboarding/complete": () => ({}),
  "PUT /api/manage/events/:id/youtube-playlist": (k) => ({ playlist_id: "", sync_mode: "off", sync_interval_minutes: k === "limit" ? "10080" : "720" }),
  "POST /api/manage/events/:id/youtube-playlist/sync": () => ({}),
  "POST /api/admin/audit/settings": () => ({}),
  "POST /api/admin/audit/dry-run": (k) => ({ audit_id: "bench-missing", reason: REASON(k) }),
  "POST /api/admin/cost-guard/mode": (k) => ({ mode: "normal", reason: REASON(k) }),
  "POST /api/admin/cost-guard/maintenance": (k) => ({ is_maintenance_mode: "0", reason: REASON(k) }),
  "POST /api/admin/cost-guard/override": (k) => ({ reason: REASON(k), confirm: "OVERRIDE", features: ["edit_video"] }),
  "POST /api/admin/cost-guard/disabled-features": (k) => ({ reason: REASON(k), confirm: "APPLY", features: [], expected_disabled_features_json: "null" }),
  "POST /api/admin/cost-guard/override/clear": (k) => ({ reason: REASON(k), confirm: "CLEAR" }),
  "POST /api/admin/users/:userId/role": (k, i) => ({ role: i % 2 ? "user" : "moderator" }),
  "POST /api/admin/users/:userId/banned": (k) => ({ is_banned: "0", reason: REASON(k) }),
  "POST /api/admin/users/:userId/notifications": (k, i) => ({ is_notification_enabled: i % 2 ? "1" : "0" }),
  "POST /api/admin/users/:userId/can-create-events": (k, i) => ({ can_create_events: i % 2 ? "1" : "0" }),
  "POST /api/admin/x-users/:xUserId/icon-refresh": () => ({}),
  "POST /api/admin/event-templates": (k, i, tag) => ({ event_id: "bench-evt", name: k === "limit" ? "N".repeat(80) : `tpl-${tag}-${i}`, description: k === "limit" ? "D".repeat(500) : "bench" }),
  "DELETE /api/admin/event-templates/:id": () => undefined,
  "POST /api/videos/:videoId/chapters": (k, i) => ({ chapter_time: `${(i % 50) + 1}:00`, chapter_label: k === "limit" ? "L".repeat(120) : "bench", note: k === "limit" ? "N".repeat(1000) : null, visibility: "public", active_x_snapshot: "bench-x" }),
  "POST /api/videos/:videoId/chapters/bulk": (k) => ({ active_x_snapshot: "bench-x", csv: k === "limit" ? Array.from({ length: 8 }, (_, n) => `${n + 1}:00,${"L".repeat(100)}`).join("\n") : "1:00,bench" }),
  "PUT /api/videos/chapters/:chapterId": (k) => ({ chapter_time: "1:00", chapter_label: k === "limit" ? "L".repeat(120) : "bench", visibility: "public" }),
  "DELETE /api/videos/chapters/:chapterId": () => undefined,
  "POST /api/videos/:videoId/interaction": (k, i) => ({ kind: i % 2 ? "like" : "bookmark" }),
};

/** The previously pending RH-013 route is now mounted and has a named bounded scenario.
 * Keep this extension point for future unmounted routes; do not duplicate RH-013.
 */
export function buildPendingScenarios() {
  return [];
}

export function buildRouteScenarios() {
  return ROUTE_INVENTORY.map(([id, method, pattern, access, opts = {}]) => {
    const writes = access === "w";
    const key = `${method} ${pattern}`;
    const expected = ROUTE_EXPECT[key];
    if (!expected) throw new Error(`ROUTE_EXPECT is missing ${key}`);
    const make = (kind) => (i, tag) => {
      const longId = kind === "invalid" && access === "p";
      let query = opts.nq ?? "";
      if (kind === "limit") query = opts.lq ?? opts.nq ?? (method === "GET" ? BIG_Q : "");
      if (kind === "invalid" && access === "p") query = "?limit=-5&page=0&q=%00";
      const headers = { "cf-connecting-ip": BENCH_IP(kind, i), ...(opts.headers?.(kind) ?? {}) };
      if (writes || ((access !== "p" || opts.session) && kind !== "invalid")) headers.cookie = ADMIN_COOKIE;
      let body;
      if (writes) {
        headers.origin = kind === "invalid" && opts.invalidOrigin ? "https://evil.invalid" : SITE_URL;
        if (opts.multipartIcon && kind !== "invalid") {
          // Actual multipart upload: no manual content-type (Request sets its boundary).
          const form = new FormData();
          form.append("x_user_id", BENCH_X_CANON);
          form.append("icon_file", new File([BENCH_ICON_PNG], "bench.png", { type: "image/png" }));
          body = form;
        } else {
          headers["content-type"] = "application/json";
          if (kind === "invalid") body = "{}";
          else { const b = WRITE_BODIES[key]?.(kind, i, tag); body = b === undefined ? undefined : json(b); }
        }
      }
      const dyn = opts.params?.(kind, i, tag) ?? {};
      const template = opts.templateRead && kind !== "invalid" ? benchTemplateFixture(kind, opts.templateRead === "new") : null;
      const setup = template?.setup ?? (kind === "invalid" ? undefined : opts.setup?.(kind, i, tag));
      return { method, path: fillRoute(pattern, longId, dyn) + query, headers, body, expect: expected[kind], ...(setup ? { setup } : {}), ...(template ? { expectTemplates: template.expected } : {}) };
    };
    return {
      id, title: `${method} ${pattern}`, runtimeClass: opts.cls ?? (method === "GET" || method === "OPTIONS" ? "S2" : "S3"),
      ...(opts.prepare ? { prepareKind: opts.prepare } : {}),
      expectedHttpStatuses: expected,
      kinds: { normal: make("normal"), limit: make("limit"), invalid: make("invalid") },
    };
  });
}

// Statuses a healthy run must return, pinned from an in-process probe of the main-branch app on the shared
// fixture (MIG-0639). A different status means the fixture or the route changed and the CPU number is void.
const ROUTE_EXPECT = {

  "GET /api/admin/event-groups/event-options": {normal:[200],limit:[200],invalid:[401]},
  "POST /api/admin/event-groups": {normal:[200],limit:[200],invalid:[400]},
  "PATCH /api/admin/event-groups/:id": {normal:[200],limit:[200],invalid:[400]},
  "DELETE /api/admin/event-groups/:id": {normal:[200],limit:[200],invalid:[400]},
  "DELETE /api/admin/event-groups/:id/events/:eventId": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/admin/event-groups/:id/events": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/xid/active": {normal:[200],limit:[200],invalid:[400]},
  "PATCH /api/xid/:xUserId/profile": {normal:[200],limit:[200],invalid:[403]},
  "DELETE /api/xid/:xUserId": {normal:[200],limit:[200],invalid:[400]},
  "PUT /api/xid/:xUserId/icon": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/xid/:xUserId/icon/upload": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/manage/events/:id/owner-transfer": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/manage/events/:id/staff/csv": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/manage/events/:id/staff": {normal:[200],limit:[200],invalid:[400]},
  "PUT /api/manage/events/:id/staff/:staffId": {normal:[200],limit:[200],invalid:[400]},
  "DELETE /api/manage/events/:id/staff/:staffId": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/admin/static-builds/backfill": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/admin/static-builds/queue/:queueId/retry": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/admin/static-builds/retry-failed": {normal:[200],limit:[200],invalid:[403]},
  "POST /api/admin/static-builds/rebuild": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/admin/static-builds/shared-inputs/rebuild": {normal:[200],limit:[200],invalid:[403]},
  "POST /api/admin/visibility-repair": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/admin/youtube-sync/videos/:videoId/resync": {normal:[200],limit:[200],invalid:[400]},
  "POST /api/xid/requests": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/xid/requests/:id/cancel": { normal: [200], limit: [200], invalid: [404] },
  "POST /api/xid/merge-revert-requests": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/x-id-merges": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/x-id-merges/:id/approve": { normal: [200], limit: [200], invalid: [404] },
  "POST /api/admin/x-id-merges/:id/reject": { normal: [200], limit: [200], invalid: [404] },
  "POST /api/admin/x-id-merges/reverts/:id/reject": { normal: [200], limit: [200], invalid: [404] },
  "POST /api/admin/x-id-merges/:id/execute": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/x-id-merges/reverts/:id/approve": { normal: [200], limit: [200], invalid: [400] },
  "PUT /api/admin/permissions/editable-fields": { normal: [200], limit: [200], invalid: [200] },
  "POST /api/admin/terms": { normal: [200], limit: [200], invalid: [400] },
  "PATCH /api/admin/terms/:id": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/terms/:id/publish": { normal: [200], limit: [200], invalid: [404] },
  "POST /api/admin/terms/:id/reaccept-broadcast": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/terms/:id/archive": { normal: [200], limit: [200], invalid: [404] },

  "POST /api/admin/notifications/retry-failed": { normal: [200], limit: [200], invalid: [200] },
  "POST /api/admin/notifications/:id/retry": { normal: [200], limit: [200], invalid: [404] },
  "POST /api/admin/notifications/:id/cancel": { normal: [200], limit: [200], invalid: [404] },
  "POST /api/admin/notifications/:id/force-resend": { normal: [200], limit: [200], invalid: [404] },
  "GET /api/operation-mode/banner": { normal: [200], limit: [200], invalid: [200] },
  "OPTIONS /api/public/events/:id/staff": { normal: [204], limit: [204], invalid: [403] },
  "GET /api/public/events/:id/staff": { normal: [200], limit: [200], invalid: [404] },
  "POST /api/personal/terms/accept": { normal: [200], limit: [200], invalid: [200] },
  "POST /api/personal/onboarding/terms": { normal: [200], limit: [200], invalid: [200] },
  "POST /api/personal/onboarding/complete": { normal: [200], limit: [200], invalid: [200] },
  "GET /api/personal/session": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/dashboard": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/library": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/settings": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/onboarding": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/entry": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/entry/slotted": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/entry/unslotted": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/edit/:id/permissions": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/edit/:id/form-options": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/personal/edit/:id": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/cost-guard-banner": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/users/:id/edit": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/users": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/users/:id": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/videos": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/videos/:id/members": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/videos/:id": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/event-groups": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/event-groups/:id": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/events/templates": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/events/new": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/events": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/moderation": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/x-link-requests": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/x-id-merges": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/announcements": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/announcements/:id": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/rules": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/rules/:id": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/permissions/simulator": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/api-endpoints": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/audit-settings": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/audit": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/audit/restore": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/audit/:id": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/audit/:id/payload/:field": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/notifications": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/health": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/integrity": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/health/checks/:checkId": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/integrity/:checkId": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/static-builds": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/workers": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/security": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/youtube-playlists": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/youtube-quota": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/top": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/cost-guard": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin-read/ops/youtube-sync": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/navigation": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/events/:id/staff": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/events/:id/slots": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/events/:id/edit": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/events/:id/videos/:videoId": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/events/:id/videos": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/events/:id/youtube-playlist": { normal: [200], limit: [200], invalid: [401] },
  "PUT /api/manage/events/:id/youtube-playlist": { normal: [200], limit: [200], invalid: [200] },
  "POST /api/manage/events/:id/youtube-playlist/sync": { normal: [409], limit: [409], invalid: [409] },
  "GET /api/manage/events/:id/audience": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/events/:id": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/notifications": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage/x-link-requests": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/manage": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin/spreadsheet/data": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin/spreadsheet/export": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin/spreadsheet/tables": { normal: [200], limit: [200], invalid: [401] },
  "GET /api/admin/event-templates": { normal: [200], limit: [200], invalid: [200] },
  "POST /api/admin/audit/settings": { normal: [200], limit: [200], invalid: [200] },
  "POST /api/admin/audit/dry-run": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/cost-guard/mode": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/cost-guard/maintenance": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/cost-guard/override": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/cost-guard/disabled-features": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/cost-guard/override/clear": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/users/:userId/role": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/users/:userId/banned": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/users/:userId/notifications": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/users/:userId/can-create-events": { normal: [200], limit: [200], invalid: [400] },
  "POST /api/admin/x-users/:xUserId/icon-refresh": { normal: [400], limit: [400], invalid: [400] },
  "POST /api/admin/event-templates": { normal: [200], limit: [200], invalid: [400] },
  "DELETE /api/admin/event-templates/:id": { normal: [200], limit: [200], invalid: [404] },
  "GET /api/events/:id/slots/viewer-overlay": { normal: [200], limit: [200], invalid: [404] },
  "GET /api/events": { normal: [200], limit: [200], invalid: [200] },
  "GET /api/event-endpoints/:id/release": { normal: [200], limit: [200], invalid: [404] },
  "GET /api/videos": { normal: [200], limit: [200], invalid: [200] },
  "GET /api/videos/:id/viewer-overlay": { normal: [200], limit: [200], invalid: [503] },
  "GET /api/videos/:id": { normal: [200], limit: [200], invalid: [404] },
  "POST /api/videos/:videoId/chapters": { normal: [200], limit: [200], invalid: [409] },
  "POST /api/videos/:videoId/chapters/bulk": { normal: [200], limit: [200], invalid: [409] },
  "PUT /api/videos/chapters/:chapterId": { normal: [200], limit: [200], invalid: [400] },
  "DELETE /api/videos/chapters/:chapterId": { normal: [200], limit: [200], invalid: [200] },
  "POST /api/videos/:videoId/interaction": { normal: [200], limit: [200], invalid: [400] },
  "GET /api/account/summary": { normal: [200], limit: [200], invalid: [200] },
  "GET /api/google-drive-image/:id": { normal: [200], limit: [200], invalid: [200] },
  "GET /api/youtube-thumbnail/:id/:size": { normal: [200], limit: [200], invalid: [404] },
  "GET /api/media/manage-x-icon/*": { normal: [404], limit: [404], invalid: [404] },
  "GET /api/media/slot-submission-icon/:slotId": { normal: [404], limit: [404], invalid: [404] },
  "GET /api/media/*": { normal: [404], limit: [404], invalid: [404] },
  "GET /api/internal/x-users/search": { normal: [200], limit: [503], invalid: [401] },
};

// ------------------------------------------------------------ shared seeding
export const SEED = (adminToken) => [
  { sql: `INSERT OR REPLACE INTO "user" (id, name, role, is_banned, is_tos_accepted) VALUES ('bench-admin', 'Bench Admin', 'admin', 0, 1)`, params: [] },
  { sql: `INSERT OR REPLACE INTO "session" ("sessionToken", "userId", "expires") VALUES (?, 'bench-admin', ?)`, params: [SESSION_TOKEN, Date.now() + 365 * 24 * 3600 * 1000] },
  { sql: `INSERT OR REPLACE INTO system_settings (id, operation_mode) VALUES ('default', 'normal')`, params: [] },
  // MIG-0639 shared fixtures for the generic Hono method inventory (minimal rows; deep inputs are seeded per sample).
  { sql: `INSERT OR REPLACE INTO "user" (id, name, role, is_banned, is_tos_accepted) VALUES ('bench-target', 'Bench Target', 'user', 0, 1)`, params: [] },
  { sql: `INSERT OR REPLACE INTO events (id, title, event_type, visibility_status, start_time, end_time, created_at, updated_at, public_api_enabled) VALUES ('bench-evt', 'bench event', 'event', 'public', 1000, 2000, 10, 20, 1)`, params: [] },
  { sql: `INSERT OR REPLACE INTO videos (id, submitted_by_user_id, creator_display_name, title, visibility_status, updated_at) VALUES ('bench-vid', 'bench-admin', 'Bench', 'Bench video', 'public', 1000)`, params: [] },
  { sql: `INSERT OR REPLACE INTO video_events (video_id, event_id) VALUES ('bench-vid', 'bench-evt')`, params: [] },
  { sql: `INSERT OR REPLACE INTO slots (id, event_id, start_time, status) VALUES ('bench-slot', 'bench-evt', 1000, 'available')`, params: [] },
  { sql: `INSERT OR REPLACE INTO x_users (id, x_name, approval_status) VALUES ('bench-x', 'Bench X', 'approved')`, params: [] },
  { sql: `INSERT OR REPLACE INTO x_user_account_links (x_user_id, auth_user_id, link_role) VALUES ('bench-x', 'bench-admin', 'owner')`, params: [] },
  { sql: `UPDATE "user" SET active_x_user_id = 'bench-x' WHERE id = 'bench-admin'`, params: [] },
  { sql: `INSERT OR REPLACE INTO event_groups (id, name, slug) VALUES ('bench-group', 'Bench group', 'bench-group')`, params: [] },
  { sql: `INSERT OR REPLACE INTO announcements (id, title, body, severity, is_published, target_audience, created_by_user_id, created_at, updated_at) VALUES ('bench-ann', 'Bench', 'Bench', 'info', 1, 'all', 'bench-admin', 10, 10)`, params: [] },
  { sql: `INSERT OR REPLACE INTO terms_versions (id, version_label, body_markdown, created_by_user_id) VALUES ('bench-terms', 'bench', 'bench terms', 'bench-admin')`, params: [] },
  // 24,000-char payload: two 12,000-char chunks for GET /audit/:id/payload/:field.
  { sql: `INSERT OR REPLACE INTO audit_logs (id, table_name, target_id, operation, before_json, actor_user_id, created_at) VALUES ('bench-audit', 'announcements', 'bench-ann', 'UPDATE', '{"title":"' || replace(hex(zeroblob(12000)), '0', 'a') || '"}', 'bench-admin', 10)`, params: [] },
  { sql: `INSERT OR REPLACE INTO video_chapters (id, video_id, chapter_time, chapter_label, visibility, created_at, updated_at) VALUES ('bench-chapter', 'bench-vid', 5, 'bench', 'public', 10, 10)`, params: [] },
  ...Array.from({ length: 100 }, (_, n) => ({
    sql: `INSERT OR REPLACE INTO software_catalog (id, name, normalized_name, category, is_active, is_verified) VALUES (?, ?, ?, 'edit', 1, ?)`,
    params: [`sw-${n}`, `aaaa Software ${n}`, `aaaa software ${n}`, n % 2],
  })),
];

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP_PATH = path.join(REPO_ROOT, "apps/api/src/app.ts");
const SESSION_PATH = path.join(REPO_ROOT, "apps/api/src/auth/session.ts");
const AUTH_ROUTES_PATH = path.join(REPO_ROOT, "apps/api/src/routes/auth.ts");

function materializeMigrations() {
  return import("./d1-migration-compat.mjs").then((m) => m.materializeD1CompatibleMigrations(path.join(REPO_ROOT, "migrations")));
}

export function replayIdentity(value) {
  let nodes = 0, units = 0;
  const seen = new Set();
  const charge = (n) => {
    units += n;
    if (units > 262144) throw new Error("bench replay identity too large");
  };
  const walk = (v, depth) => {
    if (++nodes > 4096 || depth > 16) throw new Error("bench replay identity too complex");
    if (v === null) return ["null"];
    if (v === undefined) return ["undefined"];
    if (typeof v === "string") { charge(v.length); return ["string", v]; }
    if (typeof v === "boolean") return ["boolean", v];
    if (typeof v === "number" && Number.isFinite(v)) return ["number", Object.is(v, -0) ? "-0" : String(v)];
    if (typeof v === "bigint") return ["bigint", String(v)];
    if (typeof v !== "object") throw new Error("bench unsupported replay identity");
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
      const bytes = v instanceof ArrayBuffer
        ? new Uint8Array(v)
        : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      charge(bytes.length * 2);
      return ["bytes", Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")];
    }
    if (v instanceof Date) return ["date", v.toISOString()];
    if (seen.has(v)) throw new Error("bench cyclic replay identity");
    seen.add(v);
    try {
      const own = (key) => {
        const descriptor = Object.getOwnPropertyDescriptor(v, key);
        if (!descriptor || !Object.hasOwn(descriptor, "value")) {
          throw new Error("bench unsupported replay accessor");
        }
        return walk(descriptor.value, depth + 1);
      };
      if (Array.isArray(v)) {
        if (v.length > 4096 || Reflect.ownKeys(v).length !== v.length + 1) {
          throw new Error("bench unsupported replay array");
        }
        return ["array", Array.from({ length: v.length }, (_, i) => own(String(i)))];
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new Error("bench unsupported replay object");
      const keys = Object.keys(v).sort();
      if (Reflect.ownKeys(v).length !== keys.length || keys.length > 4096) {
        throw new Error("bench unsupported replay keys");
      }
      return ["object", keys.map((key) => { charge(key.length); return [key, own(key)]; })];
    } finally {
      seen.delete(v);
    }
  };
  return JSON.stringify(walk(value, 0));
}

// SQLite BLOBs are Uint8Array; Miniflare D1 exposes them as number[]. Preserve
// result column order (Drizzle maps Object.keys(row)), and reject JSON losses
// instead of silently changing what the Node app and the replay app observe.
// Results may contain 6000 slots / 500 x 100 members: identity limits do not apply.
export function snapshotReplayResult(value) {
  const active = new Set();
  const walk = (v) => {
    if (v === null || typeof v === "string" || typeof v === "boolean") return v;
    if (typeof v === "number" && Number.isFinite(v) && !Object.is(v, -0)) return v;
    if (typeof v !== "object") throw new Error("bench unsupported replay result value");
    const proto = Object.getPrototypeOf(v);
    if (proto === Uint8Array.prototype) {
      const bytes = Array.from(Uint8Array.prototype.values.call(v));
      if (Reflect.ownKeys(v).length !== bytes.length) throw new Error("bench unsupported replay result bytes");
      return bytes;
    }
    if (active.has(v)) throw new Error("bench cyclic replay result");
    active.add(v);
    try {
      const own = (key) => {
        const descriptor = Object.getOwnPropertyDescriptor(v, key);
        if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
          throw new Error("bench unsupported replay result property");
        }
        return walk(descriptor.value);
      };
      if (Array.isArray(v)) {
        if (proto !== Array.prototype || Reflect.ownKeys(v).length !== v.length + 1) {
          throw new Error("bench unsupported replay result array");
        }
        return Array.from({ length: v.length }, (_, i) => own(String(i)));
      }
      if (proto !== Object.prototype && proto !== null) throw new Error("bench unsupported replay result object");
      const out = {};
      for (const key of Reflect.ownKeys(v)) {
        if (typeof key !== "string") throw new Error("bench unsupported replay result key");
        Object.defineProperty(out, key, { value: own(key), enumerable: true, writable: true, configurable: true });
      }
      return out;
    } finally {
      active.delete(v);
    }
  };
  return walk(value);
}

// Validate once at recording/registration, never on every measured next().
export function snapshotReplayScript(script) {
  const snapshot = snapshotReplayResult(script);
  if (!Array.isArray(snapshot) || snapshot.some((entry) => !entry || !Object.hasOwn(entry, "identity") ||
      typeof entry.identity !== "string" || !Object.hasOwn(entry, "result"))) {
    throw new Error("bench invalid replay script");
  }
  return snapshot;
}

// Native nondeterministic inputs belong to the ordered replay trace too. Each
// replay still performs the native call; only its app-visible value is replayed.
// This scope is shared by all requests in a runtime, since the two host methods
// are global. Concurrent requests invalidate the active trace and are rejected.
export function createReplayInputScope() {
  const cryptoHost = globalThis.crypto;
  const dateHost = globalThis.Date;
  const nativeUUID = cryptoHost.randomUUID;
  const nativeNow = dateHost.now;
  let active = null;
  const assertIdle = () => {
    if (active) {
      active();
      throw new Error("bench concurrent replay input scope");
    }
    if (globalThis.crypto !== cryptoHost || globalThis.Date !== dateHost ||
        cryptoHost.randomUUID !== nativeUUID || dateHost.now !== nativeNow) {
      throw new Error("bench replay input host changed");
    }
  };
  const validate = (kind, value) => {
    const valid = kind === "input.randomUUID"
      ? typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
      : kind === "input.Date.call"
        ? typeof value === "string" && value.length <= 128 && Number.isFinite(dateHost.parse(value))
        : Number.isSafeInteger(value) && value >= 0 &&
          (kind !== "input.Date.construct" || value <= 8_640_000_000_000_000);
    if (!valid) throw new Error("bench invalid replay input value");
    return value;
  };
  return {
    assertIdle,
    async run(visit, invalidate, action, captureDateConstructor = false) {
      try { assertIdle(); }
      catch (error) { invalidate(); throw error; }
      const uuidDescriptor = Object.getOwnPropertyDescriptor(cryptoHost, "randomUUID");
      const nowDescriptor = Object.getOwnPropertyDescriptor(dateHost, "now");
      const dateDescriptor = captureDateConstructor && visit !== null
        ? Object.getOwnPropertyDescriptor(globalThis, "Date") : null;
      let failed = false;
      const fail = () => { failed = true; invalidate(); };
      const wrap = (kind, native) => function (...args) {
        // A captured UUID/now hook must not consume a retired request trace.
        if (active !== fail) {
          if (active) active();
          throw new Error("bench expired replay input scope");
        }
        try {
          const actual = validate(kind, Reflect.apply(native, this, args));
          return validate(kind, visit(kind, args, actual));
        } catch (error) { fail(); throw error; }
      };
      const uuid = wrap("input.randomUUID", nativeUUID);
      const now = wrap("input.Date.now", nativeNow);
      // Auth.js diagnostics may construct wall-clock Date objects as well as
      // call Date.now(). Keep this instrumentation opt-in, and preserve native
      // construction, explicit arguments, statics, prototype and subclasses.
      // A no-argument constructor still executes natively before its recorded
      // epoch is installed; the measured path includes that work and hook cost.
      const dateProxy = captureDateConstructor && visit !== null ? new Proxy(dateHost, {
        construct(target, args, newTarget) {
          if (args.length !== 0) return Reflect.construct(target, args, newTarget);
          // An escaped hook belongs to its original request, never this trace.
          if (active !== fail) {
            if (active) active();
            throw new Error("bench expired Date replay input scope");
          }
          try {
            const date = Reflect.construct(target, args, newTarget);
            const actual = validate("input.Date.construct", dateHost.prototype.getTime.call(date));
            const value = validate("input.Date.construct", visit("input.Date.construct", args, actual));
            dateHost.prototype.setTime.call(date, value);
            return date;
          } catch (error) { fail(); throw error; }
        },
        apply(target, receiver, args) {
          // Date() ignores its arguments, but retain them in the identity.
          // An escaped hook belongs to its original request, never this trace.
          if (active !== fail) {
            if (active) active();
            throw new Error("bench expired Date replay input scope");
          }
          try {
            const actual = validate("input.Date.call", Reflect.apply(target, receiver, args));
            return validate("input.Date.call", visit("input.Date.call", args, actual));
          } catch (error) { fail(); throw error; }
        },
      }) : null;
      active = fail;
      let uuidInstalled = false, nowInstalled = false, dateInstalled = false;
      try {
        if (visit === null) {
          const result = await action();
          if (failed) throw new Error("bench concurrent replay input scope");
          return result;
        }
        Object.defineProperty(cryptoHost, "randomUUID", {
          ...uuidDescriptor, configurable: true, writable: true, value: uuid,
        });
        uuidInstalled = true;
        Object.defineProperty(dateHost, "now", { ...nowDescriptor, value: now });
        nowInstalled = true;
        if (dateProxy) {
          Object.defineProperty(globalThis, "Date", {
            ...dateDescriptor, value: dateProxy,
          });
          dateInstalled = true;
        }
        return await action();
      } catch (error) { fail(); throw error; }
      finally {
        const changed = cryptoHost.randomUUID !== (uuidInstalled ? uuid : nativeUUID) ||
          dateHost.now !== (nowInstalled ? now : nativeNow) ||
          globalThis.crypto !== cryptoHost ||
          globalThis.Date !== (dateInstalled ? dateProxy : dateHost);
        try {
          if (uuidInstalled) {
            if (uuidDescriptor) Object.defineProperty(cryptoHost, "randomUUID", uuidDescriptor);
            else if (!Reflect.deleteProperty(cryptoHost, "randomUUID")) throw new Error("bench UUID restoration failed");
          }
        } finally {
          try {
            try { if (nowInstalled) Object.defineProperty(dateHost, "now", nowDescriptor); }
            finally {
              if (dateInstalled) {
                if (dateDescriptor) Object.defineProperty(globalThis, "Date", dateDescriptor);
                else if (!Reflect.deleteProperty(globalThis, "Date")) throw new Error("bench Date restoration failed");
              }
            }
          } finally { active = null; }
        }
        if (changed) {
          invalidate();
          throw new Error("bench replay input host changed during request");
        }
      }
    },
  };
}

const inprocInputs = createReplayInputScope();
let activeInprocRequest = null;
const assertInprocIdle = () => {
  if (activeInprocRequest) {
    activeInprocRequest.invalid = true;
    throw new Error("bench concurrent in-process request");
  }
  inprocInputs.assertIdle();
};
async function withInprocRequest(action) {
  assertInprocIdle();
  const state = activeInprocRequest = { invalid: false };
  try {
    const result = await action();
    if (state.invalid) throw new Error("bench concurrent in-process request");
    return result;
  } finally { activeInprocRequest = null; }
}

/** Preserve module-loading flags without inheriting parent-only eval/input modes. */
function coldRecorderExecArgv() {
  const args = process.execArgv;
  const result = [];
  const withValue = new Set(["--import", "--loader", "--experimental-loader", "--require", "-r", "--conditions"]);
  const flags = new Set([
    "--experimental-strip-types", "--experimental-transform-types",
    "--enable-source-maps", "--preserve-symlinks", "--preserve-symlinks-main",
  ]);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (withValue.has(arg)) {
      if (args[i + 1] !== undefined) result.push(arg, args[++i]);
    } else if (
      flags.has(arg) ||
      /^--(?:import|loader|experimental-loader|require|conditions)=/.test(arg)
    ) {
      result.push(arg);
    }
  }
  return result;
}

/**
 * A new SQLite handle in the parent would still share imported application
 * caches. One short-lived Node worker gives each cold recording a fresh module
 * graph and the same explicit seed/setup/R2 fixture, before workerd starts.
 * Serialize the request once so multipart boundaries and body bytes also match
 * the measured request. None of this setup is included in request profiling.
 */
async function recordFreshColdRequest(plan, spec, fixture) {
  const request = new Request(`http://bench.local${spec.path}`, {
    method: spec.method, headers: spec.headers, body: spec.body,
  });
  const coldRequest = {
    ...spec, headers: [...request.headers],
    body: request.body == null ? undefined : new Uint8Array(await request.arrayBuffer()),
  };
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { kind: "flamenode-cold-recorder", plan, spec: coldRequest, fixture },
    execArgv: coldRecorderExecArgv(),
  });
  const expectedThreadId = worker.threadId;
  let exited = false, timeout;
  try {
    return await new Promise((resolve, reject) => {
      let received;
      timeout = setTimeout(() => reject(new Error("bench cold recorder timed out")), 30_000);
      worker.on("message", (message) => { received = message; });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        exited = true;
        if (code !== 0 || !received?.ok) {
          reject(new Error(`bench cold recorder failed: ${received?.error ?? `exit ${code}`}`));
          return;
        }
        const record = received.record;
        if (record?.coldRecorder?.threadId !== expectedThreadId || record.coldRecorder.requestOrdinal !== 1) {
          reject(new Error("bench cold recorder first-request proof missing"));
          return;
        }
        resolve({ ...record, coldRequest });
      });
    });
  } finally {
    clearTimeout(timeout);
    // Do not leave a recorder alive while the next worker is measured, even
    // after a thrown setup/dispatch, a timeout or an abnormal worker exit.
    if (!exited) await worker.terminate();
  }
}

// Close the acquired recorder exactly once, before a successful receipt can
// escape. Rollback failure must not replace the original recording failure.
export async function recordColdRecorderResult(openTarget, data, recorderThreadId) {
  const target = await openTarget(data.plan);
  let record;
  try {
    const { fixture, spec } = data;
    if (fixture?.r2 !== undefined) await target.setR2(fixture.r2);
    for (const [key, body] of Object.entries(fixture?.r2Objects ?? {})) await target.setR2(body, key);
    // A scenario may omit its already-applied warm seed from later specs.
    // coldSetup is its complete replacement for the new recorder database.
    const setup = fixture?.coldSetup ?? spec.setup;
    if (setup) await target.exec(setup);
    record = await target.recordForReplay(spec);
    if (target.requestOrdinal !== 1) throw new Error("bench cold recorder was already used");
    record.coldRecorder = { threadId: recorderThreadId, requestOrdinal: target.requestOrdinal };
  } catch (error) {
    try { await target.close(); } catch {}
    throw error;
  }
  await target.close();
  return record;
}

async function runColdRecorderWorker() {
  try {
    const record = await recordColdRecorderResult(createInprocTarget, workerData, threadId);
    parentPort.postMessage({ ok: true, record });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error?.message ?? "unknown recorder error" });
  } finally {
    parentPort.close();
  }
}

// ------------------------------------------------------------ target: inproc
// Roll back locally acquired resources if initialization never returns a
// target to its caller. Preserve the original setup failure on rollback.
export async function openInprocBenchmarkTarget(mig, openDatabase, buildTarget) {
  let sqlite;
  let workspaceRemoved = false;
  try {
    sqlite = openDatabase();
    for (const f of fs.readdirSync(mig.outputDir).filter((n) => n.endsWith(".sql")).sort()) {
      sqlite.exec(fs.readFileSync(path.join(mig.outputDir, f), "utf8"));
    }
    fs.rmSync(mig.workspace, { recursive: true, force: true });
    workspaceRemoved = true;
    return await buildTarget(sqlite);
  } catch (error) {
    try {
      await closeBenchmarkResources(() => sqlite?.close(), () => {
        if (!workspaceRemoved) fs.rmSync(mig.workspace, { recursive: true, force: true });
      });
    } catch {}
    throw error;
  }
}

export async function createInprocTarget(plan) {
  const { DatabaseSync } = await import("node:sqlite");
  const mig = await materializeMigrations();
  return openInprocBenchmarkTarget(mig, () => new DatabaseSync(":memory:"), sqlite => buildInprocTarget(plan, sqlite));
}

async function buildInprocTarget(plan, sqlite) {
  let stmts = 0;
  let requestOrdinal = 0;
  let d1RowsReturned = 0;
  let d1PerQueryRows = [];
  const countD1 = (mode, value) => {
    const n = returnedRows(mode, value);
    d1RowsReturned += n;
    d1PerQueryRows.push(n);
    return value;
  };
  let rec = null;
  let recInvalid = false;
  const trace = (kind, args, execute) => {
    try {
      const identity = rec ? replayIdentity([kind, ...args]) : null;
      const result = snapshotReplayResult(execute());
      if (!rec) return result;
      rec.push({ identity, result });
      // The app may mutate a returned row; retain an independent recorded value.
      return JSON.parse(JSON.stringify(result));
    } catch (error) {
      if (rec) recInvalid = true;
      throw error;
    }
  };
  const make = (sql, params) => ({
    _sql: sql, _params: params,
    bind: (...values) => make(sql, values),
    first: async (...args) => {
      stmts += 1;
      return trace("d1.first", [sql, params, args], () =>
        countD1("first", sqlite.prepare(sql).get(...params) ?? null));
    },
    all: async (...args) => {
      stmts += 1;
      return trace("d1.all", [sql, params, args], () =>
        countD1("all", { success: true, results: sqlite.prepare(sql).all(...params) }));
    },
    run: async (...args) => {
      stmts += 1;
      return trace("d1.run", [sql, params, args], () =>
        countD1("run", { success: true, results: sqlite.prepare(sql).all(...params) }));
    },
    // drizzle's D1 driver reads rows as arrays through raw().
    raw: async (...args) => {
      stmts += 1;
      return trace("d1.raw", [sql, params, args], () => {
        const st = sqlite.prepare(sql);
        st.setReturnArrays(true);
        try { return countD1("raw", st.all(...params)); }
        finally { st.setReturnArrays(false); }
      });
    },
  });
  const db = {
    // Execution requests, including failed calls, not prepares/binds, completed
    // physical DB operations, transaction-control statements or billed D1 usage.
    prepare: (sql) => make(sql, []),
    batch: async (list) => {
      stmts += list.length;
      return trace("d1.batch", [list.map((s) => [s._sql, s._params])], () => {
        sqlite.exec("BEGIN");
        try {
          const out = list.map((s) => ({ success: true, results: sqlite.prepare(s._sql).all(...s._params) }));
          sqlite.exec("COMMIT");
          for (const result of out) countD1("all", result);
          return out;
        } catch (e) { sqlite.exec("ROLLBACK"); throw e; }
      });
    },
  };
  const r2Objects = new Map();
  // Store detached bytes, like R2. Base64 is a transcript transport format,
  // never the object's text or its byte length after a PUT.
  const r2Bytes = (value) => {
    if (typeof value === "string") return Buffer.from(value);
    if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
    if (ArrayBuffer.isView(value)) {
      return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
    }
    throw new Error("bench unsupported R2 body");
  };
  const r2Metadata = (body) => ({ size: body.byteLength, etag: BENCH_ETAG });
  const bucket = {
    put: async (key, value, ...args) => trace("r2.put", [key, value, args], () => {
      r2Objects.set(key, r2Bytes(value));
      return { etag: BENCH_ETAG };
    }),
    delete: async (key, ...args) => trace("r2.delete", [key, args], () => {
      r2Objects.delete(key);
      return { deleted: true };
    }),
    head: async (key, ...args) => trace("r2.head", [key, args], () => {
      const body = r2Objects.get(key);
      return body == null ? null : r2Metadata(body);
    }),
    get: async (key, ...args) => {
      const value = trace("r2.get", [key, args], () => {
        const body = r2Objects.get(key);
        if (body == null) return null;
        const metadata = r2Metadata(body);
        const text = body.toString("utf8");
        // Keep the existing JSON/text transcript shape. Invalid UTF-8 needs
        // lossless bytes as well, because text() intentionally decodes it.
        const binary = body.equals(Buffer.from(text)) ? {} : { bodyBase64: body.toString("base64") };
        return { size: metadata.size, text, etag: metadata.etag, ...binary };
      });
      return value && {
        size: value.size,
        etag: value.etag,
        json: async () => JSON.parse(value.text),
        text: async () => value.text,
        arrayBuffer: async () => Uint8Array.from(Buffer.from(
          value.bodyBase64 ?? value.text, value.bodyBase64 == null ? "utf8" : "base64",
        )).buffer,
        body: null,
      };
    },
  };
  const env = { DB: db, BUCKET: bucket, BUILD_COMMIT_SHA: "a".repeat(40), WORKER_ADMIN_TOKEN: plan.adminToken, NEXT_PUBLIC_SITE_URL: SITE_URL, ADMIN_SPREADSHEET_ENABLED: "1", AUTH_SECRET: "bench-auth-secret" };
  const { app } = await import(pathToFileURL(APP_PATH).href);
  const { sessionMiddleware } = await import(pathToFileURL(SESSION_PATH).href);
  const sm = sessionMiddleware();
  const authFactory = plan.authJsSession === true
    ? (await import(pathToFileURL(AUTH_ROUTES_PATH).href)).createUnmountedAuthRoutes : null;

  const exec = async (list) => {
    assertInprocIdle();
    for (const s of list) sqlite.prepare(s.sql).run(...s.params);
  };
  await exec(SEED(plan.adminToken));

  const fetchOnce = async (spec, verifyHealthDiagnosticBody = false) => {
    requestOrdinal += 1;
    const url = `http://bench.local${spec.path}`;
    stmts = 0;
    d1RowsReturned = 0;
    d1PerQueryRows = [];
    const headers = benchmarkRequestHeaders(spec);
    const before = performance.now();
    const requestEnv = benchmarkRequestEnv(env, headers);
    let res;
    // Request construction is host setup, outside the app input transcript in
    // both Node and workerd. Keep performance.now() and profiling untouched.
    const request = spec.path.startsWith("/__bench/") && !(authFactory && spec.path === "/__bench/authjs/session") ? null
      : new Request(url, { method: spec.method, headers, body: spec.body });
    const realFetch = globalThis.fetch;
    globalThis.fetch = benchFetchStub;
    try {
    const dispatch = async () => {
    if (spec.path.startsWith("/__bench/session")) {
      const vars = {};
      const c = { req: { url, header: (n) => headers.get(n) ?? undefined }, env: requestEnv, set: (k, v) => { vars[k] = v; }, header() {} };
      await sm(c, async () => {});
      res = Response.json({ state: vars.sessionState });
    } else if (authFactory && spec.path === "/__bench/authjs/session") {
      res = await dispatchAuthJsSession(authFactory, request, requestEnv);
    } else if (spec.path.startsWith("/__bench/noop")) {
      res = new Response("ok");
    } else {
      res = await app.fetch(request, requestEnv);
    }
    };
    await inprocInputs.run(rec ? (kind, args, actual) => trace(kind, [args], () => actual) : null,
      () => { recInvalid = true; }, dispatch,
      authFactory !== null && spec.path === "/__bench/authjs/session");
    } finally { globalThis.fetch = realFetch; }
    // Include response consumption in the Node wall-time proxy, just as the
    // workerd profiler remains active until the complete body is received.
    const buf = await res.arrayBuffer();
    const cpuMs = performance.now() - before;
    return { status: res.status, bytes: buf.byteLength, cpuMs, d1: stmts, d1RowsReturned, d1PerQueryRows: [...d1PerQueryRows], ...(hasResponseExpectation(spec) ? { responseBodyMismatch: benchmarkResponseMismatch(spec, buf, res.headers, stmts, d1PerQueryRows) } : {}), ...(verifyHealthDiagnosticBody ? { healthDiagnosticBodyMismatch: healthDiagnosticBodyContractMismatch(spec, buf, res.headers) } : {}), debug: process.env.BENCH_DEBUG ? Buffer.from(buf).toString("utf8").slice(0, 240) : undefined };
  };

  return {
    name: "inproc",
    get requestOrdinal() { return requestOrdinal; },
    resolutionMs: 0.001,
    digits: 3,
    cpuSource: "performance.now() wall delta through complete app.fetch response body (Node/V8, node:sqlite as D1 plus result normalization/counting; WALL-TIME PROXY, not workerd CPU)",
    supportsCold: false,
    setR2: async (body, key = STATS_KEY) => {
      assertInprocIdle();
      if (body == null) r2Objects.delete(key); else r2Objects.set(key, r2Bytes(body));
    },
    exec,
    record: async () => null,
    run: async (spec) => withInprocRequest(() => fetchOnce(spec)),
    /** Execute once (side effects included) and capture D1/R2 results for workerd replay. */
    recordForReplay: async (spec, { verifyHealthDiagnosticBody = false } = {}) => withInprocRequest(async () => {
      rec = [];
      recInvalid = false;
      try {
        const r = await fetchOnce(spec, verifyHealthDiagnosticBody);
        if (recInvalid) throw new Error("bench replay recording invalid");
        return { script: rec, status: r.status, d1: r.d1, d1RowsReturned: r.d1RowsReturned, d1PerQueryRows: r.d1PerQueryRows, ...(hasResponseExpectation(spec) ? { responseBodyMismatch: r.responseBodyMismatch } : {}), ...(verifyHealthDiagnosticBody ? { healthDiagnosticBodyMismatch: r.healthDiagnosticBodyMismatch } : {}) };
      } finally {
        rec = null;
        recInvalid = false;
      }
    }),
    recordFirstRequest: (spec, fixture) => withInprocRequest(() => recordFreshColdRequest(plan, spec, fixture)),
    close: async () => { assertInprocIdle(); sqlite.close(); },
  };
}

// ---------------------------------------------------------- target: wrangler
export function workerSource(buildId, coldScript = null, { operationModeKv = false, authJsSession = false } = {}) {
  const appUrl = APP_PATH.replaceAll("\\", "/");
  const sessionUrl = SESSION_PATH.replaceAll("\\", "/");
  const coldScriptJson = coldScript === null ? null : JSON.stringify(snapshotReplayScript(coldScript));
  const authPrelude = authJsSession ? "import { createUnmountedAuthRoutes } from " +
    JSON.stringify(AUTH_ROUTES_PATH.replaceAll("\\", "/")) + ";\n" + dispatchAuthJsSession.toString() + "\n" : "";
  const kvPrelude = operationModeKv ? [
    "import { resetOperationModeCachesForTests } from " + JSON.stringify(path.join(REPO_ROOT, "apps/api/src/routes/live/operationMode.ts").replaceAll("\\", "/")) + ";",
    createOperationModeKvProbe.toString(),
    'const nativeKvProbe = createOperationModeKvProbe(resetOperationModeCachesForTests, async raw => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))), b => b.toString(16).padStart(2, "0")).join(""));',
  ].join("\n") + "\n" : "";
  return `// generated by scripts/benchmark-api-cpu.mjs (bench-only wrapper; not part of apps/api)
import { app } from ${JSON.stringify(appUrl)};
import { sessionMiddleware } from ${JSON.stringify(sessionUrl)};
${kvPrelude}${authPrelude}const BUILD_ID = ${JSON.stringify(buildId)};
const identity = globalThis.__flamenodeBenchIdentity = { build: BUILD_ID, requests: 0 };
const sm = sessionMiddleware();
const STATS_KEY = ${JSON.stringify(STATS_KEY)};
const EVENT_EXPORT_CACHE_URLS = ${JSON.stringify(eventExportCacheRequestUrls())};
const scripts = new Map();
const coldScriptJson = ${JSON.stringify(coldScriptJson)};
// Parse JSON data, not a JS object literal: own "__proto__" columns remain data.
if (coldScriptJson !== null) scripts.set("cold", snapshotReplayScript(JSON.parse(coldScriptJson)));
const BENCH_PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
// Bench-only upstream image stub: media proxy scenarios must never reach the network.
globalThis.fetch = async () => new Response(BENCH_PNG, { headers: { "content-type": "image/png" } });

// Replay env: D1/R2 return the results recorded by the in-process run, in call order.
// The request profile includes app code, retained native UUID/Date.now calls,
// and input-hook/transcript plus replay identity/counting bookkeeping,
// without wrangler's local D1/R2 simulator. Registration is outside warm profiling;
// cold parsing/validation runs at module initialization, which may precede profiling.
function returnedRows(mode, value) {
  if (mode === "first") return value == null ? 0 : 1;
  if (mode === "raw") return Array.isArray(value) ? value.length : 0;
  if (mode === "batch") return Array.isArray(value)
    ? value.reduce((sum, entry) => sum + (Array.isArray(entry?.results) ? entry.results.length : 0), 0)
    : 0;
  return Array.isArray(value?.results) ? value.results.length : 0;
}

// Count rows returned to this app by D1-compatible calls, not billed D1 rows_read.
function rowCounters() {
  let rowsReturned = 0;
  const perQueryRows = [];
  return {
    observe(mode, value) {
      const n = returnedRows(mode, value);
      rowsReturned += n;
      perQueryRows.push(n);
      return value;
    },
    totals() { return { rowsReturned, perQueryRows: [...perQueryRows] }; },
  };
}

${replayIdentity.toString()}
${snapshotReplayResult.toString()}
${snapshotReplayScript.toString()}
${createReplayInputScope.toString()}
${benchmarkRequestEnv.toString()}
const replayInputs = createReplayInputScope();
let activeRequest = null;

function replayEnv(env, script, captureDateConstructor = false) {
  let k = 0, statements = 0, mismatch = false;
  const rows = rowCounters();
  const next = (kind, args) => {
    try {
      if (k >= script.length) throw new Error("bench replay script exhausted");
      const entry = script[k];
      if (!entry || !Object.hasOwn(entry, "result") ||
          entry.identity !== replayIdentity([kind, ...args])) {
        throw new Error("bench replay operation mismatch");
      }
      k += 1;
      return entry.result;
    } catch (error) {
      mismatch = true;
      throw error;
    }
  };
  const make = (sql, params) => {
    const query = (mode) => async (...args) => {
      statements += 1;
      return rows.observe(mode, next("d1." + mode, [sql, params, args]));
    };
    return {
      _sql: sql,
      _params: params,
      bind: (...values) => make(sql, values),
      first: query("first"),
      all: query("all"),
      run: query("run"),
      raw: query("raw"),
    };
  };
  return [{
    ...env,
    DB: {
      prepare: (sql) => make(sql, []),
      batch: async (list) => {
        statements += list.length;
        const result = next("d1.batch", [list.map((statement) => [statement._sql, statement._params])]);
        if (!Array.isArray(result) || result.length !== list.length) {
          mismatch = true;
          throw new Error("bench replay batch size mismatch");
        }
        for (const entry of result) rows.observe("all", entry);
        return result;
      },
    },
    BUCKET: {
      head: async (key, ...args) => {
        const value = next("r2.head", [key, args]);
        return value && { size: value.size, etag: value.etag };
      },
      get: async (key, ...args) => {
        const value = next("r2.get", [key, args]);
        return value && {
          size: value.size,
          etag: value.etag,
          json: async () => JSON.parse(value.text),
          text: async () => value.text,
          arrayBuffer: async () => value.bodyBase64 == null
            ? new TextEncoder().encode(value.text).buffer
            : Uint8Array.from(atob(value.bodyBase64), (char) => char.charCodeAt(0)).buffer,
          body: null,
        };
      },
      put: async (key, value, ...args) => next("r2.put", [key, value, args]),
      delete: async (key, ...args) => next("r2.delete", [key, args]),
    },
  }, () => ({ statements, ...rows.totals(), replayComplete: !mismatch && k === script.length }),
  (action) => replayInputs.run((kind, args) => next(kind, [args]), () => { mismatch = true; }, action, captureDateConstructor)];
}

function counting(env) {
  let n = 0;
  const rows = rowCounters();
  const DB = env.DB;
  const wrap = (statement) => {
    const query = (mode) => async (...args) => {
      n += 1;
      return rows.observe(mode, await statement[mode](...args));
    };
    return {
      // D1.batch must receive native prepared objects, not the counting wrappers.
      _benchInner: statement,
      bind: (...params) => wrap(statement.bind(...params)),
      first: query("first"), all: query("all"), run: query("run"), raw: query("raw"),
    };
  };
  const wrapped = {
    ...env,
    DB: {
      prepare: (sql) => wrap(DB.prepare(sql)),
      batch: async (list) => {
        n += list.length;
        const result = await DB.batch(list.map((stmt) => stmt._benchInner ?? stmt));
        for (const entry of result) rows.observe("all", entry);
        return result;
      },
      exec: (sql) => DB.exec(sql),
    },
  };
  return [wrapped, () => ({ statements: n, ...rows.totals() })];
}

async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    const requestEnv = benchmarkRequestEnv(env, request.headers);
    if (url.pathname === "/__bench/ping") return new Response("ok", { headers: { "x-bench-build": BUILD_ID } });
    if (url.pathname === "/__bench/noop" && !request.headers.has("x-bench-script")) return new Response("ok");

    if (url.pathname === "/__bench/burn") {
      // Calibration only: synchronous CPU burn so the harness can check the clock is real.
      let x = 0;
      const iters = Number(url.searchParams.get("iters") ?? 0);
      for (let i = 0; i < iters; i += 1) x = (x + Math.sqrt(i)) % 1e9;
      return new Response(String(x));
    }
    if (url.pathname === "/__bench/d1") {
      // Calibration only: the campaign uses exactly 1 or 17 sequential trivial reads.
      const raw = url.searchParams.get("n");
      if (raw !== "1" && raw !== "17") return new Response("invalid D1 calibration count", { status: 400 });
      const n = Number(raw);
      try {
        for (let i = 0; i < n; i += 1) {
          const row = await env.DB.prepare("SELECT 1 AS x").first();
          if (row?.x !== 1) throw new Error("invalid D1 calibration row");
        }
      } catch {
        return new Response("invalid D1 calibration read", { status: 500 });
      }
      return new Response("ok");
    }
    if (url.pathname === "/__bench/cache-delete") {
      // Calibration only: n sequential Cache API deletes (what SA-007/008 do 8 times after commit).
      const rawN = url.searchParams.get("n") ?? "0";
      if (!/^(?:0|[1-9][0-9]*)$/.test(rawN)) return new Response("invalid cache-delete count", { status: 400 });
      const n = Number(rawN);
      if (!Number.isSafeInteger(n) || n > 1000) return new Response("invalid cache-delete count", { status: 400 });
      for (let i = 0; i < n; i += 1) await caches.default.delete(new Request(url.origin + "/__bench/k" + i));
      return new Response("ok");
    }
    if (url.pathname === "/__bench/cache-clear") {
      // Clear both the fixed about-stats key and every RH-013 public event-export
      // Cache API key. The event-export server-core key is NOT the route URL:
      // publicJsonCacheUrl(eventExportPayloadCacheKey(...)) uses flamenode.internal.
      await caches.default.delete(new Request(url.origin + "/api/public/about-stats"));
      for (const cacheUrl of EVENT_EXPORT_CACHE_URLS) {
        await caches.default.delete(new Request(cacheUrl));
      }
      return new Response("ok");
    }
    if (url.pathname === "/__bench/exec") {
      try {
        const { list } = await request.json();
        const stmts = list.map((s) => env.DB.prepare(s.sql).bind(...s.params));
        const results = await env.DB.batch(stmts);
        if (!Array.isArray(results) || results.length !== stmts.length ||
            Array.from(results).some(result => result?.success !== true)) {
          throw new Error("invalid D1 fixture batch receipt");
        }
      } catch {
        return new Response("invalid D1 fixture batch", { status: 500 });
      }
      return new Response("ok");
    }
    if (url.pathname === "/__bench/r2") {
      const key = url.searchParams.get("key") ?? STATS_KEY;
      if (!key) return new Response("invalid r2 key", { status: 400 });
      if (request.method === "PUT") await env.BUCKET.put(key, await request.text());
      else if (request.method === "DELETE") await env.BUCKET.delete(key);
      else return new Response("Method Not Allowed", { status: 405, headers: { Allow: "PUT, DELETE" } });
      return new Response("ok");
    }
    if (url.pathname === "/__bench/script") {
      try {
        const { id, script } = await request.json();
        if (typeof id !== "string") throw new Error("bench invalid replay script id");
        scripts.set(id, snapshotReplayScript(script));
        return new Response("ok");
      } catch {
        return new Response("bench invalid replay registration", { status: 400 });
      }
    }
    const sid = request.headers.get("x-bench-script");
    const script = sid !== null ? scripts.get(sid) : null;
    if (sid !== null) scripts.delete(sid);
    if (sid !== null && !Array.isArray(script)) {
      return new Response("bench replay script missing", {
        status: 503,
        headers: { "x-bench-replay-complete": "0" },
      });
    }
    const [benchEnv, count, withInputs] = sid !== null
      ? replayEnv(requestEnv, script, ${authJsSession ? 'url.pathname === "/__bench/authjs/session"' : "false"})
      : counting(requestEnv);
    const evidence = () => {
      const stats = count();
      return {
        "x-bench-d1": String(stats.statements),
        "x-bench-returned-rows": String(stats.rowsReturned),
        "x-bench-query-rows": stats.perQueryRows.join(","),
        ...(sid !== null ? { "x-bench-replay-complete": stats.replayComplete ? "1" : "0" } : {}),
      };
    };
    const dispatch = async () => {
    if (url.pathname === "/__bench/noop") return new Response("ok");
    if (url.pathname === "/__bench/session") {
      const vars = {};
      const c = { req: { url: request.url, header: (n) => request.headers.get(n) ?? undefined }, env: benchEnv, set: (k, v) => { vars[k] = v; }, header() {} };
      await sm(c, async () => {});
      return Response.json({ state: vars.sessionState });
    }
    ${authJsSession ? 'if (url.pathname === "/__bench/authjs/session") return dispatchAuthJsSession(createUnmountedAuthRoutes, request, benchEnv);' : ""}
    return app.fetch(request, benchEnv, ctx);
    };
    const res = withInputs ? await withInputs(dispatch) : await dispatch();
    const out = new Response(res.body, res);
    for (const [name, value] of Object.entries(evidence())) out.headers.set(name, value);
    return out;
}
export default {
  async fetch(request, env, ctx) {
    const ordinal = ++identity.requests; // Includes every harness request, even rejected overlaps.
    if (activeRequest) {
      activeRequest.invalid = true;
      throw new Error("bench concurrent worker request");
    }
    replayInputs.assertIdle();
    const state = activeRequest = { invalid: false };
    try {
      ${operationModeKv ? 'const nativeResponse = await nativeKvProbe(request, env, ordinal, (req, bindings) => app.fetch(req, bindings, ctx));\n      const response = nativeResponse ?? await handleRequest(request, env, ctx);' : 'const response = await handleRequest(request, env, ctx);'}
      if (state.invalid) throw new Error("bench concurrent worker request");
      const out = new Response(response.body, response);
      out.headers.set("x-bench-build", BUILD_ID);
      out.headers.set("x-bench-request", String(ordinal));
      return out;
    } finally { activeRequest = null; }
  },
};
`;
}

function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    try { child.kill("SIGKILL"); } catch { /* child already exited */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const INSPECTOR_COMMAND_TIMEOUT_MS = 10_000;
const INSPECTOR_DISCOVERY_TIMEOUT_MS = 5_000;
const INSPECTOR_DISCOVERY_DEADLINE_MS = 30_000;
const INSPECTOR_HANDSHAKE_TIMEOUT_MS = 10_000;
const INSPECTOR_HANDSHAKE_DEADLINE_MS = 30_000;
const BENCHMARK_REQUEST_TIMEOUT_MS = 30_000;
const WORKER_EXIT_TIMEOUT_MS = 10_000;
// Report provenance commands run outside measured requests; a failed child cannot erase the receipts.
const DIAGNOSTIC_PROVENANCE_COMMAND_OPTIONS = { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 };

// Diagnostic admission limits, not application or provider size limits.
export const MAX_BENCHMARK_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_BENCHMARK_RESPONSE_CHUNKS = 65_536;

const benchmarkTypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const benchmarkByteChunkTag = Object.getOwnPropertyDescriptor(benchmarkTypedArrayPrototype, Symbol.toStringTag).get;
const benchmarkByteChunkLength = Object.getOwnPropertyDescriptor(benchmarkTypedArrayPrototype, "byteLength").get;

function discardBenchmarkBody(response) {
  try { void Promise.resolve(response?.body?.cancel?.()).catch(() => {}); } catch {}
}

export async function fetchWithDeadline(url, init = {}, options = {}) {
  const timeoutMs = options.timeoutMs ?? BENCHMARK_REQUEST_TIMEOUT_MS;
  const label = options.label ?? "benchmark request";
  const maxResponseBytes = options.maxResponseBytes ?? MAX_BENCHMARK_RESPONSE_BYTES;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > MAX_BENCHMARK_RESPONSE_BYTES) {
    throw new Error(label + " invalid response byte limit");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  const controller = new AbortController();
  let timedOut = false;
  let rejectDeadline;
  let request, response, reader;
  let complete = false;
  // Abort is cooperative: injected transports and nonstandard response bodies may
  // ignore the signal. Race both header acquisition and body drain against a
  // rejecting deadline so the advertised timeout remains a hard upper bound.
  const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
  const timer = schedule(() => {
    timedOut = true;
    const error = new Error(label + " timed out");
    controller.abort(error);
    rejectDeadline(error);
  }, timeoutMs);
  try {
    // Every measured/control request must observe exactly its first HTTP
    // response. Following a redirect would dispatch an unmeasured second
    // route (possibly outside the local Worker) in the same profile.
    request = Promise.resolve(fetchImpl(url, { ...init, redirect: "manual", signal: controller.signal }));
    response = await Promise.race([request, deadline]);
    if (timedOut) throw new Error(label + " timed out");
    const { status, statusText, redirected, headers: sourceHeaders } = response;
    if (redirected === true) {
      throw new Error("benchmark transport followed a redirect");
    }
    // Response construction coerces status (including defaulting undefined
    // to 200). Require the original direct HTTP receipt and snapshot its
    // metadata before draining a body supplied by a mutable adapter.
    if (redirected !== false || !Number.isInteger(status) || status < 200 || status > 599
      || !(sourceHeaders instanceof Headers)) {
      throw new Error("benchmark response has incomplete HTTP receipt");
    }
    const headers = new Headers(sourceHeaders);
    const drain = async () => {
      if (response.body === null) { complete = true; return Buffer.alloc(0); }
      reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const receipt = await reader.read();
        if (timedOut) throw new Error(label + " timed out");
        if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)
          || typeof receipt.done !== "boolean" || (receipt.done && receipt.value !== undefined)) {
          throw new Error("benchmark response has invalid stream receipt");
        }
        const { done, value } = receipt;
        if (done) { complete = true; break; }
        if (chunks.length === MAX_BENCHMARK_RESPONSE_CHUNKS) {
          throw new Error("benchmark response exceeds chunk limit");
        }
        // Use the native typed-array slots for the byte receipt and copy.
        // Adapter-supplied properties must not change the measured body.
        if (benchmarkByteChunkTag.call(value) !== "Uint8Array") {
          throw new Error("benchmark response has invalid byte chunk");
        }
        const length = benchmarkByteChunkLength.call(value);
        if (length > maxResponseBytes - total) {
          throw new Error("benchmark response exceeds byte limit");
        }
        const copy = Buffer.allocUnsafe(length);
        Uint8Array.prototype.set.call(copy, value);
        total += length;
        chunks.push(copy);
      }
      return Buffer.concat(chunks, total);
    };
    const bytes = await Promise.race([drain(), deadline]);
    if (timedOut) throw new Error(label + " timed out");
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.delete("transfer-encoding");
    return new Response(bytes.byteLength ? bytes : null, {
      status, statusText, headers,
    });
  } catch (error) {
    throw new Error(label + (timedOut ? " timed out" : " failed"), { cause: error });
  } finally {
    cancel(timer);
    if (reader) {
      if (!complete) {
        try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
      }
      try { reader.releaseLock(); } catch {}
    } else if (response && !complete) {
      discardBenchmarkBody(response);
    } else if (timedOut && request && !response) {
      // A late response cannot be used as evidence, even if abort was ignored.
      void request.then(discardBenchmarkBody, () => {});
    }
  }
}

export function requireBenchmarkInspectorUrl(targets, inspectorPort) {
  if (!Number.isSafeInteger(inspectorPort) || inspectorPort < 1 || inspectorPort > 65535 ||
      !Array.isArray(targets) || targets.length !== 1) {
    throw Error("ambiguous local inspector target");
  }
  const row = Object.getOwnPropertyDescriptor(targets, "0");
  const target = row && Object.hasOwn(row, "value") ? row.value : null;
  const property = target && typeof target === "object" && !Array.isArray(target)
    ? Object.getOwnPropertyDescriptor(target, "webSocketDebuggerUrl") : null;
  if (!property || !Object.hasOwn(property, "value") || typeof property.value !== "string") {
    throw Error("invalid local inspector target");
  }
  let url;
  try { url = new URL(property.value); } catch { throw Error("invalid local inspector target"); }
  if (url.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      (url.port || "80") !== String(inspectorPort) || url.username || url.password || url.hash) {
    throw Error("invalid local inspector target");
  }
  // Discovery was via the configured IPv4 loopback endpoint. Do not resolve
  // a returned hostname or connect to an alternate address family/listener.
  url.hostname = "127.0.0.1";
  return url.href;
}

export async function readBenchmarkInspectorDiscoveryDetail(inspectorPort, timeoutMs) {
  if (!Number.isSafeInteger(inspectorPort) || inspectorPort < 1 || inspectorPort > 65535) {
    throw Error("invalid local inspector port");
  }
  const response = await fetchWithDeadline("http://127.0.0.1:" + inspectorPort + "/json", {}, {
    timeoutMs, label: "inspector discovery", maxResponseBytes: 64 * 1024,
  });
  const rawBody = await response.text();
  const discoveryJson = rawBody.length > 1024 ? rawBody.slice(0, 1024) + "...(truncated)" : rawBody;
  try {
    requireBenchmarkControl(response, "inspector discovery");
    const parsed = JSON.parse(rawBody);
    const url = requireBenchmarkInspectorUrl(parsed, inspectorPort);
    return { url, discoveryJson, status: response.status };
  } catch (error) {
    if (error && typeof error === "object") {
      error.discoveryJson = discoveryJson;
      error.discoveryStatus = response.status;
    }
    throw error;
  }
}

export async function readBenchmarkInspectorDiscovery(inspectorPort, timeoutMs) {
  const { url } = await readBenchmarkInspectorDiscoveryDetail(inspectorPort, timeoutMs);
  return url;
}

export async function attachBenchmarkInspector(options) {
  const {
    inspectorPort,
    warmupFetch = null,
    discover = readBenchmarkInspectorDiscoveryDetail,
    createSocket,
    waitOpen = (sock, timeoutMs) => waitForInspectorOpen(sock, { timeoutMs }),
    createSession = (sock) => createInspectorSession(sock, { timeoutMs: commandTimeoutMs }),
    initSession = async () => {},
    assertWorkerRunning = () => {},
    getStderrTail = () => "",
    getLogTail = () => "",
    discoveryTimeoutMs = INSPECTOR_DISCOVERY_TIMEOUT_MS,
    discoveryDeadlineMs = INSPECTOR_DISCOVERY_DEADLINE_MS,
    handshakeTimeoutMs = INSPECTOR_HANDSHAKE_TIMEOUT_MS,
    handshakeDeadlineMs = INSPECTOR_HANDSHAKE_DEADLINE_MS,
    commandTimeoutMs = INSPECTOR_COMMAND_TIMEOUT_MS,
    retryDelayMs = 150,
    now = Date.now,
    sleepFn = sleep,
  } = options ?? {};

  const startedAt = now();
  let warmup = { status: "skipped", elapsedMs: 0 };
  let discoveryAttempts = 0;
  let discoveryElapsedMs = 0;
  let lastDiscoveryJson = null;
  let lastDiscoveryError = null;
  let handshakeAttempts = 0;
  let handshakeElapsedMs = 0;
  let lastHandshakeError = null;

  const formatFailure = (phase, error) => {
    const totalElapsedMs = Math.max(0, now() - startedAt);
    const warmupSummary = warmup.status === "skipped"
      ? "skipped"
      : warmup.status === "ok"
        ? `ok (${warmup.elapsedMs}ms)`
        : `error (${warmup.elapsedMs}ms: ${warmup.error})`;
    const jsonSummary = lastDiscoveryJson === null ? "(none)" : lastDiscoveryJson;
    const stderrTail = String(getStderrTail() ?? "").trim() || "(empty)";
    const logTail = String(getLogTail() ?? "").trim() || "(empty)";
    return [
      `could not attach to the workerd inspector (${phase}): ${error?.message ?? "no target"}`,
      `Diagnostics: totalElapsedMs=${totalElapsedMs} warmup=${warmupSummary} discoveryElapsedMs=${discoveryElapsedMs} discoveryAttempts=${discoveryAttempts} handshakeElapsedMs=${handshakeElapsedMs} handshakeAttempts=${handshakeAttempts}`,
      `/json: ${jsonSummary}`,
      `wrangler stderr tail:\n${stderrTail}`,
      `Log tail:\n${logTail}`,
    ].join("\n");
  };

  if (typeof warmupFetch === "function") {
    assertWorkerRunning();
    const warmupStart = now();
    try {
      await warmupFetch();
      warmup = { status: "ok", elapsedMs: Math.max(0, now() - warmupStart) };
    } catch (error) {
      warmup = { status: "error", elapsedMs: Math.max(0, now() - warmupStart), error: error?.message ?? String(error) };
    }
    assertWorkerRunning();
  }

  // Phase 1: Discovery has its own bounded deadline and 5s per-request timeout,
  // completely independent of the WebSocket handshake deadline.
  const discoveryStart = now();
  const discoveryDeadline = discoveryStart + discoveryDeadlineMs;
  let url = null;
  while (now() < discoveryDeadline) {
    assertWorkerRunning();
    discoveryAttempts += 1;
    const remaining = discoveryDeadline - now();
    const requestTimeout = Math.max(1, Math.min(discoveryTimeoutMs, remaining));
    try {
      const result = await discover(inspectorPort, requestTimeout);
      if (typeof result === "string") {
        url = result;
      } else {
        url = result.url;
        if (result.discoveryJson !== undefined) lastDiscoveryJson = result.discoveryJson;
      }
      break;
    } catch (error) {
      lastDiscoveryError = error;
      if (error && typeof error === "object" && error.discoveryJson !== undefined) {
        lastDiscoveryJson = error.discoveryJson;
      }
      const rem = discoveryDeadline - now();
      if (rem > 0) await sleepFn(Math.min(retryDelayMs, rem));
    }
  }
  discoveryElapsedMs = Math.max(0, now() - discoveryStart);
  if (!url) {
    throw new Error(formatFailure("discovery", lastDiscoveryError));
  }

  // Phase 2: WebSocket handshake and profiler init get their own separate deadline
  // starting after discovery completes, so slow discovery never starves handshake.
  const handshakeStart = now();
  const handshakeDeadline = handshakeStart + handshakeDeadlineMs;
  while (now() < handshakeDeadline) {
    assertWorkerRunning();
    handshakeAttempts += 1;
    let sock = null;
    let session = null;
    try {
      if (handshakeAttempts > 1) {
        const refreshRemaining = handshakeDeadline - now();
        if (refreshRemaining <= 0) break;
        const refreshTimeout = Math.max(1, Math.min(discoveryTimeoutMs, refreshRemaining));
        try {
          const refreshed = await discover(inspectorPort, refreshTimeout);
          if (typeof refreshed === "string") {
            url = refreshed;
          } else {
            url = refreshed.url;
            if (refreshed.discoveryJson !== undefined) lastDiscoveryJson = refreshed.discoveryJson;
          }
        } catch (refreshError) {
          if (refreshError && typeof refreshError === "object" && refreshError.discoveryJson !== undefined) {
            lastDiscoveryJson = refreshError.discoveryJson;
          }
        }
        assertWorkerRunning();
      }
      const remaining = handshakeDeadline - now();
      if (remaining <= 0) break;
      const attemptTimeout = Math.max(1, Math.min(handshakeTimeoutMs, remaining));
      sock = createSocket(url, attemptTimeout);
      if (typeof sock?.on === "function") sock.on("error", () => {});
      await waitOpen(sock, attemptTimeout);
      session = createSession(sock);
      await initSession(session);
      assertWorkerRunning();
      handshakeElapsedMs = Math.max(0, now() - handshakeStart);
      return {
        socket: sock,
        session,
        diagnostics: {
          totalElapsedMs: Math.max(0, now() - startedAt),
          warmup,
          discoveryElapsedMs,
          discoveryAttempts,
          discoveryJson: lastDiscoveryJson,
          handshakeElapsedMs,
          handshakeAttempts,
          url,
        },
      };
    } catch (error) {
      lastHandshakeError = error;
      if (session) {
        try { session.close(new Error("inspector connection attempt failed")); } catch {}
      }
      try { sock?.terminate?.(); } catch {}
      assertWorkerRunning();
      const rem = handshakeDeadline - now();
      if (rem > 0) await sleepFn(Math.min(retryDelayMs, rem));
    }
  }
  handshakeElapsedMs = Math.max(0, now() - handshakeStart);
  throw new Error(formatFailure("handshake", lastHandshakeError));
}

export function waitForInspectorOpen(socket, options = {}) {
  const timeoutMs = options.timeoutMs ?? INSPECTOR_COMMAND_TIMEOUT_MS;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const remove = (name, handler) => {
      if (typeof socket.off === "function") socket.off(name, handler);
      else socket.removeListener(name, handler);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cancel(timer);
      remove("open", onOpen);
      remove("error", onError);
      remove("close", onClose);
      if (error) reject(error);
      else resolve();
    };
    const onOpen = () => finish();
    const onError = () => finish(new Error("inspector WebSocket open failed"));
    const onClose = () => finish(new Error("inspector WebSocket closed before open"));
    socket.once("open", onOpen);
    socket.once("error", onError);
    socket.once("close", onClose);
    timer = schedule(() => finish(new Error("inspector WebSocket open timed out")), timeoutMs);
    if (socket.readyState === 1) finish();
  });
}

export function createInspectorSession(socket, options = {}) {
  const timeoutMs = options.timeoutMs ?? INSPECTOR_COMMAND_TIMEOUT_MS;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  let closedError = null;
  const terminate = () => {
    try {
      if (typeof socket.terminate === "function") socket.terminate();
      else if (typeof socket.close === "function") socket.close();
    } catch { /* transport is already closing */ }
  };
  const invalidate = (reason, terminateSocket = false) => {
    if (!closed) {
      closed = true;
      closedError = reason instanceof Error ? reason : new Error("inspector transport failed");
      for (const entry of pending.values()) {
        cancel(entry.timer);
        entry.reject(closedError);
      }
      pending.clear();
    }
    if (terminateSocket) terminate();
  };
  const onMessage = (raw) => {
    let message;
    try {
      const payload = typeof raw === "string"
        ? raw
        : Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      message = JSON.parse(payload);
    } catch {
      invalidate(new Error("inspector returned malformed JSON"), true);
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      invalidate(new Error("inspector returned malformed message"), true);
      return;
    }
    // JSON-RPC 2.0: any message carrying a `method` is an event or server
    // request/echo, never a response to our pending command `id`.
    if (typeof message.method === "string") return;
    if (!Object.prototype.hasOwnProperty.call(message, "id")) {
      invalidate(new Error("inspector returned an uncorrelated message"), true);
      return;
    }
    if (!Number.isSafeInteger(message.id) || message.id < 1) {
      invalidate(new Error("inspector returned an invalid response id"), true);
      return;
    }
    const entry = pending.get(message.id);
    if (!entry) {
      // Wrangler's InspectorProxyWorker sends internal CDP commands using
      // #runtimeMessageCounter = 1e8 (nextCounter() => 100_000_001+) and
      // forwards their replies to attached DevTools clients. Ignore those
      // proxy-range replies while still failing closed on client-range IDs.
      if (message.id > 100_000_000 && nextId < 100_000_000) return;
      invalidate(new Error("inspector returned an unexpected response id"), true);
      return;
    }
    pending.delete(message.id);
    cancel(entry.timer);
    entry.resolve(message);
  };
  const onError = () => invalidate(new Error("inspector WebSocket transport error"));
  const onClose = () => invalidate(new Error("inspector WebSocket closed"));
  socket.on("message", onMessage);
  socket.on("error", onError);
  socket.on("close", onClose);
  return {
    call(method, params = {}) {
      if (closed) return Promise.reject(closedError ?? new Error("inspector session is closed"));
      if (socket.readyState !== 1) {
        const error = new Error("inspector WebSocket is not open");
        invalidate(error, true);
        return Promise.reject(error);
      }
      if (typeof method !== "string" || method.length === 0) {
        return Promise.reject(new Error("inspector method is invalid"));
      }
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = schedule(() => invalidate(new Error("inspector " + method + " timed out"), true), timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          socket.send(JSON.stringify({ id, method, params }), (error) => {
            if (error && pending.has(id)) invalidate(new Error("inspector " + method + " send failed"), true);
          });
        } catch {
          invalidate(new Error("inspector " + method + " send failed"), true);
        }
      });
    },
    close(reason) { invalidate(reason ?? new Error("inspector session closed"), true); },
    get pendingCount() { return pending.size; },
    get closed() { return closed; },
  };
}

export function waitForChildExit(child, options = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const timeoutMs = options.timeoutMs ?? WORKER_EXIT_TIMEOUT_MS;
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const remove = (name, handler) => {
      if (typeof child.off === "function") child.off(name, handler);
      else child.removeListener(name, handler);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cancel(timer);
      remove("exit", onExit);
      remove("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onExit = () => finish();
    const onError = () => finish(new Error("worker child process error"));
    child.once("exit", onExit);
    child.once("error", onError);
    timer = schedule(() => finish(new Error("worker child exit timed out")), timeoutMs);
    if (child.exitCode !== null || child.signalCode !== null) finish();
  });
}


export function replayEvidenceMismatch(rec, headers) {
  // Successful replay recording rejects failed provider calls. Therefore each
  // attempted D1 statement must have exactly one nonnegative result-row count.
  // Matching malformed receipts cannot qualify merely because both sides agree.
  const validCount = value => Number.isSafeInteger(value) && value >= 0;
  const vector = rec?.d1PerQueryRows;
  if (!validCount(rec?.d1) || !validCount(rec?.d1RowsReturned) ||
      !Array.isArray(vector) || vector.length !== rec.d1) return true;
  let total = 0;
  for (let i = 0; i < vector.length; i++) {
    if (!Object.hasOwn(vector, i) || !validCount(vector[i]) ||
        vector[i] > Number.MAX_SAFE_INTEGER - total) return true;
    total += vector[i];
  }
  if (total !== rec.d1RowsReturned) return true;
  const observedStatements = headers.get("x-bench-d1");
  const observedRows = headers.get("x-bench-returned-rows");
  const observedVector = headers.get("x-bench-query-rows");
  return headers.get("x-bench-replay-complete") !== "1" ||
    observedStatements === null || observedStatements !== String(rec.d1) ||
    observedRows === null || observedRows !== String(rec.d1RowsReturned) ||
    observedVector === null || observedVector !== rec.d1PerQueryRows.join(",");
}

export function requireBenchmarkControl(response, operation) {
  // Control endpoints acknowledge a completed operation with HTTP 200.
  // Partial or followed receipts must not advance request provenance.
  if (response?.ok !== true || response.status !== 200) {
    throw new Error("benchmark " + operation + " failed: HTTP " + (response?.status ?? "unknown"));
  }
  if (response.redirected !== false || typeof response.headers?.has !== "function"
    || response.headers.has("content-range") !== false) {
    throw new Error("benchmark " + operation + " failed: incomplete control receipt");
  }
}

// Plain-text control endpoints must acknowledge completion, not just return 2xx.
// Consume the complete receipt before registering a measured request.
export async function requireBenchmarkOkReceipt(response, operation) {
  requireBenchmarkControl(response, operation);
  if (response.status !== 200 || await response.text() !== "ok") {
    throw new Error("benchmark " + operation + " failed: invalid control receipt");
  }
}

// Both independent resources must be released, even when the first close
// fails. Preserve the first failure if both fail (including non-Error throws).
export async function closeBenchmarkResources(first, second) {
  try {
    await first();
  } catch (error) {
    try { await second(); } catch {}
    throw error;
  }
  await second();
}

// Before spawning workerd, ownership of both temporary directories stays
// here. Transfer the worker directory only after initialization succeeds.
export async function prepareWranglerWorkspace(mig, makeWorkDir, initialize,
  removeDir = dir => fs.rmSync(dir, { recursive: true, force: true })) {
  let workDir;
  try {
    workDir = makeWorkDir();
    const prepared = await initialize(workDir);
    await removeDir(mig.workspace);
    return { workDir, prepared };
  } catch (error) {
    try {
      await closeBenchmarkResources(() => removeDir(mig.workspace),
        () => workDir === undefined ? undefined : removeDir(workDir));
    } catch {}
    throw error;
  }
}

// Observe native process creation without warming the worker application.
// Keep the error listener for the child's lifetime, including after spawn.
export function observeWorkerChild(child) {
  let failure;
  let stopping = false;
  const unexpectedExit = (code, signal) => {
    failure ??= new Error(`wrangler dev is not running: unexpected exit (code=${code}, signal=${signal})`);
  };
  child.once("exit", (code, signal) => {
    if (!stopping) unexpectedExit(code, signal);
  });
  const started = new Promise((resolve, reject) => {
    const onSpawn = () => resolve();
    child.once("spawn", onSpawn);
    child.on("error", error => {
      failure ??= error;
      child.removeListener("spawn", onSpawn);
      reject(failure);
    });
  });
  const assertNoError = () => {
    if (failure) throw failure;
  };
  return {
    started,
    assertNoError,
    beginStop() {
      if (stopping) return;
      // The exit fields may be set before a listener observes the event.
      if (child.exitCode !== null || child.signalCode !== null) {
        unexpectedExit(child.exitCode, child.signalCode);
      }
      stopping = true;
    },
    assertRunning() {
      assertNoError();
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
        throw new Error("wrangler dev is not running");
      }
    },
  };
}

// Keep exactly the largest diagnostic tail used below, across cold restarts.
export function appendWorkerLogTail(tail, chunk) {
  return (tail + chunk).slice(-1500);
}

async function createWranglerTarget(plan, opts) {
  const require = createRequire(path.join(REPO_ROOT, "package.json"));
  const wranglerBin = path.join(path.dirname(require.resolve("wrangler/package.json")), "bin", "wrangler.js");
  const mig = await materializeMigrations();
  let build = 0;
  const { workDir, prepared: { state, toml, workerPath } } = await prepareWranglerWorkspace(mig,
    () => fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-api-bench-")),
    workDir => {
      const state = path.join(workDir, "state");
      const toml = path.join(workDir, "wrangler.toml");
      fs.writeFileSync(toml, [
        'name = "flamenode-api-bench-local"',
        'main = "worker.mjs"',
        'compatibility_date = "2025-01-09"',
        'compatibility_flags = ["nodejs_compat"]',
        "",
        "[vars]",
        `BUILD_COMMIT_SHA = "${"a".repeat(40)}"`,
        `WORKER_ADMIN_TOKEN = "${plan.adminToken}"`,
        `NEXT_PUBLIC_SITE_URL = "${SITE_URL}"`,
        'ADMIN_SPREADSHEET_ENABLED = "1"',
        'AUTH_SECRET = "bench-auth-secret"',
        "",
        "[[d1_databases]]",
        'binding = "DB"',
        'database_name = "flamenode_db"',
        'database_id = "00000000-0000-0000-0000-000000000000"',
        `migrations_dir = ${JSON.stringify(mig.outputDir.replaceAll("\\", "/"))}`,
        "",
        "[[r2_buckets]]",
        'binding = "BUCKET"',
        'bucket_name = "flamenode-bench-local"',
        "",
        ...(opts.operationModeKv === true ? [
          "[[kv_namespaces]]",
          'binding = "KV"',
          'id = "00000000000000000000000000000001"',
          "",
        ] : []),
      ].join("\n"));
      const workerPath = path.join(workDir, "worker.mjs");
      fs.writeFileSync(workerPath, workerSource(`b${build}`, null, { operationModeKv: opts.operationModeKv === true, authJsSession: plan.authJsSession === true }));

      const apply = spawnSync(process.execPath, [wranglerBin, "d1", "migrations", "apply", "flamenode_db", "--local", "--config", toml, "--persist-to", state], {
        cwd: workDir, encoding: "utf8", timeout: 120_000,
      });
      if (apply.status !== 0) {
        throw new Error("local D1 migration apply failed:\\n" + (apply.stdout ?? "") + "\\n" + (apply.stderr ?? ""));
      }
      return { state, toml, workerPath };
    });

  const base = `http://127.0.0.1:${opts.port}`;
  let child, workerObservation, ws = null, inspectorSession = null;
  let log = "";
  let stderrLog = "";
  const assertWorkerRunning = () => workerObservation.assertRunning();
  const startWorker = async () => {
    child = spawn(process.execPath, [wranglerBin, "dev", "--local", "--config", toml, "--persist-to", state, "--port", String(opts.port), "--ip", "127.0.0.1", "--inspector-port", String(opts.inspectorPort)], { cwd: workDir, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
    workerObservation = observeWorkerChild(child);
    child.stdout?.on("data", (d) => { log = appendWorkerLogTail(log, d); });
    child.stderr?.on("data", (d) => {
      log = appendWorkerLogTail(log, d);
      stderrLog = appendWorkerLogTail(stderrLog, d);
    });
    await workerObservation.started;
    assertWorkerRunning();
  };
  const stopWorker = () => closeBenchmarkResources(async () => {
    workerObservation?.beginStop();
    if (inspectorSession) {
      inspectorSession.close(new Error("benchmark worker stopping"));
      inspectorSession = null;
    }
    try { ws?.terminate(); } catch { /* already closed */ }
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = waitForChildExit(child, { timeoutMs: WORKER_EXIT_TIMEOUT_MS });
    killTree(child);
    try {
      await exited;
    } catch {
      try { child.kill("SIGKILL"); } catch { /* child already exited */ }
      await waitForChildExit(child, { timeoutMs: 5_000 }).catch(() => {});
      if (child.exitCode === null && child.signalCode === null) {
        throw new Error("benchmark worker did not exit after forced termination");
      }
    }
  }, () => workerObservation?.assertNoError());
  const cleanup = () => closeBenchmarkResources(stopWorker, async () => {
    await sleep(1500);
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
    workerObservation?.assertNoError();
  });

  const requests = createBenchmarkRequestTracker();
  const ping = async (want) => {
    try {
      const response = await fetchWithDeadline(base + "/__bench/ping", {}, {
        timeoutMs: 2_000, label: "worker readiness ping",
      });
      await requireBenchmarkOkReceipt(response, "readiness ping");
      return requests.anchor(response, "readiness ping", want);
    } catch { return null; }
  };
  const waitBuild = async (want, ms = 60000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        throw new Error("wrangler dev exited before serving build " + want + ". Log tail:\\n" + log.slice(-1500));
      }
      assertWorkerRunning();
      const observedBuild = await ping(want);
      assertWorkerRunning();
      if (observedBuild?.workerBuild === want) return;
      await sleep(150);
    }
    throw new Error("wrangler dev did not serve build " + want + " within " + ms + "ms. Log tail:\\n" + log.slice(-1500));
  };

  try {
    await startWorker();
    await waitBuild("b0");
  } catch (error) {
    try { await cleanup(); } catch {}
    throw error;
  }

  const post = async (p, body, method = "POST") => {
    assertWorkerRunning();
    const response = await fetchWithDeadline(base + p, { method, body }, {
      timeoutMs: BENCHMARK_REQUEST_TIMEOUT_MS, label: "benchmark control " + method + " " + p,
    });
    assertWorkerRunning();
    // A successful control response must belong to the currently selected build.
    requireBenchmarkControl(response, "control " + method + " " + p);
    requests.accept(response, "control " + method + " " + p, `b${build}`);
    return response;
  };
  try {
  const exec = async (list) => {
    for (let i = 0; i < list.length; i += 40) {
      const res = await post("/__bench/exec", json({ list: list.slice(i, i + 40) }));
      await requireBenchmarkOkReceipt(res, "exec");
    }
  };
  await exec(SEED(plan.adminToken));

  // CPU source: V8 sampling profiler on the workerd inspector (ws), one
  // Profiler.start/stop pair around each request. CPU = sum of sample deltas that
  // are not "(idle)" (I/O waits excluded). Sampling interval bounds the resolution.
  // NOTE: workerd's own span cpu_time_ms is NOT used: in wrangler dev --local it
  // reports 0 even for a multi-second synchronous burn (see clockCalibration).
  const WebSocket = createRequire(require.resolve("wrangler/package.json"))("ws");
  const SAMPLING_US = opts.samplingUs;
  const call = (method, params = {}) => {
    if (!inspectorSession) return Promise.reject(new Error("inspector is not connected"));
    return inspectorSession.call(method, params);
  };
  const connect = async ({ warmup = true } = {}) => {
    if (inspectorSession) {
      inspectorSession.close(new Error("inspector reconnect"));
      inspectorSession = null;
    }
    try { ws?.terminate(); } catch { /* already closed */ }
    ws = null;
    const attached = await attachBenchmarkInspector({
      inspectorPort: opts.inspectorPort,
      warmupFetch: warmup ? () => ping(`b${build}`) : null,
      createSocket: (url, handshakeTimeout) => new WebSocket(url, {
        followRedirects: false,
        handshakeTimeout,
      }),
      initSession: async (session) => {
        requireInspectorResult(await session.call("Profiler.enable"), "Profiler.enable", { allowEmptyResult: true });
        requireInspectorResult(
          await session.call("Profiler.setSamplingInterval", { interval: SAMPLING_US }),
          "Profiler.setSamplingInterval",
          { allowEmptyResult: true },
        );
      },
      assertWorkerRunning,
      getStderrTail: () => stderrLog.slice(-1000),
      getLogTail: () => log.slice(-1000),
    });
    ws = attached.socket;
    inspectorSession = attached.session;
    return attached.diagnostics;
  };
  await connect({ warmup: true });

  // The sampler on this host does not tick every SAMPLING_US. Retain the
  // largest per-profile sampling uncertainty (requested interval or largest
  // observed sample delta, idle or non-idle, plus the uncovered tail) across measured requests.
  // This is conservative under the existing sampling model, not proof of actual CPU.
  let quantumMs = SAMPLING_US / 1000;
  let countQuantum = false;
  let scriptSeq = 0;
  const run = async (spec, rec = null, firstBuild = null) => {
    assertWorkerRunning();
    if (spec.operationModeKv === true && (opts.operationModeKv !== true || rec !== null ||
      spec.path !== "/api/operation-mode/banner" || spec.method !== "GET")) throw new Error("bench native KV request must use the local non-replay banner lane");
    const headers = benchmarkRequestHeaders(spec);
    if (rec && firstBuild !== null) headers.set("x-bench-script", "cold");
    else if (rec) {
      const id = `s${(scriptSeq += 1)}`;
      const reg = await post("/__bench/script", json({ id, script: snapshotReplayScript(rec.script) }));
      await requireBenchmarkOkReceipt(reg, "script upload");
      headers.set("x-bench-script", id);
    }
    requireInspectorResult(await call("Profiler.start"), "Profiler.start", { allowEmptyResult: true });
    let res, requestProvenance, buf, stopResult;
    try {
      res = await fetchWithDeadline(base + spec.path, {
        method: spec.method, headers, body: spec.body,
        ...(spec.expectAuthJsSession != null ? { redirect: "manual" } : {}),
      }, {
        timeoutMs: BENCHMARK_REQUEST_TIMEOUT_MS, label: "measured benchmark request",
      });
      // Explicit cold starts retain the independent first-request diagnostic,
      // while ordinary measurements require an established consecutive anchor.
      requestProvenance = firstBuild !== null
        ? requests.anchor(res, "measured benchmark request", `b${build}`)
        : requests.accept(res, "measured benchmark request", `b${build}`);
      buf = await res.arrayBuffer();
    } finally {
      stopResult = requireInspectorResult(await call("Profiler.stop"), "Profiler.stop");
    }
    await requireBenchmarkInspectorIdentity(call, requestProvenance);
    const profileSummary = summarizeMeasuredCpuProfile(stopResult.profile, SAMPLING_US);
    // Publish the sampling uncertainty only after the entire profile has validated.
    if (countQuantum && profileSummary.resolutionMs > quantumMs) quantumMs = profileSummary.resolutionMs;
    // Receipt retrieval and large raw-value hashing are deliberately AFTER Profiler.stop.
    let nativeKv = null;
    if (spec.operationModeKv === true) {
      const ordinal = requestProvenance.requestOrdinal;
      const response = await post("/__bench/operation-mode-kv-receipt?request=" + ordinal, undefined, "GET");
      requireBenchmarkControl(response, "operation-mode-kv-receipt");
      const receiptProvenance = benchmarkControlProvenance(response, "operation-mode-kv-receipt");
      if (receiptProvenance.workerBuild !== requestProvenance.workerBuild
        || receiptProvenance.requestOrdinal !== ordinal + 1) {
        throw new Error("bench native KV receipt worker provenance mismatch");
      }
      const evidence = await response.json();
      nativeKv = { ...evidence, workerBuild: requestProvenance.workerBuild, requestOrdinal: ordinal,
        receiptWorkerBuild: receiptProvenance.workerBuild, receiptRequestOrdinal: receiptProvenance.requestOrdinal,
        body: Buffer.from(buf).toString("utf8"),
        cacheControl: res.headers.get("cache-control"), contentType: res.headers.get("content-type") };
    }
    const d1 = nativeKv ? nativeKv.d1 : res.headers.has("x-bench-d1") ? Number(res.headers.get("x-bench-d1")) : rec ? null : 0;
    const rows = (res.headers.get("x-bench-query-rows") || "").split(",").filter(Boolean).map(Number);
    assertWorkerRunning();
    return {
      status: res.status, bytes: buf.byteLength,
      ...(nativeKv ? { nativeKv, workerBuild: requestProvenance.workerBuild } : {}),
      d1,
      d1RowsReturned: res.headers.has("x-bench-returned-rows")
        ? Number(res.headers.get("x-bench-returned-rows")) : null,
      d1PerQueryRows: rows,
      replayRowsMismatch: rec ? replayEvidenceMismatch(rec, res.headers) : false,
      cacheState: res.headers.get("x-flamenode-cache"),
      bodyHash: createHash("sha256").update(Buffer.from(buf)).digest("hex"),
      ...(hasResponseExpectation(spec) ? { responseBodyMismatch: benchmarkResponseMismatch(spec, buf, res.headers, d1, rows) || sessionTransportReceiptMismatch(spec, res.headers) || authJsSessionTransportReceiptMismatch(spec, res.headers) || (rec != null && rec.responseBodyMismatch !== false) } : {}),
      cpuMs: profileSummary.busyMs,
      replayStatusMismatch: rec ? rec.status !== res.status : false,
      isFirstIsolateRequest: firstBuild !== null
        && res.headers.get("x-bench-build") === firstBuild
        && res.headers.get("x-bench-request") === "1",
      coldGeneration: firstBuild,
      requestOrdinal: requestProvenance.requestOrdinal,
    };
  };

  // Calibration: the profiler must track a known synchronous burn, and we record that
  // workerd's own cpu_time_ms span attribute does not (kept as evidence for the doc).
  const calibration = [];
  for (const iters of [0, 2_000_000, 20_000_000]) {
    const t0 = performance.now();
    const r = await run({ method: "GET", path: `/__bench/burn?iters=${iters}` });
    calibration.push({ route: "burn", iters, clientWallMs: Math.round(performance.now() - t0), profilerBusyMs: requireCalibrationCpuMs(r) });
  }
  // Local D1 simulator cost per trivial read (production D1 is a remote call: its wait is not CPU).
  for (const n of [1, 8]) {
    const runs = [];
    for (let k = 0; k < 5; k += 1) runs.push(requireCalibrationCpuMs(await run({ method: "GET", path: `/__bench/cache-delete?n=${n}` })));
    calibration.push({ route: "cache-api-deletes", n, profilerBusyMsMax: Number(Math.max(...runs).toFixed(2)), profilerBusyMsMin: Number(Math.min(...runs).toFixed(2)) });
  }
  for (const n of [1, 17]) {
    const runs = [];
    for (let k = 0; k < 5; k += 1) runs.push(requireCalibrationCpuMs(await run({ method: "GET", path: `/__bench/d1?n=${n}` })));
    calibration.push({ route: "d1-trivial-reads", n, profilerBusyMsMax: Number(Math.max(...runs).toFixed(2)), profilerBusyMsMin: Number(Math.min(...runs).toFixed(2)) });
  }

  // A broken/stalled V8 inspector can report 0ms for every route. Validate
  // synchronous calibration BEFORE accepting any route CPU measurements.
  validateCpuProfilerCalibration(calibration);
  quantumMs = SAMPLING_US / 1000;
  countQuantum = true;

  return {
    calibration,
    name: "wrangler",
    supportsCacheApi: true,
    get resolutionMs() { return quantumMs; },
    digits: 2,
    cpuSource: wranglerProfilerSource(SAMPLING_US),
    supportsCold: true,
    diagnosticToolVersionReceipt: () => spawnSync(process.execPath, [wranglerBin, "--version"], DIAGNOSTIC_PROVENANCE_COMMAND_OPTIONS),
    ...(opts.operationModeKv === true ? {
      seedOperationModeKv: async (fixture, { reset = true } = {}) => {
        const response = await post("/__bench/operation-mode-kv-seed?reset=" + (reset ? "1" : "0"), fixture.raw, "PUT");
        requireBenchmarkControl(response, "operation-mode-kv-seed");
        const provenance = benchmarkControlProvenance(response, "operation-mode-kv-seed");
        const receipt = await response.json();
        const expectedSha = createHash("sha256").update(fixture.raw, "utf8").digest("hex");
        if (receipt.bytes !== fixture.bytes || receipt.sha256 !== expectedSha || receipt.reset !== reset) {
          throw new Error("bench KV seed receipt mismatch");
        }
        return { ...receipt, ...provenance };
      },
    } : {}),
    setR2: async (body, key = STATS_KEY) => {
      const q = `/__bench/r2?key=${encodeURIComponent(key)}`;
      const response = body == null
        ? await post(q, undefined, "DELETE")
        : await post(q, body, "PUT");
      await requireBenchmarkOkReceipt(response, "r2");
    },
    exec,
    clearCache: async () => {
      await requireBenchmarkOkReceipt(await post("/__bench/cache-clear"), "cache-clear");
    },
    record: async () => null,
    run,
    runFirstRequest: async (spec, rec) => {
      try {
        await stopWorker();
        const generation = `b${++build}`;
        fs.writeFileSync(workerPath, workerSource(generation, rec?.script ?? null, { operationModeKv: opts.operationModeKv === true, authJsSession: plan.authJsSession === true }));
        await startWorker(); // Await process creation, not an application request.
        // The first fetch creates workerd's execution context. Inspector attach
        // must not warm it with a ping, script upload or Runtime.evaluate probe.
        await connect({ warmup: false });
        return { ...await run(spec, rec, generation), coldProcessId: child.pid };
      } catch (error) {
        try { await cleanup(); } catch {}
        throw error;
      }
    },
    reload: async () => {
      try {
        build += 1;
        fs.writeFileSync(workerPath, workerSource("b" + build, null, { operationModeKv: opts.operationModeKv === true, authJsSession: plan.authJsSession === true }));
        await waitBuild("b" + build);
        await connect({ warmup: true });
      } catch (error) {
        try { await cleanup(); } catch {}
        throw error;
      }
    },
    toolVersions: () => readOperationModeKvCommand(() => spawnSync(process.execPath, [wranglerBin, "--version"], DIAGNOSTIC_PROVENANCE_COMMAND_OPTIONS), value => value.length > 0 && Buffer.byteLength(value, "utf8") <= 64 * 1024),
    close: cleanup,
  };
  } catch (error) {
    try { await cleanup(); } catch {}
    throw error;
  }
}

// --------------------------------------------------------------------- runner
function tag(prefix, n) { return `${prefix}${n.toString(36)}`; }

function benchmarkFixtureReceiptMismatch(spec, result) {
  const expected = spec.fixtureReceipt;
  if (expected == null) return false;
  return result.d1 !== expected.expectedD1Statements ||
    result.d1RowsReturned !== expected.expectedD1RowsReturned ||
    !Array.isArray(result.d1PerQueryRows) ||
    JSON.stringify(result.d1PerQueryRows) !== JSON.stringify(expected.expectedD1PerQueryRows);
}

export async function runScenario(target, sc, opts, state, samples = [], warmups = null, retainBaselineBodyHash = false) {
  const note = (kind, spec, r, cpuMs, destination = samples) => destination.push({
    kind, cpuMs, status: r.status, bytes: r.bytes, d1: r.d1, d1RowsReturned: r.d1RowsReturned, d1PerQueryRows: r.d1PerQueryRows, cacheState: r.cacheState ?? null,
    // Generic warmup receipt collection must not opt into native baseline body digests.
    ...(retainBaselineBodyHash ? { bodyHash: r.bodyHash ?? null } : {}),
    ...(spec.fixtureReceipt ? { fixtureReceipt: spec.fixtureReceipt } : {}),
    unexpected: !spec.expect.includes(r.status) || r.replayStatusMismatch === true || r.replayRowsMismatch === true || (spec.expectCache != null && r.cacheState !== spec.expectCache) || r.bodyReuseMismatch === true || r.responseBodyMismatch === true || (hasResponseExpectation(spec) && r.responseBodyMismatch !== false) || benchmarkFixtureReceiptMismatch(spec, r),
  });
  for (const kind of ["normal", "limit", "invalid"]) {
    const pk = sc.prepareKind?.[kind];
    if (pk?.r2 !== undefined) await target.setR2(pk.r2);
    for (const [key, body] of Object.entries(pk?.r2Objects ?? {})) await target.setR2(body, key);
    const make = sc.kinds[kind];
    const runTag = tag("k", ++state.tagSeq);
    for (let i = 0; i < opts.warmup; i += 1) {
      const spec = make(i, `${runTag}w`);
      if (spec.setup) await target.exec(spec.setup);
      if (spec.clearCache) await target.clearCache?.();
      const r = await target.run(spec, await target.record(spec));
      if (warmups) note(kind, spec, r, r.cpuMs, warmups);
    }
    for (let i = 0; i < opts.samples; i += 1) {
      const spec = make(i, runTag);
      if (spec.setup) await target.exec(spec.setup);
      if (spec.clearCache) await target.clearCache?.();
      const r = await target.run(spec, await target.record(spec));
      note(kind, spec, r, r.cpuMs);
    }
  }
  if (target.supportsCacheApi && sc.warmModes) {
    for (const [kind, mode] of Object.entries(sc.warmModes)) {
      const measure = async (sampleIndex, destination) => {
        const spec = { method: "GET", path: mode.path, headers: rh013Ip(), expect: [200], expectCache: mode.expectCache };
        if (sampleIndex === 0) {
          const seed = rh013Seed();
          if (seed.length) await target.exec(seed);
        }
        if (namedWarmReloadsWorker(kind)) await target.reload(); // realtime micro-cache is isolate-local
        else await target.clearCache();
        // Capture replay scripts before priming so the measured request follows immediately.
        const primeRecord = await target.record(spec);
        const measuredRecord = await target.record(spec);
        const primed = await target.run(spec, primeRecord);
        if (primed.status !== 200) throw new Error(`RH-013 ${kind} prime returned ${primed.status}`);
        // A successful HTTP status alone cannot certify that the prime executed
        // the recorded request. Reject a bad prime before using its body as the
        // reference, even when this is a discarded warmup. The prime may be a
        // cache MISS; only the measured request has mode.expectCache.
        if (primed.replayStatusMismatch !== false || primed.replayRowsMismatch !== false
          || primed.responseBodyMismatch === true || primed.bodyReuseMismatch === true
          || !Number.isFinite(primed.cpuMs) || primed.cpuMs < 0
          || (mode.verifyBodyReuse && !(typeof primed.bodyHash === "string" && /^[a-f0-9]{64}$/.test(primed.bodyHash)))) {
          throw new Error(`RH-013 ${kind} invalid prime evidence`);
        }
        // A discarded pair must exercise the same named reuse path as a sample.
        // A 1.1s gap guarantees generated_at advances while staying inside the
        // 15s isolate-cache TTL; byte-identical output proves realtime reuse.
        await sleep(kind === "scheduled-warm" ? 25 : 1100);
        const measured = await target.run(spec, measuredRecord);
        if (mode.verifyBodyReuse) measured.bodyReuseMismatch = measured.bodyReuseMismatch === true || measured.bodyHash !== primed.bodyHash;
        if (destination) note(kind, spec, measured, measured.cpuMs, destination);
      };
      for (let i = 0; i < opts.warmup; i += 1) await measure(i, warmups);
      for (let i = 0; i < opts.samples; i += 1) {
        process.stderr.write(`measuring RH-013 ${kind} ${i + 1}/${opts.samples}\\r`);
        await measure(i + opts.warmup, samples);
      }
      process.stderr.write("\\n");
    }
  }
  return samples;
}

async function measureWarmScenario(target, scenario, opts, state) {
  process.stderr.write("measuring " + scenario.id + " ...\n");
  const standardWarmupReceipts = [];
  const samples = await runScenario(target, scenario, opts, state, [], standardWarmupReceipts);
  return {
    id: scenario.id, title: scenario.title, runtimeClass: scenario.runtimeClass, samples, standardWarmupReceipts,
    expectedWarmKinds: Object.keys(scenario.warmModes ?? {}),
  };
}

/**
 * Run the mandatory BASELINE first. A failed quiet-host gate records every
 * remaining selected scenario as not measured and avoids route/cold work.
 */
export async function runWarmCampaign(target, scenarios, opts, state = { tagSeq: 0 }) {
  const executionOrder = baselineFirstExecutionOrder(scenarios);
  const [baselineScenario, ...remainingScenarios] = executionOrder;
  const baselineResult = await measureWarmScenario(target, baselineScenario, opts, state);
  const baselinePreflightResolutionMs = target.resolutionMs;
  const preflight = evaluateBaselinePreflight(baselineResult, {
    resolutionMs: baselinePreflightResolutionMs,
    standardWarmupCount: opts.warmup,
    measuredCount: opts.samples,
  });
  const results = [baselineResult];
  if (preflight.stopReason) {
    for (const scenario of remainingScenarios) {
      results.push(createUnmeasuredScenarioResult(scenario, preflight.stopReason));
    }
  } else {
    for (const scenario of remainingScenarios) {
      results.push(await measureWarmScenario(target, scenario, opts, state));
    }
  }
  const inventoryOrder = new Map(scenarios.map((scenario, index) => [scenario.id, index]));
  results.sort((a, b) => inventoryOrder.get(a.id) - inventoryOrder.get(b.id));
  return {
    results,
    baselineGateStopReason: preflight.stopReason,
    baselinePreflightResolutionMs,
    executionOrder: executionOrder.map(scenario => scenario.id),
  };
}

/**
 * One new local Worker process per measured request. Replay inputs are prepared
 * before startup; inspector attachment makes no application request. The
 * response must attest the new generation and request ordinal 1. Older targets
 * without this lifecycle remain post-reload diagnostics, never cold acceptance.
 * Local measurements are not deployed-platform cpuTime or production evidence.
 */
export async function runCold(target, scenarios, opts) {
  const live = scenarios;
  const coldSamples = new Map(live.map((s) => [s.id, []]));
  for (let round = 0; round < opts.coldSamples; round += 1) {
    for (const sc of live) {
      const pk = sc.prepareKind?.normal;
      const spec = sc.kinds.normal(round, tag(`c${sc.id.replace(/[^A-Za-z0-9]/g, "")}`, round));
      // Cache API storage can survive the measured process restart. Clear it
      // through the old worker before recording/starting its fresh replacement.
      if (spec.clearCache) await target.clearCache?.();
      let rec;
      if (target.recordFirstRequest) {
        rec = await target.recordFirstRequest(spec, pk);
      } else {
        if (pk?.r2 !== undefined) await target.setR2(pk.r2);
        for (const [key, body] of Object.entries(pk?.r2Objects ?? {})) await target.setR2(body, key);
        if (spec.setup) await target.exec(spec.setup);
        rec = await target.record(spec);
      }
      const measuredSpec = rec?.coldRequest ?? spec;
      const r = target.runFirstRequest
        ? await target.runFirstRequest(measuredSpec, rec)
        : (await target.reload(), await target.run(measuredSpec, rec));
      coldSamples.get(sc.id).push({ kind: "cold",
        isFirstIsolateRequest: Boolean(target.runFirstRequest) && r.isFirstIsolateRequest === true,
        coldGeneration: r.coldGeneration ?? null, coldProcessId: r.coldProcessId ?? null,
        coldRecorder: rec?.coldRecorder ?? null,
        requestOrdinal: r.requestOrdinal ?? null,
        cpuMs: r.cpuMs, status: r.status, bytes: r.bytes, d1: r.d1, d1RowsReturned: r.d1RowsReturned, d1PerQueryRows: r.d1PerQueryRows,
        ...(spec.fixtureReceipt ? { fixtureReceipt: spec.fixtureReceipt } : {}),
        unexpected: !spec.expect.includes(r.status) || r.replayStatusMismatch === true || r.replayRowsMismatch === true || r.responseBodyMismatch === true || (hasResponseExpectation(spec) && r.responseBodyMismatch !== false) || benchmarkFixtureReceiptMismatch(spec, r) });
    }
    process.stderr.write(`cold round ${round + 1}/${opts.coldSamples}\r`);
  }
  process.stderr.write("\n");
  return coldSamples;
}

/** Replay: setup/record on the in-process sqlite, measure on workerd with D1/R2 stubbed. */
export function createReplayTarget(inproc, wr) {
  return {
    ...wr,
    // Object spread evaluates a getter into a fixed value. The V8 sampling
    // quantum can grow from 0.1ms to several ms while requests run; keep the
    // *live* workerd resolution so warm BASELINE and budget checks fail closed.
    get resolutionMs() { return wr.resolutionMs; },
    cpuSource: replayProfilerSource(wr.cpuSource),
    exec: inproc.exec,
    setR2: inproc.setR2,
    record: (spec) => inproc.recordForReplay(spec),
    recordFirstRequest: inproc.recordFirstRequest,
    close: () => closeBenchmarkResources(() => wr.close(), () => inproc.close()),
  };
}

// Acquire the recorder first. A failed second acquisition (or adapter
// assembly) must release any targets already returned by their factories.
export async function openReplayTarget(openInproc, openWrangler) {
  const inproc = await openInproc();
  let wr;
  try {
    wr = await openWrangler();
    return createReplayTarget(inproc, wr);
  } catch (error) {
    try {
      if (wr) await closeBenchmarkResources(() => wr.close(), () => inproc.close());
      else await inproc.close();
    } catch {}
    // Preserve the startup failure even if rollback itself fails.
    throw error;
  }
}

export async function collectOperationModeKvSamples(target, fixture, opts, { clock = () => performance.now(), pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const spec = { method: "GET", path: "/api/operation-mode/banner", expect: [200], operationModeKv: true };
  const samples = [], warmupFailures = [], warmupReceipts = [], generations = new Set();
  const makeSample = (kind, result, seed, provenance, elapsedMs = null) => {
    const e = result?.nativeKv;
    const bannerPhase = kind === "cold" ? "miss" : kind;
    const unexpected = !provenance || !Number.isFinite(result?.cpuMs) || result.cpuMs < 0
      || operationModeBannerReceiptMismatch(fixture, { ...e, status: result?.status, bytes: result?.bytes }, bannerPhase)
      || operationModeKvEvidenceMismatch(fixture, seed, e, result?.requestOrdinal, kind);
    // Persist the same evidence that the live predicates consumed, not just
    // their boolean verdict. Keep the synthetic banner body bounded; the raw
    // seeded KV value is deliberately never copied into the report.
    const body = typeof e?.body === "string" && e.body.length <= 64 * 1024
      && Buffer.byteLength(e.body, "utf8") <= 64 * 1024 ? e.body : null;
    return { kind, cpuMs: result?.cpuMs ?? null, status: result?.status ?? null, bytes: result?.bytes ?? null,
      seed: { bytes: seed?.bytes ?? null, sha256: seed?.sha256 ?? null, reset: seed?.reset ?? null,
        workerBuild: seed?.workerBuild ?? null, requestOrdinal: seed?.requestOrdinal ?? null },
      receipt: { ordinal: e?.ordinal ?? null, workerBuild: e?.workerBuild ?? null,
        requestOrdinal: e?.requestOrdinal ?? null, receiptWorkerBuild: e?.receiptWorkerBuild ?? null,
        receiptRequestOrdinal: e?.receiptRequestOrdinal ?? null, cacheControl: e?.cacheControl ?? null,
        contentType: e?.contentType ?? null, body, bodyOmitted: typeof e?.body === "string" && body === null },
      provenanceValid: provenance, coldGeneration: result?.coldGeneration ?? null,
      reportedFirstIsolateRequest: result?.isFirstIsolateRequest ?? null,
      d1: e?.d1 ?? null, kvGets: e?.kvGets ?? null, kvPuts: e?.kvPuts ?? null, kvDeletes: e?.kvDeletes ?? null,
      kvOther: e?.kvOther ?? null, kvGetFailures: e?.kvGetFailures ?? null,
      readBytes: e?.readBytes ?? null, readSha256: e?.readSha256 ?? null,
      workerBuild: result?.workerBuild ?? null, requestOrdinal: result?.requestOrdinal ?? null,
      coldProcessId: result?.coldProcessId ?? null, isFirstIsolateRequest: kind === "cold" && provenance,
      elapsedMs, unexpected };
  };
  const buildValid = r => typeof r?.workerBuild === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(r.workerBuild);
  const follows = (prev, next) => buildValid(prev) && next?.workerBuild === prev.workerBuild
    && next.requestOrdinal === prev.requestOrdinal + 2;
  const finish = stopReason => ({ samples, warmupFailures, warmupReceipts, stopReason });
  const accept = (sample, warmup) => {
    if (!warmup) samples.push(sample);
    else {
      warmupReceipts.push(sample);
      if (sample.unexpected) warmupFailures.push(sample);
    }
    return !sample.unexpected;
  };
  // The report keeps only bounded stage metadata, never exception text or a
  // fabricated receipt for the failed request. A broken run is not retried.
  let stage = "warm-seed", round = 0;
  try {
    let lastWarmBuild = null;
    let previousAnchor = null;
    for (let i = 0; i < opts.warmup + opts.samples; i++) {
      round = i;
      const warmup = i < opts.warmup;
      stage = "warm-seed";
      const seed = await target.seedOperationModeKv(fixture, { reset: true });
      const start = clock();
      stage = "warm-miss";
      const miss = await target.run(spec);
      const missComplete = clock();
      // Between rounds: previous expiry receipt GET, seed PUT, then miss GET.
      // A reset of the ordinal or a build change must not pass as warm evidence.
      const seedValid = seed?.reset === true && buildValid(seed)
        && Number.isSafeInteger(seed.requestOrdinal) && seed.requestOrdinal > 0;
      const continuous = seedValid && buildValid(miss)
        && miss.workerBuild === seed.workerBuild
        && miss.requestOrdinal === seed.requestOrdinal + 1
        && (previousAnchor === null || (seed.workerBuild === previousAnchor.workerBuild
          && seed.requestOrdinal === previousAnchor.requestOrdinal + 2));
      if (!accept(makeSample("miss", miss, seed, continuous), warmup)) return finish("STOP_RECEIPT");
      lastWarmBuild = miss.workerBuild;
      stage = "warm-hit";
      const hit = await target.run(spec);
      const hitElapsed = clock() - start;
      if (!accept(makeSample("hit", hit, seed, follows(miss, hit) && Number.isFinite(hitElapsed) && hitElapsed >= 0 && hitElapsed < 30_000, hitElapsed), warmup)) return finish("STOP_RECEIPT");
      // No reset, seed or reload between hit and expiry. Wait real elapsed time;
      // an early timer, restart or hidden request cannot count as expiry.
      stage = "warm-expiry-wait";
      await pause(31_000);
      const elapsed = clock() - missComplete;
      stage = "warm-expiry";
      const expired = await target.run(spec);
      if (!accept(makeSample("expiry", expired, seed, follows(hit, expired) && Number.isFinite(elapsed) && elapsed >= 30_000, elapsed), warmup)) return finish("STOP_RECEIPT");
      previousAnchor = expired;
    }
    if (!opts.skipCold) {
      for (let i = 0; i < opts.coldSamples; i++) {
        round = i;
        stage = "cold-seed";
        const seed = await target.seedOperationModeKv(fixture, { reset: false });
        const seedContinuous = seed?.reset === false && buildValid(seed)
          && Number.isSafeInteger(seed.requestOrdinal) && seed.requestOrdinal > 0
          && previousAnchor !== null && seed.workerBuild === previousAnchor.workerBuild
          && seed.requestOrdinal === previousAnchor.requestOrdinal + 2;
        stage = "cold-request";
        const result = await target.runFirstRequest(spec, null);
        const fresh = seedContinuous && buildValid(result) && result.workerBuild !== seed.workerBuild
          && result.workerBuild !== lastWarmBuild
          && result.coldGeneration === result.workerBuild && !generations.has(result.workerBuild)
          && result.isFirstIsolateRequest === true && result.requestOrdinal === 1
          && Number.isSafeInteger(result.coldProcessId) && result.coldProcessId > 0;
        if (fresh) generations.add(result.workerBuild);
        if (!accept(makeSample("cold", result, seed, fresh), false)) return finish("STOP_COLD");
        previousAnchor = result;
      }
    }
    return finish(null);
  } catch {
    return { ...finish("STOP_EXCEPTION"), failure: { stage, round } };
  }
}

// The native no-op route returns exactly "ok"; keep its digest, not raw bodies.
// D1 metadata is observational: the early no-op route has no returned-row header.
const OPERATION_MODE_KV_BASELINE_BODY_SHA256 = createHash("sha256").update("ok", "utf8").digest("hex");
export function operationModeKvBaseline(samples, expected, resolutionMs) {
  const kinds = {};
  for (const kind of ["normal", "limit", "invalid"]) {
    const rows = samples.filter(r => r?.kind === kind);
    kinds[kind] = { ...summarize(rows.map(r => r.cpuMs)), count: rows.length,
      unexpected: rows.filter(r => r.unexpected !== false || r.status !== 200
        || r.bytes !== 2 || r.bodyHash !== OPERATION_MODE_KV_BASELINE_BODY_SHA256
        || r.d1 !== 0 || (r.d1RowsReturned !== null && r.d1RowsReturned !== 0)
        || !Array.isArray(r.d1PerQueryRows) || r.d1PerQueryRows.length !== 0).length };
  }
  const valid = samples.length === expected * 3
    && Object.values(kinds).every(r => r.count === expected && r.n === expected && r.unexpected === 0);
  const max = valid && expected > 0 ? Math.max(...Object.values(kinds).map(r => r.max)) : null;
  const upper = max !== null && Number.isFinite(resolutionMs) && resolutionMs >= 0 ? max + resolutionMs : null;
  return { kinds, max, upper, quiet: upper !== null && upper < QUIET_BASELINE_MAX_MS };
}

// The collector's unexpected flag is necessary, but not sufficient: a
// contradictory or incomplete scalar receipt must not qualify after JSON
// round-trip. This is only a local diagnostic, not an offline acceptance proof.
function validOperationModeKvPhaseReceipt(row, kind) {
  return row?.kind === kind && row.unexpected === false
    && row.status === 200 && row.provenanceValid === true
    && Number.isFinite(row.cpuMs) && row.cpuMs >= 0
    && Number.isSafeInteger(row.bytes) && row.bytes > 0 && row.bytes <= 64 * 1024
    && row.kvGets === (kind === "hit" ? 0 : 1)
    && row.kvPuts === 0 && row.kvDeletes === 0 && row.kvOther === 0
    && row.kvGetFailures === 0 && row.d1 === 0
    && row.isFirstIsolateRequest === (kind === "cold");
}

export function summarizeOperationModeKvDiagnostic(collected, pre, post, opts, resolutionMs, platform) {
  const phases = ["miss", "hit", "expiry", "cold"];
  const kinds = Object.fromEntries(phases.map(kind => {
    const rows = collected.samples.filter(s => s?.kind === kind);
    return [kind, { ...summarize(rows.map(s => s.cpuMs)), count: rows.length,
      unexpected: rows.filter(s => !validOperationModeKvPhaseReceipt(s, kind)).length,
      verifiedStarts: rows.filter(s => s.isFirstIsolateRequest === true).length,
      maxResponseBytes: rows.length ? Math.max(...rows.map(s => s.bytes ?? 0)) : null,
      maxKvGets: rows.length ? Math.max(...rows.map(s => s.kvGets ?? 0)) : null }];
  }));
  const warm = phases.slice(0, 3).map(p => kinds[p]);
  const warmMax = warm.every(k => k.max !== null) ? Math.max(...warm.map(k => k.max)) : null;
  const upper = warmMax !== null && Number.isFinite(resolutionMs) && resolutionMs >= 0 ? warmMax + resolutionMs : null;
  let verdict = collected.stopReason;
  if (!verdict && (!pre?.quiet || !post?.quiet)) verdict = "STOP_BASELINE";
  if (!verdict && platform !== "linux") verdict = "STOP_PLATFORM";
  // Every observed row must belong to the declared diagnostic phases.
  if (!verdict && Object.values(kinds).reduce((n, row) => n + row.count, 0) !== collected.samples.length) verdict = "STOP_SAMPLES";
  if (!verdict && (opts.samples < MIN_SAMPLES || opts.warmup < 10 || !warm.every(k => k.count === opts.samples && k.n === opts.samples && k.unexpected === 0))) verdict = "STOP_SAMPLES";
  if (!verdict && (opts.skipCold || opts.coldSamples < MIN_SAMPLES || kinds.cold.count !== opts.coldSamples || kinds.cold.n !== opts.coldSamples || kinds.cold.verifiedStarts !== opts.coldSamples || kinds.cold.unexpected !== 0)) verdict = "STOP_COLD";
  // Warmup count is an input, not evidence that the discarded requests ran.
  // Require the complete ordered miss/hit/expiry receipts before accepting a run.
  const warmupReceipts = collected.warmupReceipts;
  if (!verdict && (!Array.isArray(collected.warmupFailures) || collected.warmupFailures.length !== 0
    || !Array.isArray(warmupReceipts) || warmupReceipts.length !== opts.warmup * 3
    || !Array.from(warmupReceipts).every((row, index) =>
      validOperationModeKvPhaseReceipt(row, phases[index % 3])))) verdict = "STOP_RECEIPT";
  if (!verdict) verdict = upper !== null && upper < 7 ? "LOCAL_DIAGNOSTIC_WITHIN_S2" : "LOCAL_DIAGNOSTIC_NOT_WITHIN_S2";
  return { kinds, warmMax, upper, verdict, migrationAcceptance: false, productionAcceptance: false };
}

// Keep completed rows reachable when a request or cleanup throws. This is
// a local diagnostic receipt, not a claim that the target was healthy.
export async function runOperationModeKvDiagnostic(target, baseline, fixture, opts, timing) {
  const state = { tagSeq: 0 };
  const preRows = [], postRows = [], preWarmups = [], postWarmups = [];
  const withWarmup = (rows, warmups, resolution) => {
    const measured = operationModeKvBaseline(rows, opts.samples, resolution);
    const warmup = operationModeKvBaseline(warmups, opts.warmup, resolution);
    const valid = warmups.length === opts.warmup * 3
      && Object.values(warmup.kinds).every(k => k.count === opts.warmup
        && k.n === opts.warmup && k.unexpected === 0);
    // Validate warmup receipts without folding discarded CPU into measured noise.
    return { ...measured, warmup: { ...warmup, valid }, quiet: measured.quiet && valid };
  };
  let collected = { samples: [], warmupFailures: [], warmupReceipts: [], stopReason: null };
  let stage = "pre-baseline";
  try {
    await runScenario(target, baseline, opts, state, preRows, preWarmups, true);
    if (!withWarmup(preRows, preWarmups, target.resolutionMs).quiet) {
      collected.stopReason = "STOP_BASELINE";
    } else {
      stage = "collect";
      collected = await collectOperationModeKvSamples(target, fixture, opts, timing);
      // A broken transport/collector must not start another request.
      if (collected.stopReason !== "STOP_EXCEPTION") {
        stage = "post-baseline";
        await runScenario(target, baseline, opts, state, postRows, postWarmups, true);
      }
    }
  } catch {
    collected.stopReason ||= "STOP_EXCEPTION";
    collected.cliFailure = { stage };
  } finally {
    try { await target.close(); }
    catch {
      collected.stopReason ||= "STOP_EXCEPTION";
      collected.cleanupFailed = true;
    }
  }
  // Apply the final observed profiler resolution to both baselines.
  const pre = withWarmup(preRows, preWarmups, target.resolutionMs);
  const post = postRows.length || postWarmups.length ? withWarmup(postRows, postWarmups, target.resolutionMs) : null;
  return { collected, baseline: { pre, post, preRows, postRows, preWarmups, postWarmups } };
}

function readOperationModeKvCommand(run, valid) {
  try {
    const r = run();
    if (r?.error || r?.status !== 0 || r.signal !== null || typeof r.stdout !== "string") return null;
    const value = r.stdout.trim();
    return valid(value) ? value : null;
  } catch { return null; }
}

export function readOperationModeKvCommit(run) {
  return readOperationModeKvCommand(run, value => /^[a-f0-9]{40}$/.test(value));
}

export function operationModeKvReportProvenance(collected, start, end, readVersion) {
  const provenance = benchmarkReportProvenance([], start, end, readVersion, true);
  // Preserve an earlier measurement/cleanup STOP; retain the completed rows.
  if (!provenance.reportProvenanceChecksPassed) collected.stopReason ||= "STOP_PROVENANCE";
  return provenance;
}

const BENCHMARK_INDEX_MAX_BYTES = 4 * 1024 * 1024;

// A clean porcelain status alone can miss modified assume-unchanged or
// skip-worktree entries. Read raw NUL-delimited index tags; do not decode
// filenames or export them. Only ordinary cached (H) entries qualify.
function benchmarkIndexIsOrdinary(readIndex) {
  try {
    const r = readIndex();
    if (r?.error || r?.status !== 0 || r.signal !== null || !Buffer.isBuffer(r.stdout)) return false;
    const bytes = r.stdout;
    if (bytes.length === 0 || bytes.length > BENCHMARK_INDEX_MAX_BYTES) return false;
    for (let offset = 0; offset < bytes.length;) {
      const end = bytes.indexOf(0, offset);
      if (end < offset + 3 || bytes[offset] !== 72 || bytes[offset + 1] !== 32) return false;
      offset = end + 1;
    }
    return true;
  } catch { return false; }
}

// These are two bounded observations, not proof of an immutable checkout.
export function readBenchmarkSourceReceipt(readCommit, readStatus, readIndex) {
  const commit = readOperationModeKvCommit(readCommit);
  const status = readOperationModeKvCommand(readStatus, () => true);
  const worktree = status === null ? "unknown" : status !== "" ? "dirty"
    : benchmarkIndexIsOrdinary(readIndex) ? "clean" : "unknown";
  return { commit, worktree };
}

function summarizeBenchmarkProvenance(start, end, wrangler, requireVersion) {
  const provenanceFailures = [];
  if (start.commit === null) provenanceFailures.push("git-start");
  if (end.commit === null) provenanceFailures.push("git-end");
  if (start.commit !== null && end.commit !== null && start.commit !== end.commit) provenanceFailures.push("git-head-changed");
  if (start.worktree !== "clean") provenanceFailures.push(start.worktree === "dirty" ? "git-dirty-start" : "git-status-start");
  if (end.worktree !== "clean") provenanceFailures.push(end.worktree === "dirty" ? "git-dirty-end" : "git-status-end");
  const commit = provenanceFailures.length === 0 ? end.commit : null;
  if (requireVersion && wrangler === null) provenanceFailures.push("wrangler-version");
  return { commit, commitAtStart: start.commit, commitAtEnd: end.commit,
    worktreeAtStart: start.worktree, worktreeAtEnd: end.worktree, wrangler,
    reportProvenanceChecksPassed: provenanceFailures.length === 0, provenanceFailures,
    sourceProvenanceScope: "HEAD, Git status and ordinary index tags observed at start/end after checkout-root, Git redirect and replacement-ref checks, with FSMonitor/untracked cache bypassed; not immutable checkout proof" };
}

export function benchmarkReportProvenance(results, start, end, readVersion, requireVersion) {
  const wrangler = requireVersion
    ? readOperationModeKvCommand(readVersion, value => value.length > 0 && Buffer.byteLength(value, "utf8") <= 64 * 1024)
    : null;
  const receipt = summarizeBenchmarkProvenance(start, end, wrangler, requireVersion);
  // Retain raw measurements, negative verdicts and more-specific STOPs.
  if (!receipt.reportProvenanceChecksPassed) {
    for (const r of results) {
      if (r.id !== "BASELINE" && r.agg.verdict === "PASS") r.agg.verdict = "STOP_PROVENANCE";
    }
  }
  return receipt;
}

// Only compare the actual bounded observations, never re-read Git or run
// Wrangler during report serialization. A clean receipt is not attestation.
function reconcileBenchmarkProvenance(meta, requireVersion) {
  const isCommit = value => value === null || (typeof value === "string" && /^[a-f0-9]{40}$/.test(value));
  const isWorktree = value => ["clean", "dirty", "unknown"].includes(value);
  const versionValid = meta.wrangler === null || (typeof meta.wrangler === "string"
    && meta.wrangler.length > 0 && meta.wrangler === meta.wrangler.trim()
    && Buffer.byteLength(meta.wrangler, "utf8") <= 64 * 1024);
  if (!isCommit(meta.commitAtStart) || !isCommit(meta.commitAtEnd)
    || !isWorktree(meta.worktreeAtStart) || !isWorktree(meta.worktreeAtEnd)
    || !versionValid || (!requireVersion && meta.wrangler !== null)) {
    throw new Error("benchmark JSON invalid source provenance receipt");
  }
  const expected = summarizeBenchmarkProvenance(
    { commit: meta.commitAtStart, worktree: meta.worktreeAtStart },
    { commit: meta.commitAtEnd, worktree: meta.worktreeAtEnd }, meta.wrangler, requireVersion);
  if (meta.commit !== expected.commit
    || meta.reportProvenanceChecksPassed !== expected.reportProvenanceChecksPassed
    || !Array.isArray(meta.provenanceFailures)
    || meta.provenanceFailures.length !== expected.provenanceFailures.length
    || !expected.provenanceFailures.every((reason, i) => Object.hasOwn(meta.provenanceFailures, i)
      && meta.provenanceFailures[i] === reason)
    || meta.sourceProvenanceScope !== expected.sourceProvenanceScope) {
    throw new Error("benchmark JSON campaign source provenance differs");
  }
}


// Do not trust a stale FSMonitor hook or cached untracked inventory when
// certifying the two bounded checkout observations. No config or index writes.
export function readBenchmarkCheckout(cwd = REPO_ROOT, env = process.env) {
  const unknown = { commit: null, worktree: "unknown" };
  // Do not let inherited repository, index or object-store overrides certify
  // a different checkout. This is deliberately fail-closed, not env mutation.
  const redirects = new Set([
    "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE", "GIT_REPLACE_REF_BASE", "GIT_GRAFT_FILE",
    "GIT_SHALLOW_FILE", "GIT_IMPLICIT_WORK_TREE", "GIT_QUARANTINE_PATH",
  ]);
  if (Object.keys(env).some(key => redirects.has(key.toUpperCase()))) return unknown;
  const git = (args, options = {}) => spawnSync("git", ["--no-replace-objects", "--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "core.trustctime=true", "-c", "core.checkStat=default", ...args], {
    ...DIAGNOSTIC_PROVENANCE_COMMAND_OPTIONS, cwd, env, ...options,
  });
  try {
    const root = git(["rev-parse", "--show-toplevel"], { encoding: "buffer" });
    if (root?.error || root?.status !== 0 || root.signal !== null || !Buffer.isBuffer(root.stdout)) return unknown;
    // Strip only Git's line terminator, not whitespace belonging to a path.
    const bytes = root.stdout;
    if (bytes.length < 2 || bytes[bytes.length - 1] !== 10) return unknown;
    const end = process.platform === "win32" && bytes[bytes.length - 2] === 13 ? bytes.length - 2 : bytes.length - 1;
    const rootBytes = bytes.subarray(0, end);
    const rootPath = rootBytes.toString("utf8");
    if (!Buffer.from(rootPath, "utf8").equals(rootBytes) || !path.isAbsolute(rootPath)) return unknown;
    if (fs.realpathSync.native(rootPath) !== fs.realpathSync.native(cwd)) return unknown;
    // A replacement can change the tree behind the reported HEAD without
    // making the replacement-aware status or ordinary index tags dirty.
    const replacements = git(["for-each-ref", "--count=1", "--format=%(refname)", "refs/replace/"], { encoding: "buffer" });
    if (replacements?.error || replacements?.status !== 0 || replacements.signal !== null ||
      !Buffer.isBuffer(replacements.stdout) || replacements.stdout.length !== 0) return unknown;
  } catch { return unknown; }
  return readBenchmarkSourceReceipt(
    () => git(["rev-parse", "HEAD"]),
    () => git(["status", "--porcelain=v1", "--untracked-files=normal"]),
    () => git(["ls-files", "-v", "-z", "--"], { encoding: "buffer", maxBuffer: BENCHMARK_INDEX_MAX_BYTES }),
  );
}

// Raw observations are irreplaceable. Reject occupied or unusable output
// paths before expensive acquisition, then use an exclusive create at the
// actual write (the preflight alone cannot prevent a concurrent creator).
export function assertNewBenchmarkReportPath(outputPath) {
  if (typeof outputPath !== "string" || outputPath.length === 0 || outputPath.includes("\0")) {
    throw new Error("benchmark report requires a nonempty --out path");
  }
  if (fs.lstatSync(outputPath, { throwIfNoEntry: false }) !== undefined) {
    throw new Error("benchmark report output already exists; choose a new --out path");
  }
  if (outputPath.endsWith("/") || (process.platform === "win32" && outputPath.endsWith("\\"))) {
    throw new Error("benchmark report output must name a file, not end with a directory separator");
  }
  if (!fs.statSync(path.dirname(outputPath), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("benchmark report output parent must be an existing directory");
  }
}

export function writeBenchmarkReportExclusive(outputPath, serialized) {
  // Never truncate a prior receipt, hard link or symlink target, even if
  // the path became occupied after the initial preflight.
  fs.writeFileSync(outputPath, serialized, { encoding: "utf8", flag: "wx" });
}

async function runOperationModeKvCli(plan, opts) {
  const fixture = buildOperationModeMirrorFixture(opts.operationModeKvCase);
  const label = "LOCAL NATIVE KV DIAGNOSTIC ONLY — NOT MIG-0639 / PRODUCTION ACCEPTANCE";
  const workload = { id: fixture.id, bytes: fixture.bytes, sha256: createHash("sha256").update(fixture.raw, "utf8").digest("hex") };
  if (opts.dryRun) {
    console.log(JSON.stringify({ label, dryRun: true, workload, expectedOperationModeScannerBlobSha: EXPECTED_OPERATION_MODE_SCANNER_BLOB_SHA, samplesPerPhase: opts.samples, warmups: opts.warmup,
      coldSamples: opts.skipCold ? 0 : opts.coldSamples, expiryWaitMs: 31000 }, null, 2));
    return;
  }
  const sourceAtStart = readBenchmarkCheckout();
  const scannerPath = path.join(REPO_ROOT, "apps/api/src/routes/live/operationMode.ts");
  const scannerBlobSha = assertOperationModeScannerSource(fs.readFileSync(scannerPath));
  const baselineScenario = buildScenarios(plan).find(s => s.id === "BASELINE");
  const target = await createWranglerTarget(plan, opts);
  const { collected, baseline } = await runOperationModeKvDiagnostic(target, baselineScenario, fixture, opts);
  const provenance = operationModeKvReportProvenance(collected, sourceAtStart, readBenchmarkCheckout(), target.diagnosticToolVersionReceipt);
  const summary = summarizeOperationModeKvDiagnostic(collected, baseline.pre, baseline.post, opts, target.resolutionMs, process.platform);
  const report = { meta: { label, workload, operationModeScannerBlobSha: scannerBlobSha, ...provenance,
    platform: process.platform, node: process.version, cpuSource: target.cpuSource,
    resolutionMs: target.resolutionMs, calibration: target.calibration, samplesPerPhase: opts.samples,
    warmupDiscarded: opts.warmup, coldSamplesRequested: opts.skipCold ? 0 : opts.coldSamples,
    expiryWaitMs: 31000, localNativeKv: true, migrationAcceptance: false, productionAcceptance: false },
    baseline, summary, ...collected };
  console.log(JSON.stringify(report, null, 2));
  if (opts.out) writeBenchmarkReportExclusive(opts.out, JSON.stringify(report, null, 2));
  if (summary.verdict !== "LOCAL_DIAGNOSTIC_WITHIN_S2") process.exitCode = 2;
}

// Failed teardown cannot certify a complete measurement run. Preserve completed
// observations and stronger existing negative verdicts, without exporting errors.
export async function finalizeBenchmarkCleanup(target, results) {
  try {
    await target.close();
    return false;
  } catch {
    for (const r of results) {
      if (r.id !== "BASELINE" && r.agg?.verdict === "PASS") r.agg.verdict = "STOP_EXCEPTION";
    }
    return true;
  }
}

// Validate the plan before acquiring a target or emitting a dry-run receipt.
export function selectBenchmarkScenarios(scenarios, only = null) {
  const ids = new Set();
  for (const scenario of scenarios) {
    const id = scenario?.id;
    if (typeof id !== "string" || id.length === 0 || ids.has(id)) {
      throw new Error("invalid or duplicate benchmark scenario id");
    }
    ids.add(id);
  }
  if (!ids.has("BASELINE")) throw new Error("benchmark plan requires BASELINE");
  if (only === null) return scenarios;
  if (!Array.isArray(only) || only.length === 0) throw new Error("--only requires scenario ids");
  for (const id of only) {
    if (!ids.has(id)) throw new Error(`unknown --only scenario id: ${JSON.stringify(id)}`);
  }
  // Keep inventory order, one entry per id and the mandatory local baseline.
  const selected = new Set(only);
  return scenarios.filter(scenario => selected.has(scenario.id) || scenario.id === "BASELINE");
}

// Resolve the same source-defined inventory for measurement and serialization.
// No scenario request generator, Worker or database is invoked here.
export function buildBenchmarkCampaignScenarios(ctx, { only = null, includePending = false } = {}) {
  return selectBenchmarkScenarios(buildScenarios({
    ...ctx, authJsSession: only?.some(id => id === "AUTHJS-SESSION-FRESH" || id === "AUTHJS-SESSION-ACCESS") === true,
  }, { includePending,
    includeEventPlaylist: only?.includes("RH-031-PLAYLIST") === true,
    includeAdminLikeCountDrift: only?.includes(LIKE_COUNT_DRIFT_SCENARIO_ID) === true,
    includeAdminNotificationFailedVolume: only?.includes(NOTIFICATION_FAILED_VOLUME_SCENARIO_ID) === true,
    includeAdminReservationGroupUserMix: only?.includes(RESERVATION_GROUP_USER_MIX_SCENARIO_ID) === true,
  }), only);
}

export function reconcileBenchmarkCampaignSelection(meta, results) {
  const inputs = meta.measurementGateInputs;
  const only = inputs?.only;
  if (!inputs || typeof inputs.includePending !== "boolean"
    || (only !== null && (!Array.isArray(only) || !only.length
      || Array.from(only).some(id => typeof id !== "string" || !id)))
    || inputs.partial !== (only !== null)) {
    throw new Error("benchmark JSON invalid campaign selection receipt");
  }
  const planned = buildBenchmarkCampaignScenarios({ adminToken: "report-plan-only" }, inputs);
  if (results.length !== planned.length || !planned.every((scenario, i) => {
    if (!Object.hasOwn(results, i)) return false;
    const row = results[i], warm = Object.keys(scenario.warmModes ?? {});
    return row?.id === scenario.id && row.title === scenario.title
      && row.runtimeClass === scenario.runtimeClass
      && Array.isArray(row.expectedWarmKinds) && row.expectedWarmKinds.length === warm.length
      && warm.every((kind, j) => Object.hasOwn(row.expectedWarmKinds, j) && row.expectedWarmKinds[j] === kind);
  })) {
    throw new Error("benchmark JSON campaign inventory or named warm modes differ");
  }
}

// JSON.parse validates syntax, but last-wins member collapse is not an
// unambiguous evidence receipt. Walk the original valid JSON iteratively;
// keys in separate objects are independent, including within arrays.
// Decode escaped property names so "meta" and "m\u0065ta" cannot coexist.
// Compare decimal spellings without allowing JSON.parse's binary rounding
// to change the evidence. JSON.stringify's own shortest spelling is the
// reference; equivalent decimal notation (e.g. 50.0 or 5e1) remains valid.
function benchmarkJsonDecimalIdentity(token) {
  const [, sign, whole, fraction = "", exponentText = "0"] =
    /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  const coefficient = digits.replace(/0+$/, "");
  const exponent = Number(exponentText);
  if (!Number.isSafeInteger(exponent)) return null;
  const power = exponent - fraction.length + digits.length - coefficient.length;
  if (!Number.isSafeInteger(power)) return null;
  return sign + coefficient + "e" + power;
}

function parseUniqueBenchmarkJson(source, duplicateMessage) {
  const value = JSON.parse(source);
  const stack = [];
  const numberToken = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") {
      stack.push(new Set());
    } else if (ch === "[") {
      stack.push(null);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === "-" || (ch >= "0" && ch <= "9")) {
      // Syntax was validated above; consume the entire numeric token,
      // never digits in a JSON string. Canonical writer output is the fast path.
      numberToken.lastIndex = i;
      const token = numberToken.exec(source)[0];
      const number = Number(token);
      const shortest = String(number);
      if (!Number.isFinite(number) || (token !== shortest
        && benchmarkJsonDecimalIdentity(token) !== benchmarkJsonDecimalIdentity(shortest))) {
        throw new Error("benchmark JSON numeric receipt changes during decoding");
      }
      i = numberToken.lastIndex - 1;
    } else if (ch === '"') {
      const start = i;
      let escaped = false;
      while (++i < source.length) {
        if (source[i] === "\\") {
          escaped = true;
          i++;
        } else if (source[i] === '"') {
          break;
        }
      }
      // A string followed by a colon in already validated JSON is a key.
      let next = i + 1;
      while (next < source.length && " \t\r\n".includes(source[next])) next++;
      if (source[next] === ":") {
        const keys = stack[stack.length - 1];
        const key = escaped ? JSON.parse(source.slice(start, i + 1)) : source.slice(start + 1, i);
        if (keys.has(key)) throw new Error(duplicateMessage);
        keys.add(key);
      }
    }
  }
  return value;
}

function readUniqueBenchmarkJsonFile(filePath, duplicateMessage) {
  const bytes = fs.readFileSync(filePath);
  let source;
  try {
    // Preserve a leading BOM as a character so JSON.parse keeps its existing
    // rejection behavior; fatal decoding rejects replacement-character repair.
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("benchmark JSON must be valid UTF-8");
  }
  return parseUniqueBenchmarkJson(source, duplicateMessage);
}

// Read-only verification uses a separately approved source/plan, never the
// report's own metadata as its acceptance authority. Consistency is not
// attestation, authorization, or an observation of actual CPU/provider use.
export function verifyBenchmarkReportFiles(argv) {
  if (!Array.isArray(argv) || argv.length !== 4 || argv[0] !== "--verify-report"
    || argv[2] !== "--approved-plan" || [argv[1], argv[3]].some(value =>
      typeof value !== "string" || !value || value.startsWith("--") || value.includes("\0"))) {
    throw new Error("usage: --verify-report REPORT.json --approved-plan APPROVED.json (standalone read-only mode)");
  }
  const approved = readUniqueBenchmarkJsonFile(argv[3],
    "benchmark verification requires a separate approved source/plan JSON");
  if (!approved || typeof approved !== "object" || Array.isArray(approved)
    || Object.keys(approved).length !== 2
    || !Object.hasOwn(approved, "expectedCommit") || !Object.hasOwn(approved, "expectedScenarioIds")) {
    throw new Error("benchmark verification requires a separate approved source/plan JSON");
  }
  requireBenchmarkApproval(approved.expectedCommit, approved.expectedScenarioIds);
  const report = readUniqueBenchmarkJsonFile(argv[1],
    "benchmark report JSON contains a duplicate object member");
  return {
    ...verifyBenchmarkAcceptanceReport(report, approved),
    measurementAttested: false, migrationAcceptance: false, productionAcceptance: false,
  };
}

export async function main(argv) {
  if (argv[0] === "--verify-report") {
    console.log(JSON.stringify(verifyBenchmarkReportFiles(argv), null, 2));
    return;
  }
  const opts = parseArgs(argv);
  if (!opts.dryRun && opts.out !== null) assertNewBenchmarkReportPath(opts.out);
  const plan = { adminToken: `bench-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`,
    ...(opts.only?.some(id => id === "AUTHJS-SESSION-FRESH" || id === "AUTHJS-SESSION-ACCESS") ? { authJsSession: true } : {}) };
  if (opts.operationModeKv) return runOperationModeKvCli(plan, opts);
  const scenarios = buildBenchmarkCampaignScenarios(plan, opts);

  if (opts.dryRun) {
    // This repeats seven synthetic values; the printed maximum and verdict
    // are unchanged above MIN_SAMPLES. Never allocate a campaign-sized array.
    const fake = Array.from({ length: Math.min(opts.samples, MIN_SAMPLES) }, (_, i) => ({ kind: "normal", cpuMs: (i % 7) + 0.5, status: 200, bytes: 10, d1: 2, unexpected: false }));
    const agg = aggregate(fake, { runtimeClass: "S2", resolutionMs: 1 });
    console.log(`dry-run: mode=${opts.mode} samples=${opts.samples} warmup=${opts.warmup} cold=${opts.skipCold ? "skipped" : opts.coldSamples}`);
    for (const s of scenarios) console.log(`  ${s.id.padEnd(8)} ${s.runtimeClass}  ${s.title}`);
    console.log(`aggregation self-check (synthetic, NOT a measurement): max=${agg.overallMax} verdict=${agg.verdict}`);
    return;
  }

  assertBenchmarkCampaignCapacity(scenarios, opts);
  if (opts.out) assertBenchmarkReportCapacity(scenarios, opts);
  const sourceAtStart = readBenchmarkCheckout();
  let target;
  if (opts.mode === "inproc") target = await createInprocTarget(plan);
  else if (opts.d1 === "sim") target = await createWranglerTarget(plan, opts);
  else target = await openReplayTarget(() => createInprocTarget(plan), () => createWranglerTarget(plan, opts));
  const startedAt = new Date().toISOString();
  const results = [];
  let baselineEvidence = null;
  let environmentEvidence = null;
  let baselineGateStopReason = null;
  let baselinePreflightResolutionMs = null;
  let scenarioExecutionOrder = [];
  let cleanupFailed = false;
  try {
    const state = { tagSeq: 0 };
    const warmCampaign = await runWarmCampaign(target, scenarios, opts, state);
    results.push(...warmCampaign.results);
    baselineGateStopReason = warmCampaign.baselineGateStopReason;
    baselinePreflightResolutionMs = warmCampaign.baselinePreflightResolutionMs;
    scenarioExecutionOrder = warmCampaign.executionOrder;
    if (!baselineGateStopReason && target.supportsCold && !opts.skipCold) {
      const cold = await runCold(target, scenarios, opts);
      for (const r of results) r.samples.push(...cold.get(r.id));
    }
    baselineEvidence = applyBudgetVerdicts(results, {
      resolutionMs: target.resolutionMs, standardWarmupCount: opts.warmup, measuredCount: opts.samples,
    });
    environmentEvidence = enforceCpuMeasurementEnvironment(results, {
      ...opts, platform: process.platform, baselineGateStopReason,
    });
  } finally {
    cleanupFailed = await finalizeBenchmarkCleanup(target, results);
  }

  const provenance = benchmarkReportProvenance(results, sourceAtStart, readBenchmarkCheckout(),
    () => target.diagnosticToolVersionReceipt(), target.name === "wrangler");
  const architecture = os.arch();
  environmentEvidence = enforceCpuCampaignHostContract(results, environmentEvidence, {
    arch: architecture, nodeVersion: process.version,
    wranglerVersion: provenance.wrangler, samplingUs: opts.samplingUs,
  });
  const meta = {
    label: "LOCAL MEASUREMENT - NOT A PRODUCTION VALUE",
    startedAt, mode: target.name === "wrangler" ? `wrangler (--d1 ${opts.d1})` : target.name, cpuSource: target.cpuSource,
    node: process.version, platform: `${process.platform}/${architecture}`,
    ...provenance,
    cleanupFailed,
    samplesPerKind: opts.samples,
    coldSamples: target.supportsCold && !opts.skipCold && !baselineGateStopReason ? opts.coldSamples : 0,
    warmupDiscarded: opts.warmup,
    resolutionMs: target.resolutionMs,
    noiseFloorMs: baselineEvidence?.noiseFloorMs ?? null, // Warm-only BASELINE, not cold-inclusive.
    baselineColdMaxMs: baselineEvidence?.baselineColdMaxMs ?? null,
    baselineUpperBoundMs: baselineEvidence?.baselineUpperBoundMs ?? null,
    quietBaseline: baselineEvidence?.quietBaseline ?? false,
    baselineGateStoppedEarly: baselineGateStopReason !== null,
    baselineGateStopReason,
    baselinePreflightResolutionMs,
    scenarioExecutionOrder,
    measuredScenarioCount: results.filter(r => !r.notMeasuredReason).length,
    notMeasuredScenarios: results.filter(r => r.notMeasuredReason).map(r => r.id),
    selectedPlanComplete: results.every(r => !r.notMeasuredReason),
    invalidStandardWarmupScenarios: results.filter(r => !r.notMeasuredReason && !r.agg.standardWarmupEvidence.valid).map(r => r.id),
    measurementGateInputs: { mode: opts.mode, d1: opts.d1, platform: process.platform, arch: architecture,
      partial: opts.only !== null, only: opts.only, includePending: opts.includePending,
      skipCold: opts.skipCold, supportsCold: target.supportsCold === true,
      requestedColdSamples: opts.coldSamples },
    measurementEnvironmentEligible: environmentEvidence?.eligible ?? false,
    measurementEnvironmentStopReason: environmentEvidence?.stopReason ?? null,
    hostContractPassed: environmentEvidence.hostContractPassed,
    hostContractFailures: environmentEvidence.hostContractFailures,
    samplingUs: opts.samplingUs,
    requiredWarmBaselineUnderMs: QUIET_BASELINE_MAX_MS,
    clockCalibration: target.calibration ?? null,
  };
  const md = renderMarkdown(results, { digits: target.digits, label: target.name === "inproc" ? "Node proxy, not workerd" : "local workerd, observed profiler resolution" });
  console.log(`# ${meta.label}\n\n${json(meta)}\n\n${md}`);
  if (opts.out) {
    writeBenchmarkReportExclusive(opts.out, json(createBenchmarkJsonReport(meta, results), null, 2));
  }
  if (meta.cleanupFailed) {
    console.error("WARNING: benchmark target cleanup failed. Results are diagnostic only.");
    process.exitCode = 2;
  }
  if (!meta.reportProvenanceChecksPassed) {
    console.error("WARNING: report provenance invalid; see provenanceFailures. Results are diagnostic only.");
    process.exitCode = 2;
  }
  if (meta.invalidStandardWarmupScenarios.length) {
    console.error("WARNING: standard warmup evidence invalid; see invalidStandardWarmupScenarios and JSON standardWarmupEvidence.");
    process.exitCode = 2;
  }
  if (results.some((r) => Object.values(r.agg.kinds).some((k) => k.unexpectedStatus > 0))) {
    console.error("WARNING: some samples returned an unexpected HTTP status; those CPU numbers are not trustworthy (see 'unexpected status' column).");
    process.exitCode = 2;
  }
}

if (!isMainThread && workerData?.kind === "flamenode-cold-recorder") {
  await runColdRecorderWorker();
} else if (isMainThread && process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message ?? e); process.exit(1); });
}
