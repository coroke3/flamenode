/** MIG-0724 U03: guarded-by-parent Manage video detail and presentation.
 * Mutations are explicitly injected by U04 after MIG-0603 contract verification.
 */
import * as React from "react";
import { useNavigate } from "react-router-dom";
import type { ManageVideoDetailResponse } from "@flamenode/contracts";
import type { OpsResult } from "../../api/read.js";
import { validManageVideoDetailReceipt, type ManageVideoDetailApi } from "../../api/manageVideoDetail.js";
import type { ReviewAction } from "../../components/videoReview/shared.js";
import { videoReviewPublicHref } from "../../components/videoReview/shared.js";
import { VideoReviewDetailPanel } from "../../components/videoReview/VideoReviewDetailPanel.js";
import { VideoApproveActions } from "../../components/videoReview/VideoApproveActions.js";
import { ManageVideoStatusForm } from "../../components/videoReview/VideoStatusForm.js";
import { ManageEventPageShell, manageEventAccentStyle } from "../../components/manage/ManageEventPageShell.js";
import { Icon } from "../../components/shared/Icon.js";
import { encodeManageVideoSegment } from "../../api/manageVideos.js";
import { OpsLink } from "../../components/shared/OpsLink.js";
import { NotFoundView } from "../NotFoundView.js";
import { useApiResult } from "../useApiResult.js";

type Actions = {
  /** Opaque trusted-host generation; not a client-side authorization grant. */
  authorizationEpoch?: string;
  approveAction?: ReviewAction;
  approveAndNextAction?: ReviewAction;
  statusAction?: ReviewAction;
};
type DetailProps = Actions & { eventId: string; videoId: string; api: ManageVideoDetailApi };

function AccessRedirect({ target }: { target: string }): React.ReactElement {
  React.useEffect(() => { window.location.assign(target); }, [target]);
  return <p role="status">移動しています...</p>;
}

/** Only local links to the same event's video queue can be honored after an approval. */
export function safeReviewNextHref(eventId: string, href: string): string | null {
  // CURRENT resolveApproveAndNextHref returns the queue when no more pending videos exist.
  const queueHref = `/manage/events/${encodeURIComponent(eventId)}/videos?status=review`;
  if (href === queueHref) return queueHref;
  const prefix = `/manage/events/${encodeURIComponent(eventId)}/videos/`;
  if (!href.startsWith(prefix) || href.includes("\\") || href.includes("//")) return null;
  try {
    const url = new URL(href, "https://flamenode.invalid");
    if (url.origin !== "https://flamenode.invalid" || !url.pathname.startsWith(prefix)) return null;
    const segment = url.pathname.slice(prefix.length);
    const decoded = decodeURIComponent(segment);
    if (!segment || segment.includes("/") || !decoded || decoded.includes("/") ||
        decoded.includes(String.fromCharCode(92)) || decoded === "." || decoded === "..") return null;
    return url.pathname + url.search + url.hash;
  } catch { return null; }
}

