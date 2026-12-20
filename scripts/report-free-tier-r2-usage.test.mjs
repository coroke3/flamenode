import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { MAX_ANALYTICS_RESPONSE_BYTES, MAX_ANALYTICS_RESPONSE_CHUNKS, readBoundedAnalyticsJson } from "./free-tier-analytics-response.mjs";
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

test("storage aggregates bucket/day composite estimates and does not claim storage-class acceptance", () => {
  const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: storage() });
  const storageReport = report.analytics.storage;
  assert.equal(storageReport.observedBuckets, 2);
  assert.equal(storageReport.bucketAllowance.status, "NOT_VERIFIED");
  assert.equal(storageReport.bucketAllowance.includedPerAccount, 100_000);
  assert.equal(storageReport.observedDays, 2);
  assert.equal(storageReport.maxObservedDailyBytes, 3_510_000_000);
  assert.equal(storageReport.compositeEstimatedGbMonth, Number((6_520_000_000 / 30 / 1_000_000_000).toFixed(6)));
  assert.equal(storageReport.comparisonStatus, "NOT_VERIFIED");
  assert.equal(storageReport.billingPeriodDays, 30);
  assert.match(storageReport.reason, /Storage-class attribution is not verified/);
});

test("storage computes the daily composite from same-datetime bucket maxima", () => {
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
  assert.equal(report.analytics.storage.compositeEstimatedGbMonth,
    Number((3_261_000_000 / 30 / 1_000_000_000).toFixed(6)));
  assert.equal(report.status, "NOT_VERIFIED");
});


