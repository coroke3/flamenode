import * as React from "react";
import { Link } from "react-router-dom";
import type { ManageSlotRow } from "@flamenode/contracts";
import { partLabels } from "./slotParts.js";
import { ConfirmDialog } from "../../components/shared/ConfirmDialog.js";
import { isSlotWriteId } from "../../api/slotWriteIntent.js";

const STATUS_LABELS = Object.freeze({
  available: "空き",
  reserved: "確保済",
  submitted: "提出済",
});
const TOKYO_TIME = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function slotStatusLabel(value: string): string {
  return Object.prototype.hasOwnProperty.call(STATUS_LABELS, value)
    ? STATUS_LABELS[value as keyof typeof STATUS_LABELS] : "不明";
}
export function slotTimeLabel(row: ManageSlotRow): string {
  const fallback = row.slot_label ?? "—";
  // CURRENT tests start_time by truthiness; zero is an untimed label, not Unix epoch.
  if (!row.start_time) return fallback;
  // Truthy non-finite values and finite seconds outside Date's TimeClip
  // range both produce an invalid date in CURRENT. Guard before calling
  // Intl.DateTimeFormat, taking down the entire management screen.
  const date = new Date(row.start_time * 1000);
  return Number.isFinite(date.getTime()) ? TOKYO_TIME.format(date) : "- -";
}

/** Match the video-detail client's exact path admission before rendering a link.
 * A dot-only segment is not escaped by encodeURIComponent and can navigate to
 * a different route. An injected/obsolete row must not link through another
 * event's authorized view. Preserve all other encodable video IDs verbatim.
 * The destination API still owns authorization and event membership.
 */
export function slotVideoHref(eventId: string, slot: Pick<ManageSlotRow, "event_id" | "video_id">): string | null {
  const videoId = slot.video_id;
  if (slot.event_id !== eventId || !eventId || !videoId ||
      eventId === "." || eventId === ".." || videoId === "." || videoId === "..") return null;
  try {
    return `/manage/events/${encodeURIComponent(eventId)}/videos/${encodeURIComponent(videoId)}`;
  } catch {
    return null;
  }
}

/**
 * U02b contracts, deliberately independent of any unimplemented Hono route.
 * Required server-side permission, CAS, group integrity and audit belong to
 * MIG-0656. This client-side planner only prevents invalid UI operations.
 */
export type SlotListOperation =
  | { kind: "delete" | "release" | "force-release-submitted" | "release-submitted-video"; slotId: string }
  | { kind: "batch-delete" | "batch-release"; slotIds: string[] }
  | { kind: "batch-label"; slotIds: string[]; label: string };

export type SlotListActionResult = {
  ok: boolean;
  message?: string;
  pendingPublicReflection?: boolean;
};

const MAX_ATOMIC_SELECTION = 3;

export function validateSlotListOperation(
  slots: readonly ManageSlotRow[],
  eventId: string,
  operation: SlotListOperation,
  canManageSubmittedSlots = false,
): boolean {
  // Only exact, addressable rows from the currently visible authorized event
  // may be acted on. Display-only legacy IDs must never alias another row.
  if (!isSlotWriteId(eventId)) return false;
  const byId = new Map<string, ManageSlotRow>(
    slots.filter(row => row.event_id === eventId && isSlotWriteId(row.id)).map(row => [row.id, row]),
  );
  if ("slotId" in operation) {
    const slot = byId.get(operation.slotId);
    if (!slot) return false;
    if (operation.kind === "delete") return slot.status === "available";
    if (operation.kind === "release") return slot.status === "reserved";
    if (operation.kind === "force-release-submitted" ||
        operation.kind === "release-submitted-video") {
      return canManageSubmittedSlots === true && slot.status === "submitted";
    }
    return false;
  }
  if (operation.slotIds.length < 1 || operation.slotIds.length > MAX_ATOMIC_SELECTION ||
      new Set(operation.slotIds).size !== operation.slotIds.length) return false;
  const selected = operation.slotIds.map(id => byId.get(id));
  if (selected.some(row => !row)) return false;
  if (operation.kind === "batch-delete") return selected.every(row => row?.status === "available");
  if (operation.kind === "batch-release") return selected.every(row => row?.status === "reserved");
  // Explicitly narrow the operation variant: unknown future action kinds
  // must not be mistaken for a label update or crash at runtime.
  if (operation.kind !== "batch-label") return false;
  return operation.label.trim().length >= 1 && operation.label.trim().length <= 200;
}

