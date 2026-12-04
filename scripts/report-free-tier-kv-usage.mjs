import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyticsRequestScope, fetchAnalyticsJson } from "./free-tier-analytics-response.mjs";

export const KV_FREE_TIER_LIMITS = Object.freeze({
  readsPerDay: 100_000,
  writesToDifferentKeysPerDay: 1_000,
  deletesPerDay: 1_000,
  listRequestsPerDay: 1_000,
  sameKeyWritesPerSecond: 1,
  operationsPerWorkerInvocation: 1_000,
  namespacesPerAccount: 1_000,
  // Use the conservative decimal byte ceiling for the published 1 GB quota.
  storageBytesPerAccount: 1_000_000_000,
  storageBytesPerNamespace: 1_000_000_000,
  // Platform-level constraints apply to Free and Paid plans alike.
  keysPerNamespace: "unlimited",
  keySizeBytes: 512,
  keyMetadataJsonBytes: 1_024,
  valueSizeBytes: 25 * 1024 * 1024,
  minCacheTtlSeconds: 30,
  maxCacheTtlSeconds: Number.MAX_SAFE_INTEGER,
  minExpirationTtlSeconds: 60,
});

export const MAX_KV_ANALYTICS_ROWS = 10_000;
export const KV_ANALYTICS_TIMEOUT_MS = 15_000;

export const KV_ANALYTICS_QUERY = [
  "query FlameNodeKvBudget($accountTag: string!, $start: Date!, $end: Date!) {",
  "  viewer {",
  "    accounts(filter: { accountTag: $accountTag }) {",
  `      kvOperationsAdaptiveGroups(filter: { date_geq: $start, date_leq: $end }, limit: ${MAX_KV_ANALYTICS_ROWS}) {`,
  "        sum { requests }",
  "        dimensions { actionType }",
  "      }",
  `      kvStorageAdaptiveGroups(filter: { date_geq: $start, date_leq: $end }, limit: ${MAX_KV_ANALYTICS_ROWS}, orderBy: [date_DESC]) {`,
  "        max { keyCount byteCount }",
  "        dimensions { date namespaceId }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const ACTION_TYPES = Object.freeze(["read", "write", "delete", "list"]);
const DAY_MS = 86_400_000;
const RETENTION_DAYS = 31;

function finiteNonNegative(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  // Validate the exact decimal representation before Number conversion can
  // round a fractional string onto an integer (or underflow it to zero).
  if (typeof value === "string" && !/^\d+(?:\.0+)?$/.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function safeNonNegativeInteger(value) {
  const number = finiteNonNegative(value);
  return number !== null && Number.isSafeInteger(number) ? number : null;
}

export function getPreviousUtcDate(now = new Date()) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError("now must be a valid Date");
  }
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1))
    .toISOString()
    .slice(0, 10);
}

// Reject invalid calendar dates even when the direct API is called
// without the CLI's separate completed-day and retention gate.
function parseUtcDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(date + "T00:00:00.000Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
  return parsed;
}

export function validateCompletedUtcDate(date, now = new Date()) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { valid: false, reason: "invalid_utc_date" };
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    return { valid: false, reason: "invalid_clock" };
  }
  const parsed = parseUtcDate(date);
  if (!parsed) return { valid: false, reason: "invalid_utc_date" };
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (parsed.getTime() >= todayStart) {
    return { valid: false, reason: "utc_day_not_completed" };
  }
  const ageDays = Math.floor((todayStart - parsed.getTime()) / DAY_MS);
  if (ageDays > RETENTION_DAYS) {
    return { valid: false, reason: "outside_analytics_retention" };
  }
  return { valid: true };
}

function baseReport(date, reason, details = {}) {
  return {
    service: "report-free-tier-kv-usage",
    date: typeof date === "string" ? date : null,
    status: "NOT_VERIFIED",
    reason,
    limits: KV_FREE_TIER_LIMITS,
    analytics: null,
    details,
    caveat: "Cloudflare GraphQL KV analytics are adaptive estimates, not billing-authoritative evidence. Reconcile with the Cloudflare dashboard and billing view before acceptance.",
  };
}

function comparison(estimate, limit, basis = "adaptive_estimate") {
  return {
    adaptiveEstimate: estimate,
    documentedDailyLimit: limit,
    comparisonBasis: basis,
    observedStatus: estimate > limit ? "POTENTIAL_OVER_LIMIT" : "OBSERVED_AT_OR_BELOW_LIMIT",
  };
}