test("R2 storage separates composite maxima from individual component warnings", () => {
  const limit=300_000_000_000;
  const warning="POTENTIAL_OVER_LIMIT_REQUIRES_STORAGE_CLASS_RECONCILIATION";
  for(const [rows,composite,component,basis] of [
    [[["bucket-a",window.start,limit/2+1,limit/2,1,0]],limit+1,limit/2+1,"COMPOSITE_DAILY_ESTIMATES_ONLY_EXCEED_LIMIT"],
    [[["bucket-a",window.start,limit/2+1,0,1,0],["bucket-b",window.start,limit/2,0,1,0]],limit+1,limit/2+1,"COMPOSITE_DAILY_ESTIMATES_ONLY_EXCEED_LIMIT"],
    [[["bucket-a",window.start,limit+1,0,1,0]],limit+1,limit+1,"LARGEST_REPORTED_COMPONENT_DAILY_ESTIMATES_EXCEED_LIMIT"],
    [[["bucket-a",window.start,limit/2,limit/2,1,0]],limit,limit/2,"COMPOSITE_DAILY_ESTIMATES_AT_OR_BELOW_LIMIT"],
    [[["bucket-a",window.start,limit/2+1,0,1,0],["bucket-a","2026-12-01T12:00:00Z",1,limit/2,1,0],["bucket-a","2026-12-02T00:00:00Z",0,limit/2,1,0]],limit+1,limit+1,"LARGEST_REPORTED_COMPONENT_DAILY_ESTIMATES_EXCEED_LIMIT"],
  ]){
    const report=buildR2UsageReport({window,operationsRows:operations(),storageRows:storage(rows)});
    const result=report.analytics.storage;
    assert.equal(report.status,"NOT_VERIFIED");
    assert.equal(result.accountPeakStatus,"NOT_VERIFIED");
    assert.equal(result.comparisonStatus,"NOT_VERIFIED");
    assert.equal(result.observedByteDays,composite);
    assert.equal(result.largestReportedComponentByteDays,component);
    assert.equal(result.warningBasis,basis);
    assert.equal(result.comparisonBasis,"COMPOSITE_OF_REPORTED_GROUP_MAXIMA_NOT_SIMULTANEOUS_PEAK");
    assert.equal(result.observedStatus,composite>limit?warning:"NOT_VERIFIED_STORAGE_CLASS_ATTRIBUTION");
    assert.equal(report.observedStatus,result.observedStatus);
    assert.equal(result.compositeEstimatedGbMonth,Number(BigInt(composite)/30_000n)/1_000_000);
    assert.equal(Object.hasOwn(result,"lowerBoundGbMonth"),false);
    assert.match(result.reason,/not a lower bound/);
  }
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

test("storage rejects noncanonical R2 bucket names and preserves valid boundaries", () => {
  const invalidNames = [
    "", " ", "\tbucket-a", "bucket-a ", "Bucket-A", "bucket_name",
    "bucket.name", "-bucket-a", "bucket-a-", "ab", "a".repeat(64),
    "xx_bucket-a", "eu_bucket_name", "eu_ab", "fedramp-high_bucket-a-", "eu_bucket-a ",
  ];
  for (const bucketName of invalidNames) {
    const report = buildR2UsageReport({
      window,
      operationsRows: operations(),
      storageRows: storage([[bucketName, "2026-12-01T00:00:00Z", 1, 0, 1, 0]]),
    });
    assert.equal(report.status, "NOT_VERIFIED", JSON.stringify(bucketName));
    assert.equal(report.reason, "malformed_storage_dimension", JSON.stringify(bucketName));
    assert.equal(report.analytics, null, JSON.stringify(bucketName));
  }

  for (const bucketName of ["abc", "a".repeat(63), "bucket-a", "bucket--a"]) {
    const report = buildR2UsageReport({
      window,
      operationsRows: operations(),
      storageRows: storage([[bucketName, "2026-12-01T00:00:00Z", 1, 0, 1, 0]]),
    });
    assert.ok(report.analytics, JSON.stringify(bucketName));
    assert.equal(report.analytics.storage.observedBuckets, 1, JSON.stringify(bucketName));
  }
});

test("storage accepts jurisdiction-prefixed R2 Analytics bucket dimensions", () => {
  const bucketNames = [
    "default_bucket-a",
    "eu_bucket-a",
    "us_bucket-a",
    "fedramp_bucket-a",
    "fedramp-high_bucket-a",
    "eu_" + "a".repeat(63),
  ];
  const report = buildR2UsageReport({
    window,
    operationsRows: operations(),
    storageRows: storage(bucketNames.map(bucketName => [
      bucketName, "2026-12-01T00:00:00Z", 1, 0, 1, 0,
    ])),
  });
  assert.ok(report.analytics);
  assert.equal(report.analytics.storage.observedBuckets, bucketNames.length);
  assert.deepEqual(report.analytics.storage.daily[0].observedBucketNames, [...bucketNames].sort());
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

test("storage composite estimate above 10 GB-month remains NOT_VERIFIED without storage-class attribution", () => {
  const large = storage([
    ["bucket-a", "2026-12-01T00:00:00Z", 400_000_000_000, 0, 1, 0],
    ["bucket-a", "2026-12-02T00:00:00Z", 400_000_000_000, 0, 1, 0],
  ]);
  const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: large });
  assert.ok(report.analytics.storage.compositeEstimatedGbMonth > 10);
  assert.equal(report.observedStatus, "POTENTIAL_OVER_LIMIT_REQUIRES_STORAGE_CLASS_RECONCILIATION");
  assert.equal(report.analytics.storage.observedStatus, report.observedStatus);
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
      return Response.json({ errors: [{ message: "bad query" }] });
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


test("storage never combines samples or crosses window boundaries by truncating sub-millisecond instants", () => {
  const combined = storage([
    ["bucket-a", "2026-12-01T00:00:00.0001Z", 400, 0, 1, 0],
    ["bucket-b", "2026-12-01T00:00:00.0002Z", 500, 0, 1, 0],
  ]);
  for (const rows of [
    combined,
    ...["2026-12-03T12:00:00.0001Z", "2026-12-01T00:00:00.1234Z",
      "2026-12-01T09:00:00.999999+09:00"].map(datetime =>
        storage([["bucket-a", datetime, 400, 0, 1, 0]])),
  ]) {
    const report = buildR2UsageReport({ window, operationsRows: operations(), storageRows: rows });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.reason, "malformed_storage_dimension");
    assert.equal(report.analytics, null);
  }
  const exact = buildR2UsageReport({
    window, operationsRows: operations(),
    storageRows: storage([
      ["bucket-a", "2026-12-01T00:00:00.123000Z", 400, 0, 1, 0],
      ["bucket-b", "2026-12-01T09:00:00.123+09:00", 500, 0, 1, 0],
    ]),
  });
  assert.equal(exact.status, "NOT_VERIFIED");
  assert.equal(exact.analytics.storage.daily[0].bytes, 900);
  assert.equal(exact.analytics.storage.daily[0].bucketCount, 2);
  const atEnd = buildR2UsageReport({
    window, operationsRows: operations(),
    storageRows: storage([["bucket-a", "2026-12-03T12:00:00.0000Z", 1, 0, 1, 0]]),
  });
  assert.equal(atEnd.status, "NOT_VERIFIED");
  assert.equal(atEnd.analytics.storage.daily[0].bytes, 1);
});


test("R2 storage rejects out-of-range clocks before UTC day aggregation", () => {
  for (const datetime of [
    "2026-12-01T24:00:00Z", "2026-12-01T24:00:00.0000Z",
    "2026-12-01T24:00:00+09:00", "2026-12-01T24:00:00-05:00",
    "2026-11-30T24:00:00Z", "2026-12-01T25:00:00Z",
    "2026-12-01T23:60:00Z", "2026-12-01T23:59:60Z",
    "2026-12-01T24:00:00.001Z",
  ]) {
    const report = buildR2UsageReport({
      window, operationsRows: operations(),
      storageRows: storage([["bucket-a", datetime, 400, 0, 1, 0]]),
    });
    assert.equal(report.status, "NOT_VERIFIED", datetime);
    assert.equal(report.reason, "malformed_storage_dimension", datetime);
    assert.equal(report.analytics, null, datetime);
  }
  for (const [datetime, day, instant] of [
    ["2026-12-01T00:00:00Z", "2026-12-01", "2026-12-01T00:00:00.000Z"],
    ["2026-11-30T19:00:00-05:00", "2026-12-01", "2026-12-01T00:00:00.000Z"],
    ["2026-12-01T23:59:59.999Z", "2026-12-01", "2026-12-01T23:59:59.999Z"],
    ["2026-12-02T00:00:00.0000+09:00", "2026-12-01", "2026-12-01T15:00:00.000Z"],
    ["2026-12-01T23:59:59.123-05:00", "2026-12-02", "2026-12-02T04:59:59.123Z"],
  ]) {
    const report = buildR2UsageReport({
      window, operationsRows: operations(),
      storageRows: storage([["bucket-a", datetime, 400, 0, 1, 0]]),
    });
    assert.equal(report.status, "NOT_VERIFIED", datetime);
    assert.equal(report.analytics.storage.daily[0].date, day, datetime);
    assert.equal(report.analytics.storage.daily[0].firstObservedAt, instant, datetime);
    assert.equal(report.analytics.storage.daily[0].bytes, 400, datetime);
  }
});

test("R2 month-to-date evidence rejects mismatched periods before analytics or network", async () => {
  const faults = [
    null, [], {}, { ...window, month: "2026-11" }, { ...window, month: "not-a-month" },
    { ...window, start: "2026-11-01T00:00:00.000Z" },
    { ...window, start: "2026-12-01T00:00:00.001Z" },
    { ...window, start: "2026-12-01T09:00:00.000+09:00" },
    { ...window, end: "2027-01-01T00:00:00.000Z" },
    { ...window, end: "2026-12-03T12:00:00.0001Z" },
    { ...window, end: "2026-12-03T24:00:00.000Z" },
    { ...window, end: "2026-12-32T12:00:00.000Z" },
    { ...window, end: "2026-12-03" },
    { ...window, startDate: "2026-11-30" }, { ...window, endDate: "2026-12-04" },
    { ...window, daysInMonth: 30 }, { ...window, daysInMonth: "31" },
  ];
  for (const bad of faults) {
    let calls = 0;
    const local = buildR2UsageReport({ window: bad, operationsRows: operations(), storageRows: storage() });
    const remote = await fetchR2Analytics({ accountId: "account-id", apiToken: "token",
      window: bad, fetchImpl: async () => { calls++; throw Error("unexpected network"); } });
    for (const report of [local, remote]) {
      assert.equal(report.status, "NOT_VERIFIED");
      assert.equal(report.reason, "invalid_month_window");
      assert.equal(report.analytics, null);
      assert.equal(report.month, null);
    }
    assert.equal(calls, 0);
  }
  for (const instant of ["2024-02-29T23:59:59.999Z", "2025-02-01T00:00:00.000Z",
    "2026-04-30T12:34:56.789Z", "2026-12-03T12:00:00.000Z"]) {
    const valid = getCurrentUtcMonthWindow(new Date(instant));
    const report = buildR2UsageReport({ window: valid, operationsRows: operations(),
      storageRows: storage([["bucket", valid.start, 1, 0, 1, 0]]) });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.deepEqual(report.analytics.window, valid);
    assert.notEqual(report.analytics.window, valid);
  }
});

test("R2 network receipt retains the exact query window even if the caller changes its options", async () => {
  const supplied = { ...window };
  let variables;
  const report = await fetchR2Analytics({ accountId: "account-id", apiToken: "token", window: supplied,
    fetchImpl: async (_url, init) => {
      variables = JSON.parse(init.body).variables;
      Object.assign(supplied, { month: "2027-01", start: "2027-01-01T00:00:00.000Z",
        end: "2027-01-03T12:00:00.000Z", startDate: "2027-01-01", endDate: "2027-01-03" });
      return Response.json({ data: { viewer: { accounts: [{
        r2OperationsAdaptiveGroups: operations(), r2StorageAdaptiveGroups: storage(),
      }] } } });
    } });
  assert.deepEqual(variables, { accountTag: "account-id", start: window.start, end: window.end });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.month, window.month);
  assert.deepEqual(report.analytics.window, window);
  assert.notEqual(report.analytics.window, supplied);
});


test("R2 analytics requires direct complete HTTP 200 before accepting JSON observations", async () => {
  const payload = {data:{viewer:{accounts:[{
    r2OperationsAdaptiveGroups: operations(), r2StorageAdaptiveGroups: storage(),
  }]}}};
  const options = {accountId:"account-id", apiToken:"private-test-token", window};
  let requests=0, parsed=0, cancelled=0;
  const cases = [
    [{status:201}, "analytics_http_error"],
    [{status:202}, "analytics_http_error"],
    [{status:203}, "analytics_http_error"],
    [{status:206}, "analytics_http_error"],
    [{status:226}, "analytics_http_error"],
    [{status:undefined}, "analytics_http_error"],
    [{status:500,ok:false}, "analytics_http_error"],
    [{redirected:true}, "analytics_redirected_response"],
    [{redirected:undefined}, "analytics_incomplete_http_receipt"],
    [{redirected:"false"}, "analytics_incomplete_http_receipt"],
    [{headers:undefined}, "analytics_incomplete_http_receipt"],
    [{headers:{}}, "analytics_incomplete_http_receipt"],
    [{headers:{has:()=>undefined}}, "analytics_incomplete_http_receipt"],
    [{headers:{has:()=>0}}, "analytics_incomplete_http_receipt"],
    [{headers:{has(){throw Error("private-test-token");}}}, "analytics_incomplete_http_receipt"],
    [{headers:{has:name=>name==="content-range"}}, "analytics_partial_response"],
    [{status:302,ok:false}, "analytics_http_error"],
  ];
  for (const [patch, reason] of cases) {
    for (const cancelMode of ["resolve","reject","throw","pending"]) {
      const before=[requests,parsed,cancelled];
      const report=await fetchR2Analytics({...options, fetchImpl:async (_url, init)=>{
        requests++;
        assert.equal(init.redirect,"error");
        return {
          ok:true,status:200,redirected:false,headers:{has:()=>false},
          async json(){parsed++;return payload;},
          body:{cancel(){
            cancelled++;
            if(cancelMode==="throw")throw new Error("private-test-token");
            if(cancelMode==="reject")return Promise.reject(new Error("private-test-token"));
            if(cancelMode==="pending")return new Promise(()=>{});
            return Promise.resolve();
          }},
          ...patch,
        };
      }});
      assert.equal(report.status,"NOT_VERIFIED");
      assert.equal(report.reason,reason);
      assert.equal(report.analytics,null);
      assert.deepEqual([requests,parsed,cancelled],[before[0]+1,before[1],before[2]+1]);
      assert.doesNotMatch(JSON.stringify(report),/private-test-token/);
    }
  }
  const direct=await fetchR2Analytics({...options,fetchImpl:async()=>Response.json(payload)});
  assert.equal(direct.status,"NOT_VERIFIED");
  assert.equal(direct.reason,"owner_dashboard_billing_reconciliation_required");
  assert.ok(direct.analytics);
  assert.deepEqual([requests,parsed,cancelled],[cases.length*4,0,cases.length*4]);
});

test("R2 analytics bounds decoded response bytes and fragments before JSON parsing", async () => {
  const payload = {data:{viewer:{accounts:[{
    r2OperationsAdaptiveGroups: operations(), r2StorageAdaptiveGroups: storage(),
  }]}}};
  const encoder = new TextEncoder();
  const text = JSON.stringify(payload);
  const bytes = encoder.encode(text);
  const max = MAX_ANALYTICS_RESPONSE_BYTES;
  const options = {accountId:"account-id",apiToken:"private-test-token",window};
  let requests=0,reads=0,cancels=0,releases=0,jsonCalls=0;
  const request = async (parts, cleanup="resolve", failAt=-1) => {
    const before=[requests,reads,cancels,releases,jsonCalls];
    let index=0;
    const report=await fetchR2Analytics({...options,fetchImpl:async()=>{
      requests++;
      return {ok:true,status:200,redirected:false,headers:{has:()=>false},json(){jsonCalls++;return payload;},body:{
        getReader(){return {
          async read(){reads++;if(index===failAt)throw Error("private-test-token");
            return index<parts.length?{done:false,value:parts[index++]}:{done:true};},
          cancel(){cancels++;if(cleanup==="throw")throw Error("private-test-token");
            if(cleanup==="reject")return Promise.reject(Error("private-test-token"));
            if(cleanup==="pending")return new Promise(()=>{});
            return Promise.resolve();},
          releaseLock(){releases++;},
        };},
      }};
    }});
    assert.equal(report.status,"NOT_VERIFIED");
    assert.equal(requests,before[0]+1);
    assert.equal(releases,before[3]+1);
    assert.equal(jsonCalls,before[4]);
    assert.doesNotMatch(JSON.stringify(report),/private-test-token/);
    return {report,reads:reads-before[1],cancels:cancels-before[2]};
  };
  const padding=new Uint8Array(max-bytes.byteLength).fill(32);
  const exact=await request([bytes,padding]);
  assert.ok(exact.report.analytics);
  assert.equal(exact.cancels,0);
  assert.equal(exact.reads,3);
  for(const cleanup of ["resolve","reject","throw","pending"]){
    const excess=await request([bytes,padding,new Uint8Array([32])],cleanup);
    assert.equal(excess.report.reason,"analytics_response_too_large");
    assert.equal(excess.report.analytics,null);
    assert.equal(excess.reads,3);
    assert.equal(excess.cancels,1);
    const invalid=await request([new Uint8Array([0xff])],cleanup);
    assert.equal(invalid.report.reason,"analytics_response_not_json");
    assert.equal(invalid.report.analytics,null);
    assert.equal(invalid.cancels,1);
    const failed=await request([bytes],cleanup,1);
    assert.equal(failed.report.reason,"analytics_response_not_json");
    assert.equal(failed.report.analytics,null);
    assert.equal(failed.cancels,1);
  }
  const empty=new Uint8Array(0);
  const atCap=await request([bytes,...Array(MAX_ANALYTICS_RESPONSE_CHUNKS-1).fill(empty)]);
  assert.ok(atCap.report.analytics);
  assert.equal(atCap.cancels,0);
  const fragmented=await request([bytes,...Array(MAX_ANALYTICS_RESPONSE_CHUNKS).fill(empty)]);
  assert.equal(fragmented.report.reason,"analytics_response_fragment_limit");
  assert.equal(fragmented.report.analytics,null);
  assert.equal(fragmented.reads,MAX_ANALYTICS_RESPONSE_CHUNKS+1);
  assert.equal(fragmented.cancels,1);
  const native=await fetchR2Analytics({...options,fetchImpl:async()=>new Response(text)});
  assert.ok(native.analytics);
});


test("bounded analytics reader uses native typed-array byte receipts", async () => {
  const read = async (chunk) => {
    let reads = 0;
    let cancels = 0;
    let releases = 0;
    const result = await readBoundedAnalyticsJson({
      body: {
        getReader() {
          return {
            async read() {
              reads++;
              return reads === 1 ? { done: false, value: chunk } : { done: true };
            },
            cancel() { cancels++; },
            releaseLock() { releases++; },
          };
        },
      },
    });
    return { result, reads, cancels, releases };
  };

  // A valid JSON prefix plus trailing whitespace exceeds the byte cap. The
  // own getter lies about its size; the reader must use the intrinsic slot.
  const oversized = new Uint8Array(MAX_ANALYTICS_RESPONSE_BYTES + 1).fill(0x20);
  oversized[0] = 0x7b;
  oversized[1] = 0x7d;
  Object.defineProperty(oversized, "byteLength", { get: () => 0 });
  const rejected = await read(oversized);
  assert.deepEqual(rejected.result, { error: "analytics_response_too_large" });
  assert.equal(rejected.reads, 1);
  assert.equal(rejected.cancels, 1);
  assert.equal(rejected.releases, 1);

  // A throwing own getter must not invalidate an otherwise genuine byte view.
  const valid = new TextEncoder().encode('{"ok":true}');
  Object.defineProperty(valid, "byteLength", { get() { throw new Error("poisoned"); } });
  const accepted = await read(valid);
  assert.deepEqual(accepted.result, { payload: { ok: true } });
  assert.equal(accepted.reads, 2);
  assert.equal(accepted.cancels, 0);
  assert.equal(accepted.releases, 1);
});

test("R2 storage warns from exact byte-days, never from rounded GB-month or operation counts alone", async () => {
  const limit = 300_000_000_000;
  const warning = "POTENTIAL_OVER_LIMIT_REQUIRES_STORAGE_CLASS_RECONCILIATION";
  const unknown = "NOT_VERIFIED_STORAGE_CLASS_ATTRIBUTION";
  const faults = [-30_001,-30_000,-29_999,-15_000,-1,0,1,14_999,15_000,29_999,30_000,30_001,90_000,
    Number.MAX_SAFE_INTEGER-limit];
  for(const delta of faults) {
    const total=limit+delta;
    // Split bytes across two buckets on day 1 and a second day. Metadata
    // contributes too; lower observations within day 1 must not be added.
    const first=Math.floor(total/2);
    const rows=storage([
      ["bucket-a","2026-12-01T00:00:00Z",first-7,5,1,0],
      ["bucket-b","2026-12-01T00:00:00Z",1,0,1,0],
      ["bucket-a","2026-12-01T12:00:00Z",first-6,5,1,0],
      ["bucket-b","2026-12-01T12:00:00Z",1,0,1,0],
      ["bucket-a","2026-12-02T00:00:00Z",total-first-2,1,1,0],
      ["bucket-b","2026-12-02T00:00:00Z",1,0,1,0],
    ]);
    for(const [operationRows,opOver] of [
      [operations(),false],
      [operations([["PutObject",200,1_000_001]]),true],
      [operations([["GetObject",200,10_000_001]]),true],
    ]){
      const report=buildR2UsageReport({window,operationsRows:operationRows,storageRows:rows});
      assert.equal(report.status,"NOT_VERIFIED");
      assert.equal(report.observedStatus,opOver||delta>0?warning:unknown);
      assert.equal(report.analytics.storage.observedStatus,delta>0?warning:unknown);
      assert.equal(report.analytics.storage.comparisonStatus,"NOT_VERIFIED");
      assert.equal(report.analytics.storage.observedByteDays,total);
      assert.equal(report.analytics.storage.documentedStandardStorageLimitByteDays,limit);
      assert.equal(report.analytics.storage.compositeEstimatedGbMonth,Number(BigInt(total)/30_000n)/1_000_000);
      assert.deepEqual(report.analytics.storage.daily.map(row=>row.bytes),[first,total-first]);
      assert.equal(report.analytics.storage.observedDays,2);
    }
  }
  // An over-limit value which still displays as 10 is a warning, even
  // through the read-only HTTP/stream path. No extra analytics request.
  let calls=0;
  const rows=storage([["bucket-a",window.start,limit,1,1,0]]);
  const report=await fetchR2Analytics({accountId:"account-id",apiToken:"fixture-token",window,
    fetchImpl:async()=>{calls++;return Response.json({data:{viewer:{accounts:[{
      r2OperationsAdaptiveGroups:operations(),r2StorageAdaptiveGroups:rows,
    }]}}});}});
  assert.equal(calls,1);
  assert.equal(report.status,"NOT_VERIFIED");
  assert.equal(report.observedStatus,warning);
  assert.equal(report.analytics.storage.observedByteDays,limit+1);
  assert.equal(report.analytics.storage.compositeEstimatedGbMonth,10);
  assert.equal(report.analytics.storage.comparisonStatus,"NOT_VERIFIED");
  const overflow=buildR2UsageReport({window,operationsRows:operations(),storageRows:storage([
    ["bucket-a",window.start,Number.MAX_SAFE_INTEGER,0,1,0],
    ["bucket-a","2026-12-02T00:00:00Z",1,0,1,0],
  ])});
  assert.equal(overflow.status,"NOT_VERIFIED");
  assert.equal(overflow.reason,"storage_count_overflow");
  assert.equal(overflow.analytics,null);
});


test("R2 raw GraphQL numeric tokens cannot round fractional counts into valid integers", async () => {
  const payload={data:{viewer:{accounts:[{r2OperationsAdaptiveGroups:operations([["PutObject",200,0]]),r2StorageAdaptiveGroups:storage([["bucket-a",window.start,0,0,0,0]])}]}}};
  const render=(field,token)=>{
    const data=JSON.stringify(payload);
    const pattern=new RegExp('"'+field+'":'+(field==="responseStatusCode"?"200":"0"));
    assert.match(data,pattern);
    return data.replace(pattern,'"'+field+'":'+token);
  };
  let calls=0;
  const read=raw=>fetchR2Analytics({accountId:"account-id",apiToken:"secret-token",window,
    fetchImpl:async()=>{calls++;return new Response(raw,{status:200});}});
  for(const field of ["requests","payloadSize","metadataSize","objectCount","uploadCount","responseStatusCode"]){
    const tokens=field==="responseStatusCode"?["200.0000000000000000001","199.999999999999999999","2.000000000000000001e2"]:["1000000.00000000001","0.999999999999999999999","9007199254740991.1","1e-9999","-1e-9999","1.0000000000000000001e2","99999999999999999e-17","0.00000000000000000000000000000001e-99999999999999999999"];
    for(const token of tokens){
      const raw=render(field,token);
      assert.ok(Number.isSafeInteger(Number(token)),token+" must reproduce binary rounding");
      const result=await read(raw);
      assert.equal(result.reason,"analytics_numeric_precision_invalid",field+" "+token);
      assert.equal(result.status,"NOT_VERIFIED");
      assert.equal(result.analytics,null);
      assert.equal(JSON.stringify(result).includes("secret-token"),false);
    }
    const valid=field==="responseStatusCode"?["200","200.0","2e2","0.02e4","200000e-3"]:
      ["0","-0","0.0e-9999","1","1.000","1000e-3","0.001e3","1e3","1.234e3","9007199254740991.0"];
    // The largest safe count may overflow existing storage/operation
    // aggregates; precision validation itself must not reject it.
    for(const token of valid){
      const result=await read(render(field,token));
      assert.notEqual(result.reason,"analytics_numeric_precision_invalid",field+" "+token);
      assert.equal(result.status,"NOT_VERIFIED");
      if(token!=="9007199254740991.0")assert.ok(result.analytics,field+" "+token);
    }
  }
  assert.equal(calls,5*(8+10)+3+5);
});


test("long integral-looking numeric tokens are checked without expanding decimal exponents", async () => {
  const good = "1" + "0".repeat(65_536) + "e-65536";
  const bad = "1." + "0".repeat(65_536) + "1";
  for (const [token, expected] of [[good, true], [bad, false], ["1e-999999999999999999999", false]]) {
    const raw = '{"requests":' + token + '}';
    const result = await readBoundedAnalyticsJson(new Response(raw, {status:200}));
    if (expected) assert.deepEqual(result, {payload:{requests:1}});
    else assert.deepEqual(result, {error:"analytics_numeric_precision_invalid"});
  }
});

test("R2 analytics bounds noncooperative request and body with one deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    for (const phase of ["request", "body"]) {
      for (const rejectLate of [false, true]) {
        let enter, resolveLate, rejectLatePromise;
        let fetches=0, reads=0, cancels=0, releases=0, lateCancels=0, signal;
        const entered = new Promise(resolve => { enter=resolve; });
        const late = new Promise((resolve,reject) => { resolveLate=resolve; rejectLatePromise=reject; });
        const stall = () => { enter(); return late; };
        const response = {ok:true,status:200,redirected:false,headers:{has:()=>false},body:{
          getReader() { return {
            read(){ reads++; return stall(); },
            cancel(){ cancels++; return new Promise(()=>{}); },
            releaseLock(){ releases++; },
          }; },
        }};
        const pending = fetchR2Analytics({
          accountId:"account-id",apiToken:"sensitive-token",window,timeoutMs:15,
          fetchImpl:async (_url,init)=>{
            fetches++; signal=init.signal;
            return phase==="request"?stall():response;
          },
        });
        await entered;
        t.mock.timers.tick(14);
        assert.equal(signal.aborted,false);
        t.mock.timers.tick(1);
        const report=await pending;
        assert.equal(signal.aborted,true);
        assert.equal(report.status,"NOT_VERIFIED");
        assert.equal(report.analytics,null);
        assert.equal(report.reason,phase==="request"?"analytics_request_failed":"analytics_response_timeout");
        assert.equal(fetches,1);
        assert.equal(reads,phase==="body"?1:0);
        assert.equal(cancels,phase==="body"?1:0);
        assert.equal(releases,phase==="body"?1:0);
        assert.doesNotMatch(JSON.stringify(report),/sensitive-token|late provider failure/);
        if(rejectLate) rejectLatePromise(new Error("late provider failure sensitive-token"));
        else resolveLate(phase==="request"?{...response,body:{
          cancel(){lateCancels++;return new Promise(()=>{});},
          getReader(){throw new Error("late response must not be read");},
        }}:{done:false,value:new Uint8Array([123])});
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(lateCancels,phase==="request"&&!rejectLate?1:0);
        assert.equal(reads,phase==="body"?1:0);
        assert.equal(fetches,1);
      }
    }
    // The body does not receive a new 15ms budget after the headers arrive.
    let headers, entered, signal, cancels=0, releases=0;
    const headersPending=new Promise(resolve=>{headers=resolve;});
    const reading=new Promise(resolve=>{entered=resolve;});
    const pending=fetchR2Analytics({
      accountId:"account-id",apiToken:"sensitive-token",window,timeoutMs:15,
      fetchImpl:async (_url,init)=>{signal=init.signal;return headersPending;},
    });
    t.mock.timers.tick(10);
    headers({ok:true,status:200,redirected:false,headers:{has:()=>false},body:{getReader(){return {
      read(){entered();return new Promise(()=>{});},
      cancel(){cancels++;return Promise.resolve();},releaseLock(){releases++;},
    };}}});
    await reading;
    t.mock.timers.tick(4);
    assert.equal(signal.aborted,false);
    t.mock.timers.tick(1);
    const result=await pending;
    assert.equal(result.reason,"analytics_response_timeout");
    assert.equal(result.status,"NOT_VERIFIED");
    assert.equal(result.analytics,null);
    assert.deepEqual([cancels,releases],[1,1]);
  } finally {
    t.mock.timers.reset();
  }
});

