import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_R2_ANALYTICS_ROWS,
  R2_ANALYTICS_TIMEOUT_MS,
  R2_ANALYTICS_QUERY,
  R2_FREE_TIER_LIMITS,
  buildR2UsageReport,
  fetchR2Analytics,
  getCurrentUtcMonthWindow,
  runCli,
} from "./report-free-tier-r2-usage.mjs";

const window = getCurrentUtcMonthWindow(new Date("2026-12-03T12:00:00.000Z"));
const operations = (rows = [
  ["PutObject", 200, 10],
  ["PutObject", 401, 4],
  ["GetObject", 200, 20],
  ["HeadObject", 403, 3],
  ["DeleteObject", 204, 5],
]) => rows.map(([actionType, responseStatusCode, requests]) => ({
  dimensions: { actionType, responseStatusCode },
  sum: { requests },
}));
const storage = (rows = [
  ["bucket-a", "2026-12-01T00:00:00Z", 1_000_000_000, 10_000_000, 10, 0],
  ["bucket-b", "2026-12-01T00:00:00Z", 2_000_000_000, 0, 20, 0],
  ["bucket-a", "2026-12-02T00:00:00Z", 1_500_000_000, 10_000_000, 12, 1],
  ["bucket-b", "2026-12-02T00:00:00Z", 2_000_000_000, 0, 20, 0],
]) => rows.map(([bucketName, datetime, payloadSize, metadataSize, objectCount, uploadCount]) => ({
  dimensions: { bucketName, datetime },
  max: { payloadSize, metadataSize, objectCount, uploadCount },
}));

test("query uses account-wide R2 datasets, Time scalars and a hard row cap", () => {
  assert.match(R2_ANALYTICS_QUERY, /\$accountTag: string!, \$start: Time!, \$end: Time!/);
  assert.match(R2_ANALYTICS_QUERY, /r2OperationsAdaptiveGroups/);
  assert.match(R2_ANALYTICS_QUERY, /r2StorageAdaptiveGroups/);
  assert.match(R2_ANALYTICS_QUERY, /responseStatusCode/);
  assert.match(R2_ANALYTICS_QUERY, /datetime_leq/);
  assert.equal((R2_ANALYTICS_QUERY.match(new RegExp("limit: " + MAX_R2_ANALYTICS_ROWS, "g")) ?? []).length, 2);
  assert.equal(R2_ANALYTICS_TIMEOUT_MS, 15_000);
  assert.equal(R2_FREE_TIER_LIMITS.classAOperationsPerMonth, 1_000_000);
  assert.equal(R2_FREE_TIER_LIMITS.classBOperationsPerMonth, 10_000_000);
  assert.equal(R2_FREE_TIER_LIMITS.storageBillingPeriodDays, 30);
  assert.equal(R2_FREE_TIER_LIMITS.infrequentAccessDataRetrieval, "not_free_and_not_measured");
  assert.equal(R2_FREE_TIER_LIMITS.bucketsIncludedPerAccount, 100_000);
});

test("UTC month window uses an inclusive month start and exclusive current instant", () => {
  assert.deepEqual(window, {
    month: "2026-12",
    start: "2026-12-01T00:00:00.000Z",
    end: "2026-12-03T12:00:00.000Z",
    startDate: "2026-12-01",
    endDate: "2026-12-03",
    daysInMonth: 31,
  });
  assert.throws(() => getCurrentUtcMonthWindow(new Date("invalid")), /valid Date/);
});