function checkDataset(date, rows, dataset) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return baseReport(date, `missing_${dataset}_dataset`);
  }
  // The query cap is not proof of complete observations.
  if (rows.length >= MAX_KV_ANALYTICS_ROWS) {
    return baseReport(date, "analytics_row_limit_reached", {
      dataset,
      rowLimit: MAX_KV_ANALYTICS_ROWS,
    });
  }
  return null;
}

function validateOperations(date, operationsRows) {
  const totals = Object.fromEntries(ACTION_TYPES.map((action) => [action, 0]));
  const seenActions = new Set();
  for (const row of operationsRows) {
    const action = row?.dimensions?.actionType;
    if (!ACTION_TYPES.includes(action)) {
      return { error: baseReport(date, "unknown_action_type", {
        actionType: typeof action === "string" ? action : null,
      }) };
    }
    const requests = safeNonNegativeInteger(row?.sum?.requests);
    if (requests === null) return { error: baseReport(date, "malformed_operation_count") };
    // The GraphQL result is grouped by actionType alone. A repeated group
    // cannot be trusted as a second additive observation.
    if (seenActions.has(action)) {
      return { error: baseReport(date, "duplicate_operation_group", { actionType: action }) };
    }
    seenActions.add(action);
    totals[action] = requests;
  }
  const missingActions = ACTION_TYPES.filter((action) => !seenActions.has(action));
  if (missingActions.length > 0) {
    return { error: baseReport(date, "missing_action_rows", { missingActionTypes: missingActions }) };
  }

  const operations = {
    read: comparison(totals.read, KV_FREE_TIER_LIMITS.readsPerDay),
    write: comparison(totals.write, KV_FREE_TIER_LIMITS.writesToDifferentKeysPerDay, "adaptive_write_operation_estimate_not_distinct_key_count"),
    delete: comparison(totals.delete, KV_FREE_TIER_LIMITS.deletesPerDay),
    list: comparison(totals.list, KV_FREE_TIER_LIMITS.listRequestsPerDay),
  };
  return { operations };
}

