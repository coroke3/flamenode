import {
  AdminVideoDetailResponseSchema,
  type AdminVideoDetailResponse,
  type AdminVideoModerationCase,
} from "@flamenode/contracts";
import type { OpsFetch, OpsResult } from "./read.js";
import { readAdminVideoJson } from "./adminVideos.js";

/** CURRENT extractYoutubeId parity for the two unmounted admin consumers.
 * Reconcile with the MIG-0724 shared video-review owner (D-17-6) before mount.
 */
export function adminVideoYoutubeId(supplied: string | null | undefined): string | null {
  const youtubeIdPattern = /^[A-Za-z0-9_-]{11}$/;
  if (typeof supplied === "string" && supplied) {
    const trimmed = supplied.trim();
    if (youtubeIdPattern.test(trimmed)) return trimmed;
    try {
      const url = new URL(trimmed);
      if (url.protocol === "http:" || url.protocol === "https:") {
        const host = url.hostname.toLowerCase().replace(/^www\./, "");
        if (host === "youtu.be") {
          const id = url.pathname.split("/").filter(Boolean)[0];
          if (id && youtubeIdPattern.test(id)) return id;
        }
        if (host === "youtube.com" || host.endsWith(".youtube.com")) {
          const queryId = url.searchParams.get("v");
          if (queryId && youtubeIdPattern.test(queryId)) return queryId;
          const parts = url.pathname.split("/").filter(Boolean);
          const index = parts.findIndex(part =>
            ["shorts", "embed", "live", "v"].includes(part));
          if (index >= 0 && parts[index + 1] &&
              youtubeIdPattern.test(parts[index + 1]!)) {
            return parts[index + 1]!;
          }
        }
      }
    } catch {
      // Invalid or hostile video URL: no image request.
    }
  }
  return null;
}

export function adminVideoThumbnailHref(
  supplied: string | null | undefined,
  size: "default" | "maxresdefault",
): string | null {
  const id = adminVideoYoutubeId(supplied);
  return id ? `/api/youtube-thumbnail/${id}/${size}` : null;
}

/** MIG-0729 U02: keep detail's optional event context in the GET and return URLs. */
export function adminVideoDetailPath(videoId: string, event: string | null = null): string {
  let encodedId: string;
  try {
    encodedId = encodeURIComponent(videoId);
  } catch {
    return "/admin/videos";
  }
  const path = `/admin/videos/${encodedId}`;
  if (!event) return path;
  try {
    return `${path}?event=${encodeURIComponent(event)}`;
  } catch {
    return path;
  }
}

export function adminVideoBackHref(event: string | null): string {
  if (!event) return "/admin/videos";
  try {
    return `/admin/videos?status=review&event=${encodeURIComponent(event)}`;
  } catch {
    return "/admin/videos";
  }
}

/**
 * The status-write handler accepts a matching open case created by a void
 * transition ("void", "duplicate", or "rights"). Unrelated open cases are
 * rejected by that handler, so do not advertise un-void until one exists.
 */
export function selectOpenVoidCaseId(cases: readonly AdminVideoModerationCase[]): string | null {
  if (!Array.isArray(cases)) return null;
  let fallbackId: string | null = null;
  for (let i = 0; i < cases.length; i += 1) {
    if (!Object.hasOwn(cases, i)) continue;
    const item = cases[i];
    if (!item || typeof item !== "object") continue;
    const status = item.status;
    if (status !== "open") continue;
    const caseType = item.case_type;
    if (caseType !== "void" && caseType !== "duplicate" && caseType !== "rights") continue;
    const id = item.id;
    if (typeof id !== "string" || id.trim().length === 0) continue;
    if (caseType === "void") return id;
    if (fallbackId === null) fallbackId = id;
  }
  return fallbackId;
}

type AdminVideoDetailResult = OpsResult<AdminVideoDetailResponse> | { status: "invalid" };

