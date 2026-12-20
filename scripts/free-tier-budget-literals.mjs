import ts from "typescript";

const CONSTANT_NAME = /^[A-Z][A-Z0-9_]*$/;

// Independently pinned against the Cloudflare Queues Free Tier documentation.
// Keep this separate from the usage reporter so a shared drift cannot self-validate.
export const OFFICIAL_QUEUE_OPERATIONS_PER_DAY = 10_000;

// Independently pinned from Cloudflare's official D1 pricing, KV pricing/limits,
// and R2 pricing pages (checked 2026-12-04). These values must not be imported
// from the reporter modules they are intended to validate.
// https://developers.cloudflare.com/d1/platform/pricing/
// https://developers.cloudflare.com/d1/platform/limits/
// https://developers.cloudflare.com/kv/platform/pricing/
// https://developers.cloudflare.com/kv/platform/limits/
// https://developers.cloudflare.com/kv/api/write-key-value-pairs/
// https://developers.cloudflare.com/r2/pricing/
// https://developers.cloudflare.com/queues/platform/pricing/
// https://developers.cloudflare.com/queues/platform/limits/
export const OFFICIAL_D1_FREE_LIMITS = Object.freeze({
  rowsReadPerDay: 5_000_000,
  rowsWrittenPerDay: 100_000,
  storageBytesPerAccount: 5_000_000_000,
  maxDatabaseSizeBytes: 500_000_000,
  databasesPerAccount: 10,
});

export const OFFICIAL_KV_FREE_LIMITS = Object.freeze({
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

// Cloudflare Workers Free account/invocation limits, independently pinned
// from the usage reports. Daily request usage still requires account analytics.
// https://developers.cloudflare.com/workers/platform/limits/
export const OFFICIAL_WORKERS_FREE_LIMITS = Object.freeze({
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

export const OFFICIAL_WORKERS_PLATFORM_LIMITS = Object.freeze({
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

export const OFFICIAL_ZONE_FREE_LIMITS = Object.freeze({
  maxHttpRequestBodyMb: 100,
  cdnCacheMaxObjectMb: 512,
});

export const OFFICIAL_QUEUE_FREE_LIMITS = Object.freeze({
  operationsPerDay: 10_000,
  queuesPerAccount: 10_000,
  operationChunkBytes: 64_000,
  maxMessageSizeBytes: 128_000,
  freeRetentionHours: 24,
});

export const OFFICIAL_QUEUE_PLATFORM_LIMITS = Object.freeze({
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

export const OFFICIAL_R2_FREE_LIMITS = Object.freeze({
  standardStorageGbMonth: 10,
  storageBillingPeriodDays: 30,
  classAOperationsPerMonth: 1_000_000,
  classBOperationsPerMonth: 10_000_000,
  bucketsIncludedPerAccount: 100_000,
  egress: "free",
  infrequentAccessDataRetrieval: "not_free_and_not_measured",
});

function assertPinnedFields(actual, expected, service) {
  if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
    throw new TypeError(service + " reporter limits must be an object");
  }
  for (const [key, value] of Object.entries(expected)) {
    if (!Object.hasOwn(actual, key) || actual[key] !== value) {
      throw new Error(service + " reporter limit drift: " + key);
    }
  }
}

export function assertOfficialResourceReporterLimits({ d1, kv, r2, queueFree, queuePlatform } = {}) {
  assertPinnedFields(d1, OFFICIAL_D1_FREE_LIMITS, "D1");
  assertPinnedFields(kv, OFFICIAL_KV_FREE_LIMITS, "KV");
  assertPinnedFields(r2, OFFICIAL_R2_FREE_LIMITS, "R2");
  assertPinnedFields(queueFree, OFFICIAL_QUEUE_FREE_LIMITS, "Queue Free");
  assertPinnedFields(queuePlatform, OFFICIAL_QUEUE_PLATFORM_LIMITS, "Queue platform");
  return true;
}

export function readPositiveIntegerConstant(source, name, { max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof source !== "string") {
    throw new TypeError("Budget source must be a string");
  }
  if (typeof name !== "string" || !CONSTANT_NAME.test(name)) {
    throw new TypeError("Budget constant name must be an uppercase identifier");
  }
  if (!Number.isSafeInteger(max) || max < 1) {
    throw new RangeError("Budget constant maximum must be a positive safe integer");
  }

  const file = ts.createSourceFile("budget.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (file.parseDiagnostics.length !== 0) {
    throw new Error(name + ": malformed TypeScript source");
  }
  const matches = [];
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const binding of statement.declarationList.declarations) {
      if (ts.isIdentifier(binding.name) && binding.name.text === name) matches.push(statement);
    }
  }
  if (matches.length !== 1) {
    throw new Error(name + ": expected exactly one const declaration; found " + matches.length);
  }

  // Retain the deliberately strict literal spelling, but match only the real
  // top-level statement, never comments, template text or nested declarations.
  const declaration = new RegExp(
    "^(?:export[\\t ]+)?const[\\t ]+" + name + "[\\t ]*=[\\t ]*([^;\\r\\n]+);$",
  );
  const match = declaration.exec(matches[0].getText(file));
  const literal = match?.[1].trim() ?? "";
  if (!/^(?:0|[1-9][0-9]*)$/.test(literal)) {
    throw new Error(name + ": expected a plain decimal integer literal");
  }

  const value = Number(literal);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new RangeError(name + ": integer literal is outside the allowed range");
  }
  return value;
}
