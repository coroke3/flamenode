/** MIG-0724 U02: read-only Manage video queue; CURRENT caps list at 200, Hono at 100/request. */
import { ManageVideosResponseSchema, type ManageVideosResponse } from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";

const PAGE_SIZE = 100;
const MAX_ROWS = 200;
export const VIDEO_FILTERS = [
  { value: "all", label: "すべて" },
  { value: "review", label: "審査待ち" },
  { value: "public", label: "公開" },
  { value: "private", label: "非公開" },
  { value: "closed", label: "無効" },
] as const;
const STATUSES = ["pending", "public", "private", "voided"] as const;
export function normalizeVideoFilter(raw: string | null | undefined): string {
  if (raw === "" || raw === "all") return "";
  if (raw === undefined || raw === null) return "review";
  if (VIDEO_FILTERS.some(f => f.value === raw) || STATUSES.some(s => s === raw)) return raw;
  return "review";
}
/** Admit an exact route segment before a read or protected queue link.
 * WHATWG URLs normalize dot segments; encodeURIComponent throws on
 * unpaired UTF-16 surrogates. Preserve every other encoded legacy ID.
 */
export function encodeManageVideoSegment(value: string): string | null {
  if (typeof value !== "string" || !value || value === "." || value === "..") return null;
  try { return encodeURIComponent(value); } catch { return null; }
}
/** These protected reads must be receipts from the requested endpoint,
 * not a followed login redirect, an opaque response or a synthetic 3xx.
 * Keep the common direct HTTP status mapping (including 401/403/404).
 */
export function readManageVideoJson(fetchFn: OpsFetch, path: string, signal?: AbortSignal): Promise<OpsResult<unknown>> {
  return getJson<unknown>(async (input, init) => {
    const response = await fetchFn(input, { ...init, redirect: "error" });
    if (response.redirected || response.type === "opaqueredirect" ||
        response.type === "opaque" || response.status === 0 ||
        (response.status >= 300 && response.status < 400)) {
      throw new Error("Unexpected manage video read redirect or opaque receipt");
    }
    return response;
  }, path, signal);
}
// CURRENT distinguishes the group label "無効" from the exact voided status.
function expectedFilterLabel(filter: string): string | undefined {
  if (filter === "") return "すべて";
  if (filter === "pending") return "審査待ち";
  if (filter === "voided") return "無効化";
  return VIDEO_FILTERS.find(item => item.value === filter)?.label;
}
function validQueueRows(page: ManageVideosResponse, eventId: string, filter: string, offset: number, limit: number): boolean {
  const label = expectedFilterLabel(filter);
  if (label === undefined || page.filterLabel !== label ||
    page.event.id !== eventId || page.statusFilter !== filter ||
    page.offset !== offset || page.pageSize !== PAGE_SIZE || page.rows.length > limit ||
    page.pendingCount < 0 || !Number.isSafeInteger(page.pendingCount)) return false;
  // Match CURRENT/Hono group aliases; the all filter also admits legacy statuses.
  const expectedStatus = filter === "review" ? "pending" : filter === "closed" ? "voided" : filter;
  if (page.isReviewFilter !== (expectedStatus === "pending")) return false;
  // Hono derives the pending count and queue in the same SQL statement.
  // A review page/combined list must contain its exact slice of that count.
  if (page.isReviewFilter && page.rows.length !== Math.min(limit, Math.max(0, page.pendingCount - offset))) return false;
  // A malformed page must never be interpreted as authorized event data.
  for (const row of page.rows) {
    if ((expectedStatus !== "" && row.visibility_status !== expectedStatus) ||
      encodeManageVideoSegment(row.id) === null || !Number.isSafeInteger(row.created_at) || row.required_unanswered_count < 0 ||
      !Number.isSafeInteger(row.required_unanswered_count)) return false;
  }
  return true;
}

/** The all-filter includes every status, including legacy statuses. At the
 * CURRENT 200-row cap some pending rows may lie outside the visible prefix.
 * A short traversal is complete; its pending rows must exactly match count.
 */
function validAllPendingCount(filter: string, pendingCount: number, visiblePending: number, complete: boolean): boolean {
  return filter !== "" || (visiblePending <= pendingCount && (!complete || visiblePending === pendingCount));
}

