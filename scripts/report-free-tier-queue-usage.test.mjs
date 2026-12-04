import assert from "node:assert/strict";
import test from "node:test";
import { getPreviousUtcDate, validateCompletedUtcDate } from "./report-free-tier-kv-usage.mjs";
import {
  MAX_QUEUE_ANALYTICS_ROWS,
  QUEUE_ANALYTICS_QUERY,
  QUEUE_ANALYTICS_TIMEOUT_MS,
  QUEUE_FREE_TIER_LIMITS,
  QUEUE_PLATFORM_LIMITS,
  buildQueueUsageReport,
  fetchQueueAnalytics,
  runCli,
} from "./report-free-tier-queue-usage.mjs";

const DATE = "2026-12-03";
const NOW = new Date("2026-12-04T01:00:00.000Z");
const rows = (items = [
  ["queue-a", "WriteMessage", 10, 640_000],
  ["queue-a", "ReadMessage", 8, 512_000],
  ["queue-a", "DeleteMessage", 8, 512_000],
  ["queue-b", "WriteMessage", 2, 128_000],
  ["queue-b", "ReadMessage", 2, 128_000],
  ["queue-b", "DeleteMessage", 2, 128_000],
]) => items.map((item) => {
  const [queueID, actionType, billableOperations, bytes] = item;
  const consumerType = item.length >= 5 ? item[4] : actionType === "WriteMessage" ? null : "worker";
  const outcome = item.length >= 6 ? item[5] : actionType === "DeleteMessage" ? "success" : null;
  return {
    dimensions: { queueId: queueID, actionType, consumerType, outcome },
    sum: { billableOperations, bytes },
  };
});

const backlogRows = (items = [
  ["queue-a", DATE + "T00:00:00.000Z", 4.5, 640_000],
  ["queue-a", DATE + "T01:00:00.000Z", 6, 512_000],
  ["queue-b", DATE + "T00:00:00.000Z", 0, 0],
]) => items.map(([queueID, datetime, messages, bytes, sampleInterval = 60]) => ({
  dimensions: { queueId: queueID, datetime },
  avg: { messages, bytes, sampleInterval },
}));

const concurrencyRows = (items = [
  ["queue-a", DATE + "T00:00:00.000Z", 1.5],
  ["queue-a", DATE + "T01:00:00.000Z", 2.5],
  ["queue-b", DATE + "T00:00:00.000Z", 0],
]) => items.map(([queueID, datetime, concurrency, sampleInterval = 60]) => ({
  dimensions: { queueId: queueID, datetime },
  avg: { concurrency, sampleInterval },
}));

const delayedBacklogRows = (items = [
  ["queue-a", DATE + "T00:00:00.000Z", 3],
  ["queue-b", DATE + "T00:00:00.000Z", 0],
]) => items.map(([queueID, datetime, messages, sampleInterval = 60]) => ({
  dimensions: { queueId: queueID, datetime },
  avg: { messages, sampleInterval },
}));

test("query uses account-wide Queue operations, backlog and concurrency with bounded row counts", () => {
  assert.match(QUEUE_ANALYTICS_QUERY, /\$accountTag: string!, \$startDate: Date!, \$endDate: Date!, \$startTime: Time!, \$endTime: Time!/);
  assert.match(QUEUE_ANALYTICS_QUERY, /queueMessageOperationsAdaptiveGroups/);
  assert.match(QUEUE_ANALYTICS_QUERY, /queueBacklogAdaptiveGroups/);
  assert.doesNotMatch(QUEUE_ANALYTICS_QUERY, /queuesBacklogAdaptiveGroups/);
  assert.doesNotMatch(QUEUE_ANALYTICS_QUERY, /queueDelayedBacklogAdaptiveGroups/);
  assert.match(QUEUE_ANALYTICS_QUERY, /queueConsumerMetricsAdaptiveGroups/);
  assert.match(QUEUE_ANALYTICS_QUERY, /datetime_geq: \$startTime, datetime_leq: \$endTime/);
  assert.match(QUEUE_ANALYTICS_QUERY, /date_geq: \$startDate, date_leq: \$endDate/);
  assert.match(QUEUE_ANALYTICS_QUERY, /billableOperations/);
  assert.match(QUEUE_ANALYTICS_QUERY, /queueId actionType consumerType outcome/);
  assert.match(QUEUE_ANALYTICS_QUERY, /dimensions \{ queueId datetime \}/);
  assert.match(QUEUE_ANALYTICS_QUERY, /sampleInterval/);
  assert.match(QUEUE_ANALYTICS_QUERY, new RegExp("limit: " + MAX_QUEUE_ANALYTICS_ROWS));
  assert.equal(QUEUE_ANALYTICS_TIMEOUT_MS, 15_000);
  assert.equal(QUEUE_FREE_TIER_LIMITS.operationsPerDay, 10_000);
  assert.equal(QUEUE_FREE_TIER_LIMITS.queuesPerAccount, 10_000);
  assert.equal(QUEUE_FREE_TIER_LIMITS.operationChunkBytes, 64_000);
  assert.equal(QUEUE_FREE_TIER_LIMITS.maxMessageSizeBytes, 128_000);
  assert.equal(QUEUE_FREE_TIER_LIMITS.freeRetentionHours, 24);
  assert.equal(QUEUE_PLATFORM_LIMITS.backlogBytesPerQueue, 25_000_000_000);
  assert.equal(QUEUE_PLATFORM_LIMITS.pushConsumerConcurrency, 250);
});