test("incoherent month windows fail closed before analytics parsing or network access", async () => {
  const invalidWindows = [
    { ...window, month: "2026-13" },
    { ...window, month: "2026-11" },
    { ...window, start: "2026-11-01T00:00:00.000Z" },
    { ...window, startDate: "2026-11-01" },
    { ...window, daysInMonth: 30 },
    { ...window, end: "2027-01-01T00:00:00.000Z", endDate: "2027-01-01" },
    { ...window, end: "2026-11-30T23:59:59.999Z", endDate: "2026-11-30" },
    { ...window, endDate: "2026-12-02" },
    { ...window, end: "2026-12-03T12:00:00Z" },
  ];

  for (const invalidWindow of invalidWindows) {
    const report = buildR2UsageReport({
      window: invalidWindow,
      operationsRows: operations(),
      storageRows: storage(),
    });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.reason, "invalid_month_window");
    assert.equal(report.analytics, null);
  }

  let networkCalls = 0;
  const report = await fetchR2Analytics({
    accountId: "account-id",
    apiToken: "secret-token",
    window: { ...window, month: "2026-11" },
    fetchImpl: async () => {
      networkCalls += 1;
      throw new Error("invalid window must not reach Cloudflare");
    },
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "invalid_month_window");
  assert.equal(networkCalls, 0);
});

test("aggregates Class A, Class B, free and authentication failures without PASS", () => {
  const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: storage() });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.analytics.operations.classA.observedEstimate, 10);
  assert.equal(report.analytics.operations.classB.observedEstimate, 23);
  assert.equal(report.analytics.operations.free.observedEstimate, 5);
  assert.equal(report.analytics.operations.authFailuresNotBillable, 4);
  assert.equal(report.analytics.operations.forbiddenStatusConservativelyCounted, 3);
  assert.equal(report.observedStatus, "NOT_VERIFIED_STORAGE_CLASS_ATTRIBUTION");
});

test("Class A over-limit observations are warnings, never a billing PASS or definitive breach", () => {
  const report = buildR2UsageReport({
    window,
    operationsRows: operations([["PutObject", 200, 1_000_001]]),
    storageRows: storage(),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.observedStatus, "POTENTIAL_OVER_LIMIT_REQUIRES_STORAGE_CLASS_RECONCILIATION");
  const classB = buildR2UsageReport({
    window,
    operationsRows: operations([["GetObject", 200, 10_000_001]]),
    storageRows: storage(),
  });
  assert.equal(classB.status, "NOT_VERIFIED");
  assert.equal(classB.observedStatus, "POTENTIAL_OVER_LIMIT_REQUIRES_STORAGE_CLASS_RECONCILIATION");
});

test("storage aggregates bucket/day lower bounds and does not claim storage-class acceptance", () => {
  const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: storage() });
  const storageReport = report.analytics.storage;
  assert.equal(storageReport.observedBuckets, 2);
  assert.equal(storageReport.bucketAllowance.status, "NOT_VERIFIED");
  assert.equal(storageReport.bucketAllowance.includedPerAccount, 100_000);
  assert.equal(storageReport.observedDays, 2);
  assert.equal(storageReport.maxObservedDailyBytes, 3_510_000_000);
  assert.equal(storageReport.lowerBoundGbMonth, Number((6_520_000_000 / 30 / 1_000_000_000).toFixed(6)));
  assert.equal(storageReport.comparisonStatus, "NOT_VERIFIED");
  assert.equal(storageReport.billingPeriodDays, 30);
  assert.match(storageReport.reason, /Storage-class attribution is not verified/);
});

test("storage computes the account-wide daily peak from same-datetime bucket totals", () => {
  const rows = storage([
    ["bucket-a", "2026-12-01T00:00:00Z", 1_000_000_000, 10_000_000, 10, 0],
    ["bucket-b", "2026-12-01T00:00:00Z", 2_000_000_000, 0, 20, 0],
    ["bucket-a", "2026-12-01T12:00:00Z", 1_200_000_000, 11_000_000, 12, 1],
    ["bucket-b", "2026-12-01T12:00:00Z", 2_050_000_000, 0, 21, 0],
    ["bucket-a", "2026-12-01T23:00:00Z", 1_100_000_000, 12_000_000, 11, 0],
    ["bucket-b", "2026-12-01T23:00:00Z", 2_000_000_000, 0, 20, 0],
  ]);
  const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: rows });
  const [day] = report.analytics.storage.daily;
  assert.equal(day.date, "2026-12-01");
  assert.equal(day.bytes, 3_261_000_000);
  assert.equal(day.objects, 33);
  assert.equal(day.uploads, 1);
  assert.equal(day.bucketCount, 2);
  assert.equal(day.sampleCount, 6);
  assert.equal(report.analytics.storage.lowerBoundGbMonth,
    Number((3_261_000_000 / 30 / 1_000_000_000).toFixed(6)));
  assert.equal(report.status, "NOT_VERIFIED");
});

