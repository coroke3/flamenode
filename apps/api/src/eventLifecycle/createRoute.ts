/**
 * MIG-0652 U03 / SA-022: unmounted event-create candidate for new IDs.
 * CURRENT: src/lib/actions/event-admin.ts#createEvent.
 *
 * The existing admin parent must supply Origin -> session -> admin writeGuard
 * -> dbMiddleware exactly once. This router is exercised only in local tests;
 * it is not registered in app.ts or routes/events/index.ts. Rename-tombstone
 * reuse still needs its own R2 precommit/compensation path and fails closed.
 */
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { events, eventTemplates, publicVisibilityFences, users, xUserAccountLinks, xUsers } from "@flamenode/db/schema";
import {
  buildEventCreateFields, buildEventCreateOwnerStaffRow,
  buildEventCreateStageQuestionRows, buildEventCreateTemplateQuestionRows,
  generalCustomQuestionsPresentCore, readGeneralCustomQuestionsFromFormDataCore,
  parseGeneralQuestionType, normalizeGeneralQuestionOptions,
  plannedGeneralQuestionsFromDraftsCore, planEventCreateQuestionBatch,
} from "@flamenode/domain/event";
import { EVENT_ID_PATTERN, parseEventForm, resolveSubmittedEventVisibility, buildVideoFormSettingsJson } from "@flamenode/domain/event/form";
import { parseEventTemplateSnapshot, type EventTemplateSnapshot } from "@flamenode/domain/eventTemplates";
import { serializeRequiredVideoFieldsFromForm } from "@flamenode/domain/video";
import { isStagePermissionQuestionKey, resolveStagePermissionFieldsFromJson } from "@flamenode/domain/video/formSettings";
import { normalizeXId } from "@flamenode/domain/xid";
import { getRequestExecutedD1Reads } from "../middleware/d1QueryMeter.ts";
import { generateId } from "@flamenode/server-core/id";
import { mutateWithAudit } from "@flamenode/server-core/audit/mutate";
import { buildEventChangeQueueBatch } from "@flamenode/server-core/staticRebuild/hooks";
import type { AppEnv } from "../env.ts";
import { costGuardMiddleware } from "../middleware/costGuard.ts";
import { auditPreloaded, BODY_TOO_LARGE_MESSAGE, readAdminJsonBody } from "../routes/admin/body.ts";
import { planEventCreateAtomicWrite } from "./createMutationPlan.ts";

const CREATE_FAILURE = "イベント作成に失敗しました。状態を再取得してもう一度お試しください。";
const ACTIVE_X_REQUIRED = "イベント作成には承認済みの Active X ID が必要です。";
const LINKED_X_REQUIRED = "イベント作成には認証ユーザーへ紐付いた X 名義が必要です。";
const TOMBSTONE_UNAVAILABLE = "このイベントIDは旧URLの公開データ削除中です。削除完了後に再試行してください。";

/** JSON carries text FormData values; repeated controls use ordered arrays. */
function readCreateForm(body: Record<string, unknown>): FormData | null {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    const values = Array.isArray(value) ? value : [value];
    if (!values.every((item): item is string => typeof item === "string")) return null;
    for (const item of values) form.append(key, item);
  }
  return form;
}

const UTF8_ENCODER = new TextEncoder();

function utf8ToUpperHex(value: string): string {
  const bytes = UTF8_ENCODER.encode(value);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0").toUpperCase();
  }
  return hex;
}

type CreateAdmissionRow = {
  duplicate: number;
  rename_tombstone: number;
  template_present: number;
  template_settings: string | null;
  persisted_active_x_user_id: string | null;
  persisted_active_x_type: string;
  persisted_active_x_hex: string;
  linked_x_user_id: string | null;
  linked_x_user_id_type: string;
  linked_x_user_id_hex: string;
  linked_approval_status: string | null;
  linked_display_name: string | null;
  linked_display_name_type: string;
  linked_display_name_hex: string;
};

