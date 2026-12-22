/**
 * MIG-0724 U04 provisional client (D-16-1): mirrors CURRENT manage-video.ts FormData
 * keys, but MUST NOT be mounted or enabled before MIG-0603's Hono endpoint and
 * canonical contracts are main-DONE and cross-checked. No automatic write retry.
 */
import { cancelUnreadBody, type OpsFetch } from "./read.js";
import type { ReviewAction, ReviewActionResult } from "../components/videoReview/shared.js";

function validMutationResponse(body: unknown): ReviewActionResult | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const data = body as Record<string, unknown>;
  if (typeof data.ok !== "boolean") return null;
  if (data.message != null && typeof data.message !== "string") return null;
  if (data.nextHref != null && typeof data.nextHref !== "string") return null;
  if (data.pendingPublicReflection != null && typeof data.pendingPublicReflection !== "boolean") return null;
  if (data.retryable != null && typeof data.retryable !== "boolean") return null;
  return {
    ok: data.ok,
    ...(typeof data.message === "string" ? { message: data.message } : {}),
    ...(typeof data.nextHref === "string" ? { nextHref: data.nextHref } : {}),
    ...(typeof data.retryable === "boolean" ? { retryable: data.retryable } : {}),
    ...(data.pendingPublicReflection === true ? { pendingPublicReflection: true } : {}),
  };
}
/** encodeURIComponent leaves exact dot segments unchanged and throws on malformed UTF-16. */
function encodeStatusResourceId(id: string): string | null {
  if (!id || id === "." || id === "..") return null;
  try { return encodeURIComponent(id); } catch { return null; }
}

export function createManageVideoStatusActions(fetchFn: OpsFetch, eventId: string): {
  approve: ReviewAction;
  approveAndNext: ReviewAction;
  setStatus: ReviewAction;
} {
  const mutate = async (fd: FormData, mode: "approve" | "approveAndNext" | "status"):
    Promise<ReviewActionResult> => {
    // Never permit an action to write a different event's video.
    const formEvent = fd.get("event_id");
    const videoId = fd.get("video_id");
    // The canonical parser trims body IDs. Reject any address that would
    // change during that normalization instead of targeting another row.
    if (!eventId || eventId !== eventId.trim() || eventId.includes("\0") ||
        formEvent !== eventId || typeof videoId !== "string" || !videoId ||
        videoId !== videoId.trim() || videoId.includes("\0")) {
      return { ok: false, message: "イベントまたは作品の指定が正しくありません。" };
    }
    const status = mode === "status" ? String(fd.get("status") ?? "").trim() : "public";
    if (!["pending", "public", "private"].includes(status)) {
      return { ok: false, message: "変更先ステータスが正しくありません。" };
    }
    // MIG-0603's staged parser reads these IDs from the JSON body; the
    // future path-bound host must also verify body/path equality. Keep
    // both addresses identical without activating the unmounted endpoint.
    const payload = {
      event_id: eventId,
      video_id: videoId,
      status,
      reason: String(fd.get("reason") ?? "").trim(),
      and_next: mode === "approveAndNext" ? "1" : "0",
    };
    const encodedEventId = encodeStatusResourceId(eventId);
    const encodedVideoId = encodeStatusResourceId(videoId);
    if (encodedEventId === null || encodedVideoId === null) {
      return { ok: false, message: "イベントまたは作品の指定が正しくありません。" };
    }
    const path = `/api/manage/events/${encodedEventId}/videos/${encodedVideoId}/status`;
    try {
      const response = await fetchFn(path, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      // Never follow a redirect for a mutation, or acknowledge an already-followed response.
      if (response.redirected || response.type === "opaque" ||
          response.type === "opaqueredirect" || response.type === "error" ||
          !Number.isInteger(response.status) ||
          (response.status !== 200 && (response.status < 400 || response.status > 599)) ||
          response.ok !== (response.status === 200)) {
        cancelUnreadBody(response);
        return { ok: false, message: "通信状態を確認し、作品の現在の状態を再取得してください。", retryable: true };
      }
      // Reject success-looking JSON on failed HTTP responses. Do not automatically retry writes.
      if (response.status === 401) {
        cancelUnreadBody(response);
        return { ok: false, message: "ログイン状態を再確認してください。", retryable: true };
      }
      if (response.status === 403) {
        cancelUnreadBody(response);
        return { ok: false, message: "このイベントの作品審査権限がありません。", retryable: true };
      }
      if (response.status === 404 || response.status === 501) {
        cancelUnreadBody(response);
        return { ok: false, message: "作品審査APIを利用できません。" };
      }
      const raw: unknown = await response.json();
      const parsed = validMutationResponse(raw);
      if (!parsed) return { ok: false, message: "作品審査APIの応答が不正です。", retryable: true };
      if (response.status !== 200)
        return { ok: false, message: parsed.message ?? "作品状態を再確認してください。", retryable: true };
      // Only an explicit approve-and-next may carry a navigation receipt.
      // For all other results retain the existing refresh-only settlement.
      if ((!parsed.ok || mode !== "approveAndNext") && parsed.nextHref !== undefined) {
        const { nextHref: _ignored, ...rest } = parsed;
        return rest;
      }
      return parsed;
    } catch {
      return { ok: false, message: "通信状態を確認し、作品の現在の状態を再取得してください。", retryable: true };
    }
  };
  return {
    approve: fd => mutate(fd, "approve"),
    approveAndNext: fd => mutate(fd, "approveAndNext"),
    setStatus: fd => mutate(fd, "status"),
  };
}
