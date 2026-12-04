/** MIG-0731 U01: Ops admin users query adapter. Authorization stays in Hono. */
import {
  AdminUsersResponseSchema,
  AdminUserDetailResponseSchema,
  AdminUserEditResponseSchema,
  type AdminUserDetailResponse,
  type AdminUserEditResponse,
  type AdminUsersResponse,
  type AdminUsersView,
} from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";

export type UsersTab = AdminUsersView | "links";
export type UsersQuery = {
  view?: string | null;
  q?: string | null;
  status?: string | null;
  page?: string | null;
  /** Repeated q is not a scalar CURRENT search; never silently widen it. */
  ambiguousSearch?: boolean;
};
export type UsersReadResult = OpsResult<AdminUsersResponse> |
  { status: "redirect"; to: "/admin/x-link-requests" };

/** CURRENT: unknown views map to discord; old view=links redirects. */
export function normalizeUsersTab(view?: string | null): UsersTab {
  if (view === "links") return "links";
  if (view === "xid" || view === "permissions") return view;
  return "discord";
}

/** Next's CURRENT searchParams returns repeated keys as arrays. View/status
 * arrays never match the scalar choices, and repeated page values clamp to 1.
 * A repeated q cannot be trimmed by CURRENT, so stop instead of issuing a
 * different (possibly unfiltered) privileged read. */
export function usersQueryFromSearchParams(params: URLSearchParams): UsersQuery {
  const single = (key: string): string | null => {
    const values = params.getAll(key);
    return values.length === 1 ? values[0] : null;
  };
  return {
    view: normalizeUsersTab(single("view")),
    q: single("q"),
    status: single("status"),
    page: single("page"),
    ambiguousSearch: params.getAll("q").length > 1,
  };
}

/** Keep query keys and paging compatible with CURRENT; backend clamps the page. */
export function usersListPath(query: UsersQuery = {}): string {
  const params = new URLSearchParams();
  const view = normalizeUsersTab(query.view);
  params.set("view", view);
  if (view !== "permissions") {
    if (query.q) params.set("q", query.q);
    if (view === "discord" && query.status) params.set("status", query.status);
    if (query.page) params.set("page", query.page);
  }
  return "/api/admin-read/users?" + params.toString();
}

const USER_PAGE_SIZE = 50;
export const LINKED_X_LIMIT = 100;

/** Match the Hono clampPage contract, including safe SQLite OFFSET. */
function expectedUsersPage(rawPage: string | null | undefined): number {
  const raw = Number(rawPage || "1");
  const candidate = Math.floor(raw);
  const offset = (candidate - 1) * USER_PAGE_SIZE;
  return Number.isFinite(raw) && raw >= 1 && Number.isSafeInteger(candidate) &&
    Number.isSafeInteger(offset) && offset >= 0 ? candidate : 1;
}

/** The producer uses raw numeric timestamp DESC, not displayed date order.
 * Equal timestamps have no secondary ordering requirement. */
function hasDescendingTimestamp<T>(rows: readonly T[], timestamp: (row: T) => number): boolean {
  let previous = Infinity;
  for (const row of rows) {
    const value = timestamp(row);
    if (!Number.isFinite(value) || value > previous) return false;
    previous = value;
  }
  return true;
}

/** Hono orders all three X-ID collections by the raw TEXT primary key.
 * SQLite BINARY compares UTF-8 bytes; localeCompare and UTF-16 code-unit
 * ordering differ for legacy Unicode IDs. Never sort or normalize a receipt.
 */
function hasAscendingXId<T>(rows: readonly T[], idOf: (row: T) => string): boolean {
  const encoder = new TextEncoder();
  let previous: Uint8Array | undefined;
  for (const row of rows) {
    const bytes = encoder.encode(idOf(row));
    if (previous) {
      let i = 0;
      while (i < previous.length && i < bytes.length && previous[i] === bytes[i]) i++;
      if (i === bytes.length || (i < previous.length && previous[i] > bytes[i])) return false;
    }
    previous = bytes;
  }
  return true;
}

