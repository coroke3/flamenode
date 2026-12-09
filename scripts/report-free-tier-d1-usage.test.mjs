import assert from "node:assert/strict";
import test from "node:test";
import {
  D1_ANALYTICS_QUERY,
  D1_ANALYTICS_TIMEOUT_MS,
  D1_FREE_TIER_LIMITS,
  MAX_D1_ANALYTICS_ROWS,
  buildD1UsageReport,
  fetchD1Analytics,
  runCli,
} from "./report-free-tier-d1-usage.mjs";
import { getPreviousUtcDate, validateCompletedUtcDate } from "./report-free-tier-kv-usage.mjs";

const DATE = "2026-12-03";
const NOW = new Date("2026-12-04T01:00:00.000Z");
const DB_A = "00000000-0000-4000-8000-000000000001";
const DB_B = "00000000-0000-4000-8000-000000000002";

const analyticsRows = (items = [
  [DB_A, DATE, 100, 20],
  [DB_B, DATE, 200, 10],
]) => items.map(([databaseId, date, rowsRead, rowsWritten]) => ({
  dimensions: { databaseId, date },
  sum: { rowsRead, rowsWritten },
}));
const storageRows = (items = [
  [DB_A, DATE, 1_000_000],
  [DB_B, DATE, 2_000_000],
]) => items.map(([databaseId, date, databaseSizeBytes]) => ({
  dimensions: { databaseId, date },
  max: { databaseSizeBytes },
}));

test("query covers account-wide D1 rows and storage with bounded daily datasets", () => {
  assert.match(D1_ANALYTICS_QUERY, /\$accountTag: string!, \$start: Date, \$end: Date/);
  assert.match(D1_ANALYTICS_QUERY, /d1AnalyticsAdaptiveGroups/);
  assert.match(D1_ANALYTICS_QUERY, /d1StorageAdaptiveGroups/);
  assert.match(D1_ANALYTICS_QUERY, /sum \{ rowsRead rowsWritten \}/);
  assert.match(D1_ANALYTICS_QUERY, /max \{ databaseSizeBytes \}/);
  assert.match(D1_ANALYTICS_QUERY, /date_geq: \$start, date_leq: \$end/);
  assert.equal((D1_ANALYTICS_QUERY.match(/limit: 10000/g) || []).length, 2);
  assert.equal(MAX_D1_ANALYTICS_ROWS, 10_000);
  assert.equal(D1_ANALYTICS_TIMEOUT_MS, 15_000);
  assert.equal(D1_FREE_TIER_LIMITS.rowsReadPerDay, 5_000_000);
  assert.equal(D1_FREE_TIER_LIMITS.rowsWrittenPerDay, 100_000);
  assert.equal(D1_FREE_TIER_LIMITS.storageBytesPerAccount, 5_000_000_000);
  assert.equal(D1_FREE_TIER_LIMITS.maxDatabaseSizeBytes, 500_000_000);
  assert.equal(D1_FREE_TIER_LIMITS.databasesPerAccount, 10);
});

test("aggregates rows read, rows written and per-database storage peaks without PASS", () => {
  const report = buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows(),
    storageRows: storageRows(),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "dashboard_billing_reconciliation_required");
  assert.equal(report.analytics.rowsRead.observedEstimate, 300);
  assert.equal(report.analytics.rowsWritten.observedEstimate, 30);
  assert.equal(report.analytics.storage.observedSumOfDatabaseDailyPeaksBytes, 3_000_000);
  assert.equal(report.analytics.databases.observedStorageDatabaseCount, 2);
  assert.equal(report.analytics.databases.observedLowerBoundDatabaseCount, 2);
  assert.equal(report.analytics.databases.observedStatus, "NOT_VERIFIED");
  assert.equal(report.analytics.databases.coverageStatus, "MATCHED");
  assert.deepEqual(report.analytics.databases.byDatabase.map(row => row.databaseId), [DB_A, DB_B]);
  assert.equal(report.analytics.unverified.exactSimultaneousStoragePeak, "NOT_VERIFIED");
});

