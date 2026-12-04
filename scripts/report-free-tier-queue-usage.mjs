import { pathToFileURL } from "node:url";
import { getPreviousUtcDate, validateCompletedUtcDate } from "./report-free-tier-kv-usage.mjs";

export const QUEUE_FREE_TIER_LIMITS = Object.freeze({
  operationsPerDay: 10_000,
  queuesPerAccount: 10_000,
  operationChunkBytes: 64_000,
  maxMessageSizeBytes: 128_000,
  freeRetentionHours: 24,
});
export const QUEUE_PLATFORM_LIMITS = Object.freeze({
  backlogBytesPerQueue: 25_000_000_000,
  pushConsumerConcurrency: 250,
});
export const MAX_QUEUE_ANALYTICS_ROWS = 10_000;
export const QUEUE_ANALYTICS_TIMEOUT_MS = 15_000;
export const QUEUE_ANALYTICS_QUERY = [
  "query FlameNodeQueueBudget($accountTag: string!, $startDate: Date!, $endDate: Date!, $startTime: Time!, $endTime: Time!) {",
  "  viewer {",
  "    accounts(filter: { accountTag: $accountTag }) {",
  "      queueMessageOperationsAdaptiveGroups(filter: { date_geq: $startDate, date_leq: $endDate }, limit: " + MAX_QUEUE_ANALYTICS_ROWS + ") {",
  "        sum { billableOperations bytes }",
  "        dimensions { queueID actionType }",
  "      }",
  "      queuesBacklogAdaptiveGroups(filter: { datetime_geq: $startTime, datetime_leq: $endTime }, limit: " + MAX_QUEUE_ANALYTICS_ROWS + ") {",
  "        avg { messages bytes }",
  "        dimensions { queueID datetime }",
  "      }",
  "      queueConsumerMetricsAdaptiveGroups(filter: { datetime_geq: $startTime, datetime_leq: $endTime }, limit: " + MAX_QUEUE_ANALYTICS_ROWS + ") {",
  "        avg { concurrency }",
  "        dimensions { queueID datetime }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const ACTION_TYPES = Object.freeze({
  WriteMessage: "write",
  ReadMessage: "read",
  DeleteMessage: "delete",
});

function finiteNonNegative(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^\d+$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function finiteNonNegativeMetric(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER ? number : null;
}

function isCanonicalUtcDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isUtcTimestampWithinDate(value, date) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  ) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date;
}

function baseReport(date, reason, details = {}) {
  return {
    status: "NOT_VERIFIED",
    source: "cloudflare_graphql_analytics",
    date,
    observedStatus: "NOT_VERIFIED",
    reason,
    details,
    analytics: null,
    acceptance: "NOT_VERIFIED",
    note: "Adaptive analytics is not billing-authoritative. Reconcile the same UTC day with Cloudflare Dashboard and usage/billing before acceptance.",
  };
}

function addWithinSafeRange(current, value) {
  if (!Number.isSafeInteger(current) || !Number.isSafeInteger(value) || value < 0) return null;
  const result = current + value;
  return Number.isSafeInteger(result) ? result : null;
}

function unavailableMetricDataset(source, reason, details = {}) {
  return {
    status: "NOT_VERIFIED",
    source,
    reason,
    observedLowerBound: null,
    byQueue: null,
    ...details,
  };
}

function metricDatasetFailure(rows, source) {
  if (rows === undefined || rows === null) return unavailableMetricDataset(source, "missing_dataset");
  if (!Array.isArray(rows)) return unavailableMetricDataset(source, "malformed_dataset");
  if (rows.length === 0) return unavailableMetricDataset(source, "no_observations_or_inactive_queues");
  if (rows.length >= MAX_QUEUE_ANALYTICS_ROWS) {
    return unavailableMetricDataset(source, "analytics_row_limit_reached", {
      rowLimit: MAX_QUEUE_ANALYTICS_ROWS,
    });
  }
  return null;
}

