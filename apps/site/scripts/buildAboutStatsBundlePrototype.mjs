#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPublicSite, runBuildCommand } from "./buildPublicSite.ts";
import { main as produceMain } from "./produceSnapshots.ts";
import { ABOUT_STATS_BUNDLE_KEY, emitAboutStatsBundlePrototype, selectAboutStatsProducerReceipt, verifyAboutStatsBundleSnapshot } from "../../api/scripts/emitAboutStatsBundlePrototype.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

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
  const verify = () => {
    if (!snapshotDir || !producerReceipt) throw new Error("about-stats bundle: missing producer receipt");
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
    producerReceipt = selectAboutStatsProducerReceipt(result);
    // A substituted or malformed snapshot must not reach the Astro build.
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
    if (!report.snapshotDir || report.snapshotDir !== snapshotDir || !producerReceipt
      || report.generation !== producerReceipt.generation) {
      throw new Error("about-stats bundle: public build receipt mismatch");
    }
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