test("R2 analytics rejects duplicate JSON members before accepting usage evidence", async () => {
  const account={r2OperationsAdaptiveGroups:operations(),r2StorageAdaptiveGroups:storage()};
  const raw=JSON.stringify({data:{viewer:{accounts:[account]}},errors:null});
  const cases=[
    raw.replace('"errors":null','"errors":[{"message":"secret-token"}],"errors":null'),
    raw.replace('"data":','"data":null,"data":'),
    raw.replace('"accounts":','"accounts":[],"accounts":'),
    raw.replace('"r2OperationsAdaptiveGroups":','"r2OperationsAdaptiveGroups":[],"r2OperationsAdaptiveGroups":'),
    raw.replace('"r2StorageAdaptiveGroups":','"r2StorageAdaptiveGroups":[],"r2StorageAdaptiveGroups":'),
    raw.replace('"requests":','"requests":999999999,"requests":'),
    raw.replace('"requests":','"re\\u0071uests":999999999,"requests":'),
    raw.replace('"payloadSize":','"payloadSize":999999999999,"payloadSize":'),
    raw.replace('"dimensions":','"dimensions":null,"dimensions":'),
    raw.replace('"sum":','"sum":null,"sum":'),
    raw.replace('"max":','"max":null,"max":'),
    raw.replace('"errors":null','"errors":null,"extra":{"__proto__":1,"__proto__":2}'),
    raw.replace('"errors":null','"errors":null,"extra":[{"a":1,"\\u0061" \t\r\n :2}]'),
  ];
  let requests=0;
  const read=body=>fetchR2Analytics({
    accountId:"account-id",apiToken:"secret-token",window,
    fetchImpl:async()=>{requests++;return new Response(body,{status:200});},
  });
  for(const body of cases){
    assert.notEqual(body,raw);
    JSON.parse(body); // All ambiguous fixtures are syntactically valid JSON.
    const report=await read(body);
    assert.equal(report.status,"NOT_VERIFIED");
    assert.equal(report.reason,"analytics_duplicate_json_member");
    assert.equal(report.analytics,null);
    assert.doesNotMatch(JSON.stringify(report),/secret-token/);
  }
  // Identical member names in siblings, strings containing key-like text,
  // escaped quotes/backslashes, and unique escaped member names are valid.
  const withStrings=JSON.stringify({
    data:{viewer:{accounts:[account]}},errors:null,
    extra:[{a:'"}] : { "requests": 7',b:"\\\"quoted"},
      {a:"{",b:"}"},["[","]",":","\\"]],
  }).replace('"a":','"\\u0061":');
  for(const body of [raw,withStrings]){
    const report=await read(body);
    assert.equal(report.status,"NOT_VERIFIED");
    assert.ok(report.analytics);
    assert.equal(report.analytics.operations.classA.observedEstimate,10);
  }
  assert.equal(requests,cases.length+2);
});

