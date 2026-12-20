/**
 * MIG-0652 U03t: Pure, DI-backed planner for SA-023 stage/permission question reconciliation.
 *
 * Design invariants:
 * - Does NOT duplicate or cross-branch import #511's `stagePermissionQuestionKeyCondition()`.
 *   Callers inject it via `StageQuestionPredicatePort`.
 * - Performs NO database I/O, NO SQL execution, and NO mutation of input snapshots.
 * - Matches CURRENT `src/lib/actions/event-admin.ts` (lines 114-116, 639-810):
 *   - Stage SELECT query uses `LIMIT 19` (`MAX_EVENT_CUSTOM_QUESTIONS + 1`); reject `> 18`.
 *   - Removed-answer SELECT query uses `LIMIT 21` (`MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS + 1`); reject `> 20`.
 *   - Next stage question count is capped at canonical `MAX_STAGE_PERMISSION_QUESTIONS` (4).
 *   - Mutation order: answer DELETE -> question DELETE -> changed-question UPDATE -> INSERT (chunk=6).
 *   - Answer DELETE CAS: composite `(video_id, event_id, question_id, updated_at)`.
 *   - Question DELETE/UPDATE CAS: `(id, updated_at)`.
 *   - Unchanged questions emit NO UPDATE and NO audit entry.
 *   - Changed questions omit `id`, `event_id`, `created_at` from `updateValues` and preserve
 *     `before.id` / `before.created_at` in audit `after`.
 *   - Every audit entry has `strict: true`, `retention_class: "normal"`, exact context string,
 *     and exact ordering matching `expectedMutationChanges`.
 */
import { MAX_STAGE_PERMISSION_QUESTIONS } from "@flamenode/domain/event/limits";
import type { WriteAuditLogInput } from "../audit/types.ts";

export const MAX_EVENT_CUSTOM_QUESTIONS = 18;
export const STAGE_QUESTION_QUERY_LIMIT = MAX_EVENT_CUSTOM_QUESTIONS + 1;

export const MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS = 20;
export const STAGE_ANSWER_DELETE_QUERY_LIMIT = MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS + 1;

export const STAGE_QUESTION_INSERT_CHUNK_SIZE = 6;

export { MAX_STAGE_PERMISSION_QUESTIONS };

export const STAGE_QUESTION_AUDIT_CONTEXTS = {
  removedAnswer: "event-update:removed-stage-question-answer",
  removedQuestion: "event-update:removed-stage-question",
  stageQuestion: "event-update:stage-question",
} as const;

export interface StageQuestionPredicatePort<TPredicate = unknown> {
  stagePermissionQuestionKeyCondition(): TPredicate;
}

export interface StageQuestionDefinition {
  question_key: string;
  label: string;
  description: string | null;
  type: string;
  required: number;
  options_json: string | null;
  placeholder: string | null;
  max_length: number | null;
  sort_order: number;
  is_active: number;
  visibility: string;
}

export interface StageQuestionRow extends StageQuestionDefinition {
  id: string;
  event_id: string;
  created_at: number;
  updated_at: number;
}

