import { and, eq, getTableColumns, inArray, sql, type SQL } from "drizzle-orm";
import { eventCustomQuestions, eventStaff, events, slots, users, videoEvents, videos, xUserAccountLinks, xUsers } from "@flamenode/db/schema";
import { MAX_ATOMIC_VIDEO_EVENTS } from "@flamenode/domain/video/atomicLimits";
import { resolveStaffPermissionKeys } from "@flamenode/domain/auth/permissions/resolver";
import { approvedXIdsWhere } from "../auth/approvedXPredicate.ts";
import { MAX_SLOTS_PER_VIDEO } from "@flamenode/domain/slots/limits";
import { assertCondition } from "../audit/mutate.ts";
import { expectedRowCondition } from "../audit/expectedRowCondition.ts";
import {
  unionRequiredVideoFields,
  firstMissingRequiredVideoField,
  missingRequiredVideoFieldMessage,
  parseEventPartsJson,
  type RequiredVideoFieldValues,
  UnslottedEventSyncError,
  type OptionalRequiredVideoField,
} from "@flamenode/domain/video";
import type { ServerCoreDb } from "../db.ts";
import { unslottedEventEligibilityWhere } from "./unslottedEventEligibility.ts";
import {
  decodeGeneralCustomQuestionPolicyForEvents,
  GENERAL_QUESTION_EVENT_CHUNK_SIZE,
  MAX_VIDEO_CUSTOM_QUESTIONS_READ,
  stagePermissionQuestionKeyCondition,
  type LoadedGeneralCustomQuestion,
} from "./freeVideoCustomQuestionRead.ts";
import { buildSlotParts } from "./slotGrouping.ts";

// Keep chunk buckets integer and unbound; D1/SQLite adapters may bind JS numbers as REAL.
const GENERAL_QUESTION_EVENT_CHUNK_SIZE_SQL = sql.raw(String(GENERAL_QUESTION_EVENT_CHUNK_SIZE));

/** MIG-0651 unmounted SA-086 general-question read candidate. */
export { loadGeneralCustomQuestionsForFreeVideo, decodeGeneralCustomQuestionPolicyProjection, type LoadedGeneralCustomQuestion } from "./freeVideoCustomQuestionRead.ts";

/** SA-086/088/089: reads the union of required fields across linked events. */
export async function loadUnionRequiredVideoFields(
  db: ServerCoreDb,
  eventIds: readonly string[],
): Promise<OptionalRequiredVideoField[]> {
  const ids = Array.from(new Set(eventIds.filter(Boolean)));
  if (ids.length === 0) return [];
  const rows = await db
    .select({ required_video_fields_json: events.required_video_fields_json })
    .from(events)
    .where(inArray(events.id, ids));
  return unionRequiredVideoFields(
    rows.map((row) => row.required_video_fields_json),
  );
}

/**
 * MIG-0651 SA-086 only: one event D1 SELECT supplies both eligibility and
 * required fields from the same row. Keeps the preflight error precedence
 * (ineligible event before missing fields and YouTube duplication), without
 * adding the older second events SELECT. The eventual atomic write must
 * still revalidate event eligibility and required-field policy.
 */
export async function loadEligibleUnslottedVideoRequiredFields(
  db: ServerCoreDb,
  eventId: string | null,
  nowSec: number,
  youtubeId: string,
  includeQuestionPolicy = false,
  includeEventTitle = false,
): Promise<{
  eventId: string | null;
  requiredFields: OptionalRequiredVideoField[];
  requiredFieldsSnapshot: string | null;
  youtubeDuplicate: boolean | null;
  questionPolicyJson?: string;
  eventTitle?: string | null;
}> {
  if (!eventId) return {
    eventId: null, requiredFields: [], requiredFieldsSnapshot: null, youtubeDuplicate: null,
    ...(includeQuestionPolicy ? { questionPolicyJson: "[]" } : {}),
    ...(includeEventTitle ? { eventTitle: null } : {}),
  };
  const receipt = await db.select({
      id: events.id,
      ...(includeEventTitle ? { title: events.title } : {}),
      required_video_fields_json: events.required_video_fields_json,
      // Use the exact CURRENT duplicate predicate as a correlated scalar
      // projection. One bounded D1 SELECT now checks the eligible event,
      // required-field snapshot AND non-voided YouTube duplication together.
      youtube_duplicate: sql<number>`EXISTS (
        SELECT 1 FROM ${videos}
        WHERE ${videos.youtube_video_id} = ${youtubeId}
          AND ${videos.visibility_status} <> ${"voided"}
      )`,
      // Full SA-086 only: include ordered general question policy in the
      // SAME event-row D1 SELECT; older standalone callers do not pay for it.
      question_policy_json: includeQuestionPolicy ? sql<string>`(
        SELECT json_group_array(json_array(
          id, event_id, question_key, label, type, required, options_json,
          max_length, sort_order, visibility, updated_at
        )) FROM (
          SELECT ${eventCustomQuestions.id} AS id,
                 ${eventCustomQuestions.event_id} AS event_id,
                 ${eventCustomQuestions.question_key} AS question_key,
                 ${eventCustomQuestions.label} AS label,
                 ${eventCustomQuestions.type} AS type,
                 ${eventCustomQuestions.required} AS required,
                 ${eventCustomQuestions.options_json} AS options_json,
                 ${eventCustomQuestions.max_length} AS max_length,
                 ${eventCustomQuestions.sort_order} AS sort_order,
                 ${eventCustomQuestions.visibility} AS visibility,
                 ${eventCustomQuestions.updated_at} AS updated_at
          FROM ${eventCustomQuestions}
          WHERE ${eventCustomQuestions.event_id} = ${eventId}
            AND ${eventCustomQuestions.is_active} = 1
            AND NOT (${stagePermissionQuestionKeyCondition()})
          ORDER BY ${eventCustomQuestions.sort_order} ASC, ${eventCustomQuestions.id} ASC
          LIMIT ${MAX_VIDEO_CUSTOM_QUESTIONS_READ + 1}
        )
      )` : sql<string | null>`NULL`,
    }).from(events).where(
      and(eq(events.id, eventId), unslottedEventEligibilityWhere(nowSec))!,
    ).limit(1);
  // Only a genuine empty SELECT is an eligibility denial. A malformed
  // projection must not substitute another event, suppress required fields
  // or turn an unknown duplicate check into "not duplicated".
  const invalid = "unslotted_event_receipt_invalid";
  const own = (value: unknown, key: string, error = invalid): unknown => {
    try {
      if (typeof value !== "object" || value === null) throw new Error(error);
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !Object.hasOwn(property, "value")) throw new Error(error);
      return property.value;
    } catch {
      throw new Error(error);
    }
  };
  if (!Array.isArray(receipt)) throw new Error(invalid);
  const count = own(receipt, "length");
  if (count === 0) throw new UnslottedEventSyncError("unslotted_event_not_allowed");
  if (count !== 1) throw new Error(invalid);
  const row = own(receipt, "0");
  if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error(invalid);
  const id = own(row, "id");
  const required = own(row, "required_video_fields_json");
  const duplicate = own(row, "youtube_duplicate");
  if (id !== eventId || (required !== null && typeof required !== "string") ||
      (duplicate !== 0 && duplicate !== 1)) {
    throw new Error(invalid);
  }
  // Preserve the previous diagnostic for unavailable requested questions.
  const questions = includeQuestionPolicy
    ? own(row, "question_policy_json", "video_custom_question_projection_unavailable")
    : null;
  if (includeQuestionPolicy && typeof questions !== "string") {
    throw new Error("video_custom_question_projection_unavailable");
  }
  const title = includeEventTitle ? own(row, "title") : null;
  if (title !== null && typeof title !== "string") throw new Error(invalid);
  return {
    eventId,
    requiredFields: unionRequiredVideoFields([required]),
    requiredFieldsSnapshot: required,
    youtubeDuplicate: duplicate === 1,
    ...(includeQuestionPolicy ? { questionPolicyJson: questions as string } : {}),
    ...(includeEventTitle ? { eventTitle: title } : {}),
  };
}


export type SlotSubmissionReceiptRow = typeof slots.$inferSelect;
export type SlotPartProjectionRow = Pick<SlotSubmissionReceiptRow, "id" | "start_time" | "sort_order">;
export type SlotSubmissionPartResolution = {
  kind: "bounded" | "fallback";
  rows: SlotPartProjectionRow[];
};
export type SlotSubmissionReceipt = {
  anchor: SlotSubmissionReceiptRow;
  group: { kind: "ready"; rows: SlotSubmissionReceiptRow[] } | { kind: "overflow" };
  /** Preflight snapshot only; callers must revalidate these rows/config in the same mutation batch before writing. */
  partResolution: SlotSubmissionPartResolution;
  /** SQLite-generated exact row-set snapshot; compared again before the write batch. */
  partSnapshotJson: string;
};

export const MAX_SLOT_PART_PROJECTION_ROWS = 512;

const SLOT_RECEIPT_COLUMNS = "id, event_id, reserved_by_user_id, x_user_id, reserved_x_id_snapshot, display_name, slot_label, start_time, sort_order, reservation_group_id, video_id, status, updated_at, version";
const SLOT_RECEIPT_NULL_COLUMNS = SLOT_RECEIPT_COLUMNS.split(",")
  .map((column) => "NULL AS " + column.trim())
  .join(", ");

type SlotSubmissionReceiptQueryRow = Partial<SlotSubmissionReceiptRow> & {
  receipt_kind: number;
  part_fallback_required: number;
  part_snapshot_json: string | null;
  part_slot_id: string | null;
  part_start_time: number | null;
  part_sort_order: number | null;
};

function slotReceiptRowFromQuery(row: SlotSubmissionReceiptQueryRow): SlotSubmissionReceiptRow {
  const {
    receipt_kind: _receiptKind,
    part_fallback_required: _partFallbackRequired,
    part_slot_id: _partSlotId,
    part_start_time: _partStartTime,
    part_sort_order: _partSortOrder,
    part_snapshot_json: _partSnapshotJson,
    ...slot
  } = row;
  return slot as SlotSubmissionReceiptRow;
}

/** SA-088 U03a candidate: one statement provides the initial anchor, reservation
 * group, and part-resolution rows from the same database snapshot (#896 A).
 * Timed anchors use only the finite numeric prefix through the anchor, capped
 * at 512 rows (+1 overflow sentinel). Untimed anchors, unsafe numeric values
 * in the prefix, and over-limit/tie-crossing prefixes explicitly fall back to
 * all event slots. The fallback preserves CURRENT semantics; it is not a new
 * product limit. No policy decision is made here and /slot remains unmounted.
 *
 * The bounded projection is a transfer bound, not a Workerd CPU acceptance
 * claim. Part rows are not yet covered by the reservation-group CAS below.
 */
