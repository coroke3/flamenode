import {
  monotonicVideoUpdatedAt,
  planVideoVisibilityFence,
  SAME_VIDEO_STATUS_MESSAGE,
  validateAdminVideoStatusInput,
  validateVideoPublicEligibility,
} from "@flamenode/domain/video";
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

interface VideoRow {
  id: string;
  title: string;
  visibility_status: string;
  primary_event_id: string | null;
  updated_at: number;
  source_type: string;
  youtube_video_id: string | null;
}

interface OpenVoidCaseRow {
  id: string;
  video_id: string;
  case_type: string;
  status: string;
  public_reason: string | null;
  private_note: string | null;
  resolved_by_user_id: string | null;
  resolved_at: number | null;
}

function resolveVoidCaseType(category: string): "duplicate" | "rights" | "void" {
  if (category === "duplicate") return "duplicate";
  if (category === "rights") return "rights";
  return "void";
}

async function resolveApproveAndNextHref(
  db: D1Database,
  currentVideoId: string,
  reviewEventId: string,
): Promise<string> {
  const nextRow = reviewEventId
    ? await db
        .prepare(
          `SELECT v.id AS id
           FROM videos v
           INNER JOIN video_events ve ON ve.video_id = v.id
           WHERE v.visibility_status = 'pending' AND v.id <> ? AND ve.event_id = ?
           ORDER BY v.created_at DESC, v.id DESC
           LIMIT ${MAX_SINGLE_ROW_LIMIT}`,
        )
        .bind(currentVideoId, reviewEventId)
        .first<{ id: string }>()
    : await db
        .prepare(
          `SELECT v.id AS id
           FROM videos v
           WHERE v.visibility_status = 'pending' AND v.id <> ?
           ORDER BY v.created_at DESC, v.id DESC
           LIMIT ${MAX_SINGLE_ROW_LIMIT}`,
        )
        .bind(currentVideoId)
        .first<{ id: string }>();

  if (nextRow?.id) {
    const base = `/admin/videos/${encodeURIComponent(nextRow.id)}`;
    return reviewEventId ? `${base}?event=${encodeURIComponent(reviewEventId)}` : base;
  }
  return reviewEventId
    ? `/admin/videos?status=review&event=${encodeURIComponent(reviewEventId)}`
    : "/admin/videos?status=review";
}

const MUTATION_CONFLICT_MESSAGE_RE = /malformed JSON|UNIQUE constraint failed/i;
const MUTATION_CONFLICT_CODES = new Set(["CONFLICT", "MUTATION_CONFLICT", "SQLITE_CONSTRAINT_UNIQUE"]);

function hasConflictMetadata(error: Error): boolean {
  const meta = error as { status?: unknown; code?: unknown; reason?: unknown };
  if (meta.status === 409) return true;
  if (typeof meta.code === "string" && MUTATION_CONFLICT_CODES.has(meta.code.toUpperCase())) return true;
  if (typeof meta.reason === "string" && meta.reason.toLowerCase() === "conflict") return true;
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
  try {
    const seen = new Set<unknown>();
    let current: unknown = error;
    for (let depth = 0; depth <= MAX_CONFLICT_CAUSE_DEPTH; depth += 1) {
      if (!(current instanceof Error) || seen.has(current)) return false;
      seen.add(current);
      if (hasConflictMetadata(current) || MUTATION_CONFLICT_MESSAGE_RE.test(current.message)) {
        return true;
      }
      current = (current as { cause?: unknown }).cause;
    }
    return false;
  } catch {
    return false;
  }
}

export const adminVideoStatusRoutes = new Hono<AppEnv>();
adminVideoStatusRoutes.use("*", onlyMutating(costGuardMiddleware("admin_video_status")));

