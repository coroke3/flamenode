import assert from "node:assert/strict";
import test from "node:test";
import {
  KV_ANALYTICS_QUERY,
  KV_FREE_TIER_LIMITS,
  MAX_KV_ANALYTICS_ROWS,
  KV_ANALYTICS_TIMEOUT_MS,
  buildKvUsageReport,
  fetchKvAnalytics,
  getPreviousUtcDate,
  runCli,
  validateCompletedUtcDate,
} from "./report-free-tier-kv-usage.mjs";
test("Cloudflare KV analytics query uses its case-sensitive lowercase string scalar", () => {
  assert.match(
    KV_ANALYTICS_QUERY,
    /query FlameNodeKvBudget\(\$accountTag: string!, \$start: Date!, \$end: Date!\)/,
  );
  assert.doesNotMatch(KV_ANALYTICS_QUERY, /\$accountTag: String!/);
  assert.equal(
    (KV_ANALYTICS_QUERY.match(new RegExp("limit: " + MAX_KV_ANALYTICS_ROWS, "g")) ?? []).length,
    2,
    "both analytics datasets use the same explicit hard row cap",
  );
});


test("exposes Cloudflare KV hard limits separately from Free daily quotas", () => {
  assert.equal(KV_ANALYTICS_TIMEOUT_MS, 15_000);
  assert.equal(KV_FREE_TIER_LIMITS.keysPerNamespace, "unlimited");
  assert.equal(KV_FREE_TIER_LIMITS.keySizeBytes, 512);
  assert.equal(KV_FREE_TIER_LIMITS.keyMetadataJsonBytes, 1_024);
  assert.equal(KV_FREE_TIER_LIMITS.valueSizeBytes, 25 * 1024 * 1024);
  assert.equal(KV_FREE_TIER_LIMITS.minCacheTtlSeconds, 30);
  assert.equal(KV_FREE_TIER_LIMITS.maxCacheTtlSeconds, Number.MAX_SAFE_INTEGER);
  assert.equal(KV_FREE_TIER_LIMITS.minExpirationTtlSeconds, 60);
});


const DATE = "2026-12-02";
const operations = (overrides = {}) => [
  ["read", 120],
  ["write", 12],
  ["delete", 3],
  ["list", 4],
].map(([actionType, requests]) => ({
  dimensions: { actionType },
  sum: { requests: overrides[actionType] ?? requests },
}));
const storage = (rows = [
  { namespaceId: "ns-a", byteCount: 100, keyCount: 2 },
  { namespaceId: "ns-b", byteCount: 250, keyCount: 5 },
]) => rows.map((row) => ({
  dimensions: { date: DATE, namespaceId: row.namespaceId },
  max: { byteCount: row.byteCount, keyCount: row.keyCount },
}));

test("aggregates all operation types and namespace storage without promoting PASS", () => {
  const report = buildKvUsageReport({ date: DATE, operationsRows: operations(), storageRows: storage() });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.analytics.operations.read.adaptiveEstimate, 120);
  assert.equal(report.analytics.operations.write.adaptiveEstimate, 12);
  assert.equal(report.analytics.operations.delete.adaptiveEstimate, 3);
  assert.equal(report.analytics.operations.list.adaptiveEstimate, 4);
  assert.equal(report.analytics.storage.account.adaptiveMaxBytes, 350);
  assert.equal(report.analytics.storage.account.adaptiveMaxKeys, 7);
  assert.equal(report.analytics.storage.namespacesWithReportedStorage, 2);
  assert.deepEqual(report.analytics.storage.namespaces.map((item) => item.namespaceId), ["ns-a", "ns-b"]);
  assert.equal(report.analytics.unverifiedLimits.sameKeyWriteRate.status, "NOT_VERIFIED");
});

test("missing operation dataset or missing action rows never becomes zero", () => {
  const missingDataset = buildKvUsageReport({ date: DATE, operationsRows: null, storageRows: storage() });
  assert.equal(missingDataset.status, "NOT_VERIFIED");
  assert.equal(missingDataset.reason, "missing_operations_dataset");
  assert.equal(missingDataset.analytics, null);

  const missingAction = buildKvUsageReport({
    date: DATE,
    operationsRows: operations().filter((row) => row.dimensions.actionType !== "list"),
    storageRows: storage(),
  });
  assert.equal(missingAction.status, "NOT_VERIFIED");
  assert.equal(missingAction.reason, "missing_action_rows");
  assert.deepEqual(missingAction.details.missingActionTypes, ["list"]);
  assert.equal(missingAction.analytics, null);
});

