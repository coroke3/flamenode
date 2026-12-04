import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { WRANGLER_CLI, offlineWranglerEnv } from "../../../scripts/new-worker-dry-run.mjs";
import {
  ABOUT_STATS_BUNDLE_KEY,
  ABOUT_STATS_BUNDLE_MAX_BYTES,
  createAboutStatsBundlePrototypeResponse,
  createAboutStatsBundleCachedResponse,
  resolveAboutStatsBundlePrototype,
} from "../src/lib/aboutStatsBundlePrototype.ts";
import {
  createAboutStatsBundleDescriptor,
  emitAboutStatsBundlePrototype,
  selectAboutStatsProducerReceipt,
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


async function observePrototypeEncoding(candidate) {
  const original = TextEncoder.prototype.encode;
  const sizes = [];
  TextEncoder.prototype.encode = function (value) {
    sizes.push(value.length);
    return original.call(this, value);
  };
  try {
    return { resolved: await resolveAboutStatsBundlePrototype(candidate, 7, ORIGIN), sizes };
  } finally {
    TextEncoder.prototype.encode = original;
  }
}

test("U02b runtime preflight preserves generated descriptors at maximum valid count and generation bounds", async () => {
  const counts = { publicVideos: Number.MAX_SAFE_INTEGER, creators: 0, events: Number.MAX_SAFE_INTEGER };
  const result = await resolveAboutStatsBundlePrototype(descriptor(counts, 7, "\u96ea".repeat(128)), 7, ORIGIN);
  assert.deepEqual(result?.stats, counts);
});

test("U02b runtime preflight rejects unknown, inherited and comma-lookalike fields before encoding", async () => {
  const good = descriptor();
  const { visibility, ...rest } = good;
  const { activationEpoch, contentId, ...other } = good;
  for (const candidate of [
    { ...good, extra: "x" },
    Object.assign(Object.create({ visibility }), rest),
    Object.assign(Object.create({ activationEpoch, contentId }), other, { "activationEpoch,contentId": true }),
  ]) {
    const { resolved, sizes } = await observePrototypeEncoding(candidate);
    assert.equal(resolved, null);
    assert.deepEqual(sizes, []);
  }
  const { response, cacheKey } = await createAboutStatsBundlePrototypeResponse({ ...good, extra: true }, 7, ORIGIN);
  assert.equal(cacheKey, null);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { stats: null });
});

test("U02b runtime preflight rejects oversized strings and byte declarations before encoding", async () => {
  const good = descriptor();
  for (const candidate of [
    { ...good, sourceGeneration: "x".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES + 1) },
    { ...good, payloadJson: "x".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES + 1) },
    { ...good, payloadBytes: ABOUT_STATS_BUNDLE_MAX_BYTES + 1 },
  ]) {
    const { resolved, sizes } = await observePrototypeEncoding(candidate);
    assert.equal(resolved, null);
    assert.deepEqual(sizes, []);
  }
});

test("U02b runtime preflight stops before encoding on impossible canonical length or wrong byte count", async () => {
  const good = descriptor();
  const long = "\u96ea".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES / 2);
  for (const candidate of [
    { ...good, payloadJson: long, payloadBytes: ABOUT_STATS_BUNDLE_MAX_BYTES },
    { ...good, payloadBytes: good.payloadBytes + 1 },
  ]) {
    const { resolved, sizes } = await observePrototypeEncoding(candidate);
    assert.equal(resolved, null);
    assert.deepEqual(sizes, []);
  }
});


test("U02b runtime admits every canonical v1 key order at the 87-byte maximum", async () => {
  const fields = ["publicVideos", "creators", "events"];
  for (const first of fields) for (const second of fields.filter(key => key !== first)) {
    const third = fields.find(key => key !== first && key !== second);
    for (const value of [0, 1, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
      const stats = Object.fromEntries([first,second,third].map(key => [key,value]));
      const good = descriptor(stats,7,"\u96ea".repeat(128));
      assert.equal(good.payloadBytes, Buffer.byteLength(good.payloadJson));
      assert.ok(good.payloadBytes <= 87);
      if (value === Number.MAX_SAFE_INTEGER) assert.equal(good.payloadBytes,87);
      const resolved = await resolveAboutStatsBundlePrototype(good,7,ORIGIN);
      assert.deepEqual(resolved?.stats,stats);
      assert.equal(resolved?.releaseId,good.releaseId);
      assert.match(resolved?.cacheKey,/__flamenode_bundle=7\./);
    }
  }
});

test("U02b self-digested invalid stats are rejected before UTF-8 allocation or SHA-256", async () => {
  const good = descriptor();
  const raw = good.payloadJson;
  const malformed = [
    "", "null", "[]", "{}", "{", raw+" ", "\uFEFF"+raw,
    '{"publicVideos":-0,"creators":42,"events":15}',
    '{"publicVideos":120.0,"creators":42,"events":15}',
    '{"publicVideos":1.2e2,"creators":42,"events":15}',
    '{"public\\u0056ideos":120,"creators":42,"events":15}',
    '{"publicVideos":119,"publicVideos":120,"creators":42,"events":15}',
    JSON.stringify({...statsA,events:1.5}),
    JSON.stringify({...statsA,events:Number.MAX_SAFE_INTEGER+1}),
    JSON.stringify({...statsA,events:"\u96ea"}),
    JSON.stringify({...statsA,extra:1}),
    raw + " ".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES - raw.length),
    "\u96ea".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES/2),
    "[".repeat(32768)+"]".repeat(32768),
  ];
  const originalDigest = crypto.subtle.digest;
  let hashes = 0;
  crypto.subtle.digest = function(...args) {
    hashes++;
    return originalDigest.apply(this,args);
  };
  try {
    for (const payloadJson of malformed) {
      const digest = createHash("sha256").update(payloadJson,"utf8").digest("hex");
      const candidate = {...good,payloadJson,payloadBytes:Buffer.byteLength(payloadJson),
        contentId:digest,payloadSha256:digest,releaseId:"7."+digest};
      const { resolved,sizes } = await observePrototypeEncoding(candidate);
      assert.equal(resolved,null);
      assert.deepEqual(sizes,[]);
    }
    assert.equal(hashes,0,"invalid schema cannot trigger hashing");
    const result = await resolveAboutStatsBundlePrototype(good,7,ORIGIN);
    assert.deepEqual(result?.stats,statsA);
    assert.equal(hashes,1,"valid content still requires cryptographic verification");
  } finally { crypto.subtle.digest=originalDigest; }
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

test("U02b build emitter agrees with site loader on unique JSON members", async t => {
  const { parseUniqueSnapshotJson } = await import("../../site/src/lib/publicDataLoader.ts");
  const good = snapshot(statsA);
  const goodCases = [
    good, "\n  " + good + " \t",
    good.replace('"generation":', '"gener\\u0061tion":'),
    good.slice(0, -1) + ',"fixtureMetadata":[{"note":"a"},{"note":"b"}]}',
    good.slice(0, -1) + ',"fixtureMetadata":{"note":"a \\"quoted\\" : { [ } ]"}}',
  ];
  const expected = createAboutStatsBundleDescriptor(good, 7);
  for (const raw of goodCases) {
    assert.doesNotThrow(() => parseUniqueSnapshotJson(raw));
    assert.deepEqual(createAboutStatsBundleDescriptor(raw, 7), expected);
  }
  // Equal duplicate values are still ambiguous producer receipts. Exercise
  // literal and equivalent escaped keys, at the envelope and nested levels.
  const duplicateCases = [
    good.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'),
    good.replace('"generation":"same-code-sha"', '"generation":"same-code-sha","gener\\u0061tion":"same-code-sha"'),
    good.replace('"publicVideos":120', '"publicVideos":120,"publicVideos":120'),
    good.replace('"creators":42', '"creators":42,"cre\\u0061tors":42'),
    good.slice(0, -1) + ',"fixtureMetadata":{"note":1,"n\\u006fte":1}}',
  ];
  const f = boundedEmitterFixture(t);
  for (const raw of duplicateCases) {
    assert.throws(() => parseUniqueSnapshotJson(raw), /Ambiguous snapshot JSON member/);
    assert.throws(() => createAboutStatsBundleDescriptor(raw, 7), /invalid snapshot JSON/);
    fs.writeFileSync(f.input, raw);
    assert.throws(() => f.call(), /invalid snapshot JSON/);
    assert.equal(fs.existsSync(f.output), false);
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

function boundedEmitterFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-about-stats-bound-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const input = path.join(dir, "input.json");
  const output = path.join(dir, "output.ts");
  return { input, output, call: () => emitAboutStatsBundlePrototype({
    snapshotPath: input, outputPath: output, activationEpoch: 7,
  }) };
}

test("U02b bounded emitter accepts the exact 64 KiB byte ceiling", t => {
  const f = boundedEmitterFixture(t);
  const raw = snapshot(statsA, "valid");
  fs.writeFileSync(f.input, raw + " ".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES - Buffer.byteLength(raw)));
  assert.equal(f.call().descriptor.sourceGeneration, "valid");
  assert.equal(fs.existsSync(f.output), true);
});

test("U02b bounded emitter rejects one excess byte before output", t => {
  const f = boundedEmitterFixture(t);
  const raw = snapshot(statsA, "valid");
  fs.writeFileSync(f.input, raw + " ".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES + 1 - Buffer.byteLength(raw)));
  assert.throws(f.call, /snapshot exceeds 64 KiB/);
  assert.equal(fs.existsSync(f.output), false);
});

test("U02b bounded emitter preserves valid replacement characters and Unicode", t => {
  const f = boundedEmitterFixture(t);
  const generation = "\uFFFD\u96EA\u{1F680}";
  fs.writeFileSync(f.input, snapshot(statsA, generation));
  assert.equal(f.call().descriptor.sourceGeneration, generation);
});

test("U02b bounded emitter rejects invalid UTF-8 in sourceGeneration before output", t => {
  const f = boundedEmitterFixture(t);
  const raw = Buffer.from(snapshot(statsA, "x"));
  const marker = '"generation":"';
  const offset = raw.indexOf(marker + 'x"') + marker.length;
  assert.ok(offset >= marker.length);
  raw[offset] = 255;
  fs.writeFileSync(f.input, raw);
  assert.throws(f.call, /invalid snapshot UTF-8/);
  assert.equal(fs.existsSync(f.output), false);
});

test("U02b bounded emitter retains rejection of a leading UTF-8 BOM", t => {
  const f = boundedEmitterFixture(t);
  fs.writeFileSync(f.input, "\uFEFF" + snapshot(statsA, "valid"));
  assert.throws(f.call, /invalid snapshot JSON/);
  assert.equal(fs.existsSync(f.output), false);
});

test("U02b bounded emitter rejects growth after the initial size receipt", t => {
  const f = boundedEmitterFixture(t);
  fs.writeFileSync(f.input, snapshot(statsA, "valid"));
  const original = fs.fstatSync;
  fs.fstatSync = function (fd, ...args) {
    const receipt = original(fd, ...args);
    fs.appendFileSync(f.input, " ".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES));
    return receipt;
  };
  try {
    assert.throws(f.call, /snapshot exceeds 64 KiB/);
    assert.equal(fs.existsSync(f.output), false);
  } finally {
    fs.fstatSync = original;
  }
});