export async function readSlotSubmissionReceipt(
  db: Pick<ServerCoreDb, "all">,
  slotId: string,
): Promise<SlotSubmissionReceipt | null> {
  const results = await db.all<SlotSubmissionReceiptQueryRow>(sql`WITH anchor AS (
    SELECT ${sql.raw(SLOT_RECEIPT_COLUMNS)} FROM slots WHERE id = ${slotId} LIMIT 1
  ), anchor_meta AS (
    SELECT CASE
      WHEN typeof(start_time) IN ('integer', 'real')
        AND abs(CAST(start_time AS REAL)) <= 9007199254740991
      THEN 0 ELSE 1
    END AS fallback_required
    FROM anchor
  ), unsupported_prefix AS (
    SELECT CASE
      WHEN (SELECT fallback_required FROM anchor_meta) = 1 THEN 0
      WHEN EXISTS (
        SELECT 1 FROM slots
        WHERE event_id = (SELECT event_id FROM anchor)
          AND typeof(start_time) IN ('integer', 'real')
          AND start_time < -9007199254740991
        LIMIT 1
      ) THEN 1 ELSE 0
    END AS unsupported
  ), part_projection AS (
    SELECT id, start_time, sort_order FROM slots
    WHERE event_id = (SELECT event_id FROM anchor)
      AND (SELECT fallback_required FROM anchor_meta) = 0
      AND (SELECT unsupported FROM unsupported_prefix) = 0
      AND typeof(start_time) IN ('integer', 'real')
      AND start_time <= (SELECT start_time FROM anchor)
    ORDER BY start_time ASC
    LIMIT 513
  ), part_projection_meta AS (
    SELECT COUNT(*) AS row_count FROM part_projection
  ), part_meta AS (
    SELECT CASE
      WHEN (SELECT fallback_required FROM anchor_meta) = 1
        OR (SELECT unsupported FROM unsupported_prefix) = 1
        OR (SELECT row_count FROM part_projection_meta) > 512
      THEN 1 ELSE 0
    END AS fallback_required
  ), part_rows AS (
    SELECT id, start_time, sort_order FROM part_projection
    WHERE (SELECT fallback_required FROM part_meta) = 0
    UNION ALL
    SELECT id, start_time, sort_order FROM slots
    WHERE event_id = (SELECT event_id FROM anchor)
      AND (SELECT fallback_required FROM part_meta) = 1
  ), part_snapshot AS (
    SELECT json_group_array(json_array(id, start_time, sort_order)) AS snapshot_json
    FROM (
      SELECT id, start_time, sort_order FROM part_rows
      ORDER BY id COLLATE BINARY ASC
    )
  ), group_rows AS (
    SELECT ${sql.raw(SLOT_RECEIPT_COLUMNS)} FROM slots
    WHERE reservation_group_id = (SELECT NULLIF(reservation_group_id, '') FROM anchor)
      AND event_id = (SELECT event_id FROM anchor)
    LIMIT ${MAX_SLOTS_PER_VIDEO + 1}
  )
  SELECT 0 AS receipt_kind, anchor.*,
    part_meta.fallback_required AS part_fallback_required,
    part_snapshot.snapshot_json AS part_snapshot_json,
    NULL AS part_slot_id, NULL AS part_start_time, NULL AS part_sort_order
  FROM anchor CROSS JOIN part_meta CROSS JOIN part_snapshot
  UNION ALL
  SELECT 1 AS receipt_kind, group_rows.*,
    part_meta.fallback_required AS part_fallback_required,
    NULL AS part_snapshot_json,
    NULL AS part_slot_id, NULL AS part_start_time, NULL AS part_sort_order
  FROM group_rows CROSS JOIN part_meta
  UNION ALL
  SELECT 2 AS receipt_kind, ${sql.raw(SLOT_RECEIPT_NULL_COLUMNS)},
    part_meta.fallback_required AS part_fallback_required,
    NULL AS part_snapshot_json,
    part_rows.id AS part_slot_id,
    part_rows.start_time AS part_start_time,
    part_rows.sort_order AS part_sort_order
  FROM part_rows CROSS JOIN part_meta`);
  const anchors = results.filter((row) => row.receipt_kind === 0);
  if (anchors.length === 0) return null;
  const anchorQueryRow = anchors[0];
  const anchor = slotReceiptRowFromQuery(anchorQueryRow);
  const fallbackRequired = anchorQueryRow.part_fallback_required === 1;
  const partSnapshotJson = anchorQueryRow.part_snapshot_json;
  if (typeof partSnapshotJson !== "string" || !partSnapshotJson.startsWith("[")) {
    throw new Error("slot_submission_part_snapshot_invalid");
  }
  const partRows = results.flatMap((row) =>
    row.receipt_kind === 2 && typeof row.part_slot_id === "string"
      ? [{
        id: row.part_slot_id,
        start_time: row.part_start_time,
        sort_order: row.part_sort_order,
      }]
      : [],
  );
  const partResolution: SlotSubmissionPartResolution = {
    kind: fallbackRequired ? "fallback" : "bounded",
    rows: partRows,
  };
  if (!anchor.reservation_group_id) {
    return { anchor, group: { kind: "ready", rows: [anchor] }, partResolution, partSnapshotJson };
  }
  const groupRows = results.filter((row) => row.receipt_kind === 1);
  if (groupRows.length > MAX_SLOTS_PER_VIDEO) {
    return { anchor, group: { kind: "overflow" }, partResolution, partSnapshotJson };
  }
  return {
    anchor,
    group: { kind: "ready", rows: groupRows.map(slotReceiptRowFromQuery) },
    partResolution,
    partSnapshotJson,
  };
}

/** Port of CURRENT resolvePartFromSlot using the fused slot receipt. The
 * caller supplies the event config already obtained by the slot submission
 * preflight; no additional D1 read is performed here.
 */
export function resolveSlotPartFromReceipt(
  receipt: SlotSubmissionReceipt,
  event: Pick<SlotSubmissionEventConfig, "parts_json" | "slot_part_gap_minutes"> | null,
): string | null {
  const configuredParts = parseEventPartsJson(event?.parts_json);
  if (configuredParts.length === 0) return null;
  const gapSec = (event?.slot_part_gap_minutes ?? 15) * 60;
  const slotPart = buildSlotParts(receipt.partResolution.rows, gapSec)
    .find((part) => part.rows.some((row) => row.id === receipt.anchor.id));
  return slotPart ? (configuredParts[slotPart.index - 1] ?? null) : null;
}

/**
 * SA-088 U03a: recheck the complete reservation receipt inside the SAME D1
 * batch, before any resource/slot/audit DML. Use the existing scalar CAS and
 * assertion helpers; no JSON encoding of arbitrary legacy column values.
 * Six rows x 14 columns + count + four membership binds <= 89 binds/statement.
 * At most four statements. The caller must account for all of them in the
 * real S3 budget and preserve authorization/group validation before this step.
 * This is not a new route or a complete mutation plan.
 */
export function buildSlotSubmissionReceiptAssertions(receipt: SlotSubmissionReceipt): SQL[] {
  if (receipt.group.kind !== "ready") throw new Error("slot_submission_receipt_invalid");
  const { anchor } = receipt;
  const { rows } = receipt.group;
  const columns = SLOT_RECEIPT_COLUMNS.split(",").map((column) => column.trim()) as (keyof SlotSubmissionReceiptRow)[];
  const isScalarRow = (row: SlotSubmissionReceiptRow) => Object.keys(row).length === columns.length && columns.every((column) => {
    const value = row[column];
    return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
  });
  if (!isScalarRow(anchor) || rows.length < 1 || rows.length > MAX_SLOTS_PER_VIDEO ||
      new Set(rows.map((row) => row.id)).size !== rows.length ||
      rows.some((row) => !isScalarRow(row) || row.event_id !== anchor.event_id || row.reservation_group_id !== anchor.reservation_group_id) ||
      (!anchor.reservation_group_id && rows.length !== 1) ||
      !rows.some((row) => row.id === anchor.id && columns.every((column) => row[column] === anchor[column]))) {
    throw new Error("slot_submission_receipt_invalid");
  }
  const membership = anchor.reservation_group_id ? sql`
    (SELECT COUNT(*) FROM (SELECT id FROM slots
      WHERE event_id = ${anchor.event_id} AND reservation_group_id = ${anchor.reservation_group_id}
      LIMIT ${MAX_SLOTS_PER_VIDEO + 1})) = ${rows.length}
  ` : sql`1 = 1`;
  const assertions: SQL[] = [];
  for (let i = 0; i < rows.length; i += 6) {
    const chunk = rows.slice(i, i + 6);
    const matches = sql.join(chunk.map((row) => sql`(${expectedRowCondition({ expectedCurrent: row })})`), sql` OR `);
    assertions.push(assertCondition(sql`
      (SELECT COUNT(*) FROM slots WHERE ${matches}) = ${chunk.length}
      AND (${i === 0 ? membership : sql`1 = 1`})
    `));
  }
  return assertions;
}

export type SlotSubmissionStagePermissionQuestionRow = {
  id: string;
  event_id: string;
  question_key: string;
  label: string;
  description: string | null;
  placeholder: string | null;
  required: number;
  is_active: number;
  sort_order: number;
  updated_at: number;
};

export type SlotSubmissionStagePermissionField = {
  id: string;
  enabled: boolean;
  required: boolean;
  label: string;
  description: string;
  placeholder: string;
};

const STAGE_PERMISSION_DEFAULT_ID = "stage_permission";
const STAGE_PERMISSION_DEFAULT_LABEL = "ステージ・素材・権利まわりの使用許可";
const STAGE_PERMISSION_DEFAULT_DESCRIPTION =
  "ステージ、モデル、素材、その他権利確認が必要なものについて記入してください。";
const STAGE_PERMISSION_DEFAULT_PLACEHOLDER =
  "例：自作ステージ / 利用規約確認済み / 権利者許可済み など";

function cleanStagePermissionId(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const cleaned = value.trim().replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return cleaned || fallback;
}

function cleanStagePermissionText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/** CURRENT getStagePermissionFieldsForEvents, over the fused row receipt. */
export function resolveSlotSubmissionStagePermissionFields(
  eventIds: readonly string[],
  rows: readonly SlotSubmissionStagePermissionQuestionRow[],
): SlotSubmissionStagePermissionField[] {
  const byId = new Map<string, SlotSubmissionStagePermissionField>();
  for (const eventId of Array.from(new Set(eventIds.filter(Boolean)))) {
    const eventRows = rows.filter((row) => row.event_id === eventId);
    for (let index = 0; index < eventRows.length; index += 1) {
      const row = eventRows[index];
      const fallbackId = index === 0
        ? STAGE_PERMISSION_DEFAULT_ID
        : STAGE_PERMISSION_DEFAULT_ID + "_" + (index + 1);
      const field: SlotSubmissionStagePermissionField = {
        id: cleanStagePermissionId(row.question_key, fallbackId),
        enabled: row.is_active === 1,
        required: row.required === 1,
        label: cleanStagePermissionText(row.label, STAGE_PERMISSION_DEFAULT_LABEL),
        description: cleanStagePermissionText(row.description, STAGE_PERMISSION_DEFAULT_DESCRIPTION),
        placeholder: cleanStagePermissionText(row.placeholder, STAGE_PERMISSION_DEFAULT_PLACEHOLDER),
      };
      if (!field.enabled) continue;
      const existing = byId.get(field.id);
      if (existing) {
        byId.set(field.id, { ...existing, required: existing.required || field.required });
      } else {
        byId.set(field.id, field);
      }
    }
  }
  return Array.from(byId.values());
}

function parseExistingStagePermissionAnswers(raw: string | null | undefined): Map<string, string> {
  if (!raw || !raw.trim()) return new Map();
  try {
    const parsed: unknown = JSON.parse(raw.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    const answers = (parsed as { answers?: unknown }).answers;
    if (!Array.isArray(answers)) return new Map();
    const out = new Map<string, string>();
    for (const item of answers) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const data = item as Record<string, unknown>;
      const id = cleanStagePermissionId(data.id, "");
      const value = typeof data.value === "string" ? data.value.trim() : "";
      if (id && value) out.set(id, value);
    }
    return out;
  } catch {
    return new Map();
  }
}

