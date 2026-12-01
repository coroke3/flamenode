import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

// CURRENT imports Next/server-only. Execute its actual functions and constants
// with value-retaining synthetic KV and a deterministic clock, not stubbed counters.
const source = await readFile(new URL("./degradedCircuitBreaker.ts", import.meta.url), "utf8");
const core = await readFile(new URL("./degradedCircuitBreakerCore.ts", import.meta.url), "utf8");
const withoutImportsAndExports = text => text.replace(/^import\b[\s\S]*?;\r?\n/gm, "").replace(/^export /gm, "");
const program = stripTypeScriptTypes(withoutImportsAndExports(core) + "\n" + withoutImportsAndExports(source), { mode: "strip" });
function runtime(getOperationModeKv, Date, setTimeout, console, performance) {
  return runInNewContext(program + `
    ;({
      miss: recordDegradedCircuitR2Miss,
      missWithGeneration: (nowMs, generation) => recordDegradedCircuitR2Miss(nowMs, generation),
      hit: recordDegradedCircuitR2Hit,
      isOpen: isDegradedD1CircuitOpen,
      slotWrite: async key => {
        const kv = getOperationModeKv();
        if (!kv) throw new Error("test KV unavailable");
        if (!hasKvWriteSlot(key)) return false;
        noteKvWriteAttempt(key);
        await kv.put(key, "slot");
        return true;
      },
      fireTimer: async () => {
        await new Promise(resolve => setTimeout(resolve, 1000));
      },
      reset: resetDegradedCircuitBookkeepingForTests,
      seed: s => { missAccumulator = s; },
      snapshot: () => ({ pending: missAccumulator?.pending, open: localCircuitState.open,
        openUntil: localCircuitState.openUntil, hitStreak: localCircuitState.hitStreak,
        openGeneration: localCircuitState.open ? openGenerationRevision : null,
        trackedWriteKeys: lastKvWriteAttemptAt.size, writeHistoryOverflowed: kvWriteHistoryOverflowed,
        lastObservedKvWriteClockAt, lastObservedKvWriteMonotonicAt,
        known: openMarkerKnown, stage: openRepair?.stage ?? null, inflight: openRepairInFlight,
        revision: circuitRevision, closeInFlight: hitCloseInFlight }),
    })
  `, { getOperationModeKv, Date, setTimeout, console, performance });
}

function createFixture(runtime, { initial = 19, fault = null, badLogger = false } = {}) {
  let now = 60000;
  const faults = Array.isArray(fault) ? [...fault] : fault === null ? [] : [fault];
  const openKey = "public:degraded_circuit:open";
  const hitKey = "public:degraded_circuit:hit_streak";
  const missKey = "public:degraded_circuit:miss:1";
  const values = new Map([[missKey, String(initial)], [hitKey, "2"]]);
  const writes = [], warnings = [], writeTimes = [], writeMonotonicTimes = [], rateViolations = [], reads = [];
  let monotonicNow = 0;
  const expirations = new Map();
  let gate = null;
  let gatedOp = null, gatedKey = null;
  let reached = null;
  let release = null;
  const lastWrite = new Map();
  function recordWrite(op, key, value) {
    writes.push(value === undefined ? [op, key] : [op, key, value]);
    writeTimes.push([op, key, now]);
    writeMonotonicTimes.push([op, key, now, monotonicNow]);
    if (monotonicNow - (lastWrite.get(key) ?? -Infinity) < 1000) {
      rateViolations.push([op, key, now, monotonicNow]);
      throw new Error("test rate limit");
    }
    lastWrite.set(key, monotonicNow);
  }
  async function pauseIfSelected(op, key) {
    if (gate && gatedOp === op && gatedKey === key) {
      const pendingGate = gate;
      gate = null;
      reached();
      await pendingGate;
    }
  }
  const kv = {
    async get(key) {
      reads.push(key);
      if (faults[0] === "open-get" && key === openKey) {
        faults.shift();
        throw new Error("synthetic OPEN GET failure");
      }
      if (now >= (expirations.get(key) ?? Infinity)) values.delete(key);
      const value = values.get(key) ?? null;
      await pauseIfSelected("get", key);
      return value;
    },
    async put(key, value, options) {
      recordWrite("put", key, value);
      await pauseIfSelected("put", key);
      if ((faults[0] === "marker" && key === openKey) ||
        (faults[0] === "counter" && key === missKey)) {
        faults.shift();
        throw new Error("synthetic PUT failure");
      }
      values.set(key, value);
      if (options?.expirationTtl !== undefined) expirations.set(key, now + options.expirationTtl * 1000);
    },
    async delete(key) {
      recordWrite("delete", key);
      await pauseIfSelected("delete", key);
      if (faults[0] === "cleanup" && key === hitKey) {
        faults.shift();
        throw new Error("synthetic DELETE failure");
      }
      if (faults[0] === "open-delete-before" && key === openKey) {
        faults.shift();
        throw new Error("synthetic OPEN DELETE rejected before mutation");
      }
      values.delete(key);
      expirations.delete(key);
      if (faults[0] === "open-delete-after" && key === openKey) {
        faults.shift();
        throw new Error("synthetic OPEN DELETE rejected after mutation");
      }
    },
  };
  const api = runtime(() => kv, { now: () => now },
    (resolve, ms) => { now += ms; monotonicNow += ms; resolve(); }, {
      warn(message) { warnings.push(JSON.parse(message)); if (badLogger) throw new Error("logger"); },
    }, { now: () => monotonicNow });
  return { ...api, values, writes, warnings, writeTimes, writeMonotonicTimes, rateViolations, reads, openKey, hitKey, missKey,
    get: key => kv.get(key),
    failNextOpenGet() { faults.push("open-get"); },
    tick(ms) { now += ms; monotonicNow += Math.max(0, ms); },
    jump(ms) { now += ms; }, now: () => now,
    replaceRemoteMarker(present) {
      // Model a provider-side change without a local revision or local write.
      if (present) { values.set(openKey, "1"); expirations.set(openKey, now + 90000); }
      else { values.delete(openKey); expirations.delete(openKey); }
    },
    pauseMarker() { return this.pause("put", openKey); },
    pause(op, key) {
      gatedOp = op; gatedKey = key;
      const started = new Promise(resolve => { reached = resolve; });
      gate = new Promise(resolve => { release = resolve; });
      return { started, resume: () => release() };
    }
  };
}

