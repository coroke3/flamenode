import { MAX_ENTRY_OFFSET } from "./rows.ts";

/**
 * MIG-0716 U01b: continuation receipt for the Entry option lists.
 *
 * The SHA-256 fingerprint is a continuity check, not a secret or authorization token.
 * Every page re-runs authentication, ownership and current eligibility predicates.
 *
 * Continuation modes:
 * - Legacy offset-only mode (`requireReceiptOnContinuation = false` and neither
 *   `options_snapshot_at` nor `read_scope` supplied): preserves `?offset=N` HTTP 200
 *   paging with current request time and no `read_scope` check.
 * - Strict receipt mode (`requireReceiptOnContinuation = true`, e.g. unslotted
 *   `event_scope=current-prefix`, OR either `options_snapshot_at` / `read_scope`
 *   supplied): `offset > 0` requires canonical `offset`, `options_snapshot_at <= now`,
 *   and 64-hex `read_scope` (HTTP 400 `invalid_query` otherwise; HTTP 409
 *   `read_scope_changed` when the recomputed scope differs).
 */
export interface EntryReadReceipt {
  optionsSnapshotAt: number;
  expectedReadScope: string | null;
}

export function parseEntryReadReceipt(
  params: URLSearchParams,
  offset: number,
  now: number,
  options: { requireReceiptOnContinuation?: boolean; maxOffset?: number } = {},
): EntryReadReceipt | null {
  const { requireReceiptOnContinuation = false, maxOffset = MAX_ENTRY_OFFSET } = options;
  const offsets = params.getAll("offset");
  const timestamps = params.getAll("options_snapshot_at");
  const scopes = params.getAll("read_scope");
  if (timestamps.length === 0 && scopes.length === 0) {
    if (offsets.length > 1 && requireReceiptOnContinuation) return null;
    if (offset === 0 || !requireReceiptOnContinuation) {
      return { optionsSnapshotAt: now, expectedReadScope: null };
    }
    return null;
  }
  if (offset === 0 || timestamps.length !== 1 || scopes.length !== 1 || offsets.length !== 1) return null;

  const rawOffset = offsets[0];
  if (typeof rawOffset !== "string" || rawOffset.length > 16 ||
      !/^(0|[1-9][0-9]*)$/.test(rawOffset)) return null;
  const requestedOffset = Number(rawOffset);
  if (!Number.isSafeInteger(requestedOffset) || requestedOffset < 0 ||
      Math.min(requestedOffset, maxOffset) !== offset) return null;

  const rawTimestamp = timestamps[0];
  const expectedReadScope = scopes[0];
  if (typeof rawTimestamp !== "string" || rawTimestamp.length > 16 ||
      !/^(0|[1-9][0-9]*)$/.test(rawTimestamp) ||
      typeof expectedReadScope !== "string" || !/^[a-f0-9]{64}$/.test(expectedReadScope)) {
    return null;
  }
  const optionsSnapshotAt = Number(rawTimestamp);
  if (!Number.isSafeInteger(optionsSnapshotAt) || optionsSnapshotAt < 0 || optionsSnapshotAt > now) {
    return null;
  }
  return { optionsSnapshotAt, expectedReadScope };
}

export async function createEntryReadScope(
  kind: "slotted" | "unslotted",
  fields: readonly unknown[],
  optionsSnapshotAt: number,
): Promise<string> {
  const canonical = JSON.stringify({ version: 1, kind, optionsSnapshotAt, fields });
  const digest = await globalThis.crypto.subtle.digest("SHA-256", READ_SCOPE_UTF8_ENCODER.encode(canonical));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

const READ_SCOPE_UTF8_ENCODER = new TextEncoder();
