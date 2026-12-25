import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS,
  MAX_EVENT_CUSTOM_QUESTIONS,
  MAX_STAGE_PERMISSION_QUESTIONS,
  STAGE_ANSWER_DELETE_QUERY_LIMIT,
  STAGE_QUESTION_AUDIT_CONTEXTS,
  STAGE_QUESTION_INSERT_CHUNK_SIZE,
  STAGE_QUESTION_QUERY_LIMIT,
  buildRemovedStageAnswerSelectQuery,
  buildStageQuestionSelectQuery,
  chunkStageQuestionInserts,
  planStageQuestionReconcile,
  sameStageQuestionDefinition,
} from "../src/event/stageQuestionReconcile.ts";

const EVENT_ID = "evt-1";
const ACTOR_ID = "usr-admin-1";

function makePredicatePort(token = { kind: "mock-511-stage-predicate" }) {
  let calls = 0;
  return {
    token,
    get calls() {
      return calls;
    },
    stagePermissionQuestionKeyCondition() {
      calls += 1;
      return token;
    },
  };
}

function q(overrides = {}) {
  return {
    id: "ecq-1",
    event_id: EVENT_ID,
    question_key: "stage_music_rights",
    label: "Music rights confirmation",
    description: null,
    type: "textarea",
    required: 1,
    options_json: null,
    placeholder: "Enter details",
    max_length: 1000,
    sort_order: 10,
    is_active: 1,
    visibility: "review",
    created_at: 1700000000,
    updated_at: 1700000100,
    ...overrides,
  };
}

function ans(overrides = {}) {
  return {
    video_id: "vid-1",
    event_id: EVENT_ID,
    question_id: "ecq-old",
    answer_text: "Confirmed",
    answer_json: null,
    created_at: 1700000050,
    updated_at: 1700000150,
    ...overrides,
  };
}

test("U03t constants match CURRENT event-admin.ts and canonical domain cap", () => {
  assert.equal(MAX_EVENT_CUSTOM_QUESTIONS, 18);
  assert.equal(STAGE_QUESTION_QUERY_LIMIT, 19);
  assert.equal(MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS, 20);
  assert.equal(STAGE_ANSWER_DELETE_QUERY_LIMIT, 21);
  assert.equal(STAGE_QUESTION_INSERT_CHUNK_SIZE, 6);
  assert.equal(MAX_STAGE_PERMISSION_QUESTIONS, 4);
});

test("U03t injects #511 predicate port without duplication and requests LIMIT 19", () => {
  const predicatePort = makePredicatePort({ op: "injected-511-predicate" });
  const query = buildStageQuestionSelectQuery(EVENT_ID, predicatePort);
  assert.equal(predicatePort.calls, 1);
  assert.deepEqual(query, {
    table: "event_custom_questions",
    eventId: EVENT_ID,
    keyPredicate: predicatePort.token,
    limit: 19,
  });
  assert.equal(buildRemovedStageAnswerSelectQuery([]), null);
  assert.deepEqual(buildRemovedStageAnswerSelectQuery(["ecq-a", "ecq-b"]), {
    table: "video_custom_answers",
    questionIds: ["ecq-a", "ecq-b"],
    limit: 21,
  });
});

test("U03t rejects >18 existing stage questions (LIMIT 19 sentinel) and accepts exactly 18", () => {
  const port = makePredicatePort();
  const eighteen = Array.from({ length: 18 }, (_, i) =>
    q({ id: `ecq-${i}`, question_key: `stage_q_${i}`, sort_order: i }),
  );
  const nineteen = [
    ...eighteen,
    q({ id: "ecq-18", question_key: "stage_q_18", sort_order: 18 }),
  ];

  const rejected = planStageQuestionReconcile({
    eventId: EVENT_ID,
    actorUserId: ACTOR_ID,
    predicatePort: port,
    existing: nineteen,
    next: [],
    deletedAnswers: [],
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "snapshot_limit");

  const accepted = planStageQuestionReconcile({
    eventId: EVENT_ID,
    actorUserId: ACTOR_ID,
    predicatePort: port,
    existing: eighteen,
    next: [],
    deletedAnswers: [],
  });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.expectedMutationChanges, [18]);
  assert.equal(accepted.operations[0].kind, "delete_questions");
});

test("U03t rejects >20 removed answers (LIMIT 21 sentinel) and accepts exactly 20", () => {
  const port = makePredicatePort();
  const obsolete = [q({ id: "ecq-old", question_key: "stage_old" })];
  const twenty = Array.from({ length: 20 }, (_, i) =>
    ans({ video_id: `vid-${i}`, question_id: "ecq-old" }),
  );
  const twentyOne = [...twenty, ans({ video_id: "vid-20", question_id: "ecq-old" })];

  const rejected = planStageQuestionReconcile({
    eventId: EVENT_ID,
    actorUserId: ACTOR_ID,
    predicatePort: port,
    existing: obsolete,
    next: [],
    deletedAnswers: twentyOne,
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "answer_limit");

  const accepted = planStageQuestionReconcile({
    eventId: EVENT_ID,
    actorUserId: ACTOR_ID,
    predicatePort: port,
    existing: obsolete,
    next: [],
    deletedAnswers: twenty,
  });
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.expectedMutationChanges, [20, 1]);
  assert.equal(accepted.operations[0].kind, "delete_answers");
  assert.equal(accepted.operations[1].kind, "delete_questions");
});

