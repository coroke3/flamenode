/**
 * MIG-0651 SA-086 candidate: pure CURRENT-compatible general custom-answer
 * validation. FormData may contain repeated checkbox values; scalar duplicate
 * policy is intentionally different from videoForm's single-value fields.
 * The D1 loader remains in server-core; this file has no I/O.
 */
import { MAX_ATOMIC_VIDEO_CUSTOM_ANSWERS } from "./atomicLimits.ts";

export type SubmissionCustomQuestionType =
  | "text" | "textarea" | "select" | "radio" | "checkbox";
export type SubmissionCustomQuestion = {
  id: string;
  event_id: string;
  question_key: string;
  label: string;
  type: SubmissionCustomQuestionType;
  required: boolean;
  options: string[];
  max_length: number | null;
  is_active: boolean;
};
export type SubmissionCustomAnswerDraft = {
  event_id: string;
  question_id: string;
  question_key: string;
  answer_text: string | null;
  answer_json: string | null;
};

const QUESTION_OPTIONS_MAX = 50;
const OPTION_MAX_LENGTH = 200;

/** Byte-for-byte match for CURRENT's parseOptionsJson normalization. */
export function parseSubmissionQuestionOptionsJson(raw: string | null | undefined): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const values: unknown = JSON.parse(raw);
    if (!Array.isArray(values)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of values) {
      if (typeof item !== "string") continue;
      const clipped = item.trim().slice(0, OPTION_MAX_LENGTH);
      const withoutHighSurrogate = /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
      const trimmed = withoutHighSurrogate.trimEnd();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length >= QUESTION_OPTIONS_MAX) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function parseSubmissionQuestionType(raw: string): SubmissionCustomQuestionType {
  return raw === "text" || raw === "textarea" || raw === "select" ||
    raw === "radio" || raw === "checkbox" ? raw : "textarea";
}

/**
 * Mirrors CURRENT validateAnswerInput/readCustomAnswersFromFormData for a
 * single eligible unslotted event, including required errors and option order.
 * This is only a preflight: answers must be reasserted in an atomic write plan.
 */
export function validateSubmissionCustomAnswers(
  formData: FormData,
  questions: readonly SubmissionCustomQuestion[],
):
  | { ok: true; drafts: SubmissionCustomAnswerDraft[] }
  | { ok: false; message: string } {
  if (!Array.isArray(questions)) return { ok: true, drafts: [] };
  const drafts: SubmissionCustomAnswerDraft[] = [];
  let overLimit = false;
  for (let i = 0; i < questions.length; i += 1) {
    if (!Object.hasOwn(questions, i)) continue;
    const question = questions[i];
    if (!question || typeof question !== "object" || !question.is_active) continue;
    const eventId = question.event_id;
    const questionId = question.id;
    const questionKey = question.question_key;
    const label = question.label;
    const questionType = question.type;
    const required = question.required;
    const maxLength = question.max_length;
    const rawOptions = question.options;
    const key = `custom_answer:${eventId}:${questionKey}`;
    const optionSet = new Set<string>();
    if (Array.isArray(rawOptions)) {
      for (let j = 0; j < rawOptions.length; j += 1) {
        if (!Object.hasOwn(rawOptions, j)) continue;
        const opt = rawOptions[j];
        if (typeof opt === "string") optionSet.add(opt);
      }
    }
    // CURRENT uses only the first nonblank string for scalar questions.
    // Avoid trimming/copying every ignored duplicate or trailing value.
    // Checkbox answers retain first-occurrence order and validate each
    // distinct selection before retaining it; invalid selections fail closed.
    const values: string[] = [];
    const seen = questionType === "checkbox" ? new Set<string>() : null;
    for (const entry of formData.getAll(key)) {
      if (typeof entry !== "string") continue;
      const value = entry.trim();
      if (!value) continue;
      if (seen === null) {
        values.push(value);
        break;
      }
      if (seen.has(value)) continue;
      if (!optionSet.has(value)) {
        return { ok: false, message: `${label}は選択肢から選んでください。` };
      }
      seen.add(value);
      values.push(value);
    }
    if (required && values.length === 0) {
      return { ok: false, message: `${label}を入力してください。` };
    }
    if (values.length === 0) continue;
    let answerText: string | null = null;
    let answerJson: string | null = null;
    if (questionType === "text" || questionType === "textarea") {
      const value = values[0]!;
      const defaultMaxLen = questionType === "text" ? 200 : 1000;
      const maxLen =
        typeof maxLength === "number" &&
        Number.isFinite(maxLength) &&
        maxLength > 0
          ? Math.floor(maxLength)
          : defaultMaxLen;
      if (value.length > maxLen) {
        return { ok: false, message: `${label}は${maxLen}文字以内で入力してください。` };
      }
      answerText = value;
    } else if (questionType === "select" || questionType === "radio") {
      if (!optionSet.has(values[0]!)) {
        return { ok: false, message: `${label}は選択肢から選んでください。` };
      }
      answerText = values[0]!;
    } else if (questionType === "checkbox") {
      // Validation above must still run after overflow; serialization of
      // a draft that cannot be returned is unnecessary.
      if (drafts.length < MAX_ATOMIC_VIDEO_CUSTOM_ANSWERS) {
        answerJson = JSON.stringify(values);
      }
    } else {
      continue;
    }
    if (drafts.length >= MAX_ATOMIC_VIDEO_CUSTOM_ANSWERS) {
      overLimit = true;
      continue;
    }
    drafts.push({
      event_id: eventId,
      question_id: questionId,
      question_key: questionKey,
      answer_text: answerText,
      answer_json: answerJson,
    });
  }
  // CURRENT validates every answer first, then applies the atomic write cap;
  // an invalid late answer must not be hidden by an earlier count violation.
  if (overLimit) {
    return {
      ok: false,
      message: `カスタム質問の回答は最大${MAX_ATOMIC_VIDEO_CUSTOM_ANSWERS}件まで保存できます。`,
    };
  }
  return { ok: true, drafts };
}
