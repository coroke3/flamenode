import { pathToFileURL } from "node:url";
import { getPreviousUtcDate, validateCompletedUtcDate } from "./report-free-tier-kv-usage.mjs";
import { analyticsRequestScope, fetchAnalyticsJson } from "./free-tier-analytics-response.mjs";

export const QUEUE_FREE_TIER_LIMITS = Object.freeze({
  operationsPerDay: 10_000,
  queuesPerAccount: 10_000,
  operationChunkBytes: 64_000,
  maxMessageSizeBytes: 128_000,
  freeRetentionHours: 24,
});
export const QUEUE_PLATFORM_LIMITS = Object.freeze({
  messageRetries: 100,
  maxConsumerBatchSize: 100,
  maxMessagesPerSendBatch: 100,
  maxSendBatchBytes: 256_000,
  maxBatchWaitSeconds: 60,
  messagesPerSecondPerQueue: 5_000,
  maxMessageRetentionDays: 14,
  backlogBytesPerQueue: 25_000_000_000,
  pushConsumerConcurrency: 250,
  consumerWallTimeSeconds: 900,
  consumerCpuDefaultMs: 30_000,
  consumerCpuMaxMs: 300_000,
  visibilityTimeoutSeconds: 43_200,
  delaySeconds: 86_400,
});
export const MAX_QUEUE_ANALYTICS_ROWS = 10_000;
export const QUEUE_ANALYTICS_TIMEOUT_MS = 15_000;
export const QUEUE_ANALYTICS_QUERY = [
  "query FlameNodeQueueBudget($accountTag: string!, $startDate: Date!, $endDate: Date!, $startTime: Time!, $endTime: Time!) {",
  "  viewer {",
  "    accounts(filter: { accountTag: $accountTag }) {",
  "      queueMessageOperationsAdaptiveGroups(filter: { date_geq: $startDate, date_leq: $endDate }, limit: " + MAX_QUEUE_ANALYTICS_ROWS + ") {",
  "        sum { billableOperations bytes }",
  "        dimensions { queueId actionType consumerType outcome }",
  "      }",
  "      queueBacklogAdaptiveGroups(filter: { datetime_geq: $startTime, datetime_leq: $endTime }, limit: " + MAX_QUEUE_ANALYTICS_ROWS + ") {",
  "        avg { messages bytes sampleInterval }",
  "        dimensions { queueId datetime }",
  "      }",
  "      queueConsumerMetricsAdaptiveGroups(filter: { datetime_geq: $startTime, datetime_leq: $endTime }, limit: " + MAX_QUEUE_ANALYTICS_ROWS + ") {",
  "        avg { concurrency sampleInterval }",
  "        dimensions { queueId datetime }",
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
  // A nonzero decimal string must not silently become a zero observation.
  if (number === 0 && typeof value === "string" && /[1-9]/.test(value)) return null;
  return Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER ? number : null;
}

function isCanonicalUtcDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

