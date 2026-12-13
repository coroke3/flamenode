import { Hono } from "hono";
import type { EditFormOptionsResponse, SlottedEventOption } from "@flamenode/contracts";
import type { AppEnv } from "../../../env.ts";
import { approvedXIdsOf, loadPersonalContext } from "../context.ts";
import { channelCandidatesOf, iconCandidatesOf, softwareSuggestionsOf } from "../entry/formData.ts";
import {
  groupCustomQuestions,
  stageSettingsJsonByEvent,
  STAGE_PERMISSION_KEY_SQL,
  STAGE_PERMISSION_QUESTION_KEY,
  STAGE_PERMISSION_KEY_PREFIX,
  type CustomQuestionRow,
  type StageQuestionRow,
} from "../entry/customQuestions.ts";
import {
  armOf,
  assertResponseBytes,
  ENTRY_PAGE_ROWS,
  jsonBytes,
  MAX_RESPONSE_BYTES,
  nestedRows,
  nextOffsetOf,
  parseOffset,
  takeWithinBytes,
  type ArmRows,
} from "../entry/rows.ts";
import { candidateArms, customQuestionArm, MAX_STAGE_QUESTIONS_PER_EVENT, softwareArms, stageQuestionArm } from "../entry/sql.ts";
import { buildAccessContext, decideEditPage, editReadScopeOf, normalizePrivilegeMode, pageEventIds } from "./access.ts";
import { approvedIdsJson, editDataOf, editStatementSql, parseDataRows, type VideoAccessRow } from "./data.ts";

// CURRENT: app/(auth)/dashboard/edit/[id]/page.tsx (the part that feeds VideoForm besides the video's own values):
// acceptingEntriesWhere events + attached events with their stage settings and active custom questions, the video's custom
// answers (the D1_VIDEO_ANSWER_ID_CHUNK_SIZE chunks become one JOIN arm), readStagePermissionCustomAnswers,
// getUsedSoftwareSuggestions, getXIconCandidates, getYoutubeChannelCandidates. GET only: nothing is written.
// D1 (S2, 3 statements incl. the session lookup): context = 1, then ONE data statement = the access arms of
// GET /api/personal/edit/:id (the gate) + the form arms below. Binds: ?1 video id, ?2 approved X IDs (JSON), ?3 now, ?4 offset.

/** CURRENT readStagePermissionCustomAnswers: more than MAX_STAGE_PERMISSION_QUESTIONS (4) questions or answers throws (-> 503). */
const MAX_STAGE_ANSWER_ROWS = 4;
/** Custom answer rows of the video (CURRENT: one row per question, unbounded). One extra row detects a cut. */
export const MAX_FORM_CUSTOM_ANSWERS = 100;
/** Attached events listed with the options (CURRENT: unbounded). One extra sentinel row detects overflow. */
const MAX_FORM_ATTACHED_EVENTS = 100;
// BINARY index order: the underscore ending the canonical prefix is immediately before 0x60.
const STAGE_PERMISSION_PREFIX_END = STAGE_PERMISSION_QUESTION_KEY + "\x60";
/**
 * Every arm is bounded: access arms 204 (video 1, vevent 100, staff 100, mine 1, pol 2) + accepting 100 + attached 100
 * + questions 200 + stage settings 200 + answers 101 + stage question / answer rows 10 + software 160 + icon 49 + channel 49 + two overflow receipts.
 */
const MAX_FORM_ROWS = 1202;

interface OptionRow {
  id: string;
  /** accepting rows only: 1 when the event is also attached to the video */
  is_att?: number;
  title: string;
  parts_json: string | null;
  youtube_description_template: string | null;
  required_video_fields_json: string | null;
}
interface AnswerRow {
  event_id: string;
  question_key: string;
  answer_text: string | null;
  answer_json: string | null;
}
interface StageQuestion {
  id: string;
  event_id: string;
  question_key: string;
  label: string;
  sort_order: number;
  is_active: number;
}