test("aggregates write/read/delete billable operations and queue lower bounds without PASS", () => {
  const report = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    backlogRows: backlogRows(),
    delayedBacklogRows: delayedBacklogRows(),
    consumerConcurrencyRows: concurrencyRows(),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "dashboard_billing_reconciliation_required");
  assert.equal(report.analytics.operations.total.observedEstimate, 32);
  assert.equal(report.analytics.operations.write.observedEstimate, 12);
  assert.equal(report.analytics.operations.read.observedEstimate, 10);
  assert.equal(report.analytics.operations.delete.observedEstimate, 10);
  assert.equal(report.analytics.operations.bytes.observedEstimate, 2_048_000);
  assert.equal(report.analytics.queues.observedLowerBound, 2);
  assert.equal(report.analytics.queues.status, "NOT_VERIFIED");
  assert.deepEqual(report.analytics.queues.byQueue.map(item => item.queueID), ["queue-a", "queue-b"]);
  assert.equal(report.analytics.backlog.status, "NOT_VERIFIED");
  assert.equal(report.analytics.backlog.maxObservedSampleAverageMessages, 6);
  assert.equal(report.analytics.backlog.maxObservedSampleAverageBytes, 640_000);
  assert.equal(report.analytics.consumerConcurrency.status, "NOT_VERIFIED");
  assert.equal(report.analytics.consumerConcurrency.maxObservedSampleAverageConcurrency, 2.5);
  assert.equal(report.analytics.delayedBacklog.status, "NOT_VERIFIED");
  assert.equal(report.analytics.delayedBacklog.maxObservedSampleAverageMessages, 3);
  assert.equal(report.analytics.delayedBacklog.byteLimitAssessment, "NOT_AVAILABLE_DATASET_EXPOSES_MESSAGES_ONLY");
  assert.equal(report.observedStatus, "NOT_VERIFIED");
});

test("operation analytics retain consumer-type and delete-outcome attribution without promoting acceptance", () => {
  const report = buildQueueUsageReport({
    date: DATE,
    rows: rows([
      ["queue-a", "WriteMessage", 1, 64_000],
      ["queue-a", "ReadMessage", 2, 128_000, "worker", null],
      ["queue-a", "ReadMessage", 3, 192_000, "http", null],
      ["queue-a", "DeleteMessage", 4, 256_000, "worker", "success"],
      ["queue-a", "DeleteMessage", 5, 320_000, "http", "dlq"],
      ["queue-a", "DeleteMessage", 6, 384_000, "worker", "fail"],
    ]),
  });
  const attribution = report.analytics.operations.consumerAttribution;
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(attribution.status, "NOT_VERIFIED");
  assert.equal(attribution.observedStatus, "DIMENSIONS_PRESENT");
  assert.equal(attribution.observedGroups, 5);
  assert.deepEqual(attribution.byQueue, [{
    queueID: "queue-a",
    billableOperationsByConsumerType: {
      read: { worker: 2, http: 3, unattributed: 0 },
      delete: { worker: 10, http: 5, unattributed: 0 },
    },
    deleteBillableOperationsByOutcome: { success: 4, dlq: 5, fail: 6, unattributed: 0 },
  }]);
  assert.equal(report.analytics.operations.total.observedEstimate, 21);
});

test("missing or unknown Queue consumer dimensions remain unattributed and NOT_VERIFIED", () => {
  const report = buildQueueUsageReport({
    date: DATE,
    rows: rows([
      ["queue-a", "ReadMessage", 2, 128_000, null, null],
      ["queue-a", "DeleteMessage", 3, 192_000, "worker", null],
      ["queue-b", "ReadMessage", 4, 256_000, "push", null],
    ]),
  });
  const attribution = report.analytics.operations.consumerAttribution;
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(attribution.observedStatus, "NOT_VERIFIED");
  assert.equal(attribution.observedGroups, 3);
  assert.deepEqual(attribution.byQueue, [
    {
      queueID: "queue-a",
      billableOperationsByConsumerType: {
        read: { worker: 0, http: 0, unattributed: 2 },
        delete: { worker: 3, http: 0, unattributed: 0 },
      },
      deleteBillableOperationsByOutcome: { success: 0, dlq: 0, fail: 0, unattributed: 3 },
    },
    {
      queueID: "queue-b",
      billableOperationsByConsumerType: {
        read: { worker: 0, http: 0, unattributed: 4 },
        delete: { worker: 0, http: 0, unattributed: 0 },
      },
      deleteBillableOperationsByOutcome: { success: 0, dlq: 0, fail: 0, unattributed: 0 },
    },
  ]);
  assert.equal(report.analytics.operations.total.observedEstimate, 9);
});

test("operation observations above the Free daily allowance are warnings, never PASS", () => {
  const report = buildQueueUsageReport({
    date: DATE,
    rows: rows([["queue-a", "WriteMessage", 10_001, 640_000_000]]),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.operations.total.dailyLimit, 10_000);
  assert.equal(report.analytics.operations.total.observedStatus, "POTENTIAL_OVER_LIMIT");
});

test("missing data, invalid dates, unknown actions and duplicate groups fail closed", () => {
  assert.equal(buildQueueUsageReport({ date: DATE, rows: [] }).reason, "missing_operations_dataset");
  assert.equal(buildQueueUsageReport({ date: "2026-02-30", rows: rows() }).reason, "invalid_utc_date");

  const unknown = buildQueueUsageReport({
    date: DATE,
    rows: rows([["queue-a", "PurgeMessage", 1, 64_000]]),
  });
  assert.equal(unknown.status, "NOT_VERIFIED");
  assert.equal(unknown.reason, "unknown_action_type");

  const duplicate = buildQueueUsageReport({
    date: DATE,
    rows: rows([
      ["queue-a", "WriteMessage", 1, 64_000],
      ["queue-a", "WriteMessage", 2, 128_000],
    ]),
  });
  assert.equal(duplicate.status, "NOT_VERIFIED");
  assert.equal(duplicate.reason, "duplicate_operation_group");
});

test("malformed queue dimensions, operation counts and byte totals fail closed", () => {
  const malformedQueue = buildQueueUsageReport({
    date: DATE,
    rows: rows([[" ", "WriteMessage", 1, 64_000]]),
  });
  assert.equal(malformedQueue.reason, "malformed_queue_dimension");

  const malformedCount = buildQueueUsageReport({
    date: DATE,
    rows: rows([["queue-a", "WriteMessage", "NaN", 64_000]]),
  });
  assert.equal(malformedCount.reason, "malformed_operation_count");

  const malformedBytes = buildQueueUsageReport({
    date: DATE,
    rows: rows([["queue-a", "WriteMessage", 1, -1]]),
  });
  assert.equal(malformedBytes.reason, "malformed_operation_bytes");

  const fractionalCount = buildQueueUsageReport({
    date: DATE,
    rows: rows([["queue-a", "WriteMessage", 1.5, 64_000]]),
  });
  assert.equal(fractionalCount.reason, "malformed_operation_count");

  const fractionalBytes = buildQueueUsageReport({
    date: DATE,
    rows: rows([["queue-a", "WriteMessage", 1, 64_000.5]]),
  });
  assert.equal(fractionalBytes.reason, "malformed_operation_bytes");

  const overflow = buildQueueUsageReport({
    date: DATE,
    rows: rows([
      ["queue-a", "WriteMessage", Number.MAX_SAFE_INTEGER, 1],
      ["queue-b", "ReadMessage", 1, 1],
    ]),
  });
  assert.equal(overflow.reason, "operation_aggregate_overflow");
});

test("analytics row-cap saturation is discarded instead of treated as complete", () => {
  const saturated = Array.from({ length: MAX_QUEUE_ANALYTICS_ROWS }, (_, index) => ({
    dimensions: { queueId: "queue-" + index, actionType: "WriteMessage" },
    sum: { billableOperations: 1, bytes: 64_000 },
  }));
  const report = buildQueueUsageReport({ date: DATE, rows: saturated });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "analytics_row_limit_reached");
  assert.equal(report.analytics, null);
});


