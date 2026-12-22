import {
  EventPlaylistSettingsResultSchema,
  EventPlaylistSyncResultSchema,
  ManagePlaylistResponseSchema,
  type ManagePlaylistResponse,
} from "@flamenode/contracts";
import { cancelUnreadBody, getJson, type OpsFetch, type OpsResult } from "./read.js";

function encodePlaylistIdentifier(id: string): string | null {
  if (!id) return null;
  try { return encodeURIComponent(id); }
  catch { return null; }
}

/** An empty, dot-segment or ill-formed UTF-16 ID cannot name this event's URL. */
export function playlistEventOverviewPath(eventId: string): string | null {
  if (eventId === "." || eventId === "..") return null;
  const segment = encodePlaylistIdentifier(eventId);
  return segment === null ? null : "/manage/events/" + segment;
}

/** MIG-0725 U01: playlist endpoints and result schemas from merged MIG-0655. */
export const playlistPagePath = (eventId: string): string => {
  const overview = playlistEventOverviewPath(eventId);
  return overview === null ? "/manage" : overview + "/youtube-playlist";
};

function playlistApiPath(eventId: string): string | null {
  const overview = playlistEventOverviewPath(eventId);
  return overview === null ? null : "/api" + overview + "/youtube-playlist";
}

/** The provider link is a fixed origin; do not replace malformed ID bytes. */
export function youtubePlaylistHref(playlistId: string): string | null {
  const encoded = encodePlaylistIdentifier(playlistId);
  return encoded === null ? null : "https://www.youtube.com/playlist?list=" + encoded;
}

/** A non-direct response cannot prove either a denial or a write outcome.
 * Native fetch rejects redirects; keep the same fence for injected ports. */
function isNonDirectPlaylistReceipt(response: Response): boolean {
  const status = response.status;
  return response.redirected || response.type === "opaque" ||
    response.type === "opaqueredirect" || response.type === "error" ||
    !Number.isInteger(status) || status < 200 || status > 599 ||
    (status >= 300 && status < 400);
}

/** The Hono playlist routes emit application/json, with optional parameters. */
function isPlaylistJsonReceipt(response: Response): boolean {
  return response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

export async function readManagePlaylist(
  fetchFn: OpsFetch,
  eventId: string,
  signal?: AbortSignal,
  onIdentityCheck?: (matches: boolean) => void,
): Promise<OpsResult<ManagePlaylistResponse>> {
  const path = playlistApiPath(eventId);
  if (path === null || signal?.aborted) return { status: "unavailable" };
  // Only the requested private playlist endpoint may supply its receipt.
  const result = await getJson<unknown>(async (path, init) => {
    const response = await fetchFn(path, { ...init, redirect: "error" });
    if (isNonDirectPlaylistReceipt(response) ||
        (response.status === 200 && response.headers?.get("content-range") != null) ||
        (response.status === 200 && !isPlaylistJsonReceipt(response))) {
      cancelUnreadBody(response);
      throw new Error("playlist_read_receipt_invalid");
    }
    return response;
  }, path, signal);
  if (result.status !== "ok") return result;
  const parsed = ManagePlaylistResponseSchema.safeParse(result.data);
  if (!parsed.success) return { status: "unavailable" };
  // A schema-valid response is not necessarily scoped to the requested event.
  // Never expose its title, playlist, or permissions under another event's URL.
  const matches = parsed.data.event.id === eventId;
  if (!signal?.aborted) onIdentityCheck?.(matches);
  return matches ? { status: "ok", data: parsed.data } : { status: "unavailable" };
}

export type PlaylistMutationResult =
  | { status: "success" }
  | { status: "error"; message: string }
  | { status: "anonymous" | "forbidden" | "notFound" | "unavailable" };

async function sendPlaylistWrite(
  fetchFn: OpsFetch,
  eventId: string,
  method: "PUT" | "POST",
  suffix: "" | "/sync",
  body: Record<string, string>,
  signal?: AbortSignal,
): Promise<PlaylistMutationResult> {
  const path = playlistApiPath(eventId);
  if (path === null || signal?.aborted) return { status: "unavailable" };
  try {
    const response = await fetchFn(path + suffix, {
      method,
      redirect: "error",
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    // A followed receipt cannot prove the original mutation's outcome.
    // Refuse redirects at fetch and before any status/body interpretation.
    if (signal?.aborted || isNonDirectPlaylistReceipt(response)) {
      cancelUnreadBody(response);
      return { status: "unavailable" };
    }
    if (response.status === 401) {
      cancelUnreadBody(response);
      return { status: "anonymous" };
    }
    if (response.status === 403) {
      cancelUnreadBody(response);
      return { status: "forbidden" };
    }
    if (response.status === 404) {
      cancelUnreadBody(response);
      return { status: "notFound" };
    }
    // MIG-0655 reports input/lease/conflict denials using the canonical error DTO.
    // Do not infer success from a non-200 receipt or parse unknown outcomes (e.g. 408/5xx).
    const explicitDenial = response.status === 400 || response.status === 409 || response.status === 413;
    if (response.status !== 200 && !explicitDenial) {
      cancelUnreadBody(response);
      return { status: "unavailable" };
    }
    if (!isPlaylistJsonReceipt(response)) {
      cancelUnreadBody(response);
      return { status: "unavailable" };
    }
    const payload: unknown = await response.json();
    if (signal?.aborted) return { status: "unavailable" };
    const parsed = method === "PUT"
      ? EventPlaylistSettingsResultSchema.safeParse(payload)
      : EventPlaylistSyncResultSchema.safeParse(payload);
    if (!parsed.success) return { status: "unavailable" };
    if (!parsed.data.ok) {
      return { status: "error", message: parsed.data.message.slice(0, 500) };
    }
    if (explicitDenial) return { status: "unavailable" };
    return { status: "success" };
  } catch {
    return { status: "unavailable" };
  }
}

export function playlistSettingsBody(form: FormData): Record<string, string> {
  return {
    playlist_id: String(form.get("playlist_id") ?? ""),
    sync_mode: String(form.get("sync_mode") ?? "off"),
    sync_interval_minutes: String(form.get("sync_interval_minutes") ?? "720"),
  };
}

export const saveManagePlaylist = (
  fetchFn: OpsFetch, eventId: string, form: FormData, signal?: AbortSignal,
): Promise<PlaylistMutationResult> =>
  sendPlaylistWrite(fetchFn, eventId, "PUT", "", playlistSettingsBody(form), signal);

export const queueManagePlaylist = (
  fetchFn: OpsFetch, eventId: string, signal?: AbortSignal,
): Promise<PlaylistMutationResult> =>
  sendPlaylistWrite(fetchFn, eventId, "POST", "/sync", {}, signal);

/** Never accept a redirect URL from the API; only map its text to CURRENT query keys. */
export function playlistResultHref(
  eventId: string, action: "saved" | "queued", result: PlaylistMutationResult,
): string {
  const page = playlistPagePath(eventId);
  if (page === "/manage") return page;
  const query = new URLSearchParams();
  if (result.status === "success") query.set(action, "1");
  else if (result.status === "error") query.set("error", result.message);
  else query.set("error", "操作に失敗しました。再読み込みしてお試しください。");
  return page + "?" + query.toString();
}