function serializeSlotStagePermissionAnswers(
  answers: readonly { id: string; label: string; value: string }[],
): string | null {
  const cleaned = answers.map((answer) => ({
    id: cleanStagePermissionId(answer.id, ""),
    label: cleanStagePermissionText(answer.label, STAGE_PERMISSION_DEFAULT_LABEL),
    value: answer.value.trim(),
  })).filter((answer) => answer.id && answer.value);
  return cleaned.length === 0 ? null : JSON.stringify({ version: 1, answers: cleaned });
}

/** CURRENT buildStagePermissionSubmission, with no implicit existing-answer fallback by default. */
export function buildSlotSubmissionStagePermissionSubmission(
  formData: FormData,
  fields: readonly SlotSubmissionStagePermissionField[],
  existingAnswersJson?: string | null,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (fields.length === 0) return { ok: true, value: null };
  const ids = formData.getAll("custom_question_answer_id");
  const values = formData.getAll("custom_question_answer_value");
  const submitted = new Map<string, string>();
  for (let index = 0; index < ids.length; index += 1) {
    const id = String(ids[index] ?? "").trim();
    if (!id) continue;
    submitted.set(id, String(values[index] ?? "").trim());
  }
  const fallback = parseExistingStagePermissionAnswers(existingAnswersJson);
  const answers: { id: string; label: string; value: string }[] = [];
  for (const field of fields) {
    const raw = submitted.has(field.id) ? submitted.get(field.id) : fallback.get(field.id);
    const value = (raw ?? "").trim();
    if (value.length > 1000) {
      return { ok: false, message: field.label + "は1000文字以内で入力してください。" };
    }
    if (field.required && !value) {
      return { ok: false, message: field.label + "を入力してください。" };
    }
    if (value) answers.push({ id: field.id, label: field.label, value });
  }
  return { ok: true, value: serializeSlotStagePermissionAnswers(answers) };
}

export function decodeSlotSubmissionStageQuestionProjection(
  json: string,
  expectedEventIds: readonly string[],
): SlotSubmissionStagePermissionQuestionRow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("slot_submission_stage_question_projection_invalid");
  }
  const expected = new Set(expectedEventIds);
  if (!Array.isArray(parsed)) throw new Error("slot_submission_stage_question_projection_invalid");
  const seen = new Set<string>();
  return parsed.map((tuple: unknown) => {
    if (!Array.isArray(tuple) || tuple.length !== 10) {
      throw new Error("slot_submission_stage_question_projection_invalid");
    }
    const [id, eventId, questionKey, label, description, placeholder,
      required, isActive, sortOrder, updatedAt] = tuple;
    if (typeof id !== "string" || !id || seen.has(id) ||
        typeof eventId !== "string" || !expected.has(eventId) ||
        typeof questionKey !== "string" || typeof label !== "string" ||
        (description !== null && typeof description !== "string") ||
        (placeholder !== null && typeof placeholder !== "string") ||
        (required !== 0 && required !== 1) || (isActive !== 0 && isActive !== 1) ||
        !Number.isSafeInteger(sortOrder) || !Number.isSafeInteger(updatedAt)) {
      throw new Error("slot_submission_stage_question_projection_invalid");
    }
    seen.add(id);
    return {
      id, event_id: eventId, question_key: questionKey, label,
      description, placeholder, required, is_active: isActive,
      sort_order: sortOrder, updated_at: updatedAt,
    };
  });
}

export type SlotSubmissionExistingVideo = typeof videos.$inferSelect;
export type SlotSubmissionEventConfig = Pick<typeof events.$inferSelect,
  "id" | "title" | "parts_json" | "slot_part_gap_minutes" | "required_video_fields_json">;

export type SlotSubmissionVideoEventReceipt = {
  existing: { kind: "none" } | { kind: "missing" } |
    { kind: "found"; row: SlotSubmissionExistingVideo };
  targetEventIds: string[];
  events: SlotSubmissionEventConfig[];
  event: SlotSubmissionEventConfig | null;
  eventPolicyJson: string;
  generalQuestionPolicyJson: string;
  stageQuestionPolicyJson: string;
  stageQuestions: SlotSubmissionStagePermissionQuestionRow[];
  youtubeDuplicate: boolean;
};

/**
 * Revalidate the exact part-resolution row set and the event policy row read
 * during SA-088 preflight. The initial snapshot is generated by SQLite JSON1,
 * so unsafe legacy integer values are compared without JS number round-trips.
 * Bounded receipts recheck only the numeric prefix through the anchor; fallback
 * receipts recheck the complete event row set. Event fields include every value
 * used for part assignment, required fields and notification text.
 */
export function buildSlotSubmissionPartAndEventAssertions(
  receipt: SlotSubmissionReceipt,
  videoEventReceipt: SlotSubmissionVideoEventReceipt,
): SQL[] {
  const event = videoEventReceipt.event;
  if (
    receipt.group.kind !== "ready" ||
    !receipt.anchor.id ||
    !Array.isArray(receipt.partResolution?.rows) ||
    (receipt.partResolution.kind !== "bounded" && receipt.partResolution.kind !== "fallback") ||
    typeof receipt.partSnapshotJson !== "string" ||
    !receipt.partSnapshotJson.startsWith("[") ||
    !event ||
    event.id !== receipt.anchor.event_id ||
    !videoEventReceipt.targetEventIds.includes(receipt.anchor.event_id) ||
    !Array.isArray(videoEventReceipt.events) ||
    !videoEventReceipt.events.some((row) => row.id === receipt.anchor.event_id) ||
    typeof videoEventReceipt.eventPolicyJson !== "string" ||
    !videoEventReceipt.eventPolicyJson.startsWith("[")
  ) {
    throw new Error("slot_submission_freshness_receipt_invalid");
  }

  const partScope = receipt.partResolution.kind === "bounded"
    ? sql`AND typeof(start_time) IN ('integer', 'real')
        AND start_time <= (SELECT start_time FROM slots WHERE id = ${receipt.anchor.id})`
    : sql``;
  const actualPartSnapshot = sql`(
    SELECT json_group_array(json_array(id, start_time, sort_order))
    FROM (
      SELECT id, start_time, sort_order
      FROM slots
      WHERE event_id = (SELECT event_id FROM slots WHERE id = ${receipt.anchor.id})
      ${partScope}
      ORDER BY id COLLATE BINARY ASC
    )
  )`;
  const eventIdsJson = JSON.stringify(videoEventReceipt.targetEventIds);
  const actualEventSnapshot = sql`(
    SELECT json_group_array(json_array(id, title, parts_json, slot_part_gap_minutes, required_video_fields_json))
    FROM (
      SELECT events.id, events.title, events.parts_json,
             events.slot_part_gap_minutes, events.required_video_fields_json
      FROM events
      INNER JOIN json_each(${eventIdsJson}) requested
        ON events.id = CAST(requested.value AS TEXT)
      ORDER BY CAST(requested.key AS INTEGER)
    )
  )`;

  return [
    assertCondition(sql`${actualPartSnapshot} = ${receipt.partSnapshotJson}`),
    assertCondition(sql`${actualEventSnapshot} = ${videoEventReceipt.eventPolicyJson}`),
  ];
}

/** Same-batch freshness checks for every stage/general question used by SA-088. */
export function buildSlotSubmissionQuestionPolicyAssertions(
  receipt: SlotSubmissionVideoEventReceipt,
): SQL[] {
  if (!Array.isArray(receipt.targetEventIds) ||
      receipt.targetEventIds.some((id) => typeof id !== "string" || !id) ||
      typeof receipt.generalQuestionPolicyJson !== "string" ||
      !receipt.generalQuestionPolicyJson.startsWith("[") ||
      typeof receipt.stageQuestionPolicyJson !== "string" ||
      !receipt.stageQuestionPolicyJson.startsWith("[")) {
    throw new Error("slot_submission_question_policy_receipt_invalid");
  }
  const eventIdsJson = JSON.stringify(receipt.targetEventIds);
  const actualGeneral = sql`(
    SELECT json_group_array(json_array(
      id, event_id, question_key, label, type, required, options_json,
      max_length, sort_order, visibility, updated_at
    ))
    FROM (
      SELECT event_custom_questions.id, event_custom_questions.event_id,
             event_custom_questions.question_key, event_custom_questions.label,
             event_custom_questions.type, event_custom_questions.required,
             event_custom_questions.options_json, event_custom_questions.max_length,
             event_custom_questions.sort_order, event_custom_questions.visibility,
             event_custom_questions.updated_at
      FROM event_custom_questions
      INNER JOIN json_each(${eventIdsJson}) event_order
        ON event_custom_questions.event_id = CAST(event_order.value AS TEXT)
      WHERE event_custom_questions.is_active = 1
        AND NOT (${stagePermissionQuestionKeyCondition()})
      ORDER BY CAST(CAST(event_order.key AS INTEGER) / ${GENERAL_QUESTION_EVENT_CHUNK_SIZE_SQL} AS INTEGER),
               event_custom_questions.event_id ASC,
               event_custom_questions.sort_order ASC,
               event_custom_questions.id ASC
      LIMIT ${receipt.targetEventIds.length * MAX_VIDEO_CUSTOM_QUESTIONS_READ + 1}
    )
  )`;
  const actualStage = sql`(
    SELECT json_group_array(json_array(
      id, event_id, question_key, label, description, placeholder,
      required, is_active, sort_order, updated_at
    ))
    FROM (
      SELECT id, event_id, question_key, label, description, placeholder,
             required, is_active, sort_order, updated_at
      FROM event_custom_questions
      WHERE event_id IN (
        SELECT CAST(value AS TEXT) FROM json_each(${eventIdsJson})
      )
        AND ${stagePermissionQuestionKeyCondition()}
      ORDER BY event_id ASC, sort_order ASC
    )
  )`;
  return [
    assertCondition(sql`${actualGeneral} = ${receipt.generalQuestionPolicyJson}`),
    assertCondition(sql`${actualStage} = ${receipt.stageQuestionPolicyJson}`),
  ];
}

export function decodeSlotSubmissionGeneralQuestions(
  receipt: SlotSubmissionVideoEventReceipt,
): LoadedGeneralCustomQuestion[] {
  return decodeGeneralCustomQuestionPolicyForEvents(
    receipt.generalQuestionPolicyJson,
    receipt.targetEventIds,
  );
}

type SlotSubmissionVideoEventProjection = {
  [K in keyof SlotSubmissionExistingVideo]: SlotSubmissionExistingVideo[K] | null;
} & {
  receipt_events_json: string;
  receipt_general_questions_json: string;
  receipt_stage_questions_json: string;
  receipt_youtube_duplicate: number;
};

/** SA-088 read projection candidate. Use the authorized receipt's anchor and
 * the parsed optional YouTube ID, never trust a client-supplied video/event ID.
 * Preserve CURRENT's separate denial stages: existing video missing before
 * part resolution, duplicate after part resolution, event existence after
 * stage/general/required validation. No visibility, deadline or configured
 * slot-count filter. The caller must not surface the later fields early.
 *
 * One result row, three binds, canonical video columns only. This is a
 * building block for the future combined preflight, NOT an extra allowed
 * read in the final S3 path; raw legacy scalar bytes and CAS remain open.
 */