/**
 * CURRENT read-only table remains the default until MIG-0656 supplies
 * authorized writes. Supplying onAction explicitly enables U02b controls.
 */
export function SlotList({ eventId, slots, partGapMinutes, parts, onAction,
  onChanged, onClearFailure, canManageSubmittedSlots = false, writeBlocked = false, canStartWrite }: {
  eventId: string; slots: readonly ManageSlotRow[];
  partGapMinutes: number | null; parts: readonly string[];
  onAction?: (operation: SlotListOperation) => Promise<SlotListActionResult>;
  onChanged?: (failure?: string) => void;
  onClearFailure?: () => void;
  writeBlocked?: boolean;
  canStartWrite?: () => boolean;
  canManageSubmittedSlots?: boolean;
}): React.ReactElement {
  const labels = React.useMemo(() => partLabels(slots, partGapMinutes, parts), [
    slots, partGapMinutes, parts,
  ]);
  const [selected, setSelected] = React.useState<Set<string>>(() => new Set());
  const [label, setLabel] = React.useState("");
  const context = React.useMemo(() => ({ eventId, slots, onAction, onChanged, canManageSubmittedSlots }),
    [eventId, slots, onAction, onChanged, canManageSubmittedSlots]);
  const contextRef = React.useRef<typeof context | null>(null);
  const [pending, setPending] = React.useState<{ operation: SlotListOperation;
    eventId: string; slots: readonly ManageSlotRow[];
    onAction: typeof onAction; context: typeof context } | null>(null);
  const busyRef = React.useRef<typeof context | null>(null);
  const [busyContext, setBusyContext] = React.useState<typeof context | null>(null);
  const busy = busyContext === context || writeBlocked;
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  // A filter/event refresh invalidates both the previous row selection and
  // any pending destructive confirmation. Old row IDs must not resurface
  // when the user returns to a previously selected status filter.
  React.useLayoutEffect(() => {
    contextRef.current = context;
    setSelected(new Set());
    setPending(null);
    setLabel("");
    setError(null);
    setNotice(null);
    return () => {
      if (contextRef.current === context) contextRef.current = null;
    };
  }, [context]);
  const selectableRows = slots.filter(row => isSlotWriteId(eventId) &&
    row.event_id === eventId && isSlotWriteId(row.id));
  const visibleIds = selectableRows.map(row => row.id);
  const visibleSelected = visibleIds.filter(id => selected.has(id));
  const selectedAvailable = selectableRows.filter(row => selected.has(row.id) &&
    row.status === "available").map(row => row.id);
  const selectedReserved = selectableRows.filter(row => selected.has(row.id) &&
    row.status === "reserved").map(row => row.id);
  const limited = visibleSelected.length > MAX_ATOMIC_SELECTION;
  const displayLabel = label.trim();
  const confirm = (op: SlotListOperation) => {
    if (contextRef.current !== context || busyRef.current === context ||
        writeBlocked || canStartWrite?.() === false) return;
    if (!validateSlotListOperation(slots, eventId, op, canManageSubmittedSlots)) {
      setError("選択した枠の状態または件数を確認してください。");
      return;
    }
    setError(null);
    setNotice(null);
    setPending({ operation: op, eventId, slots, onAction, context });
  };
  const runConfirmed = async () => {
    if (contextRef.current !== context || busyRef.current === context || !pending || !onAction ||
        writeBlocked || canStartWrite?.() === false) return;
    // A new event, filter snapshot or handler must never inherit a pending
    // confirmation, even if row IDs and statuses happen to match.
    if (pending.context !== contextRef.current ||
        pending.eventId !== eventId || pending.slots !== slots ||
        pending.onAction !== onAction ||
        !validateSlotListOperation(slots, eventId, pending.operation, canManageSubmittedSlots)) {
      setPending(null);
      setError("枠の状態が変わりました。再読み込みしてください。");
      return;
    }
    const operation = pending.operation;
    const started = context;
    const stillCurrent = () => contextRef.current === started;
    busyRef.current = started;
    setBusyContext(started);
    setPending(null);
    setError(null);
    setNotice(null);
    onClearFailure?.();
    try {
      const result = await onAction(operation);
      if (!stillCurrent()) return;
      // CURRENT refreshes after a resolved action regardless of domain success.
      // A rejected transport promise follows the separate catch path.
      if (!result.ok) {
        const failure = result.message ?? "枠の操作に失敗しました。";
        setError(failure);
        onChanged?.(failure);
      } else {
        setSelected(new Set());
        setNotice((result.message ?? "枠を更新しました。") +
          (result.pendingPublicReflection ? " 公開画面への反映は処理中です。" : ""));
        onChanged?.();
      }
    } catch {
      if (stillCurrent()) setError("枠操作中に通信エラーが発生しました。");
    } finally {
      // No old generation can release the lock for a newly dispatched write.
      if (busyRef.current === started) {
        busyRef.current = null;
        if (contextRef.current !== null) {
          setBusyContext(previous => previous === started ? null : previous);
        }
      }
    }
  };
  const pendingOperation = pending?.operation;
  const releaseIncludesGroup = pendingOperation?.kind === "release-submitted-video" &&
    slots.some(slot => slot.event_id === eventId && slot.id === pendingOperation.slotId &&
      Boolean(slot.reservation_group_id));
  if (slots.length === 0) return <p className="fn-muted fn-text-sm">枠はまだありません。</p>;
  return <div className="manage-slot-list">
    {error && <p role="alert" className="fn-alert fn-alert--danger">{error}</p>}
    {notice && <p role="status" className="fn-console-note">{notice}</p>}
    {!onAction && <p className="fn-console-note" role="status">
      枠の状態と取得者を表示しています。編集・削除機能は移行中です。
    </p>}
    {onAction && visibleSelected.length > 0 && <div className="manage-slot-action-bar"
      role="group" aria-label="選択した枠の一括操作">
      <span>{visibleSelected.length}件選択中</span>
      {limited && <p role="status">一括操作は最大3件ずつ選択してください。</p>}
      {selectedAvailable.length > 0 && <button type="button"
        className="fn-btn fn-btn-ghost fn-btn-sm"
        disabled={busy || limited || selectedAvailable.length > MAX_ATOMIC_SELECTION}
        onClick={() => confirm({ kind: "batch-delete", slotIds: selectedAvailable })}>
        空き枠を削除 ({selectedAvailable.length})
      </button>}
      {selectedReserved.length > 0 && <button type="button"
        className="fn-btn fn-btn-ghost fn-btn-sm"
        disabled={busy || limited || selectedReserved.length > MAX_ATOMIC_SELECTION}
        onClick={() => confirm({ kind: "batch-release", slotIds: selectedReserved })}>
        予約枠を解放 ({selectedReserved.length})
      </button>}
      <label>一括ラベル
        <input className="fn-input manage-slot-batch-label" value={label}
          onChange={event => setLabel(event.target.value)}
          maxLength={200} disabled={busy} />
      </label>
      <button type="button" className="fn-btn fn-btn-primary fn-btn-sm"
        disabled={busy || limited || displayLabel.length === 0 || displayLabel.length > 200}
        onClick={() => confirm({ kind: "batch-label", slotIds: visibleSelected, label: displayLabel })}>
        ラベル変更
      </button>
    </div>}
    <div className="fn-table-scroll" role="region" aria-label="枠一覧（横スクロール可能）" tabIndex={0}
      style={{ maxWidth: "100%", overflowX: "auto" }}>
      <table className="fn-table manage-slot-table">
        <thead><tr>
          {onAction && <th scope="col"><input type="checkbox" aria-label="すべて選択"
            disabled={busy || visibleIds.length === 0} checked={visibleIds.length > 0 && visibleIds.every(id => selected.has(id))}
            onChange={event => {
              if (busy || visibleIds.length === 0) return;
              setPending(null);
              setSelected(event.target.checked ? new Set(visibleIds) : new Set());
            }} /></th>}
          <th scope="col">日時 / 部</th><th scope="col">取得者</th>
          <th scope="col">状態</th><th scope="col">作品</th>
          {onAction && <th scope="col">操作</th>}
        </tr></thead>
        <tbody>{slots.map(slot => {
          const videoHref = slotVideoHref(eventId, slot);
          const selectable = isSlotWriteId(eventId) && slot.event_id === eventId && isSlotWriteId(slot.id);
          return <tr key={slot.id}>
            {onAction && <td><input type="checkbox" disabled={busy || !selectable}
              aria-label={`枠 ${slot.slot_label ?? slot.id} を選択`}
              checked={selectable && selected.has(slot.id)}
              onChange={event => {
                if (busy || !selectable) return;
                setPending(null);
                setSelected(previous => {
                  const next = new Set(previous);
                  if (event.target.checked) next.add(slot.id);
                  else next.delete(slot.id);
                  return next;
                });
              }} /></td>}
            <td className="manage-slot-datetime">
              <span className="manage-slot-datetime-main">{slotTimeLabel(slot)}</span>
              <span className="manage-slot-datetime-part">{labels.get(slot.id) ?? "—"}</span>
            </td>
            <td className="manage-slot-holder">
              {slot.display_name || slot.reserved_x_id_snapshot || slot.x_user_id ||
              slot.discord_display_name ? (
                <div className="manage-slot-holder-grid">
                  <div><span className="fn-muted">名義: </span>{slot.display_name ?? "記録なし"}</div>
                  <div><span className="fn-muted">X ID: </span>
                    {slot.reserved_x_id_snapshot ? `@${slot.reserved_x_id_snapshot}`
                      : slot.x_user_id ? `@${slot.x_user_id}` : "記録なし"}</div>
                  <div><span className="fn-muted">Discord: </span>
                    {slot.discord_display_name ?? "記録なし"}</div>
                  <div><span className="fn-muted">Discord ID: </span>
                    {slot.discord_id ?? "記録なし"}</div>
                </div>
              ) : "—"}
            </td>
            <td><span className={"fn-badge " + (
              slot.status === "available" ? "fn-badge-soft"
                : slot.status === "reserved" ? "fn-badge-warning"
                : slot.status === "submitted" ? "fn-badge-accent"
                : "fn-badge-soft"
            )}>{slotStatusLabel(slot.status)}</span></td>
            <td>{videoHref
              ? <Link to={videoHref}>作品を見る</Link> : "—"}</td>
            {onAction && <td>
              {slot.status === "submitted" && canManageSubmittedSlots === true &&
                <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm"
                  disabled={busy || !selectable}
                  onClick={() => confirm({ kind: "release-submitted-video", slotId: slot.id })}>
                  作品のみ解放
                </button>}
              {(slot.status === "available" || slot.status === "reserved" ||
                (slot.status === "submitted" && canManageSubmittedSlots === true)) &&
                <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm"
                  disabled={busy || !selectable}
                  onClick={() => confirm({
                    kind: slot.status === "available" ? "delete"
                      : slot.status === "reserved" ? "release" : "force-release-submitted",
                    slotId: slot.id,
                  })}>
                  {slot.status === "available" ? "削除" : slot.status === "reserved" ? "解放" : "強制解放"}
                </button>}
            </td>}
          </tr>;
        })}</tbody>
      </table>
    </div>
    {onAction && pending && <ConfirmDialog
      open
      title={pending.operation.kind === "release-submitted-video"
        ? "作品の提出を解除しますか？"
        : pending.operation.kind === "force-release-submitted"
          ? "提出済み枠を強制解放しますか？"
          : "枠操作を実行しますか？"}
      message={pending.operation.kind === "release-submitted-video"
        ? "枠の確保状態は維持したまま、現在提出されている作品を枠から外します。利用者はこの枠へ別の作品を再度提出できます。" +
          (releaseIncludesGroup ? "同じ提出グループの連続枠もまとめて未提出状態へ戻します。" : "")
        : pending.operation.kind === "force-release-submitted"
          ? "作品は削除せず、提出済み枠との紐付けだけを解除して空き状態に戻します。連続枠の場合は同じ提出グループをまとめて解放します。"
          : "選択した枠の状態を変更します。"}
      confirmLabel={pending.operation.kind === "release-submitted-video"
        ? "作品のみ解放"
        : pending.operation.kind === "force-release-submitted"
          ? "強制解放する"
          : "実行する"}
      tone="danger"
      busy={busy}
      onCancel={() => setPending(null)}
      onConfirm={() => void runConfirmed()}
    />}
  </div>;
}
