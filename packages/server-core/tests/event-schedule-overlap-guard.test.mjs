import test from "node:test";
import assert from "node:assert/strict";

import {
  MS_PER_MINUTE,
  MS_PER_HOUR,
  MS_PER_DAY,
  DEFAULT_MIN_SUBMISSION_DURATION_MS,
  DEFAULT_MIN_REVIEW_DURATION_MS,
  DEFAULT_MIN_PUBLISH_DURATION_MS,
  DEFAULT_MAX_TOTAL_SPAN_MS,
  DEFAULT_BUFFER_GAP_MS,
  DEFAULT_MAX_SIBLING_COUNT,
  DEFAULT_IGNORED_SIBLING_STATUSES,
  DEFAULT_SCHEDULE_POLICY,
  DEFAULT_SIBLING_OVERLAP_CONFIG,
  EVENT_SCHEDULE_ERROR_CODES,
  EventScheduleOverlapError,
  validateEventScheduleWindow,
  detectSiblingScheduleOverlaps,
  evaluateEventSchedulePlan,
  assertEventScheduleValid,
} from "../src/event/event-schedule-overlap-guard.ts";

const BASE = 1_767_225_600_000; // 2026-01-01T00:00:00.000Z

function makeValidWindow(overrides = {}) {
  return {
    submissionStartMs: BASE,
    submissionEndMs: BASE + MS_PER_DAY,
    publishStartMs: BASE + 2 * MS_PER_DAY,
    publishEndMs: BASE + 5 * MS_PER_DAY,
    ...overrides,
  };
}

function makeCandidate(overrides = {}) {
  return {
    eventId: "evt-candidate",
    seriesId: "series-a",
    status: "scheduled",
    ...makeValidWindow(),
    ...overrides,
  };
}

function makeSibling(overrides = {}) {
  return {
    eventId: "evt-sib-1",
    seriesId: "series-a",
    startMs: BASE + 10 * MS_PER_DAY,
    endMs: BASE + 12 * MS_PER_DAY,
    status: "published",
    ...overrides,
  };
}

// --- 1. Constants & exports ---

test("01. exported time constants have exact expected values", () => {
  assert.equal(MS_PER_MINUTE, 60_000);
  assert.equal(MS_PER_HOUR, 3_600_000);
  assert.equal(MS_PER_DAY, 86_400_000);
});

test("02. exported defaults match specification and are frozen", () => {
  assert.equal(DEFAULT_MIN_SUBMISSION_DURATION_MS, MS_PER_MINUTE);
  assert.equal(DEFAULT_MIN_REVIEW_DURATION_MS, 0);
  assert.equal(DEFAULT_MIN_PUBLISH_DURATION_MS, MS_PER_MINUTE);
  assert.equal(DEFAULT_MAX_TOTAL_SPAN_MS, 365 * MS_PER_DAY);
  assert.equal(DEFAULT_BUFFER_GAP_MS, 0);
  assert.equal(DEFAULT_MAX_SIBLING_COUNT, 500);
  assert.deepEqual(DEFAULT_IGNORED_SIBLING_STATUSES, ["archived", "cancelled"]);
  assert.equal(Object.isFrozen(DEFAULT_IGNORED_SIBLING_STATUSES), true);
  assert.equal(Object.isFrozen(DEFAULT_SCHEDULE_POLICY), true);
  assert.equal(Object.isFrozen(DEFAULT_SIBLING_OVERLAP_CONFIG), true);
  assert.equal(Object.isFrozen(EVENT_SCHEDULE_ERROR_CODES), true);
});

// --- 2. Valid windows ---

