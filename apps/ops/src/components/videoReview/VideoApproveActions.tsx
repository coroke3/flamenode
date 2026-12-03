import * as React from "react";
import {
  acquireReviewMutationLease, COMMUNICATION_ERROR_MESSAGE, PUBLIC_REFLECTION_DELAY_MESSAGE,
  REVIEW_MUTATION_PENDING_MESSAGE, reviewMutationLeaseKey, reviewMutationScopeKey,
  useReviewMutationInFlight, type ReviewAction,
} from "./shared.js";

export interface VideoApproveActionsProps {
  videoId: string;
  currentStatus: string;
  sourceType?: string | null;
  youtubeVideoId?: string | null;
  approveAction: ReviewAction;
  approveAndNextAction: ReviewAction;
  hiddenFields?: Record<string, string>;
  /** Opaque view epoch from the authorized host, rotated on authority changes. */
  authorizationEpoch?: string;
  onRefresh: () => void;
  onNavigate: (href: string) => void;
}

export function VideoApproveActions(props: VideoApproveActionsProps): React.ReactElement | null {
  if (props.currentStatus !== "pending") return null;
  return <ScopedVideoApproveActions
    key={reviewMutationScopeKey(props.videoId, props.hiddenFields, props.authorizationEpoch)} {...props} />;
}

function ScopedVideoApproveActions({
  videoId, approveAction, approveAndNextAction, hiddenFields, onRefresh, onNavigate,
}: VideoApproveActionsProps): React.ReactElement {
  const [pendingMode, setPendingMode] = React.useState<"approve" | "next" | null>(null);
  const inFlight = React.useRef(false);
  const mutationLeaseKey = reviewMutationLeaseKey(videoId, hiddenFields);
  const sharedInFlight = useReviewMutationInFlight(mutationLeaseKey);
  const refreshAfterExternalLease = React.useRef(sharedInFlight && !inFlight.current);
  React.useEffect(() => {
    if (sharedInFlight && !inFlight.current) refreshAfterExternalLease.current = true;
    else if (!sharedInFlight && refreshAfterExternalLease.current) {
      refreshAfterExternalLease.current = false;
      onRefresh();
    }
  }, [sharedInFlight, onRefresh]);
  const [error, setError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState(false);
  const [pendingPublicReflection, setPendingPublicReflection] = React.useState(false);
  const scopeRef = React.useRef<object | null>(null);
  React.useLayoutEffect(() => {
    scopeRef.current = {};
    // Adapter replacement retires the receipt, not the same-view write lock.
    if (!inFlight.current) setPendingMode(null);
    setError(null);
    setSuccess(false);
    setPendingPublicReflection(false);
    return () => { scopeRef.current = null; };
  }, [approveAction, approveAndNextAction]);
  const run = (mode: "approve" | "next") => {
    const scope = scopeRef.current;
    if (!scope || inFlight.current) return;
    inFlight.current = true;
    const releaseLease = acquireReviewMutationLease(mutationLeaseKey);
    if (!releaseLease) { inFlight.current = false; return; }
    setPendingMode(mode);
    setError(null);
    setSuccess(false);
    setPendingPublicReflection(false);
    const fd = new FormData();
    for (const [key, value] of Object.entries(hiddenFields ?? {})) fd.set(key, value);
    fd.set("video_id", videoId);
    const action = mode === "next" ? approveAndNextAction : approveAction;
    void (async () => {
      try {
        const result = await action(fd);
        if (scopeRef.current !== scope) return;
        if (!result.ok) {
          setError(result.message ?? "承認に失敗しました。");
          if (result.retryable) onRefresh();
          return;
        }
        setSuccess(true);
        setPendingPublicReflection(result.pendingPublicReflection === true);
        if (result.nextHref) onNavigate(result.nextHref);
        else onRefresh();
      } catch {
        if (scopeRef.current !== scope) return;
        setError(COMMUNICATION_ERROR_MESSAGE);
        onRefresh();
      } finally {
        // Only this mounted instance can own this lock. Adapter rotation must
        // not start another write before the original request settles.
        inFlight.current = false;
        releaseLease();
        if (scopeRef.current !== null) {
          setPendingMode(null);
        }
      }
    })();
  };
  const busy = pendingMode !== null || sharedInFlight;
  const waitingForOtherView = sharedInFlight && !inFlight.current;
  return (
    <div className="video-review-action-stack">
      <div className="video-review-actions">
        <button type="button" className="fn-btn fn-btn-primary fn-btn-sm"
          disabled={busy} aria-busy={busy} onClick={() => run("approve")}>承認</button>
        <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm"
          disabled={busy} aria-busy={busy} onClick={() => run("next")}>承認して次へ</button>
      </div>
      {waitingForOtherView ? <p role="status" className="fn-muted">{REVIEW_MUTATION_PENDING_MESSAGE}</p> : null}
      {error ? <p role="alert" className="video-review-error">{error}</p> : null}
      {success ? <div role="status" className="video-review-success">承認しました。
        {pendingPublicReflection ? <p className="fn-muted">{PUBLIC_REFLECTION_DELAY_MESSAGE}</p> : null}
      </div> : null}
    </div>
  );
}