test("U02b bounded emitter refuses a directory as snapshot input", t => {
  const f = boundedEmitterFixture(t);
  fs.mkdirSync(f.input);
  assert.throws(f.call, /snapshot is not a regular file/);
  assert.equal(fs.existsSync(f.output), false);
});


function producerResult(generation = "same-code-sha", stats = statsA) {
  const json = snapshot(stats, generation);
  return {
    manifest: { schemaVersion: 1, generation, allowedKeys: [ABOUT_STATS_BUNDLE_KEY], blockedKeys: [] },
    report: { generation },
    snapshots: [{ key: ABOUT_STATS_BUNDLE_KEY, json, sha256: JSON.parse(json).sha256 }],
  };
}

test("U02b binds emitted bytes to the actual producer receipt", t => {
  const r = producerResult();
  const f = boundedEmitterFixture(t);
  fs.writeFileSync(f.input, r.snapshots[0].json);
  const emitted = emitAboutStatsBundlePrototype({
    snapshotPath: f.input, outputPath: f.output, activationEpoch: 7,
    expectedReceipt: selectAboutStatsProducerReceipt(r),
  });
  assert.equal(emitted.descriptor.payloadSha256, r.snapshots[0].sha256);
});

for (const [name, mutate] of [
  ["blocked key", r => r.manifest.blockedKeys.push(ABOUT_STATS_BUNDLE_KEY)],
  ["not allowed", r => r.manifest.allowedKeys = []],
  ["wrong report generation", r => r.report.generation = "other"],
  ["duplicate artifact", r => r.snapshots.push(r.snapshots[0])],
  ["missing artifact", r => r.snapshots = []],
  ["malformed digest", r => r.snapshots[0].sha256 = "oops"],
  ["oversized artifact", r => r.snapshots[0].json += " ".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES + 1)],
]) {
  test("U02b producer receipt rejects " + name, () => {
    const r = producerResult();
    mutate(r);
    assert.throws(() => selectAboutStatsProducerReceipt(r), /invalid producer/);
  });
}

test("U02b producer receipt selects one artifact across the full inventory", () => {
  for (const size of [1, 2, 17, 1000, 10000]) {
    for (const position of new Set([0, Math.floor(size / 2), size - 1])) {
      const result = producerResult();
      const artifact = Object.freeze(result.snapshots[0]);
      const expected = selectAboutStatsProducerReceipt(result);
      const inventory = Array.from({ length: size }, (_, i) =>
        Object.freeze({ key: "snapshot/other/" + i + ".json" })
      );
      inventory[position] = artifact;
      result.snapshots = Object.freeze(inventory);
      assert.deepEqual(selectAboutStatsProducerReceipt(result), expected);
      assert.equal(result.snapshots[position], artifact);
      for (const duplicatePosition of new Set([0, size - 1])) {
        if (duplicatePosition === position) continue;
        const duplicate = inventory.slice();
        duplicate[duplicatePosition] = artifact;
        result.snapshots = Object.freeze(duplicate);
        assert.throws(() => selectAboutStatsProducerReceipt(result),
          /invalid producer artifact receipt/);
      }
      // Manifest errors still take precedence over a missing/duplicate artifact.
      result.manifest.blockedKeys = [ABOUT_STATS_BUNDLE_KEY];
      assert.throws(() => selectAboutStatsProducerReceipt(result),
        /invalid producer manifest receipt/);
    }
  }
  const sparse = producerResult();
  const artifact = sparse.snapshots[0];
  const expected = selectAboutStatsProducerReceipt(sparse);
  sparse.snapshots = Object.freeze([, null, { key: "unrelated" }, artifact, , undefined]);
  assert.deepEqual(selectAboutStatsProducerReceipt(sparse), expected);
});

for (const [name, raw, incorrectReceiptDigest] of [
  ["stale generation", snapshot(statsA, "old"), false],
  ["same-generation replacement", snapshot(statsB), false],
  ["byte mutation", snapshot(statsA) + " ", false],
  ["incorrect producer payload digest", snapshot(statsA), true],
]) {
  test("U02b producer receipt rejects " + name + " before output", t => {
    const r = producerResult();
    if (incorrectReceiptDigest) r.snapshots[0].sha256 = "0".repeat(64);
    const f = boundedEmitterFixture(t);
    fs.writeFileSync(f.input, raw);
    assert.throws(() => emitAboutStatsBundlePrototype({
      snapshotPath: f.input, outputPath: f.output, activationEpoch: 7,
      expectedReceipt: selectAboutStatsProducerReceipt(r),
    }), /producer receipt mismatch/);
    assert.equal(fs.existsSync(f.output), false);
  });
}


function atomicEmitterFixture(t, existing = true) {
  const f = boundedEmitterFixture(t);
  fs.writeFileSync(f.input, snapshot(statsA));
  if (existing) f.call();
  const old = existing ? fs.readFileSync(f.output, "utf8") : null;
  fs.writeFileSync(f.input, snapshot(statsB));
  return { ...f, old };
}

function assertNoEmitterStaging(f) {
  assert.deepEqual(fs.readdirSync(path.dirname(f.output)).sort(),
    fs.existsSync(f.output) ? ["input.json", "output.ts"] : ["input.json"]);
}

test("U02b atomic emitter rejects output aliases without replacing the input snapshot", t => {
  const f = boundedEmitterFixture(t);
  const dir = path.dirname(f.input);
  const inputBytes = snapshot(statsA);
  fs.writeFileSync(f.input, inputBytes);
  fs.writeFileSync(f.output, "previous descriptor");
  const nested = path.join(dir, "nested");
  fs.mkdirSync(nested);
  const hard = path.join(dir, "hard.json");
  fs.linkSync(f.input, hard);
  const aliases = [f.input, path.join(nested, "..", "input.json"), hard];
  if (process.platform !== "win32") {
    const fileAlias = path.join(dir, "link.json");
    fs.symlinkSync(f.input, fileAlias);
    const dirAlias = path.join(dir, "dir-link");
    fs.symlinkSync(dir, dirAlias, "dir");
    aliases.push(fileAlias, path.join(dirAlias, "input.json"));
  }
  const names = fs.readdirSync(dir).sort();
  const originalStat = fs.statSync(f.input, { bigint: true });
  for (const outputPath of aliases) {
    assert.throws(() => emitAboutStatsBundlePrototype({
      snapshotPath: f.input, outputPath, activationEpoch: 7,
    }), /output aliases input snapshot/);
    assert.equal(fs.readFileSync(f.input, "utf8"), inputBytes);
    assert.equal(fs.readFileSync(outputPath, "utf8"), inputBytes);
    assert.equal(fs.statSync(outputPath, { bigint: true }).ino, originalStat.ino);
    assert.equal(fs.readFileSync(f.output, "utf8"), "previous descriptor");
    assert.deepEqual(fs.readdirSync(dir).sort(), names);
  }
  const emitted = f.call();
  assert.equal(emitted.descriptor.payloadJson, JSON.stringify(statsA));
  assert.equal(fs.readFileSync(f.input, "utf8"), inputBytes);
  assert.ok(fs.readFileSync(f.output, "utf8").includes(emitted.descriptor.contentId));
  assert.deepEqual(fs.readdirSync(dir).sort(), names);
});