test("03. accepts valid window without review phase", () => {
  const res = validateEventScheduleWindow(makeValidWindow());
  assert.equal(res.ok, true);
  assert.equal(res.violations.length, 0);
  assert.ok(res.window);
  assert.equal(res.window.submissionDurationMs, MS_PER_DAY);
  assert.equal(res.window.reviewStartMs, null);
  assert.equal(res.window.reviewEndMs, null);
  assert.equal(res.window.reviewDurationMs, null);
  assert.equal(res.window.publishDurationMs, 3 * MS_PER_DAY);
  assert.equal(res.window.totalSpanMs, 5 * MS_PER_DAY);
  assert.equal(res.window.overallStartMs, BASE);
  assert.equal(res.window.overallEndMs, BASE + 5 * MS_PER_DAY);
});

test("04. accepts valid window with review phase", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({
      submissionStartMs: BASE,
      submissionEndMs: BASE + MS_PER_DAY,
      reviewStartMs: BASE + MS_PER_DAY,
      reviewEndMs: BASE + 2 * MS_PER_DAY,
      publishStartMs: BASE + 2 * MS_PER_DAY,
      publishEndMs: BASE + 4 * MS_PER_DAY,
    }),
  );
  assert.equal(res.ok, true);
  assert.equal(res.window.reviewDurationMs, MS_PER_DAY);
  assert.equal(res.window.totalSpanMs, 4 * MS_PER_DAY);
});

test("05. accepts touching submissionEndMs === publishStartMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({
      submissionStartMs: BASE,
      submissionEndMs: BASE + MS_PER_HOUR,
      publishStartMs: BASE + MS_PER_HOUR,
      publishEndMs: BASE + 2 * MS_PER_HOUR,
    }),
  );
  assert.equal(res.ok, true);
});

test("06. accepts null reviewStartMs and null reviewEndMs as absent", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({ reviewStartMs: null, reviewEndMs: null }),
  );
  assert.equal(res.ok, true);
  assert.equal(res.window.reviewStartMs, null);
  assert.equal(res.window.reviewEndMs, null);
});

test("07. accepts epoch 0 as valid submissionStartMs", () => {
  const res = validateEventScheduleWindow({
    submissionStartMs: 0,
    submissionEndMs: MS_PER_MINUTE,
    publishStartMs: MS_PER_MINUTE,
    publishEndMs: 2 * MS_PER_MINUTE,
  });
  assert.equal(res.ok, true);
  assert.equal(res.window.submissionStartMs, 0);
});

test("08. normalizes -0 timestamp to +0", () => {
  const res = validateEventScheduleWindow({
    submissionStartMs: -0,
    submissionEndMs: MS_PER_MINUTE,
    publishStartMs: MS_PER_MINUTE,
    publishEndMs: 2 * MS_PER_MINUTE,
  });
  assert.equal(res.ok, true);
  assert.equal(Object.is(res.window.submissionStartMs, 0), true);
});

// --- 3. Phase ordering violations ---

test("09. rejects submissionStartMs === submissionEndMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({ submissionEndMs: BASE }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.window, null);
  assert.ok(res.violations.some((v) => v.code === EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER));
});

test("10. rejects submissionStartMs > submissionEndMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({ submissionStartMs: BASE + 1000, submissionEndMs: BASE }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.field === "submissionEndMs"));
});

test("11. rejects submissionEndMs > publishStartMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({
      submissionStartMs: BASE,
      submissionEndMs: BASE + 3 * MS_PER_DAY,
      publishStartMs: BASE + 2 * MS_PER_DAY,
      publishEndMs: BASE + 5 * MS_PER_DAY,
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.code === EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER));
});

test("12. rejects publishStartMs === publishEndMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({ publishEndMs: BASE + 2 * MS_PER_DAY }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.field === "publishEndMs"));
});

test("13. rejects publishStartMs > publishEndMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({
      publishStartMs: BASE + 4 * MS_PER_DAY,
      publishEndMs: BASE + 3 * MS_PER_DAY,
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.field === "publishEndMs"));
});

test("14. rejects reviewStartMs without reviewEndMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({ reviewStartMs: BASE + MS_PER_DAY }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER);
  assert.equal(res.violations[0].field, "reviewEndMs");
});

