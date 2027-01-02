/**
 * MIG-0652 U03 (SA-023) — Hono event update route candidate.
 * CURRENT: src/lib/actions/event-admin.ts#updateEvent.
 *
 * NOT MOUNTED: apps/api/src/routes/manage/index.ts must not register this
 * router until SA-021..024 permissions, D1 audit, R2, Queue parity T01–T06,
 * and open Lead disposition gates (G-R2-2/3/5, G-LEG-3/4) are resolved.
 * Parent /api/manage mutating stack supplies:
 *   d1QueryMeter -> Origin -> session -> requireAuth ->
 *   writeGuard(requiredRole: null) -> dbMiddleware
 *
 * D1 budget:
 *   - Pre-reads: 3 (session [1] + joined writeGuard [1] + fused 1-SELECT
 *     event/fence/staff-permissions/stage+general questions & answers [1])
 *     (Only if a question family has > 20 total answers AND obsolete questions
 *     exist does a single narrow obsolete-question answer fallback read run.)
 *   - Commit: 1 atomic mutateWithAudit batch (wake = 0 per D-0603-1)
 *
 * Note on PR #511 dependency: `stagePermissionQuestionKeyCondition` is
 * composed locally from the canonical `DEFAULT_STAGE_PERMISSION_QUESTION_KEY`
 * in `@flamenode/domain/video/formSettings` and injected via
 * `StageQuestionPredicatePort` without cross-branch importing #511's file.
 */
import { and, eq, getTableColumns, inArray, not, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { Hono } from "hono";
import { EventRenameEventIdSchema } from "@flamenode/contracts";
import {
  eventCustomQuestions,
  events,
  eventStaff,
  publicVisibilityFences,
  videoCustomAnswers,
  xUserAccountLinks,
  xUsers,
} from "@flamenode/db/schema";
import { resolveStaffPermissionKeys } from "@flamenode/domain/auth/permissions/resolver";
import {
  adminEventEditPermissions,
  buildEventCreateStageQuestionRows,
  delegatedEventEditPermissions,
  generalCustomQuestionsPresentCore,
  hasAnyEventEditPermission,
  normalizeGeneralQuestionOptions,
  parseGeneralQuestionType,
  plannedGeneralQuestionsFromDraftsCore,
  readGeneralCustomQuestionsFromFormDataCore,
  resolveGeneralCustomQuestionCap,
} from "@flamenode/domain/event";
import { parseEventForm } from "@flamenode/domain/event/form";
import { MAX_STAGE_PERMISSION_QUESTIONS } from "@flamenode/domain/event/limits";
import {
  DEFAULT_STAGE_PERMISSION_QUESTION_KEY,
  isStagePermissionQuestionKey,
  resolveStagePermissionFieldsFromJson,
} from "@flamenode/domain/video/formSettings";
import {
  assertCondition,
  mutateWithAudit,
  planAtomicAuditMutationBudget,
} from "@flamenode/server-core/audit/mutate";
import { D1_RESERVED_CALLER_QUERIES } from "@flamenode/server-core/audit/mutateBudget";
import type { WriteAuditLogInput } from "@flamenode/server-core/audit/types";
import {
  buildEventUpdatePayload,
  buildStageQuestionD1MutationBatch,
  combineEventStageD1MutationBatch,
  planStageQuestionDiff,
} from "@flamenode/server-core/event/updatePayload";
import {
  MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS,
  MAX_EVENT_CUSTOM_QUESTIONS,
  STAGE_ANSWER_DELETE_QUERY_LIMIT,
  STAGE_QUESTION_INSERT_CHUNK_SIZE,
  STAGE_QUESTION_QUERY_LIMIT,
} from "@flamenode/server-core/event/stageQuestionReconcile";
import { generateId } from "@flamenode/server-core/id";
import { buildEventChangeQueueBatch } from "@flamenode/server-core/staticRebuild/hooks";
import {
  compensateEventVisibilityFenceOnD1Failure,
  planEventVisibilityTransition,
} from "@flamenode/server-core/visibility/eventTransition";
import type { AppEnv } from "../env.ts";
import { costGuardMiddleware } from "../middleware/costGuard.ts";
import { getRequestExecutedD1Reads } from "../middleware/d1QueryMeter.ts";
import {
  auditPreloaded,
  BODY_TOO_LARGE_MESSAGE,
  readAdminJsonBody,
} from "../routes/admin/body.ts";
import { createEventPostCommitCacheHost } from "../visibility/eventPostCommitHost.ts";
import { runEventWriteBehindVisibilityFence } from "../visibility/eventPrecommitGuard.ts";
import { createEventVisibilityFenceHost } from "../visibility/eventTransitionHost.ts";
import { eventArchiveNextRevision } from "./archiveRoute.ts";

const NO_STORE = "private, no-store";
const STAGE_PERMISSION_KEY_PREFIX = `${DEFAULT_STAGE_PERMISSION_QUESTION_KEY}_`;
const MAX_DELEGATED_STAFF_PERMISSION_ROWS = 100;
const DELEGATED_STAFF_PERMISSION_QUERY_LIMIT =
  MAX_DELEGATED_STAFF_PERMISSION_ROWS + 1;
// D1 enforces a 100-bind-per-statement limit:
// video_custom_answers has 7 columns (10 * 7 = 70 <= 100),
// event_custom_questions has 15 columns (6 * 15 = 90 <= 100).
const GENERAL_ANSWER_DELETE_CHUNK_SIZE = 10;
const GENERAL_QUESTION_DELETE_CHUNK_SIZE = 6;

const UPDATE_FORBIDDEN = "このイベント設定を変更する権限がありません。";
const UPDATE_NOT_FOUND = "イベントが見つかりません。";
const UPDATE_REVISION_CONFLICT =
  "このイベントは別の操作で更新されています。最新状態を確認してから再度保存してください。";
const UPDATE_BUDGET_FAILURE = "イベント更新の原子的処理がD1の上限を超えます。";
const UPDATE_PRECOMMIT_FAILURE = "イベント公開状態の安全な反映準備に失敗しました。";
const UPDATE_MUTATION_FAILURE =
  "イベント更新に失敗しました。状態を再取得してもう一度お試しください。";

const STAGE_REJECT_MESSAGES: Record<string, string> = {
  snapshot_limit: "既存のカスタム質問数が上限を超えているため更新できません。",
  stage_limit: `ステージ・権利確認質問は最大${MAX_STAGE_PERMISSION_QUESTIONS}件です。`,
  duplicate_next_key: "カスタム質問の識別子が重複しています。",
  duplicate_existing_key: "既存のカスタム質問識別子が重複しているため更新できません。",
  answer_limit: "削除対象の回答数が上限を超えているため更新できません。",
  query_budget: UPDATE_BUDGET_FAILURE,
};

function stagePermissionKeyCondition() {
  return sql`(${eventCustomQuestions.question_key} = ${DEFAULT_STAGE_PERMISSION_QUESTION_KEY} OR substr(${eventCustomQuestions.question_key}, 1, ${STAGE_PERMISSION_KEY_PREFIX.length}) = ${STAGE_PERMISSION_KEY_PREFIX})`;
}

/**
 * Convert FormData-shaped JSON records to FormData. Scalar numbers/booleans
 * are accepted strictly for `revision` (matching EventUpdateBodySchema).
 */
function readUpdateForm(body: Record<string, unknown>): FormData | null {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    if (key === "revision" && typeof value === "number" && Number.isFinite(value)) {
      form.append(key, String(value));
      continue;
    }
    const values = Array.isArray(value) ? value : [value];
    if (!values.every((item): item is string => typeof item === "string")) {
      return null;
    }
    for (const item of values) form.append(key, item);
  }
  return form;
}

