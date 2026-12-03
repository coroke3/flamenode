import path from "node:path";
import { fileURLToPath } from "node:url";

export const R2_FREE_TIER_LIMITS = Object.freeze({
  standardStorageGbMonth: 10,
  storageBillingPeriodDays: 30,
  classAOperationsPerMonth: 1_000_000,
  classBOperationsPerMonth: 10_000_000,
  bucketsIncludedPerAccount: 100_000,
  egress: "free",
  infrequentAccessDataRetrieval: "not_free_and_not_measured",
});

export const MAX_R2_ANALYTICS_ROWS = 10_000;
export const R2_ANALYTICS_TIMEOUT_MS = 15_000;

export const R2_ANALYTICS_QUERY = [
  "query FlameNodeR2Budget($accountTag: string!, $start: Time!, $end: Time!) {",
  "  viewer {",
  "    accounts(filter: { accountTag: $accountTag }) {",
  `      r2OperationsAdaptiveGroups(filter: { datetime_geq: $start, datetime_leq: $end }, limit: ${MAX_R2_ANALYTICS_ROWS}) {`,
  "        sum { requests }",
  "        dimensions { actionType responseStatusCode }",
  "      }",
  `      r2StorageAdaptiveGroups(filter: { datetime_geq: $start, datetime_leq: $end }, limit: ${MAX_R2_ANALYTICS_ROWS}, orderBy: [datetime_DESC]) {`,
  "        max { payloadSize metadataSize objectCount uploadCount }",
  "        dimensions { datetime bucketName }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const DAY_MS = 86_400_000;
const CLASS_A_ACTIONS = new Set([
  "ListBuckets",
  "PutBucket",
  "ListObjects",
  "PutObject",
  "CopyObject",
  "CompleteMultipartUpload",
   "CreateMultipartUpload",
  "LifecycleStorageTierTransition",
  "ListMultipartUploads",
  "UploadPart",
  "UploadPartCopy",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
]);
const CLASS_B_ACTIONS = new Set([
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);
const FREE_ACTIONS = new Set(["DeleteObject", "DeleteBucket", "AbortMultipartUpload"]);

function safeNonNegativeInteger(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function baseReport(month, reason, details = {}) {
  return {
    service: "report-free-tier-r2-usage",
    month: typeof month === "string" ? month : null,
    status: "NOT_VERIFIED",
    reason,
    limits: R2_FREE_TIER_LIMITS,
    analytics: null,
    details,
    caveat: "R2 GraphQL analytics are observational evidence, not billing-authoritative usage. Reconcile the same billing period with Cloudflare Dashboard and billing before acceptance.",
  };
}

export function getCurrentUtcMonthWindow(now = new Date()) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new TypeError("now must be a valid Date");
  }
  const year = now.getUTCFullYear();
  const monthIndex = now.getUTCMonth();
  const month = `${year}-${String(monthIndex + 1).padStart(2, "0")}`;
  const start = new Date(Date.UTC(year, monthIndex, 1));
  const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  return {
    month,
    start: start.toISOString(),
    end: now.toISOString(),
    startDate: start.toISOString().slice(0, 10),
    endDate: now.toISOString().slice(0, 10),
    daysInMonth,
  };
}

function parseUtcInstant(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return null;
  }
  const datePart = value.slice(0, 10);
  const calendarDate = new Date(datePart + "T00:00:00.000Z");
  if (!Number.isFinite(calendarDate.getTime()) ||
      calendarDate.toISOString().slice(0, 10) !== datePart) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const parsed = new Date(timestamp);
  if (!Number.isFinite(parsed.getTime())) return null;
  return { timestamp, day: parsed.toISOString().slice(0, 10) };
}