function registerTests(test, equal, runtime) {
  const make = options => createFixture(runtime, options);
  test("SEC-796: logger failure does not re-credit acknowledged misses", async () => {
    const f = make({badLogger:true});
    await f.miss(f.now());
    equal(f.values.get(f.missKey), "20");
    equal(f.snapshot().pending, 0);
    equal(f.snapshot().stage, null);
    equal(f.snapshot().inflight, false);
    equal(f.warnings.length, 1);
    f.tick(1000); await f.miss(f.now());
    equal(f.values.get(f.missKey), "20");
    equal(f.writes.filter(x=>x[1]===f.missKey).length, 1);
  });
  test("SEC-796: healthy OPEN diagnostic keeps fixed fields", async () => {
    const f = make();
    await f.miss(f.now());
    equal(JSON.stringify(f.warnings), JSON.stringify([{service:"degraded-circuit", result:"opened", miss_count:20, threshold:20, window_sec:60}]));
    equal(f.values.get(f.openKey), "1");
    equal(f.values.has(f.hitKey), false);
    equal(f.snapshot().pending, 0);
  });
  test("SEC-798: closed hit cache uses the same elapsed-time guard as admission", async () => {
    for (const elapsed of [-60000, -30000, -1, 0, 1, 29999, 30000, 30001]) {
      for (const present of [false, true]) {
        const label = "elapsed=" + elapsed + ", marker=" + present;
        const f = make();
        equal(await f.isOpen(), false, label);
        const before = f.reads.length;
        f.tick(elapsed);
        f.replaceRemoteMarker(present);
        await f.hit();
        const shouldProbe = elapsed < 0 || elapsed >= 30000;
        equal(f.reads.length - before, Number(shouldProbe), label);
        equal(f.snapshot().open, present && shouldProbe, label);
        equal(f.writes.length, 0, label);
        if (present && shouldProbe) {
          await f.hit();
          equal(f.snapshot().open, true, label);
          await f.hit();
          equal(f.snapshot().open, false, label);
          equal(f.values.has(f.openKey), false, label);
          equal(f.rateViolations.length, 0, label);
        } else {
          equal(f.values.has(f.openKey), present, label);
        }
      }
    }
  });
  test("SEC-798: fresh OPEN miss resets recovery streak after wall-clock regression", async () => {
    for (const elapsed of [-30000, -1, 0, 1]) {
      const f = make();
      await f.miss(f.now());
      equal(f.snapshot().open, true, "OPEN baseline");
      await f.hit(); await f.hit();
      equal(f.snapshot().hitStreak, 2, "two hits before fresh miss");
      const writesBefore = f.writes.length;
      f.tick(elapsed);
      await f.miss();
      equal(f.snapshot().hitStreak, 0, "fresh miss resets the active OPEN generation");
      await f.hit();
      equal(f.snapshot().open, true, "one hit cannot close after the miss");
      equal(f.snapshot().hitStreak, 1, "only the post-miss hit is counted");
      equal(f.writes.length, writesBefore, "no close write after one post-miss hit");
      equal(f.rateViolations.length, 0);
    }
  });

  test("SEC-798: pre-OPEN observation token cannot reset a later OPEN generation", async () => {
    const f = make();
    f.tick(60001);
    const observedGeneration = f.snapshot().openGeneration;
    equal(observedGeneration, null);
    f.seed({bucket: 2, observed: 19, pending: 0, lastFlushAt: -Infinity});
    await f.miss(f.now());
    equal(f.snapshot().open, true);
    await f.hit(); await f.hit();
    equal(f.snapshot().hitStreak, 2);
    await f.missWithGeneration(f.now() - 1, observedGeneration);
    equal(f.snapshot().hitStreak, 2, "a callback observed before OPEN cannot reset this generation");
    equal(f.snapshot().open, true);
    equal(f.rateViolations.length, 0);
  });

  test("SEC-798: per-key write slot survives minute rollover and clock rollback", async () => {
    const f = make({initial:0});
    f.tick(-50);
    await f.miss(f.now());
    f.tick(100);
    await f.miss(f.now());
    equal(f.now(), 60050, "a new minute key is not globally paced before history overflow");
    const writesBefore = f.writes.length;
    f.tick(-120);
    await f.miss(f.now());
    equal(f.writes.length, writesBefore, "the prior minute key keeps its one-second slot");
    equal(f.snapshot().pending, 1, "same-bucket miss remains pending during clock rollback");
    equal(f.rateViolations.length, 0);
    f.tick(1020);
    await f.miss(f.now());
    equal(f.values.get("public:degraded_circuit:miss:0"), "1", "the expired prior bucket is not replayed");
    equal(f.writes.filter(x=>x[1]==="public:degraded_circuit:miss:0").length, 1, "the prior bucket receives no second write");
    equal(f.values.get(f.missKey), "2", "only the two active-bucket misses are committed after the slot recovers");
    equal(f.snapshot().pending, 0, "the expired bucket pending count is not carried forward");
    equal(f.rateViolations.length, 0);
  });

  test("SEC-798: partial clock rollback is rejected across distinct tracked keys", async () => {
    const f = make({initial:0});
    f.tick(-59000); // wall clock 1000; no real time has elapsed
    await f.slotWrite("slot:A");
    f.jump(1000); // another key observes wall clock 2000
    await f.slotWrite("slot:B");
    f.jump(-500); // wall clock 1500: A's per-key elapsed remains positive
    await assert.rejects(f.slotWrite("slot:A"), /clock moved backwards/);
    equal(f.writes.filter(x => x[1] === "slot:A").length, 1);
    equal(f.writes.filter(x => x[1] === "slot:B").length, 1);
    equal(f.rateViolations.length, 0);
    equal(f.snapshot().lastObservedKvWriteClockAt, 2000);
  });

  test("SEC-798: test reset clears both KV clock high-water marks", async () => {
    let wall = 60000, monotonic = 1000;
    const writes = [];
    const f = runtime(
      () => ({ async put(key) { writes.push(key); } }),
      { now: () => wall },
      () => { throw new Error("unexpected write-slot delay"); },
      { warn() {} },
      { now: () => monotonic },
    );
    await f.slotWrite("slot:A");
    equal(f.snapshot().trackedWriteKeys, 1);
    equal(f.snapshot().lastObservedKvWriteClockAt, 60000);
    equal(f.snapshot().lastObservedKvWriteMonotonicAt, 1000);
    wall = 1000;
    await assert.rejects(f.slotWrite("slot:B"), /KV clock moved backwards/);
    wall = 60000;
    monotonic = 0;
    await assert.rejects(f.slotWrite("slot:C"), /KV monotonic clock moved backwards/);
    equal(writes.join(","), "slot:A");

    f.reset();
    equal(f.snapshot().trackedWriteKeys, 0);
    equal(f.snapshot().lastObservedKvWriteClockAt, -Infinity);
    equal(f.snapshot().lastObservedKvWriteMonotonicAt, -Infinity);
    wall = 1000;
    await f.slotWrite("slot:D");
    equal(writes.join(","), "slot:A,slot:D");
    equal(f.snapshot().lastObservedKvWriteClockAt, 1000);
    equal(f.snapshot().lastObservedKvWriteMonotonicAt, 0);

    wall = 999;
    await assert.rejects(f.slotWrite("slot:E"), /KV clock moved backwards/);
    equal(writes.join(","), "slot:A,slot:D");
  });

  test("SEC-798: a forward wall-clock jump cannot bypass the per-key KV interval", async () => {
    const f = make({initial:0});
    f.tick(-59000); // wall clock 1000; monotonic clock starts at zero
    equal(await f.slotWrite("slot:A"), true);
    f.jump(5000); // wall clock jumps forward; no real time has elapsed
    equal(await f.slotWrite("slot:A"), false,
      "a forward wall-clock jump does not make a frozen monotonic slot available");
    equal(f.writeMonotonicTimes.filter(x => x[1] === "slot:A").length, 1);
    f.tick(1000); // a later request observes an advanced Worker clock
    equal(await f.slotWrite("slot:A"), true);
    const writes = f.writeMonotonicTimes.filter(x => x[1] === "slot:A");
    equal(writes.length, 2);
    equal(writes[1][3] - writes[0][3], 1000,
      "the next write is admitted only after a full monotonic second");
    equal(f.rateViolations.length, 0);
  });

  test("SEC-798: a fired timer with frozen Worker clocks defers the actual miss-counter write", async () => {
    let wall = 60000, monotonic = 0, timerCalls = 0;
    const missKey = "public:degraded_circuit:miss:1";
    const values = new Map();
    const writes = [];
    const kv = {
      async get(key) { return values.get(key) ?? null; },
      async put(key, value) { writes.push(["put", key, value]); values.set(key, value); },
      async delete(key) { writes.push(["delete", key]); values.delete(key); },
    };
    const api = runtime(
      () => kv,
      { now: () => wall },
      resolve => {
        timerCalls += 1;
        if (timerCalls > 1) throw new Error("unexpected KV slot polling timer");
        resolve();
      },
      { warn() {} },
      { now: () => monotonic },
    );
    equal(await api.slotWrite(missKey), true);
    await api.fireTimer();
    equal(wall, 60000);
    equal(monotonic, 0);
    api.seed({bucket:1,observed:0,pending:0,lastFlushAt:-Infinity});
    await api.miss(wall);
    equal(api.snapshot().pending, 1, "an unavailable counter slot requeues the unacknowledged miss");
    equal(values.get(missKey), "slot");
    equal(writes.filter(x => x[1] === missKey).length, 1);
    equal(timerCalls, 1, "the actual miss path does not poll after the timer fires");
    wall += 5000;
    monotonic += 5000;
    await api.miss(wall);
    equal(values.get(missKey), "2", "a later request persists the retained misses");
    equal(api.snapshot().pending, 0);
    equal(writes.filter(x => x[1] === missKey).length, 2);
    equal(timerCalls, 1);
  });

  test("SEC-798: unavailable OPEN marker slot preserves the repair stage", async () => {
    const f = make({initial:19});
    equal(await f.slotWrite(f.openKey), true);
    await f.miss(f.now());
    equal(f.values.get(f.missKey), "20");
    equal(f.snapshot().open, true);
    equal(f.snapshot().stage, "marker");
    equal(f.values.get(f.openKey), "slot");
    equal(f.writes.filter(x => x[0] === "put" && x[1] === f.openKey).length, 1);
    f.tick(1000);
    await f.miss(f.now());
    equal(f.values.get(f.openKey), "1");
    equal(f.snapshot().stage, null);
    equal(f.snapshot().open, true);
    equal(f.values.has(f.hitKey), false);
    equal(f.rateViolations.length, 0);
  });

  test("SEC-798: close remains OPEN until both per-key delete slots are available", async () => {
    for (const blocked of ["open", "streak"]) {
      const f = make();
      equal(await f.slotWrite(blocked === "open" ? f.openKey : f.hitKey), true);
      f.replaceRemoteMarker(true);
      equal(await f.isOpen(), true);
      await f.hit(); await f.hit(); await f.hit();
      equal(f.snapshot().open, true, blocked);
      equal(f.values.get(f.openKey), "1", blocked);
      equal(f.writes.filter(x => x[0] === "delete" && x[1] === f.openKey).length, 0, blocked);
      equal(f.writes.filter(x => x[0] === "delete" && x[1] === f.hitKey).length, 0, blocked);
      f.tick(1000);
      await f.hit();
      equal(f.snapshot().open, false, blocked);
      equal(f.values.has(f.openKey), false, blocked);
      equal(f.values.has(f.hitKey), false, blocked);
      equal(f.rateViolations.length, 0, blocked);
    }
  });

  test("SEC-798: write-slot history is bounded and evicted keys use a conservative fallback", async () => {
    const f = make({initial:0});
    for (let index = 0; index < 40; index++) {
      if (index > 0) f.tick(60_000);
      await f.miss(f.now());
    }
    equal(f.snapshot().trackedWriteKeys <= 16, true);
    equal(f.snapshot().writeHistoryOverflowed, true);
    const writesBefore = f.writes.length;
    f.tick(60_000 - f.now());
    await f.miss(f.now());
    equal(f.writes.length, writesBefore, "an evicted old minute key uses the latest-any-key slot");
    equal(f.snapshot().pending, 1, "rollback does not discard a still-current miss");
    equal(f.rateViolations.length, 0);
  });

  test("SEC-798: committed miss is never recredited when marker PUT fails", async () => {
    const f = make({fault:"marker"});
    await f.miss(f.now());
    equal(f.values.get(f.missKey), "20");
    equal(f.snapshot().pending, 0);
    equal(f.snapshot().stage, "marker");
    equal(f.snapshot().known, false);
    equal(await f.isOpen(), true);
    f.tick(100); await f.miss(f.now());
    equal(f.writes.filter(x=>x[1]===f.openKey).length, 1);
    f.tick(900); await f.miss(f.now());
    equal(f.values.get(f.missKey), "20");
    equal(f.values.get(f.openKey), "1");
    equal(f.values.has(f.hitKey), false);
    equal(f.snapshot().stage, null);
    equal(f.writes.filter(x=>x[1]===f.missKey).length, 1);
  });
  test("SEC-798: cleanup retry does not reopen marker or replay counter", async () => {
    const f = make({fault:"cleanup"});
    await f.miss(f.now());
    equal(f.snapshot().stage, "cleanup");
    equal(f.values.get(f.missKey), "20");
    equal(f.snapshot().pending, 0);
    equal(f.values.get(f.openKey), "1");
    equal(f.values.get(f.hitKey), "2");
    equal(f.warnings.length, 0);
    f.tick(1000); await f.miss(f.now());
    equal(f.values.get(f.missKey), "20");
    equal(f.values.has(f.hitKey), false);
    equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length, 1);
    equal(f.warnings.length, 1);
    equal(f.snapshot().stage, null);
  });
  test("SEC-798: unacknowledged counter PUT retains legitimate pending count", async () => {
    const f = make({fault:"counter"});
    await f.miss(f.now());
    equal(f.values.get(f.missKey), "19");
    equal(f.snapshot().pending, 1);
    equal(f.snapshot().stage, null);
    equal(f.snapshot().open, false);
    f.tick(1000); await f.miss(f.now());
    equal(f.values.get(f.missKey), "21");
    equal(f.snapshot().pending, 0);
    equal(f.values.get(f.openKey), "1");
  });
  test("SEC-798: marker repair survives minute rollover", async () => {
    const f = make({fault:"marker"});
    await f.miss(f.now());
    f.tick(60000); await f.miss(f.now());
    equal(f.values.get(f.missKey), "20");
    equal(f.values.get(f.openKey), "1");
    equal(f.snapshot().stage, null);
    equal(f.values.has("public:degraded_circuit:miss:2"), false);
  });
  test("SEC-798: local threshold marker retry remains independent of minute accumulator", async () => {
    const f = make({initial:18,fault:"marker"});
    f.seed({bucket:1,observed:19,pending:0,lastFlushAt:59000});
    await f.miss(f.now());
    equal(f.snapshot().stage, "marker");
    equal(f.snapshot().open, true);
    equal(f.snapshot().pending, 1);
    equal(f.values.get(f.missKey), "18");
    f.tick(60000); await f.miss(f.now());
    equal(f.values.get(f.openKey), "1");
    equal(f.values.get(f.missKey), "18");
    equal(f.snapshot().stage, null);
    equal(f.warnings.length, 0);
  });
  test("SEC-798: expired repair cannot resurrect an old OPEN", async () => {
    const f = make({fault:"marker"});
    await f.miss(f.now());
    f.tick(90000); await f.miss(f.now());
    equal(f.values.get(f.missKey), "20");
    equal(f.values.has(f.openKey), false);
    equal(f.snapshot().stage, null);
    equal(f.snapshot().open, false);
    equal(f.values.get("public:degraded_circuit:miss:2"), "1");
  });
  for (const prior of ["cold", "acknowledged", "failed-marker"]) {
    test("SEC-798: fresh local threshold during OPEN GET failure/" + prior, async () => {
      const f = make({initial:prior === "cold" ? 0 : 19, fault:prior === "failed-marker" ? "marker" : null});
      if (prior !== "cold") {
        await f.miss(f.now());
        equal(await f.isOpen(), true);
        f.tick(120000);
      }
      const writesBefore = f.writes.length;
      const oldCounter = f.values.get(f.missKey);
      const bucket = Math.floor(f.now()/60000);
      for (let i=0; i<19; i++) {
        f.failNextOpenGet();
        await f.miss(f.now());
        f.tick(1000);
      }
      f.failNextOpenGet();
      equal(await f.isOpen(), false);
      equal(f.snapshot().pending, 19);
      const readsBeforeThreshold = f.reads.length;
      f.failNextOpenGet();
      await f.miss(f.now());
      equal(await f.isOpen(), true);
      equal(f.snapshot().stage, "marker");
      equal(f.snapshot().known, false);
      equal(f.snapshot().pending, 20);
      equal(f.reads.length - readsBeforeThreshold, 1);
      equal(f.writes.length, writesBefore);
      equal(f.values.get(f.missKey), oldCounter);
      f.tick(1000);
      await f.miss(f.now());
      equal(f.values.get(f.openKey), "1");
      equal(f.values.get("public:degraded_circuit:miss:" + bucket), "20");
      equal(f.snapshot().stage, null);
      equal(f.snapshot().pending, 0);
      equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length, prior === "cold" ? 1 : 2);
      equal(f.rateViolations.length, 0);
    });
  }
  test("SEC-798: acknowledged marker subsequently absent is not reopened by cleanup", async () => {
    const f = make({fault:"cleanup"});
    await f.miss(f.now());
    f.values.delete(f.openKey);
    f.tick(1000); await f.miss(f.now());
    equal(f.values.has(f.openKey), false);
    equal(f.snapshot().stage, null);
    equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length, 1);
  });
  test("SEC-798: three genuine hits cancel failed-marker repair", async () => {
    const f = make({fault:"marker"});
    await f.miss(f.now());
    await f.hit(); await f.hit(); await f.hit();
    equal(f.snapshot().open, false);
    equal(f.snapshot().stage, null);
    equal(f.values.has(f.openKey), false);
    f.tick(60000); await f.miss(f.now());
    equal(f.values.has(f.openKey), false);
    equal(f.values.get("public:degraded_circuit:miss:2"), "1");
  });
  test("SEC-798: same-isolate close waits for in-flight marker repair", async () => {
    const f = make({fault:"marker"});
    await f.miss(f.now());
    f.tick(1000);
    const pause = f.pauseMarker();
    const repair = f.miss(f.now());
    await pause.started;
    await f.hit(); await f.hit(); await f.hit();
    equal(f.snapshot().inflight, true);
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 0);
    pause.resume(); await repair;
    // Hits accrued during repair remain eligible, but the acknowledged marker
    // owns its per-key write slot. A later request retries after the slot.
    equal(f.snapshot().open, true);
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 0);
    f.tick(1000); await f.hit();
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 1);
    equal(f.values.has(f.openKey), false);
    equal(f.snapshot().open, false);
    equal(f.snapshot().stage, null);
    equal(f.values.get(f.missKey), "20");
  });
  test("SEC-798: late acknowledged marker has its own cleanup deadline", async () => {
    const f = make({fault:["marker", "cleanup"]});
    await f.miss(f.now());
    equal(f.snapshot().stage, "marker");
    f.tick(89000); await f.miss(f.now());
    equal(f.snapshot().stage, "cleanup");
    equal(f.values.get(f.hitKey), "2");
    f.tick(1000); await f.miss(f.now());
    equal(f.snapshot().stage, null);
    equal(f.values.has(f.hitKey), false);
    equal(f.values.get(f.openKey), "1");
    equal(f.values.get(f.missKey), "20");
    equal(f.writes.filter(x=>x[1]===f.missKey).length, 1);
    equal(f.warnings.length, 1);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: cleanup does not run after the acknowledged marker TTL expires", async () => {
    const f = make({fault:["marker", "cleanup"]});
    await f.miss(f.now());
    f.tick(89000); await f.miss(f.now());
    equal(f.snapshot().stage, "cleanup");
    f.tick(90000);
    equal(await f.get(f.openKey), null);
    await f.miss(f.now());
    equal(f.snapshot().stage, null);
    equal(f.values.get(f.hitKey), "2");
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.hitKey).length, 1);
    equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length, 2);
  });
  test("SEC-798: immediate three-hit close respects the shared cleanup write interval", async () => {
    const f = make();
    await f.miss(f.now());
    await f.hit(); await f.hit(); await f.hit();
    equal(f.snapshot().open, true);
    equal(f.values.has(f.openKey), true);
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 0);
    f.tick(1000); await f.hit();
    equal(f.snapshot().open, false);
    equal(f.values.has(f.openKey), false);
    equal(f.rateViolations.length, 0);
    const deletes = f.writeTimes.filter(x=>x[0]==="delete"&&x[1]===f.hitKey);
    equal(deletes.length, 2);
    equal(deletes[1][2]-deletes[0][2] >= 1000, true);
  });
  test("SEC-798: acknowledged close is not reopened by cleanup failure", async () => {
    const f = make({fault:["marker", "cleanup", "cleanup"]});
    await f.miss(f.now());
    f.tick(1000); await f.miss(f.now());
    equal(f.snapshot().stage, "cleanup");
    await f.hit(); await f.hit(); await f.hit();
    equal(f.snapshot().open, true);
    equal(f.values.has(f.openKey), true);
    f.tick(1000); await f.hit();
    equal(f.snapshot().open, false);
    equal(f.snapshot().stage, null);
    equal(f.values.has(f.openKey), false);
    equal(f.values.get(f.missKey), "20");
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: threshold immediately opens locally during counter PUT", async () => {
    const f = make({initial:0});
    f.seed({bucket:1,observed:18,pending:0,lastFlushAt:-Infinity});
    const pause = f.pause("put", f.missKey);
    const flushing = f.miss(f.now());
    await pause.started;
    await f.miss(f.now());
    equal(await f.isOpen(), true);
    equal(f.snapshot().stage, "marker");
    equal(f.snapshot().pending, 1);
    equal(f.values.has(f.openKey), false);
    pause.resume(); await flushing;
    equal(f.values.get(f.openKey), "1");
    equal(f.values.get(f.missKey), "1");
    equal(f.snapshot().pending, 1);
    f.tick(1000); await f.miss(f.now());
    equal(f.values.get(f.missKey), "2");
    equal(f.snapshot().pending, 0);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: concurrent threshold while counter reads remote state survives stale closed read", async () => {
    const f = make({initial:0});
    f.seed({bucket:1,observed:18,pending:0,lastFlushAt:-Infinity});
    const pause = f.pause("get", f.openKey);
    const flushing = f.miss(f.now());
    await pause.started;
    await f.miss(f.now());
    equal(await f.isOpen(), true);
    pause.resume(); await flushing;
    equal(f.values.get(f.openKey), "1");
    equal(f.snapshot().open, true);
    equal(f.snapshot().pending, 1);
  });
  test("SEC-798: delayed closed probe cannot erase newly opened circuit", async () => {
    const f = make();
    const pause = f.pause("get", f.openKey);
    const probing = f.isOpen();
    await pause.started;
    await f.miss(f.now());
    equal(f.values.get(f.openKey), "1");
    pause.resume();
    equal(await probing, true);
    equal(f.snapshot().open, true);
    equal(f.snapshot().known, true);
  });
  test("SEC-798: delayed open probe cannot resurrect acknowledged close", async () => {
    const f = make({initial:0});
    f.values.set(f.openKey, "1");
    const pause = f.pause("get", f.openKey);
    const probing = f.isOpen();
    await pause.started;
    await f.hit(); await f.hit(); await f.hit();
    equal(f.values.has(f.openKey), false);
    pause.resume();
    equal(await probing, false);
    equal(f.snapshot().open, false);
  });
  test("SEC-798: delayed old counter acknowledgement does not open next minute", async () => {
    const f = make();
    f.tick(59900);
    const pause = f.pause("put", f.missKey);
    const old = f.miss(f.now());
    await pause.started;
    f.tick(100); await f.miss(f.now());
    equal(f.snapshot().pending, 1);
    pause.resume(); await old;
    equal(f.values.get(f.missKey), "20");
    equal(f.values.get("public:degraded_circuit:miss:2"), "1");
    equal(f.snapshot().pending, 0);
    equal(f.snapshot().stage, null);
    equal(f.values.has(f.openKey), false);
    equal(f.snapshot().open, false);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: failed old counter expires without recrediting new bucket", async () => {
    const f = make({fault:"counter"});
    f.tick(59900);
    const pause = f.pause("put", f.missKey);
    const old = f.miss(f.now());
    await pause.started;
    f.tick(100); await f.miss(f.now());
    pause.resume(); await old;
    equal(f.values.get(f.missKey), "19");
    equal(f.values.get("public:degraded_circuit:miss:2"), "1");
    equal(f.snapshot().pending, 0);
    equal(f.snapshot().open, false);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: expired counter read cannot initiate an old PUT", async () => {
    const f = make();
    f.tick(59900);
    const pause = f.pause("get", f.missKey);
    const old = f.miss(f.now());
    await pause.started;
    f.tick(100); await f.miss(f.now());
    pause.resume(); await old;
    equal(f.values.get(f.missKey), "19");
    equal(f.writes.filter(x=>x[1]===f.missKey).length, 0);
    equal(f.values.get("public:degraded_circuit:miss:2"), "1");
    equal(f.snapshot().open, false);
  });
  test("SEC-798: delayed scheduled miss cannot replace newer bucket", async () => {
    const f = make({initial:0});
    const oldNow = f.now();
    f.tick(60000); await f.miss(f.now());
    f.tick(100); await f.miss(f.now());
    equal(f.snapshot().pending, 1);
    await f.miss(oldNow);
    equal(f.snapshot().pending, 1);
    equal(f.writes.filter(x=>x[1]===f.missKey).length, 0);
    f.tick(900); await f.miss(f.now());
    equal(f.values.get("public:degraded_circuit:miss:2"), "3");
    equal(f.snapshot().pending, 0);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: expired delayed marker read cannot renew an old OPEN", async () => {
    const f = make({fault:"marker"});
    await f.miss(f.now());
    f.tick(89000);
    f.values.set(f.openKey, "1");
    const pause = f.pause("get", f.openKey);
    const repairing = f.miss(f.now());
    await pause.started;
    f.tick(1000);
    f.values.delete(f.openKey);
    pause.resume(); await repairing;
    equal(f.snapshot().stage, null);
    equal(await f.isOpen(), false);
    equal(f.values.has(f.openKey), false);
    equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length, 1);
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.hitKey).length, 0);
  });
  test("SEC-798: hits at original deadline survive outstanding marker PUT", async () => {
    const f = make({fault:"marker"});
    await f.miss(f.now());
    f.tick(89000);
    const pause = f.pauseMarker();
    const repairing = f.miss(f.now());
    await pause.started;
    f.tick(1000);
    await f.hit(); await f.hit(); await f.hit();
    equal(await f.isOpen(), true);
    equal(f.snapshot().stage, "marker");
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 0);
    pause.resume(); await repairing;
    equal(f.values.has(f.openKey), true);
    equal(f.snapshot().open, true);
    equal(f.snapshot().stage, null);
    f.tick(1000); await f.hit();
    equal(f.values.has(f.openKey), false);
    equal(f.snapshot().open, false);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: acknowledgement beyond write-start TTL needs a fresh probe", async () => {
    const f = make();
    const pause = f.pauseMarker();
    const repairing = f.miss(f.now());
    await pause.started;
    f.tick(90000);
    await f.hit(); await f.hit(); await f.hit();
    pause.resume(); await repairing;
    equal(f.snapshot().known, false);
    equal(f.snapshot().stage, null);
    equal(f.values.get(f.openKey), "1");
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 0);
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.hitKey).length, 0);
    equal(await f.isOpen(), true);
  });
  test("SEC-798: delayed cold hit read cannot cancel newer local threshold", async () => {
    const f = make({initial:0});
    f.seed({bucket:1,observed:19,pending:0,lastFlushAt:-Infinity});
    const pause = f.pause("get", f.openKey);
    const hitting = f.hit();
    await pause.started;
    await f.miss(f.now());
    equal(await f.isOpen(), true);
    equal(f.snapshot().stage, "marker");
    pause.resume(); await hitting;
    equal(f.values.get(f.openKey), "1");
    equal(f.snapshot().open, true);
    equal(f.snapshot().stage, null);
    equal(f.snapshot().pending, 1);
  });
  test("SEC-798: newer threshold during old close cleanup propagates after cleanup", async () => {
    const f = make();
    await f.miss(f.now());
    await f.hit(); await f.hit();
    f.tick(1000);
    const pause = f.pause("delete", f.hitKey);
    const closing = f.hit();
    await pause.started;
    f.seed({bucket:1,observed:19,pending:0,lastFlushAt:-Infinity});
    await f.miss(f.now());
    equal(await f.isOpen(), true);
    equal(f.snapshot().stage, "marker");
    equal(f.values.has(f.openKey), false);
    pause.resume(); await closing;
    f.tick(1000); await f.miss(f.now());
    equal(f.values.get(f.openKey), "1");
    equal(f.snapshot().open, true);
    equal(f.snapshot().stage, null);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: three hits during pending counter flush close without a fourth hit", async () => {
    const f = make({initial:0});
    f.values.set(f.openKey, "1");
    equal(await f.isOpen(), true);
    f.seed({bucket:1,observed:1,pending:1,lastFlushAt:-Infinity});
    const pause = f.pause("put", f.missKey);
    const flushing = f.miss(f.now());
    await pause.started;
    await f.hit(); await f.hit(); await f.hit();
    equal(f.values.get(f.openKey), "1");
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 0);
    pause.resume(); await flushing;
    equal(f.values.get(f.missKey), "1");
    equal(f.snapshot().pending, 0);
    equal(f.values.has(f.openKey), false);
    equal(f.snapshot().open, false);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: fewer than three hits during counter flush leave OPEN intact", async () => {
    const f = make({initial:0});
    f.values.set(f.openKey, "1");
    equal(await f.isOpen(), true);
    f.seed({bucket:1,observed:1,pending:1,lastFlushAt:-Infinity});
    const pause = f.pause("put", f.missKey);
    const flushing = f.miss(f.now());
    await pause.started;
    await f.hit(); await f.hit();
    pause.resume(); await flushing;
    equal(f.values.get(f.missKey), "1");
    equal(f.snapshot().pending, 0);
    equal(f.values.get(f.openKey), "1");
    equal(f.snapshot().open, true);
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 0);
    await f.hit();
    equal(f.values.has(f.openKey), false);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: three hits on newer OPEN during stale cold hit read finish close", async () => {
    const f = make({initial:0});
    f.seed({bucket:1,observed:19,pending:0,lastFlushAt:-Infinity});
    const pause = f.pause("get", f.openKey);
    const hitting = f.hit();
    await pause.started;
    await f.miss(f.now());
    equal(f.snapshot().stage, "marker");
    await f.hit(); await f.hit(); await f.hit();
    equal(await f.isOpen(), true);
    pause.resume(); await hitting;
    equal(f.snapshot().stage, null);
    equal(f.snapshot().open, false);
    equal(f.values.has(f.openKey), false);
    equal(f.writes.filter(x=>x[1]===f.openKey).length, 0);
    equal(f.snapshot().pending, 1);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: three hits on newer OPEN during old close cleanup finish close", async () => {
    const f = make();
    await f.miss(f.now());
    await f.hit(); await f.hit();
    f.tick(1000);
    const pause = f.pause("delete", f.hitKey);
    const closing = f.hit();
    await pause.started;
    f.seed({bucket:1,observed:19,pending:0,lastFlushAt:-Infinity});
    await f.miss(f.now());
    equal(f.snapshot().stage, "marker");
    await f.hit(); await f.hit(); await f.hit();
    pause.resume(); await closing;
    equal(f.snapshot().stage, null);
    equal(f.snapshot().open, false);
    equal(f.values.has(f.openKey), false);
    equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length, 1);
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 1);
    equal(f.snapshot().pending, 1);
    equal(f.rateViolations.length, 0);
  });
  for (const point of ["delete"]) {
    for (const newerHits of [0, 3]) {
      test("SEC-798: expired old OPEN close " + point + " cannot erase newer repair (" + newerHits + " hits)", async () => {
        const f = make();
        await f.miss(f.now());
        await f.hit(); await f.hit();
        if (point === "delete") f.tick(1000);
        const pause = f.pause(point, f.openKey);
        const closing = f.hit();
        await pause.started;
        // Both the original remote marker and the close's local TTL expire.
        // A fresh probe releases the old OPEN; a new bucket crosses threshold
        // while the old close still owns its asynchronous write lock.
        f.tick(90001);
        equal(await f.isOpen(), false);
        f.seed({bucket:Math.floor(f.now()/60000),observed:19,pending:0,lastFlushAt:-Infinity});
        await f.miss(f.now());
        equal(f.snapshot().stage, "marker");
        equal(await f.isOpen(), true);
        for (let i=0; i<newerHits; i++) await f.hit();
        pause.resume(); await closing;
        equal(f.snapshot().stage, null);
        equal(f.snapshot().pending, 1);
        equal(f.snapshot().open, newerHits === 0);
        equal(f.values.has(f.openKey), newerHits === 0);
        // Initial OPEN cleanup is the only streak delete; stale close must
        // neither erase the new intent nor clean up its hit bookkeeping.
        equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.hitKey).length, 1);
        equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, point === "delete" ? 1 : 0);
        equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length, newerHits === 0 ? 2 : 1);
        equal(f.rateViolations.length, 0);
      });
    }
  }
  for (const phase of ["get"]) {
    for (const elapsed of [89999, 90000, 90001, 180000]) {
      for (const freshMarker of [false, true]) {
        test("SEC-798: close deadline without newer local revision (" + phase + "/" + elapsed + "/" + freshMarker + ")", async () => {
          const f = make();
          await f.miss(f.now());
          await f.hit(); await f.hit();
          const startedAt = f.now();
          const pause = f.pause(phase, f.openKey);
          const closing = f.hit();
          await pause.started;
          const revision = f.snapshot().revision;
          // Keep the marker read in flight while the local OPEN deadline advances.
          f.tick(elapsed);
          f.replaceRemoteMarker(freshMarker);
          pause.resume(); await closing;
          const expired = elapsed >= 90000;
          equal(f.now() - startedAt, elapsed);
          equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, expired ? 0 : 1);
          equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.hitKey).length, expired ? 1 : 2);
          equal(f.snapshot().closeInFlight, false);
          equal(f.rateViolations.length, 0);
          // This local deadline fence is not a cross-isolate CAS; a
          // replacement before the deadline remains best-effort.
          equal(f.values.has(f.openKey), expired && freshMarker);
          if (expired) {
            equal(f.snapshot().revision, revision + (phase === "get" ? 1 : 0));
            equal(await f.isOpen(), freshMarker);
          }
        });
      }
    }
  }
  for (const markerPhase of ["existing GET", "missing GET", "missing PUT"]) {
    for (const priorHits of [0, 1, 2]) {
      for (const earnedHits of [0, 1, 2, 3]) {
        test("SEC-798: " + markerPhase + " keeps only post-miss hits (" + priorHits + " prior, " + earnedHits + " earned)", async () => {
          const f = make({initial:0});
          f.values.set(f.openKey, "1");
          equal(await f.isOpen(), true);
          for (let i=0; i<priorHits; i++) await f.hit();
          if (markerPhase !== "existing GET") f.values.delete(f.openKey);
          f.seed({bucket:1,observed:1,pending:1,lastFlushAt:-Infinity});
          const pause = f.pause(markerPhase === "missing PUT" ? "put" : "get", f.openKey);
          const flushing = f.miss(f.now());
          await pause.started;
          for (let i=0; i<earnedHits; i++) await f.hit();
          pause.resume(); await flushing;
          equal(f.values.get(f.missKey), "1");
          equal(f.snapshot().pending, 0);
          const closeDeferredByMarkerWrite = markerPhase !== "existing GET";
          equal(f.snapshot().open, closeDeferredByMarkerWrite || earnedHits < 3);
          equal(f.values.has(f.openKey), closeDeferredByMarkerWrite || earnedHits < 3);
          equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length,
            markerPhase === "existing GET" ? 0 : 1);
          if (earnedHits < 3) {
            for (let i=earnedHits; i<2; i++) await f.hit();
            equal(f.values.has(f.openKey), true);
            await f.hit();
          }
          if (f.snapshot().open) {
            f.tick(1000);
            await f.hit();
          }
          equal(f.values.has(f.openKey), false);
          equal(f.snapshot().open, false);
          equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 1);
          equal(f.rateViolations.length, 0);
        });
      }
    }
  }
  test("SEC-798: expired missing-marker read cannot start a new OPEN PUT", async () => {
    const f = make({initial:0});
    f.values.set(f.openKey, "1");
    equal(await f.isOpen(), true);
    f.tick(89999);
    f.values.delete(f.openKey);
    f.seed({bucket:2,observed:1,pending:1,lastFlushAt:-Infinity});
    const pause = f.pause("get", f.openKey);
    const flushing = f.miss(f.now());
    await pause.started;
    f.tick(2);
    pause.resume(); await flushing;
    equal(f.values.has(f.openKey), false);
    equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length, 0);
    equal(f.snapshot().pending, 1);
    f.tick(1000);
    await f.miss(f.now());
    equal(f.values.get("public:degraded_circuit:miss:2"), "2");
    equal(f.snapshot().pending, 0);
    equal(f.snapshot().open, false);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: stale missing-marker PUT receipt requires a fresh closed-state probe", async () => {
    const f = make({initial:0});
    f.values.set(f.openKey, "1");
    equal(await f.isOpen(), true);
    f.tick(89999);
    f.values.delete(f.openKey);
    f.seed({bucket:2,observed:1,pending:1,lastFlushAt:-Infinity});
    const pause = f.pauseMarker();
    const flushing = f.miss(f.now());
    await pause.started;
    f.tick(2);
    equal(await f.isOpen(), false);
    pause.resume(); await flushing;
    equal(f.values.get(f.openKey), "1");
    equal(f.values.get("public:degraded_circuit:miss:2"), "1");
    equal(f.snapshot().pending, 0);
    equal(f.snapshot().open, false);
    equal(f.snapshot().known, false);
    equal(await f.isOpen(), true);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: expired OPEN read cannot resurrect a newer closed generation", async () => {
    const f = make({initial:0});
    f.values.set(f.openKey, "1");
    equal(await f.isOpen(), true);
    f.tick(89999);
    f.seed({bucket:2,observed:1,pending:1,lastFlushAt:-Infinity});
    const pause = f.pause("get", f.openKey);
    const flushing = f.miss(f.now());
    await pause.started;
    f.tick(2);
    f.values.delete(f.openKey);
    equal(await f.isOpen(), false);
    pause.resume(); await flushing;
    equal(f.snapshot().open, false);
    equal(f.snapshot().pending, 0);
    equal(f.values.get("public:degraded_circuit:miss:2"), "1");
    equal(f.writes.filter(x=>x[1]===f.openKey).length, 0);
    equal(f.rateViolations.length, 0);
  });
  test("SEC-798: stale closed marker read preserves newer probe OPEN and its hits", async () => {
    const f = make({initial:0});
    const pause = f.pause("get", f.openKey);
    const flushing = f.miss(f.now());
    await pause.started;
    f.values.set(f.openKey, "1");
    equal(await f.isOpen(), true);
    await f.hit(); await f.hit(); await f.hit();
    pause.resume(); await flushing;
    equal(f.snapshot().pending, 0);
    equal(f.values.get(f.missKey), "1");
    equal(f.snapshot().open, false);
    equal(f.values.has(f.openKey), false);
    equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 1);
    equal(f.rateViolations.length, 0);
  });
  for (const observations of ["HHH", "HHMH", "HMHH", "HMHMH"]) {
    test("SEC-798: strict consecutive recovery " + observations, async () => {
      const f = make({initial:0});
      f.values.set(f.openKey, "1");
      equal(await f.isOpen(), true);
      let streak = 0;
      for (const observation of observations) {
        if (observation === "H") { await f.hit(); streak += 1; }
        else {
          const beforeReads = f.reads.length, beforeWrites = f.writes.length;
          await f.miss(f.now()); streak = 0;
          equal(f.reads.length, beforeReads);
          equal(f.writes.length, beforeWrites);
        }
        equal(f.values.has(f.openKey), streak < 3);
      }
      if (streak < 3) {
        for (let i = streak; i < 3; i++) await f.hit();
      }
      equal(f.values.has(f.openKey), false);
      equal(f.rateViolations.length, 0);
    });
  }
  for (const op of ["get", "put"]) {
    test("SEC-798: later miss breaks recovery during counter " + op, async () => {
      const f = make({initial:0});
      f.values.set(f.openKey, "1");
      equal(await f.isOpen(), true);
      f.seed({bucket:1,observed:1,pending:1,lastFlushAt:-Infinity});
      const pause = f.pause(op, op === "get" ? f.openKey : f.missKey);
      const flushing = f.miss(f.now());
      await pause.started;
      await f.hit(); await f.hit(); await f.miss(f.now()); await f.hit();
      pause.resume(); await flushing;
      equal(f.values.has(f.openKey), true);
      equal(f.values.get(f.missKey), "1");
      await f.hit();
      equal(f.values.has(f.openKey), true);
      await f.hit();
      if (f.snapshot().open) {
        f.tick(1000);
        await f.hit();
      }
      equal(f.values.has(f.openKey), false);
      equal(f.rateViolations.length, 0);
    });
    test("SEC-798: later miss breaks recovery during marker repair " + op, async () => {
      const f = make({fault:"marker"});
      await f.miss(f.now());
      f.tick(1000);
      const pause = f.pause(op, f.openKey);
      const repairing = f.miss(f.now());
      await pause.started;
      await f.hit(); await f.hit(); await f.miss(f.now()); await f.hit();
      pause.resume(); await repairing;
      equal(f.values.has(f.openKey), true);
      await f.hit();
      equal(f.values.has(f.openKey), true);
      await f.hit();
      if (f.snapshot().open) {
        f.tick(1000);
        await f.hit();
      }
      equal(f.values.has(f.openKey), false);
      equal(f.rateViolations.length, 0);
    });
  }
  for (const phase of ["get"]) {
    for (const postMissHits of [0,1,3]) {
      test("SEC-798: miss invalidates close " + phase + "/" + postMissHits, async () => {
        const f = make();
        await f.miss(f.now());
        await f.hit(); await f.hit();
        const pause = f.pause(phase, f.openKey);
        const closing = f.hit();
        await pause.started;
        await f.miss(f.now());
        for (let i=0;i<postMissHits;i++) await f.hit();
        pause.resume(); await closing;
        // The miss invalidates the in-flight GET receipt before DELETE is issued.
        // All post-miss hits remain earned, but a later request must re-probe.
        equal(f.values.has(f.openKey), true);
        equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, 0);
        if (postMissHits < 3) {
          for (let i=postMissHits;i<3;i++) await f.hit();
        }
        if (f.snapshot().open) {
          f.tick(1000);
          await f.hit();
        }
        equal(f.values.has(f.openKey), false);
        equal(f.rateViolations.length, 0);
      });
    }
  }
  // A miss invalidates an unissued close; it cannot retract an already issued
  // provider DELETE. Characterize both acknowledgement-ambiguity outcomes.
  for (const outcome of ["acknowledged", "open-delete-before", "open-delete-after"]) {
    for (const freshHits of [0, 1, 2, 3]) {
      for (const badLogger of [false, true]) {
        test("SEC-798: issued OPEN DELETE receipt/" + outcome + "/" + freshHits + "/" + badLogger, async () => {
          const f = make({ fault: outcome === "acknowledged" ? null : outcome, badLogger });
          await f.miss(f.now());
          equal(f.values.get(f.openKey), "1");
          equal(f.values.get(f.missKey), "20");
          await f.hit(); await f.hit();
          // The OPEN marker was just acknowledged; wait for the per-key slot
          // before starting the deliberately paused DELETE.
          f.tick(1000);
          const paused = f.pause("delete", f.openKey);
          const closing = f.hit();
          await paused.started;
          equal(f.snapshot().closeInFlight, true);
          await f.miss(f.now());
          for (let i = 0; i < freshHits; i++) await f.hit();
          equal(f.values.get(f.openKey), "1");
          paused.resume(); await closing;
          // A failed-before-mutation DELETE leaves OPEN in place until the
          // per-key slot is available for the later request's retry.
          const stillOpen = outcome !== "acknowledged" &&
            (freshHits < 3 || (outcome === "open-delete-before" && freshHits === 3));
          const deletes = () => f.writes.filter(x => x[0] === "delete" && x[1] === f.openKey).length;
          equal(f.snapshot().open, stillOpen);
          equal(f.snapshot().closeInFlight, false);
          equal(f.values.has(f.openKey), stillOpen && outcome === "open-delete-before");
          equal(deletes(), 1);
          if (stillOpen) {
            for (let i = freshHits; i < 3; i++) {
              equal(f.snapshot().open, true);
              await f.hit();
            }
          }
          if (f.snapshot().open) {
            f.tick(1000);
            await f.hit();
          }
          equal(f.snapshot().open, false);
          equal(f.values.has(f.openKey), false);
          equal(deletes(), outcome === "open-delete-before" ? 2 : 1);
          equal(f.values.get(f.missKey), "20");
          equal(f.writes.filter(x => x[0] === "put" && x[1] === f.missKey).length, 1);
          equal(f.writes.filter(x => x[0] === "put" && x[1] === f.openKey).length, 1);
          equal(f.rateViolations.length, 0);
        });
      }
    }
  }
  test("SEC-798: delayed observation before current OPEN cannot reset recovery", async () => {
    const f = make({initial:0});
    const old = f.now();
    const oldGeneration = f.snapshot().openGeneration;
    f.tick(1000);
    f.values.set(f.openKey,"1");
    equal(await f.isOpen(),true);
    await f.hit(); await f.hit();
    await f.missWithGeneration(old, oldGeneration);
    await f.hit();
    equal(f.values.has(f.openKey),false);
    equal(f.rateViolations.length,0);
  });

  for (const fail of [false,true]) {
    for (const freshHits of [2,3]) {
      test("SEC-798: shared newer-repair and miss recheck budget " + fail + "/" + freshHits, async () => {
        const f = make({initial:0});
        f.seed({bucket:1,observed:19,pending:0,lastFlushAt:-Infinity});
        const pause = f.pause("get", f.openKey);
        const hitting = f.hit();
        await pause.started;
        await f.miss(f.now());
        equal(f.snapshot().stage,"marker");
        await f.hit(); await f.hit();
        await f.miss(f.now());
        for (let i=0;i<freshHits;i++) await f.hit();
        if (fail) f.failNextOpenGet();
        const before = f.reads.length;
        pause.resume(); await hitting;
        if (freshHits === 3) {
          equal(f.reads.length-before,1);
          equal(f.snapshot().open,fail);
          equal(f.snapshot().stage,fail ? "marker" : null);
          if (fail) {
            await f.hit();
            equal(f.snapshot().open,false);
            equal(f.snapshot().stage,null);
          }
        } else {
          // The still-unearned close must not run; unfinished marker repair
          // can be attempted, including a best-effort failure.
          equal(f.snapshot().open,true);
          equal(f.reads.length-before <= 2,true);
          if (fail) equal(f.snapshot().stage,"marker");
        }
        equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length,0);
        equal(f.rateViolations.length,0);
      });
    }
  }

  for (const freshHits of [0,1,2,3]) {
    test("SEC-798: stale absent marker cannot close after an intervening miss/" + freshHits, async () => {
      const f = make({fault:"marker"});
      await f.miss(f.now());
      equal(f.snapshot().stage,"marker");
      equal(f.values.get(f.missKey),"20");
      await f.hit(); await f.hit();
      const pause = f.pause("get", f.openKey);
      const closing = f.hit();
      await pause.started;
      await f.miss(f.now());
      for (let i=0;i<freshHits;i++) await f.hit();
      const reads = f.reads.length;
      pause.resume(); await closing;
      equal(f.snapshot().open,freshHits < 3);
      equal(f.snapshot().stage,freshHits < 3 ? "marker" : null);
      equal(f.reads.length-reads,freshHits === 3 ? 1 : 0);
      equal(f.values.get(f.missKey),"20");
      equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.missKey).length,1);
      equal(f.values.has(f.openKey),false);
      if (freshHits < 3) {
        for (let i=freshHits;i<3;i++) await f.hit();
        equal(f.snapshot().open,false);
        equal(f.snapshot().stage,null);
      }
      equal(f.rateViolations.length,0);
    });
  }

  for (const duringHits of [0,2]) {
    test("SEC-798: miss during first OPEN discovery invalidates provisional hit/" + duringHits, async () => {
      const f = make({initial:0});
      f.replaceRemoteMarker(true);
      const pause = f.pause("get",f.openKey);
      const discovering = f.hit();
      await pause.started;
      const before = f.reads.length;
      await f.miss(f.now());
      for (let i=0;i<duringHits;i++) await f.hit();
      equal(f.reads.length,before);
      pause.resume(); await discovering;
      equal(f.snapshot().open,true);
      equal(f.snapshot().pending,1);
      await f.hit(); await f.hit();
      equal(f.values.has(f.openKey),true);
      equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length,0);
      await f.hit();
      equal(f.snapshot().open,false);
      equal(f.values.has(f.openKey),false);
      equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length,1);
      equal(f.rateViolations.length,0);
    });
  }
  for (const staleMiss of [false,true]) {
    test("SEC-798: cold discovery preserves an uninterrupted provisional hit/" + staleMiss, async () => {
      const f = make({initial:0});
      const old = f.now();
      f.tick(1000);
      f.replaceRemoteMarker(true);
      const pause = f.pause("get",f.openKey);
      const discovering = f.hit();
      await pause.started;
      if (staleMiss) await f.miss(old);
      pause.resume(); await discovering;
      equal(f.snapshot().open,true);
      await f.hit();
      equal(f.values.has(f.openKey),true);
      await f.hit();
      equal(f.values.has(f.openKey),false);
      equal(f.rateViolations.length,0);
    });
  }
  test("SEC-798: cold missing-marker discovery with intervening miss retains pending count", async () => {
    const f = make({initial:0});
    const pause = f.pause("get",f.openKey);
    const discovering = f.hit();
    await pause.started;
    await f.miss(f.now());
    pause.resume(); await discovering;
    equal(f.snapshot().open,false);
    equal(f.snapshot().pending,1);
    equal(f.values.has(f.openKey),false);
    f.tick(1000); await f.miss(f.now());
    equal(f.values.get(f.missKey),"2");
    equal(f.snapshot().pending,0);
    equal(f.rateViolations.length,0);
  });


  for (const phase of ["marker-get","counter-get","counter-put","counter-reject"]) {
    for (const count of [19,20]) {
      test("SEC-798: fresh threshold during expired OPEN counter flush/" + phase + "/" + count, async () => {
        const f = make({initial:0,fault:phase === "counter-reject" ? "counter" : null});
        f.replaceRemoteMarker(true);
        equal(await f.isOpen(),true);
        f.seed({bucket:1,observed:1,pending:1,lastFlushAt:-Infinity});
        const gate = f.pause(phase.endsWith("get") ? "get" : "put",
          phase === "marker-get" ? f.openKey : f.missKey);
        const flushing = f.miss(f.now());
        await gate.started;
        f.tick(120000);
        const activeKey = "public:degraded_circuit:miss:3";
        const oldWrites = f.writes.length;
        for (let i=0;i<count;i++) await f.miss(f.now());
        f.failNextOpenGet();
        const during = await f.isOpen();
        const pendingBefore = f.snapshot().pending;
        const stageBefore = f.snapshot().stage;
        const writesBefore = f.writes.length;
        gate.resume(); await flushing;
        equal(during,count === 20);
        equal(pendingBefore,count);
        equal(stageBefore,count === 20 ? "marker" : null);
        equal(writesBefore,oldWrites);
        equal(f.values.get(f.missKey),phase === "counter-put" ? "1" : "0");
        equal(f.snapshot().pending,count);
        equal(f.writes.filter(x=>x[1]===activeKey).length,0);
        if (count === 20) {
          equal(await f.isOpen(),true);
          equal(f.snapshot().stage,"marker");
          f.tick(1000); await f.miss(f.now());
          equal(f.values.get(f.openKey),"1");
          equal(f.values.get(activeKey),"20");
          equal(f.snapshot().pending,0);
          equal(f.snapshot().stage,null);
          equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length,1);
          equal(f.writes.filter(x=>x[0]==="put"&&x[1]===activeKey).length,1);
        } else {
          f.failNextOpenGet();
          equal(await f.isOpen(),false);
          equal(f.writes.filter(x=>x[1]===f.openKey).length,0);
        }
        equal(f.rateViolations.length,0);
      });
    }
  }


  for (const phase of ["get","delete"]) {
    for (const [count,freshHits] of [[19,0],[20,0],[20,3]]) {
      test("SEC-798: fresh threshold during expired OPEN close/" + phase + "/" + count + "/" + freshHits, async () => {
        const f = make();
        await f.miss(f.now());
        await f.hit(); await f.hit();
        if (phase === "delete") f.tick(1000);
        const gate = f.pause(phase,f.openKey);
        const closing = f.hit();
        await gate.started;
        f.tick(120000);
        const activeKey = "public:degraded_circuit:miss:" + Math.floor(f.now()/60000);
        const before = f.writes.length;
        for (let i=0;i<count;i++) await f.miss(f.now());
        if (count === 19) f.failNextOpenGet();
        const during = await f.isOpen();
        const pending = f.snapshot().pending;
        const stage = f.snapshot().stage;
        for (let i=0;i<freshHits;i++) await f.hit();
        const writesBefore = f.writes.length;
        gate.resume(); await closing;
        equal(during,count === 20);
        equal(pending,count);
        equal(stage,count === 20 ? "marker" : null);
        equal(writesBefore,before);
        equal(f.snapshot().pending,count);
        equal(f.writes.filter(x=>x[1]===activeKey).length,0);
        if (count === 20) {
          equal(f.snapshot().stage,null);
          equal(f.snapshot().open,freshHits < 3);
          equal(f.values.has(f.openKey),freshHits < 3);
          equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length,freshHits < 3 ? 2 : 1);
          equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.hitKey).length,1);
          equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length,phase === "delete" ? 1 : 0);
        } else {
          f.failNextOpenGet();
          equal(await f.isOpen(),false);
          equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length,1);
        }
        equal(f.values.get(f.missKey),"20");
        equal(f.rateViolations.length,0);
      });
    }
  }
  for (const rejected of [false,true]) {
    test("SEC-798: expired counter flush marker PUT cannot replace fresh threshold/" + rejected, async () => {
      const f = make({initial:0,fault:rejected ? "marker" : null});
      f.replaceRemoteMarker(true);
      equal(await f.isOpen(),true);
      f.replaceRemoteMarker(false);
      f.seed({bucket:1,observed:1,pending:1,lastFlushAt:-Infinity});
      const gate = f.pause("put",f.openKey);
      const flushing = f.miss(f.now());
      await gate.started;
      f.tick(120000);
      const activeKey = "public:degraded_circuit:miss:3";
      for (let i=0;i<20;i++) await f.miss(f.now());
      equal(await f.isOpen(),true);
      equal(f.snapshot().stage,"marker");
      equal(f.snapshot().pending,20);
      equal(f.writes.length,1);
      const revision = f.snapshot().revision;
      f.failNextOpenGet();
      gate.resume(); await flushing;
      equal(f.snapshot().revision,revision);
      equal(f.snapshot().stage,"marker");
      equal(f.snapshot().pending,20);
      equal(f.values.get(f.missKey),"0");
      f.tick(1000); await f.miss(f.now());
      equal(f.values.get(activeKey),"20");
      equal(f.snapshot().pending,0);
      equal(f.values.get(f.openKey),"1");
      equal(f.writes.filter(x=>x[0]==="put"&&x[1]===f.openKey).length,rejected ? 2 : 1);
      equal(f.writes.filter(x=>x[0]==="put"&&x[1]===activeKey).length,1);
      equal(f.rateViolations.length,0);
    });
  }

}