test("U03t enforces canonical 4-question stage cap independently from chunk=6", () => {
  const port = makePredicatePort();
  const four = Array.from({ length: 4 }, (_, i) =>
    q({ id: `new-${i}`, question_key: `stage_new_${i}`, sort_order: i }),
  );
  const five = [...four, q({ id: "new-4", question_key: "stage_new_4", sort_order: 4 })];

  assert.equal(
    planStageQuestionReconcile({
      eventId: EVENT_ID,
      actorUserId: ACTOR_ID,
      predicatePort: port,
      existing: [],
      next: four,
      deletedAnswers: [],
    }).ok,
    true,
  );
  const rejected = planStageQuestionReconcile({
    eventId: EVENT_ID,
    actorUserId: ACTOR_ID,
    predicatePort: port,
    existing: [],
    next: five,
    deletedAnswers: [],
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "stage_limit");

  assert.deepEqual(
    chunkStageQuestionInserts(Array.from({ length: 13 }, (_, i) => i)).map((c) => c.length),
    [6, 6, 1],
  );
});

test("U03t orders delete_answers -> delete_questions -> update_question -> insert_questions, skips unchanged, preserves id/created_at, strict audits", () => {
  const port = makePredicatePort();
  const unchangedOld = q({ id: "ecq-same", question_key: "stage_same", created_at: 100, updated_at: 200 });
  const unchangedNew = q({ id: "ecq-same-gen", question_key: "stage_same", created_at: 999, updated_at: 999 });
  assert.equal(sameStageQuestionDefinition(unchangedOld, unchangedNew), true);

  const changedOld = q({ id: "ecq-upd", question_key: "stage_upd", label: "Old", created_at: 111, updated_at: 222 });
  const changedNew = q({ id: "ecq-upd-gen", question_key: "stage_upd", label: "New", created_at: 888, updated_at: 999 });

  const obsoleteOld = q({ id: "ecq-old", question_key: "stage_old", updated_at: 333 });
  const obsoleteAns = ans({ video_id: "vid-9", question_id: "ecq-old", updated_at: 444 });
  const insertedNew = q({ id: "ecq-ins", question_key: "stage_ins", label: "Added" });

  const plan = planStageQuestionReconcile({
    eventId: EVENT_ID,
    actorUserId: ACTOR_ID,
    predicatePort: port,
    existing: [unchangedOld, changedOld, obsoleteOld],
    next: [unchangedNew, changedNew, insertedNew],
    deletedAnswers: [obsoleteAns],
  });

  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.operations.map((s) => s.kind),
    ["delete_answers", "delete_questions", "update_question", "insert_questions"],
  );
  assert.deepEqual(plan.expectedMutationChanges, [1, 1, 1, 1]);
  assert.deepEqual(plan.operations[0].casKeys, [
    { video_id: "vid-9", event_id: EVENT_ID, question_id: "ecq-old", updated_at: 444 },
  ]);
  assert.deepEqual(plan.operations[1].casKeys, [{ id: "ecq-old", updated_at: 333 }]);
  assert.deepEqual(plan.operations[2].cas, { id: "ecq-upd", updated_at: 222 });
  assert.equal("id" in plan.operations[2].updateValues, false);
  assert.equal("event_id" in plan.operations[2].updateValues, false);
  assert.equal("created_at" in plan.operations[2].updateValues, false);
  assert.equal(plan.operations[2].after.id, "ecq-upd");
  assert.equal(plan.operations[2].after.created_at, 111);
  assert.equal(plan.operations[2].after.label, "New");

  assert.equal(plan.audits.length, 4);
  assert.deepEqual(
    plan.audits.map((a) => [a.operation, a.context, a.strict, a.retention_class]),
    [
      ["DELETE", STAGE_QUESTION_AUDIT_CONTEXTS.removedAnswer, true, "normal"],
      ["DELETE", STAGE_QUESTION_AUDIT_CONTEXTS.removedQuestion, true, "normal"],
      ["UPDATE", STAGE_QUESTION_AUDIT_CONTEXTS.stageQuestion, true, "normal"],
      ["CREATE", STAGE_QUESTION_AUDIT_CONTEXTS.stageQuestion, true, "normal"],
    ],
  );
});

test("U03t fails closed on scope mismatch, blank actor, duplicate keys/ids, and unrelated answers", () => {
  const port = makePredicatePort();
  const base = { eventId: EVENT_ID, actorUserId: ACTOR_ID, predicatePort: port, existing: [], next: [], deletedAnswers: [] };

  assert.equal(
    planStageQuestionReconcile({ ...base, existing: [q({ event_id: "other" })] }).reason,
    "event_scope",
  );
  assert.equal(
    planStageQuestionReconcile({ ...base, actorUserId: "   " }).reason,
    "actor_identity",
  );
  assert.equal(
    planStageQuestionReconcile({
      ...base,
      existing: [q({ id: "a", question_key: "k" }), q({ id: "b", question_key: "k" })],
    }).reason,
    "duplicate_existing_key",
  );
  assert.equal(
    planStageQuestionReconcile({
      ...base,
      next: [q({ id: "a", question_key: "k" }), q({ id: "b", question_key: "k" })],
    }).reason,
    "duplicate_next_key",
  );
  assert.equal(
    planStageQuestionReconcile({
      ...base,
      existing: [q({ id: "ecq-keep", question_key: "stage_keep" })],
      next: [q({ id: "ecq-keep-gen", question_key: "stage_keep" })],
      deletedAnswers: [ans({ question_id: "ecq-keep" })],
    }).reason,
    "unrelated_answer",
  );
});
