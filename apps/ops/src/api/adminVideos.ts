import { AdminVideosResponseSchema, type AdminVideosResponse } from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";

/** Preserve the displayed row even if a persisted identifier cannot round-trip.
 * Keep query-only audit IDs distinct from path-segment IDs: the audit reader
 * trims its record filter, while the video readers use the exact path ID.
 */
export function adminVideoRowLinks(videoId: string, event: string, isReview: boolean): {
  detail?: string;
  content?: string;
  members?: string;
  audit?: string;
} {
  const links: { detail?: string; content?: string; members?: string; audit?: string } = {};
  if (!videoId || /[\u0000-\u001f\u007f]/.test(videoId)) return links;
  let encoded: string;
  try { encoded = encodeURIComponent(videoId); }
  catch { return links; }

  if (videoId === videoId.trim()) {
    links.audit = "/admin/audit?table=videos&record=" + encoded;
  }
  // Browser dot-segment normalization and React Router's decoded %2F
  // handling can map a persisted ID to another route. Do not guess its ID.
  if (videoId.length > 256 || videoId === "." || videoId === ".." || /%2f/i.test(videoId)) {
    return links;
  }
  const path = "/admin/videos/" + encoded;
  // CURRENT review queue contentHref enters the Personal SPA in normal
  // privilege mode, independently of the review-event context. Keep the
  // same exact router-safe ID and let the Personal host authorize the read.
  if (isReview) links.content = "/dashboard/edit/" + encoded;
  // MIG-0730's current staged member client has a narrower ID admission
  // contract. Keep its links separate until the two owner lanes integrate.
  if (videoId.length <= 64 && videoId === videoId.trim() && !/[\/\\]/.test(videoId)) {
    links.members = path + "/members";
  }
  try {
    links.detail = isReview && event ? path + "?event=" + encodeURIComponent(event) : path;
  } catch {
    // An unencodable review context must not silently become unscoped.
  }
  return links;
}

/** MIG-0729 U01: preserve CURRENT /admin/videos query keys and first-value semantics. */
export type AdminVideoFilters = {
  q: string;
  status: string;
  event: string;
  page: number;
};
const FILTERS = new Set(["review", "public", "private", "closed", "pending", "voided"]);
export const ADMIN_VIDEO_PAGE_SIZE = 50;

export function parseAdminVideoFilters(search: string): AdminVideoFilters {
  const params = new URLSearchParams(search);
  const rawPage = params.get("page") ?? "1";
  // Match apps/api/src/routes/adminRead/shared.ts#clampPage. CURRENT accepts
  // numeric page representations such as "0003" and "3.8"; reject unsafe D1 offsets.
  const raw = Number(rawPage);
  const candidate = Math.floor(raw);
  const offset = (candidate - 1) * ADMIN_VIDEO_PAGE_SIZE;
  const valid = Number.isFinite(raw) && raw >= 1 &&
    Number.isSafeInteger(candidate) && Number.isSafeInteger(offset) &&
    offset >= 0;
  const page = valid ? candidate : 1;
  // CURRENT firstSearchParamValue trims the first value only, even when
  // duplicate keys follow it. The Hono reader uses the supplied strings
  // literally, so normalize at this UI boundary before requesting its DTO.
  const rawStatus = (params.get("status") ?? "").trim();
  return {
    q: (params.get("q") ?? "").trim(),
    status: FILTERS.has(rawStatus) ? rawStatus : "",
    event: (params.get("event") ?? "").trim(),
    page,
  };
}

export function buildAdminVideoHref(
  filters: Pick<AdminVideoFilters, "q" | "status" | "event">,
  page?: number,
): string {
  const params = new URLSearchParams();
  if (filters.q) params.set("q", filters.q);
  if (filters.status) params.set("status", filters.status);
  if (filters.event) params.set("event", filters.event);
  if (page !== undefined) params.set("page", String(page));
  const query = params.toString();
  return query ? `/admin/videos?${query}` : "/admin/videos";
}

/** React Router GET form navigation: only q/status/event survive a filter change; page resets to 1. */
export function adminVideoFilterHref(fields: Pick<FormData, "get">): string {
  const value = (key: string) => {
    const raw = fields.get(key);
    return typeof raw === "string" ? raw.trim() : "";
  };
  const status = value("status");
  return buildAdminVideoHref({
    q: value("q"),
    status: FILTERS.has(status) ? status : "",
    event: value("event"),
  });
}