function registerDeadlineTests(test, equal, runtime) {
  for (const age of [0, 30000, 89000]) {
    for (const delta of [-1, 0, 1]) {
      for (const present of [false, true]) {
        test("SEC-798: aged OPEN receipt never extends original close deadline/" + age + "/" + delta + "/" + present, async () => {
          const f = createFixture(runtime);
          await f.miss(f.now());
          f.tick(age);
          await f.hit(); await f.hit();
          const gate = f.pause("get", f.openKey);
          const closing = f.hit();
          await gate.started;
          f.tick(90000 - age + delta);
          f.replaceRemoteMarker(present);
          gate.resume(); await closing;
          const expired = delta >= 0;
          equal(f.writes.filter(x=>x[0]==="delete"&&x[1]===f.openKey).length, expired ? 0 : 1);
          equal(f.values.has(f.openKey), expired && present);
          equal(f.snapshot().closeInFlight,false);
          equal(f.rateViolations.length,0);
          if (expired) {
            equal(await f.isOpen(), present);
            if (present) {
              await f.hit(); await f.hit();
              equal(f.values.has(f.openKey),true);
              await f.hit();
              equal(f.values.has(f.openKey),false);
              equal(f.rateViolations.length,0);
            }
          }
        });
      }
    }
  }
}


