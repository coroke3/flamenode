import type { CanonicalLegacyPlan } from "./normalize.ts";

export const MAX_LEGACY_IMPORT_SELECTED_ROWS = 250;
export const MAX_LEGACY_IMPORT_STEP_BYTES = 128 * 1024;
export const MAX_LEGACY_EVENT_STAFF_PER_EVENT = 64;
export const MAX_LEGACY_VIDEO_EVENTS_PER_VIDEO = 16;
export const MAX_LEGACY_VIDEO_MEMBERS_PER_VIDEO = 64;
export const MAX_LEGACY_VIDEO_CHAPTERS_PER_VIDEO = 128;
export const MAX_LEGACY_VIDEO_SOFTWARES_PER_VIDEO = 32;
const MAX_REPORTED_BUDGET_ERRORS = 100;

const UTF8_ENCODER = new TextEncoder();

function exceedsStepByteLimit(value: unknown): boolean {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return true;
  }
  // UTF-8 is between one and three bytes per UTF-16 code unit.
  // Only ambiguous lengths need the existing exact byte measurement.
  if (json === undefined || json.length * 3 <= MAX_LEGACY_IMPORT_STEP_BYTES) return false;
  if (json.length > MAX_LEGACY_IMPORT_STEP_BYTES) return true;
  return UTF8_ENCODER.encode(json).byteLength > MAX_LEGACY_IMPORT_STEP_BYTES;
}

function grouped<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (let i = 0; i < rows.length; i += 1) {
    if (!Object.hasOwn(rows, i)) continue;
    const row = rows[i]!;
    const id = key(row);
    const current = result.get(id);
    if (current) current.push(row);
    else result.set(id, [row]);
  }
  return result;
}

/** Cloudflareの1 apply requestで扱う関連行数・JSON量をpreview時にfail closedで固定する。 */
export function legacyImportCpuBudgetErrors(plan: CanonicalLegacyPlan): string[] {
  const errors: string[] = [];
  const staffByEvent = grouped(plan.eventStaff, (row) => row.event_id);
  const eventsByVideo = grouped(plan.videoEvents, (row) => row.video_id);
  const membersByVideo = grouped(plan.videoMembers, (row) => row.video_id);
  const chaptersByVideo = grouped(plan.videoChapters, (row) => row.video_id);
  const softwaresByVideo = grouped(plan.videoSoftwares, (row) => row.video_id);
  const answersByVideo = grouped(plan.videoCustomAnswers, (row) => row.video_id);
  // Retain the last row for duplicate IDs, without allocating a tuple array.
  const questionsById = new Map<string, (typeof plan.eventCustomQuestions)[number]>();
  for (let i = 0; i < plan.eventCustomQuestions.length; i += 1) {
    if (!Object.hasOwn(plan.eventCustomQuestions, i)) continue;
    const row = plan.eventCustomQuestions[i];
    if (row) questionsById.set(row.id, row);
  }

  // The public result is the first 100 messages in CURRENT order. Canonical
  // plans are normalized data records; once the prefix is full, later row
  // envelopes cannot affect it. Avoid serializing undisplayed error tails.
  for (let i = 0; i < plan.events.length; i += 1) {
    if (!Object.hasOwn(plan.events, i)) continue;
    const event = plan.events[i];
    if (!event) continue;
    const staff = staffByEvent.get(event.id) ?? [];
    if (staff.length > MAX_LEGACY_EVENT_STAFF_PER_EVENT) {
      errors.push(`イベント ${event.id} の運営メンバーは1回の取込で最大${MAX_LEGACY_EVENT_STAFF_PER_EVENT}件です。`);
      if (errors.length === MAX_REPORTED_BUDGET_ERRORS) return errors;
      continue;
    }
    if (exceedsStepByteLimit({ event, staff })) {
      errors.push(`イベント ${event.id} の1ステップデータが128KBを超えています。内容または対象範囲を分割してください。`);
      if (errors.length === MAX_REPORTED_BUDGET_ERRORS) return errors;
    }
  }

  for (let i = 0; i < plan.videos.length; i += 1) {
    if (!Object.hasOwn(plan.videos, i)) continue;
    const video = plan.videos[i];
    if (!video) continue;
    const relations = eventsByVideo.get(video.id) ?? [];
    const members = membersByVideo.get(video.id) ?? [];
    const chapters = chaptersByVideo.get(video.id) ?? [];
    const softwares = softwaresByVideo.get(video.id) ?? [];
    const answers = answersByVideo.get(video.id) ?? [];
    const limits: Array<[number, number, string]> = [
      [relations.length, MAX_LEGACY_VIDEO_EVENTS_PER_VIDEO, "所属イベント"],
      [members.length, MAX_LEGACY_VIDEO_MEMBERS_PER_VIDEO, "参加メンバー"],
      [chapters.length, MAX_LEGACY_VIDEO_CHAPTERS_PER_VIDEO, "チャプター"],
      [softwares.length, MAX_LEGACY_VIDEO_SOFTWARES_PER_VIDEO, "使用ソフト"],
    ];
    for (const [count, limit, label] of limits) {
      if (count > limit) {
        errors.push(`作品 ${video.id} の${label}は1回の取込で最大${limit}件です。`);
        if (errors.length === MAX_REPORTED_BUDGET_ERRORS) return errors;
      }
    }
    // Preserve one question per matching answer (including repeated IDs) and
    // the answer order. Avoid the intermediate array containing absent rows.
    const questions: (typeof plan.eventCustomQuestions)[number][] = [];
    for (const answer of answers) {
      const question = questionsById.get(answer.question_id);
      if (question !== undefined) questions.push(question);
    }
    if (exceedsStepByteLimit({ video, relations, members, chapters, softwares, answers, questions })) {
      errors.push(`作品 ${video.id} の1ステップデータが128KBを超えています。メンバー・チャプター等を整理してください。`);
      if (errors.length === MAX_REPORTED_BUDGET_ERRORS) return errors;
    }
  }

  return errors;
}