test("potential daily row or storage overages are warnings, never PASS", () => {
  const report = buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows([
      [DB_A, DATE, 5_000_001, 100_001],
    ]),
    storageRows: storageRows([
      [DB_A, DATE, 5_000_000_001],
    ]),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.rowsRead.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.rowsWritten.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.storage.observedStatus, "POTENTIAL_OVER_LIMIT");
});

test("the 500 MB per-database cap is enforced independently of the 5 GB account cap", () => {
  const atLimit = buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows([[DB_A, DATE, 1, 0]]),
    storageRows: storageRows([[DB_A, DATE, 500_000_000]]),
  });
  assert.equal(atLimit.status, "NOT_VERIFIED");
  assert.equal(atLimit.analytics.storage.accountObservedStatus, "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS");
  assert.equal(atLimit.analytics.storage.perDatabaseObservedStatus, "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS");
  assert.equal(atLimit.analytics.storage.observedStatus, "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS");

  const overLimit = buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows([[DB_A, DATE, 1, 0]]),
    storageRows: storageRows([[DB_A, DATE, 500_000_001]]),
  });
  assert.equal(overLimit.status, "NOT_VERIFIED");
  assert.equal(overLimit.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(overLimit.analytics.storage.accountObservedStatus, "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS");
  assert.equal(overLimit.analytics.storage.perDatabaseObservedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(overLimit.analytics.storage.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(overLimit.analytics.storage.maxDatabaseSizeBytes, 500_000_000);
});

test("database count uses the union of analytics and storage IDs as a lower bound", () => {
  const ids = Array.from({ length: 11 }, (_, index) =>
    `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  );
  const report = buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows(ids.map(id => [id, DATE, 1, 0])),
    storageRows: storageRows([[ids[0], DATE, 1]]),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.analytics.databases.analyticsDatabaseCount, 11);
  assert.equal(report.analytics.databases.storageDatabaseCount, 1);
  assert.equal(report.analytics.databases.observedLowerBoundDatabaseCount, 11);
  assert.equal(report.analytics.databases.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.observedStatus, "POTENTIAL_OVER_LIMIT");
});

test("missing datasets, invalid dates, row caps and malformed database dimensions fail closed", () => {
  assert.equal(buildD1UsageReport({ date: DATE, analyticsRows: [], storageRows: storageRows() }).reason, "missing_d1_analytics_dataset");
  assert.equal(buildD1UsageReport({ date: DATE, analyticsRows: analyticsRows(), storageRows: [] }).reason, "missing_d1_storage_dataset");
  assert.equal(buildD1UsageReport({ date: "2026-02-30", analyticsRows: analyticsRows(), storageRows: storageRows() }).reason, "invalid_utc_date");

  const analyticsCap = Array.from({ length: MAX_D1_ANALYTICS_ROWS }, () => ({
    dimensions: { databaseId: DB_A, date: DATE }, sum: { rowsRead: 1, rowsWritten: 0 },
  }));
  assert.equal(buildD1UsageReport({ date: DATE, analyticsRows: analyticsCap, storageRows: storageRows() }).reason, "analytics_row_limit_reached");

  const storageCap = Array.from({ length: MAX_D1_ANALYTICS_ROWS }, () => ({
    dimensions: { databaseId: DB_A, date: DATE }, max: { databaseSizeBytes: 1 },
  }));
  assert.equal(buildD1UsageReport({ date: DATE, analyticsRows: analyticsRows(), storageRows: storageCap }).reason, "storage_row_limit_reached");

  assert.equal(buildD1UsageReport({
    date: DATE, analyticsRows: analyticsRows([["not-a-uuid", DATE, 1, 0]]), storageRows: storageRows(),
  }).reason, "malformed_analytics_database_id");
  assert.equal(buildD1UsageReport({
    date: DATE, analyticsRows: analyticsRows([[DB_A, "2026-12-02", 1, 0]]), storageRows: storageRows(),
  }).reason, "analytics_date_mismatch");
});

test("duplicate groups and malformed row metrics fail closed", () => {
  assert.equal(buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows([[DB_A, DATE, 1, 0], [DB_A, DATE, 2, 0]]),
    storageRows: storageRows(),
  }).reason, "duplicate_analytics_database_group");

  assert.equal(buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows([[DB_A, DATE, 1.5, 0]]),
    storageRows: storageRows(),
  }).reason, "malformed_rows_read");

  assert.equal(buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows([[DB_A, DATE, 1, -1]]),
    storageRows: storageRows(),
  }).reason, "malformed_rows_written");

  assert.equal(buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows(),
    storageRows: storageRows([[DB_A, DATE, 1.5]]),
  }).reason, "malformed_database_size");

  assert.equal(buildD1UsageReport({
    date: DATE,
    analyticsRows: analyticsRows([[DB_A, DATE, Number.MAX_SAFE_INTEGER, 0], [DB_B, DATE, 1, 0]]),
    storageRows: storageRows(),
  }).reason, "row_count_aggregate_overflow");
});

test("D1 daily group identity is canonical and partial positive warnings survive independent dataset failure", () => {
  const lower = "abcdef01-2345-4000-8000-abcdef012345";
  const upper = lower.toUpperCase();
  const report = (a, s) => buildD1UsageReport({ date: DATE, analyticsRows: a, storageRows: s });
  const exact = report(analyticsRows([[lower, DATE, 100, 10]]), storageRows([[lower, DATE, 20]]));
  for (const a of [lower, upper]) for (const s of [lower, upper]) {
    assert.deepEqual(report(analyticsRows([[a, DATE, 100, 10]]), storageRows([[s, DATE, 20]])), exact);
  }
  for (const [a, b] of [[lower, upper], [upper, lower]]) {
    assert.equal(report(analyticsRows([[a, DATE, 1, 0], [b, DATE, 2, 0]]), storageRows()).reason, "duplicate_analytics_database_group");
    assert.equal(report(analyticsRows(), storageRows([[a, DATE, 1], [b, DATE, 2]])).reason, "duplicate_storage_database_group");
  }
  for (const date of [DATE + "junk", DATE + "T00:00:00Z", DATE + " ", DATE + "\\n", " " + DATE, null, 20261203]) {
    assert.equal(report(analyticsRows([[DB_A, date, 1, 0]]), storageRows()).reason, "analytics_date_mismatch");
    assert.equal(report(analyticsRows(), storageRows([[DB_A, date, 1]])).reason, "storage_date_mismatch");
  }

  const ids = Array.from({ length: 11 }, (_, i) => "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"));
  const highAnalytics = analyticsRows(ids.map((id, i) => [id, DATE, i === 0 ? 5_000_001 : 0, i === 0 ? 100_001 : 0]));
  const highStorage = storageRows(ids.map((id, i) => [id, DATE, i < 2 ? 2_500_000_001 : 0]));
  const badAnalytics = [undefined, [], analyticsRows([[DB_A, DATE, -1, 0]]),
    analyticsRows([[DB_A, DATE, 1, 0], [DB_A, DATE, 1, 0]]),
    analyticsRows([[DB_A, DATE, Number.MAX_SAFE_INTEGER, 0], [DB_B, DATE, 1, 0]]),
    Array(MAX_D1_ANALYTICS_ROWS).fill(analyticsRows()[0])];
  const badStorage = [undefined, [], storageRows([[DB_A, DATE, -1]]),
    storageRows([[DB_A, DATE, 1], [DB_A, DATE, 1]]),
    storageRows([[DB_A, DATE, Number.MAX_SAFE_INTEGER], [DB_B, DATE, 1]]),
    Array(MAX_D1_ANALYTICS_ROWS).fill(storageRows()[0])];
  for (const s of badStorage) {
    const r = report(highAnalytics, s);
    assert.equal(r.status, "NOT_VERIFIED");
    assert.equal(r.analytics, null);
    assert.deepEqual(r.partialWarning, {
      dataset: "d1AnalyticsAdaptiveGroups", status: "NOT_VERIFIED", observedStatus: "POTENTIAL_OVER_LIMIT",
      rowsRead: { observedEstimate: 5_000_001, dailyLimit: 5_000_000 },
      rowsWritten: { observedEstimate: 100_001, dailyLimit: 100_000 },
      databases: { observedLowerBoundDatabaseCount: 11, includedPerAccount: 10 },
    });
    assert.equal(report(analyticsRows([[DB_A, DATE, 5_000_000, 100_000]]), s).partialWarning, undefined);
  }
  const singleDatabaseOver = storageRows([[DB_A, DATE, 500_000_001]]);
  for (const a of badAnalytics) {
    const perDatabaseOnly = report(a, singleDatabaseOver);
    assert.equal(perDatabaseOnly.status, "NOT_VERIFIED");
    assert.equal(perDatabaseOnly.partialWarning?.observedStatus, "POTENTIAL_OVER_LIMIT");
    assert.equal(perDatabaseOnly.partialWarning?.storage?.accountObservedStatus, "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS");
    assert.equal(perDatabaseOnly.partialWarning?.storage?.perDatabaseObservedStatus, "POTENTIAL_OVER_LIMIT");
    const r = report(a, highStorage);
    assert.equal(r.status, "NOT_VERIFIED");
    assert.equal(r.analytics, null);
    assert.deepEqual(r.partialWarning, {
      dataset: "d1StorageAdaptiveGroups", status: "NOT_VERIFIED", observedStatus: "POTENTIAL_OVER_LIMIT",
      storage: { observedSumOfDatabaseDailyPeaksBytes: 5_000_000_002, largestObservedDatabaseDailyPeakBytes: 2_500_000_001,
        totalLimitBytes: 5_000_000_000, maxDatabaseSizeBytes: 500_000_000,
        accountObservedStatus: "POTENTIAL_OVER_LIMIT", perDatabaseObservedStatus: "POTENTIAL_OVER_LIMIT",
        interpretation: "SUM_OF_PER_DATABASE_DAILY_MAXIMA_NOT_SIMULTANEOUS_ACCOUNT_SNAPSHOT" },
      databases: { observedLowerBoundDatabaseCount: 11, includedPerAccount: 10 },
    });
    const accountAtLimitDatabaseOver = report(a, storageRows([[DB_A, DATE, 5_000_000_000]]));
    assert.equal(accountAtLimitDatabaseOver.status, "NOT_VERIFIED");
    assert.equal(accountAtLimitDatabaseOver.partialWarning?.observedStatus, "POTENTIAL_OVER_LIMIT");
    assert.equal(accountAtLimitDatabaseOver.partialWarning?.storage?.accountObservedStatus, "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS");
    assert.equal(accountAtLimitDatabaseOver.partialWarning?.storage?.perDatabaseObservedStatus, "POTENTIAL_OVER_LIMIT");
  }
  for (const a of badAnalytics) for (const s of badStorage) {
    const r = report(a, s);
    assert.equal(r.status, "NOT_VERIFIED");
    assert.equal(r.analytics, null);
    assert.equal(r.partialWarning, undefined);
  }
  const full = report(highAnalytics, highStorage);
  assert.equal(full.status, "NOT_VERIFIED");
  assert.equal(full.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(full.partialWarning, undefined);
});

test("GraphQL request is read-only, redirect-safe, date-bounded and does not leak the token", async () => {
  let request;
  const report = await fetchD1Analytics({
    accountId: "account-id",
    apiToken: "secret-token",
    date: DATE,
    now: NOW,
    fetchImpl: async (url, init) => {
      request = { url, init };
      return Response.json({ data: { viewer: { accounts: [{
            d1AnalyticsAdaptiveGroups: analyticsRows(),
            d1StorageAdaptiveGroups: storageRows(),
          }] } }, errors: null });
    },
  });
  assert.equal(request.url, "https://api.cloudflare.com/client/v4/graphql");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.redirect, "error");
  assert.equal(request.init.headers.Authorization, "Bearer secret-token");
  assert.deepEqual(JSON.parse(request.init.body).variables, {
    accountTag: "account-id", start: DATE, end: DATE,
  });
  assert.ok(request.init.signal instanceof AbortSignal);
  assert.equal(report.status, "NOT_VERIFIED");
  assert.doesNotMatch(JSON.stringify(report), /secret-token/);
});

test("D1 analytics only admits direct complete HTTP 200 receipts", async () => {
  const payload = { data: { viewer: { accounts: [{
    d1AnalyticsAdaptiveGroups: analyticsRows(), d1StorageAdaptiveGroups: storageRows(),
  }] } }, errors: null };
  const cases = [
    ...[201, 202, 203, 206, 226].map(status => [{status}, "analytics_http_error"]),
    [{redirected: true}, "analytics_incomplete_http_receipt"],
    [{redirected: undefined}, "analytics_incomplete_http_receipt"],
    [{headers: undefined}, "analytics_incomplete_http_receipt"],
    [{headers: {has: () => true}}, "analytics_incomplete_http_receipt"],
    [{headers: {has: () => {throw Error("private header detail");}}}, "analytics_incomplete_http_receipt"],
    [{headers: {has: () => null}}, "analytics_incomplete_http_receipt"],
  ];
  for (const [patch, reason] of cases) {
    for (const cleanup of ["resolve", "reject", "throw", "pending"]) {
      let reads = 0, cancels = 0, requests = 0;
      const report = await fetchD1Analytics({
        accountId: "account-id", apiToken: "private-token", date: DATE, now: NOW,
        fetchImpl: async () => {
          requests++;
          return {
            ok: true, status: 200, redirected: false, headers: {has: () => false},
            body: {cancel() {
              cancels++;
              if (cleanup === "throw") throw Error("private cleanup");
              if (cleanup === "reject") return Promise.reject(Error("private cleanup"));
              if (cleanup === "pending") return new Promise(() => {});
              return Promise.resolve();
            }},
            async json() { reads++; return payload; },
            ...patch,
          };
        },
      });
      assert.equal(report.status, "NOT_VERIFIED");
      assert.equal(report.reason, reason);
      assert.equal(report.analytics, null);
      assert.equal(report.partialWarning, undefined);
      assert.equal(reads, 0);
      assert.equal(cancels, 1);
      assert.equal(requests, 1);
      assert.doesNotMatch(JSON.stringify(report), /private-token|private cleanup|private header detail/);
    }
  }
  let reads = 0, cancels = 0, requests = 0;
  const report = await fetchD1Analytics({
    accountId: "account-id", apiToken: "token", date: DATE, now: NOW,
    fetchImpl: async () => {
      requests++;
      return {ok: true, status: 200, redirected: false, headers: {has: name => {
        assert.equal(name, "content-range"); return false;
      }}, body: {getReader() { reads++; return Response.json(payload).body.getReader(); },
        cancel() { cancels++; }}};
    },
  });
  assert.equal(report.reason, "dashboard_billing_reconciliation_required");
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.analytics.rowsRead.observedEstimate, 300);
  assert.equal(reads, 1);
  assert.equal(cancels, 0);
  assert.equal(requests, 1);
});

test("GraphQL errors, missing account data and HTTP failures remain NOT_VERIFIED", async () => {
  const graphqlError = await fetchD1Analytics({
    accountId: "account-id", apiToken: "token", date: DATE, now: NOW,
    fetchImpl: async () => Response.json({ errors: [{ message: "denied" }] }),
  });
  assert.equal(graphqlError.reason, "analytics_graphql_error");

  const missing = await fetchD1Analytics({
    accountId: "account-id", apiToken: "token", date: DATE, now: NOW,
    fetchImpl: async () => Response.json({ data: { viewer: { accounts: [{}] } } }),
  });
  assert.equal(missing.reason, "missing_d1_analytics_dataset");

  const http = await fetchD1Analytics({
    accountId: "account-id", apiToken: "token", date: DATE, now: NOW,
    fetchImpl: async () => ({ ok: false, status: 403 }),
  });
  assert.equal(http.reason, "analytics_http_error");
  assert.equal(http.details.httpStatus, 403);
});

test("completed UTC date validation rejects today, future, invalid and expired dates", () => {
  assert.equal(getPreviousUtcDate(NOW), DATE);
  assert.deepEqual(validateCompletedUtcDate(DATE, NOW), { valid: true });
  assert.deepEqual(validateCompletedUtcDate("2026-12-04", NOW), {
    valid: false, reason: "utc_day_not_completed",
  });
  assert.deepEqual(validateCompletedUtcDate("2026-12-05", NOW), {
    valid: false, reason: "utc_day_not_completed",
  });
  assert.deepEqual(validateCompletedUtcDate("2026-02-30", NOW), {
    valid: false, reason: "invalid_utc_date",
  });
  assert.deepEqual(validateCompletedUtcDate("2026-10-01", NOW), {
    valid: false, reason: "outside_analytics_retention",
  });
});

test("CLI defaults to previous UTC day and does not fetch without credentials", async () => {
  let called = false;
  const report = await runCli({
    env: {},
    argv: [],
    now: NOW,
    fetchImpl: async () => { called = true; throw new Error("must not fetch"); },
  });
  assert.equal(called, false);
  assert.equal(report.date, DATE);
  assert.equal(report.reason, "missing_account_id_or_api_token");
});

test("invalid date arguments and invalid timeout do not issue a request", async () => {
  let called = false;
  const invalidDate = await runCli({
    env: { CLOUDFLARE_ACCOUNT_ID: "account-id", CLOUDFLARE_API_TOKEN: "token" },
    argv: ["--date", "2026-12-04"],
    now: NOW,
    fetchImpl: async () => { called = true; throw new Error("must not fetch"); },
  });
  assert.equal(invalidDate.reason, "utc_day_not_completed");
  assert.equal(called, false);

  const invalidTimeout = await fetchD1Analytics({
    accountId: "account-id", apiToken: "token", date: DATE, now: NOW, timeoutMs: 60_001,
    fetchImpl: async () => { called = true; throw new Error("must not fetch"); },
  });
  assert.equal(invalidTimeout.reason, "invalid_timeout");
  assert.equal(called, false);
});

test("D1 shared transport rejects rounded integral observations and malformed JSON before aggregation", async () => {
  const payload={data:{viewer:{accounts:[{d1AnalyticsAdaptiveGroups:analyticsRows(),d1StorageAdaptiveGroups:storageRows()}]}}};
  const raw=JSON.stringify(payload);
  const opts={accountId:" fixture-account ",apiToken:"private-token",date:DATE,now:NOW};
  const fetchRaw=body=>fetchD1Analytics({...opts,fetchImpl:async()=>new Response(body)});
  for(const field of ["rowsRead","rowsWritten","databaseSizeBytes"]){
    for(const token of ["1.00000000000000001","1e-9999","-1e-9999","9007199254740991.1"]){
      const replaced=raw.replace(new RegExp('"'+field+'":\\d+'),'"'+field+'":'+token);
      assert.ok(replaced!==raw);
      const report=await fetchRaw(replaced);
      assert.equal(report.reason,"analytics_numeric_precision_invalid");
      assert.equal(report.analytics,null);
      assert.equal(report.status,"NOT_VERIFIED");
    }
  }
  for(const body of [
    raw.replace('"data":','"data":null,"data":'),
    raw.replace('"data":','"d\\u0061ta":null,"data":'),
  ]){
    const report=await fetchRaw(body);
    assert.equal(report.reason,"analytics_duplicate_json_member");
    assert.equal(report.analytics,null);
  }
  const good=await fetchRaw(raw);
  assert.equal(good.reason,"dashboard_billing_reconciliation_required");
  assert.equal(good.status,"NOT_VERIFIED");
  assert.ok(good.analytics);
  assert.equal(good.requestScope.basis,"LOCAL_GRAPHQL_REQUEST_NOT_PROVIDER_ATTESTATION");
  assert.equal(good.requestScope.start,DATE);
  assert.equal(good.requestScope.end,DATE);
  assert.match(good.requestScope.querySha256,/^[0-9a-f]{64}$/);
  assert.match(good.requestScope.accountTagSha256,/^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(good.requestScope),/fixture-account|private-token/);
  
});
test("D1 shared transport bounds noncooperative request and body and refuses malformed EOF", async () => {
  const opts={accountId:"account-id",apiToken:"private-token",date:DATE,now:NOW,timeoutMs:10};
  let requests=0,lateCancel=0,resolveLate;
  const late=await fetchD1Analytics({...opts,fetchImpl:()=>{requests++;return new Promise(resolve=>{resolveLate=resolve;});}});
  assert.equal(late.reason,"analytics_request_failed");
  assert.equal(late.analytics,null);
  assert.equal(requests,1);
  resolveLate({body:{cancel(){lateCancel++;}}});
  await Promise.resolve(); await Promise.resolve();
  assert.equal(lateCancel,1);
  for (const mode of ["pending","malformed","oversized","fragments"]) {
    let reads=0,cancels=0,releases=0;
    const result=await fetchD1Analytics({...opts,timeoutMs:mode==="fragments"?15000:1000,fetchImpl:async()=>{
      requests++;
      return {ok:true,status:200,redirected:false,headers:{has:()=>false},body:{getReader(){return {
        read(){reads++;
          if(mode==="pending")return new Promise(()=>{});
          if(mode==="malformed")return Promise.resolve(reads===1?{done:false,value:new TextEncoder().encode("{}")}:{done:"true"});
          if(mode==="oversized")return Promise.resolve({done:false,value:new Uint8Array(16*1024*1024+1)});
          return Promise.resolve({done:false,value:new Uint8Array(0)});
        },
        cancel(){cancels++;return new Promise(()=>{});},
        releaseLock(){releases++;},
      };}}};
    }});
    assert.equal(result.reason,({pending:"analytics_response_timeout",malformed:"analytics_response_not_json",oversized:"analytics_response_too_large",fragments:"analytics_response_fragment_limit"})[mode]);
    assert.equal(result.analytics,null);
    assert.equal(result.status,"NOT_VERIFIED");
    assert.equal(cancels,1);
    assert.equal(releases,1);
    assert.doesNotMatch(JSON.stringify(result),/private-token/);
  }
  assert.equal(requests,5);
});
test("D1 CLI rejects ambiguous date selection and invalid clock before network", async () => {
  let calls=0;
  const opts={env:{CLOUDFLARE_ACCOUNT_ID:"account-id",CLOUDFLARE_API_TOKEN:"private-token"},now:NOW,fetchImpl:async()=>{calls++;throw Error("unexpected");}};
  for (const argv of [["--date",DATE,"--date",DATE],["--date="+DATE,"--date",DATE],["--date",DATE,"--date="+DATE]]) {
    const report=await runCli({...opts,argv});
    assert.equal(report.reason,"duplicate_date_argument");
    assert.equal(report.status,"NOT_VERIFIED");
    assert.equal(report.requestScope,undefined);
  }
  const invalid=await runCli({...opts,now:new Date(NaN),argv:[]});
  assert.equal(invalid.reason,"invalid_clock");
  assert.equal(calls,0);
});
