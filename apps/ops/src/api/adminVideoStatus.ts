// D-16-1 provisional: replace with @flamenode/contracts at merge
/**
 * MIG-0729 U02: CURRENT SA-001..003/043 FormData -> staged Hono JSON.
 * API MIG-0603 is not yet on main. This adapter must remain UNMOUNTED until
 * canonical response schemas, admin authorization and post-commit effects pass.
 */
import type { OpsFetch } from "./read.js";

export interface AdminVideoMutationResult {
  ok: boolean;
  message?: string;
  nextHref?: string;
  pendingPublicReflection?: boolean;
  retryable?: boolean;
  outcomeUnknown?: true;
}
export type AdminVideoMutation = (data: FormData) => Promise<AdminVideoMutationResult>;
const ALLOWED_STATUSES = new Set(["pending", "public", "private", "voided"]);
const ALLOWED_CASE_TYPES = new Set(["rights", "duplicate", "void", "x_reapply", "operator"]);
const ALLOWED_CASE_VIDEO_STATUSES = new Set(["", "pending", "voided"]);

/** Bound each receipt phase independently: headers and then JSON decoding.
 * Keep the existing injectable body window; either timeout is uncertain and
 * requires readback, never automatic replay. */
export const ADMIN_VIDEO_MUTATION_BODY_DEADLINE_MS = 5_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function normalizeMutationDeadlineMs(deadlineMs: number): number {
  return typeof deadlineMs === "number" && Number.isFinite(deadlineMs) && deadlineMs > 0
    ? Math.min(deadlineMs, MAX_TIMER_DELAY_MS)
    : ADMIN_VIDEO_MUTATION_BODY_DEADLINE_MS;
}

const JSON_CONTENT_TYPE = /^[ \t]*application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i;

function discardLateMutationResponse(response: Response): void {
  try {
    // A noncooperative fetch may resolve after its caller has retired.
    // Best effort only: never wait for an unread stream's cancellation.
    void Promise.resolve(response.body?.cancel()).catch(() => {});
  } catch {
    // Cancellation itself must not replace the uncertain result.
  }
}

