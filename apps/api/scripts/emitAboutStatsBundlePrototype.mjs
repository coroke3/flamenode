#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

export const ABOUT_STATS_BUNDLE_KEY = "snapshot/about-stats/current.json";
export const ABOUT_STATS_BUNDLE_MAX_BYTES = 64 * 1024;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAboutStats(value) {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value).sort();
  return keys.join(",") === "creators,events,publicVideos"
    && [value.publicVideos, value.creators, value.events].every(
      (item) => Number.isSafeInteger(item) && typeof item === "number" && item >= 0,
    );
}

// Match the build loader's unique-member rule on the bounded local artifact.
// Keep this CLI dependency-free; use the same iterative scan as
// apps/site/src/lib/publicDataLoader.ts until a shared build parser is owned.
function parseUniqueSnapshotJson(text) {
  const parsed = JSON.parse(text);
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? new Set() : null);
    } else if (ch === "}" || ch === "]") {
      stack.pop();
    } else if (ch === '"') {
      const start = i++;
      let escaped = false;
      while (text[i] !== '"') {
        if (text[i] === "\\") { escaped = true; i++; }
        i++;
      }
      let next = i + 1;
      while (text[next] === " " || text[next] === "\t" ||
          text[next] === "\r" || text[next] === "\n") next++;
      if (text[next] !== ":") continue;
      const members = stack[stack.length - 1];
      const key = escaped ? JSON.parse(text.slice(start, i + 1)) : text.slice(start + 1, i);
      if (!members || members.has(key)) throw new Error("Ambiguous snapshot JSON member");
      members.add(key);
    }
  }
  return parsed;
}

export function createAboutStatsBundleDescriptor(snapshotText, activationEpoch) {
  if (typeof snapshotText !== "string" || Buffer.byteLength(snapshotText, "utf8") > ABOUT_STATS_BUNDLE_MAX_BYTES) {
    throw new Error("about-stats bundle: snapshot exceeds 64 KiB");
  }
  if (!Number.isSafeInteger(activationEpoch) || activationEpoch <= 0) {
    throw new Error("about-stats bundle: invalid activation epoch");
  }
  let envelope;
  try {
    envelope = parseUniqueSnapshotJson(snapshotText);
  } catch {
    throw new Error("about-stats bundle: invalid snapshot JSON");
  }
  if (!isRecord(envelope) || envelope.key !== ABOUT_STATS_BUNDLE_KEY
    || envelope.schemaVersion !== 1 || envelope.visibility !== "public"
    || typeof envelope.generation !== "string" || !envelope.generation.trim()
    || envelope.generation.length > 128 || !isAboutStats(envelope.payload)
    || typeof envelope.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(envelope.sha256)) {
    throw new Error("about-stats bundle: invalid public snapshot envelope");
  }

  const payloadJson = JSON.stringify(envelope.payload);
  const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
  if (payloadBytes > ABOUT_STATS_BUNDLE_MAX_BYTES) {
    throw new Error("about-stats bundle: payload exceeds 64 KiB");
  }
  const payloadSha256 = createHash("sha256").update(payloadJson, "utf8").digest("hex");
  if (payloadSha256 !== envelope.sha256) {
    throw new Error("about-stats bundle: snapshot digest mismatch");
  }

  const descriptor = {
    key: ABOUT_STATS_BUNDLE_KEY,
    visibility: "public",
    schemaVersion: 1,
    sourceGeneration: envelope.generation,
    activationEpoch,
    releaseId: `${activationEpoch}.${payloadSha256}`,
    contentId: payloadSha256,
    payloadSha256,
    payloadBytes,
    maxBytes: ABOUT_STATS_BUNDLE_MAX_BYTES,
    payloadJson,
  };
  if (Buffer.byteLength(JSON.stringify(descriptor), "utf8") > ABOUT_STATS_BUNDLE_MAX_BYTES) {
    throw new Error("about-stats bundle: descriptor exceeds 64 KiB");
  }
  return descriptor;
}