test("missing or inactive backlog and concurrency datasets remain NOT_VERIFIED, not zero", () => {
  const report = buildQueueUsageReport({ date: DATE, rows: rows() });
  assert.equal(report.analytics.backlog.status, "NOT_VERIFIED");
  assert.equal(report.analytics.backlog.reason, "missing_dataset");
  assert.equal(report.analytics.backlog.maxObservedSampleAverageBytes, undefined);
  assert.equal(report.analytics.consumerConcurrency.status, "NOT_VERIFIED");
  assert.equal(report.analytics.consumerConcurrency.reason, "missing_dataset");
  assert.equal(report.analytics.consumerConcurrency.maxObservedSampleAverageConcurrency, undefined);
  assert.equal(report.analytics.delayedBacklog.status, "NOT_VERIFIED");
  assert.equal(report.analytics.delayedBacklog.reason, "missing_dataset");
});

test("deliberately unqueried delayed backlog is distinct from a missing queried dataset", () => {
  const core = { date: DATE, rows: rows(), backlogRows: backlogRows(), consumerConcurrencyRows: concurrencyRows() };
  const optional = delayedBacklogRows([["optional-queue", DATE + "T00:00:00.000Z", 3]]);
  const report = buildQueueUsageReport({ ...core, delayedBacklogRows: optional, delayedBacklogQueried: false });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.acceptance, "NOT_VERIFIED");
  assert.equal(report.analytics.delayedBacklog.status, "NOT_VERIFIED");
  assert.equal(report.analytics.delayedBacklog.queryStatus, "NOT_QUERIED");
  assert.equal(report.analytics.delayedBacklog.reason, "not_queried");
  assert.equal(report.analytics.delayedBacklog.byQueue, null);
  assert.equal(report.analytics.delayedBacklog.observedLowerBound, null);
  const coreOnly = buildQueueUsageReport(core);
  assert.equal(report.analytics.queues.observedLowerBound, coreOnly.analytics.queues.observedLowerBound);
  const queried = buildQueueUsageReport({ ...core, delayedBacklogRows: optional });
  assert.equal(queried.analytics.delayedBacklog.reason, "adaptive_average_is_not_realtime_or_peak_evidence");
  assert.equal(queried.analytics.delayedBacklog.byQueue[0].queueID, "optional-queue");
  assert.equal(queried.analytics.queues.observedLowerBound, coreOnly.analytics.queues.observedLowerBound + 1);
});

test("null, boolean and object metric values fail closed instead of coercing to zero or one", () => {
  for (const value of [null, true, false, {}, ""]) {
    const operationCount = buildQueueUsageReport({
      date: DATE,
      rows: rows([["queue-a", "WriteMessage", value, 64_000]]),
    });
    assert.equal(operationCount.reason, "malformed_operation_count");

    const operationBytes = buildQueueUsageReport({
      date: DATE,
      rows: rows([["queue-a", "WriteMessage", 1, value]]),
    });
    assert.equal(operationBytes.reason, "malformed_operation_bytes");

    const backlog = buildQueueUsageReport({
      date: DATE,
      rows: rows(),
      backlogRows: backlogRows([["queue-a", DATE + "T00:00:00.000Z", value, 64_000]]),
    });
    assert.equal(backlog.analytics.backlog.reason, "malformed_backlog_messages");

    const concurrency = buildQueueUsageReport({
      date: DATE,
      rows: rows(),
      consumerConcurrencyRows: concurrencyRows([["queue-a", DATE + "T00:00:00.000Z", value]]),
    });
    assert.equal(concurrency.analytics.consumerConcurrency.reason, "malformed_consumer_concurrency");
  }
});

test("queue identifiers with surrounding whitespace fail closed across analytics datasets", () => {
  const operations = buildQueueUsageReport({
    date: DATE,
    rows: rows([[" queue-a ", "WriteMessage", 1, 64_000]]),
  });
  assert.equal(operations.reason, "malformed_queue_dimension");

  const backlog = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    backlogRows: backlogRows([[" queue-a ", DATE + "T00:00:00.000Z", 1, 64_000]]),
  });
  assert.equal(backlog.analytics.backlog.reason, "malformed_backlog_queue_dimension");

  const concurrency = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    consumerConcurrencyRows: concurrencyRows([[" queue-a ", DATE + "T00:00:00.000Z", 1]]),
  });
  assert.equal(concurrency.analytics.consumerConcurrency.reason, "malformed_consumer_queue_dimension");
});