const OPTION_COLUMNS =
  "events.id AS id, events.title AS title, events.parts_json AS parts_json, events.youtube_description_template AS youtube_description_template, events.required_video_fields_json AS required_video_fields_json";
const optionObject = (alias: string) =>
  `json_object('id', ${alias}.id, 'title', ${alias}.title, 'parts_json', ${alias}.parts_json, 'youtube_description_template', ${alias}.youtube_description_template, 'required_video_fields_json', ${alias}.required_video_fields_json)`;

/**
 * The form-only part of the data statement (see editStatementSql("form")).
 * acc = acceptingEntriesWhere(now) AND allow_user_video_event_links = 1 (CURRENT has no ORDER BY; id makes the page deterministic).
 * att_probe = up to 101 attached event IDs on every page, whatever their status; att returns the first 100 DTOs on page zero only.
 * stq = CURRENT readStagePermissionCustomAnswers' stage questions of the attached events (limit 4 + 1 to detect the throw).
 */
function formExtra() {
  const questions = customQuestionArm("opt");
  const stage = stageQuestionArm("opt");
  return {
    ctes: `ax AS (SELECT NULLIF(creator_x_user_id, '') AS id FROM v),
      acc AS (
        SELECT ${OPTION_COLUMNS}, events.id IN (SELECT event_id FROM ev) AS is_att FROM events
        WHERE EXISTS (SELECT 1 FROM v)
          AND events.visibility_status = 'public'
          AND (events.entry_start_time IS NOT NULL OR events.entry_end_time IS NOT NULL)
          AND (events.entry_start_time IS NULL OR events.entry_start_time <= ?3)
          AND (events.entry_end_time IS NULL OR events.entry_end_time > ?3)
          AND (events.start_time IS NULL OR events.end_time IS NULL OR events.end_time > ?3)
          AND events.allow_user_video_event_links = 1
        ORDER BY events.id
        LIMIT ${ENTRY_PAGE_ROWS} OFFSET ?4),
      att_probe AS (
        SELECT events.id FROM events
        WHERE events.id IN (SELECT event_id FROM ev)
        ORDER BY events.id
        LIMIT ${MAX_FORM_ATTACHED_EVENTS + 1}),
      att AS (
        SELECT ${OPTION_COLUMNS} FROM events
        WHERE ?4 = 0 AND events.id IN (
          SELECT id FROM att_probe ORDER BY id LIMIT ${MAX_FORM_ATTACHED_EVENTS})
        ORDER BY events.id),
      opt AS (SELECT id FROM acc UNION SELECT id FROM att),
      stq AS (
        SELECT id, event_id, question_key, label, sort_order, is_active FROM event_custom_questions
        WHERE event_id IN (SELECT event_id FROM ev) AND ${STAGE_PERMISSION_KEY_SQL}
        ORDER BY event_id, sort_order, id
        LIMIT ${MAX_STAGE_ANSWER_ROWS + 1})`,
    arms: [
      `SELECT 'acc' AS k, json_patch(${optionObject("acc")}, json_object('is_att', acc.is_att)) AS j FROM acc`,
      `SELECT 'att' AS k, ${optionObject("att")} AS j FROM att`,
      `SELECT 'att_overflow' AS k, json_object('truncated', EXISTS (SELECT 1 FROM att_probe LIMIT 1 OFFSET ${MAX_FORM_ATTACHED_EVENTS})) AS j`,
      questions.sql,
      stage.sql,
      // The shared stage arm intentionally returns at most 100 rows per event. Probe only the existence
      // of the next row in the same option set and statement; never silently expose a partial settings list.
      // Use disjoint exact-key and prefix-range scans on the existing (event_id, question_key) BINARY index.
      // A residual substr() filter on the whole event would scan arbitrarily many unrelated questions.
      `SELECT 'stage_overflow' AS k, json_object('truncated', EXISTS (
         SELECT 1 FROM opt e WHERE EXISTS (
           SELECT 1 FROM event_custom_questions
           WHERE event_id = e.id AND question_key = '${STAGE_PERMISSION_QUESTION_KEY}'
           UNION ALL
           SELECT 1 FROM event_custom_questions
           WHERE event_id = e.id AND question_key >= '${STAGE_PERMISSION_KEY_PREFIX}'
             AND question_key < '${STAGE_PERMISSION_PREFIX_END}'
           LIMIT 1 OFFSET ${MAX_STAGE_QUESTIONS_PER_EVENT}))) AS j`,
      // initialCustomAnswers: the video's answers to the active general questions of the option events
      `SELECT 'ans' AS k, json_object('event_id', q.event_id, 'question_key', q.question_key, 'answer_text', q.answer_text, 'answer_json', q.answer_json) AS j FROM (
         SELECT a.event_id AS event_id, c.question_key AS question_key, a.answer_text AS answer_text, a.answer_json AS answer_json
         FROM video_custom_answers a INNER JOIN event_custom_questions c ON c.id = a.question_id
         WHERE a.video_id = ?1 AND c.event_id IN (SELECT id FROM opt) AND c.is_active = 1 AND NOT ${STAGE_PERMISSION_KEY_SQL}
         ORDER BY a.event_id, c.sort_order, c.id
         LIMIT ${MAX_FORM_CUSTOM_ANSWERS + 1}) q`,
      `SELECT 'stq' AS k, json_object('id', q.id, 'event_id', q.event_id, 'question_key', q.question_key, 'label', q.label, 'sort_order', q.sort_order, 'is_active', q.is_active) AS j FROM stq q`,
      `SELECT 'stans' AS k, json_object('question_id', q.question_id, 'answer_text', q.answer_text) AS j FROM (
         SELECT a.question_id AS question_id, a.answer_text AS answer_text FROM video_custom_answers a
         WHERE a.video_id = ?1 AND a.event_id IN (SELECT event_id FROM stq) AND a.question_id IN (SELECT id FROM stq)
         ORDER BY a.event_id, a.question_id
         LIMIT ${MAX_STAGE_ANSWER_ROWS + 1}) q`,
      softwareArms("EXISTS (SELECT 1 FROM v)"),
      candidateArms(),
    ],
  };
}