function summarizeBacklogDataset(rows, date) {
  const source = "queuesBacklogAdaptiveGroups";
  const failure = metricDatasetFailure(rows, source);
  if (failure) return failure;

  const byQueue = new Map();
  const seen = new Set();
  for (const row of rows) {
    const queueID = row?.dimensions?.queueID;
    const datetime = row?.dimensions?.datetime;
    const messages = finiteNonNegativeMetric(row?.avg?.messages);
    const bytes = finiteNonNegativeMetric(row?.avg?.bytes);
    if (typeof queueID !== "string" || queueID.trim() === "" || queueID !== queueID.trim()) {
      return unavailableMetricDataset(source, "malformed_backlog_queue_dimension");
    }
    if (!isUtcTimestampWithinDate(datetime, date)) {
      return unavailableMetricDataset(source, "malformed_backlog_timestamp", { queueID });
    }
    if (messages === null) {
      return unavailableMetricDataset(source, "malformed_backlog_messages", { queueID });
    }
    if (bytes === null) {
      return unavailableMetricDataset(source, "malformed_backlog_bytes", { queueID });
    }
    const key = queueID + "\u0000" + datetime;
    if (seen.has(key)) return unavailableMetricDataset(source, "duplicate_backlog_group", { queueID, datetime });
    seen.add(key);

    const current = byQueue.get(queueID) ?? {
      queueID,
      sampleCount: 0,
      maxObservedSampleAverageMessages: 0,
      maxObservedSampleAverageBytes: 0,
    };
    current.sampleCount += 1;
    current.maxObservedSampleAverageMessages = Math.max(current.maxObservedSampleAverageMessages, messages);
    current.maxObservedSampleAverageBytes = Math.max(current.maxObservedSampleAverageBytes, bytes);
    byQueue.set(queueID, current);
  }

  const queueRows = [...byQueue.values()].sort((a, b) => a.queueID.localeCompare(b.queueID));
  const maxMessages = Math.max(...queueRows.map(item => item.maxObservedSampleAverageMessages));
  const maxBytes = Math.max(...queueRows.map(item => item.maxObservedSampleAverageBytes));
  return {
    status: "NOT_VERIFIED",
    source,
    reason: "adaptive_average_is_not_realtime_or_peak_evidence",
    observedLowerBound: queueRows.length,
    maxObservedSampleAverageMessages: maxMessages,
    maxObservedSampleAverageBytes: maxBytes,
    perQueueBacklogLimitBytes: QUEUE_PLATFORM_LIMITS.backlogBytesPerQueue,
    observedStatus: maxBytes > QUEUE_PLATFORM_LIMITS.backlogBytesPerQueue
      ? "POTENTIAL_OVER_LIMIT"
      : "NOT_VERIFIED",
    byQueue: queueRows,
  };
}

function summarizeConsumerConcurrencyDataset(rows, date) {
  const source = "queueConsumerMetricsAdaptiveGroups";
  const failure = metricDatasetFailure(rows, source);
  if (failure) return failure;

  const byQueue = new Map();
  const seen = new Set();
  for (const row of rows) {
    const queueID = row?.dimensions?.queueID;
    const datetime = row?.dimensions?.datetime;
    const concurrency = finiteNonNegativeMetric(row?.avg?.concurrency);
    if (typeof queueID !== "string" || queueID.trim() === "" || queueID !== queueID.trim()) {
      return unavailableMetricDataset(source, "malformed_consumer_queue_dimension");
    }
    if (!isUtcTimestampWithinDate(datetime, date)) {
      return unavailableMetricDataset(source, "malformed_consumer_timestamp", { queueID });
    }
    if (concurrency === null) {
      return unavailableMetricDataset(source, "malformed_consumer_concurrency", { queueID });
    }
    const key = queueID + "\u0000" + datetime;
    if (seen.has(key)) return unavailableMetricDataset(source, "duplicate_consumer_concurrency_group", { queueID, datetime });
    seen.add(key);

    const current = byQueue.get(queueID) ?? {
      queueID,
      sampleCount: 0,
      maxObservedSampleAverageConcurrency: 0,
    };
    current.sampleCount += 1;
    current.maxObservedSampleAverageConcurrency = Math.max(
      current.maxObservedSampleAverageConcurrency,
      concurrency,
    );
    byQueue.set(queueID, current);
  }

  const queueRows = [...byQueue.values()].sort((a, b) => a.queueID.localeCompare(b.queueID));
  return {
    status: "NOT_VERIFIED",
    source,
    reason: "adaptive_average_is_not_peak_evidence_and_push_pull_mode_is_not_attributed",
    observedLowerBound: queueRows.length,
    maxObservedSampleAverageConcurrency: Math.max(
      ...queueRows.map(item => item.maxObservedSampleAverageConcurrency),
    ),
    pushConsumerConcurrencyLimit: QUEUE_PLATFORM_LIMITS.pushConsumerConcurrency,
    byQueue: queueRows,
  };
}