function summarizeOperations(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { error: "missing_operations_dataset" };
  if (rows.length >= MAX_R2_ANALYTICS_ROWS) return { error: "analytics_row_limit_reached", details: { dataset: "operations", rowLimit: MAX_R2_ANALYTICS_ROWS } };

  const totals = { classA: 0, classB: 0, free: 0, authFailuresNotBillable: 0, forbiddenStatusConservativelyCounted: 0 };
  const byAction = {};
  for (const row of rows) {
    const action = row?.dimensions?.actionType;
    const status = row?.dimensions?.responseStatusCode;
    const requests = safeNonNegativeInteger(row?.sum?.requests);
    if (typeof action !== "string" || action.length === 0) return { error: "malformed_operation_type" };
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      return { error: "malformed_response_status", details: { actionType: action } };
    }
    if (requests === null) return { error: "malformed_operation_count", details: { actionType: action } };

    let category;
    if (CLASS_A_ACTIONS.has(action)) category = "classA";
    else if (CLASS_B_ACTIONS.has(action)) category = "classB";
    else if (FREE_ACTIONS.has(action)) category = "free";
    else return { error: "unknown_operation_type", details: { actionType: action } };

    byAction[action] = (byAction[action] ?? 0) + requests;
    if (!Number.isSafeInteger(byAction[action])) return { error: "operation_count_overflow" };
    if (status === 401) {
      totals.authFailuresNotBillable += requests;
    } else {
      totals[category] += requests;
      if (status === 403) totals.forbiddenStatusConservativelyCounted += requests;
    }
    if (!Number.isSafeInteger(totals.classA) || !Number.isSafeInteger(totals.classB) ||
        !Number.isSafeInteger(totals.free) || !Number.isSafeInteger(totals.authFailuresNotBillable) ||
        !Number.isSafeInteger(totals.forbiddenStatusConservativelyCounted)) {
      return { error: "operation_count_overflow" };
    }
  }
  return { totals, byAction };
}

