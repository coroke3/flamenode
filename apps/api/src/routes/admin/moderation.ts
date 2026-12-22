import {
  monotonicVideoUpdatedAt,
  planVideoVisibilityFence,
  validateVideoPublicEligibility,
} from "@flamenode/domain/video";
/**
 * MIG-0729 / SA-043: Hono admin moderation case write route (`POST /api/admin/moderation/cases`).
 *
 * Integration boundary with PR #523 (MIG-0603):
 * - Commit-time duplicate-open protection uses the shared `@flamenode/server-core/moderation/openCases`
 *   primitive (`buildInsertOpenModerationCaseStatement`, `WHERE NOT EXISTS` + `expectedChanges: [1]`),
 *   matching `#523`'s `planAdminModerationCreate`.
 * - Once `#523` merges to `main`, this route will delegate preflight/planning to
 *   `@flamenode/server-core/moderation/adminCaseMutation` and connect post-commit R2 manifest CAS /
 *   cache invalidation / notification outbox via `videoTransitionHost.ts` (Queue wake suppressed per D-13-41).
 *   Until then, `pendingPublicReflection: true` signals that post-commit public reflection is pending `#523`.
 */
import { mutateWithAudit } from "@flamenode/server-core/audit/mutate";
import { generateId } from "@flamenode/server-core/id";
import {
  buildInsertOpenModerationCaseStatement,
  type ModerationCaseRow,
} from "@flamenode/server-core/moderation/openCases";
import { sql } from "@flamenode/server-core/sql";
import { Hono } from "hono";
import type { AppEnv } from "../../env.ts";
import { beginAdminVideoOperation } from "../../lib/adminVideoOperationBarrier.ts";
import { MAX_SINGLE_ROW_LIMIT } from "../../lib/limits.ts";
import { costGuardMiddleware } from "../../middleware/costGuard.ts";
import { onlyMutating } from "../../middleware/writeOrigin.ts";
import { auditPreloaded, BODY_TOO_LARGE_MESSAGE, readAdminJsonBody } from "./body.ts";

const ALLOWED_CASE_TYPES = new Set<string>(["rights", "duplicate", "void", "x_reapply", "operator"]);

const MUTATION_CONFLICT_MESSAGE_RE = /malformed JSON|UNIQUE constraint failed/i;
const MUTATION_CONFLICT_CODES = new Set(["CONFLICT", "MUTATION_CONFLICT", "SQLITE_CONSTRAINT_UNIQUE"]);

function readErrorProp(error: Error, key: string): unknown {
  try {
    return (error as unknown as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function hasConflictMetadata(error: Error): boolean {
  if (readErrorProp(error, "status") === 409) return true;
  const code = readErrorProp(error, "code");
  if (typeof code === "string" && MUTATION_CONFLICT_CODES.has(code.toUpperCase())) return true;
  const reason = readErrorProp(error, "reason");
  if (typeof reason === "string" && reason.toLowerCase() === "conflict") return true;
  return false;
}

/**
 * Narrow 409 Conflict classification to genuine commit-time concurrency/CAS/uniqueness conflicts:
 * - D1 `assertChanges()` (`json_extract` on invalid JSON -> `malformed JSON`) or `UNIQUE constraint failed`
 *   on the error or its `cause` (including conflict-wrapped `AuditMutationError`), or
 * - explicit conflict metadata (`status: 409`, `code: "CONFLICT" | "MUTATION_CONFLICT" | "SQLITE_CONSTRAINT_UNIQUE"`, `reason: "conflict"`).
 * Non-conflict `AuditMutationError`s (e.g. D1 bind-limit / query-budget / audit-preparation failures)
 * return false so routes surface HTTP 500 instead of misclassifying them as 409 Conflict.
 */
const MAX_CONFLICT_CAUSE_DEPTH = 8;

export function isMutationConflictError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CONFLICT_CAUSE_DEPTH; depth += 1) {
    if (!(current instanceof Error) || seen.has(current)) return false;
    seen.add(current);
    const message = readErrorProp(current, "message");
    if (hasConflictMetadata(current) || (typeof message === "string" && MUTATION_CONFLICT_MESSAGE_RE.test(message))) {
      return true;
    }
    current = readErrorProp(current, "cause");
  }
  return false;
}

function isAllowedCaseType(value: string): value is ModerationCaseRow["case_type"] {
  return ALLOWED_CASE_TYPES.has(value);
}
const ALLOWED_VIDEO_STATUSES = new Set(["", "pending", "voided"]);

interface VideoRow {
  id: string;
  visibility_status: string;
  updated_at: number;
  source_type: string;
  youtube_video_id: string | null;
}

function parseDueAt(raw: unknown): number | null | "invalid" {
  if (raw == null) return null;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : "invalid";
  }
  if (typeof raw !== "string") return "invalid";
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? n : "invalid";
  }
  const isoMatch =
    /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|([+-])(\d{2}):(\d{2}))?)?$/.exec(
      trimmed,
    );
  if (!isoMatch) return "invalid";
  const [, y, m, d, hh = "00", mm = "00", ss = "00", tz, , tzH, tzM] = isoMatch;
  const [year, month, day, hour, minute, second] = [y, m, d, hh, mm, ss].map(Number);
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return "invalid";
  }
  if (tzH !== undefined && tzM !== undefined && (Number(tzH) > 23 || Number(tzM) > 59)) {
    return "invalid";
  }
  const isNaiveDateTime = isoMatch[4] !== undefined && tz === undefined;
  const parsedMs = Date.parse(isNaiveDateTime ? `${trimmed}+09:00` : trimmed);
  if (!Number.isFinite(parsedMs) || parsedMs < 0) return "invalid";
  return Math.floor(parsedMs / 1000);
}

