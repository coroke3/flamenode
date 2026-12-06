import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { QUEUE_FREE_TIER_LIMITS, QUEUE_PLATFORM_LIMITS } from "./report-free-tier-queue-usage.mjs";
import { D1_FREE_TIER_LIMITS } from "./report-free-tier-d1-usage.mjs";
import { KV_FREE_TIER_LIMITS } from "./report-free-tier-kv-usage.mjs";
import { R2_FREE_TIER_LIMITS } from "./report-free-tier-r2-usage.mjs";
import {
  OFFICIAL_WORKERS_FREE_LIMITS,
  OFFICIAL_WORKERS_PLATFORM_LIMITS,
  OFFICIAL_ZONE_FREE_LIMITS,
  OFFICIAL_QUEUE_FREE_LIMITS,
  OFFICIAL_QUEUE_PLATFORM_LIMITS,
  OFFICIAL_D1_FREE_LIMITS,
  OFFICIAL_KV_FREE_LIMITS,
  OFFICIAL_R2_FREE_LIMITS,
  OFFICIAL_QUEUE_OPERATIONS_PER_DAY,
  assertOfficialResourceReporterLimits,
  readPositiveIntegerConstant,
} from "./free-tier-budget-literals.mjs";

const CHECK_FREE_TIER_BUDGET_SOURCE = fs.readFileSync(
  new URL("./check-free-tier-budget.mjs", import.meta.url),
  "utf8",
);

test("Queue operations cap is independently pinned and reporter drift fails the guard", () => {
  assert.equal(OFFICIAL_QUEUE_OPERATIONS_PER_DAY, 10_000);
  assert.equal(QUEUE_FREE_TIER_LIMITS.operationsPerDay, OFFICIAL_QUEUE_OPERATIONS_PER_DAY);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /queueOperationsPerDay:\s*OFFICIAL_QUEUE_FREE_LIMITS\.operationsPerDay/);
  assert.match(
    CHECK_FREE_TIER_BUDGET_SOURCE,
    /assert\.equal\(\s*QUEUE_FREE_TIER_LIMITS\.operationsPerDay,\s*OFFICIAL_FREE_LIMITS\.queueOperationsPerDay/,
  );
});

test("Workers Free request, CPU, subrequest, Cron and asset limits are independently pinned", () => {
  assert.deepEqual(OFFICIAL_WORKERS_FREE_LIMITS, {
    requestsPerDay: 100_000,
    cpuMsPerHttpRequest: 10,
    cpuMsPerCronTrigger: 10,
    externalSubrequestsPerInvocation: 50,
    internalServiceSubrequestsPerInvocation: 1_000,
    simultaneousOutgoingConnectionsPerRequest: 6,
    cronTriggersPerAccount: 5,
    workersPerAccount: 100,
    workerBundleBytes: 64 * 1024 * 1024,
    workerStartupSeconds: 1,
    memoryBytes: 128 * 1024 * 1024,
    environmentVariablesPerWorker: 64,
    environmentVariableBytes: 5 * 1024,
    staticAssetFilesPerVersion: 20_000,
    staticAssetFileBytes: 25 * 1024 * 1024,
    versionRetentionDays: 30,
  });
  assert.deepEqual(OFFICIAL_WORKERS_PLATFORM_LIMITS, {
    versionsAlwaysKept: 100,
    versionsAvailableToDeployOrRollback: 100,
    routesPerZone: 1_000,
    routesPerZoneRemoteDev: 50,
    customDomainsPerZone: 100,
    routedZonesPerWorker: 1_000,
    cacheApiMaxObjectMb: 512,
    cacheApiCallsPerRequest: 50,
    logDataPerRequestKb: 256,
  });
  assert.deepEqual(OFFICIAL_ZONE_FREE_LIMITS, {
    maxHttpRequestBodyMb: 100,
    cdnCacheMaxObjectMb: 512,
  });
  assert.deepEqual(OFFICIAL_QUEUE_FREE_LIMITS, {
    operationsPerDay: 10_000,
    queuesPerAccount: 10_000,
    operationChunkBytes: 64_000,
    maxMessageSizeBytes: 128_000,
    freeRetentionHours: 24,
  });
  assert.deepEqual(OFFICIAL_QUEUE_PLATFORM_LIMITS, {
    messageRetries: 100,
    maxConsumerBatchSize: 100,
    maxMessagesPerSendBatch: 100,
    maxSendBatchBytes: 256_000,
    maxBatchWaitSeconds: 60,
    messagesPerSecondPerQueue: 5_000,
    maxMessageRetentionDays: 14,
    backlogBytesPerQueue: 25_000_000_000,
    pushConsumerConcurrency: 250,
    consumerWallTimeSeconds: 900,
    consumerCpuDefaultMs: 30_000,
    consumerCpuMaxMs: 300_000,
    visibilityTimeoutSeconds: 43_200,
    delaySeconds: 86_400,
  });
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /workersHttpCpuUsage[\s\S]*?NOT_VERIFIED/);
  assert.match(
    CHECK_FREE_TIER_BUDGET_SOURCE,
    /import\s*\{\s*QUEUE_FREE_TIER_LIMITS\s*,\s*QUEUE_PLATFORM_LIMITS\s*\}\s*from\s*["']\.\/report-free-tier-queue-usage\.mjs["']/,
  );
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /workersCronCpuUsage[\s\S]*?NOT_VERIFIED/);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /consumerCpuUsage[\s\S]*?NOT_VERIFIED/);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /workersRequestsPerDay[\s\S]*?NOT_VERIFIED/);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /workersInvocationLimits[\s\S]*?NOT_VERIFIED/);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /externalSubrequestsPerInvocation/);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /internalServiceSubrequestsPerInvocation/);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /workersPerAccount/);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /environmentVariablesPerWorker/);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /versionRetentionDays/);
});