adminVideoStatusRoutes.post("/:id/status", async (c) => {
  c.header("Cache-Control", "private, no-store");
  const db = c.get("db");
  const userId = c.get("user")!.id;
  const pathVideoId = c.req.param("id")?.trim() ?? "";

  const bodyResult = await readAdminJsonBody(c.req.raw);
  if (bodyResult.kind === "too_large") {
    return c.json({ ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413);
  }
  if (bodyResult.kind !== "ok") {
    return c.json({ ok: false, message: "入力内容を確認してください。" }, 400);
  }

  const raw = bodyResult.value;
  const bodyVideoId = typeof raw.video_id === "string" ? raw.video_id.trim() : "";
  if (!pathVideoId || (bodyVideoId && bodyVideoId !== pathVideoId)) {
    return c.json({ ok: false, message: "video_idが不正です。" }, 400);
  }
  const videoId = pathVideoId;
  const status = typeof raw.status === "string" ? raw.status.trim() : "";
  const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
  const caseId = typeof raw.case_id === "string" ? raw.case_id.trim() : "";
  if (caseId.length > 128) {
    return c.json({ ok: false, message: "case_idが上限を超えています。" }, 400);
  }
  const andNext = raw.and_next === "1" || raw.and_next === true;
  const reviewEventId = typeof raw.review_event_id === "string" ? raw.review_event_id.trim() : "";
  if (reviewEventId.length > 128) {
    return c.json({ ok: false, message: "review_event_idが上限を超えています。" }, 400);
  }
  const voidReasonCategory = typeof raw.void_reason_category === "string" ? raw.void_reason_category.trim() : "";
  if (voidReasonCategory.length > 100) {
    return c.json({ ok: false, message: "void_reason_categoryが上限を超えています。" }, 400);
  }

  if (reason.length > 500) {
    return c.json({ ok: false, message: "入力文字数が上限を超えています。" }, 400);
  }

  const validation = validateAdminVideoStatusInput({ videoId, status, reason });
  if (!validation.ok) {
    return c.json({ ok: false, message: validation.message }, 400);
  }

  const op = beginAdminVideoOperation(videoId, "status");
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
    const before = await c.env.DB.prepare(
      `SELECT id, title, visibility_status, primary_event_id, updated_at, source_type, youtube_video_id
       FROM videos WHERE id = ? LIMIT ${MAX_SINGLE_ROW_LIMIT}`,
    )
      .bind(videoId)
      .first<VideoRow>();

    if (!before) {
      return c.json({ ok: false, message: "対象作品が見つかりません。" }, 404);
    }

    const eligibility = validateVideoPublicEligibility(before, status);
    if (!eligibility.ok) {
      return c.json({ ok: false, message: eligibility.message }, 400);
    }

    if (before.visibility_status === status) {
      const nextHref =
        andNext && status === "public"
          ? await resolveApproveAndNextHref(c.env.DB, videoId, reviewEventId)
          : undefined;
      return c.json(
        {
          ok: true,
          message: SAME_VIDEO_STATUS_MESSAGE,
          ...(nextHref ? { nextHref } : {}),
        },
        200,
      );
    }

    let openVoidCase: OpenVoidCaseRow | null = null;
    if (before.visibility_status === "voided" && status !== "voided") {
      if (!caseId) {
        return c.json({ ok: false, message: "voided解除には case_id が必要です。" }, 400);
      }
      openVoidCase = await c.env.DB.prepare(
        `SELECT id, video_id, case_type, status, public_reason, private_note, resolved_by_user_id, resolved_at
         FROM video_moderation_cases
         WHERE id = ? AND video_id = ? AND case_type IN ('void', 'duplicate', 'rights') AND status = 'open'
         LIMIT ${MAX_SINGLE_ROW_LIMIT}`,
      )
        .bind(caseId, videoId)
        .first<OpenVoidCaseRow>();
      if (!openVoidCase) {
        return c.json({ ok: false, message: "解決対象の open case が見つかりません。" }, 404);
      }
    }

    const now = monotonicVideoUpdatedAt(before.updated_at);
    const mutationStatements: Parameters<typeof mutateWithAudit>[1]["mutationStatements"][number][] = [
      db.run(sql`
        UPDATE videos
        SET visibility_status = ${status}, updated_at = ${now}
        WHERE id = ${videoId} AND visibility_status = ${before.visibility_status} AND updated_at = ${before.updated_at}
      `),
    ];
    const expectedMutationChanges: (number | null)[] = [1];
    const audits: Parameters<typeof mutateWithAudit>[1]["audits"][number][] = [
      {
        table_name: "videos",
        target_id: videoId,
        operation: "UPDATE",
        before: { ...before },
        after: { ...before, visibility_status: status, updated_at: now },
        actor_user_id: userId,
        retention_class: "long_audit",
        context: "admin_video_status",
        reason: reason || null,
        strict: true,
      },
    ];

    if (status === "voided") {
      const newCaseId = generateId("vmc");
      const caseType = resolveVoidCaseType(voidReasonCategory);
      const privateNote = voidReasonCategory || null;
      const publicReason = reason || null;
      const caseAfter: ModerationCaseRow = {
        id: newCaseId,
        video_id: videoId,
        case_type: caseType,
        status: "open",
        public_reason: publicReason,
        private_note: privateNote,
        due_at: null,
        locked_until: null,
        attempt_count: 0,
        related_x_user_id: null,
        created_by_user_id: userId,
        resolved_by_user_id: null,
        created_at: now,
        resolved_at: null,
      };
      mutationStatements.push(buildInsertOpenModerationCaseStatement(db, caseAfter));
      expectedMutationChanges.push(1);
      audits.push({
        table_name: "video_moderation_cases",
        target_id: newCaseId,
        operation: "CREATE",
        before: null,
        after: { ...caseAfter },
        actor_user_id: userId,
        retention_class: "long_audit",
        context: "admin_video_status",
        reason: publicReason,
        strict: true,
      });
    } else if (openVoidCase) {
      mutationStatements.push(
        db.run(sql`
          UPDATE video_moderation_cases
          SET status = 'resolved', resolved_by_user_id = ${userId}, resolved_at = ${now}
          WHERE id = ${openVoidCase.id} AND status = 'open'
        `),
      );
      expectedMutationChanges.push(1);
      audits.push({
        table_name: "video_moderation_cases",
        target_id: openVoidCase.id,
        operation: "UPDATE",
        before: { ...openVoidCase },
        after: {
          ...openVoidCase,
          status: "resolved",
          resolved_by_user_id: userId,
          resolved_at: now,
        },
        actor_user_id: userId,
        retention_class: "long_audit",
        context: "admin_video_status",
        reason: reason || "void 解除",
        strict: true,
      });
    }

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
          message: "公開状態の更新に失敗しました。",
          retryable: true,
        },
        500,
      );
    }

    // Provisional contract: post-commit R2 manifest CAS, public cache invalidation,
    // notification outbox, and static rebuild hooks integrate with PR #523
    // (`videoStatusMutationHost.ts` / `videoTransitionHost.ts`) once #523 lands on main
    // (Queue wake remains suppressed per D-13-41).
    const fence = planVideoVisibilityFence(before.visibility_status, status);
    let nextHref: string | undefined;
    if (andNext && status === "public") {
      try {
        nextHref = await resolveApproveAndNextHref(c.env.DB, videoId, reviewEventId);
      } catch {
        nextHref = undefined;
      }
    }

    return c.json(
      {
        ok: true,
        message: "公開状態を更新しました。",
        ...(nextHref ? { nextHref } : {}),
        ...(fence !== null ? { pendingPublicReflection: true } : {}),
      },
      200,
    );
  } finally {
    op.release();
  }
});