test("15. rejects reviewEndMs without reviewStartMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({ reviewEndMs: BASE + 2 * MS_PER_DAY }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_PHASE_ORDER);
  assert.equal(res.violations[0].field, "reviewStartMs");
});

test("16. rejects reviewStartMs < submissionEndMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({
      reviewStartMs: BASE + MS_PER_DAY - 1,
      reviewEndMs: BASE + 2 * MS_PER_DAY,
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.field === "reviewStartMs"));
});

test("17. rejects reviewStartMs === reviewEndMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({
      reviewStartMs: BASE + MS_PER_DAY,
      reviewEndMs: BASE + MS_PER_DAY,
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.field === "reviewEndMs"));
});

test("18. rejects reviewEndMs > publishStartMs", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({
      reviewStartMs: BASE + MS_PER_DAY,
      reviewEndMs: BASE + 2 * MS_PER_DAY + 1,
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.some((v) => v.field === "publishStartMs"));
});

// --- 4. Duration and span boundaries ---

test("19. accepts exact default minimum submission and publish durations", () => {
  const res = validateEventScheduleWindow({
    submissionStartMs: BASE,
    submissionEndMs: BASE + MS_PER_MINUTE,
    publishStartMs: BASE + MS_PER_MINUTE,
    publishEndMs: BASE + 2 * MS_PER_MINUTE,
  });
  assert.equal(res.ok, true);
});

test("20. rejects submission duration 1ms below minimum", () => {
  const res = validateEventScheduleWindow({
    submissionStartMs: BASE,
    submissionEndMs: BASE + MS_PER_MINUTE - 1,
    publishStartMs: BASE + MS_PER_MINUTE,
    publishEndMs: BASE + 2 * MS_PER_MINUTE,
  });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.PHASE_DURATION_TOO_SHORT);
  assert.equal(res.violations[0].field, "submissionDurationMs");
});

test("21. rejects publish duration 1ms below minimum", () => {
  const res = validateEventScheduleWindow({
    submissionStartMs: BASE,
    submissionEndMs: BASE + MS_PER_MINUTE,
    publishStartMs: BASE + MS_PER_MINUTE,
    publishEndMs: BASE + 2 * MS_PER_MINUTE - 1,
  });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.PHASE_DURATION_TOO_SHORT);
  assert.equal(res.violations[0].field, "publishDurationMs");
});

test("22. enforces custom minReviewDurationMs boundary (exact pass)", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({
      reviewStartMs: BASE + MS_PER_DAY,
      reviewEndMs: BASE + MS_PER_DAY + MS_PER_HOUR,
    }),
    { minReviewDurationMs: MS_PER_HOUR },
  );
  assert.equal(res.ok, true);
});

test("23. enforces custom minReviewDurationMs boundary (1ms short fail)", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({
      reviewStartMs: BASE + MS_PER_DAY,
      reviewEndMs: BASE + MS_PER_DAY + MS_PER_HOUR - 1,
    }),
    { minReviewDurationMs: MS_PER_HOUR },
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.PHASE_DURATION_TOO_SHORT);
  assert.equal(res.violations[0].field, "reviewDurationMs");
});

test("24. accepts exact maxTotalSpanMs", () => {
  const res = validateEventScheduleWindow({
    submissionStartMs: BASE,
    submissionEndMs: BASE + MS_PER_DAY,
    publishStartMs: BASE + MS_PER_DAY,
    publishEndMs: BASE + DEFAULT_MAX_TOTAL_SPAN_MS,
  });
  assert.equal(res.ok, true);
});

test("25. rejects totalSpanMs 1ms above maxTotalSpanMs", () => {
  const res = validateEventScheduleWindow({
    submissionStartMs: BASE,
    submissionEndMs: BASE + MS_PER_DAY,
    publishStartMs: BASE + MS_PER_DAY,
    publishEndMs: BASE + DEFAULT_MAX_TOTAL_SPAN_MS + 1,
  });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.TOTAL_SPAN_EXCEEDED);
});

