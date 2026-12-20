#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPublicSite, runBuildCommand } from "./buildPublicSite.ts";
import { main as produceMain } from "./produceSnapshots.ts";
import { ABOUT_STATS_BUNDLE_KEY, emitAboutStatsBundlePrototype, selectAboutStatsProducerReceipt, verifyAboutStatsBundleSnapshot } from "../../api/scripts/emitAboutStatsBundlePrototype.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

// writeSnapshotDir publishes the manifest as JSON.stringify(manifest, null, 2).
// Bind the on-disk admission policy to that producer result, not merely the
// about-stats payload hash. Read at most the expected byte length plus one.
function verifyManifestFile(snapshotDir, expected) {
  const mismatch = () => new Error("about-stats bundle: producer manifest file mismatch");
  let fd;
  try {
    fd = fs.openSync(path.join(snapshotDir, "manifest.json"), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== expected.byteLength) throw mismatch();
    const chunk = Buffer.alloc(Math.min(expected.byteLength + 1, 64 * 1024));
    let offset = 0;
    while (offset < expected.byteLength) {
      const count = fs.readSync(fd, chunk, 0, Math.min(chunk.byteLength, expected.byteLength - offset), null);
      if (count === 0 || !chunk.subarray(0, count).equals(expected.subarray(offset, offset + count))) {
        throw mismatch();
      }
      offset += count;
    }
    if (fs.readSync(fd, chunk, 0, 1, null) !== 0) throw mismatch();
  } catch {
    throw mismatch();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export async function buildAboutStatsBundlePrototype(args, options = {}) {
  const env = options.env ?? process.env;
  const produceSnapshot = options.produce ?? produceMain;
  const runCommand = options.run ?? runBuildCommand;
  const epochText = env.FLAMENODE_ABOUT_STATS_ACTIVATION_EPOCH;
  if (!/^[1-9]\d*$/.test(epochText ?? "") || !Number.isSafeInteger(Number(epochText))) {
    throw new Error("set FLAMENODE_ABOUT_STATS_ACTIVATION_EPOCH to a positive safe integer");
  }
  const outputPath = env.FLAMENODE_ABOUT_STATS_BUNDLE_OUTPUT
    || path.join(REPO, "apps/api/.wrangler/aboutStatsBundle.ts");
  let snapshotDir;
  let producerReceipt;
  let manifestBytes;
  const verify = () => {
    if (!snapshotDir || !producerReceipt || !manifestBytes) throw new Error("about-stats bundle: missing producer receipt");
    verifyManifestFile(snapshotDir, manifestBytes);
    const snapshotPath = path.join(snapshotDir, ABOUT_STATS_BUNDLE_KEY);
    if (!fs.existsSync(snapshotPath)) throw new Error("public build omitted the about-stats snapshot");
    return verifyAboutStatsBundleSnapshot({
      snapshotPath, activationEpoch: Number(epochText), expectedReceipt: producerReceipt,
    });
  };
  const produce = async (produceArgs, options) => {
    const outIndex = produceArgs.indexOf("--out");
    if (outIndex < 0 || !produceArgs[outIndex + 1]) throw new Error("public build omitted its snapshot output path");
    snapshotDir = produceArgs[outIndex + 1];
    const result = await produceSnapshot(produceArgs, options);
    const manifestJson = JSON.stringify(result?.manifest, null, 2);
    if (typeof manifestJson !== "string") {
      throw new Error("about-stats bundle: missing producer manifest");
    }
    const frozenManifest = JSON.parse(manifestJson);
    producerReceipt = selectAboutStatsProducerReceipt({
      manifest: frozenManifest,
      report: result?.report,
      snapshots: result?.snapshots,
    });
    manifestBytes = Buffer.from(manifestJson, "utf8");
    // Neither substituted payload nor a changed admission manifest may reach Astro.
    verify();
    return result;
  };
  let report;
  try {
    report = await buildPublicSite(args, {
      env, keepSnapshotDir: true, produce,
      async run(command) {
        await runCommand(command);
        // Detect persistent changes at each child-process boundary, before
        // another command can consume or restore the bytes. This is not a
        // lock or proof against in-process changes that are restored before exit.
        verify();
      },
    });
    if (!report.snapshotDir || report.snapshotDir !== snapshotDir || !producerReceipt || !manifestBytes
      || report.generation !== producerReceipt.generation) {
      throw new Error("about-stats bundle: public build receipt mismatch");
    }
    // Recheck the admission manifest immediately before emitting the module;
    // the emitter independently revalidates the snapshot against its receipt.
    verifyManifestFile(snapshotDir, manifestBytes);
    const snapshotPath = path.join(report.snapshotDir, ABOUT_STATS_BUNDLE_KEY);
    if (!fs.existsSync(snapshotPath)) throw new Error("public build omitted the about-stats snapshot");
    const emitted = emitAboutStatsBundlePrototype({
      snapshotPath,
      outputPath,
      activationEpoch: Number(epochText),
      expectedReceipt: producerReceipt,
    });
    const summary = {
      outputPath: emitted.outputPath,
      releaseId: emitted.descriptor.releaseId,
      contentId: emitted.descriptor.contentId,
      sourceGeneration: emitted.descriptor.sourceGeneration,
      payloadBytes: emitted.descriptor.payloadBytes,
      activationEpoch: emitted.descriptor.activationEpoch,
      packageVerified: false,
    };
    console.log(JSON.stringify({ aboutStatsBundlePrototype: summary }));
    return summary;
  } finally {
    // Delete only the scratch directory handed to the producer by buildPublicSite.
    if (snapshotDir) fs.rmSync(snapshotDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  buildAboutStatsBundlePrototype(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : "about-stats bundle prototype failed");
    process.exitCode = 1;
  });
}
