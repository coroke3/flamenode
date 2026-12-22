import test from "node:test";
import assert from "node:assert/strict";
import {
  parseSubmissionQuestionOptionsJson,
  validateSubmissionCustomAnswers,
} from "../src/video/customAnswers.ts";
import {
  parseUnslottedEventIdFromForm,
  UnslottedEventSyncError,
} from "../src/video/unslottedEventSelection.ts";
import { parseMemberChapterTime } from "../src/video/memberInputs.ts";
import { normalizeHttpUrl } from "../src/video/normalizeHttpUrl.ts";
import { validateSocialLinksJson } from "../src/video/socialLinks.ts";

const HTTPS_PREFIX = ["https", "://"].join("");

test("customAnswers sanitizes invalid max_length, non-array options, sparse questions, and trailing space", () => {
  const withSurrogate = `${"a".repeat(198)} \u{1F600}`;
  assert.deepEqual(
    parseSubmissionQuestionOptionsJson(JSON.stringify([withSurrogate, "a".repeat(198)])),
    ["a".repeat(198)],
  );
  const form = new FormData();
  form.set("custom_answer:e1:q1", "a".repeat(201));
  const res = validateSubmissionCustomAnswers(form, [{
    id: "1", event_id: "e1", question_key: "q1", label: "メモ",
    type: "text", required: false, is_active: true, options: [], max_length: Number.NaN,
  }]);
  assert.equal(res.ok, false);

  const form2 = new FormData();
  form2.set("custom_answer:e1:q2", "alpha");
  const res2 = validateSubmissionCustomAnswers(form2, [{
    id: "2", event_id: "e1", question_key: "q2", label: "区分",
    type: "select", required: false, is_active: true, options: '["alpha"]', max_length: null,
  }]);
  assert.equal(res2.ok, false);
});

test("parseMemberChapterTime guards non-strings", () => {
  assert.equal(parseMemberChapterTime(null), null);
  assert.equal(parseMemberChapterTime(123), null);
});

test("normalizeHttpUrl and socialLinks guard ReDoS, mailto length/CRLF injection, and invalid maxLength", () => {
  assert.equal(normalizeHttpUrl(`${HTTPS_PREFIX}example.com/`, { maxLength: Infinity }), null);
  assert.equal(normalizeHttpUrl(`${HTTPS_PREFIX}exa\nmple.com/`), null);

  const payload = JSON.stringify([{ type: "Email", url: `a@${".".repeat(40_000)} ` }]);
  const t0 = performance.now();
  const res = validateSocialLinksJson(payload);
  assert.equal(res.ok, false);
  assert.ok(performance.now() - t0 < 100);

  const tooLongEmail = JSON.stringify([{ type: "Email", url: `${"a".repeat(490)}@example.com` }]);
  assert.equal(validateSocialLinksJson(tooLongEmail).ok, false);

  const crlfEmail = JSON.stringify([{ type: "Email", url: "a@example.com%0d%0aBcc:evil" }]);
  assert.equal(validateSocialLinksJson(crlfEmail).ok, false);
});
