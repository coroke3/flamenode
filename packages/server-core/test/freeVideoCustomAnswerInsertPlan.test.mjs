import assert from "node:assert/strict";
import test from "node:test";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { videoCustomAnswers } from "@flamenode/db/schema";
import { createSqlite, insert } from "../../../apps/api/test/support/personalHarness.mjs";
import { buildFreeVideoCustomAnswerInsertPlan } from "../src/video/freeVideoCustomAnswerInsertPlan.ts";
import { compareSqliteBinaryText } from "../src/video/memberSetSnapshot.ts";

const args = { videoId: "v:a/b", eventId: "ev-a", actorUserId: "user-a", now: 1700000000 };
const draft = (q) => ({ event_id: "ev-a", question_id: q, question_key: q, answer_text: "test", answer_json: null });
const question = (id, changes = {}) => {
  const row = {
    id, event_id: "ev-a", question_key: id, label: "Question " + id,
    type: "text", required: 0, options_json: null,
    max_length: null, sort_order: 0, visibility: "review",
    updated_at: 1700000000, ...changes,
  };
  return {
    id: row.id, event_id: row.event_id, question_key: row.question_key,
    label: row.label, type: row.type, required: row.required === 1,
    options: row.options_json ? JSON.parse(row.options_json) : [],
    max_length: row.max_length, is_active: true, source: row,
  };
};
function fixture() {
  const recorded = { run: [], table: null, inserted: null, execution: 0 };
  const db = {
    run(statement) { recorded.run.push(statement); return { kind: "assertion", sql: statement }; },
    insert(table) {
      recorded.table = table;
      return { values(rows) { recorded.inserted = rows; return { kind: "insert" }; } };
    },
    batch() { recorded.execution++; throw new Error("planner must not execute"); },
  };
  return { db, recorded };
}
const sorted = (...values) => values.sort((a, b) =>
  a.source.sort_order - b.source.sort_order ||
  compareSqliteBinaryText(a.id, b.id),
);

test("MIG-0651 custom-answer plan: unaffiliated zero plan, no stale event answers", () => {
  const { db, recorded } = fixture();
  assert.deepEqual(buildFreeVideoCustomAnswerInsertPlan(db, {
    ...args, eventId: null, questions: [], drafts: [],
  }), { statements: [], expectedChanges: [], audits: [] });
  assert.throws(() => buildFreeVideoCustomAnswerInsertPlan(db, {
    ...args, eventId: null, questions: [], drafts: [draft("q-1")],
  }), /video_custom_answer_event_missing/);
  assert.equal(recorded.execution, 0);
});

test("MIG-0651 custom-answer plan: invalid/duplicate/unrecognized and >4 drafts fail before any D1", () => {
  const { db, recorded } = fixture();
  const qs = sorted(...Array.from({ length: 5 }, (_, i) => question("q" + i)));
  const cases = [
    { drafts: qs.map(q => draft(q.id)), error: /atomic_limit/ },
    { drafts: [draft("q1"), draft("q1")], error: /duplicate_question/ },
    { drafts: [{ ...draft("q1"), event_id: "other" }], error: /draft_invalid/ },
    { drafts: [draft("unknown")], error: /draft_invalid/ },
    { drafts: [{ ...draft("q1"), answer_text: "" }], error: /draft_invalid/ },
    { drafts: [{ ...draft("q1"), answer_json: "[]" }], error: /draft_invalid/ },
  ];
  for (const { drafts, error } of cases) {
    assert.throws(() => buildFreeVideoCustomAnswerInsertPlan(db, {
      ...args, questions: qs, drafts,
    }), error);
  }
  assert.equal(recorded.run.length, 0);
  assert.equal(recorded.inserted, null);
});