test("26. enforces custom maxTotalSpanMs", () => {
  const res = validateEventScheduleWindow(makeValidWindow(), {
    maxTotalSpanMs: 4 * MS_PER_DAY,
  });
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.TOTAL_SPAN_EXCEEDED);
});

// --- 5. Timestamp validation (fail-closed) ---

test("27. rejects NaN timestamp", () => {
  const res = validateEventScheduleWindow(makeValidWindow({ submissionStartMs: NaN }));
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
});

test("28. rejects Infinity timestamp", () => {
  const res = validateEventScheduleWindow(makeValidWindow({ publishEndMs: Infinity }));
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
});

test("29. rejects -Infinity timestamp", () => {
  const res = validateEventScheduleWindow(makeValidWindow({ submissionStartMs: -Infinity }));
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
});

test("30. rejects negative timestamp", () => {
  const res = validateEventScheduleWindow(makeValidWindow({ submissionStartMs: -1 }));
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
});

test("31. rejects non-integer float timestamp", () => {
  const res = validateEventScheduleWindow(makeValidWindow({ submissionEndMs: BASE + 1000.5 }));
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
});

test("32. rejects unsafe integer timestamp (> MAX_SAFE_INTEGER)", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({ publishEndMs: Number.MAX_SAFE_INTEGER + 1 }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
});

test("33. rejects string timestamp", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({ submissionStartMs: String(BASE) }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
});

test("34. rejects invalid reviewStartMs / reviewEndMs timestamps", () => {
  const res = validateEventScheduleWindow(
    makeValidWindow({ reviewStartMs: NaN, reviewEndMs: -5 }),
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations.length, 2);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
  assert.equal(res.violations[1].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
});

test("35. rejects non-object window input (null, array, primitive)", () => {
  assert.equal(validateEventScheduleWindow(null).ok, false);
  assert.equal(validateEventScheduleWindow([]).ok, false);
  assert.equal(validateEventScheduleWindow("bad").ok, false);
  assert.equal(validateEventScheduleWindow(undefined).ok, false);
});

test("36. rejects invalid policy object and invalid policy fields", () => {
  const r1 = validateEventScheduleWindow(makeValidWindow(), null);
  assert.equal(r1.ok, false);
  assert.equal(r1.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG);

  const r2 = validateEventScheduleWindow(makeValidWindow(), {
    minSubmissionDurationMs: -1,
    maxTotalSpanMs: 1.5,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.violations.length, 2);
  assert.equal(r2.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG);
  assert.equal(r2.violations[1].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG);
});

// --- 6. Touching vs overlapping intervals ---

test("37. allows disjoint sibling event with zero conflicts", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    [makeSibling({ eventId: "s1", seriesId: "s1", startMs: BASE + 2 * MS_PER_DAY, endMs: BASE + 3 * MS_PER_DAY })],
  );
  assert.equal(res.ok, true);
  assert.equal(res.checkedSiblingCount, 1);
  assert.equal(res.conflicts.length, 0);
});

test("38. allows touching sibling before candidate when bufferGapMs is 0", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE + MS_PER_DAY, endMs: BASE + 2 * MS_PER_DAY },
    [makeSibling({ eventId: "sib-before", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY })],
    { bufferGapMs: 0 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.conflicts.length, 0);
});

test("39. allows touching sibling after candidate when bufferGapMs is 0", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    [makeSibling({ eventId: "sib-after", seriesId: "s1", startMs: BASE + MS_PER_DAY, endMs: BASE + 2 * MS_PER_DAY })],
    { bufferGapMs: 0 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.conflicts.length, 0);
});

test("40. detects 1ms overlap at end of candidate", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY + 1 },
    [makeSibling({ eventId: "sib-1", seriesId: "s1", startMs: BASE + MS_PER_DAY, endMs: BASE + 2 * MS_PER_DAY })],
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].kind, "overlap");
  assert.equal(res.conflicts[0].overlapMs, 1);
  assert.equal(res.conflicts[0].gapMs, 0);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.SIBLING_OVERLAP);
});