const cleanId = (value: string): string => value.trim().replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
const cleanText = (value: string, fallback: string): string => (value.trim() ? value.trim() : fallback);
/** CURRENT DEFAULT_STAGE_PERMISSION_FIELD.label (src/lib/video/formSettings.ts). */
const DEFAULT_STAGE_LABEL = "ステージ・素材・権利まわりの使用許可";

/** CURRENT readStagePermissionCustomAnswers over the rows the statement read (null = no event / no question / no value). */
function stagePermissionInitialOf(video: VideoAccessRow, videoEventIds: readonly string[], arms: ArmRows): string | null {
  const eventIds = pageEventIds(video, videoEventIds);
  if (eventIds.length === 0) return null;
  const questions = armOf<StageQuestion>(arms, "stq");
  if (questions.length > MAX_STAGE_ANSWER_ROWS) throw new Error("video_stage_answer_read_limit_exceeded");
  if (questions.length === 0) return null;
  const answers = armOf<{ question_id: string; answer_text: string | null }>(arms, "stans");
  if (answers.length > MAX_STAGE_ANSWER_ROWS) throw new Error("video_stage_answer_read_limit_exceeded");
  const answerByQuestionId = new Map(answers.map((answer) => [answer.question_id, answer.answer_text ?? ""] as const));
  const cleaned = questions
    .filter((question) => question.is_active === 1)
    .sort((a, b) =>
      a.event_id === b.event_id ? a.sort_order - b.sort_order : eventIds.indexOf(a.event_id) - eventIds.indexOf(b.event_id),
    )
    .map((question) => ({
      id: cleanId(question.question_key),
      label: cleanText(question.label, DEFAULT_STAGE_LABEL),
      value: answerByQuestionId.get(question.id)?.trim() ?? "",
    }))
    .filter((answer) => answer.id && answer.value);
  return cleaned.length === 0 ? null : JSON.stringify({ version: 1, answers: cleaned });
}

