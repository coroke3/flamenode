import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ABOUT_STATS_BUNDLE_KEY,
  ABOUT_STATS_BUNDLE_MAX_BYTES,
  createAboutStatsBundlePrototypeResponse,
  resolveAboutStatsBundlePrototype,
} from "../src/lib/aboutStatsBundlePrototype.ts";
import {
  createAboutStatsBundleDescriptor,
  emitAboutStatsBundlePrototype,
} from "../scripts/emitAboutStatsBundlePrototype.mjs";

const ORIGIN = "https://flamenode.example";
const statsA = { publicVideos: 120, creators: 42, events: 15 };
const statsB = { publicVideos: 121, creators: 43, events: 16 };

function snapshot(stats, generation = "same-code-sha") {
  const payloadJson = JSON.stringify(stats);
  return JSON.stringify({
    schemaVersion: 1,
    generation,
    key: ABOUT_STATS_BUNDLE_KEY,
    visibility: "public",
    sha256: createHash("sha256").update(payloadJson).digest("hex"),
    payload: stats,
  });
}

function descriptor(stats = statsA, epoch = 7, generation = "same-code-sha") {
  return createAboutStatsBundleDescriptor(snapshot(stats, generation), epoch);
}

test("U02b prototype binds cache identity to payload digest, not source commit or request query", async () => {
  const a = descriptor(statsA, 7, "same-code-sha");
  const b = descriptor(statsB, 7, "same-code-sha");
  const resolvedA = await resolveAboutStatsBundlePrototype(a, 7, ORIGIN);
  const resolvedB = await resolveAboutStatsBundlePrototype(b, 7, ORIGIN);
  assert.ok(resolvedA);
  assert.ok(resolvedB);
  assert.equal(a.sourceGeneration, b.sourceGeneration);
  assert.notEqual(a.contentId, b.contentId);
  assert.notEqual(resolvedA.cacheKey, resolvedB.cacheKey);
  assert.match(resolvedA.cacheKey, /__flamenode_bundle=7\./);
  assert.equal(new URL(resolvedA.cacheKey).pathname, "/api/public/about-stats");
  assert.deepEqual(resolvedA.stats, statsA);
  assert.deepEqual(resolvedB.stats, statsB);
  // Request query strings are not inputs to this function; only trusted origin + descriptor are used.
  assert.equal(resolvedA.cacheKey, (await resolveAboutStatsBundlePrototype(a, 7, ORIGIN)).cacheKey);
});

test("U02b prototype gives rollback content a new activation-epoch cache identity", async () => {
  const old = descriptor(statsA, 7);
  const rollback = descriptor(statsA, 9);
  const oldResolved = await resolveAboutStatsBundlePrototype(old, 7, ORIGIN);
  const rollbackResolved = await resolveAboutStatsBundlePrototype(rollback, 9, ORIGIN);
  assert.ok(oldResolved);
  assert.ok(rollbackResolved);
  assert.equal(old.contentId, rollback.contentId);
  assert.notEqual(old.releaseId, rollback.releaseId);
  assert.notEqual(oldResolved.cacheKey, rollbackResolved.cacheKey);
});

test("U02b prototype rejects a stale activation epoch before returning a cache key", async () => {
  const current = descriptor(statsA, 8);
  assert.equal(await resolveAboutStatsBundlePrototype(current, 7, ORIGIN), null);
  const result = await createAboutStatsBundlePrototypeResponse(current, 7, ORIGIN);
  assert.equal(result.cacheKey, null);
  assert.equal(result.response.status, 503);
  assert.equal(result.response.headers.get("Cache-Control"), "no-store");
  assert.equal(result.response.headers.get("Retry-After"), "30");
  assert.deepEqual(await result.response.json(), { stats: null });
});