export function buildQueueUsageReport({ date, rows, backlogRows, consumerConcurrencyRows }) {
  if (!isCanonicalUtcDate(date)) return baseReport(date, "invalid_utc_date");
  if (!Array.isArray(rows) || rows.length === 0) return baseReport(date, "missing_operations_dataset");
  if (rows.length >= MAX_QUEUE_ANALYTICS_ROWS) {
    return baseReport(date, "analytics_row_limit_reached", { rowLimit: MAX_QUEUE_ANALYTICS_ROWS });
  }

  const totals = {
    total: 0,
    write: 0,
    read: 0,
    delete: 0,
    bytes: 0,
  };
  const byQueue = new Map();
  const seen = new Set();

  for (const row of rows) {
    const queueID = row?.dimensions?.queueID;
    const actionType = row?.dimensions?.actionType;
    const action = ACTION_TYPES[actionType];
    if (typeof queueID !== "string" || queueID.trim() === "" || queueID !== queueID.trim()) {
      return baseReport(date, "malformed_queue_dimension");
    }
    if (!action) return baseReport(date, "unknown_action_type", { actionType });
    const operations = finiteNonNegative(row?.sum?.billableOperations);
    const bytes = finiteNonNegative(row?.sum?.bytes);
    if (operations === null) return baseReport(date, "malformed_operation_count", { queueID, actionType });
    if (bytes === null) return baseReport(date, "malformed_operation_bytes", { queueID, actionType });

    const key = queueID + "\u0000" + actionType;
    if (seen.has(key)) return baseReport(date, "duplicate_operation_group", { queueID, actionType });
    seen.add(key);

    const nextTotal = addWithinSafeRange(totals.total, operations);
    const nextAction = addWithinSafeRange(totals[action], operations);
    const nextBytes = addWithinSafeRange(totals.bytes, bytes);
    if (nextTotal === null || nextAction === null || nextBytes === null) {
      return baseReport(date, "operation_aggregate_overflow", { queueID, actionType });
    }
    totals.total = nextTotal;
    totals[action] = nextAction;
    totals.bytes = nextBytes;

    const current = byQueue.get(queueID) ?? { queueID, operations: 0, bytes: 0 };
    const queueOperations = addWithinSafeRange(current.operations, operations);
    const queueBytes = addWithinSafeRange(current.bytes, bytes);
    if (queueOperations === null || queueBytes === null) {
      return baseReport(date, "queue_aggregate_overflow", { queueID });
    }
    current.operations = queueOperations;
    current.bytes = queueBytes;
    byQueue.set(queueID, current);
  }

  const backlog = summarizeBacklogDataset(backlogRows, date);
  const consumerConcurrency = summarizeConsumerConcurrencyDataset(consumerConcurrencyRows, date);
  const observedQueueIds = new Set(byQueue.keys());
  for (const item of backlog.byQueue ?? []) observedQueueIds.add(item.queueID);
  for (const item of consumerConcurrency.byQueue ?? []) observedQueueIds.add(item.queueID);

  const operationsStatus = totals.total > QUEUE_FREE_TIER_LIMITS.operationsPerDay
    ? "POTENTIAL_OVER_LIMIT"
    : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS";
  const queueCountStatus = observedQueueIds.size > QUEUE_FREE_TIER_LIMITS.queuesPerAccount
    ? "POTENTIAL_OVER_LIMIT"
    : "NOT_VERIFIED";
  const observedStatus = operationsStatus === "POTENTIAL_OVER_LIMIT" ||
    queueCountStatus === "POTENTIAL_OVER_LIMIT" ||
    backlog.observedStatus === "POTENTIAL_OVER_LIMIT"
    ? "POTENTIAL_OVER_LIMIT"
    : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS";

  return {
    status: "NOT_VERIFIED",
    source: "cloudflare_graphql_analytics",
    date,
    observedStatus,
    reason: "dashboard_billing_reconciliation_required",
    analytics: {
      operations: {
        total: {
          observedEstimate: totals.total,
          dailyLimit: QUEUE_FREE_TIER_LIMITS.operationsPerDay,
          observedStatus: operationsStatus,
        },
        write: { observedEstimate: totals.write },
        read: { observedEstimate: totals.read },
        delete: { observedEstimate: totals.delete },
        bytes: { observedEstimate: totals.bytes },
      },
      queues: {
        observedLowerBound: observedQueueIds.size,
        includedPerAccount: QUEUE_FREE_TIER_LIMITS.queuesPerAccount,
        status: queueCountStatus,
        byQueue: [...byQueue.values()].sort((a, b) => a.queueID.localeCompare(b.queueID)),
        note: "Observed Queue IDs are a lower bound; inactive or unobserved queues may be omitted from all analytics datasets.",
      },
      backlog,
      consumerConcurrency,
      unverified: {
        realtimeBacklog: "NOT_QUERIED",
        peakBacklog: "NOT_VERIFIED_ADAPTIVE_AVERAGE_NOT_PEAK",
        peakConsumerConcurrency: "NOT_VERIFIED_ADAPTIVE_AVERAGE_NOT_PEAK",
        pushVsPullConsumerAttribution: "NOT_VERIFIED",
        billingAuthoritativeUsage: "NOT_VERIFIED",
      },
    },
    acceptance: "NOT_VERIFIED",
    note: "Adaptive analytics averages and estimates are not billing-authoritative or real-time peak evidence. Missing or inactive datasets are not zero. Reconcile the same UTC day with Cloudflare Dashboard and usage/billing before acceptance.",
  };
}