/** Only verify status predicates whose exact producer fields are present.
 * Do not guess TOS, Discord identity, or text-search membership from the DTO.
 * Unknown status values are unfiltered by Hono. */
function matchesProjectedDiscordStatus(row: AdminUsersResponse["users"][number], status: string): boolean {
  switch (status) {
    case "active": return row.is_banned === 0;
    case "banned": return row.is_banned === 1;
    case "admin": return row.role === "admin";
    case "moderator": return row.role === "moderator";
    case "can_create_events": return row.can_create_events === 1;
    case "no_active_x": return row.active_x_user_id === null;
    default: return true;
  }
}

function validUserList(data: AdminUsersResponse, query: UsersQuery): boolean {
  const view = normalizeUsersTab(query.view);
  const q = view === "permissions" ? "" : query.q || "";
  const status = view === "discord" ? query.status || "" : "";
  const page = expectedUsersPage(view === "permissions" ? null : query.page);
  if (data.view !== view || data.q !== q || data.status !== status ||
      data.paging.page !== page || data.paging.pageSize !== USER_PAGE_SIZE ||
      !Number.isSafeInteger(data.paging.total) || data.paging.total < 0) return false;
  // Each view has a distinct result namespace. COUNT and rows share one
  // Hono statement, so a late page cannot exceed its remaining capacity.
  if (view !== "discord" && data.users.length !== 0 ||
      view !== "xid" && data.xUsers.length !== 0 ||
      view === "permissions" && data.paging.total !== 0) return false;
  const rows = view === "discord" ? data.users : data.xUsers;
  // The Hono COUNT and page rows use the same predicate in one statement.
  // A short in-range page is as contradictory as an oversized one. Legitimate
  // out-of-range pages and the explicit empty degraded receipt remain valid.
  const expected = Math.min(USER_PAGE_SIZE,
    Math.max(0, data.paging.total - (page - 1) * USER_PAGE_SIZE));
  if (rows.length !== expected ||
      rows.some(row => !row.id) || new Set(rows.map(row => row.id)).size !== rows.length) return false;
  if (view === "discord" && (!hasDescendingTimestamp(data.users, row => row.created_at) ||
      !data.users.every(row => matchesProjectedDiscordStatus(row, status) &&
        Array.isArray(row.linked_x_user_ids) &&
        hasAscendingXId(row.linked_x_user_ids, id => id)))) return false;
  if (view === "xid" && !hasAscendingXId(data.xUsers, row => row.id)) return false;
  // The producer only loads policy settings on the permissions view.
  // Degraded responses never contain settings, even on that view.
  if ((view !== "permissions" || data.degraded) &&
      (data.permissionSettings.default_editable_fields !== null ||
        data.permissionSettings.upcoming_editable_fields !== null)) return false;
  if (data.degraded && data.paging.total !== 0) return false;
  return data.xUsers.every(row => {
    const count = row.linked_auth_user_count;
    if (!Number.isSafeInteger(count) || count < 0 ||
        !Number.isSafeInteger(row.active_holder_count) || row.active_holder_count < 0 ||
        row.active_holder_count > count) return false;
    // The primary ID and COUNT use the same link predicate. The primary
    // name is selected with an inner join and may differ for orphan links.
    // A legacy empty-string ID is not SQL NULL; do not infer its validity.
    return count === 0
      ? row.primary_auth_user_id === null && row.primary_auth_user_name === null
      : row.primary_auth_user_id !== null;
  });
}

