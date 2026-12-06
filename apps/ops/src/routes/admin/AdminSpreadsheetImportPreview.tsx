import * as React from "react";
import type { OpsFetch } from "../../api/read.js";
import {
  MAX_IMPORT_APPLY_ROWS,
  MAX_IMPORT_TEXT_CHARS,
  applySpreadsheetImport,
  previewSpreadsheetImport,
  spreadsheetImportFingerprint,
  type SpreadsheetImportDraft,
  type SpreadsheetImportPreview,
  type SpreadsheetImportResponse,
} from "../../api/adminSpreadsheetImport.js";

type PreviewSnapshot = {
  generation: number;
  draftFingerprint: string;
  fetchFn: OpsFetch;
  data: SpreadsheetImportPreview;
};

// Translate only fixed adapter statuses. Never render arbitrary provider messages.
// Even a rejected preview credential can have been consumed by an earlier write.
function importFailureMessage(status: Exclude<SpreadsheetImportResponse<unknown>["status"], "ok">, applying: boolean): string {
  const recovery = applying ? " 現在のデータを確認してから再操作してください。" : "";
  switch (status) {
    case "anonymous": return "ログインが必要です。再ログインしてください。" + recovery;
    case "forbidden": return "管理者権限が必要です。権限を確認してください。" + recovery;
    case "disabled": return "スプレッドシート機能が無効です（ADMIN_SPREADSHEET_ENABLED）。" + recovery;
    case "notFound": return "インポート先またはAPIが見つかりません。テーブルや機能設定を確認してください。" + recovery;
    case "unsupported": return "このインポート操作はまだ利用できません。" + recovery;
    case "previewRequired": return "反映前にサーバー確認が必要です。内容や設定を確認して、再度サーバーで確認してください。" + recovery;
    default: return applying
      ? "反映結果を確認できませんでした。現在のデータを確認してから再操作してください。"
      : "サーバー確認に失敗しました。権限、機能設定、入力内容を確認してください。";
  }
}

