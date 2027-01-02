import {
  EditFormOptionsResponseSchema,
  EditPageResponseSchema,
  type EditAccess,
  type EditFormOptionsResponse,
  type EditPageResponse,
} from "@flamenode/contracts";
import type { ApiResult } from "./personal.js";

type PrivilegeMode = EditAccess["privilegeMode"];
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
type EditReadScope = { videoId: string; mode: PrivilegeMode; signal: AbortSignal; optionsSnapshotAt?: number; optionsScope?: string };
type OptionsPage = Extract<EditFormOptionsResponse, { kind: "ready" }>;
type TraversedFormOptions = OptionsPage & { truncated: false; nextOffset: null; customAnswersTruncated: false; attachedOptionsTruncated: false };
type CustomAnswer = OptionsPage["customAnswers"][string];
// Stored attachment IDs and the title rows for events that still exist.
type EditablePage = Extract<EditPageResponse, { kind: "edit" }>;
type AttachedEvents = Pick<EditablePage, "eventIds" | "events">;
type EditOptionsContext = AttachedEvents & { video?: Pick<EditablePage["video"], "creator_x_user_id"> };

export type VideoEditResult<T> = ApiResult<T> | { status: "not_found" };

export interface VideoEditApi {
  getPage(videoId: string, mode: PrivilegeMode, signal: AbortSignal): Promise<VideoEditResult<EditPageResponse>>;
  getFormOptions(videoId: string, mode: PrivilegeMode, readScope: string, signal: AbortSignal, attached: EditOptionsContext): Promise<VideoEditResult<TraversedFormOptions>>;
}

const UNAVAILABLE = { status: "unavailable" } as const;
// Mirrors the edit endpoint's offset clamp and accepting-row page size in entry/rows.ts.
const MAX_FORM_OPTIONS_OFFSET = 900;
const FORM_OPTIONS_PAGE_ROWS = 100;

