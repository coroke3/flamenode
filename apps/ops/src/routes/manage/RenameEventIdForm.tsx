// MIG-0721 U02d: CURRENT SA-021 rename confirmation form with injected ports.
// No default write client or route registration; the protected host remains unmounted.
import * as React from "react";
import type { EventFormProps } from "../../components/event/EventForm.js";
import { Icon } from "../../components/shared/Icon.js";

// Match both the HTML pattern (Unicode sets mode) and the submit-time check.
function validNewEventId(value: string, eventId: string): boolean {
  return value === value.trim() && /^[A-Za-z0-9_-]{1,64}$/.test(value) && value !== eventId;
}

export function RenameEventIdForm({
  eventId,
  renameEvent,
  onReplace,
  onRefresh,
  mutationBlocked = false,
}: {
  eventId: string;
  renameEvent: EventFormProps["updateEvent"];
  onReplace: (href: string) => void;
  onRefresh: () => void;
  mutationBlocked?: boolean;
}): React.ReactElement {
  const [newId, setNewId] = React.useState("");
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
  }, [eventId, renameEvent]);

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (mutationBlocked || busy || submitInFlightRef.current || readbackRequiredRef.current) return;
    const lifetime = activeLifetimeRef.current;
    if (!lifetime) return;
    const formData = new FormData(event.currentTarget);
    if (formData.get("old_event_id") !== eventId || formData.get("confirm") !== eventId) {
      setError("イベント ID と完全一致する文字列を入力してください。");
      return;
    }
    const nextId = formData.get("new_event_id");
    if (typeof nextId !== "string" || !validNewEventId(nextId, eventId)) {
      setError("現在とは異なる有効なイベントIDを入力してください。");
      return;
    }
    setError(null);
    submitInFlightRef.current = true;
    startTransition(async () => {
      let committed = false;
      try {
        const result = await renameEvent(formData);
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
          setError(result.message ?? "イベントIDの変更に失敗しました。");
          return;
        }
        // CURRENT SA-021 returns exactly the committed new ID. Bind success
        // to the submitted snapshot, not an edited input or another event.
        if (result.eventId !== nextId) {
          throw new Error("event rename receipt identity mismatch");
        }
        committed = true;
        readbackRequiredRef.current = true;
        setReadbackRequired(true);
        onReplace("/manage/events/" + encodeURIComponent(nextId) + "/edit");
        if (activeLifetimeRef.current === lifetime) onRefresh();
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

  const canSubmit = !mutationBlocked && !busy && !readbackRequired && validNewEventId(newId, eventId) && confirm === eventId;

  return (
    <form onSubmit={submit} style={{ display: "grid", gap: 12, marginTop: 16 }}>
      <input type="hidden" name="old_event_id" value={eventId} />

      <div>
        <label className="fn-label" htmlFor="admin-new-event-id">
          新しいイベントID
        </label>
        <input
          id="admin-new-event-id"
          name="new_event_id"
          className="fn-input"
          value={newId}
          onChange={(event) => setNewId(event.target.value)}
          pattern={"[A-Za-z0-9_\\-]{1,64}"}
          maxLength={64}
          autoComplete="off"
          placeholder="例: pvsf-2026"
          required
        />
        <p className="fn-muted fn-text-sm" style={{ marginTop: 6 }}>
          URL・枠・運営・作品・YouTube同期などのイベント参照をまとめて新IDへ移行します。
        </p>
      </div>

      <div>
        <label className="fn-label" htmlFor="admin-event-id-confirm">
          確認のため現在のID「{eventId}」を入力
        </label>
        <input
          id="admin-event-id-confirm"
          name="confirm"
          className="fn-input"
          value={confirm}
          onChange={(event) => setConfirm(event.target.value)}
          autoComplete="off"
          required
        />
      </div>

      {error ? (
        <p role="alert" className="fn-alert fn-alert--danger">
          <Icon name="warning" size={12} /> {error}
        </p>
      ) : null}

      <div>
        <button
          type="submit"
          className="fn-btn fn-btn-danger"
          disabled={!canSubmit}
        >
          {busy ? "変更中…" : readbackRequired ? "再取得が必要です" : "イベントIDを変更"}
        </button>
      </div>
    </form>
  );
}