export async function fetchQueueAnalytics({
  accountId,
  apiToken,
  date,
  now = new Date(),
  fetchImpl = globalThis.fetch,
  timeoutMs = QUEUE_ANALYTICS_TIMEOUT_MS,
} = {}) {
  const trimmedAccountId = typeof accountId === "string" ? accountId.trim() : "";
  const trimmedToken = typeof apiToken === "string" ? apiToken.trim() : "";
  const window = validateCompletedUtcDate(date, now);
  if (!window.valid) return baseReport(date, window.reason);
  if (!trimmedAccountId || !trimmedToken) {
    return baseReport(date, "missing_account_id_or_api_token");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    return baseReport(date, "invalid_timeout");
  }
  if (typeof fetchImpl !== "function") return baseReport(date, "fetch_unavailable");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(GRAPHQL_ENDPOINT, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + trimmedToken,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: QUEUE_ANALYTICS_QUERY,
        variables: {
          accountTag: trimmedAccountId,
          startDate: date,
          endDate: date,
          startTime: date + "T00:00:00.000Z",
          endTime: date + "T23:59:59.999Z",
        },
      }),
      signal: controller.signal,
    });
    if (!response?.ok) {
      return baseReport(date, "analytics_http_error", { httpStatus: response?.status ?? null });
    }
    const payload = await response.json();
    if (Array.isArray(payload?.errors) && payload.errors.length > 0) {
      return baseReport(date, "analytics_graphql_error");
    }
    const accounts = payload?.data?.viewer?.accounts;
    if (!Array.isArray(accounts) || accounts.length !== 1) {
      return baseReport(date, "ambiguous_or_missing_account");
    }
    const account = accounts[0];
    return buildQueueUsageReport({
      date,
      rows: account?.queueMessageOperationsAdaptiveGroups,
      backlogRows: account?.queuesBacklogAdaptiveGroups,
      consumerConcurrencyRows: account?.queueConsumerMetricsAdaptiveGroups,
    });
  } catch {
    return baseReport(date, "analytics_request_failed");
  } finally {
    clearTimeout(timeout);
  }
}

export async function runCli({
  env = process.env,
  argv = process.argv.slice(2),
  now = new Date(),
  fetchImpl = globalThis.fetch,
} = {}) {
  let date = getPreviousUtcDate(now);
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--date") {
      date = argv[index + 1] ?? "";
      index += 1;
    } else {
      return baseReport(date, "invalid_argument");
    }
  }
  const report = await fetchQueueAnalytics({
    accountId: env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: env.CLOUDFLARE_API_TOKEN,
    date,
    now,
    fetchImpl,
  });
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await runCli();
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (report.status !== "NOT_VERIFIED") process.exitCode = 1;
}
