// MIG-0730 provisional read adapter (D-16-1): write SA-085 is still owned by MIG-0650.
// A successful read response is data for rendering, never proof of authorization.
import { AdminVideoMembersResponseSchema, type AdminVideoMembersResponse } from "@flamenode/contracts";
import { MAX_VIDEO_MEMBERS } from "@flamenode/domain/video/atomicLimits";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";

/**
 * Admit the same bounded public-member snapshot for both the GET adapter and
 * the read-only view. A direct view caller must not bypass the count guard.
 */
export function parseAdminVideoMembersReceipt(
  body: unknown, videoId: string,
): AdminVideoMembersResponse | null {
  try {
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const members = (body as { initialMembers?: unknown }).initialMembers;
    if (!Array.isArray(members)) return null;
    const count = members.length;
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_VIDEO_MEMBERS) return null;
    // Copy only admitted numeric indexes, never an injected iterator/map or
    // a second collection from a getter. Reject a changed count before Zod.
    const boundedMembers: unknown[] = [];
    for (let i = 0; i < count; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(members, i)) return null;
      boundedMembers.push(members[i]);
    }
    if (members.length !== count) return null;
    const parsed = AdminVideoMembersResponseSchema.safeParse({
      video: (body as { video?: unknown }).video,
      initialMembers: boundedMembers,
    });
    if (!parsed.success || parsed.data.video.id !== videoId ||
        parsed.data.initialMembers.some(member => member.is_public_member !== 1)) return null;
    return parsed.data;
  } catch {
    // Throwing getters and revoked proxies are not authoritative receipts.
    return null;
  }
}

/** Only CURRENT's publicly displayed member rows belong in this editor. */
export async function readAdminVideoMembers(
  videoId: string,
  fetchFn: OpsFetch = (path, init) => fetch(path, init),
  signal?: AbortSignal,
): Promise<OpsResult<AdminVideoMembersResponse>> {
  // Keep read and SA-085 write route IDs under the same fail-closed bounds.
  // Never make a GET for a malformed/overlong path or an already-aborted load.
  if (typeof videoId !== "string" || !videoId || videoId.length > 64 ||
      videoId.trim() !== videoId || videoId === "." || videoId === ".." ||
      /[\/\\\x00-\x1f\x7f]/.test(videoId) || signal?.aborted) {
    return { status: "unavailable" };
  }
  // Invalid UTF-16 must fail closed without rejecting the load promise.
  let encoded: string;
  try {
    encoded = encodeURIComponent(videoId);
  } catch {
    return { status: "unavailable" };
  }

  // This private receipt must come from the requested endpoint, not a
  // followed redirect. Keep the shared GET status/403 mapping untouched.
  const directFetch: OpsFetch = async (path, init) => {
    const response = await fetchFn(path, { ...init, redirect: "error" });
    const responseType = response?.type;
    if (!response || response.redirected || responseType === "opaque" ||
        responseType === "opaqueredirect" || responseType === "error") {
      throw new Error("admin_video_members_redirect");
    }
    return response;
  };
  const response = await getJson<unknown>(
    directFetch, `/api/admin-read/videos/${encoded}/members`, signal,
  );
  if (response.status !== "ok") return response;
  const parsed = parseAdminVideoMembersReceipt(response.data, videoId);
  if (!parsed) return { status: "unavailable" };
  // Zod can synchronously visit getters supplied by an injected legacy/mock
  // json() port. If validation revokes the request, the prior private snapshot
  // must not be published even though getJson checked before parsing began.
  if (signal?.aborted) return { status: "unavailable" };
  return { status: "ok", data: parsed };
}
