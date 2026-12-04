#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPreviousUtcDate, validateCompletedUtcDate } from "./report-free-tier-kv-usage.mjs";
import { analyticsRequestScope, fetchAnalyticsJson } from "./free-tier-analytics-response.mjs";

export const D1_FREE_TIER_LIMITS = Object.freeze({
  rowsReadPerDay: 5_000_000,
  rowsWrittenPerDay: 100_000,
  storageBytesPerAccount: 5_000_000_000,
  maxDatabaseSizeBytes: 500_000_000,
  databasesPerAccount: 10,
});

export const MAX_D1_ANALYTICS_ROWS = 10_000;
export const D1_ANALYTICS_TIMEOUT_MS = 15_000;

export const D1_ANALYTICS_QUERY = [
  "query FlameNodeD1Budget($accountTag: string!, $start: Date, $end: Date) {",
  "  viewer {",
  "    accounts(filter: { accountTag: $accountTag }) {",
  "      d1AnalyticsAdaptiveGroups(filter: { date_geq: $start, date_leq: $end }, limit: 10000) {",
  "        sum { rowsRead rowsWritten }",
  "        dimensions { databaseId date }",
  "      }",
  "      d1StorageAdaptiveGroups(filter: { date_geq: $start, date_leq: $end }, limit: 10000) {",
  "        max { databaseSizeBytes }",
  "        dimensions { databaseId date }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const D1_DATABASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeNonNegativeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function addSafeInteger(target, key, value) {
  const next = target[key] + value;
  if (!Number.isSafeInteger(next) || next < 0) return false;
  target[key] = next;
  return true;
}

function isCanonicalUtcDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function dateMatches(value, expected) {
  // The query requests a GraphQL Date dimension, not a timestamp or prefix.
  return value === expected;
}

function baseReport(date, reason, details = {}) {
  return {
    service: "report-free-tier-d1-usage",
    date: isCanonicalUtcDate(date) ? date : null,
    status: "NOT_VERIFIED",
    reason,
    limits: D1_FREE_TIER_LIMITS,
    analytics: null,
    details,
    caveat: "D1 GraphQL analytics are adaptive observations, not billing-authoritative usage. Storage is the sum of per-database daily maxima, not a simultaneous account snapshot. Reconcile the same UTC day with Cloudflare Dashboard Row Metrics and billing before acceptance.",
  };
}

function validateD1AnalyticsRows(date, analyticsRows) {
  if (!Array.isArray(analyticsRows) || analyticsRows.length === 0) {
    return { error: baseReport(date, "missing_d1_analytics_dataset") };
  }
  if (analyticsRows.length >= MAX_D1_ANALYTICS_ROWS) {
    return { error: baseReport(date, "analytics_row_limit_reached", {
      dataset: "d1AnalyticsAdaptiveGroups", rowLimit: MAX_D1_ANALYTICS_ROWS,
    }) };
  }
  const analyticsByDatabase = new Map();
  const totals = { rowsRead: 0, rowsWritten: 0 };
  for (const row of analyticsRows) {
    const rawDatabaseId = row?.dimensions?.databaseId;
    const rowDate = row?.dimensions?.date;
    const rowsRead = safeNonNegativeInteger(row?.sum?.rowsRead);
    const rowsWritten = safeNonNegativeInteger(row?.sum?.rowsWritten);

    if (typeof rawDatabaseId !== "string" || !D1_DATABASE_ID.test(rawDatabaseId)) {
      return { error: baseReport(date, "malformed_analytics_database_id") };
    }
    const databaseId = rawDatabaseId.toLowerCase();
    if (!dateMatches(rowDate, date)) {
      return { error: baseReport(date, "analytics_date_mismatch", { databaseId }) };
    }
    if (rowsRead === null) return { error: baseReport(date, "malformed_rows_read", { databaseId }) };
    if (rowsWritten === null) return { error: baseReport(date, "malformed_rows_written", { databaseId }) };
    if (analyticsByDatabase.has(databaseId)) {
      return { error: baseReport(date, "duplicate_analytics_database_group", { databaseId }) };
    }
    if (!addSafeInteger(totals, "rowsRead", rowsRead) ||
        !addSafeInteger(totals, "rowsWritten", rowsWritten)) {
      return { error: baseReport(date, "row_count_aggregate_overflow") };
    }
    analyticsByDatabase.set(databaseId, { rowsRead, rowsWritten });
  }
  return { byDatabase: analyticsByDatabase, totals };
}

