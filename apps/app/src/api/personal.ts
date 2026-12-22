function cancelUnreadBody(response: Response): void {
  try {
    void Promise.resolve(response.body?.cancel()).catch(() => {});
  } catch { /* best effort: locked/noncooperative stream must not throw or stall */ }
}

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
  /** Returns a complete receipt-bound option list; partial pages are never published. */
  getSlottedEntry(slot: string, signal?: AbortSignal): Promise<ApiResult<SlottedEntryResponse> | { status: "not_found" }>;
  /** Pass raw URLSearchParams.getAll("event_q") values; returns the complete CURRENT 120-option prefix. */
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
function urlWithRepeatedQuery(
  path: string, key: string, values: readonly string[], extra: Readonly<Record<string, string>> = {},
): string {
  const qs = new URLSearchParams();
  for (const value of values) qs.append(key, value);
  for (const [extraKey, value] of Object.entries(extra)) qs.set(extraKey, value);
  const query = qs.toString();
  return query ? `/api/personal/${path}?${query}` : `/api/personal/${path}`;
}

// Match CURRENT and the Hono normalizer after URLSearchParams has converted
// the input to its wire representation. Do not rewrite the outbound query:
// repeated keys and raw search text must reach the API unchanged.
function normalizeEntryEventQuery(raw: unknown): string {
  // Next.js searchParams may be string[] when the URL repeats event_q.
  // Ignore ambiguous keys rather than throwing on .trim() or guessing a value.
  if (typeof raw !== "string") return "";
  const clipped = raw.trim().slice(0, 100);
  // Prevent a 100 UTF-16-unit truncation from emitting an orphan high surrogate.
  const bounded = /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
  // Replace malformed UTF-16 that was already present in the incoming query.
  // Preserve valid surrogate pairs, including whole emoji at the boundary.
  return bounded.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�");
}

function expectedEntryEventQuery(target: string): string {
  const queries = new URLSearchParams(target.slice(target.indexOf("?") + 1)).getAll("event_q");
  return normalizeEntryEventQuery(queries.length === 1 ? queries[0] : undefined);
}

// CURRENT limits only unslotted search results, not slotted candidates.
const MAX_CURRENT_UNSLOTTED_OPTIONS = 120;
// Both Hono entry producers use ENTRY_PAGE_ROWS = 100 before byte cuts.
const ENTRY_PAGE_ROWS = 100;
const MAX_ENTRY_OFFSET = 900;
const MAX_SLOTTED_OPTIONS = MAX_ENTRY_OFFSET + ENTRY_PAGE_ROWS;
const MAX_SLOTTED_CONTINUATION_PAGES = MAX_SLOTTED_OPTIONS;
const MAX_UNSLOTTED_CONTINUATION_PAGES = MAX_CURRENT_UNSLOTTED_OPTIONS;

type EntryFormContext = Pick<UnslottedEntryResponse, "user" | "activeXId" | "submitBlock" | "initialProfile" | "xIdOptions" | "softwareSuggestions" | "iconCandidates" | "channelCandidates">;
function entryFormContextKey(page: EntryFormContext): string {
  return JSON.stringify([page.user, page.activeXId, page.submitBlock, page.initialProfile,
    page.xIdOptions, page.softwareSuggestions, page.iconCandidates, page.channelCandidates]);
}

// Hono loads at most 100 linked identities and projects only approved rows.
// Its resolved user active X comes from those same rows. A post-enabled
// receipt must therefore name that exact identity (including slotted, whose
// producer redirects when a nonempty slot X differs from the active X).
// Blocked forms deliberately keep their CURRENT display snapshot; a slotted
// reservation X may remain non-null with no current active identity. The
// unslotted producer has no such exception.
export function validEntryFormIdentity(page: EntryFormContext, mode: "slotted" | "unslotted"): boolean {
  // requireAuth rejects banned users before the Entry handlers. Session
  // projection normalizes is_banned to 0/1; a ready receipt must be 0.
  // Reject a contradictory ready receipt even when posting is X-blocked.
  if (page.user.is_banned !== 0) return false;
  const ids = new Set(page.xIdOptions.map(option => option.id));
  if (page.xIdOptions.length > 100 || ids.size !== page.xIdOptions.length || ids.has("")) return false;
  const active = page.user.active_x_user_id;
  if (mode === "unslotted") {
    // Both identity and the no-active/not-linked ladder are derived from
    // this same context. Even a disabled form mounts draft/profile ports.
    if (page.activeXId !== active) return false;
    if (!active) return page.submitBlock === "no_active_x";
    if (!ids.has(active)) return page.submitBlock === "not_linked";
    return page.submitBlock === null || page.submitBlock === "not_approved";
  }
  // With a current active identity, the slotted SQL owner predicate admits
  // only its exact X or NULL (which projects active). Without one, the
  // reservation's historical identity is intentionally retained.
  if (!active) return page.submitBlock === "no_active_x";
  if (page.activeXId !== active) return false;
  if (page.submitBlock === null) return ids.has(active);
  // Approval lookup and linked rows can reflect separate D1 observations;
  // do not infer pending/rejected/not_approved from the approved list.
  return page.submitBlock === "pending" || page.submitBlock === "rejected" ||
    page.submitBlock === "not_approved";
}