async function read<T>(
  fetchFn: FetchLike,
  request: EditReadScope & { formOptionsOffset?: number; readScope?: string },
  parse: (value: unknown) => { success: true; data: T } | { success: false },
): Promise<VideoEditResult<T>> {
  const { videoId, mode, formOptionsOffset, readScope, optionsSnapshotAt, optionsScope, signal } = request;
  // encodeURIComponent leaves dot segments intact, so the browser would resolve those outside the video route.
  if (signal.aborted || typeof videoId !== "string" || !videoId || videoId === "." || videoId === "..") return UNAVAILABLE;
  try {
    const query = new URLSearchParams();
    if (mode !== "normal") query.set("privileged", mode);
    // Omitting offset on the first options request is the canonical offset 0.
    if (formOptionsOffset !== undefined && formOptionsOffset > 0) {
      query.set("offset", String(formOptionsOffset));
      if (readScope) query.set("readScope", readScope);
      if (optionsSnapshotAt !== undefined) query.set("optionsSnapshotAt", String(optionsSnapshotAt));
      if (optionsScope) query.set("optionsScope", optionsScope);
    }
    const suffix = formOptionsOffset === undefined ? "" : "/form-options";
    const search = query.size > 0 ? `?${query}` : "";
    const response = await fetchFn(`/api/personal/edit/${encodeURIComponent(videoId)}${suffix}${search}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      // These API reads must never follow a same-origin redirect into another route,
      // even if that route happens to return a schema-shaped JSON body.
      redirect: "error",
      headers: { accept: "application/json" },
      signal,
    });
    const responseType = response.type;
    const status = response.status;
    // redirect:error handles native Fetch; do not trust a returned
    // redirected or unreadable Response from an injected FetchLike either.
    if (signal.aborted || response.redirected || responseType === "opaque" ||
        responseType === "opaqueredirect" || responseType === "error") return UNAVAILABLE;
    // Fetch's status and ok are one HTTP receipt. Never derive a session,
    // not-found or editable decision from contradictory injected metadata.
    if (!Number.isInteger(status) || status < 200 || status > 599 ||
        response.ok !== (status >= 200 && status < 300)) return UNAVAILABLE;
    if (status === 401) return { status: "anonymous" };
    if (status === 403) return { status: "banned" };
    if (status !== 200 && status !== 404) return UNAVAILABLE;
    const headers = response.headers;
    // Complete private edit/options data (or the exact 404 receipt) is
    // required. A range-marked representation is not authoritative even
    // if its status is 200/404 and its decoded JSON matches the schema.
    if (headers.get("content-range") !== null) return UNAVAILABLE;
    const mime = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mime !== "application/json") return UNAVAILABLE;

    const raw: unknown = await response.json();
    if (signal.aborted) return UNAVAILABLE;
    if (status === 404) {
      if (typeof raw !== "object" || raw === null) return UNAVAILABLE;
      const keys = Object.keys(raw);
      return keys.length === 1 && keys[0] === "error" &&
        Object.hasOwn(raw, "error") &&
        (raw as { error: unknown }).error === "not_found"
        ? { status: "not_found" }
        : UNAVAILABLE;
    }
    const result = parse(raw);
    return result.success ? { status: "ok", data: result.data } : UNAVAILABLE;
  } catch {
    return UNAVAILABLE;
  }
}

// CURRENT and Hono's customAnswersOf trim text and remove blank entries.
// Preserve empty arrays, repeated selections, raw output keys (including
// legacy collisions) and selection order; no inference of question membership.
// The producer's 100-row limit is per response, not per joined traversal.
export function validEditCustomAnswers(answers: unknown, singlePage = false): boolean {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return false;
  const entries = Object.entries(answers);
  if (singlePage && entries.length > 100) return false;
  const validText = (value: unknown): boolean =>
    typeof value === "string" && value.length > 0 && value.trim() === value;
  return entries.every(([, answer]) => {
    if (!Array.isArray(answer)) return validText(answer);
    for (let i = 0; i < answer.length; i += 1) {
      if (!Object.hasOwn(answer, i) || !validText(answer[i])) return false;
    }
    return true;
  });
}

// CURRENT readStagePermissionCustomAnswers and Hono stagePermissionInitialOf
// emit null for no answers or a version-1 receipt with at most four cleaned
// answers. Do not let the legacy form parser silently discard malformed
// wire answers. Keep exact order and repeated normalized IDs: different
// events can intentionally share a stage question key.
export function validEditStageAnswers(raw: unknown): boolean {
  if (raw === null) return true;
  if (typeof raw !== "string") return false;
  try {
    const receipt: unknown = JSON.parse(raw);
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
        !Object.hasOwn(receipt, "version") || (receipt as { version?: unknown }).version !== 1 ||
        !Object.hasOwn(receipt, "answers")) return false;
    const answers = (receipt as { answers?: unknown }).answers;
    if (!Array.isArray(answers) || answers.length < 1 || answers.length > 4) return false;
    const validText = (value: unknown): boolean =>
      typeof value === "string" && value.length > 0 && value.trim() === value;
    return answers.every((answer: unknown) => {
      if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return false;
      const item = answer as { id?: unknown; label?: unknown; value?: unknown };
      return typeof item.id === "string" && item.id.length > 0 && item.id.length <= 64 &&
        !/[^A-Za-z0-9_-]/.test(item.id) &&
        validText(item.label) && validText(item.value);
    });
  } catch {
    return false;
  }
}

function sameAnswer(previous: CustomAnswer, next: CustomAnswer): boolean {
  if (typeof previous === "string" || typeof next === "string") return previous === next;
  return previous.length === next.length && previous.every((value, index) => value === next[index]);
}

type EditOption = OptionsPage["eventOptions"][number];

// The form-options producer uses the same bounded general-question SQL
// projection as Entry. Keep this check local to MIG-0717 until the separate
// MIG-0716 owner branch is reconciled; neither grants write authorization.
// Legacy keys and clipped trailing whitespace are preserved, not repaired.
function validEditQuestionOption(option: EditOption): boolean {
  if (option.custom_questions.length > 18) return false;
  const ids = new Set<string>(), keys = new Set<string>();
  for (let qi = 0; qi < option.custom_questions.length; qi += 1) {
    if (!Object.hasOwn(option.custom_questions, qi)) return false;
    const question = option.custom_questions[qi];
    if (!question || typeof question !== "object") return false;
    const key = question.question_key;
    if (question.event_id !== option.id || !question.is_active ||
        key === "stage_permission" || key.startsWith("stage_permission_") ||
        ids.has(question.id) || keys.has(key)) return false;
    if (!Array.isArray(question.options) || question.options.length > 50) return false;
    const choices = new Set<string>();
    for (let oi = 0; oi < question.options.length; oi += 1) {
      if (!Object.hasOwn(question.options, oi)) return false;
      const choice = question.options[oi];
      if (typeof choice !== "string" || !choice || choice.length > 200 || choices.has(choice)) return false;
      choices.add(choice);
    }
    ids.add(question.id);
    keys.add(key);
  }
  return true;
}

// The Hono edit form-options producer uses stageSettingsJsonByEvent and
// refuses the 101st row per event. Null alone represents no stage rows.
// Keep the wire check local until the MIG-0716 and MIG-0717 owner lanes
// reconcile; CURRENT's permissive legacy parser is not a receipt validator.
function validEditStageSettings(raw: unknown): boolean {
  if (raw === null) return true;
  if (typeof raw !== "string") return false;
  try {
    const settings: unknown = JSON.parse(raw);
    if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
        !Object.hasOwn(settings, "stage_permissions")) return false;
    const stagePermissions = (settings as { stage_permissions?: unknown }).stage_permissions;
    if (!Array.isArray(stagePermissions) || stagePermissions.length < 1 || stagePermissions.length > 100) return false;
    const ids = new Set<string>();
    for (const rawRow of stagePermissions as unknown[]) {
      if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) return false;
      const row = rawRow as { id?: unknown; enabled?: unknown; required?: unknown; label?: unknown; description?: unknown; placeholder?: unknown };
      if (typeof row.id !== "string" ||
          (row.id !== "stage_permission" && !row.id.startsWith("stage_permission_")) ||
          ids.has(row.id) ||
          typeof row.enabled !== "boolean" || typeof row.required !== "boolean" ||
          typeof row.label !== "string" || typeof row.description !== "string" ||
          typeof row.placeholder !== "string") return false;
      ids.add(row.id);
    }
    return true;
  } catch {
    return false;
  }
}

// The edit read allows up to 100 stored links plus a missing primary ID;
// the options producer refuses overflow beyond 100 existing attachments.
// Missing legacy title rows remain valid linked IDs, not invented options.
function attachmentInventory(attached: AttachedEvents): { linkedIds: Set<string>; titles: Map<string, string> } | null {
  if (!attached || typeof attached !== "object" ||
      !Array.isArray(attached.eventIds) || !Array.isArray(attached.events) ||
      attached.eventIds.length > 101 || attached.events.length > 100) return null;
  const linkedIds = new Set<string>();
  for (let i = 0; i < attached.eventIds.length; i += 1) {
    if (!Object.hasOwn(attached.eventIds, i)) return null;
    const id = attached.eventIds[i];
    if (typeof id !== "string" || !id || linkedIds.has(id)) return null;
    linkedIds.add(id);
  }
  const titles = new Map<string, string>();
  for (let i = 0; i < attached.events.length; i += 1) {
    if (!Object.hasOwn(attached.events, i)) return null;
    const event = attached.events[i];
    if (!event || typeof event !== "object" ||
        typeof event.id !== "string" || !event.id ||
        !linkedIds.has(event.id) || titles.has(event.id) ||
        typeof event.title !== "string") return null;
    titles.set(event.id, event.title);
  }
  return { linkedIds, titles };
}

function validAttachmentOptions(
  events: readonly EditOption[], inventory: NonNullable<ReturnType<typeof attachmentInventory>>, first: boolean,
): boolean {
  if (!Array.isArray(events)) return false;
  const { linkedIds, titles } = inventory;
  const prefixLength = first ? titles.size : 0;
  if (events.length < prefixLength) return false;
  const seen = new Set<string>();
  for (let i = 0; i < events.length; i += 1) {
    if (!Object.hasOwn(events, i)) return false;
    const event = events[i];
    if (!event || typeof event !== "object") return false;
    const id = event.id;
    if (typeof id !== "string" || !id || seen.has(id) || !validEditQuestionOption(event) ||
        !validEditStageSettings(event.video_form_settings_json)) return false;
    seen.add(id);
    // The readScope deliberately excludes mutable event titles. Compare the
    // observed title receipts rather than accepting a mixed edit snapshot.
    if (i < prefixLength) {
      if (!titles.has(id) || titles.get(id) !== event.title) return false;
    } else if (linkedIds.has(id)) return false;
  }
  return true;
}

/** Also enforce the joined attachment receipt at the injected API and
 * data-only projection seams. This is observed drift, not snapshot isolation. */
export function validJoinedEditOptions(attached: AttachedEvents, events: readonly EditOption[]): boolean {
  const inventory = attachmentInventory(attached);
  return inventory !== null && validAttachmentOptions(events, inventory, true);
}

// CURRENT and Hono use the edited video's creator X, not the viewer's
// active X. The first options page is authoritative; later repeated picker
// arrays are intentionally ignored. Keep raw software/icon strings and order.
export function validEditPickerOptions(page: OptionsPage, creatorXId?: string | null): boolean {
  if (!Array.isArray(page.softwareSuggestions) || page.softwareSuggestions.length > 80) return false;
  for (let i = 0; i < page.softwareSuggestions.length; i += 1) {
    if (!Object.hasOwn(page.softwareSuggestions, i) || typeof page.softwareSuggestions[i] !== "string") return false;
  }
  // An attachment-only caller may not know the creator; the joined read and
  // projection always do. Null/empty is a known absence, not an unknown ID.
  if (creatorXId !== undefined && !creatorXId &&
      (page.iconCandidates.length || page.channelCandidates.length)) return false;
  return [page.iconCandidates, page.channelCandidates].every(values => {
    if (values.length > 24) return false;
    const seen = new Set<string>();
    for (let i = 0; i < values.length; i += 1) {
      if (!Object.hasOwn(values, i)) return false;
      const value = values[i];
      if (typeof value !== "string" || value.length === 0 || seen.has(value)) return false;
      seen.add(value);
    }
    return true;
  });
}

// Keep cursor validation and accumulation together so only a complete traversal can publish options.
async function readFormOptions(fetchFn: FetchLike, scope: EditReadScope & { readScope: string }, attached: EditOptionsContext): Promise<VideoEditResult<TraversedFormOptions>> {
  const inventory = attachmentInventory(attached);
  if (inventory === null) return UNAVAILABLE;
  const eventOptions = new Map<string, OptionsPage["eventOptions"][number]>();
  const customAnswers = new Map<string, CustomAnswer>();
  let firstPage: OptionsPage | undefined;
  let optionsSnapshotAt: number | undefined;
  let optionsScope: string | undefined;
  let offset = 0;

  while (!scope.signal.aborted) {
    const result = await read(fetchFn, {
      ...scope,
      formOptionsOffset: offset,
      readScope: offset === 0 ? undefined : scope.readScope,
      optionsSnapshotAt: offset === 0 ? undefined : optionsSnapshotAt,
      optionsScope: offset === 0 ? undefined : optionsScope,
    }, EditFormOptionsResponseSchema.safeParse);
    if (scope.signal.aborted) return UNAVAILABLE;
    if (result.status !== "ok") return result;
    const page = result.data;
    if (page.kind !== "ready" || page.customAnswersTruncated || page.attachedOptionsTruncated ||
        !validEditCustomAnswers(page.customAnswers, true) || !validEditStageAnswers(page.stagePermissionAnswers) ||
        page.readScope !== scope.readScope ||
        (firstPage !== undefined && (page.optionsSnapshotAt !== firstPage.optionsSnapshotAt ||
          page.optionsScope !== firstPage.optionsScope ||
          page.stagePermissionAnswers !== firstPage.stagePermissionAnswers))) return UNAVAILABLE;

    // All existing attached events belong in the page-zero prefix. Compare sets:
    // the edit title projection is primary-first; the options query orders by ID.
    // Do not fabricate missing legacy event rows or accept their reappearance.
    if (offset === 0 && !validEditPickerOptions(page, attached.video?.creator_x_user_id)) return UNAVAILABLE;
    const prefixLength = offset === 0 ? inventory.titles.size : 0;
    if (!validAttachmentOptions(page.eventOptions, inventory, offset === 0)) return UNAVAILABLE;

    // The producer's OFFSET counts raw accepting rows, including attached
    // rows skipped from the visible list. The visible non-attached rows cannot
    // outnumber that receipt or exceed the SQL page limit. A full accepting
    // page is always marked truncated, even at the terminal offset clamp.
    const acceptingOptionsCount = page.eventOptions.length - prefixLength;
    if (acceptingOptionsCount > FORM_OPTIONS_PAGE_ROWS ||
        (!page.truncated && acceptingOptionsCount === FORM_OPTIONS_PAGE_ROWS)) return UNAVAILABLE;

    // The stage answers are a repeated edit snapshot, not optional suggestions. Reject observed
    // drift before accumulating; this is not a writer-complete generation or atomic snapshot.
    firstPage ??= page;
    optionsSnapshotAt ??= page.optionsSnapshotAt;
    optionsScope ??= page.optionsScope;
    for (const event of page.eventOptions) {
      if (eventOptions.has(event.id)) return UNAVAILABLE;
      eventOptions.set(event.id, event);
    }
    for (const [key, answer] of Object.entries(page.customAnswers)) {
      const previous = customAnswers.get(key);
      if (previous !== undefined && !sameAnswer(previous, answer)) return UNAVAILABLE;
      customAnswers.set(key, answer);
    }

    const { nextOffset, truncated } = page;
    if (!truncated && nextOffset === null) {
      return {
        status: "ok",
        data: {
          ...firstPage,
          eventOptions: [...eventOptions.values()],
          customAnswers: Object.fromEntries(customAnswers),
          customAnswersTruncated: false,
          attachedOptionsTruncated: false,
          truncated: false,
          nextOffset: null,
        },
      };
    }
    if (!truncated || nextOffset === null || !Number.isSafeInteger(nextOffset) ||
        nextOffset <= offset || nextOffset > MAX_FORM_OPTIONS_OFFSET ||
        nextOffset - offset > FORM_OPTIONS_PAGE_ROWS ||
        acceptingOptionsCount > nextOffset - offset) return UNAVAILABLE;
    offset = nextOffset;
  }
  return UNAVAILABLE;
}

export function createVideoEditApi(fetchFn: FetchLike = (input, init) => fetch(input, init)): VideoEditApi {
  return {
    getPage: (videoId, mode, signal) =>
      read(fetchFn, { videoId, mode, signal }, EditPageResponseSchema.safeParse),
    getFormOptions: (videoId, mode, readScope, signal, attached) => readFormOptions(fetchFn, { videoId, mode, readScope, signal }, attached),
  };
}
