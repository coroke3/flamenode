#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseCronExpressions,
  checkQueueConsumerBudget,
  checkQueueTopology,
  readWorkerConfigs,
} from "./free-tier-worker-configs.mjs";
import {
  D1_QUERY_HARD_LIMIT,
  D1_QUERY_SOFT_LIMIT,
} from "../workers/shared/d1Budget.ts";
import {
  QUEUE_FREE_TIER_BUDGET,
  QUEUE_NAMES,
  QUEUE_BINDING_NAMES,
} from "../src/lib/queues/wakeBudget.ts";
import { R2_FREE_TIER_LIMITS } from "./report-free-tier-r2-usage.mjs";
import { KV_FREE_TIER_LIMITS } from "./report-free-tier-kv-usage.mjs";
import { D1_FREE_TIER_LIMITS } from "./report-free-tier-d1-usage.mjs";
import { QUEUE_FREE_TIER_LIMITS, QUEUE_PLATFORM_LIMITS } from "./report-free-tier-queue-usage.mjs";
import {
  OFFICIAL_QUEUE_FREE_LIMITS,
  OFFICIAL_QUEUE_PLATFORM_LIMITS,
  OFFICIAL_WORKERS_FREE_LIMITS,
  OFFICIAL_WORKERS_PLATFORM_LIMITS,
  OFFICIAL_ZONE_FREE_LIMITS,
  assertOfficialResourceReporterLimits,
  readPositiveIntegerConstant,
} from "./free-tier-budget-literals.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OFFICIAL_FREE_LIMITS = Object.freeze({
  // Last checked against the official docs linked from the active guardrails.
  workersCpuMsPerRequest: OFFICIAL_WORKERS_FREE_LIMITS.cpuMsPerHttpRequest,
  workerCronTriggersPerAccount: OFFICIAL_WORKERS_FREE_LIMITS.cronTriggersPerAccount,
  d1StatementsPerInvocation: 50,
  queueOperationsPerDay: OFFICIAL_QUEUE_FREE_LIMITS.operationsPerDay,
});
assert.equal(
  QUEUE_FREE_TIER_LIMITS.operationsPerDay,
  OFFICIAL_FREE_LIMITS.queueOperationsPerDay,
  "Queue reporter limit must match the independently pinned Free Tier cap",
);

assertOfficialResourceReporterLimits({
  d1: D1_FREE_TIER_LIMITS,
  kv: KV_FREE_TIER_LIMITS,
  r2: R2_FREE_TIER_LIMITS,
  queueFree: QUEUE_FREE_TIER_LIMITS,
  queuePlatform: QUEUE_PLATFORM_LIMITS,
});