function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== "string") {
    throw new Error("invalid_event_update_snapshot_json");
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("invalid_event_update_snapshot_array");
  }
  return parsed as T[];
}

function jsonObjectColumns(table: typeof eventCustomQuestions | typeof videoCustomAnswers) {
  const pairs: ReturnType<typeof sql>[] = [];
  for (const [key, column] of Object.entries(getTableColumns(table))) {
    pairs.push(sql`${key}, ${column}`);
  }
  return sql`json_object(${sql.join(pairs, sql`, `)})`;
}

function exactRowCasWhere(
  table: typeof events | typeof eventCustomQuestions | typeof videoCustomAnswers,
  before: Record<string, unknown>,
  keyColumns: readonly string[],
) {
  const keySet = new Set(keyColumns);
  const columns = getTableColumns(table);
  return and(
    ...Object.entries(columns).map(([key, column]) => {
      const value = before[key];
      if (keySet.has(key)) {
        return eq(column, value as string | number);
      }
      if (value === null) return sql`${column} IS NULL`;
      if (column.dataType === "string") {
        return sql`typeof(${column}) = 'text' AND CAST(${column} AS BLOB) = CAST(${value} AS BLOB)`;
      }
      return sql`typeof(${column}) = 'integer' AND ${column} IS ${value}`;
    }),
  );
}

function chunkRows<T>(rows: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += size) {
    chunks.push(rows.slice(i, i + size));
  }
  return chunks;
}

export function buildEventUpdateSuccessBody(
  eventId: string,
  queueStatementCount: number,
): { ok: true; eventId: string; pendingPublicReflection?: true } {
  return {
    ok: true,
    eventId,
    ...(queueStatementCount > 0 ? { pendingPublicReflection: true } : {}),
  };
}

type StaffPermissionSnapshotRow = {
  x_user_id: string;
  permission_preset: string | null;
  custom_permission_keys_json: string | null;
};