/** Defense at the direct presenter seam as well as the actual GET client. */
export function validManageVideosReceipt(page: ManageVideosResponse, eventId: string, filter: string): boolean {
  if (!validQueueRows(page, eventId, filter, 0, MAX_ROWS)) return false;
  const seen = new Set<string>();
  let pending = 0;
  for (const row of page.rows) {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    if (row.visibility_status === "pending") pending += 1;
  }
  return validAllPendingCount(filter, page.pendingCount, pending, page.rows.length < MAX_ROWS);
}
function validPage(raw: unknown, eventId: string, filter: string, offset: number): ManageVideosResponse | null {
  const parsed = ManageVideosResponseSchema.safeParse(raw);
  if (!parsed.success) return null;
  return validQueueRows(parsed.data, eventId, filter, offset, PAGE_SIZE) ? parsed.data : null;
}
function sameHeader(a: ManageVideosResponse, b: ManageVideosResponse): boolean {
  return a.isAdmin === b.isAdmin &&
    a.event.id === b.event.id &&
    a.event.title === b.event.title &&
    a.event.accent_color === b.event.accent_color &&
    a.pendingCount === b.pendingCount &&
    a.canApproveVideoStatus === b.canApproveVideoStatus &&
    a.statusFilter === b.statusFilter &&
    a.filterLabel === b.filterLabel &&
    a.isReviewFilter === b.isReviewFilter;
}
// CURRENT and Hono use created_at DESC, id DESC (SQLite BINARY). JS's
// UTF-16 string comparison reverses some BMP/supplementary Unicode pairs.
// Compare UTF-8 bytes only on timestamp ties; route admission already rejects
// malformed surrogate strings. Do not reorder an incoherent server receipt.
function descendingBinaryId(previous: Uint8Array, next: Uint8Array): boolean {
  const length = Math.min(previous.length, next.length);
  for (let i = 0; i < length; i++) {
    if (previous[i] !== next[i]) return previous[i]! > next[i]!;
  }
  return previous.length > next.length;
}
export function createManageVideosApi(fetchFn: OpsFetch) {
  return {
    async getList(eventId: string, rawFilter: string | null | undefined, signal?: AbortSignal):
      Promise<OpsResult<ManageVideosResponse>> {
      if (signal?.aborted) return { status: "unavailable" };
      const eventPath = encodeManageVideoSegment(eventId);
      if (eventPath === null) return { status: "unavailable" };
      const filter = normalizeVideoFilter(rawFilter);
      const seen = new Set<string>();
      let first: ManageVideosResponse | null = null;
      const combined: ManageVideosResponse["rows"] = [];
      const encoder = new TextEncoder();
      let visiblePending = 0;
      let previous: { createdAt: number; id: Uint8Array } | null = null;
      for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
        if (signal?.aborted) return { status: "unavailable" };
        const url = `/api/manage/events/${eventPath}/videos?status=${encodeURIComponent(filter)}&offset=${offset}`;
        const result = await readManageVideoJson(fetchFn, url, signal);
        if (result.status !== "ok") return result;
        const page = validPage(result.data, eventId, filter, offset);
        if (!page || (first && !sameHeader(first, page))) return { status: "unavailable" };
        if (!first) first = page;
        for (const row of page.rows) {
          if (seen.has(row.id)) return { status: "unavailable" };
          const id = encoder.encode(row.id);
          if (previous && (row.created_at > previous.createdAt ||
              (row.created_at === previous.createdAt && !descendingBinaryId(previous.id, id)))) {
            return { status: "unavailable" };
          }
          previous = { createdAt: row.created_at, id };
          seen.add(row.id);
          combined.push(row);
          if (row.visibility_status === "pending") visiblePending += 1;
        }
        if (!validAllPendingCount(filter, page.pendingCount, visiblePending, page.rows.length < PAGE_SIZE)) {
          return { status: "unavailable" };
        }
        if (page.rows.length < PAGE_SIZE ||
            (page.isReviewFilter && combined.length === page.pendingCount)) break;
      }
      if (!first || signal?.aborted) return { status: "unavailable" };
      return { status: "ok", data: { ...first, offset: 0, rows: combined } };
    },
  };
}