/**
 * CURRENT getCurrentUser resolves normalized/sole-approved linked identities,
 * then createEvent trims that raw ID and performs an exact approved-link lookup.
 * Keep that order and first-row alias behavior without SQL lower()/trim().
 * Exact stored-ID equality is verified against SQLite typeof() + hex(CAST AS BLOB)
 * witnesses from the fused admission read so driver-decoded legacy strings can
 * never spoof an exact stored-byte match.
 */
function resolveCreateOwnerFromAdmission(rows: readonly CreateAdmissionRow[]) {
  const persistedActiveXUserId = rows[0]?.persisted_active_x_user_id ?? null;
  const linkedIds = new Map<string, string>();
  for (const row of rows) {
    if (row.linked_approval_status !== "approved" || row.linked_x_user_id === null) continue;
    const normalized = normalizeXId(row.linked_x_user_id);
    if (normalized && !linkedIds.has(normalized)) linkedIds.set(normalized, row.linked_x_user_id);
  }
  const normalizedCurrent = normalizeXId(persistedActiveXUserId);
  const resolved = linkedIds.get(normalizedCurrent) ??
    (linkedIds.size === 1 ? linkedIds.values().next().value : null);
  const activeXUserId = resolved?.trim() || null;
  if (!activeXUserId) return { ok: false as const, message: ACTIVE_X_REQUIRED };

  const targetHex = utf8ToUpperHex(activeXUserId);
  const selected = rows.find((row) =>
    row.linked_approval_status === "approved" &&
    row.linked_x_user_id === activeXUserId &&
    row.linked_x_user_id_type === "text" &&
    row.linked_x_user_id_hex === targetHex &&
    typeof row.linked_display_name === "string"
  );
  if (!selected || selected.linked_x_user_id === null || selected.linked_display_name === null) {
    return { ok: false as const, message: LINKED_X_REQUIRED };
  }
  return {
    ok: true as const,
    // Storage witnesses preserve NULL/type/bytes even if a driver decodes a
    // legacy NUL-containing value differently. Only decoded CURRENT fields
    // become the new owner row and audit payload.
    persistedActiveX: {
      type: rows[0]!.persisted_active_x_type,
      hex: rows[0]!.persisted_active_x_hex,
    },
    displayName: {
      type: selected.linked_display_name_type,
      hex: selected.linked_display_name_hex,
    },
    identity: {
      x_user_id: selected.linked_x_user_id,
      display_name: selected.linked_display_name,
    },
  };
}

export const eventCreateRoutes = new Hono<AppEnv>();
eventCreateRoutes.use("*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  const user = c.get("user");
  if (!user || user.role !== "admin" || !c.get("db")) {
    return c.json({ ok: false, message: "操作する権限がありません。" }, 403);
  }
  await next();
});

