import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(
  new URL("./degradedCircuitBreaker.ts", import.meta.url),
  "utf8",
);
const coreSource = await readFile(
  new URL("./degradedCircuitBreakerCore.ts", import.meta.url),
  "utf8",
);

test("degraded circuitはWorkers isolate globalへKV binding/Promise tailを保持しない", () => {
  const accumulator = source.match(/type MissAccumulator = \{[\s\S]*?\n\};/)?.[0];
  assert.ok(accumulator, "MissAccumulator type");
  assert.doesNotMatch(accumulator, /kv:\s*KVNamespace/);
  assert.doesNotMatch(source, /missFlushTail/);
  assert.match(source, /let missFlushInFlight = false/);
  assert.match(source, /flushPendingMissesIfReady\(\s*kv: KVNamespace,/);
});

test("best-effort bookkeepingはwaitUntil無しでdetached I/Oを開始しない", () => {
  assert.match(source, /function scheduleCircuitBookkeeping\(taskFactory: \(\) => Promise<void>\)/);
  assert.match(source, /if \(!waitUntil\) return/);
  assert.match(source, /let openGenerationRevision = 0/);
  assert.match(source, /const observedOpenGeneration = localCircuitState\.open \? openGenerationRevision : null/);
  assert.match(
    source,
    /scheduleCircuitBookkeeping\(\(\) => recordDegradedCircuitR2Miss\(nowMs, observedOpenGeneration\)\)/,
  );
  assert.match(
    source,
    /scheduleCircuitBookkeeping\(\(\) => recordDegradedCircuitR2Hit\(\)\)/,
  );
});

test("degraded D1 circuit check reuses a bounded isolate-local KV probe", () => {
  assert.match(source, /shouldSkipDegradedCircuitKvProbe\(localCircuitState\.lastKvProbeAt, now\)/);
  assert.match(coreSource, /export const DEGRADED_CIRCUIT_LOCAL_PROBE_MS = 30_000/);
  assert.ok(coreSource.includes("export function shouldSkipDegradedCircuitKvProbe("));
  assert.match(coreSource, /return elapsedMs >= 0 && elapsedMs < DEGRADED_CIRCUIT_LOCAL_PROBE_MS/);
});

test("KV write-slot history uses monotonic pacing and rejects clock rollback", () => {
  assert.ok(source.includes("const MAX_TRACKED_KV_WRITE_KEYS = 16"));
  assert.ok(source.includes("let lastAnyKvWriteAttemptAt = Number.NEGATIVE_INFINITY"));
  assert.ok(source.includes("let kvWriteHistoryOverflowed = false"));
  assert.ok(source.includes("function getLastKvWriteAttemptAt(key: string): number"));
  assert.ok(source.includes("function noteKvWriteAttempt(key: string): void"));
  assert.ok(source.includes("let lastObservedKvWriteClockAt = Number.NEGATIVE_INFINITY"));
  assert.ok(source.includes("let lastObservedKvWriteMonotonicAt = Number.NEGATIVE_INFINITY"));
  assert.ok(source.includes("function observeKvWriteClock(nowMs: number): void"));
  assert.ok(source.includes("function observeKvWriteMonotonicClock(nowMs: number): void"));
  assert.ok(source.includes("observeKvWriteClock(Date.now());"));
  assert.ok(source.includes("const at = performance.now();"));
  assert.ok(source.includes("const nowMs = performance.now();"));
  assert.ok(source.includes("observeKvWriteMonotonicClock(nowMs);"));
  assert.ok(source.includes('if (!Number.isFinite(nowMs) || nowMs < lastObservedKvWriteClockAt)'));
  assert.ok(source.includes('if (!Number.isFinite(nowMs) || nowMs < lastObservedKvWriteMonotonicAt)'));
  assert.ok(source.includes("lastKvWriteAttemptAt.size >= MAX_TRACKED_KV_WRITE_KEYS"));
  assert.ok(source.includes("function hasKvWriteSlot(key: string): boolean"));
  assert.ok(source.includes("return nowMs - getLastKvWriteAttemptAt(key) >= DEGRADED_CIRCUIT_KV_WRITE_INTERVAL_MS;"));
  assert.doesNotMatch(source, /waitForKvWriteSlot|setTimeout\s*\(/);
  assert.doesNotMatch(source, /lastMissWriteKey/);
});