function summarizeStorage(rows, window) {
  if (!Array.isArray(rows) || rows.length === 0) return { error: "missing_storage_dataset" };
  if (rows.length >= MAX_R2_ANALYTICS_ROWS) return { error: "analytics_row_limit_reached", details: { dataset: "storage", rowLimit: MAX_R2_ANALYTICS_ROWS } };

  const startMs = Date.parse(window.start);
  const endMs = Date.parse(window.end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
    return { error: "invalid_month_window" };
  }

  // R2 storage analytics can return multiple datetime samples for the same
  // bucket on one UTC day. Billing uses each day's peak storage, so retain
  // the maximum observed bucket/day sample instead of summing snapshots.
  const bucketDays = new Map();
  const seenSamples = new Set();
  const buckets = new Set();
  for (const row of rows) {
    const bucket = row?.dimensions?.bucketName;
    const datetime = row?.dimensions?.datetime;
    const instant = parseUtcInstant(datetime);
    if (typeof bucket !== "string" || bucket.length === 0 || !instant ||
        instant.timestamp < startMs || instant.timestamp > endMs) {
      return { error: "malformed_storage_dimension" };
    }
    const bucketDayKey = `${instant.day}\u0000${bucket}`;
    const sampleKey = `${bucketDayKey}\u0000${instant.timestamp}`;
    if (seenSamples.has(sampleKey)) {
      return { error: "duplicate_bucket_timestamp_storage_row", details: { bucketName: bucket, date: instant.day } };
    }
    seenSamples.add(sampleKey);

    const payload = safeNonNegativeInteger(row.max?.payloadSize);
    const metadata = safeNonNegativeInteger(row.max?.metadataSize);
    const objects = safeNonNegativeInteger(row.max?.objectCount);
    const uploads = safeNonNegativeInteger(row.max?.uploadCount);
    if (payload === null || metadata === null || objects === null || uploads === null) {
      return { error: "malformed_storage_value", details: { bucketName: bucket, date: instant.day } };
    }
    const bytes = payload + metadata;
    if (!Number.isSafeInteger(bytes)) return { error: "storage_count_overflow" };

    const prior = bucketDays.get(bucketDayKey) ?? {
      day: instant.day, bucket, bytes: 0, objects: 0, uploads: 0, sampleCount: 0,
    };
    prior.bytes = Math.max(prior.bytes, bytes);
    prior.objects = Math.max(prior.objects, objects);
    prior.uploads = Math.max(prior.uploads, uploads);
    prior.sampleCount += 1;
    if (!Number.isSafeInteger(prior.sampleCount)) return { error: "storage_count_overflow" };
    bucketDays.set(bucketDayKey, prior);
    buckets.add(bucket);
  }

  // Sum each bucket's observed daily peak once. Missing bucket/day samples
  // remain absent evidence; they are never filled with zero.
  const daily = new Map();
  for (const bucketDay of bucketDays.values()) {
    const prior = daily.get(bucketDay.day) ?? {
      bytes: 0, objects: 0, uploads: 0, bucketCount: 0, sampleCount: 0,
    };
    prior.bytes += bucketDay.bytes;
    prior.objects += bucketDay.objects;
    prior.uploads += bucketDay.uploads;
    prior.bucketCount += 1;
    prior.sampleCount += bucketDay.sampleCount;
    if (!Number.isSafeInteger(prior.bytes) || !Number.isSafeInteger(prior.objects) ||
        !Number.isSafeInteger(prior.uploads) || !Number.isSafeInteger(prior.bucketCount) ||
        !Number.isSafeInteger(prior.sampleCount)) {
      return { error: "storage_count_overflow" };
    }
    daily.set(bucketDay.day, prior);
  }

  const dailyRows = [...daily.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({ date, ...value }));
  const byteDays = dailyRows.reduce((sum, row) => sum + row.bytes, 0);
  if (!Number.isSafeInteger(byteDays)) return { error: "storage_count_overflow" };
  const lowerBoundGbMonth = Number((byteDays / R2_FREE_TIER_LIMITS.storageBillingPeriodDays / 1_000_000_000).toFixed(6));
  return {
    observedBuckets: buckets.size,
    bucketAllowance: {
      observedLowerBound: buckets.size,
      includedPerAccount: R2_FREE_TIER_LIMITS.bucketsIncludedPerAccount,
      status: "NOT_VERIFIED",
      reason: "The 10,000-row analytics cap is below the 100,000 included-bucket allowance, and empty buckets may be omitted.",
    },
    observedDays: dailyRows.length,
    maxObservedDailyBytes: dailyRows.reduce((max, row) => Math.max(max, row.bytes), 0),
    lowerBoundGbMonth,
    documentedStandardStorageLimitGbMonth: R2_FREE_TIER_LIMITS.standardStorageGbMonth,
    billingPeriodDays: R2_FREE_TIER_LIMITS.storageBillingPeriodDays,
    comparisonStatus: "NOT_VERIFIED",
    daily: dailyRows,
    reason: "For each bucket/day, the report uses the maximum observed payload plus metadata across datetime samples, then sums those bucket/day peaks. Missing bucket/day samples remain absent evidence, not zero. Analytics sampling may omit the true daily peak; storage-class attribution is not verified by the documented dataset, and incomplete multipart upload bytes are not exposed. The result is a lower-bound estimate, not a billing measurement.",
  };
}

