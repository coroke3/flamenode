import * as React from "react";
import { ConfirmDialog } from "../../components/shared/ConfirmDialog.js";

/**
 * MIG-0722 U02b-1: unmounted Ops batch form. This view receives explicit
 * handlers; no Hono write route is available until MIG-0656 is integrated.
 * All successful mutations must be re-authorized and validated on the server.
 */
export type SlotGenerateRequest =
  | { mode: "time"; start_at: string; end_at: string; interval_minutes: number }
  | { mode: "count"; count: number; label_prefix: string; start_index: number };

export type SlotMutationResult = {
  ok: boolean;
  message?: string;
  created?: number;
  pendingPublicReflection?: boolean;
};

// Use a supplied terminal count only. Do not infer a whole-operation
// success/count from a provisional chunk response.
export function slotBatchSuccessMessage(result: SlotMutationResult, verb: "generate" | "clear"): string {
  const count = result.created;
  const hasCount = typeof count === "number" && Number.isSafeInteger(count) && count >= 0;
  return verb === "generate"
    ? hasCount ? `${count} 件の枠を生成しました。` : "枠を生成しました。"
    : hasCount ? `${count} 件の空き枠を削除しました。` : "空き枠を削除しました。";

}

export type SlotBatchFormProps = {
  eventId: string;
  totalSlots: number;
  onGenerate: (body: SlotGenerateRequest) => Promise<SlotMutationResult>;
  onClearAvailable: () => Promise<SlotMutationResult>;
  onChanged?: () => void;
  writeBlocked?: boolean;
  canStartWrite?: () => boolean;
};

export type SlotFormParse =
  | { ok: true; value: SlotGenerateRequest }
  | { ok: false; message: string };

const MAX_GENERATE_COUNT = 100;
const INTERVAL_PRESETS = [5, 6, 10, 15, 30] as const;

/** Parse a local datetime as JST, validating the calendar without Date overflow normalization. */
function parseJstSeconds(value: string): number | null {
  const normalized = value.trim();
  if (!normalized) return null;
  // Match CURRENT parseJstDatetimeLocalStrict: seconds are optional, but
  // years below 100 and malformed/out-of-range calendar values are rejected.
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(normalized);
  if (!match) return null;
  const [, yearRaw, monthRaw, dayRaw, hourRaw, minuteRaw, secondRaw = "0"] = match;
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  const second = Number(secondRaw);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31 ||
      hour > 23 || minute > 59 || second > 59) return null;
  // Preserve the literal year and round-trip to reject Date normalisation.
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, 0);
  const utc = calendar.getTime() - 9 * 60 * 60 * 1000;
  if (!Number.isFinite(utc)) return null;
  const roundTrip = new Date(utc + 9 * 60 * 60 * 1000);
  if (roundTrip.getUTCFullYear() !== year || roundTrip.getUTCMonth() + 1 !== month ||
      roundTrip.getUTCDate() !== day || roundTrip.getUTCHours() !== hour ||
      roundTrip.getUTCMinutes() !== minute || roundTrip.getUTCSeconds() !== second) return null;
  return Math.floor(utc / 1000);
}