function validateD1StorageRows(date, storageRows) {
  if (!Array.isArray(storageRows) || storageRows.length === 0) {
    return { error: baseReport(date, "missing_d1_storage_dataset") };
  }
  if (storageRows.length >= MAX_D1_ANALYTICS_ROWS) {
    return { error: baseReport(date, "storage_row_limit_reached", {
      dataset: "d1StorageAdaptiveGroups", rowLimit: MAX_D1_ANALYTICS_ROWS,
    }) };
  }
  const storageByDatabase = new Map();
  const totals = { storageBytesPeaks: 0 };
  for (const row of storageRows) {
    const rawDatabaseId = row?.dimensions?.databaseId;
    const rowDate = row?.dimensions?.date;
    const databaseSizeBytes = safeNonNegativeInteger(row?.max?.databaseSizeBytes);

    if (typeof rawDatabaseId !== "string" || !D1_DATABASE_ID.test(rawDatabaseId)) {
      return { error: baseReport(date, "malformed_storage_database_id") };
    }
    const databaseId = rawDatabaseId.toLowerCase();
    if (!dateMatches(rowDate, date)) {
      return { error: baseReport(date, "storage_date_mismatch", { databaseId }) };
    }
    if (databaseSizeBytes === null) {
      return { error: baseReport(date, "malformed_database_size", { databaseId }) };
    }
    if (storageByDatabase.has(databaseId)) {
      return { error: baseReport(date, "duplicate_storage_database_group", { databaseId }) };
    }
    if (!addSafeInteger(totals, "storageBytesPeaks", databaseSizeBytes)) {
      return { error: baseReport(date, "storage_aggregate_overflow") };
    }
    storageByDatabase.set(databaseId, databaseSizeBytes);
  }
  return { byDatabase: storageByDatabase, totals };
}

// Retain positive screening evidence from an independently valid dataset.
// A missing or malformed other dataset never permits a below-limit conclusion.
function partialD1Warning(analytics, storage) {
  const valid = analytics.error ? storage : analytics;
  if (valid.error) return null;
  const isStorage = Boolean(analytics.error);
  const { totals, byDatabase } = valid;
  const warning = {};
  if (!isStorage) {
    if (totals.rowsRead > D1_FREE_TIER_LIMITS.rowsReadPerDay) {
      warning.rowsRead = { observedEstimate: totals.rowsRead, dailyLimit: D1_FREE_TIER_LIMITS.rowsReadPerDay };
    }
    if (totals.rowsWritten > D1_FREE_TIER_LIMITS.rowsWrittenPerDay) {
      warning.rowsWritten = { observedEstimate: totals.rowsWritten, dailyLimit: D1_FREE_TIER_LIMITS.rowsWrittenPerDay };
    }
  } else {
    let largest = 0;
    for (const size of byDatabase.values()) largest = Math.max(largest, size);
    const accountOverLimit = totals.storageBytesPeaks > D1_FREE_TIER_LIMITS.storageBytesPerAccount;
    const databaseOverLimit = largest > D1_FREE_TIER_LIMITS.maxDatabaseSizeBytes;
    if (accountOverLimit || databaseOverLimit) {
      warning.storage = {
        observedSumOfDatabaseDailyPeaksBytes: totals.storageBytesPeaks,
        largestObservedDatabaseDailyPeakBytes: largest,
        totalLimitBytes: D1_FREE_TIER_LIMITS.storageBytesPerAccount,
        maxDatabaseSizeBytes: D1_FREE_TIER_LIMITS.maxDatabaseSizeBytes,
        accountObservedStatus: accountOverLimit ? "POTENTIAL_OVER_LIMIT" : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS",
        perDatabaseObservedStatus: databaseOverLimit ? "POTENTIAL_OVER_LIMIT" : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS",
        interpretation: "SUM_OF_PER_DATABASE_DAILY_MAXIMA_NOT_SIMULTANEOUS_ACCOUNT_SNAPSHOT",
      };
    }
  }
  if (byDatabase.size > D1_FREE_TIER_LIMITS.databasesPerAccount) {
    warning.databases = { observedLowerBoundDatabaseCount: byDatabase.size, includedPerAccount: D1_FREE_TIER_LIMITS.databasesPerAccount };
  }
  if (!Object.keys(warning).length) return null;
  return {
    dataset: isStorage ? "d1StorageAdaptiveGroups" : "d1AnalyticsAdaptiveGroups",
    status: "NOT_VERIFIED",
    observedStatus: "POTENTIAL_OVER_LIMIT",
    ...warning,
  };
}