// CURRENT/Hono bounds these form pickers to 80 software suggestions and
// 24 icon/channel candidates each. Icon and channel builders emit nonempty,
// distinct strings and require a submission/display X identity. Preserve
// order and the exact stored strings; software catalog names are not
// normalized by the producer. This does not establish identity authority.
export function validEntryFormCandidates(page: EntryFormContext): boolean {
  if (page.softwareSuggestions.length > 80) return false;
  if (!page.activeXId && (page.iconCandidates.length || page.channelCandidates.length)) return false;
  return [page.iconCandidates, page.channelCandidates].every(values =>
    values.length <= 24 && values.every(value => value.length > 0) &&
    new Set(values).size === values.length);
}

// CURRENT fetchActiveCustomQuestionsForEvents and Hono's per-event SQL
// receipt expose only active general questions, at most 18 per event.
// The form keys answers by event ID + question key; a foreign or duplicate
// question is not a legitimate empty/missing answer. This is an input
// integrity check, not client-side authorization or snapshot freshness.
type EntryQuestionOption = Pick<UnslottedEntryResponse["eventOptions"][number], "id" | "custom_questions">;
// Event option IDs become exactly one encoded public route segment. A dot
// segment would normalize to a different route even after encodeURIComponent;
// malformed UTF-16 would throw during rendering. Never repair the stored ID.
function encodableEntryId(id: string): boolean {
  if (!id) return false;
  try { encodeURIComponent(id); return true; }
  catch { return false; }
}
export function validEntryQuestionOption(option: EntryQuestionOption): boolean {
  if (!encodableEntryId(option.id) || option.id === "." || option.id === ".." ||
      option.custom_questions.length > 18) return false;
  const ids = new Set<string>(), keys = new Set<string>();
  for (const question of option.custom_questions) {
    const key = question.question_key;
    if (question.event_id !== option.id || !question.is_active ||
        key === "stage_permission" || key.startsWith("stage_permission_") ||
        ids.has(question.id) || keys.has(key)) return false;
    // CURRENT/Hono parseOptionsJson emits at most 50 distinct nonempty
    // strings of at most 200 UTF-16 units. Do not trim again: clipping
    // can legitimately leave trailing whitespace.
    if (question.options.length > 50 ||
        question.options.some(choice => !choice || choice.length > 200) ||
        new Set(question.options).size !== question.options.length) return false;
    ids.add(question.id);
    keys.add(key);
  }
  return true;
}

// Hono stageSettingsJsonByEvent emits null for no rows, otherwise one
// nonempty, bounded array with every stage field explicitly present.
// CURRENT's permissive settings parser is appropriate for legacy drafts,
// but must not silently turn an incomplete wire receipt into no questions.
const MAX_ENTRY_STAGE_QUESTIONS = 100;
type SlottedOption = Extract<SlottedEntryResponse, { kind: "ready" }>["eventOptions"][number];
export function validSlottedEntryOption(option: SlottedOption): boolean {
  if (!validEntryQuestionOption(option)) return false;
  const raw = option.video_form_settings_json;
  if (raw === null) return true;
  if (typeof raw !== "string") return false;
  try {
    const settings: unknown = JSON.parse(raw);
    if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
        !("stage_permissions" in settings) || !Array.isArray(settings.stage_permissions) ||
        settings.stage_permissions.length === 0 ||
        settings.stage_permissions.length > MAX_ENTRY_STAGE_QUESTIONS) return false;
    const ids = new Set<string>();
    for (const row of settings.stage_permissions) {
      if (!row || typeof row !== "object" || Array.isArray(row) ||
          typeof row.id !== "string" ||
          (row.id !== "stage_permission" && !row.id.startsWith("stage_permission_")) ||
          ids.has(row.id) ||
          typeof row.enabled !== "boolean" || typeof row.required !== "boolean" ||
          typeof row.label !== "string" || typeof row.description !== "string" ||
          typeof row.placeholder !== "string") return false;
      ids.add(row.id);
    }
    // Keep CURRENT's normalization and shared stage-answer semantics.
    // In particular, separate events may intentionally use the same ID.
    return true;
  } catch {
    return false;
  }
}