test("U02b atomic emitter publishes the complete replacement and removes staging", t => {
  const f = atomicEmitterFixture(t);
  const result = f.call();
  const actual = fs.readFileSync(f.output, "utf8");
  assert.notEqual(actual, f.old);
  assert.ok(actual.includes(result.descriptor.contentId));
  assert.ok(actual.endsWith(" as const;\n"));
  assertNoEmitterStaging(f);
});

test("U02b atomic emitter retains the previous descriptor until staging completes", t => {
  const f = atomicEmitterFixture(t);
  const write = fs.writeFileSync;
  let visible;
  fs.writeFileSync = function (...args) {
    const result = write.apply(this, args);
    visible = fs.readFileSync(f.output, "utf8");
    return result;
  };
  try {
    f.call();
    assert.equal(visible, f.old);
  } finally {
    fs.writeFileSync = write;
  }
  assertNoEmitterStaging(f);
});

for (const existing of [false, true]) {
  test("U02b atomic emitter partial-write failure preserves " + (existing ? "prior output" : "absence"), t => {
    const f = atomicEmitterFixture(t, existing);
    const write = fs.writeFileSync;
    fs.writeFileSync = function (target) {
      write.call(this, target, "partial", "utf8");
      throw new Error("injected write failure");
    };
    try {
      assert.throws(f.call, /injected write failure/);
    } finally {
      fs.writeFileSync = write;
    }
    if (existing) assert.equal(fs.readFileSync(f.output, "utf8"), f.old);
    else assert.equal(fs.existsSync(f.output), false);
    assertNoEmitterStaging(f);
  });
}

test("U02b atomic emitter rename failure preserves previous descriptor and cleans staging", t => {
  const f = atomicEmitterFixture(t);
  const rename = fs.renameSync;
  fs.renameSync = function () { throw new Error("injected rename failure"); };
  try {
    assert.throws(f.call, /injected rename failure/);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(fs.readFileSync(f.output, "utf8"), f.old);
  assertNoEmitterStaging(f);
});


function bundleCacheFixture(matchError = false, putError = false) {
  const data = new Map();
  const log = [];
  return {
    data,
    log,
    cache: {
      async match(key) {
        log.push(["match", key.url, key.method]);
        if (matchError) throw new Error("match failure");
        return data.get(key.url)?.clone();
      },
      async put(key, value) {
        log.push(["put", key.url, key.method]);
        if (putError) throw new Error("put failure");
        data.set(key.url, value.clone());
      },
    },
  };
}

async function assertBundleCacheSuccess(result, stats, state) {
  assert.equal(result.response.status, 200);
  assert.equal(result.cacheState, state);
  assert.equal(result.response.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=1800");
  assert.equal(result.response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.deepEqual(await result.response.json(), { stats });
}

async function assertBundleCacheUnavailable(result) {
  assert.equal(result.cacheState, "BYPASS");
  assert.equal(result.response.status, 503);
  assert.equal(result.response.headers.get("Cache-Control"), "no-store");
  assert.equal(result.response.headers.get("Retry-After"), "30");
  assert.deepEqual(await result.response.json(), { stats: null });
}

test("U02b cache adapter without a cache preserves a verified response", async () => {
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, null), statsA, "BYPASS");
});

test("U02b cache adapter uses one GET key on miss and hit", async () => {
  const f = bundleCacheFixture();
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, f.cache), statsA, "MISS");
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, f.cache), statsA, "HIT");
  assert.deepEqual(f.log.map(x => x[0]), ["match", "put", "match"]);
  assert.ok(f.log.every(x => x[2] === "GET"));
  assert.equal(new Set(f.log.map(x => x[1])).size, 1);
});

for (const [label, match, put] of [["match", true, false], ["put", false, true], ["both", true, true]]) {
  test("U02b cache adapter " + label + " failure preserves 200", async () => {
    const f = bundleCacheFixture(match, put);
    await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, f.cache), statsA, "MISS");
    assert.deepEqual(f.log.map(x => x[0]), ["match", "put"]);
  });
}

test("U02b cache adapter synchronous cache exceptions preserve 200", async () => {
  const log = [];
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, {
    match() { log.push("match"); throw new Error("sync match"); },
    put() { log.push("put"); throw new Error("sync put"); },
  }), statsA, "MISS");
  assert.deepEqual(log, ["match", "put"]);
});

test("U02b failed cache repairs release their unused clone without delaying the canonical response", { timeout: 10000 }, async () => {
  for (const mode of ["sync-fail", "reject", "late-reject", "reject-consumed", "success", "pending", "late-success"]) {
    for (const cleanup of ["native", "pending", "reject", "throw"]) {
      let repair, settle, fail;
      let puts = 0, cancels = 0;
      const pending = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
      const cache = {
        async match() { return undefined; },
        put(_key, response) {
          puts++;
          repair = response;
          const body = response.body;
          const nativeCancel = body.cancel.bind(body);
          body.cancel = reason => {
            cancels++;
            const actual = nativeCancel(reason);
            void actual.catch(() => undefined);
            if (cleanup === "pending") return new Promise(() => {});
            if (cleanup === "reject") return Promise.reject(new Error("cleanup rejected"));
            if (cleanup === "throw") throw new Error("cleanup threw");
            return actual;
          };
          if (mode === "sync-fail") throw new Error("write threw");
          if (mode === "reject") return Promise.reject(new Error("write rejected"));
          if (mode === "reject-consumed") return response.text().then(() => { throw new Error("consumed then rejected"); });
          if (mode === "success") return response.text().then(() => undefined);
          return pending;
        },
      };
      const result = await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, cache);
      await assertBundleCacheSuccess(result, statsA, "MISS");
      assert.equal(puts, 1, mode + "/" + cleanup);
      if (mode === "late-reject") {
        assert.equal(cancels, 0, "do not cancel an in-progress write");
        fail(new Error("late write rejection"));
      } else if (mode === "pending" || mode === "late-success") {
        assert.equal(cancels, 0, "provider retains its in-progress body");
        assert.deepEqual(await repair.json(), { stats: statsA });
        settle();
      }
      await new Promise(resolve => setImmediate(resolve));
      const failed = ["sync-fail", "reject", "late-reject", "reject-consumed"].includes(mode);
      assert.equal(cancels, failed ? 1 : 0, mode + "/" + cleanup);
    }
  }
});

for (const [name, candidate, epoch] of [
  ["missing", null, 7],
  ["stale", descriptor(), 8],
  ["corrupt", { ...descriptor(), payloadJson: JSON.stringify(statsB) }, 7],
  ["oversized", { ...descriptor(), payloadJson: "x".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES + 1) }, 7],
  ["extra", { ...descriptor(), extra: true }, 7],
]) {
  test("U02b cache adapter rejects " + name + " without accessing a warm cache", async () => {
    const f = bundleCacheFixture();
    await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, f.cache), statsA, "MISS");
    f.log.length = 0;
    await assertBundleCacheUnavailable(await createAboutStatsBundleCachedResponse(candidate, epoch, ORIGIN, f.cache));
    assert.deepEqual(f.log, []);
  });
}

test("U02b cache adapter disposes late lookup receipts without reopening a verified miss", { timeout: 10000 }, async () => {
  for (const outcome of ["resolve", "pending", "reject_cancel", "throw_cancel", "missing", "reject_match"]) {
    let settleMatch, rejectMatch, settleCancel;
    let matches = 0, puts = 0, cancels = 0, readers = 0;
    let repairReceipt;
    const hasReceipt = outcome !== "missing" && outcome !== "reject_match";
    const lookup = new Promise((resolve, reject) => { settleMatch = resolve; rejectMatch = reject; });
    const body = hasReceipt ? new ReadableStream({
      pull() { return new Promise(() => {}); },
      cancel() {
        cancels++;
        if (outcome === "pending") return new Promise(resolve => { settleCancel = resolve; });
        if (outcome === "reject_cancel") return Promise.reject(new Error("late cancel rejected"));
        if (outcome === "throw_cancel") throw new Error("late cancel threw");
      },
    }) : null;
    const late = body ? new Response(body, { headers: { "x-late-cache-header": "untrusted" } }) : undefined;
    if (late) {
      const getReader = late.body.getReader.bind(late.body);
      late.body.getReader = () => { readers++; return getReader(); };
    }
    const cache = {
      match() { matches++; return lookup; },
      async put(_key, value) { puts++; repairReceipt = value; },
    };
    const result = await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, cache);
    assert.equal(result.response.headers.get("x-late-cache-header"), null);
    await assertBundleCacheSuccess(result, statsA, "MISS");
    assert.deepEqual([matches, puts, cancels, readers], [1, 1, 0, 0]);
    // Inspect the repair outside the best-effort put adapter: an assertion
    // thrown inside cache.put would be swallowed by the production boundary.
    assert.deepEqual(await repairReceipt.json(), { stats: statsA });
    if (outcome === "reject_match") rejectMatch(new Error("late lookup rejected"));
    else settleMatch(outcome === "missing" ? undefined : late);
    // The late continuation runs in a microtask, not a second request.
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([matches, puts, cancels, readers], [1, 1, hasReceipt ? 1 : 0, 0], outcome);
    if (late) assert.equal(late.body.locked, false);
    settleCancel?.();
  }
});

test("U02b cache adapter isolates A, B and rollback by epoch and content", async () => {
  const f = bundleCacheFixture();
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(statsA, 7), 7, ORIGIN, f.cache), statsA, "MISS");
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(statsB, 8), 8, ORIGIN, f.cache), statsB, "MISS");
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(statsA, 9), 9, ORIGIN, f.cache), statsA, "MISS");
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(statsA, 9), 9, ORIGIN, f.cache), statsA, "HIT");
  assert.equal(new Set(f.log.map(x => x[1])).size, 3);
});



