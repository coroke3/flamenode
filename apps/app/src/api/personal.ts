/**
 * Personal SPA read client (MIG-0701) with separate typed X ID mutation adapters.
 * GET /api/personal/* remains private/no-store; mutations are explicit Hono calls.
 *
 * Status mapping (apps/api requireAuth + personalRoutes.onError):
 *   200 -> ok(body)   401 -> anonymous   403 -> banned   anything else / network / bad JSON -> unavailable
 * MIG-0716 slotted only: canonical 404 -> not_found; other reads retain the mapping above.
 * "unavailable" must never be shown as logout or as a role change (UX-AUTH-005).
 */
import {
  EntryIndexResponseSchema, SlottedEntryResponseSchema, UnslottedEntryResponseSchema,
  type EntryIndexResponse, type SlottedEntryResponse, type UnslottedEntryResponse,
} from "@flamenode/contracts";
import { createXidRequestsApi, type XidRequestsApi } from "./xidRequests.js";
import { createXidProfileApi, type XidProfileApi } from "./xidProfile.js";
import type {
  DashboardResponse,
  LibraryResponse,
  OnboardingResponse,
  PersonalSessionResponse,
  PersonalUser,
  SettingsResponse,
} from "@flamenode/contracts";

export type ApiResult<T> =
  | { status: "ok"; data: T }
  | { status: "anonymous" }
  | { status: "banned" }
  | { status: "unavailable" };

export type SessionResult =
  | { status: "ok"; user: PersonalUser }
  | { status: "anonymous" }
  | { status: "banned" }
  | { status: "unavailable" };

export type SessionState = { status: "loading" } | SessionResult;

/** Raw query values from the page URL; the API parses/clamps them exactly like CURRENT. */
export interface LibraryQuery {
  tab?: string | null;
  page?: string | null;
}
export interface SettingsQuery {
  tab?: string | null;
  x?: string | null;
  onboarding?: string | null;
}

export interface PersonalApi {
  /** Optional for migration-only read fixtures; production always supplies this adapter. */
  xidRequests?: XidRequestsApi;
  /** Optional for legacy read-only fixtures; production supplies Hono X ID writes. */
  xidProfile?: XidProfileApi;
  getSession(signal?: AbortSignal): Promise<SessionResult>;
  getDashboard(signal?: AbortSignal): Promise<ApiResult<DashboardResponse>>;
  getLibrary(query: LibraryQuery, signal?: AbortSignal): Promise<ApiResult<LibraryResponse>>;
  getSettings(query: SettingsQuery, signal?: AbortSignal): Promise<ApiResult<SettingsResponse>>;
  getOnboarding(signal?: AbortSignal): Promise<ApiResult<OnboardingResponse>>;
  getEntryIndex(signal?: AbortSignal, offset?: number): Promise<ApiResult<EntryIndexResponse>>;
  /** Initial responses only; continuation and trusted host ownership belong to MIG-0716 U01b. */
  getSlottedEntry(slot: string, signal?: AbortSignal): Promise<ApiResult<SlottedEntryResponse> | { status: "not_found" }>;
  /** Pass raw URLSearchParams.getAll("event_q") values so duplicate keys stay ambiguous. */
  getUnslottedEntry(eventQuery: string | readonly string[], signal?: AbortSignal): Promise<ApiResult<UnslottedEntryResponse>>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

function url(path: string, params: Record<string, string | null | undefined> = {}): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value != null && value !== "") qs.set(key, value);
  }
  const query = qs.toString();
  return query ? `/api/personal/${path}?${query}` : `/api/personal/${path}`;
}

// U01b: the CURRENT unslotted page treats repeated event_q keys as ambiguous.
// Keep every raw value so the API can apply the same empty-query normalization;
// a trusted host must pass searchParams.getAll("event_q"), never .get().
function urlWithRepeatedQuery(path: string, key: string, values: readonly string[]): string {
  const qs = new URLSearchParams();
  for (const value of values) qs.append(key, value);
  const query = qs.toString();
  return query ? `/api/personal/${path}?${query}` : `/api/personal/${path}`;
}

