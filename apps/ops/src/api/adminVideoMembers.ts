// MIG-0730 provisional read adapter (D-16-1): write SA-085 is still owned by MIG-0650.
// A successful read response is data for rendering, never proof of authorization.
import { AdminVideoMembersResponseSchema, type AdminVideoMembersResponse } from "@flamenode/contracts";
import { MAX_VIDEO_MEMBERS } from "@flamenode/domain/video/atomicLimits";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";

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
      /[\/\\\x00-\x1f]/.test(videoId) || signal?.aborted) {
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
    if (response.redirected || response.type === "opaqueredirect") {
      throw new Error("admin_video_members_redirect");
    }
    return response;
  };
  const response = await getJson<unknown>(
    directFetch, `/api/admin-read/videos/${encoded}/members`, signal,
  );
  if (response.status !== "ok") return response;
  // Do not parse an unbounded array on a malformed 200. CURRENT returns 404
  // when the authoritative D1 public-member query contains >100 rows.
  const body = response.data;
  // Even an injected GET adapter can return a non-JSON object at runtime.
  // Throwing accessors or revoked proxies must not reject the read Promise
  // and leave the Ops page loading forever. Preserve the 100-row early gate.
  let parsed: ReturnType<typeof AdminVideoMembersResponseSchema.safeParse>;
  try {
    // Array.isArray itself throws on revoked Proxies; keep the top-level
    // object/array rejection inside this same fail-closed exception boundary.
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { status: "unavailable" };
    }
    const members = (body as { initialMembers?: unknown }).initialMembers;
    if (!Array.isArray(members)) return { status: "unavailable" };
    const count = members.length;
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_VIDEO_MEMBERS) {
      return { status: "unavailable" };
    }
    // Bind the admitted top-level rows to an ordinary bounded array before
    // schema validation. An injected array may change length or iteration.
    const boundedMembers: unknown[] = [];
    for (let i = 0; i < count; i += 1) boundedMembers.push(members[i]);
    if (members.length !== count) return { status: "unavailable" };
    parsed = AdminVideoMembersResponseSchema.safeParse({
      video: (body as { video?: unknown }).video,
      initialMembers: boundedMembers,
    });
  } catch {
    return { status: "unavailable" };
  }
  if (!parsed.success || parsed.data.video.id !== videoId ||
      parsed.data.initialMembers.some((member) => member.is_public_member !== 1)) {
    // A hidden edit-only member must never become a public participant input.
    return { status: "unavailable" };
  }
  // Zod can synchronously visit getters supplied by an injected legacy/mock
  // json() port. If validation revokes the request, the prior private snapshot
  // must not be published even though getJson checked before parsing began.
  if (signal?.aborted) return { status: "unavailable" };
  return { status: "ok", data: parsed.data };
}