function registerKnownMarkerDeadlineTests(test, equal, runtime) {
  const openDeletes = f => f.writes.filter(x => x[0] === "delete" && x[1] === f.openKey).length;
  for (const path of ["first-get", "second-get", "put"]) {
    for (const age of [1000, 60000, 89000]) {
      for (const delta of [-1, 0, 1]) {
        test("SEC-798: marker repair preserves known deadline only for GET/" + path + "/" + age + "/" + delta, async () => {
          let f, retrying = false, markerReads = 0;
          const wrapped = (get, ...args) => runtime(() => {
            const kv = get();
            return { ...kv, async get(key) {
              if (retrying && key === f.openKey && ++markerReads === 2 && path === "second-get") {
                f.replaceRemoteMarker(true);
              }
              return kv.get(key);
            }};
          }, ...args);
          f = createFixture(wrapped, {fault:"marker"});
          const deadline = f.now() + 90000;
          await f.miss(f.now());
          equal(f.snapshot().stage, "marker");
          f.tick(age);
          if (path === "first-get") f.replaceRemoteMarker(true);
          retrying = true;
          await f.miss(f.now());
          retrying = false;
          equal(markerReads, path === "first-get" ? 1 : 2);
          equal(f.snapshot().stage, null);
          equal(f.snapshot().pending, 0);
          equal(f.values.get(f.missKey), "20");
          f.tick(deadline - f.now() - 1);
          await f.hit(); await f.hit();
          f.tick(delta + 1);
          f.replaceRemoteMarker(true);
          await f.hit();
          // A positive GET preserves the old deadline. At age=89s the
          // repair cleanup also consumed the hit-streak key's write slot, so
          // neither a GET receipt nor a PUT receipt can close before +1000ms.
          const closes = path === "put"
            ? age < 89000 || delta >= 0
            : age < 89000 && delta < 0;
          equal(openDeletes(f), closes ? 1 : 0);
          equal(f.values.has(f.openKey), !closes);
          equal(f.rateViolations.length, 0);
        });
      }
    }
  }
  for (const op of ["counter-put", "open-get"]) {
    for (const age of [60000, 89000]) {
      for (const delta of [-1, 0, 1]) {
        for (const present of [false, true]) {
          for (const hits of [0, 2, 3]) {
            test("SEC-798: miss flush retains known OPEN deadline/" + op + "/" + age + "/" + delta + "/" + present + "/" + hits, async () => {
              const f = createFixture(runtime, {initial:0});
              f.replaceRemoteMarker(true);
              equal(await f.isOpen(), true);
              const deadline = f.now() + 90000;
              f.tick(age);
              const bucket = Math.floor(f.now() / 60000);
              const counterKey = "public:degraded_circuit:miss:" + bucket;
              f.seed({bucket, observed:1, pending:1, lastFlushAt:-Infinity});
              const gate = op === "counter-put" ? f.pause("put", counterKey) : f.pause("get", f.openKey);
              const flushing = f.miss(f.now());
              await gate.started;
              for (let i = 0; i < hits; i++) await f.hit();
              f.tick(deadline - f.now() + delta);
              f.replaceRemoteMarker(present);
              gate.resume(); await flushing;
              const closes = delta < 0 && present && hits === 3;
              equal(openDeletes(f), closes ? 1 : 0);
              equal(f.values.has(f.openKey), present && !closes);
              equal(f.values.get(counterKey), "1");
              equal(f.snapshot().pending, 0);
              equal(f.rateViolations.length, 0);
            });
          }
        }
      }
    }
  }
}