// The longer handler intentionally follows CURRENT's validation/effect order;
// no generic CRUD dispatcher or independently committing mutation is involved.
eventCreateRoutes.post("/", costGuardMiddleware("admin_event_create"), async (c) => {
  // Stream read and form conversion failures belong to the same fixed
  // private response boundary as provider failures. Keep normal validation
  // returns and their order; no event read or mutation precedes them.
  try {
    const incoming = await readAdminJsonBody(c.req.raw);
    if (incoming.kind === "too_large") {
      return c.json({ ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413);
    }
    if (incoming.kind !== "ok") return c.json({ ok: false, message: "入力エラー" }, 400);
    const formData = readCreateForm(incoming.value);
    if (!formData) return c.json({ ok: false, message: "入力エラー" }, 400);
    const parsed = parseEventForm(formData);
    if (!parsed.ok) return c.json(parsed, 400);
    const data = parsed.data;
    const id = data.id?.trim() || generateId("ev");
    if (!EVENT_ID_PATTERN.test(id)) {
      return c.json({ ok: false, message: "イベントIDは64文字以内で、英数字・_・-のみ使用できます。" }, 400);
    }

    const db = c.get("db");
    const actorUserId = c.get("user")!.id;
    const now = Math.floor(Date.now() / 1000);
    let templateSnapshot: EventTemplateSnapshot | null = null;
    const templateId = data.template_id?.trim();
    // Fuse the optional template lookup with the existing one-row ID
    // admission query. An unrequested template does not access that table.
    // Keep an explicit presence flag: a missing row is not an invalid
    // existing template. Apply CURRENT's template validation before ID
    // denial, then retain duplicate/owner/question/tombstone precedence.
    const templateProjection = templateId
      ? sql`COALESCE(t.template_present, 0) AS template_present, t.template_settings`
      : sql`0 AS template_present, NULL AS template_settings`;
    const templateJoin = templateId
      ? sql`LEFT JOIN (
          SELECT 1 AS template_present, ${eventTemplates.settings_json} AS template_settings
          FROM ${eventTemplates} WHERE ${eventTemplates.id} = ${templateId} LIMIT 1
        ) AS t ON 1 = 1`
      : sql``;
    // Fuse ID admission, optional template lookup, and actor Active-X owner
    // resolution into a single D1 read so normal CREATE uses <= 3 pre-reads
    // (session + writeGuard + admission). The INSERT uniqueness constraint and
    // atomic CAS/tombstone preMutationAssertion still fence races at commit.
    const admissionRows = await db.all<CreateAdmissionRow>(sql`
      WITH event_create_id AS (
        SELECT EXISTS (SELECT 1 FROM ${events} WHERE ${events.id} = ${id} LIMIT 1) AS duplicate
      ),
      admission_base AS (
        SELECT duplicate,
          CASE WHEN duplicate = 1 THEN 0 ELSE EXISTS (
            SELECT 1 FROM ${publicVisibilityFences}
            WHERE ${publicVisibilityFences.entity_type} = 'event'
              AND ${publicVisibilityFences.entity_id} = ${id}
              AND ${publicVisibilityFences.state} = 'blocked'
              AND ${publicVisibilityFences.reason} = 'event_id_rename_old_cleanup'
            LIMIT 1
          ) END AS rename_tombstone,
          ${templateProjection}
        FROM event_create_id ${templateJoin} LIMIT 1
      )
      SELECT
        admission_base.duplicate AS duplicate,
        admission_base.rename_tombstone AS rename_tombstone,
        admission_base.template_present AS template_present,
        admission_base.template_settings AS template_settings,
        ${users.active_x_user_id} AS persisted_active_x_user_id,
        typeof(${users.active_x_user_id}) AS persisted_active_x_type,
        hex(CAST(${users.active_x_user_id} AS BLOB)) AS persisted_active_x_hex,
        ${xUserAccountLinks.x_user_id} AS linked_x_user_id,
        typeof(${xUserAccountLinks.x_user_id}) AS linked_x_user_id_type,
        hex(CAST(${xUserAccountLinks.x_user_id} AS BLOB)) AS linked_x_user_id_hex,
        ${xUsers.approval_status} AS linked_approval_status,
        ${xUsers.x_name} AS linked_display_name,
        typeof(${xUsers.x_name}) AS linked_display_name_type,
        hex(CAST(${xUsers.x_name} AS BLOB)) AS linked_display_name_hex
      FROM admission_base
      LEFT JOIN ${users} ON ${users.id} = ${actorUserId}
      LEFT JOIN ${xUserAccountLinks} ON ${xUserAccountLinks.auth_user_id} = ${users.id}
      LEFT JOIN ${xUsers} ON ${xUsers.id} = ${xUserAccountLinks.x_user_id}
    `);
    const idState = admissionRows[0];
    if (!idState ||
        (idState.duplicate !== 0 && idState.duplicate !== 1) ||
        (idState.rename_tombstone !== 0 && idState.rename_tombstone !== 1) ||
        (idState.duplicate === 1 && idState.rename_tombstone !== 0) ||
        (idState.template_present !== 0 && idState.template_present !== 1) ||
        (idState.template_present === 0 && idState.template_settings !== null) ||
        (!templateId && idState.template_present !== 0)) {
      throw new Error("invalid_event_create_id_state");
    }
    if (templateId) {
      if (idState.template_present === 0) {
        return c.json({ ok: false, message: "指定したテンプレートが見つかりません。" }, 400);
      }
      templateSnapshot = typeof idState.template_settings === "string"
        ? parseEventTemplateSnapshot(idState.template_settings) : null;
      if (!templateSnapshot) return c.json({ ok: false, message: "テンプレートの設定データが不正です。" }, 400);
    }
    if (idState.duplicate === 1) return c.json({ ok: false, message: `ID「${id}」は既に存在します。` }, 409);
    const renameTombstone = idState.rename_tombstone === 1;
    const owner = resolveCreateOwnerFromAdmission(admissionRows);
    if (!owner.ok) return c.json({ ok: false, message: owner.message }, 400);

    const eventRow = buildEventCreateFields({
      id, data, now, templateSnapshot,
      visibilityStatus: resolveSubmittedEventVisibility(data),
      requiredVideoFieldsJson: serializeRequiredVideoFieldsFromForm(formData),
    });
    const ownerRow = buildEventCreateOwnerStaffRow({
      staffId: generateId("es"), eventId: id, actorUserId,
      verifiedOwnerIdentity: owner.identity, now,
    });
    const templateGeneralQuestions = buildEventCreateTemplateQuestionRows({
      eventId: id, templateSnapshot, now,
      createId: () => generateId("ecq"), isStagePermissionQuestionKey,
    });
    const questions = planEventCreateQuestionBatch({
      templateGeneralQuestions,
      submittedGeneral: generalCustomQuestionsPresentCore(formData)
        ? {
            present: true,
            planned: plannedGeneralQuestionsFromDraftsCore({
              eventId: id, now, createId: () => generateId("ecq"),
              drafts: readGeneralCustomQuestionsFromFormDataCore(formData, {
                parseQuestionType: parseGeneralQuestionType,
                normalizeOptionList: normalizeGeneralQuestionOptions,
                isStagePermissionQuestionKey,
              }),
            }),
          }
        : { present: false },
      stageQuestions: buildEventCreateStageQuestionRows({
        eventId: id, now, createId: () => generateId("ecq"),
        fields: resolveStagePermissionFieldsFromJson([buildVideoFormSettingsJson(formData)]),
      }),
    });
    if (!questions.ok) return c.json(questions, 400);
    // No R2 operation or tombstone deletion is legal in this bounded candidate.
    if (renameTombstone) return c.json({ ok: false, message: TOMBSTONE_UNAVAILABLE }, 503);

    const queue = await buildEventChangeQueueBatch(db, {
      eventId: id, reason: "event_create", requestedByUserId: actorUserId, priority: "high",
    });
    const plan = planEventCreateAtomicWrite({
      db, eventRow, ownerRow, questionRows: questions.questions, questionChunks: questions.chunks,
      queue, actorUserId, ownerSnapshot: owner,
      hasRenameTombstone: false, preloaded: auditPreloaded(c),
      // Prefer the request-local executed-read meter (#954 / #901 seam);
      // fallback reserves session + writeGuard + 2 fallback + 1 fused admission.
      callerQueryCount: getRequestExecutedD1Reads(c) ?? 5,
    });
    if (!plan.ok) return c.json({ ok: false, message: plan.message }, 409);
    await mutateWithAudit(db, plan);
    // D-0603-1: retain the atomic Queue rows with zero Hono wake calls.
    // CURRENT CREATE's post-commit effects are Next-only path revalidation.
    return c.json({
      ok: true, eventId: id,
      ...(queue.statements.length > 0 ? { pendingPublicReflection: true } : {}),
    }, 200);
  } catch {
    // Diagnostics are best effort; a failing log sink must not replace the
    // redacted failure receipt or escape into the parent error handler.
    try { console.error("[MIG-0652] EVENT_CREATE_FAILED"); } catch { /* best effort */ }
    return c.json({ ok: false, message: CREATE_FAILURE }, 500);
  }
});