test("U02b cache adapter rejects mismatched cache receipts and repairs the verified key", { timeout: 10000 }, async () => {
  const canonical = await createAboutStatsBundlePrototypeResponse(descriptor(), 7, ORIGIN);
  const expectedText = await canonical.response.text();
  const headers = Object.fromEntries(canonical.response.headers);
  const bytes = new TextEncoder().encode(expectedText);
  let cancels = 0;
  const streamResponse = (pull, cancel = () => { cancels++; }) =>
    new Response(new ReadableStream({ pull, cancel }), { headers });
  const wrong = [
    () => Response.json({ stats: statsB }, { headers }),
    () => new Response(expectedText, { status: 503, headers }),
    () => new Response(expectedText, { headers: { ...headers, "cache-control": "no-store" } }),
    () => new Response(expectedText, { headers: { ...headers, "content-type": "text/html" } }),
    () => new Response(expectedText, { headers: { ...headers, "x-content-type-options": "invalid" } }),
    () => new Response(null, { headers }),
    () => new Response(expectedText.slice(0, -1), { headers }),
    () => new Response(expectedText + " ", { headers }),
    () => new Response(new Uint8Array([0xff, ...bytes]), { headers }),
    () => streamResponse(controller => controller.enqueue(new Uint8Array(bytes.length + 1))),
    () => streamResponse(controller => controller.enqueue(new Uint8Array(0))),
    () => streamResponse(controller => controller.error(new Error("cache stream failed"))),
    () => streamResponse(controller => controller.enqueue(Uint8Array.of(0)),
      () => { cancels++; return new Promise(() => {}); }),
  ];
  for (const make of wrong) {
    const f = bundleCacheFixture();
    const bad = make();
    const match = f.cache.match;
    let first = true;
    f.cache.match = async key => {
      if (!first) return match(key);
      first = false;
      f.log.push(["match", key.url, key.method]);
      return bad;
    };
    await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, f.cache), statsA, "MISS");
    assert.deepEqual(f.log.map(x => x[0]), ["match", "put"]);
    assert.ok(f.log.every(x => x[1] === canonical.cacheKey));
    await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, f.cache), statsA, "HIT");
  }
  assert.ok(cancels >= 3, "overflow, fragmentation and stalled cleanup initiate cancellation");
  // Legitimate one-byte fragmentation is accepted. Untrusted additional
  // response headers are not returned even when the body is correct.
  let index = 0;
  const f = bundleCacheFixture();
  f.data.set(canonical.cacheKey, new Response(new ReadableStream({
    pull(controller) {
      if (index === bytes.length) controller.close();
      else controller.enqueue(bytes.subarray(index, ++index));
    },
  }), { headers: { ...headers, "x-unverified-cache-header": "foreign" } }));
  const hit = await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, f.cache);
  assert.equal(hit.response.headers.get("x-unverified-cache-header"), null);
  await assertBundleCacheSuccess(hit, statsA, "HIT");
  assert.deepEqual(f.log.map(x => x[0]), ["match"]);
  // A failed repair is non-fatal and must not re-serve the mismatched cache.
  const failure = bundleCacheFixture(false, true);
  failure.data.set(canonical.cacheKey, Response.json({ stats: statsB }, { headers }));
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, failure.cache), statsA, "MISS");
  assert.deepEqual(failure.log.map(x => x[0]), ["match", "put"]);

  // A stream that never settles its first read and a cleanup promise that
  // never settles must still become a cache miss and return verified bytes.
  const stalled = bundleCacheFixture();
  let stalledReads = 0, stalledCancels = 0, stalledReleases = 0;
  const stalledBody = new ReadableStream({
    pull() { return new Promise(() => {}); },
    cancel() { return new Promise(() => {}); },
  });
  const stalledResponse = new Response(stalledBody, { headers });
  // bundleCacheFixture.match() normally clones the stored Response. A clone
  // uses a different tee branch, so instrumenting the original body's
  // getReader() would not observe the reader actually used by the adapter.
  // Return this exact one-shot response instead, as a Cache API hit receipt.
  const observedBody = stalledResponse.body;
  const getStalledReader = observedBody.getReader.bind(observedBody);
  observedBody.getReader = () => {
    const reader = getStalledReader();
    const read = reader.read.bind(reader);
    const cancel = reader.cancel.bind(reader);
    const release = reader.releaseLock.bind(reader);
    reader.read = () => { stalledReads++; return read(); };
    reader.cancel = reason => {
      stalledCancels++;
      return cancel(reason);
    };
    reader.releaseLock = () => { stalledReleases++; return release(); };
    return reader;
  };
  stalled.cache.match = async key => {
    stalled.log.push(["match", key.url, key.method]);
    return stalledResponse;
  };
  const stalledResult = await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, stalled.cache);
  await assertBundleCacheSuccess(stalledResult, statsA, "MISS");
  assert.deepEqual(stalled.log.map(x => x[0]), ["match", "put"]);
  assert.equal(stalledReads, 1, "the instrumented reader is the actual stalled cache read");
  assert.equal(stalledCancels, 1, "reader cancellation is requested once without awaiting cleanup");
  assert.equal(stalledReleases, 1, "the stalled reader lock is released");
  assert.equal(observedBody.locked, false);

  // Cache API lookup is also only an optimization: a non-settling match and
  // a non-settling best-effort repair must not pin the verified response.
  const stalledMatch = { log: [], async match(key) {
    this.log.push(["match", key.url, key.method]);
    return new Promise(() => {});
  }, async put(key) {
    this.log.push(["put", key.url, key.method]);
    return new Promise(() => {});
  } };
  const matchStarted = Date.now();
  const matchResult = await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, stalledMatch);
  await assertBundleCacheSuccess(matchResult, statsA, "MISS");
  assert.deepEqual(stalledMatch.log.map(x => x[0]), ["match", "put"]);
  assert.ok(Date.now() - matchStarted < 2000, "non-settling match and put must respect the shared cache deadline");

  // A normal miss followed by a stuck put returns without waiting for the write.
  const stalledPut = { log: [], async match(key) {
    this.log.push(["match", key.url, key.method]);
    return undefined;
  }, async put(key) {
    this.log.push(["put", key.url, key.method]);
    return new Promise(() => {});
  } };
  const putStarted = Date.now();
  const putResult = await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, stalledPut);
  await assertBundleCacheSuccess(putResult, statsA, "MISS");
  assert.deepEqual(stalledPut.log.map(x => x[0]), ["match", "put"]);
  assert.ok(Date.now() - putStarted < 2000, "best-effort cache put must not delay the response");
});

test("U02b cache fragment budget preserves exact bounded EOF and releases excessive fragments", { timeout: 10000 }, async () => {
  for (const stats of [statsA, { publicVideos: 0, creators: 0, events: 0 },
    { publicVideos: Number.MAX_SAFE_INTEGER, creators: Number.MAX_SAFE_INTEGER, events: Number.MAX_SAFE_INTEGER }]) {
    const candidate = descriptor(stats);
    const canonical = await createAboutStatsBundlePrototypeResponse(candidate, 7, ORIGIN);
    const bytes = new Uint8Array(await canonical.response.arrayBuffer());
    const headers = canonical.response.headers;
    for (const position of ["prefix", "middle", "suffix", "distributed"]) {
      for (const emptyCount of [0, 15, 16, 17, 18]) {
        const fragments = Array.from(bytes, value => Uint8Array.of(value));
        const empty = () => new Uint8Array(0);
        if (position === "distributed") {
          for (let i = 0; i < emptyCount; i++) fragments.splice(i * 2, 0, empty());
        } else {
          const index = position === "prefix" ? 0 : position === "suffix" ? fragments.length : Math.floor(fragments.length / 2);
          fragments.splice(index, 0, ...Array.from({ length: emptyCount }, empty));
        }
        let next = 0, readers = 0, reads = 0, cancels = 0, releases = 0, matches = 0, puts = 0;
        let repair;
        const cached = new Response(new ReadableStream({
          pull(controller) {
            if (next === fragments.length) controller.close();
            else controller.enqueue(fragments[next++]);
          },
        }), { headers });
        const body = cached.body;
        const getReader = body.getReader.bind(body);
        body.getReader = () => {
          readers++;
          const reader = getReader();
          const read = reader.read.bind(reader), cancel = reader.cancel.bind(reader), release = reader.releaseLock.bind(reader);
          reader.read = () => { reads++; return read(); };
          reader.cancel = reason => { cancels++; return cancel(reason); };
          reader.releaseLock = () => { releases++; return release(); };
          return reader;
        };
        const result = await createAboutStatsBundleCachedResponse(candidate, 7, ORIGIN, {
          async match() { matches++; return cached; },
          async put(_key, response) { puts++; repair = response.json(); await repair; },
        });
        const hit = emptyCount <= 16;
        await assertBundleCacheSuccess(result, stats, hit ? "HIT" : "MISS");
        assert.deepEqual([matches, puts, readers, reads, cancels, releases, body.locked],
          [1, hit ? 0 : 1, 1, hit ? fragments.length + 1 : bytes.length + 17, hit ? 0 : 1, 1, false],
          position + "/" + emptyCount);
        if (!hit) assert.deepEqual(await repair, { stats });
      }
    }
  }
});