function registerExpiredRepairHandoffTests(test, equal, runtime) {
  for (const phase of ["marker-reject", "marker-ack", "marker-get", "cleanup-get", "cleanup-delete"]) {
    for (const [count, hits, failSuccessor] of [[19,0,false],[20,0,false],[20,0,true],[20,3,false]]) {
      test("SEC-798: expired OPEN repair handoff/" + phase + "/" + count + "/" + hits + "/" + failSuccessor, async () => {
        const f = createFixture(runtime, { fault: phase === "marker-reject" || phase === "marker-get" ? "marker" :
          phase === "cleanup-get" ? "cleanup" : null });
        let gate, repairing;
        if (phase.endsWith("-get")) {
          await f.miss(f.now());
          f.tick(1000);
          gate = f.pause("get", f.openKey);
          repairing = f.miss(f.now());
        } else {
          gate = phase === "cleanup-delete" ? f.pause("delete", f.hitKey) : f.pauseMarker();
          repairing = f.miss(f.now());
        }
        await gate.started;
        const oldWrites = f.writes.length;
        f.tick(180000 - f.now());
        const activeKey = "public:degraded_circuit:miss:3";
        for (let i=0; i<count; i++) await f.miss(f.now());
        const during = await f.isOpen();
        const pendingDuring = f.snapshot().pending;
        const writesDuring = f.writes.length;
        for (let i=0; i<hits; i++) await f.hit();
        if (failSuccessor) f.failNextOpenGet();
        gate.resume(); await repairing;
        equal(during, true);
        equal(pendingDuring, count);
        equal(writesDuring, oldWrites);
        equal(f.snapshot().pending, count);
        equal(f.values.get(f.missKey), "20");
        equal(f.writes.filter(x=>x[1]===f.missKey).length, 1);
        equal(f.writes.filter(x=>x[1]===activeKey).length, 0);
        if (count === 20 && hits === 0) {
          equal(await f.isOpen(), true);
          equal(f.snapshot().stage, failSuccessor ? "marker" : null);
          if (!failSuccessor) equal(await f.get(f.openKey), "1");
          f.tick(1000); await f.miss(f.now());
          equal(f.snapshot().stage, null);
          equal(f.values.get(activeKey), "20");
          equal(f.snapshot().pending, 0);
          equal(f.writes.filter(x=>x[0]==="put"&&x[1]===activeKey).length, 1);
        } else if (count === 20) {
          equal(f.snapshot().stage, null);
          equal(f.snapshot().open, false);
          equal(await f.get(f.openKey), null);
        } else {
          // Old acknowledged PUT may be visible despite the conservative local deadline.
          if (phase !== "marker-ack") {
            f.failNextOpenGet();
            equal(await f.isOpen(), false);
          }
          equal(f.snapshot().stage, null);
          equal(f.writes.length, oldWrites);
        }
        equal(f.rateViolations.length, 0);
      });
    }
  }
}

