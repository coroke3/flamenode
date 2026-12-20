/** MIG-0722 U01 (D-17-7): bounded read only; write APIs are owned by MIG-0656. */
import { ManageSlotsResponseSchema, type ManageSlotsResponse, type ManageSlotRow } from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";

const PAGE_SIZE = 100;
const MAX_PAGES = 5; // CURRENT presents up to 500 slots.
export type SlotFilter = ManageSlotsResponse["statusFilter"];
export type ManageSlotsList = ManageSlotsResponse & {
  /** True only when we hit the 500-row cap; it does not prove a 501st row exists. */
  atLimit: boolean;
};

export function normalizeSlotFilter(raw: string | null | undefined): SlotFilter {
  return raw === "available" || raw === "reserved" || raw === "submitted" ? raw : "all";
}

/** Hono's deterministic third ORDER BY key is id ASC (SQLite BINARY).
 * For well-formed Unicode text, scalar order equals UTF-8 byte order;
 * JavaScript's UTF-16 comparison does not. If a decoded ID contains
 * replacement characters or an unpaired surrogate, its original storage
 * bytes cannot be proven: keep the legacy row and numeric guards rather
 * than asserting an order from a potentially lossy representation.
 */
function slotIdOrderReversed(previous: string, next: string): boolean {
  if (previous.includes("\uFFFD") || next.includes("\uFFFD")) return false;
  try {
    encodeURIComponent(previous);
    encodeURIComponent(next);
  } catch { return false; }
  let i = 0, j = 0;
  while (i < previous.length && j < next.length) {
    const a = previous.codePointAt(i)!;
    const b = next.codePointAt(j)!;
    if (a !== b) return a > b;
    i += a > 0xffff ? 2 : 1;
    j += b > 0xffff ? 2 : 1;
  }
  return i < previous.length && j === next.length;
}

function validSlotCounts(data: ManageSlotsResponse): boolean {
  const counts = Object.values(data.counts);
  return Number.isSafeInteger(data.pendingCount) && data.pendingCount >= 0 &&
    Number.isSafeInteger(data.total) && data.total >= 0 &&
    counts.every(count => Number.isSafeInteger(count) && count >= 0) &&
    counts.reduce((sum, count) => sum + count, 0) === data.total;
}
function slotCount(data: ManageSlotsResponse, status: string): number {
  return Object.hasOwn(data.counts, status) ? data.counts[status] ?? 0 : 0;
}
function slotOrderReversed(previous: ManageSlotRow, next: ManageSlotRow): boolean {
  const previousStart = previous.start_time ?? Number.NEGATIVE_INFINITY;
  const nextStart = next.start_time ?? Number.NEGATIVE_INFINITY;
  const previousOrder = previous.sort_order ?? Number.NEGATIVE_INFINITY;
  const nextOrder = next.sort_order ?? Number.NEGATIVE_INFINITY;
  return previousStart > nextStart || (previousStart === nextStart &&
    (previousOrder > nextOrder || (previousOrder === nextOrder &&
      slotIdOrderReversed(previous.id, next.id))));
}

/** Re-admit a combined typed receipt before the view consumes private rows.
 * The Hono page contract has no array max; the aggregate has its own cap.
 * Preserve admitted row values and order rather than repairing a receipt.
 */
export function validCombinedManageSlots(data: ManageSlotsList, eventId: string, status: string): boolean {
  if (!data || typeof data !== "object" || !Array.isArray(data.slots) ||
      data.slots.length > PAGE_SIZE * MAX_PAGES) return false;
  const parsed = ManageSlotsResponseSchema.safeParse(data);
  if (!parsed.success) return false;
  const receipt = parsed.data;
  const filter = normalizeSlotFilter(status);
  if (!eventId || eventId === "." || eventId === ".." || /[\/\\\x00]/.test(eventId) ||
      receipt.event.id !== eventId || receipt.statusFilter !== filter ||
      receipt.offset !== 0 || receipt.pageSize !== PAGE_SIZE || !validSlotCounts(receipt)) return false;
  try { encodeURIComponent(eventId); } catch { return false; }
  const cap = PAGE_SIZE * MAX_PAGES;
  const expected = filter === "all" ? receipt.total : slotCount(receipt, filter);
  if (receipt.slots.length !== Math.min(expected, cap) ||
      data.atLimit !== (receipt.slots.length === cap)) return false;
  const seen = new Set<string>();
  const observed = new Map<string, number>();
  let previous: ManageSlotRow | undefined;
  for (const row of receipt.slots) {
    if (row.event_id !== eventId || seen.has(row.id) ||
        (filter !== "all" && row.status !== filter) ||
        (previous && slotOrderReversed(previous, row))) return false;
    const count = (observed.get(row.status) ?? 0) + 1;
    if (count > slotCount(receipt, row.status)) return false;
    observed.set(row.status, count);
    seen.add(row.id);
    previous = row;
  }
  return true;
}

/**
 * Read at most five sequential 100-row pages. Every page must describe the
 * requested event, filter, and offset; a mid-stream error discards ALL rows.
 * The first response is the source of counts and event metadata (D-17-7).
 */