// Canonical identity of the represented instant, not its wire spelling.
// Date.parse alone normalizes impossible dates and truncates sub-ms digits.
function utcTimestampKey(value, date) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || !isCanonicalUtcDate(match[1]) ||
      Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return null;
  const timestamp = Date.parse(match[1] + "T" + match[2] + ":" + match[3] + ":" + match[4] + match[6]);
  if (!Number.isFinite(timestamp)) return null;
  const second = new Date(timestamp).toISOString();
  if (second.slice(0, 10) !== date) return null;
  // Equal decimal fractions differ only by trailing zeros. Keep all
  // significant digits so distinct sub-millisecond samples stay distinct.
  const fraction = match[5] ?? "";
  let end = fraction.length;
  while (end > 0 && fraction.charCodeAt(end - 1) === 48) end--;
  // The GraphQL window ends at 23:59:59.999Z, inclusive. Keep exact
  // sub-millisecond identities elsewhere, but reject samples beyond it.
  if (second === date + "T23:59:59.000Z" && end > 3 && fraction.startsWith("999")) return null;
  return second + ":" + fraction.slice(0, end);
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
  const source = "queueBacklogAdaptiveGroups";
  const failure = metricDatasetFailure(rows, source);
  if (failure) return failure;

  const byQueue = new Map();
  const seen = new Set();
  for (const row of rows) {
    const queueID = row?.dimensions?.queueId;
    const datetime = row?.dimensions?.datetime;
    const messages = finiteNonNegativeMetric(row?.avg?.messages);
    const bytes = finiteNonNegativeMetric(row?.avg?.bytes);
    const sampleInterval = finiteNonNegativeMetric(row?.avg?.sampleInterval);
    if (typeof queueID !== "string" || queueID.trim() === "" || queueID !== queueID.trim()) {
      return unavailableMetricDataset(source, "malformed_backlog_queue_dimension");
    }
    const instant = utcTimestampKey(datetime, date);
    if (instant === null) {
      return unavailableMetricDataset(source, "malformed_backlog_timestamp", { queueID });
    }
    if (messages === null) {
      return unavailableMetricDataset(source, "malformed_backlog_messages", { queueID });
    }
    if (bytes === null) {
      return unavailableMetricDataset(source, "malformed_backlog_bytes", { queueID });
    }
    if (sampleInterval === null || sampleInterval <= 0) {
      return unavailableMetricDataset(source, "malformed_backlog_sample_interval", { queueID });
    }
    const key = queueID + "\u0000" + instant;
    if (seen.has(key)) return unavailableMetricDataset(source, "duplicate_backlog_group", { queueID, datetime });
    seen.add(key);

    const current = byQueue.get(queueID) ?? {
      queueID,
      sampleCount: 0,
      maxObservedSampleAverageMessages: 0,
      maxObservedSampleAverageBytes: 0,
      minObservedSampleInterval: null,
      maxObservedSampleInterval: 0,
    };
    current.sampleCount += 1;
    current.maxObservedSampleAverageMessages = Math.max(current.maxObservedSampleAverageMessages, messages);
    current.maxObservedSampleAverageBytes = Math.max(current.maxObservedSampleAverageBytes, bytes);
    current.minObservedSampleInterval = current.minObservedSampleInterval === null
      ? sampleInterval
      : Math.min(current.minObservedSampleInterval, sampleInterval);
    current.maxObservedSampleInterval = Math.max(current.maxObservedSampleInterval, sampleInterval);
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
    const queueID = row?.dimensions?.queueId;
    const datetime = row?.dimensions?.datetime;
    const concurrency = finiteNonNegativeMetric(row?.avg?.concurrency);
    const sampleInterval = finiteNonNegativeMetric(row?.avg?.sampleInterval);
    if (typeof queueID !== "string" || queueID.trim() === "" || queueID !== queueID.trim()) {
      return unavailableMetricDataset(source, "malformed_consumer_queue_dimension");
    }
    const instant = utcTimestampKey(datetime, date);
    if (instant === null) {
      return unavailableMetricDataset(source, "malformed_consumer_timestamp", { queueID });
    }
    if (concurrency === null) {
      return unavailableMetricDataset(source, "malformed_consumer_concurrency", { queueID });
    }
    if (sampleInterval === null || sampleInterval <= 0) {
      return unavailableMetricDataset(source, "malformed_consumer_sample_interval", { queueID });
    }
    const key = queueID + "\u0000" + instant;
    if (seen.has(key)) return unavailableMetricDataset(source, "duplicate_consumer_concurrency_group", { queueID, datetime });
    seen.add(key);

    const current = byQueue.get(queueID) ?? {
      queueID,
      sampleCount: 0,
      maxObservedSampleAverageConcurrency: 0,
      minObservedSampleInterval: null,
      maxObservedSampleInterval: 0,
    };
    current.sampleCount += 1;
    current.maxObservedSampleAverageConcurrency = Math.max(
      current.maxObservedSampleAverageConcurrency,
      concurrency,
    );
    current.minObservedSampleInterval = current.minObservedSampleInterval === null
      ? sampleInterval
      : Math.min(current.minObservedSampleInterval, sampleInterval);
    current.maxObservedSampleInterval = Math.max(current.maxObservedSampleInterval, sampleInterval);
    byQueue.set(queueID, current);
  }

  const queueRows = [...byQueue.values()].sort((a, b) => a.queueID.localeCompare(b.queueID));
  const maxObservedSampleAverageConcurrency = Math.max(
    ...queueRows.map(item => item.maxObservedSampleAverageConcurrency),
  );
  return {
    status: "NOT_VERIFIED",
    source,
    reason: "adaptive_average_is_not_peak_evidence_and_consumer_type_is_not_attributed",
    observedLowerBound: queueRows.length,
    maxObservedSampleAverageConcurrency,
    pushConsumerConcurrencyLimit: QUEUE_PLATFORM_LIMITS.pushConsumerConcurrency,
    observedStatus: maxObservedSampleAverageConcurrency > QUEUE_PLATFORM_LIMITS.pushConsumerConcurrency
      ? "POTENTIAL_OVER_LIMIT"
      : "NOT_VERIFIED",
    warningBasis: "The 250 invocation limit is push-based only; this dataset has no consumer-type dimension.",
    byQueue: queueRows,
  };
}