// SEC-798: a different isolate can legitimately close an acknowledged
// marker. A single negative GET can also be delayed visibility, and must
// not by itself authorize republication. Share KV, not isolate state.
function registerKnownMarkerSharedKvTests(test, equal, runtime) {
  for (const remote of ["healthy", "remote-three-hit-close", "one-negative-read"]) {
    for (const age of [1000, 30000, 41000, 59000]) {
      test("SEC-798: shared KV acknowledged marker/" + remote + "/" + age, async () => {
        let sharedArgs, negative = false, negativeGets = 0;
        const f = createFixture((...args) => {
          sharedArgs = args;
          const [getKv, ...rest] = args;
          const kv = getKv();
          return runtime(() => ({
            ...kv,
            async get(key) {
              if (negative && key === "public:degraded_circuit:open") {
                negative = false;
                negativeGets++;
                return null;
              }
              return kv.get(key);
            },
          }), ...rest);
        }, { initial: 0 });
        for (let i = 0; i < 19; i++) {
          f.failNextOpenGet();
          await f.miss(f.now());
          f.tick(1000);
        }
        await f.miss(f.now());
        const deadline = f.now() + 90000;
        equal(f.snapshot().known, true);
        equal(f.values.get(f.openKey), "1");
        equal(f.snapshot().pending, 20);
        f.tick(age);
        const other = runtime(...sharedArgs);
        if (remote === "remote-three-hit-close") {
          await other.hit();
          await other.hit();
          await other.hit();
          equal(other.snapshot().open, false);
          equal(f.values.has(f.openKey), false);
        }
        if (remote === "one-negative-read") negative = true;
        const openPuts = () => f.writes.filter(x => x[0] === "put" && x[1] === f.openKey).length;
        const before = openPuts();
        await f.miss(f.now());
        equal(f.snapshot().openUntil, deadline);
        equal(await f.isOpen(), true);
        equal(openPuts(), before);
        equal(f.values.has(f.openKey), remote !== "remote-three-hit-close");
        equal(f.rateViolations.length, 0);
        if (age < 41000) {
          equal(f.snapshot().pending, 0);
          equal(f.values.get(f.missKey), "20");
          equal(negativeGets, remote === "one-negative-read" ? 1 : 0);
        } else {
          // At/after rollover, do not flush the old accumulator.
          equal(f.snapshot().pending, 20);
          equal(negativeGets, 0);
        }
        negative = false;
        f.tick(deadline - f.now());
        equal(await f.isOpen(), false);
      });
    }
  }
}

