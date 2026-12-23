import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSubmissionQuestionOptionsJson,
  validateSubmissionCustomAnswers,
} from "../src/video/customAnswers.ts";
import {
  normalizeHttpUrl,
  safeDecodeURIComponent,
} from "../src/video/normalizeHttpUrl.ts";
import {
  parseSocialLinks,
  validateSocialLinksJson,
} from "../src/video/socialLinks.ts";

test("customAnswers guards non-string options JSON, sparse questions, and getter-backed fields", () => {
  assert.deepEqual(parseSubmissionQuestionOptionsJson(123), []);
  assert.deepEqual(parseSubmissionQuestionOptionsJson({}), []);

  let typeReads = 0;
  const q = {
    id: "q1",
    event_id: "e1",
    question_key: "k1",
    label: "選択肢",
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "select" : "text";
    },
    required: true,
    options: ["A", , "B"],
    max_length: null,
    is_active: true,
  };
  const fd = new FormData();
  fd.set("custom_answer:e1:k1", "A");
  const sparseQuestions = [ , q ];
  const res = validateSubmissionCustomAnswers(fd, sparseQuestions);
  assert.equal(res.ok, true);
  assert.equal(typeReads, 1);
  assert.equal(res.drafts.length, 1);
  assert.equal(res.drafts[0].answer_text, "A");
});

test("normalizeHttpUrl, safeDecodeURIComponent, and socialLinks guard non-string inputs", () => {
  assert.equal(normalizeHttpUrl(Symbol("u")), null);
  assert.equal(normalizeHttpUrl("https://example.com", null), "https://example.com/");
  assert.equal(safeDecodeURIComponent(null), null);
  assert.equal(safeDecodeURIComponent(123), null);
  assert.deepEqual(parseSocialLinks(123), []);
  assert.equal(validateSocialLinksJson(null).ok, false);
});