// CURRENT and Hono present exactly these two eligibility labels. The
// option selector renders the supplied string verbatim, so an unknown
// label is not a legitimate candidate receipt. This does not establish
// server-side event eligibility or authorize a submission.
export function validUnslottedEntryOption(option: UnslottedEntryResponse["eventOptions"][number]): boolean {
  return (option.status_label === "終了済" || option.status_label === "開催前・開催中の個別許可") &&
    validEntryQuestionOption(option);
}

// The fixed event header and its selectable option are projected from the
// same event in the slotted producer's SQL statement. A grouped slot uses
// the count and numeric min/max plus a nonnegative gap; an ordinary slot
// uses its own start for both endpoints. Do not repair conflicting receipts.
type SlottedReady = Extract<SlottedEntryResponse, { kind: "ready" }>;
export function validSlottedEntrySummary(page: Pick<SlottedReady, "slot" | "event" | "eventOptions">): boolean {
  const { slot, event, eventOptions } = page;
  // The slot ID is also encoded in the settings return query. Unlike event
  // path segments, literal dots are valid in a query value.
  if (!encodableEntryId(slot.id) || !event.id || !Number.isSafeInteger(slot.group_size) || slot.group_size < 1 ||
      (!slot.has_reservation_group && slot.group_size !== 1)) return false;
  const start = slot.start_time, end = slot.end_time;
  if (start === null || end === null) {
    if (start !== end) return false;
  } else if (!Number.isFinite(start) || !Number.isFinite(end) || end < start ||
      (!slot.has_reservation_group && end !== start)) return false;
  // Preserve CURRENT ordering: the fixed option need not be first.
  const fixed = eventOptions.find(option => option.id === event.id);
  return fixed !== undefined && fixed.title === event.title;
}

