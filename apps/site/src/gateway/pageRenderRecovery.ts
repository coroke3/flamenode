/**
 * Bounded page tracker recovery for the hourly fast-jobs Cron (MIG-0411).
 * Intentionally free of gateway/Astro imports: the Cron only needs D1 and a Queue sender.
 */
export type PageRenderEntityKind = "video" | "user" | "event";
export type PageRenderDoorbell = Readonly<{ type: "render-page"; kind: PageRenderEntityKind; id: string }>;
export type PageRenderQueueSender = { send: (message: PageRenderDoorbell) => Promise<unknown> };
export const MAX_RECOVERY_DOORBELLS = 5;

export interface PendingPageRenderDb {
  prepare: (query: string) => {
    bind: (...values: unknown[]) => {
      all: <T = unknown>() => Promise<{ results?: T[]; success?: boolean }>;
    };
  };
}

/** One indexed D1 SELECT and no more than five doorbells per Cron invocation. */
export async function recoverPendingPageRenders(
  db: PendingPageRenderDb,
  queue: PageRenderQueueSender,
  limit = MAX_RECOVERY_DOORBELLS,
): Promise<number> {
  if (!Number.isFinite(limit)) throw new Error("page render recovery: invalid limit");
  const bounded = Math.min(Math.max(1, Math.floor(limit)), MAX_RECOVERY_DOORBELLS);
  const result = await db
    .prepare(
      "SELECT entity, entity_id FROM public_page_renders WHERE request_version > rendered_version ORDER BY requested_at ASC LIMIT ?",
    )
    .bind(bounded)
    .all<{ entity: PageRenderEntityKind; entity_id: string }>();
  // The SQL LIMIT is necessary but not sufficient for the invocation budget.
  // A failed or malformed receipt is not proof that no trackers are pending.
  const rows = result?.results;
  if (!result || (result.success !== undefined && result.success !== true) ||
      !Array.isArray(rows) || rows.length > bounded) {
    throw new Error("page render recovery: invalid D1 result");
  }
  // Capture at most the admitted count before any asynchronous Queue sends.
  // A changing adapter result must not expand the batch or rewrite doorbells.
  const count = rows.length;
  const messages: PageRenderDoorbell[] = [];
  for (let i = 0; i < count; i++) {
    const row = rows[i];
    if (!row || (row.entity !== "video" && row.entity !== "user" && row.entity !== "event") ||
        typeof row.entity_id !== "string" || row.entity_id.length === 0) {
      throw new Error("page render recovery: invalid D1 result");
    }
    messages.push({ type: "render-page", kind: row.entity, id: row.entity_id });
  }
  for (const message of messages) await queue.send(message);
  return messages.length;
}