test("missing storage dataset never becomes zero", () => {
  const report = buildKvUsageReport({ date: DATE, operationsRows: operations(), storageRows: [] });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "missing_storage_dataset");
  assert.equal(report.analytics, null);
});

test("malformed operation values and malformed account payloads fail closed", async () => {
  const malformedRow = buildKvUsageReport({
    date: DATE,
    operationsRows: operations({ read: "NaN" }),
    storageRows: storage(),
  });
  assert.equal(malformedRow.status, "NOT_VERIFIED");
  assert.equal(malformedRow.reason, "malformed_operation_count");

  const fractionalRow = buildKvUsageReport({
    date: DATE,
    operationsRows: operations({ read: "1.5" }),
    storageRows: storage(),
  });
  assert.equal(fractionalRow.status, "NOT_VERIFIED");
  assert.equal(fractionalRow.reason, "malformed_operation_count");

  const unsafeCount = buildKvUsageReport({
    date: DATE,
    operationsRows: operations({ read: "9007199254740992" }),
    storageRows: storage(),
  });
  assert.equal(unsafeCount.status, "NOT_VERIFIED");
  assert.equal(unsafeCount.reason, "malformed_operation_count");

  for (const firstCount of [120, Number.MAX_SAFE_INTEGER]) {
    const repeatedGroup = buildKvUsageReport({
      date: DATE,
      operationsRows: [
        ...operations({ read: firstCount }),
        { dimensions: { actionType: "read" }, sum: { requests: 1 } },
      ],
      storageRows: storage(),
    });
    assert.equal(repeatedGroup.status, "NOT_VERIFIED");
    assert.equal(repeatedGroup.reason, "duplicate_operation_group");
    assert.equal(repeatedGroup.analytics, null);
    assert.deepEqual(repeatedGroup.details, { actionType: "read" });
  }

  const malformedPayload = await fetchKvAnalytics({
    accountId: "account-id",
    apiToken: "token",
    date: DATE,
    fetchImpl: async () => ({ ok: true, async json() { return { data: { viewer: {} } }; } }),
  });
  assert.equal(malformedPayload.status, "NOT_VERIFIED");
  assert.equal(malformedPayload.reason, "account_analytics_data_missing_or_ambiguous");
});