test("R2 analytics receipts identify exact local query inputs without credentials", async () => {
  const options={accountId:" account-id ",apiToken:" secret-token ",window};
  const account={r2OperationsAdaptiveGroups:operations(),r2StorageAdaptiveGroups:storage()};
  const payload={data:{viewer:{accounts:[account]}},errors:null};
  const hash=s=>createHash("sha256").update(s,"utf8").digest("hex");
  let calls=0;
  const collect=async (overrides={},mode="ok")=>{
    const config={...options,...overrides};
    const report=await fetchR2Analytics({...config,fetchImpl:async(_url,init)=>{
      calls++;
      const dispatched=JSON.parse(init.body);
      assert.equal(dispatched.variables.accountTag,config.accountId.trim());
      assert.equal(dispatched.query,R2_ANALYTICS_QUERY);
      assert.equal(init.headers.Authorization,"Bearer "+config.apiToken.trim());
      if(mode==="network")throw Error("secret-token");
      if(mode==="http")return new Response("unavailable",{status:503});
      if(mode==="graphql")return Response.json({errors:[{message:"secret-token"}]});
      if(mode==="malformed")return Response.json({data:{viewer:{accounts:[]}}});
      return Response.json(payload);
    }});
    assert.equal(report.status,"NOT_VERIFIED");
    assert.deepEqual(report.requestScope,{
      basis:"LOCAL_GRAPHQL_REQUEST_NOT_PROVIDER_ATTESTATION",
      accountTagSha256:hash(config.accountId.trim()),
      querySha256:hash(R2_ANALYTICS_QUERY),
      start:window.start,end:window.end,
    });
    assert.match(report.requestScope.accountTagSha256,/^[0-9a-f]{64}$/);
    assert.match(report.requestScope.querySha256,/^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(report),/secret-token|account-id|other-account/);
    return report;
  };
  const first=await collect();
  assert.ok(first.analytics);
  const same=await collect({accountId:"account-id",apiToken:"changed-token"});
  assert.deepEqual(same.requestScope,first.requestScope);
  const different=await collect({accountId:"other-account"});
  assert.notEqual(different.requestScope.accountTagSha256,first.requestScope.accountTagSha256);
  assert.equal(different.requestScope.querySha256,first.requestScope.querySha256);
  for(const [mode,reason] of [["network","analytics_request_failed"],["http","analytics_http_error"],
      ["graphql","analytics_graphql_error"],["malformed","account_analytics_data_missing_or_ambiguous"]]){
    const report=await collect({},mode);
    assert.equal(report.reason,reason);
    assert.equal(report.analytics,null);
  }
  for(const invalid of [{accountId:" "},{apiToken:" "},{timeoutMs:0},{window:{...window,month:"2026-11"}}]){
    const report=await fetchR2Analytics({...options,...invalid,fetchImpl:async()=>{calls++;throw Error("must not fetch");}});
    assert.equal(report.status,"NOT_VERIFIED");
    assert.equal(report.requestScope,undefined);
  }
  const local=buildR2UsageReport({window,operationsRows:operations(),storageRows:storage()});
  assert.equal(local.requestScope,undefined,"pure aggregation does not assert a query was dispatched");
  assert.equal(calls,7);
});