test("MIG-0651 custom-answer plan: policy snapshot assertion precedes single INSERT and strict audits", () => {
  const { db, recorded } = fixture();
  const qs = sorted(question("q:A"), question("q-B", {
    type: "checkbox", options_json: '["A"]',
  }));
  assert.deepEqual(qs.map(q => q.id), ["q-B", "q:A"], "SQLite BINARY differs from locale collation");
  const plan = buildFreeVideoCustomAnswerInsertPlan(db, {
    ...args, questions: qs,
    drafts: [{ ...draft("q-B"), answer_text: null, answer_json: '["A"]' }, draft("q:A")],
  });
  assert.strictEqual(recorded.table, videoCustomAnswers);
  assert.equal(plan.statements.length, 2);
  assert.deepEqual(plan.statements[0], { kind: "assertion", sql: recorded.run[0] });
  assert.deepEqual(plan.statements[1], { kind: "insert" });
  assert.deepEqual(plan.expectedChanges, [null, 2]);
  assert.equal(recorded.execution, 0);
  assert.deepEqual(recorded.inserted[0], {
    video_id: "v:a/b", event_id: "ev-a", question_id: "q-B",
    answer_text: null, answer_json: '["A"]',
    created_at: args.now, updated_at: args.now,
  });
  const query = new SQLiteSyncDialect().sqlToQuery(recorded.run[0]);
  assert.match(query.sql, /json_group_array/);
  assert.match(query.sql, /event_custom_questions/);
  assert.match(query.sql, /json_extract\('not-valid-json'/);
  assert.ok(query.params.includes("ev-a"));
  assert.ok(query.params.some(p => typeof p === "string" && p.includes('"q:A"') && p.includes('"q-B"')));
  assert.deepEqual(plan.audits.map(a => [a.table_name, a.operation, a.strict, a.target_id]), [
    ["video_custom_answers", "CREATE", true, "v%3Aa%2Fb:ev-a:q-B"],
    ["video_custom_answers", "CREATE", true, "v%3Aa%2Fb:ev-a:q%3AA"],
  ]);
  assert.deepEqual(plan.audits[0].after, recorded.inserted[0]);
  assert.notStrictEqual(plan.audits[0].after, recorded.inserted[0]);
});

test("MIG-0651 custom-answer plan: a caller cannot bypass required, options, length or checkbox checks", () => {
  const { db, recorded } = fixture();
  const questions = sorted(
    question("required", { required: 1, sort_order: 0 }),
    question("choices", { type: "select", options_json: '["A","B"]', sort_order: 1 }),
    question("details", { max_length: 3, sort_order: 2 }),
    question("multi", { type: "checkbox", options_json: '["X","Y"]', sort_order: 3 }),
  );
  const required = draft("required");
  const cases = [
    { drafts: [], error: /draft_policy_invalid/ },
    { drafts: [{ ...required, answer_text: "  " }], error: /draft_invalid/ },
    { drafts: [required, { ...draft("choices"), answer_text: "nope" }], error: /draft_policy_invalid/ },
    { drafts: [required, { ...draft("details"), answer_text: "too-long" }], error: /draft_policy_invalid/ },
    { drafts: [required, { ...draft("multi"), answer_text: null, answer_json: '["X","Z"]' }], error: /draft_policy_invalid/ },
    { drafts: [required, { ...draft("multi"), answer_text: null, answer_json: '["X","X"]' }], error: /draft_policy_invalid/ },
    { drafts: [required, { ...draft("multi"), answer_text: null, answer_json: '{invalid' }], error: /draft_invalid/ },
    { drafts: [{ ...draft("multi"), answer_text: null, answer_json: '["X"]' }, required], error: /draft_policy_invalid/ },
  ];
  for (const { drafts, error } of cases) {
    assert.throws(
      () => buildFreeVideoCustomAnswerInsertPlan(db, { ...args, questions, drafts }),
      error,
    );
  }
  assert.equal(recorded.inserted, null, "invalid input creates no mutation statement");
});

test("MIG-0651 custom-answer plan: impossible checkbox replay preserves malformed-draft precedence", () => {
  const { db, recorded } = fixture();
  const options = Array.from({ length: 50 }, (_, i) => "option-" + i);
  const multi = question("multi", { type: "checkbox", options_json: JSON.stringify(options), sort_order: 0 });
  const later = question("later", { type: "checkbox", options_json: '["X"]', sort_order: 1 });
  const scalar = question("scalar", { sort_order: 2 });
  const qs = sorted(multi, later, scalar);
  const checkbox = (values, q = "multi") => ({
    ...draft(q), answer_text: null, answer_json: JSON.stringify(values),
  });
  for (const values of [Array(10000).fill(options[0]), [...options, options[0]], [...options, "foreign"]]) {
    const invalid = checkbox(values);
    assert.throws(() => buildFreeVideoCustomAnswerInsertPlan(db, {
      ...args, questions: qs, drafts: [invalid],
    }), /video_custom_answer_draft_policy_invalid/);
    // A malformed later JSON draft was rejected before replay in CURRENT.
    for (const answer_json of ["{invalid", '["X",3]', '[ "X" ]', "[]"]) {
      assert.throws(() => buildFreeVideoCustomAnswerInsertPlan(db, {
        ...args, questions: qs, drafts: [invalid, { ...checkbox(["X"], "later"), answer_json }],
      }), /video_custom_answer_draft_invalid$/);
    }
  }
  assert.throws(() => buildFreeVideoCustomAnswerInsertPlan(db, {
    ...args, questions: qs, drafts: [checkbox(["option-0"], "scalar")],
  }), /video_custom_answer_draft_policy_invalid/);
  assert.equal(recorded.run.length, 0);
  assert.equal(recorded.inserted, null);
  const valid = checkbox(options);
  const plan = buildFreeVideoCustomAnswerInsertPlan(db, {
    ...args, questions: qs, drafts: [valid, checkbox(["X"], "later")],
  });
  assert.deepEqual(plan.expectedChanges, [null, 2]);
  assert.equal(recorded.inserted[0].answer_json, valid.answer_json);
  assert.equal(recorded.inserted[1].answer_json, '["X"]');
});

test("MIG-0651 custom-answer plan: reject mismatched normalized options; allow legacy type fallback", () => {
  const { db } = fixture();
  const select = question("q-select", { type: "select", options_json: '["A","B"]' });
  assert.throws(() => buildFreeVideoCustomAnswerInsertPlan(db, {
    ...args,
    questions: [{ ...select, options: ["Z"] }],
    drafts: [{ ...draft("q-select"), answer_text: "Z" }],
  }), /video_custom_question_snapshot_invalid/);

  const legacy = question("q-legacy", { type: "unrecognized_legacy_question_type" });
  const compatible = { ...legacy, type: "textarea" };
  const result = buildFreeVideoCustomAnswerInsertPlan(db, {
    ...args, questions: [compatible], drafts: [draft("q-legacy")],
  });
  assert.deepEqual(result.expectedChanges, [null, 1]);
  assert.equal(result.audits.length, 1);
  assert.equal(result.audits[0].after.answer_text, "test");
});

test("MIG-0651 custom-answer plan: zero submitted answers still asserts unchanged question set", () => {
  const { db, recorded } = fixture();
  const plan = buildFreeVideoCustomAnswerInsertPlan(db, {
    ...args, questions: [], drafts: [],
  });
  assert.equal(recorded.run.length, 1);
  assert.deepEqual(plan.expectedChanges, [null]);
  assert.equal(plan.audits.length, 0);
  assert.equal(plan.statements.length, 1);
  assert.equal(recorded.inserted, null);
});

test("MIG-0651 custom-answer plan: real SQLite fails closed on concurrent question policies", () => {
  const sqlite = createSqlite();
  const { db, recorded } = fixture();
  try {
    insert(sqlite, "events", { id: "ev-a", title: "Event A" });
    insert(sqlite, "events", { id: "ev-b", title: "Event B" });
    const q = question("q-check");
    insert(sqlite, "event_custom_questions", {
      ...q.source, is_active: 1,
    });
    const plan = buildFreeVideoCustomAnswerInsertPlan(db, {
      ...args, questions: [q], drafts: [draft("q-check")],
    });
    assert.equal(plan.statements.length, 2);
    const query = new SQLiteSyncDialect().sqlToQuery(recorded.run[0]);
    const check = () => sqlite.prepare(query.sql).get(...query.params);
    assert.doesNotThrow(check, "unchanged policy must pass");
    // The complementary shared predicate excludes exact/prefixed stage keys,
    // regardless of activation. Near-prefix and case variants remain general.
    for (const [key, excluded] of [["stage_permission", true], ["stage_permission_", true],
      ["stage_permission_2", true], ["Stage_permission_2", false], ["stage_permissionX", false]]) {
      insert(sqlite, "event_custom_questions", {
        id: "q-stage-key-fixture", event_id: "ev-a", question_key: key,
        label: "Fixture", type: "text", is_active: 1,
      });
      if (excluded) assert.doesNotThrow(check, key);
      else assert.throws(check, /malformed JSON/, key);
      sqlite.prepare("DELETE FROM event_custom_questions WHERE id='q-stage-key-fixture'").run();
    }
    assert.doesNotThrow(check, "restoring original set passes");
    const set = (col, value) => {
      sqlite.prepare(`UPDATE event_custom_questions SET ${col}=? WHERE id='q-check'`).run(value);
      assert.throws(check, `policy ${col} drift must abort before INSERT`);
      sqlite.prepare(`UPDATE event_custom_questions SET ${col}=? WHERE id='q-check'`).run(col === "is_active" ? 1 : q.source[col]);
      assert.doesNotThrow(check, `original policy ${col} must pass`);
    };
    set("required", 1);
    set("options_json", '["different"]');
    set("max_length", 10);
    set("type", "textarea");
    set("visibility", "private");
    set("updated_at", args.now + 1);
    set("is_active", 0);
    set("question_key", "renamed");
    set("event_id", "ev-b");
    insert(sqlite, "event_custom_questions", {
      id: "q-new", event_id: "ev-a", question_key: "q-new",
      label: "New Required", required: 1, type: "text", is_active: 1,
    });
    assert.throws(check, "new required question must abort old submission");
    sqlite.prepare("DELETE FROM event_custom_questions WHERE id='q-new'").run();
    assert.doesNotThrow(check, "restoring original set passes");
    sqlite.prepare("DELETE FROM event_custom_questions WHERE id='q-check'").run();
    assert.throws(check, "deleted question must fail");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM video_custom_answers").get().n, 0);
    assert.equal(recorded.execution, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0651 custom-answer plan: full 18-question policy snapshot retains label, order and overflow sentinel", () => {
  const sqlite = createSqlite();
  const { db, recorded } = fixture();
  try {
    insert(sqlite, "events", { id: "ev-a", title: "Event A" });
    insert(sqlite, "events", { id: "ev-b", title: "Event B" });
    const qs = sorted(...Array.from({ length: 18 }, (_, i) =>
      question("q-" + String(i).padStart(2, "0"), { sort_order: Math.floor(i / 3) })));
    // Physical insertion order differs from the stable SQL order.
    for (const q of [...qs].reverse()) {
      insert(sqlite, "event_custom_questions", { ...q.source, is_active: 1 });
    }
    const plan = buildFreeVideoCustomAnswerInsertPlan(db, {
      ...args, questions: qs, drafts: [],
    });
    assert.deepEqual(plan.expectedChanges, [null]);
    assert.equal(plan.statements.length, 1);
    assert.equal(plan.audits.length, 0);
    assert.equal(recorded.run.length, 1);
    assert.equal(recorded.inserted, null);
    const query = new SQLiteSyncDialect().sqlToQuery(recorded.run[0]);
    const check = () => sqlite.prepare(query.sql).get(...query.params);
    assert.doesNotThrow(check);
    for (const q of qs) {
      for (const [column, value] of [["label", "Changed label"], ["sort_order", -1]]) {
        sqlite.prepare("UPDATE event_custom_questions SET " + column + "=? WHERE id=?").run(value, q.id);
        assert.throws(check, /malformed JSON/, q.id + "/" + column);
        sqlite.prepare("UPDATE event_custom_questions SET " + column + "=? WHERE id=?").run(q.source[column], q.id);
        assert.doesNotThrow(check);
      }
    }
    for (const [event_id, question_key, is_active, accepted] of [
      ["ev-a", "stage_permission_19", 1, true],
      ["ev-b", "ordinary", 1, true],
      ["ev-a", "inactive", 0, true],
      ["ev-a", "ordinary", 1, false],
    ]) {
      insert(sqlite, "event_custom_questions", {
        id: "extra", event_id, question_key, is_active,
        label: "Extra", type: "text", sort_order: 999,
      });
      if (accepted) assert.doesNotThrow(check);
      else assert.throws(check, /malformed JSON/, "19th general question must invalidate snapshot");
      sqlite.prepare("DELETE FROM event_custom_questions WHERE id='extra'").run();
      assert.doesNotThrow(check);
    }
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM video_custom_answers").get().n, 0);
    assert.equal(recorded.execution, 0);
  } finally {
    sqlite.close();
  }
});