test("41. detects 1ms overlap at start of candidate", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE + MS_PER_DAY - 1, endMs: BASE + 2 * MS_PER_DAY },
    [makeSibling({ eventId: "sib-1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY })],
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts[0].overlapMs, 1);
});

test("42. detects contained sibling overlap", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + 10 * MS_PER_DAY },
    [makeSibling({ eventId: "sib-inner", seriesId: "s1", startMs: BASE + 2 * MS_PER_DAY, endMs: BASE + 4 * MS_PER_DAY })],
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts[0].overlapMs, 2 * MS_PER_DAY);
});

test("43. detects containing sibling overlap", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE + 2 * MS_PER_DAY, endMs: BASE + 4 * MS_PER_DAY },
    [makeSibling({ eventId: "sib-outer", seriesId: "s1", startMs: BASE, endMs: BASE + 10 * MS_PER_DAY })],
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts[0].overlapMs, 2 * MS_PER_DAY);
});

test("44. detects identical interval overlap", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    [makeSibling({ eventId: "sib-same", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY })],
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts[0].overlapMs, MS_PER_DAY);
});

// --- 7. Buffer gap enforcement ---

test("45. rejects touching sibling when bufferGapMs > 0", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    [makeSibling({ eventId: "sib-touch", seriesId: "s1", startMs: BASE + MS_PER_DAY, endMs: BASE + 2 * MS_PER_DAY })],
    { bufferGapMs: MS_PER_HOUR },
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].kind, "buffer_gap");
  assert.equal(res.conflicts[0].gapMs, 0);
  assert.equal(res.conflicts[0].requiredBufferGapMs, MS_PER_HOUR);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.BUFFER_GAP_VIOLATION);
});

test("46. rejects gap 1ms shorter than bufferGapMs", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    [makeSibling({ eventId: "sib-close", seriesId: "s1", startMs: BASE + MS_PER_DAY + MS_PER_HOUR - 1, endMs: BASE + 2 * MS_PER_DAY })],
    { bufferGapMs: MS_PER_HOUR },
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts[0].kind, "buffer_gap");
  assert.equal(res.conflicts[0].gapMs, MS_PER_HOUR - 1);
});

test("47. accepts gap exactly equal to bufferGapMs", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    [makeSibling({ eventId: "sib-ok", seriesId: "s1", startMs: BASE + MS_PER_DAY + MS_PER_HOUR, endMs: BASE + 2 * MS_PER_DAY })],
    { bufferGapMs: MS_PER_HOUR },
  );
  assert.equal(res.ok, true);
  assert.equal(res.conflicts.length, 0);
});

test("48. enforces bufferGapMs on preceding sibling too", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE + MS_PER_DAY + MS_PER_MINUTE, endMs: BASE + 2 * MS_PER_DAY },
    [makeSibling({ eventId: "sib-prev", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY })],
    { bufferGapMs: MS_PER_HOUR },
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts[0].gapMs, MS_PER_MINUTE);
});

// --- 8. Self-update exclusion ---

test("49. excludes self by eventId on update", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "evt-self", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY },
    [makeSibling({ eventId: "evt-self", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY })],
  );
  assert.equal(res.ok, true);
  assert.equal(res.excludedSelfCount, 1);
  assert.equal(res.checkedSiblingCount, 0);
  assert.equal(res.conflicts.length, 0);
});

test("50. excludes self even with bufferGapMs > 0", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "evt-self", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    [makeSibling({ eventId: "evt-self", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY })],
    { bufferGapMs: 7 * MS_PER_DAY },
  );
  assert.equal(res.ok, true);
  assert.equal(res.excludedSelfCount, 1);
});

// --- 9. Archived / cancelled / cross-series handling ---

test("51. ignores archived and cancelled siblings by default", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY },
    [
      makeSibling({ eventId: "a1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY, status: "archived" }),
      makeSibling({ eventId: "c2", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY, status: "cancelled" }),
      makeSibling({ eventId: "c3", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY, status: "canceled" }),
    ],
  );
  assert.equal(res.ok, true);
  assert.equal(res.ignoredSiblingCount, 3);
  assert.equal(res.checkedSiblingCount, 0);
});