export function adminVideoTotalPages(paging: AdminVideosResponse["paging"]): number {
  if (!Number.isSafeInteger(paging.total) || paging.total <= 0) return 1;
  if (!Number.isSafeInteger(paging.pageSize) || paging.pageSize <= 0) return 1;
  return Math.ceil(paging.total / paging.pageSize);
}

/** The read producer can explicitly report a failed/partial result at HTTP
 * 200. Never present that as an authoritative empty result or as a usable
 * page. For a healthy stale page number, offer a bounded recovery link
 * instead of displaying an inverted range or making automatic extra GETs.
 */
export function adminVideoListRecovery(data: Pick<AdminVideosResponse, "degraded" | "paging">):
  { kind: "degraded" } | { kind: "outOfRange"; lastPage: number } | null {
  if (data.degraded) return { kind: "degraded" };
  const lastPage = adminVideoTotalPages(data.paging);
  return data.paging.page > lastPage ? { kind: "outOfRange", lastPage } : null;
}

// One budget per private GET, spanning headers and JSON. Keep the shared
// status mapper and the existing list/detail receipt classifications.
const ADMIN_VIDEO_READ_DEADLINE_MS = 5_000;

function discardUnreadAdminVideoReceipt(response: Response): void {
  try {
    void Promise.resolve(response.body?.cancel()).catch(() => {});
  } catch { /* Never delay the read outcome on stream disposal. */ }
}