// Match the current Hono detail producer's independent LIMITs and exact
// audit predicates. The two audit lists may legitimately share a row.
function validUserDetail(data: AdminUserDetailResponse, id: string): boolean {
  if (data.user.id !== id || data.xIds.length > LINKED_X_LIMIT ||
      data.recentVideos.length > 20 || data.linkRequests.length > 10 ||
      data.recentByOperator.length > 15 || data.recentOnUser.length > 15) return false;
  // Each producer list selects distinct primary-key rows. Empty IDs cannot
  // identify a navigable record; repeated IDs would repeat privileged data
  // and React keys. Audit rows may legitimately appear in BOTH timelines,
  // so validate the lists separately rather than deduplicating across them.
  for (const rows of [data.xIds, data.recentVideos, data.linkRequests,
    data.recentByOperator, data.recentOnUser]) {
    if (rows.some(row => !row.id) ||
        new Set(rows.map(row => row.id)).size !== rows.length) return false;
  }
  // Each history is ordered independently by its selected SQL timestamp.
  // Do not sort, fill, or deduplicate across timelines to repair a receipt.
  if (!hasAscendingXId(data.xIds, row => row.id) ||
      !hasDescendingTimestamp(data.recentVideos, row => row.created_at) ||
      !hasDescendingTimestamp(data.linkRequests, row => row.requested_at) ||
      !hasDescendingTimestamp(data.recentByOperator, row => row.created_at) ||
      !hasDescendingTimestamp(data.recentOnUser, row => row.created_at)) return false;
  if (!data.recentByOperator.every(row => row.actor_user_id === id) ||
      !data.recentOnUser.every(row => row.target_id === id)) return false;
  if (![data.likeCount, data.bookmarkCount].every(count => Number.isSafeInteger(count) && count >= 0)) return false;
  // Hono's interaction query is empty without a nonempty active X identity.
  return !!data.user.active_x_user_id || (data.likeCount === 0 && data.bookmarkCount === 0);
}

/** Keep a user ID in one URL path segment. Dot segments are normalized by
 * browser URL resolution even when encodeURIComponent is used. Malformed
 * UTF-16 must return an unavailable result, not reject the read promise.
 * Match the existing guarded write ID admission without changing server IDs.
 */
function encodeUserReadId(id: string): string | null {
  if (typeof id !== "string" || !id || id === "." || id === ".." ||
      /[\u0000-\u001f\u007f]/.test(id)) return null;
  try { return encodeURIComponent(id); }
  catch { return null; }
}

/** An unaddressable persisted ID stays visible as text, not a navigable URL. */
export function adminResourceHref(
  prefix: "/admin/users/" | "/admin/videos/" | "/user/",
  id: string,
): string | undefined {
  const encoded = encodeUserReadId(id);
  return encoded === null ? undefined : prefix + encoded;
}

/** Only the registered Ops user-detail route uses React Router. Its path
 * decoder converts a literal %2F in an ID into a slash. Do not navigate to
 * a different user for that ambiguous legacy identifier. The direct API
 * path and other document links retain their existing encoding contract.
 */
export function adminUserDetailRouteHref(id: string): string | undefined {
  if (/%2f/i.test(id)) return undefined;
  return adminResourceHref("/admin/users/", id);
}

/** Query IDs do not have the browser's dot-segment semantics. Keep their exact
 * original encoding; a malformed UTF-16 value has no lossless URL encoding.
 */
export function adminAuditHref(key: "actor" | "record", id: string): string | undefined {
  if (!id) return undefined;
  try { return "/admin/audit?" + key + "=" + encodeURIComponent(id); }
  catch { return undefined; }
}

/** MIG-0731 private reads accept only a direct receipt from the requested API.
 * Keep the shared MIG-0707 result/authorization mapping unchanged.
 */