test("52. status ignore check is case-insensitive and trimmed", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY },
    [
      makeSibling({ eventId: "a1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY, status: "  ARCHIVED " }),
      makeSibling({ eventId: "c2", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY, status: "Cancelled" }),
    ],
  );
  assert.equal(res.ok, true);
  assert.equal(res.ignoredSiblingCount, 2);
});

test("53. detects overlap with archived sibling when ignoreArchived is false", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY },
    [makeSibling({ eventId: "a1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY, status: "archived" })],
    { ignoreArchived: false },
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].eventId, "a1");
});

test("54. detects overlap with cancelled sibling when ignoreCancelled is false", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY },
    [makeSibling({ eventId: "x1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY, status: "cancelled" })],
    { ignoreCancelled: false },
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts.length, 1);
});

test("55. respects custom ignoredStatuses override", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY },
    [
      makeSibling({ eventId: "d1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY, status: "draft" }),
      makeSibling({ eventId: "a1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY, status: "archived" }),
    ],
    { ignoredStatuses: ["draft"] },
  );
  assert.equal(res.ok, false);
  assert.equal(res.ignoredSiblingCount, 1);
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].eventId, "a1");
});

test("56. ignores siblings in different series by default", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "series-a", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY },
    [makeSibling({ eventId: "other-1", seriesId: "series-b", startMs: BASE, endMs: BASE + MS_PER_DAY })],
  );
  assert.equal(res.ok, true);
  assert.equal(res.ignoredSiblingCount, 1);
  assert.equal(res.checkedSiblingCount, 0);
});

test("57. checks cross-series siblings when includeCrossSeries is true", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "series-a", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY },
    [makeSibling({ eventId: "other-1", seriesId: "series-b", startMs: BASE, endMs: BASE + MS_PER_DAY })],
    { includeCrossSeries: true },
  );
  assert.equal(res.ok, false);
  assert.equal(res.conflicts.length, 1);
  assert.equal(res.conflicts[0].seriesId, "series-b");
});

// --- 10. Max sibling count cap ---

test("58. accepts sibling count equal to maxSiblingCount", () => {
  const siblings = Array.from({ length: 5 }, (_, i) =>
    makeSibling({
      eventId: `sib-${i}`,
      seriesId: "s1",
      startMs: BASE + (10 + i * 2) * MS_PER_DAY,
      endMs: BASE + (11 + i * 2) * MS_PER_DAY,
    }),
  );
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    siblings,
    { maxSiblingCount: 5 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.checkedSiblingCount, 5);
});

test("59. fails closed when sibling count exceeds maxSiblingCount", () => {
  const siblings = Array.from({ length: 6 }, (_, i) =>
    makeSibling({
      eventId: `sib-${i}`,
      seriesId: "s1",
      startMs: BASE + (10 + i * 2) * MS_PER_DAY,
      endMs: BASE + (11 + i * 2) * MS_PER_DAY,
    }),
  );
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    siblings,
    { maxSiblingCount: 5 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.SIBLING_LIMIT_EXCEEDED);
});

// --- 11. Deterministic ordering ---

test("60. orders conflicts deterministically by startMs then binary eventId", () => {
  const siblings = [
    makeSibling({ eventId: "evt-z", seriesId: "s1", startMs: BASE + MS_PER_HOUR, endMs: BASE + 3 * MS_PER_HOUR }),
    makeSibling({ eventId: "evt-b", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_HOUR }),
    makeSibling({ eventId: "evt-A", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_HOUR }),
    makeSibling({ eventId: "evt-a", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_HOUR }),
  ];
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + 5 * MS_PER_HOUR },
    siblings,
  );
  assert.equal(res.ok, false);
  // Binary ASCII order: 'A' (65) < 'a' (97) < 'b' (98), then later startMs 'evt-z'
  assert.deepEqual(
    res.conflicts.map((c) => c.eventId),
    ["evt-A", "evt-a", "evt-b", "evt-z"],
  );
  assert.deepEqual(
    res.violations.map((v) => v.detail.siblingEventId),
    ["evt-A", "evt-a", "evt-b", "evt-z"],
  );
});