export async function loadAdminVideoDetail(
  fetchFn: OpsFetch,
  videoId: string,
  event: string | null,
  signal?: AbortSignal,
): Promise<AdminVideoDetailResult> {
  if (signal?.aborted) return { status: "unavailable" };
  // Apply the same path admission as adminVideoRowLinks. Direct navigation
  // must not normalize a persisted ID into a different resource.
  if (!videoId || videoId.length > 256 || videoId === "." || videoId === ".." ||
      /[\u0000-\u001f\u007f]/.test(videoId) || /%2f/i.test(videoId)) {
    return { status: "notFound" };
  }
  let encodedId: string;
  try { encodedId = encodeURIComponent(videoId); }
  catch { return { status: "notFound" }; }
  let url: string;
  try {
    url = "/api/admin-read/videos/" + encodedId + (event ? "?event=" + encodeURIComponent(event) : "");
  } catch { return { status: "invalid" }; }
  // Redirected, opaque and incomplete successful responses are not authoritative
  // private receipts. Evict same-key cached details and controls instead of
  // preserving them as for ordinary transient failures. Never read their bodies.
  let invalidReceipt = false;
  const response = await readAdminVideoJson(fetchFn, url, signal, received => {
    const responseType = received.type;
    const status = received.status;
    const headers = received.headers;
    if (received.redirected || responseType === "opaqueredirect" ||
        responseType === "opaque" || responseType === "error" ||
        !Number.isInteger(status) || status < 200 || status > 599 ||
        received.ok !== (status >= 200 && status < 300) ||
        (status >= 300 && status < 400) ||
        (status > 200 && status < 300) ||
        (status === 200 && headers?.has("content-range"))) {
      invalidReceipt = true;
      throw new Error("Unexpected admin video detail receipt");
    }
    invalidReceipt = status === 200;
    // A wrong/missing successful media type is an invalid private receipt,
    // not a transient refresh failure that could retain prior controls.
    if (invalidReceipt && !/^[ \t]*application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i.test(headers?.get("content-type") ?? "")) {
      throw new Error("Unexpected admin video detail media type");
    }
  });
  if (signal?.aborted) return { status: "unavailable" };
  if (response.status === "unavailable" && invalidReceipt) {
    return { status: "invalid" };
  }
  if (response.status !== "ok") return response;
  const parsed = AdminVideoDetailResponseSchema.safeParse(response.data);
  // The Hono read handler echoes c.req.query("event")?.trim() || null.
  // Accept only the DTO for this exact video and normalized review context.
  const expectedEvent = event?.trim() || null;
  if (!parsed.success || parsed.data.video.id !== videoId || parsed.data.event !== expectedEvent) {
    return { status: "invalid" };
  }
  return { status: "ok", data: parsed.data };
}

// CURRENT videoVisibilityLabels and collaborator-permissions presentation.
// The list and detail badges agree, while form options preserve the distinct
// CURRENT labels/descriptions. These are display-only; wire values stay exact.
const VISIBILITY_DISPLAY: Record<string, { label: string; badge: string }> = {
  pending: { label: "審査待ち", badge: "fn-badge-warning" },
  public: { label: "公開", badge: "fn-badge-accent" },
  private: { label: "非公開", badge: "fn-badge-soft" },
  voided: { label: "無効化", badge: "fn-badge-danger" },
};
const STATUS_OPTION_DISPLAY: Record<string, { label: string; description: string }> = {
  pending: {
    label: "公開待ち",
    description: "提出済みで運営確認や公開処理を待っている状態です。",
  },
  public: {
    label: "公開",
    description:
      "一覧やイベントページから閲覧できる通常公開です。YouTube限定公開の動画もこの状態で扱います。",
  },
  private: {
    label: "非公開",
    description: "投稿者本人と管理者だけが閲覧できる状態です。",
  },
  voided: {
    label: "無効化",
    description: "重複、権利確認、取り下げなどで無効化された状態です。",
  },
};
const VOID_REASON_DISPLAY: Record<string, string> = {
  x_id_invalid: "X ID 不正",
  duplicate: "重複投稿",
  withdrawn_by_creator: "投稿者による取り下げ",
  operator_decision: "運営判断",
  expired: "期限切れ",
};

export function adminVideoVisibilityPresentation(status: string): { label: string; badge: string } {
  return Object.hasOwn(VISIBILITY_DISPLAY, status)
    ? VISIBILITY_DISPLAY[status]!
    : { label: status, badge: "fn-badge-soft" };
}

export function adminVideoStatusOptionLabel(status: string): string {
  if (!Object.hasOwn(STATUS_OPTION_DISPLAY, status)) return status;
  const meta = STATUS_OPTION_DISPLAY[status]!;
  return `${meta.label} (${status}) — ${meta.description}`;
}

export function adminVideoVoidReasonLabel(category: string): string {
  return Object.hasOwn(VOID_REASON_DISPLAY, category)
    ? `${VOID_REASON_DISPLAY[category]} (${category})` : category;
}

const adminDateFormatter = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** Parity with CURRENT formatUnix: timestamps are UTC-based Unix seconds rendered in JST. */
export function formatAdminVideoUnix(unixSec: number | null): string {
  if (unixSec === null || !Number.isFinite(unixSec)) return "-";
  const date = new Date(unixSec * 1000);
  return Number.isFinite(date.getTime()) ? adminDateFormatter.format(date) : "-";
}
