import { test } from "node:test";
import assert from "node:assert/strict";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import {
  readStagePermissionCustomAnswers,
  buildReplaceStagePermissionAnswersPlan,
  stagePermissionQuestionKeyCondition,
} from "./stagePermissionAnswers.ts";
import { stagePermissionQuestionKeyCondition as sharedStageQuestionKeyCondition } from "@flamenode/server-core/video/freeVideoCustomQuestionRead";

test("MIG-0651 CURRENT stage-question CAS uses the canonical shared key predicate", () => {
  assert.strictEqual(stagePermissionQuestionKeyCondition, sharedStageQuestionKeyCondition);
  const query = new SQLiteSyncDialect().sqlToQuery(stagePermissionQuestionKeyCondition());
  assert.deepEqual(query.params, ["stage_permission", "stage_permission_".length, "stage_permission_"]);
});

function createFakeDb(questions, existingAnswers = []) {
  let selectCount = 0;
  const calls = {
    deleted: 0,
    inserted: null,
    assertion: null,
  };
  return {
    calls,
    db: {
      run(statement) {
        calls.assertion = statement;
        return { kind: "assertion", statement };
      },
      select() {
        selectCount += 1;
        return {
          from() {
            return {
              where() {
                return {
                  limit: async () => (selectCount === 1 ? questions : existingAnswers),
                };
              },
            };
          },
        };
      },
      delete() {
        return {
          where: () => {
            calls.deleted += 1;
            return { kind: "delete" };
          },
        };
      },
      insert() {
        return {
          values(values) {
            calls.inserted = values;
            return { kind: "insert" };
          },
        };
      },
    },
  };
}

function createReadFakeDb(questions, answers) {
  let selectCount = 0;
  return {
    select() {
      selectCount += 1;
      return {
        from() {
          return {
            where() {
              return {
                limit: async () => (selectCount === 1 ? questions : answers),
              };
            },
          };
        },
      };
    },
  };
}

test("buildReplaceStagePermissionAnswersPlan plans active stage-permission answers", async () => {
  const { db, calls } = createFakeDb([
    {
      id: "q-stage",
      event_id: "event-a",
      question_key: "stage_permission",
      is_active: 1,
    },
    {
      id: "q-stage-2",
      event_id: "event-a",
      question_key: "stage_permission_2",
      is_active: 0,
    },
  ]);

  const plan = await buildReplaceStagePermissionAnswersPlan(db, {
    videoId: "video-1",
    eventIds: ["event-a"],
    deleteEventIds: ["event-old"],
    stagePermission: JSON.stringify({
      version: 1,
      answers: [
        { id: "stage_permission", label: "Stage", value: "OK" },
        { id: "stage_permission_2", label: "Stage 2", value: "Inactive" },
      ],
    }),
    now: 123,
    actorUserId: "actor-1",
  });

  assert.equal(calls.deleted, 0);
  assert.equal(plan.statements.length, 2);
  assert.deepEqual(plan.expectedChanges, [null, 1]);
  assert.ok(calls.assertion, "question existence assertion precedes answer insert");
  assert.strictEqual(plan.statements[0].statement, calls.assertion);
  const compiled = new SQLiteSyncDialect().sqlToQuery(calls.assertion);
  assert.match(compiled.sql, /COUNT\(\*\)/);
  assert.match(compiled.sql, /event_custom_questions/);
  assert.match(compiled.sql, /question_key/);
  assert.match(compiled.sql, /is_active/);
  assert.ok(compiled.params.includes("event-a"));
  assert.ok(compiled.params.includes("q-stage"));
  // Execute the actual generated SQL, not just matching its predicate names.
  // In particular an invalid ELSE expression must fail even on a valid row.
  const { DatabaseSync } = await import("node:sqlite");
  for (const [label, interleaving, admitted] of [
    ["unchanged", "", true],
    ["unrelated addition", "INSERT INTO event_custom_questions VALUES ('decoy', 'event-b', 'stage_permission', 1)", true],
    ["deleted", "DELETE FROM event_custom_questions WHERE id = 'q-stage'", false],
    ["moved", "UPDATE event_custom_questions SET event_id = 'event-b' WHERE id = 'q-stage'", false],
    ["renamed", "UPDATE event_custom_questions SET question_key = 'stage_permission_renamed' WHERE id = 'q-stage'", false],
    ["deactivated", "UPDATE event_custom_questions SET is_active = 0 WHERE id = 'q-stage'", false],
  ]) {
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`CREATE TABLE event_custom_questions (
        id TEXT PRIMARY KEY, event_id TEXT NOT NULL, question_key TEXT NOT NULL, is_active INTEGER NOT NULL
      );
      INSERT INTO event_custom_questions VALUES
        ('q-stage', 'event-a', 'stage_permission', 1),
        ('q-stage-2', 'event-a', 'stage_permission_2', 0);`);
      if (interleaving) sqlite.exec(interleaving);
      const statement = sqlite.prepare(compiled.sql);
      if (admitted) {
        assert.deepEqual(Object.values(statement.get(...compiled.params)), [1], label);
      } else {
        assert.throws(() => statement.get(...compiled.params), /malformed JSON/, label);
      }
    } finally {
      sqlite.close();
    }
  }
  assert.deepEqual(calls.inserted, [
    {
      video_id: "video-1",
      event_id: "event-a",
      question_id: "q-stage",
      answer_text: "OK",
      answer_json: null,
      created_at: 123,
      updated_at: 123,
    },
  ]);
});