// --- 12. Fail-closed invalid inputs for sibling checks ---

test("61. rejects non-array siblings list", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    "not-an-array",
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_INPUT);
});

test("62. rejects malformed candidate (empty eventId, empty seriesId, inverted interval)", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "   ", seriesId: "", startMs: BASE + 1000, endMs: BASE },
    [],
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.length >= 3);
});

test("63. rejects malformed sibling records (null, missing id, non-string status, inverted times)", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    [
      null,
      { eventId: "", seriesId: "s1", startMs: BASE, endMs: BASE + 1000 },
      { eventId: "s-bad-status", seriesId: "s1", startMs: BASE, endMs: BASE + 1000, status: 42 },
      { eventId: "s-inverted", seriesId: "s1", startMs: BASE + 2000, endMs: BASE + 1000 },
    ],
  );
  assert.equal(res.ok, false);
  assert.equal(res.violations.length, 4);
  for (const v of res.violations) {
    assert.equal(v.code, EVENT_SCHEDULE_ERROR_CODES.INVALID_SIBLING_RECORD);
  }
});

test("64. rejects invalid overlapConfig fields", () => {
  const res = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY },
    [],
    {
      bufferGapMs: -10,
      maxSiblingCount: Infinity,
      ignoreArchived: "yes",
      ignoredStatuses: ["ok", ""],
    },
  );
  assert.equal(res.ok, false);
  assert.ok(res.violations.every((v) => v.code === EVENT_SCHEDULE_ERROR_CODES.INVALID_CONFIG));
  assert.equal(res.violations.length, 4);
});

// --- 13. evaluateEventSchedulePlan & assertEventScheduleValid ---

test("65. evaluateEventSchedulePlan passes for valid non-overlapping plan", () => {
  const res = evaluateEventSchedulePlan({
    candidate: makeCandidate(),
    siblings: [makeSibling()],
    policy: { minSubmissionDurationMs: MS_PER_HOUR },
    overlapConfig: { bufferGapMs: MS_PER_HOUR },
  });
  assert.equal(res.ok, true);
  assert.equal(res.windowResult.ok, true);
  assert.ok(res.overlapResult);
  assert.equal(res.overlapResult.ok, true);
  assert.equal(res.violations.length, 0);
});

test("66. evaluateEventSchedulePlan short-circuits overlap check when window is invalid", () => {
  const res = evaluateEventSchedulePlan({
    candidate: makeCandidate({ submissionEndMs: BASE }),
    siblings: [makeSibling({ startMs: BASE, endMs: BASE + MS_PER_DAY })],
  });
  assert.equal(res.ok, false);
  assert.equal(res.windowResult.ok, false);
  assert.equal(res.overlapResult, null);
  assert.ok(res.violations.length > 0);
});

test("67. evaluateEventSchedulePlan fails closed on non-object input", () => {
  const res = evaluateEventSchedulePlan(null);
  assert.equal(res.ok, false);
  assert.equal(res.windowResult.ok, false);
  assert.equal(res.overlapResult, null);
  assert.equal(res.violations[0].code, EVENT_SCHEDULE_ERROR_CODES.INVALID_INPUT);
});

test("68. assertEventScheduleValid returns frozen result on valid plan", () => {
  const res = assertEventScheduleValid({
    candidate: makeCandidate(),
    siblings: [],
  });
  assert.equal(res.ok, true);
  assert.equal(Object.isFrozen(res), true);
});