test("U02b cache verifies exact stream completion and intrinsic byte-view lengths", { timeout: 10000 }, async () => {
  for (const stats of [statsA, { publicVideos: 0, creators: 0, events: 0 },
    { publicVideos: Number.MAX_SAFE_INTEGER, creators: Number.MAX_SAFE_INTEGER, events: Number.MAX_SAFE_INTEGER }]) {
    const candidate = descriptor(stats);
    const canonical = await createAboutStatsBundlePrototypeResponse(candidate, 7, ORIGIN);
    const bytes = new Uint8Array(await canonical.response.arrayBuffer());
    const headers = canonical.response.headers;
    const data = value => ({ done: false, value });
    const eof = { done: true, value: undefined };
    const shadowed = (value, length) => Object.defineProperty(value, "byteLength", { value: length });
    const spoofed = Object.create(Uint8Array.prototype);
    Object.defineProperty(spoofed, "byteLength", { value: bytes.length });
    for (const [index, value] of bytes.entries()) Object.defineProperty(spoofed, index, { value });
    const cases = [
      ["ordinary", [data(bytes), eof], true, 2, 0],
      ["Buffer", [data(Buffer.from(bytes)), eof], true, 2, 0],
      ["shadowed valid length", [data(shadowed(bytes.slice(), 0)), eof], true, 2, 0],
      ["shadowed overflow", [data(bytes), data(shadowed(Uint8Array.of(0), 0)), eof], false, 2, 1],
      ["prototype-only view", [data(spoofed), eof], false, 1, 1],
      ["wrong typed array", [data(Uint8ClampedArray.from(bytes)), eof], false, 1, 1],
      ["non-view", [data(Array.from(bytes)), eof], false, 1, 1],
      ["truthy nonboolean EOF", [data(bytes), { done: 1 }], false, 2, 1],
      ["string EOF", [data(bytes), { done: "true" }], false, 2, 1],
      ["terminal byte value", [data(bytes), { done: true, value: Uint8Array.of(0) }], false, 2, 1],
      ["terminal empty value", [data(bytes), { done: true, value: new Uint8Array(0) }], false, 2, 1],
      ["missing done", [{ value: bytes }, eof], false, 1, 1],
      ["nonboolean nonterminal", [{ done: 0, value: bytes }, eof], false, 1, 1],
      ["null read receipt", [null], false, 1, 1],
      ["short valid EOF", [data(bytes.subarray(0, bytes.length - 1)), eof], false, 2, 0],
    ];
    for (const [label, receipts, hit, expectedReads, expectedCancels] of cases) {
      const cached = new Response(new Uint8Array(0), { headers });
      const body = cached.body;
      const getReader = body.getReader.bind(body);
      let matches = 0, puts = 0, readers = 0, reads = 0, cancels = 0, releases = 0;
      let repair;
      body.getReader = () => {
        readers++;
        const reader = getReader();
        const cancel = reader.cancel.bind(reader), release = reader.releaseLock.bind(reader);
        // Only the adapter receipt is synthetic; cleanup uses the real reader.
        reader.read = async () => receipts[reads++];
        reader.cancel = reason => { cancels++; return cancel(reason); };
        reader.releaseLock = () => { releases++; return release(); };
        return reader;
      };
      const result = await createAboutStatsBundleCachedResponse(candidate, 7, ORIGIN, {
        async match() { matches++; return cached; },
        async put(_key, response) { puts++; repair = response.json(); await repair; },
      });
      await assertBundleCacheSuccess(result, stats, hit ? "HIT" : "MISS");
      assert.deepEqual([matches, puts, readers, reads, cancels, releases, body.locked],
        [1, hit ? 0 : 1, 1, expectedReads, expectedCancels, 1, false], label);
      if (!hit) assert.deepEqual(await repair, { stats });
    }
  }
});

test("U02b descriptor capture preserves generated, frozen and null-prototype data fields", async () => {
  const expected = await resolveAboutStatsBundlePrototype(descriptor(), 7, ORIGIN);
  assert.ok(expected);
  for (const candidate of [
    descriptor(), Object.freeze(descriptor()), Object.assign(Object.create(null), descriptor()),
  ]) {
    assert.deepEqual(await resolveAboutStatsBundlePrototype(candidate, 7, ORIGIN), expected);
  }
});

for (const [name, mutate] of [
  ["payload", candidate => { candidate.payloadJson = JSON.stringify(statsB); }],
  ["release identity", candidate => { candidate.releaseId = "8." + candidate.contentId; candidate.activationEpoch = 8; }],
  ["all fields", candidate => Object.assign(candidate, descriptor(statsB, 8))],
  ["deleted fields", candidate => { delete candidate.payloadJson; delete candidate.releaseId; }],
]) {
  test("U02b descriptor capture survives " + name + " mutation while digest is pending", async () => {
    const expected = await resolveAboutStatsBundlePrototype(descriptor(), 7, ORIGIN);
    assert.ok(expected);
    const candidate = descriptor();
    const pending = resolveAboutStatsBundlePrototype(candidate, 7, ORIGIN);
    mutate(candidate);
    assert.deepEqual(await pending, expected);
  });
}

test("U02b descriptor capture rejects own enumerable accessors without invoking them", async () => {
  const candidate = descriptor();
  const payload = candidate.payloadJson;
  let reads = 0;
  Object.defineProperty(candidate, "payloadJson", {
    enumerable: true, get() { reads++; return payload; },
  });
  assert.equal(await resolveAboutStatsBundlePrototype(candidate, 7, ORIGIN), null);
  assert.equal(reads, 0);
});

test("U02b descriptor capture never invokes an inherited serialization hook", async () => {
  const candidate = Object.assign(Object.create({
    toJSON() { throw new Error("unexpected serialization hook"); },
  }), descriptor());
  const expected = await resolveAboutStatsBundlePrototype(descriptor(), 7, ORIGIN);
  assert.ok(expected);
  assert.deepEqual(await resolveAboutStatsBundlePrototype(candidate, 7, ORIGIN), expected);
});

test("U02b descriptor mutation during digest cannot seed the original cache key with different stats", async () => {
  const candidate = descriptor();
  const f = bundleCacheFixture();
  const expected = await resolveAboutStatsBundlePrototype(descriptor(), 7, ORIGIN);
  assert.ok(expected);
  const pending = createAboutStatsBundleCachedResponse(candidate, 7, ORIGIN, f.cache);
  candidate.payloadJson = JSON.stringify(statsB);
  await assertBundleCacheSuccess(await pending, statsA, "MISS");
  await assertBundleCacheSuccess(await createAboutStatsBundleCachedResponse(descriptor(), 7, ORIGIN, f.cache), statsA, "HIT");
  assert.deepEqual(f.log.map(x => x[0]), ["match", "put", "match"]);
  assert.ok(f.log.every(x => x[1] === expected.cacheKey));
});

async function bundleBuildFixture(t, { stats = statsA, existing = true, mutateProduced, mutateAfterRun } = {}) {
  const { buildAboutStatsBundlePrototype } = await import("../../site/scripts/buildAboutStatsBundlePrototype.mjs");
  const { wrapSnapshot, writeSnapshotDir } = await import("../../site/scripts/produceSnapshots.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-about-stats-handoff-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, "bundle.ts");
  if (existing) fs.writeFileSync(output, "prior verified output\n");
  const prior = existing ? fs.readFileSync(output, "utf8") : null;
  const env = {
    FLAMENODE_ABOUT_STATS_ACTIVATION_EPOCH: "7",
    FLAMENODE_ABOUT_STATS_BUNDLE_OUTPUT: output,
    WORKERS_CI_COMMIT_SHA: "same-code-sha",
  };
  let scratch;
  let produces = 0;
  const runs = [];
  const produce = async (args) => {
    produces++;
    scratch = args[args.indexOf("--out") + 1];
    const generation = args[args.indexOf("--generation") + 1];
    const entry = wrapSnapshot(ABOUT_STATS_BUNDLE_KEY, generation, stats);
    const result = {
      snapshots: [entry],
      manifest: { schemaVersion: 1, generation, allowedKeys: [entry.key], blockedKeys: [] },
      publicEventIds: [], rules: null,
      report: { generation, keys: 1, bytes: Buffer.byteLength(entry.json), d1Statements: 0, elapsedMs: 0, trending: "produced" },
    };
    writeSnapshotDir(scratch, result);
    const file = path.join(scratch, entry.key);
    if (mutateProduced) await mutateProduced({ file, result, manifestFile: path.join(scratch, "manifest.json") });
    return result;
  };
  const run = async command => {
    runs.push(command.args);
    assert.equal(command.env.FLAMENODE_SNAPSHOT_DIR, scratch);
    assert.equal(command.env.FLAMENODE_SNAPSHOT_GENERATION, "same-code-sha");
    if (existing) assert.equal(fs.readFileSync(output, "utf8"), prior);
    else assert.equal(fs.existsSync(output), false);
    if (mutateAfterRun) await mutateAfterRun({ file: path.join(scratch, ABOUT_STATS_BUNDLE_KEY),
      manifestFile: path.join(scratch, "manifest.json"), runs: runs.length });
  };
  return {
    env, output, prior, runs,
    get produces() { return produces; },
    get scratch() { return scratch; },
    call: (args = ["--sqlite", "unused-fixture.sqlite"]) => buildAboutStatsBundlePrototype(args, { env, produce, run }),
  };
}

function assertBundleBuildFailure(f, expectedRuns) {
  assert.equal(f.runs.length, expectedRuns);
  if (f.scratch) assert.equal(fs.existsSync(f.scratch), false, "build scratch must be removed");
  if (f.prior === null) assert.equal(fs.existsSync(f.output), false);
  else assert.equal(fs.readFileSync(f.output, "utf8"), f.prior);
}

test("U02b build handoff uses producer-written bytes and emits only after both build commands", async t => {
  const f = await bundleBuildFixture(t, { existing: false });
  const emitted = await f.call();
  assert.equal(f.produces, 1);
  assert.equal(f.runs.length, 2);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.equal(emitted.packageVerified, false);
  assert.equal(emitted.sourceGeneration, "same-code-sha");
  assert.equal(emitted.contentId, descriptor().contentId);
  const module = fs.readFileSync(f.output, "utf8");
  assert.ok(module.includes(emitted.releaseId));
});

for (const [name, mutate, message] of [
  ["missing artifact", ({ file }) => fs.unlinkSync(file), /omitted the about-stats snapshot/],
  ["same-generation substitution", ({ file }) => fs.writeFileSync(file, snapshot(statsB)), /producer receipt mismatch/],
  ["malformed envelope", ({ file }) => fs.writeFileSync(file, "{broken"), /invalid snapshot JSON/],
  ["oversized artifact", ({ file }) => fs.appendFileSync(file, " ".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES)), /snapshot exceeds 64 KiB/],
  ["blocked receipt", ({ result }) => result.manifest.blockedKeys.push(ABOUT_STATS_BUNDLE_KEY), /invalid producer manifest receipt/],
  ["producer exception", () => { throw new Error("injected producer failure"); }, /injected producer failure/],
]) {
  test("U02b build handoff rejects " + name + " before any site command", async t => {
    const f = await bundleBuildFixture(t, { mutateProduced: mutate });
    await assert.rejects(f.call(), message);
    assert.equal(f.produces, 1);
    assertBundleBuildFailure(f, 0);
  });
}