function validateStorage(date, storageRows) {
  const namespaces = [];
  const seenNamespaces = new Set();
  for (const row of storageRows) {
    const namespaceId = row?.dimensions?.namespaceId;
    const rowDate = row?.dimensions?.date;
    if (typeof namespaceId !== "string" || namespaceId.trim() === "" || namespaceId !== namespaceId.trim() || namespaceId.length > 32 || rowDate !== date) {
      return { error: baseReport(date, "malformed_namespace_storage_row") };
    }
    if (seenNamespaces.has(namespaceId)) {
      return { error: baseReport(date, "duplicate_namespace_storage_row", { namespaceId }) };
    }
    const byteCount = safeNonNegativeInteger(row?.max?.byteCount);
    const keyCount = safeNonNegativeInteger(row?.max?.keyCount);
    if (byteCount === null || keyCount === null) {
      return { error: baseReport(date, "malformed_namespace_storage_value", { namespaceId }) };
    }
    seenNamespaces.add(namespaceId);
    namespaces.push({
      namespaceId,
      adaptiveMaxBytes: byteCount,
      adaptiveMaxKeys: keyCount,
      documentedLimitBytes: KV_FREE_TIER_LIMITS.storageBytesPerNamespace,
      observedStatus: byteCount > KV_FREE_TIER_LIMITS.storageBytesPerNamespace
        ? "POTENTIAL_OVER_LIMIT"
        : "OBSERVED_AT_OR_BELOW_LIMIT",
    });
  }

  // GraphQL returns separate daily maxima for each namespace. Their peaks
  // need not occur at the same time. A sum is a conservative screening
  // estimate for reported namespaces, not an observed simultaneous account
  // peak (and missing namespaces/sampling preclude a full account bound).
  const accountBytes = namespaces.reduce((sum, item) => sum + item.adaptiveMaxBytes, 0);
  const accountKeys = namespaces.reduce((sum, item) => sum + item.adaptiveMaxKeys, 0);
  if (!Number.isSafeInteger(accountBytes) || !Number.isSafeInteger(accountKeys)) {
    return { error: baseReport(date, "storage_aggregate_overflow") };
  }
  const largestNamespaceMaxBytes = namespaces.reduce((max, item) => Math.max(max, item.adaptiveMaxBytes), 0);
  const largestNamespaceMaxKeys = namespaces.reduce((max, item) => Math.max(max, item.adaptiveMaxKeys), 0);
  const accountLimit = KV_FREE_TIER_LIMITS.storageBytesPerAccount;
  const storageWarningBasis = largestNamespaceMaxBytes > accountLimit
    ? "SINGLE_REPORTED_NAMESPACE_MAX_ESTIMATE_EXCEEDS_ACCOUNT_LIMIT"
    : accountBytes > accountLimit
      ? "SUM_OF_REPORTED_NAMESPACE_MAX_ESTIMATES_EXCEEDS_ACCOUNT_LIMIT"
      : "SUM_OF_REPORTED_NAMESPACE_MAX_ESTIMATES_AT_OR_BELOW_ACCOUNT_LIMIT";

  const storage = {
    account: {
      // Retain the existing numeric fields for consumers; explicitly state
      // the aggregation and the stronger/weaker warning evidence.
      adaptiveMaxBytes: accountBytes,
      adaptiveMaxKeys: accountKeys,
      sumReportedNamespaceMaxBytes: accountBytes,
      sumReportedNamespaceMaxKeys: accountKeys,
      largestReportedNamespaceMaxBytes: largestNamespaceMaxBytes,
      largestReportedNamespaceMaxKeys: largestNamespaceMaxKeys,
      comparisonBasis: "SUM_OF_REPORTED_NAMESPACE_DAILY_MAX_ESTIMATES_NOT_SIMULTANEOUS_ACCOUNT_PEAK",
      warningBasis: storageWarningBasis,
      documentedLimitBytes: accountLimit,
      observedStatus: accountBytes > accountLimit
        ? "POTENTIAL_OVER_LIMIT"
        : "OBSERVED_AT_OR_BELOW_LIMIT",
      accountPeakStatus: "NOT_VERIFIED",
      reason: "Namespace daily maxima may occur at different times; their sum is not a measured account peak. Adaptive estimates and omitted namespaces prevent a billing-authoritative account comparison.",
    },
    namespacesWithReportedStorage: namespaces.length,
    namespaces,
  };
  // Reported storage namespaces are a lower bound: empty namespaces may
  // be absent from analytics, but a lower bound already above the limit is
  // sufficient to flag a potential account-level quota breach.
  const reportedNamespaceCount = namespaces.length;
  const namespaceCountOverLimit =
    reportedNamespaceCount > KV_FREE_TIER_LIMITS.namespacesPerAccount;
  const namespaceCountStatus = namespaceCountOverLimit
    ? "POTENTIAL_OVER_LIMIT"
    : "NOT_VERIFIED";
  return { storage, namespaces, reportedNamespaceCount, namespaceCountOverLimit, namespaceCountStatus };
}

// Preserve positive independent screening evidence, never a partial PASS.
function partialKvWarning(ops, stored) {
  if (!ops.error && stored.error) {
    const overLimit = Object.fromEntries(Object.entries(ops.operations)
      .filter(([, row]) => row.observedStatus === "POTENTIAL_OVER_LIMIT"));
    if (Object.keys(overLimit).length) return {
      dataset: "operations", status: "NOT_VERIFIED", observedStatus: "POTENTIAL_OVER_LIMIT",
      operations: overLimit,
    };
  } else if (ops.error && !stored.error) {
    const account = stored.storage.account;
    if (account.observedStatus === "POTENTIAL_OVER_LIMIT" || stored.namespaceCountOverLimit) {
      return {
        dataset: "storage", status: "NOT_VERIFIED", observedStatus: "POTENTIAL_OVER_LIMIT",
        ...(account.observedStatus === "POTENTIAL_OVER_LIMIT" ? { account: {
          sumReportedNamespaceMaxBytes: account.sumReportedNamespaceMaxBytes,
          largestReportedNamespaceMaxBytes: account.largestReportedNamespaceMaxBytes,
          documentedLimitBytes: account.documentedLimitBytes,
          comparisonBasis: account.comparisonBasis,
          warningBasis: account.warningBasis,
          accountPeakStatus: account.accountPeakStatus,
        } } : {}),
        ...(stored.namespaceCountOverLimit ? { namespacesPerAccount: {
          observedMinimumCount: stored.reportedNamespaceCount,
          limit: KV_FREE_TIER_LIMITS.namespacesPerAccount,
          status: stored.namespaceCountStatus,
        } } : {}),
      };
    }
  }
  return null;
}