test("R2 operation receipts retain action/status attribution for billing reconciliation", () => {
  const original = [
    ["PutObject", 200, 10], ["PutObject", 401, 4],
    ["CopyObject", 200, 4], ["CopyObject", 401, 10],
    ["GetObject", 403, 3], ["DeleteObject", 403, 2],
    ["GetObject", 500, 5], ["DeleteObject", 401, 1],
    ["HeadObject", 200, 0],
  ];
  const alternate = original.map(row => row.slice());
  alternate[0][2] = 4; alternate[1][2] = 10;
  alternate[2][2] = 10; alternate[3][2] = 4;
  const report = rows => buildR2UsageReport({ window, operationsRows: operations(rows), storageRows: storage() });
  const first = report(original);
  const second = report(alternate);
  const a = first.analytics.operations;
  const b = second.analytics.operations;
  assert.equal(first.status, "NOT_VERIFIED");
  assert.equal(second.status, "NOT_VERIFIED");
  assert.deepEqual(a.byAction, b.byAction);
  for (const key of ["classA", "classB", "free", "authFailuresNotBillable", "forbiddenStatusConservativelyCounted"]) {
    assert.deepEqual(a[key], b[key]);
  }
  assert.notDeepEqual(a.byActionStatus, b.byActionStatus);
  assert.deepEqual(a.byActionStatus, report([...original].reverse()).analytics.operations.byActionStatus);
  for (const [rows, observed] of [[original, a], [alternate, b]]) {
    assert.equal(observed.byActionStatus.length, rows.length);
    const totals = { classA: 0, classB: 0, free: 0, authFailuresNotBillable: 0 };
    const byAction = {};
    let forbidden = 0;
    for (const group of observed.byActionStatus) {
      const [action, status, count] = rows.find(row => row[0] === group.actionType && row[1] === group.responseStatusCode);
      const category = ["PutObject", "CopyObject"].includes(action) ? "classA" : action === "DeleteObject" ? "free" : "classB";
      assert.deepEqual(group, { actionType: action, responseStatusCode: status, observedEstimate: count,
        operationClass: category, countedAs: status === 401 ? "authFailuresNotBillable" : category });
      totals[group.countedAs] += count;
      byAction[action] = (byAction[action] ?? 0) + count;
      if (status === 403) forbidden += count;
    }
    for (const key of ["classA", "classB", "free"]) assert.equal(totals[key], observed[key].observedEstimate);
    assert.equal(totals.authFailuresNotBillable, observed.authFailuresNotBillable);
    assert.equal(forbidden, observed.forbiddenStatusConservativelyCounted);
    assert.deepEqual(byAction, observed.byAction);
  }
  const duplicate = report(original.concat([original[0]]));
  assert.equal(duplicate.status, "NOT_VERIFIED");
  assert.equal(duplicate.reason, "duplicate_operation_group");
  assert.equal(duplicate.analytics, null);
});