for (const stage of [1, 2]) {
  test("U02b build handoff rejects artifact substitution after command " + stage, async t => {
    const f = await bundleBuildFixture(t, {
      mutateAfterRun: ({ file, runs }) => {
        if (runs === stage) fs.writeFileSync(file, snapshot(statsB));
      },
    });
    await assert.rejects(f.call(), /producer receipt mismatch/);
    assertBundleBuildFailure(f, stage);
  });
}

// Leave the payload and its digest intact: the on-disk admission policy is
// independently consumed by Astro, and must agree with the producer receipt.
for (const [name, mutate] of [
  ["blocked key", file => {
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    manifest.blockedKeys.push(ABOUT_STATS_BUNDLE_KEY);
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  }],
  ["missing allowed key", file => {
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    manifest.allowedKeys = [];
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
  }],
  ["same-length generation substitution", file => {
    const original = fs.readFileSync(file, "utf8");
    const changed = original.replace("same-code-sha", "same-code-shb");
    assert.notEqual(changed, original);
    assert.equal(Buffer.byteLength(changed), Buffer.byteLength(original));
    fs.writeFileSync(file, changed);
  }],
  ["malformed manifest", file => fs.writeFileSync(file, "{broken")],
  ["missing manifest", file => fs.unlinkSync(file)],
  ["extra manifest bytes", file => fs.appendFileSync(file, " ")],
  ["non-file manifest", file => { fs.unlinkSync(file); fs.mkdirSync(file); }],
]) {
  for (const stage of [0, 1, 2]) {
    test("U02b build handoff rejects " + name + " at manifest boundary " + stage, async t => {
      const f = await bundleBuildFixture(t, stage === 0
        ? { mutateProduced: ({ manifestFile }) => mutate(manifestFile) }
        : { mutateAfterRun: ({ manifestFile, runs }) => { if (runs === stage) mutate(manifestFile); } });
      await assert.rejects(f.call(), /producer manifest file mismatch/);
      assert.equal(f.produces, 1);
      assertBundleBuildFailure(f, stage);
    });
  }
}


test("U02b manifest handoff tolerates short reads and rejects post-stat size changes at every boundary", async t => {
  for (const stage of [1, 2, 3, 4]) {
    for (const mode of ["fragmented", "truncate", "append", "read-error"]) {
      await t.test(stage + ":" + mode, async sub => {
        const original = { open: fs.openSync, read: fs.readSync, close: fs.closeSync };
        let manifestPath, targetFd, manifestOpens = 0, targetReads = 0, targetCloses = 0;
        const f = await bundleBuildFixture(sub, {
          mutateProduced: ({ manifestFile }) => { manifestPath = manifestFile; },
        });
        fs.openSync = function (file, ...args) {
          const fd = original.open.call(this, file, ...args);
          if (file === manifestPath && args[0] === (fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
            && ++manifestOpens === stage) targetFd = fd;
          return fd;
        };
        fs.readSync = function (fd, buffer, offset, length, position) {
          if (fd !== targetFd) return original.read.call(this, fd, buffer, offset, length, position);
          targetReads++;
          assert.ok(length <= 64 * 1024);
          const count = original.read.call(this, fd, buffer, offset, Math.min(length, 7), position);
          if (targetReads === 1) {
            if (mode === "truncate") fs.truncateSync(manifestPath, count);
            if (mode === "append") fs.appendFileSync(manifestPath, " ");
            if (mode === "read-error") throw new Error("injected manifest read error");
          }
          return count;
        };
        fs.closeSync = function (fd, ...args) {
          if (fd === targetFd) { targetFd = undefined; targetCloses++; }
          return original.close.call(this, fd, ...args);
        };
        try {
          if (mode === "fragmented") {
            const emitted = await f.call();
            assert.equal(emitted.contentId, descriptor().contentId);
            assert.equal(emitted.packageVerified, false);
            assert.equal(f.runs.length, 2);
            assert.equal(fs.existsSync(f.scratch), false);
            assert.ok(fs.readFileSync(f.output, "utf8").includes(emitted.releaseId));
            assert.ok(targetReads > 2);
          } else {
            await assert.rejects(f.call(), /producer manifest file mismatch/);
            assertBundleBuildFailure(f, Math.min(stage - 1, 2));
          }
          assert.equal(targetCloses, 1);
          assert.equal(targetFd, undefined);
          assert.equal(manifestOpens, mode === "fragmented" ? 4 : stage);
          assert.ok(targetReads >= 1);
        } finally {
          fs.openSync = original.open;
          fs.readSync = original.read;
          fs.closeSync = original.close;
        }
      });
    }
  }
});

test("U02b build handoff preserves prior module on a failing build command", async t => {
  const f = await bundleBuildFixture(t, { mutateAfterRun: () => { throw new Error("injected build failure"); } });
  await assert.rejects(f.call(), /injected build failure/);
  assertBundleBuildFailure(f, 1);
});

test("U02b build handoff rejects invalid activation and unauthorized publish before production", async t => {
  const f = await bundleBuildFixture(t);
  f.env.FLAMENODE_ABOUT_STATS_ACTIVATION_EPOCH = "0";
  await assert.rejects(f.call(), /positive safe integer/);
  f.env.FLAMENODE_ABOUT_STATS_ACTIVATION_EPOCH = "7";
  await assert.rejects(f.call(["--sqlite", "unused-fixture.sqlite", "--publish-api-artifacts"]), /explicit injected R2 bucket/);
  assert.equal(f.produces, 0);
  assertBundleBuildFailure(f, 0);
});

async function reserveLoopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function listBundleFiles(directory, output = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) listBundleFiles(file, output);
    else if (entry.isFile() && /\.(?:js|mjs|json|map)$/i.test(entry.name)) output.push(file);
  }
  return output;
}