test("backlog and concurrency malformed or duplicate observations fail closed", () => {
  const malformedBacklog = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    backlogRows: backlogRows([["queue-a", DATE + "T00:00:00.000Z", "NaN", 64_000]]),
  });
  assert.equal(malformedBacklog.analytics.backlog.reason, "malformed_backlog_messages");

  const duplicateBacklog = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    backlogRows: backlogRows([
      ["queue-a", DATE + "T00:00:00.000Z", 1, 64_000],
      ["queue-a", DATE + "T00:00:00.000Z", 2, 128_000],
    ]),
  });
  assert.equal(duplicateBacklog.analytics.backlog.reason, "duplicate_backlog_group");

  const malformedConcurrency = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    consumerConcurrencyRows: concurrencyRows([["queue-a", DATE + "T00:00:00.000Z", -1]]),
  });
  assert.equal(malformedConcurrency.analytics.consumerConcurrency.reason, "malformed_consumer_concurrency");
});

test("Queue sample identity is a valid UTC instant, not the timestamp spelling", () => {
  const datasets = [
    ["backlogRows","backlog","malformed_backlog_timestamp","duplicate_backlog_group",
      (q,t)=>backlogRows([[q,t,2,64000]])[0]],
    ["consumerConcurrencyRows","consumerConcurrency","malformed_consumer_timestamp","duplicate_consumer_concurrency_group",
      (q,t)=>concurrencyRows([[q,t,2]])[0]],
    ["delayedBacklogRows","delayedBacklog","malformed_delayed_backlog_timestamp","duplicate_delayed_backlog_group",
      (q,t)=>delayedBacklogRows([[q,t,2]])[0]],
  ];
  const aliases = [
    [DATE+"T00:00:00Z",DATE+"T00:00:00.000Z"],
    [DATE+"T00:00:00Z",DATE+"T09:00:00+09:00"],
    [DATE+"T00:00:00Z","2026-12-02T19:00:00-05:00"],
    [DATE+"T12:34:56.123456Z",DATE+"T07:34:56.123456000-05:00"],
    [DATE+"T00:00:00.0000001Z",DATE+"T00:00:00.000000100Z"],
    [DATE+"T23:59:59Z","2026-12-04T08:59:59+09:00"],
    [DATE+"T23:59:59.999Z","2026-12-04T08:59:59.999000+09:00"],
    [DATE+"T23:59:59.998999999Z",DATE+"T18:59:59.9989999990-05:00"],
  ];
  const badDates = [
    ["2026-03-01","2026-02-29T00:00:00Z"],
    ["2026-05-01","2026-04-31T00:00:00Z"],
    [DATE,"2026-12-02T24:00:00Z"],
    [DATE,DATE+"T00:60:00Z"],
    [DATE,DATE+"T00:00:60Z"],
    [DATE,DATE+"T00:00:00+24:00"],
    [DATE,DATE+"T00:00:00+00:60"],
    [DATE,DATE+"T00:00:00+00:01"],
    [DATE,DATE+"T23:59:59.9991Z"],
    [DATE,DATE+"T23:59:59.9990000001Z"],
    [DATE,"2026-12-04T08:59:59.9991+09:00"],
    [DATE,DATE+"T18:59:59.999999-05:00"],
  ];
  for(const [input,output,malformed,duplicate,make] of datasets){
    const report=(date,items)=>buildQueueUsageReport({date,rows:rows(),[input]:items});
    for(const [a,b] of aliases){
      for(const [first,second] of [[a,b],[b,a]]){
        const result=report(DATE,[make("queue-a",first),make("queue-a",second)]);
        assert.equal(result.analytics[output].reason,duplicate);
        assert.equal(result.analytics[output].byQueue,null);
        assert.equal(result.acceptance,"NOT_VERIFIED");
      }
      const independent=report(DATE,[make("queue-a",a),make("queue-b",b)]);
      assert.equal(independent.analytics[output].byQueue.length,2);
      assert.equal(independent.acceptance,"NOT_VERIFIED");
    }
    for(const [date,t] of badDates){
      const result=report(date,[make("queue-a",t)]);
      assert.equal(result.analytics[output].reason,malformed);
      assert.equal(result.analytics[output].byQueue,null);
      assert.equal(result.acceptance,"NOT_VERIFIED");
    }
    const distinct=report(DATE,[
      make("queue-a",DATE+"T00:00:00.0000001Z"),
      make("queue-a",DATE+"T00:00:00.0000002Z"),
      make("queue-a",DATE+"T00:00:00.0000003Z"),
      make("queue-a",DATE+"T23:59:59.998999999Z"),
      make("queue-a",DATE+"T23:59:59.999Z"),
    ]);
    assert.equal(distinct.analytics[output].byQueue[0].sampleCount,5);
    assert.equal(distinct.acceptance,"NOT_VERIFIED");
    const leap=report("2024-02-29",[make("queue-a","2024-02-29T00:00:00Z")]);
    assert.equal(leap.analytics[output].byQueue[0].sampleCount,1);
    assert.equal(leap.acceptance,"NOT_VERIFIED");
  }
});

test("backlog and concurrency row-cap saturation are NOT_VERIFIED", () => {
  const backlogCap = Array.from({ length: MAX_QUEUE_ANALYTICS_ROWS }, (_, index) => ({
    dimensions: { queueId: "queue-" + index, datetime: DATE + "T00:00:00.000Z" },
    avg: { messages: 1, bytes: 64_000 },
  }));
  const concurrencyCap = Array.from({ length: MAX_QUEUE_ANALYTICS_ROWS }, (_, index) => ({
    dimensions: { queueId: "queue-" + index, datetime: DATE + "T00:00:00.000Z" },
    avg: { concurrency: 1 },
  }));
  const backlogReport = buildQueueUsageReport({ date: DATE, rows: rows(), backlogRows: backlogCap });
  const concurrencyReport = buildQueueUsageReport({ date: DATE, rows: rows(), consumerConcurrencyRows: concurrencyCap });
  assert.equal(backlogReport.analytics.backlog.reason, "analytics_row_limit_reached");
  assert.equal(concurrencyReport.analytics.consumerConcurrency.reason, "analytics_row_limit_reached");
});