test("D1, KV, R2 and Queue reporter limits match independent Cloudflare pins", () => {
  assert.deepEqual(OFFICIAL_D1_FREE_LIMITS, {
    rowsReadPerDay: 5_000_000,
    rowsWrittenPerDay: 100_000,
    storageBytesPerAccount: 5_000_000_000,
    maxDatabaseSizeBytes: 500_000_000,
    databasesPerAccount: 10,
  });
  assert.deepEqual(OFFICIAL_KV_FREE_LIMITS, {
    readsPerDay: 100_000,
    writesToDifferentKeysPerDay: 1_000,
    deletesPerDay: 1_000,
    listRequestsPerDay: 1_000,
    sameKeyWritesPerSecond: 1,
    operationsPerWorkerInvocation: 1_000,
    namespacesPerAccount: 1_000,
    storageBytesPerAccount: 1_000_000_000,
    storageBytesPerNamespace: 1_000_000_000,
    keysPerNamespace: "unlimited",
    keySizeBytes: 512,
    keyMetadataJsonBytes: 1_024,
    valueSizeBytes: 25 * 1024 * 1024,
    minCacheTtlSeconds: 30,
    maxCacheTtlSeconds: Number.MAX_SAFE_INTEGER,
    minExpirationTtlSeconds: 60,
  });
  assert.deepEqual(OFFICIAL_R2_FREE_LIMITS, {
    standardStorageGbMonth: 10,
    storageBillingPeriodDays: 30,
    classAOperationsPerMonth: 1_000_000,
    classBOperationsPerMonth: 10_000_000,
    bucketsIncludedPerAccount: 100_000,
    egress: "free",
    infrequentAccessDataRetrieval: "not_free_and_not_measured",
  });

  const reporters = {
    d1: D1_FREE_TIER_LIMITS,
    kv: KV_FREE_TIER_LIMITS,
    r2: R2_FREE_TIER_LIMITS,
    queueFree: QUEUE_FREE_TIER_LIMITS,
    queuePlatform: QUEUE_PLATFORM_LIMITS,
  };
  assert.equal(assertOfficialResourceReporterLimits(reporters), true);
  assert.throws(() => assertOfficialResourceReporterLimits({
    ...reporters, d1: { ...reporters.d1, maxDatabaseSizeBytes: 1 },
  }), /D1 reporter limit drift: maxDatabaseSizeBytes/);
  assert.throws(() => assertOfficialResourceReporterLimits({
    ...reporters, kv: { ...reporters.kv, writesToDifferentKeysPerDay: 2 },
  }), /KV reporter limit drift: writesToDifferentKeysPerDay/);
  assert.throws(() => assertOfficialResourceReporterLimits({
    ...reporters, r2: { ...reporters.r2, classAOperationsPerMonth: 2 },
  }), /R2 reporter limit drift: classAOperationsPerMonth/);
  assert.throws(() => assertOfficialResourceReporterLimits({
    ...reporters, queueFree: { ...reporters.queueFree, freeRetentionHours: 48 },
  }), /Queue Free reporter limit drift: freeRetentionHours/);
  assert.throws(() => assertOfficialResourceReporterLimits({
    ...reporters, queuePlatform: { ...reporters.queuePlatform, consumerCpuDefaultMs: 10 },
  }), /Queue platform reporter limit drift: consumerCpuDefaultMs/);
  assert.match(CHECK_FREE_TIER_BUDGET_SOURCE, /assertOfficialResourceReporterLimits\(/);
});

test("reads one exact positive integer const declaration", () => {
  assert.equal(readPositiveIntegerConstant("export const MAX_TARGETS = 256;\n", "MAX_TARGETS", { max: 256 }), 256);
  assert.equal(readPositiveIntegerConstant("const UPSERT_ROWS = 100; // bounded D1 batch\n", "UPSERT_ROWS"), 100);
});

test("rejects numeric prefixes that would truncate decimal or non-decimal literals", () => {
  for (const literal of ["256.5", "2e2", "-1", "+256", "1_000", "0x100", "256n"]) {
    assert.throws(
      () => readPositiveIntegerConstant("export const MAX_TARGETS = " + literal + ";", "MAX_TARGETS", { max: 256 }),
      /plain decimal integer literal/,
      literal,
    );
  }
});

test("rejects missing, duplicate, zero and unsafe declarations", () => {
  assert.throws(() => readPositiveIntegerConstant("export const OTHER = 10;", "MAX_TARGETS"), /found 0/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 1;\nconst MAX_TARGETS = 2;", "MAX_TARGETS"), /found 2/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 0;", "MAX_TARGETS"), /outside the allowed range/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 9007199254740992;", "MAX_TARGETS"), /outside the allowed range/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 257;", "MAX_TARGETS", { max: 256 }), /outside the allowed range/);
});

