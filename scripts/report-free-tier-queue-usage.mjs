#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPreviousUtcDate, validateCompletedUtcDate } from "./report-free-tier-kv-usage.mjs";

export const QUEUE_FREE_TIER_LIMITS = Object.freeze({
  operationsPerDay: 10_000,
  queuesPerAccount: 10_000,
  operationChunkBytes: 64_000,
  maxMessageSizeBytes: 128_000,
  freeRetentionHours: 24,
});

export const MAX_QUEUE_ANALYTICS_ROWS = 10_000;
export const QUEUE_ANALYTICS_TIMEOUT_MS = 15_000;

export const QUEUE_ANALYTICS_QUERY = [
  "query FlameNodeQueueBudget($accountTag: string!, $start: Date!, $end: Date!) {",
  "  viewer {",
  "    accounts(filter: { accountTag: $accountTag }) {",
  "      queueMessageOperationsAdaptiveGroups(filter: { date_geq: $start, date_leq: $end }, limit: " + MAX_QUEUE_ANALYTICS_ROWS + ") {",
  "        sum { billableOperations bytes }",
  "        dimensions { queueID actionType }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

const GRAPHQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";
const ACTION_TYPES = Object.freeze(["WriteMessage", "ReadMessage", "DeleteMessage"]);

function finiteNonNegative(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER
    ? number
    : null;
}

function isCanonicalUtcDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function baseReport(date, reason, details = {}) {
  return {
    service: "report-free-tier-queue-usage",
    date: isCanonicalUtcDate(date) ? date : null,
    status: "NOT_VERIFIED",
    reason,
    limits: QUEUE_FREE_TIER_LIMITS,
    analytics: null,
    details,
    caveat: "Cloudflare Queue GraphQL analytics are adaptive observations, not billing-authoritative usage. Reconcile the same UTC day with Cloudflare Dashboard and billing before acceptance.",
  };
}

function addWithinSafeRange(target, key, value) {
  const next = target[key] + value;
  if (!Number.isFinite(next) || next > Number.MAX_SAFE_INTEGER) return false;
  target[key] = next;
  return true;
}

export function buildQueueUsageReport({ date, rows }) {
  if (!isCanonicalUtcDate(date)) return baseReport(date, "invalid_utc_date");
  if (!Array.isArray(rows) || rows.length === 0) return baseReport(date, "missing_operations_dataset");
  if (rows.length >= MAX_QUEUE_ANALYTICS_ROWS) {
    return baseReport(date, "analytics_row_limit_reached", {
      dataset: "queueMessageOperationsAdaptiveGroups",
      rowLimit: MAX_QUEUE_ANALYTICS_ROWS,
    });
  }

  const totals = { write: 0, read: 0, delete: 0, billableOperations: 0, bytes: 0 };
  const byQueue = new Map();
  const seenGroups = new Set();

  for (const row of rows) {
    const queueID = row?.dimensions?.queueID;
    const actionType = row?.dimensions?.actionType;
    const operations = finiteNonNegative(row?.sum?.billableOperations);
    const bytes = finiteNonNegative(row?.sum?.bytes);

    if (typeof queueID !== "string" || queueID.length === 0 || queueID !== queueID.trim()) {
      return baseReport(date, "malformed_queue_dimension");
    }
    if (!ACTION_TYPES.includes(actionType)) {
      return baseReport(date, "unknown_action_type", {
        actionType: typeof actionType === "string" ? actionType : null,
      });
    }
    if (operations === null) return baseReport(date, "malformed_operation_count", { queueID, actionType });
    if (bytes === null) return baseReport(date, "malformed_operation_bytes", { queueID, actionType });

    const groupKey = JSON.stringify([queueID, actionType]);
    if (seenGroups.has(groupKey)) {
      return baseReport(date, "duplicate_operation_group", { queueID, actionType });
    }
    seenGroups.add(groupKey);

    const action = actionType === "WriteMessage"
      ? "write"
      : actionType === "ReadMessage"
        ? "read"
        : "delete";
    const queue = byQueue.get(queueID) ?? {
      write: 0, read: 0, delete: 0, billableOperations: 0, bytes: 0,
    };

    if (!addWithinSafeRange(totals, action, operations) ||
        !addWithinSafeRange(totals, "billableOperations", operations) ||
        !addWithinSafeRange(totals, "bytes", bytes) ||
        !addWithinSafeRange(queue, action, operations) ||
        !addWithinSafeRange(queue, "billableOperations", operations) ||
        !addWithinSafeRange(queue, "bytes", bytes)) {
      return baseReport(date, "operation_aggregate_overflow");
    }
    byQueue.set(queueID, queue);
  }

  const queueRows = [...byQueue.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([queueID, value]) => ({ queueID, ...value }));
  const operationsStatus = totals.billableOperations > QUEUE_FREE_TIER_LIMITS.operationsPerDay
    ? "POTENTIAL_OVER_LIMIT"
    : "OBSERVED_AT_OR_BELOW_DOCUMENTED_LIMITS";
  const queueCountStatus = queueRows.length > QUEUE_FREE_TIER_LIMITS.queuesPerAccount
    ? "POTENTIAL_OVER_LIMIT"
    : "NOT_VERIFIED";

  return {
    service: "report-free-tier-queue-usage",
    date,
    status: "NOT_VERIFIED",
    reason: "dashboard_billing_reconciliation_required",
    limits: QUEUE_FREE_TIER_LIMITS,
    observedStatus: operationsStatus,
    analytics: {
      source: "Cloudflare GraphQL Analytics API",
      datasets: ["queueMessageOperationsAdaptiveGroups"],
      interpretation: "ADAPTIVE_ESTIMATES_NOT_BILLING_AUTHORITATIVE",
      operations: {
        total: {
          observedEstimate: totals.billableOperations,
          dailyLimit: QUEUE_FREE_TIER_LIMITS.operationsPerDay,
          observedStatus: operationsStatus,
        },
        write: { observedEstimate: totals.write },
        read: { observedEstimate: totals.read },
        delete: { observedEstimate: totals.delete },
        bytes: { observedEstimate: totals.bytes },
      },
      queues: {
        observedLowerBound: queueRows.length,
        includedPerAccount: QUEUE_FREE_TIER_LIMITS.queuesPerAccount,
        status: queueCountStatus,
        reason: "Operation analytics only show queues with observed activity; queues with no operations may be omitted.",
        byQueue: queueRows,
      },
      unverified: {
        backlog: "NOT_QUERIED",
        consumerConcurrency: "NOT_QUERIED",
        perQueueThroughput: "NOT_VERIFIED",
        billingAuthoritativeUsage: "NOT_VERIFIED",
      },
    },
    details: {},
    caveat: "Each 64 KB of message data written, read, or deleted can incur an operation; retries and dead-letter writes also consume operations. Adaptive analytics are estimates, not billing-authoritative evidence. A result at or below 10,000 is not PASS. Reconcile the same UTC day with Cloudflare Dashboard and billing; queue count is only a lower bound.",
  };
}

export async function fetchQueueAnalytics({
  accountId,
  apiToken,
  date,
  fetchImpl = globalThis.fetch,
  timeoutMs = QUEUE_ANALYTICS_TIMEOUT_MS,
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
        query: QUEUE_ANALYTICS_QUERY,
        variables: { accountTag: accountId.trim(), start: date, end: date },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return baseReport(date, "analytics_request_failed");
  }
  if (!response || response.ok !== true) {
    return baseReport(date, "analytics_http_error", {
      httpStatus: Number.isInteger(response?.status) ? response.status : null,
    });
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    return baseReport(date, "analytics_response_not_json");
  }
  if (!payload || typeof payload !== "object" ||
      (payload.errors !== undefined && payload.errors !== null && !Array.isArray(payload.errors))) {
    return baseReport(date, "malformed_analytics_response");
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    return baseReport(date, "analytics_graphql_error", { errorCount: payload.errors.length });
  }
  const accounts = payload.data?.viewer?.accounts;
  if (!Array.isArray(accounts) || accounts.length !== 1) {
    return baseReport(date, "account_analytics_data_missing_or_ambiguous");
  }
  return buildQueueUsageReport({
    date,
    rows: accounts[0]?.queueMessageOperationsAdaptiveGroups,
  });
}

function parseDateArgument(argv, now) {
  let date = getPreviousUtcDate(now);
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--date") {
      if (typeof argv[index + 1] !== "string" || argv[index + 1].startsWith("--")) {
        return { date, error: "missing_date_argument" };
      }
      date = argv[index + 1];
      index += 1;
    } else if (typeof argument === "string" && argument.startsWith("--date=")) {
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
  return fetchQueueAnalytics({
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