test("observed average consumer concurrency above 250 is a potential warning, never PASS", () => {
  const report = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    backlogRows: backlogRows(),
    delayedBacklogRows: delayedBacklogRows(),
    consumerConcurrencyRows: concurrencyRows([
      ["queue-a", DATE + "T00:00:00.000Z", QUEUE_PLATFORM_LIMITS.pushConsumerConcurrency + 1],
    ]),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.consumerConcurrency.maxObservedSampleAverageConcurrency, 251);
  assert.equal(report.analytics.consumerConcurrency.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.match(report.analytics.consumerConcurrency.warningBasis, /push-based only/);
});

test("delayed backlog malformed, duplicate and capped datasets fail closed", () => {
  const malformed = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    delayedBacklogRows: delayedBacklogRows([["queue-a", DATE + "T00:00:00.000Z", "NaN"]]),
  });
  assert.equal(malformed.analytics.delayedBacklog.reason, "malformed_delayed_backlog_messages");

  const duplicate = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    delayedBacklogRows: delayedBacklogRows([
      ["queue-a", DATE + "T00:00:00.000Z", 1],
      ["queue-a", DATE + "T00:00:00.000Z", 2],
    ]),
  });
  assert.equal(duplicate.analytics.delayedBacklog.reason, "duplicate_delayed_backlog_group");

  const capped = Array.from({ length: MAX_QUEUE_ANALYTICS_ROWS }, (_, index) => ({
    dimensions: { queueId: "queue-" + index, datetime: DATE + "T00:00:00.000Z" },
    avg: { messages: 1, sampleInterval: 60 },
  }));
  const cappedReport = buildQueueUsageReport({ date: DATE, rows: rows(), delayedBacklogRows: capped });
  assert.equal(cappedReport.analytics.delayedBacklog.reason, "analytics_row_limit_reached");
});