test("rejects malformed source, names and bounds", () => {
  assert.throws(() => readPositiveIntegerConstant(null, "MAX_TARGETS"), /source must be a string/);
  assert.throws(() => readPositiveIntegerConstant("const max_targets = 1;", "max_targets"), /uppercase identifier/);
  assert.throws(() => readPositiveIntegerConstant("const MAX_TARGETS = 1;", "MAX_TARGETS", { max: 0 }), /maximum must be a positive safe integer/);
});

test("reads only real top-level declarations, not comments, templates or nested scope", () => {
  for (const fake of [
    "/*\nconst MAX_TARGETS = 1;\n*/",
    "const example = `\nconst MAX_TARGETS = 1;\n`;",
    "function local() {\nconst MAX_TARGETS = 1;\n}",
    "namespace Local {\nconst MAX_TARGETS = 1;\n}",
    "if (true) {\nconst MAX_TARGETS = 1;\n}",
  ]) {
    assert.throws(() => readPositiveIntegerConstant(fake, "MAX_TARGETS"), /found 0/, fake);
    assert.equal(
      readPositiveIntegerConstant(fake + "\nexport const MAX_TARGETS = 256;\n", "MAX_TARGETS", { max: 256 }),
      256,
      fake,
    );
  }
});

test("rejects non-const, ambient, multi-binding and malformed TypeScript declarations", () => {
  for (const source of [
    "let MAX_TARGETS = 1;",
    "declare const MAX_TARGETS = 1;",
    "const MAX_TARGETS = 1, OTHER = 2;",
    "const MAX_TARGETS: number = 1;",
    "const MAX_TARGETS = 1",
  ]) {
    assert.throws(() => readPositiveIntegerConstant(source, "MAX_TARGETS"), /plain decimal integer literal/, source);
  }
  assert.throws(
    () => readPositiveIntegerConstant("const MAX_TARGETS = 1;\nfunction broken(", "MAX_TARGETS"),
    /malformed TypeScript source/,
  );
});
