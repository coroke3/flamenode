import { and, eq, sql } from "drizzle-orm";
import { users, xUserAccountLinks, xUsers } from "@flamenode/db/schema";
import type { ServerCoreDb } from "../db.ts";
import { MAX_COLLABORATOR_PERMISSION_BATCH } from "@flamenode/domain/video/atomicLimits";

/**
 * CURRENT SA-082..084 notification recipient read, without Next.js dependencies.
 *
 * Resolve only approved X identities whose linked auth accounts have enabled
 * notifications. Preserve CURRENT's case-insensitive X ID matching and avoid
 * treating an unlinked / rejected / disabled account as a recipient.
 *
 * This is a read helper. The eventual Hono write must still enqueue its
 * notifications atomically with its audited permission mutation.
 */
export async function loadNotifiableRecipientLinks(
  db: ServerCoreDb,
  xids: readonly string[],
): Promise<Array<{ x_user_id: string; auth_user_id: string }>> {
  if (xids.length === 0) return [];
  // The canonical permission request is at most 100 X IDs. Reject an
  // oversized host invocation before allocating a JSON payload or reading D1.
  // This remains fail-closed even if a future Hono adapter omits its body cap.
  if (xids.length > MAX_COLLABORATOR_PERMISSION_BATCH) {
    throw new Error("notification_recipient_batch_limit_exceeded");
  }
  // Snapshot the same requested identities used by SQL before awaiting D1.
  // Reject sparse arrays, non-strings, or blank entries before querying D1.
  // SQLite lower() folds ASCII only; do not trim or strip @ from a receipt.
  if (!Array.isArray(xids)) {
    throw new Error("notification_recipient_invalid_input");
  }
  const requestedSet = new Set<string>();
  for (let index = 0; index < xids.length; index += 1) {
    if (!Object.hasOwn(xids, index)) {
      throw new Error("notification_recipient_invalid_input");
    }
    const entry = xids[index];
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error("notification_recipient_invalid_input");
    }
    requestedSet.add(entry);
  }
  const requested = Array.from(requestedSet);
  const sqliteLower = (value: string) => value.replace(/[A-Z]/g, c => c.toLowerCase());
  const selected = new Set(requested.map(sqliteLower));
  const payload = JSON.stringify(requested);
  const rows = await db
    .select({
      x_user_id: xUserAccountLinks.x_user_id,
      auth_user_id: xUserAccountLinks.auth_user_id,
    })
    .from(xUserAccountLinks)
    .innerJoin(xUsers, eq(xUsers.id, xUserAccountLinks.x_user_id))
    .innerJoin(users, eq(users.id, xUserAccountLinks.auth_user_id))
    .where(
      and(
        sql`lower(${xUserAccountLinks.x_user_id}) IN (
          SELECT lower(CAST(value AS TEXT)) FROM json_each(${payload})
        )`,
        eq(xUsers.approval_status, "approved"),
        eq(users.is_notification_enabled, 1),
      )!,
    );

  // Reject a broken projection before an unrelated identity can become a
  // notification envelope. Capture only the selected own scalar fields.
  // Multiple linked accounts per X ID and legitimate empty results remain
  // supported; do not silently truncate recipient fanout.
  try {
    if (!Array.isArray(rows)) throw new Error();
    const lengthDesc = Object.getOwnPropertyDescriptor(rows, "length");
    if (!lengthDesc || !Object.hasOwn(lengthDesc, "value")) throw new Error();
    const length = lengthDesc.value;
    if (!Number.isSafeInteger(length) || length < 0 || length > 0xffffffff) throw new Error();
    const result: Array<{ x_user_id: string; auth_user_id: string }> = [];
    for (let index = 0; index < length; index++) {
      const rowDesc = Object.getOwnPropertyDescriptor(rows, String(index));
      if (!rowDesc || !Object.hasOwn(rowDesc, "value")) throw new Error();
      const row = rowDesc.value;
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error();
      const xUserIdDesc = Object.getOwnPropertyDescriptor(row, "x_user_id");
      const authUserIdDesc = Object.getOwnPropertyDescriptor(row, "auth_user_id");
      if (!xUserIdDesc || !Object.hasOwn(xUserIdDesc, "value") ||
          !authUserIdDesc || !Object.hasOwn(authUserIdDesc, "value")) throw new Error();
      const xUserId = xUserIdDesc.value;
      const authUserId = authUserIdDesc.value;
      if (typeof xUserId !== "string" || xUserId.trim().length === 0 ||
          typeof authUserId !== "string" || authUserId.trim().length === 0 ||
          !selected.has(sqliteLower(xUserId))) throw new Error();
      result.push({ x_user_id: xUserId, auth_user_id: authUserId });
    }
    return result;
  } catch {
    throw new Error("notification_recipient_invalid_receipt");
  }
}