export function buildD1UsageReport({ date, analyticsRows, storageRows }) {
  if (!isCanonicalUtcDate(date)) return baseReport(date, "invalid_utc_date");
  const analytics = validateD1AnalyticsRows(date, analyticsRows);
  const storage = validateD1StorageRows(date, storageRows);
  if (analytics.error || storage.error) {
    // Preserve the existing missing-dataset / row-cap / malformed-row priority.
    const errors = [analytics.error, storage.error].filter(Boolean);
    const error = [
      "missing_d1_analytics_dataset", "missing_d1_storage_dataset",
      "analytics_row_limit_reached", "storage_row_limit_reached",
    ].map(reason => errors.find(report => report.reason === reason)).find(Boolean) ?? errors[0];
    const partialWarning = partialD1Warning(analytics, storage);
    return partialWarning ? { ...error, partialWarning } : error;
  }
  const analyticsByDatabase = analytics.byDatabase;
  const storageByDatabase = storage.byDatabase;
  const totals = { ...analytics.totals, ...storage.totals };

  const databaseIds = [...new Set([
    ...analyticsByDatabase.keys(),
    ...storageByDatabase.keys(),
  ])].sort();
  const byDatabase = databaseIds.map(databaseId => ({
    databaseId,
    rowsRead: analyticsByDatabase.get(databaseId)?.rowsRead ?? null,
    rowsWritten: analyticsByDatabase.get(databaseId)?.rowsWritten ?? null,
    databaseSizeBytesPeak: storageByDatabase.get(databaseId) ?? null,
  }));

  const rowsReadStatus = totals.rowsRead > D1_FREE_TIER_LIMITS.rowsReadPerDay
    ? "POTENTIAL_OVER_LIMIT"
    : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS";
  const rowsWrittenStatus = totals.rowsWritten > D1_FREE_TIER_LIMITS.rowsWrittenPerDay
    ? "POTENTIAL_OVER_LIMIT"
    : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS";
  const largestObservedDatabaseDailyPeakBytes = [...storageByDatabase.values()]
    .reduce((largest, size) => Math.max(largest, size), 0);
  const accountStorageStatus = totals.storageBytesPeaks > D1_FREE_TIER_LIMITS.storageBytesPerAccount
    ? "POTENTIAL_OVER_LIMIT"
    : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS";
  const perDatabaseStorageStatus = largestObservedDatabaseDailyPeakBytes > D1_FREE_TIER_LIMITS.maxDatabaseSizeBytes
    ? "POTENTIAL_OVER_LIMIT"
    : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS";
  const storageStatus = accountStorageStatus === "POTENTIAL_OVER_LIMIT" ||
    perDatabaseStorageStatus === "POTENTIAL_OVER_LIMIT"
    ? "POTENTIAL_OVER_LIMIT"
    : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS";
  // Either dataset can expose a database; their union is the defensible lower bound.
  const observedLowerBoundDatabaseCount = databaseIds.length;
  const databaseCountStatus = observedLowerBoundDatabaseCount > D1_FREE_TIER_LIMITS.databasesPerAccount
    ? "POTENTIAL_OVER_LIMIT"
    : "NOT_VERIFIED";
  const sameDatabaseCoverage = analyticsByDatabase.size === storageByDatabase.size &&
    [...analyticsByDatabase.keys()].every(id => storageByDatabase.has(id));

  return {
    service: "report-free-tier-d1-usage",
    date,
    status: "NOT_VERIFIED",
    reason: "dashboard_billing_reconciliation_required",
    limits: D1_FREE_TIER_LIMITS,
    observedStatus: [
      rowsReadStatus,
      rowsWrittenStatus,
      storageStatus,
      databaseCountStatus,
    ].includes("POTENTIAL_OVER_LIMIT") ? "POTENTIAL_OVER_LIMIT" : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS",
    analytics: {
      source: "Cloudflare GraphQL Analytics API",
      datasets: ["d1AnalyticsAdaptiveGroups", "d1StorageAdaptiveGroups"],
      interpretation: "ADAPTIVE_ESTIMATES_NOT_BILLING_AUTHORITATIVE",
      rowsRead: {
        observedEstimate: totals.rowsRead,
        dailyLimit: D1_FREE_TIER_LIMITS.rowsReadPerDay,
        observedStatus: rowsReadStatus,
      },
      rowsWritten: {
        observedEstimate: totals.rowsWritten,
        dailyLimit: D1_FREE_TIER_LIMITS.rowsWrittenPerDay,
        observedStatus: rowsWrittenStatus,
      },
      storage: {
        observedSumOfDatabaseDailyPeaksBytes: totals.storageBytesPeaks,
        largestObservedDatabaseDailyPeakBytes,
        totalLimitBytes: D1_FREE_TIER_LIMITS.storageBytesPerAccount,
        maxDatabaseSizeBytes: D1_FREE_TIER_LIMITS.maxDatabaseSizeBytes,
        accountObservedStatus: accountStorageStatus,
        perDatabaseObservedStatus: perDatabaseStorageStatus,
        observedStatus: storageStatus,
        interpretation: "SUM_OF_PER_DATABASE_DAILY_MAXIMA_NOT_SIMULTANEOUS_ACCOUNT_SNAPSHOT",
      },
      databases: {
        observedStorageDatabaseCount: storageByDatabase.size,
        observedLowerBoundDatabaseCount,
        includedPerAccount: D1_FREE_TIER_LIMITS.databasesPerAccount,
        observedStatus: databaseCountStatus,
        analyticsDatabaseCount: analyticsByDatabase.size,
        storageDatabaseCount: storageByDatabase.size,
        coverageStatus: sameDatabaseCoverage ? "MATCHED" : "DIFFERENT_OBSERVED_DATABASE_SETS",
        byDatabase,
      },
      unverified: {
        billingAuthoritativeUsage: "NOT_VERIFIED",
        exactSimultaneousStoragePeak: "NOT_VERIFIED",
        completeDatabaseInventory: "NOT_VERIFIED",
      },
    },
    details: {},
    caveat: "D1 Free allowances are 5,000,000 rows read/day, 100,000 rows written/day, 500 MB maximum per database, 5 GB total storage across databases, and 10 databases/account. Daily row limits reset at 00:00 UTC. Storage reports the sum of each database's maximum sampled size during the UTC day; it can conservatively overstate simultaneous usage and cannot prove complete account inventory. Reconcile with Dashboard Row Metrics and billing. A result at or below limits is not PASS.",
  };
}