async function read<T>(fetchFn: FetchLike, target: string, signal?: AbortSignal): Promise<ApiResult<T>> {
  if (signal?.aborted) return { status: "unavailable" };
  let res: Response;
  try {
    res = await fetchFn(target, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { accept: "application/json" },
      signal,
    });
  } catch {
    return { status: "unavailable" };
  }
  // Defense in depth for FetchLike adapters: a followed redirect is never
  // accepted as the response for the requested personal API endpoint.
  if (signal?.aborted || res.redirected) return { status: "unavailable" };
  if (res.status === 401) return { status: "anonymous" };
  if (res.status === 403) return { status: "banned" };
  if (res.status !== 200) return { status: "unavailable" };
  try {
    const data = (await res.json()) as T;
    if (signal?.aborted) return { status: "unavailable" };
    return { status: "ok", data };
  } catch {
    return { status: "unavailable" };
  }
}

// U01b: initial Entry reads belong to the active request cycle. In particular,
// an aborted 401/403/404 must not become a decision for a newer route/identity.
// A schema-valid body is still not proof of current authority or page continuity.
async function readInitialEntry<T>(
  fetchFn: FetchLike, target: string, signal: AbortSignal | undefined,
  parse: (value: unknown) => { success: true; data: T } | { success: false },
  allowNotFound: boolean,
): Promise<ApiResult<T> | { status: "not_found" }> {
  const unavailable = { status: "unavailable" } as const;
  if (signal?.aborted) return unavailable;
  try {
    const response = await fetchFn(target, {
      method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { accept: "application/json" }, signal,
    });
    if (signal?.aborted || response.redirected) return unavailable;
    if (response.status === 401) return { status: "anonymous" };
    if (response.status === 403) return { status: "banned" };
    if (response.status !== 200 && !(allowNotFound && response.status === 404)) return unavailable;
    const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mime !== "application/json") return unavailable;

    const body: unknown = await response.json();
    if (signal?.aborted) return unavailable;
    if (response.status === 404) {
      return body !== null && typeof body === "object" && "error" in body &&
        Object.keys(body).length === 1 && Object.keys(body)[0] === "error" && body.error === "not_found"
        ? { status: "not_found" } : unavailable;
    }
    const parsed = parse(body);
    if (signal?.aborted) return unavailable;
    return parsed.success ? { status: "ok", data: parsed.data } : unavailable;
  } catch {
    return unavailable;
  }
}

export function createPersonalApi(fetchFn: FetchLike = (input, init) => fetch(input, init)): PersonalApi {
  return {
    xidRequests: createXidRequestsApi(fetchFn),
    xidProfile: createXidProfileApi(fetchFn),
    async getSession(signal) {
      const r = await read<PersonalSessionResponse>(fetchFn, url("session"), signal);
      if (signal?.aborted) return { status: "unavailable" };
      return r.status === "ok" ? { status: "ok", user: r.data.user } : r;
    },
    getDashboard: (signal) => read(fetchFn, url("dashboard"), signal),
    getLibrary: (q, signal) => read(fetchFn, url("library", { tab: q.tab, page: q.page }), signal),
    getSettings: (q, signal) =>
      read(fetchFn, url("settings", { tab: q.tab, x: q.x, onboarding: q.onboarding }), signal),
    getOnboarding: (signal) => read(fetchFn, url("onboarding"), signal),
    getSlottedEntry: (slot, signal) =>
      readInitialEntry(fetchFn, url("entry/slotted", { slot }), signal, SlottedEntryResponseSchema.safeParse, true),
    async getUnslottedEntry(eventQuery, signal) {
      const target = typeof eventQuery === "string"
        ? url("entry/unslotted", { event_q: eventQuery })
        : urlWithRepeatedQuery("entry/unslotted", "event_q", eventQuery);
      const result = await readInitialEntry(fetchFn, target, signal,
        UnslottedEntryResponseSchema.safeParse, false);
      return result.status === "not_found" ? { status: "unavailable" } : result;
    },
    async getEntryIndex(signal, offset) {
      const result = await read<unknown>(fetchFn, url("entry", { offset: offset == null ? undefined : String(offset) }), signal);
      if (signal?.aborted) return { status: "unavailable" };
      if (result.status !== "ok") return result;
      // Do not let a malformed or partial read look like a valid entry state.
      const parsed = EntryIndexResponseSchema.safeParse(result.data);
      if (signal?.aborted) return { status: "unavailable" };
      return parsed.success ? { status: "ok", data: parsed.data } : { status: "unavailable" };
    },
  };
}
