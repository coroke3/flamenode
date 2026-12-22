import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSubmissionQuestionOptionsJson,
  parseSubmissionQuestionType,
  validateSubmissionCustomAnswers,
} from "../src/video/customAnswers.ts";

const q = (key, extra = {}) => ({
  id: "q-" + key, event_id: "event-a", question_key: key,
  label: key, type: "text", required: false, options: [], max_length: null,
  is_active: true, ...extra,
});
const input = (entries = []) => {
  const form = new FormData();
  for (const [key, value] of entries) form.append("custom_answer:event-a:" + key, value);
  return form;
};

test("MIG-0651 pure custom answers: required, text max and blank behavior match CURRENT", () => {
  assert.deepEqual(validateSubmissionCustomAnswers(input(), [q("name", { required: true })]), {
    ok: false, message: "nameを入力してください。",
  });
  assert.deepEqual(validateSubmissionCustomAnswers(input([["name", "  hi  "]]), [q("name")]), {
    ok: true, drafts: [{
      event_id: "event-a", question_id: "q-name", question_key: "name",
      answer_text: "hi", answer_json: null,
    }],
  });
  assert.deepEqual(validateSubmissionCustomAnswers(input([["name", "abc"]]), [
    q("name", { max_length: 2 }),
  ]), { ok: false, message: "nameは2文字以内で入力してください。" });
  assert.deepEqual(validateSubmissionCustomAnswers(input([["name", "  "]]), [
    q("name", { is_active: false, required: true }),
  ]), { ok: true, drafts: [] });
});

test("MIG-0651 pure custom answers: select/radio restrictions and checkbox order and dedup", () => {
  const opts = ["A", "B"];
  for (const type of ["select", "radio"]) {
    assert.equal(validateSubmissionCustomAnswers(input([["name", "Z"]]), [
      q("name", { type, options: opts }),
    ]).message, "nameは選択肢から選んでください。");
    const good = validateSubmissionCustomAnswers(input([["name", "A"], ["name", "B"]]), [
      q("name", { type, options: opts }),
    ]);
    assert.equal(good.ok, true);
    assert.equal(good.drafts[0].answer_text, "A");
  }
  const answer = validateSubmissionCustomAnswers(input([
    ["name", " B "], ["name", "A"], ["name", " B "],
  ]), [q("name", { type: "checkbox", options: opts })]);
  assert.deepEqual(answer, { ok: true, drafts: [{
    event_id: "event-a", question_id: "q-name", question_key: "name",
    answer_text: null, answer_json: '["B","A"]',
  }] });
  assert.equal(validateSubmissionCustomAnswers(input([["name", "Z"]]), [
    q("name", { type: "checkbox", options: opts }),
  ]).ok, false);
});

test("MIG-0651 pure custom answers: 4-draft atomic limit is fail-closed", () => {
  const qs = Array.from({ length: 5 }, (_, i) => q("a" + i));
  const form = input(qs.map((x) => [x.question_key, "ok"]));
  assert.deepEqual(validateSubmissionCustomAnswers(form, qs), {
    ok: false, message: "カスタム質問の回答は最大4件まで保存できます。",
  });
  assert.equal(validateSubmissionCustomAnswers(form, qs.slice(0, 4)).drafts.length, 4);
  // CURRENT checks all question errors first; count overflow cannot conceal
  // a later invalid dropdown answer.
  const invalidLate = input([
    ...qs.map((x) => [x.question_key, "ok"]),
    ["later", "wrong"],
  ]);
  assert.deepEqual(validateSubmissionCustomAnswers(invalidLate, [
    ...qs, q("later", { type: "select", options: ["allowed"] }),
  ]), { ok: false, message: "laterは選択肢から選んでください。" });
});