export const adminModerationWriteRoutes = new Hono<AppEnv>();
adminModerationWriteRoutes.use("*", onlyMutating(costGuardMiddleware("admin_moderation_create")));

adminModerationWriteRoutes.post("/cases", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const db = c.get("db");
  const userId = c.get("user")!.id;

  let bodyResult: Awaited<ReturnType<typeof readAdminJsonBody>>;
  try {
    bodyResult = await readAdminJsonBody(c.req.raw);
  } catch {
    return c.json({ ok: false, message: "入力内容を確認してください。" }, 400);
  }
  if (bodyResult.kind === "too_large") {
    return c.json({ ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413);
  }
  if (bodyResult.kind !== "ok") {
    return c.json({ ok: false, message: "入力内容を確認してください。" }, 400);
  }

  const raw = bodyResult.value;
  const own = (key: string): unknown => (Object.hasOwn(raw, key) ? raw[key] : undefined);
  const videoIdRaw = own("video_id");
  const caseTypeRaw = own("case_type");
  const publicReasonRaw = own("public_reason");
  const privateNoteRaw = own("private_note");
  const relatedXUserIdField = own("related_x_user_id");
  const videoStatusRaw = own("video_status");
  const videoId = typeof videoIdRaw === "string" ? videoIdRaw.trim() : "";
  const caseType = typeof caseTypeRaw === "string" ? caseTypeRaw.trim() : "";
  const publicReason = typeof publicReasonRaw === "string" ? publicReasonRaw.trim() : "";
  const privateNote = typeof privateNoteRaw === "string" ? privateNoteRaw.trim() : "";
  const relatedXUserIdRaw = typeof relatedXUserIdField === "string" ? relatedXUserIdField.trim() : "";
  const relatedXUserId = relatedXUserIdRaw || null;
  const nextVideoStatus = typeof videoStatusRaw === "string" ? videoStatusRaw.trim() : "";
  const dueAt = parseDueAt(own("due_at"));

  if (!videoId || videoId.length > 256) {
    return c.json({ ok: false, message: "video_id が必要です。" }, 400);
  }
  if (!isAllowedCaseType(caseType)) {
    return c.json({ ok: false, message: "不正な case_type です。" }, 400);
  }
  if (
    publicReason.length > 1000 ||
    privateNote.length > 2000 ||
    (relatedXUserId !== null && relatedXUserId.length > 40) ||
    !ALLOWED_VIDEO_STATUSES.has(nextVideoStatus) ||
    dueAt === "invalid"
  ) {
    return c.json({ ok: false, message: "入力が不正です。" }, 400);
  }

  const op = beginAdminVideoOperation(videoId, "moderation_case");
  if (!op.ok) {
    return c.json(
      {
        ok: false,
        message: "別の更新処理が進行中です。完了後に再試行してください。",
        retryable: true,
        errorCode: "operation_in_progress",
      },
      409,
    );
  }

  try {
    const video = await c.env.DB.prepare(
      `SELECT id, visibility_status, updated_at, source_type, youtube_video_id
       FROM videos WHERE id = ? LIMIT ${MAX_SINGLE_ROW_LIMIT}`,
    )
      .bind(videoId)
      .first<VideoRow>();

    if (!video) {
      return c.json({ ok: false, message: "対象作品が見つかりません。" }, 404);
    }

    const existingOpenCase = await c.env.DB.prepare(
      `SELECT id FROM video_moderation_cases
       WHERE video_id = ? AND case_type = ? AND status = 'open'
       LIMIT ${MAX_SINGLE_ROW_LIMIT}`,
    )
      .bind(videoId, caseType)
      .first<{ id: string }>();

    if (existingOpenCase) {
      return c.json(
        {
          ok: false,
          message: "同じ種類の open case が既に存在します。既存 case を更新してください。",
          retryable: true,
        },
        409,
      );
    }

    if (nextVideoStatus) {
      const eligibility = validateVideoPublicEligibility(video, nextVideoStatus);
      if (!eligibility.ok) {
        return c.json({ ok: false, message: eligibility.message }, 400);
      }
    }

    const now = Math.floor(Date.now() / 1000);
    const id = generateId("vmc");
    const publicReasonVal = publicReason || null;
    const privateNoteVal = privateNote || null;

    const mutationStatements: Parameters<typeof mutateWithAudit>[1]["mutationStatements"][number][] = [];
    const expectedMutationChanges: (number | null)[] = [];
    const audits: Parameters<typeof mutateWithAudit>[1]["audits"][number][] = [];

    let pendingPublicReflection = false;
    if (nextVideoStatus && nextVideoStatus !== video.visibility_status) {
      const nextUpdatedAt = monotonicVideoUpdatedAt(video.updated_at, now);
      pendingPublicReflection = planVideoVisibilityFence(video.visibility_status, nextVideoStatus) !== null;
      mutationStatements.push(
        db.run(sql`
          UPDATE videos
          SET visibility_status = ${nextVideoStatus}, updated_at = ${nextUpdatedAt}
          WHERE id = ${videoId} AND visibility_status = ${video.visibility_status} AND updated_at = ${video.updated_at}
        `),
      );
      expectedMutationChanges.push(1);
      audits.push({
        table_name: "videos",
        target_id: videoId,
        operation: "UPDATE",
        before: { ...video },
        after: { ...video, visibility_status: nextVideoStatus, updated_at: nextUpdatedAt },
        actor_user_id: userId,
        retention_class: "long_audit",
        context: "admin_moderation_create",
        reason: publicReasonVal,
        strict: true,
      });
    }

    const caseAfter: ModerationCaseRow = {
      id,
      video_id: videoId,
      case_type: caseType,
      status: "open",
      public_reason: publicReasonVal,
      private_note: privateNoteVal,
      due_at: dueAt,
      locked_until: null,
      attempt_count: 0,
      related_x_user_id: relatedXUserId,
      created_by_user_id: userId,
      resolved_by_user_id: null,
      created_at: now,
      resolved_at: null,
    };
    mutationStatements.push(buildInsertOpenModerationCaseStatement(db, caseAfter));
    expectedMutationChanges.push(1);
    audits.push({
      table_name: "video_moderation_cases",
      target_id: id,
      operation: "CREATE",
      before: null,
      after: { ...caseAfter },
      actor_user_id: userId,
      retention_class: "long_audit",
      context: "admin_moderation_create",
      reason: publicReasonVal || "運営確認ケースの作成",
      strict: true,
    });

    try {
      await mutateWithAudit(db, {
        mutationStatements,
        expectedMutationChanges,
        preloaded: auditPreloaded(c),
        audits,
      });
    } catch (error) {
      if (isMutationConflictError(error)) {
        return c.json(
          {
            ok: false,
            message: "他の操作で更新されています。再読み込みして確認してください。",
            retryable: true,
          },
          409,
        );
      }
      return c.json(
        {
          ok: false,
          message: "確認ケースの作成に失敗しました。",
          retryable: true,
        },
        500,
      );
    }

    return c.json(
      {
        ok: true,
        message: "確認ケースを作成しました。",
        id,
        ...(pendingPublicReflection ? { pendingPublicReflection: true } : {}),
      },
      200,
    );
  } finally {
    op.release();
  }
});