export interface StageQuestionAnswerRow {
  video_id: string;
  event_id: string;
  question_id: string;
  answer_text: string | null;
  answer_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface StageAnswerCasKey {
  readonly video_id: string;
  readonly event_id: string;
  readonly question_id: string;
  readonly updated_at: number;
}

export interface StageQuestionCasKey {
  readonly id: string;
  readonly updated_at: number;
}

export interface StageQuestionSelectQuery<TPredicate = unknown> {
  readonly table: "event_custom_questions";
  readonly eventId: string;
  readonly keyPredicate: TPredicate;
  readonly limit: typeof STAGE_QUESTION_QUERY_LIMIT;
}

export interface StageRemovedAnswerSelectQuery {
  readonly table: "video_custom_answers";
  readonly questionIds: readonly string[];
  readonly limit: typeof STAGE_ANSWER_DELETE_QUERY_LIMIT;
}

export type StageQuestionReconcileStep<
  Old extends StageQuestionRow = StageQuestionRow,
  New extends StageQuestionRow = StageQuestionRow,
  Answer extends StageQuestionAnswerRow = StageQuestionAnswerRow,
> =
  | {
      readonly kind: "delete_answers";
      readonly table: "video_custom_answers";
      readonly casKeys: readonly StageAnswerCasKey[];
      readonly rows: readonly Readonly<Answer>[];
      readonly expected: number;
    }
  | {
      readonly kind: "delete_questions";
      readonly table: "event_custom_questions";
      readonly casKeys: readonly StageQuestionCasKey[];
      readonly rows: readonly Readonly<Old>[];
      readonly expected: number;
    }
  | {
      readonly kind: "update_question";
      readonly table: "event_custom_questions";
      readonly cas: StageQuestionCasKey;
      readonly updateValues: Readonly<Omit<New, "id" | "event_id" | "created_at">>;
      readonly before: Readonly<Old>;
      readonly after: Readonly<Old & New & { id: string; created_at: number }>;
      readonly expected: 1;
    }
  | {
      readonly kind: "insert_questions";
      readonly table: "event_custom_questions";
      readonly rows: readonly Readonly<New>[];
      readonly expected: number;
    };

export type StageQuestionReconcileRejectReason =
  | "event_scope"
  | "actor_identity"
  | "snapshot_limit"
  | "stage_limit"
  | "duplicate_existing_key"
  | "duplicate_next_key"
  | "duplicate_identity"
  | "answer_limit"
  | "unrelated_answer";

export type StageQuestionReconcilePlan<
  TPredicate = unknown,
  Old extends StageQuestionRow = StageQuestionRow,
  New extends StageQuestionRow = StageQuestionRow,
  Answer extends StageQuestionAnswerRow = StageQuestionAnswerRow,
> =
  | {
      readonly ok: false;
      readonly reason: StageQuestionReconcileRejectReason;
      readonly stageSelectQuery: StageQuestionSelectQuery<TPredicate>;
    }
  | {
      readonly ok: true;
      readonly stageSelectQuery: StageQuestionSelectQuery<TPredicate>;
      readonly removedAnswerSelectQuery: StageRemovedAnswerSelectQuery | null;
      readonly obsoleteQuestionIds: readonly string[];
      readonly operations: readonly StageQuestionReconcileStep<Old, New, Answer>[];
      readonly expectedMutationChanges: readonly number[];
      readonly audits: readonly WriteAuditLogInput[];
    };

const COMPARED_DEFINITION_KEYS = [
  "question_key",
  "label",
  "description",
  "type",
  "required",
  "options_json",
  "placeholder",
  "max_length",
  "sort_order",
  "is_active",
  "visibility",
] as const;

export function sameStageQuestionDefinition(
  current: StageQuestionDefinition,
  next: StageQuestionDefinition,
): boolean {
  return COMPARED_DEFINITION_KEYS.every((key) => current[key] === next[key]);
}

export function chunkStageQuestionInserts<T>(rows: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < rows.length; index += STAGE_QUESTION_INSERT_CHUNK_SIZE) {
    chunks.push(rows.slice(index, index + STAGE_QUESTION_INSERT_CHUNK_SIZE));
  }
  return chunks;
}

export function buildStageQuestionSelectQuery<TPredicate>(
  eventId: string,
  predicatePort: StageQuestionPredicatePort<TPredicate>,
): StageQuestionSelectQuery<TPredicate> {
  return Object.freeze({
    table: "event_custom_questions" as const,
    eventId,
    keyPredicate: predicatePort.stagePermissionQuestionKeyCondition(),
    limit: STAGE_QUESTION_QUERY_LIMIT,
  });
}

export function buildRemovedStageAnswerSelectQuery(
  obsoleteQuestionIds: readonly string[],
): StageRemovedAnswerSelectQuery | null {
  if (obsoleteQuestionIds.length === 0) return null;
  return Object.freeze({
    table: "video_custom_answers" as const,
    questionIds: Object.freeze([...obsoleteQuestionIds]),
    limit: STAGE_ANSWER_DELETE_QUERY_LIMIT,
  });
}

function projectUpdate<Old extends StageQuestionRow, New extends StageQuestionRow>(
  before: Readonly<Old>,
  replacement: Readonly<New>,
): {
  cas: StageQuestionCasKey;
  updateValues: Readonly<Omit<New, "id" | "event_id" | "created_at">>;
  after: Readonly<Old & New & { id: string; created_at: number }>;
} {
  const {
    id: _id,
    event_id: _eventId,
    created_at: _createdAt,
    ...updateValues
  } = replacement;
  return {
    cas: Object.freeze({ id: before.id, updated_at: before.updated_at }),
    updateValues: Object.freeze(updateValues),
    after: Object.freeze({
      ...before,
      ...replacement,
      id: before.id,
      created_at: before.created_at,
    }),
  };
}