test("MIG-0651 pure custom answers: options JSON matches CURRENT clipping, dedup and fallback", () => {
  assert.deepEqual(parseSubmissionQuestionOptionsJson('[" A ","A", 7, "B"]'), ["A", "B"]);
  assert.deepEqual(parseSubmissionQuestionOptionsJson("{bad"), []);
  assert.deepEqual(parseSubmissionQuestionOptionsJson('{"a":1}'), []);
  assert.equal(parseSubmissionQuestionOptionsJson(JSON.stringify(
    Array.from({ length: 55 }, (_, i) => "v" + i),
  )).length, 50);
  assert.equal(parseSubmissionQuestionOptionsJson(JSON.stringify(["x".repeat(201)]))[0].length, 200);

  // Deduplication and the cap apply to normalized options, not raw rows.
  // CURRENT trims the dangling high surrogate at the UTF-16 clipping edge.
  const clipped = "x".repeat(199);
  const complete = "y".repeat(198) + "\u{1F680}";
  const middle = Array.from({ length: 48 }, (_, i) => "option-" + i);
  const raw = JSON.stringify([
    null, " ", clipped + "\u{1F680}", clipped + "\u{1F600}", clipped,
    "\uD800", " \uFEFF" + complete + " ", ...middle, "overflow",
  ]);
  assert.deepEqual(parseSubmissionQuestionOptionsJson(raw),
    [clipped, complete, ...middle]);
  assert.deepEqual(parseSubmissionQuestionOptionsJson(JSON.stringify([
    "e\u0301", "\u00E9", "\u3000e\u0301\u3000", "e\u0301",
  ])), ["e\u0301", "\u00E9"]);
  assert.deepEqual(parseSubmissionQuestionOptionsJson(JSON.stringify([
    "z".repeat(200) + "a", "z".repeat(200) + "b", "z".repeat(200),
  ])), ["z".repeat(200)]);
  assert.equal(parseSubmissionQuestionType("invalid"), "textarea");
  assert.equal(parseSubmissionQuestionType("checkbox"), "checkbox");
});


test("MIG-0651 pure custom answers: scalar tails and checkbox streaming retain CURRENT precedence", () => {
  const ignoredFile = new Blob(["ignored file"], { type: "text/plain" });
  for (const type of ["text", "textarea", "select", "radio"]) {
    const form = input([["name", ignoredFile], ["name", "\uFEFF\u00A0"], ["name", " A "]]);
    for (let i = 0; i < 512; i++) form.append("custom_answer:event-a:name", "invalid-" + i);
    const actual = validateSubmissionCustomAnswers(form, [q("name", { type, options: ["A"] })]);
    assert.equal(actual.ok, true);
    assert.equal(actual.drafts[0].answer_text, "A");
    assert.equal(actual.drafts[0].answer_json, null);
  }
  const checkbox = input([["name", ignoredFile], ["name", " "], ["name", " B "]]);
  for (let i = 0; i < 512; i++) checkbox.append("custom_answer:event-a:name", "B");
  checkbox.append("custom_answer:event-a:name", "A");
  checkbox.append("custom_answer:event-a:name", "\uFEFFA ");
  const questions = [q("name", { type: "checkbox", required: true, options: ["A", "B"] })];
  assert.equal(validateSubmissionCustomAnswers(checkbox, questions).drafts[0].answer_json, '["B","A"]');
  checkbox.append("custom_answer:event-a:name", "not-an-option");
  assert.deepEqual(validateSubmissionCustomAnswers(checkbox, questions),
    { ok: false, message: "nameは選択肢から選んでください。" });
  assert.deepEqual(validateSubmissionCustomAnswers(input([["name", ignoredFile], ["name", "\u00A0"]]), questions),
    { ok: false, message: "nameを入力してください。" });
  const qs = Array.from({ length: 5 }, (_, i) => q("a" + i));
  const late = input([...qs.map(x => [x.question_key, "ok"]), ["name", "A"], ["name", "wrong"]]);
  assert.deepEqual(validateSubmissionCustomAnswers(late, [...qs, ...questions]),
    { ok: false, message: "nameは選択肢から選んでください。" });
  assert.deepEqual(validateSubmissionCustomAnswers(late, [...qs, q("name", { type: "select", options: ["A"] })]),
    { ok: false, message: "カスタム質問の回答は最大4件まで保存できます。" });
});