function decodeSlotSubmissionEventPolicyProjection(
  json: string,
  expectedEventIds: readonly string[],
): SlotSubmissionEventConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error("slot_submission_event_policy_projection_invalid");
  }
  const expected = new Set(expectedEventIds);
  if (!Array.isArray(parsed)) throw new Error("slot_submission_event_policy_projection_invalid");
  const seen = new Set<string>();
  return parsed.map((tuple: unknown) => {
    if (!Array.isArray(tuple) || tuple.length !== 5) {
      throw new Error("slot_submission_event_policy_projection_invalid");
    }
    const [id, title, partsJson, gapMinutes, requiredJson] = tuple;
    if (typeof id !== "string" || !expected.has(id) || seen.has(id) ||
        typeof title !== "string" ||
        (partsJson !== null && typeof partsJson !== "string") ||
        (gapMinutes !== null && !Number.isSafeInteger(gapMinutes)) ||
        (requiredJson !== null && typeof requiredJson !== "string")) {
      throw new Error("slot_submission_event_policy_projection_invalid");
    }
    seen.add(id);
    return {
      id,
      title,
      parts_json: partsJson,
      slot_part_gap_minutes: gapMinutes,
      required_video_fields_json: requiredJson,
    } as SlotSubmissionEventConfig;
  });
}

export async function readSlotSubmissionVideoEventReceipt(
  db: Pick<ServerCoreDb, "all">,
  anchor: Pick<SlotSubmissionReceiptRow, "event_id" | "video_id">,
  submittedYoutubeId: string | null,
  targetEventIds: readonly string[] = [anchor.event_id],
): Promise<SlotSubmissionVideoEventReceipt> {
  const ids = Array.from(new Set([anchor.event_id, ...targetEventIds].filter(Boolean)));
  const eventIdsJson = JSON.stringify(ids);
  const videoColumns = sql.join(
    Object.values(getTableColumns(videos)).map((column) => sql`v.${sql.identifier(column.name)}`),
    sql`, `,
  );
  const rows = await db.all<SlotSubmissionVideoEventProjection>(sql`WITH submission_input AS (
    SELECT ${anchor.event_id} AS event_id,
      ${anchor.video_id || null} AS video_id,
      ${submittedYoutubeId || null} AS youtube_id,
      ${eventIdsJson} AS event_ids_json
  ),
  requested_event_ids AS (
    SELECT CAST(value AS TEXT) AS id, CAST(key AS INTEGER) AS ordinal
    FROM json_each((SELECT event_ids_json FROM submission_input))
  )
  SELECT ${videoColumns},
    (SELECT json_group_array(json_array(
      id, title, parts_json, slot_part_gap_minutes, required_video_fields_json
    ))
    FROM (
      SELECT events.id, events.title, events.parts_json,
             events.slot_part_gap_minutes, events.required_video_fields_json
      FROM events
      INNER JOIN requested_event_ids requested
        ON events.id = requested.id
      ORDER BY requested.ordinal
    )) AS receipt_events_json,
    (SELECT json_group_array(json_array(
      id, event_id, question_key, label, type, required, options_json,
      max_length, sort_order, visibility, updated_at
    ))
    FROM (
      SELECT event_custom_questions.id, event_custom_questions.event_id,
             event_custom_questions.question_key, event_custom_questions.label,
             event_custom_questions.type, event_custom_questions.required,
             event_custom_questions.options_json, event_custom_questions.max_length,
             event_custom_questions.sort_order, event_custom_questions.visibility,
             event_custom_questions.updated_at
      FROM event_custom_questions
      INNER JOIN requested_event_ids event_order
        ON event_custom_questions.event_id = event_order.id
      WHERE event_custom_questions.is_active = 1
        AND NOT (${stagePermissionQuestionKeyCondition()})
      ORDER BY CAST(event_order.ordinal / ${GENERAL_QUESTION_EVENT_CHUNK_SIZE_SQL} AS INTEGER),
               event_custom_questions.event_id ASC,
               event_custom_questions.sort_order ASC,
               event_custom_questions.id ASC
      LIMIT ((SELECT COUNT(*) FROM requested_event_ids) * ${MAX_VIDEO_CUSTOM_QUESTIONS_READ} + 1)
    )) AS receipt_general_questions_json,
    (SELECT json_group_array(json_array(
      id, event_id, question_key, label, description, placeholder,
      required, is_active, sort_order, updated_at
    ))
    FROM (
      SELECT id, event_id, question_key, label, description, placeholder,
             required, is_active, sort_order, updated_at
      FROM event_custom_questions
      WHERE event_id IN (SELECT id FROM requested_event_ids)
        AND ${stagePermissionQuestionKeyCondition()}
      ORDER BY event_id ASC, sort_order ASC
    )) AS receipt_stage_questions_json,
    CASE WHEN input.youtube_id IS NULL THEN 0 ELSE EXISTS (
      SELECT 1 FROM videos candidate WHERE candidate.youtube_video_id = input.youtube_id
        AND candidate.visibility_status <> 'voided'
        AND (v.id IS NULL OR candidate.id <> v.id)
      LIMIT 1
    ) END AS receipt_youtube_duplicate
  FROM submission_input input
  LEFT JOIN videos v ON v.id = input.video_id
  LIMIT 1`);
  if (rows.length !== 1) throw new Error("slot_submission_video_event_receipt_invalid");
  const {
    receipt_events_json, receipt_general_questions_json,
    receipt_stage_questions_json, receipt_youtube_duplicate,
    ...video
  } = rows[0];
  if ((receipt_youtube_duplicate !== 0 && receipt_youtube_duplicate !== 1) ||
      (video.id !== null && video.id !== (anchor.video_id || null)) ||
      typeof receipt_events_json !== "string" ||
      typeof receipt_general_questions_json !== "string" ||
      typeof receipt_stage_questions_json !== "string") {
    throw new Error("slot_submission_video_event_receipt_invalid");
  }
  const eventsSnapshot = decodeSlotSubmissionEventPolicyProjection(receipt_events_json, ids);
  const stageQuestions = decodeSlotSubmissionStageQuestionProjection(receipt_stage_questions_json, ids);
  return {
    existing: anchor.video_id
      ? video.id === null ? { kind: "missing" } : { kind: "found", row: video as SlotSubmissionExistingVideo }
      : { kind: "none" },
    targetEventIds: ids,
    events: eventsSnapshot,
    event: eventsSnapshot.find((event) => event.id === anchor.event_id) ?? null,
    eventPolicyJson: receipt_events_json,
    generalQuestionPolicyJson: receipt_general_questions_json,
    stageQuestionPolicyJson: receipt_stage_questions_json,
    stageQuestions,
    youtubeDuplicate: receipt_youtube_duplicate === 1,
  };
}

/** SA-088 required-field validation on the COMPLETE resolved event policy
 * union. Called only after stage and general answers. The canonical part
 * (not the form's part), first raw icon_mode entry and persisted icon match
 * CURRENT. No implicit fallback to an old YouTube URL/profile/other fields.
 * Do not call with just the anchor event when other events remain linked.
 */
export function validateSlotSubmissionRequiredFields(
  requiredPolicyJson: readonly (string | null | undefined)[],
  values: Omit<RequiredVideoFieldValues, "existing_icon_url">,
  formData: FormData,
  slotPart: string | null,
  existingIconUrl: string | null,
): { ok: true } | { ok: false; message: string } {
  const missing = firstMissingRequiredVideoField(unionRequiredVideoFields(requiredPolicyJson), {
    ...values,
    part: slotPart,
    icon_mode: String(formData.get("icon_mode") ?? values.icon_mode ?? ""),
    existing_icon_url: existingIconUrl,
  });
  return missing ? { ok: false, message: missingRequiredVideoFieldMessage(missing) } : { ok: true };
}

export type SlotSubmissionEventSelectionReceipt = {
  current: string[];
  eventPolicies: { id: string; allow: number }[];
  staffPolicies: { event_id: string; x_user_id: string; permission_preset: string; custom_permission_keys_json: string | null }[];
};

/** SA-088 event link selection, distinct from SA-086 unslotted eligibility.
 * The receipt is server-owned; its staff rows are already restricted to the
 * approved-X membership predicate. No client-supplied policy or role.
 * Retain CURRENT raw universe cap, trim/dedupe ordering and admin exception.
 */
export function resolveSlotSubmissionEventSelection(
  receipt: SlotSubmissionEventSelectionReceipt,
  requested: readonly string[],
  anchorEventId: string,
  isAdmin: boolean,
): string[] {
  if (receipt.current.length > MAX_ATOMIC_VIDEO_EVENTS) {
    throw new Error("video_event_existing_atomic_limit_exceeded");
  }
  const universe = Array.from(new Set([...receipt.current, ...requested, anchorEventId]));
  if (!isAdmin && universe.length > MAX_ATOMIC_VIDEO_EVENTS) {
    throw new Error("video_event_atomic_limit_exceeded");
  }
  const unique = (values: readonly string[]): string[] =>
    Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
  const alwaysInclude = unique([anchorEventId]);
  const requestedIds = unique(requested);
  if (isAdmin) return unique([...alwaysInclude, ...requestedIds]);

  // CURRENT getEditableEventIds counts candidate staff rows before resolving
  // presets/custom keys, even if the event's public allow flag is already 1.
  const candidateIds = universe.filter(Boolean);
  if (receipt.staffPolicies.length > candidateIds.length * 4) {
    throw new Error("editable_event_staff_read_limit_exceeded");
  }
  const allowMap = new Map(receipt.eventPolicies.map((row) => [row.id, row.allow]));
  const editable = new Set(receipt.staffPolicies
    .filter((row) => resolveStaffPermissionKeys(row).size > 0)
    .map((row) => row.event_id));
  const modifiable = new Set(universe.filter((id) => allowMap.get(id) === 1 || editable.has(id)));
  const requestedSet = new Set(requestedIds);
  const target = new Set(alwaysInclude);
  for (const id of unique(receipt.current)) {
    if (!modifiable.has(id) || requestedSet.has(id)) target.add(id);
  }
  for (const id of requestedIds) {
    if (modifiable.has(id)) target.add(id);
  }
  return Array.from(target);
}

/** One-statement SA-088 event-link receipt candidate.
 * requested must come from CURRENT parseEventIdsFromForm; videoId is the
 * authorized existing ID or generated new ID. approvedXIds must be trusted,
 * and the eventual atomic plan must reassert membership/policy/role freshness.
 * This does NOT replace that assertion, or add an allowed pre-batch read.
 * At most 5 existing links, 4 policies and 17 staff rows; no usable partial
 * success on overflow. Staff policy text bytes are not bounded by row count.
 */