test("R2 storage coverage preserves missing completed dates and changing observed bucket identities", () => {
  const usageWindow = getCurrentUtcMonthWindow(new Date("2026-12-05T12:00:00.000Z"));
  const receipts = [
    ["bucket-a","2026-12-01T00:00:00Z",100,0,1,0],
    ["bucket-b","2026-12-01T00:00:00Z",200,0,2,0],
    ["bucket-a","2026-12-01T12:00:00Z",150,0,1,0],
    ["bucket-b","2026-12-01T12:00:00Z",250,0,2,0],
    ["bucket-a","2026-12-03T00:00:00Z",100,0,1,0],
    ["bucket-c","2026-12-03T00:00:00Z",200,0,2,0],
    ["bucket-a","2026-12-04T00:00:00Z",100,0,1,0],
    ["bucket-c","2026-12-04T00:00:00Z",200,0,2,0],
  ];
  const build = (rows, win = usageWindow) => buildR2UsageReport({
    window: win, operationsRows: operations(), storageRows: storage(rows),
  });
  const report = build(receipts);
  const observed = report.analytics.storage;
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(observed.observedByteDays,1000);
  assert.equal(observed.observedDays,3);
  assert.equal(observed.observedBuckets,3);
  assert.deepEqual(observed.daily.map(row => ({
    date: row.date, names: row.observedBucketNames, timestamps: row.observedTimestampGroups,
    first: row.firstObservedAt, last: row.lastObservedAt, samples: row.sampleCount,
  })), [
    {date:"2026-12-01",names:["bucket-a","bucket-b"],timestamps:2,
      first:"2026-12-01T00:00:00.000Z",last:"2026-12-01T12:00:00.000Z",samples:4},
    {date:"2026-12-03",names:["bucket-a","bucket-c"],timestamps:1,
      first:"2026-12-03T00:00:00.000Z",last:"2026-12-03T00:00:00.000Z",samples:2},
    {date:"2026-12-04",names:["bucket-a","bucket-c"],timestamps:1,
      first:"2026-12-04T00:00:00.000Z",last:"2026-12-04T00:00:00.000Z",samples:2},
  ]);
  const {reason, ...coverage} = observed.coverage;
  assert.deepEqual(coverage, {
    status:"NOT_VERIFIED",
    expectedCompletedUtcDates:["2026-12-01","2026-12-02","2026-12-03","2026-12-04"],
    missingCompletedUtcDates:["2026-12-02"],
    endDate:"2026-12-05",endDateObserved:false,
    bucketSetChanges:[{previousObservedDate:"2026-12-01",observedDate:"2026-12-03",
      newlyObserved:["bucket-c"],noLongerObserved:["bucket-b"]}],
  });
  assert.match(reason,/not proof of complete observations/);
  assert.deepEqual(build([...receipts].reverse()).analytics.storage, observed);
  // Same numerical totals and sample counts, different coverage identities.
  const alternate = receipts.map(row => row.map((v,i) => i===0&&v==="bucket-c"?"bucket-d":v));
  const other = build(alternate).analytics.storage;
  assert.equal(other.observedByteDays, observed.observedByteDays);
  assert.equal(other.observedBuckets, observed.observedBuckets);
  assert.notDeepEqual(other.coverage, observed.coverage);
  assert.deepEqual(other.coverage.bucketSetChanges[0].newlyObserved,["bucket-d"]);
  const withEnd = build(receipts.concat([
    ["bucket-a","2026-12-05T12:00:00.000Z",0,0,0,0],
    ["bucket-c","2026-12-05T12:00:00.000Z",0,0,0,0],
  ])).analytics.storage;
  assert.equal(withEnd.coverage.endDateObserved,true);
  assert.deepEqual(withEnd.coverage.missingCompletedUtcDates,["2026-12-02"]);
  assert.equal(withEnd.observedByteDays,observed.observedByteDays);
  assert.equal(withEnd.coverage.status,"NOT_VERIFIED");
  const monthStart=getCurrentUtcMonthWindow(new Date("2026-12-01T00:00:00.000Z"));
  const first=build([["bucket-a",monthStart.start,0,0,0,0]],monthStart).analytics.storage;
  assert.deepEqual(first.coverage.expectedCompletedUtcDates,[]);
  assert.deepEqual(first.coverage.missingCompletedUtcDates,[]);
  assert.equal(first.coverage.endDateObserved,true);
  assert.equal(first.coverage.status,"NOT_VERIFIED");
  const leap=getCurrentUtcMonthWindow(new Date("2024-02-29T23:59:59.999Z"));
  const feb=build([["bucket-a","2024-02-29T23:59:59.999Z",1,0,1,0]],leap).analytics.storage;
  assert.equal(feb.coverage.expectedCompletedUtcDates.length,28);
  assert.equal(feb.coverage.expectedCompletedUtcDates.at(-1),"2024-02-28");
  assert.deepEqual(feb.coverage.missingCompletedUtcDates,feb.coverage.expectedCompletedUtcDates);
  assert.equal(feb.coverage.endDateObserved,true);
  const incoherent=build(receipts.slice(0,3));
  assert.equal(incoherent.reason,"incomplete_storage_timestamp_coverage");
  assert.equal(incoherent.analytics,null);
  // Same-day alternate spelling of a timestamp is still one sample group.
  const offsets=build([
    ["bucket-a","2026-12-01T09:00:00+09:00",1,0,1,0],
    ["bucket-b","2026-12-01T00:00:00Z",1,0,1,0],
  ]).analytics.storage.daily[0];
  assert.equal(offsets.observedTimestampGroups,1);
  assert.equal(offsets.firstObservedAt,offsets.lastObservedAt);
});