test("unknown action types fail closed instead of being silently ignored", () => {
  const report = buildKvUsageReport({
    date: DATE,
    operationsRows: [...operations(), { dimensions: { actionType: "purge" }, sum: { requests: 8 } }],
    storageRows: storage(),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "unknown_action_type");
  assert.equal(report.details.actionType, "purge");
});

test("namespace storage is summed once per namespace for the account estimate", () => {
  const report = buildKvUsageReport({
    date: DATE,
    operationsRows: operations(),
    storageRows: storage([
      { namespaceId: "ns-one", byteCount: 1024, keyCount: 4 },
      { namespaceId: "ns-two", byteCount: 2048, keyCount: 6 },
      { namespaceId: "ns-three", byteCount: 4096, keyCount: 8 },
    ]),
  });
  assert.equal(report.analytics.storage.account.adaptiveMaxBytes, 7168);
  assert.equal(report.analytics.storage.namespacesWithReportedStorage, 3);
  assert.equal(report.analytics.storage.namespaces[1].adaptiveMaxBytes, 2048);
});

test("adaptive observations above documented limits are flagged but remain NOT_VERIFIED", () => {
  const report = buildKvUsageReport({
    date: DATE,
    operationsRows: operations({ read: 100_001, write: 1_001, delete: 1_001, list: 1_001 }),
    storageRows: storage([{ namespaceId: "ns-large", byteCount: 1_000_000_001, keyCount: 1 }]),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.operations.read.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.operations.write.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.storage.account.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.storage.namespaces[0].observedStatus, "POTENTIAL_OVER_LIMIT");
});

test("namespace lower bound warns above 1000 but stays unverified at or below the limit", () => {
  const makeStorage = (count) => Array.from({ length: count }, (_, index) => ({
    dimensions: { date: DATE, namespaceId: `ns-${index}` },
    max: { byteCount: 0, keyCount: 0 },
  }));

  const atLimit = buildKvUsageReport({
    date: DATE,
    operationsRows: operations(),
    storageRows: makeStorage(1_000),
  });
  assert.equal(atLimit.status, "NOT_VERIFIED");
  assert.equal(atLimit.analytics.unverifiedLimits.namespacesPerAccount.status, "NOT_VERIFIED");
  assert.equal(atLimit.analytics.unverifiedLimits.namespacesPerAccount.observedMinimumCount, 1_000);
  assert.equal(atLimit.observedStatus, "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS");

  const overLimit = buildKvUsageReport({
    date: DATE,
    operationsRows: operations(),
    storageRows: makeStorage(1_001),
  });
  assert.equal(overLimit.status, "NOT_VERIFIED");
  assert.equal(overLimit.analytics.unverifiedLimits.namespacesPerAccount.status, "POTENTIAL_OVER_LIMIT");
  assert.equal(overLimit.analytics.unverifiedLimits.namespacesPerAccount.observedMinimumCount, 1_001);
  assert.match(overLimit.analytics.unverifiedLimits.namespacesPerAccount.reason, /alone exceed the limit/);
  assert.equal(overLimit.observedStatus, "POTENTIAL_OVER_LIMIT");
});

test("completed-day selection uses UTC and rejects the current UTC day", () => {
  assert.equal(getPreviousUtcDate(new Date("2026-12-03T00:10:00.000Z")), "2026-12-02");
  assert.deepEqual(validateCompletedUtcDate(DATE, new Date("2026-12-03T00:10:00.000Z")), { valid: true });
  assert.deepEqual(validateCompletedUtcDate("2026-12-03", new Date("2026-12-03T00:10:00.000Z")), {
    valid: false,
    reason: "utc_day_not_completed",
  });
});

test("direct KV analytics fetch and report builder reject invalid or incomplete UTC dates", async () => {
  const invalidBuild = buildKvUsageReport({
    date: "2026-02-30",
    operationsRows: operations(),
    storageRows: storage(),
  });
  assert.equal(invalidBuild.status, "NOT_VERIFIED");
  assert.equal(invalidBuild.reason, "invalid_utc_date");
  assert.equal(invalidBuild.analytics, null);

  let networkCalls = 0;
  for (const [date, expectedReason] of [
    ["2026-02-30", "invalid_utc_date"],
    ["2026-12-03", "utc_day_not_completed"],
  ]) {
    const report = await fetchKvAnalytics({
      accountId: "account-id",
      apiToken: "token",
      date,
      now: new Date("2026-12-03T00:10:00.000Z"),
      fetchImpl: async () => {
        networkCalls += 1;
        throw new Error("invalid or incomplete dates must not reach Cloudflare");
      },
    });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.reason, expectedReason);
    assert.equal(report.analytics, null);
  }
  assert.equal(networkCalls, 0);
});

test("GraphQL success with errors:null is read-only and never echoes the API token", async () => {
  let request;
  const report = await fetchKvAnalytics({
    accountId: "account-id",
    apiToken: "sensitive-token",
    date: DATE,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        async json() {
          return {
            data: {
              viewer: {
                accounts: [{
                  kvOperationsAdaptiveGroups: operations(),
                  kvStorageAdaptiveGroups: storage(),
                }],
              },
            },
            errors: null,
          };
        },
      };
    },
  });
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.redirect, "error");
  assert.ok(request.options.signal instanceof AbortSignal, "GraphQL request is bounded by an abort signal");
  assert.equal(request.options.signal.aborted, false);
  assert.equal(request.options.headers.Authorization, "Bearer sensitive-token");
  assert.match(request.url, /\/graphql$/);
  const requestBody = JSON.parse(request.options.body);
  assert.match(requestBody.query, /\$accountTag:\s*string!/);
  assert.match(requestBody.query, /\$start:\s*Date!,\s*\$end:\s*Date!/);
  assert.doesNotMatch(requestBody.query, /\$accountTag:\s*String!/);
  assert.deepEqual(requestBody.variables, { accountTag: "account-id", start: DATE, end: DATE });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "dashboard_billing_reconciliation_required");
  assert.equal(report.analytics.source, "Cloudflare GraphQL Analytics API");
  assert.equal(JSON.stringify(report).includes("sensitive-token"), false);
});