export async function readSlotSubmissionEventSelection(
  db: Pick<ServerCoreDb, "all">,
  input: {
    videoId: string;
    requested: readonly string[];
    anchorEventId: string;
    isAdmin: boolean;
    approvedXIds: readonly string[];
  },
): Promise<{ receipt: SlotSubmissionEventSelectionReceipt; targetEventIds: string[] }> {
  const receipt: SlotSubmissionEventSelectionReceipt = { current: [], eventPolicies: [], staffPolicies: [] };
  if (input.isAdmin) {
    // CURRENT admin preflight skips event/staff reads and only checks the
    // existing count. Later write-plan limits still apply to the target.
    const rows = await db.all<{ event_id: string }>(sql`
      SELECT event_id FROM video_events WHERE video_id = ${input.videoId}
      ORDER BY event_id ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS + 1}`);
    receipt.current = rows.map((row) => row.event_id);
  } else {
    // Distinct raw IDs only; 5 proves an oversized universe without
    // serializing the entire input. Always include the anchor before slicing.
    const requestIds = Array.from(new Set([input.anchorEventId, ...input.requested]))
      .slice(0, MAX_ATOMIC_VIDEO_EVENTS + 1);
    const rows = await db.all<{
      receipt_kind: number; id: string; allow: number | null; x_user_id: string | null;
      permission_preset: string | null; custom_permission_keys_json: string | null;
    }>(sql`WITH current_rows AS (
      SELECT event_id FROM video_events WHERE video_id = ${input.videoId}
      ORDER BY event_id ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS + 1}
    ), universe AS (
      SELECT event_id AS id FROM current_rows
      UNION
      SELECT CAST(value AS TEXT) AS id FROM json_each(${JSON.stringify(requestIds)})
    ), event_rows AS (
      SELECT events.id, events.allow_user_video_event_links AS allow
      FROM events WHERE id IN (SELECT id FROM universe)
        AND (SELECT COUNT(*) FROM universe) <= ${MAX_ATOMIC_VIDEO_EVENTS}
      ORDER BY events.id ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS}
    ), staff_rows AS (
      SELECT event_id, x_user_id, permission_preset, custom_permission_keys_json
      FROM event_staff
      WHERE event_id IN (SELECT id FROM universe WHERE id <> '')
        AND (SELECT COUNT(*) FROM universe) <= ${MAX_ATOMIC_VIDEO_EVENTS}
        AND ${approvedXIdsWhere(eventStaff.x_user_id, input.approvedXIds)}
      ORDER BY event_id ASC, x_user_id ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS * 4 + 1}
    )
    SELECT 0 AS receipt_kind, event_id AS id, NULL AS allow,
      NULL AS x_user_id, NULL AS permission_preset, NULL AS custom_permission_keys_json FROM current_rows
    UNION ALL
    SELECT 1, id, allow, NULL, NULL, NULL FROM event_rows
    UNION ALL
    SELECT 2, event_id, NULL, x_user_id, permission_preset, custom_permission_keys_json FROM staff_rows`);
    for (const row of rows) {
      if (row.receipt_kind === 0) receipt.current.push(row.id);
      else if (row.receipt_kind === 1 && typeof row.allow === "number") {
        receipt.eventPolicies.push({ id: row.id, allow: row.allow });
      } else if (row.receipt_kind === 2 && typeof row.x_user_id === "string" &&
          typeof row.permission_preset === "string") {
        receipt.staffPolicies.push({ event_id: row.id, x_user_id: row.x_user_id,
          permission_preset: row.permission_preset,
          custom_permission_keys_json: row.custom_permission_keys_json });
      } else throw new Error("slot_submission_event_selection_receipt_invalid");
    }
  }
  const compareIds = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  receipt.current.sort(compareIds);
  receipt.eventPolicies.sort((a, b) => compareIds(a.id, b.id));
  receipt.staffPolicies.sort((a, b) =>
    compareIds(a.event_id, b.event_id) || compareIds(a.x_user_id, b.x_user_id)
  );
  return { receipt, targetEventIds: resolveSlotSubmissionEventSelection(
    receipt, input.requested, input.anchorEventId, input.isAdmin,
  ) };
}

export type SlotSubmissionEventSelectionAssertionInput = {
  actorUserId: string;
  videoId: string;
  requested: readonly string[];
  anchorEventId: string;
  isAdmin: boolean;
  approvedXIds: readonly string[];
};

function compareSlotSelectionIds(a: string, b: string): number {
  // SQL ORDER BY uses SQLite BINARY (UTF-8 bytes), not JS UTF-16 order.
  // Keep this comparator local to CAS serialization; target selection order
  // and the CURRENT-derived policy evaluator must not change.
  if (a === b) return 0;
  const encoder = new TextEncoder();
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] !== right[i]) return left[i]! - right[i]!;
  }
  return left.length - right.length;
}

/**
 * Same-batch freshness guard for the SA-088 event-link receipt. It rechecks
 * existing video links, event allow flags, approved-X staff rows, the actor's
 * complete approved-X set and admin mode. Keep it in mutateWithAudit with the
 * video/event/slot mutations; a preflight-only check is not sufficient.
 */
export function buildSlotSubmissionEventSelectionAssertions(
  input: SlotSubmissionEventSelectionAssertionInput,
  receipt: SlotSubmissionEventSelectionReceipt,
): SQL[] {
  const approvedXIds = Array.from(new Set(
    input.approvedXIds.map((id) => id.trim()).filter(Boolean),
  )).sort(compareSlotSelectionIds);
  const current = [...receipt.current].sort(compareSlotSelectionIds);
  const eventPolicies = [...receipt.eventPolicies]
    .sort((a, b) => compareSlotSelectionIds(a.id, b.id))
    .map((row) => [row.id, row.allow]);
  const staffPolicies = [...receipt.staffPolicies]
    .sort((a, b) =>
      compareSlotSelectionIds(a.event_id, b.event_id) ||
      compareSlotSelectionIds(a.x_user_id, b.x_user_id)
    )
    .map((row) => [
      row.event_id, row.x_user_id, row.permission_preset, row.custom_permission_keys_json,
    ]);
  const unique = (values: readonly string[]) => new Set(values).size === values.length;
  if (!input.actorUserId.trim() || !input.videoId.trim() || !input.anchorEventId.trim() ||
      current.length > MAX_ATOMIC_VIDEO_EVENTS || !unique(current) ||
      eventPolicies.length > MAX_ATOMIC_VIDEO_EVENTS ||
      new Set(eventPolicies.map((row) => row[0])).size !== eventPolicies.length ||
      staffPolicies.length > MAX_ATOMIC_VIDEO_EVENTS * 4 ||
      new Set(staffPolicies.map((row) => `${row[0]}\0${row[1]}`)).size !== staffPolicies.length ||
      (input.isAdmin && (eventPolicies.length !== 0 || staffPolicies.length !== 0))) {
    throw new Error("slot_submission_event_selection_receipt_invalid");
  }

  const expectedCurrent = JSON.stringify(current);
  const expectedApproved = JSON.stringify(approvedXIds);
  const expectedEvents = JSON.stringify(eventPolicies);
  const expectedStaff = JSON.stringify(staffPolicies);
  const approvedSnapshot = sql`(
    SELECT json_group_array(x_user_id) FROM (
      SELECT ${xUserAccountLinks.x_user_id} AS x_user_id
      FROM ${xUserAccountLinks}
      INNER JOIN ${xUsers} ON ${xUsers.id} = ${xUserAccountLinks.x_user_id}
      WHERE ${xUserAccountLinks.auth_user_id} = ${input.actorUserId}
        AND ${xUsers.approval_status} = 'approved'
      ORDER BY ${xUserAccountLinks.x_user_id} ASC
    )
  )`;
  const adminSnapshot = sql`COALESCE((
    SELECT CASE WHEN ${users.role} = 'admin' THEN 1 ELSE 0 END
    FROM ${users}
    WHERE ${users.id} = ${input.actorUserId}
  ), -1)`;

  if (input.isAdmin) {
    return [assertCondition(sql`
      (SELECT json_group_array(event_id) FROM (
        SELECT ${videoEvents.event_id} AS event_id
        FROM ${videoEvents}
        WHERE ${videoEvents.video_id} = ${input.videoId}
        ORDER BY ${videoEvents.event_id} ASC
        LIMIT ${MAX_ATOMIC_VIDEO_EVENTS + 1}
      )) = ${expectedCurrent}
      AND ${approvedSnapshot} = ${expectedApproved}
      AND ${adminSnapshot} = 1
    `)];
  }

  const requestIds = Array.from(new Set([input.anchorEventId, ...input.requested]))
    .slice(0, MAX_ATOMIC_VIDEO_EVENTS + 1);
  const assertion = sql`(
    WITH current_rows AS (
      SELECT ${videoEvents.event_id} AS event_id
      FROM ${videoEvents}
      WHERE ${videoEvents.video_id} = ${input.videoId}
      ORDER BY ${videoEvents.event_id} ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS + 1}
    ), universe AS (
      SELECT event_id AS id FROM current_rows
      UNION
      SELECT CAST(value AS TEXT) AS id FROM json_each(${JSON.stringify(requestIds)})
    ), event_rows AS (
      SELECT ${events.id} AS id,
             ${events.allow_user_video_event_links} AS allow
      FROM ${events}
      WHERE ${events.id} IN (SELECT id FROM universe)
        AND (SELECT COUNT(*) FROM universe) <= ${MAX_ATOMIC_VIDEO_EVENTS}
      ORDER BY ${events.id} ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS}
    ), staff_rows AS (
      SELECT ${eventStaff.event_id} AS event_id,
             ${eventStaff.x_user_id} AS x_user_id,
             ${eventStaff.permission_preset} AS permission_preset,
             ${eventStaff.custom_permission_keys_json} AS custom_permission_keys_json
      FROM ${eventStaff}
      WHERE ${eventStaff.event_id} IN (SELECT id FROM universe WHERE id <> '')
        AND (SELECT COUNT(*) FROM universe) <= ${MAX_ATOMIC_VIDEO_EVENTS}
        AND ${approvedXIdsWhere(eventStaff.x_user_id, approvedXIds)}
      ORDER BY ${eventStaff.event_id} ASC, ${eventStaff.x_user_id} ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS * 4 + 1}
    )
    SELECT (
      (SELECT json_group_array(event_id) FROM (
        SELECT event_id FROM current_rows ORDER BY event_id ASC
      )) = ${expectedCurrent}
      AND ${approvedSnapshot} = ${expectedApproved}
      AND ${adminSnapshot} = 0
      AND (SELECT json_group_array(json_array(id, allow)) FROM (
        SELECT id, allow FROM event_rows ORDER BY id ASC
      )) = ${expectedEvents}
      AND (SELECT json_group_array(json_array(
        event_id, x_user_id, permission_preset, custom_permission_keys_json
      )) FROM (
        SELECT event_id, x_user_id, permission_preset, custom_permission_keys_json
        FROM staff_rows ORDER BY event_id ASC, x_user_id ASC
      )) = ${expectedStaff}
    )
  )`;
  return [assertCondition(assertion)];
}

/** One-query SA-088 preflight receipt. The caller resolves policy only after
 * preserving CURRENT's earlier anchor, duplicate, group and validation order.
 * Candidate projections intentionally include every possible target event;
 * the pure resolver below filters them after the selection policy is applied.
 */
export type SlotSubmissionCompleteReadReceipt = {
  slot: SlotSubmissionReceipt;
  eventSelection: SlotSubmissionEventSelectionReceipt;
  video: {
    existing: SlotSubmissionVideoEventReceipt["existing"];
    /** SQL-origin full-row token; never regenerate it from JS business values. */
    existingFreshness: { json: string; score: number } | null;
    eventRows: unknown[][];
    generalQuestionRows: unknown[][];
    stageQuestionRows: unknown[][];
    youtubeDuplicate: boolean;
    submittedYoutubeId: string | null;
  };
};