/** Not routed until MIG-0638 RH-008 and admin shell gates pass. */
export function AdminSpreadsheetImportPreview({
  fetchFn = fetch,
  table,
  tableLabel,
  onImported,
  confirmApply = (message) => window.confirm(message),
}: {
  fetchFn?: OpsFetch;
  table: string;
  tableLabel: string;
  onImported?: () => void | Promise<void>;
  confirmApply?: (message: string) => boolean;
}): React.ReactElement {
  const [text, setText] = React.useState("");
  const MAX_IMPORT_FILE_BYTES = 2_000_000;
  const [hasHeader, setHasHeader] = React.useState(true);
  const [delimiter, setDelimiter] = React.useState<SpreadsheetImportDraft["delimiter"]>("auto");
  const [mode, setMode] = React.useState<SpreadsheetImportDraft["mode"]>("upsert");
  const [preview, setPreview] = React.useState<PreviewSnapshot | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const requestId = React.useRef(0);
  const inFlight = React.useRef(false);
  const pendingRequest = React.useRef<AbortController | null>(null);
  const confirming = React.useRef(false);
  const scopeRef = React.useRef<{ table: string; fetchFn: OpsFetch } | null>(null);
  function currentScope() {
    const scope = scopeRef.current;
    return scope && scope.table === table && scope.fetchFn === fetchFn ? scope : null;
  }

  const draft = React.useMemo<SpreadsheetImportDraft>(
    () => ({ table, text, hasHeader, delimiter, mode }),
    [table, text, hasHeader, delimiter, mode],
  );
  const fingerprint = spreadsheetImportFingerprint(draft);
  // Guard on render as well as in effects: a changed table/transport must never display
  // a preview from the previous table or authenticated session, even transiently.
  const currentPreview = preview && preview.generation === requestId.current &&
    preview.draftFingerprint === fingerprint && preview.fetchFn === fetchFn
    ? preview.data : null;
  const applyLimit = currentPreview
    ? Math.min(currentPreview.applyMaxRows, MAX_IMPORT_APPLY_ROWS) : MAX_IMPORT_APPLY_ROWS;
  const canApply = Boolean(currentPreview && currentPreview.rowCount > 0 &&
    currentPreview.rowCount <= applyLimit);

  function resetPreview(): void {
    requestId.current += 1;
    pendingRequest.current?.abort();
    pendingRequest.current = null;
    inFlight.current = false;
    setBusy(false);
    setPreview(null);
    setMessage(null);
    setError(null);
  }
  React.useLayoutEffect(() => {
    // A committed table/transport lifetime must retire synchronously, including
    // A -> B -> A or unmount inside the host's confirmation callback.
    const scope = { table, fetchFn };
    scopeRef.current = scope;
    resetPreview();
    return () => {
      if (scopeRef.current === scope) scopeRef.current = null;
      requestId.current += 1;
      pendingRequest.current?.abort();
    };
  }, [table, fetchFn]);

  async function readFile(file: File | null): Promise<void> {
    if (!file || !currentScope() || busy || inFlight.current || confirming.current) return;
    resetPreview();
    const id = requestId.current;
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      setError("ファイルが大きすぎます（上限 2MB）。");
      return;
    }
    // The file reader can yield or synchronously reenter before React commits
    // the disabled controls. Share the immediate request admission lock.
    inFlight.current = true;
    setBusy(true);
    try {
      const contents = await file.text();
      if (id !== requestId.current) return;
      if (contents.length > MAX_IMPORT_TEXT_CHARS) {
        setError("ファイルの内容が長すぎます（上限 2,000,000 文字）。");
        return;
      }
      setText(contents);
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".tsv")) setDelimiter("tsv");
      else if (lower.endsWith(".csv")) setDelimiter("csv");
    } catch {
      if (id === requestId.current) setError("ファイルの読み込みに失敗しました。");
    } finally {
      if (id === requestId.current) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }

  async function dryRun(): Promise<void> {
    if (!currentScope() || inFlight.current || confirming.current || busy) return;
    if (!draft.text.trim() || draft.text.length > MAX_IMPORT_TEXT_CHARS) {
      setError("入力が空か、文字数の上限を超えています。");
      return;
    }
    inFlight.current = true;
    const controller = new AbortController();
    pendingRequest.current = controller;
    const id = ++requestId.current;
    setBusy(true);
    setError(null);
    setMessage(null);
    setPreview(null);
    try {
      const result = await previewSpreadsheetImport(fetchFn, draft, controller.signal);
      if (id !== requestId.current) return;
      if (result.status !== "ok") {
        setError(importFailureMessage(result.status, false));
      } else {
        setPreview({ generation: id, draftFingerprint: fingerprint, fetchFn, data: result.data });
        const limit = Math.min(result.data.applyMaxRows, MAX_IMPORT_APPLY_ROWS);
        setMessage(result.data.rowCount > limit
          ? `プレビューは有効です。反映は${limit}行以下に分割してください。`
          : "サーバーで確認しました。反映する前に内容を確認してください。");
      }
    } finally {
      if (pendingRequest.current === controller) {
        pendingRequest.current = null;
        inFlight.current = false;
        if (id === requestId.current) setBusy(false);
      }
    }
  }

  async function apply(): Promise<void> {
    const scope = currentScope();
    if (!scope || !preview || !canApply || inFlight.current || confirming.current ||
        preview.fetchFn !== fetchFn || preview.generation !== requestId.current) return;
    const issued = preview;
    const generation = requestId.current;
    let confirmed = false;
    confirming.current = true;
    try {
      confirmed = confirmApply(`${mode === "upsert" ? "UPSERT" : "INSERT"} で ${issued.data.rowCount} 行を反映します。続行しますか？`);
    } catch {
      if (currentScope() === scope && generation === requestId.current) {
        setError("確認操作を完了できませんでした。反映は実行していません。");
      }
      return;
    } finally {
      confirming.current = false;
    }
    // The callback can synchronously retire this view, edit its input, or
    // try to invoke a second action. A captured draft is not a live receipt.
    if (confirmed !== true || currentScope() !== scope || generation !== requestId.current ||
        inFlight.current || issued.draftFingerprint !== spreadsheetImportFingerprint(draft)) return;
    inFlight.current = true;
    const controller = new AbortController();
    pendingRequest.current = controller;
    const id = ++requestId.current;
    setBusy(true);
    setError(null);
    setMessage(null);
    // Single-use preview token. Never enable a second submit, even on error.
    setPreview(null);
    try {
      const result = await applySpreadsheetImport(fetchFn, draft, issued.data, issued.draftFingerprint, controller.signal);
      if (id !== requestId.current) return;
      if (result.status !== "ok") {
        setError(importFailureMessage(result.status, true));
        return;
      }
      const { inserted, updated, skipped, errors, pendingPublicReflection } = result.data;
      if (errors.length > 0) {
        // Both producers return zero writes on validation failure. Preserve
        // the text for correction, but consume the local preview credential.
        setError(`反映されませんでした: 行の検証エラー ${errors.length} 件（対象行: ${errors.map(error => error.index + 1).join(", ")}）。入力内容を修正して再確認してください。`);
        return;
      }
      const summary = `反映完了: 追加 ${inserted} / 更新 ${updated} / スキップ ${skipped}`;
      setMessage(pendingPublicReflection
        ? summary + "。公開ページへの反映は、静的データの再生成が完了するまでしばらく時間がかかることがあります。"
        : summary);
      setText("");
      try {
        await onImported?.();
      } catch {
        // The canonical write has already been acknowledged. A refresh
        // failure is not a failed write and must not revive the token.
        if (id === requestId.current && currentScope() === scope) {
          setError("反映は完了しましたが、一覧を再取得できませんでした。再反映せず、最新の一覧を確認してください。");
        }
      }
    } finally {
      if (pendingRequest.current === controller) {
        pendingRequest.current = null;
        inFlight.current = false;
        if (id === requestId.current) setBusy(false);
      }
    }
  }

  const previewRows = currentPreview?.preview ?? [];
  // The producer's mapping is the reviewed column order, not object-key
  // enumeration order. Duplicate headers still represent one final cell.
  const headers = [...new Set(currentPreview?.mappedColumns ?? [])];

  return (
    <section aria-label="CSV / TSV インポート">
      <h2>CSV / TSV インポート — {tableLabel}</h2>
      <p>反映前に必ずサーバーで確認してください。確認後に入力を変更すると再確認が必要です。</p>
      <label>1行目はヘッダー
        <input type="checkbox" checked={hasHeader} disabled={busy}
          onChange={(e) => { resetPreview(); setHasHeader(e.target.checked); }} />
      </label>
      <label>区切り
        <select value={delimiter} disabled={busy}
          onChange={(e) => { resetPreview(); setDelimiter(e.target.value as SpreadsheetImportDraft["delimiter"]); }}>
          <option value="auto">自動</option>
          <option value="csv">CSV</option>
          <option value="tsv">TSV</option>
        </select>
      </label>
      <label>反映モード
        <select value={mode} disabled={busy}
          onChange={(e) => { resetPreview(); setMode(e.target.value as SpreadsheetImportDraft["mode"]); }}>
          <option value="upsert">UPSERT（PKで更新または追加）</option>
          <option value="insert">INSERTのみ</option>
        </select>
      </label>
      <label>インポート内容
        <textarea value={text} rows={8} disabled={busy} maxLength={MAX_IMPORT_TEXT_CHARS}
          onChange={(e) => { resetPreview(); setText(e.target.value); }} />
      </label>
      {currentPreview ? (
        <div aria-label="サーバープレビュー">
          <p>{currentPreview.rowCount} 行 / {currentPreview.mappedColumns.join(", ")}</p>
          <p>プレビュー表示: {previewRows.length} / {currentPreview.rowCount} 行（最大20行）。一括反映: {applyLimit} 行まで。</p>
          {currentPreview.warnings.length > 0 ? (
            <ul>{currentPreview.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>
          ) : null}
          <table>
            <thead><tr>{headers.map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
            <tbody>{previewRows.map((row, i) => (
              <tr key={i}>{headers.map((h) => <td key={h}>{row[h] ?? "NULL"}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      ) : null}
      <label>CSV / TSV ファイル
        <input type="file" accept=".csv,.tsv,text/csv,text/tab-separated-values" disabled={busy}
          onChange={(e) => {
            const file = e.currentTarget.files?.[0] ?? null;
            // The retained presenter must allow selecting the same file again,
            // including after a rejected read or a completed import.
            e.currentTarget.value = "";
            void readFile(file);
          }} />
      </label>
      {error ? <p role="alert">{error}</p> : null}
      {message ? <p role="status">{message}</p> : null}
      <button type="button" disabled={busy || !text.trim()} onClick={() => void dryRun()}>
        サーバーで確認
      </button>
      <button type="button" disabled={busy || !canApply} onClick={() => void apply()}>
        確認後に反映
      </button>
    </section>
  );
}