function summarizeDelayedBacklogDataset(rows, date) {
  const source = "queueDelayedBacklogAdaptiveGroups";
  const failure = metricDatasetFailure(rows, source);
  if (failure) return failure;

  const byQueue = new Map();
  const seen = new Set();
  for (const row of rows) {
    const queueID = row?.dimensions?.queueId;
    const datetime = row?.dimensions?.datetime;
    const messages = finiteNonNegativeMetric(row?.avg?.messages);
    const sampleInterval = finiteNonNegativeMetric(row?.avg?.sampleInterval);
    if (typeof queueID !== "string" || queueID.trim() === "" || queueID !== queueID.trim()) {
      return unavailableMetricDataset(source, "malformed_delayed_backlog_queue_dimension");
    }
    const instant = utcTimestampKey(datetime, date);
    if (instant === null) {
      return unavailableMetricDataset(source, "malformed_delayed_backlog_timestamp", { queueID });
    }
    if (messages === null) {
      return unavailableMetricDataset(source, "malformed_delayed_backlog_messages", { queueID });
    }
    if (sampleInterval === null || sampleInterval <= 0) {
      return unavailableMetricDataset(source, "malformed_delayed_backlog_sample_interval", { queueID });
    }
    const key = queueID + "\u0000" + instant;
    if (seen.has(key)) return unavailableMetricDataset(source, "duplicate_delayed_backlog_group", { queueID, datetime });
    seen.add(key);

    const current = byQueue.get(queueID) ?? {
      queueID,
      sampleCount: 0,
      maxObservedSampleAverageMessages: 0,
      minObservedSampleInterval: null,
      maxObservedSampleInterval: 0,
    };
    current.sampleCount += 1;
    current.maxObservedSampleAverageMessages = Math.max(current.maxObservedSampleAverageMessages, messages);
    current.minObservedSampleInterval = current.minObservedSampleInterval === null
      ? sampleInterval
      : Math.min(current.minObservedSampleInterval, sampleInterval);
    current.maxObservedSampleInterval = Math.max(current.maxObservedSampleInterval, sampleInterval);
    byQueue.set(queueID, current);
  }

  const queueRows = [...byQueue.values()].sort((a, b) => a.queueID.localeCompare(b.queueID));
  return {
    status: "NOT_VERIFIED",
    source,
    reason: "adaptive_average_is_not_realtime_or_peak_evidence",
    observedLowerBound: queueRows.length,
    maxObservedSampleAverageMessages: Math.max(
      ...queueRows.map(item => item.maxObservedSampleAverageMessages),
    ),
    byteLimitAssessment: "NOT_AVAILABLE_DATASET_EXPOSES_MESSAGES_ONLY",
    byQueue: queueRows,
  };
}

