/**
 * Bounded page tracker recovery for the hourly fast-jobs Cron (MIG-0411).
 * Intentionally free of gateway/Astro imports: the Cron only needs D1 and a Queue sender.
 */
export type PageRenderEntityKind = "video" | "user" | "event";
export type PageRenderDoorbell = Readonly<{ type: "render-page"; kind: PageRenderEntityKind; id: string }>;
export type PageRenderQueueSender = { send: (message: PageRenderDoorbell) => Promise<unknown> };
export const MAX_RECOVERY_DOORBELLS = 5;

// Shared lexical doorbell identity contract. Keep Cron independent of the
// gateway/shard loader while rejecting IDs the consumer cannot route.
export function isPageRenderEntityId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 128 &&
    // A literal dot segment is normalized away by URL parsing; query and
    // fragment delimiters cannot be route IDs in the build manifest.
    id !== "." && !id.includes("..") && !/[/\\%?#\x00-\x20\x7f]/.test(id) &&
    // In Unicode mode this range matches lone UTF-16 surrogates only,
    // not valid supplementary code points. UTF-8/URL conversion must
    // never silently replace an invalid tracker identity with U+FFFD.
    !/[\uD800-\uDFFF]/u.test(id);
}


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
  signal?: AbortSignal,
): Promise<number> {
  signal?.throwIfAborted();
  if (!Number.isFinite(limit)) throw new Error("page render recovery: invalid limit");
  const bounded = Math.min(Math.max(1, Math.floor(limit)), MAX_RECOVERY_DOORBELLS);
  const result = await db
    .prepare(
      "SELECT entity, entity_id FROM public_page_renders WHERE request_version > rendered_version ORDER BY requested_at ASC LIMIT ?",
    )
    .bind(bounded)
    .all<{ entity: PageRenderEntityKind; entity_id: string }>();
  // Do not dispatch recovered work after the Cron lease/deadline was lost
  // while D1 was in flight. Trackers remain pending for the next recovery.
  signal?.throwIfAborted();
  // The SQL LIMIT is necessary but not sufficient for the invocation budget.
  // A failed or malformed receipt is not proof that no trackers are pending.
  const rows = result?.results;
  if (!result || typeof result !== "object" || Array.isArray(result) ||
      (result.success !== undefined && result.success !== true) ||
      !Array.isArray(rows) || rows.length > bounded) {
    throw new Error("page render recovery: invalid D1 result");
  }
  // Capture at most the admitted count before any asynchronous Queue sends.
  // A changing adapter result must not expand the batch or rewrite doorbells.
  const count = rows.length;
  const messages: PageRenderDoorbell[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const row = rows[i];
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("page render recovery: invalid D1 result");
    }
    const { entity: kind, entity_id: id } = row;
    if ((kind !== "video" && kind !== "user" && kind !== "event") ||
        !isPageRenderEntityId(id) ||
        // Producers store user IDs normalized. A noncanonical tracker would
        // otherwise be sent under a different identity and never be closed.
        (kind === "user" && id !== id.trim().replace(/^@+/, "").toLowerCase())) {
      throw new Error("page render recovery: invalid D1 result");
    }
    const identity = kind + ":" + id;
    // The table's primary key makes duplicate rows impossible in a valid
    // SELECT receipt. Do not waste the bounded sends on a malformed batch.
    if (seen.has(identity)) throw new Error("page render recovery: invalid D1 result");
    seen.add(identity);
    messages.push({ type: "render-page", kind, id });
  }
  for (const message of messages) {
    signal?.throwIfAborted();
    await queue.send(message);
    // A send already accepted by Queue cannot be undone. Check after it
    // settles as well, including the final send, and do not report success
    // or issue the remaining doorbells after cancellation.
    signal?.throwIfAborted();
  }
  return messages.length;
}
