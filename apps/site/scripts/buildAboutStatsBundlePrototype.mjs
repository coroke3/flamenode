#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPublicSite } from "./buildPublicSite.ts";
import { main as produceMain } from "./produceSnapshots.ts";
import { emitAboutStatsBundlePrototype, selectAboutStatsProducerReceipt } from "../../api/scripts/emitAboutStatsBundlePrototype.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

async function main(args) {
  const epochText = process.env.FLAMENODE_ABOUT_STATS_ACTIVATION_EPOCH;
  if (!/^[1-9]\d*$/.test(epochText ?? "") || !Number.isSafeInteger(Number(epochText))) {
    throw new Error("set FLAMENODE_ABOUT_STATS_ACTIVATION_EPOCH to a positive safe integer");
  }
  const outputPath = process.env.FLAMENODE_ABOUT_STATS_BUNDLE_OUTPUT
    || path.join(REPO, "apps/api/.wrangler/aboutStatsBundle.ts");
  let snapshotDir;
  let producerReceipt;
  const produce = async (produceArgs, options) => {
    const outIndex = produceArgs.indexOf("--out");
    if (outIndex < 0 || !produceArgs[outIndex + 1]) throw new Error("public build omitted its snapshot output path");
    snapshotDir = produceArgs[outIndex + 1];
    const result = await produceMain(produceArgs, options);
    producerReceipt = selectAboutStatsProducerReceipt(result);
    return result;
  };
  let report;
  try {
    report = await buildPublicSite(args, { keepSnapshotDir: true, produce });
    if (!report.snapshotDir || report.snapshotDir !== snapshotDir || !producerReceipt
      || report.generation !== producerReceipt.generation) {
      throw new Error("about-stats bundle: public build receipt mismatch");
    }
    const snapshotPath = path.join(report.snapshotDir, "snapshot/about-stats/current.json");
    if (!fs.existsSync(snapshotPath)) throw new Error("public build omitted the about-stats snapshot");
    const emitted = emitAboutStatsBundlePrototype({
      snapshotPath,
      outputPath,
      activationEpoch: Number(epochText),
      expectedReceipt: producerReceipt,
    });
    console.log(JSON.stringify({
      aboutStatsBundlePrototype: {
        outputPath: emitted.outputPath,
        releaseId: emitted.descriptor.releaseId,
        contentId: emitted.descriptor.contentId,
        sourceGeneration: emitted.descriptor.sourceGeneration,
        payloadBytes: emitted.descriptor.payloadBytes,
        activationEpoch: emitted.descriptor.activationEpoch,
        packageVerified: false,
      },
    }));
  } finally {
    const cleanupDir = report?.snapshotDir ?? snapshotDir;
    if (cleanupDir) fs.rmSync(cleanupDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : "about-stats bundle prototype failed");
    process.exitCode = 1;
  });
}
