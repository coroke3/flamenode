// MIG-0721 U02d: CURRENT SA-024 delete confirmation form with injected ports.
// No default write client or route registration; the protected host remains unmounted.
import * as React from "react";
import type { EventFormProps } from "../../components/event/EventForm.js";
import { Icon } from "../../components/shared/Icon.js";

export type EventDeleteImpact = {
  slotsTotal: number;
  reservedSlots: number;
  submittedSlots: number;
  linkedVideos: number;
  staffCount: number;
  apiEndpointCount: number;
} | null;

export function DeleteEventForm({
  eventId,
  redirectHref = "/admin/events",
  impact,
  deleteEvent,
  onNavigate,
  mutationBlocked = false,
}: {
  eventId: string;
  redirectHref?: string;
  impact?: EventDeleteImpact;
  deleteEvent: EventFormProps["updateEvent"];
  onNavigate: (href: string) => void;
  mutationBlocked?: boolean;
}): React.ReactElement {
  const [confirm, setConfirm] = React.useState("");
  const [busy, startTransition] = React.useTransition();
  const [error, setError] = React.useState<string | null>(null);

  // EventEdit retires this subtree on authority/resource/refresh changes.
  // A committed lifetime token also survives StrictMode cleanup/setup correctly.
  const activeLifetimeRef = React.useRef<object | null>(null);
  const submitInFlightRef = React.useRef(false);
  // A destructive operation may commit even when its receipt or navigation
  // fails. Never resend from the same mounted, previously admitted form.
  // EventEdit remounts this subtree only with a new authorized read scope.
  const readbackRequiredRef = React.useRef(false);
  const [readbackRequired, setReadbackRequired] = React.useState(false);
  React.useLayoutEffect(() => {
    const lifetime = {};
    activeLifetimeRef.current = lifetime;
    return () => {
      if (activeLifetimeRef.current === lifetime) activeLifetimeRef.current = null;
    };
  }, [eventId, deleteEvent, redirectHref]);

  const onSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (mutationBlocked || busy || submitInFlightRef.current || readbackRequiredRef.current) return;
    const lifetime = activeLifetimeRef.current;
    if (!lifetime) return;
    if (confirm !== eventId) {
      setError("イベント ID と完全一致する文字列を入力してください。");
      return;
    }
    setError(null);
    const formData = new FormData();
    formData.set("event_id", eventId);
    formData.set("confirm", confirm);
    submitInFlightRef.current = true;
    startTransition(async () => {
      let committed = false;
      try {
        const result = await deleteEvent(formData);
        if (activeLifetimeRef.current !== lifetime) return;
        // The provisional port is not runtime validation. Do not treat a
        // truthy flag or a malformed receipt as proof of a committed write.
        if (!result || typeof result !== "object" || Array.isArray(result) ||
            typeof result.ok !== "boolean" ||
            (result.message !== undefined && typeof result.message !== "string") ||
            (result.pendingPublicReflection !== undefined &&
              typeof result.pendingPublicReflection !== "boolean")) {
          throw new Error("invalid event mutation receipt");
        }
        if (!result.ok) {
          // Like the save receipt and the parent mutation gate, a denial
          // cannot carry committed identity or pending public reflection.
          // Treat that contradiction as unknown, never as retryable failure.
          if (result.eventId !== undefined || result.pendingPublicReflection === true) {
            throw new Error("contradictory event mutation denial");
          }
          setError(result.message ?? "非公開化に失敗しました。");
          return;
        }
        // CURRENT and staged SA-024 normally omit eventId. A present ID
        // must identify the submitted event, never an unrelated archive.
        if (result.eventId !== undefined && result.eventId !== eventId) {
          throw new Error("event archive receipt identity mismatch");
        }
        committed = true;
        readbackRequiredRef.current = true;
        setReadbackRequired(true);
        onNavigate(redirectHref);
      } catch {
        // A failed transport does not prove rollback; a failed navigation
        // after a confirmed receipt does not undo the committed operation.
        if (activeLifetimeRef.current === lifetime) {
          readbackRequiredRef.current = true;
          setReadbackRequired(true);
          setError(committed
            ? "処理は完了しましたが、画面を更新できませんでした。再送信せず、画面を再取得してください。"
            : "処理結果を確認できませんでした。再送信せず、画面を再取得して状態を確認してください。");
        }
      } finally {
        submitInFlightRef.current = false;
      }
    });
  };

  return (
    <form
      onSubmit={onSubmit}
      style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 8 }}
    >
      {impact ? (
        <div
          style={{
            padding: "10px 12px",
            border: "1px solid var(--border-subtle)",
            borderRadius: "var(--radius-sm)",
            fontSize: 12,
            lineHeight: 1.6,
            background: "var(--bg-surface)",
          }}
        >
          <strong style={{ fontSize: 13 }}>影響範囲:</strong>
          <ul style={{ margin: "4px 0 0", paddingLeft: 16 }}>
            <li>枠: {impact.slotsTotal}件 (予約済み: {impact.reservedSlots}, 提出済み: {impact.submittedSlots})</li>
            <li>紐づく作品: {impact.linkedVideos}件</li>
            <li>スタッフ: {impact.staffCount}人</li>
            {impact.apiEndpointCount > 0 ? (
              <li>公開API設定: {impact.apiEndpointCount}件</li>
            ) : null}
          </ul>
        </div>
      ) : null}
      <label className="fn-label">
        確認のためイベント ID <code>{eventId}</code> を入力
      </label>
      <input
        type="text"
        className="fn-input"
        value={confirm}
        onChange={(event) => setConfirm(event.target.value)}
        placeholder={eventId}
      />
      {error ? (
        <p role="alert" style={{ color: "var(--accent-danger)", fontSize: 12 }}>
          <Icon name="warning" size={12} /> {error}
        </p>
      ) : null}
      <button
        type="submit"
        className="fn-btn fn-btn-danger fn-btn-sm"
        disabled={mutationBlocked || busy || readbackRequired || confirm !== eventId}
      >
        <Icon name="trash" size={12} />
        {busy ? "非公開化中…" : readbackRequired ? "再取得が必要です" : "イベントを非公開にする"}
      </button>
    </form>
  );
}