const ADMIN_READ_RECEIPT_DEADLINE_MS = 5_000;
export async function getAdminReadJson(
  fetchFn: OpsFetch, path: string, signal?: AbortSignal,
): Promise<OpsResult<unknown>> {
  if (signal?.aborted) return { status: "unavailable" };
  const controller = new AbortController();
  let resolveAbort: ((result: OpsResult<unknown>) => void) | undefined;
  const aborted = new Promise<OpsResult<unknown>>(resolve => { resolveAbort = resolve; });
  const abortRead = () => {
    controller.abort();
    resolveAbort?.({ status: "unavailable" });
  };
  const timer = setTimeout(abortRead, ADMIN_READ_RECEIPT_DEADLINE_MS);
  const onAbort = () => abortRead();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) abortRead();
  try {
    return await Promise.race([
      getJson<unknown>(async (url, init) => {
        const response = await fetchFn(url, {
          ...init, redirect: "error", signal: controller.signal,
        });
        if (response.redirected || response.type === "opaqueredirect" ||
            response.type === "opaque" || response.type === "error" ||
            !Number.isInteger(response.status) || response.status < 200 || response.status > 599 ||
            // Every mapped status is part of the same final HTTP receipt. Native
            // Fetch guarantees this relation; injected responses must prove it too.
            response.ok !== (response.status >= 200 && response.status < 300) ||
            (response.status >= 300 && response.status < 400) ||
            // A successful private read must also be a complete JSON representation.
            (response.status === 200 &&
              (response.headers?.get("content-range") != null ||
               response.headers?.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"))) {
          throw new Error("unexpected_admin_read_receipt");
        }
        return response;
      }, path, controller.signal),
      aborted,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** A malformed or misplaced 200 response must never be rendered as a privileged user list. */
export function createAdminUsersApi(fetchFn: OpsFetch = (path, init) => fetch(path, init)) {
  return {
    async getUserEdit(id: string, signal?: AbortSignal): Promise<OpsResult<AdminUserEditResponse>> {
      if (!id) return { status: "notFound" };
      const encoded = encodeUserReadId(id);
      if (encoded === null) return { status: "unavailable" };
      const result = await getAdminReadJson(fetchFn,
        "/api/admin-read/users/" + encoded + "/edit", signal);
      if (result.status !== "ok") return result;
      const parsed = AdminUserEditResponseSchema.safeParse(result.data);
      if (!parsed.success || parsed.data.user.id !== id) return { status: "unavailable" };
      const { xUserIds, truncated } = parsed.data;
      if (xUserIds.length > LINKED_X_LIMIT ||
          (truncated && xUserIds.length !== LINKED_X_LIMIT) ||
          xUserIds.some(x => !x) || new Set(xUserIds).size !== xUserIds.length ||
          !hasAscendingXId(xUserIds, id => id)) {
        return { status: "unavailable" };
      }
      return { status: "ok", data: parsed.data };
    },
    async getUserDetail(id: string, signal?: AbortSignal): Promise<OpsResult<AdminUserDetailResponse>> {
      if (!id) return { status: "notFound" };
      const encoded = encodeUserReadId(id);
      if (encoded === null) return { status: "unavailable" };
      const result = await getAdminReadJson(fetchFn,
        "/api/admin-read/users/" + encoded, signal);
      if (result.status !== "ok") return result;
      const parsed = AdminUserDetailResponseSchema.safeParse(result.data);
      return parsed.success && validUserDetail(parsed.data, id)
        ? { status: "ok", data: parsed.data } : { status: "unavailable" };
    },
    async getUsers(query: UsersQuery = {}, signal?: AbortSignal): Promise<UsersReadResult> {
      // Bind the response scope to the scalar filters actually sent on the wire.
      const requestedQuery: UsersQuery = {
        view: query.view, q: query.q, status: query.status, page: query.page,
        ambiguousSearch: query.ambiguousSearch,
      };
      if (normalizeUsersTab(requestedQuery.view) === "links") {
        return { status: "redirect", to: "/admin/x-link-requests" };
      }
      if (requestedQuery.ambiguousSearch) return { status: "unavailable" };
      const result = await getAdminReadJson(fetchFn, usersListPath(requestedQuery), signal);
      if (result.status !== "ok") return result;
      const parsed = AdminUsersResponseSchema.safeParse(result.data);
      return parsed.success && validUserList(parsed.data, requestedQuery)
        ? { status: "ok", data: parsed.data } : { status: "unavailable" };
    },
  };
}

/** Pagination preserves the CURRENT search and status filters. */
export function usersPageHref(query: UsersQuery, page: number): string {
  const params = new URLSearchParams();
  const view = normalizeUsersTab(query.view);
  params.set("view", view);
  if (query.q && view !== "permissions") params.set("q", query.q);
  if (query.status && view === "discord") params.set("status", query.status);
  params.set("page", String(page));
  return "/admin/users?" + params.toString();
}