export function EventVideoDetailContent({
  eventId, videoId, result, refresh, retry = refresh, navigate, approveAction, approveAndNextAction, statusAction, authorizationEpoch,
}: Actions & {
  eventId: string;
  videoId: string;
  result: OpsResult<ManageVideoDetailResponse>;
  refresh: () => void;
  retry?: () => void;
  navigate: (href: string) => void;
}): React.ReactElement {
  if (result.status === "anonymous") return <AccessRedirect target="/entry" />;
  if (result.status === "forbidden") return <AccessRedirect target="/dashboard" />;
  if (result.status === "notFound") return <NotFoundView />;
  if (result.status !== "ok" || !validManageVideoDetailReceipt(result.data, eventId, videoId)) return (
    <section role="alert" className="fn-public-container fn-page">
      <p>作品審査の詳細を取得できません。状態を確認して再読み込みしてください。</p>
      <button type="button" className="fn-btn fn-btn-ghost" onClick={retry}>再取得</button>
    </section>
  );

  const { event, video, canReview, isAdmin, truncated } = result.data;
  const encodedEvent = encodeManageVideoSegment(eventId);
  const encodedVideo = encodeManageVideoSegment(videoId);
  if (encodedEvent === null || encodedVideo === null) return (
    <section role="alert" className="fn-public-container fn-page">
      イベントIDまたは作品IDが不正です。
    </section>
  );
  const quickStatusReady = Boolean(approveAction && approveAndNextAction);
  const navigateSafe = (href: string) => {
    const destination = safeReviewNextHref(eventId, href);
    if (destination) navigate(destination);
    else refresh();
  };

  const statusForm = !canReview ? (
    <p className="fn-muted fn-text-sm">
      公開状態の変更権限がありません。内容確認のみ可能です。
    </p>
  ) : (
    <div className="video-review-action-stack">
      {quickStatusReady && approveAction && approveAndNextAction ? (
        <VideoApproveActions
          videoId={video.id} currentStatus={video.visibility_status}
          sourceType={video.source_type} youtubeVideoId={video.youtube_video_id}
          approveAction={approveAction} approveAndNextAction={approveAndNextAction}
          hiddenFields={{ event_id: eventId }} authorizationEpoch={authorizationEpoch}
          onRefresh={refresh} onNavigate={navigateSafe}
        />
      ) : null}
      {statusAction ? (
        <ManageVideoStatusForm
          eventId={eventId} videoId={video.id} currentStatus={video.visibility_status}
          sourceType={video.source_type} youtubeVideoId={video.youtube_video_id}
          action={statusAction} authorizationEpoch={authorizationEpoch} onRefresh={refresh} onNavigate={navigateSafe}
        />
      ) : null}
      {!quickStatusReady || !statusAction ? (
        <p className="fn-muted fn-text-sm" role="status">
          作品状態の操作は、API移行の検証完了後に有効になります。
        </p>
      ) : null}
    </div>
  );

  return <div className="fn-public-container fn-page" data-fn-video-detail>
    <ManageEventPageShell eventId={eventId} title={event.title}
      description={`作品審査 — ${video.title}`}
      backHref={`/manage/events/${encodedEvent}/videos?status=pending`}
      backLabel="審査キューへ"
      isAdmin={isAdmin} pendingCount={result.data.pendingCount}
      accentStyle={manageEventAccentStyle(event.accent_color)}>
    {truncated ? <p role="alert" className="fn-muted fn-text-sm">
      回答・メンバー・チャプター・使用ソフトの一部はAPIの上限により省略されています。
      全件確認が必要な場合は旧管理画面で確認してください。
    </p> : null}
    <VideoReviewDetailPanel
      video={video} statusForm={statusForm}
      footerLinks={<>
        <OpsLink href={`/dashboard/edit/${encodedVideo}?privileged=event`}
          className="fn-btn fn-btn-primary fn-btn-sm"><Icon name="edit" size={11} aria-hidden /> 作品内容を確認</OpsLink>
        <OpsLink href={videoReviewPublicHref(video)}
          className="fn-btn fn-btn-ghost fn-btn-sm">公開ページ</OpsLink>
        {/* MIG-0729 (/admin/videos/:id) is not registered in OpsRoutes yet; use a document link to CURRENT. */}
        {isAdmin ? <a href={`/admin/videos/${encodedVideo}`}
          className="fn-btn fn-btn-ghost fn-btn-sm">管理者用詳細</a> : null}
      </>}
    />
    </ManageEventPageShell>
  </div>;
}

export function EventVideoDetail({
  eventId, videoId, api, approveAction, approveAndNextAction, statusAction, authorizationEpoch,
}: DetailProps): React.ReactElement {
  const navigate = useNavigate();
  const [refreshKey, setRefreshKey] = React.useState(0);
  const loader = React.useCallback(
    (signal: AbortSignal) => api.getDetail(eventId, videoId, signal),
    [api, eventId, videoId],
  );
  // A trusted host may rotate its authority independently of fetch/API identity.
  // Retire private receipts on every API or authority replacement (including
  // A-B-A). Do not put the opaque epoch in the URL, headers or storage.
  const [readScope, setReadScope] = React.useState(() => ({ api, authorizationEpoch, generation: 0 }));
  let generation = readScope.generation;
  if (readScope.api !== api || readScope.authorizationEpoch !== authorizationEpoch) {
    generation += 1;
    setReadScope({ api, authorizationEpoch, generation });
  }
  const [retryKey, setRetryKey] = React.useState(0);
  const dataKey = JSON.stringify([generation, eventId, videoId, retryKey]);
  const result = useApiResult(loader, dataKey, refreshKey);
  if (result.status === "loading") return (
    <p role="status" aria-busy="true" className="fn-public-container fn-page">読み込み中...</p>
  );
  return <EventVideoDetailContent
    eventId={eventId} videoId={videoId} result={result}
    approveAction={approveAction} approveAndNextAction={approveAndNextAction}
    statusAction={statusAction} authorizationEpoch={authorizationEpoch}
    refresh={() => setRefreshKey(n => n + 1)} retry={() => setRetryKey(n => n + 1)} navigate={navigate} />;
}
