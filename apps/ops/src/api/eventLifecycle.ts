// MIG-0721 U02a: read-only Manage EventEdit boundary, staged TEST_ONLY until a real consumer mounts.
import { ManageEventEditResponseSchema, type ManageEventEditResponse } from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";
import { normalizeQuestionKey } from "../lib/event/customQuestions.js";

// Match the bounded Hono producer, not the form's permissive legacy
// draft/template parser. A malformed response is not an empty settings
// snapshot and must not seed an editable form.
const MAX_GENERAL_QUESTIONS = 18;
const MAX_STAGE_QUESTIONS = 100;
const MAX_QUESTION_OPTIONS = 50;
const MAX_OPTION_LENGTH = 200;
function isStageKey(key: string): boolean {
  return key === "stage_permission" || key.startsWith("stage_permission_");
}
function validQuestionSnapshot(initial: ManageEventEditResponse["initial"]): boolean {
  if (initial.custom_questions.length > MAX_GENERAL_QUESTIONS) return false;
  // CURRENT's general-question planner and stage settings normalize keys
  // before persistence. Distinct raw DB keys can collapse into the same
  // question (including after truncation), or cross into the stage namespace.
  // Refuse an ambiguous inventory rather than opening a destructive form.
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const question of initial.custom_questions) {
    const key = normalizeQuestionKey(question.question_key);
    if (!key || isStageKey(question.question_key) || isStageKey(key) ||
        typeof question.clientId !== "string" || !question.clientId.trim() ||
        keys.has(key) || ids.has(question.clientId)) return false;
    // Both CURRENT and Hono parseOptionsJson emit distinct, nonempty
    // options within these bounds, including on inactive/text questions.
    // Do not silently clip, deduplicate or trim a received edit snapshot:
    // clipping on the producer can legitimately leave trailing whitespace.
    if (question.options.length > MAX_QUESTION_OPTIONS ||
        question.options.some(option => typeof option !== "string" || !option || option.length > MAX_OPTION_LENGTH || /[\uD800-\uDFFF]/u.test(option)) ||
        new Set(question.options).size !== question.options.length) return false;
    keys.add(key);
    ids.add(question.clientId);
  }
  const raw = initial.video_form_settings_json;
  if (raw === null) return true;
  try {
    const settings: unknown = JSON.parse(raw);
    if (!settings || typeof settings !== "object" || Array.isArray(settings) ||
        !("stage_permissions" in settings) || !Array.isArray(settings.stage_permissions) ||
        settings.stage_permissions.length > MAX_STAGE_QUESTIONS) return false;
    for (const row of settings.stage_permissions) {
      if (!row || typeof row !== "object" || Array.isArray(row) ||
          typeof row.id !== "string" || !isStageKey(row.id) ||
          typeof row.enabled !== "boolean" || typeof row.required !== "boolean" ||
          typeof row.label !== "string" || typeof row.description !== "string" ||
          typeof row.placeholder !== "string") return false;
      const key = normalizeQuestionKey(row.id);
      if (!isStageKey(key) || keys.has(key)) return false;
      keys.add(key);
    }
    return true;
  } catch { return false; }
}

// CURRENT's update action requires the rendered revision to be a safe
// integer and compare equal to the stored updated_at. COUNT(*) is a
// nonnegative integer; admin snapshots grant all four editable sections.
// Do not normalize a revision or expand a contradictory grant.
function validEditReceipt(data: ManageEventEditResponse): boolean {
  if (!Number.isSafeInteger(data.initial.updated_at)) return false;
  if (!Number.isSafeInteger(data.pendingCount) || data.pendingCount < 0) return false;
  if (typeof data.isAdmin !== "boolean") return false;
  if (!data.isAdmin) return true;
  const sections = data.editableSections;
  if (!sections || typeof sections !== "object" || Array.isArray(sections)) return false;
  const values = Object.values(sections);
  return values.length > 0 && values.every(value => value === true);
}

/** Only the two MIG-0721 protected form reads use this boundary.
 * Retire the consumer even if its injected fetch or body ignores AbortSignal.
 * The shared Ops mapper still owns live HTTP denial semantics.
 */
const EVENT_FORM_READ_TIMEOUT_MS = 15_000;

function isUtf8JsonContentType(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const [mediaType, ...params] = raw.split(";").map(part => part.trim().toLowerCase());
  if (mediaType !== "application/json") return false;
  for (const param of params) {
    if (!param) continue;
    const eqIdx = param.indexOf("=");
    if (eqIdx === -1) continue;
    const key = param.slice(0, eqIdx).trim();
    if (key !== "charset") continue;
    const rawVal = param.slice(eqIdx + 1).trim();
    const quoted = /^"([^"]*)"$/.exec(rawVal);
    if ((rawVal.startsWith('"') || rawVal.endsWith('"')) && !quoted) return false;
    const charset = quoted ? quoted[1] : rawVal;
    if (charset !== "utf-8" && charset !== "utf8") return false;
  }
  return true;
}