registerTests(test, assert.equal, runtime);
registerDeadlineTests(test, assert.equal, runtime);
registerKnownMarkerDeadlineTests(test, assert.equal, runtime);
registerExpiredRepairHandoffTests(test, assert.equal, runtime);
registerKnownMarkerSharedKvTests(test, assert.equal, runtime);

// SEC-798: exercise the public best-effort entry points, not just their
// directly awaited bookkeeping helpers. No real provider is contacted.
test("SEC-798: waitUntil registration owns bookkeeping before first KV access", async () => {
  for (const kind of ["miss", "hit"]) {
    for (const mode of ["success", "get-reject", "throw-before", "throw-after", "context-throw", "missing", "non-function"]) {
      const label = kind + "/" + mode;
      const trace = [], lifetimes = [];
      let release, reads = 0, writes = 0;
      const gate = new Promise(resolve => { release = resolve; });
      const context = {
        waitUntil(promise) {
          assert.equal(this, context, label);
          trace.push("register");
          if (mode === "throw-before") throw new Error("registration failed");
          lifetimes.push(promise);
          if (mode === "throw-after") throw new Error("registration failed after capture");
        },
      };
      const kv = {
        async get() {
          reads++;
          await gate;
          if (mode === "get-reject") throw new Error("KV unavailable");
          return null;
        },
        async put() { writes++; },
        async delete() { assert.fail("unexpected delete: " + label); },
      };
      const api = runInNewContext(program + `
        ;({ miss: recordDegradedCircuitR2MissBestEffort,
            hit: recordDegradedCircuitR2HitBestEffort })
      `, {
        getCloudflareContext() {
          if (mode === "context-throw") throw new Error("context unavailable");
          if (mode === "missing") return {};
          if (mode === "non-function") return { ctx: { waitUntil: 1 } };
          return { ctx: context };
        },
        getOperationModeKv() { trace.push("binding"); return kv; },
        Date: { now: () => 60000 },
        performance: { now: () => 0 },
        setTimeout: () => assert.fail("unexpected timer: " + label),
        console: { warn: () => assert.fail("unexpected warning: " + label) },
      });
      const result = api[kind]();
      assert.equal(result, undefined, label);
      const accepted = mode === "success" || mode === "get-reject";
      assert.deepEqual(trace, accepted ? ["register", "binding"] :
        mode.startsWith("throw-") ? ["register"] : [], label);
      assert.equal(reads, accepted ? 1 : 0, label);
      assert.equal(writes, 0, label);
      assert.equal(lifetimes.length, accepted || mode === "throw-after" ? 1 : 0, label);
      let settled = 0;
      for (const lifetime of lifetimes) lifetime.then(() => settled++);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, mode === "throw-after" ? 1 : 0, label);
      release();
      await Promise.all(lifetimes);
      assert.equal(settled, lifetimes.length, label);
      assert.equal(reads, accepted ? (kind === "miss" && mode === "success" ? 2 : 1) : 0, label);
      assert.equal(writes, kind === "miss" && mode === "success" ? 1 : 0, label);
    }
  }
});

test("SEC-798: overlapping waitUntil bookkeeping retains request-local bindings", async () => {
  const active = new AsyncLocalStorage();
  const openKey = "public:degraded_circuit:open";
  const missKey = "public:degraded_circuit:miss:1";
  const trace = [], violations = [];
  let release, reached;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { reached = resolve; });
  function request(name) {
    const state = { name, lifetimes: [] };
    function observe(action) {
      trace.push([name, action]);
      if (active.getStore() !== state) violations.push([name, action]);
    }
    state.ctx = {
      waitUntil(promise) {
        observe("register");
        if (this !== state.ctx) violations.push([name, "receiver"]);
        state.lifetimes.push(promise);
      },
    };
    state.kv = {
      async get(key) {
        observe("get:" + key);
        if (name === "A" && key === openKey) {
          reached();
          await gate;
          observe("resume:" + key);
        }
        return null;
      },
      async put(key, value) { observe("put:" + key + ":" + value); },
      async delete(key) { observe("unexpected-delete:" + key); },
    };
    return state;
  }
  const a = request("A"), b = request("B");
  const api = runInNewContext(program + `
    ;({ miss: recordDegradedCircuitR2MissBestEffort,
        hit: recordDegradedCircuitR2HitBestEffort,
        isOpen: isDegradedD1CircuitOpen })
  `, {
    getCloudflareContext() { return { ctx: active.getStore()?.ctx }; },
    getOperationModeKv() {
      const state = active.getStore();
      trace.push([state?.name, "binding"]);
      if (!state) violations.push(["missing", "binding"]);
      return state?.kv;
    },
    Date: { now: () => 60000 },
    performance: { now: () => 0 },
    setTimeout: () => assert.fail("unexpected timer"),
    console: { warn: () => assert.fail("unexpected warning") },
  });
  try {
    active.run(a, () => api.miss());
    await started;
    assert.equal(await active.run(b, async () => {
      api.hit();
      return api.isOpen();
    }), false);
    await Promise.all(b.lifetimes);
    assert.equal(a.lifetimes.length, 1);
    assert.equal(b.lifetimes.length, 1);
    assert.deepEqual(trace, [
      ["A", "register"], ["A", "binding"], ["A", "get:" + openKey],
      ["B", "register"], ["B", "binding"], ["B", "binding"], ["B", "get:" + openKey],
    ]);
  } finally {
    release();
    await Promise.all(a.lifetimes);
    await Promise.all(b.lifetimes);
  }
  assert.deepEqual(trace.slice(7), [
    ["A", "resume:" + openKey], ["A", "get:" + missKey], ["A", "put:" + missKey + ":1"],
  ]);
  assert.deepEqual(violations, []);
});

// Actual local Workerd request lifetimes + KV, with an injected OpenNext context
// adapter and a host-controlled service binding. No remote resources or CPU claim.
test("SEC-798: local Workerd waitUntil retains originating request KV after response", { timeout: 60_000 }, async () => {
  // Miniflare is pinned by the existing Wrangler dependency in package-lock.json.
  const { Miniflare } = await import("miniflare");
  const worker = [
    'import { AsyncLocalStorage } from "node:async_hooks";',
    'const active = new AsyncLocalStorage();',
    'const trace = [], violations = [];',
    'const Date = { now: () => 60000 };', // deterministic observation window only
    'function getCloudflareContext() { return { ctx: active.getStore()?.ctx }; }',
    'function getOperationModeKv() { const state = active.getStore();',
    '  if (!state) { violations.push("missing binding context"); return undefined; }',
    '  trace.push([state.id, "binding"]); return state.kv; }',
    program,
    'export default { async fetch(request, env, ctx) {',
    '  const route = new URL(request.url).pathname;',
    '  if (route === "/receipt") return Response.json({ trace, violations });',
    '  if (route !== "/A" && route !== "/B") return new Response("unknown", {status: 404});',
    '  const id = route.slice(1), state = { id };',
    '  const observe = action => { trace.push([id, action]);',
    '    if (active.getStore() !== state) violations.push(id + ":" + action); };',
    '  state.ctx = { waitUntil(lifetime) {',
    '    if (this !== state.ctx) violations.push(id + ":receiver");',
    '    ctx.waitUntil(lifetime); observe("registered");',
    '    lifetime.then(() => observe("settled"), () => observe("rejected"));',
    '  } };',
    '  const binding = env.KV;',
    '  state.kv = {',
    '    async get(key) { observe("get:" + key); const value = await binding.get(key);',
    '      if (id === "A" && key === degradedCircuitOpenKey()) {',
    '        observe("paused"); const gate = await env.GATE.fetch("https://gate.invalid/hold");',
    '        if (!gate.ok) throw Error("host gate failed"); await gate.text(); observe("resumed");',
    '      } return value; },',
    '    async put(key, value, options) { observe("put:" + key + ":" + value);',
    '      await binding.put(key, value, options); observe("ack:" + key); },',
    '    async delete(key) { observe("unexpected-delete:" + key); await binding.delete(key); }',
    '  };',
    '  return active.run(state, async () => {',
    '    if (id === "A") { recordDegradedCircuitR2MissBestEffort(); return new Response("scheduled"); }',
    '    recordDegradedCircuitR2HitBestEffort();',
    '    return Response.json({ open: await isDegradedD1CircuitOpen() });',
    '  });',
    '} };',
  ].join("\n");
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  let calls = 0;
  const mf = new Miniflare({
    modules: true, script: worker,
    compatibilityDate: "2025-10-01", compatibilityFlags: ["nodejs_compat"],
    kvNamespaces: ["KV"],
    serviceBindings: { GATE: async request => {
      calls++;
      assert.equal(new URL(request.url).pathname, "/hold");
      entered();
      await gate;
      return new Response("release");
    } },
  });
  const within = async (promise, label, ms = 10_000) => {
    let timeout;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(Error("local Workerd timeout: " + label)), ms);
      })]);
    } finally { clearTimeout(timeout); }
  };
  const openKey = "public:degraded_circuit:open";
  const missKey = "public:degraded_circuit:miss:1";
  const dispatch = async route => {
    const res = await within(mf.dispatchFetch("http://localhost/" + route), route);
    assert.equal(res.status, 200, route);
    return res;
  };
  const receipt = async () => (await dispatch("receipt")).json();
  async function untilSettled(id) {
    const deadline = Date.now() + 10_000;
    do {
      const observed = await receipt();
      if (observed.trace.some(([who, action]) => who === id && action === "settled")) return observed;
      await new Promise(resolve => setTimeout(resolve, 20));
    } while (Date.now() < deadline);
    assert.fail("registered lifetime did not settle: " + id);
  }
  const events = (r, id) => r.trace.filter(([who]) => who === id).map(([, event]) => event);
  try {
    const kv = await within(mf.getKVNamespace("KV"), "get local KV");
    assert.equal(await within(kv.get(openKey), "initial OPEN"), null);
    assert.equal(await within(kv.get(missKey), "initial counter"), null);
    // A's response must return before its registered background work finishes.
    const a = await dispatch("A");
    assert.equal(await a.text(), "scheduled");
    await within(started, "A reached service gate");
    assert.equal(calls, 1);
    const b = await dispatch("B");
    assert.deepEqual(await b.json(), { open: false });
    const pending = await untilSettled("B");
    assert.deepEqual(events(pending, "A"), ["registered", "binding", "get:" + openKey, "paused"]);
    const bEvents = events(pending, "B");
    assert.equal(bEvents[0], "registered");
    assert.equal(bEvents.filter(x => x === "binding").length, 2);
    assert.equal(bEvents.filter(x => x === "get:" + openKey).length, 1);
    assert.equal(bEvents.filter(x => x === "settled").length, 1);
    assert.ok(bEvents.indexOf("binding") < bEvents.indexOf("get:" + openKey));
    assert.ok(bEvents.every(x => ["registered", "binding", "get:" + openKey, "settled"].includes(x)));
    assert.deepEqual(pending.violations, []);
    assert.equal(await within(kv.get(missKey), "counter before release"), null);
    release();
    const done = await untilSettled("A");
    assert.deepEqual(events(done, "A"), ["registered", "binding", "get:" + openKey,
      "paused", "resumed", "get:" + missKey, "put:" + missKey + ":1", "ack:" + missKey, "settled"]);
    assert.deepEqual(events(done, "B"), bEvents);
    assert.deepEqual(done.violations, []);
    assert.equal(calls, 1);
    assert.equal(await within(kv.get(missKey), "acknowledged counter"), "1");
    assert.equal(await within(kv.get(openKey), "OPEN remains absent"), null);
  } finally {
    release();
    await within(mf.dispose(), "dispose", 15_000);
  }
});

