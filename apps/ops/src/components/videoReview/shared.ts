/** MIG-0724 U01: browser-safe CURRENT review UI metadata; never an authorization boundary. */
export type ReviewActionResult = {
  ok: boolean;
  message?: string;
  retryable?: boolean;
  pendingPublicReflection?: boolean;
  nextHref?: string;
  traceId?: string;
};
export type ReviewAction = (fd: FormData) => Promise<ReviewActionResult>;
export type VideoVisibilityStatus = "pending" | "public" | "private" | "voided";
export const VIDEO_STATUS_LABELS: Record<VideoVisibilityStatus, { label: string; description: string }> = {
  pending: { label: "公開待ち", description: "提出済みで運営確認や公開処理を待っている状態です。" },
  public: { label: "公開", description: "一覧やイベントページから閲覧できる通常公開です。YouTube限定公開の動画もこの状態で扱います。" },
  private: { label: "非公開", description: "投稿者本人と管理者だけが閲覧できる状態です。" },
  voided: { label: "無効化", description: "重複、権利確認、取り下げなどで無効化された状態です。" },
};
export const VOID_REASON_LABELS = {
  x_id_invalid: "X ID 不正", duplicate: "重複投稿",
  withdrawn_by_creator: "投稿者による取り下げ",
  operator_decision: "運営判断", expired: "期限切れ",
} as const;
export const COMMUNICATION_ERROR_MESSAGE =
  "通信エラーが発生しました。状態を再取得してもう一度お試しください。";
export const PUBLIC_REFLECTION_DELAY_MESSAGE =
  "公開ページへの反映は、静的データの再生成が完了するまでしばらく時間がかかることがあります。";
export function videoVisibilityLabel(status: string): string {
  // Review queue uses CURRENT admin labels; the form's pending option says 公開待ち.
  if (status === "pending") return "審査待ち";
  return Object.prototype.hasOwnProperty.call(VIDEO_STATUS_LABELS, status)
    ? VIDEO_STATUS_LABELS[status as VideoVisibilityStatus].label
    : status;
}
export function videoVisibilityBadgeClass(status: string): string {
  if (status === "public") return "fn-badge-accent";
  if (status === "pending") return "fn-badge-warning";
  if (status === "voided") return "fn-badge-danger";
  return "fn-badge-soft";
}
// CURRENT src/lib/youtube/id.ts: raw IDs and supported legacy URL forms.
// Keep the parser private to the shared review module pending D-17-6 consumer integration.
const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
function extractYoutubeId(input: string | null | undefined): string | null {
  if (!input) return null;
  const trimmed = input.trim();
  if (YOUTUBE_ID_RE.test(trimmed)) return trimmed;

  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "youtu.be") {
      const id = url.pathname.split("/").filter(Boolean)[0];
      return id && YOUTUBE_ID_RE.test(id) ? id : null;
    }
    if (host === "youtube.com" || host.endsWith(".youtube.com")) {
      const v = url.searchParams.get("v");
      if (v && YOUTUBE_ID_RE.test(v)) return v;
      // /shorts/ID, /embed/ID, /live/ID
      const parts = url.pathname.split("/").filter(Boolean);
      const idx = parts.findIndex((p) =>
        ["shorts", "embed", "live", "v"].includes(p),
      );
      if (idx >= 0 && parts[idx + 1] && YOUTUBE_ID_RE.test(parts[idx + 1])) {
        return parts[idx + 1];
      }
    }
  } catch {
    /* not a URL */
  }
  return null;
}
// CURRENT videoPageHref: use the normalized YouTube ID, not the raw URL.
// Unsupported internal IDs must not become a different public route.
const SAFE_INTERNAL_VIDEO_ID = /^[A-Za-z0-9_-]{1,128}$/;
export function videoReviewPublicHref(video: { id: string; youtube_video_id?: string | null }): string {
  const youtubeId = extractYoutubeId(video.youtube_video_id);
  if (youtubeId) return `/${youtubeId}`;
  return SAFE_INTERNAL_VIDEO_ID.test(video.id) ? `/${video.id}` : "/list";
}