function hasInvalidRowEntries(rows: readonly unknown[]): boolean {
  for (let index = 0; index < rows.length; index += 1) {
    if (!Object.hasOwn(rows, index)) return true;
    const row: unknown = rows[index];
    if (typeof row !== "object" || row === null) return true;
    const prototype = Object.getPrototypeOf(row);
    if (prototype !== Object.prototype && prototype !== null) return true;
  }
  return false;
}

export function planStageQuestionReconcile<
  TPredicate = unknown,
  Old extends StageQuestionRow = StageQuestionRow,
  New extends StageQuestionRow = StageQuestionRow,
  Answer extends StageQuestionAnswerRow = StageQuestionAnswerRow,
>(input: {
  eventId: string;
  actorUserId: string;
  predicatePort: StageQuestionPredicatePort<TPredicate>;
  existing: readonly Old[];
  next: readonly New[];
  deletedAnswers: readonly Answer[];
}): StageQuestionReconcilePlan<TPredicate, Old, New, Answer> {
  const stageSelectQuery = buildStageQuestionSelectQuery(input.eventId, input.predicatePort);

  if (
    !input.eventId ||
    hasInvalidRowEntries(input.existing) ||
    hasInvalidRowEntries(input.next) ||
    hasInvalidRowEntries(input.deletedAnswers) ||
    input.existing.some((row) => row.event_id !== input.eventId) ||
    input.next.some((row) => row.event_id !== input.eventId) ||
    input.deletedAnswers.some((row) => row.event_id !== input.eventId)
  ) {
    return { ok: false, reason: "event_scope", stageSelectQuery };
  }

  if (!input.actorUserId.trim()) {
    return { ok: false, reason: "actor_identity", stageSelectQuery };
  }

  if (input.existing.length > MAX_EVENT_CUSTOM_QUESTIONS) {
    return { ok: false, reason: "snapshot_limit", stageSelectQuery };
  }

  if (input.next.length > MAX_STAGE_PERMISSION_QUESTIONS) {
    return { ok: false, reason: "stage_limit", stageSelectQuery };
  }

  const nextByKey = new Map<string, New>();
  for (const row of input.next) {
    if (nextByKey.has(row.question_key)) {
      return { ok: false, reason: "duplicate_next_key", stageSelectQuery };
    }
    nextByKey.set(row.question_key, row);
  }

  const oldIds = new Set<string>();
  const existingKeys = new Set<string>();
  const obsoleteQuestions: Old[] = [];
  const changedQuestions: Array<{ before: Old; replacement: New }> = [];

  for (const row of input.existing) {
    if (!row.id || oldIds.has(row.id)) {
      return { ok: false, reason: "duplicate_identity", stageSelectQuery };
    }
    oldIds.add(row.id);

    if (existingKeys.has(row.question_key)) {
      return { ok: false, reason: "duplicate_existing_key", stageSelectQuery };
    }
    existingKeys.add(row.question_key);

    const replacement = nextByKey.get(row.question_key);
    if (!replacement) {
      obsoleteQuestions.push(row);
      continue;
    }
    nextByKey.delete(row.question_key);
    if (!sameStageQuestionDefinition(row, replacement)) {
      changedQuestions.push({ before: row, replacement });
    }
  }

  const insertedQuestions = [...nextByKey.values()];
  const newIds = new Set<string>();
  for (const row of insertedQuestions) {
    if (!row.id || oldIds.has(row.id) || newIds.has(row.id)) {
      return { ok: false, reason: "duplicate_identity", stageSelectQuery };
    }
    newIds.add(row.id);
  }

  const answerCompositeKeys = new Set<string>();
  for (const answer of input.deletedAnswers) {
    if (!answer.video_id || !answer.question_id) {
      return { ok: false, reason: "duplicate_identity", stageSelectQuery };
    }
    const key = JSON.stringify([answer.video_id, answer.event_id, answer.question_id]);
    if (answerCompositeKeys.has(key)) {
      return { ok: false, reason: "duplicate_identity", stageSelectQuery };
    }
    answerCompositeKeys.add(key);
  }

  if (input.deletedAnswers.length > MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS) {
    return { ok: false, reason: "answer_limit", stageSelectQuery };
  }

  const obsoleteQuestionIds = obsoleteQuestions.map((row) => row.id);
  const obsoleteIdSet = new Set(obsoleteQuestionIds);
  if (input.deletedAnswers.some((answer) => !obsoleteIdSet.has(answer.question_id))) {
    return { ok: false, reason: "unrelated_answer", stageSelectQuery };
  }

  const removedAnswerSelectQuery = buildRemovedStageAnswerSelectQuery(obsoleteQuestionIds);
  const operations: StageQuestionReconcileStep<Old, New, Answer>[] = [];
  const audits: WriteAuditLogInput[] = [];

  if (input.deletedAnswers.length > 0) {
    const frozenAnswers = input.deletedAnswers.map((answer) => Object.freeze({ ...answer }));
    const casKeys = frozenAnswers.map((answer) =>
      Object.freeze({
        video_id: answer.video_id,
        event_id: answer.event_id,
        question_id: answer.question_id,
        updated_at: answer.updated_at,
      }),
    );
    operations.push({
      kind: "delete_answers",
      table: "video_custom_answers",
      casKeys,
      rows: frozenAnswers,
      expected: frozenAnswers.length,
    });
    audits.push(
      ...frozenAnswers.map((answer) => ({
        table_name: "video_custom_answers",
        target_id: `${answer.video_id}:${answer.event_id}:${answer.question_id}`,
        operation: "DELETE" as const,
        before: answer,
        after: null,
        actor_user_id: input.actorUserId,
        context: STAGE_QUESTION_AUDIT_CONTEXTS.removedAnswer,
        retention_class: "normal" as const,
        strict: true,
      })),
    );
  }

  if (obsoleteQuestions.length > 0) {
    const frozenObsolete = obsoleteQuestions.map((row) => Object.freeze({ ...row }));
    const casKeys = frozenObsolete.map((row) =>
      Object.freeze({ id: row.id, updated_at: row.updated_at }),
    );
    operations.push({
      kind: "delete_questions",
      table: "event_custom_questions",
      casKeys,
      rows: frozenObsolete,
      expected: frozenObsolete.length,
    });
    audits.push(
      ...frozenObsolete.map((row) => ({
        table_name: "event_custom_questions",
        target_id: row.id,
        operation: "DELETE" as const,
        before: row,
        after: null,
        actor_user_id: input.actorUserId,
        context: STAGE_QUESTION_AUDIT_CONTEXTS.removedQuestion,
        retention_class: "normal" as const,
        strict: true,
      })),
    );
  }

  for (const { before, replacement } of changedQuestions) {
    const frozenBefore = Object.freeze({ ...before });
    const frozenReplacement = Object.freeze({ ...replacement });
    const projected = projectUpdate(frozenBefore, frozenReplacement);
    operations.push({
      kind: "update_question",
      table: "event_custom_questions",
      cas: projected.cas,
      updateValues: projected.updateValues,
      before: frozenBefore,
      after: projected.after,
      expected: 1,
    });
    audits.push({
      table_name: "event_custom_questions",
      target_id: frozenBefore.id,
      operation: "UPDATE",
      before: frozenBefore,
      after: projected.after,
      actor_user_id: input.actorUserId,
      context: STAGE_QUESTION_AUDIT_CONTEXTS.stageQuestion,
      retention_class: "normal",
      strict: true,
    });
  }

  if (insertedQuestions.length > 0) {
    const frozenInserted = insertedQuestions.map((row) => Object.freeze({ ...row }));
    for (const chunk of chunkStageQuestionInserts(frozenInserted)) {
      operations.push({
        kind: "insert_questions",
        table: "event_custom_questions",
        rows: chunk,
        expected: chunk.length,
      });
    }
    audits.push(
      ...frozenInserted.map((row) => ({
        table_name: "event_custom_questions",
        target_id: row.id,
        operation: "CREATE" as const,
        before: null,
        after: row,
        actor_user_id: input.actorUserId,
        context: STAGE_QUESTION_AUDIT_CONTEXTS.stageQuestion,
        retention_class: "normal" as const,
        strict: true,
      })),
    );
  }

  return {
    ok: true,
    stageSelectQuery,
    removedAnswerSelectQuery,
    obsoleteQuestionIds,
    operations,
    expectedMutationChanges: operations.map((step) => step.expected),
    audits,
  };
}