const workerConfigs = readWorkerConfigs(REPO_ROOT);
const rootWrangler = workerConfigs[0].text;
assert.match(rootWrangler, /^\[assets\][\s\S]*?^run_worker_first\s*=\s*false\s*$/m);
for (const config of workerConfigs) {
  assert.doesNotMatch(
    config.text,
    /^\s*\[\s*limits\s*\]\s*(?:#.*)?$|^\s*cpu_ms\s*=/m,
    `${path.relative(REPO_ROOT, config.filePath)} must not override the Free CPU budget`,
  );
}
const cronCount = workerConfigs.reduce(
  (count, config) => count + parseCronExpressions(config.text).length,
  0,
);
assert.ok(
  cronCount <= OFFICIAL_FREE_LIMITS.workerCronTriggersPerAccount,
  `Cron triggers ${cronCount} exceed the Free account cap of ${OFFICIAL_FREE_LIMITS.workerCronTriggersPerAccount}`,
);

const consumers = checkQueueConsumerBudget(workerConfigs, QUEUE_FREE_TIER_BUDGET.maxConcurrency, REPO_ROOT);

const topology = checkQueueTopology(workerConfigs, QUEUE_NAMES, QUEUE_BINDING_NAMES);
const queueNameCount = topology.queues;
assert.equal(Object.keys(QUEUE_NAMES).length, queueNameCount, "Canonical Queue inventory drift");
assert.equal(consumers, topology.consumers, "Queue consumer inventory drift");
const normalOperations = QUEUE_FREE_TIER_BUDGET.maxNormalOperationsPerDay;
const reservedOperations = QUEUE_FREE_TIER_BUDGET.reservedOperationsPerDay;
const normalMessages = QUEUE_FREE_TIER_BUDGET.maxNormalMessagesPerDay;
assert.equal(queueNameCount, 6, "wake + DLQ queue inventory changed; review the account-wide budget");
assert.equal(normalMessages * 3, normalOperations, "normal Queue operation estimate must include send/read/delete");
assert.ok(normalOperations + reservedOperations <= OFFICIAL_FREE_LIMITS.queueOperationsPerDay);
assert.ok(
  reservedOperations / OFFICIAL_FREE_LIMITS.queueOperationsPerDay >= 0.4,
  "Queue failure/retry reserve must remain at least 40% of the Free daily allowance",
);
assert.ok(D1_QUERY_SOFT_LIMIT < D1_QUERY_HARD_LIMIT);
assert.ok(D1_QUERY_HARD_LIMIT <= OFFICIAL_FREE_LIMITS.d1StatementsPerInvocation);

const staticRebuildSource = fs.readFileSync(
  path.join(REPO_ROOT, "packages/server-core/src/staticRebuild/enqueue.ts"),
  "utf8",
);
const maxMutationTargets = readPositiveIntegerConstant(
  staticRebuildSource,
  "MAX_STATIC_REBUILD_BATCH_TARGETS",
  { max: 256 },
);
const d1TargetsPerUpsert = readPositiveIntegerConstant(
  staticRebuildSource,
  "STATIC_REBUILD_BULK_UPSERT_ROWS",
);
assert.ok(Number.isInteger(maxMutationTargets) && maxMutationTargets <= 256);
assert.ok(Number.isInteger(d1TargetsPerUpsert) && d1TargetsPerUpsert > 0);
assert.equal(QUEUE_FREE_TIER_BUDGET.staticRebuildTargetsPerInvocation, 1);
assert.equal(QUEUE_FREE_TIER_BUDGET.maxContinuationPerInvocation, 1);
const maxD1QueueUpsertStatements = Math.ceil(maxMutationTargets / d1TargetsPerUpsert);
const maxMutationQueueOperations = maxMutationTargets * 3;
assert.ok(maxD1QueueUpsertStatements <= 3);
assert.ok(maxMutationQueueOperations <= OFFICIAL_FREE_LIMITS.queueOperationsPerDay);

console.log(
  JSON.stringify(
    {
      service: "check-free-tier-budget",
      cronTriggers: `${cronCount}/${OFFICIAL_FREE_LIMITS.workerCronTriggersPerAccount}`,
      queue: {
        queues: queueNameCount,
        consumers,
        producers: topology.producers,
        normalMessagesPerDay: normalMessages,
        normalOperationsPerDay: normalOperations,
        reservedOperationsPerDay: reservedOperations,
        retriesPerMessageMax: 3,
        maxTargetsFromOneMutation: maxMutationTargets,
        d1QueueUpsertStatementsAtMaxFanout: maxD1QueueUpsertStatements,
        maxQueueOperationsForOneMutationWithContinuations: maxMutationQueueOperations,
      },
      d1StatementsPerInvocation: {
        soft: D1_QUERY_SOFT_LIMIT,
        hard: D1_QUERY_HARD_LIMIT,
        freeLimit: OFFICIAL_FREE_LIMITS.d1StatementsPerInvocation,
      },
      workersCpuMsPerRequest: OFFICIAL_FREE_LIMITS.workersCpuMsPerRequest,
      workersHttpCpuUsage: {
        status: "NOT_VERIFIED",
        limitMs: OFFICIAL_WORKERS_FREE_LIMITS.cpuMsPerHttpRequest,
        reason: "The Workers Free 10 ms limit applies to HTTP requests; static checks cannot measure live CPU. Eligible Workerd campaigns and exact profiler receipts remain required.",
      },
      workersCronCpuUsage: {
        status: "NOT_VERIFIED",
        limitMs: OFFICIAL_WORKERS_FREE_LIMITS.cpuMsPerCronTrigger,
        reason: "The Workers Free 10 ms limit applies to Cron triggers; measure scheduled handlers separately from HTTP and Queue consumers.",
      },
      workersRequestsPerDay: {
        status: "NOT_VERIFIED",
        limit: OFFICIAL_WORKERS_FREE_LIMITS.requestsPerDay,
        reason: "The 100,000/day quota is account-wide HTTP requests, including Pages Functions; static source inspection cannot measure usage. Reconcile the same UTC day with Workers Analytics and billing.",
      },
      workersInvocationLimits: {
        status: "NOT_VERIFIED",
        limits: {
          externalSubrequestsPerInvocation: OFFICIAL_WORKERS_FREE_LIMITS.externalSubrequestsPerInvocation,
          internalServiceSubrequestsPerInvocation: OFFICIAL_WORKERS_FREE_LIMITS.internalServiceSubrequestsPerInvocation,
          simultaneousOutgoingConnectionsPerRequest: OFFICIAL_WORKERS_FREE_LIMITS.simultaneousOutgoingConnectionsPerRequest,
          memoryBytes: OFFICIAL_WORKERS_FREE_LIMITS.memoryBytes,
          workerBundleBytes: OFFICIAL_WORKERS_FREE_LIMITS.workerBundleBytes,
          staticAssetFilesPerVersion: OFFICIAL_WORKERS_FREE_LIMITS.staticAssetFilesPerVersion,
          staticAssetFileBytes: OFFICIAL_WORKERS_FREE_LIMITS.staticAssetFileBytes,
          workersPerAccount: OFFICIAL_WORKERS_FREE_LIMITS.workersPerAccount,
          workerStartupSeconds: OFFICIAL_WORKERS_FREE_LIMITS.workerStartupSeconds,
          environmentVariablesPerWorker: OFFICIAL_WORKERS_FREE_LIMITS.environmentVariablesPerWorker,
          environmentVariableBytes: OFFICIAL_WORKERS_FREE_LIMITS.environmentVariableBytes,
          versionRetentionDays: OFFICIAL_WORKERS_FREE_LIMITS.versionRetentionDays,
        },
        reason: "Static configuration and build checks do not prove account-wide usage or every deployed invocation's subrequest, memory and bundle measurements.",
      },
      workersDeploymentLimits: {
        status: "NOT_VERIFIED",
        limits: {
          ...OFFICIAL_WORKERS_FREE_LIMITS,
          ...OFFICIAL_WORKERS_PLATFORM_LIMITS,
        },
        reason: "Route/domain and deployed-version counts are account/zone state; source inventory alone is not a live deployment inventory.",
      },
      zoneFreeLimits: {
        status: "NOT_VERIFIED",
        limits: OFFICIAL_ZONE_FREE_LIMITS,
        reason: "Request-body and CDN-cache limits are zone-plan constraints; validate the actual zone plan and largest live request/cache object before cutover.",
      },
      staticAssetsRunWorkerFirst: false,
      d1Usage: {
        status: "NOT_VERIFIED",
        limits: D1_FREE_TIER_LIMITS,
        reportCommand: "node scripts/report-free-tier-d1-usage.mjs",
        reason: "D1 GraphQL analytics are adaptive; build-scoped REST row receipts are not account-wide daily totals.",
      },
      queueUsage: {
        status: "NOT_VERIFIED",
        limits: QUEUE_FREE_TIER_LIMITS,
        platformLimits: QUEUE_PLATFORM_LIMITS,
        consumerCpuUsage: {
          status: "NOT_VERIFIED",
          defaultLimitMs: OFFICIAL_QUEUE_PLATFORM_LIMITS.consumerCpuDefaultMs,
          maxConfigurableLimitMs: OFFICIAL_QUEUE_PLATFORM_LIMITS.consumerCpuMaxMs,
          projectTargetMs: 8,
          reason: "Queue consumer CPU is distinct from the 10 ms HTTP/Cron Free limit; verify the configured consumer limit and exact Workerd CPU receipts against the project's stricter 8 ms target.",
        },
        reportCommand: "node scripts/report-free-tier-queue-usage.mjs",
        reason: "Queue GraphQL analytics are adaptive estimates; reconcile the same UTC day with Dashboard and billing before acceptance.",
      },
      r2: {
        status: "NOT_VERIFIED",
        limits: R2_FREE_TIER_LIMITS,
        reportCommand: "node scripts/report-free-tier-r2-usage.mjs",
        reason: "Static configuration cannot measure account-wide R2 usage; adaptive analytics and storage-class attribution require owner Dashboard/billing reconciliation.",
      },
      kv: {
        status: "NOT_VERIFIED",
        limits: KV_FREE_TIER_LIMITS,
        reportCommand: "node scripts/report-free-tier-kv-usage.mjs",
        reason: "Static configuration checks cannot measure account-wide KV usage; missing metrics are not zero.",
      },
    },
    null,
    2,
  ),
);