test("buildReplaceStagePermissionAnswersPlan clears stale answers when submission is empty", async () => {
  const existing = {
    video_id: "video-1",
    event_id: "event-a",
    question_id: "q-stage",
    answer_text: "old",
    answer_json: null,
    created_at: 100,
    updated_at: 100,
  };
  const { db, calls } = createFakeDb([
    {
      id: "q-stage",
      event_id: "event-a",
      question_key: "stage_permission",
      is_active: 1,
    },
  ], [existing]);

  const plan = await buildReplaceStagePermissionAnswersPlan(db, {
    videoId: "video-1",
    eventIds: ["event-a"],
    stagePermission: null,
    now: 123,
    actorUserId: "actor-1",
  });

  assert.equal(calls.deleted, 1);
  assert.equal(calls.inserted, null);
  assert.deepEqual(plan.expectedChanges, [1]);
  assert.deepEqual(plan.audits[0].before, existing);
});

test("readStagePermissionCustomAnswers serializes normalized answers", async () => {
  const db = createReadFakeDb(
    [
      {
        id: "q-stage",
        event_id: "event-a",
        question_key: "stage_permission",
        label: "Stage",
        sort_order: 0,
        is_active: 1,
      },
      {
        id: "q-stage-2",
        event_id: "event-a",
        question_key: "stage_permission_2",
        label: "Stage 2",
        sort_order: 1,
        is_active: 1,
      },
    ],
    [
      { question_id: "q-stage", answer_text: "OK" },
      { question_id: "q-stage-2", answer_text: "条件あり" },
    ],
  );

  const result = await readStagePermissionCustomAnswers(db, {
    videoId: "video-1",
    eventIds: ["event-a"],
  });

  assert.deepEqual(JSON.parse(result), {
    version: 1,
    answers: [
      { id: "stage_permission", label: "Stage", value: "OK" },
      { id: "stage_permission_2", label: "Stage 2", value: "条件あり" },
    ],
  });
});

test("readStagePermissionCustomAnswers returns null when normalized answers are empty", async () => {
  const db = createReadFakeDb(
    [
      {
        id: "q-stage",
        event_id: "event-a",
        question_key: "stage_permission",
        label: "Stage",
        sort_order: 0,
        is_active: 1,
      },
    ],
    [],
  );

  const result = await readStagePermissionCustomAnswers(db, {
    videoId: "video-1",
    eventIds: ["event-a"],
  });

  assert.equal(result, null);
});

test("readStagePermissionCustomAnswers returns null before questions are synced", async () => {
  const db = createReadFakeDb([], []);

  const result = await readStagePermissionCustomAnswers(db, {
    videoId: "video-1",
    eventIds: ["event-a"],
  });

  assert.equal(result, null);
});
