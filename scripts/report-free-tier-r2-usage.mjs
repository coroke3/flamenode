import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyticsRequestScope, fetchAnalyticsJson } from "./free-tier-analytics-response.mjs";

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
// Analytics prefixes the underlying bucket name with its jurisdiction for restricted buckets.
// Validate the known jurisdiction prefix separately from the unchanged 3-63 character bucket grammar.
const R2_BUCKET_NAME = /^(?:(?:default|eu|us|fedramp|fedramp-high)_)?[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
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
  // Do not let Date.parse normalize an out-of-range clock to another day.
  if (Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59 ||
      Number(value.slice(17, 19)) > 59) return null;
  const datePart = value.slice(0, 10);
  const calendarDate = new Date(datePart + "T00:00:00.000Z");
  if (!Number.isFinite(calendarDate.getTime()) ||
      calendarDate.toISOString().slice(0, 10) !== datePart) return null;
  // Date.parse truncates sub-millisecond precision. Never merge distinct
  // provider samples into one account total, or admit a sample beyond the
  // query boundary by rounding it down. Exact trailing zeros are harmless.
  const fraction = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1];
  if (fraction && /[1-9]/.test(fraction.slice(3))) return null;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const parsed = new Date(timestamp);
  if (!Number.isFinite(parsed.getTime())) return null;
  return { timestamp, day: parsed.toISOString().slice(0, 10) };
}

// Reconstruct the exact CLI UTC month-to-date window rather than retaining
// mutable caller metadata or accepting a mismatched month and query period.
function validatedMonthWindow(window) {
  if (!window || typeof window !== "object" || Array.isArray(window)) return null;
  const end = parseUtcInstant(window.end);
  if (!end) return null;
  const expected = getCurrentUtcMonthWindow(new Date(end.timestamp));
  return Object.keys(expected).every(key => window[key] === expected[key]) ? expected : null;
}

function summarizeOperations(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return { error: "missing_operations_dataset" };
  if (rows.length >= MAX_R2_ANALYTICS_ROWS) return { error: "analytics_row_limit_reached", details: { dataset: "operations", rowLimit: MAX_R2_ANALYTICS_ROWS } };

  const totals = { classA: 0, classB: 0, free: 0, authFailuresNotBillable: 0, forbiddenStatusConservativelyCounted: 0 };
  const byAction = {};
  const byActionStatus = [];
  const seenGroups = new Set();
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

    // GraphQL groups by actionType and responseStatusCode. A repeated
    // group is ambiguous evidence, not a second additive observation.
    const groupKey = JSON.stringify([action, status]);
    if (seenGroups.has(groupKey)) {
      return { error: "duplicate_operation_group", details: { actionType: action, responseStatusCode: status } };
    }
    seenGroups.add(groupKey);
    // Preserve each validated GraphQL group for billing reconciliation.
    // The aggregate alone cannot identify which action supplied a 401.
    byActionStatus.push({
      actionType: action, responseStatusCode: status, observedEstimate: requests,
      operationClass: category,
      countedAs: status === 401 ? "authFailuresNotBillable" : category,
    });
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
  // Stable ordering for saved reports even when GraphQL row order changes.
  byActionStatus.sort((a, b) => a.actionType < b.actionType ? -1
    : a.actionType > b.actionType ? 1 : a.responseStatusCode - b.responseStatusCode);
  return { totals, byAction, byActionStatus };
}