// Test-only pre-mutation and commit-then-lost-ACK faults around actual local KV and waitUntil.
// An advancing observation clock keeps retries in the same minute.
test("SEC-798: local Workerd failure receipts keep retry accounting", { timeout: 90_000 }, async () => {
  const { Miniflare } = await import("miniflare");
  const missKey = "public:degraded_circuit:miss:1";
  const openKey = "public:degraded_circuit:open";
  const streakKey = "public:degraded_circuit:hit_streak";
  const within = async (promise, label, ms = 10_000) => {
    let timer;
    try {
      return await Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("local Workerd timeout: " + label)), ms);
      })]);
    } finally { clearTimeout(timer); }
  };
  for (const fault of ["counter", "marker", "cleanup", "marker-delayed",
    "marker-ack-lost", "cleanup-ack-lost", "counter-ack-lost"]) {
    const lostAck = fault.endsWith("-ack-lost");
    const counterFault = fault === "counter" || fault === "counter-ack-lost";
    const markerRetry = fault === "marker" || fault === "marker-delayed";
    const cleanupFault = fault === "cleanup" || fault === "cleanup-ack-lost";
    // Characterize ambiguous counter acknowledgements; this is not an exactly-once guarantee.
    const finalCounter = counterFault ? (lostAck ? "4" : "3") : "20";
    const faultKey = counterFault ? missKey : cleanupFault ? streakKey : openKey;
    const worker = [
      'import { AsyncLocalStorage } from "node:async_hooks";',
      'const fault = ' + JSON.stringify(fault) + ';',
      "\nconst trace = [], violations = [];\nlet now = 60000, monotonicNow = 0;\nlet aCounterAck = false, delayedGet = false;\nconst Date = { now: () => now }; const performance = { now: () => monotonicNow };\nconst active = new AsyncLocalStorage();\nconst setTimeout = (fn, ms) => {\n  const state = active.getStore();\n  trace.push([state?.id, \"wait-start\", null, ms, now]);\n  if (!state) violations.push(\"missing timer context\");\n  return globalThis.setTimeout(() => {\n    now += ms; monotonicNow += ms;\n    trace.push([active.getStore()?.id, \"wait-end\", null, ms, now]);\n    if (active.getStore() !== state) violations.push((state?.id ?? \"unknown\") + \":timer-context\");\n    fn();\n  }, ms);\n};\nfunction getCloudflareContext() { return { ctx: active.getStore()?.ctx }; }\nfunction getOperationModeKv() {\n  const state = active.getStore();\n  if (!state) { violations.push(\"missing binding context\"); return undefined; }\n  return state.kv;\n}\n",
      program,
      "\nexport default { async fetch(request, env, ctx) {\n  const route = new URL(request.url).pathname;\n  if (route === \"/receipt\") return Response.json({ trace, violations });\n  if (![\"/A\", \"/B\", \"/C\", \"/D\"].includes(route)) return new Response(\"unknown\", { status: 404 });\n  if (route === \"/C\") now = 60999, monotonicNow = 999;\n  if (route === \"/D\") now = 61000, monotonicNow = 1000;\n  const id = route.slice(1), state = { id };\n  const observe = (action, key = null, value = null) => {\n    trace.push([id, action, key, value, now]);\n    if (active.getStore() !== state) violations.push(id + \":\" + action);\n  };\n  state.ctx = { waitUntil(lifetime) {\n    if (this !== state.ctx) violations.push(id + \":receiver\");\n    ctx.waitUntil(lifetime); observe(\"registered\");\n    lifetime.then(() => observe(\"settled\"), () => observe(\"rejected\"));\n  } };\n  const binding = env.KV;\n  const lostAck = fault.endsWith(\"-ack-lost\");\n  const counterFault = fault === \"counter\" || fault === \"counter-ack-lost\";\n  const markerFault = fault === \"marker\" || fault === \"marker-delayed\" || fault === \"marker-ack-lost\";\n  const cleanupFault = fault === \"cleanup\" || fault === \"cleanup-ack-lost\";\n  const fail = async (key) => {\n    observe(\"paused\", key);\n    const gate = await env.GATE.fetch(\"https://gate.invalid/hold\");\n    if (!gate.ok) throw Error(\"host gate failed\");\n    await gate.text();\n    observe(\"injected-failure\", key);\n    throw Error(lostAck ? \"injected lost acknowledgement\" : \"injected pre-mutation failure\");\n  };\n  state.kv = {\n    async get(key) {\n      if (id === \"A\" && fault === \"marker-delayed\" && aCounterAck &&\n          !delayedGet && key === degradedCircuitOpenKey()) {\n        delayedGet = true; now += 250;\n      }\n      const value = await binding.get(key); observe(\"get\", key, value); return value;\n    },\n    async put(key, value, options) {\n      observe(\"put\", key, value);\n      const inject = id === \"A\" && ((counterFault && key === degradedCircuitMissKey(1)) ||\n        (markerFault && key === degradedCircuitOpenKey()));\n      if (inject && !lostAck) await fail(key);\n      await binding.put(key, value, options); observe(\"commit-put\", key, value);\n      if (inject && lostAck) await fail(key);\n      observe(\"ack-put\", key, value);\n      if (id === \"A\" && key === degradedCircuitMissKey(1)) aCounterAck = true;\n    },\n    async delete(key) {\n      observe(\"delete\", key);\n      const inject = id === \"A\" && cleanupFault && key === degradedCircuitHitStreakKey();\n      if (inject && !lostAck) await fail(key);\n      await binding.delete(key); observe(\"commit-delete\", key);\n      if (inject && lostAck) await fail(key);\n      observe(\"ack-delete\", key);\n    },\n  };\n  return active.run(state, async () => {\n    if (id === \"B\") {\n      recordDegradedCircuitR2HitBestEffort();\n      return Response.json({ open: await isDegradedD1CircuitOpen() });\n    }\n    recordDegradedCircuitR2MissBestEffort();\n    return new Response(\"scheduled\");\n  });\n} };\n",
    ].join("\n");
    let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    let calls = 0;
    const mf = new Miniflare({
      modules: true, script: worker,
      compatibilityDate: "2025-10-01", compatibilityFlags: ["nodejs_compat"],
      kvNamespaces: ["KV"],
      serviceBindings: { GATE: async request => {
        calls++;
        assert.equal(new URL(request.url).pathname, "/hold");
        entered(); await gate; return new Response("release");
      } },
    });
    const dispatch = async route => {
      const res = await within(mf.dispatchFetch("http://localhost/" + route), fault + "/" + route);
      assert.equal(res.status, 200, fault + "/" + route);
      return res;
    };
    const receipt = async () => (await dispatch("receipt")).json();
    const settled = async id => {
      const deadline = Date.now() + 10_000;
      do {
        const observed = await receipt();
        if (observed.trace.some(([who, event]) => who === id && event === "settled")) return observed;
        await new Promise(resolve => setTimeout(resolve, 20));
      } while (Date.now() < deadline);
      assert.fail(fault + ": lifetime did not settle: " + id);
    };
    const writeEvents = ({ trace }) => trace.filter(([, event]) => event === "put" || event === "delete");
    try {
      const kv = await within(mf.getKVNamespace("KV"), fault + "/namespace");
      const read = key => within(kv.get(key), fault + "/read " + key);
      if (!counterFault) {
        await within(kv.put(missKey, "19"), fault + "/seed counter");
        await within(kv.put(streakKey, "2"), fault + "/seed streak");
        // Allow real elapsed time as well as the deterministic in-worker clock.
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
      assert.equal(await read(openKey), null);
      assert.equal(await (await dispatch("A")).text(), "scheduled");
      await within(started, fault + "/A reached gate");
      assert.equal(calls, 1);
      assert.deepEqual(await (await dispatch("B")).json(), { open: !counterFault });
      const pending = await settled("B");
      assert.ok(pending.trace.some(([id, event]) => id === "A" && event === "paused"));
      assert.ok(!pending.trace.some(([id, event]) => id === "A" && event === "settled"));
      assert.deepEqual(pending.violations, []);
      release();
      const failed = await settled("A");
      assert.equal(failed.trace.filter(([id, event]) => id === "A" && event === "injected-failure").length, 1);
      assert.equal(await read(missKey), counterFault ? (lostAck ? "1" : null) : "20");
      assert.equal(await read(openKey), cleanupFault || fault === "marker-ack-lost" ? "1" : null);
      assert.equal(await read(streakKey), counterFault || fault === "cleanup-ack-lost" ? null : "2");
      const aFaultEvents = failed.trace.filter(([id, event, key]) => id === "A" && key === faultKey &&
        ["put", "delete", "commit-put", "commit-delete", "ack-put", "ack-delete", "injected-failure"].includes(event));
      const operation = cleanupFault ? "delete" : "put";
      assert.deepEqual(aFaultEvents.map(([, event]) => event),
        lostAck ? [operation, "commit-" + operation, "injected-failure"] : [operation, "injected-failure"],
        fault + ": actual mutation is distinct from the returned ACK");
      const before = writeEvents(failed);
      assert.equal(await (await dispatch("C")).text(), "scheduled");
      const early = await settled("C");
      assert.deepEqual(writeEvents(early), before, fault + ": no retry at 999ms");
      // Repeated actual local writes in the lost-ACK controls must also have
      // real elapsed time, independently of the deterministic observation clock.
      if (lostAck) await new Promise(resolve => setTimeout(resolve, 1100));
      assert.equal(await (await dispatch("D")).text(), "scheduled");
      const done = await settled("D");
      const writes = writeEvents(done);
      assert.equal(writes.filter(([, , key]) => key === missKey).length, counterFault ? 2 : 1);
      assert.equal(writes.filter(([, , key]) => key === openKey).length, counterFault ? 0 : markerRetry ? 2 : 1);
      assert.equal(writes.filter(([, , key]) => key === streakKey).length, counterFault ? 0 : cleanupFault ? 2 : 1);
      const commits = done.trace.filter(([, action]) => action === "commit-put" || action === "commit-delete");
      assert.equal(commits.filter(([, , key]) => key === missKey).length, fault === "counter-ack-lost" ? 2 : 1);
      assert.equal(commits.filter(([, , key]) => key === openKey).length, counterFault ? 0 : 1);
      assert.equal(commits.filter(([, , key]) => key === streakKey).length, counterFault ? 0 : fault === "cleanup-ack-lost" ? 2 : 1);
      if (fault === "marker-ack-lost") {
        assert.deepEqual(done.trace.filter(([id, event, key]) => id === "D" && event === "get" && key === openKey),
          [["D", "get", openKey, "1", 61000]], "visible committed marker avoids a repeated PUT");
      }
      const delayed = fault === "marker-delayed";
      const retryAt = 61000;
      assert.ok(writes.slice(before.length).every(([id, , , , at]) => id === "D" && at === retryAt));
      const waits = done.trace.filter(([, event]) => event === "wait-start" || event === "wait-end");
      assert.deepEqual(waits, [], fault + ": 999ms is not retried; 1000ms monotonic elapsed permits the retry");
      if (delayed) {
        assert.deepEqual(writes.filter(([, , key]) => key === openKey), [
          ["A", "put", openKey, "1", 60250],
          ["D", "put", openKey, "1", 61000],
        ]);
        assert.deepEqual(done.trace.filter(([, event, key]) => event === "ack-put" && key === openKey), [
          ["D", "ack-put", openKey, "1", 61000],
        ]);
      }
      const acks = done.trace.filter(([, action]) => action === "ack-put" || action === "ack-delete");
      assert.deepEqual(acks.filter(([, , key]) => key === missKey).map(([, , , value]) => value),
        [finalCounter]);
      assert.equal(acks.filter(([, , key]) => key === openKey).length,
        counterFault || fault === "marker-ack-lost" ? 0 : 1);
      assert.equal(acks.filter(([, , key]) => key === streakKey).length, counterFault ? 0 : 1);
      assert.equal(await read(missKey), finalCounter);
      assert.equal(await read(openKey), counterFault ? null : "1");
      assert.equal(await read(streakKey), null);
      for (const id of ["A", "B", "C", "D"]) {
        assert.equal(done.trace.filter(([who, event]) => who === id && event === "registered").length, 1);
        assert.equal(done.trace.filter(([who, event]) => who === id && event === "settled").length, 1);
      }
      assert.ok(!done.trace.some(([, event]) => event === "rejected"));
      assert.deepEqual(done.violations, []);
      assert.equal(calls, 1);
    } finally {
      release(); await within(mf.dispose(), fault + "/dispose", 15_000);
    }
  }
});