export type SlotSubmissionCompleteResolvedReceipt = {
  targetEventIds: string[];
  videoEvent: SlotSubmissionVideoEventReceipt;
};

type SlotSubmissionCompleteProjection = Record<string, unknown> & {
  part_fallback_required: number;
  part_snapshot_json: string | null;
  group_rows_json: string | null;
  part_rows_json: string | null;
  current_event_ids_json: string | null;
  event_selection_policies_json: string | null;
  event_selection_staff_json: string | null;
  event_config_rows_json: string | null;
  general_question_rows_json: string | null;
  stage_question_rows_json: string | null;
  existing_video_json: string | null;
  existing_video_score: number | null;
  youtube_duplicate: number;
};

// Staged per-token ceiling, not a combined preflight, provider-wire or CPU
// acceptance. The token contains only printable ASCII (hex/decimal/type tags).
const MAX_SLOT_SUBMISSION_VIDEO_FRESHNESS_BYTES = 64 * 1024;

/** Encode the exact storage class and SQL-origin value for every video column.
 * TEXT uses bytes, INTEGER uses decimal text, and REAL includes an opaque
 * high-precision diagnostic token plus a separately projected numeric score.
 * The token is compared inside SQLite, never reconstructed from JS values.
 */
function slotSubmissionVideoFreshnessJson(alias: "v" | "current_video"): SQL {
  const refs = Object.values(getTableColumns(videos)).map((column) =>
    sql`${sql.identifier(alias)}.${sql.identifier(column.name)}`);
  const tuples = refs.map((ref) =>
    sql`json_array(typeof(${ref}), CASE typeof(${ref})
      WHEN 'text' THEN hex(CAST(${ref} AS BLOB))
      WHEN 'integer' THEN CAST(${ref} AS TEXT)
      WHEN 'real' THEN printf('%!.26g', ${ref})
      ELSE NULL END)`);
  // Exact ASCII length of the type-tagged token before allocating hex/JSON.
  // A nonempty outer array costs N+1 delimiters; the per-tuple constants
  // include brackets, quotes, separator and the storage-class name.
  const sizes = refs.map((ref) => sql`CASE typeof(${ref})
      WHEN 'text' THEN 11 + 2 * length(CAST(${ref} AS BLOB))
      WHEN 'integer' THEN 14 + length(CAST(${ref} AS TEXT))
      WHEN 'real' THEN 11 + length(printf('%!.26g', ${ref}))
      ELSE 9 + length(typeof(${ref})) END`);
  const bytes = sql`(${sql.raw(String(refs.length + 1))} + ${sql.join(sizes, sql` + `)})`;
  // CASE is lazy in SQLite. Use the same guard for the final CAS so a
  // concurrently enlarged row cannot allocate an unbounded token either.
  // The sentinel cannot collide with a valid token, which is a JSON array.
  return sql`CASE WHEN ${bytes} <= ${sql.raw(String(MAX_SLOT_SUBMISSION_VIDEO_FRESHNESS_BYTES))}
    THEN json_array(${sql.join(tuples, sql`, `)})
    ELSE 'oversized' END`;
}

/** Decode a separate business row from the same exact receipt. Values which
 * cannot be represented losslessly by the declared JS row shape are rejected
 * rather than used as an inaccurate audit before-image. Provider/legacy-data
 * acceptance is still required before mounting SA-088.
 */
function decodeSlotSubmissionVideoFreshness(json: unknown, score: unknown): SlotSubmissionExistingVideo {
  const invalid = (): never => { throw new Error("slot_submission_existing_video_receipt_invalid"); };
  if (typeof json !== "string" || json.length > MAX_SLOT_SUBMISSION_VIDEO_FRESHNESS_BYTES ||
      /[^\x20-\x7e]/.test(json) || typeof score !== "number" || !Number.isFinite(score)) return invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return invalid(); }
  const columns = Object.entries(getTableColumns(videos));
  if (!Array.isArray(parsed) || parsed.length !== columns.length) return invalid();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return Object.fromEntries(columns.map(([key, column], index) => {
    const tuple = parsed[index];
    if (!Array.isArray(tuple) || tuple.length !== 2) return invalid();
    const [kind, value] = tuple;
    if (column.name === "score") {
      if (kind !== "real" || typeof value !== "string" || !value) return invalid();
      return [key, score];
    }
    if (kind === "null" && value === null && !column.notNull) return [key, null];
    if (column.dataType === "string" && kind === "text" && typeof value === "string" && /^(?:[0-9A-F]{2})*$/.test(value)) {
      const bytes = new Uint8Array(value.length / 2);
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
      try { return [key, decoder.decode(bytes)]; } catch { return invalid(); }
    }
    if (column.dataType === "number" && kind === "integer" && typeof value === "string") {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || String(n) !== value) return invalid();
      return [key, n];
    }
    return invalid();
  })) as unknown as SlotSubmissionExistingVideo;
}

/**
 * SA-088 U03a: combine the slot/group/part, event-selection, existing-video,
 * event-policy, and custom-question preflight into one D1 statement. This is
 * the business-read half of the S3 budget; the caller still owns auth/CostGuard,
 * the final same-batch assertions, and all mutation/audit/Queue work.
 *
 * Non-admin candidate event IDs are bounded by the same four-event universe;
 * admin compatibility keeps its existing request universe. Question rows are
 * projected per candidate event with one overflow sentinel, so an unselected
 * event cannot consume another event's 18-row allowance. No route is mounted.
 */