function summarizeStorage(rows, window) {
  if (!Array.isArray(rows) || rows.length === 0) return { error: "missing_storage_dataset" };
  if (rows.length >= MAX_R2_ANALYTICS_ROWS) return { error: "analytics_row_limit_reached", details: { dataset: "storage", rowLimit: MAX_R2_ANALYTICS_ROWS } };

  const startMs = Date.parse(window.start);
  const endMs = Date.parse(window.end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
    return { error: "invalid_month_window" };
  }

  // The queried fields are separate maxima per bucket/datetime group.
  // Their sum is a screening estimate, not a measured simultaneous peak
  // or a mathematical lower bound on actual storage. Preserve same-group
  // aggregation and reject inconsistent bucket coverage as before.
  const byDayAndTimestamp = new Map();
  const seenSamples = new Set();
  const buckets = new Set();
  for (const row of rows) {
    const bucket = row?.dimensions?.bucketName;
    const datetime = row?.dimensions?.datetime;
    const instant = parseUtcInstant(datetime);
    if (typeof bucket !== "string" || !R2_BUCKET_NAME.test(bucket) || !instant ||
        instant.timestamp < startMs || instant.timestamp > endMs) {
      return { error: "malformed_storage_dimension" };
    }
    const timestampKey = `${instant.day}\\u0000${instant.timestamp}`;
    const sampleKey = `${timestampKey}\\u0000${bucket}`;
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

    const sample = byDayAndTimestamp.get(timestampKey) ?? {
      day: instant.day, timestamp: instant.timestamp, buckets: new Set(),
      bytes: 0, largestComponentBytes: 0, objects: 0, uploads: 0, sampleCount: 0,
    };
    sample.bytes += bytes;
    sample.largestComponentBytes = Math.max(sample.largestComponentBytes, payload, metadata);
    sample.objects += objects;
    sample.uploads += uploads;
    sample.sampleCount += 1;
    if (!Number.isSafeInteger(sample.bytes) || !Number.isSafeInteger(sample.objects) ||
        !Number.isSafeInteger(sample.uploads) || !Number.isSafeInteger(sample.sampleCount)) {
      return { error: "storage_count_overflow" };
    }
    sample.buckets.add(bucket);
    byDayAndTimestamp.set(timestampKey, sample);
    buckets.add(bucket);
  }

  const timestampsByDay = new Map();
  for (const sample of byDayAndTimestamp.values()) {
    const daySamples = timestampsByDay.get(sample.day) ?? [];
    daySamples.push(sample);
    timestampsByDay.set(sample.day, daySamples);
  }

  const dailyRows = [];
  for (const [date, samples] of [...timestampsByDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const expectedBuckets = samples[0].buckets;
    for (const sample of samples) {
      if (sample.buckets.size !== expectedBuckets.size ||
          [...expectedBuckets].some(bucket => !sample.buckets.has(bucket))) {
        return { error: "incomplete_storage_timestamp_coverage", details: { date } };
      }
    }
    dailyRows.push({
      date,
      bytes: samples.reduce((max, sample) => Math.max(max, sample.bytes), 0),
      largestReportedComponentBytes: samples.reduce((max, sample) => Math.max(max, sample.largestComponentBytes), 0),
      objects: samples.reduce((max, sample) => Math.max(max, sample.objects), 0),
      uploads: samples.reduce((max, sample) => Math.max(max, sample.uploads), 0),
      bucketCount: expectedBuckets.size,
      // The set is already consistent within this day. Preserve identities
      // and observation bounds for reconciliation, not inferred coverage.
      observedBucketNames: [...expectedBuckets].sort(),
      observedTimestampGroups: samples.length,
      firstObservedAt: new Date(samples.reduce((min, sample) => Math.min(min, sample.timestamp), Infinity)).toISOString(),
      lastObservedAt: new Date(samples.reduce((max, sample) => Math.max(max, sample.timestamp), -Infinity)).toISOString(),
      sampleCount: samples.reduce((sum, sample) => sum + sample.sampleCount, 0),
    });
  }

  // The end date is the current, potentially partial UTC date, not a
  // completed day. Report absent days without zero-filling them. A changed
  // observed bucket set across days may be real lifecycle activity or
  // missing data; neither can be inferred from this dataset alone.
  const observedDates = new Set(dailyRows.map(row => row.date));
  const expectedCompletedUtcDates = [];
  const endDateStart = Date.parse(window.endDate + "T00:00:00.000Z");
  for (let dayStart = startMs; dayStart < endDateStart; dayStart += DAY_MS) {
    expectedCompletedUtcDates.push(new Date(dayStart).toISOString().slice(0, 10));
  }
  const missingCompletedUtcDates = expectedCompletedUtcDates.filter(date => !observedDates.has(date));
  const bucketSetChanges = [];
  for (let index = 1; index < dailyRows.length; index += 1) {
    const previous = dailyRows[index - 1];
    const current = dailyRows[index];
    const before = new Set(previous.observedBucketNames);
    const after = new Set(current.observedBucketNames);
    const newlyObserved = current.observedBucketNames.filter(name => !before.has(name));
    const noLongerObserved = previous.observedBucketNames.filter(name => !after.has(name));
    if (newlyObserved.length || noLongerObserved.length) {
      bucketSetChanges.push({
        previousObservedDate: previous.date,
        observedDate: current.date,
        newlyObserved,
        noLongerObserved,
      });
    }
  }
  const coverage = {
    status: "NOT_VERIFIED",
    expectedCompletedUtcDates,
    missingCompletedUtcDates,
    endDate: window.endDate,
    endDateObserved: observedDates.has(window.endDate),
    bucketSetChanges,
    reason: "A reported date or bucket is not proof of complete observations. The end date is potentially partial. Bucket set changes between observed dates do not establish creation, deletion or missing data; reconcile against the same account and period.",
  };

  const byteDays = dailyRows.reduce((sum, row) => sum + row.bytes, 0);
  if (!Number.isSafeInteger(byteDays)) return { error: "storage_count_overflow" };
  // Compare exact observed byte-days, not a rounded display value. The
  // dataset mixes storage classes, so even an excess is only a warning.
  const bytesPerGbMonth = R2_FREE_TIER_LIMITS.storageBillingPeriodDays * 1_000_000_000;
  const limitByteDays = R2_FREE_TIER_LIMITS.standardStorageGbMonth * bytesPerGbMonth;
  // Keep the exact composite arithmetic and compare before display rounding.
  // Neither the composite nor an individual adaptive component is billing proof.
  const largestComponentByteDays = dailyRows.reduce((sum, row) => sum + row.largestReportedComponentBytes, 0);
  if (!Number.isSafeInteger(largestComponentByteDays)) return { error: "storage_count_overflow" };
  const compositeEstimatedGbMonth = Number(BigInt(byteDays) * 1_000_000n / BigInt(bytesPerGbMonth)) / 1_000_000;
  const warningBasis = largestComponentByteDays > limitByteDays
    ? "LARGEST_REPORTED_COMPONENT_DAILY_ESTIMATES_EXCEED_LIMIT"
    : byteDays > limitByteDays
      ? "COMPOSITE_DAILY_ESTIMATES_ONLY_EXCEED_LIMIT"
      : "COMPOSITE_DAILY_ESTIMATES_AT_OR_BELOW_LIMIT";
  const observedStatus = byteDays > limitByteDays
    ? "POTENTIAL_OVER_LIMIT_REQUIRES_STORAGE_CLASS_RECONCILIATION"
    : "NOT_VERIFIED_STORAGE_CLASS_ATTRIBUTION";
  return {
    observedBuckets: buckets.size,
    bucketAllowance: {
      observedLowerBound: buckets.size,
      includedPerAccount: R2_FREE_TIER_LIMITS.bucketsIncludedPerAccount,
      status: "NOT_VERIFIED",
      reason: "The 10,000-row analytics cap is below the 100,000 included-bucket allowance, and empty buckets may be omitted.",
    },
    observedDays: dailyRows.length,
    coverage,
    maxObservedDailyBytes: dailyRows.reduce((max, row) => Math.max(max, row.bytes), 0),
    // Retain the exact pre-existing count field for reconciliation, but do
    // not label the sum of independent maxima as a lower bound.
    compositeEstimatedGbMonth,
    observedByteDays: byteDays,
    largestReportedComponentByteDays: largestComponentByteDays,
    comparisonBasis: "COMPOSITE_OF_REPORTED_GROUP_MAXIMA_NOT_SIMULTANEOUS_PEAK",
    warningBasis,
    accountPeakStatus: "NOT_VERIFIED",
    documentedStandardStorageLimitByteDays: limitByteDays,
    observedStatus,
    documentedStandardStorageLimitGbMonth: R2_FREE_TIER_LIMITS.standardStorageGbMonth,
    billingPeriodDays: R2_FREE_TIER_LIMITS.storageBillingPeriodDays,
    comparisonStatus: "NOT_VERIFIED",
    daily: dailyRows,
    reason: "For each UTC day, the report sums reported payload and metadata maxima for buckets sharing the same datetime group, then takes the largest composite. Separate field maxima and bucket maxima need not be simultaneous. The composite is a screening estimate, not a lower bound, observed simultaneous account peak or billing measurement. The largest individual reported component is retained separately for warning interpretation; it is still an adaptive estimate. Different bucket coverage fails closed, and missing buckets/days are not zero-filled. Storage-class attribution is not verified by the documented dataset, and incomplete multipart upload bytes are not exposed.",
  };
}

export function buildR2UsageReport({ window, operationsRows, storageRows }) {
  window = validatedMonthWindow(window);
  if (!window) return baseReport(null, "invalid_month_window");
  const operations = summarizeOperations(operationsRows);
  const storage = summarizeStorage(storageRows, window);
  const potentialWarning = "POTENTIAL_OVER_LIMIT_REQUIRES_STORAGE_CLASS_RECONCILIATION";
  const operationsOverLimit = !operations.error &&
    (operations.totals.classA > R2_FREE_TIER_LIMITS.classAOperationsPerMonth ||
     operations.totals.classB > R2_FREE_TIER_LIMITS.classBOperationsPerMonth);
  const storageOverLimit = !storage.error && storage.observedStatus === potentialWarning;
  if (operations.error || storage.error) {
    // Preserve the existing fail-closed error precedence and analytics:null.
    // A failed dataset must not hide a positive warning from the other,
    // independently validated dataset. Do not report partial below-limit
    // observations as reassuring evidence or salvage any invalid dataset.
    const failed = operations.error ? operations : storage;
    const report = baseReport(window.month, failed.error, failed.details ?? {});
    if (operationsOverLimit) {
      report.partialWarning = {
        dataset: "operations", status: "NOT_VERIFIED", observedStatus: potentialWarning,
        classA: { observedEstimate: operations.totals.classA, monthlyLimit: R2_FREE_TIER_LIMITS.classAOperationsPerMonth },
        classB: { observedEstimate: operations.totals.classB, monthlyLimit: R2_FREE_TIER_LIMITS.classBOperationsPerMonth },
      };
    } else if (storageOverLimit) {
      report.partialWarning = {
        dataset: "storage", status: "NOT_VERIFIED", observedStatus: potentialWarning,
        observedByteDays: storage.observedByteDays,
        largestReportedComponentByteDays: storage.largestReportedComponentByteDays,
        documentedStandardStorageLimitByteDays: storage.documentedStandardStorageLimitByteDays,
        warningBasis: storage.warningBasis,
      };
    }
    return report;
  }

  const observedStatus = operationsOverLimit || storageOverLimit
    ? potentialWarning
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
      window,
      operations: {
        classA: { observedEstimate: operations.totals.classA,monthlyLimit: R2_FREE_TIER_LIMITS.classAOperationsPerMonth },
        classB: { observedEstimate: operations.totals.classB,monthlyLimit: R2_FREE_TIER_LIMITS.classBOperationsPerMonth },
        free: { observedEstimate: operations.totals.free },
        authFailuresNotBillable: operations.totals.authFailuresNotBillable,
        forbiddenStatusConservativelyCounted: operations.totals.forbiddenStatusConservativelyCounted,
        byAction: operations.byAction,
        byActionStatus: operations.byActionStatus,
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
  window = validatedMonthWindow(window);
  if (!window) return baseReport(null, "invalid_month_window");
  if (typeof accountId !== "string" || accountId.trim() === "" ||
      typeof apiToken !== "string" || apiToken.trim() === "") {
    return baseReport(window?.month ?? null, "missing_account_id_or_api_token");
  }
  if (typeof fetchImpl !== "function") return baseReport(window?.month ?? null, "fetch_unavailable");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    return baseReport(window?.month ?? null, "invalid_timeout");
  }

  const variables = { accountTag: accountId.trim(), start: window.start, end: window.end };
  const requestScope = analyticsRequestScope(R2_ANALYTICS_QUERY, variables);
  const withScope = report => ({ ...report, requestScope });
  const decoded = await fetchAnalyticsJson(GRAPHQL_ENDPOINT, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: "Bearer " + apiToken.trim(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: R2_ANALYTICS_QUERY,
      variables,
    }),
  }, fetchImpl, timeoutMs);
  if (decoded.error) return withScope(baseReport(window?.month ?? null, decoded.error, decoded.details));
  const { payload } = decoded;
  if (!payload || typeof payload !== "object" ||
      (payload.errors !== undefined && payload.errors !== null && !Array.isArray(payload.errors))) {
    return withScope(baseReport(window?.month ?? null, "malformed_analytics_response"));
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    return withScope(baseReport(window?.month ?? null, "analytics_graphql_error", { errorCount: payload.errors.length }));
  }
  const accounts = payload.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) {
    return withScope(baseReport(window?.month ?? null, "account_analytics_data_missing_or_ambiguous"));
  }
  return withScope(buildR2UsageReport({
    window,
    operationsRows: accounts[0]?.r2OperationsAdaptiveGroups,
    storageRows: accounts[0]?.r2StorageAdaptiveGroups,
  }));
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