test("storage fails closed when bucket coverage differs between datetime samples", () => {
  const rows = storage([
    ["bucket-a", "2026-12-01T00:00:00Z", 1_000_000_000, 0, 1, 0],
    ["bucket-b", "2026-12-01T00:00:00Z", 2_000_000_000, 0, 2, 0],
    ["bucket-a", "2026-12-01T12:00:00Z", 1_100_000_000, 0, 1, 0],
  ]);
  const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: rows });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "incomplete_storage_timestamp_coverage");
  assert.equal(report.analytics, null);
});

test("storage rejects timestamps outside the exact UTC query window even on an included day", () => {
  const afterWindow = storage([
    ["bucket-a", "2026-12-03T12:00:00.001Z", 1_000_000_000, 0, 1, 0],
  ]);
  const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: afterWindow });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "malformed_storage_dimension");
});

test("missing datasets never become zero", () => {
  const noOps = buildR2UsageReport({ window, operationsRows: [], storageRows: storage() });
  assert.equal(noOps.status, "NOT_VERIFIED");
  assert.equal(noOps.reason, "missing_operations_dataset");
  assert.equal(noOps.analytics, null);
  const noStorage = buildR2UsageReport({ window, operationsRows: operations(), storageRows: [] });
  assert.equal(noStorage.status, "NOT_VERIFIED");
  assert.equal(noStorage.reason, "missing_storage_dataset");
  assert.equal(noStorage.analytics, null);
});

test("unknown operations and missing response status fail closed", () => {
  const unknown = buildR2UsageReport({ window, operationsRows: operations([["NewOperation", 200, 1]]), storageRows: storage() });
  assert.equal(unknown.status, "NOT_VERIFIED");
  assert.equal(unknown.reason, "unknown_operation_type");
  const missingStatus = buildR2UsageReport({ window, operationsRows: [{ dimensions: { actionType: "PutObject" }, sum: { requests: 1 } }], storageRows: storage() });
  assert.equal(missingStatus.status, "NOT_VERIFIED");
  assert.equal(missingStatus.reason, "malformed_response_status");
});

test("malformed counts, storage rows, duplicate bucket/day and month drift fail closed", () => {
  for (const requests of ["NaN", -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const report = buildR2UsageReport({ window, operationsRows: operations([["PutObject", 200, requests]]), storageRows: storage() });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.reason, "malformed_operation_count");
  }
  const repeatedGroup = buildR2UsageReport({
    window,
    operationsRows: operations([["PutObject", 200, 600_000], ["PutObject", 200, 600_000]]),
    storageRows: storage(),
  });
  assert.equal(repeatedGroup.status, "NOT_VERIFIED");
  assert.equal(repeatedGroup.reason, "duplicate_operation_group");
  assert.equal(repeatedGroup.analytics, null);
  assert.deepEqual(repeatedGroup.details, { actionType: "PutObject", responseStatusCode: 200 });
  const duplicate = storage().concat(storage().slice(0, 1));
  const duplicateReport = buildR2UsageReport({ window, operationsRows: operations(), storageRows: duplicate });
  assert.equal(duplicateReport.reason, "duplicate_bucket_timestamp_storage_row");
  const outside = storage([["bucket-a", "2026-11-30T00:00:00Z", 1, 1, 1, 0]]);
  const outsideReport = buildR2UsageReport({ window, operationsRows: operations(), storageRows: outside });
  assert.equal(outsideReport.reason, "malformed_storage_dimension");
});