function cancelUnreadBody(response: Response): void {
  try {
    void response.body?.cancel?.().catch(() => {});
  } catch {
    // Best-effort cleanup for rejected/retired unread streams.
  }
}

export async function readEventFormJson(
  fetchFn: OpsFetch,
  path: string,
  signal?: AbortSignal,
  timeoutMs: number = EVENT_FORM_READ_TIMEOUT_MS,
): Promise<OpsResult<unknown>> {
  const unavailable = { status: "unavailable" } as const;
  if (signal?.aborted) return unavailable;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = timeoutMs > 0 && Number.isFinite(timeoutMs)
    ? new Promise<typeof unavailable>(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(unavailable);
        }, timeoutMs);
        if (timer && typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
          timer.unref();
        }
      })
    : null;
  let onAbort: (() => void) | undefined;
  const cancelled = signal ? new Promise<typeof unavailable>(resolve => {
    onAbort = () => resolve(unavailable);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) resolve(unavailable);
  }) : null;
  try {
    if (signal?.aborted) return unavailable;
    const noRedirectFetch: OpsFetch = async (path, init) => {
      const response = await fetchFn(path, { ...init, redirect: "error" });
      if (signal?.aborted || timedOut) {
        cancelUnreadBody(response);
        throw new Error("Retired event form read");
      }
      if (response.redirected || response.type === "opaque" || response.type === "opaqueredirect" ||
          response.type === "error" || !Number.isInteger(response.status) ||
          response.status < 200 || response.status > 599 ||
          response.ok !== (response.status >= 200 && response.status < 300) ||
          (response.status >= 300 && response.status < 400)) {
        throw new Error("Unexpected event form redirect or opaque receipt");
      }
      // The producer emits a complete JSON representation. A 200 from a
      // partial/range response or a non-JSON/non-UTF-8 transport cannot admit
      // a private editable snapshot. Leave direct denial statuses to the shared mapper.
      if (response.status === 200) {
        if (response.ok !== true || !isUtf8JsonContentType(response.headers?.get("content-type")) ||
            response.headers.get("content-range") !== null) {
          cancelUnreadBody(response);
          throw new Error("Incomplete event form read receipt");
        }
      } else if (response.status === 403 &&
                 (response.headers?.get("content-range") !== null ||
                  !isUtf8JsonContentType(response.headers?.get("content-type")))) {
        cancelUnreadBody(response);
        return new Response(null, { status: 403, statusText: response.statusText });
      }
      return response;
    };
    const pending = getJson<unknown>(noRedirectFetch, path, signal);
    const racers: Promise<OpsResult<unknown>>[] = [pending];
    if (cancelled) racers.push(cancelled);
    if (timeoutPromise) racers.push(timeoutPromise);
    const result = racers.length > 1 ? await Promise.race(racers) : await pending;
    return signal?.aborted || timedOut ? unavailable : result;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/** Preserve the server-resolved access snapshot; parsing is not authorization. */
export async function readManageEventEdit(
  eventId: string,
  fetchFn: OpsFetch = (path, init) => fetch(path, init),
  signal?: AbortSignal,
): Promise<OpsResult<ManageEventEditResponse>> {
  if (signal?.aborted || !eventId || eventId === "." || eventId === ".." || eventId.includes("\0")) {
    return { status: "unavailable" };
  }
  // Dot segments can change the requested path; malformed UTF-16 must never
  // reject the read promise or reach the network. Preserve other opaque IDs.
  let encodedId: string;
  try {
    encodedId = encodeURIComponent(eventId);
  } catch {
    return { status: "unavailable" };
  }
  const response = await readEventFormJson(
    fetchFn,
    "/api/manage/events/" + encodedId + "/edit",
    signal,
  );
  // Cancellation can occur between the shared mapper resolving and this
  // consumer resuming. Never admit a retired result, including a denial.
  if (signal?.aborted) return { status: "unavailable" };
  if (response.status !== "ok") return response;
  const parsed = ManageEventEditResponseSchema.safeParse(response.data);
  return parsed.success && parsed.data.initial.id === eventId &&
    validEditReceipt(parsed.data) && validQuestionSnapshot(parsed.data.initial)
    ? { status: "ok", data: parsed.data } : { status: "unavailable" };
}