test("observed average backlog above the per-queue platform cap is a warning, never PASS", () => {
  const report = buildQueueUsageReport({
    date: DATE,
    rows: rows(),
    backlogRows: backlogRows([["queue-a", DATE + "T00:00:00.000Z", 1, QUEUE_PLATFORM_LIMITS.backlogBytesPerQueue + 1]]),
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(report.analytics.backlog.observedStatus, "POTENTIAL_OVER_LIMIT");
});

test("completed UTC date helper rejects today, future, invalid and expired dates", () => {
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

test("GraphQL request is read-only, redirect-safe and does not leak the token", async () => {
  let request;
  const report = await fetchQueueAnalytics({
    accountId: "account-id",
    apiToken: "secret-token",
    date: DATE,
    now: NOW,
    fetchImpl: async (url, init) => {
      request = { url, init };
      return Response.json({ data: { viewer: { accounts: [{
            queueMessageOperationsAdaptiveGroups: rows(),
            queueBacklogAdaptiveGroups: backlogRows(),
            queueConsumerMetricsAdaptiveGroups: concurrencyRows(),
          }] } }, errors: null });
    },
  });
  assert.equal(request.url, "https://api.cloudflare.com/client/v4/graphql");
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.redirect, "error");
  assert.ok(request.init.signal instanceof AbortSignal);
  assert.equal(request.init.headers.Authorization, "Bearer secret-token");
  assert.deepEqual(JSON.parse(request.init.body).variables, {
    accountTag: "account-id",
    startDate: DATE,
    endDate: DATE,
    startTime: DATE + "T00:00:00.000Z",
    endTime: DATE + "T23:59:59.999Z",
  });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.reason, "dashboard_billing_reconciliation_required");
  assert.equal(report.analytics.delayedBacklog.queryStatus, "NOT_QUERIED");
  assert.equal(report.analytics.delayedBacklog.reason, "not_queried");
  assert.equal(report.analytics.delayedBacklog.observedLowerBound, null);
  assert.doesNotMatch(JSON.stringify(report), /secret-token/);
});

test("Queue HTTP analytics requires direct complete 200 and never consumes partial receipts", async () => {
  const payload = {data:{viewer:{accounts:[{
    queueMessageOperationsAdaptiveGroups: rows(),
    queueBacklogAdaptiveGroups: backlogRows(),
    queueConsumerMetricsAdaptiveGroups: concurrencyRows(),
    queueDelayedBacklogAdaptiveGroups: delayedBacklogRows([["unqueried-queue", DATE+"T00:00:00.000Z", 9]]),
  }]}},errors:null};
  for(const [patch, reason] of [
    ...[201,202,203,206,226].map(status=>[{status},"analytics_http_error"]),
    [{redirected:true},"analytics_incomplete_http_receipt"],
    [{redirected:undefined},"analytics_incomplete_http_receipt"],
    [{headers:undefined},"analytics_incomplete_http_receipt"],
    [{headers:{has:()=>true}},"analytics_incomplete_http_receipt"],
    [{headers:{has:()=>null}},"analytics_incomplete_http_receipt"],
    [{headers:{has(){throw Error("private header detail");}}},"analytics_incomplete_http_receipt"],
  ]){
    for(const cleanup of ["resolve","reject","throw","pending"]){
      let reads=0,cancels=0,requests=0;
      const report=await fetchQueueAnalytics({accountId:"account-id",apiToken:"secret-token",date:DATE,now:NOW,
        fetchImpl:async()=>{
          requests++;
          return {ok:true,status:200,redirected:false,headers:{has:()=>false},
            body:{cancel(){
              cancels++;
              if(cleanup==="throw")throw Error("private cleanup detail");
              if(cleanup==="reject")return Promise.reject(Error("private cleanup detail"));
              if(cleanup==="pending")return new Promise(()=>{});
              return Promise.resolve();
            }},
            async json(){reads++;return payload;},...patch};
        }});
      assert.equal(report.status,"NOT_VERIFIED");
      assert.equal(report.reason,reason);
      assert.equal(report.analytics,null);
      assert.equal(reads,0);
      assert.equal(cancels,1);
      assert.equal(requests,1);
      assert.doesNotMatch(JSON.stringify(report),/secret-token|private cleanup detail|private header detail/);
    }
  }
  let reads=0,cancels=0,requests=0;
  const report=await fetchQueueAnalytics({accountId:"account-id",apiToken:"secret-token",date:DATE,now:NOW,
    fetchImpl:async()=>{
      requests++;
      return {ok:true,status:200,redirected:false,headers:{has(name){assert.equal(name,"content-range");return false;}},
        body:{getReader(){reads++;return Response.json(payload).body.getReader();},cancel(){cancels++;}}};
    }});
  assert.equal(report.status,"NOT_VERIFIED");
  assert.equal(report.analytics.delayedBacklog.queryStatus,"NOT_QUERIED");
  assert.equal(report.analytics.queues.observedLowerBound,2);
  assert.equal(report.analytics.operations.total.observedEstimate,32);
  assert.equal(reads,1);
  assert.equal(cancels,0);
  assert.equal(requests,1);
});

test("GraphQL errors, missing datasets and HTTP failures remain NOT_VERIFIED", async () => {
  const graphqlError = await fetchQueueAnalytics({
    accountId: "account-id", apiToken: "token", date: DATE, now: NOW,
    fetchImpl: async () => Response.json({ errors: [{ message: "denied" }] }),
  });
  assert.equal(graphqlError.reason, "analytics_graphql_error");

  const missing = await fetchQueueAnalytics({
    accountId: "account-id", apiToken: "token", date: DATE, now: NOW,
    fetchImpl: async () => Response.json({ data: { viewer: { accounts: [{}] } } }),
  });
  assert.equal(missing.reason, "missing_operations_dataset");

  const http = await fetchQueueAnalytics({
    accountId: "account-id", apiToken: "token", date: DATE, now: NOW,
    fetchImpl: async () => ({ ok: false, status: 403 }),
  });
  assert.equal(http.reason, "analytics_http_error");
  assert.equal(http.details.httpStatus, 403);
});

test("CLI defaults to the previous UTC day and does not fetch without credentials", async () => {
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

test("invalid date arguments and invalid timeout settings do not issue a request", async () => {
  let called = false;
  const invalidDate = await runCli({
    env: { CLOUDFLARE_ACCOUNT_ID: "account-id", CLOUDFLARE_API_TOKEN: "token" },
    argv: ["--date", "2026-12-04"],
    now: NOW,
    fetchImpl: async () => { called = true; throw new Error("must not fetch"); },
  });
  assert.equal(invalidDate.reason, "utc_day_not_completed");
  assert.equal(called, false);

  const invalidTimeout = await fetchQueueAnalytics({
    accountId: "account-id", apiToken: "token", date: DATE, now: NOW, timeoutMs: 60_001,
    fetchImpl: async () => { called = true; throw new Error("must not fetch"); },
  });
  assert.equal(invalidTimeout.reason, "invalid_timeout");
  assert.equal(called, false);
});

test("Queue analytics timeout is sanitized and remains NOT_VERIFIED", async () => {
  const keepAlive = setTimeout(() => {}, 100);
  try {
    const report = await fetchQueueAnalytics({
      accountId: "account-id",
      apiToken: "secret-token",
      date: DATE,
      now: NOW,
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

test("Queue operation dimensions require scalar strings or nullable optional fields", () => {
  const invalid = [true, false, 0, 42, [], ["worker"], {}, { type: "worker" }];
  for (const actionType of ["ReadMessage", "DeleteMessage", "WriteMessage"]) {
    for (const value of invalid) {
      for (const [consumerType, outcome] of [[value, null], ["worker", value]]) {
        const report = buildQueueUsageReport({ date: DATE, rows: rows([
          ["queue-a", actionType, 7, 100, consumerType, outcome],
        ]) });
        assert.equal(report.reason, "malformed_queue_dimension");
        assert.equal(report.analytics, null);
        assert.equal(report.status, "NOT_VERIFIED");
      }
    }
  }
  for (const actionType of [["ReadMessage"], ["DeleteMessage"], 0, true, {}, null]) {
    const report = buildQueueUsageReport({ date: DATE, rows: rows([
      ["queue-a", actionType, 7, 100, null, null],
    ]) });
    assert.equal(report.reason, "malformed_queue_dimension");
    assert.equal(report.analytics, null);
  }
  for (const actionType of ["toString", "constructor", "__proto__", "FutureMessage"]) {
    const report = buildQueueUsageReport({ date: DATE, rows: rows([
      ["queue-a", actionType, 7, 100, null, null],
    ]) });
    assert.equal(report.reason, "unknown_action_type");
    assert.equal(report.analytics, null);
  }
  const report = buildQueueUsageReport({ date: DATE, rows: rows([
    ["queue-a", "ReadMessage", 7, 100, "future", null],
    ["queue-a", "DeleteMessage", 11, 100, null, "future"],
  ]) });
  assert.equal(report.status, "NOT_VERIFIED");
  assert.equal(report.analytics.operations.total.observedEstimate, 18);
  assert.equal(report.analytics.operations.consumerAttribution.observedStatus, "NOT_VERIFIED");
  assert.equal(report.analytics.operations.consumerAttribution.byQueue[0].billableOperationsByConsumerType.read.unattributed, 7);
  assert.equal(report.analytics.operations.consumerAttribution.byQueue[0].deleteBillableOperationsByOutcome.unattributed, 11);
});

test("Queue shared transport rejects rounded integral observations and malformed JSON before aggregation", async () => {
  const payload={data:{viewer:{accounts:[{queueMessageOperationsAdaptiveGroups:rows(),queueBacklogAdaptiveGroups:backlogRows(),queueConsumerMetricsAdaptiveGroups:concurrencyRows()}]}}};
  const raw=JSON.stringify(payload);
  const opts={accountId:" fixture-account ",apiToken:"private-token",date:DATE,now:NOW};
  const fetchRaw=body=>fetchQueueAnalytics({...opts,fetchImpl:async()=>new Response(body)});
  for(const field of ["billableOperations","bytes"]){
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
  assert.equal(good.requestScope.startTime,DATE+"T00:00:00.000Z");
  assert.equal(good.requestScope.endTime,DATE+"T23:59:59.999Z");
  const fractional=JSON.parse(raw);
  fractional.data.viewer.accounts[0].queueBacklogAdaptiveGroups[0].avg.bytes=0.5;
  const avg=await fetchRaw(JSON.stringify(fractional));
  assert.equal(avg.reason,"dashboard_billing_reconciliation_required");
  assert.ok(avg.analytics);
  const malformedErrors=await fetchRaw(JSON.stringify({...payload,errors:{message:"invalid"}}));
  assert.equal(malformedErrors.reason,"malformed_analytics_response");
  assert.equal(malformedErrors.analytics,null);
});
test("Queue shared transport bounds noncooperative request and body and refuses malformed EOF", async () => {
  const opts={accountId:"account-id",apiToken:"private-token",date:DATE,now:NOW,timeoutMs:10};
  let requests=0,lateCancel=0,resolveLate;
  const late=await fetchQueueAnalytics({...opts,fetchImpl:()=>{requests++;return new Promise(resolve=>{resolveLate=resolve;});}});
  assert.equal(late.reason,"analytics_request_failed");
  assert.equal(late.analytics,null);
  assert.equal(requests,1);
  resolveLate({body:{cancel(){lateCancel++;}}});
  await Promise.resolve(); await Promise.resolve();
  assert.equal(lateCancel,1);
  for (const mode of ["pending","malformed","oversized","fragments"]) {
    let reads=0,cancels=0,releases=0;
    const result=await fetchQueueAnalytics({...opts,timeoutMs:mode==="fragments"?15000:1000,fetchImpl:async()=>{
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
test("Queue CLI rejects ambiguous date selection and invalid clock before network", async () => {
  let calls=0;
  const opts={env:{CLOUDFLARE_ACCOUNT_ID:"account-id",CLOUDFLARE_API_TOKEN:"private-token"},now:NOW,fetchImpl:async()=>{calls++;throw Error("unexpected");}};
  for (const argv of [["--date",DATE,"--date",DATE]]) {
    const report=await runCli({...opts,argv});
    assert.equal(report.reason,"duplicate_date_argument");
    assert.equal(report.status,"NOT_VERIFIED");
    assert.equal(report.requestScope,undefined);
  }
  const invalid=await runCli({...opts,now:new Date(NaN),argv:[]});
  assert.equal(invalid.reason,"invalid_clock");
  assert.equal(calls,0);
});


test("Queue averages reject nonzero values rounded to zero", async () => {
  const tiny = "0." + "0".repeat(400) + "1";
  const payload = {data:{viewer:{accounts:[{
    queueMessageOperationsAdaptiveGroups:rows(),
    queueBacklogAdaptiveGroups:backlogRows(),
    queueConsumerMetricsAdaptiveGroups:concurrencyRows(),
  }]}}};
  const opts = {accountId:"account-id",apiToken:"private-token",date:DATE,now:NOW};
  for (const [dataset,field] of [
    ["queueBacklogAdaptiveGroups","messages"],
    ["queueBacklogAdaptiveGroups","bytes"],
    ["queueBacklogAdaptiveGroups","sampleInterval"],
    ["queueConsumerMetricsAdaptiveGroups","concurrency"],
    ["queueConsumerMetricsAdaptiveGroups","sampleInterval"],
  ]) {
    for (const token of ["1e-9999","-1e-9999",tiny]) {
      const fixture = structuredClone(payload);
      fixture.data.viewer.accounts[0][dataset][0].avg[field] = "REPLACE_AVERAGE_TOKEN";
      const raw = JSON.stringify(fixture).replace('"REPLACE_AVERAGE_TOKEN"',token);
      const report = await fetchQueueAnalytics({...opts,fetchImpl:async()=>new Response(raw)});
      assert.equal(report.reason,"analytics_numeric_precision_invalid",dataset+" "+field+" "+token);
      assert.equal(report.analytics,null);
      assert.equal(report.status,"NOT_VERIFIED");
    }
    const fixture = structuredClone(payload);
    fixture.data.viewer.accounts[0][dataset][0].avg[field] = tiny;
    const report = await fetchQueueAnalytics({...opts,fetchImpl:async()=>Response.json(fixture)});
    const metric = dataset === "queueBacklogAdaptiveGroups"
      ? report.analytics.backlog : report.analytics.consumerConcurrency;
    assert.match(metric.reason,/^malformed_/);
    assert.equal(metric.byQueue,null);
    assert.equal(report.status,"NOT_VERIFIED");
  }
  // Real zero and fractional average values must remain admissible.
  for (const value of [0,"0.000",0.5,"0.5"]) {
    const fixture = structuredClone(payload);
    fixture.data.viewer.accounts[0].queueBacklogAdaptiveGroups[0].avg.bytes = value;
    const report = await fetchQueueAnalytics({...opts,fetchImpl:async()=>Response.json(fixture)});
    assert.ok(report.analytics.backlog.byQueue);
    assert.equal(report.status,"NOT_VERIFIED");
  }
});


test("invalid operations retain only independent positive Queue warnings", () => {
  const instant = DATE + "T00:00:00.000Z";
  const overBacklog = backlogRows([["queue-a", instant, 4, 25_000_000_001]]);
  const overConcurrency = concurrencyRows([["queue-b", instant, 251]]);
  const badOperations = [
    [undefined, "missing_operations_dataset"],
    [[], "missing_operations_dataset"],
    [{}, "missing_operations_dataset"],
    [Array(MAX_QUEUE_ANALYTICS_ROWS).fill(null), "analytics_row_limit_reached"],
    [rows([["", "WriteMessage", 1, 1]]), "malformed_queue_dimension"],
    [rows([["queue-a", "PurgeMessage", 1, 1]]), "unknown_action_type"],
    [rows([["queue-a", "WriteMessage", null, 1]]), "malformed_operation_count"],
    [rows([["queue-a", "WriteMessage", 1, -1]]), "malformed_operation_bytes"],
    [rows([["queue-a", "WriteMessage", 1, 1], ["queue-a", "WriteMessage", 2, 2]]), "duplicate_operation_group"],
    [rows([["queue-a", "WriteMessage", Number.MAX_SAFE_INTEGER, 1], ["queue-b", "WriteMessage", 1, 1]]), "operation_aggregate_overflow"],
    [rows([["queue-a", "WriteMessage", 1, Number.MAX_SAFE_INTEGER], ["queue-b", "WriteMessage", 1, 1]]), "operation_aggregate_overflow"],
  ];
  for (const [bad, reason] of badOperations) {
    const report = buildQueueUsageReport({ date: DATE, rows: bad,
      backlogRows: overBacklog, consumerConcurrencyRows: overConcurrency });
    assert.equal(report.reason, reason);
    assert.equal(report.status, "NOT_VERIFIED");
    assert.equal(report.acceptance, "NOT_VERIFIED");
    assert.equal(report.analytics, null);
    assert.equal(report.observedStatus, "POTENTIAL_OVER_LIMIT");
    assert.equal(report.partialWarning.status, "NOT_VERIFIED");
    assert.equal(report.partialWarning.observedStatus, "POTENTIAL_OVER_LIMIT");
    assert.equal(report.partialWarning.backlog.maxObservedSampleAverageBytes, 25_000_000_001);
    assert.equal(report.partialWarning.consumerConcurrency.maxObservedSampleAverageConcurrency, 251);
    assert.equal(report.partialWarning.consumerConcurrency.warningBasis.includes("push-based only"), true);
    assert.equal(Object.hasOwn(report.partialWarning, "operations"), false);
  }
  const reportFor = (extra) => buildQueueUsageReport({ date: DATE, rows: [], ...extra });
  const atLimits = reportFor({
    backlogRows: backlogRows([["queue-a", instant, 1, 25_000_000_000]]),
    consumerConcurrencyRows: concurrencyRows([["queue-b", instant, 250]]),
  });
  assert.equal(atLimits.observedStatus, "NOT_VERIFIED");
  assert.equal(Object.hasOwn(atLimits, "partialWarning"), false);
  const invalidBacklog = reportFor({
    backlogRows: [...overBacklog, ...overBacklog],
    consumerConcurrencyRows: overConcurrency,
  });
  assert.equal(Object.hasOwn(invalidBacklog.partialWarning, "backlog"), false);
  assert.equal(invalidBacklog.partialWarning.consumerConcurrency.maxObservedSampleAverageConcurrency, 251);
  const invalidConcurrency = reportFor({
    backlogRows: overBacklog,
    consumerConcurrencyRows: [...overConcurrency, ...overConcurrency],
  });
  assert.equal(Object.hasOwn(invalidConcurrency.partialWarning, "consumerConcurrency"), false);
  assert.equal(invalidConcurrency.partialWarning.backlog.maxObservedSampleAverageBytes, 25_000_000_001);
  const malformed = reportFor({backlogRows: [...overBacklog, null], consumerConcurrencyRows: [...overConcurrency, null]});
  assert.equal(Object.hasOwn(malformed, "partialWarning"), false);
  const capped = reportFor({backlogRows: Array(MAX_QUEUE_ANALYTICS_ROWS).fill(overBacklog[0]), consumerConcurrencyRows: overConcurrency});
  assert.equal(Object.hasOwn(capped.partialWarning, "backlog"), false);
  assert.equal(capped.partialWarning.consumerConcurrency.maxObservedSampleAverageConcurrency, 251);
  const invalidDate = buildQueueUsageReport({ date: "2026-02-30", rows: [], backlogRows: overBacklog, consumerConcurrencyRows: overConcurrency });
  assert.equal(invalidDate.reason, "invalid_utc_date");
  assert.equal(Object.hasOwn(invalidDate, "partialWarning"), false);
});

test("partial Queue count warning uses the deduplicated union of valid queried datasets only", () => {
  const instant = DATE + "T00:00:00.000Z";
  const backlog = backlogRows(Array.from({length: 6000}, (_, i) => ["q" + i, instant, 0, 0]));
  const concurrency = concurrencyRows(Array.from({length: 4000}, (_, i) => ["q" + (i + 6000), instant, 0]));
  const delayed = delayedBacklogRows([["q0", instant, 1], ["q10000", instant, 1]]);
  const base = { date: DATE, rows: [], backlogRows: backlog, consumerConcurrencyRows: concurrency, delayedBacklogRows: delayed };
  const equal = buildQueueUsageReport({...base, delayedBacklogQueried: false});
  assert.equal(equal.observedStatus, "NOT_VERIFIED");
  assert.equal(Object.hasOwn(equal, "partialWarning"), false);
  const above = buildQueueUsageReport(base);
  assert.equal(above.observedStatus, "POTENTIAL_OVER_LIMIT");
  assert.equal(above.acceptance, "NOT_VERIFIED");
  assert.equal(above.analytics, null);
  assert.deepEqual(above.partialWarning.queues, { observedLowerBound: 10_001, includedPerAccount: 10_000 });
  const invalid = buildQueueUsageReport({...base, delayedBacklogRows: [...delayed, delayed[0]]});
  assert.equal(Object.hasOwn(invalid, "partialWarning"), false);
});