test("storage lower-bound above 10 GB-month remains NOT_VERIFIED without storage-class attribution", () => {
  const large = storage([
    ["bucket-a", "2026-12-01T00:00:00Z", 400_000_000_000, 0, 1, 0],
    ["bucket-a", "2026-12-02T00:00:00Z", 400_000_000_000, 0, 1, 0],
  ]);
  const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: large });
  assert.ok(report.analytics.storage.lowerBoundGbMonth > 10);
  assert.equal(report.analytics.storage.comparisonStatus, "NOT_VERIFIED");
  assert.equal(report.status, "NOT_VERIFIED");
});

test("malformed storage byte/count fields fail closed", () => {
  const malformed = storage([["bucket-a", "2026-12-01T00:00:00Z", "NaN", 0, 1, 0]]);
  const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: malformed });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "malformed_storage_value");
});

test("row-cap saturation fails closed for both datasets", () => {
  const saturatedOps = Array.from({ length: MAX_R2_ANALYTICS_ROWS }, () => ({ dimensions: { actionType: "PutObject", responseStatusCode: 200 }, sum: { requests: 1 } }));
  const opsReport = buildR2UsageReport({ window, operationsRows: saturatedOps, storageRows: storage() });
  assert.equal(opsReport.reason, "analytics_row_limit_reached");
  const saturatedStorage = Array.from({ length: MAX_R2_ANALYTICS_ROWS }, (_, i) => ({ dimensions: { bucketName: "b" + i, datetime: "2026-12-01T00:00:00Z" }, max: { payloadSize: 1, metadataSize: 0, objectCount: 1, uploadCount: 0 } }));
  const storageReport = buildR2UsageReport({ window, operationsRows: operations(), storageRows: saturatedStorage });
  assert.equal(storageReport.reason, "analytics_row_limit_reached");
});

test("GraphQL request is read-only, redirect-safe and does not leak token into errors", async () => {
  let request;
  const report = await fetchR2Analytics({
    accountId: "account-id",
    apiToken: "secret-token",
    window,
    fetchImpl: async (url, init) => {
      request = { url, init };
      return { ok: true, async json() { return { errors: [{ message: "bad query" }] }; } };
    },
  });
  assert.equal(request.url, "https://api.cloudflare.com/client/v4/graphql");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.redirect, "error");
  assert.ok(request.init.signal instanceof AbortSignal, "GraphQL request is bounded by an abort signal");
  assert.equal(request.init.signal.aborted, false);
  assert.equal(request.init.headers.Authorization, "Bearer secret-token");
  assert.deepEqual(JSON.parse(request.init.body).variables, {
    accountTag: "account-id", start: window.start, end: window.end,
  });
  assert.equal(report.reason, "analytics_graphql_error");
  assert.doesNotMatch(JSON.stringify(report), /secret-token/);
});

test("CLI rejects arguments and missing credentials without network access", async () => {
  const unsupported = await runCli({ env: {}, argv: ["--date", "2026-12-01"], now: new Date("2026-12-03T12:00:00Z") });
  assert.equal(unsupported.reason, "unsupported_argument");
  const missing = await runCli({ env: {}, argv: [], now: new Date("2026-12-03T12:00:00Z"), fetchImpl: async () => { throw new Error("must not fetch"); } });
  assert.equal(missing.reason, "missing_account_id_or_api_token");
});


test("GraphQL analytics request times out and remains a sanitized NOT_VERIFIED result", async () => {
  // AbortSignal.timeout uses an unref'ed timer in Node. Keep the test process
  // alive while the synthetic fetch waits for the abort event.
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const report = await fetchR2Analytics({
      accountId: "account-id",
      apiToken: "secret-token",
      window,
      timeoutMs: 1,
      fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("synthetic timeout secret-token")), { once: true });
      }),
    });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.reason, "analytics_request_failed");
    assert.doesNotMatch(JSON.stringify(report), /secret-token|synthetic timeout/);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("GraphQL analytics timeout configuration is bounded", async () => {
  for (const timeoutMs of [0, -1, 60_001, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const report = await fetchR2Analytics({
      accountId: "account-id",
      apiToken: "secret-token",
      window,
      timeoutMs,
      fetchImpl: async () => { throw new Error("must not fetch"); },
    });
    assert.equal(report.reason, "invalid_timeout");
  }
});