export async function listSlots(
  eventId: string,
  status: string | null | undefined = "all",
  fetchFn: OpsFetch = (path, init) => fetch(path, init),
  signal?: AbortSignal,
): Promise<OpsResult<ManageSlotsList>> {
  if (!eventId || eventId === "." || eventId === ".." || eventId.includes("/") ||
      eventId.includes("\\") || eventId.includes("\0")) {
    return { status: "unavailable" };
  }
  // A route parameter can contain an unpaired UTF-16 surrogate. Encoding
  // outside a try block throws URIError and rejects the entire read instead
  // of showing a recoverable error. Never start the request for invalid IDs.
  let encodedEventId: string;
  try {
    encodedEventId = encodeURIComponent(eventId);
  } catch {
    return { status: "unavailable" };
  }
  // Each page must be a direct private receipt. Never follow redirects or
  // interpret a redirected denial/success as the requested event's response.
  // getJson continues to own ordinary direct status and transport mapping.
  const readFetch: OpsFetch = async (path, init) => {
    const response = await fetchFn(path, { ...init, redirect: "manual" });
    if (response.redirected || response.type === "opaqueredirect" ||
        response.type === "opaque" || response.type === "error" || response.status === 0 ||
        (response.status >= 300 && response.status < 400)) {
      throw new Error("Unexpected manage slots redirect or opaque receipt");
    }
    // Hono returns a complete JSON page, not a ranged representation.
    // Leave direct denial/error statuses to getJson (especially 403).
    if (response.status === 200) {
      const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (response.ok !== true || mime !== "application/json" ||
          response.headers.get("content-range") !== null) {
        throw new Error("Incomplete manage slots JSON receipt");
      }
    }
    return response;
  };
  const filter = normalizeSlotFilter(status);
  const rows: ManageSlotRow[] = [];
  const seen = new Set<string>();
  const observedCounts = new Map<string, number>();
  let first: ManageSlotsResponse | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    if (signal?.aborted) return { status: "unavailable" };
    const offset = page * PAGE_SIZE;
    const path = "/api/manage/events/" + encodedEventId +
      "/slots?status=" + filter + "&offset=" + offset;
    const result = await getJson<unknown>(readFetch, path, signal);
    // A custom fetch may resolve after cancellation; never return stale rows.
    if (signal?.aborted) return { status: "unavailable" };
    if (result.status !== "ok") return result;
    const parsed = ManageSlotsResponseSchema.safeParse(result.data);
    if (!parsed.success) return { status: "unavailable" };
    const data = parsed.data;
    // The API derives total from the three status counts. A conflicting or
    // unsafe snapshot must not be shown as authoritative management totals.
    if (!validSlotCounts(data)) {
      return { status: "unavailable" };
    }
    if (data.event.id !== eventId || data.offset !== offset || data.pageSize !== PAGE_SIZE ||
        data.statusFilter !== filter || data.slots.length > PAGE_SIZE ||
        data.slots.some(slot => slot.event_id !== eventId || (filter !== "all" && slot.status !== filter))) {
      return { status: "unavailable" };
    }
    if (first === null) {
      first = data;
    } else if (data.total !== first.total ||
               JSON.stringify(data.counts) !== JSON.stringify(first.counts) ||
               data.event.title !== first.event.title ||
               data.event.accent_color !== first.event.accent_color ||
               data.event.slot_part_gap_minutes !== first.event.slot_part_gap_minutes ||
               JSON.stringify(data.event.parts) !== JSON.stringify(first.event.parts) ||
               data.isAdmin !== first.isAdmin || data.pendingCount !== first.pendingCount) {
      // Concurrent mutations can change the snapshot; never stitch mixed pages together.
      return { status: "unavailable" };
    }
    for (const slot of data.slots) {
      if (seen.has(slot.id)) return { status: "unavailable" };
      // Both CURRENT and Hono order by start_time and sort_order ASC (NULL
      // first in SQLite). Detect reversals within or across pages without
      // re-sorting, which could hide an inconsistent offset snapshot. Hono
      // also orders equal numeric keys by id ASC; check provable text ties.
      const previous = rows[rows.length - 1];
      if (previous && slotOrderReversed(previous, slot)) return { status: "unavailable" };
      // A stable total can hide status drift between pages. Every delivered
      // status bucket must be a subset of the first snapshot's counts, even
      // for a capped all-status list. Keep unknown legacy status keys when
      // explicitly present; never read an inherited object property.
      const observed = (observedCounts.get(slot.status) ?? 0) + 1;
      const expected = slotCount(first, slot.status);
      if (observed > expected) return { status: "unavailable" };
      observedCounts.set(slot.status, observed);
      seen.add(slot.id);
      rows.push(slot);
    }
    // Counts and rows are produced by the same SQL statement on every page.
    // A short final page must match the first admitted count exactly. A full
    // page that reaches that count is also terminal: requesting the next
    // empty page adds no rows or completeness evidence for that snapshot.
    // At the 500-row cap, additional records are intentionally omitted.
    const expectedMatches = filter === "all" ? first.total : slotCount(first, filter);
    if (!Number.isSafeInteger(expectedMatches) || expectedMatches < 0 ||
        rows.length > expectedMatches ||
        (data.slots.length < PAGE_SIZE && rows.length !== expectedMatches)) {
      return { status: "unavailable" };
    }
    if (rows.length === expectedMatches) break;
  }
  if (first === null) return { status: "unavailable" };
  return { status: "ok", data: { ...first, slots: rows, offset: 0, atLimit: rows.length === MAX_PAGES * PAGE_SIZE } };
}
