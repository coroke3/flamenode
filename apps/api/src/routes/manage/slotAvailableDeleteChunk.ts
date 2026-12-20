/**
 * MIG-0656 U03n: SA-059 one-invocation / three-row Hono route, mounted by
 * manage/index.ts behind the D-15-10 Origin -> Auth.js -> TOS/writeGuard -> DB
 * parent stack; this handler then applies CostGuard and event.slots permission.
 *
 * An authorized empty read and a terminal receipt close the operation atomically.
 * A caller must never infer all-event completion from moreAtSnapshot=false.
 *
 * One scoped D1 preread and one atomic mutateWithAudit D1 batch with
 * a pre-mutation scope recheck (pre-read TOCTOU revocation protection). No writes
 * happen in a read phase or outside the strict audit/Queue transaction.
 */
import { Hono } from "hono";
import { runSlotChunkChecks, slotChunkCursor, slotChunkOperation } from "./slotChunkOperation.ts";
import { sql } from "@flamenode/server-core/sql";
import { SlotDeletionReceiptSchema } from "@flamenode/contracts";
import { assertChanges, assertCondition, mutateWithAudit } from "@flamenode/server-core/audit/mutate";
import { buildSlotChangeQueueBatch } from "@flamenode/server-core/staticRebuild/hooks";
import type { AppEnv } from "../../env.ts";
import { extractSessionToken } from "../../auth/session.ts";
import { costGuardMiddleware } from "../../middleware/costGuard.ts";
import { auditPreloaded } from "../admin/body.ts";
import { requireEmptySlotBody, canUpdateEventLabels, buildSlotChunkScopeAssertion, buildSlotChunkSessionAssertion } from "./slotWriteScopedRead.ts";
import {
  SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL,
  selectAvailableDeleteChunk,
  type AvailableDeleteChunkRead,
} from "./slotAvailableDeleteChunkSnapshot.ts";
import { buildAvailableDeleteChunkAtomicPlan } from "./slotAvailableDeleteChunkMutation.ts";
import { isWriteConflict } from "../events/templates.ts";
import { writeGuardDenyResponse } from "../../middleware/writeOrigin.ts";
import { verifySlotChunkCostGuard, buildSlotChunkCostGuardAssertion } from "./slotChunkCostGuard.ts";

const NO_STORE = "private, no-store";
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const WRITE_FAILED = "空き枠の削除に失敗しました。再読み込み後にお試しください。";

export const slotAvailableDeleteChunkRoutes = new Hono<AppEnv>();
slotAvailableDeleteChunkRoutes.post("/delete-available-chunk", costGuardMiddleware("manage_slot_delete"), requireEmptySlotBody, async (c) => {
  c.header("Cache-Control", NO_STORE);
  const user = c.get("user");
  if (!user) return c.json({ ok: false, message: "ログインが必要です。" }, 401);
  const eventId = c.req.param("id") ?? "";
  if (!ID_PATTERN.test(eventId)) {
    return c.json({ ok: false, message: "イベントIDが不正です。" }, 400);
  }
  const cursor = slotChunkCursor(c.req);
  if (!cursor) return c.json({ ok: false, message: "入力エラー" }, 400);
  const { operationId, offset } = cursor;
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
    // One SELECT: event existence, approved linked staff, 4-row sentinel.
    const operation = await slotChunkOperation(cursor, user.id, eventId, null);
    const read = await c.env.DB.prepare(SLOT_AVAILABLE_DELETE_CHUNK_SNAPSHOT_SQL)
      .bind(eventId, eventId, user.id, eventId, ...operation.binds)
      .first<AvailableDeleteChunkRead>();
    if (!read) return c.json({ ok: false, message: WRITE_FAILED }, 503);
    // Before even parsing row_json, deny missing events and unauthorized actors
    // identically: no per-event existence/status oracle.
    if (!canUpdateEventLabels(user.role, read.staff_json) || !read.exists_id) {
      return c.json({ ok: false, message: "Not Found" }, 404);
    }
    const guard = verifySlotChunkCostGuard(read.cost_guard_json, "manage_slot_delete");
    if (!guard.approved) return writeGuardDenyResponse(c, guard.reason, 503);
    const checks = [
      buildSlotChunkSessionAssertion(user.id, sessionToken),
      buildSlotChunkScopeAssertion({ eventId, actorUserId: user.id, actorRole: user.role, staffJson: read.staff_json }),
      buildSlotChunkCostGuardAssertion(guard),
    ] as const;
    if (read.receipt_json !== null) {
      if (!read.receipt_json) return c.json({ ok: false, message: WRITE_FAILED }, 409);
      await runSlotChunkChecks(db, checks);
      return c.json(SlotDeletionReceiptSchema.parse(JSON.parse(read.receipt_json)), 200);
    }
    const selection = selectAvailableDeleteChunk(eventId, read);
    if (!selection.ok) {
      return c.json({ ok: false, message: selection.message }, 409);
    }
    if (selection.rows.length === 0) {
      // CURRENT stops on an empty SELECT. Recheck both authority and absence
      // at one point in time, recording only the receipt so a retry cannot delete later arrivals.
      if (read.rows_json === null) return c.json({ ok: false, message: WRITE_FAILED }, 503);
      const empty = assertCondition(sql`NOT EXISTS (
        SELECT 1 FROM slots WHERE event_id = ${eventId} AND status = 'available'
      )`);
      const receipt = {
        ok: true, operationId, offset, deletedThisChunk: 0, moreAtSnapshot: false,
        completionVerified: true, pendingPublicReflection: false,
      };
      await runSlotChunkChecks(db, [
        ...checks, ...operation.progress, empty, operation.record(receipt), assertChanges(1),
      ]);
      return c.json(receipt, 200);
    }
    const plan = buildAvailableDeleteChunkAtomicPlan({ eventId, selection });
    const queue = await buildSlotChangeQueueBatch(db, {
      eventId, reason: "slot_admin_delete_available", requestedByUserId: user.id,
    });
    const receipt = {
      ok: true, operationId, offset, deletedThisChunk: plan.processedCount,
      moreAtSnapshot: plan.moreAtSnapshot,
      completionVerified: false,
      pendingPublicReflection: queue.statements.length > 0,
    };
    await mutateWithAudit(db, {
      preMutationAssertions: [
        ...checks, ...operation.progress, ...plan.preMutationAssertions,
      ].map(statement => db.run(statement)),
      mutationStatements: [db.run(operation.record(receipt)), db.run(plan.mutationStatement), ...queue.statements],
      expectedMutationChanges: [1, plan.expectedMutationChanges, ...queue.expectedChanges],
      audits: selection.rows.map((row) => ({
        table_name: "slots" as const,
        target_id: row.id,
        operation: "DELETE" as const,
        before: { ...row },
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
      console.error("[MIG-0656] SA-059 one-chunk deletion failed");
    } catch {
      // A failing diagnostic sink must not replace the fixed fail-closed response.
    }
    return c.json({ ok: false, message: WRITE_FAILED }, conflict ? 409 : 503);
  }
});