async function readMutationResponseHeaders(
  fetchFn: OpsFetch,
  url: string,
  init: RequestInit,
  controller: AbortController,
  deadlineMs: number,
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const safeDeadlineMs = normalizeMutationDeadlineMs(deadlineMs);
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("admin_video_mutation_header_timeout"));
    }, safeDeadlineMs);
  });
  try {
    const pending = Promise.resolve()
      .then(() => {
        if (controller.signal.aborted) {
          throw new Error("admin_video_mutation_header_retired");
        }
        return fetchFn(url, init);
      })
      .then(response => {
        if (controller.signal.aborted) {
          discardLateMutationResponse(response);
          throw new Error("admin_video_mutation_header_retired");
        }
        return response;
      });
    return await Promise.race([pending, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readMutationResponseJson(
  response: Response,
  controller: AbortController,
  deadlineMs: number,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const safeDeadlineMs = normalizeMutationDeadlineMs(deadlineMs);
  const reader = response.body?.getReader();
  try {
    const readBody = (async () => {
      if (!reader) return await response.json();
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let text = "";
      for (const chunk of chunks) {
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      return JSON.parse(text);
    })();
    return await Promise.race([
      readBody,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          if (reader) {
            try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
          }
          reject(new Error("admin_video_mutation_body_timeout"));
        }, safeDeadlineMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (reader) {
      try { reader.releaseLock(); } catch {}
    }
  }
}

function resultFromResponse(data: unknown, submitted: Record<string, string>): AdminVideoMutationResult | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const x = data as Record<string, unknown>;
  const ok = x.ok;
  const message = x.message;
  const rawNextHref = x.nextHref;
  const retryable = x.retryable;
  const pendingPublicReflection = x.pendingPublicReflection;
  const errorCode = x.errorCode;
  if (typeof ok !== "boolean" ||
      (message !== undefined && typeof message !== "string") ||
      (rawNextHref !== undefined && typeof rawNextHref !== "string") ||
      (retryable !== undefined && typeof retryable !== "boolean") ||
      (pendingPublicReflection !== undefined && typeof pendingPublicReflection !== "boolean")) {
    return null;
  }
  // MIG-0603 uses status_unverified with retryable:false to forbid
  // replaying a write whose outcome cannot be established. This adapter's
  // retryable flag means an authorized GET, not permission to repeat POST.
  // Keep all four local mutation ports behind the existing readback gate.
  if (errorCode === "status_unverified") {
    if (ok) return null;
    return {
      ok: false,
      message: typeof message === "string" ? message : "状態を再取得してから操作してください。",
      retryable: true,
      outcomeUnknown: true,
    };
  }
  // Only CURRENT's public approve-and-next operation can return a queue
  // navigation receipt. Ordinary approve/status/case mutations only refresh.
  const nextHref = ok === true && submitted.and_next === "1" &&
    submitted.status === "public" && typeof rawNextHref === "string" &&
    safeAdminNextHref(rawNextHref, { videoId: submitted.video_id, eventId: submitted.review_event_id ?? "" })
    ? rawNextHref : undefined;
  return {
    ok,
    ...(typeof message === "string" ? { message } : {}),
    ...(nextHref ? { nextHref } : {}),
    ...(pendingPublicReflection === true ? { pendingPublicReflection: true } : {}),
    ...(retryable === true ? { retryable: true } : {}),
  };
}
/** CURRENT resolveApproveAndNextHref returns a next detail OR the review queue
 * fallback. Admit only those two route shapes and preserve the submitted event
 * filter; a confirmed mutation with a bad navigation hint still needs readback.
 */
export function safeAdminNextHref(url: string, expected?: { videoId: string; eventId: string }): boolean {
  if (typeof url !== "string" || url !== url.trim() || /[\\\x00-\x1f\x7f#]/.test(url)) return false;
  const question = url.indexOf("?");
  const path = question < 0 ? url : url.slice(0, question);
  const query = question < 0 ? "" : url.slice(question + 1);
  const list = path === "/admin/videos";
  const detail = /^\/admin\/videos\/([^/]+)$/.exec(path);
  if (!list && !detail) return false;
  try {
    // Check the raw path before any browser URL normalization, then decode
    // the single segment just as the detail route does. No dot segments,
    // control characters, double-encoded slash aliases or self-next.
    if (detail) {
      const id = decodeURIComponent(detail[1]!);
      if (!id || id.length > 256 || id !== id.trim() || id === "." || id === ".." ||
          /[\u0000-\u001f\u007f]/.test(id) || /%2f/i.test(id) || id === expected?.videoId) return false;
    }
    let eventId = "";
    const event = list ? /^status=review(?:&event=([^&]+))?$/.exec(query)
      : question < 0 ? null : /^event=([^&]+)$/.exec(query);
    if (list ? !event : question >= 0 && !event) return false;
    if (event?.[1]) {
      eventId = decodeURIComponent(event[1].replace(/\+/g, " "));
      if (!eventId || eventId !== eventId.trim() || eventId.length > 128 || /[\u0000-\u001f\u007f]/.test(eventId)) return false;
    }
    return expected === undefined || eventId === expected.eventId;
  } catch { return false; }
}
async function post(
  fetchFn: OpsFetch,
  url: string,
  body: Record<string, string>,
  responseBodyDeadlineMs = ADMIN_VIDEO_MUTATION_BODY_DEADLINE_MS,
): Promise<AdminVideoMutationResult> {
  try {
    const controller = new AbortController();
    const res = await readMutationResponseHeaders(fetchFn, url, {
      method: "POST", credentials: "same-origin", cache: "no-store", redirect: "manual",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    }, controller, responseBodyDeadlineMs);
    // A write might already have committed before a redirect was returned.
    // Never follow it (307/308 can replay the POST body) or trust a final
    // redirected response as the selected mutation receipt. Refetch state,
    // not the mutation; do not expose the redirect destination or body.
    const resType = res.type;
    const resStatus = res.status;
    if (res.redirected || resType === "opaqueredirect" || resType === "opaque" ||
        resType === "error" || !Number.isInteger(resStatus) || resStatus < 200 || resStatus > 599 ||
        res.ok !== (resStatus >= 200 && resStatus < 300) ||
        (resStatus >= 300 && resStatus < 400)) {
      throw new Error("Unexpected admin video mutation redirect or opaque receipt");
    }
    if (resStatus === 401) return { ok: false, message: "ログイン状態を再確認してください。", retryable: true };
    if (resStatus === 403) return { ok: false, message: "管理者権限がありません。", retryable: true };
    if (resStatus === 404 || resStatus === 501)
      return { ok: false, message: "管理者APIを利用できません。" };
    // The CURRENT action is synchronous. An unexpected 2xx such as 202
    // Accepted or 206 Partial Content is not a committed mutation receipt.
    // Do not parse an optimistic success body; require the canonical 200.
    if (resStatus >= 200 && resStatus < 300 && resStatus !== 200) {
      throw new Error("Unexpected non-final admin video mutation status");
    }
    // Require a direct, complete JSON representation before reading the body.
    // A range-marked or non-JSON receipt is unverified and must reconcile via GET.
    const resHeaders = res.headers;
    if (resHeaders?.has("content-range") ||
        !JSON_CONTENT_TYPE.test(resHeaders?.get("content-type") ?? "")) {
      throw new Error("Unexpected admin video mutation media type or partial receipt");
    }
    const parsed = resultFromResponse(await readMutationResponseJson(res, controller, responseBodyDeadlineMs), body);
    if (!parsed) return { ok: false, message: "管理者APIの応答が不正です。", retryable: true, outcomeUnknown: true };
    if (resStatus < 200 || resStatus >= 300) {
      // A 400/422 validation failure is not an uncertain write and must not
      // trigger an unnecessary refetch. Conflicts and server errors must
      // refresh authoritative state before any manual retry.
      const refresh = resStatus === 409 || resStatus >= 500 || parsed.retryable === true;
      return {
        ok: false,
        message: parsed.message ?? "作品状態を再取得してください。",
        ...(refresh ? { retryable: true } : {}),
        ...(resStatus >= 500 || parsed.outcomeUnknown ? { outcomeUnknown: true } : {}),
      };
    }
    return parsed;
  } catch {
    // No automatic replay after an uncertain write: the mutation may already be committed.
    return {
      ok: false, message: "通信状態を確認し、作品の現在の状態を再取得してください。",
      retryable: true, outcomeUnknown: true,
    };
  }
}
const value = (fd: FormData, name: string) => String(fd.get(name) ?? "").trim();

/** A private read identifies an exact persisted video. CURRENT status input
 * trims video_id; never silently turn the selected record into another ID.
 * The staged path must also survive browser URL normalization. */
function readExactVideoId(fd: FormData): string | null {
  const ids = fd.getAll("video_id");
  const id = ids[0];
  if (ids.length !== 1 || typeof id !== "string" || !id || id.length > 256 ||
      id !== id.trim() || id === "." || id === ".." ||
      /[\u0000-\u001f\u007f]/.test(id) || /%2f/i.test(id)) return null;
  try { encodeURIComponent(id); }
  catch { return null; }
  return id;
}

export function createAdminVideoStatusActions(
  fetchFn: OpsFetch,
  responseBodyDeadlineMs = ADMIN_VIDEO_MUTATION_BODY_DEADLINE_MS,
): {
  approve: AdminVideoMutation;
  approveAndNext: AdminVideoMutation;
  setStatus: AdminVideoMutation;
} {
  async function mutate(fd: FormData, mode: "approve" | "approveAndNext" | "status"): Promise<AdminVideoMutationResult> {
    const videoId = readExactVideoId(fd);
    const status = mode === "status" ? value(fd, "status") : "public";
    if (!videoId || !ALLOWED_STATUSES.has(status))
      return { ok: false, message: "作品または公開状態が正しくありません。" };
    const reason = value(fd, "reason");
    const caseId = value(fd, "case_id");
    const reviewEventId = value(fd, "review_event_id");
    if (reason.length > 500 || (reviewEventId && reviewEventId.length > 128))
      return { ok: false, message: "入力文字数が上限を超えています。" };
    // MIG-0603's staged AdminVideoStatusBodySchema consumes video_id in JSON.
    // Keep the provisional path and JSON identity identical; no route mount.
    const payload: Record<string, string> = { video_id: videoId, status, reason };
    if (caseId) payload.case_id = caseId;
    if (reviewEventId) payload.review_event_id = reviewEventId;
    if (mode === "approveAndNext") payload.and_next = "1";
    if (status === "voided") payload.void_reason_category = value(fd, "void_reason_category") || "operator_decision";
    return post(fetchFn, `/api/admin/videos/${encodeURIComponent(videoId)}/status`, payload, responseBodyDeadlineMs);
  }
  return {
    approve: fd => mutate(fd, "approve"),
    approveAndNext: fd => mutate(fd, "approveAndNext"),
    setStatus: fd => mutate(fd, "status"),
  };
}

export function createModerationCaseAction(
  fetchFn: OpsFetch,
  responseBodyDeadlineMs = ADMIN_VIDEO_MUTATION_BODY_DEADLINE_MS,
): AdminVideoMutation {
  return async (fd: FormData) => {
    const videoId = readExactVideoId(fd);
    const caseType = value(fd, "case_type");
    if (!videoId || !ALLOWED_CASE_TYPES.has(caseType))
      return { ok: false, message: "作品またはケース種別が正しくありません。" };
    if (value(fd, "public_reason").length > 1000 ||
        value(fd, "private_note").length > 2000 ||
        value(fd, "related_x_user_id").length > 40 ||
        !ALLOWED_CASE_VIDEO_STATUSES.has(value(fd, "video_status")))
      return { ok: false, message: "入力が不正です。" };
    const body: Record<string, string> = { case_type: caseType };
    for (const field of ["public_reason", "private_note", "due_at", "related_x_user_id", "video_status"]) {
      body[field] = value(fd, field);
    }
    // Pathless SA-043 retains its authoritative video_id body key.
    body.video_id = videoId;
    return post(fetchFn, "/api/admin/moderation/cases", body, responseBodyDeadlineMs);
  };
}
