/** MIG-0724 U03: read-only detail client; Hono permission checks are authoritative. */
import { ManageVideoDetailResponseSchema, type ManageVideoDetailResponse } from "@flamenode/contracts";
import type { OpsFetch, OpsResult } from "./read.js";
import { readManageVideoJson } from "./manageVideos.js";

export type ManageVideoDetailApi = ReturnType<typeof createManageVideoDetailApi>;

/** CURRENT fetchEventVideoReviewDetail and Hono both project exactly one
 * event, even when the underlying video is linked to several. These checks
 * validate the producer receipt, never the caller's entitlement. */
export function validManageVideoDetailReceipt(
  data: ManageVideoDetailResponse, eventId: string, videoId: string,
): boolean {
  const { video } = data;
  if (data.event.id !== eventId || video.id !== videoId ||
      video.event_ids.length !== 1 || video.event_ids[0] !== eventId ||
      !Number.isSafeInteger(video.created_at) ||
      !Number.isSafeInteger(data.pendingCount) || data.pendingCount < 0 ||
      (data.isAdmin && !data.canReview) ||
      (video.visibility_status === "pending" && data.pendingCount === 0) ||
      video.customAnswers.length > 100 || video.members.length > 100) return false;
  // The producer derives answers with trim() || "（未回答）" and joins
  // chapters only to a member having an X ID. A blank answer is not an
  // authoritative missing-answer marker, nor a chapter an unlinked member's.
  if (video.customAnswers.some(answer => !answer.answer.trim() ||
      answer.answer !== answer.answer.trim()) ||
      video.members.some(member => !member.x_user_id && member.chapters !== null)) return false;
  // CURRENT and Hono build one chaptersByXUserId map per video, including
  // the capped prefix in TARGET. Repeated members with the exact same raw
  // X ID must receive the same projection. Do not normalize IDs or merge
  // members: distinct legacy spellings and repeated member roles are valid.
  const chaptersByXId = new Map<string, string | null>();
  for (const member of video.members) {
    const id = member.x_user_id;
    if (!id) continue;
    if (chaptersByXId.has(id) && chaptersByXId.get(id) !== member.chapters) return false;
    chaptersByXId.set(id, member.chapters);
  }
  return true;
}

function validateDetail(payload: unknown, eventId: string, videoId: string): ManageVideoDetailResponse | null {
  const parsed = ManageVideoDetailResponseSchema.safeParse(payload);
  if (!parsed.success || !validManageVideoDetailReceipt(parsed.data, eventId, videoId)) return null;
  return parsed.data;
}

export function createManageVideoDetailApi(fetchFn: OpsFetch) {
  return {
    async getDetail(
      eventId: string, videoId: string, signal?: AbortSignal,
    ): Promise<OpsResult<ManageVideoDetailResponse>> {
      if (signal?.aborted || !eventId || !videoId ||
          eventId === "." || eventId === ".." || videoId === "." || videoId === "..") {
        return { status: "unavailable" };
      }
      // WHATWG URL parsing normalizes literal (even percent-encoded) dot
      // segments. Malformed UTF-16 also throws in encodeURIComponent. Do not
      // issue a request for another path or reject the loader promise.
      let path: string;
      try {
        path = `/api/manage/events/${encodeURIComponent(eventId)}/videos/${encodeURIComponent(videoId)}`;
      } catch {
        return { status: "unavailable" };
      }
      const response = await readManageVideoJson(fetchFn, path, signal);
      if (response.status !== "ok") return response;
      if (signal?.aborted) return { status: "unavailable" };
      const data = validateDetail(response.data, eventId, videoId);
      return data ? { status: "ok", data } : { status: "unavailable" };
    },
  };
}
