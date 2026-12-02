import assert from "node:assert/strict";
import { test } from "node:test";
import { buildStageQuestionD1MutationBatch } from "../src/event/updatePayload.ts";

test("stage-question mutation planner rejects sparse snapshots before iteration or SQL planning", () => {
  const sparse = new Array(1);
  const cases = [
    { name: "existing questions", existing: sparse, next: [], deletedAnswers: [] },
    { name: "next questions", existing: [], next: sparse, deletedAnswers: [] },
    { name: "deleted answers", existing: [], next: [], deletedAnswers: sparse },
    { name: "undefined existing row", existing: [undefined], next: [], deletedAnswers: [] },
    { name: "null next row", existing: [], next: [null], deletedAnswers: [] },
    { name: "undefined deleted answer", existing: [], next: [], deletedAnswers: [undefined] },
    { name: "numeric existing row", existing: [1], next: [], deletedAnswers: [] },
    { name: "string next row", existing: [], next: ["invalid"], deletedAnswers: [] },
    { name: "boolean deleted answer", existing: [], next: [], deletedAnswers: [false] },
    { name: "array existing row", existing: [[]], next: [], deletedAnswers: [] },
    { name: "Date next row", existing: [], next: [new Date(0)], deletedAnswers: [] },
  ];

  for (const item of cases) {
    const result = buildStageQuestionD1MutationBatch({
      db: {},
      eventId: "event-1",
      existing: item.existing,
      next: item.next,
      deletedAnswers: item.deletedAnswers,
      actorUserId: "admin-1",
      callerQueryCount: 0,
    });
    assert.deepEqual(result, { ok: false, reason: "event_scope" }, item.name);
  }
});