function coercedInteger(raw: FormDataEntryValue | null, min: number, max: number): number | null {
  if (typeof raw !== "string") return null;
  // CURRENT uses z.coerce.number().int(); mirror Number() coercion rather
  // than narrowing accepted numeric input to a decimal-digit regex.
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/** Client validation only; the server is the authoritative validation and permission boundary. */
export function parseSlotGenerateForm(data: FormData, mode: "time" | "count"): SlotFormParse {
  if (mode === "time") {
    const start = data.get("start_at");
    const end = data.get("end_at");
    const interval = coercedInteger(data.get("interval_minutes"), 1, 1440);
    const from = typeof start === "string" ? parseJstSeconds(start) : null;
    const to = typeof end === "string" ? parseJstSeconds(end) : null;
    if (from === null || to === null || to <= from || interval === null) {
      return { ok: false, message: "開始・終了日時と枠の間隔を正しく指定してください。" };
    }
    const count = Math.floor((to - from) / (interval * 60));
    if (count < 1 || count > MAX_GENERATE_COUNT) {
      return { ok: false, message: "1回に生成できる枠は1〜100件です。" };
    }
    return { ok: true, value: {
      mode: "time", start_at: start as string, end_at: end as string,
      interval_minutes: interval,
    } };
  }

  const count = coercedInteger(data.get("count"), 1, MAX_GENERATE_COUNT);
  const parsedStart = data.get("start_index") === null
    ? 1 : coercedInteger(data.get("start_index"), 0, 9999);
  // CURRENT's generateSlotsBatch clamps 0/empty to Math.max(1, value || 1).
  const start = parsedStart === null ? null : Math.max(1, parsedStart || 1);
  const prefix = data.get("label_prefix");
  if (count === null || start === null ||
      (prefix !== null && typeof prefix !== "string") ||
      (typeof prefix === "string" && prefix.trim().length > 40)) {
    return { ok: false, message: "作成枠数・開始番号・ラベル接頭辞を確認してください。" };
  }
  const labelPrefix = typeof prefix === "string" ? prefix.trim() || "No." : "No.";
  return { ok: true, value: {
    mode: "count", count, start_index: start, label_prefix: labelPrefix,
  } };
}

export function SlotBatchForm({
  eventId, totalSlots, onGenerate, onClearAvailable, onChanged, writeBlocked = false, canStartWrite,
}: SlotBatchFormProps): React.ReactElement {
  const [mode, setMode] = React.useState<"time" | "count">("time");
  const [interval, setInterval] = React.useState("5");
  // A committed event/adapter generation owns its own single-flight lock.
  const context = React.useMemo(() => ({ eventId, onGenerate, onClearAvailable, onChanged }),
    [eventId, onGenerate, onClearAvailable, onChanged]);
  const contextRef = React.useRef<typeof context | null>(null);
  const busyRef = React.useRef<typeof context | null>(null);
  const [busyContext, setBusyContext] = React.useState<typeof context | null>(null);
  const busy = busyContext === context || writeBlocked;
  const [confirmClearFor, setConfirmClearFor] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  React.useLayoutEffect(() => {
    // Only committed contexts can authorize a UI dispatch or consume its receipt.
    contextRef.current = context;
    setConfirmClearFor(null);
    setError(null);
    setNotice(null);
    return () => {
      if (contextRef.current === context) contextRef.current = null;
    };
  }, [context]);

  const perform = async (action: () => Promise<SlotMutationResult>, success: (result: SlotMutationResult) => string) => {
    // React state may not commit between two rapid submits; claim the lock
    // synchronously so one user gesture cannot dispatch duplicate writes.
    if (contextRef.current !== context || busyRef.current === context ||
        writeBlocked || canStartWrite?.() === false) return;
    const started = context;
    busyRef.current = started;
    const stillCurrent = () => contextRef.current === started;
    setBusyContext(started);
    setError(null);
    setNotice(null);
    try {
      const result = await action();
      if (!stillCurrent()) return;
      if (!result.ok) {
        setError(result.message || "枠操作に失敗しました。");
      } else {
        const message = result.message ?? success(result);
        setNotice(result.pendingPublicReflection
          ? message + " 公開画面への反映は処理中です。" : message);
        onChanged?.();
      }
    } catch {
      if (stillCurrent()) setError("枠操作中に通信エラーが発生しました。");
    } finally {
      // A late receipt must not release a newer generation's pending write.
      if (busyRef.current === started) {
        busyRef.current = null;
        if (contextRef.current !== null) {
          setBusyContext(previous => previous === started ? null : previous);
        }
      }
    }
  };

  const onSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (contextRef.current !== context || busyRef.current === context ||
        writeBlocked || canStartWrite?.() === false) return;
    const parsed = parseSlotGenerateForm(new FormData(event.currentTarget), mode);
    if (!parsed.ok) {
      setError(parsed.message);
      setNotice(null);
      return;
    }
    void perform(() => onGenerate(parsed.value), result => slotBatchSuccessMessage(result, "generate"));
  };

  const form = <div className="manage-slot-batch-form">
    <div className="manage-slot-mode-switch" aria-label="枠の生成方法">
      <button type="button" className={mode === "time" ? "fn-btn fn-btn-primary" : "fn-btn fn-btn-ghost"}
        aria-pressed={mode === "time"} onClick={() => setMode("time")} disabled={busy}>時間付き</button>
      <button type="button" className={mode === "count" ? "fn-btn fn-btn-primary" : "fn-btn fn-btn-ghost"}
        aria-pressed={mode === "count"} onClick={() => setMode("count")} disabled={busy}>時間なし</button>
    </div>
    <form onSubmit={onSubmit} aria-label="枠の一括生成">
      {/* Separate field identities: the controlled time interval must not
          become the uncontrolled count-mode start index on a mode change. */}
      {mode === "time" ? <div key="time" className="manage-slot-fields">
        <label className="fn-label">開始日時
          <input className="fn-input" type="datetime-local" name="start_at" required disabled={busy} />
        </label>
        <label className="fn-label">終了日時
          <input className="fn-input" type="datetime-local" name="end_at" required disabled={busy} />
        </label>
        <label className="fn-label">枠の間隔・長さ（分）
          <input className="fn-input" type="number" name="interval_minutes" min={1} max={1440}
            value={interval} onChange={event => setInterval(event.target.value)}
            required disabled={busy} />
        </label>
        <div className="manage-slot-presets" aria-label="間隔のプリセット">
          {INTERVAL_PRESETS.map(n => <button type="button" key={n}
            className={interval === String(n) ? "fn-btn fn-btn-primary" : "fn-btn fn-btn-ghost"}
            onClick={() => setInterval(String(n))} disabled={busy}>{n}分</button>)}
        </div>
      </div> : <div key="count" className="manage-slot-fields">
        <label className="fn-label">作成枠数
          <input className="fn-input" type="number" name="count" min={1} max={100}
            defaultValue={10} required disabled={busy} />
        </label>
        <label className="fn-label">ラベル接頭辞
          <input className="fn-input" type="text" name="label_prefix"
            maxLength={40} defaultValue="No." disabled={busy} />
        </label>
        <label className="fn-label">開始番号
          <input className="fn-input" type="number" name="start_index"
            min={0} max={9999} defaultValue={1} disabled={busy} />
        </label>
      </div>}
      <p className="fn-console-note">1回につき最大100件。生成時はサーバー側で権限と既存枠を再検証します。</p>
      {error && <p role="alert" className="fn-alert fn-alert--danger">{error}</p>}
      {notice && <p role="status" className="fn-console-note">{notice}</p>}
      <div className="manage-slot-actions">
        <button type="submit" className="fn-btn fn-btn-primary" disabled={busy}>
          {busyContext === context ? "生成中…" : "一括生成"}</button>
        <button type="button" className="fn-btn fn-btn-ghost"
          onClick={() => {
            if (!writeBlocked && canStartWrite?.() !== false) setConfirmClearFor(eventId);
          }} disabled={busy}>空き枠を全削除</button>
      </div>
    </form>
    {confirmClearFor === eventId && <ConfirmDialog
      open
      title="空き枠を全削除しますか?"
      message="空き枠 (available) を全て削除します。よろしいですか? 予約・提出済みの枠は対象外です。"
      confirmLabel="全削除する"
      tone="danger"
      busy={busy}
      onCancel={() => setConfirmClearFor(null)}
      onConfirm={() => {
        // A confirmation may never carry across an event transition.
        if (contextRef.current !== context || busyRef.current === context ||
            writeBlocked || canStartWrite?.() === false || confirmClearFor !== eventId) return;
        setConfirmClearFor(null);
        void perform(onClearAvailable, result => slotBatchSuccessMessage(result, "clear"));
      }}
    />}
  </div>;

  return <section aria-label="枠を追加・一括編集" data-event-id={eventId}>
    {totalSlots > 0
      ? <details className="manage-collapsible manage-slot-batch-collapsible">
          <summary>枠を追加・一括編集</summary>
          <div className="manage-collapsible-body">{form}</div>
        </details>
       : <><p className="fn-console-note">枠がまだないため、一括生成フォームを表示しています。</p>{form}</>}
  </section>;
}