type EventUpdateSnapshotRow = {
  event_json: string | null;
  fence_token: string | null;
  fence_state: string | null;
  staff_permissions_json: string;
  stage_questions_json: string;
  stage_answers_json: string;
  general_questions_json: string;
  general_answers_json: string;
};

type EventRow = typeof events.$inferSelect;
type QuestionRow = typeof eventCustomQuestions.$inferSelect;
type AnswerRow = typeof videoCustomAnswers.$inferSelect;

export const eventUpdateRoutes = new Hono<AppEnv>();

// Defense-in-depth: reject anonymous or DB-less requests if mounted without
// the /api/manage mutating guard stack. Non-admin delegated staff are allowed
// and authorized server-side inside the handler.
eventUpdateRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", NO_STORE);
  const user = c.get("user");
  if (!user || !c.get("db")) {
    return c.json({ ok: false, message: "操作する権限がありません。" }, 403);
  }
  await next();
});

eventUpdateRoutes.patch(
  "/:id",
  costGuardMiddleware("manage_event_update"),
  async (c) => {
    c.header("Cache-Control", NO_STORE);
    let incoming: Awaited<ReturnType<typeof readAdminJsonBody>>;
    try {
      incoming = await readAdminJsonBody(c.req.raw);
    } catch {
      return c.json({ ok: false, message: UPDATE_MUTATION_FAILURE }, 503);
    }
    if (incoming.kind === "too_large") {
      return c.json({ ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413);
    }
    if (incoming.kind !== "ok") {
      return c.json({ ok: false, message: "入力エラー" }, 400);
    }

    const idCheck = EventRenameEventIdSchema.safeParse(c.req.param("id") ?? "");
    if (!idCheck.success) {
      return c.json({ ok: false, message: "イベントIDが不正です。" }, 400);
    }
    const routeEventId = idCheck.data;

    const formData = readUpdateForm(incoming.value);
    if (!formData) {
      return c.json({ ok: false, message: "入力エラー" }, 400);
    }
    const parsed = parseEventForm(formData);
    if (!parsed.ok) {
      return c.json({ ok: false, message: parsed.message }, 400);
    }
    const data = parsed.data;
    if (!data.id) {
      return c.json({ ok: false, message: "id が必要です。" }, 400);
    }
    if (data.id !== routeEventId) {
      return c.json({ ok: false, message: "イベントIDが一致しません。" }, 400);
    }

    const db = c.get("db");
    const actor = c.get("user")!;
    const actorUserId = actor.id;
    const isAdmin = actor.role === "admin";
    const includeGeneral = generalCustomQuestionsPresentCore(formData);

    try {
      // Single fused D1 pre-read (#3): event row, visibility fence,
      // delegated staff grants (non-admin only), bounded stage questions &
      // answers, and bounded general questions & answers (only when submitted).
      const staffJsonExpr = isAdmin
        ? sql`'[]'`
        : sql`(
            SELECT json_group_array(json(s.obj)) FROM (
              SELECT json_object(
                'x_user_id', ${eventStaff.x_user_id},
                'permission_preset', ${eventStaff.permission_preset},
                'custom_permission_keys_json', ${eventStaff.custom_permission_keys_json}
              ) AS obj
              FROM ${eventStaff}
              INNER JOIN ${xUserAccountLinks}
                ON ${xUserAccountLinks.x_user_id} = ${eventStaff.x_user_id}
              INNER JOIN ${xUsers}
                ON ${xUsers.id} = ${xUserAccountLinks.x_user_id}
              WHERE ${eventStaff.event_id} = ${routeEventId}
                AND ${xUserAccountLinks.auth_user_id} = ${actorUserId}
                AND ${xUsers.approval_status} = 'approved'
              LIMIT ${DELEGATED_STAFF_PERMISSION_QUERY_LIMIT}
            ) AS s
          )`;

      const stageKeyCond = stagePermissionKeyCondition();
      const stageQuestionsExpr = sql`(
        SELECT json_group_array(json(q.obj)) FROM (
          SELECT ${jsonObjectColumns(eventCustomQuestions)} AS obj
          FROM ${eventCustomQuestions}
          WHERE ${eventCustomQuestions.event_id} = ${routeEventId}
            AND ${stageKeyCond}
          LIMIT ${STAGE_QUESTION_QUERY_LIMIT}
        ) AS q
      )`;
      const stageAnswersExpr = sql`(
        SELECT json_group_array(json(a.obj)) FROM (
          SELECT ${jsonObjectColumns(videoCustomAnswers)} AS obj
          FROM ${videoCustomAnswers}
          WHERE ${videoCustomAnswers.event_id} = ${routeEventId}
            AND ${videoCustomAnswers.question_id} IN (
              SELECT ${eventCustomQuestions.id}
              FROM ${eventCustomQuestions}
              WHERE ${eventCustomQuestions.event_id} = ${routeEventId}
                AND ${stageKeyCond}
            )
          LIMIT ${STAGE_ANSWER_DELETE_QUERY_LIMIT}
        ) AS a
      )`;

      const generalQuestionsExpr = includeGeneral
        ? sql`(
            SELECT json_group_array(json(gq.obj)) FROM (
              SELECT ${jsonObjectColumns(eventCustomQuestions)} AS obj
              FROM ${eventCustomQuestions}
              WHERE ${eventCustomQuestions.event_id} = ${routeEventId}
                AND NOT (${stageKeyCond})
              LIMIT ${STAGE_QUESTION_QUERY_LIMIT}
            ) AS gq
          )`
        : sql`'[]'`;
      const generalAnswersExpr = includeGeneral
        ? sql`(
            SELECT json_group_array(json(ga.obj)) FROM (
              SELECT ${jsonObjectColumns(videoCustomAnswers)} AS obj
              FROM ${videoCustomAnswers}
              WHERE ${videoCustomAnswers.event_id} = ${routeEventId}
                AND ${videoCustomAnswers.question_id} IN (
                  SELECT ${eventCustomQuestions.id}
                  FROM ${eventCustomQuestions}
                  WHERE ${eventCustomQuestions.event_id} = ${routeEventId}
                    AND NOT (${stageKeyCond})
                )
              LIMIT ${STAGE_ANSWER_DELETE_QUERY_LIMIT}
            ) AS ga
          )`
        : sql`'[]'`;

      const eventColumns = Object.entries(getTableColumns(events)).map(
        ([key, column]) => sql`${key}, ${column}`,
      );
      const snapshotRows = await db.all<EventUpdateSnapshotRow>(sql`
        SELECT
          CASE WHEN ${events.id} IS NULL THEN NULL
               ELSE json_object(${sql.join(eventColumns, sql`, `)})
          END AS event_json,
          ${publicVisibilityFences.fence_token} AS fence_token,
          ${publicVisibilityFences.state} AS fence_state,
          ${staffJsonExpr} AS staff_permissions_json,
          ${stageQuestionsExpr} AS stage_questions_json,
          ${stageAnswersExpr} AS stage_answers_json,
          ${generalQuestionsExpr} AS general_questions_json,
          ${generalAnswersExpr} AS general_answers_json
        FROM (SELECT 1 AS anchor) AS base
        LEFT JOIN ${events} ON ${events.id} = ${routeEventId}
        LEFT JOIN ${publicVisibilityFences}
          ON ${publicVisibilityFences.entity_type} = 'event'
         AND ${publicVisibilityFences.entity_id} = ${events.id}
        LIMIT 1
      `);
      const snapshot = snapshotRows[0];
      if (!snapshot) {
        throw new Error("missing_event_update_snapshot");
      }

      // Authorize strictly BEFORE returning 404 or reading/checking revision.
      let permissions;
      const delegatedGrantRows: Array<{
        row: StaffPermissionSnapshotRow;
        sections: ReturnType<typeof delegatedEventEditPermissions>;
      }> = [];
      if (isAdmin) {
        permissions = adminEventEditPermissions();
      } else {
        const staffRows = parseJsonArray<StaffPermissionSnapshotRow>(
          snapshot.staff_permissions_json,
        );
        if (staffRows.length > MAX_DELEGATED_STAFF_PERMISSION_ROWS) {
          return c.json({ ok: false, message: UPDATE_MUTATION_FAILURE }, 503);
        }
        const permissionKeys = new Set<string>();
        for (const row of staffRows) {
          if (!row.permission_preset || typeof row.x_user_id !== "string" || !row.x_user_id) {
            continue;
          }
          const rowKeys = new Set<string>();
          for (const key of resolveStaffPermissionKeys(row)) {
            permissionKeys.add(key);
            rowKeys.add(key);
          }
          const rowSections = delegatedEventEditPermissions(rowKeys);
          if (hasAnyEventEditPermission(rowSections)) {
            delegatedGrantRows.push({ row, sections: rowSections });
          }
        }
        permissions = delegatedEventEditPermissions(permissionKeys);
      }
      if (!hasAnyEventEditPermission(permissions)) {
        return c.json({ ok: false, message: UPDATE_FORBIDDEN }, 403);
      }

      if (snapshot.event_json === null) {
        return c.json({ ok: false, message: UPDATE_NOT_FOUND }, 404);
      }
      const before = JSON.parse(snapshot.event_json) as EventRow;

      // Optimistic-lock revision CAS (CURRENT event-admin.ts:579-591).
      const submittedRevisionRaw = String(formData.get("revision") ?? "").trim();
      const submittedRevision = Number(submittedRevisionRaw);
      if (
        !submittedRevisionRaw ||
        !Number.isSafeInteger(submittedRevision) ||
        submittedRevision !== before.updated_at
      ) {
        return c.json({ ok: false, message: UPDATE_REVISION_CONFLICT }, 409);
      }

      const now = eventArchiveNextRevision(
        before,
        routeEventId,
        Math.floor(Date.now() / 1000),
      );
      if (now === null) {
        return c.json({ ok: false, message: UPDATE_MUTATION_FAILURE }, 500);
      }

      let observedFence: {
        fence_token: string;
        state: "blocked" | "release_pending" | "released";
      } | null = null;
      if (snapshot.fence_token !== null || snapshot.fence_state !== null) {
        if (
          typeof snapshot.fence_token !== "string" ||
          !snapshot.fence_token ||
          (snapshot.fence_state !== "blocked" &&
            snapshot.fence_state !== "release_pending" &&
            snapshot.fence_state !== "released")
        ) {
          throw new Error("invalid_event_update_fence_snapshot");
        }
        observedFence = {
          fence_token: snapshot.fence_token,
          state: snapshot.fence_state,
        };
      }

      const built = buildEventUpdatePayload({
        data,
        before,
        formData,
        permissions,
        now,
      });
      const after = { ...before, ...built.payload } as EventRow;

      const visibilityTransition = await planEventVisibilityTransition({
        db,
        eventId: routeEventId,
        previousStatus: before.visibility_status,
        nextStatus: after.visibility_status,
        actorUserId,
        reason: "event_visibility_update",
        now,
        observedFence,
      });

      const baseMutations: BatchItem<"sqlite">[] = [
        db
          .update(events)
          .set(built.payload)
          .where(exactRowCasWhere(events, before, ["id"])),
        ...visibilityTransition.mutationStatements,
      ];
      const baseExpected: number[] = [
        1,
        ...visibilityTransition.expectedMutationChanges.map((v) => v ?? 0),
      ];
      const baseAudits: WriteAuditLogInput[] = [
        {
          table_name: "events",
          target_id: routeEventId,
          operation: "UPDATE",
          before,
          after,
          actor_user_id: actorUserId,
          retention_class: "normal",
          strict: true,
        },
      ];

      // Read caller D1 count from the meter (#954/#901 seam); fallback to
      // conservative reserve if mounted without d1QueryMeterMiddleware.
      const callerQueryCount =
        getRequestExecutedD1Reads(c) ?? D1_RESERVED_CALLER_QUERIES;

      let stagePlan:
        | Extract<ReturnType<typeof buildStageQuestionD1MutationBatch>, { ok: true }>
        | null = null;

      if (permissions.questions && built.videoFormSettingsJson != null) {
        const existingStage = parseJsonArray<QuestionRow>(
          snapshot.stage_questions_json,
        );
        if (existingStage.length > MAX_EVENT_CUSTOM_QUESTIONS) {
          return c.json(
            { ok: false, message: STAGE_REJECT_MESSAGES.snapshot_limit },
            409,
          );
        }
        const nextStage = buildEventCreateStageQuestionRows({
          eventId: routeEventId,
          fields: resolveStagePermissionFieldsFromJson([
            built.videoFormSettingsJson,
          ]),
          now,
          createId: () => generateId("ecq"),
        });
        const nextStageKeys = new Set(nextStage.map((r) => r.question_key));
        const obsoleteStageIds = existingStage
          .filter((r) => !nextStageKeys.has(r.question_key))
          .map((r) => r.id);

        let deletedStageAnswers: AnswerRow[] = [];
        if (obsoleteStageIds.length > 0) {
          const allStageAnswers = parseJsonArray<AnswerRow>(
            snapshot.stage_answers_json,
          );
          if (allStageAnswers.length > MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS) {
            // Narrow fallback only when retained+obsolete exceeded 20 rows.
            deletedStageAnswers = await db
              .select()
              .from(videoCustomAnswers)
              .where(inArray(videoCustomAnswers.question_id, obsoleteStageIds))
              .limit(STAGE_ANSWER_DELETE_QUERY_LIMIT);
          } else {
            const obsoleteSet = new Set(obsoleteStageIds);
            deletedStageAnswers = allStageAnswers.filter((a) =>
              obsoleteSet.has(a.question_id),
            );
          }
          if (deletedStageAnswers.length > MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS) {
            return c.json(
              { ok: false, message: STAGE_REJECT_MESSAGES.answer_limit },
              409,
            );
          }
        }

        const builtStage = buildStageQuestionD1MutationBatch({
          db,
          eventId: routeEventId,
          existing: existingStage,
          next: nextStage,
          deletedAnswers: deletedStageAnswers,
          actorUserId,
          callerQueryCount: getRequestExecutedD1Reads(c) ?? D1_RESERVED_CALLER_QUERIES,
        });
        if (!builtStage.ok) {
          const status =
            builtStage.reason === "stage_limit" ||
            builtStage.reason === "duplicate_next_key"
              ? 400
              : 409;
          return c.json(
            {
              ok: false,
              message:
                STAGE_REJECT_MESSAGES[builtStage.reason] ??
                UPDATE_MUTATION_FAILURE,
            },
            status,
          );
        }
        stagePlan = builtStage;
      }

      if (permissions.questions && includeGeneral) {
        const existingGeneral = parseJsonArray<QuestionRow>(
          snapshot.general_questions_json,
        );
        if (existingGeneral.length > MAX_EVENT_CUSTOM_QUESTIONS) {
          return c.json(
            { ok: false, message: STAGE_REJECT_MESSAGES.snapshot_limit },
            409,
          );
        }
        const plannedGeneral = plannedGeneralQuestionsFromDraftsCore({
          eventId: routeEventId,
          drafts: readGeneralCustomQuestionsFromFormDataCore(formData, {
            parseQuestionType: parseGeneralQuestionType,
            normalizeOptionList: normalizeGeneralQuestionOptions,
            isStagePermissionQuestionKey,
          }),
          now,
          createId: () => generateId("ecq"),
        });
        if (!plannedGeneral.ok) {
          return c.json({ ok: false, message: plannedGeneral.message }, 400);
        }
        const generalCap = resolveGeneralCustomQuestionCap({
          existingCount: existingGeneral.length,
          templateCount: 0,
        });
        if (plannedGeneral.rows.length > generalCap) {
          return c.json(
            { ok: false, message: `カスタム質問は最大${generalCap}件です。` },
            400,
          );
        }
        if (
          plannedGeneral.rows.length + MAX_STAGE_PERMISSION_QUESTIONS >
          MAX_EVENT_CUSTOM_QUESTIONS
        ) {
          return c.json(
            {
              ok: false,
              message: `カスタム質問はステージ質問を含めて最大${MAX_EVENT_CUSTOM_QUESTIONS}件です。`,
            },
            400,
          );
        }
        const generalDiff = planStageQuestionDiff(
          existingGeneral,
          plannedGeneral.rows,
        );
        if (!generalDiff.ok) {
          return c.json(
            {
              ok: false,
              message:
                STAGE_REJECT_MESSAGES[generalDiff.reason] ??
                UPDATE_MUTATION_FAILURE,
            },
            409,
          );
        }
        const obsoleteGeneralIds = generalDiff.obsolete.map((r) => r.id);
        let deletedGeneralAnswers: AnswerRow[] = [];
        if (obsoleteGeneralIds.length > 0) {
          const allGeneralAnswers = parseJsonArray<AnswerRow>(
            snapshot.general_answers_json,
          );
          if (allGeneralAnswers.length > MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS) {
            deletedGeneralAnswers = await db
              .select()
              .from(videoCustomAnswers)
              .where(inArray(videoCustomAnswers.question_id, obsoleteGeneralIds))
              .limit(STAGE_ANSWER_DELETE_QUERY_LIMIT);
          } else {
            const obsoleteSet = new Set(obsoleteGeneralIds);
            deletedGeneralAnswers = allGeneralAnswers.filter((a) =>
              obsoleteSet.has(a.question_id),
            );
          }
          if (deletedGeneralAnswers.length > MAX_EVENT_CUSTOM_ANSWER_DELETE_ROWS) {
            return c.json(
              { ok: false, message: STAGE_REJECT_MESSAGES.answer_limit },
              409,
            );
          }
        }
        if (deletedGeneralAnswers.length > 0) {
          const answerDeleteChunks = chunkRows(
            deletedGeneralAnswers,
            GENERAL_ANSWER_DELETE_CHUNK_SIZE,
          );
          baseMutations.push(
            ...answerDeleteChunks.map((chunk) =>
              db.delete(videoCustomAnswers).where(
                or(
                  ...chunk.map((answer) =>
                    exactRowCasWhere(videoCustomAnswers, answer, [
                      "video_id",
                      "event_id",
                      "question_id",
                    ]),
                  ),
                ),
              ),
            ),
          );
          baseExpected.push(...answerDeleteChunks.map((chunk) => chunk.length));
          baseAudits.push(
            ...deletedGeneralAnswers.map((answer) => ({
              table_name: "video_custom_answers",
              target_id: `${answer.video_id}:${answer.event_id}:${answer.question_id}`,
              operation: "DELETE" as const,
              before: answer,
              after: null,
              actor_user_id: actorUserId,
              context: "event-update:removed-custom-question-answer",
              retention_class: "normal" as const,
              strict: true,
            })),
          );
        }
        if (generalDiff.obsolete.length > 0) {
          const questionDeleteChunks = chunkRows(
            generalDiff.obsolete,
            GENERAL_QUESTION_DELETE_CHUNK_SIZE,
          );
          baseMutations.push(
            ...questionDeleteChunks.map((chunk) =>
              db.delete(eventCustomQuestions).where(
                or(
                  ...chunk.map((row) =>
                    exactRowCasWhere(eventCustomQuestions, row, ["id"]),
                  ),
                ),
              ),
            ),
          );
          baseExpected.push(...questionDeleteChunks.map((chunk) => chunk.length));
          baseAudits.push(
            ...generalDiff.obsolete.map((row) => ({
              table_name: "event_custom_questions",
              target_id: row.id,
              operation: "DELETE" as const,
              before: row,
              after: null,
              actor_user_id: actorUserId,
              context: "event-update:removed-custom-question",
              retention_class: "normal" as const,
              strict: true,
            })),
          );
        }
        for (const { before: qBefore, replacement } of generalDiff.changed) {
          const {
            id: _id,
            event_id: _eventId,
            created_at: _createdAt,
            ...updateValues
          } = replacement;
          const qAfter = {
            ...qBefore,
            ...replacement,
            id: qBefore.id,
            created_at: qBefore.created_at,
          };
          baseMutations.push(
            db
              .update(eventCustomQuestions)
              .set(updateValues)
              .where(exactRowCasWhere(eventCustomQuestions, qBefore, ["id"])),
          );
          baseExpected.push(1);
          baseAudits.push({
            table_name: "event_custom_questions",
            target_id: qBefore.id,
            operation: "UPDATE",
            before: qBefore,
            after: qAfter,
            actor_user_id: actorUserId,
            context: "event-update:custom-question",
            retention_class: "normal",
            strict: true,
          });
        }
        if (generalDiff.inserted.length > 0) {
          const insertChunks = chunkRows(
            generalDiff.inserted,
            STAGE_QUESTION_INSERT_CHUNK_SIZE,
          );
          baseMutations.push(
            ...insertChunks.map((chunk) =>
              db.insert(eventCustomQuestions).values(chunk),
            ),
          );
          baseExpected.push(...insertChunks.map((chunk) => chunk.length));
          baseAudits.push(
            ...generalDiff.inserted.map((row) => ({
              table_name: "event_custom_questions",
              target_id: row.id,
              operation: "CREATE" as const,
              before: null,
              after: row,
              actor_user_id: actorUserId,
              context: "event-update:custom-question",
              retention_class: "normal" as const,
              strict: true,
            })),
          );
        }
      }

      const queue = await buildEventChangeQueueBatch(db, {
        eventId: routeEventId,
        reason: visibilityTransition.fenceToken
          ? "event_visibility_update"
          : "event_settings_update",
        requestedByUserId: actorUserId,
        priority: visibilityTransition.fenceToken ? "high" : undefined,
      });

      const finalCallerQueryCount =
        getRequestExecutedD1Reads(c) ?? callerQueryCount;
      const preloaded = auditPreloaded(c);

      let finalMutations = [...baseMutations, ...queue.statements];
      let finalExpected = [...baseExpected, ...queue.expectedChanges];
      let finalAudits = baseAudits;
      let postMutationAssertions: readonly BatchItem<"sqlite">[] | undefined;

      if (stagePlan) {
        const combined = combineEventStageD1MutationBatch({
          base: {
            mutationStatements: baseMutations,
            expectedMutationChanges: baseExpected,
            audits: baseAudits,
            preloaded,
          },
          stage: stagePlan,
          callerQueryCount: finalCallerQueryCount,
        });
        if (!combined.ok) {
          return c.json({ ok: false, message: UPDATE_BUDGET_FAILURE }, 409);
        }
        finalMutations = [...combined.plan.mutationStatements, ...queue.statements];
        const combinedExpected = Array.isArray(combined.plan.expectedMutationChanges)
          ? combined.plan.expectedMutationChanges.map((v) => v ?? 0)
          : [];
        finalExpected = [...combinedExpected, ...queue.expectedChanges];
        finalAudits = [...combined.plan.audits];
        postMutationAssertions = combined.plan.postMutationAssertions;
      }

      // Commit-time authority verification for non-admin delegated staff:
      // re-assert every granting event_staff + approved X-link row inside the
      // atomic D1 batch before any mutation executes (closes pre-read TOCTOU).
      let preMutationAssertions: BatchItem<"sqlite">[] | undefined;
      if (!isAdmin) {
        const requiredRowsByXUser = new Map<string, StaffPermissionSnapshotRow>();
        const sectionsToVerify = built.updatedSections;
        for (const section of sectionsToVerify) {
          const grant = delegatedGrantRows.find((entry) => entry.sections[section]);
          if (grant) {
            requiredRowsByXUser.set(grant.row.x_user_id, grant.row);
          }
        }
        if (requiredRowsByXUser.size === 0 && delegatedGrantRows.length > 0) {
          requiredRowsByXUser.set(
            delegatedGrantRows[0].row.x_user_id,
            delegatedGrantRows[0].row,
          );
        }
        const authorityChecks = [...requiredRowsByXUser.values()].map((grantRow) => {
          const customKeysCond =
            grantRow.custom_permission_keys_json === null
              ? sql`${eventStaff.custom_permission_keys_json} IS NULL`
              : sql`typeof(${eventStaff.custom_permission_keys_json}) = 'text' AND CAST(${eventStaff.custom_permission_keys_json} AS BLOB) = CAST(${grantRow.custom_permission_keys_json} AS BLOB)`;
          return sql`EXISTS (
            SELECT 1
            FROM ${eventStaff}
            INNER JOIN ${xUserAccountLinks}
              ON ${xUserAccountLinks.x_user_id} = ${eventStaff.x_user_id}
            INNER JOIN ${xUsers}
              ON ${xUsers.id} = ${xUserAccountLinks.x_user_id}
            WHERE ${eventStaff.event_id} = ${routeEventId}
              AND ${eventStaff.x_user_id} = ${grantRow.x_user_id}
              AND ${xUserAccountLinks.auth_user_id} = ${actorUserId}
              AND ${xUsers.approval_status} = 'approved'
              AND typeof(${eventStaff.permission_preset}) = 'text'
              AND CAST(${eventStaff.permission_preset} AS BLOB) = CAST(${grantRow.permission_preset} AS BLOB)
              AND ${customKeysCond}
          )`;
        });
        preMutationAssertions = [
          db.run(assertCondition(sql.join(authorityChecks, sql` AND `))),
        ];
      }

      // Enforce D1 budget strictly BEFORE any externally visible R2 write,
      // sharing the exact preload validation and read count used at commit.
      const budget = planAtomicAuditMutationBudget({
        mutationStatements: finalMutations,
        expectedMutationChanges: finalExpected,
        preMutationAssertions,
        postMutationAssertions,
        audits: finalAudits,
        callerQueryCount: finalCallerQueryCount,
        preloaded,
      });
      if (!budget.withinLimit) {
        return c.json({ ok: false, message: UPDATE_BUDGET_FAILURE }, 409);
      }

      let d1CommitStarted = false;
      const host = createEventVisibilityFenceHost(c.env);
      try {
        await runEventWriteBehindVisibilityFence({
          eventId: routeEventId,
          fenceToken: visibilityTransition.fenceToken,
          reason: "event_visibility_update",
          visibilityHost: host,
          reusesFenceToken:
            observedFence?.fence_token === visibilityTransition.fenceToken,
          compensateOnFailure: async (compensationHost) => {
            if (!visibilityTransition.fenceToken) return;
            await compensateEventVisibilityFenceOnD1Failure(
              db,
              {
                eventId: routeEventId,
                fenceToken: visibilityTransition.fenceToken,
                allowNonPublicRollback:
                  !visibilityTransition.depublicizedFromPublic,
              },
              compensationHost,
            );
          },
          commit: async () => {
            d1CommitStarted = true;
            await mutateWithAudit(db, {
              mutationStatements: finalMutations,
              expectedMutationChanges: finalExpected,
              preMutationAssertions,
              postMutationAssertions,
              audits: finalAudits,
              preloaded,
              callerQueryCount: finalCallerQueryCount,
              // D-0603-1: Hono intentionally sends zero Queue wakes.
            });
          },
        });
      } catch {
        try {
          console.error(
            d1CommitStarted
              ? "[MIG-0652] EVENT_UPDATE_COMMIT_FAILED"
              : "[MIG-0652] EVENT_UPDATE_PRECOMMIT_FAILED",
          );
        } catch { /* best effort */ }
        return c.json(
          {
            ok: false,
            message: d1CommitStarted
              ? UPDATE_MUTATION_FAILURE
              : UPDATE_PRECOMMIT_FAILURE,
          },
          d1CommitStarted ? 500 : 503,
        );
      }

      // Post-commit best-effort Cache API invalidation (Next revalidatePath omitted).
      try {
        const cacheHost = createEventPostCommitCacheHost();
        if (
          visibilityTransition.fenceToken ||
          built.updatedSections.includes("basic")
        ) {
          await cacheHost.invalidatePublicJson(routeEventId);
        }
        if (
          visibilityTransition.fenceToken ||
          after.visibility_status !== "public"
        ) {
          await cacheHost.invalidateExport(routeEventId);
        }
      } catch {
        try {
          console.warn("[MIG-0652] EVENT_UPDATE_CACHE_INVALIDATION_FAILED");
        } catch { /* commit already succeeded */ }
      }

      return c.json(
        buildEventUpdateSuccessBody(routeEventId, queue.statements.length),
        200,
      );
    } catch {
      try {
        console.error("[MIG-0652] EVENT_UPDATE_FAILED");
      } catch { /* preserve redacted failure */ }
      return c.json({ ok: false, message: UPDATE_MUTATION_FAILURE }, 500);
    }
  },
);