export function buildQueueUsageReport({ date, rows, backlogRows, delayedBacklogRows, delayedBacklogQueried = true, consumerConcurrencyRows }) {
  if (!isCanonicalUtcDate(date)) return baseReport(date, "invalid_utc_date");
  // Operations can be unavailable while independently validated adaptive
  // datasets contain positive warnings. Never promote partial data to PASS.
  const failOperations = (reason, details) => {
    const report = baseReport(date, reason, details);
    const backlog = summarizeBacklogDataset(backlogRows, date);
    const delayed = delayedBacklogQueried
      ? summarizeDelayedBacklogDataset(delayedBacklogRows, date) : null;
    const concurrency = summarizeConsumerConcurrencyDataset(consumerConcurrencyRows, date);
    const partialWarning = {};
    if (backlog.observedStatus === "POTENTIAL_OVER_LIMIT") {
      partialWarning.backlog = {
        source: backlog.source,
        maxObservedSampleAverageBytes: backlog.maxObservedSampleAverageBytes,
        perQueueBacklogLimitBytes: backlog.perQueueBacklogLimitBytes,
      };
    }
    if (concurrency.observedStatus === "POTENTIAL_OVER_LIMIT") {
      partialWarning.consumerConcurrency = {
        source: concurrency.source,
        maxObservedSampleAverageConcurrency: concurrency.maxObservedSampleAverageConcurrency,
        pushConsumerConcurrencyLimit: concurrency.pushConsumerConcurrencyLimit,
        warningBasis: concurrency.warningBasis,
      };
    }
    const ids = new Set();
    for (const dataset of [backlog, delayed, concurrency]) {
      for (const item of dataset?.byQueue ?? []) ids.add(item.queueID);
    }
    if (ids.size > QUEUE_FREE_TIER_LIMITS.queuesPerAccount) {
      partialWarning.queues = {
        observedLowerBound: ids.size,
        includedPerAccount: QUEUE_FREE_TIER_LIMITS.queuesPerAccount,
      };
    }
    if (Object.keys(partialWarning).length === 0) return report;
    return {
      ...report,
      observedStatus: "POTENTIAL_OVER_LIMIT",
      partialWarning: { status: "NOT_VERIFIED", observedStatus: "POTENTIAL_OVER_LIMIT", ...partialWarning },
    };
  };
  if (!Array.isArray(rows) || rows.length === 0) return failOperations("missing_operations_dataset");
  if (rows.length >= MAX_QUEUE_ANALYTICS_ROWS) {
    return failOperations("analytics_row_limit_reached", { rowLimit: MAX_QUEUE_ANALYTICS_ROWS });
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
  let consumerAttributionComplete = true;
  let consumerAttributionGroups = 0;

  for (const row of rows) {
    const queueID = row?.dimensions?.queueId;
    const actionType = row?.dimensions?.actionType;
    const rawConsumerType = row?.dimensions?.consumerType ?? null;
    const rawOutcome = row?.dimensions?.outcome ?? null;
    if (typeof queueID !== "string" || queueID.trim() === "" || queueID !== queueID.trim() ||
        typeof actionType !== "string" ||
        (rawConsumerType !== null && typeof rawConsumerType !== "string") ||
        (rawOutcome !== null && typeof rawOutcome !== "string")) {
      return failOperations("malformed_queue_dimension");
    }
    if (!Object.hasOwn(ACTION_TYPES, actionType)) {
      return failOperations("unknown_action_type", { actionType });
    }
    const action = ACTION_TYPES[actionType];
    const consumerType = rawConsumerType === "worker" || rawConsumerType === "http"
      ? rawConsumerType
      : null;
    const outcome = rawOutcome === "success" || rawOutcome === "dlq" || rawOutcome === "fail"
      ? rawOutcome
      : null;
    if (action === "write") {
      if (rawConsumerType !== null || rawOutcome !== null) consumerAttributionComplete = false;
    } else {
      consumerAttributionGroups += 1;
      if (consumerType === null ||
          (action === "read" && rawOutcome !== null) ||
          (action === "delete" && outcome === null)) {
        consumerAttributionComplete = false;
      }
    }
    const operations = finiteNonNegative(row?.sum?.billableOperations);
    const bytes = finiteNonNegative(row?.sum?.bytes);
    if (operations === null) return failOperations("malformed_operation_count", { queueID, actionType });
    if (bytes === null) return failOperations("malformed_operation_bytes", { queueID, actionType });

    const key = JSON.stringify([queueID, actionType, rawConsumerType, rawOutcome]);
    if (seen.has(key)) return failOperations("duplicate_operation_group", { queueID, actionType });
    seen.add(key);

    const nextTotal = addWithinSafeRange(totals.total, operations);
    const nextAction = addWithinSafeRange(totals[action], operations);
    const nextBytes = addWithinSafeRange(totals.bytes, bytes);
    if (nextTotal === null || nextAction === null || nextBytes === null) {
      return failOperations("operation_aggregate_overflow", { queueID, actionType });
    }
    totals.total = nextTotal;
    totals[action] = nextAction;
    totals.bytes = nextBytes;

    const current = byQueue.get(queueID) ?? {
      queueID,
      operations: 0,
      bytes: 0,
      billableOperationsByConsumerType: {
        read: { worker: 0, http: 0, unattributed: 0 },
        delete: { worker: 0, http: 0, unattributed: 0 },
      },
      deleteBillableOperationsByOutcome: { success: 0, dlq: 0, fail: 0, unattributed: 0 },
    };
    const queueOperations = addWithinSafeRange(current.operations, operations);
    const queueBytes = addWithinSafeRange(current.bytes, bytes);
    if (queueOperations === null || queueBytes === null) {
      return failOperations("queue_aggregate_overflow", { queueID });
    }
    current.operations = queueOperations;
    current.bytes = queueBytes;
    if (action !== "write") {
      const consumerBucket = consumerType ?? "unattributed";
      const consumerTotal = addWithinSafeRange(current.billableOperationsByConsumerType[action][consumerBucket], operations);
      if (consumerTotal === null) return failOperations("consumer_attribution_overflow", { queueID, actionType });
      current.billableOperationsByConsumerType[action][consumerBucket] = consumerTotal;
    }
    if (action === "delete") {
      const outcomeBucket = outcome ?? "unattributed";
      const outcomeTotal = addWithinSafeRange(current.deleteBillableOperationsByOutcome[outcomeBucket], operations);
      if (outcomeTotal === null) return failOperations("delete_outcome_overflow", { queueID });
      current.deleteBillableOperationsByOutcome[outcomeBucket] = outcomeTotal;
    }
    byQueue.set(queueID, current);
  }

  const backlog = summarizeBacklogDataset(backlogRows, date);
  // Deliberately omitted optional data is not a missing provider receipt.
  const delayedBacklog = delayedBacklogQueried
    ? summarizeDelayedBacklogDataset(delayedBacklogRows, date)
    : { ...unavailableMetricDataset("queueDelayedBacklogAdaptiveGroups", "not_queried"), queryStatus: "NOT_QUERIED" };
  const consumerConcurrency = summarizeConsumerConcurrencyDataset(consumerConcurrencyRows, date);
  const observedQueueIds = new Set(byQueue.keys());
  for (const item of backlog.byQueue ?? []) observedQueueIds.add(item.queueID);
  for (const item of delayedBacklog.byQueue ?? []) observedQueueIds.add(item.queueID);
  for (const item of consumerConcurrency.byQueue ?? []) observedQueueIds.add(item.queueID);

  const operationsStatus = totals.total > QUEUE_FREE_TIER_LIMITS.operationsPerDay
    ? "POTENTIAL_OVER_LIMIT"
    : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS";
  const queueCountStatus = observedQueueIds.size > QUEUE_FREE_TIER_LIMITS.queuesPerAccount
    ? "POTENTIAL_OVER_LIMIT"
    : "NOT_VERIFIED";
  const observedStatus = operationsStatus === "POTENTIAL_OVER_LIMIT" ||
    queueCountStatus === "POTENTIAL_OVER_LIMIT" ||
    backlog.observedStatus === "POTENTIAL_OVER_LIMIT" ||
    consumerConcurrency.observedStatus === "POTENTIAL_OVER_LIMIT"
    ? "POTENTIAL_OVER_LIMIT"
    : "NOT_VERIFIED";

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
        consumerAttribution: {
          status: "NOT_VERIFIED",
          observedStatus: consumerAttributionGroups > 0 && consumerAttributionComplete
            ? "DIMENSIONS_PRESENT"
            : "NOT_VERIFIED",
          observedGroups: consumerAttributionGroups,
          byQueue: [...byQueue.values()]
            .sort((a, b) => a.queueID.localeCompare(b.queueID))
            .map(({ queueID, billableOperationsByConsumerType, deleteBillableOperationsByOutcome }) => ({
              queueID,
              billableOperationsByConsumerType,
              deleteBillableOperationsByOutcome,
            })),
          note: "Values are sums of billableOperations, not message counts. Read/Delete groups are classified by consumerType (worker/http); Delete groups are classified by outcome (success/dlq/fail). Missing or unknown dimensions remain unattributed. Adaptive estimates are not billing-authoritative.",
        },
      },
      queues: {
        observedLowerBound: observedQueueIds.size,
        includedPerAccount: QUEUE_FREE_TIER_LIMITS.queuesPerAccount,
        status: queueCountStatus,
        byQueue: [...byQueue.values()]
          .sort((a, b) => a.queueID.localeCompare(b.queueID))
          .map(({ queueID, operations, bytes }) => ({ queueID, operations, bytes })),
        note: "Observed Queue IDs are a lower bound; inactive or unobserved queues may be omitted from all analytics datasets.",
      },
      backlog,
      delayedBacklog,
      consumerConcurrency,
      unverified: {
        realtimeBacklog: "NOT_QUERIED",
        peakBacklog: "NOT_VERIFIED_ADAPTIVE_AVERAGE_NOT_PEAK",
        delayedBacklogBytes: "NOT_AVAILABLE",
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

  const variables = {
    accountTag: trimmedAccountId,
    startDate: date,
    endDate: date,
    startTime: date + "T00:00:00.000Z",
    endTime: date + "T23:59:59.999Z",
  };
  const requestScope = analyticsRequestScope(QUEUE_ANALYTICS_QUERY, variables);
  const withScope = report => ({ ...report, requestScope });
  const decoded = await fetchAnalyticsJson(GRAPHQL_ENDPOINT, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: "Bearer " + trimmedToken,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query: QUEUE_ANALYTICS_QUERY, variables }),
  }, fetchImpl, timeoutMs);
  if (decoded.error) {
    const reason = ["analytics_redirected_response", "analytics_partial_response"].includes(decoded.error)
      ? "analytics_incomplete_http_receipt" : decoded.error;
    return withScope(baseReport(date, reason, decoded.details));
  }
  const { payload } = decoded;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
      (payload.errors !== undefined && payload.errors !== null && !Array.isArray(payload.errors))) {
    return withScope(baseReport(date, "malformed_analytics_response"));
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    return withScope(baseReport(date, "analytics_graphql_error"));
  }
  const accounts = payload.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) {
    return withScope(baseReport(date, "ambiguous_or_missing_account"));
  }
  const account = accounts[0];
  return withScope(buildQueueUsageReport({
    date,
    rows: account?.queueMessageOperationsAdaptiveGroups,
    backlogRows: account?.queueBacklogAdaptiveGroups,
    delayedBacklogQueried: false,
    consumerConcurrencyRows: account?.queueConsumerMetricsAdaptiveGroups,
  }));
}

export async function runCli({
  env = process.env,
  argv = process.argv.slice(2),
  now = new Date(),
  fetchImpl = globalThis.fetch,
} = {}) {
  let date;
  try { date = getPreviousUtcDate(now); }
  catch { return baseReport(null, "invalid_clock"); }
  let seenDate = false;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--date") {
      if (seenDate) return baseReport(date, "duplicate_date_argument");
      seenDate = true;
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