export async function readAdminVideoJson(
  fetchFn: OpsFetch, path: string, signal: AbortSignal | undefined,
  admit: (response: Response) => void,
): Promise<OpsResult<unknown>> {
  const unavailable = { status: "unavailable" } as const;
  if (signal?.aborted) return unavailable;
  const controller = new AbortController();
  const requestSignal = controller.signal;
  let finish!: (result: typeof unavailable) => void;
  const retired = new Promise<typeof unavailable>(resolve => { finish = resolve; });
  const retire = () => { finish(unavailable); controller.abort(); };
  let unread: Response | null = null;
  let timedOut = false;
  let directForbidden = false;
  signal?.addEventListener("abort", retire, { once: true });
  if (signal?.aborted) retire();
  const timer = setTimeout(() => { timedOut = true; retire(); }, ADMIN_VIDEO_READ_DEADLINE_MS);
  try {
    if (requestSignal.aborted) return unavailable;
    const pending = getJson<unknown>(async (input, init) => {
      const received = await fetchFn(input, { ...init, redirect: "manual" });
      if (requestSignal.aborted) {
        discardUnreadAdminVideoReceipt(received);
        throw new Error("Retired admin video receipt");
      }
      unread = received;
      admit(received);
      directForbidden = received.status === 403;
      return new Proxy(received, {
        get(target, property) {
          if (property === "json") return () => {
            if (requestSignal.aborted) throw new Error("Retired admin video body");
            const decoding = target.json();
            unread = null;
            return decoding;
          };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }, path, requestSignal);
    pending.catch(() => {});
    const result = await Promise.race([pending, retired]);
    if (signal?.aborted) return unavailable;
    // The optional diagnostic must not turn a validated denial into a
    // transient failure that could retain cached private detail.
    if (timedOut) return directForbidden ? { status: "forbidden" } : unavailable;
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", retire);
    if (unread !== null) discardUnreadAdminVideoReceipt(unread);
  }
}

/** Both pages must be direct, complete receipts from the requested endpoint. */
function admitAdminVideoListReceipt(response: Response): void {
  const responseType = response.type;
  const status = response.status;
  const headers = response.headers;
  if (response.redirected || responseType === "opaqueredirect" ||
      responseType === "opaque" || responseType === "error" ||
      !Number.isInteger(status) || status < 200 || status > 599 ||
      response.ok !== (status >= 200 && status < 300) ||
      (status >= 300 && status < 400) ||
      // A range-marked 200 is not a complete JSON list receipt.
      (status === 200 && headers?.has("content-range"))) {
    throw new Error("Unexpected admin video list redirect or incomplete receipt");
  }
  // Hono c.json is the canonical successful private representation.
  // Reject a parseable but contradictory media type before getJson decodes it.
  if (status === 200 && !/^[ \t]*application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i.test(headers?.get("content-type") ?? "")) {
    throw new Error("Unexpected admin video list media type");
  }
}

/** CURRENT and Hono use created_at DESC, id DESC (SQLite BINARY).
 * Validate the producer order; sorting locally would conceal an invalid receipt.
 */
function hasAdminVideoOrder(rows: AdminVideosResponse["videos"]): boolean {
  const encoder = new TextEncoder();
  for (let index = 1; index < rows.length; index++) {
    const previous = rows[index - 1];
    const current = rows[index];
    if (previous.created_at < current.created_at) return false;
    if (previous.created_at !== current.created_at) continue;
    const a = encoder.encode(previous.id);
    const b = encoder.encode(current.id);
    let offset = 0;
    while (offset < a.length && offset < b.length && a[offset] === b[offset]) offset++;
    if (offset === Math.min(a.length, b.length) ? a.length <= b.length : a[offset] < b[offset]) return false;
  }
  return true;
}

/** Validates the complete DTO instead of trusting arbitrary JSON from a privileged read. */
export async function loadAdminVideos(
  fetchFn: OpsFetch,
  search: string,
  signal?: AbortSignal,
): Promise<OpsResult<AdminVideosResponse>> {
  const filters = parseAdminVideoFilters(search);
  const href = buildAdminVideoHref(filters, filters.page);
  const result = await readAdminVideoJson(
    fetchFn,
    `/api/admin-read/videos${href.slice("/admin/videos".length)}`,
    signal, admitAdminVideoListReceipt,
  );
  if (signal?.aborted) return { status: "unavailable" };
  if (result.status !== "ok") return result;
  const parsed = AdminVideosResponseSchema.safeParse(result.data);
  if (!parsed.success) return { status: "unavailable" };
  const data = parsed.data;
  // Privileged lists must belong to the exact search scope. The event offset
  // changes only option rows, NEVER the private video result or its paging.
  // Match adminRead/videos.ts GROUPS and STATUSES: a response echo alone
  // cannot establish that each row belongs to the requested status group.
  // Unfiltered legacy status values and optional review metadata stay valid.
  const expectedRowStatus = filters.status === "review" ? "pending"
    : filters.status === "closed" ? "voided" : filters.status;
  const isReview = filters.status === "review" || filters.status === "pending";
  const validScope = (value: AdminVideosResponse): boolean =>
    value.q === filters.q && value.status === filters.status &&
    value.event === filters.event && value.paging.page === filters.page &&
    value.paging.pageSize === ADMIN_VIDEO_PAGE_SIZE &&
    Number.isSafeInteger(value.paging.total) && value.paging.total >= 0 &&
    value.videos.length <= ADMIN_VIDEO_PAGE_SIZE &&
    // COUNT and LIMIT/OFFSET are from the same Hono page statement.
    // A late or out-of-range page cannot contain more than its remaining rows.
    value.videos.length <= Math.max(0, value.paging.total -
      (filters.page - 1) * ADMIN_VIDEO_PAGE_SIZE) &&
    // The current producer always sends event-option paging metadata and
    // reads total and LIMIT/OFFSET rows in a single SQL statement. A healthy
    // current receipt must include the complete requested page. Keep the
    // intentionally permissive legacy and degraded receipt compatibility.
    (value.eventOptionsPaging === undefined || value.degraded ||
      value.videos.length === Math.min(ADMIN_VIDEO_PAGE_SIZE, Math.max(0,
        value.paging.total - (filters.page - 1) * ADMIN_VIDEO_PAGE_SIZE))) &&
    // Current Hono receipts always include per-row review summaries for
    // review/pending and never for other filters. Legacy receipts without
    // eventOptionsPaging may still have missing summary metadata. Degraded
    // receipts are handled by the existing explicit recovery screen.
    (value.eventOptionsPaging === undefined || value.degraded ||
      (value.reviewSummaries === (isReview ? "included" : "not_requested") &&
        value.videos.every(video => (video.review !== undefined) === isReview))) &&
    // Current healthy receipts must preserve the same database order as CURRENT.
    // Do not apply new admission rules to legacy or explicitly degraded receipts.
    (value.eventOptionsPaging === undefined || value.degraded || hasAdminVideoOrder(value.videos)) &&
    new Set(value.videos.map(video => video.id)).size === value.videos.length &&
    value.videos.every(video =>
      (!expectedRowStatus || video.status === expectedRowStatus) &&
      (video.review === undefined ||
        (Number.isSafeInteger(video.review.required_unanswered_count) &&
          video.review.required_unanswered_count >= 0)));
  const firstPaging = data.eventOptionsPaging;
  if (!validScope(data) || data.events.length > 100 ||
      new Set(data.events.map(event => event.id)).size !== data.events.length ||
      (firstPaging && (firstPaging.offset !== 0 ||
        (firstPaging.hasMore && (data.degraded || data.events.length !== 100))))) {
    return { status: "unavailable" };
  }

  // FIX-507 (PR #509): offset applies only to event options. The current
  // server echoes offset and whether another supported page exists. Keep the
  // bounded count fallback for legacy receipts without paging metadata.
  // At most two calls; exactly 100 options with hasMore=false need only one.
  if (!data.degraded && (firstPaging?.hasMore ?? (data.events.length === 100))) {
    const next = await readAdminVideoJson(
      fetchFn,
      `/api/admin-read/videos${href.slice("/admin/videos".length) || "?"}${href.includes("?") ? "&" : ""}offset=100`,
      signal, admitAdminVideoListReceipt,
    );
    if (signal?.aborted) return { status: "unavailable" };
    if (next.status !== "ok") return next;
    const second = AdminVideosResponseSchema.safeParse(next.data);
    if (!second.success) return { status: "unavailable" };
    const secondPaging = second.data.eventOptionsPaging;
    if (!validScope(second.data) || second.data.degraded ||
        (firstPaging !== undefined && (secondPaging === undefined || second.data.events.length === 0)) ||
        (secondPaging && (secondPaging.offset !== 100 || secondPaging.hasMore)) ||
        second.data.events.length > 100 ||
        JSON.stringify(second.data.videos) !== JSON.stringify(data.videos) ||
        JSON.stringify(second.data.paging) !== JSON.stringify(data.paging) ||
        second.data.reviewSummaries !== data.reviewSummaries) {
      return { status: "unavailable" };
    }
    const events = [...data.events, ...second.data.events];
    if (new Set(events.map(e => e.id)).size !== events.length) {
      return { status: "unavailable" };
    }
    return { status: "ok", data: { ...data, events } };
  }

  return { status: "ok", data };
}

/** CURRENT Pagination: current +/- 2, first/last page and compact ellipses. */
export function adminVideoPageNumbers(current: number, total: number): (number | "…")[] {
  if (!Number.isFinite(total) || total < 1) return [];
  const safeTotal = Math.floor(total);
  const safeCurrent = Number.isFinite(current) ? Math.min(safeTotal, Math.max(1, Math.floor(current))) : 1;
  const pages: (number | "…")[] = [];
  const start = Math.max(1, safeCurrent - 2);
  const end = Math.min(safeTotal, safeCurrent + 2);
  if (start > 1) {
    pages.push(1);
    if (start > 2) pages.push("…");
  }
  for (let page = start; page <= end; page++) pages.push(page);
  if (end < safeTotal) {
    if (end < safeTotal - 1) pages.push("…");
    pages.push(safeTotal);
  }
  return pages;
}

/**
 * CURRENT src/lib/utils/format.ts#formatRelative parity: 0 and future Unix
 * seconds are valid timestamps. Caller supplies the same rendering clock.
 */
export function adminVideoRelativeLabel(unixSec: number, nowUnixSec = Date.now() / 1000): string {
  if (!Number.isFinite(unixSec) || !Number.isFinite(nowUnixSec)) return "";
  const diff = nowUnixSec - unixSec;
  if (diff < 60) return "今";
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}時間前`;
  if (diff < 2592000) return `${Math.floor(diff / 86400)}日前`;
  if (diff < 31536000) return `${Math.floor(diff / 2592000)}か月前`;
  return `${Math.floor(diff / 31536000)}年前`;
}