test("U02b prototype is packaged with the Hono Worker and switches Cache API from A to B", {
  timeout: 240_000,
}, async () => {
  const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const wranglerScratch = path.join(apiRoot, ".wrangler");
  fs.mkdirSync(wranglerScratch, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(wranglerScratch, "about-stats-worker-probe-"));
  const isolatedProfile = fs.mkdtempSync(path.join(os.tmpdir(), "flamenode-about-stats-wrangler-profile-"));
  const outdir = path.join(scratch, "bundle");
  const configPath = path.join(scratch, "wrangler.toml");
  const workerPath = path.join(scratch, "worker.ts");
  const env = offlineWranglerEnv(process.env, isolatedProfile);
  let workerProcess;
  let workerLogs = "";
  try {
    const snapshotAPath = path.join(scratch, "snapshot-a.json");
    const snapshotBPath = path.join(scratch, "snapshot-b.json");
    const snapshotRollbackPath = path.join(scratch, "snapshot-rollback.json");
    const descriptorAPath = path.join(scratch, "aboutStatsBundleA.ts");
    const descriptorBPath = path.join(scratch, "aboutStatsBundleB.ts");
    const descriptorRollbackPath = path.join(scratch, "aboutStatsBundleRollback.ts");
    fs.writeFileSync(snapshotAPath, snapshot(statsA, "same-code-sha"), "utf8");
    fs.writeFileSync(snapshotBPath, snapshot(statsB, "same-code-sha"), "utf8");
    fs.writeFileSync(snapshotRollbackPath, snapshot(statsA, "same-code-sha"), "utf8");
    const emittedA = emitAboutStatsBundlePrototype({
      snapshotPath: snapshotAPath, outputPath: descriptorAPath, activationEpoch: 7,
    });
    const emittedB = emitAboutStatsBundlePrototype({
      snapshotPath: snapshotBPath, outputPath: descriptorBPath, activationEpoch: 8,
    });
    const emittedRollback = emitAboutStatsBundlePrototype({
      snapshotPath: snapshotRollbackPath, outputPath: descriptorRollbackPath, activationEpoch: 9,
    });
    assert.equal(emittedA.descriptor.sourceGeneration, emittedB.descriptor.sourceGeneration,
      "same code/source generation may carry different build data");
    assert.notEqual(emittedA.descriptor.contentId, emittedB.descriptor.contentId);
    assert.notEqual(emittedA.descriptor.releaseId, emittedB.descriptor.releaseId);
    assert.equal(emittedRollback.descriptor.contentId, emittedA.descriptor.contentId);
    assert.notEqual(emittedRollback.descriptor.releaseId, emittedA.descriptor.releaseId,
      "rollback reuses verified content under a new activation epoch");

    fs.writeFileSync(workerPath, [
      'import worker from "../../src/index.ts";',
      'import { aboutStatsBundleDescriptor as descriptorA } from "./aboutStatsBundleA.ts";',
      'import { aboutStatsBundleDescriptor as descriptorB } from "./aboutStatsBundleB.ts";',
      'import { aboutStatsBundleDescriptor as descriptorRollback } from "./aboutStatsBundleRollback.ts";',
      'import { createAboutStatsBundlePrototypeResponse, createAboutStatsBundleCachedResponse } from "../../src/lib/aboutStatsBundlePrototype.ts";',
      "let activeDescriptor = descriptorA;",
      "let expectedActivationEpoch = 7;",
      'worker.get("/__about-stats-bundle-probe/health", c => c.text("ready"));',
      'worker.post("/__about-stats-bundle-probe/activate-b", c => { activeDescriptor = descriptorB; expectedActivationEpoch = 8; return new Response(null, { status: 204 }); });',
      'worker.post("/__about-stats-bundle-probe/activate-rollback", c => { activeDescriptor = descriptorRollback; expectedActivationEpoch = 9; return new Response(null, { status: 204 }); });',
      'worker.get("/__about-stats-bundle-probe/stale-a", async c => { const result = await createAboutStatsBundlePrototypeResponse(descriptorA, expectedActivationEpoch, new URL(c.req.url).origin); return result.response; });',
      'worker.get("/__about-stats-bundle-probe/stale-b", async c => { const result = await createAboutStatsBundlePrototypeResponse(descriptorB, expectedActivationEpoch, new URL(c.req.url).origin); return result.response; });',
      'worker.get("/__about-stats-bundle-probe/current", async c => {',
      "  const result = await createAboutStatsBundleCachedResponse(activeDescriptor, expectedActivationEpoch, new URL(c.req.url).origin, caches.default);",
      "  const response = new Response(result.response.body, { status: result.response.status, headers: result.response.headers });",
      '  response.headers.set("X-Cache-Probe", result.cacheState);',
      "  return response;",
      "});",
      // Only this disposable wrapper exposes fault injection; never a production route.
      'worker.get("/__about-stats-bundle-probe/fault", async c => {',
      '  const mode = c.req.query("mode");',
      "  let candidate: unknown = activeDescriptor;",
      "  let epoch = expectedActivationEpoch;",
      '  if (mode === "missing") candidate = null;',
      '  if (mode === "stale") epoch += 1;',
      '  if (mode === "corrupt") candidate = { ...activeDescriptor, payloadSha256: "0".repeat(64) };',
      '  if (mode === "oversized") candidate = { ...activeDescriptor, payloadJson: "x".repeat(65537) };',
      '  if (mode === "extra") candidate = { ...activeDescriptor, extra: true };',
      "  const calls: string[] = [];",
      "  const result = await createAboutStatsBundleCachedResponse(candidate, epoch, new URL(c.req.url).origin, {",
      "    async match(key: Request) {",
      '      calls.push("match");',
      '      if (mode === "match" || mode === "both") throw new Error("injected match failure");',
      '      if (mode === "put") return undefined;',
      "      return caches.default.match(key);",
      "    },",
      "    async put(key: Request, value: Response) {",
      '      calls.push("put");',
      '      if (mode === "put" || mode === "both") throw new Error("injected put failure");',
      "      await caches.default.put(key, value);",
      "    },",
      "  });",
      "  const response = new Response(result.response.body, { status: result.response.status, headers: result.response.headers });",
      '  response.headers.set("X-Cache-Probe", result.cacheState);',
      '  response.headers.set("X-Cache-Calls", calls.join(","));',
      "  return response;",
      "});",
      "export default worker;",
    ].join("\n"), "utf8");
    fs.writeFileSync(configPath, [
      'name = "flamenode-about-stats-bundle-probe"',
      'main = "./worker.ts"',
      'compatibility_date = "2026-07-21"',
      'compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]',
      "workers_dev = false",
      "minify = true",
      "",
    ].join("\n"), "utf8");

    assert.ok(fs.existsSync(WRANGLER_CLI), "the pinned local Wrangler CLI must be installed");
    const dryRun = spawnSync(process.execPath, [
      WRANGLER_CLI, "deploy", "--dry-run", "--outdir", outdir, "--config", configPath,
    ], {
      cwd: apiRoot, env, encoding: "utf8", shell: false, timeout: 180_000,
    });
    assert.equal(dryRun.status, 0,
      "local Wrangler dry-run must package the actual Hono app and generated descriptors\n"
      + (dryRun.stdout || "") + "\n" + (dryRun.stderr || ""));
    const bundleFiles = listBundleFiles(outdir);
    assert.ok(bundleFiles.length > 0, "Wrangler must emit a Worker bundle");
    const bundle = bundleFiles.map(file => fs.readFileSync(file, "utf8")).join("\n");
    assert.ok(bundle.includes("/api/public/about-stats"),
      "the real Hono app entrypoint must be included in the bundle");
    for (const descriptor of [emittedA.descriptor, emittedB.descriptor, emittedRollback.descriptor]) {
      assert.ok(bundle.includes(descriptor.contentId), "bundled descriptor content digest");
      assert.ok(bundle.includes(descriptor.releaseId), "bundled descriptor activation identity");
    }

    const port = await reserveLoopbackPort();
    const baseUrl = "http://127.0.0.1:" + port;
    workerProcess = spawn(process.execPath, [
      WRANGLER_CLI, "dev", "--local", "--ip", "127.0.0.1",
      "--port", String(port), "--config", configPath,
    ], {
      cwd: apiRoot, env, shell: false, stdio: ["ignore", "pipe", "pipe"],
    });
    const appendLog = chunk => { workerLogs = (workerLogs + chunk.toString()).slice(-16_000); };
    workerProcess.stdout.on("data", appendLog);
    workerProcess.stderr.on("data", appendLog);
    let ready = false;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (workerProcess.exitCode !== null || workerProcess.signalCode !== null) break;
      try {
        const response = await fetch(baseUrl + "/__about-stats-bundle-probe/health");
        if (response.status === 200 && (await response.text()) === "ready") {
          ready = true;
          break;
        }
      } catch {
        // Wait for the local workerd listener.
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(ready, "local Wrangler/Workerd did not become ready\n" + workerLogs);

    const getCurrent = async query => fetch(baseUrl + "/__about-stats-bundle-probe/current" + query);
    const a = await getCurrent("?noise=one");
    assert.equal(a.status, 200);
    assert.equal(a.headers.get("X-Cache-Probe"), "MISS");
    assert.deepEqual(await a.json(), { stats: statsA });
    const aHit = await getCurrent("?noise=two");
    assert.equal(aHit.status, 200);
    assert.equal(aHit.headers.get("X-Cache-Probe"), "HIT",
      "query noise must not create a second cache identity");
    assert.deepEqual(await aHit.json(), { stats: statsA });

    const activateB = await fetch(baseUrl + "/__about-stats-bundle-probe/activate-b", { method: "POST" });
    assert.equal(activateB.status, 204);
    const b = await getCurrent("?noise=three");
    assert.equal(b.status, 200);
    assert.equal(b.headers.get("X-Cache-Probe"), "MISS",
      "the new content digest/epoch must not hit the warm A entry");
    assert.deepEqual(await b.json(), { stats: statsB });
    const bHit = await getCurrent("?noise=four");
    assert.equal(bHit.status, 200);
    assert.equal(bHit.headers.get("X-Cache-Probe"), "HIT");
    assert.deepEqual(await bHit.json(), { stats: statsB });

    const staleA = await fetch(baseUrl + "/__about-stats-bundle-probe/stale-a");
    assert.equal(staleA.status, 503);
    assert.equal(staleA.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await staleA.json(), { stats: null });
    const bAfterStaleA = await getCurrent("?noise=five");
    assert.equal(bAfterStaleA.status, 200);
    assert.equal(bAfterStaleA.headers.get("X-Cache-Probe"), "HIT");
    assert.deepEqual(await bAfterStaleA.json(), { stats: statsB },
      "stale A must not replace or bypass the active B cache entry");


    for (const mode of ["missing", "stale", "corrupt", "oversized", "extra"]) {
      const failure = await fetch(baseUrl + "/__about-stats-bundle-probe/fault?mode=" + mode);
      assert.equal(failure.status, 503, mode);
      assert.equal(failure.headers.get("Cache-Control"), "no-store", mode);
      assert.equal(failure.headers.get("Retry-After"), "30", mode);
      assert.equal(failure.headers.get("X-Cache-Probe"), "BYPASS", mode);
      assert.equal(failure.headers.get("X-Cache-Calls"), "", mode);
      assert.deepEqual(await failure.json(), { stats: null }, mode);
    }
    for (const mode of ["match", "put", "both"]) {
      const failure = await fetch(baseUrl + "/__about-stats-bundle-probe/fault?mode=" + mode);
      assert.equal(failure.status, 200, mode);
      assert.equal(failure.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=1800", mode);
      assert.equal(failure.headers.get("X-Cache-Probe"), "MISS", mode);
      assert.equal(failure.headers.get("X-Cache-Calls"), "match,put", mode);
      assert.deepEqual(await failure.json(), { stats: statsB }, mode);
    }
    const bAfterFaults = await getCurrent("?after=faults");
    assert.equal(bAfterFaults.status, 200);
    assert.equal(bAfterFaults.headers.get("X-Cache-Probe"), "HIT");
    assert.deepEqual(await bAfterFaults.json(), { stats: statsB });

    const activateRollback = await fetch(baseUrl + "/__about-stats-bundle-probe/activate-rollback", { method: "POST" });
    assert.equal(activateRollback.status, 204);
    const rollback = await getCurrent("?noise=six");
    assert.equal(rollback.status, 200);
    assert.equal(rollback.headers.get("X-Cache-Probe"), "MISS",
      "rollback content must use a new activation epoch");
    assert.deepEqual(await rollback.json(), { stats: statsA });
    const staleB = await fetch(baseUrl + "/__about-stats-bundle-probe/stale-b");
    assert.equal(staleB.status, 503);
    assert.equal(staleB.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await staleB.json(), { stats: null });
    const rollbackHit = await getCurrent("?noise=seven");
    assert.equal(rollbackHit.status, 200);
    assert.equal(rollbackHit.headers.get("X-Cache-Probe"), "HIT");
    assert.deepEqual(await rollbackHit.json(), { stats: statsA });
  } finally {
    if (workerProcess && workerProcess.exitCode === null && workerProcess.signalCode === null) {
      workerProcess.kill("SIGTERM");
      await Promise.race([
        once(workerProcess, "exit"),
        new Promise(resolve => setTimeout(resolve, 5_000)),
      ]);
      if (workerProcess.exitCode === null && workerProcess.signalCode === null) {
        workerProcess.kill("SIGKILL");
      }
    }
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.rmSync(isolatedProfile, { recursive: true, force: true });
  }
});

test("U02b producer receipt captures validated bytes and digest once", () => {
  for (const generation of ["same-code-sha", "日本語😀", "g".repeat(128)]) {
    for (const change of ["json", "sha", "both"]) {
      const result = producerResult(generation);
      const original = result.snapshots[0];
      const expected = selectAboutStatsProducerReceipt(result);
      const reads = { snapshots: 0, json: 0, sha256: 0 };
      const entry = {
        key: original.key,
        get json() {
          reads.json++;
          return reads.json === 1 || change === "sha"
            ? original.json : "x".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES + 1);
        },
        get sha256() {
          reads.sha256++;
          return reads.sha256 === 1 || change === "json"
            ? original.sha256 : "f".repeat(64);
        },
      };
      Object.defineProperty(result, "snapshots", {
        get() { reads.snapshots++; return [entry]; },
      });
      const receipt = selectAboutStatsProducerReceipt(result);
      assert.deepEqual(receipt, expected);
      assert.deepEqual(reads, { snapshots: 1, json: 1, sha256: 1 });
      assert.equal(Object.isFrozen(receipt), true);
    }
  }
});

test("U02b duplicate producer artifact refuses without reading bodies or scanning unrelated suffix", () => {
  for (const size of [3, 17, 1024]) {
    for (const first of [0, 1]) {
      for (const second of new Set([first + 1, size - 1])) {
        const result = producerResult();
        let keyReads = 0, bodyReads = 0;
        const entry = {
          key: ABOUT_STATS_BUNDLE_KEY,
          get json() { bodyReads++; throw new Error("unexpected body read"); },
          get sha256() { bodyReads++; throw new Error("unexpected digest read"); },
        };
        const inventory = Array.from({ length: size }, (_, i) => ({
          get key() { keyReads++; return "unrelated-" + i; },
        }));
        inventory[first] = entry;
        inventory[second] = entry;
        result.snapshots = Object.freeze(inventory);
        assert.throws(() => selectAboutStatsProducerReceipt(result), /invalid producer artifact receipt/);
        assert.equal(bodyReads, 0);
        assert.equal(keyReads, second - 1);
      }
    }
  }
});

test("U02b nested unique-member admission preserves the existing generated module on rejection", async t => {
  const { parseUniqueSnapshotJson } = await import("../../site/src/lib/publicDataLoader.ts");
  const f = boundedEmitterFixture(t);
  const good = snapshot(statsA);
  const expected = createAboutStatsBundleDescriptor(good, 7);
  const leaf = '{"leaf":1,"sibling":{"leaf":1},"note":"\\\" : { [ ] }"}';
  for (const depth of [0, 1, 16, 256, 4096, 8192]) {
    const opens = [], closes = [];
    for (let i = 0; i < depth; i++) {
      opens.push(i % 2 ? '{"layer":' : '[');
      closes.push(i % 2 ? '}' : ']');
    }
    const wrap = body => good.slice(0, -1) + ',"fixtureMetadata":' +
      opens.join("") + body + closes.slice().reverse().join("") + '}';
    for (const atLimit of [false, true]) {
      const pad = raw => atLimit ? raw + " ".repeat(ABOUT_STATS_BUNDLE_MAX_BYTES - Buffer.byteLength(raw)) : raw;
      const valid = pad(wrap(leaf));
      assert.doesNotThrow(() => parseUniqueSnapshotJson(valid));
      fs.writeFileSync(f.input, valid);
      assert.deepEqual(f.call().descriptor, expected);
      const previous = fs.readFileSync(f.output);
      const inventory = fs.readdirSync(path.dirname(f.output)).sort();
      for (const duplicate of ['"leaf":1,"leaf":1,', '"leaf":1,"l\\u0065af":1,']) {
        const invalid = pad(wrap(leaf.replace('"leaf":1,', duplicate)));
        assert.throws(() => parseUniqueSnapshotJson(invalid), /Ambiguous snapshot JSON member/);
        assert.throws(() => createAboutStatsBundleDescriptor(invalid, 7), /invalid snapshot JSON/);
        fs.writeFileSync(f.input, invalid);
        assert.throws(f.call, /invalid snapshot JSON/);
        assert.deepEqual(fs.readFileSync(f.output), previous);
        assert.deepEqual(fs.readdirSync(path.dirname(f.output)).sort(), inventory);
      }
    }
  }
});

test("U02b verified cache comparison does not clone the canonical response on a hit", async () => {
  const originalClone = Response.prototype.clone;
  let clones = 0;
  Response.prototype.clone = function () {
    clones++;
    return originalClone.call(this);
  };
  try {
    const orders = [
      ["publicVideos", "creators", "events"], ["publicVideos", "events", "creators"],
      ["creators", "publicVideos", "events"], ["creators", "events", "publicVideos"],
      ["events", "publicVideos", "creators"], ["events", "creators", "publicVideos"],
    ];
    for (const counts of [statsA, statsB, { publicVideos: 0, creators: 0, events: 0 },
      { publicVideos: Number.MAX_SAFE_INTEGER, creators: Number.MAX_SAFE_INTEGER, events: Number.MAX_SAFE_INTEGER }]) {
      for (const keys of orders) {
        const stats = Object.fromEntries(keys.map(key => [key, counts[key]]));
        const candidate = descriptor(stats);
        const headers = { "Cache-Control": "public, max-age=300, stale-while-revalidate=1800",
          "X-Content-Type-Options": "nosniff" };
        const expected = Response.json({ stats }, { headers });
        const text = await expected.text();
        const canonical = await createAboutStatsBundlePrototypeResponse(candidate, 7, ORIGIN);
        assert.deepEqual(Object.keys(canonical), ["response", "cacheKey"]);
        assert.deepEqual([...canonical.response.headers], [...expected.headers]);
        assert.equal(await canonical.response.text(), text);
        let matches = 0, puts = 0;
        const cached = Response.json({ stats }, { headers: { ...headers, "X-Provider-Only": "ignored" } });
        clones = 0;
        const hit = await createAboutStatsBundleCachedResponse(candidate, 7, ORIGIN, {
          async match(key) { matches++; assert.equal(key.url, canonical.cacheKey); return cached; },
          async put() { puts++; },
        });
        assert.equal(hit.cacheState, "HIT");
        assert.equal(clones, 0);
        assert.equal(matches, 1);
        assert.equal(puts, 0);
        assert.equal(cached.body.locked, false);
        assert.deepEqual([...hit.response.headers], [...expected.headers]);
        assert.equal(await hit.response.text(), text);
      }
    }
  } finally {
    Response.prototype.clone = originalClone;
  }
});