test("69. assertEventScheduleValid throws EventScheduleOverlapError on overlap", () => {
  assert.throws(
    () =>
      assertEventScheduleValid({
        candidate: makeCandidate(),
        siblings: [makeSibling({ eventId: "sib-clash", startMs: BASE + MS_PER_DAY, endMs: BASE + 3 * MS_PER_DAY })],
      }),
    (err) => {
      assert.ok(err instanceof EventScheduleOverlapError);
      assert.equal(err.name, "EventScheduleOverlapError");
      assert.equal(err.code, EVENT_SCHEDULE_ERROR_CODES.SIBLING_OVERLAP);
      assert.equal(err.conflicts.length, 1);
      assert.equal(err.conflicts[0].eventId, "sib-clash");
      assert.equal(Object.isFrozen(err.violations), true);
      assert.equal(Object.isFrozen(err.conflicts), true);
      return true;
    },
  );
});

test("70. assertEventScheduleValid throws EventScheduleOverlapError on window violation", () => {
  assert.throws(
    () =>
      assertEventScheduleValid({
        candidate: makeCandidate({ submissionStartMs: -100 }),
        siblings: [],
      }),
    (err) => {
      assert.ok(err instanceof EventScheduleOverlapError);
      assert.equal(err.code, EVENT_SCHEDULE_ERROR_CODES.INVALID_TIMESTAMP);
      assert.equal(err.conflicts.length, 0);
      return true;
    },
  );
});

// --- 14. Deep immutability & zero input mutation ---

test("71. outputs from all functions are deeply frozen", () => {
  const winRes = validateEventScheduleWindow(makeValidWindow());
  assert.equal(Object.isFrozen(winRes), true);
  assert.equal(Object.isFrozen(winRes.window), true);
  assert.equal(Object.isFrozen(winRes.violations), true);

  const ovRes = detectSiblingScheduleOverlaps(
    { eventId: "c1", seriesId: "s1", startMs: BASE, endMs: BASE + 2 * MS_PER_DAY },
    [makeSibling({ eventId: "s1", seriesId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY })],
  );
  assert.equal(Object.isFrozen(ovRes), true);
  assert.equal(Object.isFrozen(ovRes.conflicts), true);
  assert.equal(Object.isFrozen(ovRes.conflicts[0]), true);
  assert.equal(Object.isFrozen(ovRes.violations), true);
  assert.equal(Object.isFrozen(ovRes.violations[0]), true);
  assert.equal(Object.isFrozen(ovRes.violations[0].detail), true);

  const planRes = evaluateEventSchedulePlan({
    candidate: makeCandidate(),
    siblings: [makeSibling({ eventId: "s1", startMs: BASE, endMs: BASE + MS_PER_DAY })],
  });
  assert.equal(Object.isFrozen(planRes), true);
  assert.equal(Object.isFrozen(planRes.windowResult), true);
  assert.equal(Object.isFrozen(planRes.overlapResult), true);
  assert.equal(Object.isFrozen(planRes.violations), true);
});

test("72. does not mutate caller inputs (candidate, siblings, policy, overlapConfig)", () => {
  const candidate = makeCandidate();
  const siblings = [
    makeSibling({ eventId: "sib-z", startMs: BASE + MS_PER_HOUR, endMs: BASE + 2 * MS_PER_HOUR }),
    makeSibling({ eventId: "sib-a", startMs: BASE, endMs: BASE + MS_PER_HOUR }),
  ];
  const policy = { minSubmissionDurationMs: MS_PER_MINUTE };
  const overlapConfig = { bufferGapMs: MS_PER_HOUR, ignoredStatuses: ["archived"] };

  const snapshot = JSON.stringify({ candidate, siblings, policy, overlapConfig });
  const res = evaluateEventSchedulePlan({ candidate, siblings, policy, overlapConfig });
  assert.equal(res.ok, false);
  assert.equal(JSON.stringify({ candidate, siblings, policy, overlapConfig }), snapshot);
  // Original siblings array order is preserved
  assert.equal(siblings[0].eventId, "sib-z");
  assert.equal(siblings[1].eventId, "sib-a");
});