export async function readSlotSubmissionCompleteReceipt(
  db: Pick<ServerCoreDb, "all">,
  input: {
    slotId: string;
    videoId: string;
    requestedEventIds: readonly string[];
    isAdmin: boolean;
    approvedXIds: readonly string[];
    submittedYoutubeId: string | null;
  },
): Promise<SlotSubmissionCompleteReadReceipt | null> {
  if (!input.slotId.trim() || !input.videoId.trim() ||
      !Array.isArray(input.requestedEventIds) ||
      !Array.isArray(input.approvedXIds)) {
    throw new Error("slot_submission_complete_receipt_input_invalid");
  }

  const slotColumnNames = SLOT_RECEIPT_COLUMNS.split(",").map((name) => name.trim());
  const requestedJson = JSON.stringify(input.requestedEventIds);
  // CURRENT treats an empty YouTube ID as no duplicate probe.
  const submittedYoutubeId = input.submittedYoutubeId || null;
  const requestValue = input.isAdmin
    ? sql`trim(CAST(value AS TEXT))`
    : sql`CAST(value AS TEXT)`;
  const requestLimit = input.isAdmin ? sql`LIMIT -1` : sql`LIMIT 5`;
  const candidateFromCurrent = input.isAdmin ? sql`` : sql`
    UNION ALL
    SELECT event_id AS id,
           1000000 + ROW_NUMBER() OVER (ORDER BY event_id COLLATE BINARY) AS ordinal
    FROM current_rows
  `;
  const selectionAllowed = input.isAdmin
    ? sql`0 = 1`
    : sql`(SELECT COUNT(*) FROM candidate_event_ids) <= ${MAX_ATOMIC_VIDEO_EVENTS}`;
  const candidateAllowed = input.isAdmin
    ? sql`1 = 1`
    : sql`(SELECT COUNT(*) FROM candidate_event_ids) <= ${MAX_ATOMIC_VIDEO_EVENTS}`;

  const rows = await db.all<SlotSubmissionCompleteProjection>(sql`WITH
    anchor AS (
      SELECT ${sql.raw(SLOT_RECEIPT_COLUMNS)}
      FROM ${slots}
      WHERE id = ${input.slotId}
      LIMIT 1
    ),
    anchor_meta AS (
      SELECT CASE
        WHEN typeof(start_time) IN ('integer', 'real')
          AND abs(CAST(start_time AS REAL)) <= 9007199254740991
        THEN 0 ELSE 1
      END AS fallback_required
      FROM anchor
    ),
    unsupported_prefix AS (
      SELECT CASE
        WHEN (SELECT fallback_required FROM anchor_meta) = 1 THEN 0
        WHEN EXISTS (
          SELECT 1 FROM ${slots}
          WHERE event_id = (SELECT event_id FROM anchor)
            AND typeof(start_time) IN ('integer', 'real')
            AND start_time < -9007199254740991
          LIMIT 1
        ) THEN 1 ELSE 0
      END AS unsupported
    ),
    part_projection AS (
      SELECT id, start_time, sort_order FROM ${slots}
      WHERE event_id = (SELECT event_id FROM anchor)
        AND (SELECT fallback_required FROM anchor_meta) = 0
        AND (SELECT unsupported FROM unsupported_prefix) = 0
        AND typeof(start_time) IN ('integer', 'real')
        AND start_time <= (SELECT start_time FROM anchor)
      ORDER BY start_time ASC
      LIMIT ${MAX_SLOT_PART_PROJECTION_ROWS + 1}
    ),
    part_projection_meta AS (
      SELECT COUNT(*) AS row_count FROM part_projection
    ),
    part_meta AS (
      SELECT CASE
        WHEN (SELECT fallback_required FROM anchor_meta) = 1
          OR (SELECT unsupported FROM unsupported_prefix) = 1
          OR (SELECT row_count FROM part_projection_meta) > ${MAX_SLOT_PART_PROJECTION_ROWS}
        THEN 1 ELSE 0
      END AS fallback_required
    ),
    part_rows AS (
      SELECT id, start_time, sort_order FROM part_projection
      WHERE (SELECT fallback_required FROM part_meta) = 0
      UNION ALL
      SELECT id, start_time, sort_order FROM ${slots}
      WHERE event_id = (SELECT event_id FROM anchor)
        AND (SELECT fallback_required FROM part_meta) = 1
    ),
    part_snapshot AS (
      SELECT json_group_array(json_array(id, start_time, sort_order)) AS snapshot_json
      FROM (
        SELECT id, start_time, sort_order FROM part_rows
        ORDER BY id COLLATE BINARY ASC
      )
    ),
    group_rows AS (
      SELECT ${sql.raw(SLOT_RECEIPT_COLUMNS)} FROM ${slots}
      WHERE reservation_group_id = (SELECT NULLIF(reservation_group_id, '') FROM anchor)
        AND event_id = (SELECT event_id FROM anchor)
      LIMIT ${MAX_SLOTS_PER_VIDEO + 1}
    ),
    current_rows AS (
      SELECT ${videoEvents.event_id} AS event_id
      FROM ${videoEvents}
      WHERE ${videoEvents.video_id} = ${input.videoId}
      ORDER BY ${videoEvents.event_id} ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS + 1}
    ),
    request_input AS (
      SELECT event_id AS id, 0 AS ordinal
      FROM anchor
      WHERE event_id IS NOT NULL
      UNION ALL
      SELECT ${requestValue} AS id, CAST(key AS INTEGER) + 1 AS ordinal
      FROM json_each(${requestedJson})
    ),
    request_ids AS (
      SELECT id, MIN(ordinal) AS ordinal
      FROM request_input
      WHERE id IS NOT NULL
      GROUP BY id
      ORDER BY ordinal
      ${requestLimit}
    ),
    candidate_input AS (
      SELECT id, ordinal FROM request_ids
      ${candidateFromCurrent}
    ),
    candidate_event_ids AS (
      SELECT id, MIN(ordinal) AS ordinal
      FROM candidate_input
      GROUP BY id
    ),
    event_rows AS (
      SELECT ${events.id} AS id,
             ${events.allow_user_video_event_links} AS allow
      FROM ${events}
      WHERE ${events.id} IN (SELECT id FROM candidate_event_ids)
        AND ${selectionAllowed}
      ORDER BY ${events.id} ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS}
    ),
    staff_rows AS (
      SELECT ${eventStaff.event_id} AS event_id,
             ${eventStaff.x_user_id} AS x_user_id,
             ${eventStaff.permission_preset} AS permission_preset,
             ${eventStaff.custom_permission_keys_json} AS custom_permission_keys_json
      FROM ${eventStaff}
      WHERE ${eventStaff.event_id} IN (SELECT id FROM candidate_event_ids WHERE id <> '')
        AND ${selectionAllowed}
        AND ${approvedXIdsWhere(eventStaff.x_user_id, input.approvedXIds)}
      ORDER BY ${eventStaff.event_id} ASC, ${eventStaff.x_user_id} ASC
      LIMIT ${MAX_ATOMIC_VIDEO_EVENTS * 4 + 1}
    ),
    event_config_rows AS (
      SELECT ${events.id} AS id,
             ${events.title} AS title,
             ${events.parts_json} AS parts_json,
             ${events.slot_part_gap_minutes} AS slot_part_gap_minutes,
             ${events.required_video_fields_json} AS required_video_fields_json,
             candidate_event_ids.ordinal AS ordinal
      FROM ${events}
      INNER JOIN candidate_event_ids ON ${events.id} = candidate_event_ids.id
      WHERE ${candidateAllowed}
    ),
    general_question_ranked AS (
      SELECT ${eventCustomQuestions.id} AS id,
             ${eventCustomQuestions.event_id} AS event_id,
             ${eventCustomQuestions.question_key} AS question_key,
             ${eventCustomQuestions.label} AS label,
             ${eventCustomQuestions.type} AS type,
             ${eventCustomQuestions.required} AS required,
             ${eventCustomQuestions.options_json} AS options_json,
             ${eventCustomQuestions.max_length} AS max_length,
             ${eventCustomQuestions.sort_order} AS sort_order,
             ${eventCustomQuestions.visibility} AS visibility,
             ${eventCustomQuestions.updated_at} AS updated_at,
             ROW_NUMBER() OVER (
               PARTITION BY ${eventCustomQuestions.event_id}
               ORDER BY ${eventCustomQuestions.sort_order} ASC, ${eventCustomQuestions.id} ASC
             ) AS event_rank
      FROM ${eventCustomQuestions}
      INNER JOIN candidate_event_ids
        ON ${eventCustomQuestions.event_id} = candidate_event_ids.id
      WHERE ${eventCustomQuestions.is_active} = 1
        AND NOT (${stagePermissionQuestionKeyCondition()})
        AND ${candidateAllowed}
    ),
    general_question_rows AS (
      SELECT * FROM general_question_ranked
      WHERE event_rank <= ${MAX_VIDEO_CUSTOM_QUESTIONS_READ + 1}
    ),
    stage_question_rows AS (
      SELECT ${eventCustomQuestions.id} AS id,
             ${eventCustomQuestions.event_id} AS event_id,
             ${eventCustomQuestions.question_key} AS question_key,
             ${eventCustomQuestions.label} AS label,
             ${eventCustomQuestions.description} AS description,
             ${eventCustomQuestions.placeholder} AS placeholder,
             ${eventCustomQuestions.required} AS required,
             ${eventCustomQuestions.is_active} AS is_active,
             ${eventCustomQuestions.sort_order} AS sort_order,
             ${eventCustomQuestions.updated_at} AS updated_at
      FROM ${eventCustomQuestions}
      INNER JOIN candidate_event_ids
        ON ${eventCustomQuestions.event_id} = candidate_event_ids.id
      WHERE ${stagePermissionQuestionKeyCondition()}
        AND ${candidateAllowed}
    )
    SELECT anchor.*,
      (SELECT fallback_required FROM part_meta) AS part_fallback_required,
      (SELECT snapshot_json FROM part_snapshot) AS part_snapshot_json,
      (SELECT json_group_array(json_array(${sql.join(
        slotColumnNames.map((name) => sql`group_rows.${sql.identifier(name)}`),
        sql`, `,
      )})) FROM group_rows) AS group_rows_json,
      (SELECT json_group_array(json_array(id, start_time, sort_order)) FROM part_rows) AS part_rows_json,
      (SELECT json_group_array(event_id) FROM (
        SELECT event_id FROM current_rows ORDER BY event_id ASC
      )) AS current_event_ids_json,
      (SELECT json_group_array(json_array(id, allow)) FROM (
        SELECT id, allow FROM event_rows ORDER BY id ASC
      )) AS event_selection_policies_json,
      (SELECT json_group_array(json_array(
        event_id, x_user_id, permission_preset, custom_permission_keys_json
      )) FROM (
        SELECT event_id, x_user_id, permission_preset, custom_permission_keys_json
        FROM staff_rows ORDER BY event_id ASC, x_user_id ASC
      )) AS event_selection_staff_json,
      (SELECT json_group_array(json_array(
        id, title, parts_json, slot_part_gap_minutes, required_video_fields_json
      )) FROM (
        SELECT id, title, parts_json, slot_part_gap_minutes, required_video_fields_json
        FROM event_config_rows ORDER BY ordinal ASC
      )) AS event_config_rows_json,
      (SELECT json_group_array(json_array(
        id, event_id, question_key, label, type, required, options_json,
        max_length, sort_order, visibility, updated_at
      )) FROM (
        SELECT id, event_id, question_key, label, type, required, options_json,
               max_length, sort_order, visibility, updated_at
        FROM general_question_rows
        ORDER BY event_id COLLATE BINARY ASC, sort_order ASC, id ASC
      )) AS general_question_rows_json,
      (SELECT json_group_array(json_array(
        id, event_id, question_key, label, description, placeholder,
        required, is_active, sort_order, updated_at
      )) FROM (
        SELECT id, event_id, question_key, label, description, placeholder,
               required, is_active, sort_order, updated_at
        FROM stage_question_rows
        ORDER BY event_id COLLATE BINARY ASC, sort_order ASC
      )) AS stage_question_rows_json,
      CASE WHEN v.id IS NULL THEN NULL ELSE ${slotSubmissionVideoFreshnessJson("v")} END AS existing_video_json,
      v.score AS existing_video_score,
      CASE WHEN ${submittedYoutubeId} IS NULL THEN 0 ELSE EXISTS (
        SELECT 1 FROM ${videos} candidate
        WHERE candidate.youtube_video_id = ${submittedYoutubeId}
          AND candidate.visibility_status <> 'voided'
          AND ((SELECT video_id FROM anchor) IS NULL
            OR candidate.id <> (SELECT video_id FROM anchor))
        LIMIT 1
      ) END AS youtube_duplicate
    FROM (SELECT 1) singleton
    LEFT JOIN anchor ON 1 = 1
    LEFT JOIN ${videos} AS v ON v.id = anchor.video_id`);

  if (rows.length !== 1) throw new Error("slot_submission_complete_receipt_invalid");
  const projection = rows[0];
  if (typeof projection.id !== "string") return null;
  const anchor = Object.fromEntries(slotColumnNames.map((name) => [name, projection[name]])) as unknown as SlotSubmissionReceiptRow;
  if (typeof anchor.event_id !== "string" ||
      (anchor.video_id !== null && anchor.video_id !== input.videoId) ||
      (projection.part_fallback_required !== 0 && projection.part_fallback_required !== 1) ||
      typeof projection.part_snapshot_json !== "string" ||
      !projection.part_snapshot_json.startsWith("[")) {
    throw new Error("slot_submission_complete_receipt_invalid");
  }

  const parseArray = (value: unknown, code: string): unknown[] => {
    if (typeof value !== "string") throw new Error(code);
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { throw new Error(code); }
    if (!Array.isArray(parsed)) throw new Error(code);
    return parsed;
  };
  const parseTuples = (value: unknown, code: string): unknown[][] =>
    parseArray(value, code).map((tuple) => {
      if (!Array.isArray(tuple)) throw new Error(code);
      return tuple;
    });
  const slotRowsFromTuples = (value: unknown, code: string): SlotSubmissionReceiptRow[] =>
    parseTuples(value, code).map((tuple) => {
      if (tuple.length !== slotColumnNames.length) throw new Error(code);
      return Object.fromEntries(slotColumnNames.map((name, index) => [name, tuple[index]])) as unknown as SlotSubmissionReceiptRow;
    });

  const partRows = parseTuples(projection.part_rows_json, "slot_submission_part_projection_invalid")
    .map((tuple) => {
      if (tuple.length !== 3 || typeof tuple[0] !== "string") {
        throw new Error("slot_submission_part_projection_invalid");
      }
      return { id: tuple[0], start_time: tuple[1] as number | null, sort_order: tuple[2] as number };
    });
  const groupRows = slotRowsFromTuples(
    projection.group_rows_json,
    "slot_submission_group_projection_invalid",
  );
  const group: SlotSubmissionReceipt["group"] = !anchor.reservation_group_id
    ? { kind: "ready", rows: [anchor] }
    : groupRows.length > MAX_SLOTS_PER_VIDEO
      ? { kind: "overflow" }
      : { kind: "ready", rows: groupRows };
  const slot: SlotSubmissionReceipt = {
    anchor,
    group,
    partResolution: {
      kind: projection.part_fallback_required === 1 ? "fallback" : "bounded",
      rows: partRows,
    },
    partSnapshotJson: projection.part_snapshot_json,
  };

  const current = parseArray(
    projection.current_event_ids_json,
    "slot_submission_event_selection_receipt_invalid",
  ).map((id) => {
    if (typeof id !== "string") throw new Error("slot_submission_event_selection_receipt_invalid");
    return id;
  });
  const eventPolicies = parseTuples(
    projection.event_selection_policies_json,
    "slot_submission_event_selection_receipt_invalid",
  ).map((tuple) => {
    if (tuple.length !== 2 || typeof tuple[0] !== "string" || typeof tuple[1] !== "number") {
      throw new Error("slot_submission_event_selection_receipt_invalid");
    }
    return { id: tuple[0], allow: tuple[1] };
  });
  const staffPolicies = parseTuples(
    projection.event_selection_staff_json,
    "slot_submission_event_selection_receipt_invalid",
  ).map((tuple) => {
    if (tuple.length !== 4 || typeof tuple[0] !== "string" ||
        typeof tuple[1] !== "string" || typeof tuple[2] !== "string" ||
        (tuple[3] !== null && typeof tuple[3] !== "string")) {
      throw new Error("slot_submission_event_selection_receipt_invalid");
    }
    return {
      event_id: tuple[0],
      x_user_id: tuple[1],
      permission_preset: tuple[2],
      custom_permission_keys_json: tuple[3] as string | null,
    };
  });
  // Match readSlotSubmissionEventSelection's JS UTF-16 ordering exactly.
  // compareSlotSelectionIds is deliberately reserved for SQLite BINARY CAS
  // serialization; using it here changes retained-current-link order for
  // supplementary-plane IDs versus BMP private-use IDs.
  const compareReceiptIds = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const eventSelection: SlotSubmissionEventSelectionReceipt = {
    current: current.sort(compareReceiptIds),
    eventPolicies: eventPolicies.sort((a, b) => compareReceiptIds(a.id, b.id)),
    staffPolicies: staffPolicies.sort((a, b) =>
      compareReceiptIds(a.event_id, b.event_id) ||
      compareReceiptIds(a.x_user_id, b.x_user_id)
    ),
  };

  // Candidate event configs are a superset of the eventual selected events.
  // Keep them opaque here and validate only the selected IDs in
  // decodeSlotSubmissionEventPolicyProjection(), preserving CURRENT's denial
  // and parse precedence for an unselected/uneditable requested event.
  const eventRows = parseTuples(
    projection.event_config_rows_json,
    "slot_submission_video_event_receipt_invalid",
  );
  const generalQuestionRows = parseTuples(
    projection.general_question_rows_json,
    "video_custom_question_projection_invalid",
  );
  const stageQuestionRows = parseTuples(
    projection.stage_question_rows_json,
    "slot_submission_stage_question_projection_invalid",
  );

  let existing: SlotSubmissionVideoEventReceipt["existing"];
  let existingFreshness: SlotSubmissionCompleteReadReceipt["video"]["existingFreshness"] = null;
  if (!anchor.video_id) {
    if (projection.existing_video_json !== null || projection.existing_video_score !== null) {
      throw new Error("slot_submission_video_event_receipt_invalid");
    }
    existing = { kind: "none" };
  } else if (projection.existing_video_json === null) {
    if (projection.existing_video_score !== null) {
      throw new Error("slot_submission_video_event_receipt_invalid");
    }
    existing = { kind: "missing" };
  } else if (projection.existing_video_json === "oversized") {
    // Keep missing and oversized distinct; never create a partial before-image.
    throw new Error("slot_submission_existing_video_receipt_too_large");
  } else {
    const video = decodeSlotSubmissionVideoFreshness(projection.existing_video_json, projection.existing_video_score);
    if (video.id !== anchor.video_id) {
      throw new Error("slot_submission_video_event_receipt_invalid");
    }
    existing = { kind: "found", row: video };
    existingFreshness = { json: projection.existing_video_json, score: video.score };
  }
  if (projection.youtube_duplicate !== 0 && projection.youtube_duplicate !== 1) {
    throw new Error("slot_submission_video_event_receipt_invalid");
  }

  return {
    slot,
    eventSelection,
    video: {
      existing,
      existingFreshness,
      eventRows,
      generalQuestionRows,
      stageQuestionRows,
      youtubeDuplicate: projection.youtube_duplicate === 1,
      submittedYoutubeId,
    },
  };
}