export function buildKvUsageReport({ date, operationsRows, storageRows }) {
  if (!parseUtcDate(date)) return baseReport(null, "invalid_utc_date");
  const opError = checkDataset(date, operationsRows, "operations");
  const storageError = checkDataset(date, storageRows, "storage");
  const ops = opError ? { error: opError } : validateOperations(date, operationsRows);
  const stored = storageError ? { error: storageError } : validateStorage(date, storageRows);
  // Keep the original precedence: missing datasets, saturated datasets,
  // then invalid operation groups, then invalid storage groups.
  const failure = (opError?.reason === "missing_operations_dataset" ? opError : null) ??
    (storageError?.reason === "missing_storage_dataset" ? storageError : null) ??
    opError ?? storageError ?? ops.error ?? stored.error;
  if (failure) {
    const partialWarning = partialKvWarning(ops, stored);
    return partialWarning ? { ...failure, partialWarning } : failure;
  }
  const { operations } = ops;
  const { storage, namespaces, reportedNamespaceCount, namespaceCountOverLimit, namespaceCountStatus } = stored;
  const comparisons = [
    ...Object.values(operations).map((item) => item.observedStatus),
    storage.account.observedStatus,
    ...namespaces.map((item) => item.observedStatus),
    ...(namespaceCountOverLimit ? [namespaceCountStatus] : []),
  ];

  return {
    service: "report-free-tier-kv-usage",
    date,
    status: "NOT_VERIFIED",
    reason: "dashboard_billing_reconciliation_required",
    limits: KV_FREE_TIER_LIMITS,
    observedStatus: comparisons.includes("POTENTIAL_OVER_LIMIT")
      ? "POTENTIAL_OVER_LIMIT"
      : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS",
    analytics: {
      source: "Cloudflare GraphQL Analytics API",
      datasets: ["kvOperationsAdaptiveGroups", "kvStorageAdaptiveGroups"],
      interpretation: "ADAPTIVE_ESTIMATES_NOT_BILLING_AUTHORITATIVE",
      operations,
      storage,
      unverifiedLimits: {
        sameKeyWriteRate: {
          limitPerSecond: KV_FREE_TIER_LIMITS.sameKeyWritesPerSecond,
          status: "NOT_VERIFIED",
          reason: "The account-wide daily aggregate has no key-level timing dimension.",
        },
        operationsPerWorkerInvocation: {
          limit: KV_FREE_TIER_LIMITS.operationsPerWorkerInvocation,
          status: "NOT_VERIFIED",
          reason: "The account-wide daily aggregate has no Worker invocation boundary.",
        },
        namespacesPerAccount: {
          limit: KV_FREE_TIER_LIMITS.namespacesPerAccount,
          status: namespaceCountStatus,
          observedMinimumCount: reportedNamespaceCount,
          reason: namespaceCountOverLimit
            ? "Reported namespace rows alone exceed the limit; the actual count may be higher."
            : "Storage analytics may omit empty namespaces, so the reported count is only a lower bound.",
        },
      },
    },
    details: {},
    caveat: "Adaptive analytics are estimates, not billing-authoritative evidence. A result at or below a documented limit is not PASS. Reconcile the same UTC day with the Cloudflare dashboard and billing view; keep the acceptance gate NOT_VERIFIED until an owner records that comparison.",
  };
}

export async function fetchKvAnalytics({ accountId, apiToken, date, now = new Date(), fetchImpl = globalThis.fetch, timeoutMs = KV_ANALYTICS_TIMEOUT_MS }) {
  if (!parseUtcDate(date)) return baseReport(null, "invalid_utc_date");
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

  const normalizedAccountId = accountId.trim();
  const normalizedApiToken = apiToken.trim();
  const variables = { accountTag: normalizedAccountId, start: date, end: date };
  const requestScope = analyticsRequestScope(KV_ANALYTICS_QUERY, variables);
  const withScope = report => ({ ...report, requestScope });
  const decoded = await fetchAnalyticsJson(GRAPHQL_ENDPOINT, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: "Bearer " + normalizedApiToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: KV_ANALYTICS_QUERY,
      variables,
    }),
  }, fetchImpl, timeoutMs);
  if (decoded.error) return withScope(baseReport(date, decoded.error, decoded.details));
  const { payload } = decoded;
  // Cloudflare GraphQL success responses may include errors: null.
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
  return withScope(buildKvUsageReport({
    date,
    operationsRows: accounts[0]?.kvOperationsAdaptiveGroups,
    storageRows: accounts[0]?.kvStorageAdaptiveGroups,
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
  return fetchKvAnalytics({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: env.CLOUDFLARE_API_TOKEN,
    date: parsed.date,
    now,
    fetchImpl,
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const report = await runCli();
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