/** CURRENT initialCustomAnswers (keys `<event_id>:<question_key>`; an invalid answer JSON falls back to the text). */
function customAnswersOf(rows: readonly AnswerRow[]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const row of rows) {
    const key = `${row.event_id}:${row.question_key}`;
    if (row.answer_json?.trim()) {
      try {
        const parsed = JSON.parse(row.answer_json) as unknown;
        if (Array.isArray(parsed)) {
          out[key] = parsed
            .filter((value): value is string => typeof value === "string")
            .map((value) => value.trim())
            .filter(Boolean);
          continue;
        }
      } catch {
        // CURRENT: an invalid answer JSON is treated as empty and the text answer is used.
      }
    }
    if (row.answer_text?.trim()) out[key] = row.answer_text.trim();
  }
  return out;
}

export const personalEditFormOptionsRoutes = new Hono<AppEnv>().get("/:id/form-options", async (c) => {
  const sessionUser = c.get("user");
  if (!sessionUser) return c.json({ error: "Unauthorized" }, 401);
  const db = c.env.DB;
  const id = c.req.param("id");
  const ctx = await loadPersonalContext(db, sessionUser, {});
  if (!ctx) return c.json({ error: "Unauthorized" }, 401);
  const user = ctx.user;
  const approvedXIds = approvedXIdsOf(ctx.linkedRows);
  const offset = parseOffset(c.req.query("offset"));
  const requestNow = Math.floor(Date.now() / 1000);
  const snapshotValues = c.req.queries("optionsSnapshotAt");
  const snapshotRaw = snapshotValues?.length === 1 ? snapshotValues[0] : undefined;
  const snapshotAt = offset === 0
    ? requestNow
    : snapshotRaw && /^(0|[1-9][0-9]*)$/.test(snapshotRaw)
      ? Number(snapshotRaw)
      : Number.NaN;
  if (!Number.isSafeInteger(snapshotAt) || snapshotAt < 0 || snapshotAt > requestNow) {
    c.header("Cache-Control", "private, no-store");
    return c.json({ error: "read_scope_changed" }, 409);
  }
  const now = snapshotAt;

  const { results } = await db
    .prepare(editStatementSql("form", formExtra()))
    .bind(id, approvedIdsJson(approvedXIds), now, offset)
    .all<{ k: string; j: string | null }>();
  const arms = parseDataRows(results, MAX_FORM_ROWS);
  const data = editDataOf(arms);
  const video = data.video as VideoAccessRow | null;
  if (!video) return c.json({ error: "not_found" }, 404);

  // The same gate as GET /api/personal/edit/:id: the page renders the form only for kind "edit".
  const requested = c.req.queries("privileged");
  const decision = decideEditPage({
    userRole: user.role,
    video,
    data,
    context: buildAccessContext({ userId: user.id, video, approvedXIds, data }),
    requestedMode: normalizePrivilegeMode(requested?.length === 1 ? requested[0] : undefined),
  });
  if (!decision.hasAnyEditCapability || decision.canShowPrivilegeSwitchOnly) {
    return c.json({ kind: "no_access" } satisfies EditFormOptionsResponse);
  }

  const eventIds = pageEventIds(video, data.videoEventIds);
  const readScope = await editReadScopeOf({
    userId: user.id,
    activeXId: user.active_x_user_id,
    video,
    access: decision.access,
    eventIds,
    generalFields: decision.generalFields,
    allowInitialYoutubeAttach: decision.allowInitialYoutubeAttach,
  });
  if (offset > 0) {
    const requestedScopes = c.req.queries("readScope");
    if (requestedScopes?.length !== 1 || requestedScopes[0] !== readScope) {
      c.header("Cache-Control", "private, no-store");
      return c.json({ error: "read_scope_changed" }, 409);
    }
  }

  const overflowRows = armOf<{ truncated: number }>(arms, "att_overflow");
  if (overflowRows.length !== 1 || (overflowRows[0].truncated !== 0 && overflowRows[0].truncated !== 1)) {
    throw new Error("form_attached_overflow_invalid");
  }
  const attachedOptionsTruncated = overflowRows[0].truncated === 1;

  const stageOverflow = armOf<{ truncated: number }>(arms, "stage_overflow");
  if (stageOverflow.length !== 1 || (stageOverflow[0]?.truncated !== 0 && stageOverflow[0]?.truncated !== 1)) {
    throw new Error("form_stage_overflow_invalid");
  }
  if (stageOverflow[0].truncated === 1) throw new Error("form_stage_options_read_limit_exceeded");

  const accepting = armOf<OptionRow>(arms, "acc");
  // ALL attached events come first on page 0 (so a byte cut never drops them), each exactly once. Accepting rows that are
  // attached are skipped on every page (they are on page 0 already), so no page repeats them and offset accounting has no gaps.
  const prepended = armOf<OptionRow>(arms, "att");
  const section = accepting.filter((option) => option.is_att !== 1);
  const raw = [...prepended, ...section];
  const checkIds = new Set([...prepended, ...accepting].map((option) => option.id));
  const stageSettings = stageSettingsJsonByEvent(nestedRows<StageQuestionRow>(arms, "stage"));
  const questionsByEvent = groupCustomQuestions(
    nestedRows<CustomQuestionRow>(arms, "cq"),
    Array.from(checkIds),
  );
  const allOptions: SlottedEventOption[] = raw.map((option) => ({
    id: option.id,
    title: option.title,
    parts_json: option.parts_json ?? null,
    youtube_description_template: option.youtube_description_template ?? null,
    required_video_fields_json: option.required_video_fields_json ?? null,
    video_form_settings_json: stageSettings.get(option.id) ?? null,
    custom_questions: questionsByEvent.get(option.id) ?? [],
  }));

  const answerRows = armOf<AnswerRow>(arms, "ans");
  const hasCreatorX = Boolean(video.creator_x_user_id);
  const rest = {
    kind: "ready" as const,
    readScope,
    optionsSnapshotAt: now,
    attachedOptionsTruncated,
    customAnswers: customAnswersOf(answerRows.slice(0, MAX_FORM_CUSTOM_ANSWERS)),
    customAnswersTruncated: answerRows.length > MAX_FORM_CUSTOM_ANSWERS,
    stagePermissionAnswers: stagePermissionInitialOf(video, data.videoEventIds, arms),
    softwareSuggestions: softwareSuggestionsOf(arms),
    iconCandidates: hasCreatorX ? iconCandidatesOf(arms) : [],
    channelCandidates: hasCreatorX ? channelCandidatesOf(arms) : [],
  };
  // Options are cut by bytes so the whole response stays <= 64 KiB; nextOffset continues from the cut (counted in accepting rows).
  const fit = takeWithinBytes(
    allOptions,
    MAX_RESPONSE_BYTES - jsonBytes({ ...rest, eventOptions: [], truncated: true, nextOffset: 1000 }),
  );
  const truncated = accepting.length >= ENTRY_PAGE_ROWS || fit.cut;
  const keptSection = Math.max(0, fit.items.length - prepended.length);
  // Fail closed when a cut makes no progress (the attached events alone fill the budget): nextOffset would equal
  // offset and the SPA would refetch the same page forever.
  if (fit.cut && keptSection === 0) throw new Error("form_options_no_progress");
  // Accepting rows consumed = rows up to the last shown one (skipped attached rows before it included); all of them when not cut.
  const keptAccepting = fit.cut ? accepting.findIndex((option) => option.id === section[keptSection - 1]!.id) + 1 : accepting.length;
  const body: EditFormOptionsResponse = {
    ...rest,
    eventOptions: fit.items,
    truncated,
    nextOffset: truncated ? nextOffsetOf(offset + keptAccepting) : null,
  };
  assertResponseBytes(body);
  return c.json(body);
});