test("GraphQL errors and incomplete dataset responses remain NOT_VERIFIED", async () => {
  const graphqlError = await fetchKvAnalytics({
    accountId: "account-id",
    apiToken: "token",
    date: DATE,
    fetchImpl: async () => ({ ok: true, async json() { return { errors: [{ message: "denied" }] }; } }),
  });
  assert.equal(graphqlError.status, "NOT_VERIFIED");
  assert.equal(graphqlError.reason, "analytics_graphql_error");

  const missingRows = await fetchKvAnalytics({
    accountId: "account-id",
    apiToken: "token",
    date: DATE,
    fetchImpl: async () => ({
      ok: true,
      async json() {
        return { data: { viewer: { accounts: [{ kvOperationsAdaptiveGroups: operations() }] } } };
      },
    }),
  });
  assert.equal(missingRows.status, "NOT_VERIFIED");
  assert.equal(missingRows.reason, "missing_storage_dataset");
});

test("CLI with missing credentials reports NOT_VERIFIED without making a request", async () => {
  let called = false;
  const report = await runCli({
    env: { CLOUDFLARE_ACCOUNT_ID: "account-id" },
    argv: [],
    now: new Date("2026-12-03T00:10:00.000Z"),
    fetchImpl: async () => { called = true; throw new Error("must not call"); },
  });
  assert.equal(called, false);
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "missing_account_id_or_api_token");
});


test("analytics datasets at the hard row cap are discarded as incomplete", () => {
  const cappedOperations = Array.from({ length: MAX_KV_ANALYTICS_ROWS }, (_, index) => ({
    dimensions: { actionType: ["read", "write", "delete", "list"][index % 4] },
    sum: { requests: 1 },
  }));
  const operationsReport = buildKvUsageReport({
    date: DATE,
    operationsRows: cappedOperations,
    storageRows: storage(),
  });
  assert.equal(operationsReport.status, "NOT_VERIFIED");
  assert.equal(operationsReport.reason, "analytics_row_limit_reached");
  assert.deepEqual(operationsReport.details, {
    dataset: "operations",
    rowLimit: MAX_KV_ANALYTICS_ROWS,
  });
  assert.equal(operationsReport.analytics, null);

  const cappedStorage = Array.from({ length: MAX_KV_ANALYTICS_ROWS }, (_, index) => ({
    dimensions: { date: DATE, namespaceId: "ns-" + index },
    max: { byteCount: 0, keyCount: 0 },
  }));
  const storageReport = buildKvUsageReport({
    date: DATE,
    operationsRows: operations(),
    storageRows: cappedStorage,
  });
  assert.equal(storageReport.status, "NOT_VERIFIED");
  assert.equal(storageReport.reason, "analytics_row_limit_reached");
  assert.deepEqual(storageReport.details, {
    dataset: "storage",
    rowLimit: MAX_KV_ANALYTICS_ROWS,
  });
  assert.equal(storageReport.analytics, null);
});


test("KV GraphQL analytics request timeout remains sanitized and NOT_VERIFIED", async () => {
  // AbortSignal.timeout uses an unref'ed timer in Node. Keep the test process
  // alive while the synthetic fetch waits for the abort event.
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const report = await fetchKvAnalytics({
      accountId: "account-id",
      apiToken: "sensitive-token",
      date: DATE,
      timeoutMs: 1,
      fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("synthetic timeout sensitive-token")), { once: true });
      }),
    });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.reason, "analytics_request_failed");
    assert.doesNotMatch(JSON.stringify(report), /sensitive-token|synthetic timeout/);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("KV GraphQL analytics timeout configuration is bounded", async () => {
  for (const timeoutMs of [0, -1, 60_001, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const report = await fetchKvAnalytics({
      accountId: "account-id",
      apiToken: "sensitive-token",
      date: DATE,
      timeoutMs,
      fetchImpl: async () => { throw new Error("must not fetch"); },
    });
    assert.equal(report.reason, "invalid_timeout");
  }
});
