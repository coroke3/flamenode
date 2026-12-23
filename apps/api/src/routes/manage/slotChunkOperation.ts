/** SA-058/059. Each committed offset has one immutable D1 receipt. */
import type { HonoRequest } from "hono";
import { SlotOperationIdSchema, type SlotGenerateBody } from "@flamenode/contracts";
import type { ServerCoreDb } from "@flamenode/server-core/db";
import { asBatchRunnable, assertCondition } from "@flamenode/server-core/audit/mutate";
import { sql, type SQL } from "@flamenode/server-core/sql";

export function slotChunkCursor(req: HonoRequest) {
  const ids = req.queries("operationId") ?? [];
  const offsets = req.queries("offset") ?? [];
  if (ids.length !== 1 || !SlotOperationIdSchema.safeParse(ids[0]).success ||
      offsets.length > 1 || (offsets.length && !/^(0|[1-9][0-9]{0,14})$/.test(offsets[0]))) {
    return null;
  }
  return { operationId: ids[0], offset: Number(offsets[0] ?? 0), explicit: offsets.length === 1 };
}

// Project into the existing scoped preread. NULL means no receipt, an empty
// string means this offset belongs to a different actor/event/action/plan.
export const SLOT_RECEIPT_SELECT = `(
  SELECT CASE WHEN request_hash = ? THEN receipt_json ELSE '' END
  FROM slot_chunk_receipts WHERE operation_id = ? AND chunk_offset = ?
) AS receipt_json`;

export async function slotChunkOperation(
  { operationId, offset }: { operationId: string; offset: number },
  actorId: string, eventId: string, generation: SlotGenerateBody | null,
) {
  // SlotGenerateBodySchema emits active fields in a fixed order with defaults.
  const key = JSON.stringify([actorId, eventId, generation ? "generate" : "delete", generation]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");

  // The primary key arbitrates simultaneous starts. Later offsets must be
  // exactly the successor of the latest commit, even after a stale preread.
  // A terminal receipt has no successor. Run this in the write batch.
  const progress = offset === 0 ? [] : [assertCondition(sql`(
    SELECT CASE WHEN request_hash = ${hash} THEN next_offset END
    FROM slot_chunk_receipts WHERE operation_id = ${operationId}
    ORDER BY chunk_offset DESC LIMIT 1
  ) = ${offset}`)];

  function record(receipt: { completionVerified: boolean } & (
    { createdThisChunk: number } | { deletedThisChunk: number }
  )) {
    const count = "createdThisChunk" in receipt ? receipt.createdThisChunk : receipt.deletedThisChunk;
    const next = receipt.completionVerified ? null : offset + count;
    return sql`INSERT INTO slot_chunk_receipts
      (operation_id, chunk_offset, request_hash, next_offset, receipt_json, created_at)
      VALUES (${operationId}, ${offset}, ${hash}, ${next}, ${JSON.stringify(receipt)}, unixepoch())`;
  }
  return { binds: [hash, operationId, offset] as const, progress, record };
}

// Replays must still pass the same live session, event, TOS and policy
// checks. An empty delete also seals its terminal receipt in this batch.
export async function runSlotChunkChecks(db: ServerCoreDb, checks: readonly [SQL, ...SQL[]]) {
  const run = (statement: SQL) => asBatchRunnable(db, db.run(statement));
  const [first, ...rest] = checks;
  await db.batch([run(first), ...rest.map(run)]);
}