test("U02b prototype verifies digest, byte count, canonical JSON, descriptor schema and origin", async () => {
  const good = descriptor();
  const mutations = [
    { ...good, key: "snapshot/other/current.json" },
    { ...good, visibility: "private" },
    { ...good, schemaVersion: 2 },
    { ...good, maxBytes: 128 * 1024 },
    { ...good, sourceGeneration: "" },
    { ...good, activationEpoch: 0 },
    { ...good, releaseId: "wrong" },
    { ...good, payloadSha256: "0".repeat(64) },
    { ...good, contentId: "0".repeat(64) },
    { ...good, payloadBytes: good.payloadBytes + 1 },
    { ...good, payloadJson: JSON.stringify(statsB) },
    { ...good, payloadJson: "{ \"publicVideos\":120,\"creators\":42,\"events\":15 }" },
    { ...good, payloadJson: "not json" },
  ];
  for (const candidate of mutations) {
    assert.equal(await resolveAboutStatsBundlePrototype(candidate, 7, ORIGIN), null);
  }
  assert.equal(await resolveAboutStatsBundlePrototype(good, 7, "https://example.test/path"), null);
  assert.equal(await resolveAboutStatsBundlePrototype(good, 7, "javascript:alert(1)"), null);
});

test("U02b prototype rejects malformed, missing, fractional and negative count payloads", async () => {
  for (const payload of [
    null,
    {},
    { publicVideos: 1, creators: 2 },
    { publicVideos: 1, creators: 2, events: 3, extra: true },
    { publicVideos: -1, creators: 2, events: 3 },
    { publicVideos: 1.5, creators: 2, events: 3 },
    { publicVideos: Number.MAX_SAFE_INTEGER + 1, creators: 2, events: 3 },
    { publicVideos: "1", creators: 2, events: 3 },
  ]) {
    const raw = JSON.stringify({
      schemaVersion: 1,
      generation: "same-code-sha",
      key: ABOUT_STATS_BUNDLE_KEY,
      visibility: "public",
      sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
      payload,
    });
    assert.throws(() => createAboutStatsBundleDescriptor(raw, 7), /invalid public snapshot envelope/);
  }
});

test("U02b prototype enforces the 64 KiB snapshot, payload and descriptor ceilings", () => {
  const tooLarge = { publicVideos: 1, creators: 2, events: "x".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES) };
  const payloadJson = JSON.stringify(tooLarge);
  const raw = JSON.stringify({
    schemaVersion: 1,
    generation: "same-code-sha",
    key: ABOUT_STATS_BUNDLE_KEY,
    visibility: "public",
    sha256: createHash("sha256").update(payloadJson).digest("hex"),
    payload: tooLarge,
  });
  assert.throws(() => createAboutStatsBundleDescriptor(raw, 7), /exceeds 64 KiB/);
  const largeSnapshot = " ".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES + 1);
  assert.throws(() => createAboutStatsBundleDescriptor(largeSnapshot, 7), /snapshot exceeds 64 KiB/);
});

test("U02b prototype emitter writes only a validated generated module and leaves cleanup to caller", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-about-stats-bundle-"));
  try {
    const input = path.join(dir, "current.json");
    const output = path.join(dir, "generated", "aboutStatsBundle.ts");
    fs.writeFileSync(input, snapshot(statsA), "utf8");
    const emitted = emitAboutStatsBundlePrototype({ snapshotPath: input, outputPath: output, activationEpoch: 11 });
    assert.equal(emitted.descriptor.activationEpoch, 11);
    assert.equal(fs.existsSync(output), true);
    const source = fs.readFileSync(output, "utf8");
    assert.match(source, /Generated by emitAboutStatsBundlePrototype/);
    assert.match(source, /aboutStatsBundleDescriptor/);
    assert.ok(source.includes(emitted.descriptor.contentId));
    assert.deepEqual(createAboutStatsBundleDescriptor(fs.readFileSync(input, "utf8"), 11), emitted.descriptor);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("U02b prototype response preserves the existing RH-026 DTO and success cache headers", async () => {
  const result = await createAboutStatsBundlePrototypeResponse(descriptor(), 7, ORIGIN);
  assert.equal(result.response.status, 200);
  assert.equal(result.response.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=1800");
  assert.equal(result.response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.ok(result.cacheKey);
  assert.deepEqual(await result.response.json(), { stats: statsA });
});
