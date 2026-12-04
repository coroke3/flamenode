import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { MAX_ANALYTICS_RESPONSE_BYTES, MAX_ANALYTICS_RESPONSE_CHUNKS } from "./free-tier-analytics-response.mjs";
import {
  KV_ANALYTICS_QUERY,
  KV_FREE_TIER_LIMITS,
  MAX_KV_ANALYTICS_ROWS,
  KV_ANALYTICS_TIMEOUT_MS,
  buildKvUsageReport,
  fetchKvAnalytics as fetchKvAnalyticsWithClock,
  getPreviousUtcDate,
  runCli,
  validateCompletedUtcDate,
} from "./report-free-tier-kv-usage.mjs";
// Freeze the completed-day admission clock for historical fixtures.
const fetchKvAnalytics = options => fetchKvAnalyticsWithClock({ now: new Date("2026-12-03T00:10:00.000Z"), ...options });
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
    fetchImpl: async () => Response.json({ data: { viewer: {} } }),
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

test("GraphQL success with errors:null is read-only and never echoes the API token", async () => {
  let request;
  const report = await fetchKvAnalytics({
    accountId: "account-id",
    apiToken: "sensitive-token",
    date: DATE,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return Response.json({
        data: {
          viewer: {
            accounts: [{
              kvOperationsAdaptiveGroups: operations(),
              kvStorageAdaptiveGroups: storage(),
            }],
          },
        },
        errors: null,
      });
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
    fetchImpl: async () => Response.json({ errors: [{ message: "denied" }] }),
  });
  assert.equal(graphqlError.status, "NOT_VERIFIED");
  assert.equal(graphqlError.reason, "analytics_graphql_error");

  const missingRows = await fetchKvAnalytics({
    accountId: "account-id",
    apiToken: "token",
    date: DATE,
    fetchImpl: async () => Response.json({ data: { viewer: { accounts: [{ kvOperationsAdaptiveGroups: operations() }] } } }),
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


test("exact decimal count strings cannot round a noninteger into an accepted observation", () => {
  for (const value of ["1.0000000000000001", "100000.000000000000001",
    "9007199254740990.1", "0." + "0".repeat(330) + "1"]) {
    const operation = buildKvUsageReport({
      date: DATE, operationsRows: operations({ read: value }), storageRows: storage(),
    });
    assert.equal(operation.status, "NOT_VERIFIED");
    assert.equal(operation.reason, "malformed_operation_count");
    assert.equal(operation.analytics, null);
    for (const field of ["byteCount", "keyCount"]) {
      const malformed = buildKvUsageReport({
        date: DATE, operationsRows: operations(),
        storageRows: storage([{ namespaceId: "ns-a", byteCount: 1, keyCount: 1, [field]: value }]),
      });
      assert.equal(malformed.status, "NOT_VERIFIED");
      assert.equal(malformed.reason, "malformed_namespace_storage_value");
      assert.equal(malformed.analytics, null);
    }
  }
  for (const [value, expected] of [["0.000", 0], ["0001.00", 1],
    ["9007199254740991.0", Number.MAX_SAFE_INTEGER]]) {
    const report = buildKvUsageReport({
      date: DATE, operationsRows: operations({ read: value }),
      storageRows: storage([{ namespaceId: "ns-a", byteCount: value, keyCount: value }]),
    });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.analytics.operations.read.adaptiveEstimate, expected);
    assert.equal(report.analytics.storage.account.adaptiveMaxBytes, expected);
    assert.equal(report.analytics.storage.account.adaptiveMaxKeys, expected);
  }
});


test("KV direct report and fetch reject invalid calendar dates before counting or querying", async () => {
  for (const date of [null, undefined, 20261202, "", "2026-2-02", "2026-02-29", "2026-04-31",
    "2026-00-01", "2026-13-01", "2026-12-00", "2026-12-02T00:00:00Z", "2026-12-02 "]) {
    let calls = 0;
    const rows = storage().map(row => ({ ...row, dimensions: { ...row.dimensions, date } }));
    const local = buildKvUsageReport({ date, operationsRows: operations(), storageRows: rows });
    const remote = await fetchKvAnalytics({ date, accountId: "account-id", apiToken: "token",
      fetchImpl: async () => { calls++; throw Error("unexpected network"); } });
    for (const report of [local, remote]) {
      assert.equal(report.status, "NOT_VERIFIED");
      assert.equal(report.reason, "invalid_utc_date");
      assert.equal(report.analytics, null);
      assert.equal(report.date, null);
    }
    assert.equal(calls, 0);
  }
  for (const date of ["2024-02-29", "2025-02-28", "2026-04-30", DATE]) {
    const rows = storage().map(row => ({ ...row, dimensions: { ...row.dimensions, date } }));
    const report = buildKvUsageReport({ date, operationsRows: operations(), storageRows: rows });
    assert.equal(report.date, date);
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.analytics.storage.account.adaptiveMaxBytes, 350);
  }
});

test("KV CLI refuses ambiguous duplicate date selections before any GraphQL request", async () => {
  const now = new Date("2026-12-03T12:00:00.000Z");
  for (const a of [["--date", DATE], ["--date=" + DATE]]) {
    for (const b of [["--date", "2026-12-01"], ["--date=2026-12-01"], a]) {
      let calls = 0;
      const report = await runCli({ env: { CLOUDFLARE_ACCOUNT_ID: "account-id", CLOUDFLARE_API_TOKEN: "token" },
        argv: [...a, ...b], now, fetchImpl: async () => { calls++; throw Error("unexpected network"); } });
      assert.equal(report.status, "NOT_VERIFIED");
      assert.equal(report.reason, "duplicate_date_argument");
      assert.equal(report.analytics, null);
      assert.equal(calls, 0);
    }
  }
  for (const argv of [[], ["--date", DATE], ["--date=" + DATE]]) {
    let calls = 0;
    const report = await runCli({ env: { CLOUDFLARE_ACCOUNT_ID: "account-id", CLOUDFLARE_API_TOKEN: "token" },
      argv, now, fetchImpl: async (_url, init) => {
        calls++;
        assert.deepEqual(JSON.parse(init.body).variables, { accountTag: "account-id", start: DATE, end: DATE });
        return Response.json({ data: { viewer: { accounts: [{
          kvOperationsAdaptiveGroups: operations(), kvStorageAdaptiveGroups: storage(),
        }] } } });
      } });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.analytics.storage.account.adaptiveMaxBytes, 350);
    assert.equal(calls, 1);
  }
});


test("KV analytics requires direct complete HTTP 200 before accepting JSON observations", async () => {
  const payload = {data:{viewer:{accounts:[{
    kvOperationsAdaptiveGroups: operations(), kvStorageAdaptiveGroups: storage(),
  }]}}};
  const options = {accountId:"account-id", apiToken:"private-test-token", date: DATE};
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
      const report=await fetchKvAnalytics({...options, fetchImpl:async (_url, init)=>{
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
  const direct=await fetchKvAnalytics({...options,fetchImpl:async()=>Response.json(payload)});
  assert.equal(direct.status,"NOT_VERIFIED");
  assert.equal(direct.reason,"dashboard_billing_reconciliation_required");
  assert.ok(direct.analytics);
  assert.deepEqual([requests,parsed,cancelled],[cases.length*4,0,cases.length*4]);
});

test("KV analytics bounds decoded response bytes and fragments before JSON parsing", async () => {
  const payload = {data:{viewer:{accounts:[{
    kvOperationsAdaptiveGroups: operations(), kvStorageAdaptiveGroups: storage(),
  }]}}};
  const encoder = new TextEncoder();
  const text = JSON.stringify(payload);
  const bytes = encoder.encode(text);
  const max = MAX_ANALYTICS_RESPONSE_BYTES;
  const options = {accountId:"account-id",apiToken:"private-test-token",date:DATE};
  let requests=0,reads=0,cancels=0,releases=0,jsonCalls=0;
  const request = async (parts, cleanup="resolve", failAt=-1) => {
    const before=[requests,reads,cancels,releases,jsonCalls];
    let index=0;
    const report=await fetchKvAnalytics({...options,fetchImpl:async()=>{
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
  const native=await fetchKvAnalytics({...options,fetchImpl:async()=>new Response(text)});
  assert.ok(native.analytics);
});


test("KV account storage distinguishes a single-namespace warning from a sum of asynchronous namespace maxima", () => {
  const limit = KV_FREE_TIER_LIMITS.storageBytesPerAccount;
  const scenarios = [
    { counts:[0,0], basis:"SUM_OF_REPORTED_NAMESPACE_MAX_ESTIMATES_AT_OR_BELOW_ACCOUNT_LIMIT", warning:false },
    { counts:[limit-1,0], basis:"SUM_OF_REPORTED_NAMESPACE_MAX_ESTIMATES_AT_OR_BELOW_ACCOUNT_LIMIT", warning:false },
    { counts:[limit-1,1], basis:"SUM_OF_REPORTED_NAMESPACE_MAX_ESTIMATES_AT_OR_BELOW_ACCOUNT_LIMIT", warning:false },
    { counts:[limit,0], basis:"SUM_OF_REPORTED_NAMESPACE_MAX_ESTIMATES_AT_OR_BELOW_ACCOUNT_LIMIT", warning:false },
    { counts:[limit-1,2], basis:"SUM_OF_REPORTED_NAMESPACE_MAX_ESTIMATES_EXCEEDS_ACCOUNT_LIMIT", warning:true },
    { counts:[600_000_000,600_000_000], basis:"SUM_OF_REPORTED_NAMESPACE_MAX_ESTIMATES_EXCEEDS_ACCOUNT_LIMIT", warning:true },
    { counts:[limit+1,0], basis:"SINGLE_REPORTED_NAMESPACE_MAX_ESTIMATE_EXCEEDS_ACCOUNT_LIMIT", warning:true },
    { counts:[1,Number.MAX_SAFE_INTEGER-1], basis:"SINGLE_REPORTED_NAMESPACE_MAX_ESTIMATE_EXCEEDS_ACCOUNT_LIMIT", warning:true },
  ];
  for (const { counts, basis, warning } of scenarios) {
    const rows = counts.map((byteCount, i) => ({namespaceId:"ns-"+i,byteCount,keyCount:i===0?5:2}));
    for (const input of [rows, [...rows].reverse()]) {
      const report = buildKvUsageReport({date:DATE,operationsRows:operations(),storageRows:storage(input)});
      const account = report.analytics.storage.account;
      assert.equal(report.status,"NOT_VERIFIED");
      assert.equal(account.accountPeakStatus,"NOT_VERIFIED");
      assert.equal(account.comparisonBasis,"SUM_OF_REPORTED_NAMESPACE_DAILY_MAX_ESTIMATES_NOT_SIMULTANEOUS_ACCOUNT_PEAK");
      assert.equal(account.warningBasis,basis);
      assert.equal(account.adaptiveMaxBytes,counts[0]+counts[1]);
      assert.equal(account.sumReportedNamespaceMaxBytes,account.adaptiveMaxBytes);
      assert.equal(account.largestReportedNamespaceMaxBytes,Math.max(...counts));
      assert.equal(account.adaptiveMaxKeys,7);
      assert.equal(account.sumReportedNamespaceMaxKeys,7);
      assert.equal(account.largestReportedNamespaceMaxKeys,5);
      assert.equal(account.observedStatus,warning?"POTENTIAL_OVER_LIMIT":"OBSERVED_AT_OR_BELOW_LIMIT");
      assert.equal(report.observedStatus,warning?"POTENTIAL_OVER_LIMIT":"OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS");
      assert.match(account.reason,/not a measured account peak/);
      assert.equal(report.analytics.storage.namespaces.filter(x=>x.observedStatus==="POTENTIAL_OVER_LIMIT").length,counts.filter(x=>x>limit).length);
    }
  }
  for (const field of ["byteCount","keyCount"]) {
    const rows=[{namespaceId:"ns-a",byteCount:1,keyCount:1},{namespaceId:"ns-b",byteCount:1,keyCount:1}];
    rows[0][field]=Number.MAX_SAFE_INTEGER;
    const result=buildKvUsageReport({date:DATE,operationsRows:operations(),storageRows:storage(rows)});
    assert.equal(result.status,"NOT_VERIFIED");
    assert.equal(result.reason,"storage_aggregate_overflow");
    assert.equal(result.analytics,null);
  }
});


test("KV raw GraphQL numeric tokens cannot round fractional counts into valid integers", async () => {
  const payload={data:{viewer:{accounts:[{kvOperationsAdaptiveGroups:operations({read:0}),kvStorageAdaptiveGroups:storage([{namespaceId:"a",byteCount:0,keyCount:0}])}]}}};
  const render=(field,token)=>{
    const data=JSON.stringify(payload);
    const pattern=new RegExp('"'+field+'":'+(field==="responseStatusCode"?"200":"0"));
    assert.match(data,pattern);
    return data.replace(pattern,'"'+field+'":'+token);
  };
  let calls=0;
  const read=raw=>fetchKvAnalytics({accountId:"account-id",apiToken:"secret-token",date: DATE,
    fetchImpl:async()=>{calls++;return new Response(raw,{status:200});}});
  for(const field of ["requests","byteCount","keyCount"]){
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
  assert.equal(calls,3*(8+10));
});

test("KV analytics bounds noncooperative request and body with one deadline", async t => {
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
        const pending = fetchKvAnalytics({
          accountId:"account-id",apiToken:"sensitive-token",date: DATE,timeoutMs:15,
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
    const pending=fetchKvAnalytics({
      accountId:"account-id",apiToken:"sensitive-token",date: DATE,timeoutMs:15,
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

test("KV analytics rejects duplicate JSON members before accepting usage evidence", async () => {
  const account={kvOperationsAdaptiveGroups:operations(),kvStorageAdaptiveGroups:storage()};
  const raw=JSON.stringify({data:{viewer:{accounts:[account]}},errors:null});
  const cases=[
    raw.replace('"errors":null','"errors":[{"message":"secret-token"}],"errors":null'),
    raw.replace('"data":','"data":null,"data":'),
    raw.replace('"accounts":','"accounts":[],"accounts":'),
    raw.replace('"kvOperationsAdaptiveGroups":','"kvOperationsAdaptiveGroups":[],"kvOperationsAdaptiveGroups":'),
    raw.replace('"kvStorageAdaptiveGroups":','"kvStorageAdaptiveGroups":[],"kvStorageAdaptiveGroups":'),
    raw.replace('"requests":','"requests":999999999,"requests":'),
    raw.replace('"requests":','"re\\u0071uests":999999999,"requests":'),
    raw.replace('"byteCount":','"byteCount":999999999999,"byteCount":'),
    raw.replace('"dimensions":','"dimensions":null,"dimensions":'),
    raw.replace('"sum":','"sum":null,"sum":'),
    raw.replace('"max":','"max":null,"max":'),
    raw.replace('"errors":null','"errors":null,"extra":{"__proto__":1,"__proto__":2}'),
    raw.replace('"errors":null','"errors":null,"extra":[{"a":1,"\\u0061" \t\r\n :2}]'),
  ];
  let requests=0;
  const read=body=>fetchKvAnalytics({
    accountId:"account-id",apiToken:"secret-token",date: DATE,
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
    assert.equal(report.analytics.operations.read.adaptiveEstimate,120);
  }
  assert.equal(requests,cases.length+2);
});

test("KV analytics receipts identify exact local query inputs without credentials", async () => {
  const options={accountId:" account-id ",apiToken:" secret-token ",date:DATE};
  const account={kvOperationsAdaptiveGroups:operations(),kvStorageAdaptiveGroups:storage()};
  const payload={data:{viewer:{accounts:[account]}},errors:null};
  const hash=s=>createHash("sha256").update(s,"utf8").digest("hex");
  let calls=0;
  const collect=async (overrides={},mode="ok")=>{
    const config={...options,...overrides};
    const report=await fetchKvAnalytics({...config,fetchImpl:async(_url,init)=>{
      calls++;
      const dispatched=JSON.parse(init.body);
      assert.equal(dispatched.variables.accountTag,config.accountId.trim());
      assert.equal(dispatched.query,KV_ANALYTICS_QUERY);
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
      querySha256:hash(KV_ANALYTICS_QUERY),
      start:DATE,end:DATE,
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
  for(const invalid of [{accountId:" "},{apiToken:" "},{timeoutMs:0},{date:"2026-02-30"}]){
    const report=await fetchKvAnalytics({...options,...invalid,fetchImpl:async()=>{calls++;throw Error("must not fetch");}});
    assert.equal(report.status,"NOT_VERIFIED");
    assert.equal(report.requestScope,undefined);
  }
  const local=buildKvUsageReport({date:DATE,operationsRows:operations(),storageRows:storage()});
  assert.equal(local.requestScope,undefined,"pure aggregation does not assert a query was dispatched");
  assert.equal(calls,7);
});

test("KV incomplete report retains only independently valid positive warnings", () => {
  const overOps=operations({read:100001,write:1000,delete:1001,list:1});
  const atOps=operations({read:100000,write:1000,delete:1000,list:1000});
  const overStorage=storage([{namespaceId:"ns-large",byteCount:1000000001,keyCount:1}]);
  const composite=storage([{namespaceId:"ns-a",byteCount:600000000,keyCount:1},
    {namespaceId:"ns-b",byteCount:400000001,keyCount:1}]);
  const countStorage=storage(Array.from({length:1001},(_,i)=>({namespaceId:"ns-"+i,byteCount:0,keyCount:0})));
  const atStorage=storage([{namespaceId:"ns-at",byteCount:1000000000,keyCount:1}]);
  const badStorage=[
    [undefined,"missing_storage_dataset"],[[],"missing_storage_dataset"],
    [storage([{namespaceId:"",byteCount:1,keyCount:0}]),"malformed_namespace_storage_row"],
    [storage([{namespaceId:" ",byteCount:1,keyCount:0}]),"malformed_namespace_storage_row"],
    [storage([{namespaceId:" ns-a ",byteCount:1,keyCount:0}]),"malformed_namespace_storage_row"],
    [storage([{namespaceId:"n".repeat(33),byteCount:1,keyCount:0}]),"malformed_namespace_storage_row"],
    [storage([{namespaceId:"ns-a",byteCount:-1,keyCount:0}]),"malformed_namespace_storage_value"],
    [[...storage(),storage()[0]],"duplicate_namespace_storage_row"],
    [storage([{namespaceId:"ns-a",byteCount:Number.MAX_SAFE_INTEGER,keyCount:0},
      {namespaceId:"ns-b",byteCount:1,keyCount:0}]),"storage_aggregate_overflow"],
    [Array(MAX_KV_ANALYTICS_ROWS).fill(storage()[0]),"analytics_row_limit_reached"],
  ];
  const badOps=[
    [null,"missing_operations_dataset"],[[],"missing_operations_dataset"],
    [operations().slice(0,3),"missing_action_rows"],
    [operations({read:"1.1"}),"malformed_operation_count"],
    [[...operations(),operations()[0]],"duplicate_operation_group"],
    [[...operations(),{dimensions:{actionType:"unknown"},sum:{requests:1}}],"unknown_action_type"],
    [Array(MAX_KV_ANALYTICS_ROWS).fill(operations()[0]),"analytics_row_limit_reached"],
  ];
  const report=(operationsRows,storageRows)=>buildKvUsageReport({date:DATE,operationsRows,storageRows});
  const fail=(r,reason)=>{
    assert.equal(r.status,"NOT_VERIFIED");assert.equal(r.analytics,null);
    assert.equal(r.reason,reason);assert.equal(r.observedStatus,undefined);
  };
  for(const [bad,reason] of badStorage){
    const r=report(overOps,bad);fail(r,reason);
    assert.deepEqual(r.partialWarning,{
      dataset:"operations",status:"NOT_VERIFIED",observedStatus:"POTENTIAL_OVER_LIMIT",
      operations:{
        read:{adaptiveEstimate:100001,documentedDailyLimit:100000,comparisonBasis:"adaptive_estimate",observedStatus:"POTENTIAL_OVER_LIMIT"},
        delete:{adaptiveEstimate:1001,documentedDailyLimit:1000,comparisonBasis:"adaptive_estimate",observedStatus:"POTENTIAL_OVER_LIMIT"},
      }
    });
    const at=report(atOps,bad);fail(at,reason);assert.equal(at.partialWarning,undefined);
  }
  for(const [bad,reason] of badOps){
    for(const [rows,sum,largest,basis] of [
      [overStorage,1000000001,1000000001,"SINGLE_REPORTED_NAMESPACE_MAX_ESTIMATE_EXCEEDS_ACCOUNT_LIMIT"],
      [composite,1000000001,600000000,"SUM_OF_REPORTED_NAMESPACE_MAX_ESTIMATES_EXCEEDS_ACCOUNT_LIMIT"],
    ]){
      const r=report(bad,rows);fail(r,reason);
      assert.deepEqual(r.partialWarning,{
        dataset:"storage",status:"NOT_VERIFIED",observedStatus:"POTENTIAL_OVER_LIMIT",
        account:{sumReportedNamespaceMaxBytes:sum,largestReportedNamespaceMaxBytes:largest,
          documentedLimitBytes:1000000000,
          comparisonBasis:"SUM_OF_REPORTED_NAMESPACE_DAILY_MAX_ESTIMATES_NOT_SIMULTANEOUS_ACCOUNT_PEAK",
          warningBasis:basis,accountPeakStatus:"NOT_VERIFIED"}
      });
    }
    const count=report(bad,countStorage);fail(count,reason);
    assert.deepEqual(count.partialWarning,{dataset:"storage",status:"NOT_VERIFIED",observedStatus:"POTENTIAL_OVER_LIMIT",
      namespacesPerAccount:{observedMinimumCount:1001,limit:1000,status:"POTENTIAL_OVER_LIMIT"}});
    const at=report(bad,atStorage);fail(at,reason);assert.equal(at.partialWarning,undefined);
  }
  // Both invalid: keep legacy error precedence and never salvage invalid groups.
  for(const [op,opReason] of badOps)for(const [st,stReason] of badStorage){
    const reason=opReason==="missing_operations_dataset"?opReason:
      stReason==="missing_storage_dataset"?stReason:
      opReason==="analytics_row_limit_reached"?opReason:
      stReason==="analytics_row_limit_reached"?stReason:opReason;
    const r=report(op,st);fail(r,reason);assert.equal(r.partialWarning,undefined);
    if(reason==="analytics_row_limit_reached"){
      assert.equal(r.details.dataset,opReason==="analytics_row_limit_reached"?"operations":"storage");
    }
  }
  const both=report(overOps,overStorage);
  assert.equal(both.status,"NOT_VERIFIED");assert.equal(both.observedStatus,"POTENTIAL_OVER_LIMIT");
  assert.equal(both.partialWarning,undefined);assert.ok(both.analytics);
  const invalidDate=buildKvUsageReport({date:"2026-02-30",operationsRows:overOps,storageRows:null});
  assert.equal(invalidDate.reason,"invalid_utc_date");assert.equal(invalidDate.partialWarning,undefined);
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

test("direct KV fetch rejects stale days and invalid clocks without network", async () => {
  let calls = 0;
  for (const [date, now, reason] of [
    ["2026-11-01", new Date("2026-12-03T00:10:00.000Z"), "outside_analytics_retention"],
    ["2026-12-04", new Date("2026-12-03T00:10:00.000Z"), "utc_day_not_completed"],
    [DATE, new Date("invalid"), "invalid_clock"],
  ]) {
    const report = await fetchKvAnalyticsWithClock({ accountId: "fixture", apiToken: "fixture", date, now,
      fetchImpl: async () => { calls++; throw Error("must not query"); } });
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.reason, reason);
    assert.equal(report.analytics, null);
    assert.equal(report.requestScope, undefined);
  }
  assert.equal(calls, 0);
});