function appendUniqueOptions<T extends EntryQuestionOption>(
  target: T[],
  seen: Set<string>,
  incoming: readonly T[],
  validate: (option: T) => boolean = validEntryQuestionOption,
): boolean {
  for (const option of incoming) {
    // An option without an event identity cannot be selected or linked safely.
    if (!option.id || seen.has(option.id) || !validate(option)) return false;
    seen.add(option.id);
    target.push(option);
  }
  return true;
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
  if (signal?.aborted || res.redirected) {
    cancelUnreadBody(res);
    return { status: "unavailable" };
  }
  if (res.status === 401) {
    cancelUnreadBody(res);
    return { status: "anonymous" };
  }
  if (res.status === 403) {
    cancelUnreadBody(res);
    return { status: "banned" };
  }
  if (res.status !== 200) {
    cancelUnreadBody(res);
    return { status: "unavailable" };
  }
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
    // The producer returns a direct, complete final JSON receipt or a
    // direct auth/error status. An incomplete or contradictory response
    // cannot establish either a form or an authorization decision.
    if (signal?.aborted || response.redirected || response.type === "opaque" ||
        response.type === "opaqueredirect" || response.type === "error" ||
        !Number.isInteger(response.status) ||
        (response.status !== 200 && (response.status < 400 || response.status > 599)) ||
        response.ok !== (response.status === 200) ||
        response.headers.get("content-range") !== null) {
      cancelUnreadBody(response);
      return unavailable;
    }
    if (response.status === 401) {
      cancelUnreadBody(response);
      return { status: "anonymous" };
    }
    if (response.status === 403) {
      cancelUnreadBody(response);
      return { status: "banned" };
    }
    if (response.status !== 200 && !(allowNotFound && response.status === 404)) {
      cancelUnreadBody(response);
      return unavailable;
    }
    const mime = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mime !== "application/json") {
      cancelUnreadBody(response);
      return unavailable;
    }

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
    async getSlottedEntry(slot, signal) {
      const first = await readInitialEntry(fetchFn, url("entry/slotted", { slot }), signal,
        SlottedEntryResponseSchema.safeParse, true);
      if (signal?.aborted) return { status: "unavailable" };
      if (first.status !== "ok" || first.data.kind !== "ready") return first;
      const initial = first.data;
      const options = [...initial.eventOptions];
      const seen = new Set<string>();
      // A ready response must belong to the requested slot and include the fixed
      // event exactly once, even if the first page is already complete.
      if (!slot || initial.slot.id !== slot || !validSlottedEntrySummary(initial) ||
          !validEntryFormIdentity(initial, "slotted") || !validEntryFormCandidates(initial) ||
          !appendUniqueOptions([], seen, options, validSlottedEntryOption)) {
        return { status: "unavailable" };
      }
      // The fixed event is included once in page zero, possibly prepended.
      // Only nonfixed options count against the accepting-row page bound.
      const acceptingCount = options.length - 1;
      if (acceptingCount > ENTRY_PAGE_ROWS ||
          (!initial.truncated && acceptingCount === ENTRY_PAGE_ROWS)) return { status: "unavailable" };
      if (!initial.truncated) return initial.nextOffset === null ? first : { status: "unavailable" };
      if (initial.nextOffset === null || initial.nextOffset !== acceptingCount || acceptingCount <= 0 ||
          initial.nextOffset >= MAX_SLOTTED_OPTIONS) return { status: "unavailable" };
      const initialContext = entryFormContextKey(initial);

      let previousOffset = 0;
      let cursor: number | null = initial.nextOffset;
      for (let pageNumber = 0; pageNumber < MAX_SLOTTED_CONTINUATION_PAGES; pageNumber += 1) {
        if (cursor === null || !Number.isSafeInteger(cursor) || cursor <= previousOffset || cursor >= MAX_SLOTTED_OPTIONS) {
          return { status: "unavailable" };
        }
        const currentOffset: number = cursor;
        const pageResult: ApiResult<SlottedEntryResponse> | { status: "not_found" } = await readInitialEntry<SlottedEntryResponse>(
          fetchFn,
          url("entry/slotted", {
            slot,
            offset: String(currentOffset),
            options_snapshot_at: String(initial.optionsSnapshotAt),
            read_scope: initial.readScope,
          }),
          signal,
          SlottedEntryResponseSchema.safeParse,
          true,
        );
        if (signal?.aborted) return { status: "unavailable" };
        if (pageResult.status === "not_found") return pageResult;
        if (pageResult.status !== "ok" || pageResult.data.kind !== "ready") return pageResult;
        const page: Extract<SlottedEntryResponse, { kind: "ready" }> = pageResult.data;
        if (page.optionsSnapshotAt !== initial.optionsSnapshotAt || page.readScope !== initial.readScope ||
            entryFormContextKey(page) !== initialContext || page.activeXName !== initial.activeXName ||
            page.slotPart !== initial.slotPart || JSON.stringify(page.slot) !== JSON.stringify(initial.slot) ||
            JSON.stringify(page.event) !== JSON.stringify(initial.event)) {
          return { status: "unavailable" };
        }
        // A full nonterminal accepting page is always reported truncated by Hono.
        // On a terminal page (offset + pageLimit === 1000, i.e. offset >= 900),
        // the terminal probe may certify a full pageLimit page as complete.
        const pageLimit = Math.min(ENTRY_PAGE_ROWS, MAX_SLOTTED_OPTIONS - currentOffset);
        if (page.eventOptions.length > pageLimit ||
            (!page.truncated && currentOffset + pageLimit < MAX_SLOTTED_OPTIONS && page.eventOptions.length === pageLimit)) {
          return { status: "unavailable" };
        }
        if (!page.truncated && page.nextOffset !== null) return { status: "unavailable" };
        if (page.truncated && page.nextOffset !== null &&
            (page.nextOffset !== currentOffset + page.eventOptions.length || page.nextOffset <= currentOffset || page.nextOffset >= MAX_SLOTTED_OPTIONS)) {
          return { status: "unavailable" };
        }
        if (!appendUniqueOptions(options, seen, page.eventOptions, validSlottedEntryOption)) return { status: "unavailable" };

        if (!page.truncated) {
          return { status: "ok", data: { ...initial, eventOptions: options, truncated: false, nextOffset: null } };
        }
        if (page.nextOffset === null || page.eventOptions.length === 0) return { status: "unavailable" };
        previousOffset = currentOffset;
        cursor = page.nextOffset;
      }
      return { status: "unavailable" };
    },
    async getUnslottedEntry(eventQuery, signal) {
      const target = typeof eventQuery === "string"
        ? url("entry/unslotted", { event_q: eventQuery, event_scope: "current-prefix" })
        : urlWithRepeatedQuery("entry/unslotted", "event_q", eventQuery, { event_scope: "current-prefix" });
      const first = await readInitialEntry(fetchFn, target, signal,
        UnslottedEntryResponseSchema.safeParse, false);
      if (signal?.aborted) return { status: "unavailable" };
      if (first.status !== "ok") {
        return first.status === "not_found" ? { status: "unavailable" } : first;
      }
      const initial = first.data;
      // Bind page zero to the request, not merely later pages to page zero.
      // Never silently relabel results that were produced for another query.
      if (initial.eventQuery !== expectedEntryEventQuery(target)) return { status: "unavailable" };
      const options = [...initial.eventOptions];
      const seen = new Set<string>();
      if (!validEntryFormIdentity(initial, "unslotted") || !validEntryFormCandidates(initial) ||
          !appendUniqueOptions([], seen, options, validUnslottedEntryOption)) return { status: "unavailable" };
      if (options.length > ENTRY_PAGE_ROWS) return { status: "unavailable" };
      if (!initial.truncated) return initial.nextOffset === null ? first : { status: "unavailable" };
      if (initial.nextOffset === null || initial.nextOffset !== options.length || options.length === 0 ||
          initial.nextOffset >= MAX_CURRENT_UNSLOTTED_OPTIONS) return { status: "unavailable" };
      const initialContext = entryFormContextKey(initial);

      let previousOffset = 0;
      let cursor: number | null = initial.nextOffset;
      for (let pageNumber = 0; pageNumber < MAX_UNSLOTTED_CONTINUATION_PAGES; pageNumber += 1) {
        if (cursor === null || !Number.isSafeInteger(cursor) || cursor <= previousOffset || cursor >= MAX_CURRENT_UNSLOTTED_OPTIONS) {
          return { status: "unavailable" };
        }
        const currentOffset: number = cursor;
        const pageResult: ApiResult<UnslottedEntryResponse> | { status: "not_found" } = await readInitialEntry<UnslottedEntryResponse>(
          fetchFn,
          // Repeat the original URL, preserving ambiguous and clipped raw queries.
          target + "&" + new URLSearchParams({
            offset: String(currentOffset),
            options_snapshot_at: String(initial.optionsSnapshotAt),
            read_scope: initial.readScope,
          }).toString(),
          signal,
          UnslottedEntryResponseSchema.safeParse,
          false,
        );
        if (signal?.aborted) return { status: "unavailable" };
        if (pageResult.status !== "ok") {
          return pageResult.status === "not_found" ? { status: "unavailable" } : pageResult;
        }
        const page: UnslottedEntryResponse = pageResult.data;
        if (page.optionsSnapshotAt !== initial.optionsSnapshotAt || page.readScope !== initial.readScope ||
            entryFormContextKey(page) !== initialContext || page.eventQuery !== initial.eventQuery) {
          return { status: "unavailable" };
        }
        // The scoped producer's LIMIT is reduced to the remaining CURRENT prefix.
        if (page.eventOptions.length > Math.min(ENTRY_PAGE_ROWS, MAX_CURRENT_UNSLOTTED_OPTIONS - currentOffset)) {
          return { status: "unavailable" };
        }
        if (!page.truncated && page.nextOffset !== null) return { status: "unavailable" };
        if (page.truncated && page.nextOffset !== null &&
            (page.nextOffset !== currentOffset + page.eventOptions.length || page.nextOffset <= currentOffset || page.nextOffset >= MAX_CURRENT_UNSLOTTED_OPTIONS)) {
          return { status: "unavailable" };
        }
        if (!appendUniqueOptions(options, seen, page.eventOptions, validUnslottedEntryOption)) return { status: "unavailable" };
        if (options.length > MAX_CURRENT_UNSLOTTED_OPTIONS ||
            (options.length === MAX_CURRENT_UNSLOTTED_OPTIONS && page.truncated)) return { status: "unavailable" };
        if (!page.truncated) {
          return { status: "ok", data: { ...initial, eventOptions: options, truncated: false, nextOffset: null } };
        }
        if (page.nextOffset === null || page.eventOptions.length === 0) return { status: "unavailable" };
        previousOffset = currentOffset;
        cursor = page.nextOffset;
      }
      return { status: "unavailable" };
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