test("MIG-0651 custom answers: overflow retains late validation and never returns partial drafts", () => {
  for (const prefixCount of [0, 3, 4, 5, 20, 100]) {
    const prefix = Array.from({ length: prefixCount }, (_, i) => q("a" + i));
    const entries = prefix.map(x => [x.question_key, "ok"]);
    for (const type of ["text", "textarea", "select", "radio", "checkbox"]) {
      const tail = q("tail", { type, required: true, options: ["A", "B"], max_length: 1 });
      const invalidValue = type === "text" || type === "textarea" ? "too long" : "invalid";
      for (const [suffix, error] of [
        [[], "tailを入力してください。"],
        [[["tail", " "], ["tail", new Blob(["ignored"])]], "tailを入力してください。"],
        [[["tail", invalidValue]], type === "text" || type === "textarea"
          ? "tailは1文字以内で入力してください。" : "tailは選択肢から選んでください。"],
      ]) {
        assert.deepEqual(validateSubmissionCustomAnswers(input([...entries, ...suffix]), [...prefix, tail]),
          { ok: false, message: error });
      }
      const valid = input([...entries, ["tail", " B "], ["tail", "A"], ["tail", "B"]]);
      const actual = validateSubmissionCustomAnswers(valid, [...prefix, tail]);
      if (prefixCount >= 4) {
        assert.deepEqual(actual, { ok: false, message: "カスタム質問の回答は最大4件まで保存できます。" });
      } else {
        assert.equal(actual.ok, true);
        assert.equal(actual.drafts.length, prefixCount + 1);
        assert.deepEqual(actual.drafts.at(-1), {
          event_id: "event-a", question_id: "q-tail", question_key: "tail",
          answer_text: type === "checkbox" ? null : "B",
          answer_json: type === "checkbox" ? '["B","A"]' : null,
        });
      }
      if (type === "checkbox") {
        valid.append("custom_answer:event-a:tail", "invalid");
        assert.deepEqual(validateSubmissionCustomAnswers(valid, [...prefix, tail]),
          { ok: false, message: "tailは選択肢から選んでください。" });
      }
      const ignored = validateSubmissionCustomAnswers(input(entries), [...prefix, { ...tail, is_active: false }]);
      if (prefixCount <= 4) assert.equal(ignored.drafts.length, prefixCount);
      else assert.deepEqual(ignored, { ok: false, message: "カスタム質問の回答は最大4件まで保存できます。" });
    }
  }
});

test("MIG-0651 custom answers: mixed draft order and first error survive overflow", () => {
  const questions = [
    q("checkbox", { type: "checkbox", options: ["A", "B"] }),
    q("text", { type: "textarea", max_length: 4 }),
    q("radio", { type: "radio", options: ["A", "B"] }),
    q("select", { type: "select", options: ["A", "B"] }),
    q("inactive", { is_active: false, required: true }),
    q("overflow"),
    q("first-error", { type: "checkbox", options: ["A"], required: true }),
    q("second-error", { required: true, max_length: 1 }),
  ];
  // FormData order differs from CURRENT's question order.
  const entries = [
    ["select", "B"], ["text", " hi "], ["checkbox", "B"],
    ["radio", "A"], ["checkbox", "A"], ["checkbox", " B "],
    ["overflow", "ok"], ["first-error", "wrong"], ["second-error", "too long"],
  ];
  const form = input(entries);
  const draft = (key, answer_text, answer_json = null) => ({
    event_id: "event-a", question_id: "q-" + key, question_key: key,
    answer_text, answer_json,
  });
  assert.deepEqual(validateSubmissionCustomAnswers(form, questions.slice(0, 5)), {
    ok: true, drafts: [
      draft("checkbox", null, '["B","A"]'), draft("text", "hi"),
      draft("radio", "A"), draft("select", "B"),
    ],
  });
  assert.deepEqual(validateSubmissionCustomAnswers(form, questions.slice(0, 6)), {
    ok: false, message: "カスタム質問の回答は最大4件まで保存できます。",
  });
  const firstError = { ok: false, message: "first-errorは選択肢から選んでください。" };
  const secondError = { ok: false, message: "second-errorは1文字以内で入力してください。" };
  assert.deepEqual(validateSubmissionCustomAnswers(form, questions), firstError);
  assert.deepEqual(validateSubmissionCustomAnswers(form, [
    ...questions.slice(0, 6), questions[7], questions[6],
  ]), secondError);
  const correctedFirst = input(entries.map(([key, value]) =>
    [key, key === "first-error" ? "A" : value]));
  assert.deepEqual(validateSubmissionCustomAnswers(correctedFirst, questions), secondError);
  const correctedBoth = input(entries.map(([key, value]) =>
    [key, key === "first-error" ? "A" : key === "second-error" ? "B" : value]));
  assert.deepEqual(validateSubmissionCustomAnswers(correctedBoth, questions), {
    ok: false, message: "カスタム質問の回答は最大4件まで保存できます。",
  });
});
