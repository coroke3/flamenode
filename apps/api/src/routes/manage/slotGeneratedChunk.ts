/**
 * MIG-0656 U03p: SA-058 bounded Hono generated-slot chunk, mounted by
 * manage/index.ts behind Origin -> Auth.js session -> TOS/writeGuard -> DB.
 * One audited INSERT batch per new offset. The original plan and actor
 * are bound to the operation ID. No direct Queue wake.
 */
import { Hono } from "hono";
import { runSlotChunkChecks, SLOT_RECEIPT_SELECT, slotChunkCursor, slotChunkOperation } from "./slotChunkOperation.ts";
import { SlotGenerateBodySchema, SlotGenerationReceiptSchema } from "@flamenode/contracts";
import { generateId } from "@flamenode/server-core/id";
import { sql } from "@flamenode/server-core/sql";
import { assertCondition, mutateWithAudit } from "@flamenode/server-core/audit/mutate";
import { buildSlotChangeQueueBatch } from "@flamenode/server-core/staticRebuild/hooks";
import type { AppEnv } from "../../env.ts";
import { extractSessionToken } from "../../auth/session.ts";
import { costGuardMiddleware } from "../../middleware/costGuard.ts";
import { auditPreloaded, BODY_TOO_LARGE_MESSAGE, readAdminJsonBody } from "../admin/body.ts";
import { canUpdateEventLabels, buildSlotChunkScopeAssertion, buildSlotChunkSessionAssertion } from "./slotWriteScopedRead.ts";
import { SLOT_CHUNK_COST_GUARD_SELECT, verifySlotChunkCostGuard, buildSlotChunkCostGuardAssertion } from "./slotChunkCostGuard.ts";
import { planValidatedGeneratedSlots, materializeGeneratedSlotRows, type GeneratedSlotCandidate } from "./slotWritePlanning.ts";
import { buildGeneratedSlotChunkAtomicPlan, MAX_GENERATE_SLOT_CHUNK_ROWS } from "./slotGeneratedChunkMutation.ts";
import { isWriteConflict } from "../events/templates.ts";
import { writeGuardDenyResponse } from "../../middleware/writeOrigin.ts";

const NO_STORE = "private, no-store";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const WRITE_FAILED = "枠の生成に失敗しました。再読み込み後にお試しください。";

/** No slot rows read: only event existence and 101-row permission sentinel. */
export const SLOT_GENERATE_CHUNK_SCOPE_SQL = `
SELECT
  (SELECT id FROM events WHERE id = ? LIMIT 1) AS exists_id,
  (SELECT json_group_array(json_object(
    'permission_preset', staff.permission_preset,
    'custom_permission_keys_json', staff.custom_permission_keys_json
  )) FROM (
    SELECT es.permission_preset, es.custom_permission_keys_json
    FROM event_staff es
    JOIN x_user_account_links l ON l.x_user_id = es.x_user_id
    JOIN x_users x ON x.id = l.x_user_id
    WHERE es.event_id = ? AND l.auth_user_id = ?
      AND x.approval_status = 'approved'
    ORDER BY es.x_user_id ASC
    LIMIT 101
  ) staff) AS staff_json,
  ${SLOT_CHUNK_COST_GUARD_SELECT},
  ${SLOT_RECEIPT_SELECT}
`;

type ScopeRead = { receipt_json: string | null; exists_id: string | null; staff_json: string | null; cost_guard_json: string | null };

// CURRENT checks for conflicts across the *entire* plan before inserting.
// Subsequent requests must still see the prior planned rows. Compare the
// actual values, not a caller-supplied count. Neither check replaces the
// per-chunk collision assertion under concurrent writes.
function generationPlanAssertion(
  eventId: string, mode: "time" | "count", candidates: GeneratedSlotCandidate[], offset: number,
) {
  if (offset === 0) {
    const key = mode === "time" ? sql`start_time` : sql`sort_order`;
    const keys = candidates.map(row => mode === "time" ? row.start_time : row.sort_order);
    return assertCondition(sql`NOT EXISTS (
      SELECT 1 FROM slots WHERE event_id = ${eventId}
        AND ${key} IN (SELECT value FROM json_each(${JSON.stringify(keys)}))
    )`);
  }
  const prefix = JSON.stringify(candidates.slice(0, offset));
  return assertCondition(sql`NOT EXISTS (
    SELECT json_extract(value, '$.sort_order'), json_extract(value, '$.start_time'),
           json_extract(value, '$.slot_label') FROM json_each(${prefix})
    EXCEPT SELECT sort_order, start_time, slot_label FROM slots WHERE event_id = ${eventId}
  )`);
}