export function buildR2UsageReport({ window, operationsRows, storageRows }) {
  if (!window || typeof window.month !== "string" || !Number.isInteger(window.daysInMonth) || window.daysInMonth < 28 || window.daysInMonth > 31 ||
      typeof window.startDate !== "string" || typeof window.endDate !== "string" ||
      typeof window.start !== "string" || typeof window.end !== "string") {
    return baseReport(null, "invalid_month_window");
  }
  const operations = summarizeOperations(operationsRows);
  if (operations.error) return baseReport(window.month, operations.error, operations.details ?? {});
  const storage = summarizeStorage(storageRows, window);
  if (storage.error) return baseReport(window.month, storage.error, storage.details ?? {});

  const observedStatus = operations.totals.classA > R2_FREE_TIER_LIMITS.classAOperationsPerMonth ||
    operations.totals.classB > R2_FREE_TIER_LIMITS.classBOperationsPerMonth
    ? "POTENTIAL_OVER_LIMIT_REQUIRES_STORAGE_CLASS_RECONCILIATION"
    : "NOT_VERIFIED_STORAGE_CLASS_ATTRIBUTION";
  return {
    service: "report-free-tier-r2-usage",
    month: window.month,
    status: "NOT_VERIFIED",
    reason: "owner_dashboard_billing_reconciliation_required",
    limits: R2_FREE_TIER_LIMITS,
    observedStatus,
    analytics: {
      source: "Cloudflare GraphQL Analytics API",
      datasets: ["r2OperationsAdaptiveGroups", "r2StorageAdaptiveGroups"],
      interpretation: "ACCOUNT_WIDE_MONTH_TO_DATE_OBSERVATIONS_NOT_BILLING_AUTHORITATIVE",
      operations: {
        classA: { observedEstimate: operations.totals.classA,monthlyLimit: R2_FREE_TIER_LIMITS.classAOperationsPerMonth },
        classB: { observedEstimate: operations.totals.classB,monthlyLimit: R2_FREE_TIER_LIMITS.classBOperationsPerMonth },
        free: { observedEstimate: operations.totals.free },
        authFailuresNotBillable: operations.totals.authFailuresNotBillable,
        forbiddenStatusConservativelyCounted: operations.totals.forbiddenStatusConservativelyCounted,
        byAction: operations.byAction,
      },
      storage,
      unverified: {
        standardVsInfrequentAccessOperationAttribution: "NOT_VERIFIED",
        infrequentAccessDataRetrieval: "NOT_MEASURED",
        bandwidthDataset: "NOT_QUERIED",
      },
    },
    details: {},
    caveat: "The Free allowance applies only to Standard storage. This account-wide analytics report cannot reliably attribute storage class for operations or storage; Infrequent Access data retrieval and bandwidth are not measured. It never promotes the budget gate to PASS. Reconcile the same billing period with Cloudflare Dashboard and billing.",
  };
}

export async function fetchR2Analytics({ accountId, apiToken, window, fetchImpl = globalThis.fetch, timeoutMs = R2_ANALYTICS_TIMEOUT_MS }) {
  if (!window || typeof window.month !== "string" || typeof window.start !== "string" || typeof window.end !== "string") {
    return baseReport(window?.month ?? null, "invalid_month_window");
  }
  if (typeof accountId !== "string" || accountId.trim() === "" ||
      typeof apiToken !== "string" || apiToken.trim() === "") {
    return baseReport(window?.month ?? null, "missing_account_id_or_api_token");
  }
  if (typeof fetchImpl !== "function") return baseReport(window?.month ?? null, "fetch_unavailable");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    return baseReport(window?.month ?? null, "invalid_timeout");
  }

  let response;
  try {
    response = await fetchImpl(GRAPHQL_ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + apiToken.trim(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: R2_ANALYTICS_QUERY,
        variables: { accountTag: accountId.trim(), start: window.start, end: window.end },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return baseReport(window?.month ?? null, "analytics_request_failed");
  }
  if (!response || response.ok !== true) {
    return baseReport(window?.month ?? null, "analytics_http_error", {
      httpStatus: Number.isInteger(response?.status) ? response.status : null,
    });
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return baseReport(window?.month ?? null, "analytics_response_not_json");
  }
  if (!payload || typeof payload !== "object" ||
      (payload.errors !== undefined && payload.errors !== null && !Array.isArray(payload.errors))) {
    return baseReport(window?.month ?? null, "malformed_analytics_response");
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    return baseReport(window?.month ?? null, "analytics_graphql_error", { errorCount: payload.errors.length });
  }
  const accounts = payload.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) {
    return baseReport(window?.month ?? null, "account_analytics_data_missing_or_ambiguous");
  }
  return buildR2UsageReport({
    window,
    operationsRows: accounts[0]?.r2OperationsAdaptiveGroups,
    storageRows: accounts[0]?.r2StorageAdaptiveGroups,
  });
}

export async function runCli({ env = process.env, argv = process.argv.slice(2), now = new Date(), fetchImpl = globalThis.fetch } = {}) {
  if (argv.length > 0) return baseReport(null, "unsupported_argument");
  let window;
  try {
    window = getCurrentUtcMonthWindow(now);
  } catch {
    return baseReport(null, "invalid_clock");
  }
  return fetchR2Analytics({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: env.CLOUDFLARE_API_TOKEN,
    window,
    fetchImpl,
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const report = await runCli();
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