test("R2 preserves an independently validated potential over-limit warning when the other dataset fails", () => {
  const build = (operationsRows, storageRows) => buildR2UsageReport({ window, operationsRows, storageRows });
  const potential = "POTENTIAL_OVER_LIMIT_REQUIRES_STORAGE_CLASS_RECONCILIATION";
  const overOps = operations([["PutObject", 200, 1_000_001], ["GetObject", 200, 10_000_001]]);
  const opWarning = {
    dataset: "operations", status: "NOT_VERIFIED", observedStatus: potential,
    classA: { observedEstimate: 1_000_001, monthlyLimit: 1_000_000 },
    classB: { observedEstimate: 10_000_001, monthlyLimit: 10_000_000 },
  };
  const overStorage = storage([["bucket-a", "2026-12-01T00:00:00Z", 300_000_000_001, 0, 1, 0]]);
  const compositeStorage = storage([["bucket-a", "2026-12-01T00:00:00Z", 200_000_000_000, 110_000_000_000, 1, 0]]);
  const storageWarning = {
    dataset: "storage", status: "NOT_VERIFIED", observedStatus: potential,
    observedByteDays: 300_000_000_001, largestReportedComponentByteDays: 300_000_000_001,
    documentedStandardStorageLimitByteDays: 300_000_000_000,
    warningBasis: "LARGEST_REPORTED_COMPONENT_DAILY_ESTIMATES_EXCEED_LIMIT",
  };
  const assertPartial = (report, reason, warning) => {
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.analytics, null);
    assert.equal(report.reason, reason);
    assert.equal(report.observedStatus, undefined);
    assert.deepEqual(report.partialWarning, warning);
  };
  for (const [badStorage, reason] of [
    [[], "missing_storage_dataset"],
    [null, "missing_storage_dataset"],
    [storage([["bucket-a", "2026-12-01T00:00:00Z", -1, 0, 1, 0]]), "malformed_storage_value"],
    [overStorage.concat(overStorage), "duplicate_bucket_timestamp_storage_row"],
    [Array(MAX_R2_ANALYTICS_ROWS).fill(overStorage[0]), "analytics_row_limit_reached"],
  ]) {
    assertPartial(build(overOps, badStorage), reason, opWarning);
    assertPartial(build(operations(), badStorage), reason, undefined);
  }
  for (const [badOps, reason] of [
    [[], "missing_operations_dataset"],
    [null, "missing_operations_dataset"],
    [operations([["NewOperation", 200, 1_000_001]]), "unknown_operation_type"],
    [overOps.concat(overOps), "duplicate_operation_group"],
    [Array(MAX_R2_ANALYTICS_ROWS).fill(overOps[0]), "analytics_row_limit_reached"],
  ]) {
    assertPartial(build(badOps, overStorage), reason, storageWarning);
    assertPartial(build(badOps, storage()), reason, undefined);
    assertPartial(build(badOps, compositeStorage), reason, {
      ...storageWarning, observedByteDays: 310_000_000_000,
      largestReportedComponentByteDays: 200_000_000_000,
      warningBasis: "COMPOSITE_DAILY_ESTIMATES_ONLY_EXCEED_LIMIT",
    });
  }
  assertPartial(build([], []), "missing_operations_dataset", undefined);
  assertPartial(build(operations([["PutObject", 200, 1_000_000], ["GetObject", 200, 10_000_000]]), []),
    "missing_storage_dataset", undefined);
  assertPartial(build([], storage([["bucket-a", "2026-12-01T00:00:00Z", 300_000_000_000, 0, 1, 0]])),
    "missing_operations_dataset", undefined);
  assertPartial(build(overOps.concat(overOps), overStorage.concat(overStorage)), "duplicate_operation_group", undefined);
  const full = build(overOps, overStorage);
  assert.equal(full.status, "NOT_VERIFIED");
  assert.equal(full.observedStatus, potential);
  assert.equal(full.partialWarning, undefined);
  assert.equal(full.analytics.operations.classA.observedEstimate, 1_000_001);
  assert.equal(full.analytics.storage.observedByteDays, 300_000_000_001);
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


test("analytics response rejects malformed default-reader receipts after a valid JSON prefix", async () => {
  const prefix = new TextEncoder().encode('{"requests":1}');
  const malformed = [null, undefined, [], {}, {done:1}, {done:"true"}, {done:"false"},
    {done:true,value:null}, {done:true,value:Uint8Array.of(123)},
    {done:false,value:undefined}, Object.assign([], {done:true})];
  for (const eof of [...malformed, {done:true}, {done:true,value:undefined}]) {
    for (const cleanup of ["resolve", "reject", "throw", "pending"]) {
      let reads=0, cancels=0, releases=0;
      const response={body:{getReader(){return {
        async read(){return ++reads===1?{done:false,value:prefix}:eof;},
        cancel(){cancels++;if(cleanup==="throw")throw Error("synthetic");
          if(cleanup==="reject")return Promise.reject(Error("synthetic"));
          if(cleanup==="pending")return new Promise(()=>{});
          return Promise.resolve();},
        releaseLock(){releases++;},
      };}}};
      const result=await readBoundedAnalyticsJson(response);
      const valid=!malformed.includes(eof);
      assert.deepEqual(result,valid?{payload:{requests:1}}:{error:"analytics_response_not_json"});
      assert.deepEqual([reads,cancels,releases],[2,valid?0:1,1]);
    }
  }
});