export const slotGeneratedChunkRoutes = new Hono<AppEnv>();
slotGeneratedChunkRoutes.post("/generate-chunk", costGuardMiddleware("manage_slot_create"), async (c) => {
  c.header("Cache-Control", NO_STORE);
  const user = c.get("user");
  if (!user) return c.json({ ok: false, message: "ログインが必要です。" }, 401);
  const eventId = c.req.param("id") ?? "";
  if (!ID_PATTERN.test(eventId)) {
    return c.json({ ok: false, message: "イベントIDが不正です。" }, 400);
  }
  // A failed or interrupted body read is not a parsed-input error or a D1 conflict.
  const body = await readAdminJsonBody(c.req.raw).catch(() => null);
  if (body === null) return c.json({ ok: false, message: WRITE_FAILED }, 503);
  if (body.kind === "too_large") return c.json({ ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413);
  if (body.kind !== "ok") return c.json({ ok: false, message: "入力エラー" }, 400);
  const parsed = SlotGenerateBodySchema.safeParse(body.value);
  if (!parsed.success) return c.json({ ok: false, message: "入力エラー" }, 400);
  const generated = planValidatedGeneratedSlots(parsed.data);
  if (!generated.ok) return c.json({ ok: false, message: generated.message }, 400);
  const total = generated.candidates.length;
  const cursor = slotChunkCursor(c.req);
  if (!cursor) return c.json({ ok: false, message: "入力エラー" }, 400);
  const { operationId, offset } = cursor;
  if (offset >= total || offset % MAX_GENERATE_SLOT_CHUNK_ROWS !== 0) {
    return c.json({ ok: false, message: "入力エラー" }, 400);
  }
  if (!cursor.explicit && total > MAX_GENERATE_SLOT_CHUNK_ROWS) {
    // Do NOT silently insert the first three of an up-to-100 row request.
    return c.json({ ok: false, message: "1リクエストで生成できる枠は3件までです。" }, 409);
  }
  // The real parent resolves this Auth.js cookie into sessionState=user before
  // reaching the candidate. Fail closed if the parent gate is missing.
  const sessionToken = c.get("sessionState") === "user"
    ? extractSessionToken(c.req.header("cookie"), { secure: new URL(c.req.url).protocol === "https:" })
    : null;
  if (!sessionToken) return c.json({ ok: false, message: WRITE_FAILED }, 503);
  const db = c.get("db");
  if (!db || !c.get("auditSettings") || !c.get("actorSnapshotJsonById")) {
    return c.json({ ok: false, message: WRITE_FAILED }, 503);
  }
  try {
    const operation = await slotChunkOperation(cursor, user.id, eventId, parsed.data);
    const scope = await c.env.DB.prepare(SLOT_GENERATE_CHUNK_SCOPE_SQL)
      .bind(eventId, eventId, user.id, ...operation.binds).first<ScopeRead>();
    if (!scope) return c.json({ ok: false, message: WRITE_FAILED }, 503);
    if (!canUpdateEventLabels(user.role, scope.staff_json) || !scope.exists_id) {
      return c.json({ ok: false, message: "Not Found" }, 404);
    }
    const guard = verifySlotChunkCostGuard(scope.cost_guard_json, "manage_slot_create");
    if (!guard.approved) return writeGuardDenyResponse(c, guard.reason, 503);
    const checks = [
      buildSlotChunkSessionAssertion(user.id, sessionToken),
      buildSlotChunkScopeAssertion({ eventId, actorUserId: user.id, actorRole: user.role, staffJson: scope.staff_json }),
      buildSlotChunkCostGuardAssertion(guard),
    ] as const;
    if (scope.receipt_json !== null) {
      if (!scope.receipt_json) return c.json({ ok: false, message: WRITE_FAILED }, 409);
      await runSlotChunkChecks(db, checks);
      return c.json(SlotGenerationReceiptSchema.parse(JSON.parse(scope.receipt_json)), 200);
    }
    const now = Math.floor(Date.now() / 1000);
    const rows = materializeGeneratedSlotRows(
      eventId, generated.candidates.slice(offset, offset + MAX_GENERATE_SLOT_CHUNK_ROWS), now, () => generateId("slot"),
    );
    const plan = buildGeneratedSlotChunkAtomicPlan({
      eventId, mode: parsed.data.mode, rows,
    });
    const queue = await buildSlotChangeQueueBatch(db, {
      eventId, reason: "slot_admin_generate", requestedByUserId: user.id,
    });
    const receipt = {
      ok: true, operationId, offset, total, createdThisChunk: plan.processedCount,
      completionVerified: offset + plan.processedCount === total,
      pendingPublicReflection: queue.statements.length > 0,
    };
    await mutateWithAudit(db, {
      preMutationAssertions: [
        ...checks, ...operation.progress,
        ...(total > MAX_GENERATE_SLOT_CHUNK_ROWS
          ? [generationPlanAssertion(eventId, parsed.data.mode, generated.candidates, offset)]
          : []),
        ...plan.preMutationAssertions,
      ].map(statement => db.run(statement)),
      mutationStatements: [db.run(operation.record(receipt)), db.run(plan.mutationStatement), ...queue.statements],
      expectedMutationChanges: [1, plan.expectedMutationChanges, ...queue.expectedChanges],
      audits: rows.map((row) => ({
        table_name: "slots" as const,
        target_id: row.id,
        operation: "CREATE" as const,
        after: { ...row },
        actor_user_id: user.id,
        retention_class: "normal" as const,
        strict: true,
      })),
      preloaded: auditPreloaded(c),
    });
    return c.json(receipt, 200);
  } catch (error) {
    let conflict = false;
    try {
      conflict = isWriteConflict(error);
    } catch {
      // Hostile error inspection must not replace the fixed unavailable response.
    }
    try {
      console.error("[MIG-0656] SA-058 generated chunk failed");
    } catch {
      // A failing diagnostic sink must not replace the fixed fail-closed response.
    }
    return c.json({ ok: false, message: WRITE_FAILED }, conflict ? 409 : 503);
  }
});
