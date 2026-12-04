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
        keys.has(key) || ids.has(question.clientId)) return false;
    // Both CURRENT and Hono parseOptionsJson emit distinct, nonempty
    // options within these bounds, including on inactive/text questions.
    // Do not silently clip, deduplicate or trim a received edit snapshot:
    // clipping on the producer can legitimately leave trailing whitespace.
    if (question.options.length > MAX_QUESTION_OPTIONS ||
        question.options.some(option => !option || option.length > MAX_OPTION_LENGTH || /[\uD800-\uDBFF]$/.test(option)) ||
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
  return Number.isSafeInteger(data.initial.updated_at) &&
    Number.isSafeInteger(data.pendingCount) && data.pendingCount >= 0 &&
    (!data.isAdmin || Object.values(data.editableSections).every(Boolean));
}

/** Only the two MIG-0721 protected form reads use this boundary.
 * Retire the consumer even if its injected fetch or body ignores AbortSignal.
 * The shared Ops mapper still owns live HTTP denial semantics.
 */
export async function readEventFormJson(
  fetchFn: OpsFetch,
  path: string,
  signal?: AbortSignal,
): Promise<OpsResult<unknown>> {
  const unavailable = { status: "unavailable" } as const;
  if (signal?.aborted) return unavailable;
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
      if (signal?.aborted) throw new Error("Retired event form read");
      if (response.redirected || response.type === "opaque" || response.type === "opaqueredirect" ||
          response.type === "error" || !Number.isInteger(response.status) ||
          response.status < 200 || response.status > 599 ||
          response.ok !== (response.status >= 200 && response.status < 300) ||
          (response.status >= 300 && response.status < 400)) {
        throw new Error("Unexpected event form redirect or opaque receipt");
      }
      // The producer emits a complete JSON representation. A 200 from a
      // partial/range response or a non-JSON transport cannot admit a private
      // editable snapshot. Leave direct denial statuses to the shared mapper.
      if (response.status === 200) {
        const mime = response.headers?.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (response.ok !== true || mime !== "application/json" ||
            response.headers.get("content-range") !== null) {
          throw new Error("Incomplete event form read receipt");
        }
      }
      return response;
    };
    const pending = getJson<unknown>(noRedirectFetch, path, signal);
    const result = cancelled ? await Promise.race([pending, cancelled]) : await pending;
    return signal?.aborted ? unavailable : result;
  } finally {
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
