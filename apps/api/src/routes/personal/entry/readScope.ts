import { MAX_ENTRY_OFFSET } from "./rows.ts";

/**
 * MIG-0716 U01b: continuation receipt for the Entry option lists.
 *
 * The SHA-256 fingerprint is a continuity check, not a secret or authorization token.
 * Every page re-runs authentication, ownership and current eligibility predicates.
 */
export interface EntryReadReceipt {
  optionsSnapshotAt: number;
  expectedReadScope: string | null;
}

export function parseEntryReadReceipt(
  params: URLSearchParams,
  offset: number,
  now: number,
): EntryReadReceipt | null {
  const offsets = params.getAll("offset");
  if (offsets.length > 1) return null;
  const timestamps = params.getAll("options_snapshot_at");
  const scopes = params.getAll("read_scope");
  if (timestamps.length === 0 && scopes.length === 0) {
    return offset === 0 ? { optionsSnapshotAt: now, expectedReadScope: null } : null;
  }
  if (offset === 0 || timestamps.length !== 1 || scopes.length !== 1 || offsets.length !== 1) return null;

  const rawOffset = offsets[0];
  if (typeof rawOffset !== "string" || rawOffset.length > 16 ||
      !/^(0|[1-9][0-9]*)$/.test(rawOffset)) return null;
  const requestedOffset = Number(rawOffset);
  if (!Number.isSafeInteger(requestedOffset) || requestedOffset < 0 ||
      Math.min(requestedOffset, MAX_ENTRY_OFFSET) !== offset) return null;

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
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