// JSON.parse accepts overflowing JSON numbers as Infinity. JSON.stringify
// would turn them into null, bypassing the downstream nullable-field checks.
// Validate only selected policy tuples, after CURRENT event selection.
function assertFiniteSlotPolicyTuple(tuple: readonly unknown[], code: string): void {
  if (tuple.some(value => typeof value === "number" && !Number.isFinite(value))) {
    throw new Error(code);
  }
}

/** Resolve the one-query candidate projections only after earlier CURRENT
 * denial/validation stages have been applied by the caller.
 */
export function resolveSlotSubmissionCompleteReceipt(
  receipt: SlotSubmissionCompleteReadReceipt,
  input: { requestedEventIds: readonly string[]; isAdmin: boolean },
): SlotSubmissionCompleteResolvedReceipt {
  const targetEventIds = resolveSlotSubmissionEventSelection(
    receipt.eventSelection,
    input.requestedEventIds,
    receipt.slot.anchor.event_id,
    input.isAdmin,
  );
  const ids = Array.from(new Set([receipt.slot.anchor.event_id, ...targetEventIds].filter(Boolean)));
  const expected = new Set(ids);
  const eventById = new Map<string, unknown[]>();
  for (const tuple of receipt.video.eventRows) {
    if (typeof tuple[0] !== "string" || !expected.has(tuple[0])) continue;
    if (eventById.has(tuple[0])) {
      throw new Error("slot_submission_event_policy_projection_invalid");
    }
    assertFiniteSlotPolicyTuple(tuple, "slot_submission_event_policy_projection_invalid");
    eventById.set(tuple[0], tuple);
  }
  const eventTuples = ids.flatMap((id) => {
    const tuple = eventById.get(id);
    return tuple ? [tuple] : [];
  });
  const eventPolicyJson = JSON.stringify(eventTuples);
  const eventsSnapshot = decodeSlotSubmissionEventPolicyProjection(eventPolicyJson, ids);

  const generalRows = receipt.video.generalQuestionRows.filter(
    (tuple) => typeof tuple[1] === "string" && expected.has(tuple[1]),
  );
  for (const tuple of generalRows) {
    assertFiniteSlotPolicyTuple(tuple, "video_custom_question_projection_invalid");
  }
  const eventIndex = new Map(ids.map((id, index) => [id, index]));
  generalRows.sort((a, b) => {
    const aId = a[1] as string;
    const bId = b[1] as string;
    const aIndex = eventIndex.get(aId) ?? 0;
    const bIndex = eventIndex.get(bId) ?? 0;
    return Math.floor(aIndex / GENERAL_QUESTION_EVENT_CHUNK_SIZE) -
        Math.floor(bIndex / GENERAL_QUESTION_EVENT_CHUNK_SIZE) ||
      compareSlotSelectionIds(aId, bId) ||
      (Number(a[8]) - Number(b[8])) ||
      compareSlotSelectionIds(String(a[0]), String(b[0]));
  });
  const generalQuestionPolicyJson = JSON.stringify(generalRows);
  const generalQuestions = decodeGeneralCustomQuestionPolicyForEvents(
    generalQuestionPolicyJson,
    ids,
  );

  // The source projection already uses the CURRENT event_id/sort_order order;
  // stable filtering preserves the original row order for equal sort_order.
  const stageRows = receipt.video.stageQuestionRows.filter(
    (tuple) => typeof tuple[1] === "string" && expected.has(tuple[1]),
  );
  for (const tuple of stageRows) {
    assertFiniteSlotPolicyTuple(tuple, "slot_submission_stage_question_projection_invalid");
  }
  const stageQuestionPolicyJson = JSON.stringify(stageRows);
  const stageQuestions = decodeSlotSubmissionStageQuestionProjection(
    stageQuestionPolicyJson,
    ids,
  );

  return {
    targetEventIds,
    videoEvent: {
      existing: receipt.video.existing,
      targetEventIds: ids,
      events: eventsSnapshot,
      event: eventsSnapshot.find((event) => event.id === receipt.slot.anchor.event_id) ?? null,
      eventPolicyJson,
      generalQuestionPolicyJson,
      stageQuestionPolicyJson,
      stageQuestions,
      youtubeDuplicate: receipt.video.youtubeDuplicate,
    },
  };
}



/**
 * Compose every currently available SA-088 freshness fence for one audited
 * D1 batch. The caller must run CURRENT's ordered preflight validations first,
 * then place the returned statements in mutateWithAudit(preMutationAssertions)
 * before any slot/video/event/answer/member/audit/outbox/Queue mutation.
 *
 * This reasserts the existing video snapshot (or absence for a new ID), the
 * trusted active-X identity, duplicate YouTube absence, reservation/group/
 * part receipt, event selection, event policy, and stage/general question
 * policies. It does not replace writeGuard/CostGuard or the remaining derived
 * row and provider acceptance gates.
 */
export type SlotSubmissionCompleteAssertionInput =
  SlotSubmissionEventSelectionAssertionInput & {
    /** Active X returned by the authenticated write guard, never request data. */
    trustedActiveXId: string;
  };

export function buildSlotSubmissionCompleteAssertions(
  input: SlotSubmissionCompleteAssertionInput,
  receipt: SlotSubmissionCompleteReadReceipt,
  resolved: SlotSubmissionCompleteResolvedReceipt,
): SQL[] {
  const activeXId = input.trustedActiveXId.trim();
  if (!input.actorUserId.trim() || !input.videoId.trim() ||
      !activeXId || !input.approvedXIds.some((id) => id.trim() === activeXId) ||
      receipt.slot.anchor.event_id !== input.anchorEventId ||
      resolved.targetEventIds.length !== resolved.videoEvent.targetEventIds.length ||
      resolved.targetEventIds.some((id, index) => id !== resolved.videoEvent.targetEventIds[index])) {
    throw new Error("slot_submission_complete_assertion_arguments_invalid");
  }
  if (receipt.video.youtubeDuplicate) {
    throw new Error("slot_submission_duplicate_youtube_preflight");
  }

  const assertions: SQL[] = [
    // The active X can change after writeGuard. The event-selection assertion
    // below separately rechecks the complete approved-X set and admin role.
    assertCondition(sql`
      EXISTS (
        SELECT 1 FROM ${users}
        WHERE ${users.id} = ${input.actorUserId}
          AND ${users.active_x_user_id} = ${activeXId}
          AND ${users.is_banned} = 0
      )
    `),
  ];

  if (receipt.video.existing.kind === "found") {
    const row = receipt.video.existing.row;
    const freshness = receipt.video.existingFreshness;
    if (row.id !== input.videoId || receipt.slot.anchor.video_id !== input.videoId || !freshness) {
      throw new Error("slot_submission_existing_video_receipt_invalid");
    }
    // Keep the business/audit row tied to the SQL receipt as well; do not let
    // a subsequently mutated JS row become an inaccurate before-image.
    const decoded = decodeSlotSubmissionVideoFreshness(freshness.json, freshness.score);
    if (!Object.keys(getTableColumns(videos)).every((key) =>
      Object.is((row as unknown as Record<string, unknown>)[key], (decoded as unknown as Record<string, unknown>)[key])
    )) {
      throw new Error("slot_submission_existing_video_receipt_invalid");
    }
    assertions.push(assertCondition(sql`EXISTS (
      SELECT 1 FROM ${videos} AS current_video
      WHERE current_video.id = ${input.videoId}
        AND typeof(current_video.score) = 'real'
        AND current_video.score IS ${freshness.score}
        AND ${slotSubmissionVideoFreshnessJson("current_video")} = ${freshness.json}
      LIMIT 1
    )`));
  } else if (receipt.video.existing.kind === "none") {
    if (receipt.slot.anchor.video_id !== null || receipt.video.existingFreshness !== null) {
      throw new Error("slot_submission_existing_video_receipt_invalid");
    }
    // A generated ID must still be absent when the audited INSERT executes.
    assertions.push(assertCondition(sql`
      NOT EXISTS (SELECT 1 FROM ${videos} WHERE ${videos.id} = ${input.videoId} LIMIT 1)
    `));
  } else {
    throw new Error("slot_submission_existing_video_missing");
  }

  if (receipt.video.submittedYoutubeId) {
    assertions.push(assertCondition(sql`
      NOT EXISTS (
        SELECT 1 FROM ${videos}
        WHERE ${videos.youtube_video_id} = ${receipt.video.submittedYoutubeId}
          AND ${videos.visibility_status} <> 'voided'
          AND ${videos.id} <> ${input.videoId}
        LIMIT 1
      )
    `));
  }

  assertions.push(
    ...buildSlotSubmissionReceiptAssertions(receipt.slot),
    ...buildSlotSubmissionEventSelectionAssertions(input, receipt.eventSelection),
    ...buildSlotSubmissionPartAndEventAssertions(receipt.slot, resolved.videoEvent),
    ...buildSlotSubmissionQuestionPolicyAssertions(resolved.videoEvent),
  );
  return assertions;
}