// Read at most one byte past the artifact limit, even if the file grows after
// opening. Decode strictly: replacement decoding can change sourceGeneration
// without affecting the payload digest. Keep BOM handling consistent with JSON.parse.
function readBoundedSnapshot(snapshotPath) {
  const fd = fs.openSync(snapshotPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("about-stats bundle: snapshot is not a regular file");
    if (stat.size > ABOUT_STATS_BUNDLE_MAX_BYTES) {
      throw new Error("about-stats bundle: snapshot exceeds 64 KiB");
    }
    const bytes = Buffer.alloc(ABOUT_STATS_BUNDLE_MAX_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > ABOUT_STATS_BUNDLE_MAX_BYTES) {
      throw new Error("about-stats bundle: snapshot exceeds 64 KiB");
    }
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    } catch {
      throw new Error("about-stats bundle: invalid snapshot UTF-8");
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Capture a receipt from the actual in-memory producer result, before Astro
// consumes the scratch directory. A self-consistent substituted file must not
// become the Worker bundle just because its envelope has a valid self-digest.
export function selectAboutStatsProducerReceipt(result) {
  const manifest = result?.manifest;
  const generation = manifest?.generation;
  if (manifest?.schemaVersion !== 1 || typeof generation !== "string"
    || !generation.trim() || generation.length > 128
    || result?.report?.generation !== generation
    || !Array.isArray(manifest.allowedKeys) || !manifest.allowedKeys.includes(ABOUT_STATS_BUNDLE_KEY)
    || !Array.isArray(manifest.blockedKeys) || manifest.blockedKeys.includes(ABOUT_STATS_BUNDLE_KEY)) {
    throw new Error("about-stats bundle: invalid producer manifest receipt");
  }
  const snapshots = result.snapshots;
  if (!Array.isArray(snapshots)) {
    throw new Error("about-stats bundle: invalid producer manifest receipt");
  }
  // Keep the producer inventory order and sparse-array semantics, but stop
  // immediately at a second match: no later artifact can repair ambiguity.
  let entry;
  const length = snapshots.length;
  for (let i = 0; i < length; i++) {
    if (!(i in snapshots)) continue;
    const snapshot = snapshots[i];
    if (snapshot?.key !== ABOUT_STATS_BUNDLE_KEY) continue;
    if (entry !== undefined) throw new Error("about-stats bundle: invalid producer artifact receipt");
    entry = snapshot;
  }
  if (entry === undefined) throw new Error("about-stats bundle: invalid producer artifact receipt");
  // Check and hash the same captured JSON and digest; do not re-read the
  // producer record after validation. The file verification remains unchanged.
  const json = entry.json;
  if (typeof json !== "string" || Buffer.byteLength(json, "utf8") > ABOUT_STATS_BUNDLE_MAX_BYTES) {
    throw new Error("about-stats bundle: invalid producer artifact receipt");
  }
  const sha256 = entry.sha256;
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error("about-stats bundle: invalid producer artifact receipt");
  }
  return Object.freeze({ generation, payloadSha256: sha256,
    snapshotSha256: createHash("sha256").update(json, "utf8").digest("hex") });
}

export function verifyAboutStatsBundleSnapshot({ snapshotPath, activationEpoch, expectedReceipt }) {
  if (typeof snapshotPath !== "string") throw new Error("about-stats bundle: invalid snapshot path");
  const snapshotText = readBoundedSnapshot(snapshotPath);
  const descriptor = createAboutStatsBundleDescriptor(snapshotText, activationEpoch);
  if (expectedReceipt !== undefined && (!isRecord(expectedReceipt)
    || descriptor.sourceGeneration !== expectedReceipt.generation
    || descriptor.payloadSha256 !== expectedReceipt.payloadSha256
    || createHash("sha256").update(snapshotText, "utf8").digest("hex") !== expectedReceipt.snapshotSha256)) {
    throw new Error("about-stats bundle: producer receipt mismatch");
  }
  return descriptor;
}

export function emitAboutStatsBundlePrototype({ snapshotPath, outputPath, activationEpoch, expectedReceipt }) {
  if (typeof snapshotPath !== "string" || typeof outputPath !== "string") {
    throw new Error("usage: emitAboutStatsBundlePrototype(snapshotPath, outputPath, activationEpoch)");
  }
  const descriptor = verifyAboutStatsBundleSnapshot({ snapshotPath, activationEpoch, expectedReceipt });
  const output = path.resolve(outputPath);
  // A generated module must not replace its input snapshot, including an
  // existing hard link or symlink alias. These are local build paths, not
  // a filesystem lock against concurrent renames.
  const outputStat = fs.statSync(output, { bigint: true, throwIfNoEntry: false });
  if (outputStat) {
    const inputStat = fs.statSync(snapshotPath, { bigint: true });
    if (inputStat.dev === outputStat.dev && inputStat.ino === outputStat.ino) {
      throw new Error("about-stats bundle: output aliases input snapshot");
    }
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const source = "// Generated by emitAboutStatsBundlePrototype.mjs; do not edit or commit real data.\n"
    + "export const aboutStatsBundleDescriptor = " + JSON.stringify(descriptor) + " as const;\n";
  // Stage on the same filesystem and publish only a complete module. A failed
  // write or rename must not truncate the previous generated descriptor.
  // This is local file atomicity, not release activation or rollback authority.
  const stagingDir = fs.mkdtempSync(path.join(path.dirname(output), ".about-stats-bundle-"));
  try {
    const stagingPath = path.join(stagingDir, "descriptor.ts");
    fs.writeFileSync(stagingPath, source, { encoding: "utf8", flag: "wx" });
    fs.renameSync(stagingPath, output);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
  return { descriptor, outputPath: output };
}

function isMain() {
  return Boolean(process.argv[1]) && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
}

if (isMain()) {
  try {
    const [snapshotPath, outputPath, epochText] = process.argv.slice(2);
    if (!snapshotPath || !outputPath || !/^[1-9]\d*$/.test(epochText ?? "")) {
      throw new Error("usage: node emitAboutStatsBundlePrototype.mjs SNAPSHOT_JSON OUTPUT_TS ACTIVATION_EPOCH");
    }
    const result = emitAboutStatsBundlePrototype({
      snapshotPath,
      outputPath,
      activationEpoch: Number(epochText),
    });
    console.log(JSON.stringify({
      outputPath: result.outputPath,
      releaseId: result.descriptor.releaseId,
      contentId: result.descriptor.contentId,
      sourceGeneration: result.descriptor.sourceGeneration,
      payloadBytes: result.descriptor.payloadBytes,
    }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "about-stats bundle generation failed");
    process.exitCode = 1;
  }
}