export function youtubeThumbUrl(id: string | null | undefined, size: "default" | "maxresdefault"): string {
  const youtubeId = extractYoutubeId(id);
  return youtubeId ? `/api/youtube-thumbnail/${youtubeId}/${size}` : "";
}
function encodeYoutubeIdComponent(id: string): string {
  const encoded = encodeURIComponent(id.replace(/[\uD800-\uDFFF]/g, "\uFFFD"));
  return encoded === "." || encoded === ".." ? "_" : encoded;
}
export function youtubeWatchUrl(id: string): string {
  return `https://www.youtube.com/watch?v=${encodeYoutubeIdComponent(id)}`;
}
const formatter = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit",
});
export function formatUnix(sec: number): string {
  if (!Number.isFinite(sec)) return "-";
  const date = new Date(sec * 1000);
  return Number.isNaN(date.getTime()) ? "-" : formatter.format(date);
}
export function formatRelative(sec: number, now = Date.now() / 1000): string {
  if (!Number.isFinite(sec)) return "";
  const diff = now - sec;
  if (diff < 60) return "今";
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}時間前`;
  if (diff < 2592000) return `${Math.floor(diff / 86400)}日前`;
  if (diff < 31536000) return `${Math.floor(diff / 2592000)}か月前`;
  return `${Math.floor(diff / 31536000)}年前`;
}


import * as React from "react";

/** Identity of a committed review view, not an authorization decision.
 * The future authorized host must rotate authorizationEpoch on principal or
 * permission-scope change. Canonical field ordering avoids remount on a
 * harmless new hiddenFields object, while preserving exact event context.
 */
export function reviewMutationScopeKey(
  videoId: string, hiddenFields?: Record<string, string>, authorizationEpoch?: string,
): string {
  const fields = Object.entries(hiddenFields ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify([videoId, authorizationEpoch ?? null, fields]);
}

/** User-facing state when another mounted route owns this target's write lease. */
export const REVIEW_MUTATION_PENDING_MESSAGE =
  "別の画面で開始した同じ作品の更新処理が完了するまでお待ちください。";

type ReviewMutationLeaseEntry = {
  inFlight: boolean;
  listeners: Set<() => void>;
};

// The lease survives SPA route unmount/remount but is discarded with its
// browser Document. It stores only target identity and a boolean, never a
// FormData body, credential, or mutation receipt.
const reviewMutationLeaseStores = new WeakMap<Document, Map<string, ReviewMutationLeaseEntry>>();

function currentReviewMutationLeaseStore(): Map<string, ReviewMutationLeaseEntry> | null {
  if (typeof document === "undefined") return null;
  let store = reviewMutationLeaseStores.get(document);
  if (!store) {
    store = new Map();
    reviewMutationLeaseStores.set(document, store);
  }
  return store;
}

function getOrCreateReviewMutationLeaseEntry(
  store: Map<string, ReviewMutationLeaseEntry>,
  key: string,
): ReviewMutationLeaseEntry {
  let entry = store.get(key);
  if (!entry) {
    entry = { inFlight: false, listeners: new Set() };
    store.set(key, entry);
  }
  return entry;
}

function notifyReviewMutationLeaseEntry(entry: ReviewMutationLeaseEntry): void {
  for (const listener of [...entry.listeners]) {
    try { listener(); } catch { /* A subscriber cannot retain a completed write lease. */ }
  }
}

/** Side-effect serialization key: one active write per video/event, even across authority epochs. */
export function reviewMutationLeaseKey(
  videoId: string,
  hiddenFields?: Record<string, string>,
): string {
  const eventContext = ["event_id", "review_event_id"]
    .filter((key) => Object.prototype.hasOwnProperty.call(hiddenFields ?? {}, key))
    .map((key) => [key, hiddenFields![key]]);
  return JSON.stringify([videoId, eventContext]);
}

/** Subscribe to the current document's pending write for this video/event target. */
export function useReviewMutationInFlight(leaseKey: string): boolean {
  const subscribe = React.useCallback((listener: () => void) => {
    const store = currentReviewMutationLeaseStore();
    if (!store) return () => {};
    const entry = getOrCreateReviewMutationLeaseEntry(store, leaseKey);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      if (!entry.inFlight && entry.listeners.size === 0 && store.get(leaseKey) === entry) {
        store.delete(leaseKey);
      }
    };
  }, [leaseKey]);
  const getSnapshot = React.useCallback(() => {
    const store = currentReviewMutationLeaseStore();
    return store?.get(leaseKey)?.inFlight ?? false;
  }, [leaseKey]);
  return React.useSyncExternalStore(subscribe, getSnapshot, () => false);
}

/** Acquire an explicit user-action lease; null means another write owns the target or there is no browser Document. */
export function acquireReviewMutationLease(leaseKey: string): (() => void) | null {
  const store = currentReviewMutationLeaseStore();
  if (!store) return null;
  const entry = getOrCreateReviewMutationLeaseEntry(store, leaseKey);
  if (entry.inFlight) return null;
  entry.inFlight = true;
  notifyReviewMutationLeaseEntry(entry);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (store.get(leaseKey) !== entry || !entry.inFlight) return;
    entry.inFlight = false;
    notifyReviewMutationLeaseEntry(entry);
    if (entry.listeners.size === 0 && store.get(leaseKey) === entry) {
      store.delete(leaseKey);
    }
  };
}