export async function fetchD1Analytics({
  accountId,
  apiToken,
  date,
  fetchImpl = globalThis.fetch,
  timeoutMs = D1_ANALYTICS_TIMEOUT_MS,
  now = new Date(),
}) {
  const validation = validateCompletedUtcDate(date, now);
  if (!validation.valid) return baseReport(date, validation.reason);
  if (typeof accountId !== "string" || accountId.trim() === "" ||
      typeof apiToken !== "string" || apiToken.trim() === "") {
    return baseReport(date, "missing_account_id_or_api_token");
  }
  if (typeof fetchImpl !== "function") return baseReport(date, "fetch_unavailable");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    return baseReport(date, "invalid_timeout");
  }

  const variables = { accountTag: accountId.trim(), start: date, end: date };
  const requestScope = analyticsRequestScope(D1_ANALYTICS_QUERY, variables);
  const withScope = report => ({ ...report, requestScope });
  const decoded = await fetchAnalyticsJson(GRAPHQL_ENDPOINT, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: "Bearer " + apiToken.trim(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query: D1_ANALYTICS_QUERY, variables }),
  }, fetchImpl, timeoutMs);
  if (decoded.error) {
    // Preserve the existing D1 reason for redirected or partial HTTP receipts.
    const reason = ["analytics_redirected_response", "analytics_partial_response"].includes(decoded.error)
      ? "analytics_incomplete_http_receipt" : decoded.error;
    return withScope(baseReport(date, reason, decoded.details));
  }
  const { payload } = decoded;
  if (!payload || typeof payload !== "object" ||
      (payload.errors !== undefined && payload.errors !== null && !Array.isArray(payload.errors))) {
    return withScope(baseReport(date, "malformed_analytics_response"));
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    return withScope(baseReport(date, "analytics_graphql_error", { errorCount: payload.errors.length }));
  }
  const accounts = payload.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) {
    return withScope(baseReport(date, "account_analytics_data_missing_or_ambiguous"));
  }
  return withScope(buildD1UsageReport({
    date,
    analyticsRows: accounts[0]?.d1AnalyticsAdaptiveGroups,
    storageRows: accounts[0]?.d1StorageAdaptiveGroups,
  }));
}

function parseDateArgument(argv, now) {
  let date = getPreviousUtcDate(now);
  let seenDate = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--date") {
      if (seenDate) return { date, error: "duplicate_date_argument" };
      seenDate = true;
      if (typeof argv[index + 1] !== "string" || argv[index + 1].startsWith("--")) {
        return { date, error: "missing_date_argument" };
      }
      date = argv[index + 1];
      index += 1;
    } else if (typeof argument === "string" && argument.startsWith("--date=")) {
      if (seenDate) return { date, error: "duplicate_date_argument" };
      seenDate = true;
      date = argument.slice("--date=".length);
    } else {
      return { date, error: "unsupported_argument" };
    }
  }
  return { date };
}

export async function runCli({
  env = process.env,
  argv = process.argv.slice(2),
  now = new Date(),
  fetchImpl = globalThis.fetch,
} = {}) {
  let parsed;
  try {
    parsed = parseDateArgument(argv, now);
  } catch {
    return baseReport(null, "invalid_clock");
  }
  if (parsed.error) return baseReport(parsed.date, parsed.error);
  const validation = validateCompletedUtcDate(parsed.date, now);
  if (!validation.valid) return baseReport(parsed.date, validation.reason);
  return fetchD1Analytics({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: env.CLOUDFLARE_API_TOKEN,
    date: parsed.date,
    fetchImpl,
    now,
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const report = await runCli();
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
